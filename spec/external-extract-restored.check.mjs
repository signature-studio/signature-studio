#!/usr/bin/env node
// spec/external-extract-restored.check.mjs : tools/external-inputs の取り出しを、復元した実物の外部プラグインのインストーラに当てて確かめる。
// 対象: lift/out-app/external の Vital(Inno Setup 6.7.0)、lift/out-app/external-extra の massive-xl の Massive XL (InstallAware)、small の Sylenth1(zip)・
// MAIM(Inno Setup 6.4.0.1)・Valhalla Room(Inno Setup 5.5.7)・Fresh Air(zip)、softube のブロック圧縮 NSIS 7 件、kilohearts の入れ子 zip の VST3 行の全件。
// この確かめは、復元したグループの作業だけが accept で名指して実行する。spec/*.test.mjs ではないので Tier-0 は拾わない(除外の記載も要らない)。
// 復元したグループのフォルダは installer が揃っていなければ失敗する。復元していないグループは skip する(small だけの作業者は Massive XL を確かめない)。
// どのグループも復元していなければ失敗する(確かめる物が無いのに合格にしない)。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkDir, lockEntry } from '../tools/external-inputs/check.mjs';
import { innoFiles, innoVersion } from '../tools/external-inputs/inno.mjs';
import { extraInstallers, installerBinaries, matchPathRows, vst3Rows } from '../tools/external-inputs/extract.mjs';
import { isPe } from '../tools/external-inputs/pe.mjs';
import { nsisBlockFiles } from '../tools/external-inputs/nsis.mjs';
import { sevenZipList, sevenZipRead } from '../tools/external-inputs/sevenzip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTERNAL_DIR = path.join(ROOT, 'lift/out-app/external');
const EXTRA_DIR = path.join(ROOT, 'lift/out-app/external-extra');
const MASSIVE_DIR = path.join(EXTRA_DIR, 'massive-xl');
const SMALL_DIR = path.join(EXTRA_DIR, 'small');
const SOFTUBE_DIR = path.join(EXTRA_DIR, 'softube');
const KILO_DIR = path.join(EXTRA_DIR, 'kilohearts');
const LOCK = fs.readFileSync(path.join(ROOT, 'ci/artifacts.lock'), 'utf8');
const PLUGIN_TSV = fs.readFileSync(path.join(ROOT, 'inputs/external-plugins.tsv'), 'utf8');
const EXTRA_TSV = fs.readFileSync(path.join(ROOT, 'ci/external-extra.tsv'), 'utf8');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

ok('どのグループも復元されていない(この確かめは復元したグループの作業でだけ実行する)',
  [EXTERNAL_DIR, MASSIVE_DIR, SMALL_DIR, SOFTUBE_DIR, KILO_DIR].some((d) => fs.existsSync(d)), true);

/**
 * whether the installer `name` of the group folder `dir` is here to check. A folder that is not restored is skipped (a worker restores only the groups its Issue
 * names). A restored folder must have the installer: a missing one fails.
 */
function checkable(dir, name, what) {
  if (fs.existsSync(path.join(dir, name))) return true;
  if (!fs.existsSync(dir)) console.log(`skip ${path.basename(dir)} が無いので、${what} を試さない(この作業は復元していない)`);
  else {
    failed++;
    console.log(`FAIL ${name} が無い(${path.basename(dir)} は復元されている。${what} を空振りの合格にしない)`);
  }
  return false;
}

if (checkable(EXTERNAL_DIR, 'VitalInstaller.exe', 'Vital の innoFiles')) {
  const buf = fs.readFileSync(path.join(EXTERNAL_DIR, 'VitalInstaller.exe'));
  ok('innoVersion は Vital のインストーラを 6.7.0 と判定する', innoVersion(buf), '6.7.0');
  const files = innoFiles(buf);
  ok('innoFiles は Vital の 6 件を、SHA-256 の照合を通して返す', files.map((f) => f.dest), [
    '{app}\\Vital.exe', '{code:GetVST3Dir}\\Vital.vst3', '{code:GetVST64Dir}\\Vital.dll', '{code:GetCLAPDir}\\Vital.clap',
    '{app}\\stub\\vc_redist.x64.exe', '{app}\\installer_icon.ico',
  ]);
  const v3 = files.find((f) => f.dest === '{code:GetVST3Dir}\\Vital.vst3');
  ok('Vital.vst3 は PE で、Authenticode の署名と同じ SHA-256 を持つ', [isPe(v3.data), sha256(v3.data)], [true, 'a622a2c99b4066cd7945a4ab9bbdd698e7632a30702f6f0a7ccbf26a56b576e1']);
}

const MASSIVE = 'Massive XL 2.0.1 Setup PC.exe';
const MASSIVE_SHA = '2dd57547fb73f49d432c685387a72ae5619e1155de534579244fbc34ebd71659';
if (checkable(MASSIVE_DIR, MASSIVE, 'Massive XL の取り出し')) {
  const massiveFile = path.join(MASSIVE_DIR, MASSIVE);
  ok('Massive XL のインストーラは ci/artifacts.lock の大きさと sha256 のとおり', checkDir([lockEntry(LOCK, `installers/${MASSIVE}`)], MASSIVE_DIR).ok, true);
  const bins = matchPathRows(vst3Rows(PLUGIN_TSV, MASSIVE), sevenZipList(massiveFile).paths, (item) => sevenZipRead(massiveFile, item));
  ok('Massive XL の VST3 は PE で、TSV の大きさと sha256 のとおりに 7-Zip で取り出せる', bins.map((b) => [b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Massive XL.vst3', true, 92751856, MASSIVE_SHA],
  ]);
}

if (fs.existsSync(SOFTUBE_DIR)) {
  const installers = extraInstallers(EXTRA_TSV, 'softube');
  ok('softube の 7 件のインストーラは ci/artifacts.lock の大きさと sha256 のとおりに復元されている', checkDir(installers.map((x) => lockEntry(LOCK, x.key)), SOFTUBE_DIR).ok, true);
  const rows = PLUGIN_TSV.split(/\r?\n/).slice(1).map((ln) => ln.split('\t'));
  const expected = [1, 4, 4, 1, 4, 0, 1];
  ok('softube: 各インストーラの対象 PE 件数(スキャナは対象外)', installers.map(({ name }) => rows.filter((r) => r[1] === name).length), expected);
  for (const { name, slug } of installers) {
    ok(`${slug}: メタ情報が lock-verified`, /^lock-verified: true\r?$/m.test(fs.readFileSync(path.join(SOFTUBE_DIR, `${slug}.meta.txt`), 'utf8')), true);
    const catalog = nsisBlockFiles(path.join(SOFTUBE_DIR, name));
    const want = rows.filter((r) => r[1] === name).map((r) => [r[3], r[2], Number(r[4]), r[9]]).sort();
    const got = catalog.flatMap(({ path: p, data }) => {
      const coff = data.readUInt32LE(0x3c) + 4;
      if (data.readUInt16LE(coff) !== 0x8664 || data.readUInt16LE(coff + 20) !== 0x20b) return [];
      const format = p.endsWith('.vst3') ? 'VST3(ローダー)' : p.endsWith('.dll') ? 'VST2' : p.endsWith('.ssx') ? '共有コア(SSX)' : null;
      return format ? [[p.replace(/Softube(?=[ /])/g, '<提供元>'), format, data.length, sha256(data)]] : [];
    }).sort();
    ok(`${slug}: 対象 PE 全件のパス・形式・サイズ・SHA-256 が TSV と一致`, got, want);
  }
  const out = fs.mkdtempSync(path.join(ROOT, '.tmp-extract-softube-'));
  try {
    const args = [path.join(ROOT, 'tools/external-inputs/extract.mjs'), '--extra', 'softube', out];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    ok('softube: --extra はロックと全行の照合を通過する', [result.status, result.stderr], [0, '']);
    if (result.status === 0) {
      const extracted = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
      const inventory = rows.filter((r) => installers.some(({ name }) => name === r[1]));
      ok('softube: --extra が書いたファイルは VST3・VST2・SSX の全行の大きさと SHA-256 に一致する',
        [extracted.length, inventory.every(([plugin, , , relative, bytes, , , , , digest]) => {
          // the TSV masks the vendor name as <提供元>; the extracted file keeps the installer's own name
          const dest = path.join(out, plugin.toLowerCase().replace(/[^a-z0-9]+/g, '-'), path.posix.basename(relative.replace(/<提供元>/g, 'Softube')));
          if (!fs.existsSync(dest)) return false;
          const data = fs.readFileSync(dest);
          return data.length === Number(bytes) && sha256(data) === digest;
        })], [15, true]);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
} else {
  console.log('skip softube が無いので、7 件の NSIS を試さない(この作業は復元していない)');
}

const KILO = extraInstallers(EXTRA_TSV, 'kilohearts')[0];
if (checkable(KILO_DIR, KILO.name, 'Kilohearts の入れ子 zip の取り出し')) {
  ok('Kilohearts の installer は ci/artifacts.lock の大きさと sha256 のとおりに復元されている', checkDir([lockEntry(LOCK, KILO.key)], KILO_DIR).ok, true);
  const rows = vst3Rows(PLUGIN_TSV, KILO.name);
  ok('Kilohearts: inputs/external-plugins.tsv に抽出対象の VST3 行がある', rows.length > 0, true);
  const bins = installerBinaries(path.join(KILO_DIR, KILO.name), rows);
  ok('Kilohearts: VST3 行の全件が入れ子の zip から取り出せ、件数が VST3 行の件数と一致する', bins.length, rows.length);
  ok('Kilohearts: 取り出した各 VST3 の大きさと SHA-256 が TSV の行と一致する',
    bins.map((b) => [b.plugin, b.data.length, b.sha256]).sort(), rows.map((r) => [r.plugin, r.bytes, r.sha256]).sort());
}

const SYLENTH = 'Sylenth1 v3.075.zip';
const MAIM = 'Maim-1.1.1-Windows.exe';
const VALHALLA = 'Setup Valhalla Room v2.0.5.exe';
const FRESH = 'Fresh Air.Win.zip';
const smallItem = (name) => path.join(SMALL_DIR, name);

if (checkable(SMALL_DIR, SYLENTH, 'Sylenth1 の取り出し')) {
  const bins = installerBinaries(smallItem(SYLENTH), vst3Rows(PLUGIN_TSV, SYLENTH));
  ok('Sylenth1 の VST3 とそのローダーは、伏せ字の行が zip の 1 項目ずつに当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Sylenth1 ローダー', 'Sylenth1.vst3', true, 6656, '51f327ac661c63d74df257fd096b950cc1f07d02a87591c905b8036b6eb1e2b4'],
    ['Sylenth1', 'Sylenth1.vst3', true, 9724008, '43df78fb10151572977fe944e8985667d2a911bb1ea3b47f908d02ecb8cda5fc'],
  ]);
}
if (checkable(SMALL_DIR, FRESH, 'Fresh Air の取り出し')) {
  const bins = installerBinaries(smallItem(FRESH), vst3Rows(PLUGIN_TSV, FRESH));
  ok('Fresh Air の VST3 は、行の先頭フォルダ(Fresh Air.Win)が zip に無くても項目に当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Fresh Air', 'Fresh Air.vst3', true, 250368, '58b22db6b2cd32cfc08e11ebe1fbabd4246cae8cf30fe39c53ada5886ef5aaaf'],
  ]);
}
if (checkable(SMALL_DIR, MAIM, 'MAIM(Inno Setup 6.4.0.1)の取り出し')) {
  const bins = installerBinaries(smallItem(MAIM), vst3Rows(PLUGIN_TSV, MAIM));
  ok('MAIM(Inno Setup 6.4.0.1)の VST3 は、7-Zip で開けず Inno Setup として、行の内部名で 1 件に当たり、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['MAIM', 'Maim.vst3', true, 8948224, 'ccfdb841a4201e77528bbffad1f747d3cbe98f2c5def9e5c49b157d0e22f0592'],
  ]);
}
if (checkable(SMALL_DIR, VALHALLA, 'Valhalla Room(Inno Setup 5.5.7)の取り出し')) {
  const bins = installerBinaries(smallItem(VALHALLA), vst3Rows(PLUGIN_TSV, VALHALLA));
  ok('Valhalla Room(Inno Setup 5.5.7)の VST3 は、7-Zip で開けず Inno Setup として、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.plugin, b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['Valhalla Room', 'ValhallaRoom.vst3', true, 4051456, '2ff9c28dfc927c24535518a978ed85dbc4d0c37c432db69eb04b3190065a7c98'],
  ]);
}

process.exitCode = failed ? 1 : 0;
