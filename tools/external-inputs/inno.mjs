// Reads the files of an Inno Setup installer in place (no program is run): the offset table in the loader, the setup data (the header and the file entries in the first
// compressed block, the file locations in the second), and the file data in the embedded slice, decoded and checked by the hash of each file.
// Two layouts are read. Inno Setup 6.7.0: 64-bit offsets, SHA-256 per file, LZMA2 file data (Projects/Src/Shared.Struct.pas, Setup.MainFunc.pas,
// Compression.Base.pas and Setup.FileExtractor.pas at tag is-6_7_0). Inno Setup 6.1.0: 32-bit offsets, SHA-1 per file, LZMA1 or LZMA2 file data
// (Projects/Struct.pas at tag is-6_1_0, and the header order of innoextract 1.9's setup/header.cpp). Both keep the CRC32 per 4096-byte chunk of the blocks
// and the CALL/JMP transform of Compression.Base.pas.
import crypto from 'node:crypto';
import { lzmaDecode } from '../../app/scripts/lib/lzma1.mjs';
import { lzma2Decode } from './lzma2.mjs';

const OFFSET_TABLE_ID = Buffer.from([0x72, 0x44, 0x6c, 0x50, 0x74, 0x53, 0xcd, 0xe6, 0xd7, 0x7b, 0x0b, 0x2a]);
const SETUP_IDS = { 1: 'Inno Setup Setup Data (6.1.0) (u)', 2: 'Inno Setup Setup Data (6.7.0)' };
const VERSIONS = { 1: '6.1.0', 2: '6.7.0' };
const ZLIB_ID = Buffer.from('zlb\x1a', 'latin1');
const CHUNK = 4096;
const CMP_LZMA = 3;
const CMP_LZMA2 = 4;
const LOCATION_SIZE_67 = 89;
const LOCATION_SIZE_61 = 74;
const FLAG_CALL_INSTRUCTION_OPTIMIZED_67 = 4;
const FLAG_CHUNK_COMPRESSED_67 = 16;
const FLAG_CALL_INSTRUCTION_OPTIMIZED_61 = 16;
const FLAG_CHUNK_COMPRESSED_61 = 128;
const OPTION_ENCRYPTION_USED_61 = 36;

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    t[i] = c;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** the data of a compressed block: its chunks are [CRC32 4 bytes][at most 4096 bytes], the CRC of each checked */
function unchunk(buf, start, total) {
  const parts = [];
  let q = start, left = total;
  while (left > 0) {
    if (left < 5) throw new Error('Inno: a compressed block is cut short');
    const crc = buf.readUInt32LE(q);
    q += 4;
    left -= 4;
    const len = Math.min(left, CHUNK);
    const data = buf.subarray(q, q + len);
    if (crc32(data) !== crc) throw new Error('Inno: a compressed block chunk fails its CRC32');
    parts.push(data);
    q += len;
    left -= len;
  }
  return Buffer.concat(parts);
}

/**
 * a compressed block at `at` (CRC32, stored size, compressed flag, then the chunks): the decoded bytes and the offset after it. The stored size is 8 bytes in
 * 6.7.0 and 4 bytes in 6.1.0 (sizeBytes); the CRC32 covers the size and the flag.
 */
function readBlock(buf, at, sizeBytes) {
  const headLen = sizeBytes + 1;
  const head = buf.subarray(at + 4, at + 4 + headLen);
  if (crc32(head) !== buf.readUInt32LE(at)) throw new Error('Inno: a compressed block header fails its CRC32');
  const stored = sizeBytes === 8 ? Number(buf.readBigUInt64LE(at + 4)) : buf.readUInt32LE(at + 4);
  const compressed = head[sizeBytes] === 1;
  const body = unchunk(buf, at + 4 + headLen, stored);
  const data = compressed ? lzmaDecode(body.subarray(0, 5), body.subarray(5)) : body;
  return { data, next: at + 4 + headLen + stored };
}

class Cursor {
  constructor(buf) {
    this.buf = buf;
    this.p = 0;
  }

  text(enc) {
    const n = this.buf.readUInt32LE(this.p);
    this.p += 4;
    const s = this.buf.toString(enc, this.p, this.p + n);
    this.p += n;
    return s;
  }

  skip(n) {
    this.p += n;
  }

  int() {
    const v = this.buf.readInt32LE(this.p);
    this.p += 4;
    return v;
  }
}

/**
 * The entries that the file extraction needs (6.7.0). Each record is its strings (UTF-16 as Unicode strings, bytes as AnsiStrings; each with a
 * 4-byte length), then its fixed part, whose size is the 32-bit Delphi size of the packed record minus the pointers of its strings.
 */
function readEntries67(h) {
  const c = new Cursor(h);
  for (let i = 0; i < 39; i++) c.text('utf16le');
  for (let i = 0; i < 4; i++) c.text('latin1');
  const counts = [];
  for (let i = 0; i < 17; i++) counts.push(c.int());
  const [numLang, numMsg, numPerm, numType, numComp, numTask, numDir, numISSig, numFile, numLoc] = counts;
  c.skip(69 + 6);
  const compressMethod = h[c.p];
  c.skip(1 + 2 + 8 + 8);
  for (let i = 0; i < numLang; i++) {
    for (let k = 0; k < 4; k++) c.text('utf16le');
    for (let k = 0; k < 4; k++) c.text('latin1');
    c.skip(19);
  }
  for (let i = 0; i < numMsg; i++) {
    c.text('utf16le');
    c.text('utf16le');
    c.skip(4);
  }
  for (let i = 0; i < numPerm; i++) c.text('latin1');
  for (let i = 0; i < numType; i++) {
    for (let k = 0; k < 4; k++) c.text('utf16le');
    c.skip(30);
  }
  for (let i = 0; i < numComp; i++) {
    for (let k = 0; k < 5; k++) c.text('utf16le');
    c.skip(39);
  }
  for (let i = 0; i < numTask; i++) {
    for (let k = 0; k < 6; k++) c.text('utf16le');
    c.skip(23);
  }
  for (let i = 0; i < numDir; i++) {
    for (let k = 0; k < 7; k++) c.text('utf16le');
    c.skip(27);
  }
  for (let i = 0; i < numISSig; i++) for (let k = 0; k < 3; k++) c.text('utf16le');
  const files = [];
  for (let i = 0; i < numFile; i++) {
    const dest = [];
    for (let k = 0; k < 15; k++) dest.push(c.text('utf16le'));
    c.text('latin1');
    c.skip(33 + 20);
    const loc = c.int();
    c.skip(4 + 8 + 2 + 8 + 1);
    files.push({ source: dest[0], dest: dest[1], loc });
  }
  return { compressMethod, numLoc, files };
}

/**
 * The entries that the file extraction needs (6.1.0, Projects/Struct.pas): 30 strings and 4 AnsiStrings in the header, then 16 counts, then the fixed part of
 * the header (103 bytes: CompressMethod at 84, the Options set of 6 bytes at 97, so that the first entries start at 103), and the entries of the same kinds as in 6.7.0.
 */
function readEntries61(h) {
  const c = new Cursor(h);
  for (let i = 0; i < 30; i++) c.text('utf16le');
  for (let i = 0; i < 4; i++) c.text('latin1');
  const counts = [];
  for (let i = 0; i < 16; i++) counts.push(c.int());
  const [numLang, numMsg, numPerm, numType, numComp, numTask, numDir, numFile, numLoc] = counts;
  const fixed = c.p;
  const compressMethod = h[fixed + 84];
  const encryptionUsed = (h[fixed + 97 + (OPTION_ENCRYPTION_USED_61 >> 3)] >> (OPTION_ENCRYPTION_USED_61 & 7)) & 1;
  c.skip(103);
  for (let i = 0; i < numLang; i++) {
    for (let k = 0; k < 6; k++) c.text('utf16le');
    for (let k = 0; k < 4; k++) c.text('latin1');
    c.skip(21);
  }
  for (let i = 0; i < numMsg; i++) {
    c.text('utf16le');
    c.text('utf16le');
    c.skip(4);
  }
  for (let i = 0; i < numPerm; i++) c.text('latin1');
  for (let i = 0; i < numType; i++) {
    for (let k = 0; k < 4; k++) c.text('utf16le');
    c.skip(30);
  }
  for (let i = 0; i < numComp; i++) {
    for (let k = 0; k < 5; k++) c.text('utf16le');
    c.skip(42);
  }
  for (let i = 0; i < numTask; i++) {
    for (let k = 0; k < 6; k++) c.text('utf16le');
    c.skip(26);
  }
  for (let i = 0; i < numDir; i++) {
    for (let k = 0; k < 7; k++) c.text('utf16le');
    c.skip(27);
  }
  const files = [];
  for (let i = 0; i < numFile; i++) {
    const dest = [];
    for (let k = 0; k < 10; k++) dest.push(c.text('utf16le'));
    c.skip(20);
    const loc = c.int();
    c.skip(4 + 8 + 2 + 4 + 1);
    files.push({ source: dest[0], dest: dest[1], loc });
  }
  return { compressMethod, numLoc, files, encryptionUsed };
}

/** undoes the CALL/JMP transform of Compression.Base.pas (TransformCallInstructions), in pieces of 65536 bytes as Setup.FileExtractor.pas does */
function untransformCalls(buf) {
  for (let base = 0; base < buf.length; base += 65536) {
    const end = Math.min(base + 65536, buf.length);
    const size = end - base;
    if (size < 5) continue;
    const lim = size - 4;
    let i = 0;
    while (i < lim) {
      if (buf[base + i] === 0xe8 || buf[base + i] === 0xe9) {
        i++;
        const hi = base + i + 3;
        if (buf[hi] === 0 || buf[hi] === 0xff) {
          const addr = (base + i + 4) & 0xffffff;
          let rel = buf[base + i] | (buf[base + i + 1] << 8) | (buf[base + i + 2] << 16);
          rel = (rel - addr) >>> 0;
          if (rel & 0x800000) buf[hi] = ~buf[hi] & 0xff;
          buf[base + i] = rel & 0xff;
          buf[base + i + 1] = (rel >>> 8) & 0xff;
          buf[base + i + 2] = (rel >>> 16) & 0xff;
        }
        i += 4;
      } else {
        i++;
      }
    }
  }
}

/** the offset table of the loader: the first copy of the ID whose version and CRC32 are right (the ID may also be in the code) */
function findOffsetTable(buf) {
  let from = 0;
  for (;;) {
    const at = buf.indexOf(OFFSET_TABLE_ID, from);
    if (at < 0 || at + 64 > buf.length) throw new Error('Inno: no offset table (not an Inno Setup loader)');
    const version = buf.readUInt32LE(at + 12);
    if (version === 2 && crc32(buf.subarray(at, at + 60)) === buf.readUInt32LE(at + 60)) {
      return { version, offset0: Number(buf.readBigInt64LE(at + 40)), offset1: Number(buf.readBigInt64LE(at + 48)) };
    }
    if (version === 1 && crc32(buf.subarray(at, at + 40)) === buf.readUInt32LE(at + 40)) {
      return { version, offset0: buf.readUInt32LE(at + 32), offset1: buf.readUInt32LE(at + 36) };
    }
    from = at + 1;
  }
}

/** the version of the Inno Setup installer `buf` ('6.7.0' or '6.1.0'), by its offset table and its setup data ID. Throws for any other version. */
export function innoVersion(buf) {
  const table = findOffsetTable(buf);
  const id = SETUP_IDS[table.version];
  if (!id || buf.toString('latin1', table.offset0, table.offset0 + id.length) !== id) throw new Error('Inno: setup data is not Inno Setup 6.7.0 or 6.1.0');
  return VERSIONS[table.version];
}

/** the 6.7.0 setup data: the locations as { firstSlice, lastSlice, startOffset, chunkSuboffset, originalSize, chunkCompressedSize, hash, flags } */
function setupData67(buf, offset0) {
  const encHdr = buf.subarray(offset0 + 68, offset0 + 68 + 49);
  if (crc32(encHdr) !== buf.readUInt32LE(offset0 + 64)) throw new Error('Inno: the encryption header fails its CRC32');
  if (encHdr[0] !== 0) throw new Error('Inno: the installer is encrypted (not supported)');
  const b1 = readBlock(buf, offset0 + 117, 8);
  const { compressMethod, numLoc, files } = readEntries67(b1.data);
  if (compressMethod !== CMP_LZMA2) throw new Error(`Inno: compression ${compressMethod} is not LZMA2 (not supported)`);
  const b2 = readBlock(buf, b1.next, 8);
  if (b2.data.length !== numLoc * LOCATION_SIZE_67) throw new Error('Inno: the file locations are not as long as their count');
  const locs = [];
  for (let i = 0; i < numLoc; i++) {
    const q = i * LOCATION_SIZE_67, d = b2.data;
    const flags = d[q + 88];
    locs.push({
      firstSlice: d.readInt32LE(q), lastSlice: d.readInt32LE(q + 4),
      startOffset: Number(d.readBigInt64LE(q + 8)), chunkSuboffset: Number(d.readBigInt64LE(q + 16)),
      originalSize: Number(d.readBigInt64LE(q + 24)), chunkCompressedSize: Number(d.readBigInt64LE(q + 32)),
      hash: { algorithm: 'sha256', hex: d.subarray(q + 40, q + 72).toString('hex') },
      flags: { callOptimized: (flags & FLAG_CALL_INSTRUCTION_OPTIMIZED_67) !== 0, chunkCompressed: (flags & FLAG_CHUNK_COMPRESSED_67) !== 0 },
    });
  }
  return { compressMethod, files, locs };
}

/** the 6.1.0 setup data: the same shape as setupData67. The stored size of a block is 4 bytes; the hash of a location is a SHA-1. */
function setupData61(buf, offset0) {
  const b1 = readBlock(buf, offset0 + 64, 4);
  const { compressMethod, numLoc, files, encryptionUsed } = readEntries61(b1.data);
  if (encryptionUsed) throw new Error('Inno: the installer is encrypted (not supported)');
  if (compressMethod !== CMP_LZMA && compressMethod !== CMP_LZMA2) throw new Error(`Inno: compression ${compressMethod} is not LZMA (not supported)`);
  const b2 = readBlock(buf, b1.next, 4);
  if (b2.data.length !== numLoc * LOCATION_SIZE_61) throw new Error('Inno: the file locations are not as long as their count');
  const locs = [];
  for (let i = 0; i < numLoc; i++) {
    const q = i * LOCATION_SIZE_61, d = b2.data;
    const flags = d[q + 72];
    if (flags & 0x40) throw new Error('Inno: a file chunk is encrypted (not supported)');
    locs.push({
      firstSlice: d.readInt32LE(q), lastSlice: d.readInt32LE(q + 4),
      startOffset: d.readInt32LE(q + 8), chunkSuboffset: Number(d.readBigInt64LE(q + 12)),
      originalSize: Number(d.readBigInt64LE(q + 20)), chunkCompressedSize: Number(d.readBigInt64LE(q + 28)),
      hash: { algorithm: 'sha1', hex: d.subarray(q + 36, q + 56).toString('hex') },
      flags: { callOptimized: (flags & 0x10) !== 0, chunkCompressed: (flags & 0x80) !== 0 },
    });
  }
  return { compressMethod, files, locs };
}

/**
 * The files of the Inno Setup installer `buf`: [{ dest, data }], dest as the installer names it (with its {constant} prefix), data checked by the hash of
 * the file entry (SHA-256 in 6.7.0, SHA-1 in 6.1.0). `want(dest)` picks the files to decode (all by default); the others are not decoded.
 * Throws when the installer is neither layout, is encrypted, uses a slice file, or fails a check.
 */
export function innoFiles(buf, want = () => true) {
  const table = findOffsetTable(buf);
  if (table.offset1 === 0) throw new Error('Inno: the file data is in separate slice files (not supported)');
  const id = SETUP_IDS[table.version];
  if (!id || buf.toString('latin1', table.offset0, table.offset0 + id.length) !== id) throw new Error('Inno: setup data is not Inno Setup 6.7.0 or 6.1.0');
  const setup = table.version === 2 ? setupData67(buf, table.offset0) : setupData61(buf, table.offset0);
  const { compressMethod, locs } = setup;
  const offset1 = table.offset1;

  const chunks = new Map();
  const chunkOf = (loc) => {
    const key = `${loc.firstSlice}:${loc.startOffset}`;
    if (chunks.has(key)) return chunks.get(key);
    if (loc.firstSlice !== 0 || loc.lastSlice !== 0) throw new Error('Inno: a file across slices (not supported)');
    const p = offset1 + loc.startOffset;
    if (!buf.subarray(p, p + 4).equals(ZLIB_ID)) throw new Error('Inno: a chunk does not start with its CompID');
    const body = buf.subarray(p + 4, p + 4 + loc.chunkCompressedSize);
    let data = body;
    if (loc.flags.chunkCompressed) {
      data = compressMethod === CMP_LZMA2 ? lzma2Decode(body) : lzmaDecode(body.subarray(0, 5), body.subarray(5));
    }
    chunks.set(key, data);
    return data;
  };

  return setup.files.filter((f) => f.loc >= 0 && want(f.dest)).map((f) => {
    const loc = locs[f.loc];
    if (!loc) throw new Error(`Inno: the file ${f.dest} has no location`);
    const chunk = chunkOf(loc);
    if (loc.chunkSuboffset + loc.originalSize > chunk.length) throw new Error(`Inno: the chunk is shorter than the file ${f.dest}`);
    const data = Buffer.from(chunk.subarray(loc.chunkSuboffset, loc.chunkSuboffset + loc.originalSize));
    if (loc.flags.callOptimized) untransformCalls(data);
    if (crypto.createHash(loc.hash.algorithm).update(data).digest('hex') !== loc.hash.hex) throw new Error(`Inno: ${f.dest} fails its ${loc.hash.algorithm.toUpperCase()}`);
    return { dest: f.dest, data };
  });
}
