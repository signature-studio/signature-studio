import { describe, expect, it, vi } from 'vitest';
import { startEngineWithLazy } from '../../src/bundle/lazy-start.ts';

const item = (name: string, size: number) => ({ name, ref: { size, path: name } });
const names = (items: readonly { name: string }[]) => items.map((it) => it.name);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const firstIdleSignal = () => {
  let signal!: () => void;
  const idle = new Promise<void>((resolve) => {
    signal = () => resolve();
  });
  return { idle, signal };
};

describe("startEngineWithLazy: the downloads begin at the engine's start, before its first idle (Issue #2501, L-035)", () => {
  const files = [
    item('dll-a', 3_700_000),
    item('small-b', 40_000),
    item('mid-c', 300_000),
    item('dll-d', 4_400_000),
    item('small-e', 10_000),
  ];

  it('the engine starts and the first small transfer begins before first idle', async () => {
    const events: string[] = [];
    const { idle, signal } = firstIdleSignal();
    const startEngine = () => {
      events.push('start');
      setTimeout(() => {
        events.push('first-idle');
        signal();
      }, 0);
    };
    await startEngineWithLazy(startEngine, idle, files, async (items, waitForTurn) => {
      expect(waitForTurn(items[0]!)).toBeUndefined();
      events.push(`begin ${items[0]!.name}`);
    });
    expect(events).toEqual(['start', 'begin small-e']);
    await flush();
    expect(events).toEqual(['start', 'begin small-e', 'first-idle']);
  });

  it('queues every file exactly once, smallest first within the burst and with manifest order preserved for the rest', async () => {
    const begun: string[][] = [];
    await startEngineWithLazy(
      () => {},
      firstIdleSignal().idle,
      files,
      async (items) => {
        begun.push(names(items));
      },
    );
    expect(begun).toEqual([['small-e', 'small-b', 'mid-c', 'dll-a', 'dll-d']]);
    expect(names(files)).toEqual(['dll-a', 'small-b', 'mid-c', 'dll-d', 'small-e']);
  });

  it('paces the files within the window, and the rest wait for the first idle, not for the end of the window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
      const { idle, signal } = firstIdleSignal();
      const begun: string[] = [];
      const downloads = startEngineWithLazy(
        () => {},
        idle,
        [item('small', 500_000), item('medium', 600_000), item('large', 3_700_000)],
        async (items, waitForTurn) => {
          for (const it of items) {
            const turn = waitForTurn(it);
            if (turn) await turn;
            begun.push(it.name);
          }
        },
      );
      expect(begun).toEqual(['small']);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(begun).toEqual(['small', 'medium']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(begun).toEqual(['small', 'medium']);
      signal();
      await downloads;
      expect(begun).toEqual(['small', 'medium', 'large']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the first idle releases a paced file at once, before its share of the window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
      const { idle, signal } = firstIdleSignal();
      const begun: string[] = [];
      const downloads = startEngineWithLazy(
        () => {},
        idle,
        [item('small', 500_000), item('medium', 600_000)],
        async (items, waitForTurn) => {
          for (const it of items) {
            const turn = waitForTurn(it);
            if (turn) await turn;
            begun.push(it.name);
          }
        },
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(begun).toEqual(['small']);
      signal();
      await downloads;
      expect(begun).toEqual(['small', 'medium']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches the Browser preview runtime images first after idle without replacing the startup transfers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
      const { idle, signal } = firstIdleSignal();
      const preview = [
        item('elastique_x64.23b40000.dll', 5_000_000),
        item('oggio.oggio_x64.24010000.dll', 1_900_000),
        item('elastique_x64.23b40000.wasm', 12_400_000),
        item('oggio.oggio_x64.24010000.wasm', 3_400_000),
      ];
      const begun: string[] = [];
      const downloads = startEngineWithLazy(
        () => {},
        idle,
        [
          item('small', 500_000),
          item('paced', 600_000),
          item('unrelated.dll', 4_000_000),
          item('seed/install/oggio.oggio_x64.dll', 1_900_000),
          ...preview,
        ],
        async (items, waitForTurn) => {
          for (const it of items) {
            const turn = waitForTurn(it);
            if (turn) await turn;
            begun.push(it.name);
          }
        },
      );
      expect(begun).toEqual(['small']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(begun).toEqual(['small', 'paced']);
      signal();
      await downloads;
      expect(begun).toEqual(['small', 'paced', ...names(preview), 'unrelated.dll', 'seed/install/oggio.oggio_x64.dll']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('before the first idle, fewer than two bursts start, however many files there are', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
      const { idle, signal } = firstIdleSignal();
      const begun: string[] = [];
      const downloads = startEngineWithLazy(
        () => {},
        idle,
        Array.from({ length: 10 }, (_, i) => item(`f${i}`, 600_000)),
        async (items, waitForTurn) => {
          for (const it of items) {
            const turn = waitForTurn(it);
            if (turn) await turn;
            begun.push(it.name);
          }
        },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(begun).toEqual(['f0', 'f1', 'f2']);
      signal();
      await downloads;
      expect(begun.length).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps all three forms of an FFmpeg helper out of the startup burst and queues them last after idle', async () => {
    const { idle, signal } = firstIdleSignal();
    // Even an asset small enough for the immediate burst must wait.
    const ffmpeg = [
      item('ffmpeg.swscale-5.38c30000.dll', 100_000),
      item('seed/lift/out-idle1/inputs/install/Shared/ffmpeg/ffmpeg.swscale-5.dll', 100_000),
      item('ffmpeg.swscale-5.38c30000.wasm', 100_000),
    ];
    const preview = item('oggio.oggio_x64.24010000.dll', 2_000_000);
    const regular = item('regular.dll', 100_000);
    const begun: string[] = [];
    const downloads = startEngineWithLazy(
      () => {},
      idle,
      [...ffmpeg, preview, regular],
      async (items, waitForTurn) => {
        for (const it of items) {
          const turn = waitForTurn(it);
          if (turn) await turn;
          begun.push(it.name);
        }
      },
    );
    expect(begun).toEqual([regular.name]);
    signal();
    await downloads;
    expect(begun).toEqual([regular.name, preview.name, ...names(ffmpeg)]);

    // With only FFmpeg assets, the boot still cannot admit the first one.
    const only = firstIdleSignal();
    let turn: Promise<void> | undefined;
    await startEngineWithLazy(
      () => {},
      only.idle,
      ffmpeg,
      async (items, waitForTurn) => {
        turn = waitForTurn(items[0]!);
      },
    );
    expect(turn).toBe(only.idle);
    only.signal();
  });

  it('when no file fits the burst, the first one waits for the first idle (its share is past the window)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
    try {
      const { idle, signal } = firstIdleSignal();
      let turn: Promise<void> | undefined;
      await startEngineWithLazy(
        () => {},
        idle,
        [files[3]!, files[0]!],
        async (items, waitForTurn) => {
          expect(names(items)).toEqual(['dll-d', 'dll-a']);
          turn = waitForTurn(items[0]!);
        },
      );
      expect(turn).toBeInstanceOf(Promise);
      let admitted = false;
      void turn!.then(() => (admitted = true));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(admitted).toBe(false);
      signal();
      await turn;
      expect(admitted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with no lazy file the engine still starts, and nothing begins', async () => {
    const events: string[] = [];
    await startEngineWithLazy(
      () => events.push('start'),
      firstIdleSignal().idle,
      [],
      async () => {
        events.push('begin');
      },
    );
    expect(events).toEqual(['start']);
  });

  it('if the engine does not start, nothing begins', () => {
    const begun: string[][] = [];
    expect(() =>
      startEngineWithLazy(
        () => {
          throw new Error('no engine');
        },
        firstIdleSignal().idle,
        files,
        async (items) => {
          begun.push(names(items));
        },
      ),
    ).toThrow('no engine');
    expect(begun).toEqual([]);
  });
});
