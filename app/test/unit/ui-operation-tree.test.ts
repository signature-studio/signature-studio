import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

const repo = path.resolve(import.meta.dirname, '../../..');
const cli = path.join(repo, 'tools/e2e/op-tree.mjs');
const treeFile = path.join(repo, 'tools/e2e/operation-tree.tsv');
const HEAD = ['id', 'parent', 'kind', 'name', 'feature', 'source', 'how', 'nameSource'];

interface Subtree {
  id: string;
  kind: string;
  depth: number;
  leaves: number;
  covered: number;
  expectFail: number;
  uncovered: number;
  ratio: number;
}
interface Summary {
  errors: string[];
  nodes: number;
  leaves: number;
  covered: number;
  expectFail: number;
  uncovered: number;
  ratio: number;
  unknownCovers: number;
  subtrees: Subtree[];
  features: number;
  scenarios: number;
}

const row = (id: string, parent: string, kind: string, name: string, feature = ''): string =>
  [id, parent, kind, name, feature, '', '', 'index'].join('\t');
const treeText = (rows: string[]): string => `${HEAD.join('\t')}\n${rows.join('\n')}\n`;
const scenarioSource = (id: string, covers: string[], expectFail: string): string =>
  `import { defineScenario } from '../../lib/scenario.mjs';\nexport default defineScenario({\n  id: '${id}',\n  covers: [${covers.map((c) => `'${c}'`).join(', ')}],\n  expectFail: ${expectFail},\n  run: () => {},\n});\n`;

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const tmp = fs.mkdtempSync(path.join(repo, '.tmp-op-tree-'));
let fixtureSeq = 0;

/** a fixture under the repository's .tmp-* directory: the features (the feature IDs given) and the scenario files (name -> source) */
function fixture(featureIds: string[], scenarioFiles: Record<string, string>): { features: string; scenarios: string } {
  const dir = path.join(tmp, `case-${fixtureSeq++}`);
  const feat = path.join(dir, 'features');
  const scn = path.join(dir, 'scenarios');
  fs.mkdirSync(path.join(feat, 'generated'), { recursive: true });
  fs.mkdirSync(scn, { recursive: true });
  fs.writeFileSync(
    path.join(feat, 'menus.tsv'),
    `id\tkind\tname\n${featureIds.map((id) => `${id}\titem\t${id}`).join('\n')}\n`,
  );
  for (const [name, src] of Object.entries(scenarioFiles)) fs.writeFileSync(path.join(scn, name), src);
  return { features: feat, scenarios: scn };
}

function check(
  rows: string[],
  fx: { features: string; scenarios: string },
  extra: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const file = path.join(tmp, `tree-${fixtureSeq++}.tsv`);
  fs.writeFileSync(file, treeText(rows));
  return run(['--check', '--tree', file, '--features', fx.features, '--scenarios', fx.scenarios, ...extra]);
}

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the checked-in operation tree', () => {
  it('passes --check (exit 0) and counts every operation once', () => {
    const r = run(['--check', '--json']);
    expect(r.status, r.stderr).toBe(0);
    const s = JSON.parse(r.stdout) as Summary;
    expect(s.errors).toEqual([]);
    expect(s.leaves).toBeGreaterThan(0);
    expect(s.covered + s.expectFail + s.uncovered).toBe(s.leaves);
    expect(s.subtrees.some((t) => t.depth === 1 && t.id === 'menu/file')).toBe(true);
  });

  it('is the generated tree: --generate reproduces the checked-in file byte for byte', () => {
    const out = path.join(tmp, 'regenerated.tsv');
    const r = run(['--generate', '--out', out]);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe(fs.readFileSync(treeFile, 'utf8'));
  });

  it('keeps the sub-menus of the File menu as groups with operations under them', () => {
    const text = fs.readFileSync(treeFile, 'utf8');
    expect(text).toContain('menu/file/2\tmenu/file\tsubmenu\tFile > #2');
    expect(text).toContain('menu/file/2/1\tmenu/file/2\taction\tFile > #2 > #1\tmenus/item/file-2-1');
  });

  it('keeps an operation that also has sub-items as the action <id>/open (no operation is dropped)', () => {
    const text = fs.readFileSync(treeFile, 'utf8');
    for (const [item, id] of [
      ['menus/item/file-2', 'menu/file/2'],
      ['menus/item/file-8', 'menu/file/8'],
      ['menus/item/add-5', 'menu/add/5'],
      ['menus/item/view-11', 'menu/view/11'],
    ]) {
      expect(text).toContain(`${id}/open\t${id}\taction\t`);
      expect(text).toContain(`\t${item}\t`);
    }
    expect(text).toContain('menu/file/2/open\tmenu/file/2\taction\tFile > #2\tmenus/item/file-2\t');
  });

  it('names every hand-written operation of the top bar, the windows and the settings in the tree', () => {
    const text = fs.readFileSync(treeFile, 'utf8');
    for (const feature of [
      'settings/choice/general-language',
      'settings/window/f10',
      'windows/rack/mute',
      'topbar/value/cpu',
    ]) {
      expect(text.split('\n').some((l) => l.split('\t')[4] === feature)).toBe(true);
    }
  });
});

describe('fail-closed checks (--check exits 1 and names the error)', () => {
  const features3 = ['menus/item/ok', 'menus/item/marked', 'menus/item/none'];
  const plain = fixture(features3, { 'ok.mjs': scenarioSource('menus/ok', ['menus/item/ok'], 'null') });

  it('a duplicate ID', () => {
    const r = check(
      [
        row('root', '', 'root', 'R'),
        row('menu/a', 'root', 'action', 'A', 'menus/item/ok'),
        row('menu/a', 'root', 'action', 'A2', 'menus/item/none'),
      ],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('duplicate ID menu/a');
  });

  it('a broken parent reference', () => {
    const r = check(
      [row('root', '', 'root', 'R'), row('menu/a', 'menu/missing', 'action', 'A', 'menus/item/ok')],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('broken reference');
  });

  it('a cycle', () => {
    const r = check(
      [row('root', '', 'root', 'R'), row('loop/a', 'loop/b', 'menu', 'A'), row('loop/b', 'loop/a', 'menu', 'B')],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a cycle');
  });

  it('a depth over the limit', () => {
    const chain = Array.from({ length: 10 }, (_, i) =>
      row(`g/x${i}`, i === 0 ? 'root' : `g/x${i - 1}`, 'menu', `G${i}`),
    );
    const r = check(
      [row('root', '', 'root', 'R'), ...chain, row('g/x9/leaf', 'g/x9', 'action', 'L', 'menus/item/ok')],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('deeper than 8 levels');
  });

  it('an empty group (a group with no operation under it)', () => {
    const r = check([row('root', '', 'root', 'R'), row('menu/empty', 'root', 'menu', 'Empty')], plain);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('empty subtree');
  });

  it('a feature that is not in the feature tables', () => {
    const r = check([row('root', '', 'root', 'R'), row('menu/a', 'root', 'action', 'A', 'menus/item/ghost')], plain);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('menus/item/ghost is not in the feature tables');
  });

  it('a scenario that covers an unknown feature', () => {
    const fx = fixture(features3, { 'bad.mjs': scenarioSource('menus/bad', ['menus/item/ghost'], 'null') });
    const r = check([row('root', '', 'root', 'R'), row('menu/a', 'root', 'action', 'A', 'menus/item/ok')], fx);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('covers menus/item/ghost');
  });

  it('a header that is not the tree header', () => {
    const file = path.join(tmp, `bad-header-${fixtureSeq++}.tsv`);
    fs.writeFileSync(file, `id\tkind\n${row('root', '', 'root', 'R')}\n`);
    const r = run(['--check', '--tree', file, '--features', plain.features, '--scenarios', plain.scenarios]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the header is');
  });

  it('an invalid kind', () => {
    const r = check([row('root', '', 'root', 'R'), row('menu/a', 'root', 'bogus', 'A', 'menus/item/ok')], plain);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the kind "bogus" is not one of');
  });

  it('an invalid nameSource', () => {
    const r = check(
      [
        row('root', '', 'root', 'R'),
        ['menu/a', 'root', 'action', 'A', 'menus/item/ok', '', '', 'sometimes'].join('\t'),
      ],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nameSource "sometimes" is not one of memory, index');
  });

  it('a row of the wrong cell count', () => {
    const r = check([row('root', '', 'root', 'R'), 'menu/a\troot\taction\tA'], plain);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('4 cells, want 8');
  });

  it('an action with children', () => {
    const r = check(
      [
        row('root', '', 'root', 'R'),
        row('menu/a', 'root', 'action', 'A', 'menus/item/ok'),
        row('menu/a/x', 'menu/a', 'action', 'X', 'menus/item/none'),
      ],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('menu/a: an action has 1 children');
  });

  it('a feature on a group', () => {
    const r = check(
      [
        row('root', '', 'root', 'R'),
        row('menu/a', 'root', 'menu', 'A', 'menus/item/ok'),
        row('menu/a/x', 'menu/a', 'action', 'X', 'menus/item/none'),
      ],
      plain,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a feature on a menu');
  });

  it('a missing root', () => {
    const r = check([row('menu/a', 'root', 'action', 'A', 'menus/item/ok')], plain);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the tree has no root node of kind root');
  });

  it('an operation of the feature tables that no tree action names (an incomplete tree)', () => {
    const r = check(
      [row('root', '', 'root', 'R'), row('menu/a', 'root', 'action', 'A', 'menus/item/ok')],
      fixture(['menus/item/ok', 'menus/item/none'], {}),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('menus/item/none: a UI operation of the feature tables with no tree action');
  });

  it('a usage error exits 2', () => {
    const r = run(['--bogus']);
    expect(r.status).toBe(2);
  });
});

describe('--check --json keeps every error (the process exits 1 on each)', () => {
  const fx = fixture(['menus/item/ok'], { 'ok.mjs': scenarioSource('menus/ok', ['menus/item/ok'], 'null') });

  it('a row of the wrong cell count (a parse error) is in the JSON errors', () => {
    const r = check([row('root', '', 'root', 'R'), 'menu/a\troot\taction\tA'], fx, ['--json']);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as Summary).errors.join('\n')).toContain('4 cells, want 8');
  });

  it('a broken parent reference (a checkTree error) is in the JSON errors', () => {
    const r = check([row('root', '', 'root', 'R'), row('menu/a', 'menu/missing', 'action', 'A', 'menus/item/ok')], fx, [
      '--json',
    ]);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as Summary).errors.join('\n')).toContain('broken reference');
  });

  it('a duplicate feature ID (a feature-table error) is in the JSON errors', () => {
    const dup = fixture(['menus/item/ok', 'menus/item/ok'], {});
    const r = check([row('root', '', 'root', 'R'), row('menu/a', 'root', 'action', 'A', 'menus/item/ok')], dup, [
      '--json',
    ]);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as Summary).errors.join('\n')).toContain('duplicate feature ID menus/item/ok');
  });
});

/** evaluates a module of tools/e2e in a child node (crawl-rules.mjs has no imports; the test needs no browser) and returns its JSON output */
function evalRules(body: string): unknown {
  const src = `import * as m from ${JSON.stringify(pathToFileURL(path.join(repo, 'tools/e2e/crawl-rules.mjs')).href)};\n${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as unknown;
}

describe('the live crawl rules (crawl-rules.mjs)', () => {
  it('subMenuPop picks the newest drop-down to the right of the parent, and not one on the bar edge', () => {
    const out = evalRules(`
      const rect = { x: 100, y: 200, w: 200, h: 300 };
      console.log(JSON.stringify([
        m.subMenuPop([{ lid: 5, x: 300, y: 220 }, { lid: 9, x: 150, y: 40 }, { lid: 8, x: 298, y: 240 }], rect, 40),
        m.subMenuPop([{ lid: 7, x: 300, y: 40 }], rect, 40),
        m.subMenuPop([{ lid: 7, x: 0, y: 220 }], rect, null),
      ]));`);
    expect(out).toEqual([{ lid: 8, x: 298, y: 240 }, null, null]);
  });

  it('crawlTreeRows: a sub-menu item and a root menu keep their operations as <id>/open; a leaf item is an action named by its menus.tsv ID', () => {
    const rows = evalRules(`
      const roots = [{ id: 'menu/file', kind: 'menu', name: 'File', feature: 'menus/menu/file', itemFeature: 'menus/item/file', drops: [
        { path: [], n: 2, pre: false }, { path: [2], n: 1, pre: true }, { path: [1], n: null, pre: false },
      ] }];
      console.log(JSON.stringify(m.crawlTreeRows(roots).map((r) => [r.id, r.parent, r.kind, r.name, r.feature, r.how])));`);
    expect(rows).toEqual([
      ['root', '', 'root', 'FL main form', '', 'live crawl'],
      ['menu/file', 'root', 'menu', 'File', '', 'live crawl'],
      ['menu/file/open', 'menu/file', 'action', 'File', 'menus/menu/file', 'live crawl'],
      ['menu/file/1', 'menu/file', 'submenu', 'File > #1', '', 'Down x 1 from its drop-down, ArrowRight; 2 items'],
      [
        'menu/file/1/open',
        'menu/file/1',
        'action',
        'File > #1',
        'menus/item/file-1',
        'Down x 1 from its drop-down, ArrowRight; 2 items',
      ],
      ['menu/file/2', 'menu/file', 'submenu', 'File > #2', '', 'Down x 2 from its drop-down, ArrowRight; 2 items'],
      [
        'menu/file/2/open',
        'menu/file/2',
        'action',
        'File > #2',
        'menus/item/file-2',
        'Down x 2 from its drop-down, ArrowRight; 2 items',
      ],
      [
        'menu/file/2/1',
        'menu/file/2',
        'action',
        'File > #2 > #1',
        'menus/item/file-2-1',
        'Down x 0 from its drop-down, ArrowRight; 1 items (pre)',
      ],
    ]);
  });

  it('crawlTreeRows: a right-click menu keeps its own operation; its items have no table row, so no feature', () => {
    const rows = evalRules(`
      const roots = [{ id: 'context-menu/mixer', kind: 'context-menu', name: 'Mixer', feature: 'windows/popup/right-click-mixer', itemFeature: '', drops: [
        { path: [], n: 2, pre: false }, { path: [1], n: 1, pre: false },
      ] }];
      console.log(JSON.stringify(m.crawlTreeRows(roots).map((r) => [r.id, r.kind, r.feature])));`);
    expect(rows).toEqual([
      ['root', 'root', ''],
      ['context-menu/mixer', 'context-menu', ''],
      ['context-menu/mixer/open', 'action', 'windows/popup/right-click-mixer'],
      ['context-menu/mixer/1', 'submenu', ''],
      ['context-menu/mixer/2', 'action', ''],
      ['context-menu/mixer/1/1', 'action', ''],
    ]);
  });
});

describe('coverage counts', () => {
  it('an expectFail mark is not a passing cover and is left out of the ratio; a feature with no scenario is uncovered', () => {
    const fx = fixture(['menus/item/ok', 'menus/item/marked', 'menus/item/none'], {
      'ok.mjs': scenarioSource('menus/ok', ['menus/item/ok'], 'null'),
      'marked.mjs': scenarioSource('menus/marked', ['menus/item/marked'], "'new'"),
    });
    const r = check(
      [
        row('root', '', 'root', 'R'),
        row('menu/a', 'root', 'menu', 'A'),
        row('menu/a/one', 'menu/a', 'action', 'one', 'menus/item/ok'),
        row('menu/a/two', 'menu/a', 'action', 'two', 'menus/item/marked'),
        row('menu/a/three', 'menu/a', 'action', 'three', 'menus/item/none'),
      ],
      fx,
      ['--json'],
    );
    expect(r.status, r.stderr).toBe(0);
    const s = JSON.parse(r.stdout) as Summary;
    expect(s.leaves).toBe(3);
    expect(s.covered).toBe(1);
    expect(s.expectFail).toBe(1);
    expect(s.uncovered).toBe(1);
    expect(s.ratio).toBe(0.5);
    expect(s.subtrees.find((t) => t.id === 'menu/a')).toMatchObject({
      leaves: 3,
      covered: 1,
      expectFail: 1,
      uncovered: 1,
    });
  });

  it('a path ID is normalized (case and a trailing slash), so the group is named by its normalized path', () => {
    const fx = fixture(['menus/item/ok'], { 'ok.mjs': scenarioSource('menus/ok', ['menus/item/ok'], 'null') });
    const r = check(
      [
        row('root', '', 'root', 'R'),
        row('Menu/A/', 'root', 'menu', 'A'),
        row('menu/a/one', 'menu/a', 'action', 'one', 'menus/item/ok'),
      ],
      fx,
      ['--json'],
    );
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as Summary).subtrees.map((t) => t.id)).toContain('menu/a');
  });
});
