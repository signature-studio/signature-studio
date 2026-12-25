// plugins/vital-picker-listed (Issue #3173): the check that Vital is listed in the Plugin picker (F8, TPlugListForm). With real key events only, F8 is pressed, and the
// tile captions the picker draws are read until PICKER_MS. The picker rasterizes its captions with its own font renderer, not GDI (the window-API trace has no
// TextOutW, ExtTextOutW or DrawTextW line for them, measured in #3265), so the captions come from the picker's label tap (picker-text: the caption in r8, read by
// lift/runtime/ss_hle.c ss_hle_trace_picker_label, read-only). The list is the whole screen (3840x2160 at 0,0), so a caption the picker draws is inside it. ok is true
// when the list is shown and a caption naming Vital is drawn within PICKER_MS after F8. When it is not, the notes keep whether the list is shown, the captions drawn
// (count and names), the GDI text count, and the Installed\Generators listings of the engine log (enum-dir-entries, when the log still has them).
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { installedListings } from '../../lib/plugins.mjs';
import { KEYS, PLUGIN_LIST } from '../../lib/windows.mjs';

const VITAL = /Vital/i;
const PICKER_MS = 15000;
const POLL_MS = 250;
const CAPTION_IN_PAGE = /picker-text: c=/;
const CAPTION_LINE = /^(?:\[err\] )?picker-text: c=(\d+) units=([\da-f ]+)$/;
const DRAW_IN_PAGE = /window-api: (TextOutW|ExtTextOutW|DrawTextW) /;
const INSTALLED_GENERATORS = /[\\/]installed[\\/]generators[\\/]/i;
const LIST_MAX = 60;
const distinct = (xs) => [...new Set(xs)];

/** one caption of a picker-text line: the text decoded from its UTF-16 units; null for another line or a count that does not match */
function captionOf(line) {
  const m = CAPTION_LINE.exec(String(line));
  if (!m) return null;
  const text = m[2].trim().split(' ').map((u) => String.fromCharCode(parseInt(u, 16))).join('');
  return text.length === Number(m[1]) ? text : null;
}

/** the captions the picker drew since the position `from` (the picker trace must be on), in drawing order */
async function captionsSince(guest, from) {
  const lines = await guest.ev(`window.__app.engineLogSince(${Number(from)}).lines.filter((l) => ${CAPTION_IN_PAGE}.test(l))`);
  return lines.map(captionOf).filter((t) => t !== null);
}

/** the number of GDI text draws (TextOutW, ExtTextOutW and DrawTextW of the window-API trace) since `from`: the picker's captions are not among them */
async function gdiDrawsSince(guest, from) {
  return guest.ev(`window.__app.engineLogSince(${Number(from)}).lines.filter((l) => ${DRAW_IN_PAGE}.test(l)).length`);
}

const listOf = (t, base) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null;

export default defineScenario({
  id: 'plugins/vital-picker-listed',
  covers: [],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest, page }) {
    const notes = [];
    const base = await openLids(guest);
    let list = null, tile = null, captions = [], gdiDraws = 0, elapsedMs = 0, pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      await guest.focusDesktop();
      const from = await guest.ev('window.__app.engineCount()');
      const t0 = Date.now();
      await guest.key(...KEYS.F8);
      for (;;) {
        list = listOf(await windowTable(guest), base) ?? list;
        captions = await captionsSince(guest, from);
        tile = list ? captions.find((t) => VITAL.test(t)) ?? null : null;
        if (tile !== null || Date.now() - t0 >= PICKER_MS) break;
        await sleep(POLL_MS);
      }
      elapsedMs = Date.now() - t0;
      gdiDraws = await gdiDrawsSince(guest, from);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
      await closeNew(guest, base);
      page.off('pageerror', onPageError);
    }

    const names = distinct(captions);
    notes.push(`F8 から ${elapsedMs} ms: 一覧 ${list ? `あり（${list.cls} ${list.w}x${list.h} at ${list.x},${list.y}）` : 'なし'}、一覧の描画の文字 ${captions.length} 件（重複を除く ${names.length} 種）、GDI の文字描画（TextOutW・ExtTextOutW・DrawTextW）${gdiDraws} 件`);
    if (tile !== null) {
      notes.push(`一覧の Vital の文字: ${JSON.stringify(tile)}`);
    } else {
      notes.push(`一覧の Vital の文字: なし（F8 から ${PICKER_MS} ms まで）。一覧の描画の文字（重複を除く、先頭 ${Math.min(names.length, LIST_MAX)} 種）: ${JSON.stringify(names.slice(0, LIST_MAX))}`);
      const log = await guest.ev('window.__app.engineLogSince(0)');
      const generators = installedListings(log.lines).filter((l) => INSTALLED_GENERATORS.test(l.path));
      notes.push(`enum-dir-entries（Installed\\Generators、ログの取りこぼし ${log.lost} 行）: ${generators.length ? JSON.stringify(generators.map(({ path, count, rawEntries }) => ({ path, count, names: rawEntries }))) : '記録なし（この実行の残りのログに列挙の行が無い。列挙は Plugin database を開いたときに書かれ、この scenario は開かない）'}`);
    }
    notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
    return { ok: list !== null && tile !== null, engineState: (await guest.state())?.state ?? null, notes, results: { list, tile, elapsedMs, captionCount: captions.length, captionNames: names.slice(0, LIST_MAX), gdiDraws, pageErrors } };
  },
});
