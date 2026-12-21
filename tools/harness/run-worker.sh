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

fail_agent() {
  echo "$1" >&2
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'ok=false\n' >> "$GITHUB_OUTPUT" || true
  fi
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || fail_agent "run-worker: invalid ISSUE: $ISSUE"
[[ "$MAIN_SHA" =~ ^[0-9a-fA-F]{40}$ ]] || fail_agent "run-worker: invalid MAIN_SHA: $MAIN_SHA"

attempt="${ATTEMPT:-1}"
tier="${ROUTED_TIER:-primary}"
budget="${BUDGET_NOTE:-standard}"
task_file="${TASK_FILE:-$RUNNER_TEMP/task.md}"
issue_json="${ISSUE_JSON:-$RUNNER_TEMP/issue.json}"
out_dir="${OUT_DIR:-$RUNNER_TEMP/out}"
opencode_bin="${OPENCODE_BIN:-opencode}"
allow_unchanged="${ALLOW_UNCHANGED_PR_DIFF:-false}"

[ -f "$task_file" ] || fail_agent "run-worker: missing task file $task_file"
if [ -L "$issue_json" ]; then
  fail_agent "run-worker: refusing symlinked issue metadata $issue_json"
fi
if [ -f "$issue_json" ]; then
  issue_state=$(jq -r '(.state // "") | ascii_downcase' "$issue_json" 2>/dev/null || true)
elif [ -n "${GH_REPO:-}" ] && [ -n "${GH_TOKEN:-}" ]; then
  issue_state=$(gh api "repos/$GH_REPO/issues/$ISSUE" --jq '(.state // "") | ascii_downcase' 2>/dev/null || true)
else
  fail_agent "run-worker: missing issue metadata $issue_json (cannot verify issue #$ISSUE is open)"
fi
if [ "$issue_state" != "open" ]; then
  fail_agent "run-worker: issue #$ISSUE is ${issue_state:-unknown} (not open); refusing to launch opencode"
fi
mkdir -p "$out_dir"

sgit() {
  HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent \
  GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null "$@"
}

upstream_re='(status|http|code)[^0-9a-z]{0,12}(401|429|5[0-9][0-9])\b|rate[ -]?limit|ProviderAuthError|ECONNRESET|ETIMEDOUT|EAI_AGAIN'

# Short sanitized single-line-per-entry text (ANSI/control chars, runner paths, and common tokens stripped, capped in bytes).
sanitize_excerpt() {
  sed -E \
    -e 's/\x1b\[[0-9;?]*[ -\/]*[@-~]//g' \
    -e 's/[[:cntrl:]]//g' \
    -e 's#(/home/runner|/tmp|/opt|/github)/[^[:space:]"'"'"'`)]*#<path>#g' \
    -e 's/(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})/<redacted>/g' |
    awk 'NF' | head -c "$1" | iconv -c -f UTF-8 -t UTF-8 || true
}

stderr_tail() {
  if [ ! -L "$RUNNER_TEMP/stderr.log" ] && [ -f "$RUNNER_TEMP/stderr.log" ] && [ -s "$RUNNER_TEMP/stderr.log" ]; then
    tail -n 20 "$RUNNER_TEMP/stderr.log" 2>/dev/null | sanitize_excerpt "${1:-400}"
  fi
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

rc=0
ran=0
op_pid=""
diag_ok=0
agent_ok=false
cleanup() {
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  if [ -n "$op_pid" ]; then
    kill -KILL -- "-$op_pid" 2>/dev/null || true
    [ "$rc" = "0" ] && rc="interrupted"
  fi
  rm -rf .opencode .handoff.md "$HOME/.opencode/bin"
  if [ "$ran" = "1" ]; then
    rm -f "$out_dir/meta.json" "$out_dir/judge.txt" "$out_dir/diff-review.md" "$out_dir/accept-output.txt" "$out_dir/open-pr.json" "$out_dir/diff-review.json"
    # agent-diag.txt is trusted only when written below after opencode exited (never a worker-planted file).
    if [ "$diag_ok" != "1" ]; then
      rm -f "$out_dir/agent-diag.txt"
      if [ "$agent_ok" != "true" ] && [ ! -L "$RUNNER_TEMP/stderr.log" ] && [ -f "$RUNNER_TEMP/stderr.log" ] && [ -s "$RUNNER_TEMP/stderr.log" ]; then
        upstream_line=$(tail -n 20 "$RUNNER_TEMP/stderr.log" 2>/dev/null | grep -aiE "$upstream_re" | tail -n 1 || true)
        if [ -n "$upstream_line" ]; then
          printf 'run-worker: upstream/runner error in opencode stderr (opencode exited %s)\n%s\n' "$rc" "$(printf '%s\n' "$upstream_line" | sanitize_excerpt 200)" > "$out_dir/agent-diag.txt" || true
        else
          fallback_tail=$(stderr_tail 400 || true)
          if [ -n "$fallback_tail" ]; then
            printf 'run-worker: opencode exited abnormally (%s); stderr tail:\n%s\n' "$rc" "$fallback_tail" > "$out_dir/agent-diag.txt" || true
          fi
        fi
      fi
    fi
    printf '{"issue":%s,"stage":"agent","tier":"%s","attempt":%s,"agentOk":%s}\n' "$ISSUE" "$tier" "$attempt" "$agent_ok" > "$out_dir/meta.json"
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
agents_md=$(sgit show "${MAIN_SHA}:AGENTS.md") || \
  fail_agent "run-worker: failed to read immutable AGENTS.md from $MAIN_SHA"

prompt_file="$RUNNER_TEMP/prompt.md"
{
  printf '%s\n' "$agents_md"
  printf '\n\n---\n\n## Task (Issue #%s, Attempt %s, Tier %s — %s)\n\n' "$ISSUE" "$attempt" "$tier" "$budget"
  printf '> Time budget: OIDC tokens expire at 60m; finish verification and commit within ~45m. Run long commands directly in the foreground. Reuse prebuilt lift/target/release/ss-build when lift/crates/ is untouched.\n\n'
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
printf '{"issue":%s,"stage":"agent","tier":"%s","attempt":%s,"agentOk":false}\n' "$ISSUE" "$tier" "$attempt" > "$out_dir/meta.json"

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
rm -f "$out_dir/agent-diag.txt"

stderr_summary=""
if [ "$rc" -ne 0 ]; then
  stderr_summary=$(stderr_tail 400)
  echo "run-worker: opencode exited non-zero (rc=$rc)" >&2
  if [ -n "$stderr_summary" ]; then
    printf 'run-worker: opencode stderr tail (sanitized):\n%s\n' "$stderr_summary" >&2
  else
    echo "run-worker: opencode stderr was empty" >&2
  fi
fi

head_now=$(sgit rev-parse HEAD) || fail_agent "run-worker: failed to read HEAD after opencode (exit=$rc)"
dirty=$(sgit status --porcelain) || fail_agent "run-worker: failed to read git status after opencode (exit=$rc)"
report="$out_dir/report.md"
diag="$out_dir/agent-diag.txt"
if [ "$head_now" = "$before_sha" ]; then
  if [ "$rc" -eq 0 ] && [ -z "$dirty" ] && [ "$allow_unchanged" = "true" ]; then
    echo "run-worker: opencode verified existing PR diff with clean tree (ci-rerun eligible); proceeding to judge"
  else
    # Zero new commits: stage stays agent and the signature stays fixed (report-worker-attempt.sh never hashes
    # agent-diag.txt), so the L-134 halts work as before. agent-diag.txt (category line + sanitized evidence) is
    # display-only context for the report comment and pm:decompose.
    rm -f "$diag"
    if [ ! -L "$RUNNER_TEMP/stderr.log" ] && [ -f "$RUNNER_TEMP/stderr.log" ] && \
       line=$(tail -n 20 "$RUNNER_TEMP/stderr.log" 2>/dev/null | grep -aiE "$upstream_re" | tail -n 1); then
      printf 'run-worker: upstream/runner error in opencode stderr with zero new commits (opencode exited %s)\n%s\n' "$rc" "$(printf '%s\n' "$line" | sanitize_excerpt 200)" > "$diag"
    elif [ "$rc" -ne 0 ]; then
      if [ -n "$stderr_summary" ]; then
        printf 'run-worker: opencode exited non-zero (%s) with zero new commits; stderr tail:\n%s\n' "$rc" "$stderr_summary" > "$diag"
      elif [ -n "$dirty" ]; then
        printf 'run-worker: opencode exited non-zero (%s) with dirty working tree and zero new commits\n%s uncommitted path(s)\n' "$rc" "$(printf '%s\n' "$dirty" | wc -l)" > "$diag"
      elif [ ! -L "$report" ] && [ -f "$report" ] && [ "$(wc -c < "$report")" -ge 64 ]; then
        { printf 'run-worker: opencode exited non-zero (%s) with zero new commits (empty stderr); report excerpt:\n' "$rc"
          report_excerpt "$report"; } > "$diag" || true
      else
        printf 'run-worker: opencode exited non-zero (%s) with zero new commits (empty stderr and empty report.md)\n' "$rc" > "$diag"
      fi
    elif [ -n "$dirty" ]; then
      printf 'run-worker: dirty working tree with zero new commits (opencode exited 0)\n%s uncommitted path(s)\n' "$(printf '%s\n' "$dirty" | wc -l)" > "$diag"
    elif [ -L "$report" ] || [ ! -f "$report" ] || [ "$(wc -c < "$report")" -lt 64 ]; then
      printf 'run-worker: missing or empty report.md with zero new commits (opencode exited 0)\n' > "$diag"
    else
      { printf 'run-worker: worker stopped with zero new commits (opencode exited 0); report excerpt:\n'
        report_excerpt "$report"; } > "$diag" || true
    fi
    diag_ok=1
    cat "$diag" >&2
    fail_agent "run-worker: opencode exited ($rc) with zero new commits; recording structured failure"
  fi
elif [ "$rc" -ne 0 ]; then
  if [ -z "$dirty" ]; then
    # Clean commit(s) exist (e.g. #2497 run 50584705637): preserve the work so mechanical judge verifies it.
    echo "run-worker: opencode exited ($rc) after creating clean commit(s); proceeding to judge" >&2
  else
    rm -f "$diag"
    if [ -n "$stderr_summary" ]; then
      printf 'run-worker: opencode exited non-zero (%s) with dirty working tree (%s uncommitted path(s)); stderr tail:\n%s\n' "$rc" "$(printf '%s\n' "$dirty" | wc -l)" "$stderr_summary" > "$diag"
    else
      printf 'run-worker: opencode exited non-zero (%s) with dirty working tree (%s uncommitted path(s), empty stderr)\n' "$rc" "$(printf '%s\n' "$dirty" | wc -l)" > "$diag"
    fi
    diag_ok=1
    cat "$diag" >&2
    fail_agent "run-worker: opencode exited ($rc) with dirty working tree; recording structured failure"
  fi
fi

agent_ok=true
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'ok=true\n' >> "$GITHUB_OUTPUT" || true
fi
