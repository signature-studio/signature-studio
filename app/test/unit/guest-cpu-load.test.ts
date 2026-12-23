import { describe, expect, it } from 'vitest';
import { cpuLoadCaption } from '../../src/engine/guest-cpu-load.ts';

const TOOLBAR_SLOT = 0x15e2eb8;
const HOLDER = 0x16ba6d0;
const TOOLBAR = 0x20000;
const GAUGE = 0x30000;
const TEXT = 0x40020;
const SIZE = 0x1800000;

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
