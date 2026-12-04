#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cd "$TMP"
unset CLAUDE_PROJECT_DIR

ADAPTERS="$TMP/skills/orchestration/external-tools/adapters"
mkdir -p "$ADAPTERS" .tl-telar
: > "$ADAPTERS/_common.sh"
for tool in claude codex gemini; do
  printf '#!/bin/bash\nprintf "%%s\n" "$*" >> "%s"\n' "$TMP/adapter-called" > "$ADAPTERS/$tool.sh"
  chmod +x "$ADAPTERS/$tool.sh"
done
cat > .tl-telar/external-tools.yaml <<'EOF'
runtime:
  host: pi
adapters:
  claude: { enabled: true }
  codex:  { enabled: true }
  gemini: { enabled: true }
routing:
  escalation_order: [codex, claude, gemini]
EOF

expect_block() {
  local error="$1" out rc=0
  shift
  out=$("$@") || rc=$?
  if [[ "$rc" != 5 || "$out" != *"\"error_type\":\"$error\""* ]]; then
    printf 'Expected %s (exit 5), got %s: %s\n' "$error" "$rc" "$out" >&2
    return 1
  fi
}

for script in "$ROOT/scripts/tl-telar-external-tools.sh" "$ROOT/plugins/tl-telar/scripts/tl-telar-external-tools.sh"; do
  [[ $(bash "$script" resolve-host --host pi) == pi ]]
  [[ $(env -u TL_TELAR_HOST bash "$script" resolve-host) == pi ]]
  [[ $(TL_TELAR_HOST=claude bash "$script" resolve-host) == claude ]]
  expect_block pi_role_routing_unavailable bash "$script" resolve-role --host pi reviewer
  export TL_TELAR_HOST=pi CLAUDE_PLUGIN_ROOT="$TMP"
  [[ $(bash "$script" health) == *'"status":"disabled"'* ]]
  for tool in auto codex claude gemini; do
    expect_block external_dispatch_disabled bash "$script" dispatch --task review --tool "$tool" --worktree "$TMP"
  done
  expect_block external_dispatch_disabled bash "$script" dispatch --task implement --worktree "$TMP"
  [[ ! -e "$TMP/adapter-called" && ! -e .tl-telar/context ]]
done
printf 'Pi adapter policy: source and Codex artifact passed\n'
