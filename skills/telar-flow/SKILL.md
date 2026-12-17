---
name: telar-flow
description: Who does what in a Telar job. Default models by role for research, planning, coding and review, the commands for optional external models (GPT, Gemini), and the context rules. Use when starting or delegating work, or when a change or fix is ready for review.
id: telar-flow
category: skill
tags: [flow, roles, review, multi-model]
capabilities:
  - Choose a model by role and reviewers by risk
  - Let optional external models research, criticise a plan, write or review
useWhen:
  - Work starts or is delegated to agents
  - A code change or a fix is ready for review
---

# Telar flow

Defaults, not rules: you supervise and decide the details, and you and the owner can override each of them. Claude alone can fill every role; all other providers are optional. Without `~/.telar/models.json`, use the last column and skip the ask, write and review commands; select still names the rubrics for Opus.

For each task, choose a workflow recipe from `${CLAUDE_PLUGIN_ROOT}/resources/workflow-recipes.json` and state its steps in the plan or handoff. Tasks in one plan can use different recipes. In Light the steps guide the supervisor; a recipe does not remove any required approval or review.

| Role | Default | Without the external model |
|---|---|---|
| Supervisor | the model the owner chose | |
| Researcher | Neon | Sonnet |
| Architect | Opus or Fable | |
| Plan critic, risky plans | Astra or Carbon | fresh Opus |
| Implementer: Flutter, Supabase, UI, security | Opus as the matching Telar specialist | |
| Implementer: clear Python or web logic | Sol | Sonnet high |
| Implementer: other small, clear work | Sonnet high | |
| Tests | the implementer writes them, a script runs them | |
| Reviewer, small | Sol (or Carbon); Opus for mobile and database work | fresh Opus |
| Reviewer, normal | fresh Opus | |
| Reviewer, risky: auth, permissions, money, data, RLS, migration | Opus and Sol (or Carbon), blind to each other | a second fresh Opus |
| Docs, git | Sonnet medium | |

Code by GPT or Gemini is always reviewed by Opus, and never by a model of its own provider.

```bash
S="${CLAUDE_PLUGIN_ROOT}/scripts"
node "$S/tl-telar-model-ask.js" --role researcher --question "<text>"
node "$S/tl-telar-model-ask.js" --role planCritic --plan <file>
node "$S/tl-telar-model-write.js" --task <file> --scope <path>
node "$S/tl-telar-model-write.js" --apply <runId> --reviewed-by opus
node "$S/tl-telar-review-select.js" --risk small|normal|risky --writer <family> <path>...
node "$S/tl-telar-model-review.js" --family <family> --writer <family> --risk <risk> --base <ref> --intent <file> [--paths <path>]... [--rubric <path>]...
node "$S/tl-telar-model-review.js" --resume <runId>
node "$S/tl-telar-runs.js"
node "$S/tl-telar-runs.js" note <runId> --proven N --trivial N --unproven N
```

Task, intent and plan files must be inside the repository, e.g. `.tl-telar/temp/`. Ask and review can take 10 minutes (Bash timeout 600000).

**Settings.** External models are off by default. The owner turns a provider on in `~/.telar/models.json` (`{"providers":{"codex":{"enabled":true}}}`) and lets it see a project in that project's git-ignored `.tl-telar/models.json` (`{"allow":{"codex":["read"]}}`; `"write"` is a separate permission). `roles` in either file changes who does what. Do not widen permissions yourself. In every role Codex can read files outside the project, and what it reads goes to its provider. When Codex has allow rules, a review may run commands outside the sandbox, so do not give it code from outsiders.

**Ask.** Only the question is sent, without project permission, so leave project details out. The plan critic gets the plan file and needs `read`.

**Write.** Sol works in a copy and returns a patch. Name config, manifest and script files exactly in `--scope`. Start it in the background. Then: a fresh Opus reads `.tl-telar/runs/<runId>.patch`, `--apply`, tests, `--revert <runId>` if needed. That reading is the Opus review; give it the rubrics from select. `--reviewed-by` is your declaration, not proof. Findings go back with `--resume <runId> --task <file>`. Writing is refused when Codex has allow rules.

**Review.** Pass the family that wrote the change as `--writer`; if an external model wrote any part, pass that one. Select sees only file names: pass `risky` yourself for money, permission or data logic. Use the risk, reviewers and rubrics it prints; rubric paths are relative to `${CLAUDE_PLUGIN_ROOT}`. Opus is a fresh agent. Without `--paths`, everything since `--base` is sent, new files included. `--third carbon` adds Carbon to risky work; run it with `--role thirdReviewer`. If it fails, the other reviews still count.

**Findings.** About half of the GPT findings were trivial, so a Claude agent checks them against the code before anything is fixed. An unproven serious finding in risky work goes to the owner. `unverified`: the quote is not at that line. `complete: false`: part of the change was not reviewed. No findings does not mean no bugs. Record the outcome with `note`.

**After a fix.** Run the tests, resume the reviewer, and let a fresh reviewer see the fix. At most 2 rounds; then simplify or ask the owner.

**Errors.** An error is not a pass. Continue with the Claude model in `fallback` and tell the owner; `family: null` means leave the role out, no `fallback` means fix the command or run it again. Only the owner resolves permission, secret, data policy and paid route errors.

**Context.** Carried context is the main cost. For large work, keep research, plan, build and closing in separate sessions, joined by the plan file and a handoff of at most one page. Agents return at most about 30 lines: result, files, evidence, open points. Continue the same agent for its fixes; open a new one for a new topic.
