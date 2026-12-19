#!/usr/bin/env node
// tools/installer-extract.mjs INSTALLER OUT_DIR (--all [--classes CLASSES.tsv] | [--file GUEST]... [ENTRY...]) : FL Studio のインストーラ(NSIS)が入れるファイルを、OUT_DIR の下に、インストール先からの相対パス(\ を / にして)で書く。--classes 指定時は残余の分類表を展開前に照合する。
// --all は installTree が返す全セクションの $INSTDIR 配下ファイルを単一パスで展開し、それ以外の全 OP_EXTRACTFILE（opcode 20: Section 0 外・$TEMP/$PLUGINSDIR スキップ・非 $INSTDIR；bytes/sha256 付き）を OUT_DIR/RESIDUALS.tsv へ機械出力し、全スクリプト命令の生 opcode ヒストグラムを標準出力へ記録する(L-127 Stage 1)。それ以外の ENTRY は行の形で分ける: \ で終わる物は接頭辞(その下の全ファイル)、\ で終わらない物は完全なパス(--file GUEST と同じ; 内蔵プラグイン DLL/バイナリ用の ci/plugin-builtin-prefixes.txt 等)。
// 読みは tools/installer-files.mjs と同じ(app/scripts/lib の nsis.mjs と nsis-script.mjs を読むだけ。app/ は変えない)。
// 接頭辞と完全なパスは、大文字・小文字を区別しない。完全なパスは、インストール先からの完全なパス(ルート直下の FL64.exe など)。一致する物が無い接頭辞は標準エラーに警告を出して続ける。一覧に無い完全なパスが 1 つでもあれば、1 で終わり、何も書かない。一致が全く無ければ 1 で終わる。
// 同じ guest パスが 2 回出たら、後の物を使う(extract-installer.mjs と同じ)。OUT_DIR/MANIFEST.tsv に、guest・bytes・sha256 の表を書く(guest の小文字の順)。
// 会社名を含む絶対パスは、どちらにも書かない(インストール先の接頭辞を外す)。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Installer, streamFile } from '../app/scripts/lib/nsis.mjs';
import { Script, installTree } from '../app/scripts/lib/nsis-script.mjs';
import { RESERVED_TOP_NAMES, assertExtractsAccounted, assertResidualsClassified, assertSafeGuest, collectResidualExtracts, formatOpcodeHistogram, inspectInstallTree, readResidualClassification, residualsTsv } from './installer-files.mjs';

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
  const classes = rest[0] === '--all' && rest[1] === '--classes' && rest.length === 3 ? rest[2] : undefined;
  const prefixes = [];
  const guests = [];
  if (!allMode) {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--file') guests.push(rest[++i]);
      else if (rest[i].endsWith('\\')) prefixes.push(rest[i]);
      else guests.push(rest[i]);
    }
  }
  const usage = 'usage: tools/installer-extract.mjs INSTALLER OUT_DIR (--all [--classes CLASSES.tsv] | [--file GUEST]... [ENTRY...])';
  if (
    !installer ||
    !outDir ||
    rest.length === 0 ||
    (allMode && rest.length !== 1 && !classes) ||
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
    if (allMode) {
      const { entries, includedEntryNums } = inspectInstallTree(script, ROOT);
      rows = selectAll(entries);
      residuals = collectResidualExtracts(script, includedEntryNums, read);
      assertExtractsAccounted(script, includedEntryNums, residuals);
      if (classes) {
        const classification = readResidualClassification(classes);
        const guests = new Set(classification.filter((r) => r.class === 'in-tree' || r.class === 'placed-fl-payload').map((r) => r.guest.toLowerCase()));
        const inventory = rows.filter((r) => guests.has(r.guest.toLowerCase())).map(({ guest, off }) => {
          const data = read(off);
          return { guest, bytes: String(data.length), sha256: sha256(data) };
        });
        assertResidualsClassified(residuals, classification, inventory);
      }
    } else {
      const files = installTree(script, ROOT).map(([, p, off]) => [p.slice(ROOT.length + 1), off]);
      const exact = selectExact(files, guests);
      const missing = guests.filter((g) => !exact.some((r) => r.guest.toLowerCase() === g.toLowerCase()));
      if (missing.length > 0) {
        for (const g of missing) console.error(`installer-extract: エラー: 一覧に無い完全なパス ${g}`);
        return 1;
      }
      const picked = new Map();
      for (const r of [...selectFiles(files, prefixes), ...exact]) picked.set(r.guest.toLowerCase(), r);
      rows = [...picked.keys()].sort().map((key) => picked.get(key));
      for (const p of prefixes) {
        if (!rows.some((r) => r.guest.toLowerCase().startsWith(p.toLowerCase()))) console.error(`installer-extract: 警告: 接頭辞 ${p} に一致する物が無い`);
      }
    }
    if (rows.length === 0) {
      console.error('installer-extract: 一致が 1 件も無い');
      return 1;
    }
    const manifest = ['guest\tbytes\tsha256\n'];
    for (const { guest, off } of rows) {
      const data = read(off);
      place(path.join(outDir, ...guest.split('\\')), data);
      manifest.push(`${guest}\t${data.length}\t${sha256(data)}\n`);
    }
    fs.writeFileSync(path.join(outDir, 'MANIFEST.tsv'), manifest.join(''));
    if (residuals !== null) {
      fs.writeFileSync(path.join(outDir, 'RESIDUALS.tsv'), residualsTsv(residuals));
    }
    if (allMode) {
      const resBytes = residuals.reduce((sum, r) => sum + Number(r.bytes), 0);
      console.log(`installer-extract: ${rows.length} 件を書いた(--all; 全セクションの $INSTDIR, 未展開 EXTRACTFILE ${residuals.length} 件 / ${resBytes} B を RESIDUALS.tsv へ記録; opcodes: ${formatOpcodeHistogram(script)})`);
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
