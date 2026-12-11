// R10 (#1408) theme-switch-all-13. Report (L-062, #1382): switching the theme crashes the engine. Expectation: the Settings window's Theme page lists the 13
// themes; each is chosen in turn (its tile is pressed); after each the engine is engine-idle (3 s later) and the picture changes.
// The tiles are pixels of the Theme page's grid (TQuickStringGrid): the window table has no text for them (#1505: the names are drawn in the grid). A tile is found by its
// place on the picture (lib/visual.mjs tilePoint: the grid is scrolled with its scroll bar's thumb). The themes are the .flstheme files of the installer list, in the order of
// the Theme page (themeOrderNames); the engine's log names the file it opens for the chosen tile.
// Issue #1845: the JPEG thumbnails DEDZII and Ash (the top view of the Theme grid) are compared with their artwork, as the browser's own JPEG decoder draws it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { picture } from '../../lib/common.mjs';
import { scrollGridTop, themeOrderNames, tileImageBox, tileOfTheme, tilePoint } from '../../lib/visual.mjs';
import { engineLines, pictureHash, settingsPage, sleep, startDefault, table, tops, under, SETTINGS, result } from './common.mjs';

const SCENARIO = {
  name: 'theme-switch-all-13',
  report: 'R10',
  expect: 'Settings > Theme: each of the 13 themes chosen in turn; after each the engine is engine-idle (3 s later) and the picture changes',
};
export const THEMES = themeOrderNames();
const GRID = 'TQuickStringGrid', SCROLLER = 'TQuickScrollBoxScroller', SHEET = 'TVectorSheet';

/** the visible page of the Settings window now: its TVectorSheet (the sheet's place and the table) */
async function sheetNow(guest) {
  const t = await table(guest);
  const st = tops(t).find((w) => w.cls === SETTINGS);
  if (!st) return { page: null, t };
  return { page: under(t, st.lid).find((w) => w.vis && w.cls === SHEET) ?? null, t };
}
const rectOf = (w) => ({ x: w.ax, y: w.ay, w: w.w, h: w.h });
const fileOf = (name) => new RegExp(`[\\\\/]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.flstheme`, 'i');

const BUNDLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'lift', 'out-app', 'bundle');
const JPEG_THUMBS = [
  { name: 'DEDZII', member: 'seed/resources/Artwork/Themes/DEDZII/thmDEDZII.jpg' },
  { name: 'Ash', member: 'seed/resources/Artwork/Themes/thmAsh.jpg' },
];
const MIN_CORRELATION = 0.8, SHIFT = 8, SCALES = [0.92, 0.94, 0.96, 0.98, 1, 1.02, 1.04], SAMPLES_X = 40, SAMPLES_Y = 20;

/** a file of the bundle's seed pack (SSSEEDP1, stored brotli-compressed): the extracted artwork the engine reads. The E2E job has the bundle, not the installer's files. */
function seedFile(member) {
  const manifest = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'raw', 'ss-Oz', 'manifest.json'), 'utf8'));
  const raw = zlib.brotliDecompressSync(fs.readFileSync(path.join(BUNDLE, 'br', 'ss-Oz', path.basename(manifest.seedPack.url))));
  if (raw.subarray(0, 8).toString('latin1') !== 'SSSEEDP1') throw new Error('the seed pack has no SSSEEDP1 magic');
  const base = 12 + raw.readUInt32LE(8);
  const entry = JSON.parse(raw.subarray(12, base).toString('utf8')).files.find((f) => f.path === member);
  if (!entry) throw new Error(`${member}: not in the seed pack`);
  const bytes = raw.subarray(base + entry.offset, base + entry.offset + entry.size);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(`${member}: sha256 mismatch`);
  return bytes;
}

/** the artwork as the browser's JPEG decoder gives it: its size and the luminance of each pixel, row by row */
async function referenceLuma(guest, image) {
  const data = Buffer.from(image).toString('base64');
  return guest.page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const luma = [];
    for (let i = 0; i < bmp.width * bmp.height; i++) luma.push(0.299 * px[4 * i] + 0.587 * px[4 * i + 1] + 0.114 * px[4 * i + 2]);
    return { w: bmp.width, h: bmp.height, luma };
  }, data);
}

const pearson = (a, b) => {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma, db = b[i] - mb;
    ab += da * db; aa += da * da; bb += db * db;
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
};

/** the best luminance correlation of a tile's box with the artwork, over shifts of up to SHIFT px and scales of SCALES (the guest draws the artwork at its own place and size in the cell: the box is measured to a few px and a few %) */
function thumbCorrelation(pic, ref, box) {
  const want = [];
  for (let v = 0; v < SAMPLES_Y; v++) {
    for (let u = 0; u < SAMPLES_X; u++) {
      const x = Math.min(ref.w - 1, Math.floor(((u + 0.5) / SAMPLES_X) * ref.w)), y = Math.min(ref.h - 1, Math.floor(((v + 0.5) / SAMPLES_Y) * ref.h));
      want.push(ref.luma[y * ref.w + x]);
    }
  }
  let best = { r: -1, dx: 0, dy: 0, sx: 1, sy: 1 };
  for (const sy of SCALES) {
    for (const sx of SCALES) {
      for (let dy = -SHIFT; dy <= SHIFT; dy++) {
        for (let dx = -SHIFT; dx <= SHIFT; dx++) {
          const got = [];
          for (let v = 0; v < SAMPLES_Y; v++) {
            for (let u = 0; u < SAMPLES_X; u++) {
              const x = Math.round(box.x + ((u + 0.5) / SAMPLES_X) * box.w * sx) + dx, y = Math.round(box.y + ((v + 0.5) / SAMPLES_Y) * box.h * sy) + dy;
              const i = y * pic.stride + 4 * x;
              got.push(0.299 * pic.bytes[i] + 0.587 * pic.bytes[i + 1] + 0.114 * pic.bytes[i + 2]);
            }
          }
          const r = pearson(got, want);
          if (r > best.r) best = { r, dx, dy, sx, sy };
        }
      }
    }
  }
  return { correlation: Math.round(best.r * 1000) / 1000, shift: [best.dx, best.dy], scale: [best.sx, best.sy] };
}

/** the JPEG thumbnails of the Theme page (its top view): each one's best correlation with its artwork as the browser decodes it */
async function thumbnailChecks(guest) {
  const { page, t } = await sheetNow(guest);
  const kids = page ? under(t, page.lid) : [];
  const grid = kids.find((w) => w.cls === GRID) ?? null;
  const scroller = kids.find((w) => w.cls === SCROLLER) ?? null;
  if (!grid || !scroller) return [];
  await scrollGridTop(guest, rectOf(scroller));
  await sleep(1500);
  const pic = await picture(guest);
  const rows = [];
  for (const { name, member } of JPEG_THUMBS) {
    const ref = await referenceLuma(guest, seedFile(member));
    const tile = tileOfTheme(name);
    rows.push({ name, tile, ...thumbCorrelation(pic, ref, tileImageBox(rectOf(grid), tile, ref.w / ref.h)) });
  }
  return rows;
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const sp = await settingsPage(guest, 'Theme');
    if (!sp.page) return result(false, (await guest.state())?.state ?? null, [...start.notes, sp.why ?? 'no Theme page'], { captions: sp.captions });
    const notes = [...start.notes];
    const thumbs = await thumbnailChecks(guest);
    const thumbsOk = thumbs.length === JPEG_THUMBS.length && thumbs.every((t) => t.correlation >= MIN_CORRELATION);
    notes.push(`JPEG thumbnails (correlation with the artwork, at least ${MIN_CORRELATION}): ${thumbs.map((t) => `${t.name} ${t.correlation} shift ${t.shift} scale ${t.scale}`).join(', ') || 'no grid'}`);
    log(notes.at(-1));
    const rows = [];
    for (const [i, name] of THEMES.entries()) {
      const { page, t } = await sheetNow(guest);
      const kids = page && page.text === 'Theme' ? under(t, page.lid) : [];
      const grid = kids.find((w) => w.cls === GRID) ?? null;
      const scroller = kids.find((w) => w.cls === SCROLLER) ?? null;
      const pt = grid && scroller ? await tilePoint(guest, rectOf(grid), rectOf(scroller), i + 1) : null;
      if (!pt) {
        rows.push({ name, found: false });
        notes.push(`theme "${name}": its tile is not in view of the Theme grid`);
        log(notes.at(-1));
        continue;
      }
      await sleep(1000);
      const before = await pictureHash(guest);
      const from = (await engineLines(guest)).length;
      await guest.click(pt.x, pt.y);
      await sleep(3000);
      const st = (await guest.state())?.state ?? null;
      const after = await pictureHash(guest);
      const named = (await engineLines(guest)).slice(from).some((l) => fileOf(name).test(l));
      rows.push({ name, found: true, tile: i + 1, state: st, changed: before !== after, named });
      log(`theme "${name}" (tile ${i + 1}): state ${st}, picture changed ${before !== after}, the engine names its file ${named}`);
    }
    const ok = rows.length === THEMES.length && rows.every((r) => r.found && r.state === 'engine-idle' && r.changed && r.named) && thumbsOk;
    notes.push(`switches: ${rows.map((r) => `${r.name} ${r.found ? `${r.state}/${r.changed ? 'changed' : 'same'}/${r.named ? 'named' : 'not named'}` : 'not found'}`).join(', ')}`);
    return result(ok, (await guest.state())?.state ?? null, notes, { rows, thumbs });
  },
};
