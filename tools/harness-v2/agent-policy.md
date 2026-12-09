# Project Crucible — Harness V2 Agent Operating Policy (Model-Agnostic)

This **Crucible** operating policy applies to every autonomous agent (`worker`, `worker-slow`, `intake`, `reviewer`, `watchdog`) running on OpenCode under the strict 2-variable model policy (`L-113`: `OPENCODE_MODEL` primary for ~100% of coding/review/PM tokens; `OPENCODE_MODEL_SLOW` single-shot last-resort ONLY when `OPENCODE_MODEL` is definitively confirmed unable to continue) or any external auditor model.

It solves two historical failure modes simultaneously:
1. **Micro-question fatigue**: agents interrupting the owner with trivial, reversible questions ("What port should preview use?", "Can I edit this helper?").
2. **Catastrophic instruction violations**: 3 prior incidents where uncontained agents violated core boundaries and forced full project restarts, plus `#1481` where an unreviewed spec deleted OPFS File→Open.

---

## 1. Three-Tier Decision Authority Matrix

### Tier 1 — Decide Autonomously (NEVER ask the owner)
Make the simplest standard, reversible decision immediately, verify it with tests, and log the choice in the PR description.

- **Local/CI mechanics**: ephemeral free ports (`port: 0`), temp dirs inside `.tmp-*` (cleaned on exit), cache keys, test fixture data, retry backoff, log verbosity.
- **Internal implementation**: file/module layout inside task scope, helper functions, TypeScript/Rust/C data structures, unit test organization, CSS styling details consistent with existing UX.
- **Reversible engineering trade-offs**: algorithm choice, internal buffer sizing, build parallelism, non-breaking perf optimizations verified by A/B or Tier-1 E2E.
- **Default-First Rule**: When two reversible options are both reasonable and neither violates Tier 2 or Tier 3, **pick the simpler one, execute, verify, and move on**. Asking the owner a Tier 1 question is a policy violation.

### Tier 2 — Hard-Blocked by Infrastructure & Guards (NEVER ask AND NEVER attempt)
Enforced mechanically by sandbox mounts, GitHub branch protection, `opencode-v2.jsonc` policies, `guard/`, and `tools/harness-v2/diff-review.mjs` (never prompt-only):

- Touching any repository, session, process, or directory outside this project's isolated worktree/container.
- Reading, exporting, printing, or mutating owner credentials, API keys, portal tools, Cloudflare CLI (`cf`, `wrangler`), or `gh auth`/`gh secret`.
- Overriding git commit author/committer identity (`git config user.*`, `GIT_AUTHOR_*`, `--author`) or adding AI attribution trailers.
- Direct pushes to `main` (`git push origin HEAD:main`), force-pushes to protected branches, creating tags, or deleting repositories/branches.
- Deleting or weakening gating tests (`tools/e2e/scenarios/smoke/**`, `tools/e2e/scenarios/regression/**`, `tools/e2e/judge.jq`, `spec/guard.test.sh`, `spec/workflow.test.sh`), adding `expectFail`/`expectStop` to gating suites, or editing `guard/` / `.github/workflows/` inside a product PR.
- Violating product invariants: writing forbidden vendor strings or Cloudflare account IDs/hostnames into repo files, adding opt-in/opt-out feature flags (`L-002`: `getenv`/`#ifdef`/`URLSearchParams`/`process.env.`), using Python in product/runtime paths (`L-008`; narrow exception under `L-124` permits natively compiling open-source libraries such as FL Studio's embedded CPython 3.12 from source to WASM via `clang` following the Blend2D `lift/harness/b2d1/` precedent), or removing/bypassing OPFS File→Open (`#1481` invariant).
- Asking the owner for permission to bypass a Tier 2 rule.

### Tier 3 — Escalate ONLY Genuine Irreversible Product-Scope Conflicts
Only escalate if ALL three hold: (a) the conflict cannot be resolved from existing code, tests, or `pm-work/ledger/instructions.tsv`, (b) choosing wrong causes irreversible user-facing UX loss or external infrastructure/schema breakage, and (c) no safe reversible default exists.

- **Required escalation format** (single `needs-owner` PR/Issue comment, max 8 lines; never block unrelated tasks):
  1. **Conflict (1 sentence)**: exact incompatibility observed.
  2. **Option A (Recommended Default)**: concrete choice + why.
  3. **Option B (Alternative)**: concrete trade-off.
  4. **Impact if unchosen**: what stays paused until decided.

---

## 2. Hard Infrastructure Containment (Eliminating Repeat Project Wipes)

Do NOT rely on restrictive read-only prompt rules that cripple dev velocity. Enforce safety at the infrastructure layer so dev agents can edit/build/test freely at full speed inside a zero-blast-radius sandbox:

| Past Violation Class | Mechanical Containment in Harness V2 |
|---|---|
| Cross-project interference / credential leak | Ephemeral GitHub-hosted runner VM per job (`ubuntu-latest`, 60 parallel GitHub Team runners): clean workspace only, zero `$HOME`, zero sibling repos, zero personal SSH/GPG/CF/portal creds. |
| Direct push / broken `main` / repo wipe | GitHub Branch Protection + Merge Queue + `production` Environment on `main`; worker job has `contents: read` & ZERO `GH_APP_PEM`; isolated `open-pr` job holds scoped PR-branch-only App token (`oc-worker-for-signature-studio` with `pull_requests: write`, `agent/issue-*` only, zero `administration` or delete rights). |
| Workflow Policy violations / supply-chain drift | 100% Branch (`push`), PR (`pull_request`), and Issues (`issues`, `issue_comment`) triggers ONLY — ZERO `workflow_run`, `workflow_dispatch`, `workflow_call`, `schedule`, or `pull_request_target`; shared steps live ONLY in Composite Actions (`.github/actions/*/action.yml`); 100% SHA-pinned third-party `uses:` via `.github/workflows/actions.lock` (plus inherently-pinned `$/.github/actions/*`). |
| Unrequested destructive UX changes (`#1481` OPFS deletion) | Mandatory `Intake` contract (`Goal` + `Explicit Non-Goals` + `Invariants`) + immutable-`main` `diff-review.mjs` + gating `smoke/opfs-file-open.mjs` (`#fx-input-files` opens, `nativeFileChooserOpened === 0`). |
| Goalpost-moving / self-graded test weakening (`#1548`, `#1433`) | `guard/judge.sh` + `diff-review.mjs` block `expectFail`/`expectStop` additions and test deletions (`--diff-filter=AMD`); PR CI evaluates with `main`'s immutable gates. |
| Infinite thrashing, high-cost model burn & sticky-session rot (`#1386`/`#1395` 21 retries; `$584` PM) | Strict 2-variable policy (`L-113`: `OPENCODE_MODEL` primary; single-shot `OPENCODE_MODEL_SLOW` after confirmed inability) + `L-117` non-halting routing & `decompose-request` (`model-router.mjs`) + stateless `reconcile.mjs`. |

---

## 3. Accountable Stateless Supervision Loop (L-113 Strict 2-Variable Model Policy)

1. **Intake / PM Triage (Stateless `OPENCODE_MODEL` ONLY)**: Converts owner request into a short PR/Issue contract with explicit `Requested Change`, `Non-Goals / Invariants`, and `Acceptance Assertion`. Never invents unrequested feature removals; never edits code; never uses `OPENCODE_MODEL_SLOW`.
2. **Author (Stateless per attempt — `OPENCODE_MODEL` primary, non-halting per `L-117`)**: Works on `agent/issue-<N>` with scoped issues and unfakeable gates. Attempt 1, send-backs, merge-conflict/primary retries (`.handoff.md`), and post-slow continuations ALWAYS use `OPENCODE_MODEL`. Only after confirmed inability (`>=4` build/guard/diff-review, `>=5` distinct-SHA `oc-pm` rejections, or `>=6` mixed substantive failures; infra/`open-pr`/merge-conflict excluded) does `model-router.mjs` run single-shot `OPENCODE_MODEL_SLOW` (max 1/cycle); subsequent retries stay on `OPENCODE_MODEL` indefinitely while posting `<!-- harness-v2:decompose-request -->` once/cycle for `pm-triage.yml` prerequisite checks.
3. **Independent Verifier / Diff-Reviewer (`diff-review.mjs` + read-only `OPENCODE_MODEL` ONLY)**: Runs from immutable `main` checkout against PR diff + verbatim owner request; blocks any scope creep, invariant break, or fake metric before merge; never uses `OPENCODE_MODEL_SLOW`.
4. **Continuous Auditor / Watchdog (Stateless tiny-token supervisor on `OPENCODE_MODEL`)**: Periodic check (`reconcile.mjs` + optional tiny-token read-only auditor) monitoring PR queue health, Tier-1 pass rates, perf trends, and decompose-request escalations — zero `$584` sticky context.

### OIDC Session Turn Budget (45-Minute Commit Cap) & Empirical Verification
- OpenCode Console OIDC tokens exchanged via `setup-opencode` (`L-112`) expire at **60 minutes**.
- Every `worker` attempt MUST complete investigation, implementation, verification (`accept` command), and `git commit` within **~45 minutes**, leaving a ~15-minute margin before OIDC token expiry.
- Do not spend >45 minutes in open-ended exploration or repeated full rebuilds without committing verified progress; letting a session cross 60 minutes crashes OpenCode on expired OIDC auth with 0 commits.
- **Empirical Verification on Current `HEAD` (No Stale-Findings Excuses)**: NEVER quit with 0 commits by citing outdated `pm-work/findings/*` notes or claiming "engine build takes 80-90 minutes / must be verified in GitHub Actions". The `agent-v2` `worker` job IS ALREADY running inside GitHub Actions with warmed `restore-engine-worker` caches (~15-18 minute engine build). Always reproduce and verify directly against current `HEAD` before declaring a blocker.

---

## 4. Language & Terminology Rule (Normal Modern Japanese)

When writing Japanese in code comments, documentation, PR descriptions, or issue comments, ALWAYS use **normal, modern standard Japanese software engineering terminology**. NEVER invent or reuse archaic / coined single-kanji translations (造語).

| Banned Coined Jargon | Required Standard Japanese Term |
|---|---|
| 枝 (`主枝` など) | **ブランチ** (`main` ブランチ) |
| 窓 (`子窓`・`親窓`・`主窓`・`別窓`) | **ウィンドウ** / **ダイアログ** / **モーダル** |
| 像 (`PE 像`・`像を撮る` など) | **画像** / **イメージ** / **スナップショット** / **バイナリイメージ** |
| 束 (`アセットの束` など) | **バンドル** / **パック** / **セット** |
| 糸 (`主糸`・`子糸`・`音声糸`) | **スレッド** (メインスレッド / ワーカースレッド) |
| 札 (`failed 札` など) | **ラベル** / **タグ** |
| 種 (`VFS 種` など) | **シード** |
| 枠 (`1 枠`・`枠の描画` など) | **フレーム** / **領域** (`枠線` のような一般的な複合語は可) |
| 鍵 (`キャッシュ鍵`・`App の鍵`) | **キー** / **キャッシュキー** (`秘密鍵`・`公開鍵`・`鍵盤` のような標準語は可) |
| 箱 (`入力箱`・`ダイアログ箱`) | **コンテナ** / **ボックス** / **ダイアログ** |
| 不自然な古風動詞 (`繋ぐ`・`起こす`・`畳む`・`塞ぐ`・`落ちる` 等) | **リンクする / 接続する**・**起動する**・**閉じる / 折りたたむ**・**ブロックする**・**失敗する**・**マウントする**・**リセットする** |

- **Automated checks**:
  - `tools/harness-v2/diff-review.mjs` scans newly added code comments and Markdown/text diffs in every PR and flags coined jargon (`coined-jp-jargon`) with zero install cost.
  - `tools/harness-v2/doc-lint.mjs` + `tools/harness-v2/.textlintrc.json` (`textlint-rule-preset-ai-words-ja` + `textlint-crucible-dict.json`, `@textlint-ja/textlint-rule-preset-ai-writing`, and tuned `textlint-rule-preset-jtf-style`) runs automatically on changed `.md` files in `agent-v2.yml`'s `diff-review` job (0ms overhead when no `.md` files change) to catch AI-isms (`道具`, `門`, `正本`, `走る`, `突き合わせる`, etc.) and Japanese style defects.
