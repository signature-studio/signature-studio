export interface SummaryAudio {
  status: string;
  ctxState: string | null;
  sampleRate: number | null;
  baseLatencyMs: number | null;
  outputLatencyMs: number | null;
  autoplayPolicy: string | null;
  gestures: number | null;
  resumeAttempts: number | null;
  lastResume: string | null;
  softSinkFrames: number | null;
  underrunQuanta: number | null;
  underrunLast60s: number | null;
  fillMinFrames: number | null;
  playingSeconds: number | null;
  nonSilentQuanta: number | null;
  peak: number | null;
}
export interface SummaryRow {
  t: string;
  remote: string;
  reason: string;
  seq: number;
  sid: string | null;
  v: number;
  kind: string | null;
  bundle: string | null;
  standIn: boolean;
  firstIdleSeconds: number | null;
  updatesPerSecond: number | null;
  updateP95Ms: number | null;
  inputP95Ms: number | null;
  inputP50Ms: number | null;
  inputN: number;
  inputStages: Record<string, number> | null;
  inputBasis: 'answered' | 'answered+late';
  inputAnsweredP95Ms: number | null;
  inputAnsweredP50Ms: number | null;
  inputAnsweredN: number;
  inputLate: { n: number; p50Ms: number | null; p95Ms: number | null } | null;
  inputCounts: { processed: number | null; answered: number | null; late: number | null; noAnswer: number } | null;
  listenerToPutP95Ms: number | null;
  listenerToPutN: number;
  inputDefinition: 'event->rAF' | 'listener->put';
  underruns: number | null;
  audio: SummaryAudio | null;
  cores: number | null;
  memGB: number | null;
  gpu: string | null;
  ua: string | null;
  screen: string | null;
  error: string | null;
  browser: string;
  headless: boolean;
  os: string | null;
  hostKind: string | null;
  hasDisplay: boolean;
  rafHz: number | null;
  rafPeakHz: number | null;
  rafP95Ms: number | null;
  rafMaxMs: number | null;
  rafSlow: number | null;
  rafN: number;
  rafPerSecond: number | null;
  rafOver12p5: number | null;
  canvasFreshRatio: number | null;
  canvasFreshPerSecond: number | null;
  canvasDrawsPerSecond: number | null;
  drawP95Ms: number | null;
  longTasksSinceIdle: number | null;
  slowEvents: number | null;
  hiddenMs: number | null;
  visibleMs: number | null;
  engineHz: number | null;
  hzParam: string | null;
  hzFit: string | null;
  exitReason: string | null;
  exitCode: number | null;
  exitMessage: string | null;
  files: Record<string, unknown> | null;
  assets: SummaryAssetsBlock | null;
  downloadMs: number | null;
  compileDoneMs: number | null;
  softStops: { api: string; n: number; ret?: string }[];
}
export interface SummaryRun {
  records: number;
  real: number;
  standIn: boolean;
  remote: string;
  browser: string;
  headless: boolean;
  os: string | null;
  screen: string | null;
  gpu: string | null;
  machine: string;
  firstIdleSeconds: number | null;
  updatesPerSecond: number | null;
  rafHz: number | null;
  rafPeakHz: number | null;
  rafP95Ms: number | null;
  rafSlow: number | null;
  rafN: number;
  canvasFreshRatio: number | null;
  canvasFreshPerSecond: number | null;
  drawP95Ms: number | null;
  inputP95Ms: number | null;
  inputStages: Record<string, number> | null;
  listenerToPutP95Ms: number | null;
  longTasksSinceIdle: number | null;
  slowEvents: number | null;
  hzFit: string | null;
  hzParam: string | null;
  hasDisplay: boolean;
  lastT: string;
  exitReason: string | null;
  exitCode: number | null;
  exitMessage: string | null;
  ended: boolean;
  files: Record<string, any> | null;
  assets: SummaryAssetsBlock | null;
  downloadMs: number | null;
  compileDoneMs: number | null;
  softStops: { api: string; n: number; ret?: string }[];
}
export interface SummaryGroup {
  machine: string;
  browser: string;
  screen: string;
  runs: number;
  p1: { minSeconds: number | null; medianSeconds: number | null; maxSeconds: number | null; metRuns: number };
  p2: {
    updatesPerSecondMedian: number | null;
    updatesPerSecondMax: number | null;
    rafHzMedian: number | null;
    canvasFreshPerSecondMedian: number | null;
    canvasFreshRatioMedian: number | null;
    slowFrameRatioMedian: number | null;
    rafP95MsMedian: number | null;
    drawP95MsMedian: number | null;
    inputP95MsMin: number | null;
    listenerToPutP95MsMin: number | null;
    inputStages: Record<string, number> | null;
    inputMetRuns: number;
    inputRuns: number;
    longTasksMax: number | null;
    slowEventsMax: number | null;
    metRuns: number;
  };
  hzFits: Record<string, number>;
}
export interface SummaryStop {
  reason: string;
  code: number | null;
  message: string;
  runs: number;
  browsers: string[];
}
export interface SummarySoft {
  api: string;
  runs: number;
  maxCount: number;
  total: number;
}
export interface SummaryFiles {
  runs: number;
  runsWithFiles: number;
  totals: Record<string, number>;
  fail: Record<string, number>;
  byBrowser: {
    browser: string;
    runs: number;
    opens: number;
    pickFolder: number;
    dropFolders: number;
    persistAsked: number;
    persistGranted: number;
    persistDenied: number;
    persistPending: number;
    engineOpen: number;
    engineSave: number;
    failed: number;
  }[];
}
export interface Summary {
  records: number;
  unreadableLines: number[];
  real: number;
  standIn: number;
  rows: SummaryRow[];
  p1: { seconds: number[]; target: number; bestSeconds: number | null };
  p2: {
    updatesPerSecond: number[];
    target: number;
    bestUpdatesPerSecond: number | null;
    inputP95Ms: number[];
    inputTargetMs: number;
    bestInputP95Ms: number | null;
    listenerToPutP95Ms: number[];
  };
  p3: { underruns: number[]; statuses: Record<string, number> };
  stops: SummaryStop[];
  files: SummaryFiles;
  softStops: SummarySoft[];
  assets: SummaryAssets;
  groups: SummaryGroup[];
  runs: SummaryRun[];
}
export const NO_STOP_MESSAGE: string;
export function summarize(text: string): Summary;
export function format(s: Summary, opts?: { machine?: string; rows?: number }): string;
/** decision 0224: the texts of the stored beacon objects, put back into one JSONL log in the order of the records' own time */
export function joinStoredObjects(texts: string[]): string;
export function hzClass(hz: number | null): number | null;
export function machineOf(remote: string, headless: boolean): string;
export function filesTable(runs: SummaryRun[]): SummaryFiles;
/** decision 0220: the beacon's optional `assets` block as the summary keeps it */
export interface SummaryAssetsBlock {
  v: number;
  store: string;
  hash: string;
  items: {
    kind: string;
    origin: string;
    store: string;
    fail: string | null;
    transfer: number | null;
    ms: Record<string, number>;
  }[];
  storage: { usedMiB: number | null; quotaMiB: number | null; persisted: boolean | null } | null;
  clean: Record<string, number> | null;
}
export interface SummaryAssetsRow {
  browser: string;
  class: string;
  runs: number;
  firstIdleSecondsMedian: number | null;
  downloadMsMedian: number | null;
  readMsMedian: number | null;
  hashMsMedian: number | null;
  copyMsMedian: number | null;
  parseMsMedian: number | null;
  transferMiBMedian: number | null;
  hash: string;
  storeFailures: number;
}
export interface SummaryAssets {
  runs: number;
  withBlock: number;
  rows: SummaryAssetsRow[];
  fails: Record<string, number>;
  persisted: number;
  notPersisted: number;
}
export function assetsTable(runs: SummaryRun[]): SummaryAssets;
