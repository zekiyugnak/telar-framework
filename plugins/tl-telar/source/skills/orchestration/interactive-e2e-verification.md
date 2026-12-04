---
id: interactive-e2e-verification
category: skill
impact: HIGH
impactDescription: Keeps required browser acceptance from passing without observed user behavior on the approved candidate.
tags: [testing, playwright, browser, acceptance, verification]
capabilities:
  - Map browser scenarios to acceptance IDs and candidate-bound runtime evidence
  - Distinguish live browser exploration from repeatable CI tests
  - Block required browser proof when no approved runner or target is available
useWhen:
  - Verifying an interactive web change in a running application
  - A plan or the user requires manual browser E2E verification
  - A browser test is required but the tool or fixture may be unavailable
---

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
