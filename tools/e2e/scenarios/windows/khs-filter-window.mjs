// windows/khs-filter-window (Issue #3224, the window part of #3126): kHs Filter is inserted into Mixer Insert 1's FX Slot 1 (Slot 1 > More plugins... > Select effect plugin, the word "khs" typed, the first row double-clicked), and its plugin window opens. At DPR 1 and DPR 2 the window is inside the desk and its picture is drawn (not one colour).
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, picture, POPUP, waitGone, waitTable, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { ensureMixer, findWin, pictureSettled, typeText, windowsOf } from '../../lib/input.mjs';
import { regionColours } from '../../lib/picture.mjs';
import { INSERT1, MIXER, mixerRect, SLOT1, slowDoubleClick } from '../../lib/plugins.mjs';
import { done } from '../../lib/windows.mjs';

const WORD = 'khs';
const KHS = /khs\s*filter/i;
const INSERT_1 = '(Insert 1)';
// the Mixer measured at 4k-dpr1 (3436 x 500 guest px): the Insert 1 strip scales with the Mixer's height, so it is placed by the height (at DPR 2 the clipped width hits Master)
const MIXER_DPR1 = { w: 3436, h: 500 };
const CHOOSER = 'Select effect plugin';
const CHOOSER_CLASS = 'TPluginListForm';
const CHOOSER_MS = 15000;
// the window opens under the placeholder title and its name is drawn about 16 s after the double-click (measured at both DPRs in #3254)
const WINDOW_MS = 40000;
const SETTLE_MS = 1500;
const MORE_PLUGINS = { dx: 58, dy: 10 };
const CHOOSER_SEARCH = { dx: 231, dy: 29 };
// the first row's centre (guest px from the chooser's top): the list's rows are drawn at a larger size at DPR 2 (measured on the screen at both DPRs)
const FIRST_ROW_DY = { 1: 65, 2: 117 };
const FIRST_ROW_DX = 80;
const MIN_COLOURS = 16;

const inside = (r, desk) => r.x >= 0 && r.y >= 0 && r.x + r.w <= desk.gw && r.y + r.h <= desk.gh;

/** Mixer Insert 1 is selected by a slow double-click, then Slot 1's picker is opened: the picker's own opener places Insert 1 by the clipped width (Master at DPR 2) */
async function openInsertOnePicker(guest) {
  await guest.focusDesktop();
  await guest.escape();
  await sleep(500);
  await ensureMixer(guest);
  const r = await mixerRect(guest);
  if (!r) return { error: 'the Mixer (TFXForm) is not shown', pop: null };
  await slowDoubleClick(guest, r.x + Math.round(INSERT1.fx * MIXER_DPR1.w * r.h / MIXER_DPR1.h), r.y + Math.round(INSERT1.fy * r.h));
  const selected = await waitTable(guest, async (t) => t.children.some((c) => c.vis && c.cls === MIXER && c.text === 'Mixer - Insert 1'), 5000);
  if (!selected) return { error: 'the Mixer did not select Insert 1', pop: null };
  const base = await openLids(guest);
  await guest.click(r.x + Math.round(SLOT1.fx * r.w), r.y + Math.round(SLOT1.fy * r.h));
  const pop = await waitTable(guest, async (t) => t.top.findLast((w) => w.cls === POPUP && !base.has(w.lid)) ?? null, 5000);
  return { error: pop ? null : 'no picker after the Slot 1 click', pop };
}

export default defineScenario({
  id: 'windows/khs-filter-window',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run({ guest }) {
    const picker = await openInsertOnePicker(guest);
    if (picker.error || !picker.pop) {
      return done(false, {}, [`picker: Insert 1 の Slot 1 の picker が出ない（${picker.error ?? '不明'}）`]);
    }
    const base = await openLids(guest);
    try {
      await guest.click(picker.pop.x + MORE_PLUGINS.dx, picker.pop.y + MORE_PLUGINS.dy);
      const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === CHOOSER_CLASS && !base.has(w.lid) && w.title === CHOOSER) ?? null, CHOOSER_MS);
      if (!chooser) return done(false, {}, [`一覧: 「More plugins...」の後、${CHOOSER_MS} ms まで chooser（${CHOOSER_CLASS}「${CHOOSER}」）が出ない`]);
      await guest.click(chooser.x + CHOOSER_SEARCH.dx, chooser.y + chooser.h - CHOOSER_SEARCH.dy);
      await sleep(400);
      await typeText(guest, WORD);
      await sleep(SETTLE_MS);
      const k = await guest.guestPerCss();
      const dy = k >= 2 ? FIRST_ROW_DY[2] : FIRST_ROW_DY[1];
      await guest.dblclick(chooser.x + FIRST_ROW_DX, chooser.y + dy);
      const chosen = await waitGone(guest, [chooser.lid], CHOOSER_MS);
      const editor = await waitTable(guest, async (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && KHS.test(w.label ?? '')) ?? null, WINDOW_MS);
      if (!editor) {
        const now = windowsOf(await windowTable(guest)).filter((w) => w.vis && !base.has(w.lid)).map((w) => `${w.cls}「${w.label}」`);
        return done(false, { chosen, dpr: k }, [
          `挿入: "${WORD}" の後、一覧の先頭の行（y ${dy}、guest px）を二度押ししたが、kHs Filter の窓（TPluginForm）が ${WINDOW_MS} ms まで出ない（一覧を閉じた ${chosen}）`,
          `今の新しい窓（子窓を含む）: ${now.join('、') || 'なし'}`,
        ]);
      }
      const desk = await guest.desk();
      const r = editor.rect;
      const onDesk = inside(r, desk);
      const onMixer = editor.label.includes(INSERT_1);
      await pictureSettled(guest, r);
      const colours = regionColours(await picture(guest), r);
      const drawn = colours >= MIN_COLOURS;
      await guest.focusDesktop();
      await guest.escape();
      const closed = Boolean(await waitTable(guest, async (t) => !findWin(t, (w) => w.lid === editor.lid && w.vis), WINDOW_MS));
      return done(onMixer && onDesk && drawn && closed, { chosen, dpr: k, window: { label: editor.label, rect: r }, onMixer, onDesk, colours, drawn, closed }, [
        `挿入: "${WORD}" の先頭の行（y ${dy}、guest px）を二度押し、一覧を閉じた ${chosen}`,
        `窓: ${editor.label} at ${r.x},${r.y} ${r.w}x${r.h}、挿入先 Insert 1 ${onMixer}、デスクの内側 ${onDesk}、描画の色数 ${colours}（${MIN_COLOURS} 以上で描かれたと見る。色数による判定で、崩れの位置までは見ない）、Escape で閉じた ${closed}`,
      ]);
    } finally {
      await closeNew(guest, base);
    }
  },
});
