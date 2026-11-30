import { DEFAULT_APK_BACKEND_ORIGIN, isApkMode, isCapacitorNativeRuntime } from '../utils/runtimePlatform';

const RAW_API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
const TRIMMED_API_BASE = RAW_API_BASE.trim().replace(/\/+$/, '');
const EXPLICIT_API_BASE = /^https?:\/\//i.test(TRIMMED_API_BASE) ? TRIMMED_API_BASE : '';

const RAW_APK_API_BASE = (import.meta.env.VITE_APK_API_BASE_URL as string | undefined) ?? '';
const TRIMMED_APK_API_BASE = RAW_APK_API_BASE.trim().replace(/\/+$/, '');
const EXPLICIT_APK_API_BASE = /^https?:\/\//i.test(TRIMMED_APK_API_BASE)
  ? TRIMMED_APK_API_BASE
  : '';

export function resolveApiBaseUrl(): string {
  if (EXPLICIT_API_BASE) return EXPLICIT_API_BASE;

  if (typeof window !== 'undefined') {
    const origin = window.location?.origin ?? '';
    const isNativeOrigin =
      isCapacitorNativeRuntime() ||
      origin === 'capacitor://localhost' ||
      origin === 'ionic://localhost' ||
      (isApkMode() && /^https?:\/\/localhost(?::\d+)?$/i.test(origin));

    if (isNativeOrigin) {
      try {
        const stored = (localStorage.getItem('railone_server_url') ?? '').trim().replace(/\/+$/, '');
        if (/^https?:\/\//i.test(stored)) return stored;
      } catch {
        // ignore storage errors
      }
      return EXPLICIT_APK_API_BASE || DEFAULT_APK_BACKEND_ORIGIN;
    }
  }

  return '';
}

export function apiUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  const base = resolveApiBaseUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

