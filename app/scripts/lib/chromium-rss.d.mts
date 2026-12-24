export type ChromiumProcessKind = 'browser' | 'renderer' | 'gpu' | 'utility' | 'zygote' | 'other';

export interface SmapsRollup {
  rssKiB: number;
  pssKiB: number | null;
  anonymousKiB: number | null;
  privateDirtyKiB: number | null;
}

export interface ProcessSample {
  pid: number;
  type: ChromiumProcessKind;
  rssKiB: number;
  pssKiB: number | null;
  anonymousKiB: number | null;
  privateDirtyKiB: number | null;
}

export interface SampleTotals {
  rssMb: number | null;
  pssMb: number | null;
  anonymousMb: number | null;
  privateDirtyMb: number | null;
  processCount: number;
  byType: Record<string, { count: number; rssMb: number | null; pssMb: number | null }>;
}

export function parseSmapsRollup(text: string | null): SmapsRollup | null;
export function chromiumProcessType(cmdline: string | null): ChromiumProcessKind;
export function listProcessTree(rootPid: number, procRoot?: string): number[];
export function readProcessSample(pid: number, procRoot?: string): ProcessSample | null;
export function chromiumRootPid(pids: number[], procRoot?: string): number | null;
export function summarizeSamples(samples: ProcessSample[]): SampleTotals;
