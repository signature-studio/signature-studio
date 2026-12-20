// Reads an NSIS 3 installer in place (no temporary file): its header (the script, LZMA-compressed after the first header) and the streams of its files.
// The same reading as tools/extract_nsis2.py (read_header, parse_blocks, extract_files, stream_file); the script decoding is in nsis-script.mjs.
import fs from 'node:fs';
import { lzmaDecode } from './lzma1.mjs';

const MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from('NullsoftInst')]);

// 命令番号の分類表（#2450 の登録変数の解決が使う）。表に無い番号は unknown とし、呼び出し側は移動し得る・変数を書き得るものとして打ち切る。
// 出典: spec/nsis-fileform-opcodes.tsv（NSIS 3.13、NSIS-Dev/nsis タグ v313 の Source/exehead/fileform.h の enum、sha256 750f008f…）と、
// 同じタグの Source/exehead/exec.c（sha256 677f7275…、ExecuteEntry の switch）。行末の exec.c:行番号は、その命令の実装の範囲。
// 区分: a = 移動せず、登録変数（$0〜$9・$R0〜$R9）も書かない（1..20 のみ）。
//       b = 移動先（goto・条件付き移動・呼び出し・戻り）を持つ。targets は移動先になるオペランド番号（entry の offsets[k]、k は 0 始まり、MAX_ENTRY_OFFSETS = 6）。
//           移動先がオペランドに無い物は transfer で示す（return = 呼び出し元へ戻る、stop = 停止）。
//       c = 登録変数を書き得る。
// 21 以上は確定しない。標準 NSIS 3.13 の EW_ASSIGNVAR は 25 だが、FL インストーラの既存定数は OP_ASSIGNVAR = 27 で一致しない。
// 1..20 のうち 11・20 は既存コード（nsis-script.mjs:66-67）が FL インストーラで動作させている。それ以外は標準 3.13 に基づき、FL の実インストーラでは未確認。
export const EW_EXTRACTFILE = 20;

export const OPCODE_TABLE = Object.freeze([
  { number: 1, name: 'EW_RET', cls: 'b', transfer: 'return', targets: [] }, // exec.c:84（ExecuteCodeSegment が 0 で戻る）
  { number: 2, name: 'EW_NOP', cls: 'b', transfer: 'jump', targets: [0] }, // exec.c:285-287（return parm0）
  { number: 3, name: 'EW_ABORT', cls: 'b', transfer: 'stop', targets: [] }, // exec.c:288-293（parm0 は状態文字列）
  { number: 4, name: 'EW_QUIT', cls: 'b', transfer: 'stop', targets: [] }, // exec.c:294-297
  { number: 5, name: 'EW_CALL', cls: 'b', transfer: 'call', targets: [0] }, // exec.c:298-303
  { number: 6, name: 'EW_UPDATETEXT', cls: 'a' }, // exec.c:304-307
  { number: 7, name: 'EW_SLEEP', cls: 'a' }, // exec.c:308-314
  { number: 8, name: 'EW_BRINGTOFRONT', cls: 'a' }, // exec.c:316-319
  { number: 9, name: 'EW_CHDETAILSVIEW', cls: 'a' }, // exec.c:352-355
  { number: 10, name: 'EW_SETFILEATTRIBUTES', cls: 'a' }, // exec.c:357-367
  { number: 11, name: 'EW_CREATEDIR', cls: 'a' }, // exec.c:368-420（変えるのは $OUTDIR で、登録変数ではない）
  { number: 12, name: 'EW_IFFILEEXISTS', cls: 'b', transfer: 'branch', targets: [1, 2] }, // exec.c:421-431
  { number: 13, name: 'EW_SETFLAG', cls: 'a' }, // exec.c:321-341（変えるのは g_exec_flags）
  { number: 14, name: 'EW_IFFLAG', cls: 'b', transfer: 'branch', targets: [0, 1] }, // exec.c:342-347
  { number: 15, name: 'EW_GETFLAG', cls: 'c' }, // exec.c:348-350（書込先は var0 = $parm0、exec.c:266）
  { number: 16, name: 'EW_RENAME', cls: 'a' }, // exec.c:433-464
  { number: 17, name: 'EW_GETFULLPATHNAME', cls: 'c' }, // exec.c:466-491（書込先は var1、exec.c:267・469）
  { number: 18, name: 'EW_SEARCHPATH', cls: 'c' }, // exec.c:492-503（書込先は var0、exec.c:495）
  { number: 19, name: 'EW_GETTEMPFILENAME', cls: 'c' }, // exec.c:504-510（書込先は var0、exec.c:506）
  { number: EW_EXTRACTFILE, name: 'EW_EXTRACTFILE', cls: 'a' }, // exec.c:513-608（失敗経路で $0 を一時的に書くが、exec.c:556-559 で戻す。正味では変えない）
  // FL インストーラの既存定数（nsis-script.mjs:68、tools/installer-files.mjs:25）。標準 3.13 の 27 は EW_READENVSTR（exec.c:699-712 が var0 に書く）で、
  // 代入の EW_ASSIGNVAR は標準では 25（exec.c:658-682 が var0 に書く）。どちらの番号体系でも変数を書くので区分 c。
  { number: 27, name: 'OP_ASSIGNVAR', cls: 'c' },
]);

const OPCODE_BY_NUMBER = new Map(OPCODE_TABLE.map((r) => [r.number, r]));

/** the row of the opcode table for the number n; a number not in the table gives cls 'unknown' (fail-closed) */
export function classifyOpcode(n) {
  return OPCODE_BY_NUMBER.get(n) ?? { number: n, name: null, cls: 'unknown' };
}

export class Installer {
  constructor(file) {
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
  }

  read(pos, n) {
    const b = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = fs.readSync(this.fd, b, got, n - got, pos + got);
      if (r === 0) throw new Error(`unexpected end of the installer at ${pos + got}`);
      got += r;
    }
    return b;
  }

  close() {
    fs.closeSync(this.fd);
  }
}

function findFirstHeader(inst) {
  const chunk = 1 << 24;
  let pos = 0,
    prev = Buffer.alloc(0);
  while (pos < inst.size) {
    const b = inst.read(pos, Math.min(chunk, inst.size - pos));
    const d = Buffer.concat([prev, b]);
    const i = d.indexOf(MAGIC);
    if (i >= 0) return pos - prev.length + i - 4;
    prev = d.subarray(Math.max(0, d.length - (MAGIC.length - 1)));
    pos += b.length;
  }
  throw new Error('NSIS firstheader signature not found');
}

/** the decompressed header (the script) and the offsets of the installer: { hdr, info } */
export function readHeader(inst) {
  const fhOff = findFirstHeader(inst);
  const fh = inst.read(fhOff, 28);
  const infHdrLen = fh.readUInt32LE(20),
    totalLen = fh.readUInt32LE(24);
  let pos = fhOff + 28,
    skipped = 0;
  while (inst.read(pos, 4).readUInt32LE(0) === 0) {
    pos += 4;
    skipped += 4;
    if (skipped > 64) throw new Error('too much zero padding after firstheader');
  }
  const word = inst.read(pos, 4).readUInt32LE(0);
  if (word >>> 31 === 0) throw new Error(`header is not LZMA-compressed (word=${word.toString(16)})`);
  const clen = word & 0x7fffffff;
  const hdr = lzmaDecode(inst.read(pos + 4, 5), inst.read(pos + 9, clen - 5), infHdrLen);
  if (hdr.length !== infHdrLen) throw new Error(`header inflated to ${hdr.length}, expected ${infHdrLen}`);
  const info = { fhOff, skipped, clen, infHdrLen, totalLen, dataStart: pos + 4 + clen };
  return { hdr, info };
}

export function parseBlocks(hdr) {
  const flags = hdr.readUInt32LE(0);
  const blocks = [];
  for (let i = 0; i < 8; i++) blocks.push([hdr.readUInt32LE(4 + 8 * i), hdr.readUInt32LE(8 + 8 * i)]);
  return { flags, blocks };
}

export function entrySize(blocks) {
  const [off, num] = blocks[2];
  const span = blocks[3][0] - off;
  if (num === 0 || span % num) throw new Error(`cannot derive entry size: span=${span} num=${num}`);
  return span / num;
}

/** the string of the Unicode string table at index idx, with the two-unit escapes of the extractor (tools/extract_nsis2.py read_string) */
export function readString(hdr, stringsOff, idx) {
  let pos = stringsOff + idx * 2;
  let out = '';
  for (;;) {
    const u = hdr.readUInt16LE(pos);
    pos += 2;
    if (u === 0) break;
    if (u === 0xe000) {
      out += String.fromCharCode(hdr.readUInt16LE(pos));
      pos += 2;
    } else if (u === 0xe001 || u === 0xe002 || u === 0xe003) {
      pos += 2;
      out += `<${u.toString(16).toUpperCase()}>`;
    } else {
      out += String.fromCharCode(u);
    }
  }
  return out;
}

/** [entry number, file name, stream offset] of every EXTRACTFILE entry of the script */
export function extractFiles(hdr, blocks) {
  const stringsOff = blocks[3][0];
  const [off, num] = blocks[2];
  const es = entrySize(blocks);
  const rows = [];
  for (let i = 0; i < num; i++) {
    const at = off + i * es;
    if (hdr.readInt32LE(at) === EW_EXTRACTFILE) {
      rows.push([i, readString(hdr, stringsOff, hdr.readInt32LE(at + 8)), hdr.readUInt32LE(at + 12)]);
    }
  }
  return rows;
}

/** the bytes of the file whose stream is at `offset` (from dataStart): stored, or LZMA1 */
export function streamFile(inst, dataStart, offset) {
  const word = inst.read(dataStart + offset, 4).readUInt32LE(0);
  const clen = word & 0x7fffffff;
  if (word >>> 31 === 0) return inst.read(dataStart + offset + 4, clen);
  return lzmaDecode(inst.read(dataStart + offset + 4, 5), inst.read(dataStart + offset + 9, clen - 5));
}
