import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildViteMiddlewareServerOptions,
  isHmrDisabledEnv,
  isViteClientModuleId,
  patchViteClientSourceForDisabledHmr,
} from './viteHmrPatch';

test('isHmrDisabledEnv parses DISABLE_HMR flag safely', () => {
  assert.equal(isHmrDisabledEnv('true'), true);
  assert.equal(isHmrDisabledEnv(' TRUE '), true);
  assert.equal(isHmrDisabledEnv('false'), false);
  assert.equal(isHmrDisabledEnv(undefined), false);
});

test('buildViteMiddlewareServerOptions disables ws and hmr when DISABLE_HMR=true', () => {
  const httpServer = http.createServer();
  try {
    assert.deepEqual(buildViteMiddlewareServerOptions({ httpServer, disableHmr: true }), {
      middlewareMode: true,
      hmr: false,
      ws: false,
    });
    const enabled = buildViteMiddlewareServerOptions({ httpServer, disableHmr: false });
    assert.equal(enabled.middlewareMode, true);
    assert.equal(enabled.hmr, true);
    assert.deepEqual(enabled.ws, { server: httpServer });
  } finally {
    httpServer.close();
  }
});

test('isViteClientModuleId matches vite client entry paths only', () => {
  assert.equal(
    isViteClientModuleId('/app/applet/node_modules/vite/dist/client/client.mjs?v=123'),
    true,
  );
  assert.equal(
    isViteClientModuleId('C:\\repo\\node_modules\\vite\\dist\\client\\client.mjs'),
    true,
  );
  assert.equal(isViteClientModuleId('/app/applet/src/App.tsx'), false);
});

test('patchViteClientSourceForDisabledHmr replaces WebSocket transport with a no-op', () => {
  const sampleClient = `
const normalizeModuleRunnerTransport = (t) => t;
const createWebSocketModuleRunnerTransport = (options) => {
  return {
    async connect() {
      const socket = new WebSocket("ws://localhost:24678");
      if (!socket) { throw new Error("WebSocket closed without opened."); }
    },
    disconnect() {},
    send(d) { return d; }
  };
};
console.debug("[vite] connecting...");
const transport = normalizeModuleRunnerTransport(createWebSocketModuleRunnerTransport({}));
export { ErrorOverlay, createHotContext, updateStyle };
`;

  const patched = patchViteClientSourceForDisabledHmr(
    sampleClient,
    '/app/applet/node_modules/vite/dist/client/client.mjs',
  );
  assert.ok(patched);
  assert.equal(patched.includes('new WebSocket'), false);
  assert.equal(patched.includes('WebSocket closed without opened.'), false);
  assert.equal(patched.includes('[vite] connecting...'), false);
  assert.equal(patched.includes('export { ErrorOverlay, createHotContext, updateStyle };'), true);
});
