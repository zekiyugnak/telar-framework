#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

// Parse the `## Work Units` section of active-plan.md into structured WUs.
// Each WU is a `### WU-xxx:` block; within it we read the `file_scope:` and
// `deps:` fields, written either plain (`- file_scope:`) or bold as in the shipped
// active-plan template (`- **file_scope:**`), as a multiline list or inline
// (`- deps: [WU-001]`, `- file_scope: [a.ts, b.ts]`). Unknown fields (spec, dod,
// checkpoint) are ignored. Anything that cannot be read is reported through the
// plan warnings instead of being silently treated as empty. Rule of thumb: a
// notation that cannot be read with certainty (an indented field, another bullet, a
// missing colon, ...) is NOT read and produces a warning. No list of spellings is ever
// complete, so a WU that has no `deps` field but names another WU somewhere warns too.
// Fenced code blocks (``` / ~~~) are skipped entirely.
function parsePlan(planText, isolateFileScope = false) {
  const lines = planText.split('\n');
  const wus = [];
  let current = null;
  let listKey = null; // 'file_scope' | 'deps' while consuming a multiline list
  let listCount = 0; // items read for the open list
  let listIndent = null; // indentation of the first item; later items must match
  let inlineKey = null; // field with an inline value on the line(s) just above
  let fence = null; // opening fence marker while inside a fenced code block
  const oddHeaders = []; // headings that name a WU but are not a readable WU header

  const headerRe = /^###\s+(WU-[A-Za-z0-9_-]+):/;
  const idRe = /^WU-[A-Za-z0-9_-]+$/; // same id charset as headerRe
  const fenceRe = /^\s{0,3}(`{3,}|~{3,})/;
  // `## Heading` (exactly two #) ends the open WU; `#` / `###` do not.
  const sectionRe = /^##\s/;
  // `- deps:`, `- **deps:**` or `- **deps**:` followed by the (possibly empty) value.
  const fieldRe = /^[-*]\s*(?:\*\*)?(file_scope|deps)(?::\*\*|\*\*:|:)\s*(.*?)\s*$/i;
  // A top-level bullet that starts with a scope/deps field name in a spelling fieldRe
  // does not accept (`file scope:`, `dependencies:`, `deps = [..]`) — never ignore it silently.
  const unknownFieldRe = /^[-*]\s*\**\s*(file[_ -]?scope|deps|dependencies|depends[_ -]?on)\b[^\n]*[:=]/i;
  // A top-level `- key: ...` / `- **key:** ...` bullet (any field), as opposed to prose.
  const anyFieldRe = /^[-*]\s*\**\s*[A-Za-z_][\w -]*(?::|\*\*:)/;
  const listItemRe = /^(\s+)[-*]\s+(.+?)\s*$/;
  // A heading (or a bold `**WU-002: title**` line) that names a WU, for oddHeaders.
  const headingRe = /^[\s>*+-]*(?:#{1,6}|\*\*(?=WU[-_ ]?\w+:))/i;
  const wuNameRe = /\bWU(?:[-_]([A-Za-z0-9][\w-]*)| ?(\d[\w-]*))/gi;

  // Detection only (nothing is read here): does this text hold a scope/deps field in ANY
  // spelling? Emphasis, quotes and bullets/numbers/checkboxes in front are ignored.
  const NAME = '(?:file[ -]?scopes?|deps?|dependenc(?:y|ies)|depends?(?:[ -]?on)?)';
  const leadRe = /^(?:\s|[-+*>|#•–—]|\d+[.)]|\[[ xX]?\])+/;
  const startRe = new RegExp(`^(${NAME})\\b\\s*(?:\\([^)]*\\)\\s*)?([:=：|→]|[-=]>|-(?=\\s)|[–—])?\\s*(.*)$`, 'i');
  const insideRe = new RegExp(`(?:^|[^\\w/.-])${NAME}\\s*[:=：]\\s*(?:\\[|WU-)`, 'i');
  const holdsField = (text, inList = false) => {
    const plain = text.replace(/[\u200b-\u200d\ufeff*_`"'~]/g, '').trimEnd();
    if (insideRe.test(plain)) return true;
    const m = plain.replace(leadRe, '').match(startRe);
    if (!m) return false;
    const [, name, separator, rest] = m;
    // Nothing after the name: a list follows (a directory is written `deps/`).
    if (!rest || /^(?:\[|WU-)/i.test(rest)) return true;
    // `Dependencies: none added` is prose: it names no work unit, so nothing is lost. In a
    // file_scope list no such prose is expected.
    if (inList && /^none\b/i.test(rest)) return true;
    return Boolean(separator) && (inList || /^file/i.test(name) || /WU-|\[/i.test(rest));
  };

  // Drop a trailing `<!-- note -->` or ` # note`, then quotes/backticks around a value.
  const stripNote = (s) => s.replace(/\s*<!--.*?-->\s*$/, '').replace(/\s+#.*$/, '').trim();
  const unquote = (s) => s.trim().replace(/^(["'`])(.*)\1$/, '$2').trim();

  // Split an inline list body on commas that are outside quotes/backticks/parentheses.
  // A quote only opens at the start of an item. Returns null when the body is unclear
  // (unterminated quote, unbalanced parentheses) so the caller warns instead of guessing.
  const splitInline = (body) => {
    const items = [];
    let cur = '';
    let quote = null;
    let depth = 0;
    let atStart = true;
    for (const ch of body) {
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (atStart && ch.trim() === '') { cur += ch; continue; }
      if (atStart && (ch === '"' || ch === "'" || ch === '`')) { quote = ch; atStart = false; cur += ch; continue; }
      atStart = false;
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
      if (depth < 0) return null;
      if (ch === ',' && depth === 0) { items.push(cur); cur = ''; atStart = true; continue; }
      cur += ch;
    }
    if (quote || depth !== 0) return null;
    items.push(cur);
    return items;
  };

  const add = (key, raw) => {
    const v = unquote(stripNote(raw));
    if (!v) return false;
    if (key === 'deps') {
      if (!idRe.test(v)) {
        current.parseWarnings.push(`${current.id}: deps value "${v}" is not a work-unit id (WU-...); it was NOT read.`);
        return false;
      }
      current.deps.push(v);
    } else if (/(?:^|[\s["'`(])WU-|:[*_`]*(?:\s|$)|\s[=[]/.test(v)) {
      current.parseWarnings.push(`${current.id}: file_scope value "${v}" is a work-unit id or a "name: value" line, not a path; it was NOT read.`);
      return false;
    } else {
      current.fileScope.push(path.posix.normalize(v)); // `./a.ts` === `a.ts`
    }
    return true;
  };
  const warn = (msg) => current.parseWarnings.push(`${current.id}: ${msg}`);

  const closeList = () => {
    if (listKey === 'deps' && listCount === 0) {
      warn('deps header has no readable items, so the WU would be scheduled without its dependencies.');
    }
    listKey = null;
    listCount = 0;
    listIndent = null;
  };

  const pushCurrent = () => {
    if (!current) return;
    closeList();
    if (!current.depsDeclared && current.mention) {
      warn(`no deps field was read, but "${current.mention}" names another work unit; ` +
        'declare it as `- deps: [WU-...]` (or write `- deps: []`).');
    }
    // `file_scope: []` is a deliberate declaration; a missing/bare/unreadable field is not.
    if (current.fileScope.length === 0 && !current.scopeDeclaredEmpty) {
      warn('file_scope is missing, empty, or unreadable — ' +
        'scope-conflict detection cannot protect this WU; declare its paths (or write `file_scope: []`).');
    }
    wus.push(current);
    current = null;
  };

  for (const line of lines) {
    // Fenced code blocks are skipped whole (their `#`/`##`/`- deps:` lines are not plan text).
    const f = line.match(fenceRe);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    // A marker character repeated later on the same line (```npm test```) is a one-line code
    // span, not a fence: the line is ordinary text.
    if (f && !line.slice(line.indexOf(f[1]) + f[1].length).includes(f[1][0])) { fence = f[1]; continue; }

    const h = line.match(headerRe);
    if (!h && headingRe.test(line)) oddHeaders.push(line.trim());
    if (h) {
      pushCurrent();
      current = { id: h[1], deps: [], fileScope: [], parseWarnings: [], scopeDeclaredEmpty: false, depsDeclared: false, mention: null };
      inlineKey = null;
      listKey = null;
      listCount = 0;
      listIndent = null;
      continue;
    }
    if (sectionRe.test(line)) { pushCurrent(); continue; }
    if (!current) continue;

    const field = line.match(fieldRe);
    if (field) {
      closeList();
      const key = field[1].toLowerCase();
      const value = stripNote(field[2]);
      if (key === 'deps') current.depsDeclared = true;
      inlineKey = value === '' ? null : key;
      if (key === 'file_scope' && holdsField(value, true)) {
        warn(`file_scope value "${value}" also holds a deps/file_scope field; write one field per line — it was NOT read.`);
        continue;
      }
      const bracket = value.match(/^\[(.*)\]\s*((?:\(.*\))?)$/);
      const parts = bracket ? splitInline(bracket[1]) : null;
      if (value === '') {
        listKey = key; // multiline list follows
      } else if (bracket && parts) {
        let n = 0;
        for (const raw of parts) if (add(key, raw)) n += 1;
        if (n === 0 && key === 'file_scope' && parts.every((p) => !p.trim())) current.scopeDeclaredEmpty = true;
        const unread = key === 'deps' && (bracket[2].match(/WU-[A-Za-z0-9_-]+/g) || []).filter((id) => !current.deps.includes(id));
        if (unread && unread.length) warn(`deps note "${bracket[2]}" names ${unread.join(', ')}, which was NOT read; put it inside the brackets.`);
      } else if (key === 'deps' && /^(none|n\/a|—|–|-)$/i.test(value)) {
        // an explicit "no dependencies" spelling
      } else if (bracket) {
        warn(`${key} list "${value}" is not readable (unbalanced quotes or parentheses); it was NOT read.`);
      } else {
        warn(`${key} value "${value}" is not a list (use a multiline list or [a, b]); ` +
          'it was NOT read, so the WU would be scheduled without it.');
      }
      continue;
    }

    if (!current.mention && [...line.matchAll(/(?:^|[^\w/.-])(WU-[A-Za-z0-9_-]+)/g)].some((m) => m[1] !== current.id)) {
      current.mention = line.trim();
    }

    if (listKey) {
      if (line.trim() === '') continue; // a blank line inside a list does not end it
      if (listKey === 'file_scope' && /^\s/.test(line) && holdsField(line, true)) {
        warn(`"${line.trim()}" inside the file_scope list looks like a field of its own; start it at the beginning of a line — it and the indented items after it were NOT read.`);
        closeList(); // what follows may be that field's items, never paths of this list
        continue;
      }
      const item = line.match(listItemRe);
      if (item) {
        // Items must be indented deeper than the field line, all at the first item's indent.
        if (listIndent === null) listIndent = item[1];
        if (item[1] === listIndent) {
          if (add(listKey, item[2])) listCount += 1;
        } else {
          warn(`${listKey} list item "${item[2]}" has inconsistent indentation — not read.`);
        }
        continue;
      }
      if (/^\s+\S/.test(line)) {
        // Indented but not a bullet: say so rather than lose it (later items still read).
        warn(`unreadable line in ${listKey} list: "${line.trim()}" — not read.`);
        continue;
      }
      // A non-indented line ends the list. A bullet right after an EMPTY header is almost
      // certainly the intended first item written without indentation: warn, never read it.
      if (listCount === 0 && /^[-*]\s/.test(line) && !anyFieldRe.test(line)) {
        warn(`unindented item "${line.trim()}" after the ${listKey} header was NOT read; indent list items under the field.`);
      } else if (listCount > 0 && (listKey === 'deps' ? /^(?:[-*+]\s*)?["'`*_[]*WU-/i : /^[-*+]\s+["'`]?[^\s:]*(?:\/[^\s:]*|\.\w+)["'`]?\s*$/).test(line)) {
        warn(`unindented item "${line.trim()}" after the ${listKey} list was NOT read; indent it like the items above.`);
      }
      closeList();
    }

    const oddField = unknownFieldRe.test(line) || holdsField(line);
    if (line.trim() !== '') {
      // `- deps: []` followed by an indented list: two answers for one field.
      if (!/^\s/.test(line)) inlineKey = null;
      else if (inlineKey && !oddField && (/^\s+[-*+]\s/.test(line) || (inlineKey === 'deps' && /^\s+(?!\s|<!--).*WU-/.test(line)))) {
        warn(`"${line.trim()}" under the inline ${inlineKey} value was NOT read; use either [a, b] or an indented list.`);
      }
    }
    if (oddField) {
      warn(`unrecognised field notation "${line.trim()}" — use \`- file_scope:\` / \`- deps:\` ` +
        '(plain or **bold**), a multiline list or [a, b]; it was NOT read.');
    }
  }
  pushCurrent();

  const parseWarnings = wus.flatMap((w) => w.parseWarnings);
  const known = new Set(wus.map((w) => w.id.toUpperCase()));
  for (const header of oddHeaders) {
    // A heading about a WU that was read (a note, a review log) is ordinary text.
    const named = [...header.matchAll(wuNameRe)].map((m) => `WU-${m[1] || m[2]}`.toUpperCase());
    if (named.length && !named.some((id) => known.has(id))) {
      parseWarnings.push(`${named[0]}: header "${header}" is not readable (use \`### ${named[0]}: title\`), so this WU was NOT read.`);
    }
  }
  // A fence still open at the end swallowed everything after it: say so (also with zero WUs read).
  if (fence) parseWarnings.push(`unterminated code fence (${fence}): the text after it was NOT read.`);
  return { wus, warnings: [...parseWarnings, ...computePlanWarnings(wus, isolateFileScope)] };
}

// Static conflict check (Bazel "output generated by 2 actions"): two WUs with
// no dep edge between them that both declare the same path is an ambiguous plan.
//
// Under worktree isolation, overlapping file_scope is INTENTIONAL — each WU
// edits its own checkout and the orchestrator merges back with conflict
// detection (see orchestrated-execution Phase 4). So the ambiguous-plan warning
// is suppressed; genuine conflicts surface at merge-back time, not here.
function computePlanWarnings(wus, isolateFileScope = false) {
  const warnings = [];
  if (isolateFileScope) return warnings;
  const depReachable = buildReachability(wus);
  for (let i = 0; i < wus.length; i++) {
    for (let j = i + 1; j < wus.length; j++) {
      const a = wus[i];
      const b = wus[j];
      const ordered = depReachable(a.id, b.id) || depReachable(b.id, a.id);
      if (ordered) continue;
      const shared = a.fileScope.filter((p) => b.fileScope.includes(p));
      if (shared.length > 0) {
        warnings.push(
          `${a.id} and ${b.id} both declare ${shared.join(', ')} with no dep ordering — ` +
            'ambiguous plan; add a dep edge or split the shared file.'
        );
      }
    }
  }
  return warnings;
}

// Returns a predicate reachable(from, to): is `to` a transitive dependency of `from`?
function buildReachability(wus) {
  const deps = new Map(wus.map((w) => [w.id, w.deps]));
  return function reachable(from, to) {
    const seen = new Set();
    const stack = [...(deps.get(from) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      stack.push(...(deps.get(cur) || []));
    }
    return false;
  };
}

// Parse the `## Work Unit Status` markdown table into id -> status.
function parseState(stateText) {
  const map = new Map();
  const rowRe = /^\|\s*(WU-[A-Za-z0-9_-]+)\s*\|\s*([A-Za-z-]+)\s*\|/;
  for (const line of stateText.split('\n')) {
    const m = line.match(rowRe);
    if (m) map.set(m[1], m[2].toUpperCase());
  }
  return map;
}

// Detect a cycle and compute the longest remaining SUCCESSOR-chain depth for
// each WU (critical-path length) via DFS with memoization. Throws on a cycle.
//
// Depth is measured over the reverse (successor) graph, not the forward
// (deps) graph: a WU only becomes a readiness candidate once all of its own
// deps are COMPLETE, so its ancestor-chain depth is a stale signal at
// ranking time. What matters is how much future/downstream work a WU
// unlocks, i.e. the depth of the chain of WUs that (transitively) depend on
// it.
function criticalPathDepths(wus) {
  const byId = new Map(wus.map((w) => [w.id, w]));
  // successors[id] = WUs that list `id` in their own deps (i.e. depend on it)
  const successors = new Map(wus.map((w) => [w.id, []]));
  for (const w of wus) {
    for (const d of w.deps) {
      if (successors.has(d)) successors.get(d).push(w.id);
    }
  }

  const depth = new Map();
  const VISITING = -1;

  function dfs(id) {
    if (depth.has(id)) {
      const d = depth.get(id);
      if (d === VISITING) throw new Error(`deps cycle detected at ${id}`);
      return d;
    }
    depth.set(id, VISITING);
    let best = 0;
    for (const s of successors.get(id) || []) {
      best = Math.max(best, 1 + dfs(s));
    }
    depth.set(id, best);
    return best;
  }

  for (const w of byId.values()) dfs(w.id);
  return depth; // id -> longest chain of WUs that transitively depend on it
}

function computeReadiness({ wus, statusOf, maxParallel, isolateFileScope = false }) {
  const status = (id) => statusOf(id) || 'PENDING';
  const depths = criticalPathDepths(wus); // also throws on cycle

  const running = wus.filter((w) => status(w.id) === 'IN-PROGRESS').map((w) => w.id);
  const runningWus = wus.filter((w) => running.includes(w.id));

  // occupied = union of every running WU's file_scope
  const occupied = new Set();
  for (const w of runningWus) for (const p of w.fileScope) occupied.add(p);

  const blocked = {};

  // Candidates: PENDING WUs whose deps are all COMPLETE.
  const candidates = wus.filter((w) => {
    if (status(w.id) !== 'PENDING') return false;
    const unmet = w.deps.filter((d) => status(d) !== 'COMPLETE');
    if (unmet.length > 0) {
      blocked[w.id] = { reason: 'deps', detail: `waiting on ${unmet.join(', ')}` };
      return false;
    }
    return true;
  });

  // Critical-path order: longest remaining chain first, ties broken by id.
  candidates.sort((a, b) => (depths.get(b.id) - depths.get(a.id)) || a.id.localeCompare(b.id));

  const ready = [];
  const tentative = new Set(occupied); // atomic all-or-nothing acquisition
  let slots = maxParallel - running.length;

  for (const w of candidates) {
    // Disjoint-file-scope gate. Skipped under worktree isolation: overlapping
    // scopes are admitted concurrently because each WU runs in its own worktree
    // and is merged back with conflict detection. Deps, cycle detection, and the
    // concurrency cap are UNCHANGED in both modes.
    if (!isolateFileScope) {
      const conflict = w.fileScope.find((p) => tentative.has(p));
      if (conflict) {
        blocked[w.id] = { reason: 'file_conflict', detail: `${conflict} overlaps a running/admitted WU` };
        continue;
      }
    }
    if (slots <= 0) {
      blocked[w.id] = { reason: 'concurrency_cap', detail: `max_parallel_wus=${maxParallel} reached` };
      continue;
    }
    ready.push(w.id);
    for (const p of w.fileScope) tentative.add(p); // union whole scope atomically
    slots -= 1;
  }

  return { ready, blocked, running, occupied_files: [...occupied] };
}

function readMaxParallel() {
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const thresholdsPath = path.join(root, '.tl-telar-thresholds.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(thresholdsPath, 'utf8'));
    const n = cfg && cfg.execution && cfg.execution.max_parallel_wus;
    if (Number.isInteger(n) && n > 0) return n;
  } catch {
    // absent or malformed thresholds -> default
  }
  return 3;
}

function main(argv) {
  const rest = argv.slice(2);
  // `--isolate` (or TL_TELAR_WORKTREE_ISOLATION=1) relaxes the disjoint-file-scope
  // gate for worktree-isolated WU execution. The orchestrator passes it ONLY after
  // its own capability probe + config check confirm worktree isolation is active
  // (fail-closed). The scheduler stays pure: it honors the flag, never probes.
  const flags = rest.filter((a) => a.startsWith('--'));
  const positionals = rest.filter((a) => !a.startsWith('--'));
  const isolateFileScope =
    flags.includes('--isolate') || process.env.TL_TELAR_WORKTREE_ISOLATION === '1';
  const [planPath, statePath] = positionals;
  if (!planPath || !statePath) {
    console.error('Usage: node scripts/tl-telar-wu-scheduler.js [--isolate] <active-plan.md> <execution-state.md>');
    process.exit(2);
  }
  let planText, stateText;
  try {
    planText = fs.readFileSync(planPath, 'utf8');
    stateText = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    console.error(`ERROR: cannot read state file: ${err.message}`);
    process.exit(1);
  }

  const { wus, warnings } = parsePlan(planText, isolateFileScope);
  const statusMap = parseState(stateText);
  const statusOf = (id) => statusMap.get(id) || 'PENDING';
  const maxParallel = readMaxParallel();

  let result;
  try {
    result = computeReadiness({ wus, statusOf, maxParallel, isolateFileScope });
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }

  process.stdout.write(JSON.stringify({ ...result, plan_warnings: warnings }) + '\n');
}

if (require.main === module) {
  main(process.argv);
}

module.exports = {
  parsePlan, parseState, computePlanWarnings, buildReachability,
  criticalPathDepths, computeReadiness, readMaxParallel, main,
};
