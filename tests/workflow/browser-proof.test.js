const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runBrowserProof } = require('../../scripts/tl-telar-browser-proof.js');
const { snapshot } = require('../../scripts/tl-telar-workflow-state.js');
const { prepareContract } = require('../../scripts/tl-telar-verify-workflow.js');
const run = promisify(execFile);

const candidate = 'sha256:' + 'a'.repeat(64);
const steps = [
  { action: 'fill', label: 'Name', value: 'Taylor' },
  { action: 'click', role: 'button', name: 'Save' },
  { action: 'reload' },
  { action: 'expectText', text: 'Saved: Taylor' },
];

test('browser proof refuses non-loopback, unknown actions and no interaction before launch', async () => {
  for (const [url, scenario] of [['https://example.com', steps], ['http://127.0.0.1:8000', [{ action: 'evaluate', code: '1' }]],
    ['http://127.0.0.1:8000', [{ action: 'expectText', text: 'Existing text' }]]]) {
    await assert.rejects(runBrowserProof({ url, candidate, steps: scenario }, { chromium: { launch() { assert.fail('must not launch'); } } }));
  }
});

test('real Playwright browser observes persistence and refuses a wrong build', { skip: !process.env.TELAR_PLAYWRIGHT_MODULE, timeout: 30_000 }, async () => {
  const playwright = require(process.env.TELAR_PLAYWRIGHT_MODULE);
  let servedBuild = candidate;
  const server = http.createServer((_req, res) => {
    res.setHeader('x-telar-candidate', servedBuild);
    res.setHeader('content-type', 'text/html');
    res.end(`<label>Name <input id="name"></label><button id="save">Save</button><p id="out"></p><script>
      const nameInput = document.querySelector('#name');
      const update = () => document.querySelector('#out').textContent = 'Saved: ' + (localStorage.getItem('name') || '');
      document.querySelector('#save').onclick = () => { localStorage.setItem('name', nameInput.value); update(); }; update();
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const result = await runBrowserProof({ url, candidate, steps }, playwright);
    assert.equal(result.observed.origin, url);
    assert.equal(result.observed.build, candidate);
    assert.equal(result.observed.interactions, 3);
    assert.equal(result.observed.passedAssertions, 1);
    const observations = [];
    const guided = await runBrowserProof({ url, candidate, steps }, playwright, { choose: async ({ remaining, visibleText }) => {
      observations.push(visibleText);
      return remaining[0].index;
    } });
    assert.equal(guided.observed.passedAssertions, 1);
    assert.match(observations[2], /Saved: Taylor/);
    await assert.rejects(runBrowserProof({ url, candidate, steps }, playwright, { choose: async () => 99 }), /approved browser action/);
    await assert.rejects(runBrowserProof({ url, candidate: 'sha256:' + 'b'.repeat(64), steps }, playwright), /candidate/);

    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-browser-contract-')));
    try {
      await run('git', ['init', '-q'], { cwd });
      fs.writeFileSync(path.join(cwd, '.gitignore'), 'node_modules/\n.tl-telar/\n');
      fs.mkdirSync(path.join(cwd, 'node_modules'));
      fs.symlinkSync(process.env.TELAR_PLAYWRIGHT_MODULE, path.join(cwd, 'node_modules/playwright'));
      fs.writeFileSync(path.join(cwd, 'fixture.test.js'), "require('node:test')('fixture', () => require('node:assert/strict').equal(2 + 2, 4));\n");
      const config = { criteria: [
        { id: 'save-live', requirementId: 'save', method: 'interactive-browser', environment: 'fixture', runnerId: 'playwright-live', expected: 'Visible persistence', origin: url, url, steps },
        { id: 'save-ci', requirementId: 'save', method: 'command', environment: 'test', runnerId: 'node-test', expected: 'Repeatable test', files: ['fixture.test.js'] },
      ] };
      fs.writeFileSync(path.join(cwd, 'verification.json'), JSON.stringify(config));
      servedBuild = snapshot(cwd).candidate;
      const { contractId } = prepareContract(config);
      const distributions = [require.resolve('../../scripts/tl-telar-verify-workflow.js'),
        require.resolve('../../plugins/tl-telar/scripts/tl-telar-verify-workflow.js')];
      for (const [index, script] of distributions.entries()) {
        servedBuild = snapshot(cwd).candidate;
        const args = ['verification.json', contractId, `WU-00${index + 1}`];
        const invocation = [script, 'run-record', ...args];
        const check = [script, 'check-record', ...args];
        const { stdout } = await run(process.execPath, invocation, { cwd, timeout: 15000 });
        assert.equal(JSON.parse(stdout).status, 'PASS');
        assert.equal(JSON.parse((await run(process.execPath, check, { cwd })).stdout).status, 'PASS');
        servedBuild = candidate;
        await assert.rejects(run(process.execPath, invocation, { cwd, timeout: 15000 }), err => err.code === 2 && JSON.parse(err.stdout).status === 'BLOCKED');
        await assert.rejects(run(process.execPath, check, { cwd }), err => err.code === 2 && JSON.parse(err.stdout).status === 'BLOCKED');
      }
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  } finally { server.close(); }
});
