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

read_stage_ok() {
  local n=$1 root=$2 prefix=$3 file=$4
  [ -d "$root" ] && [ ! -L "$root" ] || return 0
  # Never read subdirectories when root flat meta.json exists (blocks worker-planted subtrees).
  if [ -e "$root/meta.json" ] || [ -L "$root/meta.json" ]; then
    return 0
  fi
  local p="$root/${prefix}-${n}/${file}"
  [ -f "$p" ] && [ ! -L "$p" ] || return 0
  jq -r --argjson n "$n" 'if (.issue == $n) and (.skipped != true) and ((.ok | type) == "boolean") then (.ok | tostring) else "" end' "$p" 2>/dev/null || true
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

gh_strip_http_headers() {
  awk '
    BEGIN { in_hdr = 0; started = 0; raw = 0 }
    {
      line = $0
      sub(/\r$/, "", line)
      if (NR == 1 && line !~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        raw = 1
      }
      if (raw) { print $0; next }
      if (!in_hdr && line ~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        in_hdr = 1
        next
      }
      if (in_hdr) {
        if (line == "") {
          in_hdr = 0
          if (started) printf "\n"
        }
        next
      }
      print $0
      started = 1
    }
  ' "$1"
}

gh_classify_failure() {
  local out_file=$1 err_file=$2 base=$3 max_delay=60
  local parsed status is_rl retry_after rl_reset target now_s reset_s delay
  parsed=$(awk -v out="$out_file" '
    BEGIN { in_hdr = 0; status = ""; err_status = ""; retry_after = ""; rl_rem = ""; rl_reset = ""; body_rl = 0; err_rl = 0 }
    FILENAME == out {
      line = $0
      sub(/\r$/, "", line)
      if (!in_hdr && line ~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        split(line, parts, /[ \t]+/)
        status = parts[2]
        retry_after = ""
        rl_rem = ""
        rl_reset = ""
        body_rl = 0
        in_hdr = 1
        next
      }
      if (in_hdr) {
        if (line == "") { in_hdr = 0; next }
        colon = index(line, ":")
        if (colon > 1) {
          k = tolower(substr(line, 1, colon - 1))
          v = substr(line, colon + 1)
          gsub(/^[ \t]+|[ \t]+$/, "", v)
          if (k == "retry-after") retry_after = v
          else if (k == "x-ratelimit-remaining") rl_rem = v
          else if (k == "x-ratelimit-reset") rl_reset = v
        }
        next
      }
      if (tolower(line) ~ /(^|[^a-z0-9_])rate([ \t\r\n]+|-)limit/) body_rl = 1
      next
    }
    {
      line = $0
      sub(/\r$/, "", line)
      if (tolower(line) ~ /(^|[^a-z0-9_])rate([ \t\r\n]+|-)limit/) err_rl = 1
      tmp = line
      while (match(tmp, /\(HTTP[ \t]+[0-9][0-9][0-9]\)/)) {
        seg = substr(tmp, RSTART, RLENGTH)
        sub(/^\(HTTP[ \t]+/, "", seg)
        sub(/\)$/, "", seg)
        err_status = seg
        tmp = substr(tmp, RSTART + RLENGTH)
      }
    }
    END {
      if (err_status != "" && (status == "" || status ~ /^2/)) {
        status = err_status
        retry_after = ""
        rl_rem = ""
        rl_reset = ""
        body_rl = 0
      }
      rl = 0
      if (status == "429") rl = 1
      else if (status == "403" && (retry_after != "" || rl_rem == "0" || body_rl == 1 || err_rl == 1)) rl = 1
      gsub(/[\r\n]/, " ", retry_after)
      gsub(/[\r\n]/, "", rl_reset)
      printf "%s\n%d\n%s\n%s\n", status, rl, retry_after, rl_reset
    }
  ' "$out_file" "$err_file")
  {
    IFS= read -r status || true
    IFS= read -r is_rl || true
    IFS= read -r retry_after || true
    IFS= read -r rl_reset || true
  } <<<"$parsed"

  if [ "$status" = "403" ] && [ "$is_rl" != "1" ]; then
    printf 'fail-fast 0 403\n'
    return 0
  fi

  if [ "$is_rl" = "1" ]; then
    target=""
    if [ -n "$retry_after" ]; then
      if [[ "$retry_after" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        target=$(awk -v v="$retry_after" -v max="$max_delay" 'BEGIN { if (v + 0 >= max) { print max } else { n = int(v + 0); if (v + 0 > n) n++; print n } }')
      elif [[ ! "$retry_after" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] && [[ "$retry_after" =~ ^[A-Za-z]{3},[[:space:]]+[0-9]{1,2}[[:space:]]+[A-Za-z]{3}[[:space:]]+[0-9]{4}[[:space:]]+[0-9]{2}:[0-9]{2}:[0-9]{2}[[:space:]]+GMT$ ]]; then
        if reset_s=$(date -u -d "$retry_after" +%s 2>/dev/null) && [[ "$reset_s" =~ ^[0-9]+$ ]]; then
          now_s=$(date -u +%s)
          target=$((reset_s - now_s))
          [ "$target" -ge 0 ] || target=0
        fi
      fi
    fi
    if [ -z "$target" ] && [[ "$rl_reset" =~ ^[0-9]+$ ]]; then
      if [ "${#rl_reset}" -gt 12 ]; then
        target=$max_delay
      else
        now_s=$(date -u +%s)
        target=$((rl_reset - now_s))
        [ "$target" -ge 0 ] || target=0
      fi
    fi
    delay=${target:-$base}
    if [ "$delay" -lt "$base" ]; then
      delay=$base
    elif [ "$delay" -gt "$max_delay" ]; then
      delay=$max_delay
    fi
    printf 'rate-limit %s %s\n' "$delay" "${status:-unknown}"
    return 0
  fi

  printf 'retry %s %s\n' "$base" "${status:-unknown}"
}

gh_api_retry() {
  local attempt=1 tmp err delay base_delay action status
  local delays=(2 4 8 15 30 45 60)
  local max_attempts=$((${#delays[@]} + 1))
  local gh_args=("$@")
  if [ "${1:-}" = "api" ]; then
    local has_include=0 arg
    for arg in "${@:2}"; do
      case "$arg" in
        -i|--include|--include=true|-q|--jq|--jq=*|-t|--template|--template=*|--slurp|--slurp=true) has_include=1; break ;;
      esac
    done
    if [ "$has_include" -eq 0 ]; then
      gh_args=(api -i "${@:2}")
    fi
  fi
  tmp=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-retry.XXXXXX")
  err=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-retry-err.XXXXXX")
  while true; do
    : > "$tmp"
    : > "$err"
    if gh "${gh_args[@]}" > "$tmp" 2> "$err"; then
      gh_strip_http_headers "$tmp"
      rm -f "$tmp" "$err"
      return 0
    fi
    base_delay=60
    if [ "$attempt" -lt "$max_attempts" ]; then
      base_delay=${delays[$((attempt - 1))]}
    fi
    read -r action delay status <<<"$(gh_classify_failure "$tmp" "$err" "$base_delay")"
    if [ "$action" = "fail-fast" ] || [ "$attempt" -ge "$max_attempts" ]; then
      [ ! -s "$err" ] || cat "$err" >&2
      rm -f "$tmp" "$err"
      return 1
    fi
    if [ "$action" = "rate-limit" ]; then
      echo "gh_api_retry: rate-limited HTTP $status (attempt $attempt/$max_attempts); retrying in ${delay}s" >&2
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

post_comment_idempotent() {
  local issue_num=$1 body=$2 attempt=1 since_ts existing delay base_delay action status tmp err
  local delays=(2 4 8 15 30 45 60)
  local max_attempts=$((${#delays[@]} + 1))
  since_ts=$(date -u -d '60 seconds ago' +%Y-%m-%dT%H:%M:%SZ)
  tmp=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-post.XXXXXX")
  err=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-post-err.XXXXXX")
  while true; do
    base_delay=60
    if [ "$attempt" -lt "$max_attempts" ]; then
      base_delay=${delays[$((attempt - 1))]}
    fi
    if [ "$attempt" -gt 1 ]; then
      : > "$tmp"
      : > "$err"
      if ! gh api --paginate -i "repos/$GH_REPO/issues/$issue_num/comments?since=${since_ts}&per_page=100" > "$tmp" 2> "$err"; then
        read -r action delay status <<<"$(gh_classify_failure "$tmp" "$err" "$base_delay")"
        if [ "$action" = "fail-fast" ] || [ "$attempt" -ge "$max_attempts" ]; then
          [ ! -s "$err" ] || cat "$err" >&2
          rm -f "$tmp" "$err"
          return 1
        fi
        if [ "$action" = "rate-limit" ]; then
          echo "post_comment_idempotent: rate-limited HTTP $status on comments lookup (attempt $attempt/$max_attempts); retrying in ${delay}s" >&2
        fi
        sleep "$delay"
        attempt=$((attempt + 1))
        continue
      fi
      if ! existing=$(gh_strip_http_headers "$tmp" | jq -s '[.[][]]'); then
        if [ "$attempt" -ge "$max_attempts" ]; then
          rm -f "$tmp" "$err"
          return 1
        fi
        sleep "$base_delay"
        attempt=$((attempt + 1))
        continue
      fi
      if jq -e --arg url "$RUN_URL" 'any(.[]; .user.type == "Bot" and .user.login == "oc-worker-for-signature-studio[bot]" and ((.body // "") | startswith("<!-- harness-v2:attempt:") and contains($url)))' >/dev/null <<<"$existing"; then
        rm -f "$tmp" "$err"
        return 0
      fi
    fi
    : > "$tmp"
    : > "$err"
    if gh api -X POST "repos/$GH_REPO/issues/$issue_num/comments" -f body="$body" -i > "$tmp" 2> "$err"; then
      rm -f "$tmp" "$err"
      return 0
    fi
    read -r action delay status <<<"$(gh_classify_failure "$tmp" "$err" "$base_delay")"
    if [ "$action" = "fail-fast" ] || [ "$attempt" -ge "$max_attempts" ]; then
      [ ! -s "$err" ] || cat "$err" >&2
      rm -f "$tmp" "$err"
      return 1
    fi
    if [ "$action" = "rate-limit" ]; then
      echo "post_comment_idempotent: rate-limited HTTP $status on comment post (attempt $attempt/$max_attempts); retrying in ${delay}s" >&2
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

report_select_failure() {
  local select_res=$1 issue_num=$2 raw_file comments_json post_trigger tier
  [[ "$issue_num" =~ ^[1-9][0-9]*$ ]] || { echo "report-worker-attempt: invalid EVENT_ISSUE: $issue_num" >&2; exit 2; }
  raw_file=$(mktemp "${RUNNER_TEMP:-/tmp}/select-comments.XXXXXX")
  if gh_api_retry api --paginate "repos/$GH_REPO/issues/$issue_num/comments?per_page=100" > "$raw_file"; then
    comments_json=$(jq -s '[.[][]]' "$raw_file" 2>/dev/null || echo '[]')
  else
    comments_json='[]'
  fi
  rm -f "$raw_file"
  post_trigger=$(jq -c '
    (to_entries | map(select(.value.user.type == "Bot" and .value.user.login == "oc-bridge-for-signature-studio[bot]" and ((.value.body // "") | contains("<!-- project-bridge:run")))) | last | .key // -1) as $idx |
    if $idx >= 0 then .[($idx + 1):] else . end
  ' <<<"$comments_json")
  if jq -e 'any(.[]; .user.type == "Bot" and .user.login == "oc-worker-for-signature-studio[bot]" and ((.body // "") | startswith("<!-- harness-v2:attempt:")))' >/dev/null <<<"$post_trigger"; then
    echo "report-worker-attempt: issue #$issue_num already has attempt marker after latest trigger; skipping fallback post" >&2
    return 0
  fi
  tier=$(jq -r '[.[] | select(.user.type == "Bot" and .user.login == "oc-worker-for-signature-studio[bot]" and ((.body // "") | startswith("<!-- harness-v2:status:in-progress -->"))) | (.body // "") | capture("tier[= ](?<t>primary|slow)").t] | last // "primary"' <<<"$post_trigger")
  case "$tier" in
    primary|slow) ;;
    *) tier=primary ;;
  esac
  local stage="infra"
  post_comment_idempotent "$issue_num" "<!-- harness-v2:attempt:failed tier=$tier stage=$stage --> Pipeline blocked (select-and-route=$select_res, worker=${WORKER_RES:-skipped}, open-pr=${PR_RES:-skipped}, diff-review=${REVIEW_RES:-skipped}, tier=$tier, stage=$stage). Moved to In review; change Status to In progress or comment on this issue to send back. Run: $RUN_URL"
}

main() {
  : "${GH_REPO:?GH_REPO is required}"
  : "${RUN_URL:?RUN_URL is required}"
  : "${RUNNER_TEMP:?RUNNER_TEMP is required}"

  local select_res="${SELECT_RES:-success}"
  if [ "$select_res" = "failure" ] || [ "$select_res" = "cancelled" ]; then
    report_select_failure "$select_res" "${EVENT_ISSUE:-}"
    return 0
  fi

  : "${CLAIMED:?CLAIMED is required}"
  : "${ROUTES_JSON:?ROUTES_JSON is required}"
  : "${WORKER_RES:?WORKER_RES is required}"
  : "${PR_RES:?PR_RES is required}"
  : "${REVIEW_RES:?REVIEW_RES is required}"

  local artifacts_root="$RUNNER_TEMP/artifacts"
  local script_dir
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  local n tier art_dir worker_stage export_ok stage diag snippet pr_ok rev_ok
  jq -e 'type == "array"' >/dev/null <<<"$CLAIMED" || { echo "report-worker-attempt: invalid CLAIMED JSON" >&2; exit 2; }

  for n in $(jq -r '.[]' <<<"$CLAIMED"); do
    [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "report-worker-attempt: invalid issue number: $n" >&2; exit 2; }
    tier=$(jq -r --arg k "$n" '.[$k].tier // "primary"' <<<"$ROUTES_JSON")
    case "$tier" in
      primary|slow) ;;
      *) tier=primary ;;
    esac

    art_dir=$(resolve_artifact_dir "$n" "$artifacts_root")
    worker_stage="infra"
    export_ok="true"
    if [ -n "$art_dir" ]; then
      worker_stage=$(jq -r 'if (.stage | type) == "string" and (.stage | length) > 0 then .stage else "infra" end' "$art_dir/meta.json" 2>/dev/null || echo infra)
      export_ok=$(jq -r 'if .exportOk == false then "false" else "true" end' "$art_dir/meta.json" 2>/dev/null || echo true)
    fi
    pr_ok=$(read_stage_ok "$n" "$artifacts_root" "agent-v2-pr" "open-pr.json")
    rev_ok=$(read_stage_ok "$n" "$artifacts_root" "agent-v2-review" "diff-review.json")
    # C-08: Per-issue pr-opened requires THIS issue's worker leg to have completed export (meta.stage == "export" and exportOk != false),
    # open-pr.json ok == true, and diff-review.json ok == true so a sibling matrix leg's worker failure (WORKER_RES=failure)
    # never blocks a passing issue while a failed worker leg for THIS issue can never be misreported as pr-opened.
    if { [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "true" ] && [ "$rev_ok" = "true" ]; } || { [ "$WORKER_RES" = "success" ] && [ "$PR_RES" = "success" ] && [ "$REVIEW_RES" = "success" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" != "false" ] && [ "$rev_ok" != "false" ]; }; then
      post_comment_idempotent "$n" "<!-- harness-v2:attempt:pr-opened tier=$tier --> PR opened/updated on \`agent/issue-$n\` and passed Independent Diff-Review. Moved to In review; change Status to In progress or comment on this issue to send back. Run: $RUN_URL"
      continue
    fi

    stage="$worker_stage"
    if [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "true" ]; then
      stage="diff-review"
    elif [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "false" ]; then
      stage="open-pr"
    elif [ "$WORKER_RES" = "success" ] && [ "$PR_RES" != "success" ]; then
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
      if [ -f "$art_dir/judge.txt" ] && [ ! -L "$art_dir/judge.txt" ] && [ -s "$art_dir/judge.txt" ]; then
        snippet=$(node "$script_dir/model-router.mjs" extract-judge-diag "$art_dir/judge.txt" || true)
        if [ -n "$snippet" ]; then
          diag="${diag}"$'\n\n'"### judge.txt"$'\n```text\n'"${snippet}"$'\n```'
        fi
      fi
      snippet=$(sanitize_diag_tail "$art_dir/diff-review.md")
      if [ -n "$snippet" ]; then
        diag="${diag}"$'\n\n'"### diff-review.md"$'\n```text\n'"${snippet}"$'\n```'
      fi
    fi

    post_comment_idempotent "$n" "<!-- harness-v2:attempt:failed tier=$tier stage=$stage --> Pipeline blocked (worker=$WORKER_RES, open-pr=$PR_RES, diff-review=$REVIEW_RES, tier=$tier, stage=$stage). Moved to In review; change Status to In progress or comment on this issue to send back. Run: $RUN_URL${diag}"
  done
}

main "$@"
