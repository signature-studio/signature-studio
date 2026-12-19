// tools/e2e/native-oracle.mjs の型。app/test/unit/native-oracle.test.ts が型検査で読む(実体は .mjs)。

export type Verdict = 'pass' | 'fail' | 'unverified';

export interface Check {
  name: string;
  verdict: Verdict;
  value: number | string | number[] | null | undefined;
  limit: unknown;
  reason: string | null;
}

export interface CompareResult {
  verdict: Verdict;
  checks: Check[];
  metrics: Record<string, unknown> | null;
}

export interface WavData {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  formatTag: number;
  frames: number;
  data: Float32Array[];
}

export interface PngImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface Anomalies {
  blocks: number;
  blockMs: number;
  silentRunMs: number;
  dropouts: number;
  clipRatio: number;
}

export interface StructureDiff {
  path: string;
  kind: 'value' | 'missing' | 'extra' | 'length' | 'type';
  reference: string;
  measured: string;
}

export interface SectionResult {
  kind: 'audio' | 'visual' | 'structure';
  file: string;
  verdict: Verdict;
  reason?: string;
  note?: string;
  checks?: Check[];
  metrics?: Record<string, unknown> | null;
}

export interface CaptureResult {
  id: string;
  operation: string;
  requires: string | null;
  verdict: Verdict;
  sections: SectionResult[];
}

export interface SelfTest {
  name: string;
  expect: Verdict;
  verdict: string;
  failing?: string[];
  ok: boolean;
  error?: string;
}

export interface CheckReport {
  schema: string;
  mode: 'check';
  verdict: Verdict;
  exitCode: number;
  manifest: { file: string; errors: string[]; captures: string[] };
  selfTests: SelfTest[];
  summary: { selfTestsPassed: number; selfTests: number };
}

export interface CompareReport {
  schema: string;
  mode: 'compare';
  verdict: Verdict;
  exitCode: number;
  reference: string;
  measured: string;
  summary: { pass: number; fail: number; unverified: number };
  captures: CaptureResult[];
}

export interface Manifest {
  schema: string;
  failClosed: { unverifiedExitCode: number; message: string };
  tolerances: { audio: Record<string, number>; visual: Record<string, number> };
  captures: Array<{
    id: string;
    operation: string;
    requires?: { project: string };
    audio?: { file: string; tolerance?: Record<string, number> };
    visual?: { file: string; tolerance?: Record<string, number> };
    structure?: { file: string; numeric?: Record<string, number>; ignore?: string[] };
  }>;
}

export const VERDICT: { pass: 'pass'; fail: 'fail'; unverified: 'unverified' };
export const EXIT: { pass: 0; fail: 1; usage: 2; unverified: 3 };
export const MANIFEST_SCHEMA: string;
export const REPORT_SCHEMA: string;
export const DEFAULT_MANIFEST: string;
export const AUDIO_DEFAULTS: Record<string, number>;
export const VISUAL_DEFAULTS: Record<string, number>;

export function parseWav(input: Uint8Array): WavData;
export function encodeWav(
  sampleRate: number,
  channels: Float32Array[],
  format?: 'pcm16' | 'pcm24' | 'pcm32' | 'float32',
): Buffer;
export function fft(re: Float64Array, im: Float64Array): void;
export function estimateLag(
  referenceMono: Float32Array,
  measuredMono: Float32Array,
  windowSamples: number,
  maxLagSamples: number,
): { lag: number; correlation: number; windowStart: number; windowSamples: number; maxLag: number; complete: boolean };
export function spectralDistance(
  a: Float32Array,
  b: Float32Array,
  frameSize?: number,
  silenceFloorDb?: number,
): { distanceDb: number | null; frames: number };
export function audioAnomalies(channels: Float32Array[], sampleRate: number, tol?: Record<string, number>): Anomalies;
export function compareAudio(
  reference: Uint8Array,
  measured: Uint8Array,
  tolerance?: Record<string, number>,
): CompareResult;
export function decodePng(input: Uint8Array): PngImage;
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer;
export function tileStats(
  img: PngImage,
  tileSize: number,
): { cols: number; rows: number; tiles: Array<{ col: number; row: number; y: number; cb: number; cr: number }> };
export function compareVisual(
  reference: Uint8Array,
  measured: Uint8Array,
  tolerance?: Record<string, number>,
): CompareResult;
export function diffStructure(
  reference: unknown,
  measured: unknown,
  options?: { numeric?: Record<string, number>; ignore?: string[] },
): CompareResult;
export function validateManifest(manifest: unknown): string[];
export function loadManifest(file: string): { manifest: Manifest | null; errors: string[] };
export function judgeCapture(
  capture: Manifest['captures'][number],
  referenceDir: string,
  measuredDir: string,
  tolerances: Manifest['tolerances'],
  failClosedMessage?: string,
): CaptureResult;
export function runCompare(input: { manifest: Manifest; referenceDir: string; measuredDir: string }): CompareReport;
export function runCheck(manifestFile?: string): CheckReport;
export function main(argv: string[]): number;
