// AudioWorkletProcessor 'ss-out' (decision 0139 prototype, decision 0175 counting). Plain JavaScript: it is loaded by audioWorklet.addModule() and by the unit test, which runs process() with a scripted ring.
// While STATE == PLAYING (2) it reads 128 frames per quantum and advances RD by 128 whether or not the engine has published them: a frame the engine had not published is played as silence and counted (the output is a
// timeline, like a sound card's). While STATE != PLAYING it outputs silence and RD does not move.
// What is counted per quantum (the definition is in docs/0175-g7-audio-retry.md, S-ur-*):
//   underrun quantum   a quantum of the playing state in which fewer than 128 frames had been published (have < n), or in which a hole is played (a frame the engine did not publish in time, flagged per frame after the data: S-ur-hole, whether it was skipped while the device was not playing or filled with silence while it was playing; the output plays silence there, whatever the ring holds); UR_FRAMES counts the missing frames
//   episode            a maximal run of consecutive underrun quanta; UR_MAXRUN is the longest run
//   warm-up            the underrun quanta before the first complete quantum of the playing state (the first block is written `lead` ahead only after the state became PLAYING): UR_STARTUP; the "steady" counters start after it
//   non-silent         a quantum of the playing state whose output has at least one non-zero sample
//   fill               frames published but not yet read at the start of a quantum (WR - RD, signed); the smallest one since the last post is posted as fmin: the margin the engine had (a quantum is missed when fill < 128)
// capture           (decision 0211: { cmd: 'capture', frames: N, timeline: true } also copies the silence of the missing frames, so that the copy is the output timeline and click intervals can be measured through under-runs) on request ({ cmd: 'capture', frames: N } on the port) the worklet copies the N frames that start at the first non-zero output sample and posts them once as { capture: Float32Array (L R interleaved), valid, firstFrame, validFrames }; valid is false when any frame of that stretch was missing (an underrun in it) and validFrames is then the number of frames before the first missing one (the frames after it are not aligned any more)
// Telemetry is written into bytes 128..255 of the SharedArrayBuffer (zero allocations and zero port.postMessage calls on the real-time audio thread during playback).
const W = {
  RD: 0,
  WR: 1,
  STATE: 2,
  Q_TOTAL: 8,
  Q_PLAYING: 9,
  UR_QUANTA: 10,
  UR_FRAMES: 11,
  FILL_MIN: 12,
  FILL_MAX: 13,
  UR_RUNS: 17,
  UR_MAXRUN: 18,
  UR_CURRUN: 19,
  NONSILENT_Q: 20,
  UR_STARTUP: 21,
  WARM: 22,
  UR_FIRST_AFTER_WARM: 23,
  UR_STEADY: 24,
  UR_STEADY_RUNS: 25,
  UR_STEADY_MAXRUN: 26,
  RD_OWNER: 27,
  ASIO_WAKE: 28,
  ASIO_LEAD: 29,
};
const TELEM_OFFSET = 128;
const TELEM_F64_OFFSET = 160;

class SsOut extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.h = new Int32Array(o.sab, 0, 32);
    this.ti = new Int32Array(o.sab, TELEM_OFFSET, 8);
    this.tf32 = new Float32Array(o.sab, TELEM_OFFSET, 8);
    this.tf64 = new Float64Array(o.sab, TELEM_F64_OFFSET, 8);
    this.d = new Float32Array(o.sab, o.dataOffset, o.cap * 2);
    this.hole = new Uint8Array(o.sab, o.dataOffset + o.cap * 8, o.cap);
    this.cap = o.cap;
    this.mask = o.cap - 1;
    if (o.inSab && typeof o.inCap === 'number' && typeof o.inDataOffset === 'number') {
      this.ih = new Int32Array(o.inSab, 0, 16);
      this.inCap = o.inCap;
      this.inMask = o.inCap - 1;
      this.inL = new Float32Array(o.inSab, o.inDataOffset, o.inCap);
      this.inR = new Float32Array(o.inSab, o.inDataOffset + o.inCap * 4, o.inCap);
    } else {
      this.ih = null;
      this.inCap = 0;
      this.inMask = 0;
      this.inL = null;
      this.inR = null;
    }
    this.peak = 0;
    this.sumSq = 0;
    this.n = 0;
    this.cp = null;
    this.port.onmessage = (ev) => {
      const m = ev.data;
      if (m && m.cmd === 'capture' && m.frames > 0)
        this.cp = {
          n: m.frames,
          buf: new Float32Array(m.frames * 2),
          at: 0,
          started: false,
          valid: true,
          first: 0,
          missingAt: -1,
          timeline: m.timeline === true,
        };
    };
  }
  process(inputs, outputs) {
    if (
      this.ih !== null &&
      inputs &&
      inputs[0] &&
      inputs[0].length > 0 &&
      inputs[0][0] &&
      inputs[0][0].length > 0 &&
      Atomics.load(this.ih, 2) !== 0
    ) {
      const srcL = inputs[0][0],
        srcR = inputs[0][1] || srcL,
        m = srcL.length;
      const wr = Atomics.load(this.ih, 1) >>> 0;
      const dst = wr & this.inMask;
      const c1 = m <= this.inCap - dst ? m : this.inCap - dst;
      this.inL.set(c1 === m ? srcL : srcL.subarray(0, c1), dst);
      this.inR.set(c1 === m ? srcR : srcR.subarray(0, c1), dst);
      if (c1 < m) {
        this.inL.set(srcL.subarray(c1, m), 0);
        this.inR.set(srcR.subarray(c1, m), 0);
      }
      if (Atomics.load(this.ih, 2) !== 0) Atomics.store(this.ih, 1, (wr + m) | 0);
    }
    const h = this.h,
      ti = this.ti,
      out = outputs[0],
      L = out[0],
      R = out[1] || out[0],
      n = L.length;
    const state = Atomics.load(h, W.STATE);
    Atomics.add(h, W.Q_TOTAL, 1);
    if (state === 2) {
      Atomics.store(h, W.RD_OWNER, 1);
      const rd = Atomics.load(h, W.RD) >>> 0,
        wr = Atomics.load(h, W.WR) >>> 0;
      const pos = rd; // the ring position that is heard now
      let fill = (wr - pos) | 0; // signed: negative when the engine is behind the output timeline
      const qp = Atomics.add(h, W.Q_PLAYING, 1) + 1;
      if (fill > this.cap) fill = this.cap;
      if (fill < Atomics.load(ti, 0)) Atomics.store(ti, 0, fill);
      if (fill < Atomics.load(h, W.FILL_MIN)) Atomics.store(h, W.FILL_MIN, fill);
      if (fill > Atomics.load(h, W.FILL_MAX)) Atomics.store(h, W.FILL_MAX, fill);
      const have = fill >= n ? n : fill > 0 ? fill : 0;
      const d = this.d,
        hm = this.hole,
        mask = this.mask;
      let anyNonZero = false,
        pk = this.peak,
        ss = this.sumSq,
        holes = 0;
      for (let k = 0; k < have; k++) {
        const q = (pos + k) & mask;
        const hole = hm[q] !== 0;
        if (hole) holes++;
        const p = q * 2;
        const l = hole ? 0 : d[p],
          r = hole ? 0 : d[p + 1];
        L[k] = l;
        R[k] = r;
        const a = l < 0 ? -l : l,
          b = r < 0 ? -r : r;
        if (a !== 0 || b !== 0) anyNonZero = true;
        if (a > pk) pk = a;
        if (b > pk) pk = b;
        ss += l * l + r * r;
        const c = this.cp;
        if (c !== null && c.at < c.n) {
          if (!c.started && (a !== 0 || b !== 0)) {
            c.started = true;
            c.first = pos + k;
          }
          if (c.started) {
            c.buf[2 * c.at] = l;
            c.buf[2 * c.at + 1] = r;
            c.at++;
          }
        }
      }
      const missing = n - have + holes;
      if (this.cp !== null && this.cp.started && this.cp.at < this.cp.n && missing > 0) {
        if (this.cp.valid) this.cp.missingAt = this.cp.at;
        this.cp.valid = false;
      }
      for (let k = have; k < n; k++) {
        L[k] = 0;
        R[k] = 0;
      }
      if (this.cp !== null && this.cp.timeline && this.cp.started)
        for (let k = have; k < n && this.cp.at < this.cp.n; k++) this.cp.at++; // the silence of a missing frame is part of the timeline (the buffer is zero already)
      this.peak = pk;
      this.sumSq = ss;
      this.n += n;
      if (anyNonZero) Atomics.add(h, W.NONSILENT_Q, 1);
      const warm = Atomics.load(h, W.WARM) === 1;
      if (missing > 0) {
        Atomics.add(h, W.UR_QUANTA, 1);
        Atomics.add(h, W.UR_FRAMES, missing);
        const run = Atomics.add(h, W.UR_CURRUN, 1) + 1;
        if (run === 1) Atomics.add(h, W.UR_RUNS, 1);
        if (run > Atomics.load(h, W.UR_MAXRUN)) Atomics.store(h, W.UR_MAXRUN, run);
        if (!warm) Atomics.add(h, W.UR_STARTUP, 1);
        else {
          // after warm-up no run began before it (WARM is set by a complete quantum, which ends the run), so the shared run count is the steady run; the stand-in (soft-sink.ts) counts the same way
          Atomics.add(h, W.UR_STEADY, 1);
          if (run === 1) Atomics.add(h, W.UR_STEADY_RUNS, 1);
          if (run > Atomics.load(h, W.UR_STEADY_MAXRUN)) Atomics.store(h, W.UR_STEADY_MAXRUN, run);
          if (Atomics.load(h, W.UR_FIRST_AFTER_WARM) === 0) Atomics.store(h, W.UR_FIRST_AFTER_WARM, qp);
        }
      } else {
        Atomics.store(h, W.UR_CURRUN, 0);
        if (!warm) Atomics.store(h, W.WARM, 1);
      }
      Atomics.add(h, W.RD, n);
      const asioLead = Atomics.load(h, W.ASIO_LEAD);
      if (asioLead > 0 && ((wr - ((pos + n) >>> 0)) | 0) < asioLead) {
        Atomics.add(h, W.ASIO_WAKE, 1);
        Atomics.notify(h, W.ASIO_WAKE, 1);
      }
    } else {
      for (let k = 0; k < n; k++) {
        L[k] = 0;
        R[k] = 0;
      }
    }
    this.tf32[2] = this.peak;
    this.tf64[0] = this.sumSq;
    this.tf64[1] = this.n;
    this.tf64[2] = currentFrame;
    this.tf64[3] = currentTime;
    Atomics.add(ti, 1, 1);
    if (this.cp !== null && this.cp.at >= this.cp.n) {
      this.port.postMessage({
        capture: this.cp.buf,
        valid: this.cp.valid,
        firstFrame: this.cp.first,
        validFrames: this.cp.valid ? this.cp.n : this.cp.missingAt,
      });
      this.cp = null;
    }
    return true;
  }
}
registerProcessor('ss-out', SsOut);
