import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const ACTION_DIR = path.join(REPO, '.github', 'actions', 'setup-external-extra');
const NEEDED_SCRIPT = path.join(ACTION_DIR, 'needed-groups.sh');
const RETAIN_SCRIPT = path.join(ACTION_DIR, 'retain-or-clean.sh');
const MANIFEST = path.join(REPO, 'ci', 'external-extra.tsv');
const EXT_PLUGINS = path.join(REPO, 'inputs', 'external-plugins.tsv');

const EXTRA_GROUPS = ['small', 'massive-xl', 'kilohearts', 'bundles', 'softube'];
const GROUP_OUTPUT_KEYS = EXTRA_GROUPS.map((g) => `need_${g.replace(/-/g, '_')}`);
const EXPECTED_OUTPUT_KEYS = [...GROUP_OUTPUT_KEYS, 'need_any'];

function computeExpectedNeededGroups(manifestPath, extPluginsPath, pluginsDir) {
  const instGroup = new Map();
  for (const rawLine of fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith('#')) continue;
    const cols = rawLine.split('\t');
    if (cols.length !== 5 || !EXTRA_GROUPS.includes(cols[1])) continue;
    const base = cols[2].replace(/^.*\//, '');
    if (base) instGroup.set(base, cols[1]);
  }

  const pairGroups = new Map();
  if (fs.existsSync(extPluginsPath)) {
    const extLines = fs.readFileSync(extPluginsPath, 'utf8').split(/\r?\n/);
    for (let i = 1; i < extLines.length; i += 1) {
      const line = extLines[i];
      if (!line || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols.length < 10) continue;
      const group = instGroup.get(cols[1]);
      if (!group) continue;
      const sha = cols[9].toLowerCase();
      const size = cols[4];
      if (sha.length === 64 && /^[0-9a-f]+$/.test(sha) && /^[1-9][0-9]*$/.test(size)) {
        const pairKey = `${sha}\t${size}`;
        if (!pairGroups.has(pairKey)) pairGroups.set(pairKey, new Set());
        pairGroups.get(pairKey).add(group);
      }
    }
  }

  const needed = new Set();
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const tsvPath = path.join(pluginsDir, entry.name, 'plugin.tsv');
      if (!fs.existsSync(tsvPath)) continue;
      for (const line of fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/)) {
        if (!line || /^\s*$/.test(line) || line.startsWith('#')) continue;
        const cols = line.split('\t');
        if (cols[0] === 'key' && cols[1] === 'guest') continue;
        if (cols.length < 5) continue;
        const groups = pairGroups.get(`${cols[3].toLowerCase()}\t${cols[4]}`);
        if (groups) {
          for (const g of groups) needed.add(g);
        }
      }
    }
  }

  const expected = {};
  for (const g of EXTRA_GROUPS) {
    expected[`need_${g.replace(/-/g, '_')}`] = String(needed.has(g));
  }
  expected.need_any = String(needed.size > 0);
  return expected;
}

function parseOutputs(stdout) {
  const out = {};
  for (const line of stdout.trim().split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `malformed key=value line: ${line}`);
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** Extracts raw YAML step blocks under a named section (`steps:` at given indent). */
function extractStepsBlocks(yamlText, stepIndent) {
  const prefix = `${' '.repeat(stepIndent)}- `;
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith(prefix)) {
      if (cur !== null) blocks.push(cur.join('\n'));
      cur = [line];
    } else if (cur !== null) {
      if (line.trim() !== '' && /^ */.exec(line)[0].length < stepIndent) {
        blocks.push(cur.join('\n'));
        cur = null;
      } else {
        cur.push(line);
      }
    }
  }
  if (cur !== null) blocks.push(cur.join('\n'));
  return blocks;
}

describe('setup-external-extra retention & ci.yml build-engine wiring (S3b / PEX-20)', () => {
  it('orders setup-external-extra after setup-engine-assets and retains only required groups with strict R2_ARTIFACT isolation', () => {
    const ciText = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
    const buildJobStart = ciText.indexOf('\n  build-engine:\n');
    const planJobStart = ciText.indexOf('\n  plan:\n', buildJobStart);
    assert.ok(buildJobStart > 0 && planJobStart > buildJobStart, 'build-engine job must exist in ci.yml');
    const buildSteps = extractStepsBlocks(ciText.slice(buildJobStart, planJobStart), 6);

    const assetsIdx = buildSteps.findIndex((b) => b.includes('uses: $/.github/actions/setup-engine-assets'));
    const extraIdx = buildSteps.findIndex((b) => b.includes('uses: $/.github/actions/setup-external-extra'));
    const tcIdx = buildSteps.findIndex((b) => b.includes('uses: $/.github/actions/setup-engine-toolchain'));
    assert.ok(
      assetsIdx >= 0 && extraIdx > assetsIdx && tcIdx > extraIdx,
      'expected setup-engine-assets -> setup-external-extra -> setup-engine-toolchain',
    );

    const extraCall = buildSteps[extraIdx];
    assert.match(
      extraCall,
      /retain-needed:\s*\$\{\{\s*steps\.bundle-hit\.outputs\.cache-hit != 'true' && env\.HIT_HOST != 'true' && 'true' \|\| 'false'\s*\}\}/,
      'retain-needed must gate on bundle-hit miss AND HIT_HOST miss',
    );
    assert.match(extraCall, /r2-art-key-id:.*github\.event_name != 'merge_group'/);
    assert.match(extraCall, /r2-art-secret-key:.*github\.event_name != 'merge_group'/);

    const actionText = fs.readFileSync(path.join(ACTION_DIR, 'action.yml'), 'utf8');
    assert.match(actionText, /retain-needed:[\s\S]*?default:\s*"false"/);
    const actionSteps = extractStepsBlocks(actionText, 4);

    const keysStep = actionSteps.find((b) => b.includes('id: extra-keys'));
    assert.ok(keysStep, 'extra-keys step must exist');
    assert.match(keysStep, /if: github\.event_name != 'merge_group' \|\| inputs\.retain-needed == 'true'/);
    assert.match(keysStep, /RETAIN_NEEDED:\s*\$\{\{\s*inputs\.retain-needed\s*\}\}/);

    const groups = [
      ['ext-small', 'need_small'],
      ['ext-massive', 'need_massive_xl'],
      ['ext-kilohearts', 'need_kilohearts'],
      ['ext-bundles', 'need_bundles'],
      ['ext-softube', 'need_softube'],
    ];
    for (const [id, flag] of groups) {
      const step = actionSteps.find((b) => b.includes(`id: ${id}`));
      assert.ok(step, `restore step ${id} missing`);
      assert.match(step, /uses: runs-on\/cache\/restore@v5\.0\.7/);
      assert.match(
        step,
        new RegExp(`if: github\\.event_name != 'merge_group' \\|\\| steps\\.extra-keys\\.outputs\\.${flag} == 'true'`),
      );
      assert.match(
        step,
        new RegExp(
          `lookup-only: \\$\\{\\{ steps\\.extra-keys\\.outputs\\.${flag} != 'true' && 'true' \\|\\| 'false' \\}\\}`,
        ),
      );
    }

    const artSteps = actionSteps.filter((b) => b.includes('r2-art-key-id'));
    assert.equal(artSteps.length, 1, 'only warm-missing.sh may receive R2_ARTIFACT credentials');
    assert.match(artSteps[0], /github\.event_name != 'merge_group'/);
    assert.match(artSteps[0], /warm-missing\.sh/);

    const saveSteps = actionSteps.filter((b) => b.includes('uses: runs-on/cache/save@v5.0.7'));
    assert.equal(saveSteps.length, 5);
    for (const s of saveSteps) {
      assert.match(s, /github\.event_name != 'merge_group'/);
    }

    const lastStep = actionSteps[actionSteps.length - 1];
    assert.match(lastStep, /retain-or-clean\.sh/);
    assert.equal(lastStep.includes('rm -rf lift/out-app/external-extra'), false);

    const verifyExtract = fs.readFileSync(
      path.join(REPO, '.github', 'actions', 'setup-engine-toolchain', 'verify-extract.sh'),
      'utf8',
    );
    assert.match(verifyExtract, /trap 'rm -rf "\$va" lift\/out-app\/external-extra lift\/out-app\/external-vst3;/);
  });

  it('needed-groups.sh resolves zero groups on empty/OTT-only dirs and exact groups for live and synthetic external-extra plugins', () => {
    const livePluginsDir = path.join(REPO, 'lift', 'plugins');
    const repoRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, livePluginsDir], {
      encoding: 'utf8',
    });
    assert.equal(repoRes.status, 0, repoRes.stderr);
    const repoOut = parseOutputs(repoRes.stdout);
    assert.deepEqual(Object.keys(repoOut), EXPECTED_OUTPUT_KEYS);
    for (const key of EXPECTED_OUTPUT_KEYS) {
      assert.ok(repoOut[key] === 'true' || repoOut[key] === 'false', `${key} must be 'true' or 'false'`);
    }
    assert.equal(
      repoOut.need_any,
      String(GROUP_OUTPUT_KEYS.some((key) => repoOut[key] === 'true')),
    );
    assert.deepEqual(repoOut, computeExpectedNeededGroups(MANIFEST, EXT_PLUGINS, livePluginsDir));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-needed-groups-'));
    try {
      const emptyPluginsDir = path.join(tmp, 'plugins-empty');
      fs.mkdirSync(emptyPluginsDir, { recursive: true });
      const emptyRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, emptyPluginsDir], {
        encoding: 'utf8',
      });
      assert.equal(emptyRes.status, 0, emptyRes.stderr);
      assert.deepEqual(parseOutputs(emptyRes.stdout), {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'false',
      });

      const pluginsDir = path.join(tmp, 'plugins');
      const header = 'key\tguest\trole\tsha256\tsize\thook\targs\tomit\n';

      // OTT belongs to ci/external-installers.txt (lift/out-app/external), NOT external-extra.
      fs.mkdirSync(path.join(pluginsDir, 'ott'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'ott', 'plugin.tsv'),
        `${header}effects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a\t3244032\tnone\t\t-\n`,
      );
      const ottRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, pluginsDir], { encoding: 'utf8' });
      assert.equal(ottRes.status, 0, ottRes.stderr);
      assert.equal(parseOutputs(ottRes.stdout).need_any, 'false');

      // Add Valhalla Room (small) + Saturation Knob (softube).
      fs.mkdirSync(path.join(pluginsDir, 'valhalla-room'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'valhalla-room', 'plugin.tsv'),
        `${header}effects.valhalla-room.valhallaroom.dll\tVST3\\ValhallaRoom.vst3\t本体\t2ff9c28dfc927c24535518a978ed85dbc4d0c37c432db69eb04b3190065a7c98\t4051456\tnone\t\t-\n`,
      );
      fs.mkdirSync(path.join(pluginsDir, 'saturation-knob'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'saturation-knob', 'plugin.tsv'),
        `${header}effects.saturation-knob.saturation_knob.dll\tVST3\\Saturation Knob.vst3\t本体\t683c8a1f16f9901a94ccce45526cbe8f566baae3d9ca616353324ed9d295273e\t11574704\tnone\t\t-\n`,
      );
      const twoRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, pluginsDir], { encoding: 'utf8' });
      assert.equal(twoRes.status, 0, twoRes.stderr);
      assert.deepEqual(parseOutputs(twoRes.stdout), {
        need_small: 'true',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'true',
        need_any: 'true',
      });

      // Add Massive XL (massive-xl), Carve EQ (kilohearts), synthetic Chroma (small via Chroma.vst3.zip), and synthetic inventoried FabFilter row (bundles).
      const bundlesSha = 'a'.repeat(64);
      const chromaSha = '1024f9865cb8b1c90dde30c0bf3af79f724b4b71edd68d7824240c0e2bb7f699';
      const extWithBundles = path.join(tmp, 'external-plugins.tsv');
      fs.writeFileSync(
        extWithBundles,
        `${fs.readFileSync(EXT_PLUGINS, 'utf8')}FabFilter Pro-Q\tFabFilter Total Bundle_1797102848.exe\tVST3\tFabFilter Pro-Q.vst3\t123456\t-\tkernel32.dll\t0\t-\t${bundlesSha}\nChroma\tChroma.vst3.zip\tVST3\tChroma.vst3/Contents/x86_64-win/Chroma.vst3\t11875328\t11915264\tdxgi.dll\t-\t-\t${chromaSha}\n`,
      );
      const chromaOnlyDir = path.join(tmp, 'plugins-chroma-only');
      fs.mkdirSync(path.join(chromaOnlyDir, 'chroma'), { recursive: true });
      fs.writeFileSync(
        path.join(chromaOnlyDir, 'chroma', 'plugin.tsv'),
        `${header}effects.chroma.chroma.dll\tVST3\\Chroma.vst3\t本体\t${chromaSha}\t11875328\tnone\t\t-\n`,
      );
      const chromaRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, extWithBundles, chromaOnlyDir], {
        encoding: 'utf8',
      });
      assert.equal(chromaRes.status, 0, chromaRes.stderr);
      assert.deepEqual(parseOutputs(chromaRes.stdout), {
        need_small: 'true',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'true',
      });
      fs.mkdirSync(path.join(pluginsDir, 'massive-xl'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'massive-xl', 'plugin.tsv'),
        `${header}generators.massive-xl.massive_xl.dll\tVST3\\Massive XL.vst3\t本体\t2dd57547fb73f49d432c685387a72ae5619e1155de534579244fbc34ebd71659\t92751856\tnone\t\t-\n`,
      );
      fs.mkdirSync(path.join(pluginsDir, 'carve-eq'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'carve-eq', 'plugin.tsv'),
        `${header}effects.carve-eq.carve_eq.dll\tVST3\\Carve EQ.vst3\t本体\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t\t-\n`,
      );
      fs.mkdirSync(path.join(pluginsDir, 'fabfilter-pro-q'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'fabfilter-pro-q', 'plugin.tsv'),
        `${header}effects.fabfilter-pro-q.pro_q.dll\tVST3\\FabFilter Pro-Q.vst3\t本体\t${bundlesSha}\t123456\tnone\t\t-\n`,
      );
      const allRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, extWithBundles, pluginsDir], { encoding: 'utf8' });
      assert.equal(allRes.status, 0, allRes.stderr);
      assert.deepEqual(parseOutputs(allRes.stdout), {
        need_small: 'true',
        need_massive_xl: 'true',
        need_kilohearts: 'true',
        need_bundles: 'true',
        need_softube: 'true',
        need_any: 'true',
      });

      // Fail-closed symlink rejection.
      const symLink = path.join(tmp, 'sym-plugins.tsv');
      fs.symlinkSync(EXT_PLUGINS, symLink);
      const symRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, symLink, pluginsDir], { encoding: 'utf8' });
      assert.notEqual(symRes.status, 0, 'symlinked external-plugins.tsv must be rejected');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retain-or-clean.sh keeps verified required groups, prunes unrequested groups, and fails closed on missing or symlinked groups', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-retain-clean-'));
    try {
      const root = path.join(tmp, 'external-extra');
      fs.mkdirSync(path.join(root, 'small'), { recursive: true });
      fs.mkdirSync(path.join(root, 'massive-xl'), { recursive: true });
      fs.writeFileSync(path.join(root, 'small', 'valhalla-room.meta.txt'), 'lock-verified: true\n');
      fs.writeFileSync(path.join(root, 'massive-xl', 'massive-xl.meta.txt'), 'lock-verified: true\n');

      // Retain small, prune massive-xl.
      const keepSmall = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SMALL: 'true', NEED_MASSIVE_XL: 'false' },
      });
      assert.equal(keepSmall.status, 0, keepSmall.stderr);
      assert.equal(fs.existsSync(path.join(root, 'small', 'valhalla-room.meta.txt')), true);
      assert.equal(fs.existsSync(path.join(root, 'massive-xl')), false);

      // Fail closed when a required group is missing (e.g. merge_group cache miss).
      const missRes = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SMALL: 'true', NEED_KILOHEARTS: 'true' },
      });
      assert.notEqual(missRes.status, 0, 'missing required group must fail closed');

      // Fail closed when a required group lacks *.meta.txt.
      fs.mkdirSync(path.join(root, 'softube'), { recursive: true });
      const noMetaRes = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SOFTUBE: 'true' },
      });
      assert.notEqual(noMetaRes.status, 0, 'required group without *.meta.txt must fail closed');

      // Fail closed on symlinked group directory.
      fs.rmSync(path.join(root, 'softube'), { recursive: true, force: true });
      fs.symlinkSync(path.join(root, 'small'), path.join(root, 'softube'));
      const symRes = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SOFTUBE: 'true' },
      });
      assert.notEqual(symRes.status, 0, 'symlinked group dir must fail closed');
      fs.unlinkSync(path.join(root, 'softube'));

      // When no groups are needed, prune the entire external-extra directory.
      const cleanAll = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SMALL: 'false' },
      });
      assert.equal(cleanAll.status, 0, cleanAll.stderr);
      assert.equal(fs.existsSync(root), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
