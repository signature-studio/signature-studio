// tools/e2e/native-oracle.mjs : ネイティブ FL Studio の参照出力と Signature Studio の出力を、目視・聴視なしで機械判定する検証オラクル(#2520)。
// 比較器は次の 3 つ: 音声(WAV・遅延補正・レベル・スペクトル・無音/ドロップアウト/クリッピング)、視覚(PNG のタイル別輝度と色差)、構造(ウィンドウ・ミキサ・プラグイン状態の JSON 差分)。
// 依存は Node.js の標準ライブラリだけ。参照の音声・画像や個人プロジェクトはリポジトリに置かず、仕様(golden/native-oracle/manifest.json)・比較器・合成フィクスチャだけを収める。
// 使い方:
//   node tools/e2e/native-oracle.mjs --check                          マニフェストと合成フィクスチャの自己検証
//   node tools/e2e/native-oracle.mjs --reference DIR --measured DIR   参照と実測を比較し、JSON レポートを標準出力へ出す
// 終了コード: 0 = pass、1 = fail、2 = 使い方の誤り、3 = unverified(参照が無い。fail-closed のため合格にしない)。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const VERDICT = Object.freeze({ pass: 'pass', fail: 'fail', unverified: 'unverified' });
export const EXIT = Object.freeze({ pass: 0, fail: 1, usage: 2, unverified: 3 });
export const MANIFEST_SCHEMA = 'native-oracle-manifest/1';
export const REPORT_SCHEMA = 'native-oracle-report/1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST = path.join(HERE, 'golden', 'native-oracle', 'manifest.json');

export const AUDIO_DEFAULTS = Object.freeze({
  windowMs: 186,
  maxLagMs: 10,
  minCorrelation: 0.99,
  maxRmsDeltaDb: 0.25,
  maxPeakDeltaDb: 0.5,
  maxDurationDeltaMs: 10,
  maxSpectralDistanceDb: 1.5,
  blockMs: 10,
  silenceFloorDb: -80,
  maxSilentExcessMs: 10,
  dropoutFloorDb: -60,
  dropoutEdgeDb: -30,
  dropoutMinMs: 20,
  maxDropoutExcess: 0,
  clipLevel: 0.9999,
  maxClipExcessRatio: 0.0001,
});

export const VISUAL_DEFAULTS = Object.freeze({
  tileSize: 64,
  tileLumaTolerance: 2,
  tileChromaTolerance: 2,
  minTilePassRatio: 0.995,
});

const FRAME_SIZE = 2048;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 1 << 26;
const FLOOR_LINEAR = 1e-6;
const ENERGY_EPS = 1e-12;

const round = (x, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);
const ratioDb = (a, b) => 20 * Math.log10(Math.max(a, FLOOR_LINEAR) / Math.max(b, FLOOR_LINEAR));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const aggregate = (verdicts) => {
  if (verdicts.length === 0) return VERDICT.unverified;
  if (verdicts.includes(VERDICT.fail)) return VERDICT.fail;
  if (verdicts.includes(VERDICT.unverified)) return VERDICT.unverified;
  return VERDICT.pass;
};
const check = (name, ok, value, limit, reason = null) => ({
  name,
  verdict: ok ? VERDICT.pass : VERDICT.fail,
  value: typeof value === 'number' ? round(value) : value,
  limit,
  reason,
});

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('bytes expected');
}

// ---- 音声: WAV(PCM 16/24/32 bit、IEEE float 32/64 bit、WAVE_FORMAT_EXTENSIBLE) ----

function resolveWavFormat(tag, bits) {
  if (tag === 1 && (bits === 16 || bits === 24 || bits === 32)) return 'pcm';
  if (tag === 3 && (bits === 32 || bits === 64)) return 'float';
  throw new Error(`unsupported wav format tag=${tag} bits=${bits}`);
}

function readWavSample(b, off, kind, bits) {
  if (kind === 'float') return bits === 32 ? b.readFloatLE(off) : b.readDoubleLE(off);
  if (bits === 16) return b.readInt16LE(off) / 32768;
  if (bits === 24) return (((b[off] | (b[off + 1] << 8) | (b[off + 2] << 16)) << 8) >> 8) / 8388608;
  return b.readInt32LE(off) / 2147483648;
}

export function parseWav(input) {
  const b = toBuffer(input);
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('RIFF/WAVE header missing');
  }
  let fmt = null;
  let data = null;
  let pos = 12;
  while (pos + 8 <= b.length) {
    const id = b.toString('latin1', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    const body = pos + 8;
    const end = Math.min(b.length, body + size);
    if (id === 'fmt ') {
      if (end - body < 16) throw new Error('fmt chunk too short');
      fmt = {
        formatTag: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bitsPerSample: b.readUInt16LE(body + 14),
      };
      if (fmt.formatTag === 0xfffe) {
        if (end - body < 40) throw new Error('WAVE_FORMAT_EXTENSIBLE fmt chunk too short');
        fmt.formatTag = b.readUInt16LE(body + 24);
      }
    } else if (id === 'data' && data === null) {
      data = b.subarray(body, end);
    }
    pos = body + size + (size & 1);
  }
  if (!fmt) throw new Error('fmt chunk missing');
  if (!data) throw new Error('data chunk missing');
  if (fmt.channels < 1 || fmt.sampleRate < 1) throw new Error('channels or sampleRate invalid');
  const kind = resolveWavFormat(fmt.formatTag, fmt.bitsPerSample);
  const bytes = fmt.bitsPerSample / 8;
  const frames = Math.floor(data.length / (bytes * fmt.channels));
  const channels = [];
  for (let c = 0; c < fmt.channels; c++) channels.push(new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < fmt.channels; c++) {
      channels[c][f] = readWavSample(data, (f * fmt.channels + c) * bytes, kind, fmt.bitsPerSample);
    }
  }
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    formatTag: fmt.formatTag,
    frames,
    data: channels,
  };
}

const WAV_WRITE_FORMATS = { pcm16: [1, 16], pcm24: [1, 24], pcm32: [1, 32], float32: [3, 32] };

// 合成フィクスチャ用。data は (-1 以上 1 以下) の Float32Array の配列(チャンネルごと)。
export function encodeWav(sampleRate, channels, format = 'float32') {
  const spec = WAV_WRITE_FORMATS[format];
  if (!spec) throw new Error(`unknown wav write format ${format}`);
  const [tag, bits] = spec;
  const nch = channels.length;
  const frames = channels[0].length;
  const bytes = bits / 8;
  const dataLen = frames * nch * bytes;
  const out = Buffer.alloc(44 + dataLen);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + dataLen, 4);
  out.write('WAVE', 8, 'latin1');
  out.write('fmt ', 12, 'latin1');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(tag, 20);
  out.writeUInt16LE(nch, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * nch * bytes, 28);
  out.writeUInt16LE(nch * bytes, 32);
  out.writeUInt16LE(bits, 34);
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(dataLen, 40);
  let off = 44;
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < nch; c++) {
      const x = Math.min(1, Math.max(-1, channels[c][f]));
      if (format === 'float32') out.writeFloatLE(x, off);
      else if (bits === 16) out.writeInt16LE(Math.round(x * 32767), off);
      else if (bits === 24) {
        const v = Math.round(x * 8388607) & 0xffffff;
        out[off] = v & 255;
        out[off + 1] = (v >> 8) & 255;
        out[off + 2] = (v >> 16) & 255;
      } else out.writeInt32LE(Math.round(x * 2147483647), off);
      off += bytes;
    }
  }
  return out;
}

// 基数 2 の複素 FFT(in-place)。re・im は同じ長さ(2 の冪)。
const fftTables = new Map();
function twiddles(n) {
  let t = fftTables.get(n);
  if (!t) {
    t = { cos: new Float64Array(n / 2), sin: new Float64Array(n / 2) };
    for (let k = 0; k < n / 2; k++) {
      t.cos[k] = Math.cos((-2 * Math.PI * k) / n);
      t.sin[k] = Math.sin((-2 * Math.PI * k) / n);
    }
    fftTables.set(n, t);
  }
  return t;
}

export function fft(re, im) {
  const n = re.length;
  if (n < 2 || (n & (n - 1)) !== 0 || im.length !== n) throw new Error('fft: length must be a power of two');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  const tw = twiddles(n);
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const stride = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = tw.cos[k * stride];
        const wi = tw.sin[k * stride];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

const meanOf = (channels) => {
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
  return out;
};

const rmsOf = (x) => {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
};

const peakOf = (x) => {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};

// 相互相関による遅延補正。探索範囲 ±maxLagSamples を解析ウィンドウの両側に収めるため、ウィンドウは必要なら縮める。
// 縮めても下限(設定ウィンドウ長と FRAME_SIZE の小さい方)に届かないときは complete=false を返し、遅延を範囲内へ切り詰めない。
// 解析区間は基準側のエネルギーが最大の位置。measured[i + lag] が reference[i] に対応する。
export function estimateLag(referenceMono, measuredMono, windowSamples, maxLagSamples) {
  const n = Math.min(referenceMono.length, measuredMono.length);
  const L = maxLagSamples;
  const W = Math.min(windowSamples, n - 2 * L);
  if (W < Math.min(windowSamples, FRAME_SIZE)) {
    return { lag: 0, correlation: 0, windowStart: 0, windowSamples: Math.max(0, W), maxLag: L, complete: false };
  }
  let start = L;
  let bestEnergy = -1;
  for (let a = L, step = Math.max(1, W >> 1); a + W + L <= n; a += step) {
    let e = 0;
    for (let i = a; i < a + W; i++) e += referenceMono[i] * referenceMono[i];
    if (e > bestEnergy) {
      bestEnergy = e;
      start = a;
    }
  }
  let eRef = 0;
  for (let i = start; i < start + W; i++) eRef += referenceMono[i] * referenceMono[i];
  if (eRef < ENERGY_EPS) {
    let eMeas = 0;
    for (let i = start; i < start + W; i++) eMeas += measuredMono[i] * measuredMono[i];
    return {
      lag: 0,
      correlation: eMeas < ENERGY_EPS ? 1 : 0,
      windowStart: start,
      windowSamples: W,
      maxLag: L,
      complete: true,
    };
  }
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let s = -L; s <= L; s++) {
    let dot = 0;
    let eMeas = 0;
    for (let i = 0; i < W; i++) {
      const m = measuredMono[start + s + i];
      dot += referenceMono[start + i] * m;
      eMeas += m * m;
    }
    const corr = eMeas > ENERGY_EPS ? dot / Math.sqrt(eRef * eMeas) : 0;
    if (corr > bestCorr + 1e-12 || (Math.abs(corr - bestCorr) <= 1e-12 && Math.abs(s) < Math.abs(bestLag))) {
      bestCorr = corr;
      bestLag = s;
    }
  }
  return { lag: bestLag, correlation: bestCorr, windowStart: start, windowSamples: W, maxLag: L, complete: true };
}

// 対数スペクトル距離(dB)。Hann ウィンドウ関数・50% のフレーム重なり。両方とも無音のフレームは数えない。
export function spectralDistance(a, b, frameSize = FRAME_SIZE, silenceFloorDb = AUDIO_DEFAULTS.silenceFloorDb) {
  const n = Math.min(a.length, b.length);
  if (n < frameSize) return { distanceDb: null, frames: 0 };
  const hann = new Float64Array(frameSize);
  for (let i = 0; i < frameSize; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize);
  const ar = new Float64Array(frameSize);
  const ai = new Float64Array(frameSize);
  const br = new Float64Array(frameSize);
  const bi = new Float64Array(frameSize);
  const bins = frameSize / 2 + 1;
  let total = 0;
  let frames = 0;
  for (let s = 0; s + frameSize <= n; s += frameSize / 2) {
    let ea = 0;
    let eb = 0;
    for (let i = 0; i < frameSize; i++) {
      const xa = a[s + i];
      const xb = b[s + i];
      ea += xa * xa;
      eb += xb * xb;
      ar[i] = xa * hann[i];
      br[i] = xb * hann[i];
      ai[i] = 0;
      bi[i] = 0;
    }
    const dbA = 20 * Math.log10(Math.max(Math.sqrt(ea / frameSize), FLOOR_LINEAR));
    const dbB = 20 * Math.log10(Math.max(Math.sqrt(eb / frameSize), FLOOR_LINEAR));
    if (dbA < silenceFloorDb && dbB < silenceFloorDb) continue;
    fft(ar, ai);
    fft(br, bi);
    let acc = 0;
    for (let k = 0; k < bins; k++) {
      const da = 10 * Math.log10(ar[k] * ar[k] + ai[k] * ai[k] + 1e-10);
      const db = 10 * Math.log10(br[k] * br[k] + bi[k] * bi[k] + 1e-10);
      acc += (da - db) * (da - db);
    }
    total += Math.sqrt(acc / bins);
    frames++;
  }
  return { distanceDb: frames > 0 ? total / frames : 0, frames };
}

// 無音・ドロップアウト・クリッピングの計数。ドロップアウトは、前後が音のあるブロックに挟まれた、閾値未満の連続区間。
export function audioAnomalies(channels, sampleRate, tol = AUDIO_DEFAULTS) {
  const n = channels[0].length;
  const block = Math.max(1, Math.round((sampleRate * tol.blockMs) / 1000));
  const blockMs = (block * 1000) / sampleRate;
  const nb = Math.floor(n / block);
  const levelDb = new Float64Array(nb);
  for (let k = 0; k < nb; k++) {
    let sq = 0;
    for (const ch of channels) for (let i = k * block; i < (k + 1) * block; i++) sq += ch[i] * ch[i];
    levelDb[k] = 20 * Math.log10(Math.max(Math.sqrt(sq / (block * channels.length)), FLOOR_LINEAR));
  }
  let clipped = 0;
  for (const ch of channels) for (let i = 0; i < n; i++) if (Math.abs(ch[i]) >= tol.clipLevel) clipped++;
  const runsWhere = (pred) => {
    const out = [];
    let s = -1;
    for (let i = 0; i <= nb; i++) {
      const hit = i < nb && pred(i);
      if (hit && s < 0) s = i;
      else if (!hit && s >= 0) {
        out.push([s, i]);
        s = -1;
      }
    }
    return out;
  };
  const silent = runsWhere((i) => levelDb[i] < tol.silenceFloorDb);
  const longest = silent.reduce((m, [s, e]) => Math.max(m, e - s), 0);
  let dropouts = 0;
  for (const [s, e] of runsWhere((i) => levelDb[i] < tol.dropoutFloorDb)) {
    const flanked = s > 0 && e < nb && levelDb[s - 1] >= tol.dropoutEdgeDb && levelDb[e] >= tol.dropoutEdgeDb;
    if (flanked && (e - s) * blockMs >= tol.dropoutMinMs) dropouts++;
  }
  return {
    blocks: nb,
    blockMs: round(blockMs, 3),
    silentRunMs: round(longest * blockMs, 3),
    dropouts,
    clipRatio: round(clipped / (n * channels.length), 6),
  };
}

// 音声の比較。順に: 形式(サンプルレート・チャンネル数)、長さ、遅延、相関、レベル(RMS・ピーク)、スペクトル、無音・ドロップアウト・クリッピングの超過。
export function compareAudio(referenceInput, measuredInput, tolerance = {}) {
  const tol = { ...AUDIO_DEFAULTS, ...tolerance };
  let ref;
  let meas;
  try {
    ref = parseWav(referenceInput);
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `reference: ${e.message}`)],
      metrics: null,
    };
  }
  try {
    meas = parseWav(measuredInput);
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `measured: ${e.message}`)],
      metrics: null,
    };
  }
  const format = {
    sampleRate: [ref.sampleRate, meas.sampleRate],
    channels: [ref.channels, meas.channels],
  };
  if (ref.sampleRate !== meas.sampleRate || ref.channels !== meas.channels) {
    const reason = ref.sampleRate !== meas.sampleRate ? 'sample-rate-mismatch' : 'channel-count-mismatch';
    return {
      verdict: VERDICT.fail,
      checks: [check('format', false, null, format, reason)],
      metrics: { format },
    };
  }
  const sr = ref.sampleRate;
  const toSamples = (ms) => Math.round((ms * sr) / 1000);
  const refMono = meanOf(ref.data);
  const measMono = meanOf(meas.data);
  const minLen = Math.min(refMono.length, measMono.length);
  if (minLen < FRAME_SIZE * 2) {
    return {
      verdict: VERDICT.fail,
      checks: [check('length', false, minLen, FRAME_SIZE * 2, 'too-short')],
      metrics: null,
    };
  }
  // 許容遅延は丸めずサンプル数で持つ(22050 Hz では 220.5)。探索範囲は許容の 2 倍にし、許容外の遅延を範囲内へ丸めない。
  const maxLagSamples = (tol.maxLagMs * sr) / 1000;
  const lag = estimateLag(refMono, measMono, toSamples(tol.windowMs), Math.ceil(2 * maxLagSamples));
  const lagMs = (lag.lag * 1000) / sr;
  const lagReason = !lag.complete ? 'window-too-short' : Math.abs(lag.lag) > maxLagSamples ? 'beyond-max-lag' : null;
  const lagOk = lagReason === null;
  const i0 = Math.max(0, -lag.lag);
  const i1 = Math.min(ref.frames, meas.frames - lag.lag);
  const alignedRef = ref.data.map((c) => c.subarray(i0, i1));
  const alignedMeas = meas.data.map((c) => c.subarray(i0 + lag.lag, i1 + lag.lag));
  const rmsDeltas = alignedRef.map((c, k) => ratioDb(rmsOf(alignedMeas[k]), rmsOf(c)));
  const peakDeltaDb = ratioDb(Math.max(...alignedMeas.map(peakOf)), Math.max(...alignedRef.map(peakOf)));
  const spectral = spectralDistance(meanOf(alignedRef), meanOf(alignedMeas), FRAME_SIZE, tol.silenceFloorDb);
  const anomRef = audioAnomalies(ref.data, sr, tol);
  const anomMeas = audioAnomalies(meas.data, sr, tol);
  const durationDeltaMs = (Math.abs(ref.frames - meas.frames) * 1000) / sr;
  const maxRmsDelta = Math.max(...rmsDeltas.map((d) => Math.abs(d)));
  const silentExcess = Math.max(0, anomMeas.silentRunMs - anomRef.silentRunMs);
  const dropoutExcess = anomMeas.dropouts - anomRef.dropouts;
  const clipExcess = anomMeas.clipRatio - anomRef.clipRatio;
  const checks = [
    check('duration', durationDeltaMs <= tol.maxDurationDeltaMs, durationDeltaMs, tol.maxDurationDeltaMs),
    check('lag', lagOk, lagMs, tol.maxLagMs, lagReason),
    check('correlation', lag.correlation >= tol.minCorrelation, lag.correlation, tol.minCorrelation),
    check('level', maxRmsDelta <= tol.maxRmsDeltaDb, maxRmsDelta, tol.maxRmsDeltaDb),
    check('peak', Math.abs(peakDeltaDb) <= tol.maxPeakDeltaDb, peakDeltaDb, tol.maxPeakDeltaDb),
    check(
      'spectral',
      spectral.distanceDb !== null && spectral.distanceDb <= tol.maxSpectralDistanceDb,
      spectral.distanceDb ?? 0,
      tol.maxSpectralDistanceDb,
      spectral.distanceDb === null ? 'too-short' : null,
    ),
    check('silence', silentExcess <= tol.maxSilentExcessMs, silentExcess, tol.maxSilentExcessMs),
    check('dropout', dropoutExcess <= tol.maxDropoutExcess, dropoutExcess, tol.maxDropoutExcess),
    check('clipping', clipExcess <= tol.maxClipExcessRatio, clipExcess, tol.maxClipExcessRatio),
  ];
  return {
    verdict: aggregate(checks.map((c) => c.verdict)),
    checks,
    metrics: {
      format,
      frames: { reference: ref.frames, measured: meas.frames },
      lag: { samples: lag.lag, ms: round(lagMs, 3), correlation: round(lag.correlation), windowStart: lag.windowStart },
      rmsDeltaDb: rmsDeltas.map((d) => round(d, 3)),
      peakDeltaDb: round(peakDeltaDb, 3),
      spectralDistanceDb: round(spectral.distanceDb, 3),
      spectralFrames: spectral.frames,
      anomalies: { reference: anomRef, measured: anomMeas },
    },
  };
}

// ---- 視覚: PNG(8 bit / 16 bit の 0・2・3・4・6 型、非インタレース) ----

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(input) {
  const b = toBuffer(input);
  if (b.length < 33 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('PNG signature missing');
  let header = null;
  let palette = null;
  const idat = [];
  for (let pos = 8; pos + 12 <= b.length;) {
    const len = b.readUInt32BE(pos);
    if (pos + 12 + len > b.length) throw new Error('PNG chunk truncated');
    const type = b.toString('latin1', pos + 4, pos + 8);
    const data = b.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        ctype: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!header) throw new Error('PNG IHDR missing');
  const { width, height, depth, ctype, interlace } = header;
  const channels = PNG_CHANNELS[ctype];
  if (channels === undefined) throw new Error(`unsupported PNG color type ${ctype}`);
  if (!(depth === 8 || (depth === 16 && ctype !== 3))) throw new Error(`unsupported PNG bit depth ${depth}`);
  if (interlace !== 0) throw new Error('interlaced PNG is not supported');
  if (ctype === 3 && (!palette || depth !== 8)) throw new Error('PNG palette missing or unsupported');
  if (width < 1 || height < 1 || width * height > MAX_PIXELS)
    throw new Error(`PNG size out of range ${width}x${height}`);
  const bpp = channels * (depth / 8);
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) });
  if (raw.length !== height * (stride + 1)) throw new Error(`PNG inflated size ${raw.length} is unexpected`);
  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? recon[dst + x - bpp] : 0;
      const up = y > 0 ? recon[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dst - stride + x - bpp] : 0;
      let pred;
      if (ft === 0) pred = 0;
      else if (ft === 1) pred = a;
      else if (ft === 2) pred = up;
      else if (ft === 3) pred = (a + up) >> 1;
      else if (ft === 4) pred = paeth(a, up, c);
      else throw new Error(`bad PNG filter ${ft}`);
      recon[dst + x] = (raw[src + x] + pred) & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const step = depth / 8;
  for (let i = 0; i < width * height; i++) {
    const p = i * channels * step;
    const s = (k) => recon[p + k * step];
    const o = i * 4;
    if (ctype === 3) {
      const idx = recon[i];
      rgba[o] = palette[idx * 3];
      rgba[o + 1] = palette[idx * 3 + 1];
      rgba[o + 2] = palette[idx * 3 + 2];
      rgba[o + 3] = 255;
    } else if (ctype === 0 || ctype === 4) {
      rgba[o] = rgba[o + 1] = rgba[o + 2] = s(0);
      rgba[o + 3] = ctype === 4 ? s(1) : 255;
    } else {
      rgba[o] = s(0);
      rgba[o + 1] = s(1);
      rgba[o + 2] = s(2);
      rgba[o + 3] = ctype === 6 ? s(3) : 255;
    }
  }
  return { width, height, rgba };
}

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const body = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head.subarray(0, 4), body, crc]);
}

// 合成フィクスチャ用。8 bit RGBA を書き、行ごとに別のフィルタ(0〜4)を使うので、復号のフィルタ経路も通る。
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const ft = y % 5;
    raw[y * (stride + 1)] = ft;
    for (let x = 0; x < stride; x++) {
      const cur = rgba[y * stride + x];
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let pred = 0;
      if (ft === 1) pred = a;
      else if (ft === 2) pred = up;
      else if (ft === 3) pred = (a + up) >> 1;
      else if (ft === 4) pred = paeth(a, up, c);
      raw[y * (stride + 1) + 1 + x] = (cur - pred) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// タイルごとの平均の輝度(Y)と色差(Cb・Cr)。端のタイルは端の大きさで平均する。
export function tileStats(img, tileSize) {
  const { width: w, height: h, rgba } = img;
  const cols = Math.ceil(w / tileSize);
  const rows = Math.ceil(h / tileSize);
  const tiles = [];
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      let sy = 0;
      let scb = 0;
      let scr = 0;
      let n = 0;
      const x1 = Math.min(w, (tx + 1) * tileSize);
      const y1 = Math.min(h, (ty + 1) * tileSize);
      for (let y = ty * tileSize; y < y1; y++) {
        for (let x = tx * tileSize; x < x1; x++) {
          const i = (y * w + x) * 4;
          const r = rgba[i];
          const g = rgba[i + 1];
          const bl = rgba[i + 2];
          sy += 0.299 * r + 0.587 * g + 0.114 * bl;
          scb += 128 - 0.168736 * r - 0.331264 * g + 0.5 * bl;
          scr += 128 + 0.5 * r - 0.418688 * g - 0.081312 * bl;
          n++;
        }
      }
      tiles.push({ col: tx, row: ty, y: sy / n, cb: scb / n, cr: scr / n });
    }
  }
  return { cols, rows, tiles };
}

export function compareVisual(referenceInput, measuredInput, tolerance = {}) {
  const tol = { ...VISUAL_DEFAULTS, ...tolerance };
  let ref;
  let meas;
  try {
    ref = decodePng(referenceInput);
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `reference: ${e.message}`)],
      metrics: null,
    };
  }
  try {
    meas = decodePng(measuredInput);
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `measured: ${e.message}`)],
      metrics: null,
    };
  }
  if (ref.width !== meas.width || ref.height !== meas.height) {
    const size = { reference: [ref.width, ref.height], measured: [meas.width, meas.height] };
    return { verdict: VERDICT.fail, checks: [check('size', false, null, size, 'size-mismatch')], metrics: { size } };
  }
  const a = tileStats(ref, tol.tileSize);
  const b = tileStats(meas, tol.tileSize);
  const failedTiles = [];
  let passed = 0;
  let sumDy = 0;
  a.tiles.forEach((ta, i) => {
    const tb = b.tiles[i];
    const dy = Math.abs(ta.y - tb.y);
    const dc = Math.max(Math.abs(ta.cb - tb.cb), Math.abs(ta.cr - tb.cr));
    sumDy += dy;
    if (dy <= tol.tileLumaTolerance && dc <= tol.tileChromaTolerance) passed++;
    else failedTiles.push({ col: ta.col, row: ta.row, dY: round(dy, 2), dC: round(dc, 2) });
  });
  const similarity = passed / a.tiles.length;
  const checks = [check('tile-similarity', similarity >= tol.minTilePassRatio, similarity, tol.minTilePassRatio)];
  return {
    verdict: aggregate(checks.map((c) => c.verdict)),
    checks,
    metrics: {
      width: ref.width,
      height: ref.height,
      tileSize: tol.tileSize,
      tiles: a.tiles.length,
      similarity: round(similarity),
      meanAbsDiffY: round(sumDy / a.tiles.length, 3),
      failedTiles: failedTiles.slice(0, 40),
    },
  };
}

// ---- 構造: ウィンドウ配置・ミキサ状態・プラグイン読込状態の JSON 差分 ----
// numeric: 正規化したパス(配列の添字は [] にする。例 windows[].x)ごとの許容差。ignore: パス末尾の名前(例 elapsedMs)か完全一致のパス。
// numeric と ignore のどちらも添字を [] に正規化して照合するので、windows[0].x と書いても windows[].x と同じに扱う。

const shortJson = (v) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
};

const normalizePath = (p) => p.replace(/\[\d+\]/g, '[]');

export function diffStructure(reference, measured, options = {}) {
  const numeric = Object.fromEntries(Object.entries(options.numeric ?? {}).map(([k, v]) => [normalizePath(k), v]));
  const ignore = (options.ignore ?? []).map(normalizePath);
  const isIgnored = (key) => ignore.some((e) => key === e || key.endsWith(`.${e}`));
  const differences = [];
  const push = (kind, p, a, b) => differences.push({ path: p, kind, reference: shortJson(a), measured: shortJson(b) });
  const walk = (a, b, p) => {
    const key = normalizePath(p);
    if (isIgnored(key)) return;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b)) return push('type', p, a, b);
      if (a.length !== b.length) push('length', p, a.length, b.length);
      for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${p}[${i}]`);
      return;
    }
    if (isObject(a) && isObject(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
      for (const k of keys) {
        const child = p ? `${p}.${k}` : k;
        if (isIgnored(normalizePath(child))) continue;
        if (!Object.hasOwn(b, k)) push('missing', child, a[k], undefined);
        else if (!Object.hasOwn(a, k)) push('extra', child, undefined, b[k]);
        else walk(a[k], b[k], child);
      }
      return;
    }
    if (typeof a === 'number' && typeof b === 'number') {
      const tol = numeric[key] ?? 0;
      if (Math.abs(a - b) > tol) push('value', p, a, b);
      return;
    }
    if (a !== b) push('value', p, a, b);
  };
  walk(reference, measured, '');
  const verdict = differences.length === 0 ? VERDICT.pass : VERDICT.fail;
  return {
    verdict,
    checks: [
      check('structure', verdict === VERDICT.pass, differences.length, 0, verdict === VERDICT.pass ? null : 'differs'),
    ],
    metrics: { differences: differences.length, details: differences.slice(0, 100) },
  };
}

// ---- マニフェストと判定 ----

const SECTION_KINDS = Object.freeze({ audio: 'wav', visual: 'png', structure: 'json' });
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const FILE_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function validateManifest(m) {
  const errors = [];
  const err = (msg) => errors.push(msg);
  if (!isObject(m)) return ['manifest: object expected'];
  if (m.schema !== MANIFEST_SCHEMA) err(`schema must be ${MANIFEST_SCHEMA}`);
  if (!isObject(m.failClosed) || m.failClosed.unverifiedExitCode !== EXIT.unverified) {
    err(`failClosed.unverifiedExitCode must be ${EXIT.unverified}`);
  } else if (typeof m.failClosed.message !== 'string' || m.failClosed.message.length === 0) {
    err('failClosed.message is required');
  }
  const SIGNED_DB_KEYS = new Set(['silenceFloorDb', 'dropoutFloorDb', 'dropoutEdgeDb']);
  const numericSet = (obj, defaults, label) => {
    if (!isObject(obj)) return err(`${label} must be an object`);
    for (const k of Object.keys(defaults)) {
      if (!Object.hasOwn(obj, k)) err(`${label}.${k} is required`);
      else if (!Number.isFinite(obj[k]) || (obj[k] < 0 && !SIGNED_DB_KEYS.has(k))) {
        err(`${label}.${k} must be a finite number >= 0`);
      }
    }
    for (const k of Object.keys(obj)) if (!Object.hasOwn(defaults, k)) err(`${label}.${k} is unknown`);
  };
  if (!isObject(m.tolerances)) err('tolerances is required');
  else {
    numericSet(m.tolerances.audio, AUDIO_DEFAULTS, 'tolerances.audio');
    numericSet(m.tolerances.visual, VISUAL_DEFAULTS, 'tolerances.visual');
  }
  if (!Array.isArray(m.captures) || m.captures.length === 0) {
    err('captures must be a non-empty array');
    return errors;
  }
  const seen = new Set();
  m.captures.forEach((c, i) => {
    const where = `captures[${i}]`;
    if (!isObject(c)) return err(`${where} must be an object`);
    if (typeof c.id !== 'string' || !ID_RE.test(c.id)) err(`${where}.id is invalid`);
    else if (seen.has(c.id)) err(`${where}.id is duplicated: ${c.id}`);
    else seen.add(c.id);
    if (typeof c.operation !== 'string' || c.operation.length === 0) err(`${where}.operation is required`);
    if (c.requires !== undefined && (!isObject(c.requires) || typeof c.requires.project !== 'string')) {
      err(`${where}.requires.project must be a string`);
    }
    const kinds = Object.keys(SECTION_KINDS).filter((k) => c[k] !== undefined);
    if (kinds.length === 0) err(`${where} needs at least one of audio, visual, structure`);
    for (const kind of kinds) {
      const s = c[kind];
      const sw = `${where}.${kind}`;
      if (!isObject(s) || typeof s.file !== 'string' || !FILE_RE.test(s.file)) {
        err(`${sw}.file is invalid`);
        continue;
      }
      if (!s.file.endsWith(`.${SECTION_KINDS[kind]}`)) err(`${sw}.file must end with .${SECTION_KINDS[kind]}`);
      if (kind === 'structure') {
        for (const [k, v] of Object.entries(s.numeric ?? {})) {
          if (!Number.isFinite(v) || v < 0) err(`${sw}.numeric.${k} must be a finite number >= 0`);
        }
        if (s.ignore !== undefined && (!Array.isArray(s.ignore) || s.ignore.some((e) => typeof e !== 'string'))) {
          err(`${sw}.ignore must be an array of strings`);
        }
      } else if (s.tolerance !== undefined) {
        const defaults = kind === 'audio' ? AUDIO_DEFAULTS : VISUAL_DEFAULTS;
        for (const [k, v] of Object.entries(s.tolerance)) {
          if (!Object.hasOwn(defaults, k)) err(`${sw}.tolerance.${k} is unknown`);
          else if (!Number.isFinite(v) || v < 0) err(`${sw}.tolerance.${k} must be a finite number >= 0`);
        }
      }
    }
  });
  return errors;
}

export function loadManifest(file) {
  let manifest = null;
  const errors = [];
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    errors.push(`manifest: ${e.message}`);
  }
  if (manifest) errors.push(...validateManifest(manifest));
  return { manifest, errors };
}

// 不在(ENOENT・ENOTDIR)と、あるが読めない(ディレクトリ等)を分けて返す。読み取り失敗で報告全体を中断しない。
const readCapture = (file) => {
  try {
    return { buffer: fs.readFileSync(file) };
  } catch (e) {
    return ['ENOENT', 'ENOTDIR'].includes(e.code) ? { absent: true } : { error: e.code ?? e.message };
  }
};

function compareSection(kind, refBuf, measBuf, spec, tolerances) {
  if (kind === 'audio') return compareAudio(refBuf, measBuf, { ...tolerances.audio, ...spec.tolerance });
  if (kind === 'visual') return compareVisual(refBuf, measBuf, { ...tolerances.visual, ...spec.tolerance });
  let ref;
  let meas;
  try {
    ref = JSON.parse(refBuf.toString('utf8'));
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `reference: ${e.message}`)],
      metrics: null,
    };
  }
  try {
    meas = JSON.parse(measBuf.toString('utf8'));
  } catch (e) {
    return {
      verdict: VERDICT.fail,
      checks: [check('parse', false, null, null, `measured: ${e.message}`)],
      metrics: null,
    };
  }
  return diffStructure(ref, meas, { numeric: spec.numeric, ignore: spec.ignore });
}

// 1 キャプチャの判定。参照が無い節は unverified(合格にしない)。実測が無い節は fail。
export function judgeCapture(capture, referenceDir, measuredDir, tolerances, failClosedMessage = '') {
  const sections = [];
  for (const kind of Object.keys(SECTION_KINDS)) {
    const spec = capture[kind];
    if (spec === undefined) continue;
    const base = { kind, file: spec.file };
    const ref = readCapture(path.join(referenceDir, capture.id, spec.file));
    if (ref.absent) {
      sections.push({
        ...base,
        verdict: VERDICT.unverified,
        reason: 'reference-absent',
        note: capture.requires ? `${failClosedMessage} requires: ${capture.requires.project}` : failClosedMessage,
      });
      continue;
    }
    if (ref.error) {
      sections.push({ ...base, verdict: VERDICT.unverified, reason: 'reference-unreadable', note: ref.error });
      continue;
    }
    const meas = readCapture(path.join(measuredDir, capture.id, spec.file));
    if (meas.absent) {
      sections.push({ ...base, verdict: VERDICT.fail, reason: 'measured-absent' });
      continue;
    }
    if (meas.error) {
      sections.push({ ...base, verdict: VERDICT.fail, reason: 'measured-unreadable', note: meas.error });
      continue;
    }
    sections.push({ ...base, ...compareSection(kind, ref.buffer, meas.buffer, spec, tolerances) });
  }
  return {
    id: capture.id,
    operation: capture.operation,
    requires: capture.requires?.project ?? null,
    verdict: aggregate(sections.map((s) => s.verdict)),
    sections,
  };
}

export function runCompare({ manifest, referenceDir, measuredDir }) {
  const message = manifest.failClosed.message;
  const captures = manifest.captures.map((c) =>
    judgeCapture(c, referenceDir, measuredDir, manifest.tolerances, message),
  );
  const verdict = aggregate(captures.map((c) => c.verdict));
  return {
    schema: REPORT_SCHEMA,
    mode: 'compare',
    verdict,
    exitCode: EXIT[verdict],
    reference: referenceDir,
    measured: measuredDir,
    summary: {
      pass: captures.filter((c) => c.verdict === VERDICT.pass).length,
      fail: captures.filter((c) => c.verdict === VERDICT.fail).length,
      unverified: captures.filter((c) => c.verdict === VERDICT.unverified).length,
    },
    captures,
  };
}

// ---- 合成フィクスチャの自己検証(--check) ----

function synthAudio(sampleRate, seconds) {
  const n = Math.round(sampleRate * seconds);
  let seed = 0x2520;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
  return [0, 1].map((c) => {
    const x = new Float32Array(n);
    const f0 = 220 * (1 + 0.5 * c);
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      x[i] = 0.3 * Math.sin(2 * Math.PI * f0 * t) + 0.15 * Math.sin(2 * Math.PI * 1330 * t) + 0.03 * noise();
    }
    return x;
  });
}

const mapChannels = (chs, fn) => chs.map((x) => Float32Array.from(x, (v, i) => fn(v, i, x)));
const delayChannels = (chs, d) =>
  chs.map((x) => {
    const y = new Float32Array(x.length);
    y.set(x.subarray(0, x.length - d), d);
    return y;
  });
const lowpassChannels = (chs, taps) =>
  chs.map((x) => {
    const y = new Float32Array(x.length);
    let acc = 0;
    for (let i = 0; i < x.length; i++) {
      acc += x[i];
      if (i >= taps) acc -= x[i - taps];
      y[i] = acc / Math.min(i + 1, taps);
    }
    return y;
  });
const zeroRange = (chs, from, len) =>
  chs.map((x) => {
    const y = Float32Array.from(x);
    y.fill(0, from, from + len);
    return y;
  });

function synthImage(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = x & 255;
      rgba[i + 1] = y & 255;
      rgba[i + 2] = (x ^ y) & 255;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

const WINDOW_FIXTURE = {
  windows: [
    { title: 'Channel rack', x: 120, y: 80, w: 640, h: 360, visible: true },
    { title: 'Mixer', x: 800, y: 80, w: 900, h: 520, visible: true },
  ],
  mixer: { tracks: [{ index: 1, volumeDb: -6.0, pan: 0, mute: false }] },
  plugins: [{ name: 'fruity-balance', loaded: true, error: null }],
};

const STRUCT_OPTIONS = { numeric: { 'windows[].x': 1, 'windows[].y': 1 }, ignore: ['elapsedMs'] };

function selfTestCases() {
  const sr = 44100;
  const base = synthAudio(sr, 1);
  const baseWav = encodeWav(sr, base, 'float32');
  const img = synthImage(256, 192);
  const pngBase = encodePng(256, 192, img);
  const tileChanged = Uint8Array.from(img);
  for (let y = 64; y < 128; y++) {
    for (let x = 64; x < 128; x++) {
      const i = (y * 256 + x) * 4;
      tileChanged[i] = 255 - tileChanged[i];
      tileChanged[i + 1] = 255 - tileChanged[i + 1];
    }
  }
  const noisy = Uint8Array.from(img, (v, i) => (i % 4 === 3 ? v : Math.min(255, Math.max(0, v + ((i * 7) % 3) - 1))));
  const audio = (ref, meas, tol) => compareAudio(ref, meas, tol);
  return [
    {
      name: 'audio-identical',
      expect: 'pass',
      run: () => audio(baseWav, baseWav),
    },
    {
      name: 'audio-delay-100-samples-compensated',
      expect: 'pass',
      run: () => audio(baseWav, encodeWav(sr, delayChannels(base, 100), 'float32')),
    },
    {
      name: 'audio-delay-15ms-beyond-max-lag',
      expect: 'fail',
      failing: ['lag'],
      run: () => audio(baseWav, encodeWav(sr, delayChannels(base, Math.round(0.015 * sr)), 'float32')),
    },
    {
      name: 'audio-gain-minus-3db',
      expect: 'fail',
      failing: ['level'],
      run: () =>
        audio(
          baseWav,
          encodeWav(
            sr,
            mapChannels(base, (v) => v * 0.7079),
            'float32',
          ),
        ),
    },
    {
      name: 'audio-spectral-degradation',
      expect: 'fail',
      failing: ['spectral'],
      run: () => audio(baseWav, encodeWav(sr, lowpassChannels(base, 16), 'float32')),
    },
    {
      name: 'audio-dropout-50ms',
      expect: 'fail',
      failing: ['dropout'],
      run: () => audio(baseWav, encodeWav(sr, zeroRange(base, 0.5 * sr, Math.round(0.05 * sr)), 'float32')),
    },
    {
      name: 'audio-clipping',
      expect: 'fail',
      failing: ['clipping'],
      run: () =>
        audio(
          baseWav,
          encodeWav(
            sr,
            mapChannels(base, (v) => Math.max(-1, Math.min(1, v * 6))),
            'float32',
          ),
        ),
    },
    {
      name: 'audio-sample-rate-mismatch',
      expect: 'fail',
      failing: ['format'],
      run: () => audio(baseWav, encodeWav(48000, base, 'float32')),
    },
    {
      name: 'audio-pcm16-readback',
      expect: 'pass',
      run: () => audio(baseWav, encodeWav(sr, base, 'pcm16')),
    },
    {
      name: 'audio-pcm24-readback',
      expect: 'pass',
      run: () => audio(baseWav, encodeWav(sr, base, 'pcm24')),
    },
    {
      name: 'audio-pcm32-readback',
      expect: 'pass',
      run: () => audio(baseWav, encodeWav(sr, base, 'pcm32')),
    },
    {
      name: 'png-filters-roundtrip',
      expect: 'pass',
      run: () => {
        const back = decodePng(pngBase);
        const same = back.width === 256 && back.height === 192 && Buffer.from(back.rgba).equals(Buffer.from(img));
        return {
          verdict: same ? VERDICT.pass : VERDICT.fail,
          checks: [check('roundtrip', same, null, null)],
          metrics: null,
        };
      },
    },
    {
      name: 'png-identical',
      expect: 'pass',
      run: () => compareVisual(pngBase, pngBase),
    },
    {
      name: 'png-noise-within-tolerance',
      expect: 'pass',
      run: () => compareVisual(pngBase, encodePng(256, 192, noisy)),
    },
    {
      name: 'png-one-tile-changed',
      expect: 'fail',
      failing: ['tile-similarity'],
      run: () => compareVisual(pngBase, encodePng(256, 192, tileChanged)),
    },
    {
      name: 'png-size-mismatch',
      expect: 'fail',
      failing: ['size'],
      run: () => compareVisual(pngBase, encodePng(128, 192, synthImage(128, 192))),
    },
    {
      name: 'structure-identical',
      expect: 'pass',
      run: () => diffStructure(WINDOW_FIXTURE, structuredClone(WINDOW_FIXTURE), STRUCT_OPTIONS),
    },
    {
      name: 'structure-within-numeric-tolerance',
      expect: 'pass',
      run: () => {
        const moved = structuredClone(WINDOW_FIXTURE);
        moved.windows[0].x += 1;
        moved.windows[1].elapsedMs = 12345;
        return diffStructure(WINDOW_FIXTURE, moved, STRUCT_OPTIONS);
      },
    },
    {
      name: 'structure-beyond-tolerance-and-missing-key',
      expect: 'fail',
      failing: ['structure'],
      run: () => {
        const changed = structuredClone(WINDOW_FIXTURE);
        changed.windows[1].x += 3;
        delete changed.plugins[0].loaded;
        return diffStructure(WINDOW_FIXTURE, changed, STRUCT_OPTIONS);
      },
    },
    {
      name: 'reference-absent-is-unverified',
      expect: 'unverified',
      run: () =>
        judgeCapture(
          { id: 'selftest', operation: 'self-test', audio: { file: 'selftest.wav' } },
          path.join(HERE, '.native-oracle-absent-reference'),
          path.join(HERE, '.native-oracle-absent-measured'),
          { audio: AUDIO_DEFAULTS, visual: VISUAL_DEFAULTS },
          'reference absent (fail-closed)',
        ),
    },
  ];
}

function runSelfTest(t) {
  let result;
  try {
    result = t.run();
  } catch (e) {
    return { name: t.name, expect: t.expect, verdict: 'error', ok: false, error: e.message };
  }
  const verdict = result.verdict;
  const checks = result.checks ?? (result.sections ?? []).map((s) => ({ name: s.kind, verdict: s.verdict }));
  const failingOk = (t.failing ?? []).every((name) =>
    checks.some((c) => c.name === name && c.verdict === VERDICT.fail),
  );
  const ok = verdict === t.expect && failingOk;
  return {
    name: t.name,
    expect: t.expect,
    verdict,
    failing: checks.filter((c) => c.verdict === VERDICT.fail).map((c) => c.name),
    ok,
  };
}

export function runCheck(manifestFile = DEFAULT_MANIFEST) {
  const { manifest, errors } = loadManifest(manifestFile);
  const selfTests = selfTestCases().map(runSelfTest);
  const ok = errors.length === 0 && selfTests.every((t) => t.ok);
  const verdict = ok ? VERDICT.pass : VERDICT.fail;
  return {
    schema: REPORT_SCHEMA,
    mode: 'check',
    verdict,
    exitCode: EXIT[verdict],
    manifest: {
      file: manifestFile,
      errors,
      captures: manifest?.captures?.map((c) => c.id) ?? [],
    },
    selfTests,
    summary: {
      selfTestsPassed: selfTests.filter((t) => t.ok).length,
      selfTests: selfTests.length,
    },
  };
}

function parseArgs(argv) {
  const o = { check: false, reference: null, measured: null, manifest: DEFAULT_MANIFEST };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--reference' || a === '--measured' || a === '--manifest') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: `${a}: value required` };
      o[a.slice(2)] = v;
    } else return { error: `unknown argument: ${a}` };
  }
  if (o.check && (o.reference || o.measured))
    return { error: '--check cannot be combined with --reference or --measured' };
  if (!o.check && (!o.reference || !o.measured))
    return { error: '--reference DIR and --measured DIR are required (or --check)' };
  return o;
}

const writeJson = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

export function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    writeJson({ schema: REPORT_SCHEMA, mode: 'usage', verdict: null, exitCode: EXIT.usage, error: args.error });
    return EXIT.usage;
  }
  if (args.check) {
    const report = runCheck(args.manifest);
    writeJson(report);
    return report.exitCode;
  }
  const { manifest, errors } = loadManifest(args.manifest);
  if (errors.length > 0) {
    writeJson({ schema: REPORT_SCHEMA, mode: 'usage', verdict: null, exitCode: EXIT.usage, error: errors });
    return EXIT.usage;
  }
  const report = runCompare({ manifest, referenceDir: args.reference, measuredDir: args.measured });
  writeJson(report);
  return report.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
