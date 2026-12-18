#!/bin/bash
# gemini.sh — Gemini adapter for external-tools. Two separate ways:
#
#   review     through Telar's shared model runner (Antigravity CLI `agy`, Google account, no API key);
#              the same bridge as Codex, see codex.sh
#   implement  the Gemini CLI with an API KEY, so it is PAID BY USE. Off until the owner opts in for this
#              one tool in ~/.telar/models.json ("paidRouteOptIn": true) and gives the project "write"
#              permission. Nothing ever falls back to it.
#
# The implement part is adapted from dsifry/metaswarm (MIT, (c) 2026 Dave Sifry). See THIRD_PARTY_NOTICES.md.
#
# Usage:
#   gemini.sh health    [--worktree <path>] [--model <name>]        readiness of the review
#   gemini.sh review    (options as in codex.sh)
#   gemini.sh implement --worktree <path> --prompt-file <path> [--context-dir <dir>] [--timeout <secs>] [--attempt <n>]

set -euo pipefail

# codex.sh also keeps the keys from every child process, git hooks included. Only run_gemini hands one on,
# and only to the Gemini CLI.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/codex.sh"

TOOL_NAME="gemini"
GEMINI_CMD="gemini"
IMPLEMENT_MODEL="pro"

# The token use that `gemini --output-format json` reports: stats.models.<name>.tokens with prompt, candidates,
# thoughts, tool and total. Older shapes go to the vendored reader. 0 means unknown; the dispatcher then
# records its cap.
gemini_tokens() {
  jq -e '[.stats.models[]?.tokens | objects] | select(length > 0)
    | {input_tokens: (map((.prompt // 0) + (.tool // 0)) | add)} as $in
    | $in + {output_tokens: ([(map((.candidates // 0) + (.thoughts // 0)) | add), ((map(.total // 0) | add) - $in.input_tokens)] | max)}' \
    "$1" 2>/dev/null || extract_cost_gemini "$1"
}

# Runs the Gemini CLI in the worktree with a minimal environment and one key. The key travels over file
# descriptor 3: as an argument of `env` or `timeout` every user of this machine could read it in the process list.
# The CLI also loads a .env file near the project, but only for variables that are not set yet (read in the source
# of 0.28.2). So the addresses that the key goes to are set here; an empty Vertex one means Google's own for the region.
run_gemini() {
  local stdout_file="$1" stderr_file="$2"; shift 2
  local clean=(env -i HOME="$HOME" PATH="$PATH" GOOGLE_GEMINI_BASE_URL="https://generativelanguage.googleapis.com/" GOOGLE_VERTEX_BASE_URL="")
  if [[ -z "${GEMINI_API_KEY:-}" ]]; then clean+=(GOOGLE_APPLICATION_CREDENTIALS="$GOOGLE_APPLICATION_CREDENTIALS"); fi
  ( cd "$XT_WORKTREE" && \
    safe_invoke "$XT_TIMEOUT" "$stdout_file" "$stderr_file" "${clean[@]}" \
      bash -c 'IFS= read -r key <&3 || true; exec 3<&-; if [[ -n "$key" ]]; then export GEMINI_API_KEY="$key"; fi; exec "$@"' _ \
      "$GEMINI_CMD" "$@" 3< <(printf '%s' "${GEMINI_API_KEY:-}") \
  )
}

# What changed in the worktree since the commit $1, committed or not; $2 is `files` (a JSON list) or `stats`.
# The vendored helpers compare with HEAD and find nothing after the commit below.
changed_since() {
  local lines
  lines="$(git -C "$XT_WORKTREE" -c core.quotePath=false diff --numstat --no-renames "$1" 2>/dev/null)" || lines=""
  if [[ "$2" == "files" ]]; then jq -Rsc 'split("\n") | map(select(. != "") | split("\t")[2:] | join("\t"))' <<< "$lines"
  else jq -Rsc 'split("\n") | map(split("\t")) | {additions: (map(.[0] // "0" | tonumber? // 0) | add), deletions: (map(.[1] // "0" | tonumber? // 0) | add)}' <<< "$lines"; fi
}

# =========================================================================
# implement — Write code on a worktree branch (paid by use, opt-in)
# =========================================================================
cmd_implement() {
  parse_args "$@"

  # Validate required arguments
  if [[ -z "$XT_WORKTREE" ]]; then
    printf 'Error: --worktree is required for implement\n' >&2
    return 1
  fi
  if [[ -z "$XT_PROMPT_FILE" ]]; then
    printf 'Error: --prompt-file is required for implement\n' >&2
    return 1
  fi
  if [[ ! -f "$XT_PROMPT_FILE" ]]; then
    printf 'Error: prompt file not found: %s\n' "$XT_PROMPT_FILE" >&2
    return 1
  fi
  if [[ ! -d "$XT_WORKTREE" ]]; then
    printf 'Error: worktree directory not found: %s\n' "$XT_WORKTREE" >&2
    return 1
  fi

  # Absolute, because the program runs in the worktree.
  XT_WORKTREE="$(CDPATH='' cd -- "$XT_WORKTREE" && pwd)"
  if [[ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" && "$GOOGLE_APPLICATION_CREDENTIALS" != /* ]]; then
    GOOGLE_APPLICATION_CREDENTIALS="$PWD/$GOOGLE_APPLICATION_CREDENTIALS"
  fi

  require_route "$TOOL_NAME" paid implement || return 1
  if [[ -z "${GEMINI_API_KEY:-}${GOOGLE_APPLICATION_CREDENTIALS:-}" ]]; then
    printf '{"error_type":"auth","tool":"gemini","detail":"GEMINI_API_KEY is not set; Gemini writes code only with an API key","fallback":"claude"}\n'
    return 1
  fi

  # Create secure temp directory for output capture
  local tmp_dir
  tmp_dir="$(create_secure_tmp)"
  local stdout_file="${tmp_dir}/stdout.json"
  local stderr_file="${tmp_dir}/stderr.log"

  # Read prompt file content
  local prompt_content
  prompt_content="$(cat "$XT_PROMPT_FILE")"

  # Record start time
  local start_time
  start_time="$(date +%s)"
  local start_sha
  start_sha="$(git -C "$XT_WORKTREE" rev-parse --verify --quiet HEAD)" || start_sha="HEAD"

  local exit_code=0
  # --yolo approves every tool call. The worktree is only the working directory and not a fence: with an
  # absolute path the model can still write anywhere that this user can.
  run_gemini "$stdout_file" "$stderr_file" \
    --yolo \
    --output-format json \
    --model "$IMPLEMENT_MODEL" \
    "$prompt_content" \
    || exit_code=$?

  # Calculate duration
  local end_time
  end_time="$(date +%s)"
  local duration=$(( end_time - start_time ))

  # Save raw output to log directory
  mkdir -p "$LOG_DIR"
  local log_timestamp
  log_timestamp="$(date +%Y%m%dT%H%M%S)"
  local raw_log_file="${LOG_DIR}/${TOOL_NAME}-implement-${log_timestamp}.json"
  if [[ -f "$stdout_file" ]]; then
    cp "$stdout_file" "$raw_log_file"
  fi

  # Handle errors
  if [[ "$exit_code" -ne 0 ]]; then
    local result
    result="$(emit_error \
      "$TOOL_NAME" \
      "implement" \
      "$IMPLEMENT_MODEL" \
      "$XT_ATTEMPT" \
      "$exit_code" \
      "$stderr_file" \
      "$duration" \
      "$raw_log_file")"

    log_session "$result"
    printf '%s\n' "$result"

    # Cleanup temp dir
    rm -rf "$tmp_dir"
    return 1
  fi

  # Success — commit changes in worktree
  local branch=""
  local git_sha=""

  branch="$(git -C "$XT_WORKTREE" rev-parse --abbrev-ref HEAD 2>/dev/null || printf '')"

  # Stage all changes and commit. Quiet, because stdout carries the JSON envelope.
  git -C "$XT_WORKTREE" add -A 2>/dev/null || true
  git -C "$XT_WORKTREE" commit -m "${TOOL_NAME}: implement (attempt ${XT_ATTEMPT})" --allow-empty >/dev/null 2>&1 || true

  git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || printf '')"

  # Verify scope — revert out-of-scope changes if context_dir is set
  local scope_clean=0
  verify_scope "$XT_WORKTREE" "$XT_CONTEXT_DIR" || scope_clean=$?
  if [[ "$scope_clean" -ne 0 ]]; then
    # Re-commit after reverting out-of-scope files
    git -C "$XT_WORKTREE" add -A 2>/dev/null || true
    git -C "$XT_WORKTREE" commit -m "${TOOL_NAME}: implement (attempt ${XT_ATTEMPT}) — scope-trimmed" --allow-empty >/dev/null 2>&1 || true
    git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || printf '')"
  fi

  # Extract cost/stats
  local cost
  cost="$(gemini_tokens "$stdout_file")"

  local diff_stats
  diff_stats="$(changed_since "$start_sha" stats)"

  local files_changed
  files_changed="$(changed_since "$start_sha" files)"

  # Emit structured JSON output
  local result
  result="$(emit_json \
    "$TOOL_NAME" \
    "implement" \
    "$IMPLEMENT_MODEL" \
    "$XT_ATTEMPT" \
    "$exit_code" \
    "$branch" \
    "$git_sha" \
    "$files_changed" \
    "$diff_stats" \
    "$duration" \
    "$cost" \
    "$raw_log_file")"

  log_session "$result"
  printf '%s\n' "$result"

  # Cleanup temp dir
  rm -rf "$tmp_dir"
}

# =========================================================================
# Command dispatch
# =========================================================================
command="${1:-}"
shift || true

case "$command" in
  health)
    bridge_health "$@"
    ;;
  implement)
    cmd_implement "$@"
    ;;
  review)
    bridge_review "$@"
    ;;
  *)
    cat <<USAGE
Usage: $(basename "$0") <command> [options]

Commands:
  health      Check whether this project can get a Gemini review
  review      Review a change through Telar's shared runner (no API key); options as in codex.sh
  implement   Write code with the Gemini CLI and GEMINI_API_KEY. Paid by use; needs the owner's opt-in

Options (implement):
  --worktree <path>       Path to the git worktree (required)
  --prompt-file <path>    Path to the prompt file (required)
  --context-dir <dir>     Restrict changes to this directory
  --timeout <seconds>     Command timeout (default: 300)
  --attempt <n>           Attempt number (default: 1)
USAGE
    exit 1
    ;;
esac
