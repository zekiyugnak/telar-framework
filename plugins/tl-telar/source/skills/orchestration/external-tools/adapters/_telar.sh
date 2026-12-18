#!/bin/bash
# _telar.sh — what Telar's own adapters share. First-party, unlike the vendored _common.sh.
# Source it after _common.sh. From then on no child process of the adapter inherits a key or token.

TELAR_ADAPTERS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The scripts directory of this plugin; how far up it is depends on the packaging layout.
telar_scripts() {
  local dir="$TELAR_ADAPTERS_DIR"
  while [[ "$dir" != "/" ]]; do
    if [[ -f "$dir/scripts/tl-telar-external-tools.sh" ]]; then printf '%s' "$dir/scripts"; return 0; fi
    dir="$(dirname "$dir")"
  done
  return 1
}
TELAR_SCRIPTS="$(telar_scripts)" || { printf 'Error: the Telar scripts directory was not found\n' >&2; exit 1; }

source "$TELAR_SCRIPTS/tl-telar-withhold-keys.sh"
withhold_keys

# require_route <tool> paid|declared <implement|review> [--base-url <url> --auth-env-var <name>]
# Prints the reason and fails unless the owner's settings allow this. The dispatcher checks the same; it is
# repeated here because an adapter can be started directly. Needs XT_WORKTREE.
require_route() {
  local tool="$1" route="$2" task="$3"; shift 3
  bash "$TELAR_SCRIPTS/tl-telar-external-tools.sh" check-paid-route --tool "$tool" --route "$route" --task "$task" --worktree "$XT_WORKTREE" "$@"
}

# prepare_review <tool> <prompt file> <arguments of the adapter...>
# Writes the whole prompt to the file and sets REVIEW_INFO: JSON with "base", the commit that the change was
# compared with, "warnings" and, for kimi, the "markers" that the answer must return.
# When the change must not be sent or cannot be shown, it prints the reason and fails; no model was started.
# The prompt goes to the model over a file or stdin: an argument is limited to 128 KB on Linux, and `ps` shows it.
prepare_review() {
  local tool="$1" prompt_file="$2" prev="" arg base="" paths=(); shift 2
  for arg in "$@"; do
    case "$prev" in
      --base)  base="$arg" ;;
      --paths) paths+=("$arg") ;;
    esac
    prev="$arg"
  done
  if REVIEW_INFO="$(node "$TELAR_SCRIPTS/tl-telar-external-review.js" prompt "$tool" "$XT_WORKTREE" "$base" "$XT_RUBRIC_FILE" "$XT_SPEC_FILE" \
      "$prompt_file" ${paths[@]+"${paths[@]}"})"; then return 0; fi
  if [[ -z "$REVIEW_INFO" ]]; then REVIEW_INFO="{\"error_type\":\"unavailable\",\"tool\":\"$tool\",\"detail\":\"the change could not be checked\",\"fallback\":\"claude\"}"; fi
  printf '%s\n' "$REVIEW_INFO"
  return 1
}

# Adds the base and the warnings of the review to an envelope; emit_json is vendored and does not know these fields.
with_review_base() {
  jq --argjson info "$REVIEW_INFO" '. + ($info | {base, warnings})' <<< "$1" 2>/dev/null || printf '%s\n' "$1"
}
