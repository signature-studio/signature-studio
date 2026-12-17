#!/usr/bin/env bash
# tools/harness/setup-trusted-ref.sh create DEST_DIR [--ref REF] [--github-output]
# tools/harness/setup-trusted-ref.sh cleanup DEST_DIR
# Shared hardened helper replacing duplicated detached origin/main worktree fetch+cleanup blocks across .github/actions/.
# Always fetches main via explicit +refs/heads/main:refs/remotes/origin/main refspec.
set -euo pipefail

sgit() {
  HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent \
  GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
    git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"
}

cleanup_worktree() {
  local dest=$1
  [ -n "$dest" ] || return 0
  sgit worktree remove --force "$dest" 2>/dev/null || rm -rf "$dest"
  sgit worktree prune 2>/dev/null || true
}

cmd=${1:-}
case "$cmd" in
  cleanup)
    dest=${2:?usage: setup-trusted-ref.sh cleanup DEST_DIR}
    cleanup_worktree "$dest"
    exit 0
    ;;
  create)
    shift
    dest=${1:?usage: setup-trusted-ref.sh create DEST_DIR [--ref REF] [--github-output]}
    shift
    ref=""
    write_gh_out=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --ref)
          ref=${2:?--ref requires a value}
          shift 2
          ;;
        --github-output)
          write_gh_out=1
          shift
          ;;
        *)
          echo "usage: setup-trusted-ref.sh create DEST_DIR [--ref REF] [--github-output]" >&2
          exit 2
          ;;
      esac
    done
    if [ -z "$ref" ]; then
      case "${GITHUB_EVENT_NAME:-}" in
        pull_request|merge_group) ref="origin/main" ;;
        *) ref="HEAD" ;;
      esac
    fi
    if [ "$ref" = "origin/main" ]; then
      if ! sgit rev-parse --verify "origin/main^{commit}" >/dev/null 2>&1; then
        git fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main
      fi
    fi
    resolved_sha=$(sgit rev-parse --verify "${ref}^{commit}") || {
      echo "setup-trusted-ref: unable to resolve ref '${ref}'" >&2
      exit 1
    }
    cleanup_worktree "$dest"
    mkdir -p "$(dirname "$dest")"
    sgit worktree add --detach "$dest" "$resolved_sha" >/dev/null
    if [ "$write_gh_out" -eq 1 ]; then
      : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required with --github-output}"
      printf 'trusted_dir=%s\ntrusted_sha=%s\n' "$dest" "$resolved_sha" >> "$GITHUB_OUTPUT"
    fi
    printf '%s\n' "$resolved_sha"
    ;;
  *)
    echo "usage: setup-trusted-ref.sh create DEST_DIR [--ref REF] [--github-output] | cleanup DEST_DIR" >&2
    exit 2
    ;;
esac
