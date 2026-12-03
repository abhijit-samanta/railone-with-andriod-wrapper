import type http from 'node:http';
import type { Plugin } from 'vite';

export function isHmrDisabledEnv(value: string | undefined): boolean {
  return String(value ?? '').trim().toLowerCase() === 'true';
}

export function buildViteMiddlewareServerOptions(options: {
  httpServer: http.Server;
  disableHmr: boolean;
}) {
  if (options.disableHmr) {
    return {
      middlewareMode: true as const,
      hmr: false as const,
      ws: false as const,
    };
  }
  return {
    middlewareMode: true as const,
    hmr: true as const,
    ws: { server: options.httpServer },
  };
}

export function isViteClientModuleId(id: string): boolean {
  const cleanId = id.split('?')[0].split('#')[0].replace(/\\/g, '/');
  return (
    cleanId.endsWith('/vite/dist/client/client.mjs') ||
    cleanId.endsWith('/vite/dist/client/bundledDevClient.mjs')
  );
}

function findMatchingBraceEnd(source: string, openBraceIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;

  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

const NOOP_WS_TRANSPORT_DEF =
  'const createWebSocketModuleRunnerTransport = () => ({\n' +
  '\tasync connect() {},\n' +
  '\tdisconnect() {},\n' +
  '\tsend() {}\n' +
  '});';

export function patchViteClientSourceForDisabledHmr(code: string, id: string): string | null {
  if (!isViteClientModuleId(id)) {
    return null;
  }

  const markerMatch = /const createWebSocketModuleRunnerTransport\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/.exec(
    code,
  );
  if (!markerMatch || markerMatch.index === undefined) {
    return null;
  }

  const startIndex = markerMatch.index;
  const openBraceIndex = startIndex + markerMatch[0].length - 1;
  const closeBraceIndex = findMatchingBraceEnd(code, openBraceIndex);
  if (closeBraceIndex === -1) {
    return null;
  }

  let endIndex = closeBraceIndex + 1;
  if (code[endIndex] === ';') {
    endIndex += 1;
  }

  let patched = code.slice(0, startIndex) + NOOP_WS_TRANSPORT_DEF + code.slice(endIndex);
  patched = patched.replace(/console\.debug\(["']\[vite\] connecting\.\.\.["']\);\s*/g, '');
  return patched;
}

export function createDisableHmrClientPlugin(): Plugin {
  return {
    name: 'railone:disable-hmr-client-ws',
    enforce: 'post',
    transform(code, id) {
      const patched = patchViteClientSourceForDisabledHmr(code, id);
      if (!patched) return null;
      return { code: patched, map: null };
    },
  };
}
