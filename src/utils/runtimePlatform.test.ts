import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIREBASE_WEB_ADMIN_URL,
  shouldUseApkMode,
  shouldUseWebAdminMode,
} from './runtimePlatform';

test('shouldUseApkMode returns true when VITE_APP_MODE is apk or Capacitor native is true', () => {
  assert.equal(shouldUseApkMode({ viteAppMode: 'apk', isNativePlatform: false }), true);
  assert.equal(shouldUseApkMode({ viteAppMode: 'APK', isNativePlatform: false }), true);
  assert.equal(shouldUseApkMode({ viteAppMode: 'web', isNativePlatform: true }), true);
  assert.equal(shouldUseApkMode({ viteAppMode: undefined, isNativePlatform: true }), true);
});

test('shouldUseApkMode returns false on standard Web runtime', () => {
  assert.equal(shouldUseApkMode({ viteAppMode: undefined, isNativePlatform: false }), false);
  assert.equal(shouldUseApkMode({ viteAppMode: 'web', isNativePlatform: false }), false);
  assert.equal(shouldUseApkMode({}), false);
});

test('shouldUseWebAdminMode enables admin build only outside APK runtime', () => {
  assert.equal(shouldUseWebAdminMode({ viteAppMode: 'web-admin', isNativePlatform: false }), true);
  assert.equal(shouldUseWebAdminMode({ viteAppMode: 'web-admin', isNativePlatform: true }), false);
  assert.equal(shouldUseWebAdminMode({ viteAppMode: 'apk', isNativePlatform: false }), false);
  assert.equal(FIREBASE_WEB_ADMIN_URL, 'https://gen-lang-client-0685363798.web.app/admin');
});
