// Copied from archive/e2e-old/e2e/cdp.mjs (this repository). Changed: the Chrome command is fixed (google-chrome on PATH), the stdout and devShm options and the
// memory sampler are not here (boot.mjs does not use them). Dependency-free Chrome DevTools Protocol helper: launch a headless Chrome with a throw-away profile,
// talk CDP over node's built-in WebSocket, shut everything down. Only the processes that descend from the Chrome started here are looked at or signalled.
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';

const CHROME = 'google-chrome';
export const LAUNCH_TIMEOUT_MS = 60000;
export const REQUEST_TIMEOUT_MS = 2000;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function procTable() {
  const out = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = +st.slice(st.lastIndexOf(')') + 2).split(' ')[1];
      out.set(+d, ppid);
    } catch { /* process gone */ }
  }
  return out;
}

export function descendants(root) {
  const t = procTable();
  const kids = new Map();
  for (const [pid, ppid] of t) { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid); }
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const k of kids.get(out[i]) || []) out.push(k);
  return out;
}

export async function launchChrome({
  profile,
  extraArgs = [],
  url = 'about:blank',
  chromeBin = CHROME,
  launchTimeoutMs = LAUNCH_TIMEOUT_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  pollIntervalMs = 100,
}) {
  const port = await freePort();
  fs.mkdirSync(profile, { recursive: true });
  // --enable-unsafe-swiftshader: Chrome 159+ disables automatic SwiftShader WebGL2 fallback under --disable-gpu on GPU-less headless runners
  const args = [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--enable-unsafe-swiftshader', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--mute-audio', ...extraArgs, url,
  ];
  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let spawnError = null;
  proc.on('error', (err) => { spawnError = err; });
  proc.stderr.on('data', (d) => { if (stderr.length < 200000) stderr += d; });
  // a cold start (a new profile, a loaded machine) can take more than 10 s to open the DevTools port: the wait is by time, and ends early when Chrome has exited
  const deadline = Date.now() + launchTimeoutMs;
  let ws = null;
  while (!ws && !spawnError && proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      ws = await r.json();
    } catch {
      const waitMs = Math.min(pollIntervalMs, deadline - Date.now());
      if (waitMs > 0 && !spawnError && proc.exitCode === null && proc.signalCode === null) await sleep(waitMs);
    }
  }
  if (!ws) {
    try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    const detail = spawnError ? `${spawnError.message}${stderr ? '; ' + stderr : ''}` : stderr;
    throw new Error('Chrome did not start: ' + detail.slice(0, 500));
  }
  return { proc, port, profile, version: ws, args, getStderr: () => stderr };
}

export class Cdp {
  constructor(wsUrl) {
    this.nextId = 1; this.pending = new Map(); this.handlers = []; this.closed = false;
    this.ws = new WebSocket(wsUrl);
    this.opened = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = (e) => rej(new Error('ws error')); });
    this.ws.onclose = () => { this.closed = true; for (const [, p] of this.pending) p.reject(new Error('ws closed')); this.pending.clear(); };
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message + ' (' + JSON.stringify(m.error.data || '') + ')')); else p.resolve(m.result);
      } else for (const h of this.handlers) h(m);
    };
  }
  on(h) { this.handlers.push(h); }
  send(method, params = {}, sessionId) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('ws closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

export async function shutdown(chrome, cdp) {
  const pids = descendants(chrome.proc.pid);
  const exited = new Promise((r) => chrome.proc.once('exit', r));
  try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch { /* browser closed the socket */ }
  cdp.close();
  await Promise.race([exited, sleep(8000)]);
  await sleep(500);
  for (const pid of pids.reverse()) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`--user-data-dir=${chrome.profile}`)
        && !fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--type=')) continue;
      process.kill(pid, 'SIGKILL');
    } catch { /* gone */ }
  }
}
