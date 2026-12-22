export const FPS_SAMPLE_MS = 3000;

/** Page rAF intervals per second, using the actual elapsed time of one burst. */
export function sampledFrameRate(intervals: number, elapsedMs: number): number | null {
  return elapsedMs >= FPS_SAMPLE_MS ? Math.round((1000 * intervals) / elapsedMs) : null;
}
