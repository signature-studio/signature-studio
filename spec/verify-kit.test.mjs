import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import * as bootCdp from '../tools/boot-check/cdp.mjs';
import { bootError } from '../tools/boot-check/boot.mjs';
import { perfCheckError } from '../tools/boot-check/perf-check.mjs';
import { entryCheckOk } from '../tools/verify-kit/tools/entry-check.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_BUNDLE = path.join(ROOT, 'tools/verify-kit/verify-bundle.sh');
const ENV_SH = path.join(ROOT, 'tools/verify-kit/env.sh');
const ENTRY_CHECK = path.join(ROOT, 'tools/verify-kit/tools/entry-check.mjs');
const SDRIVE_A1 = path.join(ROOT, 'tools/verify-kit/tools/sdrive-a1.mjs');
const SDRIVE_LAT = path.join(ROOT, 'tools/verify-kit/tools/sdriveg2-lat.mjs');
const SDRIVE_EXPORT = path.join(ROOT, 'tools/verify-kit/tools/sdriveg2-export.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function runProc(cmd, args, { env = process.env, cwd = ROOT, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      reject(new Error(`process timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function buildFakeChromeScript() {
  return `#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const argVal = (prefix) => {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
};
const port = Number(argVal('--remote-debugging-port='));
const netlog = argVal('--log-net-log=');
const EMPTY_NETLOG = JSON.stringify({ constants: { logEventTypes: {} }, events: [] });
if (netlog) {
  fs.mkdirSync(path.dirname(netlog), { recursive: true });
  fs.writeFileSync(netlog, EMPTY_NETLOG);
}

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function evalExpr(expr) {
  if (expr.includes('getBoundingClientRect') && expr.includes('gw:')) {
    return JSON.stringify({ x: 0, y: 0, w: 1920, h: 1080, gw: 1920, gh: 1080 });
  }
  if (expr.includes('idles.length') && expr.includes('idleAt')) {
    return JSON.stringify({ state: 'engine-idle', exit: null, error: null, inputEvents: 0, idles: 25, idleAt: 100, lastIdleAgoMs: 10 });
  }
  if (expr.includes('deskDumpBase64') || expr.includes('deskWindows')) {
    return '';
  }
  if (expr.includes('pruned function')) {
    return JSON.stringify(0);
  }
  if (expr.includes('window.__app.timeline')) {
    return JSON.stringify({ idle: 100 });
  }
  if (expr.includes('storage.estimate')) {
    return JSON.stringify({ usage: 0, quota: 1000 });
  }
  if (expr.includes('hzInfo')) {
    return JSON.stringify(null);
  }
  return null;
}

const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'FakeChrome/1.0',
      'V8-Version': '1.0',
      'User-Agent': 'FakeChrome/1.0',
      webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/browser\`,
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\\r\\n' +
    'Upgrade: websocket\\r\\n' +
    'Connection: Upgrade\\r\\n' +
    \`Sec-WebSocket-Accept: \${accept}\\r\\n\\r\\n\`,
  );
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(need);
      if (opcode === 0x8) { socket.end(); return; }
      if (opcode === 0x9) { socket.write(encodeFrame(payload.toString('utf8'), 0x0a)); continue; }
      if (opcode !== 0x1) continue;
      const msg = JSON.parse(payload.toString('utf8'));
      let result = {};
      if (msg.method === 'Target.createBrowserContext') result = { browserContextId: 'ctx-1' };
      else if (msg.method === 'Target.createTarget') result = { targetId: 'tgt-1' };
      else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'ses-1' };
      else if (msg.method === 'Page.captureScreenshot') result = { data: '' };
      else if (msg.method === 'Runtime.evaluate') result = { result: { value: evalExpr(String(msg.params?.expression ?? '')) } };
      else if (msg.method === 'Browser.close') {
        socket.write(encodeFrame(JSON.stringify({ id: msg.id, result: {} })));
        if (netlog) fs.writeFileSync(netlog, EMPTY_NETLOG);
        socket.end();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 20);
        return;
      }
      socket.write(encodeFrame(JSON.stringify({ id: msg.id, result })));
    }
  });
});

server.listen(port, '127.0.0.1');
`;
}

test('A-23: verify-kit imports tools/boot-check/cdp.mjs directly with zero lib/cdp.mjs alias', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'tools/verify-kit/lib/cdp.mjs')), false);
  const browserSrc = fs.readFileSync(path.join(ROOT, 'tools/verify-kit/lib/browser.mjs'), 'utf8');
  assert.match(browserSrc, /from ['"]\.\.\/\.\.\/boot-check\/cdp\.mjs['"]/);
  const serveOnceFiles = fs.readdirSync(path.join(ROOT, 'tools/verify-kit')).filter((f) => /^serve-once.*\.mjs$/.test(f));
  assert.ok(serveOnceFiles.length > 0);
  for (const f of serveOnceFiles) {
    const src = fs.readFileSync(path.join(ROOT, 'tools/verify-kit', f), 'utf8');
    assert.match(src, /from ['"]\.\.\/boot-check\/cdp\.mjs['"]/, `${f} must import ../boot-check/cdp.mjs directly`);
    assert.doesNotMatch(src, /lib\/cdp\.mjs/, `${f} must not reference removed lib/cdp.mjs`);
  }
  assert.equal(bootCdp.LAUNCH_TIMEOUT_MS, 60000);
  assert.equal(bootCdp.REQUEST_TIMEOUT_MS, 2000);
});

test('A-23: launchChrome aborts immediately when spawned Chrome exits early (even with 60s default deadline)', async () => {
  const tmp = makeTempDir('vk-cdp-exit-');
  try {
    const fakeBin = writeExecutable(
      path.join(tmp, 'crash-chrome.sh'),
      '#!/bin/sh\necho "fake-chrome-crash" >&2\nexit 1\n',
    );
    const t0 = Date.now();
    await assert.rejects(
      () => bootCdp.launchChrome({ profile: path.join(tmp, 'prof'), chromeBin: fakeBin }),
      /Chrome did not start:[\s\S]*fake-chrome-crash/,
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 3000, `expected early abort < 3000ms, got ${elapsedMs}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A-23: launchChrome aborts immediately on spawn ENOENT without unhandled error crash', async () => {
  const tmp = makeTempDir('vk-cdp-enoent-');
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => bootCdp.launchChrome({ profile: path.join(tmp, 'prof'), chromeBin: path.join(tmp, 'does-not-exist') }),
      /Chrome did not start:[\s\S]*ENOENT/,
    );
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A-23: launchChrome aborts on stalled DevTools port via AbortSignal.timeout + deadline and kills child', async () => {
  const tmp = makeTempDir('vk-cdp-stall-');
  try {
    const pidFile = path.join(tmp, 'child.pid');
    const stallBin = writeExecutable(
      path.join(tmp, 'stall-chrome.mjs'),
      `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
const arg = process.argv.find((a) => a.startsWith('--remote-debugging-port='));
const port = Number(arg.split('=')[1]);
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const sockets = [];
const srv = net.createServer((s) => { sockets.push(s); /* accept TCP and intentionally never reply */ });
srv.listen(port, '127.0.0.1');
setInterval(() => {}, 60000);
`,
    );
    const t0 = Date.now();
    await assert.rejects(
      () => bootCdp.launchChrome({
        profile: path.join(tmp, 'prof'),
        chromeBin: stallBin,
        launchTimeoutMs: 500,
        requestTimeoutMs: 150,
        pollIntervalMs: 25,
      }),
      /Chrome did not start:/,
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs >= 350 && elapsedMs < 3000, `expected stall abort near 500ms, got ${elapsedMs}ms`);
    await bootCdp.sleep(100);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      assert.equal(alive, false, `stalled child pid ${pid} should have been killed`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A-23: launchChrome succeeds against a responsive DevTools /json/version endpoint', async () => {
  const tmp = makeTempDir('vk-cdp-ok-');
  let chrome = null;
  try {
    const okBin = writeExecutable(path.join(tmp, 'ok-chrome.mjs'), buildFakeChromeScript());
    chrome = await bootCdp.launchChrome({
      profile: path.join(tmp, 'prof'),
      chromeBin: okBin,
      launchTimeoutMs: 5000,
      requestTimeoutMs: 1000,
    });
    assert.equal(chrome.version.Browser, 'FakeChrome/1.0');
    assert.ok(chrome.port > 0);
  } finally {
    if (chrome) {
      try { chrome.proc.kill('SIGKILL'); } catch { /* gone */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T-10: verify-bundle.sh uses set -euo pipefail, passes bash -n, completes batches on per-run failure, and exits non-zero', async () => {
  const src = fs.readFileSync(VERIFY_BUNDLE, 'utf8');
  assert.match(src, /^set -euo pipefail$/m, 'verify-bundle.sh must enable set -euo pipefail');

  await execFileAsync('bash', ['-n', VERIFY_BUNDLE]);

  const tmp = makeTempDir('vk-bundle-sh-');
  try {
    const kitCopy = path.join(tmp, 'kit');
    fs.mkdirSync(path.join(kitCopy, 'tools'), { recursive: true });
    fs.copyFileSync(VERIFY_BUNDLE, path.join(kitCopy, 'verify-bundle.sh'));
    fs.copyFileSync(ENV_SH, path.join(kitCopy, 'env.sh'));

    const env = { ...process.env, HOME: tmp, REF: 'testref' };
    const helpRes = await runProc('bash', [path.join(kitCopy, 'verify-bundle.sh')], { env, cwd: kitCopy });
    assert.equal(helpRes.code, 0, `no-arg help should exit 0 under set -euo pipefail, stderr=${helpRes.stderr}`);
    assert.match(helpRes.stdout, /verify-bundle\.sh MODE/);

    const missingArgRes = await runProc('bash', [path.join(kitCopy, 'verify-bundle.sh'), 'fetch'], { env, cwd: kitCopy });
    assert.notEqual(missingArgRes.code, 0, 'fetch without bundle arg must fail closed under set -u');

    const runsLog = path.join(kitCopy, 'runs.log');
    fs.writeFileSync(
      path.join(kitCopy, 'tools/sdrive-a1.mjs'),
      `import fs from 'node:fs';
import path from 'node:path';
const idx = process.argv.indexOf('--scenarios');
const scn = idx >= 0 ? path.basename(process.argv[idx + 1]) : 'none';
fs.appendFileSync(${JSON.stringify(runsLog)}, scn + '\\n');
process.exit(process.env.STUB_FAIL === scn ? 1 : 0);
`,
    );

    const failBatch = await runProc('bash', [path.join(kitCopy, 'verify-bundle.sh'), 'scenes', 'chrome'], {
      env: { ...env, STUB_FAIL: 'scn-client.json' },
      cwd: kitCopy,
    });
    assert.equal(failBatch.code, 1, `scenes batch must exit non-zero when a run fails, stderr=${failBatch.stderr}`);
    assert.deepEqual(
      fs.readFileSync(runsLog, 'utf8').trim().split('\n'),
      ['scn-client.json', 'scn-plus.json', 'scn-alpha1.json'],
      'scenes batch must continue all runs even when the first run exits non-zero',
    );

    fs.rmSync(runsLog, { force: true });
    const passBatch = await runProc('bash', [path.join(kitCopy, 'verify-bundle.sh'), 'scenes', 'chrome'], {
      env,
      cwd: kitCopy,
    });
    assert.equal(passBatch.code, 0, `scenes batch must exit 0 when all runs pass, stderr=${passBatch.stderr}`);
    assert.deepEqual(fs.readFileSync(runsLog, 'utf8').trim().split('\n'), ['scn-client.json', 'scn-plus.json', 'scn-alpha1.json']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T-10: entryCheckOk and boot-check predicates reject incomplete, error, STAND-IN, and non-2xx beacon states', () => {
  const goodEntry = { final: { state: 'engine-idle', error: null, idle: 1200, standinText: false } };
  assert.equal(entryCheckOk(goodEntry), true);
  assert.equal(entryCheckOk({ ...goodEntry, exception: 'boom' }), false);
  assert.equal(entryCheckOk({}), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, state: 'running' } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, state: 'error' } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, state: 'exited' } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, state: 'no-app' } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, error: 'fatal' } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, idle: null } }), false);
  assert.equal(entryCheckOk({ final: { ...goodEntry.final, standinText: true } }), false);

  const goodBoot = { state: 'engine-idle', timelineIdle: 1200, standIn: false };
  assert.equal(bootError(goodBoot, true), null);
  assert.match(bootError({ ...goodBoot, state: 'running' }, true), /expected engine-idle/);
  assert.match(bootError({ ...goodBoot, standIn: true }, true), /STAND-IN/);
  assert.match(bootError({ ...goodBoot, timelineIdle: null, state: 'error' }, true), /before the first idle/);
  assert.match(bootError({ ...goodBoot, timelineIdle: null, state: null }, false), /no first idle/);

  const goodPerf = { ...goodBoot, beacon: { last: { status: 204 } } };
  assert.equal(perfCheckError(goodPerf, true), null);
  assert.equal(perfCheckError({ ...goodBoot, beacon: { last: { status: 200 } } }, true), null);
  assert.match(perfCheckError({ ...goodBoot, beacon: null }, true), /no beacon answered/);
  assert.match(perfCheckError({ ...goodBoot, beacon: { last: { status: null } } }, true), /no beacon answered/);
  assert.match(perfCheckError({ ...goodBoot, beacon: { last: { status: 0 } } }, true), /beacon HTTP status 0/);
  assert.match(perfCheckError({ ...goodBoot, beacon: { last: { status: 500 } } }, true), /beacon HTTP status 500/);
  assert.match(perfCheckError({ ...goodPerf, state: 'running' }, true), /expected engine-idle/);
  assert.match(perfCheckError({ ...goodPerf, standIn: true }, true), /STAND-IN/);
});

test('T-10: entry-check.mjs exits non-zero on missing args, caught exceptions, and error states, and 0 on healthy idle', async () => {
  const tmp = makeTempDir('vk-entry-');
  try {
    const missing = await runProc(process.execPath, [ENTRY_CHECK]);
    assert.equal(missing.code, 2);

    const makeFakeApp = (dirName, driverSource) => {
      const appDir = path.join(tmp, dirName);
      fs.mkdirSync(path.join(appDir, 'test/e2e'), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'test/e2e/firefox-driver.mjs'), driverSource);
      return appDir;
    };

    const excApp = makeFakeApp(
      'app-exc',
      `export async function openFirefox() {
        return { version: 'FakeFF/1', goto: async () => { throw new Error('nav boom'); }, ev: async () => '{}', close: async () => {} };
      }\n`,
    );
    const errApp = makeFakeApp(
      'app-err',
      `export async function openFirefox() {
        return {
          version: 'FakeFF/1',
          goto: async () => {},
          ev: async () => JSON.stringify({ state: 'error', error: 'engine-crash', idle: null, standinText: false }),
          close: async () => {},
        };
      }\n`,
    );
    const okApp = makeFakeApp(
      'app-ok',
      `export async function openFirefox() {
        return {
          version: 'FakeFF/1',
          goto: async () => {},
          ev: async () => JSON.stringify({ state: 'engine-idle', error: null, idle: 321, standinText: false }),
          close: async () => {},
        };
      }\n`,
    );

    const outExc = path.join(tmp, 'out-exc');
    const outErr = path.join(tmp, 'out-err');
    const outOk = path.join(tmp, 'out-ok');
    const commonArgs = ['--browser', 'firefox', '--url', 'http://127.0.0.1:1/', '--wait-idle-s', '2', '--beacon-wait-s', '0'];

    const [rExc, rErr, rOk] = await Promise.all([
      runProc(process.execPath, [ENTRY_CHECK, ...commonArgs, '--app', excApp, '--out', outExc]),
      runProc(process.execPath, [ENTRY_CHECK, ...commonArgs, '--app', errApp, '--out', outErr]),
      runProc(process.execPath, [ENTRY_CHECK, ...commonArgs, '--app', okApp, '--out', outOk]),
    ]);

    assert.equal(rExc.code, 1, `entry-check must exit 1 on caught exception, got ${rExc.code}`);
    const jExc = JSON.parse(fs.readFileSync(path.join(outExc, 'entry-firefox.json'), 'utf8'));
    assert.equal(jExc.ok, false);
    assert.match(jExc.exception, /nav boom/);

    assert.equal(rErr.code, 1, `entry-check must exit 1 on error state, got ${rErr.code}`);
    const jErr = JSON.parse(fs.readFileSync(path.join(outErr, 'entry-firefox.json'), 'utf8'));
    assert.equal(jErr.ok, false);

    assert.equal(rOk.code, 0, `entry-check must exit 0 on healthy engine-idle, got ${rOk.code} stderr=${rOk.stderr}`);
    const jOk = JSON.parse(fs.readFileSync(path.join(outOk, 'entry-firefox.json'), 'utf8'));
    assert.equal(jOk.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T-10: sdrive-a1.mjs, sdriveg2-lat.mjs, and sdriveg2-export.mjs exit non-zero on row.ok === false or launch failure, and 0 when all rows pass', async () => {
  const tmp = makeTempDir('vk-sdrive-');
  try {
    const fakeBinDir = path.join(tmp, 'bin-ok');
    const crashBinDir = path.join(tmp, 'bin-crash');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(crashBinDir, { recursive: true });
    writeExecutable(path.join(fakeBinDir, 'google-chrome'), buildFakeChromeScript());
    writeExecutable(path.join(crashBinDir, 'google-chrome'), '#!/bin/sh\necho "chrome-failed" >&2\nexit 1\n');

    const failScn = path.join(tmp, 'scn-fail.json');
    const passScn = path.join(tmp, 'scn-pass.json');
    fs.writeFileSync(failScn, JSON.stringify([
      { name: 'fail-case', what: 'missing window', ops: [{ op: 'expectWindow', cls: 'MissingWindow', visible: true, settle: 0 }] },
    ]));
    fs.writeFileSync(passScn, JSON.stringify([
      { name: 'pass-case', what: 'still running', ops: [{ op: 'expectRunning', settle: 0 }] },
    ]));

    const okEnv = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` };
    const crashEnv = { ...process.env, PATH: `${crashBinDir}:${process.env.PATH}` };
    const mkArgs = (tool, scn, outDir) => [
      tool, '--browser', 'chrome', '--url', 'http://127.0.0.1:1/', '--out', outDir, '--scenarios', scn,
    ];

    const outA1Fail = path.join(tmp, 'out-a1-fail');
    const outA1Pass = path.join(tmp, 'out-a1-pass');
    const outLatFail = path.join(tmp, 'out-lat-fail');
    const outLatPass = path.join(tmp, 'out-lat-pass');
    const outExpFail = path.join(tmp, 'out-exp-fail');
    const outA1Crash = path.join(tmp, 'out-a1-crash');
    const outLatCrash = path.join(tmp, 'out-lat-crash');

    const [a1Fail, a1Pass, latFail, latPass, expFail, a1Crash, latCrash] = await Promise.all([
      runProc(process.execPath, mkArgs(SDRIVE_A1, failScn, outA1Fail), { env: okEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_A1, passScn, outA1Pass), { env: okEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_LAT, failScn, outLatFail), { env: okEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_LAT, passScn, outLatPass), { env: okEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_EXPORT, failScn, outExpFail), { env: okEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_A1, passScn, outA1Crash), { env: crashEnv }),
      runProc(process.execPath, mkArgs(SDRIVE_LAT, passScn, outLatCrash), { env: crashEnv }),
    ]);

    assert.equal(a1Fail.code, 1, `sdrive-a1 must exit 1 on row.ok === false, got ${a1Fail.code}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outA1Fail, 'report.json'), 'utf8'))[0].ok, false);

    assert.equal(a1Pass.code, 0, `sdrive-a1 must exit 0 when all rows pass, got ${a1Pass.code} stderr=${a1Pass.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outA1Pass, 'report.json'), 'utf8'))[0].ok, true);

    assert.equal(latFail.code, 1, `sdriveg2-lat must exit 1 on row.ok === false, got ${latFail.code}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outLatFail, 'report.json'), 'utf8'))[0].ok, false);

    assert.equal(latPass.code, 0, `sdriveg2-lat must exit 0 when all rows pass, got ${latPass.code} stderr=${latPass.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outLatPass, 'report.json'), 'utf8'))[0].ok, true);

    assert.equal(expFail.code, 1, `sdriveg2-export must exit 1 on row.ok === false, got ${expFail.code}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outExpFail, 'report.json'), 'utf8'))[0].ok, false);

    assert.notEqual(a1Crash.code, 0, 'sdrive-a1 must exit non-zero when Chrome crashes on launch');
    assert.notEqual(latCrash.code, 0, 'sdriveg2-lat must exit non-zero when Chrome crashes on launch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
