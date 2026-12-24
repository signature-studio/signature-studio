// Reads the resident memory of a Chromium process tree from /proc, for the sidecar scripts/chromium-rss-sidecar.mjs (Issue #3142; the breakdown that #3135 needs).
// Read only: nothing here changes a process. rssKiB is VmRSS, read the same way as the rssMb of tools/perf-gate (1 MiB = 1024 KiB, summed per process).
// pssKiB, anonymousKiB and privateDirtyKiB come from /proc/<pid>/smaps_rollup and are null when that file cannot be read.

import fs from 'node:fs';
import path from 'node:path';

const KIB_PER_MIB = 1024;
const TYPE_ARG = '--type=';
const KIND_BY_TYPE_ARG = new Map([
  ['renderer', 'renderer'],
  ['gpu-process', 'gpu'],
  ['gpu', 'gpu'],
  ['utility', 'utility'],
  ['zygote', 'zygote'],
]);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** the value in kB of one `Name:   123 kB` line of a /proc text; null when the line is absent */
function kbField(text, name) {
  const m = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
  return m ? Number(m[1]) : null;
}

/** the Rss, Pss, Anonymous and Private_Dirty values (kB) of /proc/<pid>/smaps_rollup; null when there is no Rss line */
export function parseSmapsRollup(text) {
  const src = String(text ?? '');
  const rssKiB = kbField(src, 'Rss');
  if (rssKiB === null) return null;
  return {
    rssKiB,
    pssKiB: kbField(src, 'Pss'),
    anonymousKiB: kbField(src, 'Anonymous'),
    privateDirtyKiB: kbField(src, 'Private_Dirty'),
  };
}

/** the kind of a Chromium process from its NUL-separated /proc/<pid>/cmdline: browser without --type=, otherwise renderer, gpu, utility or zygote, and other for any other kind */
export function chromiumProcessType(cmdline) {
  const arg = String(cmdline ?? '')
    .split('\0')
    .find((a) => a.startsWith(TYPE_ARG));
  if (arg === undefined) return 'browser';
  return KIND_BY_TYPE_ARG.get(arg.slice(TYPE_ARG.length)) ?? 'other';
}

/** the ppid (the 4th field) of a /proc/<pid>/stat text; comm sits in parentheses and may hold spaces and ')', so the fields are read after the last ')' */
function parseStatPpid(text) {
  if (text === null) return null;
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const ppid = Number(text.slice(end + 2).split(' ')[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

function listPids(procRoot) {
  return fs
    .readdirSync(procRoot)
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
}

/** the pid of rootPid and of every process under it, breadth first (children in pid order); empty when rootPid is not running */
export function listProcessTree(rootPid, procRoot = '/proc') {
  const ppidOf = new Map();
  for (const pid of listPids(procRoot)) {
    const ppid = parseStatPpid(readText(path.join(procRoot, String(pid), 'stat')));
    if (ppid !== null) ppidOf.set(pid, ppid);
  }
  if (!ppidOf.has(rootPid)) return [];
  const children = new Map();
  for (const [pid, ppid] of ppidOf) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = [rootPid];
  const seen = new Set(tree);
  for (let i = 0; i < tree.length; i++) {
    for (const kid of children.get(tree[i]) ?? []) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      tree.push(kid);
    }
  }
  return tree;
}

/** the sample { pid, type, rssKiB, pssKiB, anonymousKiB, privateDirtyKiB } of one process; null when the process has gone (or has no VmRSS, as a zombie does) */
export function readProcessSample(pid, procRoot = '/proc') {
  const dir = path.join(procRoot, String(pid));
  const rssKiB = kbField(readText(path.join(dir, 'status')) ?? '', 'VmRSS');
  const cmdline = readText(path.join(dir, 'cmdline'));
  if (rssKiB === null || cmdline === null) return null;
  const rollup = parseSmapsRollup(readText(path.join(dir, 'smaps_rollup')));
  return {
    pid,
    type: chromiumProcessType(cmdline),
    rssKiB,
    pssKiB: rollup?.pssKiB ?? null,
    anonymousKiB: rollup?.anonymousKiB ?? null,
    privateDirtyKiB: rollup?.privateDirtyKiB ?? null,
  };
}

/** the pid of the first Chromium root among pids: a browser process that has --remote-debugging-pipe as an argument (Playwright gives it to the root only); null when there is none */
export function chromiumRootPid(pids, procRoot = '/proc') {
  for (const pid of pids) {
    const cmdline = readText(path.join(procRoot, String(pid), 'cmdline'));
    if (cmdline === null) continue;
    if (chromiumProcessType(cmdline) === 'browser' && cmdline.split('\0').includes('--remote-debugging-pipe'))
      return pid;
  }
  return null;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/** the total in MiB (2 decimals) of the values that are numbers; null when none is */
function sumMb(kibs) {
  const known = kibs.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (known.length === 0) return null;
  return round2(known.reduce((a, b) => a + b, 0) / KIB_PER_MIB);
}

/** the totals of samples in MiB: rssMb, pssMb, anonymousMb and privateDirtyMb (each summed over the samples that have the value), processCount, and byType (count, rssMb and pssMb per kind) */
export function summarizeSamples(samples) {
  const byType = {};
  for (const type of new Set(samples.map((s) => s.type))) {
    const group = samples.filter((s) => s.type === type);
    byType[type] = {
      count: group.length,
      rssMb: sumMb(group.map((s) => s.rssKiB)),
      pssMb: sumMb(group.map((s) => s.pssKiB)),
    };
  }
  return {
    rssMb: sumMb(samples.map((s) => s.rssKiB)),
    pssMb: sumMb(samples.map((s) => s.pssKiB)),
    anonymousMb: sumMb(samples.map((s) => s.anonymousKiB)),
    privateDirtyMb: sumMb(samples.map((s) => s.privateDirtyKiB)),
    processCount: samples.length,
    byType,
  };
}
