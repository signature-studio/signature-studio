import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { installedListings } from '../../lib/plugins.mjs';
import { KEYS, PLUGIN_LIST } from '../../lib/windows.mjs';

const PICKER_MS = 15000;
const POLL_MS = 250;
const DRAW = /^(?:\[err\] )?window-api: (TextOutW|ExtTextOutW|DrawTextW) hdc=(\S+) x=(-?\d+) y=(-?\d+) c=\d+ units=([\da-f ]*)/i;
const LABEL = /^(?:\[err\] )?window-api: PickerLabel bitmap=(0x[\da-f]+) c=(\d+) units=([\da-f ]+)$/;
const BLIT = /^(?:\[err\] )?window-api: PickerTileBlit lid=(\d+) bitmap=(0x[\da-f]+) x=(-?\d+) y=(-?\d+) w=(\d+) h=(\d+)$/;
const INSTALLED_GENERATORS = /[\\/]installed[\\/]generators[\\/]/i;
const unitsText = (units) => units.trim().split(' ').map((unit) => String.fromCharCode(Number.parseInt(unit, 16))).join('');

function pickerDraws(lines, picker) {
  const labels = new Map();
  const drawn = new Map();
  for (const line of lines) {
    const label = LABEL.exec(line);
    if (label) {
      const text = unitsText(label[3]);
      if (text.length === Number(label[2])) labels.set(label[1], text);
      continue;
    }
    const blit = BLIT.exec(line);
    if (!blit || Number(blit[1]) !== picker.lid || !labels.has(blit[2])) continue;
    const [x, y, w, h] = blit.slice(3).map(Number);
    if (x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= picker.w && y + h <= picker.h) {
      drawn.set(blit[2], { text: labels.get(blit[2]), x, y, w, h });
    }
  }
  return [...drawn.values()];
}

export default defineScenario({
  id: 'plugins/vital-picker-listed',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest, page }) {
    const notes = [];
    const base = await openLids(guest);
    let list = null, tile = null, drawnCount = 0, inListCount = 0, pageErrors = 0, lost = 0, elapsedMs = 0;
    const onPageError = () => { pageErrors++; };
    page.on('pageerror', onPageError);
    try {
      await guest.ev('window.__app.windowApiTrace(true)');
      await guest.focusDesktop();
      const from = await guest.ev('window.__app.engineCount()');
      const start = performance.now();
      await guest.key(...KEYS.F8);
      // Same F8 and text trace as vital-channel-rack-probe (b). Count the GDI
      // calls too, but for the picker's bitmap text require both the guest
      // rasterization and the blit into this particular window.
      do {
        const picker = (await windowTable(guest)).top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid));
        const log = await guest.ev(`(() => {
          const { lost, lines } = window.__app.engineLogSince(${from});
          return { lost, lines: lines.filter((line) => ${DRAW}.test(line) || ${LABEL}.test(line) || ${BLIT}.test(line)) };
        })()`);
        elapsedMs = Math.round(performance.now() - start);
        lost = log.lost;
        list = picker ?? list;
        drawnCount = log.lines.filter((line) => DRAW.exec(line)?.[5].trim()).length;
        if (picker) {
          const inside = pickerDraws(log.lines, picker);
          inListCount = inside.length;
          if (performance.now() - start <= PICKER_MS) tile = inside.find((d) => /\bVital\b/i.test(d.text)) ?? null;
        }
        const left = PICKER_MS - (performance.now() - start);
        if (tile || left <= 0) break;
        await sleep(Math.min(POLL_MS, left));
      } while (performance.now() - start < PICKER_MS);

      notes.push(`F8 から ${elapsedMs} ms: 一覧 ${list ? `あり（${list.cls} ${list.w}x${list.h} at ${list.x},${list.y}）` : 'なし'}、一覧内に描かれた文字タイル ${inListCount} 件、GDI の文字描画 ${drawnCount} 件、ログの取りこぼし ${lost} 行`);
      if (tile) notes.push(`一覧内の文字: ${JSON.stringify(tile.text)}（${tile.x},${tile.y} ${tile.w}x${tile.h}）`);
    } finally {
      try {
        await guest.ev('window.__app.windowApiTrace(false)');
        await closeNew(guest, base);
      } finally {
        page.off('pageerror', onPageError);
      }
    }

    const ok = tile !== null && pageErrors === 0;
    if (!ok) {
      const log = await guest.ev(`(() => {
        const { lost, lines } = window.__app.engineLogSince(0);
        return { lost, lines: lines.filter((line) => /enum-dir(?:-entries)?:/.test(line)) };
      })()`);
      const listings = installedListings(log.lines).filter((l) => INSTALLED_GENERATORS.test(l.path));
      notes.push(`enum-dir-entries（Installed\\Generators、ログの取りこぼし ${log.lost} 行）: ${listings.length ? JSON.stringify(listings.map(({ path, rawEntries }) => ({ path, names: rawEntries }))) : '記録なし'}`);
    }
    return { ok, engineState: (await guest.state())?.state ?? null, notes, results: { list, tile, elapsedMs, drawnCount, inListCount, lost, pageErrors } };
  },
});
