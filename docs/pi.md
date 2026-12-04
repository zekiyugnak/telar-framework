# Telar v0.19.0 for Pi

Telar uses Pi's own **Codex** (`openai-codex`) and **Gemini** (`google` or `google-vertex`, `gemini-*`) models. It does not use Claude, `codex exec`, Gemini CLI, or other external model runners. This is a policy for Telar commands, not a restriction on unrelated Pi packages or commands.

## Install from GitHub

With [Pi](https://pi.dev/) 1.8.0 or later, choose one channel:

```bash
# Stable release (pinned)
pi install git:github.com/zekiyugnak/telar-framework@v0.19.0

# Development (after Pi support lands in develop)
pi install git:github.com/zekiyugnak/telar-framework@develop
```

Install one channel at a time. To follow a newer release, install its tagged GitHub ref. For the development channel, run `pi update --extensions` to fetch updates. Run `pi list` to see the configured source.

Open a new Pi session from the Git root of your project (or run `/reload`) and check `/telar-status`. Configure your Codex and Gemini authentication in Pi and select a supported model with `/model`. Telar does not share credentials with Claude Code or Codex CLI.

| Command | Behavior |
| --- | --- |
| `/telar-status` | Reports the current model policy and the presence of `.tl-telar/knowledge/` and the active plan file. |
| `/telar-prime` | Displays local Telar knowledge without starting a model turn or injecting it into the conversation. Requires Bash and `jq` when a knowledge base exists. |
| `/telar-okf <task>` | Loads the canonical OKF authoring guidance explicitly and starts a turn using the selected Pi-native Codex or Gemini model. Other models are rejected without fallback. |
| `/telar-review-plan [--iteration 1\|2\|3] <plan.md>` | Reviews a specific project-relative Markdown plan with three independent native model requests. |
| `/telar-orchestrate <request>` | Drafts, reviews, and executes a scoped implementation plan. |
| `/telar-resume` | Resumes a paused Pi run from its persisted phase. |

Status and prime are local and read-only. There are no startup hooks or writes to `.tl-telar/` on installation. Commands use the current working directory, so run Pi at the project root.

## Standalone plan review

```text
/telar-review-plan docs/PLAN.md
/telar-review-plan --iteration 2 docs/PLAN.md
```

Run this in an interactive or RPC session. The file (maximum 64 KiB) and the original request you enter are sent to the two displayed providers. The current model reviews feasibility and completeness; a model from the other native family reviews scope. If more than one counterpart is available within Pi's model scope, choose one. The calls use the configured Pi credentials and may incur provider usage.

All three independent reviews must return valid PASS verdicts. A missing counterpart or a failed review cannot produce PASS; Telar never substitutes a CLI or another model of the same family. This checks the supplied text only: reviewers cannot inspect the checkout or edit the plan. After a failed pass, revise the plan before re-running it. Iteration 3 reports escalation instead of automatically retrying or overriding the gate.

## Native orchestration

Run from the Git root of a trusted project, with Bash, Git, `jq`, and both Codex and Gemini configured in Pi. Use `/telar-orchestrate <request>` and supply a local validation command as a JSON argv array, for example `["npm", "test"]`. Use an actual test command you trust: it runs in the checkout after applying a work unit, and again before final review. Do not use a no-op validator. The model does not control the executable or its arguments.

1. The architect drafts a design and scoped work-unit graph based on the request, project path inventory, and any read-only excerpts you approve for planning. Accepted files from dependencies are read-only context for later work units.
2. Six design lenses and three plan reviewers must pass before you approve the plan. Critical units require another confirmation before writes.
3. The shared scheduler selects dependency-ready units **one at a time**. The current model proposes bounded text updates for exact approved paths. Telar applies them, runs local validation, and requires the other native model to pass the shared risk-tiered review roster.
4. A final local validation and cross-model integration review must pass before `COMMIT-READY`. Telar never stages, commits or pushes.

The plan, execution table, and private checkpoint live in `.tl-telar/`. Add `.tl-telar/` to `.gitignore` before starting: Pi refuses to write a checkpoint that is not ignored or is already tracked. The checkpoint contains scoped source snapshots for crash-safe replay and final review. To enforce named test/browser proofs in addition to the validation command, configure and approve `.tl-telar/verification.json`; see [the evidence contract](workflow-v2-evidence.md). A shared lock excludes other Telar sessions. Pi never takes over a foreign lock automatically. If the process was killed and left a lock, verify its owner has stopped before you clear it using your normal Telar recovery procedure.

On a test or review failure, fix the issue within the current approved scope and run `/telar-resume`. Remaining units do not start until the failed gate passes. If design or plan review rejects the draft, use `/telar-orchestrate --replan <revised request>` before implementation; it requires confirmation. Plan drafting and scoped review send data to the native providers shown on screen. Keep secrets out of the request and scope.

### Optional native role profile

The active Pi model supervises. By default it also plans and implements; the selected opposite native family reviews and performs guided browser verification. Override model IDs with `.tl-telar/pi-roles.json`, using exact `provider/model` values and only these keys: `architect`, `developer`, `reviewer`, `verifier`. Reviewer and verifier must remain in the opposite family from the developer. Models are pinned on resume; a missing required model blocks instead of routing to another CLI. This profile selects IDs, not provider-specific reasoning levels.

### Pi-specific limits

Pi uses sequential work units and exact text-file scope: at most 8 units, 16 files, 24 KiB per file, and 72 KiB of scoped source. There is no deletion, binary editing, wildcard scope, worktree merge-back, host-switch resume, or unattended permission mode. Design and plan reviewers do not inspect the full checkout; implementation and code review see scoped source, not the whole repo. The shell dispatcher rejects external dispatch and legacy role routing on `host: pi` (`TL_TELAR_HOST=pi`); Pi commands select and pin native model IDs directly. Claude Code and Codex keep separate plugin, CLI, and permission contracts.
