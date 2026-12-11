// file/import-audio (Issue #1657): File > Import (File's item #10) opens its sub-menu; each of its rows is chosen, and the box the row opens is read: the file types the engine
// asked for (its filters, the engine's own request). The row that asks for audio types gets a minimal .wav (written into .tmp-e2e-import and removed after); the box closes
// and the engine stays idle. No row asks for audio types in a build without the audio item: then no file is given, and the scenario does not pass (no mark; the failure is reported).
import fs from 'node:fs';
import path from 'node:path';
import { defineScenario } from '../../lib/scenario.mjs';
import { importCase } from '../../lib/file.mjs';

const AUDIO = /\.(wav|mp3|ogg|flac|aiff?|m4a)\b/i;

// a mono 16-bit 44.1 kHz PCM WAV of four silent samples (44-byte header + 8 bytes)
function minimalWav() {
  const b = Buffer.alloc(52);
  b.write('RIFF', 0);
  b.writeUInt32LE(44, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(44100, 24);
  b.writeUInt32LE(88200, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(8, 40);
  return b;
}

export default defineScenario({
  id: 'file/import-audio',
  covers: ['file/import/audio'],
  async run(ctx) {
    const dir = path.join(ctx.repo, '.tmp-e2e-import');
    fs.mkdirSync(dir, { recursive: true });
    const wav = path.join(dir, 'import-test.wav');
    const data = minimalWav();
    fs.writeFileSync(wav, data);
    try {
      const r = await importCase(ctx, { want: (f) => f.some(([, p]) => AUDIO.test(p)), file: wav });
      const g = r.given;
      const ok = g !== null && g.given === true && g.gone === true && r.state === 'engine-idle';
      return {
        ok,
        engineState: r.state,
        notes: [
          `File > Import: sub-menu ${r.sub.w}x${r.sub.h}, ${r.sub.rows} row(s); ${r.seen.join('; ') || 'no row was chosen'}`,
          g ? `the ${data.length}-byte .wav given ${g.given}; the box closed ${g.gone}` : 'no row asks for audio file types, so no file is given',
          `windows left open ${r.left}; state ${r.state}`,
        ],
        results: { rows: r.sub.rows, given: g ? g.given : false, gone: g ? g.gone : null },
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
});
