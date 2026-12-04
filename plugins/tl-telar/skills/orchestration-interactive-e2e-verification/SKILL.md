---
name: "orchestration-interactive-e2e-verification"
description: "A green unit test, a generated Playwright spec, or a screenshot of a page does not demonstrate that the required user interaction succeeded on the current build."
source_type: "orchestration"
source_file: "skills/orchestration/interactive-e2e-verification.md"
---

# orchestration-interactive-e2e-verification

Migrated from `skills/orchestration/interactive-e2e-verification.md`.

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


# Interactive E2E verification

## Trigger condition

Use during orchestrated validation when the approved plan requires interactive evidence, or when the user explicitly requests a browser verification run. This skill is never auto-triggered from legacy commands.

## Problem

A green unit test, a generated Playwright spec, or a screenshot of a page does not demonstrate that the required user interaction succeeded on the current build.

## Solution

1. **Define the proof before implementation.** Record acceptance ID, expected visible outcome, approved target, build identity, scenario and required artifact. If both repeatable automation and live interaction are needed, treat them as distinct proofs for the same criterion.
2. **Preflight.** Confirm browser capability and the approved disposable fixture, browser session, test account/data and writes. The bundled runtime runner supports loopback fixtures only and requires the test server to emit `X-Telar-Candidate`; the fixture launcher/adapter must bind that value to the actual served build. Never use real credentials or mutate live production data. A missing capability, unapproved target or unverified deployment is `BLOCKED`.
3. **Exercise the visible workflow.** Arrange isolated test data; interact by role and label; assert the visible outcome. For persistence, reload and assert again. Use the approved browser adapter, not a substitute CLI status or backend write. Route generic web projects here; use `web-e2e-locators` for durable Playwright tests and `web-e2e-review` for test-quality review.
4. **Record runtime evidence.** Return acceptance ID, tested build/environment, actual actions and assertions, result and a redacted result artifact. Record `FAIL` for observed failure and `BLOCKED` for missing/untrusted execution. Never manufacture a receipt from prose. If a run stopped during a write, inspect the fixture and re-arrange before retrying; don't automatically replay a mutation.
5. **Close through the host's gate.** Do not translate `BLOCKED` into `PASS`. `COMMIT-READY` requires fresh mandatory receipts and independent code review for the same candidate; the browser verifier does not grant it.

## Anti-patterns

- Accepting a screenshot or green CLI exit as evidence that a UI flow ran.
- Following unapproved redirects, reusing a production session, or replaying an interrupted write without checking the fixture.
- Treating an assertion from another build as current evidence.

Pi uses native Codex/Gemini only. With a `native-guided` contract, the verifier sees bounded live text and may select only an approved remaining action. The runtime executes it and checks the assertion. On hosts without the guided adapter use the declared runner when approved, or return `BLOCKED` if guidance is required. Do not use a Claude-specific Playwright loop or external model CLI as a Pi fallback.
