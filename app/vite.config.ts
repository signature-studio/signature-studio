import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import { assetsMiddleware } from './tools/assets-middleware.ts';
import { perfLogPath, perfMiddleware } from './tools/perf-middleware.ts';
import { CSP, ISOLATION_HEADERS, PRIVACY_HEADERS } from './shared/headers.ts';
import {
  CLIENT_ERROR_FORWARDED_HEADER,
  CLIENT_ERROR_MAX_BODY,
  CLIENT_ERROR_PATH,
  checkClientErrorRequest,
  parseClientErrorBody,
} from './shared/client-error.ts';
import {
  NET_MAX_REQ_BYTES,
  NET_RELAY_PATH,
  WV2_BRIDGE_PATH,
  WV2_PREFIX,
  handleNetRelay,
  handleWv2BridgeScript,
  handleWv2Proxy,
} from './shared/net-proxy.ts';

function readIncomingBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = NET_MAX_REQ_BYTES + 65536;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > cap) {
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

// POST /api/client-error (L-129) here: the checks, the size limit and the body parse of the Worker, then 204 with no body. No bridge is bound in development, so nothing is forwarded (the Worker's answer for an unbound preview).
function clientErrorMiddleware() {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx < 0 ? rawUrl : rawUrl.slice(0, qIdx);
    if (pathname !== CLIENT_ERROR_PATH) {
      next();
      return;
    }
    const reply = (status: number, body: string | null, extra: Record<string, string> = {}): void => {
      const h: Record<string, string> = {
        ...ISOLATION_HEADERS,
        ...PRIVACY_HEADERS,
        'Cache-Control': 'no-store',
        [CLIENT_ERROR_FORWARDED_HEADER]: 'no',
        ...extra,
      };
      if (body !== null) h['Content-Type'] = 'text/plain; charset=utf-8';
      res.writeHead(status, h);
      res.end(body ?? undefined);
    };
    const c = checkClientErrorRequest({
      method: req.method ?? 'GET',
      contentType: req.headers['content-type'],
      contentLength: req.headers['content-length'],
      origin: req.headers.origin,
      host: req.headers.host,
      secFetchSite: req.headers['sec-fetch-site'],
    });
    if (!c.ok) {
      reply(c.status, c.body, c.allow ? { Allow: c.allow } : {});
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > CLIENT_ERROR_MAX_BODY) {
        refused = true;
        reply(413, `the error report is at most ${CLIENT_ERROR_MAX_BODY} bytes\n`);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      const parsed = parseClientErrorBody(new Uint8Array(Buffer.concat(chunks)));
      if (parsed.ok) reply(204, null);
      else reply(parsed.status, parsed.body);
    });
    req.on('error', () => {
      /* the page went away: nothing to answer */
    });
  };
}

function netProxyMiddleware() {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx < 0 ? rawUrl : rawUrl.slice(0, qIdx);
    const isNet = pathname === NET_RELAY_PATH;
    const isBridge = pathname === WV2_BRIDGE_PATH;
    const isWv2 = pathname.startsWith(WV2_PREFIX);
    if (!isNet && !isBridge && !isWv2) {
      next();
      return;
    }
    void (async () => {
      try {
        const host = req.headers.host ?? '127.0.0.1:4173';
        const fullUrl = `http://${host}${rawUrl}`;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        const method = (req.method ?? 'GET').toUpperCase();
        const body = method !== 'GET' && method !== 'HEAD' ? await readIncomingBody(req) : null;
        const init: RequestInit = { method, headers };
        if (body !== null) init.body = body.slice().buffer as ArrayBuffer;
        const webReq = new Request(fullUrl, init);
        const webRes = isBridge
          ? handleWv2BridgeScript()
          : isNet
            ? await handleNetRelay(webReq)
            : await handleWv2Proxy(webReq);
        const outHeaders: Record<string, string | string[]> = {};
        webRes.headers.forEach((val, key) => {
          if (key.toLowerCase() === 'set-cookie') return;
          outHeaders[key] = val;
        });
        const getSetCookie = (webRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
        const cookies = typeof getSetCookie === 'function' ? getSetCookie.call(webRes.headers) : [];
        if (cookies.length > 0) outHeaders['set-cookie'] = cookies;
        res.writeHead(webRes.status, outHeaders);
        const buf = new Uint8Array(await webRes.arrayBuffer());
        res.end(buf);
      } catch (err) {
        if (isNet) {
          res.writeHead(200, {
            ...ISOLATION_HEADERS,
            ...PRIVACY_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
            'X-Net-Status': '0',
            'X-Net-Error-Code': '-1',
            'X-Net-Error': String((err as Error)?.message ?? err)
              .replace(/[\r\n]/g, ' ')
              .slice(0, 200),
            'X-Net-Headers': 'W10=',
          });
          res.end();
          return;
        }
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(`local proxy error: ${String((err as Error)?.message ?? err)}`);
      }
    })();
  };
}

// /assets/ is reserved for the big assets (R2 in production), so the build puts its own files under /static/.
// SS_ASSETS_DIR: the directory served at /assets/ (large, product-derived assets are not in git: wasm, packs, manifest.json)
const assetsDir = process.env.SS_ASSETS_DIR ?? '';

// SS_PERF_LOG: where POST /__perf (the page's measurement beacon, decision 0152) appends its JSONL; default: perf-log.jsonl in the parent directory of SS_ASSETS_DIR
const perfLog = perfLogPath(process.env);

function flAssets(): Plugin {
  return {
    name: 'ss-assets',
    configureServer(server) {
      server.middlewares.use(clientErrorMiddleware());
      server.middlewares.use(netProxyMiddleware());
      server.middlewares.use(perfMiddleware(perfLog));
      server.middlewares.use(assetsMiddleware(assetsDir));
    },
    configurePreviewServer(server) {
      server.middlewares.use(clientErrorMiddleware());
      server.middlewares.use(netProxyMiddleware());
      server.middlewares.use(perfMiddleware(perfLog));
      server.middlewares.use(assetsMiddleware(assetsDir));
    },
  };
}

const headers = { ...ISOLATION_HEADERS, ...PRIVACY_HEADERS };

// Vite answers only localhost and IP addresses by default; behind `tailscale serve` the Host header is the tailnet's MagicDNS name (<machine>.<tailnet>.ts.net)
const allowedHosts = ['.ts.net'];

export default defineConfig({
  plugins: [flAssets()],
  worker: { format: 'es' },
  build: {
    target: 'es2023',
    assetsDir: 'static',
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: { host: '127.0.0.1', port: 5173, strictPort: false, headers, allowedHosts, fs: { strict: true } },
  // the preview server serves the production build, so it also carries the Content-Security-Policy of the Worker
  preview: { host: '127.0.0.1', port: 4173, headers: { ...headers, 'Content-Security-Policy': CSP }, allowedHosts },
});
