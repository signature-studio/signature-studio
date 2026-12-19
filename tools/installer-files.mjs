#!/usr/bin/env node
// tools/installer-files.mjs INSTALLER OUT.tsv [CLASSES.tsv]
// tools/installer-files.mjs --from-dir DIR OUT.tsv [CLASSES.tsv]
// FL Studio のインストーラ(NSIS)または展開済みディレクトリ(MANIFEST.tsv)から、全セクションと関数(Section 0 の外)の $INSTDIR 配下ファイルの表を作る（未展開の OP_EXTRACTFILE 残余は collectResidualExtracts / RESIDUALS.tsv で機械出力する。指示一覧 L-033・L-127）。CLASSES.tsv(inputs/installer-residuals.tsv)を渡すと、残余の全件が分類され、宛先・bytes・sha256 が表と一致し、各分類が表の全行(guest の bytes・sha256、固定 SHA-256)で裏付けられることを fail-closed で照合する。
// 読みは app/scripts/extract-installer.mjs と同じ(lib/nsis.mjs と lib/nsis-script.mjs)。インストーラは読むだけで、app/ は変えない。
// 表(TAB 区切り): 先頭は # で始まる方針のコメント、次が見出し、残りが行。列は guest(インストール先からの相対パス)・bytes(展開後の大きさ)・sha256(展開後)・kind(dll・exe・other)・imports。
// L-127 により全行で bytes と sha256 を計算する。imports は dll・exe・pyd の PE が import する DLL の名前(小文字、; 区切り)。
// インストール先の既定の値は会社名を含む絶対パスなので、表には書かない。installTree には中立の接頭辞(install)を渡し、表では接頭辞を外す。
// 同じ guest パスが 2 回出たら、後の物を使う(extract-installer.mjs の Map と同じ)。行は guest パスの小文字の順。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Installer, streamFile } from '../app/scripts/lib/nsis.mjs';
import { Script, UNRESOLVED_RE, assignedValue, installTree, outsideExtractTarget, registerIndex } from '../app/scripts/lib/nsis-script.mjs';

const ROOT = 'install';
const NOTE = '# 全セクションと関数の $INSTDIR 配下ファイル(接頭辞を外した相対パス)。L-127 により全行で bytes と sha256 を計算する。imports は dll・exe・pyd が import する DLL の名前(小文字、; 区切り)';
const HEADER = ['guest', 'bytes', 'sha256', 'kind', 'imports'];
const RESIDUAL_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256'];
// Strictly uses only the NSIS opcode pinned in app/scripts/lib/nsis.mjs:7. Identifying other installer opcodes is deferred to Task 1 on Actions (using the raw numeric opcode histogram).
const OP_EXTRACTFILE = 20; // app/scripts/lib/nsis-script.mjs:67, app/scripts/lib/nsis.mjs:7
// Note: app/scripts/lib/nsis-script.mjs Script.string() decodes both NSIS u===3 variable tokens and literal '$' into text,
// so NSIS_VAR_RE matches known NSIS register/variable token syntax while allowing literal filenames such as '$100 Bill.wav'.
const NSIS_VAR_RE = /\$(?:(?:[0-9]|R[0-9]|v[0-9]+|CMDLINE|INSTDIR|OUTDIR|EXEDIR|LANGUAGE|TEMP|PLUGINSDIR|EXEPATH|EXEFILE|HWNDPARENT|_CLICK|_OUTDIR|WINDIR|SYSDIR|SMPROGRAMS|SMSTARTUP|DESKTOP|STARTMENU|QUICKLAUNCH|DOCUMENTS|FONTS|TEMPLATES|APPDATA|LOCALAPPDATA|PROFILE|USERAPPDATA|COMMONPROGRAMDATA)(?![0-9A-Za-z_])|(?:PROGRAMFILES|COMMONFILES)(?:32|64)?(?:\{[^}]*\}|(?![0-9A-Za-z_]))|(?:SH|LANG|REG)\()/i;
const TEMP_ROOT_RE = /^\$(?:PLUGINSDIR|TEMP)(?:\\|$)/i;
export const RESERVED_TOP_NAMES = new Set(['manifest.tsv', 'residuals.tsv']);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export function kindOf(guest) {
  const g = guest.toLowerCase();
  if (g.endsWith('.dll')) return 'dll';
  if (g.endsWith('.exe')) return 'exe';
  return 'other';
}

export function assertSafeGuest(guest, context = 'inventory') {
  if (typeof guest !== 'string' || guest.length === 0) {
    throw new Error(`${context}: 空のパスは許可しない`);
  }
  if (/[\t\r\n]/.test(guest)) throw new Error(`${context}: 改行かタブを含むパス: ${JSON.stringify(guest)}`);
  const parts = guest.split('\\');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.includes('/') || s.includes(':'))) {
    throw new Error(`${context}: 安全でないパス: ${JSON.stringify(guest)}`);
  }
  if (parts.some((s) => NSIS_VAR_RE.test(s))) {
    throw new Error(`${context}: 未解決の NSIS 変数パス: ${JSON.stringify(guest)}`);
  }
}

// Wraps app/scripts/lib/nsis-script.mjs installTree(script, instdir) of every section. installTree resolves a register destination
// ($0..$9, $R0..$R9) and skips the $TEMP/$PLUGINSDIR targets; a guest path that still has an NSIS var token (an unresolved register) fails closed here.
export function inspectInstallTree(script, instdir = ROOT) {
  const entries = [];
  const includedEntryNums = new Set();
  for (const [n, fullPath, off] of installTree(script, instdir)) {
    const guest = fullPath.slice(instdir.length + 1);
    assertSafeGuest(guest, 'installer-files');
    includedEntryNums.add(n);
    entries.push([guest, off]);
  }
  return { entries, includedEntryNums };
}

function safeScriptString(script, idx) {
  if (!Number.isInteger(idx) || idx <= 0 || script.so + idx * 2 >= script.send) return '';
  return script.string(idx);
}

function sanitizeResidualString(s) {
  return String(s)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/Image-Line/gi, '<vendor>')
    .replace(/[A-Za-z]:\\Program Files(?: \(x86\))?/gi, '<progfiles>')
    .replace(/Program Files(?: \(x86\))?/gi, '<progfiles>');
}

// The reason of a residual, from its location ('section:N' or 'outside-section') and its target. Shared by collectResidualExtracts and the
// class table (inputs/installer-residuals.tsv), so the two use one vocabulary.
export function residualReason(location, target) {
  return TEMP_ROOT_RE.test(target) ? 'temp-or-pluginsdir' : location.startsWith('section:') ? 'non-instdir' : 'outside-section';
}

// Machine-derived inventory of every OP_EXTRACTFILE (opcode 20, pinned in nsis-script.mjs:67) not extracted by
// inspectInstallTree across all sections and outside-section code, with exact bytes & sha256 when read is supplied.
export function collectResidualExtracts(script, includedEntryNums, read = null) {
  const secs = script.sections();
  const sectionOf = (n) => secs.find((x) => x.codeSize > 0 && n >= x.code && n < x.code + x.codeSize);
  const out = [];
  for (let n = 0; n < script.words.length; n++) {
    const w = script.words[n];
    if (w[0] !== OP_EXTRACTFILE || includedEntryNums.has(n)) continue;
    const sec = sectionOf(n);
    const location = sec ? `section:${sec.i}` : 'outside-section';
    const rawName = safeScriptString(script, w[2]);
    let target;
    if (sec) {
      const reg = registerIndex(rawName);
      target = reg >= 0 ? assignedValue(script, n, sec.code, reg) : null;
    } else {
      target = outsideExtractTarget(script, n, secs);
    }
    target ??= rawName;
    const reason = residualReason(location, target);
    const off = w[3] >>> 0;
    let bytes = '';
    let digest = '';
    if (read) {
      const data = read(off);
      bytes = String(data.length);
      digest = sha256(data);
    }
    out.push({ entry: n, location, reason, target: sanitizeResidualString(target), offset: String(off), bytes, sha256: digest });
  }
  return out;
}

// Fail-closed: every OP_EXTRACTFILE is either placed (includedEntryNums) or a residual, and nothing placed is another opcode (Issue #2233).
// Returns the counts; throws when the placed and residual entries do not add up to the whole script's OP_EXTRACTFILE entries.
export function assertExtractsAccounted(script, includedEntryNums, residuals) {
  const remaining = new Set();
  script.words.forEach((w, n) => {
    if (w[0] === OP_EXTRACTFILE) remaining.add(n);
  });
  const total = remaining.size;
  for (const n of [...includedEntryNums, ...residuals.map((r) => Number(r.entry))]) {
    if (script.words[n]?.[0] !== OP_EXTRACTFILE) throw new Error(`installer-files: OP_EXTRACTFILE の内訳が合わない: EXTRACTFILE でない entry ${n}`);
    if (!remaining.delete(n)) throw new Error(`installer-files: OP_EXTRACTFILE の内訳が合わない: 重複した entry ${n}`);
  }
  if (remaining.size !== 0) {
    throw new Error(`installer-files: OP_EXTRACTFILE の内訳が合わない: 未計上 entry ${[...remaining].join(', ')}`);
  }
  return { total, placed: includedEntryNums.size, residual: residuals.length };
}

// Raw numeric opcode frequency summary across script.words (no hardcoded opcode names beyond 11/20/27),
// giving follow-up Task 1 the exact opcode distribution observed in the real installer.
export function formatOpcodeHistogram(script) {
  const counts = new Map();
  for (const w of script.words) {
    const op = w[0];
    counts.set(op, (counts.get(op) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([op, count]) => `${op}:${count}`)
    .join(',');
}

export function residualsTsv(rows) {
  return [RESIDUAL_HEADER, ...rows.map((r) => [String(r.entry), r.location, r.reason, r.target, r.offset, r.bytes, r.sha256])]
    .map((cols) => `${cols.join('\t')}\n`)
    .join('');
}

export const RESIDUAL_CLASSES = new Set(['installer-only', 'in-tree', 'installer-or-os-only', 'placed-fl-payload', 'unplaced-fl-payload']);
// The residuals that are not FL Studio's payload and never reach the guest: the Windows ASIO driver and its registration scripts, the second
// uninstaller, and the 0-byte placeholders (Issue #2233). Pinned by SHA-256 so that a changed file cannot take this class.
export const INSTALLER_OR_OS_ONLY_SHA256 = new Set([
  'e3f85e294d5eda3bd214ef7f3c0f05e739cc4176786be37f0b6b815e766c9930', // ILWASAPI2ASIO.dll
  'ddaabd91595866ddb75557d692a535c82dc439e07bf02b2bbf74f484e5a6696d', // ILWASAPI2ASIO_x64.dll
  'b1302952885a60ba1cfabb47f088c8e77d65904283fe7b87f28ce082d97c658d', // registerAsioDriver.bat
  '56f966050a5bd7ca86cce447aef88fa28ab0f8982491eb0946238c7f2f51926b', // unregisterAsioDriver.bat
  '9745970649bcd0046a13045abe18a3cf485964a5e59712a86ee7e9b4663a9a41', // uninstall.exe
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', // placeholder.txt (0 B)
]);
const RESIDUAL_CLASS_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256', 'class', 'guest', 'evidence'];
export function readResidualClassification(file) {
  return parseResidualClasses(fs.readFileSync(file, 'utf8'));
}

// The residual table that installer-extract writes as RESIDUALS.tsv (residualsTsv): the header, then one row per residual.
export function readResidualsTsv(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`RESIDUALS.tsv: 通常ファイルではない: ${file}`);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
  if (lines.length === 0 || lines[0] !== RESIDUAL_HEADER.join('\t')) {
    throw new Error(`RESIDUALS.tsv: 見出しが不正: ${JSON.stringify(lines[0] ?? '')}`);
  }
  return lines.slice(1).map((line, i) => {
    const cols = line.split('\t');
    if (cols.length !== RESIDUAL_HEADER.length) throw new Error(`RESIDUALS.tsv: ${i + 2} 行目は ${RESIDUAL_HEADER.length} 列が必要`);
    return Object.fromEntries(RESIDUAL_HEADER.map((h, k) => [h, cols[k]]));
  });
}

// The class table (inputs/installer-residuals.tsv): '#' comment lines, then the header, then one row per residual (RESIDUAL_HEADER columns + class, guest, evidence).
export function parseResidualClasses(text) {
  const lines = text.split('\n').filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0 || lines[0] !== RESIDUAL_CLASS_HEADER.join('\t')) {
    throw new Error(`installer-residuals: 見出しが不正: ${JSON.stringify(lines[0] ?? '')}`);
  }
  return lines.slice(1).map((line, i) => {
    const cols = line.split('\t');
    if (cols.length !== RESIDUAL_CLASS_HEADER.length) throw new Error(`installer-residuals: 分類表の ${i + 2} 行目は ${RESIDUAL_CLASS_HEADER.length} 列が必要`);
    return Object.fromEntries(RESIDUAL_CLASS_HEADER.map((h, k) => [h, cols[k]]));
  });
}

// Fail-closed reconciliation of the residuals with their class table (Issue #2233). Every residual needs exactly one class row with the same
// entry, target, bytes and sha256; the class must be known; no row may stay unplaced-fl-payload; and no destination may keep an unresolved
// NSIS token. The classes are checked against inventory (the rows of the files that the installer
// puts under $INSTDIR: guest, bytes, sha256): placed-fl-payload and in-tree name a guest of the inventory whose bytes and sha256 are the
// residual's own; installer-or-os-only needs a sha256 pinned in INSTALLER_OR_OS_ONLY_SHA256; installer-only needs $PLUGINSDIR or $TEMP as its
// destination. Returns the number of rows of each class. Throws, listing every problem, when anything fails.
export function assertResidualsClassified(residuals, classRows, inventory) {
  const problems = [];
  const byEntry = new Map();
  for (const c of classRows) {
    if (byEntry.has(c.entry)) problems.push(`entry ${c.entry}: 分類が重複`);
    byEntry.set(c.entry, c);
  }
  const byGuest = new Map(inventory.map((x) => [x.guest.toLowerCase(), x]));
  const counts = {};
  for (const r of residuals) {
    const key = String(r.entry);
    const c = byEntry.get(key);
    if (!c) {
      problems.push(`entry ${key}: 分類が無い`);
      continue;
    }
    if (RESIDUAL_HEADER.slice(1).some((field) => c[field] !== r[field])) problems.push(`entry ${key}: 分類表の location・reason・target・offset・bytes・sha256 が残余と一致しない`);
    if (!RESIDUAL_CLASSES.has(c.class)) problems.push(`entry ${key}: 未知の分類 ${c.class}`);
    if (c.class === 'unplaced-fl-payload') problems.push(`entry ${key}: 未配置の FL 本体ペイロード(完了条件は 0 件): ${r.target}`);
    if (c.class === 'placed-fl-payload' || c.class === 'in-tree') {
      const g = byGuest.get(c.guest.toLowerCase());
      if (!g) problems.push(`entry ${key}: ${c.class === 'placed-fl-payload' ? '導出した宛先に無い guest' : 'ツリーに無い guest'} ${c.guest}`);
      else if (g.bytes !== r.bytes || g.sha256 !== r.sha256) problems.push(`entry ${key}: guest ${c.guest} の bytes・sha256 が残余の抽出データと一致しない`);
    }
    if (c.class === 'installer-or-os-only' && !INSTALLER_OR_OS_ONLY_SHA256.has(r.sha256)) problems.push(`entry ${key}: 固定 SHA-256 に無い installer-or-os-only: ${r.target}`);
    if (c.class === 'installer-only' && !TEMP_ROOT_RE.test(r.target)) {
      problems.push(`entry ${key}: installer-only の宛先が $PLUGINSDIR・$TEMP ではない: ${r.target}`);
    }
    if (UNRESOLVED_RE.test(r.target)) problems.push(`entry ${key}: 未解決の NSIS トークンが宛先に残る: ${r.target}`);
    counts[c.class] = (counts[c.class] ?? 0) + 1;
  }
  const residualEntries = new Set(residuals.map((r) => String(r.entry)));
  for (const key of byEntry.keys()) if (!residualEntries.has(key)) problems.push(`entry ${key}: 残余に無い分類行`);
  if (problems.length > 0) throw new Error(`installer-residuals: 分類が不完全(${problems.length} 件)\n${problems.join('\n')}`);
  return counts;
}

// The DLL names that a PE image imports (its import directory), lower case, in the order of the image. [] when the bytes are not a PE image.
export function peImports(d) {
  if (d.length < 0x40 || d.toString('latin1', 0, 2) !== 'MZ') return [];
  const nt = d.readUInt32LE(0x3c);
  if (nt + 24 > d.length || d.readUInt32LE(nt) !== 0x4550) return [];
  const opt = nt + 24;
  const magic = d.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) return [];
  const is64 = magic === 0x20b;
  const dirs = opt + (is64 ? 112 : 96);
  const dirRva = d.readUInt32LE(dirs + 8);
  if (d.readUInt32LE(opt + (is64 ? 108 : 92)) < 2 || dirRva === 0) return [];
  const nSec = d.readUInt16LE(nt + 6), optSize = d.readUInt16LE(nt + 20), hdrSize = d.readUInt32LE(opt + 60);
  const secs = [];
  for (let i = 0; i < nSec; i++) {
    const s = opt + optSize + 40 * i;
    secs.push({ va: d.readUInt32LE(s + 12), raw: d.readUInt32LE(s + 16), ptr: d.readUInt32LE(s + 20) });
  }
  const off = (rva) => {
    if (rva < hdrSize) return rva;
    const s = secs.find((x) => rva >= x.va && rva - x.va < x.raw);
    return s ? s.ptr + rva - s.va : -1;
  };
  const names = [];
  for (let i = 0; i < 1024; i++) {
    const at = off(dirRva + 20 * i);
    if (at < 0 || at + 20 > d.length) break;
    if (d.subarray(at, at + 20).every((b) => b === 0)) break;
    const nameAt = off(d.readUInt32LE(at + 12));
    if (nameAt < 0 || nameAt >= d.length) break;
    const end = d.indexOf(0, nameAt);
    if (end < 0) break;
    const name = d.toString('latin1', nameAt, end).toLowerCase();
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

// files: [guest, stream offset][]. read(offset) returns the bytes of that file.
export function buildInventory({ files, read }) {
  const last = new Map();
  for (const [guest, off] of files) {
    assertSafeGuest(guest, 'inventory');
    last.set(guest.toLowerCase(), { guest, off });
  }
  return [...last.keys()].sort().map((key) => {
    const { guest, off } = last.get(key);
    const kind = kindOf(guest);
    const data = read(off);
    const imports = kind !== 'other' || guest.toLowerCase().endsWith('.pyd') ? peImports(data).join(';') : '';
    return { guest, bytes: String(data.length), sha256: sha256(data), kind, imports };
  });
}

function walkDirFiles(rootDir) {
  const diskByKey = new Map();
  const walk = (cur, relParts) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
        throw new Error(`inventory --from-dir: 通常ファイル以外は許可しない: ${[...relParts, ent.name].join('/')}`);
      }
      if (st.isDirectory()) {
        walk(full, [...relParts, ent.name]);
      } else {
        if (relParts.length === 0 && (ent.name === 'MANIFEST.tsv' || ent.name === 'RESIDUALS.tsv')) continue;
        const guest = [...relParts, ent.name].join('\\');
        const key = guest.toLowerCase();
        if (diskByKey.has(key)) throw new Error(`inventory --from-dir: 大文字小文字違いの重複: ${guest}`);
        diskByKey.set(key, guest);
      }
    }
  };
  walk(rootDir, []);
  return diskByKey;
}

// Reconstructs the 5-column inventory directly from an extracted tree (MANIFEST.tsv + files on disk)
// with bidirectional manifest/disk reconciliation and exact bytes/sha256 verification.
export function buildInventoryFromDir(dir) {
  const manifestPath = path.join(dir, 'MANIFEST.tsv');
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) {
    throw new Error(`inventory --from-dir: MANIFEST.tsv が見つからないか通常ファイルではない: ${manifestPath}`);
  }
  const raw = fs.readFileSync(manifestPath, 'utf8').replace(/\r?\n$/, '');
  const lines = raw === '' ? [] : raw.split(/\r?\n/);
  if (lines.length === 0 || lines[0] !== 'guest\tbytes\tsha256') {
    throw new Error(`inventory --from-dir: 不正な MANIFEST.tsv 見出し: ${JSON.stringify(lines[0] ?? '')}`);
  }
  const byKey = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length !== 3) throw new Error(`inventory --from-dir: MANIFEST.tsv:${i + 1}: 3 列が必要`);
    const [guest, bytesStr, expectedSha] = cols;
    assertSafeGuest(guest, 'inventory --from-dir');
    if (RESERVED_TOP_NAMES.has(guest.split('\\')[0].toLowerCase())) {
      throw new Error(`inventory --from-dir: 予約済みファイル名と衝突: ${guest}`);
    }
    if (!/^(?:0|[1-9][0-9]*)$/.test(bytesStr)) {
      throw new Error(`inventory --from-dir: MANIFEST.tsv:${i + 1}: 不正なバイト数: ${bytesStr}`);
    }
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error(`inventory --from-dir: MANIFEST.tsv:${i + 1}: 不正な sha256: ${expectedSha}`);
    }
    const key = guest.toLowerCase();
    if (byKey.has(key)) throw new Error(`inventory --from-dir: MANIFEST.tsv:${i + 1}: 重複パス: ${guest}`);
    byKey.set(key, { guest, expectedBytes: Number(bytesStr), expectedSha });
  }
  if (byKey.size === 0) throw new Error('inventory --from-dir: MANIFEST.tsv にファイル行が無い');
  const diskByKey = walkDirFiles(dir);
  for (const [key, diskGuest] of diskByKey.entries()) {
    if (!byKey.has(key)) throw new Error(`inventory --from-dir: MANIFEST.tsv に無いファイルがある: ${diskGuest}`);
  }
  return [...byKey.keys()].sort().map((key) => {
    const { guest, expectedBytes, expectedSha } = byKey.get(key);
    const filePath = path.join(dir, ...guest.split('\\'));
    if (diskByKey.get(key) !== guest || !fs.existsSync(filePath)) {
      throw new Error(`inventory --from-dir: ファイルが欠落している: ${guest}`);
    }
    const data = fs.readFileSync(filePath);
    if (data.length !== expectedBytes) {
      throw new Error(`inventory --from-dir: サイズ不一致 ${guest}: manifest=${expectedBytes}, file=${data.length}`);
    }
    const gotSha = sha256(data);
    if (gotSha !== expectedSha) {
      throw new Error(`inventory --from-dir: sha256 不一致 ${guest}: manifest=${expectedSha}, file=${gotSha}`);
    }
    const kind = kindOf(guest);
    const imports = kind !== 'other' || guest.toLowerCase().endsWith('.pyd') ? peImports(data).join(';') : '';
    return { guest, bytes: String(data.length), sha256: gotSha, kind, imports };
  });
}

export function tsv(rows) {
  return [NOTE, HEADER, ...rows.map((r) => [r.guest, r.bytes, r.sha256, r.kind, r.imports])]
    .map((cols) => `${Array.isArray(cols) ? cols.join('\t') : cols}\n`)
    .join('');
}

function main(argv) {
  if (argv[0] === '--from-dir') {
    const [, dir, out, classes, ...extra] = argv;
    if (!dir || !out || extra.length > 0) {
      console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv [CLASSES.tsv]  |  tools/installer-files.mjs --from-dir DIR OUT.tsv [CLASSES.tsv]');
      return 64;
    }
    const rows = buildInventoryFromDir(dir);
    let classNote = '';
    if (classes !== undefined) {
      const residuals = readResidualsTsv(path.join(dir, 'RESIDUALS.tsv'));
      const counts = assertResidualsClassified(residuals, readResidualClassification(classes), rows);
      classNote = `; 残余の分類 ${JSON.stringify(counts)}`;
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, tsv(rows));
    console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.filter((r) => r.sha256).length} 件; --from-dir${classNote})`);
    return 0;
  }
  const [installer, out, classes, ...extra] = argv;
  if (!installer || !out || extra.length > 0) {
    console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv [CLASSES.tsv]  |  tools/installer-files.mjs --from-dir DIR OUT.tsv');
    return 64;
  }
  const inst = new Installer(installer);
  try {
    const script = new Script(inst);
    const { entries, includedEntryNums } = inspectInstallTree(script, ROOT);
    const read = (off) => streamFile(inst, script.info.dataStart, off);
    const residuals = collectResidualExtracts(script, includedEntryNums, read);
    assertExtractsAccounted(script, includedEntryNums, residuals);
    const rows = buildInventory({ files: entries, read });
    let classNote = '';
    if (classes !== undefined) {
      const counts = assertResidualsClassified(residuals, readResidualClassification(classes), rows);
      classNote = `; 残余の分類 ${JSON.stringify(counts)}`;
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, tsv(rows));
    console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.length} 件; 未展開 EXTRACTFILE 残余 ${residuals.length} 件${classNote})`);
    return 0;
  } finally {
    inst.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
