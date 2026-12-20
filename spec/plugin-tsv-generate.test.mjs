// Issue #2342: tools/plugin-layout/gen-plugin-tsv.mjs（plugin.tsv の生成器）の検査。既存の定義（lift/plugins/*/plugin.tsv）は、生成器の出力、または入力表から引いた値と、8 列すべてが 1 件でも違えば失敗する。
// 生成器の入力の外にある定義は OUTSIDE_INPUTS で理由と共に名指しし、guest・SHA-256・大きさは inputs/installer-files.tsv と、残りの列はここに書いた値と比べる。名指しの無い定義は比べられずに失敗する。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generate, keyOf } from '../tools/plugin-layout/gen-plugin-tsv.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GENERATOR = join(ROOT, 'tools', 'plugin-layout', 'gen-plugin-tsv.mjs');
const OUT = join(ROOT, '.tmp-plugin-tsv-generate');
const BUSY = join(ROOT, '.tmp-plugin-tsv-generate-busy');
const NOT_DIR = join(ROOT, '.tmp-plugin-tsv-generate-file');
const SHARED_HOOK_FILE = 'lift/harness/hooks/sigengine-delphi-effect-hook-points.txt';
const PREFIX = 'Plugins\\Fruity\\';
const COLUMNS = ['key', 'guest', 'role', 'sha256', 'size', 'hook', 'args', 'omit'];
const DEFAULT_ARGS = '--pdata';
const DEFAULT_OMIT = '-';

// 生成器の入力（inputs/plugin-classes.tsv）は Plugins\Fruity\ の DLL だけを持つので、それ以外の定義は手で置かれ、ここに理由と共に名指しする。
// 行ごとの値（key・role・hook・args・omit）は、入力表に無いのでここに書く。guest・SHA-256・大きさは inputs/installer-files.tsv の行と比べる。hook を省くと inputs/plugin-hooks.tsv の行と比べる。
const OUTSIDE_INPUTS = new Map([
  ['sg', { reason: 'Shared\\SG_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'sg_x64.dll', guest: 'Shared\\SG_x64.dll', role: '補助', args: '--pdata --reloc-seeds', omit: DEFAULT_OMIT }] }],
  ['lameenc', { reason: 'Shared\\LAMEenc_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'lameenc_x64.dll', guest: 'Shared\\LAMEenc_x64.dll', role: '補助', hook: 'none', args: '--pdata --reloc-seeds --rva-tables lift/plugins/lameenc/rva-tables.txt', omit: DEFAULT_OMIT }] }],
  ['ilsvg', { reason: 'Shared\\ILSvg_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'ilsvg_x64.dll', guest: 'Shared\\ILSvg_x64.dll', role: '補助', hook: 'none', args: '--pdata --reloc-seeds --rva-tables lift/plugins/ilsvg/rva-tables.txt', omit: DEFAULT_OMIT }] }],
  ['elastique', { reason: 'Shared\\elastique_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'elastique_x64.dll', guest: 'Shared\\elastique_x64.dll', role: '補助', hook: 'none', args: '--pdata --hle-entries lift/harness/hooks/elastique-hle-entries.txt', omit: DEFAULT_OMIT }] }],
  ['reverb', { reason: 'Shared\\Reverb_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'reverb_x64.dll', guest: 'Shared\\Reverb_x64.dll', role: '補助', hook: 'none', args: DEFAULT_ARGS, omit: DEFAULT_OMIT }] }],
  ['oggio', { reason: 'Shared\\oggio_x64.dll（Shared\\ の共有 DLL）', rows: [{ key: 'oggio.oggio_x64.dll', guest: 'Shared\\oggio_x64.dll', role: '補助', hook: 'none', args: DEFAULT_ARGS, omit: DEFAULT_OMIT }] }],
  ['control-creator', { reason: 'System\\Tools\\Control Creator\\ControlCreator.exe（System\\Tools\\ の実行ファイル）', rows: [{ key: 'control-creator.controlcreator.dll', guest: 'System\\Tools\\Control Creator\\ControlCreator.exe', role: '補助', hook: 'rva:0x1c250,0x3b9f0,0x3ba10', args: '--pdata --seh-handler 0x10b20', omit: DEFAULT_OMIT }] }],
  ['plugin-manager', { reason: 'System\\Tools\\Plugin Manager\\PluginManager.exe（System\\Tools\\ の実行ファイル）', rows: [{ key: 'plugin-manager.pluginmanager.dll', guest: 'System\\Tools\\Plugin Manager\\PluginManager.exe', role: '補助', hook: 'rva:0x1b650,0x38f50,0x38f70', args: '--pdata --seh-handler 0x10530', omit: DEFAULT_OMIT }] }],
]);

// 定義は手で置かれているが、生成器は基盤待ちの DLL（inputs/vfx-deferred.tsv）を含むフォルダを作らない。定義の行は入力表の行と、8 列すべてが一致しなければならない。
const DEFINED_BUT_LEFT_OUT = new Map([
  ['fruity-delay-3', 'Plugins\\Fruity\\Effects\\Fruity Delay 3\\engine_x64.dll（補助）が GPU の基盤待ち（opengl32.dll を import）。定義は本体 1 件だけ'],
  ['fl-studio-mobile-rack', 'Plugins\\Fruity\\Generators\\FL Studio Mobile Rack\\FL Studio Mobile Rack_x64.dll（本体）が GPU の基盤待ち（d3d11.dll を import、inputs/vfx-deferred.tsv）。定義は本体 1 件だけ（#2553）'],
]);

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const inputRows = (rel) => read(rel).replace(/\r\n/g, '\n').split('\n').slice(1).filter((l) => l !== '').map((l) => l.split('\t'));
const installerRows = () => read('inputs/installer-files.tsv').replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '' && !l.startsWith('#')).slice(1).map((l) => l.split('\t'));
const basenameOf = (guest) => guest.split('\\').pop();
const tables = () => ({
  classes: read('inputs/plugin-classes.tsv'),
  hooks: read('inputs/plugin-hooks.tsv'),
  deferred: read('inputs/vfx-deferred.tsv'),
  exceptions: read('inputs/plugin-hook-exceptions.tsv'),
  options: read('inputs/plugin-options.tsv'),
  shared: read(SHARED_HOOK_FILE),
});

function parsePluginTsv(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '' && !l.startsWith('#'));
  const [header, ...rows] = lines.map((l) => l.split('\t'));
  assert.deepEqual(header, COLUMNS);
  return rows.map((f) => {
    assert.equal(f.length, COLUMNS.length, `8 columns: ${f.join(' | ')}`);
    return Object.fromEntries(COLUMNS.map((c, i) => [c, f[i]]));
  });
}

// existing（defined）と expected（生成器の出力、または入力表から引いた行）を guest で突き合わせ、8 列を文字どおりに比べる。
function differences(folder, existing, expected) {
  const out = [];
  const byGuest = new Map(expected.map((r) => [r.guest, r]));
  const definedGuests = new Set(existing.map((r) => r.guest));
  for (const r of expected) if (!definedGuests.has(r.guest)) out.push(`${folder}: ${r.guest} is expected, but not defined`);
  for (const e of existing) {
    const g = byGuest.get(e.guest);
    if (!g) {
      out.push(`${folder}: ${e.guest} is defined, but not expected`);
      continue;
    }
    for (const c of COLUMNS) if (e[c] !== g[c]) out.push(`${folder} ${e.guest} ${c}: defined ${e[c]}, expected ${g[c]}`);
  }
  return out;
}

before(() => {
  rmSync(OUT, { recursive: true, force: true });
  rmSync(NOT_DIR, { force: true });
});

after(() => {
  rmSync(OUT, { recursive: true, force: true });
  rmSync(BUSY, { recursive: true, force: true });
  rmSync(NOT_DIR, { force: true });
});

test('the generator writes one plugin.tsv per folder, in the format of lift/plugins', () => {
  const run = spawnSync(process.execPath, [GENERATOR, OUT], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const folders = readdirSync(OUT).sort();
  assert.ok(folders.length > 0);
  for (const folder of folders) {
    const rows = parsePluginTsv(readFileSync(join(OUT, folder, 'plugin.tsv'), 'utf8'));
    assert.ok(rows.length > 0, folder);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, `${folder}: keys are unique`);
    for (const r of rows) {
      assert.ok(r.guest.startsWith(PREFIX), r.guest);
      assert.match(r.hook, /^(none|existing|rva:0x[0-9a-f]+,0x[0-9a-f]+,0x[0-9a-f]+)$/, `${folder} ${r.guest}`);
    }
    const mains = rows.filter((r) => r.role === '本体');
    for (const kind of new Set(rows.map((r) => r.key.split('.')[0]))) {
      assert.equal(mains.filter((r) => r.key.startsWith(`${kind}.`)).length, 1, `${folder}: one 本体 in ${kind}`);
    }
  }
});

test('every defined plugin.tsv of lift/plugins matches the generator output in all eight columns, or is named in OUTSIDE_INPUTS or DEFINED_BUT_LEFT_OUT and checked against its input rows', () => {
  const { folders, skipped } = generate(tables());
  const left = new Map(skipped.map((s) => [s.folder, s.reason]));
  const classes = new Map(inputRows('inputs/plugin-classes.tsv').map((f) => [f[0], f]));
  const hooks = new Map(inputRows('inputs/plugin-hooks.tsv').map((f) => [f[0], `rva:${f.slice(1, 4).join(',')}`]));
  const options = new Map(inputRows('inputs/plugin-options.tsv').map((f) => [f[0], { hook: f[1], args: f[2], omit: f[3] }]));
  const installer = new Map(installerRows().map((f) => [f[0], { size: f[1], sha: f[2] }]));
  const problems = [];
  const defined = new Set();
  let compared = 0;
  for (const folder of readdirSync(join(ROOT, 'lift', 'plugins')).sort()) {
    const path = join(ROOT, 'lift', 'plugins', folder, 'plugin.tsv');
    if (!existsSync(path)) continue;
    defined.add(folder);
    const existing = parsePluginTsv(readFileSync(path, 'utf8'));
    if (folders.has(folder)) {
      compared++;
      problems.push(...differences(folder, existing, parsePluginTsv(folders.get(folder))));
    } else if (OUTSIDE_INPUTS.has(folder)) {
      const expected = [];
      for (const r of OUTSIDE_INPUTS.get(folder).rows) {
        const inst = installer.get(r.guest);
        if (!inst) {
          problems.push(`${folder}: ${r.guest} is not a row of inputs/installer-files.tsv`);
          continue;
        }
        expected.push({ key: r.key, guest: r.guest, role: r.role, sha256: inst.sha, size: inst.size, hook: r.hook ?? hooks.get(r.guest), args: r.args, omit: r.omit });
      }
      problems.push(...differences(folder, existing, expected));
    } else if (DEFINED_BUT_LEFT_OUT.has(folder) && left.has(folder)) {
      const expected = [];
      for (const r of existing) {
        const c = classes.get(r.guest);
        if (!c) {
          problems.push(`${folder} ${r.guest}: not a row of inputs/plugin-classes.tsv`);
          continue;
        }
        const o = options.get(r.guest) ?? {};
        const hook = o.hook === 'existing' ? 'existing' : hooks.get(r.guest) ?? (c[7] === '不要' ? 'none' : undefined);
        if (hook === undefined) {
          problems.push(`${folder} ${r.guest}: has no row in inputs/plugin-hooks.tsv, and its hook の要否 is ${c[7]}`);
          continue;
        }
        expected.push({ key: keyOf(c[3], folder, basenameOf(r.guest)), guest: r.guest, role: c[4], sha256: c[2], size: c[1], hook, args: o.args ?? DEFAULT_ARGS, omit: o.omit ?? DEFAULT_OMIT });
      }
      problems.push(...differences(folder, existing, expected));
    } else if (left.has(folder)) {
      problems.push(`${folder}: defined, but left out by the generator (${left.get(folder)}), and not named in DEFINED_BUT_LEFT_OUT`);
    } else {
      problems.push(`${folder}: defined, but neither generated nor named in OUTSIDE_INPUTS or DEFINED_BUT_LEFT_OUT with a reason`);
    }
  }
  for (const folder of OUTSIDE_INPUTS.keys()) if (!defined.has(folder)) problems.push(`${folder}: named in OUTSIDE_INPUTS, but not defined`);
  for (const folder of DEFINED_BUT_LEFT_OUT.keys()) if (!defined.has(folder) || !left.has(folder)) problems.push(`${folder}: named in DEFINED_BUT_LEFT_OUT, but not defined and left out`);
  assert.ok(compared > 0);
  assert.deepEqual(problems, []);
});

test('a 本体 that needs hook points (要 or 既存) and has no row in inputs/plugin-hooks.tsv is refused, not written as none', () => {
  const t = tables();
  for (const dll of ['Plugins\\Fruity\\Effects\\Edison\\Edison_x64.dll', 'Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll']) {
    const hooks = t.hooks.split('\n').filter((l) => !l.startsWith(`${dll}\t`)).join('\n');
    assert.throws(() => generate({ ...t, hooks }), /_x64\.dll.*inputs\/plugin-hooks\.tsv/);
  }
});

test('a hook row with fewer than three hex RVAs is refused, not written as a short rva: line', () => {
  const t = tables();
  const dll = 'Plugins\\Fruity\\Effects\\Edison\\Edison_x64.dll';
  for (const cells of ['0x1b7b0\t0x393b0', '0x1b7b0', '']) {
    const hooks = t.hooks.split('\n').map((l) => (l.startsWith(`${dll}\t`) ? `${dll}\t${cells}` : l)).join('\n');
    assert.notEqual(hooks, t.hooks);
    assert.throws(() => generate({ ...t, hooks }), (e) => e.message.includes(dll) && e.message.includes('three hex RVAs'));
  }
});

test('a 既存 hook row that differs from the shared hook point file is refused', () => {
  const t = tables();
  const dll = 'Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll';
  const hooks = t.hooks.split('\n').map((l) => (l.startsWith(`${dll}\t`) ? l.replace('\t0x17bc0\t', '\t0x17bc8\t') : l)).join('\n');
  assert.notEqual(hooks, t.hooks);
  assert.throws(() => generate({ ...t, hooks }), (e) => e.message.includes(dll) && e.message.includes('既存'));
});

test('a 補助 that needs hook points (要 or 既存) with no row and no none exception is refused, not written as none', () => {
  const t = tables();
  for (const dll of ['Plugins\\Fruity\\Effects\\Distructor\\module\\Module_x64.dll', 'Plugins\\Fruity\\Generators\\DirectWave\\editor_x64.dll']) {
    const exceptions = t.exceptions.split('\n').filter((l) => !l.startsWith(`${dll}\t`)).join('\n');
    assert.throws(() => generate({ ...t, exceptions }), (e) => e.message.includes(dll) && e.message.includes('inputs/plugin-hooks.tsv'));
  }
});

test('a hook exception on a DLL that needs no hook point, or that is not a generated DLL, is refused', () => {
  const t = tables();
  for (const dll of ['Plugins\\Fruity\\Generators\\DirectWave\\DirectWave_x64.dll', 'Plugins\\Fruity\\Effects\\Edison\\Data\\Scripts\\Examples\\testdll_x64.dll']) {
    const exceptions = `${t.exceptions}${dll}\tnone\t試験\n`;
    assert.throws(() => generate({ ...t, exceptions }), (e) => e.message.includes(dll));
  }
});

test('an option row (hook token, args or omit) for a DLL that is not generated, or with a malformed token or omit, is refused', () => {
  const t = tables();
  const notGenerated = `${t.options}Plugins\\Fruity\\Effects\\Nothing\\Nothing_x64.dll\t\t--pdata\t-\t試験\n`;
  assert.throws(() => generate({ ...t, options: notGenerated }), /Nothing_x64\.dll/);
  const badOmit = t.options.replace('\t0x2c13a0\t', '\tzz\t');
  assert.notEqual(badOmit, t.options);
  assert.throws(() => generate({ ...t, options: badOmit }), /zz/);
  const badToken = t.options.replace('\texisting\t--pdata\t-\t', '\trva:0x1\t--pdata\t-\t');
  assert.notEqual(badToken, t.options);
  assert.throws(() => generate({ ...t, options: badToken }), /hook token rva:0x1/);
});

test('the hook token existing is written as existing, and only for a 既存 DLL with a hook row', () => {
  const t = tables();
  const { folders } = generate(t);
  const balance = parsePluginTsv(folders.get('fruity-balance')).find((r) => r.guest.endsWith('\\Fruity Balance_x64.dll'));
  assert.equal(balance?.hook, 'existing');
  const delay = parsePluginTsv(folders.get('fruity-delay')).find((r) => r.guest.endsWith('\\Fruity Delay_x64.dll'));
  assert.match(delay?.hook ?? '', /^rva:0x17bc0,0x31d70,0x31d90$/);
  const edison = 'Plugins\\Fruity\\Effects\\Edison\\Edison_x64.dll';
  assert.throws(() => generate({ ...t, options: `${t.options}${edison}\texisting\t--pdata\t-\t試験\n` }), (e) => e.message.includes(edison) && e.message.includes('existing'));
});

test('a 補助 with a none exception is written as none, and an 未計測 exception leaves its folder out with the reason', () => {
  const { folders, skipped } = generate(tables());
  const module = parsePluginTsv(folders.get('distructor')).find((r) => r.guest.endsWith('\\Module_x64.dll'));
  assert.equal(module?.hook, 'none');
  assert.match(skipped.find((s) => s.folder === 'directwave')?.reason ?? '', /未計測/);
  assert.ok(!folders.has('directwave'));
});

test('a hook row for a DLL that is not in inputs/plugin-classes.tsv is refused', () => {
  const t = tables();
  const hooks = `${t.hooks}Plugins\\Fruity\\Effects\\Nothing\\Nothing_x64.dll\t0x1000\t0x2000\t0x3000\t\t\t\t\t\t\n`;
  assert.throws(() => generate({ ...t, hooks }), /Nothing_x64\.dll/);
});

test('a DLL on the GPU or CLR basis is not generated, and its folder is reported as left out', () => {
  const { folders, skipped } = generate(tables());
  assert.ok(skipped.some((s) => s.folder === 'flex'));
  const deferred = read('inputs/vfx-deferred.tsv').split('\n').slice(1).filter((l) => l !== '').map((l) => l.split('\t')[0]);
  for (const text of folders.values()) {
    for (const r of parsePluginTsv(text)) assert.ok(!deferred.includes(r.guest), r.guest);
  }
});

test('a folder name shared by an Effects and a Generators DLL is left out as a whole when one of them is on the GPU or CLR basis', () => {
  const t = tables();
  assert.ok(generate(t).folders.has('patcher'));
  const deferred = `${t.deferred}Plugins\\Fruity\\Generators\\Patcher\\Patcher_x64.dll\t試験\t\n`;
  const { folders, skipped } = generate({ ...t, deferred });
  assert.ok(!folders.has('patcher'));
  assert.ok(skipped.some((s) => s.folder === 'patcher' && /GPU or CLR/.test(s.reason)));
});

test('the generator refuses lift/plugins as the out dir', () => {
  const run = spawnSync(process.execPath, [GENERATOR, join(ROOT, 'lift', 'plugins')], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
  assert.ok(!existsSync(join(ROOT, 'lift', 'plugins', 'plugin.tsv')));
});

test('the generator refuses an out path that is a file, with the usage error code', () => {
  writeFileSync(NOT_DIR, 'x\n');
  const run = spawnSync(process.execPath, [GENERATOR, NOT_DIR], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
  assert.equal(readFileSync(NOT_DIR, 'utf8'), 'x\n');
});

test('the generator refuses an out dir that is not empty, so folders of an earlier run do not stay in it', () => {
  mkdirSync(BUSY, { recursive: true });
  writeFileSync(join(BUSY, 'keep.txt'), 'x\n');
  const run = spawnSync(process.execPath, [GENERATOR, BUSY], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
  assert.ok(existsSync(join(BUSY, 'keep.txt')));
  assert.ok(!existsSync(join(BUSY, 'patcher')));
});
