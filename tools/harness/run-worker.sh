#!/usr/bin/env bash
# tools/harness/run-worker.sh
# Extracted, testable worker runner replacing agent-v2.yml inline one-liner (HRN-15).
# Scrubs all Actions OIDC/runtime/GITHUB_* env vars and reads AGENTS.md strictly from immutable $MAIN_SHA (HRN-01).
set -euo pipefail

# Re-exec cleanly without Actions OIDC/runtime/cache tokens in environment.
if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}${ACTIONS_RUNTIME_TOKEN+x}${ACTIONS_RUNTIME_URL+x}${ACTIONS_CACHE_URL+x}${ACTIONS_RESULTS_URL+x}${ACTIONS_CACHE_SERVICE_V2+x}" ]; then
  exec env \
    -u ACTIONS_ID_TOKEN_REQUEST_TOKEN \
    -u ACTIONS_ID_TOKEN_REQUEST_URL \
    -u ACTIONS_RUNTIME_TOKEN \
    -u ACTIONS_RUNTIME_URL \
    -u ACTIONS_CACHE_URL \
    -u ACTIONS_RESULTS_URL \
    -u ACTIONS_CACHE_SERVICE_V2 \
    bash --noprofile --norc -eo pipefail "$0" "$@"
fi

: "${ISSUE:?ISSUE is required}"
: "${MAIN_SHA:?MAIN_SHA is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "run-worker: invalid ISSUE: $ISSUE" >&2; exit 2; }
[[ "$MAIN_SHA" =~ ^[0-9a-fA-F]{40}$ ]] || { echo "run-worker: invalid MAIN_SHA: $MAIN_SHA" >&2; exit 2; }

attempt="${ATTEMPT:-1}"
tier="${ROUTED_TIER:-primary}"
budget="${BUDGET_NOTE:-standard}"
task_file="${TASK_FILE:-$RUNNER_TEMP/task.md}"
issue_json="${ISSUE_JSON:-$RUNNER_TEMP/issue.json}"
out_dir="${OUT_DIR:-$RUNNER_TEMP/out}"
opencode_bin="${OPENCODE_BIN:-opencode}"
allow_unchanged="${ALLOW_UNCHANGED_PR_DIFF:-false}"

[ -f "$task_file" ] || { echo "run-worker: missing task file $task_file" >&2; exit 1; }
if [ -L "$issue_json" ]; then
  echo "run-worker: refusing symlinked issue metadata $issue_json" >&2
  exit 1
fi
if [ -f "$issue_json" ]; then
  issue_state=$(jq -r '(.state // "") | ascii_downcase' "$issue_json" 2>/dev/null || true)
elif [ -n "${GH_REPO:-}" ] && [ -n "${GH_TOKEN:-}" ]; then
  issue_state=$(gh api "repos/$GH_REPO/issues/$ISSUE" --jq '(.state // "") | ascii_downcase' 2>/dev/null || true)
else
  echo "run-worker: missing issue metadata $issue_json (cannot verify issue #$ISSUE is open)" >&2
  exit 1
fi
if [ "$issue_state" != "open" ]; then
  echo "run-worker: issue #$ISSUE is ${issue_state:-unknown} (not open); refusing to launch opencode" >&2
  exit 1
fi
mkdir -p "$out_dir"

sgit() {
  HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent \
  GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null "$@"
}

ran=0
op_pid=""
fail_stage=agent
cleanup() {
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  if [ -n "$op_pid" ]; then
    kill -KILL -- "-$op_pid" 2>/dev/null || true
  fi
  rm -rf .opencode .handoff.md "$HOME/.opencode/bin"
  if [ "$ran" = "1" ]; then
    rm -f "$out_dir/meta.json" "$out_dir/judge.txt" "$out_dir/diff-review.md" "$out_dir/accept-output.txt" "$out_dir/open-pr.json" "$out_dir/diff-review.json"
    # zeroCommitInfra marks infra set here (redact-output.sh keeps it); prep.sh's pre-launch infra lacks it.
    infra_mark=""
    [ "$fail_stage" = "infra" ] && infra_mark='"zeroCommitInfra":true,'
    printf '{"issue":%s,"stage":"%s",%s"tier":"%s","attempt":%s}\n' "$ISSUE" "$fail_stage" "$infra_mark" "$tier" "$attempt" > "$out_dir/meta.json"
  fi
  if [ -n "${GITHUB_ENV:-}" ]; then
    [ -L "$GITHUB_ENV" ] && rm -f "$GITHUB_ENV" || chmod u+w "$GITHUB_ENV" 2>/dev/null || true
    printf 'OPENCODE_API_KEY=\nOPENCODE_CONFIG_CONTENT=\n' > "$GITHUB_ENV" || true
  fi
  if [ -n "${GITHUB_PATH:-}" ]; then
    [ -L "$GITHUB_PATH" ] && rm -f "$GITHUB_PATH" || chmod u+w "$GITHUB_PATH" 2>/dev/null || true
    : > "$GITHUB_PATH" || true
  fi
}
trap cleanup EXIT

# HRN-01: Read AGENTS.md strictly from immutable $MAIN_SHA (never from dirty worker branch).
agents_md=$(sgit show "${MAIN_SHA}:AGENTS.md") || {
  echo "run-worker: failed to read immutable AGENTS.md from $MAIN_SHA" >&2
  exit 1
}

prompt_file="$RUNNER_TEMP/prompt.md"
{
  printf '%s\n' "$agents_md"
  printf '\n\n---\n\n## Task (Issue #%s, Attempt %s, Tier %s — %s)\n\n' "$ISSUE" "$attempt" "$tier" "$budget"
  printf '> Time budget: OIDC tokens expire at 60m; finish verification and commit within ~45m. Run long commands directly in the foreground. Reuse prebuilt lift/target/release/ss-build when lift/crates/ is untouched.\n\n'
  printf '> CI verification: this run is inside GitHub Actions worker.yml (GITHUB_ACTIONS=true; L-009: work runs in Actions), not on the owner local machine that L-132 refers to. Playwright and demo projects are provisioned, so when the Task needs E2E or plugin verification, run `node tools/e2e/run.mjs` and `tools/plugin-run/run.mjs` here.\n\n'
  cat "$task_file"
  if [ -s .handoff.md ]; then
    printf '\n\n---\n\n'
    cat .handoff.md
  fi
} > "$prompt_file"

before_sha=$(sgit rev-parse HEAD)
rc=0
ran=1
rm -f "$out_dir/meta.json" "$out_dir/agent-diag.txt"
printf '{"issue":%s,"stage":"agent","tier":"%s","attempt":%s}\n' "$ISSUE" "$tier" "$attempt" > "$out_dir/meta.json"

# Scrub all GITHUB_*, ACTIONS_*, and GH_TOKEN vars when spawning the worker agent process group.
scrub_args=()
while IFS= read -r v; do
  [ -n "$v" ] || continue
  scrub_args+=(-u "$v")
done < <(compgen -e | grep -E '^(GITHUB|ACTIONS)_|^GH_TOKEN$' || true)

setsid env "${scrub_args[@]}" "$opencode_bin" run --agent worker < "$prompt_file" > "$out_dir/report.md" 2> "$RUNNER_TEMP/stderr.log" &
op_pid=$!
wait "$op_pid" || rc=$?
kill -KILL -- "-$op_pid" 2>/dev/null || true
op_pid=""

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
rm -rf .opencode .handoff.md "$HOME/.opencode/bin"

# Short sanitized single-line-per-entry text (ANSI/control chars and runner paths stripped, capped in bytes).
sanitize_excerpt() {
  sed -e 's/\x1b\[[0-9;?]*[ -\/]*[@-~]//g' -e 's/[[:cntrl:]]//g' \
    -e 's#\(/home/runner\|/tmp\|/opt\|/github\)/[^[:space:]"'"'"'`)]*#<path>#g' |
    awk 'NF' | head -c "$1" | iconv -c -f UTF-8 -t UTF-8 || true
}

# Worker's own stop reason: `## Blocked` / `## Conclusion`-style section if present, else the last non-empty lines.
report_excerpt() {
  awk '
    /^#+[[:space:]]/ { insec = (tolower($0) ~ /blocked|conclusion|summary|result|stop|結論|まとめ|ブロック|停止/); if (insec) { sec = ""; found = 1 } }
    insec { sec = sec $0 "\n" }
    NF { n++; tail[n % 8] = $0 }
    END {
      if (found) { printf "%s", sec; exit }
      for (i = n - 7; i <= n; i++) if (i > 0) print tail[i % 8]
    }
  ' "$1" | sanitize_excerpt 400
}

head_now=$(sgit rev-parse HEAD)
dirty=$(sgit status --porcelain)
if [ "$head_now" = "$before_sha" ]; then
  if [ "$rc" -eq 0 ] && [ -z "$dirty" ] && [ "$allow_unchanged" = "true" ]; then
    echo "run-worker: opencode verified existing PR diff with clean tree (ci-rerun eligible); proceeding to judge"
  else
    # Zero new commits. Line 1 of agent-diag.txt is a stable category: report-worker-attempt.sh hashes only that
    # line, so maxIdenticalFailures still halts repeats. The lines after it carry the evidence to the report
    # comment and pm:decompose. Only upstream/runner errors in the last stderr lines count as infra
    # (docs/HARNESS_V3.md §3). Worker-side outcomes (dirty tree, empty report, deliberate stop) stay agent.
    report="$out_dir/report.md"
    diag="$out_dir/agent-diag.txt"
    infra_re='(status|http|code)[^0-9a-z]{0,12}(401|429|5[0-9][0-9])\b|rate[ -]?limit|quota|unauthori[sz]ed|invalid api key|ProviderAuthError|APIError|overloaded|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|opencode/shell|spawn [^ ]*sh ENOENT'
    rm -f "$diag"
    if [ "$rc" -eq 0 ] && line=$(tail -n 20 "$RUNNER_TEMP/stderr.log" 2>/dev/null | grep -aiE "$infra_re" | tail -n 1); then
      fail_stage=infra
      printf 'run-worker: infra: upstream/runner error in opencode stderr\n%s\n' "$(printf '%s\n' "$line" | sanitize_excerpt 200)" > "$diag"
    elif [ -n "$dirty" ]; then
      printf 'run-worker: dirty working tree with zero new commits (opencode exited %s)\n%s uncommitted path(s)\n' "$rc" "$(printf '%s\n' "$dirty" | wc -l)" > "$diag"
    elif [ ! -f "$report" ] || [ "$(wc -c < "$report")" -lt 64 ]; then
      printf 'run-worker: missing or empty report.md with zero new commits (opencode exited %s)\n' "$rc" > "$diag"
    else
      { printf 'run-worker: worker stopped with zero new commits (opencode exited %s); report excerpt:\n' "$rc"
        report_excerpt "$report"; } > "$diag" || true
    fi
    echo "run-worker: opencode exited ($rc) with zero new commits (stage=$fail_stage); failing fast" >&2
    cat "$diag" >&2
    exit 1
  fi
fi
