# docs/HARNESS_V3.md — Harness V3 Architecture

Maintainer reference for Harness V3 (ADR-008–ADR-011). Worker rules live in `AGENTS.md`, owner directives in `pm-work/ledger/instructions.tsv` (`L-*`), designs in `docs/DECISIONS.md` (`ADR-*`).

## 1. Components

| Component | Path | Role |
|---|---|---|
| `oc-bridge` Worker | `pm-work/project-bridge/` (`cloudflare.config.ts`, `src/`) | Single source of orchestration state: SQLite Durable Object `BridgeStateDO` (singleton) with tables `issues`, `idempotency_keys`, `dependabot_prs`, `kv_meta`. Pure `state-machine.ts` (no I/O). Also exports the `ClientErrorBridge` RPC used by the `signature-studio` Worker through Service Binding `PROJECT_BRIDGE` (`L-129`). |
| Workflows | `.github/workflows/{ci,worker,review,pm,quarantine,dispatch}.yml` | §4. |
| Harness scripts | `tools/harness/` | All logic that workflows run. Locked paths are defined in `tools/harness/constants.mjs` only. |
| Guards | `guard/{scan,flags,judge,deploy-lint}.sh` | Policy scanners and the worker judge. |
| Specs | `spec/ci/`, `spec/harness/`, `spec/bridge/` | Behavioral tests. No source-string or line-count locks. |

GitHub comments are logs only. The bridge never scans comment history to rebuild state; it reads only §5 line-1 markers from each trusted author.

## 2. Issue state machine (`BridgeStateDO`)

States: `Backlog`, `Ready`, `Running`, `InReview`, `Done`, `Halted` (Project #3 `Status` mirrors state; `Halted` shows `Backlog` + `needs-owner`).

| From | Event | Guard | To | Effects |
|---|---|---|---|---|
| (new) | `issue.opened`/typed | Task, trusted author, no blockers | `Ready`→`Running` | dispatch `worker` (`attempt=1`, `primary`) |
| (new) | `issue.opened`/typed | Task, trusted author, blockers | `Backlog` | — |
| `Backlog` | `blocker.closed` | unblocked, no live `needs-owner`, not halted | `Ready`→`Running` (`InReview` if MQ PR) | launch `worker` (or park `InReview` on live MQ PR) |
| `Backlog`/`Halted` | `operator.reset` (Project→`Ready`) | trusted op, Task, trusted author, unblocked, no PR | `Ready`→`Running` | reset cycle counters & `halted_reason` |
| `Halted` | `blocker.closed` | unblocked, no live `needs-owner` | `Ready`→`Running` (`InReview` if MQ PR) | reset counters (keep `attemptCount`, `slow_used`) |
| `Ready` | `dispatch.launch` | kill switch off | `Running` | `attempt_count++`, 130m lease; MQ guard→`pr.enqueued` |
| `Running` | `worker.pr_opened` / `pr.enqueued` | current attempt/fresh SHA (`pr.enqueued`: trusted Task, non-`Done`/`Halted`) | `InReview` | record PR/SHA, clear lease & infra streak |
| `Running`/`InReview` | `worker.failed` `stage=infra` | current attempt | `Ready`→`Running` / `Halted` | non-substantive; 60s backoff; 8x same→`infra_loop` |
| `Running`/`InReview` | `worker.failed` `stage=spec` | current attempt (pre-agent reject) | `Halted` | immediate `spec_invalid` (`needs-owner`, 0 retries) |
| `Running`/`InReview` | `worker.failed` `agent\|judge\|diff-review\|open-pr` | current attempt (MQ `open-pr`→`InReview`) | `Running`/slow/`Halted` | §3 |
| `Running` | `cron.lease_expired` | > 180m since launch, kill switch off | `Ready`→`Running` | `substantive_failures++` |
| `InReview` | `review.changes_requested` | matches active PR SHA, not yet recorded | `Running` or `Halted` | append SHA; halt at 10 distinct SHAs |
| `InReview` | `ci.failed` on active SHA | non-gate check failed | `Running` or `Halted` | dedup `ci-fail:<sha>`, `substantive_failures++` |
| `InReview` | `pr.dequeued`/conflict | reason ≠ manual | `Running` | 5m cooldown, `reason=merge-conflict` |
| `InReview` | checks green + `oc-pm` approved | 1x/SHA (+1x CodeQL annotations) | `InReview` | dispatch `review-recheck` (`auto-merge`) |
| `InReview` | `pr.closed_unmerged` | — | `Ready`→`Running` | clear PR |
| `InReview`/`Running` | `operator.sendback` | trusted operator (`Running`: only after lease expires) | `Running` | `reason=operator-sendback` |
| any | `issue.closed` | — | `Done` | unblock SQL+live `blocking` dependents in one tx (fail-closed on `needs-owner`, hydrates unseeded Tasks, DO backoff retry on API fail); `completed` Task → `pm` (`replenish`) |
| `Done` (closed issue) | `pull_request` `opened`/`reopened` (`agent/issue-N`) | verified `oc-worker[bot]` same-repo PR (`L-126`) | `Done` | close orphan PR with idempotent `<!-- harness-v3:orphan-pr-closed issue=#N -->` comment; keep Project `Done` |

## 3. Halts and escalation

- Halt thresholds (`L-134`): `consecutive_identical_failures >= 4`, `substantive_failures >= 12`, `changes_requested_shas >= 10` distinct SHAs; `ADR-006`/`ADR-011`: `consecutive_infra_failures >= 8` (same signature), `stage=spec` (immediate, 0 retries).
- `L-113` single slow escalation: first substantive/CR threshold on `primary` runs 1 attempt with `OPENCODE_MODEL_SLOW` (`model_tier: slow_used`); next hit halts (`Halted`, `halted_reason` ∈ `identical_failure|substantive_cap|cr_pingpong|needs_owner|spec_invalid|infra_loop`, Project → `Backlog`, `needs-owner`, one summary comment).
- Decompose: at `substantive_failures % 3 == 0` (`decompose_request_count < 3`, `pm_decomposed_count < 3`), dispatch `pm` (`mode=decompose`); filing prereqs clears active PR and parks `Backlog`.
- Infra failures (`stage=infra`: runner loss, network, quota, checkout) never count as substantive; only 8 consecutive identical infra failures halt (`infra_loop`).
- Only trusted-operator reset or blocker close with live `needs-owner` absent restarts `Halted`; cron never does.

## 4. Workflow topology (Path B, ADR-008/ADR-011)

| Workflow | Triggers | Responsibilities |
|---|---|---|
| `ci.yml` | `pull_request` (`main`, `agent/issue-*`), `merge_group`, `push` (`main`), `workflow_call` (dependabot) | scope → tier0 → engine build → 10-shard E2E + perf gate (`L-105`, non-runtime `docs/`/`pm-work/`/`spec/`/`guard/` tier0-only) → **`Merge Gate (app-ci)`** & **`Merge Gate (engine-build)`** → preview / `deploy-prod` (push fast-path only when `verify-push-merge-group.sh` verifies a passed `merge_group` run for `GITHUB_SHA` + `tier0` + engine bundle hit; `verify-deploy-head.sh`, `--no-prune`, `post-deploy-check.sh`). Key: `bundle-cache-key.sh`. |
| `worker.yml` | `workflow_call` only | Isolated `worker` (no push/App creds; prompt/judge/diff-review from trusted `main`), then `open-pr` (fresh VM, `oc-worker` token); posts §5 report comment. |
| `review.yml` | `pull_request`, `workflow_call` | Read-only `oc-pm` LLM review from trusted `main` (exits 0 on `APPROVE`/`REQUEST_CHANGES`; non-zero = infra/parse only). `auto-merge` runs `tools/harness/run-auto-merge.sh`. |
| `pm.yml` | `workflow_call` only (no `issues:` trigger) | `replenish`, `decompose`, `client-error` via `tools/harness/pm/`. Untrusted text wrapped in `<untrusted-data>`. |
| `quarantine.yml` | `workflow_dispatch`, `pull_request` `labeled: run-quarantine` | Sharded E2E quarantine; burndown runs `jq -e -f tools/e2e/judge-coverage.jq`. |
| `dispatch.yml` | `issue_comment: created` (sole listener) | Filter: `oc-bridge-for-signature-studio[bot]` + §5 line-1 dispatch marker; validates and routes via `workflow_call` to `worker`/`pm`/`ci`/`review`. |

Guard invariants (`guard/deploy-lint.sh` + `spec/ci/workflows.test.mjs`): external `uses:` pinned to 40-char SHA + `owner_id`/`repo_id` via `.github/workflows/actions.lock` (`gh actions-lock --verify`, `sha_pinning_required: true`); local actions use `$/`; `dispatch.yml` is the sole `issue_comment` workflow; `workflow_dispatch` only in `quarantine.yml`; job-scoped `permissions:`; inline `run:` ≤ 15 lines (extract to `tools/harness/*.sh`); block-style YAML (`L-101`).

## 5. Comment contracts

**Dispatch** (bridge → `dispatch.yml`). Author: `oc-bridge-for-signature-studio[bot]`. Line 1: `<!-- harness-v3:dispatch {json} -->` (compact single-line JSON, ≤ 2 KB; optional text after).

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

**Report** (Actions → bridge). Actions never calls `POST /internal/report` (outside Path B). Channel: Issue comment by `oc-worker-for-signature-studio[bot]` with line 1 `<!-- harness-v3:report {json} -->`:

`{"event":"worker.pr_opened"|"worker.failed"|"pm.done"|"pm.failed","issue":N,"attempt":A,"idempotency_key":"<echo of dispatch key>","run_id":<int>,"pr":M (pr_opened only),"stage":"infra|spec|agent|judge|diff-review|open-pr" (failed only),"signature":"<16-hex sha256 prefix of normalized failure>" (failed only)}`

`stage=infra` is non-substantive (8x identical → `infra_loop`); `stage=spec` (`task-accept.mjs` reject) halts immediately (`spec_invalid`). `auto-merge-gate.mjs` posts `<!-- harness-v3:codeql-blocked pr=#M sha=<40-hex> -->` (`oc-worker[bot]`, 1x/PR+SHA) → `ci.failed` (`CodeQL`).

## 6. Cron allowlist (`HRN-19`, `L-115`)

`scheduled()` (`*/2 * * * *`) enforces `MAX_SCHEDULED_SUBREQUESTS = 40` (counting `ghRest` retries + DO/KV calls, 10-subrequest reserve) and runs only 4 bounded tasks while `agent_kill_switch == "off"`:
1. Drain kill-switch resume (`v3:kill_switch_resume`, ≤ 10 ticks, `L-119`: unblocked trusted `Ready` + deferred `InReview` rechecks), or steady-state sweep of `Ready` issues aged > 5m (`L-119`/`L-130`).
2. Recover `Running` leases expired > 50m (> 180m total, `L-130`, max 8/tick) via `cron.lease_expired` (`ADR-002`/`ADR-008`).
3. Flush due outbox entries (max 8/tick, atomic 60s lease).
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

Public routes: `GET /health`, `GET /kill-switch`, `POST /webhook` (HMAC-SHA256); all else 404. HMAC-authenticated (`BRIDGE_INTERNAL_SECRET`) operator routes: `POST /internal/report` (server-side, unused by Actions) and `POST /internal/seed` (insert-only GitHub→DO reconciliation; schema-validated, `authorTrusted` defaults `false`, `InReview` requires `activePrNumber`/`activePrSha`, `Running` initializes `leaseExpiresAt`).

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
