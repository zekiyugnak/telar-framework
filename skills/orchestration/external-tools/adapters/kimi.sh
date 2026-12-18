#!/bin/bash
# kimi.sh — NATIVE Kimi Code CLI adapter for external-tools.
#
# NOT vendored — original to Telar (like compat.sh). Uses the metaswarm-derived
# _common.sh contract but is a first-party file, free to change.
#
# Drives Moonshot's official `kimi` CLI (github.com/MoonshotAI/kimi-code): a headless
# agentic coding CLI that reads/writes/edits files and runs shell commands. Auth is the
# CLI's own (OAuth device-code via `kimi login`, stored in ~/.kimi-code) — it gets no API
# key. For a raw Anthropic-compatible endpoint instead, use the generic compat.sh adapter.
#
# Telar cannot check how the kimi login is paid. implement and review therefore need the owner's
# declaration in ~/.telar/models.json: {"providers":{"kimi":{"enabled":true,"route":"subscription"}}}
# and the permission of the project in .tl-telar/models.json.
#
# Cost note: Kimi-for-Coding is a FLAT SUBSCRIPTION (OAuth), not per-token metered,
# and `kimi --output-format stream-json` does not emit token usage. So cost is
# reported as 0 tokens, and the ledger records $0.
#
# Commands:
#   health     kimi installed + config/auth valid (`kimi doctor`)
#   implement  kimi -y (yolo/autonomous) writes code on a worktree branch
#   review     kimi reviews a diff against rubric/spec, in an empty directory without the project
#
# Usage:
#   kimi.sh health
#   kimi.sh implement --worktree <path> --prompt-file <path> [--model M] [--timeout S] [--attempt N] [--context-dir <dir>]
#   kimi.sh review    --worktree <path> --rubric-file <path> --spec-file <path> [--base <commit>] [--paths <path>]... [--model M] [--timeout S] [--attempt N]

set -euo pipefail

# Locate the helpers via BASH_SOURCE (works executed OR sourced by a unit test).
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_telar.sh"

TOOL_NAME="kimi"
KIMI_CLI_CMD="${KIMI_CLI_CMD:-kimi}"     # overridable for tests
DEFAULT_MODEL_ALIAS="kimi-code/k3"       # always full K3 by default

kimi_model() { if [[ -n "${XT_MODEL:-}" ]]; then printf '%s' "$XT_MODEL"; else printf '%s' "$DEFAULT_MODEL_ALIAS"; fi; }

# extract_kimi_text — the last assistant message of a stream-json log: the answer. The messages before
# it are comments such as "let me read the file".
# Lives here (not vendored _common.sh) by design.
extract_kimi_text() {
  local f="${1:-}"
  if [[ -z "$f" || ! -f "$f" ]] || ! command -v jq >/dev/null 2>&1; then printf ''; return 0; fi
  jq -rs '[ .[] | select(.role=="assistant") | .content | select(type=="string" and test("\\S")) ] | last // ""' "$f" 2>/dev/null || printf ''
}

# extract_cost_kimi — stream-json carries no token usage for the subscription CLI;
# return zeros (declared $0 pricing in config makes this a known, correct $0).
extract_cost_kimi() {
  local f="${1:-}"
  if [[ -n "$f" && -f "$f" ]] && command -v jq >/dev/null 2>&1; then
    local u
    u=$(jq -rs '[ .[] | (.usage // empty) ] | last // empty' "$f" 2>/dev/null || true)
    if [[ -n "$u" && "$u" != "null" ]]; then
      echo "$u" | jq -c '{input_tokens:(.input_tokens // .prompt_tokens // 0), output_tokens:(.output_tokens // .completion_tokens // 0)}' 2>/dev/null && return 0
    fi
  fi
  printf '{"input_tokens": 0, "output_tokens": 0}'
}

# ===========================================================================
# health
# ===========================================================================
cmd_health() {
  local model; model="$(kimi_model)"
  if ! command -v "$KIMI_CLI_CMD" >/dev/null 2>&1; then
    printf '{"tool":"%s","status":"unavailable","version":"not_installed","auth_valid":false,"model":"%s","detail":"kimi CLI not found — install github.com/MoonshotAI/kimi-code"}\n' "$TOOL_NAME" "$model"
    return 0
  fi
  local clean=(env -i HOME="$HOME" PATH="$PATH") # the same environment as in run_kimi
  local version; version="$("${clean[@]}" "$KIMI_CLI_CMD" --version 2>/dev/null | tr -d '\n' | xargs || printf 'unknown')"
  # `kimi doctor` validates config + auth. Treat exit 0 as authenticated/ready.
  local status="ready" auth_valid=true detail=""
  if ! "${clean[@]}" "$KIMI_CLI_CMD" doctor >/dev/null 2>&1; then
    status="unavailable"; auth_valid=false; detail="kimi doctor failed — run 'kimi login' and check ~/.kimi-code/config.toml"
  fi
  if command -v jq >/dev/null 2>&1; then
    jq -n --arg tool "$TOOL_NAME" --arg status "$status" --arg version "$version" \
      --argjson auth_valid "$auth_valid" --arg model "$model" --arg detail "$detail" \
      '{tool:$tool,status:$status,version:$version,auth_valid:$auth_valid,model:$model} + (if $detail=="" then {} else {detail:$detail} end)'
  else
    printf '{"tool":"%s","status":"%s","version":"%s","auth_valid":%s,"model":"%s"}\n' "$TOOL_NAME" "$status" "$version" "$auth_valid" "$model"
  fi
}

# Run kimi headless in <workdir>. $1=workdir $2=timeout $3=stdout $4=stderr $5=prompt; rest=extra flags.
# NOTE: `-p` cannot combine with -y/--auto/--plan (kimi errors). `-p` is already
# autonomous for implement; for review we isolate by choosing a workdir that holds
# only the review request, so kimi has no repo to edit, instead of --plan.
run_kimi() {
  local workdir="$1" timeout_secs="$2" stdout_file="$3" stderr_file="$4" prompt="$5"; shift 5
  local exit_code=0
  ( cd "$workdir" && \
    safe_invoke "$timeout_secs" "$stdout_file" "$stderr_file" \
      env -i HOME="$HOME" PATH="$PATH" \
      "$KIMI_CLI_CMD" -m "$(kimi_model)" -p "$prompt" --output-format stream-json "$@" \
  ) || exit_code=$?
  return "$exit_code"
}

# ===========================================================================
# implement
# ===========================================================================
cmd_implement() {
  parse_args "$@"
  local model; model="$(kimi_model)"
  [[ -n "$XT_WORKTREE" ]]    || { printf 'Error: --worktree is required\n' >&2; return 1; }
  [[ -n "$XT_PROMPT_FILE" ]] || { printf 'Error: --prompt-file is required\n' >&2; return 1; }
  [[ -d "$XT_WORKTREE" ]]    || { printf 'Error: worktree does not exist: %s\n' "$XT_WORKTREE" >&2; return 1; }
  [[ -f "$XT_PROMPT_FILE" ]] || { printf 'Error: prompt file does not exist: %s\n' "$XT_PROMPT_FILE" >&2; return 1; }
  require_route "$TOOL_NAME" declared implement || return 1

  local tmp_dir; tmp_dir="$(create_secure_tmp)"
  local stdout_file="${tmp_dir}/stdout.jsonl" stderr_file="${tmp_dir}/stderr.log"
  local prompt_content; prompt_content="$(cat "$XT_PROMPT_FILE")"

  local start_time; start_time="$(date +%s)"
  local exit_code=0
  # `-p` (prompt/headless) mode is already autonomous — it applies tool calls
  # without approval. It CANNOT be combined with -y/--auto (kimi errors), so pass
  # no extra permission flag for implement. Run IN the worktree so edits land there.
  run_kimi "$XT_WORKTREE" "$XT_TIMEOUT" "$stdout_file" "$stderr_file" "$prompt_content" || exit_code=$?
  local duration=$(( $(date +%s) - start_time ))

  mkdir -p "$LOG_DIR"
  local raw_log_file="${LOG_DIR}/${TOOL_NAME}-implement-$(date +%Y%m%dT%H%M%S)-$$.jsonl"
  [[ -f "$stdout_file" ]] && cp "$stdout_file" "$raw_log_file"

  if [[ "$exit_code" -ne 0 ]]; then
    local ej; ej="$(emit_error "$TOOL_NAME" "implement" "$model" "$XT_ATTEMPT" "$exit_code" "$stderr_file" "$duration" "$raw_log_file")"
    log_session "$ej"; printf '%s\n' "$ej"; rm -rf "$tmp_dir"; return 1
  fi

  local branch="" git_sha=""
  if [[ -d "$XT_WORKTREE" ]]; then
    git -C "$XT_WORKTREE" add -A 2>/dev/null || true
    if ! git -C "$XT_WORKTREE" diff --cached --quiet 2>/dev/null; then
      git -C "$XT_WORKTREE" commit -m "feat: kimi implement (attempt ${XT_ATTEMPT})" --author="Kimi Code CLI <kimi@moonshot.ai>" >/dev/null 2>&1 || true
    fi
    if [[ -n "$XT_CONTEXT_DIR" ]] && ! verify_scope "$XT_WORKTREE" "$XT_CONTEXT_DIR"; then
      git -C "$XT_WORKTREE" add -A 2>/dev/null || true
      git -C "$XT_WORKTREE" diff --cached --quiet 2>/dev/null || git -C "$XT_WORKTREE" commit -m "fix: revert out-of-scope changes" --author="Kimi Code CLI <kimi@moonshot.ai>" >/dev/null 2>&1 || true
    fi
    branch="$(git -C "$XT_WORKTREE" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  fi

  local cost_json; cost_json="$(extract_cost_kimi "$stdout_file")"
  local files_changed_json; files_changed_json="$(get_changed_files "$XT_WORKTREE")"
  local diff_stats_json; diff_stats_json="$(get_diff_stats "$XT_WORKTREE")"
  local rj; rj="$(emit_json "$TOOL_NAME" "implement" "$model" "$XT_ATTEMPT" "$exit_code" "$branch" "$git_sha" "$files_changed_json" "$diff_stats_json" "$duration" "$cost_json" "$raw_log_file")"
  log_session "$rj"; printf '%s\n' "$rj"; rm -rf "$tmp_dir"
}

# ===========================================================================
# review
# ===========================================================================
cmd_review() {
  parse_args "$@"
  local model; model="$(kimi_model)"
  [[ -n "$XT_WORKTREE" ]]    || { printf 'Error: --worktree is required\n' >&2; return 1; }
  [[ -n "$XT_RUBRIC_FILE" ]] || { printf 'Error: --rubric-file is required\n' >&2; return 1; }
  [[ -n "$XT_SPEC_FILE" ]]   || { printf 'Error: --spec-file is required\n' >&2; return 1; }
  [[ -d "$XT_WORKTREE" ]]    || { printf 'Error: worktree does not exist: %s\n' "$XT_WORKTREE" >&2; return 1; }
  [[ -f "$XT_RUBRIC_FILE" ]] || { printf 'Error: rubric file does not exist: %s\n' "$XT_RUBRIC_FILE" >&2; return 1; }
  [[ -f "$XT_SPEC_FILE" ]]   || { printf 'Error: spec file does not exist: %s\n' "$XT_SPEC_FILE" >&2; return 1; }
  require_route "$TOOL_NAME" declared review || return 1

  local tmp_dir; tmp_dir="$(create_secure_tmp)"
  local stdout_file="${tmp_dir}/stdout.jsonl" stderr_file="${tmp_dir}/stderr.log"

  # Isolate the review in a directory that holds nothing but the request, so kimi has no repo to
  # modify — `-p` can't take a read-only flag, so isolation is how we keep review non-mutating.
  # The request is a file there, because it is not known whether `kimi -p` also reads stdin.
  local review_workdir="${tmp_dir}/scratch"; mkdir -p "$review_workdir"
  prepare_review "$TOOL_NAME" "$review_workdir/review.md" "$@" || { rm -rf "$tmp_dir"; return 1; }
  local start_time; start_time="$(date +%s)"
  local exit_code=0
  run_kimi "$review_workdir" "$XT_TIMEOUT" "$stdout_file" "$stderr_file" \
    "The file review.md in the current directory holds a code review request with the complete change. Read it from the first to the last line, in several parts if it is long, and follow it. On the way collect the code of every line \"[telar read marker <code>]\"; they go into \"read_markers\" of your answer, and a missing one makes the review incomplete. Read no other file. Your final message must be only the JSON object that the file asks for." || exit_code=$?
  local duration=$(( $(date +%s) - start_time ))

  mkdir -p "$LOG_DIR"
  local raw_log_file="${LOG_DIR}/${TOOL_NAME}-review-$(date +%Y%m%dT%H%M%S)-$$.jsonl"
  [[ -f "$stdout_file" ]] && cp "$stdout_file" "$raw_log_file"

  if [[ "$exit_code" -ne 0 ]]; then
    local ej; ej="$(with_review_base "$(emit_error "$TOOL_NAME" "review" "$model" "$XT_ATTEMPT" "$exit_code" "$stderr_file" "$duration" "$raw_log_file")")"
    log_session "$ej"; printf '%s\n' "$ej"; rm -rf "$tmp_dir"; return 1
  fi

  # Surface the assistant text (holds the verdict JSON) as raw_log for parse-verdict.
  local review_text_file="${tmp_dir}/review.txt"
  extract_kimi_text "$stdout_file" > "$review_text_file"
  [[ -s "$review_text_file" ]] || cp "$stdout_file" "$review_text_file"

  # Kimi read the request itself, so nothing else shows that it did not stop halfway. This catches a reading
  # that was cut off; it does not prove that the rest was read with care.
  local missing error_type="" detail=""
  missing="$(jq -Rrs --argjson info "$REVIEW_INFO" '. as $text | [$info.markers[] | select(. as $code | $text | contains($code) | not)] | length' "$review_text_file" 2>/dev/null)" || missing="unknown"
  if [[ "$missing" != "0" ]]; then
    exit_code=1; error_type="review_incomplete"
    detail="Kimi did not read the whole request: read markers missing in its answer: $missing"
  fi

  local cost_json; cost_json="$(extract_cost_kimi "$stdout_file")"
  local branch="" git_sha=""
  if [[ -d "$XT_WORKTREE" ]]; then
    branch="$(git -C "$XT_WORKTREE" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  fi
  local rj; rj="$(emit_json "$TOOL_NAME" "review" "$model" "$XT_ATTEMPT" "$exit_code" "$branch" "$git_sha" "[]" '{"additions": 0, "deletions": 0}' "$duration" "$cost_json" "$review_text_file" "$error_type")"
  rj="$(with_review_base "$rj")"
  if [[ -n "$detail" ]]; then rj="$(jq --arg detail "$detail" '. + {detail:$detail}' <<< "$rj")"; fi
  log_session "$rj"; printf '%s\n' "$rj"; rm -rf "$tmp_dir"
  return "$exit_code"
}

# ===========================================================================
# Command dispatch (skipped when sourced by unit tests)
# ===========================================================================
if [[ "${BASH_SOURCE[0]}" != "${0}" ]]; then
  return 0 2>/dev/null || true
fi

command="${1:-}"
shift || true
case "$command" in
  health)    cmd_health ;;
  implement) cmd_implement "$@" ;;
  review)    cmd_review "$@" ;;
  *)
    cat >&2 <<USAGE
Usage: $(basename "$0") <health|implement|review> [options]
Native Kimi Code CLI adapter (drives \`kimi\`; auth via \`kimi login\`, no API key env).
  --worktree <path>  --prompt-file <path> (implement) | --rubric-file/--spec-file (review)
  --base <commit>    where the change started (review); needed when the work is already committed
  --paths <path>     review only this file or directory; repeatable
  --model <alias>    default kimi-code/k3   --timeout <s>   --attempt <N>   --context-dir <dir>
USAGE
    exit 1
    ;;
esac
