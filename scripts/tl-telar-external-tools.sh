#!/usr/bin/env bash
# Mobile-application-plugin external AI delegation DISPATCHER (Layer B).
# Wraps Layer A adapters in skills/orchestration/external-tools/adapters/.
#
# Responsibilities (master design §2.6 / sub-spec 7 acceptance criteria):
#   1. Parse .tl-telar/external-tools.yaml (real parsing, not LLM prose)
#   2. Decide who may run at all (see "Who may run")
#   3. Health-check candidate adapters (real-time, no cache)
#   4. Route per routing.default_implementer + escalation_order
#   5. Budget for tools that are paid by use: reserve the per_task cap in the ledger if it fits into per_session
#   6. Invoke chosen adapter via its documented CLI contract (--worktree, --prompt-file, etc.)
#   7. Parse adapter JSON envelope; pull cost {input,output}_tokens; compute USD; append to ledger, which
#      corrects the reservation
#   8. Verdict parser: for review-mode invocations, extract PASS/FAIL from raw_log
#
# Who may run. `enabled: true` in the YAML is necessary but never enough, because that file can come from
# the repository. Which other permission is needed depends on how the tool is paid:
#   codex, gemini review     the shared runner (subscription only): ~/.telar/models.json turns the provider on,
#                            <project>/.tl-telar/models.json allows it; the runner checks plan and quota
#   kimi                     the same two files, plus the owner's declaration "route":"subscription"
#   claude                   has no settings; the YAML itself must be local, and the CLI must show a subscription
#   gemini implement, and    PAID BY USE with an API key: the same two files, plus "paidRouteOptIn":true for this
#   every `type: compat`     one tool in ~/.telar/models.json, and for a compat tool also its "baseUrl" and
#                            "authEnvVar", equal to the YAML. The YAML must be local, because it holds the budget
#                            and the prices. Only an explicit --tool starts them, never `auto`.
#   codex implement          not supported here
# No API key reaches a child process, except the one key of such an opted-in tool, and only that tool.
#
# Usage:
#   scripts/tl-telar-external-tools.sh dispatch \
#     --task implement|review \
#     --tool codex|gemini|auto \
#     --worktree <path> \
#     [--prompt-file <path> | --rubric-file <path> --spec-file <path>] \
#     [--base <commit>] [--paths <path>]... [--risk-tier trivial|standard|critical] \
#     [--attempt N]
#     --base (review only) is the commit where the work unit started. Without it only uncommitted work can be
#     reviewed, and a clean working tree is an error.
#     --paths (review only) limits the review to these files or directories: the work unit's file_scope.
#     --risk-tier critical lets a Codex or Gemini review use the part of the quota kept for risky work.
#
#   scripts/tl-telar-external-tools.sh health
#     → JSON status of all enabled adapters
#
#   scripts/tl-telar-external-tools.sh budget-status
#     → JSON {per_session_usd_spent, per_task_usd_last, remaining_session, ...}

set -euo pipefail

SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# From here on no child process inherits a key or token. Only with_paid_key exports one again.
source "$SCRIPTS_DIR/tl-telar-withhold-keys.sh"
withhold_keys

PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(cd "$SCRIPTS_DIR/.." && pwd)}"
PROJECT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"

# Resolve the Layer A adapters directory across BOTH packaging layouts:
#   1. skills/orchestration/external-tools/adapters   — canonical nested layout
#      (dev checkout / Telar source).
#   2. skills/orchestration-external-tools/adapters   — the generated Codex
#      plugin FLATTENS nested orchestration skills to a single hyphenated dir
#      (scripts/generate-codex-plugin.js), so this is where the adapters live
#      once packaged. The dispatcher is copied verbatim, hence this fallback.
#   3. source/skills/orchestration/external-tools/adapters — the generated
#      plugin also carries the untouched source subtree; last-resort probe.
# First candidate that actually contains adapters (sentinel: _common.sh) wins.
# If none match, keep candidate #1 so the existing "adapter file missing" error
# path still fires with a sensible path — fail-loud, never silently broken.
ADAPTERS_DIR="$PLUGIN_ROOT/skills/orchestration/external-tools/adapters"
for _cand in \
  "$PLUGIN_ROOT/skills/orchestration/external-tools/adapters" \
  "$PLUGIN_ROOT/skills/orchestration-external-tools/adapters" \
  "$PLUGIN_ROOT/source/skills/orchestration/external-tools/adapters"; do
  if [[ -f "$_cand/_common.sh" ]]; then
    ADAPTERS_DIR="$_cand"
    break
  fi
done
unset _cand
CONFIG="$PROJECT_ROOT/.tl-telar/external-tools.yaml"
LEDGER="$PROJECT_ROOT/.tl-telar/context/external-tools-budget.jsonl"

# NOTE: no mkdir here. Read-only subcommands (health, budget-status,
# parse-verdict) MUST NOT create project state in an un-setup project
# (§1.1 opt-in invariant + the read-only contract in
# commands/external-tools-health.md). The ledger directory is created
# lazily in budget_ledger reserve and ledger_append — the only write paths.

# ---------- Helpers ----------

# Fail-loud CLI contract (mirrors tl-telar-prime.sh): bad invocations exit 2
# with an ERROR + Usage on stderr instead of being silently dropped or
# crashing on an unbound $2.
usage_err() {
  echo "ERROR: $1" >&2
  echo "Usage: tl-telar-external-tools.sh dispatch --task implement|review --worktree <path> [--tool auto|<adapter>] [--prompt-file <path>] [--rubric-file <path>] [--spec-file <path>] [--base <commit>] [--paths <path>]... [--risk-tier trivial|standard|critical] [--attempt N]" >&2
  echo "       tl-telar-external-tools.sh health | budget-status | parse-verdict <envelope-file> | resolve-role [--host <h>] <role> | resolve-host [--host <h>] | resolve-adapters-dir" >&2
  exit 2
}

# read_pyyaml value|list|keys|json [<key path>] — reads $CONFIG with PyYAML. Paths and keys are arguments and
# never part of the program, and the current directory is taken off the module path: both can come from a project.
read_pyyaml() {
  python3 -c '
import sys
sys.path = [p for p in sys.path if p]
import json, yaml
config, mode, keys = sys.argv[1], sys.argv[2], sys.argv[3:]
with open(config) as f:
    value = yaml.safe_load(f)
for key in (keys[0].split(".") if keys else []):
    value = value.get(key) if isinstance(value, dict) else None
if mode == "json":
    print(json.dumps(value or {}))
elif mode == "value":
    print(str(value).lower() if isinstance(value, bool) else "" if value is None else value)
elif isinstance(value, list if mode == "list" else dict):
    for entry in value:
        print(entry)
' "$CONFIG" "$@"
}

# Track parser availability once per process. Health command surfaces this.
PARSER_AVAILABLE=""
detect_yaml_parser() {
  if [[ -n "$PARSER_AVAILABLE" ]]; then
    echo "$PARSER_AVAILABLE"
    return
  fi
  if command -v yq >/dev/null 2>&1; then
    PARSER_AVAILABLE="yq"
  elif command -v python3 >/dev/null 2>&1 && python3 -c 'import sys; sys.path = [p for p in sys.path if p]; import yaml' 2>/dev/null; then
    PARSER_AVAILABLE="python3-yaml"
  else
    PARSER_AVAILABLE="none"
  fi
  echo "$PARSER_AVAILABLE"
}

parse_yaml() {
  # $1 = key path (e.g., "adapters.codex.enabled")
  # Returns the value as a string. Empty string means either:
  #   (a) key not present, OR
  #   (b) no parser available (caller should check detect_yaml_parser).
  # Callers that need to distinguish these MUST check detect_yaml_parser first.
  if [[ ! -f "$CONFIG" ]]; then
    echo ""
    return
  fi
  local parser
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq)
      # yq prints "null" for a missing key. Passed on, it would switch off every default, also those of the budget caps.
      local value
      value=$(yq eval ".$1" "$CONFIG" 2>/dev/null | head -1) || value=""
      if [[ "$value" != "null" ]]; then echo "$value"; fi
      ;;
    python3-yaml)
      read_pyyaml value "$1"
      ;;
    none|*)
      # No parser. Return empty; callers will see parser=none via detect_yaml_parser.
      echo ""
      ;;
  esac
}

parse_yaml_list() {
  # $1 = key path to a YAML array (e.g. "routing.escalation_order").
  # Echoes the array elements, one per line. Empty if absent / no parser.
  if [[ ! -f "$CONFIG" ]]; then return; fi
  local parser
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq)
      yq eval ".$1[]" "$CONFIG" 2>/dev/null
      ;;
    python3-yaml)
      read_pyyaml list "$1"
      ;;
    none|*)
      return
      ;;
  esac
}

routing_json() {
  # Emit the `.routing` subtree of the config as JSON (for the Node role resolver).
  # Echoes "null" when there is no config / no parser.
  if [[ ! -f "$CONFIG" ]]; then echo "null"; return; fi
  local parser
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq)
      yq eval -o=json '.routing // {}' "$CONFIG" 2>/dev/null || echo "null"
      ;;
    python3-yaml)
      read_pyyaml json routing 2>/dev/null || echo "null"
      ;;
    none|*)
      echo "null"
      ;;
  esac
}

list_adapters() {
  # Echo the adapter names defined under `adapters:` in the config, one per line.
  # This is the SINGLE source of the valid external-tool set — no hardcoded
  # codex|gemini list anywhere. A new model is onboarded by adding an
  # `adapters.<name>` block here, with zero dispatcher changes.
  # A name becomes part of a file path and of a YAML query, so only plain names count.
  all_adapters | grep -E '^[A-Za-z0-9_-]+$' || true
}

all_adapters() {
  if [[ ! -f "$CONFIG" ]]; then return; fi
  local parser
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq)
      yq eval '.adapters | keys | .[]' "$CONFIG" 2>/dev/null
      ;;
    python3-yaml)
      read_pyyaml keys adapters
      ;;
    none|*)
      return
      ;;
  esac
}

is_known_adapter() {
  # $1 = tool name. Returns 0 if it is a configured adapter, else 1.
  local want="$1" t
  while IFS= read -r t; do
    [[ "$t" == "$want" ]] && return 0
  done < <(list_adapters)
  return 1
}

adapter_script_for() {
  # $1 = tool name → path to the adapter script that implements it.
  # Adapters with `type: compat` run the shared generic compat.sh (WS3); every
  # other adapter runs its own <name>.sh. This indirection is the seam that lets
  # future OpenAI/Anthropic-compatible models be config-only (compat adapter),
  # with no new per-model shell script.
  local t="$1" atype
  atype=$(parse_yaml "adapters.$t.type")
  if [[ "$atype" == "compat" ]]; then
    echo "$ADAPTERS_DIR/compat.sh"
  else
    echo "$ADAPTERS_DIR/$t.sh"
  fi
}

route_of() {
  # $1 = tool name, $2 = implement|review -> how this call runs and is paid:
  #   shared | declared | claude | paid | unsupported  (see "Who may run" at the top)
  if [[ "$(parse_yaml "adapters.$1.type")" == "compat" ]]; then echo paid; return; fi
  case "$1:$2" in
    codex:review|gemini:review) echo shared ;;
    gemini:implement) echo paid ;;
    kimi:*) echo declared ;;
    claude:*) echo claude ;;
    *) echo unsupported ;;
  esac
}

check_route() {
  # $1 = tool, $2 = route, $3 = read|write, $4 = directory whose content is sent, $5 = the YAML when
  # it decides something, else empty; only for a compat tool also $6 = endpoint and $7 = name of the key variable.
  # Prints "ok", or an error whose detail names the missing setting.
  node - "$SCRIPTS_DIR" "$@" <<'EOF'
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const [scripts, tool, route, access, dir, config, ...endpoint] = process.argv.slice(2);

/** The YAML holds the caps and prices of the paid tools, and is the only switch for Claude. It must not come from the repository. */
function configProblem({ gitRoot, requireLocal, readRegular }) {
  const name = '.tl-telar/external-tools.yaml';
  try {
    const project = fs.realpathSync(path.dirname(path.dirname(config)));
    const root = gitRoot(project);
    const file = path.join(path.relative(root, project), name);
    requireLocal(root, file);
    if (readRegular(root, file)) return undefined;
  } catch { /* the same answer */ }
  return { errorClass: 'config_not_local', message: `${tool} does not run on the word of a file that the repository can provide: git must ignore and not track ${name}; add it to .gitignore and run: git rm --cached ${name}` };
}

/** For tools that are paid by use: the owner's opt-in, which for a compat tool names the endpoint and the key variable, and the project's permission. */
function paidProblem({ files: { user, project }, providers, paidTools, allow }) {
  const isCompat = endpoint.length > 0;
  const [baseUrl, authEnvVar] = endpoint;
  const settings = { ...providers, ...paidTools }[tool];
  const blocked = (why) => {
    // A name or password in the address is not shown; the settings refuse such an address anyway.
    const shown = isCompat && { baseUrl: baseUrl.replace(/\/\/[^/?#]*@/, '//'), authEnvVar };
    const line = JSON.stringify({ providers: { [tool]: { enabled: true, paidRouteOptIn: true, ...shown } } });
    return { errorClass: 'paid_route_blocked', message: `${tool} is paid by use with an API key here and stays off: ${why}. It only runs when the owner opts in for this one tool in ${user.name} with ${line}` };
  };
  if (user.broken || user.ignored) return blocked(`${user.name} does not count, because ${user.broken || user.ignored}`);
  if (settings?.invalid) return blocked(`${settings.invalid} is not valid`);
  if (!settings?.enabled || !settings.paidRouteOptIn) return blocked('there is no opt-in');
  if (isCompat && !(baseUrl && baseUrl === settings.baseUrl && authEnvVar && authEnvVar === settings.authEnvVar)) {
    return blocked('the opt-in does not name exactly this endpoint and this key variable (base_url and auth_env_var of the adapter)');
  }
  if (project.broken || project.ignored) return { errorClass: 'not_permitted', message: `${project.name} does not count, because ${project.broken || project.ignored}` };
  if (!allow[tool]?.includes(access)) {
    return { errorClass: 'not_permitted', message: `${tool} has no "${access}" permission for this project; the owner can allow it in ${project.name}, which git must ignore, with {"allow":{"${tool}":["${access}"]}}` };
  }
  return undefined;
}

function findProblem() {
  const repository = require(path.join(scripts, 'tl-telar-review-package.js'));
  const { loadModels, providerProblem } = require(path.join(scripts, 'tl-telar-models.js'));
  const local = config ? configProblem(repository) : undefined;
  if (local || route === 'claude') return local;
  const models = loadModels(repository.gitRoot(dir));
  return route === 'paid' ? paidProblem(models) : providerProblem(models, tool, access);
}

let problem;
try { problem = findProblem(); } catch (error) { problem = { errorClass: error.errorClass ?? 'settings_unreadable', message: error.message }; }
process.stdout.write(problem ? JSON.stringify({ error_type: problem.errorClass, detail: problem.message, tool, fallback: 'claude' }) : 'ok');
EOF
}

route_problem() {
  # $1 = tool, $2 = implement|review, $3 = directory. Prints nothing when the tool may run, else
  # {"error_type","detail","tool","fallback"}. Without a clear "ok" the tool does not run.
  local tool="$1" task="$2" dir="$3" route access=read config="" answer endpoint=()
  route=$(route_of "$tool" "$task")
  if [[ "$route" == "unsupported" ]]; then
    echo "{\"error_type\":\"${task}_not_supported\",\"detail\":\"$tool cannot $task through external-tools; let Claude do it\",\"tool\":\"$tool\",\"fallback\":\"claude\"}"
    return
  fi
  if [[ "$task" == "implement" ]]; then access=write; fi
  if [[ "$route" == "claude" || "$route" == "paid" ]]; then config="$CONFIG"; fi
  if [[ "$(parse_yaml "adapters.$tool.type")" == "compat" ]]; then
    endpoint=("$(parse_yaml "adapters.$tool.base_url")" "$(parse_yaml "adapters.$tool.auth_env_var")")
  fi
  answer=$(check_route "$tool" "$route" "$access" "$dir" "$config" ${endpoint[@]+"${endpoint[@]}"} 2>/dev/null) || answer=""
  if [[ "$answer" == "ok" ]]; then return; fi
  if [[ -z "$answer" ]]; then answer="{\"error_type\":\"settings_unreadable\",\"detail\":\"the model settings could not be checked\",\"tool\":\"$tool\",\"fallback\":\"claude\"}"; fi
  echo "$answer"
}

cmd_check_paid_route() {
  # For the adapters, which can be started directly, without dispatch. --route says how the call is paid: `paid`
  # (the default; a compat tool also gives --base-url and --auth-env-var) or `declared` (Kimi's own login).
  # Exit 0 when the owner's settings allow it, else the error JSON and exit 5. Does not read the YAML.
  local tool="" task="" worktree="" route=paid access=read answer compat="" base_url="" auth_env_var="" endpoint=()
  while [[ $# -ge 2 ]]; do
    case "$1" in
      --tool) tool="$2" ;;
      --task) task="$2" ;;
      --worktree) worktree="$2" ;;
      --route) route="$2" ;;
      --base-url) compat=yes; base_url="$2" ;;
      --auth-env-var) compat=yes; auth_env_var="$2" ;;
      *) usage_err "unknown flag: $1" ;;
    esac
    shift 2
  done
  [[ "$tool" =~ ^[A-Za-z0-9_-]+$ && -n "$worktree" ]] || usage_err "check-paid-route requires --tool, --task and --worktree"
  [[ "$route" == "paid" || "$route" == "declared" ]] || usage_err "invalid --route value: $route (allowed: paid, declared)"
  if [[ "$task" != "review" ]]; then access=write; fi
  if [[ -n "$compat" ]]; then endpoint=("$base_url" "$auth_env_var"); fi
  answer=$(check_route "$tool" "$route" "$access" "$worktree" "" ${endpoint[@]+"${endpoint[@]}"} 2>/dev/null) || answer=""
  if [[ "$answer" == "ok" ]]; then return 0; fi
  if [[ -z "$answer" ]]; then answer="{\"error_type\":\"settings_unreadable\",\"tool\":\"$tool\",\"fallback\":\"claude\"}"; fi
  printf '%s\n' "$answer"
  return 5
}

with_paid_key() {
  # $1 = tool, $2 = route, then a command. Exports the one key of a paid tool for this command only.
  # Call it only after route_problem printed nothing. Exactly one plain variable name counts; with anything
  # else no key is exported, and the adapter stops because it has none.
  local tool="$1" route="$2" name=""; shift 2
  if [[ "$route" == "paid" ]]; then
    if [[ "$(parse_yaml "adapters.$tool.type")" == "compat" ]]; then name=$(parse_yaml "adapters.$tool.auth_env_var")
    elif [[ -n "${GEMINI_API_KEY:-}" ]]; then name=GEMINI_API_KEY
    else name=GOOGLE_APPLICATION_CREDENTIALS; fi
    [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && -n "${!name:-}" ]] || name=""
  fi
  (
    if [[ -n "$name" ]]; then export "${name?}"; fi
    "$@"
  )
}

run_adapter_health() {
  # The answer of adapter_health for the same arguments, plus `paid`: whether this way is paid by use.
  # Nothing may choose a paid tool by itself, so every reader of the health needs to see it.
  local paid=false
  if [[ "$(route_of "$1" "${3:-review}")" == "paid" ]]; then paid=true; fi
  adapter_health "$@" | jq --argjson paid "$paid" '. + {paid:$paid}' 2>/dev/null \
    || echo "{\"tool\":\"$1\",\"status\":\"unavailable\",\"paid\":$paid,\"reason\":\"the health answer could not be read; check that jq is installed\"}"
}

adapter_health() {
  # $1 = tool name (any configured adapter). Echoes the adapter's health JSON. A tool that may not run is
  # not started at all; `reason` says why and `fix` what to do. For gemini this is the review.
  # For compat adapters, supplies the endpoint/auth/name flags they need to
  # report accurately (Layer A adapters do not read the config themselves).
  # $2 and $3: the directory whose content would be sent, and implement or review (the default).
  local tool="$1" dir="${2:-$PROJECT_ROOT}" task="${3:-review}" adapter problem answer
  adapter=$(adapter_script_for "$tool")
  if [[ ! -f "$adapter" ]]; then
    echo "{\"tool\":\"$tool\",\"status\":\"unavailable\",\"reason\":\"adapter file missing\"}"
    return
  fi
  problem=$(route_problem "$tool" "$task" "$dir")
  if [[ -n "$problem" ]]; then
    jq '{tool, status:"unavailable", version:"unknown", auth_valid:false, model:"unknown", reason:(.error_type + ": " + .detail), fix:.detail}' \
      <<< "$problem" 2>/dev/null || echo "{\"tool\":\"$tool\",\"status\":\"unavailable\",\"reason\":\"not allowed by the settings\",\"fix\":\"install jq for the details\"}"
    return
  fi
  local hargs=(--worktree "$dir") model effort
  model=$(parse_yaml "adapters.$tool.model")
  effort=$(parse_yaml "adapters.$tool.reasoning_effort")
  if [[ -n "$model" && "$model" != "null" ]]; then hargs+=(--model "$model"); fi
  if [[ -n "$effort" ]]; then hargs+=(--reasoning-effort "$effort"); fi
  if [[ "$(parse_yaml "adapters.$tool.type")" == "compat" ]]; then
    local b a s
    b=$(parse_yaml "adapters.$tool.base_url")
    a=$(parse_yaml "adapters.$tool.auth_env_var")
    s=$(parse_yaml "adapters.$tool.api_style")
    hargs+=(--tool-name "$tool")
    [[ -n "$b" && "$b" != "null" ]] && hargs+=(--base-url "$b")
    [[ -n "$a" && "$a" != "null" ]] && hargs+=(--auth-env-var "$a")
    [[ -n "$s" && "$s" != "null" ]] && hargs+=(--api-style "$s")
  fi
  answer=$(with_paid_key "$tool" "$(route_of "$tool" "$task")" bash "$adapter" health "${hargs[@]}" 2>/dev/null) \
    || answer="{\"tool\":\"$tool\",\"status\":\"unavailable\",\"detail\":\"health command failed\"}"
  # The adapters put their explanation into `detail`.
  jq 'if .status != "ready" and .reason == null then . + {reason:("unavailable: " + (.detail // "not ready")), fix:(.detail // "run the tool once by hand")} else . end' \
    <<< "$answer" 2>/dev/null || echo "{\"tool\":\"$tool\",\"status\":\"unavailable\",\"reason\":\"health command failed\"}"
}

budget_cap() {
  # $1 = per_task_usd or per_session_usd, $2 = its default. Echoes the limit as a plain number. FAIL-CLOSED:
  # for anything else, such as "10,00" or "$10", it echoes what is wrong and returns 1.
  local value
  value=$(parse_yaml "budget.$1")
  value="${value:-$2}"
  if [[ "$value" =~ ^(0|[1-9][0-9]*)(\.[0-9]+)?$ ]]; then echo "$value"; return 0; fi
  echo "budget.$1 in .tl-telar/external-tools.yaml is not a plain number such as 10.00: $value"
  return 1
}

budget_ledger() {
  # budget_ledger total
  #   Echoes the USD spent in the current session (last 1 hour heuristic). Writes nothing.
  # budget_ledger reserve <tool> <task> <per-task cap> <per-session cap>
  #   Writes the per-task cap as a line of its own before a paid program starts, and echoes the id of that line.
  #   When the call ends, a second line with this id holds the real amount; for every id the last line counts.
  #   So a call that is killed keeps counting with the cap. Reading and writing happen under a lock, because
  #   parallel calls would otherwise pass the limit together.
  # FAIL-CLOSED: when a line cannot be read, the file cannot be written or the limit is reached, it echoes what is
  # wrong and returns 1.
  node - "$LEDGER" "$PROJECT_ROOT/.tl-telar/temp/external-tools-budget.lock" "$@" 2>/dev/null <<'EOF' || { [[ $? -eq 1 ]] || echo "budget_unreadable: node is required to read the budget ledger"; return 1; }
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const [file, lockFile, mode, tool, task, ...caps] = process.argv.slice(2);

// The lock is held for a few milliseconds. One that is older than this was left behind by a crash.
const ABANDONED_MS = 10_000;
const WAIT_MS = 30_000;

const unreadable = (why) => new Error(`budget_unreadable: the budget ledger ${file} cannot be used: ${why}`);

function readLedger() {
  let text = '';
  try { fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK); text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw unreadable(error.code); }
  const calls = new Map();
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { /* reported below */ }
    const at = Date.parse(row?.timestamp);
    if (Number.isNaN(at) || !Number.isFinite(row.usd) || row.usd < 0) throw unreadable(`line ${i + 1} is not a valid entry; correct or remove it`);
    calls.set(row.id ?? i, { at, usd: row.usd });
  });
  const since = Date.now() - 3600_000;
  const total = [...calls.values()].filter(({ at }) => at >= since).reduce((sum, { usd }) => sum + usd, 0);
  return { total, endsInLine: text !== '' && !text.endsWith('\n') };
}

/** Which file has this name now: undefined when there is none. A new file with the same name is another one. */
function look(name) {
  try { const { ino, mtimeMs } = fs.statSync(name); return { id: `${ino}-${mtimeMs}`, age: Math.abs(Date.now() - mtimeMs) }; }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

/**
 * Runs work(isHeld) while this process owns the lock file. Only one process may remove an abandoned lock, and only
 * that one: it needs a second lock, named after the abandoned one, so nobody removes the new lock of somebody else.
 */
function withLock(name, deadline, work) {
  let mine;
  while (!mine) {
    try { fs.closeSync(fs.openSync(name, 'wx')); mine = look(name)?.id; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error(`${name} stays locked`);
      const holder = look(name);
      if (holder && holder.age > ABANDONED_MS) withLock(`${name}.${holder.id}`, deadline, (isHeld) => { if (look(name)?.id === holder.id && isHeld()) fs.rmSync(name); });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  const isHeld = () => look(name)?.id === mine;
  try { return work(isHeld); } finally { if (isHeld()) fs.rmSync(name, { force: true }); }
}

function reserve(isHeld) {
  const [cap, session] = caps.map(Number);
  const { total, endsInLine } = readLedger();
  if (total + cap - session > 1e-9) throw new Error(`cost_limit_exceeded:per_session:total=${total.toFixed(4)}:reserve=${cap}:cap=${session}: a call starts only when budget.per_task_usd still fits into budget.per_session_usd`);
  const id = crypto.randomUUID();
  const row = { timestamp: new Date().toISOString(), tool, command: task, input_tokens: 0, output_tokens: 0, usd: cap, exit_code: null, id };
  if (!isHeld()) throw new Error('the lock was lost');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${endsInLine ? '\n' : ''}${JSON.stringify(row)}\n`);
  return id;
}

try {
  if (mode === 'total') console.log(readLedger().total.toFixed(4));
  else {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    console.log(withLock(lockFile, Date.now() + WAIT_MS, reserve));
  }
} catch (error) {
  console.log(/^(budget_unreadable|cost_limit_exceeded):/.test(error.message) ? error.message : unreadable(error.message).message);
  process.exitCode = 1;
}
EOF
}

# Dependency-free USD comparison via Node. Returns 0 if $1 > $2, else 1.
# Avoids bc/awk dependency assumptions; Node ships with the toolchain we
# already require for the rest of the plugin (validate-skills.js, etc.).
usd_gt() {
  if ! command -v node >/dev/null 2>&1; then
    # FAIL-CLOSED: without Node we can't compare floats safely. Caller must
    # treat this as "comparison failed → refuse dispatch".
    echo "ERROR: node not available for USD comparison — failing closed" >&2
    return 0  # exit 0 from this function means "treat as exceeded" — fail-closed
  fi
  node -e "process.exit(Number(process.argv[1]) > Number(process.argv[2]) ? 0 : 1)" "$1" "$2"
}

budget_reserve() {
  # $1 = tool, $2 = implement|review, $3 = estimated USD for this task.
  # Echoes the id of the reservation, or a reason and returns 1. Without a reservation no paid call may start.
  local tool="$1" task="$2" est="$3" per_task per_sess
  # A limit or a ledger that cannot be read stops the call: it must not count as "no limit" or "nothing spent".
  per_task=$(budget_cap per_task_usd 1.00) || { echo "budget_unreadable: $per_task"; return 1; }
  per_sess=$(budget_cap per_session_usd 10.00) || { echo "budget_unreadable: $per_sess"; return 1; }
  if usd_gt "$est" "$per_task"; then
    echo "cost_limit_exceeded:per_task:est=$est:cap=$per_task"
    return 1
  fi
  budget_ledger reserve "$tool" "$task" "$per_task" "$per_sess"
}

paid_usd() {
  # $1 = tool, $2 = envelope, $3 = input tokens, $4 = output tokens. Echoes what a call that is paid by use
  # counts for. Pricing precedence: per-adapter config pricing (model-agnostic, so it works even when the adapter
  # runs a model string the built-in table doesn't know) > estimate-cost.sh built-in table. FAIL-CLOSED: without a
  # known price, or without the token counts (a failed or stopped run reports none), it counts as the
  # per-task cap at least, so that the session budget still accrues and trips. Never a silent $0.
  local tool="$1" envelope="$2" in_tok="$3" out_tok="$4" model price_in price_out cost_json usd="" cap why=""
  # The adapter refused before it started the program. Such an answer has no `cost`.
  # jq 1.6 succeeds on empty input with -e alone; only a single parsed refusal can settle at zero.
  if jq -se 'length == 1 and (.[0] | type == "object" and has("error_type") and (has("cost") | not))' <<< "$envelope" >/dev/null 2>&1; then echo 0; return 0; fi

  model=$(jq -r '.model // "unknown"' <<< "$envelope" 2>/dev/null) || model="unknown"
  price_in=$(parse_yaml "adapters.$tool.pricing.input_per_1m")
  price_out=$(parse_yaml "adapters.$tool.pricing.output_per_1m")
  local est_args=(--model "$model" --input-tokens "$in_tok" --output-tokens "$out_tok")
  if [[ -n "$price_in" && -n "$price_out" ]]; then est_args+=(--input-usd-per-m "$price_in" --output-usd-per-m "$price_out"); fi
  cost_json=$(bash "$PLUGIN_ROOT/scripts/estimate-cost.sh" "${est_args[@]}" 2>/dev/null) || true
  usd=$(jq -r 'if .pricing_known == true then .estimated_usd else empty end' <<< "$cost_json" 2>/dev/null) || usd=""
  if [[ ! "$usd" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    usd=0
    why="no pricing known for model '$model' (tool=$tool). Declare adapters.$tool.pricing.{input_per_1m,output_per_1m} in .tl-telar/external-tools.yaml"
  fi
  if [[ "$in_tok" == "0" || "$out_tok" == "0" ]]; then why="the run of $tool did not report its token use"; fi
  if [[ -n "$why" ]]; then
    cap=$(budget_cap per_task_usd 1.00) || cap="1.00"
    if usd_gt "$cap" "$usd"; then usd="$cap"; fi
    echo "WARNING: $why. Recording \$$usd to the ledger, at least the per-task cap (fail-closed)." >&2
  fi
  echo "$usd"
}

ledger_append() {
  # Append a JSONL row for accounting.
  # $1=tool $2=command $3=tokens_in $4=tokens_out $5=usd $6=exit_code $7=id of the reservation that this line
  # corrects, empty for a subscription run
  # Besides the reservation the ONLY write path in this script — directory creation lives here so
  # read-only subcommands never mutate the project.
  local ts id=""
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if [[ -n "${7:-}" ]]; then id=",\"id\":\"$7\""; fi
  mkdir -p "$(dirname "$LEDGER")" && echo "{\"timestamp\":\"$ts\",\"tool\":\"$1\",\"command\":\"$2\",\"input_tokens\":$3,\"output_tokens\":$4,\"usd\":$5,\"exit_code\":$6$id}" >> "$LEDGER"
}

# ---------- Subcommands ----------

cmd_health() {
  if [[ "$(resolve_host)" == "pi" ]]; then
    echo '{"status":"disabled","host":"pi","adapters":{}}'
    return 0
  fi
  # Build the response as a structured object via Node so trailing-comma /
  # JSON-shape bugs cannot occur even on the common path where no adapters
  # are enabled (default config).
  local parser
  parser=$(detect_yaml_parser)

  if [[ "$parser" == "none" ]]; then
    cat <<'EOF'
{
  "error": "parser_unavailable",
  "detail": "No YAML parser found (need yq OR python3 with PyYAML). External-tools config cannot be read; adapters will appear disabled regardless of their actual state.",
  "remediation": "Install yq (brew install yq / apt install yq) OR run: pip install pyyaml"
}
EOF
    return 0
  fi

  if ! command -v node >/dev/null 2>&1; then
    # Without node we cannot reliably emit valid JSON. Surface the issue.
    cat <<'EOF'
{
  "error": "node_unavailable",
  "detail": "node is required to emit health response JSON. Install Node.",
  "remediation": "brew install node / apt install nodejs"
}
EOF
    return 0
  fi

  # Collect per-adapter health in memory. This subcommand is documented as
  # read-only and must also work in Codex's read-only filesystem sandbox.
  local chunks=""
  local tool
  while IFS= read -r tool; do
    [[ -z "$tool" ]] && continue
    local enabled
    enabled=$(parse_yaml "adapters.$tool.enabled")
    if [[ "$enabled" != "true" ]]; then continue; fi
    chunks+=$(run_adapter_health "$tool")
    chunks+=$'\n\n'
  done < <(list_adapters)

  # Have Node read the adapter chunks, parse each as JSON, and build the response object.
  # Each adapter appends ONE JSON object (which may be PRETTY-PRINTED across multiple
  # lines) followed by a blank-line separator, so split on blank lines — NOT per line.
  # A per-line parse fails on every line of a multi-line adapter health object (e.g.
  # codex.sh emits indented JSON), which would drop a perfectly healthy adapter.
  HEALTH_CHUNKS="$chunks" HEALTH_ADAPTERS_DIR="$ADAPTERS_DIR" \
  node -e '
    const chunks = (process.env.HEALTH_CHUNKS || "")
      .split(/\n\s*\n/).map(c => c.trim()).filter(Boolean);
    const adapters = {};
    for (const chunk of chunks) {
      try {
        const parsed = JSON.parse(chunk);
        if (parsed && parsed.tool) adapters[parsed.tool] = parsed;
      } catch (e) { /* skip malformed adapter chunk */ }
    }
    const out = { parser: process.argv[1], adapters_dir: process.env.HEALTH_ADAPTERS_DIR || "", adapters };
    process.stdout.write(JSON.stringify(out, null, 2));
  ' "$parser"
  echo ""
}

cmd_budget_status() {
  # In the same state a paid call would not start, so say why instead of printing numbers.
  local sess_total per_task per_sess problem=""
  sess_total=$(budget_ledger total) || problem="${sess_total#budget_unreadable: }"
  per_task=$(budget_cap per_task_usd 1.00) || problem="$per_task"
  per_sess=$(budget_cap per_session_usd 10.00) || problem="$per_sess"
  if [[ -n "$problem" ]]; then
    problem="${problem//\\/\\\\}"
    printf '{"error_type":"budget_unreadable","detail":"%s","session_total_usd":"UNKNOWN"}\n' "${problem//\"/\\\"}"
    return 4
  fi
  cat <<EOF
{
  "per_task_cap_usd": "$per_task",
  "per_session_cap_usd": "$per_sess",
  "session_total_usd": "$sess_total",
  "ledger_file": "$LEDGER"
}
EOF
}

cmd_dispatch() {
  local task="" tool="auto" worktree="" prompt_file="" rubric_file="" spec_file="" attempt=1 review_args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --task)
        [[ $# -ge 2 ]] || usage_err "--task requires a value"
        task="$2"
        case "$task" in
          implement|review) ;;
          *) usage_err "invalid --task value: $task (allowed: implement, review)" ;;
        esac
        shift 2 ;;
      --tool)
        [[ $# -ge 2 ]] || usage_err "--tool requires a value"
        # Accept any value here; validity is checked against the LIVE adapter set
        # (list_adapters) in the tool-selection invariant below, so a new adapter
        # is usable the moment it appears in the YAML — no hardcoded enum here.
        tool="$2"; shift 2 ;;
      --worktree)
        [[ $# -ge 2 ]] || usage_err "--worktree requires a value"
        worktree="$2"; shift 2 ;;
      --prompt-file)
        [[ $# -ge 2 ]] || usage_err "--prompt-file requires a value"
        prompt_file="$2"; shift 2 ;;
      --rubric-file)
        [[ $# -ge 2 ]] || usage_err "--rubric-file requires a value"
        rubric_file="$2"; shift 2 ;;
      --spec-file)
        [[ $# -ge 2 ]] || usage_err "--spec-file requires a value"
        spec_file="$2"; shift 2 ;;
      --base)
        [[ $# -ge 2 && -n "$2" ]] || usage_err "--base requires a commit"
        review_args+=(--base "$2"); shift 2 ;;
      --paths)
        [[ $# -ge 2 ]] || usage_err "--paths requires a value"
        review_args+=(--paths "$2"); shift 2 ;;
      --risk-tier)
        [[ $# -ge 2 ]] || usage_err "--risk-tier requires a value"
        [[ "$2" =~ ^(trivial|standard|critical)$ ]] || usage_err "invalid --risk-tier value: $2 (allowed: trivial, standard, critical)"
        review_args+=(--risk-tier "$2"); shift 2 ;;
      --attempt)
        [[ $# -ge 2 ]] || usage_err "--attempt requires a value"
        attempt="$2"
        [[ "$attempt" =~ ^[0-9]+$ ]] || usage_err "invalid --attempt value: $attempt (must be a non-negative integer)"
        shift 2 ;;
      --*)
        usage_err "unknown flag: $1" ;;
      *)
        usage_err "unexpected positional argument: $1" ;;
    esac
  done

  if [[ -z "$task" ]]; then
    usage_err "dispatch requires --task"
  fi
  if [[ -z "$worktree" ]]; then
    usage_err "dispatch requires --worktree"
  fi

  # Pi never dispatches to an external CLI. Check before auto-routing or health
  # probes, including for adapters with aliases or a generic compat type.
  local host
  host=$(resolve_host)
  if [[ "$host" == "pi" ]]; then
    echo '{"error_type":"external_dispatch_disabled","host":"pi","detail":"Use Pi-native Codex or Gemini; no external CLI fallback is allowed."}'
    return 5
  fi
  local -x TL_TELAR_HOST="$host"

  # Fail-closed dependency check.  jq is needed for adapter envelope parsing
  # (cost extraction). node is needed for the settings, the budget ledger sum,
  # safe USD comparison and JSON shape construction.  Missing either tool means
  # we cannot account for the dispatch reliably, which would silently
  # undercount the ledger and bypass the budget circuit breaker.  Refuse.
  if ! command -v jq >/dev/null 2>&1; then
    echo '{"error_type":"dependency_missing","detail":"jq is required for envelope parsing and budget ledger sums. Install jq (brew install jq / apt install jq) before invoking external adapters."}'
    return 4
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo '{"error_type":"dependency_missing","detail":"node is required for safe USD comparison and JSON shape construction in the dispatcher. Install Node before invoking external adapters."}'
    return 4
  fi

  # Resolve auto-routing. Consult routing.escalation_order (config-driven, no
  # hardcoded tool preference); pick the first configured+enabled+healthy adapter
  # in that order. "claude" entries are skipped here — claude is the built-in
  # fallback (Task() spawn), not an external adapter. If escalation_order is
  # absent, fall back to the adapter definition order from list_adapters.
  # A tool that is paid by use is never picked here, not even after an opt-in:
  # nothing may slide into a paid API by itself. It needs an explicit --tool.
  local chosen=""
  if [[ "$tool" == "auto" ]]; then
    local order cand status
    order=$(parse_yaml_list "routing.escalation_order")
    [[ -z "$order" ]] && order=$(list_adapters)
    while IFS= read -r cand; do
      [[ -z "$cand" ]] && continue
      [[ "$cand" == "claude" || "$cand" == "$host" ]] && continue
      is_known_adapter "$cand" || continue
      [[ "$(parse_yaml "adapters.$cand.enabled")" == "true" ]] || continue
      [[ -f "$(adapter_script_for "$cand")" ]] || continue
      [[ "$(route_of "$cand" "$task")" != "paid" ]] || continue
      [[ -z "$(route_problem "$cand" "$task" "$worktree")" ]] || continue
      status=$(run_adapter_health "$cand" "$worktree" "$task" | jq -r '.status' 2>/dev/null || echo "unavailable")
      if [[ "$status" == "ready" ]]; then chosen="$cand"; break; fi
    done <<< "$order"
    if [[ -n "$chosen" ]]; then
      tool="$chosen"
    else
      echo '{"error":"no external adapters available","fallback":"use claude (the orchestrator should fall back to Task() spawn)"}'
      return 2
    fi
  fi

  # Tool-selection invariant (resolved external tool path).
  #
  # Reached only when `tool` has been resolved to a concrete configured adapter
  # name (any key under adapters.*). Two ways we get here:
  #   1. Auto-routing above picked an adapter after passing its own
  #      enabled+health probes. In that case the invariant below re-confirms
  #      what auto-routing already verified — defense in depth.
  #   2. Caller passed --tool <adapter> explicitly. In that case the
  #      invariant below is the ONLY gate enforcing the "adapters disabled
  #      by default; user opts in" contract for explicit dispatches.
  #
  # If we got here via auto-routing with `tool` still equal to a non-external
  # value (which shouldn't happen — auto either resolves to codex/gemini or
  # returns the "no external adapters available" error earlier), we skip the
  # invariant (the `case` block below would have caught it).
  #
  # Auto-routing with no YAML parser returns "no external adapters available"
  # (exit 2), not parser_unavailable (exit 5). That's intentional: auto-mode
  # semantically means "use an external tool if one is ready, else fall back
  # to Claude". A missing parser is one valid way to be "not ready" — the
  # caller (orchestrator) handles exit 2 by falling back to Task() spawn.
  # Explicit-tool callers don't get this leniency: they asked for a specific
  # adapter, so an unreadable config is a hard error.
  if [[ "$tool" != "auto" ]]; then
    # Parser available? (needed to read the adapter set + enablement)
    local parser
    parser=$(detect_yaml_parser)
    if [[ "$parser" == "none" ]]; then
      echo "{\"error_type\":\"parser_unavailable\",\"detail\":\"No YAML parser (yq or python3+PyYAML) — cannot read .tl-telar/external-tools.yaml to validate $tool enablement\"}"
      return 5
    fi
    # Known adapter? Validated against the LIVE adapters.* set (list_adapters),
    # NOT a hardcoded codex|gemini enum — a new adapter is dispatchable the moment
    # it appears in the YAML.
    if ! is_known_adapter "$tool"; then
      local available
      available=$(list_adapters | paste -sd, - 2>/dev/null || true)
      echo "{\"error_type\":\"unknown_tool\",\"tool\":\"$tool\",\"detail\":\"--tool must be 'auto' or a configured adapter\",\"available\":\"$available\"}"
      return 5
    fi
    # Enabled in config?
    local enabled
    enabled=$(parse_yaml "adapters.$tool.enabled")
    if [[ "$enabled" != "true" ]]; then
      echo "{\"error_type\":\"adapter_disabled\",\"tool\":\"$tool\",\"detail\":\"adapters.$tool.enabled is not true in .tl-telar/external-tools.yaml — opt in explicitly before dispatching to this adapter\"}"
      return 5
    fi
    # Adapter file present?
    local adapter_file
    adapter_file=$(adapter_script_for "$tool")
    if [[ ! -f "$adapter_file" ]]; then
      echo "{\"error_type\":\"adapter_missing\",\"tool\":\"$tool\",\"detail\":\"$adapter_file not found\"}"
      return 5
    fi
    # Allowed by the owner's settings? The YAML alone never decides this.
    local problem
    problem=$(route_problem "$tool" "$task" "$worktree")
    if [[ -n "$problem" ]]; then
      echo "$problem"
      return 5
    fi
  fi
  if [[ "$tool" == "$host" ]]; then
    printf '{"error_type":"same_host","host":"%s","detail":"Use the host-native model instead of launching its external CLI."}\n' "$host"
    return 5
  fi
  local route
  route=$(route_of "$tool" "$task")

  # Health ready? Not asked again after auto-routing, and not for the two ways that check more than
  # this themselves: the shared runner (sign-in, plan, quota) and Gemini's implement, whose health is the review's.
  if [[ -z "$chosen" && "$route" != "shared" && "$tool:$task" != "gemini:implement" ]]; then
    local health health_status
    health=$(run_adapter_health "$tool" "$worktree" "$task")
    health_status=$(jq -r '.status' <<< "$health" 2>/dev/null || echo "unavailable")
    if [[ "$health_status" != "ready" ]]; then
      jq -nc --arg tool "$tool" --arg status "$health_status" --arg why "$(jq -r '.reason // "check auth and CLI install"' <<< "$health" 2>/dev/null || true)" \
        '{error_type:"adapter_unhealthy", tool:$tool, status:$status, detail:("adapter " + $tool + " reports status != ready; " + $why), fallback:"claude"}'
      return 5
    fi
  fi

  # Budget reservation: the per-task cap counts from here on, and the actual cost replaces it post-invocation.
  # Only for tools that are paid by use: a subscription costs nothing extra and is limited by its quota.
  local est_usd="0.10" reservation=""  # placeholder: a smaller per-task cap means that no paid call is wanted
  if [[ "$route" == "paid" ]] && ! reservation=$(budget_reserve "$tool" "$task" "$est_usd"); then
    jq -nc --arg detail "$reservation" '{error_type:"cost_limit_exceeded", detail:$detail}'
    return 3
  fi

  # Invoke adapter
  local adapter
  adapter=$(adapter_script_for "$tool")
  local args=("$task" "--worktree" "$worktree" "--attempt" "$attempt")
  if [[ -n "$prompt_file" ]]; then args+=("--prompt-file" "$prompt_file"); fi
  if [[ -n "$rubric_file" ]]; then args+=("--rubric-file" "$rubric_file"); fi
  if [[ -n "$spec_file" ]]; then args+=("--spec-file" "$spec_file"); fi
  if [[ "$task" == "review" ]]; then args+=(${review_args[@]+"${review_args[@]}"}); fi

  # Model + reasoning-effort overrides from config. BLANK (or absent => yq "null")
  # means "the tool's own default" (for codex and gemini: the owner's model settings) — pass nothing.
  local cfg_model cfg_effort cfg_timeout
  cfg_model=$(parse_yaml "adapters.$tool.model")
  cfg_effort=$(parse_yaml "adapters.$tool.reasoning_effort")
  cfg_timeout=$(parse_yaml "adapters.$tool.timeout_seconds")
  if [[ -n "$cfg_model"   && "$cfg_model"   != "null" ]]; then args+=("--model"            "$cfg_model");   fi
  if [[ -n "$cfg_effort"  && "$cfg_effort"  != "null" ]]; then args+=("--reasoning-effort" "$cfg_effort");  fi
  # Pass timeout to adapter so safe_invoke uses the YAML value, not its 300s default.
  # Validate: must be a positive integer; fall back to 300 on garbage input.
  if [[ -n "$cfg_timeout" && "$cfg_timeout" != "null" ]] && [[ "$cfg_timeout" =~ ^[0-9]+$ ]] && (( cfg_timeout > 0 )); then
    args+=("--timeout" "$cfg_timeout")
  else
    cfg_timeout=300
    args+=("--timeout" "$cfg_timeout")
  fi

  # Compat adapters (type: compat) run the shared generic compat.sh and need the
  # endpoint + auth-var name + reporting name passed in — they do NOT read the
  # config themselves (Layer A adapters take everything via CLI args).
  local cfg_type
  cfg_type=$(parse_yaml "adapters.$tool.type")
  if [[ "$cfg_type" == "compat" ]]; then
    local cfg_base cfg_authvar cfg_apistyle
    cfg_base=$(parse_yaml "adapters.$tool.base_url")
    cfg_authvar=$(parse_yaml "adapters.$tool.auth_env_var")
    cfg_apistyle=$(parse_yaml "adapters.$tool.api_style")
    args+=("--tool-name" "$tool")
    if [[ -n "$cfg_base"     && "$cfg_base"     != "null" ]]; then args+=("--base-url"     "$cfg_base");     fi
    if [[ -n "$cfg_authvar"  && "$cfg_authvar"  != "null" ]]; then args+=("--auth-env-var" "$cfg_authvar");  fi
    if [[ -n "$cfg_apistyle" && "$cfg_apistyle" != "null" ]]; then args+=("--api-style"    "$cfg_apistyle"); fi
  fi

  # Layer-B hard timeout: wrap the entire adapter invocation so a hung adapter
  # cannot block indefinitely.
  # Uses system timeout/gtimeout when available; falls back to adapter's own
  # limit (which already has the timeout we just passed via --timeout).
  # The shared runner stops by itself at that time and then needs a moment to end the provider cleanly.
  local envelope exit_code limit=() hard_timeout="$cfg_timeout"
  if [[ "$route" == "shared" ]]; then hard_timeout=$(( 10#$cfg_timeout + 60 )); fi
  if command -v timeout >/dev/null 2>&1; then limit=(timeout "$hard_timeout")
  elif command -v gtimeout >/dev/null 2>&1; then limit=(gtimeout "$hard_timeout"); fi
  envelope=$(with_paid_key "$tool" "$route" ${limit[@]+"${limit[@]}"} bash "$adapter" "${args[@]}" 2>&1) && exit_code=0 || exit_code=$?
  # Normalise timeout exit code: both system timeout (124) and adapter safe_invoke
  # (also 124) surface as error_type=timeout in the envelope. If the outer wrapper
  # killed the process before the adapter could emit JSON, synthesise a minimal
  # error envelope so callers always get parseable output.
  if [[ "$exit_code" -eq 124 ]] && ! jq -se 'length == 1 and (.[0].tool | type == "string")' <<< "$envelope" >/dev/null 2>&1; then
    envelope=$(jq -n \
      --arg tool "$tool" \
      --arg task "$task" \
      --argjson timeout "$cfg_timeout" \
      '{"schema_version":"1","tool":$tool,"command":$task,"model":"unknown","attempt":1,
        "exit_code":124,"branch":"","git_sha":"","files_changed":[],"diff_stats":{"additions":0,"deletions":0},
        "duration_seconds":$timeout,"cost":{"input_tokens":0,"output_tokens":0},
        "raw_log":"","error_type":"timeout"}')
  fi

  # Tokens and USD for the ledger. Anything but a whole number counts as unknown, which is 0 here.
  # A subscription run costs nothing.
  local in_tok out_tok usd=0
  in_tok=$(jq -r '.cost.input_tokens // 0' <<< "$envelope" 2>/dev/null) || in_tok=0
  out_tok=$(jq -r '.cost.output_tokens // 0' <<< "$envelope" 2>/dev/null) || out_tok=0
  [[ "$in_tok" =~ ^[0-9]+$ ]] || in_tok=0
  [[ "$out_tok" =~ ^[0-9]+$ ]] || out_tok=0
  if [[ "$route" == "paid" ]]; then usd=$(paid_usd "$tool" "$envelope" "$in_tok" "$out_tok"); fi

  # Append to ledger. The work is done, so a failure here must not swallow the envelope; a reservation then stays.
  ledger_append "$tool" "$task" "$in_tok" "$out_tok" "$usd" "$exit_code" "$reservation" \
    || echo "WARNING: the result of this call could not be written to $LEDGER${reservation:+; it keeps counting with the per-task cap}" >&2

  # Echo envelope (caller parses it)
  echo "$envelope"
  return $exit_code
}

cmd_parse_verdict() {
  # The rules are in tl-telar-external-review.js: PASS only for an answer that is one JSON object of the
  # expected shape without a blocking finding; scanning a text can only lead to FAIL or UNKNOWN.
  local envelope_file="${1:-}"
  if [[ ! -f "$envelope_file" ]]; then
    echo '{"verdict":"UNKNOWN","reason":"envelope file not found","issues":[],"base":null,"warnings":[]}' >&2
    return 1
  fi
  node "$SCRIPTS_DIR/tl-telar-external-review.js" verdict "$envelope_file" 2>/dev/null \
    || echo '{"verdict":"UNKNOWN","reason":"the envelope could not be read; check that node is installed","issues":[],"base":null,"warnings":[]}'
}

resolve_host() {
  # Resolve the active agentic HOST. Precedence (highest first):
  #   1. explicit flag ($1)   2. $TL_TELAR_HOST   3. runtime.host (config, when != "auto")
  #   4. runtime detection (CODEX_* / CLAUDECODE markers)   5. legacy fallback "claude".
  # Echoes one of: claude|codex|gemini|pi. Pi must identify itself explicitly
  # (flag, TL_TELAR_HOST, or config); inherited PI_* variables are not proof.
  local flag_host="${1:-}"
  local host=""
  if [[ -n "$flag_host" ]]; then
    host="$flag_host"
  elif [[ -n "${TL_TELAR_HOST:-}" ]]; then
    host="$TL_TELAR_HOST"
  else
    local cfg_host=""
    cfg_host="$(parse_yaml "runtime.host" 2>/dev/null || true)"
    if [[ -n "$cfg_host" && "$cfg_host" != "auto" ]]; then
      host="$cfg_host"
    elif [[ -n "${CLAUDECODE:-}${CLAUDE_CODE:-}${CLAUDE_CODE_CHILD_SESSION:-}" ]]; then
      host="claude"
    # CODEX_HOME locates Codex configuration; a different host can also set it.
    elif [[ -n "${CODEX_SANDBOX:-}${CODEX_MODEL:-}" ]]; then
      host="codex"
    else
      host="claude"
    fi
  fi
  case "$host" in
    claude|codex|gemini|pi) : ;;
    *) host="claude" ;;   # unknown value -> safe legacy default
  esac
  printf '%s' "$host"
}

cmd_resolve_host() {
  # CLI: resolve-host [--host <h>]  -> prints the resolved host on stdout.
  local flag_host=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --host) flag_host="${2:-}"; shift 2 ;;
      *) shift ;;
    esac
  done
  resolve_host "$flag_host"
  echo
}

cmd_resolve_adapters_dir() {
  # CLI: resolve-adapters-dir -> prints the resolved Layer A adapters directory
  # and whether it actually contains adapters, as JSON. Deliberately parser-free
  # (no yq/jq/PyYAML/node): it exposes the ADAPTERS_DIR resolution seam so the
  # packaging-layout regression — canonical-nested vs generated-flattened — is
  # testable in CI, which is where "adapter file missing" would otherwise only
  # surface at runtime inside the installed Codex plugin.
  local exists="false"
  [[ -f "$ADAPTERS_DIR/_common.sh" ]] && exists="true"
  printf '{"adapters_dir":"%s","exists":%s}\n' "$ADAPTERS_DIR" "$exists"
}

cmd_resolve_role() {
  # $1 = role name (architect|moderator|developer|reviewer|tester|...); optional --host <h>.
  # Resolves routing.roles.<role> against routing.models_registry and emits a
  # normalized JSON decision the orchestrator/review skills consume — so model
  # selection is ONE tested path (this resolver), not hardcoded model strings
  # scattered across skills. Config is the single source of truth; the opt-in
  # interactive override writes routing.roles here.
  #
  # Output shape:
  #   {"role","models":[{model,exec,tier?|tool?}],"panel":[...],"escalation":[...]}
  # Fail-closed: unknown role -> role_undefined (exit 5); a model referenced by a
  # role but absent from models_registry -> model_not_in_registry (exit 5).
  # Output shape (host-aware):
  #   {"role","host","source","models":[{model,host,native,exec,tier?|tool?|run?,effort}],
  #    "panel":[...],"escalation":[...],"options":[...]}
  # native = (model's home host == active host):
  #   claude-native -> exec "claude" + tier (orchestrator spawns a Task in-harness)
  #   codex-native  -> exec "native" + run (Codex runs it in-harness; NO codex-exec nesting)
  #   not native    -> exec "adapter" + tool (dispatched via claude.sh / codex.sh / …)
  # Role source: profiles.<host>.<role> when profiles exist, else legacy routing.roles.<role>
  # (that fallback is the backward-compat path for pre-profiles configs).
  # Fail-closed: role defined nowhere -> role_undefined (5); model absent from registry -> 5.
  local role="" flag_host=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --host) flag_host="${2:-}"; shift 2 ;;
      --*) shift ;;
      *) [[ -z "$role" ]] && role="$1"; shift ;;
    esac
  done
  if [[ -z "$role" ]]; then
    echo '{"error_type":"bad_args","detail":"resolve-role requires a role name"}' >&2
    return 2
  fi
  local host
  host="$(resolve_host "$flag_host")"
  if [[ "$host" == "pi" ]]; then
    # Pi resolves roles natively. Never reuse legacy shell roles, which can
    # select native Claude or external CLI adapters.
    echo '{"error_type":"pi_role_routing_unavailable","host":"pi","detail":"Pi orchestration resolves its models natively; shell role routing is disabled."}'
    return 5
  fi
  local parser
  parser=$(detect_yaml_parser)
  if [[ "$parser" == "none" ]]; then
    echo '{"error_type":"parser_unavailable","detail":"need yq or python3+PyYAML to read routing config"}'
    return 5
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo '{"error_type":"dependency_missing","detail":"node is required for resolve-role JSON assembly"}'
    return 4
  fi
  local rjson
  rjson=$(routing_json)
  ROUTING_JSON="$rjson" TL_ACTIVE_HOST="$host" node -e '
    let routing;
    try { routing = JSON.parse(process.env.ROUTING_JSON || "null"); } catch (e) { routing = null; }
    const role = process.argv[1];
    const host = process.env.TL_ACTIVE_HOST || "claude";
    if (!routing) {
      process.stdout.write(JSON.stringify({error_type:"routing_unavailable", role, host}));
      process.exit(5);
    }
    // Host-aware role source: profiles.<host>.<role> wins; legacy routing.roles is the fallback.
    const profiles = routing.profiles || null;
    let rc = null, source = null;
    if (profiles && profiles[host] && profiles[host][role]) {
      rc = profiles[host][role]; source = "profiles." + host;
    } else if (routing.roles && routing.roles[role]) {
      rc = routing.roles[role]; source = "roles";
    }
    if (!rc) {
      process.stdout.write(JSON.stringify({error_type:"role_undefined", role, host,
        detail:"neither profiles." + host + "." + role + " nor routing.roles." + role + " is defined"}));
      process.exit(5);
    }
    const reg = routing.models_registry || {};
    const roleEffort = rc.effort || null;   // per-role effort overrides the registry default
    const resolve = (m) => {
      const e = reg[m];
      if (!e) return { model:m, error:"model_not_in_registry" };
      // home host: explicit `host`, else derived from legacy exec/tool (back-compat).
      const home = e.host || (e.exec === "claude" ? "claude" : (e.tool || null));
      const native = home === host;
      const out = { model:m, host:home, native, effort: (roleEffort || e.effort || null) };
      if (native) {
        if (host === "claude") { out.exec = "claude"; out.tier = e.tier || null; }
        else { out.exec = "native"; out.run = host; }   // e.g. Codex runs it itself
      } else {
        out.exec = "adapter";
        // reach a non-native model via its adapter; claude models use the claude.sh adapter.
        out.tool = e.tool || (home && home !== "claude" ? home : "claude");
      }
      return out;
    };
    const names = Array.isArray(rc.models) ? rc.models : (rc.model ? [rc.model] : []);
    const models = names.map(resolve);
    const panel = (rc.panel || []).map(resolve);
    const escalation = (rc.escalation || []).map(resolve);
    const options = (rc.options || []).map(resolve);
    const out = { role, host, source, models, panel, escalation, options };
    const bad = [...models, ...panel, ...escalation, ...options].filter(x => x.error);
    if (bad.length) {
      out.error_type = "model_not_in_registry";
      out.unresolved = bad.map(x => x.model);
      process.stdout.write(JSON.stringify(out));
      process.exit(5);
    }
    process.stdout.write(JSON.stringify(out));
  ' "$role"
}

# ---------- Main ----------

case "${1:-}" in
  dispatch) shift; cmd_dispatch "$@" ;;
  health) cmd_health ;;
  budget-status) cmd_budget_status ;;
  parse-verdict) shift; cmd_parse_verdict "$@" ;;
  check-paid-route) shift; cmd_check_paid_route "$@" ;; # for the adapters
  resolve-role) shift; cmd_resolve_role "$@" ;;
  resolve-host) shift; cmd_resolve_host "$@" ;;
  resolve-adapters-dir) cmd_resolve_adapters_dir ;;
  *) echo "Usage: $0 dispatch|health|budget-status|parse-verdict|resolve-role [--host <h>]|resolve-host [--host <h>]|resolve-adapters-dir <args>"; exit 1 ;;
esac
