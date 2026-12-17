#!/usr/bin/env node
// spec/plugin-measure.test.mjs : tools/plugin-run/measure.mjs の引数の受け付けを確かめる(Issue #1953: 固定の名前の一覧を撤去し、任意の外部プラグイン名・ファイル名を受け付ける)。
// 実際のプラグインは読まない(存在しないフォルダを渡し、読み込みの前に止まる結果の JSON を見る)。終了コード 0 = 全部通った。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/plugin-run/measure.mjs');
const MISSING = path.join(ROOT, '.tmp-spec-measure-none');
const USAGE = 64;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
};
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });

for (const arg of ['../evil', 'a/b', 'a\\b', '', '.', '..', '.vst3', 'x\u0001y']) {
  check(`使い方: 名前 ${JSON.stringify(arg)} は受け付けない(終了コード 64、標準出力なし)`, () => {
    const r = run([MISSING, arg]);
    if (r.status !== USAGE || r.stdout !== '') throw new Error(`status ${r.status}, stdout ${JSON.stringify(r.stdout)}`);
  });
}

check('使い方: 引数が多すぎると終了コード 64', () => {
  const r = run([MISSING, 'ott', 'extra']);
  if (r.status !== USAGE || r.stdout !== '') throw new Error(`status ${r.status}, stdout ${JSON.stringify(r.stdout)}`);
});

for (const [arg, plugin] of [
  ['ott', 'ott'],
  ['OTT.VST3', 'OTT'],
  ['Serum2.vst3', 'Serum2'],
  ['Fruity Balance', 'Fruity Balance'],
]) {
  check(`名前 ${JSON.stringify(arg)} を受け付ける(plugin ${JSON.stringify(plugin)}、読み込みの前の失敗で終わる)`, () => {
    const r = run([MISSING, arg]);
    const line = JSON.parse(r.stdout);
    if (r.status !== 1 || line.plugin !== plugin || !String(line.error).startsWith('build output')) {
      throw new Error(`status ${r.status}, line ${r.stdout.trim()}`);
    }
  });
}

console.log(failed === 0 ? 'all passed' : `${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
