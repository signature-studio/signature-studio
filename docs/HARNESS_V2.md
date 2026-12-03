# Project Crucible — Harness V2 Architecture, Governance & 7-Day Overhaul Plan

**Project Crucible** (Harness V2) replaces V1's `$584` sticky PM session, direct-to-`main` blind pushes, 3× redundant full WASM rebuilds, policy-violating `workflow_run`/`schedule`/`workflow_dispatch` triggers, and 0%-pass 58-shard `e2e-full.yml` with a **strict GitHub Workflow Policy-compliant, PR-gated, Composite-Action, L-113 2-variable model policy (`OPENCODE_MODEL` primary) autonomous pipeline** running on **GitHub-Hosted Team Runners (60 parallel)**.

---

## 1. Workflow Policy-Compliant CI/CD & Composite Actions (`.github/`)

**Hard GitHub Workflow Policy Invariants (100% enforced by `guard/deploy-lint.sh` & `spec/workflow.test.sh`)**:
- **Allowed trigger events ONLY**: Branch (`push`), PR (`pull_request`, `pull_request_review`), Issues (`issues`, `issue_comment`), and Projects.
- **Strictly FORBIDDEN**: `workflow_run`, `workflow_dispatch`, `workflow_call`, `schedule`, and `pull_request_target` (all standalone `deploy.yml` and `quarantine-nightly.yml` monoliths deleted).
- **Shared logic via Composite Actions ONLY** (zero reusable workflows):
  - `$/.github/actions/setup-r2/action.yml` — Node 26 + `<20ms` R2 endpoint export (`tools/harness-v2/read-endpoint.mjs`, zero `cargo build`).
  - `$/.github/actions/run-e2e/action.yml` — Restores cached engine bundle + demo projects + Playwright Chromium, runs E2E, enforces `judge.jq` (unless `report-only: "true"`), uploads `.jsonl`.
  - `$/.github/actions/deploy-worker/action.yml` — Deploys Cloudflare Worker on `main` (`environment: production`); syncs R2 engine bundle ONLY when `sync-r2: "true"` (`engine-build.yml`), skipping 600 MB R2 upload on `app-ci.yml`.
- **100% Immutable SHA Pinning**: All local Composite Actions use inherently-pinned `uses: $/.github/actions/<name>`, and all 7 third-party actions are locked to immutable 40-char commit SHAs + `owner_id`/`repo_id` via `.github/workflows/actions.lock` (`gh actions-lock --verify`: `valid: true`, `findings: []`).

| Workflow | Allowed Trigger Events | Purpose | Target SLA (GitHub-Hosted Team Runners) |
|---|---|---|---|
| `app-ci.yml` | `push: [main]` (`app/**`, `guard/**`, `tools/**`, `spec/**`, `.github/actions/**`), `pull_request: [main, 'agent/issue-*']`, `issue_comment: [created]` (only `<!-- project-bridge:dependabot:run ` comments from the bridge) | Tier-0 fast build/unit/guards/diff-review (<3m) → 4-way Tier-1 E2E (`smoke` + `regression`, **reusing cached `engine-bundle-*` from R2 in ~10s, zero WASM rebuild**) → inline `deploy` job on `push` to `main` (`environment: production`, `sync-r2: "false"`, <1m) | **12–20 min** (vs 23h07m V1 `#1481`) |
| `engine-build.yml` | `push: [main]`, `pull_request: [main]` (`lift/**`, `ci/**`, `.github/actions/**`), `issue_comment: [created]` (only `<!-- project-bridge:dependabot:run ` comments from the bridge) | Content-addressed `rust-ss-build-*`, `blend2d-src-*`, `obj-cache-llvm23-*`, `hyb-cache-*`, `vst-ext-*`, `br-cache-v1-*`, and `engine-bundle-*` R2 caches (`ss-build engine` + `bundle`); boots (`<=15s`) + Welcome (`startStalls == 0`) → 4-way Tier-1 E2E (`smoke` + `regression`) → inline `deploy` job on `push` to `main` (`environment: production`, `sync-r2: "true"`) + `restack-children` (auto-retargets stacked `agent/issue-*` child PRs onto `main` after parent merge) | **20–40 min** (warm `obj-cache` + Stage 2B 52× faster link) |
| `agent-v2.yml` | `issue_comment: [created]` (only `<!-- project-bridge:run` comments from `oc-bridge-for-signature-studio[bot]`) | Project `#3` `Status`-driven L-113 2-model routing (`OPENCODE_MODEL` primary; single-shot `OPENCODE_MODEL_SLOW` last-resort only) + stage-aware circuit breaker (moves to `In review`) → isolated `worker` (`contents: read`, zero push secrets) → isolated `open-pr` (`oc-worker-for-signature-studio` with `pull_requests: write`, pushes `agent/issue-<N>` ONLY) → immutable-`main` `diff-review` + conditional `doc-lint.mjs` → `report` | **15–30 min** UI PR / **<55 min** engine PR |
| `pr-review.yml` | `pull_request: [opened, synchronize, reopened, ready_for_review]` (`main` and `agent/issue-*`, same-repo, non-draft), `issue_comment: [created]` (only `<!-- project-bridge:dependabot:` runs from the bridge) | Read-only OpenCode LLM review (`llm-review`, OIDC, immutable `origin/main` `trusted-main`) → `oc-pm-for-signature-studio` Approve / Request changes (`submit-review`) → `auto-merge` gate on immutable `main` (`run-auto-merge.sh`, merges only `main`-targeted PRs after `restack-children` retargets stacked children to `main` and full PR CI passes) | Per PR (review and merge gate) |
| `pm-triage.yml` | `issues: [closed]`, `pull_request: [closed]` (`main`; `pm-plan` job skipped for `agent/issue-*` branches and `closes/fixes/resolves #` bodies; GraphQL `closingIssuesReferences` links suppressed as `noop` by `precheck`) | Event-driven PM planning: sandboxed read-only `pm-plan` (OIDC, `OPENCODE_MODEL` only; `precheck` reads backlog + 100 closed non-PR issues via GraphQL with read-only `github.token`; enforces anti-runaway caps, Japanese n-gram dedupe, L-037 `M`/`L`/`XL` sizing, non-trivial `accept` validation, and deterministic hot-file `blocked_by` serialization) → `pm-apply` re-validates, re-checks live `openIssues`/`openPrs`/`recent24h` + hot-file blockers before each create, and files Task issues into Project `#3` with the `oc-worker-for-signature-studio` App token (`Ready` when unblocked, otherwise `Backlog`) | Per closed Issue or unlinked merged PR |
| `quarantine.yml` | `pull_request: [labeled]` (`label == 'run-quarantine'`) | PR-event-driven 12-area off-critical-path burndown suite for quarantined `expectFail` scenarios (zero `schedule` / `workflow_dispatch`) | On-demand per PR label |

**Status flow (GitHub Project `#3` `Status` is the only state store)**: `Backlog` (blocked by an open issue) → `Ready` (no blockers; `pm-work/project-bridge/` starts `agent-v2.yml`) → `In progress` (worker claimed, `<!-- harness-v2:status:in-progress -->`) → `In review` (attempt finished, or circuit breaker tripped) → `Done` (issue closed). A send-back sets `Status` back to `In progress` or comments on an `In review` issue. Labels such as `ready`/`running`/`failed` and `/retry` comments are retired.

---

## 2. Security, Governance & Anti-Regression Controls

1. **Zero Direct Pushes to `main` + Credential Isolation**:
   - `agent-v2.yml` splits untrusted `worker` (`contents: read`, zero `GH_APP_*` / `botid` credentials on disk) from isolated `open-pr` (uses `oc-worker-for-signature-studio` with `pull_requests: write` to push ONLY `agent/issue-<N>` and open/update a PR).
   - Production deploys run ONLY inside `app-ci.yml` and `engine-build.yml` on `push` to `main` under `environment: production` with job-level `concurrency: deploy-production` (never exposed to PRs or `worker`).
   - Enable GitHub Branch Protection / Ruleset on `main` requiring `app-ci` / `engine-build` Tier-0 + Tier-1 + `diff-review` checks and GitHub Merge Queue (squash-merge) — eliminating V1's post-`git pull` untested pushes.
2. **L-113 Strict 2-Variable Model Routing & Stage-Aware Circuit Breaker (`tools/harness-v2/model-router.mjs`)**:
   - **ONLY `OPENCODE_MODEL` and `OPENCODE_MODEL_SLOW` are allowed** as model variables (all legacy model variables/labels abolished with zero compatibility shims).
   - **`OPENCODE_MODEL` (`worker` / `reviewer` / `pm`) handles ~100% of runs**: all initial attempts, human send-backs, merge-conflict retries, first build/review retries (with `.handoff.md`), all `pr-review.yml` runs, all `pm-triage.yml` runs, and all `title`/`summary` sub-agents.
   - **`OPENCODE_MODEL_SLOW` (`worker-slow`) is strictly single-shot last-resort (`MAX_SLOW_FAILURES = 1`)**: invoked ONLY in `agent-v2.yml` when `OPENCODE_MODEL` is definitively confirmed unable to complete the task (`>=2` primary build/guard/diff-review failures, `>=2` distinct-SHA `oc-pm` `CHANGES_REQUESTED` rejections, or `>=3` mixed substantive failures — excluding `stage=infra`/`open-pr` failures and `merge-conflict` retries).
   - **Circuit breaker**: trips immediately after 1 `OPENCODE_MODEL_SLOW` failure (`MAX_SLOW_FAILURES = 1`), 2 infra/`open-pr` failures (`MAX_INFRA_FAILURES = 2`), or >2 merge-conflict retries / >=2 merge-conflict failures (`MAX_CONFLICT_RETRIES = 2`), posting `<!-- harness-v2:circuit-breaker -->` and moving Project `#3` Status to `In review`.
3. **Independent Automated Diff-Reviewer (`tools/harness-v2/diff-review.mjs`)**:
   - Runs from immutable `main` checkout on every PR; blocks OPFS native-picker bypasses (`#1481`), adding `expectFail`/`expectStop` inside gating `smoke/`/`regression/`, deleting protected tests/guards/OPFS files (`--diff-filter=AMD`), hardcoded `120` FPS, product PRs tampering with `guard/`/`.github/workflows/`, and no-op/comment-only/unauthorized-doc-only diffs on `agent/issue-*` branches (`insufficient-substance`; binary-only and deletion-only diffs remain an explicit deterministic-gate gap audited by Rule 1/`flags.sh`/`oc-pm`), and flags coined Japanese jargon (`coined-jp-jargon`).
4. **Hardened `guard/judge.sh`, `guard/flags.sh` & `guard/deploy-lint.sh`**:
   - `--diff-filter=AMD`, blocks gating-test suppression tampering, runs `opencode` in a `setsid` process group (killing detached children, deleting `$HOME/.opencode/bin`, and truncating `$GITHUB_ENV`/`$GITHUB_PATH` on exit), locks post-OpenCode steps (`BASH_ENV: ""`, root-owned system `PATH`, fail-closed `NODE_SHA` verification, `unset` of `GIT_DIR`/`LD_PRELOAD`), runs first-line fail-fast static/policy/spec gates (`diff-review.mjs`, `scan.sh`, `flags.sh`) from detached `origin/main` before worker code runs, executes `accept` inside a `setsid` process group (recording advisory fail-fast command & exit code while omitting untrusted stdout/stderr from LLM prompts), and relies on separate fresh-VM jobs (`open-pr` live base/title verification & `.github/` block, `diff-review`, `app-ci`, `engine-build`, and `pr-review` `oc-pm`) for authoritative isolation; `deploy-lint.sh` enforces strict Workflow Policy + SHA/`actions.lock` pinning across all workflows and Composite Actions.

### GitHub Apps (least-privilege identities)

| Identity | Role | Permissions and guard rails |
|---|---|---|
| `oc-bridge-for-signature-studio[bot]` | Project `#3` state bridge (`pm-work/project-bridge/`). Moves `Status`, posts the `<!-- project-bridge:run` comments that start `agent-v2.yml`, and posts the `<!-- project-bridge:dependabot:run` comments that start the gates in `app-ci.yml`, `engine-build.yml`, and `pr-review.yml`. | `issues: write`, `organization_projects: write`, `metadata: read`, `pull_requests: read`, `checks: read`. No `Administration` permission, even read-only (L-111). |
| `oc-worker-for-signature-studio[bot]` (`GH_APP_*`) | PR author. Used by `agent-v2.yml` (`select-and-route` status and breaker comments, `open-pr` branch push and PR, `diff-review` and `report` comments), by the auto-merge gate in `app-ci.yml`, `engine-build.yml`, and `pr-review.yml` (`run-auto-merge.sh`), and by `pm-triage.yml` `pm-apply` (files Task issues). | `pull_requests: write` (create, update, comment on, and merge PRs). Pushes only `agent/issue-<N>`, never `main`. The untrusted `worker` and `pm-plan` jobs hold no `GH_APP_*` secrets. |
| `oc-pm-for-signature-studio[bot]` (`GH_REVIEW_APP_*`) | Reviewer. Submits Approve or Request changes from the read-only LLM review in `pr-review.yml`. | Separate from the PR author, so the author never approves its own PR (L-109). Used only for review submission. |

### Governance rules (summary of `AGENTS.md`)

| Rule | Summary |
|---|---|
| L-109 | No writes by `github-actions[bot]` (`GITHUB_TOKEN`), including PR creation, review, comment, commit, push, and merge. Each write uses a GitHub App token from `tools/harness-v2/mint-app-token.sh`. |
| L-110 | Agents auto-merge Dependabot PRs (`dependabot[bot]`, same-repo `dependabot/*` branches) only for `app/package*.json` and `lift/**/Cargo.{toml,lock}` updates. Tier-0, Tier-1 E2E / Perf Gate, CodeQL, and the `oc-pm` review must all pass on `main`-defined gates. Changes under `.github/`, `guard/`, or `tools/harness-v2/` stay with human merge. `pull_request_target` and `workflow_run` are forbidden. |
| L-111 | `oc-bridge` has no `Administration` permission and makes no runtime write-permission lookups. The bridge does not use `author_association`; it trusts human operators only through the `BRIDGE_CONFIG.trustedOperatorLogins` allowlist, and requires non-bot senders (`type !== "Bot"`). Duplicate auto-start is suppressed by GraphQL `__typename == "Bot"` markers. The harness uses `TRUSTED_OPERATOR_LOGINS` or `TRUSTED_REVIEW_ASSOC`. |
| L-112 | OpenCode authentication uses OpenCode Console OIDC: `OPENCODE_OIDC_CLIENT_ID` exchanges the GitHub OIDC token for `OPENCODE_API_KEY`; the workflows reference no static auth secret. `id-token: write` is granted only to the OpenCode jobs `worker`, `llm-review`, and `pm-plan`. In those jobs, `run:` steps other than `setup-opencode` strip the OIDC variables with `exec env -u`; `uses:` steps keep the job environment. |
| L-113 | Strict 2-variable model policy: ONLY `OPENCODE_MODEL` and `OPENCODE_MODEL_SLOW` are allowed as model variables/secrets; all legacy model variables, env aliases, and escalation labels are abolished atomically (L-103/L-108). `OPENCODE_MODEL` handles all initial attempts, send-backs, merge-conflict retries, first retries, `pr-review.yml`, `pm-triage.yml`, and `title`/`summary` sub-agents. `OPENCODE_MODEL_SLOW` is strictly single-shot (`MAX_SLOW_FAILURES = 1`) in `agent-v2.yml` ONLY after confirmed `OPENCODE_MODEL` inability (`>=2` primary build/guard/diff-review failures, `>=2` distinct-SHA `oc-pm` rejections, or `>=3` mixed substantive failures; infra, `open-pr`, & merge-conflict retries excluded). |
| L-114 | Deferred (low priority): `oc-bridge` enforces the read-only `KILL_SWITCH_KV` (`agent_kill_switch` = `"on"`/`"off"`, `GET /kill-switch`, failing closed on missing binding or read error; Wrangler v4 `kv_namespaces` requires only `binding` so Workers Builds auto-provisions/inherits without committing any 32-hex ID per `L-006`) solely at Worker webhook/`scheduled()` entry with zero GitHub Actions-to-Workers calls; GitHub Actions OIDC middleware (`pm-work/project-bridge/src/oidc.ts`, JWKS/RS256 `iss`/`aud`/`repository` check) is deferred until needed. |

---

## 3. Unfakeable E2E, Perceptual QA & Exploratory Crash-Crawl Gates (`tools/e2e/`, `tools/ab/`)

- **All 21 regression gates (`scenarios/regression/r01..r21`) promoted into Tier-1 PR gating** (previously `r01..r18` were executed by ZERO workflows, and agents had zero automated way to perceive drag lag/inertia, edge glitches, slow LED fades, or UI crashes).
- **Real Canvas Presents, NOT Main-Thread `rAF`**:
  - `tools/e2e/lib/perf.mjs`, `run.mjs`, `lib/plan.mjs`, `judge.jq`, and `r07-topbar-numbers.mjs` sample `window.__app.canvasPresentedFrames` / `deskStats.presents` alongside `engineLateWriteLost` and `startStalls`.
  - `judge.jq` fails on `achievedFps <= 0`, `presentFps <= 0`, `startStalls > 0`, or `engineLateWriteLost > 0`.
  - `perf.mjs` removes Issue `#1509`'s self-comparing `sameRunBase` in favor of pinned `golden/perf/baseline.tsv` + hard `ABS_LIMIT` floors/ceilings (`startupEngineIdleMs <= 15000`, `minPresentFps >= 10`, `maxLateWriteLost == 0`).
- **Perceptual QA & Exploratory Crash-Detection Layer (`tools/e2e/lib/perceptual.mjs`, `r19..r21`)**:
  - **`r19-drag-responsiveness.mjs`**: Executes Playlist & Piano Roll bottom-right drags and enforces active-drag real canvas present FPS (`>= 12`), post-drop **tail-motion / "inertia" budget** (`<= 150ms`, catching uncoalesced `WM_MOUSEMOVE` backlogs), **top & left 16px edge integrity** (`shiftedRegionDiff <= 4%`), and newly exposed strip cleanliness (`blankShare < 5%`).
  - **`r20-led-fade-cadence.mjs`**: Clicks Channel Rack Mute/Solo LED (mute + unmute), samples the LED pixel patch at ~40ms wall-clock cadence over 2s, and asserts wall-clock fade completion (`<= 900ms`, catching slow-motion timer/DWM/virtual-clock fade stalls).
  - **`r21-welcome-ui-crash-crawl.mjs`**: Systematically crawls Welcome cards (including `Launch Loop Starter`), multi-plugin demos (`Asher Postman - Future House.flp`), all 10 Settings tabs, core windows (`F5`–`F9`), and menus (`FILE`/`ADD`/`TOOLS`/`HELP`), enforcing **0 engine aborts (`state === 'engine-idle'`, `exit === null`) and 0 browser console/page errors**.
- **Scroll Ghosting & Interactive Smoke Gates**:
  - `r13-settings-general-scroll.mjs` computes interior round-trip pixel diff `diff(top, up)` inside Settings content pane (`<= 2%`) + non-zero scroll delta (`>= 1%`), catching interior scroll ghosting/smearing immediately.
  - New gating smoke scenarios (`ALLOWED_MARKS = []`): `opfs-file-open.mjs` (`#fx-input-files` opens AND `nativeFileChooserOpened === 0`), `welcome-close-stability.mjs`, `knob-left-drag.mjs`, and `playlist-drag.mjs`.
- **Tightened A/B Gates (`tools/ab/gates.mjs`)**: P2 `>= 0.95×` FPS + `>= 10` FPS floor, `<= 1.10×` p95 latency; P3 `NOISE_BAND = 2` + `engineLateWriteLost === 0`.

---

## 4. Stateless Control Plane (`tools/harness-v2/reconcile.mjs`)

Replaces `.tmp-watch.sh` (which blocked 3–5h inside single-run `gh run watch` and capped closed issues at `--limit 500`) and the `$584` sticky PM session:
- Run via a stateless periodic check: `node tools/harness-v2/reconcile.mjs --json`.
- Inspects all open PRs, active runs, Project `In progress` issues, and 2-failure circuit breakers in one non-blocking `<3s` paginated pass, identifying merge-ready green PRs and alerting on red `main`.

---

## 5. L-113 Strict 2-Variable Model Policy, Anti-Micro-Question & Anti-Violation Governance

Reference specs:
- [`tools/harness-v2/agent-policy.md`](../tools/harness-v2/agent-policy.md) — **3-Tier Decision Authority Matrix** + **Normal Modern Japanese Terminology Rule** engineered to stop micro-question fatigue, coined Japanese jargon, and repeat project wipes mechanically.
- [`tools/harness-v2/opencode-v2.jsonc`](../tools/harness-v2/opencode-v2.jsonc) — **L-113 OpenCode V2 policy template**: `worker`/`intake`/`reviewer`/`watchdog`/`title`/`summary` = `{env:OPENCODE_MODEL}`, `worker-slow` = `{env:OPENCODE_MODEL_SLOW}` (last-resort single-shot only), Tier-2 deny `policies`, and `question: deny` across all agents.
- [`tools/harness-v2/.textlintrc.json`](../tools/harness-v2/.textlintrc.json) + [`tools/harness-v2/doc-lint.mjs`](../tools/harness-v2/doc-lint.mjs) — Fast tuned Markdown doc linter (`textlint-rule-preset-ai-words-ja` + `textlint-crucible-dict.json`, `@textlint-ja/textlint-rule-preset-ai-writing`, and low-noise `textlint-rule-preset-jtf-style`) invoked only when `.md` files change (0ms cost on code-only PRs), complementing `diff-review.mjs`'s code-comment jargon check.

### Key Principles
1. **`OPENCODE_MODEL` Carries Nearly 100% of Tokens Safely (L-113)**: With **small scoped issues**, **fast incremental builds**, **unfakeable Tier-1 + `diff-review.mjs` gates**, and **structured `.handoff.md`**, `OPENCODE_MODEL` handles initial attempts, send-backs, first retries, PR reviews, and PM triage cleanly. `OPENCODE_MODEL_SLOW` usage stays as close to zero as possible — invoked strictly single-shot ONLY after `OPENCODE_MODEL` is definitively confirmed unable to complete the task.
2. **Default-First Execution (Zero Micro-Question Fatigue)**: Tier 1 of `agent-policy.md` mandates immediate autonomous defaults for all reversible engineering choices and denies the `question` tool at the OpenCode policy layer.
3. **Hard Infrastructure Containment**: Safety lives in ephemeral GitHub-hosted VMs, Workflow Policy, `actions.lock` SHA pinning, Branch Protection + Merge Queue, `environment: production`, and immutable-`main` `diff-review.mjs` — never prompt-only promises.

---

## 6. Post-Overhaul Compute & Execution Topology (GitHub-Hosted Team Runners Primary)

Our **Crucible** Stage 2B build overhaul slashed build weight dramatically (`link` **458.3s → 8.8s [52×]**, peak RSS **8.70 GiB → 748 MiB [11.9×]** on link, `gen-all` **96.8s → 13.4s [7.2×]**, `pack-assets.mjs` **515s → 7.01s**, `app` build **229ms**) — which makes **GitHub-Hosted Team Runners (60 parallel `ubuntu-latest` VMs already paid for by the owner)** fast, massively parallel, and 100% zero-blast-radius for a public repository!

| Dimension | **Primary: GitHub-Hosted Team Runners (`ubuntu-latest`, 60 parallel)** *(Selected)* | Optional Future Consideration: Environment + Policy-Gated Self-Hosted GPU Runner |
|---|---|---|
| **Public Repo Security** | **Gold standard** — fresh ephemeral GitHub-managed VM per job; zero exposure of local host, `$HOME`, or LAN to untrusted PR code. | **Unsafe on public repo PRs** unless strictly gated behind a protected GitHub Environment + Workflow Policy (`push` to `main` / owner-approved only). |
| **Parallelism & Queueing** | **60 concurrent jobs** — runs all 4 Tier-1 E2E shards + multiple PR `worker`s + 12 `quarantine` shards simultaneously with zero queue wait! | Single-host contention across concurrent jobs. |
| **UI (`app/`) PR → Live** | **12–20 min** (reuses cached `engine-bundle-*`, skips R2 upload, 60-way parallel E2E). | 5–10 min (local warm cache). |
| **Engine (`lift/`) PR → Live** | **20–40 min** (after Stage 2B 52× faster link + warm `obj-cache`, dropping to **<15 min** after Day 3–4 kills Emscripten & C-lift!). | 10–25 min. |
| **GPU Rendering Verification** | Hosted Tier-1 runs Playwright Chromium (SwiftShader) for deterministic functional/invariant/regression gating (`r01..r18` + `smoke`). | Optional future `environment: gpu-bench` (owner-approved `main` only) for automated RTX 5080 240Hz real-GPU perf benchmarking (never untrusted PRs). |
| **Workflow Policy Compliance** | **100% compliant** out-of-the-box (`actions.lock` + Branch/PR/Issues events only + `environment: production`). | Requires explicit runner-group & Environment policy rules. |

**Architecture Decision**:
- **GitHub-Hosted Team Runners (`ubuntu-latest`, 60 parallel)** are the **single primary execution target** for `app-ci.yml`, `engine-build.yml`, `agent-v2.yml`, and `quarantine.yml` (including inline `deploy` jobs under `environment: production`).
- Because Day 3–4 eliminates Emscripten and 554 MB of generated C, even full engine builds will run in **<15 minutes on standard `ubuntu-latest`** — getting fast turnaround WITHOUT any public-repo self-hosted runner risk!
- An Environment-protected, Workflow-Policy-constrained self-hosted GPU runner remains strictly an **optional future consideration** for post-merge real-GPU 240Hz benchmarking on `main` only (never for untrusted PRs).

---

## 7. Project Crucible — Concrete 7-Day Planned Downtime Overhaul Roadmap

Owner-approved ~7-day pause of ongoing V1 autonomous development to execute the full **Crucible** structural cutover cleanly:

| Day | Focus & Concrete Work | Exit Gate (Must Pass Before Next Day) |
|---|---|---|
| **Day 1** | **Crucible Freeze + Build Overhaul + Policy-Compliant Harness V2 Cutover**: Set active thrashing V1 issues (`#1386`/`#1395`/`#1546`/`#1552`) to `Backlog` in Project `#3`, retire `.tmp-watch.sh` and `$584` sticky PM session on `aw`, enable GitHub Branch Protection + Merge Queue + `production` Environment on `main`, land Crucible Stage 2B Build Overhaul (52× link / 12× RAM / 73× pack-assets) + Workflow-Policy-compliant Harness V2 (Composite Actions, `actions.lock` SHA pinning, zero `workflow_run`/`workflow_dispatch`/`workflow_call`/`schedule`, L-113 `OPENCODE_MODEL`-primary routing). | `gh actions-lock --verify` (`valid: true`), `spec/guard.test.sh` PASS, `spec/workflow.test.sh` PASS, `guard/scan.sh` (0 findings), `ss-build engine` link <15s & RSS <1 GiB. |
| **Day 2** | **Land Crucible Stage 2A + 2B Runtime, Stability & `#1395` All-7-Languages Fixes**: Merge Stage 2A host overhaul + Stage 2B runtime/stability fixes (4.66s warm boot, 40–53ms `wasm_instantiated`, 240Hz focus auto-upgrade, 181 FPS / 8% FL CPU / 0 crashes >2 GiB Song Mode, 7/7 languages `#1395` + `ilsvg_x64` realmod, 0 scroll ghosting, 0 boot console errors, repo-wide Japanese normalization). | Live RTX 5080 verification: warm boot <5s, Song Mode >2 GiB 0 crashes / 0 underruns / 0 lateLost, 7/7 languages boot cleanly, 7 separate `xmod` plugins verified live, Tier-1 E2E (`smoke` + `r01..r18`) green on `ubuntu-latest`. |
| **Day 3** | **Kill Emscripten → Bare `wasm-ld` + Dedicated Audio Web Worker Pthreads**: Strip Emscripten JS glue (`engine-glue.js` 2.4 MB → ~5 KB), `acorn-optimizer`, `EM_JS` trampolines, and `"emsc"` at `0x0` (restoring true NULL-page trap); switch to bare `clang --target=wasm32` / `wasm-ld` + dedicated audio Web Worker (`wasm32` shared memory + Atomics) fully decoupling Song Mode DSP from UI/GDI. | Clean bare `wasm-ld` build (<10s link), true `0x0` trap verified, Song Mode under 1000Hz mouse stress = **0 underruns / 0 `engineLateWriteLost`**. |
| **Day 4** | **Kill C-Lift & Software Blend2D → 100% `ss-wasmgen` + Rust Interp + GPU 2D**: Complete remaining instructions in `ss-wasmgen` + compact Rust interpreter fallback for cold/dynamic/VST3 code (deleting 554 MB generated C & 165-unit C compile so `ubuntu-latest` engine builds drop <15m!); migrate hot 4K GDI/Blend2D blits to GPU-backed WebGL2/OffscreenCanvas 2D path. | Zero C-lift translation units in build, full cold engine build <15m on `ubuntu-latest` (<60s locally), 4K UI steady >120–240 FPS with <5% CPU blit overhead. |
| **Day 5** | **Replace Toxic C Runtime Subsystems with Memory-Safe Rust (`wasm32`)**: Port highest-crash C subsystems (`fle_vfs`, `fle_reg`, `fle_win`/`fle_gdi` surface lifetimes & dynamic tables, `fle_seh`, `fle_audio_ring`) to Rust (`wasm32-unknown-unknown`), eliminating the 1,759 `abort()` landmines and `s->bits` UAF / fixed-table overflows permanently. | `cargo test` green, 0 `abort()` calls on benign Win32 paths, stress/fuzz session (Welcome, Playlist drag, knob turn, Settings all tabs, theme/lang switch) = **0 crashes**. |
| **Day 6** | **GitHub-Hosted Team Runners + L-113 OpenCode V2 Cutover**: Switch GitHub Actions Workflow Policy from Evaluate → Enforce, install `opencode-v2.jsonc` (`OPENCODE_MODEL` primary / `OPENCODE_MODEL_SLOW` last-resort) + `agent-policy.md` + stateless `reconcile.mjs` check; run 3–5 canary issues (1 UI, 1 bugfix, 1 plugin) end-to-end on `ubuntu-latest` through `agent-v2` → `open-pr` (`oc-worker-for-signature-studio`) → `diff-review` → Tier-1 → Merge Queue → inline `deploy`. | All canary PRs land in **<25m UI / <45m engine** on GitHub-hosted runners, **near-zero `OPENCODE_MODEL_SLOW` usage**, 0 Workflow Policy blocks, 0 micro-questions, 0 OPFS/test regressions. |
| **Day 7** | **24h Supervised Crucible Soak Test & Production Resume**: Unpause autonomous backlog in controlled waves (leveraging 60 parallel GitHub Team runners) under `reconcile.mjs` + tiny-token stateless watchdog monitoring; verify Wave-2 plugin scalability (61-import `xmod_call`), zero broken `main` commits, and stage-aware circuit breaker behavior; publish final Crucible scorecard & resume steady-state autonomous dev. | 24h soak: **0 red `main` commits**, **0 blind retry thrash loops**, **near-zero `OPENCODE_MODEL_SLOW` usage**, **>85% first-pass PR rate**, **P1 <5s / P2 ≥120–240 FPS / P3 0 underruns** sustained in live prod. |
