// Static reader for the block-compressed Unicode NSIS variant. Ordinary NSIS is handled by 7-Zip.
import { Installer, entrySize, parseBlocks } from '../../app/scripts/lib/nsis.mjs';
import { lzmaDecode } from '../../app/scripts/lib/lzma1.mjs';
import { isPe } from './pe.mjs';

const MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from('NullsoftInst')]);
const FIRST_HEADER = 36; // 28-byte NSIS firstheader followed by an 8-byte decoded data length.
const TAIL = 11; // Zero 24-bit block length, then eight opaque footer bytes.
const BLOCK_SIZE = 2 ** 21;

// Firstheaders begin at 512-byte boundaries. Skip non-PE archives and stop at the first NSIS header.
// Flags 0x70 mark the block-compressed Unicode variant read here (the seven softube installers all have it). Other flags return null, so the
// installer goes to the 7-Zip path (sevenzip.mjs) instead, where a row that names no item is refused.
function blockHeader(inst) {
  if (inst.size < FIRST_HEADER || inst.read(0, 2).toString('ascii') !== 'MZ') return null;
  const chunk = 2 ** 20;
  for (let pos = 0; pos + FIRST_HEADER <= inst.size; pos += chunk) {
    const data = inst.read(pos, Math.min(chunk, inst.size - pos));
    for (let i = 0; i + FIRST_HEADER <= data.length; i += 512) {
      if (!data.subarray(i + 4, i + 20).equals(MAGIC)) continue;
      return data.readUInt32LE(i) === 0x70 ? pos + i : null;
    }
  }
  return null;
}

function readBlock(inst, pos, end, expected) {
  if (pos + 3 > end) throw new Error('NSIS: missing LZMA block');
  const size = inst.read(pos, 3).readUIntLE(0, 3);
  const next = pos + 3 + size;
  if (size < 10 || next > end) throw new Error('NSIS: invalid LZMA block length');
  const block = inst.read(pos + 3, size);
  if (block[0] !== 0x5d) throw new Error('NSIS: invalid LZMA properties');
  const data = lzmaDecode(block.subarray(0, 5), block.subarray(5), expected + 1);
  if (data.length !== expected) throw new Error('NSIS: wrong decoded block length');
  return { data, next };
}

// Decode a path operand, not arbitrary script strings. A leading NSIS variable or shell-folder
// code is the runtime install prefix; keep the literal relative path without resolving that prefix.
function relativePath(strings, index) {
  let at = index * 2;
  let value = '';
  let rooted = false;
  while (at + 2 <= strings.length) {
    const code = strings.readUInt16LE(at);
    at += 2;
    if (code === 0) {
      const segments = value.split(/[\\/]+/).filter(Boolean);
      if (segments.some((s) => s === '.' || s === '..' || /[:\x00-\x1f]/.test(s))) break;
      return { path: segments.join('/'), rooted };
    }
    if (code <= 4) {
      if (at + 2 > strings.length) break;
      const arg = strings.readUInt16LE(at);
      at += 2;
      if (code === 4) value += String.fromCharCode(arg);
      else if (at === index * 2 + 4) rooted = true;
      else break;
    } else {
      value += String.fromCharCode(code);
    }
  }
  throw new Error('NSIS: invalid or non-literal relative path');
}

function scriptFiles(header, stream, keep) {
  const { blocks } = parseBlocks(header);
  const [entries, count] = blocks[2];
  const [strings] = blocks[3];
  const [stringsEnd] = blocks[4];
  const size = entrySize(blocks);
  if (entries < 68 || entries + count * size !== strings || strings > stringsEnd || stringsEnd > header.length) {
    throw new Error('NSIS: invalid instruction or string table');
  }
  const table = header.subarray(strings, stringsEnd);
  const records = new Map();
  for (let at = 0; at < stream.length;) {
    if (at + 8 > stream.length) throw new Error('NSIS: truncated file record');
    const size = stream.readBigUInt64LE(at);
    if (size > BigInt(stream.length - at - 8)) throw new Error('NSIS: invalid file record length');
    const next = at + 8 + Number(size);
    records.set(at, stream.subarray(at + 8, next));
    at = next;
  }
  const files = [];
  const seen = new Map();
  let dirIndex = null;
  for (let at = entries; at < strings; at += size) {
    const op = header.readUInt32LE(at);
    const arg = header.readUInt32LE(at + 8);
    // EW_CREATEDIR with update-output-directory set, followed by EW_EXTRACTFILE.
    if (op === 11 && arg === 1) dirIndex = header.readUInt32LE(at + 4);
    if (op !== 20) continue;
    const offset = header.readUInt32LE(at + 12);
    const data = records.get(offset);
    if (!data) throw new Error('NSIS: instruction does not point to a file record');
    if (!keep(data)) continue;
    const name = relativePath(table, arg);
    const dir = name.rooted || dirIndex === null ? '' : relativePath(table, dirIndex).path;
    const path = dir ? `${dir}/${name.path}` : name.path;
    if (!name.path) throw new Error('NSIS: empty file name');
    if (!seen.has(path)) seen.set(path, new Set());
    // Multiple script branches can reference an identical record and destination.
    if (seen.get(path).has(offset)) continue;
    seen.get(path).add(offset);
    files.push({ path, data });
  }
  return files;
}

/**
 * the file records of a block-compressed NSIS installer with script-relative paths (those whose data `keep` accepts), or null for an installer of a different
 * format. The default keeps the PE records; the bundle resources of an installer keep every record (`() => true`).
 */
export function nsisBlockFiles(file, keep = isPe) {
  const inst = new Installer(file);
  try {
    const start = blockHeader(inst);
    if (start === null) return null;
    const first = inst.read(start, FIRST_HEADER);
    const headerSize = first.readUInt32LE(20);
    const total = first.readUInt32LE(24);
    const dataSize = first.readBigUInt64LE(28);
    const end = start + total - TAIL;
    if (headerSize < 68 || headerSize > 2 ** 24 || dataSize > 2n ** 30n || end <= start + FIRST_HEADER || end + TAIL > inst.size || inst.read(end, 3).readUIntLE(0, 3) !== 0) {
      throw new Error('NSIS: invalid declared length or block terminator');
    }
    const header = readBlock(inst, start + FIRST_HEADER, end, headerSize + 8);
    if (header.data.readBigUInt64LE(0) !== BigInt(headerSize)) throw new Error('NSIS: invalid script record length');
    const parts = [];
    let pos = header.next;
    for (let left = Number(dataSize); left > 0; left -= BLOCK_SIZE) {
      const block = readBlock(inst, pos, end, Math.min(BLOCK_SIZE, left));
      parts.push(block.data);
      pos = block.next;
    }
    if (pos !== end) throw new Error('NSIS: block stream does not reach its declared end');
    return scriptFiles(header.data.subarray(8), Buffer.concat(parts, Number(dataSize)), keep);
  } finally {
    inst.close();
  }
}
