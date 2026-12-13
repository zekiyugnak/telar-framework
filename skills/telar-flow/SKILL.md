---
name: telar-flow
description: Review a code change with Telar's measured model mix (Opus, GPT Sol, optional Gemini) through read-only external connections. Use when a change is ready for review or a fix needs a second look.
id: telar-flow
category: skill
tags: [review, multi-model, codex, gemini]
capabilities:
  - Choose reviewers by risk, author and paths
  - Run and resume a read-only Codex or Gemini review
useWhen:
  - A code change or a fix is ready for review
---

# Telar review

Defaults come from a small benchmark (14 cases); you and the owner can override them.

```bash
S="${CLAUDE_PLUGIN_ROOT}/scripts"
node "$S/tl-telar-review-select.js" --risk small|normal|risky --writer claude|gpt|gemini [--third gemini] <paths>
node "$S/tl-telar-model-review.js" --family sol --risk <risk from select> --base <ref> --intent .tl-telar/temp/intent.md [--rubric <path>] [--context <path>]
node "$S/tl-telar-model-review.js" --resume <runId>   # same thread, current change
```

- **Select** prints risk, reviewers and rubrics. It can raise the risk; use the printed one. Small: Sol, or Opus for mobile and database work. Normal: Opus. Risky: Opus and Sol, blind to each other. Code by GPT or Gemini always gets Opus. It only sees file names: pass `risky` yourself for money, permission or data logic.
- **Opus** is a fresh agent. An **external review** can take 10 minutes (Bash timeout 600000); a Haiku agent can run it and return the JSON as is.
- **Gemini** is off by default. `--third gemini` adds Carbon to risky work (`--family carbon`). If it fails, the other reviews still count.

**Permission:** code leaves the machine only if the untracked `.tl-telar/models.json` has `{"external_review": ["codex"]}`. That is the owner's decision per project. Gemini needs `gemini-free` (Google may read the content) until a paid plan is verified. One secret file blocks the whole package.

**Findings:** about half of the GPT findings were trivial and severity did not separate them, so have a Claude agent check them against the code. An unproven serious finding in risky work goes to the owner. `unverified`: the quote is not at that line. `complete: false`: part of the change was not reviewed (`omitted`, `notReviewed`, `notRequested`). No findings does not mean no bugs. The sandbox does not stop reads outside the package; `outsideRead: false` is not proof.

**After a fix:** run the tests, resume the reviewer, and let a fresh reviewer see the fix. At most 2 rounds; then simplify or ask the owner.

**Errors:** `errorClass` says why there was no review; that is not a pass. Small work: use Opus. Risky work: tell the owner what is missing and why. Permission, secret, data policy and paid route errors are the owner's to resolve.
