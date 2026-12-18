const assert = require('node:assert/strict');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { once } = require('node:events');
const { tmpdir, homedir } = require('node:os');
const { createServer } = require('node:http');
const { delimiter, join, resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');

const root = process.env.TELAR_PACKAGE_ROOT ? resolve(process.env.TELAR_PACKAGE_ROOT) : resolve(__dirname, '../..');

// Hang detector for ONE RPC step: about three times the slowest healthy step measured on a
// heavily loaded machine (63 s). There is no limit on the sum: the steps start many short
// processes (lock, jq, git, node), so a total only measures how busy the machine is. A total
// of 15 s used to kill a healthy run there, at whatever step it had reached.
const stepLimit = 180_000;

test('Pi loads Telar commands, runs native OAuth fixtures and independently gated agy fixtures, and refuses key routes', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'telar-pi-'));
  const home = join(temp, 'home');
  const project = join(temp, 'project');
  const config = join(temp, 'config');
  const bin = join(temp, 'bin');
  for (const dir of [home, project, config, bin]) mkdirSync(dir);
  execFileSync('git', ['init', '-q', project]);
  // Copy the assembled package. Only its small external process entrypoint is substituted:
  // an isolated controller smoke can prove independent gate behavior without asserting real agy billing proof.
  const fixturePackage = join(temp, 'package');
  mkdirSync(fixturePackage);
  for (const name of ['package.json', 'pi', 'scripts', 'skills', 'resources']) {
    cpSync(join(root, name), join(fixturePackage, name), { recursive: true });
  }
  for (const name of ['pi/external-runner.js', 'resources/workflow-recipes.json', 'scripts/tl-telar-workflow-recipes.js']) assert.ok(existsSync(join(fixturePackage, name)), name);
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ packages: [fixturePackage] }));

  // A local provider for the one prompt that really leaves Pi: it shows what Pi sends.
  const sent = [];
  const local = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      sent.push({ url: req.url, body });
      res.setHeader('content-type', 'text/event-stream');
      const chunk = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      chunk({ role: 'assistant', content: 'ok' }, null);
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const localUrl = `http://127.0.0.1:${local.address().port}`;

  // Make built-in models selectable without real credentials. The test extension
  // below handles every other prompt locally before a provider request can be made.
  // Google has no entry of its own for a key: Pi finds GEMINI_API_KEY in the environment.
  const providers = Object.fromEntries(['anthropic', 'openai-codex', 'google'].map(provider => [
    provider, { ...(provider !== 'google' && { apiKey: 'test-only' }), ...(provider !== 'openai-codex' && { baseUrl: `${localUrl}/${provider}` }) },
  ]));
  providers['telar-local'] = { apiKey: 'test-only', baseUrl: `${localUrl}/local`, api: 'openai-completions', models: [{ id: 'm' }] };
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers }));
  const capture = join(temp, 'capture.ts');
  const calls = join(temp, 'review-calls.jsonl');
  const stages = join(temp, 'orchestration-calls.jsonl');
  const forbidden = join(temp, 'forbidden-provider.log');
  const okf = join(temp, 'okf-calls.jsonl');
  const answers = join(temp, 'answers.js');
  let browserFixture;
  // What stand-ins answer at the approved dispatch boundary. The real agy adapter is tested separately for an unproven route.
  writeFileSync(answers, `const { appendFileSync } = require('node:fs');
      module.exports = (model, context) => {
        if (context.systemPrompt.startsWith('Draft OKF material')) {
          appendFileSync(${JSON.stringify(okf)}, JSON.stringify({ model: model.provider, prompt: context.messages[0].content }) + '\\n');
          return { stopReason: 'stop', content: [{ type: 'text', text: 'OKF example' }] };
        }
        const input = JSON.parse(context.messages[0].content);
        const stage = /^Telar orchestration: (\u005cw+)\./.exec(context.systemPrompt)?.[1];
        if (stage) {
          appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ stage, provider: model.provider, id: input.unit?.id, dependencies: input.dependencyFiles, observedSaved: input.visibleText?.includes('Saved'), hasDiscovery: Boolean(input.discovered?.['README.md']?.includes('Fixture project conventions')) }) + '\\n');
          const unit = (id, file, deps) => ({ id, title: id, spec: 'Write the scoped text', file_scope: [file], deps,
            data_contracts: ['Text file'], edge_cases: ['Missing file'], test_plan: ['Use the supplied test command'], risk_tier: 'standard' });
          const value = stage === 'browser' ? { index: input.remaining[0].index }
            : stage === 'draft' ? { design: 'Write and validate two text files in dependency order.', units: [unit('WU-002', 'b.txt', ['WU-001']), unit('WU-001', 'a.txt', [])] }
            : stage === 'implement' ? { changes: [{ path: input.unit.file_scope[0], content: input.unit.id + '\\n' }] }
            : { verdict: 'PASS', blockers: [], ...(input.candidate ? { candidate: input.candidate } : {}) };
          return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(value) }] };
        }
        const role = /reviewer must be ([a-z-]+)/.exec(context.systemPrompt)[1];
        appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ provider: model.provider, role, input, messages: context.messages.length, hasTools: Boolean(context.tools?.length) }) + '\\n');
        return { stopReason: input.userRequest === 'Simulate truncation' ? 'length' : 'stop',
          content: [{ type: 'text', text: JSON.stringify({ reviewer: role, iteration: input.iteration,
            verdict: 'PASS', blockers: [], advisories: [], reviewed_files: [input.planPath] }) }] };
      };
  `);
  writeFileSync(join(fixturePackage, 'pi/external-runner.js'), `const fs = require('node:fs');
  const { family, prompt } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (!['carbon', 'neon', 'hydrogen'].includes(family)) throw new Error('Unexpected external fixture model: ' + family);
  const [systemPrompt, content] = prompt.split('\\n\\n## Input (JSON)\\n\\n');
  const result = require(${JSON.stringify(answers)})({ provider: 'gemini' }, { systemPrompt, messages: [{ content }] });
  process.stdout.write(JSON.stringify({ status: 'ok', answer: JSON.parse(result.content[0].text) }));`);
  writeFileSync(capture, `import { createRequire } from 'node:module';
  const answer = createRequire(import.meta.url)(${JSON.stringify(answers)});
  export default function (pi) {
    pi.on('session_start', (_event, ctx) => {
      const isUsingOAuth = ctx.modelRegistry.isUsingOAuth.bind(ctx.modelRegistry);
      const authStatus = ctx.modelRegistry.getProviderAuthStatus.bind(ctx.modelRegistry);
      ctx.modelRegistry.isUsingOAuth = model => model.provider === 'openai-codex' || isUsingOAuth(model);
      ctx.modelRegistry.getProviderAuthStatus = provider => provider === 'openai-codex' ? { configured: true, source: 'stored' } : authStatus(provider);
      ctx.modelRegistry.complete = async (model, context) => answer(model, context);
    });
    pi.on('input', (event, ctx) => {
      if (ctx.model?.provider === 'telar-local') return;
      ctx.ui.notify(event.text, 'info');
      return { action: 'handled' };
    });
  }`);
  for (const program of ['claude', 'agy', 'codex']) writeFileSync(join(bin, program), `#!/usr/bin/env node
  require('node:fs').appendFileSync(${JSON.stringify(forbidden)}, ${JSON.stringify(program)} + '\\n');
  process.exitCode = 1;
  `, { mode: 0o755 });

  const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, PI_CODING_AGENT_DIR: config, GEMINI_API_KEY: 'test-only',
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright') };
  const child = spawn(process.env.PI_BIN || 'pi', ['--offline', '--no-session', '--mode', 'rpc', '-e', capture], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;

  async function request(command, brief) {
    const requestId = String(++id);
    const step = command.message ?? command.type;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, stepLimit);
    child.stdin.write(JSON.stringify({ ...command, id: requestId }) + '\n');
    const notifications = [];
    try {
      while (true) {
        const line = await lines.next();
        assert.ok(!line.done, `${timedOut ? `No response within ${stepLimit} ms` : 'Pi exited on its own'} during "${step}". `
          + `Notifications: ${JSON.stringify(notifications.map(item => item.message))}. stderr: ${stderr.slice(-2000)}`);
        const event = JSON.parse(line.value);
        if (event.type === 'extension_ui_request') {
          if (event.method === 'notify') notifications.push(event);
          if (event.method === 'input' || event.method === 'select' || event.method === 'confirm') {
            const answer = event.method === 'select' ? { value: event.options[0] } // Enter takes the first one
              : event.method === 'confirm' ? { confirmed: true } : brief ? { value: brief } : { cancelled: true };
            child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, ...answer }) + '\n');
          }
        }
        if (event.type === 'response' && event.id === requestId) {
          assert.ok(event.success, event.error);
          return { data: event.data, notifications };
        }
      }
    } finally { clearTimeout(timer); }
  }
  const prompt = (message, brief) => request({ type: 'prompt', message }, brief);

  try {
    const { data } = await request({ type: 'get_commands' });
    const telar = data.commands.filter(command => command.name.startsWith('telar-'));
    assert.deepEqual(telar.map(command => command.name).sort(), ['telar-okf', 'telar-orchestrate', 'telar-prime', 'telar-resume', 'telar-review', 'telar-review-plan', 'telar-status']);
    assert.ok(telar.every(command => command.sourceInfo.origin === 'package'));
    assert.ok(!data.commands.some(command => command.name === 'skill:okf-knowledge-authoring'));

    const status = await prompt('/telar-status');
    assert.match(status.notifications[0].message, /Telar host: Pi.*\n.*\nReviewer: no Claude on Pi.*agy: off/);
    const prime = await prompt('/telar-prime');
    assert.match(prime.notifications[0].message, /No \.tl-telar\/knowledge directory/);
    assert.ok(!existsSync(join(project, '.tl-telar')), 'Preview commands must not create Telar state');

    const knowledge = join(project, '.tl-telar', 'knowledge');
    mkdirSync(knowledge, { recursive: true });
    writeFileSync(join(knowledge, 'patterns.jsonl'), JSON.stringify({
      id: 'fact-001', type: 'pattern', fact: 'Smoke test knowledge fact', confidence: 'high',
      tags: { platform: 'both', framework: 'any', category: 'performance' },
      updatedAt: '2026-06-01T00:00:00Z',
    }) + '\n');
    const loaded = await prompt('/telar-prime');
    assert.match(loaded.notifications[0].message, /Smoke test knowledge fact/);

    const models = (await request({ type: 'get_available_models' })).data.models;
    async function select(provider, predicate) {
      const model = models.find(model => model.provider === provider && predicate(model.id));
      assert.ok(model, `No fixture model for ${provider}`);
      return request({ type: 'set_model', provider, modelId: model.id });
    }

    // One real prompt to the local provider: the reminder is part of the system prompt that Pi sends.
    await request({ type: 'new_session' }); // .tl-telar/ exists now
    const chosen = await select('telar-local', modelId => modelId === 'm');
    assert.match(chosen.notifications.at(-1)?.message ?? '', /telar-local\/m.*billed by use/, 'choosing a key-based model warns');
    await prompt('What is next?');
    for (const start = Date.now(); !sent.length && Date.now() - start < stepLimit;) await new Promise(done => setTimeout(done, 50));
    assert.deepEqual(sent.map(({ url }) => url), ['/local/chat/completions']);
    assert.match(sent[0].body, /<telar-flow>\\nTelar flows:.*\/telar-review/);
    for (const start = Date.now(); (await request({ type: 'get_state' })).data.isStreaming && Date.now() - start < stepLimit;) await new Promise(done => setTimeout(done, 50));

    for (const [provider, prefix] of [['anthropic', 'claude-'], ['google', 'gemma-']]) {
      await select(provider, id => id.startsWith(prefix));
      const blocked = await prompt('/telar-okf should not reach an agent');
      assert.deepEqual(blocked.notifications.map(item => item.notifyType), ['error']);
      assert.match(blocked.notifications[0].message, /Nothing was sent/);
    }

    await select('google', id => id.startsWith('gemini-'));
    assert.match((await prompt('/telar-okf Check example citations')).notifications.at(-1).message, /Nothing was sent/);
    await select('openai-codex', id => id.startsWith('gpt-'));
    await prompt('/telar-okf Check example citations');
    assert.deepEqual(readFileSync(okf, 'utf8').trim().split('\n').map(JSON.parse), [{ model: 'openai-codex', prompt: 'Check example citations' }]);

    // `pi -p` has no dialogs and drops notifications: the reason must still be seen, and nothing may be sent.
    const printed = spawnSync(process.env.PI_BIN || 'pi', ['--offline', '--no-session', '--provider', 'google', '--model', 'gemini-2.5-flash', '-p', '/telar-okf Check example citations'],
      { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: stepLimit });
    assert.match(printed.stderr, /Nothing was sent.*native ChatGPT Codex endpoint/, JSON.stringify(printed));

    const planText = 'Implement a small feature and prove its behavior with a bounded regression test.\n';
    writeFileSync(join(project, 'plan with spaces.md'), planText);
    writeFileSync(join(project, 'stub.md'), 'stub');
    writeFileSync(join(project, 'large.md'), 'x'.repeat(70 * 1024));
    writeFileSync(join(temp, 'private.md'), planText);
    symlinkSync(join(temp, 'private.md'), join(project, 'external.md'));
    for (const arg of ['--iteration 4 plan with spaces.md', 'missing.md', 'stub.md', 'large.md', 'external.md', '../private.md']) {
      const response = await prompt(`/telar-review-plan ${arg}`);
      assert.ok(response.notifications.some(item => item.notifyType === 'error'), `Expected rejection of ${arg}`);
    }
    await select('google', id => id === 'gemini-2.5-flash');
    assert.match((await prompt('/telar-review-plan plan with spaces.md')).notifications.at(-1).message, /not available|native/);
    await select('openai-codex', id => id.startsWith('gpt-'));
    assert.match((await prompt('/telar-review-plan --reviewer google/gemini-2.5-flash plan with spaces.md')).notifications.at(-1).message, /not available/);
    assert.match((await prompt('/telar-review-plan plan with spaces.md')).notifications.at(-1).message, /not available/);
    assert.ok(!existsSync(calls), 'Invalid input, missing models, and cancelled review must not contact a provider');

    writeFileSync(join(project, '.gitignore'), '.tl-telar/\nnode_modules/\n');
    mkdirSync(join(home, '.telar'), { recursive: true });
    writeFileSync(join(home, '.telar/models.json'), JSON.stringify({ providers: { gemini: { enabled: true, paidTiers: ['fixture-paid'], program: join(bin, 'agy') } } }));
    writeFileSync(join(project, '.tl-telar/models.json'), '{"allow":{"gemini":["read"]}}');
    assert.match((await prompt('/telar-review-plan plan with spaces.md')).notifications.at(-1).message, /cancelled/i);
    const reviewed = await prompt('/telar-review-plan --iteration 2 plan with spaces.md', 'Add the feature with a regression test.');
    assert.match(reviewed.notifications.at(-1).message, /PASS \(iteration 2 of 3\)/);
    const recorded = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(recorded.map(call => `${call.role}:${call.provider}`).sort(),
      ['completeness:openai-codex', 'feasibility:openai-codex', 'scope-alignment:gemini']);
    for (const call of recorded) {
      assert.deepEqual(call.input, { planPath: 'plan with spaces.md', planText, userRequest: 'Add the feature with a regression test.', iteration: 2 });
      assert.equal(call.messages, 1);
      assert.equal(call.hasTools, false);
    }
    const truncated = await prompt('/telar-review-plan --iteration 3 plan with spaces.md', 'Simulate truncation');
    assert.match(truncated.notifications.at(-1).message, /FAIL \(iteration 3 of 3\)/);
    assert.match(truncated.notifications.at(-1).message, /Escalate/);

    writeFileSync(join(project, 'README.md'), '# Fixture project conventions\n');
    const roles = join(project, '.tl-telar', 'pi-roles.json');
    writeFileSync(roles, JSON.stringify({ architect: 'google/gemini-2.5-pro' }));
    assert.match((await prompt('/telar-orchestrate Create A.')).notifications.at(-1).message, /not available/, 'a profile alone does not start a key-based model');
    writeFileSync(roles, JSON.stringify({ architect: 'gemini/carbon', reviewer: 'gemini/carbon' }));
    mkdirSync(join(project, 'tests'));
    writeFileSync(join(project, 'tests', 'fixture.test.js'), "require('node:test')('work unit A exists', () => require('node:assert/strict').match(require('node:fs').readFileSync('a.txt','utf8'), /WU-001/));\n");
    const fixtures = [{ id: 'fixture-a', requirementId: 'a', method: 'command', environment: 'fixture', runnerId: 'node-test', expected: 'A exists', files: ['tests/fixture.test.js'] }];
    if (process.env.TELAR_PLAYWRIGHT_MODULE) {
      const { snapshot } = require(join(root, 'scripts/tl-telar-workflow-state.js'));
      mkdirSync(join(project, 'node_modules'));
      symlinkSync(process.env.TELAR_PLAYWRIGHT_MODULE, join(project, 'node_modules/playwright'));
      browserFixture = createServer((_req, res) => {
        res.setHeader('x-telar-candidate', snapshot(project).candidate);
        res.setHeader('content-type', 'text/html');
        res.end('<button onclick="document.querySelector(\'p\').textContent=\'Saved\'">Save</button><p>Ready</p>');
      });
      browserFixture.listen(0, '127.0.0.1');
      await once(browserFixture, 'listening');
      const url = `http://127.0.0.1:${browserFixture.address().port}`;
      fixtures.push({ id: 'fixture-live', requirementId: 'a', method: 'interactive-browser', environment: 'fixture', runnerId: 'playwright-live', expected: 'Save is visible', origin: url, url, driver: 'native-guided',
        steps: [{ action: 'click', role: 'button', name: 'Save' }, { action: 'expectText', text: 'Saved' }] });
    }
    writeFileSync(join(project, '.tl-telar', 'verification.json'), JSON.stringify({ criteria: fixtures }));
    const testArgv = JSON.stringify(['node', '-e', "if (!require('fs').existsSync('allow-tests')) process.exit(1); if (require('fs').existsSync('modify-unrelated')) require('fs').writeFileSync('unrelated.txt','unexpected')"]);
    const started = await prompt('/telar-orchestrate Create A, then B, with validation between them.', testArgv);
    assert.match(started.notifications.at(-1).message, /Paused.*validation/i);
    assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'WU-001\n');
    assert.ok(!existsSync(join(project, 'b.txt')));
    assert.ok(!existsSync(join(project, '.tl-telar/context/orchestration-lock.json')));
    assert.match((await prompt('/telar-status')).notifications.at(-1).message, /Pi run: VALIDATE · 0\/2 complete/);
    writeFileSync(join(project, 'allow-tests'), '');
    writeFileSync(join(project, 'modify-unrelated'), '');
    const sideEffect = await prompt('/telar-resume');
    assert.match(sideEffect.notifications.at(-1).message, /validation modified.*unrelated.txt/i);
    assert.ok(!existsSync(join(project, 'b.txt')));
    rmSync(join(project, 'modify-unrelated'));
    rmSync(join(project, 'unrelated.txt'));
    const resumed = await prompt('/telar-resume');
    assert.match(resumed.notifications.at(-1).message, /COMMIT-READY/);
    assert.equal(readFileSync(join(project, 'b.txt'), 'utf8'), 'WU-002\n');
    assert.match(readFileSync(join(project, '.tl-telar/plans/active-plan.md'), 'utf8'), /status: completed/);
    const saved = JSON.parse(readFileSync(join(project, '.tl-telar/context/pi-orchestration.json'), 'utf8'));
    assert.deepEqual(saved.run.verification.attempts.map(entry => entry.status), ['PASS', 'PASS', 'PASS']);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: project, encoding: 'utf8' }).split('\n').filter(line => line && !line.startsWith('??')).length, 0);
    const phases = readFileSync(stages, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(phases.filter(entry => entry.stage === 'design').length, 6);
    assert.equal(phases.find(entry => entry.stage === 'draft').hasDiscovery, true);
    assert.equal(phases.find(entry => entry.stage === 'draft').provider, 'gemini');
    assert.ok(phases.filter(entry => entry.stage === 'implement').every(entry => entry.provider === 'openai-codex'));
    assert.deepEqual(phases.filter(entry => entry.stage === 'implement').map(entry => [entry.id, entry.dependencies]),
      [['WU-001', {}], ['WU-002', { 'a.txt': 'WU-001\n' }]]);
    assert.deepEqual(phases.filter(entry => entry.stage === 'review').map(entry => [entry.id, entry.provider]),
      [['WU-001', 'gemini'], ['WU-002', 'gemini']]);
    assert.deepEqual(phases.filter(entry => entry.stage === 'final').map(entry => entry.provider).sort(), ['gemini', 'openai-codex']);
    if (browserFixture) assert.deepEqual(phases.filter(entry => entry.stage === 'browser').map(entry => [entry.provider, entry.observedSaved]),
      Array.from({ length: 3 }, () => [['gemini', false], ['gemini', true]]).flat());
    // GEMINI_API_KEY is set for all of this: no command used Google or any real provider CLI.
    assert.ok(![...recorded, ...phases].some(entry => ['google', 'claude'].includes(entry.provider)));
    assert.deepEqual(sent.map(({ url }) => url), ['/local/chat/completions']);
    assert.ok(!existsSync(forbidden), 'no real provider CLI path was reached');
    assert.equal(saved.version, 2);
    assert.ok(saved.run.writers['WU-001'][0].startsWith('openai-codex/'));
  } finally {
    child.kill('SIGKILL');
    try { await closed; } finally { browserFixture?.close(); local.close(); rmSync(temp, { recursive: true, force: true, maxRetries: 10 }); } // a killed Pi's children may still write here
  }
});
