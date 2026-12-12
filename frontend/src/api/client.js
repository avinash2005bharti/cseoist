import axios from 'axios';

let currentToken = null;

const apiBaseUrl =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.VITE_BACKEND_URL
    ? `${import.meta.env.VITE_BACKEND_URL.replace(/\/+$/, '')}/api/v1`
    : '/api/v1');

const backupServerUrl = import.meta.env.VITE_BACKUP_SERVER?.replace(/\/+$/, '');
const backupApiBaseUrl = backupServerUrl
  ? `${backupServerUrl}/api/v1`
  : null;
let activeApiBaseUrl = apiBaseUrl;
const primaryBackendUrl =
  import.meta.env.VITE_SOCKET_URL ||
  import.meta.env.VITE_BACKEND_URL ||
  new URL(apiBaseUrl, window.location.origin).origin;
let activeBackendUrl = primaryBackendUrl;

export const apiClient = axios.create({
  baseURL: apiBaseUrl,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true, // sends httpOnly refresh cookie
});

const shouldFailOver = (error) =>
  !error.response ||
  error.response.status === 402 ||
  error.response.status === 429 ||
  error.response.status >= 500;

const isSafeToRetry = (method) =>
  ['get', 'head', 'options'].includes((method || 'get').toLowerCase());

const switchToBackup = () => {
  activeApiBaseUrl = backupApiBaseUrl;
  activeBackendUrl = backupServerUrl;
  apiClient.defaults.baseURL = backupApiBaseUrl;
};

const switchToPrimary = () => {
  activeApiBaseUrl = apiBaseUrl;
  activeBackendUrl = primaryBackendUrl;
  apiClient.defaults.baseURL = apiBaseUrl;
};
export const getActiveBackendUrl = () => activeBackendUrl;
export const getBackupBackendUrl = () => backupServerUrl;

// Request interceptor to attach JWT
apiClient.interceptors.request.use(
  (config) => {
    const token = getAuthToken();
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor for automatic token refresh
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
  (response) => response.data, // unwraps { success, data, meta }
  async (error) => {
    const originalRequest = error.config;

    if (
      backupApiBaseUrl &&
      backupApiBaseUrl !== apiBaseUrl &&
      originalRequest?.baseURL === apiBaseUrl &&
      !originalRequest._failoverAttempted &&
      shouldFailOver(error)
    ) {
      if (isSafeToRetry(originalRequest.method)) {
        try {
          originalRequest._failoverAttempted = true;
          originalRequest.baseURL = backupApiBaseUrl;
          switchToBackup();
          return await apiClient(originalRequest);
        } catch (backupError) {
          if (!backupError?.response && backupError?.code === 'NETWORK_ERROR') {
            switchToPrimary();
            return Promise.reject(error.response?.data?.error || backupError);
          }
          return Promise.reject(backupError);
        }
      }
    }

    if (originalRequest?.baseURL === backupApiBaseUrl && !error.response) {
      switchToPrimary();
    }

    if (error.response?.status === 401 && !originalRequest._retry) {
      if (originalRequest.url.includes('/auth/login') || originalRequest.url.includes('/auth/refresh')) {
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
          .catch((err) => Promise.reject(err));
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const refreshUrl = `${activeApiBaseUrl.replace(/\/+$/, '')}/auth/refresh`;
        const storedRefresh = localStorage.getItem('campusflow_refresh_token');
        const res = await axios.post(
          refreshUrl,
          storedRefresh ? { refreshToken: storedRefresh } : {},
          { withCredentials: true }
        );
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
      } catch (refreshErr) {
        processQueue(refreshErr, null);
        clearAuthToken();
        window.dispatchEvent(new CustomEvent('campusflow_auth_expired'));
        return Promise.reject(refreshErr);
      } finally {
        isRefreshing = false;
      }
    }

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
