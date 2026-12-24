// Issue #3142: the per-process resident memory sampler (scripts/lib/chromium-rss.mjs) and its sidecar (scripts/chromium-rss-sidecar.mjs).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  chromiumProcessType,
  listProcessTree,
  parseSmapsRollup,
  readProcessSample,
  summarizeSamples,
  type ProcessSample,
} from '../../scripts/lib/chromium-rss.mjs';

const SIDECAR = path.resolve(import.meta.dirname, '../../scripts/chromium-rss-sidecar.mjs');
const REPO = path.resolve(import.meta.dirname, '../../..');
const tmp = fs.mkdtempSync(path.join(REPO, '.tmp-chromium-rss-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Files = Partial<Record<'stat' | 'status' | 'cmdline' | 'smaps_rollup', string>>;

/** a fake /proc under the temporary directory: one directory per pid, holding the files given */
function fakeProc(name: string, procs: Record<number, Files>): string {
  const root = path.join(tmp, name);
  for (const [pid, files] of Object.entries(procs)) {
    fs.mkdirSync(path.join(root, pid), { recursive: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, pid, file), text);
  }
  return root;
}

const stat = (pid: number, comm: string, ppid: number): string => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1\n`;
const status = (kib: number): string =>
  `Name:\tchrome\nVmPeak:\t 9000000 kB\nVmRSS:\t${String(kib).padStart(8)} kB\nThreads:\t3\n`;

describe('chromium-rss: smaps_rollup', () => {
  it('parseSmapsRollup reads Rss, Pss, Anonymous and Private_Dirty in kB', () => {
    const text = [
      '55d1c8a00000-7ffd5b1f1000 ---p 00000000 00:00 0                          [rollup]',
      'Rss:                5000 kB',
      'Pss:                2500 kB',
      'Pss_Dirty:          1200 kB',
      'Shared_Clean:       1000 kB',
      'Private_Clean:       500 kB',
      'Private_Dirty:      1500 kB',
      'Referenced:         4000 kB',
      'Anonymous:          2000 kB',
    ].join('\n');
    expect(parseSmapsRollup(text)).toEqual({ rssKiB: 5000, pssKiB: 2500, anonymousKiB: 2000, privateDirtyKiB: 1500 });
    expect(parseSmapsRollup('Pss: 10 kB\n')).toBeNull();
    expect(parseSmapsRollup('Rss: 7 kB\n')).toEqual({
      rssKiB: 7,
      pssKiB: null,
      anonymousKiB: null,
      privateDirtyKiB: null,
    });
  });
});

describe('chromium-rss: process kinds', () => {
  it('chromiumProcessType names the browser, the renderer, gpu, utility and zygote, and other kinds as other', () => {
    expect(chromiumProcessType('chrome\0--remote-debugging-pipe\0--user-data-dir=/tmp/p\0')).toBe('browser');
    expect(chromiumProcessType('chrome\0--type=renderer\0--field-trial-handle=1\0')).toBe('renderer');
    expect(chromiumProcessType('chrome\0--type=gpu-process\0')).toBe('gpu');
    expect(chromiumProcessType('chrome\0--type=utility\0')).toBe('utility');
    expect(chromiumProcessType('chrome\0--type=zygote\0')).toBe('zygote');
    expect(chromiumProcessType('chrome\0--type=crashpad-handler\0')).toBe('other');
    expect(chromiumProcessType('chrome\0--user-data-dir=--type=renderer\0')).toBe('browser');
  });
});

describe('chromium-rss: process tree and samples', () => {
  it('listProcessTree reads ppid after the last ")" so a comm with spaces and parentheses is read correctly', () => {
    const procRoot = fakeProc('tree', {
      100: { stat: stat(100, 'chrome', 1) },
      101: { stat: stat(101, 'chrome (a) b)', 100) },
      102: { stat: stat(102, 'renderer', 101) },
      103: { stat: stat(103, 'a)', 100) },
      200: { stat: stat(200, 'unrelated', 1) },
    });
    expect(listProcessTree(100, procRoot)).toEqual([100, 101, 103, 102]);
    expect(listProcessTree(101, procRoot)).toEqual([101, 102]);
    expect(listProcessTree(999, procRoot)).toEqual([]);
  });

  it('listProcessTree(process.pid) includes a child started by this test', () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    try {
      expect(listProcessTree(process.pid)).toContain(child.pid);
    } finally {
      child.kill();
    }
  });

  it('readProcessSample(process.pid) reports a positive VmRSS', () => {
    const s = readProcessSample(process.pid);
    expect(s).not.toBeNull();
    expect(s?.pid).toBe(process.pid);
    expect(s?.rssKiB).toBeGreaterThan(0);
  });

  it('readProcessSample gives null for a process that has gone, and null pss values when smaps_rollup is unreadable', () => {
    const procRoot = fakeProc('sample', {
      300: { status: status(2048), cmdline: 'chrome\0--type=renderer\0' },
      301: {
        status: status(4096),
        cmdline: 'chrome\0--type=gpu-process\0',
        smaps_rollup: 'Rss: 4096 kB\nPss: 1024 kB\nAnonymous: 512 kB\nPrivate_Dirty: 256 kB\n',
      },
    });
    expect(readProcessSample(999, procRoot)).toBeNull();
    expect(readProcessSample(300, procRoot)).toEqual({
      pid: 300,
      type: 'renderer',
      rssKiB: 2048,
      pssKiB: null,
      anonymousKiB: null,
      privateDirtyKiB: null,
    });
    expect(readProcessSample(301, procRoot)).toEqual({
      pid: 301,
      type: 'gpu',
      rssKiB: 4096,
      pssKiB: 1024,
      anonymousKiB: 512,
      privateDirtyKiB: 256,
    });
  });

  it('summarizeSamples totals the samples in MiB and breaks them down by kind', () => {
    const samples: ProcessSample[] = [
      { pid: 1, type: 'browser', rssKiB: 1000, pssKiB: 500, anonymousKiB: 800, privateDirtyKiB: 700 },
      { pid: 2, type: 'renderer', rssKiB: 2000, pssKiB: 1000, anonymousKiB: 1500, privateDirtyKiB: 1200 },
      { pid: 3, type: 'renderer', rssKiB: 500, pssKiB: null, anonymousKiB: 300, privateDirtyKiB: 200 },
      { pid: 4, type: 'gpu', rssKiB: 3000, pssKiB: 1500, anonymousKiB: 2000, privateDirtyKiB: 1000 },
    ];
    expect(summarizeSamples(samples)).toEqual({
      rssMb: 6.35,
      pssMb: 2.93,
      anonymousMb: 4.49,
      privateDirtyMb: 3.03,
      processCount: 4,
      byType: {
        browser: { count: 1, rssMb: 0.98, pssMb: 0.49 },
        renderer: { count: 2, rssMb: 2.44, pssMb: 0.98 },
        gpu: { count: 1, rssMb: 2.93, pssMb: 1.46 },
      },
    });
    expect(summarizeSamples([])).toEqual({
      rssMb: null,
      pssMb: null,
      anonymousMb: null,
      privateDirtyMb: null,
      processCount: 0,
      byType: {},
    });
  });
});

describe('chromium-rss: sidecar CLI', () => {
  it('wraps a command, writes the JSON and exits with the command exit code', () => {
    const out = path.join(tmp, 'sidecar', 'rss.json');
    const r = spawnSync(
      process.execPath,
      [SIDECAR, '--out', out, '--', process.execPath, '-e', 'setTimeout(() => {}, 1000)'],
      {
        encoding: 'utf8',
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const text = fs.readFileSync(out, 'utf8');
    const json = JSON.parse(text);
    expect(Object.keys(json).sort()).toEqual(['exitCode', 'peak', 'rootFound', 'rootPid', 'samples']);
    expect(json.exitCode).toBe(0);
    expect(json.rootFound).toBe(false);
    expect(json.rootPid).toBeNull();
    expect(json.peak).toBeNull();
    expect(json.samples.length).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain('setTimeout');
  });

  it('passes a non-zero command exit code through, and fails without --out or a command', () => {
    const out = path.join(tmp, 'exit', 'rss.json');
    const r = spawnSync(process.execPath, [SIDECAR, '--out', out, '--', process.execPath, '-e', 'process.exit(3)'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(3);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).exitCode).toBe(3);
    expect(
      spawnSync(process.execPath, [SIDECAR, '--', process.execPath, '-e', ''], { encoding: 'utf8' }).status,
    ).not.toBe(0);
    expect(spawnSync(process.execPath, [SIDECAR, '--out', out], { encoding: 'utf8' }).status).not.toBe(0);
  });
});
