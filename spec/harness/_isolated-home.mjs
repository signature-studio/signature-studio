// spec/harness/_isolated-home.mjs
// Shared per-process isolated HOME / XDG_DATA_HOME / XDG_CONFIG_HOME helper for all harness tests.
// Ensures spawned harness scripts NEVER inherit or touch the host user's real HOME directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let sharedHome = null;

export function createIsolatedHome(prefix = 'ss-harness-home-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(home, '.local', 'share'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  return home;
}

export function getIsolatedHome() {
  if (!sharedHome) {
    sharedHome = createIsolatedHome('ss-harness-home-');
    process.once('exit', () => {
      try {
        fs.rmSync(sharedHome, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    });
  }
  return sharedHome;
}

export function isolatedEnv(extra = {}, baseEnv = process.env) {
  const home = extra.HOME ?? getIsolatedHome();
  return {
    ...baseEnv,
    HOME: home,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    ...extra,
  };
}
