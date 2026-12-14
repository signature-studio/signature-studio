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
// 一時ツリー。plugins: フォルダ名 → plugin.tsv の中身、data: フォルダ名 → data.tsv の中身、extra: host-extra/plugins の下の相対パス → 中身(null なら作らない)、extraResources: host-extra/resources の下の相対パス → 中身(null なら作らない)
function repo({ plugins = {}, data = {}, extra = null, extraResources = null } = {}) {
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
  if (extraResources) {
    fs.mkdirSync(path.join(r, 'lift/out-app/host-extra/resources'), { recursive: true });
    for (const [rel, body] of Object.entries(extraResources)) {
      const p = path.join(r, 'lift/out-app/host-extra/resources', rel);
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

  // (b) C-04: 既定モードでも sha256 不一致の置き先は検証済みソースで上書き修復して placed 1 / exit 0
  const b = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  fs.mkdirSync(path.dirname(host(b, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b, `lift/out-plugins/${ALPHA_KEY}`), 'keep');
  fs.mkdirSync(path.dirname(host(b, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(b, ALPHA_SEED), ALPHA);
  const rb = run(b);
  ok('在る置き先 (C-04): sha256 不一致の置き先を検証済みソースで修復し placed 1 / exit 0',
    [rb.code, rb.out, same(host(b, `lift/out-plugins/${ALPHA_KEY}`), ALPHA), /replaced stale/.test(rb.err)],
    [0, OUT(1, 0, 0, 0), true, true]);

  // (b2) 一方だけ在る置き先が stale でも検証済みソースで両方修復・配置し placed 1 / exit 0
  const b2 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: { [ALPHA_SRC]: ALPHA } });
  fs.mkdirSync(path.dirname(host(b2, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b2, `lift/out-plugins/${ALPHA_KEY}`), 'keep');
  const rb2 = run(b2);
  ok('一方だけ在る置き先 (C-04): 欠落先を配置し既存 stale 先も検証済みソースで修復する',
    [rb2.code, rb2.out, same(host(b2, `lift/out-plugins/${ALPHA_KEY}`), ALPHA), same(host(b2, ALPHA_SEED), ALPHA)],
    [0, OUT(1, 0, 0, 0), true, true]);

  // (b3) C-04: 既定モードでも host-extra/plugins ありで stale 置き先を修復できる源が無ければ --strict と同一分類で fail-closed (missing 1 / exit 1)
  const b3 = repo({ plugins: { 'alpha-box': alphaTsv() }, extra: {} });
  fs.mkdirSync(path.dirname(host(b3, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b3, `lift/out-plugins/${ALPHA_KEY}`), 'stale-unrepairable');
  fs.mkdirSync(path.dirname(host(b3, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(b3, ALPHA_SEED), ALPHA);
  const rb3 = run(b3);
  ok('在る置き先 (C-04): 修復ソース不在の stale は既定モードでも missing 1 / exit 1 (fail-closed)',
    [rb3.code, rb3.out, /missing/.test(rb3.err)],
    [1, OUT(0, 0, 1, 0), true]);

  // (b4) host-extra/plugins 不在の既定モードはヘッダ契約通り missing 1 / exit 0
  const b4 = repo({ plugins: { 'alpha-box': alphaTsv() } });
  fs.mkdirSync(path.dirname(host(b4, `lift/out-plugins/${ALPHA_KEY}`)), { recursive: true });
  fs.writeFileSync(host(b4, `lift/out-plugins/${ALPHA_KEY}`), 'stale-no-extra');
  fs.mkdirSync(path.dirname(host(b4, ALPHA_SEED)), { recursive: true });
  fs.writeFileSync(host(b4, ALPHA_SEED), ALPHA);
  const rb4 = run(b4);
  ok('host-extra/plugins 不在 (既定モード): 置き先 stale でも missing 1 / exit 0',
    [rb4.code, rb4.out],
    [0, OUT(0, 0, 1, 0)]);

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

  // (j) .exe の行(PluginManager.exe): host-extra/resources が無くても host/resources の実物から lift/out-plugins/<key> へ複写する(接頭辞の外でも使う)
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
  ok('exe の行: targets は lift/out-plugins/<key> と resources/<guest> の 2 つ(from: resources)',
    mod ? mod.rowsOf(je).map((r) => [r.guest, r.targets, r.from]) : null, [[EXE_GUEST, [EXE_OUT, EXE_RES], 'resources']]);
  const rje = run(je);
  ok('exe の行: host-extra/resources 不在時は host/resources の実物から lift/out-plugins/<key> へ複写する',
    [rje.code, rje.out, same(host(je, EXE_OUT), ALPHA), same(host(je, EXE_RES), ALPHA)],
    [0, OUT(1, 0, 0, 0), true, true]);
  const jt = exeRepo(Buffer.from('tampered\n'));
  const rjt = run(jt);
  ok('exe の行: resources の実物の sha256 が違えば、複写せず mismatch に数えて exit 1', [rjt.code, rjt.out, fs.existsSync(host(jt, EXE_OUT)), /mismatch/.test(rjt.err)], [1, OUT(0, 0, 0, 1), false, true]);
  const jm = exeRepo(null);
  const rjm = run(jm);
  ok('exe の行: resources に実物が無ければ、missing に数えて exit 1', [rjm.code, rjm.out, /missing/.test(rjm.err)], [1, OUT(0, 0, 1, 0), true]);

  // (j2) .exe の行(ControlCreator.exe): host-extra/resources から lift/out-plugins/<key> と host/resources/<guest> の両方へ複写する(既定・--strict 両方)
  const CC = Buffer.from('control creator exe bytes\n');
  const CC_GUEST = 'System\\Tools\\Control Creator\\ControlCreator.exe';
  const CC_REL = 'System/Tools/Control Creator/ControlCreator.exe';
  const CC_KEY = 'control-creator.controlcreator.dll';
  const CC_OUT = `lift/out-plugins/${CC_KEY}`;
  const CC_RES = `resources/${CC_REL}`;
  const ccTsv = () => `${HEADER}\n${CC_KEY}\t${CC_GUEST}\t補助\t${digest(CC)}\t${CC.length}\tnone\t\t-\n`;

  const j2 = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: CC } });
  const rj2 = run(j2);
  ok('exe (host-extra/resources): 既定モードで lift/out-plugins と host/resources の両方へ複写する',
    [rj2.code, rj2.out, same(host(j2, CC_OUT), CC), same(host(j2, CC_RES), CC)],
    [0, OUT(1, 0, 0, 0), true, true]);
  const rj2Again = run(j2);
  ok('exe (host-extra/resources): 両方揃っていれば present 1 / exit 0',
    [rj2Again.code, rj2Again.out],
    [0, OUT(0, 1, 0, 0)]);

  // (j3) C-04: 既定モードでも host/resources が古い・lift/out-plugins が欠落のとき、検証済み host-extra/resources から両方修復・配置する
  const j3 = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: CC } });
  fs.mkdirSync(path.dirname(host(j3, CC_RES)), { recursive: true });
  fs.writeFileSync(host(j3, CC_RES), 'keep-stale-res');
  const rj3 = run(j3);
  ok('exe (host-extra/resources, C-04): 既定モードでも欠落先配置と既存不一致修復を両方行う',
    [rj3.code, rj3.out, same(host(j3, CC_OUT), CC), same(host(j3, CC_RES), CC), /replaced stale/.test(rj3.err)],
    [0, OUT(1, 0, 0, 0), true, true, true]);

  // (j3b) C-04: 既定モードで host/resources が stale かつ host-extra/resources 不在なら fail-closed (host/resources を源として検証し mismatch 1 / exit 1)
  const j3b = repo({ plugins: { 'control-creator': ccTsv() }, extra: {} });
  fs.mkdirSync(path.dirname(host(j3b, CC_RES)), { recursive: true });
  fs.writeFileSync(host(j3b, CC_RES), 'stale-res\n');
  fs.mkdirSync(path.dirname(host(j3b, CC_OUT)), { recursive: true });
  fs.writeFileSync(host(j3b, CC_OUT), CC);
  const rj3b = run(j3b);
  ok('exe (host/resources, C-04): 修復不能な stale exe は既定モードでも mismatch 1 / exit 1',
    [rj3b.code, rj3b.out, /mismatch/.test(rj3b.err)],
    [1, OUT(0, 0, 0, 1), true]);

  // (j4) host-extra/resources の sha256 不一致は既定モードでも fail-closed(host/resources が正しくても隠蔽せず mismatch 1 / exit 1)
  const j4 = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: Buffer.from('tampered-extra\n') } });
  fs.mkdirSync(path.dirname(host(j4, CC_RES)), { recursive: true });
  fs.writeFileSync(host(j4, CC_RES), CC);
  const rj4 = run(j4);
  ok('exe (host-extra/resources): 源の sha256 不一致なら複写せず mismatch 1 / exit 1',
    [rj4.code, rj4.out, fs.existsSync(host(j4, CC_OUT)), /mismatch/.test(rj4.err)],
    [1, OUT(0, 0, 0, 1), false, true]);

  // (j5) --strict: host-extra/resources から両方へ配置し、両方の古いファイルを検証済みソースで上書きする
  const j5 = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: CC } });
  const rj5 = run(j5, ['--strict']);
  ok('--strict exe (host-extra/resources): 欠落した両先へ配置して placed 1 / exit 0',
    [rj5.code, rj5.out, same(host(j5, CC_OUT), CC), same(host(j5, CC_RES), CC)],
    [0, OUT(1, 0, 0, 0), true, true]);
  const rj5Present = run(j5, ['--strict']);
  ok('--strict exe (host-extra/resources): 両先一致なら present 1 / exit 0',
    [rj5Present.code, rj5Present.out],
    [0, OUT(0, 1, 0, 0)]);

  const j5Stale = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: CC } });
  fs.mkdirSync(path.dirname(host(j5Stale, CC_OUT)), { recursive: true });
  fs.writeFileSync(host(j5Stale, CC_OUT), 'stale-out');
  fs.mkdirSync(path.dirname(host(j5Stale, CC_RES)), { recursive: true });
  fs.writeFileSync(host(j5Stale, CC_RES), 'stale-res');
  const rj5Stale = run(j5Stale, ['--strict']);
  ok('--strict exe (host-extra/resources): sha256 不一致の両先を検証済みソースで上書きし placed 1 / exit 0',
    [rj5Stale.code, rj5Stale.out, same(host(j5Stale, CC_OUT), CC), same(host(j5Stale, CC_RES), CC), rj5Stale.err.split('\n').filter((l) => /replaced stale/.test(l)).length],
    [0, OUT(1, 0, 0, 0), true, true, 2]);

  // (j6) --strict: host-extra/resources が無くても host/resources が検証済みなら stale な lift/out-plugins を修復できる(PluginManager.exe 経路)
  const j6 = exeRepo(ALPHA);
  fs.mkdirSync(path.dirname(host(j6, EXE_OUT)), { recursive: true });
  fs.writeFileSync(host(j6, EXE_OUT), 'stale-pm-out');
  const rj6 = run(j6, ['--strict']);
  ok('--strict exe (host/resources): host-extra/resources 不在でも検証済み host/resources で stale 先を上書きして exit 0',
    [rj6.code, rj6.out, same(host(j6, EXE_OUT), ALPHA), same(host(j6, EXE_RES), ALPHA), /replaced stale/.test(rj6.err)],
    [0, OUT(1, 0, 0, 0), true, true, true]);

  // (j7) --strict: 源の sha256 不一致または欠落は fail-closed (既存を上書きせず exit 1)
  const j7Bad = repo({ plugins: { 'control-creator': ccTsv() }, extra: {}, extraResources: { [CC_REL]: Buffer.from('bad-extra\n') } });
  fs.mkdirSync(path.dirname(host(j7Bad, CC_OUT)), { recursive: true });
  fs.writeFileSync(host(j7Bad, CC_OUT), 'stale-out');
  fs.mkdirSync(path.dirname(host(j7Bad, CC_RES)), { recursive: true });
  fs.writeFileSync(host(j7Bad, CC_RES), 'stale-res');
  const rj7Bad = run(j7Bad, ['--strict']);
  ok('--strict exe: host-extra/resources の sha256 不一致なら上書きせず mismatch 1 / exit 1 (fail-closed)',
    [rj7Bad.code, rj7Bad.out, fs.readFileSync(host(j7Bad, CC_OUT), 'utf8'), fs.readFileSync(host(j7Bad, CC_RES), 'utf8'), /mismatch/.test(rj7Bad.err)],
    [1, OUT(0, 0, 0, 1), 'stale-out', 'stale-res', true]);

  const j7Miss = repo({ plugins: { 'control-creator': ccTsv() }, extra: {} });
  fs.mkdirSync(path.dirname(host(j7Miss, CC_OUT)), { recursive: true });
  fs.writeFileSync(host(j7Miss, CC_OUT), 'stale-out');
  const rj7Miss = run(j7Miss, ['--strict']);
  ok('--strict exe: host-extra/resources と host/resources の両方に源が無ければ missing 1 / exit 1 (fail-closed)',
    [rj7Miss.code, rj7Miss.out, fs.readFileSync(host(j7Miss, CC_OUT), 'utf8'), /missing/.test(rj7Miss.err)],
    [1, OUT(0, 0, 1, 0), 'stale-out', true]);

  const j7StaleRes = exeRepo(Buffer.from('stale-host-res\n'));
  const rj7StaleRes = run(j7StaleRes, ['--strict']);
  ok('--strict exe: host-extra/resources 不在かつ host/resources が sha256 不一致なら mismatch 1 / exit 1 (fail-closed)',
    [rj7StaleRes.code, rj7StaleRes.out, fs.existsSync(host(j7StaleRes, EXE_OUT)), /mismatch/.test(rj7StaleRes.err)],
    [1, OUT(0, 0, 0, 1), false, true]);

  // (j8) .exe の guest に .. 段があれば exit 1
  const j8 = repo({
    plugins: { badexe: `${HEADER}\n${CC_KEY}\tSystem\\Tools\\..\\ControlCreator.exe\t補助\t${digest(CC)}\t${CC.length}\tnone\t\t-\n` },
    extra: {},
    extraResources: { [CC_REL]: CC },
  });
  const rj8 = run(j8);
  ok('exe の guest に .. の段があれば exit 1', [rj8.code, /unsafe/.test(rj8.err)], [1, true]);

  // (j9) host-extra/plugins 不在でも host-extra/resources だけあれば .exe は配置でき、sha256 不一致は fail-closed で exit 1
  const j9Ok = repo({ plugins: { 'control-creator': ccTsv() }, extraResources: { [CC_REL]: CC } });
  const rj9Ok = run(j9Ok);
  ok('exe (host-extra/plugins 不在): host-extra/resources から両先へ配置し placed 1 / exit 0',
    [rj9Ok.code, rj9Ok.out, same(host(j9Ok, CC_OUT), CC), same(host(j9Ok, CC_RES), CC)],
    [0, OUT(1, 0, 0, 0), true, true]);
  const j9Bad = repo({ plugins: { 'control-creator': ccTsv() }, extraResources: { [CC_REL]: Buffer.from('bad\n') } });
  const rj9Bad = run(j9Bad);
  ok('exe (host-extra/plugins 不在): host-extra/resources の sha256 不一致なら exit 1 (fail-closed)',
    [rj9Bad.code, rj9Bad.out, fs.existsSync(host(j9Bad, CC_OUT)), fs.existsSync(host(j9Bad, CC_RES))],
    [1, OUT(0, 0, 0, 1), false, false]);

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

  const rl4StaleDefault = run(l4Stale);
  ok('既定モード: 接頭辞外の置き先が sha256 不一致なら warning + exit 0(gen-wave-plugins accept 互換)', [rl4StaleDefault.code, rl4StaleDefault.out, /warning/.test(rl4StaleDefault.err)], [0, OUT(0, 0, 0, 0), true]);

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
