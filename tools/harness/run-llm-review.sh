#!/usr/bin/env bash
# tools/harness/run-llm-review.sh
# Extracted, testable LLM Code Review runner replacing pr-review.yml inline scripts (HRN-15).
# Runs read-only OpenCode reviewer across all diff chunks, merges verdicts, writes verdict.json & review-body.md,
# and exits 0 on BOTH APPROVE and REQUEST_CHANGES verdicts (GHS-15: non-zero exit strictly means infra/parse error!).
set -euo pipefail

if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
    bash --noprofile --norc -eo pipefail "$0" "$@"
fi

: "${HEAD_SHA:?HEAD_SHA is required}"
: "${OPENCODE_MODEL:?OPENCODE_MODEL is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

script_dir=$(cd "$(dirname "$0")" && pwd)
trusted_main="${TRUSTED_MAIN:-$(cd "$script_dir/../.." && pwd)}"
chunks_dir="${CHUNKS_DIR:-$RUNNER_TEMP/chunks}"
verdicts_dir="${VERDICTS_DIR:-$RUNNER_TEMP/verdicts}"
review_out="${REVIEW_OUT:-$RUNNER_TEMP/review-out}"
pr_json="${PR_JSON:-$RUNNER_TEMP/pr.json}"
issue_json="${ISSUE_JSON:-$RUNNER_TEMP/issue.json}"
prior_reviews="${PRIOR_REVIEWS:-$RUNNER_TEMP/prior-reviews.json}"
diff_stat="${DIFF_STAT:-$RUNNER_TEMP/diff-stat.txt}"
commits_file="${COMMITS_FILE:-$RUNNER_TEMP/commits.txt}"
opencode_bin="${OPENCODE_BIN:-opencode}"

mkdir -p "$verdicts_dir" "$review_out"

cur_stderr=""
op_ok=1
cleanup() {
  if [ "$op_ok" != "1" ] && [ -n "$cur_stderr" ] && [ -s "$cur_stderr" ]; then
    tail -n 80 "$cur_stderr" >&2 || true
  fi
  rm -rf .opencode "$HOME/.local/share/opencode" "$HOME/.config/opencode"
  if [ -n "${GITHUB_ENV:-}" ]; then
    printf 'OPENCODE_API_KEY=\nOPENCODE_CONFIG_CONTENT=\n' >> "$GITHUB_ENV" || true
  fi
}
trap cleanup EXIT

if [ ! -f "$chunks_dir/manifest.json" ]; then
  echo "run-llm-review: missing $chunks_dir/manifest.json (prepare skipped); skipping review" >&2
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'parsed=false\nverdict=\n' >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi

env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
  node "$script_dir/llm-review.mjs" write-readonly-config reviewer "$OPENCODE_MODEL" .opencode/opencode.jsonc

count=$(jq -er '.count' "$chunks_dir/manifest.json")
verdict_files=()

decisions_args=()
if [ -f "$trusted_main/docs/DECISIONS.md" ]; then
  decisions_args=(--decisions "$trusted_main/docs/DECISIONS.md")
fi

for idx in $(seq 0 $((count - 1))); do
  num=$((idx + 1))
  pad=$(printf '%03d' "$idx")
  chunk_file="$chunks_dir/chunk-${pad}.patch"
  prompt_file="$RUNNER_TEMP/p-${pad}.md"
  raw_file="$review_out/r-${pad}.txt"
  verdict_file="$verdicts_dir/v-${pad}.json"
  stderr_log="$review_out/review-stderr-${pad}.log"
  cur_stderr="$stderr_log"

  env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
    node "$script_dir/llm-review.mjs" build-prompt \
      --chunk "${num}/${count}" \
      --prior-reviews "$prior_reviews" \
      "${decisions_args[@]}" \
      "$trusted_main/AGENTS.md" "$pr_json" "$diff_stat" "$commits_file" "$chunk_file" "$issue_json" > "$prompt_file"

  ok=0
  for attempt in 1 2; do
    op_rc=0
    if [ "$attempt" -eq 1 ]; then
      env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u GITHUB_ENV -u GITHUB_PATH \
        "$opencode_bin" run --agent reviewer < "$prompt_file" > "$raw_file" 2> "$stderr_log" || op_rc=$?
    else
      # Final attempt: let genuine OpenCode CLI failure (OOM/auth/crash) propagate naturally under set -e.
      op_ok=0
      env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u GITHUB_ENV -u GITHUB_PATH \
        "$opencode_bin" run --agent reviewer < "$prompt_file" > "$raw_file" 2> "$stderr_log"
      op_ok=1
    fi
    if [ "$op_rc" -eq 0 ] \
      && env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
        node "$script_dir/llm-review.mjs" parse --diff-file "$chunk_file" "$raw_file" "$HEAD_SHA" "$OPENCODE_MODEL" > "$verdict_file"; then
      ok=1
      break
    fi
    tail -n 80 "$stderr_log" >&2 || true
  done
  if [ "$ok" -ne 1 ]; then
    echo "run-llm-review: chunk ${num}/${count} failed parse after 2 attempts; skipping submit" >&2
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      printf 'parsed=false\nverdict=\n' >> "$GITHUB_OUTPUT"
    fi
    exit 0
  fi
  verdict_files+=("$verdict_file")
done

env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
  node "$script_dir/llm-review.mjs" merge-chunks "$HEAD_SHA" "$OPENCODE_MODEL" "$count" "${verdict_files[@]}" > "$review_out/verdict.json"

jq -r '.markdown' "$review_out/verdict.json" > "$review_out/review-body.md"
verdict=$(jq -er '.verdict' "$review_out/verdict.json")

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  cat "$review_out/review-body.md" >> "$GITHUB_STEP_SUMMARY"
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'parsed=true\nverdict=%s\n' "$verdict" >> "$GITHUB_OUTPUT"
fi

echo "run-llm-review: completed verdict=$verdict chunks=$count"
# GHS-15: exit 0 on BOTH APPROVE and REQUEST_CHANGES; non-zero exit strictly reserved for infra/parse failure.
exit 0
