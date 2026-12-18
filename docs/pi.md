# Telar v0.20.0 for Pi

**Light is the default.** The active Pi model supervises, and task recipes guide its work. Light never starts Orchestrate automatically. Run `/telar-orchestrate <request>` only if you want the explicit workflow with a reviewed plan, scoped writes, and blocking evidence gates.

## Models, permission, and billing

- **Native Codex:** Sign in with ChatGPT OAuth and select an `openai-codex` model using the native ChatGPT Codex endpoint in Pi. Custom endpoints are not eligible. Start with the newest available Sol if it fits your task; Telar does not hardcode or switch to it. **OAuth is not proof of subscription billing.** Neither Pi nor Telar verifies the account's billing plan. Check your plan before sending private code.
- **External Gemini (`agy`):** Off by default. The owner must enable Gemini in `~/.telar/models.json` (`{"providers":{"gemini":{"enabled":true}}}`) and grant project read access in the Git-ignored `.tl-telar/models.json` (`{"allow":{"gemini":["read"]}}`). Permission is not route proof. Before sending content, Telar also requires positive verification that the active route is an allowed subscription, and checks the plan and quota. `allowFreePlan` cannot bypass this requirement on Pi.
- **No Claude or API-key route:** Telar commands on Pi do not start Claude, use native Gemini or virtual models, or fall back to an API key or cloud credentials. This is a Telar command policy, not a restriction on ordinary Pi prompts. Claude Code and Codex host policies are separate.

**P0 / live limit:** The current `agy` adapter cannot prove which sign-in is active. Even if Gemini is enabled and the project allows it, Telar sends no content on that unproven route. Light can still run local checks and must report when independent review did not run. With native Codex as writer, required independent gates block without a positively verified route; Orchestrate cannot reach `COMMIT-READY`. Scripted stand-ins are not evidence of a successful live Pi Orchestrate run. Use only approved synthetic data for any live provider checks.

## Install from GitHub

With [Pi](https://pi.dev/) 1.8.0 or later, choose one channel:

```bash
# Stable release (pinned)
pi install git:github.com/zekiyugnak/telar-framework@v0.20.0

# Development (after Pi support lands in develop)
pi install git:github.com/zekiyugnak/telar-framework@develop
```

Install one channel at a time. To follow a newer release, install its tagged GitHub ref. For the development channel, run `pi update --extensions` to fetch updates. Run `pi list` to see the configured source.

Open Pi from the Git root of your project (or run `/reload`). Use `/login openai-codex`, choose your active model with `/model`, then check `/telar-status`. Keep `.tl-telar/` ignored and untracked for private configuration and run files. Installation itself does not write to `.tl-telar/`.

| Command | Behavior |
| --- | --- |
| `/telar-status` | Reports the active model, route eligibility, whether `agy` is authorized for the project (not proof of its route), and local Telar state. |
| `/telar-prime` | Displays local Telar knowledge without starting a model turn or injecting it into the conversation. Requires Bash and `jq` when a knowledge base exists. |
| `/telar-okf <task>` | Uses the active native Codex model on ChatGPT OAuth to draft from the request and OKF guidance. The draft is not applied or independently reviewed. |
| `/telar-review` | Reviews a change with eligible independent reviewers and risk-based rubrics. |
| `/telar-review-plan [--iteration 1\|2\|3] [--reviewer <provider/model>] <plan.md>` | Reviews a project-relative Markdown plan with three separate requests across two model families. |
| `/telar-orchestrate <request>` | Explicitly starts the scoped writing workflow. Required gates block when their evidence or independent reviewer is unavailable. |
| `/telar-resume` | Continues an incomplete Pi run after checking the saved workflow and candidate evidence. |

Status and prime are local and read-only. Review and Orchestrate commands require an idle interactive or RPC session.

## Light and task recipes

With a `.tl-telar/` directory, Telar adds a short [flow reminder](../resources/flows.md) to Pi's system prompt. The reminder and recipes guide the supervisor; they are not a scheduler. To replace the reminder, write `.tl-telar/flows.md`; an empty file disables it. The change takes effect in the next session. Use Light or a standalone command for read-only planning, research, and review.

The [shared recipe catalog](../resources/workflow-recipes.json) includes `bug`, `hotfix`, `feature`, `planning`, `research`, `review`, `refactor`, `test`, `docs`, `dependencies`, `migration`, `recovery`, and `release`. These names describe the work, not the model or permission. Claude Code and Codex can use the catalog as guidance under their own host policies.

In explicit Orchestrate, units in one plan can name different writing recipes. Name a built-in recipe or one of your project's recipes in the request for the draft. Keep task type, difficulty, and risk separate:

| Work-unit field | What it changes |
| --- | --- |
| `recipe` | Starting steps for the type of work; defaults to `feature` when omitted. `planning`, `research`, and `review` are read-only and cannot be standalone writing units. |
| `difficulty` | Native implementation reasoning effort: `easy` requests low, `normal` leaves it at the model default, `hard` requests high. It does not change review requirements. |
| `risk_tier` | Required review and approval: `trivial`, `standard`, or `critical`. Sensitive paths raise the tier to critical; a recipe cannot lower it. |

To add a named recipe, put an object like this in the Git-ignored, untracked `.tl-telar/workflow-recipes.json`:

```json
{
  "ui-docs": {
    "extends": "docs",
    "addBefore": ["characterize"],
    "addAfter": ["browser-proof"]
  }
}
```

`extends` names a built-in recipe. `addBefore` inserts registered steps immediately before the recipe's first `fix`, `build`, or `verify` step. It accepts `understand`, `reproduce`, `root-cause`, `contain`, `scope`, `inspect`, `characterize`, `plan`, and `approval`. `addAfter` currently accepts only `browser-proof`, after local validation and before review. The example requires an approved `.tl-telar/verification.json` with an interactive browser criterion. Read-only recipes cannot add these execution checks. Duplicate and misplaced steps are rejected. Recipes cannot add executable commands or remove or reorder mandatory phases.

## Review a change

```text
/telar-review
/telar-review --risk risky --base main src/auth.ts
```

Without `--base`, the review covers uncommitted changes, including new files. With it, the review compares against the merge base of that ref and `HEAD`. Paths are Git-root-relative. Telar asks for the change's purpose, and asks for risk unless you passed `--risk`. Use `risky` for auth, permissions, money, sensitive data, or migrations; a sensitive filename also raises risk.

`--writer <family>` identifies the actual writer, defaulting to the active model's family. Sol and Astra are both Codex and cannot independently review each other's work. Native Codex can review work from a different family. For Codex-written work, the independent option is authorized `agy` with a verified route. Pi sends each eligible reviewer the applicable rubric set for the risk; it does not substitute a fresh reviewer of the writer's family. Secret checks may stop packaging before anything is sent.

If no independent reviewer ran, the result is `NOT REVIEWED`. If only part of the work was reviewed, Telar reports that gap. Local checks or the author's own reading do not count as independent review.

## Review a plan

```text
/telar-review-plan docs/PLAN.md
/telar-review-plan --iteration 2 docs/PLAN.md
```

The command asks for the original request and reviews it with the project-relative Markdown file (up to 64 KiB). The active native Codex model reviews feasibility and completeness. The other family reviews scope; the default is `gemini/carbon` through `agy`. `--reviewer` selects another exact eligible `provider/model`, without fallback. A refusal or unavailable counterpart prevents PASS, even if the native reviews run. The models see the supplied brief and plan, not the checkout. Revise before rerunning; a failed third iteration reports escalation, not an override.

## Explicit Orchestrate and resume

Use `/telar-orchestrate <request>` from a trusted Git checkout with Bash, Git, `jq`, Node, and an eligible active model. Supply a local validation command as a JSON argv array, for example `["npm", "test"]`. Choose a command you trust that actually tests the work. Telar runs it after applying a unit and again before final acceptance. See the [verification contract](workflow-v2-evidence.md) for named test and browser proof in addition to that command.

1. The architect drafts a design and a scoped plan from the request, the project path inventory, and any planning excerpts you approve. Six design lenses and three plan reviews must pass before you can approve the plan for writes.
2. Dependency-ready units run one at a time. The developer proposes text changes to exact approved paths. Critical writes need a further confirmation, including on resuming an interrupted critical write. Local validation and the unit's risk-tiered review must pass before dependent work starts.
3. Final validation and integration review must pass on the same candidate before `COMMIT-READY`. Sensitive changes outside all units and staged versions that differ from reviewed working files can block acceptance. Telar never stages, commits, or pushes.

The plan, execution table, private checkpoint, and interrupted-write journal live in `.tl-telar/`. A shared lock keeps other Telar sessions out. Pi does not automatically take over a foreign lock; verify its owner has stopped before using your normal recovery procedure. Use `/telar-resume` after fixing a failed check within approved scope. To replace a rejected design or plan before implementation, use `/telar-orchestrate --replan <revised request>` and confirm.

The checkpoint records the active supervisor, resolved roles, recipes, validation and approved verification contract, plus model writer provenance. On resume, changes to the effective workflow require approval and affected work must be validated and reviewed again. Missing legacy writer provenance can block resume without discarding the saved work. Reviewers and verifiers must be independent of the recorded families that wrote the candidate.

### Optional role configuration

`.tl-telar/pi-roles.json` still accepts exact `provider/model` strings. The active model remains supervisor; changing the file does not change the model selected in Pi. The supported Orchestrate keys are:

| Key | Default | Eligible override |
| --- | --- | --- |
| `architect` | Active native Codex | An available native Codex OAuth model, or authorized `agy` with a verified route. |
| `developer` | Active native Codex | An available native Codex OAuth model. |
| `reviewer` | `gemini/carbon` | An eligible independent `agy` model (e.g. `gemini/neon` or `gemini/hydrogen`), with confirmation before a new run. |
| `verifier` | Resolved reviewer | An eligible model independent of the developer; used for guided browser verification. |
| `planCritic` | Resolved reviewer | An eligible independent model for the Orchestrate plan's scope review. |
| `researcher` | None | Available for role selection; read-only research remains a Light task. |

Each role accepts an exact `provider/model`, a family choice such as `{"family":"sol","effort":"high"}`, or a list of up to eight ordered choices. A family uses the newest eligible available model; alternatives are considered only from this list. A configured developer effort takes precedence over the unit's difficulty. No choice grants provider or project permission; explicit alternatives do not bypass the route or writer-family checks. Standalone plan review uses `--reviewer` to choose an exact counterpart.

### Scope limits

Pi Orchestrate supports at most 8 sequential work units, 16 exact text-file paths, 24 KiB per file, and 72 KiB total scoped source. No deletions, binary editing, wildcard scope, worktree merge-back, host-switch resume, or unattended permission mode. Models receive bounded evidence for their role, not the whole checkout. Pi commands use native completion and the guarded `agy` runner described above; the shared shell dispatcher does not enable legacy external routing on `host: pi`.
