export interface WasmFrame {
  index: number;
  offset: number;
}

export type CallSite =
  | { kind: 'import'; module: string; field: string }
  | { kind: 'local'; index: number }
  | { kind: 'other'; opcode: number };

export function resolveCallSite(bytes: Uint8Array, offset: number): CallSite;
export function parseWasmFrame(frame: unknown): WasmFrame | undefined;
