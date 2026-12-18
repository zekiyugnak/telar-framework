#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { resolveRoster } = require('../../scripts/tl-telar-reviewer-roster');

const keys = (r) => r.reviewers.map((x) => x.reviewer_key);
const crit = (paths, dd) => resolveRoster(paths, dd, { riskTier: 'critical' });
const std = (paths, dd) => resolveRoster(paths, dd, { riskTier: 'standard' });
const triv = (paths, dd) => resolveRoster(paths, dd, { riskTier: 'trivial' });

// ============================================================================
// CRITICAL tier == the historical "full roster". Domain routing still holds:
// the correct rubric per stack, never a cross-stack rubric.
// ============================================================================

// Web/admin WU (critical): web security + frontend-ux + web a11y; NEVER a mobile rubric.
{
  const k = keys(crit(['admin/features/dsar/Panel.tsx', 'admin/locales/tr.json'], 'web'));
  assert.ok(k.includes('code'));
  assert.ok(k.includes('web-security'));
  assert.ok(k.includes('frontend-ux'));
  assert.ok(k.includes('web-a11y'));
  assert.ok(!k.some((x) => x.startsWith('mobile')), 'web WU must not get any mobile reviewer');
}

// REGRESSION (talent-portal): a Vite + TanStack + Refine admin panel keeps its
// files under src/routes/ (file-based routes), src/resources/, and Refine
// providers (dataProvider / accessControlProvider) — NONE of which match admin/
// or src/app/. They must self-identify as `web` from the path alone, so a project
// whose default-domain is (mis)detected as `mobile` STILL gets web-security and
// never a mobile rubric. Guards scripts/tl-telar-reviewer-roster.js DOMAIN_RULES.
{
  const adminPaths = [
    'src/routes/candidates.tsx',
    'src/resources/candidates/list.tsx',
    'src/providers/dataProvider.ts',
    'src/providers/accessControlProvider.ts',
  ];
  // default-domain is deliberately 'mobile' here: the regex, not the default, must win.
  const k = keys(crit(adminPaths, 'mobile'));
  assert.ok(k.includes('web-security'), 'Refine/TanStack admin files must get web-security');
  assert.ok(
    !k.some((x) => x.startsWith('mobile')),
    'Refine/TanStack admin WU must never get a mobile reviewer, even when default-domain=mobile',
  );
}

// REGRESSION: the sensitive-path FLOOR fires on accessControlProvider (authz), and
// its forced Security reviewer must follow the WEB domain — not mobile — even at the
// light standard tier and even when default-domain=mobile.
{
  const k = keys(std(['src/providers/accessControlProvider.ts'], 'mobile'));
  assert.ok(k.includes('web-security'), 'floor Security reviewer must be web-security for a web provider path');
  assert.ok(!k.some((x) => x.startsWith('mobile')), 'floor Security must not resolve to mobile for a web path');
}

// Mobile screen WU (critical): mobile security + frontend-ux + mobile a11y; NEVER a web rubric.
{
  const k = keys(crit(['screens/Home.tsx'], 'mobile'));
  assert.ok(k.includes('mobile-security') && k.includes('mobile-a11y'));
  assert.ok(!k.some((x) => x.startsWith('web')), 'mobile WU must not get any web reviewer');
}

// Mixed backend + web WU (critical): both security lenses + backend correctness + frontend-ux.
{
  const k = keys(crit(['migrations/x.sql', 'admin/EmployerList.tsx'], 'web'));
  for (const need of ['backend-data-security', 'web-security', 'backend-correctness', 'frontend-ux', 'web-a11y']) {
    assert.ok(k.includes(need), `mixed critical WU should include ${need}`);
  }
}

// Perf-sensitive web path (critical) activates the web performance reviewer.
{
  assert.ok(keys(crit(['admin/UsersTable.tsx'], 'web')).includes('web-perf'), 'a *Table* path should trigger web-perf at critical');
}

// Backend/data (RPC / SQL / migrations) gets a dedicated Performance reviewer at
// CRITICAL — the query-perf dimension (N+1, indexes, unbounded scans, RLS cost) that
// the UI perf lenses never cover. It is NOT gated on a *Table*-style path marker, and
// like UI perf it stays OUT of the light standard tier.
{
  const migration = ['supabase/migrations/0007_candidate_search_rpc.sql'];
  const kc = keys(crit(migration, null));
  assert.ok(kc.includes('backend-data-security'), 'backend WU still gets backend-data-security');
  assert.ok(kc.includes('backend-correctness'), 'backend WU still gets backend-correctness');
  assert.ok(kc.includes('backend-data-perf'), 'critical backend-data WU must get the backend-data performance reviewer');
  assert.ok(!keys(std(migration, null)).includes('backend-data-perf'), 'standard backend-data WU must NOT spawn the perf reviewer');
}

// GUARD (no false positive from the web-stack markers): a mobile project's own context
// provider (src/providers/AuthProvider.tsx) must NOT be captured by the Refine provider
// markers (data/accessControl/routerProvider) — `authProvider` is deliberately excluded —
// so it still routes mobile under a mobile default-domain.
{
  const k = keys(crit(['src/providers/AuthProvider.tsx'], 'mobile'));
  assert.ok(!k.some((x) => x.startsWith('web')), 'mobile AuthProvider must not be misrouted to web');
  assert.ok(k.includes('mobile-security'), 'mobile AuthProvider (sensitive: auth) should get mobile-security');
}

// Desktop (Electron/Tauri) WU (critical): desktop-security lens.
{
  const k = keys(crit(['electron/main.ts', 'electron/preload.ts'], null));
  assert.ok(k.includes('code') && k.includes('desktop-security'));
}

// Tauri WU (critical): rust safety + backend correctness + desktop security.
{
  const k = keys(crit(['src-tauri/src/main.rs', 'src-tauri/tauri.conf.json'], null));
  assert.ok(k.includes('rust-safety') && k.includes('backend-correctness') && k.includes('desktop-security'));
}

// ============================================================================
// STANDARD tier (the default) is LIGHT: Code + Maintainability + (backend/sensitive)
// Security + BackendCorrectness. UI specialists (frontend-ux / a11y / perf) are NOT
// spawned — their mechanical criteria move to the Katman-1 CI lenses.
// ============================================================================

// Pure (non-sensitive) UI at standard: just code + maintainability. No UI specialists.
{
  const k = keys(std(['admin/features/dsar/Panel.tsx', 'admin/locales/tr.json'], 'web'));
  assert.deepEqual(k, ['code', 'maintainability']);
  assert.ok(!k.includes('web-security') && !k.includes('frontend-ux') && !k.includes('web-a11y'));
}

// Perf-sensitive UI at standard does NOT spawn the perf LLM reviewer (CI budget covers it).
{
  assert.ok(!keys(std(['admin/UsersTable.tsx'], 'web')).includes('web-perf'), 'standard must not spawn web-perf');
}

// Backend migration at standard is UNCHANGED from the historical roster (backend is
// high-stakes AND .sql trips the sensitive floor): security + backend correctness stay.
{
  assert.deepEqual(keys(std(['migrations/20260706.sql'], null)),
    ['code', 'maintainability', 'backend-data-security', 'backend-correctness']);
}

// Rust service at standard: rust safety + backend correctness (high-stakes domain).
{
  assert.deepEqual(keys(std(['crates/api/src/handler.rs'], null)),
    ['code', 'maintainability', 'rust-safety', 'backend-correctness']);
}

// Desktop at standard keeps its security lens (high-stakes domain).
{
  assert.ok(keys(std(['electron/main.ts'], null)).includes('desktop-security'));
}

// Default call (no riskTier) === standard.
{
  assert.deepEqual(keys(resolveRoster(['admin/features/dsar/Panel.tsx'], 'web')), ['code', 'maintainability']);
}

// ============================================================================
// TRIVIAL tier: Code only — plus the security floor when a sensitive path is present.
// ============================================================================

// Trivial non-sensitive UI: code only.
{
  assert.deepEqual(keys(triv(['admin/features/dsar/Panel.tsx'], 'web')), ['code']);
}

// Trivial doc/config: code only (no maintainability, it's below standard).
{
  assert.deepEqual(keys(triv(['README.md'], null)), ['code']);
}

// ============================================================================
// SENSITIVE-PATH FLOOR: a Security reviewer is FORCED on EVERY tier, never
// droppable — even trivial. This is the "small diff to critical code" guardrail.
// ============================================================================

// UI touching auth: web-security present at trivial AND standard (floor overrides tier).
{
  assert.ok(keys(triv(['admin/features/auth/Login.tsx'], 'web')).includes('web-security'),
    'trivial auth WU must still get security (floor)');
  assert.ok(keys(std(['admin/features/auth/Login.tsx'], 'web')).includes('web-security'),
    'standard auth WU must get security (floor)');
}

// A variety of sensitive tokens each trip the floor even on a trivial pure-UI WU.
for (const p of ['src/lib/token-store.ts', 'src/PaymentForm.tsx', 'src/hooks/useSession.ts', 'src/crypto/hash.ts']) {
  const k = keys(triv([p], 'web'));
  assert.ok(k.some((x) => x.endsWith('security')), `sensitive path ${p} must force a security reviewer at trivial`);
}

// A mobile login screen is inherently sensitive → security even at standard.
{
  assert.ok(keys(std(['screens/Login.tsx'], 'mobile')).includes('mobile-security'),
    'a login screen trips the sensitive floor');
}

// A plainly non-sensitive filename does NOT trip the floor at standard.
{
  assert.ok(!keys(std(['src/components/Button.tsx'], 'web')).includes('web-security'),
    'a plain Button component is not sensitive');
}

// REGRESSION: with NO default domain, a sensitive path that matches no domain rule
// (plain .ts under lib/auth/) used to yield no Security reviewer at all. The floor
// must fall back to the general (domain-agnostic) security rubric on every tier.
for (const tier of ['trivial', 'standard', 'critical']) {
  const r = resolveRoster(['lib/auth/session.ts'], null, { riskTier: tier });
  const sec = r.reviewers.filter((x) => x.role === 'Security');
  assert.equal(sec.length, 1, `${tier}: sensitive path without a domain must get exactly one Security reviewer`);
  assert.equal(sec[0].reviewer_key, 'general-security');
  assert.equal(sec[0].rubric, 'resources/rubrics/orchestration/general-security-adversarial-rubric.md');
  assert.equal(sec[0].model, 'opus');
}
{
  // Same through the CLI default (no --default-domain flag).
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const out = JSON.parse(execFileSync('node',
    [path.join(__dirname, '../../scripts/tl-telar-reviewer-roster.js'), '--risk-tier', 'trivial', 'lib/auth/session.ts'],
    { encoding: 'utf8' }));
  assert.ok(out.reviewers.some((x) => x.role === 'Security'), 'CLI: trivial sensitive path must get Security');
}
// The general rubric file the resolver points at must exist.
{
  const fs = require('node:fs');
  const path = require('node:path');
  assert.ok(fs.existsSync(path.join(__dirname, '../../resources/rubrics/orchestration/general-security-adversarial-rubric.md')));
}
// A domain-specific Security reviewer is NOT duplicated by the general fallback.
{
  const k = keys(std(['admin/features/auth/Login.tsx'], 'web'));
  assert.ok(!k.includes('general-security'), 'general fallback only when no domain security reviewer exists');
  const k2 = keys(triv(['src/lib/token-store.ts'], 'web'));
  assert.ok(!k2.includes('general-security'));
}
// Non-sensitive path with no domain: unchanged (Code only at trivial).
assert.deepEqual(keys(triv(['lib/util/format.ts'], null)), ['code']);

// SENSITIVE_RE coverage: underscore separators, plurals, long forms, acronym-led
// PascalCase. Each must trip the floor on every tier, with and without a default domain.
for (const p of [
  'lib/auth_service.dart', 'lib/auth_session.ts', 'lib/user_session.ts', 'lib/tokens.ts',
  'lib/sessions/index.ts', 'lib/payments/stripe.ts', 'src/authentication.ts',
  'src/authorization/policy.ts', 'src/secrets.ts', 'src/credentials.ts',
  'src/APIToken.ts', 'src/JWTVerifier.ts',
]) {
  for (const [tier, fn] of [['trivial', triv], ['standard', std], ['critical', crit]]) {
    for (const dd of [null, 'web']) {
      const r = fn([p], dd);
      assert.ok(r.reviewers.some((x) => x.role === 'Security'),
        `${p} (${tier}, default-domain=${dd}) must get a Security reviewer`);
    }
  }
}

// Negative: whole-word matching is kept. These must NOT trip the floor (trivial = Code only).
// `author`/`oracle` (substring of auth/acl) and `tokenizer`/`authority`/`secretary`
// are different words. `design`, `signature`, `signal`, `blog_index` contain sign/log/in
// only as substrings. Design tokens (visual design tokens, not auth tokens) are excluded:
// see the dedicated block below. Before the plural form `tokens` was added to the matcher,
// `design-tokens.ts` did NOT match (`\btoken\b` vs "tokens"), so excluding design tokens
// keeps that old behavior instead of regressing it.
for (const p of ['src/author.ts', 'src/oracle.ts', 'src/tokenizer.ts', 'src/authority.ts',
  'src/authors/list.ts', 'src/secretary.ts', 'src/discharge.ts', 'src/recharger.ts', 'src/Sessionless.ts',
  'src/design.ts', 'src/signature.ts', 'src/signal.ts', 'src/blog_index.ts', 'src/catalog_index.ts']) {
  assert.deepEqual(keys(triv([p], null)), ['code'], `${p} must not trip the sensitive floor`);
}

// B4: sign-in / sign-up / log-in / OAuth2 / Auth0 / JWTs spellings are sensitive.
for (const p of ['lib/screens/sign_in_screen.dart', 'src/SignInScreen.tsx', 'src/pages/SignUp.tsx',
  'app/sign-in/page.tsx', 'app/sign-up/page.tsx', 'src/LogInForm.tsx', 'src/oauth2.ts',
  'src/OAuth2Client.ts', 'src/auth0.ts', 'src/JWTs.ts']) {
  for (const dd of [null, 'web']) {
    assert.ok(keys(triv([p], dd)).some((x) => x.endsWith('security')), `${p} (dd=${dd}) must be sensitive`);
  }
}

// B3: a pathless route-layout segment like `_authenticated` is not sensitive on its own,
// but anything sensitive inside it still is; visual design tokens are excluded while real
// token modules stay sensitive.
// The layout exception covers DIRECTORIES only: `_authenticated.tsx` / `_auth.tsx` are the files
// where the session check is written, so they stay sensitive (see the positive list below).
for (const p of ['src/routes/_authenticated/dashboard.tsx',
  'src/routes/_authenticated/settings/index.tsx',
  'src/design_tokens.ts', 'src/design-tokens.ts', 'src/theme/tokens.ts', 'src/styles/color-tokens.json',
  'src/styles/tokens.css', 'src/tokens.scss', 'src/tokens/colors.scss', 'src/designTokens.ts',
  'src/routes/_unauthenticated/about.tsx', 'app/_authenticated/home.tsx',
  'src/theme/spacing-tokens.ts', 'src/design/typography_tokens.ts', 'src/design/tokens/index.ts']) {
  assert.deepEqual(keys(triv([p], null)), ['code'], `${p} must NOT trip the sensitive floor`);
}
for (const p of ['src/tokens.ts', 'lib/auth/tokens.ts', 'src/routes/_authenticated/payments.tsx',
  '_authenticated/payments.tsx', 'src/routes/_authenticated/auth/login.tsx', 'src/theme/auth-tokens.ts',
  'src/lib/token-store.ts',
  // the layout exception is ONLY `_authenticated` / `_unauthenticated` / `_auth` under routes|pages|app
  'lib/_session/x.ts', 'src/_payments/x.ts', 'src/routes/_session/x.ts', 'src/routes/_auth/login.tsx',
  'src/_auth/x.ts', 'src/_authenticated/x.ts', 'src/routes/_secrets/x.ts',
  // the design-token exception is ONLY tokens / design-tokens / color|theme|style|... -tokens in a design context
  'src/design/api-tokens.ts', 'src/theme/access_tokens.dart', 'src/design/refresh-tokens.ts',
  'src/theme/session-tokens.ts', 'src/tokens/index.ts',
  // layout FILES carry the session check
  'src/routes/_authenticated.tsx', 'src/pages/_auth.tsx',
  // the design-token exception is for the PLURAL `tokens` only; a singular `token` is a credential
  'themes/acme/src/api/token.ts', 'src/theme/api/token.ts', 'src/features/theme/token/refresh.ts',
  'lib/theme/token.dart', 'src/design-token.ts', 'src/theme/token.ts', 'src/design/color-token.ts',
  // `.sql` is checked on the raw path, before any exception
  'db/theme_tokens.sql', 'supabase/seed/design_tokens.sql', 'db/tokens.sql']) {
  assert.ok(keys(triv([p], null)).some((x) => x.endsWith('security')), `${p} must stay sensitive`);
}

// ============================================================================
// INVARIANTS (tier-independent).
// ============================================================================

// risk_tier is echoed back; unknown tiers normalize to standard.
{
  assert.equal(crit(['admin/Foo.tsx'], 'web').risk_tier, 'critical');
  assert.equal(std(['admin/Foo.tsx'], 'web').risk_tier, 'standard');
  assert.equal(resolveRoster(['admin/Foo.tsx'], 'web', { riskTier: 'bogus' }).risk_tier, 'standard');
  assert.equal(resolveRoster(['admin/Foo.tsx'], 'web').risk_tier, 'standard');
}

// Every reviewer runs on Opus (Phase 1 gate-quality pin) — across tiers.
{
  const r = crit(['migrations/x.sql', 'admin/UsersTable.tsx'], 'web');
  assert.ok(r.reviewers.every((x) => x.model === 'opus'), 'all reviewers must be opus');
}

// Every emitted reviewer points at a rubric under the orchestration rubric dir.
{
  const r = crit(['admin/Foo.tsx'], 'web');
  assert.ok(r.reviewers.every((x) => /^resources\/rubrics\/orchestration\/.+\.md$/.test(x.rubric)));
}

// Maintainability present iff code in scope (at standard/critical); the rubric is stable.
{
  const withCode = std(['src/components/Button.tsx'], 'web');
  assert.ok(keys(withCode).includes('maintainability'), 'code WU must include the maintainability reviewer');
  assert.ok(withCode.reviewers.find((x) => x.reviewer_key === 'maintainability').rubric
    === 'resources/rubrics/orchestration/maintainability-design-adversarial-rubric.md');
  assert.ok(!keys(std(['README.md', 'docs/logo.png'], null)).includes('maintainability'),
    'non-code WU must not include the maintainability reviewer');
}

console.log('reviewer-roster.test.js: all assertions passed');
