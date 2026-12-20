import { describe, expect, it } from 'vitest';
import {
  EngineLogQueue,
  LOG_QUEUE_BYTES,
  LOG_QUEUE_LINES,
  LOG_TAIL_LINES,
  engineLogSince,
  matchStopNotes,
  summarizeEngineLog,
} from '../../src/engine/engine-log.ts';

const SHA = 'b12c8eceb4e86199fe70ccd1d64a8c2e68e23a3e78999616b9832e836bee51db';
// lines in the formats of a real stop (decision 0134's Chrome runs); the titles and numbers are shortened
const STOP = [
  'image: base=0x400000 size=0x18c0000 entry=0x1376820 imports=738 exports=3',
  `wf1-surface: event=first-non-background-pixel lid=13 size=1930x1092 stride=7720 pixels=0x339a0008 nonzero=201380 rgba_sha256=${'4'.repeat(64)} entries_since_program_start=0`,
  '[err] fle: RaiseException: exception code 0xeedfade, flags 0x1, 8 argument(s) raised; no structured exception handling is modelled, stopped here',
  `wf1-surface: event=stop lid=13 size=1930x1092 stride=7720 pixels=0x339a0008 nonzero=1917816 rgba_sha256=${SHA} entries_since_program_start=0`,
  'sigengine: == stop: SIGABRT (runtime abort, see runtime message)',
  'sigengine: runtime message: fle: RaiseException: exception code 0xeedfade, flags 0x1, 8 argument(s) raised; no structured exception handling is modelled, stopped here',
  '[err]   window table: 2 entries, 2 live; top-level windows in z-order, top first, each followed by its children (z = position in its group, top first):',
  '[err]     handle 0x7f990034 lid 13 class "TFLMain" title "FL Studio" rect (-5, -6, 1930 x 1092) style 0x94030000 exstyle 0x50000 owner 0 visible 1 enabled 1 z 0 thread 0',
  '[err]     handle 0x7f9900c8 lid 50 class "TQuickControlBar" title "" rect (5, 6, 1920 x 82) style 0x56000000 exstyle 0x10000 parent 0x7f990034 visible 1 enabled 1 z 5 thread 0',
  '[err]     handle 0x7f9900b0 lid 44 class "TQuickTabSelector" title "" rect (0, 0, 196 x 24) style 0x46000000 exstyle 0 parent 0x7f9900ac visible 0 enabled 1 z 0 thread 0',
  '[err]     handle 0x7f9900d8 lid 54 class "TPluginForm" title "Plug-in \\"x\\"" rect (34, 118, 568 x 466) style 0x84010000 exstyle 0x10000 owner 0x7f990034 visible 0 enabled 1 z 10 thread 0',
  'threads: 3 (running index 0), virtual clock 36000088530 ticks (3600008 ms)',
  '  thread 0: id 0x1001 handle 0 running start 0 param 0 exit 0 suspend 0 rsp 0x1399bec8; queue 0 posted 0 sent',
  '  thread 1: id 0x1002 handle 0x7ffaa0000008 done (handle closed) start 0x1d0fdb0 param 0x13c01130 exit 0 suspend 0 rsp 0x1410ffc0; queue none 0 posted 0 sent',
  '  thread 2: id 0x1003 handle 0x7ffaa000000c waiting start 0x412ae0 param 0x13ab2dd0 exit 0 suspend 0 rsp 0x1420fe38; queue 0 posted 0 sent',
  'sigengine: exit code 134 (the codes of harness/wasm/trace_native.c: 134 SIGABRT)',
];

describe('summarizeEngineLog', () => {
  const s = summarizeEngineLog(STOP);

  it("finds the stop line, the engine's own words and the exit code", () => {
    expect(s.stopLine).toBe('== stop: SIGABRT (runtime abort, see runtime message)');
    expect(s.runtimeMessage).toContain('RaiseException: exception code 0xeedfade');
    expect(s.runtimeMessage).toContain('stopped here');
    expect(s.exitCode).toBe(134);
  });

  it('reads the surface reports with their SHA-256', () => {
    expect(s.surfaces.map((x) => x.event)).toEqual(['first-non-background-pixel', 'stop']);
    expect(s.surfaces[1]).toMatchObject({
      lid: 13,
      width: 1930,
      height: 1092,
      stride: 7720,
      nonzero: 1917816,
      rgbaSha256: SHA,
    });
  });

  it('reads the window table: lid, class, title, position, size, visibility, relation', () => {
    expect(s.windows).toHaveLength(4);
    expect(s.windows[0]).toMatchObject({
      lid: 13,
      className: 'TFLMain',
      title: 'FL Studio',
      x: -5,
      y: -6,
      width: 1930,
      height: 1092,
      visible: true,
      relation: 'owner 0',
    });
    expect(s.windows[1]).toMatchObject({
      lid: 50,
      className: 'TQuickControlBar',
      title: '',
      x: 5,
      y: 6,
      width: 1920,
      height: 82,
      relation: 'parent 0x7f990034',
    });
    expect(s.windows[2]).toMatchObject({
      lid: 44,
      className: 'TQuickTabSelector',
      width: 196,
      height: 24,
      visible: false,
      relation: 'parent 0x7f9900ac',
    }); // "exstyle 0" has no 0x
    expect(s.windows[3]).toMatchObject({ lid: 54, visible: false, relation: 'owner 0x7f990034' });
  });

  it('reads the thread table', () => {
    expect(s.threadSummary).toContain('threads: 3');
    expect(s.threads.map((t) => [t.index, t.state])).toEqual([
      [0, 'running'],
      [1, 'done (handle closed)'],
      [2, 'waiting'],
    ]);
  });

  it('uses the LAST table when the engine printed the table several times', () => {
    const two = [
      'window table: 1 entries, 1 live',
      '    handle 0x1 lid 1 class "A" title "" rect (0, 0, 1 x 1) style 0x0 exstyle 0x0 owner 0 visible 1 enabled 1 z 0 thread 0',
      'window table: 2 entries, 2 live',
      '    handle 0x2 lid 2 class "B" title "" rect (0, 0, 2 x 2) style 0x0 exstyle 0x0 owner 0 visible 1 enabled 1 z 0 thread 0',
      '    handle 0x3 lid 3 class "C" title "" rect (0, 0, 3 x 3) style 0x0 exstyle 0x0 owner 0 visible 1 enabled 1 z 1 thread 0',
    ];
    expect(summarizeEngineLog(two).windows.map((w) => w.lid)).toEqual([2, 3]);
  });

  it('ignores lines it does not know and survives an empty log', () => {
    expect(summarizeEngineLog(['hello', '', 'handle but not a table row'])).toMatchObject({
      windows: [],
      threads: [],
      surfaces: [],
      exitCode: null,
      runtimeMessage: '',
    });
    expect(summarizeEngineLog([])).toMatchObject({ stopLine: '' });
  });
});

describe('matchStopNotes', () => {
  const notes = [
    { contains: 'RaiseException: exception code 0xeedfade', note: 'wall 16' },
    { contains: 'something else', note: 'other' },
  ];
  it('returns the notes whose text is in the message', () => {
    expect(matchStopNotes('fle: RaiseException: exception code 0xeedfade, flags 0x1', notes)).toEqual(['wall 16']);
  });
  it('returns nothing for another stop, for no message and for no notes', () => {
    expect(matchStopNotes('fle: indirect call to 0x33d6e70', notes)).toEqual([]);
    expect(matchStopNotes('', notes)).toEqual([]);
    expect(matchStopNotes('x', undefined)).toEqual([]);
  });
});

describe('engineLogSince', () => {
  it('within the limit: every line is kept, so none is lost, and a position at or past the end gives nothing', () => {
    const kept = ['a', 'b', 'c'];
    expect(engineLogSince(kept, 3, 0)).toEqual({ lines: ['a', 'b', 'c'], lost: 0 });
    expect(engineLogSince(kept, 3, 2)).toEqual({ lines: ['c'], lost: 0 });
    expect(engineLogSince(kept, 3, 3)).toEqual({ lines: [], lost: 0 });
    expect(engineLogSince(kept, 3, 9)).toEqual({ lines: [], lost: 0 });
  });

  it('over the limit: the kept lines are the last ones printed, and the lines before them are lost from the start', () => {
    const kept = ['c', 'd', 'e']; // the last 3 of the 5 lines printed
    expect(engineLogSince(kept, 5, 0)).toEqual({ lines: ['c', 'd', 'e'], lost: 2 });
    expect(engineLogSince(kept, 5, 2)).toEqual({ lines: ['c', 'd', 'e'], lost: 0 });
    expect(engineLogSince(kept, 5, 3)).toEqual({ lines: ['d', 'e'], lost: 0 });
    expect(engineLogSince(kept, 5, 5)).toEqual({ lines: [], lost: 0 });
  });

  it('a position in the range the page no longer keeps: the lines from its first kept line on, and the number of lost lines up to it', () => {
    const kept = ['c', 'd', 'e'];
    expect(engineLogSince(kept, 5, 1)).toEqual({ lines: ['c', 'd', 'e'], lost: 1 });
  });
});

describe('EngineLogQueue (A-21)', () => {
  it('keeps the lines of each stream in order and hands them over once', () => {
    const q = new EngineLogQueue();
    q.push('out', 'a');
    q.push('err', 'b');
    q.push('out', 'c');
    expect(q.take()).toEqual([
      { stream: 'out', lines: ['a', 'c'] },
      { stream: 'err', lines: ['b'] },
    ]);
    expect(q.take()).toEqual([]);
  });

  it('keeps the first lines and the most recent ones, and says how many lines in between were not kept (A-21)', () => {
    const q = new EngineLogQueue();
    const total = LOG_QUEUE_LINES + 25;
    for (let i = 0; i < total; i++) q.push('out', `l${i}`);
    const [b] = q.take();
    const head = LOG_QUEUE_LINES - LOG_TAIL_LINES;
    expect(b!.lines.length).toBe(LOG_QUEUE_LINES + 1);
    expect(b!.lines[head - 1]).toBe(`l${head - 1}`);
    expect(b!.lines[head]).toMatch(/^\[25 lines of the engine's output were not kept/);
    expect(b!.lines[head + 1]).toBe(`l${total - LOG_TAIL_LINES}`);
    expect(b!.lines.at(-1)).toBe(`l${total - 1}`);
  });

  it('keeps at most LOG_QUEUE_BYTES bytes per stream, and counts what it does not keep for both streams', () => {
    const q = new EngineLogQueue();
    const line = 'x'.repeat(1024);
    for (let i = 0; i < 2000; i++) q.push(i % 2 ? 'err' : 'out', line);
    const batches = q.take();
    for (const b of batches) {
      const kept = b.lines.filter((l) => l === line).length;
      const notKept = Number(/^\[(\d+) lines/.exec(b.lines.find((l) => l.startsWith('['))!)![1]);
      expect(kept * line.length * 2).toBeLessThanOrEqual(LOG_QUEUE_BYTES);
      expect(kept + notKept).toBe(1000);
    }
    expect(batches.map((b) => b.stream)).toEqual(['out', 'err']);
  });

  it('a flood keeps the end of the run: the stop diagnostics printed last are the last lines of the batch (A-21)', () => {
    const q = new EngineLogQueue();
    for (let i = 0; i < 20000; i++) q.push('out', `flood ${i}`);
    const stop = [
      'sigengine: == stop: SIGABRT (runtime abort, see runtime message)',
      'sigengine: runtime message: fle: RaiseException',
      'sigengine: exit code 134',
    ];
    for (const l of stop) q.push('out', l);
    const out = q.take().find((b) => b.stream === 'out')!;
    expect(out.lines.slice(-3)).toEqual(stop);
    expect(summarizeEngineLog(out.lines)).toMatchObject({
      stopLine: '== stop: SIGABRT (runtime abort, see runtime message)',
      runtimeMessage: 'fle: RaiseException',
      exitCode: 134,
    });
  });

  it('a flood on stdout does not drop the stderr lines of the run', () => {
    const q = new EngineLogQueue();
    const line = 'x'.repeat(1024);
    for (let i = 0; i < 2000; i++) q.push('out', line);
    q.push('err', 'the runtime message');
    const err = q.take().find((b) => b.stream === 'err');
    expect(err).toEqual({ stream: 'err', lines: ['the runtime message'] });
  });

  it('a flood on stdout keeps the stop diagnostics the engine prints there last (sigengine.c prints them with printf)', () => {
    const q = new EngineLogQueue();
    const line = 'x'.repeat(1024);
    for (let i = 0; i < 2000; i++) q.push('out', line);
    q.push('out', 'sigengine: == stop: SIGABRT');
    const out = q.take().find((b) => b.stream === 'out');
    expect(out?.lines.at(-1)).toBe('sigengine: == stop: SIGABRT');
  });

  it('a line that does not fit the first lines closes them: no later line overtakes it', () => {
    const q = new EngineLogQueue();
    q.push('out', 'first');
    q.push('out', 'x'.repeat(200000)); // longer than the most recent lines' bytes: not kept, and it is not in the first lines
    q.push('out', 'last');
    const [b] = q.take();
    expect(b!.lines[0]).toBe('first');
    expect(b!.lines[1]).toMatch(/^\[1 lines of the engine's output were not kept/);
    expect(b!.lines[2]).toBe('last');
  });

  it('is empty again after a take: the next lines are kept from the start', () => {
    const q = new EngineLogQueue();
    for (let i = 0; i < LOG_QUEUE_LINES + 1; i++) q.push('err', 'e');
    q.take();
    q.push('err', 'again');
    expect(q.take()).toEqual([{ stream: 'err', lines: ['again'] }]);
  });
});
