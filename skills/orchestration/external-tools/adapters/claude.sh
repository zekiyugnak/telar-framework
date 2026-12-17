#!/bin/bash
# claude.sh — EXTERNAL Claude adapter. Drives the local `claude` CLI headlessly so a
# NON-Claude host (e.g. host=codex) can use Claude as a cross-model reviewer/implementer.
#
# First-party file (like compat.sh), NOT vendored — free to change. Reuses the
# _common.sh contract (parse_args/safe_invoke/emit_json/emit_error/log_session/…).
# Unlike compat.sh it does NOT swap the endpoint: it runs the ambient `claude` with the
# user's own Claude auth (native tier), just from OUTSIDE the Claude harness.
#
# SUBSCRIPTION ONLY: the CLI gets no ANTHROPIC_* variable and no other key, and it only runs when
# `claude auth status` shows a claude.ai subscription and the local command /usage shows that usage credits
# cannot pay. Otherwise the call stops with paid_route_blocked and says what to do. `health` only checks the
# sign-in. Stricter than the shared runner, which lets accounts with credits run up to 80% of a limit: this
# adapter cannot watch the limit during a call.
#
# A review runs in an empty directory, so that Claude does not find files such as .env next to the change.
#
# THE ANTI-NEST RULE: this adapter must NEVER be used when the active host IS claude —
# there Claude runs natively in-harness and re-invoking `claude` would nest a second CLI.
# The dispatcher enforces this (resolve-role marks claude models native on a claude host,
# so they never dispatch to an adapter). As a defensive backstop, health reports
# `unavailable` when TL_TELAR_HOST=claude.
#
# Commands (same envelope contract as codex.sh / compat.sh):
#   claude.sh health    --tool-name claude [--model opus]
#   claude.sh implement --tool-name claude --worktree <path> --prompt-file <path> [--model M] [--timeout S] [--attempt N] [--context-dir <dir>]
#   claude.sh review    --tool-name claude --worktree <path> --rubric-file <path> --spec-file <path> [--base <commit>] [--paths <path>]... [--model M] [--timeout S] [--attempt N]
#
# Claude is the fixed base of Telar, so it needs no permission of the project. The secret checks of a
# review apply to it as well.

set -euo pipefail

# Locate the helpers via BASH_SOURCE (works when executed OR sourced by a unit test).
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_telar.sh"

# The Claude CLI. Overridable for tests via CLAUDE_ADAPTER_CMD (COMPAT_CLI_CMD honored for parity).
CLAUDE_CMD="${CLAUDE_ADAPTER_CMD:-${COMPAT_CLI_CMD:-claude}}"
# Autonomous-edit permission flag for headless implement (see compat.sh VERIFY note).
PERM_FLAG="--permission-mode"
PERM_MODE="bypassPermissions"

# The whole environment of every `claude` call. USER is needed for the sign-in in the macOS keychain.
CLEAN_ENV=(env -i)
for name in HOME PATH USER LOGNAME SHELL TMPDIR LANG LC_ALL LC_CTYPE TERM CLAUDE_CONFIG_DIR; do
  if [[ -n "${!name:-}" ]]; then CLEAN_ENV+=("$name=${!name}"); fi
done
unset name

# ---------------------------------------------------------------------------
# parse_claude_args() — capture the claude-specific flags. Leaves the standard
# flags for parse_args (which ignores unknown flags).
# ---------------------------------------------------------------------------
parse_claude_args() {
  CLAUDE_TOOL_NAME="claude"
  local prev="" arg
  for arg in "$@"; do
    case "$prev" in
      --tool-name) CLAUDE_TOOL_NAME="$arg" ;;
    esac
    prev="$arg"
  done
}

# ---------------------------------------------------------------------------
# has_subscription <dir> — for health: true only when the CLI itself reports a claude.ai subscription, asked
# in the directory and the environment of the real call, because project settings count as well.
# ---------------------------------------------------------------------------
NO_SUBSCRIPTION="claude auth status does not show a claude.ai subscription, so this call could be billed by use; run 'claude auth login' with the Claude account"
has_subscription() {
  local answer
  answer="$(cd "$1" && "${CLEAN_ENV[@]}" "$CLAUDE_CMD" auth status 2>/dev/null)" || return 1
  printf '%s' "$answer" | jq -e '.loggedIn == true and .authMethod == "claude.ai" and .apiProvider == "firstParty"
    and ((.subscriptionType // "") | . != "" and . != "free")' >/dev/null 2>&1
}

# Asks the provider of the shared runner how a call would be paid. Prints "ok" or the refusal as JSON.
# Arguments: provider file, claude command, directory of the call, model, reporting name. No apostrophes in here.
PAID_CHECK='
const [file, program, cwd, model, tool] = process.argv.slice(1);
// Ending this process also ends the claude process that it started.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));
const SET_MODEL = "Set the model to opus or sonnet (adapters.claude.model in .tl-telar/external-tools.yaml, or --model), or turn usage credits off in the settings of the Claude account";

function problem({ quota, models }) {
  const { allowed, credits, creditModels } = quota;
  if (credits === true) return "usage credits are on for this Claude account and could pay for this call, because the plan limit cannot be watched while Claude works here. Turn usage credits off in the settings of the Claude account, then try again";
  if (credits !== false) return "claude /usage does not say whether usage credits are off, so they could pay for this call. Run /usage in Claude Code and check that it shows the limits of the plan and that usage credits are off; update Claude Code if it shows nothing, then try again";
  if (allowed !== true) return "claude /usage does not confirm that the plan covers this call, so it could be billed by use. Run /usage in Claude Code and check that it shows the limits of the plan, then try again";
  if (!creditModels.length) return undefined;
  // The account does not say that credits are off, and they can pay for some models from the start.
  // A name can be a family or a full model name. One that shows no family could be such a model.
  const name = model.toLowerCase();
  if (!name) return `No model is set, and usage credits could pay for the default model. ${SET_MODEL}`;
  if (creditModels.some((family) => name.includes(family)) || !models.some((entry) => name.includes(entry.name))) return `usage credits could pay for ${model} from the start. ${SET_MODEL}`;
  return undefined;
}

async function check() {
  const ClaudeCli = require(file);
  const claude = new ClaudeCli({ command: [program], cwd, deadline: Date.now() + 60000, timing: { requestMs: 30000, interruptMs: 1000, graceMs: 2000 } });
  try { return problem(await claude.preflight()); } finally { await claude.close(); }
}

check().catch((error) => `the check of the Claude account failed: ${error.message}`).then((detail) => {
  process.stdout.write(detail ? JSON.stringify({ error_type: "paid_route_blocked", tool, detail: `${detail}. Nothing was sent.` }) : "ok");
});
'

# require_subscription <dir> — stops a run that something else than the subscription could pay. <dir> is the
# directory of the real call. Call after the arguments were checked. The check gets no key either.
require_subscription() {
  local answer
  answer="$("${CLEAN_ENV[@]}" node -e "$PAID_CHECK" -- "$TELAR_SCRIPTS/providers/claude-cli.js" "$CLAUDE_CMD" "$1" "${XT_MODEL:-}" "$CLAUDE_TOOL_NAME" 2>/dev/null)" || answer=""
  if [[ "$answer" == "ok" ]]; then return 0; fi
  if [[ -z "$answer" ]]; then
    answer="{\"error_type\":\"paid_route_blocked\",\"tool\":\"$CLAUDE_TOOL_NAME\",\"detail\":\"it could not be checked how this call would be paid, so nothing was sent; check that node is installed and that the Telar plugin is complete\"}"
  fi
  printf '%s\n' "$answer"
  return 1
}

# ---------------------------------------------------------------------------
# extract_cost_claude() — parse `claude -p --output-format json` for token usage.
#   Returns {"input_tokens": N, "output_tokens": N}. Input folds in cache tokens.
# ---------------------------------------------------------------------------
extract_cost_claude() {
  local json_file="${1:-}"
  if [[ -z "$json_file" || ! -f "$json_file" ]] || ! command -v jq >/dev/null 2>&1; then
    printf '{"input_tokens": 0, "output_tokens": 0}'
    return 0
  fi
  jq -s '
    (map(select(.usage != null)) | last) as $r
    | if $r == null then {input_tokens: 0, output_tokens: 0}
      else {
        input_tokens: (($r.usage.input_tokens // 0)
                       + ($r.usage.cache_read_input_tokens // 0)
                       + ($r.usage.cache_creation_input_tokens // 0)),
        output_tokens: ($r.usage.output_tokens // 0)
      } end
  ' "$json_file" 2>/dev/null || printf '{"input_tokens": 0, "output_tokens": 0}'
}

# Effective reporting model label (what shows up in the envelope + ledger).
claude_model_label() {
  if [[ -n "${XT_MODEL:-}" ]]; then printf '%s' "$XT_MODEL"; else printf '%s' "claude-default"; fi
}

# ===========================================================================
# health
# ===========================================================================
cmd_health() {
  parse_claude_args "$@"
  local tool="$CLAUDE_TOOL_NAME"
  local model; model="$(claude_model_label)"
  local status="ready" version="unknown" auth_valid=false detail=""

  # Anti-nest backstop: never advertise ready when Claude IS the active host.
  if [[ "${TL_TELAR_HOST:-}" == "claude" ]]; then
    printf '{"tool":"%s","status":"unavailable","version":"n/a","auth_valid":false,"model":"%s","detail":"external claude adapter must not run on a claude host — native Claude is used instead (anti-nest rule)"}\n' \
      "$tool" "$model"
    return 0
  fi

  if ! command -v "$CLAUDE_CMD" >/dev/null 2>&1; then
    printf '{"tool":"%s","status":"unavailable","version":"not_installed","auth_valid":false,"model":"%s","detail":"claude CLI not found (set CLAUDE_ADAPTER_CMD or put claude on PATH)"}\n' \
      "$tool" "$model"
    return 0
  fi
  version="$("${CLEAN_ENV[@]}" "$CLAUDE_CMD" --version 2>/dev/null | tr -d '\n' | xargs || printf 'unknown')"
  parse_args "$@"
  if has_subscription "${XT_WORKTREE:-$PWD}"; then auth_valid=true; else status="unavailable"; detail="$NO_SUBSCRIPTION"; fi

  if command -v jq >/dev/null 2>&1; then
    jq -n --arg tool "$tool" --arg status "$status" --arg version "$version" \
      --argjson auth_valid "$auth_valid" --arg model "$model" --arg detail "$detail" \
      '{tool:$tool,status:$status,version:$version,auth_valid:$auth_valid,model:$model} + (if $detail=="" then {} else {detail:$detail} end)'
  else
    printf '{"tool":"%s","status":"%s","version":"%s","auth_valid":%s,"model":"%s"}\n' \
      "$tool" "$status" "$version" "$auth_valid" "$model"
  fi
}

# Shared: run claude headless. Arguments: working directory, timeout, stdout file, stderr file, prompt file
# (absolute); the rest are extra claude flags.
run_claude() {
  local workdir="$1" timeout_secs="$2" stdout_file="$3" stderr_file="$4" prompt_file="$5"; shift 5
  local exit_code=0
  # No endpoint swap — native Claude auth. The prompt is opened by the inner shell, because safe_invoke can
  # start the command in the background, where bash replaces stdin.
  ( cd "$workdir" && \
    safe_invoke "$timeout_secs" "$stdout_file" "$stderr_file" \
      "${CLEAN_ENV[@]}" bash -c 'prompt="$1"; shift; exec "$@" <"$prompt"' _ \
      "$prompt_file" "$CLAUDE_CMD" -p --output-format json "$@" \
  ) || exit_code=$?
  return "$exit_code"
}

# ===========================================================================
# implement
# ===========================================================================
cmd_implement() {
  parse_claude_args "$@"
  parse_args "$@"
  local tool="$CLAUDE_TOOL_NAME"
  local model; model="$(claude_model_label)"

  [[ -n "$XT_WORKTREE" ]]    || { printf 'Error: --worktree is required\n' >&2; return 1; }
  [[ -n "$XT_PROMPT_FILE" ]] || { printf 'Error: --prompt-file is required\n' >&2; return 1; }
  [[ -d "$XT_WORKTREE" ]]    || { printf 'Error: worktree does not exist: %s\n' "$XT_WORKTREE" >&2; return 1; }
  [[ -f "$XT_PROMPT_FILE" ]] || { printf 'Error: prompt file does not exist: %s\n' "$XT_PROMPT_FILE" >&2; return 1; }
  require_subscription "$XT_WORKTREE" || return 1

  local tmp_dir; tmp_dir="$(create_secure_tmp)"
  local stdout_file="${tmp_dir}/stdout.json" stderr_file="${tmp_dir}/stderr.log"
  cp"$XT_PROMPT_FILE" "$tmp_dir/prompt.md"

  local model_flags=()
  [[ -n "${XT_MODEL:-}" ]] && model_flags+=(--model "$XT_MODEL")

  local start_time; start_time="$(date +%s)"
  local exit_code=0
  run_claude "$XT_WORKTREE" "$XT_TIMEOUT" "$stdout_file" "$stderr_file" "$tmp_dir/prompt.md" \
    "$PERM_FLAG" "$PERM_MODE" "${model_flags[@]+"${model_flags[@]}"}" || exit_code=$?
  local duration=$(( $(date +%s) - start_time ))

  mkdir -p "$LOG_DIR"
  local raw_log_file="${LOG_DIR}/${tool}-implement-$(date +%Y%m%dT%H%M%S)-$$.json"
  [[ -f "$stdout_file" ]] && cp "$stdout_file" "$raw_log_file"

  if [[ "$exit_code" -ne 0 ]]; then
    local error_json; error_json="$(emit_error "$tool" "implement" "$model" "$XT_ATTEMPT" "$exit_code" "$stderr_file" "$duration" "$raw_log_file")"
    log_session "$error_json"; printf '%s\n' "$error_json"; rm -rf "$tmp_dir"; return 1
  fi

  local branch="" git_sha=""
  if [[ -d "$XT_WORKTREE" ]]; then
    git -C "$XT_WORKTREE" add -A 2>/dev/null || true
    if ! git -C "$XT_WORKTREE" diff --cached --quiet 2>/dev/null; then
      git -C "$XT_WORKTREE" commit -m "feat: ${tool} implement (attempt ${XT_ATTEMPT})" \
        --author="${tool} (external) <external-tools@telar>" >/dev/null 2>&1 || true
    fi
    if [[ -n "$XT_CONTEXT_DIR" ]]; then
      if ! verify_scope "$XT_WORKTREE" "$XT_CONTEXT_DIR"; then
        git -C "$XT_WORKTREE" add -A 2>/dev/null || true
        if ! git -C "$XT_WORKTREE" diff --cached --quiet 2>/dev/null; then
          git -C "$XT_WORKTREE" commit -m "fix: revert out-of-scope changes" \
            --author="${tool} (external) <external-tools@telar>" >/dev/null 2>&1 || true
        fi
      fi
    fi
    branch="$(git -C "$XT_WORKTREE" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  fi

  local cost_json; cost_json="$(extract_cost_claude "$stdout_file")"
  local files_changed_json; files_changed_json="$(get_changed_files "$XT_WORKTREE")"
  local diff_stats_json; diff_stats_json="$(get_diff_stats "$XT_WORKTREE")"

  local result_json; result_json="$(emit_json "$tool" "implement" "$model" "$XT_ATTEMPT" "$exit_code" \
    "$branch" "$git_sha" "$files_changed_json" "$diff_stats_json" "$duration" "$cost_json" "$raw_log_file")"
  log_session "$result_json"; printf '%s\n' "$result_json"; rm -rf "$tmp_dir"
}

# ===========================================================================
# review
# ===========================================================================
cmd_review() {
  parse_claude_args "$@"
  parse_args "$@"
  local tool="$CLAUDE_TOOL_NAME"
  local model; model="$(claude_model_label)"

  [[ -n "$XT_WORKTREE" ]]    || { printf 'Error: --worktree is required\n' >&2; return 1; }
  [[ -n "$XT_RUBRIC_FILE" ]] || { printf 'Error: --rubric-file is required\n' >&2; return 1; }
  [[ -n "$XT_SPEC_FILE" ]]   || { printf 'Error: --spec-file is required\n' >&2; return 1; }
  [[ -d "$XT_WORKTREE" ]]    || { printf 'Error: worktree does not exist: %s\n' "$XT_WORKTREE" >&2; return 1; }
  [[ -f "$XT_RUBRIC_FILE" ]] || { printf 'Error: rubric file does not exist: %s\n' "$XT_RUBRIC_FILE" >&2; return 1; }
  [[ -f "$XT_SPEC_FILE" ]]   || { printf 'Error: spec file does not exist: %s\n' "$XT_SPEC_FILE" >&2; return 1; }

  local tmp_dir; tmp_dir="$(create_secure_tmp)"
  local stdout_file="${tmp_dir}/stdout.json" stderr_file="${tmp_dir}/stderr.log"

  local scratch="${tmp_dir}/scratch"; mkdir -p "$scratch"
  require_subscription "$scratch" || { rm -rf "$tmp_dir"; return 1; }
  prepare_review "$tool" "$tmp_dir/prompt.md" "$@" || { rm -rf "$tmp_dir"; return 1; }

  local model_flags=()
  [[ -n "${XT_MODEL:-}" ]] && model_flags+=(--model "$XT_MODEL")

  local start_time; start_time="$(date +%s)"
  local exit_code=0
  # Review is read-only: plan permission mode, no autonomous edits.
  run_claude "$scratch" "$XT_TIMEOUT" "$stdout_file" "$stderr_file" "$tmp_dir/prompt.md" \
    "$PERM_FLAG" "plan" "${model_flags[@]+"${model_flags[@]}"}" || exit_code=$?
  local duration=$(( $(date +%s) - start_time ))

  mkdir -p "$LOG_DIR"
  local raw_log_file="${LOG_DIR}/${tool}-review-$(date +%Y%m%dT%H%M%S)-$$.json"
  [[ -f "$stdout_file" ]] && cp "$stdout_file" "$raw_log_file"

  if [[ "$exit_code" -ne 0 ]]; then
    local error_json; error_json="$(with_review_base "$(emit_error "$tool" "review" "$model" "$XT_ATTEMPT" "$exit_code" "$stderr_file" "$duration" "$raw_log_file")")"
    log_session "$error_json"; printf '%s\n' "$error_json"; rm -rf "$tmp_dir"; return 1
  fi

  # parse-verdict scans .raw_log; claude wraps the model's text in .result, so surface .result.
  local review_text_file="${tmp_dir}/review.txt"
  if command -v jq >/dev/null 2>&1 && [[ -f "$stdout_file" ]]; then
    jq -rs '(map(select(.result != null)) | last | .result) // (.[-1].result // "")' "$stdout_file" 2>/dev/null > "$review_text_file" || cp "$stdout_file" "$review_text_file"
  else
    [[ -f "$stdout_file" ]] && cp "$stdout_file" "$review_text_file"
  fi

  local cost_json; cost_json="$(extract_cost_claude "$stdout_file")"
  local branch="" git_sha=""
  if [[ -d "$XT_WORKTREE" ]]; then
    branch="$(git -C "$XT_WORKTREE" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    git_sha="$(git -C "$XT_WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  fi

  local result_json; result_json="$(emit_json "$tool" "review" "$model" "$XT_ATTEMPT" "$exit_code" \
    "$branch" "$git_sha" "[]" '{"additions": 0, "deletions": 0}' "$duration" "$cost_json" "$review_text_file")"
  result_json="$(with_review_base "$result_json")"
  log_session "$result_json"; printf '%s\n' "$result_json"; rm -rf "$tmp_dir"
}

# ===========================================================================
# Command dispatch (skipped when the file is sourced, e.g. by unit tests)
# ===========================================================================
if [[ "${BASH_SOURCE[0]}" != "${0}" ]]; then
  return 0 2>/dev/null || true
fi

command="${1:-}"
shift || true
case "$command" in
  health)    cmd_health "$@" ;;
  implement) cmd_implement "$@" ;;
  review)    cmd_review "$@" ;;
  *)
    cat >&2 <<USAGE
Usage: $(basename "$0") <health|implement|review> [options]

External Claude adapter (drives the native claude CLI from a non-Claude host).
  --tool-name <name>      Reporting name (default "claude")
  --worktree <path>       Git worktree (implement/review)
  --prompt-file <path>    Prompt (implement); --rubric-file/--spec-file (review)
  --base <commit>         Where the change started (review); needed when the work is already committed
  --paths <path>          Review only this file or directory; repeatable
  --model <id>            Claude tier (opus|sonnet|fable)
  --timeout <seconds>     Timeout (default 300); --attempt N; --context-dir <dir>
NOTE: never used when the active host is claude (native Claude is used instead).
USAGE
    exit 1
    ;;
esac
