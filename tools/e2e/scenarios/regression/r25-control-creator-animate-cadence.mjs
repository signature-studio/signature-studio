// R25 (Issue #1881) control-creator-animate-cadence: the Control Creator (Tools > #6, ControlCreator.exe, a sub-program thread of the engine) has its
// Animate check box on; its preview panel animates, and the panel's picture changes from frame to frame with no long stall. The changes are counted from
// fast clipped compositor screenshots of the preview panel alone (identical PNG bytes = the same picture), over 2.5 s after the click, and the longest gap
// between two changes (the start and the end of the sampling included) must stay within the bound. The engine must be engine-idle at the end.
import { createHash } from 'node:crypto';
import { menuPath } from '../../lib/common.mjs';
import { isSoftwareRenderer } from '../../lib/perceptual.mjs';
import { geometry, result, sleep, startDefault, table, tops } from './common.mjs';

const SCENARIO = {
  name: 'control-creator-animate-cadence',
  report: 'R25',
  expect: 'with Animate on, the Control Creator preview changes picture frame after frame: at least 20 changes (10 in software 2D) in 2.5 s, no gap longer than 250 ms (600 ms in software 2D)',
  expectFail: null,
};

const TOOLS_ITEM = ['Tools', '#6'];
const CONTROL_CREATOR = /control creator/i;
// the places as fractions of the Control Creator's window (its size is fixed: 1058x475 guest px at 4k-dpr1, at (-4, -2) in the window table):
// the preview panel is the TWPControl of 200x412 at (649, 56) in the table; the Animate check box is at the panel's bottom left, its box centred
// at (667, 458) in the window (measured on the picture of the window at 4k-dpr1)
const PREVIEW = { fx: 0.617, fy: 0.122, fw: 0.189, fh: 0.867 };
const ANIMATE_AT = { fx: 0.630, fy: 0.964 };
const PRE_MS = 800;
const SAMPLE_MS = 2500;
const SAMPLE_INTERVAL_MS = 15;
const MIN_CHANGES_GPU = 20;
const MIN_CHANGES_SW = 10;
const MAX_GAP_MS_GPU = 250;
const MAX_GAP_MS_SW = 600;

/** the picture's changes over ms: the times (ms from the start) at which a screenshot differs from the one before */
async function sampleChanges(page, clip, ms) {
  const t0 = performance.now();
  const changes = [];
  let prev = null;
  while (performance.now() - t0 <= ms) {
    try {
      const buf = await page.screenshot({ clip, type: 'png' });
      const h = createHash('sha1').update(buf).digest('hex');
      if (prev !== null && h !== prev) changes.push(Math.round(performance.now() - t0));
      prev = h;
    } catch {
      // a transient screenshot error while the compositor updates: the next sample decides
    }
    await sleep(SAMPLE_INTERVAL_MS);
  }
  return { changes, ms: Math.round(performance.now() - t0) };
}

/** the longest gap between two changes (the sampling's start and end count as changes) */
function longestGap({ changes, ms }) {
  const ts = [0, ...changes, ms];
  let gap = 0;
  for (let i = 1; i < ts.length; i++) gap = Math.max(gap, ts[i] - ts[i - 1]);
  return gap;
}

/** the Control Creator's top-level window (its caption or its class), within 10 s of the Tools item */
async function controlCreatorWindow(guest) {
  for (let t = 0; t < 20; t++) {
    const w = tops(await table(guest)).find((x) => CONTROL_CREATOR.test(x.cls) || CONTROL_CREATOR.test(x.text)) ?? null;
    if (w) return w;
    await sleep(500);
  }
  return null;
}

/** the preview panel's clip in CSS px: the window's place (table guest px) and its PREVIEW fractions, scaled by the guest px per CSS px */
function previewClip(g, cc) {
  const k = g.gw / g.w;
  return {
    x: Math.max(0, Math.floor(g.x + (cc.x + cc.w * PREVIEW.fx) / k)),
    y: Math.max(0, Math.floor(g.y + (cc.y + cc.h * PREVIEW.fy) / k)),
    width: Math.max(4, Math.ceil((cc.w * PREVIEW.fw) / k)),
    height: Math.max(4, Math.ceil((cc.h * PREVIEW.fh) / k)),
  };
}

export default {
  ...SCENARIO,
  async run({ guest, page, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const notes = [...start.notes];

    await menuPath(guest, TOOLS_ITEM);
    const cc = await controlCreatorWindow(guest);
    if (!cc) {
      const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
      return result(false, end.state, [...notes, 'no Control Creator window 10 s after Tools > #6']);
    }
    notes.push(`the Control Creator window: ${cc.cls} "${cc.text}" at (${cc.x}, ${cc.y}) ${cc.w}x${cc.h}`);

    const clip = previewClip(await geometry(guest), cc);
    const software = await isSoftwareRenderer(guest);
    const minChanges = software ? MIN_CHANGES_SW : MIN_CHANGES_GPU;
    const maxGapMs = software ? MAX_GAP_MS_SW : MAX_GAP_MS_GPU;
    notes.push(`renderer=${software ? 'software-2d' : 'webgl2-gpu'} minChanges=${minChanges} maxGapMs=${maxGapMs}`);

    const before = await sampleChanges(page, clip, PRE_MS);
    // the minimum is for the SAMPLE_MS window: the pre-click sample is compared at the same rate (its own length is shorter)
    const wasAnimating = before.changes.length * SAMPLE_MS >= minChanges * before.ms;
    if (!wasAnimating) {
      await guest.click(cc.x + cc.w * ANIMATE_AT.fx, cc.y + cc.h * ANIMATE_AT.fy);
      notes.push('Animate was checked on');
    } else {
      notes.push('Animate was already on: the preview changes before the click');
    }
    const after = await sampleChanges(page, clip, SAMPLE_MS);

    const gap = longestGap(after);
    const ok = after.changes.length >= minChanges && gap <= maxGapMs;
    notes.push(`after Animate: ${after.changes.length} picture changes in ${after.ms} ms, longest gap ${gap} ms`);
    log(notes[notes.length - 1]);

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    return result(ok && end.state === 'engine-idle', end.state, notes, {
      software,
      minChanges,
      maxGapMs,
      clip,
      changes: after.changes.length,
      longestGapMs: gap,
      sampledMs: after.ms,
      wasAnimating,
    });
  },
};
