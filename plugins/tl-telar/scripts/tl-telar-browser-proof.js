'use strict';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'option', 'menuitem']);
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value);

function validateBrowserProof(config) {
  const { url, candidate, steps } = config ?? {};
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || !['127.0.0.1', '[::1]'].includes(target.hostname) ||
    target.username || target.password || !target.port || target.search || target.hash) {
    throw new Error('Interactive verification currently requires an approved loopback fixture URL with an explicit port.');
  }
  if (typeof candidate !== 'string' || !DIGEST.test(candidate) || !Array.isArray(steps) || steps.length < 2 || steps.length > 16) {
    throw new Error('Invalid browser proof contract.');
  }
  for (const step of steps) {
    const valid = step && (step.action === 'click' && ROLES.has(step.role) && text(step.name)
      || step.action === 'fill' && text(step.label) && typeof step.value === 'string' && step.value.length <= 256 && !/[\x00-\x1f]/.test(step.value)
      || step.action === 'reload' || step.action === 'expectText' && text(step.text));
    if (!valid) throw new Error('Invalid or unsupported browser action.');
  }
  if (!steps.some(s => s.action === 'click' || s.action === 'fill') || steps.at(-1).action !== 'expectText') {
    throw new Error('Browser proof requires a user interaction and a final visible assertion.');
  }
  return target;
}

/** Execute a pre-approved scenario on an isolated browser context. This is a
 * loopback test runner, not a browser sandbox for untrusted websites or code. */
async function runBrowserProof(config, playwright, { choose, signal } = {}) {
  const target = validateBrowserProof(config);
  if (!playwright?.chromium) throw new Error('Playwright Chromium is unavailable.');
  signal?.throwIfAborted();
  const browser = await playwright.chromium.launch({ timeout: 10000 });
  const abort = () => { void browser.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  let denied = false;
  try {
    signal?.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    context.setDefaultTimeout(1800);
    context.setDefaultNavigationTimeout(4000);
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) { denied = true; void popup.close().catch(() => {}); } });
    await context.route('**/*', async route => {
      // Playwright route handlers are not invoked again for every redirect.
      // Fetch with redirects disabled and fail closed instead of following one.
      if (denied || new URL(route.request().url()).origin !== target.origin) {
        denied = true;
        return route.abort();
      }
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 3500 });
        if (response.status() >= 300 && response.status() < 400) { denied = true; return route.abort(); }
        await route.fulfill({ response });
      } catch { await route.abort().catch(() => {}); }
    });
    if (typeof context.routeWebSocket !== 'function') throw new Error('Playwright version does not support disabling WebSockets.');
    await context.routeWebSocket(/.*/, socket => { denied = true; void socket.close(); });
    const checkedPage = async response => {
      if (!response?.ok() || response.headers()['x-telar-candidate'] !== config.candidate || new URL(page.url()).origin !== target.origin) {
        throw new Error('Browser response does not match the approved candidate build.');
      }
    };
    await checkedPage(await page.goto(target.href));
    let interactions = 0, passedAssertions = 0;
    let unexpectedNavigation = false, approvedReload = false;
    page.on('framenavigated', frame => { if (frame === page.mainFrame() && !approvedReload) unexpectedNavigation = true; });
    const remaining = new Set(config.steps.keys());
    while (remaining.size) {
      signal?.throwIfAborted();
      if (denied || unexpectedNavigation) throw new Error('Browser attempted an unapproved request or navigation.');
      let index = remaining.values().next().value;
      if (choose) {
        const visibleText = await page.locator('body').innerText({ timeout: 1800 });
        index = await choose({ remaining: [...remaining].map(i => ({ index: i, action: config.steps[i].action,
          // Fill values stay inside the already-approved runner configuration.
          target: config.steps[i].label ?? config.steps[i].name ?? config.steps[i].text })), visibleText: visibleText.slice(0, 2000) });
      }
      if (!Number.isInteger(index) || !remaining.has(index) || (index === config.steps.length - 1 && remaining.size > 1)) {
        throw new Error('Verifier requested an unapproved browser action or skipped required steps.');
      }
      signal?.throwIfAborted();
      if (denied || unexpectedNavigation) throw new Error('Browser attempted an unapproved request or navigation.');
      remaining.delete(index);
      const step = config.steps[index];
      if (step.action === 'click') { await page.getByRole(step.role, { name: step.name, exact: true }).click(); interactions++; }
      else if (step.action === 'fill') { await page.getByLabel(step.label, { exact: true }).fill(step.value); interactions++; }
      else if (step.action === 'reload') {
        approvedReload = true;
        try { await checkedPage(await page.reload()); } finally { approvedReload = false; }
        interactions++;
      } else {
        await page.getByText(step.text, { exact: true }).waitFor({ state: 'visible' });
        passedAssertions++;
      }
    }
    if (denied || unexpectedNavigation) throw new Error('Browser attempted an unapproved request or navigation.');
    return { observed: { origin: target.origin, build: config.candidate, interactions, passedAssertions },
      observation: `Observed ${interactions} interaction(s) and ${passedAssertions} visible assertion(s) in Chromium.` };
  } finally {
    signal?.removeEventListener('abort', abort);
    await browser.close();
  }
}

module.exports = { runBrowserProof, validateBrowserProof };
