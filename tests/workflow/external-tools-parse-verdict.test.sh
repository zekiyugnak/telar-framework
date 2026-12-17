#!/usr/bin/env bash
# Tests for `parse-verdict` — especially Strategy 0 (unwrap agent-stream envelopes).
# Regression: a live codex review returned a correct {verdict:FAIL} nested inside a
# JSONL agent_message.text string, but parse-verdict reported UNKNOWN because the
# brace-scanner can't see a verdict key buried in an escaped string. Strategy 0
# unwraps codex `.item.text` and claude `.result` first.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DISP="$ROOT/scripts/tl-telar-external-tools.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
check() { if [[ "$2" == "$3" ]]; then pass=$((pass+1)); else fail=$((fail+1)); echo "  FAIL: $1 — expected '$2' got '$3'"; fi; }

echo "parse-verdict:"

# --- codex-style: verdict nested in JSONL agent_message.text ---
inner=$(jq -nc '{verdict:"FAIL", issues:[{summary:"divide-by-zero hidden"}]}')
line=$(jq -nc --arg t "$inner" '{type:"item.completed", item:{type:"agent_message", text:$t}}')
jq -nc --arg rl "$line" '{raw_log:$rl}' > "$TMP/codex.json"
OUT=$(bash "$DISP" parse-verdict "$TMP/codex.json")
check "codex verdict"        FAIL "$(echo "$OUT" | jq -r '.verdict')"
check "codex issues"         1    "$(echo "$OUT" | jq -r '.issues | length')"

# --- claude -p style: verdict nested in .result ---
inner2=$(jq -nc '{verdict:"PASS", issues:[]}')
res=$(jq -nc --arg t "$inner2" '{type:"result", result:$t}')
jq -nc --arg rl "$res" '{raw_log:$rl}' > "$TMP/claude.json"
OUT=$(bash "$DISP" parse-verdict "$TMP/claude.json")
check "claude verdict"       PASS "$(echo "$OUT" | jq -r '.verdict')"

# --- already-plain verdict JSON (compat unwraps to .result text) still works ---
jq -nc '{raw_log: ({verdict:"FAIL", issues:[]} | tostring)}' > "$TMP/plain.json"
OUT=$(bash "$DISP" parse-verdict "$TMP/plain.json")
check "plain verdict"        FAIL "$(echo "$OUT" | jq -r '.verdict')"

# --- empty raw_log -> UNKNOWN ---
jq -nc '{raw_log:""}' > "$TMP/empty.json"
OUT=$(bash "$DISP" parse-verdict "$TMP/empty.json")
check "empty -> UNKNOWN"     UNKNOWN "$(echo "$OUT" | jq -r '.verdict')"

# --- PASS only for one JSON object of the expected shape; scanning text gives FAIL or UNKNOWN at most ---
V() { jq -nc --arg rl "$1" '{raw_log:$rl}' > "$TMP/v.json"; bash "$DISP" parse-verdict "$TMP/v.json" | jq -r '.verdict'; }
PASS_JSON='{"verdict":"PASS","issues":[],"summary":"fine"}'
check "whole object"                PASS    "$(V "$PASS_JSON")"
check "one fence around it"         PASS    "$(V $'```json\n'"$PASS_JSON"$'\n```')"
check "warning only"                PASS    "$(V '{"verdict":"PASS","issues":[{"classification":"WARNING","severity":"medium","description":"x"}]}')"
check "PASS next to high"           FAIL    "$(V '{"verdict":"PASS","issues":[{"classification":"WARNING","severity":"high","description":"x"}]}')"
check "high without classification" FAIL    "$(V '{"verdict":"PASS","issues":[{"severity":"high","description":"x"}]}')"
check "no classification"           UNKNOWN "$(V '{"verdict":"PASS","issues":[{"severity":"low","description":"x"}]}')"
check "unknown classification"      UNKNOWN "$(V '{"verdict":"PASS","issues":[{"classification":"maybe","description":"x"}]}')"
check "text before the object"      UNKNOWN "$(V "The diff is empty, so I cannot review it. Required format: $PASS_JSON")"
check "text after the object"       UNKNOWN "$(V "$PASS_JSON but I did not read everything")"
check "two objects"                 UNKNOWN "$(V "$PASS_JSON"$'\n'"$PASS_JSON")"
check "plain word"                  UNKNOWN "$(V 'PASS')"
check "unfinished review"           UNKNOWN "$(V 'I could not finish the review; some tests may pass')"
check "both words"                  UNKNOWN "$(V 'Output verdict: PASS or FAIL. I ran out of context.')"
check "no issues list"              UNKNOWN "$(V '{"verdict":"PASS"}')"
check "issues are not objects"      UNKNOWN "$(V '{"verdict":"PASS","issues":["maybe"]}')"
check "an array"                    UNKNOWN "$(V "[$PASS_JSON]")"
check "PASS next to BLOCKING"       FAIL    "$(V '{"verdict":"PASS","issues":[{"classification":"BLOCKING","description":"sql injection"}]}')"
check "PASS next to critical"       FAIL    "$(V '{"verdict":"PASS","issues":[{"severity":"critical","description":"sql injection"}]}')"
check "PASS next to blockers"       FAIL    "$(V '{"verdict":"PASS","issues":[],"blockers":[{"rule":"G3"}]}')"
# Only codex.sh can say that a critical finding is unverified; a model that writes the same is not believed.
UNVERIFIED='{"verdict":"PASS","issues":[{"classification":"WARNING","severity":"critical","evidence":"unverified"}]}'
check "a model calls it unverified" FAIL    "$(V "$UNVERIFIED")"
check "a model names the judge"     FAIL    "$(V "${UNVERIFIED%\}},\"verdict_by\":\"telar\"}")"
jq -nc --arg rl "$UNVERIFIED" '{raw_log:$rl, verdict_by:"telar"}' > "$TMP/telar.json"
check "Telar calls it unverified"   PASS    "$(bash "$DISP" parse-verdict "$TMP/telar.json" | jq -r '.verdict')"
check "FAIL inside a text"          FAIL    "$(V 'Here is it: {"verdict":"FAIL","issues":[{"rule":"G3"}]} bye')"
check "FAIL after a PASS example"   FAIL    "$(V "Format: $PASS_JSON. Mine: {\"verdict\":\"FAIL\",\"issues\":[]}")"
check "FAIL as text"                FAIL    "$(V '**Verdict:** FAIL')"

jq -nc '{raw_log:"{\"verdict\":\"PASS\",\"issues\":[]}", error_type:"timeout"}' > "$TMP/failed.json"
OUT=$(bash "$DISP" parse-verdict "$TMP/failed.json")
check "a failed run has no verdict" "UNKNOWN timeout" "$(echo "$OUT" | jq -r '.verdict + " " + .error_type')"

# --- base and warnings are always there ---
keys() { bash "$DISP" parse-verdict "$1" | jq -c '[.base, .warnings]'; }
check "an old envelope"             '[null,[]]'     "$(keys "$TMP/v.json")"
check "a failed run"                '[null,[]]'     "$(keys "$TMP/failed.json")"
jq -nc --arg rl "$PASS_JSON" '{raw_log:$rl, base:"abc", warnings:["w"]}' > "$TMP/based.json"
check "from the envelope"           '["abc",["w"]]' "$(keys "$TMP/based.json")"
jq -nc --arg rl '{"verdict":"PASS","issues":[],"warnings":["t"]}' '{raw_log:$rl, base:"abc", verdict_by:"telar"}' > "$TMP/shared.json"
check "from the shared review"      '["abc",["t"]]' "$(keys "$TMP/shared.json")"
echo 'no json' > "$TMP/broken.json"
check "an unreadable envelope"      '[null,[]]'     "$(keys "$TMP/broken.json")"

echo "parse-verdict: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
