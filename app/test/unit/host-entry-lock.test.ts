import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('waits synchronously on a contended runtime window-class lock (#3202)', () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const tmp = mkdtempSync(path.join(root, '.tmp-host-entry-lock-'));
  try {
    const bin = path.join(tmp, 'lock');
    const build = spawnSync(
      'cc',
      [
        '-std=gnu11',
        '-O2',
        '-ffunction-sections',
        '-fdata-sections',
        '-Wl,--gc-sections',
        `-I${path.join(root, 'lift/runtime')}`,
        path.join(import.meta.dirname, 'native/host-entry-lock.c'),
        '-o',
        bin,
      ],
      { encoding: 'utf8' },
    );
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(bin, [], { encoding: 'utf8', timeout: 5000, cwd: tmp });
    expect(run.signal, run.stderr).toBeNull();
    expect(run.status, run.stderr).toBe(0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
