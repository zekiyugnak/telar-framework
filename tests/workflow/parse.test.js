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

// ----------------------------------------------------------------------------
// No spelling is dropped silently: a scope/deps value is either read as written or the
// plan gets a warning (the orchestrator stops on any plan warning).
// ----------------------------------------------------------------------------

// Spellings that used to vanish without a word. `deps` is the dangerous one: a lost
// dependency means "start now".
{
  const base = '### WU-001: base\n- file_scope: [a.ts]\n- deps: []\n### WU-002: next\n';
  for (const body of [
    '- file_scope: [b.ts]\n  - deps: [WU-001]', // indented
    '- file_scope: [b.ts]\n\t- deps: [WU-001]',
    '- file_scope: [b.ts]\n  - deps:\n    - WU-001',
    '- file_scope: [b.ts]\n+ deps: [WU-001]', // other bullets, or none
    '- file_scope: [b.ts]\n1. deps: [WU-001]',
    '- file_scope: [b.ts]\ndeps: [WU-001]',
    '- file_scope: [b.ts]\n**deps:** [WU-001]',
    '- file_scope: [b.ts]\n- [ ] deps: [WU-001]',
    '- file_scope: [b.ts]\n- `deps`: [WU-001]', // other emphasis
    '- file_scope: [b.ts]\n- __deps:__ [WU-001]',
    '- file_scope: [b.ts]\n- deps [WU-001]', // no separator, or another one
    '- file_scope: [b.ts]\n- deps → WU-001',
    '- file_scope: [b.ts]\n| deps | WU-001 |',
    '- file_scope: [b.ts]\n#### deps\n- WU-001',
    '- file_scope: [b.ts]\n- prerequisites: [WU-001]', // unknown name, but it names a WU and there is no deps field
    '- file_scope: [b.ts]\n- deps: []\n  - WU-001', // list under an inline value
    '- file_scope: [b.ts]\n- deps: []\n- risk_tier: standard, deps: [WU-001]',
    '- file_scope: [b.ts]\n- deps: []\n  - deps: [WU-001]', // a readable field does not hide an unreadable one
    '- file_scope: [b.ts]\n- deps: [] (also WU-001)',
    '- file_scope: [b.ts]\n- deps:\n  - WU-009\n- WU-001', // second item lost its indentation
  ]) {
    const { wus, warnings } = parsePlan(`${base}${body}\n`);
    assert.ok(!wus[1].deps.includes('WU-001'), `${JSON.stringify(body)} is not guessed at`);
    assert.ok(warnings.some((w) => /^WU-002: .*(deps|dependenc)/i.test(w)), `${JSON.stringify(body)} must warn: ${warnings}`);
    assert.equal(parsePlan(`${base}${body}\n`.replace(/\n/g, '\r\n')).warnings.length, warnings.length, `${JSON.stringify(body)}: CRLF makes no difference`);
  }
}

// A field line is never consumed as a path of the file_scope list/value in front of it.
for (const body of ['- file_scope:\n  - b.ts\n  - deps: [WU-001]', '- file_scope:\n  - b.ts\n  - deps: T1', '- file_scope: [b.ts], deps: [WU-001]']) {
  const { wus, warnings } = parsePlan(`### WU-002: x\n${body}\n`);
  assert.ok(wus[0].fileScope.every((p) => p === 'b.ts'), `${body}: ${wus[0].fileScope}`);
  assert.ok(warnings.some((w) => /WU-002.*deps/.test(w)));
}

// A whole WU whose header is not readable is reported, not merged into the previous one unnoticed.
for (const header of ['### WU-002 - next', '### WU-002', '#### WU-002: next', '###WU-002: next', '## WU-002: next', '### **WU-002**: next', '### wu-002: next', '### WU 002: next', '### WU002: next', '**WU-002: next**']) {
  const { warnings } = parsePlan(`### WU-001: a\n- file_scope: [a.ts]\n- deps: []\n${header}\n- file_scope: [b.ts]\n- deps: [WU-001]\n`);
  assert.ok(warnings.some((w) => /WU-002/i.test(w) && /header/.test(w)), `${header} must warn`);
}

// ...while ordinary text stays quiet (a false warning stops the orchestrator).
{
  const { warnings } = parsePlan(`## Work Units

### WU-001: a
- **spec:** Reads deps and file_scope from the plan; the deps are listed below.
- **dod:**
  - [ ] deps.ts is updated
  - [ ] Dependencies: none added
  - [ ] dependency graph is drawn
- **file_scope:**
  - deps/index.ts
  - src/deps.ts
  - src/app/[id]/page.tsx
- **deps:** []

**WU-001** is the base unit.

### WU-002: b
- **file_scope:** [src/app/[id]/page2.tsx]
- **deps:** [WU-001] (after base)
- depends mostly on the hook

## Review log
### WU-001 — PASS
### WU-002 notes
### WU execution order
`);
  assert.deepEqual(warnings, []);
}

// A stated dependency is compared with the `deps` that were read. What is declared, satisfied
// through another unit, or not about a work unit at all stays quiet.
{
  const unit = (id, deps, extra = '', title = 'x') => `### ${id}: ${title}\n- **spec:** does a thing\n${extra ? `${extra}\n` : ''}- **file_scope:**\n  - src/${id.slice(-1)}.ts\n- **deps:** [${deps}]\n`;
  const plan = ({ extra, deps = 'WU-001', title, before = '', after = '' }) =>
    `## Goal\nShip.\n\n${before}## Work Units\n\n${unit('WU-001', '')}\n${unit('WU-002', deps, extra, title)}\n${unit('WU-003', 'WU-002')}\n${after}`;
  for (const [label, options] of Object.entries({
    'declared dependency explained in dod': { extra: '- dod:\n  - [ ] Depends on WU-001 for the session type' },
    'declared dependency in another notation': { extra: '  - requires: [wu-001]' },
    'declared dependency in the title': { title: 'next (after WU-001)' },
    'React dependency array': { extra: '- dod:\n  - [ ] useEffect deps: [userId]' },
    'React dependency array at the start of an item': { extra: '- dod:\n  - [ ] deps: [userId] only' },
    'package dependencies': { extra: '- dod:\n  - [ ] package.json dependencies: [zod]' },
    'a "Dependencies" item without units': { extra: '- dod:\n  - [ ] Dependencies: zod, react' },
    'explanation below inline deps': { after: '### WU-004: y\n- file_scope: [d.ts]\n  - only the header changes\n- deps: [WU-001]\n  - needs the User type\n  - WU-001 has the type\n' },
    'a bullet about a later unit below deps': { after: '### WU-004: y\n- file_scope: [d.ts]\n- deps:\n  - WU-001\n- WU-003 is not affected\n' },
    'note on a path': { after: '### WU-004: y\n- file_scope:\n  - d.ts (new: login form)\n  - e.ts (created by WU-001)\n  - deps\n- deps: []\n' },
    'transitive dependency': { after: '### WU-004: y\n- file_scope: [d.ts]\n- deps: [WU-003]\n- notes: Requires WU-001.\n' },
    'a unit that uses this one': { extra: '- notes: Used by WU-003; WU-003 depends on WU-002. The screen needs WU-003.' },
    'a negated dependency': { deps: '', extra: '- notes: Does not depend on WU-001. Independent of WU-001; no longer requires WU-001.' },
    'a note that denies a dependency': { deps: '', after: '### WU-004: y\n- file_scope: [d.ts]\n- deps: [] (independent of WU-001)\n' },
    'prose that only sounds like an order': { deps: '', extra: '- dod:\n  - [ ] Still renders after WU-001 lands' },
    'a unit of an earlier plan': { extra: '- notes: Depends on WU-014 from the last plan.' },
    'headings that only mention units': { after: '## WU-level risks\n- none\n\n## Follow-up of WU-014\n- **WU-015:** later\n\n### WU-by-WU order\ntext\n' },
    'a matching dependency section': { before: '## Dependencies\n- WU-002 depends on WU-001\n- WU-003: WU-002\n- WU-001: none\n\n' },
    'a matching table': { before: '## Overview\n| WU | Title | Deps |\n|---|---|---|\n| WU-001 | x | — |\n| WU-002 | x | WU-001 |\n| WU-003 | x | WU-001, WU-002 |\n\n' },
    'a review log': { deps: '', after: '## Review log\n- Iteration 1: WU-003 depends on WU-001, split the file instead\n' },
  })) {
    assert.deepEqual(parsePlan(plan(options)).warnings, [], label);
  }
  // The first unit needs no `deps` field to mention a later one.
  assert.deepEqual(parsePlan(`### WU-001: a\n- spec: Types used by WU-002\n- file_scope: [a.ts]\n\n${unit('WU-002', 'WU-001')}`).warnings, []);

  // Stated, but missing from `deps`: one warning, under the unit that would start too early.
  const missing = (text, id = 'WU-002') => {
    const { warnings } = parsePlan(text);
    assert.equal(warnings.length, 1, `${text}\n${warnings.join('\n')}`);
    assert.ok(warnings[0].startsWith(`${id}: `) && /WU-001.*deps/.test(warnings[0]), warnings[0]);
  };
  for (const extra of ['- requires: [wu-001]', '- requires: WU001', '- prerequisites: [WU-001]', '  - Blocked by: WU-001', '- needs: WU-001', '- requires:\n  - WU-001',
    '- dod:\n  - [ ] Depends on WU-001 for the session type', '- notes: Adds the form. This unit depends on WU-001.', '- must run after WU-001',
    '- notes: Adds the form (requires WU-001)', '- risk_tier: standard, deps: [WU-001]', '| deps | WU-001 |']) {
    missing(plan({ deps: '', extra }));
  }
  missing(plan({ deps: '', title: 'next (after WU-001)' }));
  missing(plan({ deps: '', title: 'next, depends on WU-001' }));
  for (const section of ['## Dependencies\n- WU-002 depends on WU-001', '## Dependencies\n- WU-002: WU-001', '## Execution order\n1. WU-001\n2. WU-002 (after WU-001)',
    '## Dependencies\n| WU | Depends on |\n|---|---|\n| WU-002 | WU-001 |', '## Overview\n| WU | deps |\n| WU-002 | WU-001 |']) {
    missing(plan({ deps: '', after: `${section}\n` }));
    missing(plan({ deps: '', before: `${section}\n\n` }));
  }
  // A second, unread scope field would hide a path from the Security review.
  for (const extra of ['  - file scope: [src/auth.ts]', '  - file scope:\n    - src/auth.ts', '- risk_tier: standard, file_scope: [src/auth.ts]']) {
    assert.ok(parsePlan(plan({ extra })).warnings.some((w) => /^WU-002: .*src\/auth\.ts.*file_scope/.test(w)), extra);
  }
  for (const file of ['src/auth.ts', 'Makefile']) {
    assert.ok(parsePlan(`### WU-001: a\n- deps: []\n- file_scope: []\n  - ${file}\n`).warnings.some((w) => w.includes(file)), file);
  }
}

// Looser wording ("builds on", "once ... is done") is compared only in a unit without any `deps`
// field: such a unit would start at once, and nobody stated that it has no dependency.
{
  const loose = (line, { deps = '', first = '- deps: []', title = 'next' } = {}) =>
    parsePlan(`### WU-001: base\n- file_scope: [a.ts]\n${first}\n\n### WU-002: ${title}\n- file_scope: [b.ts]\n${line}\n${deps}\n### WU-003: last\n- file_scope: [c.ts]\n- deps: [WU-002]\n`).warnings;
  for (const line of ['- builds on WU-001', '- spec: Adds the form. Builds on top of WU-001.', '- **notes:** This unit relies on WU-001', '- [ ] built upon the output of WU-001',
    '- based on WU-001', '- builds_on: [WU-001]', '- predecessors: [WU-001]', '- **predecessor:** WU-001', '- predecessors:\n  - WU-001', '- upstream: [wu-1]',
    '- once WU-001 is done', '- notes: once WU-001 has been merged.', '- can start once WU-001 is done', '- Adds the form; starts only once WU-001 is complete']) {
    const warnings = loose(line);
    assert.equal(warnings.length, 1, `${line}\n${warnings.join('\n')}`);
    assert.match(warnings[0], /^WU-002: .*WU-001.*deps/, line);
    assert.deepEqual(loose(line, { deps: '- deps: []\n' }), [], `${line}: a deps field is an answer`);
    assert.deepEqual(loose(line, { first: '- deps: [WU-002]' }), [], `${line}: WU-001 waits for this unit`);
  }
  assert.equal(loose('- spec: x', { title: 'next, builds on WU-001' }).length, 1);
  for (const line of ['- spec: Types used by WU-001', '- spec: Same pattern as WU-001', '- does not build on WU-001', '- no longer relies on WU-001', '- predecessor of WU-001',
    '- notes: Based on the naming of WU-001', '- [ ] The flag can be removed once WU-001 is done', '- Removed later, once WU-001 is done', '- Once WU-001 is done, WU-003 can start',
    '- Still renders after WU-001 is merged', '- WU-003 builds on WU-001', '- builds on WU-003', '- relies on WU-114 from the last plan']) {
    assert.deepEqual(loose(line), [], line);
  }
  // The first unit of a plan needs no `deps` field.
  assert.deepEqual(parsePlan('### WU-001: a\n- file_scope: [a.ts]\n- builds on WU-002\n### WU-002: b\n- file_scope: [b.ts]\n- deps: []\n').warnings, []);
}

// Long lines are read in a moment: no pattern may try every way to split a list. Each line
// is one that does not match in the end, which is when a regular expression tries them all.
{
  const { performance } = require('node:perf_hooks');
  const ids = (glue, tail = '', length = 200) => Array.from({ length }, (_, i) => `WU-${String(i + 1).padStart(3, '0')}${tail}`).join(glue);
  // 25 ids come first: a doubling per id then fails here after some seconds instead of hanging below.
  const lists = [ids(', ', '', 25), ids(', '),ids(' and '), ids(' , , '), ids(', and '), ids(' '), ids(', ', '-and'), `WU-001${' ,'.repeat(200)}`, `WU-001${' and'.repeat(200)}`];
  for (const list of lists) for (const line of [`- ${list} are independent`, `- requires ${list} ?`, `- deps: [] (also ${list} !)`, `- builds on ${list} ?`, `- once ${list} is fine`, `| ${list} x |`]) {
    for (const text of [`### WU-001: a\n- file_scope: [a.ts]\n- deps: []\n\n## Dependencies\n${line}\n`, `### WU-001: a\n- file_scope: [a.ts]\n${line}\n`]) {
      const start = performance.now();
      const { wus } = parsePlan(text);
      const ms = performance.now() - start;
      assert.ok(ms < 2000, `${line.slice(0, 60)}: ${Math.round(ms)} ms`);
      assert.deepEqual([wus.length, wus[0].deps], [1, []]);
    }
  }
}

// Generated plans: every combination of bullet, indent, emphasis, name, separator, value shape
// and position. The generator knows the intended values, so nothing has to be judged by eye.
{
  const { resolveRoster } = require('../../scripts/tl-telar-reviewer-roster');
  const bullets = ['- ', '* ', '+ ', '-', '', '1. ', '> - ', '- [ ] '];
  const indents = ['', ' ', '  ', '    ', '\t'];
  const wraps = [(n) => `${n}:`, (n) => `**${n}:**`, (n) => `**${n}**:`, (n) => `*${n}*:`, (n) => `\`${n}\`:`, (n) => `__${n}__:`,
    (n) => `${n} :`, (n) => `${n} =`, (n) => `${n}`, (n) => `${n} (hard):`];
  const names = { deps: ['deps', 'Deps', 'dep', 'dependencies', 'depends_on', 'Depends on', 'blocked_by'], scope: ['file_scope', 'File_Scope', 'file scope', 'file-scope', 'fileScope', 'files'] };
  const shapes = [(v) => ` [${v}]`, (v) => ` ["${v}"]`, (v) => ` [${v}] # note`, (v) => ` ${v}`, (v, i) => `\n${i}  - ${v}`, (v, i) => `\n\n${i}  * ${v}`,
    (v, i) => `\n${i}- ${v}`, (v, i) => `\n${i}  + ${v}`, (v, i) => ` []\n${i}  - ${v}`];
  // Where the generated field stands relative to readable neighbours.
  const places = [
    (f, other) => `${other}\n${f}`, (f, other) => `${f}\n${other}`,
    (f, other) => `- dod:\n  - [ ] works\n${f}\n${other}`, (f, other) => `${other}\n\n${f}`,
  ];
  const others = { deps: ['- file_scope: [src/b.ts]', '- **file_scope:**\n  - src/b.ts'], scope: ['- deps: [WU-001]', '- **deps:**\n  - WU-001'] };
  let total = 0;
  let read = 0;
  for (const key of ['deps', 'scope']) for (const name of names[key]) for (const b of bullets) for (const i of indents) for (const w of wraps) {
    for (const s of shapes) for (const place of places) for (const other of others[key]) {
      const value = key === 'deps' ? 'WU-001' : 'src/auth/session.ts';
      const body = place(`${i}${b}${w(name)}${s(value, i)}`, other);
      const { wus, warnings } = parsePlan(`### WU-001: a\n- file_scope: [a.ts]\n- deps: []\n\n### WU-002: b\n${body}\n`);
      const wu = wus[1];
      const label = JSON.stringify(body);
      const got = key === 'deps' ? wu.deps : wu.fileScope;
      const warned = warnings.some((m) => m.startsWith('WU-002: '));
      total += 1;
      if (got.includes(value)) read += 1;
      else if (!warned) assert.fail(`${label}: ${value} was dropped silently`);
      // Whatever is read is exactly what was written, in the field it was written for.
      assert.ok(wu.deps.every((d) => d === 'WU-001'), `${label}: deps ${wu.deps}`);
      if (!warned) {
        assert.deepEqual([wu.deps, wu.fileScope], key === 'deps' ? [['WU-001'], ['src/b.ts']] : [['WU-001'], [value]], label);
        // The reviewer roster is derived from file_scope: a quiet plan keeps its Security review.
        if (key === 'scope') assert.ok(resolveRoster(wu.fileScope, 'web', { riskTier: 'trivial' }).reviewers.some((r) => r.role === 'Security'), label);
      }
      assert.ok(!wu.fileScope.some((p) => /WU-|[:[\]]|^(?:deps?|depend.*|file.?scope)$/i.test(p) && !/blocked_by$/.test(p)), `${label}: file_scope swallowed a field: ${wu.fileScope}`);
    }
  }
  assert.ok(read > 500 && read < total, `the corpus holds readable and unreadable plans (${read}/${total})`);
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
