// Reads the files of an Inno Setup installer in place (no program is run): the offset table in the loader, the setup data (the header and the file entries in the first
// compressed block, the file locations in the second), and the file data in the embedded slice, decoded and checked by the hash of each file.
// Inno Setup 6.7.0: 64-bit offsets, SHA-256 per file, LZMA2 file data (Projects/Src/Shared.Struct.pas, Setup.MainFunc.pas,
// Compression.Base.pas and Setup.FileExtractor.pas at tag is-6_7_0). Inno Setup 6.4.2: 32-bit offsets, 33 header strings, SHA-256 per file (tag is-6_4_2).
// Inno Setup 6.4.2-xxhash: 64-bit offset table (56 bytes, Version = 1) and 4096-byte block chunks checked by XXH32, 33 header strings with a 64-byte KDF salt
// (161-byte fixed header), reordered CompressMethod (cmFastLZMA2=0, cmLZMA=1, cmLZMA2=2, cmZip=3, cmBzip=4, cmStored=5), and 71-byte file locations checked by
// little-endian XXH3-128. Inno Setup 6.4.0.1: 32-bit offsets, SHA-256 per file (Projects/Src/Shared.Struct.pas at tag is-6_4_0). Inno Setup 6.1.0: 32-bit offsets,
// SHA-1 per file, as in 6.0.0 (u) (Projects/Struct.pas at tags is-6_1_0 and is-6_0_0). Inno Setup 5.5.7 (u): 32-bit offsets, SHA-1
// per file, stored, LZMA1 or LZMA2 file data, and optional password-based archive encryption (Projects/Struct.pas at tag is-5_5_7).
// All keep the CALL/JMP transform of Compression.Base.pas.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { lzmaDecode } from '../../app/scripts/lib/lzma1.mjs';
import { lzma2Decode } from './lzma2.mjs';
import { xxh32, xxh3_128Hex } from './xxhash.mjs';

const OFFSET_TABLE_ID = Buffer.from([0x72, 0x44, 0x6c, 0x50, 0x74, 0x53, 0xcd, 0xe6, 0xd7, 0x7b, 0x0b, 0x2a]);
const PROBE_CHUNK = 8 << 20;
/** the setup data IDs (64 bytes, NUL padded) of the supported versions, with the version of the offset table that comes with each */
const SETUP_DATA = [
  { id: 'Inno Setup Setup Data (6.7.0)', table: 2, version: '6.7.0' },
  { id: 'Inno Setup Setup Data (6.4.2)', table: 1, version: '6.4.2' },
  { id: 'Inno Setup Setup Data (6.4.2)', table: '1-xxh', version: '6.4.2-xxhash' },
  { id: 'Inno Setup Setup Data (6.4.0.1)', table: 1, version: '6.4.0.1' },
  { id: 'Inno Setup Setup Data (6.1.0) (u)', table: 1, version: '6.1.0' },
  { id: 'Inno Setup Setup Data (6.0.0) (u)', table: 1, version: '6.0.0' },
  { id: 'Inno Setup Setup Data (5.5.7) (u)', table: 1, version: '5.5.7' },
];
const ZLIB_ID = Buffer.from('zlb\x1a', 'latin1');
const CHUNK = 4096;
const CMP_LZMA2 = 4;
const LOCATION_SIZE_67 = 89;
const FLAG_CALL_INSTRUCTION_OPTIMIZED_67 = 4;
const FLAG_CHUNK_COMPRESSED_67 = 16;
const FLAG_CALL_INSTRUCTION_OPTIMIZED_PRE67 = 16;
const FLAG_CHUNK_COMPRESSED_PRE67 = 128;
const FLAG_CHUNK_ENCRYPTED_PRE67 = 64;

/**
 * The layouts before 6.7.0: 6.0.0/6.1.0 (Projects/Struct.pas at the respective tags), 6.4.0.1 (Projects/Src/Shared.Struct.pas at is-6_4_0), 6.4.2 (is-6_4_2), 6.4.2-xxhash (the
 * XXH32/XXH3-128 variant), and 5.5.7 (Projects/Struct.pas at is-5_5_7). All have no encryption header and 4-byte block sizes, and their file entries are the same;
 * they differ in the header, the file locations, the block checksum (crc32 or xxh32), and the CompressMethod numbering (methods maps the byte to 'stored', 'lzma1'
 * or 'lzma2').
 */
const INNO_60_61 = {
  checksum: 'crc32',
  methods: { 3: 'lzma1', 4: 'lzma2' },
  header: { strings: 30, compressMethod: 84, fixed: 103, options: 97, encryption: 36 },
  location: { size: 74, hash: 'sha1', hashBytes: 20, flagsAt: 72, flagBytes: 1 },
};
const PRE_67 = {
  '6.0.0': INNO_60_61,
  '6.1.0': INNO_60_61,
  '6.4.0.1': {
    checksum: 'crc32',
    methods: { 3: 'lzma1', 4: 'lzma2' },
    header: { strings: 32, compressMethod: 96, fixed: 113, options: 107, encryption: 31 },
    location: { size: 87, hash: 'sha256', hashBytes: 32, flagsAt: 84, flagBytes: 2 },
  },
  '6.4.2': {
    checksum: 'crc32',
    methods: { 3: 'lzma1', 4: 'lzma2' },
    header: { strings: 33, compressMethod: 96, fixed: 113, options: 107, encryption: 31 },
    location: { size: 87, hash: 'sha256', hashBytes: 32, flagsAt: 84, flagBytes: 2 },
  },
  '6.4.2-xxhash': {
    checksum: 'xxh32',
    methods: { 0: 'lzma2', 1: 'lzma1', 2: 'lzma2', 5: 'stored' },
    header: { strings: 33, compressMethod: 144, fixed: 161, options: 155, encryption: 31 },
    location: { size: 71, hash: 'xxh3-128-le', hashBytes: 16, flagsAt: 68, flagBytes: 2 },
  },
  '5.5.7': {
    checksum: 'crc32',
    methods: { 0: 'stored', 3: 'lzma1', 4: 'lzma2' },
    header: { strings: 28, compressMethod: 74, fixed: 93, options: 87, encryption: 37, passwordHash: 29 },
    location: { size: 74, hash: 'sha1', hashBytes: 20, flagsAt: 72, flagBytes: 2 },
  },
};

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

/** the data of a compressed block: its chunks are [checksum 4 bytes][at most 4096 bytes], each checked by `check` (crc32 or xxh32) */
function unchunk(buf, start, total, check = crc32) {
  const parts = [];
  let q = start, left = total;
  while (left > 0) {
    if (left < 5) throw new Error('Inno: a compressed block is cut short');
    const crc = buf.readUInt32LE(q);
    q += 4;
    left -= 4;
    const len = Math.min(left, CHUNK);
    const data = buf.subarray(q, q + len);
    if (check(data) !== crc) throw new Error('Inno: a compressed block chunk fails its checksum');
    parts.push(data);
    q += len;
    left -= len;
  }
  return Buffer.concat(parts);
}

/**
 * a compressed block at `at` (checksum, stored size, compressed flag, then the chunks): the decoded bytes and the offset after it. The stored size is 8 bytes in
 * 6.7.0 and 4 bytes in pre-6.7 layouts (sizeBytes); `check` (crc32 or xxh32) covers the size and the flag.
 */
function readBlock(buf, at, sizeBytes, check = crc32) {
  const headLen = sizeBytes + 1;
  const head = buf.subarray(at + 4, at + 4 + headLen);
  if (check(head) !== buf.readUInt32LE(at)) throw new Error('Inno: a compressed block header fails its checksum');
  const stored = sizeBytes === 8 ? Number(buf.readBigUInt64LE(at + 4)) : buf.readUInt32LE(at + 4);
  const compressed = head[sizeBytes] === 1;
  const body = unchunk(buf, at + 4 + headLen, stored, check);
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
 * The entries that the file extraction needs (header as in PRE_67): the header's strings and 4 AnsiStrings, then 16 counts, then the fixed
 * part of the header, and the entries of the same kinds as in 6.7.0 (the file entries are 10 UTF-16 strings, 20 bytes, the location, and 19 bytes).
 */
function readEntriesPre67(h, header) {
  const c = new Cursor(h);
  for (let i = 0; i < header.strings; i++) c.text('utf16le');
  for (let i = 0; i < 4; i++) c.text('latin1');
  const counts = [];
  for (let i = 0; i < 16; i++) counts.push(c.int());
  const [numLang, numMsg, numPerm, numType, numComp, numTask, numDir, numFile, numLoc] = counts;
  const fixed = c.p;
  const compressMethod = h[fixed + header.compressMethod];
  const encryptionUsed = (h[fixed + header.options + (header.encryption >> 3)] >> (header.encryption & 7)) & 1;
  const passwordCheck = encryptionUsed && header.passwordHash !== undefined
    ? h.subarray(fixed + header.passwordHash, fixed + header.passwordHash + 28) : null;
  c.skip(header.fixed);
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
  return { compressMethod, numLoc, files, encryptionUsed, passwordCheck };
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

/** the offset table of the loader: the first copy of the ID whose version and checksum (CRC32 or XXH32) are right (the ID may also be in the code) */
function findOffsetTable(buf) {
  let from = 0;
  for (;;) {
    const at = buf.indexOf(OFFSET_TABLE_ID, from);
    if (at < 0 || at + 44 > buf.length) throw new Error('Inno: no offset table (not an Inno Setup loader)');
    const version = buf.readUInt32LE(at + 12);
    if (version === 2 && at + 64 <= buf.length && crc32(buf.subarray(at, at + 60)) === buf.readUInt32LE(at + 60)) {
      return { version, offset0: Number(buf.readBigInt64LE(at + 40)), offset1: Number(buf.readBigInt64LE(at + 48)) };
    }
    if (version === 1 && crc32(buf.subarray(at, at + 40)) === buf.readUInt32LE(at + 40)) {
      return { version, offset0: buf.readUInt32LE(at + 32), offset1: buf.readUInt32LE(at + 36) };
    }
    if (version === 1 && at + 56 <= buf.length && xxh32(buf.subarray(at, at + 52)) === buf.readUInt32LE(at + 52)) {
      return { version: '1-xxh', offset0: Number(buf.readBigInt64LE(at + 36)), offset1: Number(buf.readBigInt64LE(at + 44)) };
    }
    from = at + 1;
  }
}

/** the version of the setup data at the offset table's offset0 (its ID must be one of SETUP_DATA with that table's version). Throws for any other. */
function setupVersion(buf, table) {
  const id = buf.toString('latin1', table.offset0, table.offset0 + 64).split('\0')[0];
  const known = SETUP_DATA.find((s) => s.table === table.version && s.id === id);
  if (!known) throw new Error(`Inno: setup data ${id} is not a supported version (${SETUP_DATA.map((s) => s.version).join(', ')})`);
  return known.version;
}

/** the version of the Inno Setup installer `buf`, by its offset table and its setup data ID. Throws for unsupported versions. */
export function innoVersion(buf) {
  return setupVersion(buf, findOffsetTable(buf));
}

/**
 * whether the file `file` has the offset table ID of an Inno Setup loader, whatever its version (innoVersion tells the version). The file is read in chunks of
 * 8 MiB, each overlapping the last by the ID's length less one, so that a large installer (such as a 1.9 GB InstallAware one) is not read whole.
 */
export function isInnoSetupFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(PROBE_CHUNK);
    for (let pos = 0; ; pos += PROBE_CHUNK - OFFSET_TABLE_ID.length + 1) {
      const n = fs.readSync(fd, buf, 0, PROBE_CHUNK, pos);
      if (buf.subarray(0, n).includes(OFFSET_TABLE_ID)) return true;
      if (n < PROBE_CHUNK) return false;
    }
  } finally {
    fs.closeSync(fd);
  }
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
  return { codec: 'lzma2', files, locs };
}

/** the setup data of pre-6.7 layouts (PRE_67[version]): the same shape as setupData67. The block sizes are 4 bytes; the location fields are at the layout's offsets. */
function setupDataPre67(buf, offset0, version, password) {
  const { checksum, methods, header, location } = PRE_67[version];
  const check = checksum === 'xxh32' ? xxh32 : crc32;
  const b1 = readBlock(buf, offset0 + 64, 4, check);
  const { compressMethod, numLoc, files, encryptionUsed, passwordCheck } = readEntriesPre67(b1.data, header);
  let passwordBytes;
  if (encryptionUsed) {
    if (!passwordCheck) throw new Error('Inno: this encryption format is not supported');
    if (password === undefined) throw new Error('Inno: a password is required');
    passwordBytes = Buffer.from(password, 'utf16le');
    const hash = crypto.createHash('sha1').update('PasswordCheckHash').update(passwordCheck.subarray(20)).update(passwordBytes).digest();
    if (!hash.equals(passwordCheck.subarray(0, 20))) throw new Error('Inno: incorrect password');
  }
  const codec = methods[compressMethod];
  if (!codec) throw new Error(`Inno: compression ${compressMethod} is not supported`);
  const b2 = readBlock(buf, b1.next, 4, check);
  if (b2.data.length !== numLoc * location.size) throw new Error('Inno: the file locations are not as long as their count');
  const locs = [];
  for (let i = 0; i < numLoc; i++) {
    const q = i * location.size, d = b2.data;
    const flags = location.flagBytes === 2 ? d.readUInt16LE(q + location.flagsAt) : d[q + location.flagsAt];
    const encrypted = (flags & FLAG_CHUNK_ENCRYPTED_PRE67) !== 0;
    if (encrypted && !passwordBytes) throw new Error('Inno: a file chunk is encrypted without a supported encryption header');
    locs.push({
      firstSlice: d.readInt32LE(q), lastSlice: d.readInt32LE(q + 4),
      startOffset: d.readInt32LE(q + 8), chunkSuboffset: Number(d.readBigInt64LE(q + 12)),
      originalSize: Number(d.readBigInt64LE(q + 20)), chunkCompressedSize: Number(d.readBigInt64LE(q + 28)),
      hash: { algorithm: location.hash, hex: d.subarray(q + 36, q + 36 + location.hashBytes).toString('hex') },
      flags: { encrypted, callOptimized: (flags & FLAG_CALL_INSTRUCTION_OPTIMIZED_PRE67) !== 0, chunkCompressed: (flags & FLAG_CHUNK_COMPRESSED_PRE67) !== 0 },
    });
  }
  return { codec, files, locs, passwordBytes };
}

/**
 * Inno Setup 5.5.7 uses RC4 with SHA-1(chunk salt || UTF-16LE password), discarding the first 1000 keystream bytes.
 * Not yet checked against a real encrypted installer: only the synthetic fixture in spec/external-extract.test.mjs covers it.
 */
function decryptLegacyChunk(data, salt, password) {
  const key = crypto.createHash('sha1').update(salt).update(password).digest();
  const state = Uint8Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + state[i] + key[i % key.length]) & 255;
    [state[i], state[j]] = [state[j], state[i]];
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let n = -1000; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + state[i]) & 255;
    const v = state[i];
    state[i] = state[j];
    state[j] = v;
    if (n >= 0) out[n] = data[n] ^ state[(state[i] + v) & 255];
  }
  return out;
}

/**
 * The files of the Inno Setup installer `buf`: [{ dest, data }], dest as the installer names it (with its {constant} prefix), data checked by the hash of
 * the file entry (SHA-256 in 6.7.0, 6.4.2 and 6.4.0.1, XXH3-128 LE in 6.4.2-xxhash, SHA-1 in 6.1.0, 6.0.0 and 5.5.7). `want(dest)` picks the files to decode (all by
 * default); the others are not decoded. Encrypted 5.5.7 installers require the correct password; other encryption formats and external slices are unsupported.
 */
export function innoFiles(buf, want = () => true, { password } = {}) {
  const table = findOffsetTable(buf);
  if (table.offset1 === 0) throw new Error('Inno: the file data is in separate slice files (not supported)');
  const version = setupVersion(buf, table);
  const setup = version === '6.7.0' ? setupData67(buf, table.offset0) : setupDataPre67(buf, table.offset0, version, password);
  const { codec, locs, passwordBytes } = setup;
  const offset1 = table.offset1;

  const chunks = new Map();
  const chunkOf = (loc) => {
    const key = `${loc.firstSlice}:${loc.startOffset}`;
    if (chunks.has(key)) return chunks.get(key);
    if (loc.firstSlice !== 0 || loc.lastSlice !== 0) throw new Error('Inno: a file across slices (not supported)');
    const p = offset1 + loc.startOffset;
    if (!buf.subarray(p, p + 4).equals(ZLIB_ID)) throw new Error('Inno: a chunk does not start with its CompID');
    const start = p + 4 + (loc.flags.encrypted ? 8 : 0);
    if (start + loc.chunkCompressedSize > buf.length) throw new Error('Inno: a file chunk is cut short');
    let body = buf.subarray(start, start + loc.chunkCompressedSize);
    if (loc.flags.encrypted) body = decryptLegacyChunk(body, buf.subarray(p + 4, start), passwordBytes);
    let data = body;
    if (loc.flags.chunkCompressed) {
      data = codec === 'lzma2' ? lzma2Decode(body) : codec === 'lzma1' ? lzmaDecode(body.subarray(0, 5), body.subarray(5)) : body;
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
    const got = loc.hash.algorithm === 'xxh3-128-le' ? xxh3_128Hex(data) : crypto.createHash(loc.hash.algorithm).update(data).digest('hex');
    if (got !== loc.hash.hex) throw new Error(`Inno: ${f.dest} fails its ${loc.hash.algorithm.toUpperCase()}`);
    return { dest: f.dest, data };
  });
}
