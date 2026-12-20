// input/cursor-window-edge-trace (Issue #2581): a diagnosis, not a check. The eight edges and corners of a sizable window are measured with the window and the points of
// input/cursor-window-edge-eight (2 px inside the edge). At each point the page's cursor is recorded (the picture's data URL left out), with the page's explanation of it
// (why: the handle, the resource's name or ordinal, the RT_CURSOR id, the size and the hot spot, the standard cursor's IDC, or SetCursor(NULL)) and the engine's SetCursor lines
// of the window-API trace. ok is true only when all eight points give an explanation and none is covered by another window. The kind of picture is not judged.
import { createHash } from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';
import { windowTable } from '../../lib/common.mjs';
import { rootOf } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';

const DIRS = ['N', 'S', 'E', 'W', 'NE', 'SW', 'NW', 'SE'];
const DIAGONALS = ['NE', 'SW', 'NW', 'SE'];
const PLACEHOLDER = 'not asked yet';
// the page's explanations (app/src/ui/cursor.ts, pictured): "the guest's cursor <source> (handle 0x..): RT_CURSOR <id> | made by CreateIconIndirect, <w> x <h>, hot spot <x>, <y>, ..."
const PICTURE_WHY = /^the guest's cursor (.+?) \(handle (0x[0-9a-fA-F]+)\): (?:made by CreateIconIndirect|RT_CURSOR (\d+)), (\d+) x (\d+), hot spot (\d+), (\d+)/;
const IDC_WHY = /standard cursor .*?IDC (\d+)/;
// the handle wherever the page names it: "(handle 0x..)", "(CreateIconIndirect, handle 0x..)", "a handle with no identity (0x..): shown as the arrow"
const HANDLE_WHY = /(?:handle |\()(0x[0-9a-fA-F]+)\)/;
const REMOVED_WHY = /^SetCursor\(NULL\)/;
// the engine's window-API trace line of SetCursor (lift/runtime/ss_gdi.c): the handle given, its standard identifier, the previous handle
const SET_CURSOR_LINE = /window-api: SetCursor (0x[0-9a-fA-F]+|0) idc=(\d+) prev=(0x[0-9a-fA-F]+|0)/;
// the page's engine log keeps its last 50000 lines (app/src/main.ts ENGINE_LOG_LIMIT): once it has reached that length, its lines have moved and a mark is no position into it
const ENGINE_LOG_LIMIT = 50000;

const resizable = (desk) => I.windowsOf(desk.table).filter((x) => x.cls === 'TMIDIForm' && x.vis !== false && x.rect && x.rect.w >= 150 && x.rect.h >= 150);
const pictureId = (css) => (css.startsWith('image-set(') ? `picture ${createHash('sha1').update(css).digest('hex').slice(0, 8)}` : css);
const shortCss = (css) => css.replace(/url\("[^"]*"\)/, 'url(…)').slice(0, 120);
const or = (v, miss = '確認できない') => (v === null || v === undefined ? miss : v);

/** what the page's explanation names: the handle, the resource's name or ordinal (source), the RT_CURSOR id (or made by CreateIconIndirect), the size and the hot spot, the standard cursor's IDC, or the removed cursor */
function explain(why) {
  const text = String(why ?? '');
  const pic = PICTURE_WHY.exec(text);
  const idc = IDC_WHY.exec(text);
  const handle = HANDLE_WHY.exec(text);
  const removed = REMOVED_WHY.test(text);
  return {
    why: text.slice(0, 200),
    explained: text !== PLACEHOLDER && (handle !== null || idc !== null || removed),
    handle: handle ? handle[1] : null,
    idc: idc ? Number(idc[1]) : null,
    removed,
    source: pic ? pic[1] : null,
    made: pic ? pic[3] === undefined : false,
    rt: pic && pic[3] !== undefined ? Number(pic[3]) : null,
    size: pic ? { w: Number(pic[4]), h: Number(pic[5]), hotX: Number(pic[6]), hotY: Number(pic[7]) } : null,
  };
}

/** the raw SetCursor lines and the pointer's hits since the mark. Once the log has reached its limit, the mark can no longer delimit the move. */
async function traceSince(guest, mark) {
  const r = await guest.ev(`(() => { const l = window.__app.engineLog(); return { len: l.length, lines: l.slice(${Number(mark)}).map(String).filter((x) => /window-api: SetCursor |hit: /.test(x)) }; })()`);
  if (r.len >= ENGINE_LOG_LIMIT) return { found: false, setCursor: [], hits: [] };
  const setCursor = r.lines.filter((line) => line.includes('window-api: SetCursor '));
  return { found: true, setCursor, hits: r.lines.map(I.parseHit).filter(Boolean) };
}

/** the handle of the last SetCursor line (null: none, or SetCursor(NULL)) */
function traceHandleOf(lines) {
  const handle = SET_CURSOR_LINE.exec(lines.at(-1) ?? '')?.[1];
  return handle && handle !== '0' ? handle : null;
}

function describe(r) {
  if (!r.explained) return `no explanation: ${r.reason}`;
  if (r.removed) return 'SetCursor(NULL): the guest removed the cursor (no handle)';
  const parts = [`handle ${or(r.handle)}${r.handle === null && r.traceHandle !== null ? ` (trace ${r.traceHandle})` : ''}`];
  if (r.idc !== null) parts.push(`IDC ${r.idc}`);
  else {
    parts.push(`source ${or(r.source)}`);
    parts.push(r.made ? 'made by CreateIconIndirect' : `RT_CURSOR ${or(r.rt)}`);
    parts.push(r.size ? `${r.size.w} x ${r.size.h}, hot spot ${r.size.hotX}, ${r.size.hotY}` : 'size 確認できない');
  }
  return parts.join(', ');
}

function setCursorText(r) {
  if (!r.setCursorFound) return 'SetCursor 確認できない（ログ上限で基準の行が失われた）';
  return r.setCursor.length > 0 ? r.setCursor.join('; ') : 'SetCursor 行なし';
}

/** Compare handles from the page snapshot and compare the image URLs, not the CSS hot spots or the trace's last (possibly intermediate) call. */
function against(r, n, images) {
  const h = r.handle, nh = n.handle;
  if (r.covered || n.covered) return '確認できない（測定点が別の窓に覆われている）';
  if (h === null || nh === null) return `確認できない（handle ${or(h)} / N ${or(nh)}）`;
  if (h === nh) return `北辺と同じハンドル ${h}`;
  const img = images.get(r.dir), northImg = images.get(n.dir);
  const picture = !img || !northImg ? '画像の一致は確認できない' : img === northImg ? '同じ画像に解決される' : '別の画像に解決される';
  return `別のハンドル ${h}（北辺は ${nh}）; ${picture}`;
}

export default defineScenario({
  id: 'input/cursor-window-edge-trace',
  covers: [],
  async run({ guest, page }) {
    const base = I.lidsOf(await windowTable(guest));
    let desk = await I.deskNow(guest);
    if (resizable(desk).length === 0) {
      await guest.focusDesktop();
      await I.fkeyPress(guest, 10);
      await I.waitFor(async () => (resizable(await I.deskNow(guest)).length > 0 ? true : null), 5000);
      desk = await I.deskNow(guest);
    }
    const cands = resizable(desk);
    if (cands.length === 0) {
      await I.closeFresh(guest, base);
      return { ok: false, engineState: await I.stateOf(guest), notes: ['no resizable window (the Settings window, F10) in the window table'] };
    }
    const w = cands[0];
    const root = rootOf(desk.table, w.lid)?.lid ?? 0;
    await I.traceOn(guest);
    await sleep(300);
    const rows = [];
    const images = new Map();
    for (const dir of DIRS) {
      const p = I.edgePoint(w.rect, dir);
      const top = I.topLidAt(desk.table.top, p.x, p.y);
      const covered = top !== root;
      const mark = await I.logMark(guest);
      await I.cursorAt(guest, page, p.x, p.y);
      await I.settle(page, 4000);
      const app = await I.appCursor(page);
      const css = app.picture?.css ?? app.css;
      images.set(dir, /^image-set\(url\("([^"]+)"\)/.exec(css)?.[1]);
      const e = explain(app.why);
      const tr = await traceSince(guest, mark);
      const traceHandle = traceHandleOf(tr.setCursor);
      rows.push({
        dir,
        at: `${p.x},${p.y}`,
        covered,
        css: pictureId(css),
        cssShape: shortCss(css),
        ...e,
        traceHandle,
        setCursor: tr.setCursor,
        setCursorFound: tr.found,
        moveHit: tr.hits.some((h) => h.what === 'move' && h.x === p.x && h.y === p.y),
        reason: e.explained ? null : `the explanation names no handle, no IDC and no SetCursor(NULL) (why: ${JSON.stringify(e.why.slice(0, 80))})`,
      });
    }
    await I.closeFresh(guest, base);
    const at = (d) => rows.find((r) => r.dir === d);
    const n = at('N');
    const notes = [`${w.child ? 'child' : 'top-level'} ${w.cls} "${w.label}" ${w.rect.w}x${w.rect.h} at ${w.rect.x},${w.rect.y}`];
    for (const r of rows) notes.push(`${r.dir} at ${r.at}${r.covered ? ' (covered by another window)' : ''}: CSS ${r.cssShape} [${r.css}]; ${describe(r)}; ${setCursorText(r)}; move hit at the point ${r.moveHit}`);
    for (const d of DIAGONALS) notes.push(`${d} against N: ${against(at(d), n, images)}`);
    const explained = rows.filter((r) => r.explained).length;
    const attributed = rows.filter((r) => r.moveHit).length;
    notes.push(`explained ${explained} of ${rows.length}; not covered ${rows.every((r) => !r.covered)}; each SetCursor window holds its own move hit ${attributed} of ${rows.length}`);
    return { ok: rows.every((r) => r.explained && !r.covered), engineState: await I.stateOf(guest), notes, results: rows };
  },
});
