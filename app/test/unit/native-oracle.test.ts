// Issue #2520: tools/e2e/native-oracle.mjs. Audio, visual and structural parity oracle against the native reference. Synthetic fixtures only; no personal project or recorded audio is read.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as oracle from '../../../tools/e2e/native-oracle.mjs';
import {
  compareAudio,
  compareVisual,
  decodePng,
  diffStructure,
  encodePng,
  encodeWav,
  judgeCapture,
  loadManifest,
  parseWav,
  runCompare,
  validateManifest,
  type Manifest,
} from '../../../tools/e2e/native-oracle.mjs';

const ORACLE = fileURLToPath(new URL('../../../tools/e2e/native-oracle.mjs', import.meta.url));
const DTS = fileURLToPath(new URL('../../../tools/e2e/native-oracle.d.mts', import.meta.url));
const MANIFEST = fileURLToPath(new URL('../../../tools/e2e/golden/native-oracle/manifest.json', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SR = 44100;

function tone(seconds = 1, channels = 2, rate = SR): Float32Array[] {
  const n = Math.round(rate * seconds);
  return Array.from({ length: channels }, (_, c) => {
    const x = new Float32Array(n);
    let seed = 7 + c;
    for (let i = 0; i < n; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      x[i] =
        0.3 * Math.sin((2 * Math.PI * (220 + 110 * c) * i) / rate) +
        0.15 * Math.sin((2 * Math.PI * 1330 * i) / rate) +
        0.03 * (seed / 2147483648 - 1);
    }
    return x;
  });
}

const delayChannels = (chs: Float32Array[], d: number): Float32Array[] =>
  chs.map((x) => {
    const y = new Float32Array(x.length);
    y.set(x.subarray(0, x.length - d), d);
    return y;
  });

const mapped = (chs: Float32Array[], fn: (v: number) => number): Float32Array[] =>
  chs.map((x) => Float32Array.from(x, fn));

const verdictOf = (r: { checks: { name: string; verdict: string }[] }, name: string): string | undefined =>
  r.checks.find((c) => c.name === name)?.verdict;

describe('native-oracle audio', () => {
  it('reads 16, 24 and 32 bit PCM and 32 bit float WAV back to the same samples', () => {
    const src = tone(0.2);
    for (const [format, tolerance] of [
      ['pcm16', 1 / 32768],
      ['pcm24', 1 / 8388608],
      ['pcm32', 1 / 2147483648],
      ['float32', 0],
    ] as const) {
      const wav = parseWav(encodeWav(SR, src, format));
      expect(wav.sampleRate).toBe(SR);
      expect(wav.channels).toBe(2);
      expect(wav.frames).toBe(src[0]?.length);
      let worst = 0;
      src.forEach((ch, c) => ch.forEach((v, i) => (worst = Math.max(worst, Math.abs(v - (wav.data[c]?.[i] ?? 0))))));
      expect(worst).toBeLessThanOrEqual(tolerance + 1e-7);
    }
  });

  it('rejects bytes that are not RIFF/WAVE', () => {
    expect(() => parseWav(Buffer.from('not a wav file at all'))).toThrow(/RIFF/);
  });

  it('passes identical audio with zero lag', () => {
    const wav = encodeWav(SR, tone(), 'float32');
    const r = compareAudio(wav, wav);
    expect(r.verdict).toBe('pass');
    expect(r.metrics).toMatchObject({ lag: { samples: 0 } });
  });

  it('compensates a 100 sample delay with the bounded cross-correlation lag', () => {
    const src = tone();
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, delayChannels(src, 100), 'float32'));
    expect(r.verdict).toBe('pass');
    expect(r.metrics).toMatchObject({ lag: { samples: 100 } });
  });

  it('fails a 15 ms delay (beyond maxLagMs 10) on the lag check instead of clamping it into range', () => {
    const src = tone();
    const late = Math.round(0.015 * SR);
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, delayChannels(src, late), 'float32'));
    expect(r.verdict).toBe('fail');
    expect(r.metrics).toMatchObject({ lag: { samples: late } });
    expect(r.checks.find((c) => c.name === 'lag')).toMatchObject({ verdict: 'fail', reason: 'beyond-max-lag' });
  });

  it('fails a 15 ms delay on a 0.15 s clip on the lag check instead of clamping it into a short search range', () => {
    const src = tone(0.15);
    const late = Math.round(0.015 * SR);
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, delayChannels(src, late), 'float32'));
    expect(r.verdict).toBe('fail');
    expect(r.metrics).toMatchObject({ lag: { samples: late } });
    expect(r.checks.find((c) => c.name === 'lag')).toMatchObject({ verdict: 'fail', reason: 'beyond-max-lag' });
  });

  it('compensates a 100 sample delay on a 0.1 s clip by shrinking the analysis window to fit the search range', () => {
    const src = tone(0.1);
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, delayChannels(src, 100), 'float32'));
    expect(r.metrics).toMatchObject({ lag: { samples: 100 } });
    expect(verdictOf(r, 'lag')).toBe('pass');
  });

  it('fails the lag check as window-too-short when the clip cannot hold the full search range', () => {
    const wav = encodeWav(SR, tone(0.1), 'float32');
    const r = compareAudio(wav, wav, { maxLagMs: 500 });
    expect(r.checks.find((c) => c.name === 'lag')).toMatchObject({ verdict: 'fail', reason: 'window-too-short' });
  });

  it('judges the 10 ms lag limit in samples at 22050 Hz (220 samples pass, 221 samples fail)', () => {
    const rate = 22050;
    const src = tone(1, 2, rate);
    const at = (d: number) =>
      compareAudio(encodeWav(rate, src, 'float32'), encodeWav(rate, delayChannels(src, d), 'float32'));
    const inside = at(220);
    expect(inside.metrics).toMatchObject({ lag: { samples: 220 } });
    expect(verdictOf(inside, 'lag')).toBe('pass');
    const outside = at(221);
    expect(outside.metrics).toMatchObject({ lag: { samples: 221 } });
    expect(verdictOf(outside, 'lag')).toBe('fail');
  });

  it('fails a -3 dB gain change on the level check', () => {
    const src = tone();
    const r = compareAudio(
      encodeWav(SR, src, 'float32'),
      encodeWav(
        SR,
        mapped(src, (v) => v * 0.7079),
        'float32',
      ),
    );
    expect(r.verdict).toBe('fail');
    expect(verdictOf(r, 'level')).toBe('fail');
  });

  it('detects a 50 ms dropout that the reference does not have', () => {
    const src = tone();
    const cut = src.map((x) => {
      const y = Float32Array.from(x);
      y.fill(0, Math.round(0.5 * SR), Math.round(0.55 * SR));
      return y;
    });
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, cut, 'float32'));
    expect(verdictOf(r, 'dropout')).toBe('fail');
    expect(r.metrics).toMatchObject({ anomalies: { reference: { dropouts: 0 }, measured: { dropouts: 1 } } });
  });

  it('detects clipping that the reference does not have', () => {
    const src = tone();
    const hot = mapped(src, (v) => Math.max(-1, Math.min(1, v * 6)));
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, hot, 'float32'));
    expect(verdictOf(r, 'clipping')).toBe('fail');
  });

  it('fails closed when the sample rates differ', () => {
    const src = tone(0.5);
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(48000, src, 'float32'));
    expect(r.verdict).toBe('fail');
    expect(r.checks[0]).toMatchObject({ name: 'format', reason: 'sample-rate-mismatch' });
  });

  it('fails spectral degradation (a low-pass) on the log spectrum distance', () => {
    const src = tone();
    const smooth = src.map((x) => {
      const y = new Float32Array(x.length);
      let acc = 0;
      for (let i = 0; i < x.length; i++) {
        acc += x[i] ?? 0;
        if (i >= 16) acc -= x[i - 16] ?? 0;
        y[i] = acc / Math.min(i + 1, 16);
      }
      return y;
    });
    const r = compareAudio(encodeWav(SR, src, 'float32'), encodeWav(SR, smooth, 'float32'));
    expect(verdictOf(r, 'spectral')).toBe('fail');
  });
});

describe('native-oracle visual', () => {
  const gradient = (w: number, h: number): Uint8Array => {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = x & 255;
        rgba[i + 1] = y & 255;
        rgba[i + 2] = (x * y) & 255;
        rgba[i + 3] = 255;
      }
    }
    return rgba;
  };

  it('round-trips RGBA through every PNG row filter', () => {
    const rgba = gradient(96, 80);
    const back = decodePng(encodePng(96, 80, rgba));
    expect(back.width).toBe(96);
    expect(Buffer.from(back.rgba).equals(Buffer.from(rgba))).toBe(true);
  });

  it('passes identical frames and fails one changed 64 pixel tile', () => {
    const rgba = gradient(256, 192);
    const ref = encodePng(256, 192, rgba);
    expect(compareVisual(ref, ref).verdict).toBe('pass');
    const changed = Uint8Array.from(rgba);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const i = ((64 + y) * 256 + 64 + x) * 4;
        changed[i] = 255 - (changed[i] ?? 0);
      }
    }
    const r = compareVisual(ref, encodePng(256, 192, changed));
    expect(r.verdict).toBe('fail');
    expect(r.metrics).toMatchObject({ tiles: 12, failedTiles: [{ col: 1, row: 1 }] });
  });

  it('fails a size mismatch before comparing tiles', () => {
    const r = compareVisual(encodePng(64, 64, gradient(64, 64)), encodePng(128, 64, gradient(128, 64)));
    expect(verdictOf(r, 'size')).toBe('fail');
  });

  it('fails a PNG whose IDAT inflates beyond the declared size instead of decoding it', () => {
    const chunk = (type: string, data: Buffer): Buffer => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write(type, 4, 'latin1');
      // decodePng は CRC を検査しないので 0 で埋める。
      return Buffer.concat([head, data, Buffer.alloc(4)]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const bomb = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(Buffer.alloc(1 << 16))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const r = compareVisual(encodePng(2, 2, gradient(2, 2)), bomb);
    expect(r.verdict).toBe('fail');
    expect(verdictOf(r, 'parse')).toBe('fail');
  });
});

describe('native-oracle structure', () => {
  const state = {
    windows: [{ title: 'Mixer', x: 100, y: 50, w: 800, h: 500, visible: true }],
    mixer: { tracks: [{ index: 1, volumeDb: -6, mute: false }] },
    plugins: [{ name: 'fruity-balance', loaded: true, error: null }],
  };

  it('passes identical state and applies the numeric tolerance and ignore list', () => {
    const moved = structuredClone(state);
    moved.windows[0].x += 1;
    const opts = { numeric: { 'windows[].x': 1 }, ignore: ['elapsedMs'] };
    expect(diffStructure(state, moved, opts).verdict).toBe('pass');
    expect(diffStructure(state, { ...moved, elapsedMs: 9 }, opts).verdict).toBe('pass');
  });

  it('reports the path of a missing plugin state field', () => {
    const changed = structuredClone(state);
    delete (changed.plugins[0] as { loaded?: boolean }).loaded;
    const r = diffStructure(state, changed);
    expect(r.verdict).toBe('fail');
    expect(r.metrics).toMatchObject({ details: [{ path: 'plugins[0].loaded', kind: 'missing' }] });
  });

  it('matches numeric and ignore entries written with a concrete index like the normalized form', () => {
    const moved = structuredClone(state);
    moved.windows[0].x += 1;
    const withClock = { ...moved, windows: [{ ...moved.windows[0], elapsedMs: 9 }] };
    const opts = { numeric: { 'windows[0].x': 1 }, ignore: ['windows[0].elapsedMs'] };
    expect(diffStructure(state, withClock, opts).verdict).toBe('pass');
  });
});

describe('native-oracle declarations', () => {
  it('keeps the .d.mts declarations in step with the runtime exports', () => {
    const declared = [...fs.readFileSync(DTS, 'utf8').matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]);
    expect([...new Set(declared)].sort()).toEqual(Object.keys(oracle).sort());
  });
});

describe('native-oracle fail-closed judgement', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as Manifest;

  it('keeps the golden manifest valid', () => {
    expect(validateManifest(manifest)).toEqual([]);
    expect(loadManifest(MANIFEST).errors).toEqual([]);
  });

  it('reports unverified (never pass) when the native reference is absent', () => {
    const capture = manifest.captures.find((c) => c.id === 'serina1-export');
    expect(capture).toBeDefined();
    const r = judgeCapture(
      capture!,
      path.join(REPO, '.tmp-absent-reference'),
      REPO,
      manifest.tolerances,
      manifest.failClosed.message,
    );
    expect(r.verdict).toBe('unverified');
    expect(r.requires).toBe('serina1.flp');
    expect(r.sections[0]).toMatchObject({ reason: 'reference-absent' });
  });

  it('reports an unreadable file as a section result instead of throwing (reference unverified, measured fail)', () => {
    const dir = fs.mkdtempSync(path.join(REPO, '.tmp-native-oracle-'));
    try {
      const capture = manifest.captures.find((c) => c.id === 'serina1-export');
      expect(capture).toBeDefined();
      const src = tone(0.5);
      fs.mkdirSync(path.join(dir, 'reference', 'serina1-export', 'export.wav'), { recursive: true });
      const badRef = judgeCapture(capture!, path.join(dir, 'reference'), REPO, manifest.tolerances);
      expect(badRef.verdict).toBe('unverified');
      expect(badRef.sections[0]).toMatchObject({ reason: 'reference-unreadable' });
      fs.mkdirSync(path.join(dir, 'reference2', 'serina1-export'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'reference2', 'serina1-export', 'export.wav'), encodeWav(SR, src, 'float32'));
      fs.mkdirSync(path.join(dir, 'measured', 'serina1-export', 'export.wav'), { recursive: true });
      const badMeas = judgeCapture(
        capture!,
        path.join(dir, 'reference2'),
        path.join(dir, 'measured'),
        manifest.tolerances,
      );
      expect(badMeas.verdict).toBe('fail');
      expect(badMeas.sections[0]).toMatchObject({ reason: 'measured-unreadable' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compares a reference and measured directory and fails on a differing export', () => {
    const dir = fs.mkdtempSync(path.join(REPO, '.tmp-native-oracle-'));
    try {
      const capture = manifest.captures.find((c) => c.id === 'serina1-export');
      const onlyExport = { ...manifest, captures: capture ? [capture] : [] };
      const src = tone(0.5);
      for (const side of ['reference', 'measured'])
        fs.mkdirSync(path.join(dir, side, 'serina1-export'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'reference', 'serina1-export', 'export.wav'), encodeWav(SR, src, 'float32'));
      fs.writeFileSync(path.join(dir, 'measured', 'serina1-export', 'export.wav'), encodeWav(SR, src, 'float32'));
      const same = runCompare({
        manifest: onlyExport,
        referenceDir: path.join(dir, 'reference'),
        measuredDir: path.join(dir, 'measured'),
      });
      expect(same.verdict).toBe('pass');
      expect(same.exitCode).toBe(0);
      fs.writeFileSync(
        path.join(dir, 'measured', 'serina1-export', 'export.wav'),
        encodeWav(
          SR,
          mapped(src, (v) => v * 0.7079),
          'float32',
        ),
      );
      const diff = runCompare({
        manifest: onlyExport,
        referenceDir: path.join(dir, 'reference'),
        measuredDir: path.join(dir, 'measured'),
      });
      expect(diff.verdict).toBe('fail');
      expect(diff.exitCode).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the self check from the command line and exits 0', () => {
    const r = spawnSync(process.execPath, [ORACLE, '--check'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout) as {
      verdict: string;
      manifest: { errors: string[] };
      selfTests: { ok: boolean }[];
    };
    expect(report.verdict).toBe('pass');
    expect(report.manifest.errors).toEqual([]);
    expect(report.selfTests.every((t) => t.ok)).toBe(true);
  });

  it('exits 3 (unverified) from the command line when the reference directory is absent', () => {
    const r = spawnSync(
      process.execPath,
      [ORACLE, '--reference', path.join(REPO, '.tmp-absent-reference'), '--measured', REPO],
      { encoding: 'utf8' },
    );
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ verdict: 'unverified', exitCode: 3 });
  });

  it('exits 2 for a usage error', () => {
    const r = spawnSync(process.execPath, [ORACLE], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});
