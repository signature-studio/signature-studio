#!/usr/bin/env node
// spec/external-shared-core.test.mjs : tools/external-inputs/shared-core.mjs(共有コア HeartCore.core_64 の取り出し)と tools/external-inputs/wasm-compile.mjs(コンパイルと、スタブの import での実体化)を確かめる。
// 入れ子の zip(外側 → payload.dat → windows.zip/<item> → HeartCore.core_64)を 7z で組み、取り出しと照合(大きさ・SHA-256)、照合が違うときに何も書かないことを見る。
// 実物(lift/out-app/external-extra/kilohearts の Kilohearts のインストーラ)が在るときは、それで取り出して TSV と照らす。無いときは skip する。
// 終了コード 0 = 全部通った。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_NAME, extractSharedCore, sharedCoreRow, TSV_FILE } from '../tools/external-inputs/shared-core.mjs';
import { compileAndInstantiate } from '../tools/external-inputs/wasm-compile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZIP = path.join(ROOT, 'lift/out-app/external-extra/kilohearts/Kilohearts Offline Installer.zip');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tsvText = fs.readFileSync(TSV_FILE, 'utf8');

const row = sharedCoreRow(tsvText);
ok('TSV の HeartCore の行: 大きさは 76642304 B', row.bytes, 76642304);
ok('TSV の HeartCore の行: sha256 は d55c…', row.sha256.slice(0, 4), 'd55c');
ok('TSV に HeartCore の行が無ければ失敗する', (() => {
  try { sharedCoreRow('名前\t提供元の zip\n'); return 'no-error'; } catch { return 'error'; }
})(), 'error');
ok('TSV の sha256 が 64 桁の 16 進でなければ失敗する', (() => {
  try { sharedCoreRow(tsvText.replace(row.sha256, 'xyz')); return 'no-error'; } catch { return 'error'; }
})(), 'error');

const work = path.join(ROOT, `.tmp-shared-core-spec-${process.pid}`);
fs.rmSync(work, { recursive: true, force: true });
try {
  const core = crypto.randomBytes(4096);
  const dirs = ['w', 'p', 'o', 'out', 'bad'].map((d) => path.join(work, d));
  dirs.forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const zipIn = (dir, out, files) => execFileSync('7z', ['a', '-tzip', '-mx0', '-y', path.join(work, out), ...files], { cwd: dir, stdio: 'ignore' });

  fs.writeFileSync(path.join(dirs[0], CORE_NAME), core);
  zipIn(dirs[0], 'windows.zip', [CORE_NAME]);
  fs.mkdirSync(path.join(dirs[1], 'windows.zip'), { recursive: true });
  fs.copyFileSync(path.join(work, 'windows.zip'), path.join(dirs[1], 'windows.zip', 'item'));
  zipIn(dirs[1], 'payload.dat', ['windows.zip']);
  fs.copyFileSync(path.join(work, 'payload.dat'), path.join(dirs[2], 'payload.dat'));
  zipIn(dirs[2], 'outer.zip', ['payload.dat']);
  const outer = path.join(work, 'outer.zip');
  const synthRow = { bytes: core.length, sha256: sha256(core) };

  const r = extractSharedCore(outer, dirs[3], synthRow);
  ok('入れ子の zip から HeartCore.core_64 を取り出す(大きさ・sha256 が一致)', r, { ok: true, name: CORE_NAME, bytes: core.length, sha256: synthRow.sha256 });
  ok('取り出した中身は元の HeartCore.core_64 と同じ', fs.readFileSync(path.join(dirs[3], CORE_NAME)).equals(core), true);
  ok('取り出しの一時フォルダは残らない', fs.readdirSync(dirs[3]), [CORE_NAME]);

  let badErr = 'no-error';
  try { extractSharedCore(outer, dirs[4], { bytes: core.length, sha256: '0'.repeat(64) }); } catch (e) { badErr = e.message; }
  ok('sha256 が違うときは失敗し、何も書かない', [badErr.includes('SHA-256'), fs.readdirSync(dirs[4])], [true, []]);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

if (fs.existsSync(ZIP)) {
  const out = path.join(ROOT, `.tmp-shared-core-real-${process.pid}`);
  try {
    const cli = path.join(ROOT, 'tools/external-inputs/shared-core.mjs');
    const r = JSON.parse(execFileSync(process.execPath, [cli, ZIP, out], { encoding: 'utf8' }));
    const written = fs.readFileSync(path.join(out, CORE_NAME));
    ok('実物の Kilohearts の zip から HeartCore.core_64 を CLI(ss-build external が呼ぶ経路)で取り出し、TSV の行と一致する', [r.bytes, r.sha256, written.length, sha256(written)], [row.bytes, row.sha256, row.bytes, row.sha256]);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
} else {
  console.log('skip lift/out-app/external-extra/kilohearts の zip が無いので、実物を取り出さない');
}

/** a WASM module with a function import env.f, a memory import env.mem (1 page) and one active data segment of one byte at `offset` (LEB128 bytes) */
const moduleWithSegmentAt = (offset) => {
  const body = [0x01, 0x00, 0x41, ...offset, 0x0b, 0x01, 0x00];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    0x02, 0x14, 0x02,
    0x03, 0x65, 0x6e, 0x76, 0x01, 0x66, 0x00, 0x00,
    0x03, 0x65, 0x6e, 0x76, 0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00, 0x01,
    0x0b, body.length, ...body,
  ]);
};
const instantiation = async (bytes) => {
  try {
    await compileAndInstantiate(bytes);
    return 'ok';
  } catch (e) {
    return e.constructor.name;
  }
};
ok('スタブの import での実体化: 関数と memory の import を持ち、データ区間がメモリに収まる WASM は実体化できる', await instantiation(moduleWithSegmentAt([0x00])), 'ok');
const outside = moduleWithSegmentAt([0x80, 0x80, 0x04]);
new WebAssembly.Module(outside);
ok('スタブの import での実体化: メモリの外へ出るデータ区間は、コンパイルできても実体化で止まる', await instantiation(outside), 'RuntimeError');
ok('スタブの import での実体化: 有効でない WASM は失敗する', await instantiation(Buffer.from('not wasm')), 'CompileError');

process.exitCode = failed ? 1 : 0;
