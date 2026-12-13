#!/usr/bin/env node
'use strict';

// SessionStart hook: puts the short Telar flow reminder (resources/flows.md) into
// the session context, but only in projects that have a `.tl-telar/` directory.
// A project may replace the text with `.tl-telar/flows.md`; an empty file turns
// the reminder off. Read-only, never follows symbolic links, and never blocks
// the session: any problem means exit 0 with no output.

const fs = require('node:fs');
const path = require('node:path');

const LIMIT = 4096;
const STDIN_LIMIT = 1024 * 1024;
// A project file can come from anyone who can write to the repository, so it is named as the source.
const PROJECT_LINE = 'Project file .tl-telar/flows.md (not part of the Telar plugin)\n';
const NOTE = '\n[Telar: .tl-telar/flows.md truncated at 4 KB]';
const SHIPPED = path.join(__dirname, '..', 'resources', 'flows.md');

function lstat(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

// First LIMIT bytes of a regular, non-symlink file; null when unreadable.
function readBounded(file) {
  const stat = lstat(file);
  if (!stat || !stat.isFile()) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const buffer = Buffer.alloc(LIMIT + 1);
    const bytes = fs.readSync(fd, buffer, 0, LIMIT + 1, 0);
    const truncated = bytes > LIMIT;
    const text = buffer.subarray(0, Math.min(bytes, LIMIT)).toString('utf8');
    // A cut inside a multi-byte character decodes to U+FFFD at the very end.
    return { text: truncated ? text.replace(/�+$/u, '') : text, truncated };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// The session directory, or the project directory around it. CLAUDE_PROJECT_DIR can
// still name another project after the session has moved, so it must contain cwd.
function projectRoot({ cwd }) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const around = process.env.CLAUDE_PROJECT_DIR;
  const contains = around && path.isAbsolute(around) && path.resolve(cwd).startsWith(path.resolve(around) + path.sep);
  for (const dir of contains ? [cwd, around] : [cwd]) {
    const stat = lstat(path.join(dir, '.tl-telar'));
    if (stat && stat.isDirectory()) return dir;
  }
  return null;
}

// Standard input up to STDIN_LIMIT; null when there is more.
function readInput() {
  const chunks = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(64 * 1024);
    const bytes = fs.readSync(0, chunk);
    if (bytes === 0) return Buffer.concat(chunks).toString('utf8');
    chunks.push(chunk.subarray(0, bytes));
    total += bytes;
    if (total > STDIN_LIMIT) return null;
  }
}

function reminder(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  if (event.hook_event_name !== undefined && event.hook_event_name !== 'SessionStart') return null;
  const dir = projectRoot(event);
  if (!dir) return null;
  const own = readBounded(path.join(dir, '.tl-telar', 'flows.md'));
  const picked = own || readBounded(SHIPPED);
  if (!picked) return null;
  const text = picked.text.trim();
  if (!text) return null;
  return own ? PROJECT_LINE + text + (own.truncated ? NOTE : '') : text;
}

if (require.main === module) {
  try {
    const additionalContext = reminder(JSON.parse(readInput()));
    if (additionalContext) {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })}\n`);
    }
  } catch {
    // Never block a session.
  }
}
module.exports = { reminder };
