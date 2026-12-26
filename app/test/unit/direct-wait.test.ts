import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

// Issue #3202: a direct host entry (the page's call of an engine export) cannot suspend, so its guest waits block the Worker. Each consecutive timed-out wait is counted
// by ss_direct_wait_expired (lift/runtime/ss_direct.h, used by ss_futex_wait32 in ss_thread_wasm.c), and the entry stops at the limit instead of freezing the page.
// The native driver (native/direct-wait.c) is built with cc, as the other C runtime tests are.
const RUNTIME = path.resolve(import.meta.dirname, '../../../lift/runtime');
const DRIVER = path.resolve(import.meta.dirname, 'native/direct-wait.c');
const TMP = path.resolve(import.meta.dirname, '../../../.tmp-direct-wait');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('the waits of a direct host entry stop at the limit (Issue #3202)', () => {
  it('counts the consecutive timed-out waits, and a wake or a changed value starts the count again', () => {
    fs.mkdirSync(TMP, { recursive: true });
    const bin = path.join(TMP, 'direct-wait');
    const build = spawnSync(
      'cc',
      ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', `-I${RUNTIME}`, DRIVER, '-o', bin],
      { encoding: 'utf8' },
    );
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(bin, [], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('ok\n');
  });
});
