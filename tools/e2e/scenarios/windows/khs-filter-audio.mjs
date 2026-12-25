// windows/khs-filter-audio (Issue #3225, the audio part of #3126): the kick (the input sound that Mixer Insert 1 carries to the Master) plays, and kHs Filter is inserted into Insert 1's FX Slot 1 (the route of windows/khs-filter-window).
// The output is captured while the transport plays: twice before the insertion (the noise of the same state: the kick's phase in a window) and once after the plugin window opens. The captures must be non-silent,
// and the output must change with the filter: the high-frequency share (the energy of the first difference over the energy) or the level (rms) differs from the first capture by at least DIFF_MIN (relative)
// and by more than twice the noise of the two captures without the filter.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, POPUP, waitGone, waitTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { ensureMixer, findWin, typeText } from '../../lib/input.mjs';
import { activeSampleRate, framesForSeconds, kickSteps, playStart, playStop, WARM_MS } from '../../lib/audio.mjs';
import { INSERT1, MIXER, mixerRect, SLOT1, slowDoubleClick } from '../../lib/plugins.mjs';
import { done } from '../../lib/windows.mjs';

const WORD = 'khs';
const KHS = /khs\s*filter/i;
const INSERT_1 = '(Insert 1)';
// the Mixer measured at 4k-dpr1 (3436 x 500 guest px), as windows/khs-filter-window
const MIXER_DPR1 = { w: 3436, h: 500 };
const CHOOSER = 'Select effect plugin';
const CHOOSER_CLASS = 'TPluginListForm';
const CHOOSER_MS = 15000;
// the window opens under the placeholder title and its name is drawn about 16 s after the double-click (measured in #3254)
const WINDOW_MS = 40000;
const SETTLE_MS = 1500;
const MORE_PLUGINS = { dx: 58, dy: 10 };
const CHOOSER_SEARCH = { dx: 231, dy: 29 };
// the first row's centre (guest px from the chooser's top) at 4k-dpr1
const FIRST_ROW = { dx: 80, dy: 65 };
const CAPTURE_SEC = 4;
// the output's level (rms) and the share of its high frequencies (see SHAPE) must differ by this relative amount with the filter in the slot
const DIFF_MIN = 0.05;
// the rms of a non-silent capture of the kick (the output of a silent transport is 0)
const RMS_MIN = 0.002;

/** the output of `sec` seconds (interleaved stereo, armed now): the mono level (rms, peak) and the high-frequency share (the energy of the first difference over the energy) */
const SHAPE = (index) => `(() => { const a = window.__app.audio; if (!a || a.captures.length <= ${index}) return null; const c = a.captures.splice(${index}, 1)[0]; const f = c.frames; const n = f.length / 2; let e = 0, d = 0, pk = 0, nan = 0, prev = 0; for (let i = 0; i < n; i++) { const l = f[2 * i], r = f[2 * i + 1]; if (!Number.isFinite(l) || !Number.isFinite(r)) { nan++; continue; } const m = 0.5 * (l + r); e += m * m; if (Math.abs(m) > pk) pk = Math.abs(m); if (i > 0) d += (m - prev) * (m - prev); prev = m; } return { valid: c.valid, frames: n, nan, rms: Math.sqrt(e / n), peak: pk, hf: e > 0 ? d / e : 0 }; })()`;

async function shapeOf(guest, sec) {
  const rate = await activeSampleRate(guest);
  const frames = framesForSeconds(rate, sec);
  const index = await guest.ev(`(() => { const a = window.__app.audio; const i = a.captures.length; a.armCapture(${frames}, true); return i; })()`);
  const t0 = Date.now();
  while (Date.now() - t0 < sec * 1000 + 12000) {
    const r = await guest.ev(SHAPE(index)).catch(() => null);
    if (r !== null) return r;
    await sleep(250);
  }
  return null;
}

const relDiff = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-12);

/** Mixer Insert 1 is selected by a slow double-click, then Slot 1's picker is opened; `base` is the windows open before the picker (closed again after the check) */
async function openInsertOnePicker(guest) {
  await guest.focusDesktop();
  await guest.escape();
  await sleep(500);
  await ensureMixer(guest);
  const r = await mixerRect(guest);
  if (!r) return { error: 'the Mixer (TFXForm) is not shown', pop: null, base: null };
  await slowDoubleClick(guest, r.x + Math.round(INSERT1.fx * MIXER_DPR1.w * r.h / MIXER_DPR1.h), r.y + Math.round(INSERT1.fy * r.h));
  const selected = await waitTable(guest, async (t) => t.children.some((c) => c.vis && c.cls === MIXER && c.text === 'Mixer - Insert 1'), 5000);
  if (!selected) return { error: 'the Mixer did not select Insert 1', pop: null, base: null };
  const base = await openLids(guest);
  await guest.click(r.x + Math.round(SLOT1.fx * r.w), r.y + Math.round(SLOT1.fy * r.h));
  const pop = await waitTable(guest, async (t) => t.top.findLast((w) => w.cls === POPUP && !base.has(w.lid)) ?? null, 5000);
  return { error: pop ? null : 'no picker after the Slot 1 click', pop, base };
}

/** kHs Filter is inserted (More plugins..., the word typed, the first row double-clicked); the plugin window is waited for */
async function insertKhs(guest) {
  const picker = await openInsertOnePicker(guest);
  if (picker.error || !picker.pop) return { error: `picker: Insert 1 の Slot 1 の picker が出ない（${picker.error ?? '不明'}）`, base: picker.base, editor: null };
  const base = picker.base;
  await guest.click(picker.pop.x + MORE_PLUGINS.dx, picker.pop.y + MORE_PLUGINS.dy);
  const chooser = await waitTable(guest, async (t) => t.top.find((w) => w.cls === CHOOSER_CLASS && !base.has(w.lid) && w.title === CHOOSER) ?? null, CHOOSER_MS);
  if (!chooser) return { error: `一覧: 「More plugins...」の後、${CHOOSER_MS} ms まで chooser（${CHOOSER_CLASS}「${CHOOSER}」）が出ない`, base, editor: null };
  await guest.click(chooser.x + CHOOSER_SEARCH.dx, chooser.y + chooser.h - CHOOSER_SEARCH.dy);
  await sleep(400);
  await typeText(guest, WORD);
  await sleep(SETTLE_MS);
  await guest.dblclick(chooser.x + FIRST_ROW.dx, chooser.y + FIRST_ROW.dy);
  const chosen = await waitGone(guest, [chooser.lid], CHOOSER_MS);
  const editor = await waitTable(guest, async (t) => findWin(t, (w) => w.vis && w.cls === 'TPluginForm' && KHS.test(w.label ?? '')) ?? null, WINDOW_MS);
  return { error: editor ? null : `挿入: "${WORD}" の先頭の行を二度押ししたが、kHs Filter の窓（TPluginForm）が ${WINDOW_MS} ms まで出ない（一覧を閉じた ${chosen}）`, base, editor, chosen };
}

export default defineScenario({
  id: 'windows/khs-filter-audio',
  covers: [],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run({ guest }) {
    const kick = await kickSteps(guest);
    if (!kick.sound) return done(false, { kick }, ['入力: キック（Insert 1 が運ぶ入力音）が鳴らない。フィルタを掛ける音が無い']);
    if (!(await playStart(guest, WARM_MS))) return done(false, { kick }, ['再生: Space の後、トランスポートが動かない']);
    const before = await shapeOf(guest, CAPTURE_SEC);
    const again = await shapeOf(guest, CAPTURE_SEC);
    let ins = null;
    let after = null;
    let window = null;
    try {
      ins = await insertKhs(guest);
      if (ins.error || !ins.editor) return done(false, { kick, before }, [`挿入: ${ins.error ?? '窓が無い'}`]);
      window = { label: ins.editor.label, lid: ins.editor.lid };
      await sleep(SETTLE_MS);
      after = await shapeOf(guest, CAPTURE_SEC);
    } finally {
      if (ins?.editor) {
        await guest.focusDesktop();
        await guest.escape();
      }
      if (ins?.base) await closeNew(guest, ins.base);
      await playStop(guest);
    }
    const hfRel = before && after ? relDiff(before.hf, after.hf) : 0;
    const rmsRel = before && after ? relDiff(before.rms, after.rms) : 0;
    const noise = before && again ? Math.max(relDiff(before.hf, again.hf), relDiff(before.rms, again.rms)) : 0;
    const effect = Math.max(hfRel, rmsRel);
    const differs = effect >= Math.max(DIFF_MIN, 2 * noise);
    const audible = Boolean(before && after && before.valid && after.valid && before.rms > RMS_MIN && after.rms > RMS_MIN);
    const onMixer = window?.label.includes(INSERT_1) ?? false;
    return done(audible && differs && onMixer, { kick, window, onMixer, before, again, after, hfRel, rmsRel, noise, diffMin: DIFF_MIN, rmsMin: RMS_MIN }, [
      `挿入: "${WORD}" を Insert 1 の Slot 1 へ挿入、窓 ${window?.label ?? 'なし'}（挿入先 Insert 1 ${onMixer}）`,
      `出力（再生中、${CAPTURE_SEC} s）: 挿入前 rms ${before?.rms?.toFixed(4) ?? 'なし'}、高域の比 ${before?.hf?.toFixed(4) ?? 'なし'}、ピーク ${before?.peak?.toFixed(4) ?? 'なし'}；挿入前の再測 rms ${again?.rms?.toFixed(4) ?? 'なし'}、高域の比 ${again?.hf?.toFixed(4) ?? 'なし'}；挿入後 rms ${after?.rms?.toFixed(4) ?? 'なし'}、高域の比 ${after?.hf?.toFixed(4) ?? 'なし'}、ピーク ${after?.peak?.toFixed(4) ?? 'なし'}`,
      `差分: 挿入前後 高域の比 ${(hfRel * 100).toFixed(1)} %、rms ${(rmsRel * 100).toFixed(1)} %；挿入前どうしの揺れ（ノイズ） ${(noise * 100).toFixed(1)} %；差ありと見る下限 ${(Math.max(DIFF_MIN, 2 * noise) * 100).toFixed(1)} %；無音でない（rms ${RMS_MIN} 超）${audible}`,
    ]);
  },
});
