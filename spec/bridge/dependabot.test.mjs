import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import {
  decideDependabotAction,
  isDependabotAllowedFiles,
  isSameRepoDependabotPr,
} from '../../pm-work/project-bridge/src/dependabot.ts';

const T0 = 1_765_000_000_000;
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);

const validPr = (overrides = {}) => ({
  number: 42,
  state: 'open',
  draft: false,
  user: { login: BOT_LOGINS.dependabot },
  head: {
    ref: 'dependabot/npm_and_yarn/app/hono-4.13.24',
    sha: SHA1,
    repo: { full_name: BRIDGE_CONFIG.repoFull },
  },
  base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
  ...overrides,
});

describe('dependabot.ts (L-110/L-120 allowlist & lifecycle)', () => {
  it('accepts strictly same-repo open non-draft dependabot/* -> main PRs', () => {
    assert.equal(isSameRepoDependabotPr(validPr(), SHA1), true);
    assert.equal(isSameRepoDependabotPr(validPr({ draft: true }), SHA1), false);
    assert.equal(isSameRepoDependabotPr(validPr({ user: { login: 'evil[bot]' } }), SHA1), false);
    assert.equal(
      isSameRepoDependabotPr(
        validPr({ head: { ref: 'dependabot/x', sha: SHA1, repo: { full_name: 'attacker/fork' } } }),
        SHA1,
      ),
      false,
    );
    assert.equal(
      isSameRepoDependabotPr(
        validPr({
          head: { ref: 'feature/not-dep', sha: SHA1, repo: { full_name: BRIDGE_CONFIG.repoFull } },
        }),
        SHA1,
      ),
      false,
    );
  });

  it('enforces strict file allowlist (app/package*.json & lift/**/Cargo.{toml,lock} only)', () => {
    assert.equal(
      isDependabotAllowedFiles([
        { filename: 'app/package.json', status: 'modified' },
        { filename: 'app/package-lock.json', status: 'modified' },
        { filename: 'lift/Cargo.toml', status: 'modified' },
        { filename: 'lift/crates/ss-pe/Cargo.toml', status: 'modified' },
        { filename: 'lift/Cargo.lock', status: 'modified' },
      ]),
      true,
    );

    assert.equal(isDependabotAllowedFiles([]), false);
    assert.equal(isDependabotAllowedFiles([{ filename: 'app/package.json', status: 'removed' }]), false);
    assert.equal(isDependabotAllowedFiles([{ filename: '.github/workflows/ci.yml', status: 'modified' }]), false);
    assert.equal(
      isDependabotAllowedFiles([{ filename: 'pm-work/project-bridge/package.json', status: 'modified' }]),
      false,
    );
    assert.equal(isDependabotAllowedFiles([{ filename: 'lift/../app/package.json', status: 'modified' }]), false);
    assert.equal(
      isDependabotAllowedFiles([
        { filename: 'app/package.json', previous_filename: '.github/evil.yml', status: 'renamed' },
      ]),
      false,
    );
  });

  it('dispatches CI once per SHA, enforces recheck cooldown, and keeps disarmed state sticky', () => {
    const allowedFiles = [{ filename: 'app/package.json', status: 'modified' }];

    const d1 = decideDependabotAction('run', validPr(), allowedFiles, null, T0, SHA1);
    assert.equal(d1.dispatch, 'ci');
    assert.equal(d1.next.state, 'Running');
    assert.equal(d1.next.dispatchedSha, SHA1);

    // Same SHA -> idempotent no-op
    const d1Dup = decideDependabotAction('run', validPr(), allowedFiles, d1.next, T0 + 5000, SHA1);
    assert.equal(d1Dup.dispatch, null);
    assert.equal(d1Dup.reason, 'already-dispatched');

    // Recheck allowed, then blocked by 120s cooldown, then allowed again
    const r1 = decideDependabotAction('recheck', validPr(), allowedFiles, d1.next, T0 + 10_000, SHA1);
    assert.equal(r1.dispatch, 'recheck');
    const r2 = decideDependabotAction('recheck', validPr(), allowedFiles, r1.next, T0 + 20_000, SHA1);
    assert.equal(r2.dispatch, null);
    assert.equal(r2.reason, 'recheck-cooldown');
    const r3 = decideDependabotAction(
      'dequeued',
      validPr(),
      allowedFiles,
      r1.next,
      T0 + 10_000 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1,
      SHA1,
    );
    assert.equal(r3.dispatch, 'recheck');

    // Disarm prevents any future dispatch
    const disarmed = decideDependabotAction('disarm', validPr(), allowedFiles, r3.next, T0 + 200_000, SHA1);
    assert.equal(disarmed.next.state, 'Disarmed');
    const afterDisarm = decideDependabotAction(
      'run',
      validPr({
        head: { ref: 'dependabot/x', sha: SHA2, repo: { full_name: BRIDGE_CONFIG.repoFull } },
      }),
      allowedFiles,
      disarmed.next,
      T0 + 300_000,
      SHA2,
    );
    assert.equal(afterDisarm.dispatch, null);
    assert.equal(afterDisarm.next.state, 'Disarmed');

    // Disallowed file auto-disarms
    const badFile = decideDependabotAction(
      'run',
      validPr(),
      [{ filename: 'guard/scan.sh', status: 'modified' }],
      null,
      T0,
      SHA1,
    );
    assert.equal(badFile.dispatch, null);
    assert.equal(badFile.next.state, 'Disarmed');
    assert.equal(badFile.reason, 'disallowed-files');
  });
});
