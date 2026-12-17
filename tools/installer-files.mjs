#!/usr/bin/env node
// tools/installer-files.mjs INSTALLER OUT.tsv
// tools/installer-files.mjs --from-dir DIR OUT.tsv
// FL Studio のインストーラ(NSIS)または展開済みディレクトリ(MANIFEST.tsv)から、Section 0 の $INSTDIR 配下ファイルの表を作る（未展開の OP_EXTRACTFILE 残余は collectResidualExtracts / RESIDUALS.tsv で機械出力し、ci/artifacts.lock の FL Studio インストーラでは inputs/installer-residuals.tsv と照合して未分類を拒否する。分類表の placed-fl-payload（宛先が確定した Section 0 外の FL 資産）は、同じ表の guest に従って表へ加える。--from-dir も DIR/RESIDUALS.tsv で同じ照合を行う。指示一覧 L-033・L-127）。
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
import { INSTALLER_ONLY_RE, Script, safeScriptString, walkInstallTree } from '../app/scripts/lib/nsis-script.mjs';

const ROOT = 'install';
const NOTE = '# Section 0 の $INSTDIR 配下ファイルと、Section 0 外の残余のうち宛先が確定した FL 資産 11 件(placed-fl-payload、inputs/installer-residuals.tsv)(接頭辞を外した相対パス)。L-127 により全行で bytes と sha256 を計算する。imports は dll・exe・pyd が import する DLL の名前(小文字、; 区切り)。宛先が未確定の未同梱 FL 資産 10 件(unplaced-fl-payload)は本表に無い(L-127 未完了)';
const HEADER = ['guest', 'bytes', 'sha256', 'kind', 'imports'];
const RESIDUAL_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256'];
// The NSIS opcode read here is EXTRACTFILE, pinned in app/scripts/lib/nsis.mjs:7 and nsis-script.mjs:67; the walker's own opcodes live in nsis-script.mjs.
const OP_EXTRACTFILE = 20; // app/scripts/lib/nsis-script.mjs:67, app/scripts/lib/nsis.mjs:7
// Note: app/scripts/lib/nsis-script.mjs Script.string() decodes both NSIS u===3 variable tokens and literal '$' into text,
// so NSIS_VAR_RE matches known NSIS register/variable token syntax while allowing literal filenames such as '$100 Bill.wav'.
const NSIS_VAR_RE = /\$(?:(?:[0-9]|R[0-9]|v[0-9]+|CMDLINE|INSTDIR|OUTDIR|EXEDIR|LANGUAGE|TEMP|PLUGINSDIR|EXEPATH|EXEFILE|HWNDPARENT|_CLICK|_OUTDIR|WINDIR|SYSDIR|SMPROGRAMS|SMSTARTUP|DESKTOP|STARTMENU|QUICKLAUNCH|DOCUMENTS|FONTS|TEMPLATES|APPDATA|LOCALAPPDATA|PROFILE|USERAPPDATA|COMMONPROGRAMDATA)(?![0-9A-Za-z_])|(?:PROGRAMFILES|COMMONFILES)(?:32|64)?(?:\{[^}]*\}|(?![0-9A-Za-z_]))|(?:SH|LANG)\([^)]*\))/i;
export const RESERVED_TOP_NAMES = new Set(['manifest.tsv', 'residuals.tsv']);
// ci/artifacts.lock の FL Studio インストーラ。inputs/installer-residuals.tsv はこのインストーラの RESIDUALS.tsv を分類した物
export const REVIEWED_INSTALLER_SHA256 = '04393e7946c7369aaa5cd9ce1c755803e922146289e1ae3263629a44f4e5fc02';
const REVIEWED_RESIDUALS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'inputs', 'installer-residuals.tsv');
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

// Wraps app/scripts/lib/nsis-script.mjs walkInstallTree(script, instdir): the resolved guest paths of the section 0 walk (a bare register takes its
// StrCpy, $TEMP/$PLUGINSDIR targets are recorded in skippedTargets for RESIDUALS.tsv) and fails closed on any NSIS var token that is left.
export function inspectInstallTree(script, instdir = ROOT) {
  const { rows, skippedTargets } = walkInstallTree(script, instdir);
  const entries = [];
  const includedEntryNums = new Set();
  for (const [n, fullPath, off] of rows) {
    const guest = fullPath.slice(instdir.length + 1);
    assertSafeGuest(guest, 'installer-files');
    includedEntryNums.add(n);
    entries.push([guest, off]);
  }
  return { entries, includedEntryNums, skippedTargets };
}

function sanitizeResidualString(s) {
  return String(s)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/Image-Line/gi, '<vendor>')
    .replace(/[A-Za-z]:\\Program Files(?: \(x86\))?/gi, '<progfiles>')
    .replace(/Program Files(?: \(x86\))?/gi, '<progfiles>');
}

// Machine-derived inventory of every OP_EXTRACTFILE (opcode 20, pinned in nsis-script.mjs:67) not extracted by
// inspectInstallTree across all sections and outside-section code, with exact bytes & sha256 when read is supplied.
// No destination is written: the directory of an entry outside Section 0 depends on the calls and jumps that reach it, and those are not followed yet.
export function collectResidualExtracts(script, includedEntryNums, skippedTargets = new Map(), read = null) {
  const secs = script.sections();
  const locationOf = (n) => {
    const s = secs.find((x) => x.codeSize > 0 && n >= x.code && n < x.code + x.codeSize);
    return s ? `section:${s.i}` : 'outside-section';
  };
  const out = [];
  for (let n = 0; n < script.words.length; n++) {
    const w = script.words[n];
    if (w[0] !== OP_EXTRACTFILE || includedEntryNums.has(n)) continue;
    const location = locationOf(n);
    const rawName = safeScriptString(script, w[2]);
    let reason = 'non-section0-extract';
    let target = rawName;
    if (location === 'section:0') {
      if (skippedTargets.has(n)) {
        reason = 'section0-temp-or-pluginsdir';
        target = `${rawName} -> ${skippedTargets.get(n)}`;
      } else if (INSTALLER_ONLY_RE.test(rawName)) {
        reason = 'section0-temp-or-pluginsdir';
      } else {
        reason = 'section0-non-instdir';
      }
    }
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

// The committed classification of RESIDUALS.tsv (inputs/installer-residuals.tsv: 10 columns, the class in column 8 and the guest path in column 9).
// Fails closed: every row needs a known class, a size and a SHA-256, and an installer-only row must be the installer's own $PLUGINSDIR or $TEMP item.
// A placed-fl-payload row carries its guest path (a safe path whose last segment is the NSIS target); no other class may carry one.
// Returns the counts and the size of the open (unplaced-fl-payload) rows, which block L-127 until their destinations are read from the real installer script.
export const RESIDUAL_CLASSES = ['installer-only', 'in-tree', 'placed-fl-payload', 'unplaced-fl-payload'];
const RESIDUAL_CLASS_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256', 'class', 'guest', 'evidence'];
export function checkResidualClasses(text) {
  const [head, ...rows] = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  if (head !== RESIDUAL_CLASS_HEADER.join('\t')) throw new Error(`installer-residuals: 見出しが不正: ${JSON.stringify(head ?? '')}`);
  const entries = new Set();
  const counts = Object.fromEntries(RESIDUAL_CLASSES.map((c) => [c, 0]));
  let openBytes = 0;
  rows.forEach((line, i) => {
    const where = `installer-residuals: ${i + 1} 行目`;
    const cols = line.split('\t');
    if (cols.length !== RESIDUAL_CLASS_HEADER.length) throw new Error(`${where}: 10 列が必要`);
    const [entry, , , target, , bytes, sha, cls, guest] = cols;
    if (!/^(?:0|[1-9][0-9]*)$/.test(entry) || entries.has(entry)) throw new Error(`${where}: entry が不正または重複: ${entry}`);
    entries.add(entry);
    if (!/^(?:0|[1-9][0-9]*)$/.test(bytes)) throw new Error(`${where}: 不正な bytes: ${bytes}`);
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`${where}: 不正な sha256: ${sha}`);
    if (!RESIDUAL_CLASSES.includes(cls)) throw new Error(`${where}: 未分類または未知の class: ${cls}`);
    if (cls === 'installer-only' && !INSTALLER_ONLY_RE.test(target)) {
      throw new Error(`${where}: installer-only は \$PLUGINSDIR か \$TEMP 宛てのはず: ${target}`);
    }
    if (cls === 'placed-fl-payload') {
      assertSafeGuest(guest, where);
      if (guest.split('\\').pop() !== target) throw new Error(`${where}: 宛先の末尾が NSIS の対象名と一致しない: ${guest}`);
    } else if (guest !== '') {
      throw new Error(`${where}: ${cls} に宛先(guest)を書かない: ${guest}`);
    }
    counts[cls]++;
    if (cls === 'unplaced-fl-payload') openBytes += Number(bytes);
  });
  return { rows: rows.length, counts, openBytes };
}

function reviewedRows(reviewedText) {
  const [, ...body] = reviewedText.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  return body.map((line) => line.split('\t'));
}

// Fail-closed: every freshly measured residual row (collectResidualExtracts with read) must equal a reviewed row in every column,
// and no reviewed row may be missing from the measurement. Returns the same summary as checkResidualClasses.
export function reconcileResiduals(rows, reviewedText) {
  const summary = checkResidualClasses(reviewedText);
  const reviewed = new Map();
  for (const cols of reviewedRows(reviewedText)) reviewed.set(cols[0], cols);
  const seen = new Set();
  for (const r of rows) {
    const key = String(r.entry);
    const want = reviewed.get(key);
    if (!want) throw new Error(`installer-residuals: 未分類の残余 entry ${key}(分類表に無い)`);
    const got = [key, r.location, r.reason, r.target, String(r.offset), String(r.bytes), r.sha256];
    if (got.some((v, i) => v !== want[i])) throw new Error(`installer-residuals: entry ${key} が分類表と一致しない`);
    seen.add(key);
  }
  const missing = [...reviewed.keys()].filter((key) => !seen.has(key));
  if (missing.length > 0) throw new Error(`installer-residuals: 分類表にあるが実測に無い entry: ${missing.join(',')}`);
  return summary;
}

function installerSha256(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 24);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

// Applies the reviewed classification to the residual rows of the pinned FL Studio installer (other installers have other rows, so they are not gated).
// Returns the summary, or null when the installer is not the reviewed one. Throws (fail-closed) on any unclassified or mismatched row.
export function gateResiduals(installer, residuals) {
  if (installerSha256(installer) !== REVIEWED_INSTALLER_SHA256) return null;
  return reconcileResiduals(residuals, fs.readFileSync(REVIEWED_RESIDUALS, 'utf8'));
}

// The FL Studio payloads outside Section 0 that the reviewed classification places (placed-fl-payload): [guest, stream offset][].
// reconcileResiduals runs first, so each offset and size is the measured one. Throws when such a guest path is already a Section 0 file.
export function placedFiles(residuals, sectionFiles = []) {
  const reviewedText = fs.readFileSync(REVIEWED_RESIDUALS, 'utf8');
  reconcileResiduals(residuals, reviewedText);
  const placed = reviewedRows(reviewedText)
    .filter((cols) => cols[7] === 'placed-fl-payload')
    .map((cols) => [cols[8], Number(cols[4])]);
  const taken = new Set(sectionFiles.map(([guest]) => guest.toLowerCase()));
  for (const [guest] of placed) {
    if (taken.has(guest.toLowerCase())) throw new Error(`installer: 配置する FL 資産が Section 0 のファイルと衝突: ${guest}`);
  }
  return placed;
}

// Fail-closed (L-127): while any FL Studio payload is still unplaced, the table is not written. The check runs before any output file is created.
export function assertNoOpenResiduals(summary) {
  const open = summary.counts['unplaced-fl-payload'] ?? 0;
  if (open > 0) {
    throw new Error(`installer-files: 未同梱の FL 資産が ${open} 件・${summary.openBytes} B 残っている(宛先と imports を確定して inputs/installer-files.tsv に載せるまで表を書かない; L-127)`);
  }
}

// The residual rows that no reviewed class covers: anything not written to $PLUGINSDIR or $TEMP.
export function unclassifiedResiduals(residuals) {
  return residuals.filter((r) => !INSTALLER_ONLY_RE.test(r.target));
}

// --from-dir has no installer to hash, so it gates on the directory's RESIDUALS.tsv (7 columns, written by installer-extract --all). A set that shares an
// entry and SHA-256 with the reviewed FL Studio set is that set: reconcileResiduals must match it exactly (a truncated or changed set fails), and its open
// rows block the table. Any other set gets the direct mode's rule for an installer that is not pinned: every residual must be $PLUGINSDIR or $TEMP
// (installer-only), so the table equals the direct mode's table (returns null). An empty or missing RESIDUALS.tsv is refused, so the table is never
// written without its residual check (L-127).
export function gateFromDirResiduals(dir) {
  const file = path.join(dir, 'RESIDUALS.tsv');
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
    throw new Error(`inventory --from-dir: RESIDUALS.tsv が見つからないか通常ファイルではない: ${file}`);
  }
  const [head, ...body] = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
  if (head !== RESIDUAL_HEADER.join('\t')) throw new Error(`inventory --from-dir: RESIDUALS.tsv の見出しが不正: ${JSON.stringify(head ?? '')}`);
  if (body.length === 0) throw new Error('inventory --from-dir: RESIDUALS.tsv に行が無い(残余の照合ができない; L-127)');
  const residuals = body.map((line, i) => {
    const cols = line.split('\t');
    if (cols.length !== RESIDUAL_HEADER.length) throw new Error(`inventory --from-dir: RESIDUALS.tsv:${i + 2}: 7 列が必要`);
    const [entry, location, reason, target, offset, bytes, sha256v] = cols;
    return { entry, location, reason, target, offset, bytes, sha256: sha256v };
  });
  const reviewedText = fs.readFileSync(REVIEWED_RESIDUALS, 'utf8');
  const reviewedKeys = new Set(reviewedRows(reviewedText).map((cols) => `${cols[0]}\t${cols[6]}`));
  if (!residuals.some((r) => reviewedKeys.has(`${r.entry}\t${r.sha256}`))) {
    const unclassified = unclassifiedResiduals(residuals);
    if (unclassified.length > 0) {
      throw new Error(`inventory --from-dir: 分類表のない集合に未分類の残余 ${unclassified.length} 件がある(表を書かない; L-127)`);
    }
    return null;
  }
  const summary = reconcileResiduals(residuals, reviewedText);
  assertNoOpenResiduals(summary);
  return summary;
}

// The placed FL payloads (placed-fl-payload) are outside Section 0. installer-extract --all writes each one to its reviewed guest, so the directory's
// MANIFEST carries its row. Fail-closed (L-127): a directory without a reviewed placed payload (a stale extract) or with other bytes or sha256 is refused,
// so the table is never written from a tree that disagrees with the reviewed classification. rows is buildInventoryFromDir's result (checked against the disk).
export function assertFromDirHasPlaced(summary, rows) {
  if (summary === null) return;
  const byKey = new Map(rows.map((r) => [r.guest.toLowerCase(), r]));
  const placed = reviewedRows(fs.readFileSync(REVIEWED_RESIDUALS, 'utf8')).filter((cols) => cols[7] === 'placed-fl-payload');
  for (const cols of placed) {
    const row = byKey.get(cols[8].toLowerCase());
    if (!row) {
      throw new Error(`inventory --from-dir: 配置済み FL 資産が展開ツリーに無い(installer-extract --all で展開し直す; 表を書かない; L-127): ${cols[8]}`);
    }
    if (row.bytes !== cols[5] || row.sha256 !== cols[6]) {
      throw new Error(`inventory --from-dir: 配置済み FL 資産の大きさか sha256 が分類表と違う(表を書かない; L-127): ${cols[8]}`);
    }
  }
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
    const [, dir, out, ...extra] = argv;
    if (!dir || !out || extra.length > 0) {
      console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv  |  tools/installer-files.mjs --from-dir DIR OUT.tsv');
      return 64;
    }
    try {
      const gate = gateFromDirResiduals(dir);
      const rows = buildInventoryFromDir(dir);
      assertFromDirHasPlaced(gate, rows);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, tsv(rows));
      const reviewed = gate ? `; 分類 ${JSON.stringify(gate.counts)}・未同梱 ${gate.openBytes} B` : '';
      console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.filter((r) => r.sha256).length} 件; --from-dir${reviewed})`);
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  const [installer, out, ...extra] = argv;
  if (!installer || !out || extra.length > 0) {
    console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv  |  tools/installer-files.mjs --from-dir DIR OUT.tsv');
    return 64;
  }
  const inst = new Installer(installer);
  try {
    const script = new Script(inst);
    const { entries, includedEntryNums, skippedTargets } = inspectInstallTree(script, ROOT);
    const residuals = collectResidualExtracts(script, includedEntryNums, skippedTargets, (off) => streamFile(inst, script.info.dataStart, off));
    const gate = gateResiduals(installer, residuals);
    const unclassified = gate === null ? unclassifiedResiduals(residuals) : [];
    if (unclassified.length > 0) {
      throw new Error(`installer-files: 分類表のないインストーラに未分類の残余 ${unclassified.length} 件がある(分類は ci/artifacts.lock の FL Studio だけ; 表を書かない; L-127)`);
    }
    if (gate !== null) assertNoOpenResiduals(gate);
    const placed = gate === null ? [] : placedFiles(residuals, entries);
    const rows = buildInventory({ files: [...entries, ...placed], read: (off) => streamFile(inst, script.info.dataStart, off) });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, tsv(rows));
    const reviewed = gate ? `; 分類 ${JSON.stringify(gate.counts)}・未同梱 ${gate.openBytes} B` : '';
    console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.length} 件; 未展開 EXTRACTFILE 残余 ${residuals.length} 件${reviewed})`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    inst.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
