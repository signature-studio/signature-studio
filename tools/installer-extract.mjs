#!/usr/bin/env node
// tools/installer-extract.mjs INSTALLER OUT_DIR (--all | [--file GUEST]... [ENTRY...]) : FL Studio のインストーラ(NSIS)が入れるファイルを、OUT_DIR の下に、インストール先からの相対パス(\ を / にして)で書く。
// --all は installTree が返す全セクションの $INSTDIR 配下ファイルに、セクション外の関数内で宛先が導ける物（inspectPlacedOutside・placed-fl-payload）を加えて単一パスで展開し、それ以外の全 OP_EXTRACTFILE（セクション外・$TEMP/$PLUGINSDIR スキップ・非 $INSTDIR；bytes/sha256 付き。placed-fl-payload の行を含む）を OUT_DIR/RESIDUALS.tsv へ機械出力する。stop が jump-target の行は、source 列に飛び先を作った命令と操作数（n:op:operandIndex=value）を書く。全 OP_EXTRACTFILE の命令は、展開した命令か残余のどちらか 1 回だけに入らなければ、何も書かずに 1 で終わる(命令番号での fail-closed。assertExtractPartition)。残余も展開も同じ命令の走査から作るので、ここで検出するのは命令の二重(節の範囲の重なり)だけである。独立な件数の照合は --classify-residuals が、展開数(EXTRACTS.tsv)と残余の数を OPCODES.tsv の opcode 20 と突き合わせて行う。展開した命令数（畳む前）は OUT_DIR/EXTRACTS.tsv へ記録する。さらに、全スクリプト命令の生 opcode ヒストグラムを標準出力と OUT_DIR/OPCODES.tsv（番号・件数の 2 列）へ記録する(L-127 Stage 1)。それ以外の ENTRY は行の形で分ける: \ で終わる物は接頭辞(その下の全ファイル)、\ で終わらない物は完全なパス(--file GUEST と同じ; 内蔵プラグイン DLL/バイナリ用の ci/plugin-builtin-prefixes.txt 等)。
// 読みは tools/installer-files.mjs と同じ(app/scripts/lib の nsis.mjs と nsis-script.mjs を読むだけ。app/ は変えない)。
// 接頭辞と完全なパスは、大文字・小文字を区別しない。完全なパスは、インストール先からの完全なパス(ルート直下の FL64.exe など)。一致する物が無い接頭辞は標準エラーに警告を出して続ける。一覧に無い完全なパスが 1 つでもあれば、1 で終わり、何も書かない。一致が全く無ければ 1 で終わる。
// 節の中の宛先が確定しない登録変数(代入が解決できない $0 など)が 1 件でもあれば、出力先を問わず 1 で終わり、何も書かない(--all と接頭辞・完全なパスの指定とも)。節の外の未解決は、--all では残余(RESIDUALS.tsv)に記録して続け、接頭辞・完全なパスの指定では展開しない(節の外の命令は installTree の対象ではない)。
// 同じ guest パスが 2 回出たら、後の物を使う(extract-installer.mjs と同じ)。ただし 2 つのセクションに跨り内容が違うなら、どちらが入るかはセクションの選択で決まるので、1 で終わり何も書かない。OUT_DIR/MANIFEST.tsv に、guest・bytes・sha256 の表を書く(guest の小文字の順)。
// 会社名を含む絶対パスは、どちらにも書かない(インストール先の接頭辞を外す)。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Installer, streamFile } from '../app/scripts/lib/nsis.mjs';
import { Script, assertSameBytesAcrossSections, installTree } from '../app/scripts/lib/nsis-script.mjs';
import {
  RESERVED_TOP_NAMES,
  assertExtractPartition,
  assertSafeGuest,
  classifyResiduals,
  collectResidualExtracts,
  extractsTsv,
  formatOpcodeHistogram,
  inspectInstallTree,
  inspectPlacedOutside,
  opcodesTsv,
  residualsTsv,
  unplacedDiagnosis,
} from './installer-files.mjs';

const ROOT = 'install';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function checkGuest(guest) {
  assertSafeGuest(guest, 'installer-extract');
  if (RESERVED_TOP_NAMES.has(guest.split('\\')[0].toLowerCase())) {
    throw new Error(`installer-extract: 予約済みファイル名と衝突: ${JSON.stringify(guest)}`);
  }
}

// files: [guest, stream offset][]. Returns { guest, off } for all entries (deduped case-insensitively, last-wins), sorted by lower-case guest path.
export function selectAll(files) {
  const last = new Map();
  for (const [guest, off] of files) {
    checkGuest(guest);
    last.set(guest.toLowerCase(), { guest, off });
  }
  return [...last.keys()].sort().map((key) => last.get(key));
}

// files: [guest, stream offset][]. Returns { guest, off } of the files whose guest path starts with one of the prefixes (case-insensitive), sorted by the lower-case guest path.
export function selectFiles(files, prefixes) {
  const last = new Map();
  for (const [guest, off] of files) last.set(guest.toLowerCase(), { guest, off });
  const lower = prefixes.map((p) => p.toLowerCase());
  return [...last.keys()].sort()
    .filter((key) => lower.some((p) => key.startsWith(p)))
    .map((key) => {
      const row = last.get(key);
      checkGuest(row.guest);
      return row;
    });
}

// files: [guest, stream offset][]. Returns { guest, off } of the files whose guest path equals one of the given full paths (case-insensitive), sorted by the lower-case guest path.
export function selectExact(files, guests) {
  const last = new Map();
  for (const [guest, off] of files) last.set(guest.toLowerCase(), { guest, off });
  const want = new Set(guests.map((g) => g.toLowerCase()));
  return [...last.keys()].sort()
    .filter((key) => want.has(key))
    .map((key) => {
      const row = last.get(key);
      checkGuest(row.guest);
      return row;
    });
}

function place(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
}

function main(argv) {
  const [installer, outDir, ...rest] = argv;
  const allMode = rest.includes('--all');
  const prefixes = [];
  const guests = [];
  if (!allMode) {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--file') guests.push(rest[++i]);
      else if (rest[i].endsWith('\\')) prefixes.push(rest[i]);
      else guests.push(rest[i]);
    }
  }
  const usage = 'usage: tools/installer-extract.mjs INSTALLER OUT_DIR (--all | [--file GUEST]... [ENTRY...])   (\\ で終わる ENTRY は接頭辞。それ以外は完全なパスで、\\ で終わらない)';
  if (
    !installer ||
    !outDir ||
    rest.length === 0 ||
    (allMode && rest.length !== 1) ||
    (!allMode && ((prefixes.length === 0 && guests.length === 0) || !prefixes.every((p) => p.length > 1) || !guests.every((g) => g && !g.endsWith('\\'))))
  ) {
    console.log(usage);
    return 64;
  }
  const inst = new Installer(installer);
  try {
    const script = new Script(inst);
    const read = (off) => streamFile(inst, script.info.dataStart, off);
    let rows;
    let residuals = null;
    let placedCount = 0;
    let writtenCount = 0;
    if (allMode) {
      const { entries, includedEntryNums } = inspectInstallTree(script, ROOT);
      const placed = inspectPlacedOutside(script, includedEntryNums, ROOT, read);
      const all = [...entries, ...placed.entries];
      rows = selectAll(all);
      assertSameBytesAcrossSections(all, read);
      residuals = collectResidualExtracts(script, includedEntryNums, read);
      const writtenNums = all.map(([, , , n]) => n);
      const unwrittenNums = residuals.filter((r) => !placed.placedNums.has(r.entry)).map((r) => r.entry);
      assertExtractPartition(script, writtenNums, unwrittenNums);
      writtenCount = writtenNums.length;
      placedCount = placed.placedNums.size;
    } else {
      const unresolved = [];
      const files = installTree(script, ROOT, unresolved).map(([, p, off, sec]) => [p.slice(ROOT.length + 1), off, sec]);
      if (unresolved.length > 0) {
        console.error(`installer-extract: エラー: 宛先が確定しない登録変数 ${unresolved.length} 件がある(${unresolved.map((u) => `命令 ${u.n}: ${u.reason}`).join(', ')})。指定の範囲に入るかを判定できないので止める`);
        return 1;
      }
      const exact = selectExact(files, guests);
      const missing = guests.filter((g) => !exact.some((r) => r.guest.toLowerCase() === g.toLowerCase()));
      if (missing.length > 0) {
        for (const g of missing) console.error(`installer-extract: エラー: 一覧に無い完全なパス ${g}`);
        return 1;
      }
      const picked = new Map();
      for (const r of [...selectFiles(files, prefixes), ...exact]) picked.set(r.guest.toLowerCase(), r);
      rows = [...picked.keys()].sort().map((key) => picked.get(key));
      assertSameBytesAcrossSections(files.filter(([guest]) => picked.has(guest.toLowerCase())), read);
      for (const p of prefixes) {
        if (!rows.some((r) => r.guest.toLowerCase().startsWith(p.toLowerCase()))) console.error(`installer-extract: 警告: 接頭辞 ${p} に一致する物が無い`);
      }
    }
    if (rows.length === 0) {
      console.error('installer-extract: 一致が 1 件も無い');
      return 1;
    }
    const manifest = ['guest\tbytes\tsha256\n'];
    const inventory = [];
    for (const { guest, off } of rows) {
      const data = streamFile(inst, script.info.dataStart, off);
      const digest = sha256(data);
      place(path.join(outDir, ...guest.split('\\')), data);
      manifest.push(`${guest}\t${data.length}\t${digest}\n`);
      inventory.push({ guest, sha256: digest });
    }
    fs.writeFileSync(path.join(outDir, 'MANIFEST.tsv'), manifest.join(''));
    if (residuals !== null) {
      fs.writeFileSync(path.join(outDir, 'RESIDUALS.tsv'), residualsTsv(residuals));
      fs.writeFileSync(path.join(outDir, 'OPCODES.tsv'), opcodesTsv(script));
      fs.writeFileSync(path.join(outDir, 'EXTRACTS.tsv'), extractsTsv(writtenCount));
      const classes = classifyResiduals(residuals, inventory);
      residuals.forEach((r, i) => {
        if (classes[i].class === 'unplaced-fl-payload') console.error(unplacedDiagnosis(script, r, read(Number(r.offset))));
      });
    }
    if (allMode) {
      const resBytes = residuals.reduce((sum, r) => sum + Number(r.bytes), 0);
      console.log(`installer-extract: ${rows.length} 件を書いた(--all; 全セクションの $INSTDIR と、関数内の宛先が導けた placed-fl-payload ${placedCount} 件を展開。残余 ${residuals.length} 件 / ${resBytes} B を RESIDUALS.tsv へ記録(placed を含む); opcodes: ${formatOpcodeHistogram(script)})`);
    } else {
      console.log(`installer-extract: ${rows.length} 件を書いた(接頭辞 ${prefixes.length} 件)`);
    }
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
