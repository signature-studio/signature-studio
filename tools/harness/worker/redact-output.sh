#!/usr/bin/env bash
# tools/harness/worker/redact-output.sh
# Loaded strictly from immutable $MAIN_SHA in if:always() step: wipes GITHUB_ENV/GITHUB_PATH,
# sanitizes $RUNNER_TEMP/out, computes final meta.json stage/exportOk, and runs immutable guard/scan.sh --redact.
set -euo pipefail

if [ -n "${GITHUB_ENV:-}" ]; then
  [ -L "$GITHUB_ENV" ] && rm -f "$GITHUB_ENV" || chmod u+w "$GITHUB_ENV" 2>/dev/null || true
  printf 'OPENCODE_API_KEY=\nOPENCODE_CONFIG_CONTENT=\n' > "$GITHUB_ENV" || true
fi
if [ -n "${GITHUB_PATH:-}" ]; then
  [ -L "$GITHUB_PATH" ] && rm -f "$GITHUB_PATH" || chmod u+w "$GITHUB_PATH" 2>/dev/null || true
  : > "$GITHUB_PATH" || true
fi

rm -rf "${RUNNER_TEMP:-/nonexistent}/trusted-main" "${RUNNER_TEMP:-/nonexistent}/trusted-node-bin" "$HOME/.opencode/bin"

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
[ -L "$RUNNER_TEMP/out" ] && rm -f "$RUNNER_TEMP/out" || true
mkdir -p "$RUNNER_TEMP/out"
chmod u+rwx "$RUNNER_TEMP/out" 2>/dev/null || true
find "$RUNNER_TEMP/out" -mindepth 1 -maxdepth 1 -type l -delete
find "$RUNNER_TEMP/out" -mindepth 1 -maxdepth 1 -type d -exec chmod -R u+rwX {} + -exec rm -rf {} +

case "${EXPORT_OUTCOME:-}" in
  success|failure|cancelled) st=export ;;
  *)
    case "${JUDGE_OUTCOME:-}" in
      success|failure|cancelled) st=judge ;;
      *)
        case "${AGENT_OUTCOME:-}" in
          success|failure|cancelled) st=agent ;;
          *) st=infra ;;
        esac ;;
    esac ;;
esac

# Preserve trusted pre-agent stage=spec written by prep.sh (only when agent/judge/export never ran).
if [ "$st" = "infra" ] && [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]] &&
  [ -f "$RUNNER_TEMP/out/meta.json" ] && [ ! -L "$RUNNER_TEMP/out/meta.json" ] &&
  [ -s "$RUNNER_TEMP/out/spec-error.txt" ] && [ ! -L "$RUNNER_TEMP/out/spec-error.txt" ] &&
  jq -e --argjson n "$ISSUE" '.issue == $n and .stage == "spec"' "$RUNNER_TEMP/out/meta.json" >/dev/null 2>&1; then
  st=spec
fi

agent_ok=false
if [ "${CLEAN_MERGE:-}" = "true" ]; then
  agent_ok=true
elif [ "${AGENT_OUTCOME:-}" = "success" ] && [ "${AGENT_OK:-}" = "true" ]; then
  agent_ok=true
fi

judge_ok=false
if [ "${JUDGE_OUTCOME:-}" = "success" ] && [ "${JUDGE_OK:-}" = "true" ]; then
  judge_ok=true
fi

export_ok=false
if [ "${EXPORT_OUTCOME:-}" = "success" ] && [ "${EXPORT_OK:-}" = "true" ] && [ "$agent_ok" = "true" ] && [ "$judge_ok" = "true" ]; then
  export_ok=true
fi

if [ "$st" != "judge" ] && [ "$st" != "export" ]; then
  rm -f "$RUNNER_TEMP/out/judge.txt" "$RUNNER_TEMP/out/diff-review.md" "$RUNNER_TEMP/out/accept-output.txt"
fi
if [ "$st" != "spec" ]; then
  rm -f "$RUNNER_TEMP/out/spec-error.txt"
fi

if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
  rm -f "$RUNNER_TEMP/out/meta.json"
  printf '{"issue":%s,"stage":"%s","agentOk":%s,"judgeOk":%s,"exportOk":%s}\n' \
    "$ISSUE" "$st" "$agent_ok" "$judge_ok" "$export_ok" > "$RUNNER_TEMP/out/meta.json"
fi

touch "$RUNNER_TEMP/out/report.md"
targets=("$RUNNER_TEMP/out/report.md")
[ -f "$RUNNER_TEMP/out/accept-output.txt" ] && targets+=("$RUNNER_TEMP/out/accept-output.txt") || true
[ -f "$RUNNER_TEMP/out/judge.txt" ] && targets+=("$RUNNER_TEMP/out/judge.txt") || true
[ -f "$RUNNER_TEMP/out/diff-review.md" ] && targets+=("$RUNNER_TEMP/out/diff-review.md") || true
[ -f "$RUNNER_TEMP/out/agent-diag.txt" ] && targets+=("$RUNNER_TEMP/out/agent-diag.txt") || true
[ -f "$RUNNER_TEMP/out/spec-error.txt" ] && targets+=("$RUNNER_TEMP/out/spec-error.txt") || true

ref="origin/main"
[[ "${MAIN_SHA:-}" =~ ^[0-9a-f]{40}$ ]] && ref="$MAIN_SHA"

if scan=$(HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 \
  GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null \
  show "${ref}:guard/scan.sh"); then
  bash -s -- --redact "${targets[@]}" <<<"$scan" || echo "::warning::scan.sh --redact reported findings"
else
  echo "::warning::unable to load guard/scan.sh; skipping redaction"
fi
