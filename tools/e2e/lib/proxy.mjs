// A forward proxy for the browser (Issue #1408). Production's access service adds the application token to every request of the page, the audio
// worklet's module included (a worklet's fetch carries none of the page's extra headers, so a local delivery answers it with 403). The browser sends its
// requests to the delivery's origin through this proxy, and the proxy adds the token to a request that has none. Only the delivery's origin is served;
// any other host gets 502. The token is the run's (lib/access.mjs), so the Worker verifies it as it verifies the page's.
import http from 'node:http';

const DROP = ['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade'];
const RETRY_BODY_LIMIT = 256 * 1024;
const TRANSIENT_NET_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED']);

function bufferRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('request body exceeded retry buffer limit'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startProxy({ origin, token }) {
  const target = new URL(origin);
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, origin); } catch { res.writeHead(400).end(); return; }
    if (url.host !== target.host) { res.writeHead(502).end(); return; }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!DROP.includes(k)) headers[k] = v;
    headers.host = target.host;
    if (!headers['cf-access-jwt-assertion']) headers['cf-access-jwt-assertion'] = token;

    const method = req.method ?? 'GET';
    const contentLength = headers['content-length'] !== undefined ? Number(headers['content-length']) : null;
    const canBufferRetry =
      method === 'GET' ||
      method === 'HEAD' ||
      (method === 'POST' && contentLength !== null && Number.isFinite(contentLength) && contentLength >= 0 && contentLength <= RETRY_BODY_LIMIT);

    const forward = (bodyBuf, attempt) => {
      if (res.writableEnded || res.destroyed) return;
      const up = http.request({ host: target.hostname, port: target.port, path: url.pathname + url.search, method, headers }, (r) => {
        r.once('end', () => res.off('close', onClientClose));
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      const onClientClose = () => { if (!res.writableEnded) up.destroy(); };
      res.once('close', onClientClose);
      up.on('error', (err) => {
        res.off('close', onClientClose);
        if (attempt === 0 && bodyBuf !== null && !res.headersSent && !res.destroyed && TRANSIENT_NET_ERRORS.has(err?.code)) {
          setTimeout(() => forward(bodyBuf, 1), 100);
          return;
        }
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      if (bodyBuf !== null) {
        if (bodyBuf.length > 0) up.write(bodyBuf);
        up.end();
      } else {
        req.pipe(up);
      }
    };

    if (canBufferRetry) {
      bufferRequestBody(req, RETRY_BODY_LIMIT)
        .then((buf) => forward(buf, 0))
        .catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); });
    } else {
      forward(null, 0);
    }
  });
  server.on('connect', (_req, sock) => { sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(() => r())) };
}
