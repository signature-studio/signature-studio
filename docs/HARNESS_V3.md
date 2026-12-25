# docs/HARNESS_V3.md — Harness V3 Architecture

Maintainer reference for Harness V3 (ADR-008–ADR-011, L-140). Worker rules live in `AGENTS.md`, owner directives in `pm-work/ledger/instructions.tsv` (`L-*`), designs in `docs/DECISIONS.md` (`ADR-*`).

## 1. Components

| Component | Path | Role |
|---|---|---|
| `oc-bridge` Worker | `pm-work/project-bridge/` (`cloudflare.config.ts`, `src/`) | Pure stateless GitHub-truth reconciler (`L-140`): **ZERO Durable Objects**, **ONLY `KILL_SWITCH_KV`** in `env` (strictly read-only). Pure `policy.ts` (no I/O) derives actions directly from live GitHub Issues, `blockedBy`, PRs, checks, reviews, Merge Queue, Project #3 Status, and structured §5 comment markers. Also exports the `ClientErrorBridge` RPC used by the `signature-studio` Worker through Service Binding `PROJECT_BRIDGE` (`L-129`, stateless GitHub Search dedup). |
| Workflows | `.github/workflows/{ci,worker,review,pm,quarantine,dispatch}.yml` | §4. |
| Harness scripts | `tools/harness/` | All logic that workflows run. Locked paths are defined in `tools/harness/constants.mjs` only. |
| Guards | `guard/{scan,flags,judge,deploy-lint}.sh` | Policy scanners and the worker judge. |
| Specs | `spec/ci/`, `spec/harness/`, `spec/bridge/` | Behavioral tests (incl. `spec/bridge/bindings-guard.test.mjs` enforcing `L-140`). No source-string or line-count locks. |

## 2. Live-GitHub Truth Policy (`policy.ts`, `L-140`)

GitHub ITSELF is the sole source of truth. Both webhooks and the `*/2` cron reconciler enforce the exact 4-rule invariant:

| Live GitHub State | Project #3 Status | Bridge Action (`agent_kill_switch == "off"`) |
|---|---|---|
| Issue `CLOSED` | `Done` | Close any orphan `agent/issue-N` PR (`L-126`); evaluate live `blocking` dependents (`blocker.closed`); on `completed` trusted `Task`, dispatch `pm` (`replenish`). |
| Open trusted `Task` + `openBlockers > 0` (no open PR) | `Backlog` | Never `Ready`, never launch (automatically snaps fake `Ready` cards back to `Backlog`). |
| Open trusted `Task` + `openBlockers == 0` + no open PR + no `needs-owner` | `Ready` → `In progress` | When `killSwitch == true`: park in `Ready`. When `killSwitch == false` and no active run (`< 180m` unmatched dispatch): enforce §3 caps/escalation/decompose from comments, then dispatch `worker` and move to `In progress`. |
| Open `agent/issue-N` PR exists | `In review` / `In progress` | In Merge Queue → `In review` (never dispatch worker). `CONFLICTING` / `CHANGES_REQUESTED` on live `headSha` / failing required check (or `codeql-blocked`) → move `In progress` and dispatch fix/rebase `worker` (respecting §3 caps & 5m conflict cooldown). `oc-pm APPROVED` + checks green + `auto_merge == null` → dispatch `review-recheck` (`auto-merge`). Otherwise `In review` (+ ensure `review.yml` via `review-recheck` `mode=review` if missing/crashed). |

Untrusted authors, non-`Task` issues, and `needs-owner` issues are never auto-launched. Trusted operator (`pycabbage`) `@oc-bridge reset` or Project move to `Ready` clears `needs-owner` and starts a fresh cycle strictly when **no open PR** exists (for active open PRs use `operator.sendback`, or close the open PR before resetting a `cr_pingpong` halt). On `In progress` without an open PR, `operator.sendback` is allowed strictly after lease expiry (`> 180m`). Under `killSwitch == true`, `operator.sendback`, `worker.failed`, and fix-needing `pr.dequeued` on an open PR persist an idempotent `<!-- harness-v3:deferred-pr-fix ... -->` marker comment (+ `Ready`) so the first cron tick after resume relaunches cleanly without a bare `Ready` drag ever firing a worker.

## 3. Halts and escalation

- Halt thresholds (`L-134`): `consecutive_identical_failures >= 4`, `substantive_failures >= 12`, `changes_requested_shas >= 10` distinct SHAs; `ADR-006`/`ADR-011`: `consecutive_infra_failures >= 8` (same sig, `infra_loop`), `stage=spec` (immediate, 0 retries). `worker.pr_opened` resets both consecutive streaks (`identical` + `infra`) while keeping `substantive_failures`, `changes_requested_shas`, same-SHA `ci-failure`, and `slowUsed`.
- `L-113` single slow escalation: first substantive/CR hit on `primary` runs 1 attempt on `OPENCODE_MODEL_SLOW` (`model_tier: slow`); next hit halts (`needs-owner`, `<!-- harness-v3:halt ... -->`, Project → `Backlog`).
- Decompose (`L-126`): at `substantive_failures % 3 == 0` (`decompose_request_count < 3`, `pm_decomposed_count < 3`), dispatch `pm` (`mode=decompose`).
- `stage=infra`: non-substantive; 60s backoff parks in `Ready` until next cron tick.
- Stale unmatched worker dispatches (`> 180m`, `L-130`, `ADR-002`) recover via `policy.ts` + cron.

## 4. Workflow topology (Path B, ADR-008/ADR-011)

| Workflow | Triggers | Responsibilities |
|---|---|---|
| `ci.yml` | `pull_request` (`main`, `agent/issue-*`), `merge_group` (`checks_requested`, `destroyed`), `push` (`main`), `workflow_call` (dependabot) | scope → tier0 → engine build → 10-shard E2E + perf gate (`L-105`, non-runtime `docs/`/`pm-work/`/`spec/`/`guard/` tier0-only) → **`Merge Gate (app-ci)`** & **`Merge Gate (engine-build)`** → preview / `deploy-prod` (push fast-path only when `verify-push-merge-group.sh` verifies a passed `merge_group` run for `GITHUB_SHA` + `tier0` + engine bundle hit; `verify-deploy-head.sh`, `--no-prune`, `post-deploy-check.sh`). `merge_group: destroyed` (`reason != 'merged'`) auto-cancels stale runs via zero-secret `concurrency` (all jobs skipped). Key: `bundle-cache-key.sh`. |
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
- `issue`/`pr`: int ≥ 1. `attempt`: int 1..99. `model_tier` ∈ `primary|slow`. `head_sha`: `^[0-9a-f]{40}$`. `reason`: `^[A-Za-z0-9 _.:/#-]{0,200}$`. `idempotency_key`: `^[A-Za-z0-9._:-]{1,128}$`, unique per launch (e.g. `worker:123:3`).
- review-recheck `mode` ∈ `review|auto-merge`. pm `mode` ∈ `replenish|decompose|client-error`.

**Report** (Actions → bridge). Channel: Issue comment by `oc-worker-for-signature-studio[bot]` with line 1 `<!-- harness-v3:report {json} -->`:

`{"event":"worker.pr_opened"|"worker.failed"|"pm.done"|"pm.failed","issue":N,"attempt":A,"idempotency_key":"<echo of dispatch key>","run_id":<int>,"pr":M (pr_opened only),"stage":"infra|spec|agent|judge|diff-review|open-pr" (failed only),"signature":"<16-hex sha256 prefix of normalized failure>" (failed only)}`

`stage=infra` is non-substantive (8x identical → `infra_loop`); `stage=spec` (`task-accept.mjs` reject) halts immediately (`spec_invalid`). `auto-merge-gate.mjs` posts `<!-- harness-v3:codeql-blocked pr=#M sha=<40-hex> -->` (`oc-worker[bot]`, 1x/PR+SHA), normalized by `webhooks.ts` to trigger `codeql.blocked` (defined in `types.ts`/`policy.ts`).

## 6. Stateless Cron Reconciler (`HRN-19`, `L-115`, `L-140`)

`scheduled()` (`*/2 * * * *`) enforces `MAX_SCHEDULED_SUBREQUESTS = 40` (counting all GraphQL/REST calls and retries, with reserve) and runs strictly while `agent_kill_switch == "off"`:
1. Fetches live board snapshot (open issues + open PRs + closed Project #3 issues via `is:closed -status:Done`, no recency window) in ~5 GraphQL subrequests, tracking pagination truncation fail-closed.
2. Reconciles closed Project #3 issues whose Status ≠ `Done` via paginated `ProjectV2.items(query: "is:closed -status:Done")` (no recency window; emits `pm` `replenish` before `Done` and defers `Done` while kill-switch is ON so replenish never drops) and closes orphan `agent/issue-*` PRs (`L-126`, live-checked, comment suppressed under kill-switch, skipped fail-closed when open issues are truncated).
3. Reconciles open trusted `Task` issues & open agent PRs via pure `policy.ts` (holding draft PRs in place, refetching full issue/PR comment ledgers whenever truncated or `openPrUnknown`, preserving per-issue `cr_pingpong` across closed same-issue PRs + `review-sendback:<sha>` markers, prioritizing auto-merge/review dispatches, unblocked launches, PR fixes, strict `> 180m` stale recoveries, and Project #3 status drift fixes such as fake `Ready` blocked cards → `Backlog`). Never restarts `needs-owner` tasks.
4. Sweeps open same-repo `dependabot/*` → `main` non-draft PRs with `auto_merge == null` (max 3 real dispatches/tick; in-memory fast-paths cost 0 inspect slots; validates live author/head-repo fields) via stateless `dependabot.ts` (and when a Dependabot PR merges/dequeues, `releaseDeferredAgentPrsAfterDependabot` dispatches `review-recheck` on up to 5 open approved green agent PRs lacking `auto_merge`, replacing the DO `mq-busy` queue).
5. Replays pending `client-error-drain` comments missed while kill-switch was enabled or during transient webhook failures (`L-129`, `ADR-017`: live GitHub Search dedup, lossless `Occurrences` PATCH persistence across all dedup/suppressed/merged-target branches, `NEW_BUILD_REFILE_HITS = 3` persisted in issue stats, best-effort 10m Search burst cap, 14d `not_planned` suppression, comment-timestamp redrive cooldowns).

Retiring the legacy shadow-state modules (`src/issue-do.ts`, `src/state-machine.ts`, `spec/bridge/issue-do.test.mjs`) uses exact 3-file exclusions in `guard/flags.sh` alongside `wrangler.jsonc` (`spec/ci/guard.test.mjs`, `ADR-017`).

## 7. Bridge deploy and rollback (`cf` CLI only)

Never run `wrangler` or `bws` locally (`L-032`, `L-132`). `BRIDGE_BASE_URL` comes from the operator environment and is never committed.

```bash
# 0. Record the live version for rollback
cf workers deployments list --worker signature-studio-project-bridge
cf workers versions list --worker signature-studio-project-bridge --per-page 5
# 1. Validate locally, no upload
cd pm-work/project-bridge && cf deploy --dry-run
# 2. Deploy stateless Worker
cf deploy --message "<change>"
# 3. Smoke
curl -fsS "$BRIDGE_BASE_URL/health"               # {"ok":true,"version":"v3-stateless","stateless":true,...}
curl -fsS "$BRIDGE_BASE_URL/kill-switch"          # {"enabled":false}
```

Rollback on any anomaly: between stateless versions, run `cf workers deployments create --worker signature-studio-project-bridge --version <PREV_VERSION_ID>` and smoke-check. Once the one-time `BridgeStateDO` namespace deletion cutover runs (an optional brief kill-switch pause is permitted under `L-122` only if required for that cutover, never for routine stateless redeploys), rolling back to pre-`L-140` DO-bound versions is not supported (forward-fix only; GitHub is the sole source of truth, `ADR-017`).

Public routes only: `GET /health`, `GET /kill-switch`, `POST /webhook` (HMAC-SHA256); all else 404.

## 8. Operator discipline

- The kill switch is an emergency brake only (`L-122`): runaway loops, mass corruption or quota burn, or an unavoidable short production cutover. Never flip it for routine harness development, CI waits or debugging.
- Harness maintainers do not intervene in product Issues, Project #3 fields or `agent/issue-*` PRs (`L-116`). Protected paths need a human merge.
- Event-chain transitions must never leave silent dead-ends (`L-116`): every blocked/deferred/failed step converges cleanly via stateless live-GitHub cron reconciliation.
- Owner directives go in the ledger only. Agent designs go in `docs/DECISIONS.md` only (`HRN-12`).

## 9. Secrets and variables (names only)

| Scope | Names |
|---|---|
| Repo secrets | `R2_CACHE_ASSETS_ACCESS_KEY_ID`, `R2_CACHE_ASSETS_SECRET_ACCESS_KEY`, `R2_ARTIFACT_ACCESS_KEY_ID`, `R2_ARTIFACT_SECRET_ACCESS_KEY`, `CLOUDFLARE_API_TOKEN`, `GH_APP_CLIENT_ID`, `GH_APP_PEM`, `GH_REVIEW_APP_CLIENT_ID`, `GH_REVIEW_APP_PEM`, `BWS_ACCESS_TOKEN`; optional `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (post-deploy check warns and skips when absent) |
| Repo variables | `OPENCODE_MODEL`, `OPENCODE_MODEL_SLOW`, `OPENCODE_OIDC_CLIENT_ID`, `CLOUDFLARE_ACCOUNT_ID`, `GH_APP_INSTALLATION_ID`, `GH_REVIEW_APP_INSTALLATION_ID` |
| Bridge Worker secrets | `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` |
| Bridge Worker vars/bindings | `DISPATCH_MODE` (`comment-router` only), **`KILL_SWITCH_KV` ONLY** (read-only in code; **zero DO, zero other bindings per `L-140`**) |

Bitwarden secret identifiers live only in `.github/actions/setup-opencode/action.yml` (`L-132`).

App identities: `oc-bridge` (`issues`, `pull_requests`: write; `organization_projects`: write; `checks`/`metadata`: read; never `Administration`, `L-111`/`L-120`); `oc-worker` (branch push, PR open, report comments); `oc-pm` (reviews, merges). `github.token` is never used for writes (`L-109`).
