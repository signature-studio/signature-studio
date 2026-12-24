import { describe, expect, it } from 'vitest';
import { reloadStopNote } from '../../src/engine/stop-note.ts';

// Issue #3100: the stop note after a reload names the lazy file read last, its wait, and the HKCU records the restore replayed; 不明 where the page cannot know a value.
describe('reloadStopNote: the stop note after a reload (Issue #3100)', () => {
  it('names the path of the last lazy read, its wait in ms, and the records the restore replayed', () => {
    expect(
      reloadStopNote({ lazyPath: 'resources/System/Languages/ja.moe', lazyWaitMs: 1234, restoredRecords: 57 }),
    ).toBe(
      'stop note: last lazy read resources/System/Languages/ja.moe, waited 1234 ms; HKCU restore replayed 57 records',
    );
  });

  it('writes 不明 for each value the page does not know', () => {
    expect(reloadStopNote({ lazyPath: null, lazyWaitMs: null, restoredRecords: null })).toBe(
      'stop note: last lazy read 不明, waited 不明; HKCU restore replayed 不明',
    );
  });

  it('keeps the wait known while the path is not (a wait of 0 ms is a value, not 不明)', () => {
    expect(reloadStopNote({ lazyPath: null, lazyWaitMs: 0, restoredRecords: 0 })).toBe(
      'stop note: last lazy read 不明, waited 0 ms; HKCU restore replayed 0 records',
    );
  });

  it('rounds the wait to whole milliseconds', () => {
    expect(reloadStopNote({ lazyPath: 'a.moe', lazyWaitMs: 119999.6, restoredRecords: null })).toBe(
      'stop note: last lazy read a.moe, waited 120000 ms; HKCU restore replayed 不明',
    );
  });
});
