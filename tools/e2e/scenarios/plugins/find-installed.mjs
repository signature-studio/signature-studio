// #2320: opening the manager already enumerates Installed, including vendor folders.
// Require the click to cause actual plugin-directory enumeration and then a reread
// of Installed with the scanner's .Plugins.ini present, before checking engine-idle.
// The old fle: prefix is not a scan result; even the historical stop emitted it.
import { defineScenario } from '../../lib/scenario.mjs';
import { openMenu, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { installedListings } from '../../lib/plugins.mjs';

const MAX_ITEMS = 30;
const FIRST_ITEM = 6;
const FILE = /PluginManager\.exe/;
const WINDOW = /plugin ?manager/i;
const FIND = /find installed/i;
/** the button "Find installed plugins" from the window's top-left, measured in the picture at 4k-dpr1 (its caption is drawn by the window, not a child) */
const FIND_AT = { dx: 156, dy: 49 };
/** Guest width at the same measured 4k-dpr1 layout; the 150% layout measured 1604 px. */
const WIN_W_AT_DPR1 = 1069;
const EFFECTS_SCAN = /enum-dir: [1-9]\d* "[^"]*\\Plugins\\Fruity\\Effects\\\*\.\*"/i;
const GENERATORS_SCAN = /enum-dir: [1-9]\d* "[^"]*\\Plugins\\Fruity\\Generators\\\*\.\*"/i;
const INSTALLED_ROOT = /\\Plugin database\\Installed\\\*\.\*$/i;
const VENDOR_LISTING = /\\Plugin database\\Installed\\[^\\]+\\[^\\]+\\\*\.\*$/i;

export default defineScenario({
  id: 'plugins/find-installed',
  covers: [],
  async run({ guest }) {
    await openMenu(guest, 'Options');
    await guest.escape();
    const order = [FIRST_ITEM, ...Array.from({ length: MAX_ITEMS }, (_, i) => i + 1).filter((k) => k !== FIRST_ITEM)];
    let hit = null;
    for (const k of order) {
      if (hit) break;
      const from = await guest.ev('window.__app.engineLog().length');
      await openMenu(guest, 'Options');
      for (let j = 0; j < k; j++) { await guest.key('ArrowDown', 'ArrowDown', 40); await sleep(120); }
      await guest.key('Enter', 'Enter', 13);
      await sleep(1500);
      const lines = await guest.ev(`window.__app.engineLog().slice(${from})`);
      if (lines.some((l) => FILE.test(l))) hit = k;
      else { await guest.escape(); await sleep(300); }
    }
    if (!hit) return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [`none of the Options items starts PluginManager.exe`] };
    let t = null, win = null;
    for (let i = 0; i < 20 && !win; i++) {
      await sleep(500);
      t = await windowTable(guest);
      win = t.top.find((w) => WINDOW.test(w.cls) || WINDOW.test(w.title)) ?? null;
    }
    if (!win) return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [`Options item ${hit} starts PluginManager.exe, but no Plugin Manager window`] };
    let button = null;
    for (let i = 0; i < 20 && !button; i++) {
      t = await windowTable(guest);
      // the menu bar's text lists its menu items now (ss_win.c), so it is not a candidate for the button
      button = t.children.find((c) => c.vis && c.cls !== 'TNewMenu' && FIND.test(c.text)) ?? null;
      if (!button) await sleep(500);
    }
    const under = (c) => { let cur = c, guard = 0; while (cur && guard++ < 64) { if (cur.parent === win.lid) return true; cur = t.children.find((d) => d.lid === cur.parent); } return false; };
    const captions = t.children.filter((c) => c.vis && under(c)).map((c) => {
      const r = absoluteRect(t, c.lid);
      return `${c.cls}@${r ? `${r.x},${r.y} ${r.w}x${r.h}` : '?'} "${c.text}"`;
    });
    const place = button ? absoluteRect(t, button.lid) : null;
    const scale = win.w / WIN_W_AT_DPR1;
    const at = place ? { x: place.x + place.w / 2, y: place.y + place.h / 2 } : { x: win.x + FIND_AT.dx * scale, y: win.y + FIND_AT.dy * scale };
    const how = place ? `child "${button.text}"` : `the place measured in the picture (window + ${FIND_AT.dx},${FIND_AT.dy} x ${scale.toFixed(2)}; the caption is not a child window)`;
    const from = await guest.ev('window.__app.engineLog().length');
    await guest.click(at.x, at.y);
    await sleep(8000);
    const after = await guest.ev(`window.__app.engineLog().slice(${from})`);
    const effects = after.findIndex((l) => EFFECTS_SCAN.test(l));
    const generators = after.findIndex((l) => GENERATORS_SCAN.test(l));
    const scanned = effects >= 0 && generators >= 0;
    const listings = scanned ? installedListings(after.slice(Math.max(effects, generators) + 1)) : [];
    const cacheListed = listings.some(({ path, rawEntries }) => INSTALLED_ROOT.test(path) && rawEntries.includes('.Plugins.ini'));
    const vendorsListed = listings.filter(({ path, rawEntries }) => VENDOR_LISTING.test(path) && rawEntries.some((name) => /\.fst$/i.test(name))).length;
    const fle = after.filter((l) => /\bfle: /.test(l));
    const state = (await guest.state())?.state ?? null;
    return { ok: scanned && cacheListed && vendorsListed > 0 && state === 'engine-idle', engineState: state, notes: [`Options item ${hit}; Plugin Manager ${win.cls} "${win.title}" at ${win.x},${win.y} ${win.w}x${win.h}; clicked guest (${at.x}, ${at.y}) by ${how}; engine ${state} 8 s after the click; log lines after the click: ${after.length}, scanned Effects/Generators: ${effects >= 0}/${generators >= 0}, .Plugins.ini listed after scan: ${cacheListed}, vendor folders listed with presets: ${vendorsListed}, fle: lines: ${fle.length}`, `visible children: ${captions.join(' | ')}`] };
  },
});
