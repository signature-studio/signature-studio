#!/usr/bin/env node
// tools/installer-files.mjs INSTALLER OUT.tsv
// tools/installer-files.mjs --from-dir DIR OUT.tsv
// FL Studio のインストーラ(NSIS)または展開済みディレクトリ(MANIFEST.tsv)から、全セクションの $INSTDIR 配下ファイルの表を作る（未展開の OP_EXTRACTFILE 残余は collectResidualExtracts / RESIDUALS.tsv で機械出力する。未解決の登録変数の残余は window 列に、代入から当該命令までの生の命令列を、stop 列に宛先の導出が止まった理由を持つ。stop が jump-target の残余は source 列に、その飛び先を作った命令と操作数を持つ。指示一覧 L-033・L-127）。
// 読みは app/scripts/extract-installer.mjs と同じ(lib/nsis.mjs と lib/nsis-script.mjs)。インストーラは読むだけで、app/ は変えない。
// 表(TAB 区切り): 先頭は # で始まる方針のコメント、次が見出し、残りが行。列は guest(インストール先からの相対パス)・bytes(展開後の大きさ)・sha256(展開後)・kind(dll・exe・other)・imports。
// L-127 により全行で bytes と sha256 を計算する。imports は dll・exe・pyd の PE が import する DLL の名前(小文字、; 区切り)。
// インストール先の既定の値は会社名を含む絶対パスなので、表には書かない。installTree には中立の接頭辞(install)を渡し、表では接頭辞を外す。
// 同じ guest パスが 2 回出たら、後の物を使う。ただし複数のセクションで内容が違う場合は拒否する。行は guest パスの小文字の順。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EW_EXTRACTFILE, Installer, OP_ASSIGNVAR, streamFile } from '../app/scripts/lib/nsis.mjs';
import { Script, assertSameBytesAcrossSections, installTree, landingSourcesOf, outsideSectionGuest, registerAssignment, registerIndex } from '../app/scripts/lib/nsis-script.mjs';

const ROOT = 'install';
const NOTE = '# 全セクションの $INSTDIR 配下ファイル(接頭辞を外した相対パス)。L-127 により全行で bytes と sha256 を計算する。imports は dll・exe・pyd が import する DLL の名前(小文字、; 区切り)';
const HEADER = ['guest', 'bytes', 'sha256', 'kind', 'imports'];
const RESIDUAL_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256', 'window', 'stop', 'source'];
const OPCODE_HEADER = ['opcode', 'count'];
// Note: app/scripts/lib/nsis-script.mjs Script.string() decodes both NSIS u===3 variable tokens and literal '$' into text,
// so NSIS_VAR_RE matches known NSIS register/variable token syntax while allowing literal filenames such as '$100 Bill.wav'.
const NSIS_VAR_RE = /\$(?:(?:[0-9]|R[0-9]|v[0-9]+|CMDLINE|INSTDIR|OUTDIR|EXEDIR|LANGUAGE|TEMP|PLUGINSDIR|EXEPATH|EXEFILE|HWNDPARENT|_CLICK|_OUTDIR|WINDIR|SYSDIR|SMPROGRAMS|SMSTARTUP|DESKTOP|STARTMENU|QUICKLAUNCH|DOCUMENTS|FONTS|TEMPLATES|APPDATA|LOCALAPPDATA|PROFILE|USERAPPDATA|COMMONPROGRAMDATA)(?![0-9A-Za-z_])|(?:PROGRAMFILES|COMMONFILES)(?:32|64)?(?:\{[^}]*\}|(?![0-9A-Za-z_]))|(?:SH|LANG)\([^)]*\))/i;
export const RESERVED_TOP_NAMES = new Set(['manifest.tsv', 'residuals.tsv', 'opcodes.tsv', 'extracts.tsv']);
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
// ($0..$9, $R0..$R9) and skips the $TEMP/$PLUGINSDIR targets; an unresolved register throws there whatever its $OUTDIR (fail closed).
// entries: [guest, stream offset, section index, entry number][], one per instruction (a number that two sections both reach appears twice).
export function inspectInstallTree(script, instdir = ROOT) {
  const entries = [];
  const includedEntryNums = new Set();
  for (const [n, fullPath, off, sec] of installTree(script, instdir)) {
    const guest = fullPath.slice(instdir.length + 1);
    assertSafeGuest(guest, 'installer-files');
    includedEntryNums.add(n);
    entries.push([guest, off, sec, n]);
  }
  return { entries, includedEntryNums };
}

// The FL user-data destination (outsideSectionGuest stop 'user-data') is safe when the part after its token passes assertSafeGuest (no ':', no
// unresolved NSIS token); otherwise stop 'unsafe-guest', as for a guest under instdir.
function userDataStopOf(full) {
  try {
    assertSafeGuest(full.slice(full.indexOf('\\') + 1), 'user-data-fl-payload');
  } catch {
    return 'unsafe-guest';
  }
  return 'user-data';
}

// The guest that the EXTRACTFILE entry n outside every section puts under instdir: { guest, stop, full }. guest is null, with stop the reason, when it is
// not placed. It is not placed when outsideSectionGuest does not derive it (its stop), when it is not a safe path (stop 'unsafe-guest': assertSafeGuest,
// e.g. with an unresolved NSIS token), when the residual tables would hide a part of it (stop 'masked-name': sanitizeResidualString), or when read is
// given and the bytes are an OS-only file (stop 'os-only': osOnly; the entry stays a residual). stop is '' when guest is placed.
// full is the derived path outside instdir (outsideSectionGuest), '' when there is none. stop 'user-data' is a FL user-data destination (userDataStopOf).
export function placedGuestOf(script, n, instdir, read = null, osOnly = OS_ONLY_SHA256) {
  const { guest, stop, full } = outsideSectionGuest(script, n, instdir);
  if (guest === null) return { guest: null, stop: stop === 'user-data' ? userDataStopOf(full) : stop, full: full ?? '' };
  try {
    assertSafeGuest(guest, 'placed-fl-payload');
  } catch {
    return { guest: null, stop: 'unsafe-guest' };
  }
  if (sanitizeResidualString(guest) !== guest) return { guest: null, stop: 'masked-name' };
  if (read !== null && osOnly.has(sha256(read(script.words[n][3] >>> 0)))) return { guest: null, stop: 'os-only' };
  return { guest, stop: '' };
}

// The EXTRACTFILE entries outside every section that placedGuestOf places and that are not in includedEntryNums: { entries, placedNums }.
// entries are [guest, stream offset, section, entry number] with the section 'outside#<n>' of its own, so two placed entries that give one guest with
// different bytes are refused by assertSameBytesAcrossSections.
export function inspectPlacedOutside(script, includedEntryNums, instdir = ROOT, read = null, osOnly = OS_ONLY_SHA256) {
  const secs = script.sections();
  const entries = [];
  const placedNums = new Set();
  for (let n = 0; n < script.words.length; n++) {
    if (script.words[n][0] !== EW_EXTRACTFILE || includedEntryNums.has(n)) continue;
    if (secs.some((x) => x.codeSize > 0 && n >= x.code && n < x.code + x.codeSize)) continue;
    const { guest } = placedGuestOf(script, n, instdir, read, osOnly);
    if (guest === null) continue;
    placedNums.add(n);
    entries.push([guest, script.words[n][3] >>> 0, `outside#${n}`, n]);
  }
  return { entries, placedNums };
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

// The window of the register destination of entry n: the instructions from the nearest earlier OP_ASSIGNVAR of register regIdx
// (or from floor when there is none) up to n, inclusive. Each one is "entry:raw ints" (the opcode and the six operands), joined by ';'.
function instructionWindow(script, n, floor, regIdx) {
  let from = floor;
  for (let k = n - 1; k >= floor; k--) {
    if (script.words[k][0] === OP_ASSIGNVAR && script.words[k][1] === regIdx) {
      from = k;
      break;
    }
  }
  const items = [];
  for (let k = from; k <= n; k++) items.push(`${k}:${script.words[k].join(',')}`);
  return items.join(';');
}

// Machine-derived inventory of every EW_EXTRACTFILE not extracted by
// inspectInstallTree across all sections and outside-section code, with exact bytes & sha256 when read is supplied.
// The window (see instructionWindow) is set only for a register destination that is unresolved: in a section, the register
// has no assignment; outside every section, nothing is resolved, so the window starts at entry 0 when there is no assignment.
// The stop is why the destination stopped resolving (see assignmentOf) in a section, and why it is not placed outside every section (see
// placedGuestOf); '' when it resolved or is placed. A destination outside every section that is not placed keeps reason 'outside-section'.
// osOnly files outside every section are not placed (placedGuestOf), so they stay 'outside-section' here, with stop 'os-only'.
// The source is set only when the stop is jump-target:<t> (see jumpSourceOf); '' otherwise.
export function collectResidualExtracts(script, includedEntryNums, read = null, osOnly = OS_ONLY_SHA256) {
  const secs = script.sections();
  const sectionOf = (n) => secs.find((x) => x.codeSize > 0 && n >= x.code && n < x.code + x.codeSize);
  const out = [];
  for (let n = 0; n < script.words.length; n++) {
    const w = script.words[n];
    if (w[0] !== EW_EXTRACTFILE || includedEntryNums.has(n)) continue;
    const sec = sectionOf(n);
    const location = sec ? `section:${sec.i}` : 'outside-section';
    const rawName = safeScriptString(script, w[2]);
    const reg = registerIndex(rawName);
    let reason = 'outside-section';
    let stop = '';
    let target = rawName;
    if (sec) {
      reason = 'non-instdir';
      const a = registerAssignment(script, n, sec, rawName);
      const rhs = a.entry === null ? null : script.string(script.words[a.entry][2]);
      const value = rhs ?? rawName;
      if (a.stop !== null) {
        reason = 'unresolved-register';
        stop = a.stop;
      } else if (value.includes('$TEMP') || value.includes('$PLUGINSDIR')) {
        reason = 'temp-or-pluginsdir';
        if (rhs !== null) target = `${rawName} -> ${rhs}`;
      }
    } else {
      const placed = placedGuestOf(script, n, ROOT, read, osOnly);
      if (placed.guest !== null) {
        reason = 'placed-outside-section';
        target = `${rawName} -> ${placed.guest}`;
      } else {
        if (placed.stop === 'user-data') reason = 'user-data-outside-section';
        else stop = placed.stop;
        if (placed.full) target = `${rawName} -> ${placed.full}`;
      }
    }
    const resolved = reason === 'placed-outside-section' || reason === 'user-data-outside-section';
    const unresolved = reg >= 0 && !resolved && (!sec || reason === 'unresolved-register');
    const windowText = unresolved ? instructionWindow(script, n, sec ? sec.code : 0, reg) : '';
    const off = w[3] >>> 0;
    let bytes = '';
    let digest = '';
    if (read) {
      const data = read(off);
      bytes = String(data.length);
      digest = sha256(data);
    }
    out.push({ entry: n, location, reason, target: sanitizeResidualString(target), offset: String(off), bytes, sha256: digest, window: sanitizeResidualString(windowText), stop, source: jumpSourceOf(script, stop) });
  }
  return out;
}

// The source of a residual whose stop is jump-target:<t>: the instructions and operands that make t a jump target (landingSourcesOf), as
// 'n:op:operandIndex=value' joined by ';'. '' for any other stop.
function jumpSourceOf(script, stop) {
  const hit = /^jump-target:(\d+)$/.exec(stop);
  if (hit === null) return '';
  return landingSourcesOf(script, Number(hit[1])).map((s) => `${s.n}:${s.op}:${s.operandIndex}=${s.value}`).join(';');
}

// The diagnosis of an unplaced residual r (unplaced-fl-payload) for the installer log: the stop, target, bytes, sha256 and the first 16 bytes of the payload
// in hex (data), then the instructions n-6..n as 'n:operands' with the strings that the operands name (a candidate: an operand may be a plain number).
// Only the installer has the script and the bytes, so installer-extract --all prints it on stderr; --classify-residuals reads no installer.
export function unplacedDiagnosis(script, r, data) {
  const n = Number(r.entry);
  const lines = [`installer-extract: 診断: 未配置の残余 ${r.entry}(stop=${r.stop || r.reason}, target=${r.target}, bytes=${r.bytes}, sha256=${r.sha256}, 先頭16バイト=${data.subarray(0, 16).toString('hex')})`];
  for (let k = Math.max(0, n - 6); k <= n; k++) {
    const w = script.words[k];
    const names = w.slice(1).flatMap((v, i) => {
      const s = safeScriptString(script, v);
      return s === '' ? [] : [`o${i}=${JSON.stringify(sanitizeResidualString(s))}`];
    });
    lines.push(`  ${k}: ${w.join(',')}${names.length > 0 ? `  文字列候補: ${names.join(' ')}` : ''}`);
  }
  return lines.join('\n');
}

// The raw opcode counts across script.words, in the order of the opcode number: [opcode, count][] (no opcode names).
function opcodeCounts(script) {
  const counts = new Map();
  for (const w of script.words) {
    const op = w[0];
    counts.set(op, (counts.get(op) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0] - b[0]);
}

// Raw numeric opcode frequency summary across script.words (no hardcoded opcode names beyond 11/20/27),
// giving follow-up Task 1 the exact opcode distribution observed in the real installer.
export function formatOpcodeHistogram(script) {
  return opcodeCounts(script)
    .map(([op, count]) => `${op}:${count}`)
    .join(',');
}

export function opcodesTsv(script) {
  return [OPCODE_HEADER, ...opcodeCounts(script).map(([op, count]) => [String(op), String(count)])]
    .map((cols) => `${cols.join('\t')}\n`)
    .join('');
}

export function residualsTsv(rows) {
  return [RESIDUAL_HEADER, ...rows.map((r) => [String(r.entry), r.location, r.reason, r.target, r.offset, r.bytes, r.sha256, r.window, r.stop, r.source])]
    .map((cols) => `${cols.join('\t')}\n`)
    .join('');
}

const OPCODE_EXTRACTFILE = 20;
const RESIDUAL_CLASS_NOTE = '# RESIDUALS.tsv(未展開の OP_EXTRACTFILE)の機械分類。class: installer-only = $PLUGINSDIR・$TEMP 宛て(インストーラ専用)、in-tree = 展開ツリーに同じ sha256 の物がある、installer-or-os-only = Windows OS 用の物(OS_ONLY_SHA256 の sha256。ブラウザで動かないので同梱しない)、placed-fl-payload = セクション外の関数内の SetOutPath と登録変数の代入から導出した宛先(guest 列。outsideSectionGuest。展開済みで表にも入る)、user-data-fl-payload = FL のユーザーデータ領域($DOCUMENTS・$APPDATA・$USERAPPDATA・$LOCALAPPDATA、登録変数 $0〜$9・$R0〜$R9 の下の DirectWave・FPC・Harmor・Loops)宛て(展開しない。target 列の導出した宛先のみ)、unplaced-fl-payload = 宛先が未導出(1 件でもあれば生成は止まる)。生成: node tools/installer-files.mjs --classify-residuals DIR inputs/installer-residuals.tsv';
const RESIDUAL_CLASS_HEADER = ['entry', 'location', 'reason', 'target', 'offset', 'bytes', 'sha256', 'class', 'guest', 'evidence', 'window'];
export const RESIDUAL_CLASSES = ['installer-only', 'in-tree', 'installer-or-os-only', 'placed-fl-payload', 'user-data-fl-payload', 'unplaced-fl-payload'];
// Windows OS 用の物(installer-or-os-only)の sha256 → 名前。値は実測の RESIDUALS.tsv(復元ツリー)から取り、出典の entry 番号を直前のコメントに書く。
// ブラウザで動かない Windows 専用の物だけを入れる。FL の機能に要る物(プラグイン・データ・言語・テーマ・テンプレート)は入れない。
// 試験は注入した集合で規則を確かめる。
export const OS_ONLY_SHA256 = new Map([
  // entry 24: ASIO ドライバ DLL
  ['e3f85e294d5eda3bd214ef7f3c0f05e739cc4176786be37f0b6b815e766c9930', 'ILWASAPI2ASIO.dll'],
  // entry 26: ASIO ドライバ DLL
  ['ddaabd91595866ddb75557d692a535c82dc439e07bf02b2bbf74f484e5a6696d', 'ILWASAPI2ASIO_x64.dll'],
  // entry 28: ASIO ドライバの登録用の .bat
  ['b1302952885a60ba1cfabb47f088c8e77d65904283fe7b87f28ce082d97c658d', 'registerAsioDriver.bat'],
  // entry 30: ASIO ドライバの解除用の .bat
  ['56f966050a5bd7ca86cce447aef88fa28ab0f8982491eb0946238c7f2f51926b', 'unregisterAsioDriver.bat'],
  // entry 58: Windows 用のアンインストーラ(949976 バイト)。展開ツリーの同名の uninstall.exe(4128008 バイト)とは別の物
  ['9745970649bcd0046a13045abe18a3cf485964a5e59712a86ee7e9b4663a9a41', 'uninstall.exe'],
]);

// The guest of the first inventory row (in inventory order) with each sha256. classifyResiduals uses this rule for a duplicate sha256.
export function treeGuestBySha(inventory) {
  const byDigest = new Map();
  for (const { guest, sha256: digest } of inventory) if (!byDigest.has(digest)) byDigest.set(digest, guest);
  return byDigest;
}

// residuals: RESIDUALS.tsv の行(target は 'x -> y' の形のとき y を採る)。inventory: 展開ツリーの表(buildInventoryFromDir の行)。osOnly: OS 用の sha256 → 名前。
// 判定の順は、インストーラ専用・OS 用・導出した宛先(placed-fl-payload)・FL のユーザーデータ領域(user-data-fl-payload)・展開ツリーの順。導出した宛先を展開ツリーの同じ sha256 より優先する。
// OS 用の sha256 は、宛先が導けても placed-fl-payload にしない(Windows 専用の物をゲスト VFS の payload として扱わないため)。
// 4 分類のどれにも入らない物は作らない。unplaced-fl-payload は「宛先が未導出」の明示であり、黙って捨てない(--classify-residuals は止める)。
export function classifyResiduals(residuals, inventory, osOnly = OS_ONLY_SHA256) {
  const treeGuests = treeGuestBySha(inventory);
  return residuals.map((r) => {
    const target = r.target.split(' -> ').at(-1);
    const base = { entry: r.entry, location: r.location, reason: r.reason, target, offset: r.offset, bytes: r.bytes, sha256: r.sha256, window: r.window };
    // $TEMPLATES(SHELL の別の変数)を $TEMP と取り違えて黙って落とさないよう、語の境界で一致させる
    if (/\$(?:PLUGINSDIR|TEMP)(?![0-9A-Za-z_])/i.test(target)) {
      return { ...base, class: 'installer-only', guest: '', evidence: 'NSIS の $PLUGINSDIR か $TEMP 宛て(インストーラ専用)' };
    }
    if (osOnly.has(r.sha256)) {
      return { ...base, class: 'installer-or-os-only', guest: '', evidence: `Windows OS 用(固定 sha256): ${osOnly.get(r.sha256)}` };
    }
    if (r.reason === 'placed-outside-section') {
      return { ...base, class: 'placed-fl-payload', guest: target, evidence: '関数内の SetOutPath と登録変数の代入から導出した宛先(セクション外)' };
    }
    if (r.reason === 'user-data-outside-section') {
      return { ...base, class: 'user-data-fl-payload', guest: '', evidence: '関数内の SetOutPath と登録変数の代入から導出した FL のユーザーデータ領域の宛先(展開しない)' };
    }
    if (treeGuests.has(r.sha256)) {
      return { ...base, class: 'in-tree', guest: treeGuests.get(r.sha256), evidence: '展開ツリーに同じ sha256 の物がある' };
    }
    return { ...base, class: 'unplaced-fl-payload', guest: '', evidence: '宛先が未導出(セクション外の関数内の SetOutPath と登録変数の解決が要る)' };
  });
}

// 表の行数と残余の行数の合計が、全 OP_EXTRACTFILE の数(OPCODES.tsv の opcode 20)と一致しなければ落とす(fail-closed)。tableCount は畳む前の命令数(EXTRACTS.tsv)。
export function assertResidualTotals(tableCount, residualCount, extractCount) {
  if (tableCount + residualCount !== extractCount) {
    throw new Error(`表 ${tableCount} 件 + 残余 ${residualCount} 件 = ${tableCount + residualCount} 件が、全 OP_EXTRACTFILE ${extractCount} 件と一致しない(fail-closed)`);
  }
}

// installer-extract --all の照合(fail-closed)。全 OP_EXTRACTFILE 命令は、展開した命令(writtenNums)か未展開の残余(unwrittenNums)のどちらか 1 回だけに入る。
// writtenNums は書き込みの入力の行ごとの命令番号(guest の重複を畳む前)で、同じ番号が 2 回あれば二重に展開したことになる。
// 件数は命令の番号で数える(同じ guest を 2 命令が抽出しても 2 件)。抜ける・二重になる・OP_EXTRACTFILE でない番号が入るなら落とす。
export function assertExtractPartition(script, writtenNums, unwrittenNums) {
  const extract = new Set();
  script.words.forEach((w, n) => {
    if (w[0] === EW_EXTRACTFILE) extract.add(n);
  });
  const seen = new Set();
  for (const n of [...writtenNums, ...unwrittenNums]) {
    if (!extract.has(n)) throw new Error(`命令 ${n} は OP_EXTRACTFILE ではない(fail-closed)`);
    if (seen.has(n)) throw new Error(`命令 ${n} が展開と残余の両方、または 2 回に入っている(fail-closed)`);
    seen.add(n);
  }
  const missing = [...extract].filter((n) => !seen.has(n));
  if (missing.length > 0) throw new Error(`OP_EXTRACTFILE ${missing.length} 件が展開にも残余にもならない(命令 ${missing.join(',')}、fail-closed)`);
}

const EXTRACTS_HEADER = ['written'];

// 展開した OP_EXTRACTFILE の命令数(畳む前。展開先の guest の件数ではない)。--classify-residuals の照合に使う。
export function extractsTsv(writtenCount) {
  return [EXTRACTS_HEADER, [String(writtenCount)]].map((cols) => `${cols.join('\t')}\n`).join('');
}

export function residualClassTsv(rows) {
  return [RESIDUAL_CLASS_NOTE, RESIDUAL_CLASS_HEADER, ...rows.map((r) => [r.entry, r.location, r.reason, r.target, r.offset, r.bytes, r.sha256, r.class, r.guest, r.evidence, r.window])]
    .map((cols) => `${Array.isArray(cols) ? cols.join('\t') : cols}\n`)
    .join('');
}

// The lines of a regular TSV file (no symlink), without the # comment lines. Returns [header, ...rows] as arrays of columns.
function readRegularTsv(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`通常ファイルではない: ${file}`);
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l !== '' && !l.startsWith('#'));
  return lines.map((l) => l.split('\t'));
}

function residualRowsOf(file) {
  const [header, ...body] = readRegularTsv(file);
  if (header.join('\t') !== RESIDUAL_HEADER.join('\t')) throw new Error(`不正な RESIDUALS.tsv 見出し: ${file}`);
  return body.map((cols) => Object.fromEntries(RESIDUAL_HEADER.map((k, i) => [k, cols[i] ?? ''])));
}

function extractCountOf(file) {
  const [header, ...body] = readRegularTsv(file);
  if (header.join('\t') !== OPCODE_HEADER.join('\t')) throw new Error(`不正な OPCODES.tsv 見出し: ${file}`);
  const hit = body.filter((cols) => cols[0] === String(OPCODE_EXTRACTFILE));
  if (hit.length !== 1) throw new Error(`OPCODES.tsv に opcode ${OPCODE_EXTRACTFILE} の行が 1 つ無い: ${file}`);
  return Number(hit[0][1]);
}

function writtenCountOf(file) {
  const [header, ...body] = readRegularTsv(file);
  if (header.join('\t') !== EXTRACTS_HEADER.join('\t') || body.length !== 1 || !/^(?:0|[1-9][0-9]*)$/.test(body[0][0])) {
    throw new Error(`不正な EXTRACTS.tsv: ${file}`);
  }
  return Number(body[0][0]);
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
        // 予約名は大文字・小文字を問わずメタデータとして除く。抽出の側(selectAll)が同じ名前の物を拒否するので、物は残らない
        if (relParts.length === 0 && RESERVED_TOP_NAMES.has(ent.name.toLowerCase())) continue;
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
  if (argv[0] === '--classify-residuals') {
    const [, dir, out, ...extra] = argv;
    if (!dir || !out || extra.length > 0) {
      console.log('usage: tools/installer-files.mjs --classify-residuals DIR OUT.tsv  (DIR は展開済みツリー。RESIDUALS.tsv と OPCODES.tsv を含む)');
      return 64;
    }
    const inventory = buildInventoryFromDir(dir);
    const residuals = residualRowsOf(path.join(dir, 'RESIDUALS.tsv'));
    // 導出した宛先の行は展開済み(畳む前の命令数 EXTRACTS.tsv に入る)なので、残余の数からは外して数える。表の guest の数は同じ guest の重複で少なくなるので使わない
    const placedInTable = residuals.filter((r) => r.reason === 'placed-outside-section').length;
    assertResidualTotals(writtenCountOf(path.join(dir, 'EXTRACTS.tsv')), residuals.length - placedInTable, extractCountOf(path.join(dir, 'OPCODES.tsv')));
    const rows = classifyResiduals(residuals, inventory);
    const unplaced = rows.filter((r) => r.class === 'unplaced-fl-payload');
    if (unplaced.length > 0) {
      const stopOf = new Map(residuals.map((r) => [r.entry, r.stop || r.reason]));
      console.error(`installer-files: エラー: 宛先が未導出の残余 ${unplaced.length} 件(unplaced-fl-payload)。表を書かない(fail-closed): ${unplaced.map((r) => `${r.entry}(${stopOf.get(r.entry)})`).join(',')}`);
      return 1;
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, residualClassTsv(rows));
    const counts = RESIDUAL_CLASSES.map((c) => `${c} ${rows.filter((r) => r.class === c).length}`).join(', ');
    console.log(`installer-files: 残余 ${rows.length} 件を分類した(${counts})`);
    return 0;
  }
  if (argv[0] === '--from-dir') {
    const [, dir, out, ...extra] = argv;
    if (!dir || !out || extra.length > 0) {
      console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv  |  tools/installer-files.mjs --from-dir DIR OUT.tsv');
      return 64;
    }
    const rows = buildInventoryFromDir(dir);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, tsv(rows));
    console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.filter((r) => r.sha256).length} 件; --from-dir)`);
    return 0;
  }
  const [installer, out, ...extra] = argv;
  if (!installer || !out || extra.length > 0) {
    console.log('usage: tools/installer-files.mjs INSTALLER OUT.tsv  |  tools/installer-files.mjs --from-dir DIR OUT.tsv');
    return 64;
  }
  const inst = new Installer(installer);
  try {
    const script = new Script(inst);
    const { entries, includedEntryNums } = inspectInstallTree(script, ROOT);
    const read = (off) => streamFile(inst, script.info.dataStart, off);
    const placed = inspectPlacedOutside(script, includedEntryNums, ROOT, read);
    const all = [...entries, ...placed.entries];
    assertSameBytesAcrossSections(all, read);
    const residuals = collectResidualExtracts(script, includedEntryNums, read);
    const rows = buildInventory({ files: all, read });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, tsv(rows));
    console.log(`installer-files: ${rows.length} 件を書いた(sha256 がある物は ${rows.length} 件; 導けた宛先 ${placed.placedNums.size} 件を含む。残余 ${residuals.length} 件)`);
    return 0;
  } finally {
    inst.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
