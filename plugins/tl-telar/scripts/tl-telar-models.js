#!/usr/bin/env node
'use strict';
/**
 * The model settings: which provider may be used for which role, and why not. Run with --help for
 * the command line.
 *
 * Claude is the fixed base and has no settings. Every other provider is off until the owner turns it
 * on, and a project's code goes nowhere until the owner allows it for that project:
 *
 *   resources/models/catalog.json   what Telar ships: adapters, families, role defaults, and plan ids: freeTiers,
 *                                   paidTiers (flat subscriptions), usageTiers (billed by use, always refused)
 *   ~/.telar/models.json            { "providers": { "codex": { "enabled": true, "reservePercent": 80 },
 *                                       "gemini": { "enabled": true, "paidTiers": ["<id>"], "program": "~/.local/bin/agy" } },
 *                                     "roles": { "planCritic": ["carbon:high", "astra:high"] } }
 *   <project>/.tl-telar/models.json { "allow": { "codex": ["read", "write"] }, "allowFreePlan": ["gemini"], "roles": { ... } }
 *
 * A tool that is paid by use, which only the external-tools layer of Orchestrate has, also needs "paidRouteOptIn":
 * true in the user file, and one with its own endpoint "baseUrl" and "authEnvVar". Such a tool need not be in the
 * catalog. The opt-in never makes a provider usable for a role.
 *
 * Preference (roles): call, then project, then user, then catalog. A role lists families from first to
 * last choice; a Claude family in the list ends it and replaces the role's Claude default.
 * Permission: only the project file gives it, and only for providers that the user file turned on.
 * A project file that the repository itself could provide (tracked, not ignored, or a link) does not
 * count. A file that cannot be read turns every external provider off.
 *
 * For other scripts:
 *   loadModels(root)                          all settings for one repository; null outside of one
 *   resolveRole(models, role, { choice, exclude })  -> { role, access, candidates, claude }
 *     candidates: [{ family, effort, provider, problem }] in order; `problem` ({ errorClass, message })
 *                 says why one cannot be used. Nothing is started to find out, so a candidate without
 *                 a problem can still fail when it runs.
 *     claude:     { family, effort } that takes over, or null when the role is simply left out
 *   providerProblem(models, provider, access) the same check for one provider
 *   models.paidTools                          opted-in tools outside the catalog: name -> settings as in models.providers
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { git, gitRoot, requireLocal, readRegular } = require('./tl-telar-review-package');
const catalog = require('../resources/models/catalog.json');

const USAGE = `Usage: tl-telar-models.js check

Prints the model settings that apply here as JSON. Starts every provider that is turned on to read its
sign-in, plan, quota and models; no project content is sent.
Exit codes: 0 printed, 3 wrong input.
`;

const USER_FILE = '~/.telar/models.json';
const PROJECT_FILE = '.tl-telar/models.json';
const ACCESS = ['read', 'write'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTextList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim());
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const expandHome = (file) => (file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file);

// --- Catalog ---------------------------------------------------------------------------------------

const isBase = (provider) => Boolean(catalog.providers[provider].base);
const externalProviders = () => Object.keys(catalog.providers).filter((name) => !isBase(name));

/** The provider behind a family, a provider name or one of its aliases ("gpt"). */
function providerOf(name) {
  return own(catalog.families, name)?.provider
    ?? Object.keys(catalog.providers).find((provider) => provider === name || catalog.providers[provider].aliases?.includes(name));
}

/** Families that a provider other than Claude serves. */
const externalFamilies = () => Object.keys(catalog.families).filter((name) => !isBase(catalog.families[name].provider));

/** "sol:high" -> { family, effort }, or null. */
function parseModel(text) {
  const [, family, effort] = (typeof text === 'string' && /^([a-z0-9-]+):([a-z]+)$/.exec(text)) || [];
  return own(catalog.families, family) ? { family, effort } : null;
}

// --- Files -----------------------------------------------------------------------------------------

/**
 * Where the project file lives. Ignored files do not exist in a linked worktree, so that is the main
 * checkout, which must list this worktree: a pointer to another repository proves nothing by itself.
 * Null when that cannot be confirmed.
 */
function settingsRoot(root) {
  const [gitDir, commonDir] = git(root, ['rev-parse', '--absolute-git-dir', '--git-common-dir']).trim().split('\n').map((dir) => fs.realpathSync(path.resolve(root, dir)));
  if (gitDir === commonDir) return root;
  try {
    const entries = git(root, ['worktree', 'list', '--porcelain']).trim().split('\n\n').map((entry) => entry.split('\n'));
    const [main, ...linked] = entries.map(([line]) => line.replace(/^worktree /, ''));
    if (entries[0].includes('bare') || !linked.some((dir) => fs.existsSync(dir) && fs.realpathSync(dir) === root)) return null;
    const mainRoot = fs.realpathSync(main);
    return gitRoot(mainRoot) === mainRoot ? mainRoot : null;
  } catch { return null; }
}

/** { value } of a settings file; value is {} when it does not count, with the reason in `ignored` or `broken`. */
function parseSettings(content) {
  try {
    const value = JSON.parse(content.toString('utf8'));
    if (isObject(value)) return { value };
  } catch { /* reported below */ }
  return { value: {}, broken: 'it is not a JSON object' };
}

function readProjectFile(root) {
  const base = root && settingsRoot(root);
  if (!base) return { name: PROJECT_FILE, value: {}, ...(root && { ignored: 'the main checkout of this worktree was not found' }) };
  const name = base === root ? PROJECT_FILE : path.join(base, PROJECT_FILE);
  try { fs.lstatSync(path.join(base, PROJECT_FILE)); } catch { return { name, value: {} }; } // absent
  try { requireLocal(base, PROJECT_FILE); }
  catch { return { name, value: {}, ignored: 'git tracks it or does not ignore it, so it could come from the repository' }; }
  const content = readRegular(base, PROJECT_FILE);
  return { name, ...(content ? parseSettings(content) : { value: {}, ignored: 'it is a link or not a readable file' }) };
}

/** The same rule as for the project file applies when the reviewed repository contains the user file. */
function readUserFile(root) {
  const name = USER_FILE;
  const file = expandHome(USER_FILE);
  let content;
  try { content = fs.readFileSync(file); }
  catch (error) { return { name, value: {}, ...(error.code !== 'ENOENT' && { broken: `it cannot be read (${error.code})` }) }; }
  const places = [path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)), fs.realpathSync.native(file)];
  for (const base of root ? new Set([root, settingsRoot(root) ?? root]) : []) {
    for (const place of places) {
      const relative = path.relative(fs.realpathSync.native(base), place);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      try { requireLocal(base, relative); }
      catch { return { name, value: {}, ignored: 'it is part of this repository and git tracks it or does not ignore it' }; }
    }
  }
  return { name, ...parseSettings(content) };
}

// --- Settings --------------------------------------------------------------------------------------

// For a way that is paid by use. The key goes to baseUrl, so it must be https, except on this machine. A user name
// or password before the host ("https://user:pw@host") is refused: it hides the host, and messages show the address.
const PAID_FIELDS = {
  paidRouteOptIn: (value) => typeof value === 'boolean',
  baseUrl: (value) => typeof value === 'string' && /^(https:\/\/[^\s/?#@\\]+([/?#]\S*)?|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?)$/.test(value),
  authEnvVar: (value) => typeof value === 'string' && /^[A-Za-z_]\w*$/.test(value),
};
const FIELDS = {
  ...PAID_FIELDS,
  enabled: (value) => typeof value === 'boolean',
  reservePercent: (value) => Number.isFinite(value) && value >= 0 && value <= 100,
  paidTiers: isTextList,
  program: (value) => typeof value === 'string' && (path.isAbsolute(value) || value.startsWith('~/')),
  route: (value) => value === 'subscription',
};

/** One provider's settings. A value that makes no sense turns the provider off instead of being guessed. */
function readProvider(name, settings, warn) {
  const { reservePercent, declaredRoute } = catalog.providers[name];
  const provider = { enabled: false, reservePercent, paidTiers: [], program: null, route: null, paidRouteOptIn: false, baseUrl: null, authEnvVar: null, invalid: null };
  if (settings === undefined) return provider;
  if (!isObject(settings)) return { ...provider, invalid: `providers.${name}` };
  for (const [field, value] of Object.entries(settings)) {
    if (!Object.hasOwn(FIELDS, field)) warn(`unknown setting providers.${name}.${field}`);
    else if (!FIELDS[field](value)) provider.invalid ??= `providers.${name}.${field}`;
    else if (field === 'route' && !declaredRoute) warn(`providers.${name}.route has no effect: Telar checks this provider's sign-in itself`);
    else provider[field] = field === 'program' ? expandHome(value) : value;
  }
  const WHY = { free: 'is a free plan', usage: 'is billed by use', none: 'says nothing about the plan' };
  for (const tier of provider.paidTiers.filter((id) => fixedTier(name, id))) warn(`providers.${name}.paidTiers lists "${tier}", which has no effect, because it ${WHY[fixedTier(name, tier)]}`);
  return provider;
}

/** The settings of one opted-in tool that Telar's catalog does not know. */
function readPaidTool(name, settings, warn) {
  const tool = { enabled: false, paidRouteOptIn: false, baseUrl: null, authEnvVar: null, invalid: null };
  for (const [field, value] of Object.entries(settings)) {
    if (!Object.hasOwn(tool, field) || field === 'invalid') warn(`unknown setting providers.${name}.${field}`);
    else if (!FIELDS[field](value)) tool.invalid ??= `providers.${name}.${field}`;
    else tool[field] = value;
  }
  return tool;
}

function readRoles(settings, warn) {
  if (settings === undefined) return {};
  if (!isObject(settings)) { warn('"roles" must be an object'); return {}; }
  const roles = {};
  for (const [role, list] of Object.entries(settings)) {
    if (!Object.hasOwn(catalog.roles, role)) warn(`unknown role ${role}`);
    else if (!Array.isArray(list)) warn(`roles.${role} must be a list such as ["sol:high"]`);
    else {
      roles[role] = list.map(parseModel).filter(Boolean);
      for (const entry of list.filter((text) => !parseModel(text))) warn(`roles.${role}: ${JSON.stringify(entry)} is not a known family and effort such as "sol:high"`);
    }
  }
  return roles;
}

function readAllow(settings, names, warn) {
  const allow = Object.fromEntries(names.map((name) => [name, []]));
  if (settings === undefined) return allow;
  if (!isObject(settings)) { warn('"allow" must be an object such as {"codex":["read"]}'); return allow; }
  for (const [name, list] of Object.entries(settings)) {
    if (!Object.hasOwn(allow, name)) warn(`allow: unknown provider ${name}`);
    else if (!isTextList(list) || list.some((access) => !ACCESS.includes(access))) warn(`allow.${name} must be a list of "read" and "write", so it allows nothing`);
    else allow[name] = list;
  }
  return allow;
}

function loadModels(root) {
  const files = { user: readUserFile(root), project: readProjectFile(root) };
  const warnings = [];
  const warnFor = ({ name }) => (message) => warnings.push(`${name}: ${message}`);
  for (const file of Object.values(files)) {
    if (file.broken) warnFor(file)(`${file.broken}, so every external provider is off`);
    if (file.ignored) warnFor(file)(`ignored, because ${file.ignored}`);
  }
  const { user, project } = files;
  const notes = [[user, ['providers', 'roles']], [project, ['allow', 'allowFreePlan', 'roles']]];
  for (const [file, known] of notes) {
    for (const key of Object.keys(file.value).filter((name) => !known.includes(name))) {
      let why = 'unknown setting';
      if (key === 'external_review') why = 'this old setting has no effect; write {"allow":{"codex":["read"]}} instead';
      else if (key === 'providers' || Object.hasOwn(FIELDS, key)) why = `has no effect here; only ${USER_FILE} can set it`;
      else if (key.startsWith('allow')) why = 'has no effect here; only the project file can give permission';
      warnFor(file)(`"${key}": ${why}`);
    }
  }

  const settings = user.value.providers ?? {};
  const paidTools = {};
  if (!isObject(settings)) warnFor(user)('"providers" must be an object');
  else {
    for (const name of Object.keys(settings).filter((key) => !externalProviders().includes(key))) {
      if (name === 'claude') warnFor(user)('providers: Claude is always on and has no settings');
      else if (isObject(settings[name]) && settings[name].paidRouteOptIn === true) paidTools[name] = readPaidTool(name, settings[name], warnFor(user));
      else warnFor(user)(`providers: unknown provider ${name}`);
    }
  }
  const freePlan = project.value.allowFreePlan ?? [];
  if (!isTextList(freePlan)) warnFor(project)('"allowFreePlan" must be a list of providers, so it allows nothing');
  return {
    files, warnings, paidTools,
    providers: Object.fromEntries(externalProviders().map((name) => [name, readProvider(name, isObject(settings) ? own(settings, name) : undefined, warnFor(user))])),
    allow: readAllow(project.value.allow, [...externalProviders(), ...Object.keys(paidTools)], warnFor(project)),
    allowFreePlan: isTextList(freePlan) ? freePlan : [],
    roles: {
      ...Object.fromEntries(Object.entries(catalog.roles).map(([role, { models }]) => [role, models.map(parseModel)])),
      ...readRoles(user.value.roles, warnFor(user)), ...readRoles(project.value.roles, warnFor(project)),
    },
  };
}

// --- Questions about the settings ------------------------------------------------------------------

/** Why the settings do not let this provider work with this access ("none", "read" or "write"); undefined if they do. */
function providerProblem({ files: { user, project }, providers, allow }, name, access) {
  const { enabled, invalid, route } = providers[name];
  const off = (message) => ({ errorClass: 'not_enabled', message });
  if (user.broken || user.ignored) return off(`${name} is off: ${user.name} does not count, because ${user.broken || user.ignored}`);
  if (invalid) return off(`${name} is off: ${invalid} in ${user.name} is not valid`);
  if (!enabled) return off(`${name} is off; the owner can turn it on in ${user.name} with {"providers":{"${name}":{"enabled":true}}}`);
  if (catalog.providers[name].declaredRoute && !route) {
    return { errorClass: 'paid_route_blocked', message: `Telar cannot check how ${name} is paid; the owner must declare "route":"subscription" for it in ${user.name}` };
  }
  if (project.broken) return { errorClass: 'not_permitted', message: `${project.name} does not count, because ${project.broken}` };
  if (access !== 'none' && !allow[name].includes(access)) {
    const why = project.ignored ? `${project.name} does not count, because ${project.ignored}` : `the owner can allow it in ${project.name}, which git must ignore, with {"allow":{"${name}":["${access}"]}}`;
    return { errorClass: 'not_permitted', message: `${name} has no "${access}" permission for this project: ${why}` };
  }
  return undefined;
}

const sameTier = (tier) => (id) => id.toLowerCase() === tier.trim().toLowerCase();

/** A plan id that no setting can declare paid: "none" (says nothing), "usage" (billed by use) or "free"; undefined for others. */
function fixedTier(name, tier) {
  const { freeTiers = [], usageTiers = [] } = catalog.providers[name];
  if (typeof tier !== 'string' || !tier.trim() || sameTier(tier)('unknown')) return 'none';
  if (usageTiers.some(sameTier(tier))) return 'usage';
  return freeTiers.some(sameTier(tier)) ? 'free' : undefined;
}

/**
 * Why content must not go out under the plan that the account reports. Only a plan known to be a flat
 * subscription passes: one that the catalog or the user file lists. "allowFreePlan" of the project
 * accepts a free plan. It also accepts an unlisted one, which counts as free, but not where the catalog
 * names the paid plans: there an unlisted plan could just as well be billed by use.
 */
function planProblem({ providers, allowFreePlan }, name, reported) {
  const { paidTiers: shipped = [] } = catalog.providers[name];
  const kind = fixedTier(name, reported);
  const blocked = (message) => ({ errorClass: 'data_policy_blocked', message });
  if (kind === 'none') return blocked(`${name} does not say which plan the account has, so Telar cannot tell whether it is a subscription`);
  if (kind === 'usage') return { errorClass: 'paid_route_blocked', message: `the ${name} plan "${reported}" is billed by use` };
  if (!kind && (shipped.includes(reported) || providers[name].paidTiers.includes(reported))) return undefined;
  const canAccept = kind === 'free' || !shipped.length;
  if (canAccept && allowFreePlan.includes(name)) return undefined;
  const message = kind === 'free' ? `the ${name} plan "${reported}" is free`
    : `the ${name} plan "${reported}" is not known to be a flat subscription; if it is, add it to ${USER_FILE}: {"providers":{"${name}":{"paidTiers":["${reported}"]}}}`;
  return blocked(canAccept ? `${message}. The provider may read conversations of a free plan; only "allowFreePlan":["${name}"] in ${PROJECT_FILE} accepts that` : message);
}

/** `choice` is the caller's { family, effort }; `exclude` is the provider whose model wrote the work. */
function resolveRole(models, role, { choice, exclude } = {}) {
  const { access, claudeDefault, models: shipped } = catalog.roles[role];
  const list = models.roles[role];
  const isClaude = ({ family }) => isBase(catalog.families[family].provider);
  const usualEffort = ({ family }) => [...list, ...shipped.map(parseModel)].find((entry) => entry.family === family)?.effort ?? 'high';
  const chosen = choice ? [{ family: choice.family, effort: choice.effort ?? usualEffort(choice) }] : list;
  const end = chosen.findIndex(isClaude);
  const candidates = (end === -1 ? chosen : chosen.slice(0, end)).map(({ family, effort }) => {
    const { provider } = catalog.families[family];
    const problem = provider === exclude ? { errorClass: 'same_family', message: `${family} comes from the same provider as the model that wrote the work` } : providerProblem(models, provider, access);
    return { family, effort, provider, ...(problem && { problem }) };
  });
  return { role, access, candidates, claude: chosen[end] ?? list.find(isClaude) ?? parseModel(claudeDefault) };
}

// --- CLI -------------------------------------------------------------------------------------------

/** What applies in `cwd`. `command` is the same as for runJob in tl-telar-model-run.js. */
async function check(cwd, { command, timing }) {
  const { probeProvider } = require('./tl-telar-model-run'); // here, because that module needs this one
  let root = null;
  try { root = gitRoot(cwd); } catch { /* outside a repository only the user file applies */ }
  const models = loadModels(root);
  const providers = await Promise.all(externalProviders().map(async (name) => {
    const { enabled, reservePercent } = models.providers[name];
    const problem = providerProblem(models, name, 'none');
    const seen = !problem && catalog.providers[name].adapter ? await probeProvider(name, models, { command, timing }) : {};
    const failed = problem ?? seen.problem;
    return [name, { enabled, reservePercent, projectAllows: models.allow[name], ready: !failed, ...seen, problem: failed }];
  }));
  const roles = Object.keys(catalog.roles).map((role) => {
    const { access, candidates, claude } = resolveRole(models, role);
    return [role, { access, candidates: candidates.map(({ family, effort, problem }) => ({ model: `${family}:${effort}`, problem: problem?.errorClass })), claude: claude && `${claude.family}:${claude.effort}` }];
  });
  return { warnings: models.warnings, providers: Object.fromEntries(providers), roles: Object.fromEntries(roles) };
}

async function main() {
  if (process.argv.includes('--help')) { process.stdout.write(USAGE); return; }
  try {
    const { positionals } = parseArgs({ allowPositionals: true, options: {} });
    if (positionals.join(' ') !== 'check') throw new Error('the only command is "check"');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 3;
    return;
  }
  const { installedProgram } = require('./tl-telar-model-run');
  process.stdout.write(`${JSON.stringify(await check(process.cwd(), { command: installedProgram }), null, 2)}\n`);
}

module.exports = { loadModels, resolveRole, providerProblem, planProblem, providerOf, isBase, externalFamilies, parseModel, check };
if (require.main === module) main();
