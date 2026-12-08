// The browser harness the user-management suites share: it detects a
// gateway with user management, opens pages that record CSP violations and
// uncaught errors, signs in with the master key through the sign-in card (or
// exchanges it for a session from the test, for a suite whose browser stays
// read-only), and scans every page a principal can reach for the words a solo
// install must never show.

import assert from 'node:assert/strict';
import { readAuthConfigProbe, SOLO_BANNED_WORDS, SOLO_VOCABULARY_PATTERN } from '../dist/user-management/shared.js';

export { SOLO_BANNED_WORDS };

// The full local browser run reuses this account for the Alerts cases.
export const USER_MANAGEMENT_OWNER = { name: 'Fatima Owner', email: 'fatima@example.test', password: 'saffron lantern harbour kettle' };

/**
 * The sign-in discovery document, or null for a gateway without user
 * management, which answers 404. A gateway that answers neither is not one
 * the suites can choose for, so it fails them rather than skipping one.
 */
export async function detectUserManagement(base) {
  const response = await fetch(new URL('/auth/v1/config', base));
  const body = await response.json().catch(() => undefined);
  const probe = readAuthConfigProbe(response.status, body);
  if (probe.state === 'unreachable') throw new Error(`${base} answered /auth/v1/config with HTTP ${response.status}, neither the discovery document nor a 404`);
  return probe.state === 'user-management' ? body : null;
}

/**
 * A page on its own browser context. Model calls (`/v1/*` writes) and any
 * other origin are refused, so no test can reach a provider; the control and
 * sign-in planes are real. Every CSP violation and uncaught error is kept,
 * and the test fails on any at its end.
 */
export async function openPage(t, browser, base, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}) });
  const pending = new Map();
  context.on('request', (request) => {
    try {
      pending.set(request, { method: request.method(), pathname: new URL(request.url()).pathname, started: performance.now() });
    } catch { /* Diagnostics must not change the test's result. */ }
  });
  context.on('requestfinished', (request) => pending.delete(request));
  context.on('requestfailed', (request) => pending.delete(request));
  const errors = [];
  let page;
  t.after(async () => {
    // Freeze before assertions or teardown can finish, abort or create requests.
    const now = performance.now();
    const requests = [...pending.values()].map(({ method, pathname, started }) => ({ method, pathname, ageMs: Math.round(now - started) }));
    let harnessFailed = false;
    try {
      assert.deepEqual(errors, [], 'no uncaught render or runtime errors');
      assert.deepEqual(page ? await cspViolations(page) : [], [], 'no Content-Security-Policy violations');
    } catch (error) {
      harnessFailed = true;
      throw error;
    } finally {
      if ((!t.passed || harnessFailed) && requests.length > 0) {
        try {
          t.diagnostic(`pending browser requests: ${JSON.stringify(requests)}`);
          // The same reads sent from outside the browser, with this page's cookies: answered at
          // once, the gateway was free and the browser held its requests back; held too, the
          // gateway was the one waiting.
          t.diagnostic(`direct requests: ${JSON.stringify(await directProbes(context, base))}`);
        } catch { /* Diagnostics must not change the test's result. */ }
      }
      // A route handler still reading a reply when the test ends (a poll the
      // page sent as it closed) is let go: its reply is disposed with the
      // context, and the read would otherwise reject after the test.
      for (const page of context.pages()) await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }
  });
  await context.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__cspViolations.push(`${event.violatedDirective}: ${event.blockedURI || event.sample || 'inline'}`);
    });
  });
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(base).origin) return route.abort('blockedbyclient');
    // Model calls stay off unless a suite whose upstream is fake asks for them.
    if (url.pathname.startsWith('/v1/') && request.method() !== 'GET' && options.modelCalls !== true) return route.abort('blockedbyclient');
    // Handed back, not continued: when a test removes a page route, Playwright
    // sends a request already on its way to that route's handler to the
    // network itself and still offers it to this handler, whose `continue()`
    // would then reject with "Route is already handled!". After `fallback()`
    // Playwright sends the request on, and allows for one it has already sent.
    return route.fallback();
  });
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  return page;
}

/** How long the gateway takes to answer a readiness check and this context's `/me`, sent by Playwright rather than the page. */
async function directProbes(context, base) {
  return Promise.all(['/readyz', '/control/v1/me'].map(async (pathname) => {
    const started = performance.now();
    const ms = () => Math.round(performance.now() - started);
    try {
      const response = await context.request.get(new URL(pathname, base).href, { timeout: 5_000 });
      return { pathname, status: response.status(), ms: ms() };
    } catch (error) {
      return { pathname, error: String(error?.message ?? error).split('\n')[0], ms: ms() };
    }
  }));
}

export async function cspViolations(page) {
  try {
    return await page.evaluate(() => window.__cspViolations ?? []);
  } catch {
    return [];
  }
}

export function themeControl(page) {
  return page.getByRole('button', { name: /^Theme:/ });
}

export async function chooseTheme(page, label) {
  const control = themeControl(page);
  for (let clicks = 0; clicks < 3; clicks += 1) {
    if ((await control.getAttribute('title'))?.startsWith(`Theme: ${label}.`)) return;
    await control.click();
  }
  assert.fail(`The theme button did not cycle to ${label}`);
}

/**
 * A master-key session on `context`, exchanged as the sign-in card does
 * (`POST /auth/v1/session`) but from the test, so the browser's own requests
 * stay read-only. `context.request` shares the context's cookie jar and is
 * never routed.
 */
export async function masterKeySession(context, base, key) {
  const response = await context.request.post(new URL('/auth/v1/session', base).href, { data: { credential: key }, headers: { Origin: new URL(base).origin } });
  if (!response.ok()) throw new Error(`the master key was not exchanged for a session: HTTP ${response.status()} ${await response.text()}`);
}

/** Create the first Owner through the control plane on a fresh test gateway. */
export async function createFirstOwner(browser, base, key, owner) {
  const context = await browser.newContext();
  try {
    await masterKeySession(context, base, key);
    const me = await context.request.get(new URL('/control/v1/me', base).href);
    assert.equal(me.status(), 200);
    const { csrfToken } = await me.json();
    const created = await context.request.post(new URL('/control/v1/profile', base).href, {
      data: { displayName: owner.name, email: owner.email, password: owner.password },
      headers: { Origin: new URL(base).origin, 'X-TOKEDEX-CSRF': csrfToken },
    });
    assert.equal(created.status(), 201, await created.text());
  } finally {
    await context.close();
  }
}

/** Sign in from the card's Master key field (an admin key works there too): in the open on a first run, under its disclosure after. */
export async function signInWithKey(page, base, key) {
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to Tokedex' }).waitFor();
  const disclosure = page.getByText('Use the master key', { exact: true });
  if ((await disclosure.count()) > 0) await disclosure.click();
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.getByRole('button', { name: /^(Continue with|Sign in with) master key$/ }).click();
}

/** A solo master-key session's way to the first account: the dashboard banner's Create account. */
export async function openCreateAccount(page) {
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await page.locator('.um-banner').getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('heading', { name: 'Create your account' }).waitFor();
}

export async function signInWithPassword(page, base, email, password) {
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to Tokedex' }).waitFor();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
}

/** Open the account disclosure shared by the session and master-key shells. */
export async function openAccount(page) {
  const account = page.getByRole('button', { name: /^Account:/ });
  if (await account.getAttribute('aria-expanded') !== 'true') await account.click();
  const panel = page.locator('.sb-account-menu');
  await panel.waitFor();
  return panel;
}

export async function signOut(page) {
  const panel = await openAccount(page);
  await panel.getByRole('button', { name: 'Sign out', exact: true }).click();
}

/** Every page the sidebar offers this principal, its account included. */
export async function reachablePaths(page) {
  await openAccount(page);
  const hrefs = await page.locator('.sb-nav a.sb-link, .sb-account-menu a').evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  await page.keyboard.press('Escape');
  return [...new Set(hrefs.filter((href) => typeof href === 'string' && href.startsWith('/')))];
}

/**
 * Everything a person reads on the page as its words: visible text, the
 * choices of visible lists, and labels, titles and placeholders. Code, request
 * bodies and typed text (`pre`, `code`, `textarea`) are data, not vocabulary:
 * a chat request names a message's `"role"` whoever reads it.
 */
export async function readableText(page) {
  return page.evaluate(() => {
    const parts = [];
    const data = 'pre, code, textarea, script, style';
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const element = node.parentElement;
        if (element === null || element.closest(data) !== null) return NodeFilter.FILTER_REJECT;
        return element.checkVisibility() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) parts.push(node.textContent ?? '');
    for (const select of document.querySelectorAll('select')) {
      if (select.checkVisibility()) for (const option of select.options) parts.push(option.textContent ?? '');
    }
    for (const element of document.querySelectorAll('[aria-label], [title], [placeholder]')) {
      if (element.closest(data) !== null || !element.checkVisibility()) continue;
      parts.push(element.getAttribute('aria-label') ?? '', element.getAttribute('title') ?? '', element.getAttribute('placeholder') ?? '');
    }
    return parts.join('\n');
  });
}

/**
 * The solo-vocabulary check: visit every operational page the principal can
 * reach and list each banned word it reads there. A solo install must read none.
 */
export async function soloVocabularyViolations(page, base, workspacePaths = []) {
  // The manual explains every install tier. Scan the operational pages linked
  // from the current workspace before opening any explicitly scoped variants.
  const paths = (await reachablePaths(page)).filter((path) => !/^\/docs(?:\/|$)/.test(new URL(path, base).pathname));
  const context = page.context();
  const found = [];
  const batchSize = 3;
  for (const { urls, requireWorkspace } of [{ urls: paths, requireWorkspace: false }, { urls: workspacePaths, requireWorkspace: true }]) {
    for (let offset = 0; offset < urls.length; offset += batchSize) {
      const batch = urls.slice(offset, offset + batchSize);
      const scans = await Promise.allSettled(batch.map((path) => scanVocabulary(context, base, path, requireWorkspace)));
      for (const scan of scans) {
        if (scan.status === 'rejected') throw scan.reason;
        found.push(...scan.value);
      }
    }
  }
  return found;
}

async function scanVocabulary(context, base, path, requireWorkspace) {
  const tab = await context.newPage();
  const errors = [];
  tab.on('pageerror', (error) => errors.push(error.message));
  const url = new URL(path, base);
  await tab.goto(url.href);
  const root = requireWorkspace ? tab.locator(`#page-${url.pathname.split('/').filter(Boolean)[0]}`) : tab.locator('.page').first();
  await root.waitFor();
  if (requireWorkspace) await tab.waitForURL((location) => location.searchParams.has('ws'));
  await tab.waitForLoadState('networkidle');
  const text = await readableText(tab);
  assert.deepEqual(await cspViolations(tab), [], `${path} has no Content-Security-Policy violations`);
  assert.deepEqual(errors, [], `${path} has no uncaught render or runtime errors`);
  // Keep a failed tab open for the context's pending-request diagnostics.
  await tab.close();
  return [...text.matchAll(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi'))].map((match) => {
    const at = Math.max(0, match.index - 40);
    return `${path}: "${match[0]}" in …${text.slice(at, match.index + match[0].length + 40).replace(/\s+/g, ' ')}…`;
  });
}
