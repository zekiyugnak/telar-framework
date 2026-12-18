'use strict';
// The contract both providers must meet, then model choice, outside reads and the CLI.
// What may leave the machine is tested in review-package.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { review, resolveModel, findOutsideReads } = require('../../scripts/tl-telar-model-review');
const harness = require('./fixtures/review-harness');

const { PROVIDERS, project, run, finding, sleep } = harness;
// Claude Code sets these for what it starts, also for these tests; with them no other host is accepted.
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) delete process.env[name];
const KEYS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS', 'TELAR_CANARY'];
const ALLOWED = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TERM|SSL_CERT_FILE|SSL_CERT_DIR|__CF_USER_TEXT_ENCODING)$/;
// Assembled, so that this file itself can go through a review.
const PRIVATE_KEY = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');

for (const [name, p] of Object.entries(PROVIDERS)) {
  const failsWith = async (errorClass, scenario, options, timing, repo = project()) => {
    const out = await run(repo, name, scenario, options, timing);
    assert.equal(out.result.status, 'error');
    assert.equal(out.result.errorClass, errorClass, out.result.error);
    assert.deepEqual(out.result.findings, []);
    assert.equal(out.result.complete, false);
    return out;
  };
  const failsBeforeLaunch = async (errorClass, repo, options) => {
    const out = await failsWith(errorClass, {}, options, {}, repo);
    assert.deepEqual(out.events, [], 'no provider process may start');
    return out;
  };
  const promptOf = (out) => JSON.stringify(out.params(p.startTurn)[0]);

  test(`${name}: no environment variable outside the allow list reaches a provider process`, async () => {
    const own = name === 'codex' ? ['CODEX_HOME'] : []; // each adapter gets its own variables and no other's
    for (const key of [...KEYS, 'CODEX_HOME']) process.env[key] = 'leak';
    try {
      const { events, result } = await run(project(), name);
      assert.equal(result.status, 'ok', result.error);
      const processes = events.filter((event) => event.env);
      assert.ok(processes.length > 0);
      for (const { env } of processes) assert.deepEqual(Object.keys(env).filter((key) => !ALLOWED.test(key)), own);
    } finally { for (const key of [...KEYS, 'CODEX_HOME']) delete process.env[key]; }
  });

  test(`${name}: nothing is sent without this provider's project permission`, async () => {
    const other = name === 'codex' ? 'gemini' : 'codex';
    for (const settings of [null, {}, { allow: { [other]: ['read'] } }, { allow: { [name]: ['write'] } }, { allowFreePlan: [name] }]) {
      await failsBeforeLaunch('not_permitted', project({ settings }));
    }
    const broken = project();
    broken.write('.tl-telar/models.json', '{ not json');
    await failsBeforeLaunch('not_permitted', broken);
    const none = project({ settings: null });
    await failsBeforeLaunch('not_permitted', none);
    assert.ok(!fs.existsSync(path.join(none.dir, '.tl-telar/models.json')));
  });

  test(`${name}: a secret file or private key blocks the whole package and only its path is reported`, async () => {
    const repo = project();
    repo.write('config/user_service.pem', 'TOPSECRET');
    const out = await failsBeforeLaunch('secret_blocked', repo);
    assert.match(out.result.error, /^config\/user_service\.pem\. .*--paths/);
    assert.deepEqual(out.result.sentFiles, []);
    const keyed = project();
    keyed.write('src/new.js', `const k = \`${PRIVATE_KEY}\nTOPSECRET\`;\n`);
    const { result, record } = await failsBeforeLaunch('secret_blocked', keyed);
    assert.match(result.error, /^src\/new\.js/);
    assert.doesNotMatch(JSON.stringify([out.result, out.record, result, record]), /TOPSECRET/);
  });

  test(`${name}: a staged version different from the working file is not reviewed`, async () => {
    const repo = project();
    repo.git('add', 'src/a.js');
    repo.write('src/a.js', 'module.exports = () => 42;\n');
    const { result } = await failsBeforeLaunch('input_error', repo);
    assert.match(result.error, /staged content differs.*src\/a\.js/);
  });

  test(`${name}: runs one turn and returns checked findings`, async () => {
    const findings = [finding(), finding({ file: 'files/src/a.js', line: 1 }), finding({ quote: 'invented();' }), finding({ line: 40 }),
      finding({ file: '../../etc/passwd' }), finding({ quote: ' ' })];
    const repo = project();
    const { result, record, methods } = await run(repo, name, { turns: [{ findings }] });
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(result.findings.map((f) => f.evidence), ['quoted', 'quoted', 'unverified', 'unverified', 'unverified', 'unverified']);
    assert.deepEqual(result.model, { family: p.family, requested: null, resolved: p.model, reported: p.model, effortSent: 'high' });
    assert.deepEqual(result.tokens, { input: 100, cachedInput: 40, output: 10, reasoning: 5, total: 110 });
    assert.equal(result.quota.before.windows[0].usedPercent, 10);
    assert.deepEqual(result.quota.after, result.quota.before);
    assert.deepEqual(result.sentFiles, ['src/a.js', 'src/new.js']);
    assert.deepEqual([result.resumed, result.complete, result.outsideRead, result.toolCalls], [false, true, false, []]);
    assert.equal(methods.filter((method) => method === p.startTurn).length, 1);
    assert.equal(record.status, 'ok');
    assert.ok(record.threadId);
    assert.deepEqual([result.threadId, result.resumeOf], [record.threadId, undefined]);
    assert.ok(!fs.existsSync(record.workDir), 'the work directory is removed');
    assert.doesNotMatch(JSON.stringify([result, record]), /example\.com|SECRET|SOURCE-OUTPUT|const b = 3|PASS|FAIL/);
  });

  test(`${name}: declines every permission request`, async () => {
    const { result, record, events } = await run(project(), name, { turns: [{ approval: true }] });
    assert.equal(result.status, 'ok', result.error);
    assert.equal(record.declinedRequests.length, 1);
    const reply = events.find((event) => event.reply).reply.result;
    assert.deepEqual(reply, name === 'codex' ? { decision: 'decline' } : { outcome: { outcome: 'selected', optionId: 'deny' } });
  });

  test(`${name}: reports commands that reached outside the work directory`, async () => {
    const { result, record } = await run(project(), name, { turns: [{ commands: ["/bin/zsh -lc 'cat /etc/hosts'"] }] });
    assert.equal(result.outsideRead, true);
    assert.match(record.commands[0], /cat \/etc\/hosts/);
  });

  test(`${name}: gives malformed output one correction turn, then bad_output`, async () => {
    const bad = [{ text: 'not json' }, { text: JSON.stringify({ findings: [{ ...finding(), extra: 1 }] }) }];
    const fixed = await run(project(), name, { turns: [bad[0], { findings: [finding()] }] });
    assert.equal(fixed.result.status, 'ok', fixed.result.error);
    assert.equal(fixed.result.tokens.total, 220);
    assert.equal(fixed.methods.filter((method) => method === p.newThread).length, 1);
    const { methods } = await failsWith('bad_output', { turns: bad });
    assert.equal(methods.filter((method) => method === p.startTurn).length, 2);
  });

  test(`${name}: quota stops a run before the turn, earlier for work that is not risky`, async () => {
    const full = await failsWith('quota', p.used(100), { risk: 'risky' });
    assert.ok(!full.methods.includes(p.startTurn));
    assert.ok(full.result.quota.before.windows[0].resetsAt);
    await failsWith('quota', p.used(80));
    assert.equal((await run(project(), name, p.used(80), { risk: 'risky' })).result.status, 'ok');
  });

  // Codex could go on with credits, so there it also stops the run; agy with credits turned on is refused before.
  test(`${name}: quota numbers that cannot be read are reported as unknown`, async () => {
    for (const value of [null, '85', undefined]) {
      const { result, methods } = await run(project(), name, p.usedRaw(value), { risk: 'risky' });
      assert.equal(result.errorClass, name === 'codex' ? 'quota' : undefined, result.error);
      assert.equal(methods.includes(p.startTurn), name !== 'codex');
      assert.equal(result.quota.before, 'unknown');
    }
  });

  test(`${name}: an unknown model, effort or missing sign-in opens no turn`, async () => {
    for (const [errorClass, scenario, options] of [['model_unresolved', p.withoutFamily], ['model_unresolved', {}, { model: 'no-such-model' }],
      ['model_unresolved', {}, { effort: 'extreme' }], ['auth', p.signedOut]]) {
      const { methods } = await failsWith(errorClass, scenario, options);
      assert.ok(!methods.includes(p.startTurn));
    }
  });

  test(`${name}: a missing program, a dead process and a silent start are unavailable`, async () => {
    const repo = project();
    const missing = await review({ cwd: repo.dir, timeout: 5, family: p.family, base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'small' },
      { command: [path.join(repo.dir, 'no-such-program')], timing: harness.TIMING });
    assert.equal(missing.errorClass, 'unavailable');
    await failsWith('unavailable', { turns: [{ die: true }] });
    await failsWith('unavailable', { silent: 'initialize' }, {}, { requestMs: 400 });
    // The main process is gone, but a helper still holds its output open.
    const started = Date.now();
    await failsWith('unavailable', { helper: 'holds output', turns: [{ die: true }] });
    assert.ok(Date.now() - started < 10_000, 'a dead provider must not be waited for until the time limit');
  });

  test(`${name}: a message of an unexpected shape ends the run, not this process`, async () => {
    await failsWith('unavailable', { turns: [{ malformed: true }] });
  });

  test(`${name}: a failed turn is reported without private identifiers`, async () => {
    const { result, record } = await failsWith('turn_failed', { turns: [{ error: p.turnError }] });
    assert.match(result.error, /failed for/);
    assert.doesNotMatch(JSON.stringify([result, record]), /owner@example|SECRET/);
  });

  test(`${name}: at the time limit it cancels the turn and leaves no process`, async () => {
    const cancelled = await failsWith('timeout', { turns: [{ hang: true }] }, { timeout: 3 });
    assert.ok(cancelled.methods.includes(p.cancelTurn));
    // A result that arrives after the limit does not turn the run into a success.
    await failsWith('timeout', { turns: [{ hang: true, interrupt: 'finish', findings: [finding()] }] }, { timeout: 3 });
    // A helper process that outlives a clean exit is ended too.
    assert.equal((await run(project(), name, { helper: true })).result.status, 'ok');
    // No answer to the cancellation, stdin EOF ignored, SIGTERM ignored.
    const stuck = await failsWith('timeout', { stubborn: true, turns: [{ hang: true, interrupt: 'ignore' }] }, { timeout: 3 });
    assert.ok(stuck.events.some((event) => event.signal === 'SIGTERM'));
  });

  test(`${name}: a signal ends the provider process and the run`, async () => {
    const repo = project();
    const { output } = await harness.signalled(repo, name, { turns: [{ hang: true }] }, (event) => event.workDir);
    assert.match(output.error, /interrupted by SIGTERM/);
    await harness.assertNoProcesses(harness.readEvents(repo.log));
  });

  test(`${name}: the record on disk lists the sent files before they are sent, also in a resumed run`, async () => {
    const repo = project();
    const first = await run(repo, name);
    const runs = path.join(repo.dir, '.tl-telar/runs');
    const known = fs.readdirSync(runs);
    const { output } = await harness.signalled(repo, name, { turns: [{ hang: true }] }, (event) => event.method === p.startTurn,
      { signal: 'SIGKILL', options: { resume: first.result.runId } });
    assert.equal(output, null);
    const [file] = fs.readdirSync(runs).filter((entry) => entry.endsWith('.json') && !known.includes(entry));
    const record = JSON.parse(fs.readFileSync(path.join(runs, file), 'utf8'));
    assert.deepEqual([record.status, record.resumeOf, record.resumed, record.sentFiles], ['running', first.result.runId, true, ['src/a.js', 'src/new.js']]);
    await harness.assertNoProcesses(harness.readEvents(repo.log));
  });

  test(`${name}: resume continues the same thread in the same directory with the current change`, async () => {
    const repo = project();
    const first = await run(repo, name, { turns: [{ findings: [finding()] }] });
    repo.git('commit', '-q', '-am', 'fix');
    repo.write('src/a.js', 'const a = 1;\nmodule.exports = { fixed: a };\n');
    const second = await run(repo, name, {}, { resume: first.result.runId });
    assert.equal(second.result.status, 'ok', second.result.error);
    assert.equal(second.result.resumed, true);
    assert.deepEqual([second.result.fallback, second.result.threadFallback], [undefined, undefined]);
    assert.deepEqual([second.result.threadId, second.result.resumeOf], [first.result.threadId, first.result.runId]);
    assert.equal(second.record.workDir, first.record.workDir);
    assert.notEqual(second.result.runId, first.result.runId);
    assert.equal(second.params(p.resumeThread)[0].cwd, first.record.workDir);
    assert.match(JSON.stringify(second.events.filter((event) => event.workDir || event.method === p.startTurn)), /fixed: a/);
    assert.match(promptOf(second), /earlier findings/);
    assert.equal(second.result.tokens.total, 110);
  });

  test(`${name}: resume takes another directory when the old one is taken or the temporary directory moved`, async () => {
    const repo = project();
    const first = await run(repo, name);
    fs.mkdirSync(first.record.workDir);
    const foreign = path.join(first.record.workDir, 'keep.txt');
    fs.writeFileSync(foreign, 'keep');
    const second = await run(repo, name, {}, { resume: first.result.runId });
    assert.equal(second.result.resumed, true, second.result.error);
    assert.notEqual(second.record.workDir, first.record.workDir);
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep');
    fs.rmSync(first.record.workDir, { recursive: true });
    const { TMPDIR } = process.env;
    process.env.TMPDIR = path.join(harness.SANDBOX, `tmp-${name}`);
    fs.mkdirSync(process.env.TMPDIR);
    try {
      const third = await run(repo, name, {}, { resume: first.result.runId });
      assert.equal(third.result.resumed, true, third.result.error);
      assert.equal(path.dirname(third.record.workDir), process.env.TMPDIR);
    } finally { if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR; }
  });

  test(`${name}: a thread serves one run at a time`, async () => {
    const repo = project();
    const first = await run(repo, name);
    const resume = (scenario) => review({ cwd: repo.dir, timeout: 20, resume: first.result.runId }, { command: harness.command(repo, name, scenario), timing: harness.TIMING });
    const long = resume({ turns: [{ delayMs: 1500 }] });
    await sleep(100);
    const refused = await resume({});
    assert.equal(refused.errorClass, 'input_error');
    assert.match(refused.error, /in use/);
    assert.equal((await long).status, 'ok');
    assert.equal((await resume({})).status, 'ok', 'the thread is free again');
    // A lock left by a run that was killed, or one without a usable process id, does not block the thread.
    const lock = path.join(repo.dir, '.tl-telar/runs', `${first.record.threadId}.lock`);
    assert.ok(!fs.existsSync(lock));
    for (const content of [String(spawnSync(process.execPath, ['-e', '']).pid), '', '0', '-1', 'broken']) {
      fs.writeFileSync(lock, content);
      assert.equal((await resume({})).status, 'ok', JSON.stringify(content));
    }
    await harness.assertNoProcesses(harness.readEvents(repo.log));
  });

  test(`${name}: after a run without a result, resume asks for a first review`, async () => {
    for (const scenario of [{}, { resumeError: { code: -32600, message: 'gone' } }]) {
      const repo = project();
      const first = await run(repo, name, { turns: [{ error: p.turnError }] });
      assert.equal(first.result.status, 'error');
      const second = await run(repo, name, scenario, { resume: first.result.runId });
      assert.equal(second.result.status, 'ok', second.result.error);
      assert.match(promptOf(second), /You are reviewing one code change\./);
      assert.doesNotMatch(promptOf(second), /earlier/);
    }
  });

  test(`${name}: a thread that cannot be opened gets one new thread with its earlier findings`, async () => {
    const repo = project();
    const first = await run(repo, name, { turns: [{ findings: [finding({ problem: 'EARLIER-PROBLEM' })] }] });
    const resumeError = { code: -32600, message: 'gone' };
    const out = await run(repo, name, { resumeError }, { resume: first.result.runId });
    assert.equal(out.result.status, 'ok', out.result.error);
    assert.equal(out.result.resumed, false);
    assert.deepEqual([out.result.fallback, out.result.threadFallback], [undefined, 'new_thread']);
    assert.notEqual(out.record.threadId, first.record.threadId);
    assert.equal(out.params(p.newThread).length, 1);
    assert.match(promptOf(out), /EARLIER-PROBLEM/);
    const limited = await run(repo, name, { resumeError: p.quotaError }, { resume: first.result.runId });
    assert.equal(limited.result.errorClass, 'quota');
    assert.ok(!limited.methods.includes(p.startTurn), 'no new thread after a quota error');
    const exhausted = await run(repo, name, p.used(100), { resume: first.result.runId });
    assert.equal(exhausted.result.errorClass, 'quota');
    assert.ok(!exhausted.methods.includes(p.resumeThread));
    // The earlier findings go through the same secret check as everything else.
    repo.write('.tl-telar/runs/edited.json', JSON.stringify({ ...first.record, findings: [finding({ quote: PRIVATE_KEY })] }));
    const leaked = await run(repo, name, { resumeError }, { resume: 'edited' });
    assert.equal(leaked.result.errorClass, 'secret_blocked');
    assert.ok(!leaked.methods.includes(p.startTurn));
    assert.deepEqual(leaked.result.sentFiles, []);
  });
}

test('an edited run record gets no more access than a new run', async () => {
  fs.writeFileSync(path.join(harness.SANDBOX, 'outside.txt'), 'OUTSIDE');
  const decoy = path.join(harness.SANDBOX, 'telar-review-decoy1');
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, 'keep.txt'), 'keep');
  const repo = project();
  const { record } = await run(repo, 'codex');
  const request = (changes) => ({ ...record, request: { ...record.request, ...changes } });
  const resumeEdited = (edited) => {
    repo.write('.tl-telar/runs/edited.json', JSON.stringify(edited));
    return run(repo, 'codex', {}, { resume: 'edited' });
  };
  for (const edited of [request({ context: ['../outside.txt'] }), request({ paths: ['../x'] }), request({ rubrics: ['CLAUDE.md'] }), request({ base: '--output=x' }),
    request({ family: 'opus' }), request({ risk: 'none' }), request({ context: 5 }), { ...record, threadId: '../../x' }, null]) {
    const { result, events } = await resumeEdited(edited);
    assert.equal(result.errorClass, 'input_error', JSON.stringify(edited?.request));
    assert.deepEqual(events, []);
  }
  const { result, record: next } = await resumeEdited({ ...record, workDir: decoy });
  assert.equal(result.status, 'ok', result.error);
  assert.notEqual(next.workDir, decoy);
  assert.ok(fs.existsSync(path.join(decoy, 'keep.txt')));
});

test('a rubric reaches the prompt', async () => {
  const rubric = 'resources/rubrics/orchestration/web-security-adversarial-rubric.md';
  const { params } = await run(project(), 'codex', {}, { rubrics: [rubric] });
  assert.match(params('turn/start')[0].input[0].text, /WS1\./);
});

test('the newest visible version of a family wins, compared by number', () => {
  const family = { name: 'sol', pattern: '^gpt-(\\d+(?:\\.\\d+)*)-sol$' };
  const models = ['gpt-6.9-sol', 'gpt-6.10-sol', 'gpt-6-sol', 'gpt-9-astra'].map((name) => ({ name, hidden: false, efforts: ['high'] }));
  models.push({ name: 'gpt-7-sol', hidden: true, efforts: ['high'] });
  assert.equal(resolveModel(models, { family, effort: 'high' }), 'gpt-6.10-sol');
  assert.equal(resolveModel(models, { family, model: 'gpt-6.9-sol', effort: 'high' }), 'gpt-6.9-sol');
  for (const bad of [{ effort: 'low' }, { model: 'x', effort: 'high' }, { family: { ...family, pattern: '^none$' }, effort: 'high' }]) {
    assert.throws(() => resolveModel(models, { family, ...bad }), (error) => error.errorClass === 'model_unresolved');
  }
});

test('outside reads: the shell wrapper and package paths do not count', () => {
  const dir = '/tmp/telar-review-abc123';
  for (const command of ["/bin/zsh -lc 'rg --files --hidden'", `/bin/bash -lc "cat ${dir}/files/a.js"`, "/bin/zsh -lc 'git diff a..b'", 'nl -ba files/a.js 2>/dev/null']) {
    assert.equal(findOutsideReads([command], dir), false, command);
  }
  for (const command of ["/bin/zsh -lc 'cat /etc/hosts'", "/bin/zsh -lc 'cat ../x'", "/bin/zsh -lc 'ls ~/.ssh'", "/bin/zsh -lc 'ls ~'", `cat ${dir}-other/x`, 'cat "$HOME/x"', 'cat $CODEX_HOME/auth.json']) {
    assert.equal(findOutsideReads([command], dir), true, command);
  }
});

test('on a Codex host Opus reviews the change with every rubric, and GPT is never started', async () => {
  const repo = project({ settings: null });
  const roster = ['maintainability-design', 'general-security'].map((name) => `resources/rubrics/orchestration/${name}-adversarial-rubric.md`);
  const start = (scenario, options) => review({ cwd: repo.dir, timeout: 60, host: 'codex', ...options },
    { command: [process.execPath, path.join(__dirname, 'fixtures/fake-claude.js'), JSON.stringify({ log: repo.log, ...scenario })], timing: harness.TIMING });
  const first = { family: 'opus', writer: 'sol', base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'normal', rubrics: roster };
  const done = await start({ turns: [{ findings: [finding()] }] }, first);
  assert.deepEqual([done.status, done.complete, done.findings, done.model.family], ['ok', true, [{ ...finding(), evidence: 'quoted' }], 'opus'], done.error);
  const { prompt } = harness.readEvents(repo.log).find((event) => event.prompt);
  assert.equal(prompt.match(/^## Extra review criteria$/gm).length, 2);
  assert.doesNotMatch(prompt, /Extra security criteria/);
  const again = await start({}, { resume: done.runId });
  assert.deepEqual([again.status, again.threadFallback], ['ok', 'new_thread'], again.error);
  const unread = await start({ turns: [{}, {}, { tools: [], findings: [finding()] }] }, first);
  assert.deepEqual([unread.errorClass, unread.complete, unread.findings, unread.fallback], ['no_read', false, [], undefined]);
  const before = harness.readEvents(repo.log).length;
  const own = await start({}, { ...first, family: 'sol', writer: 'claude' });
  assert.deepEqual([own.errorClass, own.fallback.family, harness.readEvents(repo.log).length], ['host_model', 'opus', before]);
});

test('--help prints a short usage and succeeds, also outside a repository', () => {
  for (const [script, option] of [['tl-telar-model-review', '--resume'], ['tl-telar-review-select', '--writer']]) {
    const out = spawnSync(process.execPath, [require.resolve(`../../scripts/${script}`), '--help'], { cwd: harness.SANDBOX, encoding: 'utf8' });
    assert.deepEqual([out.status, out.stderr], [0, '']);
    assert.match(out.stdout, new RegExp(`^Usage: [\\s\\S]*${option}`));
  }
});

test('the CLI takes --host, also with --resume', () => {
  // Nothing can start here, also without the check: the project allows no provider.
  const repo = project({ settings: null });
  const cli = (...args) => {
    const { status, stdout } = spawnSync(process.execPath, [require.resolve('../../scripts/tl-telar-model-review'), ...args], { cwd: repo.dir, encoding: 'utf8' });
    return [status, JSON.parse(stdout)];
  };
  const first = ['--base', 'HEAD', '--intent', '.tl-telar/intent.md', '--risk', 'normal', '--family', 'sol', '--writer', 'claude'];
  for (const [host, errorClass] of [['codex', 'host_model'], ['claude', 'not_permitted'], ['nobody', 'input_error']]) {
    const [status, result] = cli(...first, '--host', host);
    assert.deepEqual([status, result.errorClass], [3, errorClass], host);
  }
  assert.match(cli('--resume', 'nothing', '--host', 'codex')[1].error, /no readable record/);
  assert.match(cli('--resume', 'nothing', '--family', 'sol')[1].error, /only --timeout and --host/);
});

test('the CLI reports precondition failures as JSON with exit code 3', () => {
  const cli = (cwd, ...args) => {
    const out = spawnSync(process.execPath, [require.resolve('../../scripts/tl-telar-model-review'), ...args], { cwd, encoding: 'utf8' });
    return { status: out.status, result: JSON.parse(out.stdout) };
  };
  const repo = project({ settings: null });
  const args = ['--base', 'HEAD', '--intent', '.tl-telar/intent.md', '--risk', 'small'];
  const refused = cli(repo.dir, ...args);
  assert.equal(refused.status, 3);
  assert.equal(refused.result.errorClass, 'not_permitted');
  for (const bad of [['--nope'], ['--base', 'HEAD'], [...args.slice(0, 5), 'huge'], [...args, '--timeout', 'x'], [...args, '--timeout', '541'], [...args, '--family', 'opus'],
    [...args, '--family', 'carbon', '--timeout', '60'], ['--resume', '../x'], ['--resume', 'a', '--risk', 'small']]) {
    const { status, result } = cli(repo.dir, ...bad);
    assert.equal(status, 3);
    assert.equal(result.errorClass, 'input_error', bad.join(' '));
  }
});
