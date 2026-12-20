#!/usr/bin/env node
// Issue #2342（PIN-14、#2245 の前半）: GPU（OpenGL・Direct3D 11）も .NET CLR も使わない内蔵プラグインの plugin.tsv を、入力表から生成する。Usage:
//   node tools/plugin-layout/gen-plugin-tsv.mjs <out dir>
// 入力: inputs/plugin-classes.tsv（DLL の判定）、inputs/plugin-hooks.tsv（hook 点の RVA）、inputs/plugin-hook-exceptions.tsv（hook の例外）、inputs/plugin-options.tsv（hook の token・args・omit の手調整）、inputs/vfx-deferred.tsv（GPU・CLR の基盤待ちの DLL）、lift/harness/hooks/sigengine-delphi-effect-hook-points.txt（既存の hook 点の 3 点）。
// 出力: <out dir>/<フォルダ名>/plugin.tsv。lift/plugins/<フォルダ名>/plugin.tsv と同じ形式（コメント 1 行・見出し・行）。ほかは書かない。<out dir> は無いか空のディレクトリでなければならない。
// 規則:
//   - フォルダは Plugins\Fruity\<種別>\<名前>\。Data の下の DLL は含めない。出力のフォルダに基盤待ちの DLL が 1 件でもあれば、そのフォルダは作らず skipped に理由を残す。
//   - 同じ名前の Effects と Generators のフォルダは 1 つにまとめる（patcher、#2075）。ただし SPLIT_BY_KIND の名前は種別ごとに分ける（fruity-wrapper、#1742）。
//   - 種別ごとに本体は 1 件。2 件あるときは、フォルダ名と同じ DLL を本体とし、残りを補助にする（vocodex の Sytrus、#1685）。
//   - hook: inputs/plugin-hooks.tsv に行があれば、その 3 点を rva: で書く。hook の要否が 既存 の行は、共有の hook 点ファイルの 3 点と一致しなければ失敗する。行が無ければ、hook の要否が 不要 のときだけ none。
//     要 または 既存 で行が無い DLL（本体も補助も）は、例外の表に none の行があるときだけ none と書く。例外の表の未計測の行は、フォルダを作らず skipped に残す（hook 点が決まるまで）。
//     例外の表は、要 または 既存 で行の無い、生成する DLL だけを指せる。ほかを指すと失敗させる（古い例外を残さない）。
//     inputs/plugin-options.tsv の hook 列が existing の DLL（既存・行あり）だけは、hook の token を existing と書く（共有の hook 点ファイルを使う）。空の列は既定の rva:。existing は既存以外と行の無い DLL には使えない。
//   - args と omit: inputs/plugin-options.tsv の行（guest 単位）の値。行が無ければ既定値（args は --pdata、omit は -）。表の行は、生成する DLL だけを指せる。
// 失敗（入力が矛盾する・表に無い hook 点がある）は終了コード 1、使い方の誤り（空でない出力先を含む）は 2。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREFIX = 'Plugins\\Fruity\\';
const KINDS = { Effects: 'effects', Generators: 'generators' };
const SPLIT_BY_KIND = new Set(['fruity-wrapper']);
const HOOK_KINDS = ['要', '既存', '不要'];
const NEEDS_HOOK = ['要', '既存'];
const HOOK_NONE = 'none';
const HOOK_EXISTING = 'existing';
const HOOK_PENDING = '未計測';
const EXCEPTION_MODES = [HOOK_NONE, HOOK_PENDING];
const SHARED_HOOK_FILE = 'lift/harness/hooks/sigengine-delphi-effect-hook-points.txt';
const COLUMNS = ['key', 'guest', 'role', 'sha256', 'size', 'hook', 'args', 'omit'];
const DEFAULT_ARGS = '--pdata';
const DEFAULT_OMIT = '-';
const HEX = /^0x[0-9a-f]+$/;

const slugOf = (name) => name.toLowerCase().replace(/ /g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
export const keyOf = (kind, folder, base) => `${KINDS[kind]}.${folder}.${base.toLowerCase().replace(/[^a-z0-9._]/g, '_')}`;
const stemSlugOf = (base) => slugOf(base.replace(/(_x64)?\.dll$/i, ''));
const rowsOf = (text) => text.replace(/\r\n/g, '\n').split('\n').slice(1).filter((l) => l !== '').map((l) => l.split('\t'));
const sharedRvasOf = (text) => text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.startsWith('rva:')).map((l) => l.slice(4).split(/\s/)[0]);

// tables: { classes, hooks, deferred, exceptions, options, shared } の本文（shared は共有の hook 点ファイル）。戻り値は { folders: Map<フォルダ名, plugin.tsv の本文>, skipped: [{ folder, reason }] }。
export function generate({ classes, hooks, deferred, exceptions, options, shared }) {
  const classRows = rowsOf(classes);
  const dlls = [];
  const classPaths = new Set();
  for (const f of classRows) {
    const [path, size, sha, kind, role, , , cls] = f;
    if (f.length < 10 || !path.startsWith(PREFIX)) throw new Error(`a row is not a Plugins\\Fruity DLL: ${path}`);
    if (!(kind in KINDS)) throw new Error(`${path}: kind ${kind} is not Effects or Generators`);
    if (role !== '本体' && role !== '補助') throw new Error(`${path}: role ${role}`);
    if (!HOOK_KINDS.includes(cls)) throw new Error(`${path}: hook の要否 ${cls}`);
    if (classPaths.has(path)) throw new Error(`${path}: a DLL is listed twice`);
    classPaths.add(path);
    const parts = path.split('\\');
    if (parts[4] === 'Data') continue;
    dlls.push({ path, size, sha, kind, role, cls, base: parts[parts.length - 1], folder: slugOf(parts[3]), kindFolder: parts.slice(0, 4).join('\\') });
  }
  const clsOf = new Map(classRows.map((f) => [f[0], f[7]]));
  const deferredPaths = new Set();
  for (const f of rowsOf(deferred)) {
    if (!classPaths.has(f[0])) throw new Error(`${f[0]}: a row of inputs/vfx-deferred.tsv is not a row of inputs/plugin-classes.tsv`);
    deferredPaths.add(f[0]);
  }
  const sharedRvas = sharedRvasOf(shared);
  if (sharedRvas.length !== 3) throw new Error(`${SHARED_HOOK_FILE}: want three rva: lines, found ${sharedRvas.length}`);
  const hookRows = new Map();
  for (const [path, ...columns] of rowsOf(hooks)) {
    if (hookRows.has(path)) throw new Error(`${path}: a hook row is listed twice`);
    const rvas = columns.slice(0, 3);
    if (rvas.length !== 3 || !rvas.every((v) => HEX.test(v))) throw new Error(`${path}: the hook points are not three hex RVAs`);
    if (path.startsWith(PREFIX) && !classPaths.has(path)) throw new Error(`${path}: a row of inputs/plugin-hooks.tsv is not a row of inputs/plugin-classes.tsv`);
    if (clsOf.get(path) === '既存' && rvas.join(',') !== sharedRvas.join(',')) throw new Error(`${path}: the hook points of 既存 are ${rvas.join(',')}, but ${SHARED_HOOK_FILE} has ${sharedRvas.join(',')}`);
    hookRows.set(path, `rva:${rvas.join(',')}`);
  }
  const exceptionRows = new Map();
  for (const [path, mode, reason] of rowsOf(exceptions)) {
    if (exceptionRows.has(path)) throw new Error(`${path}: an exception is listed twice`);
    if (!EXCEPTION_MODES.includes(mode)) throw new Error(`${path}: exception ${mode} is not ${HOOK_NONE} or ${HOOK_PENDING}`);
    if (!reason) throw new Error(`${path}: an exception has no reason`);
    exceptionRows.set(path, mode);
  }
  for (const [path, mode] of exceptionRows) {
    const d = dlls.find((x) => x.path === path);
    if (!d) throw new Error(`${path}: an exception is not a generated DLL (a Data DLL, or not in inputs/plugin-classes.tsv)`);
    if (!NEEDS_HOOK.includes(d.cls)) throw new Error(`${path}: an exception (${mode}), but its hook の要否 is ${d.cls}`);
    if (hookRows.has(path)) throw new Error(`${path}: an exception (${mode}), but inputs/plugin-hooks.tsv has a row for it`);
  }
  const optionRows = new Map();
  for (const [path, hook, args, omit, reason] of rowsOf(options)) {
    if (optionRows.has(path)) throw new Error(`${path}: an option row is listed twice`);
    if (!dlls.some((d) => d.path === path)) throw new Error(`${path}: an option row is not a generated DLL (inputs/plugin-options.tsv)`);
    if (hook !== '' && hook !== HOOK_EXISTING) throw new Error(`${path}: hook token ${hook} is not empty (rva:) or ${HOOK_EXISTING}`);
    if (!args) throw new Error(`${path}: an option row has no args`);
    if (omit !== DEFAULT_OMIT && !HEX.test(omit ?? '')) throw new Error(`${path}: omit ${omit} is not ${DEFAULT_OMIT} or a hex RVA`);
    if (!reason) throw new Error(`${path}: an option row has no reason`);
    optionRows.set(path, { hook, args, omit });
  }

  const kindFolders = new Map();
  for (const d of dlls) {
    if (!kindFolders.has(d.kindFolder)) kindFolders.set(d.kindFolder, { kind: d.kind, folder: d.folder, dlls: [] });
    kindFolders.get(d.kindFolder).dlls.push(d);
  }
  const groups = new Map();
  for (const kf of kindFolders.values()) {
    if (!groups.has(kf.folder)) groups.set(kf.folder, []);
    groups.get(kf.folder).push(kf);
  }

  const byName = new Map();
  for (const [slug, group] of groups) {
    const kinds = new Set(group.map((g) => g.kind));
    if (kinds.size !== group.length) throw new Error(`${slug}: two folders of one kind have this name`);
    const split = SPLIT_BY_KIND.has(slug);
    if (split && kinds.size < 2) throw new Error(`${slug}: SPLIT_BY_KIND, but the folder has one kind`);
    for (const g of group) {
      const name = split ? `${slug}-${KINDS[g.kind]}` : slug;
      if (!byName.has(name)) byName.set(name, { folder: slug, dlls: [] });
      byName.get(name).dlls.push(...g.dlls);
    }
  }
  const folders = new Map();
  const skipped = [];
  for (const [name, entry] of byName) {
    if (entry.dlls.some((d) => deferredPaths.has(d.path))) {
      skipped.push({ folder: name, reason: 'GPU or CLR basis (inputs/vfx-deferred.tsv)' });
    } else if (entry.dlls.some((d) => exceptionRows.get(d.path) === HOOK_PENDING)) {
      skipped.push({ folder: name, reason: `hook 点が未計測 (inputs/plugin-hook-exceptions.tsv: ${HOOK_PENDING})` });
    } else {
      folders.set(name, entry);
    }
  }

  const texts = new Map();
  for (const [name, entry] of folders) {
    const roles = new Map();
    for (const d of entry.dlls) roles.set(d.path, d.role);
    for (const kind of new Set(entry.dlls.map((d) => d.kind))) {
      const mains = entry.dlls.filter((d) => d.kind === kind && d.role === '本体');
      const keep = mains.length > 1 ? mains.filter((d) => stemSlugOf(d.base) === entry.folder) : mains;
      if (keep.length !== 1) throw new Error(`${name}: ${keep.length} 本体 in ${kind}, want one`);
      for (const d of mains) roles.set(d.path, d === keep[0] ? '本体' : '補助');
    }
    const lines = ['# 生成: tools/plugin-layout/gen-plugin-tsv.mjs（inputs/plugin-classes.tsv・inputs/plugin-hooks.tsv・inputs/plugin-options.tsv）。手で直さない。', COLUMNS.join('\t')];
    const ordered = entry.dlls.slice().sort((a, b) => (roles.get(a.path) === '本体' ? 0 : 1) - (roles.get(b.path) === '本体' ? 0 : 1));
    for (const d of ordered) {
      const role = roles.get(d.path);
      const { hook: token, args, omit } = optionRows.get(d.path) ?? { hook: '', args: DEFAULT_ARGS, omit: DEFAULT_OMIT };
      lines.push([keyOf(d.kind, name, d.base), d.path, role, d.sha, d.size, hookOf(d, role, hookRows, exceptionRows, token), args, omit].join('\t'));
    }
    texts.set(name, lines.join('\n') + '\n');
  }
  return { folders: texts, skipped };
}

function hookOf(d, role, hookRows, exceptionRows, token) {
  if (token === HOOK_EXISTING) {
    if (d.cls !== '既存' || !hookRows.has(d.path)) throw new Error(`${d.path}: hook token ${HOOK_EXISTING} needs a 既存 class and a row in inputs/plugin-hooks.tsv (${role})`);
    return HOOK_EXISTING;
  }
  const row = hookRows.get(d.path);
  if (row) return row;
  if (exceptionRows.get(d.path) === HOOK_NONE || d.cls === '不要') return HOOK_NONE;
  throw new Error(`${d.path}: ${role} の hook の要否は ${d.cls}, but inputs/plugin-hooks.tsv has no row for it and inputs/plugin-hook-exceptions.tsv has no ${HOOK_NONE} row for it`);
}

function main() {
  if (process.argv.length !== 3 || !process.argv[2]) {
    process.stderr.write('usage: node tools/plugin-layout/gen-plugin-tsv.mjs <out dir>\n');
    process.exit(2);
  }
  const out = resolve(process.argv[2]);
  const plugins = join(ROOT, 'lift', 'plugins');
  if (out === plugins || out.startsWith(plugins + sep)) {
    process.stderr.write('gen-plugin-tsv: the out dir must not be lift/plugins (the generated files are not committed there)\n');
    process.exit(2);
  }
  if (existsSync(out) && (!statSync(out).isDirectory() || readdirSync(out).length > 0)) {
    process.stderr.write('gen-plugin-tsv: the out dir must not exist, or must be an empty directory (the folders of an earlier run would stay in it)\n');
    process.exit(2);
  }
  const read = (name) => readFileSync(join(ROOT, 'inputs', name), 'utf8');
  let result;
  try {
    result = generate({ classes: read('plugin-classes.tsv'), hooks: read('plugin-hooks.tsv'), deferred: read('vfx-deferred.tsv'), exceptions: read('plugin-hook-exceptions.tsv'), options: read('plugin-options.tsv'), shared: readFileSync(join(ROOT, SHARED_HOOK_FILE), 'utf8') });
  } catch (e) {
    process.stderr.write(`gen-plugin-tsv: ${e.message}\n`);
    process.exit(1);
  }
  let rows = 0;
  for (const [name, text] of result.folders) {
    mkdirSync(join(out, name), { recursive: true });
    writeFileSync(join(out, name, 'plugin.tsv'), text);
    rows += text.split('\n').filter((l) => l !== '' && !l.startsWith('#')).length - 1;
  }
  process.stdout.write(`gen-plugin-tsv: ${result.folders.size} folders, ${rows} DLL rows, ${result.skipped.length} folders left out (${result.skipped.map((s) => s.folder).join(', ')})\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
