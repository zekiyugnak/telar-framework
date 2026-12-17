#!/bin/bash
# codex.sh — Codex adapter for external-tools: a thin bridge to Telar's shared model runner.
#
# Command line and JSON envelope follow dsifry/metaswarm (MIT, (c) 2026 Dave Sifry). See THIRD_PARTY_NOTICES.md.
#
# Reviews go through scripts/tl-telar-model-review.js: Codex App Server, ChatGPT subscription only,
# and only with the owner's settings (~/.telar/models.json and <project>/.tl-telar/models.json).
# No API key is used or handed on. Codex does not write code here.
#
# gemini.sh sources this file, because its reviews take the same way.
#
# Usage:
#   codex.sh health   [--worktree <path>] [--model <name>] [--reasoning-effort E]
#   codex.sh review   --worktree <path> --rubric-file <path> --spec-file <path> [--base <commit>] [--paths <path>]...
#                     [--risk-tier trivial|standard|critical] [--model M] [--reasoning-effort E] [--attempt N] [--timeout S]

set -euo pipefail

BRIDGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$BRIDGE_DIR/_common.sh"
source "$BRIDGE_DIR/_telar.sh"

TOOL_NAME="codex"

# Runs the bridge program below with a minimal environment. Arguments: <mode> <mode arguments...>
run_bridge() {
  local name host="${TL_TELAR_HOST:-}" keep=()
  if [[ -z "$host" ]]; then
    host=$(CLAUDE_PROJECT_DIR="$2" bash "$TELAR_SCRIPTS/tl-telar-external-tools.sh" resolve-host) || return 1
  fi
  for name in HOME PATH USER LOGNAME SHELL TMPDIR LANG LC_ALL LC_CTYPE TERM SSL_CERT_FILE SSL_CERT_DIR CODEX_HOME; do
    if [[ -n "${!name:-}" ]]; then keep+=("$name=${!name}"); fi
  done
  env -i "${keep[@]}" node - "$TELAR_SCRIPTS" "$TOOL_NAME" "$host" "$@" <<'EOF'
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const [scripts, tool, host, mode, worktree, requestedModel, ...rest] = process.argv.slice(2);
if (host === tool || host === 'pi') {
  const error_type = host === 'pi' ? 'external_dispatch_disabled' : 'same_host';
  const detail = 'Use the host-native model instead of launching an external CLI.';
  console.log(JSON.stringify({ tool, host, error_type, detail, ...(mode === 'health' && { status: 'unavailable', auth_valid: false }) }));
  process.exit(mode === 'health' ? 0 : 1);
}
const load = (name) => require(path.join(scripts, name));
const { git, gitRoot, requireLocal, inputError } = load('tl-telar-review-package.js');
const { loadModels, resolveRole, providerProblem } = load('tl-telar-models.js');
const { probeProvider, installedProgram, resolveModel } = load('tl-telar-model-run.js');
const { openReview, readNamedText } = load('tl-telar-external-review.js');
const { families, providers } = load('../resources/models/catalog.json');

const MAX_TIMEOUT_SEC = 540; // the limit of the shared review
const TEMP_DIR = '.tl-telar/temp';
const RISKS = { trivial: 'small', standard: 'normal', critical: 'risky' };
const FIXES = {
  auth: { codex: 'run `codex login` and choose the ChatGPT sign-in', gemini: 'start ~/.local/bin/agy once and sign in with the Google account' }[tool],
  unavailable: `check that the program is installed, or set providers.${tool}.program in ~/.telar/models.json`,
};
const asProblem = (error) => ({ errorClass: error.errorClass ?? 'unavailable', message: error.message });

/** The configured model as a family of this provider. The account's newest version of it is used, so a version number is ignored. */
function chooseFamily(models) {
  const known = Object.keys(families).filter((name) => families[name].provider === tool);
  const asked = known.find((name) => name === requestedModel || new RegExp(families[name].pattern).test(requestedModel));
  const family = asked ?? resolveRole(models, 'reviewer').candidates.find(({ provider }) => provider === tool)?.family ?? known[0];
  const ignored = requestedModel && !asked;
  return { family, notes: ignored ? [`adapters.${tool}.model "${requestedModel}" is not a family that Telar knows for ${tool}; ${family} is used`] : [] };
}

/** Both are needed inside the repository and must never become part of the change under review. */
function checkLocalState(root) {
  for (const dir of ['.tl-telar/runs', TEMP_DIR]) {
    try { requireLocal(root, `${dir}/x`); }
    catch { throw inputError(`git must ignore ${dir}/; add this line to .gitignore: ${dir}/`); }
  }
}

/** probeProvider keeps the efforts of the models to itself, so this listens to the preflight that it makes. */
function listenToPreflight() {
  const { prototype } = load(`providers/${providers[tool].adapter}.js`);
  const { preflight } = prototype;
  const heard = { models: [] };
  prototype.preflight = async function listen() {
    const answer = await preflight.call(this);
    heard.models = answer.models;
    return answer;
  };
  return heard;
}

/** Why a review with this effort would stop, although everything else is ready; undefined when it would not. */
function effortProblem(offered, models, family, requested) {
  const effort = requested || resolveRole(models, 'reviewer', { choice: { family } }).candidates[0].effort;
  const resolve = (value) => resolveModel(offered, { family: { ...families[family], name: family }, effort: value });
  try { resolve(effort); return undefined; }
  catch (error) {
    const works = (value) => { try { return Boolean(resolve(value)); } catch { return false; } };
    const efforts = [...new Set(offered.flatMap((model) => model.efforts))].filter(works);
    return { ...asProblem(error), fix: efforts.length ? `set adapters.${tool}.reasoning_effort in .tl-telar/external-tools.yaml to one of: ${efforts.join(', ')}` : `set adapters.${tool}.model to a family that the account offers` };
  }
}

async function health() {
  const [effort] = rest;
  let root = null;
  try { root = gitRoot(worktree); } catch { /* without a repository there is no project permission */ }
  const models = loadModels(root);
  const { family, notes } = chooseFamily(models);
  let problem = providerProblem(models, tool, 'read');
  let seen = {};
  try { if (!problem) checkLocalState(root); } catch (error) { problem = asProblem(error); }
  if (!problem) {
    const heard = listenToPreflight();
    seen = await probeProvider(tool, models, { command: installedProgram });
    problem = seen.problem ?? effortProblem(heard.models, models, family, effort);
  }
  const { reservePercent } = models.providers[tool];
  const used = Math.max(0, ...(seen.quota?.windows ?? []).map(({ usedPercent }) => usedPercent).filter(Number.isFinite));
  if (!problem && used >= reservePercent) notes.push(`${used}% of the quota is used; from ${reservePercent}% on only critical work units are reviewed`);
  if (seen.unproven) notes.push(seen.unproven);
  const warnings = [...models.warnings, ...notes];
  return {
    tool, status: problem ? 'unavailable' : 'ready', version: 'n/a', auth_valid: Boolean(seen.plan), model: seen.models?.[family] ?? family,
    ...(seen.plan && { plan: seen.plan }),
    ...(problem && { reason: `${problem.errorClass}: ${problem.message}`, fix: problem.fix ?? FIXES[problem.errorClass] ?? problem.message }),
    ...(warnings.length && { warnings }),
  };
}

/** The shared review accepts only the rubrics that Telar ships, named from the plugin root. */
function rubricName(file) {
  const plugin = fs.realpathSync(path.dirname(scripts));
  const found = [path.resolve(plugin, file), path.resolve(file)].find((name) => fs.existsSync(name));
  const name = found && path.relative(plugin, fs.realpathSync(found)).split(path.sep).join('/');
  if (!name?.startsWith('resources/rubrics/')) throw inputError(`--rubric-file must be one of Telar's rubrics below resources/rubrics/: ${file}`);
  return name;
}

const describe = ({ file, line, quote, problem, trigger_scenario: scenario, severity, confidence, evidence }) => ({
  file, line, classification: evidence === 'quoted' && ['critical', 'high'].includes(severity) ? 'BLOCKING' : 'WARNING',
  description: `${problem} ${scenario}`, severity, confidence, evidence, quote,
});

/**
 * The shared review reports findings and no verdict, so the verdict is made here: FAIL for a critical or high
 * finding whose quote really is at that line, PASS for a finished review of everything that was asked for.
 * Anything else is a review that was not done, which is never a PASS.
 */
function judge(result) {
  const issues = (result.findings ?? []).map(describe);
  if (result.status !== 'ok') return { errorType: result.errorClass ?? 'turn_failed', issues, summary: result.error };
  const blocking = issues.filter(({ classification }) => classification === 'BLOCKING').length;
  if (blocking) return { verdict: 'FAIL', issues, summary: `${blocking} verified critical or high finding(s)` };
  const unseen = [...result.omitted, ...result.notReviewed];
  if (unseen.length) return { errorType: 'review_incomplete', issues, summary: `the reviewer could not see: ${unseen.map((entry) => `${entry.path} (${entry.reason})`).join(', ')}` };
  return { verdict: 'PASS', issues, summary: issues.length ? 'no verified critical or high finding; read the warnings' : 'nothing reported' };
}

async function review() {
  const [rubricFile, specFile, attempt, timeout, effort, riskTier, requestedBase, ...requestedPaths] = rest;
  const started = Date.now();
  let root;
  let temp;
  let result;
  let base = null;
  let notes = [];
  let family = null;
  try {
    root = gitRoot(worktree);
    checkLocalState(root);
    if (!Object.hasOwn(RISKS, riskTier)) throw inputError(`--risk-tier must be one of: ${Object.keys(RISKS).join(', ')}`);
    ({ family, notes } = chooseFamily(loadModels(root)));
    const rubrics = [rubricName(rubricFile)];
    const change = openReview(root, { base: requestedBase, paths: requestedPaths });
    const { paths } = change;
    ({ base } = change);
    notes.push(...change.warnings);
    // The spec may be anywhere, but the shared review reads it from the repository. So the text that was checked is copied there.
    const spec = readNamedText(root, specFile, 'the spec');
    fs.mkdirSync(path.join(root, TEMP_DIR), { recursive: true });
    temp = fs.mkdtempSync(path.join(root, TEMP_DIR, 'spec-'));
    const intent = path.join(temp, 'spec.md');
    fs.writeFileSync(intent, spec, { mode: 0o600 });
    result = await load('tl-telar-model-review.js').review({
      // The legacy dispatcher also knows a Gemini host, already guarded from starting its own tool above.
      cwd: root, host: host === 'gemini' ? 'claude' : host, base, intent: path.relative(root, intent), risk: RISKS[riskTier], family, effort: effort || undefined,
      paths, rubrics, timeout: Math.min(Number(timeout), MAX_TIMEOUT_SEC),
    }, { command: installedProgram });
  } catch (error) { result = { status: 'error', ...asProblem(error), error: error.message }; }
  finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }

  const { errorType = null, verdict, issues, summary } = judge(result);
  const inGit = (...args) => { try { return git(root, args).trim(); } catch { return ''; } };
  return {
    schema_version: '1', tool, command: 'review', model: result.model?.resolved ?? family ?? 'unknown', attempt: Number(attempt) || 1,
    exit_code: errorType ? (errorType === 'timeout' ? 124 : 1) : 0,
    branch: root ? inGit('rev-parse', '--abbrev-ref', 'HEAD') : '', git_sha: root ? inGit('rev-parse', 'HEAD') : '', base,
    files_changed: [], diff_stats: { additions: 0, deletions: 0 }, duration_seconds: Math.round((Date.now() - started) / 1000),
    cost: { input_tokens: result.tokens?.input ?? 0, output_tokens: result.tokens?.output ?? 0 },
    // parse-verdict reads the verdict from here. Without one, error_type says why the review was not done.
    // verdict_by tells it that Telar and not a model wrote the log, so that "unverified" in it can be believed.
    verdict_by: 'telar',
    raw_log: JSON.stringify({
      ...(verdict ? { verdict } : { not_done: errorType }), issues, summary, run_id: result.runId ?? null,
      not_requested: result.notRequested ?? [], warnings: [...notes, ...(result.warnings ?? [])], ...(result.fallback && { fallback: result.fallback }),
    }),
    error_type: errorType,
  };
}

(mode === 'health' ? health() : review()).then((answer) => {
  process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  if (answer.exit_code) process.exitCode = 1;
});
EOF
}

# ===========================================================================
# health — can this project get a review from this provider, and if not, what is missing
# ===========================================================================
bridge_health() {
  parse_args "$@"
  local answer
  answer="$(run_bridge health "${XT_WORKTREE:-$PWD}" "$XT_MODEL" "$XT_REASONING_EFFORT" 2>/dev/null)" || true
  if [[ -z "$answer" ]]; then
    answer="{\"tool\":\"$TOOL_NAME\",\"status\":\"unavailable\",\"version\":\"n/a\",\"auth_valid\":false,\"model\":\"unknown\",\"reason\":\"unavailable: the shared runner did not start\",\"fix\":\"check that node is installed\"}"
  fi
  printf '%s\n' "$answer"
}

# ===========================================================================
# review — read-only review of the change in a worktree
# ===========================================================================
bridge_review() {
  parse_args "$@"
  local prev="" arg risk_tier="standard" base="" paths=()
  for arg in "$@"; do
    case "$prev" in
      --base) base="$arg" ;;
      --paths) paths+=("$arg") ;;
      --risk-tier) risk_tier="$arg" ;;
    esac
    prev="$arg"
  done

  [[ -n "$XT_WORKTREE" ]]    || { printf 'Error: --worktree is required for review\n' >&2; return 1; }
  [[ -n "$XT_RUBRIC_FILE" ]] || { printf 'Error: --rubric-file is required for review\n' >&2; return 1; }
  [[ -n "$XT_SPEC_FILE" ]]   || { printf 'Error: --spec-file is required for review\n' >&2; return 1; }
  [[ -d "$XT_WORKTREE" ]]    || { printf 'Error: worktree directory does not exist: %s\n' "$XT_WORKTREE" >&2; return 1; }
  [[ -f "$XT_SPEC_FILE" ]]   || { printf 'Error: spec file does not exist: %s\n' "$XT_SPEC_FILE" >&2; return 1; }

  local tmp_dir envelope exit_code=0
  tmp_dir="$(create_secure_tmp)"
  envelope="$(run_bridge review "$XT_WORKTREE" "$XT_MODEL" "$XT_RUBRIC_FILE" "$XT_SPEC_FILE" "$XT_ATTEMPT" "$XT_TIMEOUT" \
    "$XT_REASONING_EFFORT" "$risk_tier" "$base" ${paths[@]+"${paths[@]}"} 2>"$tmp_dir/stderr.log")" || exit_code=$?
  if [[ -z "$envelope" ]]; then
    [[ "$exit_code" -ne 0 ]] || exit_code=1
    envelope="$(emit_error "$TOOL_NAME" "review" "unknown" "$XT_ATTEMPT" "$exit_code" "$tmp_dir/stderr.log" 0)"
  fi
  rm -rf "$tmp_dir"
  log_session "$envelope"
  printf '%s\n' "$envelope"
  [[ "$exit_code" -eq 0 ]] || return 1
}

# ===========================================================================
# Command dispatch (skipped when gemini.sh or a test sources this file)
# ===========================================================================
if [[ "${BASH_SOURCE[0]}" != "${0}" ]]; then
  return 0
fi

command="${1:-}"
shift || true

case "$command" in
  health) bridge_health "$@" ;;
  review) bridge_review "$@" ;;
  implement)
    printf '{"error_type":"implement_not_supported","tool":"codex","detail":"Codex does not write code through external-tools; let Claude implement this work unit","fallback":"claude"}\n'
    exit 1
    ;;
  *)
    cat >&2 <<USAGE
Usage: $(basename "$0") <health|review> [options]

Codex review through Telar's shared runner (App Server, ChatGPT subscription, no API key).
  --worktree <path>       Git worktree with the change (required for review)
  --rubric-file <path>    One of Telar's rubrics below resources/rubrics/ (required for review)
  --spec-file <path>      What the change is for (required for review)
  --base <commit>         Where the change started; without it only uncommitted work can be reviewed
  --paths <path>          Review only this file or directory of the repository; repeatable
  --risk-tier <tier>      trivial, standard (default) or critical; critical may use the quota reserve
  --model <name>          Model family or a versioned name of it; the newest version of the family is used
  --reasoning-effort <e>  Default: the effort that the settings give the family
  --timeout <seconds>     Default 300, at most 540; --attempt <N>
USAGE
    exit 1
    ;;
esac
