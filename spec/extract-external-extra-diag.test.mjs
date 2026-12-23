import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'tools/harness/extract-external-extra.sh');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function withFixture(fn) {
  const tmpDir = fs.mkdtempSync(path.join(REPO, '.tmp-ext-extra-diag-'));
  try {
    const binDir = path.join(tmpDir, 'bin');
    const storeDir = path.join(tmpDir, 'store');
    const outRoot = path.join(tmpDir, 'out');
    const cpLogPath = path.join(tmpDir, 'cp.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(storeDir, 'installers'), { recursive: true });

    function writeAwsStub(config) {
      const stubPath = path.join(binDir, 'aws');
      fs.writeFileSync(
        stubPath,
        `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const cfg = ${JSON.stringify(config)};
const args = process.argv.slice(2);
if (args[0] === 's3api' && args[1] === 'head-object') {
  const key = args[args.indexOf('--key') + 1];
  const entry = cfg.heads[key];
  if (!entry) {
    process.stderr.write('An error occurred (404) when calling the HeadObject operation: Not Found\\n');
    process.exit(254);
  }
  console.log(JSON.stringify(entry));
  process.exit(0);
}
if (args[0] === 's3' && args[1] === 'cp') {
  const src = args.find((a) => a.startsWith('s3://'));
  const dst = args[args.length - 1];
  const key = src.replace(/^s3:\\/\\/[^/]+\\//, '');
  fs.appendFileSync(cfg.cpLogPath, key + '\\n');
  fs.copyFileSync(path.join(cfg.storeDir, key), dst);
  process.exit(0);
}
process.exit(2);
`,
        { mode: 0o755 },
      );
    }

    function runExtract(manifestPath, lockPath, group = 'small') {
      return spawnSync('bash', [SCRIPT, group, outRoot, manifestPath, lockPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          AWS_ACCESS_KEY_ID: 'test-key',
          AWS_SECRET_ACCESS_KEY: 'test-secret',
        },
      });
    }

    fn({ tmpDir, storeDir, outRoot, cpLogPath, writeAwsStub, runExtract });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('L-133c: extract-external-extra.sh emits full fail-closed diagnostics for all mismatched entries in a group and deletes group_dir', () => {
  withFixture(({ tmpDir, storeDir, outRoot, cpLogPath, writeAwsStub, runExtract }) => {
    const okBuf = Buffer.from('existing-locked-installer-bytes');
    const aBuf = Buffer.from('valhalla-freq-echo-zip-payload-123456');
    const bBuf = Buffer.from('valhalla-space-modulator-zip-payload-abcdef');
    const okSha = sha256Hex(okBuf);
    const aSha = sha256Hex(aBuf);
    const bSha = sha256Hex(bBuf);
    const okEtag = 'a'.repeat(32);
    const aEtag = 'b'.repeat(32);
    const bEtag = `${'c'.repeat(32)}-2`;

    fs.writeFileSync(path.join(storeDir, 'installers', 'Existing.exe'), okBuf);
    fs.writeFileSync(path.join(storeDir, 'installers', 'NewOne.zip'), aBuf);
    fs.writeFileSync(path.join(storeDir, 'installers', 'NewTwo.zip'), bBuf);

    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/Existing.exe': { ContentLength: okBuf.length, ETag: `"${okEtag}"`, Metadata: {} },
        'installers/NewOne.zip': { ContentLength: aBuf.length, ETag: `"${aEtag}"`, Metadata: {} },
        'installers/NewTwo.zip': { ContentLength: bBuf.length, ETag: `"${bEtag}"`, Metadata: {} },
      },
    });

    const manifestPath = path.join(tmpDir, 'external-extra.tsv');
    const lockPath = path.join(tmpDir, 'artifacts.lock');
    const zeroSha = '0'.repeat(64);
    fs.writeFileSync(
      manifestPath,
      [
        `existing\tsmall\tinstallers/Existing.exe\t${okBuf.length}\tExisting plugin`,
        'new-one\tsmall\tinstallers/NewOne.zip\t1\tNew One placeholder',
        'new-two\tsmall\tinstallers/NewTwo.zip\t1\tNew Two placeholder',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      lockPath,
      [
        `installers/Existing.exe\t${okBuf.length}\t${okSha}\t${okEtag}\tExisting plugin`,
        `installers/NewOne.zip\t1\t${zeroSha}\tpending-etag-1\tNew One placeholder`,
        `installers/NewTwo.zip\t1\t${zeroSha}\tpending-etag-2\tNew Two placeholder`,
      ].join('\n') + '\n',
    );

    const res = runExtract(manifestPath, lockPath);
    assert.equal(res.status, 1, 'must fail closed with exit 1 on lock mismatch');
    assert.equal(fs.existsSync(path.join(outRoot, 'small')), false, 'group_dir must be removed on mismatch');
    assert.match(
      res.stderr,
      new RegExp(
        `extract-external-extra: lock mismatch \\(size mismatch, ci/artifacts\\.lock ETag mismatch, ci/artifacts\\.lock sha256 mismatch\\) for new-one \\(installers/NewOne\\.zip\\): remote_size=${aBuf.length} remote_etag=${aEtag} computed_sha256=${aSha} \\(manifest_size=1 lock_size=1 lock_etag=pending-etag-1 lock_sha256=${zeroSha}\\)`,
      ),
    );
    assert.match(
      res.stderr,
      new RegExp(
        `extract-external-extra: lock mismatch \\(size mismatch, ci/artifacts\\.lock ETag mismatch, ci/artifacts\\.lock sha256 mismatch\\) for new-two \\(installers/NewTwo\\.zip\\): remote_size=${bBuf.length} remote_etag=${bEtag} computed_sha256=${bSha} \\(manifest_size=1 lock_size=1 lock_etag=pending-etag-2 lock_sha256=${zeroSha}\\)`,
      ),
    );
  });
});

test('L-133c: pre-download guards reject oversized ContentLength, control-char ETag, and metadata sha256 mismatch without leaving artifacts', () => {
  withFixture(({ tmpDir, storeDir, outRoot, cpLogPath, writeAwsStub, runExtract }) => {
    const okBuf = Buffer.from('good-installer');
    const okSha = sha256Hex(okBuf);
    const okEtag = 'd'.repeat(32);
    fs.writeFileSync(path.join(storeDir, 'installers', 'Good.exe'), okBuf);

    const manifestPath = path.join(tmpDir, 'external-extra.tsv');
    const lockPath = path.join(tmpDir, 'artifacts.lock');

    // 1. Oversized ContentLength (> 4 GiB) fails closed BEFORE aws s3 cp
    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/TooBig.zip': { ContentLength: 4294967297, ETag: `"${okEtag}"`, Metadata: {} },
      },
    });
    fs.writeFileSync(manifestPath, 'too-big\tsmall\tinstallers/TooBig.zip\t1\tOversized\n');
    fs.writeFileSync(lockPath, `installers/TooBig.zip\t1\t${'0'.repeat(64)}\tpending\tOversized\n`);
    const bigRes = runExtract(manifestPath, lockPath);
    assert.equal(bigRes.status, 1);
    assert.match(bigRes.stderr, /invalid or oversized remote ContentLength/);
    assert.equal(fs.existsSync(cpLogPath), false, 'must not call aws s3 cp on oversized object');
    assert.equal(fs.existsSync(path.join(outRoot, 'small')), false);

    // 2. Control character / newline in ETag fails closed BEFORE aws s3 cp
    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/BadEtag.zip': { ContentLength: 100, ETag: '"abc\\ndef"', Metadata: {} },
      },
    });
    fs.writeFileSync(manifestPath, 'bad-etag\tsmall\tinstallers/BadEtag.zip\t1\tBad ETag\n');
    fs.writeFileSync(lockPath, `installers/BadEtag.zip\t1\t${'0'.repeat(64)}\tpending\tBad ETag\n`);
    const etagRes = runExtract(manifestPath, lockPath);
    assert.equal(etagRes.status, 1);
    assert.match(etagRes.stderr, /invalid remote ETag/);
    assert.equal(fs.existsSync(cpLogPath), false, 'must not call aws s3 cp on invalid ETag');
    assert.equal(fs.existsSync(path.join(outRoot, 'small')), false);

    // 3. R2 custom metadata sha256 mismatch fails closed immediately without emitting lock mismatch
    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/Good.exe': { ContentLength: okBuf.length, ETag: `"${okEtag}"`, Metadata: { sha256: 'f'.repeat(64) } },
      },
    });
    fs.writeFileSync(manifestPath, `good\tsmall\tinstallers/Good.exe\t${okBuf.length}\tGood\n`);
    fs.writeFileSync(lockPath, `installers/Good.exe\t${okBuf.length}\t${okSha}\t${okEtag}\tGood\n`);
    const metaRes = runExtract(manifestPath, lockPath);
    assert.equal(metaRes.status, 1);
    assert.match(metaRes.stderr, /R2 custom metadata sha256 mismatch/);
    assert.doesNotMatch(metaRes.stderr, /lock mismatch/);
    assert.equal(fs.existsSync(path.join(outRoot, 'small')), false);

    // 4. Missing R2 key after a valid first entry cleans up the entire group_dir via EXIT trap
    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/Good.exe': { ContentLength: okBuf.length, ETag: `"${okEtag}"`, Metadata: {} },
      },
    });
    fs.writeFileSync(
      manifestPath,
      [
        `good\tsmall\tinstallers/Good.exe\t${okBuf.length}\tGood`,
        'missing\tsmall\tinstallers/Missing.zip\t1\tMissing',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      lockPath,
      [
        `installers/Good.exe\t${okBuf.length}\t${okSha}\t${okEtag}\tGood`,
        `installers/Missing.zip\t1\t${'0'.repeat(64)}\tpending\tMissing`,
      ].join('\n') + '\n',
    );
    const missRes = runExtract(manifestPath, lockPath);
    assert.notEqual(missRes.status, 0);
    assert.equal(fs.existsSync(path.join(outRoot, 'small')), false, 'EXIT trap must remove prior verified entry on mid-group failure');
  });
});

test('Issue #3049: a non-kilohearts group (massive-xl, whose installer holds the 共有コア DLL onnxruntime.dll) is verified fail-closed: a SHA-256 mismatch takes nothing and removes group_dir', () => {
  withFixture(({ tmpDir, storeDir, outRoot, cpLogPath, writeAwsStub, runExtract }) => {
    const key = 'installers/Massive XL 2.0.1 Setup PC.exe';
    const buf = Buffer.from('massive-xl-installer-bytes-with-onnxruntime-core');
    const sha = sha256Hex(buf);
    const etag = 'f'.repeat(32);
    fs.writeFileSync(path.join(storeDir, 'installers', 'Massive XL 2.0.1 Setup PC.exe'), buf);
    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        [key]: { ContentLength: buf.length, ETag: `"${etag}"`, Metadata: {} },
      },
    });

    const manifestPath = path.join(tmpDir, 'external-extra.tsv');
    const lockPath = path.join(tmpDir, 'artifacts.lock');
    fs.writeFileSync(manifestPath, `massive-xl\tmassive-xl\t${key}\t${buf.length}\tMassive XL 2.0.1\n`);
    fs.writeFileSync(lockPath, `${key}\t${buf.length}\t${sha}\t${etag}\tMassive XL 2.0.1\n`);

    const res = runExtract(manifestPath, lockPath, 'massive-xl');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(fs.readFileSync(path.join(outRoot, 'massive-xl', 'Massive XL 2.0.1 Setup PC.exe')), buf);

    fs.writeFileSync(lockPath, `${key}\t${buf.length}\t${'0'.repeat(64)}\t${etag}\tMassive XL 2.0.1\n`);
    const bad = runExtract(manifestPath, lockPath, 'massive-xl');
    assert.equal(bad.status, 1, 'must fail closed with exit 1 on SHA-256 mismatch');
    assert.match(bad.stderr, /lock mismatch/);
    assert.equal(fs.existsSync(path.join(outRoot, 'massive-xl')), false, 'group_dir must be removed on mismatch');
  });
});

test('L-133c: happy path writes verified installers + .meta.txt and script contains zero forbidden bootstrap tokens', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /BOOTSTRAP|LOCK_ROW|lock-verified:\s*false/);

  withFixture(({ tmpDir, storeDir, outRoot, cpLogPath, writeAwsStub, runExtract }) => {
    const buf = Buffer.from('verified-valhalla-bytes-xyz');
    const sha = sha256Hex(buf);
    const etag = 'e'.repeat(32);
    fs.writeFileSync(path.join(storeDir, 'installers', 'Verified.zip'), buf);

    writeAwsStub({
      storeDir,
      cpLogPath,
      heads: {
        'installers/Verified.zip': { ContentLength: buf.length, ETag: `"${etag}"`, Metadata: { sha256: sha } },
      },
    });

    const manifestPath = path.join(tmpDir, 'external-extra.tsv');
    const lockPath = path.join(tmpDir, 'artifacts.lock');
    fs.writeFileSync(manifestPath, `verified-pkg\tsmall\tinstallers/Verified.zip\t${buf.length}\tVerified pkg\n`);
    fs.writeFileSync(lockPath, `installers/Verified.zip\t${buf.length}\t${sha}\t${etag}\tVerified pkg\n`);

    const res = runExtract(manifestPath, lockPath);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`verified verified-pkg \\(${buf.length} B, sha256=${sha}\\)`));
    const meta = fs.readFileSync(path.join(outRoot, 'small', 'verified-pkg.meta.txt'), 'utf8');
    assert.match(meta, /lock-verified: true\n/);
    assert.match(meta, new RegExp(`sha256: ${sha}\\n`));
    assert.deepEqual(fs.readFileSync(path.join(outRoot, 'small', 'Verified.zip')), buf);
  });
});
