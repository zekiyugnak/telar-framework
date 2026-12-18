---
name: "external-tools-health"
description: "Reports real-time health of the enabled external tools and what is missing for the others. Wraps scripts/tl-telar-external-tools.sh health."
source_type: "command"
source_file: "commands/external-tools-health.md"
---

# external-tools-health

Migrated from `commands/external-tools-health.md`.

## Codex packaging notes

- Claude/Telar source files remain the source of truth; this file is the generated Codex adapter.
- Skill-local support files from the original Telar skill, such as `references/...` or `workflow/...`, are packaged beside this `SKILL.md`.
- Repo-root references from the original Telar file, such as `agents/...`, `commands/...`, `scripts/...`, `resources/...`, `rules/...`, `hooks/...`, or `templates/...`, are packaged at this plugin root.
- The original Telar orchestration source (`skills/orchestration/...`) and the vendored third-party source (`skills/third-party/...`) are packaged under `source/skills/...` for exact-reference lookups; all other Telar skills exist here only as the generated adapters under the plugin-root `skills/` directory.
- Resolve plugin-root paths from this generated skill directory via `../..` when reading support files or running packaged scripts.
- In Codex, this skill is the replacement for the Claude slash command `/tl-telar:external-tools-health`; invoke it as `$external-tools-health` or through `@tl-telar`.
- Do not require Claude slash-command dispatch or Claude-only environment setup before following the workflow.
- When the original command says to load `skills/orchestration/<name>`, load the generated Codex skill at `../orchestration-<name>/SKILL.md` first. The original source copy also exists under `../../source/skills/orchestration/<name>/SKILL.md` for exact Telar-source references.


# /tl-telar:external-tools-health

Sets TL_TELAR_ORCHESTRATED=1 (for symmetry with other orchestration commands). Loads `skills/orchestration/external-tools`. Runs the dispatcher's `health` subcommand which invokes each enabled adapter's `health` subcommand and aggregates results.

## Output shape

One of three shapes, depending on environment:

```json
{
  "parser": "yq|python3-yaml",
  "adapters": {
    "codex": {"tool":"codex","status":"ready|unavailable", "...": "adapter-reported fields"},
    "gemini": {"tool":"gemini","status":"ready|unavailable", "...": "adapter-reported fields"}
  }
}
```

Every entry has `paid`: `true` means that this tool is paid by use with an API key, `false` that a subscription pays. Show it to the user, and never pick a tool with `paid: true` without asking the owner.

A tool that is not ready also has `reason` (`<class>: <what is wrong>`) and `fix` (what to do, often the exact settings line). Show both to the user. For example:

```json
{"tool":"codex","status":"unavailable","version":"unknown","auth_valid":false,"model":"unknown",
 "reason":"not_permitted: codex has no \"read\" permission for this project: ...",
 "fix":"codex has no \"read\" permission for this project: the owner can allow it in .tl-telar/models.json, which git must ignore, with {\"allow\":{\"codex\":[\"read\"]}}"}
```

For Codex and Gemini the check also covers the configured model family and `reasoning_effort`: an effort that the model does not have is reported as `model_unresolved`, with the efforts that work in `fix`.

A Codex or Gemini entry can also have `plan` and `warnings`. Show the warnings: a setting that had no effect, or a quota that only leaves room for critical work units.

When no adapters are enabled (the default config), `adapters` is an empty object: `{"parser":"...","adapters":{}}`.

When no YAML parser is installed (neither `yq` nor python3+PyYAML), a top-level error object is emitted instead:

```json
{
  "error": "parser_unavailable",
  "detail": "No YAML parser found (need yq OR python3 with PyYAML). ...",
  "remediation": "Install yq (brew install yq / apt install yq) OR run: pip install pyyaml"
}
```

A parallel `{"error":"node_unavailable", ...}` object is emitted when Node (required to build the response JSON) is missing.

Adapters with `adapters.<tool>.enabled: false` in `.tl-telar/external-tools.yaml` are not invoked and not included in `adapters`. A tool that the owner's settings do not allow is listed, but nothing is started for it.

For `gemini` the report is about the review, also its `paid: false`. Gemini writing code is a separate way that is paid by use and closed by default (see "Who may run" in `skills/orchestration/external-tools/SKILL.md`).

## When to use

- Diagnosing why `/tl-telar:orchestrate` isn't delegating to external tools.
- After signing in to Codex (`codex login`) or the Antigravity CLI (`agy`), or after changing `models.json`, to verify that a review can run.
- Before opting in to Phase γ cross-model review (sub-spec 8+).

## What it does NOT do

- Does NOT mutate config. Read-only diagnostic. Do not write the missing setting yourself; `~/.telar/models.json` and `.tl-telar/models.json` belong to the owner.
- Does NOT send project content. Codex, `agy`, Kimi and Claude are only asked for their sign-in, plan, quota and models.
- Does NOT use or hand on an API key, except the key of a `type: compat` tool that the owner opted in. Even then it only checks that the key is there.
