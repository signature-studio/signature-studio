// Issue #2501 (L-035): the background downloads begin with the engine's start, not at its first idle.
// downloadLazy fetches one file after another, so this decides when each file's turn comes. Before the first idle:
// - the smallest files are admitted at once, up to STARTUP_BURST_BYTES (the burst);
// - the files after them are paced: the bytes admitted beyond the burst spread over STARTUP_WINDOW_MS (one more burst's worth per window);
// - a file whose share would reach the end of the window, and every file behind it, waits for the first idle (no timer releases it).
// The Browser preview modules go first in the part of the queue that waits for idle.
// The FFmpeg assets go last and never take part in startup transfers.
// The first idle releases every wait, and nothing is paced after it. Fewer than two bursts start before the first idle.
// If the engine never reaches its first idle, the files that wait are not fetched in the background (an engine read fetches them on demand).
// A file's size counts in full, including a stored copy that is hashed instead of fetched: the hash costs about as much CPU and I/O as the transfer.
const STARTUP_BURST_BYTES = 1 << 20;
const STARTUP_WINDOW_MS = 10_000;

type Sized = { ref: { size: number; path: string } };
type WaitForTurn<T> = (item: T) => Promise<void> | undefined;
// Browser's 5 s preview watchdog includes the first reads of these PE images and WASM modules.
// Fetch only the runtime images, not the unrelocated copies under seed/. LoadLibrary still maps and instantiates them on demand.
const PREVIEW_IMAGE = /^(?:oggio\.oggio_x64|elastique_x64)\.[0-9a-f]+\.(?:dll|wasm)$/i;
// #2649: match the rebased image, lifted code and unrelocated seed emitted for each FFmpeg helper.
const FFMPEG_ASSET = /^(?:ffmpeg\.[^/]+\.[0-9a-f]+\.(?:dll|wasm)|seed\/.*\/shared\/ffmpeg\/ffmpeg\.[^/]+\.dll)$/i;
const shareOf = (bytes: number): number =>
  (Math.max(0, bytes - STARTUP_BURST_BYTES) / STARTUP_BURST_BYTES) * STARTUP_WINDOW_MS;

/** Call startEngine(), then begin() with the queue in its order and the wait for each file's turn. `firstIdle` resolves at the engine's first idle. */
export function startEngineWithLazy<T extends Sized>(
  startEngine: () => void,
  firstIdle: Promise<void>,
  items: readonly T[],
  begin: (items: readonly T[], waitForTurn: WaitForTurn<T>) => Promise<void>,
): Promise<void> {
  startEngine();
  if (items.length === 0) return Promise.resolve();
  const startedAt = performance.now();
  const preview: T[] = [];
  const regular: T[] = [];
  const ffmpeg: T[] = [];
  for (const item of items) {
    const path = item.ref.path;
    (FFMPEG_ASSET.test(path) ? ffmpeg : PREVIEW_IMAGE.test(path) ? preview : regular).push(item);
  }
  const burst = new Set<T>();
  let burstBytes = 0;
  for (const item of regular.toSorted((a, b) => a.ref.size - b.ref.size)) {
    if (burstBytes + item.ref.size > STARTUP_BURST_BYTES) break;
    burst.add(item);
    burstBytes += item.ref.size;
  }
  const rest = regular.filter((item) => !burst.has(item));
  let startupCount = 0;
  let startupBytes = burstBytes;
  for (const item of rest) {
    startupBytes += item.ref.size;
    if (shareOf(startupBytes) >= STARTUP_WINDOW_MS) break;
    startupCount++;
  }
  const idleOnly = new Set([...ffmpeg, ...(preview.length > 0 ? [...preview, ...rest.slice(startupCount)] : [])]);
  const ordered = [...burst, ...rest.slice(0, startupCount), ...preview, ...rest.slice(startupCount), ...ffmpeg];
  let admittedBytes = 0;
  return begin(ordered, (item) => {
    if (idleOnly.has(item)) return firstIdle;
    admittedBytes += item.ref.size;
    const share = shareOf(admittedBytes);
    if (share >= STARTUP_WINDOW_MS) return firstIdle;
    const delay = share - (performance.now() - startedAt);
    if (delay <= 0) return undefined;
    const paced = new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(delay)));
    return Promise.race([paced, firstIdle]);
  });
}
