#!/usr/bin/env node
// The operation tree of the UI (Issue #2519): the menus with their sub-menus, the top bar, the windows with their right-click menus and the keys' drop-downs, and the
// settings window's pages, as one tree. A node is a group (root, menu, submenu, toolbar, window, context-menu, dialog) or an action (an operation, always a leaf).
// An action names in its `feature` cell the feature row (tools/e2e/features) that tests it. The tree is kept apart from features/ because coverage.mjs counts every
// features/*.tsv row in the E2E coverage ratio (judge-coverage.jq); a tree row there would change that gate.
// Usage:
//   node tools/e2e/op-tree.mjs [--check] [--tree FILE] [--features DIR] [--scenarios DIR] [--json]
//   node tools/e2e/op-tree.mjs --generate [--out FILE] [--features DIR] [--scenarios DIR]
//   node tools/e2e/op-tree.mjs --crawl [--out FILE] [--budget 40m]   (live: needs tools/e2e/node_modules, Chromium and lift/out-app/bundle; see runCrawl)
// --check is fail-closed (exit 1, each error on stderr): a duplicate ID, a broken reference (a parent, a feature or a scenario's cover that is not in the tables), a cycle,
// a depth over MAX_DEPTH, an empty group (a group with no operation under it), an action with children, a feature on a group, an operation of TREE_TABLES that no action
// names (an incomplete tree), or a bad kind, nameSource, cell count or header. Exit 2: a usage error.
// Coverage is read from the declarations only (read-only): an action is covered when a scenario that lists its feature in `covers` has no expectFail mark (null);
// it is an expectFail when only marked scenarios list it; otherwise it is uncovered. The ratio is covered / (operations - expectFail): an expectFail is neither
// a passing cover nor in the passing denominator (strict coverage, Issue #2519).
// --generate writes the tree of the current UI from features/generated (menus, topbar, windows, settings) and features/menus.tsv (the menu sub-items), then checks it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawlTreeRows } from './crawl-rules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TREE = path.join(here, 'operation-tree.tsv');
const DEFAULT_FEATURES = path.join(here, 'features');
const DEFAULT_SCENARIOS = path.join(here, 'scenarios');

export const TREE_HEAD = ['id', 'parent', 'kind', 'name', 'feature', 'source', 'how', 'nameSource'];
export const KINDS = ['root', 'menu', 'submenu', 'toolbar', 'window', 'context-menu', 'dialog', 'action'];
export const NAME_SOURCES = ['memory', 'index'];
export const MAX_DEPTH = 8;
/** the feature tables whose rows are the UI operations of the tree (by file name, hand-written or generated); the other tables are not in the tree */
export const TREE_TABLES = ['menus', 'topbar', 'windows', 'settings'];
/** the names of the window groups of the hand-written window rows (windows/<group>/<operation>) */
const WINDOW_GROUP_NAMES = {
  browser: 'Browser',
  event: 'Event editor',
  mixer: 'Mixer',
  op: 'Any window',
  piano: 'Piano roll',
  playlist: 'Playlist',
  plugin: 'Plugin picker',
  project: 'Project picker',
  rack: 'Channel rack',
  step: 'Step sequencer',
};
const ROOT = 'root';
const PATH_ID_RE = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/;

class UsageError extends Error {}

/** a path segment made from a text: lower case, each run of other characters becomes one hyphen (`Input / output` -> `input-output`) */
export function segment(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** the normalized path ID (trimmed, lower case, no trailing slash), or null when it is not a path of segments */
export function normalizePathId(raw) {
  const id = String(raw ?? '').trim().toLowerCase().replace(/\/+$/, '');
  return PATH_ID_RE.test(id) ? id : null;
}

/** the rows of a TSV text with a header line (blank and `#` lines are skipped), as objects */
export function tableRows(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length === 0) return [];
  const head = lines[0].split('\t');
  return lines.slice(1).map((l) => {
    const cells = l.split('\t');
    return Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']));
  });
}

/** the rows of the tree's TSV text: { rows, errors }. The header must be TREE_HEAD; a row of another cell count is an error (its line number is given) */
export function parseTree(text) {
  const errors = [];
  const rows = [];
  let head = null;
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (line.length === 0 || line.startsWith('#')) return;
    const cells = line.split('\t');
    if (head === null) {
      head = cells;
      if (head.join('\t') !== TREE_HEAD.join('\t')) errors.push(`the header is ${JSON.stringify(head.join('\t'))}, want ${JSON.stringify(TREE_HEAD.join('\t'))}`);
      return;
    }
    if (cells.length !== TREE_HEAD.length) {
      errors.push(`line ${i + 1}: ${cells.length} cells, want ${TREE_HEAD.length}`);
      return;
    }
    rows.push({ line: i + 1, ...Object.fromEntries(TREE_HEAD.map((h, j) => [h, cells[j]])) });
  });
  if (head === null) errors.push('the tree has no header line');
  return { rows, errors };
}

/** the TSV text of the tree rows (the header line first; tabs and line breaks in a cell become spaces) */
export function serializeTree(rows) {
  const line = (r) => TREE_HEAD.map((k) => String(r[k] ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t');
  return `${TREE_HEAD.join('\t')}\n${rows.map(line).join('\n')}\n`;
}

function listTsv(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.tsv')).sort();
}

/**
 * the feature IDs of the feature tables: the <area>.tsv files of the features directory and of generated/. A duplicate ID is an error.
 * operations: the IDs of the tables of TREE_TABLES (the hand-written and the generated ones); every such operation must be named by a tree action.
 */
export function readFeatureIds(dir) {
  const files = listTsv(dir).map((f) => path.join(dir, f));
  const gen = path.join(dir, 'generated');
  if (fs.existsSync(gen)) files.push(...listTsv(gen).map((f) => path.join(gen, f)));
  const ids = new Set();
  const operations = new Set();
  const errors = [];
  for (const file of files) {
    const table = path.basename(file, '.tsv');
    for (const r of tableRows(fs.readFileSync(file, 'utf8'))) {
      if (!r.id) {
        errors.push(`${path.basename(file)}: a row with no id`);
        continue;
      }
      if (ids.has(r.id)) errors.push(`duplicate feature ID ${r.id} (in ${path.basename(file)})`);
      ids.add(r.id);
      if (TREE_TABLES.includes(table)) operations.add(r.id);
    }
  }
  return { ids, operations, errors };
}

/** a scenario file's declarations: its ID, the features its `covers` lists, and whether its expectFail is marked (anything but null) */
export function scenarioOf(file, rel) {
  const src = fs.readFileSync(file, 'utf8');
  const id = /\bid\s*:\s*['"]([^'"]+)['"]/.exec(src);
  const cov = /\bcovers\s*:\s*\[([^\]]*)\]/.exec(src);
  const ef = /\bexpectFail\s*:\s*([^,\n]*)/.exec(src);
  const mark = ef ? ef[1].replace(/\/\/.*$/, '').trim() : '';
  return {
    file: rel,
    id: id ? id[1] : rel,
    covers: cov ? [...cov[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]) : [],
    marked: mark !== '' && mark !== 'null' && mark !== 'undefined',
  };
}

/** the scenarios under dir (the files whose names start with `_` are helpers, not scenarios) */
export function readScenarios(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.mjs') && !e.name.startsWith('_')) out.push(scenarioOf(p, path.relative(dir, p).split(path.sep).join('/')));
    }
  };
  walk(dir);
  return out;
}

const round = (v) => Math.round(v * 10000) / 10000;
/** the strict coverage: covered over the operations that are not an expectFail (0 when there are none) */
const ratioOf = (t) => (t.leaves - t.expectFail > 0 ? round(t.covered / (t.leaves - t.expectFail)) : 0);

/**
 * The checks and the counts of a tree. rows: parseTree().rows; features: the Set of feature IDs; scenarios: readScenarios(); operations: the Set of the
 * UI operations' feature IDs (readFeatureIds), each of which must be named by a tree action. Returns
 * { errors, nodes, leaves, covered, expectFail, uncovered, ratio, unknownCovers, subtrees } where subtrees has every group (in tree order) with its leaves under it.
 */
export function checkTree({ rows, features, scenarios, operations = new Set() }) {
  const errors = [];
  const nodes = new Map();
  for (const r of rows) {
    const at = `line ${r.line}`;
    const id = normalizePathId(r.id);
    if (id === null) {
      errors.push(`${at}: the ID ${JSON.stringify(r.id)} is not a normalized path ID`);
      continue;
    }
    if (nodes.has(id)) {
      errors.push(`duplicate ID ${id} (lines ${nodes.get(id).line} and ${r.line})`);
      continue;
    }
    if (!KINDS.includes(r.kind)) errors.push(`${at}: ${id}: the kind ${JSON.stringify(r.kind)} is not one of ${KINDS.join(', ')}`);
    if (r.name.trim() === '') errors.push(`${at}: ${id}: the name is empty`);
    if (!NAME_SOURCES.includes(r.nameSource)) errors.push(`${at}: ${id}: nameSource ${JSON.stringify(r.nameSource)} is not one of ${NAME_SOURCES.join(', ')}`);
    nodes.set(id, { ...r, id, parent: normalizePathId(r.parent) ?? r.parent.trim(), feature: r.feature.trim(), line: r.line, depth: 0 });
  }
  if (!nodes.has(ROOT) || nodes.get(ROOT).kind !== 'root') errors.push(`the tree has no ${ROOT} node of kind root`);
  for (const n of nodes.values()) {
    if (n.kind === 'root' && n.id !== ROOT) errors.push(`${n.id}: only ${ROOT} may be of kind root`);
    if (n.id === ROOT) {
      if (n.parent !== '') errors.push(`${ROOT} has a parent (${n.parent})`);
      continue;
    }
    if (n.parent === '') errors.push(`line ${n.line}: ${n.id}: no parent`);
    else if (!nodes.has(n.parent)) errors.push(`line ${n.line}: ${n.id}: the parent ${n.parent} is not in the tree (broken reference)`);
  }
  for (const n of nodes.values()) {
    const seen = new Set([n.id]);
    let cur = n;
    while (cur.id !== ROOT && nodes.has(cur.parent)) {
      cur = nodes.get(cur.parent);
      n.depth++;
      if (seen.has(cur.id)) {
        errors.push(`${n.id}: a cycle through ${cur.id}`);
        break;
      }
      seen.add(cur.id);
      if (n.depth > MAX_DEPTH) {
        errors.push(`${n.id}: deeper than ${MAX_DEPTH} levels`);
        break;
      }
    }
  }
  const children = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const n of nodes.values()) if (n.id !== ROOT && children.has(n.parent)) children.get(n.parent).push(n.id);
  for (const n of nodes.values()) {
    const kids = children.get(n.id);
    if (n.kind === 'action' && kids.length > 0) errors.push(`${n.id}: an action has ${kids.length} children`);
    if (n.kind !== 'action' && KINDS.includes(n.kind) && kids.length === 0) errors.push(`${n.id}: empty subtree (a ${n.kind} with no operation under it)`);
    if (n.feature !== '' && n.kind !== 'action') errors.push(`${n.id}: a feature on a ${n.kind} (only an action names a feature)`);
    if (n.kind === 'action' && n.feature !== '' && !features.has(n.feature)) errors.push(`${n.id}: the feature ${n.feature} is not in the feature tables (broken reference)`);
  }
  const named = new Set([...nodes.values()].filter((n) => n.kind === 'action').map((n) => n.feature));
  for (const op of [...operations].sort()) if (!named.has(op)) errors.push(`${op}: a UI operation of the feature tables with no tree action (the tree is incomplete)`);
  const passed = new Set();
  const marked = new Set();
  let unknownCovers = 0;
  for (const s of scenarios) {
    for (const c of s.covers) {
      if (!features.has(c)) {
        unknownCovers++;
        errors.push(`scenario ${s.id} (${s.file}): covers ${c}, which is not in the feature tables (broken reference)`);
      } else if (s.marked) marked.add(c);
      else passed.add(c);
    }
  }
  const statusOf = (n) => (n.feature !== '' && passed.has(n.feature) ? 'covered' : n.feature !== '' && marked.has(n.feature) ? 'expectFail' : 'uncovered');
  const under = (id) => {
    const out = [];
    const seen = new Set();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (nodes.get(cur).kind === 'action') out.push(cur);
      else stack.push(...children.get(cur));
    }
    return out;
  };
  const tally = (ids) => {
    const t = { leaves: ids.length, covered: 0, expectFail: 0, uncovered: 0 };
    for (const id of ids) t[statusOf(nodes.get(id))]++;
    return t;
  };
  const subtrees = [...nodes.values()]
    .filter((n) => n.kind !== 'action' && children.get(n.id).length > 0)
    .map((n) => {
      const t = tally(under(n.id));
      return { id: n.id, kind: n.kind, depth: n.depth, ...t, ratio: ratioOf(t) };
    });
  const total = tally([...nodes.values()].filter((n) => n.kind === 'action').map((n) => n.id));
  return {
    errors,
    nodes: nodes.size,
    leaves: total.leaves,
    covered: total.covered,
    expectFail: total.expectFail,
    uncovered: total.uncovered,
    ratio: ratioOf(total),
    unknownCovers,
    subtrees,
  };
}

/**
 * The rows of the current UI's tree. tables: the rows of features/generated/menus.tsv (menu and item kinds), of features/menus.tsv (the hand-written sub-items,
 * `File > #2 > #1`), of generated/topbar.tsv, generated/windows.tsv and generated/settings.tsv; and the hand-written rows of features/topbar.tsv (under the top bar
 * part they name), features/windows.tsv (under the window group they name) and features/settings.tsv (under the page they name). A node that holds no operation
 * becomes an action (its feature is its row). An operation that also has sub-items is kept as the action `<id>/open` under the group.
 */
export function generateTree({ menuRows, subItemRows, topbarRows, windowRows, settingsRows, handTopbarRows, handWindowRows, handSettingsRows }) {
  const nodes = new Map();
  const put = (id, f) => {
    if (!nodes.has(id)) nodes.set(id, { id, parent: '', kind: f.kind ?? 'action', name: '', fid: '', source: '', how: '', nameSource: 'index', feature: '' });
    const n = nodes.get(id);
    for (const k of ['parent', 'name', 'fid', 'source', 'how', 'nameSource']) if (f[k]) n[k] = f[k];
    return n;
  };
  const addLeaf = (id, f) => {
    if (nodes.has(id)) throw new Error(`${f.fid}: its node ${id} is already in the tree`);
    put(id, f);
  };
  put(ROOT, { kind: 'root', name: 'FL main form' });
  for (const m of menuRows.filter((r) => r.kind === 'menu')) put(`menu/${segment(m.name)}`, { parent: ROOT, kind: 'menu', name: m.name, fid: m.id, source: m.source, how: m.how, nameSource: m.nameSource });
  const addItem = (row) => {
    const parts = row.name.split(' > ');
    const segs = [segment(parts[0]), ...parts.slice(1).map((p) => segment(p.replace(/^#/, '')))];
    let parent = ROOT;
    segs.forEach((seg, k) => {
      const id = k === 0 ? `menu/${seg}` : `${parent}/${seg}`;
      const last = k === segs.length - 1;
      put(id, { parent: k === 0 ? ROOT : parent, kind: last ? 'action' : 'submenu', name: parts.slice(0, k + 1).join(' > '), fid: last ? row.id : '', source: last ? row.source : '', how: last ? row.how : '', nameSource: row.nameSource });
      parent = id;
    });
  };
  for (const r of menuRows.filter((x) => x.kind === 'item')) addItem(r);
  for (const r of subItemRows) addItem(r);
  if (topbarRows.length) put('topbar', { parent: ROOT, kind: 'toolbar', name: 'Top bar (under the main form)' });
  const lidRow = new Map();
  for (const t of topbarRows) {
    const m = /^lid (\d+)/.exec(t.source);
    if (m) lidRow.set(m[1], t);
  }
  const idOf = new Map();
  const topbarNode = (t, depth = 0) => {
    if (idOf.has(t.id)) return idOf.get(t.id);
    if (depth > 16) throw new Error(`the top bar parents of ${t.id} are too deep`);
    const p = /parent lid (\d+)/.exec(t.source);
    const pr = p ? lidRow.get(p[1]) : undefined;
    const parent = pr && pr !== t ? topbarNode(pr, depth + 1) : 'topbar';
    const id = `${parent}/${t.id.split('/').pop()}`;
    idOf.set(t.id, id);
    put(id, { parent, kind: 'toolbar', name: t.name, fid: t.id, source: t.source, how: t.how, nameSource: t.nameSource });
    return id;
  };
  for (const t of topbarRows) topbarNode(t);
  for (const h of handTopbarRows) {
    const slug = h.id.split('/').slice(2).join('/');
    const part = idOf.get(`topbar/part/${slug}`);
    const parent = part ?? 'topbar';
    addLeaf(part ? `${part}/${h.kind}` : `${parent}/${h.kind}/${slug}`, { parent, kind: 'action', name: h.name, fid: h.id, source: 'features/topbar.tsv', how: h.how, nameSource: 'index' });
  }
  for (const w of windowRows) {
    const x = w.id.split('/').pop();
    const leaf = (parent, name) => put(`${parent}/open`, { parent, kind: 'action', name: name ?? w.name, fid: w.id, source: w.source, how: w.how, nameSource: w.nameSource });
    if (w.id.startsWith('windows/popup/right-click-')) {
      const id = `context-menu/${x.slice('right-click-'.length)}`;
      put(id, { parent: ROOT, kind: 'context-menu', name: w.name.replace(/^right-click /, '') });
      leaf(id);
    } else if (w.id.startsWith('windows/popup/key-')) {
      put(`key/${x.slice('key-'.length)}`, { parent: ROOT, kind: 'action', name: w.name, fid: w.id, source: w.source, how: w.how, nameSource: w.nameSource });
    } else if (w.id.startsWith('windows/window/')) {
      const id = `window/${x}`;
      put(id, { parent: ROOT, kind: 'window', name: w.name });
      leaf(id);
    } else if (w.id.startsWith('windows/child/')) {
      put('window/browser', { parent: ROOT, kind: 'window', name: 'Browser' });
      put(`window/browser/${x}`, { parent: 'window/browser', kind: 'action', name: w.name, fid: w.id, source: w.source, how: w.how, nameSource: w.nameSource });
    } else throw new Error(`windows: ${w.id} is not a known kind of row`);
  }
  for (const w of handWindowRows) {
    const group = w.id.split('/')[1];
    if (!Object.hasOwn(WINDOW_GROUP_NAMES, group)) throw new Error(`${w.id}: the window group ${group} has no name (WINDOW_GROUP_NAMES)`);
    const win = `window/${group}`;
    put(win, { parent: ROOT, kind: 'window', name: WINDOW_GROUP_NAMES[group] });
    addLeaf(`${win}/${w.id.split('/').slice(2).join('/')}`, { parent: win, kind: 'action', name: w.name, fid: w.id, source: 'features/windows.tsv', how: w.how, nameSource: 'index' });
  }
  if (settingsRows.length) put('window/settings', { parent: ROOT, kind: 'window', name: 'Settings window (F10)' });
  const pageOf = new Map();
  for (const s of settingsRows.filter((r) => r.kind === 'page')) {
    const id = `window/settings/${s.id.split('/').pop()}`;
    pageOf.set(s.name, id);
    put(id, { parent: 'window/settings', kind: 'submenu', name: s.name, fid: s.id, source: s.source, how: s.how, nameSource: s.nameSource });
  }
  for (const s of settingsRows.filter((r) => r.kind !== 'page')) {
    const m = /under the page lid \d+ \((.*)\), at /.exec(s.how);
    const parent = (m && pageOf.get(m[1])) || 'window/settings';
    const id = s.kind === 'selector' && parent === 'window/settings' ? `${parent}/page-tabs` : `${parent}/${s.kind}/${s.id.split('/').slice(2).join('/')}`;
    put(id, { parent, kind: 'action', name: s.name, fid: s.id, source: s.source, how: s.how, nameSource: s.nameSource });
  }
  for (const s of handSettingsRows) {
    const m = /\(([^()>]+?) > [^()]*\)/.exec(s.name);
    const parent = (m && pageOf.get(m[1].trim())) || 'window/settings';
    addLeaf(`${parent}/${s.kind}/${s.id.split('/').slice(2).join('/')}`, { parent, kind: 'action', name: s.name, fid: s.id, source: 'features/settings.tsv', how: s.how, nameSource: 'index' });
  }
  const parents = new Set([...nodes.values()].map((n) => n.parent));
  const out = [];
  for (const n of nodes.values()) {
    if (n.id === ROOT) {
      out.push({ id: n.id, parent: '', kind: 'root', name: n.name, feature: '', source: '', how: '', nameSource: n.nameSource });
      continue;
    }
    if (!parents.has(n.id)) {
      out.push({ id: n.id, parent: n.parent, kind: 'action', name: n.name, feature: n.fid, source: n.source, how: n.how, nameSource: n.nameSource });
      continue;
    }
    out.push({ id: n.id, parent: n.parent, kind: n.kind === 'action' ? 'submenu' : n.kind, name: n.name, feature: '', source: n.source, how: n.how, nameSource: n.nameSource });
    if (n.fid) {
      const open = `${n.id}/open`;
      if (nodes.has(open)) throw new Error(`${n.fid}: ${n.id} has sub-items, and its own operation's node ${open} is taken`);
      out.push({ id: open, parent: n.id, kind: 'action', name: n.name, feature: n.fid, source: n.source, how: n.how, nameSource: n.nameSource });
    }
  }
  return out;
}

function parseArgs(argv) {
  const a = { mode: 'check', tree: DEFAULT_TREE, features: DEFAULT_FEATURES, scenarios: DEFAULT_SCENARIOS, out: null, json: false, budget: '40m' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--check') a.mode = 'check';
    else if (t === '--generate') a.mode = 'generate';
    else if (t === '--crawl') a.mode = 'crawl';
    else if (t === '--json') a.json = true;
    else if (t === '--budget' && argv[i + 1] !== undefined) a.budget = argv[++i];
    else if (['--tree', '--features', '--scenarios', '--out'].includes(t) && argv[i + 1] !== undefined) a[t.slice(2)] = path.resolve(argv[++i]);
    else throw new UsageError(`bad argument ${t}`);
  }
  return a;
}

function runCheck(a) {
  const { rows, errors: parseErrors } = parseTree(fs.readFileSync(a.tree, 'utf8'));
  const { ids, operations, errors: featureErrors } = readFeatureIds(a.features);
  const scenarios = readScenarios(a.scenarios);
  const result = checkTree({ rows, features: ids, scenarios, operations });
  const errors = [...parseErrors, ...featureErrors, ...result.errors];
  const summary = { ...result, errors, features: ids.size, scenarios: scenarios.length };
  if (a.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    process.stdout.write(`op-tree: ${result.nodes} nodes, ${result.leaves} operations: covered ${result.covered} (ratio ${result.ratio}), expectFail ${result.expectFail}, uncovered ${result.uncovered}\n`);
    for (const s of result.subtrees.filter((t) => t.depth === 1)) process.stdout.write(`  ${s.id} (${s.kind}): ${s.leaves} operations, covered ${s.covered}, expectFail ${s.expectFail}, uncovered ${s.uncovered}, ratio ${s.ratio}\n`);
  }
  for (const e of errors) process.stderr.write(`op-tree: ERROR: ${e}\n`);
  return errors.length === 0 ? 0 : 1;
}

function runGenerate(a) {
  const gen = (f) => tableRows(fs.readFileSync(path.join(a.features, 'generated', f), 'utf8'));
  const hand = (f) => tableRows(fs.readFileSync(path.join(a.features, f), 'utf8'));
  const tree = generateTree({
    menuRows: gen('menus.tsv'),
    subItemRows: hand('menus.tsv').map((r) => ({ ...r, source: '', nameSource: 'index' })),
    topbarRows: gen('topbar.tsv'),
    windowRows: gen('windows.tsv'),
    settingsRows: gen('settings.tsv'),
    handTopbarRows: hand('topbar.tsv'),
    handWindowRows: hand('windows.tsv'),
    handSettingsRows: hand('settings.tsv'),
  });
  const text = serializeTree(tree);
  const { ids, operations, errors: featureErrors } = readFeatureIds(a.features);
  const check = checkTree({ rows: parseTree(text).rows, features: ids, scenarios: readScenarios(a.scenarios), operations });
  const errors = [...featureErrors, ...check.errors];
  for (const e of errors) process.stderr.write(`op-tree: ERROR: ${e}\n`);
  if (errors.length) return 1;
  const out = a.out ?? DEFAULT_TREE;
  fs.writeFileSync(out, text);
  process.stderr.write(`op-tree: wrote ${tree.length} rows (${check.leaves} operations) to ${path.relative(process.cwd(), out)}\n`);
  return 0;
}

/**
 * the live crawl (Issue #2519): the FL of the bundle (lift/out-app, the inventory's delivery and browser) is started, and its menu bar's eight drop-downs and the
 * right-click menus of the four windows are walked recursively (inventory.mjs crawlTree). The snapshot is written as an operation tree (--out, else stdout); it is
 * not checked against the tables (the crawl names only what it reads). Exit 0 when the FL ran; 1 when it did not (the reason is on stderr).
 */
async function runCrawl(a) {
  const { runFl, crawlTree } = await import('./inventory.mjs');
  const { budgetClock, parseBudget } = await import('./lib/plan.mjs');
  const budget = budgetClock(parseBudget(a.budget));
  let roots = [];
  const fl = await runFl(async (guest) => {
    roots = await crawlTree(guest, { maxDepth: MAX_DEPTH, budget });
  });
  if (!fl.ok) {
    process.stderr.write(`op-tree: ERROR: the FL side did not run: ${fl.error}\n`);
    return 1;
  }
  const text = serializeTree(crawlTreeRows(roots));
  const items = roots.reduce((s, r) => s + r.drops.reduce((t, d) => t + (d.n ?? 0), 0), 0);
  if (a.out) fs.writeFileSync(a.out, text);
  else process.stdout.write(text);
  process.stderr.write(`op-tree: crawled ${roots.length} menus, ${roots.reduce((s, r) => s + r.drops.length, 0)} drop-downs, ${items} items${budget.expired() ? ' (the budget ran out: the snapshot is partial)' : ''}\n`);
  return 0;
}

async function main(argv) {
  let a;
  try {
    a = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`op-tree: ${e.message}\nusage: op-tree.mjs [--check | --generate | --crawl] [--tree FILE] [--features DIR] [--scenarios DIR] [--out FILE] [--json] [--budget 40m]\n`);
    return 2;
  }
  if (a.mode === 'generate') return runGenerate(a);
  return a.mode === 'crawl' ? runCrawl(a) : runCheck(a);
}

const self = process.argv[1] ? fs.realpathSync(process.argv[1]) : null;
if (self === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${String(e?.stack ?? e)}\n`);
    return 1;
  });
}
