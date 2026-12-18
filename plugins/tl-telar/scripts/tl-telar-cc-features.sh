#!/usr/bin/env bash
# tl-telar-cc-features.sh — deterministic resolver for cc_features gating.
#
# Turns the PROSE gating rule ("enabled is intent, not capability; fail-closed")
# into an executable decision so the orchestrator/skills call ONE tested code path
# instead of re-reasoning it. Reads cc_features.* from .tl-telar/external-tools.yaml,
# takes the runtime capability probe RESULT as input (the agent supplies it — only
# the agent can see whether the Workflow tool / worktree isolation is actually
# available), and emits the resolved decision.
#
# Decision per feature ∈ { active | fallback | blocked }:
#   active   = enabled AND capability confirmed          → use the new path
#   fallback = disabled, OR capability unconfirmed with on_unavailable=warn_and_proceed
#              → run the current-behavior path (never wrong, maybe slower)
#   blocked  = enabled AND capability unconfirmed AND on_unavailable=block
#              → STOP; surface the missing capability
#
# FAIL-CLOSED: capability is "available" ONLY when the probe input is exactly
# "true". Anything else (false / unknown / missing) is treated as unavailable, so
# a silently-ignored feature on an older Claude Code never activates.
#
# CONFIG STATES. A config file that does not exist keeps the documented defaults
# (enabled=true, on_unavailable=warn_and_proceed). A config that EXISTS but cannot
# be trusted is a "config problem" and NEVER yields `active`:
#   - file level (unreadable, dangling symlink, a path component that is a file or an
#     unsearchable directory, YAML parse error, several YAML documents, top level or
#     cc_features not a mapping, a YAML merge key `<<` on the read path, no usable YAML
#     parser): the whole file is untrusted,
#     so `on_unavailable` cannot be read either — both features resolve to `fallback`
#     (`block` cannot be honored; the reason says so).
#   - feature level (a feature node that is not a mapping, or an `enabled` that is
#     present but not a real YAML boolean true/false): that feature is never `active`;
#     if its `on_unavailable: block` IS readable and the capability is unconfirmed it
#     resolves to `blocked`, otherwise to `fallback`. The other feature is unaffected.
# Both yq (mikefarah v4) and PyYAML apply the same rules; yq is tried first and an
# incompatible yq (e.g. the Python `yq` wrapper) falls through to PyYAML.
#
# Usage:
#   tl-telar-cc-features.sh resolve [--config <path>] \
#       --workflow-available <true|false|unknown> \
#       --worktree-supported <true|false|unknown>
#   tl-telar-cc-features.sh decision <dynamic_workflows|worktree_isolation> [...same flags]
#
# resolve: prints a JSON object for both features. Exit 0 normally, 3 if ANY
#          feature resolved to "blocked" (so the caller can STOP).
# decision: prints just the decision word for one feature (active|fallback|blocked).
#           A config problem is also written to stderr.

set -euo pipefail

PROJECT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
CONFIG="$PROJECT_ROOT/.tl-telar/external-tools.yaml"

WORKFLOW_AVAILABLE="unknown"
WORKTREE_SUPPORTED="unknown"
CONFIG_PROBLEM=""   # file-level problem (set once per invocation)
F_ENABLED="true"; F_ON="warn_and_proceed"; F_PROBLEM=""   # per-feature, set by load_feature_config

# Python helpers take the config path as an ARGUMENT (never embedded in code), so a
# path containing a quote cannot break or inject into the program.
PY_VALIDATE='
import sys, yaml
from yaml.nodes import MappingNode, ScalarNode
path = sys.argv[1]
feature = sys.argv[2] if len(sys.argv) > 2 else ""
def say(m):
    print("config unreadable (" + m + ")"); sys.exit(0)
try:
    with open(path) as f:
        docs = list(yaml.compose_all(f, Loader=yaml.SafeLoader))
except Exception:
    say("YAML parse error")
if len(docs) > 1:
    say("multiple YAML documents")
def isnull(n):
    return n is None or (isinstance(n, ScalarNode) and n.tag == "tag:yaml.org,2002:null")
def has(m, key):
    return any(isinstance(k, ScalarNode) and k.value == key for k, v in m.value)
def get(m, key):
    for k, v in m.value:
        if isinstance(k, ScalarNode) and k.value == key:
            return v
    return None
top = docs[0] if docs else None
if isnull(top):
    sys.exit(0)
if not isinstance(top, MappingNode):
    say("top level is not a mapping")
def has_merge(m):
    return any(isinstance(k, ScalarNode) and (k.tag == "tag:yaml.org,2002:merge" or k.value == "<<") for k, v in m.value)
# Merge keys (<<) are never resolved here: on the read path they make the config untrusted.
if has_merge(top):
    say("YAML merge key (<<) at the top level")
cc = get(top, "cc_features")
if isnull(cc):
    sys.exit(0)
if not isinstance(cc, MappingNode):
    say("cc_features is not a mapping")
if has_merge(cc):
    say("YAML merge key (<<) in cc_features")
if not feature:
    sys.exit(0)
if not has(cc, feature):
    sys.exit(0)
fn = get(cc, feature)
if isnull(fn):
    say("cc_features." + feature + " is null")
if not isinstance(fn, MappingNode):
    say("cc_features." + feature + " is not a mapping")
if has_merge(fn):
    say("YAML merge key (<<) in cc_features." + feature)
if has(fn, "enabled"):
    v = get(fn, "enabled")
    ok = isinstance(v, ScalarNode) and v.tag == "tag:yaml.org,2002:bool" and v.value.lower() in ("true", "false")
    if not ok:
        say("cc_features." + feature + ".enabled is not a boolean true/false")
'

# Reads one scalar by key path from the composed node tree (no object construction, so an
# unrelated custom tag such as `!include` elsewhere in the file cannot make extraction fail).
PY_GET='
import sys, yaml
from yaml.nodes import MappingNode, ScalarNode
with open(sys.argv[1]) as f:
    node = yaml.compose(f, Loader=yaml.SafeLoader)
for k in sys.argv[2].split("."):
    if not isinstance(node, MappingNode):
        print(""); sys.exit(0)
    nxt = None
    for kn, vn in node.value:
        if isinstance(kn, ScalarNode) and kn.value == k:
            nxt = vn
    node = nxt
if isinstance(node, ScalarNode) and node.tag != "tag:yaml.org,2002:null":
    print(node.value)
else:
    print("")
'

PARSER_AVAILABLE=""
detect_yaml_parser() {
  if [[ -n "$PARSER_AVAILABLE" ]]; then echo "$PARSER_AVAILABLE"; return; fi
  # Test/diagnostic override so both parser branches can be exercised on one machine.
  case "${TL_TELAR_YAML_PARSER:-}" in
    yq|python3-yaml|none) echo "$TL_TELAR_YAML_PARSER"; return ;;
  esac
  # Functional probe, not just `command -v`: an incompatible yq (different CLI)
  # must not be trusted — fall through to PyYAML.
  if command -v yq >/dev/null 2>&1 && [[ "$(printf 'a: 1\n' | yq eval 'type' - 2>/dev/null | head -1)" == "!!map" ]]; then
    PARSER_AVAILABLE="yq"
  elif command -v python3 >/dev/null 2>&1 && python3 -c "import yaml" 2>/dev/null; then
    PARSER_AVAILABLE="python3-yaml"
  else
    PARSER_AVAILABLE="none"
  fi
  echo "$PARSER_AVAILABLE"
}

parse_yaml() {
  # $1 = key path. Empty string => key absent OR no parser OR no file.
  if [[ ! -f "$CONFIG" ]]; then echo ""; return; fi
  local parser
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq)
      # `yq` prints literal "null" for a missing key — normalize to empty.
      local v
      v=$(yq eval ".$1" "$CONFIG" 2>/dev/null | head -1) || return 1
      [[ "$v" == "null" ]] && v=""
      echo "$v"
      ;;
    python3-yaml)
      python3 -c "$PY_GET" "$CONFIG" "$1" 2>/dev/null || return 1
      ;;
    none|*)
      echo ""
      ;;
  esac
}

# Echo a reason when the config path EXISTS but is not trustworthy at the file system
# level; echo nothing when the file is readable OR genuinely absent (ENOENT only).
config_existence_problem() {
  local dir p
  dir=$(dirname "$CONFIG")
  p="$dir"
  # Nearest existing ancestor (a dangling symlink counts as existing).
  while [[ ! -e "$p" && ! -L "$p" && "$p" != "/" && "$p" != "." ]]; do p=$(dirname "$p"); done
  if [[ -L "$p" && ! -e "$p" ]]; then
    echo "config unreadable (a parent path is a dangling symlink)"; return 0
  fi
  if [[ -e "$p" ]]; then
    if [[ ! -d "$p" ]]; then echo "config unreadable (a parent path component is a file, not a directory)"; return 0; fi
    if [[ ! -x "$p" ]]; then echo "config unreadable (a parent directory is not accessible)"; return 0; fi
  fi
  # Nearest existing ancestor is ABOVE the config directory: the file is simply absent.
  [[ "$p" == "$dir" ]] || return 0
  if [[ -L "$CONFIG" && ! -e "$CONFIG" ]]; then
    echo "config unreadable (dangling symlink)"; return 0
  fi
  [[ -e "$CONFIG" ]] || return 0
  if [[ ! -f "$CONFIG" || ! -r "$CONFIG" ]]; then
    echo "config unreadable (not a readable file)"; return 0
  fi
}

# yq (mikefarah v4) validation. $1 = feature name or empty (file level only).
yq_problem() {
  local feature="$1" out first t has_enabled
  if ! out=$(yq eval 'type' "$CONFIG" 2>/dev/null); then
    echo "config unreadable (YAML parse error)"; return 0
  fi
  [[ -z "$out" ]] && return 0   # empty file
  if [[ $(printf '%s\n' "$out" | wc -l) -gt 1 ]]; then
    echo "config unreadable (multiple YAML documents)"; return 0
  fi
  first="$out"
  [[ "$first" == "!!null" ]] && return 0
  if [[ "$first" != "!!map" ]]; then echo "config unreadable (top level is not a mapping)"; return 0; fi
  if [[ "$(yq eval 'has("<<")' "$CONFIG" 2>/dev/null | head -1)" == "true" ]]; then
    echo "config unreadable (YAML merge key (<<) at the top level)"; return 0
  fi
  t=$(yq eval '.cc_features | type' "$CONFIG" 2>/dev/null | head -1)
  [[ "$t" == "!!null" ]] && return 0
  if [[ "$t" != "!!map" ]]; then echo "config unreadable (cc_features is not a mapping)"; return 0; fi
  if [[ "$(yq eval '.cc_features | has("<<")' "$CONFIG" 2>/dev/null | head -1)" == "true" ]]; then
    echo "config unreadable (YAML merge key (<<) in cc_features)"; return 0
  fi
  [[ -n "$feature" ]] || return 0
  [[ "$(yq eval ".cc_features | has(\"$feature\")" "$CONFIG" 2>/dev/null | head -1)" == "true" ]] || return 0
  t=$(yq eval ".cc_features.$feature | type" "$CONFIG" 2>/dev/null | head -1)
  if [[ "$t" == "!!null" ]]; then echo "config unreadable (cc_features.$feature is null)"; return 0; fi
  if [[ "$t" != "!!map" ]]; then echo "config unreadable (cc_features.$feature is not a mapping)"; return 0; fi
  if [[ "$(yq eval ".cc_features.$feature | has(\"<<\")" "$CONFIG" 2>/dev/null | head -1)" == "true" ]]; then
    echo "config unreadable (YAML merge key (<<) in cc_features.$feature)"; return 0
  fi
  has_enabled=$(yq eval ".cc_features.$feature | has(\"enabled\")" "$CONFIG" 2>/dev/null | head -1)
  if [[ "$has_enabled" == "true" ]]; then
    t=$(yq eval ".cc_features.$feature.enabled | type" "$CONFIG" 2>/dev/null | head -1)
    if [[ "$t" != "!!bool" ]]; then
      echo "config unreadable (cc_features.$feature.enabled is not a boolean true/false)"; return 0
    fi
  fi
}

# Echo a short reason when the config EXISTS but cannot be trusted; nothing when it is
# readable or absent. $1 = feature name for the feature-level checks, empty for file level.
config_problem() {
  local feature="${1:-}" p parser
  p=$(config_existence_problem)
  if [[ -n "$p" ]]; then echo "$p"; return 0; fi
  [[ -e "$CONFIG" ]] || return 0
  parser=$(detect_yaml_parser)
  case "$parser" in
    yq) yq_problem "$feature" ;;
    python3-yaml) python3 -c "$PY_VALIDATE" "$CONFIG" "$feature" ;;
    *) echo "config unreadable (no usable YAML parser: install mikefarah yq or python3 PyYAML)" ;;
  esac
}

# Sets F_ENABLED / F_ON / F_PROBLEM for one feature (call directly, not in a subshell).
load_feature_config() {
  local feature="$1" enabled on_unavailable
  F_PROBLEM=""
  if [[ -n "$CONFIG_PROBLEM" ]]; then
    # File-level problem: nothing in the file can be trusted, including on_unavailable.
    F_ENABLED="false"; F_ON="warn_and_proceed"; F_PROBLEM="$CONFIG_PROBLEM"; return 0
  fi
  F_PROBLEM=$(config_problem "$feature")
  if [[ -n "$F_PROBLEM" ]]; then
    # Feature-level problem: never active, but a readable `on_unavailable: block` is kept.
    on_unavailable=$(parse_yaml "cc_features.$feature.on_unavailable" 2>/dev/null || true)
    F_ENABLED="false"; F_ON="warn_and_proceed"
    [[ "$on_unavailable" == "block" ]] && F_ON="block"
    return 0
  fi
  # A value that cannot be extracted is never treated as "absent": fail closed.
  if ! enabled=$(parse_yaml "cc_features.$feature.enabled") || ! on_unavailable=$(parse_yaml "cc_features.$feature.on_unavailable"); then
    F_ENABLED="false"; F_ON="warn_and_proceed"
    F_PROBLEM="config unreadable (a cc_features value for $feature could not be extracted)"
    return 0
  fi
  # Default enabled=true when absent (key/file missing) — matches the documented
  # default. Present values were validated as real booleans above; only "false" disables.
  case "$enabled" in
    false|False|FALSE) F_ENABLED="false" ;;
    *) F_ENABLED="true" ;;
  esac
  case "$on_unavailable" in
    block) F_ON="block" ;;
    *) F_ON="warn_and_proceed" ;;
  esac
}

# resolve_feature <enabled> <on_unavailable> <capability_raw> -> "decision|reason"
# Uses F_PROBLEM / CONFIG_PROBLEM (set by load_feature_config).
resolve_feature() {
  local enabled="$1" on_unavailable="$2" capability_raw="$3"
  # Fail-closed: available ONLY if probe result is exactly "true".
  local capability="unavailable"
  [[ "$capability_raw" == "true" ]] && capability="available"

  if [[ -n "$F_PROBLEM" ]]; then
    if [[ -n "$CONFIG_PROBLEM" ]]; then
      echo "fallback|$F_PROBLEM; on_unavailable could not be read so block cannot be honored; treating the feature as disabled (fail closed)"
    elif [[ "$on_unavailable" == "block" && "$capability" != "available" ]]; then
      echo "blocked|$F_PROBLEM; on_unavailable=block honored: capability not confirmed"
    else
      echo "fallback|$F_PROBLEM; treating the feature as disabled (fail closed)"
    fi
    return
  fi
  if [[ "$enabled" != "true" ]]; then
    echo "fallback|disabled by config (enabled: false)"
    return
  fi
  if [[ "$capability" == "available" ]]; then
    echo "active|enabled and capability confirmed"
    return
  fi
  if [[ "$on_unavailable" == "block" ]]; then
    echo "blocked|enabled but capability not confirmed; on_unavailable=block"
  else
    echo "fallback|enabled but capability not confirmed; running current-behavior path (on_unavailable=warn_and_proceed)"
  fi
}

capability_for() {
  case "$1" in
    dynamic_workflows) echo "$WORKFLOW_AVAILABLE" ;;
    worktree_isolation) echo "$WORKTREE_SUPPORTED" ;;
    *) echo "unknown" ;;
  esac
}

# Emits the JSON fragment for one feature and returns 1 if blocked.
emit_feature_json() {
  local feature="$1"
  local capability_raw res decision reason cap_norm
  load_feature_config "$feature"
  capability_raw=$(capability_for "$feature")
  cap_norm="unavailable"; [[ "$capability_raw" == "true" ]] && cap_norm="available"
  res=$(resolve_feature "$F_ENABLED" "$F_ON" "$capability_raw")
  decision="${res%%|*}"; reason="${res#*|}"
  printf '"%s":{"enabled":%s,"capability":"%s","on_unavailable":"%s","decision":"%s","reason":"%s"}' \
    "$feature" "$F_ENABLED" "$cap_norm" "$F_ON" "$decision" "$reason"
  [[ "$decision" == "blocked" ]] && return 1 || return 0
}

parse_common_flags() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --config) CONFIG="$2"; shift 2 ;;
      --workflow-available) WORKFLOW_AVAILABLE="$2"; shift 2 ;;
      --worktree-supported) WORKTREE_SUPPORTED="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
}

cmd_resolve() {
  parse_common_flags "$@"
  CONFIG_PROBLEM=$(config_problem)
  [[ -n "$CONFIG_PROBLEM" ]] && echo "tl-telar-cc-features: $CONFIG_PROBLEM; cc_features treated as disabled" >&2
  local blocked=0 dw wt
  dw=$(emit_feature_json "dynamic_workflows") || blocked=1
  wt=$(emit_feature_json "worktree_isolation") || blocked=1
  printf '{%s,%s}\n' "$dw" "$wt"
  [[ "$blocked" -eq 1 ]] && exit 3 || exit 0
}

cmd_decision() {
  local feature="$1"; shift
  parse_common_flags "$@"
  CONFIG_PROBLEM=$(config_problem)
  [[ -n "$CONFIG_PROBLEM" ]] && echo "tl-telar-cc-features: $CONFIG_PROBLEM; cc_features treated as disabled" >&2
  local res decision
  load_feature_config "$feature"
  if [[ -z "$CONFIG_PROBLEM" && -n "$F_PROBLEM" ]]; then
    echo "tl-telar-cc-features: $F_PROBLEM; $feature never active" >&2
  fi
  res=$(resolve_feature "$F_ENABLED" "$F_ON" "$(capability_for "$feature")")
  decision="${res%%|*}"
  echo "$decision"
  [[ "$decision" == "blocked" ]] && exit 3 || exit 0
}

main() {
  local sub="${1:-}"
  [[ $# -gt 0 ]] && shift || true
  case "$sub" in
    resolve) cmd_resolve "$@" ;;
    decision) cmd_decision "$@" ;;
    *)
      echo "Usage: tl-telar-cc-features.sh <resolve|decision> [--config <path>] --workflow-available <t/f> --worktree-supported <t/f>" >&2
      exit 2
      ;;
  esac
}

main "$@"
