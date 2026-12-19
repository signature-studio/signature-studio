// settings/general-scroll-keeps-picture: General scrolled down and back up: the page's picture is the same as before the scroll, no all-black region is in the page, and the engine runs (L-064).
// What it adds over R13 (regression/r13-settings-general-scroll.mjs): R13 reads the picture through deskDumpBase64(true) (with WebGL, a read-back of the desktop canvas: worker.ts desk-peek)
// and judges by shares of pixels. This scenario takes a page screenshot of the General page's rectangle (what the browser composes), requires the round trip to be exactly equal (a hash, not a share),
// and fails on a black region of BLACK_MIN_PX pixels or more even when it is small against the page.
import { defineScenario } from '../../lib/scenario.mjs';
import { withSettings, goTab, settingsWin, sheetNamed, engineState } from '../../lib/settings.mjs';
import { windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { blackRegions, regionHash } from '../../lib/picture.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { sleep } from '../../lib/flow.mjs';
import { geometry } from '../regression/common.mjs';
import { clipRectCss } from '../regression/r22-riff-notes-added.mjs';
import { parkPointer } from '../regression/r13-settings-general-scroll.mjs';

const NOTCHES = 6;
const BACK = NOTCHES + 4;
const SETTLE_MS = 1300;
/** a connected group of pure-black pixels (R, G and B 0) inside the page is a black region from this many pixels (a 16 x 16 square, or a thin band of the same area) */
const BLACK_MIN_PX = 256;

export default defineScenario({
  id: 'settings/general-scroll-keeps-picture',
  covers: ['settings/page/general', 'settings/control/general-tquickscrollboxscroller-1'],
  displays: ['4k-dpr1'],
  expectFail: null,
  run(ctx) {
    return withSettings(ctx, async () => {
      const g = ctx.guest;
      const sheet = await goTab(g, 'General');
      const t = await windowTable(g);
      const w = settingsWin(t);
      const sh = sheet !== null && w ? sheetNamed(t, w.lid, 'General') : null;
      if (!sh) return { ok: false, engineState: await engineState(g), notes: ['no General page in the settings window'], results: {} };
      const page = absoluteRect(t, sh.lid);
      const at = { x: Math.round(page.x + page.w / 2), y: Math.round(page.y + page.h / 2) };
      const park = { x: w.x + w.w - 4, y: w.y + w.h - 4 };
      // On 4k-dpr1 the desktop fills the viewport at 1:1. Capture the browser's composed pixels (the page screenshot),
      // not the read-back of the desktop canvas that deskDumpBase64(true) returns.
      const clip = clipRectCss(await geometry(g), { x: page.x, y: page.y, w: page.w, h: page.h });
      const shot = async () => {
        const { width, height, rgba: bytes } = decodePngRgba(await g.page.screenshot({ clip, scale: 'css' }));
        if (width !== clip.width || height !== clip.height) throw new Error(`General screenshot is ${width}x${height}, expected ${clip.width}x${clip.height}`);
        const pic = { w: width, h: height, stride: width * 4, bytes };
        const black = blackRegions(pic, 1).big.filter((region) => region.pixels >= BLACK_MIN_PX);
        return { hash: regionHash(pic, { x: 0, y: 0, w: pic.w, h: pic.h }), black: black.length, largest: black[0]?.pixels ?? 0 };
      };
      await g.wheel(at.x, at.y, 2, -120);
      await parkPointer(g, at, park);
      await sleep(800);
      const top = await shot();
      await g.wheel(at.x, at.y, NOTCHES, 120);
      await parkPointer(g, at, park);
      await sleep(SETTLE_MS);
      const down = await shot();
      await g.wheel(at.x, at.y, BACK, -120);
      await parkPointer(g, at, park);
      await sleep(SETTLE_MS);
      const back = await shot();
      const moved = down.hash !== top.hash;
      const same = back.hash === top.hash;
      const state = await engineState(g);
      const ok = moved && same && top.black === 0 && down.black === 0 && back.black === 0 && state === 'engine-idle';
      return { ok, engineState: state, notes: [`General at ${page.x},${page.y} ${page.w}x${page.h}: picture moved by the scroll ${moved}; picture back at the top the same ${same}; black regions (>= ${BLACK_MIN_PX} px) in the page top ${top.black}, down ${down.black} (largest ${down.largest} px), back ${back.black} (largest ${back.largest} px)`], results: { page: [page.x, page.y, page.w, page.h], moved, same, blackTop: top.black, blackDown: down.black, blackBack: back.black, largestBlackDown: down.largest, largestBlackBack: back.largest } };
    });
  },
});
