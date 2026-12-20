// L-062: switch all 13 file-backed themes, then return to the built-in default. Unlike R10,
// this scenario also verifies that Settings closes in response to input after each switch,
// including the last one. A stale engine-idle state or a changed screenshot alone is not enough.
import crypto from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import { ensure, pickTheme, themeOrderNames, DEFAULT_THEME } from '../../lib/visual.mjs';
import { MAIN_FORM, picture, windowTable } from '../../lib/common.mjs';
import { SETTINGS_CLS, themeLines } from '../../lib/settings.mjs';
import { waitStable } from '../../lib/flow.mjs';

const digest = (pic) => crypto.createHash('sha256').update(pic.bytes).digest('hex');
const fileOf = (name) => new RegExp(`[\\\\/]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.flstheme`, 'i');

export default defineScenario({
  id: 'visual/theme-switch-no-crash',
  covers: ['visual/theme/ash'],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run(ctx) {
    const { guest, log } = ctx;
    await ensure(ctx);
    const order = [...themeOrderNames(), DEFAULT_THEME];
    const rows = [];
    let before = digest(await picture(guest));
    for (const name of order) {
      log(`switching to ${name}`);
      const from = await guest.ev('window.__app.engineLog().length');
      await pickTheme(guest, name);
      const { state } = await waitStable(guest, 10000);
      if (state !== 'engine-idle') {
        rows.push({ name, state, listed: null, settingsClosed: null, changed: null, named: null });
        break;
      }
      const { top } = await windowTable(guest);
      const listed = top.some((w) => w.cls === MAIN_FORM);
      const settingsClosed = !top.some((w) => w.cls === SETTINGS_CLS);
      const now = digest(await picture(guest));
      const named = name === DEFAULT_THEME ? null : (await themeLines(guest, from)).some((l) => fileOf(name).test(l));
      rows.push({ name, state, listed, settingsClosed, changed: now !== before, named });
      before = now;
    }
    const engineState = (await guest.state())?.state ?? null;
    const ok = engineState === 'engine-idle' && rows.length === order.length
      && rows.every((r) => r.state === 'engine-idle' && r.listed && r.settingsClosed && r.changed && (r.name === DEFAULT_THEME || r.named));
    const notes = rows.map((r) => r.listed === null ? `${r.name}: ${r.state}; stopped checking switches` :
      `${r.name}: ${r.state}, main window ${r.listed ? 'listed' : 'missing'}, Settings ${r.settingsClosed ? 'closed' : 'still open'}, picture ${r.changed ? 'changed' : 'same'}, theme ${r.named === null ? 'built in' : r.named ? 'named' : 'not named'}`);
    return { ok, engineState, notes, results: { rows } };
  },
});
