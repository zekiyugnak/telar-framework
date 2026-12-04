# Workflow v2 evidence contract

This is the shared acceptance boundary for declared verification. Pi enforces `.tl-telar/verification.json` when approved at the start of an orchestrated run. Claude Code and Codex use the same executable from the orchestration skill; their controller remains instruction-driven. The verifier does not claim independent code review or grant COMMIT-READY.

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

## Runner setup

At the Git root, write the approved proof configuration to `.tl-telar/verification.json`. A candidate can be displayed via `node <Telar scripts path>/tl-telar-verify-workflow.js candidate`. `describe .tl-telar/verification.json` returns the contract digest to review, and `run .tl-telar/verification.json <approved-digest>` executes the proof. Pi asks for the digest approval and pins it in its checkpoint. Keep `.tl-telar/` ignored; never stage the checkpoint containing source snapshots.

```json
{
  "criteria": [
    {"id":"save-ci","requirementId":"save","method":"command","environment":"test","runnerId":"node-test","expected":"Save regression passes","files":["tests/save.test.js"]},
    {"id":"save-live","requirementId":"save","method":"interactive-browser","environment":"fixture","runnerId":"playwright-live","expected":"Saved profile persists","origin":"http://127.0.0.1:4173","url":"http://127.0.0.1:4173/profile","steps":[{"action":"fill","label":"Name","value":"Taylor"},{"action":"click","role":"button","name":"Save"},{"action":"reload"},{"action":"expectText","text":"Saved: Taylor"}]}
  ]
}
```

The initial adapter supports Node's test runner and a user-approved, disposable loopback browser fixture with project-installed Playwright/Chromium. It does not start a server: the fixture launcher must serve the actual candidate and set `X-Telar-Candidate`. The header is a fixture contract, not remote deployment attestation. No production targets, arbitrary browser code, external model CLIs or credential reuse. This is a bounded scripted browser run, not yet a native-model browser exploration loop.
