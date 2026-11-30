// R20 (Project Crucible Perceptual QA) led-fade-cadence:
// Clicks Channel Rack Row 0 Mute/Solo LED (mute + unmute), samples the LED pixel patch at high wall-clock cadence
// over 2 seconds, and verifies realistic wall-clock fade completion (<= 900ms, no slow-motion DWM/timer/vclock drag).
import { evaluateLedFadeCadence } from '../../lib/perceptual.mjs';
import { RACK, RACK_LAYOUT } from '../../lib/windows.mjs';
import { kOf, result, sleep, startDefault, table, waitRow } from './common.mjs';

const SCENARIO = {
  name: 'led-fade-cadence',
  report: 'R20',
  expect: 'Channel Rack Mute/Solo LED mute & unmute fades complete within <= 900ms wall-clock time (no slow-motion timer/DWM fade)',
  expectFail: null,
};

const SAMPLE_DURATION_MS = 2000;
const SAMPLE_INTERVAL_MS = 40;
const MAX_FADE_COMPLETE_MS = 900;

function makeInPageLedSampler(ledRect, durationMs, intervalMs) {
  return `(() => {
    const r = ${JSON.stringify(ledRect)};
    const t0 = performance.now();
    window.__ledSamples = [];
    window.__ledDone = (async () => {
      while (performance.now() - t0 <= ${durationMs}) {
        try {
          const d = await window.__app.deskDumpBase64(true);
          const bin = atob(d.base64);
          const stride = d.width * 4;
          const x0 = Math.max(0, Math.floor(r.x));
          const y0 = Math.max(0, Math.floor(r.y));
          const x1 = Math.min(d.width, Math.ceil(r.x + r.w));
          const y1 = Math.min(d.height, Math.ceil(r.y + r.h));
          let sr = 0, sg = 0, sb = 0, n = 0;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const i = y * stride + x * 4;
              sr += bin.charCodeAt(i);
              sg += bin.charCodeAt(i + 1);
              sb += bin.charCodeAt(i + 2);
              n++;
            }
          }
          if (n > 0) {
            window.__ledSamples.push({ tMs: Math.round(performance.now() - t0), r: sr / n, g: sg / n, b: sb / n });
          }
        } catch (_) {
          // Skip transient "ask again" ticks while compositor renders
        }
        await new Promise((res) => setTimeout(res, ${intervalMs}));
      }
      return window.__ledSamples;
    })();
    return true;
  })()`;
}

async function sampleLedToggle(guest, gx, gy, ledRect) {
  await guest.ev(makeInPageLedSampler(ledRect, SAMPLE_DURATION_MS, SAMPLE_INTERVAL_MS));
  await sleep(80);
  await guest.click(gx, gy);
  const samples = await guest.ev('window.__ledDone');
  return evaluateLedFadeCadence({ samples, maxFadeCompleteMs: MAX_FADE_COMPLETE_MS });
}

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const notes = [...start.notes];

    let rack = (await table(guest)).find((w) => w.cls === RACK && w.vis);
    if (!rack) {
      await guest.key('F6', 'F6', 117);
      rack = (await waitRow(guest, (w) => w.cls === RACK && w.vis, 10000)).row;
    }
    if (!rack) return result(false, (await guest.state())?.state ?? null, [...notes, 'Channel rack (TStepSeqForm) not found']);

    const k = await kOf(guest);
    const gx = Math.round(rack.ax + RACK_LAYOUT.ledX * rack.w);
    const gy = Math.round(rack.ay + RACK_LAYOUT.rowY0 * rack.h);
    const boxSize = Math.max(10, Math.round(14 * k));
    const ledRect = { x: gx - Math.floor(boxSize / 2), y: gy - Math.floor(boxSize / 2), w: boxSize, h: boxSize };

    const fadeOut = await sampleLedToggle(guest, gx, gy, ledRect);
    await sleep(300);
    const fadeIn = await sampleLedToggle(guest, gx, gy, ledRect);

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const ok = end.state === 'engine-idle' && fadeOut.ok && fadeIn.ok;
    notes.push(`LED fade-out: ok=${fadeOut.ok} delta=${fadeOut.totalDelta} completeMs=${fadeOut.fadeCompleteMs} lateDrift=${fadeOut.lateDrift}`);
    notes.push(`LED fade-in:  ok=${fadeIn.ok} delta=${fadeIn.totalDelta} completeMs=${fadeIn.fadeCompleteMs} lateDrift=${fadeIn.lateDrift}`);
    log(notes.slice(-2).join(' | '));
    return result(ok, end.state, notes, { ledRect, fadeOut, fadeIn });
  },
};
