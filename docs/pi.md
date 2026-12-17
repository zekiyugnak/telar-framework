# Telar v0.20.0 for Pi

Claude Code is Telar's main host. In Pi you work with one of Pi's own models, and Claude reviews:

- **Your model** is a **Codex** (`openai-codex`) or **Gemini** (`google` or `google-vertex`, `gemini-*`) model that you select in Pi. Virtual models are not accepted, because they may pass a request on to another provider.
- **Claude Opus** reviews what GPT or Gemini wrote. Telar starts it through Claude Code (`claude -p`), only with a confirmed claude.ai subscription. Otherwise the review stops and says why; there is no paid way around it and no other model takes over.
- **Gemini through `agy`** can join a review when you turned it on in `~/.telar/models.json` and allowed it in the project's `.tl-telar/models.json`. It is off by default.

This is a policy for Telar commands, not a restriction on unrelated Pi packages or commands.

Experimental: the commands are tested with scripted stand-ins for the models. No live run with a real Codex sign-in in Pi and a real Claude review has been made yet.

## API keys

Pi uses `GEMINI_API_KEY` from your shell by itself, so a Gemini model in Pi may be billed by use although you never configured it. Telar treats every Pi model without a subscription sign-in that way:

- It never selects or starts one by itself, also not when `.tl-telar/pi-roles.json` or a paused run names one.
- You may still choose one, with `/model`, the role profile or `--reviewer`. Each Telar command that would use it then asks first, every time. "No" is preselected, and without an explicit yes nothing is sent. `pi -p` cannot ask, so `/telar-okf` then sends nothing and prints the reason.
- In a project with a `.tl-telar/` directory, Telar warns when the session starts with such a model or you switch to one. `/telar-status` shows it as well. Your ordinary Pi prompts still use the model that you selected.

What a sign-in in Pi does not tell:

- **ChatGPT:** neither Pi nor Telar checks the plan type of the `openai-codex` sign-in here. A free plan, or a business plan that is billed by use, is not noticed. Check your plan yourself before you send private code.
- **Anthropic:** Pi reports that use of a Claude sign-in inside Pi is extra usage, billed per token, and not part of the Claude plan. Telar commands never use such a model; `/telar-status` and the session warning say how it is billed. Telar's own Claude reviews run through Claude Code instead.

API keys are not passed on to Claude Code or `agy`. Pi's Google AI Ultra sign-in is not supported by Telar commands: those requests follow Google's terms for unpaid services, under which Google may read them.

## Install from GitHub

With [Pi](https://pi.dev/) 1.8.0 or later, choose one channel:

```bash
# Stable release (pinned)
pi install git:github.com/zekiyugnak/telar-framework@v0.20.0

# Development (after Pi support lands in develop)
pi install git:github.com/zekiyugnak/telar-framework@develop
```

Install one channel at a time. To follow a newer release, install its tagged GitHub ref. For the development channel, run `pi update --extensions` to fetch updates. Run `pi list` to see the configured source.

Open a new Pi session from the Git root of your project (or run `/reload`) and check `/telar-status`. Sign in to Codex with `/login openai-codex` and select a model with `/model`. For the reviews, install Claude Code and run `claude auth login` with your claude.ai account. `node` must be on your `PATH`. Start Pi from an ordinary terminal: inside a Claude Code session, Telar does not start a second Claude, and the review says so.

| Command | Behavior |
| --- | --- |
| `/telar-status` | Reports the current model, how it is paid as far as Pi can tell, the reviewer, and the presence of `.tl-telar/knowledge/` and the active plan file. |
| `/telar-review` | Reviews a code change with the reviewers for its risk. |
| `/telar-review-plan [--iteration 1\|2\|3] [--reviewer <provider/model>] <plan.md>` | Reviews a specific project-relative Markdown plan with three independent requests to two model families. |
| `/telar-prime` | Displays local Telar knowledge without starting a model turn or injecting it into the conversation. Requires Bash and `jq` when a knowledge base exists. |
| `/telar-okf <task>` | Loads the canonical OKF authoring guidance explicitly and starts a turn using the selected Codex or Gemini model. Other models are rejected without fallback. |
| `/telar-orchestrate <request>` | Optional: drafts, reviews, and executes a scoped implementation plan. |
| `/telar-resume` | Resumes a paused Pi run from its persisted phase. |

Status and prime are local and read-only. Installation writes nothing to `.tl-telar/`. Commands use the current working directory, so run Pi at the project root.

## The light flow

In a project with a `.tl-telar/` directory, Telar adds its short flow reminder (`resources/flows.md`) to Pi's system prompt, with a few lines about Pi. These are suggestions, not rules that Telar enforces. Put your own text in `.tl-telar/flows.md` to replace the reminder; an empty file turns it off. The change counts from the next session.

## Review a change

```text
/telar-review
/telar-review --risk risky --base main src/auth.ts
```

Without `--base`, the uncommitted changes are reviewed, new files included; with it, everything since your branch left that ref. Paths are relative to the Git root. Telar asks for the risk and the purpose of the change, unless you give `--risk`. Pass `risky` yourself for auth, permissions, money, data or migrations; a sensitive file name raises the risk by itself. `--writer claude` says that Claude wrote the change; the default is the family of your current Pi model. `--third carbon` adds Gemini to risky work.

The reviewers follow the same rules as in Claude Code. Code by GPT or Gemini always goes to Opus. Risky work gets a second reviewer of another family, or a second fresh Opus when there is none. For a change that Claude wrote, Sol reviews small work alone and risky work next to Opus, as a fresh request to Pi's own GPT sign-in; normal work, and small mobile or database work, goes to Opus. When Sol is not available or its request fails, a fresh Opus takes over once, and the result says so. Files with secrets, or with names of secret files, stop the review before anything is sent.

The changed files go to Claude without a separate permission, because Claude is the fixed base of Telar. They go to GPT without a question only when your active model is a GPT model, or when the project allows it with `{"allow":{"codex":["read"]}}` in `.tl-telar/models.json`. Otherwise Telar asks first, with "No" preselected; after a no, Opus reviews instead.

The findings appear in the session, so your Pi model can check them against the code. A review can take 10 minutes. If nobody could review, the result says `NOT REVIEWED` and the reason. If part of the change was not reviewed, the notice is a warning that says "incomplete" and names the files. `.tl-telar/` must be in `.gitignore`, because Telar keeps the records of its runs there.

## Standalone plan review

```text
/telar-review-plan docs/PLAN.md
/telar-review-plan --iteration 2 docs/PLAN.md
```

Run this in an interactive or RPC session, in a Git repository that ignores `.tl-telar/`. The file (maximum 64 KiB) and the original request you enter are sent to the two displayed models. The current model reviews feasibility and completeness; Claude Opus reviews scope. `--reviewer` names another model for that: `claude/fable`, `gemini/carbon` when Gemini is allowed here, or a Pi model of the other family.

All three independent reviews must return valid PASS verdicts. A missing counterpart or a failed review cannot produce PASS, and Telar never substitutes another model. This checks the supplied text only: reviewers cannot inspect the checkout or edit the plan. After a failed pass, revise the plan before re-running it. Iteration 3 reports escalation instead of automatically retrying or overriding the gate.

## Orchestration

Run from the Git root of a trusted project, with Bash, Git, `jq`, a Codex or Gemini model in Pi, and Claude Code with a claude.ai subscription. Use `/telar-orchestrate <request>` and supply a local validation command as a JSON argv array, for example `["npm", "test"]`. Use an actual test command you trust: it runs in the checkout after applying a work unit, and again before final review. Do not use a no-op validator. The model does not control the executable or its arguments.

1. The architect drafts a design and scoped work-unit graph based on the request, project path inventory, and any read-only excerpts you approve for planning. Accepted files from dependencies are read-only context for later work units.
2. Six design lenses and three plan reviewers must pass before you approve the plan. Critical units require another confirmation before writes. If a critical write was interrupted, `/telar-resume` asks again before it continues.
3. The shared scheduler selects dependency-ready units **one at a time**. The current model proposes bounded text updates for exact approved paths. Telar applies them, runs local validation, and requires the reviewer, by default Claude Opus, to pass the shared risk-tiered review roster.
4. A final local validation and cross-model integration review must pass before `COMMIT-READY`. Units whose files or risk tier changed after their review pass their own reviewers again. Uncommitted or staged sensitive changes outside every work unit stop the run, and so does a version of a unit's file that was staged during the run and differs from the reviewed working file. If sensitive files outside every unit were committed during the run, or the checkpoint predates this check, Telar asks to send their old and new contents to the reviewer for a Security review. A rejection stops the run. If sending is refused or a review is impossible, only an explicit yes continues, and `COMMIT-READY` names those files and says whether a review had rejected them. Other outside changes are listed as not reviewed. Telar never stages, commits or pushes.

The plan, execution table, and private checkpoint live in `.tl-telar/`. Add `.tl-telar/` to `.gitignore` before starting: Pi refuses to write a checkpoint that is not ignored or is already tracked. The checkpoint contains scoped source snapshots, the start commit and fingerprints of files that already differed from it, for crash-safe replay and final review. To enforce named test/browser proofs in addition to the validation command, configure and approve `.tl-telar/verification.json`; see [the evidence contract](workflow-v2-evidence.md). A shared lock excludes other Telar sessions. A run that ends releases it, also after `/new` or `/reload`. Pi never takes over a foreign lock automatically. If the process was killed and left a lock, verify its owner has stopped before you clear it using your normal Telar recovery procedure.

On a test or review failure, fix the issue within the current approved scope (undo outside changes in both the working file and the Git index) and run `/telar-resume`. Remaining units do not start until the failed gate passes. If design or plan review rejects the draft, use `/telar-orchestrate --replan <revised request>` before implementation; it requires confirmation. Plan drafting, scoped review and the review of outside sensitive files send data to the models shown on screen. Keep secrets out of the request and scope. When Claude cannot run, the run pauses with the reason; `/telar-resume` continues it later.

### Optional role profile

The active Pi model supervises. By default it also plans and implements; Claude Opus reviews and performs guided browser verification. Override models with `.tl-telar/pi-roles.json`, using exact `provider/model` values and only these keys:

| Key | Allowed |
| --- | --- |
| `architect` | a Codex or Gemini model of Pi, or an external one: `claude/<opus\|fable\|sonnet\|haiku>`, `gemini/<carbon\|neon\|hydrogen>` when Gemini is allowed here |
| `developer` | a Codex or Gemini model of Pi |
| `reviewer` | default `claude/opus`; any other model that is allowed for `architect`, but never one of the developer's family |
| `verifier` | like `architect`, but of another family than the developer |

A missing model blocks instead of being replaced. This profile selects models, not provider-specific reasoning levels.

With a reviewer other than Opus, Telar warns and asks before the run starts, with "No" preselected. Without a yes the run stops and nothing is sent. The answer counts for that run, also after `/telar-resume`. A model on an API key needs its own yes in every command, and an external model still needs its subscription and permission. Without a `verifier` in the profile, that reviewer also does the browser verification.

A run that was paused by an earlier version may name a Gemini model with an API key, or a reviewer other than Opus that you did not confirm. `/telar-resume` shows which models it would use instead and asks. Opus then reviews the finished units again before `COMMIT-READY`. To keep a Gemini implementer, select that model with `/model` first.

### Pi-specific limits

Pi uses sequential work units and exact text-file scope: at most 8 units, 16 files, 24 KiB per file, and 72 KiB of scoped source. There is no deletion, binary editing, wildcard scope, worktree merge-back, host-switch resume, or unattended permission mode. Design and plan reviewers do not inspect the full checkout; implementation and code review see scoped source, not the whole repo. Every request to Claude is a process of its own with a sign-in and quota check, so a run takes longer than with two Pi models. The shell dispatcher of the external-tools layer rejects external dispatch and legacy role routing on `host: pi` (`TL_TELAR_HOST=pi`); Pi commands use the paths described here. Claude Code and Codex keep separate plugin, CLI, and permission contracts.
