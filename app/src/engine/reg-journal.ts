// Issue #1383: binary wire format of the virtual registry & profile file records (lift/runtime/ss_reg.h / ss-rt-rust/src/reg.rs).
// HKCU registry ops (1..4) are persisted in /ss/state/hkcu.log via RegJournal.
// User profile file/dir ops (5..7, C:\Users\user\...) are persisted directly as real OPFS files/directories under /Users/user/... (regstore.ts).

export const REG_OP = { key: 1, value: 2, delValue: 3, delKey: 4, filePut: 5, fileDel: 6, dirMake: 7 } as const;

export const PROFILE_OPFS_ROOT: readonly string[] = ['Users', 'user'];
export const PROFILE_STANDARD_DIRS: readonly string[] = ['Desktop', 'Documents', 'Downloads', 'Music'];

export interface RegRecord {
  op: number;
  /** the key's path below HKCU (ops 1..4) or Windows guest path C:\... (ops 5..7) */
  key: string;
  /** the value's name (empty for a key or file record) */
  name: string;
  type: number;
  /** payload bytes (value data for op 2, file content for op 5; empty otherwise) */
  data: Uint8Array;
  /** the record's bytes, as they are kept */
  bytes: Uint8Array;
  /** the offset just after the record */
  end: number;
}

const utf16 = new TextDecoder('utf-16le');

export function isFileOp(op: number): boolean {
  return op === REG_OP.filePut || op === REG_OP.fileDel || op === REG_OP.dirMake;
}

/** Encodes a string as UTF-16LE bytes (no NUL terminator). */
export function encodeUtf16Le(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[2 * i] = c & 0xff;
    out[2 * i + 1] = c >> 8;
  }
  return out;
}

/** Encodes one wire record: u8 op | u32 keyBytes | key | u32 nameBytes | name | u32 type | u32 dataBytes | data. */
export function encodeRecord(op: number, key: string, name: string, type: number, data: Uint8Array): Uint8Array {
  const k = encodeUtf16Le(key);
  const n = encodeUtf16Le(name);
  const body = op === REG_OP.value || op === REG_OP.filePut ? data : new Uint8Array(0);
  const out = new Uint8Array(1 + 4 + k.length + 4 + n.length + 4 + 4 + body.length);
  const dv = new DataView(out.buffer);
  let at = 0;
  out[at++] = op;
  dv.setUint32(at, k.length, true);
  at += 4;
  out.set(k, at);
  at += k.length;
  dv.setUint32(at, n.length, true);
  at += 4;
  out.set(n, at);
  at += n.length;
  dv.setUint32(at, type, true);
  at += 4;
  dv.setUint32(at, body.length, true);
  at += 4;
  out.set(body, at);
  return out;
}

/** Maps a Windows C:\... guest path to OPFS path segments, rejecting traversal and internal /ss or probe paths. */
export function guestPathToOpfsParts(guestPath: string): string[] | null {
  const m = /^[Cc]:[\\/]+(.+)$/.exec(guestPath.trim());
  if (!m) return null;
  const parts = m[1]!.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const top = parts[0]!.toLowerCase();
  if (top === 'ss' || top.startsWith('.ss-probe-')) return null;
  for (const part of parts) {
    if (part === '.' || part === '..') return null;
  }
  return parts;
}

/** Maps OPFS path segments under C: back to a Windows guest path (C:\Users\user\...). */
export function opfsPartsToGuestPath(parts: readonly string[]): string {
  return parts.length === 0 ? 'C:\\' : `C:\\${parts.join('\\')}`;
}

/** where the fields of one record are in the bytes (offsets and lengths; nothing is copied): the record is whole only when every length fits */
interface RecordSpan {
  op: number;
  keyAt: number;
  keyLen: number;
  nameAt: number;
  nameLen: number;
  type: number;
  dataAt: number;
  dataLen: number;
  end: number;
}

function recordSpan(b: Uint8Array, at: number): RecordSpan | null {
  let p = at;
  const u32 = (): number | null => {
    if (p + 4 > b.length) return null;
    const v = (b[p] ?? 0) | ((b[p + 1] ?? 0) << 8) | ((b[p + 2] ?? 0) << 16) | ((b[p + 3] ?? 0) << 24);
    p += 4;
    return v >>> 0;
  };
  const op = b[p];
  if (op === undefined || op < REG_OP.key || op > REG_OP.dirMake) return null;
  p++;
  const kl = u32();
  if (kl === null || kl % 2 !== 0 || p + kl > b.length) return null;
  const keyAt = p;
  p += kl;
  const nl = u32();
  if (nl === null || nl % 2 !== 0 || p + nl > b.length) return null;
  const nameAt = p;
  p += nl;
  const type = u32();
  if (type === null) return null;
  const dl = u32();
  if (dl === null || p + dl > b.length || (dl > 0 && op !== REG_OP.value && op !== REG_OP.filePut)) return null;
  const dataAt = p;
  p += dl;
  return { op, keyAt, keyLen: kl, nameAt, nameLen: nl, type, dataAt, dataLen: dl, end: p };
}

/** the record at `at`, or null when the bytes there are not a whole record */
export function parseRecord(b: Uint8Array, at = 0): RegRecord | null {
  const s = recordSpan(b, at);
  if (s === null) return null;
  return {
    op: s.op,
    key: utf16.decode(b.slice(s.keyAt, s.keyAt + s.keyLen)),
    name: utf16.decode(b.slice(s.nameAt, s.nameAt + s.nameLen)),
    type: s.type,
    data: s.dataLen > 0 ? b.slice(s.dataAt, s.dataAt + s.dataLen) : new Uint8Array(0),
    bytes: b.slice(at, s.end),
    end: s.end,
  };
}

/** the number of whole records in `buf` (a journal image: its records one after another; a record cut short at the end is not counted). It walks the lengths only: the start-up restore counts the whole saved registry with it (worker.ts). */
export function countRecords(buf: Uint8Array): number {
  let at = 0,
    n = 0;
  let s = recordSpan(buf, at);
  while (s !== null) {
    n++;
    at = s.end;
    s = recordSpan(buf, at);
  }
  return n;
}

const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const keyId = (key: string): string => `k\u0000${fold(key)}`;
const valueId = (key: string, name: string): string => `v\u0000${fold(key)}\u0000${fold(name)}`;

export class RegJournal {
  private readonly live = new Map<string, Uint8Array>();
  private size = 0;

  /** the bytes of the live HKCU registry records */
  get liveBytes(): number {
    return this.size;
  }

  /** the records of `buf`, in order; a record cut short at the end is left out (`dropped`: trailing bytes left out; `skipped`: non-HKCU file op records ignored) */
  load(buf: Uint8Array): { records: number; dropped: number; skipped: number } {
    let at = 0,
      records = 0,
      skipped = 0;
    while (at < buf.length) {
      const r = parseRecord(buf, at);
      if (r === null) break;
      if (isFileOp(r.op)) {
        skipped++;
      } else {
        this.add(r);
        records++;
      }
      at = r.end;
    }
    return { records, dropped: buf.length - at, skipped };
  }

  /** one HKCU registry record (a change, in the order it happened); file ops (5..7) live directly in OPFS */
  add(r: RegRecord): void {
    if (isFileOp(r.op)) return;
    if (r.op === REG_OP.key) {
      this.set(keyId(r.key), r.bytes);
    } else if (r.op === REG_OP.value || r.op === REG_OP.delValue) {
      this.set(valueId(r.key, r.name), r.bytes);
    } else {
      // the key and what is under it leave the live set; the deletion of the key itself stays as a record
      const k = fold(r.key),
        own = keyId(r.key);
      const under = [`k\u0000${k}\\`, `v\u0000${k}\\`, `v\u0000${k}\u0000`];
      for (const id of Array.from(this.live.keys())) {
        if (id === own || under.some((p) => id.startsWith(p))) this.delete(id);
      }
      this.set(own, r.bytes);
    }
  }

  /** the live records in the order of their first appearance: replayed, they make the same tree */
  image(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const b of this.live.values()) {
      out.set(b, at);
      at += b.length;
    }
    return out;
  }

  /** replaces in place: a key or value keeps the place of its first record (the registry lists keys in the order they were made) */
  private set(id: string, bytes: Uint8Array): void {
    const old = this.live.get(id);
    if (old !== undefined) this.size -= old.length;
    this.live.set(id, bytes);
    this.size += bytes.length;
  }

  private delete(id: string): void {
    const old = this.live.get(id);
    if (old === undefined) return;
    this.live.delete(id);
    this.size -= old.length;
  }
}
