'use strict';
// What may leave the machine: project permission, secret checks, and an honest list of what was left out.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { checkSecretName, findSecretText, decodeText, collectPackage } = require('../../scripts/tl-telar-review-package');
const harness = require('./fixtures/review-harness');

const { project, run, finding } = harness;
// Assembled, so that this file itself can go through a review.
const join = (...parts) => parts.join('');
const PRIVATE_KEY = join('-----BEGIN RSA', ' PRIVATE KEY-----');
const jwt = (payload) => [{ alg: 'HS256' }, payload].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.c2lnbmF0dXJl';
const workDirOf = ({ events }) => events.find((event) => event.workDir)?.workDir;
const refuses = async (repo, errorClass, options, provider = 'codex') => {
  const out = await run(repo, provider, {}, options);
  assert.equal(out.result.errorClass, errorClass, JSON.stringify([options, out.result.error]));
  assert.deepEqual(out.events, [], 'no provider process may start');
  return out;
};

test('a repository cannot bring its own permission', async () => {
  const source = project({ settings: null });
  source.write('.tl-telar/models.json', JSON.stringify(harness.ALLOW_ALL));
  source.git('add', '-f', '.tl-telar/models.json');
  source.git('commit', '-q', '-m', 'permission');
  const clone = `${source.dir}-clone`;
  execFileSync('git', ['clone', '-q', source.dir, clone]);
  fs.writeFileSync(path.join(clone, '.tl-telar/intent.md'), 'i\n');
  for (const provider of ['codex', 'gemini']) await refuses({ ...source, dir: clone }, 'not_permitted', {}, provider);
  // Another spelling that a case-insensitive file system opens as the same file.
  const spelled = project();
  const blob = execFileSync('git', ['hash-object', '-w', '.tl-telar/models.json'], { cwd: spelled.dir, encoding: 'utf8' }).trim();
  spelled.git('update-index', '--add', '--cacheinfo', `100644,${blob},.TL-Telar/Modelſ.json`);
  await refuses(spelled, 'not_permitted');
  // Not tracked, but not ignored either: it could be committed at any moment.
  const { result } = await refuses(project({ ignored: false }), 'not_permitted');
  assert.equal(result.runId, null);
});

test('git variables in the environment do not weaken the permission check', async () => {
  const tracked = project();
  tracked.git('add', '-f', '.tl-telar/models.json');
  tracked.git('commit', '-q', '-m', 'permission');
  const visible = project({ ignored: false });
  const other = project();
  const cases = [
    [tracked, { GIT_INDEX_FILE: path.join(harness.SANDBOX, 'no-index') }],
    [tracked, { GIT_DIR: path.join(other.dir, '.git'), GIT_WORK_TREE: tracked.dir }],
    [visible, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: path.join(other.dir, '.gitignore') }],
    [visible, { GIT_CONFIG_PARAMETERS: `'core.excludesFile'='${path.join(other.dir, '.gitignore')}'` }],
  ];
  for (const [repo, env] of cases) {
    Object.assign(process.env, env);
    try { await refuses(repo, 'not_permitted'); }
    finally { for (const name of Object.keys(env)) delete process.env[name]; }
  }
});

test('run records need an ignored directory', async () => {
  const repo = project();
  repo.write('.gitignore', '.tl-telar/models.json\n');
  const { result } = await refuses(repo, 'input_error');
  assert.equal(result.runId, null);
});

test('secret file names are recognized in any case and Unicode spelling', () => {
  const secret = ['.env', '.env.local', 'prod.env', '.envrc', '.env-prod', '.env_local', '.ENV.local', '.env.example.local', '.npmrc', 'a/.netrc', '.pypirc',
    'credentials', 'credentials.json', '.aws/config', '.ssh/config', 'app/Credentials/b.json', 'secrets.yaml', 'SECRETS/x.txt', 'ſecrets/a.txt',
    'service-account.json', 'service-account-prod.json', 'service_account.json', 'android/app/google-services.json', 'ios/GoogleService-Info.plist',
    'id_rsa', 'id_ecdsa', 'id_ed25519.pub', 'a/b.key', 'b.Key', 'x.pem', 'x.p12', 'x.pfx', 'x.jks', 'x.KEYSTORE', 'android/key.properties',
    '.git-credentials', '.pgpass', '.kube/config', 'kubeconfig', '.docker/config.json', 'infra/prod.tfvars', 'prod.auto.tfvars.json', 'terraform.tfstate', 'terraform.tfstate.backup', '.htpasswd',
    '.dev.vars', '.dev.vars.production', 'backup.env.bak', 'prod.env.local', 'prod.env.example.bak', '.codex2/auth.json', 'firebase-adminsdk-abc.json', 'my-app-firebase-adminsdk-x1-0a.json',
    'local.settings.json', 'application_default_credentials.json', '.vault-token', 'vault-password.txt', '.vault_pass', '.my.cnf', '.gnupg/x', 'x.ppk', 'x.kdbx', 'keystore.properties', '.terraformrc',
    'auth.json', '.codex/auth.json', 'home/.Composer/Auth.json', 'share/opencode/auth.json', 'tests/.auth/auth.json', 'app/.docker/config.json', '.kube/config.prod', '.kube/config/prod', '.kube/eu/prod.kubeconfig',
    '.azure/accessTokens.json', '.azure/azureProfile.json', '.azure/msal_token_cache.bin', '.azure/service_principal_entries.json', '.azure/dev/.env', '.gcloud/key.json', '.gcloud/credentials.db', 'app.env.json', 'prod.env.ts.bak'];
  // The name alone decides, and the message says so: nobody should look for a secret that was never seen.
  const message = (name) => `${name}. The file NAME matches a rule for secret files; its content was not read`;
  for (const name of secret) assert.throws(() => checkSecretName(name), (error) => error.errorClass === 'secret_blocked' && error.message === message(name), name);
  for (const name of ['.env.example', 'a/.env.sample', '.env.template', 'src/environment.ts', 'src/keyboard.ts', 'src/credentials-form.tsx', 'lib/secretsanta.dart', 'docs/keys.md', 'service-account.md',
    'prod.env.example', '.dev.vars.example', 'src/auth.ts', 'main.tf', 'prod.tfvars.example', 'docker/config.json', 'docker-compose.yml', 'vite-env.d.ts', 'firebase.json',
    'locales/en/auth.json', 'src/schemas/auth.json', '.docker/nginx.conf', '.docker/php/Dockerfile', '.azure/pipelines.yml', '.kube/deployment.yaml', '.gcloud/cloudbuild.yaml', 'src/app.env.ts', 'src/app.env.d.ts', 'src/app.env.test.ts', 'lib/app.env.dart']) {
    assert.doesNotThrow(() => checkSecretName(name), name);
  }
});

test('secret text is recognized by well-known prefixes only', () => {
  const a = (count) => 'a1B2'.repeat(count);
  const secrets = [PRIVATE_KEY, join('sk', '-', a(10)), join('sk', '-proj-', a(10)), join('sk', '-ant-api03-', a(10)), join('gh', 'p_', a(9)), join('github', '_pat_', a(15)),
    join('AK', 'IA', 'Q2W3E4R5T6Y7U2I3'), join('AI', 'za', a(8), 'abc'), join('xo', 'xb-1234567890-', a(5)), join('sb', 'p_', '0a1b'.repeat(10)), join('sb_', 'secret_', a(6)),
    join('sk_', 'live_', a(6)), jwt({ role: 'service_role', iss: 'supabase', ref: 'x' })];
  for (const text of secrets) {
    assert.ok(findSecretText(`KEY="${text}"\n`), text.slice(0, 8));
    assert.ok(findSecretText(`+x=${text}`), text.slice(0, 8));
  }
  for (const text of ['sk-loading-spinner-container-wrapper-element', 'task-12345678901234567890123456789012345', join('AK', 'IAIOSFODNN7EXAMPLE'), 'xoxb-your-token-here', 'AIza...',
    jwt({ role: 'anon', iss: 'supabase' }), jwt({ role: 'service_role', iss: 'supabase-demo' }), '-----BEGIN PUBLIC KEY-----', 'a'.repeat(200)]) {
    assert.equal(findSecretText(text), null, text.slice(0, 30));
  }
});

test('an obvious placeholder is not a secret, and does not hide a real one next to it', () => {
  const real = join('gh', 'p_', 'a1B2'.repeat(9));
  for (const text of [join('sk', '-proj-your-api-key-goes-right-here'), join('sk', '-', 'x'.repeat(40)), join('gh', 'p_', 'X'.repeat(36)), join('AI', 'za', 'example', 'a1B2'.repeat(7)),
    join('AK', 'IAIOSFODNN7EXAMPLE'), join('gh', 'p_', '0'.repeat(36))]) {
    assert.equal(findSecretText(`KEY=${text}`), null, text.slice(0, 12));
    assert.ok(findSecretText(`KEY=${text}\nOTHER=${real}`), text.slice(0, 12));
  }
});

test('secrets block the package: deleted, renamed, in context, in UTF-16, in the intent', async () => {
  for (const remove of [['rm', '-q', 'old.pem'], ['mv', 'old.pem', 'notes.txt']]) {
    const repo = project();
    repo.write('old.pem', 'TOPSECRET\n'.repeat(5));
    repo.git('add', 'old.pem');
    repo.git('commit', '-q', '-m', 'key');
    repo.git(...remove);
    await refuses(repo, 'secret_blocked');
  }
  const unchanged = project();
  unchanged.write('docs/setup.txt', PRIVATE_KEY);
  unchanged.git('add', 'docs/setup.txt');
  unchanged.git('commit', '-q', '-m', 'docs', 'docs/setup.txt');
  const { result } = await refuses(unchanged, 'secret_blocked', { context: ['docs/setup.txt'] });
  assert.match(result.error, /^docs\/setup\.txt/);
  await refuses(unchanged, 'secret_blocked', { context: ['ſecrets/a.txt'] });
  for (const bytes of [Buffer.from(PRIVATE_KEY, 'utf16le'), Buffer.from(`﻿${PRIVATE_KEY}`, 'utf16le'), Buffer.from(PRIVATE_KEY, 'utf16le').swap16()]) {
    const repo = project();
    repo.write('key.txt', bytes);
    await refuses(repo, 'secret_blocked');
  }
  const removedLine = project();
  removedLine.write('src/a.js', `${PRIVATE_KEY}\n`);
  removedLine.git('commit', '-q', '-am', 'oops');
  removedLine.write('src/a.js', 'clean();\n');
  await refuses(removedLine, 'secret_blocked');
  const intent = project();
  intent.write('.tl-telar/intent.md', PRIVATE_KEY);
  await refuses(intent, 'secret_blocked');
});

test('a file that git may store encrypted is a secret: every filter except Git LFS counts', async () => {
  for (const filter of ['git-crypt', 'crypt', 'strongbox', 'sops']) {
    const repo = project();
    repo.write('.gitattributes', `config/*.yaml filter=${filter}\n*.js filter=lfs\n`);
    repo.write('config/prod.yaml', 'plaintext in the working tree\n');
    assert.match((await refuses(repo, 'secret_blocked')).result.error, /^config\/prod\.yaml/);
    await refuses(repo, 'secret_blocked', { paths: ['src'], context: ['config/prod.yaml'] });
    assert.equal((await run(repo, 'codex', {}, { paths: ['src'] })).result.status, 'ok');
  }
});

test('paths cannot leave the repository', async () => {
  const outside = path.join(harness.SANDBOX, 'outside.txt');
  fs.writeFileSync(outside, 'OUTSIDE');
  const repo = project();
  fs.symlinkSync(outside, path.join(repo.dir, 'link.txt'));
  fs.symlinkSync(harness.SANDBOX, path.join(repo.dir, 'linked-dir'));
  for (const options of [{ context: ['../outside.txt'] }, { context: [outside] }, { context: ['link.txt'] }, { context: ['linked-dir/outside.txt'] },
    { context: ['src'] }, { context: ['.git/config'] }, { context: ['.GIT/config'] }, { paths: ['../x'] }, { intent: outside }, { rubrics: ['../../outside.txt'] },
    { rubrics: ['CLAUDE.md'] }, { base: '--output=x' }, { base: 'no-such-ref' }, { paths: ['src/context.js'] }]) await refuses(repo, 'input_error', options);
});

test('links and nested repositories are left out and listed', async () => {
  const outside = path.join(harness.SANDBOX, 'outside-dir');
  fs.mkdirSync(outside);
  // `git diff --no-index /dev/null <link to a directory>` compares with a file called "null" in it.
  fs.writeFileSync(path.join(outside, 'null'), 'OUTSIDE-CONTENT\n');
  const repo = project();
  fs.symlinkSync(outside, path.join(repo.dir, 'dirlink'));
  fs.symlinkSync(path.join(outside, 'null'), path.join(repo.dir, 'filelink'));
  repo.write('nested/x.js', 'nested();\n');
  execFileSync('git', ['init', '-q'], { cwd: path.join(repo.dir, 'nested') });
  const out = await run(repo, 'codex');
  assert.equal(out.result.status, 'ok', out.result.error);
  assert.doesNotMatch(JSON.stringify(workDirOf(out)), /OUTSIDE-CONTENT|nested\(\)/);
  assert.deepEqual(Object.fromEntries(out.result.omitted.map(({ path: name, reason }) => [name, reason])),
    { dirlink: 'symbolic link', filelink: 'symbolic link', 'nested/': 'nested repository or submodule' });
  assert.equal(out.result.complete, false);
  assert.deepEqual(out.result.sentFiles.sort(), ['src/a.js', 'src/new.js']);
  assert.deepEqual([out.record.omitted, out.record.sentFiles, out.record.complete], [out.result.omitted, out.result.sentFiles, false]);
});

test('submodule content never enters the patch, whatever the git configuration says', async () => {
  const repo = project();
  const library = project();
  library.write('.env', 'SUBMODULE-SECRET=1\n');
  library.git('add', '-f', '.env');
  library.git('commit', '-q', '-m', 'env');
  repo.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library.dir, 'vendor');
  repo.git('config', 'diff.submodule', 'diff');
  const out = await run(repo, 'codex');
  assert.equal(out.result.status, 'ok', out.result.error);
  assert.doesNotMatch(JSON.stringify(out.events), /SUBMODULE-SECRET/);
  assert.deepEqual(out.result.omitted, [{ path: 'vendor', reason: 'nested repository or submodule' }]);
});

test('the package holds the intent, the whole change and the requested context', async () => {
  const repo = project();
  repo.git('config', 'diff.noprefix', 'true');
  repo.write('src/empty.js', '');
  repo.write('src/open.js', 'noNewline();');
  const out = await run(repo, 'codex', {}, { context: ['src/context.js'] });
  const workDir = workDirOf(out);
  assert.deepEqual(Object.keys(workDir).sort(),
    ['change.patch', 'files/src/a.js', 'files/src/context.js', 'files/src/empty.js', 'files/src/new.js', 'files/src/open.js', 'intent.md']);
  assert.match(workDir['change.patch'], /--- a\/src\/a\.js[\s\S]*\+const b = 3;/);
  assert.deepEqual([out.result.complete, out.result.omitted, out.result.notReviewed], [true, [], []]);
  // The new-file part must be a patch that git accepts and that recreates the files.
  const target = project();
  fs.rmSync(path.join(target.dir, 'src/new.js'));
  target.git('checkout', '-q', '--', '.');
  fs.writeFileSync(path.join(target.dir, '.tl-telar/p.patch'), workDir['change.patch']);
  target.git('apply', '.tl-telar/p.patch');
  for (const name of ['src/a.js', 'src/new.js', 'src/open.js', 'src/empty.js']) {
    assert.equal(fs.readFileSync(path.join(target.dir, name), 'utf8'), fs.readFileSync(path.join(repo.dir, name), 'utf8'), name);
  }
  assert.deepEqual(out.result.notRequested, []);
});

test('collectPackage never reads an ignored replacement for a staged deletion', (t) => {
  const repo = project();
  const name = 'src/context.js';
  const canary = 'SYNTHETIC_IGNORED_REPLACEMENT';
  const options = { base: 'HEAD', paths: [], context: [], intent: 'Review the change.' };
  repo.write('.git/info/exclude', `/${name}\n`);
  repo.git('rm', '-q', '--', name);

  const deletion = collectPackage(repo.dir, { ...options, paths: [name] });
  assert.deepEqual(deletion.sentFiles, [name]);
  assert.equal(deletion.files.size, 0);
  assert.match(deletion.patch, /deleted file mode[\s\S]*-const context = true;/);

  repo.write(name, `${canary}\n`);
  assert.equal(repo.git('ls-files', '--others', '--exclude-standard', '--', name), '');
  const { mock } = t.mock.method(fs, 'openSync');
  const scoped = collectPackage(repo.dir, { ...options, paths: ['src/a.js'] });
  assert.deepEqual(scoped.sentFiles, ['src/a.js']);
  assert.ok(scoped.notRequested.includes(name));
  for (const selection of [{}, { paths: [name] }, { paths: ['src/a.js'], context: [name] }]) {
    assert.throws(() => collectPackage(repo.dir, { ...options, ...selection }), (error) => {
      assert.equal(error.errorClass, 'input_error');
      assert.match(error.message, /^src\/context\.js is staged for deletion.*working-tree replacement/);
      assert.ok(!error.message.includes(canary));
      return true;
    });
  }
  assert.ok(!mock.calls.some(({ arguments: [file] }) => file === path.join(repo.dir, name)), 'the replacement was opened');
});

test('collectPackage never reads an ignored replacement for a committed deletion against an earlier base', (t) => {
  const repo = project();
  const base = repo.git('rev-parse', 'HEAD').trim();
  const name = 'src/context.js';
  repo.write('.git/info/exclude', `/${name}\n`);
  repo.git('rm', '-q', '--', name);
  repo.git('commit', '-qm', 'Remove tracked file');
  const options = { base, paths: [], context: [], intent: 'Review the change.' };
  assert.match(collectPackage(repo.dir, options).patch, /deleted file mode/);
  repo.write(name, 'SYNTHETIC_IGNORED_REPLACEMENT\n');
  const { mock } = t.mock.method(fs, 'openSync');
  for (const selection of [{}, { paths: [name] }, { paths: ['src/a.js'], context: [name] }]) {
    assert.throws(() => collectPackage(repo.dir, { ...options, ...selection }), /deleted.*working-tree replacement/);
  }
  assert.ok(!mock.calls.some(({ arguments: [file] }) => file === path.join(repo.dir, name)), 'the replacement was opened');
});

test('changes left out by --paths are listed and make the review incomplete', async () => {
  const repo = project();
  const out = await run(repo, 'codex', {}, { paths: ['src/new.js'] });
  assert.deepEqual(Object.keys(workDirOf(out)).sort(), ['change.patch', 'files/src/new.js', 'intent.md']);
  assert.deepEqual([out.result.notRequested, out.result.complete], [['src/a.js'], false]);
  assert.deepEqual((await run(repo, 'codex', {}, { paths: ['src/a.js'] })).result.notRequested, ['src/new.js']);
  const whole = await run(repo, 'codex', {}, { paths: ['src'] });
  assert.deepEqual([whole.result.notRequested, whole.result.complete], [[], true]);
});

test('a base without a common commit is explained', async () => {
  const repo = project();
  const tree = repo.git('rev-parse', 'HEAD^{tree}').trim();
  const unrelated = repo.git('commit-tree', tree, '-m', 'unrelated').trim();
  assert.match((await refuses(repo, 'input_error', { base: unrelated })).result.error, /no common commit/);
});

test('text that git treats as binary is shown; what cannot be shown is reported', async () => {
  const repo = project();
  repo.write('.gitattributes', '*.js -diff\n');
  repo.write('script.ps1', Buffer.from('Write-Host hi\r\n', 'utf16le'));
  repo.git('add', '.gitattributes', 'script.ps1');
  repo.git('commit', '-q', '-m', 'more', '--', '.gitattributes', 'script.ps1');
  repo.write('script.ps1', Buffer.from('Remove-Item x\r\n', 'utf16le'));
  repo.write('new.ps1', Buffer.from('Get-Item y\r\n', 'utf16le'));
  repo.write('logo.png', Buffer.from([0x89, 0x50, 0, 0, 1, 2, 3]));
  for (const provider of ['codex', 'gemini']) {
    const out = await run(repo, provider);
    assert.equal(out.result.status, 'ok', out.result.error);
    const sent = JSON.stringify(provider === 'codex' ? workDirOf(out) : out.params('session/prompt'));
    for (const text of ['+const b = 3;', '+exports.fresh', 'Remove-Item x', '+Get-Item y']) assert.ok(sent.includes(text), `${provider}: ${text}`);
    assert.deepEqual(out.result.notReviewed.map(({ path: name }) => name).sort(), ['logo.png', 'script.ps1']);
    assert.equal(out.result.complete, false);
    assert.ok(!out.result.sentFiles.includes('logo.png') && out.result.sentFiles.includes('script.ps1'));
  }
  assert.equal(decodeText(Buffer.from('héllo')), 'héllo');
  assert.equal(decodeText(Buffer.from([1, 0, 2, 3, 4, 5])), null);
  const onlyBinary = project();
  onlyBinary.git('checkout', '-q', '--', '.');
  fs.rmSync(path.join(onlyBinary.dir, 'src/new.js'));
  onlyBinary.write('logo.png', Buffer.from([0x89, 0x50, 0, 0, 1, 2, 3]));
  assert.match((await refuses(onlyBinary, 'input_error')).result.error, /logo\.png/);
});

test('the change starts where the branch left the base, not at the tip of the base', async () => {
  const repo = project();
  repo.git('checkout', '-q', '-b', 'feature');
  repo.git('add', '.');
  repo.git('commit', '-q', '-m', 'feature');
  repo.git('checkout', '-q', '-');
  repo.write('src/other.js', 'fixByColleague();\n');
  repo.git('add', '.');
  repo.git('commit', '-q', '-m', 'other');
  repo.git('branch', 'moved');
  repo.git('checkout', '-q', 'feature');
  const patch = workDirOf(await run(repo, 'codex', {}, { base: 'moved' }))['change.patch'];
  assert.match(patch, /\+const b = 3;/);
  assert.doesNotMatch(patch, /fixByColleague/);
});

test('a review runs no program from the git configuration', async () => {
  const repo = project();
  const ran = path.join(harness.SANDBOX, 'ran');
  const program = (name) => `node -e "require('fs').appendFileSync('${ran}','${name} ')"`;
  const base = repo.git('rev-parse', 'HEAD').trim();
  repo.write('.gitattributes', '*.js diff=custom\n');
  for (const key of ['core.fsmonitor', 'diff.external', 'diff.custom.command', 'diff.custom.textconv']) repo.git('-c', 'core.fsmonitor=false', 'config', key, program(key));
  fs.rmSync(ran, { force: true });
  const out = await run(repo, 'codex', {}, { base });
  assert.equal(out.result.status, 'ok', out.result.error);
  assert.match(workDirOf(out)['change.patch'], /\+const b = 3;/);
  assert.equal(fs.existsSync(ran) && fs.readFileSync(ran, 'utf8'), false);
});

test('a quote must be long enough, or a whole line, to count as evidence', async () => {
  const repo = project();
  repo.write('src/new.js', 'function f() {\n  return doWork(1);\n}\n');
  const at = (line, quote) => finding({ file: 'src/new.js', line, quote });
  const { result } = await run(repo, 'codex', { turns: [{ findings: [at(1, 'f'), at(2, 'return doWork(1)'), at(2, 'doWork'), at(3, '}'), at(2, 'n   d')] }] });
  assert.deepEqual(result.findings.map(({ evidence }) => evidence), ['unverified', 'quoted', 'unverified', 'quoted', 'unverified']);
});
