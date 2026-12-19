import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

// Issue #2300: the watch list of the file dialogs (lift/runtime/ss_filedlg.c). The native driver (native/saved-targets.c) includes ss_filedlg.c, runs its browser_picker with the page's answers on a
// volume double, and checks that opening a project lists nothing, that a write after it is listed once, and that a sample and a Save target are as before. Issue #2367: a .flp that the engine opens
// for writing without a dialog is listed once after its write, and an open that writes nothing lists nothing. Built with cc, as the C runtime tests are.
const RUNTIME = path.resolve(import.meta.dirname, '../../../lift/runtime');
const DRIVER = path.resolve(import.meta.dirname, 'native/saved-targets.c');
const TMP = path.resolve(import.meta.dirname, '../../../.tmp-saved-targets');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('the file dialogs watch the files the page names (Issue #2300)', () => {
  it('an opened project lists nothing, a direct save of it is listed once, a non-project and a Save target are as before, a new project written without a dialog is listed once', () => {
    fs.mkdirSync(TMP, { recursive: true });
    const bin = path.join(TMP, 'saved-targets');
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
    const env = { ...process.env };
    for (const k of ['SS_FILEDLG_PICK', 'SS_FILEDLG_PICK_FILE', 'SS_FILEDLG_SAVE', 'SS_FILEDLG_SAVE_FILE'])
      delete env[k];
    const run = spawnSync(bin, [], { encoding: 'utf8', env });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('ok\n');
  });
});
