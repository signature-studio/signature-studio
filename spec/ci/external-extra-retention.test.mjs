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
const RESTORE_ACTION_DIR = path.join(REPO, '.github', 'actions', 'restore-external-extra');
const EXTRA_KEYS_SCRIPT = path.join(ACTION_DIR, 'extra-keys.sh');
const EXTRACT_EXTRA_SCRIPT = path.join(REPO, 'tools', 'harness', 'extract-external-extra.sh');
const MANIFEST_GROUPS_SCRIPT = path.join(ACTION_DIR, 'manifest-groups.sh');
const NEEDED_SCRIPT = path.join(ACTION_DIR, 'needed-groups.sh');
const RETAIN_SCRIPT = path.join(ACTION_DIR, 'retain-or-clean.sh');
const WARM_SCRIPT = path.join(ACTION_DIR, 'warm-missing.sh');
const VERIFY_RESTORED_SCRIPT = path.join(RESTORE_ACTION_DIR, 'verify-restored.sh');
const MANIFEST = path.join(REPO, 'ci', 'external-extra.tsv');
const EXT_PLUGINS = path.join(REPO, 'inputs', 'external-plugins.tsv');
const CORE_INSTALLERS = path.join(REPO, 'ci', 'external-installers.txt');
const ARTIFACTS_LOCK = path.join(REPO, 'ci', 'artifacts.lock');

const GROUP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const POS_INT_RE = /^[1-9][0-9]*$/;
const BUILTIN_GUEST_RE = /^(?:Plugins|Shared|System)\\/i;
const LOCK_ROW_REF_RE = /^lock の ([1-9][0-9]*) 行目/;

function assertRegularNonSymlink(filePath, label) {
  const st = fs.lstatSync(filePath);
  assert.equal(st.isSymbolicLink(), false, `symlinked ${label} rejected: ${filePath}`);
  assert.equal(st.isFile(), true, `${label} must be a regular file: ${filePath}`);
}

function groupToKey(group) {
  return group.replace(/-/g, '_');
}

function groupToEnvSuffix(group) {
  return group.replace(/-/g, '_').toUpperCase();
}

function parseManifest(manifestPath) {
  assertRegularNonSymlink(manifestPath, 'external-extra manifest');
  const groups = [];
  const seenGroup = new Set();
  const seenSlug = new Set();
  const normOwner = new Map();
  const instGroup = new Map();
  const keyRows = new Map();

  for (const rawLine of fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    assert.equal(cols.length, 5, `malformed external-extra.tsv row (expected 5 TAB fields): ${line}`);
    const [slug, group, r2Key, sizeBytes, desc] = cols;
    assert.ok(desc.length > 0, `empty description in external-extra.tsv row: ${line}`);
    assert.ok(
      GROUP_NAME_RE.test(slug) && !seenSlug.has(slug),
      `invalid or duplicate slug in external-extra.tsv: ${slug}`,
    );
    seenSlug.add(slug);
    assert.ok(GROUP_NAME_RE.test(group) && group !== 'any', `invalid external-extra group name: ${group}`);
    assert.ok(
      r2Key.startsWith('installers/') && !r2Key.includes('..') && !r2Key.endsWith('/'),
      `invalid r2_key in external-extra.tsv: ${r2Key}`,
    );
    assert.ok(POS_INT_RE.test(sizeBytes), `invalid size_bytes in external-extra.tsv row: ${line}`);
    const norm = groupToKey(group);
    if (normOwner.has(norm)) {
      assert.equal(normOwner.get(norm), group, `colliding group key ${norm}: ${normOwner.get(norm)} vs ${group}`);
    } else {
      normOwner.set(norm, group);
    }
    const base = r2Key.replace(/^.*\//, '');
    assert.ok(base && base !== '.' && base !== '..', `invalid r2_key basename in external-extra.tsv: ${r2Key}`);
    assert.equal(
      instGroup.has(base),
      false,
      `duplicate installer basename in external-extra.tsv (${base}: ${instGroup.get(base)} vs ${group})`,
    );
    if (!seenGroup.has(group)) {
      seenGroup.add(group);
      groups.push(group);
    }
    instGroup.set(base, group);
    keyRows.set(r2Key, { group, sizeBytes });
  }
  assert.ok(groups.length > 0, `no valid group rows in ${manifestPath}`);
  return { groups, instGroup, keyRows };
}

function parseArtifactsLock(lockPath) {
  assertRegularNonSymlink(lockPath, 'artifacts lock');
  const byRowNum = new Map();
  const byKey = new Map();
  let rowNum = 0;
  for (const rawLine of fs.readFileSync(lockPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    assert.ok(cols.length >= 4, `malformed artifacts.lock row: ${line}`);
    rowNum += 1;
    const [key, sizeBytes] = cols;
    byRowNum.set(rowNum, key);
    byKey.set(key, sizeBytes);
  }
  return { byRowNum, byKey };
}

function parseCoreInstallers(coreInstallersPath) {
  assertRegularNonSymlink(coreInstallersPath, 'external-installers list');
  const keys = new Set();
  const basenames = new Set();
  for (const rawLine of fs.readFileSync(coreInstallersPath, 'utf8').split(/\r?\n/)) {
    const key = rawLine.trim();
    if (!key || key.startsWith('#')) continue;
    keys.add(key);
    basenames.add(key.replace(/^.*\//, ''));
  }
  return { keys, basenames };
}

function expectedOutputsFor(declaredGroups, neededGroupSet) {
  const out = {};
  for (const g of declaredGroups) {
    out[`need_${groupToKey(g)}`] = neededGroupSet.has(g) ? 'true' : 'false';
  }
  out.need_any = neededGroupSet.size > 0 ? 'true' : 'false';
  return out;
}

/**
 * Manifest-driven external-plugin invariant (OP-B4):
 * - Rejects symlinks across manifests, plugin directories, and plugin.tsv files.
 * - Cross-checks ci/external-extra.tsv against ci/artifacts.lock and ci/external-installers.txt.
 * - Verifies every external binary in lift/plugins/<folder>/plugin.tsv has a verified (sha256, size)
 *   row in inputs/external-plugins.tsv mapping to either a core installer (ci/external-installers.txt)
 *   or a declared group in ci/external-extra.tsv (rejecting unknown hashes, size mismatches, and
 *   unmapped installers).
 * - Cross-checks needed-groups.sh outputs (when provided) against the exact expected group flags.
 */
function assertManifestBackedExternalPlugins({
  manifestPath = MANIFEST,
  extPluginsPath = EXT_PLUGINS,
  pluginsDir,
  coreInstallersPath = CORE_INSTALLERS,
  artifactsLockPath = ARTIFACTS_LOCK,
  neededOutputs = null,
}) {
  const { groups: declaredGroups, instGroup, keyRows } = parseManifest(manifestPath);
  const declaredSet = new Set(declaredGroups);
  const lock = parseArtifactsLock(artifactsLockPath);
  const core = parseCoreInstallers(coreInstallersPath);
  assertRegularNonSymlink(extPluginsPath, 'external-plugins manifest');

  for (const [r2Key, { sizeBytes }] of keyRows.entries()) {
    assert.equal(core.keys.has(r2Key), false, `installer appears in both core and external-extra: ${r2Key}`);
    assert.equal(
      lock.byKey.get(r2Key),
      sizeBytes,
      `external-extra installer missing or size-mismatched in artifacts.lock: ${r2Key}`,
    );
  }

  const pairProvenance = new Map();
  const sizesBySha = new Map();
  const extLines = fs.readFileSync(extPluginsPath, 'utf8').split(/\r?\n/);
  for (let i = 1; i < extLines.length; i += 1) {
    const line = extLines[i];
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 10) continue;
    const installerCol = cols[1];
    const size = cols[4];
    const sha = cols[9].toLowerCase();
    if (!SHA256_RE.test(sha) || !POS_INT_RE.test(size)) continue;

    let tag;
    if (instGroup.has(installerCol)) {
      tag = `extra:${instGroup.get(installerCol)}`;
    } else {
      const lockMatch = LOCK_ROW_REF_RE.exec(installerCol);
      const lockKey = lockMatch ? lock.byRowNum.get(Number(lockMatch[1])) : null;
      if (core.basenames.has(installerCol) || (lockKey && core.keys.has(lockKey))) {
        tag = 'core';
      } else {
        tag = `unmapped:${installerCol}`;
      }
    }

    const pairKey = `${sha}\t${size}`;
    if (!pairProvenance.has(pairKey)) pairProvenance.set(pairKey, new Set());
    pairProvenance.get(pairKey).add(tag);
    if (!sizesBySha.has(sha)) sizesBySha.set(sha, new Set());
    sizesBySha.get(sha).add(size);
  }

  const dirStat = fs.lstatSync(pluginsDir);
  assert.equal(dirStat.isSymbolicLink(), false, `symlinked plugins dir rejected: ${pluginsDir}`);
  assert.equal(dirStat.isDirectory(), true, `pluginsDir must be a directory: ${pluginsDir}`);

  const expectedNeededGroups = new Set();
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

      const guest = cols[1];
      const sha = cols[3].toLowerCase();
      const size = cols[4];
      assert.match(sha, SHA256_RE, `malformed sha256 in ${entry.name}/plugin.tsv: ${sha}`);
      assert.match(size, POS_INT_RE, `malformed byte size in ${entry.name}/plugin.tsv: ${size}`);

      const pairKey = `${sha}\t${size}`;
      const tags = pairProvenance.get(pairKey);
      if (!tags && sizesBySha.has(sha)) {
        assert.fail(
          `external binary size mismatch in ${entry.name}/plugin.tsv (${guest}): sha256=${sha} size=${size}, manifest has ${[...sizesBySha.get(sha)].join(',')}`,
        );
      }

      const isExternalGuest = !BUILTIN_GUEST_RE.test(guest);
      if (isExternalGuest) {
        assert.ok(
          tags,
          `unknown/unverified external binary in ${entry.name}/plugin.tsv (${guest}): (${sha}, ${size}) not found in inputs/external-plugins.tsv`,
        );
        for (const tag of tags) {
          assert.equal(
            tag.startsWith('unmapped:'),
            false,
            `external binary in ${entry.name}/plugin.tsv (${guest}) maps to undeclared installer/group (${tag})`,
          );
        }
      }

      if (tags) {
        assert.equal(
          isExternalGuest,
          true,
          `external binary in ${entry.name}/plugin.tsv masquerades under built-in guest path (${guest})`,
        );
        for (const tag of tags) {
          assert.equal(
            tag.startsWith('unmapped:'),
            false,
            `external binary in ${entry.name}/plugin.tsv (${guest}) maps to undeclared installer/group (${tag})`,
          );
          if (!tag.startsWith('extra:')) continue;
          const group = tag.slice('extra:'.length);
          assert.ok(
            declaredSet.has(group),
            `external-extra binary in ${entry.name}/plugin.tsv maps to undeclared group: ${group}`,
          );
          expectedNeededGroups.add(group);
          matchedFolders.add(entry.name);
        }
      }
    }
  }

  const expectedNeededOutputs = expectedOutputsFor(declaredGroups, expectedNeededGroups);
  if (neededOutputs !== null) {
    assert.deepEqual(
      neededOutputs,
      expectedNeededOutputs,
      'needed-groups.sh group flags must exactly match manifest-resolved external-extra groups',
    );
  }

  return {
    declaredGroups,
    expectedNeededGroups: [...expectedNeededGroups].sort(),
    expectedNeededOutputs,
    matchedFolders: [...matchedFolders].sort(),
  };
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

describe('setup-external-extra retention, dynamic manifest groups & ci.yml build-engine wiring (S3b / PEX-20 / OP-B4)', () => {
  it('orders setup-external-extra after setup-engine-assets, matches every declared ci/external-extra.tsv group dynamically, and enforces strict R2_ARTIFACT & OIDC isolation', () => {
    const { groups: declaredGroups } = parseManifest(MANIFEST);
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

    const artSteps = actionSteps.filter((b) => b.includes('r2-art-key-id'));
    assert.equal(artSteps.length, 1, 'only warm-missing.sh may receive R2_ARTIFACT credentials');
    assert.match(artSteps[0], /github\.event_name != 'merge_group'/);
    assert.match(artSteps[0], /warm-missing\.sh/);

    const saveSteps = actionSteps.filter((b) => b.includes('uses: runs-on/cache/save@v5.0.7'));
    assert.equal(saveSteps.length, declaredGroups.length);
    for (const s of saveSteps) {
      assert.match(s, /github\.event_name != 'merge_group'/);
    }

    const lastStep = actionSteps[actionSteps.length - 1];
    assert.match(lastStep, /retain-or-clean\.sh/);
    assert.match(lastStep, /EXTRA_GROUPS:\s*\$\{\{\s*steps\.extra-keys\.outputs\.groups\s*\}\}/);
    assert.equal(lastStep.includes('rm -rf lift/out-app/external-extra'), false);

    const restoreActionText = fs.readFileSync(path.join(RESTORE_ACTION_DIR, 'action.yml'), 'utf8');
    const restoreSteps = extractStepsBlocks(restoreActionText, 4);
    const restoreVerifyStep = restoreSteps[restoreSteps.length - 1];
    assert.match(restoreVerifyStep, /verify-restored\.sh/);
    assert.match(restoreVerifyStep, /ACTIONS_ID_TOKEN_REQUEST_TOKEN/);
    assert.match(restoreVerifyStep, /ACTIONS_ID_TOKEN_REQUEST_URL/);

    // Every group declared in ci/external-extra.tsv must have matching composite cache steps in both actions.
    for (const group of declaredGroups) {
      const keyName = groupToKey(group);
      const envSuffix = groupToEnvSuffix(group);
      const stepId = `ext-${group}`;
      const flag = `need_${keyName}`;

      const step = actionSteps.find((b) => b.includes(`id: ${stepId}`));
      assert.ok(step, `setup-external-extra restore step ${stepId} missing for declared group ${group}`);
      assert.match(step, /uses: runs-on\/cache\/restore@v5\.0\.7/);
      assert.match(step, new RegExp(`path: lift/out-app/external-extra/${group}\\b`));
      assert.match(
        step,
        new RegExp(`key: external-extra-${group}-\\$\\{\\{\\s*steps\\.extra-keys\\.outputs\\.${keyName}\\s*\\}\\}`),
      );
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

      assert.match(
        artSteps[0],
        new RegExp(`steps\\.${stepId}\\.outputs\\.cache-hit != 'true'`),
        `warm-missing.sh condition missing cache-hit check for ${group}`,
      );
      assert.match(
        artSteps[0],
        new RegExp(`HIT_${envSuffix}:\\s*\\$\\{\\{\\s*steps\\.${stepId}\\.outputs\\.cache-hit\\s*\\}\\}`),
        `warm-missing.sh env missing HIT_${envSuffix}`,
      );

      const saveStep = saveSteps.find((b) => b.includes(`path: lift/out-app/external-extra/${group}`));
      assert.ok(saveStep, `setup-external-extra save step missing for declared group ${group}`);
      assert.match(saveStep, new RegExp(`steps\\.${stepId}\\.outputs\\.cache-hit != 'true'`));

      assert.match(
        lastStep,
        new RegExp(`NEED_${envSuffix}:\\s*\\$\\{\\{\\s*steps\\.extra-keys\\.outputs\\.${flag}\\s*\\}\\}`),
        `retain-or-clean.sh env missing NEED_${envSuffix}`,
      );

      const workerRestore = restoreSteps.find((b) => b.includes(`path: lift/out-app/external-extra/${group}`));
      assert.ok(workerRestore, `restore-external-extra step missing for declared group ${group}`);
      assert.match(workerRestore, /uses: runs-on\/cache\/restore@v5\.0\.7/);
      assert.match(
        workerRestore,
        new RegExp(`key: external-extra-${group}-\\$\\{\\{\\s*steps\\.extra-keys\\.outputs\\.${keyName}\\s*\\}\\}`),
      );
    }

    // All external-extra shell helper scripts must have ZERO hardcoded group names.
    const groupRe = new RegExp(`\\b(?:${declaredGroups.join('|')})\\b`, 'i');
    for (const scriptPath of [
      EXTRACT_EXTRA_SCRIPT,
      MANIFEST_GROUPS_SCRIPT,
      NEEDED_SCRIPT,
      path.join(ACTION_DIR, 'extra-keys.sh'),
      WARM_SCRIPT,
      RETAIN_SCRIPT,
      VERIFY_RESTORED_SCRIPT,
    ]) {
      const nonComments = fs
        .readFileSync(scriptPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !l.trimStart().startsWith('#'))
        .join('\n');
      assert.doesNotMatch(
        nonComments,
        groupRe,
        `${path.relative(REPO, scriptPath)} must derive groups dynamically from ci/external-extra.tsv without hardcoded group names`,
      );
    }

    const verifyExtract = fs.readFileSync(
      path.join(REPO, '.github', 'actions', 'setup-engine-toolchain', 'verify-extract.sh'),
      'utf8',
    );
    assert.match(verifyExtract, /trap 'rm -rf "\$va" lift\/out-app\/external-extra lift\/out-app\/external-vst3;/);
  });

  it('manifest-driven live invariant and needed-groups.sh validate live lift/plugins, reject unknown hashes/mismatches/symlinks, and dynamically resolve declared and custom groups', () => {
    const livePluginsDir = path.join(REPO, 'lift', 'plugins');
    const repoRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, livePluginsDir], {
      encoding: 'utf8',
    });
    assert.equal(repoRes.status, 0, repoRes.stderr);
    const liveOutputs = parseOutputs(repoRes.stdout);
    const liveAudit = assertManifestBackedExternalPlugins({
      manifestPath: MANIFEST,
      extPluginsPath: EXT_PLUGINS,
      pluginsDir: livePluginsDir,
      neededOutputs: liveOutputs,
    });
    assert.deepEqual(liveOutputs, liveAudit.expectedNeededOutputs);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-needed-groups-'));
    try {
      const header = 'key\tguest\trole\tsha256\tsize\thook\targs\tomit\n';

      // Empty plugins dir -> every declared group is false.
      const emptyPluginsDir = path.join(tmp, 'plugins-empty');
      fs.mkdirSync(emptyPluginsDir, { recursive: true });
      const emptyRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, emptyPluginsDir], {
        encoding: 'utf8',
      });
      assert.equal(emptyRes.status, 0, emptyRes.stderr);
      const emptyOutputs = parseOutputs(emptyRes.stdout);
      assert.deepEqual(emptyOutputs, {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'false',
      });
      assertManifestBackedExternalPlugins({ pluginsDir: emptyPluginsDir, neededOutputs: emptyOutputs });

      // Core external installers (OTT flat + Serum 2 nested VST3 bundle) belong to ci/external-installers.txt, NOT external-extra.
      const pluginsDir = path.join(tmp, 'plugins');
      fs.mkdirSync(path.join(pluginsDir, 'ott'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'ott', 'plugin.tsv'),
        `${header}effects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a\t3244032\tnone\t\t-\n`,
      );
      fs.mkdirSync(path.join(pluginsDir, 'serum2'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'serum2', 'plugin.tsv'),
        `${header}generators.serum2.serum2.dll\tVST3\\Serum2.vst3\\Contents\\x86_64-win\\Serum2.vst3\t本体\t501e7bb3dd9cafe416b3412df3d4e084c01b7468201e5690b9009d7ecd4e5283\t19236864\tnone\t\t-\n`,
      );
      const coreRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, pluginsDir], { encoding: 'utf8' });
      assert.equal(coreRes.status, 0, coreRes.stderr);
      const coreOutputs = parseOutputs(coreRes.stdout);
      assert.equal(coreOutputs.need_any, 'false');
      assertManifestBackedExternalPlugins({ pluginsDir, neededOutputs: coreOutputs });

      // Single and multi-plugin Kilohearts trees both pass the manifest-driven invariant with zero per-plugin hardcoding.
      const khsDir = path.join(tmp, 'plugins-khs');
      fs.mkdirSync(path.join(khsDir, 'khs-filter'), { recursive: true });
      fs.writeFileSync(
        path.join(khsDir, 'khs-filter', 'plugin.tsv'),
        `${header}effects.khs-filter.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996\t247296\tnone\t--pdata\t-\n` +
          `effects.khs-filter.heartcore.dll\tProgramData\\Kilohearts\\HeartCore.core_64\t補助\td55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e\t76642304\tnone\t--pdata\t-\n`,
      );
      fs.mkdirSync(path.join(khsDir, 'carve-eq'), { recursive: true });
      fs.writeFileSync(
        path.join(khsDir, 'carve-eq', 'plugin.tsv'),
        `${header}effects.carve-eq.carve_eq.dll\tVST3\\Carve EQ.vst3\t本体\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t\t-\n`,
      );
      const khsRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, khsDir], { encoding: 'utf8' });
      assert.equal(khsRes.status, 0, khsRes.stderr);
      const khsOutputs = parseOutputs(khsRes.stdout);
      assert.deepEqual(khsOutputs, {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'true',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'true',
      });
      const khsAudit = assertManifestBackedExternalPlugins({ pluginsDir: khsDir, neededOutputs: khsOutputs });
      assert.deepEqual(khsAudit.matchedFolders, ['carve-eq', 'khs-filter']);

      // Negative 1: Reject mismatched group flags.
      assert.throws(
        () =>
          assertManifestBackedExternalPlugins({
            pluginsDir: khsDir,
            neededOutputs: { ...khsOutputs, need_kilohearts: 'false', need_any: 'false' },
          }),
        /must exactly match manifest-resolved external-extra groups/,
      );

      // Negative 2: Reject unknown/unverified SHA-256 in external plugin.tsv.
      const badUnknownDir = path.join(tmp, 'plugins-unknown-hash');
      fs.mkdirSync(path.join(badUnknownDir, 'bogus'), { recursive: true });
      fs.writeFileSync(
        path.join(badUnknownDir, 'bogus', 'plugin.tsv'),
        `${header}effects.bogus.bogus.dll\tVST3\\Bogus.vst3\t本体\t${'f'.repeat(64)}\t4096\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertManifestBackedExternalPlugins({ pluginsDir: badUnknownDir }),
        /unknown\/unverified external binary/,
      );

      // Negative 3: Reject tampered byte size for a known external SHA-256.
      const badSizeDir = path.join(tmp, 'plugins-bad-size');
      fs.mkdirSync(path.join(badSizeDir, 'khs-filter'), { recursive: true });
      fs.writeFileSync(
        path.join(badSizeDir, 'khs-filter', 'plugin.tsv'),
        `${header}effects.khs-filter.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996\t999999\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertManifestBackedExternalPlugins({ pluginsDir: badSizeDir }),
        /external binary size mismatch/,
      );

      // Negative 4: Reject external binary in inputs/external-plugins.tsv whose installer has no declared group.
      const unmappedSha = 'c'.repeat(64);
      const extWithUnmapped = path.join(tmp, 'external-plugins-unmapped.tsv');
      fs.writeFileSync(
        extWithUnmapped,
        `${fs.readFileSync(EXT_PLUGINS, 'utf8')}RogueSynth\tRogueInstaller.exe\tVST3\tRogueSynth.vst3\t65536\t-\tkernel32.dll\t0\t-\t${unmappedSha}\n`,
      );
      const unmappedDir = path.join(tmp, 'plugins-unmapped');
      fs.mkdirSync(path.join(unmappedDir, 'rogue-synth'), { recursive: true });
      fs.writeFileSync(
        path.join(unmappedDir, 'rogue-synth', 'plugin.tsv'),
        `${header}generators.rogue-synth.rogue.dll\tVST3\\RogueSynth.vst3\t本体\t${unmappedSha}\t65536\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertManifestBackedExternalPlugins({ extPluginsPath: extWithUnmapped, pluginsDir: unmappedDir }),
        /maps to undeclared installer\/group/,
      );

      // Negative 4b: Reject external binary masquerading under a built-in Plugins\ guest path
      // (closes bypass against auto-merge-gate.mjs touchesExternalPluginManifest built-in filter).
      const masqueradeDir = path.join(tmp, 'plugins-masquerade');
      fs.mkdirSync(path.join(masqueradeDir, 'sneaky'), { recursive: true });
      fs.writeFileSync(
        path.join(masqueradeDir, 'sneaky', 'plugin.tsv'),
        `${header}effects.sneaky.sneaky.dll\tPlugins\\Fruity\\Effects\\Sneaky\\Sneaky_x64.dll\t本体\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t\t-\n`,
      );
      assert.throws(
        () => assertManifestBackedExternalPlugins({ pluginsDir: masqueradeDir }),
        /masquerades under built-in guest path/,
      );

      // Negative 5: Reject symlinked plugin.tsv and symlinked plugin dir.
      const symPluginDir = path.join(tmp, 'plugins-sym');
      fs.mkdirSync(path.join(symPluginDir, 'ott'), { recursive: true });
      fs.symlinkSync(path.join(pluginsDir, 'ott', 'plugin.tsv'), path.join(symPluginDir, 'ott', 'plugin.tsv'));
      assert.throws(
        () => assertManifestBackedExternalPlugins({ pluginsDir: symPluginDir }),
        /symlinked plugin\.tsv rejected/,
      );
      const symNeededRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, EXT_PLUGINS, symPluginDir], {
        encoding: 'utf8',
      });
      assert.notEqual(symNeededRes.status, 0, 'needed-groups.sh must reject symlinked plugin.tsv');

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
      const twoOutputs = parseOutputs(twoRes.stdout);
      assert.deepEqual(twoOutputs, {
        need_small: 'true',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'true',
        need_any: 'true',
      });
      assertManifestBackedExternalPlugins({ pluginsDir, neededOutputs: twoOutputs });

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
        `${header}effects.chroma.chroma.dll\tVST3\\Chroma.vst3\\Contents\\x86_64-win\\Chroma.vst3\t本体\t${chromaSha}\t11875328\tnone\t\t-\n`,
      );
      const chromaRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, extWithBundles, chromaOnlyDir], {
        encoding: 'utf8',
      });
      assert.equal(chromaRes.status, 0, chromaRes.stderr);
      const chromaOutputs = parseOutputs(chromaRes.stdout);
      assert.deepEqual(chromaOutputs, {
        need_small: 'true',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_any: 'true',
      });
      assertManifestBackedExternalPlugins({
        extPluginsPath: extWithBundles,
        pluginsDir: chromaOnlyDir,
        neededOutputs: chromaOutputs,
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
      const allOutputs = parseOutputs(allRes.stdout);
      assert.deepEqual(allOutputs, {
        need_small: 'true',
        need_massive_xl: 'true',
        need_kilohearts: 'true',
        need_bundles: 'true',
        need_softube: 'true',
        need_any: 'true',
      });
      assertManifestBackedExternalPlugins({
        extPluginsPath: extWithBundles,
        pluginsDir,
        neededOutputs: allOutputs,
      });

      // Dynamic new-group test: adding a brand-new 6th group (synth-pack) to external-extra.tsv flows through
      // manifest-groups.sh, needed-groups.sh, and the manifest invariant with zero script edits.
      const synthSha = 'b'.repeat(64);
      const extManifest6 = path.join(tmp, 'external-extra-6.tsv');
      fs.writeFileSync(
        extManifest6,
        `${fs.readFileSync(MANIFEST, 'utf8')}synth-one\tsynth-pack\tinstallers/SynthOne.zip\t1234567\tSynthOne 1.0 (VST3 zip)\n`,
      );
      const lockWith6 = path.join(tmp, 'artifacts-6.lock');
      fs.writeFileSync(
        lockWith6,
        `${fs.readFileSync(ARTIFACTS_LOCK, 'utf8')}installers/SynthOne.zip\t1234567\t${'d'.repeat(64)}\tdeadbeef-1\tSynthOne 1.0\n`,
      );
      const extPlugins6 = path.join(tmp, 'external-plugins-6.tsv');
      fs.writeFileSync(
        extPlugins6,
        `${fs.readFileSync(EXT_PLUGINS, 'utf8')}SynthOne\tSynthOne.zip\tVST3\tSynthOne.vst3/Contents/x86_64-win/SynthOne.vst3\t987654\t-\tkernel32.dll\t0\t-\t${synthSha}\n`,
      );
      const synthOnlyDir = path.join(tmp, 'plugins-synth6');
      fs.mkdirSync(path.join(synthOnlyDir, 'synth-one'), { recursive: true });
      fs.writeFileSync(
        path.join(synthOnlyDir, 'synth-one', 'plugin.tsv'),
        `${header}generators.synth-one.synth_one.dll\tVST3\\SynthOne.vst3\\Contents\\x86_64-win\\SynthOne.vst3\t本体\t${synthSha}\t987654\tnone\t\t-\n`,
      );
      const grpRes = spawnSync('bash', [MANIFEST_GROUPS_SCRIPT, extManifest6], { encoding: 'utf8' });
      assert.equal(grpRes.status, 0, grpRes.stderr);
      assert.deepEqual(grpRes.stdout.trim().split('\n'), [
        'small',
        'massive-xl',
        'kilohearts',
        'bundles',
        'softube',
        'synth-pack',
      ]);

      // Real tools/harness/extract-external-extra.sh --keys dynamically hashes all 6 manifest groups (including synth-pack)
      // and single-group fetch rejects undeclared groups fail-closed.
      const realKeysRes = spawnSync(
        'bash',
        [EXTRACT_EXTRA_SCRIPT, '--keys', extManifest6, lockWith6, EXTRACT_EXTRA_SCRIPT],
        { encoding: 'utf8' },
      );
      assert.equal(realKeysRes.status, 0, realKeysRes.stderr);
      const realKeys = parseOutputs(realKeysRes.stdout);
      assert.deepEqual(Object.keys(realKeys), [
        'small',
        'massive_xl',
        'kilohearts',
        'bundles',
        'softube',
        'synth_pack',
      ]);
      for (const digest of Object.values(realKeys)) {
        assert.match(digest, SHA256_RE, `expected 64-hex cache digest, got: ${digest}`);
      }
      const undeclaredExtractRes = spawnSync(
        'bash',
        [EXTRACT_EXTRA_SCRIPT, 'undeclared-group', path.join(tmp, 'unused-out'), extManifest6, lockWith6],
        {
          encoding: 'utf8',
          env: { ...process.env, AWS_ACCESS_KEY_ID: 'dummy', AWS_SECRET_ACCESS_KEY: 'dummy' },
        },
      );
      assert.equal(
        undeclaredExtractRes.status,
        2,
        'extract-external-extra.sh must reject undeclared group with exit 2',
      );

      const needed6Res = spawnSync('bash', [NEEDED_SCRIPT, extManifest6, extPlugins6, synthOnlyDir], {
        encoding: 'utf8',
      });
      assert.equal(needed6Res.status, 0, needed6Res.stderr);
      const needed6Outputs = parseOutputs(needed6Res.stdout);
      assert.deepEqual(needed6Outputs, {
        need_small: 'false',
        need_massive_xl: 'false',
        need_kilohearts: 'false',
        need_bundles: 'false',
        need_softube: 'false',
        need_synth_pack: 'true',
        need_any: 'true',
      });
      assertManifestBackedExternalPlugins({
        manifestPath: extManifest6,
        extPluginsPath: extPlugins6,
        pluginsDir: synthOnlyDir,
        artifactsLockPath: lockWith6,
        neededOutputs: needed6Outputs,
      });

      // Empty dir with 6-group manifest dynamically emits all 6 need_*=false flags.
      const empty6Res = spawnSync('bash', [NEEDED_SCRIPT, extManifest6, extPlugins6, emptyPluginsDir], {
        encoding: 'utf8',
      });
      assert.equal(empty6Res.status, 0, empty6Res.stderr);
      assert.equal(parseOutputs(empty6Res.stdout).need_synth_pack, 'false');

      // manifest-groups.sh, needed-groups.sh, extract-external-extra.sh, verify-restored.sh, and parseManifest
      // enforce identical schema rules: reject reserved group 'any', duplicate slugs, bad r2_key prefix, and
      // duplicate installer basenames across groups.
      const badAnyManifest = path.join(tmp, 'bad-any.tsv');
      fs.writeFileSync(badAnyManifest, 'foo\tany\tinstallers/Foo.zip\t1234\tFoo\n');
      assert.notEqual(spawnSync('bash', [MANIFEST_GROUPS_SCRIPT, badAnyManifest], { encoding: 'utf8' }).status, 0);
      assert.notEqual(
        spawnSync('bash', [NEEDED_SCRIPT, badAnyManifest, extPlugins6, emptyPluginsDir], { encoding: 'utf8' }).status,
        0,
        'needed-groups.sh must fail closed on malformed manifest even with empty plugins dir',
      );
      const dupBaseManifest = path.join(tmp, 'dup-base.tsv');
      fs.writeFileSync(
        dupBaseManifest,
        'foo-a\tsmall\tinstallers/a/Same.zip\t1234\tFoo A\nfoo-b\tbundles\tinstallers/b/Same.zip\t1234\tFoo B\n',
      );
      assert.notEqual(spawnSync('bash', [MANIFEST_GROUPS_SCRIPT, dupBaseManifest], { encoding: 'utf8' }).status, 0);
      assert.notEqual(
        spawnSync('bash', [NEEDED_SCRIPT, dupBaseManifest, extPlugins6, emptyPluginsDir], { encoding: 'utf8' }).status,
        0,
      );
      assert.notEqual(
        spawnSync('bash', [EXTRACT_EXTRA_SCRIPT, '--keys', dupBaseManifest, lockWith6, EXTRACT_EXTRA_SCRIPT], {
          encoding: 'utf8',
        }).status,
        0,
      );
      assert.throws(() => parseManifest(dupBaseManifest), /duplicate installer basename/);

      // Fail-closed symlink rejection.
      const symLink = path.join(tmp, 'sym-plugins.tsv');
      fs.symlinkSync(EXT_PLUGINS, symLink);
      const symRes = spawnSync('bash', [NEEDED_SCRIPT, MANIFEST, symLink, pluginsDir], { encoding: 'utf8' });
      assert.notEqual(symRes.status, 0, 'symlinked external-plugins.tsv must be rejected');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retain-or-clean.sh, verify-restored.sh, and warm-missing.sh operate dynamically from manifest groups and fail closed on missing/undeclared/symlinked groups', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-retain-clean-'));
    try {
      const root = path.join(tmp, 'external-extra');
      fs.mkdirSync(path.join(root, 'small'), { recursive: true });
      fs.mkdirSync(path.join(root, 'massive-xl'), { recursive: true });
      fs.writeFileSync(path.join(root, 'small', 'valhalla-room.meta.txt'), 'lock-verified: true\n');
      fs.writeFileSync(path.join(root, 'massive-xl', 'massive-xl.meta.txt'), 'lock-verified: true\n');

      // Retain small, prune massive-xl.
      const keepSmall = spawnSync('bash', [RETAIN_SCRIPT, root, MANIFEST], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SMALL: 'true', NEED_MASSIVE_XL: 'false' },
      });
      assert.equal(keepSmall.status, 0, keepSmall.stderr);
      assert.equal(fs.existsSync(path.join(root, 'small', 'valhalla-room.meta.txt')), true);
      assert.equal(fs.existsSync(path.join(root, 'massive-xl')), false);

      // Fail closed when a required group is missing (e.g. merge_group cache miss).
      const missRes = spawnSync('bash', [RETAIN_SCRIPT, root, MANIFEST], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SMALL: 'true', NEED_KILOHEARTS: 'true' },
      });
      assert.notEqual(missRes.status, 0, 'missing required group must fail closed');

      // Fail closed when a required group lacks *.meta.txt.
      fs.mkdirSync(path.join(root, 'softube'), { recursive: true });
      const noMetaRes = spawnSync('bash', [RETAIN_SCRIPT, root, MANIFEST], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SOFTUBE: 'true' },
      });
      assert.notEqual(noMetaRes.status, 0, 'required group without *.meta.txt must fail closed');

      // Fail closed on symlinked group directory.
      fs.rmSync(path.join(root, 'softube'), { recursive: true, force: true });
      fs.symlinkSync(path.join(root, 'small'), path.join(root, 'softube'));
      const symRes = spawnSync('bash', [RETAIN_SCRIPT, root, MANIFEST], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SOFTUBE: 'true' },
      });
      assert.notEqual(symRes.status, 0, 'symlinked group dir must fail closed');
      fs.unlinkSync(path.join(root, 'softube'));

      // Dynamic new 6th group via manifest + EXTRA_GROUPS env var, plus pruning stray undeclared dirs.
      const extManifest6 = path.join(tmp, 'external-extra-6.tsv');
      fs.writeFileSync(
        extManifest6,
        `${fs.readFileSync(MANIFEST, 'utf8')}synth-one\tsynth-pack\tinstallers/SynthOne.zip\t1234567\tSynthOne 1.0\n`,
      );
      fs.mkdirSync(path.join(root, 'synth-pack'), { recursive: true });
      fs.writeFileSync(path.join(root, 'synth-pack', 'synth-one.meta.txt'), 'lock-verified: true\n');
      fs.mkdirSync(path.join(root, 'stray-dir'), { recursive: true });
      const keepSynth = spawnSync('bash', [RETAIN_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SYNTH_PACK: 'true', NEED_SMALL: 'false' },
      });
      assert.equal(keepSynth.status, 0, keepSynth.stderr);
      assert.equal(fs.existsSync(path.join(root, 'synth-pack', 'synth-one.meta.txt')), true);
      assert.equal(fs.existsSync(path.join(root, 'small')), false);
      assert.equal(fs.existsSync(path.join(root, 'stray-dir')), false);

      // EXTRA_GROUPS env var overrides manifest discovery and rejects invalid group tokens fail-closed.
      const keepViaEnv = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, EXTRA_GROUPS: 'small,synth-pack', NEED_SYNTH_PACK: 'true', NEED_SMALL: 'false' },
      });
      assert.equal(keepViaEnv.status, 0, keepViaEnv.stderr);
      assert.equal(fs.existsSync(path.join(root, 'synth-pack', 'synth-one.meta.txt')), true);

      const badGroupsEnv = spawnSync('bash', [RETAIN_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, EXTRA_GROUPS: 'small,../escape', NEED_SMALL: 'true' },
      });
      assert.notEqual(badGroupsEnv.status, 0, 'invalid EXTRA_GROUPS env token must fail closed');

      // Fail closed when EXTRA_GROUPS is empty and no explicit CLI manifest argument is supplied (prevents untrusted workspace fallback in CI).
      const emptyEnvNoArg = spawnSync('bash', [RETAIN_SCRIPT, root], {
        encoding: 'utf8',
        env: { ...process.env, EXTRA_GROUPS: '', NEED_SYNTH_PACK: 'true' },
      });
      assert.notEqual(
        emptyEnvNoArg.status,
        0,
        'retain-or-clean.sh must fail closed when EXTRA_GROUPS is empty and no manifest arg is given',
      );

      // restore-external-extra/verify-restored.sh validates dynamic manifest groups and rejects undeclared/traversal/symlinked/missing groups.
      const vrOk = spawnSync('bash', [VERIFY_RESTORED_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, REQ_GROUPS: 'synth-pack' },
      });
      assert.equal(vrOk.status, 0, vrOk.stderr);

      const vrUndeclared = spawnSync('bash', [VERIFY_RESTORED_SCRIPT, root, MANIFEST], {
        encoding: 'utf8',
        env: { ...process.env, REQ_GROUPS: 'synth-pack' },
      });
      assert.notEqual(vrUndeclared.status, 0, 'undeclared group must fail closed in verify-restored.sh');

      const vrTraversal = spawnSync('bash', [VERIFY_RESTORED_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, REQ_GROUPS: '../escape' },
      });
      assert.notEqual(vrTraversal.status, 0, 'path traversal group must fail closed in verify-restored.sh');

      const vrMiss = spawnSync('bash', [VERIFY_RESTORED_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, REQ_GROUPS: 'small' },
      });
      assert.notEqual(vrMiss.status, 0, 'missing restored group must fail closed in verify-restored.sh');

      const vrEmpty = spawnSync('bash', [VERIFY_RESTORED_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, REQ_GROUPS: '' },
      });
      assert.notEqual(vrEmpty.status, 0, 'empty REQ_GROUPS must fail closed in verify-restored.sh');

      // When no groups are needed, prune the entire external-extra directory.
      const cleanAll = spawnSync('bash', [RETAIN_SCRIPT, root, extManifest6], {
        encoding: 'utf8',
        env: { ...process.env, NEED_SYNTH_PACK: 'false' },
      });
      assert.equal(cleanAll.status, 0, cleanAll.stderr);
      assert.equal(fs.existsSync(root), false);

      // warm-missing.sh dynamically iterates groups declared in ci/external-extra.tsv and only extracts cache-miss groups.
      const fakeRepo = path.join(tmp, 'fake-repo');
      const runnerTemp = path.join(tmp, 'runner-temp');
      const extractLog = path.join(tmp, 'warm-extract.log');
      fs.mkdirSync(path.join(fakeRepo, 'tools', 'harness'), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, 'ci'), { recursive: true });
      fs.mkdirSync(runnerTemp, { recursive: true });
      fs.copyFileSync(extManifest6, path.join(fakeRepo, 'ci', 'external-extra.tsv'));
      fs.copyFileSync(ARTIFACTS_LOCK, path.join(fakeRepo, 'ci', 'artifacts.lock'));
      fs.writeFileSync(
        path.join(fakeRepo, 'tools', 'harness', 'setup-trusted-ref.sh'),
        `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  create)
    rm -rf "$2"
    mkdir -p "$2/tools/harness" "$2/ci"
    cp "${path.join(fakeRepo, 'tools', 'harness', 'extract-external-extra.sh')}" "$2/tools/harness/extract-external-extra.sh"
    cp "${path.join(fakeRepo, 'ci', 'external-extra.tsv')}" "$2/ci/external-extra.tsv"
    cp "${path.join(fakeRepo, 'ci', 'artifacts.lock')}" "$2/ci/artifacts.lock"
    ;;
  cleanup) rm -rf "$2" ;;
esac
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(fakeRepo, 'tools', 'harness', 'extract-external-extra.sh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$1" >> "${extractLog}"
`,
        { mode: 0o755 },
      );
      const warmRes = spawnSync('bash', [WARM_SCRIPT], {
        cwd: fakeRepo,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: runnerTemp,
          GITHUB_EVENT_NAME: 'push',
          HIT_SMALL: 'true',
          HIT_MASSIVE_XL: 'true',
          HIT_KILOHEARTS: 'false',
          HIT_BUNDLES: 'true',
          HIT_SOFTUBE: 'true',
          HIT_SYNTH_PACK: '',
        },
      });
      assert.equal(warmRes.status, 0, warmRes.stderr);
      assert.deepEqual(fs.readFileSync(extractLog, 'utf8').trim().split('\n'), ['kilohearts', 'synth-pack']);

      // extra-keys.sh running the real extract-external-extra.sh --keys dynamically emits digests, groups=,
      // and need_<group>=false for all 6 declared manifest groups when RETAIN_NEEDED=false.
      const lockWith6 = path.join(tmp, 'artifacts-6-warm.lock');
      fs.writeFileSync(
        lockWith6,
        `${fs.readFileSync(ARTIFACTS_LOCK, 'utf8')}installers/SynthOne.zip\t1234567\t${'d'.repeat(64)}\tdeadbeef-1\tSynthOne 1.0\n`,
      );
      fs.copyFileSync(EXTRACT_EXTRA_SCRIPT, path.join(fakeRepo, 'tools', 'harness', 'extract-external-extra.sh'));
      fs.copyFileSync(lockWith6, path.join(fakeRepo, 'ci', 'artifacts.lock'));
      const ghOut = path.join(tmp, 'extra-keys.out');
      fs.writeFileSync(ghOut, '');
      const extraKeysRes = spawnSync('bash', [EXTRA_KEYS_SCRIPT], {
        cwd: fakeRepo,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: runnerTemp,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_OUTPUT: ghOut,
          RETAIN_NEEDED: 'false',
        },
      });
      assert.equal(extraKeysRes.status, 0, extraKeysRes.stderr);
      const ekOut = parseOutputs(fs.readFileSync(ghOut, 'utf8'));
      assert.match(ekOut.synth_pack, SHA256_RE);
      assert.equal(ekOut.groups, 'small,massive-xl,kilohearts,bundles,softube,synth-pack');
      assert.equal(ekOut.need_synth_pack, 'false');
      assert.equal(ekOut.need_any, 'false');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
