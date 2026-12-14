#!/usr/bin/env bash
# tools/harness-v2/run-select-and-route.sh
# Selects eligible issues, applies L-113/L-117 non-halting 2-model routing, posts optional non-halting
# decompose-request and status:in-progress comments via minted oc-worker GitHub App credentials
# (GH_CONFIG_DIR from mint-app-token.sh), and writes claimed/routes to GITHUB_OUTPUT.
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
: "${RUN_URL:?RUN_URL is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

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
  local issue_num=$1 prefix=$2 dedupe_token=$3 body=$4 attempt=1 since_ts existing post_trigger delay base_delay action status tmp err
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
      post_trigger=$(jq -c '
        (to_entries | map(select(.value.user.type == "Bot" and .value.user.login == "oc-bridge-for-signature-studio[bot]" and ((.value.body // "") | contains("<!-- project-bridge:run")))) | last | .key // -1) as $idx |
        if $idx >= 0 then .[($idx + 1):] else . end
      ' <<<"$existing")
      if jq -e --arg pfx "$prefix" --arg tok "$dedupe_token" 'any(.[]; .user.type == "Bot" and .user.login == "oc-worker-for-signature-studio[bot]" and ((.body // "") | startswith($pfx) and contains($tok)))' >/dev/null <<<"$post_trigger"; then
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

sel=$(node tools/select-targets.mjs select)
targets=$(jq -c .targets <<<"$sel")
eligible="[]"
routes="{}"

for n in $(jq -r '.[]' <<<"$targets"); do
  [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "run-select-and-route: invalid target issue: $n" >&2; exit 2; }
  gh_api_retry api "repos/$GH_REPO/issues/$n" > "$RUNNER_TEMP/issue-$n.json"
  gh_api_retry api --paginate "repos/$GH_REPO/issues/$n/comments?per_page=100" > "$RUNNER_TEMP/comments-$n.raw.json"
  jq -s '[.[][]]' "$RUNNER_TEMP/comments-$n.raw.json" > "$RUNNER_TEMP/comments-$n.json"
  rm -f "$RUNNER_TEMP/comments-$n.raw.json"
  dec=$(node tools/harness-v2/model-router.mjs route "$RUNNER_TEMP/issue-$n.json" "$RUNNER_TEMP/comments-$n.json")
  eligible=$(jq -c --argjson n "$n" '. + [$n]' <<<"$eligible")
  routes=$(jq -c --arg k "$n" --argjson v "$dec" '.[$k] = $v' <<<"$routes")
done

claimed="[]"
if [ "$eligible" != "[]" ]; then
  out=$(node tools/select-targets.mjs claim "$eligible")
  claimed=$(jq -c .claimed <<<"$out")
fi

for n in $(jq -r '.[]' <<<"$claimed"); do
  tier=$(jq -r --arg k "$n" '.[$k].tier' <<<"$routes")
  attempt=$(( $(jq -r --arg k "$n" '.[$k].failedAttempts' <<<"$routes") + 1 ))
  req_decomp=$(jq -r --arg k "$n" '.[$k].requestDecompose // false' <<<"$routes")
  if [ "$req_decomp" = "true" ]; then
    post_comment_idempotent "$n" "<!-- harness-v2:decompose-request -->" "$RUN_URL" "<!-- harness-v2:decompose-request --> Continuing on OPENCODE_MODEL after single-shot OPENCODE_MODEL_SLOW; requesting PM prerequisite check. Run: $RUN_URL"
  fi
  post_comment_idempotent "$n" "<!-- harness-v2:status:in-progress -->" "$RUN_URL" "<!-- harness-v2:status:in-progress --> Worker started (attempt $attempt, tier $tier). Run: $RUN_URL"
done

printf 'claimed=%s\nroutes=%s\n' "$claimed" "$routes" >> "$GITHUB_OUTPUT"
