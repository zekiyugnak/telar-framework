#!/usr/bin/env bash
# Full-matrix test for scripts/tl-telar-cc-features.sh (cc_features gating resolver).
# Covers enabled {true,false} × capability {true,false,unknown} × on_unavailable
# {warn_and_proceed,block}, plus cross combinations where the two features resolve
# independently, plus the no-config-file default.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${CC_FEATURES_SCRIPT:-$ROOT/scripts/tl-telar-cc-features.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
check() { # <desc> <expected> <actual>
  if [[ "$2" == "$3" ]]; then pass=$((pass+1));
  else fail=$((fail+1)); echo "  FAIL: $1 — expected '$2' got '$3'"; fi
}

# Write a cc_features config with the given enabled/on_unavailable per feature.
write_cfg() { # <dw_enabled> <dw_onunavail> <wt_enabled> <wt_onunavail>
  mkdir -p "$TMP/.tl-telar"
  cat > "$TMP/.tl-telar/external-tools.yaml" <<EOF
cc_features:
  dynamic_workflows:
    enabled: $1
    on_unavailable: "$2"
  worktree_isolation:
    enabled: $3
    on_unavailable: "$4"
EOF
}

CFG="$TMP/.tl-telar/external-tools.yaml"
D() { # decision for a feature: <feature> <workflow_avail> <worktree_supp>
  bash "$SCRIPT" decision "$1" --config "$CFG" --workflow-available "$2" --worktree-supported "$3" || true
}

echo "cc_features resolver matrix:"

# ---- dynamic_workflows: enabled=true × capability ----
write_cfg true warn_and_proceed true warn_and_proceed
check "dw enabled+cap=true"          active   "$(D dynamic_workflows true  false)"
check "dw enabled+cap=false"         fallback "$(D dynamic_workflows false false)"
check "dw enabled+cap=unknown"       fallback "$(D dynamic_workflows unknown false)"   # fail-closed
check "wt enabled+cap=true"          active   "$(D worktree_isolation false true)"
check "wt enabled+cap=false"         fallback "$(D worktree_isolation false false)"
check "wt enabled+cap=unknown"       fallback "$(D worktree_isolation false unknown)"  # fail-closed

# ---- enabled=false overrides capability (disabled beats capable) ----
write_cfg false warn_and_proceed false warn_and_proceed
check "dw disabled+cap=true"         fallback "$(D dynamic_workflows true  true)"
check "wt disabled+cap=true"         fallback "$(D worktree_isolation true true)"

# ---- on_unavailable=block: enabled + capability missing -> blocked ----
write_cfg true block true block
check "dw block+cap=false"           blocked  "$(D dynamic_workflows false false)"
check "wt block+cap=false"           blocked  "$(D worktree_isolation false false)"
check "dw block+cap=true"            active   "$(D dynamic_workflows true  false)"      # capable => still active

# ---- CROSS: features resolve INDEPENDENTLY ----
# dw enabled+capable (active) while wt disabled (fallback)
write_cfg true warn_and_proceed false warn_and_proceed
check "cross dw active"              active   "$(D dynamic_workflows true false)"
check "cross wt fallback(disabled)"  fallback "$(D worktree_isolation true true)"
# dw disabled (fallback) while wt enabled+capable (active)
write_cfg false warn_and_proceed true warn_and_proceed
check "cross dw fallback(disabled)"  fallback "$(D dynamic_workflows true true)"
check "cross wt active"              active   "$(D worktree_isolation true true)"
# dw block+missing (blocked) while wt warn+missing (fallback) — mixed policies
write_cfg true block true warn_and_proceed
check "cross dw blocked"             blocked  "$(D dynamic_workflows false false)"
check "cross wt fallback(warn)"      fallback "$(D worktree_isolation false false)"

# ---- resolve subcommand: exit code 3 when ANY feature blocked ----
write_cfg true block false warn_and_proceed
set +e
bash "$SCRIPT" resolve --config "$CFG" --workflow-available false --worktree-supported false >/dev/null
rc=$?
set -e
check "resolve exit 3 on blocked"    3        "$rc"

write_cfg true warn_and_proceed true warn_and_proceed
set +e
bash "$SCRIPT" resolve --config "$CFG" --workflow-available true --worktree-supported true >/dev/null
rc=$?
set -e
check "resolve exit 0 no block"      0        "$rc"

# ---- no config file: default enabled=true, capability still gates ----
NOCFG="$TMP/does-not-exist.yaml"
check "no-cfg default+cap=true"      active   "$(bash "$SCRIPT" decision dynamic_workflows --config "$NOCFG" --workflow-available true  --worktree-supported false || true)"
check "no-cfg default+cap=false"     fallback "$(bash "$SCRIPT" decision dynamic_workflows --config "$NOCFG" --workflow-available false --worktree-supported false || true)"

# ---- config EXISTS but is unreadable/corrupt: fail closed, never active, reason visible ----
# (distinct from the no-file case above, which keeps the documented default)
BADCFG="$TMP/bad.yaml"
badcase() { # <name> -- config at $BADCFG already prepared
  local n="$1" d r
  d="$(bash "$SCRIPT" decision dynamic_workflows --config "$BADCFG" --workflow-available true --worktree-supported true 2>/dev/null || true)"
  check "$n: dw never active"   fallback "$d"
  d="$(bash "$SCRIPT" decision worktree_isolation --config "$BADCFG" --workflow-available true --worktree-supported true 2>/dev/null || true)"
  check "$n: wt never active"   fallback "$d"
  r="$(bash "$SCRIPT" resolve --config "$BADCFG" --workflow-available true --worktree-supported true 2>/dev/null || true)"
  [[ "$r" == *'"enabled":false'* ]] && check "$n: resolve enabled:false" ok ok || check "$n: resolve enabled:false" ok "no ($r)"
  [[ "$r" == *'unreadable'* ]] && check "$n: reason names the cause" ok ok || check "$n: reason names the cause" ok "no ($r)"
  [[ "$r" != *'"decision":"active"'* ]] && check "$n: no active in resolve" ok ok || check "$n: no active in resolve" ok "active ($r)"
  d="$(bash "$SCRIPT" decision dynamic_workflows --config "$BADCFG" --workflow-available true --worktree-supported true 2>&1 >/dev/null || true)"
  [[ "$d" == *'unreadable'* ]] && check "$n: decision warns on stderr" ok ok || check "$n: decision warns on stderr" ok "no ($d)"
}

# malformed YAML (the previously-active bug: `enabled: false` was silently ignored)
cat > "$BADCFG" <<'EOF'
cc_features:
  dynamic_workflows: [unclosed
    enabled: : :
EOF
badcase "malformed yaml"

# a directory sits where the config file should be
BADCFG="$TMP/dir-cfg"; mkdir -p "$BADCFG"
badcase "directory at config path"
BADCFG="$TMP/bad2.yaml"

# valid YAML but the wrong shape (top-level scalar / cc_features not a mapping)
printf 'just a string\n' > "$BADCFG"
badcase "top-level scalar"
printf 'cc_features: nope\n' > "$BADCFG"
badcase "cc_features not a mapping"

# a readable config WITHOUT cc_features (valid file) still keeps the documented default
printf 'adapters: {}\n' > "$BADCFG"
check "valid cfg without cc_features stays default" active "$(bash "$SCRIPT" decision dynamic_workflows --config "$BADCFG" --workflow-available true --worktree-supported true || true)"
printf '' > "$BADCFG"
check "empty cfg stays default"                      active "$(bash "$SCRIPT" decision dynamic_workflows --config "$BADCFG" --workflow-available true --worktree-supported true || true)"

# ---- review-driven hardening, run under BOTH parser branches (yq and PyYAML) ----
# (TL_TELAR_YAML_PARSER forces a branch; skipped branch if its parser is not installed.)
PARSERS=()
command -v yq >/dev/null 2>&1 && PARSERS+=(yq)
python3 -c 'import yaml' 2>/dev/null && PARSERS+=(python3-yaml)
# Old copies of the script ignore the override; the matrix then just repeats the default.
DP() { # <parser> <cfg> <feature> <wf> <wt>  -> decision (stderr dropped)
  TL_TELAR_YAML_PARSER="$1" bash "$SCRIPT" decision "$3" --config "$2" --workflow-available "$4" --worktree-supported "$5" 2>/dev/null || true
}
RP() { # <parser> <cfg> -> resolve JSON
  TL_TELAR_YAML_PARSER="$1" bash "$SCRIPT" resolve --config "$2" --workflow-available true --worktree-supported true 2>/dev/null || true
}
H="$TMP/h.yaml"
for P in "${PARSERS[@]}"; do
  # multi-document YAML is a file-level problem on both branches
  printf 'cc_features:\n  dynamic_workflows:\n    enabled: false\n---\nother: 1\n' > "$H"
  check "[$P] multi-doc never active"      fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] multi-doc wt never active"   fallback "$(DP "$P" "$H" worktree_isolation true true)"

  # feature node must be a mapping
  printf 'cc_features:\n  dynamic_workflows: false\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] scalar feature node: dw not active" fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] scalar feature node: wt unaffected"  active   "$(DP "$P" "$H" worktree_isolation true true)"

  # `enabled` must be a real YAML boolean; anything else is a config problem (never active)
  for v in '"false"' '"true"' no yes on off 0 1 maybe '[]' '~'; do
    printf 'cc_features:\n  dynamic_workflows:\n    enabled: %s\n  worktree_isolation:\n    enabled: true\n' "$v" > "$H"
    check "[$P] enabled: $v never active"   fallback "$(DP "$P" "$H" dynamic_workflows true true)"
    check "[$P] enabled: $v wt unaffected"  active   "$(DP "$P" "$H" worktree_isolation true true)"
  done
  printf 'cc_features:\n  dynamic_workflows:\n    enabled:\n' > "$H"
  check "[$P] empty enabled never active"   fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  for v in true True TRUE; do
    printf 'cc_features:\n  dynamic_workflows:\n    enabled: %s\n' "$v" > "$H"
    check "[$P] enabled: $v is a real boolean" active "$(DP "$P" "$H" dynamic_workflows true true)"
  done
  for v in false False FALSE; do
    printf 'cc_features:\n  dynamic_workflows:\n    enabled: %s\n' "$v" > "$H"
    check "[$P] enabled: $v disables"          fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  done

  # an explicitly null feature node (key present, no value / ~ / null) is a problem; an absent key is not
  for v in '' '~' 'null'; do
    printf 'cc_features:\n  dynamic_workflows: %s\n  worktree_isolation:\n    enabled: true\n' "$v" > "$H"
    check "[$P] null feature node ('$v') never active"  fallback "$(DP "$P" "$H" dynamic_workflows true true)"
    check "[$P] null feature node ('$v'): wt unaffected" active   "$(DP "$P" "$H" worktree_isolation true true)"
  done
  printf 'cc_features:\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] absent feature node keeps default"        active   "$(DP "$P" "$H" dynamic_workflows true true)"

  # a custom YAML tag (e.g. !include) on the feature node or its enabled value: never active;
  # on an unrelated node it must not break value extraction for the features
  printf 'cc_features:\n  dynamic_workflows: !include other.yaml\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] !include feature node never active"       fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] !include feature node: wt unaffected"      active   "$(DP "$P" "$H" worktree_isolation true true)"
  printf 'cc_features:\n  dynamic_workflows:\n    enabled: !include flag.yaml\n' > "$H"
  check "[$P] !include enabled value never active"       fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  printf 'other: !include x.yaml\ncc_features:\n  dynamic_workflows:\n    enabled: false\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] unrelated !include: enabled:false honored" fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] unrelated !include: wt still active"       active   "$(DP "$P" "$H" worktree_isolation true true)"

  # YAML merge keys (`<<`) on the read path (root, cc_features, the feature node) are a config
  # problem on both branches: never active, no merge resolution is attempted
  printf 'base: &b\n  enabled: false\ncc_features:\n  dynamic_workflows:\n    <<: *b\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] merge key on feature node never active"  fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] merge key on sibling feature: wt ok"      active   "$(DP "$P" "$H" worktree_isolation true true)"
  printf 'base: &b\n  dynamic_workflows:\n    enabled: false\ncc_features:\n  <<: *b\n  worktree_isolation:\n    enabled: true\n' > "$H"
  check "[$P] merge key on cc_features: dw never active" fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  check "[$P] merge key on cc_features: wt never active" fallback "$(DP "$P" "$H" worktree_isolation true true)"
  printf 'base: &b\n  cc_features:\n    dynamic_workflows:\n      enabled: false\n<<: *b\n' > "$H"
  check "[$P] merge key at root: dw never active"        fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  # a merge key elsewhere in the file (not on the read path) is irrelevant
  printf 'other:\n  <<: {a: 1}\ncc_features:\n  dynamic_workflows:\n    enabled: true\n' > "$H"
  check "[$P] merge key off the read path is ignored"    active   "$(DP "$P" "$H" dynamic_workflows true true)"

  # a readable `on_unavailable: block` survives a bad `enabled` and still yields blocked
  printf 'cc_features:\n  dynamic_workflows:\n    enabled: "yes"\n    on_unavailable: block\n' > "$H"
  check "[$P] bad enabled + block + cap missing -> blocked"   blocked  "$(DP "$P" "$H" dynamic_workflows false false)"
  check "[$P] bad enabled + block + cap present -> not active" fallback "$(DP "$P" "$H" dynamic_workflows true true)"
  # with an unreadable FILE the block cannot be read: fallback, and the reason says so
  printf 'cc_features: [oops\n  on_unavailable: block\n' > "$H"
  check "[$P] corrupt file + block -> fallback"  fallback "$(DP "$P" "$H" dynamic_workflows false false)"
  r="$(RP "$P" "$H")"
  [[ "$r" == *'block cannot be honored'* ]] && check "[$P] corrupt-file reason explains block" ok ok || check "[$P] corrupt-file reason explains block" ok "no ($r)"

  # a path containing a single quote must not break the Python branch (path is an argument)
  QD="$TMP/it's here"; mkdir -p "$QD"
  printf 'cc_features:\n  dynamic_workflows:\n    enabled: false\n' > "$QD/c.yaml"
  check "[$P] quote in path: enabled:false honored" fallback "$(DP "$P" "$QD/c.yaml" dynamic_workflows true true)"
  printf 'cc_features:\n  dynamic_workflows:\n    enabled: true\n' > "$QD/c.yaml"
  check "[$P] quote in path: enabled:true honored"  active   "$(DP "$P" "$QD/c.yaml" dynamic_workflows true true)"

  # a parent path component that is a FILE (".tl-telar" is a file) is not "file absent"
  mkdir -p "$TMP/proj"; printf 'not a dir\n' > "$TMP/proj/.tl-telar"
  check "[$P] .tl-telar is a file: never active" fallback "$(DP "$P" "$TMP/proj/.tl-telar/external-tools.yaml" dynamic_workflows true true)"
  # ...but a genuinely missing directory chain is still plain "absent" -> default
  check "[$P] missing dir chain stays default"   active   "$(DP "$P" "$TMP/nope/a/b/external-tools.yaml" dynamic_workflows true true)"
done
# Not covered (no chmod/ln in this harness): unreadable file mode, unsearchable parent
# directory, dangling symlink, and a yq-incompatible binary on PATH. Code paths exist
# (config_existence_problem, detect_yaml_parser probe) but were not exercised by a test.

echo "cc_features resolver: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
