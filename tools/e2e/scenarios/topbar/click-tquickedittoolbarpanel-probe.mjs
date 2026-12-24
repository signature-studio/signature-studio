// topbar/click-tquickedittoolbarpanel-probe (Issue #3111): the top bar's TQuickEditToolbarPanel parts 7, 8 and 12 at DPR 2, one after another. The part is found and clicked as
// topbar/click-tquickedittoolbar-probe does (its window-table place, the centre of its rectangle). A picture sample is a screenshot of the desk box (#desktop, device px, the guest's
// size: its pixels are the guest's). deskDumpBase64(true) is not read in a sample (its picture takes about 2.5 s); its window table is read as the text only (in the page).
// Per part: (a) no input: the box's changed pixels between the samples requested at 0, 1, 2 and 3 s (the self-motion), and the pixels of the box that changed among the four
// samples (the self-motion's pixels); (b) one left click at the centre, then the pictures requested at 0.5, 1.5 and 3 s after it (a screenshot each, on time); the window table of
// each is asked at its time too, but one table read runs at a time (the page answers one dump at a time), so a read asked while another is in flight is asked when that one has come
// back: its asked and returned times are recorded. Before the click: one screenshot, then the window table (the last step before the click; the windows shown then are the baseline). Per picture: the box's changed pixels (against the screenshot before the click), the same without the self-motion's pixels, the whole
// picture's changed pixels, and the windows that are new (the top-level ones and the visible children) with their class and title; (c) Escape while a window is new, ESCAPES times at
// most. The pictures are decoded after the schedule. A probe: it covers no feature and judges no effect. ok needs the three parts recorded (no error) and the engine not stopped.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect, parseDump } from '../../lib/dump.mjs';
import { MAIN_FORM, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount, clipRect, decodePicture } from '../../lib/picture.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { findPart, partOf, partTargetPoint } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbarpanel-7', 'tquickedittoolbarpanel-8', 'tquickedittoolbarpanel-12'];
const QUIET_LEAD_MS = 1000;
const QUIET_STEP_MS = 1000;
const QUIET_SAMPLES = 4;
const AFTER_MS = [500, 1500, 3000];
const ESCAPES = 2;
const SETTLE_MS = 500;

/** whether a point is inside a rectangle (guest px; the right and bottom edges are outside) */
const inside = (r, p) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
/** the windows the table shows, normalised: the top-level ones, then the visible children (a child's title is its text) */
const shown = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, top: true })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text, top: false })),
];
/** the windows shown now that were not shown at the baseline (by lid) */
const fresh = (t, base) => shown(t).filter((w) => !base.has(w.lid));
const label = (w) => `lid ${w.lid} ${w.cls} "${w.title}"${w.top ? '' : ' (child)'}`;

/** the windows that hold the point, in the window table's order: the top-level windows, then the visible child windows */
function holdersOf(t, p) {
  const out = t.top.filter((w) => inside(w, p)).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, top: true }));
  for (const c of t.children) {
    const r = c.vis ? absoluteRect(t, c.lid) : null;
    if (r !== null && inside(r, p)) out.push({ lid: c.lid, cls: c.cls, title: c.text, top: false });
  }
  return out;
}

/** one screenshot of the desk box (#desktop, CSS px of the page, device px in the PNG): the bytes are decoded by pictureOf after the schedule */
const shot = (guest, desk) => guest.page.screenshot({ clip: { x: desk.x, y: desk.y, width: desk.w, height: desk.h }, type: 'png' });

/** the window table as the engine has it now: deskDumpBase64(true) answers the picture as it is (no compose); only the table's text is kept */
const tableNow = async (guest) => parseDump(await guest.ev('window.__app.deskDumpBase64(true).then((d) => d.windows)', 60000));

/** a screenshot as a picture { w, h, stride, bytes } (RGBA, one row of w x 4 bytes): its size must be the guest's, or its pixels are not the guest's */
function pictureOf(png, desk) {
  const { width, height, rgba } = decodePngRgba(png);
  if (width !== desk.gw || height !== desk.gh) throw new Error(`the desk screenshot is ${width}x${height} px, the guest picture is ${desk.gw}x${desk.gh}`);
  return { w: width, h: height, stride: width * 4, bytes: rgba };
}

/** the screenshot and the picture (deskDumpBase64(true)) taken back to back: their sizes, and the pixels of the whole picture that differ (the self-motion is in them) */
async function fidelity(guest, desk) {
  const a = pictureOf(await shot(guest, desk), desk);
  const d = await guest.ev('window.__app.deskDumpBase64(true)', 60000);
  const b = decodePicture({ base64: d.base64, width: d.width, height: d.height });
  if (a.w !== b.w || a.h !== b.h) return `the screenshot is ${a.w}x${a.h} px and the picture ${b.w}x${b.h} px: not compared`;
  return `the screenshot ${a.w}x${a.h} px and the picture ${b.w}x${b.h} px, taken back to back: ${changedCount(a, b, { x: 0, y: 0, w: a.w, h: a.h })} px of the whole picture differ`;
}

/** the RGB of each pixel of a rectangle, row by row: one number (0xRRGGBB) per pixel */
function boxKeys(pic, r) {
  const c = clipRect(pic, r);
  if (c === null) return new Uint32Array(0);
  const [x0, y0, x1, y1] = c;
  const keys = new Uint32Array((x1 - x0) * (y1 - y0));
  let k = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pic.stride + 4 * x;
      keys[k++] = (pic.bytes[i] << 16) | (pic.bytes[i + 1] << 8) | pic.bytes[i + 2];
    }
  }
  return keys;
}

/** the pixels that differ between two samples of a box; with a mask (1 per pixel), the ones the mask does not hold */
function differing(a, b, mask = null) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && (mask === null || mask[i] === 0)) n++;
  return n;
}

/** the pixels of a box that differ from the first sample in any of the samples (1 per pixel): the self-motion's pixels */
function movingMask(samples) {
  const mask = new Uint8Array(samples[0].length);
  for (const s of samples) for (let i = 0; i < mask.length; i++) if (s[i] !== samples[0][i]) mask[i] = 1;
  return mask;
}

/** waits until the time `at` (ms since the epoch); at once when it has passed */
const until = (at) => sleep(Math.max(0, at - Date.now()));

/** one part: the self-motion (no input), then one left click and the samples after it, then Escape while a window is new */
async function probePart(guest, desk, slug, dpr) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  if (!hit || !rect || rect.w < 1 || rect.h < 1) {
    return { slug, recorded: false, notes: [`${slug} (DPR ${dpr}): no ${spec.cls} #${spec.n} with an area in the window table`], row: { part: slug, dpr, found: hit !== null, rect, recorded: false } };
  }
  const c = partTargetPoint(t, hit, rect, { slug, op: 'click', dpr });
  const holders = holdersOf(t, c);
  const front = holders.filter((h) => h.top && h.cls !== MAIN_FORM).at(-1) ?? holders.filter((h) => !h.top).at(-1) ?? null;
  const partFront = front !== null && front.lid === hit.lid;

  await rest(guest);
  await sleep(QUIET_LEAD_MS);
  const quietAt = Date.now();
  const quiet = [];
  for (let k = 0; k < QUIET_SAMPLES; k++) {
    await until(quietAt + k * QUIET_STEP_MS);
    const requested = Date.now() - quietAt;
    const png = await shot(guest, desk);
    quiet.push({ requestedMs: requested, returnedMs: Date.now() - quietAt, png });
  }
  const quietPics = quiet.map((s) => pictureOf(s.png, desk));
  const quietKeys = quietPics.map((p) => boxKeys(p, rect));
  const mask = movingMask(quietKeys);
  const between = quietKeys.slice(1).map((k, i) => differing(quietKeys[i], k));
  const movingPixels = mask.reduce((n, v) => n + v, 0);
  const pre = pictureOf(await shot(guest, desk), desk);
  const preKeys = boxKeys(pre, rect);
  const base = new Set(shown(await tableNow(guest)).map((w) => w.lid));

  await guest.click(c.x, c.y);
  const clickAt = Date.now();
  const press = [];
  let tableBusy = Promise.resolve();
  for (const ms of AFTER_MS) {
    await until(clickAt + ms);
    const requested = Date.now() - clickAt;
    const tableRead = tableBusy.then(async () => {
      const askedMs = Date.now() - clickAt;
      const table = await tableNow(guest);
      return { askedMs, returnedMs: Date.now() - clickAt, table };
    });
    tableRead.catch(() => {});
    tableBusy = tableRead.catch(() => {});
    const shotRead = shot(guest, desk).then((png) => ({ png, returnedMs: Date.now() - clickAt }));
    shotRead.catch(() => {});
    press.push({ requestedMs: requested, shotRead, tableRead });
  }
  const pics = await Promise.all(press.map((r) => r.shotRead));
  const tables = await Promise.all(press.map((r) => r.tableRead));
  const after = press.map((r, k) => {
    const pic = pictureOf(pics[k].png, desk);
    const keys = boxKeys(pic, rect);
    return {
      requestedMs: r.requestedMs,
      shotReturnedMs: pics[k].returnedMs,
      tableAskedMs: tables[k].askedMs,
      tableReturnedMs: tables[k].returnedMs,
      box: differing(preKeys, keys),
      afterSelf: differing(preKeys, keys, mask),
      screen: changedCount(pre, pic, { x: 0, y: 0, w: pic.w, h: pic.h }),
      opened: fresh(tables[k].table, base),
    };
  });

  let escapes = 0;
  let open = after.at(-1).opened;
  while (open.length > 0 && escapes < ESCAPES) {
    await guest.focusDesktop();
    await guest.escape();
    escapes++;
    await sleep(SETTLE_MS);
    open = fresh(await tableNow(guest), base);
  }
  const engineState = (await guest.state())?.state ?? null;

  const requestedAt = quiet.map((s) => s.requestedMs).join(', ');
  const pairs = between.map((n, k) => `${quiet[k].requestedMs}-${quiet[k + 1].requestedMs} ms ${n}`).join(', ');
  const place = `${slug} (DPR ${dpr}, lid ${hit.lid} ${spec.cls}): rect ${rect.x},${rect.y} ${rect.w}x${rect.h}, centre ${Math.floor(c.x)},${Math.floor(c.y)}; holders ${holders.length}: ${holders.map(label).join(', ') || 'none'}; frontmost ${front ? label(front) : 'none'}; the part is frontmost ${partFront}`;
  const self = `${slug}: no input, samples requested at ${requestedAt} ms; box changed pixels between consecutive samples: ${pairs}; pixels of the box that changed among the four samples (self-motion): ${movingPixels}`;
  const afterNotes = after.map((r) => `${slug}: left click, sample requested at ${r.requestedMs} ms (screenshot returned at ${r.shotReturnedMs} ms; window table asked at ${r.tableAskedMs} ms, returned at ${r.tableReturnedMs} ms): box ${r.box} px, after self-motion ${r.afterSelf} px, whole picture ${r.screen} px; opened ${r.opened.map(label).join(', ') || 'none'}`);
  const closing = `${slug}: Escape ${escapes} time(s); windows new at the end ${open.map(label).join(', ') || 'none'}; engine ${engineState}`;
  return {
    slug,
    recorded: true,
    notes: [place, self, ...afterNotes, closing],
    row: {
      part: slug, dpr, lid: hit.lid, cls: spec.cls, rect, centre: c, holders, frontmost: front, partFrontmost: partFront,
      selfMotion: { samples: quiet.map(({ requestedMs, returnedMs }) => ({ requestedMs, returnedMs })), between, movingPixels },
      press: after.map(({ requestedMs, shotReturnedMs, tableAskedMs, tableReturnedMs, box, afterSelf, screen, opened }) => ({ requestedMs, shotReturnedMs, tableAskedMs, tableReturnedMs, box, afterSelf, screen, opened })),
      escapes, openAtEnd: open, engineState, recorded: true,
    },
  };
}

const failed = (slug, dpr, e) => {
  const message = String(e?.message ?? e).slice(0, 200);
  return { slug, recorded: false, notes: [`${slug} (DPR ${dpr}): threw ${message}`], row: { part: slug, dpr, recorded: false, thrown: message } };
};

export default defineScenario({
  id: 'topbar/click-tquickedittoolbarpanel-probe',
  covers: [],
  displays: ['4k-dpr2'],
  async run({ guest }) {
    const dpr = await guest.ev('window.devicePixelRatio');
    const desk = await guest.desk();
    const picture = await fidelity(guest, desk).catch((e) => `not compared: ${String(e?.message ?? e).slice(0, 200)}`);
    const parts = [];
    let engineState = null;
    let stopped = false;
    for (const slug of PARTS) {
      parts.push(await probePart(guest, desk, slug, dpr).catch((e) => failed(slug, dpr, e)));
      const st = await guest.state();
      engineState = st?.state ?? null;
      stopped = isEngineStopped(st);
      if (stopped) break;
    }
    return {
      ok: !stopped && parts.length === PARTS.length && parts.every((p) => p.recorded),
      engineState,
      notes: [`picture: ${picture}`, ...parts.flatMap((p) => p.notes), ...(stopped ? [`the engine is ${engineState} after ${parts.at(-1).slug}: the parts after it are not recorded`] : [])],
      results: parts.map((p) => p.row),
    };
  },
});
