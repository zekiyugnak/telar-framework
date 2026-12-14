#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { parsePlan, parseState } = require('../../scripts/tl-telar-wu-scheduler');

const PLAN = `# Active Plan
<!-- status: in-progress -->

## Goal
Ship auth.

## Work Units

### WU-001: Add auth API
- spec: Add loginUser().
- dod:
  - [ ] returns token
- file_scope:
  - src/api/auth.ts
- deps: []
- checkpoint: false

### WU-002: Add login screen
- spec: Screen using loginUser().
- file_scope:
  - src/screens/LoginScreen.tsx
- deps: [WU-001]
- checkpoint: false

### WU-003: Add profile screen
- spec: Profile screen.
- file_scope:
  - src/screens/ProfileScreen.tsx
- deps: []
- checkpoint: false
`;

// parsePlan extracts id, deps, fileScope for every WU block
{
  const { wus, warnings } = parsePlan(PLAN);
  assert.equal(wus.length, 3);
  const byId = Object.fromEntries(wus.map((w) => [w.id, w]));
  assert.deepEqual(byId['WU-001'].deps, []);
  assert.deepEqual(byId['WU-001'].fileScope, ['src/api/auth.ts']);
  assert.deepEqual(byId['WU-002'].deps, ['WU-001']);
  assert.deepEqual(byId['WU-002'].fileScope, ['src/screens/LoginScreen.tsx']);
  assert.deepEqual(warnings, []);
}

// parsePlan flags two dep-unordered WUs that write the same path
{
  const plan = `## Work Units

### WU-001: A
- file_scope:
  - src/shared.ts
- deps: []

### WU-002: B
- file_scope:
  - src/shared.ts
- deps: []
`;
  const { warnings } = parsePlan(plan);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /WU-001.*WU-002.*src\/shared\.ts|src\/shared\.ts/);
}

// parsePlan does NOT flag two WUs that share a path when a dep edge orders them
// (buildReachability true-branch): a dep ordering makes the shared write
// deterministic, so it is a legitimate plan, not an ambiguous one.
{
  const plan = `## Work Units

### WU-001: base
- file_scope:
  - src/shared.ts
- deps: []

### WU-002: extends base
- file_scope:
  - src/shared.ts
- deps: [WU-001]
`;
  const { warnings } = parsePlan(plan);
  assert.deepEqual(warnings, []);
}

// ...and the ordering is direction-agnostic: the reverse dep edge is equally
// unambiguous (the reachability check walks the transitive dep graph either way).
{
  const plan = `## Work Units

### WU-001: extends base
- file_scope:
  - src/shared.ts
- deps: [WU-002]

### WU-002: base
- file_scope:
  - src/shared.ts
- deps: []
`;
  const { warnings } = parsePlan(plan);
  assert.deepEqual(warnings, []);
}

// parsePlan reads deps written as a multiline list (not just inline `deps: [x]`).
// state-files.md documents both forms, so both must parse identically.
{
  const plan = `## Work Units

### WU-001: base
- file_scope:
  - a.ts
- deps: []

### WU-002: multi-dep
- file_scope:
  - b.ts
- deps:
  - WU-001
  - WU-003

### WU-003: base2
- file_scope:
  - c.ts
- deps: []
`;
  const { wus } = parsePlan(plan);
  const byId = Object.fromEntries(wus.map((w) => [w.id, w]));
  assert.deepEqual(byId['WU-002'].deps, ['WU-001', 'WU-003']);
  assert.deepEqual(byId['WU-002'].fileScope, ['b.ts']);
}

// ----------------------------------------------------------------------------
// The REAL active-plan template writes bold fields (`- **file_scope:**`,
// `- **deps:** []`). They must parse exactly like the plain form — otherwise
// deps/scope read as empty and dependent/overlapping WUs start together.
// ----------------------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const { computeReadiness } = require('../../scripts/tl-telar-wu-scheduler');

// 1) The shipped template itself, byte for byte.
{
  const tpl = fs.readFileSync(path.join(__dirname, '../../resources/templates/orchestration/active-plan.md'), 'utf8');
  const { wus, warnings } = parsePlan(tpl);
  assert.equal(wus.length, 2, 'template has WU-001 plus the WU-002 "..." stub');
  assert.deepEqual(wus[0].fileScope, ['{{path1}}', '{{path2}}'], 'bold file_scope list is read');
  assert.deepEqual(wus[0].deps, []);
  assert.ok(!warnings.some((w) => /WU-001/.test(w)), 'the concrete WU-001 produces no warning');
}

// 2) Bold deps (inline + multiline) and bold file_scope drive real scheduling decisions.
{
  const plan = `## Work Units

### WU-001: base
- **spec:** base
- **file_scope:**
  - src/a.ts
- **deps:** []
- **checkpoint:** false

### WU-002: needs base
- **file_scope:**
  - src/b.ts
- **deps:** [WU-001]

### WU-003: needs base (multiline deps)
- **file_scope:**
  - src/c.ts
- **deps:**
  - WU-001

### WU-004: overlaps base scope
- **file_scope:**
  - src/a.ts
- **deps:** []
`;
  const { wus, warnings } = parsePlan(plan);
  const byId = Object.fromEntries(wus.map((w) => [w.id, w]));
  assert.deepEqual(byId['WU-002'].deps, ['WU-001']);
  assert.deepEqual(byId['WU-003'].deps, ['WU-001']);
  assert.deepEqual(byId['WU-001'].fileScope, ['src/a.ts']);
  assert.equal(warnings.length, 1, 'bold plan with shared src/a.ts and no dep edge is flagged ambiguous');
  assert.match(warnings[0], /WU-001.*WU-004.*src\/a\.ts/);
  const r = computeReadiness({ wus, statusOf: () => 'PENDING', maxParallel: 5 });
  assert.deepEqual(r.ready, ['WU-001'], 'dependents and the scope-overlapping WU must NOT start with WU-001');
}

// 3) Inline file_scope (`file_scope: [a.ts, b.ts]`, bold or plain) is read.
{
  const plan = `## Work Units

### WU-001: inline plain
- file_scope: [src/a.ts, src/b.ts]
- deps: []

### WU-002: inline bold
- **file_scope:** [src/b.ts]
- **deps:** [WU-001]
`;
  const { wus, warnings } = parsePlan(plan);
  assert.deepEqual(wus[0].fileScope, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(wus[1].fileScope, ['src/b.ts']);
  assert.deepEqual(wus[1].deps, ['WU-001']);
  assert.deepEqual(warnings, [], 'shared src/b.ts is dep-ordered, so no ambiguity');
  // And a shared inline path with no ordering is detected (was invisible before).
  const clash = parsePlan(`## Work Units

### WU-001: x
- file_scope: [src/s.ts]
- deps: []

### WU-002: y
- file_scope: [src/s.ts]
- deps: []
`);
  assert.equal(clash.warnings.length, 1);
}

// 4) A field that cannot be read is reported through plan_warnings, never silently empty.
{
  const plan = `## Work Units

### WU-001: missing scope entirely
- spec: nothing declared
- deps: []

### WU-002: scalar deps
- file_scope:
  - src/x.ts
- deps: WU-001

### WU-003: empty inline scope
- file_scope: []
- deps: []

### WU-004: fine
- file_scope:
  - src/y.ts
- deps: []
`;
  const { wus, warnings } = parsePlan(plan);
  const text = warnings.join('\n');
  assert.match(text, /WU-001.*file_scope/, 'missing file_scope warns');
  assert.match(text, /WU-002.*deps/, 'unreadable deps value warns');
  assert.ok(!/WU-003/.test(text), 'explicit `file_scope: []` is deliberate and does not warn');
  assert.ok(!/WU-004/.test(text), 'a well-formed WU does not warn');
  assert.equal(wus.length, 4);
  // Warnings are not suppressed by worktree isolation (that only silences overlap).
  assert.ok(parsePlan(plan, true).warnings.some((w) => /WU-001.*file_scope/.test(w)));
}

// ----------------------------------------------------------------------------
// Review-driven hardening: more list shapes, nothing silently lost, no false alarms.
// ----------------------------------------------------------------------------
const planOf = (body) => `## Work Units\n\n${body}\n`;

// `*` bullets and a blank line inside a list are read; nothing after the blank is lost.
{
  const { wus, warnings } = parsePlan(planOf(`### WU-001: base
- **file_scope:**
  * src/a.ts

  * src/b.ts
- **deps:** []

### WU-002: next
- **file_scope:**
  - src/c.ts
- **deps:**
  * WU-001
`));
  assert.deepEqual(wus[0].fileScope, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(wus[1].deps, ['WU-001']);
  assert.deepEqual(warnings, []);
}

// A `deps:` header whose items cannot be read warns; a plain empty list does not.
{
  const { wus, warnings } = parsePlan(planOf(`### WU-001: a
- file_scope: [a.ts]
- deps:

### WU-002: b
- file_scope: [b.ts]
- deps: []
`));
  assert.ok(warnings.some((w) => /WU-001.*deps/.test(w)), 'deps header with no readable items warns');
  assert.ok(!warnings.some((w) => /WU-002/.test(w)));
  assert.deepEqual(wus[0].deps, []);
}

// A list item must be indented deeper than its field line. An unindented first item is
// NOT read (it cannot be told apart from prose) and warns instead.
{
  const flat = parsePlan(planOf(`### WU-001: flat
- **file_scope:**
- src/a.ts
- src/b.ts
- **deps:** []
`));
  assert.deepEqual(flat.wus[0].fileScope, []);
  assert.ok(flat.warnings.some((w) => /WU-001.*unindented/i.test(w)), 'unindented first item warns');
  assert.ok(flat.warnings.some((w) => /WU-001.*file_scope/.test(w)));

  const odd = parsePlan(planOf(`### WU-001: odd
- file_scope:
  - src/a.ts
  1. src/b.ts
  - src/c.ts
- deps: []
`));
  assert.deepEqual(odd.wus[0].fileScope, ['src/a.ts', 'src/c.ts']);
  assert.ok(odd.warnings.some((w) => /WU-001.*1\. src\/b\.ts/.test(w)), 'the unreadable line is named');
}

// A WU line that starts with a scope/deps field name in an unrecognised spelling warns.
{
  const { warnings } = parsePlan(planOf(`### WU-001: a
- file scope: [a.ts]
- dependencies: [WU-002]
- spec: mentions file_scope and deps only in prose
- dod:
  - [ ] deps.ts is updated

### WU-002: b
- file_scope: [b.ts]
- deps: []
`));
  const t = warnings.join('\n');
  assert.match(t, /WU-001.*file scope/i);
  assert.match(t, /WU-001.*dependencies/i);
  assert.ok(!/spec|deps\.ts/.test(t), 'prose / dod mentions do not warn');
}

// Quotes/backticks are stripped (inline and list), `./a.ts` == `a.ts` for conflicts.
{
  const { wus, warnings } = parsePlan(planOf(`### WU-001: q
- file_scope: ["src/a.ts", \`./src/b.ts\`, 'src/c.ts']
- deps: ["WU-009"]

### WU-002: r
- file_scope:
  - \`src/b.ts\`
- deps: []
`));
  assert.deepEqual(wus[0].fileScope, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  assert.deepEqual(wus[0].deps, ['WU-009']);
  assert.deepEqual(wus[1].fileScope, ['src/b.ts']);
  assert.ok(warnings.some((w) => /WU-001.*WU-002.*src\/b\.ts/.test(w)), './src/b.ts and src/b.ts are the same file');
}

// Empty-list spellings are an empty deps list, not an error.
for (const v of ['none', 'None', '—', '–', '-', '[] # not', '[] (none)', '[]  <!-- none -->']) {
  const { wus, warnings } = parsePlan(planOf(`### WU-001: x
- file_scope: [a.ts]
- deps: ${v}
`));
  assert.deepEqual(wus[0].deps, [], `deps: ${v}`);
  assert.deepEqual(warnings, [], `deps: ${v} must not warn`);
}
// A trailing note after a non-empty inline list is ignored too.
{
  const { wus } = parsePlan(planOf(`### WU-002: x
- file_scope: [a.ts] # main file
- deps: [WU-001] (after base)
`));
  assert.deepEqual(wus[0].fileScope, ['a.ts']);
  assert.deepEqual(wus[0].deps, ['WU-001']);
}

// A `## ` heading closes the open WU; later fields are not attributed to it.
{
  const { wus, warnings } = parsePlan(`## Work Units

### WU-001: x
- file_scope: [a.ts]
- deps: []

## Risks

- deps: [WU-009]
- file_scope: [zzz.ts]
`);
  assert.equal(wus.length, 1);
  assert.deepEqual(wus[0].deps, []);
  assert.deepEqual(wus[0].fileScope, ['a.ts']);
  assert.deepEqual(warnings, []);
}

// Explicit `file_scope: []` is deliberate (no warning); a bare header or no field warns.
{
  const { warnings } = parsePlan(planOf(`### WU-001: deliberate
- file_scope: []
- deps: []

### WU-002: bare header
- file_scope:
- deps: []

### WU-003: no field
- deps: []
`));
  const t = warnings.join('\n');
  assert.ok(!/WU-001/.test(t), 'explicit [] is intentional');
  assert.match(t, /WU-002.*file_scope/);
  assert.match(t, /WU-003.*file_scope/);
}

// ----------------------------------------------------------------------------
// Simplification round: fences, indentation, deps ids, inline splitting.
// ----------------------------------------------------------------------------

// B1. Fenced blocks are skipped whole: a `# comment` or `## Example` inside a fence must
// not close the WU, and fields after the fence still belong to it.
for (const fence of ['```', '~~~']) {
  const { wus, warnings } = parsePlan(`## Work Units

### WU-001: base
- file_scope: [a.ts]
- deps: []

### WU-002: with a code block
- file_scope: [b.ts]
- spec: run it
${fence}bash
# run tests
npm test
${fence}
${fence}md
## Example
- deps: [WU-009]
${fence}
- deps: [WU-001]

## Notes
- deps: [WU-999]
`);
  assert.equal(wus.length, 2);
  assert.deepEqual(wus[1].deps, ['WU-001'], `${fence}: deps after the fence belong to WU-002`);
  assert.deepEqual(wus[1].fileScope, ['b.ts']);
  assert.deepEqual(warnings, [], `${fence}: no warnings`);
}
// A one-line ```code``` span (the marker character repeats on the same line) is NOT a fence:
// later fields keep being read.
for (const span of ['```npm test```', '~~~npm test~~~', 'run ```npm test``` first']) {
  const { wus, warnings } = parsePlan(`### WU-001: a
- file_scope: [a.ts]
${span}
- deps: [WU-009]
`);
  assert.deepEqual(wus[0].deps, ['WU-009'], `${span}: not a fence`);
  assert.ok(!warnings.some((w) => /fence/i.test(w)), `${span}: no fence warning`);
}
// A fence still open at the end of the file warns, even when no WU was read at all.
for (const text of ['## Work Units\n\n```bash\nnpm test\n', '### WU-001: a\n- file_scope: [a.ts]\n- deps: []\n```\n- deps: [WU-009]\n']) {
  const { wus, warnings } = parsePlan(text);
  assert.ok(warnings.some((w) => /unterminated|unclosed/i.test(w) && /fence/i.test(w)), 'open fence at EOF warns');
  if (text.startsWith('## ')) assert.equal(wus.length, 0);
  else assert.deepEqual(wus[0].deps, [], 'text after the open fence is not read');
}
// A closed fence produces no warning.
assert.ok(!parsePlan('### WU-001: a\n- file_scope: [a.ts]\n```\nx\n```\n').warnings.some((w) => /fence/i.test(w)));

// A real `## ` heading outside a fence still closes the WU; so does a new WU header.
{
  const { wus } = parsePlan(`### WU-001: a
- file_scope: [a.ts]

## Heading
- deps: [WU-009]
### WU-002: b
- file_scope: [b.ts]
`);
  assert.deepEqual(wus[0].deps, []);
  assert.equal(wus.length, 2);
}
// `# ` (single hash) outside a fence is not a section end here.
{
  const { wus } = parsePlan(`### WU-001: a
- file_scope: [a.ts]
# not a section
- deps: [WU-001]
`);
  assert.deepEqual(wus[0].deps, ['WU-001']);
}

// B2. Prose bullets and other fields never leak into lists or produce warnings.
{
  const { wus, warnings } = parsePlan(`## Work Units

### WU-001: base
- file_scope:
  - src/a.ts
- Reuses the existing hook
- **test plan (unit):**
  - checks the hook
- DoD/acceptance: ok
- [ ] done item
- **edge_cases** (2):
  - empty input
- deps: []

### WU-002: next
- file_scope:
  - src/b.ts
- deps:
  - WU-001
- another loose bullet
`);
  assert.deepEqual(wus[0].fileScope, ['src/a.ts']);
  assert.deepEqual(wus[0].deps, []);
  assert.deepEqual(wus[1].deps, ['WU-001']);
  assert.deepEqual(warnings, [], 'loose bullets after a closed list add nothing and warn nothing');
}
// An unindented first item after a header is not read and warns; deps stays unread too.
{
  const { wus, warnings } = parsePlan(`### WU-001: a
- file_scope: [a.ts]
- deps:
- WU-002
### WU-002: b
- file_scope: [b.ts]
`);
  assert.deepEqual(wus[0].deps, []);
  assert.ok(warnings.some((w) => /WU-001.*deps/.test(w)));
}
// deps accept only WU ids; anything else is not added and warns.
{
  const { wus, warnings } = parsePlan(`### WU-001: a
- file_scope: [a.ts]
- deps: [WU-002, src/a.ts, "WU-003"]
### WU-002: b
- file_scope: [b.ts]
- deps:
  - the auth work
  - WU-A_1
### WU-003: c
- file_scope: [c.ts]
- deps: []
`);
  assert.deepEqual(wus[0].deps, ['WU-002', 'WU-003']);
  assert.deepEqual(wus[1].deps, ['WU-A_1']);
  assert.ok(warnings.some((w) => /WU-001.*src\/a\.ts/.test(w)));
  assert.ok(warnings.some((w) => /WU-002.*the auth work/.test(w)));
}
// Items must share the first item's indentation; deeper/shallower ones warn and are not read.
{
  const { wus, warnings } = parsePlan(`### WU-001: a
- file_scope:
  - a.ts
    - nested.ts
 - odd.ts
  - b.ts
- deps: []
`);
  assert.deepEqual(wus[0].fileScope, ['a.ts', 'b.ts']);
  assert.equal(warnings.filter((w) => /WU-001/.test(w)).length, 2);
}

// Inline lists: commas inside quotes/backticks/parentheses do not split; unclear => warn.
{
  const { wus, warnings } = parsePlan(`### WU-001: a
- file_scope: [app/(home,search)/profile.tsx, "x,y.ts", \`p,q.ts\`, c.ts]
- deps: []
### WU-002: b
- file_scope: [a(b.ts, c.ts]
- deps: []
### WU-003: c
- file_scope: ["unterminated, d.ts]
- deps: []
`);
  assert.deepEqual(wus[0].fileScope, ['app/(home,search)/profile.tsx', 'x,y.ts', 'p,q.ts', 'c.ts']);
  assert.deepEqual(wus[1].fileScope, []);
  assert.deepEqual(wus[2].fileScope, []);
  assert.ok(warnings.some((w) => /WU-002.*not readable|WU-002.*file_scope/.test(w)));
  assert.ok(warnings.some((w) => /WU-003.*not readable|WU-003.*file_scope/.test(w)));
}

// parseState maps ids to statuses; absent WU is not in the map
{
  const state = `# Execution State

## Work Unit Status

| WU     | Status      | Phase     | Retries | Developer Model |
|--------|-------------|-----------|---------|-----------------|
| WU-001 | COMPLETE    | COMMITTED | 0       | claude          |
| WU-002 | IN-PROGRESS | VALIDATE  | 1       | codex        |
`;
  const m = parseState(state);
  assert.equal(m.get('WU-001'), 'COMPLETE');
  assert.equal(m.get('WU-002'), 'IN-PROGRESS');
  assert.equal(m.has('WU-003'), false);
}

console.log('tl-telar-wu-scheduler parse: all tests passed');
