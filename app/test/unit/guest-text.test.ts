import { describe, expect, it } from 'vitest';
import { readGuestText } from '../../src/engine/guest-text.ts';

const NUL = '\0';
/** a guest's memory holding the parts' characters in order: one byte each (ASCII), or two (UTF-16LE); NUL is a character that is not printable */
const memory = (wide: boolean, ...parts: string[]): Uint8Array => {
  const out: number[] = [];
  for (const ch of parts.join('')) {
    const c = ch.charCodeAt(0);
    out.push(c & 0xff);
    if (wide) out.push(c >> 8);
  }
  return new Uint8Array(out);
};

describe('readGuestText: the runs near a place', () => {
  for (const wide of [false, true]) {
    const enc = wide ? 'utf16le' : 'ascii';

    it(`lists a single character only with minRun 1 (${enc})`, () => {
      const b = memory(wide, 'MB', NUL, '5', NUL, 'Tempo', NUL);
      const runs1 = readGuestText(b, ['MB'], 64, 1).near.find((n) => n.enc === enc)?.runs;
      expect(runs1).toContain('5');
      const runs2 = readGuestText(b, ['MB'], 64, 2).near.find((n) => n.enc === enc)?.runs;
      expect(runs2).not.toContain('5');
    });

    it(`keeps the runs of two characters and more as they were with minRun 2 (${enc})`, () => {
      const b = memory(wide, 'MB', NUL, 'Hi', NUL, '5', NUL, 'Tempo 120', NUL);
      const near2 = readGuestText(b, ['MB'], 64, 2).near.find((n) => n.enc === enc);
      expect(near2?.runs).toEqual(['MB', 'Hi', 'Tempo 120']);
      const near1 = readGuestText(b, ['MB'], 64, 1).near.find((n) => n.enc === enc);
      expect(near1?.runs).toEqual(['MB', 'Hi', '5', 'Tempo 120']);
    });

    it(`lists at most 200 runs near a place (${enc})`, () => {
      const singles = memory(wide, 'MB', NUL, ...Array.from({ length: 300 }, () => 'a' + NUL));
      expect(readGuestText(singles, ['MB'], 4096, 1).near.find((n) => n.enc === enc)?.runs.length).toBe(200);
      const pairs = memory(wide, 'MB', NUL, ...Array.from({ length: 300 }, () => 'ab' + NUL));
      expect(readGuestText(pairs, ['MB'], 4096, 2).near.find((n) => n.enc === enc)?.runs.length).toBe(200);
    });
  }
});

describe('readGuestText: the best text', () => {
  for (const wide of [false, true]) {
    const enc = wide ? 'utf16le' : 'ascii';

    it(`reads the lines of the text with the most lines (${enc})`, () => {
      const b = memory(wide, 'Song\r\nTrack 1\r\nEnd', NUL);
      const { best, near } = readGuestText(b, ['Song'], 0, 2);
      expect(best).toEqual({ marker: 'Song', enc, offset: 0, lineCount: 3, lines: ['Song', 'Track 1', 'End'] });
      expect(near).toEqual([]);
    });
  }
});
