#!/usr/bin/env bash
# tools/harness-v2/report-worker-attempt.sh
# Posts the harness-v2 attempt outcome comment (pr-opened / failed) for each claimed issue
# using the minted oc-worker GitHub App credentials (GH_CONFIG_DIR from mint-app-token.sh).
# Resolves both multi-artifact subdirectories ($RUNNER_TEMP/artifacts/agent-v2-<N>/) and
# single-artifact flat extraction ($RUNNER_TEMP/artifacts/) produced by actions/download-artifact
# when `pattern: agent-v2-*` matches exactly one artifact. Both paths strictly require canonical
# `{"issue":<N>,"stage":"..."}` metadata matching issue N (failing closed to stage=infra otherwise).
# Only post-key-wipe structured diagnostics (judge.txt / diff-review.md) are ever included in public
# issue comments; raw agent stdout (report.md, produced while OPENCODE_API_KEY is in env) is never
# published to issue comments.
set -euo pipefail

meta_matches_issue() {
  local meta=$1 n=$2 issue_val
  [ -f "$meta" ] && [ ! -L "$meta" ] || return 1
  issue_val=$(jq -r 'if (.issue | type) == "number" and (.issue == (.issue | floor)) then (.issue | tostring) else "" end' "$meta" 2>/dev/null || true)
  [ "$issue_val" = "$n" ]
}

resolve_artifact_dir() {
  local n=$1 root=$2
  [ -d "$root" ] && [ ! -L "$root" ] || return 0
  # Flat single-artifact extraction places meta.json directly at $root; never descend into
  # subdirectories when a root meta.json exists (blocks worker-planted agent-v2-<M>/ subtrees).
  if [ -e "$root/meta.json" ] || [ -L "$root/meta.json" ]; then
    if meta_matches_issue "$root/meta.json" "$n"; then
      printf '%s\n' "$root"
    fi
    return 0
  fi
  local sub="$root/agent-v2-$n"
  if [ -d "$sub" ] && [ ! -L "$sub" ] && meta_matches_issue "$sub/meta.json" "$n"; then
    printf '%s\n' "$sub"
  fi
}

sanitize_diag_tail() {
  local file=$1 max_lines=${2:-20} max_bytes=${3:-1500}
  [ -f "$file" ] && [ ! -L "$file" ] && [ -s "$file" ] || return 0
  local esc bel body clipped keep
  esc=$(printf '\033')
  bel=$(printf '\007')
  body=$(
    tail -c 65536 "$file" \
      | { iconv -f UTF-8 -t UTF-8 -c 2>/dev/null || true; } \
      | tr -d '\r' \
      | sed -E \
          -e "s#${esc}\[[0-9;?]*[ -/]*[@-~]##g" \
          -e "s#${esc}\][^${bel}${esc}]*(${bel}|${esc}\\\\)##g" \
      | tr -d '\000-\010\013\014\016-\037\177' \
      | awk 'NF { last = NR } { buf[NR] = $0 } END { for (i = 1; i <= last; i++) print buf[i] }' \
      | tail -n "$max_lines" \
      | sed -E \
          -e "s/\`{3,}/'''/g" \
          -e 's/<!--/< !--/g' \
          -e 's/--!?>/-- >/g' \
          -e 's#</([[:space:]]*details)#< /\1#gi' \
          -e 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/[REDACTED_TOKEN]/g' \
          -e 's/Bearer[[:space:]]+[A-Za-z0-9._-]{16,}/Bearer [REDACTED_TOKEN]/gi' \
          -e 's/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/[REDACTED_TOKEN]/g'
  )
  [ -n "$(printf '%s' "$body" | tr -d '[:space:]')" ] || return 0
  if [ "$(printf '%s' "$body" | LC_ALL=C wc -c | tr -d ' ')" -gt "$max_bytes" ]; then
    keep=$((max_bytes - 40))
    [ "$keep" -gt 100 ] || keep=100
    clipped=$(printf '%s' "$body" | tail -c "$keep" | { iconv -f UTF-8 -t UTF-8 -c 2>/dev/null || true; })
    body=$(printf '... (earlier output truncated)\n%s' "$clipped")
  fi
  printf '%s' "$body"
}

main() {
  : "${CLAIMED:?CLAIMED is required}"
  : "${ROUTES_JSON:?ROUTES_JSON is required}"
  : "${GH_REPO:?GH_REPO is required}"
  : "${RUN_URL:?RUN_URL is required}"
  : "${WORKER_RES:?WORKER_RES is required}"
  : "${PR_RES:?PR_RES is required}"
  : "${REVIEW_RES:?REVIEW_RES is required}"
  : "${RUNNER_TEMP:?RUNNER_TEMP is required}"

  local artifacts_root="$RUNNER_TEMP/artifacts"
  local n tier art_dir stage diag f snippet
  jq -e 'type == "array"' >/dev/null <<<"$CLAIMED" || { echo "report-worker-attempt: invalid CLAIMED JSON" >&2; exit 2; }

  for n in $(jq -r '.[]' <<<"$CLAIMED"); do
    [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "report-worker-attempt: invalid issue number: $n" >&2; exit 2; }
    tier=$(jq -r --arg k "$n" '.[$k].tier // "primary"' <<<"$ROUTES_JSON")
    case "$tier" in
      primary|slow) ;;
      *) tier=primary ;;
    esac

    if [ "$WORKER_RES" = "success" ] && [ "$PR_RES" = "success" ] && [ "$REVIEW_RES" = "success" ]; then
      gh issue comment "$n" --repo "$GH_REPO" --body "<!-- harness-v2:attempt:pr-opened tier=$tier --> PR opened/updated on \`agent/issue-$n\` and passed Independent Diff-Review. Moved to In review; change Status to In progress or comment on this issue to send back. Run: $RUN_URL"
      continue
    fi

    art_dir=$(resolve_artifact_dir "$n" "$artifacts_root")
    stage="infra"
    if [ -n "$art_dir" ]; then
      stage=$(jq -r 'if (.stage | type) == "string" and (.stage | length) > 0 then .stage else "infra" end' "$art_dir/meta.json" 2>/dev/null || echo infra)
    fi
    if [ "$WORKER_RES" = "success" ] && [ "$PR_RES" != "success" ]; then
      stage="open-pr"
    elif [ "$WORKER_RES" = "success" ] && [ "$PR_RES" = "success" ] && [ "$REVIEW_RES" != "success" ]; then
      stage="diff-review"
    fi
    case "$stage" in
      infra|agent|judge|export|open-pr|diff-review) ;;
      *) stage=agent ;;
    esac

    diag=""
    if [ -n "$art_dir" ] && [ "$stage" != "infra" ] && [ "$stage" != "agent" ]; then
      for f in "$art_dir/judge.txt" "$art_dir/diff-review.md"; do
        snippet=$(sanitize_diag_tail "$f")
        if [ -n "$snippet" ]; then
          diag="${diag}"$'\n\n'"### $(basename "$f")"$'\n```text\n'"${snippet}"$'\n```'
        fi
      done
    fi

    gh issue comment "$n" --repo "$GH_REPO" --body "<!-- harness-v2:attempt:failed tier=$tier stage=$stage --> Pipeline blocked (worker=$WORKER_RES, open-pr=$PR_RES, diff-review=$REVIEW_RES, tier=$tier, stage=$stage). Moved to In review; change Status to In progress or comment on this issue to send back. Run: $RUN_URL${diag}"
  done
}

main "$@"
