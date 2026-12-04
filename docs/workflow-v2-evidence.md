# Workflow v2 evidence contract

This is the shared acceptance boundary for the next workflow revision. The current Claude Code, Codex and Pi workflows do not yet call it. Passing the shared evaluator is not a substitute for an installed-host test.

## Responsibilities

| Owner | Responsibility |
| --- | --- |
| Supervisor (active host model) | Clarify the request, choose existing roles, resolve or escalate findings. Cannot approve its own work or waive a required gate. |
| Scout / Researcher | Read-only discovery and supporting evidence; Scout is optional. |
| Architect | Produce a plan with acceptance IDs, expected behavior, allowed environment and proof methods. |
| Implementer | Change only approved scope. Own fixes, not verification status. |
| Tester / Verifier | Exercise behavior on the approved build, including interactive browser flows when required. Maintain repeatable regression tests separately. |
| Independent Reviewer | Review candidate and evidence in a fresh context without write authority. Pi requires a native reviewer from the other model family. |
| Runtime / Integrator | Bind approval, candidate, attempt and tool results; issue or refuse COMMIT-READY. |

## Contract and proof

`scripts/tl-telar-verification-evidence.js` exposes `verificationContractId(criteria)` and `evaluateAttempt(approval, attempt, events, readArtifact)`. Each criterion has a unique proof `id`, a `requirementId`, `method`, `environment`, `runnerId` and `expected`. Browser methods also require the approved origin, e.g. `https://staging.example`. To require both CI and interactive proof for one behavior, give the two proofs distinct IDs and the same requirement ID.

The adapter must retain the approved contract ID and candidate digest outside model control. An attempt names its run, attempt and candidate. Its observations come from the host's registered runner and include the tool-call ID, observed outcome, artifact reference and SHA-256 digest. Read artifacts only from the active run's bounded artifact store. The evaluator checks binding and integrity; it does **not** authenticate the host event producer, verify that a deployment actually matches the candidate, or grant permission to navigate.

- Automated command proof requires an observed successful exit **and** executed tests and passed assertions, not just exit zero.
- Browser proof requires the approved origin, verified build identity, observed interaction and passed assertions. Capture a trace or equivalent evidence, with secrets and personal data removed. A screenshot without an exercised flow does not establish behavioral verification.
- `FAIL` blocks completion. Missing, stale, unavailable, incomplete or conflicting current evidence cannot produce `PASS`. A repair creates a new attempt after checkpointing the previous result; never silently discard failures from the active attempt.

An adapter must fail closed when it cannot provide this evidence. Preserve the legacy workflow separately; a skill description or model-generated JSON alone cannot claim workflow v2 parity.
