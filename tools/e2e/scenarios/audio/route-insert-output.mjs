import { defineScenario } from '../../lib/scenario.mjs';
import { KICK_BEATS, isPlaying, metronomeOn, playStart, playStop, rest, setMetronome, windowOf } from '../../lib/audio.mjs';
import { closeNew, newWindows, openLids, picture, waitGone, waitTable, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { sleep } from '../../lib/flow.mjs';

function visibleWindow(table, cls) {
  const w = table.top.find((w) => w.cls === cls) ?? table.children.find((c) => c.cls === cls && c.vis);
  if (!w) throw new Error(`No visible ${cls}`);
  return w;
}

function hasGreen(pic, { x, y }, rx, ry) {
  for (let py = y - ry; py <= y + ry; py++) {
    for (let px = x - rx; px <= x + rx; px++) {
      const i = py * pic.stride + 4 * px;
      const [r, g, b] = pic.bytes.subarray(i, i + 3);
      if (g > 130 && g - r > 25 && g - b > 60) return true;
    }
  }
  return false;
}

async function routeOnly(g, target, base) {
  await g.rightClick(target.x, target.y);
  const { pops } = await newWindows(g, base);
  if (pops.length !== 1) throw new Error('The routing switch did not open one context menu');
  const p = pops[0];
  // Four rows with a divider between routing and sidechaining. The second row,
  // "Route to this track only", has its centre at 32/87 of the observed popup height.
  await g.click(p.x + p.w / 2, p.y + p.h * 32 / 87);
  if (!(await waitGone(g, [p.lid], 5000))) throw new Error('The routing menu did not close after changing destination');
}

export default defineScenario({
  id: 'audio/route-insert-output',
  covers: ['audio/route/insert-output'],
  displays: ['4k-dpr1'],
  async run({ guest: g }) {
    const base = await openLids(g);
    const t = await windowTable(g);
    const mixer = visibleWindow(t, 'TFXForm');
    const m = absoluteRect(t, mixer.lid);
    const rack = absoluteRect(t, visibleWindow(t, 'TStepSeqForm').lid);
    // Local geometry measured on the 4K picture; the live window table locates the
    // docked panels. Master and Insert 2 are routing switches, not track mute buttons.
    const insert1 = { x: m.x + 132, y: m.y + 112 };
    const insert2Led = { x: m.x + 174, y: m.y + 163 };
    const masterSend = { x: m.x + 73, y: m.y + m.h - 47 };
    const insert2Send = { x: m.x + 179, y: m.y + m.h - 41 };
    const click = ({ x, y }) => g.click(x, y);
    const routes = async () => {
      await rest(g);
      const p = await picture(g);
      return { master: hasGreen(p, { x: masterSend.x, y: masterSend.y + 7 }, 12, 10), insert2: hasGreen(p, insert2Send, 12, 10) };
    };
    const metronomeWas = await metronomeOn(g);
    const stepsEnabled = [];
    let mutedInsert2 = false, rerouted = false;
    let before, after, back, routed, restored, running;
    try {
      if (await setMetronome(g, false)) throw new Error('Could not turn the metronome off');
      const p = await picture(g);
      for (const beat of KICK_BEATS) {
        const step = { x: rack.x + 224 + 16 * (beat - 1), y: rack.y + 62 };
        // Lit kick cells have a brighter upper face in both the blue and red groups.
        if (p.bytes[(step.y - 3) * p.stride + step.x * 4] >= 100) continue;
        await click(step);
        stepsEnabled.push(step);
      }
      if (hasGreen(p, insert2Led, 4, 4)) {
        await click(insert2Led);
        mutedInsert2 = true;
      }
      await click(insert1);
      if (!(await waitTable(g, async (table) => table.children.find((c) => c.cls === 'TNewCaption' && c.vis && c.text === 'Mixer - Insert 1'), 5000))) {
        throw new Error('Could not select Mixer Insert 1');
      }
      const initial = await routes();
      if (!initial.master || initial.insert2) throw new Error(`Expected Insert 1 routed to Master only, got ${JSON.stringify(initial)}`);
      if (!(await playStart(g))) throw new Error('Could not start kick playback');
      before = await windowOf(g, 1500);

      // Keep Insert 2 muted for all three samples. Only the destination changes.
      rerouted = true;
      await routeOnly(g, insert2Send, base);
      routed = await routes();
      await sleep(500);
      after = await windowOf(g, 1500);
      running = await isPlaying(g);

      await routeOnly(g, masterSend, base);
      restored = await routes();
      rerouted = !restored.master || restored.insert2;
      await sleep(500);
      back = await windowOf(g, 1500);
    } finally {
      await closeNew(g, base);
      const stopped = await playStop(g);
      if (rerouted) await routeOnly(g, masterSend, base);
      if (mutedInsert2) await click(insert2Led);
      for (const step of stepsEnabled) await click(step);
      const metronome = await setMetronome(g, metronomeWas);
      if (!stopped || metronome !== metronomeWas) throw new Error('Could not restore transport and metronome state');
    }

    return {
      ok: running && !routed.master && routed.insert2 && restored.master && !restored.insert2
        && [before, after, back].every((w) => w.quanta > 0 && w.underrun === 0)
        && before.nonSilent > 20 && after.nonSilent <= 2 && back.nonSilent > 20,
      engineState: (await g.state())?.state ?? null,
      results: { before, after, back, routed, restored, transportWhileRouted: running },
      notes: [`Master -> muted Insert 2 -> Master: quanta ${before.quanta}/${after.quanta}/${back.quanta}; non-silent ${before.nonSilent}/${after.nonSilent}/${back.nonSilent}; transport running while routed: ${running}; routing indicators: ${JSON.stringify({ routed, restored })}`],
    };
  },
});
