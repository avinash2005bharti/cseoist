import axios from 'axios';

let currentToken = null;

const stripTrailingSlashes = (url) =>
  url ? String(url).trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, '') : '';

export const splitUrlList = (raw) =>
  String(raw || '')
    .replace(/^['"]+|['"]+$/g, '')
    .split(/\s*\|\|\s*|\s*,\s*|\s*;\s*|\r?\n|\s+(?=https?:\/\/)/)
    .map(stripTrailingSlashes)
    .filter(Boolean);

const normalizeApiBaseUrl = (url) => {
  const clean = stripTrailingSlashes(url);
  if (!clean) return '';
  return /\/api\/v1$/i.test(clean) ? clean : `${clean}/api/v1`;
};

const extractOrigin = (url) => {
  const clean = stripTrailingSlashes(url);
  if (!clean) return '';
  try {
    return new URL(clean, typeof window !== 'undefined' ? window.location.origin : 'http://localhost').origin;
  } catch {
    return clean.replace(/\/api\/v1$/i, '');
  }
};

/**
 * Accepted frontend .env keys (all support multiple URLs separated by "||" or ","):
 * - Primary: VITE_API_URL, VITE_BACKEND_URL, VITE_SOCKET_URL
 * - Backup:  VITE_BACKUP_SERVER, VITE_BACKUP_SERVERS, VITE_BACKUP_API_URL
 */
export const buildServerCandidates = (envSource = {}) => {
  const env = envSource || {};
  const configuredApiUrls = splitUrlList(env.VITE_API_URL).map(normalizeApiBaseUrl);
  const configuredBackendUrls = splitUrlList(env.VITE_BACKEND_URL);
  const configuredSocketUrls = splitUrlList(env.VITE_SOCKET_URL);

  const rawBackupUrls = [
    ...splitUrlList(env.VITE_BACKUP_SERVER),
    ...splitUrlList(env.VITE_BACKUP_SERVERS),
    ...splitUrlList(env.VITE_BACKUP_API_URL),
  ].filter(Boolean);

  const seenApiBases = new Set();
  const candidates = [];
  const pushCandidate = (candidate) => {
    if (!candidate?.apiBase || seenApiBases.has(candidate.apiBase)) return;
    seenApiBases.add(candidate.apiBase);
    candidates.push(candidate);
  };

  configuredApiUrls.forEach((apiUrl, index) => {
    pushCandidate({
      apiBase: apiUrl,
      backendUrl: configuredSocketUrls[index] || configuredBackendUrls[index] || extractOrigin(apiUrl),
    });
  });

  configuredBackendUrls.forEach((backendUrl, index) => {
    pushCandidate({
      apiBase: normalizeApiBaseUrl(backendUrl),
      backendUrl: configuredSocketUrls[index] || extractOrigin(backendUrl),
    });
  });

  if (candidates.length === 0) {
    pushCandidate({
      apiBase: '/api/v1',
      backendUrl: configuredSocketUrls[0] || extractOrigin('/api/v1'),
    });
  }

  rawBackupUrls.forEach((url) => {
    pushCandidate({
      apiBase: normalizeApiBaseUrl(url),
      backendUrl: extractOrigin(url),
    });
  });

  return candidates;
};

const readStaticViteEnv = () => {
  try {
    return {
      VITE_API_URL: import.meta.env.VITE_API_URL,
      VITE_BACKEND_URL: import.meta.env.VITE_BACKEND_URL,
      VITE_SOCKET_URL: import.meta.env.VITE_SOCKET_URL,
      VITE_BACKUP_SERVER: import.meta.env.VITE_BACKUP_SERVER,
      VITE_BACKUP_SERVERS: import.meta.env.VITE_BACKUP_SERVERS,
      VITE_BACKUP_API_URL: import.meta.env.VITE_BACKUP_API_URL,
    };
  } catch {
    return {};
  }
};

let serverCandidates = buildServerCandidates(readStaticViteEnv());

export const setServerCandidates = (candidates = []) => {
  if (Array.isArray(candidates) && candidates.length > 0) {
    serverCandidates = candidates;
    resetHealthProbeCache();
    setActiveServer(serverCandidates[0]);
  }
};

const apiBaseUrl = serverCandidates[0].apiBase;
const primaryBackendUrl = serverCandidates[0].backendUrl;
const backupServerUrls = serverCandidates.slice(1).map((c) => c.backendUrl);
const backupServerUrl = backupServerUrls[0] || undefined;

const BACKEND_CACHE_KEY = 'campusflow_active_backend_url';
const BACKEND_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 35000;
const HEALTH_PROBE_TIMEOUT_MS = 15000;
const HEALTH_RECHECK_COOLDOWN_MS = 15000;

let activeHealthProbePromise = null;
let lastHealthCheckAt = 0;
let lastHealthSucceeded = false;

const resetHealthProbeCache = () => {
  activeHealthProbePromise = null;
  lastHealthCheckAt = 0;
  lastHealthSucceeded = false;
  try {
    sessionStorage.removeItem(BACKEND_CACHE_KEY);
  } catch {}
};

const readCachedBackend = () => {
  try {
    const raw = sessionStorage.getItem(BACKEND_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.apiBase || !parsed?.at || Date.now() - parsed.at > BACKEND_CACHE_TTL_MS) {
      sessionStorage.removeItem(BACKEND_CACHE_KEY);
      return null;
    }
    return serverCandidates.find((c) => c.apiBase === parsed.apiBase) || null;
  } catch {
    return null;
  }
};

const writeCachedBackend = (candidate) => {
  try {
    if (!candidate || candidate.apiBase === apiBaseUrl) {
      sessionStorage.removeItem(BACKEND_CACHE_KEY);
      return;
    }
    sessionStorage.setItem(
      BACKEND_CACHE_KEY,
      JSON.stringify({ apiBase: candidate.apiBase, at: Date.now() })
    );
  } catch {}
};

const initialCandidate = readCachedBackend() || serverCandidates[0];
let activeApiBaseUrl = initialCandidate.apiBase;
let activeBackendUrl = initialCandidate.backendUrl;

export const apiClient = axios.create({
  baseURL: activeApiBaseUrl,
  timeout: REQUEST_TIMEOUT_MS,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true, // sends httpOnly refresh cookie
});

const isTransportOrGatewayDown = (error) =>
  !error?.response
  || error?.code === 'ECONNABORTED'
  || error?.code === 'ERR_NETWORK'
  || [502, 503, 504].includes(error.response.status);

const shouldFailOver = (error) =>
  isTransportOrGatewayDown(error) ||
  error.response?.status === 402 ||
  error.response?.status === 429 ||
  error.response?.status >= 500;

const isSafeToRetry = (method) =>
  ['get', 'head', 'options'].includes((method || 'get').toLowerCase());

const setActiveServer = (candidate) => {
  if (!candidate) return;
  const changed = activeApiBaseUrl !== candidate.apiBase || activeBackendUrl !== candidate.backendUrl;
  activeApiBaseUrl = candidate.apiBase;
  activeBackendUrl = candidate.backendUrl;
  apiClient.defaults.baseURL = candidate.apiBase;
  writeCachedBackend(candidate);
  if (changed && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('campusflow_backend_changed', {
        detail: { apiBaseUrl: activeApiBaseUrl, backendUrl: activeBackendUrl },
      })
    );
  }
};

export const switchToBackup = (targetUrl) => {
  const target = targetUrl
    ? serverCandidates.find((c) => c.backendUrl === stripTrailingSlashes(targetUrl) || c.apiBase === normalizeApiBaseUrl(targetUrl))
    : serverCandidates[1];
  if (target) setActiveServer(target);
};

export const switchToPrimary = () => {
  setActiveServer(serverCandidates[0]);
};

const isHealthyHealthPayload = (res) => {
  const data = res && typeof res === 'object' ? res : null;
  if (!data) return false;
  if (typeof data.status === 'string') {
    return data.status.toLowerCase() === 'ok';
  }
  return true;
};

const probeServerHealth = async (candidate) => {
  if (!candidate?.apiBase) return false;
  try {
    const res = await apiClient.get('/health', {
      baseURL: candidate.apiBase,
      timeout: HEALTH_PROBE_TIMEOUT_MS,
      withCredentials: false,
      _skipHealthGate: true,
      _skipFailover: true,
      _skipGlobalLoader: true,
      headers: {
        'Content-Type': undefined,
      },
    });
    return isHealthyHealthPayload(res);
  } catch {
    return false;
  }
};

export const ensureHealthyServer = async ({ force = false } = {}) => {
  if (serverCandidates.length <= 1) {
    return serverCandidates[0] || null;
  }

  const cached = !force ? readCachedBackend() : null;
  if (cached) {
    setActiveServer(cached);
    lastHealthSucceeded = true;
    lastHealthCheckAt = Date.now();
    return cached;
  }

  if (!force && lastHealthCheckAt > 0) {
    const age = Date.now() - lastHealthCheckAt;
    const ttl = lastHealthSucceeded ? BACKEND_CACHE_TTL_MS : HEALTH_RECHECK_COOLDOWN_MS;
    if (age < ttl) {
      return serverCandidates.find((c) => c.apiBase === activeApiBaseUrl) || serverCandidates[0];
    }
  }

  if (activeHealthProbePromise && !force) {
    return activeHealthProbePromise;
  }

  activeHealthProbePromise = (async () => {
    try {
      for (const candidate of serverCandidates) {
        const ok = await probeServerHealth(candidate);
        if (ok) {
          setActiveServer(candidate);
          lastHealthSucceeded = true;
          lastHealthCheckAt = Date.now();
          logFrontendBackendStatus(candidate.backendUrl);
          return candidate;
        }
        if (typeof window !== 'undefined') {
          const failedLabel = getServerRoleLabel(candidate.backendUrl);
          const nextIndex = serverCandidates.indexOf(candidate) + 1;
          const nextLabel = nextIndex < serverCandidates.length
            ? getServerRoleLabel(serverCandidates[nextIndex].backendUrl)
            : '';
          console.warn(
            `[Frontend Connection] ${failedLabel} unavailable${nextLabel ? ` | Switching to ${nextLabel.toLowerCase()}` : ''} | Socket connected: ${isSocketConnected()}`
          );
        }
      }
      lastHealthSucceeded = false;
      lastHealthCheckAt = Date.now();
      return serverCandidates.find((c) => c.apiBase === activeApiBaseUrl) || serverCandidates[0];
    } finally {
      activeHealthProbePromise = null;
    }
  })();

  return activeHealthProbePromise;
};

export const getActiveBackendUrl = () => activeBackendUrl;
export const getBackupBackendUrl = () => backupServerUrl;
export const getBackupBackendUrls = () => backupServerUrls;

export const getServerRoleLabel = (targetUrl = activeBackendUrl) => {
  const cleanTarget = stripTrailingSlashes(targetUrl);
  const idx = serverCandidates.findIndex(
    (c) => c.backendUrl === cleanTarget || c.apiBase === cleanTarget || c.apiBase === normalizeApiBaseUrl(cleanTarget)
  );
  if (idx <= 0) return 'Primary server';
  return serverCandidates.length > 2 ? `Backup server ${idx}` : 'Backup server';
};

const socketConnectionState = {
  status: 'disconnected',
  backendUrl: activeBackendUrl,
  socketId: null,
  detail: '',
};

const isSocketConnected = () => socketConnectionState.status === 'connected';

export const setSocketConnectionStatus = ({
  status = 'disconnected',
  backendUrl = activeBackendUrl,
  socketId = null,
  detail = '',
} = {}) => {
  socketConnectionState.status = status;
  socketConnectionState.backendUrl = backendUrl || activeBackendUrl;
  socketConnectionState.socketId = socketId;
  socketConnectionState.detail = detail;
};

export const getSocketConnectionStatus = () => ({
  ...socketConnectionState,
  connected: isSocketConnected(),
  serverLabel: getServerRoleLabel(socketConnectionState.backendUrl),
  label: isSocketConnected() ? 'true' : 'false',
});

const logFrontendBackendStatus = (backendUrl) => {
  if (typeof window === 'undefined') return;
  console.info(
    `[Frontend Connection] ${getServerRoleLabel(backendUrl)} connected | Socket connected: ${isSocketConnected()}`
  );
};

export const LOADING_EVENT_NAME = 'campusflow_loading_change';
const activeLoadingTokens = new Set();

const emitLoadingState = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(LOADING_EVENT_NAME, {
        detail: {
          loading: activeLoadingTokens.size > 0,
          count: activeLoadingTokens.size,
        },
      })
    );
  }
};

export const getActiveLoadingCount = () => activeLoadingTokens.size;

export const subscribeLoadingState = (listener) => {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    return () => {};
  }
  const handler = (event) => listener(event.detail);
  window.addEventListener(LOADING_EVENT_NAME, handler);
  return () => window.removeEventListener(LOADING_EVENT_NAME, handler);
};

const shouldTrackLoading = (config) => {
  if (!config || config._skipGlobalLoader) return false;
  const url = String(config.url || '');
  if (url.includes('/health') || url.includes('/notifications')) return false;
  return true;
};

const beginRequestLoading = (config) => {
  if (!shouldTrackLoading(config) || config._loadingToken) return;
  const token = Symbol('api_loading');
  config._loadingToken = token;
  activeLoadingTokens.add(token);
  emitLoadingState();
};

const endRequestLoading = (config) => {
  const token = config?._loadingToken;
  if (!token) return;
  delete config._loadingToken;
  if (activeLoadingTokens.delete(token)) {
    emitLoadingState();
  }
};

// Request interceptor: probe primary/backup health first, attach JWT and track loading state
apiClient.interceptors.request.use(
  async (config) => {
    if (serverCandidates.length > 1 && !config._skipHealthGate) {
      await ensureHealthyServer();
      config.baseURL = activeApiBaseUrl;
    }
    beginRequestLoading(config);
    const token = getAuthToken();
    if (token && !config._skipHealthGate) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => {
    endRequestLoading(error?.config);
    return Promise.reject(error);
  }
);

// Response interceptor for automatic failover and token refresh
let isRefreshing = false;
let failedQueue = [];

const processQueue = (error, token = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

apiClient.interceptors.response.use(
  (response) => {
    endRequestLoading(response?.config);
    if (!response?.config?._skipHealthGate) {
      const usedBackend = extractOrigin(response?.config?.baseURL || activeApiBaseUrl);
      logFrontendBackendStatus(usedBackend);
    }
    return response.data; // unwraps { success, data, meta }
  },
  async (error) => {
    const originalRequest = error.config;

    if (
      originalRequest &&
      !originalRequest._skipFailover &&
      serverCandidates.length > 1 &&
      shouldFailOver(error) &&
      (isTransportOrGatewayDown(error) || isSafeToRetry(originalRequest.method))
    ) {
      const tried = (originalRequest._triedServers ||= new Set());
      tried.add(normalizeApiBaseUrl(originalRequest.baseURL || activeApiBaseUrl));

      const nextCandidate = serverCandidates.find((c) => !tried.has(c.apiBase));
      if (nextCandidate) {
        try {
          originalRequest.baseURL = nextCandidate.apiBase;
          setActiveServer(nextCandidate);
          lastHealthSucceeded = true;
          lastHealthCheckAt = Date.now();
          return await apiClient(originalRequest);
        } catch (failoverErr) {
          if (failoverErr?.code === 'NETWORK_ERROR' || (isTransportOrGatewayDown(failoverErr) && !failoverErr?.code)) {
            lastHealthSucceeded = false;
            lastHealthCheckAt = 0;
          }
          endRequestLoading(originalRequest);
          return Promise.reject(failoverErr);
        }
      }
    }

    if (error.response?.status === 401 && !originalRequest._retry) {
      if (originalRequest.url.includes('/auth/login') || originalRequest.url.includes('/auth/refresh')) {
        endRequestLoading(originalRequest);
        return Promise.reject(error.response?.data?.error || error);
      }

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then((token) => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            return apiClient(originalRequest);
          })
          .catch((err) => {
            endRequestLoading(originalRequest);
            return Promise.reject(err);
          });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const storedRefresh = localStorage.getItem('campusflow_refresh_token');
        const refreshBody = storedRefresh ? { refreshToken: storedRefresh } : {};
        const orderedCandidates = [
          serverCandidates.find((c) => c.apiBase === activeApiBaseUrl) || serverCandidates[0],
          ...serverCandidates.filter((c) => c.apiBase !== activeApiBaseUrl),
        ];

        let res = null;
        let lastRefreshErr = null;
        for (const candidate of orderedCandidates) {
          try {
            res = await axios.post(`${candidate.apiBase}/auth/refresh`, refreshBody, {
              withCredentials: true,
              timeout: REQUEST_TIMEOUT_MS,
            });
            setActiveServer(candidate);
            break;
          } catch (candidateErr) {
            lastRefreshErr = candidateErr;
            if (!isTransportOrGatewayDown(candidateErr)) {
              throw candidateErr;
            }
          }
        }
        if (!res) throw lastRefreshErr;

        const newToken = res.data?.data?.accessToken;
        const newRefreshToken = res.data?.data?.refreshToken;
        if (newRefreshToken) {
          localStorage.setItem('campusflow_refresh_token', newRefreshToken);
        }
        if (newToken) {
          setAuthToken(newToken);
          processQueue(null, newToken);
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
          return apiClient(originalRequest);
        }
        endRequestLoading(originalRequest);
      } catch (refreshErr) {
        processQueue(refreshErr, null);
        clearAuthToken();
        window.dispatchEvent(new CustomEvent('campusflow_auth_expired'));
        endRequestLoading(originalRequest);
        return Promise.reject(refreshErr);
      } finally {
        isRefreshing = false;
      }
    }

    endRequestLoading(originalRequest);
    const errorPayload = error.response?.data?.error || {
      message: error.message || 'Network request failed',
      code: 'NETWORK_ERROR',
    };
    return Promise.reject(errorPayload);
  }
);

export const getAuthToken = () => {
  return currentToken;
};

export const setAuthToken = (token) => {
  currentToken = token;
};

export const clearAuthToken = () => {
  currentToken = null;
  localStorage.removeItem('campusflow_token');
  localStorage.removeItem('campusflow_refresh_token');
  localStorage.removeItem('campusflow_user');
  localStorage.removeItem('campusflow_role');
  localStorage.removeItem('campusflow_hod_rejected_ids');
  try {
    sessionStorage.clear();
  } catch {}
};

export default apiClient;
