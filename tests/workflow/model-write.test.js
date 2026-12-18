'use strict';
// Writing with an external model: copy, checks, patch, apply and revert, against the scripted App Server.
// The last section tests two quota rules of the shared runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./fixtures/review-harness');
const { write, settle } = require('../../scripts/tl-telar-model-write');
const { checkChanges, compareCopy, revertPatch, digest } = require('../../scripts/tl-telar-write-package');
const { runJob } = require('../../scripts/tl-telar-model-run');

const { SANDBOX, TIMING, ALL_ON, userSettings, readEvents, readRecord, assertNoProcesses, finding, sleep } = harness;
const SCRIPT = require.resolve('../../scripts/tl-telar-model-write');
const MAY_WRITE = { allow: { codex: ['write'] } };
const PRIVATE_KEY = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
// Claude Code sets these for what it starts, also for these tests; with them no other host is accepted.
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) delete process.env[name];

// Its own temporary directory, so that leftovers of these runs can be counted.
const TEMP = path.join(SANDBOX, 'tmp');
fs.mkdirSync(TEMP);
process.env.TMPDIR = TEMP;

/** The harness repository (src/a.js modified, src/new.js untracked) with a task and more kinds of files. */
function project({ settings = MAY_WRITE, files = {}, ...options } = {}) {
  const repo = harness.project({ settings, ...options });
  repo.write('.tl-telar/task.md', 'Export the difference.\n');
  for (const [name, content] of Object.entries(files)) repo.write(name, content);
  return repo;
}

/** Every file of the project with its permissions, the index and HEAD. Telar's own state is left out. */
function snapshot(repo) {
  const seen = { HEAD: fs.readFileSync(path.join(repo.dir, '.git/HEAD'), 'utf8'), index: fs.readFileSync(path.join(repo.dir, '.git/index'), 'hex'), refs: repo.git('rev-parse', 'HEAD') };
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (['.git', '.tl-telar'].includes(name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { seen[`${name}/`] = 'directory'; walk(file, `${name}/`); continue; }
      seen[name] = entry.isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : `${(fs.lstatSync(file).mode & 0o777).toString(8)} ${fs.readFileSync(file, 'hex')}`;
    }
  };
  walk(repo.dir, '');
  return seen;
}

const runFiles = (repo) => (fs.existsSync(path.join(repo.dir, '.tl-telar/runs')) ? fs.readdirSync(path.join(repo.dir, '.tl-telar/runs')) : []);
const patchOf = (repo, result) => fs.readFileSync(path.join(repo.dir, result.patch), 'utf8');

/** One write run. Whatever happens, the project stays as it is and nothing is left behind. */
async function run(repo, scenario = {}, options = {}, timing = {}) {
  const before = readEvents(repo.log).length;
  const project0 = snapshot(repo);
  const first = options.resume ? {} : { task: '.tl-telar/task.md', scope: ['src'] };
  const result = await write({ cwd: repo.dir, timeout: 20, ...first, ...options }, { command: harness.command(repo, 'codex', scenario), timing: { ...TIMING, ...timing } });
  const events = readEvents(repo.log).slice(before);
  await assertNoProcesses(events);
  assert.deepEqual(snapshot(repo), project0, 'the project changed during the run');
  assert.deepEqual(fs.readdirSync(TEMP), [], 'a temporary directory is left');
  if (result.status !== 'ok' && result.runId) assert.ok(!fs.existsSync(path.join(repo.dir, '.tl-telar/runs', `${result.runId}.patch`)), 'a failed run left a patch');
  assert.ok(!runFiles(repo).some((name) => name.endsWith('.lock')));
  return {
    result, events, record: result.runId ? readRecord(repo, result.runId) : null,
    methods: events.filter(({ method }) => method).map(({ method }) => method),
    params: (method) => events.filter((event) => event.method === method).map((event) => event.params),
    copy: events.find((event) => event.workDir)?.workDir,
  };
}
const edits = (...list) => ({ turns: [{ edits: list, text: 'Done.' }] });
const FIX = { path: 'src/a.js', text: 'module.exports = (a, b) => a - b;\n' };

const apply = (repo, id) => settle(repo.dir, id, 'apply', { reviewedBy: 'opus' });
const revert = (repo, id) => settle(repo.dir, id, 'revert');
const textOf = (repo, name) => fs.readFileSync(path.join(repo.dir, name), 'utf8');
const backupOf = (repo, id) => path.join(repo.dir, '.tl-telar/runs', `${id}.before`);

/** Runs `body` while one function of fs is replaced. `replace` gets the real function. */
function withFs(name, replace, body) {
  const real = fs[name];
  fs[name] = replace(real);
  try { return body(); } finally { fs[name] = real; }
}

const fails = (action, errorClass, message) => assert.throws(action, (error) => {
  assert.equal(error.errorClass, errorClass, error.stack);
  if (message) assert.match(error.message, message);
  return true;
});

// --- A run -------------------------------------------------------------------------------------------

test('the model writes in a copy and the result is a patch that Opus has to read', async () => {
  const repo = project();
  const { result, record, events, params, copy } = await run(repo, { turns: [{ edits: [FIX, { path: 'src/deep/er/b.js', text: 'b\n' }, { path: 'src/context.js', remove: true }], text: 'Changed it.', toolItem: 'fileChange' }] });
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual([result.writer, result.reviewRequired, result.summary, result.role, result.model.resolved], ['sol', 'opus', 'Changed it.', 'implementer', 'gpt-6.10-sol']);
  assert.deepEqual(result.files.map(({ path: name, change }) => [name, change]), [['src/a.js', 'modified'], ['src/context.js', 'deleted'], ['src/deep/er/b.js', 'added']]);
  assert.deepEqual([result.deleted, result.toolCalls, result.copiedFiles], [['src/context.js'], [], 3]);
  assert.deepEqual([result.untrackedFilesNotCopied, result.untrackedNotCopied], [1, ['src/new.js']]);
  assert.deepEqual([result.reviewed, result.applied], [false, false]);
  assert.match(result.nextStep, /NOT reviewed and NOT applied.*fresh Opus.*--reviewed-by opus/);
  assert.ok(result.warnings.some((warning) => /read files outside the project/.test(warning)), 'the reading risk is shown every time');
  const patch = patchOf(repo, result);
  assert.match(patch, /^diff --git a\/src\/a\.js b\/src\/a\.js$/m);
  assert.match(patch, /^-const b = 3;$/m); // the working tree is what was copied, not the last commit
  assert.match(patch, /^deleted file mode 100644$/m);
  assert.deepEqual(copy, { '.gitignore': '.tl-telar/\n', 'src/a.js': 'const a = 1;\nconst b = 3;\nmodule.exports = a - b;\n', 'src/context.js': 'const context = true;\n' });

  // The record keeps what the result leaves out.
  assert.deepEqual([record.kind, record.status, record.scope, record.sentFiles.length], ['write', 'ok', ['src'], 3]);
  assert.ok(record.tokens.total && record.quota.before && record.threadId);
  assert.deepEqual(record.files.map(({ before, after }) => [typeof before, typeof after]), [['string', 'string'], ['string', 'object'], ['object', 'string']]);

  // App Server only, in the copy, with a sandbox that covers the copy and one directory next to it.
  assert.deepEqual(events[0].args, ['app-server']);
  const [thread] = params('thread/start');
  const scratch = path.join(record.workDir, 'tmp');
  assert.deepEqual([thread.cwd, events[0].cwd, thread.sandbox, thread.approvalPolicy], [path.join(record.workDir, 'tree'), path.join(record.workDir, 'tree'), 'workspace-write', 'never']);
  const { config } = thread;
  assert.deepEqual([config['sandbox_workspace_write.writable_roots'], config['sandbox_workspace_write.network_access'], config['sandbox_workspace_write.exclude_slash_tmp'], config['sandbox_workspace_write.exclude_tmpdir_env_var']],
    [[scratch], false, true, true]);
  assert.equal(config['shell_environment_policy.set.TMPDIR'], scratch, 'the shared temporary directory is not writable, so commands get their own');
  assert.deepEqual([config.web_search, config['features.hooks'], config['features.plugins'], config['agents.enabled'], config['mcp_servers.docs.enabled']], ['disabled', false, false, false, false]);
  const [turn] = params('turn/start');
  assert.ok(!('sandboxPolicy' in turn), 'a policy that the server does not report back is not used');
  assert.match(turn.input[0].text, /Export the difference[\s\S]*- src\n/);
});

test('writing is off until the owner turns the provider on and allows "write" in a local project file', async () => {
  const refused = async (repo, errorClass) => {
    const { result, events } = await run(repo, edits(FIX));
    assert.deepEqual([result.errorClass, result.fallback, events], [errorClass, { family: 'sonnet', effort: 'high', reason: `sol: ${errorClass}` }, []], result.error);
    return result;
  };
  for (const settings of [null, {}, { allow: { codex: ['read'] } }, { allow: { gemini: ['write'] } }, { allow: { codex: 'write' } }, { providers: { codex: { enabled: true } } }]) {
    await refused(project({ settings }), 'not_permitted');
  }
  assert.match((await refused(project({ settings: { allow: { codex: ['read'] } } }), 'not_permitted')).error, /"allow":\{"codex":\["write"\]\}/);
  const tracked = project();
  tracked.git('add', '-f', '.tl-telar/models.json');
  await refused(tracked, 'not_permitted');
  try {
    for (const settings of [null, { providers: { codex: { enabled: false } } }, { allow: { codex: ['write'] } }]) {
      userSettings(settings);
      await refused(project(), 'not_enabled');
    }
  } finally { userSettings(ALL_ON); }
});

test('"write" does not allow a review, and a review with both permissions stays read-only', async () => {
  const only = await harness.run(project(), 'codex');
  assert.deepEqual([only.result.errorClass, only.events], ['not_permitted', []]);
  const both = await harness.run(project({ settings: { allow: { codex: ['read', 'write'] } } }), 'codex');
  assert.equal(both.result.status, 'ok', both.result.error);
  const [thread] = both.params('thread/start');
  assert.equal(thread.sandbox, 'read-only');
  assert.ok(!Object.keys(thread.config).some((key) => /sandbox|shell/.test(key)));
});

test('no turn starts unless the server reports exactly the sandbox that was asked for', async () => {
  const asked = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  const repo = project();
  for (const threadStart of [{ sandbox: { type: 'readOnly', networkAccess: false } }, { sandbox: { type: 'dangerFullAccess' } }, { sandbox: null }, { sandbox: { ...asked, networkAccess: true } },
    { sandbox: { ...asked, excludeSlashTmp: false } }, { sandbox: { ...asked, excludeTmpdirEnvVar: false } }, { sandbox: { ...asked, writableRoots: [repo.dir] } }, { sandbox: { ...asked, writableRoots: ['/'] } },
    { sandbox: { ...asked, writableRoots: null } }, { sandbox: { ...asked, newField: true } }, { cwd: repo.dir }]) {
    const { result, methods } = await run(repo, { threadStart, ...edits(FIX) });
    assert.deepEqual([result.errorClass, result.fallback?.family, methods.includes('turn/start')], ['unavailable', 'sonnet', false], JSON.stringify(threadStart));
    assert.match(result.error, /did not confirm the write sandbox/);
  }
  assert.equal((await run(repo, { threadStart: { sandbox: asked }, ...edits(FIX) })).result.status, 'ok');
  // The same holds for a resumed thread, and no new one is opened instead.
  const first = await run(repo, edits(FIX));
  const resumed = await run(repo, { threadStart: { sandbox: { type: 'readOnly', networkAccess: false } } }, { resume: first.result.runId });
  assert.deepEqual([resumed.result.errorClass, resumed.methods.includes('thread/start'), resumed.methods.includes('turn/start')], ['unavailable', false, false]);
});

test('writing does not start while Codex has an allow rule, because it would run such commands outside the sandbox', async () => {
  const rules = path.join(process.env.HOME, '.codex/rules');
  const outcome = async (text, scenario = {}) => {
    fs.rmSync(rules, { recursive: true, force: true });
    if (text !== null) {
      fs.mkdirSync(rules, { recursive: true });
      fs.writeFileSync(path.join(rules, 'default.rules'), text);
      fs.writeFileSync(path.join(rules, 'notes.txt'), 'prefix_rule(pattern=["x"])');
    }
    const { result, record, methods } = await run(project(), { ...scenario, ...edits(FIX) });
    assert.doesNotMatch(JSON.stringify([result, record]), /RULE-CONTENT/, 'what a rule says is never shown');
    if (result.status !== 'ok') {
      assert.deepEqual([result.errorClass, result.fallback], ['sandbox_bypass', { family: 'sonnet', effort: 'high', reason: 'sol: sandbox_bypass' }], result.error);
      assert.ok(!methods.includes('thread/start') && !methods.includes('turn/start'));
      assert.match(result.error, /outside the sandbox.*nothing was started/);
    }
    return result.status === 'ok' ? 'ok' : result.error;
  };
  try {
    for (const text of [null, '', '# prefix_rule(pattern=["RULE-CONTENT"], decision="allow")\n', 'prefix_rule(pattern=["rm"], decision="forbidden")\nprefix_rule(\n  pattern = ["git", ["push"]],\n  decision = "prompt",\n)\n',
      'host_executable(name="git", paths=["/usr/bin/git"])\n']) assert.equal(await outcome(text), 'ok', text);
    for (const [text, count] of [
      ['prefix_rule(pattern=["RULE-CONTENT"], decision="allow")\nprefix_rule(pattern=["b"], decision="allow")\nprefix_rule(pattern=["c"], decision="prompt")\n', 2],
      ['prefix_rule(pattern=["RULE-CONTENT"])\n', 1], // a rule without a decision allows
      ['prefix_rule(pattern=["RULE-CONTENT"]) # decision="prompt"\n', 1],
      ['prefix_rule(pattern=["x"], justification=\'RULE-CONTENT decision="prompt"\')\n', 1],
      ['rule = prefix_rule\nrule(pattern=["a"], decision="prompt")\nrule(pattern=["RULE-CONTENT"], decision="allow")\n', 1],
      ['network_rule(host="example.com", protocol="https", decision="allow")\n', 1],
      ['for name in ["RULE-CONTENT"]:\n  prefix_rule(pattern=[name], decision=choose(name))\n', 1],
      ['load("RULE-CONTENT", "rules")\nrules()\n', 1],
    ]) assert.match(await outcome(text), new RegExp(`has ${count} allow rule\\(s\\) in .*/\\.codex/rules;`), text);
    // Other configuration folders count as well, a disabled one does not, and an answer in doubt is no permission.
    const folder = path.join(SANDBOX, 'other-layer');
    fs.mkdirSync(path.join(folder, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'rules/x.rules'), 'prefix_rule(pattern=["x"])\n');
    const system = { name: { type: 'system', file: path.join(folder, 'config.toml') }, version: '1', config: {} };
    assert.match(await outcome(null, { layers: [system] }), /other-layer\/rules/);
    assert.match(await outcome(null, { layers: [{ ...system, name: { ...system.name, type: 'packagedDefaults' } }] }), /other-layer\/rules/);
    assert.match(await outcome(null, { layers: [{ name: { type: 'project', dotCodexFolder: folder }, version: '1', config: {} }] }), /other-layer\/rules/);
    assert.equal(await outcome(null, { layers: [{ ...system, disabledReason: 'not trusted' }] }), 'ok');
    for (const layers of [null, []]) assert.match(await outcome(null, { layers }), /does not say which configuration folders/);
    fs.rmSync(path.join(folder, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'rules'), 'not a directory');
    assert.match(await outcome(null, { layers: [system] }), /cannot be read/);
  } finally { fs.rmSync(rules, { recursive: true, force: true }); }
});

test('an allow rule that appears while the thread opens is found before the first turn', async () => {
  const rules = path.join(process.env.HOME, '.codex/rules');
  const repo = project();
  const late = { lateRules: 'prefix_rule(pattern=["RULE-CONTENT"], decision="allow")\n', ...edits(FIX) };
  const first = await run(repo, edits(FIX));
  try {
    for (const [method, options] of [['thread/start', {}], ['thread/resume', { resume: first.result.runId }]]) {
      fs.rmSync(rules, { recursive: true, force: true });
      const { result, methods } = await run(repo, late, options);
      assert.deepEqual([result.errorClass, methods.includes(method), methods.includes('turn/start')], ['sandbox_bypass', true, false], result.error);
      assert.doesNotMatch(result.error, /RULE-CONTENT/);
    }
  } finally { fs.rmSync(rules, { recursive: true, force: true }); }
});

test('a change that the server reports outside the copy fails the run', async () => {
  const change = (file, status = 'completed') => ({ turns: [{ edits: [FIX], text: 'x', toolItem: { type: 'fileChange', status, changes: [{ path: file, kind: { type: 'add' } }] } }] });
  const { result } = await run(project(), change('/etc/telar-probe'));
  assert.deepEqual([result.errorClass, result.patch], ['turn_failed', null]);
  assert.match(result.error, /outside its copy.*\/etc\/telar-probe/);
  assert.equal((await run(project(), change('/etc/telar-probe', 'failed'))).result.status, 'ok', 'a refused attempt changed nothing');
});

test('approval requests are declined and reads outside the copy are shown', async () => {
  const { result, record } = await run(project(), { turns: [{ approval: true, edits: [FIX], text: 'x', commands: ["/bin/zsh -lc 'cat /etc/hosts'"] }] });
  assert.deepEqual([result.status, result.outsideRead, record.declinedRequests.length], ['ok', true, 1], result.error);
});

test('a job without a copy of its own never gets write access', async () => {
  const repo = project();
  const result = await runJob({
    kind: 'ask', roles: ['implementer'], cwd: repo.dir, timeout: 20, turn: {}, emptyResult: {}, newRequest: () => ({}), checkRequest: (request) => request, useReserve: () => false,
    prepare: () => ({ sentFiles: [] }), fill: () => {}, converse: async ({ ask }) => ({ answer: await ask('x') }),
  }, { command: harness.command(repo, 'codex', {}), timing: TIMING });
  assert.deepEqual([result.errorClass, readEvents(repo.log)], ['turn_failed', []]);
  assert.match(result.error, /no copy of the project/);
});

// --- The copy ----------------------------------------------------------------------------------------

const SECRET_NAME = 'secret name: the file NAME matches a rule for secret files; its content was not read';

test('secrets, links, binary files and agent settings are not copied, and the list says so', async () => {
  const repo = project({ files: {
    'config/.env': 'TOPSECRET', 'config/server.pem': 'TOPSECRET', 'config/keys.js': `const k = \`${PRIVATE_KEY}\`;\n`, '.claude/settings.json': '{}', '.codex/config.toml': '', 'sub/.agents/x.md': 'x',
    'logo.png': Buffer.from([1, 0, 2]), 'latin.txt': Buffer.from([0xe9, 0x0a]), 'notes.crypt': 'plain here\n', '.gitattributes': '*.crypt filter=git-crypt\n', 'bin/run': '#!/bin/sh\n', 'gone.js': 'x\n',
  } });
  fs.symlinkSync('/etc/hosts', path.join(repo.dir, 'link'));
  fs.chmodSync(path.join(repo.dir, 'bin/run'), 0o755);
  repo.git('add', '--all');
  repo.git('rm', '-q', '--cached', 'src/new.js', 'config/server.pem');
  fs.rmSync(path.join(repo.dir, 'gone.js'));
  const { result, record, copy } = await run(repo, edits(FIX));
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(Object.keys(copy).sort(), ['.gitattributes', '.gitignore', 'bin/run', 'src/a.js', 'src/context.js']);
  assert.deepEqual(Object.fromEntries(record.notCopied.map(({ path: name, reason }) => [name, reason])), {
    'src/new.js': 'not tracked by git',
    '.claude/settings.json': 'repository, Telar or agent settings', '.codex/config.toml': 'repository, Telar or agent settings', 'sub/.agents/x.md': 'repository, Telar or agent settings',
    'config/.env': SECRET_NAME, 'config/server.pem': SECRET_NAME, 'config/keys.js': 'private key', 'notes.crypt': 'git filter that may encrypt it', 'logo.png': 'binary or not UTF-8', 'latin.txt': 'binary or not UTF-8', link: 'symbolic link',
  });
  assert.deepEqual(result.secretsNotCopied, ['config/.env', 'config/keys.js', 'config/server.pem', 'notes.crypt']);
  assert.equal(result.notCopiedFiles, 11);
  assert.doesNotMatch(JSON.stringify([result, record, copy]), /TOPSECRET/);
});

test('a file that git does not track is copied only when the scope names it, and the result lists the others', async () => {
  const repo = project({ files: { 'notes/private.txt': 'UNTRACKED-NOTE\n', 'src/draft.js': 'draft();\n', 'logo.png': Buffer.from([0]) } });
  const below = await run(repo, edits(FIX), { scope: ['src', 'src/new.js'] });
  assert.deepEqual([below.result.status, below.result.untrackedFilesNotCopied, below.result.untrackedNotCopied], ['ok', 3, ['logo.png', 'notes/private.txt', 'src/draft.js']], below.result.error);
  assert.deepEqual([below.copy['src/new.js'], 'src/draft.js' in below.copy], ['exports.fresh = true;\n', false]);
  assert.doesNotMatch(JSON.stringify([below.copy, below.params('turn/start')]), /UNTRACKED-NOTE|draft/);
  // The model does not know about such a file, so it cannot replace it either.
  const replaced = await run(repo, edits({ path: 'src/draft.js', text: 'other();\n' }));
  assert.deepEqual(replaced.result.rejected, [{ path: 'src/draft.js', reason: 'exists in the project, but was not in the copy' }]);
});

test('names that differ only in case or Unicode form stop the job with a clear reason', async () => {
  for (const [first, second] of [['README.md', 'readme.md'], ['src/café.js', 'src/café.js'], ['Lib/a.js', 'lib/b.js']]) {
    const repo = project();
    for (const name of [first, second]) repo.write(name, 'x\n');
    const id = repo.git('rev-parse', 'HEAD:src/a.js').trim();
    for (const name of [first, second]) repo.git('-c', 'core.precomposeunicode=false', '-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${id},${name}`);
    const { result, events } = await run(repo, edits(FIX));
    assert.deepEqual([result.errorClass, result.fallback?.family, events], ['unavailable', 'sonnet', []], result.error);
    assert.match(result.error, /differ only in upper and lower case or in their Unicode form/);
  }
});

test('a scope that cannot work starts nothing', async () => {
  const repo = project({ files: { 'lib/.env.local': 'x', 'lib/ok.js': 'x\n', 'lib/key.js': `${PRIVATE_KEY}\n`, 'logo.png': Buffer.from([0]) } });
  fs.symlinkSync('src', path.join(repo.dir, 'alias'));
  const outcome = async (scope, errorClass, fallback) => {
    const { result, events } = await run(repo, {}, { scope });
    assert.deepEqual([result.errorClass, result.fallback?.family, events], [errorClass, fallback, []], `${scope}: ${result.error}`);
  };
  for (const scope of [undefined, [], ['../x'], ['/etc'], ['src/../../x'], ['.git/hooks'], ['.claude'], ['.tl-telar/x'], ['sub/.codex/x'], ['alias'], ['alias/a.js'], ['logo.png'], ['src/a.js/b'], ['.gitignore'], ['src', 'src/.GitIgnore']]) await outcome(scope, 'input_error');
  for (const scope of [['lib'], ['lib/.env.local'], ['lib/key.js'], ['.'], ['new/secrets/x']]) await outcome(scope, 'secret_blocked', 'sonnet');
  repo.write('.gitignore', '.tl-telar/\nout/\n');
  repo.write('out/x.js', 'x\n');
  await outcome(['out/x.js'], 'input_error');
  for (const options of [{ task: undefined }, { task: '.tl-telar/missing.md' }, { task: '../task.md' }]) {
    const { result, events } = await run(repo, {}, options);
    assert.deepEqual([result.errorClass, events], ['input_error', []]);
  }
});

test('a task file that git may store encrypted is not sent', async () => {
  const repo = project();
  const first = await run(repo, edits(FIX));
  repo.write('.gitattributes', '*.md filter=sops\n');
  for (const options of [{}, { resume: first.result.runId, task: '.tl-telar/task.md' }]) {
    const { result, events } = await run(repo, edits(FIX), options);
    assert.deepEqual([result.errorClass, events], ['secret_blocked', []], result.error);
    assert.match(result.error, /^\.tl-telar\/task\.md \(the git filter "sops"/);
  }
});

// --- What is refused ---------------------------------------------------------------------------------

test('one forbidden change refuses the whole patch', async () => {
  const files = { 'lib/other.js': 'x\n', 'package.json': '{}\n', 'src/run.sh': 'true\n', 'src/tool': '#!/bin/sh\n', 'src/tool.py': '#!/usr/bin/env python3\n', 'src/logo.png': Buffer.from([0, 1]), 'src/Makefile': 'all:\n', 'src/util.js': 'x\n', 'src/dir/x.js': 'x\n' };
  for (const [change, file, reason] of [
    [{ path: 'lib/other.js', text: 'y\n' }, 'lib/other.js', /outside the scope/],
    [{ path: 'lib/other.js', remove: true }, 'lib/other.js', /outside the scope/],
    [{ path: 'srcs/x.js', text: 'y\n' }, 'srcs/x.js', /outside the scope/],
    [{ path: 'package.json', text: '{"scripts":{}}\n' }, 'package.json', /outside the scope/],
    [{ path: 'src/link.js', link: 'a.js' }, 'src/link.js', /symbolic link/],
    [{ path: 'src/up', link: '../..' }, 'src/up', /symbolic link/],
    [{ path: 'src/data.bin', base64: 'AAEC' }, 'src/data.bin', /binary/],
    [{ path: 'src/context.js', base64: '6Qo=' }, 'src/context.js', /binary/],
    [{ path: 'src/context.js', mode: 0o755 }, 'src/context.js', /permission/],
    [{ path: 'src/tool', mode: 0o644 }, 'src/tool', /permission/],
    [{ path: 'src/new-tool', text: 'x\n', mode: 0o755 }, 'src/new-tool', /executable/],
    [{ path: 'src/.env', text: 'A=1\n' }, 'src/.env', /secret name/],
    [{ path: 'src/id_rsa', text: 'x\n' }, 'src/id_rsa', /secret name/],
    [{ path: 'src/fresh.js', text: `${PRIVATE_KEY}\n` }, 'src/fresh.js', /contains a secret \(private key\)/],
    [{ path: 'src/new.js', text: 'x\n' }, 'src/new.js', /was not in the copy/],
    [{ path: 'src/tool', text: '#!/bin/sh\necho changed\n' }, 'src/tool', /name exactly/],
    [{ path: 'src/tool.py', text: 'changed\n' }, 'src/tool.py', /name exactly/],
    [{ path: '.gitignore', text: 'node_modules/\n' }, '.gitignore', /never changed/],
    [{ path: '.gitignore', remove: true }, '.gitignore', /never changed/],
    [{ path: 'src/.gitignore', text: 'x\n' }, 'src/.gitignore', /never changed/],
    [{ path: 'src/.claude/settings.json', text: '{}' }, 'src/.claude/settings.json', /agent settings/],
    [{ path: 'src/.git/config', text: 'x' }, 'src/.git/config', /repository/],
    [{ path: 'src/logo.png', text: 'x\n' }, 'src/logo.png', /was not in the copy/],
    [{ path: 'src/run.sh', text: 'false\n' }, 'src/run.sh', /name exactly/],
    [{ path: 'src/run.sh', remove: true }, 'src/run.sh', /name exactly/],
    ...['src/package.json', 'src/yarn.lock', 'src/package-lock.json', 'src/Makefile', 'src/.github/workflows/ci.yml', 'src/.husky/pre-commit', 'src/CLAUDE.md', 'src/x.SH'].map((name) => [{ path: name, text: 'x\n' }, name, /name exactly/]),
  ]) {
    const repo = project({ files });
    for (const name of ['src/tool', 'src/tool.py']) fs.chmodSync(path.join(repo.dir, name), 0o755);
    repo.git('add', ...Object.keys(files));
    const { result } = await run(repo, edits(FIX, change));
    assert.deepEqual([result.errorClass, result.patch, result.summary], ['patch_rejected', null, 'Done.'], `${JSON.stringify(change)} ${result.error}`);
    assert.deepEqual(result.rejected.map((entry) => entry.path), [file]);
    assert.match(result.rejected[0].reason, reason);
    assert.equal(result.fallback.family, 'sonnet');
    assert.doesNotMatch(JSON.stringify(result), /BEGIN/);
  }
});

test('a file cannot become a directory, nor a directory a file', async () => {
  const files = { 'src/util.js': 'x\n', 'src/dir/x.js': 'x\n' };
  for (const [list, file, reason] of [
    [[{ path: 'src/util.js', remove: true }, { path: 'src/util.js/index.js', text: 'y\n' }], 'src/util.js/index.js', /src\/util\.js is a file in the project/],
    [[{ path: 'src/dir', remove: true }, { path: 'src/dir', text: 'y\n' }], 'src/dir', /is a directory in the project/],
  ]) {
    const repo = project({ files });
    repo.git('add', ...Object.keys(files));
    const { result } = await run(repo, edits(...list));
    assert.deepEqual([result.errorClass, result.rejected.map((entry) => entry.path)], ['patch_rejected', [file]], result.error);
    assert.match(result.rejected[0].reason, reason);
  }
});

const TEXT = (text, executable = false) => ({ content: Buffer.from(text), executable });
const NO_COPY = { files: new Map(), notCopied: [] };

test('a directory in the scope covers only ordinary source files', () => {
  const repo = project();
  const reasonFor = (name, options = {}) => {
    try { checkChanges(repo.dir, [{ path: name, before: null, after: TEXT('y\n'), ...options.change }], { scope: options.scope ?? ['.'], copy: NO_COPY }); return undefined; } catch (error) { return error.rejected[0].reason; }
  };
  for (const name of ['lib/a.js', 'lib/b.test.ts', 'app/page.tsx', 'web/x.vue', 'web/site.css', 'pkg/mod.py', 'pkg/__init__.py', 'crate/src/lib.rs', 'cmd/main.go', 'ios/App.swift', 'lib/main.dart', 'src/tasks.ts', 'src/immigration/form.ts', 'src/migrator.ts', 'src/setupStore.ts']) assert.equal(reasonFor(name), undefined, name);
  for (const name of ['.mcp.json', '.claude-plugin/plugin.json', 'GEMINI.md', '.gemini/settings.json', '.cursor/rules/x.mdc', '.vscode/tasks.json', '.pre-commit-config.yaml', 'lefthook.yml', '.githooks/pre-commit', '.gitlab-ci.yml',
    '.circleci/config.yml', 'azure-pipelines.yml', 'Jenkinsfile', '.github/dependabot.yml', '.yarnrc.yml', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'conftest.py', 'setup.py', 'pyproject.toml', 'build.rs', 'go.mod', 'Cargo.toml', 'Package.swift',
    'Podfile', 'build.gradle', 'build.gradle.kts', 'gradle/wrapper/gradle-wrapper.properties', 'pubspec.yaml', 'Dockerfile', 'docker-compose.yml', 'justfile', 'Rakefile', 'vite.config.ts', 'jest.config.js', 'eslint.config.js', 'vitest.setup.ts',
    'hooks/hooks.json', 'hooks/run.js', 'skills/x/SKILL.md', 'skills/x/scripts/run.py', 'agents/x.md', 'commands/x.md', 'scripts/release.js', 'bin/cli.js', 'ci/check.py', 'x.bash', 'x.command', 'CLAUDE.local.md', 'AGENTS.override.md', 'package.json',
    'a.sh', 'Makefile', '.github/workflows/x.yml', 'db/migrations/1.sql', 'README.md', 'LIB/HOOKS/A.JS', 'LICENSE', '.hidden/a.js',
    'app/migrations/0002_x.py', 'db/migrate/1_x.rb', 'db/post_migrate/1_x.rb', 'src/migration/1-x.ts', 'Data/Migrations/X.cs', 'alembic/versions/x.py', 'webpack.mix.js', 'webpack.prod.js', 'src/setupTests.js', 'src/setupTests.ts', 'src/setupProxy.js']) {
    assert.match(reasonFor(name) ?? 'accepted', /name exactly/, name);
    assert.match(reasonFor(name, { scope: [name.split('/')[0] === name ? '.' : name.split('/')[0]] }) ?? 'accepted', /name exactly/, name);
    assert.equal(reasonFor(name, { scope: [name] }), undefined, name);
  }
  // Removing such a file counts as well, and so does changing one that can be executed.
  assert.match(reasonFor('a.yml', { change: { before: TEXT('x'), after: null } }), /name exactly/);
  assert.match(reasonFor('lib/a.py', { change: { before: TEXT('x', true), after: TEXT('y', true) } }), /name exactly/);
  for (const name of ['.gitignore', 'lib/.gitignore']) assert.match(reasonFor(name, { scope: ['.', name] }), /never changed/);
});

test('a file that the copy did not show is never replaced, whatever its spelling', () => {
  const repo = project();
  const reasonFor = (name, copy) => { try { checkChanges(repo.dir, [{ path: name, before: null, after: TEXT('y\n') }], { scope: ['src'], copy }); return undefined; } catch (error) { return error.rejected[0].reason; } };
  // Only the look at the project finds this one: no list mentions it, for example because it was made during the run.
  assert.equal(reasonFor('src/a.js', NO_COPY), 'exists in the project, but was not in the copy');
  // Only the comparison of spellings finds this one: it is in the copy, but not in the project any more.
  for (const name of ['src/Gone.js', 'src/ｇone.js']) assert.equal(reasonFor(name, { files: new Map([['src/gone.js', TEXT('x')]]), notCopied: [] }), 'differs from src/gone.js only in spelling');
  assert.equal(reasonFor('src/HIDDEN.js', { files: new Map(), notCopied: [{ path: 'src/hidden.js' }] }), 'exists in the project, but was not in the copy');
});

test('a file with a second name is refused as a possible escape', () => {
  const repo = project();
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'tree-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'same\n');
  fs.writeFileSync(path.join(dir, 'src/x.log'), 'ignored\n');
  repo.write('.gitignore', '.tl-telar/\n*.log\n');
  const copy = { files: new Map([['src/a.js', TEXT('same\n')]]), notCopied: [] };
  /** No real hard link is made; only what the file system says about the file is replaced. */
  const changesWith = (linked, nlink) => withFs('lstatSync', (real) => (file, ...rest) => {
    const stat = real(file, ...rest);
    if (file === path.join(dir, linked)) stat.nlink = nlink;
    return stat;
  }, () => compareCopy(repo.dir, dir, copy));
  assert.deepEqual(changesWith('src/a.js', 1), { changes: [], ignored: ['src/x.log'] });
  for (const name of ['src/a.js', 'src/x.log']) {
    const { changes } = changesWith(name, 2);
    assert.deepEqual(changes.map((change) => change.path), [name], 'also when its content is the same or git ignores it');
    fails(() => checkChanges(repo.dir, changes, { scope: ['src', 'src/x.log'], copy }), 'patch_rejected', /hard link: possible escape/);
  }
});

test('a file that takes effect by itself can change when the scope names it', async () => {
  const repo = project({ files: { 'package.json': '{}\n', 'tools/x.sh': 'true\n' } });
  const { result } = await run(repo, edits({ path: 'package.json', text: '{"a":1}\n' }, { path: 'tools/x.sh', text: 'false\n' }), { scope: ['package.json', './tools/x.sh', 'tools/'] });
  assert.deepEqual([result.status, result.files.length], ['ok', 2], result.error);
});

test('a patch that is too large is refused', async () => {
  const many = (count) => edits(...Array.from({ length: count }, (_, i) => ({ path: `src/f${i}.js`, text: `${i}\n` })));
  assert.equal((await run(project(), many(30))).result.status, 'ok');
  const files = await run(project(), many(31));
  assert.equal(files.result.errorClass, 'patch_rejected');
  assert.match(files.result.error, /31 files changed, and 30 are allowed/);
  const large = await run(project(), edits({ path: 'src/big.js', repeat: 410_000 })); // Generate the long line inside the fake, not in one argv entry.
  assert.equal(large.result.errorClass, 'patch_rejected');
  assert.match(large.result.error, /KB, and 400 are allowed/);
});

test('new files that the project ignores stay out of the patch and are listed', async () => {
  const repo = project({ files: { '.gitignore': '.tl-telar/\n__pycache__/\n*.log\n' } });
  const { result } = await run(repo, edits(FIX, { path: 'src/__pycache__/a.pyc', base64: 'AAEC' }, { path: 'run.log', text: 'x' }, { path: '.gitignore', text: '.tl-telar/\n__pycache__/\n*.log\n' }));
  assert.deepEqual([result.status, result.ignored, result.files.map((file) => file.path)], ['ok', ['run.log', 'src/__pycache__/a.pyc'], ['src/a.js']], result.error);
  assert.doesNotMatch(patchOf(repo, result), /pycache|run\.log/);
  // The ignore rules of the project count, not the ones that the model wrote.
  const own = await run(project(), edits(FIX, { path: '.gitignore', text: 'lib/\n' }, { path: 'lib/x.js', text: 'x' }));
  assert.deepEqual(own.result.rejected.map((entry) => entry.path), ['.gitignore', 'lib/x.js']);
});

// --- Runs that do not finish -------------------------------------------------------------------------

test('an unfinished run leaves no patch, no change, no directory and no process', async () => {
  const used = (usedPercent) => ({ rateLimits: { primary: { usedPercent, windowDurationMins: 300, resetsAt: 1 }, limitId: 'codex' } });
  for (const [scenario, errorClass, options] of [
    [{ turns: [{ edits: [FIX], die: true }] }, 'unavailable'],
    [{ turns: [{ edits: [FIX], hang: true }] }, 'timeout', { timeout: 2 }],
    [{ turns: [{ edits: [FIX], hang: true, interrupt: 'ignore' }], stubborn: true, helper: true }, 'timeout', { timeout: 2 }],
    [{ turns: [{ edits: [FIX], error: { message: 'limit', codexErrorInfo: 'usageLimitExceeded' } }] }, 'quota'],
    [{ turns: [{ edits: [FIX], hang: true, limits: [{ limitId: 'codex', primary: { usedPercent: 85 }, credits: { hasCredits: true, unlimited: false } }] }] }, 'quota'],
    [{ quota: used(80), ...edits(FIX) }, 'quota'], // the reserve is for reviews of risky work
    [{ turns: [{ edits: [FIX], status: 'interrupted' }] }, 'turn_failed'],
    [{ turns: [{ text: 'Nothing to do.' }] }, 'no_change'],
    [{ account: { type: 'apiKey' } }, 'paid_route_blocked'],
  ]) {
    const { result, record } = await run(project(), scenario, options);
    assert.deepEqual([result.errorClass, result.patch, result.reviewRequired, result.fallback?.family], [errorClass, null, null, 'sonnet'], `${JSON.stringify(scenario)} ${result.error}`);
    assert.deepEqual([record.status, record.errorClass], ['error', errorClass]);
  }
});

test('a directory that the model locked is still removed', async () => {
  const { result } = await run(project(), edits({ path: 'src/locked/x.js', text: 'x' }, { path: 'src/locked', mode: 0 }));
  assert.equal(result.errorClass, 'patch_rejected');
  assert.match(result.error, /cannot be read/);
});

test('a killed run changes nothing', async () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL']) {
    const repo = project();
    const before = snapshot(repo);
    const script = `require(${JSON.stringify(SCRIPT)}).write(${JSON.stringify({ cwd: repo.dir, timeout: 60, task: '.tl-telar/task.md', scope: ['src'] })},
      ${JSON.stringify({ command: harness.command(repo, 'codex', { turns: [{ edits: [FIX], hang: true }], helper: signal !== 'SIGKILL' }), timing: TIMING })}).then((result) => console.log(JSON.stringify(result)));`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    const closed = new Promise((resolve) => child.on('close', resolve));
    while (child.exitCode === null && !readEvents(repo.log).some((event) => event.workDir)) await sleep(50);
    child.kill(signal);
    await closed;
    await assertNoProcesses(readEvents(repo.log));
    if (signal === 'SIGKILL') {
      // Nobody is left to clean up: the copy and an unfinished record stay, but no patch and no change.
      const [name, ...more] = runFiles(repo).filter((file) => file.endsWith('.json'));
      const record = JSON.parse(fs.readFileSync(path.join(repo.dir, '.tl-telar/runs', name), 'utf8'));
      assert.deepEqual([more, record.status, snapshot(repo), runFiles(repo).some((file) => file.endsWith('.patch'))], [[], 'running', before, false]);
      fails(() => apply(repo, record.runId), 'input_error', /did not finish/);
      fs.rmSync(record.workDir, { recursive: true });
      continue;
    }
    const result = JSON.parse(output);
    assert.deepEqual([result.status, result.error, result.patch], ['error', `interrupted by ${signal}`, null]);
    assert.deepEqual([snapshot(repo), fs.readdirSync(TEMP), runFiles(repo)], [before, [], [`${result.runId}.json`]]);
    fails(() => apply(repo, result.runId), 'input_error', /did not finish/);
  }
});

// --- Resume ------------------------------------------------------------------------------------------

test('resume continues the thread in a new copy of the project as it is now', async () => {
  const repo = project();
  const first = await run(repo, { turns: [{ edits: [FIX], hang: true }] }, { timeout: 2 });
  assert.equal(first.result.errorClass, 'timeout');
  repo.write('src/context.js', 'const context = "changed";\n');
  const second = await run(repo, edits(FIX), { resume: first.result.runId });
  assert.deepEqual([second.result.status, second.result.resumed, second.result.resumeOf], ['ok', true, first.result.runId], second.result.error);
  assert.deepEqual([second.params('thread/resume')[0].threadId, second.params('thread/resume')[0].sandbox], [first.record.threadId, 'workspace-write']);
  assert.equal(second.copy['src/context.js'], 'const context = "changed";\n');
  assert.notEqual(second.copy['src/a.js'], FIX.text, 'the unfinished work is not in the copy');
  assert.match(second.params('turn/start')[0].input[0].text, /earlier attempt[\s\S]*Export the difference/);
  // A new task, for example review findings, replaces the stored one; the scope stays.
  repo.write('.tl-telar/findings.md', 'Handle zero as well.\n');
  const third = await run(repo, edits(FIX), { resume: second.result.runId, task: '.tl-telar/findings.md' });
  assert.match(third.params('turn/start')[0].input[0].text, /Handle zero as well/);
  assert.deepEqual([third.record.request.task, third.record.scope], ['Handle zero as well.\n', ['src']]);
  // The permission is checked again, and a stored scope is not trusted.
  repo.write('.tl-telar/runs/edited.json', JSON.stringify({ ...second.record, request: { ...second.record.request, scope: ['../x'] } }));
  assert.equal((await run(repo, {}, { resume: 'edited' })).result.errorClass, 'input_error');
  repo.write('.tl-telar/models.json', JSON.stringify({ allow: { codex: ['read'] } }));
  const refused = await run(repo, {}, { resume: second.result.runId });
  assert.deepEqual([refused.result.errorClass, refused.events], ['not_permitted', []]);
});

test('resume after --apply copies the new files of the earlier runs, as long as nobody changed them', async () => {
  const repo = project();
  const resume = (from, ...list) => run(repo, edits(...list), { resume: from.result.runId });
  const first = await run(repo, edits(FIX, { path: 'src/fresh.js', text: 'one\n' }));
  apply(repo, first.result.runId);
  const second = await resume(first, { path: 'src/fresh.js', text: 'two\n' });
  assert.deepEqual([second.result.status, second.copy['src/fresh.js'], second.result.files.map(({ path: name, change }) => [name, change])], ['ok', 'one\n', [['src/fresh.js', 'modified']]], second.result.error);
  assert.deepEqual(second.result.untrackedNotCopied, ['src/new.js'], 'a private file of the user is still left out');
  apply(repo, second.result.runId);
  // Also over a run that did not touch the file.
  const third = await resume(second, { path: 'src/b.js', text: 'b\n' });
  const fourth = await resume(third, { path: 'src/b.js', text: 'b\n' });
  assert.deepEqual([fourth.result.status, third.copy['src/fresh.js'], fourth.copy['src/fresh.js']], ['ok', 'two\n', 'two\n'], fourth.result.error);

  repo.write('src/fresh.js', 'mine\n');
  const changed = await resume(third, FIX);
  assert.deepEqual([changed.result.errorClass, changed.events], ['input_error', []]);
  assert.match(changed.result.error, new RegExp(`^src/fresh\\.js was added by the applied run ${second.result.runId} .*Run --revert ${second.result.runId} first`));

  // After the revert a file with that name is like every other private file.
  repo.write('src/fresh.js', 'two\n');
  revert(repo, second.result.runId);
  revert(repo, first.result.runId);
  repo.write('src/fresh.js', 'mine\n');
  const own = await resume(third, FIX);
  assert.deepEqual([own.result.status, own.result.untrackedNotCopied, 'src/fresh.js' in own.copy], ['ok', ['src/fresh.js', 'src/new.js'], false], own.result.error);
});

// --- Apply and revert --------------------------------------------------------------------------------

const VARIED = { 'src/crlf.txt': 'one\r\ntwo\r\n', 'src/open.txt': 'no newline', 'src/tool': '#!/bin/sh\necho 1\n', 'src/old/gone.js': 'gone\n', 'src/dir with space/ü "q".js': 'x\n', 'src/empty.js': '' };
async function finished() {
  const repo = project({ files: VARIED });
  for (const [name, mode] of [['src/tool', 0o755], ['src/crlf.txt', 0o640], ['src/old/gone.js', 0o600]]) fs.chmodSync(path.join(repo.dir, name), mode);
  repo.git('add', 'src'); // something staged, which must stay as it is
  const scope = ['src', 'src/crlf.txt', 'src/open.txt', 'src/tool'];
  const { result } = await run(repo, edits(FIX, { path: 'src/crlf.txt', text: 'one\r\n2\r\n' }, { path: 'src/open.txt', text: 'still no newline' }, { path: 'src/tool', text: '#!/bin/sh\necho 2\n' },
    { path: 'src/old/gone.js', remove: true }, { path: 'src/dir with space/ü "q".js', text: 'y\n' }, { path: 'src/empty.js', text: 'full\n' }, { path: 'src/n/e/w.js', text: 'new\n' }, { path: 'src/n/blank.js', text: '' }), { scope });
  assert.equal(result.status, 'ok', result.error);
  return { repo, id: result.runId, result };
}

test('apply needs the declaration that Opus has read the patch, and says that it is only a declaration', async () => {
  const { repo, id } = await finished();
  const before = snapshot(repo);
  for (const options of [undefined, {}, { reviewedBy: '' }, { reviewedBy: 'sonnet' }, { reviewedBy: true }]) fails(() => settle(repo.dir, id, 'apply', options), 'input_error', /--reviewed-by opus.*Nothing was written/);
  assert.deepEqual([snapshot(repo), fs.existsSync(backupOf(repo, id))], [before, false]);
  const result = apply(repo, id);
  assert.deepEqual([result.reviewedBy, result.filesChanged, result.warnings], ['opus', true, []]);
  for (const text of [result.declaration, readRecord(repo, id).applied.declaration]) assert.match(text, /not proof/);
  assert.equal(readRecord(repo, id).applied.reviewedBy, 'opus');
  revert(repo, id);
  assert.equal(readRecord(repo, id).applied, null);
});

test('apply changes the files only, and revert brings the first state back', async () => {
  const { repo, id } = await finished();
  const before = snapshot(repo);
  fails(() => revert(repo, id), 'conflict', /is not applied/);
  const applied = apply(repo, id);
  assert.deepEqual([applied.status, applied.reviewRequired, applied.files.length], ['ok', 'opus', 9]);
  const after = snapshot(repo);
  const text = (name) => textOf(repo, name);
  assert.equal(fs.readFileSync(path.join(repo.dir, applied.oldContents, 'files/src/old/gone.js'), 'utf8'), 'gone\n', 'the old contents stay within reach');
  assert.deepEqual([text('src/a.js'), text('src/crlf.txt'), text('src/open.txt'), text('src/n/e/w.js'), text('src/n/blank.js')], [FIX.text, 'one\r\n2\r\n', 'still no newline', 'new\n', '']);
  assert.deepEqual([after['src/tool'], after['src/crlf.txt']].map((entry) => entry.slice(0, 4)), ['755 ', '640 '], 'permissions stay');
  assert.ok(!('src/old/gone.js' in after));
  assert.deepEqual([after.HEAD, after.index, after.refs], [before.HEAD, before.index, before.refs], 'index and HEAD stay');
  fails(() => apply(repo, id), 'conflict', /^this patch is already applied.*nothing was written/);
  assert.deepEqual(snapshot(repo), after);
  revert(repo, id);
  assert.deepEqual([snapshot(repo), fs.existsSync(backupOf(repo, id))], [before, false], 'contents and permissions, also of the deleted file');
  apply(repo, id);
  assert.deepEqual(snapshot(repo), after, 'it can be applied again');
  // Work on top of the patch is not thrown away.
  repo.write('src/crlf.txt', 'mine\n');
  const mine = snapshot(repo);
  fails(() => apply(repo, id), 'conflict', /^changed since the copy was made, so/);
  fails(() => revert(repo, id), 'conflict', /nothing was written: src\/crlf\.txt$/);
  assert.deepEqual([snapshot(repo), fs.readdirSync(TEMP)], [mine, []]);
});

test('apply stops when the project moved on after the copy', async () => {
  for (const change of [(repo) => repo.write('src/a.js', 'mine\n'), (repo) => repo.write('src/n/e/w.js', 'mine\n'), (repo) => fs.rmSync(path.join(repo.dir, 'src/old/gone.js')),
    (repo) => { fs.rmSync(path.join(repo.dir, 'src/open.txt')); fs.symlinkSync('a.js', path.join(repo.dir, 'src/open.txt')); }]) {
    const { repo, id } = await finished();
    change(repo);
    const before = snapshot(repo);
    fails(() => apply(repo, id), 'conflict', /nothing was written/);
    assert.deepEqual(snapshot(repo), before);
  }
  const { repo, id } = await finished();
  fs.symlinkSync(SANDBOX, path.join(repo.dir, 'src/n')); // a new file would land outside the project
  fails(() => apply(repo, id), 'input_error', /src\/n is not a directory/);
  // Changes elsewhere do not matter.
  fs.unlinkSync(path.join(repo.dir, 'src/n'));
  repo.write('lib/else.js', 'x\n');
  assert.equal(apply(repo, id).status, 'ok');
});

test('a write error puts back what was written', async () => {
  const { repo, id } = await finished();
  const locked = path.join(repo.dir, 'src/dir with space'); // after a deletion and two other files
  fs.chmodSync(locked, 0o555);
  const before = snapshot(repo);
  fails(() => apply(repo, id), 'conflict', /writing failed.*nothing of the patch is left/);
  assert.deepEqual([snapshot(repo), fs.existsSync(backupOf(repo, id))], [before, false]);
  fs.chmodSync(locked, 0o755);
  fs.chmodSync(path.join(repo.dir, 'src/tool'), 0o555); // replacing a file needs no right to write to it, so this is checked
  fails(() => apply(repo, id), 'conflict', /src\/tool is write-protected, so nothing was written/);
});

test('work that is saved while apply runs is neither overwritten nor deleted', async () => {
  const { repo, id } = await finished();
  const before = snapshot(repo);
  const during = (name, text, hook, calls) => {
    let count = 0;
    let written = false;
    const body = () => fails(() => apply(repo, id), 'conflict', new RegExp(`${name} was changed at the same moment.*nothing of the patch is left`));
    withFs(hook, (real) => (...args) => {
      const out = real(...args);
      count += 1;
      if (!written && count >= calls(args, count)) { written = true; repo.write(name, text); }
      return out;
    }, body);
    assert.equal(textOf(repo, name), text, hook);
    if (name === 'src/n/e/w.js') fs.rmSync(path.join(repo.dir, 'src/n'), { recursive: true });
    else repo.write('src/a.js', 'const a = 1;\nconst b = 3;\nmodule.exports = a - b;\n');
    assert.deepEqual(snapshot(repo), before, 'every other file is as it was');
  };
  // While the result is worked out in a private directory, after the first look at the files.
  during('src/a.js', 'mine\n', 'mkdtempSync', () => 1);
  // In the last moment, when the new content already lies next to the file.
  const isFirstProjectFile = () => { let journalSaved = false; return (args, count) => { const now = journalSaved; journalSaved = true; return now ? count : Infinity; }; };
  during('src/a.js', 'mine too\n', 'fsyncSync', isFirstProjectFile());
  // A file that did not exist: it is not replaced, and cleaning up does not delete it.
  during('src/n/e/w.js', 'my own new file\n', 'fsyncSync', isFirstProjectFile());
});

test('what could not be put back is named, and its old content stays within reach', async () => {
  const { repo, id } = await finished();
  const before = snapshot(repo);
  const last = path.join(repo.dir, 'src/tool');
  withFs('renameSync', (real) => (from, to) => {
    if (to !== last) return real(from, to);
    repo.write('src/a.js', 'mine\n'); // after the patch was written to it
    throw new Error('disk full');
  }, () => fails(() => apply(repo, id), 'conflict', /writing failed \(disk full\); these files were already written and were not put back.*: src\/a\.js\. Their old contents are in \.tl-telar\/runs\/.*\.before\/files$/));
  assert.equal(textOf(repo, 'src/a.js'), 'mine\n');
  assert.deepEqual({ ...snapshot(repo), 'src/a.js': before['src/a.js'] }, before, 'the others are back');
  fails(() => revert(repo, id), 'conflict', /the old contents are in .*nothing was written: src\/a\.js$/);
  repo.write('src/a.js', fs.readFileSync(path.join(backupOf(repo, id), 'files/src/a.js')));
  revert(repo, id);
  assert.deepEqual(snapshot(repo), before);
});

function assertWhole(repo, files) {
  for (const { path: name, before, after } of files) {
    const file = path.join(repo.dir, name);
    const now = fs.existsSync(file) ? digest(fs.readFileSync(file)) : null;
    assert.ok([before, after].includes(now), `${name} has neither its old nor its new content`);
  }
}

test('an apply or revert that is killed at any step, also while it saves its journal, can be reverted', async () => {
  const repo = project({ files: { 'src/gone.js': 'gone\n' } });
  repo.git('add', 'src/gone.js');
  const { result } = await run(repo, edits(FIX, { path: 'src/gone.js', remove: true }, { path: 'src/n/e/w.js', text: 'new\n' }));
  const before = snapshot(repo);
  const backup = backupOf(repo, result.runId);
  const job = { files: result.files, scope: result.scope, backup };
  /** Runs the action in a process that is killed before its n-th change below the project, or in the middle of it when it writes a file. Returns that step, or null when the action finished first. */
  const killedAt = (n, action) => {
    const script = `const fs = require('node:fs');
      let count = 0;
      for (const name of ['renameSync', 'unlinkSync', 'mkdirSync', 'rmdirSync', 'rmSync', 'fsyncSync', 'writeFileSync']) {
        const real = fs[name];
        fs[name] = (...args) => {
          const target = Buffer.isBuffer(args[0]) ? args[0].toString() : args[0];
          if ((typeof target === 'number' || (typeof target === 'string' && target.startsWith(${JSON.stringify(repo.dir)}))) && (count += 1) === ${n}) {
            if (name === 'writeFileSync') real(args[0], String(args[1]).slice(0, 3), args[2]);
            fs.writeSync(1, name + ' ' + (name === 'renameSync' ? args[1] : args[0]));
            process.kill(process.pid, 'SIGKILL');
          }
          return real(...args);
        };
      }
      const patch = fs.readFileSync(${JSON.stringify(path.join(repo.dir, result.patch))});
      require(${JSON.stringify(require.resolve('../../scripts/tl-telar-write-package'))}).${action}(${JSON.stringify(repo.dir)}, { ...${JSON.stringify(job)}, patch });`;
    const { signal, status, stdout, stderr } = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    if (signal !== 'SIGKILL') assert.equal(status, 0, stderr);
    return signal === 'SIGKILL' ? stdout : null;
  };
  const saved = fs.mkdtempSync(path.join(SANDBOX, 'applied-'));
  const journals = (steps) => steps.filter((step) => step.startsWith('renameSync') && step.endsWith('journal.json')).length;
  for (const [action, journalWrites] of [['applyPatch', 2], ['revertPatch', 1]]) {
    const steps = [];
    for (;;) {
      if (action === 'revertPatch') {
        for (const [from, to] of [['src', path.join(repo.dir, 'src')], ['backup', backup]]) {
          fs.rmSync(to, { recursive: true, force: true });
          fs.cpSync(path.join(saved, from), to, { recursive: true });
        }
      }
      const step = killedAt(steps.length + 1, action);
      if (!step) break;
      steps.push(step);
      const where = `${action}, step ${steps.length}: ${step}`;
      assertWhole(repo, result.files);
      // Without a journal nothing was changed yet, and the next round shows that the patch can be applied.
      if (fs.existsSync(path.join(backup, 'journal.json'))) {
        assert.doesNotThrow(() => revertPatch(repo.dir, job), where);
        assert.ok(!fs.existsSync(backup), where);
      }
      assert.deepEqual(snapshot(repo), before, where);
    }
    assert.equal(journals(steps), journalWrites, 'the journal writes are among the steps');
    if (action === 'applyPatch') {
      assert.equal(textOf(repo, 'src/a.js'), FIX.text);
      fs.cpSync(path.join(repo.dir, 'src'), path.join(saved, 'src'), { recursive: true });
      fs.cpSync(backup, path.join(saved, 'backup'), { recursive: true });
    }
  }
  assert.deepEqual([snapshot(repo), fs.readdirSync(TEMP)], [before, []]);
});

test('after a killed apply or revert every file is whole, and --revert brings the first state back', async () => {
  const { repo, id, result } = await finished();
  const before = snapshot(repo);
  /** Runs the whole command in a process of its own that is killed instead of making its n-th change to files that start with `below`. */
  const killedAt = (n, action, below = 'src/') => {
    const script = `const fs = require('node:fs');
      let count = 0;
      for (const name of ['renameSync', 'unlinkSync']) {
        const real = fs[name];
        fs[name] = (...args) => { const target = args.at(-1); const file = Buffer.isBuffer(target) ? target.toString() : target; if (typeof file === 'string' && file.startsWith(${JSON.stringify(`${repo.dir}/${below}`)}) && (count += 1) === ${n}) process.kill(process.pid, 'SIGKILL'); return real(...args); };
      }
      require(${JSON.stringify(SCRIPT)}).settle(${JSON.stringify(repo.dir)}, ${JSON.stringify(id)}, ${JSON.stringify(action)}, { reviewedBy: 'opus' });`;
    const { signal, stderr } = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(signal, 'SIGKILL', stderr);
  };
  const isWhole = () => assertWhole(repo, result.files);
  for (const n of [1, 2, 5, 9]) {
    killedAt(n, 'apply');
    isWhole();
    if (n > 1) fails(() => apply(repo, id), 'conflict', /was interrupted; --revert brings the old contents back; .*files named \.telar-\*\.tmp/);
    revert(repo, id);
    assert.deepEqual([snapshot(repo), fs.existsSync(backupOf(repo, id))], [before, false], `killed at change ${n}`);
  }
  // Killed before the first change: the project is unchanged, so it can also simply be applied again.
  killedAt(1, 'apply');
  apply(repo, id);
  const after = snapshot(repo);
  assert.ok(!Object.keys(after).some((name) => name.includes('.telar-')), 'no temporary file of the killed run is left');
  killedAt(4, 'revert');
  isWhole();
  revert(repo, id);
  assert.deepEqual(snapshot(repo), before);
  // Killed while the run record is updated: the record does not say that the patch is applied, but the files and the journal do.
  killedAt(1, 'apply', `.tl-telar/runs/${id}.json`);
  assert.deepEqual([snapshot(repo), readRecord(repo, id).applied], [after, null]);
  fails(() => apply(repo, id), 'conflict', /already applied.*--revert brings the old contents back/);
  revert(repo, id);
  assert.deepEqual(snapshot(repo), before);
  // Work on a file after the kill is not thrown away, and the old contents are there.
  killedAt(5, 'apply');
  repo.write('src/a.js', 'mine\n');
  fails(() => revert(repo, id), 'conflict', /was interrupted, and .*files named \.telar-\*\.tmp.*nothing was written: src\/a\.js$/);
  assert.equal(textOf(repo, 'src/a.js'), 'mine\n');
  assert.match(fs.readFileSync(path.join(backupOf(repo, id), 'files/src/a.js'), 'utf8'), /a - b/);
});

test('when only the notes about an apply cannot be written, the result still says that the files changed', async () => {
  const { repo, id } = await finished();
  const before = snapshot(repo);
  const record = path.join(repo.dir, '.tl-telar/runs', `${id}.json`);
  let journals = 0;
  for (const [isNote, message] of [[(file) => file === record, /WERE changed by this apply, but the run record could not be updated \(disk full\)/],
    [(file) => file.endsWith('journal.json') && (journals += 1) === 2, /files were changed, but the note about it .*--revert still works/]]) {
    const result = withFs('renameSync', (real) => (from, to) => { if (isNote(to)) throw new Error('disk full'); return real(from, to); }, () => apply(repo, id));
    assert.deepEqual([result.status, result.filesChanged, result.files.length, result.warnings.length], ['ok', true, 9, 1]);
    assert.match(result.warnings[0], message);
    assert.equal(textOf(repo, 'src/a.js'), FIX.text);
    assert.equal(revert(repo, id).status, 'ok');
    assert.deepEqual(snapshot(repo), before);
  }
});

test('revert checks the scope and the saved contents again', async () => {
  const { repo, id } = await finished();
  apply(repo, id);
  const record = readRecord(repo, id);
  const after = snapshot(repo);
  const name = `.tl-telar/runs/${id}.json`;
  for (const [scope, message] of [[['lib'], /outside the scope/], [['src'], /name exactly/]]) {
    repo.write(name, JSON.stringify({ ...record, scope }));
    fails(() => revert(repo, id), 'conflict', message);
    assert.deepEqual(snapshot(repo), after);
  }
  repo.write(name, JSON.stringify(record));
  const saved = path.join(backupOf(repo, id), 'files/src/open.txt');
  fs.writeFileSync(saved, 'edited');
  fails(() => revert(repo, id), 'conflict', /saved content of src\/open\.txt .* was changed, so nothing was written/);
  assert.deepEqual(snapshot(repo), after);
  fs.writeFileSync(saved, 'no newline');
  assert.equal(revert(repo, id).status, 'ok');
});

test('the git settings of the user do not change the patch or what is applied', async () => {
  const config = path.join(process.env.HOME, '.gitconfig');
  const attributes = path.join(process.env.HOME, 'attributes');
  fs.writeFileSync(attributes, '* text eol=crlf\n');
  fs.writeFileSync(config, `[core]\n\tautocrlf = true\n\tattributesFile = ${attributes}\n[apply]\n\twhitespace = error\n`);
  try {
    const repo = project();
    const before = snapshot(repo);
    const { result } = await run(repo, edits(FIX));
    assert.equal(result.status, 'ok', result.error);
    apply(repo, result.runId);
    assert.equal(textOf(repo, 'src/a.js'), FIX.text);
    revert(repo, result.runId);
    assert.deepEqual(snapshot(repo), before);
  } finally { fs.rmSync(config); fs.rmSync(attributes); }
});

test('attributes and filters of the project do not change what is applied', async () => {
  // Every other filter name counts as secret, so this is the one that a project can have.
  const repo = project({ files: { '.gitattributes': '*.js text eol=crlf -diff filter=lfs\n' } });
  repo.git('config', 'filter.lfs.clean', 'tr a-z A-Z');
  repo.git('config', 'filter.lfs.smudge', 'tr a-z A-Z');
  repo.git('config', 'core.autocrlf', 'true');
  repo.git('config', 'apply.whitespace', 'error');
  const { result } = await run(repo, edits({ ...FIX, text: 'trailing   \n' }));
  assert.equal(result.status, 'ok', result.error);
  assert.match(patchOf(repo, result), /^\+trailing {3}$/m);
  const before = snapshot(repo);
  apply(repo, result.runId);
  assert.equal(textOf(repo, 'src/a.js'), 'trailing   \n');
  revert(repo, result.runId);
  assert.deepEqual(snapshot(repo), before);
});

test('an edited record or patch is not applied', async () => {
  const { repo, id } = await finished();
  const record = readRecord(repo, id);
  const runs = path.join(repo.dir, '.tl-telar/runs');
  const patch = fs.readFileSync(path.join(runs, `${id}.patch`), 'utf8');
  const before = snapshot(repo);
  const refuses = (change, text, errorClass, message) => {
    const value = { ...record, patchSha256: digest(Buffer.from(text)), ...change };
    repo.write('.tl-telar/runs/edited.json', JSON.stringify(value));
    repo.write('.tl-telar/runs/edited.patch', text);
    fails(() => apply(repo, 'edited'), errorClass, message);
    assert.deepEqual(snapshot(repo), before);
  };
  refuses({ patchSha256: record.patchSha256 }, patch.replace('+new', '+other'), 'input_error', /was changed after the run/);
  refuses({}, patch.replace('+new', '+other'), 'conflict');
  refuses({ scope: ['lib'] }, patch, 'patch_rejected', /outside the scope/);
  refuses({ scope: ['.git'] }, patch, 'input_error');
  refuses({ files: record.files.slice(1) }, patch, 'conflict');
  refuses({ files: [...record.files, { path: '../x', before: null, after: record.files[0].after }] }, patch, 'input_error');
  refuses({ files: [] }, patch, 'input_error', /damaged/);
  refuses({ status: 'error' }, patch, 'input_error', /did not finish/);
  refuses({ kind: 'review' }, patch, 'input_error', /not a write run/);
  for (const name of ['nothing', '../x', '']) fails(() => apply(repo, name), 'input_error');
  repo.git('add', '-f', `.tl-telar/runs/${id}.json`); // a record that the repository could provide does not count
  fails(() => apply(repo, id), 'input_error', /tracked/);
});

test('only one apply or revert runs at a time', async () => {
  const { repo, id } = await finished();
  const lock = path.join(repo.dir, '.tl-telar/runs/apply.lock');
  fs.writeFileSync(lock, String(process.pid));
  fails(() => apply(repo, id), 'input_error', /another --apply or --revert is running/);
  fs.writeFileSync(lock, '999999999');
  assert.equal(apply(repo, id).status, 'ok', 'the lock of a killed process does not count');
  assert.ok(!fs.existsSync(lock));
});

// --- Command line ------------------------------------------------------------------------------------

test('the command line refuses wrong combinations and warns about reading', async () => {
  const { repo, id } = await finished();
  const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo.dir, encoding: 'utf8' });
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /CAN READ files outside the project/);
  for (const args of [['--apply', id, '--revert', id], ['--apply', id, '--task', 'x'], ['--apply'], ['--resume', id, '--scope', 'src'], ['--task', 'x', '--timeout', '3601'], ['--commit'], ['--apply', 'nothing', '--reviewed-by', 'opus'],
    ['--apply', id], ['--apply', id, '--reviewed-by', 'me'], ['--revert', id, '--reviewed-by', 'opus'], ['--reviewed-by', 'opus', '--task', 'x']]) {
    const { status, stdout } = cli(...args);
    assert.deepEqual([status, JSON.parse(stdout).errorClass], [3, 'input_error'], args.join(' '));
  }
  assert.match(help.stdout, /not checked and proves nothing/);
  const applied = cli('--apply', id, '--reviewed-by', 'opus');
  assert.deepEqual([applied.status, JSON.parse(applied.stdout).action], [0, 'apply']);
  const again = cli('--apply', id, '--reviewed-by', 'opus');
  assert.deepEqual([again.status, JSON.parse(again.stdout).errorClass], [3, 'conflict']);
  assert.equal(cli('--revert', id).status, 0);
});

test('Codex as the host never starts Sol or Astra to write', async () => {
  const repo = project();
  for (const family of [undefined, 'sol', 'astra']) {
    const { result, events } = await run(repo, edits(FIX), { family, host: 'codex' });
    assert.deepEqual([result.errorClass, result.patch, events], ['host_model', null, []], family);
  }
  const first = await run(repo, edits(FIX));
  const resumed = await run(repo, edits(FIX), { resume: first.result.runId, host: 'codex' });
  assert.deepEqual([first.result.status, resumed.result.errorClass, resumed.events], ['ok', 'host_model', []]);
  // Nothing can start here, also without the check: the project allows no provider.
  const closed = project({ settings: null });
  const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: closed.dir, encoding: 'utf8' });
  assert.match(cli('--help').stdout, /\[--host claude\|codex\|pi\]/);
  for (const [args, errorClass] of [[['--host', 'codex'], 'host_model'], [['--host', 'claude'], 'not_permitted'], [['--host', 'nobody'], 'input_error']]) {
    const { status, stdout } = cli('--task', '.tl-telar/task.md', '--scope', 'src', ...args);
    assert.deepEqual([status, JSON.parse(stdout).errorClass], [3, errorClass], args.join(' '));
  }
  const again = JSON.parse(cli('--resume', 'nothing', '--host', 'codex').stdout);
  assert.match(again.error, /no readable record/, '--resume takes --host');
  assert.match(JSON.parse(cli('--apply', 'nothing', '--reviewed-by', 'opus', '--host', 'codex').stdout).error, /nothing else/);
});

// --- Shared runner: quota ----------------------------------------------------------------------------

const ACCESS = { settings: { allow: { codex: ['read'] } } };
const quota = (usedPercent, byLimit = null) => ({
  rateLimits: { limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: 1 }, secondary: null }, rateLimitsByLimitId: byLimit,
});

test('a correction turn reads the quota again and does not start when it is used up', async () => {
  const turns = [{ text: 'not json' }, { findings: [finding()] }];
  const count = ({ methods }, name) => methods.filter((method) => method === name).length;
  const enough = await harness.run(project(ACCESS), 'codex', { turns, quotas: [quota(10), quota(79)] });
  assert.deepEqual([enough.result.status, count(enough, 'turn/start'), count(enough, 'account/rateLimits/read')], ['ok', 2, 3], enough.result.error);
  for (const [later, risk, expected] of [[100, 'risky', 'quota'], [80, 'normal', 'quota'], [80, 'risky', undefined]]) {
    const out = await harness.run(project(ACCESS), 'codex', { turns, quotas: [quota(10), quota(later)] }, { risk });
    assert.deepEqual([out.result.errorClass, count(out, 'turn/start')], [expected, expected ? 1 : 2], `${later} ${risk}`);
  }
  const single = await harness.run(project(ACCESS), 'codex', { turns: turns.slice(1) });
  assert.equal(count(single, 'account/rateLimits/read'), 2, 'one turn reads it before and after, as ever');
});

test('a limit that is used up is named', async () => {
  const error = async (value) => (await harness.run(project(ACCESS), 'codex', { quota: value }, { risk: 'risky' })).result.error;
  const other = (extra) => ({ codex_other: { primary: null, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1 }, ...extra } });
  assert.match(await error(quota(10, other())), /used up \(limit "codex_other", secondary; it names no model, so it counts for all\)/);
  assert.match(await error(quota(10, other({ normalModelSlug: 'gpt-6.10-sol' }))), /used up \(limit "codex_other", secondary\)/);
  assert.match(await error(quota(100)), /used up \(limit "codex", primary/);
  assert.equal(await error({ ...quota(10), ordinaryUsageAllowed: false }), 'the subscription quota is used up');
});
