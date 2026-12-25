// plugins/vital-channel-rack-ui (Issue #3079, C-5 completion conditions 2 and 5): Vital is put into the Channel rack with real key events (F8 opens the Plugin picker
// TPlugListForm, "Vital" is typed, Enter adds it: the route of plugins/vital-picker-listed; tools/e2e/lib/plugins.mjs INSTALLED_ROW is null, so insertFromDatabase is not used).
// The window that opens must be Vital's own plugin window: a new top-level or shown child window whose title or text names Vital (not the Sampler's window). Its rectangle
// is then read from the picture of the display (lib/picture.mjs, no text is read): it must be drawn, neither black (the black pixels are under half) nor flat (at least
// COLOURS_MIN colours). ok is true when the Vital window opens and is drawn in the picture, the engine stays engine-idle and the page raises no uncaught exception.
import { defineScenario } from '../../lib/scenario.mjs';
import { closeNew, openLids, picture, waitTable, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';
import { charKey, ensureChannelRack, fkeyPress, pressNamed, shiftKey, waitFor } from '../../lib/input.mjs';
import { clipRect, regionColours } from '../../lib/picture.mjs';
import { PLUGIN_LIST, RACK, childRect, rackBack } from '../../lib/windows.mjs';

const WORD = 'Vital';
const VITAL = /vital/i;
const PICKER_MS = 15000;
const KEY_GAP_MS = 400;
const FILTER_MS = 1500;
const OPEN_MS = 30000;
const DRAW_MS = 20000;
const POLL_MS = 1000;
const BLACK_MAX = 0.5;
const COLOURS_MIN = 8;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const label = (w) => w.title ?? w.name ?? '';
const engineCount = (guest) => guest.ev('window.__app.engineCount()');
const rackHeight = async (guest) => (await childRect(guest, RACK))?.h ?? null;

/** WORD typed one character at a time with real key events, KEY_GAP_MS after each (the search box's place scales with the display's DPR, so its width is not read) */
async function typeWord(guest) {
  for (const ch of WORD) {
    const k = charKey(ch);
    if (k.shift) await shiftKey(guest, true);
    await guest.key(k.code, k.key, k.vk, k.shift ? 8 : 0);
    if (k.shift) await shiftKey(guest, false);
    await sleep(KEY_GAP_MS);
  }
  return true;
}

/** the lids of the windows now (top-level and child): the baseline of what a press opens */
async function snapshot(guest) {
  const t = await windowTable(guest);
  return { top: new Set(t.top.map((w) => w.lid)), children: new Set(t.children.map((c) => c.lid)) };
}

/** the new windows since the baseline (the picker excluded) that name Vital: the rectangle of each (guest px) */
async function vitalWindows(guest, since, listLid) {
  const t = await windowTable(guest);
  const top = t.top.filter((w) => !since.top.has(w.lid) && w.lid !== listLid).map((w) => ({ lid: w.lid, cls: w.cls, name: w.title ?? '', rect: { x: w.x, y: w.y, w: w.w, h: w.h } }));
  const children = t.children.filter((c) => c.vis && !since.children.has(c.lid)).map((c) => {
    const r = absoluteRect(t, c.lid);
    return { lid: c.lid, cls: c.cls, name: c.text ?? '', rect: r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null };
  });
  return [...top, ...children].filter((w) => VITAL.test(label(w)) && w.rect && w.rect.w > 0 && w.rect.h > 0);
}

/** the pixels of a rectangle of the picture: how many there are, how many are black (R, G and B 0), and how many colours (sampled) */
function measure(pic, r) {
  const c = clipRect(pic, r);
  if (c === null) return { pixels: 0, black: 0, colours: 0 };
  const [x0, y0, x1, y1] = c;
  let black = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pic.stride + 4 * x;
      if (!(pic.bytes[i] | pic.bytes[i + 1] | pic.bytes[i + 2])) black++;
    }
  }
  return { pixels: (x1 - x0) * (y1 - y0), black, colours: regionColours(pic, r) };
}

/** the largest of the Vital windows, measured in the picture until it is drawn (not black, not flat) or DRAW_MS passes */
async function drawnVital(guest, wins) {
  const big = wins.reduce((a, b) => (b.rect.w * b.rect.h > a.rect.w * a.rect.h ? b : a));
  const t0 = Date.now();
  let m = null;
  for (;;) {
    m = measure(await picture(guest), big.rect);
    const drawn = m.pixels > 0 && m.black / m.pixels < BLACK_MAX && m.colours >= COLOURS_MIN;
    if (drawn || Date.now() - t0 >= DRAW_MS) return { win: big, m, drawn, waitedMs: Date.now() - t0 };
    await sleep(POLL_MS);
  }
}

export default defineScenario({
  id: 'plugins/vital-channel-rack-ui',
  covers: ['plugins/window/vital'],
  displays: ['4k-dpr1', '4k-dpr2'],
  expectFail: null,
  async run({ guest, page, log }) {
    const notes = [];
    const results = {};
    let pageErrors = 0;
    const onPageError = () => {
      pageErrors++;
    };
    page.on('pageerror', onPageError);
    try {
      if (!(await ensureChannelRack(guest))) {
        notes.push('Channel rack（TStepSeqForm）が出ない: F8 は押さない');
        return { ok: false, engineState: UNREAD, notes, results: { rackShown: false } };
      }
      const rackBefore = await rackHeight(guest);
      const base = await openLids(guest);
      const from = await engineCount(guest);
      await guest.focusDesktop();
      await fkeyPress(guest, 8);
      const list = await waitTable(guest, async (t) => t.top.find((w) => w.cls === PLUGIN_LIST && !base.has(w.lid)) ?? null, PICKER_MS);
      let wins = [];
      let drawn = null;
      let stage = '';
      try {
        if (!list) {
          stage = 'F8 で Plugin picker が出ない';
        } else {
          await typeWord(guest);
          await sleep(FILTER_MS);
          const since = await snapshot(guest);
          await pressNamed(guest, 'Enter');
          const found = await waitFor(async () => {
            const w = await vitalWindows(guest, since, list.lid);
            return w.length ? w : null;
          }, OPEN_MS);
          wins = found ?? [];
          stage = found ? 'Vital の名の窓が開いた' : `Enter の後 ${OPEN_MS} ms まで Vital の名の窓が開かない`;
          if (found) drawn = await drawnVital(guest, found);
        }
      } finally {
        await closeNew(guest, base).catch(() => []);
        await rackBack(guest).catch(() => null);
      }
      const rackAfter = await rackHeight(guest);
      const audit = (w) => `${w.cls} "${label(w)}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}`;
      notes.push(`段: ${stage}`);
      notes.push(`Channel rack の高さ: 押す前 ${rackBefore ?? UNREAD}、後 ${rackAfter ?? UNREAD}`);
      notes.push(`Vital の名の窓: ${wins.length ? wins.map(audit).join(' | ') : 'なし'}`);
      if (drawn) {
        const { m, drawn: ok, waitedMs } = drawn;
        const blackRatio = m.pixels ? +(m.black / m.pixels).toFixed(4) : null;
        notes.push(`Vital の窓の画素（${waitedMs} ms 後）: ${m.pixels} 画素、黒 ${m.black}（比 ${blackRatio}）、色 ${m.colours} 種、描かれた ${ok}`);
        results.vital = { window: drawn.win, pixels: m.pixels, black: m.black, blackRatio, colours: m.colours, drawn: ok, waitedMs };
      }
      const end = (await guest.state().catch(() => null)) ?? { state: UNREAD };
      notes.push(`ページの未捕捉例外: ${pageErrors} 件`);
      notes.push(`engine の状態: ${end.state}`);
      results.stage = stage;
      results.rackBefore = rackBefore;
      results.rackAfter = rackAfter;
      results.engineCountFrom = from;
      results.engineState = end.state;
      results.pageErrors = pageErrors;
      const opened = wins.length > 0;
      const ok = opened && drawn?.drawn === true && pageErrors === 0 && end.state === 'engine-idle';
      notes.push(`ok ${ok}: Vital の窓が開き、画素で描かれ、例外と engine の停止が無いこと`);
      log(`Vital window ${opened}; drawn ${drawn?.drawn ?? false}; page errors ${pageErrors}; engine ${end.state}`);
      return { ok, engineState: end.state, notes, results };
    } finally {
      page.off('pageerror', onPageError);
    }
  },
});
