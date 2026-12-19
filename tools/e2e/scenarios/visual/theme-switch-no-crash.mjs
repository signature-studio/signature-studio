// visual/theme-switch-no-crash (L-062): the 13 themes are chosen in turn on the Theme page, then the default theme. After each choice the engine is engine-idle (no stop),
// the main window is still listed, the picture changed, and (for a .flstheme file) the engine's log names that file, so the chosen theme was applied and not only the picture moved.
// The default theme is built in (no file): its step checks the state, the window and the picture only. It is the last choice, so the theme the visual helpers keep is right.
// This is a regression guard for the switch path. It changes no product code: at HEAD on 4k-dpr1 the crash did not reproduce (all 14 choices pass), so there is no cause to fix here.
// Each choice waits for engine-idle (waitStable: returns at once when idle, else up to 10 s), not for a fixed time.
// The engine's wasm memory maximum is 4 GiB (lift/harness/web/link.rsp --max-memory=4294967296; app/src/engine/wasm-runtime.ts DEFAULT_MAX_PAGES). This scenario runs at DPR 1 only,
// so the memory maximum at a high device pixel ratio is not tested here: it guards the switch path (no engine stop, the theme applied).
// The 13-theme loop repeats R10 (regression/r10-theme-switch-all-13: the same switches, judged with the tile pixels); this copy keeps the Default step and the window-listed check.
import crypto from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import { ensure, pickTheme, themeOrderNames, DEFAULT_THEME } from '../../lib/visual.mjs';
import { MAIN_FORM, picture, windowTable } from '../../lib/common.mjs';
import { themeLines } from '../../lib/settings.mjs';
import { waitStable } from '../../lib/flow.mjs';

const digest = (pic) => crypto.createHash('sha256').update(pic.bytes).digest('hex');
const fileOf = (name) => new RegExp(`[\\\\/]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.flstheme`, 'i');

export default defineScenario({
  id: 'visual/theme-switch-no-crash',
  covers: ['visual/theme/ash'],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    const { guest } = ctx;
    await ensure(ctx);
    const order = [...themeOrderNames(), DEFAULT_THEME];
    const rows = [];
    let before = digest(await picture(guest));
    for (const name of order) {
      const from = await guest.ev('window.__app.engineLog().length');
      await pickTheme(guest, name);
      await waitStable(guest, 10000);
      const state = (await guest.state())?.state ?? null;
      const listed = (await windowTable(guest)).top.some((w) => w.cls === MAIN_FORM);
      const now = digest(await picture(guest));
      const named = name === DEFAULT_THEME ? null : (await themeLines(guest, from)).some((l) => fileOf(name).test(l));
      rows.push({ name, state, listed, changed: now !== before, named });
      before = now;
    }
    const ok = rows.every((r) => r.state === 'engine-idle' && r.listed && r.changed && r.named !== false);
    const notes = [`switches: ${rows.map((r) => `${r.name} ${r.state}/${r.listed ? 'listed' : 'not listed'}/${r.changed ? 'changed' : 'same'}/${r.named === null ? 'built in' : r.named ? 'named' : 'not named'}`).join(', ')}`];
    return { ok, engineState: (await guest.state())?.state ?? null, notes, results: { rows } };
  },
});
