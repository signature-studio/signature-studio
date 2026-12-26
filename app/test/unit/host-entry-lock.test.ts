import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

// Issue #3202: the direct host entries (ss_g3_mouse, ss_desk_scene) are not WebAssembly.promising entries, so a JSPI suspend reached from them throws. The class table's lock
// (lift/runtime/ss_class.c, ss_class_lk) is taken there; a contended wait of an internal lock is ss_futex_wait32_sync (ss_futex.h), never the guest wait ss_futex_wait32 that
// suspends the cooperative Worker. The native driver (native/host-entry-lock.c) includes ss_class.c, holds ss_class_lk as another thread would, and aborts if the guest wait is
// reached. Built with cc, as the other C runtime tests are.
const RUNTIME = path.resolve(import.meta.dirname, '../../../lift/runtime');
const DRIVER = path.resolve(import.meta.dirname, 'native/host-entry-lock.c');
const TMP = path.resolve(import.meta.dirname, '../../../.tmp-host-entry-lock');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('the internal lock of a direct host entry waits synchronously (Issue #3202)', () => {
  it('a contended ss_class_lk is waited for by ss_futex_wait32_sync and never by the suspending ss_futex_wait32, and the lock is released after the style is read', () => {
    fs.mkdirSync(TMP, { recursive: true });
    const bin = path.join(TMP, 'host-entry-lock');
    const build = spawnSync(
      'cc',
      [
        '-std=gnu11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-Wno-attributes',
        '-Wno-deprecated-declarations',
        '-Wno-maybe-uninitialized',
        `-I${RUNTIME}`,
        DRIVER,
        '-lm',
        '-o',
        bin,
      ],
      { encoding: 'utf8' },
    );
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(bin, [], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('ok\n');
  });
});
