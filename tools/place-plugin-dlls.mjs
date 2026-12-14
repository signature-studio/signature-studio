#!/usr/bin/env node
// tools/place-plugin-dlls.mjs [--root DIR] [--strict] : 作業の抽出ツリー(lift/out-app/host)に無い、lift/plugins/<名前>/plugin.tsv・data.tsv の行の実物を、内蔵のプラグインの取り出し(lift/out-app/host-extra/plugins)から複写する。
// 置き先と綴りは app/scripts/extract-installer.mjs と同じ(app/scripts/lib/plugin-rows.mjs の pluginRows())。接頭辞内または .exe の sha256 不一致の置き先は検証済みソースで上書きし、源が無い行は missing、源の sha256 が行と違う行は mismatch として exit 1(C-04; 通常モードで host-extra/plugins 不在時のみ missing でも exit 0)。接頭辞外(Shared\...)の不一致は通常モードでは警告・skipped とし、--strict では mismatch(および接頭辞外の欠落や host-extra/plugins 不在)で exit 1。
// .exe の行(PluginManager.exe, ControlCreator.exe 等)は、lift/out-app/host-extra/resources(無ければ lift/out-app/host/resources)から SHA-256 検証済みソースを読み、lift/out-plugins/<key> と resources/<guest> の両方へ複写する(接頭辞の外でも置く)。
// 源が無い行は missing、源の sha256 が行と違う行は mismatch。接頭辞(ci/plugin-builtin-prefixes.txt)の外の DLL の行は skipped(ci/extract-dlls.tsv が扱う)。
// 標準出力に JSON の 1 行(placed・present・missing・mismatch は行の数)。標準エラーに、missing・mismatch・warning の行を 1 件ずつ。
// 終了コード: missing と mismatch が 0 なら 0。取り出しツリー(host-extra/plugins)が無い作業(内蔵のプラグインの作業でない)は、置けないが 0。
// guard/judge.sh が受け入れの前に呼ぶ。失敗しても判定は続き、受け入れの結果で通るかが決まる。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginExes, pluginRows } from '../app/scripts/lib/plugin-rows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'lift/out-app/host';
const EXTRA = 'lift/out-app/host-extra/plugins';
const EXTRA_RESOURCES = 'lift/out-app/host-extra/resources';
const INSTALL = 'C:\\Program Files\\Image-Line\\FL Studio 21\\';
const LAZY = '@lazy-file:';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const assertSafeGuest = (guest) => {
  if (guest.split('\\').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`unsafe guest path: ${guest}`);
  }
};

// 行: guest(インストール先の下の綴り)・sha(行の SHA-256)・targets(HOST の下の、置くべき先の全部)。DLL は取り出しの先と seed の先の 2 つ、Data は 1 つ。
// .exe の行は lift/out-plugins/<key> と resources/<guest> の 2 つ(from: resources。源は host-extra/resources を優先し、無ければ host/resources)
export function rowsOf(root) {
  const { extract, seed } = pluginRows(path.join(root, 'lift/plugins'));
  const extractHost = new Map(extract.map(([, h]) => [path.posix.basename(h), h]));
  const dlls = seed.map(([full, h, sha]) => {
    if (!full.startsWith(INSTALL)) throw new Error(`the guest path is not under the install folder: ${full}`);
    const guest = full.slice(INSTALL.length);
    assertSafeGuest(guest);
    if (h.startsWith(LAZY)) return { guest, sha, targets: [h.slice(LAZY.length)] };
    const key = path.posix.basename(h);
    if (!extractHost.has(key)) throw new Error(`no extraction row for ${key}`);
    return { guest, sha, targets: [h, extractHost.get(key)] };
  });
  const exes = pluginExes(path.join(root, 'lift/plugins')).map(({ host, guest, sha256 }) => {
    assertSafeGuest(guest);
    return {
      guest,
      sha: sha256,
      targets: [host, ['resources', ...guest.split('\\')].join('/')],
      from: 'resources',
    };
  });
  return [...dlls, ...exes];
}

// 行を置く。戻り値は行の数(placed・present・missing・mismatch・skipped)。log は 1 件ずつの標準エラー
export function placeRows(root, rows, log = (m) => console.error(m), { strict = false } = {}) {
  const host = path.join(root, HOST),
    extra = path.join(root, EXTRA),
    extraResources = path.join(root, EXTRA_RESOURCES);
  const list = fs.readFileSync(path.join(root, 'ci/plugin-builtin-prefixes.txt'), 'utf8').split(/\r\n|\r|\n/).filter((l) => l !== '').map((l) => l.toLowerCase());
  const builtin = (guest) => list.some((p) => (p.endsWith('\\') ? guest.toLowerCase().startsWith(p) : guest.toLowerCase() === p));
  const count = { placed: 0, present: 0, missing: 0, mismatch: 0, skipped: 0 };
  for (const { guest, sha, targets, from: where } of rows) {
    const stale = [];
    const absent = [];
    for (const t of targets) {
      const dst = path.join(host, t);
      if (!fs.existsSync(dst)) {
        absent.push(t);
      } else if (sha256(fs.readFileSync(dst)) !== sha) {
        stale.push(t);
      }
    }
    const need = [...absent, ...stale];
    if (need.length === 0) {
      count.present++;
      continue;
    }
    if (where !== 'resources' && !builtin(guest)) {
      if (strict && stale.length > 0) {
        count.mismatch++;
        log(`place-plugin-dlls: mismatch ${guest}(置き先の sha256 が行と違う)`);
      } else if (strict) {
        count.missing++;
        log(`place-plugin-dlls: missing ${guest}(接頭辞の外で置き先が無い)`);
      } else {
        if (stale.length > 0) log(`place-plugin-dlls: warning ${guest}(接頭辞の外で置き先の sha256 が行と違う)`);
        count.skipped++;
      }
      continue;
    }
    const parts = guest.split('\\');
    const extraRes = path.join(extraResources, ...parts);
    const from =
      where === 'resources'
        ? fs.existsSync(extraRes)
          ? extraRes
          : path.join(host, 'resources', ...parts)
        : path.join(extra, ...parts);
    if (!fs.existsSync(from)) {
      count.missing++;
      log(`place-plugin-dlls: missing ${guest}(取り出しの木に源が無い)`);
      continue;
    }
    const data = fs.readFileSync(from);
    if (sha256(data) !== sha) {
      count.mismatch++;
      log(`place-plugin-dlls: mismatch ${guest}(源の sha256 が行と違う)`);
      continue;
    }
    for (const t of need) {
      fs.mkdirSync(path.dirname(path.join(host, t)), { recursive: true });
      fs.writeFileSync(path.join(host, t), data);
    }
    for (const t of stale) log(`place-plugin-dlls: replaced stale ${t}(検証済み源で上書き)`);
    count.placed++;
  }
  return count;
}

function main(argv) {
  const i = argv.indexOf('--root');
  const strict = argv.includes('--strict');
  try {
    const root = path.resolve(i >= 0 ? argv[i + 1] : ROOT);
    const { skipped, ...count } = placeRows(root, rowsOf(root), undefined, { strict });
    console.log(JSON.stringify(count));
    if (skipped > 0) console.error(`place-plugin-dlls: skipped ${skipped}(接頭辞の外。ci/extract-dlls.tsv が扱う)`);
    const hasExtra = fs.existsSync(path.join(root, EXTRA));
    const ok = strict ? hasExtra && count.missing === 0 && count.mismatch === 0 : count.mismatch === 0 && (count.missing === 0 || !hasExtra);
    return ok ? 0 : 1;
  } catch (e) {
    console.error(`place-plugin-dlls: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
