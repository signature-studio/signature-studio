// The production delivery for the test (method a): the Worker of app/worker/index.ts under `wrangler dev --local`, with its ASSETS (app/dist) and its R2
// bucket (the bucket of app/wrangler.jsonc, binding ASSETS_BUCKET) filled with the bundle under the keys ss-build upload uses:
//   br/<bundle>/<rel>          -> key <bundle>/<rel>, Content-Encoding br, Cache-Control "max-age=31536000, immutable", Content-Type mimeFor(<rel>)   (aws s3 sync br ...)
//   raw/<bundle>/vfs/*.chk     -> key <bundle>/<rel>, identity (no Content-Encoding), Cache-Control "max-age=31536000, immutable", Content-Type mimeFor(<rel>)   (aws s3 sync raw --include "*/vfs/*.chk" ...)
//   raw/<bundle>/<other rel>   -> key <bundle>/<rel>, identity (no Content-Encoding), Cache-Control "no-cache", Content-Type mimeFor(<rel>)   (aws s3 sync raw --exclude "*/vfs/*.chk" ...)
//   raw/<bundle>/manifest.json -> keys <bundle>/manifest.json and manifest.json, Content-Type application/json, Cache-Control "no-cache"   (aws s3 sync raw ... / aws s3 cp ...)
// Access: the Worker's own check runs. ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_CERTS_URL are given on the wrangler command line only (lib/access.mjs makes them for this run).
// The bucket name and the account of the product are read from app/wrangler.jsonc at run time (the bucket's binding name, ASSETS_BUCKET, is the only name written here).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { makeAccess, startJwks } from './access.mjs';
import { mimeFor } from '../../../app/shared/headers.ts';

export const BR_CACHE = 'max-age=31536000, immutable';
export const RAW_CACHE = 'no-cache';
const RAW_IMMUTABLE_CHUNK_RE = /(?:^|\/)vfs\/.*\.chk$/;
const SEED_CONCURRENCY = 8;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

// the environment of the wrangler child: the job's variables, but no credentials (names with TOKEN, SECRET, KEY, PEM, PASSWORD, or the job's service prefixes)
const cleanEnv = () => {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(AWS|R2|GH|GITHUB|OPENCODE)|TOKEN|SECRET|KEY|PEM|PASSWORD/i.test(k)) out[k] = v;
  return { ...out, WRANGLER_SEND_METRICS: 'false', CI: '1' };
};

const cmpPosix = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** recursively lists regular files under `rootDir` as sorted POSIX `/` relative paths (symlinks skipped) */
function listFilesRecursive(rootDir) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(rootDir, '');
  out.sort(cmpPosix);
  return out;
}

/** Cache-Control for an identity-encoded raw/<bundle>/<rel> object, matching ss-build's aws s3 sync filter (vfs/*.chk is immutable, other raw files are no-cache) */
function rawCacheControl(rel) {
  return RAW_IMMUTABLE_CHUNK_RE.test(rel) ? BR_CACHE : RAW_CACHE;
}

/** the bucket's keys of one bundle: recursive br files, recursive non-manifest raw files not in br, and the manifests (the same keys and metadata as ss-build upload's aws s3 commands) */
export function bundleObjects(bundleDir, brDir, bundle) {
  const brFiles = listFilesRecursive(brDir).filter((rel) => rel !== 'manifest.json');
  const brSet = new Set(brFiles);
  const objects = brFiles.map((rel) => ({
    key: `${bundle}/${rel}`,
    file: path.join(brDir, ...rel.split('/')),
    httpMetadata: { contentType: mimeFor(rel), contentEncoding: 'br', cacheControl: BR_CACHE },
  }));
  for (const rel of listFilesRecursive(bundleDir)) {
    if (rel === 'manifest.json' || brSet.has(rel)) continue;
    objects.push({
      key: `${bundle}/${rel}`,
      file: path.join(bundleDir, ...rel.split('/')),
      httpMetadata: { contentType: mimeFor(rel), cacheControl: rawCacheControl(rel) },
    });
  }
  objects.sort((a, b) => cmpPosix(a.key, b.key));
  const manifest = path.join(bundleDir, 'manifest.json');
  objects.push({ key: `${bundle}/manifest.json`, file: manifest, httpMetadata: { contentType: 'application/json', cacheControl: RAW_CACHE } });
  objects.push({ key: 'manifest.json', file: manifest, httpMetadata: { contentType: 'application/json', cacheControl: RAW_CACHE } });
  return objects;
}

/** writes `objects` into an R2Bucket handle with bounded concurrency; returns total bytes written */
export async function putBucketObjects(bucket, objects, concurrency = SEED_CONCURRENCY) {
  if (!bucket || typeof bucket.put !== 'function') throw new Error('the Worker has no ASSETS_BUCKET binding');
  if (objects.length === 0) return 0;
  let bytes = 0;
  let next = 0;
  let failed = false;
  const lanes = Math.max(1, Math.min(Number(concurrency) || SEED_CONCURRENCY, objects.length));
  const lane = async () => {
    while (!failed && next < objects.length) {
      const o = objects[next++];
      try {
        const body = await fs.promises.readFile(o.file);
        await bucket.put(o.key, body, { httpMetadata: o.httpMetadata });
        bytes += body.length;
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: lanes }, () => lane()));
  const firstErr = results.find((r) => r.status === 'rejected');
  if (firstErr) throw firstErr.reason;
  return bytes;
}

/** writes the bundle into the local R2 (the state wrangler dev reads: persist path <stateDir>/v3) */
export async function seedBucket({ appDir, stateDir, objects, log }) {
  const wrangler = await import(pathToFileURL(createRequire(path.join(appDir, 'package.json')).resolve('wrangler')).href);
  const proxy = await wrangler.getPlatformProxy({ configPath: path.join(appDir, 'wrangler.jsonc'), persist: { path: path.join(stateDir, 'v3') }, remoteBindings: false });
  let bytes = 0;
  try {
    bytes = await putBucketObjects(proxy.env.ASSETS_BUCKET, objects);
  } finally {
    await proxy.dispose();
  }
  log(`seeded ${objects.length} objects, ${bytes} bytes, into the local bucket`);
  return { objects: objects.length, bytes };
}

/** Strips ANSI escapes, control chars, and token-like secrets from a wrangler log tail. */
export function sanitizeLogTail(raw = '', n = 4000) {
  const s = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_TOKEN]')
    .trimEnd();
  return n > 0 && s.length > n ? s.slice(-n) : s;
}

/**
 * Polls `probe(signal)` until it returns a truthy value or `timeoutMs` elapses,
 * aborting immediately if `child` emits `exit` or `error` before readiness.
 */
export async function waitForWorkerReady({ child, probe, timeoutMs, pollMs = 300, what }) {
  const formatExit = (code, sig) =>
    sig
      ? `wrangler dev exited before ready (signal ${sig}, exit code ${code ?? 'null'})`
      : `wrangler dev exited before ready (exit code ${code})`;

  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(formatExit(child.exitCode, child.signalCode));
  }

  const ac = new AbortController();
  let earlyFailure = null;
  let onEarlyReject = null;
  const earlyExitPromise = new Promise((_, reject) => {
    onEarlyReject = reject;
  });
  earlyExitPromise.catch(() => {});

  const failEarly = (err) => {
    if (earlyFailure) return;
    earlyFailure = err;
    ac.abort(err);
    onEarlyReject?.(err);
  };
  const onExit = (code, sig) => failEarly(new Error(formatExit(code, sig)));
  const onError = (err) => failEarly(new Error(`wrangler dev failed to start: ${err?.message ?? err}`));

  child.once('exit', onExit);
  child.once('error', onError);

  const sleepOrAbort = (ms) =>
    new Promise((resolve, reject) => {
      if (earlyFailure) {
        reject(earlyFailure);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(earlyFailure ?? new Error('wrangler dev aborted'));
      };
      const timer = setTimeout(() => {
        ac.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });

  const t0 = Date.now();
  try {
    for (;;) {
      if (earlyFailure) throw earlyFailure;
      let v = null;
      try {
        const probePromise = Promise.resolve().then(() => probe(ac.signal));
        probePromise.catch(() => {});
        v = await Promise.race([probePromise, earlyExitPromise]);
      } catch {
        if (earlyFailure) throw earlyFailure;
        v = null;
      }
      if (earlyFailure) throw earlyFailure;
      if (v) return v;
      const remaining = timeoutMs - (Date.now() - t0);
      if (remaining <= 0) throw new Error(`timeout ${timeoutMs} ms: ${what}`);
      await sleepOrAbort(Math.min(pollMs, remaining));
    }
  } finally {
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

/**
 * The Access in front of the Worker, as the test makes it: a proxy that adds the token to each request that comes without one. The production's Access gate does this for
 * every request it forwards, the worklet's module request included; Chromium sends a page's extra headers with the page's requests only, so the worklet's request
 * (no token) would be refused by the Worker's own check. The Worker's check is the same (it reads Cf-Access-Jwt-Assertion); the requests that carry a token pass unchanged.
 */
function startAccessProxy(upstreamPort, newToken) {
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers };
    if (!headers['cf-access-jwt-assertion']) headers['cf-access-jwt-assertion'] = newToken();
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`${e?.message ?? e}\n`);
    });
    req.pipe(up);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

/**
 * Starts the delivery: seeds the bucket, runs `wrangler dev --local` on the Worker (app/), waits until the Worker answers with a token.
 * Returns { origin, upstream, token, delivery: 'a', access, close(), wranglerLog() }: origin is the page's (the Access proxy in front of the Worker),
 * upstream is the Worker's own address (the served-headers probe asks it directly: its gate check needs a request without a token).
 */
export async function startDelivery({ appDir, workDir, objects, log }) {
  const access = makeAccess();
  const jwks = await startJwks(access.jwk);
  const stateDir = path.join(workDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  await seedBucket({ appDir, stateDir, objects, log });
  const port = await freePort();
  const inspector = await freePort();
  const logFile = path.join(workDir, 'wrangler.log');
  const out = fs.openSync(logFile, 'w');
  const args = [
    path.join(appDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev', '--config', path.join(appDir, 'wrangler.jsonc'),
    '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector), '--persist-to', stateDir,
    '--show-interactive-dev-session=false',
    '--var', `ACCESS_TEAM_DOMAIN:${access.team}`, '--var', `ACCESS_AUD:${access.aud}`, '--var', `ACCESS_CERTS_URL:${jwks.url}`,
  ];
  const child = spawn(process.execPath, args, { cwd: appDir, env: cleanEnv(), stdio: ['ignore', out, out], detached: true });
  const origin = `http://127.0.0.1:${port}`;
  const probe = async (signal) => {
    const r = await fetch(`${origin}/`, {
      headers: { 'Cf-Access-Jwt-Assertion': access.token() },
      signal: AbortSignal.any([AbortSignal.timeout(3000), signal]),
    });
    await r.body?.cancel();
    return r.status === 200 ? r : null;
  };
  try {
    await waitForWorkerReady({
      child,
      probe,
      timeoutMs: 180000,
      what: 'the Worker answers 200 under wrangler dev --local',
    });
  } catch (e) {
    await stopChild(child, jwks, out);
    throw new Error(formatDeliveryFailure(e, logFile));
  }
  const proxy = await startAccessProxy(port, () => access.token());
  const pageOrigin = `http://127.0.0.1:${proxy.port}`;
  log(`delivery a: wrangler dev --local on ${origin}, the page on ${pageOrigin} (Access in front)`);
  live = {
    origin: pageOrigin, upstream: origin, delivery: 'a', token: access.token(),
    accessEnv: { ACCESS_TEAM_DOMAIN: access.team, ACCESS_AUD: access.aud, ACCESS_CERTS_URL: jwks.url },
    newToken: () => access.token(),
    close: async () => { live = null; await proxy.close().catch(() => {}); await stopChild(child, jwks, out); },
    wranglerLog: () => tail(logFile),
  };
  return live;
}

/** the delivery of this run while it runs (null before and after): the delivery area's scenarios read the test Access settings and the Worker's own address from it */
let live = null;
export const liveDelivery = () => live;

/**
 * test only (tools/e2e/test): the delivery of this run without wrangler. The Worker runs in this process (workerFetch), with the Access settings of lib/access.mjs
 * (a JWKS served on 127.0.0.1). The Worker's check runs unchanged; no product setting is read.
 */
export async function inProcessDelivery() {
  const access = makeAccess();
  const jwks = await startJwks(access.jwk);
  live = {
    origin: null, upstream: null, delivery: 'in-process', token: access.token(),
    accessEnv: { ACCESS_TEAM_DOMAIN: access.team, ACCESS_AUD: access.aud, ACCESS_CERTS_URL: jwks.url },
    newToken: () => access.token(),
    close: async () => { live = null; await jwks.close().catch(() => {}); },
    wranglerLog: () => '',
  };
  return live;
}

export function readSanitizedLogTail(file, n = 4000) {
  try {
    return sanitizeLogTail(fs.readFileSync(file, 'utf8'), n);
  } catch {
    return '';
  }
}

export function formatDeliveryFailure(err, logFile, maxChars = 4000) {
  const msg = err instanceof Error ? err.message : String(err);
  const logTail = logFile ? readSanitizedLogTail(logFile, maxChars) : '';
  return logTail ? `${msg}\n--- wrangler log (tail) ---\n${logTail}` : msg;
}

function tail(file, n = 4000) {
  return readSanitizedLogTail(file, n);
}

async function stopChild(child, jwks, fd) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    let timer;
    await Promise.race([
      exited,
      new Promise((r) => {
        timer = setTimeout(r, 8000);
      }),
    ]);
    clearTimeout(timer);
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  await jwks.close().catch(() => {});
  try { fs.closeSync(fd); } catch { /* closed */ }
}
