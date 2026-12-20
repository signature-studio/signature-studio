import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, windowTable } from '../../lib/common.mjs';
import { waitFor } from '../../lib/input.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';

// At DPR 1 the popup draws two light groups: the three Refresh rows, then the
// two rows under Misc (View voice count, View FPS). Find the bands in blank
// pixels at the right of the popup, away from the selected mode's checkmark.
function miscRows({ width, height, rgba }) {
  const bands = [];
  let begin = null;
  for (let y = 0; y <= height; y++) {
    const i = 4 * (y * width + width - 6);
    const light = y < height && rgba[i] > 175 && rgba[i + 1] > 175 && rgba[i + 2] > 175;
    if (light && begin === null) begin = y;
    if (!light && begin !== null) {
      if (y - begin >= 12) bands.push([begin, y]);
      begin = null;
    }
  }
  if (bands.length !== 2) return null;
  const [[a, b], [c, d]] = bands;
  if (Math.abs((b - a) / 3 - (d - c) / 2) > 1) return null;
  return { voices: c + Math.floor((d - c) * 0.25), fps: c + Math.floor((d - c) * 0.75) };
}

async function miscMenu(guest, page) {
  const table = await windowTable(guest);
  const part = findPart(table, partOf('tquickedittoolbarpanel-7'));
  const panel = part && absoluteRect(table, part.lid);
  if (!panel?.w || !panel.h) throw new Error('FPS menu toolbar part missing from the guest window table');
  const base = new Set(table.top.map((w) => w.lid));
  await guest.rightClick(panel.x + Math.floor(0.8 * panel.w), panel.y + Math.floor(0.75 * panel.h));
  const popup = await waitFor(async () => {
    const { pops } = await newWindows(guest, base);
    return pops.length === 1 ? pops[0] : null;
  }, 3000);
  if (!popup) throw new Error('FPS menu did not open');
  const desk = await guest.desk();
  const sx = desk.w / desk.gw;
  const sy = desk.h / desk.gh;
  const clip = { x: desk.x + popup.x * sx, y: desk.y + popup.y * sy, width: popup.w * sx, height: popup.h * sy };
  const rows = await waitFor(async () => {
    const image = decodePngRgba(await page.screenshot({ clip, scale: 'css' }));
    const pixels = miscRows(image);
    const y = (row) => popup.y + Math.floor(row * popup.h / image.height);
    return pixels && { fps: y(pixels.fps), voices: y(pixels.voices) };
  }, 3000);
  if (!rows) {
    await closeNew(guest, base);
    throw new Error('Refresh and Misc menu bands not found in the popup pixels');
  }
  return { base, x: popup.x + Math.floor(popup.w / 3), rows, popupY: popup.y };
}

// Arm the independent counter before the click. Count the first 3 s from
// the caption appearing (the product starts its burst on enable). Allow the
// guest's toolbar timer to consume that sample, then average its UTF-16 label
// over 3 s. A missing label is a failure, not ignored in the average.
const armMeasurement = (page) => page.evaluateHandle(() => {
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });
  let request, first, sampledAt, captionStart, previous, previousCaption;
  let frames = 0, raf = 0, total = 0, missing = false;
  const stop = (sample = { raf, shown: null }) => {
    clearTimeout(timer);
    cancelAnimationFrame(request);
    finish(sample);
  };
  const timer = setTimeout(stop, 15_000);
  const tick = (t) => {
    const caption = window.__app.guestFrameRate;
    if (first === undefined) {
      if (caption !== null) first = t;
    } else if (sampledAt === undefined) {
      frames++;
      if (t - first >= 3000) {
        sampledAt = t;
        raf = frames * 1000 / (t - first);
      }
    } else if (t - sampledAt >= 2000) {
      if (captionStart === undefined) captionStart = t;
      else if (!/^\d{1,4}$/.test(previousCaption ?? '')) missing = true;
      else total += Number(previousCaption) * (t - previous);
      if (t - captionStart >= 3000) {
        stop({ raf, shown: missing ? null : total / (t - captionStart) });
        return;
      }
      previous = t;
      previousCaption = caption;
    }
    request = requestAnimationFrame(tick);
  };
  request = requestAnimationFrame(tick);
  return { result, stop };
});

async function measure(guest, page) {
  const menu = await miscMenu(guest, page);
  const observer = await armMeasurement(page);
  try {
    await guest.click(menu.x, menu.rows.fps);
    return { ...(await observer.evaluate(({ result }) => result)), row: menu.rows.fps - menu.popupY };
  } finally {
    await observer.evaluate(({ stop }) => { stop(); });
    await observer.dispose();
  }
}

export default defineScenario({
  id: 'topbar/frame-rate-shows-value',
  covers: ['topbar/value/fps'],
  displays: ['4k-dpr1'],
  ownPage: true,
  async run({ guest, page }) {
    const done = async (ok, notes, results = []) => ({ ok, notes, results, engineState: (await guest.state()).state });
    if (await guest.ev('window.__app.guestFrameRate') !== null) return done(false, ['View FPS is already on']);

    const normal = await measure(guest, page);
    if (normal.shown === null) return done(false, [`View FPS caption unavailable: ${JSON.stringify(normal)}`], [normal]);

    // Choose the other Misc display mode explicitly; reselecting View FPS
    // is not a reliable way to switch to the voice count.
    const menu = await miscMenu(guest, page);
    await guest.click(menu.x, menu.rows.voices);
    if (!await waitFor(async () => (await newWindows(guest, menu.base)).pops.length === 0 &&
      await guest.ev('window.__app.guestFrameRate === null'), 5000)) {
      return done(false, [`View voice count did not replace the FPS caption (popup row y+${menu.rows.voices - menu.popupY})`], [normal]);
    }

    // Skip every other browser callback in a second observation. Both the
    // product and the independent counter see the slower page callback rate;
    // no refresh setting, guest state or measured value is injected.
    const restore = await page.evaluateHandle(() => {
      const raf = window.requestAnimationFrame;
      const cancel = window.cancelAnimationFrame;
      const pending = new Map();
      window.requestAnimationFrame = (callback) => {
        const id = raf(() => pending.set(id, raf((t) => {
          pending.delete(id);
          callback(t);
        })));
        pending.set(id, id);
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        cancel(pending.get(id) ?? id);
        pending.delete(id);
      };
      return () => {
        window.requestAnimationFrame = raf;
        window.cancelAnimationFrame = cancel;
      };
    });
    let slow;
    try {
      slow = await measure(guest, page);
    } finally {
      await restore.evaluate((fn) => fn());
      await restore.dispose();
    }
    const tracks = ({ raf, shown }) => raf > 0 && shown !== null && Math.abs(shown - raf) <= 0.1 * raf;
    const ok = tracks(normal) && tracks(slow) && slow.raf < 0.8 * normal.raf && slow.shown < normal.shown;
    return done(ok, [`View FPS (row from popup pixels): normal ${JSON.stringify(normal)}; slower ${JSON.stringify(slow)}`], [normal, slow]);
  },
});
