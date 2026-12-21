// tools/e2e/test/delivery-failfast.test.mjs
// Verifies delivery.mjs waitForWorkerReady aborts immediately (<1s instead of hanging 180s)
// when the spawned wrangler process exits or fails to start, and produces a sanitized stderr tail.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatDeliveryFailure, sanitizeLogTail, waitForWorkerReady } from '../lib/delivery.mjs';

function spawnToLog(logFile, code) {
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', fd, fd],
  });
  return { child, closeFd: () => fs.closeSync(fd) };
}

test('waitForWorkerReady aborts immediately on non-zero child exit and formatDeliveryFailure includes exit code + sanitized stderr tail', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-delivery-ff-'));
  const logFile = path.join(tmp, 'wrangler.log');
  const fakeTok = ['ghp', '_', 'a'.repeat(24)].join('');
  const { child, closeFd } = spawnToLog(
    logFile,
    `process.stderr.write('\\u001b[31m✘ [ERROR] The directory "/work/app/dist" does not exist.\\u001b[0m\\nauth=${fakeTok}\\n'); process.exit(1);`,
  );
  const t0 = Date.now();
  try {
    let caught = null;
    try {
      await waitForWorkerReady({
        child,
        probe: async () => null,
        timeoutMs: 30000,
        pollMs: 300,
        what: 'the Worker answers 200 under wrangler dev --local',
      });
    } catch (err) {
      caught = err;
    }
    const elapsedMs = Date.now() - t0;
    assert.ok(caught, 'expected waitForWorkerReady to reject on early child exit');
    assert.ok(elapsedMs < 2000, `expected fail-fast < 2000 ms, took ${elapsedMs} ms`);
    assert.match(caught.message, /wrangler dev exited before ready \(exit code 1\)/);

    closeFd();
    const formatted = formatDeliveryFailure(caught, logFile);
    assert.match(formatted, /exit code 1/);
    assert.match(formatted, /The directory "\/work\/app\/dist" does not exist\./);
    assert.equal(formatted.includes('\u001b'), false);
    assert.doesNotMatch(formatted, new RegExp(fakeTok));
    assert.match(formatted, /auth=\[REDACTED_TOKEN\]/);
  } finally {
    try { closeFd(); } catch { /* closed */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('waitForWorkerReady aborts an in-flight slow probe immediately via AbortSignal when child exits', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(2), 40);'], { stdio: 'ignore' });
  let probeAborted = false;
  const t0 = Date.now();
  await assert.rejects(
    () =>
      waitForWorkerReady({
        child,
        probe: (signal) =>
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('probe-timeout')), 10000);
            signal.addEventListener(
              'abort',
              () => {
                probeAborted = true;
                clearTimeout(timer);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          }),
        timeoutMs: 30000,
        pollMs: 300,
        what: 'ready',
      }),
    /wrangler dev exited before ready \(exit code 2\)/,
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(probeAborted, true, 'in-flight probe signal must be aborted on early exit');
  assert.ok(elapsedMs < 2000, `expected immediate abort < 2000 ms, took ${elapsedMs} ms`);
});

test('waitForWorkerReady aborts immediately when child is killed by a signal', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  const killTimer = setTimeout(() => child.kill('SIGTERM'), 40);
  const t0 = Date.now();
  try {
    await assert.rejects(
      () =>
        waitForWorkerReady({
          child,
          probe: async () => null,
          timeoutMs: 30000,
          pollMs: 300,
          what: 'ready',
        }),
      /wrangler dev exited before ready \(signal SIGTERM/,
    );
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    clearTimeout(killTimer);
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('waitForWorkerReady aborts immediately when spawn emits an error event', async () => {
  const child = spawn('/nonexistent-signature-studio-bin-for-test', [], { stdio: 'ignore' });
  const t0 = Date.now();
  await assert.rejects(
    () =>
      waitForWorkerReady({
        child,
        probe: async () => null,
        timeoutMs: 30000,
        pollMs: 300,
        what: 'ready',
      }),
    /wrangler dev failed to start:/,
  );
  assert.ok(Date.now() - t0 < 2000);
});

test('waitForWorkerReady retries transient probe errors while child is alive and cleans up listeners on success', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  let attempts = 0;
  try {
    const res = await waitForWorkerReady({
      child,
      probe: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('ECONNREFUSED');
        if (attempts === 2) return null;
        return { status: 200 };
      },
      timeoutMs: 5000,
      pollMs: 20,
      what: 'ready',
    });
    assert.deepEqual(res, { status: 200 });
    assert.equal(attempts, 3);
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(child.listenerCount('error'), 0);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('waitForWorkerReady times out when child stays alive and probe never succeeds', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  try {
    await assert.rejects(
      () =>
        waitForWorkerReady({
          child,
          probe: async () => null,
          timeoutMs: 120,
          pollMs: 25,
          what: 'the Worker answers 200',
        }),
      /timeout 120 ms: the Worker answers 200/,
    );
  } finally {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('sanitizeLogTail strips ANSI/control characters, redacts tokens, and keeps the last N chars', () => {
  const bearer = `Bearer ${'B'.repeat(24)}`;
  const raw = `\u001b[33mwarn\u001b[0m\r\n\u0007${bearer}\nline-end\n`;
  assert.equal(sanitizeLogTail(raw, 4000), 'warn\nBearer [REDACTED_TOKEN]\nline-end');
  assert.equal(sanitizeLogTail('abcdef', 3), 'def');
});
