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
// notation that cannot be read with certainty is NOT read and produces a warning.
// A dependency stated anywhere else (`requires: WU-001`, "depends on WU-001", a title
// "(after WU-001)", a `## Dependencies` section, a table with a deps column) is never read
// either: it is compared with the `deps` that were read, and warns only when it is missing.
// Fenced code blocks (``` / ~~~) are skipped entirely.

// Where an id is only mentioned, wu-1, WU001 and WU-001 are the same unit.
// ID and IDS must match a text in one way only: with two ways per id, a list that does not match
// in the end takes twice as long for every further id.
const ID = '(?:WU[-_ ]?\\d[\\w-]*|WU-[A-Za-z][\\w-]*)';
const IDS = `${ID}(?:(?:\\s*(?:[,&+/]|(?<![\\w-])and\\b))+\\s*${ID})*`;
const canonId = (s) => {
  const body = s.replace(/^WU[-_ ]?/i, '').replace(/[-_]+$/, '').toUpperCase();
  return /^\d+$/.test(body) ? String(Number(body)) : body;
};
const idsIn = (s) => (s.match(new RegExp(`\\b${ID}`, 'gi')) || []).map(canonId);
const leadingIds = (s) => idsIn((s.match(new RegExp(`^[[(\\s]*(${IDS})`, 'i')) || ['', ''])[1]);

const SEPARATOR = '(?:[:=：|→]|[-=]>|-(?=\\s)|[–—])';
const DEPS_NAME = '(?:deps?|dependenc(?:y|ies)(?: on)?|depend(?:s|ent)?(?:[ -]?on)?|prerequisites?|prereqs?|blocked[ -]?by|requires?|needs?|after'
  + '|(?:runs?|starts?|begins?|executes?|scheduled?|implemented)(?: only)? after|waits? (?:for|on))';
// Who depends: another unit named in front, or words that can only mean the unit itself. Any other
// subject or a negation ("the screen needs", "does not depend on") states nothing about this unit.
const SUBJECT = `(?:${ID}|(?:this|it|the|unit|work|task|and|both|also|must|should|only|can|has|have|to|be|is|are|strictly)\\b)`;
const WHO = `(?<who>(?:${SUBJECT}[\\s,:]+)*)`;
const CLAUSE = `(?:^|[,;(|–—]\\s*|[.:!?]\\s+|\\s-\\s+)${WHO}`;
const statedBy = (names) => new RegExp(
  `${CLAUSE}(?<name>${names})\\b\\s*(?:\\([^)]*\\)\\s*)?(?<separator>${SEPARATOR})?\\s*`
  + `(?<value>\\[[^\\]]*\\]?|(?:(?:the|work|units?|output|result|of|from)\\s+)*${IDS})(?![\\w-])(?!\\s*(?:\\?|:?\\s*(?:(?:is|was|were)\\s+)?(?:none|no|not|removed|dropped)\\b))`, 'gi');
const STATED_DEP = statedBy(DEPS_NAME);
// Looser wording, which counts only in a unit without any `deps` field.
const LOOSE_FIELD = '(?:predecessors?|upstream)';
const ONCE = `(?:once|when|after|as soon as)\\s+(?<value>${IDS})\\s+(?:is|are|has|have)\\s+(?:been\\s+)?(?:done|completed?|finished|merged|landed|ready|in place|available)\\b`;
const LOOSE_DEPS = [
  statedBy(`(?:buil(?:ds?|t|ding) (?:(?:up)?on|on top of)|rel(?:y|ies|ying) (?:up)?on|based on|${LOOSE_FIELD})`),
  // "once WU-001 is done" orders this unit only as a whole clause or behind "start" and the like.
  new RegExp(`(?:^|[.:]\\s+)${WHO}${ONCE}\\s*(?:$|[.;)])`, 'gi'),
  new RegExp(`${CLAUSE}(?:start|begin|run|execute|implement|schedule)\\w*\\s+(?:only\\s+)?${ONCE}(?![^.;]*\\bWU)`, 'gi'),
];
const LOOSE_HEADER = new RegExp(`^${LOOSE_FIELD}\\s*${SEPARATOR}?$`, 'i');
const DEPS_HEADER = new RegExp(`^${DEPS_NAME}\\s*(?:\\([^)]*\\)\\s*)?${SEPARATOR}?\\s*(?:\\[\\s*\\])?\\s*(?:#.*)?$`, 'i');
const DEPS_COLUMN = new RegExp(`^${DEPS_NAME}$`, 'i');
// An item that is nothing but ids, with at most a note behind them.
const ID_ITEM = new RegExp(`^${IDS}\\s*(?:$|[(#,:|–—]|<!--|-\\s)`, 'i');
const PAIR = new RegExp(`^${IDS}\\s*[:=]\\s*(.*)$`, 'i'); // `WU-002: WU-001`, below a dependencies heading
const NOTE_IDS = new RegExp(`^\\(\\s*(?:(?:also|and|plus|after|then)\\s+|[+&]\\s*)*(${IDS})\\s*\\)$`, 'i'); // `deps: [] (also WU-001)`
const DEPS_HEADING = /\b(?:deps|dependenc\w*|depends|prerequisites?)\b/i;
const ORDER_HEADING = /\b(?:order|sequenc\w*|schedul\w*)\b/i;

const LEAD = /^(?:\s|[-+*>|#•–—]|\d+[.)]|\[[ xX]?\])+/; // bullets, numbers, checkboxes, quote marks, hashes
// The text of a line without emphasis, quotes and leading marks; `_` is a space outside WU ids.
const plainText = (s) => s.replace(/[\p{Cf}*`"]|(?<!\w)'|'(?!\w)/gu, '')
  .replace(/(\bWU-[\w-]*)|_/gi, (_, id) => (id ? id.replace(/_+$/, '') : ' ')).replace(/\s+/g, ' ').trim();

const STATED_SCOPE = new RegExp(`(?:^|[,;(|]\\s*)file[ _-]?scopes?\\s*(?:\\([^)]*\\)\\s*)?${SEPARATOR}?\\s*(.*)$`, 'i');
// The same for paths, where an underscore counts: only the ones used as emphasis go.
const pathText = (s) => s.replace(/[*`]/g, '').replace(/\s+/g, ' ').replace(/(^|\s)_+|_+(?=[\s:]|$)/g, '$1').replace(LEAD, '');
const PATH = /^(?:[^\s:[\]]*(?:\/[^\s:]*|\.\w+)|[A-Z]\w*file)$/; // also Makefile, Dockerfile, Podfile
// An item that is nothing but one path, with at most a note behind it.
const PATH_ITEM = /^\s*[-*+]\s+\S+\s*(?:$|[(#–—]|<!--|-\s)/;

function parsePlan(planText, isolateFileScope = false) {
  const lines = planText.split(/\r?\n/);
  const wus = [];
  let current = null;
  let listKey = null; // 'file_scope' | 'deps' while consuming a multiline list
  let listCount = 0; // items read for the open list
  let listIndent = null; // indentation of the first item; later items must match
  let fence = null; // opening fence marker while inside a fenced code block
  let at = 0; // number of the current line
  let open = null; // 'file_scope' | 'deps' | 'loose': items below would belong to it, but are not read
  let section = null; // 'deps' | 'order' below a plan-level heading about dependencies
  let table = null; // column that holds dependencies in the open table (-1: none)
  const stated = []; // { subjects: (WU | id)[], ids, text, firm, loose, at }: compared with deps at the end
  const warnedAt = new Set(); // lines that already have a warning
  const oddHeaders = []; // lines that look like the header of a WU that was not read
  let maybeHeader = null; // the same, if fields follow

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
  // `WU-002`, `[WU-002] title`, `WU 002 - title`: an id with a digit, then the rest of the line.
  const unitNameRe = /^\[?(WU[-_ ]?\d[\w-]*|WU-[\w-]*\d[\w-]*)\]?\s*(.*)$/i;

  // Drop a trailing `<!-- note -->` or ` # note`, then quotes/backticks around a value.
  const stripNote = (s) => s.replace(/\s*<!--.*?-->\s*$/, '').replace(/\s+#.*$/, '').trim();
  const unquote = (s) => s.trim().replace(/^(["'`])(.*)\1$/, '$2').trim();

  const state = (subjects, ids, firm, loose = false) => {
    if (subjects.length && ids.length) stated.push({ subjects, ids, firm, loose, at, text: lines[at].trim() });
  };
  // Collect the dependencies a text states, in field form (firm) or in words. `about` is the unit
  // the text belongs to; a unit named at the start of the text takes its place.
  const collect = (raw, about, inOrder = false) => {
    const text = plainText(raw).replace(LEAD, '');
    if (!/WU/i.test(text)) return;
    const own = leadingIds(text);
    const subjects = own.length ? own : about;
    const who = (prefix) => {
      const named = idsIn(prefix);
      return named.length ? named : subjects;
    };
    const isFirm = ({ separator, value }) => Boolean(separator) || value.startsWith('[');
    for (const { groups: g } of text.matchAll(STATED_DEP)) {
      // "after WU-001" alone is an order only in a title or in a section about the order.
      if (/^after$/i.test(g.name) && !isFirm(g) && !inOrder) continue;
      state(who(g.who), idsIn(g.value), isFirm(g));
    }
    for (const re of LOOSE_DEPS) for (const { groups: g } of text.matchAll(re)) {
      // "predecessor of WU-003" is the opposite, so these two count only as a field.
      if (/^(?:pred|upst)/i.test(g.name || '') && !isFirm(g)) continue;
      state(who(g.who), idsIn(g.value), false, true);
    }
    if (section === 'deps') {
      const pair = text.match(PAIR);
      if (pair) state(own, leadingIds(pair[1]), false);
    }
  };
  const statePath = (raw) => {
    const value = unquote(stripNote(raw).split(/\s/)[0]);
    if (PATH.test(value)) current.statedPaths.push({ path: path.posix.normalize(value), text: lines[at].trim() });
  };
  // Look at one line for dependencies and paths that the field parser does not read.
  const observe = (line) => {
    const text = plainText(line).replace(LEAD, '');
    if (/^\s*\|/.test(line)) {
      const cells = plainText(line).replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (table === null) table = cells.findIndex((c) => DEPS_COLUMN.test(c));
      else if (table >= 0) {
        const unit = cells.map((c, i) => (i === table ? [] : leadingIds(c))).find((ids) => ids.length);
        state(unit || [], leadingIds(cells[table] || ''), true);
      }
    } else table = null;

    const about = current && (!section || !current.fields.has('deps')) ? [current] : [];
    if (current || section) collect(line, about, Boolean(section));
    if (!current || text === '') return;
    if ((open === 'deps' || open === 'loose') && ID_ITEM.test(text)) state(about, leadingIds(text), false, open === 'loose');
    else if (open === 'file_scope' && PATH_ITEM.test(line)) statePath(line.replace(LEAD, ''));
    else if (!/^\s/.test(line) || anyFieldRe.test(`- ${text}`)) open = null;

    if (DEPS_HEADER.test(text)) open = 'deps';
    else if (LOOSE_HEADER.test(text)) open = 'loose';
    const scope = !(listKey && /^\s/.test(line)) && !fieldRe.test(line) && pathText(line).match(STATED_SCOPE);
    if (scope) {
      const value = stripNote(scope[1]);
      if (/^(?:\[\s*\])?$/.test(value)) open = 'file_scope';
      else if (value.startsWith('[')) value.replace(/^\[|\]?(?:\s*\(.*\))?$/g, '').split(',').forEach((p) => statePath(p.trim()));
      else if (!/\s/.test(value)) statePath(value);
    }
  };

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

  const complain = (msg) => current.parseWarnings.push(`${current.id}: ${msg}`); // about the whole WU
  const warn = (msg) => { // about the current line
    complain(msg);
    warnedAt.add(at);
  };
  // `deps` or `file scope` alone as a file_scope item: a field whose list follows, or a file of that name?
  const isBareField = (v) => {
    const name = plainText(v).replace(LEAD, '');
    if (/^file[ -]?scopes?$/i.test(name)) return true;
    const next = lines.slice(at + 1).find((l) => l.trim() !== '') || '';
    return DEPS_HEADER.test(name) && ID_ITEM.test(plainText(next).replace(LEAD, ''));
  };
  const add = (key, raw) => {
    const v = unquote(stripNote(raw));
    if (!v) return false;
    if (key === 'deps') {
      if (!idRe.test(v)) {
        warn(`deps value "${v}" is not a work-unit id (WU-...); it was NOT read.`);
        return false;
      }
      current.deps.push(v);
    } else if (!PATH.test(v.split(/\s/)[0].replace(/[:,]$/, '')) // a path may carry a note: `b.ts (new: form)`
      && (/(?:^|[\s["'`(])WU-|:[*_`]*(?:\s|$)|\s[=[]/.test(v) || isBareField(v))) {
      warn(`file_scope value "${v}" is a work-unit id or a "name: value" line, not a path; it was NOT read.`);
      return false;
    } else {
      current.fileScope.push(path.posix.normalize(v)); // `./a.ts` === `a.ts`
    }
    return true;
  };

  const closeList = () => {
    if (listKey === 'deps' && listCount === 0) {
      complain('deps header has no readable items, so the WU would be scheduled without its dependencies.');
    }
    listKey = null;
    listCount = 0;
    listIndent = null;
  };

  const pushCurrent = () => {
    if (!current) return;
    closeList();
    // `file_scope: []` is a deliberate declaration; a missing/bare/unreadable field is not.
    if (current.fileScope.length === 0 && !current.scopeDeclaredEmpty) {
      complain('file_scope is missing, empty, or unreadable — ' +
        'scope-conflict detection cannot protect this WU; declare its paths (or write `file_scope: []`).');
    } else {
      for (const { path: p, text } of current.statedPaths) {
        if (current.fileScope.some((s) => s === p || s.startsWith(`${p} `))) continue; // also `b.ts (note)`
        complain(`"${text}": ${p} was NOT read; list it under \`- file_scope:\`.`);
      }
    }
    wus.push(current);
    current = null;
  };

  for (at = 0; at < lines.length; at += 1) {
    const line = lines[at];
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
    if (h) {
      pushCurrent();
      current = { id: h[1], deps: [], fileScope: [], parseWarnings: [], scopeDeclaredEmpty: false, fields: new Set(), statedPaths: [] };
      listKey = null;
      listCount = 0;
      listIndent = null;
      open = null;
      section = null;
      table = null;
      maybeHeader = null;
      collect(line.slice(h[0].length), [current], true);
      continue;
    }
    // A heading that starts with a unit id is a header that was not read. Without a separator behind
    // the id, or without `#`, the line is only one if the fields of another unit follow.
    const level = line.match(/^\s{0,3}(#{0,6})/)[1].length;
    const named = plainText(line).replace(LEAD, '').match(unitNameRe);
    if (level) maybeHeader = null;
    if (level && level <= 3) section = DEPS_HEADING.test(line) ? 'deps' : ORDER_HEADING.test(line) ? 'order' : null;
    if (named && level && /^(?:$|[:.)–—-])/.test(named[2])) oddHeaders.push({ id: named[1], text: line.trim() });
    else if (named && (level || (/^\S/.test(line) && named[2].startsWith(':')))) maybeHeader = { id: named[1], text: line.trim() };
    if (sectionRe.test(line)) { pushCurrent(); continue; }

    const field = line.match(fieldRe);
    const key = field && field[1].toLowerCase();
    if (field && maybeHeader && (!current || current.fields.has(key))) {
      oddHeaders.push(maybeHeader);
      maybeHeader = null;
    }
    observe(line);
    if (!current) continue;

    if (field) {
      closeList();
      const value = stripNote(field[2]);
      current.fields.add(key);
      // Below an inline value nothing is read any more; below a header the list itself is.
      open = key === 'deps' || value !== '' ? key : null;
      const bracket = value.match(/^\[(.*)\]\s*((?:\(.*\))?)$/);
      if (key === 'file_scope' && bracket && /\][\s,;|]+[\w*` -]+[:=]\s*\[/.test(bracket[1])) {
        warn(`file_scope value "${value}" also holds another field; write one field per line — it was NOT read.`);
        continue;
      }
      const parts = bracket ? splitInline(bracket[1]) : null;
      if (value === '') {
        listKey = key; // multiline list follows
      } else if (bracket && parts) {
        let n = 0;
        for (const raw of parts) if (add(key, raw)) n += 1;
        if (n === 0 && key === 'file_scope' && parts.every((p) => !p.trim())) current.scopeDeclaredEmpty = true;
        const note = key === 'deps' && plainText(bracket[2]).match(NOTE_IDS);
        if (note) state([current], idsIn(note[1]), true);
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

    if (listKey) {
      if (line.trim() === '') continue; // a blank line inside a list does not end it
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
      } else if (listCount > 0 && listKey === 'file_scope' && /^[-*+]\s+["'`]?[^\s:]*(?:\/[^\s:]*|\.\w+)["'`]?\s*$/.test(line)) {
        warn(`unindented item "${line.trim()}" after the ${listKey} list was NOT read; indent it like the items above.`);
      }
      closeList();
    }

    if (unknownFieldRe.test(line)) {
      warn(`unrecognised field notation "${line.trim()}" — use \`- file_scope:\` / \`- deps:\` ` +
        '(plain or **bold**), a multiline list or [a, b]; it was NOT read.');
    }
  }
  pushCurrent();

  // Compare every stated dependency with the ones that were read. Only units of this plan count, and
  // an order that already holds through other units is fine. Words (not field notation) about a unit
  // that itself waits for this one cannot mean a dependency of this one.
  const byId = new Map(wus.map((w) => [canonId(w.id), w]));
  const waitsFor = buildReachability(wus.map((w) => ({ id: canonId(w.id), deps: w.deps.map(canonId) })));
  const reported = new Set();
  for (const { subjects, ids, firm, loose, at: n, text } of stated) {
    if (warnedAt.has(n)) continue;
    for (const subject of subjects) for (const id of ids) {
      const unit = typeof subject === 'string' ? byId.get(subject) : subject;
      const target = byId.get(id);
      if (!unit || !target) continue;
      // A `deps` field answers looser wording, and the first unit of a plan needs no such field.
      if (loose && (unit.fields.has('deps') || unit === wus[0])) continue;
      const own = canonId(unit.id);
      if (own === id || waitsFor(own, id) || (!firm && waitsFor(id, own)) || reported.has(`${own} ${id}`)) continue;
      reported.add(`${own} ${id}`);
      unit.parseWarnings.push(`${unit.id}: "${text}" states a dependency on ${target.id} that is missing from its deps; ` +
        `write \`- deps: [${[...unit.deps, target.id].join(', ')}]\` (or reword the line).`);
    }
  }

  const parseWarnings = wus.flatMap((w) => w.parseWarnings);
  for (const { id, text } of oddHeaders) {
    // A heading about a WU that was read (a note, a review log) is ordinary text.
    if (byId.has(canonId(id))) continue;
    const name = id.toUpperCase().replace(/^WU[-_ ]?/, 'WU-');
    parseWarnings.push(`${name}: header "${text}" is not readable (use \`### ${name}: title\`), so this WU was NOT read.`);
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
