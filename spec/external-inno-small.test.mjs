#!/usr/bin/env node
// spec/external-inno-small.test.mjs : tools/external-inputs の Inno Setup 6.1.0(SublabXL)と 6.4.0.1(MAIM)のインストーラを読めることを確かめる。
// 実物は lift/out-app/external-extra/small の 2 件。無いときは skip せず失敗する(external-inno-legacy.test.mjs と同じ。small を復元した作業だけがこの確かめを要求する)。
// 取り出した VST3 は inputs/external-plugins.tsv の行と、大きさ・SHA-256 を照らす。知らない版(6.4.0.2)は例外になる。終了コード 0 = 全部通った。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { innoFiles, innoVersion } from '../tools/external-inputs/inno.mjs';
import { innoPlugins, inventoryRows } from '../tools/external-inputs/extract.mjs';
import { isPe } from '../tools/external-inputs/pe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SMALL_DIR = path.join(ROOT, 'lift/out-app/external-extra/small');
const SUBLAB = 'SublabXL-Installer-v1.0.0.exe';
const MAIM = 'Maim-1.1.1-Windows.exe';
const TSV = path.join(ROOT, 'inputs/external-plugins.tsv');
let failed = 0;
const ok = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const threw = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
const tsvText = fs.readFileSync(TSV, 'utf8');

const sublabFile = path.join(SMALL_DIR, SUBLAB);
if (!fs.existsSync(sublabFile)) {
  failed++;
  console.log(`FAIL ${SUBLAB} が無い(skip しない): ${sublabFile}`);
} else {
  const buf = fs.readFileSync(sublabFile);
  ok('innoVersion は SublabXL のインストーラを 6.1.0 と判定する', innoVersion(buf), '6.1.0');
  const bins = innoPlugins(buf, inventoryRows(tsvText, SUBLAB));
  ok('SublabXL の VST3・VST2 は PE で、TSV の大きさと sha256 のとおりに取り出せる', bins.map((b) => [b.base, isPe(b.data), b.data.length, b.sha256]), [
    ['SubLabXL.vst3', true, 68775936, '9ca22d3e0ca3e7ef0c8289bb2df32e2de65a66b13e18f99e5815e3c8eeb32652'],
    ['SubLabXL.dll', true, 68637184, '3846b60083b7c0239da6bff1abd4a32ee7f19b397d7b4349ced122b000658dc8'],
  ]);
}

const maimFile = path.join(SMALL_DIR, MAIM);
if (!fs.existsSync(maimFile)) {
  failed++;
  console.log(`FAIL ${MAIM} が無い(skip しない): ${maimFile}`);
} else {
  const buf = fs.readFileSync(maimFile);
  ok('innoVersion は MAIM のインストーラを 6.4.0.1 と判定する', innoVersion(buf), '6.4.0.1');
  const vst3 = innoFiles(buf).find((f) => f.dest.toLowerCase().endsWith('\\contents\\x86_64-win\\maim.vst3'));
  ok('MAIM の VST3 本体は PE で、TSV の大きさと sha256 のとおりに取り出せる', vst3 && [isPe(vst3.data), vst3.data.length, sha256(vst3.data)], [true, 8948224, 'ccfdb841a4201e77528bbffad1f747d3cbe98f2c5def9e5c49b157d0e22f0592']);
  const unknown = Buffer.from(buf.toString('latin1').split('Inno Setup Setup Data (6.4.0.1)').join('Inno Setup Setup Data (6.4.0.2)'), 'latin1');
  ok('innoFiles は未知の版 (6.4.0.2) の setup data を例外で拒否する', threw(() => innoFiles(unknown)), true);
}

process.exitCode = failed ? 1 : 0;
