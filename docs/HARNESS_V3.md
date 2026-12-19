# docs/HARNESS_V3.md — Harness V3 Architecture

Maintainer reference for the autonomous harness. Worker rules live in `AGENTS.md`, owner directives in `pm-work/ledger/instructions.tsv` (`L-*`), agent design decisions in `docs/DECISIONS.md` (`ADR-*`). This file does not restate any of them. Harness V3 was adopted in ADR-008 through ADR-011.

## 1. Components

| Component | Path | Role |
|---|---|---|
| `oc-bridge` Worker | `pm-work/project-bridge/` (`cloudflare.config.ts`, `src/`) | Single source of orchestration state: SQLite Durable Object `BridgeStateDO` (singleton) with tables `issues`, `idempotency_keys`, `dependabot_prs`, `kv_meta`. Pure `state-machine.ts` (no I/O). Also exports the `ClientErrorBridge` RPC used by the `signature-studio` Worker through Service Binding `PROJECT_BRIDGE` (`L-129`). |
| Workflows | `.github/workflows/{ci,worker,review,pm,quarantine,dispatch}.yml` | §4. |
| Harness scripts | `tools/harness/` | All logic that workflows run. Locked paths are defined in `tools/harness/constants.mjs` only. |
| Guards | `guard/{scan,flags,judge,deploy-lint}.sh` | Policy scanners and the worker judge. |
| Specs | `spec/ci/`, `spec/harness/`, `spec/bridge/` | Behavioral tests. No source-string or line-count locks. |

GitHub comments are human-readable logs only. The bridge never rebuilds state by scanning comment history; it reads only the line-1 markers defined in §5 from the one trusted author for each marker.

## 2. Issue state machine (`BridgeStateDO`)

States: `Backlog`, `Ready`, `Running`, `InReview`, `Done`, `Halted`. Project #3 `Status` mirrors the state: `Halted` shows as `Backlog` with the `needs-owner` label.

| From | Event | Guard | To | Effects |
|---|---|---|---|---|
| (new) | `issue.opened`/typed | Task, trusted author, no blockers | `Ready`→`Running` | dispatch `worker` (`attempt=1`, `primary`) |
| (new) | `issue.opened`/typed | Task, trusted author, blockers | `Backlog` | — |
| `Backlog` | `blocker.closed` | blockers empty, not halted | `Ready`→`Running` | dispatch `worker` |
| `Backlog`/`Halted` | `operator.reset` (Project → `Ready`) | trusted operator, Task, trusted author, no blockers, no open PR | `Ready`→`Running` | reset cycle counters and `halted_reason` |
| `Halted` | `blocker.closed` | blockers empty, reason ≠ `needs_owner` | `Ready`→`Running` | reset cycle counters |
| `Ready` | `dispatch.launch` | kill switch off | `Running` | `attempt_count++`, lease = now + 130m |
| `Running` | `worker.pr_opened` | valid PR/SHA, current attempt (if supplied), SHA not already active or CR'd | `InReview` | record PR/SHA, clear lease, reset `consecutive_infra_failures` (stale attempt/SHA ignored) |
| `Running`/`InReview` | `worker.failed` `stage=infra` | `Running` (current attempt if supplied) or `InReview` matching current attempt | `Ready`→`Running` or `Halted` | **no** substantive count; 60s alarm backoff; direct `Halted` (`infra_cap`) at 8 consecutive infra failures (persisted in `kv_meta`, reset to 0 on non-infra progress/reset) |
| `Running`/`InReview` | `worker.failed` `stage=agent\|judge\|diff-review\|open-pr` | `Running` (current attempt if supplied) or `InReview` matching current attempt (stale attempts ignored) | `Running` (slow/decompose/retry) or `Halted` | see §3; reset `consecutive_infra_failures` |
| `Running` | `cron.lease_expired` | > 180m since launch, kill switch off | `Ready`→`Running` | `substantive_failures++` |
| `InReview` | `review.changes_requested` | matches active PR SHA, not yet recorded | `Running` or `Halted` | append SHA; halt at 10 distinct SHAs |
| `InReview` | `ci.failed` on active SHA | non-gate check failed | `Running` or `Halted` | dedup `ci-fail:<sha>`, `substantive_failures++` |
| `InReview` | `pr.dequeued`/conflict | reason ≠ manual | `Running` | 5m cooldown, `reason=merge-conflict` |
| `InReview` | checks green + `oc-pm` approved | once per SHA | `InReview` | dispatch `review-recheck` (`auto-merge`) |
| `InReview` | `pr.closed_unmerged` | — | `Ready`→`Running` | clear PR |
| `InReview`/`Running` | `operator.sendback` | trusted operator (`Running`: only after lease expires) | `Running` | `reason=operator-sendback` |
| any | `issue.closed` | — | `Done` | unblock dependents in one SQL transaction; on `completed` Task, dispatch `pm` (`replenish`) |
| `Done` (closed issue) | `pull_request` `opened`/`reopened` (`agent/issue-N`) | verified `oc-worker[bot]` same-repo PR (`L-126`) | `Done` | close orphan PR with idempotent `<!-- harness-v3:orphan-pr-closed issue=#N -->` comment; keep Project `Done` |

## 3. Halts and escalation

- Halt thresholds (`L-134`): `consecutive_identical_failures >= 4`, `substantive_failures >= 12`, `changes_requested_shas >= 10` distinct head SHAs.
- `L-113` single slow escalation: when the first substantive/CR threshold is hit on `primary`, run exactly one more attempt with `OPENCODE_MODEL_SLOW` (`model_tier: slow_used`). If it hits a threshold again, the issue goes to `Halted` with `halted_reason` ∈ `identical_failure|substantive_cap|infra_cap|cr_pingpong|needs_owner`, Project → `Backlog`, label `needs-owner`, and one human summary comment.
- Decompose: when `substantive_failures % 3 == 0`, `decompose_request_count < 3`, and `pm_decomposed_count < 3`, dispatch `pm` with `mode=decompose` and monotonic key `pm:decompose:<issue>:<attempt_count>:<decompose_request_count>` so post-reset cycles never collide in `idempotency_keys`. Structured report dedup keys also include `:run-<run_id>` when `run_id` is present.
- Infra failures (`stage=infra`: runner loss, network, quota, checkout) never count as substantive and never escalate to `OPENCODE_MODEL_SLOW`; they retry after 60s alarm backoff, bounded by a consecutive-infra safety cap (`consecutive_infra_failures >= 8`, stored in `kv_meta` and reset to `0` on any non-infra transition or operator reset) that transitions directly to `Halted` (`infra_cap`) so a persistent infra/config outage cannot spin forever.
- Only a trusted-operator reset or a blocker closing (when not `needs_owner`) restarts a `Halted` issue. Cron never does.

## 4. Workflow topology (Path B, ADR-008/ADR-011)

| Workflow | Triggers | Responsibilities |
|---|---|---|
| `ci.yml` | `pull_request` (`main`, `agent/issue-*`), `merge_group`, `push` (`main`), `workflow_call` (dependabot) | scope → tier0 → engine build → E2E tier1 + perf gate → **`Merge Gate (app-ci)`** and **`Merge Gate (engine-build)`** (exact ruleset check names) → preview deploy (PR) / `deploy-prod` (push). `deploy-prod` has job-scoped `permissions: {contents: read, actions: read}`, runs `tools/harness/verify-deploy-head.sh` (refuses only when a newer commit is already deployed), uploads with `--no-prune` (ADR-009), then `tools/harness/post-deploy-check.sh`. Bundle cache key comes only from `tools/harness/bundle-cache-key.sh`. |
| `worker.yml` | `workflow_call` only | Isolated `worker` job (no push/App creds; prompt, judge and diff review loaded from trusted `main`), then `open-pr` job (fresh VM, `oc-worker` token). Posts the §5 report comment. |
| `review.yml` | `pull_request`, `workflow_call` | Read-only `oc-pm` LLM review from trusted `main`. Exits 0 on both `APPROVE` and `REQUEST_CHANGES`; failure means an infra/parse error only. `auto-merge` runs `tools/harness/run-auto-merge.sh`. |
| `pm.yml` | `workflow_call` only (no `issues:` trigger) | `replenish`, `decompose`, `client-error` via `tools/harness/pm/`. Untrusted text stays inside `<untrusted-data>` delimiters. |
| `quarantine.yml` | `workflow_dispatch`, `pull_request` `labeled: run-quarantine` | Sharded E2E quarantine; burndown runs `jq -e -f tools/e2e/judge-coverage.jq`. |
| `dispatch.yml` | `issue_comment: created` (sole listener) | Job-level filter: `comment.user.login == 'oc-bridge-for-signature-studio[bot]'` and line 1 is the dispatch marker. Validates (§5), then routes via `workflow_call` to `worker`/`pm`/`ci` (dependabot)/`review` (recheck). |

Guard invariants (`guard/deploy-lint.sh` + `spec/ci/workflows.test.mjs`): every external `uses:` is locked to an immutable 40-char SHA + `owner_id`/`repo_id` via `.github/workflows/actions.lock` (`gh actions-lock --verify` clean, server-enforced with `sha_pinning_required: true`) and local actions use inherently-pinned `$/`; `dispatch.yml` is the only `issue_comment` workflow; `workflow_dispatch` appears only in `quarantine.yml`; `permissions:` are job-scoped; inline `run:` blocks are at most 15 lines (longer logic goes in `tools/harness/*.sh`); YAML uses block style (`L-101`).

## 5. Comment contracts

**Dispatch** (bridge → `dispatch.yml`). Author: `oc-bridge-for-signature-studio[bot]`. Line 1 of the comment is exactly `<!-- harness-v3:dispatch {json} -->` with compact single-line JSON, ≤ 2 KB. Free human text may follow on later lines.

| `target` | Posted on | Payload |
|---|---|---|
| `worker` | Issue #N | `{"target":"worker","issue":N,"attempt":A,"model_tier":"primary"\|"slow","reason":"...","idempotency_key":"..."}` |
| `pm` | Issue #N | `{"target":"pm","issue":N,"mode":"replenish"\|"decompose"\|"client-error","idempotency_key":"..."}` |
| `dependabot-ci` | PR #N | `{"target":"dependabot-ci","pr":N,"head_sha":"<40-hex>","reason":"..." (optional),"idempotency_key":"..."}` |
| `review-recheck` | PR #N | `{"target":"review-recheck","pr":N,"head_sha":"<40-hex>","mode":"auto-merge"\|"review","reason":"..." (optional),"idempotency_key":"..."}` |

Validation (any violation → reject, no dispatch):
- Leave out keys that don't apply. Unknown keys are rejected. `issue` (worker/pm) or `pr` (dependabot-ci/review-recheck) must equal the number of the Issue/PR the comment is posted on.
- `issue`/`pr`: int ≥ 1. `attempt`: int 1..99. `model_tier` ∈ `primary|slow`. `head_sha`: `^[0-9a-f]{40}$`. `reason`: `^[A-Za-z0-9 _.:/#-]{0,200}$`. `idempotency_key`: `^[A-Za-z0-9._:-]{1,128}$`, unique per launch (e.g. `worker:123:3`) because it is also the concurrency group.
- review-recheck `mode` ∈ `review|auto-merge`. pm `mode` ∈ `replenish|decompose|client-error`.

**Report** (Actions → bridge). Actions never calls `POST /internal/report`, which would need a new repo secret and is outside Path B. The only channel is a comment on the Issue, authored by `oc-worker-for-signature-studio[bot]` (the bridge trusts only that login), whose line 1 is `<!-- harness-v3:report {json} -->`:

`{"event":"worker.pr_opened"|"worker.failed"|"pm.done"|"pm.failed","issue":N,"attempt":A,"idempotency_key":"<echo of dispatch key>","run_id":<int>,"pr":M (pr_opened only),"stage":"infra|agent|judge|diff-review|open-pr" (failed only),"signature":"<16-hex sha256 prefix of normalized failure>" (failed only)}`

`stage=infra` is not counted as substantive.

## 6. Cron allowlist (`HRN-19`, `L-115`)

`scheduled()` runs at `*/2 * * * *`, enforces `MAX_SCHEDULED_SUBREQUESTS = 40` (counting `ghRest` retries + all DO ack/fail/KV calls with a 10-subrequest reserve), and runs only these four bounded tasks while `agent_kill_switch == "off"`:
1. Drain kill-switch resume (`v3:kill_switch_resume`, ≤ 10 ticks, `L-119`: launches unblocked trusted `Ready` issues + deferred `InReview` auto-merge rechecks), or on steady-state ticks sweep unblocked trusted `Ready` issues aged > 5m (missed webhooks, `L-119`/`L-130`).
2. Recover `Running` rows whose lease expired > 50m ago (> 180m total, `L-130`, max 8/tick) via `cron.lease_expired` (`ADR-002`/`ADR-008`).
3. Flush due durable outbox entries (max 8/tick, atomic 60s in-flight claim lease).
4. Sweep open same-repo `dependabot/*` → `main` non-draft PRs with `auto_merge == null` (max 3/tick) via `dependabot.ts`.

Cron never restarts `Halted`, `Backlog`, or non-deferred `InReview` issues. Adding a task requires amending this list and `spec/bridge/cron.test.mjs`.

## 7. Bridge deploy and rollback (`cf` CLI only)

Never run `wrangler` or `bws` locally (`L-032`, `L-132`). The kill-switch window is ≤ 15 min (`L-122`, `L-134`). `KILL_SWITCH_KV_ID` and `BRIDGE_BASE_URL` come from the operator environment and are never committed.

```bash
# 0. Record the live version for rollback
cf workers deployments list --worker signature-studio-project-bridge
cf workers versions list --worker signature-studio-project-bridge --per-page 5
# 1. Pause launches (webhooks still recorded; ClientErrorBridge unaffected)
cf kv keys put agent_kill_switch --namespace-id "$KILL_SWITCH_KV_ID" --body "on"
curl -fsS "$BRIDGE_BASE_URL/kill-switch"          # {"enabled":true}
# 2. Validate locally, no upload
cd pm-work/project-bridge && cf deploy --dry-run
# 3. Upload an immutable version
cf workers versions create --worker signature-studio-project-bridge --message "<change>"
# 4. Atomic 100% cutover
cf workers deployments create --worker signature-studio-project-bridge --version <NEW_VERSION_ID>
# 5. Smoke
curl -fsS "$BRIDGE_BASE_URL/health"               # {"ok":true,...}
curl -fsS "$BRIDGE_BASE_URL/kill-switch"          # {"enabled":true}
# 6. Hydrate empty DO if needed via HMAC-signed POST /internal/seed (insert-only); purge legacy V2 keys from BRIDGE_STATE_KV (L-103)
# 7. Resume
cf kv keys put agent_kill_switch --namespace-id "$KILL_SWITCH_KV_ID" --body "off"
curl -fsS "$BRIDGE_BASE_URL/kill-switch"          # {"enabled":false}
```

Rollback on any anomaly: set the kill switch to `on`, then run `cf workers deployments create --worker signature-studio-project-bridge --version <PREV_VERSION_ID>`, smoke-check, and set it back to `off`.

Public routes: `GET /health`, `GET /kill-switch`, `POST /webhook` (HMAC-SHA256); everything else returns 404. Standing HMAC-authenticated (`BRIDGE_INTERNAL_SECRET`) operator routes: `POST /internal/report` (server-side, unused by Actions) and `POST /internal/seed` (permanent insert-only GitHub-to-DO reconciliation because DO SQLite has no external write channel; schema-validated, `authorTrusted` defaults to `false`, `InReview` requires `activePrNumber`/`activePrSha`, `Running` initializes `leaseExpiresAt`).

## 8. Operator discipline

- The kill switch is an emergency brake only (`L-122`): runaway loops, mass corruption or quota burn, or an unavoidable short production cutover. Never flip it for routine harness development, CI waits or debugging.
- Harness maintainers do not intervene in product Issues, Project #3 fields or `agent/issue-*` PRs (`L-116`). Event-chain transitions must never leave silent dead-ends, and maintainers alternate between live monitoring and tested harness PRs (`L-116`). Protected paths need a human merge.
- Owner directives go in the ledger only. Agent designs go in `docs/DECISIONS.md` only (`HRN-12`).

## 9. Secrets and variables (names only)

| Scope | Names |
|---|---|
| Repo secrets | `R2_CACHE_ASSETS_ACCESS_KEY_ID`, `R2_CACHE_ASSETS_SECRET_ACCESS_KEY`, `R2_ARTIFACT_ACCESS_KEY_ID`, `R2_ARTIFACT_SECRET_ACCESS_KEY`, `CLOUDFLARE_API_TOKEN`, `GH_APP_CLIENT_ID`, `GH_APP_PEM`, `GH_REVIEW_APP_CLIENT_ID`, `GH_REVIEW_APP_PEM`, `BWS_ACCESS_TOKEN`; optional `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (post-deploy check warns and skips when absent) |
| Repo variables | `OPENCODE_MODEL`, `OPENCODE_MODEL_SLOW`, `OPENCODE_OIDC_CLIENT_ID`, `CLOUDFLARE_ACCOUNT_ID`, `GH_APP_INSTALLATION_ID`, `GH_REVIEW_APP_INSTALLATION_ID` |
| Bridge Worker secrets | `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, optional `BRIDGE_INTERNAL_SECRET` |
| Bridge Worker vars/bindings | `DISPATCH_MODE` (`comment-router` only; Path A requires adding `workflow_dispatch` triggers + `actions: write` per ADR-008), `BRIDGE_STATE_DO`, `KILL_SWITCH_KV` (read-only in code), `BRIDGE_STATE_KV` |

Bitwarden secret identifiers live only in `.github/actions/setup-opencode/action.yml` (`L-132`).

App identities: `oc-bridge` (`issues`, `pull_requests`: write; `organization_projects`: write; `checks`/`metadata`: read; never `Administration`, `L-111`/`L-120`); `oc-worker` (branch push, PR open, report comments); `oc-pm` (reviews, merges). `github.token` is never used for writes (`L-109`).
