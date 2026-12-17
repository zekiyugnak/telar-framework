'use strict';
// The model settings: who may be used for what, and what happens when a model cannot be used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./fixtures/review-harness');
const { loadModels, resolveRole, planProblem, check } = require('../../scripts/tl-telar-models');
const { runJob, installedProgram, PRECONDITIONS } = require('../../scripts/tl-telar-model-run');
const { review } = require('../../scripts/tl-telar-model-review');
const { select } = require('../../scripts/tl-telar-review-select');
const CodexAppServer = require('../../scripts/providers/codex-app-server');
const { capture } = require('../../scripts/providers/stdio-rpc');
const catalog = require('../../resources/models/catalog.json');

const { ALL_ON, ALLOW_ALL, TIMING, SANDBOX, userSettings, project, finding, readEvents, readRecord, assertNoProcesses } = harness;
const ROLES = Object.keys(catalog.roles);
const usable = (models, role, options) => resolveRole(models, role, options).candidates.filter(({ problem }) => !problem).map(({ family }) => family);

/** Runs `body` with the given user file and puts the usual one back. */
async function withUser(settings, body) {
  userSettings(settings);
  try { return await body(); } finally { userSettings(ALL_ON); }
}

/** A review without --family: the models of the role in order, each provider with its own scenario. */
async function chain(repo, scenarios = {}, options = {}) {
  const before = readEvents(repo.log).length;
  const command = (provider) => harness.command(repo, provider === 'acme' ? 'codex' : provider, scenarios[provider] || {});
  const base = options.resume ? {} : { base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'normal' };
  const result = await review({ cwd: repo.dir, timeout: 20, ...base, ...options }, { command, timing: TIMING });
  const events = readEvents(repo.log).slice(before);
  await assertNoProcesses(events);
  return { result, events, record: result.runId ? readRecord(repo, result.runId) : null };
}
const isGemini = (event) => event.method?.startsWith('session/') || event.args?.[0] === '--version';
const OPUS = (reason) => ({ family: 'opus', effort: 'high', reason });

// --- Settings --------------------------------------------------------------------------------------

test('without any settings file every role is Claude and nothing is started', async () => {
  await withUser(null, async () => {
    const repo = project({ settings: null });
    for (const root of [null, repo.dir]) {
      const models = loadModels(root);
      assert.deepEqual(models.warnings, []);
      for (const role of ROLES) assert.deepEqual(usable(models, role), [], role);
      assert.deepEqual(ROLES.map((role) => resolveRole(models, role).claude?.family), ['opus', undefined, 'opus', 'sonnet', 'sonnet']);
    }
    const { result, events, record } = await chain(repo, {}, { risk: 'risky' });
    assert.deepEqual([result.status, result.errorClass, events], ['error', 'not_enabled', []]);
    assert.deepEqual(result.fallback, OPUS('sol: not_enabled, carbon: not_enabled'));
    assert.match(result.warnings.join(), /no_second_family/);
    assert.match(result.error, /\{"providers":\{"codex":\{"enabled":true\}\}\}/);
    assert.deepEqual([record.fallback, record.skipped], [result.fallback, result.skipped]);
    assert.deepEqual((await check(repo.dir, { command: () => assert.fail('a provider was started') })).providers.codex.ready, false);
  });
});

test('a provider needs both: turned on by the user and allowed by the project', async () => {
  const allowed = project();
  for (const user of [null, {}, { providers: { codex: { enabled: false } } }, { providers: { codex: {} } }, { providers: { codex: { enabled: 'true' } } }, { providers: { codex: true } },
    { providers: [] }, { codex: { enabled: true } }, { allow: { codex: ['read'] }, allowFreePlan: ['gemini'] }]) {
    await withUser(user, () => assert.deepEqual(usable(loadModels(allowed.dir), 'reviewer'), [], JSON.stringify(user)));
  }
  for (const settings of [null, {}, { allow: {} }, { allow: { codex: [] } }, { allow: { codex: 'read' } }, { allow: { codex: true } }, { allow: { codex: ['write'] } }, { allow: ['codex'] },
    { allow: { codex: ['read', 'everything'] } }, { providers: { codex: { enabled: true } } }]) {
    assert.deepEqual(usable(loadModels(project({ settings }).dir), 'reviewer'), [], JSON.stringify(settings));
  }
  assert.deepEqual(usable(loadModels(allowed.dir), 'reviewer'), ['sol', 'carbon']);
});

test('read does not include write, and a question without project content needs no project permission', () => {
  const reads = loadModels(project({ settings: { allow: { codex: ['read'] } } }).dir);
  assert.deepEqual([usable(reads, 'reviewer'), usable(reads, 'implementer')], [['sol'], []]);
  const writes = loadModels(project({ settings: { allow: { codex: ['write'] } } }).dir);
  assert.deepEqual([usable(writes, 'reviewer'), usable(writes, 'implementer')], [[], ['sol']]);
  assert.deepEqual(usable(loadModels(null), 'researcher'), ['neon']);
});

test('a project file cannot turn a provider on, pick a program or declare a plan paid', async () => {
  const own = { providers: { codex: { enabled: true, program: '/bin/evil', reservePercent: 100 }, gemini: { enabled: true, paidTiers: ['x'], route: 'subscription' } },
    enabled: true, program: '/bin/evil', paidTiers: ['x'], allow: ALLOW_ALL.allow };
  const { dir } = project({ settings: own });
  await withUser({ providers: { gemini: { enabled: true } } }, () => {
    const models = loadModels(dir);
    assert.deepEqual(usable(models, 'reviewer'), ['carbon']);
    assert.deepEqual([models.providers.codex.enabled, models.providers.codex.program, models.providers.codex.reservePercent, models.providers.gemini.paidTiers], [false, null, 80, []]);
    assert.equal(planProblem(models, 'gemini', 'x').errorClass, 'data_policy_blocked');
    for (const name of ['providers', 'enabled', 'program', 'paidTiers']) assert.ok(models.warnings.some((warning) => warning.includes(`"${name}"`)), name);
  });
});

test('a project file that the repository could provide does not count', () => {
  const tracked = project();
  tracked.git('add', '-f', '.tl-telar/models.json');
  const visible = project({ ignored: false });
  const linked = project({ settings: null });
  fs.writeFileSync(path.join(SANDBOX, 'elsewhere.json'), JSON.stringify(ALLOW_ALL));
  fs.symlinkSync(path.join(SANDBOX, 'elsewhere.json'), path.join(linked.dir, '.tl-telar/models.json'));
  for (const [name, { dir }] of Object.entries({ tracked, visible, linked })) {
    const models = loadModels(dir);
    assert.deepEqual(usable(models, 'reviewer'), [], name);
    assert.deepEqual(models.allowFreePlan, [], name);
    assert.match(models.warnings.join(), /ignored, because/, name);
  }
});

test('a user file inside the reviewed repository follows the same rule', () => {
  const repo = project();
  const { HOME } = process.env;
  const file = path.join(repo.dir, '.telar/models.json');
  repo.write('.telar/models.json', JSON.stringify(ALL_ON));
  try {
    process.env.HOME = repo.dir;
    assert.deepEqual(usable(loadModels(repo.dir), 'reviewer'), [], 'neither ignored nor tracked');
    repo.write('.gitignore', '.tl-telar/\n.telar/\n');
    assert.deepEqual(usable(loadModels(repo.dir), 'reviewer'), ['sol', 'carbon'], 'ignored');
    repo.git('add', '-f', '.telar/models.json');
    assert.deepEqual(usable(loadModels(repo.dir), 'reviewer'), [], 'tracked');
    assert.deepEqual(usable(loadModels(project().dir), 'reviewer'), ['sol', 'carbon'], 'another repository');
    // A home directory elsewhere whose file is a link into the repository, as with a dotfiles repository.
    process.env.HOME = path.join(SANDBOX, 'linked-home');
    fs.mkdirSync(path.join(process.env.HOME, '.telar'), { recursive: true });
    fs.symlinkSync(file, path.join(process.env.HOME, '.telar/models.json'));
    assert.deepEqual(usable(loadModels(repo.dir), 'reviewer'), []);
  } finally { process.env.HOME = HOME; }
});

test('a broken file turns every external provider off and says so', async () => {
  for (const text of ['{ not json', '', '[]', 'null', '"codex"']) {
    const repo = project();
    await withUser(text, async () => {
      const { result, events } = await chain(repo);
      assert.deepEqual([result.errorClass, events], ['not_enabled', []], text);
      assert.match(result.error, /~\/\.telar\/models\.json does not count/);
      assert.equal(result.fallback.family, 'opus');
    });
    repo.write('.tl-telar/models.json', text);
    const models = loadModels(repo.dir);
    for (const role of ROLES) assert.deepEqual(usable(models, role), [], `${role} ${text}`);
    assert.match(models.warnings.join(), /every external provider is off/);
  }
});

test('a setting that makes no sense turns its provider off, and an unknown one is reported', async () => {
  const { dir } = project();
  const on = (codex) => ({ providers: { codex: { enabled: true, ...codex }, gemini: { enabled: true } } });
  for (const bad of [{ reservePercent: '80' }, { reservePercent: 101 }, { reservePercent: -1 }, { paidTiers: 'pro' }, { paidTiers: [''] }, { program: 'codex' }, { program: './codex' }, { program: 5 }, { route: 'api' }]) {
    await withUser(on(bad), () => {
      const models = loadModels(dir);
      assert.deepEqual(usable(models, 'reviewer'), ['carbon'], JSON.stringify(bad));
      assert.match(resolveRole(models, 'reviewer').candidates[0].problem.message, new RegExp(`providers\\.codex\\.${Object.keys(bad)[0]}`));
    });
  }
  await withUser({ ...on({ enable: true }), claude: 1, providers: { ...on({ enable: true }).providers, claude: { enabled: false }, nope: {} } }, () => {
    const { warnings } = loadModels(dir);
    for (const text of ['providers.codex.enable', '"claude"', 'Claude is always on', 'unknown provider nope']) assert.ok(warnings.some((warning) => warning.includes(text)), text);
  });
});

test('the old setting gives nothing and the message shows the new line', async () => {
  const { result, events } = await chain(project({ settings: { external_review: ['codex', 'gemini-free'], third: 'gemini' } }));
  assert.deepEqual([result.errorClass, events], ['not_permitted', []]);
  assert.match(result.error, /\{"allow":\{"codex":\["read"\]\}\}/);
  assert.match(result.warnings.join(), /"external_review": this old setting has no effect/);
});

test('preferences: call, then project, then user, then catalog', async () => {
  const pick = (root, options) => resolveRole(loadModels(root), 'reviewer', options).candidates.map(({ family, effort }) => `${family}:${effort}`);
  const plain = project();
  const own = project({ settings: { ...ALLOW_ALL, roles: { reviewer: ['neon:low', 'sol:low'] } } });
  assert.deepEqual(pick(plain.dir), ['sol:high', 'carbon:high']);
  await withUser({ ...ALL_ON, roles: { reviewer: ['astra:xhigh'], planCritic: ['carbon:low'] } }, () => {
    assert.deepEqual(pick(plain.dir), ['astra:xhigh']);
    assert.deepEqual(pick(own.dir), ['neon:low', 'sol:low']);
    assert.deepEqual(pick(own.dir, { choice: { family: 'sol' } }), ['sol:low'], 'the usual effort for a named family');
    assert.deepEqual(pick(own.dir, { choice: { family: 'sol', effort: 'high' } }), ['sol:high']);
    assert.deepEqual(resolveRole(loadModels(own.dir), 'planCritic').candidates.map(({ effort }) => effort), ['low'], 'other roles keep the user setting');
  });
  const claude = loadModels(project({ settings: { ...ALLOW_ALL, roles: { reviewer: ['carbon:high', 'fable:high', 'sol:high'], researcher: [] } } }).dir);
  assert.deepEqual([usable(claude, 'reviewer'), resolveRole(claude, 'reviewer').claude], [['carbon'], { family: 'fable', effort: 'high' }]);
  assert.deepEqual([usable(claude, 'researcher'), resolveRole(claude, 'researcher').claude.family], [[], 'sonnet']);
  const wrong = loadModels(project({ settings: { ...ALLOW_ALL, roles: { reviewer: ['gpt-6-sol', 'sol', 'constructor:high', 5], nope: [], planCritic: 'sol:high' } } }).dir);
  assert.deepEqual(usable(wrong, 'reviewer'), []);
  assert.equal(wrong.warnings.length, 6);
});

test('plans: free, listed, unknown and missing ids', () => {
  const models = { providers: { gemini: { paidTiers: ['ultra', 'free-tier'] }, codex: { paidTiers: [] } }, allowFreePlan: [] };
  assert.equal(planProblem(models, 'gemini', 'ultra'), undefined);
  for (const plan of ['free-tier', 'Free-Tier', 'ULTRA', 'ultra-2']) {
    assert.equal(planProblem(models, 'gemini', plan)?.errorClass, 'data_policy_blocked', JSON.stringify(plan));
    assert.equal(planProblem({ ...models, allowFreePlan: ['gemini'] }, 'gemini', plan), undefined);
  }
  // Without a plan id nothing is known, not even that the plan is free, so accepting free plans does not help.
  for (const name of ['gemini', 'codex']) {
    const all = { providers: { [name]: { paidTiers: ['unknown', ' '] } }, allowFreePlan: [name] };
    for (const plan of ['', ' ', null, undefined, 5, {}, 'unknown', 'Unknown']) assert.equal(planProblem(all, name, plan)?.errorClass, 'data_policy_blocked', `${name} ${JSON.stringify(plan)}`);
  }
  // A new provider that says nothing about plans is checked.
  catalog.providers.acme = { adapter: 'codex-app-server' };
  try { assert.equal(planProblem({ providers: { acme: { paidTiers: [] } }, allowFreePlan: [] }, 'acme', 'pro').errorClass, 'data_policy_blocked'); }
  finally { delete catalog.providers.acme; }
});

test('codex: only plans known to be flat subscriptions, and the project file cannot add one', () => {
  const USAGE_BASED = ['self_serve_business_usage_based', 'enterprise_cbp_usage_based'];
  // Every other name in PlanType.ts of Codex 0.177.4: nothing proves that these are flat, so the owner decides.
  const UNPROVEN = ['go', 'promax', 'team', 'self_serve_business_prolite', 'ent26', 'hc_consumption', 'law', 'finserv', 'enterprise_cbp_automation', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus'];
  const problem = (plan, { paidTiers = [], allowFreePlan = [] } = {}) => planProblem({ providers: { codex: { paidTiers } }, allowFreePlan }, 'codex', plan)?.errorClass;
  const project = { allowFreePlan: ['codex'] };
  for (const plan of ['plus', 'pro', 'prolite', 'business']) assert.equal(problem(plan), undefined, plan);
  for (const plan of USAGE_BASED) {
    for (const settings of [{}, { paidTiers: [plan] }, project]) assert.equal(problem(plan, settings), 'paid_route_blocked', plan);
  }
  for (const plan of [...UNPROVEN, 'anything']) {
    assert.deepEqual([problem(plan), problem(plan, project), problem(plan, { paidTiers: [plan] })], ['data_policy_blocked', 'data_policy_blocked', undefined], plan);
  }
  assert.deepEqual([problem('free'), problem('free', { paidTiers: ['free'] }), problem('free', project)], ['data_policy_blocked', 'data_policy_blocked', undefined]);
  assert.match(planProblem({ providers: { codex: { paidTiers: [] } }, allowFreePlan: [] }, 'codex', 'edu').message, /~\/\.telar\/models\.json: \{"providers":\{"codex":\{"paidTiers":\["edu"\]\}\}\}/);
});

test('codex: a plan that may not be used sends nothing and Claude takes over with the reason', async () => {
  const onlyCodex = { allow: { codex: ['read'] } };
  const account = (planType) => ({ codex: { account: { type: 'chatgpt', planType } } });
  for (const [plan, errorClass] of [[undefined, 'data_policy_blocked'], ['free', 'data_policy_blocked'], ['unknown', 'data_policy_blocked'], ['sci', 'data_policy_blocked'],
    ['self_serve_business_usage_based', 'paid_route_blocked'], ['enterprise_cbp_usage_based', 'paid_route_blocked']]) {
    const { result, events } = await chain(project({ settings: onlyCodex }), account(plan));
    assert.equal(result.errorClass, errorClass, plan);
    assert.match(result.fallback.reason, new RegExp(`^sol: ${errorClass}`));
    assert.equal(result.fallback.family, 'opus');
    assert.deepEqual([result.sentFiles, events.some(({ method }) => ['thread/start', 'turn/start'].includes(method))], [[], false], plan);
  }
  assert.equal((await chain(project({ settings: onlyCodex }), account('prolite'))).result.status, 'ok', 'without any plan setting');
  // The user file can add a plan; the same line in the project file has no effect.
  const inProject = { ...onlyCodex, paidTiers: ['sci'], providers: { codex: { paidTiers: ['sci'] } }, allowFreePlan: ['codex'] };
  assert.equal((await chain(project({ settings: inProject }), account('sci'))).result.errorClass, 'data_policy_blocked');
  await withUser({ providers: { codex: { enabled: true, paidTiers: ['sci', 'enterprise_cbp_usage_based', 'unknown'] } } }, async () => {
    const { result } = await chain(project({ settings: onlyCodex }), account('sci'));
    assert.equal(result.status, 'ok', result.error);
    for (const id of ['enterprise_cbp_usage_based', 'unknown']) assert.ok(result.warnings.some((warning) => warning.includes(`"${id}"`)), id);
  });
});

test('in a linked worktree the permission comes from the main checkout', async () => {
  const main = project();
  const tree = `${main.dir}-tree`;
  main.git('add', 'src');
  main.git('commit', '-q', '-m', 'more');
  main.git('worktree', 'add', '-q', '--detach', tree);
  fs.writeFileSync(path.join(tree, 'src/a.js'), 'const a = 2;\n');
  fs.mkdirSync(path.join(tree, '.tl-telar'));
  fs.writeFileSync(path.join(tree, '.tl-telar/intent.md'), 'i\n');
  const { result } = await chain({ ...main, dir: tree });
  assert.equal(result.status, 'ok', result.error);
  assert.ok(fs.existsSync(path.join(tree, '.tl-telar/runs', `${result.runId}.json`)));
  // The worktree's own file gives nothing, and the main one is checked as usual.
  fs.writeFileSync(path.join(tree, '.tl-telar/models.json'), JSON.stringify(ALLOW_ALL));
  main.git('add', '-f', '.tl-telar/models.json');
  assert.deepEqual(usable(loadModels(tree), 'reviewer'), []);
  fs.rmSync(path.join(main.dir, '.tl-telar/models.json'));
  assert.deepEqual(usable(loadModels(tree), 'reviewer'), []);
});

test('a .git file that points to another project does not borrow its permission', () => {
  const victim = project();
  const tree = `${victim.dir}-real`;
  victim.git('worktree', 'add', '-q', '--detach', tree);
  const fake = path.join(SANDBOX, 'borrowed');
  fs.mkdirSync(fake);
  fs.copyFileSync(path.join(tree, '.git'), path.join(fake, '.git'));
  assert.deepEqual(usable(loadModels(tree), 'reviewer'), ['sol', 'carbon']);
  assert.deepEqual(usable(loadModels(fake), 'reviewer'), []);
});

test('the program comes from the user file or the adapter', async () => {
  const program = (name) => installedProgram(name, loadModels(null));
  assert.deepEqual([program('codex'), program('gemini')], [['codex'], [path.join(process.env.HOME, '.local/bin/agy')]]);
  await withUser({ providers: { codex: { program: '/opt/codex' }, gemini: { program: '~/bin/agy' } } }, () => {
    assert.deepEqual([program('codex'), program('gemini')], [['/opt/codex'], [path.join(process.env.HOME, 'bin/agy')]]);
  });
});

test('a tool whose payment Telar cannot check needs the declaration of the owner', async () => {
  const { providerProblem } = require('../../scripts/tl-telar-models');
  const { dir } = project({ settings: { allow: { kimi: ['read'] } } });
  const problem = () => providerProblem(loadModels(dir), 'kimi', 'read')?.errorClass;
  assert.equal(problem(), 'not_enabled');
  await withUser({ providers: { kimi: { enabled: true } } }, () => assert.equal(problem(), 'paid_route_blocked'));
  await withUser({ providers: { kimi: { enabled: true, route: 'subscription' } } }, () => assert.equal(problem(), undefined));
  // For a provider that Telar can check, the declaration has no effect.
  await withUser({ providers: { codex: { enabled: true, route: 'subscription' } } }, () => assert.match(loadModels(dir).warnings.join(), /codex\.route has no effect/));
});

// --- Falling back ----------------------------------------------------------------------------------

test('a model that fails is followed by the next one of the role, then by Claude', async () => {
  const CODEX_FAILS = { quota: harness.PROVIDERS.codex.used(100), auth: { account: null }, model_unresolved: { models: [[['gpt-7-astra']]] }, unavailable: { turns: [{ die: true }] },
    bad_output: { turns: [{ text: 'x' }, { text: 'x' }] }, turn_failed: { turns: [{ status: 'failed' }] } };
  for (const [errorClass, codex] of Object.entries(CODEX_FAILS)) {
    const { result, record } = await chain(project(), { codex, gemini: { turns: [{ findings: [finding()] }] } });
    assert.equal(result.status, 'ok', `${errorClass}: ${result.error}`);
    assert.equal(result.model.family, 'carbon');
    assert.deepEqual(result.skipped.map((entry) => [entry.family, entry.errorClass]), [['sol', errorClass]]);
    assert.ok(result.skipped[0].error);
    assert.equal(result.fallback, undefined);
    assert.deepEqual(record.skipped, result.skipped);
  }
  const repo = project();
  const both = await chain(repo, { codex: CODEX_FAILS.quota, gemini: { signedOut: true } });
  assert.equal(both.result.errorClass, 'auth');
  assert.deepEqual(both.result.fallback, OPUS('sol: quota, carbon: auth'));
  assert.deepEqual(both.result.warnings, []);
  assert.equal(fs.readdirSync(path.join(repo.dir, '.tl-telar/runs')).filter((name) => name.endsWith('.json')).length, 2, 'one record per model that was started');
});

test('a missing program falls back', async () => {
  const repo = project();
  const command = (provider) => [path.join(SANDBOX, `no-${provider}`)];
  const result = await review({ cwd: repo.dir, timeout: 20, base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'risky' }, { command, timing: TIMING });
  assert.deepEqual(result.fallback, OPUS('sol: unavailable, carbon: unavailable'));
  assert.match(result.warnings.join(), /no_second_family/);
});

test('after a timeout there is no time for another model', async () => {
  const { result, events } = await chain(project(), { codex: { turns: [{ hang: true }] } }, { timeout: 3 });
  assert.deepEqual([result.errorClass, result.fallback], ['timeout', OPUS('sol: timeout, carbon: timeout')]);
  assert.ok(!events.some(isGemini));
});

test('a free plan stops Gemini and Claude takes over', async () => {
  const { result } = await chain(project({ settings: { allow: { gemini: ['read'] } } }));
  assert.deepEqual([result.errorClass, result.fallback], ['data_policy_blocked', OPUS('sol: not_permitted, carbon: data_policy_blocked')]);
});

test('a paid route or a secret ends the external attempts at once', async () => {
  for (const codex of [{ account: { type: 'apiKey' } }, { config: { model_provider: 'proxy' } }, { turns: [{ error: { message: 'x', codexErrorInfo: 'projectSpendLimitExceeded' } }] }]) {
    const { result, events } = await chain(project(), { codex });
    assert.deepEqual([result.errorClass, result.fallback], ['paid_route_blocked', OPUS('sol: paid_route_blocked')]);
    assert.ok(!events.some(isGemini), 'no other external model');
  }
  const repo = project();
  repo.write('config/x.pem', 'x');
  const { result, events } = await chain(repo);
  assert.deepEqual([result.errorClass, result.fallback, events], ['secret_blocked', OPUS('sol: secret_blocked'), []]);
});

test('a wrong command has no fallback', async () => {
  for (const options of [{ base: 'nope' }, { family: 'opus' }, { writer: 'nobody' }, { role: 'implementer' }, { paths: ['src/context.js'] }]) {
    const { result, events } = await chain(project(), {}, options);
    assert.deepEqual([result.errorClass, result.fallback, events], ['input_error', undefined, []], JSON.stringify(options));
  }
});

test('the call decides: a named family is not replaced, the writer is left out, the third reviewer has no substitute', async () => {
  const codex = { account: null };
  const named = await chain(project(), { codex }, { family: 'sol' });
  assert.deepEqual([named.result.fallback, named.events.some(isGemini)], [OPUS('sol: auth'), false]);
  const written = await chain(project(), {}, { writer: 'astra' });
  assert.deepEqual([written.result.model.family, written.result.skipped.map(({ errorClass }) => errorClass)], ['carbon', ['same_family']]);
  const own = await chain(project(), {}, { writer: 'sol', family: 'sol' });
  assert.deepEqual([own.result.errorClass, own.events], ['same_family', []]);
  const third = await chain(project(), { gemini: { signedOut: true } }, { role: 'thirdReviewer', family: 'carbon', risk: 'risky' });
  assert.deepEqual([third.result.fallback, third.result.warnings], [{ family: null, effort: null, reason: 'carbon: auth' }, []]);
});

test('the result shows what every attempt sent and read, not only the last one', async () => {
  const codex = { turns: [{ commands: ['cat /etc/passwd'], status: 'failed', toolItem: 'webSearch' }] };
  const SENT = ['src/a.js', 'src/new.js'];
  for (const [gemini, status, carbonSent] of [[{ signedOut: true }, 'error', []], [{}, 'ok', SENT]]) {
    const repo = project();
    const { result, record } = await chain(repo, { codex, gemini });
    assert.deepEqual([result.status, result.sentFiles, result.outsideRead, result.toolCalls], [status, SENT, true, ['webSearch']]);
    const [sol, carbon] = result.attempts;
    assert.equal(result.attempts.length, 2);
    assert.deepEqual([sol.family, sol.status, sol.errorClass, sol.sentFiles, sol.outsideRead, sol.toolCalls], ['sol', 'error', 'turn_failed', SENT, true, ['webSearch']]);
    assert.deepEqual([carbon.family, carbon.status, carbon.sentFiles, carbon.outsideRead, carbon.runId], ['carbon', status, carbonSent, false, result.runId]);
    // Each record keeps the values of its own run; the last one also lists the attempts.
    const first = readRecord(repo, sol.runId);
    assert.deepEqual([first.request.family, first.sentFiles, first.outsideRead], ['sol', SENT, true]);
    assert.deepEqual([record.sentFiles, record.outsideRead, record.attempts], [carbonSent, false, result.attempts]);
  }
  const nothing = await chain(project({ settings: null }));
  assert.deepEqual([nothing.result.attempts, nothing.result.sentFiles], [[], []]);
});

test('a limit of one provider is not a wrong command: the next model or Claude takes over', async () => {
  // One long comment, not many lines of code: a virus scanner can hold the first open() of a new file of 450 KB
  // of repeated code for several seconds, here and in the fake, and then the limit of a request is reached.
  const large = (settings) => { const repo = project(settings && { settings }); repo.write('src/big.js', `// ${'x'.repeat(450_000)}\n`); return repo; };
  const afterSol = await chain(large(), { codex: harness.PROVIDERS.codex.used(100) });
  assert.deepEqual([afterSol.result.errorClass, afterSol.result.fallback], ['too_large', OPUS('sol: quota, carbon: too_large')]);
  const onlyCarbon = await chain(large({ allow: { gemini: ['read'] }, allowFreePlan: ['gemini'] }));
  assert.deepEqual([onlyCarbon.result.fallback, onlyCarbon.events], [OPUS('sol: not_permitted, carbon: too_large'), []]);
  const carbonFirst = await chain(large({ ...ALLOW_ALL, roles: { reviewer: ['carbon:high', 'sol:high'] } }));
  assert.deepEqual([carbonFirst.result.status, carbonFirst.result.model?.family], ['ok', 'sol'], 'the next model can still take it');
});

test('a time limit that is too short for a model from the settings does not stop the command', async () => {
  const { minTimeoutSec, ...timing } = TIMING; // the real minimum of every adapter
  const short = async (repo, options = {}) => review({ cwd: repo.dir, timeout: 60, base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'normal', ...options },
    { command: (provider) => harness.command(repo, provider, {}), timing });
  const repo = (...reviewer) => project({ settings: { ...ALLOW_ALL, roles: { reviewer } } });
  await withUser(null, async () => {
    const off = await short(repo('carbon:high'));
    assert.deepEqual([off.errorClass, off.fallback], ['not_enabled', OPUS('carbon: not_enabled')]);
  });
  const on = await short(repo('carbon:high'));
  assert.deepEqual([on.errorClass, on.fallback], ['timeout', OPUS('carbon: timeout')]);
  assert.match(on.error, /--timeout must be at least 180 for carbon/);
  assert.equal((await short(repo('carbon:high', 'sol:high'))).model?.family, 'sol');
  // A caller that names the model and too little time for it made a mistake.
  const named = await short(repo('sol:high'), { family: 'carbon' });
  assert.deepEqual([named.errorClass, named.fallback], ['input_error', undefined]);
});

test('an intent file with a secret name goes to no external model and Claude takes over', async () => {
  const repo = project();
  repo.write('.tl-telar/secrets.md', 'x');
  const { result, events } = await chain(repo, {}, { intent: '.tl-telar/secrets.md' });
  assert.deepEqual([result.errorClass, result.error, result.fallback, events], ['secret_blocked', '.tl-telar/secrets.md. The file NAME matches a rule for secret files; its content was not read', OPUS('secret_blocked'), []]);
  const third = await chain(repo, {}, { intent: '.tl-telar/secrets.md', role: 'thirdReviewer', family: 'carbon' });
  assert.deepEqual(third.result.fallback, { family: null, effort: null, reason: 'secret_blocked' });
});

test('resume keeps the model and checks the permission again', async () => {
  const repo = project();
  const first = await chain(repo, { codex: { account: null } }, { effort: 'low' });
  assert.equal(first.result.model.effortSent, 'low');
  const second = await chain(repo, {}, { resume: first.result.runId });
  assert.deepEqual([second.result.status, second.result.resumed, second.result.model.family, second.result.model.effortSent], ['ok', true, 'carbon', 'low']);
  const failed = await chain(repo, { gemini: { signedOut: true } }, { resume: first.result.runId });
  assert.deepEqual(failed.result.fallback, OPUS('carbon: auth'));
  repo.write('.tl-telar/models.json', JSON.stringify({ allow: { codex: ['read'] } }));
  const refused = await chain(repo, {}, { resume: first.result.runId });
  assert.deepEqual([refused.result.errorClass, refused.events], ['not_permitted', []]);
  // A run of another kind or role cannot be continued as a review.
  for (const change of [{ kind: 'write' }, { role: 'researcher' }]) {
    repo.write('.tl-telar/runs/edited.json', JSON.stringify({ ...first.record, ...change }));
    assert.equal((await chain(repo, {}, { resume: 'edited' })).result.errorClass, 'input_error', JSON.stringify(change));
  }
});

test('a run record from before these settings can still be resumed', async () => {
  const repo = project();
  const first = await chain(repo, {}, { family: 'sol' });
  const { kind, role, skipped, warnings, ...old } = first.record;
  repo.write('.tl-telar/runs/old.json', JSON.stringify({ ...old, plan: null, fallback: 'new_thread' }));
  const { result } = await chain(repo, {}, { resume: 'old' });
  assert.deepEqual([result.status, result.resumed, result.role, result.fallback], ['ok', true, 'reviewer', undefined], result.error);
});

test('the reserve is a setting', async () => {
  const used = { codex: harness.PROVIDERS.codex.used(60) };
  const status = async (reservePercent, risk) => withUser({ providers: { codex: { enabled: true, reservePercent } } }, async () => (await chain(project(), used, { risk })).result);
  const kept = await status(50, 'normal');
  assert.deepEqual([kept.errorClass, kept.fallback.reason], ['quota', 'sol: quota, carbon: not_enabled']);
  assert.equal((await status(50, 'risky')).status, 'ok');
  assert.equal((await status(61, 'normal')).status, 'ok');
});

// --- What a role may do ----------------------------------------------------------------------------

/** A job other than a review. `seen` collects what the runner gives to it. */
async function ask(cwd, role, { log, scenario = {}, ...extra } = {}) {
  const seen = {};
  const result = await runJob({
    kind: 'ask', roles: [role], cwd, timeout: 20, turn: {}, emptyResult: { answer: null }, newRequest: (root) => { seen.requestRoot = root; return {}; }, checkRequest: (request) => request, useReserve: () => true,
    prepare: ({ root, access }) => { Object.assign(seen, { root, access }); return { sentFiles: [] }; },
    fill: (dir) => { seen.filled = true; fs.writeFileSync(path.join(dir, 'q.txt'), 'q'); },
    converse: async ({ ask: send }) => ({ answer: await send('What is new?') }), ...extra,
  }, { command: (provider) => { seen.started = provider; return harness.command({ log }, provider, scenario); }, timing: TIMING });
  return { result, seen, events: readEvents(log) };
}
const PAID_GEMINI = { providers: { codex: { enabled: true }, gemini: { enabled: true, paidTiers: ['ultra'] } } };
const NEON = { tier: { id: 'ultra' }, models: ['gemini-4-neon'] };

test('a role without project access cannot send files and does not get the repository', async () => {
  await withUser(PAID_GEMINI, async () => {
    const repo = project({ settings: null });
    const { result, seen, events } = await ask(repo.dir, 'researcher', { log: repo.log, scenario: NEON });
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(seen, { requestRoot: null, root: null, access: 'none', started: 'gemini' }, 'fill is not called');
    assert.deepEqual(events.find((event) => event.workDir).workDir, {});
    const files = project({ settings: null });
    const refused = await ask(files.dir, 'researcher', { log: files.log, scenario: NEON, prepare: () => ({ sentFiles: ['src/a.js'] }) });
    assert.deepEqual([refused.result.errorClass, refused.result.sentFiles, refused.events, refused.seen.started], ['input_error', [], [], undefined]);
    assert.match(refused.result.error, /researcher.*no project files/);
  });
});

test('a job that may read must say which files it sends', async () => {
  const repo = project();
  const { result, events } = await ask(repo.dir, 'planCritic', { log: repo.log, prepare: () => ({}) });
  assert.deepEqual([result.status, events], ['error', []]);
  assert.match(result.error, /sentFiles/);
});

test('research outside a repository goes to Claude, other work there is a wrong command', async () => {
  await withUser(PAID_GEMINI, async () => {
    const log = path.join(SANDBOX, 'outside.ndjson');
    const { result, events } = await ask(SANDBOX, 'researcher', { log });
    assert.deepEqual([result.errorClass, result.fallback, events], ['unavailable', { family: 'sonnet', effort: 'high', reason: 'unavailable' }, []]);
    assert.match(result.error, /repository/);
    const critic = await ask(SANDBOX, 'planCritic', { log });
    assert.deepEqual([critic.result.errorClass, critic.result.fallback], ['input_error', undefined]);
  });
});

test('without project access any local tool that ran throws the answer away, also one that shows no path', async () => {
  const thrownAway = async (family, scenario) => {
    const repo = project({ settings: null });
    const { result } = await ask(repo.dir, 'researcher', { log: repo.log, scenario });
    assert.deepEqual([result.status, result.errorClass, result.answer, result.outsideRead, result.fallback],
      ['error', 'outside_read', null, true, { family: 'sonnet', effort: 'high', reason: `${family}: outside_read` }], `${JSON.stringify(scenario)} ${result.error}`);
    const record = readRecord(repo, result.runId);
    assert.deepEqual([result.attempts[0].errorClass, record.answer, record.outsideRead], ['outside_read', null, true]);
  };
  const kept = async (scenario) => {
    const repo = project({ settings: null });
    const { result } = await ask(repo.dir, 'researcher', { log: repo.log, scenario });
    assert.deepEqual([result.status, result.outsideRead, result.answer], ['ok', false, 'x'], `${JSON.stringify(scenario)} ${result.error}`);
  };
  await withUser(PAID_GEMINI, async () => {
    for (const turn of [{ commands: ['cat /etc/hosts'] }, { commands: ['env'] }, { tool: { name: 'something_new' } }]) await thrownAway('neon', { ...NEON, turns: [{ text: 'x', ...turn }] });
    // A refused request did not run, whether or not the call was reported before it.
    const call = { name: 'run_command', args: { CommandLine: 'env' } };
    for (const turn of [{ approval: call }, { toolBefore: { toolCallId: 't1', ...call }, approval: call }]) await kept({ ...NEON, turns: [{ text: 'x', ...turn }] });
  });
  await withUser({ ...ALL_ON, roles: { researcher: ['sol:high'] } }, async () => {
    for (const turn of [{ commands: ['env'] }, { toolItem: 'fileChange' }]) await thrownAway('sol', { turns: [{ text: 'x', ...turn }] });
    for (const toolItem of ['webSearch', { type: 'commandExecution', command: 'env', status: 'declined' }]) await kept({ turns: [{ text: 'x', toolItem }] });
    // A command that is still running when the turn ends never completes, but it has started. A declined one has not run,
    // unless the server says later that it did.
    const started = [{ type: 'commandExecution', command: 'env', cwd: '/' }];
    for (const turn of [{ started }, { started: [{ type: 'mcpToolCall' }] }, { started, approval: true, commands: ['env'] }]) await thrownAway('sol', { turns: [{ text: 'x', ...turn }] });
    for (const turn of [{ started, approval: true }, { started: [{ type: 'webSearch' }] }]) await kept({ turns: [{ text: 'x', ...turn }] });
  });
  assert.ok(!PRECONDITIONS.includes('outside_read'), 'the model has run, so the exit code is 2');
});

test('with project access a local tool is normal, and outsideRead only tells about a path outside', async () => {
  for (const [commands, outsideRead] of [[['env', 'cat change.patch'], false], [['cat /etc/hosts'], true]]) {
    const repo = project();
    const { result } = await ask(repo.dir, 'planCritic', { log: repo.log, scenario: { turns: [{ text: 'x', commands }] } });
    assert.deepEqual([result.status, result.outsideRead, result.answer], ['ok', outsideRead, 'x'], result.error);
  }
});

test('an adapter that does not support writing is not started for a role that writes', async () => {
  const { access } = CodexAppServer;
  CodexAppServer.access = ['none', 'read'];
  try {
    const repo = project({ settings: { allow: { codex: ['read', 'write'] } } });
    const { result, seen, events } = await ask(repo.dir, 'implementer', { log: repo.log });
    assert.deepEqual([result.errorClass, result.fallback, events, seen], ['unavailable', { family: 'sonnet', effort: 'high', reason: 'sol: unavailable' }, [], { requestRoot: repo.dir }]);
    assert.match(result.error, /cannot give codex "write" access/);
  } finally { CodexAppServer.access = access; }
});

test('the adapter learns the access from the catalog only, and a job without a copy of the project cannot write', async () => {
  const { preflight } = CodexAppServer.prototype;
  const given = [];
  CodexAppServer.prototype.preflight = function noted() { given.push(this.access); return preflight.call(this); };
  try {
    const repo = project();
    await ask(repo.dir, 'planCritic', { log: repo.log, access: 'write', turn: { access: 'write', sandbox: 'workspace-write' } });
    assert.deepEqual(given, ['read']);
    assert.equal(readEvents(repo.log).find(({ method }) => method === 'thread/start').params.sandbox, 'read-only');
    const writes = project({ settings: { allow: { codex: ['read', 'write'] } } });
    const { result, events } = await ask(writes.dir, 'implementer', { log: writes.log });
    assert.deepEqual([result.errorClass, result.fallback, events], ['turn_failed', { family: 'sonnet', effort: 'high', reason: 'sol: turn_failed' }, []]);
    assert.match(result.error, /no copy of the project/);
  } finally { CodexAppServer.prototype.preflight = preflight; }
});

// --- Adapters --------------------------------------------------------------------------------------

test('an adapter that does not prove a subscription is refused', async () => {
  const { preflight } = CodexAppServer.prototype;
  try {
    for (const route of [undefined, 'api', true]) {
      CodexAppServer.prototype.preflight = async function withoutProof() { return { ...await preflight.call(this), route }; };
      const { result, events } = await chain(project());
      assert.deepEqual([result.errorClass, result.fallback], ['paid_route_blocked', OPUS('sol: paid_route_blocked')]);
      assert.ok(!events.some(({ method }) => method === 'thread/start' || method === 'turn/start'));
    }
  } finally { CodexAppServer.prototype.preflight = preflight; }
});

test('an adapter cannot ask for a credential', async () => {
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLIENT_SECRET']) {
    await assert.rejects(async () => capture([process.execPath, '-e', ''], { cwd: SANDBOX, ms: 5000, abort: new AbortController().signal, env: [name] }),
      (error) => error.errorClass === 'paid_route_blocked' && error.message.includes(name));
  }
});

test('a new provider needs a catalog entry and an adapter, no change to roles or selection', async () => {
  catalog.providers.acme = { adapter: 'codex-app-server', reservePercent: 80, freeTiers: ['free'] };
  catalog.families.zed = { provider: 'acme', pattern: '^gpt-(\\d+(?:\\.\\d+)*)-astra$' };
  try {
    const settings = { allow: { acme: ['read'] }, roles: { reviewer: ['zed:high', 'sol:high'] } };
    await withUser({ providers: { acme: { enabled: true, paidTiers: ['pro'] } } }, async () => {
      const repo = project({ settings });
      const choose = (writer) => select({ risk: 'risky', writer, paths: ['src/util.ts'], models: loadModels(repo.dir) }).reviewers.map(({ family }) => family);
      assert.deepEqual([choose('claude'), choose('sol'), choose('zed')], [['opus', 'zed'], ['opus', 'zed'], ['opus', 'opus']]);
      const { result } = await chain(repo);
      assert.deepEqual([result.status, result.model.resolved, result.plan], ['ok', 'gpt-7-astra', 'pro'], result.error);
    });
    await withUser({ providers: { acme: { enabled: true } } }, async () => {
      assert.equal((await chain(project({ settings }))).result.errorClass, 'data_policy_blocked', 'an unlisted plan counts as free');
    });
    catalog.providers.acme.adapter = '../evil';
    await withUser({ providers: { acme: { enabled: true, paidTiers: ['pro'] } } }, async () => {
      assert.equal((await chain(project({ settings }))).result.status, 'error');
    });
  } finally {
    delete catalog.providers.acme;
    delete catalog.families.zed;
  }
});

test('every shipped role and adapter name is valid and every external provider is off', () => {
  const { providers, roles } = loadModels(null);
  assert.deepEqual(Object.keys(providers), ['codex', 'gemini', 'kimi']);
  assert.doesNotMatch(JSON.stringify(catalog), /"enabled"/);
  for (const [role, { models, claudeDefault }] of Object.entries(catalog.roles)) {
    assert.equal(roles[role].filter(Boolean).length, models.length, role);
    assert.ok(claudeDefault === null || resolveRole({ ...loadModels(null) }, role).claude, role);
  }
  for (const { pattern, provider } of Object.values(catalog.families)) assert.equal(Boolean(pattern), provider !== 'claude');
});

// --- check -----------------------------------------------------------------------------------------

test('check shows the plan that the account reports and sends nothing', async () => {
  const repo = project({ settings: { allow: { gemini: ['read'] } } });
  const command = (provider) => harness.command(repo, provider, provider === 'gemini' ? { tier: { id: 'g1-ultra-tier' } } : {});
  const out = await check(repo.dir, { command, timing: TIMING });
  assert.deepEqual([out.providers.gemini.ready, out.providers.gemini.plan, out.providers.gemini.problem.errorClass], [false, 'g1-ultra-tier', 'data_policy_blocked']);
  assert.match(out.providers.gemini.problem.message, /"paidTiers":\["g1-ultra-tier"\]/);
  assert.match(out.providers.gemini.unproven, /not a proof/);
  assert.equal(out.providers.codex.unproven, undefined);
  assert.deepEqual([out.providers.codex.ready, out.providers.codex.models], [true, { sol: 'gpt-6.10-sol', astra: 'gpt-7-astra' }]);
  assert.deepEqual([out.providers.codex.projectAllows, out.roles.reviewer.candidates[0]], [[], { model: 'sol:high', problem: 'not_permitted' }]);
  assert.equal(out.providers.kimi.ready, false);
  const events = readEvents(repo.log);
  assert.ok(events.length > 0);
  assert.ok(!events.some(({ method }) => ['thread/start', 'turn/start', 'session/prompt'].includes(method)));
  assert.doesNotMatch(JSON.stringify(out), /example\.com|SECRET/);
  await assertNoProcesses(events);
});

test('check says when credits close the reserve, without the balance', async () => {
  for (const [hasCredits, ready] of [[true, false], [false, true]]) {
    const repo = project();
    const quota = { rateLimits: { primary: { usedPercent: 85 }, credits: { hasCredits, unlimited: false, balance: '987.65' } } };
    const { providers: { codex } } = await check(repo.dir, { command: (provider) => harness.command(repo, provider, provider === 'codex' ? { quota } : {}), timing: TIMING });
    assert.deepEqual([codex.credits, codex.ready, codex.problem?.errorClass], [hasCredits, ready, ready ? undefined : 'quota']);
    assert.doesNotMatch(JSON.stringify(codex), /987/);
    await assertNoProcesses(readEvents(repo.log));
  }
});

test('the command line of check', () => {
  const cli = (...args) => spawnSync(process.execPath, [require.resolve('../../scripts/tl-telar-models'), ...args], { cwd: SANDBOX, encoding: 'utf8' });
  assert.match(cli('--help').stdout, /^Usage: tl-telar-models\.js check/);
  for (const bad of [[], ['nope'], ['check', '--x']]) assert.equal(cli(...bad).status, 3);
  userSettings(null);
  try {
    const out = cli('check');
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout).roles.reviewer.claude, 'opus:high');
  } finally { userSettings(ALL_ON); }
});
