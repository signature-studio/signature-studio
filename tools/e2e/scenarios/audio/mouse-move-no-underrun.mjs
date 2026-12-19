// audio/mouse-move-no-underrun: the mouse moves at 1000 Hz for 3 s while the output has sound (the transport plays), and for 3 s with the transport stopped (the mouse still moves; no input at all is audio/idle-12s): no underrun in either window (P3: no cut in the sound while the picture moves). Reads: the output's counters (lib/audio.mjs snap), with the engine's own losses (gapFrames, skippedFrames) and the mouse's rate. The display is 4k-dpr1: the output's numbers do not depend on the DPR.
import { defineScenario } from '../../lib/scenario.mjs';
import { soundOn, playStart, playStop, isPlaying, windowWithMouse, WARM_MS } from '../../lib/audio.mjs';

const MS = 3000;
const HZ = 1000;
const SOUND_MIN = 20;   // non-silent quanta in a window that counts as sound (as lib/audio.mjs)

const part = (w) => ({ underrun: w.underrun, quanta: w.quanta, nonSilent: w.nonSilent, gapFrames: w.gapFrames, skippedFrames: w.skippedFrames, mouseHzAchieved: w.mouse.hzAchieved, mouseEvents: w.mouse.events });

export default defineScenario({
  id: 'audio/mouse-move-no-underrun',
  covers: ['audio/underrun/mouse-1000hz'],
  displays: ['4k-dpr1'],
  expectFail: null,
  async run({ guest }) {
    await soundOn(guest);
    await playStart(guest, WARM_MS);
    const playing = await windowWithMouse(guest, MS, HZ);
    const running = await isPlaying(guest);
    await playStop(guest);
    const stopped = await windowWithMouse(guest, MS, HZ);
    const ok = running && playing.underrun === 0 && playing.nonSilent > SOUND_MIN && playing.mouse.hzAchieved >= HZ / 2
      && stopped.underrun === 0 && stopped.quanta > 0 && stopped.mouse.hzAchieved >= HZ / 2;
    return {
      ok,
      engineState: (await guest.state())?.state ?? null,
      notes: [
        `playing, mouse ${playing.mouse.hzAchieved} Hz for ${MS} ms, transport ${running}: underrun +${playing.underrun}, non-silent +${playing.nonSilent}`,
        `stopped, mouse ${stopped.mouse.hzAchieved} Hz for ${MS} ms: underrun +${stopped.underrun}, quanta +${stopped.quanta}`,
      ],
      results: { ms: MS, targetHz: HZ, transport: running, playing: part(playing), stopped: part(stopped) },
    };
  },
});
