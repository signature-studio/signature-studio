import { describe, expect, it } from 'vitest';
import {
  frameRateLabel,
  putGuestFrameRate,
  readFrameRateCaption,
  readFrameRateView,
} from '../../src/engine/guest-frame-rate.ts';
import { sampledFrameRate } from '../../src/engine/raf-frame-rate.ts';

describe('View FPS guest memory', () => {
  it('finds the enabled label and reads its caption independently of the counter', () => {
    const mem = new DataView(new ArrayBuffer(0x1940000));
    const ptr = (at: number, value: number) => mem.setBigUint64(at, BigInt(value), true);
    ptr(0x15e4450, 0x16ba6ec);
    ptr(0x15e3b10, 0x193fbbd);
    ptr(0x15e2eb8, 0x16ba6d0);
    ptr(0x16ba6d0, 0x20000);
    ptr(0x20000, 0xdc66a8);
    ptr(0x20818, 0x30000);
    ptr(0x30000, 0x7c4fc8);
    ptr(0x302a0, 0x40000);
    mem.setUint16(0x40000, 54, true);
    mem.setUint16(0x40002, 48, true);

    expect(frameRateLabel(mem)).toBe(0);
    mem.setUint8(0x193fbbd, 1);
    expect(frameRateLabel(mem)).toBe(0x30000);
    putGuestFrameRate(mem, 37);
    expect(mem.getUint32(0x16ba6ec, true)).toBe(37);
    expect(readFrameRateCaption(mem, frameRateLabel(mem))).toBe('60');
    mem.setUint16(0x40000, 65, true);
    expect(readFrameRateCaption(mem, frameRateLabel(mem))).toBeNull();
    ptr(0x30000, 0x7c4fd0);
    expect(frameRateLabel(mem)).toBe(0);
    expect(frameRateLabel(new DataView(new ArrayBuffer(16)))).toBe(0);
  });
});

describe('View FPS reading for the idle report', () => {
  // the label of the first test, with the counter at 37 and the label shown
  function labelMemory(): DataView {
    const mem = new DataView(new ArrayBuffer(0x1940000));
    const ptr = (at: number, value: number) => mem.setBigUint64(at, BigInt(value), true);
    ptr(0x15e4450, 0x16ba6ec);
    ptr(0x15e3b10, 0x193fbbd);
    ptr(0x15e2eb8, 0x16ba6d0);
    ptr(0x16ba6d0, 0x20000);
    ptr(0x20000, 0xdc66a8);
    ptr(0x20818, 0x30000);
    ptr(0x30000, 0x7c4fc8);
    ptr(0x302a0, 0x40000);
    mem.setUint16(0x40000, 54, true);
    mem.setUint16(0x40002, 48, true);
    putGuestFrameRate(mem, 37);
    mem.setUint8(0x193fbbd, 1);
    return mem;
  }

  it('reads the counter, the mode, the label and its caption', () => {
    expect(readFrameRateView(labelMemory())).toEqual({ count: 37, mode: 1, label: 0x30000, caption: '60' });
  });

  it('gives null for the label and no caption while the label is off, and still reads the counter and the mode', () => {
    const mem = labelMemory();
    mem.setUint8(0x193fbbd, 0);
    expect(readFrameRateView(mem)).toEqual({ count: 37, mode: 0, label: null, caption: null });
  });

  it('gives null for the counter, the mode and the label when the memory does not reach them', () => {
    expect(readFrameRateView(new DataView(new ArrayBuffer(16)))).toEqual({
      count: null,
      mode: null,
      label: null,
      caption: null,
    });
  });

  it('does not change the memory', () => {
    const mem = labelMemory();
    const before = mem.buffer.slice(0);
    readFrameRateView(mem);
    expect(Buffer.from(mem.buffer).equals(Buffer.from(before))).toBe(true);
  });
});

describe('View FPS page rate', () => {
  it('requires 3 s and uses actual elapsed time and counted intervals', () => {
    expect(sampledFrameRate(360, 2999)).toBeNull();
    expect(sampledFrameRate(360, 3000)).toBe(120);
    expect(sampledFrameRate(90, 3000)).toBe(30);
    expect(sampledFrameRate(90, 3100)).toBe(29);
  });
});
