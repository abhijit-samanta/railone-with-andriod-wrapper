export interface RuntimePlatformInput {
  viteAppMode?: string;
  isNativePlatform?: boolean;
}

export const DEFAULT_APK_BACKEND_ORIGIN =
  'https://ais-pre-slqhnb4iovmbfiqjjlelu7-76450375319.asia-southeast1.run.app';

export const FIREBASE_HOSTING_ORIGIN = 'https://gen-lang-client-0685363798.web.app';
export const FIREBASE_HOSTING_ALT_ORIGIN = 'https://gen-lang-client-0685363798.firebaseapp.com';
export const FIREBASE_WEB_ADMIN_URL = `${FIREBASE_HOSTING_ORIGIN}/admin`;

export function shouldUseApkMode(input: RuntimePlatformInput): boolean {
  const mode = (input.viteAppMode ?? '').trim().toLowerCase();
  if (mode === 'apk') return true;
  return Boolean(input.isNativePlatform);
}

export function shouldUseWebAdminMode(input: RuntimePlatformInput): boolean {
  if (shouldUseApkMode(input)) return false;
  const mode = (input.viteAppMode ?? '').trim().toLowerCase();
  return mode === 'web-admin';
}

export function isCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean };
  };
  return Boolean(win.Capacitor?.isNativePlatform?.());
}

export function isApkMode(): boolean {
  return shouldUseApkMode({
    viteAppMode: import.meta.env.VITE_APP_MODE as string | undefined,
    isNativePlatform: isCapacitorNativeRuntime(),
  });
}

export function isWebAdminMode(): boolean {
  return shouldUseWebAdminMode({
    viteAppMode: import.meta.env.VITE_APP_MODE as string | undefined,
    isNativePlatform: isCapacitorNativeRuntime(),
  });
}
