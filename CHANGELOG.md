# Changelog

All notable changes to the telar-framework are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.20.0] - 2026-12-14

### Added

- Permissioned external model review: Codex App Server, plus an experimental Gemini provider (Antigravity CLI, `agy`). Both are off by default.
- Risk-based reviewer selection (`tl-telar-review-select.js`) and a `telar-flow` skill describing who does what in a job.
- Experimental short flow reminder loaded at session start. It now also says: around 150k tokens, start no new large job; write a handoff and continue in a new session.
- **Shared configuration for optional external providers.** External providers are off until you turn them on. Claude is the base for the Claude Code and Codex review workflows, not a Pi route.
  - `~/.telar/models.json` (yours): `enabled`, plan ids (`paidTiers`), quota reserve (`reservePercent`), program path (`program`) and the role list (`roles`).
  - `.tl-telar/models.json` (per project, git must ignore it): `allow` (`read` for review, plan critique and plan files; `write` for code writing), `allowFreePlan`, and an optional `roles`. A project file that git tracks, does not ignore, or that is a link counts for nothing.
  - Only the user file can turn a provider on, name a program or declare a plan as paid. Only the project file gives permission, and only for providers that you turned on. A file that cannot be read turns every external provider off.
  - `node scripts/tl-telar-models.js check` prints what applies, why a provider is not ready, and which Claude model takes over.
  - New providers need an adapter in `scripts/providers/` and a line in `resources/models/catalog.json`; role and selection code does not change.
  - Gemini and Codex adapter plan IDs are read without sending content. An unrecognized plan is treated as free; `allowFreePlan` applies only to routes that permit free plans, not Pi.
- **Shared runner** (`tl-telar-model-run.js`): sign-in, plan and quota checks, run records in `.tl-telar/runs/`, locks and clean-up in one place for review, ask and write. Claude-based workflows can return a Claude `fallback`; Pi cannot. There is no API-key fallback.
- **Gemini research and plan critique** (`tl-telar-model-ask.js`): `--role researcher` sends only the question text and marks claims without a read source `unsourced` or `unverified`; `--role planCritic` reads a plan file inside the repository and needs the project's `read` permission and a paid Gemini plan.
- **Sol writes code in a copy** (`tl-telar-model-write.js`): the model works in a copy outside your checkout; the result is a patch in `.tl-telar/runs/`. Your project changes only with `--apply <runId> --reviewed-by opus`, and `--revert <runId>` brings the old files back. `--resume` continues the thread. Off by default; it needs a separate `write` permission. Neither command touches the index, a commit or a branch.
- **Run and quota summary** (`tl-telar-runs.js`): runs per model and role, error classes, returns to Claude, tokens, time, findings and the last quota per window. `note <runId> --proven N --trivial N --unproven N` records how findings turned out. It only sees external runs.
- **Role flow** in the `telar-flow` skill: Researcher, Architect, Plan critic, Implementer, Tests, Reviewer by risk, Docs and git, each with a default model and a Claude fallback; one place for the context rules.
- **Codex host (experimental).** The Codex plugin now carries the `telar-flow` skill (the generator packages `skills/<name>/SKILL.md` directories), the flow reminder and its hook. Host-tagged selection and runners avoid re-launching the host's own model CLI. On Codex, external Claude review through `claude -p` requires a confirmed claude.ai subscription and explicit confirmation that usage credits are off. Codex does not run plugin hooks until you trust them with `/hooks`.
- **Pi host (experimental).** The active native Codex model on ChatGPT OAuth supervises. Light is the default and never starts Orchestrate. `/telar-review` and `/telar-review-plan` use eligible independent families, with no Claude or API-key fallback. Explicit `/telar-orchestrate` keeps the reviewed-plan, scoped-write, and evidence gates; `/telar-resume` checks the saved workflow and writer provenance before continuing.
- **Task recipes and Pi roles.** The shared recipe catalog covers bug, hotfix, feature, planning, research, review, refactor, tests, docs, dependencies, migration, recovery, and release. The optional `.tl-telar/workflow-recipes.json` defines named variants with `extends`, `addBefore`, and `addAfter` using registered steps only. Pi work units record recipe and `easy`/`normal`/`hard` difficulty separately from risk. `.tl-telar/pi-roles.json` keeps exact `provider/model` choices for architect, developer, reviewer, and verifier.
- **Orchestrate recovery repairs.** Pi revalidates and reviews fixes to completed units before final acceptance; an interrupted critical write asks again on resume; plan review reports `max_iterations_reached` only on the third failed round; `rpc-smoke` is steadier. `tl-telar-wu-scheduler.js` no longer skips indented `deps` silently; unreadable fields land in `plan_warnings`.
- **Safer external tools** (`tl-telar-external-tools.sh` and adapters): review through Codex and Gemini goes through the shared runner; `dispatch --task review` takes `--base` and `--paths`; the verdict is built from verified findings; a budget reservation is made before a paid call; `health` shows `paid`, `reason`, `fix` and `plan`; `/tl-telar:external-tools-health` shows them.
- **12 expert descriptions and model tiers.** `supabase-expert`, `flutter-expert`, `web-ui-ux-specialist`, `admin-panel-architect`, `web-screen-builder`, `mobile-screen-builder`, `mobile-e2e-testing-expert`, `web-frontend-expert`, `web-design-system-architect`, `mobile-ui-ux-specialist`, `mobile-unit-testing-expert` and `okf-knowledge-curator` now say when to pick them. Seven moved from `sonnet` to `opus` (supabase, flutter, web-ui-ux, web-screen-builder, mobile-screen-builder, web-frontend, mobile-ui-ux), so they cost more. The test experts and `okf-knowledge-curator` stay on Sonnet. `scripts/apply-agent-model-tiers.js` applies the tiers and changes nothing on a second run; `validate-agents.js` fails when one of the 12 has no description. `agents/_template.md` moved to `templates/agent.md`, so it is no longer listed as an agent.
- **CI.** The unit tests run on Node 20 and 24, every `tests/**/*.sh` runs in its own job, the agent tiers are checked, and the access test fails if it skipped anything. `jq` and PyYAML are installed and checked first. The shell tests were only tried on macOS locally; Linux is checked by CI only.

### Changed

- Pi: native Gemini, Claude, virtual models and key-based routes are ineligible for Telar commands. Independent reviewers get the applicable risk-based rubrics; Sol and Astra count as the same family. A missing independent review is reported, not replaced with self-review.
- `resources/templates/orchestration/external-tools.yaml` explains the two settings files at its top.
- Risky work in the Claude-based review workflow: if no second family is available, a fresh Opus reviews with a `no_second_family` warning. This is not a Pi fallback.

### Breaking changes

For anyone who already has a `.tl-telar/external-tools.yaml` or an older `~/.telar/models.json`:

- `adapters.<tool>.enabled: true` in the YAML opens nothing on its own, because the repository can provide that file. You also need the provider turned on in `~/.telar/models.json` and the project permission in `.tl-telar/models.json`. `enabled: false` always wins. The error message names the missing line.
- The old `{"external_review": [...]}` setting has no effect. Write `{"allow":{"codex":["read"]}}` in the project file instead.
- Tools paid by use stay closed: Gemini writing code and every `type: compat` tool need `"paidRouteOptIn": true` for that tool in `~/.telar/models.json`, the project permission `write`, and an explicit `--tool`. A `compat` tool also needs `baseUrl` and `authEnvVar` in the user file, equal to `base_url` and `auth_env_var` in the YAML. The project file cannot opt in. No API key reaches any other child process, `OPENAI_API_KEY` and `GEMINI_API_KEY` included, and nothing falls back to a paid API after a failure. Remove the `export OPENAI_API_KEY` steps from your setup; sign in with `codex login` or `agy` instead.
- `dispatch --task implement --tool codex` is refused (`implement_not_supported`). Use `tl-telar-model-write.js` instead. Codex review now needs the ChatGPT sign-in (no API key).
- `dispatch --task review` needs `--base <commit>` to cover committed work. Without it only uncommitted work is reviewed, and a clean tree is an `input_error`. The start commit is kept in `.tl-telar/context/wu-<id>-base.txt`.
- A plain-text `PASS` no longer counts. A pass comes only from a review whose findings were parsed; a missing or failed review is "not done" and is never a pass.
- Before a paid call the per-task cap is reserved in the budget ledger. Without a reservation there is no call. A limit that is not a number, or a ledger line that cannot be read, stops the call.
- Kimi needs `"route": "subscription"` in the user file, because Telar cannot check how Kimi is paid.
- The `.gitignore` line `.tl-telar/context/wu-*-base.txt` is new. `setup-orchestration` adds it. Run it again, or add the line yourself.
- The shipped `catalog.json` changed: `review`, `third` and `paidPlans` became `roles`, `providers` and `families`. The family `astra` was added.

### Limits

- Sol can read files outside the project, and what it reads goes to OpenAI. Writing and review cannot stop that. Do not allow `write` on a machine where this is not acceptable.
- Codex allow rules (`*.rules`) make writing refuse to start, and they let a review run commands outside the sandbox. Do not give Codex code from outsiders.
- **Pi P0 / live limits.** ChatGPT OAuth does not prove the billing plan. For external Gemini, local enablement and project `read` permission are necessary but not sufficient: `agy` must also prove its active subscription route. The current adapter cannot, so no content is sent to it and required independent gates block without a positively verified route. Scripted stand-ins do not establish a successful live Pi Orchestrate run.
- Not tried live: Sol writing with this code, `claude -p` started from Codex, a paid Gemini plan, and Gemini reading the web. Codex and Pi hosting is experimental.
- Free Gemini plans get no plan files: the plan critic needs a paid plan, and `allowFreePlan` does not change that. Where the separate Claude Code or Codex review route supports it, sending code to a free plan requires the project to set `allowFreePlan`; the provider may read free-plan conversations. Pi never accepts that override.
- Vertex: for Gemini writing, the CLI can take the Vertex region from a `.env` near the project. Use that only in a project whose `.env` you trust.
- `reservePercent: 100` removes the reserve: Telar then starts work until the quota is used up, and on an account with credits a turn that starts just below the limit can run into them.
- Not caught: a web address whose DNS name resolves to a private address, or that redirects to one.
- Linux was not tried locally.

### Fixed

- Reviewer roster: a sensitive path (auth, session, token, payment, ...) with no resolvable domain now always gets a Security reviewer (new `general-security-adversarial-rubric.md`). The sensitive-path matcher also recognizes `_` separators, plurals and long forms (`auth_service`, `tokens`, `authentication`, `authorization`), and acronym-led names (`APIToken`, `JWTVerifier`).
- `tl-telar-cc-features.sh`: an existing but unreadable or untrustworthy config (parse error, several YAML documents, a file where a directory is expected, a non-boolean `enabled`, a non-mapping feature node) never resolves to `active`; the reason is printed. A readable `on_unavailable: block` is still honored. A missing config keeps the documented defaults.
- `tl-telar-workflow-state.js`: a tracked directory replaced by a same-named file is reported as a change instead of crashing with `ENOTDIR`.
- Pi orchestration: a work unit whose `file_scope` holds a sensitive path (auth, session, sign-in, token, payment, ...) is now raised to `critical` with a visible notice, for new drafts and for resumed checkpoints, instead of failing the plan. Tiers are only raised, never lowered.
- `tl-telar-wu-scheduler.js` parsing rules: fenced code blocks are skipped, only a `## ` heading outside a fence closes a work unit, list items must be indented under their field (an unindented first item is not read and warns), and `deps` accept only work-unit ids (`WU-...`).
- `tl-telar-wu-scheduler.js`: reads the bold `- **file_scope:**` / `- **deps:**` fields of the `active-plan` template, inline `[a, b]` values, `*` bullets, quoted values and `./` prefixes. Unreadable or missing fields now surface in `plan_warnings` (explicit `file_scope: []` is accepted as deliberate) instead of silently becoming empty.

## [0.19.0] - 2026-12-04

### Added

- Native Pi package with `/telar-orchestrate`, `/telar-resume`, `/telar-review-plan`, `/telar-status`, `/telar-prime`, and `/telar-okf`.
- Pi orchestration uses native Codex and Gemini for design, planning, scoped implementation, and independent review. Work units run sequentially, and failed gates can resume from a local checkpoint. Telar does not stage, commit, or push.
- Shared verification contract and executable runner for Node tests and observed Playwright interactions on approved disposable fixtures. Pi enforces an opted-in contract during validation and final acceptance; Claude Code and Codex expose the same verifier through their orchestration instructions. Pi checks checkout identity before accepting review and rejects tracked or non-ignored private checkpoints. An opted-in native Pi reviewer can select approved browser actions from real page observations; Claude Code and Codex use executable verification records and a bundled Stop hook to block a completion turn when the final candidate/plan record is missing or stale.

### Changed

- The shared dispatcher refuses external model CLI dispatch and legacy role routing on Pi. Existing Claude Code and Codex paths are unchanged.
- Release automation synchronizes the Pi package and documentation site versions with the host plugin manifests.

## [0.18.0] - 2026-11-09

### Added

- **Vendored third-party design skills** (`skills/third-party/`, pinned MIT copies). Upstream text is kept as is apart from Telar adapter frontmatter, adapter notes on three `SKILL.md` files and one declared path edit (the `cd` line in `dd-dimensional-drawing-motion/adapters/headless/README.md`). Skill count 126 → 133.
  - From [dimensional-drawing](https://github.com/enesozturk/dimensional-drawing) @ `5c45743`: `dd-dimensional-drawing` (monochrome component spec sheet / redline with variable-coded dimensions) and `dd-dimensional-drawing-motion` (optional ~10 s film; the headless path needs Node, Playwright/Chromium and ffmpeg).
  - From [design.how](https://github.com/arla6ka/design.how) @ `419fa5a`: `dh-design-system-boss`, `dh-build-design-system`, `dh-token-mapping`, `dh-component-docs`, `dh-ui-review`.
  - All ids are namespaced (`dd-`, `dh-`). `ui-review`, `component-docs` and `token-mapping` are generic names, and `design-system` is already a Telar command.
- **`third-party/SOURCES.md`**: one provenance manifest for all third-party material (metaswarm, karpathy-guidelines and the five new items), with mode, pinned SHA, pin date, license, local paths, local modifications, vendored-file review notes and a `git ls-remote` + diff update procedure. It also records the metaswarm sync review against upstream v0.14.0 (no port needed).
- **`third-party/README.md`**: a user guide covering the vendored skills, a "Telar skill vs design.how skill" division table, and reference-only install notes for brand-identity (plugin marketplace) and the Awwwards MCP (pinned `claude mcp add awwwards -- npx -y awwwards-mcp@1.18.0`, Node >= 22.13, optional, personal/non-commercial use; no `.mcp.json` is added). It also carries an explicit oil-ui warning: a load-time update check against ui.oiloil.org, token reads, self-update, a paid-tier upsell, and partly non-commercial media sources. Telar does not ship oil-ui.
- Short "Third-party skills (when to use)" routing notes in `web-design-system-architect`, `web-ui-ux-specialist`, `web-screen-builder`, `mobile-design-system-architect` and `mobile-ui-ux-specialist`. "If installed" Awwwards MCP rows were added to the escalation tables of `astro-web-expert`, `web-performance-optimizer` and `web-accessibility-expert`.
- `THIRD_PARTY_NOTICES.md` §4 (dimensional-drawing), §5 (design.how) and §6 (reference-only acknowledgement). The existing metaswarm section is unchanged.
- New "Üçüncü taraf skill'ler ve MCP sunucuları" section in `docs/configuration.md` (and a matching "Third-party skills & MCP servers" section in `docs/configuration.html`): no config needed, no MCP server registered, and the opt-in install requirements.
- "Third-party" group (7 cards) in `docs/skills.html`, a Third-party row in the README docs table, and a Third-party bullet in CLAUDE.md Skill Discovery.

### Security

- **design.how's migration skill is not shipped** (owner decision). Telar does not vendor `migrate-design-system` or its `land.mjs`, which creates a git commit with no prompt (once per surface) and can run an arbitrary `sh -c` command from `--bodies-check` / `LAND_BODIES_CHECK`. Both conflict with Telar's ask-before-commit rule. Adapter notes in `dh-design-system-boss` and `dh-build-design-system` redirect migration asks to the normal Telar flow (`web-design-system-architect`, one owner-approved commit per surface). Every vendored file was read in full first; the findings are in `third-party/SOURCES.md`.

### Changed

- `validate-skills.js` and the Codex generator's live summary count only `SKILL.md` under `skills/third-party/` (upstream support docs sit beside it). `generate-codex-plugin.js` now packages `skills/third-party/<repo>/<skill>/SKILL.md` as Codex skills and copies the third-party source tree under `source/skills/third-party/`, so the upstream sibling paths resolve.
- `.github/workflows/release-on-merge.yml`: the release bot's skill counter now counts `skills/third-party/` by `SKILL.md` only, matching `validate-skills.js` and the generator. The old expression would have counted 139 (the upstream `playbooks/` and `adapters/` docs) and written that into README and `plugin.json`.

### Fixed

- `.claude-plugin/plugin.json`: script count 29 → 30 (the real count, matching README).
- README counts: header 126 → 133 skills; docs table 46 → 51 agents and 116 → 133 skills; Highlights 47 → 51 agents and 126 → 133 skills; Repository layout 47 → 51 agents, 117 → 133 skills and 23 → 24 commands; command-count mentions 23 → 24 (also in `docs/getting-started.html`).
- Removed stray `</content>` / `</invoke>` artifact lines at the end of `agents/web-screen-builder.md` and `agents/web-ui-ux-specialist.md`.
- `docs/skills.html`: added the missing `clean-code` card, so the card count equals the skill count (133). The Admin Panel group badge was also corrected from 9 to 12 to match its cards.
- Removed stray `</content>` / `</invoke>` artifact lines at the end of `skills/refine-admin-patterns.md`, `skills/web-component-scaffolding.md` and `skills/web-prompt-to-screen.md`.
- `.github/workflows/release-on-merge.yml`: the README version `sed` matched a stale `> **vX.Y.Z** —` format, so README line 4 (`> By Zeki Yugnak · vX.Y.Z — …`) was never updated on release. It now matches the current line and keeps the author part.
- Regenerated `AGENTS.md`, the Codex plugin (`plugins/tl-telar/`, `.codex/agents/*.toml`) and the GitHub Pages docs to v0.18.0.

## [0.17.0] - 2026-08-03

### Added

- **Backend/RPC performance review (new adversarial dimension)** — `backend-data-performance-adversarial-rubric.md` (DP1–DP11: N+1 / per-row amplification, missing indexes, sequential scans, unbounded result sets, hot-path over-fetch, function-volatility mislabels, expensive per-row RLS predicates, missing `EXPLAIN (ANALYZE, BUFFERS)` evidence, `count(*)` on large tables, un-indexed JSONB/array search, chatty round-trips). The reviewer roster now spawns it for any `backend-data` (SQL / RPC / migrations) Work Unit at the **critical** tier — a query-performance dimension the mobile/web perf lenses never covered.
- **Web-stack detection in `project-detect.sh`** — additive `domain` field (`mobile | web | desktop | unknown`) detecting Vite / TanStack / Refine / Next / Astro, so a web/admin project's reviewer `--default-domain` derives as `web` instead of defaulting to mobile. Fully backward-compatible (no existing field changed or removed).

### Fixed

- **Stack-aware security-review routing for web/admin** — the adversarial reviewer roster mis-routed Vite + TanStack + Refine admin files (`src/routes/`, `src/resources/`, Refine `data`/`accessControl`/`routerProvider`) to the **mobile** Security reviewer: they matched neither the mobile nor the web classifier and fell through to a mis-detected mobile default-domain. The `web` DOMAIN_RULES now self-identify the admin stack, so those files get `web-security` regardless of default-domain.
- **`SECURITY DEFINER` example modeled a search-path-hijack anti-pattern** — the `is_admin()` helper in `supabase-expert` now pins `SET search_path = ''` and schema-qualifies `public.user_roles` (fixes the Supabase-linter `function_search_path_mutable` footgun).

### Changed

- De-hardcoded "Mobile Security" in the `adversarial-code-review` guidance; `--default-domain` is now tied to `project-detect`'s `domain` field (a web/admin project MUST be `web`).
- Regenerated the Codex plugin (`plugins/tl-telar/`, `.codex/agents/*.toml`) and GitHub Pages docs to v0.17.0.

## [0.16.0] - 2026-07-21

### Added

- **Full web-side agent/skill parity** — the web stack (Vite + React/TS, TanStack, Refine, Astro, shadcn/Radix + Tailwind v4) now has first-class UI/design ownership on par with the mobile roster, closing gaps surfaced while onboarding a real consumer app (`talent-portal`). Agent count 48 → 51, skill count 122 → 126.
  - **`web-ui-ux-specialist`** (agent) — web UI/UX owner: responsive layout (grid/flex/container queries), shadcn/Radix composition, loading/empty/error state UX, react-hook-form + zod form UX, i18n/RTL-aware layouts. Previously web UI had no dedicated owner (mobile had `mobile-ui-ux-specialist`).
  - **`web-design-system-architect`** (agent) — owns the web design system: Tailwind v4 `@theme` ↔ CSS-variable tokens, shadcn theming, and a single cross-platform token source (`src/shared/design-tokens`) that codegens both web CSS and Flutter Dart, plus whitelabel/per-vertical theming. Web counterpart to `mobile-design-system-architect`.
  - **`web-screen-builder`** (agent) — builds full web routes/pages end to end from a spec across substrates (TanStack Router file route / Astro page / Next route), with data loading, shadcn composition, states, and tests. Web counterpart to `mobile-screen-builder`.
  - **`refine-admin-patterns`** (skill) — the previously-missing Refine build coverage: `resources`-driven CRUD, Supabase `dataProvider`/`authProvider`/`accessControlProvider` under anon-key + RLS, `useTable` on TanStack Table + shadcn, and an `i18nProvider` bridged to react-intl. Telar had Refine only in the E2E path, no build home.
  - **`web-design-system-tokens`**, **`web-component-scaffolding`**, **`web-prompt-to-screen`** (skills) — web equivalents of the mobile-only `design-system-persistence`, `component-scaffolding`, and `prompt-to-screen` skills (which, despite neutral names, were RN/Flutter-only in their bodies).

### Changed

- **`admin-panel-architect` broadened to "Vite + TanStack **or** Refine"** — added `refine`/`refinedev` tags, Refine-on-Supabase capabilities/useWhen, a TanStack-vs-Refine decision-framework, and a minimal Refine resource + Supabase dataProvider Core Pattern that cross-references `refine-admin-patterns`. Existing TanStack content unchanged (additive).
- Regenerated `AGENTS.md` and the Codex plugin (`.codex/agents/*.toml`, `plugins/tl-telar/`) so both the Claude and Codex hosts see the 51-agent / 126-skill roster.

## [0.15.0] - 2026-07-19

### Fixed

- **External-tools dispatcher could not find its adapters inside the generated Codex plugin** — the plugin generator (`scripts/generate-codex-plugin.js`) flattens nested orchestration skills, so `skills/orchestration/external-tools/adapters/` becomes `skills/orchestration-external-tools/adapters/`, but the dispatcher was copied verbatim with a hardcoded nested `ADAPTERS_DIR`. As a result `external-tools health` reported `"adapter file missing"` for every adapter inside the installed plugin even though the adapter scripts were present and both the Claude and Codex adapters were ready.
  - `scripts/tl-telar-external-tools.sh` now resolves `ADAPTERS_DIR` by probing candidate layouts in priority order — canonical nested (dev/source), generated-flattened (`orchestration-external-tools`), then the packaged `source/` subtree — picking the first that actually contains adapters (sentinel `_common.sh`), and falling back to the canonical path so the existing "adapter file missing" error still fires loudly when nothing is found.
  - New parser-free `resolve-adapters-dir` subcommand exposes the resolution seam, and `health` output now includes the resolved `adapters_dir` for observability.
  - New regression test `tests/workflow/external-tools-adapters-dir.test.js` locks the resolver across both packaging layouts (runs in CI, which globs `tests/**/*.test.js`).

### Changed

- **`release-on-merge.yml` now supports patch (and explicit minor/major) releases.** The version step is file-authoritative: when the committed `.claude-plugin/plugin.json` version is valid semver and strictly ahead of the latest tag, that version is released verbatim (so a manual patch bump ships as a patch, which the old auto-minor-only path could not express). When `plugin.json` is not ahead (a forgotten bump), it falls back to the historical unbounded auto-minor increment, so existing behavior is preserved and every merge to `main` still cuts a release.

## [0.14.0] - 2026-07-19

### Added

- **Dual-host orchestration (Claude + Codex)** — the same project can now be driven natively by EITHER agentic host, with a **symmetric** role roster so neither vendor is permanently secondary (previously the roster hardcoded Claude as moderator/architect and Codex could only be a second-vote reviewer).
  - **`runtime.host` + host resolution** — new `runtime: { host: auto|claude|codex, host_env: TL_TELAR_HOST }` block and a `resolve-host` subcommand in `scripts/tl-telar-external-tools.sh`. Precedence: `--host` > `$TL_TELAR_HOST` > `runtime.host` (≠ `auto`) > runtime detection (`CODEX_*` / `CLAUDECODE`) > legacy `claude`.
  - **Symmetric `routing.profiles.{claude,codex}`** — primary roles (architect/moderator/developer/tester) resolve to the ACTIVE host's own models; `reviewer` lists the independent cross voices. Host-aware `resolve-role --host <h>` reads the active profile and falls back to `routing.roles` when no profiles exist. **Codex can now be moderator/architect/implementer**, with Claude + GPT-5.6 as reviewers.
  - **The anti-nest rule** — `models_registry` entries carry a home `host`; a model whose home host equals the active host runs NATIVELY in-harness (Claude → Task at tier; Codex → in-harness), every other model runs via its adapter. A host never nests its own CLI.
  - **External `claude.sh` adapter** — first-party sibling of `compat.sh` (no endpoint swap) that drives the native `claude` CLI so a **Codex host can call Claude for cross-model review**. Health reports `unavailable` on a Claude host (anti-nest backstop).
  - **New model tiers** — `gpt-5.6-terra` (Sonnet-class; the Codex `developer` default) and `gpt-5.6-luna` (Haiku-class) added to the registry. (`gpt-5.6-codex` was never a real model — Codex is the harness, not a tier — and is gone.)
  - **Orchestration mutex** — `scripts/tl-telar-orchestration-lock.sh` writes `.tl-telar/context/orchestration-lock.json`: atomic acquire, re-entrancy, stale-lock takeover, explicit takeover, heartbeat, and ownership-checked release — so two hosts never orchestrate the same plan at once.
  - **Per-role effort** — profiles set reasoning effort per role (architect + reviewer = `xhigh`, moderator = `high`, developer + tester = `high`), overriding the registry default; the escalation ladder bumps effort before switching models.
  - New offline tests: `external-tools-host.test.sh`, `external-tools-host-scenarios.test.sh`, `external-tools-codex-defaults.test.sh`, `orchestration-lock.test.sh` (host resolution + precedence, symmetric profiles, anti-nest, Codex-as-moderator scenarios, lock lifecycle).

### Changed

- Default reviewer roster is now **Claude Opus 4.8 + GPT-5.6 Sol at `xhigh`** (Gemini stays in the registry but is no longer a default reviewer).

### Backward compatibility

- Fully compatible: a config with no `runtime` + no `routing.profiles` keeps the previous Claude-primary behavior via the `routing.roles` fallback (verified by the existing `external-tools-routing.test.sh`, unchanged and green).

## [0.13.0] - 2026-07-18

### Added

- **Hybrid multi-model roster + config-only model onboarding** — the external-tools layer becomes model-agnostic so onboarding/swapping a frontier model is a YAML edit, not a code change (keeping pace with the constant stream of new models).
  - **Config-driven routing** — the valid external-tool set is now the `adapters.*` keys (the hardcoded `codex|gemini` list is gone from `scripts/tl-telar-external-tools.sh`); `--tool auto` walks `routing.escalation_order` (previously a dead config key) picking the first enabled+healthy adapter.
  - **`routing.roles` + `routing.models_registry`** — a small "virtual software team" role taxonomy (`architect`, `moderator`, `developer`, `reviewer`, `tester`) mapped to models, resolved deterministically via a new `resolve-role` subcommand. Curated default roster ships (Fable 5 → plan/moderation, Opus 4.8 → implementation, Opus 4.8 + GPT-5.6 Sol → review). Config is the single source of truth; interactive `/orchestrate` may offer an opt-in override menu that writes back to the config; headless/`resume` runs never prompt.
  - **Generic `compat.sh` adapter** (first-party, not vendored) — drives the `claude` CLI headless with a swapped Anthropic-compatible endpoint, so any Anthropic-compatible model (e.g. **Kimi K3** via Moonshot) runs the full agentic harness. Its cost extractor lives in the adapter, not in vendored `_common.sh` — new providers onboard without touching vendored code.
  - **Kimi K3 onboarded (disabled by default)** — `adapters.kimi` (type `compat`) + registry entry + cross-model review-matrix row. Held out of the correctness-critical implementer seat pending independent verification (~2026-07-27); available as an advisory reviewer.
  - **Budget $0-trap fixed** — `scripts/estimate-cost.sh` now takes per-adapter pricing (`adapters.*.pricing`) and **fails closed** on unknown/undeclared pricing; the dispatcher records the conservative per-task cap instead of a silent $0 that bypassed the budget circuit breaker. New `gpt-5.6-codex`/`gpt-5.6-sol`/`kimi-k3` price rows.
  - New tests: `estimate-cost.test.sh`, `external-tools-routing.test.sh`, `external-tools-compat.test.sh` (offline coverage of pricing fail-closed, config-driven routing, role resolution, compat health + cost extraction).

### Changed

- Renamed the execution-state `Writer Model` column → `Developer Model` and the "writer-cannot-be-reviewer" rule → "developer-cannot-be-reviewer" across the orchestration skills/agent/templates, aligning with the `developer` routing role.
- `scripts/tl-telar-reviewer-roster.js` no longer hardcodes `opus`; it takes `--model` (default `opus`) so the Claude reviewer tier comes from `routing.roles.reviewer` via `resolve-role`.
- **Benchmark-informed default roster** (see `RESEARCH-hybrid-models.md` §7 live benchmark): implementation `developer` = Sonnet 5 (high) default → Opus 4.8 (high) escalation for critical WUs → Kimi K3 (max) opt-in `$0` cost mode; `reviewer` = Opus (best-calibrated) + GPT-5.6-sol (sharp second). Added an `effort` field to `routing.models_registry` (Sonnet/Opus/Fable → high, GPT-5.6-sol → xhigh, Kimi K3 → max) and an `options` list to roles, both surfaced by `resolve-role`. GPT-5.6-sol needs codex ≥ 0.144 and its effort ladder is low<medium<high<xhigh<max<ultra (default is `low` — set it explicitly).

### Fixed

- `parse-verdict` now unwraps agent-stream envelopes (Strategy 0): a correct `{verdict,…}` nested inside a Codex JSONL `agent_message.text` string (or a claude `-p` `.result`) was previously reported `UNKNOWN` because the brace-scanner cannot see a verdict key buried in an escaped string. Surfaced by a live cross-model review (Codex returned a correct `FAIL` that the gate mis-read). Covered by `external-tools-parse-verdict.test.sh`.

## [0.12.0] - 2026-07-17

### Added

- **Risk-tiered per-WU review** — the adversarial code-review roster now scales with each Work Unit's `risk_tier` instead of firing the full lens set on every change. The philosophy: front-load rigor into the plan (where a defect is cheap to fix), keep implementation review thin, and escalate only where risk warrants it.
  - **`risk_tier` (trivial | standard | critical)** on the Work Unit schema, derived at decomposition from blast radius + `file_scope` sensitivity + size. `scripts/tl-telar-reviewer-roster.js` gained `--risk-tier`: `trivial` → Code-only; `standard` (default) → Code + Maintainability + Security (only on the sensitive-path floor or a high-stakes backend/Rust/desktop domain) + BackendCorrectness; `critical` → the full roster (adds FrontendUX + Accessibility + Performance). A pure UI change drops from ~6 reviewers to 1–2 at standard tier while a critical change keeps the full set.
  - **Sensitive-path Security floor** — any `file_scope` path touching auth / oauth / session / token / jwt / password / secret / crypto / payment / billing / migration / `.sql` / rls / acl / access-control (matched camelCase-aware) forces a Security reviewer on **every** tier, never droppable — the guardrail against a small diff to critical code being under-reviewed.
  - **Mandatory plan-rigor fields** — `data_contracts`, `edge_cases`, and `test_plan` are now required on every code-bearing Work Unit; the `plan-review-gate` Completeness reviewer FAILs a plan that leaves them vacuous, and rejects an under-tagged `critical` WU (RISK-TIER HONESTY gate).
  - **Incremental sticky-pass retries** — on a review FAIL, only the failing reviewer(s) plus any prior-PASS reviewer whose concern intersects the fix diff re-run; the rest keep their PASS. `critical`-tier Security is never sticky. Cross-model (Codex/Gemini) second review re-runs targeted at the fix.
  - **Critical-tier qualitative escalation** — a `critical` WU adds an up-front design-review gate, mandatory negative/adversarial tests, CI lenses flipped strict, an adversarial cross-model prompt, and a forced human checkpoint (four-eyes) — escalating the *quality* of scrutiny, not just the reviewer count.
  - New `review` block + `enforcement.security_command`/`security_strict` in `tl-telar-thresholds.json` documenting the tier policy and the Katman-1 CI lenses (axe / perf-budget / semgrep) that standard-tier review relies on instead of LLM specialists.
  - Cross-model second review remains config-gated (`external-tools.yaml`), **not** tier-gated: when enabled it runs on every WU regardless of tier.

### Changed

- `adversarial-code-review`, `orchestrated-execution`, and the `orchestrator` agent updated to thread `risk_tier` into the Phase-3 roster and to run incremental (not full-roster) re-review on retry. Docs (`README`, `docs/orchestration.html`, `CLAUDE.md`) updated to describe the risk-tiered roster.

## [0.11.0] - 2026-07-14

### Added

- **Web E2E testing capability** — a reusable, stack-aware end-to-end testing capability for the modern React web stack (React 19 + Vite + Refine / TanStack Router + TanStack Table + shadcn/ui + Supabase + Playwright), codifying proven, ADR-backed harness patterns rather than importing generic tooling.
  - New skills: **`supabase-e2e-harness`** (the Arrange/Act test-data model — `service_role` provisions data, every act runs through real UI + RLS; plain-`fetch` factory instead of `supabase-js`; `runId` namespacing instead of teardown), **`web-e2e-locators`** (stable `data-testid`/role locators + no-fixed-sleep waiting for shadcn/Radix, TanStack Table/Query, react-hook-form/zod), **`web-e2e-catalog`** (scenario matrix + `@smoke`/`@basic`/`@full` tag taxonomy + phased regression orchestrator + multi-baseURL Playwright config), and **`web-e2e-review`** (24-pattern P0/P1/P2 silent-always-pass anti-pattern gate, including a `service_role`-in-act violation check).
  - New agent **`web-e2e-testing-expert`** (a web sibling of `mobile-e2e-testing-expert`) driving the four skills, with Refine/TanStack route discovery and the official Playwright agents (Planner/Generator/Healer) + MCP live-verification engine.
  - New command **`/tl-telar:setup-web-e2e`** — a 4-phase scaffold (detect stack → scaffold factory + config → generate first scenario → wire CI + review).
  - `web-testing` skill extended with an E2E-engine section (official Playwright agents vs MCP live-verify); `setup-e2e` now routes web apps to `setup-web-e2e`; `iterative-build-loop` gained a browser-verification path (Playwright MCP) alongside simulator verification.

## [0.10.0] - 2026-07-14

### Added

- **Maintainability reviewer + `clean-code` skill** — a software-design-literature-grade code-quality gate. New always-on `Maintainability` reviewer (rubric `maintainability-design-adversarial-rubric.md`) catches duplication (textual + semantic), bloat, Fowler smells, and SOLID/coupling defects as BLOCKING failures and surfaces reuse/refactor suggestions (e.g. "extract this widget to `common`") as non-blocking ADVISORY findings — balanced by binding do-not-over-apply guardrails (Metz wrong-abstraction, YAGNI scope, Muratori). Shared `clean-code` authoring skill wired into the orchestrated-execution IMPLEMENT preamble and 14 code-writing agents; FrontendUX + BackendCorrectness rubrics, the `review-code` command, and review-gates Stage 2 gained reuse/duplication checks; advisories are surfaced to the user (non-blocking).

## [0.9.0] - 2026-07-08

### Added

- **OKF knowledge layer** — first-class support for the newly announced [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog) (OKF v0.1): an optional `docs/knowledge/` domain-knowledge bundle that agents read for orientation before touching a table or schema, while ADRs and the schema spec remain the source of truth.
  - `okf-knowledge-curator` agent — cross-cutting campaign work (bulk-produce concepts, drift-lint, cross-link the concept graph); routes high-stakes concepts (Access Policy / Invariant / Compliance Control) to adversarial review; no-op if the project ships no bundle.
  - `okf-knowledge-authoring` skill — the shared authoring contract (frontmatter + required non-empty `type`, `# Citations` origin, one-way authority, PII boundary, cross-linking, pre-merge validation checklist).
  - Consumer rule wired once into the orchestrated-execution IMPLEMENT preamble — every Work Unit implementer reads the relevant concept before touching a table; generic and conditional (no-op without a bundle), never duplicated per-agent.

### Changed

- Counts synced to 47 agents / 117 skills across manifests, README, CLAUDE.md, and the documentation site (agent + skill cards).

## [0.8.0] - 2026-07-06

### Added

- Five web/desktop agents to balance the mobile-heavy roster: `desktop-expert` (Electron & Tauri), `web-frontend-expert` (framework-agnostic React/TS), `web-security-architect` (opus), `web-performance-optimizer`, `web-accessibility-expert`.
- Three framework-agnostic web skills: `web-state-management`, `web-animations`, `web-testing`.

### Changed

- Counts synced to 46 agents / 116 skills across manifests, README, CLAUDE.md, and the documentation site (agent cards + skill entries); `orchestrator` description de-mobiled.

## [0.7.0] - 2026-07-06

### Added

- Per-agent model tiering (frontmatter `model:`; opus/sonnet/haiku) and Opus-pinned adversarial reviewers, plus Codex per-agent `model_reasoning_effort` tiering.
- Stack-aware adversarial reviewer roster resolver (`scripts/tl-telar-reviewer-roster.js`) that selects reviewers by Work-Unit file scope across mobile, web, backend-data, rust, and desktop domains.
- Domain review rubrics: web-security, backend-data-security, web-accessibility, rust-safety, web-performance, backend-correctness, frontend-ux, and desktop-security; generic code rubric extended with simplicity/coupling criteria.
- CI workflow (`.github/workflows/ci.yml`) on pull requests to `main`/`develop`: unit test suites, agent/skill/blueprint validation, and a Codex-artifact drift guard that regenerates `.agents/`, `.codex/`, and `plugins/tl-telar/` and fails if they diverge from source.

### Changed

- De-mobiled the framework identity across the README, docs site, and manifests — Telar is a multi-domain (mobile/web/Rust/desktop) framework, not mobile-only.
- Renamed cross-cutting agents to drop the misleading `mobile-` prefix: `orchestrator`, `architect-adversarial`, `knowledge-curator` (genuine mobile specialists keep the prefix).
- Codex plugin curation: internal-only agents excluded from the installable skill channel; trimmed the `source/skills` copy to the referenced orchestration subtree.
- Honest Codex-host gate degradation: probe for subagent support, else emit a DEGRADED banner instead of a faked single-reviewer pass.
- Finalized Codex install guidance across the README and documentation site (marketplace ref commands; plugin install distinguished from the optional `adapters.codex` delegation).

## [0.6.0] - 2026-07-05

### Added

- Codex-compatible plugin distribution generated from the same Telar source files as the Claude plugin.
- Codex marketplace metadata, installable plugin manifest, generated skills, and generated custom-agent TOML files.
- README and documentation-site installation guidance for both Claude Code and Codex, including repository-based Codex marketplace commands.

### Fixed

- External-tools health now works in Codex read-only sandbox mode without creating temporary project files.
- Codex orchestration packaging now includes the source agents, commands, scripts, resources, rules, hooks, templates, and original Telar orchestration skill sources needed by workflow gates.

## [0.5.0] - 2026-07-03

Adds opt-in adoption of newer Claude Code native capabilities (Dynamic Workflows for the plan-review gate, git-worktree isolation for parallel Work Units), all capability-gated and fail-closed so older Claude Code degrades to the current behavior with no change.

### Added

- **`cc_features` config block** (`.tl-telar/external-tools.yaml`): opt-in adoption of newer Claude Code native capabilities, following the existing adapters idiom. `enabled` is *intent*, not capability — a feature activates only when `enabled: true` **and** a runtime capability probe confirms it, otherwise the orchestrator falls back to the current-behavior path (fail-closed), logs a one-line advisory, and never hard-fails on absence. Defaults are `true` because every path degrades gracefully on older Claude Code. Keys: `cc_features.dynamic_workflows.{enabled,on_unavailable}`, `cc_features.worktree_isolation.{enabled,on_unavailable}`.
- **`scripts/tl-telar-cc-features.sh`** — deterministic gating resolver that turns the prose "enabled-is-intent, fail-closed" rule into one tested code path. `resolve`/`decision` subcommands take the runtime capability probe result (only the agent can see tool/worktree availability) and emit `active | fallback | blocked`. The plan-review skill and the orchestrator's Step 5b now call it instead of hand-reasoning the flag/capability logic. Matrix-tested: `tests/workflow/cc-features.test.sh` (21 cases: enabled × capability × on_unavailable) and `tests/workflow/cc-features-integration.test.sh` (7 cases chaining config → resolver → scheduler `--isolate`, proving the two features gate independently).
- **Plan review gate — Dynamic Workflow path** (`skills/orchestration/plan-review-gate/workflow/plan-review.mjs`): a deterministic Workflow script that runs the 3 adversarial reviewers via `parallel()` with schema-validated verdicts and returns the identical aggregated verdict object the prose gate produces. The skill now selects a prefer-workflow-else-prompt substrate: when the `Workflow` tool is available and `cc_features.dynamic_workflows.enabled` is true it uses the script; otherwise it runs the unchanged agent-prompt path. `references/reviewer-prompts.md` and `references/verdict-schema.md` remain the single source of truth for both paths.
- **Worktree isolation for parallel WU execution** (`cc_features.worktree_isolation`): when active, each Work Unit runs in its own git worktree so WUs with **overlapping** `file_scope` run concurrently — relaxing the disjoint-file-scope constraint that previously serialized them. The scheduler (`tl-telar-wu-scheduler.js`) gains a pure `isolateFileScope` mode (opt-in via `--isolate`; default off, existing tests unchanged) that skips only the file-conflict gate — deps, concurrency cap, critical-path order, and cycle detection are identical. The orchestrator adds a fail-closed capability preflight (Step 5b), spawns WU Tasks with `isolation: worktree`, and merge-backs each WU's `wu-<id>` branch with `git merge --squash` (staged, uncommitted — `ben yapacagim` preserved), routing merge conflicts through the existing retry/escalate loop. New `.worktreeinclude` template + `.claude/worktrees/` gitignore entry. New `tests/workflow/isolation.test.js`.

### Notes

- **Min Claude Code version:** the Dynamic Workflows path requires a Claude Code build that exposes the `Workflow` tool; worktree isolation requires `isolation: worktree` support. Both are **capability-gated and fail-closed** — on older builds the plan gate runs the prose path and WU execution runs disjoint-scope serialization, with no behavior change. Defaults are `enabled: true` because absence degrades safely.

## [0.3.1] - 2026-07-03

### Added

- **Configuration reference** (`docs/configuration.md`): comprehensive single-source doc covering every key in `.tl-telar-thresholds.json` (coverage, performance, size, accessibility, autonomy, execution, enforcement) and `.tl-telar/external-tools.yaml` (adapters, routing, budget, cross-model review matrix), plus hardcoded values and auto-managed state files.
- Link to configuration reference from README.

### Fixed

- **Dispatcher timeout bug**: `timeout_seconds` from `external-tools.yaml` was read but never forwarded to the adapter — adapters always used the 300 s default regardless of config. The dispatcher now reads `adapters.<tool>.timeout_seconds`, validates it, and passes `--timeout` to the adapter.
- **Layer-B hard timeout wrapper**: dispatcher wraps the adapter invocation with system `timeout`/`gtimeout` when available, so a hung adapter process (e.g. MCP transport glitch) cannot block indefinitely even if the adapter's own `safe_invoke` fails to fire.
- **Timeout envelope synthesis**: when the outer wrapper kills the adapter before it can emit JSON, the dispatcher synthesises a well-formed `error_type: "timeout"` envelope so callers always receive parseable output.

## [0.3.0] - 2026-07-02

Adds Work Unit-level parallelism to orchestrated mode — independent Work Units now run concurrently.

### Added

- **Work Unit-level parallelism for orchestrated mode.** A portable, pure Node scheduler (`scripts/tl-telar-wu-scheduler.js`) computes a readiness frontier from each WU's existing `deps` and `file_scope`, so independent Work Units run as concurrent background `Task()`s instead of one at a time. Deadlock-free by construction (atomic, all-or-nothing file-scope acquisition), with critical-path ordering and a plan-time ambiguity check (two dependency-unordered WUs writing the same path). The orchestrator recomputes the frontier on every WU completion.
- `execution.max_parallel_wus` threshold (default 3) to cap orchestrator concurrency, in `.tl-telar-thresholds.json` and the framework-aware `setup-orchestration` output.
- Multi-WU execution-state format (`## Active Work Units`, multiple `IN-PROGRESS` rows) with scheduler-driven resume and crash reclamation of orphaned WUs.
- `tests/workflow/` suite (parse, readiness, diamond-DAG integration, CLI smoke) covering the scheduler end to end.

### Changed

- The orchestrator's WU execution step is now a continuous-frontier dispatch loop; the `recovery` skill and `execution-state.md` template were reconciled to the multi-WU model. Single-WU plans behave exactly as before.

## [0.2.0] - 2026-07-02

Adds a companion web stack and a Rust service layer alongside the existing mobile agents.

### Added

- 4 new agents: `astro-web-expert`, `nextjs-web-expert`, `admin-panel-architect`, `rust-service-architect`.
- 18 new skills covering Astro (SEO/OG, content performance), Next.js/Tailwind/shadcn, a Vite + TanStack Router/Query/Table admin panel with Supabase (anon key + RLS only, TUS resumable uploads, Tremor charts, FormatJS/Lingui i18n with RTL-readiness), and a narrow-topic Rust/axum/sqlx service breakdown (routing, sqlx patterns, service architecture, testing pyramid, deployment).
- Totals: 41 agents (was 37), 113 skills (was 95).

## [0.1.0] - 2026-06-25

Initial release.

Telar is a multi-agent engineering framework for Claude Code that takes a feature
from idea to production — orchestrated planning, adversarial review gates, a
persistent knowledge base, and cross-model verification. Its first edition targets
cross-platform mobile (React Native & Flutter) with deep native integration.

### Added

- 37 agents, 95 skills, 23 commands, 4 hooks, 7 rules, 19 scripts.
- Orchestrated 4-phase execution loop (IMPLEMENT / VALIDATE / REVIEW / COMMIT) per work unit.
- Adversarial plan review gate (3 fresh reviewers) and collaborative 6-reviewer design gate.
- Knowledge base: typed JSONL facts auto-primed into context each session; populated via `/tl-telar:self-reflect`.
- 3-file state persistence under `.tl-telar/` with a SessionStart hook that re-primes context after compaction or restart.
- Authoring kit under `templates/` (requirements, epic, worked example) for `/tl-telar:orchestrate` inputs.
- External AI layer (Codex/Gemini adapters) with a budget circuit breaker and cross-model review — disabled by default.
