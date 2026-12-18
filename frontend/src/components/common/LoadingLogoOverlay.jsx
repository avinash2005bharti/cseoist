import React, { useEffect, useRef, useState } from 'react';
import { getActiveLoadingCount, subscribeLoadingState } from '../../api/client.js';

const LOGO_SIZE_MAP = {
  xs: { outer: 'cf-spinner-xs', inner: 'cf-spinner-xs-inner', stroke: 5 },
  sm: { outer: 'cf-spinner-sm', inner: 'cf-spinner-sm-inner', stroke: 4 },
  md: { outer: 'cf-spinner-md', inner: 'cf-spinner-md-inner', stroke: 3.5 },
  lg: { outer: 'cf-spinner-lg', inner: 'cf-spinner-lg-inner', stroke: 3.5 },
};

/**
 * Circular buffering ring wrapped around the CampusFlow logo.
 */
export function LogoSpinner({ size = 'md', alt = 'Loading...' }) {
  const dims = LOGO_SIZE_MAP[size] || LOGO_SIZE_MAP.md;
  return (
    <div className={`relative inline-flex shrink-0 items-center justify-center ${dims.outer}`}>
      <svg
        viewBox="0 0 50 50"
        aria-hidden="true"
        className="cf-buffer-svg absolute inset-0 w-full h-full"
      >
        <circle
          cx="25"
          cy="25"
          r="20"
          fill="none"
          stroke="#E2E8F0"
          strokeWidth={dims.stroke}
        />
        <circle
          cx="25"
          cy="25"
          r="20"
          fill="none"
          stroke="#4F46E5"
          strokeWidth={dims.stroke}
          className="cf-buffer-arc"
        />
      </svg>
      <span
        className={`relative flex items-center justify-center rounded-full bg-white overflow-hidden ${dims.inner}`}
      >
        <img
          src="/ogi.png"
          alt={alt}
          className="w-full h-full object-contain"
        />
      </span>
    </div>
  );
}

/**
 * Inline circular buffering loader for tables and page sections.
 */
export function InlineLoadingLogo({
  label = 'Loading...',
  sublabel = '',
  size = 'md',
  className = '',
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center justify-center gap-3 py-10 px-4 text-center bg-white ${className}`}
    >
      <LogoSpinner size={size} alt={label} />
      {label && <p className="text-sm font-bold tracking-wide text-slate-800">{label}</p>}
      {sublabel && <p className="text-xs text-slate-500">{sublabel}</p>}
    </div>
  );
}

/**
 * Full-screen opaque solid-background circular buffering loader.
 */
export function FullScreenLoader({ label = 'Loading...' }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      className="cf-buffer-screen"
    >
      <LogoSpinner size="lg" alt={label} />
      <p className="text-base font-bold tracking-wide text-slate-800">{label}</p>
    </div>
  );
}

const MIN_POPUP_VISIBLE_MS = 280;

/**
 * Global solid-background circular buffering screen synced with in-flight API & pagination requests.
 */
export default function LoadingLogoOverlay() {
  const [visible, setVisible] = useState(() => getActiveLoadingCount() > 0);
  const shownAtRef = useRef(visible ? Date.now() : 0);
  const hideTimerRef = useRef(null);

  useEffect(() => {
    const syncState = (isLoading) => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }

      if (isLoading) {
        if (!shownAtRef.current) {
          shownAtRef.current = Date.now();
        }
        setVisible(true);
        return;
      }

      const elapsed = shownAtRef.current ? Date.now() - shownAtRef.current : MIN_POPUP_VISIBLE_MS;
      const remaining = Math.max(0, MIN_POPUP_VISIBLE_MS - elapsed);
      hideTimerRef.current = setTimeout(() => {
        shownAtRef.current = 0;
        setVisible(false);
        hideTimerRef.current = null;
      }, remaining);
    };

    if (getActiveLoadingCount() > 0) {
      syncState(true);
    }

    const unsubscribe = subscribeLoadingState((detail) => {
      syncState(Boolean(detail?.loading));
    });

    return () => {
      unsubscribe();
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
      }
    };
  }, []);

  if (!visible) return null;

  return <FullScreenLoader label="Loading..." />;
}
