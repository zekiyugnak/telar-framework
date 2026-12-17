## When Codex is the host

Experimental: not yet tried in a live Codex session. The flow below is the same, with these differences:

- **Always pass `--host codex`** to the ask, write, select and review scripts, also with `--resume`. Only then do they know that GPT is you. They refuse it inside Claude Code; tell the owner when that happens.
- **You are GPT.** Sol and Astra are your own models: open a fresh agent of your own for them, without any setting. Never start them through the scripts, and never count them as an independent review of code that GPT wrote.
- **Code by you goes to Opus.** Pass `--writer sol`. Select adds `via` to every reviewer: `agent` is a fresh agent of yours, `script` is the review command, also for Claude (`S` is set in the command block further below):

```bash
node "$S/tl-telar-review-select.js" --host codex --writer sol --risk small|normal|risky <path>...
node "$S/tl-telar-model-review.js" --host codex --family opus --writer sol --risk <risk> --base <ref> --intent <file> [--rubric <path>]...
```

- **Claude is the fixed base.** It needs no entry in the settings and no project permission; the files of the change are sent to it. Every other provider stays off until the owner turns it on.
- **Subscription only.** The review runs `claude -p` and stops unless Claude Code shows a claude.ai subscription and no API key. Never add a key or look for another way. The command needs the network and the Claude login, so ask for approval to run it outside your sandbox.
- **Usage credits.** The account must explicitly report that usage credits are off before Claude receives the first or any corrective prompt. If credits are on or unknown, stop. This applies to all Claude tiers; switching models is not a workaround.
- **No Opus, no review.** On an error or the warning `no_independent_review`, stop, tell the owner the reason, and do not review the code yourself instead. `no_read` means that Claude did not open the patch. A `fallback` that names Opus means: run the review command with `--family opus`. Two Opus entries mean two separate runs.
- **Roles.** Where the table names a Claude agent for planning, building, tests, docs or git, use an agent of your own. Skip the write command, because Sol is you. Use the ask command only with `--family neon` or `--family carbon`.
- **Findings** are checked by a fresh agent of yours against the code.
