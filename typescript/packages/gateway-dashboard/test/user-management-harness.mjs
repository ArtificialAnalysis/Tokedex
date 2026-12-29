// The browser harness the user-management suites share: it opens pages that record CSP violations and
// uncaught errors, signs in with the master key through the sign-in card (or
// exchanges it for a session from the test, for a suite whose browser stays
// read-only), and scans every page a principal can reach for the words a solo
// install must never show.

import assert from 'node:assert/strict';
import { request } from '@playwright/test';
import { settled } from './settled.mjs';
import { SOLO_BANNED_WORDS, SOLO_VOCABULARY_PATTERN } from '../src/user-management/shared.ts';

export { SOLO_BANNED_WORDS };

export const USER_MANAGEMENT_OWNER = { name: 'Fatima Owner', email: 'fatima@example.test', password: 'saffron lantern harbour kettle' };

/** Text matched literally inside a regular expression. */
export const literally = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A page on its own browser context. Model calls (`/v1/*` writes) and any
 * other origin are refused, so no test can reach a provider; the control and
 * sign-in planes are real. Every CSP violation and uncaught error is kept,
 * and the test fails on any at its end.
 */
export async function openPage(t, browser, base, options = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 860 }, ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}) });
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

/**
 * Holds the read of `path` that follows a save there, or at `saves`, until
 * `land()`; `held` is when it was asked for. Given `changed`, the save is answered without being made and that
 * read answers with those fields; without it, the save is real.
 */
export async function holdRefresh(page, path, changed, saves = path) {
  let saved = false;
  let land;
  let asked;
  const landed = new Promise((resolve) => { land = resolve; });
  const held = new Promise((resolve) => { asked = resolve; });
  await page.route((url) => url.pathname === path || url.pathname === saves, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === saves && route.request().method() !== 'GET') {
      saved = true;
      return changed === undefined ? route.fallback() : route.fulfill({ json: {} });
    }
    if (!saved || pathname !== path) return route.fallback();
    asked();
    const response = await route.fetch();
    await landed;
    await route.fulfill({ json: { ...(await response.json()), ...changed } });
  });
  return { held, land };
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

/** Makes the first account, an Owner, through the control plane of a fresh gateway. */
export async function createFirstOwner(gateway, owner) {
  const context = await request.newContext();
  try {
    await masterKeySession({ request: context }, gateway.base, gateway.masterKey);
    const me = await context.get(new URL('/control/v1/me', gateway.base).href);
    assert.equal(me.status(), 200);
    const { csrfToken } = await me.json();
    const created = await context.post(new URL('/control/v1/profile', gateway.base).href, {
      data: { displayName: owner.name, email: owner.email, password: owner.password },
      headers: { Origin: new URL(gateway.base).origin, 'X-TOKEDEX-CSRF': csrfToken },
    });
    assert.equal(created.status(), 201, await created.text());
  } finally {
    await context.dispose();
  }
}

/**
 * The gateway's API as the master key's own session, which some routes
 * (invites) need instead of a bearer: `control(method, path, body)` answers
 * with the reply's JSON and fails on a refusal, and `invited(person, target)`
 * accepts an invite to `target` with a password and answers with the person's id.
 */
export async function masterKeyApi({ base, masterKey }) {
  const origin = new URL(base).origin;
  const send = async (method, path, body, headers = {}) => {
    const response = await fetch(new URL(path, base), {
      method,
      headers: { origin, ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text}`);
    return { headers: response.headers, json: text === '' ? {} : JSON.parse(text) };
  };
  const exchanged = await send('POST', '/auth/v1/session', { credential: masterKey });
  const cookie = exchanged.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const me = await send('GET', '/control/v1/me', undefined, { cookie });
  const control = async (method, path, body) => (await send(method, path, body, { cookie, 'X-TOKEDEX-CSRF': me.json.csrfToken })).json;
  const invited = async (person, target) => {
    const invite = await control('POST', '/control/v1/invites', { email: person.email, target });
    const token = String(invite.url).slice(String(invite.url).indexOf('#invite=') + '#invite='.length);
    await send('POST', '/auth/v1/invites/accept', { token, displayName: person.name, password: person.password });
    // The person an invite makes takes its id.
    return `usr_${String(invite.id).slice('inv_'.length)}`;
  };
  return { control, invited };
}

/** A control call from the signed-in page, as the dashboard makes it: its session and CSRF token. */
export async function asPage(page, method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const me = await (await fetch('/control/v1/me', { credentials: 'same-origin' })).json();
      const response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'X-TOKEDEX-CSRF': me.csrfToken },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text === '' ? {} : JSON.parse(text) };
    },
    { method, path, body },
  );
}

/** Sign in from the card's Master key field (an admin key works there too): in the open on a first run, under its disclosure after. */
export async function signInWithKey(page, base, key) {
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to Tokedex' }).waitFor();
  const field = page.getByLabel('Master key', { exact: true });
  const disclosure = page.getByText('Use the master key', { exact: true });
  await field.or(disclosure).filter({ visible: true }).waitFor();
  if (await disclosure.isVisible()) await disclosure.click();
  await field.fill(key);
  await page.getByRole('button', { name: /^(Continue with|Sign in with) master key$/ }).click();
  // Opening another page before the session is made would cancel the sign-in.
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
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
 * The solo-vocabulary check: visit pages and list each banned word they read.
 * A solo install must read none. It visits every operational page the sidebar
 * offers (the manual explains every install tier), or the `workspacePaths`
 * given instead, which each open on the workspace they name.
 */
export async function soloVocabularyViolations(page, base, workspacePaths) {
  const paths = workspacePaths ?? (await reachablePaths(page)).filter((path) => !/^\/docs(?:\/|$)/.test(new URL(path, base).pathname));
  const found = [];
  for (const path of paths) found.push(...await scanVocabulary(page, base, path, workspacePaths !== undefined));
  return found;
}

async function scanVocabulary(tab, base, path, requireWorkspace) {
  const errors = [];
  const caught = (error) => errors.push(error.message);
  tab.on('pageerror', caught);
  const url = new URL(path, base);
  await tab.goto(url.href);
  const root = requireWorkspace ? tab.locator(`#page-${url.pathname.split('/').filter(Boolean)[0]}`) : tab.locator('.page').first();
  await root.waitFor();
  if (requireWorkspace) await tab.waitForURL((location) => location.searchParams.has('ws'));
  await settled(tab);
  const text = await readableText(tab);
  assert.deepEqual(await cspViolations(tab), [], `${path} has no Content-Security-Policy violations`);
  assert.deepEqual(errors, [], `${path} has no uncaught render or runtime errors`);
  tab.off('pageerror', caught);
  return [...text.matchAll(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi'))].map((match) => {
    const at = Math.max(0, match.index - 40);
    return `${path}: "${match[0]}" in …${text.slice(at, match.index + match[0].length + 40).replace(/\s+/g, ' ')}…`;
  });
}
