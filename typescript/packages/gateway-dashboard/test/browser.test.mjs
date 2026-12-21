// The dashboard's pages in a real browser, opt-in against a built gateway
// (never next dev or a mock gateway). The browser's own writes are refused or
// answered by the test, so no test reaches a provider, and all a test writes
// is the master-key session it starts in the session shell, and that sign-in's
// audit event.
//
// Each test runs in one of two shells:
//   - The pages both shells share (Models, compiled editing, keys,
//     observability, events, usage, the Playground) run in the shell the
//     gateway serves. On the TypeScript gateway that is the session shell: a
//     master-key session, exchanged from the test, that continues without an
//     account, and a Playground that calls models with a pasted key it holds.
//     The Python and Rust gateways serve the master-key shell.
//   - The tests of the master-key shell itself (sign-in, re-entry, the key
//     banner, sign-out, virtual keys) always run in it. On the TypeScript
//     gateway it is forced by answering the sign-in discovery with the 404 the
//     Python and Rust gateways give, and the TypeScript gateway stands in for
//     them: it accepts the master key on /control and /observability but
//     refuses it on /v1, so those tests answer every /v1 call the page makes.
// On the TypeScript gateway a /v1 call a test leaves unanswered fails it,
// naming the call, in either shell: no key either shell holds works there.
//
// To run it, build (`pnpm build:gateway-dashboard && pnpm build:refs` from
// typescript/), then `pnpm exec playwright test --project dashboard` here.
// This file creates no account, so its cases run in parallel on several
// workers, each against a fresh built gateway of its own (the `gateway`
// fixture).
// TOKEDEX_TEST_CHROMIUM names a Chromium or Chrome binary, optionally, and
// TOKEDEX_TEST_SCREENSHOTS a directory for screenshots.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from './node-test-context.mjs';
import { chromium } from 'playwright';
import { formatAccessToken } from '../dist/access-token-grammar.js';
import { chooseTheme, detectUserManagement, masterKeySession, openAccount, signOut } from './user-management-harness.mjs';

// This worker's gateway (the `gateway` fixture), set as the worker starts.
let base;
const key = process.env.TOKEDEX_TEST_MASTER_KEY;
if (!key)
  throw new Error('Set TOKEDEX_TEST_MASTER_KEY to its disposable master key');
let userManagement;
// With user management on Observability opens on requests: the trace list is
// its Sessions view, a trace's calls are its requests, and the drawer says so.
let TRACE_LIST;
let CALLS_WORD;
let CALLS_TAB;
const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
/** A test of the session shell, skipped on a gateway that serves the master-key shell. */
const sessionShellTest = test.extend({
  sessionShell: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take their dependencies destructured.
    async ({}, use) => {
      test.skip(!userManagement, 'the gateway serves the master-key shell');
      await use();
    },
    { auto: true },
  ],
});
let browser;
test.beforeAll(async ({ gateway }) => {
  base = gateway.base;
  userManagement = (await detectUserManagement(base)) !== null;
  TRACE_LIST = userManagement ? '/observability/?view=sessions' : '/observability/';
  CALLS_WORD = userManagement ? 'Requests' : 'LLM calls';
  CALLS_TAB = userManagement ? 'Requests' : 'Spans';
  browser = await chromium.launch({
    executablePath: process.env.TOKEDEX_TEST_CHROMIUM,
  });
});
test.afterAll(async () => {
  await browser?.close();
});

/** Pages in the session shell; every other page is in the master-key shell. */
const sessionShellPages = new WeakSet();

/**
 * A browser context whose writes, and any other origin, are refused. With
 * `masterKeyShell` on a gateway with user management, the sign-in discovery
 * answers 404, as a gateway without it does. On such a gateway a /v1 call the
 * test leaves unanswered fails the test: the gateway refuses the forced
 * shell's master key there, and never issued the session shell's held key.
 */
async function newContext(t, { masterKeyShell = false, deviceScaleFactor = 1, hasTouch = false } = {}) {
  const context = await browser.newContext({ deviceScaleFactor, hasTouch });
  t.after(() => context.close());
  const unanswered = [];
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== new URL(base).origin ||
      !['GET', 'HEAD'].includes(request.method())
    ) {
      return route.abort('blockedbyclient');
    }
    if (masterKeyShell && userManagement && url.pathname === '/auth/v1/config')
      return route.fulfill({ status: 404, json: { error: { message: 'not found' } } });
    // The Playground reads the held key's budget; these keys disclose none.
    if (userManagement && url.pathname === '/v1/limits') return route.fulfill({ json: { budgets: [] } });
    if (userManagement && url.pathname.startsWith('/v1/')) unanswered.push(url.pathname);
    // Handed back, not continued, so a request Playwright already sent on when
    // its page route was removed is not handled twice (see `openPage` in
    // user-management-harness.mjs).
    return route.fallback();
  });
  t.after(() =>
    assert.deepEqual(unanswered, [], 'every /v1 call the page makes is answered by the test'),
  );
  return context;
}

async function session(t, fields = {}, { masterKeyShell = false, deviceScaleFactor = 1, hasTouch = false } = {}) {
  const sessionShell = userManagement && !masterKeyShell;
  const context = await newContext(t, { masterKeyShell, deviceScaleFactor, hasTouch });
  // The session shell signs in through its cookie; the master-key shell keeps the key in the tab.
  if (sessionShell) await masterKeySession(context, base, key);
  await context.addInitScript(
    ({ masterKey, fields }) => {
      if (masterKey !== null) sessionStorage.setItem('tokedex-master-key', masterKey);
      if (!localStorage.getItem('tokedex-playground')) {
        localStorage.setItem('tokedex-playground', JSON.stringify(fields));
      }
    },
    { masterKey: sessionShell ? null : key, fields },
  );
  const page = await context.newPage();
  if (sessionShell) {
    sessionShellPages.add(page);
    // The session shell's Playground mints its own key when it opens; the
    // gateway's reply is the test's, holding PLAYGROUND_KEY for an hour.
    playgroundMints.set(page, []);
    await page.route('**/control/v1/playground-keys', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      playgroundMints.get(page).push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: mintedPlaygroundKey(PLAYGROUND_KEY) });
    });
  }
  await page.route('**/v1/models', (route) =>
    route.fulfill({
      json: { object: 'list', data: [{ id: 'fixture-model' }] },
    }),
  );
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() =>
    assert.deepEqual(errors, [], 'no uncaught render/runtime errors'),
  );
  return page;
}

async function loginPage(t, storedKey = '', storageUnavailable = false) {
  const context = await newContext(t, { masterKeyShell: true });
  if (storageUnavailable)
    await context.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        value: {
          getItem() {
            throw new Error('storage disabled for test');
          },
          setItem() {
            throw new Error('storage disabled for test');
          },
          removeItem() {
            throw new Error('storage disabled for test');
          },
        },
      });
    });
  if (storedKey)
    await context.addInitScript((value) => {
      sessionStorage.setItem('tokedex-master-key', value);
    }, storedKey);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught render/runtime errors'));
  return page;
}

/**
 * The compiled inventory, answered for either shell: the master-key shell
 * reads it from /v1, the session shell from the control plane, in one shape.
 */
async function routeInventory(page, handler) {
  for (const path of ['**/v1/compiled/groups', '**/control/v1/catalogue/groups'])
    await page.route(path, handler);
}

/** Custom models' serving status, answered for either shell, as above. */
async function routeCustomModelStatus(page, handler) {
  for (const path of ['**/v1/compiled/custom-models', '**/control/v1/catalogue/custom-models'])
    await page.route(path, handler);
}

/** No compiled Groups and no custom-model status, for a forced-shell test that only passes through Models. */
async function routeEmptyInventory(page) {
  await routeInventory(page, (route) => route.fulfill({ json: { data: [] } }));
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: { customModels: [] } }));
}

/** The banner a refused control-plane request shows, in this page's shell. */
function refusedBanner(page) {
  return page.getByRole('alert').filter({
    hasText: sessionShellPages.has(page)
      ? 'Your session expired.'
      : 'Master key rejected. Re-enter it.',
  });
}

/** The dashboard is still mounted, and the master-key shell still holds its key. */
async function assertSessionKept(page) {
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  if (!sessionShellPages.has(page))
    assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
}

// A well-formed inference key the gateway never issued: the session shell's
// Playground calls models only with a key it holds, and every model call here
// is answered in the page.
const PLAYGROUND_KEY = formatAccessToken('ik', '0'.repeat(26), 'a'.repeat(43));

/** What each session-shell page asked `/control/v1/playground-keys` for, in order. */
const playgroundMints = new WeakMap();

/** The mint reply for a playground key holding `token`, ending `lifetimeMs` from now. */
function mintedPlaygroundKey(token, lifetimeMs = 3_600_000) {
  return { object: 'inference_key', id: token.slice(11, 37), preview: `${token.slice(0, 17)}…`, token, expiresAt: new Date(Date.now() + lifetimeMs).toISOString() };
}

/** The Playground, holding the session's own key (PLAYGROUND_KEY) in the session shell, which forgets held keys on reload. */
async function openPlayground(page, { reload = false } = {}) {
  if (reload) await page.reload();
  else await page.goto(new URL('/playground/', base).href);
  if (!sessionShellPages.has(page)) return;
  await page.locator('.key-picker-summary').filter({ hasText: "This session's playground key" }).waitFor();
}

async function managePlaygroundKeys(page) {
  const manage = page.getByRole('button', { name: 'Use a different key', exact: true });
  if (await manage.isVisible()) await manage.click();
}

async function addPlaygroundKey(page, token) {
  await managePlaygroundKeys(page);
  await page.getByLabel('Paste an API key').fill(token);
  await page.getByRole('button', { name: 'Use key', exact: true }).click();
}

async function settlePlaygroundLayout(page) {
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations()
      .filter((animation) => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map((animation) => animation.finished.catch(() => {})));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function assertDropdownAligned(control, description) {
  await control.waitFor();
  const layout = await control.evaluate(async (element) => {
    const style = getComputedStyle(element);
    const combo = element.parentElement.classList.contains('pg-combo');
    const arrow = combo ? getComputedStyle(element.parentElement, '::after') : style;
    const image = new Image();
    image.src = arrow.backgroundImage.replace(/^url\("(.*)"\)$/, '$1');
    const imageLoaded = await image.decode().then(() => true, () => false);
    const size = combo ? parseFloat(arrow.width) : parseFloat(arrow.backgroundSize);
    const right = combo ? parseFloat(arrow.right) : Number(/(?:right |100% - )(\d+)px/.exec(arrow.backgroundPositionX)?.[1]);
    const centerOffset = combo
      ? parseFloat(arrow.top) + new DOMMatrix(arrow.transform).m42 + parseFloat(arrow.height) / 2 - element.getBoundingClientRect().height / 2
      : arrow.backgroundPositionY === '50%' ? 0 : Infinity;
    return {
      imageLoaded, size, right, centerOffset,
      padding: parseFloat(style.paddingRight),
      appearance: style.appearance,
      duplicate: !combo && element.parentElement.classList.contains('select') && !['none', 'normal'].includes(getComputedStyle(element.parentElement, '::after').content),
      combo,
    };
  });
  assert.equal(layout.imageLoaded, true, `${description}: the indicator loads under the gateway CSP`);
  assert.ok(layout.size >= 10 && layout.size <= 16, `${description}: the indicator has a readable size`);
  assert.ok(layout.right >= 8 && layout.right <= 14, `${description}: the indicator is inset from the right edge`);
  assert.ok(Math.abs(layout.centerOffset) <= 1, `${description}: the indicator is vertically centered`);
  assert.ok(layout.padding >= layout.right + layout.size + 6, `${description}: text has clearance before the indicator`);
  assert.equal(layout.duplicate, false, `${description}: the wrapper does not add a second indicator`);
  if (!layout.combo) assert.equal(layout.appearance, 'none', `${description}: no native arrow competes with the indicator`);
}

test('Playground highlights cURL while preserving copied bytes in both themes and on a phone', async ({ t }) => {
  const prompt = 'Keep <script>literal</script>, a quoted "value", and an apostrophe: it\'s text.\nNext line.';
  const page = await session(t, { 'test-prompt': prompt });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => window.__cspViolations.push(event.violatedDirective));
    window.__copiedCommand = null;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.__copiedCommand = text; } } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  const command = page.locator('#test-output');
  const original = await command.textContent();
  assert.equal(curlBody(original).messages.at(-1).content, prompt);
  assert.equal(await command.locator('script').count(), 0, 'request text never becomes executable markup');
  for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await chooseTheme(page, theme === 'dark' ? 'Dark' : 'Light');
      const colors = await command.locator('.syntax-code .token').evaluateAll((tokens) => [...new Set(tokens.map((token) => getComputedStyle(token).color))]);
      assert.ok(colors.length > 1, `cURL has distinct syntax colors in ${theme}`);
      assert.equal(await command.textContent(), original);
      await page.getByRole('tabpanel', { name: 'cURL', exact: true }).getByRole('button', { name: 'Copy', exact: true }).click();
      assert.equal(await page.evaluate(() => window.__copiedCommand), original, 'copying includes original quoting and whitespace');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `highlighting fits ${viewport.width}px`);
      if (shots) await page.screenshot({ path: `${shots}/playground-highlight-${viewport.width}-${theme}.png`, animations: 'disabled' });
    }
  }
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'highlighting requires no CSP exceptions');
});

test('dropdown indicators align in the Playground across screen sizes and themes', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  const controls = ['#test-endpoint', '#example-select', '#test-model', '#pg-reasoning-effort'];
  for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await chooseTheme(page, theme === 'dark' ? 'Dark' : 'Light');
      await settlePlaygroundLayout(page);
      for (const selector of controls) await assertDropdownAligned(page.locator(selector), `${selector}, ${viewport.width}px, ${theme}`);
    }
  }
  const reasoning = page.getByLabel('Reasoning', { exact: true });
  await reasoning.focus();
  assert.equal(await reasoning.evaluate((element) => element === document.activeElement), true);
  // Native popup key sequences differ across macOS and Linux. Select through
  // the browser's native control API, and verify its change reaches the draft.
  await reasoning.selectOption('low');
  assert.equal(await reasoning.inputValue(), 'low');
  assert.equal((await playgroundPreview(page)).reasoning_effort, 'low');
  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  await model.focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('listbox', { name: 'Configured models' }).waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await model.inputValue(), 'fixture-model', 'the combobox still picks a model with the keyboard');
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
});

test('Playground model picker keeps keyboard options visible and Enter never submits the form', async ({ t }) => {
  const models = Array.from({ length: 24 }, (_, i) => `fixture-choice-${String(i).padStart(2, '0')}`);
  const page = await session(t, { 'test-model': models[0] });
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: models.map((id) => ({ id })) } }));
  let sends = 0;
  await page.route('**/v1/chat/completions', (route) => {
    sends++;
    return route.fulfill({ json: { choices: [{ message: { content: 'Unexpected model-picker submission' } }] } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Simple chat', 'the default selected example is Simple chat');
  await model.click();
  await model.press('Enter');
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  assert.equal(sends, 0, 'Enter without a highlighted option closes the picker instead of sending');
  await model.click();
  for (let i = 0; i < 18; i++) await model.press('ArrowDown');
  const activeId = await model.getAttribute('aria-activedescendant');
  assert.ok(activeId);
  const active = page.locator(`#${activeId}`);
  assert.equal(await active.innerText(), models[17]);
  const visible = await active.evaluate((option) => {
    const row = option.getBoundingClientRect();
    const list = option.closest('[role=listbox]').getBoundingClientRect();
    return row.top >= list.top && row.bottom <= list.bottom;
  });
  assert.equal(visible, true, 'the active descendant remains inside the scrollable list viewport');
  await model.press('Enter');
  assert.equal(await model.inputValue(), models[17]);
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  assert.equal(sends, 0, 'choosing an option does not submit');
  await model.click();
  await model.press('Escape');
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  await model.click();
  await model.press('Tab');
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  await model.fill('fixture-with-no-match');
  await page.getByText('No matching models — type a custom id.').waitFor();
  await model.press('Enter');
  assert.equal(sends, 0, 'an empty suggestion list cannot submit');
  assert.equal(await model.inputValue(), 'fixture-with-no-match');
});

test('Playground examples are explicit actions with truthful status and preserved extra parameters', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-first', 'example-select': 'missing-fixture-example', 'pg-temperature': '0.37', 'pg-max-tokens': '123', 'pg-tags': 'fixture-tag' });
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: [{ id: 'fixture-first' }, { id: 'fixture-second' }] } }));
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Custom', 'unknown persisted examples do not imply a preset match');
  await page.locator('#example-select').selectOption('streaming-chat');
  assert.equal(await page.locator('#example-select').inputValue(), 'streaming-chat', 'the selected example remains visible after loading');
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Streaming chat');
  assert.match(await page.locator('#pg-example-help').innerText(), /keeps the model and other parameters/i);
  assert.equal(await page.locator('#pg-temperature').inputValue(), '0.37');
  assert.equal(await page.locator('#pg-max-tokens').inputValue(), '123');
  const before = await playgroundPreview(page);
  await page.locator('#test-model').click();
  await page.getByRole('option', { name: 'fixture-second', exact: true }).click();
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Streaming chat');
  assert.equal(await page.locator('#test-stream').isChecked(), true);
  assert.deepEqual(await playgroundPreview(page), { ...before, model: 'fixture-second' });
  const prompt = await page.locator('#test-prompt').inputValue();
  await page.locator('#test-prompt').fill('An edited fixture prompt');
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Custom · based on Streaming chat');
  await page.locator('#test-prompt').fill(prompt);
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Streaming chat', 'status is derived from the current preset fields');
  await page.locator('#pg-temperature').fill('0.42');
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Streaming chat', 'extra numeric parameters do not pretend the example fields changed');
  await page.locator('#example-select').selectOption('simple-chat');
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Simple chat');
  assert.equal(await page.locator('#pg-temperature').inputValue(), '0.42');
  assert.equal(await page.locator('#pg-max-tokens').inputValue(), '123');
  assert.equal(await page.locator('#pg-tags').inputValue(), 'fixture-tag');
  assert.equal(await page.locator('#test-stream').isChecked(), false);
  assert.equal(await page.locator('#test-model').inputValue(), 'fixture-second');
  await openPlayground(page, { reload: true });
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.locator('#pg-example-status').innerText(), 'Simple chat', 'the remembered loaded example survives a reload');
  assert.equal(await page.locator('#pg-temperature').inputValue(), '0.42');
});

test('dropdown indicators keep text clearance in compact toolbars, table filters and forms', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto(new URL('/events/', base).href);
    await assertDropdownAligned(page.getByRole('combobox', { name: 'Category', exact: true }), `toolbar, ${viewport.width}px`);
    await page.goto(new URL('/providers/', base).href);
    // The table is drawn once the bindings and any workspace provider details are read.
    await page.getByRole('table', { name: 'Providers', exact: true }).waitFor();
    await page.getByRole('button', { name: '+ Add key', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
    await assertDropdownAligned(drawer.getByRole('combobox', { name: 'Provider', exact: true }), `form, ${viewport.width}px`);
    if (userManagement) {
      await page.goto(new URL('/workspaces/?ws=org', base).href);
      await assertDropdownAligned(page.getByRole('combobox', { name: 'Which workspaces', exact: true }), `table filter, ${viewport.width}px`);
    }
  }
});

sessionShellTest('table search explains no matches and clearing it restores the list and focus', async ({ t }) => {
  const page = await session(t);
  await page.goto(new URL('/pricing/', base).href);
  const table = page.getByRole('table', { name: 'Model prices' });
  const rows = table.locator('tbody tr');
  await rows.first().waitFor();
  assert.equal(await table.locator('.mono').first().evaluate((element) => getComputedStyle(element).fontSize), '13px', 'table model identifiers retain the readable monospaced size');
  const count = await rows.count();
  const search = page.getByRole('searchbox', { name: 'Search Model prices' });
  const query = 'no-matching-model-for-search-test';
  await search.fill(query);
  await page.getByRole('heading', { name: 'No matching results' }).waitFor();
  assert.equal(await rows.count(), 0);
  assert.ok((await page.locator('.tbl-empty').innerText()).includes(`“${query}”`));
  assert.equal(await table.getAttribute('aria-describedby'), await page.locator('.tbl-empty').getAttribute('id'));
  assert.equal(await page.getByText('This gateway has no models yet.').count(), 0);
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), count);
  assert.equal(await search.inputValue(), '');
  assert.equal(await search.evaluate((element) => element === document.activeElement), true);
  assert.equal(await page.getByRole('heading', { name: 'No matching results' }).count(), 0);
});

sessionShellTest('table search preserves loading and the actual empty list message', async ({ t }) => {
  const page = await session(t);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  await page.route('**/control/v1/pricing', async (route) => {
    await pending;
    await route.fulfill({ json: {
      catalogueRevision: 'test',
      coverage: { deployments: 0, priced: 0, unpriced: [] },
      month: { windowStart: null, calls: 0, unpricedCalls: 0, estimatedCalls: 0 },
      data: [],
    } });
  });
  await page.goto(new URL('/pricing/', base).href);
  const table = page.getByRole('table', { name: 'Model prices' });
  await page.getByRole('searchbox', { name: 'Search Model prices' }).fill('anything');
  await page.locator('.tbl-empty').getByText('Loading…', { exact: true }).waitFor();
  assert.equal(await table.getAttribute('aria-busy'), 'true');
  assert.equal(await page.getByRole('button', { name: 'Clear search', exact: true }).count(), 0);
  const before = await table.boundingBox();
  release();
  await page.getByText('This gateway has no models yet.', { exact: true }).waitFor();
  assert.equal(await table.getAttribute('aria-busy'), 'false');
  assert.equal((await table.boundingBox()).y, before.y, 'the pricing summary does not displace the table when it loads');
  assert.equal(await page.getByRole('heading', { name: 'No matching results' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Clear search', exact: true }).count(), 0);
});

sessionShellTest('sidebar and tab navigation wait for the tables that depend on their first reads', async ({ t }) => {
  const page = await session(t);
  await page.goto(new URL('/settings/?ws=ws_default', base).href);
  await page.getByRole('button', { name: 'Workspace: Default', exact: true }).waitFor();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  const main = page.locator('.main');

  async function checkLoading(matches, open, table) {
    const held = Promise.withResolvers();
    await page.route(matches, async (route) => {
      await held.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest((request) => matches(new URL(request.url()))), open()]);
      assert.ok(await main.getByRole('status', { name: 'Loading', exact: true }).isVisible());
      assert.equal(await table.count(), 0, 'the table waits for the read that determines its layout');
    } finally {
      held.resolve();
    }
    await table.waitFor();
  }

  await checkLoading(
    (url) => url.pathname === '/control/v1/policy/provider-access',
    () => navigation.getByRole('link', { name: 'Providers', exact: true }).click(),
    main.getByRole('table', { name: 'Providers', exact: true }),
  );
  await checkLoading(
    (url) => url.pathname === '/control/v1/inference-keys' && url.searchParams.get('limit') === '1',
    () => navigation.getByRole('link', { name: 'API keys', exact: true }).click(),
    main.getByRole('table', { name: /^Keys in / }),
  );
  await checkLoading(
    (url) => url.pathname === '/control/v1/management-keys',
    () => main.getByRole('tab', { name: 'Admin keys', exact: true }).click(),
    main.getByRole('table', { name: /^Admin keys/ }),
  );
});

test('direct dashboard routes remain gated until the submitted master key validates', async ({ t }) => {
  const page = await loginPage(t);
  await routeEmptyInventory(page);
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(await page.locator('.dashboard-content').count(), 0);
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Models & Routing', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/models/');
  await signOut(page);
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(await page.locator('.dashboard-content').count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), null);
});

for (const masterKeyShell of [false, true]) {
  test(`session status is integrated with the account avatar (${masterKeyShell ? 'master-key' : 'session'} shell)`, async ({ t }) => {
    const page = await session(t, {}, { masterKeyShell, deviceScaleFactor: shots ? 2 : 1 });
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.goto(new URL('/', base).href);
    const footer = page.locator('.sb-footer');
    const status = footer.getByRole('status', { name: 'Session status', exact: true });
    await status.waitFor();
    for (const mode of ['expanded', 'collapsed', 'narrow', 'phone']) {
      if (mode === 'collapsed') {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click();
        await page.waitForFunction(() => document.querySelector('.sb').getBoundingClientRect().width <= 64);
      }
      if (mode === 'narrow') {
        await page.getByRole('button', { name: 'Expand sidebar' }).click();
        await page.setViewportSize({ width: 640, height: 400 });
        // The narrow layout pins the rail at 64px, but the expand has already
        // started widening it; measure once the width animates back down.
        await page.waitForFunction(() => document.querySelector('.sb').getBoundingClientRect().width <= 64);
      }
      if (mode === 'phone') await page.setViewportSize({ width: 390, height: 400 });
      const statusBox = await status.boundingBox();
      const account = footer.getByRole('button', { name: /^Account:/ });
      const avatarBox = await account.locator('.sb-avatar').boundingBox();
      const footerBox = await footer.boundingBox();
      assert.ok(statusBox.x < avatarBox.x + avatarBox.width && statusBox.x + statusBox.width > avatarBox.x + avatarBox.width - 8, `${mode}: badge overlaps the avatar's right edge`);
      assert.ok(statusBox.y < avatarBox.y + avatarBox.height && statusBox.y + statusBox.height > avatarBox.y + avatarBox.height - 8, `${mode}: badge overlaps the avatar's bottom edge`);
      assert.match(await account.getAttribute('title'), /Signed in/, `${mode}: account tooltip explains the badge`);
      const name = await account.getAttribute('aria-label');
      const access = { 'Account: Master key': 'Full access' }[name];
      assert.ok(access !== undefined, `${mode}: the account is the master key's, not ${name}`);
      const accessibility = await page.context().newCDPSession(page);
      try {
        const { nodes } = await accessibility.send('Accessibility.getFullAXTree');
        const accountNode = nodes.find((node) => node.role?.value === 'button' && node.name?.value === name);
        assert.equal(accountNode?.description?.value, `${access} Signed in`, `${mode}: the computed account description includes the actual session state`);
      } finally {
        await accessibility.detach();
      }
      if (mode === 'expanded') assert.ok(footerBox.height <= 76, 'the expanded footer fits the readable two-line account row and vertical padding');
      assert.equal(Math.round(footerBox.y + footerBox.height), page.viewportSize().height, `${mode}: footer is anchored to the viewport bottom`);
      assert.match(await status.ariaSnapshot(), /Signed in/, `${mode}: session state is accessible`);
      assert.equal(await status.getAttribute('title'), 'Signed in');
      const dotBox = await status.locator('.sb-status-dot').boundingBox();
      assert.ok(dotBox.width > 0 && dotBox.x >= footerBox.x && dotBox.x + dotBox.width <= footerBox.x + footerBox.width, `${mode}: status dot stays visible inside the footer`);
      const scroll = page.locator('.sb-scroll');
      await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      assert.ok(await scroll.evaluate((element) => element.scrollTop > 0), `${mode}: the short navigation actually scrolls`);
      assert.deepEqual(await status.boundingBox(), statusBox, `${mode}: scrolling navigation leaves status in place`);
      assert.deepEqual(await footer.boundingBox(), footerBox, `${mode}: scrolling navigation leaves the footer in place`);
      const help = page.getByRole('navigation', { name: 'Help', exact: true });
      const report = help.getByRole('link', { name: 'Open an issue on GitHub', exact: true });
      await report.scrollIntoViewIfNeeded();
      assert.equal(await report.isVisible(), true, `${mode}: opening an issue stays reachable`);
      assert.doesNotMatch(await help.textContent(), /@|email|copy address/i);
      assert.equal(await report.getAttribute('target'), '_blank');
      assert.equal(await report.getAttribute('rel'), 'noopener noreferrer');
      assert.deepEqual(await footer.boundingBox(), footerBox, `${mode}: revealing Help leaves the footer in place`);
      if (shots) await page.screenshot({ path: `${shots}/sidebar-help-${page.viewportSize().width}x400-${masterKeyShell ? 'master-key' : 'session'}.png`, animations: 'disabled' });
    }
  });
}

test('the legacy master-key shell keeps sign out in an accessible account disclosure when collapsed', async ({ t }) => {
  const page = await loginPage(t);
  await routeEmptyInventory(page);
  await page.goto(new URL('/models/', base).href);
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Models & Routing', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  // The sidebar's width animates down to the collapsed 64px.
  await page.waitForFunction(() => document.querySelector('.sb').getBoundingClientRect().width <= 64);
  const status = page.getByRole('status', { name: 'Session status', exact: true });
  assert.match(await status.ariaSnapshot(), /Signed in/, 'the compact status keeps its authentication state available to assistive technology');
  assert.equal(await status.getAttribute('title'), 'Signed in');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  assert.deepEqual(await navigation.getByRole('group', { name: 'Configure', exact: true }).getByRole('link').allTextContents(), ['Providers', 'Models & Routing', 'Playground']);
  assert.deepEqual(await navigation.getByRole('group', { name: 'Observe', exact: true }).getByRole('link').allTextContents(), ['Observability', 'Usage', 'Audit log']);
  assert.deepEqual(await navigation.getByRole('group', { name: 'Access', exact: true }).getByRole('link').allTextContents(), ['Virtual keys']);
  assert.equal(await navigation.getByRole('link', { name: 'Models & Routing', exact: true }).getAttribute('aria-current'), 'page');
  const help = page.getByRole('navigation', { name: 'Help', exact: true });
  assert.deepEqual(await help.getByRole('link').allTextContents(), ['Gateway documentation', 'Public documentation', 'Open an issue on GitHub']);
  assert.equal(await help.getByRole('link', { name: 'Gateway documentation', exact: true }).isVisible(), true);
  assert.equal(await help.getByRole('link', { name: 'Public documentation', exact: true }).isVisible(), true);
  const report = help.getByRole('link', { name: /^Open an issue on GitHub/ });
  const draft = new URL(await report.getAttribute('href'));
  assert.equal(draft.origin, 'https://github.com');
  assert.equal(draft.pathname, '/ArtificialAnalysis/Tokedex/issues/new');
  assert.deepEqual([...draft.searchParams.keys()], ['body']);
  assert.match(draft.searchParams.get('body'), /What happened, or what I need:/);
  assert.match(draft.searchParams.get('body'), /Steps to reproduce \(for a bug\):/);
  const sidebar = await page.locator('.sb').boundingBox();
  const account = page.getByRole('button', { name: 'Account: Master key', exact: true });
  const button = await account.boundingBox();
  assert.ok(button.x >= sidebar.x && button.x + button.width <= sidebar.x + sidebar.width, 'the account sits inside the sidebar');
  assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).isVisible(), false);
  const panel = await openAccount(page);
  assert.equal(await panel.getByRole('link', { name: 'Your account', exact: true }).count(), 0, 'the legacy shell offers no account page');
  const panelBox = await panel.boundingBox();
  assert.ok(panelBox.x >= 0 && panelBox.x + panelBox.width <= page.viewportSize().width, 'the disclosure fits the viewport beside the collapsed rail');
  assert.equal(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth), true, 'the disclosure does not clip its actions');
  await signOut(page);
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
});

test('login distinguishes a rejected key from a gateway failure and retains a stored retry candidate', async ({ t }) => {
  const page = await loginPage(t, key);
  await page.route('**/control/status', (route) => route.fulfill({ status: 503 }));
  await page.goto(base);
  await page.getByRole('alert').filter({ hasText: 'could not be reached' }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
  await page.unroute('**/control/status');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Welcome to Tokedex', exact: true }).waitFor();
});

test('a rejected key clears the draft and keeps keyboard focus on the login field', async ({ t }) => {
  const page = await loginPage(t);
  await page.goto(base);
  await page.getByLabel('Master key', { exact: true }).fill('wrong-master-key');
  await page.keyboard.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'was rejected' }).waitFor();
  assert.equal(await page.locator('.dashboard-content').count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), null);
  assert.equal(await page.getByLabel('Master key', { exact: true }).inputValue(), '');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'master-key-input');
});


test('login remains usable when session storage is unavailable', async ({ t }) => {
  const page = await loginPage(t, '', true);
  await page.goto(base);
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Welcome to Tokedex', exact: true }).waitFor();
});

for (const obsolete of [
  { name: 'rejection', status: 401 },
  { name: 'success', status: 200 },
]) {
  test(`an obsolete login ${obsolete.name} cannot replace a newer session`, async ({ t }) => {
    const page = await loginPage(t);
    await page.goto(base);
    await deferRequests(page, '/control/status');
    const input = page.getByLabel('Master key', { exact: true });
    await input.fill('obsolete-key');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForFunction(() => window.location.pathname === '/' && document.querySelector('#login-status')?.textContent?.includes('Checking'));
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    await input.fill(key);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    await completeRequest(page, 1, {});
    await page.getByRole('heading', { name: 'Welcome to Tokedex', exact: true }).waitFor();
    await completeRequest(page, 0, {}, obsolete.status);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
    assert.equal(await page.locator('.dashboard-content').count(), 1);
  });
}

// Deliberately ignore abort in the transport: the component must reject late results.
async function deferRequests(page, path, method = 'GET') {
  await page.evaluate(
    ({ path, method }) => {
      const fetch = window.fetch.bind(window);
      window.pendingRequests = [];
      window.fetch = (input, init) => {
        if (
          new URL(String(input), location.href).pathname !== path ||
          init.method !== method
        )
          return fetch(input, init);
        return new Promise((resolve) => {
          window.pendingRequests.push({ resolve, signal: init.signal, body: init.body });
        });
      };
    },
    { path, method },
  );
}

async function completeRequest(page, index, json, status = 200) {
  await page.evaluate(
    async ({ index, json, status }) => {
      window.pendingRequests[index].resolve(
        new Response(JSON.stringify(json), { status }),
      );
      // Let promise continuations and React commits run before asserting no stale update.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    },
    { index, json, status },
  );
}

const READ_ONLY_GATEWAY = {
  schema: 'compiled-admin-capabilities.v1', addresses: false, modelGroups: false, customModels: false,
  modelGroupStrategies: [], failureClasses: [], clientDialects: [],
};

async function managementRoutes(page) {
  await page.route('**/control/status', (route) => route.fulfill({ json: {} }));
  await routeInventory(page, (route) =>
    route.fulfill({ json: { data: [], model_groups: [] } }),
  );
  // A gateway without admin intent: its capabilities document turns every editor off.
  await page.route('**/control/compiled/capabilities', (route) =>
    route.fulfill({ json: READ_ONLY_GATEWAY }),
  );
  for (const path of ['keys', 'virtual-keys'])
    await page.route(`**/control/${path}`, (route) =>
      route.fulfill({ json: [] }),
    );
}

async function modelsTab(page, name) {
  const tab = page.getByRole('tab', { name, exact: true });
  // Without a Routing tab the models stand alone, with no tab to choose.
  if (name === 'Models' && (await tab.count()) === 0) return;
  await tab.click();
}

async function modelDetails(page, publicModelId) {
  await modelsTab(page, 'Models');
  await page.getByRole('region', { name: 'Models', exact: true }).getByRole('button', { name: publicModelId, exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Model details', exact: true });
  await drawer.waitFor();
  return drawer;
}

async function modelRouteAction(page, publicModelId, clientDialectId, action = 'Change routing') {
  const drawer = await modelDetails(page, publicModelId);
  await drawer.getByRole('button', { name: `${action} ${publicModelId} on ${clientDialectId}`, exact: true }).click();
}

async function addModel(page, choice) {
  await modelsTab(page, 'Models');
  await page.getByRole('button', { name: '+ Add model', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: new RegExp(`^${choice}`) }).click();
}

test('management inventory preserves errors without offering retired model CRUD', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  let response = { json: { data: [], model_groups: [] } };
  await routeInventory(page, (route) => route.fulfill(response));
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('region', { name: 'Models', exact: true }).waitFor();
  assert.equal(
    await page.locator('.page-head .btn-primary').count(),
    0,
    'empty compiled inventory is still compiled, which never creates a Group',
  );
  response = {
    status: 503,
    json: { error: { message: 'inventory unavailable' } },
  };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page
    .getByRole('alert')
    .filter({ hasText: 'inventory unavailable' })
    .waitFor();
  assert.equal(await page.locator('.page-head .btn-primary').count(), 0);
  response = { status: 404, json: {} };
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.locator('#page-models').getByRole('alert').waitFor();
  assert.equal(await page.getByRole('button', { name: '+ Add model', exact: true }).count(), 0);

});

test('a refused compiled Group toggle shows the control plane message', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await routeInventory(page, (route) =>
    route.fulfill({
      json: {
        data: [
          {
            groupId: 'fixture-group',
            publicModelId: 'fixture-model',
            clientDialectId: 'openai.chat-completions',
            enabled: true,
            listed: true,
          },
        ],
        model_groups: [],
      },
    }),
  );
  await page.goto(new URL('/models/', base).href);
  const details = await modelDetails(page, 'fixture-model');
  const toggle = details.getByRole('checkbox', {
    name: 'Enable fixture-group',
    exact: true,
  });
  await toggle.waitFor();
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await toggle.click();
  assert.equal(await toggle.isChecked(), false, 'the checkbox reflects the pending edit immediately');
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(
    page,
    0,
    {
      error: {
        message: 'preview and activate the installed catalogue update',
        type: 'invalid_request_error',
      },
    },
    400,
  );
  await page
    .locator('#page-models')
    .getByRole('alert')
    .filter({ hasText: 'preview and activate the installed catalogue update' })
    .waitFor();
});

const CHAT = 'openai.chat-completions';
const MESSAGES = 'anthropic.messages';
const FIXTURE_SOURCES = [
  { groupId: 'sol-chat', publicModelId: 'fixture-sol', clientDialectId: CHAT, enabled: true, listed: true },
  { groupId: 'haiku-chat', publicModelId: 'fixture-haiku', clientDialectId: CHAT, enabled: true, listed: true },
  { groupId: 'sol-messages', publicModelId: 'fixture-sol', clientDialectId: MESSAGES, enabled: true, listed: true },
  { groupId: 'haiku-messages', publicModelId: 'fixture-haiku', clientDialectId: MESSAGES, enabled: true, listed: true },
  { groupId: 'terra-chat', publicModelId: 'fixture-terra', clientDialectId: CHAT, enabled: true, listed: true },
];
const reviewedRow = (source) => ({
  clientDialectId: source.clientDialectId, address: source.publicModelId, groupId: source.groupId,
  reviewedHolder: source.groupId, sourceGroupId: source.groupId, origin: 'reviewed',
});
const ADDRESS_VIEW = {
  sources: FIXTURE_SOURCES,
  intent: { sourceEdits: {}, addresses: { [CHAT]: { 'fixture-terra': { target: null, replaces: 'terra-chat' } } } },
  addresses: [
    ...FIXTURE_SOURCES.filter((source) => source.groupId !== 'terra-chat').map(reviewedRow),
    { ...reviewedRow(FIXTURE_SOURCES[4]), sourceGroupId: null, origin: 'released' },
  ],
  problems: [],
  modelGroups: [],
  serving: { memberOnly: [], unaddressed: ['terra-chat'] },
};
const ADDRESSES_ONLY = { ...READ_ONLY_GATEWAY, addresses: true, clientDialects: [MESSAGES, CHAT] };

// Unless a test says otherwise, the gateway's dry run finds every Group a change takes an id from unreachable.
const NOTHING_SERVES = { memberOnly: [], unaddressed: FIXTURE_SOURCES.map((source) => source.groupId) };

/** Answers the address-edit dry run, recording each body it was sent. */
async function previewRoute(page, preview = NOTHING_SERVES) {
  const bodies = [];
  await page.route('**/control/compiled/addresses/preview', (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: preview });
  });
  return bodies;
}

async function addressRoutes(page, view) {
  await routeInventory(page, (route) =>
    route.fulfill({ json: { data: view.sources, model_groups: [] } }),
  );
  await page.route('**/control/compiled/capabilities', (route) =>
    route.fulfill({ json: ADDRESSES_ONLY }),
  );
  await page.route('**/control/compiled/addresses', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: view }) : route.fallback(),
  );
  await previewRoute(page);
}

// Keep the popup, MessageChannel, CSP and form real. Answer its one external POST locally.
async function interceptOptima(page) {
  const intake = 'https://artificialanalysis.ai/optima-tokedex';
  const requests = [];
  const context = page.context();
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/optima-transfer' || url.origin === new URL(intake).origin) requests.push(request.url());
  });
  await context.route(intake, (route) => route.fulfill({ contentType: 'text/plain', body: 'Test intake' }));
  return async (expected) => {
    assert.deepEqual(requests, [], 'opening or canceling a review sends nothing');
    const send = page.getByRole('button', { name: 'Send to Optima', exact: true });
    const [request] = await Promise.all([
      context.waitForEvent('request', (candidate) => candidate.url() === intake),
      send.click(),
    ]);
    assert.equal(await send.isDisabled(), true, 'one send per confirmation');
    assert.deepEqual(requests, [new URL('/optima-transfer', base).href, intake]);
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers().referer, undefined);
    assert.equal(request.headers().authorization, undefined);
    const body = new URLSearchParams(request.postData());
    assert.deepEqual([...body.keys()], ['payload']);
    assert.deepEqual(JSON.parse(body.get('payload')), expected);
  };
}

sessionShellTest('Optima model selection waits for the workspace and clears when it changes', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  const held = Promise.withResolvers();
  const workspaceList = (url) => url.pathname === '/control/v1/workspaces';
  await page.route(workspaceList, async (route) => {
    await held.promise;
    await route.continue();
  });
  const model = page.getByRole('checkbox', { name: 'Select fixture-sol for comparison' });
  try {
    await Promise.all([
      page.waitForRequest((request) => workspaceList(new URL(request.url()))),
      page.goto(new URL('/models/?ws=ws_default', base).href),
    ]);
    assert.equal(await model.isDisabled(), true, 'a selection cannot be lost to the initial workspace read');
  } finally {
    held.resolve();
  }
  await model.check();
  await page.getByRole('button', { name: 'Compare in Optima (1)' }).waitFor();
  await page.getByRole('button', { name: 'Workspace: Default' }).click();
  await page.getByRole('menuitemradio', { name: /All workspaces/ }).click();
  await page.getByRole('button', { name: 'Workspace: All workspaces' }).waitFor();
  const compare = page.getByRole('button', { name: 'Compare in Optima', exact: true });
  assert.equal(await compare.isDisabled(), true);
  assert.equal(await model.isChecked(), false);
  assert.equal(await model.isEnabled(), true);
});

test('Optima model selection works without a workspace selector', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('checkbox', { name: 'Select fixture-sol for comparison' }).check();
  await page.getByRole('button', { name: 'Compare in Optima (1)' }).click();
  await page.getByRole('dialog', { name: 'Compare models in Optima' }).waitFor();
});

test('Optima compares checked models across pages and filters without sending aliases or duplicate releases', async ({ t }) => {
  const page = await session(t);
  const confirm = await interceptOptima(page);
  await managementRoutes(page);
  const sources = Array.from({ length: 51 }, (_, index) => ({
    groupId: `fixture-source-${index}`, publicModelId: `fixture/model-${String(index).padStart(2, '0')}`,
    clientDialectId: CHAT, enabled: true, listed: true, releaseSlug: index === 50 ? 'fixture-last' : 'fixture-first',
  }));
  await addressRoutes(page, {
    ...ADDRESS_VIEW, sources, intent: { sourceEdits: {}, addresses: {} }, serving: { memberOnly: [], unaddressed: [] },
    addresses: [...sources.map(reviewedRow), { ...reviewedRow(sources[0]), address: 'private-alias', groupId: 'alias-group', origin: 'added', reviewedHolder: null }],
  });
  await page.goto(new URL('/models/', base).href);
  const region = page.getByRole('region', { name: 'Models', exact: true });
  const select = (id) => region.getByRole('checkbox', { name: `Select ${id} for comparison`, exact: true }).check();
  await select(sources[0].publicModelId);
  await select(sources[1].publicModelId);
  await region.getByRole('button', { name: 'Next', exact: true }).click();
  await select(sources[50].publicModelId);
  await region.getByLabel('Search models').fill('private-alias');
  await select('private-alias');
  await region.getByRole('button', { name: 'Compare in Optima (4)' }).click();
  const review = page.getByRole('dialog', { name: 'Compare models in Optima' });
  assert.equal(await review.getByRole('listitem').count(), 3);
  await review.getByText(/Name stays private/).waitFor();
  await confirm({ source: 'models', models: [{ releaseSlug: 'fixture-first' }, { releaseSlug: 'fixture-last' }, { releaseSlug: null }] });
});

async function reviewedToggleScenario(page) {
  await managementRoutes(page);
  const sources = Array.from({ length: 24 }, (_, index) => ({
    groupId: `fixture-reviewed-${index}`, publicModelId: `fixture/model-${index}`,
    clientDialectId: CHAT, enabled: true, listed: true,
  }));
  const state = { enabled: true, listed: true, edits: {}, refreshStatus: 200, addressReads: 0 };
  const target = sources[0];
  const view = () => ({
    sources, intent: { sourceEdits: { ...state.edits, [target.groupId]: { enabled: state.enabled, listed: state.listed } }, addresses: {} },
    addresses: sources.map(reviewedRow), problems: [], modelGroups: [], serving: { memberOnly: [], unaddressed: [] },
  });
  await addressRoutes(page, view());
  await routeInventory(page, (route) => route.fulfill({ json: {
    data: sources.map((source) => source === target ? { ...source, enabled: state.enabled, listed: state.enabled && state.listed } : source),
    model_groups: [],
  } }));
  let pause;
  await page.route('**/control/compiled/addresses', async (route) => {
    state.addressReads++;
    if (pause) await pause;
    await route.fulfill(state.refreshStatus === 200
      ? { json: view() }
      : { status: state.refreshStatus, json: { error: { message: 'fixture inventory refresh unavailable' } } });
  });
  await page.goto(new URL('/models/', base).href);
  const region = page.getByRole('region', { name: 'Models', exact: true });
  await region.getByRole('button', { name: target.publicModelId, exact: true }).waitFor();
  await region.locator('table').evaluate((element) => { window.reviewedTableBeforeSave = element; });
  const details = page.getByRole('dialog', { name: 'Model details', exact: true });
  // Each route's settings live in its model's details: open them, act, and close them again.
  const inDetails = async (index, act) => {
    await region.getByRole('button', { name: sources[index].publicModelId, exact: true }).click();
    await details.waitFor();
    try {
      return await act();
    } finally {
      await details.getByRole('button', { name: 'Done', exact: true }).click();
      await details.waitFor({ state: 'hidden' });
    }
  };
  const enabled = (index = 0) => details.getByRole('checkbox', { name: `Enable ${sources[index].groupId}`, exact: true });
  const listed = (index = 0) => details.getByRole('checkbox', { name: `List ${sources[index].groupId} in /v1/models`, exact: true });
  return {
    state, target, region, view, inDetails, enabled, listed,
    pauseRefresh() {
      let release;
      pause = new Promise((resolve) => { release = resolve; });
      return () => { pause = undefined; release(); };
    },
  };
}

test('Models checkbox batch stages several rows and saves once without replacing the table or moving the page', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  const main = page.locator('.main');
  const bar = page.locator('.models-save-bar');
  const checked = (index, toggle) => fixture.inDetails(index, () => toggle(index).isChecked());
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fixture.inDetails(0, () => fixture.listed(0).click());
  await fixture.inDetails(1, () => fixture.enabled(1).click());
  await fixture.inDetails(2, () => fixture.listed(2).click());
  assert.equal(await checked(0, fixture.listed), false);
  assert.equal(await checked(1, fixture.enabled), false);
  assert.equal(await checked(2, fixture.listed), false);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0, 'checkbox changes do not start HTTP saves');
  await bar.getByText(/^3 rows changed\b/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Refresh', exact: true }).isEnabled(), false);
  assert.equal(await page.getByRole('button', { name: '+ Add model', exact: true, includeHidden: true }).isEnabled(), false);
  const scrollBefore = await main.evaluate((element) => element.scrollTop);
  const release = fixture.pauseRefresh();
  try {
    if (shots) await page.screenshot({ path: `${shots}/batch-reviewed-pending.png`, animations: 'disabled' });
    await bar.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    const changes = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)).changes;
    assert.deepEqual(changes.map(({ kind, id, expected }) => ({ kind, id, expected })), [0, 1, 2].map((index) => ({ kind: 'group', id: `fixture-reviewed-${index}`, expected: { enabled: true, listed: true } })));
    assert.equal(changes[0].listed, false);
    assert.equal(changes[1].enabled, false);
    assert.equal(changes[2].listed, false);
    await bar.getByRole('button', { name: 'Saving…', exact: true }).waitFor();
    assert.equal(await main.evaluate((element) => element.scrollTop), scrollBefore);
    assert.equal(await fixture.inDetails(1, () => fixture.enabled(1).isEnabled()), false);
    // Opening a model's details scrolls its row into view; from there, saving must not move the page.
    const scrollSaving = await main.evaluate((element) => element.scrollTop);
    fixture.state.listed = false;
    fixture.state.edits = { 'fixture-reviewed-1': { enabled: false }, 'fixture-reviewed-2': { listed: false } };
    const refreshed = page.waitForRequest((request) => new URL(request.url()).pathname === '/control/compiled/addresses');
    await completeRequest(page, 0, { updated: 3 });
    await refreshed;
    await bar.getByRole('button', { name: 'Refreshing…', exact: true }).waitFor();
    assert.equal(await fixture.region.locator('table').evaluate((element) => element === window.reviewedTableBeforeSave), true);
    assert.equal(await main.evaluate((element) => element.scrollTop), scrollSaving);
    release();
    await bar.waitFor({ state: 'hidden' });
    assert.equal(await main.evaluate((element) => element.scrollTop), scrollSaving);
    assert.equal(await fixture.inDetails(1, () => fixture.enabled(1).isEnabled()), true);
    assert.equal(await checked(1, fixture.enabled), false);
    assert.equal(await checked(0, fixture.listed), false);
    assert.equal(await checked(2, fixture.listed), false);
    assert.equal(await page.evaluate(() => window.pendingRequests.length), 1);
    if (shots) await page.screenshot({ path: `${shots}/batch-reviewed-saved.png`, animations: 'disabled' });
  } finally { release(); }
});

test('Models checkbox batch undo and discard restore saved values without requests', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  const bar = page.locator('.models-save-bar');
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fixture.inDetails(0, async () => {
    await fixture.enabled().click();
    assert.equal(await fixture.enabled().isChecked(), false);
    assert.equal(await fixture.listed().isChecked(), false);
    assert.equal(await fixture.listed().isEnabled(), false);
    await fixture.enabled().click();
    await bar.waitFor({ state: 'hidden' });
    assert.equal(await fixture.listed().isChecked(), true, 'undo restores original listing as well');
    await fixture.listed().click();
  });
  await bar.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await bar.waitFor({ state: 'hidden' });
  assert.equal(await fixture.inDetails(0, () => fixture.listed().isChecked()), true);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
});

test('Models checkbox batch retains rejected drafts and only refreshes after a successful save with failed reconciliation', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  const bar = page.locator('.models-save-bar');
  const main = page.locator('.main');
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fixture.inDetails(0, () => fixture.listed().click());
  const scrollBefore = await main.evaluate((element) => element.scrollTop);
  await bar.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, { error: { message: 'fixture batch has a stale checkbox' } }, 409);
  await bar.getByRole('alert').filter({ hasText: 'fixture batch has a stale checkbox' }).waitFor();
  assert.equal(await main.evaluate((element) => element.scrollTop), scrollBefore, 'a refused save does not move the page');
  await fixture.inDetails(0, async () => {
    assert.equal(await fixture.listed().isChecked(), false, 'the rejected draft remains available for correction or discard');
    assert.equal(await fixture.listed().isEnabled(), true);
  });
  // Opening a model's details scrolls its row into view, so the page is measured again before the second save.
  const scrollRetry = await main.evaluate((element) => element.scrollTop);
  await bar.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  fixture.state.listed = false;
  fixture.state.refreshStatus = 503;
  await completeRequest(page, 1, { updated: 1 });
  await bar.getByRole('alert').filter({ hasText: 'fixture inventory refresh unavailable' }).waitFor();
  assert.equal(await main.evaluate((element) => element.scrollTop), scrollRetry, 'a saved batch whose refresh failed does not move the page');
  assert.equal(await bar.getByRole('button', { name: 'Save changes', exact: true }).count(), 0);
  assert.equal(await fixture.region.locator('table').evaluate((element) => element === window.reviewedTableBeforeSave), true);
  assert.equal(await fixture.inDetails(0, () => fixture.enabled().isEnabled()), false);
  fixture.state.refreshStatus = 200;
  await bar.getByRole('button', { name: 'Refresh', exact: true }).click();
  await bar.waitFor({ state: 'hidden' });
  await fixture.inDetails(0, async () => {
    assert.equal(await fixture.listed().isChecked(), false);
    assert.equal(await fixture.listed().isEnabled(), true);
  });
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 2, 'refresh does not resubmit the committed batch');
});

test('Models checkbox batch protects sidebar navigation and ignores a late save after leaving', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fixture.inDetails(0, () => fixture.listed().click());
  const discardPrompt = page.waitForEvent('dialog');
  const cancelledNavigation = page.getByRole('link', { name: 'Providers', exact: true }).click();
  await (await discardPrompt).dismiss();
  await cancelledNavigation;
  assert.equal(new URL(page.url()).pathname, '/models/');
  assert.equal(await fixture.inDetails(0, () => fixture.listed().isChecked()), false);
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const readsBeforeLeaving = fixture.state.addressReads;
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('link', { name: 'Providers', exact: true }).click();
  await page.getByRole('heading', { name: 'Providers', exact: true }).waitFor();
  await completeRequest(page, 0, { updated: 1 });
  assert.equal(new URL(page.url()).pathname, '/providers/');
  assert.equal(await page.locator('#page-models').count(), 0);
  assert.equal(fixture.state.addressReads, readsBeforeLeaving);
});

test('Reviewed Group retained rows disappear when a late permission refusal follows another refresh failure', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  await routeInventory(page, (route) => route.fulfill({ status: 503, json: { error: { message: 'fixture catalogue unavailable' } } }));
  await deferRequests(page, '/control/compiled/capabilities', 'GET');
  const unavailable = page.waitForResponse((response) => response.status() === 503);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await unavailable;
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.equal(await fixture.region.count(), 1, 'same-principal refresh can retain the mounted inventory while reads are pending');
  await completeRequest(page, 0, { error: { message: 'fixture Models permission refused' } }, 403);
  await page.getByRole('alert').filter({ hasText: 'fixture Models permission refused' }).waitFor();
  assert.equal(await fixture.region.count(), 0, 'an authorization refusal clears the retained rows even if another request failed first');
});

test('Models balances columns on desktop, keeps public IDs readable at narrow widths, and exposes per-API route actions', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const dialects = [MESSAGES, 'google.generate-content', CHAT, 'openai.responses'];
  const modelIds = ['fixture/demo', 'fixture/model-with-a-long-public-id', 'fixturemodelwithanunbrokenpublicidentifiername'];
  const sources = modelIds.flatMap((publicModelId, model) => dialects.map((clientDialectId, dialect) => ({
    groupId: `fixture-${model}-${dialect}`, publicModelId, clientDialectId, enabled: true, listed: true,
  })));
  await addressRoutes(page, {
    ...ADDRESS_VIEW, sources, addresses: sources.map(reviewedRow),
    intent: { sourceEdits: {}, addresses: {} }, serving: { memberOnly: [], unaddressed: [] },
  });
  await page.goto(new URL('/models/?ws=all', base).href);
  const ids = page.getByRole('region', { name: 'Models', exact: true });
  await ids.getByRole('button', { name: modelIds[0], exact: true }).waitFor();
  // Waited for, not counted at once: the list can render again as the page settles.
  await ids.locator('tbody tr').nth(modelIds.length - 1).waitFor();
  assert.equal(await ids.locator('tbody tr').count(), modelIds.length, 'one row per public ID despite multiple API formats');
  const scroller = ids.getByRole('group', { name: 'Model table', exact: true });
  for (const width of [1440, 1100, 820, 640, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await settlePlaygroundLayout(page);
    if (width === 1440 && userManagement) {
      const access = ids.getByRole('columnheader', { name: 'Workspace access' });
      await access.waitFor();
      const widths = await ids.getByRole('columnheader').evaluateAll((headers) => headers.map((header) => header.getBoundingClientRect().width));
      assert.equal(widths.length, 5, 'All workspaces displays access alongside the four model columns');
      assert.ok(widths.slice(0, -1).every((width) => width > widths.at(-1)), 'workspace access takes less room than the model and setup columns');
      assert.equal(await scroller.evaluate((element) => element.scrollWidth > element.clientWidth), false, 'all five columns fit the desktop table');
    }
    for (const theme of ['Light', 'Dark']) {
      await chooseTheme(page, theme);
      assert.deepEqual(await ids.evaluate((region) => {
        const selectors = {
          cell: 'tbody td', header: 'th', modelName: '.models-name',
          label: '.field-label', input: '.input', action: '.btn',
          status: '.models-status', detail: '.models-row-note',
        };
        return Object.fromEntries(Object.entries(selectors).map(([name, selector]) =>
          [name, getComputedStyle(region.querySelector(selector)).fontSize]));
      }), { cell: '14px', header: '13px', modelName: '14px', label: '14px', input: '14px', action: '13px', status: '12px', detail: '13px' }, `${width}px, ${theme}: model text uses the readable shared sizes`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px, ${theme}: larger text stays inside the page`);
    }
    assert.equal(await ids.getByRole('columnheader', { name: 'Setup status', exact: true }).isVisible(), true, 'Models remains a table');
    if (width <= 640) {
      assert.ok(await scroller.evaluate((element) => element.scrollWidth > element.clientWidth), 'the Models table has room to scroll');
      await scroller.press('ArrowRight');
      await page.waitForFunction((element) => element.scrollLeft > 0, await scroller.elementHandle());
      await scroller.evaluate((element) => { element.scrollLeft = 0; });
    }
    for (const id of modelIds) {
      const geometry = await ids.getByRole('button', { name: id, exact: true }).evaluate((button) => ({ width: button.clientWidth, clipped: button.scrollWidth > button.clientWidth + 1 }));
      assert.ok(geometry.width > 0 && !geometry.clipped, `${width}px: ${id} stays readable`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px: no page overflow`);
    if (shots) await page.screenshot({ path: `${shots}/models-public-ids-${width}.png`, animations: 'disabled' });
    const details = await modelDetails(page, modelIds[0]);
    for (const dialect of dialects) await details.getByRole('button', { name: `Change routing ${modelIds[0]} on ${dialect}`, exact: true }).waitFor();
    await details.getByRole('button', { name: `Rename ${modelIds[0]} on openai.responses`, exact: true }).click();
    await page.getByRole('dialog').getByLabel('New public model ID').waitFor();
    await page.getByRole('button', { name: 'Close drawer', exact: true }).click();
    await page.getByRole('dialog', { name: 'Model details', exact: true }).getByRole('button', { name: 'Done', exact: true }).click();
  }
});

test('a model\'s details list its providers, set In order on every API it serves, and pin a Playground request to one', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const model = 'fixture/pinned-model';
  const groups = [CHAT, MESSAGES].map((clientDialectId) => ({
    groupId: `fixture-pinned-${clientDialectId === CHAT ? 'chat' : 'messages'}`, publicModelId: model, clientDialectId, enabled: true, listed: true,
    addressable: true, available: true, gatewayStatus: 'routeable', providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'],
    routingStrategyId: 'routing.ordered.v1', deploymentIds: ['fixture-alpha', 'fixture-beta'],
  }));
  const sources = groups.map(({ groupId, publicModelId, clientDialectId }) => ({ groupId, publicModelId, clientDialectId, enabled: true, listed: true }));
  await addressRoutes(page, {
    ...ADDRESS_VIEW, sources, addresses: sources.map(reviewedRow),
    intent: { sourceEdits: {}, addresses: {} }, serving: { memberOnly: [], unaddressed: [] },
  });
  const deployment = (providerId, providerName) => ({
    deploymentId: `fixture-${providerId}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    price: { currency: 'USD', per: '1M tokens', input: '1', output: '4' }, groups: groups.map(({ groupId, clientDialectId }) => ({ groupId, publicModelId: model, clientDialectId, addressable: true })),
  });
  await routeInventory(page, (route) => route.fulfill({ json: { data: groups, model_groups: [], deployments: [deployment('alpha', 'Alpha Fixture'), deployment('beta', 'Beta Fixture')] } }));
  const edits = [];
  await page.route('**/control/compiled/source-edits/*', (route) => {
    edits.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    return route.fulfill({ json: {} });
  });
  await page.goto(new URL('/models/?ws=all', base).href);
  const region = page.getByRole('region', { name: 'Models', exact: true });
  await region.getByRole('columnheader', { name: 'Providers', exact: true }).waitFor();
  await region.getByRole('group', { name: 'Model table', exact: true }).getByText('Beta Fixture', { exact: true }).waitFor();
  const details = await modelDetails(page, model);
  await details.getByText('2 providers can serve this model. 2 are connected.', { exact: true }).waitFor();
  await details.getByText('$1.00 in · $4.00 out per 1M tokens').first().waitFor();
  await details.getByText('A request goes to the first provider in the order below for its API format. The next provider takes it when one fails.', { exact: true }).waitFor();
  for (const api of ['Chat Completions', 'Messages']) {
    await details.getByRole('region', { name: `${api} provider order`, exact: true }).getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  }
  await details.getByText(/^A follow-up turn retries the same provider before moving to the next\./u).waitFor();
  await details.getByText('x-tokedex-provider: alpha', { exact: true }).waitFor();

  await details.getByRole('button', { name: 'Change provider routing', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Provider routing', exact: true });
  for (const api of ['Chat Completions', 'Messages']) {
    const fieldset = editor.getByRole('group', { name: api, exact: true });
    await fieldset.getByRole('button', { name: `Move Beta Fixture up on ${api}`, exact: true }).click();
    await fieldset.getByText('Custom · set by an operator', { exact: true }).waitFor();
  }
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('dialog', { name: 'Model details', exact: true }).getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(edits.sort(), groups.map(({ groupId }) => [`/control/compiled/source-edits/${groupId}`, { routing: { providerOrder: ['beta', 'alpha'] } }]).sort(),
    'one edit per API of the model, in the order the editor set');

  await page.route('**/v1/models', (route) => route.fulfill({ json: { object: 'list', data: [CHAT, MESSAGES].map((dialect) => ({ id: model, client_dialect_id: dialect, provider_ids: ['alpha', 'beta'] })) } }));
  await page.getByRole('dialog', { name: 'Model details', exact: true }).getByRole('link', { name: 'Try it in the Playground', exact: true }).click();
  await page.waitForURL(/\/playground\/\?.*provider=alpha/u);
  // Every workspace is no place to call from: the same link, opened in one, drafts the pinned request there.
  if (userManagement) await page.goto(page.url().replace('ws=all', 'ws=ws_default'));
  const provider = page.locator('#pg-provider');
  await page.waitForFunction(() => document.querySelector('#pg-provider')?.value === 'alpha');
  // The model's providers come from /v1/models once the Playground has read it.
  await provider.locator('option[value="beta"]').waitFor({ state: 'attached' });
  assert.deepEqual(await provider.locator('option').allTextContents(), ['Any provider', 'alpha', 'beta']);
  await page.getByText('Sends x-tokedex-provider: alpha. Only alpha can answer.', { exact: true }).waitFor();
  await provider.selectOption('');
  await page.getByText(/^Any provider: the gateway picks one/u).waitFor();
});

test('a model\'s provider order shows per API with prices and who set it, and Reset to default clears only that API\'s order', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const model = 'fixture/ordered-model';
  // Chat Completions in an operator's order, Messages in the default; each API's members carry their own catalogue prices.
  const apis = [[CHAT, 'chat'], [MESSAGES, 'messages']];
  const groups = apis.map(([clientDialectId, api]) => ({
    groupId: `fixture-ordered-${api}`, publicModelId: model, clientDialectId, enabled: true, listed: true,
    addressable: true, available: true, gatewayStatus: 'routeable', providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'], routingStrategyId: 'routing.ordered.v1',
    ...(api === 'chat' ? { routingSetBy: 'operator', defaultProviderOrder: ['alpha', 'beta'], deploymentIds: ['fixture-beta-chat', 'fixture-alpha-chat'] }
      : { deploymentIds: ['fixture-alpha-messages', 'fixture-beta-messages'] }),
  }));
  const sources = groups.map(({ groupId, publicModelId, clientDialectId }) => ({ groupId, publicModelId, clientDialectId, enabled: true, listed: true }));
  await addressRoutes(page, {
    ...ADDRESS_VIEW, sources, addresses: sources.map(reviewedRow),
    intent: { sourceEdits: { 'fixture-ordered-chat': { routing: { providerOrder: ['beta'] } } }, addresses: {} }, serving: { memberOnly: [], unaddressed: [] },
  });
  const deployments = groups.flatMap((group, index) => [['alpha', 'Alpha Fixture', '1'], ['beta', 'Beta Fixture', '3']].map(([providerId, providerName, input]) => ({
    deploymentId: `fixture-${providerId}-${apis[index][1]}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    price: { currency: 'USD', per: '1M tokens', input: String(Number(input) + index), output: '8' },
    groups: [{ groupId: group.groupId, publicModelId: model, clientDialectId: group.clientDialectId, addressable: true }],
  })));
  await routeInventory(page, (route) => route.fulfill({ json: { data: groups, model_groups: [], deployments } }));
  const edits = [];
  await page.route('**/control/compiled/source-edits/*', (route) => {
    edits.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    return route.fulfill({ json: {} });
  });
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  const chat = details.getByRole('region', { name: 'Chat Completions provider order', exact: true });
  await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.deepEqual(await chat.locator('.models-provider-order-name').allTextContents(), [
    'Beta FixtureCatalogue list price: $3.00 in · $8.00 out per 1M tokens', 'Alpha FixtureCatalogue list price: $1.00 in · $8.00 out per 1M tokens',
  ]);
  const messages = details.getByRole('region', { name: 'Messages provider order', exact: true });
  await messages.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  assert.deepEqual(await messages.locator('.models-provider-order-name').allTextContents(), [
    'Alpha FixtureCatalogue list price: $2.00 in · $8.00 out per 1M tokens', 'Beta FixtureCatalogue list price: $4.00 in · $8.00 out per 1M tokens',
  ]);
  if (shots) await page.screenshot({ path: `${shots}/models-provider-order.png`, animations: 'disabled' });

  await details.getByRole('button', { name: 'Change provider routing', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Provider routing', exact: true });
  const save = editor.getByRole('button', { name: 'Save', exact: true });
  assert.equal(await save.isDisabled(), true, 'nothing to save before a change');
  const chatOrder = editor.getByRole('group', { name: 'Chat Completions', exact: true });
  await chatOrder.getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.equal(await editor.getByRole('button', { name: 'Reset Messages to default', exact: true }).isDisabled(), true, 'the default has nothing to reset');
  await chatOrder.getByRole('button', { name: 'Reset Chat Completions to default', exact: true }).click();
  await chatOrder.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  assert.deepEqual(await chatOrder.locator('.models-provider-order-name > span:first-child').allTextContents(), ['Alpha Fixture', 'Beta Fixture']);
  await save.click();
  await page.getByRole('dialog', { name: 'Model details', exact: true }).getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(edits, [['/control/compiled/source-edits/fixture-ordered-chat', { routing: null }]], 'only the API whose order changed is sent, and the default saves as no order');
});


/**
 * A model on Chat Completions and Messages, each on Alpha and Beta Fixture in
 * the default order, which the test's routes keep as the gateway would: a
 * saved order reorders that API's Group and marks it set by an operator, and
 * `{ routing: null }` puts it back on the default. `saved` starts an API with
 * an operator's order.
 */
async function providerOrderGateway(page, model, saved = {}) {
  await managementRoutes(page);
  const apis = [[CHAT, 'chat'], [MESSAGES, 'messages']];
  const defaultOrder = ['alpha', 'beta'];
  const slug = model.split('/').at(-1);
  const groupId = (api) => `fixture-${slug}-${api}`;
  const state = { orders: Object.fromEntries(Object.entries(saved).map(([api, order]) => [groupId(api), order])), edits: [] };
  const groupView = ([clientDialectId, api]) => {
    const order = state.orders[groupId(api)];
    return {
      groupId: groupId(api), publicModelId: model, clientDialectId, enabled: true, listed: true, addressable: true, available: true, gatewayStatus: 'routeable',
      providerIds: defaultOrder, readyProviderIds: defaultOrder, routingStrategyId: 'routing.ordered.v1',
      deploymentIds: (order ?? defaultOrder).map((providerId) => `fixture-${slug}-${providerId}-${api}`),
      ...(order ? { routingSetBy: 'operator', defaultProviderOrder: defaultOrder } : {}),
    };
  };
  const sources = apis.map(([clientDialectId, api]) => ({ groupId: groupId(api), publicModelId: model, clientDialectId, enabled: true, listed: true }));
  const view = () => ({
    ...ADDRESS_VIEW, sources, addresses: sources.map(reviewedRow),
    intent: { sourceEdits: Object.fromEntries(Object.entries(state.orders).map(([id, providerOrder]) => [id, { routing: { providerOrder } }])), addresses: {} },
    serving: { memberOnly: [], unaddressed: [] },
  });
  await addressRoutes(page, view());
  await page.route('**/control/compiled/addresses', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: view() }) : route.fallback()));
  const deployments = apis.flatMap(([clientDialectId, api]) => [['alpha', 'Alpha Fixture', '1'], ['beta', 'Beta Fixture', '3']].map(([providerId, providerName, input]) => ({
    deploymentId: `fixture-${slug}-${providerId}-${api}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    price: { currency: 'USD', per: '1M tokens', input, output: '8' },
    groups: [{ groupId: groupId(api), publicModelId: model, clientDialectId, addressable: true }],
  })));
  await routeInventory(page, (route) => route.fulfill({ json: { data: apis.map(groupView), model_groups: [], deployments } }));
  await page.route('**/control/compiled/source-edits/*', (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1));
    const body = route.request().postDataJSON();
    state.edits.push([id, body]);
    if (body.routing === null) delete state.orders[id];
    else state.orders[id] = body.routing.providerOrder;
    return route.fulfill({ json: {} });
  });
  return { state, groupId };
}

/** The provider names a list shows, in its order. */
const providerNames = (list) => list.locator('.models-provider-order-name > span:first-child').allTextContents();

/**
 * Drags a provider by its handle onto another row of its list. The row is
 * brought into view first, so nothing scrolls under the pressed mouse, and
 * the drag waits for the handle: handles move nothing while the page reads
 * the inventory.
 */
async function dragProvider(list, name, api, target) {
  const handle = list.getByRole('button', { name: `Drag ${name} on ${api}`, exact: true });
  await target.scrollIntoViewIfNeeded();
  await handle.click({ trial: true });
  await handle.dragTo(target);
}

/** One API's provider order in a model's details. */
const orderOf = (details, api) => details.getByRole('region', { name: `${api} provider order`, exact: true });

test('dragging a provider in a model\'s details reorders only that API, Save keeps it as an operator\'s order, and a reload shows it', async ({ t }) => {
  const page = await session(t);
  const model = 'fixture/dragged-model';
  const { state, groupId } = await providerOrderGateway(page, model);
  await page.goto(new URL('/models/?ws=all', base).href);
  let details = await modelDetails(page, model);
  const chat = orderOf(details, 'Chat Completions');
  const messages = orderOf(details, 'Messages');
  assert.deepEqual(await providerNames(chat), ['Alpha Fixture', 'Beta Fixture']);
  for (const [list, api] of [[chat, 'Chat Completions'], [messages, 'Messages']]) {
    for (const name of ['Alpha Fixture', 'Beta Fixture']) await list.getByRole('button', { name: `Drag ${name} on ${api}`, exact: true }).waitFor();
  }
  await dragProvider(chat, 'Beta Fixture', 'Chat Completions', chat.getByRole('listitem').first());
  await chat.getByText('Beta Fixture moved to position 1 of 2 on Chat Completions.', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(chat), ['Beta Fixture', 'Alpha Fixture']);
  await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(messages), ['Alpha Fixture', 'Beta Fixture'], 'the other API keeps its order');
  await messages.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  const unsaved = details.getByRole('group', { name: 'Unsaved provider order', exact: true });
  await unsaved.waitFor();
  assert.equal(await details.getByRole('button', { name: 'Change provider routing', exact: true }).count(), 0, 'Save or Cancel first');
  assert.deepEqual(state.edits, [], 'nothing is sent before Save');

  await unsaved.getByRole('button', { name: 'Save', exact: true }).click();
  await details.getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(state.edits, [[groupId('chat'), { routing: { providerOrder: ['beta', 'alpha'] } }]], 'one edit, for the API whose order changed');
  await details.getByRole('button', { name: 'Change provider routing', exact: true }).waitFor();
  assert.equal(await unsaved.count(), 0);
  await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();

  await page.reload();
  details = await modelDetails(page, model);
  await orderOf(details, 'Chat Completions').getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(orderOf(details, 'Chat Completions')), ['Beta Fixture', 'Alpha Fixture'], 'the saved order, read again');
  assert.deepEqual(await providerNames(orderOf(details, 'Messages')), ['Alpha Fixture', 'Beta Fixture']);
});

test('Cancel puts a provider order dragged in a model\'s details back as it was saved', async ({ t }) => {
  const page = await session(t);
  const model = 'fixture/cancelled-model';
  const { state } = await providerOrderGateway(page, model);
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  const messages = orderOf(details, 'Messages');
  await dragProvider(messages, 'Alpha Fixture', 'Messages', messages.getByRole('listitem').last());
  await messages.getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(messages), ['Beta Fixture', 'Alpha Fixture']);
  await details.getByRole('group', { name: 'Unsaved provider order', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click();
  await messages.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(messages), ['Alpha Fixture', 'Beta Fixture']);
  await details.getByRole('button', { name: 'Change provider routing', exact: true }).waitFor();
  assert.equal(await details.getByRole('group', { name: 'Unsaved provider order', exact: true }).count(), 0);
  assert.deepEqual(state.edits, []);
});

test('while a provider order dragged in a model\'s details saves, the model\'s other changes wait for it', async ({ t }) => {
  const page = await session(t);
  const model = 'fixture/held-model';
  const { state } = await providerOrderGateway(page, model);
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  await page.route('**/control/compiled/source-edits/*', async (route) => { await held; return route.fallback(); });
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  const chat = orderOf(details, 'Chat Completions');
  const changes = details.getByRole('button', { name: /^(Change routing|Rename) /u });
  const toggles = details.getByRole('checkbox');
  await changes.first().waitFor();
  assert.ok(await toggles.count() > 0, 'the details offer access toggles to hold');
  await dragProvider(chat, 'Beta Fixture', 'Chat Completions', chat.getByRole('listitem').first());
  await details.getByRole('group', { name: 'Unsaved provider order', exact: true }).getByRole('button', { name: 'Save', exact: true }).click();
  await details.getByRole('button', { name: 'Saving…', exact: true }).waitFor();
  for (const control of [...await changes.all(), ...await toggles.all()]) {
    assert.equal(await control.isDisabled(), true, `${await control.getAttribute('aria-label')} waits for the save`);
  }
  release();
  await details.getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.equal(state.edits.length, 1);
  for (const control of await changes.all()) await page.waitForFunction((button) => !button.disabled, await control.elementHandle());
});


test('the provider routing editor drags a provider by its handle as well as moving it with the arrows', async ({ t }) => {
  const page = await session(t);
  const model = 'fixture/edited-model';
  const { state, groupId } = await providerOrderGateway(page, model);
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  await details.getByRole('button', { name: 'Change provider routing', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Provider routing', exact: true });
  const chat = editor.getByRole('group', { name: 'Chat Completions', exact: true });
  await dragProvider(chat, 'Beta Fixture', 'Chat Completions', chat.getByRole('listitem').first());
  await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(chat), ['Beta Fixture', 'Alpha Fixture']);
  // The arrows still move a provider, and a drag back undoes it.
  const messages = editor.getByRole('group', { name: 'Messages', exact: true });
  await messages.getByRole('button', { name: 'Move Beta Fixture up on Messages', exact: true }).click();
  assert.deepEqual(await providerNames(messages), ['Beta Fixture', 'Alpha Fixture']);
  await dragProvider(messages, 'Beta Fixture', 'Messages', messages.getByRole('listitem').last());
  await messages.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(messages), ['Alpha Fixture', 'Beta Fixture']);
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('dialog', { name: 'Model details', exact: true }).getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(state.edits, [[groupId('chat'), { routing: { providerOrder: ['beta', 'alpha'] } }]], 'only the API whose order changed');
});

test('a provider moves from the keyboard on its handle in a model\'s details, each new position announced, and Escape puts it back', async ({ t }) => {
  const page = await session(t);
  const model = 'fixture/keyboard-model';
  const { state, groupId } = await providerOrderGateway(page, model);
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  const chat = orderOf(details, 'Chat Completions');
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
  const alpha = chat.getByRole('button', { name: 'Drag Alpha Fixture on Chat Completions', exact: true });
  // Its handles wait while the page reads the inventory.
  await alpha.click({ trial: true });
  await alpha.focus();
  await page.keyboard.press('Space');
  await chat.getByText('Picked up Alpha Fixture at position 1 of 2 on Chat Completions.', { exact: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  await chat.getByText('Alpha Fixture moved to position 2 of 2 on Chat Completions.', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(chat), ['Beta Fixture', 'Alpha Fixture']);
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Drag Alpha Fixture on Chat Completions');
  await page.keyboard.press('Enter');
  await chat.getByText('Alpha Fixture dropped at position 2 of 2 on Chat Completions.', { exact: true }).waitFor();
  await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();
  // Escape cancels a move on another API, and leaves the details open.
  const messages = orderOf(details, 'Messages');
  await messages.getByRole('button', { name: 'Drag Alpha Fixture on Messages', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await providerNames(messages), ['Beta Fixture', 'Alpha Fixture']);
  await page.keyboard.press('Escape');
  await messages.getByText('Move cancelled. Alpha Fixture is back at position 1 of 2 on Messages.', { exact: true }).waitFor();
  assert.deepEqual(await providerNames(messages), ['Alpha Fixture', 'Beta Fixture']);
  assert.equal(await details.isVisible(), true, 'Escape cancelled the move, not the details');
  // Tab to Save and press it: nothing here needed a mouse.
  const save = details.getByRole('group', { name: 'Unsaved provider order', exact: true }).getByRole('button', { name: 'Save', exact: true });
  for (let step = 0; step < 12 && (await focused()) !== 'Save'; step++) await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Save');
  await page.keyboard.press('Enter');
  await details.getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.equal(await save.count(), 0);
  assert.deepEqual(state.edits, [[groupId('chat'), { routing: { providerOrder: ['beta', 'alpha'] } }]]);
});

test('a gateway that keeps no address view shows a model\'s provider order with no drag handles', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const model = 'fixture/read-model';
  const groups = [[CHAT, 'chat'], [MESSAGES, 'messages']].map(([clientDialectId, api]) => ({
    groupId: `fixture-read-${api}`, publicModelId: model, clientDialectId, enabled: true, listed: true, addressable: true, available: true, gatewayStatus: 'routeable',
    providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'], routingStrategyId: 'routing.ordered.v1', deploymentIds: [`fixture-read-alpha-${api}`, `fixture-read-beta-${api}`],
  }));
  const deployments = groups.flatMap((group) => [['alpha', 'Alpha Fixture'], ['beta', 'Beta Fixture']].map(([providerId, providerName]) => ({
    deploymentId: `fixture-read-${providerId}-${group.groupId.split('-').at(-1)}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    groups: [{ groupId: group.groupId, publicModelId: model, clientDialectId: group.clientDialectId, addressable: true }],
  })));
  await routeInventory(page, (route) => route.fulfill({ json: { data: groups, model_groups: [], deployments } }));
  await page.goto(new URL('/models/?ws=all', base).href);
  const details = await modelDetails(page, model);
  const chat = orderOf(details, 'Chat Completions');
  assert.deepEqual(await providerNames(chat), ['Alpha Fixture', 'Beta Fixture']);
  assert.equal(await details.getByRole('button', { name: /^Drag / }).count(), 0, 'no handle to drag');
  assert.equal(await details.locator('[draggable="true"]').count(), 0);
  assert.equal(await details.getByRole('button', { name: 'Change provider routing', exact: true }).count(), 0);
});

test('a model\'s provider order offers to reset an API\'s order saved from when it had more providers, and keeps the other API\'s custom order', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const model = 'fixture/mixed-order-model';
  // Chat Completions on two providers in an operator's order; Messages down to one, keeping the order saved when it had two.
  const groups = [
    { groupId: 'fixture-mixed-chat', publicModelId: model, clientDialectId: CHAT, enabled: true, listed: true, addressable: true, available: true, gatewayStatus: 'routeable',
      providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'], routingStrategyId: 'routing.ordered.v1', routingSetBy: 'operator', defaultProviderOrder: ['alpha', 'beta'],
      deploymentIds: ['fixture-beta-chat', 'fixture-alpha-chat'] },
    { groupId: 'fixture-mixed-messages', publicModelId: model, clientDialectId: MESSAGES, enabled: true, listed: true, addressable: true, available: true, gatewayStatus: 'routeable',
      providerIds: ['gamma'], readyProviderIds: ['gamma'], routingStrategyId: 'routing.single.v1', deploymentIds: ['fixture-gamma-messages'] },
  ];
  const sources = groups.map(({ groupId, publicModelId, clientDialectId }) => ({ groupId, publicModelId, clientDialectId, enabled: true, listed: true }));
  const stale = { routing: { providerOrder: ['gamma', 'delta'] } };
  const view = {
    ...ADDRESS_VIEW, sources, addresses: sources.map(reviewedRow), serving: { memberOnly: [], unaddressed: [] },
    intent: { sourceEdits: { 'fixture-mixed-chat': { routing: { providerOrder: ['beta'] } }, 'fixture-mixed-messages': stale }, addresses: {} },
  };
  await addressRoutes(page, view);
  const deployment = (providerId, providerName, group) => ({
    deploymentId: `fixture-${providerId}-${group.groupId === 'fixture-mixed-chat' ? 'chat' : 'messages'}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    groups: [{ groupId: group.groupId, publicModelId: model, clientDialectId: group.clientDialectId, addressable: true }],
  });
  await routeInventory(page, (route) => route.fulfill({ json: { data: groups, model_groups: [], deployments: [
    deployment('alpha', 'Alpha Fixture', groups[0]), deployment('beta', 'Beta Fixture', groups[0]), deployment('gamma', 'Gamma Fixture', groups[1]),
  ] } }));
  // The gateway clears a reset order, so the details reread without it.
  const edits = [];
  await page.route('**/control/compiled/source-edits/*', (route) => {
    const groupId = new URL(route.request().url()).pathname.split('/').at(-1);
    const body = route.request().postDataJSON();
    edits.push([groupId, body]);
    if (body.routing === null) delete view.intent.sourceEdits[groupId];
    return route.fulfill({ json: {} });
  });
  const note = 'Messages has a provider order saved from when it had more providers. It would apply again if a provider returns.';
  const customChat = async (details) => {
    const chat = details.getByRole('region', { name: 'Chat Completions provider order', exact: true });
    await chat.getByText('Custom · set by an operator', { exact: true }).waitFor();
    assert.deepEqual(await chat.locator('.models-provider-order-name > span:first-child').allTextContents(), ['Beta Fixture', 'Alpha Fixture']);
  };
  await page.goto(new URL('/models/?ws=all', base).href);
  let details = await modelDetails(page, model);
  await customChat(details);
  await details.getByText(note, { exact: true }).waitFor();

  // In the editor, beside Chat Completions' order: the reset is sent on Save, and only for Messages.
  await details.getByRole('button', { name: 'Change provider routing', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Provider routing', exact: true });
  const messages = editor.getByRole('group', { name: 'Messages', exact: true });
  await messages.getByText(note, { exact: true }).waitFor();
  const save = editor.getByRole('button', { name: 'Save', exact: true });
  assert.equal(await save.isDisabled(), true, 'nothing to save before a reset');
  await messages.getByRole('button', { name: 'Reset Messages to default', exact: true }).click();
  await messages.getByText('The saved order is removed once you save.', { exact: true }).waitFor();
  await save.click();
  details = page.getByRole('dialog', { name: 'Model details', exact: true });
  await details.getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(edits, [['fixture-mixed-messages', { routing: null }]], 'only the Messages Group is reset; Chat Completions keeps its order');
  await details.getByText(note, { exact: true }).waitFor({ state: 'detached' });
  await customChat(details);

  // In the details: the same order, saved again, is reset at once.
  view.intent.sourceEdits['fixture-mixed-messages'] = stale;
  await page.reload();
  details = await modelDetails(page, model);
  await details.getByText(note, { exact: true }).waitFor();
  await details.getByRole('button', { name: 'Reset Messages to default', exact: true }).click();
  await details.getByText('Provider routing saved.', { exact: true }).waitFor();
  assert.deepEqual(edits.slice(1), [['fixture-mixed-messages', { routing: null }]], 'only the Messages Group is reset');
  await details.getByRole('button', { name: 'Reset Messages to default', exact: true }).waitFor({ state: 'detached' });
  await customChat(details);
  await details.getByRole('button', { name: 'Change provider routing', exact: true }).waitFor();
});

test('a read-only gateway keeps each route\'s enable toggle in model details and offers no address editing controls', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await routeInventory(page, (route) => route.fulfill({ json: { data: FIXTURE_SOURCES, model_groups: [] } }));
  await page.goto(new URL('/models/', base).href);
  const details = await modelDetails(page, 'fixture-sol');
  const routes = FIXTURE_SOURCES.filter((source) => source.publicModelId === 'fixture-sol');
  for (const { groupId } of routes) await details.getByRole('checkbox', { name: `Enable ${groupId}`, exact: true }).waitFor();
  assert.equal(await details.getByRole('checkbox', { name: /^Enable / }).count(), routes.length);
  assert.equal(await details.getByRole('checkbox', { name: /^List / }).count(), 0, 'no listing toggle without the address view');
  assert.equal(await details.getByRole('button', { name: /Change routing|Rename/ }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '+ Add model', exact: true }).count(), 0);
});


test('compiled address editing shows each id per client dialect and reviews a re-point before saving it', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  await page.goto(new URL('/models/', base).href);
  const ids = page.getByRole('region', { name: 'Models', exact: true });
  await ids.getByRole('button', { name: 'fixture-haiku', exact: true }).waitFor();
  assert.equal(await ids.locator('tbody tr').count(), 3, 'API formats share one public-model row');
  await modelRouteAction(page, 'fixture-haiku', MESSAGES);
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Requests for this model ID and API format go to the target you choose.', { exact: true }).waitFor();
  await dialog.getByLabel('Routes to').selectOption('sol-messages');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByText(`fixture-haiku on ${MESSAGES} stops reaching fixture-haiku and reaches fixture-sol.`).waitFor();
  await dialog.getByText('fixture-haiku (haiku-messages) will not be callable.').waitFor();
  await dialog.getByText(`fixture-haiku will mean different models on different client dialects: fixture-haiku on ${CHAT}, fixture-sol on ${MESSAGES}.`).waitFor();

  await deferRequests(page, '/control/compiled/addresses', 'PATCH');
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes: [
    { clientDialectId: MESSAGES, address: 'fixture-haiku', entry: { target: { sourceGroupId: 'sol-messages' }, replaces: 'haiku-messages' } },
  ] });
  await completeRequest(
    page,
    0,
    { error: { message: 'address "fixture-haiku" on anthropic.messages is held by reviewed Group "haiku-messages-v2"', type: 'invalid_request_error' } },
    400,
  );
  await dialog.getByRole('alert').filter({ hasText: 'is held by reviewed Group "haiku-messages-v2"' }).waitFor();
  assert.equal(await dialog.isVisible(), true, 'a refused edit keeps its review open');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('dialog', { name: 'Model details', exact: true }).getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: '+ Add model', exact: true }).click();
  assert.equal(await page.getByRole('dialog').getByRole('button', { name: /^Connect your own server/ }).count(), 0, 'the chooser respects the gateway custom-model capability');
});

const CAPABILITIES = {
  schema: 'compiled-admin-capabilities.v1', addresses: true, modelGroups: false, customModels: true,
  modelGroupStrategies: [], failureClasses: ['rate-limited'], clientDialects: [MESSAGES, CHAT],
  customModelPolicy: { allowPrivateNetworkOrigins: false, credentialSources: ['environment', 'custody'], credentialPrefix: 'AA_OPERATOR_KEY_', protocols: [CHAT, 'openai.responses', MESSAGES], messagesApiVersion: '2023-06-01' },
};
const CUSTOM_MODELS = { customModels: [
  { publicModelId: 'local-qwen', baseUrl: 'https://models.example.com/qwen-path', upstreamModelId: 'qwen2.5', protocol: CHAT, credential: { environment: 'AA_OPERATOR_KEY_LOCAL' }, listed: true },
  { publicModelId: 'clash', baseUrl: 'https://clash.example.com', upstreamModelId: 'm', protocol: CHAT, listed: true },
] };
const CUSTOM_STATUS = { customModels: [
  { publicModelId: 'local-qwen', status: 'serving' },
  { publicModelId: 'clash', status: 'disabled', problem: { code: 'reviewed_address_collision', message: 'publicModelId clash is served by a reviewed model or alias' } },
] };

async function fullGatewayRoutes(page, capabilities = CAPABILITIES) {
  await addressRoutes(page, ADDRESS_VIEW);
  await page.route('**/control/compiled/capabilities', (route) => route.fulfill({ json: capabilities }));
  await page.route('**/control/compiled/custom-models', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: CUSTOM_MODELS }) : route.fallback(),
  );
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: CUSTOM_STATUS }));
}

sessionShellTest('custom qualification opens in one click and keeps progress, results and unsupported guidance in place', async ({ t }) => {
  const page = await session(t, {}, { deviceScaleFactor: 2 });
  await page.setViewportSize({ width: 1440, height: 1080 });
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  let releaseWorkspaces;
  const workspaceGate = new Promise((resolve) => { releaseWorkspaces = resolve; });
  await page.route(/\/control\/v1\/workspaces\?status=active$/, async (route) => {
    await workspaceGate;
    await route.continue();
  });
  let model = { publicModelId: 'synthetic-endpoint', baseUrl: 'https://endpoint.example.test', upstreamModelId: 'synthetic-upstream', protocol: CHAT,
    credential: { provider: 'synthetic-east' }, price: { input: '2', output: '9' }, qualificationEstimateUsd: '0.032000000', revision: 'synthetic-revision', qualification: { status: 'pending' } };
  const pendingModel = model;
  const cancelled = [];
  await page.route('**/control/compiled/custom-models/synthetic-endpoint/qualification/cancel', async (route) => {
    cancelled.push(route.request().postDataJSON());
    model = pendingModel;
    await route.fulfill({ json: {} });
  });
  let unavailable;
  let authority = 'normal';
  let starting;
  let releaseStart;
  const startGate = new Promise((resolve) => { releaseStart = resolve; });
  const sent = [];
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ json: { customModels: [model], ...(unavailable ? { qualificationUnavailableReason: unavailable } : {}) } }));
  await routeCustomModelStatus(page, async (route) => {
    if (starting) await startGate;
    return route.fulfill(authority === 'unreadable' ? { status: 503, json: { error: { message: 'synthetic status unavailable' } } }
    : { json: { customModels: [{ publicModelId: model.publicModelId, status: authority === 'stale' ? 'disabled' : model.qualification.status === 'enabled' ? 'serving' : 'disabled',
      ...(authority === 'stale' ? { problem: { code: 'stale_qualification' } } : {}) }] } });
  });
  let finish;
  let transport = 'normal';
  let releasePost;
  let stepUpRefusals = 0;
  const pageErrors = [];
  page.on('pageerror', (error) => { pageErrors.push(error.message); });
  await page.route('**/control/compiled/custom-models/synthetic-endpoint/qualification', async (route) => {
    const mode = transport;
    if (mode === 'step-up') {
      stepUpRefusals++;
      await route.fulfill({ status: 403, json: { error: { code: 'reauthentication_required', message: 'confirm it is you' } } });
      return;
    }
    sent.push(route.request().postDataJSON());
    if (mode === 'unaccepted') { await route.abort('failed'); return; }
    if (sent.length === 1) { starting = true; await startGate; starting = false; }
    model = { ...model, qualification: { status: 'testing', runId: `run-${sent.length}` } };
    if (mode === 'dropped') await route.abort('failed');
    const success = await new Promise((resolve) => { finish = resolve; });
    model = { ...model, qualification: { ...model.qualification, status: success ? 'enabled' : 'failed', ...(success ? {} : { failure: mode === 'normal' ? 'protocol_mismatch' : 'upstream_auth', failedCheck: mode === 'normal' ? 'function_result' : 'history' }) } };
    if (mode === 'dropped') return;
    if (mode === 'hanging') {
      const staleReply = { ...model, qualification: { ...model.qualification, status: 'enabled' } };
      await new Promise((resolve) => { releasePost = resolve; });
      await route.fulfill({ json: staleReply }).catch((error) => { if (route.request().failure() === null) throw error; });
      return;
    }
    await route.fulfill(success ? { json: model } : { status: 400, json: { error: { message: 'qualification failed; the endpoint remains unavailable' } } });
  });
  await page.goto(new URL('/models/', base).href);
  const row = page.getByRole('row').filter({ hasText: 'synthetic-endpoint' });
  const qualify = row.getByRole('button', { name: /Pending qualification.*Qualify/ });
  await qualify.waitFor();
  if (shots) await page.screenshot({ path: `${shots}/qualification-list.png` });
  await qualify.click();
  const drawer = page.getByRole('dialog', { name: 'Qualify custom model', exact: true });
  await drawer.getByText('Loading…', { exact: true }).waitFor();
  assert.equal(await drawer.getByRole('button', { name: 'Approve and qualify', exact: true }).isDisabled(), true, 'loading workspaces cannot approve a run');
  assert.equal(await drawer.getByText(/Expected declared-price cost/).count(), 0, 'approval waits until the charged workspaces are known');
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-loading-workspaces.png` });
  model = { ...model, qualification: { status: 'testing', runId: 'run-while-loading' } };
  const cancelRunning = drawer.getByRole('button', { name: 'Cancel running qualification', exact: true });
  await cancelRunning.waitFor();
  assert.equal(await cancelRunning.isEnabled(), true, 'workspace discovery never blocks cancelling an existing run');
  assert.equal(await drawer.getByRole('button', { name: 'Approve and qualify', exact: true }).isDisabled(), true);
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-testing-loading-workspaces.png` });
  await cancelRunning.click();
  await drawer.getByText('Loading…', { exact: true }).waitFor();
  assert.deepEqual(cancelled, [{ runId: 'run-while-loading' }]);
  assert.equal(sent.length, 0, 'cancelling an existing run never approves a new run');
  releaseWorkspaces();
  await drawer.getByText(/Expected declared-price cost: up to USD 0.032000000/).waitFor();
  assert.equal(sent.length, 0, 'opening Qualify never spends');
  const approve = drawer.getByRole('button', { name: 'Approve and qualify', exact: true });
  assert.equal(await approve.isDisabled(), true);
  assert.equal(await drawer.getByLabel('Workspace charged for this run').inputValue(), 'ws_default', 'the sole workspace is selected without interaction');
  await drawer.getByLabel('Custom cap in USD', { exact: true }).fill('0.04');
  assert.equal(await approve.isDisabled(), true, 'a cap alone does not consent');
  await drawer.getByRole('checkbox').check();
  await drawer.getByLabel('Workspace charged for this run').selectOption('');
  assert.equal(await approve.isDisabled(), true, 'consent and cap cannot approve without a charged workspace');
  await drawer.getByText(/Choose one workspace to charge for this run before approving/).waitFor();
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-no-workspace.png` });
  await drawer.getByLabel('Workspace charged for this run').selectOption('ws_default');
  transport = 'step-up';
  await approve.click();
  const confirmation = page.getByRole('dialog', { name: "Confirm it's you", exact: true });
  await confirmation.waitFor();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await drawer.getByText(/Qualification was not started/).waitFor();
  assert.equal(await drawer.getByLabel('Custom cap in USD', { exact: true }).isDisabled(), false, 'confirmed pre-acceptance cancellation releases pending');
  assert.equal(await drawer.getByLabel('Custom cap in USD', { exact: true }).inputValue(), '');
  assert.equal(await drawer.getByRole('checkbox').isChecked(), false);
  assert.equal(await approve.isDisabled(), true, 'a cancelled confirmation requires fresh cap and consent');
  await page.waitForTimeout(1200);
  assert.equal(stepUpRefusals, 1, 'cancelling step-up never retries the qualification POST');
  assert.equal(sent.length, 0, 'step-up refusal never accepts a run');
  transport = 'normal';
  await drawer.getByLabel('Custom cap in USD', { exact: true }).fill('0.04');
  await drawer.getByRole('checkbox').check();
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-consent.png` });
  await approve.click();
  await drawer.getByText(/Qualification: Starting/).waitFor();
  await page.waitForTimeout(1200);
  assert.equal(await drawer.getByRole('alert').count(), 0, 'a delayed POST and pending first status do not show failure');
  assert.doesNotMatch(await drawer.innerText(), /Status unavailable|outcome unknown|couldn’t be completed/);
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-starting.png` });
  releaseStart();
  await page.waitForFunction(() => document.body.textContent.includes('Qualification: Testing'));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { revision: 'synthetic-revision', workspaceId: 'ws_default', capUsd: '0.04', consent: true });
  await drawer.getByRole('button', { name: 'Cancel running qualification', exact: true }).waitFor();
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-progress.png` });
  finish(true);
  await drawer.getByText('Passed. This exact revision is enabled. Workspace and API-key restrictions still apply.', { exact: true }).waitFor();
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-passed.png` });
  await drawer.getByLabel('Custom cap in USD', { exact: true }).fill('0.05');
  await drawer.getByRole('checkbox').check();
  await approve.click();
  await page.waitForFunction(() => document.body.textContent.includes('Qualification: Testing'));
  assert.equal(sent.length, 2);
  finish(false);
  await drawer.getByText(/protocol_mismatch · function_result/).waitFor();
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-failed.png` });
  for (const mode of ['dropped', 'hanging']) {
    transport = mode;
    await drawer.getByRole('radio', { name: 'USD 0.10', exact: true }).check();
    await drawer.getByRole('checkbox').check();
    await approve.click();
    await drawer.getByRole('button', { name: 'Cancel running qualification', exact: true }).waitFor();
    await drawer.getByText(/Qualification: Testing/).waitFor();
    const before = sent.length;
    const obsoleteTransport = mode === 'hanging' ? page.waitForEvent('requestfailed', {
      predicate: (request) => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/qualification'),
    }) : undefined;
    finish(false);
    await drawer.getByText(/upstream_auth · history/).waitFor();
    assert.equal(await drawer.getByLabel('Custom cap in USD', { exact: true }).isDisabled(), false, 'terminal passive evidence releases a hanging or dropped submission');
    assert.equal(await drawer.getByText(/Failed to fetch|Run outcome unknown/).count(), 0, 'transport errors do not survive authoritative recovery');
    assert.equal(await approve.isDisabled(), true, 'recovery clears old cap and consent');
    assert.equal(sent.length, before, 'passive recovery never starts another run');
    if (mode === 'hanging') {
      const aborted = await obsoleteTransport;
      assert.match(aborted.failure().errorText, /ABORTED|CANCELLED/i, 'terminal reconciliation aborts the obsolete POST transport');
      model = { ...model, revision: 'synthetic-newer-revision', qualification: { status: 'failed', runId: 'synthetic-newer-run', failure: 'cap_exceeded' } };
      await drawer.getByText(/cap_exceeded:/).waitFor();
      releasePost();
      // A further passive poll and the old successful POST must both preserve the newer failure.
      await page.waitForTimeout(1200);
      await drawer.getByText(/cap_exceeded:/).waitFor();
      assert.equal(await drawer.getByText(/Passed. This exact revision is enabled/).count(), 0);
    }
    if (shots) await drawer.screenshot({ path: `${shots}/qualification-${mode}-recovered.png` });
  }
  transport = 'normal';
  await page.evaluate(() => {
    window.falseEnabled = false;
    new MutationObserver(() => { window.falseEnabled ||= document.body.textContent.includes('Passed. This exact revision is enabled.'); }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  for (const mode of ['stale', 'unreadable']) {
    await drawer.getByLabel('Custom cap in USD', { exact: true }).fill('0.05');
    await drawer.getByRole('checkbox').check();
    await approve.click();
    await drawer.getByRole('button', { name: 'Cancel running qualification', exact: true }).waitFor();
    authority = mode;
    finish(true);
    await drawer.getByText(mode === 'stale' ? 'Qualification: Requalification required' : /Cannot refresh qualification status/).waitFor();
    assert.equal(await page.evaluate(() => window.falseEnabled), false, 'successful POST evidence never substitutes for authoritative serving status');
    if (shots) await drawer.screenshot({ path: `${shots}/qualification-${mode}.png` });
  }
  authority = 'normal';
  unavailable = 'This gateway cannot safely account for qualification spending. Use a single-writer gateway with authoritative local accounting, or configure Postgres for configuration, access and spend together. An interactive administrator session is required.';
  await drawer.getByText(/Qualification unavailable: new runs are disabled. This gateway cannot safely account/).waitFor();
  assert.equal(await approve.isDisabled(), true);
  assert.equal(sent.length, 6, 'polls never retry spending');
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-unavailable.png` });
  unavailable = undefined;
  await drawer.getByText(/Qualification unavailable: new runs are disabled/).waitFor({ state: 'hidden' });
  transport = 'unaccepted';
  await drawer.getByRole('radio', { name: 'USD 0.10', exact: true }).check();
  await drawer.getByRole('checkbox').check();
  await approve.click();
  await drawer.getByText(/A missing accepted run is not evidence that retrying is safe/).waitFor();
  await page.waitForTimeout(1200);
  assert.equal(await drawer.count(), 1, JSON.stringify({ message: 'unknown acceptance must keep its drawer mounted', url: page.url(),
    dialogs: await page.getByRole('dialog').allTextContents(), alerts: await page.getByRole('alert').allTextContents(), pageErrors }));
  assert.equal(await drawer.getByRole('button', { name: 'Starting…', exact: true }).isDisabled(), true, 'an unchanged old status cannot settle a POST that may not have been accepted');
  assert.equal(sent.length, 7, 'unknown acceptance never approves a retry');
  assert.deepEqual(sent.map((body) => body.capUsd), ['0.04', '0.05', '0.10', '0.10', '0.05', '0.05', '0.10'], 'every approved run stays within the product cap, including transport recovery and unknown acceptance');
  if (shots) await drawer.screenshot({ path: `${shots}/qualification-unknown-acceptance.png` });
});

sessionShellTest('calls served with no price are flagged in Alerts until a price covers them, and priced from Pricing in the days they were made', async ({ t }) => {
  const page = await session(t);
  const usage = (input, output, cached = 0) => ({ inputTokens: input, outputTokens: output, cachedInputTokens: cached, cacheCreationInputTokens: 0, reasoningOutputTokens: 0 });
  const unpriced = { object: 'list', retentionDays: 400, data: [
    { provider: 'acme', model: 'acme/beta-1', models: ['team/beta'], deploymentIds: ['operator-team-beta'], calls: 12, estimatedCalls: 2,
      usage: { ...usage(3_000_000, 1_000_000, 1_000_000), cacheCreationInputTokens: 500_000, cacheCreationLongInputTokens: 200_000 },
      firstSeenAt: '2026-11-02T10:00:00.000Z', lastSeenAt: '2026-11-30T10:00:00.000Z', price: null },
    { provider: 'acme', model: 'alpha-1', models: ['team/alpha'], deploymentIds: ['operator-team-alpha'], calls: 3, estimatedCalls: 0, usage: usage(30, 10),
      firstSeenAt: '2026-11-20T10:00:00.000Z', lastSeenAt: '2026-11-21T10:00:00.000Z', price: { source: 'override', version: 'override:x', price: { input: '1', output: '2' }, free: false } },
  ] };
  const overrides = [];
  // Once its price is saved with its earlier calls, the gateway lists the model no more.
  await page.route('**/control/v1/pricing/unpriced', (route) => route.fulfill({ json: overrides.length === 0 ? unpriced : { ...unpriced, data: unpriced.data.slice(1) } }));
  await page.route('**/control/v1/pricing/overrides', (route) => {
    overrides.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: {
      object: 'price_override', id: 'acme:acme/beta-1', provider: 'acme', model: 'acme/beta-1', price: { input: '1', output: '2', cachedInput: '0.1', cacheWrite: '10', cacheWriteLong: '100' }, free: false, note: null, updatedAt: '2026-12-01T00:00:00.000Z',
      repriced: { calls: 12, estimatedCalls: 2, unpricedCalls: 0, cost: { amount: '26.600000', currency: 'USD' }, workspaceIds: ['ws_default'] },
    } });
  });
  const repriced = [];
  await page.route('**/control/v1/pricing/unpriced/reprice', (route) => {
    const body = route.request().postDataJSON();
    repriced.push(body);
    return route.fulfill({ json: { object: 'unpriced_reprice', provider: body.provider, model: body.model, dryRun: body.dryRun === true, calls: 3, estimatedCalls: 0, unpricedCalls: 0, cost: { amount: '1.500000', currency: 'USD' }, workspaceIds: ['ws_default'] } });
  });

  await page.goto(new URL('/alerts/', base).href);
  const notices = page.getByRole('region', { name: 'Models that need a price' });
  await notices.getByText('on acme has served 12 calls with no price since Nov 2, 2026', { exact: false }).waitFor();
  assert.equal(await notices.getByText('team/alpha').count(), 0, 'a model a price covers needs none');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /1 model serving calls with no price/ }).waitFor();

  await notices.getByRole('link', { name: 'Set price', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Price for acme/beta-1' });
  await drawer.waitFor();
  const also = drawer.getByLabel('Also price the 12 earlier calls with no price');
  assert.equal(await also.isChecked(), true, 'a price set from here charges the calls it was set for');
  await drawer.getByLabel('Input ($ per 1M tokens)').fill('1');
  await drawer.getByLabel('Output ($ per 1M tokens)').fill('2');
  await drawer.getByText('about $5.00 at these rates', { exact: false }).waitFor();
  // A cache-read rate prices the cached input apart; one that is not a rate holds the save back.
  const cachedInput = drawer.getByLabel('Cache read ($ per 1M tokens)');
  await cachedInput.fill('ten cents');
  assert.equal(await drawer.getByRole('button', { name: 'Save price', exact: true }).isDisabled(), true);
  await cachedInput.fill('0.1');
  await drawer.getByText('about $4.10 at these rates', { exact: false }).waitFor();
  await drawer.getByLabel('Cache write ($ per 1M tokens)').fill('10');
  await drawer.getByText('about $8.60 at these rates', { exact: false }).waitFor();
  await drawer.getByLabel('Cache write, 1 hour ($ per 1M tokens)').fill('100');
  await drawer.getByText('about $26.60 at these rates', { exact: false }).waitFor();
  await drawer.getByText('2 had no usage report and are priced from an estimate.', { exact: false }).waitFor();
  await drawer.getByRole('button', { name: 'Save price', exact: true }).click();
  await page.getByText('Priced 12 earlier calls, adding $26.60 to spend in the days they were made. 2 had no usage report and were priced from an estimate.', { exact: true }).waitFor();
  assert.deepEqual(overrides, [{ provider: 'acme', model: 'acme/beta-1', price: { input: '1', output: '2', cachedInput: '0.1', cacheWrite: '10', cacheWriteLong: '100' }, applyToUnpriced: true }]);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await page.waitForFunction(() => ![...document.querySelectorAll('nav a')].some((link) => /serving calls with no price/.test(link.getAttribute('title') ?? link.getAttribute('aria-label') ?? link.textContent ?? '')));
  assert.equal(await nav.getByRole('link', { name: /serving calls with no price/ }).count(), 0, 'the badge drops a model once a price covers it, without waiting for its next read');

  const table = page.getByRole('table', { name: 'Calls with no price' });
  const covered = table.locator('tbody tr').filter({ hasText: 'team/alpha' });
  await covered.waitFor();
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'team/beta' }).count(), 0, 'a model whose calls were priced leaves the list');
  assert.equal(await covered.getByText('alpha-1', { exact: true }).count(), 1, 'a gateway model name shows its provider model ID beneath');
  await covered.getByRole('button', { name: 'Price these calls', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Price the earlier calls of team/alpha?' });
  await confirm.getByText('3 calls team/alpha served with no price are charged at the price that covers it now: $1.50, in the days they were made.', { exact: false }).waitFor();
  assert.deepEqual(repriced, [{ provider: 'acme', model: 'alpha-1', dryRun: true }], 'the dialog says what it charges before anything is priced');
  await confirm.getByRole('button', { name: 'Price calls', exact: true }).click();
  await page.getByText('Priced 3 earlier calls, adding $1.50 to spend in the days they were made.', { exact: true }).waitFor();
  assert.deepEqual(repriced.at(-1), { provider: 'acme', model: 'alpha-1' });
});

sessionShellTest('endpoint prices edit only their own custom declaration, never a sibling provider/model override', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  const declarations = ['endpoint-first', 'endpoint-second'].map((publicModelId, index) => ({
    publicModelId, baseUrl: `https://endpoint-${index}.example.test`, upstreamModelId: 'same-upstream', protocol: CHAT,
    price: { input: '2', output: '9' }, revision: `synthetic-revision-${index}`, listed: true, qualification: { status: 'pending' },
  }));
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ json: { customModels: declarations } }));
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: { customModels: declarations.map((model) => ({ publicModelId: model.publicModelId, status: 'disabled' })) } }));
  await page.route('**/control/v1/pricing', (route) => route.fulfill({ json: {
    coverage: { deployments: 3, priced: 3, unpriced: [] }, month: {},
    data: [...declarations.map((_, index) => ({ deploymentId: `endpoint-${index}`, provider: 'operator', model: 'same-upstream', source: 'deployment',
      price: { input: '2', output: '9' }, free: false, override: { id: 'sibling-wide-override', free: false, note: null } })),
      { deploymentId: 'reviewed', provider: 'reviewed', model: 'reviewed-upstream', source: 'catalogue', price: { input: '1', output: '3' }, free: false, override: null }],
    models: declarations.map((model, index) => ({ id: model.publicModelId, kind: 'custom', deploymentIds: [`endpoint-${index}`] })),
  } }));
  const overrides = [];
  await page.route('**/control/v1/pricing/overrides**', (route) => {
    overrides.push(route.request().method());
    return route.fulfill({ status: 400, json: { error: { message: 'unexpected sibling override' } } });
  });
  await page.goto(new URL('/pricing/', base).href);
  const table = page.getByRole('table', { name: 'Model prices' });
  await table.getByText('Endpoint price', { exact: true }).first().waitFor();
  // The actions column appears once the reader's pricing permission is read, after the rows: count only then.
  await table.getByRole('button', { name: 'Set price', exact: true }).first().waitFor();
  const endpoints = table.locator('tbody tr').filter({ hasText: 'same-upstream' });
  assert.equal(await endpoints.count(), 2);
  assert.equal(await endpoints.getByRole('button', { name: /Set price|Mark as free|Use the default/ }).count(), 0);
  assert.equal(await table.getByRole('button', { name: 'Set price', exact: true }).count(), 1, 'reviewed overrides keep their ordinary action');
  await endpoints.first().getByRole('link', { name: 'Edit endpoint price', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Edit server model', exact: true });
  await drawer.waitFor();
  assert.equal(await drawer.getByLabel('Public model ID').inputValue(), 'endpoint-first');
  await drawer.getByText(/a base URL is stored \(hidden\)/i).waitFor();
  assert.equal(await drawer.getByLabel('Base URL').inputValue(), '', 'private URL is not reconstructed from its origin');
  await drawer.getByLabel('Base URL').fill('https://endpoint-0.example.test');
  await drawer.getByLabel('Output USD per million tokens', { exact: true }).fill('11');
  await deferRequests(page, '/control/compiled/custom-models/endpoint-first', 'PUT');
  await drawer.getByRole('button', { name: 'Save pending changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const submitted = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.equal(submitted.declaration.publicModelId, 'endpoint-first');
  assert.deepEqual(submitted.declaration.price, { input: '2', output: '11' });
  assert.deepEqual(declarations[1].price, { input: '2', output: '9' });
  assert.deepEqual(overrides, []);
  await completeRequest(page, 0, { error: { message: 'synthetic pending edit refusal' } }, 400);
});

test('a full gateway lists custom models as unreviewed, with status, and refuses a bad declaration in the drawer', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  const served = await modelDetails(page, 'local-qwen');
  await served.getByText('Custom · not catalogue-reviewed', { exact: true }).waitFor();
  await served.getByText('https://models.example.com', { exact: true }).first().waitFor();
  await served.getByText('AA_OPERATOR_KEY_LOCAL (environment)', { exact: true }).waitFor();
  assert.equal(await served.getByText('qwen-path', { exact: true }).count(), 0, 'details show the origin, not a private URL path');
  await served.getByRole('button', { name: 'Done', exact: true }).click();
  const clash = await modelDetails(page, 'clash');
  // The catalogue serves this id now: the drawer says so, and what to do.
  await clash.getByText('Replaced by the catalogue', { exact: true }).first().waitFor();
  await clash.getByText('requests reach the catalogue model, and this custom model is off', { exact: false }).first().waitFor();
  await clash.getByRole('button', { name: 'Done', exact: true }).click();
  await addModel(page, 'Connect your own server');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Saving makes no upstream calls and does not enable the endpoint. After qualification, create an API key with Only the models I choose and select its public ID. Model and provider restrictions still apply.', { exact: true }).waitFor();
  if (shots) await dialog.screenshot({ path: `${shots}/custom-model-key-access.png`, animations: 'disabled' });
  await dialog.getByLabel('Public model ID').fill('my-model');
  await dialog.getByLabel('Native protocol').selectOption(CHAT);
  await dialog.getByLabel('Base URL').fill('http://10.0.0.5:8000');
  await dialog.getByLabel('Upstream model id').fill('m');
  await dialog.getByRole('combobox', { name: /Credential/ }).selectOption('environment');
  await dialog.getByLabel('Credential name').fill('OPENAI_API_KEY');
  await deferRequests(page, '/control/compiled/custom-models', 'POST');
  const connect = dialog.getByRole('button', { name: 'Connect server', exact: true });
  const pricing = dialog.locator('select[name=priceMode]');
  await connect.click();
  assert.equal(await pricing.evaluate((control) => control.validity.valueMissing), true);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0, 'the server needs an explicit pricing choice');
  await pricing.selectOption('free');
  await connect.click();
  await dialog.getByRole('alert').filter({ hasText: 'must start with AA_OPERATOR_KEY_' }).waitFor();
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0, 'the name rule holds before any request');

  await dialog.getByLabel('Credential name').fill('AA_OPERATOR_KEY_MINE');
  await connect.click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), {
    publicModelId: 'my-model', baseUrl: 'http://10.0.0.5:8000', upstreamModelId: 'm', protocol: CHAT, price: { free: true }, credential: { environment: 'AA_OPERATOR_KEY_MINE' }, listed: true,
  });
  await completeRequest(page, 0, { error: {
    message: 'custom models refused: my-model: private address not allowed', type: 'invalid_request_error', code: 'invalid_custom_models',
    problems: [{ index: 2, publicModelId: 'my-model', code: 'origin_not_allowed', message: 'private address not allowed' }],
  } }, 400);
  await dialog.getByRole('alert').filter({ hasText: 'custom models refused: my-model: private address not allowed' }).waitFor();
});

sessionShellTest('Models hides custom endpoint creation when credential declarations are forbidden', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  let statusReads = 0;
  await routeCustomModelStatus(page, (route) => { statusReads++; return route.fulfill({ json: CUSTOM_STATUS }); });
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ status: 403, json: { error: { message: 'credential declarations forbidden' } } }));
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('region', { name: 'Models', exact: true }).getByRole('button', { name: 'fixture-sol', exact: true }).waitFor();
  await page.getByRole('button', { name: '+ Add model', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Add model', exact: true });
  await chooser.getByRole('button', { name: /^Create a model alias/ }).waitFor();
  assert.equal(await chooser.getByRole('button', { name: /^Connect your own server/ }).count(), 0);
  assert.equal(statusReads, 0, 'forbidden declarations do not trigger custom status reads');
});

test('custom model deletion shows its impact before sending a request', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  const details = await modelDetails(page, 'local-qwen');
  await deferRequests(page, '/control/compiled/custom-models/local-qwen', 'DELETE');
  await details.getByRole('button', { name: 'Delete custom model', exact: true }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Delete custom model?', exact: true });
  await confirmation.getByText('will no longer be able to call this custom endpoint', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await details.getByRole('button', { name: 'Delete custom model', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Delete custom model', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
});

test('a provider model needs a price to be added and earlier declarations can still take a price later', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  const providers = [
    { providerId: 'synthetic-chat', label: 'Synthetic Chat', protocols: [CHAT], workspaceDependent: false },
    { providerId: 'synthetic-both', label: 'Synthetic Both', protocols: [CHAT, MESSAGES], workspaceDependent: false },
    { providerId: 'synthetic-signed', label: 'Synthetic Signed', protocols: [], workspaceDependent: false,
      unavailableReason: "A custom model can't use Synthetic Signed yet: it needs per-account settings, such as a resource name or region." },
    { providerId: 'synthetic-unkeyed', label: 'Synthetic Unkeyed', protocols: [CHAT], workspaceDependent: false,
      unavailableReason: 'No Synthetic Unkeyed key is connected; add one on Providers first.' },
  ];
  let models = [];
  await page.route('**/control/compiled/custom-model-providers', (route) => route.fulfill({ json: { providers } }));
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ json: { customModels: models } }));
  await routeInventory(page, (route) => {
    const providerOrder = models.map((model) => model.provider);
    return route.fulfill({ json: { data: [], model_groups: [], unreviewed_routes: models.length < 2 ? [] : [CHAT, 'openai.responses', MESSAGES].map((clientDialectId, index) => ({
      groupId: `fixture-custom-route-${index}`, publicModelId: 'team/next', clientDialectId, providerOrder,
      defaultProviderOrder: providerOrder, listed: models[0].listed, available: true, readyProviderIds: providerOrder,
    })) } });
  });
  await page.route('**/control/v1/budgets', (route) => route.fulfill({ json: { object: 'list', data: [
    { id: 'bud_org', target: { kind: 'org' }, window: 'month', limit: '100.00', unknownPrice: 'block', onLimit: 'refuse' },
    { id: 'bud_allow', target: { kind: 'org' }, window: 'day', limit: '10.00', unknownPrice: 'allow', onLimit: 'refuse' },
    // Scoped to another model, so it never covers this one's calls.
    { id: 'bud_other', target: { kind: 'model', id: 'other/model' }, window: 'day', limit: '10.00', unknownPrice: 'block', onLimit: 'refuse' },
  ] } }));
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: { customModels: models.map((model) => ({ publicModelId: model.publicModelId, provider: model.provider, status: 'serving' })) } }));
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Models');
  await page.getByRole('button', { name: '+ Add model', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Add model', exact: true });
  // A gateway without routers offers no router; the provider choice comes first either way.
  assert.deepEqual((await chooser.getByRole('button').filter({ has: page.locator('strong') }).locator('strong').allInnerTexts()),
    ['Add a model from a provider', 'Connect your own server', 'Create a model alias']);
  if (shots) await chooser.screenshot({ path: `${shots}/add-model-chooser.png`, animations: 'disabled' });
  await chooser.getByRole('button', { name: /^Add a model from a provider/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a model from a provider', exact: true });
  const picker = dialog.locator('select[name=provider]');
  await picker.locator('option').filter({ hasText: 'Synthetic Chat' }).waitFor({ state: 'attached' });
  assert.equal(await picker.locator('option').filter({ hasText: 'Synthetic Signed' }).evaluate((option) => option.disabled), true);
  assert.equal(await picker.locator('option').filter({ hasText: 'Synthetic Unkeyed' }).evaluate((option) => option.disabled), true);
  await dialog.getByText('Why some providers are unavailable', { exact: true }).click();
  await dialog.getByText('it needs per-account settings, such as a resource name or region', { exact: false }).waitFor();
  await picker.selectOption('synthetic-both');
  await dialog.locator('select[name=protocol]').selectOption(MESSAGES);
  assert.equal(await dialog.getByLabel('Maximum output tokens').count(), 0);
  await picker.selectOption('synthetic-chat');
  assert.equal(await dialog.locator('select[name=protocol]').count(), 0, 'a provider with one API asks for none');
  await dialog.getByLabel('Provider model ID').fill('accounts/synthetic/models/next');
  await dialog.getByLabel('Gateway model ID').fill('team/next');
  await dialog.getByLabel('Images').check();
  if (shots) await dialog.screenshot({ path: `${shots}/add-model-from-provider.png`, animations: 'disabled' });
  async function assertRequiredPricing(drawer, submit) {
    const pricing = drawer.locator('select[name=priceMode]');
    await pricing.waitFor({ state: 'visible' });
    assert.equal(await pricing.inputValue(), '');
    assert.deepEqual(await pricing.locator('option').evaluateAll((options) => options.map((option) => [option.textContent, option.disabled])),
      [['Choose pricing', true], ['Input and output rates', false], ['Free', false]]);
    await submit.click();
    assert.equal(await pricing.evaluate((control) => control.validity.valueMissing), true);
    assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
    return pricing;
  }
  await deferRequests(page, '/control/compiled/custom-models', 'POST');
  const add = dialog.getByRole('button', { name: 'Add model', exact: true });
  const pricing = await assertRequiredPricing(dialog, add);
  await pricing.selectOption('rates');
  await dialog.getByLabel('Input USD per million tokens').fill('0.50');
  await add.click();
  assert.equal(await dialog.getByLabel('Output USD per million tokens').evaluate((control) => control.validity.valueMissing), true);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await dialog.getByLabel('Output USD per million tokens').fill('2.00');
  await add.click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const submitted = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(submitted, { publicModelId: 'team/next', provider: 'synthetic-chat', upstreamModelId: 'accounts/synthetic/models/next', protocol: CHAT, inputs: ['image'], price: { input: '0.50', output: '2.00' } });
  models = [{ ...submitted, listed: true, baseUrl: 'https://synthetic.example.test', revision: 'synthetic-hosted-revision' }];
  await completeRequest(page, 0, models[0], 201);
  const details = await modelDetails(page, 'team/next');
  await details.getByText('Model from a provider', { exact: true }).waitFor();
  await details.getByText('accounts/synthetic/models/next', { exact: true }).first().waitFor();
  // Clients reach it on every API, the others translated to its own.
  await details.getByText('Any of the three. Calls on Responses and Messages are translated to Chat Completions, dropping what it cannot carry.', { exact: true }).waitFor();
  await details.getByText('USD 0.50 input / 2.00 output per million tokens', { exact: true }).waitFor();
  assert.equal(await details.getByRole('button', { name: /Qualify/ }).count(), 0, 'a model from a provider serves without a test');
  if (shots) await details.screenshot({ path: `${shots}/provider-model-details.png`, animations: 'disabled' });
  // Reload a declaration saved before registration required a price.
  const { price: _price, ...unpriced } = submitted;
  models = [{ ...unpriced, listed: true, baseUrl: 'https://synthetic.example.test', revision: 'synthetic-legacy-revision' }];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.unroute('**/control/compiled/custom-model-providers');
  await page.route('**/control/compiled/custom-model-providers', async (route) => { await held; await route.fulfill({ json: { providers } }); });
  await page.goto(new URL('/models/', base).href);
  const legacyDetails = await modelDetails(page, 'team/next');
  await legacyDetails.getByText('None of its own. Unless a price override covers its provider model ID', { exact: false }).waitFor();
  await legacyDetails.getByRole('button', { name: 'Set price', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit model from a provider', exact: true });
  await edit.locator('select[name=provider] option').filter({ hasText: 'Loading providers…' }).waitFor({ state: 'attached' });
  assert.equal(await edit.locator('select[name=provider]').inputValue(), 'synthetic-chat');
  assert.equal(await edit.getByRole('button', { name: 'Save changes', exact: true }).isDisabled(), true);
  release();
  await edit.locator('select[name=provider] option').filter({ hasText: 'Synthetic Both' }).waitFor({ state: 'attached' });
  await edit.getByText('A budget that covers some or all of its calls refuses calls with no price', { exact: false }).waitFor();
  assert.equal(await edit.locator('select[name=priceMode]').inputValue(), '');
  await deferRequests(page, '/control/compiled/custom-models/team%2Fnext', 'PUT');
  await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { revision: 'synthetic-legacy-revision', declaration: unpriced });
  await completeRequest(page, 0, models[0]);
  const sharedDetails = page.getByRole('dialog', { name: 'Model details', exact: true });
  await sharedDetails.getByRole('button', { name: 'Set price', exact: true }).click();
  await edit.locator('select[name=priceMode]').selectOption('rates');
  await edit.getByLabel('Input USD per million tokens').fill('0.60');
  await edit.getByLabel('Output USD per million tokens').fill('2.50');
  assert.equal(await edit.getByText('A budget that covers some or all of its calls refuses calls with no price', { exact: false }).count(), 0, 'a priced model meets no unpriced refusal');
  await deferRequests(page, '/control/compiled/custom-models/team%2Fnext', 'PUT');
  await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const replacement = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.equal(replacement.revision, 'synthetic-legacy-revision');
  assert.deepEqual(replacement.declaration, { ...unpriced, price: { input: '0.60', output: '2.50' } });
  models = [{ ...models[0], ...replacement.declaration, revision: 'synthetic-priced-revision' }];
  await completeRequest(page, 0, models[0]);
  await sharedDetails.getByText('USD 0.60 input / 2.50 output per million tokens', { exact: true }).waitFor();
  await sharedDetails.getByRole('button', { name: 'Edit model', exact: true }).click();
  const pricedEdit = edit.locator('select[name=priceMode]');
  assert.equal(await pricedEdit.inputValue(), 'rates');
  assert.equal(await pricedEdit.locator('option[value=""]').evaluate((option) => option.disabled), true);
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await sharedDetails.getByRole('button', { name: 'Add provider', exact: true }).click();
  const addProvider = page.getByRole('dialog', { name: 'Add a provider', exact: true });
  const second = addProvider.locator('select[name=provider]');
  await second.locator('option[value=synthetic-both]').waitFor({ state: 'attached' });
  assert.equal(await second.locator('option[value=synthetic-chat]').evaluate((option) => option.disabled), true);
  await second.selectOption('synthetic-both');
  await addProvider.locator('select[name=protocol]').selectOption(MESSAGES);
  assert.equal(await addProvider.getByLabel('Maximum output tokens').count(), 0);
  await addProvider.getByLabel('Provider model ID').fill('accounts/synthetic/models/backup');
  assert.equal(await addProvider.getByLabel('Gateway model ID').inputValue(), 'team/next');
  await deferRequests(page, '/control/compiled/custom-models', 'POST');
  const addMember = addProvider.getByRole('button', { name: 'Add provider', exact: true });
  const memberPricing = await assertRequiredPricing(addProvider, addMember);
  await memberPricing.selectOption('free');
  await addMember.click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const added = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(added, { publicModelId: 'team/next', provider: 'synthetic-both', upstreamModelId: 'accounts/synthetic/models/backup', protocol: MESSAGES, price: { free: true } });
  models = [...models, { ...added, listed: true, baseUrl: 'https://backup.example.test', revision: 'synthetic-backup-revision' }];
  await completeRequest(page, 0, models[1], 201);
  await sharedDetails.getByText('accounts/synthetic/models/backup', { exact: true }).waitFor();
  for (const api of ['Chat Completions', 'Responses', 'Messages']) {
    await sharedDetails.getByRole('region', { name: `${api} provider order`, exact: true }).waitFor();
  }
  await sharedDetails.getByText(/^Declared price ·/u).first().waitFor();
  if (shots) await sharedDetails.screenshot({ path: `${shots}/multi-provider-model-details.png`, animations: 'disabled' });
  await deferRequests(page, '/control/compiled/custom-models/team%2Fnext', 'PATCH');
  await sharedDetails.getByRole('button', { name: 'Hide from model list', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const listing = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(listing, { listed: false, expectedListed: true });
  models = models.map((model) => ({ ...model, listed: false }));
  await completeRequest(page, 0, { publicModelId: 'team/next', listed: false });
  await sharedDetails.getByText('Hidden from the model list. Authorized clients can still call it by ID.', { exact: true }).waitFor();
  await sharedDetails.getByRole('button', { name: 'Remove provider', exact: true }).nth(1).click();
  const removal = page.getByRole('alertdialog', { name: 'Remove provider?', exact: true });
  await removal.getByText('synthetic-both', { exact: true }).waitFor();
  await page.route((url) => url.pathname === '/control/compiled/custom-models/team%2Fnext', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const request = new URL(route.request().url());
    assert.equal(request.searchParams.get('provider'), 'synthetic-both');
    assert.equal(request.searchParams.get('revision'), 'synthetic-backup-revision');
    models = models.filter((model) => model.provider !== 'synthetic-both');
    return route.fulfill({ json: { removed: 'team/next', provider: 'synthetic-both' } });
  });
  await removal.getByRole('button', { name: 'Remove provider', exact: true }).click();
  await sharedDetails.getByText('accounts/synthetic/models/backup', { exact: true }).waitFor({ state: 'hidden' });
  await sharedDetails.getByText('accounts/synthetic/models/next', { exact: true }).first().waitFor();
});

test('a server model saved with a provider key keeps that key and its exact address on edit', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  const legacy = { publicModelId: 'team/legacy', baseUrl: 'https://synthetic.example.test', providerApiOrigin: 'https://synthetic.example.test/inference',
    upstreamModelId: 'invented-upstream', protocol: CHAT, credential: { provider: 'synthetic-chat' }, price: { input: '1', output: '2' },
    revision: 'synthetic-legacy-revision', qualification: { status: 'pending' }, listed: true };
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ json: { customModels: [legacy] } }));
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: { customModels: [{ publicModelId: legacy.publicModelId, status: 'disabled' }] } }));
  await page.goto(new URL('/models/', base).href);
  await (await modelDetails(page, legacy.publicModelId)).getByRole('button', { name: 'Edit custom model', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit server model', exact: true });
  assert.equal(await edit.locator('select[name=credentialSource]').inputValue(), 'provider');
  assert.equal(await edit.getByRole('textbox', { name: /^Base URL/ }).inputValue(), legacy.providerApiOrigin, 'the provider key answers only at its exact API address');
  await edit.getByText(legacy.providerApiOrigin, { exact: true }).waitFor();
  await deferRequests(page, '/control/compiled/custom-models/team%2Flegacy', 'PUT');
  await edit.getByRole('button', { name: 'Save pending changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const { declaration } = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.equal(declaration.baseUrl, legacy.providerApiOrigin);
  assert.deepEqual(declaration.credential, { provider: 'synthetic-chat' });
});

test('the add drawer offers the credential sources and name rule the gateway publishes', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page, { ...CAPABILITIES, customModelPolicy: { ...CAPABILITIES.customModelPolicy, credentialSources: ['environment'], credentialPrefix: 'AA_GATEWAY_KEY_' } });
  await page.goto(new URL('/models/', base).href);
  await addModel(page, 'Connect your own server');
  const dialog = page.getByRole('dialog');
  const sources = await dialog.getByRole('combobox', { name: /Credential/ }).locator('option').allInnerTexts();
  assert.deepEqual(sources, ['None: the server needs no key', 'Configured key pool', 'Catalogue provider key or pool', 'Environment variable']);
  await dialog.getByLabel('Public model ID').fill('my-model');
  await dialog.getByLabel('Native protocol').selectOption(CHAT);
  await dialog.getByLabel('Base URL').fill('https://models.example.com');
  await dialog.getByLabel('Upstream model id').fill('m');
  await dialog.getByRole('combobox', { name: /Credential/ }).selectOption('environment');
  await dialog.getByText('Must start with AA_GATEWAY_KEY_.', { exact: false }).waitFor();
  await dialog.getByLabel('Credential name').fill('OPENAI_API_KEY');
  await dialog.locator('select[name=priceMode]').selectOption('free');
  await dialog.getByRole('button', { name: 'Connect server', exact: true }).click();
  await dialog.getByRole('alert').filter({ hasText: "a custom model's credential name must start with AA_GATEWAY_KEY_" }).waitFor();
  await dialog.getByLabel('Credential name').fill('AA_GATEWAY_KEY_LOCAL');
  await deferRequests(page, '/control/compiled/custom-models', 'POST');
  await dialog.getByRole('button', { name: 'Connect server', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, { error: {
    message: 'custom models refused: my-model: operator credential names must start with AA_OPERATOR_KEY_', type: 'invalid_request_error', code: 'invalid_custom_models',
  } }, 400);
  await dialog.getByRole('alert').filter({ hasText: 'operator credential names must start with AA_OPERATOR_KEY_' }).waitFor();
});

test('the server model drawer selects a configured pool for its origin and protocol', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await fullGatewayRoutes(page);
  const baseUrl = 'https://inference.example.test/private-api';
  await page.route('**/control/compiled/custom-model-pools', (route) => route.fulfill({ json: { pools: [
    { id: 'synthetic-pool', baseUrl: new URL(baseUrl).origin, protocol: CHAT, available: true },
    { id: 'wrong-protocol', baseUrl: new URL(baseUrl).origin, protocol: 'openai.responses', available: true },
    { id: 'wrong-origin', baseUrl: 'https://other.example.test', protocol: CHAT, available: true },
  ] } }));
  await page.goto(new URL('/models/', base).href);
  await addModel(page, 'Connect your own server');
  const dialog = page.getByRole('dialog', { name: 'Connect your own server', exact: true });
  await dialog.getByLabel('Public model ID').fill('team/pooled');
  await dialog.getByLabel('Native protocol').selectOption(CHAT);
  await dialog.getByLabel('Base URL').fill(baseUrl);
  await dialog.getByLabel('Upstream model id').fill('synthetic-upstream');
  await dialog.getByRole('combobox', { name: /^Credential/ }).selectOption('pool');
  const pool = dialog.getByRole('combobox', { name: /^Key pool/ });
  await pool.selectOption('synthetic-pool');
  assert.deepEqual(await pool.locator('option').allTextContents(), ['Choose a pool', 'synthetic-pool']);
  if (shots) {
    await pool.scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: `${shots}/custom-server-key-pool.png`, animations: 'disabled' });
  }
  await deferRequests(page, '/control/compiled/custom-models', 'POST');
  await dialog.locator('select[name=priceMode]').selectOption('free');
  await dialog.getByRole('button', { name: 'Connect server', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const body = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(body.credential, { pool: 'synthetic-pool' });
  assert.equal(body.baseUrl, baseUrl);
  assert.deepEqual(body.price, { free: true });
});

// Without user management, Home's cards are the nav entries that describe themselves.
test('the Home Models card describes the compiled catalogue on a gateway', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await routeInventory(page, (route) => route.fulfill({ json: { data: FIXTURE_SOURCES } }));
  await page.goto(new URL('/', base).href);
  await page.getByText('Choose which reviewed models clients can call').waitFor();
  assert.equal(await page.getByText('Register the models clients can call').count(), 0);
});


const MG_CAPABILITIES = {
  ...CAPABILITIES, modelGroups: true, customModels: false,
  modelGroupStrategies: [
    { id: 'model-group.ordered.v1', version: '2.0.0', needsMetadata: false, needsRankingVariant: false, maximumNativeAttempts: 16 },
    { id: 'model-group.cost.v1', version: '2.0.0', needsMetadata: true, needsRankingVariant: false, maximumNativeAttempts: 16 },
    { id: 'model-group.quality.v1', version: '2.0.0', needsMetadata: true, needsRankingVariant: true, maximumNativeAttempts: 16 },
  ],
  failureClasses: ['provider-unavailable', 'rate-limited', 'timeout'],
};
const ORDERED = { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' };
const TEAM_BODY = {
  strategy: { reviewed: ORDERED },
  members: [{ sourceGroupIds: { [CHAT]: 'sol-chat' } }, { sourceGroupIds: { [CHAT]: 'haiku-chat' } }],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
};
const STALE = 'ModelGroup "spare": member 1 names "retired" on openai.chat-completions, which is no reviewed Group on that client dialect';
const MG_VIEW = {
  ...ADDRESS_VIEW,
  sources: FIXTURE_SOURCES.map((source) => ({ ...source, totalNativeAttemptCeiling: 1 })),
  intent: {
    ...ADDRESS_VIEW.intent,
    addresses: { [CHAT]: { ...ADDRESS_VIEW.intent.addresses[CHAT], 'team-fb': { target: { modelGroupId: 'team' }, replaces: null } } },
    modelGroups: { team: TEAM_BODY, spare: { ...TEAM_BODY, members: [{ sourceGroupIds: { [CHAT]: 'retired' } }] } },
  },
  addresses: [
    ...ADDRESS_VIEW.addresses,
    { clientDialectId: CHAT, address: 'aa/fast', groupId: 'fast-group', reviewedHolder: 'fast-group', sourceGroupId: null, modelGroupId: 'fast-group', origin: 'reviewed' },
    { clientDialectId: CHAT, address: 'team-fb', groupId: 'admin-mg-team', reviewedHolder: null, sourceGroupId: null, modelGroupId: 'team', origin: 'added' },
  ],
  modelGroups: [
    { modelGroupId: 'fast-group', origin: 'reviewed', enabled: true, listed: true, addresses: [{ clientDialectId: CHAT, address: 'aa/fast' }] },
    { modelGroupId: 'team', origin: 'operator', enabled: true, listed: true, addresses: [{ clientDialectId: CHAT, address: 'team-fb' }] },
    { modelGroupId: 'spare', origin: 'operator', enabled: true, listed: true, addresses: [], stale: STALE },
  ],
  serving: {
    memberOnly: [{ groupId: 'terra-chat', clientDialectId: CHAT, usedBy: ['the fallback of "fixture-sol" on openai.chat-completions'] }],
    unaddressed: [],
  },
};
const candidate = (modelId, groupId, available) => ({ modelId, groupId, available });
const MG_INVENTORY = {
  data: [
    ...FIXTURE_SOURCES.map((source) => ({ ...source, addressable: true })),
    // terra-chat lost its own id, but a fallback still names it.
    { groupId: 'admin-member-terra', publicModelId: 'fixture-terra', clientDialectId: CHAT, enabled: true, listed: false, addressable: false },
  ],
  model_groups: [
    {
      modelGroupId: 'admin-mg-team', publicModelId: 'team-fb', enabled: true, listed: true,
      strategy: { id: 'model-group.ordered.v1', version: '2.0.0' }, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'],
      clientDialects: [{ clientDialectId: CHAT, gatewayStatus: 'routeable', unboundCandidateGroupIds: [], available: true,
        candidates: [candidate('fixture-sol', 'sol-chat', true), candidate('fixture-haiku', 'haiku-chat', false)] }],
    },
    {
      modelGroupId: 'fast-group', publicModelId: 'aa/fast', enabled: true, listed: true,
      strategy: { id: 'model-group.cost.v1', version: '2.0.0' }, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'],
      clientDialects: [{ clientDialectId: CHAT, gatewayStatus: 'routeable', unboundCandidateGroupIds: [], available: false, unavailableReason: 'no-qualifying-member',
        candidates: [candidate('fixture-sol', 'sol-chat', true), candidate('fixture-terra', 'terra-chat', true)] }],
    },
  ],
};

// What the gateway knows about the fixture models when it previews a router: each model's price and benchmarked variants.
const ROUTER_FACTS = {
  'fixture-sol': { displayName: 'Fixture Labs Sol', price: 4, variants: [
    { variantId: 'fixture-low', effort: 'low', reasoning: true, intelligenceIndex: { value: 30, estimated: false }, costPerTask: { usd: '0.031' }, timePerTask: { seconds: 18.5 } },
    { variantId: 'fixture-high', effort: 'high', reasoning: true, intelligenceIndex: { value: 44.5, estimated: false }, costPerTask: { usd: '0.29' }, timePerTask: { seconds: 142 } },
  ] },
  'fixture-haiku': { displayName: 'Fixture Labs Haiku', price: 1, variants: [
    { variantId: 'fixture-default', effort: null, reasoning: false, intelligenceIndex: { value: 25, estimated: false }, costPerTask: { usd: '0.0125' }, timePerTask: null },
    { variantId: 'fixture-off', effort: null, reasoning: false, intelligenceIndex: null, costPerTask: null, timePerTask: null },
  ] },
  'fixture-terra': { displayName: 'Fixture Labs Terra', price: null, variants: [] },
};

/** A stand-in for the gateway's router preview: Cheapest ranks by price, the rest of the measured strategies by their fact at each model's variant, the others by the list. */
function routerPreview(body, inventory = MG_INVENTORY) {
  if (body.modelGroupId !== undefined) body = MG_VIEW.intent.modelGroups?.[body.modelGroupId] ?? {
    ...TEAM_BODY, strategy: { reviewed: ORDERED }, members: [{ sourceGroupIds: { [CHAT]: 'sol-chat' } }, { sourceGroupIds: { [CHAT]: 'terra-chat' } }],
  };
  const strategy = body.strategy.reviewed?.modelGroupStrategyId ?? '';
  const fact = strategy.includes('.cost.') ? 'price' : strategy.includes('.quality.') ? 'intelligence'
    : strategy.includes('.cost-per-task.') ? 'cost-per-task' : strategy.includes('.time-per-task.') ? 'time-per-task' : undefined;
  const measured = (variant) => fact === 'intelligence' ? variant.intelligenceIndex?.value
    : fact === 'cost-per-task' ? (variant.costPerTask == null ? undefined : Number(variant.costPerTask.usd)) : variant.timePerTask?.seconds;
  const rows = body.members.map((member, index) => {
    const publicModelId = FIXTURE_SOURCES.find((source) => source.groupId === Object.values(member.sourceGroupIds)[0])?.publicModelId;
    const facts = ROUTER_FACTS[publicModelId] ?? { price: null, variants: [] };
    const variant = facts.variants.find((entry) => entry.variantId === member.rankingVariantId);
    const gap = fact === 'price' ? (facts.price === null ? 'missing-price' : undefined)
      : fact !== undefined ? (member.rankingVariantId === undefined ? 'no-ranking-variant' : variant === undefined ? 'unknown-variant'
        : measured(variant) === undefined ? (fact === 'intelligence' ? 'no-published-index' : 'no-published-task-metric') : undefined)
        : undefined;
    // The gateway names models by the catalogue's own ids, not the drawer's.
    const providerAllowed = body.providers?.length !== 0 && member.providers?.length !== 0;
    return { index, model: `catalogue:${publicModelId}`, displayName: facts.displayName ?? 'Unnamed model', variants: facts.variants, gap, providerAllowed, key: fact === 'price' ? facts.price : variant === undefined ? undefined : measured(variant) };
  });
  const ranked = rows.filter((row) => row.providerAllowed && row.gap === undefined)
    .sort((left, right) => (fact === 'intelligence' ? right.key - left.key : fact !== undefined ? left.key - right.key : 0) || left.index - right.index);
  return {
    selection: fact ?? (body.strategy.operator === undefined ? 'ordered' : 'custom'),
    readiness: [...new Set(body.members.flatMap((member) => Object.keys(member.sourceGroupIds)))].map((clientDialectId) => {
      const candidates = rows.map((row) => {
        const groupId = body.members[row.index].sourceGroupIds[clientDialectId];
        const group = inventory.data.find((entry) => entry.groupId === groupId);
        return { modelId: row.model, groupId: groupId ?? 'missing-group', available: row.providerAllowed && group !== undefined && group.available !== false && group.enabled,
          ...(!row.providerAllowed ? { reason: 'provider-filter' } : group?.available === false ? { reason: 'not-ready' } : {}) };
      });
      const pick = ranked.find((row) => candidates[row.index].available)?.model;
      return { clientDialectId, candidates, ...(pick === undefined ? {} : { pick }) };
    }),
    members: rows.map((row) => ({ modelId: row.model, displayName: row.displayName, rankingVariants: row.variants,
      publicModelIds: Object.fromEntries(Object.entries(body.members[row.index].sourceGroupIds).flatMap(([format, id]) => {
        const source = inventory.data.find((group) => group.groupId === id && group.addressable !== false);
        return source === undefined ? [] : [[format, source.publicModelId]];
      })),
      sourceGroupIds: body.members[row.index].sourceGroupIds, providerAllowed: row.providerAllowed,
      permittedProviders: row.providerAllowed ? ['fixture-provider'] : [],
      ...(body.members[row.index].rankingVariantId === undefined ? {} : { rankingVariantId: body.members[row.index].rankingVariantId }),
    })),
    explanation: { members: rows.filter((row) => row.providerAllowed).map((row) => row.gap === undefined
      ? { model: row.model, outcome: 'ranked', position: ranked.indexOf(row) + 1, metrics: fact === undefined ? {} : { [fact]: row.key } }
      : { model: row.model, outcome: 'excluded', rule: `/strategy/pipeline/0/sort/0/${fact}`, reason: 'missing-fact', fact, detail: row.gap }) },
  };
}

async function modelGroupGatewayRoutes(page, { view = MG_VIEW, capabilities = MG_CAPABILITIES, preview = NOTHING_SERVES, inventory = MG_INVENTORY } = {}) {
  await routeInventory(page, (route) => route.fulfill({ json: { ...inventory, data: inventory.data.map((group) => ({ available: true, providerIds: ['fixture-provider'], ...group })) } }));
  await page.route('**/control/compiled/addresses', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: view }) : route.fallback(),
  );
  await page.route('**/control/compiled/capabilities', (route) => route.fulfill({ json: capabilities }));
  await page.route('**/control/compiled/model-groups/preview', (route) => {
    const input = route.request().postDataJSON();
    return route.fulfill({ json: routerPreview(input.modelGroupId === undefined ? input : view.intent.modelGroups?.[input.modelGroupId] ?? input, inventory) });
  });
  return previewRoute(page, preview);
}

async function previewMembers(dialog) {
  const list = dialog.getByRole('list', { name: 'Router members' });
  if (!await list.isVisible()) await dialog.locator('summary').filter({ hasText: /^\d+ models?$/ }).click();
  await list.waitFor();
  return list;
}

test('router pick preview collapses members and updates the readable pick and provider exclusions live', async ({ t }) => {
  const page = await session(t);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.routerCopiedText = text; } } }));
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router', exact: true });
  for (const model of ['fixture-sol', 'fixture-haiku']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  const list = dialog.getByRole('list', { name: 'Router members' });
  assert.equal(await list.isVisible(), false);
  assert.equal(await dialog.getByText('catalogue:fixture-sol', { exact: true }).isVisible(), false);
  await dialog.locator('summary').filter({ hasText: /^\d+ models?$/ }).focus();
  await page.keyboard.press('Enter');
  await list.waitFor();
  const sol = list.getByRole('listitem').filter({ hasText: 'Fixture Labs Sol' });
  for (const width of [390, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await list.getByRole('listitem').evaluateAll((rows) => rows.every((row) => {
      const box = row.getBoundingClientRect();
      const name = row.querySelector('.rt-preview-name');
      return getComputedStyle(row).flexWrap === 'nowrap' && getComputedStyle(name).textOverflow === 'ellipsis'
        && box.right <= window.innerWidth && [...row.children].every((child) => {
          const childBox = child.getBoundingClientRect();
          return childBox.top >= box.top && childBox.bottom <= box.bottom;
        });
    })), true, `member rows remain single-line at ${width}px`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  const ready = sol.getByRole('img', { name: 'Ready now', exact: true });
  await ready.focus();
  assert.equal(await ready.evaluate((dot) => getComputedStyle(dot, '::after').content), '"Ready now"', 'keyboard focus exposes the reason');
  await sol.getByRole('button', { name: 'Copy model id', exact: true }).click();
  await sol.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => window.routerCopiedText), 'fixture-sol', 'copy the public id, never the catalogue identity');
  await dialog.getByLabel('Providers for fixture-sol', { exact: true }).selectOption('selected');
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Haiku', exact: true }).waitFor();
  const ranks = await previewMembers(dialog);
  await ranks.getByRole('listitem').filter({ hasText: 'Fixture Labs Sol' }).getByRole('img', { name: 'Provider excluded', exact: true }).waitFor();
  await dialog.getByLabel('Router providers', { exact: true }).selectOption('selected');
  await dialog.getByRole('status').filter({ hasText: 'No model is ready' }).waitFor();
});

test('saved generated router pick preview loads by identity without an editable body', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const inventory = structuredClone(MG_INVENTORY);
  const dialect = inventory.model_groups.find((entry) => entry.modelGroupId === 'fast-group').clientDialects[0];
  dialect.strategyExplanation = { members: [
    { model: 'catalogue:fixture-sol', rankingVariantId: 'fixture-high', outcome: 'ranked', position: 1, metrics: { intelligence: 44.5 } },
    { model: 'catalogue:fixture-terra', outcome: 'excluded', reason: 'missing-fact', fact: 'cost-per-task', detail: 'no-ranking-variant' },
  ] };
  inventory.model_groups.find((entry) => entry.modelGroupId === 'fast-group').clientDialects.push({
    ...dialect, clientDialectId: MESSAGES, strategyExplanation: { members: [
      { model: 'catalogue:fixture-sol', rankingVariantId: 'fixture-low', outcome: 'ranked', position: 1, metrics: { intelligence: 30 } },
    ] },
  });
  await modelGroupGatewayRoutes(page, { inventory });
  await page.route('**/control/compiled/model-groups/preview', (route) => {
    const input = route.request().postDataJSON();
    assert.deepEqual(input, { modelGroupId: 'fast-group' });
    const preview = routerPreview(input);
    preview.members[0].sourceGroupIds[MESSAGES] = 'sol-messages';
    return route.fulfill({ json: { ...preview, selection: 'intelligence',
      strategyTree: { strategy: { pipeline: [{ filter: { 'cost-per-task': { '<=': 1 } } }, { sort: [{ intelligence: 'desc' }] }] } },
    } });
  });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  const row = page.getByRole('table', { name: 'Built-in routers', exact: true }).getByRole('row').filter({ has: page.getByText('aa/fast', { exact: true }) });
  await row.getByRole('button', { name: 'Show pick preview', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Router pick preview', exact: true });
  await drawer.locator('summary').filter({ hasText: /^\d+ models?$/ }).waitFor();
  assert.equal(await drawer.getByRole('list', { name: 'Router members' }).isVisible(), false);
  assert.equal(await drawer.getByText('Draft, not saved', { exact: true }).count(), 0);
  const panel = drawer.getByRole('region', { name: 'Highest Intelligence Index' });
  await panel.getByText('Require a cost of at most $1 per task.').waitFor();
  assert.deepEqual(await panel.locator('tbody tr').first().locator('td').allInnerTexts(), ['Fixture Labs Sol\nhigh effort', '$0.29', '44.5', 'Ranked 1']);
  assert.match(await panel.innerText(), /Fixture Labs Terra.*—.*—.*Excluded/s);
  assert.doesNotMatch(await panel.innerText(), /catalogue:/);
  await drawer.getByRole('button', { name: 'Messages', exact: true }).click();
  assert.equal(await panel.locator('tbody tr').count(), 1);
  assert.deepEqual(await panel.locator('tbody td').allInnerTexts(), ['Fixture Labs Sol', '$0.03', '30', 'Ranked 1']);
  await panel.getByText('Low effort', { exact: true }).waitFor();
  await previewMembers(drawer);
  assert.ok(await page.getByRole('table', { name: 'Built-in routers', exact: true }).evaluate((table) => table.getBoundingClientRect().width <= window.innerWidth));
});

test('the router drawer waits for the address preview and blocks incompatible projections', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  const addressProblem = 'candidates on client dialect openai.chat-completions do not share one projection contract';
  const { promise: pendingPreview, resolve: finishPreview } = Promise.withResolvers();
  await page.route('**/control/compiled/model-groups/preview', async (route) => {
    const body = route.request().postDataJSON();
    const preview = routerPreview(body);
    if (body.members.some((member) => member.sourceGroupIds[CHAT] === 'terra-chat')) {
      await pendingPreview;
      return route.fulfill({ json: { ...preview, readiness: [], addressProblem } });
    }
    return route.fulfill({ json: preview });
  });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router', exact: true });
  const create = dialog.getByRole('button', { name: 'Create router', exact: true });
  await dialog.getByLabel('Model ID').fill('team/mixed-router');
  for (const model of ['fixture-sol', 'fixture-terra']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  try {
    await dialog.getByText('Checking this router…', { exact: true }).waitFor();
    assert.equal(await create.isDisabled(), true);
  } finally {
    finishPreview();
  }
  await dialog.getByRole('status').getByRole('heading', { name: 'Router can’t connect', exact: true }).waitFor();
  assert.equal(await dialog.getByText(addressProblem, { exact: true }).isVisible(), true);
  assert.equal(await create.isDisabled(), true);
  if (shots) await dialog.screenshot({ path: `${shots}/router-incompatible-projections.png`, animations: 'disabled' });

  await dialog.getByRole('button', { name: 'Remove fixture-terra', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add fixture-haiku', exact: true }).click();
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  assert.equal(await create.isEnabled(), true);
});

test('Optima paste fills an ordered new router for review without saving', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router' });
  const writes = [];
  page.on('request', (request) => {
    if (['PUT', 'PATCH', 'DELETE'].includes(request.method())) writes.push(request.url());
  });
  await dialog.getByText('Paste from Optima', { exact: true }).click();
  const field = dialog.getByLabel('Optima router configuration');
  const apply = dialog.getByRole('button', { name: 'Apply to draft' });
  const config = { source: 'optima', strategy: 'ordered', models: ['fixture-haiku', 'fixture-sol'] };
  await field.fill(JSON.stringify({ ...config, models: ['fixture-sol', 'missing'] }));
  await apply.click();
  await dialog.getByText(/Unavailable here/).waitFor();
  assert.equal(await dialog.getByRole('list', { name: 'Models in this router' }).count(), 0);
  const pasted = JSON.stringify(config, null, 2);
  await field.fill(pasted);
  await apply.click();
  const list = dialog.getByRole('list', { name: 'Models in this router' });
  await list.waitFor();
  assert.deepEqual(await list.locator('.rt-mid').allTextContents(), config.models);
  assert.equal(await dialog.getByRole('radio', { name: /In order/ }).isChecked(), true);
  assert.equal(await dialog.getByText('Paste from Optima', { exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: 'Create router' }).isDisabled(), true);
  for (const id of config.models) {
    await dialog.getByRole('button', { name: `Remove ${id}`, exact: true }).click();
  }
  await dialog.getByText('Paste from Optima', { exact: true }).click();
  assert.equal(await field.inputValue(), pasted);
  assert.deepEqual(writes, []);
});

test('Optima compares the active router API’s pick and only its visible ready alternatives', async ({ t }) => {
  const page = await session(t);
  const confirm = await interceptOptima(page);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.route('**/control/compiled/model-groups/preview', (route) => {
    const preview = routerPreview(route.request().postDataJSON());
    const members = preview.members.map((member, index) => ({ ...member, releaseSlug: `fixture-release-${index}`,
      rankingVariantId: 'fixture-high', rankingVariants: ROUTER_FACTS['fixture-sol'].variants,
      sourceGroupIds: { [CHAT]: `chat-${index}`, [MESSAGES]: `message-${index}` } }));
    return route.fulfill({ json: { ...preview, members, readiness: [CHAT, MESSAGES].map((clientDialectId, api) => ({
      clientDialectId, pick: members[api]?.modelId,
      candidates: members.map(({ modelId, sourceGroupIds }, index) => candidate(modelId, sourceGroupIds[clientDialectId], index >= api)),
    })) } });
  });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router' });
  for (const model of ['fixture-sol', 'fixture-haiku']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  await dialog.getByRole('button', { name: 'Compare in Optima (2)' }).waitFor();
  await dialog.getByRole('group', { name: 'Preview API' }).getByRole('button').nth(1).click();
  await dialog.getByRole('button', { name: 'Compare in Optima (1)' }).click();
  const effort = page.getByRole('checkbox', { name: 'Use the router’s high reasoning effort' });
  assert.equal(await effort.isChecked(), false);
  await effort.check();
  await confirm({ source: 'router', models: [{ releaseSlug: 'fixture-release-1', effort: 'high' }] });
});

test('editing a disabled router keeps the drawer preview disabled', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, { view: { ...MG_VIEW,
    intent: { ...MG_VIEW.intent, modelGroups: { ...MG_VIEW.intent.modelGroups, team: { ...TEAM_BODY, enabled: false } } },
    modelGroups: MG_VIEW.modelGroups.map((row) => row.modelGroupId === 'team' ? { ...row, enabled: false } : row),
  } });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: 'Edit router team-fb', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('status').getByRole('heading', { name: 'Router disabled', exact: true }).waitFor();
  assert.equal(await dialog.locator('.rt-preview-picked').count(), 0);
});

test('Models resets an API filter when refresh removes that API from the inventory', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  await page.goto(new URL('/models/', base).href);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  await models.getByLabel('API format').selectOption(MESSAGES);
  assert.equal(await models.locator('tbody tr').count(), 2);
  await addressRoutes(page, {
    ...ADDRESS_VIEW,
    sources: ADDRESS_VIEW.sources.filter((source) => source.clientDialectId === CHAT),
    addresses: ADDRESS_VIEW.addresses.filter((address) => address.clientDialectId === CHAT),
  });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await models.getByRole('button', { name: 'fixture-terra', exact: true }).waitFor();
  assert.equal(await models.getByLabel('API format').inputValue(), '');
  assert.equal(await models.locator('tbody tr').count(), 3);
});

test('Models opens a Playground draft for the selected API while preserving preferences and sending no inference', async ({ t }) => {
  const page = await session(t, { 'test-model': 'previous-model', 'test-endpoint': 'chat', 'test-prompt': 'Keep this draft prompt', 'pg-temperature': '0.37' });
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  let sends = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && ['/v1/messages', '/v1/responses', '/v1/chat/completions'].includes(new URL(request.url()).pathname)) sends++;
  });
  await page.goto(new URL('/models/', base).href);
  const details = await modelDetails(page, 'fixture-sol');
  await details.locator('a[href*="endpoint=messages"]').click();
  await page.locator('#test-model').waitFor();
  await page.waitForFunction(() => document.getElementById('test-model').value === 'fixture-sol' && document.getElementById('test-endpoint').value === 'messages');
  await page.getByText('This ID is not listed for this API.', { exact: false }).waitFor();
  assert.equal(await page.locator('#test-model').inputValue(), 'fixture-sol', 'the model link is an explicit choice even when discovery omits it');
  assert.equal(await page.locator('.pg-model-notice').count(), 0);
  assert.equal(await page.locator('#test-prompt').inputValue(), 'Keep this draft prompt');
  assert.equal(await page.locator('#pg-temperature').inputValue(), '0.37');
  assert.equal(sends, 0, 'opening a model is not permission to submit a request');
});

test('Playground keeps an explicit model link when discovery omits it on initial load', async ({ t }) => {
  const page = await session(t, { 'test-model': 'previous-model', 'test-prompt': 'Keep the linked model draft' });
  let sends = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && ['/v1/messages', '/v1/responses', '/v1/chat/completions'].includes(new URL(request.url()).pathname)) sends++;
  });
  const model = 'fixture/unlisted-model';
  await page.goto(new URL(`/playground/?${new URLSearchParams({ model, endpoint: 'chat' })}`, base).href);
  await page.getByText('This ID is not listed for this API.', { exact: false }).waitFor();
  assert.equal(await page.locator('#test-model').inputValue(), model);
  assert.equal(await page.locator('#test-endpoint').inputValue(), 'chat');
  assert.equal(await page.locator('#test-prompt').inputValue(), 'Keep the linked model draft');
  assert.equal(await page.locator('.pg-model-notice').count(), 0, 'discovery does not replace a linked model with its preferred choice');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'the user must explicitly admit an unlisted model before sending');
  assert.equal(sends, 0);
});

test('Models search and status/API filters preserve the list state after inspecting a model', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, { view: {
    ...MG_VIEW,
    intent: { ...MG_VIEW.intent, sourceEdits: { 'haiku-chat': { enabled: false }, 'haiku-messages': { enabled: false } } },
  } });
  await page.goto(new URL('/models/', base).href);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  const search = models.getByLabel('Search models');
  await search.fill('fixture-haiku');
  assert.equal(await models.locator('tbody tr').count(), 1);
  await models.getByRole('button', { name: 'fixture-haiku', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Model details', exact: true });
  const copy = details.getByRole('button', { name: 'Copy model ID', exact: true });
  await copy.waitFor();
  assert.equal(await copy.evaluate((element) => element === document.activeElement), true);
  assert.ok(await details.locator('.drawer-body').evaluate((element) => element.scrollTop < 5), 'model identity stays at the top when details open');
  // Its routes are turned off: with user management the Playground is offered only for what the selected workspace's keys can call.
  assert.equal(await details.getByRole('link', { name: 'Open in Playground', exact: true }).count(), userManagement ? 0 : 2);
  if (userManagement) await details.getByText(/^Hidden from the model list or turned off, so not offered in .+'s Playground\.$/).first().waitFor();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  assert.equal(await search.inputValue(), 'fixture-haiku');
  assert.equal(await models.locator('tbody tr').count(), 1);
  await search.fill('');
  await models.getByRole('button', { name: /^Disabled/ }).click();
  assert.deepEqual(await models.locator('tbody .models-name').allInnerTexts(), ['fixture-haiku']);
  await models.getByRole('button', { name: /^All models/ }).click();
  await models.getByLabel('API format').selectOption(MESSAGES);
  assert.deepEqual(await models.locator('tbody .models-name').allInnerTexts(), ['fixture-haiku', 'fixture-sol']);
  await models.getByRole('button', { name: /^Needs attention/ }).click();
  await models.getByText('No matching models', { exact: true }).waitFor();
  await models.getByLabel('API format').selectOption('');
  assert.deepEqual(await models.locator('tbody .models-name').allInnerTexts(), [MG_INVENTORY.model_groups.find((group) => group.modelGroupId === 'fast-group').publicModelId, 'fixture-terra'].sort());
});

for (const outcome of ['connected', 'connection refused', 'closed while saving']) {
  test(`one save creates a router and connects its model ID on every API format its models share (${outcome})`, async ({ t }) => {
    const page = await session(t);
    await managementRoutes(page);
    await modelGroupGatewayRoutes(page);
    const address = 'fixture/new-route';
    const groupId = 'fixture-new-route';
    await page.goto(new URL('/models/', base).href);
    await addModel(page, 'Create a router');
    const drawer = page.getByRole('dialog', { name: 'New router', exact: true });
    await drawer.getByText('Enter a model ID.', { exact: true }).waitFor();
    assert.equal(await drawer.getByRole('button', { name: 'Create router', exact: true }).isDisabled(), true);
    await drawer.getByLabel('Model ID').fill(address);
    await drawer.getByText(`Internal ID, made for you: ${groupId}`, { exact: true }).waitFor();
    assert.equal(await drawer.getByRole('radio', { name: /^In order/ }).isChecked(), true, 'In order is the default');
    await drawer.getByRole('button', { name: 'Add fixture-sol', exact: true }).click();
    await drawer.getByText('Add one more model. With one, there is nothing to fall back to.').waitFor();
    await drawer.getByRole('button', { name: 'Add fixture-haiku', exact: true }).click();
    assert.equal(await drawer.getByRole('button', { name: 'Add fixture-sol', exact: true }).count(), 0, 'a listed model leaves the picker');
    const works = drawer.locator('.rt-works');
    for (const label of ['Messages', 'Chat Completions']) await works.getByText(label, { exact: true }).waitFor();
    await drawer.getByText('Falls back on provider outages, rate limits and timeouts · up to 2 attempts', { exact: true }).waitFor();
    const flow = drawer.getByRole('region', { name: 'How a request flows' });
    await flow.getByRole('group', { name: 'Order the models are tried in' }).getByText('fixture-haiku', { exact: true }).waitFor();
    await deferRequests(page, `/control/compiled/model-groups/${groupId}`, 'PUT');
    const sent = await previewRoute(page);
    await deferRequests(page, '/control/compiled/addresses', 'PATCH');
    await drawer.getByRole('button', { name: 'Create router', exact: true }).click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    if (outcome === 'closed while saving') {
      // Like Cancel, the other ways out wait for the save: closing would abort a write the gateway may still apply.
      await page.keyboard.press('Escape');
      await page.locator('.drawer-backdrop').click({ position: { x: 5, y: 5 } });
      await drawer.getByRole('button', { name: 'Close drawer', exact: true }).click();
      await drawer.getByRole('button', { name: 'Saving…', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.pendingRequests[0].signal?.aborted), false, 'the save is still in flight, not aborted');
    }
    assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), {
      strategy: { reviewed: ORDERED },
      members: [{ sourceGroupIds: { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' } }, { sourceGroupIds: { [CHAT]: 'haiku-chat', [MESSAGES]: 'haiku-messages' } }],
      maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable', 'rate-limited', 'timeout'], enabled: true, listed: true,
    });
    const created = {
      ...MG_VIEW,
      intent: { ...MG_VIEW.intent, modelGroups: { ...MG_VIEW.intent.modelGroups, [groupId]: TEAM_BODY } },
      modelGroups: [...MG_VIEW.modelGroups, { modelGroupId: groupId, origin: 'operator', enabled: true, listed: true, addresses: [] }],
    };
    await completeRequest(page, 0, created, 201);
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    const changes = [MESSAGES, CHAT].map((clientDialectId) => ({ clientDialectId, address, entry: { target: { modelGroupId: groupId }, replaces: null } }));
    assert.deepEqual(sent, [{ changes }], 'the address change is dry-run first');
    assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[1].body)), { changes });
    if (outcome === 'connection refused') {
      await completeRequest(page, 1, { error: { message: 'fixture connection refused' } }, 409);
      await drawer.getByRole('alert').filter({ hasText: `${groupId} is saved, but clients can’t call ${address} yet: fixture connection refused` }).waitFor();
      await modelGroupGatewayRoutes(page, { view: created });
      await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByText(`${groupId} was saved without its model ID. Edit it on the Routing tab to connect one.`).waitFor();
      await modelsTab(page, 'Routing');
      await page.getByRole('table', { name: 'Your routers', exact: true }).getByText(groupId, { exact: true }).waitFor();
    } else {
      const connected = {
        ...created,
        addresses: [...created.addresses, ...[MESSAGES, CHAT].map((clientDialectId) => ({ clientDialectId, address, groupId: `fixture-compiled-${clientDialectId}`, reviewedHolder: null, sourceGroupId: null, modelGroupId: groupId, origin: 'added' }))],
      };
      await modelGroupGatewayRoutes(page, { view: connected });
      await completeRequest(page, 1, connected);
      await drawer.waitFor({ state: 'hidden' });
      await page.getByText(`Created ${address}. Clients can call it now, and it’s on the Models tab too.`).waitFor();
      await page.getByRole('region', { name: 'Models', exact: true }).getByRole('button', { name: address, exact: true }).waitFor();
    }
  });
}

test('router serving summaries keep multi-dialect diagnostics collapsed and keyboard accessible', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  const inventory = {
    ...MG_INVENTORY,
    model_groups: MG_INVENTORY.model_groups.map((row) => ({ ...row,
      clientDialects: [CHAT, MESSAGES, 'openai.responses'].map((clientDialectId) => ({ ...row.clientDialects[0], clientDialectId,
        nativeBatch: [{ operation: 'responses', status: 'supported', available: false, unavailableReason: 'credentials-unavailable' }],
      })),
    })),
  };
  await routeInventory(page, (route) => route.fulfill({ json: inventory }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  const groups = page.getByRole('region', { name: 'Routers', exact: true });
  const fast = groups.getByRole('row').filter({ has: page.getByText('aa/fast', { exact: true }) });
  await fast.getByText('0 of 3 routes serving', { exact: true }).waitFor();
  assert.equal(await fast.getByText('provider credentials are unavailable', { exact: false }).first().isVisible(), false);
  assert.ok((await fast.boundingBox()).height < 260, 'three dialects do not create a tall default row');
  if (shots) await groups.screenshot({ path: `${shots}/models-serving-summary.png`, animations: 'disabled' });
  const disclosure = fast.locator('summary').filter({ hasText: 'Serving details' });
  await disclosure.focus();
  await page.keyboard.press('Enter');
  for (const dialect of [CHAT, MESSAGES, 'openai.responses']) await fast.locator('details').getByText(dialect, { exact: true }).waitFor();
  await fast.getByText('provider credentials are unavailable', { exact: false }).first().waitFor();
  if (shots) await fast.screenshot({ path: `${shots}/models-serving-details.png`, animations: 'disabled' });
  await page.keyboard.press('Enter');
  assert.equal(await fast.locator('details').getAttribute('open'), null);
  if (shots) {
    await chooseTheme(page, 'Dark');
    await groups.screenshot({ path: `${shots}/models-serving-summary-dark.png`, animations: 'disabled' });
  }
});

test('Routers list your own and the built-in ones, with plain strategies, member chips, serving state and stale reasons', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  const own = page.getByRole('table', { name: 'Your routers', exact: true });
  const builtIn = page.getByRole('table', { name: 'Built-in routers', exact: true });
  const team = own.getByRole('row').filter({ has: page.getByText('team-fb', { exact: true }) });
  await team.getByText('In order', { exact: true }).waitFor();
  await team.getByText('Up to 2 attempts', { exact: true }).waitFor();
  await team.getByText('Internal ID team', { exact: true }).waitFor();
  assert.deepEqual(await team.locator('.rt-chain .tag').allInnerTexts(), ['fixture-sol', 'fixture-haiku']);
  await team.locator('.rt-chain').getByText('then', { exact: true }).waitFor();
  await team.getByText('serving', { exact: false }).first().waitFor();
  assert.equal(await team.getByText('fixture-sol ready · fixture-haiku not ready', { exact: true }).isVisible(), false, 'candidate diagnostics start collapsed');
  await team.locator('summary').filter({ hasText: 'Serving details' }).click();
  await team.getByText('fixture-sol ready · fixture-haiku not ready', { exact: true }).waitFor();
  const fast = builtIn.getByRole('row').filter({ has: page.getByText('aa/fast', { exact: true }) });
  await fast.getByText('Cheapest', { exact: true }).waitFor();
  await fast.getByText('Lowest reviewed price', { exact: true }).waitFor();
  await fast.getByText('Not serving', { exact: true }).waitFor();
  await fast.locator('summary').filter({ hasText: 'Serving details' }).click();
  await fast.getByText('not serving (no-qualifying-member)', { exact: false }).waitFor();
  assert.equal(await fast.getByRole('button', { name: /Edit|Delete/ }).count(), 0, 'a built-in router is not the operator\'s to edit');
  const spare = own.getByRole('row').filter({ has: page.getByText('spare', { exact: true }) });
  await spare.getByText(STALE).waitFor();
  await spare.getByText('No model ID yet: edit it to connect one').waitFor();
  const strategies = page.getByRole('region', { name: 'Routing strategies', exact: true });
  await strategies.getByRole('article', { name: 'In order', exact: true }).getByText('team-fb', { exact: true }).waitFor();
  await strategies.getByRole('article', { name: 'Cheapest', exact: true }).getByText('aa/fast', { exact: true }).waitFor();
  await strategies.getByRole('article', { name: 'Highest quality', exact: true }).getByText('No routers yet', { exact: true }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/routing-tab.png`, fullPage: true, animations: 'disabled' });

  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fast.getByRole('switch', { name: 'List aa/fast in /v1/models', exact: true }).click();
  await fast.getByText('Hidden', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes: [{ kind: 'modelGroup', id: 'fast-group', listed: false, expected: { enabled: true, listed: true } }] });
});

test('Models checkbox batch combines reviewed Groups and both router origins in one save', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  const bar = page.locator('.models-save-bar');
  const sol = 'List sol-chat in /v1/models';
  const labels = ['List aa/fast in /v1/models', 'List team-fb in /v1/models'];
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  const details = await modelDetails(page, 'fixture-sol');
  await details.getByRole('checkbox', { name: sol, exact: true }).uncheck();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await modelsTab(page, 'Routing');
  for (const name of labels) await page.getByRole('switch', { name, exact: true }).uncheck();
  await bar.getByText(/^3 rows changed\b/).waitFor();
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  assert.equal(await page.getByRole('button', { name: 'Edit router team-fb', exact: true }).isEnabled(), false);
  assert.equal(await page.getByRole('button', { name: 'Delete router team-fb', exact: true }).isEnabled(), false);
  if (shots) await page.screenshot({ path: `${shots}/batch-modelgroups-pending.png`, animations: 'disabled' });
  await bar.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const { changes } = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(changes.map(({ kind, id, listed, expected }) => ({ kind, id, listed, expected })), [
    { kind: 'group', id: 'sol-chat', listed: false, expected: { enabled: true, listed: true } },
    { kind: 'modelGroup', id: 'fast-group', listed: false, expected: { enabled: true, listed: true } },
    { kind: 'modelGroup', id: 'team', listed: false, expected: { enabled: true, listed: true } },
  ]);
  assert.ok(changes.every((change) => !('members' in change) && !('strategy' in change)), 'operator toggles send flags, never overwrite the saved definition');
  await modelGroupGatewayRoutes(page, { view: {
    ...MG_VIEW,
    intent: { ...MG_VIEW.intent, sourceEdits: { 'sol-chat': { listed: false } }, modelGroups: { ...MG_VIEW.intent.modelGroups, team: { ...TEAM_BODY, listed: false } } },
    modelGroups: MG_VIEW.modelGroups.map((group) => ['fast-group', 'team'].includes(group.modelGroupId) ? { ...group, listed: false } : group),
  } });
  await completeRequest(page, 0, { updated: 3 });
  await bar.waitFor({ state: 'hidden' });
  for (const name of labels) assert.equal(await page.getByRole('switch', { name, exact: true }).isChecked(), false);
  const saved = await modelDetails(page, 'fixture-sol');
  assert.equal(await saved.getByRole('checkbox', { name: sol, exact: true }).isChecked(), false);
});

test('Models checkbox batch save bar stays reachable on narrow screens, after scrolling, and in dark theme', async ({ t }) => {
  const page = await session(t);
  const fixture = await reviewedToggleScenario(page);
  const bar = page.locator('.models-save-bar');
  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await fixture.inDetails(0, () => fixture.listed().uncheck());
  for (const width of [1100, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await settlePlaygroundLayout(page);
    for (const atTop of [true, false]) {
      await page.locator('.main').evaluate((element, top) => { element.scrollTop = top ? 0 : element.scrollHeight; }, atTop);
      const bounds = await bar.boundingBox();
      assert.ok(bounds.x >= 64 && bounds.x + bounds.width <= width, `${width}px: save bar fits the content column`);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844, `${width}px: save bar stays within the viewport`);
      assert.ok(await bar.getByRole('button', { name: 'Save changes', exact: true }).isVisible());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    if (shots) await page.screenshot({ path: `${shots}/batch-save-bar-${width}.png`, animations: 'disabled' });
  }
  await chooseTheme(page, 'Dark');
  if (shots) await page.screenshot({ path: `${shots}/batch-save-bar-dark.png`, animations: 'disabled' });
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 0);
  await bar.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await bar.waitFor({ state: 'hidden' });
});

test('the router drawer saves its models in the order shown, resolves API formats itself, and keeps a refusal in the drawer', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router', exact: true });
  await dialog.getByLabel('Model ID').fill('aa/mine');
  await dialog.getByText('aa/ is kept for the built-in routers. Use a prefix of your own, like team/.').waitFor();
  await dialog.getByLabel('Model ID').fill('team-fb');
  await dialog.getByText('Another model already uses this ID.').waitFor();
  await dialog.getByLabel('Model ID').fill('fallback');
  assert.equal(await dialog.getByRole('button', { name: 'Add aa/fast', exact: true }).count(), 0, 'a router is never a member');
  await dialog.getByLabel('Search models').fill('terra');
  assert.deepEqual(await dialog.locator('.rt-pick').evaluateAll((picks) => picks.map((pick) => pick.getAttribute('aria-label'))), ['Add fixture-terra']);
  await dialog.getByRole('button', { name: 'Add fixture-terra', exact: true }).click();
  await dialog.getByLabel('Search models').fill('');
  for (const model of ['fixture-sol', 'fixture-haiku']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  await dialog.getByText('Messages is left out: fixture-terra doesn’t support it.').waitFor();
  assert.deepEqual(await dialog.locator('.rt-works .tag').allInnerTexts(), ['Chat Completions']);
  await dialog.getByRole('button', { name: 'Remove fixture-terra', exact: true }).click();
  assert.deepEqual(await dialog.locator('.rt-works .tag').allInnerTexts(), ['Messages', 'Chat Completions']);
  await dialog.getByRole('button', { name: 'Move fixture-haiku up', exact: true }).click();
  assert.deepEqual(await dialog.locator('.rt-member .rt-mid').allInnerTexts(), ['fixture-haiku', 'fixture-sol']);
  await dialog.getByText('Each request stops at the first model that answers.', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: 'Change', exact: true }).click();
  await dialog.getByRole('checkbox', { name: 'Timed out', exact: true }).uncheck();
  await dialog.getByLabel('Most attempts per request').fill('17');
  await dialog.getByText('Set attempts from 1 to 16.', { exact: true }).waitFor();
  await dialog.getByLabel('Most attempts per request').fill('2');

  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Haiku', exact: true }).waitFor();
  await dialog.getByRole('radio', { name: /^Cheapest/ }).check();
  await (await previewMembers(dialog)).getByLabel('Blended USD/million tokens: $1/M', { exact: true }).waitFor();
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Haiku', exact: true }).waitFor();
  assert.equal(await dialog.getByRole('radio', { name: /^Highest quality/ }).isEnabled(), true, 'a new router can rank by quality');
  await dialog.getByRole('radio', { name: /^In order/ }).check();
  if (shots) await dialog.screenshot({ path: `${shots}/router-drawer.png`, animations: 'disabled' });

  await deferRequests(page, '/control/compiled/model-groups/fallback', 'PUT');
  await dialog.getByRole('button', { name: 'Create router', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), {
    strategy: { reviewed: ORDERED },
    members: [{ sourceGroupIds: { [CHAT]: 'haiku-chat', [MESSAGES]: 'haiku-messages' } }, { sourceGroupIds: { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' } }],
    maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable', 'rate-limited'], enabled: true, listed: true,
  });
  const refusal = 'ModelGroup "fallback": member 1 names "haiku-chat" on openai.chat-completions, which is no reviewed Group on that client dialect';
  await completeRequest(page, 0, { error: { message: refusal, type: 'invalid_request_error' } }, 400);
  await dialog.getByRole('alert').filter({ hasText: refusal }).waitFor();
  assert.equal(await dialog.isVisible(), true, 'a refused router keeps its drawer open');

  for (const model of ['fixture-haiku', 'fixture-sol']) await dialog.getByRole('button', { name: `Remove ${model}`, exact: true }).click();
  await dialog.getByText('Add at least two models.', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Create router', exact: true }).isDisabled(), true);
});

test('a custom router opens with its saved body, and deleting it removes its model ID first', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: 'Edit router team-fb', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit team-fb', exact: true });
  assert.equal(await dialog.getByLabel('Model ID').inputValue(), 'team-fb');
  assert.equal(await dialog.getByLabel('Model ID').isDisabled(), true, 'clients already call it');
  await dialog.getByText('Internal ID: team', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('radio', { name: /^In order/ }).isChecked(), true);
  assert.deepEqual(await dialog.locator('.rt-member .rt-mid').allInnerTexts(), ['fixture-sol', 'fixture-haiku']);
  await dialog.getByText('Falls back on rate limits · up to 2 attempts', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  await deferRequests(page, '/control/compiled/addresses', 'PATCH');
  await deferRequests(page, '/control/compiled/model-groups/team', 'DELETE');
  await page.getByRole('button', { name: 'Delete router team-fb', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete router?', exact: true });
  await confirm.getByText('Clients calling it get an error from then on.', { exact: false }).waitFor();
  await confirm.getByRole('button', { name: 'Delete router', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes: [{ clientDialectId: CHAT, address: 'team-fb', entry: null }] },
    'the gateway refuses to delete a router a model ID still names');
  await completeRequest(page, 0, { updated: 1 });
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  const refusal = 'fixture refusal';
  await completeRequest(page, 1, { error: { message: refusal, type: 'invalid_request_error' } }, 400);
  await confirm.getByRole('alert').filter({ hasText: refusal }).waitFor();
});

test('a public model id is pointed at a ModelGroup from the address table, with no listing of its own', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  const fast = await modelDetails(page, 'aa/fast');
  await fast.getByText('fast-group', { exact: true }).first().waitFor();
  assert.equal(await fast.getByRole('button', { name: /Edit router/ }).count(), 0, 'built-in routers cannot be edited');
  await fast.getByRole('button', { name: 'Done', exact: true }).click();
  await modelRouteAction(page, 'fixture-haiku', CHAT);
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Routes to').selectOption('modelgroup:team');
  assert.equal(await dialog.getByLabel('Routes to').locator('option', { hasText: 'Router fast-group' }).count(), 0,
    'a built-in router is offered only at its own id');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByText(`fixture-haiku on ${CHAT} stops reaching fixture-haiku and reaches router "team".`).waitFor();
  await deferRequests(page, '/control/compiled/addresses', 'PATCH');
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes: [
    { clientDialectId: CHAT, address: 'fixture-haiku', entry: { target: { modelGroupId: 'team' }, replaces: 'haiku-chat' } },
  ] });
});

test('a router on a custom strategy can be edited, and says when its strategy is no longer saved', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, { view: {
    ...MG_VIEW,
    intent: { ...MG_VIEW.intent, modelGroups: { ...MG_VIEW.intent.modelGroups, team: { ...TEAM_BODY, strategy: { operator: 'fixture-strategy' } } } },
  } });
  await page.goto(new URL('/models/', base).href);
  const details = await modelDetails(page, 'team-fb');
  await details.getByRole('button', { name: 'Edit router', exact: true }).waitFor();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await modelsTab(page, 'Routing');
  await page.getByRole('table', { name: 'Your routers', exact: true }).getByText('fixture-strategy', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit router team-fb', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit team-fb', exact: true });
  assert.equal(await dialog.getByRole('radio', { name: /^Custom strategy/ }).isChecked(), true);
  await dialog.getByText('fixture-strategy isn’t saved on this gateway any more. Pick another strategy.').waitFor();
  await dialog.getByText('Choose how it should pick a model.', { exact: true }).waitFor();
});



test('a dry run the gateway refuses keeps the drawer on the form, with the refusal', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelRouteAction(page, 'fixture-haiku', CHAT);
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Routes to').selectOption('modelgroup:team');
  await deferRequests(page, '/control/compiled/addresses/preview', 'POST');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByRole('button', { name: 'Checking…', exact: true }).waitFor();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const refusal = 'public model id "fixture-haiku" names ModelGroup "team" on openai.chat-completions but Group "haiku-messages" on anthropic.messages';
  await completeRequest(page, 0, { error: { message: refusal, type: 'invalid_request_error' } }, 400);
  await dialog.getByRole('alert').filter({ hasText: refusal }).waitFor();
  await dialog.getByRole('button', { name: 'Review', exact: true }).waitFor();
});

test('a disabled router is shown as disabled, though its candidates are ready', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, { view: { ...MG_VIEW, modelGroups: MG_VIEW.modelGroups.map((group) => (group.modelGroupId === 'team' ? { ...group, enabled: false, listed: false } : group)) } });
  await routeInventory(page, (route) => route.fulfill({ json: { ...MG_INVENTORY,
    model_groups: MG_INVENTORY.model_groups.map((row) => (row.modelGroupId === 'admin-mg-team' ? { ...row, enabled: false, listed: false } : row)) } }));
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  const team = page.getByRole('region', { name: 'Routers', exact: true }).getByRole('row').filter({ has: page.getByText('team-fb', { exact: true }) });
  await team.getByText('Disabled', { exact: true }).waitFor();
  await team.locator('summary').filter({ hasText: 'Serving details' }).click();
  await team.getByText(`${CHAT}: disabled`, { exact: false }).waitFor();
  assert.equal(await team.getByText(`${CHAT}: serving`, { exact: false }).count(), 0);
});

const QUALITY = { modelGroupStrategyId: 'model-group.quality.v1', modelGroupStrategyVersion: '2.0.0' };
const BEST_BODY = {
  strategy: { reviewed: QUALITY },
  members: [
    { sourceGroupIds: { [CHAT]: 'sol-chat' }, rankingVariantId: 'fixture-high' },
    { sourceGroupIds: { [CHAT]: 'haiku-chat' }, rankingVariantId: 'fixture-default' },
  ],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true,
};

test('a new router ranks by quality at the variant picked for each model, and says which model would answer now', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page);
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router', exact: true });
  const variantOf = (model) => dialog.getByLabel(`Variant to rank ${model} at`, { exact: true });
  await dialog.getByLabel('Model ID').fill('team/best');
  await dialog.getByRole('radio', { name: /^Highest quality/ }).check();
  for (const model of ['fixture-haiku', 'fixture-sol']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.getByText('For each model, pick the variant your requests run at.', { exact: false }).waitFor();

  await page.waitForFunction(() => document.querySelector('[aria-label="Variant to rank fixture-haiku at"]')?.value === 'fixture-default');
  assert.deepEqual(await variantOf('fixture-sol').locator('option').allInnerTexts(),
    ['Choose a variant', 'fixture-low · Intelligence Index 30', 'fixture-high · Intelligence Index 44.5'], 'a choice between efforts is the operator\'s');
  await previewMembers(dialog);
  await dialog.getByText('Choose the variant to rank fixture-sol at.', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Create router', exact: true }).isDisabled(), true);

  await variantOf('fixture-sol').selectOption('fixture-low');
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  await (await previewMembers(dialog)).getByLabel('Intelligence Index: 30 index', { exact: true }).waitFor();
  await variantOf('fixture-haiku').selectOption('fixture-off');
  await dialog.getByText('fixture-haiku is never picked. No published Intelligence Index.', { exact: true }).waitFor();
  await variantOf('fixture-haiku').selectOption('fixture-default');
  await variantOf('fixture-sol').selectOption('fixture-high');
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  await (await previewMembers(dialog)).getByLabel('Intelligence Index: 44.5 index', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('is never picked', { exact: false }).count(), 0);
  if (shots) {
    // Tall enough to show the whole drawer, the strategy's answer and the models' variants together.
    await page.setViewportSize({ width: 1280, height: 1200 });
    await dialog.screenshot({ path: `${shots}/router-quality.png`, animations: 'disabled' });
  }

  await deferRequests(page, '/control/compiled/model-groups/team-best', 'PUT');
  await dialog.getByRole('button', { name: 'Create router', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), {
    strategy: { reviewed: QUALITY },
    members: [
      { sourceGroupIds: { [CHAT]: 'haiku-chat', [MESSAGES]: 'haiku-messages' }, rankingVariantId: 'fixture-default' },
      { sourceGroupIds: { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' }, rankingVariantId: 'fixture-high' },
    ],
    maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable', 'rate-limited', 'timeout'], enabled: true, listed: true,
  });
});



test('a router saved by quality keeps its variants through both toggles and an edit that skips a model needing setup', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, {
    view: {
      ...MG_VIEW,
      intent: { ...MG_VIEW.intent, modelGroups: { ...MG_VIEW.intent.modelGroups, best: BEST_BODY } },
      modelGroups: [...MG_VIEW.modelGroups, { modelGroupId: 'best', origin: 'operator', enabled: true, listed: true, addresses: [] }],
    },
    // The Models page reports fixture-sol's Chat Completions route as needing setup.
    inventory: { ...MG_INVENTORY, data: MG_INVENTORY.data.map((group) => group.groupId === 'sol-chat' ? { ...group, available: false } : group) },
  });
  await page.goto(new URL('/models/', base).href);
  const dialog = page.getByRole('dialog');
  await modelsTab(page, 'Routing');

  await deferRequests(page, '/control/compiled/toggles', 'PATCH');
  await page.getByRole('switch', { name: 'List best in /v1/models', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes: [{ kind: 'modelGroup', id: 'best', listed: false, expected: { enabled: true, listed: true } }] });
  // Flag-only batches leave every member and ranking variant owned by the saved definition.
  const refuse = (index) => completeRequest(page, index, { error: { message: 'held for the test', type: 'invalid_request_error' } }, 400);
  await refuse(0);
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await page.getByRole('switch', { name: 'Enable best', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[1].body)), { changes: [{ kind: 'modelGroup', id: 'best', enabled: false, expected: { enabled: true, listed: true } }] });
  await refuse(1);
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await deferRequests(page, '/control/compiled/model-groups/best', 'PUT');

  await page.getByRole('button', { name: 'Edit router best', exact: true }).click();
  assert.equal(await dialog.getByRole('radio', { name: /^Highest quality/ }).isChecked(), true);
  assert.equal(await dialog.getByRole('radio', { name: /^In order/ }).isEnabled(), true, 'its strategy can change');
  assert.equal(await dialog.getByLabel('Model ID').isEnabled(), true, 'a router without a model ID can be given one');
  assert.equal(await dialog.getByLabel('Variant to rank fixture-sol at', { exact: true }).inputValue(), 'fixture-high');
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Haiku', exact: true }).waitFor();
  const ranks = await previewMembers(dialog);
  await ranks.getByRole('listitem').filter({ hasText: 'Fixture Labs Sol' }).getByRole('img', { name: 'Readiness unknown', exact: true }).waitFor();
  if (shots) {
    // Tall enough to show the whole drawer, the strategy's answer and the models' variants together.
    await page.setViewportSize({ width: 1280, height: 1200 });
    await dialog.screenshot({ path: `${shots}/router-needs-setup.png`, animations: 'disabled' });
  }

  await dialog.getByRole('button', { name: '+ Add model', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add fixture-terra', exact: true }).click();
  await dialog.getByText('The catalogue has no Intelligence Index for this model, so it’s never picked.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Remove fixture-terra', exact: true }).click();
  await dialog.getByRole('button', { name: 'Move fixture-haiku up', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { ...BEST_BODY, members: [BEST_BODY.members[1], BEST_BODY.members[0]] });
});

test('a router says who would answer on each API format when a model needs setup on one of them', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const both = { ...TEAM_BODY, members: [
    { sourceGroupIds: { [CHAT]: 'sol-chat', [MESSAGES]: 'sol-messages' } },
    { sourceGroupIds: { [CHAT]: 'haiku-chat', [MESSAGES]: 'haiku-messages' } },
  ] };
  await modelGroupGatewayRoutes(page, {
    view: {
      ...MG_VIEW,
      intent: { ...MG_VIEW.intent, modelGroups: { ...MG_VIEW.intent.modelGroups, both } },
      modelGroups: [...MG_VIEW.modelGroups, { modelGroupId: 'both', origin: 'operator', enabled: true, listed: true, addresses: [] }],
    },
    // fixture-sol is ready on Chat Completions and needs setup on Messages.
    inventory: { ...MG_INVENTORY, data: MG_INVENTORY.data.map((group) => group.groupId === 'sol-messages' ? { ...group, available: false } : group) },
  });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: 'Edit router both', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const answer = dialog.locator('.rt-preview-answer');
  const apis = dialog.getByRole('group', { name: 'Preview API', exact: true });
  await apis.getByRole('button', { name: 'Chat Completions', exact: true }).click();
  await answer.getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  const ranks = await previewMembers(dialog);
  await apis.getByRole('button', { name: 'Messages', exact: true }).click();
  await answer.getByRole('heading', { name: 'Fixture Labs Haiku', exact: true }).waitFor();
  await ranks.getByRole('listitem').filter({ hasText: 'Fixture Labs Sol' }).getByRole('img', { name: 'Readiness unknown', exact: true }).waitFor();
  await apis.getByRole('button', { name: 'Chat Completions', exact: true }).click();
  await ranks.getByRole('listitem').filter({ hasText: 'Fixture Labs Sol' }).getByRole('img', { name: 'Ready now', exact: true }).waitFor();
});

const fastOn = (clientDialectId) => ({ clientDialectId, address: 'aa/fast', groupId: 'fast-group', reviewedHolder: 'fast-group', sourceGroupId: null, modelGroupId: 'fast-group', origin: 'reviewed' });
const FAST_EVERYWHERE_VIEW = {
  ...MG_VIEW,
  addresses: [...MG_VIEW.addresses.filter((row) => row.address !== 'aa/fast'), fastOn(CHAT), fastOn(MESSAGES)],
  modelGroups: MG_VIEW.modelGroups.map((group) => (group.modelGroupId === 'fast-group'
    ? { ...group, addresses: [{ clientDialectId: CHAT, address: 'aa/fast' }, { clientDialectId: MESSAGES, address: 'aa/fast' }] } : group)),
};

test('an id a router holds is re-pointed on every client dialect it answers on, in one save', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const sent = await modelGroupGatewayRoutes(page, { view: FAST_EVERYWHERE_VIEW });
  await page.goto(new URL('/models/', base).href);
  await modelRouteAction(page, 'aa/fast', CHAT);
  const dialog = page.getByRole('dialog');
  await dialog.getByText(`aa/fast on ${MESSAGES}, ${CHAT}`, { exact: true }).waitFor();
  await dialog.getByText('This model ID uses the same router across API formats. To route to individual models, choose a target for each API format.').waitFor();
  assert.equal(await dialog.getByLabel('Routes to', { exact: true }).count(), 0);
  for (const clientDialectId of [MESSAGES, CHAT]) assert.equal(await dialog.getByLabel(`Routes to on ${clientDialectId}`).inputValue(), 'modelgroup:fast-group', clientDialectId);

  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByRole('alert').filter({ hasText: 'choose something this id does not already reach' }).waitFor();

  await dialog.getByLabel(`Routes to on ${MESSAGES}`).selectOption('sol-messages');
  await dialog.getByLabel(`Routes to on ${CHAT}`).selectOption('sol-chat');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  for (const clientDialectId of [MESSAGES, CHAT]) await dialog.getByText(`aa/fast on ${clientDialectId} stops reaching router "fast-group" and reaches fixture-sol.`).waitFor();
  const changes = [
    { clientDialectId: MESSAGES, address: 'aa/fast', entry: { target: { sourceGroupId: 'sol-messages' }, replaces: 'fast-group' } },
    { clientDialectId: CHAT, address: 'aa/fast', entry: { target: { sourceGroupId: 'sol-chat' }, replaces: 'fast-group' } },
  ];
  assert.deepEqual(sent, [{ changes }], 'the dry run is sent every client dialect at once');
  await deferRequests(page, '/control/compiled/addresses', 'PATCH');
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.pendingRequests[0].body)), { changes });
});

test('a rename onto a released reviewed id names its holder, and one onto an id in use points to Change routing', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await addressRoutes(page, ADDRESS_VIEW);
  const sent = await previewRoute(page);
  await page.goto(new URL('/models/', base).href);
  await modelRouteAction(page, 'fixture-haiku', CHAT, 'Rename');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('New public model ID').fill('fixture-sol');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByRole('alert').filter({ hasText: `fixture-sol already reaches something on ${CHAT}; use Change routing on fixture-sol instead` }).waitFor();
  assert.deepEqual(sent, [], 'nothing is sent for a rename the client refuses');

  await dialog.getByLabel('New public model ID').fill('fixture-terra');
  await dialog.getByRole('button', { name: 'Review', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).waitFor();
  assert.deepEqual(sent, [{ changes: [
    { clientDialectId: CHAT, address: 'fixture-haiku', entry: { target: null, replaces: 'haiku-chat' } },
    { clientDialectId: CHAT, address: 'fixture-terra', entry: { target: { sourceGroupId: 'haiku-chat' }, replaces: 'terra-chat' } },
  ] }]);
});

test('a gateway without routers shows no Routing tab', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await modelGroupGatewayRoutes(page, { capabilities: { ...MG_CAPABILITIES, modelGroups: false } });
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('region', { name: 'Models', exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Routing', exact: true }).count(), 0);
  await page.getByRole('button', { name: '+ Add model', exact: true }).click();
  assert.equal(await page.getByRole('dialog').getByRole('button', { name: /^Create a router/ }).count(), 0);
});

for (const dismissal of ['Escape', 'Close drawer', 'backdrop']) {
  test(`a mutation dismissed with ${dismissal} cannot close a newer drawer or reveal an obsolete token`, async ({ t }) => {
    const page = await session(t, {}, { masterKeyShell: true });
    await managementRoutes(page);
    await page.goto(new URL('/vkeys/', base).href);
    await page.getByText('No virtual keys yet', { exact: false }).waitFor();
    await deferRequests(page, '/control/virtual-keys', 'POST');
    const add = page.getByRole('button', {
      name: '+ Add virtual key',
      exact: true,
    });
    await add.click();
    const dialog = page.getByRole('dialog');
    await dialog
      .getByRole('button', { name: 'Create virtual key', exact: true })
      .click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    if (dismissal === 'Escape') await page.keyboard.press('Escape');
    else if (dismissal === 'backdrop')
      await page
        .locator('.drawer-backdrop')
        .click({ position: { x: 5, y: 5 } });
    else
      await dialog
        .getByRole('button', { name: dismissal, exact: true })
        .click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(
      await page.evaluate(() => window.pendingRequests[0].signal.aborted),
      true,
    );
    await add.click();
    await dialog
      .getByRole('button', { name: 'Create virtual key', exact: true })
      .click();
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    const minted = (token) => ({
      keyId: token,
      token,
      shownOnce: 'Offline fixture — shown once',
      allowedModels: [],
    });
    await completeRequest(page, 0, minted('obsolete-fixture-token'), 201);
    assert.equal(await dialog.isVisible(), true);
    assert.equal(
      await dialog.getByRole('button', { name: 'Saving…' }).isDisabled(),
      true,
    );
    assert.equal(await page.locator('.reveal').count(), 0);
    await completeRequest(page, 1, { error: { message: 'mint failed' } }, 500);
    await dialog
      .getByRole('alert')
      .filter({ hasText: 'mint failed' })
      .waitFor();
    await dialog
      .getByRole('button', { name: 'Create virtual key', exact: true })
      .click();
    await page.waitForFunction(() => window.pendingRequests.length === 3);
    await completeRequest(page, 2, minted('current-fixture-token'), 201);
    await dialog.waitFor({ state: 'hidden' });
    assert.match(
      await page.locator('.reveal').innerText(),
      /current-fixture-token/,
    );
    assert.doesNotMatch(await page.locator('.reveal').innerText(), /obsolete/);
  });
}

// What the gateway says each fixture provider is called, and where its keys come from.
const FIXTURE_PROVIDER_INFO = {
  openai: { id: 'openai', displayName: 'Fixture Open', apiKeyUrl: 'https://keys.example.test/open' },
  google: { id: 'google', displayName: 'Fixture Goo', apiKeyUrl: 'https://keys.example.test/goo' },
  anthropic: { id: 'anthropic', displayName: 'Fixture Anth', apiKeyUrl: null },
};
const withProviderInfo = (binding) => ({ ...binding, providerInfo: binding.providers.map((id) => FIXTURE_PROVIDER_INFO[id]) });

test('the Providers table shows each credential green or muted, connected first, with the gateway\'s names, Add key where none is set and Remove where the gateway stores one', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await page.route('**/control/keys', (route) => route.fulfill({ json: [
    { name: 'MY_OPENAI_KEY', source: 'unset', providers: ['openai'] },
    { name: 'GOOGLE_AI_API_KEY', source: 'environment', providers: ['google'] },
    { name: 'SHARED_SERVICE_KEY', source: 'store', providers: ['openai', 'anthropic'] },
    { name: 'SPARE_API_KEY', source: 'store', providers: [] },
  ].map(withProviderInfo) }));
  await page.goto(new URL('/providers/', base).href);
  const table = page.getByRole('table', { name: 'Providers', exact: true });
  const rows = table.locator('tbody tr');
  const secret = (row) => row.locator('td[data-label="Secret"]');
  const missing = rows.filter({ hasText: 'MY_OPENAI_KEY' });
  await secret(missing).getByText('Not configured', { exact: true }).waitFor();
  // Waited for, not counted at once: under load the row can render before its chip settles.
  await secret(missing).locator('.chip-err .status-dot.err').waitFor();
  assert.equal(await secret(missing).locator('.chip-err .status-dot.err').count(), 1, 'not configured where nothing satisfies the binding');
  assert.equal(await missing.getAttribute('class'), 'provider-row-unset', 'its row muted, not an error');
  assert.deepEqual(
    await table.locator('tbody td.mono').allTextContents(),
    ['GOOGLE_AI_API_KEY', 'SHARED_SERVICE_KEY', 'SPARE_API_KEY', 'MY_OPENAI_KEY'],
    'configured first, by the providers they feed, a key no provider claims last among them',
  );
  if (!userManagement) {
    assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Provider', 'Env-var name', 'Secret', 'Actions'], 'one table, with nothing of workspaces');
  }
  assert.equal(await missing.getByText('Fixture Open', { exact: true }).count(), 1);
  // Its key page is linked from the Add key drawer, not from the row.
  assert.equal(await table.getByRole('link', { name: /Get key/ }).count(), 0, 'no Get key link in the table');
  assert.equal(await missing.getByRole('button', { name: 'Add key for Fixture Open', exact: true }).count(), 1);
  assert.equal(await missing.getByRole('button', { name: /^Manage access/ }).count(), 0, 'a provider\'s access is offered once, on the row whose key connects it');
  assert.equal(await missing.getByRole('button').count(), 1);

  const environment = rows.filter({ hasText: 'GOOGLE_AI_API_KEY' });
  assert.equal(await secret(environment).getByText('From the environment', { exact: true }).count(), 1);
  assert.equal(await secret(environment).locator('.chip-ok .status-dot.ok').count(), 1, 'a key from the environment is configured');
  assert.equal(await environment.getByRole('button', { name: /^(Remove|Add key)/ }).count(), 0, 'nothing to add or remove: the environment supplies it');
  assert.equal(await environment.getByText(/set in the environment/).count(), 0, 'the Secret chip says where it comes from');

  const shared = rows.filter({ hasText: 'SHARED_SERVICE_KEY' });
  assert.equal(await secret(shared).getByText('Stored in the gateway', { exact: true }).count(), 1);
  assert.equal(await shared.getByText('Fixture Open, Fixture Anth', { exact: true }).count(), 1);
  assert.equal(await shared.getByRole('button', { name: 'Remove', exact: true }).count(), 1);
  assert.equal(await shared.getByRole('button', { name: /^(Remove|Add key)/ }).count(), 1);

  const spare = rows.filter({ hasText: 'SPARE_API_KEY' });
  assert.equal(await spare.getByText('Unmapped', { exact: true }).count(), 1);
  assert.equal(await spare.getByRole('button', { name: 'Remove', exact: true }).count(), 1);

  // A short subtitle, what the statuses mean, and the guide, in place of a paragraph about where secrets come from.
  const head = page.locator('#page-providers .page-head');
  assert.equal(await head.locator('p').innerText(), `The API keys the gateway uses for each upstream provider.${userManagement ? ' Set once for the organization; each workspace can turn a provider off.' : ''}`);
  if (userManagement) assert.match(await head.locator('.chip').innerText(), /^Shared by all workspaces( · showing .+)?$/);
  else assert.equal(await head.locator('.chip').count(), 0, 'no workspaces to be shared by');
  assert.equal(
    await page.locator('#page-providers .provider-notice').innerText(),
    userManagement
      ? 'Connected providers are listed first. Not configured means no key yet; Turned off means a workspace has turned it off.'
      : 'Connected providers are listed first. Not configured means no key yet.',
  );
  assert.equal(await page.locator('#page-providers .explainer').count(), 0);
  await head.getByRole('link', { name: /^Providers guide/ }).waitFor();
  for (const guide of [/^Providers & keys guide/, /^Custom middleware guide/]) assert.equal(await page.locator('#page-providers').getByRole('link', { name: guide }).count(), 0);
});

test('a provider row\'s Add key opens the Add key drawer on that row\'s binding', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await page.route('**/control/keys', (route) => route.fulfill({ json: [
    { name: 'MY_OPENAI_KEY', source: 'unset', providers: ['openai'] },
    { name: 'GOOGLE_AI_API_KEY', source: 'unset', providers: ['google'] },
  ].map(withProviderInfo) }));
  await page.goto(new URL('/providers/', base).href);
  const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  // The page's own Add key starts at the first binding with no key.
  await page.getByRole('button', { name: '+ Add key', exact: true }).click();
  assert.equal(await drawer.locator('select[name=binding]').inputValue(), 'MY_OPENAI_KEY');
  await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  await page.getByRole('table', { name: 'Providers', exact: true }).getByRole('button', { name: 'Add key for Fixture Goo', exact: true }).click();
  assert.equal(await drawer.locator('select[name=binding]').inputValue(), 'GOOGLE_AI_API_KEY');
  assert.equal(await drawer.locator('a[href="https://keys.example.test/goo"]').count(), 1, 'with the link to the provider\'s key page');
});

test('provider-key creation waits for credential inventory and recovers after retry', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  let unavailable = true;
  let releaseInitialInventory;
  const initialInventory = new Promise((resolve) => { releaseInitialInventory = resolve; });
  t.after(() => releaseInitialInventory());
  await page.route('**/control/keys', async (route) => {
    if (unavailable) {
      await initialInventory;
      return route.fulfill({ status: 503, json: { error: { message: 'credential inventory unavailable' } } });
    }
    return route.fulfill({ json: [{ name: 'MY_OPENAI_KEY', source: 'unset', providers: ['openai'] }] });
  });
  await page.goto(new URL('/providers/', base).href);
  const add = page.getByRole('button', { name: '+ Add key', exact: true });
  await page.locator('#page-providers').getByRole('status', { name: 'Loading', exact: true }).waitFor();
  assert.equal(await add.isDisabled(), true);
  releaseInitialInventory();
  await page.getByRole('alert').filter({ hasText: 'credential inventory unavailable' }).waitFor();
  assert.equal(await add.isDisabled(), true);
  unavailable = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.locator('#page-providers .tbl tbody tr').filter({ hasText: 'MY_OPENAI_KEY' }).waitFor();
  assert.equal(await add.isDisabled(), false);
  await add.click();
  const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  assert.equal(await drawer.getByRole('combobox', { name: 'Provider', exact: true }).inputValue(), 'MY_OPENAI_KEY');
  assert.equal(await drawer.locator('input[name=name]').count(), 0);
});

test('provider configuration shows required fields and edits saved settings without revealing credentials', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const binding = 'FIXTURE_PROVIDER_KEY';
  const setting = 'FIXTURE_PROVIDER_REGION';
  const alternate = 'FIXTURE_PROVIDER_ACCOUNT_KEY';
  const writes = [];
  await page.route('**/control/keys', (route) => {
    const configured = writes.length > 0;
    const region = { name: setting, label: 'Region', kind: 'setting', required: true, configured };
    return route.fulfill({ json: [{ name: binding, source: configured ? 'store' : 'unset', providers: ['fixture-provider'],
      providerInfo: [{ id: 'fixture-provider', displayName: 'Fixture Provider', apiKeyUrl: null }],
      configuration: [
        { id: 'key', label: 'API key', binding, fields: [{ name: binding, label: 'API key', kind: 'secret', required: true, configured }, region] },
        { id: 'account', label: 'Service-account key', binding: alternate, fields: [{ name: alternate, label: 'Service-account JSON', kind: 'secret-json', required: true, configured: false }, region] },
      ],
    }, ...(configured ? [{ name: setting, source: 'store', providers: ['fixture-provider'], fieldOnly: true,
      providerInfo: [{ id: 'fixture-provider', displayName: 'Fixture Provider', apiKeyUrl: null }],
      setting: { label: 'Region', value: 'us-west-2' } }] : [])] });
  });
  await page.route(`**/control/keys/${binding}`, (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { name: binding, set: true } });
  });
  await page.goto(new URL('/providers/', base).href);
  await page.getByRole('button', { name: 'Add key for Fixture Provider', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  const method = add.getByRole('combobox', { name: 'Configuration method' });
  await method.selectOption('account');
  assert.equal(await add.getByRole('textbox', { name: 'Service-account JSON' }).evaluate((input) => input.required), true);
  await method.selectOption('key');
  const region = add.getByRole('textbox', { name: 'Region', exact: true });
  assert.equal(await region.evaluate((input) => input.required), true);
  await region.fill('us-west-2');
  await add.getByLabel('API key', { exact: true }).fill('fixture-form-secret');
  await add.getByRole('button', { name: 'Save key', exact: true }).click();
  await add.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, [{ configuration: { method: 'key', settings: { [setting]: 'us-west-2' }, credentials: { [binding]: 'fixture-form-secret' } } }]);
  const row = page.getByRole('row').filter({ hasText: setting });
  await row.getByText('us-west-2', { exact: true }).waitFor();
  assert.equal(await row.getByText('Fixture Provider', { exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Edit key for Fixture Provider', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit provider key', exact: true });
  assert.equal(await edit.getByRole('textbox', { name: 'Region', exact: true }).inputValue(), 'us-west-2');
  assert.equal(await edit.getByLabel('API key', { exact: true }).inputValue(), '');
  assert.equal(await edit.getByLabel('API key', { exact: true }).evaluate((input) => input.required), false);
});

test('provider configuration sends a pasted service-account JSON without its final newline', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const binding = 'FIXTURE_SERVICE_ACCOUNT_JSON';
  // An invented service-account-shaped JSON credential with spaces in its private key; no key material.
  const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'fixture-project',
    private_key: 'fixture private key material with spaces', client_email: 'fixture-account@fixture.invalid' });
  const writes = [];
  await page.route('**/control/keys', (route) => route.fulfill({ json: [{ name: binding, source: 'unset', providers: ['fixture-provider'],
    providerInfo: [{ id: 'fixture-provider', displayName: 'Fixture Provider', apiKeyUrl: null }],
    configuration: [{ id: 'account', label: 'Service-account key', binding,
      fields: [{ name: binding, label: 'Service-account JSON', kind: 'secret-json', required: true, configured: false }] }],
  }] }));
  await page.route(`**/control/keys/${binding}`, (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { name: binding, set: true } });
  });
  await page.goto(new URL('/providers/', base).href);
  await page.getByRole('button', { name: 'Add key for Fixture Provider', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  // As a service-account file pastes: the JSON and the file's final newline.
  await add.getByRole('textbox', { name: 'Service-account JSON' }).fill(`${serviceAccount}\n`);
  await add.getByRole('button', { name: 'Save key', exact: true }).click();
  await add.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, [{ configuration: { method: 'account', settings: {}, credentials: { [binding]: serviceAccount } } }]);
});

for (const binding of [
  { name: 'MY_OPENAI_KEY', source: 'unset', providers: ['openai'] },
  { name: 'GOOGLE_AI_API_KEY', source: 'environment', providers: ['google'] },
  { name: 'SHARED_SERVICE_KEY', source: 'store', providers: ['openai', 'anthropic'] },
]) {
  test(`provider-key picker save preserves the binding ${binding.name}`, async ({ t }) => {
    const page = await session(t);
    await managementRoutes(page);
    let source = binding.source;
    await page.route('**/control/keys', (route) => route.fulfill({ json: [
      { name: binding.name, source, providers: binding.providers },
    ] }));
    const writes = [];
    await page.route(`**/control/keys/${binding.name}`, (route) => {
      writes.push({ method: route.request().method(), body: route.request().postDataJSON() });
      source = 'store';
      return route.fulfill({ json: { name: binding.name, set: true } });
    });
    await page.goto(new URL('/providers/', base).href);
    const row = page.locator('#page-providers .tbl tbody tr').filter({ hasText: binding.name });
    await row.waitFor();
    await page.getByRole('button', { name: '+ Add key', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
    assert.equal(await drawer.getByRole('combobox', { name: 'Provider', exact: true }).count(), 1);
    await drawer.locator('select[name=binding]').selectOption(binding.name);
    assert.equal(await drawer.locator('select[name=binding]').inputValue(), binding.name);
    assert.equal(await drawer.getByLabel('Env-var name', { exact: true }).count(), 0);
    assert.equal(await drawer.getByLabel('API key', { exact: true }).getAttribute('type'), 'password');
    await drawer.getByLabel('API key', { exact: true }).fill('test-only-placeholder');
    await drawer.getByRole('button', { name: 'Save key', exact: true }).click();
    await drawer.waitFor({ state: 'hidden' });
    assert.deepEqual(writes, [{ method: 'PUT', body: { value: 'test-only-placeholder' } }]);
    await row.getByText('Stored in the gateway', { exact: true }).waitFor();
    assert.equal(await page.getByText('test-only-placeholder', { exact: true }).count(), 0);
  });
}

test('provider-key picker chooses a missing configured provider and makes custom names explicit', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await page.route('**/control/keys', (route) => route.fulfill({ json: [
    { name: 'GOOGLE_AI_API_KEY', source: 'environment', providers: ['google'] },
    { name: 'MY_OPENAI_KEY', source: 'unset', providers: ['openai'] },
  ].map(withProviderInfo) }));
  await page.goto(new URL('/providers/', base).href);
  await page.locator('#page-providers .tbl tbody tr').filter({ hasText: 'MY_OPENAI_KEY' }).waitFor();
  await page.getByRole('button', { name: '+ Add key', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  const picker = drawer.locator('select[name=binding]');
  assert.equal(await picker.inputValue(), 'MY_OPENAI_KEY');
  assert.equal(await drawer.locator('a[href="https://keys.example.test/open"]').count(), 1);
  assert.equal(await drawer.locator('a[href="https://keys.example.test/goo"]').count(), 0);
  await drawer.getByLabel('API key', { exact: true }).fill('test-only-openai-placeholder');
  await picker.selectOption('GOOGLE_AI_API_KEY');
  assert.equal(await drawer.getByLabel('API key', { exact: true }).inputValue(), '');
  assert.equal(await drawer.locator('a[href="https://keys.example.test/open"]').count(), 0);
  assert.equal(await drawer.locator('a[href="https://keys.example.test/goo"]').count(), 1);
  await drawer.getByLabel('API key', { exact: true }).fill('test-only-google-placeholder');
  await picker.selectOption('');
  assert.equal(await drawer.getByLabel('API key', { exact: true }).inputValue(), '');
  await drawer.locator('input[name=name]').fill('SPARE_API_KEY');
  await drawer.getByLabel('API key', { exact: true }).fill('test-only-custom-placeholder');
  await deferRequests(page, '/control/keys/SPARE_API_KEY', 'PUT');
  await drawer.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.pendingRequests[0].body)), { value: 'test-only-custom-placeholder' });
  await completeRequest(page, 0, { name: 'SPARE_API_KEY', set: true });
  await drawer.waitFor({ state: 'hidden' });
});

test('provider-key replacement retains a failed draft and starts fresh after cancellation', async ({ t }) => {
  const page = await session(t);
  await page.addInitScript(() => localStorage.setItem('tokedex-key-aliases', JSON.stringify({ MY_OPENAI_KEY: 'Production account' })));
  await managementRoutes(page);
  await page.route('**/control/keys', (route) => route.fulfill({ json: [
    { name: 'MY_OPENAI_KEY', source: 'store', providers: ['openai'] },
  ] }));
  await page.goto(new URL('/providers/', base).href);
  await page.locator('#page-providers .tbl tbody tr').filter({ hasText: 'MY_OPENAI_KEY' }).waitFor();
  const add = page.getByRole('button', { name: '+ Add key', exact: true });
  await add.click();
  const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  await drawer.locator('select[name=binding]').selectOption('MY_OPENAI_KEY');
  await deferRequests(page, '/control/keys/MY_OPENAI_KEY', 'PUT');
  await drawer.getByLabel('API key', { exact: true }).fill('test-only-failed-placeholder');
  await drawer.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, { error: { message: 'credential save failed' } }, 503);
  await drawer.getByRole('alert').filter({ hasText: 'credential save failed' }).waitFor();
  assert.equal(await drawer.getByLabel('API key', { exact: true }).inputValue(), 'test-only-failed-placeholder');
  assert.equal(await drawer.getByRole('button', { name: 'Save key', exact: true }).isDisabled(), false);
  await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  await add.click();
  await drawer.locator('select[name=binding]').selectOption('MY_OPENAI_KEY');
  assert.equal(await drawer.locator('select[name=binding]').inputValue(), 'MY_OPENAI_KEY');
  assert.equal(await drawer.getByLabel('API key', { exact: true }).inputValue(), '');
  assert.equal(await drawer.getByRole('alert').filter({ hasText: 'credential save failed' }).count(), 0);
  await drawer.getByLabel('API key', { exact: true }).fill('test-only-current-placeholder');
  await drawer.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await completeRequest(page, 1, { name: 'MY_OPENAI_KEY', set: true });
  await drawer.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tokedex-key-aliases'))), { MY_OPENAI_KEY: 'Production account' });
});

test('an abandoned provider-key save cannot overwrite a newer browser alias', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  await page.goto(new URL('/providers/', base).href);
  // Not "No keys yet": with user management the workspace's providers replace it as soon as they are read.
  await page.getByRole('table', { name: 'Providers', exact: true }).waitFor();
  await deferRequests(page, '/control/keys/FIXTURE_KEY', 'PUT');
  const dialog = page.getByRole('dialog');
  for (const alias of ['obsolete alias', 'current alias']) {
    await page.getByRole('button', { name: '+ Add key', exact: true }).click();
    await dialog.locator('input[name=name]').fill('FIXTURE_KEY');
    await dialog.locator('input[name=value]').fill('test-only-placeholder');
    await dialog.getByText('Advanced settings', { exact: true }).click();
    await dialog.locator('input[name=alias]').fill(alias);
    await dialog.getByRole('button', { name: 'Save key', exact: true }).click();
    await page.waitForFunction(
      (count) => window.pendingRequests.length === count,
      alias === 'obsolete alias' ? 1 : 2,
    );
    if (alias === 'obsolete alias') await page.keyboard.press('Escape');
  }
  await completeRequest(page, 1, {});
  await dialog.waitFor({ state: 'hidden' });
  await completeRequest(page, 0, {});
  assert.deepEqual(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem('tokedex-key-aliases')),
    ),
    { FIXTURE_KEY: 'current alias' },
  );
});

test('management row mutations keep their own errors and ignore completions from a previous credential', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await managementRoutes(page);
  let rows = [
    {
      keyId: 'fixture-id',
      preview: 'fixture-preview',
      legacy: false,
      allowedModels: [],
    },
  ];
  await page.route('**/control/virtual-keys', (route) =>
    route.fulfill({ json: rows }),
  );
  await page.goto(new URL('/vkeys/', base).href);
  const remove = page.getByRole('button', { name: 'Remove', exact: true });
  await remove.waitFor();
  await deferRequests(page, '/control/virtual-keys/fixture-id', 'DELETE');
  await remove.click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, { error: { message: 'remove failed' } }, 503);
  const error = page
    .locator('#page-vkeys')
    .getByRole('alert')
    .filter({ hasText: 'remove failed' });
  await error.waitFor();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await remove.waitFor();
  assert.equal(await error.isVisible(), true);
  await remove.click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await signOut(page);
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await page.waitForFunction(() => window.pendingRequests[1].signal.aborted);
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.keyboard.press('Enter');
  await remove.waitFor();
  await remove.click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await completeRequest(
    page,
    1,
    { error: { message: 'obsolete removal' } },
    503,
  );
  assert.equal(await remove.isDisabled(), true);
  assert.equal(await page.locator('#page-vkeys').getByRole('alert').count(), 0);
  rows = [];
  await completeRequest(page, 2, {});
  await page.getByText('No virtual keys yet', { exact: true }).waitFor();
});

test('observability enable has its own pending/error/retry state, independent of list refresh', async ({ t }) => {
  const page = await session(t);
  let configEnabled = false;
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'disabled', configEnabled } }),
  );
  await page.goto(new URL('/observability/', base).href);
  await deferRequests(page, '/control/observability', 'PUT');
  const enable = page.getByRole('button', {
    name: 'Enable observability',
    exact: true,
  });
  await enable.waitFor();
  await enable.evaluate((button) => {
    button.click();
    button.click();
  });
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  assert.equal(
    await page.getByRole('button', { name: 'Enabling…' }).isDisabled(),
    true,
  );
  await completeRequest(page, 0, { error: { message: 'enable failed' } }, 503);
  const error = page.getByRole('alert').filter({ hasText: 'enable failed' });
  await error.waitFor();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.waitForFunction(
    () =>
      !document.querySelector('.page-head')?.textContent.includes('Loading'),
  );
  assert.equal(
    await error.isVisible(),
    true,
    'list refresh cannot erase mutation failure',
  );
  await error.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  assert.equal(await error.count(), 0);
  configEnabled = true;
  await completeRequest(page, 1, {});
  await page
    .getByText('Observability enabled — restart pending', { exact: true })
    .waitFor();
  assert.equal(await enable.count(), 0);
});

test('an obsolete enable response cannot change a newer operation after navigation', async ({ t }) => {
  const page = await session(t);
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'disabled', configEnabled: false } }),
  );
  await page.goto(new URL('/observability/', base).href);
  await deferRequests(page, '/control/observability', 'PUT');
  const enable = page.getByRole('button', {
    name: 'Enable observability',
    exact: true,
  });
  await enable.click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests[0].signal.aborted);
  await page.getByRole('link', { name: 'Observability', exact: true }).click();
  await enable.click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await completeRequest(
    page,
    0,
    { error: { message: 'obsolete enable failure' } },
    503,
  );
  assert.equal(
    await page.getByRole('button', { name: 'Enabling…' }).isDisabled(),
    true,
  );
  assert.equal(
    await page.locator('#page-observability').getByRole('alert').count(),
    0,
  );
  await completeRequest(
    page,
    1,
    { error: { message: 'current enable failure' } },
    503,
  );
  await page
    .getByRole('alert')
    .filter({ hasText: 'current enable failure' })
    .waitFor();
});

test('event detail and timeline retry independently, retaining summary and rejecting obsolete timeline errors', async ({ t }) => {
  const page = await session(t);
  const event = (sequence) => ({
    eventId: `event-${sequence}`,
    eventType: `fixture.event-${sequence}`,
    sequence,
    occurredAt: '2026-01-01T00:00:00Z',
    recordedAt: '2026-01-01T00:00:00Z',
    correlation: { operationId: 'fixture-operation' },
  });
  await page.route('**/control/v1/status', (route) =>
    route.fulfill({ json: {} }),
  );
  await page.route('**/control/v1/events?*', (route) =>
    route.fulfill({ json: { data: [event(1)] } }),
  );
  let detailReads = 0;
  await page.route('**/control/v1/events/event-1', (route) => {
    detailReads += 1;
    return route.fulfill(
      detailReads === 1
        ? { status: 503, json: { error: { message: 'detail failed' } } }
        : { json: event(1) },
    );
  });
  await page.goto(new URL('/events/?event=event-1', base).href);
  const dialog = page.getByRole('dialog');
  await dialog
    .getByRole('alert')
    .filter({ hasText: 'detail failed' })
    .waitFor();
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await dialog.getByText('fixture.event-1', { exact: true }).waitFor();
  await deferRequests(page, '/control/v1/events');
  await dialog.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(
    page,
    0,
    { error: { message: 'timeline failed' } },
    503,
  );
  await dialog
    .getByRole('alert')
    .filter({ hasText: 'timeline failed' })
    .waitFor();
  assert.equal(
    await dialog.getByRole('status', { name: 'Loading', exact: true }).count(),
    0,
  );
  await dialog.getByRole('tab', { name: 'Summary', exact: true }).click();
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.equal(
    await dialog.getByText('fixture.event-1', { exact: true }).isVisible(),
    true,
  );
  await dialog.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await dialog.getByRole('tab', { name: 'Summary', exact: true }).click();
  assert.equal(
    await page.evaluate(() => window.pendingRequests[1].signal.aborted),
    true,
  );
  await dialog.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await completeRequest(page, 2, { data: [event(9), event(2)] });
  await completeRequest(
    page,
    1,
    { error: { message: 'obsolete failure' } },
    503,
  );
  assert.deepEqual(
    await dialog.locator('tbody tr td:first-child').allTextContents(),
    ['2', '9'],
  );
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.equal(
    detailReads,
    2,
    'timeline retries never refetch successful detail',
  );
  await dialog.getByRole('tab', { name: 'Summary', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Timeline', exact: true }).click();
  assert.equal(
    await page.evaluate(() => window.pendingRequests.length),
    3,
    'successful timeline remains cached across tab switches',
  );
});

test('a control 401 keeps the page open while re-entry rejects, cancels, and accepts a candidate', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await routeEmptyInventory(page);
  await page.goto(new URL('/models/', base).href);
  await page.getByRole('heading', { name: 'Models & Routing', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Refresh', exact: true }).waitFor();
  await deferRequests(page, '/control/status');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, {}, 401);
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
  const banner = page.getByRole('alert').filter({ hasText: 'Master key rejected. Re-enter it.' });
  await banner.waitFor();
  assert.equal(await page.locator('.sb-status-text').innerText(), 'Key rejected');
  assert.equal(await page.locator('.sb-account-detail').innerText(), 'Key rejected', 'a failed session has visible text as well as a colored badge');
  assert.equal(await page.locator('.sb-status-dot.warn').count(), 1);
  for (const theme of ['light', 'dark']) {
    await chooseTheme(page, theme === 'dark' ? 'Dark' : 'Light');
    const contrasts = await page.locator('.sb-account-detail').evaluate((element) => {
      const style = getComputedStyle(element);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      function luminance(color) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const channels = Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).map((channel) => {
          const value = channel / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      }
      const foreground = luminance(style.color);
      return ['--sidebar-bg', '--surface-hover'].map((background) => {
        const value = luminance(style.getPropertyValue(background));
        return (Math.max(foreground, value) + 0.05) / (Math.min(foreground, value) + 0.05);
      });
    });
    for (const contrast of contrasts) assert.ok(contrast >= 4.5, `${theme}: warning text has at least 4.5:1 contrast on resting and hovered accounts (got ${contrast.toFixed(2)}:1)`);
  }
  await chooseTheme(page, 'Light');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await banner.getByRole('link', { name: 'Re-enter it.', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Re-enter master key', exact: true });
  await dialog.waitFor();
  const input = dialog.getByLabel('Master key', { exact: true });
  assert.equal(await input.inputValue(), '');

  await input.fill('wrong-master-key');
  await dialog.getByRole('button', { name: 'Update key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await completeRequest(page, 2, {}, 401);
  await dialog.getByRole('alert').filter({ hasText: 'was rejected' }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);

  await input.fill('cancelled-candidate');
  await dialog.getByRole('button', { name: 'Update key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 4);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.pendingRequests[3].signal.aborted);
  await completeRequest(page, 3, {});
  await banner.waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);

  await banner.getByRole('link', { name: 'Re-enter it.', exact: true }).click();
  await input.fill(key);
  await dialog.getByRole('button', { name: 'Update key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 5);
  await completeRequest(page, 4, {});
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await banner.count(), 0);
  assert.equal(await page.locator('.sb-status-text').innerText(), 'Signed in');
  assert.equal(await page.locator('.sb-status-dot.ok').count(), 1);
  await completeRequest(page, 1, {}, 401);
  assert.equal(await banner.count(), 0);
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
});

test('successful re-entry preserves an open management draft', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await managementRoutes(page);
  await page.goto(new URL('/providers/', base).href);
  await page.getByText('No keys yet', { exact: true }).waitFor();
  await page.getByRole('button', { name: '+ Add key', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Add provider key', exact: true });
  await drawer.locator('input[name=name]').fill('FIXTURE_KEY');
  await drawer.locator('input[name=value]').fill('test-only-placeholder');
  await drawer.getByText('Advanced settings', { exact: true }).click();
  await drawer.locator('input[name=alias]').fill('keep this draft');
  await deferRequests(page, '/control/keys/FIXTURE_KEY', 'PUT');
  await drawer.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, {}, 401);
  const banner = page.getByRole('alert').filter({ hasText: 'Master key rejected. Re-enter it.' });
  await banner.getByRole('link', { name: 'Re-enter it.', exact: true }).click();
  const reentry = page.getByRole('dialog', { name: 'Re-enter master key', exact: true });
  await deferRequests(page, '/control/status');
  await reentry.getByLabel('Master key', { exact: true }).fill(key);
  await reentry.getByRole('button', { name: 'Update key', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, {});
  await reentry.waitFor({ state: 'hidden' });
  assert.equal(await drawer.locator('input[name=name]').inputValue(), 'FIXTURE_KEY');
  assert.equal(await drawer.locator('input[name=value]').inputValue(), 'test-only-placeholder');
  assert.equal(await drawer.locator('input[name=alias]').inputValue(), 'keep this draft');
});

test('an upstream 502 stays inline and retains the authenticated Playground conversation', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.getByLabel('conversation', { exact: true }).check();
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, {
    choices: [{ message: { role: 'assistant', content: 'first reply' } }],
  });
  await page.locator('.conversation-thread').getByText('first reply').waitFor();
  await page.locator('#test-prompt').fill('second prompt');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await completeRequest(
    page,
    1,
    { error: { message: 'provider credential rejected', code: 'provider_configuration_error', type: 'api_error' } },
    502,
  );
  await page
    .locator('.pg-response-route [role=status]')
    .filter({ hasText: 'provider credential rejected' })
    .waitFor();
  assert.equal(await refusedBanner(page).count(), 0);
  await assertSessionKept(page);
  assert.match(await page.locator('.conversation-thread').innerText(), /first reply/);
});

test('an inference 401 shows the key banner and retains the authenticated Playground conversation', async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await seedConversation(page);
  await page.locator('#test-prompt').fill('second prompt');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await completeRequest(page, 1, { error: { message: 'caller key rejected' } }, 401);
  await page.getByRole('alert').filter({ hasText: 'Master key rejected. Re-enter it.' }).waitFor();
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
  assert.match(await page.locator('.conversation-thread').innerText(), /retained reply/);
});

// A model call never rides the session, so its refusal is the held key's alone.
sessionShellTest('an inference 401 replaces the held key, not the session, and keeps the Playground conversation', async ({ t }) => {
  const page = await session(t);
  await seedConversation(page);
  await page.locator('#test-prompt').fill('second prompt');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await completeRequest(page, 1, { error: { message: 'caller key rejected' } }, 401);
  await page.waitForFunction(() => document.querySelector('#sendBtn')?.disabled === false);
  assert.equal(playgroundMints.get(page).length, 2, 'the refused session key was replaced');
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Your session expired.' }).count(), 0);
  assert.equal(await page.locator('.dashboard-content').count(), 1);
  assert.match(await page.locator('.conversation-thread').innerText(), /retained reply/);
});

async function seedConversation(page) {
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.getByLabel('conversation', { exact: true }).check();
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, {
    choices: [{ message: { role: 'assistant', content: 'retained reply' } }],
  });
  await page.locator('.conversation-thread').getByText('retained reply').waitFor();
}

for (const target of [
  { name: 'control', path: '/control/observability', method: 'PUT' },
  { name: 'observability', path: '/observability/v1/status', method: 'GET' },
]) {
  test(`${target.name} 401 keeps the mounted dashboard session and Playground conversation`, async ({ t }) => {
    const page = await session(t);
    await seedConversation(page);
    await page.route('**/observability/v1/status', (route) =>
      route.fulfill({ json: { state: 'disabled', configEnabled: false } }),
    );
    await page.getByRole('link', { name: 'Observability', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh', exact: true }).waitFor();
    await deferRequests(page, target.path, target.method);
    if (target.name === 'control')
      await page.getByRole('button', { name: 'Enable observability', exact: true }).click();
    else await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    await completeRequest(page, 0, {}, 401);
    await refusedBanner(page).waitFor();
    await assertSessionKept(page);
    await page.getByRole('link', { name: 'Playground', exact: true }).click();
    await page.locator('.conversation-thread').waitFor();
    assert.match(await page.locator('.conversation-thread').innerText(), /retained reply/);
  });
}

{
  test('compiled picker uses public discovery, revalidates stale selections, and permits intentional direct IDs', async ({ t }) => {
    const page = await session(t, { 'test-model': 'disabled' });
    // Management includes rows that are deliberately absent from public discovery.
    const inventory = [
      {
        groupId: 'chat',
        publicModelId: 'chat-only',
        clientDialectId: 'openai.chat-completions',
        enabled: true,
        listed: true,
      },
      {
        groupId: 'disabled',
        publicModelId: 'disabled',
        clientDialectId: 'openai.chat-completions',
        enabled: false,
        listed: true,
      },
      {
        groupId: 'unlisted',
        publicModelId: 'unlisted',
        clientDialectId: 'openai.chat-completions',
        enabled: true,
        listed: false,
      },
      {
        groupId: 'unavailable',
        publicModelId: 'unavailable',
        clientDialectId: 'openai.chat-completions',
        enabled: true,
        listed: true,
        available: false,
      },
    ];
    await page.route('**/control/status', (route) =>
      route.fulfill({
        json: {
          virtualKeyCount: 0,
          keyNames: [],
          deploymentGroups: inventory,
          modelGroups: [],
        },
      }),
    );
    await routeInventory(page, (route) =>
      route.fulfill(
        { json: { data: inventory } },
      ),
    );
    const row = (id, dialect) => ({
      id,
      client_dialect_id: dialect,
    });
    let data = [
      row('chat-only', 'openai.chat-completions'),
      row('shared', 'openai.chat-completions'),
      row('shared', 'openai.responses'),
      row('messages-only', 'anthropic.messages'),
    ];
    let failure = false;
    await page.route('**/v1/models', (route) =>
      route.fulfill(
        failure
          ? {
              status: 503,
              json: { error: { message: 'discovery unavailable' } },
            }
          : { json: { object: 'list', data } },
      ),
    );
    await openPlayground(page);
    await page
      .getByText('so the Playground chose chat-only', { exact: false })
      .waitFor();
    assert.equal(
      await page.locator('#test-model').inputValue(),
      'chat-only',
      'a saved model this key cannot call is replaced, and the page says so',
    );
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    await page.locator('#test-model').click();
    // Native API/example options also have role=option; scope to the model list.
    const choices = page.locator('#test-model-listbox [role=option]');
    assert.deepEqual(
      await choices.allTextContents(),
      ['chat-only', 'shared'],
    );
    await page
      .locator('#test-model-listbox')
      .getByText('chat-only', { exact: true })
      .click();
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    assert.equal(await page.locator('.pg-model-notice').count(), 0, 'a pick clears the notice');
    await page.locator('#test-endpoint').selectOption('responses');
    assert.equal(
        await page.locator('#sendBtn').isDisabled(),
        true,
        'API switch invalidates incompatible selection',
      );
    await page.locator('#test-model').click();
    assert.deepEqual(
      await choices.allTextContents(),
      ['shared'],
    );
    await page
      .locator('#test-model-listbox')
      .getByText('shared', { exact: true })
      .click();
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    data = data.filter((item) => item.id !== 'shared');
    await page
      .getByRole('button', { name: 'Refresh models', exact: true })
      .click();
    await page
      .getByText('This ID is not listed for this API.', { exact: false })
      .waitFor();
    assert.equal(
      await page.locator('#test-model').inputValue(),
      'shared',
      'never retarget a model the person picked',
    );
    assert.equal(await page.locator('#sendBtn').isDisabled(), true);
    await openPlayground(page, { reload: true });
    await page
      .getByText('This ID is not listed for this API.', { exact: false })
      .waitFor();
    assert.equal(
      await page.locator('#sendBtn').isDisabled(),
      true,
      'stale saved choice remains flagged after reload',
    );
    await page.locator('#test-model').fill('unlisted');
    const direct = page.getByRole('checkbox', {
      name: /Use this ID directly/,
    });
    await direct.check();
    const sent = [];
    await page.route('**/v1/responses', (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({
        json: {
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'Offline direct reply' }],
            },
          ],
        },
      });
    });
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() =>
      document
        .querySelector('.pg-response-route')
        ?.textContent.includes('200 OK'),
    );
    assert.equal(
      sent[0].model,
      'unlisted',
      'direct addressing is not constrained by discovery',
    );
    failure = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page
      .getByText('Could not load public models:', { exact: false })
      .waitFor();
    assert.equal(
      await direct.isChecked(),
      false,
      'refresh invalidates direct-address confirmation',
    );
    assert.equal(await page.locator('#sendBtn').isDisabled(), true);
    await page.locator('#test-model').click();
    assert.deepEqual(
      await choices.allTextContents(),
      [],
      'no stale or management-inventory fallback on discovery failure',
    );
  });
}

test('Playground keeps long model suffixes visible on hover, keyboard selection and narrow screens', async ({ t }) => {
  const page = await session(t, {}, { hasTouch: true });
  const ids = ['first', 'second'].map((suffix) => `fixture/${'long'.repeat(24)}-${suffix}`);
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: ids.map((id) => ({ id })) } }));
  await openPlayground(page);
  const input = page.locator('#test-model');
  const options = page.locator('#test-model-listbox [role=option]');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await input.fill('fixture/');
    await options.last().waitFor();
    assert.deepEqual(await options.allTextContents(), ids);
    assert.ok(await page.locator('#pg-model-status').evaluate((status) => {
      const { left, right } = status.getBoundingClientRect();
      return status.scrollWidth <= status.clientWidth && ['button', 'label', 'input'].every((selector) => {
        const bounds = status.querySelector(selector)?.getBoundingClientRect();
        return bounds && bounds.width > 0 && bounds.left >= left && bounds.right <= right && bounds.right <= innerWidth;
      });
    }), 'refresh and direct-address controls fit within the page');
    const target = await options.last().boundingBox();
    await options.last().hover();
    assert.equal(await page.locator('#pg-model-full[role=tooltip]').textContent(), ids[1]);
    assert.deepEqual(await options.last().boundingBox(), target, 'hover keeps the same option under the pointer');
    assert.ok(await options.evaluateAll((rows) => rows.length === 2 && rows.every((row) => row.scrollWidth <= row.clientWidth)));
    assert.ok(await options.evaluateAll((rows) => rows.every((row) => {
      const { left, right, top, height } = row.getBoundingClientRect();
      return [left + 4, right - 4].every((x) => document.elementFromPoint(x, top + height / 2) === row);
    })), 'both edges of each option are reachable beside the navigation rail');
    await input.press('ArrowDown');
    assert.equal(await input.getAttribute('aria-activedescendant'), 'model-option-0');
    assert.equal(await page.locator('#pg-model-full').textContent(), ids[0]);
    assert.deepEqual(await options.last().boundingBox(), target, 'keyboard navigation keeps the list in place');
    await input.press('ArrowDown');
    await input.press('Enter');
    assert.equal(await input.inputValue(), ids[1]);
    assert.equal(await page.locator('#pg-model-full').textContent(), ids[1]);
    await input.click();
    await options.first().tap();
    assert.equal(await page.locator('#pg-model-full').textContent(), ids[0]);
  }
});

test('discovery transitions discard obsolete success and failure even when transport ignores abort', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page
    .getByText('Choices reflect public discovery for this API.')
    .waitFor();
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.discoveries = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/models')) return fetch(input, init);
      return new Promise((resolve, reject) => {
        window.discoveries.push({ resolve, reject, signal: init.signal });
      });
    };
  });
  const refresh = page.getByRole('button', {
    name: 'Refresh models',
    exact: true,
  });
  const status = page.locator('#pg-model-status');
  const choices = page.locator('#test-model-listbox [role=option]');
  async function settle(index, failure, id = 'fixture-model') {
    await page.evaluate(
      async ({ index, failure, id }) => {
        const request = window.discoveries[index];
        if (failure) request.reject(new Error('discovery failed'));
        else request.resolve(new Response(JSON.stringify({ data: [{ id }] })));
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      { index, failure, id },
    );
  }
  await refresh.click();
  await page.waitForFunction(() => window.discoveries.length === 1);
  await page.waitForFunction(() =>
    document
      .querySelector('#pg-model-status')
      ?.textContent?.includes('Loading public models'),
  );
  assert.match(await status.innerText(), /Loading public models/);
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.deepEqual(await choices.allTextContents(), []);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => window.discoveries.length === 2);
  assert.equal(
    await page.evaluate(() => window.discoveries[0].signal.aborted),
    true,
  );
  await settle(1, true);
  await page
    .getByText('Could not load public models:', { exact: false })
    .waitFor();
  await settle(0, false, 'obsolete-model');
  assert.match(await status.innerText(), /discovery failed/);
  assert.deepEqual(await choices.allTextContents(), []);
  const direct = page.getByRole('checkbox', {
    name: /Use this ID directly/,
  });
  await direct.check();
  assert.equal(
    await page.locator('#sendBtn').isEnabled(),
    true,
    'discovery failure still permits explicit direct addressing',
  );
  await refresh.click();
  await page.waitForFunction(() => window.discoveries.length === 3);
  await page.getByText('Loading public models…', { exact: false }).waitFor();
  assert.doesNotMatch(await status.innerText(), /discovery failed/);
  assert.equal(await direct.count(), 0);
  await refresh.click();
  await page.waitForFunction(() => window.discoveries.length === 4);
  await settle(3, false);
  await page
    .getByText('Choices reflect public discovery for this API.')
    .waitFor();
  await settle(2, true);
  assert.deepEqual(await choices.allTextContents(), ['fixture-model']);
  assert.doesNotMatch(await status.innerText(), /failed|Loading/);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
});

for (const lateFailure of [false, true]) {
  test(`execution stops without failure and ignores late ${lateFailure ? 'error' : 'success'} during a newer run`, async ({ t }) => {
    const page = await session(t);
    await openPlayground(page);
    await page
      .getByText('Choices reflect public discovery for this API.')
      .waitFor();
    await page.evaluate(() => {
      const fetch = window.fetch.bind(window);
      window.runs = [];
      window.fetch = (input, init) => {
        if (!String(input).endsWith('/v1/chat/completions'))
          return fetch(input, init);
        return new Promise((resolve, reject) => {
          window.runs.push({ resolve, reject, signal: init.signal });
        });
      };
    });
    const status = page.locator('.pg-response-route [role=status]');
    const send = page.locator('#sendBtn');
    async function settle(index, failure, text) {
      await page.evaluate(
        async ({ index, failure, text }) => {
          const run = window.runs[index];
          if (failure) run.reject(new Error(text));
          else
            run.resolve(
              new Response(
                JSON.stringify({
                  choices: [{ message: { role: 'assistant', content: text } }],
                }),
              ),
            );
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        { index, failure, text },
      );
    }
    await send.click();
    await page.waitForFunction(() => window.runs.length === 1);
    assert.equal(await status.innerText(), 'Running…');
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    assert.equal(await status.innerText(), 'Stopped');
    assert.equal(await status.getAttribute('class'), 'msg ');
    assert.equal(
      await page.evaluate(() => window.runs[0].signal.aborted),
      true,
    );
    await send.click();
    await page.waitForFunction(() => window.runs.length === 2);
    await settle(0, lateFailure, 'obsolete reply');
    assert.equal(await status.innerText(), 'Running…');
    assert.equal(await send.isDisabled(), true);
    assert.equal(await page.locator('#test-output').innerText(), '');
    await settle(1, true, 'current failure');
    await status.filter({ hasText: 'current failure' }).waitFor();
    assert.match(await status.getAttribute('class'), /error/);
    await send.click();
    await page.waitForFunction(() => window.runs.length === 3);
    assert.equal(await status.getAttribute('class'), 'msg ');
    await settle(2, false, 'current reply');
    await status.filter({ hasText: '200 OK' }).waitFor();
    assert.equal(
      await page.locator('#test-output').innerText(),
      'current reply',
    );
    assert.equal(await send.isEnabled(), true);
  });
}

test('leaving Playground aborts a pending JSON body without overwriting the shared session on return', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page
    .getByText('Choices reflect public discovery for this API.')
    .waitFor();
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/chat/completions'))
        return fetch(input, init);
      if (window.pendingBody) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'New session reply',
                  },
                },
              ],
            }),
          ),
        );
      }
      window.pendingSignal = init.signal;
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              window.pendingBody = controller;
            },
          }),
        ),
      );
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingBody);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.waitForFunction(() => window.pendingSignal.aborted);
  await page.getByRole('link', { name: 'Playground', exact: true }).click();
  await page.locator('#sendBtn').click();
  await page
    .locator('.pg-response-route .msg')
    .filter({ hasText: '200 OK' })
    .waitFor();
  await page.evaluate(async () => {
    window.pendingBody.enqueue(
      new TextEncoder().encode(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Obsolete page reply',
              },
            },
          ],
        }),
      ),
    );
    window.pendingBody.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(
    await page.locator('#test-output').innerText(),
    'New session reply',
  );
  assert.equal(
    await page.locator('.pg-response-route .msg').innerText(),
    '200 OK',
  );
});

for (const staleStatus of [200, 401]) test(`sign out aborts Playground work and a late ${staleStatus} cannot affect the new session`, async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await page.goto(new URL('/playground/', base).href);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await signOut(page);
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await page.waitForFunction(() => window.pendingRequests[0].signal.aborted);
  await page.getByLabel('Master key', { exact: true }).fill(key);
  await page.keyboard.press('Enter');
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await completeRequest(page, 0, {
    choices: [{ message: { role: 'assistant', content: 'obsolete' } }],
  }, staleStatus);
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Master key rejected. Re-enter it.' }).count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tokedex-master-key')), key);
  assert.equal(await page.locator('#test-output').innerText(), '');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  const status = page.locator('.pg-response-route [role=status]');
  assert.equal(await status.innerText(), 'Running…');
  await completeRequest(page, 1, {
    choices: [{ message: { role: 'assistant', content: 'current' } }],
  });
  await status.filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'current');
});

for (const edit of ['unchanged', 'new draft', 'edit and restore', 'example']) {
  test(`conversation completion respects prompt ownership: ${edit}`, async ({ t }) => {
    const page = await session(t);
    await openPlayground(page);
    await page
      .getByText('Choices reflect public discovery for this API.')
      .waitFor();
    await page.getByLabel('conversation', { exact: true }).check();
    const prompt = page.locator('#test-prompt');
    await prompt.fill('first prompt');
    await deferRequests(page, '/v1/chat/completions', 'POST');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    if (edit === 'new draft' || edit === 'edit and restore')
      await prompt.fill('next prompt');
    if (edit === 'edit and restore') await prompt.fill('first prompt');
    if (edit === 'example')
      await page.locator('#example-select').selectOption('simple-chat');
    const expectedPrompt =
      edit === 'example'
        ? 'Explain what an API gateway does in one sentence.'
        : edit === 'unchanged'
          ? ''
          : edit === 'new draft'
            ? 'next prompt'
            : 'first prompt';
    await completeRequest(page, 0, {
      choices: [{ message: { role: 'assistant', content: 'first reply' } }],
    });
    assert.equal(await prompt.inputValue(), expectedPrompt);
    if (edit === 'unchanged') {
      await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
      assert.match(await page.locator('.conversation-thread').innerText(), /first reply/);
    } else {
      assert.equal(await page.evaluate(() => window.pendingRequests[0].signal.aborted), true);
      await assertPlaygroundCleared(page);
      assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
    }
  });
}

test('blank preview input survives editing and persisted reload for every API', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  // Discovery fills the model in an effect after its success message renders.
  // Let that selection finish before fill selects and replaces the input text.
  await page.waitForFunction(() => document.querySelector('#test-model')?.value === 'fixture-model');
  for (const endpoint of ['chat', 'responses', 'messages']) {
    await page.locator('#test-endpoint').selectOption(endpoint);
    await page.locator('#test-model').fill('  \t ');
    await page.locator('#test-prompt').fill(' \n  ');
    assert.equal(await page.locator('#test-model').inputValue(), '  \t ');
    assert.equal(await page.locator('#test-prompt').inputValue(), ' \n  ');
    await page.waitForFunction(() =>
      document.querySelector('.pg-preview-body')?.textContent.includes('MODEL'),
    );
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('tokedex-playground')));
    assert.equal(saved['test-model'], '  \t ');
    assert.equal(saved['test-prompt'], ' \n  ');
    assert.equal(saved['test-endpoint'], endpoint);
    await openPlayground(page, { reload: true });
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
    await page.waitForFunction(() =>
      document.querySelector('.pg-preview-body')?.textContent.includes('MODEL'),
    );
    assert.equal(await page.locator('#test-model').inputValue(), '  \t ');
    assert.equal(await page.locator('#test-prompt').inputValue(), ' \n  ');
    assert.equal(await page.locator('#test-endpoint').inputValue(), endpoint);
    await page.locator('#test-model').fill('edited-model');
    await page.locator('#test-prompt').fill('edited prompt');
    await page.waitForFunction(() =>
      document
        .querySelector('.pg-preview-body')
        ?.textContent.includes('edited-model'),
    );
    assert.match(
      await page.locator('.pg-preview-body').innerText(),
      /edited prompt/,
    );
  }
});

test('usage export keeps the loaded grouping while a new grouping is loading or fails', async ({ t }) => {
  const page = await session(t);
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'ok' } }),
  );
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  let fail = true;
  await page.route('**/observability/v1/usage?*', async (route) => {
    const groupBy = new URL(route.request().url()).searchParams.get('groupBy');
    if (groupBy === 'model' && fail) {
      await pending;
      return route.fulfill({
        status: 500,
        json: { error: { message: 'Delayed grouping failed' } },
      });
    }
    return route.fulfill({
      json: {
        groupBy,
        data: [{ name: `${groupBy}-only`, calls: 7 }],
        summary: { calls: 7 },
      },
    });
  });
  await page.goto(new URL('/usage/?groupBy=project', base).href);
  await page.getByRole('cell', { name: 'project-only', exact: true }).waitFor();
  const requested = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get('groupBy') === 'model',
  );
  await page.getByRole('button', { name: 'Model', exact: true }).click();
  await requested;
  async function expectExport(groupBy) {
    const exported = JSON.parse((await download(page, 'JSON')).text);
    assert.equal(exported.groupBy, groupBy);
    assert.equal(exported.rows[0].name, `${groupBy}-only`);
  }
  await expectExport('project');
  release();
  await page
    .getByRole('alert')
    .filter({ hasText: 'Delayed grouping failed' })
    .waitFor();
  await expectExport('project');
  fail = false;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('cell', { name: 'model-only', exact: true }).waitFor();
  await expectExport('model');
});

test('Playground active numeric ranges block Send and programmatic submit focuses the first invalid field', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model' });
  let sends = 0;
  await page.route('**/v1/chat/completions', (route) => {
    sends++;
    return route.fulfill({ json: { choices: [{ message: { content: 'ok' } }] } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  for (const [id, invalid] of [
    ['pg-temperature', '-0.1'], ['pg-temperature', '2.1'],
    ['pg-top-p', '-0.1'], ['pg-top-p', '1.1'],
    ['pg-max-tokens', '0'], ['pg-max-tokens', '1.5'],
    ['pg-seed', '1.5'],
    ['pg-top-logprobs', '-1'], ['pg-top-logprobs', '21'], ['pg-top-logprobs', '1.5'],
  ]) {
    if (id === 'pg-top-logprobs') await page.locator('#pg-logprobs').check();
    await page.locator(`#${id}`).fill(invalid);
    assert.equal(await page.locator('#sendBtn').isDisabled(), true, `${id}=${invalid}`);
    assert.equal(await page.locator(`#${id}`).getAttribute('aria-invalid'), 'true');
    assert.ok((await page.locator(`#${id}`).getAttribute('aria-describedby')).split(' ').includes(`${id}-error`));
    assert.ok((await page.locator(`#${id}-error`).innerText()).trim(), 'the invalid field explains its accepted values');
    assert.equal(await page.locator('#pg-validation-summary').isVisible(), true);
    await page.locator('#test-call-form').evaluate((form) => form.requestSubmit());
    await page.waitForFunction((id) => document.activeElement?.id === id, id);
    assert.equal(sends, 0);
    await page.locator(`#${id}`).fill('');
    assert.notEqual(await page.locator(`#${id}`).getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator(`#${id}-error`).isVisible(), false);
  }
  await page.locator('#pg-temperature').fill('0.37');
  await page.locator('#pg-top-p').fill('0.73');
  assert.equal(await page.locator('#sendBtn').isEnabled(), true, 'continuous decimals do not have step mismatch');
  await page.locator('#pg-seed').fill('1.5');
  await page.locator('#pg-top-logprobs').fill('21');
  await page.locator('#test-endpoint').selectOption('responses');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'Responses seed and logprobs are active and validate');
  await page.locator('#test-endpoint').selectOption('messages');
  assert.equal(await page.locator('#sendBtn').isEnabled(), true, 'unsupported Chat knobs do not invalidate Messages');
  assert.equal(await page.locator('#pg-validation-summary').isVisible(), false);
});

for (const invalid of ['-', '1e', '1e999']) test(`keyboard numeric bad input ${JSON.stringify(invalid)} blocks Send and programmatic submission until corrected`, async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model' });
  const requests = [];
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { choices: [{ message: { content: 'Numeric correction accepted' } }] } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  const input = page.locator('#pg-max-tokens');
  await input.pressSequentially(invalid);
  assert.deepEqual(await input.evaluate((input) => ({ value: input.value, badInput: input.validity.badInput })), { value: '', badInput: true });
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.equal(await input.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#pg-max-tokens-error').isVisible(), true);
  await page.locator('#test-prompt').focus();
  await page.locator('#test-call-form').evaluate((form) => form.requestSubmit());
  await page.waitForFunction(() => document.activeElement?.id === 'pg-max-tokens');
  assert.equal(requests.length, 0);
  await input.press('ControlOrMeta+A');
  await input.press('Backspace');
  assert.equal(await input.evaluate((input) => input.validity.badInput), false);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true, 'a genuinely blank optional input remains valid');
  assert.notEqual(await input.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#pg-max-tokens-error').isVisible(), false);
  await input.pressSequentially('7');
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].max_completion_tokens, 7);
});

for (const endpoint of ['chat', 'responses']) test(`Playground ${endpoint} dependent controls retain preferences without validating ignored values`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'pg-top-logprobs': '21', 'test-stream': true });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  const top = page.locator('#pg-top-logprobs');
  assert.equal(await top.isDisabled(), true);
  assert.equal(await top.inputValue(), '21');
  assert.equal(await page.locator('#pg-top-logprobs-reason').isVisible(), true);
  assert.notEqual(await top.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  assert.equal((await playgroundPreview(page)).top_logprobs, undefined);
  await page.locator('#pg-logprobs').check();
  assert.equal(await top.isEnabled(), true);
  assert.equal(await top.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  await top.fill('7');
  assert.equal((await playgroundPreview(page)).top_logprobs, 7);
  await page.locator('#pg-logprobs').uncheck();
  assert.equal(await top.isDisabled(), true);
  assert.equal(await top.inputValue(), '7');
  assert.equal((await playgroundPreview(page)).top_logprobs, undefined);
  await page.locator('#pg-logprobs').check();
  await page.locator('#test-endpoint').selectOption('messages');
  assert.equal(await top.isDisabled(), true);
  assert.equal(await top.inputValue(), '7');
  assert.equal((await playgroundPreview(page)).top_logprobs, undefined);
  assert.equal(await page.getByLabel('conversation', { exact: true }).isEnabled(), true);
  assert.equal(await page.locator('#pg-conversation-reason').count(), 0);
  await page.locator('#test-endpoint').selectOption(endpoint);
  assert.equal(await page.locator('#pg-logprobs').isChecked(), true);
  assert.equal(await top.inputValue(), '7');
  assert.equal((await playgroundPreview(page)).top_logprobs, 7);
  if (endpoint === 'chat') {
    await page.locator('#pg-tool').check();
    assert.equal(await page.locator('#test-stream').isDisabled(), true);
    assert.equal(await page.locator('#test-stream').isChecked(), false);
    assert.equal((await playgroundPreview(page)).stream, undefined);
    await page.locator('#pg-tool').uncheck();
    assert.equal(await page.locator('#test-stream').isChecked(), true);
    assert.equal((await playgroundPreview(page)).stream, true);
  }
});

for (const endpoint of ['chat', 'responses']) test(`${endpoint} accepts top logprobs zero and twenty in the public request`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'pg-logprobs': true });
  const requests = [];
  await page.route(`**/v1/${endpoint === 'chat' ? 'chat/completions' : 'responses'}`, (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: endpoint === 'chat' ? { choices: [{ message: { content: 'Boundary accepted' } }] } : { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Boundary accepted' }] }] } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  for (const boundary of [0, 20]) {
    await page.locator('#pg-top-logprobs').fill(String(boundary));
    assert.equal(await page.locator('#sendBtn').isEnabled(), true, `top_logprobs=${boundary} is valid`);
    const preview = await playgroundPreview(page);
    assert.equal(preview.top_logprobs, boundary);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.deepEqual(requests.at(-1), preview);
    assert.equal(requests.at(-1).top_logprobs, boundary);
    if (endpoint === 'responses') assert.deepEqual(requests.at(-1).include, ['reasoning.encrypted_content', 'message.output_text.logprobs']);
    else assert.equal(requests.at(-1).logprobs, true);
  }
  assert.equal(requests.length, 2);
});

for (const endpoint of ['chat', 'responses', 'messages']) test(`${endpoint} streamed Raw retains bounded native events and usage while Text accumulates deltas`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': true });
  const events = endpoint === 'responses' ? [
    { type: 'response.created', response: { id: 'fixture-response' } },
    ...Array.from({ length: 240 }, (_, sequence_number) => ({ type: 'response.output_text.delta', delta: 'a', sequence_number })),
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'a'.repeat(240) }] }], usage: { input_tokens: 3, output_tokens: 240 } } },
  ] : endpoint === 'messages' ? [
    { type: 'message_start', message: { id: 'fixture-message', usage: { input_tokens: 3 } } },
    ...Array.from({ length: 240 }, () => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } })),
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 240 } },
    { type: 'message_stop' },
  ] : [
    ...Array.from({ length: 240 }, () => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] })),
    { object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 3, completion_tokens: 240, total_tokens: 243 } },
  ];
  await page.route(`**/v1/${endpoint === 'chat' ? 'chat/completions' : endpoint}`, (route) => route.fulfill({
    contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  }));
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'a'.repeat(240));
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  const raw = JSON.parse(await page.locator('#test-output').innerText());
  assert.ok(Array.isArray(raw.events), 'Raw is an event history, not the extracted text');
  assert.ok(raw.events.length <= 200, 'event history is bounded');
  assert.ok(raw.droppedEvents > 0, 'truncation is explicit');
  assert.deepEqual(raw.events.slice(-2), events.slice(-2), 'native terminal types, finish metadata and usage survive unchanged');
});

test('Responses only labels an empty stream after EOF, not while awaiting its first output', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true });
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.fixtureStream = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"output":[]}}\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureStream);
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('response.created'));
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  assert.equal(await page.locator('#test-output').innerText(), '', 'in progress is not an empty completion');
  await page.evaluate(() => window.fixtureStream.close());
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'No text or tool calls returned.');
});

for (const type of ['response.failed', 'error']) test(`Responses terminal ${type} displays the native error instead of successful empty output`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true });
  const message = `Synthetic ${type} failure`;
  const event = type === 'response.failed'
    ? { type, response: { status: 'failed', output: [] }, error: { code: 'stream_error', type: 'api_error', message } }
    : { type, code: 'server_error', message, param: null };
  await page.route('**/v1/responses', (route) => route.fulfill({ contentType: 'text/event-stream', body: `event: ${type}\ndata: ${JSON.stringify(event)}\n\n` }));
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  const status = page.locator('.pg-response-route .msg');
  assert.equal(await status.innerText(), message);
  assert.equal(await status.evaluate((element) => element.classList.contains('error')), true);
  assert.doesNotMatch(await page.locator('#test-output').innerText(), /No text or tool calls returned/);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  assert.deepEqual(JSON.parse(await page.locator('#test-output').innerText()).events.at(-1), event);
});

test('Responses New conversation clears settled native history and edited results without a reload', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'pg-auto-run': false });
  const call = { type: 'function_call', id: 'native-item', call_id: 'original-call', name: 'get_weather', arguments: '{"location":"Oslo"}' };
  const requests = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { output: [call] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  await sendResults.waitFor();
  await page.getByLabel('Result for get_weather').fill('{"old":"discard this result"}');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  const reset = page.getByRole('button', { name: 'New conversation', exact: true });
  assert.equal(await reset.count(), 1, 'a pending Responses turn has an explicit escape without reloading');
  await reset.click();
  assert.equal(await sendResults.count(), 0);
  assert.equal(await reset.count(), 0);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.locator('#test-prompt').fill('Fresh request after reset');
  await page.locator('#sendBtn').click();
  await sendResults.waitFor();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].input, 'Fresh request after reset', 'no old native output or tool results are replayed');
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Oslo', 'old result edits are cleared even if the synthetic responder repeats its call id');
});

for (const failure of ['Stop', 'body error']) test(`Responses first-turn ${failure} discards provisional function calls and permits a fresh Send`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false });
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fixtureRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.fixtureRequests.push(JSON.parse(init.body));
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        if (window.fixtureRequests.length === 1) {
          window.partialResponsesBody = controller;
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"partial-item","call_id":"partial-call","name":"get_weather","arguments":""}}\n\ndata: {"type":"response.function_call_arguments.delta","item_id":"partial-item","output_index":0,"delta":"{\\"loc"}\n\n'));
        } else {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Fresh answer"}]}]}}\n\n'));
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('{"loc'));
  await page.getByLabel('Result for get_weather').fill('{"unfinished":"must not submit"}');
  if (failure === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click();
  else await page.evaluate(() => window.partialResponsesBody.error(new Error('Synthetic first-turn body error')));
  await page.locator('.pg-response-route .msg').filter({ hasText: failure === 'Stop' ? 'Stopped' : 'Synthetic first-turn body error' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Send tool results', exact: true }).count(), 0, 'an unfinished call is not a settled retry target');
  assert.equal(await page.getByRole('button', { name: 'New conversation', exact: true }).count(), 0);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.locator('#test-prompt').fill('A fresh prompt');
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  if (failure === 'Stop') await page.evaluate(async () => {
    window.partialResponsesBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"function_call","id":"obsolete-item","call_id":"obsolete-call","name":"obsolete","arguments":"{}"}]}}\n\n'));
    window.partialResponsesBody.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(await page.locator('#test-output').innerText(), 'Fresh answer');
  const requests = await page.evaluate(() => window.fixtureRequests);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].input, 'A fresh prompt');
  assert.equal(await page.getByRole('button', { name: 'Send tool results', exact: true }).count(), 0);
});

test('Responses streamed function-only output offers manual results and a genuinely empty completion is explicit', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false });
  const call = { type: 'function_call', id: 'item-not-call-id', call_id: 'original-call', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'preserved' } };
  const requests = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    const output = requests.length === 1 ? [call] : [];
    const events = requests.length === 1 ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: call.arguments },
      { type: 'response.output_item.done', output_index: 0, item: call },
    ] : [];
    events.push({ type: 'response.completed', response: { status: 'completed', output } });
    return route.fulfill({ contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  await sendResults.waitFor();
  assert.match(await page.locator('#test-output').innerText(), /tool_call: get_weather[\s\S]*Oslo/);
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Oslo');
  await page.getByLabel('Result for get_weather').fill('{"temp_c":5}');
  await sendResults.click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'No text or tool calls returned.');
  assert.deepEqual(requests[1].input.slice(1), [call, { type: 'function_call_output', call_id: 'original-call', output: '{"temp_c":5}' }]);
  assert.equal(await sendResults.count(), 0);
});

for (const stream of [false, true]) test(`Messages tool-only output renders native calls (${stream ? 'streamed' : 'buffered'})`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'messages', 'test-model': 'fixture-model', 'test-stream': stream, 'pg-auto-run': false });
  const content = [{ type: 'tool_use', id: 'messages-call', name: 'get_weather', input: { location: 'Oslo' } }];
  await page.route('**/v1/messages', (route) => route.fulfill(stream ? {
    contentType: 'text/event-stream', body: [
      { type: 'content_block_start', index: 2, content_block: { ...content[0], input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"location":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"Oslo"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_stop' },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  } : { json: { role: 'assistant', content } }));
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.pg-response-route .msg')?.textContent !== '');
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), 'Respond with tool results below');
  assert.equal(await page.locator('#test-output').innerText(), 'tool_call: get_weather\n\n{\n  "location": "Oslo"\n}');
  assert.equal(await page.locator('.tool-send-results').count(), 1, 'native Messages calls now support manual continuation');
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Oslo');
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  assert.match(await page.locator('#test-output').innerText(), /messages-call/);
});

test('frozen Responses settings are accessible, invalid deferred numbers cannot block replay, and edits apply to the next draft', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'pg-auto-run': false, 'pg-temperature': '0.2', 'pg-system': 'Original instructions' });
  const requests = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { output: requests.length === 1
      ? [{ type: 'function_call', id: 'frozen-item', call_id: 'frozen-call', name: 'lookup', arguments: '{}' }]
      : [{ type: 'message', content: [{ type: 'output_text', text: 'Original-settings answer' }] }] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const button = page.getByRole('button', { name: 'Send tool results', exact: true });
  await button.waitFor();
  await page.locator('#pg-system').fill('Next instructions');
  await page.locator('#pg-logprobs').check();
  for (const [id, value] of [['pg-temperature', '5'], ['pg-top-p', '-1'], ['pg-max-tokens', '-1'], ['pg-seed', '0.5'], ['pg-top-logprobs', '30']]) {
    await page.locator(`#${id}`).fill(value);
    assert.equal(await button.isEnabled(), true, `${id}: the frozen request never serializes this invalid draft number`);
    assert.equal(await page.locator(`#${id}`).getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator(`#${id}-error`).isVisible(), true);
  }
  await page.locator('#pg-temperature').fill('');
  await page.locator('#pg-temperature').pressSequentially('-');
  assert.equal(await page.locator('#pg-temperature').evaluate((element) => element.validity.badInput), true);
  assert.equal(await button.isEnabled(), true, 'native badInput also belongs to the deferred draft');
  const hint = page.locator('#pg-frozen-settings');
  assert.match(await hint.innerText(), /original request.*settings/i);
  assert.match(await hint.innerText(), /next.*request|new conversation/i);
  assert.ok((await page.locator('#pg-temperature').getAttribute('aria-describedby')).includes(await hint.getAttribute('id')));
  assert.ok((await page.locator('#pg-temperature').getAttribute('aria-describedby')).includes('pg-temperature-error'));
  assert.match(await page.locator('#pg-validation-summary').innerText(), /next fresh request.*still send tool results/i);
  const preview = await playgroundPreview(page);
  await button.click();
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(requests[1], preview);
  assert.equal(requests[1].temperature, 0.2);
  assert.equal(requests[1].instructions, 'Original instructions');
  assert.match(await page.locator('.pg-response-route .msg').innerText(), /original.*settings/i, 'a final answer remains explicitly tied to the original request');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'normal numeric validation resumes after the continuation');
  assert.match(await page.locator('#pg-validation-summary').innerText(), /Fix the highlighted parameters/i);
  for (const id of ['pg-top-p', 'pg-max-tokens', 'pg-seed', 'pg-top-logprobs']) await page.locator(`#${id}`).fill('');
  await page.locator('#pg-temperature').fill('0.9');
  assert.equal((await playgroundPreview(page)).instructions, 'Next instructions');
  assert.equal((await playgroundPreview(page)).temperature, 0.9);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  assert.equal(await page.locator('#pg-validation-summary').isVisible(), false);
});

test('fresh Responses provisional function calls never freeze byte-changing edits or accept a stale final 200', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false, 'pg-temperature': '0.2' });
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.provisionalSignal = init.signal;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.provisionalBody = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"partial-item","call_id":"partial-call","name":"lookup","arguments":""}}\n\n'));
      } })));
    };
  });
  await page.locator('#sendBtn').click();
  await page.getByLabel('Result for lookup').waitFor();
  await page.locator('#pg-temperature').fill('0.9');
  assert.equal(await page.evaluate(() => window.provisionalSignal.aborted), true);
  await page.evaluate(async () => {
    window.provisionalBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Answer at temperature 0.2"}]}]}}\n\n'));
    window.provisionalBody.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await assertPlaygroundCleared(page);
  assert.equal((await playgroundPreview(page)).temperature, 0.9);
});

sessionShellTest('current inference refusal shows its gateway reason and Raw but cannot retain prior-owner state', async ({ t }) => {
  const page = await session(t);
  await seedConversation(page);
  await page.locator('#test-prompt').fill('Refuse this request');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  const refusal = { error: { message: 'Synthetic current key refusal', code: 'key_refused' } };
  // No fresh session key can be made, so the refused one stays selected.
  await page.route('**/control/v1/playground-keys', (route) => route.fulfill({ status: 503, json: { error: { message: 'Fixture mint unavailable' } } }));
  await completeRequest(page, 1, refusal, 401);
  await page.locator('.key-picker-summary').filter({ hasText: 'refused (expired or revoked)' }).waitFor();
  assert.match(await page.locator('.pg-response-route .msg.error').innerText(), /Synthetic current key refusal/);
  assert.equal(await page.locator('#test-output').innerText(), '', 'no previous answer masquerades as the refusal');
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  assert.deepEqual(JSON.parse(await page.locator('#test-output').innerText()), refusal);
  await page.locator('#test-call-form').evaluate((form) => form.requestSubmit());
  assert.deepEqual(JSON.parse(await page.locator('#test-output').innerText()), refusal, 'a refused-key submit cannot erase the diagnostic');
  await addPlaygroundKey(page, formatAccessToken('ik', '2'.repeat(26), 'c'.repeat(43)));
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await assertPlaygroundCleared(page);
  assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
});

for (const sameKey of [false, true]) test(`Playground provider clears the previous owner after direct ${sameKey ? 'session' : 'key'} re-entry while away`, async ({ t }) => {
  const page = await session(t, {}, { masterKeyShell: true });
  await seedConversation(page);
  await page.route('**/observability/v1/status', (route) => route.fulfill({ status: 401, json: {} }));
  await page.getByRole('link', { name: 'Observability', exact: true }).click();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await refusedBanner(page).getByRole('link', { name: 'Re-enter it.', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Re-enter master key', exact: true });
  await page.route('**/control/status', (route) => route.fulfill({ json: {} }));
  await dialog.getByLabel('Master key', { exact: true }).fill(sameKey ? key : 'synthetic-replacement-master');
  await dialog.getByRole('button', { name: 'Update key', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Playground', exact: true }).click();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await assertPlaygroundCleared(page);
  assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
});

for (const completion of ['missing', 'late']) test(`Responses incremental tool arguments render with ${completion} completed event and preserve edited results`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false });
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.fixtureRequest = JSON.parse(init.body);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) { window.fixtureStream = controller; } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureStream);
  const call = { type: 'function_call', id: 'native-item', call_id: 'native-call', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'opaque' } };
  async function emit(event) {
    await page.evaluate((event) => window.fixtureStream.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)), event);
  }
  await emit({ type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } });
  await emit({ type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 0, delta: '{"location":' });
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('{"location":'));
  const result = page.getByLabel('Result for get_weather');
  await result.waitFor();
  await result.fill('{"edited":"while streaming"}');
  await emit({ type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 0, delta: '"Oslo"}' });
  await emit({ type: 'response.function_call_arguments.done', item_id: call.id, output_index: 0, name: call.name, arguments: call.arguments });
  await emit({ type: 'response.output_item.done', output_index: 0, item: call });
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('Oslo'));
  if (completion === 'late') await emit({ type: 'response.completed', response: { status: 'completed', output: [call], usage: { output_tokens: 4 } } });
  await page.evaluate(() => window.fixtureStream.close());
  const button = page.getByRole('button', { name: 'Send tool results', exact: true });
  await button.waitFor();
  await page.waitForFunction(() => !document.querySelector('.tool-send-results')?.disabled);
  assert.equal(await result.count(), 1, 'late snapshots do not duplicate the call');
  assert.equal(await result.inputValue(), '{"edited":"while streaming"}');
  assert.equal((await page.locator('#test-output').innerText()).match(/tool_call: get_weather/g)?.length, 1);
  await page.route('**/v1/responses', (route) => route.fulfill({ json: { output: [] } }));
  await page.evaluate(() => { window.fetch = async (input, init) => {
    window.followupRequest = JSON.parse(init.body);
    return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }; });
  await button.click();
  await page.waitForFunction(() => window.followupRequest);
  assert.deepEqual(await page.evaluate(() => window.followupRequest.input.slice(1)), [call, { type: 'function_call_output', call_id: 'native-call', output: '{"edited":"while streaming"}' }]);
});

test('Responses auto-run consumes live edited results at late completion and independently defaults other calls', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': true });
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fixtureRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.fixtureRequests.push(JSON.parse(init.body));
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        if (window.fixtureRequests.length === 1) window.fixtureStream = controller;
        else {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Live tool edits accepted"}]}]}}\n\n'));
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureStream);
  const calls = ['Oslo', 'Lima'].map((location, index) => ({ type: 'function_call', id: `native-item-${index}`, call_id: `original-call-${index}`, name: `get_weather_${index}`, arguments: JSON.stringify({ location }), extra_content: { fixture: 'opaque' } }));
  await page.evaluate((calls) => {
    for (const [output_index, item] of calls.entries()) {
      const event = { type: 'response.output_item.done', output_index, item };
      window.fixtureStream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    }
  }, calls);
  const result = page.getByLabel('Result for get_weather_0');
  await result.waitFor();
  await result.fill('{"edited":true}');
  assert.equal(await result.inputValue(), '{"edited":true}');
  await page.evaluate((output) => {
    window.fixtureStream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`));
    window.fixtureStream.close();
  }, calls);
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'Live tool edits accepted');
  const requests = await page.evaluate(() => window.fixtureRequests);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].input.slice(1), [
    ...calls,
    { type: 'function_call_output', call_id: 'original-call-0', output: '{"edited":true}' },
    { type: 'function_call_output', call_id: 'original-call-1', output: JSON.stringify({ location: 'Lima', temp_c: 22, condition: 'sunny', source: 'demo stub' }) },
  ]);
});

test('parallel manual tool defaults independently follow each call arguments in buffered Chat', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model', 'test-stream': true, 'pg-tool': true, 'pg-auto-run': false });
  const requests = [];
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { choices: [{ message: requests.length === 1 ? {
      content: null, tool_calls: ['Oslo', 'Lima'].map((location, i) => ({ id: `call-${i}`, type: 'function', function: { name: `weather_${i}`, arguments: JSON.stringify({ location }) } })),
    } : { content: 'Final weather' } }] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  await sendResults.waitFor();
  for (const [i, location] of ['Oslo', 'Lima'].entries())
    assert.equal(JSON.parse(await page.getByLabel(`Result for weather_${i}`).inputValue()).location, location);
  const preview = await playgroundPreview(page);
  assert.deepEqual(preview.messages.slice(-2).map((turn) => JSON.parse(turn.content).location), ['Oslo', 'Lima']);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.getByLabel('Result for weather_0').fill('{"edited":true}');
  await sendResults.click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Final weather');
  assert.equal(requests[0].stream, undefined, 'Chat tools stay intentionally buffered');
  assert.deepEqual(requests[1].messages.slice(-2).map((turn) => [turn.tool_call_id, JSON.parse(turn.content)]), [
    ['call-0', { edited: true }], ['call-1', { location: 'Lima', temp_c: 22, condition: 'sunny', source: 'demo stub' }],
  ]);
});

for (const stream of [false, true]) test(`Responses auto-run replays full native history through repeated rounds (${stream ? 'streamed' : 'buffered'})`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': stream, 'pg-tool': true, 'pg-auto-run': true, 'pg-temperature': '0.37', 'pg-max-tokens': '123' });
  const outputs = [0, 1].map((round) => [
    { type: 'reasoning', id: `reason-${round}`, encrypted_content: `opaque-${round}`, summary: [] },
    { type: 'function_call', id: `item-${round}`, call_id: `original-${round}`, name: 'get_weather', arguments: JSON.stringify({ location: round ? 'Lima' : 'Oslo' }), extra_content: { fixture: { signature: `signed-${round}` } } },
  ]);
  const requests = [], headers = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    headers.push(route.request().headers());
    const output = outputs[requests.length - 1] ?? [{ type: 'message', content: [{ type: 'output_text', text: 'Final after two tool rounds' }] }];
    const response = { status: 'completed', output };
    return route.fulfill(stream
      ? { contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n` }
      : { json: response });
  });
  await openPlayground(page);
  await page.locator('#test-prompt').fill('Compare weather in two places');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Final after two tool rounds');
  assert.equal(requests.length, 3);
  let input = [{ type: 'message', role: 'user', content: 'Compare weather in two places' }];
  for (let round = 0; round < 2; round++) {
    input = [...input, ...outputs[round], { type: 'function_call_output', call_id: `original-${round}`, output: JSON.stringify({ location: round ? 'Lima' : 'Oslo', temp_c: 22, condition: 'sunny', source: 'demo stub' }) }];
    assert.deepEqual(requests[round + 1].input, input);
    const { input: _input, ...options } = requests[round + 1];
    const { input: _firstInput, ...originalOptions } = requests[0];
    assert.deepEqual(options, originalOptions, 'every original request option is retained');
    assert.equal(options.previous_response_id, undefined);
    assert.equal(headers[round + 1]['x-tokedex-trajectory-id'], headers[0]['x-tokedex-trajectory-id']);
  }
  assert.match(await page.locator('.auto-run-note').innerText(), /2 tool rounds/);
  assert.equal(await page.getByRole('button', { name: 'Send tool results', exact: true }).count(), 0);
});

test('Responses auto-run stops at its round cap and offers a manual continuation with the full history', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'pg-auto-run': true });
  const requests = [], outputs = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    const n = requests.length;
    const output = n <= 5 ? [{ type: 'function_call', id: `item-${n}`, call_id: `original-${n}`, name: 'get_weather', arguments: JSON.stringify({ location: `Place ${n}` }) }] : [{ type: 'message', content: [{ type: 'output_text', text: 'Manually continued after cap' }] }];
    outputs.push(...output);
    return route.fulfill({ json: { output } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.locator('.auto-run-note').filter({ hasText: 'cap reached' }).waitFor();
  assert.equal(requests.length, 5, 'one initial turn plus four continuation rounds');
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Place 5');
  await page.getByLabel('Result for get_weather').fill('manual cap result');
  await page.getByRole('button', { name: 'Send tool results', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Manually continued after cap');
  assert.equal(requests.length, 6);
  assert.deepEqual(requests[5].input.filter((item) => item.type === 'function_call'), outputs.slice(0, 5));
  assert.deepEqual(requests[5].input.at(-1), { type: 'function_call_output', call_id: 'original-5', output: 'manual cap result' });
});

test('Messages sends stream:true and renders SSE deltas before stream completion', async ({ t }) => {
  const page = await session(t, {
    'test-endpoint': 'messages',
    'test-model': 'fixture-model',
  });
  await openPlayground(page);
  await page.locator('#test-endpoint').selectOption('messages');
  await page.locator('#test-stream').check();
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (String(input).endsWith('/v1/messages')) {
        window.fixtureRequest = JSON.parse(init.body);
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                window.fixtureStream = controller;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        );
      }
      return fetch(input, init);
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureRequest);
  assert.equal(await page.evaluate(() => window.fixtureRequest.stream), true);
  async function delta(text) {
    await page.evaluate(
      (text) =>
        window.fixtureStream.enqueue(
          new TextEncoder().encode(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\n`,
          ),
        ),
      text,
    );
  }
  await delta('First');
  await page.waitForFunction(
    () => document.querySelector('#test-output')?.textContent === 'First',
  );
  assert.equal(
    await page.getByRole('button', { name: 'Stop', exact: true }).isVisible(),
    true,
  );
  await delta(' second');
  await page.waitForFunction(
    () =>
      document.querySelector('#test-output')?.textContent === 'First second',
  );
  await page.evaluate(() => window.fixtureStream.close());
  await page
    .getByRole('button', { name: 'Stop', exact: true })
    .waitFor({ state: 'hidden' });

  await page.evaluate(() => {
    window.fixtureRequest = null;
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureRequest);
  await delta('Partial');
  await page.waitForFunction(
    () => document.querySelector('#test-output')?.textContent === 'Partial',
  );
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal(await page.locator('#test-output').innerText(), 'Partial');
  assert.equal(
    await page.locator('.pg-response-route .msg').innerText(),
    'Stopped',
  );
  await page.evaluate(() => {
    window.obsoleteStream = window.fixtureStream;
    window.fixtureRequest = null;
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.fixtureRequest);
  await page.evaluate(async () => {
    window.obsoleteStream.enqueue(
      new TextEncoder().encode(
        'data: {"delta":{"type":"text_delta","text":"obsolete"}}\n\n',
      ),
    );
    window.obsoleteStream.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(await page.locator('#test-output').innerText(), '');
  assert.equal(
    await page.locator('.pg-response-route .msg').innerText(),
    'Running…',
  );
  await delta('Replacement');
  await page.evaluate(() => window.fixtureStream.close());
  await page
    .locator('.pg-response-route .msg')
    .filter({ hasText: '200 OK' })
    .waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'Replacement');
});

for (const auto of [true, false]) test(`stopping a Responses ${auto ? 'automatic' : 'manual'} continuation after created retains retryable tools and ignores late stopped events`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': auto });
  await openPlayground(page);
  const originalOutput = [
    { type: 'reasoning', id: 'reasoning-original', encrypted_content: 'opaque-reasoning', summary: [] },
    { type: 'function_call', id: 'item-not-call-id', call_id: 'original-call-id', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'opaque-signed-content' } },
  ];
  await page.evaluate((output) => {
    const fetch = window.fetch.bind(window);
    window.fixtureRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.fixtureRequests.push(JSON.parse(init.body));
      const round = window.fixtureRequests.length;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        const emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        if (round === 2) {
          window.stoppedResponsesBody = controller;
          emit({ type: 'response.created', response: { id: 'stalled-response', status: 'in_progress', output: [] } });
        } else {
          emit({ type: 'response.completed', response: { status: 'completed', output: round === 1 ? output : [{ type: 'message', content: [{ type: 'output_text', text: 'Retried Responses answer' }] }] } });
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, originalOutput);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  const result = page.getByLabel('Result for get_weather');
  if (!auto) {
    await sendResults.waitFor();
    await result.fill('{"edited":"retain this exact result"}');
    await sendResults.click();
  }
  await page.waitForFunction(() => window.stoppedResponsesBody);
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('stalled-response'));
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  const status = page.locator('.pg-response-route .msg');
  await status.filter({ hasText: 'Stopped' }).waitFor();
  assert.equal(await sendResults.count(), 1, 'Stop retains the last settled tool turn after provisional created metadata');
  assert.equal(await sendResults.isEnabled(), true);
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  const retainedResult = await result.inputValue();
  if (auto) assert.equal(JSON.parse(retainedResult).location, 'Oslo');
  else assert.equal(retainedResult, '{"edited":"retain this exact result"}');
  await sendResults.click();
  await status.filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.fixtureRequests);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[1], 'retry replays the same original options and input, without duplicate appends');
  assert.deepEqual(requests[2].input.slice(1), [
    ...originalOutput,
    { type: 'function_call_output', call_id: 'original-call-id', output: retainedResult },
  ]);
  await page.evaluate(async () => {
    window.stoppedResponsesBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"function_call","id":"obsolete-item","call_id":"obsolete-call","name":"obsolete","arguments":"{}"}]}}\n\n'));
    window.stoppedResponsesBody.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  assert.equal(await page.locator('#test-output').innerText(), 'Retried Responses answer');
  assert.equal(await status.innerText(), '200 OK — original request settings; edits apply to the next request.');
  assert.equal(await sendResults.count(), 0, 'a delayed aborted catch cannot resurrect the original or obsolete calls');
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  assert.equal(await page.evaluate(() => window.fixtureRequests.length), 3);
});

test('a manual Responses continuation body failure retains edited results and retries the exact native history', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false, 'pg-temperature': '0.37', 'pg-max-tokens': '123', 'pg-seed': '9', 'pg-system': 'Keep the original instructions.' });
  await openPlayground(page);
  const originalOutput = [
    { type: 'reasoning', id: 'reasoning-original', encrypted_content: 'opaque-reasoning', summary: [] },
    { type: 'function_call', id: 'item-not-call-id', call_id: 'original-call-id', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'opaque-signed-content' } },
  ];
  await page.evaluate((output) => {
    const fetch = window.fetch.bind(window);
    window.fixtureRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.fixtureRequests.push(JSON.parse(init.body));
      const round = window.fixtureRequests.length;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        const emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        if (round === 2) {
          window.failedResponsesBody = controller;
          emit({ type: 'response.created', response: { id: 'failing-continuation', status: 'in_progress', output: [] } });
        } else {
          emit({ type: 'response.completed', response: { status: 'completed', output: round === 1 ? output : [{ type: 'message', content: [{ type: 'output_text', text: 'Retried after body failure' }] }] } });
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, originalOutput);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  const result = page.getByLabel('Result for get_weather');
  await sendResults.waitFor();
  const edited = '{"edited":"retain after a reader rejection"}';
  await result.fill(edited);
  await sendResults.click();
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('failing-continuation'));
  await page.evaluate(() => window.failedResponsesBody.error(new Error('Synthetic continuation body failure')));
  const status = page.locator('.pg-response-route .msg');
  await status.filter({ hasText: 'Synthetic continuation body failure' }).waitFor();
  assert.equal(await sendResults.count(), 1, 'a failed receive retains the last settled tool turn');
  assert.equal(await sendResults.isEnabled(), true);
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.equal(await result.inputValue(), edited);
  await sendResults.click();
  await status.filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.fixtureRequests);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[1], 'retry preserves every original request option without duplicate history');
  assert.equal(requests[2].temperature, 0.37);
  assert.equal(requests[2].max_output_tokens, 123);
  assert.equal(requests[2].seed, 9);
  assert.equal(requests[2].instructions, 'Keep the original instructions.');
  assert.deepEqual(requests[2].input.slice(1), [
    ...originalOutput,
    { type: 'function_call_output', call_id: 'original-call-id', output: edited },
  ]);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  assert.equal(await page.locator('#test-output').innerText(), 'Retried after body failure');
  assert.equal(await sendResults.count(), 0);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
});

test('stopping an auto-tool response preserves pending tools and cannot overwrite their retry', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page
    .getByText('Choices reflect public discovery for this API.')
    .waitFor();
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    let calls = 0;
    window.toolRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/chat/completions'))
        return fetch(input, init);
      calls += 1;
      window.toolRequests.push(JSON.parse(init.body));
      if (calls === 2) {
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                window.toolBody = controller;
              },
            }),
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [
              {
                message:
                  calls === 1
                    ? {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                          {
                            id: 'call_fixture',
                            type: 'function',
                            function: {
                              name: 'fixture_tool',
                              arguments: '{}',
                            },
                          },
                        ],
                      }
                    : { role: 'assistant', content: 'Retried tool reply' },
              },
            ],
          }),
        ),
      );
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.toolBody);
  const status = page.locator('.pg-response-route .msg');
  await status.filter({ hasText: 'Auto-running tools — round 1' }).waitFor();
  assert.equal(await page.getByLabel('Result for fixture_tool').count(), 1, 'the current round keeps its last settled tool action while awaiting the response');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal(await status.innerText(), 'Stopped');
  assert.equal(await page.locator('.auto-run-note').innerText(), '');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.equal(await page.locator('.tool-send-results').isEnabled(), true);
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  await page.locator('.tool-send-results').click();
  await status.filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.toolRequests);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[1], 'Stop retries the settled Chat tool call exactly once');
  await page.evaluate(async () => {
    window.toolBody.enqueue(
      new TextEncoder().encode(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Obsolete tool reply',
              },
            },
          ],
        }),
      ),
    );
    window.toolBody.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(
    await page.locator('#test-output').innerText(),
    'Retried tool reply',
  );
  assert.doesNotMatch(
    await page.locator('#page-playground').innerText(),
    /Obsolete/,
  );
  assert.equal(await status.innerText(), '200 OK');
  assert.equal(
    await page
      .getByRole('button', { name: 'Send tool results', exact: true })
      .count(),
    0,
  );
});

test('pending Chat tools are discarded when the conversation or API changes', async ({ t }) => {
  const page = await session(t, {
    'test-model': 'fixture-model',
    'pg-auto-run': false,
  });
  const requests = [];
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: requests.length === 1 ? null : 'Independent chat reply',
              tool_calls:
                requests.length === 1
                  ? [
                      {
                        id: 'call_fixture',
                        type: 'function',
                        function: {
                          name: 'fixture_tool',
                          arguments: '{}',
                        },
                      },
                    ]
                  : [],
            },
          },
        ],
      },
    });
  });
  for (const endpoint of ['responses', 'messages']) {
    await page.route(`**/v1/${endpoint}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({
        json:
          endpoint === 'responses'
            ? {
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'Responses reply' }],
                  },
                ],
              }
            : { content: [{ type: 'text', text: 'Messages reply' }] },
      });
    });
  }
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page
    .getByRole('button', { name: 'Send tool results', exact: true })
    .waitFor();
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  await page
    .getByRole('checkbox', { name: 'conversation', exact: true })
    .uncheck();
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.locator('#test-prompt').fill('Independent chat prompt');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(
    () =>
      document.querySelector('#test-output')?.textContent ===
      'Independent chat reply',
  );
  assert.deepEqual(requests.at(-1).messages, [
    { role: 'user', content: 'Independent chat prompt' },
  ]);
  await page
    .getByRole('checkbox', { name: 'conversation', exact: true })
    .check();
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  for (const endpoint of ['responses', 'messages']) {
    await page.locator('#test-endpoint').selectOption(endpoint);
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    assert.equal(
      await page
        .getByRole('button', { name: 'Send tool results', exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .getByRole('button', { name: 'New conversation', exact: true })
        .count(),
      0,
    );
    await page.locator('#test-prompt').fill(`${endpoint} prompt`);
    await page.locator('#sendBtn').click();
    await page.waitForFunction(
      (text) => document.querySelector('#test-output')?.textContent === text,
      endpoint === 'responses' ? 'Responses reply' : 'Messages reply',
    );
    assert.doesNotMatch(
      JSON.stringify(requests.at(-1)),
      /call_fixture|fixture_tool/,
    );
    await page.locator('#test-endpoint').selectOption('chat');
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    assert.doesNotMatch(await page.locator('#page-playground').innerText(), /fixture_tool/);
  }
});

test('Playground has no Optima handoff after a completed turn or a draft edit', async ({ t }) => {
  const page = await session(t);
  await seedConversation(page);
  const actions = page.getByRole('button', { name: /Optima/ });
  assert.equal(await actions.count(), 0);
  await page.locator('#test-prompt').fill('Another unsent question');
  assert.equal(await actions.count(), 0);
});

async function assertPlaygroundCleared(page) {
  assert.equal(await page.locator('#test-output').innerText(), '');
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), '');
  assert.equal(await page.locator('.tool-send-results').count(), 0);
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  assert.equal(await page.locator('#test-output').innerText(), 'null');
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
}

for (const change of ['prompt', 'model', 'system', 'parameter', 'API', 'example', 'conversation', 'new conversation']) {
  test(`Playground run ownership clears results on ${change} change`, async ({ t }) => {
    const page = await session(t);
    await seedConversation(page);
    await page.locator('.pg-trace-link').waitFor();
    if (change === 'prompt') await page.locator('#test-prompt').fill('Edited draft');
    if (change === 'model') await page.locator('#test-model').fill('another-fixture');
    if (change === 'system') await page.locator('#pg-system').fill('Edited system');
    if (change === 'parameter') await page.locator('#pg-temperature').fill('0.4');
    if (change === 'API') await page.locator('#test-endpoint').selectOption('responses');
    if (change === 'example') await page.locator('#example-select').selectOption('streaming-chat');
    if (change === 'conversation') await page.getByLabel('conversation', { exact: true }).uncheck();
    if (change === 'new conversation') await page.getByRole('button', { name: 'New conversation', exact: true }).click();
    await assertPlaygroundCleared(page);
    if (['API', 'example', 'conversation', 'new conversation'].includes(change))
      assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
  });
}

for (const state of ['completed', 'running', 'pending tools']) test(`Playground neutral selections preserve ${state} work`, async ({ t }) => {
  const page = await session(t, { 'pg-auto-run': false });
  await seedConversation(page);
  if (state !== 'completed') {
    await page.locator('#test-prompt').fill('Continue the fixture conversation');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    if (state === 'pending tools') {
      await completeRequest(page, 1, pendingToolReply);
      await page.getByLabel('Result for fixture_tool').fill('{"edited":"keep this result"}');
      await page.getByRole('button', { name: 'Send tool results', exact: true }).waitFor();
    }
  }
  const before = {
    text: await page.locator('#test-output').innerText(),
    preview: JSON.parse(await page.locator('.pg-preview-body').innerText()),
    turns: await page.locator('.conversation-thread .turn').allTextContents(),
    trace: await page.locator('.pg-trace-link').allTextContents(),
    message: await page.locator('.pg-response-route .msg').innerText(),
    preferences: await page.evaluate(() => localStorage.getItem('tokedex-playground')),
  };
  await page.locator('#test-model').click();
  await page.getByRole('option', { name: 'fixture-model', exact: true }).click();
  await page.locator('#example-select').evaluate((select) => {
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.equal(await page.locator('#test-output').innerText(), before.text);
  assert.deepEqual(JSON.parse(await page.locator('.pg-preview-body').innerText()), before.preview);
  assert.deepEqual(await page.locator('.conversation-thread .turn').allTextContents(), before.turns);
  assert.deepEqual(await page.locator('.pg-trace-link').allTextContents(), before.trace);
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), before.message);
  assert.equal(await page.evaluate(() => localStorage.getItem('tokedex-playground')), before.preferences);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), state === 'completed' ? 1 : 2);
  if (state === 'running') {
    assert.equal(await page.evaluate(() => window.pendingRequests[1].signal.aborted), false);
    await completeRequest(page, 1, { choices: [{ message: { role: 'assistant', content: 'Still the owning run' } }] });
    assert.equal(await page.locator('#test-output').innerText(), 'Still the owning run');
  } else if (state === 'pending tools') {
    assert.equal(await page.getByLabel('Result for fixture_tool').inputValue(), '{"edited":"keep this result"}');
    assert.equal(await page.getByRole('button', { name: 'Send tool results', exact: true }).isEnabled(), true);
  } else {
    await page.getByRole('tab', { name: 'Raw', exact: true }).click();
    assert.equal(JSON.parse(await page.locator('#test-output').innerText()).choices[0].message.content, 'retained reply');
  }
});


for (const staleStatus of [200, 401]) for (const change of ['prompt', 'API', 'example', 'parameter', 'conversation']) {
  test(`Playground run ownership ignores a late ${staleStatus} completion after ${change} edit and replacement run`, async ({ t }) => {
    const page = await session(t);
    await openPlayground(page);
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
    await deferRequests(page, '/v1/chat/completions', 'POST');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    if (change === 'prompt') await page.locator('#test-prompt').fill('Replacement draft');
    if (change === 'API') {
      await page.locator('#test-endpoint').selectOption('responses');
      await page.locator('#test-endpoint').selectOption('chat');
    }
    if (change === 'example') await page.locator('#example-select').selectOption('simple-chat');
    if (change === 'parameter') await page.locator('#pg-temperature').fill('0.4');
    if (change === 'conversation') await page.getByLabel('conversation', { exact: true }).check();
    assert.equal(await page.evaluate(() => window.pendingRequests[0].signal.aborted), true);
    await assertPlaygroundCleared(page);
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    await completeRequest(page, 0, staleStatus === 401 ? { error: { message: 'Obsolete key refusal' } } : { choices: [{ message: { role: 'assistant', content: 'Obsolete reply', tool_calls: [{ id: 'obsolete', type: 'function', function: { name: 'obsolete_tool', arguments: '{}' } }] } }] }, staleStatus);
    assert.equal(await page.locator('#test-output').innerText(), '');
    assert.equal(await page.locator('.pg-response-route .msg').innerText(), 'Running…');
    assert.equal(await page.locator('.pg-trace-link').count(), 0);
    assert.equal(await page.locator('.tool-send-results').count(), 0);
    await completeRequest(page, 1, { choices: [{ message: { role: 'assistant', content: 'Replacement reply' } }] });
    assert.equal(await page.locator('#test-output').innerText(), 'Replacement reply');
  });
}

test('Playground run ownership clears previous trace on start, failure and stop', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, { choices: [{ message: { role: 'assistant', content: 'Previous reply' } }] });
  await page.locator('.pg-trace-link').waitFor();
  // Submit without editing, so run-start itself must clear the old trace.
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(await page.locator('#test-output').innerText(), '');
  await completeRequest(page, 1, { error: { message: 'Fixture refusal' } }, 403);
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(await page.locator('.tool-send-results').count(), 0);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(await page.locator('#test-output').innerText(), '');
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), 'Stopped');
});

test('Playground response tabs support roving keyboard selection and panel relationships', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  const tabs = page.locator('.pg-response [role=tab]');
  assert.deepEqual(await tabs.evaluateAll((items) => items.map((item) => item.tabIndex)), [0, -1, -1]);
  assert.equal(await page.getByRole('tablist', { name: 'Response views' }).count(), 1);
  assert.equal(await tabs.evaluateAll((items) => items.every((item) => document.getElementById(item.getAttribute('aria-controls'))?.getAttribute('aria-labelledby') === item.id)), true);
  await tabs.nth(0).focus();
  for (const [key, index] of [['ArrowRight', 1], ['End', 2], ['ArrowRight', 0], ['ArrowLeft', 2], ['Home', 0]]) {
    await page.keyboard.press(key);
    assert.equal(await tabs.nth(index).getAttribute('aria-selected'), 'true');
    assert.equal(await tabs.nth(index).evaluate((item) => item === document.activeElement), true);
    const panel = page.getByRole('tabpanel');
    assert.equal(await panel.getAttribute('id'), await tabs.nth(index).getAttribute('aria-controls'));
    assert.equal(await panel.getAttribute('aria-labelledby'), await tabs.nth(index).getAttribute('id'));
  }
});

test('sign-in discovery remains neutral until the auth configuration is known', async ({ t }) => {
  const page = await loginPage(t);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.route('**/auth/v1/config', async (route) => {
    await pending;
    await route.fulfill({ status: 404, json: {} });
  });
  try {
    await page.goto(base);
    await page.getByRole('status').filter({ hasText: 'Checking sign-in' }).waitFor({ timeout: 3000 });
    assert.equal(await page.getByLabel('Master key', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Recovery settings', { exact: false }).count(), 0);
  } finally { release(); }
  await page.getByLabel('Master key', { exact: true }).waitFor();
});

sessionShellTest('Playground rejected keys cannot use direct ID admission while authorized unlisted IDs can', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  const pasted = formatAccessToken('ik', '2'.repeat(26), 'c'.repeat(43));
  await addPlaygroundKey(page, pasted);
  await page.locator('.key-picker-summary').filter({ hasText: 'pasted API key' }).waitFor();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.locator('#test-model').fill('unlisted-fixture');
  await page.getByLabel(/Use this ID directly/).check();
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.route('**/v1/chat/completions', (route) => route.fulfill({ json: { choices: [{ message: { role: 'assistant', content: 'Authorized unlisted reply' } }] } }));
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Authorized unlisted reply');
  await page.route('**/v1/chat/completions', (route) => route.fulfill({ status: 401, json: { error: { message: 'Fixture key rejected' } } }));
  await page.locator('#sendBtn').click();
  await page.locator('.key-picker-summary').filter({ hasText: 'refused (expired or revoked)' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Use the playground key', exact: true }).isVisible(), true, 'the session key is one click back');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(playgroundMints.get(page).length, 1, 'a refused pasted key is not replaced behind the person');
});

sessionShellTest('Playground replaces a refused session key with a fresh one, once', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model' });
  const fresh = formatAccessToken('ik', '1'.repeat(26), 'b'.repeat(43));
  await page.route('**/control/v1/playground-keys', (route) => {
    playgroundMints.get(page).push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: mintedPlaygroundKey(playgroundMints.get(page).length === 1 ? PLAYGROUND_KEY : fresh) });
  });
  await openPlayground(page);
  assert.deepEqual(playgroundMints.get(page), [{ workspaceId: 'ws_default', ttlSeconds: 3600 }], 'the key names no models: the gateway names every one it knows');
  const bearers = [];
  await page.route('**/v1/chat/completions', (route) => {
    const bearer = route.request().headers()['authorization'];
    bearers.push(bearer);
    return bearer === `Bearer ${PLAYGROUND_KEY}`
      ? route.fulfill({ status: 401, json: { error: { message: 'Fixture key revoked' } } })
      : route.fulfill({ json: { choices: [{ message: { role: 'assistant', content: 'Fresh key reply' } }] } });
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#sendBtn')?.disabled === false);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Fresh key reply');
  assert.deepEqual(bearers, [`Bearer ${PLAYGROUND_KEY}`, `Bearer ${fresh}`]);
  assert.equal(playgroundMints.get(page).length, 2);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(playgroundMints.get(page).length, 2, 'focus mints nothing');
});

sessionShellTest('Playground compact key management preserves active work and keeps the session key one click away', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model' });
  let discoveries = 0;
  await page.route('**/v1/models', (route) => {
    discoveries++;
    return route.fulfill({ json: { data: [{ id: 'fixture-model' }] } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(playgroundMints.get(page).length, 1, 'opening the Playground mints one key, with no clicks');
  const manage = page.getByRole('button', { name: 'Use a different key', exact: true });
  assert.equal(await manage.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.key-picker-management').isVisible(), false);
  const discoveryCount = discoveries;
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await manage.click();
  const close = page.getByRole('button', { name: 'Close', exact: true });
  assert.equal(await close.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByLabel('Paste an API key').isVisible(), true);
  await close.click();
  assert.equal(await page.locator('.key-picker-management').isVisible(), false);
  assert.equal(await page.evaluate(() => window.pendingRequests[0].signal.aborted), false, 'disclosure retains the owner');
  assert.equal(discoveries, discoveryCount, 'presentation changes do not rediscover models');
  await completeRequest(page, 0, { choices: [{ message: { content: 'Key management retained this run' } }] });
  assert.equal(await page.locator('#test-output').innerText(), 'Key management retained this run');
  await addPlaygroundKey(page, formatAccessToken('ik', '2'.repeat(26), 'c'.repeat(43)));
  await page.locator('.key-picker-summary').filter({ hasText: 'pasted API key' }).waitFor();
  await managePlaygroundKeys(page);
  const held = page.getByRole('group', { name: 'Held keys' });
  assert.equal(await held.getByRole('button', { name: /^Forget / }).count(), 1, 'only a pasted key can be forgotten');
  await held.getByRole('button', { name: /^Forget tokedex_ik_2/ }).click();
  await page.locator('.key-picker-summary').filter({ hasText: "This session's playground key" }).waitFor();
  // Forgetting the pasted key selects the session key at once; Send waits for that key's models to be listed again.
  await page.waitForFunction(() => document.querySelector('#sendBtn')?.disabled === false);
  assert.equal(playgroundMints.get(page).length, 1);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.equal(stored.includes('tokedex_ik_'), false, 'the compact presentation never persists held credentials');
});

sessionShellTest('Playground previews a pasted legacy API key with its complete public ID', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  const keyId = '2'.repeat(26);
  await addPlaygroundKey(page, `tokedex_vk_${keyId}_fixture-only-placeholder`);
  await page.locator('.key-picker-summary').filter({ hasText: `tokedex_vk_${keyId}… · pasted API key` }).waitFor();
});

sessionShellTest('Playground expired keys cannot use direct ID admission or attach late results', async ({ t }) => {
  const page = await session(t);
  // The first key ends in four seconds, and the gateway refuses the next.
  await page.route('**/control/v1/playground-keys', (route) => {
    playgroundMints.get(page).push(route.request().postDataJSON());
    return playgroundMints.get(page).length === 1
      ? route.fulfill({ status: 201, json: mintedPlaygroundKey(formatAccessToken('ik', '1'.repeat(26), 'b'.repeat(43)), 4000) })
      : route.fulfill({ status: 503, json: { error: { message: 'Fixture mint unavailable' } } });
  });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.locator('#test-model').fill('unlisted-fixture');
  await page.getByLabel(/Use this ID directly/).check();
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
  await page.evaluate(() => { window.fixtureNativeFetch = window.fetch; });
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await page.getByRole('button', { name: 'Try again', exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(playgroundMints.get(page).length, 2, 'the ended key was replaced once, and that failure waits for the person');
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.pendingRequests[0].signal.aborted), true);
  await completeRequest(page, 0, { choices: [{ message: { role: 'assistant', content: 'Expired key reply' } }] });
  await assertPlaygroundCleared(page);
  assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'expiry still blocks direct ID admission after the run is idle');
  const calls = [];
  await page.route('**/v1/chat/completions', (route) => { calls.push(route.request().url()); return route.abort(); });
  // Restore the native fetch so the deferred transport cannot conceal a submission.
  await page.evaluate(() => { window.fetch = window.fixtureNativeFetch; });
  await page.locator('#test-call-form').evaluate((form) => form.requestSubmit());
  await page.waitForTimeout(100);
  assert.deepEqual(calls, [], 'submission checks expiry even without a button click');
});

sessionShellTest('Playground run ownership invalidates completed and pending results when the held key changes', async ({ t }) => {
  const page = await session(t);
  await seedConversation(page);
  await addPlaygroundKey(page, formatAccessToken('ik', '2'.repeat(26), 'c'.repeat(43)));
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await assertPlaygroundCleared(page);
  assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
  await page.locator('#test-prompt').fill('Same request, different key');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await page.getByRole('button', { name: 'Use the playground key', exact: true }).click();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.evaluate(() => window.pendingRequests[1].signal.aborted), true);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await completeRequest(page, 1, { choices: [{ message: { role: 'assistant', content: 'Other key reply' } }] });
  assert.equal(await page.locator('#test-output').innerText(), '');
  await completeRequest(page, 2, { choices: [{ message: { role: 'assistant', content: 'Current key reply' } }] });
  assert.equal(await page.locator('#test-output').innerText(), 'Current key reply');
});

const pendingToolReply = {
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_owned', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] } }],
};

for (const endpoint of ['chat', 'responses', 'messages']) for (const change of ['draft', 'new conversation', 'API', 'example', 'failure']) {
  test(`Playground run ownership ${change === 'failure' ? 'retains retryable' : 'removes'} pending tools after ${change} (${endpoint})`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'pg-auto-run': false });
    await openPlayground(page);
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
    await deferRequests(page, endpoint === 'chat' ? '/v1/chat/completions' : `/v1/${endpoint}`, 'POST');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    await completeRequest(page, 0, endpoint === 'chat' ? pendingToolReply : endpoint === 'responses'
      ? { output: [{ type: 'function_call', id: 'opaque-item', call_id: 'call_owned', name: 'fixture_tool', arguments: '{}' }] }
      : { content: [{ type: 'tool_use', id: 'call_owned', name: 'fixture_tool', input: {} }] });
    await page.locator('.tool-send-results').waitFor();
    // Editing a pending result is not editing a new request: preserve its call ID.
    await page.getByLabel('Result for fixture_tool').fill('Edited tool result');
    assert.equal(await page.locator('.tool-send-results').count(), 1);
    if (change === 'draft') await page.locator('#test-prompt').fill('A new request');
    if (change === 'new conversation') await page.getByRole('button', { name: 'New conversation', exact: true }).click();
    if (change === 'API') await page.locator('#test-endpoint').selectOption(endpoint === 'chat' ? 'responses' : 'chat');
    if (change === 'example') await page.locator('#example-select').selectOption('simple-chat');
    if (change === 'failure') {
      await page.locator('.tool-send-results').click();
      await page.waitForFunction(() => window.pendingRequests.length === 2);
      const body = await page.evaluate(() => JSON.parse(window.pendingRequests[1].body));
      if (endpoint === 'chat') assert.deepEqual(body.messages.at(-1), { role: 'tool', tool_call_id: 'call_owned', content: 'Edited tool result' });
      else if (endpoint === 'responses') assert.deepEqual(body.input.at(-1), { type: 'function_call_output', call_id: 'call_owned', output: 'Edited tool result' });
      else assert.deepEqual(body.messages.at(-1), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_owned', content: 'Edited tool result' }] });
      await completeRequest(page, 1, { error: { message: 'Tool continuation refused' } }, 403);
      await page.locator('.pg-response-route .msg').filter({ hasText: 'Tool continuation refused' }).waitFor();
      assert.equal(await page.locator('.pg-trace-link').count(), 0);
      assert.equal(await page.locator('.tool-send-results').isEnabled(), true);
      assert.equal(await page.getByLabel('Result for fixture_tool').inputValue(), 'Edited tool result');
      await page.locator('.tool-send-results').click();
      await page.waitForFunction(() => window.pendingRequests.length === 3);
      assert.deepEqual(await page.evaluate(() => JSON.parse(window.pendingRequests[2].body)), body);
      await completeRequest(page, 2, endpoint === 'chat' ? { choices: [{ message: { role: 'assistant', content: 'Retry finished' } }] }
        : endpoint === 'responses' ? { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Retry finished' }] }] }
        : { content: [{ type: 'text', text: 'Retry finished' }] });
      assert.equal(await page.locator('#test-output').innerText(), 'Retry finished');
    } else await assertPlaygroundCleared(page);
    assert.equal(await page.locator('.tool-send-results').count(), 0);
    if (change !== 'failure') {
      assert.equal(await page.locator('.pg-trace-link').count(), 0);
      assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
    }
  });
}

test('Playground run ownership rejects an obsolete auto-tool round after editing the draft', async ({ t }) => {
  const page = await session(t);
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await deferRequests(page, '/v1/chat/completions', 'POST');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  await completeRequest(page, 0, pendingToolReply);
  await page.waitForFunction(() => window.pendingRequests.length === 2);
  await page.locator('#test-prompt').fill('Replacement during tools');
  assert.equal(await page.evaluate(() => window.pendingRequests[1].signal.aborted), true);
  await assertPlaygroundCleared(page);
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.pendingRequests.length === 3);
  await completeRequest(page, 1, pendingToolReply);
  assert.equal(await page.evaluate(() => window.pendingRequests.length), 3, 'no obsolete follow-up round');
  assert.equal(await page.locator('.tool-send-results').count(), 0);
  assert.equal(await page.locator('.pg-trace-link').count(), 0);
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), 'Running…');
  await completeRequest(page, 2, { choices: [{ message: { role: 'assistant', content: 'Replacement finished' } }] });
  assert.equal(await page.locator('#test-output').innerText(), 'Replacement finished');
});

for (const continuation of [false, true]) test(`integrated Responses navigation restores only settled state (${continuation ? 'continuation' : 'first turn'}) and ignores obsolete completion`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false, 'pg-new-trajectory': false });
  await openPlayground(page);
  const settled = [
    { type: 'reasoning', id: 'reasoning-owned', encrypted_content: 'opaque-fixture', summary: [] },
    { type: 'function_call', id: 'item-oslo', call_id: 'call-oslo', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'opaque-native' } },
  ];
  await page.evaluate(({ continuation, settled }) => {
    const fetch = window.fetch.bind(window);
    window.navigationRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.navigationRequests.push({ body: JSON.parse(init.body), signal: init.signal });
      const round = window.navigationRequests.length;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        const emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        if (round === (continuation ? 2 : 1)) {
          window.navigationBody = controller;
          emit({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'partial-item', call_id: 'partial-call', name: continuation ? 'get_time' : 'get_weather', arguments: '' } });
          emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'partial-item', delta: continuation ? '{"ci' : '{"loc' });
        } else {
          emit({ type: 'response.completed', response: { output: continuation && round === 1 ? settled : [{ type: 'message', content: [{ type: 'output_text', text: 'Current navigation answer' }] }] } });
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, { continuation, settled });
  await page.locator('#sendBtn').click();
  const results = page.getByRole('button', { name: 'Send tool results', exact: true });
  const edited = '{"edited":"retain Oslo result"}';
  if (continuation) {
    await results.waitFor();
    await page.getByLabel('Result for get_weather').fill(edited);
    await results.click();
  }
  await page.waitForFunction(() => window.navigationBody);
  await page.getByLabel(continuation ? 'Result for get_time' : 'Result for get_weather').waitFor();
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.waitForFunction(() => window.navigationRequests.at(-1).signal.aborted);
  await page.getByRole('link', { name: 'Playground', exact: true }).click();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.getByLabel('Result for get_time').count(), 0, 'provisional calls never become retry targets');
  if (continuation) {
    assert.equal(await page.getByLabel('Result for get_weather').inputValue(), edited);
    assert.equal(await page.locator('.tool-call-row pre').innerText(), '{"location":"Oslo"}');
    await results.click();
  } else {
    assert.equal(await results.count(), 0);
    assert.equal(await page.locator('#sendBtn').isEnabled(), true);
    await page.locator('#sendBtn').click();
  }
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.navigationRequests.map(({ body }) => body));
  assert.equal(requests.length, continuation ? 3 : 2);
  if (continuation) {
    assert.deepEqual(requests[2], requests[1], 'retry sends the exact settled full input once');
    assert.deepEqual(requests[2].input.slice(1), [...settled, { type: 'function_call_output', call_id: 'call-oslo', output: edited }]);
  } else assert.equal(typeof requests[1].input, 'string', 'a first-turn abort starts fresh instead of replaying partial arguments');
  await page.evaluate(async () => {
    window.navigationBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"function_call","id":"obsolete-item","call_id":"obsolete-call","name":"obsolete_tool","arguments":"{}"}]}}\n\n'));
    window.navigationBody.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#test-output').innerText(), 'Current navigation answer');
  assert.equal(await results.count(), 0);
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), continuation
    ? '200 OK — original request settings; edits apply to the next request.' : '200 OK');
});

for (const endpoint of ['chat', 'responses']) sessionShellTest(`integrated key replacement stops the owning ${endpoint} auto-tool loop`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model' });
    await openPlayground(page);
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
    await deferRequests(page, endpoint === 'chat' ? '/v1/chat/completions' : '/v1/responses', 'POST');
    const call = { type: 'function_call', id: 'item-owned', call_id: 'call-owned', name: 'get_weather', arguments: '{"location":"Oslo"}' };
    const toolReply = endpoint === 'responses' ? { output: [call] } : pendingToolReply;
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    await completeRequest(page, 0, toolReply);
    await page.waitForFunction(() => window.pendingRequests.length === 2);
    await addPlaygroundKey(page, formatAccessToken('ik', '3'.repeat(26), 'd'.repeat(43)));
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
    assert.equal(await page.evaluate(() => window.pendingRequests[1].signal.aborted), true);
    await completeRequest(page, 1, toolReply);
    assert.equal(await page.evaluate(() => window.pendingRequests.length), 2, 'no old-key automatic round');
    await assertPlaygroundCleared(page);
    await page.locator('#test-prompt').fill('Fresh key request');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 3);
    const answer = endpoint === 'responses' ? { output: [{ type: 'message', content: [{ type: 'output_text', text: 'New key answer' }] }] } : { choices: [{ message: { role: 'assistant', content: 'New key answer' } }] };
    await completeRequest(page, 2, answer);
    assert.equal(await page.locator('#test-output').innerText(), 'New key answer');
});

for (const endpoint of ['chat', 'responses']) test(`integrated ${endpoint} consumes manual result edits before a reused call id`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'pg-auto-run': false });
  const requests = [];
  await page.route(endpoint === 'chat' ? '**/v1/chat/completions' : '**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    const call = { id: 'reused-call', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ location: requests.length === 1 ? 'Oslo' : 'Lima' }) } };
    return route.fulfill({ json: endpoint === 'responses' ? { output: [{ type: 'function_call', id: 'opaque-item', call_id: call.id, name: call.function.name, arguments: call.function.arguments }] } : { choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] } }] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const result = page.getByLabel('Result for get_weather');
  await result.waitFor();
  await result.fill('{"edited":"only the first call"}');
  await page.locator('.tool-send-results').click();
  await page.waitForFunction(() => document.querySelector('.pg-response-route .msg')?.textContent === 'Respond with tool results below' && document.querySelector('.tool-call-row pre')?.textContent.includes('Lima'));
  assert.equal(JSON.parse(await result.inputValue()).location, 'Lima', 'a successfully consumed edit cannot refill a different call with the same id');
  assert.equal(requests.length, 2);
  const submittedResult = endpoint === 'responses' ? requests[1].input.at(-1).output : requests[1].messages.at(-1).content;
  assert.equal(submittedResult, '{"edited":"only the first call"}');
});

for (const finish of ['manual', 'automatic', 'Stop', 'body error', 'navigation']) test(`Responses streamed reused tool ids own incoming edits across ${finish}`, async ({ t }) => {
  const auto = finish === 'automatic';
  const rollback = !['manual', 'automatic'].includes(finish);
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': auto, 'pg-new-trajectory': false });
  const outputs = ['Oslo', 'Lima'].map((location) => [
    { type: 'reasoning', id: `reason-${location}`, encrypted_content: `opaque-${location}`, summary: [] },
    { type: 'function_call', id: `item-${location}`, call_id: 'reused-call', name: 'get_weather', arguments: JSON.stringify({ location }), extra_content: { fixture: `signed-${location}` } },
  ]);
  await openPlayground(page);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.reusedRequests = [];
    window.reusedBodies = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.reusedRequests.push(JSON.parse(init.body));
      const round = window.reusedRequests.length;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.reusedBodies.push(controller);
        if (round >= 3) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Current tool edits accepted"}]}]}}\n\n'));
          controller.close();
        }
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => window.reusedBodies.length === 1);
  await page.evaluate((item) => window.reusedBodies[0].enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item })}\n\n`)), outputs[0][1]);
  const result = page.getByLabel('Result for get_weather');
  const button = page.getByRole('button', { name: 'Send tool results', exact: true });
  await result.waitFor();
  const firstEdit = '{"edited":"first Oslo call"}';
  if (auto) await result.fill(firstEdit);
  await page.evaluate((output) => {
    window.reusedBodies[0].enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`));
    window.reusedBodies[0].close();
  }, outputs[0]);
  if (!auto) {
    await page.locator('.pg-response-route .msg').filter({ hasText: 'Respond with tool results below' }).waitFor();
    await result.fill(firstEdit);
    await button.click();
  }
  await page.waitForFunction(() => window.reusedRequests.length === 2);
  // The old form remains visible while transport waits. Its late edits belong
  // neither to the already-submitted retry snapshot nor to the incoming turn.
  await result.fill('{"edited":"late old Oslo form"}');
  await page.evaluate((item) => window.reusedBodies[1].enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item })}\n\n`)), outputs[1][1]);
  await page.waitForFunction(() => document.querySelector('.tool-call-row pre')?.textContent === '{"location":"Lima"}');
  const initialResult = JSON.parse(await result.inputValue());
  const liveEdit = '{"edited":"LIVE second Lima call"}';
  await result.fill(liveEdit);
  let settledResult;
  if (rollback) {
    if (finish === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click();
    else if (finish === 'body error') await page.evaluate(() => window.reusedBodies[1].error(new Error('Synthetic reused-call body error')));
    else {
      await page.getByRole('link', { name: 'Home', exact: true }).click();
      await page.getByRole('link', { name: 'Playground', exact: true }).click();
      await page.getByText('Choices reflect public discovery for this API.').waitFor();
    }
    await page.locator('.pg-response-route .msg').filter({ hasText: finish === 'body error' ? 'Synthetic reused-call body error' : 'Stopped' }).waitFor();
    assert.equal(await page.locator('.tool-call-row pre').innerText(), '{"location":"Oslo"}');
    assert.equal(await result.inputValue(), firstEdit, 'rollback restores the submitted Oslo edit, not either later form edit');
    assert.equal(await page.locator('.pg-trace-link').count(), 0);
    await button.click();
  } else {
    await page.evaluate((output) => {
      window.reusedBodies[1].enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`));
      window.reusedBodies[1].close();
    }, outputs[1]);
    if (!auto) {
      await page.locator('.pg-response-route .msg').filter({ hasText: 'Respond with tool results below' }).waitFor();
      settledResult = await result.inputValue();
      await button.click();
    }
  }
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.reusedRequests);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1].input.slice(1), [...outputs[0], { type: 'function_call_output', call_id: 'reused-call', output: firstEdit }]);
  if (rollback) assert.deepEqual(requests[2], requests[1], 'retry replays only the preceding settled opaque turn exactly once');
  else {
    assert.deepEqual({ initialLocation: initialResult.location, initialEdit: initialResult.edited, ...(auto ? {} : { settledResult }), sentResult: requests[2].input.at(-1).output }, {
      initialLocation: 'Lima', initialEdit: undefined, ...(auto ? {} : { settledResult: liveEdit }), sentResult: liveEdit,
    }, 'a reused call id starts fresh but keeps the incoming live edit through EOF and the next continuation');
    assert.deepEqual(requests[2].input, [...requests[1].input, ...outputs[1], { type: 'function_call_output', call_id: 'reused-call', output: liveEdit }]);
  }
  if (rollback && finish !== 'body error') await page.evaluate(async () => {
    window.reusedBodies[1].enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"function_call","id":"obsolete-item","call_id":"reused-call","name":"obsolete_tool","arguments":"{}"}]}}\n\n'));
    window.reusedBodies[1].close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#test-output').innerText(), 'Current tool edits accepted');
  assert.equal(await button.count(), 0, 'late obsolete events cannot restore either pending action');
  assert.equal(initialResult.location, 'Lima', 'the incoming form initially generates its own Lima default even before it is edited');
  assert.equal(initialResult.edited, undefined);
});

for (const equivalent of [false, true]) test(`ordinary Chat control edits preserve ${equivalent ? 'equivalent pending work' : 'the completed prefix before an unresolved exchange'}`, async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model', 'pg-auto-run': false, 'pg-new-trajectory': false, 'pg-temperature': '0.4' });
  const requests = [];
  const call = (id) => ({ id, type: 'function', function: { name: 'get_weather', arguments: '{"location":"Oslo"}' }, extra_content: { fixture: id } });
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { choices: [{ message: [1, 3].includes(requests.length)
      ? { role: 'assistant', content: null, tool_calls: [call(`call-${requests.length}`)] }
      : { role: 'assistant', content: 'Completed weather exchange' } }] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  await sendResults.waitFor();
  await page.getByLabel('Result for get_weather').fill('{"edited":"completed result"}');
  await sendResults.click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  const completed = [...requests[1].messages, { role: 'assistant', content: 'Completed weather exchange' }];
  await page.locator('#test-prompt').fill('Unresolved next exchange');
  await page.locator('#sendBtn').click();
  await sendResults.waitFor();
  await page.getByLabel('Result for get_weather').fill('{"edited":"pending result"}');
  const pendingPreview = await playgroundPreview(page);
  if (equivalent) {
    const wire = JSON.parse(await page.locator('.pg-preview-body').innerText());
    assert.equal(await page.locator('#pg-top-logprobs').isDisabled(), true, 'an ignored parameter cannot be edited');
    for (const [id, value] of [['pg-temperature', '0.40'], ['pg-tags', ' playground ']]) {
      await page.locator(`#${id}`).fill(value);
      assert.equal(await sendResults.count(), 1, `${id} changes no effective body or headers`);
      assert.deepEqual(JSON.parse(await page.locator('.pg-preview-body').innerText()), wire);
      assert.equal(await page.getByLabel('Result for get_weather').inputValue(), '{"edited":"pending result"}');
    }
    await sendResults.click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.deepEqual(requests[3], pendingPreview);
    return;
  }
  await page.locator('#pg-temperature').fill('0.7');
  assert.deepEqual(await page.locator('.conversation-thread .turn-role').allTextContents(), ['user', 'assistant', 'tool', 'assistant'], 'only the unresolved user/tool-call exchange is removed');
  assert.equal(await sendResults.count(), 0);
  assert.equal(await page.locator('#test-prompt').inputValue(), 'Unresolved next exchange', 'an empty draft recovers the removed question');
  assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), true);
  await page.locator('#test-prompt').fill('Continue after the control edit');
  const preview = await playgroundPreview(page);
  assert.deepEqual(preview.messages, [...completed, { role: 'user', content: 'Continue after the control edit' }]);
  assert.equal(preview.temperature, 0.7);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(requests[3], preview);
});

test('pending Responses retains edited results and exact frozen wire across no-byte controls', async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'pg-auto-run': false, 'pg-new-trajectory': false, 'pg-temperature': '0.4' });
  const output = [
    { type: 'reasoning', id: 'opaque-reason', encrypted_content: 'fixture-opaque', summary: [] },
    { type: 'function_call', id: 'native-item', call_id: 'original-call', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'signed' } },
  ];
  const requests = [], headers = [];
  await page.route('**/v1/responses', (route) => {
    requests.push(route.request().postDataJSON());
    headers.push(route.request().headers());
    return route.fulfill({ json: { output: requests.length === 1 ? output : [] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  await sendResults.waitFor();
  const edit = '{"edited":"preserve through no-byte controls"}';
  await page.getByLabel('Result for get_weather').fill(edit);
  const preview = JSON.parse(await page.locator('.pg-preview-body').innerText());
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  const curl = await page.locator('#test-output').innerText();
  for (const id of ['pg-auto-run', 'pg-auto-run', 'test-stream', 'pg-trace']) {
    await page.locator(`#${id}`).click();
    assert.equal(await sendResults.count(), 1, `${id} changes no frozen continuation bytes`);
    assert.equal(await page.getByLabel('Result for get_weather').inputValue(), edit);
    assert.deepEqual(JSON.parse(await page.locator('.pg-preview-body').innerText()), preview);
    assert.equal(await page.locator('#test-output').innerText(), curl);
  }
  for (const [id, value] of [['pg-temperature', '0.8'], ['pg-system', 'Frozen instructions stay original'], ['pg-project-id', 'another-project'], ['pg-tags', 'another-tag']]) {
    await page.locator(`#${id}`).fill(value);
    assert.equal(await sendResults.count(), 1, `${id} changes no frozen continuation bytes`);
    assert.equal(await page.getByLabel('Result for get_weather').inputValue(), edit);
    assert.deepEqual(JSON.parse(await page.locator('.pg-preview-body').innerText()), preview);
    assert.equal(await page.locator('#test-output').innerText(), curl);
  }
  assert.deepEqual(curlBody(curl), preview.body);
  await sendResults.click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(requests[1], preview.body);
  assert.deepEqual(requests[1].input.slice(1), [...output, { type: 'function_call_output', call_id: 'original-call', output: edit }]);
  for (const [name, value] of Object.entries(preview.headers)) assert.equal(headers[1][name.toLowerCase()], value);
});

for (const firstControl of ['pg-trace', 'test-stream']) for (const finish of ['Stop', 'body error', 'navigation', 'completion']) test(`Responses active frozen continuation survives empty and text-only output controls (${firstControl}, ${finish})`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false, 'pg-new-trajectory': false });
  const output = [
    { type: 'reasoning', id: 'reason-empty', encrypted_content: 'fixture-opaque', summary: [] },
    { type: 'function_call', id: 'item-empty', call_id: 'call-oslo', name: 'get_weather', arguments: '{"location":"Oslo"}', extra_content: { fixture: 'signed-output' } },
  ];
  await openPlayground(page);
  await page.evaluate((output) => {
    const fetch = window.fetch.bind(window);
    window.emptyRequests = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      const body = JSON.parse(init.body);
      window.emptyRequests.push({ body, headers: init.headers, signal: init.signal });
      const round = window.emptyRequests.length;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        const emit = (event) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        if (round === 2) {
          window.emptyBody = controller;
          emit({ type: 'response.created', response: { id: 'empty-continuation', output: [] } });
          return;
        }
        const response = { output: round === 1 ? output : [{ type: 'message', content: [{ type: 'output_text', text: 'Current completion' }] }] };
        if (body.stream) emit({ type: 'response.completed', response });
        else controller.enqueue(new TextEncoder().encode(JSON.stringify(response)));
        controller.close();
      } }), { headers: { 'content-type': body.stream ? 'text/event-stream' : 'application/json' } }));
    };
  }, output);
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  const result = page.getByLabel('Result for get_weather');
  await sendResults.waitFor();
  const edit = '{"edited":"submitted Oslo result"}';
  await result.fill(edit);
  const submitted = JSON.parse(await page.locator('.pg-preview-body').innerText());
  await sendResults.click();
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('empty-continuation'));
  assert.equal(await result.count(), 0, 'response.created has replaced provisional output, not the settled retry');
  await page.locator(`#${firstControl}`).uncheck();
  assert.equal(await page.evaluate(() => window.emptyRequests[1].signal.aborted), false, 'empty output does not unfreeze an active continuation');
  await page.evaluate(() => window.emptyBody.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Provisional text only"}\n\n')));
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Provisional text only');
  await page.locator(`#${firstControl === 'pg-trace' ? 'test-stream' : 'pg-trace'}`).uncheck();
  assert.equal(await page.evaluate(() => window.emptyRequests[1].signal.aborted), false, 'text-only provisional frames do not unfreeze it either');
  assert.deepEqual(JSON.parse(await page.locator('.pg-preview-body').innerText()), submitted, 'the active preview describes the original-settings request, not the deferred draft');
  assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).count(), 1);
  if (finish === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click();
  else if (finish === 'body error') await page.evaluate(() => window.emptyBody.error(new Error('Synthetic empty continuation error')));
  else if (finish === 'navigation') {
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await page.getByRole('link', { name: 'Playground', exact: true }).click();
    await page.getByText('Choices reflect public discovery for this API.').waitFor();
  } else await page.evaluate(() => {
    window.emptyBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Current completion"}]}]}}\n\n'));
    window.emptyBody.close();
  });
  const status = page.locator('.pg-response-route .msg');
  await status.filter({ hasText: finish === 'completion' ? '200 OK' : finish === 'body error' ? 'Synthetic empty continuation error' : 'Stopped' }).waitFor();
  let next;
  if (finish !== 'completion') {
    assert.equal(await result.inputValue(), edit);
    next = JSON.parse(await page.locator('.pg-preview-body').innerText());
    assert.deepEqual(next, submitted, 'retry owns the settled opaque input and submitted edit despite the changed controls');
  } else {
    assert.equal(await result.count(), 0);
    await page.locator('#test-prompt').fill('Next native prompt');
    next = JSON.parse(await page.locator('.pg-preview-body').innerText());
    assert.equal(next.body.stream, undefined, 'finished requests no longer freeze the next draft: unchecked Stream is omitted');
    assert.equal(next.headers['x-tokedex-trace'], '0');
    assert.deepEqual(next.body.input.slice(0, -1), [...submitted.body.input,
      { type: 'message', content: [{ type: 'output_text', text: 'Current completion' }] }], 'the next draft retains the settled native exchange');
    assert.deepEqual(next.body.input.at(-1), { role: 'user', content: 'Next native prompt' });
  }
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), next.body);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await (finish === 'completion' ? page.locator('#sendBtn') : sendResults).click();
  await status.filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.emptyRequests.map(({ body, headers }) => ({ body, headers })));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1].body, submitted.body);
  assert.deepEqual(requests[1].body.input.slice(1), [...output, { type: 'function_call_output', call_id: 'call-oslo', output: edit }]);
  assert.deepEqual(requests[2].body, next.body);
  for (const [name, value] of Object.entries(next.headers)) assert.equal(requests[2].headers[name], value);
  if (finish === 'Stop' || finish === 'navigation') await page.evaluate(async () => {
    window.emptyBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"function_call","id":"obsolete-item","call_id":"obsolete-call","name":"obsolete_tool","arguments":"{}"}]}}\n\n'));
    window.emptyBody.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#test-output').innerText(), 'Current completion');
  assert.equal(await sendResults.count(), 0);
});

for (const control of ['pg-trace', 'test-stream']) for (const phase of ['created', 'text']) test(`Responses fresh first turn still invalidates ${control} changes during provisional ${phase} output`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'responses', 'test-model': 'fixture-model', 'test-stream': true, 'pg-auto-run': false });
  await openPlayground(page);
  await page.evaluate((phase) => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/responses')) return fetch(input, init);
      window.firstTurnSignal = init.signal;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.firstTurnBody = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"id":"fresh-first-turn","output":[]}}\n\n'));
        if (phase === 'text') controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Fresh partial text"}\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, phase);
  await page.locator('#sendBtn').click();
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('fresh-first-turn'));
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  if (phase === 'text') await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Fresh partial text');
  await page.locator(`#${control}`).uncheck();
  assert.equal(await page.evaluate(() => window.firstTurnSignal.aborted), true, 'a fresh request is not a frozen continuation');
  await page.evaluate(async () => {
    window.firstTurnBody.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Obsolete first turn"}]}]}}\n\n'));
    window.firstTurnBody.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await assertPlaygroundCleared(page);
  assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).count(), 0);
  assert.equal(await page.locator('#sendBtn').isEnabled(), true);
});

for (const endpoint of ['chat', 'responses']) for (const stage of ['first', 'manual', 'automatic']) test(`${endpoint} Auto-run off during held ${stage} round finishes it without another automatic request`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': true, 'pg-tool': true, 'pg-auto-run': stage !== 'manual', 'pg-new-trajectory': false });
  await openPlayground(page);
  await page.evaluate(({ endpoint, stage }) => {
    const fetch = window.fetch.bind(window);
    window.autoRequests = [];
    window.autoSignals = [];
    window.autoBodies = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith(endpoint === 'chat' ? '/v1/chat/completions' : '/v1/responses')) return fetch(input, init);
      window.autoRequests.push(JSON.parse(init.body));
      window.autoSignals.push(init.signal);
      const round = window.autoRequests.length;
      const held = round === (stage === 'first' ? 1 : 2);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.autoBodies.push(controller);
        if (held) return;
        const location = round === 1 ? 'Oslo' : 'Final';
        const call = { id: `call-${round}`, type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ location }) } };
        const json = endpoint === 'chat'
          ? { choices: [{ message: round === 1 ? { role: 'assistant', content: null, tool_calls: [call] } : { role: 'assistant', content: 'Manual followup completed' } }] }
          : { type: 'response.completed', response: { output: round === 1 ? [{ type: 'function_call', id: 'item-1', call_id: call.id, name: call.function.name, arguments: call.function.arguments }] : [{ type: 'message', content: [{ type: 'output_text', text: 'Manual followup completed' }] }] } };
        controller.enqueue(new TextEncoder().encode(endpoint === 'chat' ? JSON.stringify(json) : `data: ${JSON.stringify(json)}\n\n`));
        controller.close();
      } }), { headers: { 'content-type': endpoint === 'chat' ? 'application/json' : 'text/event-stream' } }));
    };
  }, { endpoint, stage });
  await page.locator('#sendBtn').click();
  const sendResults = page.getByRole('button', { name: 'Send tool results', exact: true });
  if (stage === 'manual') {
    await sendResults.waitFor();
    await page.getByLabel('Result for get_weather').fill('{"edited":"submitted Oslo"}');
    await sendResults.click();
    await page.locator('#pg-auto-run').check();
  }
  const held = stage === 'first' ? 0 : 1;
  await page.waitForFunction((held) => window.autoRequests.length === held + 1, held);
  await page.locator('#pg-auto-run').uncheck();
  assert.equal(await page.evaluate((held) => window.autoSignals[held].aborted, held), false, 'Auto-run is not cancellation');
  assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).count(), 1, 'the current request remains running');
  const call = { id: `call-${held + 1}`, type: 'function', function: { name: 'get_weather', arguments: '{"location":"Lima"}' }, extra_content: { fixture: 'current-round' } };
  const native = { type: 'function_call', id: `item-${held + 1}`, call_id: call.id, name: call.function.name, arguments: call.function.arguments, extra_content: call.extra_content };
  await page.evaluate(({ held, endpoint, call, native }) => {
    const json = endpoint === 'chat' ? { choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] } }] } : { type: 'response.completed', response: { output: [native] } };
    window.autoBodies[held].enqueue(new TextEncoder().encode(endpoint === 'chat' ? JSON.stringify(json) : `data: ${JSON.stringify(json)}\n\n`));
    window.autoBodies[held].close();
  }, { held, endpoint, call, native });
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.autoRequests.length), held + 1, 'no subsequent auto round starts');
  assert.equal(await page.evaluate((held) => window.autoSignals[held].aborted, held), false);
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Lima', 'the current round survives');
  const edit = '{"edited":"manual Lima after Auto-run off"}';
  await page.getByLabel('Result for get_weather').fill(edit);
  const preview = await playgroundPreview(page);
  await sendResults.click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  const requests = await page.evaluate(() => window.autoRequests);
  assert.equal(requests.length, held + 2);
  assert.deepEqual(requests.at(-1), preview);
  if (endpoint === 'chat') {
    assert.deepEqual(requests.at(-1).messages.at(-2).tool_calls, [call]);
    assert.deepEqual(requests.at(-1).messages.at(-1), { role: 'tool', tool_call_id: call.id, content: edit });
  } else assert.deepEqual(requests.at(-1).input.slice(-2), [native, { type: 'function_call_output', call_id: call.id, output: edit }]);
});

test('Chat automatic tools retain the complete settled conversation after the final answer', async ({ t }) => {
  const page = await session(t, { 'test-model': 'fixture-model' });
  const requests = [];
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: requests.length === 1 ? pendingToolReply : { choices: [{ message: { role: 'assistant', content: 'Automatic tools finished' } }] } });
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), true);
  assert.deepEqual(await page.locator('.conversation-thread .turn-role').allTextContents(), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(await page.locator('.conversation-thread .turn-assistant').last().innerText(), 'Assistant\n\nAutomatic tools finished');
  await page.locator('#test-prompt').fill('Continue the completed tool conversation');
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('.pg-response-route .msg')?.textContent === '200 OK');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].messages.slice(0, -2), requests[1].messages);
  assert.deepEqual(requests[2].messages.slice(-2), [{ role: 'assistant', content: 'Automatic tools finished' }, { role: 'user', content: 'Continue the completed tool conversation' }]);
});

test('integrated Chat stores no System bubble and sends the latest System with intact tool history', async ({ t }) => {
  const page = await fidelityPlayground(t);
  const requests = [];
  const call = { id: 'call-system', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Oslo"}' }, extra_content: { fixture: 'opaque-tool-data' } };
  await page.route('**/v1/chat/completions', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { choices: [{ message: requests.length === 2 ? { role: 'assistant', content: null, tool_calls: [call] } : { role: 'assistant', content: 'Completed turn' } }] } });
  });
  await page.getByLabel('conversation', { exact: true }).check();
  await page.locator('#pg-system').fill('Original instruction');
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('.turn-system').count(), 0, 'System is a current request control, not a stored turn');
  await page.locator('#pg-system').fill('Latest instruction');
  await page.locator('#test-prompt').fill('Please use a tool');
  let preview = await playgroundPreview(page);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.locator('#sendBtn').click();
  await page.locator('.tool-send-results').waitFor();
  assert.deepEqual(requests[1], preview);
  assert.equal(await page.locator('.turn-system').count(), 0);
  await page.getByLabel('Result for get_weather').fill('{"edited":"tool result"}');
  preview = await playgroundPreview(page);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  await page.locator('.tool-send-results').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(requests[2], preview);
  assert.deepEqual(requests[2].messages.slice(0, 4), [
    { role: 'system', content: 'Latest instruction' }, { role: 'user', content: requests[0].messages.at(-1).content },
    { role: 'assistant', content: 'Completed turn' }, { role: 'user', content: 'Please use a tool' },
  ]);
  assert.deepEqual(requests[2].messages.at(-2).tool_calls, [call]);
  assert.deepEqual(requests[2].messages.at(-1), { role: 'tool', tool_call_id: 'call-system', content: '{"edited":"tool result"}' });
  assert.equal(await page.locator('.turn-system').count(), 0);
});

for (const edit of ['prompt', 'parameter']) test(`integrated structured schema survives a ${edit} edit and modified example label`, async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#example-select').selectOption('structured-output');
  const schema = await page.locator('#pg-schema').inputValue();
  if (edit === 'prompt') await page.locator('#test-prompt').fill('An edited structured prompt');
  else await page.locator('#pg-temperature').fill('0.37');
  assert.equal(await page.locator('#example-select').inputValue(), 'structured-output');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Structured output (modified)');
  assert.equal(await page.locator('#pg-example-status').innerText(), edit === 'prompt' ? 'Custom · based on Structured output' : 'Structured output');
  assert.equal(await page.locator('#pg-json').isChecked(), true);
  assert.equal(await page.locator('#pg-schema').inputValue(), schema);
  const preview = await playgroundPreview(page);
  assert.deepEqual(preview.response_format.json_schema, JSON.parse(schema));
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.route('**/v1/chat/completions', (route) => {
    assert.deepEqual(route.request().postDataJSON(), preview);
    return route.fulfill({ json: { choices: [{ message: { content: '{"fixture":true}' } }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
});

async function download(page, format) {
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const waiting = page.waitForEvent('download');
  await page.getByRole('button', { name: format, exact: true }).click();
  const file = await waiting;
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return {
    name: file.suggestedFilename(),
    text: Buffer.concat(chunks).toString(),
  };
}

test('empty dashboard tables describe themselves and keep their messages inside the card on a phone', async ({ t }) => {
  const page = await session(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await managementRoutes(page);
  await addressRoutes(page, { ...ADDRESS_VIEW, sources: [], addresses: [] });
  await page.route('**/control/compiled/capabilities', (route) => route.fulfill({ json: { ...CAPABILITIES, modelGroups: true } }));
  await page.route('**/control/compiled/custom-models', (route) => route.fulfill({ json: { customModels: [] } }));
  await routeCustomModelStatus(page, (route) => route.fulfill({ json: { customModels: [] } }));
  const zero = { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, costUsd: 0 };
  let rejected = 0;
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/traces?*', (route) => route.fulfill({ json: { data: [], summary: { trajectories: 0, ...zero } } }));
  await page.route('**/observability/v1/calls?*', (route) => route.fulfill({ json: {
    object: 'list', data: [], page: { next: null, hasMore: false, limit: 50 }, summary: { calls: 0, ...zero, coverage: { calls: 0, usageReported: 0, costReported: 0, errored: 0 } }, money: 'raw', directory: { keys: {}, users: {}, workspaces: {} },
  } }));
  await page.route('**/observability/v1/usage?*', (route) => route.fulfill({ json: {
    groupBy: new URL(route.request().url()).searchParams.get('groupBy'), data: [], summary: { calls: 0, ...zero },
  } }));
  await page.route('**/observability/v1/usage/series?*', (route) => route.fulfill({ json: {
    object: 'usage_series', apiVersion: 'v1', interval: 'day', window: { since: null, until: null }, buckets: [],
    groupBy: 'agent', rankBy: 'calls', top: 8, money: 'full', directory: { keys: {}, users: {}, workspaces: {} },
    series: [], summary: { ...zero, calls: 0, usageReported: 0, costReported: 0, errored: 0, rejected },
  } }));
  await page.route('**/control/v1/status', (route) => route.fulfill({ json: {} }));
  await page.route('**/control/v1/events?*', (route) => route.fulfill({ json: { data: [] } }));

  for (const [path, title, refusals, tab] of [
    // With user management on Observability opens on the requests.
    ['/observability/', userManagement ? 'No requests yet' : 'No traces yet', 0],
    ['/usage/', 'No usage yet', 0],
    ['/events/?resourceId=empty-layout-fixture', 'No events in this window', 0],
    ['/models/', 'No public model IDs', 0, 'Models'],
    ['/models/', 'No routers yet', 0, 'Routing'],
    ...(userManagement ? [['/usage/', 'No provider calls yet', 7]] : []),
  ]) {
    rejected = refusals;
    await page.goto(new URL(path, base).href);
    if (tab) await modelsTab(page, tab);
    const heading = page.getByRole('heading', { name: title, exact: true });
    await heading.waitFor();
    const layout = await heading.evaluate((element) => {
      const card = element.closest('.card');
      const table = card.querySelector('table');
      const description = document.getElementById(table.getAttribute('aria-describedby'));
      const bounds = card.getBoundingClientRect();
      return {
        described: description?.contains(element) === true,
        outsideScroller: description !== null && description.closest('.tbl-scroll') === null,
        sameCard: description?.closest('.card') === card,
        card: { left: bounds.left, right: bounds.right },
        text: [element, element.nextElementSibling].map((text) => {
          const rect = text.getBoundingClientRect();
          return { left: rect.left, right: rect.right, height: rect.height };
        }),
      };
    });
    assert.equal(layout.described, true, `${title}: the table describes its empty state`);
    assert.equal(layout.outsideScroller, true, `${title}: the message is outside the horizontal table scroller`);
    assert.equal(layout.sameCard, true, `${title}: the table and message share a card`);
    assert.ok(layout.card.left >= 0 && layout.card.right <= 390, `${title}: the card fits the phone`);
    for (const bounds of layout.text) {
      assert.ok(bounds.height > 0, `${title}: the heading and explanation are visible`);
      assert.ok(bounds.left >= layout.card.left && bounds.right <= layout.card.right, `${title}: text fits the card without horizontal scrolling`);
    }
  }
});

test('view-specific download contracts retain grouping, stable CSV columns, formula neutralisation, and empty headers', async ({ t }) => {
  const page = await session(t);
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'ok' } }),
  );
  let empty = false;
  const totals = {
    inputTokens: 23,
    cachedInputTokens: 5,
    cacheCreationInputTokens: 2,
    nonCachedInputTokens: 16,
    outputTokens: 11,
    reasoningOutputTokens: 3,
    totalTokens: 34,
    costUsd: 0.125,
  };
  await page.route('**/observability/v1/usage?*', (route) =>
    route.fulfill({
      json: {
        groupBy: new URL(route.request().url()).searchParams.get('groupBy'),
        data: empty ? [] : [{ name: 'Group,"A"', calls: 7, ...totals }],
        summary: { calls: 7, ...totals },
      },
    }),
  );
  await page.route('**/observability/v1/traces?*', (route) =>
    route.fulfill({
      json: {
        data: empty
          ? []
          : [
              {
                id: 'trace-a',
                traceId: 'upstream-b',
                title: 'Line\n"two"',
                status: 'ok',
                agentName: '=agent-c',
                projectId: 'project-id',
                projectName: 'Project,D',
                startedAt: '2026-01-01',
                endedAt: null,
                responseTimeMs: 43,
                callCount: 7,
                toolCalls: 2,
                errors: 1,
                tags: ['-x', 'y'],
                providers: ['first', 'second'],
                ...totals,
              },
            ],
        summary: { trajectories: 1, ...totals },
      },
    }),
  );
  const usageHeader =
    'name,calls,inputTokens,cachedInputTokens,cacheCreationInputTokens,outputTokens,costUsd';
  for (const groupBy of ['project', 'model']) {
    await page.goto(new URL(`/usage/?groupBy=${groupBy}`, base).href);
    await page.getByRole('cell', { name: 'Group,"A"', exact: true }).waitFor();
    const json = await download(page, 'JSON');
    assert.equal(json.name, 'usage.json');
    assert.deepEqual(JSON.parse(json.text), {
      groupBy,
      rows: [{ name: 'Group,"A"', calls: 7, ...totals }],
    });
    assert.equal(
      (await download(page, 'CSV')).text,
      usageHeader + '\n"Group,""A""",7,23,5,2,11,0.125',
    );
  }
  await page.goto(new URL(TRACE_LIST, base).href);
  await page.getByRole('cell', { name: /Line/ }).first().waitFor();
  const traceJson = JSON.parse((await download(page, 'JSON')).text);
  assert.deepEqual(Object.keys(traceJson), ['traces', 'details']);
  assert.deepEqual(traceJson.details, {});
  assert.equal(traceJson.traces[0].id, 'trace-a');
  const traceHeader =
    'id,traceId,title,status,agent,project,startedAt,endedAt,responseTimeMs,llmCalls,toolCalls,errors,inputTokens,cachedInputTokens,outputTokens,costUsd,tags,providers';
  assert.equal(
    (await download(page, 'CSV')).text,
    traceHeader +
      '\ntrace-a,upstream-b,"Line\n""two""",ok,"\'=agent-c","Project,D",2026-01-01,,43,7,2,1,23,5,11,0.125,"\'-x|y",first|second',
  );
  empty = true;
  for (const [path, header, expected] of [
    ['/usage/?groupBy=model', usageHeader, { groupBy: 'model', rows: [] }],
    [TRACE_LIST, traceHeader, { traces: [], details: {} }],
  ]) {
    await page.goto(new URL(path, base).href);
    await page.getByRole('button', { name: 'Refresh', exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        !document.querySelector('.page-head')?.textContent.includes('Loading'),
    );
    assert.deepEqual(JSON.parse((await download(page, 'JSON')).text), expected);
    assert.equal((await download(page, 'CSV')).text, header);
  }
});

sessionShellTest('refused requests show their status, code, key and what to do, filter as errors, and explain an empty Usage page', async ({ t }) => {
  const page = await session(t);
  const zero = { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, costUsd: 0 };
  const refused = {
    id: 'trace-refused', traceId: null, title: 'Gateway request rejected', status: 'error', agentName: null, endpoint: 'chat_completions',
    providers: [], keyHash: null, keyLabel: null, tags: [], startedAt: '2026-10-16T09:00:00.000Z', endedAt: '2026-10-16T09:00:00.002Z',
    responseTimeMs: 2, callCount: 1, toolCalls: 0, errors: 1, ...zero,
  };
  const served = { ...refused, id: 'trace-served', title: 'fixture-alias', status: 'ok', agentName: 'fixture-alias', providers: ['openai'], startedAt: '2026-10-16T08:00:00.000Z', callCount: 2, errors: 0 };
  // A trajectory that carried on after one of its requests was refused: three spans, two provider calls.
  const mixed = { ...served, id: 'trace-mixed', title: 'mixed-alias', status: 'error', agentName: 'mixed-alias', startedAt: '2026-10-16T08:30:00.000Z', endedAt: '2026-10-16T08:30:05.000Z', callCount: 3, errors: 1 };
  const statuses = [];
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/traces?*', (route) => {
    const status = new URL(route.request().url()).searchParams.get('status');
    statuses.push(status);
    const data = status === 'error' ? [refused, mixed] : [refused, mixed, served];
    return route.fulfill({ json: { object: 'list', data, summary: { trajectories: data.length, errorTrajectories: 2, spans: 6, ...zero }, page: { next: null, hasMore: false, limit: 50 } } });
  });
  await page.route('**/observability/v1/traces/trace-refused', (route) =>
    route.fulfill({
      json: {
        ...refused, captureText: false, events: [],
        calls: [{
          id: 'span-refused', trajectoryId: 'trace-refused', kind: 'gateway_request_outcome', provider: null, model: null, agentName: null,
          endpoint: 'chat_completions', status: 'error', keyHash: null, keyLabel: null, startedAt: refused.startedAt, endedAt: refused.endedAt,
          durationMs: 2, finishReason: null, tags: [], requestSummary: null, captureText: false, ...zero,
          error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false },
        }],
      },
    }),
  );
  // The mixed trace: a provider call the provider refused, the refusal, then a served call.
  const providerSpan = (id, startedAt, status, error) => ({
    id, trajectoryId: 'trace-mixed', kind: 'provider_call', provider: 'openai', model: `fixture-${id}`, agentName: 'mixed-alias', endpoint: 'chat_completions',
    status, keyHash: null, keyLabel: null, startedAt, endedAt: startedAt, durationMs: 1, finishReason: null, tags: [], requestSummary: null, captureText: false, ...zero, error,
  });
  await page.route('**/observability/v1/traces/trace-mixed', (route) =>
    route.fulfill({
      json: {
        ...mixed, captureText: false, events: [],
        calls: [
          providerSpan('rejected', '2026-10-16T08:30:01.000Z', 'error', { httpStatus: 401, code: 'invalid_api_key', type: 'authentication_error', retryable: false }),
          {
            id: 'span-mixed-refused', trajectoryId: 'trace-mixed', kind: 'gateway_request_outcome', provider: null, model: null, agentName: null,
            endpoint: 'chat_completions', status: 'error', keyHash: null, keyLabel: null, startedAt: '2026-10-16T08:30:02.000Z', endedAt: '2026-10-16T08:30:02.001Z',
            durationMs: 1, finishReason: null, tags: [], requestSummary: null, captureText: false, ...zero,
            error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false },
          },
          providerSpan('served', '2026-10-16T08:30:03.000Z', 'ok', null),
        ],
      },
    }),
  );
  const callQueries = [];
  await page.route('**/observability/v1/calls?*', (route) => {
    callQueries.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    return route.fulfill({
      json: {
        object: 'list',
        data: [{
          id: 'span-refused', trajectoryId: 'trace-refused', kind: 'gateway_request_outcome', status: 'error', endpoint: 'chat_completions',
          provider: null, model: null, startedAt: refused.startedAt, keyId: 'key-laptop', userId: null, workspaceId: 'ws_default', principalKind: 'none',
          error: { httpStatus: 404, code: 'not_found', type: 'compiled_gateway', retryable: false }, tags: [], usageReported: false, costReported: false, ...zero,
        }, {
          id: 'span-mixed-refused', trajectoryId: 'trace-mixed', kind: 'gateway_request_outcome', status: 'error', endpoint: 'chat_completions',
          provider: null, model: null, startedAt: '2026-10-16T08:30:02.000Z', keyId: 'key-laptop', userId: null, workspaceId: 'ws_default', principalKind: 'none',
          error: { httpStatus: 402, code: 'budget_exceeded', type: 'compiled_gateway', retryable: false }, tags: [], usageReported: false, costReported: false, ...zero,
        }],
        summary: { calls: 0, ...zero, coverage: { calls: 0, usageReported: 0, costReported: 0, errored: 0 } },
        money: 'full',
        directory: { keys: { 'key-laptop': { name: 'my-laptop', state: 'active' } }, users: {}, workspaces: {} },
        page: { next: null, hasMore: false, limit: 200 },
      },
    });
  });

  await page.goto(new URL(TRACE_LIST, base).href);
  const refusedRow = page.getByRole('row', { name: /refused 404 not_found/ });
  await refusedRow.waitFor();
  // Every span of the errored traces: from the mixed trace's start to the refused one's end.
  // With user management the page reads the workspace chosen, the Default one.
  assert.deepEqual(callQueries[0], { kind: 'gateway_request_outcome', since: mixed.startedAt, until: refused.endedAt, limit: '200', ...(userManagement ? { workspaceId: 'ws_default' } : {}) });
  await page.getByRole('columnheader', { name: /Model alias/ }).waitFor();
  const llmCalls = (await page.getByRole('columnheader').allInnerTexts()).findIndex((name) => new RegExp(`^${CALLS_WORD}`, 'i').test(name));
  assert.equal(await refusedRow.getByRole('cell').nth(llmCalls).innerText(), '0', 'a refused trace made no LLM call');
  assert.equal(await page.getByRole('row', { name: /fixture-alias/ }).getByRole('cell').nth(llmCalls).innerText(), '2');
  const mixedRow = page.getByRole('row', { name: /mixed-alias/ });
  await mixedRow.getByRole('cell').nth(llmCalls).getByText('2', { exact: true }).waitFor();
  assert.equal(await mixedRow.getByText('refused', { exact: true }).count(), 0, 'a trace that made provider calls is not named as refused');
  const failed = page.locator('.stat-tile').filter({ hasText: /^Failed/ });
  assert.equal(await failed.locator('.stat-value').innerText(), '2');

  const errorsOnly = page.getByRole('button', { name: 'Errors only', exact: true });
  await errorsOnly.click();
  await page.waitForURL(/status=error/);
  await page.getByRole('row', { name: /fixture-alias/ }).waitFor({ state: 'detached' });
  assert.equal(await errorsOnly.getAttribute('aria-pressed'), 'true');
  assert.equal(statuses.at(-1), 'error');
  assert.equal(await page.getByRole('button', { name: /status: error/ }).count(), 0, 'the toggle stands for the status filter');

  await refusedRow.click();
  const drawer = page.getByRole('dialog', { name: 'Refused · 404 not_found' });
  await drawer.getByRole('heading', { name: 'Refused', exact: true }).waitFor();
  await drawer.locator('.kv').filter({ hasText: 'my-laptop' }).waitFor();
  assert.match(await drawer.locator('.card').filter({ hasText: 'Refused' }).innerText(), /HTTP status\s+404\s+Code\s+not_found\s+API\s+chat_completions\s+Key\s+my-laptop/);
  // What to do: every cause a 404 stands for, the pages that fix them and the guide.
  const help = drawer.locator('.card').filter({ hasText: 'Refused' }).locator('.what-to-do');
  await help.getByText(/no route or resource at this path: for example a wrong URL path, or a model group that is not installed/).waitFor();
  assert.equal(await help.getByRole('link', { name: 'Open Models', exact: true }).getAttribute('href'), '/models/');
  assert.equal(await help.getByRole('link', { name: 'Open Providers', exact: true }).getAttribute('href'), '/providers/');
  assert.equal(await help.getByRole('link', { name: /^Errors guide/ }).getAttribute('href'), '/docs/errors-and-limits/');
  assert.equal(await drawer.getByRole('heading', { name: 'Models', exact: true }).count(), 0, 'no model table for a refusal');
  assert.equal(await drawer.getByRole('heading', { name: 'Tools Used', exact: true }).count(), 0);
  assert.equal(await drawer.getByRole('heading', { name: 'Tokens', exact: true }).count(), 0, 'no token breakdown for a refusal');
  assert.equal(await drawer.locator('.stat-tile').filter({ hasText: new RegExp(`^${CALLS_WORD}`) }).locator('.stat-value').innerText(), '0');
  // The drawer reads only the instants its refusals began at.
  assert.deepEqual(callQueries.at(-1), { kind: 'gateway_request_outcome', search: 'trace-refused', since: refused.startedAt, until: refused.startedAt, limit: '200' });
  await drawer.getByRole('tab', { name: CALLS_TAB, exact: true }).click();
  await drawer.locator('dd').getByText('Refused · 404 not_found', { exact: true }).waitFor();
  assert.equal(await drawer.getByText(/Text not captured/).count(), 0, 'a refusal never asks for text capture');
  await drawer.locator('.what-to-do').getByRole('link', { name: 'Open Models', exact: true }).waitFor();
  await drawer.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await drawer.locator('.timeline-label').filter({ hasText: 'Refused · 404 not_found' }).waitFor();
  await drawer.getByRole('button', { name: 'Close drawer', exact: true }).click();

  // A refusal over a budget opens the refused key; a provider's own 401 points at the provider key.
  await mixedRow.click();
  const mixedDrawer = page.getByRole('dialog', { name: 'mixed-alias' });
  const budget = mixedDrawer.locator('.card').filter({ hasText: 'Refused' }).locator('.what-to-do');
  await budget.getByText(/A spending budget that applies to this key refused the request/).waitFor();
  assert.equal(await budget.getByRole('link', { name: 'Open the key', exact: true }).getAttribute('href'), '/api-keys/?key=key-laptop');
  await mixedDrawer.getByRole('tab', { name: CALLS_TAB, exact: true }).click();
  await mixedDrawer.getByRole('button', { name: /fixture-rejected/ }).click();
  const providerHelp = mixedDrawer.locator('.obs-tabpane .what-to-do');
  await providerHelp.getByText(/The provider did not accept the credential the call was sent with/).waitFor();
  assert.equal(await providerHelp.getByRole('link', { name: 'Open Providers', exact: true }).getAttribute('href'), '/providers/');
  await mixedDrawer.getByRole('button', { name: /fixture-served/ }).click();
  await mixedDrawer.locator('dd').getByText('fixture-served', { exact: true }).waitFor();
  assert.equal(await mixedDrawer.locator('.what-to-do').count(), 0, 'a served call has nothing to do');
  await mixedDrawer.getByRole('button', { name: 'Close drawer', exact: true }).click();

  await page.route('**/observability/v1/usage?*', (route) => {
    const groupBy = new URL(route.request().url()).searchParams.get('groupBy');
    // By tag, three untagged provider calls make no row, but they are calls.
    const calls = groupBy === 'tag' ? 3 : 0;
    return route.fulfill({ json: { object: 'list', groupBy, data: [], summary: { calls, ...zero }, window: { since: null, until: null }, page: { next: null, hasMore: false, limit: 0 } } });
  });
  await page.route('**/observability/v1/usage/series?*', (route) =>
    route.fulfill({
      json: {
        object: 'usage_series', apiVersion: 'v1', interval: 'day', window: { since: '2026-09-16T00:00:00.000Z', until: '2026-10-17T00:00:00.000Z' }, buckets: [],
        groupBy: 'agent', rankBy: 'calls', top: 8, money: 'full', directory: { keys: {}, users: {}, workspaces: {} },
        // Refusals file under `unknown`: a series with nothing to plot.
        series: [{ name: 'unknown', totals: { ...zero, calls: 0, usageReported: 0, costReported: 0, errored: 0, rejected: 7 }, points: [{ bucket: '2026-10-16T00:00:00.000Z', ...zero, calls: 0, usageReported: 0, costReported: 0, errored: 0, rejected: 7 }] }],
        summary: { ...zero, calls: 0, usageReported: 0, costReported: 0, errored: 0, rejected: 7 },
      },
    }),
  );
  await page.goto(new URL('/usage/', base).href);
  await page.getByRole('heading', { name: 'No provider calls yet', exact: true }).waitFor();
  await page.getByText('7 requests reached the gateway and were refused before any provider call.').waitFor();
  await page.getByRole('link', { name: 'See why in Observability', exact: true }).waitFor();
  assert.equal(await page.locator('.stat-tile').filter({ hasText: /^Refused \(30 days\)/ }).locator('.stat-value').innerText(), '7');
  await page.locator('.groupby').getByRole('button', { name: 'Model alias', exact: true }).waitFor();
  await page.getByRole('columnheader', { name: /Model alias/ }).waitFor();
  assert.equal(await page.getByText(/^Over time/).count(), 0, 'no chart of refusals alone');
  await page.locator('.groupby').getByRole('button', { name: 'Tag', exact: true }).click();
  await page.locator('.stat-tile').filter({ hasText: /^Calls/ }).locator('.stat-value').getByText('3', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'No provider calls yet', exact: true }).count(), 0, 'not while the window holds provider calls');
  await page.locator('.groupby').getByRole('button', { name: 'Model alias', exact: true }).click();
  await page.getByRole('link', { name: 'See why in Observability', exact: true }).click();
  await page.waitForURL(/\/observability\/\?.*status=error/);
});

async function openOptimaTrace(page) {
  const source = { ...FIXTURE_SOURCES[0], releaseSlug: 'fixture-public' };
  await routeInventory(page, (route) => route.fulfill({ json: {
    data: [source],
    deployments: [{ deploymentId: 'fixture-deploy', providerId: 'fixture', upstreamModelId: 'fixture-text', ready: true, groups: [source] }],
  } }));
  const trace = { id: 'trace-task', title: 'Fixture task', providers: ['fixture'], startedAt: '2026-10-30T09:00:00.000Z',
    endedAt: '2026-10-30T09:00:01.000Z', status: 'ok', tags: [], callCount: 2, captureText: true };
  const call = { trajectoryId: trace.id, kind: 'provider_call', endpoint: 'chat_completions', provider: 'fixture',
    startedAt: trace.startedAt, endedAt: trace.endedAt, status: 'ok', tags: [] };
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/traces?*', (route) => route.fulfill({ json: { data: [trace] } }));
  await page.route('**/observability/v1/traces/trace-task', (route) => route.fulfill({ json: { ...trace, events: [], calls: [
    { ...call, id: 'summary-call', model: 'fixture-summary', captureText: false, requestSummary: { messageCount: 1 } },
    { ...call, id: 'text-call', model: 'fixture-text', captureText: true, finishReason: 'stop',
      request: { model: 'private-alias', reasoning: { effort: 'high' }, messages: [{ role: 'system', content: 'System prompt' }, { role: 'user', content: 'First task' },
        { role: 'assistant', content: 'Reply' }, { role: 'user', content: 'Second task' }] },
      response: { text: 'Recorded answer' } },
  ] } }));
  await page.goto(new URL('/observability/?view=sessions&trace=trace-task&request=summary-call', base).href);
  const drawer = page.getByRole('dialog', { name: trace.title });
  await drawer.getByText(/Text not captured/).first().waitFor();
  const action = drawer.getByRole('button', { name: 'Create benchmark in Optima', exact: true });
  assert.equal(await action.count(), 0);
  await drawer.getByRole('button', { name: /fixture-text/ }).click();
  await action.click();
  return page.getByRole('dialog', { name: 'Review task for Optima' });
}

test('Optima defaults to just one user message and resets extra fields on a change of turn', async ({ t }) => {
  const page = await session(t);
  const confirm = await interceptOptima(page);
  const review = await openOptimaTrace(page);
  const prompt = review.getByRole('textbox', { name: 'Prompt', exact: true });
  assert.equal(await prompt.inputValue(), 'Second task');
  const model = review.getByLabel(/Include original model/);
  const system = review.getByLabel('Include system prompt');
  const answer = review.getByLabel('Use response as correct answer');
  for (const toggle of [model, system, answer]) {
    assert.equal(await toggle.isChecked(), false);
    await toggle.check();
  }
  await review.getByLabel(/Include reasoning effort/).check();
  await review.getByLabel('User message').selectOption('0');
  assert.equal(await prompt.inputValue(), 'First task');
  assert.equal(await answer.count(), 0);
  assert.equal(await system.isChecked(), false);
  assert.equal(await model.isChecked(), false);
  await confirm({ source: 'observability', prompt: 'First task' });
});

test('Optima sends only confirmed edits, the public model and optional effort, and a reviewed answer instead of criteria', async ({ t }) => {
  const page = await session(t);
  const confirm = await interceptOptima(page);
  const review = await openOptimaTrace(page);
  await review.getByLabel('Answer criteria (optional)').fill('Unused guidance');
  await review.getByRole('textbox', { name: 'Prompt', exact: true }).fill('Approved question');
  await review.getByLabel('Include system prompt').check();
  const system = review.getByRole('textbox', { name: 'System prompt' });
  assert.equal(await system.inputValue(), 'System prompt');
  await system.fill('Approved instructions');
  const model = review.getByLabel(/Include original model.*fixture-public/);
  await model.check();
  const effort = review.getByLabel(/Include reasoning effort.*high/);
  assert.equal(await effort.isChecked(), false);
  await effort.check();
  await model.uncheck();
  assert.equal(await effort.count(), 0);
  await model.check();
  assert.equal(await effort.isChecked(), false);
  await effort.check();
  await review.getByLabel('Use response as correct answer').check();
  assert.equal(await review.getByLabel('Answer criteria (optional)').count(), 0);
  const answer = review.getByRole('textbox', { name: /Correct answer/ });
  assert.equal(await answer.inputValue(), 'Recorded answer');
  await answer.fill(' ');
  assert.equal(await review.getByRole('button', { name: 'Send to Optima' }).isDisabled(), true);
  await answer.fill('Checked answer');
  await confirm({
    source: 'observability', prompt: 'Approved question', systemPrompt: 'Approved instructions',
    model: { releaseSlug: 'fixture-public', effort: 'high' }, answer: 'Checked answer',
  });
});

test('Optima cancellation discards the edited task and a blocked popup can be retried', async ({ t }) => {
  const page = await session(t);
  const confirm = await interceptOptima(page);
  const review = await openOptimaTrace(page);
  await review.getByLabel('Include system prompt').check();
  await review.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Create benchmark in Optima', exact: true }).click();
  assert.equal(await review.getByLabel('Include system prompt').isChecked(), false);
  await review.getByLabel('Answer criteria (optional)').fill('Keep it short');
  await page.evaluate(() => {
    const open = window.open;
    window.open = () => { window.open = open; return null; };
  });
  await review.getByRole('button', { name: 'Send to Optima' }).click();
  await review.getByRole('alert').filter({ hasText: 'Allow pop-ups' }).waitFor();
  await confirm({ source: 'observability', prompt: 'Second task', criteria: 'Keep it short' });
});

test('the trace list and Usage count all of the input, cache included, name one trace, call or dropped event in the singular, and never say "0m ago"', async ({ t }) => {
  const page = await session(t);
  // The tokens of the trace whose Tokens card reads "Input 18,500": 16,800 of it read from the cache and 900 written to it.
  const totals = {
    inputTokens: 18_500, cachedInputTokens: 16_800, cacheCreationInputTokens: 900, nonCachedInputTokens: 800,
    outputTokens: 1_240, reasoningOutputTokens: 210, totalTokens: 19_740, costUsd: 0.02,
  };
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const trace = {
    id: 'trace-cached', traceId: null, title: 'cached-alias', status: 'ok', agentName: 'cached-alias', endpoint: 'messages', providers: ['anthropic'],
    keyHash: null, keyLabel: null, tags: [], startedAt: new Date(now - 53_000).toISOString(), endedAt: new Date(now - 50_000).toISOString(),
    responseTimeMs: 3000, callCount: 2, toolCalls: 0, errors: 0, ...totals,
  };
  // The store turns degraded on the first span it sheds.
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'degraded', ingest: { queueDepth: 0, queueCapacity: 1000, droppedEvents: 1, degraded: true, lastErrorAt: null } } }),
  );
  await page.route('**/observability/v1/traces?*', (route) =>
    route.fulfill({ json: { object: 'list', data: [trace], summary: { trajectories: 1, errorTrajectories: 0, spans: 2, ...totals }, page: { next: null, hasMore: false, limit: 50 } } }),
  );
  await page.route('**/observability/v1/usage?*', (route) =>
    route.fulfill({ json: { groupBy: new URL(route.request().url()).searchParams.get('groupBy'), data: [{ name: 'cached-alias', calls: 1, ...totals }], summary: { calls: 1, ...totals } } }),
  );
  const tile = (label) => page.locator('.stat-tile').filter({ hasText: new RegExp(`^${label}`) }).locator('.stat-value');
  const headStatus = page.locator('.page-head [role="status"]');

  await page.goto(new URL(TRACE_LIST, base).href);
  const row = page.getByRole('row', { name: /cached-alias/ });
  // Not 800, the input no cache read or wrote, beside a cached note larger than it.
  await row.getByRole('cell', { name: '18.5k (16.8k cached)', exact: true }).waitFor();
  assert.equal(await tile('Input tokens').innerText(), '18.5k');
  assert.match(await headStatus.innerText(), /^1 (trace|session) in (scope|this range)$/);
  // Ended 50 seconds ago.
  await row.getByRole('cell', { name: 'just now', exact: true }).waitFor();
  assert.match(await page.locator('.obs-banner').innerText(), /^Observability store degraded — 1 dropped event; (queue|backlog) 0 \/ 1000\./);

  await page.goto(new URL('/usage/?groupBy=model', base).href);
  await page.getByRole('cell', { name: 'cached-alias', exact: true }).waitFor();
  const headings = await page.getByRole('columnheader').allInnerTexts();
  const cells = await page.getByRole('row', { name: /cached-alias/ }).getByRole('cell').allInnerTexts();
  assert.equal(cells[headings.findIndex((heading) => /^Input tokens/i.test(heading))], '18500');
  assert.equal(await tile('Input tokens').innerText(), '18.5k');
  assert.match(await headStatus.innerText(), /^1 call in (scope|this range)$/);
});

test('a trace drawer splits its tokens into cache read, cache write and fresh input, then output and reasoning', async ({ t }) => {
  const page = await session(t);
  // A call that read most of its input from the cache, then one to a provider that does not report cache use.
  const tokens = (input, cached, written, output, reasoning) => ({
    inputTokens: input, outputTokens: output, totalTokens: input + output, nonCachedInputTokens: input - cached - written,
    cachedInputTokens: cached, cacheCreationInputTokens: written, reasoningOutputTokens: reasoning, costUsd: 0.01,
  });
  const span = (id, model, usage, reportsCache) => ({
    id, trajectoryId: 'trace-cached', kind: 'provider_call', provider: 'anthropic', model, agentName: 'cached-alias', endpoint: 'messages',
    status: 'ok', keyHash: null, keyLabel: null, startedAt: '2026-10-24T09:00:01.000Z', endedAt: '2026-10-24T09:00:02.000Z', durationMs: 1000,
    finishReason: 'end_turn', tags: [], requestSummary: null, error: null, captureText: false, toolCallNames: [], ...usage,
    reportedUsage: {
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
      cachedInputTokens: reportsCache ? usage.cachedInputTokens : null, cacheCreationInputTokens: reportsCache ? usage.cacheCreationInputTokens : null,
      reasoningOutputTokens: usage.reasoningOutputTokens || null, costUsd: usage.costUsd,
    },
  });
  const cached = span('span-cached', 'fixture-cached', tokens(18_200, 16_800, 900, 1_200, 210), true);
  const plain = span('span-plain', 'fixture-plain', tokens(300, 0, 0, 40, 0), false);
  const trace = {
    id: 'trace-cached', traceId: null, title: 'cached-alias', status: 'ok', agentName: 'cached-alias', endpoint: 'messages', providers: ['anthropic'],
    keyHash: null, keyLabel: null, tags: [], startedAt: '2026-10-24T09:00:00.000Z', endedAt: '2026-10-24T09:00:03.000Z', responseTimeMs: 3000,
    callCount: 2, toolCalls: 0, errors: 0, ...tokens(18_500, 16_800, 900, 1_240, 210), costUsd: 0.02,
  };
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/traces?*', (route) =>
    route.fulfill({ json: { object: 'list', data: [trace], summary: { trajectories: 1, errorTrajectories: 0, spans: 2, ...tokens(18_500, 16_800, 900, 1_240, 210) }, page: { next: null, hasMore: false, limit: 50 } } }),
  );
  await page.route('**/observability/v1/traces/trace-cached', (route) => route.fulfill({ json: { ...trace, captureText: false, events: [], calls: [cached, plain] } }));
  const rows = async (card) => (await card.locator('tbody tr').allInnerTexts()).map((row) => row.replace(/\s+/g, ' ').trim());

  await page.goto(new URL(TRACE_LIST, base).href);
  await page.getByRole('row', { name: /cached-alias/ }).click();
  const drawer = page.getByRole('dialog', { name: 'cached-alias' });
  const card = drawer.locator('.token-breakdown');
  await card.getByRole('heading', { name: 'Tokens', exact: true }).waitFor();
  // The second provider left its cache use unknown: its input is a part of its own, and the shares are the least the cache did.
  await card.getByText('91% of the input was read from the cache, and 5% written to it. Some calls did not report cache use, so the cache may have done more.', { exact: true }).waitFor();
  assert.deepEqual(await rows(card), [
    'Input 18,500', 'Cache read 16,800 91%', 'Cache write 900 5%', 'Fresh input 500 3%', 'Cache use not reported 300 2%', 'Output 1,240', 'Response 1,030 83%', 'Reasoning 210 17%',
  ]);
  // Input and output on one scale, each split in proportion, one colour per token type.
  const track = await card.locator('.token-track').first().boundingBox();
  const [input, output] = await Promise.all((await card.locator('.token-bar').all()).map((bar) => bar.boundingBox()));
  assert.ok(Math.abs(input.width - track.width) < 1, 'the larger bar fills its track');
  assert.ok(Math.abs(output.width - (track.width * 1_240) / 18_500) < 1, 'the output bar is to the input bar as their counts');
  const segments = await card.locator('.token-seg').evaluateAll((elements) =>
    elements.map((element) => ({ type: element.className.replace('token-seg ', ''), width: element.getBoundingClientRect().width, colour: getComputedStyle(element).backgroundColor })),
  );
  assert.deepEqual(segments.map((segment) => segment.type), ['tok-cache-read', 'tok-cache-write', 'tok-fresh', 'tok-input', 'tok-response', 'tok-reasoning']);
  const free = input.width - 3 * 2;
  assert.ok(Math.abs(segments[0].width - (free * 16_800) / 18_500) < 1.5, 'the cache read is its share of the input bar');
  assert.ok(Math.abs(segments[2].width - (free * 500) / 18_500) < 1.5, 'the fresh input is its share of the input bar');
  assert.equal(new Set(segments.map((segment) => segment.colour)).size, 6);
  assert.equal(await card.locator('.token-bars').getAttribute('aria-hidden'), 'true', 'the table, not the bars, carries the counts');
  assert.equal(await card.locator('thead th').first().evaluate((th) => getComputedStyle(th).borderBottomWidth), '1px', 'the headings keep their rule');
  // No tile counts the input another way beside it.
  assert.deepEqual(await drawer.locator('.stat-label').allInnerTexts(), [CALLS_WORD, 'Estimated cost', 'Response time', 'Tool calls']);
  if (shots) await drawer.screenshot({ path: `${shots}/trace-tokens-light.png`, animations: 'disabled' });

  // Each call has its own; a provider that does not report cache use says so, and its input is drawn whole.
  await drawer.getByRole('tab', { name: CALLS_TAB, exact: true }).click();
  await drawer.getByRole('button', { name: /fixture-plain/ }).click();
  await card.getByText('Cache use was not reported.', { exact: true }).waitFor();
  assert.deepEqual(await rows(card), ['Input 300', 'Output 40']);
  assert.deepEqual(await card.locator('.token-seg').evaluateAll((elements) => elements.map((element) => element.className)), ['token-seg tok-input', 'token-seg tok-response']);
  if (shots) await card.screenshot({ path: `${shots}/trace-tokens-unreported.png`, animations: 'disabled' });
  await drawer.getByRole('button', { name: /fixture-cached/ }).click();
  await card.getByText('92% of the input was read from the cache, and 5% written to it.', { exact: true }).waitFor();
  assert.deepEqual((await rows(card)).slice(0, 4), ['Input 18,200', 'Cache read 16,800 92%', 'Cache write 900 5%', 'Fresh input 500 3%']);

  // On a phone the card stays inside the drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await drawer.getByRole('tab', { name: 'Summary', exact: true }).click();
  await card.getByRole('cell', { name: '18,500', exact: true }).waitFor();
  await card.getByRole('heading', { name: 'Tokens', exact: true }).waitFor();
  for (const box of [card, card.locator('.tbl-scroll')])
    assert.ok(await box.evaluate((element) => element.scrollWidth <= element.clientWidth), 'nothing in the card overflows it');
  if (shots) await card.screenshot({ path: `${shots}/trace-tokens-390.png`, animations: 'disabled' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page does not scroll sideways');
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => localStorage.setItem('tokedex-theme', 'dark'));
    await page.goto(new URL('/observability/?trace=trace-cached', base).href);
    await card.getByRole('heading', { name: 'Tokens', exact: true }).waitFor();
    await drawer.screenshot({ path: `${shots}/trace-tokens-dark.png`, animations: 'disabled' });
  }
});

test('a saved benchmark ranking shows the chosen variants by model identity and keeps the gateway order', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const operatorStrategies = {
    language: 'strategy-tree.v1', fields: [], comparisons: ['>='], sortFields: ['cost-per-task'], metrics: ['fixture-index.v1'],
    definitions: [{ id: 'budget', errors: [],
      tree: { strategy: { pipeline: [{ filter: { intelligence: { '>=': 40 } } }, { sort: [{ 'cost-per-task': 'asc' }] }] },
        facts: { intelligence: { metric: 'fixture-index.v1' }, 'cost-per-task': { metric: 'fixture-index.v1' } } },
      modelGroups: [{ id: 'team', available: true, explanation: { members: [
        { model: 'catalogue:fixture-haiku', outcome: 'excluded', reason: 'filter', actual: 25, test: { intelligence: { '>=': 40 } } },
        { model: 'catalogue:fixture-sol', outcome: 'ranked', position: 1, metrics: { 'cost-per-task': 0.29 } },
      ] } }],
    }],
  };
  const team = { ...TEAM_BODY, strategy: { operator: 'budget' }, members: [
    { sourceGroupIds: { [CHAT]: 'sol-chat' }, rankingVariantId: 'fixture-high' },
    { sourceGroupIds: { [CHAT]: 'haiku-chat' }, rankingVariantId: 'fixture-default' },
  ] };
  const view = { ...MG_VIEW, intent: { ...MG_VIEW.intent, modelGroups: { team } } };
  await modelGroupGatewayRoutes(page, { view, capabilities: { ...MG_CAPABILITIES, operatorStrategies } });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  await page.getByRole('button', { name: 'See how it ranked' }).click();
  const panel = page.getByRole('region', { name: 'Lowest cost per task' });
  await panel.getByText('Require an Intelligence Index of at least 40.').waitFor();
  const rows = panel.locator('tbody tr');
  assert.deepEqual(await rows.first().locator('td').allInnerTexts(), ['Fixture Labs Sol\nhigh effort', '44.5', '$0.29', 'Ranked 1']);
  assert.deepEqual(await rows.last().locator('td').allInnerTexts(), ['Fixture Labs Haiku\nNo reasoning', '25', '$0.01', 'Excluded']);
  assert.equal(await panel.locator('.rt-card-head .chip').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /catalogue:/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await panel.evaluate((element) => element.getBoundingClientRect().right <= window.innerWidth));
});

test('custom strategies an operator saved are explained in plain words, with how each ranked its router', async ({ t }) => {
  const page = await session(t);
  await managementRoutes(page);
  const operatorStrategies = {
    language: 'strategy-tree.v1', fields: [{ name: 'intelligence', type: 'number', minimum: 0, maximum: 100 }],
    comparisons: ['>=', '<=', '>', '<'], sortFields: ['intelligence', 'price'], metrics: ['fixture-index.v1'],
    definitions: [{ id: 'broken', errors: [{ path: '/strategy', code: 'reserved-operator', message: 'Unsupported operator' }], modelGroups: [] }, { id: 'measured', digest: 'sha256:fixture',
      tree: { language: 'strategy-tree.v1', strategy: { pipeline: [{ filter: { intelligence: { '>=': 50 } } }, { sort: [{ intelligence: 'desc' }] }] }, facts: { intelligence: { metric: 'fixture-index.v1' } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: [] }, errors: [],
      modelGroups: [{ id: 'team', available: true, explanation: { members: [
        { model: 'fixture-sol', outcome: 'ranked', position: 1, metrics: { intelligence: 70 } },
        { model: 'fixture-haiku', outcome: 'excluded', reason: 'missing-fact', fact: 'intelligence', detail: 'estimated-index', rule: '/strategy/pipeline/0/filter/intelligence' },
      ] } }] }, { id: 'withdrawn', digest: 'sha256:withdrawn', tree: {}, errors: [{ path: '/facts/intelligence/metric', code: 'unknown-metric', message: 'Metric is no longer published' }],
      modelGroups: [{ id: 'stale-team', available: false, problem: 'retired member Group' }] }, { id: 'priced', digest: 'sha256:priced',
      tree: { language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ price: 'asc' }] }] }, facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] }, errors: [],
      modelGroups: [] }],
  };
  await modelGroupGatewayRoutes(page, { capabilities: { ...MG_CAPABILITIES, operatorStrategies } });
  await page.goto(new URL('/models/', base).href);
  await modelsTab(page, 'Routing');
  const section = page.getByRole('region', { name: 'Routing strategies', exact: true });
  const measured = section.getByRole('article', { name: 'Custom strategy measured', exact: true });
  await measured.getByText('Keeps models with an Intelligence Index of at least 50, then ranks them by Intelligence Index, highest first.', { exact: true }).waitFor();
  await measured.getByText('Saved by an operator · read-only here', { exact: true }).waitFor();
  await measured.getByText('Intelligence Index', { exact: true }).waitFor();
  await measured.getByText('team-fb', { exact: true }).waitFor();
  await measured.getByRole('button', { name: 'See how it ranked', exact: true }).click();
  await measured.getByText('the one router that uses it', { exact: false }).waitFor();
  const explanation = measured.getByRole('table', { name: 'How measured ranked the models in team-fb', exact: true });
  await explanation.getByText('Ranked 1', { exact: true }).waitFor();
  await explanation.getByRole('columnheader', { name: 'Index', exact: true }).waitFor();
  await explanation.getByRole('cell', { name: '70', exact: true }).waitFor();
  await explanation.getByText('Only an estimated Intelligence Index', { exact: true }).waitFor();
  const broken = section.getByRole('article', { name: 'Custom strategy broken', exact: true });
  await broken.getByText('It can’t be used until an operator fixes its definition.').waitFor();
  await broken.getByText('(reserved-operator at /strategy)', { exact: false }).waitFor();
  await section.getByRole('article', { name: 'Custom strategy withdrawn', exact: true }).getByText('Metric is no longer published', { exact: false }).waitFor();
  await measured.getByText('Definition', { exact: true }).click();
  await measured.getByText('sha256:fixture', { exact: true }).waitFor();
  await measured.locator('pre').getByText(/maximumNativeAttempts/).waitFor();
  assert.equal(await section.locator('input,textarea').count(), 0, 'the dashboard never changes a strategy');
  if (shots) await section.screenshot({ path: `${shots}/routing-strategies.png`, animations: 'disabled' });

  await page.getByRole('button', { name: '+ New router', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New router', exact: true });
  await dialog.getByRole('radio', { name: /^Custom strategy/ }).check();
  assert.deepEqual(await dialog.getByLabel('Custom strategy to use').locator('option').allInnerTexts(), ['measured', 'priced'],
    'every definition without errors, one that reads the Intelligence Index too');
  await dialog.getByLabel('Model ID').fill('team/priced');
  for (const model of ['fixture-sol', 'fixture-haiku']) await dialog.getByRole('button', { name: `Add ${model}`, exact: true }).click();
  // measured reads the Intelligence Index, so each model is ranked at a variant; priced reads none.
  await dialog.getByLabel('Variant to rank fixture-sol at', { exact: true }).waitFor();
  await dialog.getByLabel('Custom strategy to use').selectOption('priced');
  assert.equal(await dialog.getByLabel('Variant to rank fixture-sol at', { exact: true }).count(), 0);
  await dialog.getByRole('status').getByRole('heading', { name: 'Fixture Labs Sol', exact: true }).waitFor();
  await dialog.getByText('Falls back on provider outages · up to 2 attempts', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Change', exact: true }).click();
  assert.equal(await dialog.getByRole('checkbox', { name: 'Rate limited', exact: true }).count(), 0, 'only failures the strategy allows');
  await deferRequests(page, '/control/compiled/model-groups/team-priced', 'PUT');
  await dialog.getByRole('button', { name: 'Create router', exact: true }).click();
  await page.waitForFunction(() => window.pendingRequests.length === 1);
  const body = JSON.parse(await page.evaluate(() => window.pendingRequests[0].body));
  assert.deepEqual(body.strategy, { operator: 'priced' });
  assert.ok(body.members.every((member) => !('rankingVariantId' in member)), 'a strategy that reads no index is sent no variant');
  assert.deepEqual(body.fallbackEligibleFailureClasses, ['provider-unavailable']);
  assert.equal(body.maxRequestNativeAttempts, 2, 'capped by the definition');
});

for (const settleEarly of [false, true]) sessionShellTest(`Observability request-query edits compose while a prior navigation is held (${settleEarly ? 'promise settles before query commit' : 'promise waits for query commit'})`, async ({ t }) => {
  const page = await session(t);
  const missing = '00000000-1111-4222-8333-444444444444';
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/calls?*', (route) => route.fulfill({ json: { data: [], summary: { calls: 0 } } }));
  await page.goto(new URL(`/observability/?request=${missing}`, base).href);
  await page.getByRole('heading', { name: `No request ${missing} here` }).waitFor();
  // The workspace selector names the workspace chosen in the address first, a navigation of its own.
  await page.waitForURL((url) => url.searchParams.has('ws'));
  // Hold the public router transport, not the component's state: the user can
  // search while a shallow navigation has not committed its query yet.
  await page.evaluate((settleEarly) => {
    const router = window.next.router;
    window.originalReplace = router.replace.bind(router);
    window.heldNavigations = [];
    router.replace = (...args) => {
      const committed = new Promise((resolve, reject) => {
        window.heldNavigations.push({ target: args[0], release: () => window.originalReplace(...args).then(resolve, reject) });
      });
      return settleEarly ? Promise.resolve(true) : committed;
    };
  }, settleEarly);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).last().click();
  const finder = page.getByRole('textbox', { name: 'Search requests', exact: true });
  await finder.fill('new filter');
  await finder.press('Enter');
  await page.waitForFunction(() => window.heldNavigations.length >= 2);
  const targets = await page.evaluate(() => window.heldNavigations.map(({ target }) => target.query));
  assert.equal(targets[0].request, undefined);
  assert.equal(targets[1].q, 'new filter');
  assert.equal(targets[1].request, undefined, 'search cannot resurrect the dismissed request id');
  await page.evaluate(async () => {
    window.next.router.replace = window.originalReplace;
    for (const navigation of window.heldNavigations) await navigation.release();
  });
  await page.waitForURL((url) => url.searchParams.get('q') === 'new filter' && !url.searchParams.has('request'));
});

sessionShellTest('Observability text-search debounce preserves a request row opened before the filter commits', async ({ t }) => {
  const page = await session(t);
  const requestId = '22222222-3333-4444-8555-666666666666';
  const traceId = 'trace-filter-selection';
  const zero = { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  const call = {
    id: requestId, trajectoryId: traceId, kind: 'provider_call', status: 'ok', error: null,
    endpoint: 'chat_completions', provider: 'openai', model: 'fixture-filter-model',
    startedAt: '2026-10-30T09:00:00.000Z', endedAt: '2026-10-30T09:00:01.000Z', durationMs: 1000,
    finishReason: 'stop', tags: [], keyId: null, userId: null, workspaceId: 'ws_default', principalKind: 'none',
    usageReported: true, costReported: false, ...zero,
  };
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/calls?*', (route) => route.fulfill({ json: {
    data: [call], summary: { calls: 1, ...zero }, money: 'hidden',
  } }));
  await page.route(`**/observability/v1/traces/${traceId}`, (route) => route.fulfill({ json: {
    id: traceId, traceId: null, title: 'Filter selection', status: 'ok', agentName: 'fixture-filter',
    endpoint: 'chat_completions', providers: ['openai'], keyHash: null, keyLabel: null, tags: [],
    startedAt: call.startedAt, endedAt: call.endedAt, responseTimeMs: 1000,
    callCount: 1, toolCalls: 0, errors: 0, ...zero, captureText: false, events: [], money: 'hidden',
    calls: [{ ...call, agentName: 'fixture-filter', keyHash: null, keyLabel: null, requestSummary: null, captureText: false }],
  } }));
  await page.goto(new URL('/observability/', base).href);
  const row = page.getByRole('row', { name: /fixture-filter-model/ });
  await row.waitFor();
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1000));
  // Hold the debounce clock so the row opens within its 300 ms window.
  await page.getByRole('textbox', { name: 'Search requests', exact: true }).fill('fixture-filter');
  await row.click();
  await page.waitForURL((url) => url.searchParams.get('trace') === traceId && url.searchParams.get('request') === requestId);
  const drawer = page.getByRole('dialog', { name: 'Filter selection', exact: true });
  const requestsTab = drawer.getByRole('tab', { name: 'Requests', exact: true });
  await drawer.locator('.kv').getByText(requestId, { exact: true }).waitFor();
  assert.equal(await requestsTab.getAttribute('aria-selected'), 'true');
  assert.equal(new URL(page.url()).searchParams.get('q'), null, 'the row opens before the text filter commits');
  await page.clock.runFor(300);
  await page.waitForURL((url) => url.searchParams.get('q') === 'fixture-filter');
  const filtered = new URL(page.url());
  assert.equal(filtered.searchParams.get('trace'), traceId, 'debouncing keeps the open drawer');
  assert.equal(filtered.searchParams.get('request'), requestId, 'debouncing keeps the selected request');
  assert.equal(await requestsTab.getAttribute('aria-selected'), 'true', 'the drawer stays on Requests after filtering');
  await drawer.locator('.kv').getByText(requestId, { exact: true }).waitFor();
});

sessionShellTest('Observability ordinary text filtering replaces a selected request without repeating its lookup', async ({ t }) => {
  const page = await session(t);
  const missing = '11111111-2222-4333-8444-555555555555';
  const lookups = [];
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/calls?*', (route) => {
    const id = new URL(route.request().url()).searchParams.get('requestId');
    if (id) lookups.push(id);
    return route.fulfill({ json: { data: [], summary: { calls: 0 } } });
  });
  await page.goto(new URL(`/observability/?request=${missing}`, base).href);
  await page.getByRole('heading', { name: `No request ${missing} here` }).waitFor();
  await page.evaluate(() => {
    const router = window.next.router;
    const replace = router.replace.bind(router);
    window.filterTargets = [];
    router.replace = (...args) => {
      window.filterTargets.push(args[0]);
      return replace(...args);
    };
  });
  await page.getByRole('textbox', { name: 'Search requests', exact: true }).fill('ordinary text');
  await page.waitForFunction(() => window.filterTargets.some((target) => target.query.q === 'ordinary text'));
  const targets = await page.evaluate(() => window.filterTargets.filter((target) => target.query.q === 'ordinary text'));
  assert.ok(targets.every((target) => !Object.hasOwn(target.query, 'request')), 'a text filter supersedes the request lookup');
  await page.waitForURL((url) => url.searchParams.get('q') === 'ordinary text' && !url.searchParams.has('request'));
  assert.deepEqual(lookups, [missing]);
});

sessionShellTest('Observability URL-query synchronization cannot overwrite typing at the first Sessions commit', async ({ t }) => {
  const page = await session(t);
  const typed = '3f2a91c0-7b1e-4c2d-9a4f-0e8d6c5b4a39';
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok' } }));
  await page.route('**/observability/v1/traces?*', (route) => route.fulfill({ json: { data: [], summary: { trajectories: 0 } } }));
  await page.addInitScript((value) => {
    const observer = new MutationObserver(() => {
      const input = document.querySelector('input[aria-label="Search sessions"]');
      if (!input) return;
      observer.disconnect();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true });
  }, typed);
  await page.goto(new URL('/observability/?view=sessions&q=previous-filter', base).href);
  await page.waitForURL((url) => url.searchParams.get('q') === typed);
  assert.equal(await page.getByRole('textbox', { name: 'Search sessions', exact: true }).inputValue(), typed);
});

sessionShellTest('Observability lists requests, opens an id only on submission, says why one is not found, and hides amounts its reader may not see', async ({ t }) => {
  const page = await session(t);
  const zero = { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  const FOUND = '3f2a91c0-7b1e-4c2d-9a4f-0e8d6c5b4a39';
  const MISSING = '00000000-1111-4222-8333-444444444444';
  const call = (id, extra = {}) => ({
    id, trajectoryId: `trace-of-${id}`, kind: 'provider_call', status: 'ok', error: null, endpoint: 'chat_completions', provider: 'openai', model: 'gpt-fixture',
    startedAt: '2026-10-30T09:00:00.000Z', endedAt: '2026-10-30T09:00:01.000Z', durationMs: 1000, finishReason: 'stop', tags: [],
    keyId: 'key-laptop', userId: null, workspaceId: 'ws_default', principalKind: 'none', usageReported: true, costReported: false,
    ...zero, inputTokens: 1200, outputTokens: 40, totalTokens: 1240, ...extra,
  });
  const lookups = [];
  await page.route('**/observability/v1/status', (route) => route.fulfill({ json: { state: 'ok', oldestStartedAt: '2026-10-01T00:00:00.000Z' } }));
  await page.route('**/observability/v1/calls?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const requestId = params.get('requestId');
    if (requestId !== null) lookups.push(requestId);
    const data = requestId === null ? [call(FOUND), call('second-request', { status: 'error', error: { httpStatus: 429, code: 'rate_limited', type: 'rate_limit_error', retryable: true } })] : requestId === FOUND ? [call(FOUND)] : [];
    // This reader may not see amounts: the server sends none.
    return route.fulfill({ json: {
      object: 'list', data, page: { next: null, hasMore: false, limit: 50 }, money: 'hidden',
      summary: { calls: data.length, ...zero, inputTokens: 2400, coverage: { calls: data.length, usageReported: data.length, costReported: 0, errored: 1 } },
      directory: { keys: { 'key-laptop': { name: 'my-laptop', state: 'active' } }, users: {}, workspaces: {} },
    } });
  });
  await page.route(`**/observability/v1/traces/trace-of-${FOUND}`, (route) => route.fulfill({ json: {
    id: `trace-of-${FOUND}`, traceId: null, title: 'fixture-alias', status: 'ok', agentName: 'fixture-alias', endpoint: 'chat_completions', providers: ['openai'],
    keyHash: null, keyLabel: 'key-laptop', tags: [], startedAt: '2026-10-30T09:00:00.000Z', endedAt: '2026-10-30T09:00:01.000Z', responseTimeMs: 1000,
    callCount: 1, toolCalls: 0, errors: 0, ...zero, captureText: false, events: [], money: 'hidden',
    calls: [{ ...call(FOUND), trajectoryId: `trace-of-${FOUND}`, agentName: 'fixture-alias', keyHash: null, keyLabel: 'key-laptop', requestSummary: null, captureText: false }],
  } }));

  await page.goto(new URL('/observability/', base).href);
  const row = page.getByRole('row', { name: /my-laptop/ }).first();
  await row.waitFor();
  assert.match(await page.locator('.page-head [role="status"]').innerText(), /^2 requests in this range$/);
  assert.equal(await page.getByRole('tab', { name: 'Requests', exact: true }).getAttribute('aria-selected'), 'true');
  const headings = await page.getByRole('columnheader').allInnerTexts();
  const cost = headings.findIndex((heading) => /^Cost/i.test(heading));
  assert.equal(await row.getByRole('cell').nth(cost).innerText(), '—', 'a hidden amount is never $0.00');
  await page.getByRole('row', { name: /rate_limited/ }).waitFor();
  assert.equal(await page.locator('.stat-tile').filter({ hasText: /^Estimated cost/ }).locator('.stat-value').innerText(), '—');
  assert.equal(await page.locator('aside').getByRole('textbox').count(), 0, 'request lookup does not interrupt sidebar navigation');
  const finder = page.getByRole('textbox', { name: 'Search requests', exact: true });
  await page.getByText('You can also paste an SDK error message.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Open request', exact: true }).count(), 0);
  if (shots) {
    await page.screenshot({ path: `${shots}/requests-view.png`, animations: 'disabled' });
    await chooseTheme(page, 'Dark');
    await page.locator('.app.theme-dark').waitFor();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await page.screenshot({ path: `${shots}/requests-view-dark.png`, animations: 'disabled' });
    await chooseTheme(page, 'Light');
    await page.locator('.app.theme-light').waitFor();
  }

  // Replace a text filter with an SDK error; the paste remains editable until submission.
  await finder.fill('gpt-fixture');
  await page.waitForURL((url) => url.searchParams.get('q') === 'gpt-fixture');
  const sdkError = `openai.RateLimitError: Error code: 429 - request_id: ${FOUND.toUpperCase()}`;
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate((text) => navigator.clipboard.writeText(text), sdkError);
  await finder.focus();
  await finder.press('ControlOrMeta+A');
  await finder.press('ControlOrMeta+V');
  await page.getByRole('button', { name: 'Open request', exact: true }).waitFor();
  await page.waitForTimeout(500); // Past the text-search debounce: an id must still await submission.
  assert.equal(await finder.inputValue(), sdkError);
  assert.equal(new URL(page.url()).searchParams.get('request'), null);
  assert.equal(await page.getByRole('dialog', { name: 'fixture-alias' }).count(), 0);
  assert.deepEqual(lookups, [], 'pasting a request id does not look it up');
  if (shots) await page.screenshot({ path: `${shots}/request-search-ready.png`, animations: 'disabled' });
  await finder.press('Enter');
  await page.waitForURL(new RegExp(`trace=trace-of-${FOUND}.*request=${FOUND}|request=${FOUND}.*trace=trace-of-${FOUND}`));
  const drawer = page.getByRole('dialog', { name: 'fixture-alias' });
  await drawer.getByRole('tab', { name: 'Requests', exact: true }).waitFor();
  assert.equal(await drawer.getByRole('tab', { name: 'Requests', exact: true }).getAttribute('aria-selected'), 'true', 'the drawer opens on the request');
  await drawer.locator('.kv').getByText(FOUND, { exact: true }).waitFor();
  await drawer.locator('.kv').getByRole('button', { name: /Copy id/ }).waitFor();
  assert.equal(await drawer.locator('.obs-tabpane .stat-tile').filter({ hasText: /^Estimated cost/ }).locator('.stat-value').innerText(), '—');
  if (shots) await drawer.screenshot({ path: `${shots}/found-request.png`, animations: 'disabled' });
  await drawer.getByRole('button', { name: 'Close drawer', exact: true }).click();
  await page.waitForURL((url) => !url.searchParams.has('trace'));
  await page.waitForTimeout(500); // A pending search debounce must not restore the old filter.
  assert.equal(new URL(page.url()).searchParams.get('q'), null, 'opening a request clears the previous text filter');
  assert.equal(new URL(page.url()).searchParams.get('request'), null);
  assert.equal(await finder.inputValue(), '', 'the search input and URL reset together');
  if (shots) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await page.screenshot({ path: `${shots}/requests-view-mobile.png`, animations: 'disabled' });
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  // A typed id also waits, and the visible action offers the same lookup as Enter.
  await finder.fill(MISSING);
  await page.getByRole('button', { name: 'Open request', exact: true }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await finder.inputValue(), MISSING);
  assert.equal(new URL(page.url()).searchParams.get('request'), null);
  assert.deepEqual(lookups, [FOUND], 'typing a request id does not look it up');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the request search fits a phone viewport');
  if (shots) await page.screenshot({ path: `${shots}/request-search-mobile.png`, animations: 'disabled' });
  await page.getByRole('button', { name: 'Open request', exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  const panel = page.locator('.request-not-found');
  await panel.getByRole('heading', { name: `No request ${MISSING} here` }).waitFor();
  await panel.getByText(/older than this gateway keeps: requests are kept from/).waitFor();
  await panel.getByText(/sent with tracing turned off/).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/request-not-found.png`, animations: 'disabled' });
  await Promise.all([
    page.waitForResponse((response) => response.url().includes(`requestId=${MISSING}`)),
    panel.getByRole('button', { name: 'Look again', exact: true }).click(),
  ]);
  assert.equal(lookups.filter((id) => id === MISSING).length, 2, 'Look again asks again');
  assert.equal(lookups.filter((id) => id === FOUND).length, 1);

  // Ordinary text continues to filter requests without attempting an id lookup.
  await page.getByRole('button', { name: 'Dismiss', exact: true }).last().click();
  await finder.fill('not an id');
  await page.waitForURL((url) => url.searchParams.get('q') === 'not an id');
  assert.equal(await page.getByRole('button', { name: 'Open request', exact: true }).count(), 0);
  await finder.press('Enter');
  assert.equal(new URL(page.url()).searchParams.get('request'), null);
  assert.equal(lookups.length, 3, 'ordinary text is not looked up as a request id');

  // In the Sessions view a pasted UUID is searched for: a coding client's session id is one too.
  // Type at the first DOM commit of the Sessions input.
  await page.evaluate((value) => {
    const observer = new MutationObserver(() => {
      const input = document.querySelector('input[aria-label="Search sessions"]');
      if (!input) return;
      observer.disconnect();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  }, FOUND);
  await page.getByRole('tab', { name: 'Sessions', exact: true }).click();
  await page.waitForURL(/view=sessions/);
  await page.waitForURL(new RegExp(`q=${FOUND}`));
  assert.equal(new URL(page.url()).searchParams.get('request'), null);
  assert.equal(await page.getByRole('button', { name: 'Open request', exact: true }).count(), 0);

  // Shared request links still open directly, without submitting a search.
  await page.goto(new URL(`/observability/?request=${FOUND}`, base).href);
  await drawer.locator('.kv').getByText(FOUND, { exact: true }).waitFor();
});

async function fidelityPlayground(t) {
  const page = await session(t, { 'pg-new-trajectory': false, 'pg-auto-run': false });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  return page;
}

async function playgroundPreview(page) {
  return JSON.parse(await page.locator('.pg-preview-body').innerText()).body;
}

// Independent inventory: adding/removing a real dropdown option must update the
// matrix deliberately, not silently shrink the tested surface.
const conversationExamples = ['simple-chat', 'streaming-chat', 'system-prompt-persona', 'structured-output',
  'tool-calling', 'reasoning', 'anthropic-messages', 'responses-api', 'responses-streaming'];
const conversationPaths = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };
const signedThinking = [{ type: 'thinking', thinking: 'private reasoning', signature: 'signed-thought' },
  { type: 'redacted_thinking', data: 'opaque-redacted' }];
const opaqueReasoning = { type: 'reasoning', id: 'reasoning-native', encrypted_content: 'opaque-reasoning', summary: [] };

function conversationOutput(endpoint, tool, text = 'Native answer') {
  if (endpoint === 'chat') return { role: 'assistant', content: tool ? null : text,
    ...(tool ? { tool_calls: [{ id: 'native-call', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Oslo"}' } }] } : {}) };
  if (endpoint === 'responses') return [opaqueReasoning, tool
    ? { type: 'function_call', id: 'native-item', call_id: 'native-call', name: 'get_weather', arguments: '{"location":"Oslo"}' }
    : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
  return [...signedThinking, tool ? { type: 'tool_use', id: 'native-call', name: 'get_weather', input: { location: 'Oslo' } }
    : { type: 'text', text }];
}

function conversationReply(endpoint, stream, tool, text, request) {
  const output = endpoint === 'responses' && !request?.include?.includes('reasoning.encrypted_content')
    ? conversationOutput(endpoint, tool, text).filter((item) => item.type !== 'reasoning')
    : conversationOutput(endpoint, tool, text);
  if (!stream) return { json: endpoint === 'chat' ? { choices: [{ message: output }] }
    : endpoint === 'responses' ? { output } : { role: 'assistant', content: output } };
  const events = endpoint === 'chat' ? [{ choices: [{ delta: { content: text ?? 'Native answer' } }] }]
    : endpoint === 'responses' ? [
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { output } },
    ] : output.flatMap((block, index) => {
      if (block.type === 'thinking') return [
        { type: 'content_block_start', index, content_block: { ...block, thinking: '', signature: '' } },
        { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } },
        { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'signed-' } },
        { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'thought' } },
        { type: 'content_block_stop', index },
      ];
      if (block.type === 'tool_use') return [
        { type: 'content_block_start', index, content_block: { ...block, input: {} } },
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"location":' } },
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '"Oslo"}' } },
        { type: 'content_block_stop', index },
      ];
      return [{ type: 'content_block_start', index, content_block: block }, { type: 'content_block_stop', index }];
    });
  return { contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') };
}

async function assertConversationPreview(page) {
  const preview = await playgroundPreview(page);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('tab', { name: 'Response', exact: true }).click();
  return preview;
}

test('Playground fresh-store model autofill keeps the default example unmodified', async ({ t }) => {
  const page = await session(t, {}, { deviceScaleFactor: shots ? 2 : 1 });
  await page.addInitScript(() => localStorage.removeItem('tokedex-playground'));
  if (shots) await page.setViewportSize({ width: 1280, height: 900 });
  await openPlayground(page);
  await page.waitForFunction(() => document.querySelector('#test-model')?.value === 'fixture-model');
  assert.equal(await page.locator('#example-select').inputValue(), 'simple-chat');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('tokedex-playground')));
  assert.equal(saved['test-model'], 'fixture-model', 'automatic discovery still persists the chosen model');
  assert.equal(saved['example-modified'], false, 'automatic discovery is not a user edit');
  if (shots) {
    assert.equal(await page.evaluate(() => devicePixelRatio), 2);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `${shots}/playground-fresh-autofill.png`, fullPage: true, animations: 'disabled' });
  }
  await page.locator('#test-prompt').fill('An actual user edit');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat (modified)');
});

for (const endpoint of Object.keys(conversationPaths)) for (const stream of endpoint === 'chat' ? [false] : [false, true]) {
  test(`Playground standalone ${endpoint} stream=${stream} never promotes earlier output when a later tool turn is discarded`, async ({ t }) => {
    const page = await session(t, { 'test-model': 'fixture-model', 'pg-new-trajectory': false }, { deviceScaleFactor: shots ? 2 : 1 });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      return route.fulfill(conversationReply(endpoint, body.stream === true, requests.length === 2,
        requests.length === 1 ? 'Earlier standalone answer' : 'Replacement answer', body));
    });
    if (shots && endpoint === 'messages' && !stream) await page.setViewportSize({ width: 1280, height: 900 });
    await openPlayground(page);
    await page.locator('#example-select').selectOption('tool-calling');
    await page.locator('#test-endpoint').selectOption(endpoint);
    await page.locator('#pg-auto-run').uncheck();
    if (endpoint !== 'chat') await page.locator('#test-stream').setChecked(stream);
    assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), false);
    const prompt = await page.locator('#test-prompt').inputValue();
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.equal(await page.locator('#test-output').innerText(), 'Earlier standalone answer');
    assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), false);
    await page.locator('#sendBtn').click();
    await page.locator('.tool-send-results').waitFor();
    assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), true);
    assert.equal(requests.length, 2, 'Auto-run off sends no continuation');
    assert.deepEqual(endpoint === 'responses' ? requests[1].input : requests[1].messages,
      endpoint === 'responses' ? prompt : [{ role: 'user', content: prompt }], 'the second Send is standalone too');
    await page.getByLabel('Result for get_weather').fill('Discarded tool edit');
    await page.locator('#test-prompt').fill('Replacement standalone prompt');
    assert.equal(await page.locator('.tool-send-results').count(), 0);
    assert.equal(await page.locator('.conversation-thread .turn').count(), 0, 'no earlier standalone turn becomes conversation history');
    const preview = await assertConversationPreview(page);
    assert.deepEqual(endpoint === 'responses' ? preview.input : preview.messages,
      endpoint === 'responses' ? 'Replacement standalone prompt' : [{ role: 'user', content: 'Replacement standalone prompt' }]);
    if (shots && endpoint === 'messages' && !stream) {
      assert.equal(await page.evaluate(() => devicePixelRatio), 2);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({ path: `${shots}/playground-standalone-draft-replacement.png`, fullPage: true, animations: 'disabled' });
    }
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], preview);
    assert.doesNotMatch(JSON.stringify(requests[2]), /Earlier standalone answer|Discarded tool edit|native-call/);
  });
}

for (const stage of ['follow-up', 'manual']) test(`Playground Messages SSE error event restores settled ${stage} and never replays provisional content`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'messages', 'test-model': 'fixture-model', 'test-stream': true,
    'pg-auto-run': false, 'pg-new-trajectory': false });
  const requests = [];
  await page.route('**/v1/messages', (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    if (requests.length !== 2) return route.fulfill(conversationReply('messages', true, stage === 'manual' && requests.length === 1));
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'Failed private thought', signature: 'failed-signature' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Failed partial answer' } },
      { type: 'error', error: { type: 'overloaded_error', message: 'Synthetic Messages SSE failure' } },
    ];
    return route.fulfill({ contentType: 'text/event-stream', body: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') });
  });
  await openPlayground(page);
  await page.getByLabel('conversation', { exact: true }).check();
  await page.locator('#sendBtn').click();
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  if (stage === 'manual') await page.getByLabel('Result for get_weather').fill('Settled manual result');
  else await page.locator('#test-prompt').fill('Retry the failed follow-up');
  const expected = await assertConversationPreview(page);
  const button = stage === 'manual' ? page.locator('.tool-send-results') : page.locator('#sendBtn');
  await button.click();
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.pg-response-route .msg').innerText(), 'Synthetic Messages SSE failure', 'an HTTP 200 SSE error must not settle successfully');
  assert.equal(await page.locator('.pg-response-route .msg.error').count(), 1);
  assert.doesNotMatch(await page.locator('.conversation-thread').innerText(), /Failed partial answer|Failed private thought/);
  if (stage === 'manual') assert.equal(await page.getByLabel('Result for get_weather').inputValue(), 'Settled manual result');
  assert.deepEqual(await assertConversationPreview(page), expected, 'retry owns the last settled history and tool-result edits');
  await button.click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1], expected);
  assert.deepEqual(requests[2], expected);
  assert.doesNotMatch(JSON.stringify(requests[2]), /Failed partial answer|Failed private thought|failed-signature/);
});

for (const endpoint of Object.keys(conversationPaths)) for (const stream of [false, true]) for (const example of conversationExamples) {
  test(`Playground conversation matrix ${endpoint} stream=${stream} example=${example}`, async ({ t }) => {
    const page = await session(t, { 'test-model': 'fixture-model', 'pg-new-trajectory': false });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const history = endpoint === 'responses' ? body.input : body.messages;
      const hasResult = Array.isArray(history) && history.some((item) => item.type === 'function_call_output' || item.role === 'tool' ||
        (Array.isArray(item.content) && item.content.some((block) => block.type === 'tool_result')));
      return route.fulfill(conversationReply(endpoint, body.stream === true, example === 'tool-calling' && !hasResult, undefined, body));
    });
    await openPlayground(page);
    assert.equal(await page.locator('#app-root').count(), 1);
    assert.deepEqual(await page.locator('#example-select option').evaluateAll((options) => options.map((option) => option.value).filter(Boolean)), conversationExamples);
    await page.locator('#example-select').selectOption(example);
    await page.locator('#test-endpoint').selectOption(endpoint);
    await page.getByLabel('conversation', { exact: true }).check();
    if (stream && endpoint === 'chat' && example === 'tool-calling') {
      assert.equal(await page.locator('#test-stream').isDisabled(), true);
      assert.match(await page.locator('#test-stream-reason').innerText(), /buffered.*continued/);
    } else await page.locator('#test-stream').setChecked(stream);
    const prompt = await page.locator('#test-prompt').inputValue();
    const first = await assertConversationPreview(page);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.deepEqual(requests[0], first);
    assert.equal(requests[0].stream === true, stream && !(endpoint === 'chat' && example === 'tool-calling'));
    if (endpoint === 'responses') {
      assert.equal(first.input, prompt);
      assert.equal(first.messages, undefined);
      assert.deepEqual(first.include, ['reasoning.encrypted_content']);
    } else assert.deepEqual(first.messages.filter((item) => item.role !== 'system'), [{ role: 'user', content: prompt }]);
    if (example === 'system-prompt-persona') {
      const instructions = endpoint === 'chat' ? first.messages[0].content : endpoint === 'responses' ? first.instructions : first.system;
      assert.equal(instructions, 'You are a pirate; answer in character.');
    }
    if (example === 'structured-output') {
      const format = endpoint === 'chat' ? first.response_format.json_schema : endpoint === 'responses' ? first.text.format : first.output_config.format;
      assert.equal(endpoint === 'chat' ? first.response_format.type : format.type, 'json_schema');
      assert.deepEqual(format.schema.required, ['capital', 'population', 'countryCode']);
    }
    if (example === 'reasoning') assert.equal(endpoint === 'chat' ? first.reasoning_effort : endpoint === 'responses' ? first.reasoning.effort : first.output_config.effort, 'high');
    if (example === 'tool-calling') assert.equal(endpoint === 'chat' ? first.tools[0].function.name : first.tools[0].name, 'get_weather');
    assert.equal(requests.length, example === 'tool-calling' ? 2 : 1);
    assert.equal(await page.locator('#test-output').innerText(), 'Native answer');
    t.diagnostic(`CELL ${endpoint} stream=${stream} ${example} initial PASS${stream && endpoint === 'chat' && example === 'tool-calling' ? ' (buffered: on-page reason verified)' : ''}`);
    if (example === 'tool-calling') {
      const replay = endpoint === 'responses' ? requests[1].input : requests[1].messages;
      if (endpoint === 'messages') {
        assert.deepEqual(replay[1], { role: 'assistant', content: conversationOutput(endpoint, true) });
        assert.equal(replay[2].content[0].tool_use_id, 'native-call');
        assert.equal(JSON.parse(replay[2].content[0].content).location, 'Oslo');
      } else if (endpoint === 'responses') {
        assert.deepEqual(replay.slice(1, 3), conversationOutput(endpoint, true));
        assert.equal(replay.at(-1).call_id, 'native-call');
        assert.equal(JSON.parse(replay.at(-1).output).location, 'Oslo');
      } else {
        assert.deepEqual(replay.at(-2), conversationOutput(endpoint, true));
        assert.equal(replay.at(-1).tool_call_id, 'native-call');
      }
    }
    const previous = requests.at(-1);
    await page.locator('#test-prompt').fill('Follow up natively');
    assert.equal(await page.locator('#example-select').inputValue(), example);
    assert.match(await page.locator('#example-select option:checked').innerText(), /\(modified\)$/);
    const follow = await assertConversationPreview(page);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    const last = requests.at(-1);
    assert.deepEqual(last, follow);
    assert.equal(last.previous_response_id, undefined);
    if (endpoint === 'responses') {
      const prefix = Array.isArray(previous.input) ? previous.input : [{ type: 'message', role: 'user', content: previous.input }];
      assert.deepEqual(last.input, [...prefix, ...conversationOutput(endpoint, false), { role: 'user', content: 'Follow up natively' }]);
    } else {
      const prefix = previous.messages.filter((item) => item.role !== 'system');
      const assistant = endpoint === 'chat' ? { role: 'assistant', content: 'Native answer' }
        : { role: 'assistant', content: conversationOutput(endpoint, false) };
      assert.deepEqual(last.messages.filter((item) => item.role !== 'system'), [...prefix, assistant, { role: 'user', content: 'Follow up natively' }]);
    }
    assert.equal(await page.locator('#test-output').innerText(), 'Native answer');
    t.diagnostic(`CELL ${endpoint} stream=${stream} ${example} follow-up PASS${stream && endpoint === 'chat' && example === 'tool-calling' ? ' (buffered: on-page reason verified)' : ''}`);
  });
}

for (const endpoint of ['responses', 'messages']) for (const stream of [false, true]) {
  test(`Playground native auto conversation latch ${endpoint} stream=${stream} replays the final answer on ordinary follow-up`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': stream, 'pg-new-trajectory': false });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill(conversationReply(endpoint, stream, requests.length === 1, undefined, requests.at(-1)));
    });
    await openPlayground(page);
    assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), false);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.equal(requests.length, 2, 'initial native call and exactly one automatic tool continuation');
    assert.equal(await page.getByLabel('conversation', { exact: true }).isChecked(), true, 'tool activation stays latched after the final native answer');
    await page.locator('#test-prompt').fill('Continue the automatic native conversation');
    const preview = await assertConversationPreview(page);
    const history = endpoint === 'responses'
      ? [...requests[1].input, ...conversationOutput(endpoint, false)]
      : [...requests[1].messages, { role: 'assistant', content: conversationOutput(endpoint, false) }];
    const expected = [...history, { role: 'user', content: 'Continue the automatic native conversation' }];
    assert.deepEqual(endpoint === 'responses' ? preview.input : preview.messages, expected);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.equal(requests.length, 3, 'the ordinary user follow-up is sent exactly once');
    assert.deepEqual(requests[2], preview);
    assert.equal(requests[2].previous_response_id, undefined);
    assert.deepEqual(endpoint === 'responses' ? requests[2].input : requests[2].messages, expected);
  });
}

const hiddenMessagesCases = {
  thinking: [{ type: 'thinking', thinking: 'Private reasoning', signature: 'opaque-signature' }],
  signature: [{ type: 'thinking', thinking: '', signature: 'opaque-signature' }],
  redacted: [{ type: 'redacted_thinking', data: 'opaque-redacted' }],
};
for (const stream of [false, true]) for (const [kind, content] of Object.entries(hiddenMessagesCases)) {
  test(`Playground Messages hidden-only ${kind} stream=${stream} settles without disclosure and replays natively`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': 'messages', 'test-model': 'fixture-model', 'test-stream': stream, 'pg-new-trajectory': false });
    const requests = [];
    await page.route('**/v1/messages', (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length > 1) return route.fulfill(conversationReply('messages', stream, false));
      return route.fulfill(stream ? { contentType: 'text/event-stream', body: content.flatMap((block, index) => [
        { type: 'content_block_start', index, content_block: block }, { type: 'content_block_stop', index },
      ]).map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') } : { json: { role: 'assistant', content } });
    });
    await openPlayground(page);
    await page.getByLabel('conversation', { exact: true }).check();
    const prompt = await page.locator('#test-prompt').inputValue();
    await page.locator('#sendBtn').click();
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.pg-response-route .msg').innerText(), '200 OK');
    assert.equal(await page.locator('#test-output').innerText(), 'No text or tool calls returned.');
    assert.doesNotMatch(await page.locator('.conversation-thread').innerText(), /Private reasoning|opaque-signature|opaque-redacted/);
    await page.locator('#test-prompt').fill('Follow the hidden-only turn');
    const preview = await assertConversationPreview(page);
    const expected = [{ role: 'user', content: prompt }, { role: 'assistant', content }, { role: 'user', content: 'Follow the hidden-only turn' }];
    assert.deepEqual(preview.messages, expected);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].messages, expected);
  });
}

for (const stream of [false, true]) test(`Playground Messages citation replay stream=${stream} preserves ordered native text citations`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'messages', 'test-model': 'fixture-model', 'test-stream': stream, 'pg-new-trajectory': false });
  const citations = [
    { type: 'char_location', cited_text: 'First quote', document_index: 0, document_title: 'First source', start_char_index: 1, end_char_index: 12 },
    { type: 'page_location', cited_text: 'Second quote', document_index: 1, document_title: 'Second source', start_page_number: 2, end_page_number: 3 },
  ];
  const content = [{ type: 'text', text: 'Uncited prefix' }, { type: 'text', text: 'Cited answer', citations }];
  const requests = [];
  await page.route('**/v1/messages', (route) => {
    requests.push(route.request().postDataJSON());
    if (requests.length > 1) return route.fulfill(conversationReply('messages', stream, false));
    const events = [
      { type: 'content_block_start', index: 0, content_block: content[0] },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { ...content[1], citations: [] } },
      ...citations.map((citation) => ({ type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation } })),
      { type: 'content_block_stop', index: 1 },
    ];
    return route.fulfill(stream ? { contentType: 'text/event-stream', body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') } : { json: { role: 'assistant', content } });
  });
  await openPlayground(page);
  await page.getByLabel('conversation', { exact: true }).check();
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(await page.locator('#test-output').innerText(), 'Uncited prefixCited answer', 'citation preservation does not expand citation rendering');
  await page.locator('#test-prompt').fill('Follow the cited answer');
  const preview = await assertConversationPreview(page);
  assert.deepEqual(preview.messages[1], { role: 'assistant', content });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], preview);
  assert.deepEqual(requests[1].messages[1], { role: 'assistant', content });
});

for (const endpoint of ['responses', 'messages']) for (const stream of [false, true]) for (const stage of ['follow-up', 'manual']) for (const failure of ['Stop', 'body error']) {
  test(`Playground native ${endpoint} stream=${stream} restores ${stage} after ${failure} and rejects late output`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': stream,
      'pg-auto-run': false, 'pg-new-trajectory': false });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill(conversationReply(endpoint, stream, stage === 'manual' && requests.length === 1, undefined, requests.at(-1)));
    });
    await openPlayground(page);
    await page.getByLabel('conversation', { exact: true }).check();
    await page.locator('#sendBtn').click();
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
    const button = stage === 'manual' ? page.locator('.tool-send-results') : page.locator('#sendBtn');
    if (stage === 'manual') await page.getByLabel('Result for get_weather').fill('Edited native result');
    else await page.locator('#test-prompt').fill('Retryable follow-up');
    const expected = await assertConversationPreview(page);
    await page.evaluate(({ path, stream }) => {
      const fetch = window.fetch.bind(window);
      window.nativeRequests = [];
      window.fetch = (input, init) => {
        if (!String(input).endsWith(path)) return fetch(input, init);
        window.nativeRequests.push(JSON.parse(init.body));
        if (window.nativeRequests.length > 1) return fetch(input, init);
        window.nativeSignal = init.signal;
        return Promise.resolve(new Response(new ReadableStream({ start(controller) {
          window.nativeBody = controller;
          if (stream) controller.enqueue(new TextEncoder().encode('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"provisional"}}\n\n'));
        } }), { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }));
      };
    }, { path: conversationPaths[endpoint], stream });
    await button.click();
    await page.waitForFunction(() => window.nativeBody);
    if (failure === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click();
    else await page.evaluate(() => window.nativeBody.error(new Error('Synthetic native body error')));
    // Chromium's Response.json() masks a stream rejection as "Failed to fetch";
    // a reader.read() rejection preserves the synthetic error's message.
    const errorMessage = stream ? 'Synthetic native body error' : 'Failed to fetch';
    await page.locator('.pg-response-route .msg').filter({ hasText: failure === 'Stop' ? 'Stopped' : errorMessage }).waitFor().catch(async (error) => {
      throw new Error(`${error.message}; actual status: ${await page.locator('.pg-response-route .msg').innerText()}`);
    });
    assert.deepEqual(await assertConversationPreview(page), expected, 'only the last settled turn owns retry history');
    if (stage === 'manual') assert.equal(await page.getByLabel('Result for get_weather').inputValue(), 'Edited native result');
    await button.click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.nativeRequests), [expected, expected]);
    if (failure === 'Stop') {
      const late = conversationReply(endpoint, stream, true);
      await page.evaluate(async (body) => {
        window.nativeBody.enqueue(new TextEncoder().encode(body));
        window.nativeBody.close();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      }, late.body ?? JSON.stringify(late.json));
      assert.equal(await page.evaluate(() => window.nativeSignal.aborted), true);
    }
    assert.equal(await page.locator('#test-output').innerText(), 'Native answer');
    assert.equal(await page.locator('.tool-send-results').count(), 0);
  });
}

for (const endpoint of ['responses', 'messages']) for (const stream of [false, true]) {
  test(`Playground native ${endpoint} stream=${stream} auto cap and manual repeated ids own fresh results`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': stream, 'pg-new-trajectory': false });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill(conversationReply(endpoint, stream, true, undefined, requests.at(-1)));
    });
    await openPlayground(page);
    await page.locator('#sendBtn').click();
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(requests.length, 5, 'initial request plus exactly four automatic follow-up rounds');
    assert.equal(await page.locator('.auto-run-note').innerText(), '4 tool rounds — cap reached');
    await page.locator('#pg-auto-run').uncheck();
    await page.getByLabel('Result for get_weather').fill('Previous output edit');
    const expected = await assertConversationPreview(page);
    await page.locator('.tool-send-results').click();
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(requests.length, 6, 'manual mode runs only the requested continuation');
    assert.deepEqual(requests[5], expected);
    assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Oslo', 'reused ids do not inherit preceding turn edits');
  });
}

for (const endpoint of ['responses', 'messages']) for (const stream of [false, true]) {
  test(`Playground native ${endpoint} stream=${stream} drops only the unresolved exchange on a new draft`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': stream,
      'pg-auto-run': false, 'pg-new-trajectory': false });
    const requests = [];
    await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill(conversationReply(endpoint, stream, requests.length === 2, undefined, requests.at(-1)));
    });
    await openPlayground(page);
    await page.getByLabel('conversation', { exact: true }).check();
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    await page.locator('#test-prompt').fill('Discarded unresolved prompt');
    await page.locator('#sendBtn').click();
    await page.locator('.tool-send-results').waitFor();
    await page.getByLabel('Result for get_weather').fill('Discarded unresolved result');
    await page.locator('#test-prompt').fill('Replacement prompt');
    assert.equal(await page.locator('.tool-send-results').count(), 0);
    const preview = await assertConversationPreview(page);
    const prefix = endpoint === 'responses' ? [...(Array.isArray(requests[0].input) ? requests[0].input : [{ type: 'message', role: 'user', content: requests[0].input }]), ...conversationOutput(endpoint, false)]
      : [...requests[0].messages, { role: 'assistant', content: conversationOutput(endpoint, false) }];
    assert.deepEqual(endpoint === 'responses' ? preview.input : preview.messages, [...prefix, { role: 'user', content: 'Replacement prompt' }]);
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    assert.deepEqual(requests[2], preview);
    assert.doesNotMatch(JSON.stringify(requests[2]), /Discarded unresolved|native-call/);
  });

  test(`Playground native ${endpoint} stream=${stream} Auto-run off during a held round preserves its calls`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': stream, 'pg-new-trajectory': false });
    await openPlayground(page);
    await deferRequests(page, conversationPaths[endpoint], 'POST');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => window.pendingRequests.length === 1);
    await page.locator('#pg-auto-run').uncheck();
    assert.equal(await page.evaluate(() => window.pendingRequests[0].signal.aborted), false);
    const reply = conversationReply(endpoint, stream, true);
    await page.evaluate(({ stream, body }) => window.pendingRequests[0].resolve(new Response(body, {
      headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
    })), { stream, body: reply.body ?? JSON.stringify(reply.json) });
    await page.locator('.pg-response-route .msg').filter({ hasText: 'Respond with tool results below' }).waitFor();
    assert.equal(await page.evaluate(() => window.pendingRequests.length), 1, 'the held round finishes but no automatic continuation starts');
    assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Oslo');
  });
}

for (const endpoint of ['responses', 'messages']) test(`Playground native ${endpoint} draft edits cannot settle provisional follow-up output`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'test-model': 'fixture-model', 'test-stream': true, 'pg-new-trajectory': false });
  await page.route(`**${conversationPaths[endpoint]}`, (route) => route.fulfill(conversationReply(endpoint, true, false, undefined, route.request().postDataJSON())));
  await openPlayground(page);
  await page.getByLabel('conversation', { exact: true }).check();
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  await page.locator('#test-prompt').fill('Replacement draft');
  const expected = await assertConversationPreview(page);
  await page.locator('#test-prompt').fill('Obsolete draft');
  await page.evaluate(({ path, endpoint }) => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith(path)) return fetch(input, init);
      window.provisionalSignal = init.signal;
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.provisionalBody = controller;
        const event = endpoint === 'responses'
          ? { type: 'response.output_item.added', output_index: 0, item: { type: 'message', content: [] } }
          : { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Unsettled text' } };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        if (endpoint === 'responses') controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"Unsettled text"}\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, { path: conversationPaths[endpoint], endpoint });
  await page.locator('#sendBtn').click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent === 'Unsettled text');
  await page.locator('#test-prompt').fill('Replacement draft');
  assert.equal(await page.evaluate(() => window.provisionalSignal.aborted), true);
  assert.deepEqual(await assertConversationPreview(page), expected);
  await page.evaluate(async () => {
    window.provisionalBody.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.deepEqual(await assertConversationPreview(page), expected);
  assert.doesNotMatch(await page.locator('.conversation-thread').innerText(), /Obsolete draft|Unsettled text/);
});

for (const finish of ['completion', 'Stop']) test(`Playground Messages provisional reused ids own only the incoming turn across ${finish}`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': 'messages', 'test-model': 'fixture-model', 'test-stream': true,
    'pg-auto-run': false, 'pg-new-trajectory': false });
  const requests = [];
  await page.route('**/v1/messages', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill(conversationReply('messages', true, requests.length === 1));
  });
  await openPlayground(page);
  await page.locator('#sendBtn').click();
  await page.locator('.tool-send-results').waitFor();
  await page.getByLabel('Result for get_weather').fill('Submitted Oslo edit');
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    let round = 0;
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/v1/messages') || ++round > 1) return fetch(input, init);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        window.messagesIncoming = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } }));
    };
  });
  await page.locator('.tool-send-results').click();
  await page.getByRole('tab', { name: 'Raw', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#test-output')?.textContent.includes('thinking'));
  assert.equal(await page.getByLabel('Result for get_weather').count(), 0, 'thinking-only incoming output cannot expose a preceding round form under the new generation');
  const content = [...signedThinking, { type: 'tool_use', id: 'native-call', name: 'get_weather', input: { location: 'Lima' } }];
  await page.evaluate((content) => {
    const events = content.flatMap((content_block, index) => [{ type: 'content_block_start', index, content_block }, { type: 'content_block_stop', index }]);
    window.messagesIncoming.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')));
  }, content);
  await page.getByLabel('Result for get_weather').waitFor();
  assert.equal(JSON.parse(await page.getByLabel('Result for get_weather').inputValue()).location, 'Lima');
  await page.getByLabel('Result for get_weather').fill('Incoming Lima edit');
  if (finish === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click();
  else await page.evaluate(() => window.messagesIncoming.close());
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByLabel('Result for get_weather').inputValue(), finish === 'Stop' ? 'Submitted Oslo edit' : 'Incoming Lima edit');
  const expected = await assertConversationPreview(page);
  await page.locator('.tool-send-results').click();
  await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(requests.at(-1), expected);
  assert.equal(requests.at(-1).messages.at(-1).content[0].content, finish === 'Stop' ? 'Submitted Oslo edit' : 'Incoming Lima edit');
  if (finish === 'Stop') await page.evaluate(async () => {
    window.messagesIncoming.close();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#test-output').innerText(), 'Native answer');
});

for (const from of ['chat', 'responses', 'messages']) for (const to of ['chat', 'responses', 'messages'].filter((endpoint) => endpoint !== from)) {
  test(`Playground API reset ${from} to ${to} never converts native history`, async ({ t }) => {
    const page = await session(t, { 'test-endpoint': from, 'test-model': 'fixture-model', 'pg-new-trajectory': false });
    const requests = [];
    for (const endpoint of [from, to]) await page.route(`**${conversationPaths[endpoint]}`, (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill(conversationReply(endpoint, false, false, undefined, requests.at(-1)));
    });
    await openPlayground(page);
    await page.getByLabel('conversation', { exact: true }).check();
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    await page.locator('#test-endpoint').selectOption(to);
    assert.match(await page.locator('#page-playground').innerText(), /Changing API starts a fresh conversation.*never converted/);
    assert.equal(await page.locator('.conversation-thread .turn').count(), 0);
    await page.locator('#test-prompt').fill('Only the new API prompt');
    await page.locator('#sendBtn').click();
    await page.locator('.pg-response-route .msg').filter({ hasText: '200 OK' }).waitFor();
    const body = requests.at(-1);
    if (to === 'responses') assert.equal(body.input, 'Only the new API prompt');
    else assert.deepEqual(body.messages, [{ role: 'user', content: 'Only the new API prompt' }]);
    assert.equal(body.previous_response_id, undefined);
  });
}

test('Playground result edits mark the selected example modified, but internal turn settlement does not', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.route('**/v1/chat/completions', (route) => route.fulfill(conversationReply('chat', false, true)));
  await page.locator('#example-select').selectOption('tool-calling');
  await page.locator('#sendBtn').click();
  await page.locator('.tool-send-results').waitFor();
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Tool calling');
  await page.getByLabel('Result for get_weather').fill('Edited example tool result');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Tool calling (modified)');
  await page.locator('#example-select').selectOption('tool-calling');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Tool calling');
});

test('Playground example identity survives every editable field and navigation until explicitly reselected', async ({ t }) => {
  const page = await session(t, { 'pg-new-trajectory': false, 'pg-auto-run': false });
  // Exercise text capture without racing the server's asynchronous capture policy.
  await page.route('**/observability/v1/status', (route) =>
    route.fulfill({ json: { state: 'ok', captureText: true } }),
  );
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  await page.locator('#example-select').selectOption('simple-chat');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat');
  for (const [id, value] of [['test-prompt', 'Edited prompt'], ['test-model', 'fixture-model'], ['pg-system', 'Edited system'],
    ['pg-temperature', '0.2'], ['pg-top-p', '0.8'], ['pg-max-tokens', '128'], ['pg-seed', '2'], ['pg-top-logprobs', '4'],
    ['pg-project-id', 'edited-project'], ['pg-project-name', 'Edited project'], ['pg-tags', 'edited'], ['pg-trajectory-id', 'edited-trajectory']]) {
    if (id === 'pg-top-logprobs') await page.locator('#pg-logprobs').check();
    await page.locator(`#${id}`).fill(value);
    assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat (modified)', id);
  }
  for (const id of ['test-stream', 'pg-json', 'pg-tool', 'pg-parallel', 'pg-logprobs', 'pg-trace', 'pg-capture-text', 'pg-new-trajectory', 'pg-auto-run']) {
    const control = page.locator(`#${id}`);
    await control.setChecked(!await control.isChecked());
    assert.equal(await page.locator('#example-select').inputValue(), 'simple-chat', id);
  }
  await page.locator('#pg-reasoning-effort').selectOption('low');
  await page.getByLabel('conversation', { exact: true }).check();
  await page.locator('#test-endpoint').selectOption('messages');
  await page.getByRole('link', { name: 'Models & Routing', exact: true }).click();
  await page.getByRole('link', { name: 'Playground', exact: true }).click();
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat (modified)');
  await page.locator('#example-select').selectOption('simple-chat');
  assert.equal(await page.locator('#example-select option:checked').innerText(), 'Simple chat');
});

function curlBody(curl) {
  const data = /(?:^|\n)\s*-d '([\s\S]*)'$/.exec(curl);
  assert.ok(data, 'curl has a single-quoted JSON data argument');
  return JSON.parse(data[1].replaceAll("'\\''", "'"));
}

for (const endpoint of ['chat', 'responses', 'messages']) test(`malformed persisted schema is recoverable and label-independent on ${endpoint}`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'pg-schema': '{malformed', 'pg-json': true, 'pg-temperature': '0.37', 'pg-system': 'Retain this instruction', 'pg-new-trajectory': false });
  await openPlayground(page);
  await page.locator('#page-playground').waitFor({ timeout: 5000 });
  await page.getByText('Stored structured-output schema is invalid JSON. Choose a structured-output example to replace it.').waitFor();
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.locator('#pg-temperature').inputValue(), '0.37');
  assert.equal(await page.locator('#pg-system').inputValue(), 'Retain this instruction');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tokedex-playground'))['pg-schema']), '{malformed', 'do not clear preferences on a parse failure');
  const fallback = await playgroundPreview(page);
  assert.equal(fallback.temperature, 0.37);
  if (endpoint === 'messages') {
    assert.equal(await page.locator('#pg-json').isDisabled(), true);
    assert.equal(fallback.output_config, undefined);
  } else if (endpoint === 'responses') assert.deepEqual(fallback.text.format, { type: 'json_object' });
  else assert.deepEqual(fallback.response_format, { type: 'json_object' });
  await page.locator('#example-select').selectOption('structured-output');
  await page.locator('#test-endpoint').selectOption(endpoint);
  assert.equal(await page.getByText('Stored structured-output schema is invalid JSON. Choose a structured-output example to replace it.').count(), 0);
  assert.equal(await page.locator('#pg-json').isChecked(), true);
  const schema = JSON.parse(await page.locator('#pg-schema').inputValue());
  const valid = await playgroundPreview(page);
  const wireSchema = endpoint === 'chat' ? valid.response_format.json_schema.schema : endpoint === 'responses' ? valid.text.format.schema : valid.output_config.format.schema;
  assert.deepEqual(wireSchema, schema.schema);
  await page.locator('#example-select').evaluate((select) => {
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.deepEqual(await playgroundPreview(page), valid, 'the example label is not a hidden schema overlay');
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), valid);
});

test('Responses native seed and logprobs controls agree with preview curl and Send and enforce integer ranges', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#test-endpoint').selectOption('responses');
  assert.equal(await page.locator('#pg-seed').isEnabled(), true);
  assert.equal(await page.locator('#pg-logprobs').isEnabled(), true);
  await page.locator('#pg-logprobs').check();
  assert.equal(await page.locator('#pg-top-logprobs').isEnabled(), true);
  for (const [id, value] of [['pg-seed', '1.5'], ['pg-top-logprobs', '21'], ['pg-top-logprobs', '1.5']]) {
    await page.locator(`#${id}`).fill(value);
    assert.equal(await page.locator('#sendBtn').isDisabled(), true);
    await page.locator('#test-call-form').evaluate((form) => form.requestSubmit());
    await page.waitForFunction((id) => document.activeElement?.id === id, id);
    await page.locator(`#${id}`).fill('');
  }
  await page.locator('#pg-seed').fill('9');
  await page.locator('#pg-top-logprobs').fill('4');
  const preview = await playgroundPreview(page);
  assert.equal(preview.seed, 9);
  assert.equal(preview.top_logprobs, 4);
  assert.deepEqual(preview.include, ['reasoning.encrypted_content', 'message.output_text.logprobs']);
  assert.equal(preview.logprobs, undefined, 'the Chat boolean is not a Responses field');
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  let sent;
  await page.route('**/v1/responses', (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Offline answer' }] }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent, preview);
  await page.locator('#pg-logprobs').uncheck();
  const disabled = await playgroundPreview(page);
  assert.deepEqual(disabled.include, ['reasoning.encrypted_content']);
  assert.equal(disabled.top_logprobs, undefined);
  assert.equal(disabled.seed, 9);
});

for (const endpoint of ['chat', 'responses', 'messages']) test(`task type is truthfully general-only on ${endpoint}`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'pg-task-type': 'coding' });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.equal(await page.locator('#pg-task-type').count(), 0, 'fixed task routing is information, not an unavailable choice');
  await page.locator('#pg-task-type-reason').filter({ hasText: 'Task type: general. All APIs use general task routing.' }).waitFor();
  const preview = await playgroundPreview(page);
  assert.equal(preview.task_type, undefined, 'a stale unsupported preference cannot reach the gateway');
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  let sent;
  await page.route(`**/v1/${endpoint === 'chat' ? 'chat/completions' : endpoint}`, (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: endpoint === 'chat' ? { choices: [{ message: { content: 'Offline answer' } }] }
      : endpoint === 'responses' ? { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Offline answer' }] }] }
      : { content: [{ type: 'text', text: 'Offline answer' }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent, preview);
});

for (const endpoint of ['chat', 'responses', 'messages']) test(`parallel tools require an active tool definition on ${endpoint}`, async ({ t }) => {
  const page = await session(t, { 'test-endpoint': endpoint, 'pg-parallel': true, 'pg-tool': false, 'pg-new-trajectory': false });
  await openPlayground(page);
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  const parallel = page.locator('#pg-parallel');
  assert.equal(await parallel.isDisabled(), true);
  assert.equal(await parallel.isChecked(), false);
  await page.locator('#pg-parallel-reason').filter({ hasText: 'Enable Tool call to configure parallel tools.' }).waitFor();
  await page.locator('#pg-tool').check();
  assert.equal(await parallel.isEnabled(), true);
  assert.equal(await parallel.isChecked(), true);
  const withTools = await playgroundPreview(page);
  assert.equal(withTools.tools.length, 1);
  if (endpoint === 'messages') assert.deepEqual(withTools.tool_choice, { type: 'auto', disable_parallel_tool_use: false });
  else assert.equal(withTools.parallel_tool_calls, true);
  await page.locator('#pg-tool').uncheck();
  const preview = await playgroundPreview(page);
  for (const key of ['tools', 'tool_choice', 'parallel_tool_calls']) assert.equal(preview[key], undefined);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  let sent;
  await page.route(`**/v1/${endpoint === 'chat' ? 'chat/completions' : endpoint}`, (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: endpoint === 'chat' ? { choices: [{ message: { content: 'Offline answer' } }] }
      : endpoint === 'responses' ? { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Offline answer' }] }] }
      : { content: [{ type: 'text', text: 'Offline answer' }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent, preview);
});

test('request fidelity: tool and structured examples survive switching to Messages', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#example-select').selectOption('tool-calling');
  await page.locator('#test-endpoint').selectOption('messages');
  assert.equal((await playgroundPreview(page)).tools[0].name, 'get_weather');
  await page.locator('#example-select').selectOption('structured-output');
  await page.locator('#test-endpoint').selectOption('messages');
  const body = await playgroundPreview(page);
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual(body.output_config.format.schema.required, ['capital', 'population', 'countryCode']);
});

test('request fidelity: Responses keeps the visible system instructions', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#example-select').selectOption('system-prompt-persona');
  await page.locator('#test-endpoint').selectOption('responses');
  const preview = await playgroundPreview(page);
  assert.equal(preview.instructions, 'You are a pirate; answer in character.');
  let sent;
  await page.route('**/v1/responses', (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Offline answer' }] }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent, preview);
});

test('request fidelity: curl uses the gateway origin and the preview body', async ({ t }) => {
  const page = await fidelityPlayground(t);
  const preview = await playgroundPreview(page);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  const curl = await page.locator('#test-output').innerText();
  assert.ok(curl.includes(`'${new URL(base).origin}/v1/chat/completions'`));
  assert.deepEqual(curlBody(curl), preview);
});

for (const mode of ['clipboard', 'fallback', 'failure']) test(`Playground cURL copy ${mode === 'failure' ? 'offers command selection after failure' : mode === 'fallback' ? 'confirms fallback copying after clipboard rejection' : 'confirms the exact command was copied'}`, async ({ t }) => {
  const failure = mode === 'failure';
  const page = await fidelityPlayground(t);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  const command = await page.locator('#test-output').innerText();
  await page.evaluate((mode) => {
    window.playgroundCopyAttempts = [];
    window.playgroundCopyFallbacks = 0;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => {
      window.playgroundCopyAttempts.push(text);
      if (mode !== 'clipboard') throw new Error('Synthetic clipboard refusal');
    } } });
    document.execCommand = () => {
      window.playgroundCopyFallbacks++;
      return mode === 'fallback';
    };
  }, mode);
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  const feedback = page.locator('.pg-response-body .copy-status');
  await feedback.filter({ hasText: failure ? 'Couldn’t copy.' : 'Copied' }).waitFor();
  assert.equal(await feedback.getAttribute('aria-live'), 'polite');
  assert.deepEqual(await page.evaluate(() => window.playgroundCopyAttempts), [command]);
  assert.equal(await page.evaluate(() => window.playgroundCopyFallbacks), mode === 'clipboard' ? 0 : 1);
  assert.equal(await page.locator('textarea.sr-only').count(), 0, 'temporary clipboard text is removed');
  assert.equal(await page.locator('#test-output').innerText(), command);
  if (failure) {
    await page.getByRole('button', { name: 'Select command', exact: true }).click();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), command);
    assert.equal(await page.locator('#test-output').evaluate((element) => element === document.activeElement), true);
  } else assert.equal(await page.getByRole('button', { name: 'Select command', exact: true }).count(), 0);
});

test('Playground responsive layout keeps controls and helper text readable in both themes', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const viewport of [{ width: 1440, height: 960 }, { width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await chooseTheme(page, theme === 'dark' ? 'Dark' : 'Light');
      await settlePlaygroundLayout(page);
      const geometry = await page.locator('#page-playground').evaluate((page) => {
        const label = page.querySelector('#pg-parallel').closest('label').getBoundingClientRect();
        const hint = page.querySelector('#pg-parallel-reason').getBoundingClientRect();
        const fields = [...page.querySelectorAll('.pg-header-fields .pg-field')].map((field) => {
          const rect = field.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          helperBelowLabel: hint.top >= label.bottom - 1,
          fieldsInsideViewport: fields.every(({ left, right }) => left >= 0 && right <= window.innerWidth),
        };
      });
      assert.deepEqual(geometry, { overflow: false, helperBelowLabel: true, fieldsInsideViewport: true }, `${viewport.width}px, ${theme}`);
      assert.equal(await page.locator('#pg-task-type').count(), 0);
      assert.equal(await page.locator('#pg-task-type-reason').isVisible(), true);
      if (sessionShellPages.has(page)) {
        assert.equal(await page.locator('.key-picker-management').isVisible(), false);
        assert.equal(await page.getByRole('button', { name: 'Use a different key', exact: true }).isVisible(), true);
      }
    }
  }
});

test('request fidelity: examples initialize visible controls and Chat tools visibly buffer', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#example-select').selectOption('tool-calling');
  assert.equal(await page.locator('#pg-tool').isChecked(), true);
  assert.equal(await page.locator('#test-stream').isChecked(), false);
  assert.equal(await page.locator('#test-stream').isDisabled(), true);
  await page.getByText('Chat tool calls are buffered so complete tool turns can be continued.').waitFor();
  assert.equal((await playgroundPreview(page)).stream, undefined);
  await page.locator('#pg-tool').uncheck();
  assert.equal((await playgroundPreview(page)).tools, undefined);
  assert.equal(await page.locator('#test-stream').isEnabled(), true);
  await page.locator('#example-select').selectOption('structured-output');
  assert.equal(await page.locator('#pg-json').isChecked(), true);
  assert.equal(JSON.parse(await page.locator('#pg-schema').inputValue()).name, 'country');
  await page.locator('#pg-json').uncheck();
  assert.equal((await playgroundPreview(page)).response_format, undefined);
});

test('request fidelity: unavailable Messages knobs are disabled with explanations before Send', async ({ t }) => {
  const page = await fidelityPlayground(t);
  await page.locator('#pg-seed').fill('7');
  await page.locator('#pg-logprobs').check();
  await page.locator('#pg-json').check();
  await page.locator('#test-endpoint').selectOption('messages');
  for (const id of ['pg-seed', 'pg-logprobs', 'pg-top-logprobs', 'pg-json']) {
    assert.equal(await page.locator(`#${id}`).isDisabled(), true, id);
    assert.ok(await page.locator(`#${id}-reason`).isVisible(), id);
  }
  assert.equal(await page.locator('#pg-task-type-reason').isVisible(), true);
  assert.equal(await page.locator('#pg-json').isChecked(), false);
  assert.equal(await page.locator('#pg-logprobs').isChecked(), false);
  const preview = await playgroundPreview(page);
  for (const key of ['seed', 'logprobs', 'top_logprobs', 'task_type', 'response_format']) assert.equal(preview[key], undefined);
  let sent;
  await page.route('**/v1/messages', (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { content: [{ type: 'text', text: 'Offline answer' }] } });
  });
  await page.locator('#sendBtn').click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent, preview);
});


test('request fidelity: two edited pending tool results match preview curl and Send', async ({ t }) => {
  const page = await fidelityPlayground(t);
  const calls = ['get_weather', 'lookup'].map((name, i) => ({
    id: `call_${i}`, type: 'function', function: { name, arguments: '{}' },
  }));
  const sent = [];
  await page.route('**/v1/chat/completions', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { choices: [{ message: sent.length === 1
      ? { role: 'assistant', content: null, tool_calls: calls }
      : { role: 'assistant', content: 'Offline final answer' } }] } });
  });
  await page.locator('#example-select').selectOption('tool-calling');
  await page.locator('#sendBtn').click();
  await page.getByLabel('Result for get_weather', { exact: true }).fill('edited weather result');
  await page.getByLabel('Result for lookup', { exact: true }).fill('edited lookup result');
  const preview = await playgroundPreview(page);
  assert.deepEqual(preview.messages.slice(-2), [
    { role: 'tool', tool_call_id: 'call_0', content: 'edited weather result' },
    { role: 'tool', tool_call_id: 'call_1', content: 'edited lookup result' },
  ]);
  await page.getByRole('tab', { name: 'cURL', exact: true }).click();
  assert.deepEqual(curlBody(await page.locator('#test-output').innerText()), preview);
  await page.getByRole('button', { name: 'Send tool results', exact: true }).click();
  await page.locator('.pg-response-route [role=status]').filter({ hasText: '200 OK' }).waitFor();
  assert.deepEqual(sent[1], preview);
});
