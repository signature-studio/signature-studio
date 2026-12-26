import { describe, expect, it } from 'vitest';
import { cpuLoadCaption, readCpuLoadHistory } from '../../src/engine/guest-cpu-load.ts';

const TOOLBAR_SLOT = 0x15e2eb8;
const HOLDER = 0x16ba6d0;
const TOOLBAR = 0x20000;
const GAUGE = 0x30000;
const TEXT = 0x40020;
const HISTORY_SLOT = 0x193fbb0;
const HISTORY_NEXT = 0x193fb78;
const HISTORY = 0x50000;
const SIZE = 0x1940000;

function put64(mem: DataView, at: number, value: number): void {
  mem.setUint32(at, value, true);
  mem.setUint32(at + 4, 0, true);
}

// a guest memory with the toolbar, its CPU gauge and a UnicodeString caption at TEXT (the header is 12 bytes before the text)
function memoryWith(caption: string, { gaugeClass = 0x7c6e60, codepage = 1200 } = {}): DataView {
  const mem = new DataView(new ArrayBuffer(SIZE));
  put64(mem, TOOLBAR_SLOT, HOLDER);
  put64(mem, HOLDER, TOOLBAR);
  put64(mem, TOOLBAR, 0xdc66a8);
  put64(mem, TOOLBAR + 0x808, GAUGE);
  put64(mem, GAUGE, gaugeClass);
  put64(mem, GAUGE + 0x100, TEXT);
  mem.setUint16(TEXT - 12, codepage, true);
  mem.setUint16(TEXT - 10, 2, true);
  mem.setUint32(TEXT - 8, 0xffffffff, true);
  mem.setUint32(TEXT - 4, caption.length, true);
  for (let i = 0; i < caption.length; i++) mem.setUint16(TEXT + 2 * i, caption.charCodeAt(i), true);
  return mem;
}

describe('the CPU Load caption (the gauge ValueText of the top bar)', () => {
  it('reads the integer percent the gauge shows', () => {
    expect(cpuLoadCaption(memoryWith('38%'))).toBe('38%');
    expect(cpuLoadCaption(memoryWith('0%'))).toBe('0%');
    expect(cpuLoadCaption(memoryWith('100%'))).toBe('100%');
  });

  it('reads a bare integer too (the number the guest draws itself)', () => {
    expect(cpuLoadCaption(memoryWith('7'))).toBe('7');
  });

  it('gives null for a value that is not an integer percent from 0 to 100, or a caption of another kind', () => {
    expect(cpuLoadCaption(memoryWith('101%'))).toBeNull();
    expect(cpuLoadCaption(memoryWith('3.5%'))).toBeNull();
    expect(cpuLoadCaption(memoryWith('CPU'))).toBeNull();
    expect(cpuLoadCaption(memoryWith('38%', { codepage: 932 }))).toBeNull();
  });

  it("gives null when the gauge is not the guest's CPU gauge (the class is another)", () => {
    expect(cpuLoadCaption(memoryWith('38%', { gaugeClass: 0x7c6e61 }))).toBeNull();
  });

  it('gives null when the toolbar slot is empty', () => {
    expect(cpuLoadCaption(new DataView(new ArrayBuffer(SIZE)))).toBeNull();
  });
});

// the memoryWith toolbar, and a CPU Load History of the samples (f32) with its count before it and its write position
function historyMemory(samples: number[], next: number): DataView {
  const mem = memoryWith('38%');
  put64(mem, HISTORY_SLOT, HISTORY);
  put64(mem, HISTORY - 8, samples.length);
  mem.setUint32(HISTORY_NEXT, next, true);
  samples.forEach((v, i) => mem.setFloat32(HISTORY + 4 * i, v, true));
  return mem;
}

describe('the CPU Load History reading for the idle report', () => {
  it('reads the count, the write position, the newest sample before the position and the caption', () => {
    expect(readCpuLoadHistory(historyMemory([10, 20, 30, 40], 2))).toEqual({
      count: 4,
      next: 2,
      sample: 20,
      caption: '38%',
    });
  });

  it('takes the last sample when the write position is 0', () => {
    expect(readCpuLoadHistory(historyMemory([10, 20, 30, 40], 0))).toMatchObject({ next: 0, sample: 40 });
  });

  it('gives null for the sample when the count is 0, the position is not below the count, or the sample is not a number', () => {
    expect(readCpuLoadHistory(historyMemory([], 0))).toMatchObject({ count: 0, next: 0, sample: null });
    expect(readCpuLoadHistory(historyMemory([10, 20], 2))).toMatchObject({ count: 2, next: 2, sample: null });
    expect(readCpuLoadHistory(historyMemory([NaN, 20], 1))).toMatchObject({ count: 2, next: 1, sample: null });
  });

  it('gives null for the count and the sample when the history pointer is empty or the array does not fit the memory', () => {
    const empty = historyMemory([10, 20], 1);
    put64(empty, HISTORY_SLOT, 0);
    expect(readCpuLoadHistory(empty)).toMatchObject({ count: null, next: 1, sample: null, caption: '38%' });

    const high = historyMemory([10, 20], 1);
    high.setUint32(HISTORY - 4, 1, true);
    expect(readCpuLoadHistory(high)).toMatchObject({ count: null, sample: null });

    const long = historyMemory([10, 20], 1);
    put64(long, HISTORY - 8, 0x1000000);
    expect(readCpuLoadHistory(long)).toMatchObject({ count: 0x1000000, sample: null });
  });

  it('gives null for everything when the memory is too small', () => {
    expect(readCpuLoadHistory(new DataView(new ArrayBuffer(16)))).toEqual({
      count: null,
      next: null,
      sample: null,
      caption: null,
    });
  });

  it('does not change the memory', () => {
    const mem = historyMemory([10, 20, 30, 40], 2);
    const before = mem.buffer.slice(0);
    readCpuLoadHistory(mem);
    expect(Buffer.from(mem.buffer).equals(Buffer.from(before))).toBe(true);
  });
});
