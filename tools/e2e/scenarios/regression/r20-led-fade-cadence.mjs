// R20 (Project Crucible Perceptual QA) led-fade-cadence:
// Clicks Channel Rack Row 0 Mute/Solo LED (mute + unmute), samples ONLY the tiny LED patch via fast clipped
// compositor screenshots (~15-30ms/sample vs 33-132 MB full-frame deskDumpBase64) over 2 seconds, and verifies
// realistic wall-clock fade completion (<= 900ms, no slow-motion DWM/timer/vclock drag).
import { evaluateLedFadeCadence, isSoftwareRenderer, meanRgbOfPng } from '../../lib/perceptual.mjs';
import { RACK, RACK_LAYOUT } from '../../lib/windows.mjs';
import { geometry, result, sleep, startDefault, table, waitRow } from './common.mjs';

const SCENARIO = {
  name: 'led-fade-cadence',
  report: 'R20',
  expect: 'Channel Rack Mute/Solo LED mute & unmute fades complete within <= 900ms (GPU) / <= 1600ms (software 2D CI) wall-clock time with zero late drift',
  expectFail: null,
};

const SAMPLE_DURATION_MS = 2000;
const SAMPLE_INTERVAL_MS = 30;
const MAX_FADE_COMPLETE_MS_GPU = 900;
const MAX_FADE_COMPLETE_MS_SW = 1600;

async function sampleLedToggle(guest, page, gx, gy, clip, maxFadeCompleteMs) {
  const samples = [];
  const beforeBuf = await page.screenshot({ clip, type: 'png' });
  samples.push({ tMs: 0, ...meanRgbOfPng(beforeBuf) });

  const t0 = performance.now();
  await guest.click(gx, gy);
  while (performance.now() - t0 <= SAMPLE_DURATION_MS) {
    try {
      const buf = await page.screenshot({ clip, type: 'png' });
      const rgb = meanRgbOfPng(buf);
      samples.push({ tMs: Math.round(performance.now() - t0), ...rgb });
    } catch {
      // Skip transient screenshot errors while compositor updates
    }
    await sleep(SAMPLE_INTERVAL_MS);
  }
  return evaluateLedFadeCadence({ samples, maxFadeCompleteMs });
}

function formatFadeNote(label, r) {
  if (r.reason) return `${label}: ok=${r.ok} reason=${r.reason} samples=${r.sampleCount}`;
  return `${label}: ok=${r.ok} samples=${r.sampleCount} delta=${r.totalDelta} completeMs=${r.fadeCompleteMs} lateDrift=${r.lateDrift}`;
}

export default {
  ...SCENARIO,
  async run({ guest, page, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const notes = [...start.notes];

    let rack = (await table(guest)).find((w) => w.cls === RACK && w.vis);
    if (!rack) {
      await guest.key('F6', 'F6', 117);
      rack = (await waitRow(guest, (w) => w.cls === RACK && w.vis, 10000)).row;
    }
    if (!rack) return result(false, (await guest.state())?.state ?? null, [...notes, 'Channel rack (TStepSeqForm) not found']);

    const g = await geometry(guest);
    const k = g.gw / g.w;
    const gx = Math.round(rack.ax + RACK_LAYOUT.ledX * rack.w);
    const gy = Math.round(rack.ay + RACK_LAYOUT.rowY0 * rack.h);
    const boxSize = Math.max(10, Math.round(14 * k));
    const ledRect = { x: gx - Math.floor(boxSize / 2), y: gy - Math.floor(boxSize / 2), w: boxSize, h: boxSize };
    const clip = {
      x: Math.max(0, Math.floor(g.x + ledRect.x / k)),
      y: Math.max(0, Math.floor(g.y + ledRect.y / k)),
      width: Math.max(4, Math.ceil(ledRect.w / k)),
      height: Math.max(4, Math.ceil(ledRect.h / k)),
    };

    const software = await isSoftwareRenderer(guest);
    const maxFadeCompleteMs = software ? MAX_FADE_COMPLETE_MS_SW : MAX_FADE_COMPLETE_MS_GPU;
    notes.push(`renderer=${software ? 'software-2d' : 'webgl2-gpu'} maxFadeCompleteMs=${maxFadeCompleteMs}`);

    const fadeOut = await sampleLedToggle(guest, page, gx, gy, clip, maxFadeCompleteMs);
    await sleep(300);
    const fadeIn = await sampleLedToggle(guest, page, gx, gy, clip, maxFadeCompleteMs);

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    const ok = end.state === 'engine-idle' && fadeOut.ok && fadeIn.ok;
    notes.push(formatFadeNote('LED fade-out', fadeOut));
    notes.push(formatFadeNote('LED fade-in', fadeIn));
    log(notes.slice(-2).join(' | '));
    return result(ok, end.state, notes, { softwareRenderer: software, maxFadeCompleteMs, ledRect, clip, fadeOut, fadeIn });
  },
};
