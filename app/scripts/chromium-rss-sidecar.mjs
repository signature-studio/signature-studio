// Runs a command and records, every 500 ms from outside it, the resident memory of the Chromium that it starts (Issue #3142; the per-process breakdown for #3135).
// The Chromium root is the browser process with --remote-debugging-pipe below the command. A tick that finds the root reads VmRSS and smaps_rollup of the root and of every process under it;
// the totals use the same formula as rssMb in tools/perf-gate. A tick without the root records only its time.
//
//   node app/scripts/chromium-rss-sidecar.mjs --out <file.json> -- <command> [args...]
//
// The command keeps stdio, and this process exits with the command's exit code. The JSON holds numbers and process kinds only (no command lines, no environment).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromiumRootPid, listProcessTree, readProcessSample, summarizeSamples } from './lib/chromium-rss.mjs';

const TICK_MS = 500;
const USAGE = 'usage: node app/scripts/chromium-rss-sidecar.mjs --out <file.json> -- <command> [args...]';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const head = sep < 0 ? argv : argv.slice(0, sep);
const command = sep < 0 ? [] : argv.slice(sep + 1);
const outAt = head.indexOf('--out');
const out = outAt < 0 ? undefined : head[outAt + 1];
if (!out || command.length === 0) {
  console.error(USAGE);
  process.exit(2);
}

const started = performance.now();
const samples = [];
let rootPid = null;
const tick = () => {
  const atMs = Math.round(performance.now() - started);
  const root = chromiumRootPid(listProcessTree(child.pid));
  if (root === null) {
    samples.push({ atMs, rootPid: null, ...summarizeSamples([]) });
    return;
  }
  rootPid ??= root;
  const procs = listProcessTree(root)
    .map((pid) => readProcessSample(pid))
    .filter((s) => s !== null);
  samples.push({ atMs, rootPid: root, ...summarizeSamples(procs) });
};

const child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
tick();
const timer = setInterval(tick, TICK_MS);

let finished = false;
const finish = (exitCode) => {
  if (finished) return;
  finished = true;
  clearInterval(timer);
  const peak = samples.reduce(
    (best, s) => (s.rssMb !== null && (best === null || s.rssMb > best.rssMb) ? s : best),
    null,
  );
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(
    out,
    `${JSON.stringify({ exitCode, samples, rootFound: rootPid !== null, rootPid, peak }, null, 2)}\n`,
  );
  process.exitCode = exitCode;
};
child.on('error', (err) => {
  console.error(`chromium-rss-sidecar: ${err.message}`);
  finish(127);
});
child.on('exit', (code, signal) => finish(code ?? 128 + (os.constants.signals[signal] ?? 0)));
