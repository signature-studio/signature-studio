import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

// Issue #1315: pack-seed.mjs --lazy leaves a host file of the seed list out of the pack; the file is still checked against the list, and named in the side manifest.
const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/pack-seed.mjs');
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'packseedlazy-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const root = path.join(tmp, 'host');
const alpha = Buffer.from('alpha-bytes'),
  beta = Buffer.from('beta-bytes-2');
fs.mkdirSync(path.join(root, 'lift', 'idle'), { recursive: true });
fs.writeFileSync(path.join(root, 'lift', 'idle', 'alpha.bin'), alpha);
fs.writeFileSync(path.join(root, 'lift', 'idle', 'beta.bin'), beta);
const list = (betaSha: string) =>
  `# a list\nC:\\app\\alpha.bin\tlift/idle/alpha.bin\t${sha(alpha)}\nC:\\app\\beta.bin\tlift/idle/beta.bin\t${betaSha}\n`;
const tsv = path.join(tmp, 'list.tsv');
fs.writeFileSync(tsv, list(sha(beta)));
const badTsv = path.join(tmp, 'bad-list.tsv');
fs.writeFileSync(badTsv, list(sha(alpha)));

const pack = (out: string, extra: string[] = [], listFile = tsv) =>
  spawnSync(process.execPath, [SCRIPT, '--root', root, '--tsv', listFile, '--out', out, ...extra], {
    encoding: 'utf8',
  });
/** the guest paths of the files in a SSSEEDP1 pack */
const packed = (file: string): string[] => {
  const buf = fs.readFileSync(file);
  const n = buf.readUInt32LE(8);
  return (JSON.parse(buf.subarray(12, 12 + n).toString('utf8')) as { files: { path: string }[] }).files.map(
    (f) => f.path,
  );
};

describe('pack-seed.mjs --lazy (Issue #1315)', () => {
  it('packs every host file of the list when no --lazy is given', () => {
    const out = path.join(tmp, 'all.bin');
    const r = pack(out);
    expect(r.status, r.stderr).toBe(0);
    expect(packed(out)).toEqual(['seed/list.tsv', 'seed/lift/idle/alpha.bin', 'seed/lift/idle/beta.bin']);
  });

  it('leaves the --lazy file out of the pack and names it in the side manifest, with its size and SHA-256', () => {
    const out = path.join(tmp, 'lazy.bin');
    const r = pack(out, ['--lazy', 'lift/idle/beta.bin']);
    expect(r.status, r.stderr).toBe(0);
    expect(packed(out)).toEqual(['seed/list.tsv', 'seed/lift/idle/alpha.bin']);
    const man = JSON.parse(fs.readFileSync(`${out}.manifest.json`, 'utf8'));
    expect(man.left_out).toEqual([
      { path: 'seed/lift/idle/beta.bin', host: 'lift/idle/beta.bin', size: beta.length, sha256: sha(beta) },
    ]);
    expect(man.files_checked_against_list_sha256).toBe(2);
  });

  it('refuses a --lazy file that the list does not name', () => {
    const r = pack(path.join(tmp, 'none.bin'), ['--lazy', 'lift/idle/gamma.bin']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('--lazy lift/idle/gamma.bin: not a host file of');
  });

  it('refuses a --lazy file whose bytes differ from the list', () => {
    const r = pack(path.join(tmp, 'mismatch.bin'), ['--lazy', 'lift/idle/beta.bin'], badTsv);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('SHA-256 mismatch');
  });
});

/** the bytes of one file of a SSSEEDP1 pack */
const unpacked = (file: string, name: string): Buffer => {
  const buf = fs.readFileSync(file);
  const n = buf.readUInt32LE(8);
  const f = (
    JSON.parse(buf.subarray(12, 12 + n).toString('utf8')) as { files: { path: string; offset: number; size: number }[] }
  ).files.find((x) => x.path === name);
  if (!f) throw new Error(`no ${name} in the pack`);
  return buf.subarray(12 + n + f.offset, 12 + n + f.offset + f.size);
};

// decision 0314 (L-127): the lazy install tree of pack-lazy-tree.mjs names its index in the seed list (the @lazy: row) and packs the index under the seed root
describe('pack-seed.mjs --lazy-tree (decision 0314)', () => {
  const mount = 'C:\\Program Files\\Image-Line\\FL Studio 21';
  const index = Buffer.from('FLVFSIX1 a stand-in index');
  const treeDir = path.join(tmp, 'vfs-tree');
  fs.mkdirSync(treeDir, { recursive: true });
  fs.writeFileSync(path.join(treeDir, 'index.bin'), index);
  fs.writeFileSync(
    path.join(treeDir, 'tree.json'),
    JSON.stringify({ schema: 1, mount, index: { sha256: sha(index), size: index.length }, chunks: 0 }),
  );
  const row = `C:\\Program Files\\Image-Line\\FL Studio 21\\\t@lazy:vfs/index.bin\t${sha(index)}\n`;

  it('appends the @lazy: row to the list it packs and packs the index as seed/vfs/index.bin', () => {
    const out = path.join(tmp, 'tree.bin');
    const r = pack(out, ['--lazy-tree', treeDir]);
    expect(r.status, r.stderr).toBe(0);
    expect(packed(out)).toEqual([
      'seed/list.tsv',
      'seed/lift/idle/alpha.bin',
      'seed/lift/idle/beta.bin',
      'seed/vfs/index.bin',
    ]);
    expect(unpacked(out, 'seed/list.tsv').toString('utf8')).toBe(list(sha(beta)) + row);
    expect(unpacked(out, 'seed/vfs/index.bin')).toEqual(index);
  });

  it('refuses a list with an @lazy: row when no --lazy-tree is given', () => {
    const lazyTsv = path.join(tmp, 'lazy-list.tsv');
    fs.writeFileSync(lazyTsv, list(sha(beta)) + row);
    const r = pack(path.join(tmp, 'no-tree.bin'), [], lazyTsv);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('needs --lazy-tree');
  });

  it('refuses a lazy tree whose index is not the one its tree.json names', () => {
    const badDir = path.join(tmp, 'bad-tree');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'index.bin'), Buffer.from('another index'));
    fs.writeFileSync(path.join(badDir, 'tree.json'), fs.readFileSync(path.join(treeDir, 'tree.json')));
    const r = pack(path.join(tmp, 'bad-tree.bin'), ['--lazy-tree', badDir]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('tree.json');
  });

  it('names the mount once: the list directory row of the mount is replaced by the @lazy: row (the real seed list shape)', () => {
    const mountRow = `${mount}\\\t-\t-\n`;
    const dataRow = `${mount}\\Data\\\t-\t-\n`;
    const shaped = path.join(tmp, 'shaped-list.tsv');
    fs.writeFileSync(shaped, `${mountRow}${dataRow}${list(sha(beta))}`);
    const out = path.join(tmp, 'shaped.bin');
    const r = pack(out, ['--lazy-tree', treeDir], shaped);
    expect(r.status, r.stderr).toBe(0);
    const text = unpacked(out, 'seed/shaped-list.tsv').toString('utf8');
    expect(text).toBe(`${dataRow}${list(sha(beta))}${row}`);
    expect(text.split('\n').filter((l) => l.startsWith(`${mount}\\\t`))).toEqual([row.trimEnd()]);
  });

  it('refuses a list that already names the mount with an @lazy: row, when a lazy tree is given too', () => {
    const named = path.join(tmp, 'named-list.tsv');
    fs.writeFileSync(named, list(sha(beta)) + row);
    const r = pack(path.join(tmp, 'named.bin'), ['--lazy-tree', treeDir], named);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('listed twice');
  });
});
