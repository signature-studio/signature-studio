#!/usr/bin/env node
// spec/plugin-rows.test.mjs : app/scripts/lib/plugin-rows.mjs(lift/plugins/<名前>/plugin.tsv の行を、抽出の表と seed の表の行にする)を、一時の plugin.tsv で確かめる。
// Balance の行は、表(ci/extract-dlls.tsv・vfs-seed-idle1.tsv)に在った行と同じ文字列になることを確かめる。一時のフォルダは .tmp-spec-pr-* に作り、終わったら消す。終了コード 0 = 全部通った。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pluginRows;
try {
  ({ pluginRows } = await import(pathToFileURL(path.join(ROOT, 'app/scripts/lib/plugin-rows.mjs')).href));
} catch (e) {
  console.log(`FAIL import: ${e.message}`);
  process.exit(1);
}
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};

const HEADER = ['key', 'guest', 'role', 'sha256', 'size', 'hook', 'args', 'omit'].join('\t');
const SHA_BALANCE = 'a399cbe060ec3002a920f62fdcc2a2fb36bb1f3918281e01cdd5fc70724b8064';
const SHA_FILTER = 'f4801444224236132b61983b7b81d0d3f89395085a1dc5430653a5edb7273d6c';
const SHA_DELAY = 'c4fed60da5034d5c04019a4992563334aa6eb89e2adc211214aaca520ea928fc';
const SHA_REVERB = '892423bcce3d516eb42d303566e8a15a23a9ae9014fbc589c79afa542019ba40';
const GUEST = 'C:\\Program Files\\Image-Line\\FL Studio 21\\';
const BALANCE_ROW = ['effects.fruity-balance.fruity_balance_x64.dll', 'Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll', '本体', SHA_BALANCE, '3718656', 'existing', '--pdata', '0x2c13a0'].join('\t');

const tmp = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-pr-'));
// 一時のフォルダを作り、その中の plugin.tsv を書く(files: フォルダ名 → 中身)
function plugins(files) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  for (const [folder, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    if (text !== null) fs.writeFileSync(path.join(dir, folder, 'plugin.tsv'), text);
  }
  return dir;
}
// 例外の文言(失敗なら文言を返し、通れば 'no error')
function error(dir) {
  try {
    pluginRows(dir);
    return 'no error';
  } catch (e) {
    return e.message;
  }
}

try {
  // 1. Balance の 1 行。host の先はキー(Issue #1379)。ss-build の plugins 段が読む名前と同じ
  const b = plugins({ 'fruity-balance': `${HEADER}\n${BALANCE_ROW}\n` });
  const rb = pluginRows(b);
  ok('Balance: 抽出の行は、鍵の名前の host の先(installer の名前・host の先・SHA-256)',
    rb.extract.map((r) => r.join('\t')), [`fruity balance_x64.dll\tlift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll\t${SHA_BALANCE}`]);
  ok('Balance: seed の行は、guest の絶対パス・host の先(末尾が鍵)・SHA-256',
    rb.seed.map((r) => r.join('\t')), [`${GUEST}Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll\tlift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.fruity-balance.fruity_balance_x64.dll\t${SHA_BALANCE}`]);

  // 1b. Shared\Reverb_x64.dll(#1429): 親のフォルダが無いので、seed の先は inputs/install の直下(キー名)。補助の行
  const rv = pluginRows(plugins({ reverb: `${HEADER}\nreverb_x64.dll\tShared\\Reverb_x64.dll\t補助\t${SHA_REVERB}\t492544\tnone\t--pdata\t-\n` }));
  ok('Shared: 抽出の行は、installer の名前・host の先(鍵)・SHA-256。seed の先は inputs/install の直下',
    [rv.extract.map((r) => r.join('\t')), rv.seed.map((r) => r.join('\t'))],
    [[`reverb_x64.dll\tlift/out-plugins/reverb_x64.dll\t${SHA_REVERB}`], [`${GUEST}Shared\\Reverb_x64.dll\tlift/out-idle1/inputs/install/reverb_x64.dll\t${SHA_REVERB}`]]);

  // 2. 2 つのフォルダ。キーの順に並ぶ(zeta は alpha の後)。補助の DLL も行になる
  const two = plugins({
    zeta: `${HEADER}\neffects.zeta.z.dll\tPlugins\\Fruity\\Effects\\Zeta Box\\Zeta Box_x64.dll\t本体\t${SHA_FILTER}\t100\tnone\t\t-\n`,
    alpha: `# 注釈\n\n${HEADER}\neffects.alpha.a.dll\tPlugins\\Fruity\\Effects\\Alpha Box\\Alpha Box_x64.dll\t本体\t${SHA_DELAY}\t200\trva:0x10,0x20,0x30\t--pdata --x\t0x100,0x200\neffects.alpha.helper.dll\tPlugins\\Fruity\\Effects\\Alpha Box\\helper.dll\t補助\t${SHA_BALANCE}\t300\tnone\t\t-\n`,
  });
  const r2 = pluginRows(two);
  ok('2 フォルダ: 抽出の行は鍵の順(alpha の 2 行、zeta の 1 行)。host の先は鍵',
    r2.extract.map((r) => r.join('\t')), [
      `alpha box_x64.dll\tlift/out-plugins/effects.alpha.a.dll\t${SHA_DELAY}`,
      `helper.dll\tlift/out-plugins/effects.alpha.helper.dll\t${SHA_BALANCE}`,
      `zeta box_x64.dll\tlift/out-plugins/effects.zeta.z.dll\t${SHA_FILTER}`,
    ]);
  ok('2 フォルダ: seed の行は、guest の絶対パス・host の先(フォルダの階層・末尾が鍵)・SHA-256',
    r2.seed.map((r) => r.join('\t')), [
      `${GUEST}Plugins\\Fruity\\Effects\\Alpha Box\\Alpha Box_x64.dll\tlift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.alpha.a.dll\t${SHA_DELAY}`,
      `${GUEST}Plugins\\Fruity\\Effects\\Alpha Box\\helper.dll\tlift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.alpha.helper.dll\t${SHA_BALANCE}`,
      `${GUEST}Plugins\\Fruity\\Effects\\Zeta Box\\Zeta Box_x64.dll\tlift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.zeta.z.dll\t${SHA_FILTER}`,
    ]);

  // 2b. ファイル名が同じ DLL が 2 本(Issue #1379: 18 本が engine_x64.dll)。キーが違えば、検査は通り、host の先はキーで別になる
  const same = plugins({
    'effects-a': `${HEADER}\neffects.a.engine_x64.dll\tPlugins\\Fruity\\Effects\\A\\engine_x64.dll\t本体\t${SHA_BALANCE}\t1\tnone\t\t-\n`,
    'generators-b': `${HEADER}\ngenerators.b.engine_x64.dll\tPlugins\\Fruity\\Generators\\B\\engine_x64.dll\t本体\t${SHA_FILTER}\t1\tnone\t\t-\n`,
  });
  ok('同じ名前の DLL が 2 本: 検査は通り、抽出の行は鍵で別の host の先になる',
    pluginRows(same).extract.map((r) => r.join('\t')), [
      `engine_x64.dll\tlift/out-plugins/effects.a.engine_x64.dll\t${SHA_BALANCE}`,
      `engine_x64.dll\tlift/out-plugins/generators.b.engine_x64.dll\t${SHA_FILTER}`,
    ]);

  // 2c. Rust(plugins.rs)のテストの期待値と、同じ行になる(JS と Rust が同じ名前を作ることの検査)
  const rs = fs.readFileSync(path.join(ROOT, 'lift/crates/ss-build/src/plugins.rs'), 'utf8');
  const rustLit = (s) => s.replaceAll('\\', '\\\\').replaceAll('\t', '\\t');
  ok('Rust の試験の期待値(extract_row)と、同じ抽出の行', rs.includes(rustLit(rb.extract[0].join('\t'))), true);
  ok('Rust の試験の期待値(seed_row)と、同じ seed の行', rs.includes(rustLit(rb.seed[0].join('\t'))), true);

  // 3. 無い フォルダ・フォルダの無い plugins は、行が無い(今の main と同じ動作)
  ok('lift/plugins が無ければ、行は無い', pluginRows(path.join(tmp, 'none')), { extract: [], seed: [], external: [] });
  ok('フォルダが空なら、行は無い', pluginRows(plugins({})), { extract: [], seed: [], external: [] });

  // 4. 検査: 失敗する行は、例外になる(抽出は止まる)。失敗の文言に合う物を 'yes' とし、違えば文言を返す
  const fails = (dir, re) => (re.test(error(dir)) ? 'yes' : error(dir));
  const row = (sha, role = '本体', guest = 'Plugins\\X\\Y\\One_x64.dll', extra = '1\tnone\t\t-') => `${HEADER}\nk.dll\t${guest}\t${role}\t${sha}\t${extra}\n`;
  ok('検査: plugin.tsv の無いフォルダは、例外', fails(plugins({ 'no-file': null }), /ENOENT/), 'yes');
  ok('検査: 鍵が 2 つの plugin で重複すると、例外', fails(plugins({
    a: row(SHA_BALANCE),
    b: row(SHA_FILTER, '本体', 'Plugins\\X\\Y\\Two_x64.dll'),
  }), /not unique/), 'yes');
  ok('検査: sha256 が 63 桁なら、例外', fails(plugins({ a: row(SHA_BALANCE.slice(1)) }), /sha256/), 'yes');
  ok('検査: sha256 が大文字の 16 進なら、例外', fails(plugins({ a: row(SHA_BALANCE.toUpperCase()) }), /sha256/), 'yes');
  ok('検査: 見出しが違えば、例外', fails(plugins({ a: `key\tguest\trole\tsha256\tsize\thook\n${row(SHA_BALANCE).split('\n')[1]}\n` }), /header/), 'yes');
  ok('検査: 役割が 本体・補助 以外なら、例外', fails(plugins({ a: row(SHA_BALANCE, 'main') }), /role/), 'yes');
  ok('検査: 列が 7 つでなければ、例外', fails(plugins({ a: row(SHA_BALANCE, '本体', 'Plugins\\X\\Y\\One_x64.dll', '1\tnone\t') }), /fields/), 'yes');
  ok('検査: omit が - でも 16 進の RVA の並びでもなければ、例外', fails(plugins({ a: row(SHA_BALANCE, '本体', 'Plugins\\X\\Y\\One_x64.dll', '1\tnone\t\tzz') }), /omit/), 'yes');
  ok('検査: omit の列が空なら、例外', fails(plugins({ a: row(SHA_BALANCE, '本体', 'Plugins\\X\\Y\\One_x64.dll', '1\tnone\t\t') }), /omit/), 'yes');
  ok('検査: フォルダの名前が小文字・数字・- 以外なら、例外', fails(plugins({ Fruity: `${HEADER}\n${BALANCE_ROW}\n` }), /folder name/), 'yes');
  ok('検査: guest の場所が同じ(大文字小文字を除く)なら、例外', fails(plugins({
    a: row(SHA_BALANCE),
    b: row(SHA_FILTER, '本体', 'plugins\\x\\y\\one_X64.dll').replace('k.dll', 'k2.dll'),
  }), /guest path is not unique/), 'yes');
  ok('検査: hook の RVA が 3 つでなければ、例外', fails(plugins({ a: row(SHA_BALANCE, '本体', 'Plugins\\X\\Y\\One_x64.dll', '1\trva:0x10,0x20\t\t-') }), /hook/), 'yes');
  ok('検査: 行が無い plugin.tsv は、例外', fails(plugins({ a: `${HEADER}\n` }), /no DLL row/), 'yes');
  ok('検査: 鍵が .dll で終わらないなら、例外', fails(plugins({ a: `${HEADER}\nk\tPlugins\\X\\Y\\One_x64.dll\t本体\t${SHA_BALANCE}\t1\tnone\t\t-\n` }), /ends with \.dll/), 'yes');

  // 5. 実物の lift/plugins(あれば)が検査を通る
  ok('実物の lift/plugins(無ければ空)は検査を通る', (() => { try { pluginRows(path.join(ROOT, 'lift/plugins')); return 'pass'; } catch (e) { return e.message; } })(), 'pass');

  // 6. data.tsv(Issue #1478): a Data row is a seed row (@lazy-file:, host = plugins/ and the guest path, \ as /, a space as _), and its name and size are the installer list's
  const DATA_HEAD = 'guest\tinstaller\tsha256\tsize\n';
  const SHA_BLUR = '5840b4347a0fdbc0dfe37d2fc372a2d181ea00b1fed6c9073268b729ca225030';
  const BLUR = 'Plugins\\Fruity\\Effects\\Edison\\Data\\Maps\\Blur - alt.fnv';
  const dataDir = (dataText) => {
    const dir = plugins({ edison: `${HEADER}\neffects.edison.edison_x64.dll\tPlugins\\Fruity\\Effects\\Edison\\Edison_x64.dll\t本体\t${SHA_BALANCE}\t1\tnone\t\t-\n` });
    fs.writeFileSync(path.join(dir, 'edison', 'data.tsv'), dataText);
    return dir;
  };
  const good = dataDir(`${DATA_HEAD}${BLUR}\t${BLUR}\t${SHA_BLUR}\t152\n`);
  const rd = pluginRows(good);
  ok('Data: 1 行は seed の行の後ろに、@lazy-file: と host(空白は _)と SHA-256 の行になる',
    rd.seed.slice(1).map((r) => r.join('\t')), [`${GUEST}${BLUR}\t@lazy-file:plugins/Plugins/Fruity/Effects/Edison/Data/Maps/Blur_-_alt.fnv\t${SHA_BLUR}`]);
  ok('Data: 抽出の行は増えない(DLL だけ)', rd.extract.length, 1);
  ok('Data: data.tsv の無いフォルダは、行が無い', pluginRows(plugins({ a: `${HEADER}\n${BALANCE_ROW}\n` })).seed.length, 1);
  ok('Data: 大きさが一覧と違えば、例外', fails(dataDir(`${DATA_HEAD}${BLUR}\t${BLUR}\t${SHA_BLUR}\t153\n`), /installer list says 152/), 'yes');
  ok('Data: sha256 が一覧と違えば、例外', fails(dataDir(`${DATA_HEAD}${BLUR}\t${BLUR}\t${SHA_BALANCE}\t152\n`), /installer list/), 'yes');
  ok('Data: 一覧に無い installer は、例外', fails(dataDir(`${DATA_HEAD}${BLUR}\tPlugins\\Fruity\\Effects\\Edison\\Data\\Maps\\Nope.fnv\t${SHA_BLUR}\t152\n`), /not a row of/), 'yes');
  ok('Data: DLL の行は、data.tsv に書けない', fails(dataDir(`${DATA_HEAD}Plugins\\Fruity\\Effects\\Edison\\Data\\Scripts\\Examples\\testdll_x64.dll\tPlugins\\Fruity\\Effects\\Edison\\Data\\Scripts\\Examples\\testdll_x64.dll\t${SHA_BLUR}\t152\n`), /DLL/), 'yes');
  ok('Data: 見出しが違えば、例外', fails(dataDir(`guest\tsha256\tsize\n${BLUR}\t${SHA_BLUR}\t152\n`), /header/), 'yes');
  ok('Data: 同じ guest の行が 2 つなら、例外', fails(dataDir(`${DATA_HEAD}${BLUR}\t${BLUR}\t${SHA_BLUR}\t152\n${BLUR}\t${BLUR}\t${SHA_BLUR}\t152\n`), /not unique/), 'yes');
  ok('Data: 実物の lift/plugins/sytrus/data.tsv の 109 行は、Sytrus の seed の行(@lazy-file:)になる',
    pluginRows(path.join(ROOT, 'lift/plugins')).seed.filter((r) => r[1].startsWith('@lazy-file:plugins/Plugins/Fruity/Generators/Sytrus/Data/')).length, 109);

  // 7. FLEX の遅延表(Issue #2547): 13 行は inputs/installer-files.tsv の同じ綴り・SHA-256・大きさ。フォルダ直下のファイルも data.tsv の行になる
  const LINES = (text) => text.split(/\r\n|\r|\n/).filter((l) => l !== '' && !l.startsWith('#'));
  const flexTable = LINES(fs.readFileSync(path.join(ROOT, 'lift/harness/seeds/flex-lazy-data.tsv'), 'utf8'))
    .slice(1)
    .map((l) => {
      const [guest, installer, sha256, size] = l.split('\t');
      return { guest, installer, sha256, size: Number(size) };
    });
  const installerFiles = new Map(
    LINES(fs.readFileSync(path.join(ROOT, 'inputs/installer-files.tsv'), 'utf8'))
      .filter((l) => !l.startsWith('guest\t'))
      .map((l) => {
        const f = l.split('\t');
        return [f[0], { size: Number(f[1]), sha256: f[2] }];
      }),
  );
  ok('FLEX の遅延表: 13 行(FLEX のフォルダ直下 8 件・既定のプリセット 1 件・初期パック 4 件)', flexTable.length, 13);
  ok('FLEX の遅延表: 各行は inputs/installer-files.tsv の同じ綴り・SHA-256・大きさ',
    flexTable.filter((r) => { const want = installerFiles.get(r.installer); return r.installer !== r.guest || !want || want.sha256 !== r.sha256 || want.size !== r.size; }).map((r) => r.guest), []);
  ok('FLEX の遅延表: 行はどれも許された場所の下にあり、DLL・exe は無い',
    flexTable.filter((r) => !(/^Plugins\\Fruity\\Generators\\FLEX\\[^\\]+$/.test(r.guest) || r.guest === 'Data\\System\\FLEX.fst' || /^Data\\Patches\\Packs\\FLEX\\Packs\\[^\\]+$/.test(r.guest)) || /\.(dll|exe)$/i.test(r.guest)).map((r) => r.guest), []);
  ok('FLEX の遅延表: 合計は 7,381,931 B', flexTable.reduce((sum, r) => sum + r.size, 0), 7381931);
  const flexCache = flexTable.find((r) => r.guest === 'Plugins\\Fruity\\Generators\\FLEX\\cache.json');
  const FLEX_SHA = 'b5d2bc32c9113e17f9a53bb1dc880d9f5c3907ea9441d37e15999b5713bf7dfc';
  const flexDir = (dataText) => {
    const dir = plugins({ flex: `${HEADER}\ngenerators.flex.flex_x64.dll\tPlugins\\Fruity\\Generators\\FLEX\\FLEX_x64.dll\t本体\t${FLEX_SHA}\t5194752\tnone\t\t-\n` });
    fs.writeFileSync(path.join(dir, 'flex', 'data.tsv'), dataText);
    return dir;
  };
  const flexRow = (guest) => {
    const row = flexTable.find((r) => r.guest === guest);
    return `${DATA_HEAD}${row.guest}\t${row.installer}\t${row.sha256}\t${row.size}\n`;
  };
  ok('FLEX: フォルダ直下の cache.json は data.tsv の行で、@lazy-file: の seed 行になる',
    pluginRows(flexDir(flexRow(flexCache.guest))).seed.slice(1).map((r) => r.join('\t')),
    [`${GUEST}${flexCache.guest}\t@lazy-file:plugins/Plugins/Fruity/Generators/FLEX/cache.json\t${flexCache.sha256}`]);
  ok('FLEX: 直下のファイルの下にさらに階層があれば、例外', fails(flexDir(`${DATA_HEAD}Plugins\\Fruity\\Generators\\FLEX\\sub\\cache.json\tPlugins\\Fruity\\Generators\\FLEX\\sub\\cache.json\t${flexCache.sha256}\t${flexCache.size}\n`), /folder's own files/), 'yes');
  ok('FLEX: 直下の .exe は data.tsv に書けない', fails(flexDir(`${DATA_HEAD}Plugins\\Fruity\\Generators\\FLEX\\Tool.exe\tPlugins\\Fruity\\Generators\\FLEX\\Tool.exe\t${flexCache.sha256}\t${flexCache.size}\n`), /an \.exe/), 'yes');
  ok('FLEX: 直下でも Plugins\\Fruity\\<kind>\\<folder> の外なら、例外', fails(flexDir(`${DATA_HEAD}Plugins\\Fruity\\Generators\\cache.json\tPlugins\\Fruity\\Generators\\cache.json\t${flexCache.sha256}\t${flexCache.size}\n`), /folder's own files/), 'yes');
  const SHA_EXE = '66100a71d04bddf340bc8f56a1823846662ad44f4b422c7059dad4b2eb32f1e7';
  const EXE_ROW = ['plugin-manager.pluginmanager.dll', 'System\\Tools\\Plugin Manager\\PluginManager.exe', '補助', SHA_EXE, '7158856', 'none', '', '-'].join('\t');
  const exe = pluginRows(plugins({ 'plugin-manager': `${HEADER}\n${EXE_ROW}\n` }));
  ok('exe(#1499): 抽出の行は取り出し先の鍵の名。seed の行は無い(VFS は固定の表の行)', [exe.extract, exe.seed], [[['pluginmanager.exe', 'lift/out-plugins/plugin-manager.pluginmanager.dll', SHA_EXE]], []]);
  ok('exe(#1499): 鍵が .exe で終わるなら、例外', fails(plugins({ 'plugin-manager': `${HEADER}\n${EXE_ROW.replace('.dll\t', '.exe\t')}\n` }), /ends with \.dll/), 'yes');

  // 8. 外部の VST3 モジュール(Issue #1838): 本体の行は Common Files\VST3 の VST3\<file>.vst3。FL の表(抽出・seed)には載らず、external に載る
  const SHA_OTT = '8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a';
  const OTT_ROW = `effects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t${SHA_OTT}\t3244032\tnone\t\t-`;
  const both = pluginRows(plugins({ 'fruity-balance': `${HEADER}\n${BALANCE_ROW}\n`, ott: `${HEADER}\n${OTT_ROW}\n` }));
  ok('外部: FL の抽出・seed の表には、外部の行が載らない(FL の行だけ)',
    [both.extract.map((r) => r[0]), both.seed.map((r) => r[0])],
    [['fruity balance_x64.dll'], [`${GUEST}Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll`]]);
  ok('外部: external の行は、取り出しの名前・host の先(鍵)・SHA-256・大きさ',
    both.external, [{ name: 'ott.vst3', host: 'lift/out-plugins/effects.ott.ott.dll', sha256: SHA_OTT, size: 3244032 }]);
  const ottOnly = pluginRows(plugins({ ott: `${HEADER}\n${OTT_ROW}\n` }));
  ok('外部だけのフォルダ: FL の表は空、external は 1 行', [ottOnly.extract, ottOnly.seed, ottOnly.external.length], [[], [], 1]);
  ok('外部: 検査は通る(VST3\\OTT.vst3・.vst3)', (() => { try { pluginRows(plugins({ ott: `${HEADER}\n${OTT_ROW}\n` })); return 'pass'; } catch (e) { return e.message; } })(), 'pass');
  ok('外部: 場所が VST3\\ の 1 段の下でなければ、例外', fails(plugins({ ott: `${HEADER}\n${OTT_ROW.replace('VST3\\OTT.vst3', 'VST3\\sub\\OTT.vst3')}\n` }), /external module/), 'yes');
  ok('外部: ファイルが .vst3 でなければ、例外', fails(plugins({ ott: `${HEADER}\n${OTT_ROW.replace('VST3\\OTT.vst3', 'VST3\\OTT.dll')}\n` }), /\.vst3/), 'yes');
  ok('外部: FL の形(Plugins\\...)で .vst3 なら、例外', fails(plugins({ ott: `${HEADER}\n${OTT_ROW.replace('VST3\\OTT.vst3', 'Plugins\\Fruity\\Effects\\OTT\\OTT.vst3')}\n` }), /DLL or an .exe/), 'yes');
  // 8b. 外部の共有コア(Issue #2891): ProgramData\Kilohearts\HeartCore.core_64 は C:\ の下の補助の行。名前はそのまま external に載り、FL の表には載らない
  const SHA_CORE = '3bf25dda42a07c2ec66ce7f3cf4aa975977a17b1eb7e73bb4ef3c971655e7817';
  const CORE_ROW = `kilohearts.heartcore.heartcore_64.dll\tProgramData\\Kilohearts\\HeartCore.core_64\t補助\t${SHA_CORE}\t13\tnone\t\t-`;
  ok('外部(#2891): 共有コア(ProgramData\\Kilohearts\\HeartCore.core_64・補助)は external に載り、名前はそのまま',
    pluginRows(plugins({ 'khs-core': `${HEADER}\n${CORE_ROW}\n` })).external,
    [{ name: 'heartcore.core_64', host: 'lift/out-plugins/kilohearts.heartcore.heartcore_64.dll', sha256: SHA_CORE, size: 13 }]);
  ok('外部(#2891): 共有コアの場所が ProgramData\\<提供元>\\<file> の 2 段でなければ、例外', fails(plugins({ 'khs-core': `${HEADER}\n${CORE_ROW.replace('ProgramData\\Kilohearts\\', 'ProgramData\\')}\n` }), /external shared core/), 'yes');
  ok('外部(#2891): 共有コアの名前が .core_64 でなければ、例外', fails(plugins({ 'khs-core': `${HEADER}\n${CORE_ROW.replace('HeartCore.core_64', 'HeartCore.dll')}\n` }), /\.core_64/), 'yes');
  const khsBoth = pluginRows(plugins({ 'khs-core': `${HEADER}\n${CORE_ROW}\n`, ott: `${HEADER}\n${OTT_ROW}\n` }));
  ok('外部(#2891): 共有コアと VST3 の行は、どちらも external に載り、FL の抽出・seed には載らない', [khsBoth.extract, khsBoth.seed, khsBoth.external.map((e) => e.name).sort()], [[], [], ['heartcore.core_64', 'ott.vst3']]);
  // 9. 共有 DLL の接続(Issue #2024): inputs/shared-dll-requests.tsv の要求 DLL と ci/plugin-builtin-prefixes.txt の Shared\ 行は、lift/plugins の realmod(seed の行)・ci/extract-dlls.tsv の抽出・
  //    ss_modules.c の合成モジュールのいずれかに接続されるか、下の追跡の表に番号とともに載らなければならない。参照の無いと確かめた DLL の行は残らない
  const base = (p) => p.split('\\').pop().toLowerCase();
  const readRepo = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const realmod = new Set(pluginRows(path.join(ROOT, 'lift/plugins')).seed.map((r) => base(r[0])));
  const extract = new Set(readRepo('ci/extract-dlls.tsv').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t')[0].toLowerCase()));
  const modSrc = readRepo('lift/runtime/ss_modules.c');
  const modStart = modSrc.indexOf('static const char *const ss_modules[] = {');
  const synthetic = new Set([...modSrc.slice(modStart, modSrc.indexOf('\n};', modStart)).matchAll(/"([^"]+\.dll)"/g)].map((m) => m[1].toLowerCase()));
  const requested = readRepo('inputs/shared-dll-requests.tsv').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[1]).filter((g) => g.startsWith('Shared\\'));
  const prefixes = readRepo('ci/plugin-builtin-prefixes.txt').split(/\r?\n/).filter((l) => l.startsWith('Shared\\') && l.endsWith('.dll'));
  const shared = [...new Set([...requested, ...prefixes].map(base))];
  // 追跡の表: 接続されない DLL だけを載せる。番号は pm-work の計画(plan.md)か作成表(created-issues.tsv)に実在しなければならない(下で確かめる)
  const TRACKED = {
    'python312.dll': '#1802（FL 内蔵の CPython 3.12）',
    'directwavectengine_x64.dll': '#1465（内蔵インストゥルメント 3: DirectWave。どの DLL の import 列にも無く、共有 DLL 要求表にも無い）',
  };
  const fixedRows = readRepo('lift/harness/seeds/vfs-seed-idle1.tsv').split('\n').filter((l) => l.startsWith('C:\\')).map((l) => l.split('\t'));
  const fixedSeed = new Set(fixedRows.map((r) => base(r[0])));
  const unlinked = shared.filter((n) => !realmod.has(n) && !extract.has(n) && !fixedSeed.has(n) && !synthetic.has(n) && !(n in TRACKED));
  ok('共有 DLL: 要求・プレフィックスの各 DLL は、realmod・抽出・合成モジュールのいずれかに接続されるか、追跡の表に載る', unlinked, []);
  const trackTable = readRepo('pm-work/plan.md') + readRepo('pm-work/created-issues.tsv');
  ok('共有 DLL: 追跡の番号は、pm-work の計画・作成表に実在する',
    Object.entries(TRACKED).filter(([, v]) => !new RegExp(`${v.match(/^#\d+/)[0]}\\b`).test(trackTable)).map(([k]) => k), []);
  ok('共有 DLL: 追跡先はこの Issue 以外', Object.entries(TRACKED).filter(([, v]) => !/^#\d+\b/.test(v) || /#2024\b/.test(v)).map(([k]) => k), []);
  ok('共有 DLL: EasyFLAC・wavpack・ildsp は抽出の表に接続済みなので、追跡の表に載らない', ['easyflac_x64.dll', 'wavpackdll_x64.dll', 'ildsp_x64.dll'].filter((n) => n in TRACKED || !extract.has(n)), []);
  // 静的な照合で参照が無い: インストーラの DLL の import 表(inputs/installer-files.tsv の 5 列目)と、製品・ハーネス・入力表の本文のどこにも名前が無い(FLEngine_x64.dll の中の名前は、この試験の外で確かめた)。実行時の要求は計測していない
  const inventory = readRepo('inputs/installer-files.tsv').split('\n').map((l) => l.split('\t'));
  const importNames = new Set(inventory.flatMap((r) => (r[4] ?? '').toLowerCase().split(';')).map((s) => s.trim()));
  const bodies = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!/^(target|node_modules|out-)/.test(e.name)) walk(r);
      } else if (e.isFile() && !['ci/plugin-builtin-prefixes.txt', 'inputs/installer-files.tsv'].includes(r) && fs.statSync(path.join(ROOT, r)).size < 4_000_000) {
        bodies.push(readRepo(r).toLowerCase());
      }
    }
  };
  for (const d of ['app/scripts', 'lift/crates', 'lift/runtime', 'lift/plugins', 'lift/harness', 'tools', 'ci', 'inputs', 'guard']) if (fs.existsSync(path.join(ROOT, d))) walk(d);
  ok('共有 DLL: 静的な照合で参照が無い DLL(svctl64・sveng64・ILRemoteServer_x64)は、プレフィックスにも抽出にも残らず、import 表にも本文にも名前が無い',
    ['svctl64.dll', 'sveng64.dll', 'ilremoteserver_x64.dll'].filter((n) => shared.includes(n) || extract.has(n) || importNames.has(n) || bodies.some((b) => b.includes(n))), []);
  const ildsp = inventory.find(([guest]) => guest === 'Shared\\ildsp_x64.dll');
  ok('共有 DLL: 追跡の DirectWaveCtEngine_x64.dll は、どの DLL の import 列にも無い(#1465 の理由の確認)', importNames.has('directwavectengine_x64.dll'), false);
  ok('共有 DLL: ildsp_x64.dll の抽出先とハッシュはインストーラ一覧と一致する',
    readRepo('ci/extract-dlls.tsv').split('\n').filter((l) => l.startsWith('ildsp_x64.dll\t')),
    [`ildsp_x64.dll\tlift/out-plugins/ildsp_x64.dll\t${ildsp?.[2]}`]);
  ok('共有 DLL: ildsp_x64.dll の抽出プレフィックスを維持する', prefixes.includes('Shared\\ildsp_x64.dll'), true);
  ok('共有 DLL: ILVideo_x64.dll は合成モジュール(ss_modules.c の配列)に載る', synthetic.has('ilvideo_x64.dll'), true);
  // ILVideo_x64.dll(Issue #3218): 内蔵の取り出し一覧の完全なパスの行。大きさと SHA-256 は、インストーラの表と寸法の表で同じ値(取り出し木の実物は作業枝では確かめない)
  const ILVIDEO_GUEST = 'Shared\\ffmpeg\\x64\\ILVideo_x64.dll';
  const ILVIDEO_SHA = '82ab852157998e8809633c8f8997c398a34acf6dfdacc4c483852acbee719c55';
  const ilvideoInstaller = inventory.find(([guest]) => guest === ILVIDEO_GUEST);
  const ilvideoImage = readRepo('inputs/plugin-image-sizes.tsv').split(/\r?\n/).map((l) => l.split('\t')).find((c) => c[3] === ILVIDEO_GUEST);
  ok('ILVideo_x64.dll(#3218): 内蔵の取り出し一覧に、完全なパスの行が在る', prefixes.includes(ILVIDEO_GUEST), true);
  ok('ILVideo_x64.dll(#3218): インストーラの表の大きさ・SHA-256 は 1329152 B・82ab8521...', [Number(ilvideoInstaller?.[1]), ilvideoInstaller?.[2]], [1329152, ILVIDEO_SHA]);
  ok('ILVideo_x64.dll(#3218): 寸法の表の SHA-256・大きさは、インストーラの表と一致する', [ilvideoImage?.[0], Number(ilvideoImage?.[1])], [ILVIDEO_SHA, 1329152]);
  // beat_tracker・DelZip64・REX は lift しない(lift/plugins の行は無い)。固定 seed 行は @lazy-file: で、起動の seed パックには入らず、pack.args の --lazy-file が配信する。
  // 抽出は --seed(固定行の guest 路を install tree から引く)の 1 回だけで、ci/extract-dlls.tsv には重複させない。
  // 要求表に無く、配置されると VFS に実物として見える。フルパスの LoadLibrary は lift されない実物として ss_stop で止まる(ss_load.c の境界 (b))。到達は計測していない
  const SHARED_LAZY = {
    'beat_tracker.dll': 'lift/out-idle1/inputs/install/beat_tracker.dll',
    'delzip64.dll': 'lift/out-idle1/inputs/install/delzip64.dll',
    'rex shared library_x64.dll': 'lift/out-idle1/inputs/install/rex_shared_library_x64.dll',
  };
  const packArgs = readRepo('lift/harness/web/pack.args').split(/\r?\n/);
  const lazyFile = (src) => packArgs.some((l, i) => l === src && packArgs[i - 1] === '--lazy-file');
  ok('共有 DLL: beat_tracker・DelZip64・REX は @lazy-file: の固定 seed 行に接続され、インストーラ一覧の SHA-256 を持つ',
    Object.entries(SHARED_LAZY).filter(([n, host]) => {
      const inst = inventory.find(([g]) => g && base(g) === n);
      const seedRow = fixedRows.find((r) => base(r[0]) === n);
      return !(inst && seedRow?.[1] === `@lazy-file:${host}` && seedRow[2] === inst[2]);
    }).map(([n]) => n), []);
  ok('共有 DLL: beat_tracker・DelZip64・REX は pack.args の --lazy-file で配信される(SRC は抽出先、PATH は seed/ の下)',
    Object.values(SHARED_LAZY).filter((host) => !lazyFile(`lift/out-app/host/${host}=seed/${host}`)), []);
  ok('共有 DLL: beat_tracker・DelZip64・REX は ci/extract-dlls.tsv に載らない(抽出は --seed の 1 回だけ)',
    Object.keys(SHARED_LAZY).filter((n) => extract.has(n)), []);
  // 10. 遅延の表(inputs/vfx-deferred.tsv, Issue #2243): 表の行は plugin-classes.tsv の行。d3d11.dll・mscoree.dll の 5 件が載る。
  //     tools/plugin-layout/wave2-plugins.mjs の出力(第 2 波の表)には、遅延の DLL があるフォルダの DLL が 1 本も無い
  const deferredRows = readRepo('inputs/vfx-deferred.tsv').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[0]);
  const classGuests = new Set(readRepo('inputs/plugin-classes.tsv').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[0]));
  const folderOf = (guest) => guest.split('\\').slice(0, 4).join('\\');
  ok('遅延: vfx-deferred.tsv の DLL は plugin-classes.tsv の行', deferredRows.filter((g) => !classGuests.has(g)), []);
  const FIVE = ['FL Studio Mobile Rack FX_x64.dll', 'Processing.NDI.Lib.x64.dll', 'FL Studio Mobile Rack_x64.dll', 'FL Studio Mobile_x64.dll', 'FLMManagedBridge_x64.dll'];
  ok('遅延: d3d11.dll・mscoree.dll を import する 5 件が載る', FIVE.filter((n) => !deferredRows.some((g) => g.endsWith(`\\${n}`))), []);
  const importOf = new Map(readRepo('inputs/plugin-classes.tsv').split('\n').slice(1).filter(Boolean).map((l) => [l.split('\t')[0], l.split('\t')[6] ?? '']));
  ok('遅延: 5 件の import には d3d11.dll か mscoree.dll が plugin-classes.tsv の上で在る', FIVE.filter((n) => !/(^|;)(d3d11|mscoree)\.dll(;|$)/i.test(importOf.get(deferredRows.find((g) => g.endsWith(`\\${n}`))) ?? '')), []);
  const waveOut = path.join(tmp, 'wave2');
  execFileSync('node', [path.join(ROOT, 'tools/plugin-layout/wave2-plugins.mjs'), waveOut], { stdio: 'pipe' });
  const waveGuests = fs.readdirSync(waveOut).flatMap((d) => fs.readFileSync(path.join(waveOut, d, 'plugin.tsv'), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[1]));
  const deferredFolders = new Set(deferredRows.map(folderOf));
  ok('遅延: 第 2 波の表に、遅延の DLL のあるフォルダの DLL は無い', waveGuests.filter((g) => deferredFolders.has(folderOf(g))), []);
  ok('遅延: 第 2 波の表の DLL は、どれも plugin-classes.tsv の行', waveGuests.filter((g) => !classGuests.has(g)), []);

  // 11. image-sizes(Issue #2678): installer-files.tsv の Shared\ffmpeg\x64\ の .dll は、木に在れば必ず計測され、1 本でも無ければ終了コード 1 で止まる(left out にしない)。
  //     plugin-classes の行は従来どおり、木に無ければ left out(終了コード 0)。試験の木は一時のフォルダに、実物の表の名前と偽の PE で作る
  const FFMPEG = readRepo('inputs/installer-files.tsv').split('\n').map((l) => l.split('\t')).filter((f) => f[0].startsWith('Shared\\ffmpeg\\x64\\') && f[0].endsWith('.dll')).map((f) => f[0]);
  const ILVIDEO = 'Shared\\ffmpeg\\x64\\ILVideo_x64.dll';
  ok('image-sizes: 実物の表の Shared\\ffmpeg\\x64\\ の .dll は 8 本で、ILVideo_x64.dll を含む', [FFMPEG.length, FFMPEG.includes(ILVIDEO)], [8, true]);
  // 偽の PE(SizeOfImage は 0x10000 × (i + 1)。ヘッダは image-sizes.mjs の読み方と同じ位置)
  const pe = (i) => {
    const b = Buffer.alloc(0x200 + i);
    b.write('MZ', 0, 'latin1');
    b.writeUInt32LE(0x80, 0x3c);
    b.write('PE\0\0', 0x80, 'latin1');
    b.writeUInt16LE(0xf0, 0x80 + 20);
    b.writeUInt16LE(0x20b, 0x98);
    b.writeUInt32LE(0x10000 * (i + 1), 0x98 + 56);
    return b;
  };
  const ABSENT = 'Plugins\\Absent_x64.dll';
  const vitalGuest = 'Vital.vst3';
  const vitalPe = pe(FFMPEG.length);
  const vitalSizeOfImage = 0x10000 * (FFMPEG.length + 1);
  const vitalSha = createHash('sha256').update(vitalPe).digest('hex');
  // OTT.vst3(Issue #2949): image-sizes.mjs は Vital と同じく、外部の表の行と木の実物で計測する
  const ottGuest = 'OTT.vst3';
  const ottPe = pe(FFMPEG.length + 1);
  const ottSizeOfImage = 0x10000 * (FFMPEG.length + 2);
  const ottSha = createHash('sha256').update(ottPe).digest('hex');
  // 一時の木で script を走らせる。omit の DLL は木に置かない。plugin(#3139): plugin-classes の 1 行を足し、その実物を host-extra/plugins にだけ置く
  const sizeRun = (omit, { wrongHash = false, image = vitalSizeOfImage, plugin = null } = {}) => {
    const dir = fs.mkdtempSync(path.join(tmp, 'sz-'));
    fs.mkdirSync(path.join(dir, 'tools/plugin-layout'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tools/plugin-layout/image-sizes.mjs'), path.join(dir, 'tools/plugin-layout/image-sizes.mjs'));
    fs.mkdirSync(path.join(dir, 'inputs'));
    const classRows = [`${ABSENT}\t100\t${'0'.repeat(64)}`];
    if (plugin) classRows.push(`${plugin.guest}\t${plugin.bytes.length}\t${createHash('sha256').update(plugin.bytes).digest('hex')}`);
    fs.writeFileSync(path.join(dir, 'inputs/plugin-classes.tsv'), `パス\t大きさ\tSHA-256\n${classRows.join('\n')}\n`);
    const installer = FFMPEG.map((g, i) => `${g}\t${0x200 + i}\t${createHash('sha256').update(pe(i)).digest('hex')}\tdll\t\n`);
    fs.writeFileSync(path.join(dir, 'inputs/installer-files.tsv'), `# 注釈\nguest\tbytes\tsha256\tkind\timports\n${installer.join('')}Shared\\ffmpeg\\readme.txt\t\t\tother\t\n`);
    const inventory = readRepo('inputs/external-plugins.tsv').split('\n')[0];
    fs.writeFileSync(path.join(dir, 'inputs/external-plugins.tsv'), `${inventory}\nVital\tVitalInstaller.exe\tVST3\t${vitalGuest}\t${vitalPe.length}\t${image}\t\t-\t-\t${wrongHash ? '0'.repeat(64) : vitalSha}\nOTT\tInstall_Xfer_OTT_137.exe\tVST3\t${ottGuest}\t${ottPe.length}\t${ottSizeOfImage}\t\t-\t-\t${ottSha}\n`);
    for (const [folder, guest, pe] of [['vital', vitalGuest, vitalPe], ['ott', ottGuest, ottPe]]) {
      if (omit === guest) continue;
      const f = path.join(dir, 'lift/out-app/external-vst3', folder, guest);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, pe);
    }
    FFMPEG.forEach((g, i) => {
      if (g === omit) return;
      const f = path.join(dir, 'lift/out-app/host', ...g.split('\\'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, pe(i));
    });
    if (plugin) {
      const f = path.join(dir, 'lift/out-app/host-extra/plugins', ...plugin.guest.split('\\'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, plugin.bytes);
    }
    const r = spawnSync('node', [path.join(dir, 'tools/plugin-layout/image-sizes.mjs')], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const outRows = (out) => out.split('\n').slice(1).filter(Boolean).map((l) => {
    const c = l.split('\t');
    return [c[3], Number(c[2])];
  });
  const full = sizeRun(null);
  ok('image-sizes: FFmpeg 8 行は installer の順で、その後に Vital・OTT の実測行が出る。木に無い plugin-classes の行は left out のまま',
    [full.status, outRows(full.out), full.err.includes(`left out (no DLL of the tree): ${ABSENT}`)],
    [0, [...FFMPEG.map((g, i) => [g, 0x10000 * (i + 1)]), [vitalGuest, vitalSizeOfImage], [ottGuest, ottSizeOfImage]], true]);
  const miss = sizeRun(ILVIDEO);
  ok('image-sizes: 8 本のうち ILVideo_x64.dll が木に無ければ、終了コード 1 で、標準出力は空。名前は標準エラーに出る',
    [miss.status, miss.out, miss.err.includes(`required DLL is not in the tree: ${ILVIDEO}`)], [1, '', true]);
  for (const [run, reason] of [
    [sizeRun(vitalGuest), 'extract the locked external installers first'],
    [sizeRun(null, { wrongHash: true }), 'does not match the inventory size and SHA-256'],
    [sizeRun(null, { image: '-'}), `PE SizeOfImage ${vitalSizeOfImage}; inventory -`],
  ]) {
    ok(`image-sizes: Vital の行を生成できない場合は空の標準出力と診断を返す (${reason})`,
      [run.status, run.out, run.err.includes(reason)], [1, '', true]);
  }
  // 12. 内蔵のプラグインの木(#3139): plugin-classes の 1 行(Fruity Slicer 2 の補助 engine_x64.dll と同じ綴り)は、host に無く host-extra/plugins にだけ在れば計測され、その行が出る。
  //     実物の DLL は置けないので、表の綴りと一時の PE(SizeOfImage は 0x10000 × (i + 1))で作る
  const SLICER = 'Plugins\\Fruity\\Generators\\Fruity Slicer 2\\engine_x64.dll';
  const slicerPe = pe(FFMPEG.length + 2);
  const slicerLine = `${createHash('sha256').update(slicerPe).digest('hex')}\t${slicerPe.length}\t${0x10000 * (FFMPEG.length + 3)}\t${SLICER}\t0x20b`;
  const slicerRun = sizeRun(null, { plugin: { guest: SLICER, bytes: slicerPe } });
  ok('image-sizes(#3139): host に無く host-extra/plugins に在る plugin-classes の行は、標準出力に実測の行として出る。木に無い行は従来どおり left out',
    [slicerRun.status, slicerRun.out.split('\n').includes(slicerLine), slicerRun.err.includes(`left out (no DLL of the tree): ${SLICER}`), slicerRun.err.includes(`left out (no DLL of the tree): ${ABSENT}`)],
    [0, true, false, true]);
  ok('image-sizes(#3048): 見出しは magic 列を持つ(ss-build の内蔵の行は magic 0x20b の PE32+ だけを取る)', full.out.split('\n')[0], 'sha256\tsize\tSizeOfImage\tguest\tmagic');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Issue #2894 (Vital.vst3): the SizeOfImage measured from the extracted PE (docs/vital-import-audit-2894.md) is in both inventory tables, and they agree on the SHA-256, the size and the SizeOfImage.
const vitalInventory = fs.readFileSync(path.join(ROOT, 'inputs/external-plugins.tsv'), 'utf8').split(/\r?\n/).map((l) => l.split('\t')).find((c) => c[0] === 'Vital');
const vitalImageRows = fs.readFileSync(path.join(ROOT, 'inputs/plugin-image-sizes.tsv'), 'utf8').split(/\r?\n/).map((l) => l.split('\t')).filter((c) => c[3] === 'Vital.vst3');
ok('Vital: inputs/external-plugins.tsv の SizeOfImage は実測の 18329600', vitalInventory[5], '18329600');
ok('Vital: inputs/plugin-image-sizes.tsv は 1 行で、SHA-256・大きさ・SizeOfImage が外部の表と一致', vitalImageRows.map((c) => [c[0], c[1], c[2]]), [[vitalInventory[9], vitalInventory[4], vitalInventory[5]]]);
// Issue #2949 (OTT.vst3): the SizeOfImage 3284992 measured from the extracted PE, the same in both inventory tables.
const ottInventory = fs.readFileSync(path.join(ROOT, 'inputs/external-plugins.tsv'), 'utf8').split(/\r?\n/).map((l) => l.split('\t')).find((c) => c[0] === 'OTT');
const ottImageRows = fs.readFileSync(path.join(ROOT, 'inputs/plugin-image-sizes.tsv'), 'utf8').split(/\r?\n/).map((l) => l.split('\t')).filter((c) => c[3] === 'OTT.vst3');
ok('OTT: inputs/external-plugins.tsv の SizeOfImage は実測の 3284992、plugin-image-sizes.tsv は 1 行で一致', [ottInventory[5], ottImageRows.map((c) => [c[0], c[1], c[2]])], ['3284992', [[ottInventory[9], ottInventory[4], ottInventory[5]]]]);

// Issue #2244 (PIN-03): inputs/plugin-bases.tsv is the append-only base table of the plugin images. Its rows are in base order, 64 KiB aligned, not
// overlapping, below GLOBAL_BASE (0x48500000), and each size is the SizeOfImage of its DLL (inputs/plugin-image-sizes.tsv, by SHA-256) aligned up.
const ALIGN64K = 0x10000;
const baseRows = fs
  .readFileSync(path.join(ROOT, 'inputs/plugin-bases.tsv'), 'utf8')
  .split('\n')
  .slice(1)
  .filter(Boolean)
  .map((l) => {
    const [key, baseHex, aligned, guest] = l.split('\t');
    return { key, base: parseInt(baseHex, 16), aligned: Number(aligned), guest };
  });
ok('基底表: 見出しは content_key, base_hex, aligned_size, guest', fs.readFileSync(path.join(ROOT, 'inputs/plugin-bases.tsv'), 'utf8').split('\n')[0], 'content_key\tbase_hex\taligned_size\tguest');
// 並行する PR が末尾へ同じ位置に 1 行ずつ足しても両方残るよう、基底表と大きさ表は merge=union(.gitattributes)。git は利用者の設定に依らず分離して走らせる(spec/ci/no-pinentry.test.mjs)
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
ok('基底表・大きさ表: merge 属性は union(末尾の追記を両方残す)', execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', 'check-attr', 'merge', '--', 'inputs/plugin-bases.tsv', 'inputs/plugin-image-sizes.tsv'], { cwd: ROOT, encoding: 'utf8', env: GIT_ENV }), 'inputs/plugin-bases.tsv: merge: union\ninputs/plugin-image-sizes.tsv: merge: union\n');
ok('基底表: 基底と大きさは 64 KiB の倍数', baseRows.filter((r) => r.base % ALIGN64K !== 0 || r.aligned % ALIGN64K !== 0 || r.aligned <= 0).map((r) => r.key), []);
ok('基底表: 行は基底の順に、重ならず並ぶ', baseRows.filter((r, i) => i > 0 && r.base < baseRows[i - 1].base + baseRows[i - 1].aligned).map((r) => r.key), []);
ok('基底表: 同じ content_key は無い', baseRows.length - new Set(baseRows.map((r) => r.key)).size, 0);
ok('基底表: どの行も GLOBAL_BASE (0x48500000) の内側に収まる', baseRows.filter((r) => r.base + r.aligned > 0x48500000).map((r) => r.key), []);
const shaOfKey = new Map();
for (const folder of fs.readdirSync(path.join(ROOT, 'lift/plugins'))) {
  const tsv = path.join(ROOT, 'lift/plugins', folder, 'plugin.tsv');
  if (!fs.existsSync(tsv)) continue;
  const rows = fs
    .readFileSync(tsv, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .slice(1);
  for (const l of rows) {
    const [key, , , sha] = l.split('\t');
    shaOfKey.set(key, sha);
  }
}
// 内蔵行(Issue #3052): 表に入った内蔵 DLL は lift/plugins に行が無く、キーは builtin_keys.txt、SHA-256 は inputs/plugin-classes.tsv の行(12. と同じ規則)。
const builtinKeys = new Set(fs.readFileSync(path.join(ROOT, 'lift/crates/ss-build/tests/builtin_keys.txt'), 'utf8').split('\n').filter(Boolean));
for (const l of fs.readFileSync(path.join(ROOT, 'inputs/plugin-classes.tsv'), 'utf8').split('\n').slice(1)) {
  const f = l.split('\t');
  const parts = (f[0] || '').split('\\');
  if (parts.length !== 5) continue;
  const key = `${parts[2].toLowerCase()}.${parts[3].toLowerCase().replace(/ /g, '-')}.${parts[4].toLowerCase().replace(/[^a-z0-9._-]/g, '_')}`;
  if (builtinKeys.has(key)) shaOfKey.set(key, f[2]);
}
const soiOfSha = new Map(
  fs
    .readFileSync(path.join(ROOT, 'inputs/plugin-image-sizes.tsv'), 'utf8')
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((l) => {
      const c = l.split('\t');
      return [c[0], Number(c[2])];
    }),
);
ok(
  '基底表: 各行の大きさは、その DLL の SizeOfImage を 64 KiB に揃えたもの',
  baseRows
    .filter((r) => !shaOfKey.has(r.key) || Math.ceil(soiOfSha.get(shaOfKey.get(r.key)) / ALIGN64K) * ALIGN64K !== r.aligned)
    .map((r) => r.key),
  [],
);
const tableShas = new Set(baseRows.map((r) => shaOfKey.get(r.key)).filter(Boolean));
ok(
  '基底表: lift/plugins の DLL は、どれも表の行か表の行と同じ DLL (エイリアス) で、表に無い新規の DLL は無い',
  [...shaOfKey].filter(([key, sha]) => !baseRows.some((r) => r.key === key) && !tableShas.has(sha)).map(([key]) => key),
  [],
);

// 12. 内蔵 DLL の自動発見(Issue #3048, B3-1): lift/plugins の行が無い Plugins\Fruity の DLL は、ss-build(plugins.rs の builtin_rows)が行にする。
//     ここでは同じ規則で候補を数え、キーを lift/crates/ss-build/tests/builtin_keys.txt(Rust の試験も読む)と照らす。各候補は SizeOfImage の行を持ち、lift/plugins の行と guest が重ならず、キーは一意。
//     realmods.list: plugins.rs は引数 @/data/seed/realmods.list を入れ、lift/harness/two/main_two.c は @ の項目をレスポンスファイルとして読む。
{
  const table = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).slice(1).map((l) => l.split('\t'));
  const folderGuests = new Set();
  for (const folder of fs.readdirSync(path.join(ROOT, 'lift/plugins'))) {
    const tsv = path.join(ROOT, 'lift/plugins', folder, 'plugin.tsv');
    if (!fs.existsSync(tsv)) continue;
    for (const l of fs.readFileSync(tsv, 'utf8').split('\n').filter((x) => x.trim() && !x.startsWith('#')).slice(1)) folderGuests.add(l.split('\t')[1].toLowerCase());
  }
  const deferred = new Set(table('inputs/vfx-deferred.tsv').map((f) => f[0].toLowerCase()));
  const fixedExtracted = new Set(
    fs.readFileSync(path.join(ROOT, 'ci/extract-dlls.tsv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'))
      .filter((f) => f.length >= 2 && !f[1].startsWith('plugins/')).map((f) => f[0].toLowerCase()),
  );
  const sizeShas = new Set(table('inputs/plugin-image-sizes.tsv').map((f) => f[0]));
  const magicOf = new Map(table('inputs/plugin-image-sizes.tsv').map((f) => [f[0], f[4]]));
  const dirOf = (guest) => guest.slice(0, guest.lastIndexOf('\\')).toLowerCase();
  const classes = table('inputs/plugin-classes.tsv');
  const unitLeftOut = new Set(classes.filter((f) => f[7] === '要' || f[7] === '既存' || magicOf.get(f[2]) === '0x10b').map((f) => dirOf(f[0])));
  const candidates = classes.filter((f) => {
    const low = f[0].toLowerCase();
    const parts = f[0].split('\\');
    if (!low.startsWith('plugins\\fruity\\') || parts.length !== 5) return false;
    if (deferred.has(low) || folderGuests.has(low) || fixedExtracted.has(parts[4].toLowerCase()) || unitLeftOut.has(dirOf(f[0]))) return false;
    return f[7] === '不要';
  });
  const keyOf = (f) => {
    const parts = f[0].split('\\');
    return `${parts[2].toLowerCase()}.${parts[3].toLowerCase().replace(/ /g, '-')}.${parts[4].toLowerCase().replace(/[^a-z0-9._-]/g, '_')}`;
  };
  const golden = fs.readFileSync(path.join(ROOT, 'lift/crates/ss-build/tests/builtin_keys.txt'), 'utf8').split('\n').filter(Boolean);
  ok('自動発見: 候補のキーは builtin_keys.txt と一致する(Rust の builtin_rows と同じ規則)', candidates.map(keyOf).sort(), golden);
  ok('自動発見: 既存 と 要 の DLL は候補に入らない(hook の行は plugin.tsv の行: ADR-018、L-141)', candidates.filter((f) => f[7] !== '不要').map((f) => f[0]), []);
  ok('自動発見: 候補の PE は 0x20b(PE32+)で、そのフォルダに 要 や PE32 の DLL は無い', candidates.filter((f) => magicOf.get(f[2]) !== '0x20b' || unitLeftOut.has(dirOf(f[0]))).map((f) => f[0]), []);
  ok('自動発見: 候補の SizeOfImage は inputs/plugin-image-sizes.tsv に在る', candidates.filter((f) => !sizeShas.has(f[2])).map((f) => f[0]), []);
  ok('自動発見: 候補の guest は lift/plugins の行と重ならない(上書きが優先)', candidates.filter((f) => folderGuests.has(f[0].toLowerCase())).map((f) => f[0]), []);
  ok('自動発見: 候補のキーは一意', candidates.length - new Set(candidates.map(keyOf)).size, 0);
  // 非重複ベース(#3048): inputs/plugin-bases.tsv の既存行(固定)は 64 KiB 境界で、前の行と重ならない。候補の base は ss-build が表の末尾の後に決める(その試験は Rust 側)
  const ALIGN = 0x10000n;
  const recorded = table('inputs/plugin-bases.tsv').map((f) => ({ key: f[0], base: BigInt(f[1]), size: BigInt(f[2]) })).sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
  ok('非重複ベース: 既存行の base は 64 KiB 境界', recorded.filter((r) => r.base % ALIGN !== 0n).map((r) => r.key), []);
  ok('非重複ベース: 既存行の aligned_size は 64 KiB の倍数', recorded.filter((r) => r.size % ALIGN !== 0n).map((r) => r.key), []);
  ok('非重複ベース: 既存行は前の行と重ならない(base + aligned_size <= 次の base)', recorded.filter((r, i) => i > 0 && recorded[i - 1].base + recorded[i - 1].size > r.base).map((r) => r.key), []);
  ok('非重複ベース: 既存行の content_key は一意', recorded.length - new Set(recorded.map((r) => r.key)).size, 0);
  const builtinPrefixes = fs.readFileSync(path.join(ROOT, 'ci/plugin-builtin-prefixes.txt'), 'utf8').split(/\r?\n/).filter(Boolean).map((p) => p.toLowerCase());
  const inBuiltin = (guest) => builtinPrefixes.some((p) => (p.endsWith('\\') ? guest.toLowerCase().startsWith(p) : guest.toLowerCase() === p));
  ok('自動発見: 候補の guest は ci/plugin-builtin-prefixes.txt の内に在る(抽出の接頭辞に入り、host-extra/plugins に取り出される)', candidates.filter((f) => !inBuiltin(f[0])).map((f) => f[0]), []);
  // realmods.list(#3048): seed pack に格納し、main_two.c は response_file_add で @ の項目を読む。
  const rsText = fs.readFileSync(path.join(ROOT, 'lift/crates/ss-build/src/plugins.rs'), 'utf8');
  const mainTwo = fs.readFileSync(path.join(ROOT, 'lift/harness/two/main_two.c'), 'utf8');
  const responseFile = fs.readFileSync(path.join(ROOT, 'lift/harness/two/response_file.h'), 'utf8');
  ok('realmods.list: plugins.rs の定数は realmods.list で、引数は :@/data/seed/ の形', [rsText.includes('const REALMODS_LIST: &str = "realmods.list";'), rsText.includes('":@/data/seed/{REALMODS_LIST}"')], [true, true]);
  ok('realmods.list: generate が OUT_DIR へ書き、seed.args の --extra で seed pack に入れる', [rsText.includes('write(&format!("{OUT_DIR}/{REALMODS_LIST}"), &realmods_list(&pairs))'), rsText.includes('"--extra\\n{OUT_DIR}/{REALMODS_LIST}\\n"'), /--lazy-file[^\n]*REALMODS_LIST/.test(rsText)], [true, true, false]);
  ok('realmods.list: main_two.c は response_file_add で @ の項目を読み、response_file.h は入れ子の @ を拒む', [mainTwo.includes('response_file_add(tok + 1, rpath, &nreal, MAIN_REAL_MAX)'), responseFile.includes('names another response file')], [true, true]);

  // (C) 実行: response_file_add(lift/harness/two/response_file.h)を、自己検査(response_file_selftest.c)を cc で作って走らせる。全 13 件が ok で終了コードは 0
  const rfTmp = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-pr-rf-'));
  try {
    const list = '/data/foo.12340000.dll\n/data/bar.12350000.dll\n';
    const listPath = path.join(rfTmp, 'realmods.list');
    const seedTsv = path.join(rfTmp, 'seed.tsv');
    const seedPath = path.join(rfTmp, 'seed.bin');
    fs.writeFileSync(listPath, list);
    fs.writeFileSync(seedTsv, '');
    const seedRun = spawnSync(process.execPath, [path.join(ROOT, 'app/scripts/pack-seed.mjs'), '--root', rfTmp, '--tsv', seedTsv, '--extra', listPath, '--out', seedPath], { encoding: 'utf8' });
    ok('realmods.list: seed pack の作成が成功する', seedRun.status, 0);
    if (seedRun.status === 0) {
      const pack = fs.readFileSync(seedPath);
      const dataStart = 12 + pack.readUInt32LE(8);
      const { files } = JSON.parse(pack.toString('utf8', 12, dataStart));
      const entry = files.find((file) => file.path === 'seed/realmods.list');
      ok('realmods.list: seed pack 内のパスと内容がレスポンスファイルに一致する',
        entry && pack.toString('utf8', dataStart + entry.offset, dataStart + entry.offset + entry.size), list);
    }
    const rfBin = path.join(rfTmp, 'response_file_selftest');
    const rfBuild = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', path.join(ROOT, 'lift/harness/two'), path.join(ROOT, 'lift/harness/two/response_file_selftest.c'), '-o', rfBin], { encoding: 'utf8' });
    ok('realmods.list (C): 自己検査は cc で作れる(警告も誤り)', rfBuild.status, 0);
    const rfDir = path.join(rfTmp, 'files');
    fs.mkdirSync(rfDir);
    const rfRun = rfBuild.status === 0 ? spawnSync(rfBin, [rfDir], { encoding: 'utf8' }) : { status: -1, stdout: '' };
    const rfLines = rfRun.stdout.split('\n').filter(Boolean);
    ok('realmods.list (C): 自己検査の全件が ok で、終了コードは 0(LF・CRLF・末尾の改行無し・空行・入れ子の @・1024 件・1025 件・4 KiB 超・追記・無い file・読めない file)',
      [rfRun.status, rfLines.filter((l) => !l.startsWith('ok'))], [0, []]);
    ok('realmods.list (C): 自己検査は 13 件を走らせた(件数が減れば試験が消えたことになる)', rfLines.length, 13);
  } finally {
    fs.rmSync(rfTmp, { recursive: true, force: true });
  }
}

if (failed) {
  console.log(`FAIL ${failed} 件`);
  process.exit(1);
}
console.log('ok   全部通った');
