# Telar

> **The agentic engineering framework** — plan, build, review, and ship, with agents.
> By Zeki Yugnak · v0.20.0 — 51 agents, 135 skills, 24 commands, 6 hooks, 7 rules, 49 scripts

Telar is a multi-agent engineering framework for Claude Code, Codex, and Pi that takes a feature from idea to production — orchestrated planning, adversarial review gates, a persistent knowledge base, cross-model verification, and a new OKF domain-knowledge layer. It spans cross-platform apps end to end: **mobile** (**React Native** & **Flutter**) with deep native integration, **web** (**Astro**, **Next.js**/Tailwind/shadcn, **Vite**/TanStack admin panels), **Rust** service layers, and **desktop** — with stack-aware orchestration, reviewers, and rubrics across every domain.

**Config-driven hybrid model roster (v0.13):** assign the best model to each pipeline role — `architect` / `moderator` / `developer` / `reviewer` / `tester` — in `external-tools.yaml`, and mix Claude (Sonnet 5 / Opus 4.8 / Fable 5), **GPT-5.6-sol** (via the Codex adapter) and **Kimi K3** (via a native `kimi` CLI adapter or a generic Anthropic-compatible `compat` adapter) freely. Onboarding a new model is a YAML edit, not a code change; pricing is fail-closed and reviews stay cross-model. Benchmark-tuned defaults: **Sonnet 5 (high)** implements, **Opus 4.8 (high)** escalates on critical work, **Kimi K3** is an opt-in `$0`-marginal cost mode, and review runs **Opus + GPT-5.6-sol** in parallel.

**Dual-host — Claude *or* Codex (v0.14):** the same project can be driven natively by **either** agentic host. `runtime.host` + symmetric `routing.profiles` give each host its own roster — the active host plays architect/moderator/developer, the other vendor reviews cross-model — so neither is permanently secondary. **Codex can now be the moderator/implementer** (`gpt-5.6-terra` for implementation, `gpt-5.6-sol` for architecture/moderation at `xhigh`), with **Claude reached via a first-party `claude.sh` adapter**. The **anti-nest rule** (a model whose home host is the active host runs in-harness; everything else via its adapter) keeps a host from re-invoking its own CLI, and a `.tl-telar/context/orchestration-lock.json` mutex stops two hosts from orchestrating the same plan. Configs without `runtime`/`profiles` keep the previous Claude-primary behavior.

## 📖 Full documentation

**[zekiyugnak.github.io/telar-framework →](https://zekiyugnak.github.io/telar-framework/)**

The full reference — every agent, skill, command, and rule, plus the orchestration deep-dive and end-to-end examples — lives on the documentation site. This README is just the entry point.

| | |
|---|---|
| [Getting Started](https://zekiyugnak.github.io/telar-framework/getting-started.html) | Install and run your first command |
| [Agents](https://zekiyugnak.github.io/telar-framework/agents.html) | 51 specialized subagents |
| [Skills](https://zekiyugnak.github.io/telar-framework/skills.html) | 134 reference modules (incl. 7 vendored third-party) |
| [Commands](https://zekiyugnak.github.io/telar-framework/commands.html) | 24 slash-command workflows |
| [Rules](https://zekiyugnak.github.io/telar-framework/rules.html) | 7 always-on standards |
| [Orchestration](https://zekiyugnak.github.io/telar-framework/orchestration.html) | The opt-in pipeline, in depth |
| [Examples](https://zekiyugnak.github.io/telar-framework/examples.html) | End-to-end command flows |
| [Configuration](https://zekiyugnak.github.io/telar-framework/configuration.html) | All config keys — `.tl-telar-thresholds.json` and `external-tools.yaml` (incl. `cc_features`) |
| [Pi guide](docs/pi.md) | Light, Orchestrate, role and recipe configuration, and live-provider limits |
| [Third-party](third-party/README.md) | Vendored design skills, reference-only tools (brand-identity, Awwwards MCP) and the oil-ui warning; provenance in [`SOURCES.md`](third-party/SOURCES.md) |

## Installation

### Claude Code

```bash
# Add the marketplace
claude plugin marketplace add zekiyugnak/telar-framework

# Install the plugin
claude plugin install tl-telar@telar
```

After installation, restart Claude Code to load the plugin. All commands are namespaced under `/tl-telar:`.

### Codex

Install the generated Codex plugin from the Telar GitHub marketplace:

```bash
# Latest development build
codex plugin marketplace add zekiyugnak/telar-framework --ref develop
codex plugin add tl-telar@telar
codex plugin list --marketplace telar
```

For the stable `main` branch, use:

```bash
codex plugin marketplace add zekiyugnak/telar-framework --ref main
codex plugin add tl-telar@telar
```

If you previously added the marketplace with another ref, refresh it before reinstalling:

```bash
codex plugin remove tl-telar@telar
codex plugin marketplace remove telar
codex plugin marketplace add zekiyugnak/telar-framework --ref develop
codex plugin add tl-telar@telar
```

Start a new Codex thread and invoke Telar with `@tl-telar` or specific bundled skills such as `$create-app`, `$review-plan`, or `$orchestrate`.

If you already have a user-level Codex skill with the same name, prefer `@tl-telar` so Codex resolves the Telar plugin context.

Codex plugin installation is separate from the optional `adapters.codex` entry in `.tl-telar/external-tools.yaml`. The plugin loads Telar into Codex; the adapter lets Telar delegate selected orchestration work to the Codex CLI when explicitly enabled.

**Roles and review on Codex (experimental, not yet tried in a live Codex session).** Claude Code is the main host. On Codex the `$telar-flow` skill follows the same flow:

- The scripts only know that Codex is the host when they get `--host codex`; the commands in the `$telar-flow` skill contain it. With it, the select, ask, write and review scripts do not start GPT models a second time through the Codex CLI: GPT works through Codex's own agents, and it never counts as an independent reviewer of code that GPT wrote. Opus reviews that code. Without `--host codex` the scripts behave as they do on Claude Code. The `$orchestrate` workflow does not use this option.
- Opus runs through `claude -p`, only with a confirmed claude.ai subscription login (`claude auth login`) and a positive report that usage credits are off. API keys are not passed on. If subscription or credits status cannot be confirmed, the review stops before sending content.
- Claude must read the change. A review in which it did not open the patch counts as an error, and refused reads are listed as warnings.
- Inside Claude Code `--host codex` is refused. An editor terminal with the Claude Code extension counts as inside, so start Codex from another terminal.
- On this review route, Claude is the base reviewer. It needs no entry in `~/.telar/models.json` or permission in the project's `.tl-telar/models.json`. Optional external providers are off until you enable and authorize them.
- The review command needs the network and the Claude login, so Codex has to run it outside its sandbox, which needs your approval.
- The short flow reminder is a plugin hook. Codex does not run plugin hooks until you have reviewed and trusted them with `/hooks`. Without that, `$telar-flow` still works.

### Pi

Install from GitHub with Pi 1.8.0 or later:

```bash
# Stable release
pi install git:github.com/zekiyugnak/telar-framework@v0.20.0
```

For the development channel after Pi support has landed in `develop`:

```bash
pi install git:github.com/zekiyugnak/telar-framework@develop
```

Start Pi from your project root (or run `/reload`). Sign in with `/login openai-codex`, select a native Codex model with `/model` (start with the newest available Sol), and check `/telar-status`. Your active model supervises. ChatGPT OAuth is required, but it does not prove your billing plan. Telar commands on Pi do not use Claude or API keys.

**Light** is the default: recipes guide work and local checks without starting orchestration. **Orchestrate** is explicit: `/telar-orchestrate <request>` runs the gated workflow and `/telar-resume` continues an incomplete run. `.tl-telar/pi-roles.json` keeps exact `provider/model` choices, and `.tl-telar/workflow-recipes.json` defines named recipes from registered steps. Difficulty and risk are separate.

For Codex-written work, independent review needs authorized Gemini through `agy` **and** proof of its active subscription route. The current adapter cannot provide that proof; Telar sends no content to it. Light reports missing independent review, and Orchestrate blocks without the required independent gates. Pi is experimental: scripted stand-ins do not establish live end-to-end Orchestrate success. See the [Pi guide](docs/pi.md) and [verification contract](docs/workflow-v2-evidence.md).

## Configure external model providers

These settings control external provider dispatch, not the active native model in Codex or Pi. Claude is the base provider for the Claude Code and Codex review workflow; it is not a Pi route. Other external providers (Codex, Gemini, Kimi) are off until enabled, and project files require project authorization. Two files do this:

| File | Who writes it | What it holds |
|------|---------------|---------------|
| `~/.telar/models.json` | you | `enabled`, plan ids that are paid (`paidTiers`), the quota reserve (`reservePercent`), the program path (`program`), and `roles` |
| `<project>/.tl-telar/models.json` | you, per project; git must ignore it | `allow` (`read` for review and plan critique, `write` for code writing), `allowFreePlan`, optional `roles` |

Minimal example for Codex (review only):

```json
// ~/.telar/models.json
{ "providers": { "codex": { "enabled": true } } }

// <project>/.tl-telar/models.json
{ "allow": { "codex": ["read"] } }
```

For the external Codex adapter, sign in with `codex login` on a supported ChatGPT plan. The subscription runner does not pass API keys. `node scripts/tl-telar-models.js check` shows why an external provider is not ready and the Claude fallback for the Claude-based workflow. On Pi, use `/telar-status`; there is no Claude or paid API fallback.

What to know before you turn something on:

- Sol and the other Codex models can read files outside the project, and what they read goes to OpenAI. Codex allow rules (`*.rules`) make writing refuse to start and let a review run commands outside the sandbox, so do not give Codex code from outsiders.
- On the separate Claude Code and Codex routes, a free Gemini plan is treated as a place where the provider may read your code. Sending review code there requires `allowFreePlan`. Pi and the plan critic do not accept `allowFreePlan`.
- `reservePercent` keeps the last part of a quota for risky work (default 80). `100` removes that reserve.
- Not tried live: Sol writing with this code, `claude -p` from Codex, a paid Gemini plan, and Gemini web reads. Linux was not tried locally.

The details are in [docs/configuration.md](docs/configuration.md).

## Quick start

| Goal | Command |
|------|---------|
| New app from scratch | `/tl-telar:create-app [description]` |
| Add a feature | `/tl-telar:add-feature [feature]` |
| Run tests | `/tl-telar:test-app [scope]` |
| Code review | `/tl-telar:review-code [path]` |
| End-to-end orchestrated build | `/tl-telar:orchestrate <task>` |
| Release to stores | `/tl-telar:release-app` |

See the [command reference](https://zekiyugnak.github.io/telar-framework/commands.html) for all 24 workflows.

## Highlights

- **51 specialized agents** — mobile & native platform experts, native bridges, architecture, security, testing, release, orchestration; a full web stack (Astro/Next.js/Vite-TanStack plus a framework-agnostic React expert and web security/performance/accessibility specialists); Rust services; and desktop (Electron/Tauri).
- **135 skills** — reusable reference modules, decision frameworks, and ready-to-use feature blueprints for React Native, Flutter, the web stack, and Rust services, plus 7 vendored third-party design skills.
- **🆕 Third-party design skills (new)** — pinned, MIT-licensed copies of [dimensional-drawing](https://github.com/enesozturk/dimensional-drawing) (component spec sheets / redlines, optional motion film) and [design.how](https://github.com/arla6ka/design.how) (extract, audit, document and review a design system in a shipped web app), plus install notes for brand-identity, Awwwards MCP and a warning on oil-ui. See [`third-party/README.md`](third-party/README.md) and the provenance manifest [`third-party/SOURCES.md`](third-party/SOURCES.md).
- **Two-stage review gates** — requirement compliance and code quality, with adversarial and collaborative reviewers.
- **🆕 Risk-tiered review (new)** — rigor is front-loaded into the plan (mandatory `data_contracts`/`edge_cases`/`test_plan` per Work Unit, enforced by the plan gate), so implementation review stays fast. The per-WU adversarial roster scales with each WU's `risk_tier` — `trivial`→Code-only, `standard`→Code+Maintainability (UI a11y/perf handled by CI lenses), `critical`→full roster + up-front design gate + human checkpoint. A sensitive-path Security floor (auth/token/payment/migration/…) is never droppable by tier, retries re-review incrementally (sticky-pass), and cross-model review stays always-on when configured.
- **Orchestrated mode (opt-in)** — design + plan review gates, a 4-phase IMPLEMENT/VALIDATE/REVIEW/COMMIT loop, and blocking quality gates. Where parallel execution is supported, a readiness scheduler dispatches concurrent WUs whose dependencies are met and file scopes are disjoint (bounded by `execution.max_parallel_wus`). Pi runs work units sequentially. The orchestrator honors your git policy and never auto-commits.
- **Persistent knowledge base** — typed JSONL facts captured via `/tl-telar:self-reflect` and re-primed into context each session.
- **🆕 OKF knowledge layer (new)** — optional support for the [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog): a `docs/knowledge/` domain-knowledge bundle agents consult (orientation) before touching a table or schema, while ADRs and the schema spec stay the source of truth. Produced and kept healthy by the `okf-knowledge-curator` agent and the `okf-knowledge-authoring` skill; a no-op in projects without a bundle.
- **Optional external AI** — Codex/Gemini adapters with a budget circuit breaker and cross-model review (disabled by default).

## The workflow

1. **Explore** — read the existing codebase first (`codebase-first` rule)
2. **Requirements** — establish what to build in `REQUIREMENTS.md`
3. **Research** — decide how to build it in `RESEARCH.md`
4. **Plan** — break work into atomic tasks in `PLAN.md` + `PROGRESS.md`
5. **Build** — iterate with simulator verification
6. **Debug** — find the root cause before fixing
7. **Verify** — require fresh evidence before claiming done
8. **Review** — two-stage gates: requirement compliance + code quality

## Repository layout

| Directory | Contents |
|-----------|----------|
| `agents/` | 51 agent definitions |
| `skills/` | 135 skill modules (incl. `blueprints/`, `orchestration/` and vendored `third-party/`) |
| `commands/` | 24 slash commands |
| `rules/` | 7 always-on rules |
| `hooks/` | Session and pre-build hooks |
| `scripts/` | Automation and validation utilities |
| `resources/` | Decision trees, platform guides, checklists, rubrics |
| `docs/` | The documentation site (this is also published via GitHub Pages) |
| `third-party/` | Third-party guide (`README.md`) and provenance manifest (`SOURCES.md`) |

## Contributing

To extend the plugin: add agents in `agents/`, skills in `skills/`, and commands in `commands/`. Validate with the scripts in `scripts/` (`validate-agents.js`, `validate-skills.js`, `validate-blueprints.js`). See [`AGENTS.md`](AGENTS.md) for the auto-generated agent directory.

## License

MIT © 2026 Zeki Yugnak. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md); third-party provenance is in [`third-party/SOURCES.md`](third-party/SOURCES.md).
