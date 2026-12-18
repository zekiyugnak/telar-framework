---
name: "orchestration-external-tools"
description: "**Phase β (this sub-spec):** infrastructure ports + dispatcher implementation. NOT auto-invoked anywhere. Default config has `adapters.*.enabled: false`. To activate, see \"Who may run\" below."
source_type: "orchestration"
source_file: "skills/orchestration/external-tools/SKILL.md"
---

# orchestration-external-tools

Migrated from `skills/orchestration/external-tools/SKILL.md`.

## Codex packaging notes

- Claude/Telar source files remain the source of truth; this file is the generated Codex adapter.
- Skill-local support files from the original Telar skill, such as `references/...` or `workflow/...`, are packaged beside this `SKILL.md`.
- Repo-root references from the original Telar file, such as `agents/...`, `commands/...`, `scripts/...`, `resources/...`, `rules/...`, `hooks/...`, or `templates/...`, are packaged at this plugin root.
- The original Telar orchestration source (`skills/orchestration/...`) and the vendored third-party source (`skills/third-party/...`) are packaged under `source/skills/...` for exact-reference lookups; all other Telar skills exist here only as the generated adapters under the plugin-root `skills/` directory.
- Resolve plugin-root paths from this generated skill directory via `../..` when reading support files or running packaged scripts.
- **Codex subagent gate — probe, then use or degrade (fail-closed; never fake).** Claude `Task()` calls map to Codex subagent spawns. Before EVERY multi-reviewer gate: (1) PROBE whether the current Codex surface exposes an agent-spawn tool. (2) If YES → spawn the resolver-selected reviewers as fresh, parallel Codex agent roles; preserve each role, its own rubric, and the freshness rule (no reviewer sees another's verdict or a prior iteration), then close each subagent handle before the next iteration so long runs do not exhaust the local subagent thread limit. (3) If NO → emit a literal `DEGRADED: full multi-reviewer gate unavailable on this Codex surface` line and STOP the gate. Recommend re-running on a Claude Code host or a Codex build that exposes subagent spawning. NEVER substitute a single inline self-review for the independent multi-reviewer gate, and never silently continue as if the gate passed.
- **Stack-aware roster (parity with the Claude path).** Derive the reviewer roster from `scripts/tl-telar-reviewer-roster.js` (packaged at this plugin root) against the WU `file_scope` — do NOT hardcode a mobile roster. It returns the domain-correct Security/BackendCorrectness/FrontendUX/Accessibility/Performance reviewers, each with its own rubric path, for mobile, web, backend-data, and rust changes alike.
- Treat Claude `Workflow` tool references as unavailable in Codex unless an explicit equivalent tool is present. Use the documented prose fallback path by default.
- Treat `TL_TELAR_ORCHESTRATED=1` as a workflow mode marker in Codex. Do not require a literal Claude slash command to set it.
- Do not pass scheduler `--isolate` merely because Codex is running. Use `--isolate` only after a concrete Codex worktree isolation and merge-back mechanism has been verified for the run; otherwise keep disjoint file-scope serialization.


# External Tools (Phase β)

## Trigger condition (binding)

This skill is loaded only via:

1. `/tl-telar:external-tools-health` (sets TL_TELAR_ORCHESTRATED=1).
2. The `orchestrator` agent when adapter delegation is requested AND `.tl-telar/external-tools.yaml` has `adapters.*.enabled: true` AND health passes.
3. Explicit user request.

This skill is NEVER auto-triggered from legacy mobile commands. Adapters are opt-in.

## Maturity statement

**Phase β (this sub-spec):** infrastructure ports + dispatcher implementation. NOT auto-invoked anywhere. Default config has `adapters.*.enabled: false`. To activate, see "Who may run" below.

**Phase γ (sub-spec 8):** cross-model adversarial review wires this skill into orchestrated-execution Phase 3. Until then, Phase 3 continues to spawn Claude-only Task() reviewers.

## Who may run (binding)

`adapters.<tool>.enabled: true` in `.tl-telar/external-tools.yaml` is needed but never enough, because the repository can provide that file. `enabled: false` always wins.

| Tool and task | Way | What the owner also sets |
|---|---|---|
| `codex` review | Telar's shared runner: Codex App Server, ChatGPT subscription | `~/.telar/models.json`: `{"providers":{"codex":{"enabled":true}}}` and `<project>/.tl-telar/models.json`: `{"allow":{"codex":["read"]}}` |
| `gemini` review | the shared runner: Antigravity CLI (`agy`), Google account | the same two, for `gemini` |
| `codex` implement | not supported: `implement_not_supported`, Claude does it | — |
| `kimi` | the Kimi CLI with its own login | the same two, plus `"route":"subscription"` in the user file, because Telar cannot check it; `"write"` for implement |
| `claude` (non-Claude host) | the `claude` CLI, only when `claude auth status` shows a claude.ai subscription and `/usage` shows that usage credits cannot pay: credits that are on or unknown stop it with `paid_route_blocked`, and so does Fable or no model when the account does not say that credits are off. `health` only checks the sign-in. A review runs in an empty directory, implement in the worktree | nothing, but git must ignore the YAML. No project permission is needed, because Claude is the fixed base of Telar |
| `gemini` implement | **paid by use with an API key** | `"enabled":true,"paidRouteOptIn":true` for `gemini` in the user file, the project permission `"write"`, and an explicit `--tool`; git must ignore the YAML, because it holds the budget and the prices |
| every `type: compat` | **paid by use with an API key** | the same for this one tool, plus `"baseUrl"` and `"authEnvVar"` in the user file, exactly equal to `base_url` and `auth_env_var` in the YAML; `baseUrl` must be https and hold no user name or password |

Rules that hold everywhere:

- **No API key reaches a child process**, except the one key of a tool that the owner opted in, and only that tool gets it. The project file cannot opt in.
- **Nothing falls back to a paid API.** `--tool auto` skips paid tools even after the opt-in, and `health` marks them with `paid: true`: ask the owner before you dispatch to one. A refusal carries `fallback: "claude"`: the native Claude of the session does the work.
- **A tool that writes code is not fenced in.** It runs in the worktree, but Gemini runs with `--yolo` and Claude, Kimi and compat tools without approvals as well: with an absolute path they can still write anywhere that the user can. Check the main checkout when a result looks incomplete.
- **Prefer `GEMINI_API_KEY` for Gemini implement.** Its address is fixed. With `GOOGLE_APPLICATION_CREDENTIALS` the region is part of the host name, and the CLI can take the region from a `.env` near the project, so use that only in a project whose `.env` the owner trusts.
- **compat implement stops with `project_settings_conflict`** when `.claude/settings.json` or `settings.local.json` of the worktree sets an `ANTHROPIC_*` variable or `apiKeyHelper` (or cannot be read), because the key could then go to another address. The message names the file and the setting, not the value.
- Never set these switches for the user and never suggest an opt-in as a way around a failed subscription run. Show the message; the owner decides.

## Architecture (two layers)

### Layer A — adapters

Located at `skills/orchestration/external-tools/adapters/`:

- `_common.sh` — shared helpers (worktree mgmt, secure tmp, JSON envelope emitter, classify_error). Vendored from upstream (see THIRD_PARTY_NOTICES.md); do not change it.
- `_telar.sh` — what Telar's own adapters share: keeps keys from child processes, asks for the owner's settings when an adapter is started directly, and prepares the review prompt with `scripts/tl-telar-external-review.js`.
- `codex.sh` — bridge from the adapter contract to the shared runner (health, review). Turns its findings into a verdict.
- `gemini.sh` — health and review over the same bridge; implement over the Gemini CLI (paid, opt-in).
- `kimi.sh`, `claude.sh` — the native CLIs with their own subscription login.
- `compat.sh` — generic adapter for ANY Anthropic-compatible provider (paid, opt-in). Drives the `claude` CLI headless with a swapped endpoint (`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`), so the full agentic harness runs on a non-Claude model (e.g. Kimi K3). Selected by `adapters.<name>.type: compat`.

### Layer B — dispatcher (new)

Located at `scripts/tl-telar-external-tools.sh`:

- Real YAML config parsing via `yq` or `python3 -c "import yaml"` fallback
- Real health-check protocol (no LLM-judges-status anti-pattern)
- **Config-driven routing**: the valid tool set is the `adapters.*` keys (no hardcoded `codex|gemini`); `--tool auto` walks `routing.escalation_order`, picking the first adapter that is enabled, allowed by the owner's settings, healthy and not paid by use.
- **Role resolution** (`resolve-role`): maps a pipeline role (`architect|moderator|developer|reviewer|tester`) to its model(s) + execution path via `routing.roles` + `routing.models_registry`. Fail-closed on undefined role / unregistered model.
- Real budget ledger (`.tl-telar/context/external-tools-budget.jsonl`) with per-task + per-session circuit breakers for tools that are paid by use. Their pricing is per-adapter (`adapters.*.pricing`); an unknown/undeclared price, or a run without token counts (failed, timed out), is recorded at the conservative per-task cap at least, never silently $0. Before a paid program starts, the per-task cap is reserved as a ledger line with `exit_code: null`; a second line with the same `id` then holds the real amount, and for every `id` the last line counts. So a killed call keeps counting with the cap for the hour of its session, and parallel calls cannot pass the limit together. Without a reservation there is no call. A limit that is not a plain number or a ledger line that cannot be read stops the call, too. A subscription run is recorded with $0; its limit is the quota reserve in `~/.telar/models.json`.
- Real verdict parser (extract PASS/FAIL + issues[] from adapter raw_log for review-mode invocations)

## CLI surface

```bash
scripts/tl-telar-external-tools.sh dispatch --task implement --tool auto|<adapter> --worktree <path> --prompt-file <path>
scripts/tl-telar-external-tools.sh dispatch --task review --tool auto|<adapter> --worktree <path> --rubric-file <path> --spec-file <path> \
  [--base <commit>] [--paths <path>]... [--risk-tier trivial|standard|critical]
scripts/tl-telar-external-tools.sh health
scripts/tl-telar-external-tools.sh budget-status
scripts/tl-telar-external-tools.sh parse-verdict <envelope-file>
scripts/tl-telar-external-tools.sh resolve-role <architect|moderator|developer|reviewer|tester>
```

- `--base` is the commit where the WU started; the review covers everything since then, committed or not, including new files. Without it only uncommitted work is reviewed, and a clean working tree is an `input_error`. The envelope and `parse-verdict` name the commit in `base`, and `warnings` says when commits of the WU may be missing from the review: without `--base`, or when `--base` is the current commit and only untracked files are left. If the file with the start commit is missing, do not guess; ask the owner.
- `--paths` limits a review to these files or directories (no glob patterns). Pass every entry of the WU's `file_scope`; otherwise the reviewer also sees the uncommitted work of other WUs. An entry that matches no file is an `input_error`.
- Every review gets the same checks before anything is sent: a secret file or key in the change or behind `--spec-file` stops it (`secret_blocked`), staged content that differs from the working file is an `input_error`, and a file that cannot be shown, such as a binary one, gives `review_incomplete`.
- `--risk-tier critical` lets a Codex or Gemini review use the part of the quota that is kept for risky work.
- A Codex or Gemini review accepts only Telar's rubrics below `resources/rubrics/`. Git must ignore `.tl-telar/runs/` and `.tl-telar/temp/` (`/tl-telar:setup-orchestration` adds both).
- The model in the YAML only names a family for Codex and Gemini: `gpt-5.6-sol` means Sol, in the newest version that the account offers.

Exit codes of `dispatch`: 0 done, 1 the run failed (the envelope says why), 2 wrong arguments or no tool for `auto`, 3 budget cap, 4 missing dependency, 5 the tool may not run or is not ready.

## Model selection & roles (config-first, opt-in override)

Model selection is **config-first**: `routing.roles` in `.tl-telar/external-tools.yaml` is the single source of truth for which model plays each pipeline role, and `routing.models_registry` says how each model runs (native Claude tier vs an external adapter). Consumers NEVER hardcode a model — they call `resolve-role <role>` and use the result.

- **Curated defaults ship** (architect/moderator→Fable 5, developer→Opus 4.8, reviewer→Opus 4.8 + GPT-5.6 Sol, tester→Opus 4.8), so a new project gets a sensible roster with zero choices.
- **Headless / `resume` runs never prompt** — they read `routing.roles` as-is. Deterministic and reproducible.
- **Interactive `/tl-telar:orchestrate` MAY offer an opt-in override menu**: present the resolved role→model roster and let the user reassign a role for this project; the choice is written back into `routing.roles` in `.tl-telar/external-tools.yaml` (so it persists and stays the single source of truth). This is a convenience over the config, never a required step, and never runs unattended.
- **Onboarding a new model** = add a `routing.models_registry` entry (+ an `adapters.<tool>` block if external) and reference it from a role. No dispatcher or skill code changes. The owner's settings from "Who may run" still apply.
- **Health-based fallback** (`routing.fallback_by_health: true`): a role whose adapter is unhealthy falls to its `escalation` list. Skip every entry there that is paid by use; without another one, native Claude takes the role.

## Adapter envelope (Layer A output)

Adapters emit a uniform JSON envelope (defined upstream; preserved here):

```json
{
  "schema_version": "1",
  "tool": "codex|gemini",
  "command": "implement|review",
  "model": "gpt-5.3-codex",
  "attempt": 1,
  "exit_code": 0,
  "branch": "external/codex/task-42",
  "git_sha": "abc123",
  "base": "def456",
  "files_changed": ["src/foo.ts"],
  "diff_stats": {"additions": 42, "deletions": 7},
  "duration_seconds": 87,
  "cost": {"input_tokens": 12340, "output_tokens": 2110},
  "raw_log": "<full stdout>",
  "error_type": null
}
```

Cost is **tokens only** (no USD field). Layer B converts it for tools that are paid by use. `base` and `warnings` are only there for a review (Codex and Gemini keep the warnings in `raw_log`), and `verdict_by: "telar"` only when `codex.sh` made the verdict. A refusal before anything was started is shorter: `{"error_type","tool","detail","fallback"}`.

**Verdict of a Kimi, Claude or compat review.** The model gives it itself. `parse-verdict` accepts a PASS only when the whole answer is one JSON object with `verdict` and `issues`, and every issue has `classification` (`BLOCKING` or `WARNING`); a BLOCKING, critical or high finding next to it makes it FAIL. Any other text gives FAIL or UNKNOWN, never PASS.

Kimi reads the request itself from a file. The file therefore has a line with a random code after every part and at its end, and Kimi must return all codes in `read_markers`; a missing one gives `review_incomplete`. This catches a reading that was cut off. It does not prove that Kimi read the rest, because it could also search for the codes.

**Verdict of a Codex or Gemini review.** The shared runner reports findings and gives no verdict, so `codex.sh` makes it:

- **FAIL**: at least one `critical` or `high` finding whose quote really is at the reported line.
- **PASS**: a finished review of everything that was asked for, without such a finding. All other findings stay in `issues` as `WARNING`. A `critical` one that could not be verified is among them, so read them.
- **Not done**: everything else, with `error_type` set. `review_incomplete` means that the reviewer could not see a changed file of the WU, for example a binary one. `parse-verdict` answers `UNKNOWN` with the same `error_type`. This is never a PASS and says nothing about the change.

## Cross-model review matrix (Phase γ; encoded in YAML config but not yet wired)

```yaml
cross_model_review:
  enabled: false
  matrix:
    codex: ["gemini", "claude"]
    gemini: ["codex", "claude"]
    claude: ["codex", "kimi"]
    kimi: ["codex", "claude"]
```

The "developer cannot be reviewer" rule (the WU's developer is its writer). The cross-model review logic reads this matrix and routes Phase 3 reviewers accordingly.

## Anti-patterns

1. **A second way to a provider.** Codex and Gemini reviews go through the shared runner, which checks sign-in, plan, quota and secrets. Do not call their CLIs here, and do not hand an API key to a tool outside the opt-in above.
2. **LLM parsing the YAML.** The dispatcher uses `yq` or `python3 yaml`. LLMs parsing config is the anti-pattern this sub-spec fixes.
3. **Soft budget caps.** If the preflight says `cost_limit_exceeded`, the dispatcher MUST NOT invoke the adapter. Falling back to Claude (Task() spawn) is correct; ignoring the cap is not.
4. **Auto-enabling adapters on setup.** `/tl-telar:setup-orchestration` copies the YAML template with `enabled: false`. User opts in explicitly.
5. **Cross-model review in Phase β.** Sub-spec 7 does NOT wire cross-model into Phase 3. The matrix is encoded for sub-spec 8 to consume; Phase 3 continues to use Claude-only Task() spawns.

## Tests / conformance

Run `node scripts/validate-skills.js` (orchestration-namespace checks), `node --test tests/workflow/external-tools-access.test.js` and the `tests/workflow/external-tools-*.test.sh` files. They use stand-ins; no provider is called.
