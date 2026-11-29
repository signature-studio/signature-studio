// plugins/find-installed (Issue #1569, followed by #1576): the Plugin Manager's "Find installed plugins" (the guest scans its plugin folders). It opens the Plugin Manager as
// plugins/plugin-manager-opens does, clicks the button "Find installed plugins" (its caption is drawn by the window, so the place is the one measured in the
// picture at 4k-dpr1, FIND_AT, unless a child window has that caption), and waits 8 s. The engine's log from the click on is kept by run.mjs --engine-logs
// (the fle: lines are the observations). ok: the scan finished, that is the built-in plugins' names are in the guest's list (results.listed >= 1) and the engine is still engine-idle.
// results: listed (the built-in names found in the guest's memory: the list is drawn from it, so this is a count of the names there, not of pixels), fleLines (the fle: lines after
// the click), dbFiles (the Plugin database files named by the fle: CreateFileW lines after the click, under Installed\, .nfo or .fst; at most 20).
import { defineScenario } from '../../lib/scenario.mjs';
import { openMenu, windowTable, guestText } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';

const MAX_ITEMS = 30;
const FIRST_ITEM = 6;
const FILE = /PluginManager\.exe/;
const WINDOW = /plugin ?manager/i;
const FIND = /find installed/i;
/** the button "Find installed plugins" from the window's top-left, measured in the picture at 4k-dpr1 (its caption is drawn by the window, not a child) */
const FIND_AT = { dx: 156, dy: 49 };
/** built-in plugins whose names the Plugin database lists (lift/plugins/*\/plugin.tsv) */
const BUILTIN_NAMES = ['Fruity Balance', 'Fruity Filter', 'Sytrus'];
const DB_FILE = /fle: CreateFileW.*Installed\\([^\\"\s]+\.(?:nfo|fst))/i;

export default defineScenario({
  id: 'plugins/find-installed',
  covers: [],
  expectFail: '#1569',
  expectStop: 'new',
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
      button = t.children.find((c) => c.vis && FIND.test(c.text)) ?? null;
      if (!button) await sleep(500);
    }
    const under = (c) => { let cur = c, guard = 0; while (cur && guard++ < 64) { if (cur.parent === win.lid) return true; cur = t.children.find((d) => d.lid === cur.parent); } return false; };
    const captions = t.children.filter((c) => c.vis && under(c)).map((c) => {
      const r = absoluteRect(t, c.lid);
      return `${c.cls}@${r ? `${r.x},${r.y} ${r.w}x${r.h}` : '?'} "${c.text}"`;
    });
    const place = button ? absoluteRect(t, button.lid) : null;
    const at = place ? { x: place.x + place.w / 2, y: place.y + place.h / 2 } : { x: win.x + FIND_AT.dx, y: win.y + FIND_AT.dy };
    const how = place ? `child "${button.text}"` : `the place measured in the picture (window + ${FIND_AT.dx},${FIND_AT.dy}; the caption is not a child window)`;
    const from = await guest.ev('window.__app.engineLog().length');
    await guest.click(at.x, at.y);
    await sleep(8000);
    const after = await guest.ev(`window.__app.engineLog().slice(${from})`);
    const fle = after.filter((l) => /\bfle: /.test(l));
    const state = (await guest.state())?.state ?? null;
    const found = state === 'engine-idle' ? await Promise.all(BUILTIN_NAMES.map((name) => guestText(guest, [name]))) : [];
    const listed = found.filter((f) => f.best !== null).length;
    const dbFiles = [...new Set(after.map((l) => DB_FILE.exec(l)?.[1]).filter(Boolean))].slice(0, 20);
    return {
      ok: listed >= 1 && state === 'engine-idle',
      engineState: state,
      results: { listed, fleLines: fle.length, dbFiles },
      notes: [`Options item ${hit}; Plugin Manager ${win.cls} "${win.title}" at ${win.x},${win.y} ${win.w}x${win.h}; clicked guest (${at.x}, ${at.y}) by ${how}; engine ${state} 8 s after the click; log lines after the click: ${after.length}, fle: lines: ${fle.length}; built-in names in the guest's memory: ${listed} of ${BUILTIN_NAMES.length}; Plugin database files named after the click: ${dbFiles.length}`, `visible children: ${captions.join(' | ')}`],
    };
  },
});
