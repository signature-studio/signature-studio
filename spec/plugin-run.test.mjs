#!/usr/bin/env node
// spec/plugin-run.test.mjs : tools/plugin-run/run.mjs (Issue #1371)。名前の解決(lift/plugins の効果とインストゥルメントのフォルダ、大文字・空白・ハイフンを区別しない)、
// 存在しない名前と本体の行が無い名前で 1 で止まり、標準出力に何も出さないこと、読みの一致(分離 wasm の名前)、.flp の選び方を確かめる。(i) は Issue #1553。
// (e) は Issue #1524: 場面 (c) の候補(名前の境界、ASCII の内部名も、ルートの順、小さい順、最大 5 本)、試行の止め方、1 本の判定(passes)、--scene の不明な値(64)。Chrome は使わない。
// (f) は場面 (d) の flp(tools/plugin-run/flp.mjs): 書き戻しの往復、名前の差し替え(長さの欄と FLdt の長さ、状態の落とし方)。テンプレートのテストは build の出力(lift/out-app)が在るときだけ行う。
// 一時ディレクトリはリポジトリの中の .tmp-*(git の無視の対象)に作り、終わったら消す。終了コード 0 = 全部通った。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/plugin-run/run.mjs');
let failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
};

let m;
try {
  m = await import(pathToFileURL(TOOL).href);
} catch (e) {
  console.log(`FAIL 道具が読めない: ${e.message.split('\n')[0]}`);
  process.exit(1);
}
const { keyOf, externalVst3Stem, isExternalVst3Guest, effectRows, resolveNames, projectFor, wasmReadRe, isPlayFailure, playFailuresOf, candidatesFor, passes, pluginKindOf, isSilentUtilityPlugin, isSilenceOnlyFailure, requiresAudioFor, parseCliArgs, readExternalPresetFromBundle, sceneProjectFor, engineStopOf, formatEngineStopStderr, selectFailEngineLogLines, emitFailCapture, selectTargetAttempt, openProjectInDialog, isProblemsWindow, isProjectTitleLoaded, waitForProjectLoad, FILE_DLG_WAIT_STATE_EXPR, FILE_DLG_DIAG_EXPR } = m;
const flp = await import(pathToFileURL(path.join(ROOT, 'tools/plugin-run/flp.mjs')).href);

// 1) 存在しない名前は 1 で止まる(標準出力は空。バンドルの場所は読まれないので、在るディレクトリを渡す)
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 60000 });
const miss = run([ROOT, 'No Such Plugin']);
ok('存在しない名前で終了コード 1', miss.status === 1, `status ${miss.status}`);
ok('存在しない名前で標準出力が空', miss.stdout === '', JSON.stringify(miss.stdout));
ok('存在しない名前の理由が標準エラーに出る', /no effect plug-in named "No Such Plugin"/.test(miss.stderr), miss.stderr.slice(0, 200));

// 2) 本体の行が無い名前(補助だけのフォルダ。Plugin Manager)も 1 で止まる。Sytrus は解決が通るので、ここでは使わない
const aux = run([ROOT, 'Plugin Manager']);
ok('補助だけのフォルダ(Plugin Manager)で終了コード 1', aux.status === 1, `status ${aux.status}`);
ok('補助だけのフォルダで標準出力が空', aux.stdout === '', JSON.stringify(aux.stdout));
ok('補助だけのフォルダの理由が標準エラーに出る', /no effect plug-in named "Plugin Manager"/.test(aux.stderr), aux.stderr.slice(0, 200));

// 3) 名前が無いときは使い方の終了コード 64
const usage = run([ROOT]);
ok('名前が無いときは終了コード 64', usage.status === 64, `status ${usage.status}`);

// 4) 名前の比べ方: 大文字・空白・ハイフンを区別しない
ok('keyOf: "Fruity Balance" と "fruity-balance" は同じ', keyOf('Fruity Balance') === keyOf('fruity-balance'));
ok('keyOf: 大文字と小文字を区別しない', keyOf('FRUITY-FILTER') === keyOf('fruity filter'));

// 5) 効果の行: lift/plugins の本体(role 本体、key effects.* か generators.*)の行。Balance と Filter が在り、Sytrus(インストゥルメント)も在る
const rows = effectRows();
const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
ok('効果の行に Fruity Balance と Fruity Filter が在る', 'Fruity Balance' in byName && 'Fruity Filter' in byName, JSON.stringify(rows));
ok('効果の行の stem は DLL の key から .dll を除いたもの', byName['Fruity Balance']?.stem === 'effects.fruity-balance.fruity_balance_x64', JSON.stringify(byName['Fruity Balance']));
ok('効果とインストゥルメントの行だけ(key は effects.* か generators.*)。Sytrus(key generators.sytrus.sytrus_x64.dll)が在る',
  rows.every((r) => /^(effects|generators)\./.test(r.key)) && byName['Sytrus']?.key === 'generators.sytrus.sytrus_x64.dll', JSON.stringify(byName['Sytrus']));

// 6) 名前の解決
const got = resolveNames(['Fruity Balance', 'fruity-filter']);
ok('resolveNames: 2 つの名前が 2 行になる', got.length === 2 && got[0].folder === 'fruity-balance' && got[1].folder === 'fruity-filter', JSON.stringify(got));
const sy = resolveNames(['Sytrus']);
ok('resolveNames: インストゥルメント(Sytrus)は 1 行(folder sytrus、key generators.sytrus.sytrus_x64.dll)', sy.length === 1 && sy[0].folder === 'sytrus' && sy[0].key === 'generators.sytrus.sytrus_x64.dll', JSON.stringify(sy));
let threw = false;
try { resolveNames(['No Such Plugin']); } catch { threw = true; }
ok('resolveNames: 存在しない名前は投げる', threw);

// 7) 分離 wasm の読み(image-read の行の名前)は、本体の stem の後に任意の基底と .wasm
const re = wasmReadRe('effects.fruity-balance.fruity_balance_x64');
ok('wasmReadRe: 基底つきの wasm の名前に一致する', re.test('effects.fruity-balance.fruity_balance_x64.c1d0000.wasm'));
ok('wasmReadRe: DLL の名前には一致しない', !re.test('effects.fruity-balance.fruity_balance_x64.c1d0000.dll'));
ok('wasmReadRe: 別の本体には一致しない', !re.test('effects.fruity-filter.fruity_filter_x64.c580000.wasm'));

// 8) .flp の選び方: UTF-16LE の名前を含む物。ルートの順(host-extra が先)。同じルートでは最も小さい物
const tmp = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run.'));
try {
  const u16 = (s) => Buffer.from(s, 'utf16le');
  const a = path.join(tmp, 'a'), b = path.join(tmp, 'b'), c = path.join(tmp, 'c');
  fs.mkdirSync(path.join(a, 'sub'), { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  fs.mkdirSync(c, { recursive: true });
  fs.writeFileSync(path.join(a, 'sub', 'big.flp'), Buffer.concat([Buffer.alloc(4000), u16('Fruity Test')]));
  fs.writeFileSync(path.join(a, 'small.flp'), Buffer.concat([Buffer.alloc(100), u16('Fruity Test')]));
  fs.writeFileSync(path.join(a, 'ascii-only.flp'), Buffer.from('Fruity Test in ASCII only'));
  fs.writeFileSync(path.join(b, 'other.flp'), Buffer.concat([Buffer.alloc(10), u16('Fruity Test')]));
  fs.writeFileSync(path.join(c, 'none.flp'), Buffer.alloc(10));
  const pick = projectFor('Fruity Test', [a, b]);
  ok('projectFor: 同じ根では、UTF-16LE の名前を含む最も小さい .flp', pick === path.join(a, 'small.flp'), String(pick));
  ok('projectFor: 先の根に候補が在れば、後の根は見ない', projectFor('Fruity Test', [b, a]) === path.join(b, 'other.flp'), String(projectFor('Fruity Test', [b, a])));
  ok('projectFor: ASCII だけの名前は選ばない', projectFor('Fruity Test', [c]) === null);
  ok('projectFor: 名前の無い根は null', projectFor('Nothing Here', [a, b, c]) === null);
  ok('projectFor: 存在しない根は飛ばす', projectFor('Fruity Test', [path.join(tmp, 'missing'), a]) === path.join(a, 'small.flp'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 9) 再生の判定(Issue #1371): 失敗の行は、スレッドの失敗・サスペンドの誤り・エンジンの停止。それ以外の行は失敗ではない
ok('isPlayFailure: fle thread の失敗の行', isPlayFailure('[err] [js] fle thread 23 failed: SuspendError: trying to suspend JS frames'));
ok('isPlayFailure: 停止の行', isPlayFailure('sigengine: runtime message: fle: RaiseException: exception code 0xeedfade, flags 0x1, 8 argument(s) raised; no structured exception handling is modelled, stopped here'));
ok('isPlayFailure: メモリの行は失敗ではない', !isPlayFailure('[err] memory-usage: K32GetProcessMemoryInfo WorkingSetSize 198091964'));
ok('playFailuresOf: 再生が増え、失敗の行が無く、engine-idle なら空', playFailuresOf({ lines: ['[err] missing-path x'], state: 'engine-idle', quanta: 400 }).length === 0);
const fl = playFailuresOf({ lines: ['[err] [js] fle thread 23 failed: SuspendError: x', 'ok line'], state: 'engine-idle', quanta: 400 });
ok('playFailuresOf: 失敗の行だけを入れる', fl.length === 1 && fl[0].includes('SuspendError'), JSON.stringify(fl));
ok('playFailuresOf: quantaWhilePlaying が増えないと失敗', playFailuresOf({ lines: [], state: 'engine-idle', quanta: 0 }).length === 1);
ok('playFailuresOf: quantaWhilePlaying が測れないと失敗', playFailuresOf({ lines: [], state: 'engine-idle', quanta: null }).length === 1);
const ex = playFailuresOf({ lines: [], state: 'exited', stateNote: ' (x [y])', quanta: 400 });
ok('playFailuresOf: 再生の後に exited なら、状態の行が入る', ex.length === 1 && ex[0] === 'state exited after the play (x [y])', JSON.stringify(ex));

// (e) 場面 (c) の選び方と、1 本の判定(Issue #1524)。一時ディレクトリは .tmp-* の中に作る
const called = (f, ...a) => (typeof f === 'function' ? f(...a) : undefined);
const tmpE = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run.'));
try {
  const u16 = (s) => Buffer.from(s, 'utf16le');
  const pad = (n) => Buffer.alloc(n);
  const r1 = path.join(tmpE, 'r1'), r2 = path.join(tmpE, 'r2');
  fs.mkdirSync(r1, { recursive: true });
  fs.mkdirSync(r2, { recursive: true });
  fs.writeFileSync(path.join(r1, 'bank.flp'), u16('Fruity Delay Bank'));
  fs.writeFileSync(path.join(r1, 'two.flp'), u16('Fruity Delay 2'));
  fs.writeFileSync(path.join(r1, 'letter.flp'), u16('XFruity Delay'));
  fs.writeFileSync(path.join(r1, 'plain-big.flp'), Buffer.concat([pad(3000), u16('Fruity Delay')]));
  fs.writeFileSync(path.join(r1, 'plain-small.flp'), Buffer.concat([pad(100), u16('Fruity Delay')]));
  fs.writeFileSync(path.join(r1, 'dash.flp'), Buffer.concat([pad(500), u16('Fruity Delay - x')]));
  fs.writeFileSync(path.join(r1, 'nonascii.flp'), Buffer.concat([pad(20), u16('\u1ec9Fruity Delay')]));
  fs.writeFileSync(path.join(r2, 'plain.flp'), Buffer.concat([pad(10), u16('Fruity Delay')]));
  fs.writeFileSync(path.join(r2, 'plain3.flp'), Buffer.concat([pad(60), u16('Fruity Delay')]));
  fs.writeFileSync(path.join(r2, 'bank2.flp'), u16('Fruity Delay Bank'));
  const names = (list) => (list ?? []).map((f) => path.basename(f));
  const cand = called(candidatesFor, 'Fruity Delay', [r1, r2], 5);
  ok('candidatesFor: 部分一致の Bank・2 を除き、根の順・同じ根では小さい順、最大 5 本',
    JSON.stringify(names(cand)) === JSON.stringify(['nonascii.flp', 'plain-small.flp', 'dash.flp', 'plain-big.flp', 'plain.flp']), JSON.stringify(names(cand)));
  const cand2 = called(candidatesFor, 'Fruity Delay', [r2, r1], 5);
  ok('candidatesFor: 根の順を変えると、先の根の候補が先に来る',
    JSON.stringify(names(cand2)) === JSON.stringify(['plain.flp', 'plain3.flp', 'nonascii.flp', 'plain-small.flp', 'dash.flp']), JSON.stringify(names(cand2)));
  const cand3 = called(candidatesFor, 'Fruity Delay', [r1, r2]);
  ok('candidatesFor: 上限を省くと 6 本(最大 5 本は既定の上限ではない)', (cand3 ?? []).length === 6, String((cand3 ?? []).length));
  ok('candidatesFor: 名前が無い根は空', JSON.stringify(called(candidatesFor, 'Fruity Nothing', [r1, r2], 5)) === '[]');
  const has = (f) => Array.isArray(cand3) && cand3.length > 0 && !names(cand3).includes(f);
  ok('candidatesFor: 名前の直後が空白 1 字で、その次が英数字の物は除く', has('bank.flp') && has('bank2.flp') && has('two.flp'));
  ok('candidatesFor: 名前の直前が英数字の物は除く', has('letter.flp'));
  ok('candidatesFor: 名前の直後が空白 1 字で、その次が記号の物は残す', Array.isArray(cand3) && names(cand3).includes('dash.flp'));
  ok('projectFor: 候補の先頭を返す(既存の試験 8 と同じ規則)', called(projectFor, 'Fruity Delay', [r1, r2]) === path.join(r1, 'nonascii.flp'), String(called(projectFor, 'Fruity Delay', [r1, r2])));
  const r3a = path.join(tmpE, 'r3a', 'sub'), r3b = path.join(tmpE, 'r3b', 'sub');
  fs.mkdirSync(r3a, { recursive: true });
  fs.mkdirSync(r3b, { recursive: true });
  fs.writeFileSync(path.join(r3a, 'same.flp'), Buffer.concat([pad(40), u16('Fruity Delay')]));
  fs.writeFileSync(path.join(r3b, 'same.flp'), Buffer.concat([pad(40), u16('Fruity Delay')]));
  const same = called(candidatesFor, 'Fruity Delay', [path.join(tmpE, 'r3a'), path.join(tmpE, 'r3b')], 5);
  ok('candidatesFor: 同じ相対パスの曲は、先の根の 1 本だけ', JSON.stringify(same) === JSON.stringify([path.join(r3a, 'same.flp')]), JSON.stringify(same));
  const r4 = path.join(tmpE, 'r4');
  fs.mkdirSync(r4, { recursive: true });
  fs.writeFileSync(path.join(r4, 'ascii-ok.flp'), Buffer.concat([pad(30), Buffer.from('Fruity Delay\0', 'latin1')]));
  fs.writeFileSync(path.join(r4, 'ascii-bank.flp'), Buffer.from('Fruity Delay Bank\0', 'latin1'));
  const asc = called(candidatesFor, 'Fruity Delay', [r4], 5);
  ok('candidatesFor: ASCII の内部名も、境界が在れば候補(Bank は除く)', JSON.stringify(names(asc)) === JSON.stringify(['ascii-ok.flp']), JSON.stringify(names(asc)));
} finally {
  fs.rmSync(tmpE, { recursive: true, force: true });
}

// the loop of scene (c): the attempts stop at the first that asks (no Chrome: the attempt is a stub)
{
  const tried = [];
  const hit = (await called(m.firstAsking, ['a', 'b', 'c'], async (p) => { tried.push(p); return { instantiated: p === 'b', error: p === 'b' ? null : 'x' }; })) ?? {};
  ok('firstAsking: 要求した最初の曲で止まる(後の曲は試さない)', hit.index === 1 && tried.join(',') === 'a,b', JSON.stringify({ index: hit.index, tried }));
  tried.length = 0;
  const none = (await called(m.firstAsking, ['a', 'b'], async (p) => { tried.push(p); return { instantiated: false, error: `no ${p}` }; })) ?? {};
  ok('firstAsking: 誰も要求しなければ、全部試して -1 と最後の行を返す', none.index === -1 && tried.join(',') === 'a,b' && none.last?.error === 'no b', JSON.stringify({ index: none.index, tried }));
  const empty = (await called(m.firstAsking, [], async () => ({ instantiated: true }))) ?? {};
  ok('firstAsking: 候補が 0 本なら試さず、最後の行は null', empty.index === -1 && empty.last === null);
}

const good = { sceneKind: 'c', instantiated: true, processed: true, error: null, engineStop: null };
ok('passes: 場面 (c) で instantiated と processed が true、error と engineStop が null なら通る', called(passes, good) === true);
ok('passes: 場面 (d) で、同じ条件なら通る', called(passes, { ...good, sceneKind: 'd' }) === true);
ok('passes: engineStop が未定義なら落ちる', called(passes, { ...good, engineStop: undefined }) === false);
ok('passes: engineStop が非 null なら落ちる', called(passes, { ...good, engineStop: { exit: { reason: 'exited', code: 134 } } }) === false);
ok('passes: instantiated が false なら落ちる', called(passes, { ...good, instantiated: false }) === false);
ok('passes: processed が false なら落ちる', called(passes, { ...good, processed: false }) === false);
ok('passes: error が文字列なら落ちる', called(passes, { ...good, error: 'x' }) === false);
ok('passes: sceneKind が null なら落ちる', called(passes, { ...good, sceneKind: null }) === false);
ok('passes: null 行は落ちる', called(passes, null) === false);

const scene = run([ROOT, 'Fruity Balance', '--scene', 'x']);
ok('--scene の不明な値は終了コード 64', scene.status === 64, `status ${scene.status}`);
ok('--scene の不明な値で標準出力が空', scene.stdout === '', JSON.stringify(scene.stdout));

// (f) 場面 (d) の flp (Issue #1524): 書き戻しは同じバイト列、名前の差し替えは長さの欄と FLdt の長さを整え、状態(212)だけを落とす
const listFlp = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFlp(path.join(dir, e.name)) : /\.flp$/i.test(e.name) ? [path.join(dir, e.name)] : []));
const roundTrips = (b) => {
  try {
    return flp.encodeFlp(flp.parseFlp(b)).equals(b);
  } catch {
    return false;
  }
};
const tmpF = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run.'));
try {
  const u16 = (s) => Buffer.from(`${s}\0`, 'utf16le');
  const varint = (n) => {
    const out = [];
    let v = n;
    do {
      let b = v % 128;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    return Buffer.from(out);
  };
  const event = (id, data) => (id >= 192 ? Buffer.concat([Buffer.from([id]), varint(data.length), data]) : Buffer.concat([Buffer.from([id]), data]));
  const hdr = Buffer.concat([Buffer.from('FLhd', 'latin1'), Buffer.from([6, 0, 0, 0, 0, 0, 1, 0, 96, 0])]);
  const synth = (events, tail) => {
    const body = Buffer.concat(events);
    const dt = Buffer.alloc(8);
    dt.write('FLdt', 0, 'latin1');
    dt.writeUInt32LE(body.length, 4);
    return Buffer.concat([hdr, dt, body, tail]);
  };
  const makeNewPlugin = (kind = flp.PLUGIN_KIND_NATIVE, fill = 9) => {
    const b = Buffer.alloc(52, fill);
    b.writeUInt32LE(kind >>> 0, 8);
    return b;
  };
  const nativeDesc = makeNewPlugin(flp.PLUGIN_KIND_NATIVE, 9);
  const events = [
    event(0, Buffer.from([1])),
    event(64, Buffer.from([2, 0])),
    event(128, Buffer.from([3, 0, 0, 0])),
    event(200, Buffer.alloc(200, 7)),
    event(210, Buffer.alloc(20000, 8)),
    event(204, u16('Delay')),
    event(236, Buffer.alloc(12)),
    event(201, u16('Fruity Delay Bank')),
    event(212, nativeDesc),
    event(155, Buffer.alloc(4, 2)),
    event(213, Buffer.alloc(792, 1)),
    event(98, Buffer.from([1, 0])),
    event(213, Buffer.alloc(66, 6)),
  ];
  const tail = Buffer.from('TAIL', 'latin1');
  const bytes = synth(events, tail);
  const p0 = flp.parseFlp(bytes);
  ok('flp: 合成の曲の書き戻しは同じバイト列(1・2・4 バイトの ID、2・3 バイトの長さの欄、tail を含む)', p0.events.length === events.length && flp.encodeFlp(p0).equals(bytes));
  ok('flp: 挿入のプラグインは 1 つ(204 → 236 → 201 → native 212 の並び)', JSON.stringify(flp.insertPluginsOf(p0.events)) === JSON.stringify([7]), JSON.stringify(flp.insertPluginsOf(p0.events)));
  const longName = `Fruity Balance ${'x'.repeat(130)}`;
  const renamed = flp.renamePlugin(p0, longName);
  const out = flp.encodeFlp(renamed);
  const back = flp.parseFlp(out);
  const named = back.events.filter((e) => e.id === flp.EV_PLUGIN_NAME).map((e) => flp.nameOf(e.data));
  ok('flp: 名前を差し替えると、名前の欄は新しい名前(長さの欄が 2 バイトになる場合も)', named.length === 1 && named[0] === longName, JSON.stringify(named.map((s) => s?.length ?? null)));
  const dtAt = 8 + out.readUInt32LE(4);
  ok('flp: FLdt の長さの欄は events の長さと合い、tail は元のまま', out.readUInt32LE(dtAt + 4) === out.length - (dtAt + 8) - tail.length && out.subarray(out.length - tail.length).equals(tail));
  ok('flp: 差し替えたときは 212(EV_NEW_PLUGIN)をそのまま残し、対象スロットの 213(EV_PLUGIN_PARAMS)だけを除く(境界 98 以降の隣スロットの 213 は残る)',
    back.events.length === events.length - 1 &&
    back.events[8].id === flp.EV_NEW_PLUGIN &&
    back.events[8].data.equals(nativeDesc) &&
    back.events[9].id === 155 &&
    back.events[10].id === flp.EV_SLOT_IDX &&
    back.events[11].id === flp.EV_PLUGIN_PARAMS &&
    back.events[11].data.length === 66 &&
    back.events[11].data.every((b) => b === 6),
    JSON.stringify(back.events.map((e) => e.id)));
  ok('flp: 名前の無い events(ASCII の 7 バイト)は名前として読まない', flp.nameOf(Buffer.from('3x Osc\0', 'latin1')) === null && flp.nameOf(u16('Fruity Delay Bank')) === 'Fruity Delay Bank');

  const outDir = path.join(ROOT, 'lift', 'out-app');
  const troots = [path.join(outDir, 'host-extra', 'resources'), path.join(outDir, 'host', 'resources')];
  const tfiles = troots.flatMap((r) => (fs.existsSync(path.join(r, 'Data', 'Templates')) ? listFlp(path.join(r, 'Data', 'Templates')) : []));
  if (tfiles.length === 0) {
    console.log('ok   テンプレートの試験: build の出力(lift/out-app)が無いので省く(build の後に走らせると、テンプレートで確かめる)');
  } else {
    const same = tfiles.filter((f) => roundTrips(fs.readFileSync(f)));
    ok(`テンプレートの往復: ${tfiles.length} 本の flp が、書き戻して同じバイト列`, same.length === tfiles.length, `${same.length}/${tfiles.length}`);
    const made = sceneProjectFor('Fruity Balance', troots, tmpF);
    ok('sceneProjectFor: テンプレートから場面 (d) の曲を 1 本作る', made !== null && fs.existsSync(made.project), String(made?.project));
    if (made) {
      const tp = flp.parseFlp(fs.readFileSync(made.template));
      const mp = flp.parseFlp(fs.readFileSync(made.project));
      const at = flp.insertPluginsOf(tp.events)[0];
      const names2 = mp.events.filter((e) => e.id === flp.EV_PLUGIN_NAME).map((e) => flp.nameOf(e.data));
      ok('sceneProjectFor: 作った曲の挿入の名前は Fruity Balance', names2.includes('Fruity Balance'), JSON.stringify(names2));
      ok('sceneProjectFor: 212(EV_NEW_PLUGIN)は元のままで、対象スロットの 213(EV_PLUGIN_PARAMS)が除かれる', mp.events[at + 1].id === flp.EV_NEW_PLUGIN && mp.events[at + 1].data.equals(tp.events[at + 1].data) && mp.events.length <= tp.events.length);
      const singles = tfiles.filter((f) => flp.insertPluginsOf(flp.parseFlp(fs.readFileSync(f)).events).length === 1);
      ok('sceneProjectFor: 挿入のプラグインが 1 つのテンプレートが在れば、それを選ぶ', singles.length === 0 || singles.includes(made.template), made.template);
      ok('sceneProjectFor: 作った曲は、書き戻して同じバイト列になる(整合している)', roundTrips(fs.readFileSync(made.project)));
    }
  }
} finally {
  fs.rmSync(tmpF, { recursive: true, force: true });
}

// (h) the order of scene (c)'s candidates (Issue #1537): within a root, the project that names fewer other effect plug-ins comes first (the smaller first on a tie)
{
  const tmpH = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run.'));
  try {
    const u16 = (s) => Buffer.from(s, 'utf16le');
    const sep = Buffer.alloc(2);
    const rh = path.join(tmpH, 'rh');
    fs.mkdirSync(rh, { recursive: true });
    fs.writeFileSync(path.join(rh, 'many.flp'), Buffer.concat([Buffer.alloc(10), u16('Fruity Delay'), sep, u16('Fruity Balance'), sep, u16('Fruity Filter'), sep, u16('Effector')]));
    fs.writeFileSync(path.join(rh, 'few.flp'), Buffer.concat([Buffer.alloc(500), u16('Fruity Delay')]));
    const got = (called(candidatesFor, 'Fruity Delay', [rh], 5) ?? []).map((f) => path.basename(f));
    ok('candidatesFor: 同じ根では、他のプラグインを名指す数が少ない曲が先(大きくても)', JSON.stringify(got) === JSON.stringify(['few.flp', 'many.flp']), JSON.stringify(got));
  } finally {
    fs.rmSync(tmpH, { recursive: true, force: true });
  }
}

// (i) the default order of candidatesFor (Issue #1553): the other plug-ins it counts are the effect plug-ins (key effects.*); an instrument's name (Sytrus) does not change the order
{
  const tmpI = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run.'));
  try {
    const u16 = (s) => Buffer.from(s, 'utf16le');
    const sep = Buffer.alloc(2);
    const ri = path.join(tmpI, 'ri');
    fs.mkdirSync(ri, { recursive: true });
    fs.writeFileSync(path.join(ri, 'small-instr.flp'), Buffer.concat([Buffer.alloc(10), u16('Fruity Delay'), sep, u16('Sytrus')]));
    fs.writeFileSync(path.join(ri, 'big.flp'), Buffer.concat([Buffer.alloc(500), u16('Fruity Delay')]));
    const got = (called(candidatesFor, 'Fruity Delay', [ri], 5) ?? []).map((f) => path.basename(f));
    ok('candidatesFor: 既定の順は、インストゥルメントの名前(Sytrus)で変わらない(小さい方が先)', JSON.stringify(got) === JSON.stringify(['small-instr.flp', 'big.flp']), JSON.stringify(got));
  } finally {
    fs.rmSync(tmpI, { recursive: true, force: true });
  }
}

// (g) the engine's stop of a run (Issue #1537): the stop that the engine printed before the play (before `from`) is in engineStop too, with the last 5 fle: lines of the whole log
{
  const before = [
    '[err] fle: LoadLibraryW: the module is not in the table',
    '[err] sigengine: == stop: exit code 134',
    '[err] sigengine: runtime message: fle: indirect call to 0 is not a known function entry',
    '[err] fle: indirect call to 0 is not a known function entry',
  ];
  const during = ['[err] fle thread 23 failed: SuspendError: x', 'ok line'];
  const exit = { reason: 'exited', code: 134, message: '' };
  const from = before.length;
  const es = called(engineStopOf, [...before, ...during], exit);
  ok('engineStopOf: 再生の前に出た停止も入る(stop の行と、終了の理由・終了コード)', es?.exit?.code === 134 && es?.stop !== null && es?.stop?.stopLine?.includes('exit code 134') === true, JSON.stringify(es?.stop));
  ok('engineStopOf: 最後の fle: の行は再生の前の物を含む', Array.isArray(es?.lastEngine) && es.lastEngine.includes('fle: indirect call to 0 is not a known function entry'), JSON.stringify(es?.lastEngine));
  ok('engineStopOf: 再生の後の行(from より後)は fle: として入らない', Array.isArray(es?.lastEngine) && !es.lastEngine.some((l) => l.includes('SuspendError')) && from === 4, JSON.stringify(es?.lastEngine));
  const many = Array.from({ length: 7 }, (_, i) => `[err] fle: line ${i}`);
  const cut = called(engineStopOf, [...many, '[err] sigengine: == stop: exit code 1'], { reason: 'exited', code: 1, message: '' });
  ok('engineStopOf: fle: の行は最後の 5 本', Array.isArray(cut?.lastEngine) && cut.lastEngine.length === 5 && cut.lastEngine[0] === 'fle: line 2' && cut.lastEngine[4] === 'fle: line 6', JSON.stringify(cut?.lastEngine));
  ok('engineStopOf: 停止が無ければ null(終了の情報も停止の行も無い)', called(engineStopOf, ['[err] fle: x'], null) === null);
  const returned = called(engineStopOf, ['[err] sigengine: == stop: returned from entry'], null);
  ok('engineStopOf: 終了の情報が無ければ、正常な戻りの停止の行が在っても null', returned === null, JSON.stringify(returned));
  const noFle = called(engineStopOf, ['[err] fle: x'], { reason: 'stopped', code: 2, message: '' });
  ok('engineStopOf: 終了の情報が在れば、fle: の行が無くても記録される', noFle !== null && JSON.stringify(noFle?.lastEngine) === JSON.stringify(['fle: x']), JSON.stringify(noFle));
}

// (j) Wave 10: hardened openProjectInDialog (Ctrl+O focus-slip retry, #fx-crumbs waitListing, static CDP Runtime.callFunctionOn row scroll, aria-selected gate before #fx-ok, dialog close/settle)
{
  const tmpJ = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run-dlg.'));
  try {
    const weirdName = 'Weird "Demo".flp';
    const sampleFlp = path.join(tmpJ, weirdName);
    fs.writeFileSync(sampleFlp, 'FLhd');
    const fastOpts = {
      openRetries: 4,
      openRetryDelayMs: 5,
      cancelledRetryDelayMs: 5,
      openTimeoutMs: 160,
      openPollMs: 2,
      listingTimeoutMs: 60,
      listingPollMs: 2,
      listingSettleMs: 0,
      uploadTimeoutMs: 60,
      uploadPollMs: 2,
      confirmRetries: 3,
      closeWaitMs: 15,
      settleTimeoutMs: 25,
      pollMs: 2,
      clickDelayMs: 0,
      clickAfterMs: 0,
    };
    const makeHarness = ({
      initialOpen = false,
      initialRequests = 0,
      initialHistory = [],
      initialFileDlgOpen = initialOpen,
      crumbsAfter = 2,
      onCtrlO = () => {},
      onRowClick = () => {},
      onOkClick = () => {},
      initialStatus = '',
      initialStatusError = false,
      initialPageLog = [],
      engineState = 'engine-idle',
    } = {}) => {
      const state = {
        open: initialOpen,
        fileDlgOpen: initialFileDlgOpen,
        requests: initialRequests,
        history: initialHistory.map((h) => ({ ...h })),
        pageLog: [...initialPageLog],
        engineState,
        ctrlOCalls: 0,
        crumbsReads: 0,
        uploaded: [],
        rowPresent: false,
        ariaSelected: 'false',
        rowClicks: 0,
        okClicks: 0,
        rowPointArgs: [],
        evalExprs: [],
        released: 0,
        status: initialStatus,
        statusError: initialStatusError,
      };
      const S = async (method, params = {}) => {
        if (method === 'Page.setInterceptFileChooserDialog') return {};
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: params.selector === '#fx-input-files' ? 2 : 0 };
        if (method === 'DOM.setFileInputFiles') {
          state.uploaded.push(...(params.files ?? []));
          state.rowPresent = true;
          return {};
        }
        if (method === 'Runtime.evaluate' && params.returnByValue === false) {
          return { result: { objectId: 'doc-1' } };
        }
        if (method === 'Runtime.releaseObject') {
          state.released++;
          return {};
        }
        if (method === 'Runtime.callFunctionOn') {
          const arg = params.arguments?.[0]?.value;
          state.rowPointArgs.push(arg);
          if (!state.rowPresent) return { result: { value: null } };
          return { result: { value: { x: 111, y: 222 } } };
        }
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
          if (params.x === 111 && params.y === 222) {
            state.rowClicks++;
            onRowClick(state);
          } else if (params.x === 333 && params.y === 444) {
            state.okClicks++;
            onOkClick(state);
          }
          return {};
        }
        return {};
      };
      const evalWithMockWindow = async (expr) => {
        const win = {
          __app: {
            state: state.engineState,
            pageLog: () => state.pageLog,
            storageGate: { ok: true, status: 'granted', detail: null },
            fileDlg: {
              requests: Array.from({ length: state.requests }, (_, i) => ({ id: i + 1 })),
              history: state.history,
              open: state.fileDlgOpen,
            },
          },
        };
        const nav = { storage: { estimate: async () => ({ usage: 4096, quota: 1048576 }) } };
        return await new Function('window', 'navigator', `return (${expr})`)(win, nav);
      };
      const ev = async (expr) => {
        state.evalExprs.push(expr);
        if (expr.includes('filedlg-input')) return state.open ? 'explorer' : null;
        if (expr === FILE_DLG_WAIT_STATE_EXPR || expr === FILE_DLG_DIAG_EXPR) return await evalWithMockWindow(expr);
        if (expr.includes('window.__app?.state')) return state.engineState;
        if (expr.includes('fx-crumbs')) {
          state.crumbsReads++;
          return state.crumbsReads >= crumbsAfter;
        }
        if (expr.includes('fx-status')) {
          return {
            open: state.open,
            rows: state.rowPresent ? [{ name: weirdName, ariaSelected: state.ariaSelected }] : [],
            status: state.status,
            statusError: state.statusError,
          };
        }
        if (expr.includes("getElementById('fx-ok')")) return state.open ? { x: 333, y: 444 } : null;
        return null;
      };
      const ctrlO = async () => {
        state.ctrlOCalls++;
        onCtrlO(state);
      };
      const dismissProblems = async () => 0;
      return { state, S, ev, ctrlO, dismissProblems };
    };

    // j1: Focus-slip Ctrl+O retry + listing wait + row click retry (never presses #fx-ok until aria-selected="true") + zero dynamic eval interpolation of filename
    const h1 = makeHarness({
      initialOpen: false,
      crumbsAfter: 2,
      onCtrlO: (s) => {
        if (s.ctrlOCalls >= 2) { s.open = true; s.fileDlgOpen = true; s.requests++; }
      },
      onRowClick: (s) => {
        if (s.rowClicks >= 2) s.ariaSelected = 'true';
      },
      onOkClick: (s) => {
        if (s.ariaSelected === 'true') { s.open = false; s.fileDlgOpen = false; }
      },
    });
    const steps1 = [];
    const box1 = await openProjectInDialog(
      { S: h1.S, ev: h1.ev, projectPath: sampleFlp, ctrlO: h1.ctrlO, dismissProblems: h1.dismissProblems, steps: steps1 },
      fastOpts,
    );
    ok('openProjectInDialog: focus-slip retry + crumbs wait + aria-selected gate + close succeeds',
      box1 === 'explorer' && h1.state.ctrlOCalls === 2 && h1.state.crumbsReads >= 2 && h1.state.rowClicks === 2 && h1.state.okClicks === 1 && h1.state.released >= 2,
      JSON.stringify({ box1, ctrlO: h1.state.ctrlOCalls, crumbs: h1.state.crumbsReads, rowClicks: h1.state.rowClicks, okClicks: h1.state.okClicks, released: h1.state.released }));
    ok('openProjectInDialog: passes filename strictly via Runtime.callFunctionOn args (zero eval interpolation)',
      h1.state.rowPointArgs.every((a) => a === weirdName) && h1.state.evalExprs.every((e) => !e.includes(weirdName)),
      JSON.stringify(h1.state.rowPointArgs));
    ok('openProjectInDialog: step notes record Ctrl+O retry and Open attempt',
      steps1.some((s) => s.includes('Ctrl+O retry 1')) && steps1.some((s) => s.includes('Open attempt 2')),
      JSON.stringify(steps1));

    // j2: Never clicks #fx-ok when row never becomes aria-selected="true" and throws diagnostic error
    const h2 = makeHarness({ initialOpen: true, crumbsAfter: 1 });
    let err2 = null;
    try {
      await openProjectInDialog(
        { S: h2.S, ev: h2.ev, projectPath: sampleFlp, ctrlO: h2.ctrlO, dismissProblems: h2.dismissProblems, steps: [] },
        fastOpts,
      );
    } catch (e) {
      err2 = String(e?.message ?? e);
    }
    ok('openProjectInDialog: never presses #fx-ok when aria-selected stays false and reports diagnostics',
      err2 !== null && h2.state.okClicks === 0 && /0 Open presses/.test(err2) && /"ariaSelected":"false"/.test(err2),
      JSON.stringify({ err2, okClicks: h2.state.okClicks }));

    // j3: Fails fast on fresh statusError after #fx-ok
    const h3 = makeHarness({
      initialOpen: true,
      crumbsAfter: 1,
      onRowClick: (s) => { s.ariaSelected = 'true'; },
      onOkClick: (s) => { s.status = 'Could not read project'; s.statusError = true; },
    });
    let err3 = null;
    try {
      await openProjectInDialog(
        { S: h3.S, ev: h3.ev, projectPath: sampleFlp, ctrlO: h3.ctrlO, dismissProblems: h3.dismissProblems, steps: [] },
        fastOpts,
      );
    } catch (e) {
      err3 = String(e?.message ?? e);
    }
    ok('openProjectInDialog: fails fast on fresh #fx-status error after first Open press',
      err3 !== null && h3.state.okClicks === 1 && /"statusError":true/.test(err3) && /Could not read project/.test(err3),
      JSON.stringify({ err3, okClicks: h3.state.okClicks }));

    // j4: Allows slow valid open past settleTimeoutMs when selected with no fresh error
    const h4 = makeHarness({
      initialOpen: true,
      crumbsAfter: 1,
      onRowClick: (s) => { s.ariaSelected = 'true'; },
      onOkClick: () => {},
    });
    const steps4 = [];
    const box4 = await openProjectInDialog(
      { S: h4.S, ev: h4.ev, projectPath: sampleFlp, ctrlO: h4.ctrlO, dismissProblems: h4.dismissProblems, steps: steps4 },
      fastOpts,
    );
    ok('openProjectInDialog: tolerates slow valid open past settleTimeoutMs when selected without fresh error',
      box4 === 'explorer' && h4.state.okClicks === 3 && steps4.some((s) => s.includes('dialog still settling')),
      JSON.stringify({ box4, okClicks: h4.state.okClicks, steps4 }));

    // j5 (Wave 11): Dialog #1 settles as outcome "cancelled" (requests=1, open=false) -> updates reqBefore/histBefore and retries Ctrl+O to succeed on dialog #2; also handles "refused"
    const h5 = makeHarness({
      initialOpen: false,
      crumbsAfter: 1,
      onCtrlO: (s) => {
        s.requests++;
        if (s.ctrlOCalls === 1) {
          s.fileDlgOpen = false;
          s.history.push({ id: 1, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 });
        } else if (s.ctrlOCalls === 2) {
          s.fileDlgOpen = false;
          s.history.push({ id: 2, kind: 'open', outcome: 'refused', files: 0, bytes: 0 });
        } else {
          s.open = true;
          s.fileDlgOpen = true;
        }
      },
      onRowClick: (s) => { s.ariaSelected = 'true'; },
      onOkClick: (s) => { if (s.ariaSelected === 'true') { s.open = false; s.fileDlgOpen = false; } },
    });
    const steps5 = [];
    const box5 = await openProjectInDialog(
      { S: h5.S, ev: h5.ev, projectPath: sampleFlp, ctrlO: h5.ctrlO, dismissProblems: h5.dismissProblems, steps: steps5 },
      fastOpts,
    );
    ok('openProjectInDialog (Wave 11): recovers from outcome "cancelled" and "refused" dialogs by advancing baseline and retrying Ctrl+O',
      box5 === 'explorer' && h5.state.ctrlOCalls === 3 &&
      steps5.some((s) => s === 'dialog #1 settled as cancelled, Ctrl+O retry 1') &&
      steps5.some((s) => s === 'dialog #2 settled as refused, Ctrl+O retry 2'),
      JSON.stringify({ box5, ctrlO: h5.state.ctrlOCalls, steps5 }));

    // j6 (Wave 11): Live open dialog (open=true, requests=1) or in-flight request #2 after prior cancel (historyLen unchanged) must NOT trigger redundant Ctrl+O
    const h6a = makeHarness({
      initialOpen: false,
      onCtrlO: (s) => {
        s.requests++;
        s.fileDlgOpen = true; // dialog is live open (DOM just not yet mounted)
      },
    });
    let err6a = null;
    try {
      await openProjectInDialog(
        { S: h6a.S, ev: h6a.ev, projectPath: sampleFlp, ctrlO: h6a.ctrlO, dismissProblems: h6a.dismissProblems, steps: [] },
        { ...fastOpts, openTimeoutMs: 45 },
      );
    } catch (e) {
      err6a = String(e?.message ?? e);
    }
    ok('openProjectInDialog (Wave 11): does not redundantly re-send Ctrl+O while fileDlg.open is true',
      err6a !== null && h6a.state.ctrlOCalls === 1,
      JSON.stringify({ ctrlO: h6a.state.ctrlOCalls, err6a }));

    const h6b = makeHarness({
      initialOpen: false,
      onCtrlO: (s) => {
        s.requests++;
        if (s.ctrlOCalls === 1) {
          s.fileDlgOpen = false;
          s.history.push({ id: 1, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 });
        } else {
          // Request #2 started (requests=2), but has NOT settled into history yet (historyLen still 1)
          s.fileDlgOpen = false;
        }
      },
    });
    let err6b = null;
    try {
      await openProjectInDialog(
        { S: h6b.S, ev: h6b.ev, projectPath: sampleFlp, ctrlO: h6b.ctrlO, dismissProblems: h6b.dismissProblems, steps: [] },
        { ...fastOpts, openTimeoutMs: 45 },
      );
    } catch (e) {
      err6b = String(e?.message ?? e);
    }
    ok('openProjectInDialog (Wave 11): does not re-trigger on stale dialog #1 history while request #2 is still pending',
      err6b !== null && h6b.state.ctrlOCalls === 2,
      JSON.stringify({ ctrlO: h6b.state.ctrlOCalls, err6b }));

    // j6c (Wave 11): Recovers even when FileDialogView history is capped at 50 entries via shift() (length stays 50, monotonic lastId advances 50 -> 51)
    const cap50 = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kind: 'open', outcome: 'answered', files: 1, bytes: 10 }));
    const h6c = makeHarness({
      initialOpen: false,
      initialRequests: 50,
      initialHistory: cap50,
      crumbsAfter: 1,
      onCtrlO: (s) => {
        s.requests++;
        if (s.ctrlOCalls === 1) {
          s.fileDlgOpen = false;
          s.history.shift();
          s.history.push({ id: 51, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 });
        } else {
          s.open = true;
          s.fileDlgOpen = true;
        }
      },
      onRowClick: (s) => { s.ariaSelected = 'true'; },
      onOkClick: (s) => { if (s.ariaSelected === 'true') { s.open = false; s.fileDlgOpen = false; } },
    });
    const steps6c = [];
    const box6c = await openProjectInDialog(
      { S: h6c.S, ev: h6c.ev, projectPath: sampleFlp, ctrlO: h6c.ctrlO, dismissProblems: h6c.dismissProblems, steps: steps6c },
      fastOpts,
    );
    ok('openProjectInDialog (Wave 11): recovers from cancelled dialog using monotonic lastId even at 50-entry history cap',
      box6c === 'explorer' && h6c.state.ctrlOCalls === 2 && h6c.state.history.length === 50 &&
      steps6c.some((s) => s === 'dialog #51 settled as cancelled, Ctrl+O retry 1'),
      JSON.stringify({ box6c, ctrlO: h6c.state.ctrlOCalls, steps6c }));

    // j7 (Wave 11): FILE_DLG_DIAG_EXPR trims lines to 120 chars, places lines before history (capped to last 5), and prioritizes cancel/storage/error reasons ahead of verbose offers: lines
    const verboseOffers = `the engine's Open dialog offers: ${'FL Studio project (*.flp); '.repeat(12)}`;
    const cancelReason = 'file dialog cancelled: storage unavailable (SecurityError: origin storage blocked in test) ' + 'z'.repeat(80);
    const fiftyHistory = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 }));
    const h7 = makeHarness({
      initialOpen: false,
      initialRequests: 50,
      initialHistory: fiftyHistory,
      initialPageLog: [
        verboseOffers,
        `${verboseOffers} #2`,
        `${verboseOffers} #3`,
        `${verboseOffers} #4`,
        `${verboseOffers} #5`,
        cancelReason,
        `${verboseOffers} #6`,
        `${verboseOffers} #7`,
        `${verboseOffers} #8`,
      ],
      onCtrlO: (s) => {
        s.requests++;
        s.fileDlgOpen = true;
      },
    });
    let err7 = null;
    try {
      await openProjectInDialog(
        { S: h7.S, ev: h7.ev, projectPath: sampleFlp, ctrlO: h7.ctrlO, dismissProblems: h7.dismissProblems, steps: [] },
        { ...fastOpts, openTimeoutMs: 30 },
      );
    } catch (e) {
      err7 = String(e?.message ?? e);
    }
    const diagJsonStart = err7 ? err7.indexOf('{') : -1;
    const diag7 = diagJsonStart >= 0 ? JSON.parse(err7.slice(diagJsonStart)) : null;
    const diagKeys7 = diag7 ? Object.keys(diag7) : [];
    ok('FILE_DLG_DIAG_EXPR (Wave 11+12): prioritizes cancel/storage/error reason ahead of offers: lines, includes storageGate/storageEstimate, trims lines <= 120 chars, caps history to last 5 after lines',
      diag7 !== null &&
      diag7.storageGate?.status === 'granted' &&
      diag7.storageEstimate?.usage === 4096 &&
      diag7.storageEstimate?.quota === 1048576 &&
      diagKeys7.indexOf('lines') < diagKeys7.indexOf('history') &&
      Array.isArray(diag7.history) &&
      diag7.history.length === 5 &&
      diag7.history[4].id === 50 &&
      Array.isArray(diag7.lines) &&
      diag7.lines.length <= 8 &&
      diag7.lines.every((l) => l.length <= 120) &&
      diag7.lines[0].startsWith('file dialog cancelled: storage unavailable') &&
      err7.length > 500,
      JSON.stringify({ errLen: err7?.length, keys: diagKeys7, storageGate: diag7?.storageGate, storageEstimate: diag7?.storageEstimate, histLen: diag7?.history?.length, firstLine: diag7?.lines?.[0] }));
  } finally {
    fs.rmSync(tmpJ, { recursive: true, force: true });
  }
}

// (k) Wave 11+12: Channel Rack Generator & Mixer Insert native 212 preservation + 213 stripping in tools/plugin-run/flp.mjs & sceneProjectFor({ kind: 'generator' })
{
  const tmpK = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run-gen.'));
  try {
    const u16 = (s) => Buffer.from(`${s}\0`, 'utf16le');
    const varint = (n) => {
      const b = [];
      let v = n;
      do {
        let x = v % 128;
        v = Math.floor(v / 128);
        if (v > 0) x |= 0x80;
        b.push(x);
      } while (v > 0);
      return Buffer.from(b);
    };
    const ev = (id, data) => (id >= 192 ? Buffer.concat([Buffer.from([id]), varint(data.length), data]) : Buffer.concat([Buffer.from([id]), data]));
    const makeDesc = (kind = flp.PLUGIN_KIND_NATIVE, fill = 5) => {
      const b = Buffer.alloc(52, fill);
      b.writeUInt32LE(kind >>> 0, 8);
      return b;
    };
    const synthFlp = (evs) => {
      const hdr = Buffer.alloc(14);
      hdr.write('FLhd', 0, 'latin1');
      hdr.writeUInt32LE(6, 4);
      const body = Buffer.concat(evs);
      const dt = Buffer.alloc(8);
      dt.write('FLdt', 0, 'latin1');
      dt.writeUInt32LE(body.length, 4);
      return Buffer.concat([hdr, dt, body]);
    };

    ok('flp (Wave 12): exports EV_CHAN_TYPE=21, EV_NEW_CHAN=64, EV_SLOT_IDX=98, CHAN_TYPE_GENERATOR=2, EV_NEW_PLUGIN=212, EV_PLUGIN_PARAMS=213, PLUGIN_KIND_NATIVE=2 with zero legacy EV_PLUGIN_STATE alias (L-103/L-108)',
      flp.EV_CHAN_TYPE === 21 && flp.EV_NEW_CHAN === 64 && flp.EV_SLOT_IDX === 98 &&
      flp.CHAN_TYPE_GENERATOR === 2 && flp.EV_NEW_PLUGIN === 212 && flp.EV_PLUGIN_PARAMS === 213 &&
      flp.PLUGIN_KIND_NATIVE === 2 && !('EV_PLUGIN_STATE' in flp));

    const nativeGen1 = makeDesc(flp.PLUGIN_KIND_NATIVE, 5);
    const nativeGen2 = makeDesc(flp.PLUGIN_KIND_NATIVE, 7);
    const nativeIns = makeDesc(flp.PLUGIN_KIND_NATIVE, 9);
    const vstWrapperDesc = makeDesc(0, 4);
    const samplerDesc = makeDesc(0xffffffff, 3);
    ok('flp (Wave 12): isNativePluginDescriptor accepts u32[2]=2 and rejects VST(0), Sampler(0xffffffff), and short buffers',
      flp.isNativePluginDescriptor({ id: flp.EV_NEW_PLUGIN, data: nativeGen1 }) === true &&
      flp.isNativePluginDescriptor({ id: flp.EV_NEW_PLUGIN, data: vstWrapperDesc }) === false &&
      flp.isNativePluginDescriptor({ id: flp.EV_NEW_PLUGIN, data: samplerDesc }) === false &&
      flp.isNativePluginDescriptor({ id: flp.EV_NEW_PLUGIN, data: Buffer.alloc(8) }) === false);

    const mixedBytes = synthFlp([
      // Channel 0: Sampler (chanType = 0) — ignored
      ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([0])),
      ev(flp.EV_PLUGIN_NAME, u16('SamplerStub')),
      ev(flp.EV_NEW_PLUGIN, samplerDesc),
      // Channel 1: Non-native VST Wrapper generator (u32[2] = 0) — must be skipped!
      ev(flp.EV_NEW_CHAN, Buffer.from([1, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
      ev(flp.EV_PLUGIN_NAME, u16('Fruity Wrapper')),
      ev(flp.EV_NEW_PLUGIN, vstWrapperDesc),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(44, 8)),
      // Channel 2: Native Generator (chanType = 2, u32[2] = 2) -> index 11
      ev(flp.EV_NEW_CHAN, Buffer.from([2, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
      ev(flp.EV_PLUGIN_NAME, u16('Sytrus')),
      ev(flp.EV_NEW_PLUGIN, nativeGen1),
      ev(203, u16('808 Astronomic')),
      ev(155, Buffer.alloc(4, 1)),
      ev(128, Buffer.alloc(4, 2)),
      ev(41, Buffer.from([1])),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(120, 1)),
      // Channel 3: Native Generator (chanType = 2, u32[2] = 2) -> index 20
      ev(flp.EV_NEW_CHAN, Buffer.from([3, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
      ev(flp.EV_PLUGIN_NAME, u16('FLEX')),
      ev(flp.EV_NEW_PLUGIN, nativeGen2),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(80, 7)),
      // Mixer Insert 1: Non-native VST Wrapper effect (u32[2] = 0) — must be skipped!
      ev(flp.EV_INSERT_NAME, u16('Insert 1')),
      ev(flp.EV_SLOT, Buffer.alloc(12)),
      ev(flp.EV_PLUGIN_NAME, u16('Fruity Wrapper')),
      ev(flp.EV_NEW_PLUGIN, vstWrapperDesc),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(30, 4)),
      // Mixer Insert 2: Native Effect (u32[2] = 2) -> index 30
      ev(flp.EV_INSERT_NAME, u16('Master')),
      ev(flp.EV_SLOT, Buffer.alloc(12)),
      ev(flp.EV_PLUGIN_NAME, u16('Fruity Limiter')),
      ev(flp.EV_NEW_PLUGIN, nativeIns),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(90, 9)),
    ]);
    const parsedMixed = flp.parseFlp(mixedBytes);
    const genIdx = flp.generatorPluginsOf(parsedMixed.events);
    const insIdx = flp.insertPluginsOf(parsedMixed.events);
    ok('flp (Wave 12): generatorPluginsOf & insertPluginsOf select only native u32[2]=2 plugins and skip Sampler/Wrapper slots',
      JSON.stringify(genIdx) === JSON.stringify([11, 20]) && JSON.stringify(insIdx) === JSON.stringify([30]),
      JSON.stringify({ genIdx, insIdx }));

    const renamedGen = flp.renameGeneratorPlugin(parsedMixed, 'FL Studio Mobile Rack');
    const backGen = flp.parseFlp(flp.encodeFlp(renamedGen));
    ok('flp (Wave 12): renameGeneratorPlugin keeps 212 intact (u32[2]=2), strips only target 213 past [203,155,128,41], preserves neighbor 213s, and round-trips',
      backGen.events.length === parsedMixed.events.length - 1 &&
      flp.nameOf(backGen.events[11].data) === 'FL Studio Mobile Rack' &&
      backGen.events[12].id === flp.EV_NEW_PLUGIN &&
      backGen.events[12].data.equals(nativeGen1) &&
      backGen.events[16].id === 41 &&
      backGen.events[17].id === flp.EV_NEW_CHAN &&
      flp.nameOf(backGen.events[19].data) === 'FLEX' &&
      backGen.events[20].data.equals(nativeGen2) &&
      backGen.events[21].id === flp.EV_PLUGIN_PARAMS &&
      backGen.events[21].data.length === 80 &&
      backGen.events[21].data.every((b) => b === 7) &&
      flp.nameOf(backGen.events[29].data) === 'Fruity Limiter' &&
      backGen.events[31].id === flp.EV_PLUGIN_PARAMS &&
      backGen.events[31].data.length === 90 &&
      flp.encodeFlp(backGen).equals(flp.encodeFlp(renamedGen)),
      JSON.stringify({ lenBefore: parsedMixed.events.length, lenAfter: backGen.events.length, at17: backGen.events[17]?.id }));

    // Boundary safety: when renamed plugin has NO 213 before each boundary in {64, 98, 201, 204, 235, 236}, neighbor's 213 MUST be untouched!
    for (const boundaryId of [64, 98, 201, 204, 235, 236]) {
      const boundaryData = boundaryId < 64 ? Buffer.from([1]) : boundaryId < 128 ? Buffer.from([1, 0]) : boundaryId < 192 ? Buffer.alloc(4) : u16('Next');
      const noParamsBytes = synthFlp([
        ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('3x Osc')),
        ev(flp.EV_NEW_PLUGIN, nativeGen1),
        ev(boundaryId, boundaryData),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(33, 6)),
      ]);
      const pNoParams = flp.parseFlp(noParamsBytes);
      const rNoParams = flp.renameGeneratorPlugin(pNoParams, 'FL Studio Mobile Rack');
      const neighbor213 = rNoParams.events.find((e) => e.id === flp.EV_PLUGIN_PARAMS);
      ok(`flp (Wave 12): missing-213 plugin stops at boundary ${boundaryId} without stripping neighbor 213`,
        rNoParams.events.length === pNoParams.events.length &&
        rNoParams.events[3].data.equals(nativeGen1) &&
        neighbor213 !== undefined && neighbor213.data.length === 33 && neighbor213.data.every((b) => b === 6),
        JSON.stringify(rNoParams.events.map((e) => e.id)));
    }

    // sceneProjectFor({ kind: 'generator' }): Data/Templates hit prefers fewest generators then smallest size
    const root1 = path.join(tmpK, 'root1');
    const tplDir = path.join(root1, 'Data', 'Templates');
    const demoDir = path.join(root1, 'Data', 'Demo projects');
    fs.mkdirSync(tplDir, { recursive: true });
    fs.mkdirSync(demoDir, { recursive: true });
    const effectOnlyBytes = synthFlp([
      ev(flp.EV_INSERT_NAME, u16('Master')),
      ev(flp.EV_SLOT, Buffer.alloc(12)),
      ev(flp.EV_PLUGIN_NAME, u16('Fruity Limiter')),
      ev(flp.EV_NEW_PLUGIN, nativeIns),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(32, 4)),
    ]);
    const oneGenSmall = synthFlp([
      ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
      ev(flp.EV_PLUGIN_NAME, u16('3x Osc')),
      ev(flp.EV_NEW_PLUGIN, nativeGen1),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(20, 2)),
    ]);
    const oneGenLarge = synthFlp([
      ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
      ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
      ev(flp.EV_PLUGIN_NAME, u16('3x Osc')),
      ev(flp.EV_NEW_PLUGIN, nativeGen1),
      ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(200, 2)),
    ]);
    fs.writeFileSync(path.join(tplDir, '01-effect-only.flp'), effectOnlyBytes);
    fs.writeFileSync(path.join(tplDir, '02-two-gen.flp'), mixedBytes);
    fs.writeFileSync(path.join(tplDir, '03-one-gen-large.flp'), oneGenLarge);
    fs.writeFileSync(path.join(tplDir, '04-one-gen-small.flp'), oneGenSmall);
    const out1 = path.join(tmpK, 'out1');
    fs.mkdirSync(out1);
    const madeTpl = sceneProjectFor('FL Studio Mobile Rack', [root1], out1, { kind: 'generator' });
    const madeTplParsed = madeTpl ? flp.parseFlp(fs.readFileSync(madeTpl.project)) : null;
    const madeTplGenAt = madeTplParsed ? flp.generatorPluginsOf(madeTplParsed.events)[0] : -1;
    const madeTplNotes = madeTplParsed ? flp.patternNotesOf(madeTplParsed.events) : [];
    ok('sceneProjectFor (Wave 12): kind=generator picks Data/Templates project with fewest native generators & smallest size, preserving 212, stripping 213, and injecting isolated Pattern Mode notes for the replaced channel',
      madeTpl !== null && path.basename(madeTpl.template) === '04-one-gen-small.flp' &&
      madeTplGenAt >= 0 &&
      flp.nameOf(madeTplParsed.events[madeTplGenAt].data) === 'FL Studio Mobile Rack' &&
      madeTplParsed.events[madeTplGenAt + 1].id === flp.EV_NEW_PLUGIN &&
      madeTplParsed.events[madeTplGenAt + 1].data.equals(nativeGen1) &&
      !madeTplParsed.events.some((e) => e.id === flp.EV_PLUGIN_PARAMS) &&
      madeTpl.notes?.channelId === 0 && madeTpl.notes?.pattern === 1 && madeTpl.notes?.noteCount === 4 &&
      madeTplNotes.length === 4 && madeTplNotes.every((n) => n.pattern === 1 && n.channel === 0 && n.key === 60 && n.velocity > 0),
      JSON.stringify({ madeTpl, madeTplGenAt, madeTplNotes }));

    // Data/Demo projects fallback when Data/Templates has zero generator templates
    const root2 = path.join(tmpK, 'root2');
    fs.mkdirSync(path.join(root2, 'Data', 'Templates'), { recursive: true });
    fs.mkdirSync(path.join(root2, 'Data', 'Demo projects'), { recursive: true });
    fs.writeFileSync(path.join(root2, 'Data', 'Templates', 'effect-only.flp'), effectOnlyBytes);
    fs.writeFileSync(path.join(root2, 'Data', 'Demo projects', 'demo-two-gen.flp'), mixedBytes);
    fs.writeFileSync(path.join(root2, 'Data', 'Demo projects', 'demo-one-gen.flp'), oneGenSmall);
    const out2 = path.join(tmpK, 'out2');
    fs.mkdirSync(out2);
    const madeDemo = sceneProjectFor('FL Studio Mobile Rack', [root2], out2, { kind: 'generator' });
    const madeDemoParsed = madeDemo ? flp.parseFlp(fs.readFileSync(madeDemo.project)) : null;
    const madeDemoGenAt = madeDemoParsed ? flp.generatorPluginsOf(madeDemoParsed.events)[0] : -1;
    const madeDemoNotes = madeDemoParsed ? flp.patternNotesOf(madeDemoParsed.events) : [];
    ok('sceneProjectFor (Wave 12): kind=generator falls back to Data/Demo projects when Data/Templates has no native generator and injects Pattern Mode notes',
      madeDemo !== null && path.basename(madeDemo.template) === 'demo-one-gen.flp' &&
      madeDemoGenAt >= 0 &&
      flp.nameOf(madeDemoParsed.events[madeDemoGenAt].data) === 'FL Studio Mobile Rack' &&
      madeDemoParsed.events[madeDemoGenAt + 1].data.equals(nativeGen1) &&
      !madeDemoParsed.events.some((e) => e.id === flp.EV_PLUGIN_PARAMS) &&
      madeDemo.notes?.channelId === 0 && madeDemo.notes?.pattern === 1 && madeDemo.notes?.noteCount === 4 &&
      madeDemoNotes.length === 4 && madeDemoNotes.every((n) => n.pattern === 1 && n.channel === 0),
      JSON.stringify({ madeDemo, madeDemoGenAt, madeDemoNotes }));

    // Returns null when no project anywhere has a native generator
    const root3 = path.join(tmpK, 'root3');
    fs.mkdirSync(path.join(root3, 'Data', 'Templates'), { recursive: true });
    fs.writeFileSync(path.join(root3, 'Data', 'Templates', 'effect-only.flp'), effectOnlyBytes);
    ok('sceneProjectFor (Wave 12): kind=generator returns null when no template or demo has a native generator',
      sceneProjectFor('FL Studio Mobile Rack', [root3], out2, { kind: 'generator' }) === null);
  } finally {
    fs.rmSync(tmpK, { recursive: true, force: true });
  }
}

// (l) Wave 12: plugin-run & welcome-flow drop redundant OTR Target.createBrowserContext while keeping throwaway --user-data-dir profile & Target.closeTarget cleanup
{
  const runSrc = fs.readFileSync(path.join(ROOT, 'tools/plugin-run/run.mjs'), 'utf8');
  const flowSrc = fs.readFileSync(path.join(ROOT, 'tools/smoke/welcome-flow.mjs'), 'utf8');
  const cdpSrc = fs.readFileSync(path.join(ROOT, 'tools/boot-check/cdp.mjs'), 'utf8');
  ok('Wave 12: tools/plugin-run/run.mjs uses throwaway --user-data-dir default context (zero OTR createBrowserContext) with persistent-storage and Target.closeTarget',
    !/Target\.createBrowserContext|Target\.disposeBrowserContext/.test(runSrc) &&
    /launchChrome\(\{ profile:/.test(runSrc) &&
    /Browser\.setPermission/.test(runSrc) &&
    /persistent-storage/.test(runSrc) &&
    /Target\.closeTarget/.test(runSrc));
  ok('Wave 12: tools/smoke/welcome-flow.mjs uses throwaway --user-data-dir default context (zero OTR createBrowserContext) with persistent-storage and Target.closeTarget',
    !/Target\.createBrowserContext|Target\.disposeBrowserContext/.test(flowSrc) &&
    /launchChrome\(\{ profile,/.test(flowSrc) &&
    /Browser\.setPermission/.test(flowSrc) &&
    /persistent-storage/.test(flowSrc) &&
    /Target\.closeTarget/.test(flowSrc) &&
    /--user-data-dir=\$\{profile\}/.test(cdpSrc));

  // (m) Wave 14: plugin-run & welcome-flow enforce strict pass predicates on exit code and dump play-crash diagnostics
  ok('Wave 14: tools/plugin-run/run.mjs main() enforces !passes(r) instead of r.error !== null',
    /if \(!passes\(r\)\) ok = false;/.test(runSrc) &&
    !/if \(r\.error !== null\) ok = false;/.test(runSrc));
  ok('Wave 14: tools/plugin-run/run.mjs fail-capture covers !out.processed || out.engineStop !== null',
    /if \(out\.error !== null \|\| !out\.processed \|\| out\.engineStop !== null\)/.test(runSrc));

  const wf = await import(pathToFileURL(path.join(ROOT, 'tools/smoke/welcome-flow.mjs')).href);
  const goodFlow = { flow: 'A', error: null, trapped: false, state: 'engine-idle', standIn: false, opened: true, welcomeClosed: true, startStalls: 0 };
  ok('Wave 14: welcome-flow flowPasses accepts valid flow row', wf.flowPasses(goodFlow) === true);
  ok('Wave 14: welcome-flow flowPasses rejects error, trapped, non-idle state, standIn, unopened, welcome open, startStalls !== 0, and null',
    wf.flowPasses({ ...goodFlow, error: 'boom' }) === false &&
    wf.flowPasses({ ...goodFlow, trapped: true }) === false &&
    wf.flowPasses({ ...goodFlow, state: 'exited' }) === false &&
    wf.flowPasses({ ...goodFlow, standIn: true }) === false &&
    wf.flowPasses({ ...goodFlow, standIn: null }) === false &&
    wf.flowPasses({ ...goodFlow, opened: false }) === false &&
    wf.flowPasses({ ...goodFlow, welcomeClosed: false }) === false &&
    wf.flowPasses({ ...goodFlow, startStalls: 1 }) === false &&
    wf.flowPasses({ ...goodFlow, startStalls: undefined }) === false &&
    wf.flowPasses(null) === false);
  const stdoutPos = flowSrc.indexOf("for (const r of results) process.stdout.write(JSON.stringify(r) + '\\n');");
  const exitPos = flowSrc.indexOf('if (results.length !== 4 || !results.every(flowPasses)) process.exitCode = 1;');
  ok('Wave 14: welcome-flow main() writes all JSONL lines before setting process.exitCode = 1 on !flowPasses',
    stdoutPos > 0 && exitPos > stdoutPos);

  // (n) Wave 18 + Wave 19: formatEngineStopStderr reads real EngineStop object { lastEngine, stopLine, abortKind, memoryBytes } (zero string compat shim), prioritizes stop/returnAddress/stopLastEngine ahead of lastEngine, drops decision-0126 pixel telemetry, and selectFailEngineLogLines filters routine probes + act1-net + filedlg
  ok('Wave 18/19: formatEngineStopStderr returns empty string for null/non-object',
    formatEngineStopStderr('Autogun', null) === '' && formatEngineStopStderr('Autogun', undefined) === '');

  const stopFmt = formatEngineStopStderr('Fruity Parametric EQ 2', {
    exit: { reason: 'stopped', code: 134 },
    stop: {
      lastEngine: 'fle: RtlUnwindEx missing --seh-handler',
      stopLine: '== stop: aborted (code 134)',
      abortKind: 'wasm-trap',
      memoryBytes: 67108864,
    },
    returnAddress: '0xc8df6f2',
    message: 'aborted at 0xc8df6f2 in Fruity Parametric EQ 2',
    evidence: 'unhandled import FooBar',
    lastEngine: ['fle: init ok', 'fle: RtlUnwindEx missing --seh-handler'],
    report: [
      'sigengine: == stop: returned from entry',
      'sigengine: == stop: aborted (code 134)',
      'sigengine: runtime message: first non-background pixel on a drawing surface (decision 0126): lid 7',
      'sigengine: runtime message: aborted at 0xc8df6f2',
      'sigengine: abort kind: wasm-trap',
      'sigengine: guest registers at the stop',
      '  rax=0x1 rbx=0x2',
      'sigengine: guest stack at rsp=0x7ff000: 0xc8df6f2 0x11223344',
    ],
  });
  const stopLines = stopFmt.trim().split('\n');
  const headLine = stopLines[0] ?? '';
  ok('Wave 18/19: formatEngineStopStderr reads EngineStop object cleanly (zero [object Object]) and places plugin, exit, stop, returnAddress, stopLastEngine ahead of message/evidence/lastEngine',
    !headLine.includes('[object Object]') &&
    headLine.startsWith('engine stop: plugin "Fruity Parametric EQ 2", exit {"reason":"stopped","code":134}') &&
    headLine.includes('stop "== stop: aborted (code 134) (wasm-trap)"') &&
    headLine.includes('returnAddress "0xc8df6f2"') &&
    headLine.includes('stopLastEngine "fle: RtlUnwindEx missing --seh-handler"') &&
    headLine.includes('message "aborted at 0xc8df6f2 in Fruity Parametric EQ 2"') &&
    headLine.includes('evidence "unhandled import FooBar"') &&
    headLine.indexOf('returnAddress') < headLine.indexOf('stopLastEngine') &&
    headLine.indexOf('stopLastEngine') < headLine.indexOf('lastEngine'),
    headLine);
  ok('Wave 18/19: formatEngineStopStderr emits bounded stop-report headers and skips register noise, returned-from-entry, and pixel-evidence runtime messages',
    stopLines.includes('sigengine: == stop: aborted (code 134)') &&
    stopLines.includes('sigengine: runtime message: aborted at 0xc8df6f2') &&
    stopLines.includes('sigengine: abort kind: wasm-trap') &&
    stopLines.includes('sigengine: guest stack at rsp=0x7ff000: 0xc8df6f2 0x11223344') &&
    !stopLines.some((l) => l.includes('returned from entry')) &&
    !stopLines.some((l) => l.includes('first non-background pixel')) &&
    !stopLines.some((l) => l.includes('rax=0x1')),
    JSON.stringify(stopLines));

  // End-to-end with REAL engineStopOf(lines, exit) output (matching live #1688 Autogun + #1683 decision-0126 pixel telemetry)
  const realEngineStop = engineStopOf(
    [
      'first non-background pixel on a drawing surface (decision 0126): lid 42 top=TFruityLoopsMainForm 1920x1080 rgba=(52,58,64,255)',
      '[err] fle: ExitProcess(0)',
      'sigengine: == stop: ExitProcess(0)',
      'sigengine: runtime message: first non-background pixel on a drawing surface (decision 0126): lid 42 top=TFruityLoopsMainForm 1920x1080',
      'sigengine: abort kind: exit-process',
      'sigengine: guest stack at rsp (return address of the call): 0x13251be2 0x00000000',
    ],
    { reason: 'stopped', code: 0, message: '' },
  );
  const realFmt = formatEngineStopStderr('Autogun', realEngineStop);
  const realLines = realFmt.trim().split('\n');
  const realHead = realLines[0] ?? '';
  ok('Wave 19: formatEngineStopStderr on real engineStopOf() output has zero [object Object], fits <300 chars, drops pixel telemetry, and preserves stop/returnAddress/stopLastEngine/stack',
    !realFmt.includes('[object Object]') &&
    !realFmt.includes('first non-background pixel') &&
    realHead.length < 300 &&
    realHead.includes('plugin "Autogun"') &&
    realHead.includes('stop "== stop: ExitProcess(0) (exit-process)"') &&
    realHead.includes('returnAddress "0x13251be2"') &&
    realHead.includes('stopLastEngine "fle: ExitProcess(0)"') &&
    realLines.includes('sigengine: == stop: ExitProcess(0)') &&
    realLines.includes('sigengine: guest stack at rsp (return address of the call): 0x13251be2 0x00000000'),
    realFmt);

  const dupEvFmt = formatEngineStopStderr('Autogun', {
    exit: { reason: 'stopped', code: 0 },
    stop: { lastEngine: 'fle: ExitProcess(0)', stopLine: '== stop: ExitProcess(0)', abortKind: null, memoryBytes: null },
    returnAddress: '0x1121e3d2',
    message: 'same detail',
    evidence: 'same detail',
    lastEngine: [],
    report: [],
  });
  ok('Wave 18/19: formatEngineStopStderr omits duplicate evidence when equal to message',
    dupEvFmt.includes('message "same detail"') && !dupEvFmt.includes('evidence '),
    dupEvFmt);

  const filteredLog = selectFailEngineLogLines([
    '[err] memory-usage: 512MB',
    '[err] missing-path: C:\\FL\\foo.ini',
    '[err] missing-proc: kernel32!Foo',
    '[err] enum-dir: C:\\FL\\empty',
    '[err] webview2: unavailable',
    '[err] env: USERNAME',
    '[err] filedlg: THE SELECTION WAS GIVEN BY THE HARNESS (SS_FILEDLG_PICK_FILE), standing for the user\'s input; it is not the engine\'s output: C:\\demo.flp',
    '[err] filedlg: THE SELECTION WAS MADE BY THE PERSON AT THE PAGE (1 item); the file stays in this tab\'s memory, it is not uploaded',
    '[err] filedlg: THE SAVE TARGET WAS MADE BY THE PERSON AT THE PAGE (1 item); the file stays in this tab\'s memory, it is not uploaded',
    '[err] filedlg: the volume did not take the chosen file (3: 1 invalid path, 2 directory, 3 open, 4 over 256 MiB, 5 a directory component is a file): cancelled',
    '[err] fle: act1-net\t#70\tInternetConnectW\thost=streamer.image-line.com\tport=443\t-> handle 0x7ffab10000c4',
    '[err] fle: act1-net\t#71\tHttpOpenRequestW\turl=https://streamer.image-line.com/stream/download?<287>\tverb=GET\t-> handle 0x7ffab10000c8',
    '[err] fle: act1-net\t#72\tHttpEndRequestW\turl=https://streamer.image-line.com/stream/download?<287>\tverb=GET\t-> HTTP 200 (1024 bytes)',
    '[err] fle: act1-net\t#73\tInternetOpenUrlW\turl=https://streamer.image-line.com/feed\theaders=NULL\tflags=0',
    '[err]   window table: 9 entries, 9 live; top-level windows in z-order, top first:',
    '[err]     handle 0x7f990020 lid 8 class "TLightweightLayeredControl" title ""',
    '[err] first non-background pixel on a drawing surface (decision 0126): lid 8',
    '[err] first drawing call discarded because its window is not visible (decision 0126, S-draw-hidden): BitBlt into the surface of top-level window lid 14; function entries since the program began: 0',
    '[err] input: WM_DISPLAYCHANGE 1836x1056 dpi 96 to 27 top-level windows',
    '[err] fle: display-change: thread 0 holds 0 libc mutex(es); guest stack at rsp: 86a11e',
    '[err] fle: webview2 area: 280598 pixels given the desk colour when the surface of lid 14 was made (Issue #1483)',
    '[err] fle: webview2 area: 280598 pixels given the desk colour after a write to lid 14 (Issue #1483)',
    '[err] fle: display-change: thread 0 holds 1 libc mutex(es); guest stack at rsp: 86a11e',
    '[err] fle: pthread_mutex_lock: thread 0 holds 1 libc mutex(es); guest stack at rsp: 99a11e',
    '[err] fle: warn: RegCreateKeyExW: empty component in "Software\\Image-Line\\Shared\\" (caller 0x5af704)',
    '[err] fle: act1-net\t#74\tInternetOpenUrlW\turl=https://streamer.image-line.com/feed\tverb=GET\t-> HTTP 404 (0 bytes)',
    '[err] fle: act1-net\t#75\tInternetOpenUrlW\turl=https://streamer.image-line.com/feed\tverb=GET\t-> error 12007',
    '[err] fle: act1-net\t#76\tHttpEndRequestW\turl=https://streamer.image-line.com/stream/download?<287>\tverb=GET\t-> HTTP 500 (64 bytes)',
    '[err] fle: act1-net\t#77\tHttpEndRequestW\turl=https://streamer.image-line.com/stream/download?<287>\tverb=GET\t-> error 12007',
    '[err] fle: act1-net\t#78\tHttpEndRequestW\turl=https://streamer.image-line.com/stream/download?<287>\tverb=GET\t-> start failed (12029)',
    '[err] fle: ExitProcess(0) at 0x1121e3d2',
    'sigengine: == stop: ExitProcess(0)',
  ], 40);
  ok('Wave 18/19/20: selectFailEngineLogLines drops benign boot/window/display-change(0)/webview2-area/filedlg/act1-net telemetry while preserving holds>=1, pthread_mutex_lock, fle: warn, filedlg cancelled, act1-net failures, and real crash lines',
    filteredLog.length === 11 &&
    filteredLog[0].includes('filedlg: the volume did not take the chosen file') &&
    filteredLog[1].includes('holds 1 libc mutex(es)') &&
    filteredLog[2].includes('fle: pthread_mutex_lock:') &&
    filteredLog[3].includes('fle: warn: RegCreateKeyExW') &&
    filteredLog[4].includes('InternetOpenUrlW\turl=https://streamer.image-line.com/feed\tverb=GET\t-> HTTP 404') &&
    filteredLog[5].includes('InternetOpenUrlW\turl=https://streamer.image-line.com/feed\tverb=GET\t-> error 12007') &&
    filteredLog[6].includes('-> HTTP 500') &&
    filteredLog[7].includes('-> error 12007') &&
    filteredLog[8].includes('-> start failed (12029)') &&
    filteredLog[9] === '[err] fle: ExitProcess(0) at 0x1121e3d2' &&
    filteredLog[10] === 'sigengine: == stop: ExitProcess(0)',
    JSON.stringify(filteredLog));

  const probeOnlyLog = selectFailEngineLogLines([
    '[err] memory-usage: 128MB',
    '[err] missing-path: C:\\FL\\a.ini',
    '[err] missing-proc: user32!Bar',
  ], 2);
  ok('Wave 18/19: selectFailEngineLogLines falls back to non-memory lines when every line is a routine probe',
    probeOnlyLog.length === 2 &&
    probeOnlyLog[0] === '[err] missing-path: C:\\FL\\a.ini' &&
    probeOnlyLog[1] === '[err] missing-proc: user32!Bar',
    JSON.stringify(probeOnlyLog));

  // (o) Wave 20: selectTargetAttempt + emitFailCapture defer non-stop candidate fail dumps/PNGs until final target fails
  {
    const written = [];
    const stderrChunks = [];
    const fakeEmit = (cap) => emitFailCapture(cap, {
      stderr: (s) => stderrChunks.push(s),
      writeFile: (p, buf) => written.push({ p, len: buf.length }),
    });

    // Case 1: Candidate #1 misses (instantiated=false, engineStop=null) and defers fail capture; Candidate #2 passes -> ZERO fail log / ZERO PNG emitted
    const resPass = await selectTargetAttempt({
      pluginName: 'Fruity Balance',
      candidates: ['cand1.flp', 'cand2.flp'],
      scene: 'auto',
      emitCapture: fakeEmit,
      attemptCandidate: async (p, { deferNonStopFail, onDeferredFail }) => {
        if (p === 'cand1.flp') {
          if (deferNonStopFail) {
            onDeferredFail({
              png: Buffer.from('PNG1'),
              shotPath: '.tmp-plugin-run-fail-fruity-balance.png',
              logLines: ['[err] fle: act1-net\t#85\t-> HTTP 401 (186 bytes)'],
              runLine: 'run: Fruity Balance scene (c) scene error, instantiated false, processed false\n',
            });
          }
          return { plugin: 'Fruity Balance', instantiated: false, processed: false, error: 'did not ask', engineStop: null };
        }
        return { plugin: 'Fruity Balance', instantiated: true, processed: true, error: null, engineStop: null };
      },
      attemptFallback: async () => { throw new Error('must not run scene (d) when scene (c) candidate #2 asked'); },
    });
    ok('Wave 20: selectTargetAttempt discards candidate #1 deferred fail log and PNG when candidate #2 passes',
      passes(resPass) && resPass.sceneFile === 'cand2.flp' && written.length === 0 && stderrChunks.length === 0,
      JSON.stringify({ resPass, written, stderrChunks }));

    // Case 2: scene='c' and ALL candidates miss -> flushes ONLY the last candidate's deferred fail log and PNG
    const resFailC = await selectTargetAttempt({
      pluginName: 'Fruity Balance',
      candidates: ['cand1.flp', 'cand2.flp'],
      scene: 'c',
      emitCapture: fakeEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        onDeferredFail({
          png: Buffer.from(`PNG-${p}`),
          shotPath: `.tmp-plugin-run-fail-${p}.png`,
          logLines: [`[err] tail from ${p}`],
          runLine: `run: Fruity Balance (${p}) scene error\n`,
        });
        return { plugin: 'Fruity Balance', instantiated: false, processed: false, error: `missed ${p}`, engineStop: null };
      },
      attemptFallback: async () => { throw new Error('must not run scene (d) when scene=c'); },
    });
    ok('Wave 20: selectTargetAttempt flushes final candidate deferred fail log and PNG when all scene (c) candidates fail',
      !passes(resFailC) &&
      written.length === 1 && written[0].p === '.tmp-plugin-run-fail-cand2.flp.png' &&
      stderrChunks.some((s) => s.includes('[err] tail from cand2.flp')) &&
      stderrChunks.some((s) => s.includes('run: Fruity Balance (cand2.flp) scene error')) &&
      !stderrChunks.some((s) => s.includes('cand1.flp')),
      JSON.stringify({ written, stderrChunks }));

    // Case 3: scene='auto' where all scene (c) candidates miss, and scene (d) passes -> discards scene (c) deferred capture
    written.length = 0;
    stderrChunks.length = 0;
    const resAutoDPass = await selectTargetAttempt({
      pluginName: 'Autogun',
      candidates: ['cand1.flp'],
      scene: 'auto',
      emitCapture: fakeEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        onDeferredFail({ png: Buffer.from('PNG1'), shotPath: '.tmp-plugin-run-fail-autogun.png', logLines: ['[err] c-miss'], runLine: 'run: c-miss\n' });
        return { plugin: 'Autogun', instantiated: false, processed: false, error: 'missed', engineStop: null };
      },
      attemptFallback: async (tried) => ({
        ran: true,
        row: { plugin: 'Autogun', instantiated: true, processed: true, error: null, engineStop: null, sceneKind: 'd', sceneFile: null, candidatesTried: tried },
      }),
    });
    ok('Wave 20: selectTargetAttempt discards scene (c) deferred fail capture when scene (d) passes',
      passes(resAutoDPass) && written.length === 0 && stderrChunks.length === 0,
      JSON.stringify({ resAutoDPass, written, stderrChunks }));

    // Case 4: scene='auto' where all scene (c) candidates miss and scene (d) cannot run (ran=false) -> flushes scene (c) deferred capture
    written.length = 0;
    stderrChunks.length = 0;
    const resAutoDNoTemplate = await selectTargetAttempt({
      pluginName: 'Autogun',
      candidates: ['cand1.flp'],
      scene: 'auto',
      emitCapture: fakeEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        onDeferredFail({ png: Buffer.from('PNG1'), shotPath: '.tmp-plugin-run-fail-autogun.png', logLines: ['[err] c-miss'], runLine: 'run: c-miss\n' });
        return { plugin: 'Autogun', instantiated: false, processed: false, error: 'missed', engineStop: null };
      },
      attemptFallback: async (tried) => ({
        ran: false,
        row: { plugin: 'Autogun', instantiated: false, processed: false, error: 'no template', engineStop: null, sceneKind: null, sceneFile: null, candidatesTried: tried },
      }),
    });
    ok('Wave 20: selectTargetAttempt flushes scene (c) deferred capture when scene (d) cannot run (ran=false)',
      !passes(resAutoDNoTemplate) && written.length === 1 && stderrChunks.some((s) => s.includes('[err] c-miss')),
      JSON.stringify({ written, stderrChunks }));

    // Case 5: Candidate #1 defers, Candidate #2 hits immediate engineStop (does NOT call onDeferredFail) -> must NOT flush stale Candidate #1 capture
    written.length = 0;
    stderrChunks.length = 0;
    await selectTargetAttempt({
      pluginName: 'Autogun',
      candidates: ['cand1.flp', 'cand2.flp'],
      scene: 'c',
      emitCapture: fakeEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        if (p === 'cand1.flp') {
          onDeferredFail({ png: Buffer.from('STALE1'), shotPath: '.tmp-plugin-run-fail-stale.png', logLines: ['[err] stale-1'], runLine: 'run: stale-1\n' });
          return { plugin: 'Autogun', instantiated: false, processed: false, error: 'missed', engineStop: null };
        }
        return { plugin: 'Autogun', instantiated: false, processed: false, error: 'stopped', engineStop: { exit: { reason: 'stopped', code: 134 } } };
      },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('Wave 20: selectTargetAttempt clears pendingFail before each candidate so an immediate crash on candidate #2 is never overwritten by candidate #1',
      written.length === 0 && stderrChunks.length === 0,
      JSON.stringify({ written, stderrChunks }));
  }

  // (p) GHS-08 / PIN-05: Generators require non-silent audio output (nonSilentQuanta > 0) by default; --allow-silent is restricted to non-audio utilities; --require-audio enforces audio for effects too
  {
    ok('GHS-08: pluginKindOf classifies generators.* as generator and effects.* as effect (string and target object)',
      pluginKindOf('generators.sytrus.sytrus_x64.dll') === 'generator' &&
      pluginKindOf('effects.fruity-balance.fruity_balance_x64.dll') === 'effect' &&
      pluginKindOf({ key: 'generators.sytrus.sytrus_x64.dll' }) === 'generator' &&
      pluginKindOf({ key: 'effects.fruity-balance.fruity_balance_x64.dll' }) === 'effect');

    ok('GHS-08: isSilentUtilityPlugin allows only non-audio utility generators and rejects real instruments, audio hosts (Fruity Wrapper/Patcher/ReWired), and effects',
      isSilentUtilityPlugin('MIDI Out') === true &&
      isSilentUtilityPlugin('Dashboard') === true &&
      isSilentUtilityPlugin('Fruity Dance') === true &&
      isSilentUtilityPlugin('Fruity Envelope Controller') === true &&
      isSilentUtilityPlugin('Fruity Wrapper') === false &&
      isSilentUtilityPlugin('Patcher') === false &&
      isSilentUtilityPlugin('ReWired') === false &&
      isSilentUtilityPlugin('Control Surface') === false &&
      isSilentUtilityPlugin('Sytrus') === false &&
      isSilentUtilityPlugin('3x Osc') === false);

    ok('GHS-08: isSilenceOnlyFailure matches ONLY silence-only instantiated rows and rejects engineStop, scene error, or non-silence playFailures',
      isSilenceOnlyFailure({ instantiated: true, error: null, engineStop: null, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'] }) === true &&
      isSilenceOnlyFailure({ instantiated: true, error: null, engineStop: { exit: { reason: 'stopped', code: 134 } }, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'] }) === false &&
      isSilenceOnlyFailure({ instantiated: true, error: 'scene err', engineStop: null, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'] }) === false &&
      isSilenceOnlyFailure({ instantiated: true, error: null, engineStop: null, playFailures: ['fle thread 1 failed: SuspendError', 'nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'] }) === false &&
      isSilenceOnlyFailure({ instantiated: true, error: null, engineStop: null, playFailures: [] }) === false &&
      isSilenceOnlyFailure({ instantiated: false, error: null, engineStop: null, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'] }) === false);

    const genBase = { plugin: 'Sytrus', pluginKind: 'generator', sceneKind: 'c', instantiated: true, processed: true, error: null, engineStop: null };
    const utilGenBase = { plugin: 'MIDI Out', pluginKind: 'generator', sceneKind: 'c', instantiated: true, processed: true, error: null, engineStop: null };
    const fxBase = { plugin: 'Fruity Balance', pluginKind: 'effect', sceneKind: 'c', instantiated: true, processed: true, error: null, engineStop: null };

    ok('GHS-08: requiresAudioFor enforces audio on real generators even with allowSilent, permits allowSilent for non-audio utilities, and enforces requireAudio for effects',
      requiresAudioFor(genBase) === true &&
      requiresAudioFor(genBase, { allowSilent: true }) === true &&
      requiresAudioFor(utilGenBase, { allowSilent: true }) === false &&
      requiresAudioFor(fxBase) === false &&
      requiresAudioFor(fxBase, { requireAudio: true }) === true);

    ok('GHS-08: silent generator (nonSilentQuanta === 0) fails passes(r) even if allowSilent is attempted on a real instrument',
      passes({ ...genBase, nonSilentQuanta: 0 }) === false &&
      passes({ ...genBase, nonSilentQuanta: 0 }, { allowSilent: true }) === false);
    ok('GHS-08: generator with null/undefined/NaN/negative nonSilentQuanta fails passes(r)',
      passes({ ...genBase, nonSilentQuanta: null }) === false &&
      passes({ ...genBase }) === false &&
      passes({ ...genBase, nonSilentQuanta: Number.NaN }) === false &&
      passes({ ...genBase, nonSilentQuanta: -1 }) === false);
    ok('GHS-08: sounding generator (nonSilentQuanta > 0) passes passes(r) in scenes c and d',
      passes({ ...genBase, nonSilentQuanta: 1 }) === true &&
      passes({ ...genBase, sceneKind: 'd', nonSilentQuanta: 240 }) === true);
    ok('GHS-08: silent non-audio utility generator passes only with explicit { allowSilent: true } or audioRequired: false',
      passes({ ...utilGenBase, nonSilentQuanta: 0 }) === false &&
      passes({ ...utilGenBase, nonSilentQuanta: 0 }, { allowSilent: true }) === true &&
      passes({ ...utilGenBase, audioRequired: false, nonSilentQuanta: 0 }) === true);
    ok('GHS-08: silent effect passes by default, fails with { requireAudio: true } or audioRequired: true, and sounding effect passes',
      passes({ ...fxBase, nonSilentQuanta: 0 }) === true &&
      passes({ ...fxBase, nonSilentQuanta: 0 }, { requireAudio: true }) === false &&
      passes({ ...fxBase, audioRequired: true, nonSilentQuanta: 0 }) === false &&
      passes({ ...fxBase, nonSilentQuanta: 12 }, { requireAudio: true }) === true &&
      passes({ ...fxBase, audioRequired: true, nonSilentQuanta: 12 }) === true);

    // Multi-candidate audible retry when audioRequired=true: silent-only candidate #1 tries candidate #2 and selects sounding #2; if all are silent, falls back to #1 and flushes #1's capture;
    // non-silence failures (engineStop, SuspendError, scene error) on candidate #1 MUST NOT be masked by a sounding candidate #2!
    const retryWritten = [];
    const retryStderr = [];
    const fakeRetryEmit = (cap) => emitFailCapture(cap, {
      stderr: (s) => retryStderr.push(s),
      writeFile: (p, buf) => retryWritten.push({ p, len: buf.length }),
    });
    const audiblePick = await selectTargetAttempt({
      pluginName: 'Sytrus',
      pluginKind: 'generator',
      audioRequired: true,
      candidates: ['silent1.flp', 'audible2.flp'],
      scene: 'c',
      emitCapture: fakeRetryEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        if (p === 'silent1.flp') {
          onDeferredFail({ png: Buffer.from('S1'), shotPath: '.tmp-plugin-run-fail-s1.png', logLines: ['[err] silent-1'], runLine: 'run: silent-1\n' });
          return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: false, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'], error: null, engineStop: null, nonSilentQuanta: 0 };
        }
        return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: true, playFailures: [], error: null, engineStop: null, nonSilentQuanta: 128 };
      },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('GHS-08: selectTargetAttempt retries past a silence-only asking candidate when audioRequired=true and passes on later audible candidate with zero fail capture',
      passes(audiblePick) && audiblePick.sceneFile === 'audible2.flp' && audiblePick.candidatesTried === 2 && retryWritten.length === 0 && retryStderr.length === 0,
      JSON.stringify({ audiblePick, retryWritten, retryStderr }));

    const crashTried = [];
    const crashNotMasked = await selectTargetAttempt({
      pluginName: 'Sytrus',
      pluginKind: 'generator',
      audioRequired: true,
      candidates: ['crash1.flp', 'audible2.flp'],
      scene: 'c',
      emitCapture: fakeRetryEmit,
      attemptCandidate: async (p) => {
        crashTried.push(p);
        if (p === 'crash1.flp') {
          return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: false, playFailures: ['state exited after the play', 'nonSilentQuanta did not rise in 8 s (nonSilentQuanta=null)'], error: null, engineStop: { exit: { reason: 'stopped', code: 134 } }, nonSilentQuanta: null };
        }
        return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: true, playFailures: [], error: null, engineStop: null, nonSilentQuanta: 200 };
      },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('GHS-08: selectTargetAttempt does NOT mask candidate #1 engineStop by retrying candidate #2',
      !passes(crashNotMasked) && crashNotMasked.sceneFile === 'crash1.flp' && crashNotMasked.engineStop !== null && crashTried.join(',') === 'crash1.flp',
      JSON.stringify({ crashNotMasked, crashTried }));

    const playErrTried = [];
    const playErrNotMasked = await selectTargetAttempt({
      pluginName: 'Sytrus',
      pluginKind: 'generator',
      audioRequired: true,
      candidates: ['playfail1.flp', 'audible2.flp'],
      scene: 'c',
      emitCapture: fakeRetryEmit,
      attemptCandidate: async (p) => {
        playErrTried.push(p);
        if (p === 'playfail1.flp') {
          return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: false, playFailures: ['fle thread 2 failed: SuspendError', 'nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'], error: null, engineStop: null, nonSilentQuanta: 0 };
        }
        return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: true, playFailures: [], error: null, engineStop: null, nonSilentQuanta: 200 };
      },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('GHS-08: selectTargetAttempt does NOT mask candidate #1 non-silence playFailure (SuspendError) by retrying candidate #2',
      !passes(playErrNotMasked) && playErrNotMasked.sceneFile === 'playfail1.flp' && playErrTried.join(',') === 'playfail1.flp',
      JSON.stringify({ playErrNotMasked, playErrTried }));

    const allSilentPick = await selectTargetAttempt({
      pluginName: 'Sytrus',
      pluginKind: 'generator',
      audioRequired: true,
      candidates: ['miss0.flp', 'silent1.flp', 'silent2.flp'],
      scene: 'c',
      emitCapture: fakeRetryEmit,
      attemptCandidate: async (p, { onDeferredFail }) => {
        onDeferredFail({ png: Buffer.from(p), shotPath: `.tmp-plugin-run-fail-${p}.png`, logLines: [`[err] ${p}`], runLine: `run: ${p}\n` });
        if (p === 'miss0.flp') return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: false, processed: false, playFailures: [], error: 'miss', engineStop: null, nonSilentQuanta: null };
        return { plugin: 'Sytrus', pluginKind: 'generator', audioRequired: true, instantiated: true, processed: false, playFailures: ['nonSilentQuanta did not rise in 8 s (nonSilentQuanta=0)'], error: null, engineStop: null, nonSilentQuanta: 0 };
      },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('GHS-08: selectTargetAttempt falls back to first instantiated silence-only candidate and flushes its exact capture when all asking candidates are silent',
      !passes(allSilentPick) && allSilentPick.sceneFile === 'silent1.flp' && allSilentPick.candidatesTried === 3 &&
      retryWritten.length === 1 && retryWritten[0].p === '.tmp-plugin-run-fail-silent1.flp.png',
      JSON.stringify({ allSilentPick, retryWritten }));

    // Uniform JSONL row shape: zero-candidate scene (c) still includes audioRequired
    const noCandRow = await selectTargetAttempt({
      pluginName: 'Sytrus',
      pluginKind: 'generator',
      audioRequired: true,
      candidates: [],
      scene: 'c',
      attemptCandidate: async () => { throw new Error('unused'); },
      attemptFallback: async () => { throw new Error('unused'); },
    });
    ok('GHS-08: zero-candidate blankRow includes pluginKind and audioRequired for uniform JSONL schema',
      noCandRow.pluginKind === 'generator' && noCandRow.audioRequired === true,
      JSON.stringify(noCandRow));

    const silentFail = playFailuresOf({ lines: [], state: 'engine-idle', quanta: 400, nonSilentQuanta: 0, requireAudio: true });
    const nullAudioFail = playFailuresOf({ lines: [], state: 'engine-idle', quanta: 400, nonSilentQuanta: null, requireAudio: true });
    const soundOk = playFailuresOf({ lines: [], state: 'engine-idle', quanta: 400, nonSilentQuanta: 32, requireAudio: true });
    const fxSilentOk = playFailuresOf({ lines: [], state: 'engine-idle', quanta: 400, nonSilentQuanta: 0, requireAudio: false });
    ok('GHS-08: playFailuresOf rejects silent/null audio when requireAudio=true and accepts sounding audio or requireAudio=false',
      silentFail.length === 1 && /nonSilentQuanta did not rise/.test(silentFail[0]) &&
      nullAudioFail.length === 1 && /nonSilentQuanta=null/.test(nullAudioFail[0]) &&
      soundOk.length === 0 &&
      fxSilentOk.length === 0,
      JSON.stringify({ silentFail, nullAudioFail, soundOk, fxSilentOk }));

    const pReq = parseCliArgs([ROOT, 'Sytrus', '--scene', 'd', '--require-audio']);
    const pAllow = parseCliArgs([ROOT, 'MIDI Out', '--allow-silent']);
    const pConflict = parseCliArgs([ROOT, 'Sytrus', '--require-audio', '--allow-silent']);
    const pUnknown = parseCliArgs([ROOT, 'Sytrus', '--bogus-flag']);
    ok('GHS-08: parseCliArgs handles --require-audio, --allow-silent, conflicts, and unknown flags',
      pReq.error === null && pReq.scene === 'd' && pReq.requireAudio === true && pReq.allowSilent === false &&
      pAllow.error === null && pAllow.allowSilent === true && pAllow.requireAudio === false &&
      pConflict.error !== null && /cannot be used together/.test(pConflict.error) &&
      pUnknown.error !== null && /unknown option/.test(pUnknown.error),
      JSON.stringify({ pReq, pAllow, pConflict, pUnknown }));

    const conflictRun = run([ROOT, 'Sytrus', '--require-audio', '--allow-silent']);
    ok('GHS-08: conflicting --require-audio and --allow-silent exit 64 with empty stdout',
      conflictRun.status === 64 && conflictRun.stdout === '', JSON.stringify({ status: conflictRun.status, stdout: conflictRun.stdout }));
    const unknownRun = run([ROOT, 'Sytrus', '--bogus-flag']);
    ok('GHS-08: unknown --flag exits 64 with empty stdout',
      unknownRun.status === 64 && unknownRun.stdout === '', JSON.stringify({ status: unknownRun.status, stdout: unknownRun.stdout }));
    const disallowSilentInstrument = run([ROOT, 'Sytrus', '--allow-silent']);
    ok('GHS-08: --allow-silent on a real instrument (Sytrus) fails closed with exit 64 and empty stdout',
      disallowSilentInstrument.status === 64 && disallowSilentInstrument.stdout === '' && /restricted to non-audio utility plugins/.test(disallowSilentInstrument.stderr),
      JSON.stringify({ status: disallowSilentInstrument.status, stderr: disallowSilentInstrument.stderr }));
  }

  // (q) External VST3 Effects (OTT, kHs Filter) & Generators (Vital): row parsing, bundle seedPack Fruity Wrapper .fst loading (exact plugins.rs + pack-seed.mjs producer layout), .flp slot/channel replacement, fail-closed base-layout & malformed .fst checks, and native Fruity invariance
  {
    const tmpQ = fs.mkdtempSync(path.join(ROOT, '.tmp-spec-plugin-run-vst3.'));
    try {
      const u16 = (s) => Buffer.from(`${s}\0`, 'utf16le');
      const varint = (n) => {
        const b = [];
        let v = n;
        do {
          let x = v % 128;
          v = Math.floor(v / 128);
          if (v > 0) x |= 0x80;
          b.push(x);
        } while (v > 0);
        return Buffer.from(b);
      };
      const ev = (id, data) => (id >= 192 ? Buffer.concat([Buffer.from([id]), varint(data.length), data]) : Buffer.concat([Buffer.from([id]), data]));
      const synthFlp = (evs) => {
        const hdr = Buffer.alloc(14);
        hdr.write('FLhd', 0, 'latin1');
        hdr.writeUInt32LE(6, 4);
        hdr.writeUInt16LE(0x0030, 8);
        hdr.writeUInt16LE(1, 10);
        hdr.writeUInt16LE(96, 12);
        const body = Buffer.concat(evs);
        const dt = Buffer.alloc(8);
        dt.write('FLdt', 0, 'latin1');
        dt.writeUInt32LE(body.length, 4);
        return Buffer.concat([hdr, dt, body]);
      };
      const makeDesc = ({ insert = 0, slot = 0, kind = flp.PLUGIN_KIND_NATIVE, flags = 0x140, x = 0, y = 0 } = {}) => {
        const b = Buffer.alloc(52);
        b.writeUInt32LE(insert >>> 0, 0);
        b.writeUInt32LE(slot >>> 0, 4);
        b.writeUInt32LE(kind >>> 0, 8);
        b.writeUInt32LE(flags >>> 0, 16);
        b.writeUInt32LE(x >>> 0, 36);
        b.writeUInt32LE(y >>> 0, 40);
        return b;
      };
      const makeWrapperFst = ({ pluginName = flp.FRUITY_WRAPPER_NAME, kind = flp.PLUGIN_KIND_WRAPPER, flags = 0x140, params = Buffer.from('VST3-WRAPPER-STATE'), includeNewPlugin = true, includeParams = true } = {}) => {
        const evs = [
          ev(199, Buffer.from('21.0.0\0', 'latin1')),
          ev(28, Buffer.from([3])),
          ev(flp.EV_PLUGIN_NAME, u16(pluginName)),
        ];
        if (includeNewPlugin) evs.push(ev(flp.EV_NEW_PLUGIN, makeDesc({ kind, flags })));
        if (includeParams) evs.push(ev(flp.EV_PLUGIN_PARAMS, params));
        return synthFlp(evs);
      };
      const buildSeedPack = (entries) => {
        const files = [];
        const blobs = [];
        let offset = 0;
        for (const [packPath, buf] of entries) {
          files.push({ path: packPath, size: buf.length, offset, sha256: 'a'.repeat(64) });
          blobs.push(buf);
          offset += buf.length;
        }
        const header = Buffer.from(JSON.stringify({ version: 1, root: 'seed', count: files.length, data_bytes: offset, files }), 'utf8');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32LE(header.length, 0);
        return Buffer.concat([Buffer.from('SSSEEDP1', 'ascii'), lenBuf, header, ...blobs]);
      };
      const writeBundleWithSeedPack = (bundleRoot, entries, seedName = 'seed.test1234.sspack') => {
        const bundleDir = path.join(bundleRoot, 'raw', 'ss-Oz');
        const brDir = path.join(bundleRoot, 'br', 'ss-Oz');
        fs.mkdirSync(bundleDir, { recursive: true });
        fs.mkdirSync(brDir, { recursive: true });
        fs.writeFileSync(path.join(brDir, seedName), zlib.brotliCompressSync(buildSeedPack(entries)));
        fs.writeFileSync(
          path.join(bundleDir, 'manifest.json'),
          JSON.stringify({ seedPack: { url: `/assets/ss-Oz/${seedName}`, compression: 'br' } }),
        );
        return { bundleDir, brDir };
      };
      const assertThrows = (fn, re) => {
        try {
          fn();
          return false;
        } catch (e) {
          return re.test(String(e?.message ?? e));
        }
      };

      // q1: externalVst3Stem, isExternalVst3Guest & effectRows() derive .vst3 stem + isExternal=true for OTT, kHs Filter, Vital while rejecting path traversal, nested paths, and leaving built-in Fruity plugins unchanged
      ok('external VST3: isExternalVst3Guest and externalVst3Stem match VST3\\<Name>.vst3 and reject path traversal, slashes, malformed, nested, and built-in paths',
        isExternalVst3Guest('VST3\\OTT.vst3') === true &&
        externalVst3Stem('VST3\\OTT.vst3') === 'OTT' &&
        isExternalVst3Guest('VST3\\kHs Filter.vst3') === true &&
        externalVst3Stem('VST3\\kHs Filter.vst3') === 'kHs Filter' &&
        isExternalVst3Guest('VST3\\Vital.vst3') === true &&
        externalVst3Stem('VST3\\Vital.vst3') === 'Vital' &&
        isExternalVst3Guest('VST3\\.vst3') === false &&
        externalVst3Stem('VST3\\.vst3') === null &&
        isExternalVst3Guest('VST3\\..vst3') === false &&
        isExternalVst3Guest('VST3\\a/../../x.vst3') === false &&
        isExternalVst3Guest('VST3\\a..b.vst3') === false &&
        isExternalVst3Guest('VST3\\sub\\OTT.vst3') === false &&
        isExternalVst3Guest('VST3\\OTT.dll') === false &&
        isExternalVst3Guest('Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll') === false &&
        externalVst3Stem('Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll') === null);

      const synthPluginsDir = path.join(tmpQ, 'plugins');
      const writePluginTsv = (folder, bodyLines) => {
        const d = path.join(synthPluginsDir, folder);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'plugin.tsv'), ['key\tguest\trole\tsha256\tsize\thook\targs\tomit', ...bodyLines].join('\n') + '\n');
      };
      const sha = 'a'.repeat(64);
      writePluginTsv('ott', [`effects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t${sha}\t3244032\tnone\t--pdata\t-`]);
      writePluginTsv('khs-filter', [
        `effects.khs-filter.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t${sha}\t247296\tnone\t--pdata\t-`,
        `effects.khs-filter.heartcore.dll\tProgramData\\Kilohearts\\HeartCore.core_64\t補助\t${sha}\t76642304\tnone\t--pdata\t-`,
      ]);
      writePluginTsv('vital', [`generators.vital.vital.dll\tVST3\\Vital.vst3\t本体\t${sha}\t15571240\tnone\t--pdata\t-`]);
      writePluginTsv('fruity-balance', [`effects.fruity-balance.fruity_balance_x64.dll\tPlugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll\t本体\t${sha}\t1000\texisting\t--pdata\t-`]);
      writePluginTsv('sytrus', [`generators.sytrus.sytrus_x64.dll\tPlugins\\Fruity\\Generators\\Sytrus\\Sytrus_x64.dll\t本体\t${sha}\t2000\tnone\t--pdata\t-`]);

      const qRows = effectRows(synthPluginsDir);
      const qByFolder = Object.fromEntries(qRows.map((r) => [r.folder, r]));
      ok('external VST3: effectRows derives display name from .vst3 stem (OTT, kHs Filter, Vital, never "VST3"), flags isExternal=true, skips 補助 rows, and preserves built-in rows with isExternal=false',
        qRows.length === 5 &&
        qByFolder.ott?.name === 'OTT' && qByFolder.ott?.isExternal === true && qByFolder.ott?.stem === 'effects.ott.ott' && pluginKindOf(qByFolder.ott) === 'effect' &&
        qByFolder['khs-filter']?.name === 'kHs Filter' && qByFolder['khs-filter']?.isExternal === true && qByFolder['khs-filter']?.stem === 'effects.khs-filter.khs_filter' &&
        qByFolder.vital?.name === 'Vital' && qByFolder.vital?.isExternal === true && qByFolder.vital?.stem === 'generators.vital.vital' && pluginKindOf(qByFolder.vital) === 'generator' &&
        qByFolder['fruity-balance']?.name === 'Fruity Balance' && qByFolder['fruity-balance']?.isExternal === false &&
        qByFolder.sytrus?.name === 'Sytrus' && qByFolder.sytrus?.isExternal === false,
        JSON.stringify(qRows));

      const qResolved = resolveNames(['ott', 'kHs Filter', 'Vital'], qRows);
      ok('external VST3: resolveNames resolves OTT, kHs Filter, and Vital by folder name with display names intact',
        qResolved.length === 3 && qResolved.map((r) => r.name).join(',') === 'OTT,kHs Filter,Vital',
        JSON.stringify(qResolved));

      const liveGuestByRow = new Map();
      const livePluginsDir = path.join(ROOT, 'lift', 'plugins');
      for (const folder of fs.readdirSync(livePluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
        const tsv = path.join(livePluginsDir, folder, 'plugin.tsv');
        if (!fs.existsSync(tsv)) continue;
        const tsvLines = fs.readFileSync(tsv, 'utf8').split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
        if (tsvLines.length === 0) continue;
        const tsvHead = tsvLines[0].split('\t');
        for (const l of tsvLines.slice(1)) {
          const rec = Object.fromEntries(l.split('\t').map((c, i) => [tsvHead[i], c]));
          if (rec.role === '本体' && /^(effects|generators)\./.test(rec.key ?? '')) {
            liveGuestByRow.set(`${folder}\0${rec.key}`, String(rec.guest ?? ''));
          }
        }
      }
      const liveBuiltinRows = rows.filter((r) => !isExternalVst3Guest(liveGuestByRow.get(`${r.folder}\0${r.key}`)));
      const liveExternalRows = rows.filter((r) => isExternalVst3Guest(liveGuestByRow.get(`${r.folder}\0${r.key}`)));
      const independentVst3Re = /^VST3\\([^\\/.][^\\]*)\.vst3$/i;
      ok('external VST3: real repo built-in rows have isExternal=false, live external VST3 rows match independent 2-segment path oracle (including OTT), and absent external names fail closed in resolveNames',
        rows.every((r) => liveGuestByRow.has(`${r.folder}\0${r.key}`)) &&
        liveBuiltinRows.some((r) => r.folder === 'fruity-balance') &&
        liveBuiltinRows.some((r) => r.folder === 'sytrus') &&
        liveBuiltinRows.every((r) => r.isExternal === false) &&
        liveExternalRows.some((r) => r.folder === 'ott' && r.name === 'OTT') &&
        liveExternalRows.every((r) => {
          const guest = liveGuestByRow.get(`${r.folder}\0${r.key}`);
          const m = independentVst3Re.exec(guest);
          return r.isExternal === true && m !== null && m[1] === r.name && !r.name.includes('..');
        }) &&
        assertThrows(
          () => resolveNames(['__nonexistent_external_vst3__'], rows),
          /no effect plug-in named "__nonexistent_external_vst3__"/,
        ),
        JSON.stringify({ total: rows.length, builtin: liveBuiltinRows.length, external: liveExternalRows }));

      // q2: parseWrapperPreset validates EV_PLUGIN_NAME === "Fruity Wrapper", EV_NEW_PLUGIN (212), and non-empty EV_PLUGIN_PARAMS (213)
      const ottState = Buffer.from('OTT_VST3_STATE_BLOB_V1');
      const ottFst = makeWrapperFst({ kind: flp.PLUGIN_KIND_WRAPPER, flags: 0x140, params: ottState });
      const parsedOttFst = flp.parseWrapperPreset(ottFst);
      ok('external VST3: parseWrapperPreset extracts Fruity Wrapper name, 52-byte EV_NEW_PLUGIN (PLUGIN_KIND_WRAPPER=0), and EV_PLUGIN_PARAMS',
        flp.PLUGIN_KIND_WRAPPER === 0 &&
        parsedOttFst.pluginName === flp.FRUITY_WRAPPER_NAME &&
        parsedOttFst.newPlugin.length === 52 &&
        parsedOttFst.newPlugin.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        parsedOttFst.newPlugin.readUInt32LE(16) === 0x140 &&
        parsedOttFst.pluginParams.equals(ottState));

      ok('external VST3: parseWrapperPreset fails closed on non-Wrapper EV_PLUGIN_NAME, missing EV_NEW_PLUGIN, or missing/empty EV_PLUGIN_PARAMS',
        assertThrows(() => flp.parseWrapperPreset(makeWrapperFst({ pluginName: 'VST3' })), /expected "Fruity Wrapper"/) &&
        assertThrows(() => flp.parseWrapperPreset(makeWrapperFst({ includeNewPlugin: false })), /EV_NEW_PLUGIN/) &&
        assertThrows(() => flp.parseWrapperPreset(makeWrapperFst({ includeParams: false })), /EV_PLUGIN_PARAMS/) &&
        assertThrows(() => flp.parseWrapperPreset(makeWrapperFst({ params: Buffer.alloc(0) })), /EV_PLUGIN_PARAMS/));

      // q3: replacePluginWithPreset (Effect slot) & replaceGeneratorPluginWithPreset (Generator channel) preserve routing/rect + neighbors while writing "Fruity Wrapper" + merged 212 + preset 213
      const fxTemplateDesc = makeDesc({ insert: 1, slot: 0, kind: flp.PLUGIN_KIND_NATIVE, flags: 0x140, x: 120, y: 240 });
      const fxTemplateBytes = synthFlp([
        ev(flp.EV_INSERT_NAME, u16('Insert 1')),
        ev(flp.EV_SLOT, Buffer.alloc(12)),
        ev(flp.EV_PLUGIN_NAME, u16('Fruity Limiter')),
        ev(flp.EV_NEW_PLUGIN, fxTemplateDesc),
        ev(155, Buffer.alloc(4, 2)),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(64, 1)),
        ev(flp.EV_SLOT_IDX, Buffer.from([1, 0])),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(32, 9)),
      ]);
      const khsState = Buffer.from('KHS_FILTER_VST3_STATE_BLOB');
      const khsFst = makeWrapperFst({ kind: flp.PLUGIN_KIND_WRAPPER, flags: 0x140, params: khsState });
      const fxReplaced = flp.replacePluginWithPreset(flp.parseFlp(fxTemplateBytes), khsFst);
      const fxEncoded = flp.encodeFlp(fxReplaced);
      const fxBack = flp.parseFlp(fxEncoded);
      ok('external VST3: replacePluginWithPreset sets EV_PLUGIN_NAME="Fruity Wrapper", preserves template insert/editor rect, adopts PLUGIN_KIND_WRAPPER + flags, writes EV_PLUGIN_PARAMS, keeps neighbor 213, and round-trips',
        fxBack.events.length === 8 &&
        flp.nameOf(fxBack.events[2].data) === 'Fruity Wrapper' &&
        fxBack.events[3].id === flp.EV_NEW_PLUGIN &&
        fxBack.events[3].data.readUInt32LE(0) === 1 &&
        fxBack.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        fxBack.events[3].data.readUInt32LE(16) === 0x140 &&
        fxBack.events[3].data.readUInt32LE(36) === 120 &&
        fxBack.events[3].data.readUInt32LE(40) === 240 &&
        fxBack.events[4].id === 155 &&
        fxBack.events[5].id === flp.EV_PLUGIN_PARAMS &&
        fxBack.events[5].data.equals(khsState) &&
        fxBack.events[6].id === flp.EV_SLOT_IDX &&
        fxBack.events[7].id === flp.EV_PLUGIN_PARAMS &&
        fxBack.events[7].data.length === 32 &&
        fxBack.events[7].data.every((b) => b === 9) &&
        flp.encodeFlp(fxBack).equals(fxEncoded),
        JSON.stringify(fxBack.events.map((e) => e.id)));

      const fxNoParamsBytes = synthFlp([
        ev(flp.EV_INSERT_NAME, u16('Master')),
        ev(flp.EV_SLOT, Buffer.alloc(12)),
        ev(flp.EV_PLUGIN_NAME, u16('Fruity Balance')),
        ev(flp.EV_NEW_PLUGIN, fxTemplateDesc),
        ev(155, Buffer.alloc(4, 3)),
        ev(flp.EV_SLOT_IDX, Buffer.from([1, 0])),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(24, 6)),
      ]);
      const fxNoParamsBack = flp.parseFlp(flp.encodeFlp(flp.replacePluginWithPreset(flp.parseFlp(fxNoParamsBytes), ottFst)));
      ok('external VST3: replacePluginWithPreset inserts EV_PLUGIN_PARAMS before boundary when template slot has no 213, leaving neighbor 213 untouched',
        fxNoParamsBack.events.length === 8 &&
        flp.nameOf(fxNoParamsBack.events[2].data) === 'Fruity Wrapper' &&
        fxNoParamsBack.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        fxNoParamsBack.events[5].id === flp.EV_PLUGIN_PARAMS &&
        fxNoParamsBack.events[5].data.equals(ottState) &&
        fxNoParamsBack.events[6].id === flp.EV_SLOT_IDX &&
        fxNoParamsBack.events[7].id === flp.EV_PLUGIN_PARAMS &&
        fxNoParamsBack.events[7].data.length === 24 &&
        fxNoParamsBack.events[7].data.every((b) => b === 6),
        JSON.stringify(fxNoParamsBack.events.map((e) => e.id)));

      const genTemplateDesc = makeDesc({ insert: 0, slot: 2, kind: flp.PLUGIN_KIND_NATIVE, flags: 0x51, x: 50, y: 60 });
      const genTemplateBytes = synthFlp([
        ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('Sytrus')),
        ev(flp.EV_NEW_PLUGIN, genTemplateDesc),
        ev(203, u16('Lead')),
        ev(155, Buffer.alloc(4, 1)),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(48, 4)),
        ev(flp.EV_NEW_CHAN, Buffer.from([1, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('FLEX')),
        ev(flp.EV_NEW_PLUGIN, makeDesc({ kind: flp.PLUGIN_KIND_NATIVE, flags: 0x51 })),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(40, 7)),
      ]);
      const vitalState = Buffer.from('VITAL_VST3_WAVETABLE_STATE_BLOB');
      const vitalFst = makeWrapperFst({ kind: flp.PLUGIN_KIND_WRAPPER, flags: 0x51, params: vitalState });
      const genReplaced = flp.replaceGeneratorPluginWithPreset(flp.parseFlp(genTemplateBytes), vitalFst);
      const genBack = flp.parseFlp(flp.encodeFlp(genReplaced));
      ok('external VST3: replaceGeneratorPluginWithPreset sets EV_PLUGIN_NAME="Fruity Wrapper", preserves EV_CHAN_TYPE=2 and channel metadata, writes Vital EV_PLUGIN_PARAMS, and keeps second channel untouched',
        genBack.events.length === 12 &&
        genBack.events[1].id === flp.EV_CHAN_TYPE && genBack.events[1].data[0] === flp.CHAN_TYPE_GENERATOR &&
        flp.nameOf(genBack.events[2].data) === 'Fruity Wrapper' &&
        genBack.events[3].data.readUInt32LE(4) === 2 &&
        genBack.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        genBack.events[3].data.readUInt32LE(16) === 0x51 &&
        genBack.events[3].data.readUInt32LE(36) === 50 &&
        genBack.events[4].id === 203 &&
        genBack.events[6].id === flp.EV_PLUGIN_PARAMS &&
        genBack.events[6].data.equals(vitalState) &&
        flp.nameOf(genBack.events[9].data) === 'FLEX' &&
        genBack.events[11].data.every((b) => b === 7),
        JSON.stringify(genBack.events.map((e) => e.id)));

      const genEofNoParams = synthFlp([
        ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('3x Osc')),
        ev(flp.EV_NEW_PLUGIN, genTemplateDesc),
      ]);
      const genEofBack = flp.parseFlp(flp.encodeFlp(flp.replaceGeneratorPluginWithPreset(flp.parseFlp(genEofNoParams), vitalFst)));
      ok('external VST3: replaceGeneratorPluginWithPreset appends EV_PLUGIN_PARAMS when template generator has no 213 at EOF',
        genEofBack.events.length === 5 &&
        flp.nameOf(genEofBack.events[2].data) === 'Fruity Wrapper' &&
        genEofBack.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        genEofBack.events[4].id === flp.EV_PLUGIN_PARAMS &&
        genEofBack.events[4].data.equals(vitalState));

      // q4: sceneProjectFor end-to-end strictly through bundle seedPack using the exact producer layout (plugins.rs:1465,1525 + pack-seed.mjs + pack-assets.mjs)
      const qRoots = [path.join(tmpQ, 'host-extra', 'resources'), path.join(tmpQ, 'host', 'resources')];
      fs.mkdirSync(path.join(qRoots[0], 'Data', 'Templates'), { recursive: true });
      fs.mkdirSync(path.join(qRoots[0], 'Data', 'Demo projects'), { recursive: true });
      fs.writeFileSync(path.join(qRoots[0], 'Data', 'Templates', 'fx-tpl.flp'), fxTemplateBytes);
      fs.writeFileSync(path.join(qRoots[0], 'Data', 'Demo projects', 'gen-demo.flp'), genTemplateBytes);

      const producerSeedTsv = Buffer.from([
        `C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\Fruity\\Fruity Balance.fst\tlift/out-plugindb/fst/Effects/Fruity Balance.fst\t${sha}`,
        `C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\VST3\\OTT.fst\tlift/out-plugindb/fst/Effects/OTT.fst\t${sha}`,
        `C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\VST3\\kHs Filter.fst\tlift/out-plugindb/fst/Effects/kHs Filter.fst\t${sha}`,
        `C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Generators\\VST3\\Vital.fst\tlift/out-plugindb/fst/Generators/Vital.fst\t${sha}`,
      ].join('\n') + '\n', 'utf8');
      const fullBundle = writeBundleWithSeedPack(path.join(tmpQ, 'bundle-full'), [
        ['seed/vfs-seed-idle1.tsv', producerSeedTsv],
        ['seed/lift/out-plugindb/fst/Effects/OTT.fst', ottFst],
        ['seed/lift/out-plugindb/fst/Effects/kHs Filter.fst', khsFst],
        ['seed/lift/out-plugindb/fst/Generators/Vital.fst', vitalFst],
      ]);

      const qWork = path.join(tmpQ, 'work');
      fs.mkdirSync(qWork, { recursive: true });

      const madeOtt = sceneProjectFor('OTT', qRoots, qWork, { kind: 'effect', isExternal: true, ...fullBundle });
      const ottFlp = madeOtt ? flp.parseFlp(fs.readFileSync(madeOtt.project)) : null;
      ok('external VST3: sceneProjectFor(OTT) loads Installed/Effects/VST3/OTT.fst from bundle seedPack and writes ott.flp with Fruity Wrapper + PLUGIN_KIND_WRAPPER + EV_PLUGIN_PARAMS',
        madeOtt !== null &&
        madeOtt.isExternal === true &&
        path.basename(madeOtt.project) === 'ott.flp' &&
        flp.nameOf(ottFlp.events[2].data) === 'Fruity Wrapper' &&
        ottFlp.events[3].id === flp.EV_NEW_PLUGIN &&
        ottFlp.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        ottFlp.events[3].data.readUInt32LE(16) === 0x140 &&
        ottFlp.events[5].id === flp.EV_PLUGIN_PARAMS &&
        ottFlp.events[5].data.equals(ottState),
        JSON.stringify(madeOtt));

      const madeKhs = sceneProjectFor('kHs Filter', qRoots, qWork, { kind: 'effect', isExternal: true, ...fullBundle });
      const khsFlp = madeKhs ? flp.parseFlp(fs.readFileSync(madeKhs.project)) : null;
      ok('external VST3: sceneProjectFor(kHs Filter) loads Installed/Effects/VST3/kHs Filter.fst from bundle seedPack and writes khs-filter.flp with Fruity Wrapper + PLUGIN_KIND_WRAPPER + EV_PLUGIN_PARAMS',
        madeKhs !== null &&
        path.basename(madeKhs.project) === 'khs-filter.flp' &&
        flp.nameOf(khsFlp.events[2].data) === 'Fruity Wrapper' &&
        khsFlp.events[3].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        khsFlp.events[3].data.readUInt32LE(16) === 0x140 &&
        khsFlp.events[5].data.equals(khsState),
        JSON.stringify(madeKhs));

      const madeVital = sceneProjectFor('Vital', qRoots, qWork, { kind: 'generator', isExternal: true, ...fullBundle });
      const vitalFlp = madeVital ? flp.parseFlp(fs.readFileSync(madeVital.project)) : null;
      const vitalNameIdx = vitalFlp ? vitalFlp.events.findIndex((e) => e.id === flp.EV_PLUGIN_NAME && flp.nameOf(e.data) === 'Fruity Wrapper') : -1;
      const vitalNotes = vitalFlp ? flp.patternNotesOf(vitalFlp.events) : [];
      ok('external VST3: sceneProjectFor(Vital, generator) loads Installed/Generators/VST3/Vital.fst from bundle seedPack, uses Data/Demo projects fallback, writes vital.flp with Fruity Wrapper + PLUGIN_KIND_WRAPPER + 0x51 + EV_PLUGIN_PARAMS, and injects isolated Pattern Mode notes targeting the replaced channel',
        madeVital !== null &&
        path.basename(madeVital.project) === 'vital.flp' &&
        path.basename(madeVital.template) === 'gen-demo.flp' &&
        vitalNameIdx >= 0 &&
        vitalFlp.events[vitalNameIdx + 1].data.readUInt32LE(8) === flp.PLUGIN_KIND_WRAPPER &&
        vitalFlp.events[vitalNameIdx + 1].data.readUInt32LE(16) === 0x51 &&
        vitalFlp.events[vitalNameIdx + 4].id === flp.EV_PLUGIN_PARAMS &&
        vitalFlp.events[vitalNameIdx + 4].data.equals(vitalState) &&
        madeVital.notes?.channelId === 0 && madeVital.notes?.pattern === 1 && madeVital.notes?.noteCount === 4 &&
        vitalFlp.events.find((e) => e.id === flp.EV_LOOP_ACTIVE)?.data[0] === 0 &&
        vitalFlp.events.find((e) => e.id === flp.EV_CURRENT_PAT)?.data.readUInt16LE(0) === 1 &&
        vitalNotes.length === 4 && vitalNotes.every((n) => n.pattern === 1 && n.channel === 0 && n.key === 60 && n.velocity === 100),
        JSON.stringify({ madeVital, vitalNameIdx, vitalNotes }));

      // q5: fail-closed on real base layout (Fruity-only vfs-seed-idle1.tsv with zero external VST3 rows), missing bundle/pack entry, invalid .fst, and unsafe host paths
      const baseFruityOnlyBundle = writeBundleWithSeedPack(path.join(tmpQ, 'bundle-base'), [
        ['seed/vfs-seed-idle1.tsv', Buffer.from(`C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\Fruity\\Fruity Balance.fst\tlift/out-plugindb/fst/Effects/Fruity Balance.fst\t${sha}\n`, 'utf8')],
      ]);
      const qFailWork = path.join(tmpQ, 'fail-work');
      fs.mkdirSync(qFailWork, { recursive: true });
      ok('external VST3: fails closed on current base Fruity-only bundle layout when Installed/Effects/VST3/OTT.fst is absent and writes no .flp',
        assertThrows(
          () => sceneProjectFor('OTT', qRoots, qFailWork, { kind: 'effect', isExternal: true, ...baseFruityOnlyBundle }),
          /missing external VST3 Fruity Wrapper preset Installed\/Effects\/VST3\/OTT\.fst/,
        ) && !fs.existsSync(path.join(qFailWork, 'ott.flp')));
      ok('external VST3: fails closed on current base Fruity-only bundle layout when Installed/Generators/VST3/Vital.fst is absent and writes no .flp',
        assertThrows(
          () => sceneProjectFor('Vital', qRoots, qFailWork, { kind: 'generator', isExternal: true, ...baseFruityOnlyBundle }),
          /missing external VST3 Fruity Wrapper preset Installed\/Generators\/VST3\/Vital\.fst/,
        ) && !fs.existsSync(path.join(qFailWork, 'vital.flp')));

      const badFstBundle = writeBundleWithSeedPack(path.join(tmpQ, 'bundle-bad-fst'), [
        ['seed/vfs-seed-idle1.tsv', Buffer.from(`C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\VST3\\OTT.fst\tlift/out-plugindb/fst/Effects/OTT.fst\t${sha}\n`, 'utf8')],
        ['seed/lift/out-plugindb/fst/Effects/OTT.fst', makeWrapperFst({ includeParams: false })],
      ]);
      ok('external VST3: fails closed when bundle seedPack .fst lacks EV_PLUGIN_PARAMS and writes no .flp',
        assertThrows(
          () => sceneProjectFor('OTT', qRoots, qFailWork, { kind: 'effect', isExternal: true, ...badFstBundle }),
          /EV_PLUGIN_PARAMS/,
        ) && !fs.existsSync(path.join(qFailWork, 'ott.flp')));

      const missingBlobBundle = writeBundleWithSeedPack(path.join(tmpQ, 'bundle-missing-blob'), [
        ['seed/vfs-seed-idle1.tsv', Buffer.from(`C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\VST3\\OTT.fst\tlift/out-plugindb/fst/Effects/OTT.fst\t${sha}\n`, 'utf8')],
      ]);
      ok('external VST3: fails closed when seed/vfs-seed-idle1.tsv lists a preset entry missing from seedPack',
        assertThrows(() => readExternalPresetFromBundle('OTT', { kind: 'effect', ...missingBlobBundle }), /entry is missing/));

      const unsafeHostBundle = writeBundleWithSeedPack(path.join(tmpQ, 'bundle-unsafe'), [
        ['seed/vfs-seed-idle1.tsv', Buffer.from(`C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\VST3\\OTT.fst\t../../escape.fst\t${sha}\n`, 'utf8')],
      ]);
      ok('external VST3: readExternalPresetFromBundle rejects path traversal in seed/vfs-seed-idle1.tsv and missing bundleDir',
        assertThrows(() => readExternalPresetFromBundle('OTT', { kind: 'effect', ...unsafeHostBundle }), /unsafe seed host path/) &&
        assertThrows(() => readExternalPresetFromBundle('OTT', { kind: 'effect' }), /missing bundleDir/));

      // q6: native Fruity effect stays bit-for-bit identical (zero notes injected) and native generator receives isolated pattern notes cleanly
      const qNativeWork = path.join(tmpQ, 'native-work');
      fs.mkdirSync(qNativeWork, { recursive: true });
      const madeNativeFx = sceneProjectFor('Fruity Balance', qRoots, qNativeWork, { kind: 'effect' });
      const expectedNativeFx = flp.encodeFlp(flp.renamePlugin(flp.parseFlp(fxTemplateBytes), 'Fruity Balance'));
      const madeNativeGen = sceneProjectFor('Sytrus', qRoots, qNativeWork, { kind: 'generator', isExternal: false });
      const expectedNativeGen = flp.encodeFlp(flp.withGeneratorPatternNotes(flp.renameGeneratorPlugin(flp.parseFlp(genTemplateBytes), 'Sytrus'), 0));
      ok('external VST3: native Fruity effect scene (d) stays bit-for-bit identical (no notes injected) and native generator matches renameGeneratorPlugin + withGeneratorPatternNotes',
        madeNativeFx !== null &&
        fs.readFileSync(madeNativeFx.project).equals(expectedNativeFx) &&
        !('isExternal' in madeNativeFx) &&
        !('notes' in madeNativeFx) &&
        madeNativeGen !== null &&
        fs.readFileSync(madeNativeGen.project).equals(expectedNativeGen) &&
        !('isExternal' in madeNativeGen) &&
        madeNativeGen.notes?.channelId === 0 && madeNativeGen.notes?.pattern === 1 && madeNativeGen.notes?.noteCount === 4);

      // (r) Generator scene (d) pattern note injection, FL Studio 25+ event 172 (0xac) framing, non-zero channel rack IDs (Basic with limiter ch4), Song-mode isolation, and unmuting
      const synthFlpWithPpq = (evs, ppq = 96) => {
        const hdr = Buffer.alloc(14);
        hdr.write('FLhd', 0, 'latin1');
        hdr.writeUInt32LE(6, 4);
        hdr.writeUInt16LE(ppq, 12);
        const body = Buffer.concat(evs);
        const dt = Buffer.alloc(8);
        dt.write('FLdt', 0, 'latin1');
        dt.writeUInt32LE(body.length, 4);
        return Buffer.concat([hdr, dt, body]);
      };
      const samplerDesc = makeDesc({ kind: 0xffffffff, flags: 0x50 });
      const fl26BasicWithLimiterBytes = synthFlpWithPpq([
        ev(flp.EV_VERSION, Buffer.from('26.1.0.5528\0', 'latin1')),
        ev(159, Buffer.from([0x98, 0x15, 0x00, 0x00])),
        ev(28, Buffer.from([1])),
        // FL Studio 25/26 1-byte event 172 (0xac) followed by 1-byte event 1 and varint event 192
        Buffer.from([172, 0x01]),
        ev(1, Buffer.from([0])),
        ev(192, u16('FL Studio 26.1.0.5528')),
        ev(flp.EV_CURRENT_PAT, Buffer.from([1, 0])),
        ev(flp.EV_LOOP_ACTIVE, Buffer.from([0])),
        Buffer.from([172, 0x00]),
        ev(flp.EV_INIT_CONTROLS, Buffer.alloc(0)),
        ev(flp.EV_REMOTE_CTRL, Buffer.alloc(20, 1)),
        // Channels 0..3: silent Sampler channels (808 Kick/Clap/HiHat/Snare)
        ...[0, 1, 2, 3].flatMap((cid) => [
          ev(flp.EV_NEW_CHAN, Buffer.from([cid, 0])),
          ev(flp.EV_CHAN_TYPE, Buffer.from([0])),
          ev(flp.EV_PLUGIN_NAME, Buffer.from([0, 0])),
          ev(flp.EV_NEW_PLUGIN, samplerDesc),
          ev(flp.EV_ENABLED, Buffer.from([1])),
        ]),
        // Channel 4: single native generator (FLEX) — zero notes in template!
        ev(flp.EV_NEW_CHAN, Buffer.from([4, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('FLEX')),
        ev(flp.EV_NEW_PLUGIN, genTemplateDesc),
        ev(flp.EV_PLUGIN_PARAMS, Buffer.alloc(32, 3)),
        ev(flp.EV_ENABLED, Buffer.from([1])),
        ev(flp.EV_PLAYLIST_ITEMS, Buffer.alloc(0)),
      ], 96);

      // r1: FL Studio 25+ event 172 parses cleanly without desyncing EV_CURRENT_PAT, EV_LOOP_ACTIVE, or Channel 0, and round-trips byte-for-byte
      const bwlParsed = flp.parseFlp(fl26BasicWithLimiterBytes);
      const bwlGenIdx = flp.generatorPluginsOf(bwlParsed.events);
      ok('scene (d) gen notes (r1): parseFlp handles FL Studio 25/26 1-byte event 172 without desyncing header/channels and round-trips bit-for-bit',
        flp.encodeFlp(bwlParsed).equals(fl26BasicWithLimiterBytes) &&
        bwlParsed.events.find((e) => e.id === flp.EV_CURRENT_PAT)?.data.readUInt16LE(0) === 1 &&
        bwlParsed.events.find((e) => e.id === flp.EV_LOOP_ACTIVE)?.data[0] === 0 &&
        bwlParsed.events.filter((e) => e.id === flp.EV_NEW_CHAN).map((e) => e.data.readUInt16LE(0)).join(',') === '0,1,2,3,4' &&
        bwlGenIdx.length === 1 &&
        flp.channelIdAt(bwlParsed.events, bwlGenIdx[0]) === 4,
        JSON.stringify({ gens: bwlGenIdx, ch: flp.channelIdAt(bwlParsed.events, bwlGenIdx[0]) }));

      // r2: FL Studio <=24 preserves standard 4-byte DWORD framing for event 172
      const fl24Dword172 = synthFlpWithPpq([
        ev(flp.EV_VERSION, Buffer.from('24.2.99.4720\0', 'latin1')),
        ev(172, Buffer.from([1, 2, 3, 4])),
        ev(flp.EV_CURRENT_PAT, Buffer.from([1, 0])),
      ], 96);
      const fl24Parsed = flp.parseFlp(fl24Dword172);
      ok('scene (d) gen notes (r2): FL Studio <=24 keeps 4-byte DWORD framing for event 172 and round-trips',
        fl24Parsed.events.length === 3 &&
        fl24Parsed.events[1].id === 172 &&
        fl24Parsed.events[1].data.equals(Buffer.from([1, 2, 3, 4])) &&
        fl24Parsed.events[2].id === flp.EV_CURRENT_PAT &&
        flp.encodeFlp(fl24Parsed).equals(fl24Dword172));

      // r3: encodeNoteRecord matches exact 24-byte FL Studio binary layout (SFX transitions.flp ground truth)
      const exactNote = flp.encodeNoteRecord({ position: 0, channel: 0, length: 1536, key: 60, velocity: 100 });
      ok('scene (d) gen notes (r3): encodeNoteRecord matches exact 24-byte FL Studio EV_NOTE_DATA binary layout',
        exactNote.length === flp.NOTE_RECORD_BYTES &&
        exactNote.toString('hex') === '0000000000400000000600003c0000007800400040648080',
        exactNote.toString('hex'));

      // r4: sceneProjectFor(Vital) on Basic-with-limiter-like 0-note template injects Pattern 1 notes targeting ONLY channel 4 (NOT Sampler channel 0!) right between EV_INIT_CONTROLS and EV_REMOTE_CTRL
      const bwlRoot = path.join(tmpQ, 'bwl-root');
      fs.mkdirSync(path.join(bwlRoot, 'Data', 'Templates', 'Minimal', 'Basic with limiter'), { recursive: true });
      fs.writeFileSync(path.join(bwlRoot, 'Data', 'Templates', 'Minimal', 'Basic with limiter', 'Basic with limiter.flp'), fl26BasicWithLimiterBytes);
      const bwlOut = path.join(tmpQ, 'bwl-out');
      fs.mkdirSync(bwlOut, { recursive: true });
      const madeBwlVital = sceneProjectFor('Vital', [bwlRoot], bwlOut, { kind: 'generator', isExternal: true, ...fullBundle });
      const bwlVitalBytes = madeBwlVital ? fs.readFileSync(madeBwlVital.project) : null;
      const bwlVitalParsed = bwlVitalBytes ? flp.parseFlp(bwlVitalBytes) : null;
      const bwlVitalNotes = bwlVitalParsed ? flp.patternNotesOf(bwlVitalParsed.events) : [];
      const bwlInitIdx = bwlVitalParsed ? bwlVitalParsed.events.findIndex((e) => e.id === flp.EV_INIT_CONTROLS) : -1;
      const bwlPatIdx = bwlVitalParsed ? bwlVitalParsed.events.findIndex((e) => e.id === flp.EV_NEW_PAT) : -1;
      const bwlRemoteIdx = bwlVitalParsed ? bwlVitalParsed.events.findIndex((e) => e.id === flp.EV_REMOTE_CTRL) : -1;
      const bwlFirstChanIdx = bwlVitalParsed ? bwlVitalParsed.events.findIndex((e) => e.id === flp.EV_NEW_CHAN) : -1;
      const bwlWrapperIdx = bwlVitalParsed ? bwlVitalParsed.events.findIndex((e) => e.id === flp.EV_PLUGIN_NAME && flp.nameOf(e.data) === 'Fruity Wrapper') : -1;
      ok('scene (d) gen notes (r4): sceneProjectFor(Vital) on 0-note FL26 Basic with limiter replaces channel 4 with Vital.fst and writes Pattern 1 with 4 C5 notes targeting ONLY channel 4 in Pattern mode',
        madeBwlVital !== null &&
        madeBwlVital.notes?.channelId === 4 &&
        madeBwlVital.notes?.pattern === 1 &&
        madeBwlVital.notes?.noteCount === 4 &&
        bwlVitalParsed.events.find((e) => e.id === flp.EV_LOOP_ACTIVE)?.data[0] === 0 &&
        bwlVitalParsed.events.find((e) => e.id === flp.EV_CURRENT_PAT)?.data.readUInt16LE(0) === 1 &&
        bwlInitIdx >= 0 && bwlPatIdx === bwlInitIdx + 1 &&
        bwlVitalParsed.events[bwlPatIdx + 1].id === flp.EV_NOTE_DATA &&
        bwlPatIdx + 2 === bwlRemoteIdx && bwlRemoteIdx < bwlFirstChanIdx &&
        flp.channelIdAt(bwlVitalParsed.events, bwlWrapperIdx) === 4 &&
        bwlVitalNotes.length === 4 &&
        bwlVitalNotes.map((n) => n.position).join(',') === '0,96,192,288' &&
        bwlVitalNotes.every((n) => n.pattern === 1 && n.channel === 4 && n.length === 72 && n.key === 60 && n.velocity === 100 && n.flags === flp.NOTE_FLAG_NORMAL) &&
        flp.encodeFlp(bwlVitalParsed).equals(bwlVitalBytes),
        JSON.stringify({ madeBwlVital, bwlInitIdx, bwlPatIdx, bwlRemoteIdx, bwlFirstChanIdx, bwlVitalNotes }));

      // r5: Song-mode project with existing patterns 1..2 on OTHER channels + muted target generator channel -> allocates isolated Pattern 3, switches to Pattern mode (EV_LOOP_ACTIVE=0, EV_CURRENT_PAT=3), unmutes target channel, and keeps existing patterns & pattern metadata intact
      const songModeDemoBytes = synthFlpWithPpq([
        ev(flp.EV_VERSION, Buffer.from('24.2.99.4720\0', 'latin1')),
        ev(flp.EV_CURRENT_PAT, Buffer.from([1, 0])),
        ev(flp.EV_LOOP_ACTIVE, Buffer.from([1])), // Song mode!
        ev(flp.EV_INIT_CONTROLS, Buffer.alloc(0)),
        ev(flp.EV_NEW_PAT, Buffer.from([1, 0])),
        ev(flp.EV_NOTE_DATA, flp.encodeNoteRecord({ position: 0, channel: 0, length: 96, key: 60, velocity: 100 })),
        ev(160, Buffer.from([0, 0, 0, 0])), // Pattern 1 metadata must stay attached to Pattern 1
        ev(flp.EV_NEW_PAT, Buffer.from([2, 0])),
        ev(flp.EV_NOTE_DATA, flp.encodeNoteRecord({ position: 0, channel: 0, length: 96, key: 64, velocity: 100 })),
        ev(flp.EV_REMOTE_CTRL, Buffer.alloc(20, 2)),
        // Channel 0: Sampler (already has notes in patterns 1 & 2, must NOT play in isolated pattern 3!)
        ev(flp.EV_NEW_CHAN, Buffer.from([0, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([0])),
        ev(flp.EV_PLUGIN_NAME, Buffer.from([0, 0])),
        ev(flp.EV_NEW_PLUGIN, samplerDesc),
        ev(flp.EV_ENABLED, Buffer.from([1])),
        // Channel 1: muted native generator (EV_ENABLED=0)
        ev(flp.EV_NEW_CHAN, Buffer.from([1, 0])),
        ev(flp.EV_CHAN_TYPE, Buffer.from([flp.CHAN_TYPE_GENERATOR])),
        ev(flp.EV_PLUGIN_NAME, u16('Sytrus')),
        ev(flp.EV_NEW_PLUGIN, genTemplateDesc),
        ev(flp.EV_ENABLED, Buffer.from([0])),
        ev(flp.EV_PLAYLIST_ITEMS, Buffer.alloc(40, 5)),
      ], 48);
      const songSeeded = flp.withGeneratorPatternNotes(flp.parseFlp(songModeDemoBytes), 1);
      const songSeededBytes = flp.encodeFlp(songSeeded);
      const songBack = flp.parseFlp(songSeededBytes);
      const songNotes = flp.patternNotesOf(songBack.events);
      const pat3Notes = songNotes.filter((n) => n.pattern === 3);
      const pat1Notes = songNotes.filter((n) => n.pattern === 1);
      const ch1Start = songBack.events.findIndex((e) => e.id === flp.EV_NEW_CHAN && e.data.readUInt16LE(0) === 1);
      const ch1Enabled = songBack.events.slice(ch1Start).find((e) => e.id === flp.EV_ENABLED)?.data[0];
      const pat1MetaIdx = songBack.events.findIndex((e) => e.id === 160);
      const pat3EvIdx = songBack.events.findIndex((e) => e.id === flp.EV_NEW_PAT && e.data.readUInt16LE(0) === 3);
      ok('scene (d) gen notes (r5): Song-mode multi-pattern project switches to Pattern mode on isolated Pattern 3 with ONLY channel 1 notes (scaled to ppq=48), preserves Pattern 1 metadata, and unmutes target channel',
        songBack.events.find((e) => e.id === flp.EV_LOOP_ACTIVE)?.data[0] === 0 &&
        songBack.events.find((e) => e.id === flp.EV_CURRENT_PAT)?.data.readUInt16LE(0) === 3 &&
        pat1MetaIdx >= 0 && pat3EvIdx > pat1MetaIdx &&
        pat1Notes.length === 1 && pat1Notes[0].channel === 0 &&
        pat3Notes.length === 4 &&
        pat3Notes.map((n) => n.position).join(',') === '0,48,96,144' &&
        pat3Notes.every((n) => n.channel === 1 && n.length === 36 && n.key === 60 && n.velocity === 100) &&
        ch1Enabled === 1 &&
        flp.encodeFlp(songBack).equals(songSeededBytes),
        JSON.stringify({ pat1MetaIdx, pat3EvIdx, ch1Enabled, pat3Notes }));

      // r6: withGeneratorPatternNotes fails closed on missing/invalid channelId, beats, key, or velocity
      ok('scene (d) gen notes (r6): withGeneratorPatternNotes fails closed on missing channelId, negative/out-of-range channelId, and invalid beats/key/velocity',
        assertThrows(() => flp.withGeneratorPatternNotes(bwlParsed, 99), /does not exist/) &&
        assertThrows(() => flp.withGeneratorPatternNotes(bwlParsed, -1), /invalid channelId/) &&
        assertThrows(() => flp.withGeneratorPatternNotes(bwlParsed, 0, { beats: 0 }), /invalid beats/) &&
        assertThrows(() => flp.withGeneratorPatternNotes(bwlParsed, 0, { key: 200 }), /invalid key/) &&
        assertThrows(() => flp.withGeneratorPatternNotes(bwlParsed, 0, { velocity: 0 }), /invalid velocity/));
    } finally {
      fs.rmSync(tmpQ, { recursive: true, force: true });
    }
  }
}

// (s) Post-WASM project-load completion & Problems-dialog dismissal wait (replaces fixed 3 s sleep race before Space)
{
  // s1: isProblemsWindow detects TMissingPluginsForm class and "Problems loading" titles while ignoring normal windows
  ok('waitForProjectLoad (s1): isProblemsWindow detects TMissingPluginsForm and Problems loading titles only',
    isProblemsWindow({ cls: 'TMissingPluginsForm', title: '' }) === true &&
    isProblemsWindow({ cls: 'TForm', title: 'Problems loading the project' }) === true &&
    isProblemsWindow({ cls: 'TFruityLoopsMainForm', title: 'demo.flp - FL Studio 2026' }) === false &&
    isProblemsWindow(null) === false);

  // s2: isProjectTitleLoaded accepts opened filename or changed non-transient main form title, rejecting bare host titles, Problems dialogs, and foreground plugin popups
  ok('waitForProjectLoad (s2): isProjectTitleLoaded rejects bare host titles, Problems dialogs, Song info, and bare plugin titles while accepting loaded project titles',
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: 'FL Studio 2026', pageTitle: 'FL Studio 2026', titleBefore: 'FL Studio 2026' }) === false &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: 'FL Studio 2026', pageTitle: 'FL Studio 2026', titleBefore: 'Basic with limiter.flp - FL Studio 2026' }) === false &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: 'FL Studio 2026', pageTitle: 'Synth', titleBefore: 'FL Studio 2026' }) === false &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: '', pageTitle: 'Synth', titleBefore: 'FL Studio 2026' }) === false &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: 'synth.flp - FL Studio 2026', pageTitle: 'Problems loading the project', titleBefore: 'FL Studio 2026' }) === false &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: 'synth.flp - FL Studio 2026', pageTitle: 'Synth', titleBefore: 'FL Studio 2026' }) === true &&
    isProjectTitleLoaded({ projectPath: '/tmp/3x-osc.flp', mainTitle: '3x-osc.flp - FL Studio 2026', pageTitle: '3x-osc.flp - FL Studio 2026', titleBefore: 'FL Studio 2026' }) === true &&
    isProjectTitleLoaded({ projectPath: '/demo/track.flp', mainTitle: 'Electric Loop - FL Studio 2026', pageTitle: 'Song info', titleBefore: 'FL Studio 2026' }) === true &&
    isProjectTitleLoaded({ projectPath: '/tmp/synth.flp', mainTitle: '', pageTitle: 'synth.flp - FL Studio 2026', titleBefore: 'FL Studio 2026' }) === true);

  // s3: Delayed Problems dialog after WASM load -> continues dismissing until modal closes and opened .flp title settles in engine-idle
  {
    let tick = 0;
    let problemsUp = false;
    let dismissedCount = 0;
    let mainTitle = 'FL Studio 2026';
    const steps = [];
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/synth.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => {
          tick++;
          if (tick === 1) return { state: 'running' };
          if (tick === 2) {
            problemsUp = true;
            return { state: 'engine-idle' };
          }
          return { state: 'engine-idle' };
        },
        dismissProblems: async () => {
          if (!problemsUp) return 0;
          problemsUp = false;
          dismissedCount++;
          mainTitle = 'synth.flp - FL Studio 2026';
          return 1;
        },
        readWindows: async () => {
          const wins = [{ cls: 'TFruityLoopsMainForm', title: mainTitle }];
          if (problemsUp) wins.push({ cls: 'TMissingPluginsForm', title: 'Problems loading the project' });
          return wins;
        },
        readTitle: async () => (problemsUp ? 'Problems loading the project' : mainTitle),
        steps,
      },
      { timeoutMs: 500, pollMs: 5, settleMs: 20 },
    );
    ok('waitForProjectLoad (s3): dismisses delayed Problems dialog and waits for opened .flp title to settle before playback',
      res.ready === true &&
      res.status === 'ready' &&
      res.dismissed === 1 &&
      dismissedCount === 1 &&
      res.title === 'synth.flp - FL Studio 2026' &&
      steps.some((s) => s.includes('Problems box closed 1 time(s) during project load')) &&
      steps.some((s) => s.includes('project loaded ("synth.flp - FL Studio 2026"')),
      JSON.stringify({ res, steps }));
  }

  // s4: Late Problems dialog appearing AFTER title update resets quiet settle and is dismissed before returning ready
  {
    let polls = 0;
    let problemsUp = false;
    let lateInjected = false;
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/demo.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => {
          polls++;
          if (!lateInjected && polls === 2) {
            lateInjected = true;
            problemsUp = true;
          }
          return { state: 'engine-idle' };
        },
        dismissProblems: async () => {
          if (!problemsUp) return 0;
          problemsUp = false;
          return 1;
        },
        readWindows: async () => [
          { cls: 'TFruityLoopsMainForm', title: 'demo.flp - FL Studio 2026' },
          ...(problemsUp ? [{ cls: 'TMissingPluginsForm', title: 'Problems loading the project' }] : []),
        ],
        readTitle: async () => (problemsUp ? 'Problems loading the project' : 'demo.flp - FL Studio 2026'),
        steps: [],
      },
      { timeoutMs: 500, pollMs: 5, settleMs: 25 },
    );
    ok('waitForProjectLoad (s4): catches late Problems dialog during settle window, resets settle, and finishes ready',
      res.ready === true && res.dismissed === 1 && polls >= 4,
      JSON.stringify({ res, polls }));
  }

  // s5: Transient running dip during quiet settle resets settle timer until engine-idle holds continuously
  {
    let polls = 0;
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/3x-osc.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => {
          polls++;
          return { state: polls === 2 ? 'running' : 'engine-idle' };
        },
        dismissProblems: async () => 0,
        readWindows: async () => [{ cls: 'TFruityLoopsMainForm', title: '3x-osc.flp - FL Studio 2026' }],
        readTitle: async () => '3x-osc.flp - FL Studio 2026',
        steps: [],
      },
      { timeoutMs: 500, pollMs: 5, settleMs: 20 },
    );
    ok('waitForProjectLoad (s5): resets settle across transient running dip and succeeds once engine-idle stabilizes',
      res.ready === true && res.dismissed === 0 && polls >= 4,
      JSON.stringify({ res, polls }));
  }

  // s6: Fast clean project load (no Problems dialog) finishes promptly once title & idle settle
  {
    const t0 = Date.now();
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/khs-filter.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => ({ state: 'engine-idle' }),
        dismissProblems: async () => 0,
        readWindows: async () => [{ cls: 'TFruityLoopsMainForm', title: 'khs-filter.flp - FL Studio 2026' }],
        readTitle: async () => 'khs-filter.flp - FL Studio 2026',
        steps: [],
      },
      { timeoutMs: 500, pollMs: 5, settleMs: 15 },
    );
    ok('waitForProjectLoad (s6): fast clean load returns ready promptly with zero dialogs',
      res.ready === true && res.dismissed === 0 && Date.now() - t0 < 250,
      JSON.stringify({ res, elapsed: Date.now() - t0 }));
  }

  // s7: Engine stop (error/exited) exits immediately without waiting for timeout or dismissing dialogs
  {
    let dismissCalls = 0;
    const t0 = Date.now();
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/crash.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => ({ state: 'exited' }),
        dismissProblems: async () => { dismissCalls++; return 0; },
        readWindows: async () => [],
        readTitle: async () => '',
        steps: [],
      },
      { timeoutMs: 500, pollMs: 10, settleMs: 50 },
    );
    ok('waitForProjectLoad (s7): returns stopped immediately on exited/error engine state',
      res.ready === false && res.status === 'stopped' && dismissCalls === 0 && Date.now() - t0 < 100,
      JSON.stringify({ res, dismissCalls, elapsed: Date.now() - t0 }));
  }

  // s8: Bounded timeout returns cleanly with diagnostic step when project title never updates
  {
    const steps = [];
    const res = await waitForProjectLoad(
      {
        projectPath: '/tmp/stuck.flp',
        titleBefore: 'FL Studio 2026',
        readSnapshot: async () => ({ state: 'engine-idle' }),
        dismissProblems: async () => 0,
        readWindows: async () => [{ cls: 'TFruityLoopsMainForm', title: 'FL Studio 2026' }],
        readTitle: async () => 'FL Studio 2026',
        steps,
      },
      { timeoutMs: 30, pollMs: 5, settleMs: 10 },
    );
    ok('waitForProjectLoad (s8): times out cleanly within budget and logs diagnostic step without throwing',
      res.ready === false && res.status === 'timeout' && steps.some((s) => s.includes('project load wait timed out')),
      JSON.stringify({ res, steps }));
  }

  // s9: run.mjs wires waitForProjectLoad after WASM read (no blind 3 s sleep) and stays 100% generic (no Vital hardcoding in wait logic)
  {
    const runSrc = fs.readFileSync(path.join(ROOT, 'tools/plugin-run/run.mjs'), 'utf8');
    const waitBlockStart = runSrc.indexOf('export async function waitForProjectLoad');
    const runSceneEnd = runSrc.indexOf('async function engineStopNow');
    const waitRegion = waitBlockStart >= 0 && runSceneEnd > waitBlockStart ? runSrc.slice(waitBlockStart, runSceneEnd) : '';
    ok('waitForProjectLoad (s9): runScene calls waitForProjectLoad with no fixed post-WASM sleep(3000) and zero plugin-specific hardcoding',
      waitRegion.includes('await waitForProjectLoad(') &&
      !waitRegion.includes('await sleep(3000)') &&
      !/\bvital\b/i.test(waitRegion),
      JSON.stringify({ hasWait: waitRegion.includes('await waitForProjectLoad('), hasSleep3000: waitRegion.includes('await sleep(3000)'), hasVital: /\bvital\b/i.test(waitRegion) }));
  }
}

console.log(failed === 0 ? 'ok   spec/plugin-run.test.mjs: 全部通った' : `FAIL spec/plugin-run.test.mjs: ${failed} 件`);
process.exit(failed === 0 ? 0 : 1);
