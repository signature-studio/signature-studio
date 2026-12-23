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

// Identity-locked allowlist for live lift/plugins/ rows backed by ci/external-extra.tsv (HRN-01):
// guard/judge.sh:286 and tools/harness/constants.mjs:40 ('spec/ci/' in LOCKED_GATING_PREFIXES)
// forbid automated worker PRs (agent/issue-2893) from modifying spec/ci/** in the same commit.
// Only the two exact SHA-256 + byte-size binaries scoped to #2893 under lift/plugins/khs-filter/
// are pre-authorized here; any other folder, co-landed second kilohearts plugin, extra row inside
// khs-filter/plugin.tsv, or other external-extra group fails closed.
const ALLOWED_LIVE_EXTERNAL_EXTRA = new Map([
  [
    'khs-filter',
    {
      group: 'kilohearts',
      rows: new Set([
        // kHs Filter.vst3_64 (#2893)
        '1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996\t247296',
        // HeartCore.core_64 shared core (#2893)
        'd55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e\t76642304',
      ]),
    },
  ],
]);

function assertAllowedLiveExternalExtra(manifestPath, extPluginsPath, pluginsDir, allowedByFolder) {
  const instGroup = new Map();
  for (const line of fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length !== 5 || !EXTRA_GROUPS.includes(cols[1])) continue;
    const base = cols[2].replace(/^.*\//, '');
    if (base) instGroup.set(base, cols[1]);
  }

  const pairGroups = new Map();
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

  const matchedFolders = new Set();
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    assert.equal(entry.isSymbolicLink(), false, `symlinked plugin dir rejected: ${entry.name}`);
    if (!entry.isDirectory()) continue;
    const tsvPath = path.join(pluginsDir, entry.name, 'plugin.tsv');
    let tsvStat;
    try {
      tsvStat = fs.lstatSync(tsvPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    assert.equal(tsvStat.isSymbolicLink(), false, `symlinked plugin.tsv rejected: ${tsvPath}`);
    if (!tsvStat.isFile()) continue;
    for (const line of fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/)) {
      if (!line || /^\s*$/.test(line) || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols[0] === 'key' && cols[1] === 'guest') continue;
      if (cols.length < 5) continue;
      const pairKey = `${cols[3].toLowerCase()}\t${cols[4]}`;
      const groups = pairGroups.get(pairKey);
      if (!groups) continue;
      const allowed = allowedByFolder.get(entry.name);
      assert.ok(
        allowed,
        `unapproved external-extra plugin folder in live tree: ${entry.name} (${[...groups].join(',')})`,
      );
      for (const group of groups) {
        assert.equal(group, allowed.group, `unexpected external-extra group ${group} for ${entry.name}`);
      }
      assert.ok(
        allowed.rows.has(pairKey),
        `unapproved external-extra binary row in ${entry.name}/plugin.tsv: ${pairKey}`,
      );
      matchedFolders.add(entry.name);
    }
  }
  return [...matchedFolders].sort();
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

  it('needed-groups.sh resolves identity-locked live-repo groups, zero groups on empty/OTT-only dirs, and exact groups for synthetic external-extra plugins', () => {
    const livePluginsDir = path.join(REPO, 'lift', 'plugins');
    const repoRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, livePluginsDir], {
      encoding: 'utf8',
    });
    assert.equal(repoRes.status, 0, repoRes.stderr);
    const liveMatchedFolders = assertAllowedLiveExternalExtra(
      MANIFEST,
      EXT_PLUGINS,
      livePluginsDir,
      ALLOWED_LIVE_EXTERNAL_EXTRA,
    );
    const hasKhsFilter = fs.existsSync(path.join(livePluginsDir, 'khs-filter', 'plugin.tsv'));
    if (hasKhsFilter) {
      assert.deepEqual(liveMatchedFolders, ['khs-filter']);
      assert.deepEqual(parseOutputs(repoRes.stdout), {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'true',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'true',
      });
    } else {
      assert.deepEqual(liveMatchedFolders, []);
      assert.deepEqual(parseOutputs(repoRes.stdout), {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'false',
      });
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-needed-groups-'));
    try {
      // Run needed-groups.sh directly on a copy of live lift/plugins excluding khs-filter (#3026 Req 3):
      // strictly all 6 outputs must be 'false', catching any co-landed second kilohearts plugin or
      // any other external-extra group via the real bash/awk script itself.
      const nonKhsDir = path.join(tmp, 'live-excluding-khs-filter');
      fs.mkdirSync(nonKhsDir, { recursive: true });
      for (const entry of fs.readdirSync(livePluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'khs-filter') continue;
        const srcTsv = path.join(livePluginsDir, entry.name, 'plugin.tsv');
        if (!fs.existsSync(srcTsv)) continue;
        fs.mkdirSync(path.join(nonKhsDir, entry.name), { recursive: true });
        fs.copyFileSync(srcTsv, path.join(nonKhsDir, entry.name, 'plugin.tsv'));
      }
      const nonKhsRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, nonKhsDir], {
        encoding: 'utf8',
      });
      assert.equal(nonKhsRes.status, 0, nonKhsRes.stderr);
      assert.deepEqual(parseOutputs(nonKhsRes.stdout), {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'false',
      });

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
      assert.deepEqual(
        assertAllowedLiveExternalExtra(MANIFEST, EXT_PLUGINS, emptyPluginsDir, ALLOWED_LIVE_EXTERNAL_EXTRA),
        [],
      );

      const pluginsDir = path.join(tmp, 'plugins');
      const header = 'key\tguest\trole\tsha256\tsize\thook\targs\tomit\n';

      // Verify the live identity-locked allowlist permits ONLY #2893's khs-filter + HeartCore rows
      // and rejects co-landed second kilohearts plugins or extra rows inside khs-filter/plugin.tsv.
      const khsOnlyDir = path.join(tmp, 'plugins-khs-only');
      fs.mkdirSync(path.join(khsOnlyDir, 'khs-filter'), { recursive: true });
      const khsFilterTsv = path.join(khsOnlyDir, 'khs-filter', 'plugin.tsv');
      const khsFilterBody =
        `${header}effects.khs-filter.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996\t247296\tnone\t--pdata\t-\n` +
        `effects.khs-filter.heartcore.dll\tVST3\\HeartCore.core_64\t補助\td55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e\t76642304\tnone\t--pdata\t-\n`;
      fs.writeFileSync(khsFilterTsv, khsFilterBody);
      const khsRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, khsOnlyDir], { encoding: 'utf8' });
      assert.equal(khsRes.status, 0, khsRes.stderr);
      assert.deepEqual(parseOutputs(khsRes.stdout), {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'true',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'true',
      });
      assert.deepEqual(assertAllowedLiveExternalExtra(MANIFEST, EXT_PLUGINS, khsOnlyDir, ALLOWED_LIVE_EXTERNAL_EXTRA), [
        'khs-filter',
      ]);
      fs.mkdirSync(path.join(khsOnlyDir, 'carve-eq'), { recursive: true });
      fs.writeFileSync(
        path.join(khsOnlyDir, 'carve-eq', 'plugin.tsv'),
        `${header}effects.carve-eq.carve_eq.dll\tVST3\\Carve EQ.vst3\t本体\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertAllowedLiveExternalExtra(MANIFEST, EXT_PLUGINS, khsOnlyDir, ALLOWED_LIVE_EXTERNAL_EXTRA),
        /unapproved external-extra plugin folder.*carve-eq/,
      );
      fs.rmSync(path.join(khsOnlyDir, 'carve-eq'), { recursive: true, force: true });
      fs.writeFileSync(
        khsFilterTsv,
        `${khsFilterBody}effects.khs-filter.carve_eq.dll\tVST3\\Carve EQ.vst3\t補助\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertAllowedLiveExternalExtra(MANIFEST, EXT_PLUGINS, khsOnlyDir, ALLOWED_LIVE_EXTERNAL_EXTRA),
        /unapproved external-extra binary row in khs-filter\/plugin\.tsv/,
      );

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
