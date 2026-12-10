#!/usr/bin/env node
// spec/place-plugin-dlls.test.mjs : tools/place-plugin-dlls.mjs(作業ツリーに無い lift/plugins の DLL と Data を、内蔵のプラグインの取り出し(lift/out-app/host-extra/plugins)から複写する)を、一時ツリーで確かめる。
// 一時ツリーはリポジトリの中の .tmp-spec-pd-*(git の無視の対象)に作り、終わったら消す。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/place-plugin-dlls.mjs');
const mod = await import(pathToFileURL(TOOL).href).catch((e) => {
  console.log(`FAIL import: ${e.message.split('\n')[0]}`);
  return null;
});
let failed = mod ? 0 : 1;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};

const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');
const same = (p, b) => fs.existsSync(p) && fs.readFileSync(p).equals(b);
const HEADER = ['key', 'guest', 'role', 'sha256', 'size', 'hook', 'args', 'omit'].join('\t');
const DATA_HEADER = ['guest', 'installer', 'sha256', 'size'].join('\t');
const OUT = (placed, present, missing, mismatch) => JSON.stringify({ placed, present, missing, mismatch });
const ALPHA = Buffer.from('alpha box dll bytes\n');
const ALPHA_KEY = 'effects.alpha.a.dll';
const ALPHA_GUEST = 'Plugins\\Fruity\\Effects\\Alpha Box\\Alpha Box_x64.dll';
const ALPHA_SRC = 'Plugins/Fruity/Effects/Alpha Box/Alpha Box_x64.dll';
const ALPHA_SEED = 'lift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.alpha.a.dll';
const alphaTsv = () => `${HEADER}\n${ALPHA_KEY}\t${ALPHA_GUEST}\t本体\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n`;
const BLUR = Buffer.from('blur map bytes\n');
const BLUR_GUEST = 'Plugins\\Fruity\\Effects\\Edison\\Data\\Maps\\Blur - alt.fnv';
const BLUR_SRC = 'Plugins/Fruity/Effects/Edison/Data/Maps/Blur - alt.fnv';
const BLUR_HOST = 'plugins/Plugins/Fruity/Effects/Edison/Data/Maps/Blur_-_alt.fnv';
// the installer's own row of this file (inputs/installer-files.tsv): the name, the SHA-256 and the size it must have
const BLUR_ROW = `${BLUR_GUEST}\t${BLUR_GUEST}\t5840b4347a0fdbc0dfe37d2fc372a2d181ea00b1fed6c9073268b729ca225030\t152\n`;

const tmp = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-pd-'));
let seq = 0;
// 一時ツリー。plugins: フォルダ名 → plugin.tsv の中身、data: フォルダ名 → data.tsv の中身、extra: host-extra/plugins の下の相対のパス → 中身(null なら host-extra/plugins を作らない)
function repo({ plugins = {}, data = {}, extra = null } = {}) {
  const r = path.join(tmp, `r${seq++}`);
  fs.mkdirSync(path.join(r, 'ci'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'ci/plugin-builtin-prefixes.txt'), path.join(r, 'ci/plugin-builtin-prefixes.txt'));
  for (const [dir, text] of Object.entries(plugins)) {
    fs.mkdirSync(path.join(r, 'lift/plugins', dir), { recursive: true });
    fs.writeFileSync(path.join(r, 'lift/plugins', dir, 'plugin.tsv'), text);
  }
  for (const [dir, text] of Object.entries(data)) fs.writeFileSync(path.join(r, 'lift/plugins', dir, 'data.tsv'), text);
  if (extra) {
    fs.mkdirSync(path.join(r, 'lift/out-app/host-extra/plugins'), { recursive: true });
    for (const [rel, body] of Object.entries(extra)) {
      const p = path.join(r, 'lift/out-app/host-extra/plugins', rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    }
  }
  return r;
}
const host = (r, rel) => path.join(r, 'lift/out-app/host', rel);
const run = (r, extraArgs = []) => {
  const res = spawnSync(process.execPath, [TOOL, '--root', r, ...extraArgs], { encoding: 'utf8' });
  return { code: res.status, out: res.stdout.trim(), err: res.stderr };
};

try {
  // (a) 無い置き先(取り出しの先と seed の先の 2 つ)へ、取り出しツリーから複写する。JSON は 1 行
  const a = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  const ra = run(a);
  ok('DLL: 無い置き先(取り出しの先と seed の先)へ、取り出しの木から複写する。JSON は 1 行で placed 1',
    [ra.code, ra.out, same(host(a, `lift/out-plugins/${ALPHA_KEY}`), ALPHA), same(host(a, ALPHA_SEED), ALPHA)],
    [0, OUT(1, 0, 0, 0), true, true]);

  // (b) 在る置き先は触らない。中身が違えば警告だけ。両方在れば present 1 で通る
  const b = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  fs.mkdirSync(path.dirname(host(b, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b, `lift/out-plugins/${ALPHA_KEY}`), 'keep');
  fs.mkdirSync(path.dirname(host(b, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(b, ALPHA_SEED), ALPHA);
  const rb = run(b);
  ok('在る置き先: 両方在れば触らず present 1。中身が違えば警告だけで、exit 0',
    [rb.code, rb.out, fs.readFileSync(host(b, `lift/out-plugins/${ALPHA_KEY}`), 'utf8'), /warning/.test(rb.err)],
    [0, OUT(0, 1, 0, 0), 'keep', true]);

  // (b2) 一方だけ在るときは、無い方だけを置き、在る方は中身のまま
  const b2 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  fs.mkdirSync(path.dirname(host(b2, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b2, `lift/out-plugins/${ALPHA_KEY}`), 'keep');
  const rb2 = run(b2);
  ok('一方だけ在る置き先: 無い方(seed の先)だけを置き、在る方は中身のまま',
    [rb2.code, rb2.out, fs.readFileSync(host(b2, `lift/out-plugins/${ALPHA_KEY}`), 'utf8'), same(host(b2, ALPHA_SEED), ALPHA)],
    [0, OUT(1, 0, 0, 0), 'keep', true]);

  // (c) 源の sha256 が行と違えば、複写せず mismatch に数えて exit 1
  const c = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: Buffer.from('tampered\n') } });
  const rc = run(c);
  ok('sha256 が違う源: 複写せず、mismatch に数えて exit 1',
    [rc.code, rc.out, fs.existsSync(host(c, ALPHA_SEED)), /mismatch/.test(rc.err)],
    [1, OUT(0, 0, 0, 1), false, true]);

  // (d) 源が無い: missing に数え、exit 1。1 件ずつ標準エラーに出す
  const d = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { 'Plugins/Fruity/Effects/Other/Other_x64.dll': Buffer.from('other\n') } });
  const rd = run(d);
  ok('源が無い: missing に数え、exit 1。標準エラーに 1 行',
    [rd.code, rd.out, rd.err.split('\n').filter((l) => /missing/.test(l)).length],
    [1, OUT(0, 0, 1, 0), 1]);

  // (e) 取り出しツリー(host-extra/plugins)が無い作業(内蔵のプラグインの作業ではない): 置かず、missing に数えて exit 0
  const e = repo({ plugins: { 'alpha-box': alphaTsv() } });
  const re = run(e);
  ok('host-extra/plugins が無い作業: 置かず、missing に数えて exit 0', [re.code, re.out], [0, OUT(0, 0, 1, 0)]);

  // (g) 接頭辞の外(Shared\)の DLL は、取り出しツリーに無くても missing でなく skipped。exit 0
  const g = repo({
    plugins: { reverb: `${HEADER}\nreverb_x64.dll\tShared\\Reverb_x64.dll\t補助\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n` },
    extra: { [ALPHA_SRC]: ALPHA },
  });
  const rg = run(g);
  ok('接頭辞の外の DLL(Shared\\): missing に数えず、skipped と標準エラーに出し、exit 0',
    [rg.code, rg.out, /skipped 1/.test(rg.err)], [0, OUT(0, 0, 0, 0), true]);

  // (g2) ci/plugin-builtin-prefixes.txt に入れた未抽出 Shared\*.dll(例: Shared\SG_x64.dll)は、host-extra/plugins から取り出し先と seed 先の両方へ複写する
  const SG = Buffer.from('sg shared helper dll bytes\n');
  const SG_OUT = 'lift/out-plugins/sg_x64.dll';
  const SG_SEED = 'lift/out-idle1/inputs/install/sg_x64.dll';
  const g2 = repo({
    plugins: { vocodex: `${HEADER}\nsg_x64.dll\tShared\\SG_x64.dll\t補助\t${digest(SG)}\t${SG.length}\tnone\t\t-\n` },
    extra: { 'Shared/SG_x64.dll': SG },
  });
  const rg2 = run(g2);
  ok('一覧にある Shared\\SG_x64.dll: host-extra/plugins から取り出し先と seed 先の両方へ複写する',
    [rg2.code, rg2.out, same(host(g2, SG_OUT), SG), same(host(g2, SG_SEED), SG)],
    [0, OUT(1, 0, 0, 0), true, true]);

  // (f1) Data: 行の綴り。取り出しツリーは guest のまま(空白あり)、置き先は plugins/ の下で空白を _ にする。installer の実物の行を使う
  const f = repo({
    plugins: { edison: `${HEADER}\neffects.edison.edison_x64.dll\tPlugins\\Fruity\\Effects\\Edison\\Edison_x64.dll\t本体\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n` },
    data: { edison: `${DATA_HEADER}\n${BLUR_ROW}` },
  });
  const rf = mod ? mod.rowsOf(f).filter((r) => r.guest === BLUR_GUEST) : [];
  ok('Data: 行の guest(空白のまま)と、置き先(plugins/ の下で空白を _)', rf.map((r) => [r.guest, r.targets]), [[BLUR_GUEST, [BLUR_HOST]]]);

  // (f2) Data の源は取り出しツリーの空白の綴りで探す。中身が違えば mismatch(源は在る。missing ではない)
  const f2 = repo({
    plugins: { edison: `${HEADER}\neffects.edison.edison_x64.dll\tPlugins\\Fruity\\Effects\\Edison\\Edison_x64.dll\t本体\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n` },
    data: { edison: `${DATA_HEADER}\n${BLUR_ROW}` },
    extra: { 'Plugins/Fruity/Effects/Edison/Edison_x64.dll': ALPHA, [BLUR_SRC]: Buffer.from('tampered\n') },
  });
  const rf2 = run(f2);
  ok('Data の源: 空白の綴りで見つかる(中身が違えば mismatch。missing ではない)',
    [rf2.code, rf2.out, /mismatch.*Blur - alt/.test(rf2.err), /missing/.test(rf2.err)],
    [1, OUT(1, 0, 0, 1), true, false]);

  // (f3) Data の複写: 源と行の sha256 が合えば、置き先(_ の綴り)へ複写する
  const f3 = repo({ extra: { [BLUR_SRC]: BLUR } });
  const counts = mod ? mod.placeRows(f3, [{ guest: BLUR_GUEST, sha: digest(BLUR), targets: [BLUR_HOST] }], () => {}) : {};
  ok('Data の複写: 置き先(_ の綴り)に、源と同じ中身を置く', [counts.placed, same(host(f3, BLUR_HOST), BLUR)], [1, true]);

  // (j) .exe の行(Issue #1499: PluginManager.exe): 取り出しの先が無ければ、resources の実物から複写する。源は接頭辞の外でも使う。seed の行は作らない
  const EXE_GUEST = 'System\\Tools\\Plugin Manager\\PluginManager.exe';
  const EXE_KEY = 'plugin-manager.pluginmanager.dll';
  const EXE_RES = 'resources/System/Tools/Plugin Manager/PluginManager.exe';
  const EXE_OUT = `lift/out-plugins/${EXE_KEY}`;
  const exeRepo = (body) => {
    const r = repo({ plugins: { 'plugin-manager': `${HEADER}\n${EXE_KEY}\t${EXE_GUEST}\t補助\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n` }, extra: {} });
    fs.mkdirSync(path.dirname(host(r, EXE_RES)), { recursive: true });
    if (body !== null) fs.writeFileSync(host(r, EXE_RES), body);
    return r;
  };
  const je = exeRepo(ALPHA);
  ok('exe の行: 取り出しの先だけが targets(源は resources の実物。seed の行は無い)',
    mod ? mod.rowsOf(je).map((r) => [r.guest, r.targets, r.from]) : null, [[EXE_GUEST, [EXE_OUT], 'resources']]);
  const rje = run(je);
  ok('exe の行: 取り出しの先が無ければ、resources の実物から複写する', [rje.code, rje.out, same(host(je, EXE_OUT), ALPHA)], [0, OUT(1, 0, 0, 0), true]);
  const jt = exeRepo(Buffer.from('tampered\n'));
  const rjt = run(jt);
  ok('exe の行: resources の実物の sha256 が違えば、複写せず mismatch に数えて exit 1', [rjt.code, rjt.out, fs.existsSync(host(jt, EXE_OUT)), /mismatch/.test(rjt.err)], [1, OUT(0, 0, 0, 1), false, true]);
  const jm = exeRepo(null);
  const rjm = run(jm);
  ok('exe の行: resources に実物が無ければ、missing に数えて exit 1', [rjm.code, rjm.out, /missing/.test(rjm.err)], [1, OUT(0, 0, 1, 0), true]);

  // (h) 検査に落ちる plugin.tsv: exit 1 で、理由を標準エラーに出す(判定は、受け入れの結果で続く)
  const h = repo({ plugins: { bad: 'key\tguest\trole\n' } });
  const rh = run(h);
  ok('plugin.tsv が検査で落ちる: exit 1(標準エラーに理由)', [rh.code, rh.out, /place-plugin-dlls: .*header/.test(rh.err)], [1, '', true]);

  // (i) lift/plugins が無い: 行が無いので、0 件で exit 0
  const i = repo({});
  const ri = run(i);
  ok('lift/plugins が無ければ、0 件で exit 0', [ri.code, ri.out], [0, OUT(0, 0, 0, 0)]);

  // (k) guest に . や .. ステップがあれば、源を探さず exit 1(ツリーの外へ出ない)
  const k = repo({ plugins: { 'alpha-box': `${HEADER}\n${ALPHA_KEY}\tPlugins\\Fruity\\Effects\\..\\Alpha.dll\t本体\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n` }, extra: { [ALPHA_SRC]: ALPHA } });
  const rk = run(k);
  ok('guest に .. の段があれば、exit 1(木の外へ出ない)', [rk.code, /unsafe/.test(rk.err)], [1, true]);

  // (l1) --strict: 在る置き先の sha256 が違っても、host-extra/plugins の検証済みソースが一致すれば上書きして exit 0
  const l1 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  fs.mkdirSync(path.dirname(host(l1, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(l1, `lift/out-plugins/${ALPHA_KEY}`), 'stale-dll');
  fs.mkdirSync(path.dirname(host(l1, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(l1, ALPHA_SEED), ALPHA);
  const rl1 = run(l1, ['--strict']);
  ok('--strict: sha256 不一致の置き先を検証済みソースで上書きし placed 1 / exit 0',
    [rl1.code, rl1.out, same(host(l1, `lift/out-plugins/${ALPHA_KEY}`), ALPHA), same(host(l1, ALPHA_SEED), ALPHA), /replaced stale/.test(rl1.err)],
    [0, OUT(1, 0, 0, 0), true, true, true]);

  // (l2) --strict: 在る置き先の sha256 が違い、源も sha256 不一致なら上書きせず mismatch 1 / exit 1 (fail-closed)
  const l2 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: Buffer.from('tampered\n') } });
  fs.mkdirSync(path.dirname(host(l2, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(l2, `lift/out-plugins/${ALPHA_KEY}`), 'stale-dll');
  fs.mkdirSync(path.dirname(host(l2, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(l2, ALPHA_SEED), 'stale-seed');
  const rl2 = run(l2, ['--strict']);
  ok('--strict: 在る置き先と源の両方が sha256 不一致なら exit 1(fail-closed)',
    [rl2.code, rl2.out, fs.readFileSync(host(l2, `lift/out-plugins/${ALPHA_KEY}`), 'utf8'), /mismatch/.test(rl2.err)],
    [1, OUT(0, 0, 0, 1), 'stale-dll', true]);

  // (l3) --strict: 在る置き先の sha256 が違い、源が欠落していれば missing 1 / exit 1 (fail-closed)
  const l3 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: {} });
  fs.mkdirSync(path.dirname(host(l3, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(l3, `lift/out-plugins/${ALPHA_KEY}`), 'stale-dll');
  fs.mkdirSync(path.dirname(host(l3, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(l3, ALPHA_SEED), ALPHA);
  const rl3 = run(l3, ['--strict']);
  ok('--strict: 在る置き先が sha256 不一致で源も欠落なら exit 1(fail-closed)',
    [rl3.code, rl3.out, /missing/.test(rl3.err)],
    [1, OUT(0, 0, 1, 0), true]);

  // (l4) --strict: 接頭辞外(Shared\Reverb_x64.dll)でも、在って一致すれば present 1 / exit 0、欠落または sha256 不一致なら exit 1
  const revTsv = `${HEADER}\nreverb_x64.dll\tShared\\Reverb_x64.dll\t補助\t${digest(ALPHA)}\t${ALPHA.length}\tnone\t\t-\n`;
  const l4Ok = repo({ plugins: { reverb: revTsv }, extra: {} });
  for (const t of ['lift/out-plugins/reverb_x64.dll', 'lift/out-idle1/inputs/install/reverb_x64.dll']) {
    fs.mkdirSync(path.dirname(host(l4Ok, t)), { recursive: true });
    fs.writeFileSync(host(l4Ok, t), ALPHA);
  }
  const rl4Ok = run(l4Ok, ['--strict']);
  ok('--strict: 接頭辞外でも置き先が一致していれば present 1 / exit 0', [rl4Ok.code, rl4Ok.out], [0, OUT(0, 1, 0, 0)]);

  const l4Stale = repo({ plugins: { reverb: revTsv }, extra: {} });
  for (const t of ['lift/out-plugins/reverb_x64.dll', 'lift/out-idle1/inputs/install/reverb_x64.dll']) {
    fs.mkdirSync(path.dirname(host(l4Stale, t)), { recursive: true });
    fs.writeFileSync(host(l4Stale, t), 'stale');
  }
  const rl4Stale = run(l4Stale, ['--strict']);
  ok('--strict: 接頭辞外の置き先が sha256 不一致なら mismatch 1 / exit 1', [rl4Stale.code, rl4Stale.out], [1, OUT(0, 0, 0, 1)]);

  const l4Miss = repo({ plugins: { reverb: revTsv }, extra: {} });
  const rl4Miss = run(l4Miss, ['--strict']);
  ok('--strict: 接頭辞外の置き先が欠落なら missing 1 / exit 1', [rl4Miss.code, rl4Miss.out], [1, OUT(0, 0, 1, 0)]);

  // (l5) --strict: host-extra/plugins 不在は exit 1 (fail-closed)
  const l5 = repo({ plugins: { 'alpha-box': alphaTsv() } });
  const rl5 = run(l5, ['--strict']);
  ok('--strict: host-extra/plugins 不在なら exit 1', rl5.code, 1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed === 0 ? 'ok   place-plugin-dlls: 全部通った' : `FAIL place-plugin-dlls: ${failed} 件`);
process.exit(failed === 0 ? 0 : 1);
