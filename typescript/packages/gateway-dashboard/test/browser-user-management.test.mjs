import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { test as playwrightTest } from './node-test-context.mjs';
import { chromium } from 'playwright';
import { SOLO_VOCABULARY_PATTERN } from '../dist/user-management/shared.js';
import { CLIENT_DIALECTS, ROUTER_PREFIX, catalogueCandidates, preferredCodingAgentModel, preferredConcreteModel } from '../dist/model-choice.js';
import { QUICK_START_PROVIDERS } from '../dist/quick-start.js';
import { CODING_AGENTS, CODING_AGENT_LABELS, codingAgentSupportsModel } from '../dist/agent-configs.js';
import {
  chooseTheme,
  cspViolations,
  detectUserManagement,
  openAccount,
  openCreateAccount,
  openPage,
  readableText,
  signInWithKey,
  signInWithPassword,
  signOut,
  soloVocabularyViolations,
  themeControl,
  USER_MANAGEMENT_OWNER as OWNER,
} from './user-management-harness.mjs';

// Opt-in against a DISPOSABLE built TypeScript gateway, fresh: no account
// yet. Unlike the master-key suite, these tests write through the control and
// sign-in planes (they create an account, keys and an invite), so never point
// them at a gateway you keep. Model calls are refused in the browser, so no
// provider is reached. Against a gateway without user management (the Python
// and Rust gateways) every test here is skipped.
const base = process.env.TOKEDEX_TEST_URL_USER_MANAGEMENT;
if (!base) throw new Error('TOKEDEX_TEST_URL_USER_MANAGEMENT is unset: run this suite with Playwright (playwright.config.mjs), which starts the disposable built gateway');
const key = process.env.TOKEDEX_TEST_MASTER_KEY;
if (!key) throw new Error('Set TOKEDEX_TEST_MASTER_KEY to its disposable master key');
/** Where screenshots go, when a run wants them. */
const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const config = await detectUserManagement(base);
const test = config === null ? playwrightTest.skip : playwrightTest;
// The cases build on each other: after a failure the rest do not run.
playwrightTest.describe.configure({ mode: 'serial' });

const INVITEE = { name: 'Ian Invitee', email: 'ian@example.test', password: 'copper meadow violin orbit' };

let browser;
playwrightTest.beforeAll(async () => {
  if (config === null) return;
  browser = await chromium.launch({ executablePath: process.env.TOKEDEX_TEST_CHROMIUM });
});
playwrightTest.afterAll(async () => {
  await browser?.close();
});

async function shot(page, name) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
}

test('a first run leads the sign-in card with the master key, says where to find it, and refuses an API key before sending it', async ({ t }) => {
  assert.equal(config.firstRun, true, 'this suite needs a gateway no account was ever made on');
  const page = await openPage(t, browser, base);
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to Tokedex' }).waitFor();
  await page.getByText('Enter the master key from your install.').waitFor();
  const master = page.getByLabel('Master key', { exact: true });
  assert.equal(await master.evaluate((element) => element === document.activeElement), true, 'the master key has focus');
  const proceed = page.getByRole('button', { name: 'Continue with master key', exact: true });
  assert.equal(await proceed.getAttribute('type'), 'submit');
  assert.equal(await page.getByRole('button', { name: /Create (a user )?account/ }).count(), 0, 'the card has no account button');
  assert.equal(await page.getByLabel('Email', { exact: true }).count(), 0, 'no password form before an account exists');
  // A tooltip says where each install keeps the key: on hover, which reaches its link, and on keyboard focus.
  const where = page.getByRole('button', { name: 'Where do I find it?' });
  const tip = page.locator('[role="tooltip"]');
  assert.equal(await tip.isVisible(), false);
  assert.equal(await where.getAttribute('aria-describedby'), await tip.getAttribute('id'), 'its text describes the button');
  const fieldBefore = await master.boundingBox();
  await where.hover();
  await tip.getByText('file in the gateway state directory', { exact: false }).waitFor();
  assert.equal(await tip.getByText('Printed in the terminal you ran it in, once the gateway is up.').isVisible(), true);
  assert.deepEqual(await master.boundingBox(), fieldBefore, 'the tooltip floats over the field instead of moving it');
  await tip.getByRole('link', { name: /Setup guide/ }).hover();
  await page.waitForTimeout(300);
  assert.equal(await tip.isVisible(), true, 'the tooltip stays open while the pointer moves into it');
  await shot(page, 'um-01-sign-in-key-tip');
  await page.mouse.move(2, 2);
  await tip.waitFor({ state: 'hidden' });
  await where.hover();
  await tip.waitFor();
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'hidden' });
  await page.mouse.move(2, 2);
  await master.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await where.evaluate((element) => element === document.activeElement), true);
  await tip.waitFor();
  // Tab reaches the tooltip's link, and leaving it closes the tooltip.
  await page.keyboard.press('Tab');
  assert.equal(await tip.getByRole('link', { name: /Setup guide/ }).evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press('Tab');
  await tip.waitFor({ state: 'hidden' });
  assert.equal(await master.evaluate((element) => element === document.activeElement), true);
  for (const provider of config.methods.filter((method) => method.type === 'oidc')) {
    assert.equal(await page.getByRole('button', { name: `Continue with ${provider.displayName}` }).isEnabled(), true);
  }
  assert.equal(await page.getByText(/admin key/i).count(), 0);
  await shot(page, 'um-01-sign-in');
  // An API key is refused in the page, and never reaches the exchange.
  let exchanged = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/auth/v1/session' && request.method() === 'POST') exchanged += 1;
  });
  await master.fill(`tokedex_ik_${'0'.repeat(26)}_${'a'.repeat(49)}`);
  await proceed.click();
  await page.getByRole('alert').filter({ hasText: "That's an API key" }).waitFor();
  assert.equal(exchanged, 0);
  // A sign-in error from an identity provider arrives in the fragment, is shown, and leaves the address bar.
  await page.goto('about:blank');
  await page.goto(`${base}/#auth_error=sso_no_account`);
  await page.getByRole('alert').filter({ hasText: 'There is no account for that sign-in yet' }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
});

test('first run: the master key goes straight to the dashboard, and an account stays one click away', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Create your account' }).count(), 0, 'no screen between sign-in and the dashboard');
  const banner = page.locator('.um-banner').filter({ hasText: "Using master key. It has full access and isn't tied to a person. Create an account to sign in with a password, or to invite others." });
  await banner.waitFor();
  // The banner's choice opens the form, and leaving it returns to the same session.
  await banner.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('heading', { name: 'Create your account' }).waitFor();
  for (const label of ['Name', 'Email', 'Password']) await page.getByLabel(label, { exact: true }).waitFor();
  await shot(page, 'um-02-create-account');
  await page.getByRole('button', { name: 'Go to the dashboard' }).click();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await banner.waitFor();
  assert.equal(await page.locator('.sb-nav').getByText('Virtual keys').count(), 0);
  // Members is in the sidebar from the first run, before anyone else is invited.
  for (const label of ['Models & Routing', 'Providers', 'Members', 'Workspaces', 'Pricing']) await page.locator('.sb-nav').getByText(label, { exact: true }).waitFor();
  // The account sits at the foot of the sidebar, a key icon for the master key.
  await page.getByRole('button', { name: 'Account: Master key' }).locator('.sb-avatar svg').waitFor();
  await shot(page, 'um-03-home-solo');
});

test('copy failures keep footer actions stable and offer an explicit, selectable command on desktop and phone', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await page.goto(`${base}/workspaces/`);
  // This test only prepares a command: even an accidental submission cannot create a workspace.
  let writes = 0;
  await page.route(`${base}/control/v1/**`, (route) => {
    if (route.request().method() !== 'GET') {
      writes += 1;
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });

  for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: 'New workspace', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'New workspace', exact: true });
    await drawer.getByLabel('Name', { exact: true }).fill('Copy preview');
    const copy = drawer.getByRole('button', { name: 'Copy as curl', exact: true });
    const actions = [drawer.getByRole('button', { name: 'Cancel', exact: true }), drawer.getByRole('button', { name: 'Create workspace', exact: true })];
    // Wait for the drawer's slide-in to end before recording its geometry. A
    // trial click on Copy was not enough: it can look still while the drawer moves.
    await drawer.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
    const before = await Promise.all(actions.map((action) => action.boundingBox()));
    assert.ok(before.every(Boolean), 'both footer actions are visible');
    const unchangedActions = async () => {
      const after = await Promise.all(actions.map((action) => action.boundingBox()));
      for (let index = 0; index < before.length; index += 1) {
        assert.ok(after[index], 'the footer action stays visible');
        for (const dimension of ['x', 'y', 'width', 'height']) {
          assert.ok(Math.abs(after[index][dimension] - before[index][dimension]) <= 1, `action ${index} keeps its ${dimension} at ${viewport.width}px`);
        }
      }
    };
    assert.equal(await page.getByLabel('curl command', { exact: true }).count(), 0, 'the command is not rendered before it is requested');
    await page.evaluate(() => {
      const attempts = { clipboard: 0, selection: 0, written: null };
      window.__copyAttempts = attempts;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { attempts.clipboard += 1; throw new DOMException('Clipboard denied', 'NotAllowedError'); } },
      });
      document.execCommand = () => { attempts.selection += 1; return false; };
    });
    await copy.click();
    const feedback = drawer.locator('.copy-status-error');
    await feedback.waitFor();
    assert.match(await feedback.innerText(), /^Couldn’t copy\./);
    const failureColor = await feedback.evaluate((element) => getComputedStyle(element).color);
    assert.deepEqual(await page.evaluate(() => window.__copyAttempts), { clipboard: 1, selection: 1, written: null }, 'both clipboard paths were refused');
    assert.equal(await page.getByLabel('curl command', { exact: true }).count(), 0, 'a failed copy does not automatically reveal the command');
    await unchangedActions();
    if (viewport.width === 1280) {
      await page.waitForTimeout(2600);
      assert.equal(await feedback.isVisible(), true, 'failure feedback remains until retry');
    }
    await shot(page, `um-03-copy-failed-${viewport.width}`);

    const show = drawer.getByRole('button', { name: 'Show command', exact: true });
    await show.click();
    const modal = page.getByRole('dialog', { name: 'Copy command', exact: true });
    const command = modal.getByLabel('curl command', { exact: true });
    await command.waitFor();
    const text = await command.textContent();
    assert.match(text, /^curl -X POST /);
    assert.match(text, /\/control\/v1\/workspaces/);
    assert.match(text, /\$TOKEDEX_ADMIN_KEY/);
    assert.equal(text.includes(key), false, 'the actual master key is never in the command');
    assert.ok(await command.locator('.syntax-code .token').count() > 0, 'the manual command is highlighted');
    assert.deepEqual(await command.evaluate((element) => ({ focused: element === document.activeElement, selected: window.getSelection()?.toString(), editable: element.isContentEditable })), { focused: true, selected: text, editable: false });
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await modal.getByRole('button', { name: 'Select command', exact: true }).click();
    assert.equal(await page.evaluate(() => window.getSelection()?.toString()), text, 'manual selection includes every token and original whitespace');
    assert.equal(await command.evaluate((element) => element === document.activeElement), true);
    assert.equal(await page.locator('.drawer').evaluate((element) => element.inert), true, 'the drawer is inert while its nested modal is open');
    await shot(page, `um-03-copy-command-${viewport.width}`);
    await modal.getByRole('button', { name: 'Done', exact: true }).click();
    await modal.waitFor({ state: 'detached' });
    assert.equal(await show.evaluate((element) => element === document.activeElement), true, 'closing the nested modal restores focus to Show command');

    await page.evaluate(() => {
      navigator.clipboard.writeText = async (text) => {
        window.__copyAttempts.clipboard += 1;
        window.__copyAttempts.written = text;
      };
    });
    await copy.click();
    const success = drawer.locator('.copy-status-success');
    await success.waitFor();
    assert.equal(await success.innerText(), 'Copied');
    assert.notEqual(await success.evaluate((element) => getComputedStyle(element).color), failureColor, 'success and failure use different text colors');
    assert.equal(await show.count(), 0, 'successful retry clears the failure action');
    assert.deepEqual(await page.evaluate(() => window.__copyAttempts), { clipboard: 2, selection: 1, written: text });
    await unchangedActions();
    await actions[0].click();
    await drawer.waitFor({ state: 'detached' });
  }
  assert.equal(writes, 0, 'previewing and copying sends no control-plane writes');
});

test('the first-key flow mints a key, shows it once with snippets, tests it live, and unlocks Done on copy', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithKey(page, base, key);
  // An empty key list offers the one-click key.
  await page.goto(`${base}/api-keys/`);
  const oneClick = page.getByRole('button', { name: 'Use with Claude Code' });
  // Once its preview is read, the button says when the key expires: nothing else ends it, so in 30 days.
  const terms = page.locator(`[id="${await oneClick.getAttribute('aria-describedby')}"]`);
  await terms.filter({ hasText: 'expires' }).waitFor();
  const termsText = await terms.innerText();
  const shown = /^All permitted models, expires (\w{3} \d{1,2}, \d{4}) UTC$/.exec(termsText)?.[1];
  assert.ok(shown !== undefined, termsText);
  const daysToShown = (Date.parse(`${shown} 00:00 UTC`) - Date.now()) / 86_400_000;
  assert.ok(daysToShown > 28.9 && daysToShown <= 30, `the date 30 days ahead: ${termsText}`);
  await oneClick.click();
  const dialog = page.getByRole('alertdialog', { name: 'Save your new key' });
  await dialog.waitFor();
  // The dialog says the same expiry, to the minute.
  const expires = /^Expires (\w{3} \d{1,2}, \d{4} \d{2}:\d{2}) UTC\.$/.exec(await dialog.getByText(/^Expires /).innerText())?.[1];
  assert.ok(expires !== undefined);
  const daysToExpiry = (Date.parse(`${expires} UTC`) - Date.now()) / 86_400_000;
  assert.ok(daysToExpiry > 29.9 && daysToExpiry <= 30, `30 days ahead: ${expires}`);
  assert.equal(new Date(Date.parse(`${expires} UTC`)).toISOString().slice(0, 10), new Date(Date.parse(`${shown} 00:00 UTC`)).toISOString().slice(0, 10), 'on the day the button said');
  const token = await dialog.getByLabel('Your key').inputValue();
  assert.match(token, /^tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}$/);
  // Coming back to the window reads the session again; the dialog still showing the key stays.
  const meRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/control/v1/me');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await meRead;
  await page.waitForTimeout(300);
  assert.equal(await dialog.isVisible(), true, 'the dialog survives a window focus');
  // Claude Code is the tab the flow opens on; only the Shell tab holds the secret.
  const claude = await dialog.getByLabel('Claude Code snippet').textContent();
  assert.ok(await dialog.getByLabel('Claude Code snippet').locator('.syntax-code .token').count() > 0, 'the one-time setup snippet is highlighted');
  assert.match(claude, /"ANTHROPIC_BASE_URL":/);
  assert.match(claude, /ANTHROPIC_AUTH_TOKEN="\$TOKEDEX_API_KEY"/);
  assert.ok(!claude.includes(token));
  for (const label of ['Shell', 'OpenAI SDK', 'Anthropic SDK']) {
    await dialog.getByRole('tab', { name: label, exact: true }).click();
    const snippet = dialog.getByLabel(`${label} snippet`, { exact: true });
    const text = await snippet.textContent();
    assert.ok(await snippet.locator('.syntax-code .token').count() > 0, `${label} is highlighted`);
    assert.equal(text.includes(token), label === 'Shell', 'only Shell shows the one-time secret');
    if (label !== 'Shell') {
      await dialog.getByRole('button', { name: `Copy ${label}`, exact: true }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text, `${label} copies the original Python source`);
    }
  }
  await dialog.getByRole('tab', { name: 'Claude Code', exact: true }).click();
  await dialog.getByRole('button', { name: 'Test key' }).click();
  await dialog.getByText(/✓ Works: \d+ models?/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Done' }).isDisabled(), true, 'Done waits for the copy');
  const [keyBox, copyBox, noteBox] = await Promise.all([
    dialog.getByLabel('Your key'),
    dialog.getByRole('button', { name: 'Copy key' }),
    dialog.getByLabel(/Where did you store it/),
  ].map((control) => control.boundingBox()));
  assert.ok(keyBox && copyBox && noteBox, 'the key, copy button and note are visible');
  assert.ok(Math.abs(keyBox.height - noteBox.height) <= 3, 'the key input keeps an ordinary input height beside copy feedback');
  assert.ok(Math.abs(keyBox.y - copyBox.y) <= 1, 'the key input and copy button align at the top');
  await shot(page, 'um-04-reveal');
  await dialog.getByRole('button', { name: 'Copy key' }).click();
  assert.equal((await dialog.getByLabel('Your key').boundingBox()).height, keyBox.height, 'copy feedback does not stretch the key input');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await dialog.waitFor({ state: 'detached' });
  // The token is in no storage once the dialog closes.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href);
  assert.ok(!stored.includes(token));
  await page.getByRole('cell', { name: 'Claude Code', exact: true }).waitFor();
});

/** A provider credential binding as read from `source`: its configuration methods say which of its fields are set, so they follow its source too. */
function sourced(binding, value) {
  return { ...binding, source: value, ...(binding.configuration === undefined ? {} : {
    configuration: binding.configuration.map((method) => ({ ...method, fields: method.fields.map((field) => field.kind === 'setting' ? field : { ...field, configured: value !== 'unset' && field.name === binding.name }) })),
  }) };
}

test('a provider key saved on Home lists its models in a coding agent\'s setup at once, before any key exists', async ({ t }) => {
  const page = await openPage(t, browser, base);
  // Nothing is connected, and so no model is callable, until the test saves a key for a featured provider.
  const live = await (await page.request.get(`${base}/control/keys`, { headers: { authorization: `Bearer ${key}` } })).json();
  const featured = live.find((binding) => binding.providers.some((provider) => QUICK_START_PROVIDERS.includes(provider)));
  const featuredName = featured.providerInfo.find((provider) => QUICK_START_PROVIDERS.includes(provider.id)).displayName;
  let saved = false;
  await page.route('**/control/keys', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: live.map((binding) => sourced(binding, saved && binding.name === featured.name ? 'store' : 'unset')) }) : route.fallback(),
  );
  await page.route(`**/control/keys/${featured.name}`, (route) => {
    saved = true;
    return route.fulfill({ json: { name: featured.name, set: true } });
  });
  await page.route('**/control/v1/catalogue/models', (route) => saved ? route.fallback() : route.fulfill({ json: { object: 'list', data: [] } }));
  await signInWithKey(page, base, key);
  const card = page.locator('section.quick-start');
  await card.getByRole('button', { name: 'Save key' }).waitFor();
  await page.waitForURL((url) => url.searchParams.has('ws'));
  await card.getByLabel('Provider', { exact: true }).selectOption({ label: featuredName });
  await card.getByLabel('API key', { exact: true }).fill('test-only-provider-placeholder');
  await card.getByRole('button', { name: 'Save key' }).click();
  await card.getByText(`${featuredName} is connected.`).waitFor();
  // Codex's setup, opened with no reload and no key yet, offers the models the saved key serves.
  await page.locator('section.home-agents').getByRole('list', { name: 'Coding agents' }).getByRole('button').filter({ hasText: 'Codex' }).click();
  const drawer = page.getByRole('dialog', { name: 'Connect Codex' });
  const model = drawer.getByLabel('Model', { exact: true });
  await model.waitFor();
  assert.ok(await model.locator('option').count() > 0);
  await drawer.getByText('Manual instructions', { exact: true }).click();
  await drawer.getByRole('tab', { name: 'CLI', exact: true }).click();
  const config = await drawer.getByLabel('Codex config file', { exact: true }).textContent();
  assert.ok(config.includes(`model = "${await model.inputValue()}"`), config);
});

test('the quick start connects a provider, makes a ready-to-run command and closes the loop on the trace and its cost, with the coding agent card below it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  // The credentials the gateway reports, red until the test says otherwise; the names are the gateway's own.
  const live = await (await page.request.get(`${base}/control/keys`, { headers: { authorization: `Bearer ${key}` } })).json();
  assert.ok(live.length > 0, 'the installed catalogue binds provider credentials');
  let source = 'unset';
  const featured = live.find((binding) => binding.providers.some((provider) => QUICK_START_PROVIDERS.includes(provider)));
  assert.ok(featured !== undefined, 'a featured provider is bound');
  const featuredName = featured.providerInfo.find((provider) => QUICK_START_PROVIDERS.includes(provider.id)).displayName;
  await page.route('**/control/keys', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: live.map((binding) => sourced(binding, binding.name === featured.name ? source : 'unset')) }) : route.fallback(),
  );
  const saved = [];
  await page.route(`**/control/keys/${featured.name}`, (route) => {
    saved.push({ method: route.request().method(), body: route.request().postDataJSON() });
    source = 'store';
    return route.fulfill({ json: { name: featured.name, set: true } });
  });
  // No provider is reached here, so the new key's calls, which the request step reads, are answered from these rows.
  let rows = [];
  const callReads = [];
  await page.route('**/observability/v1/calls?*', (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    callReads.push(query);
    const data = rows.filter((row) => (query.status === undefined || row.status === query.status) && (query.keyId === undefined || row.keyId === query.keyId)).slice(0, Number(query.limit));
    return route.fulfill({ json: { object: 'list', data, directory: { keys: {}, users: {}, workspaces: {} }, page: { next: null, hasMore: false, limit: Number(query.limit) } } });
  });
  const mints = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/inference-keys') mints.push(request.postDataJSON());
  });
  await signInWithKey(page, base, key);
  const card = page.locator('section.quick-start');
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  // The one way in is pasting a key, for any provider the gateway serves: the featured ones first, then the rest.
  const picker = card.getByLabel('Provider', { exact: true });
  await picker.waitFor();
  const offered = await picker.locator('option').allTextContents();
  const served = new Map(live.flatMap((binding) => binding.providerInfo.map((provider) => [provider.id, provider.displayName])));
  assert.equal(offered.length, served.size, 'every provider the gateway serves');
  const featuredNames = QUICK_START_PROVIDERS.filter((id) => served.has(id)).map((id) => served.get(id));
  assert.deepEqual(offered.slice(0, featuredNames.length), featuredNames);
  assert.equal(await picker.locator('optgroup[label="More providers"] option').count(), served.size - featuredNames.length);
  assert.equal(await card.locator('li.done').count(), 0, 'nothing is connected yet');
  // No other way to connect one is offered here: no .env lines, no restart, no links away.
  assert.doesNotMatch(await card.innerText(), /\.env|force-recreate|Get a key/);
  const createKey = card.getByRole('button', { name: 'Create API key' });
  assert.equal(await createKey.isDisabled(), true, 'key creation waits for a provider');
  const command = card.locator('.quick-start-command pre');
  assert.equal(await command.count(), 0, 'no placeholder command without a provider');
  assert.equal(await card.getByRole('button', { name: 'Copy template' }).count(), 0);
  assert.equal(mints.length, 0, 'showing the command does not create a key');
  // Hide is there from the start: a quick start someone cannot or need not finish is still theirs to put away.
  await card.getByRole('button', { name: 'Hide', exact: true }).waitFor();
  // The coding agent card sits below, and leaves making the key to the request step.
  const agents = page.locator('section.home-agents');
  assert.ok(await card.evaluate((section) => Boolean(section.compareDocumentPosition(document.querySelector('section.home-agents')) & Node.DOCUMENT_POSITION_FOLLOWING)), 'the agent card is below the quick start');
  assert.equal(await agents.getByRole('button', { name: /hide/i }).count(), 0, 'the agent card cannot be hidden');
  // Every harness is a tile; each opens its setup in a drawer, which the address names.
  const tiles = agents.getByRole('list', { name: 'Coding agents' }).getByRole('button');
  assert.deepEqual(await tiles.locator('.agent-tile-name').allTextContents(), CODING_AGENTS.map((id) => CODING_AGENT_LABELS[id]));
  // Not until the sidebar's scope has named the workspace in the address: opening the drawer
  // sooner races that rewrite of the address, which can drop the drawer's own `agent`.
  await page.waitForURL((url) => url.searchParams.has('ws'));
  await tiles.filter({ hasText: 'Claude Code' }).click();
  await page.waitForURL((url) => url.searchParams.get('agent') === 'claude-code' && url.searchParams.has('ws'));
  const claudeDrawer = page.getByRole('dialog', { name: 'Connect Claude Code' });
  // The setup makes the key itself: it never sends its reader back to the quick start first.
  await claudeDrawer.getByRole('button', { name: 'Create API key', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('agent'), 'claude-code');
  await claudeDrawer.getByRole('button', { name: 'Close drawer' }).click();
  await claudeDrawer.waitFor({ state: 'detached' });
  await shot(page, 'um-05-quick-start-provider');
  // A key set in the gateway's environment is found at the next look, though the quick start does not offer that way.
  source = 'environment';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  // Done, the step says which provider is connected in a line, instead of the form.
  const connected = card.getByText(`${featuredName} is connected.`);
  await connected.waitFor();
  // Once one is connected nothing is watched for any more; a fresh visit reads the gateway again.
  source = 'unset';
  await page.reload();
  await card.getByRole('button', { name: 'Save key' }).waitFor();
  assert.equal(await card.locator('li.done').count(), 0);
  // Pasting a key saves it in the gateway; the list is read again and turns green with no reload.
  await picker.selectOption({ label: featuredName });
  await card.getByLabel('API key', { exact: true }).fill('test-only-provider-placeholder');
  await card.getByRole('button', { name: 'Save key' }).click();
  await connected.waitFor();
  assert.deepEqual(saved, [{ method: 'PUT', body: { value: 'test-only-provider-placeholder' } }]);
  await card.locator('li.done').first().waitFor();
  assert.equal(await card.getByText('test-only-provider-placeholder').count(), 0);

  // The command: a key for all permitted models, tagged, and a model it can call. The model is the
  // key's own discovery's choice, not the catalogue's: here its workspace allows one model, not the first choice.
  const catalogue = await page.evaluate(async () => (await (await fetch('/control/v1/catalogue/models')).json()).data);
  const concrete = catalogue.filter((entry) => !entry.id.startsWith(ROUTER_PREFIX) && !/(?:^|[-_/])latest(?:$|[-_/])/.test(entry.id) && entry.kind !== 'model-group' && entry.clientDialects.includes(CLIENT_DIALECTS.chat));
  const preferred = preferredConcreteModel(concrete);
  const model = concrete.find((entry) => entry.id !== preferred)?.id;
  assert.ok(preferred !== null && model !== undefined, 'the catalogue has two concrete chat models');
  await page.waitForFunction((id) => document.querySelector('.quick-start-command pre')?.textContent?.includes(JSON.stringify(id)), preferred);
  assert.ok((await command.textContent()).includes(`"model":${JSON.stringify(preferred)}`), 'the command names a concrete catalogue model before key creation');
  assert.ok((await command.textContent()).includes('Bearer ${TOKEDEX_API_KEY:?'), 'the guarded template is visible before key creation');
  const template = await command.textContent();
  assert.ok(template.startsWith('# TOKEDEX_API_KEY="your-api-key"\ncurl '));
  const hint = card.getByRole('tooltip').filter({ hasText: 'Create API key & copy cURL' });
  assert.equal(await hint.count(), 0);
  const clearClipboard = () => page.evaluate(() => navigator.clipboard.writeText('fixture-sentinel'));
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await clearClipboard();
  await card.getByRole('button', { name: 'Copy template' }).click();
  assert.ok(await clipboard() === template);
  await clearClipboard();
  await command.selectText();
  await hint.waitFor();
  await page.keyboard.press('Control+c');
  assert.ok(await clipboard() === template);
  assert.equal(mints.length, 0, 'choosing the initial model does not create a key');
  await page.route('**/v1/models', (route) => route.fulfill({ json: { object: 'list', data: [{ id: model, object: 'model' }] } }));
  await clearClipboard();
  await createKey.dblclick();
  await card.getByText('Key created. Command copied.').waitFor();
  // The agent card has key controls of its own: the command's are the request step's.
  const commandStep = card.locator('li.checklist-step').nth(1);
  await commandStep.getByRole('button', { name: 'Show key' }).waitFor();
  assert.deepEqual(mints.map(({ allowedModels, expiresIn, tags, name }) => ({ allowedModels, expiresIn, tags, name })), [{ allowedModels: null, expiresIn: '30d', tags: ['quick-start'], name: 'Quick start' }]);
  await page.waitForFunction((id) => document.querySelector('.quick-start-command pre')?.textContent?.includes(JSON.stringify(id)), model);
  const masked = await command.textContent();
  assert.equal(await hint.count(), 0);
  assert.ok(await command.locator('.syntax-code .token').count() > 0, 'the masked quick-start command is highlighted');
  assert.ok(masked.includes(`${base}/v1/chat/completions`));
  assert.ok(masked.includes(JSON.stringify(model)));
  assert.ok(!/tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_/.test(masked), 'the key is masked until asked');
  await commandStep.getByRole('button', { name: 'Show key' }).click();
  const shown = await command.textContent();
  const token = shown.match(/tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}/)?.[0];
  assert.ok(token !== undefined, 'the revealed command contains the issued key');
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())) === shown, 'the first clipboard write matches the revealed command');
  await commandStep.getByRole('button', { name: 'Hide key' }).click();
  await clearClipboard();
  await command.selectText();
  await page.keyboard.press('Control+c');
  assert.ok(await clipboard() === masked && !masked.includes('…'), 'selection copies only the guarded template');
  await clearClipboard();
  await commandStep.getByRole('button', { name: 'Copy command with key' }).click();
  assert.ok(await clipboard() === shown, 'Copy copies the whole command');
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href);
  assert.ok(!stored.includes(token), 'the key is in no storage and not in the address');
  await shot(page, 'um-06-quick-start-command');

  // The request step watches this key's calls, and a served call closes the loop.
  const keyId = token.split('_')[2];
  await card.getByText('Waiting for a request to a model with this key.', { exact: false }).waitFor();
  assert.ok(callReads.some((query) => query.keyId === keyId));
  rows = [{ id: 'span-served', trajectoryId: 'trace-served', kind: 'provider_call', status: 'ok', keyId, provider: 'fixture', model, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), inputTokens: 12, outputTokens: 8, totalTokens: 20, costUsd: 0.0005, costReported: true, usageReported: true }];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await card.getByRole('heading', { name: "You're set up" }).waitFor();
  const trace = card.locator('li.checklist-step').last();
  assert.match(await trace.textContent(), /Your first request used 20 tokens \(12 in, 8 out\), costing \$/);
  assert.equal(await trace.getByRole('link', { name: 'Open its trace →' }).getAttribute('href'), '/observability/?request=span-served');
  assert.equal(await card.locator('li.checklist-step').count(), 3, 'three steps, the agent in a card of its own');

  await shot(page, 'um-07-home-agents');

  // A harness's drawer sets it up with the same key, which its setup holds masked while the page does.
  await tiles.filter({ hasText: 'Claude Code' }).click();
  await claudeDrawer.getByLabel('Key export line').waitFor();
  assert.equal(await claudeDrawer.getByRole('tablist', { name: 'Coding agent' }).count(), 0, 'the drawer is for one harness');
  assert.ok(!(await claudeDrawer.getByLabel('Key export line').textContent()).includes(token), 'the key line is masked until asked');
  await claudeDrawer.getByRole('heading', { name: 'Set up with a prompt', exact: true }).waitFor();
  const copyPrompt = claudeDrawer.getByRole('button', { name: 'Copy setup prompt', exact: true });
  const preview = claudeDrawer.getByRole('button', { name: 'Preview prompt', exact: true });
  assert.equal(await preview.getAttribute('aria-expanded'), 'false');
  assert.equal(await claudeDrawer.getByRole('tab', { name: 'CLI', exact: true }).isVisible(), false, 'manual instructions start collapsed');
  // Changing the model updates both the preview and the clipboard. Neither holds the key.
  const modelField = claudeDrawer.getByRole('combobox', { name: 'Model', exact: true });
  const modelOptions = await modelField.locator('option').evaluateAll((options) => options.map((option) => option.value));
  const defaultModel = await modelField.inputValue();
  const agentModel = modelOptions.find((id) => id !== defaultModel) ?? defaultModel;
  await modelField.selectOption(agentModel);
  await preview.click();
  const agentPreview = claudeDrawer.getByLabel('Claude Code prompt', { exact: true });
  await agentPreview.waitFor();
  await copyPrompt.click();
  await claudeDrawer.getByText('Copied. Paste the prompt into your coding agent.', { exact: true }).waitFor();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(await agentPreview.textContent() === prompt);
  assert.ok(prompt.includes(agentModel));
  assert.ok(prompt.includes(`Gateway: ${base}`) && prompt.includes('TOKEDEX_API_KEY environment variable'));
  assert.ok(!prompt.includes(token), 'the prompt holds no key');
  await claudeDrawer.getByRole('button', { name: 'Hide preview', exact: true }).click();
  // The command does, masked on the page and whole when copied.
  await claudeDrawer.getByText('Manual instructions', { exact: true }).press('Enter');
  await claudeDrawer.getByRole('tab', { name: 'CLI' }).click();
  const agentCommand = claudeDrawer.getByLabel('Claude Code command');
  assert.ok(!(await agentCommand.textContent()).includes(token));
  assert.ok(!/tokedex_ik_|…/.test(await agentCommand.textContent()));
  await agentCommand.locator('..').getByRole('button', { name: 'Show key' }).click();
  assert.ok((await agentCommand.textContent()).includes(`"ANTHROPIC_BASE_URL": "${base}"`));
  await agentCommand.locator('..').getByRole('button', { name: 'Hide key' }).click();
  await clearClipboard();
  await claudeDrawer.getByRole('button', { name: 'Copy command' }).click();
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(`export ANTHROPIC_AUTH_TOKEN='${token}'`));
  // When both clipboard paths fail, the same prompt can still be copied by hand.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Clipboard denied', 'NotAllowedError'); };
    document.execCommand = () => false;
  });
  await copyPrompt.click();
  await claudeDrawer.getByText('Couldn’t copy. Copy the text from the prompt preview.', { exact: true }).waitFor();
  await agentPreview.waitFor();
  assert.equal(await agentPreview.textContent(), prompt, 'the fallback shows the exact original, secret-free prompt');
  await page.evaluate(() => {
    delete navigator.clipboard.writeText;
    delete document.execCommand;
  });
  await claudeDrawer.getByRole('button', { name: 'Close drawer' }).click();
  await claudeDrawer.waitFor({ state: 'detached' });
  // Codex speaks Responses, so it names a model callable there.
  await tiles.filter({ hasText: 'Codex' }).click();
  const codexDrawer = page.getByRole('dialog', { name: 'Connect Codex' });
  await codexDrawer.getByRole('button', { name: 'Copy setup prompt', exact: true }).waitFor();
  const responsesModel = preferredCodingAgentModel('codex', catalogueCandidates(catalogue.filter((row) => codingAgentSupportsModel('codex', row)), 'responses'));
  if (responsesModel !== null) assert.equal(await codexDrawer.getByLabel('Model', { exact: true }).inputValue(), responsesModel);
  assert.equal(await codexDrawer.locator('.agent-waiting').count(), 0);
  await shot(page, 'um-07-agent-drawer');

  // Agent setup remains available without inferring whether it has made a request.
  rows = [{ ...rows[0], id: 'span-agent', trajectoryId: 'trace-agent', tags: ['agent:codex'], inputTokens: 20, outputTokens: 10, totalTokens: 30, startedAt: new Date().toISOString() }, ...rows];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal(await codexDrawer.locator('.agent-request').count(), 0);
  await codexDrawer.getByRole('button', { name: 'Close drawer' }).click();
  await codexDrawer.waitFor({ state: 'detached' });
  assert.equal(await agents.locator('.agent-request, .agent-tile-seen').count(), 0);
  await shot(page, 'um-08-home-agents');
  // At every width, from a wide screen to a phone, each tile is one line and one height, and nothing runs past the card.
  const desktop = page.viewportSize();
  for (const width of [1440, 1280, 1024, 820, 390]) {
    await page.setViewportSize({ width, height: 860 });
    // The shell animates the sidebar's width when it collapses on a phone.
    await page.locator('.app').evaluate(async (app) => {
      await Promise.all(app.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    });
    const layout = await agents.evaluate((section) => {
      const tileHeights = [...section.querySelectorAll('.agent-tile')].map((tile) => Math.round(tile.getBoundingClientRect().height));
      return {
        heights: [...new Set(tileHeights)],
        cut: [...section.querySelectorAll('.agent-tile-name')].filter((name) => name.scrollWidth > name.clientWidth).map((name) => name.textContent),
        overflow: [...section.querySelectorAll('*')].filter((element) => element.getBoundingClientRect().right > section.getBoundingClientRect().right + 1).map((element) => element.className),
      };
    });
    assert.equal(layout.heights.length, 1, `every tile one height at ${width}px: ${layout.heights}`);
    assert.deepEqual(layout.cut, [], `no harness name cut short at ${width}px`);
    assert.deepEqual(layout.overflow, [], `nothing overflows the agent card at ${width}px`);
  }
  await agents.scrollIntoViewIfNeeded();
  await shot(page, 'um-08-home-agents-390');
  await page.setViewportSize(desktop);

  // After a reload the key is gone from the page: the command reads it from the shell, and the card stays done.
  await page.reload();
  await card.getByRole('heading', { name: "You're set up" }).waitFor();
  await tiles.filter({ hasText: 'Codex' }).click();
  await codexDrawer.getByRole('link', { name: 'Manage API keys' }).waitFor();
  await codexDrawer.getByRole('combobox', { name: 'Model', exact: true }).waitFor();
  await shot(page, 'um-07-agent-drawer-saved-key');
  await codexDrawer.getByRole('button', { name: 'Close drawer' }).click();
  await codexDrawer.waitFor({ state: 'detached' });
  // Reset goes through it again: the provider stays connected, and the earlier key keeps working.
  await card.getByRole('button', { name: 'Reset' }).click();
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  await connected.waitFor();
  await card.getByText('The earlier Quick start key still works', { exact: false }).waitFor();
  assert.equal(await card.locator('li.done').count(), 1, 'only the provider step stays done');
  // A reload keeps it started over, though the earlier key's request is still the newest served one.
  await page.reload();
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  await connected.waitFor();
  assert.equal(await card.locator('li.done').count(), 1);
  // The next command makes a new key, and only that key's request finishes the run.
  await clearClipboard();
  await page.evaluate(() => {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async () => {
      navigator.clipboard.writeText = write;
      throw new DOMException('Clipboard denied', 'NotAllowedError');
    };
  });
  await createKey.click();
  await commandStep.getByText('Key created. Copy blocked.', { exact: false }).waitFor();
  assert.ok(await clipboard() === 'fixture-sentinel', 'denial leaves the clipboard untouched');
  await commandStep.getByRole('button', { name: 'Copy command with key' }).click();
  await commandStep.getByText('Copied', { exact: true }).waitFor();
  assert.equal(mints.length, 2, 'a new key for the new run');
  await commandStep.getByRole('button', { name: 'Show key' }).click();
  const again = (await command.textContent()).match(/tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}/)?.[0];
  assert.ok(again !== undefined && again !== token, 'the command holds the new key');
  assert.ok(await clipboard() === await command.textContent(), 'retry copies exactly the newly issued command');
  const againId = again.split('_')[2];
  const activeQuickKeys = (await page.evaluate(async () => (await (await fetch('/control/v1/inference-keys?tag=quick-start&status=active&limit=10')).json()).data)).map((entry) => entry.id);
  assert.ok(activeQuickKeys.includes(keyId) && activeQuickKeys.includes(againId), 'the earlier key still works');
  const servedRow = rows.find((row) => row.id === 'span-served');
  rows = [{ ...servedRow, id: 'span-again', trajectoryId: 'trace-again', keyId: againId, startedAt: new Date().toISOString() }, ...rows];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await card.getByRole('heading', { name: "You're set up" }).waitFor();
  assert.equal(await trace.getByRole('link', { name: 'Open its trace →' }).getAttribute('href'), '/observability/?request=span-again');
  // Rows without a served call: the command reads the key from TOKEDEX_API_KEY, and reload offers no one-click replacement.
  rows = [];
  await page.reload();
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  const later = await command.textContent();
  assert.ok(later.includes('Bearer ${TOKEDEX_API_KEY:?'));
  assert.ok(!later.includes(token) && !later.includes(again));
  assert.equal(await commandStep.getByRole('button', { name: 'Show key' }).count(), 0);
  // A new key for a lost one leaves the lost one working, and the card says so, with a link to it.
  await commandStep.getByRole('link', { name: 'Manage API keys' }).waitFor();
  assert.equal(await createKey.count(), 0);
  await card.getByRole('button', { name: 'Reset' }).click();
  assert.equal(mints.length, 2);
  await clearClipboard();
  let finishDiscovery;
  const delayed = new Promise((resolve) => { finishDiscovery = resolve; });
  await page.route('**/v1/models', async (route) => {
    await delayed;
    await route.fallback();
  }, { times: 1 });
  const discovery = page.waitForRequest('**/v1/models');
  await createKey.click();
  await discovery;
  await commandStep.getByRole('button', { name: 'Cancel copy' }).click();
  finishDiscovery();
  await commandStep.getByRole('button', { name: 'Copy command with key' }).waitFor();
  assert.ok(await clipboard() === 'fixture-sentinel', 'cancelling while discovery is pending never copies the created key');
  assert.equal(mints.length, 3);
  await card.getByText('The earlier Quick start key still works', { exact: false }).waitFor();
  // In the workspace the key is in, so the selector follows it there.
  assert.equal(await card.getByRole('link', { name: 'Open that key' }).getAttribute('href'), `/api-keys/?key=${encodeURIComponent(againId)}&ws=ws_default`);
  await commandStep.getByRole('button', { name: 'Show key' }).click();
  const replacementId = (await command.textContent()).match(/tokedex_ik_([0-9A-HJKMNP-TV-Z]{26})_/)?.[1];
  assert.ok(replacementId !== undefined && replacementId !== againId, 'the command holds the new key');
  // Hide survives a reload until explicitly restored.
  rows = [{ ...servedRow, id: 'span-replacement', trajectoryId: 'trace-replacement', keyId: replacementId, startedAt: new Date().toISOString() }];
  await page.reload();
  await card.getByRole('heading', { name: "You're set up" }).waitFor();
  await card.getByRole('button', { name: 'Hide', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('.home-features').waitFor();
  assert.equal(await card.count(), 0);
  assert.equal(await page.getByRole('heading', { name: /quick start|set up/i }).count(), 0, 'the card stays hidden');
  await page.getByRole('button', { name: 'Show Quick start' }).click();
  await card.getByRole('heading', { name: "You're set up" }).waitFor();
  // A native copy while the server is issuing the key supersedes the original clipboard intent.
  await card.getByRole('button', { name: 'Reset' }).click();
  let releasePost;
  const holdPost = new Promise((resolve) => { releasePost = resolve; });
  await page.route('**/control/v1/inference-keys', async (route) => {
    const response = await route.fetch();
    await holdPost;
    await route.fulfill({ response });
  }, { times: 1 });
  const posting = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/inference-keys');
  await clearClipboard();
  await createKey.click();
  await posting;
  const cancel = commandStep.getByRole('button', { name: 'Cancel copy' });
  try {
    await cancel.waitFor();
    await command.selectText();
    await page.keyboard.press('Control+c');
    assert.ok(await clipboard() === template, 'native copy selects the guarded template');
    await cancel.waitFor({ state: 'hidden' });
  } finally {
    releasePost();
  }
  const retry = commandStep.getByRole('button', { name: 'Copy command with key' });
  await retry.waitFor();
  assert.ok(await clipboard() === template, 'the delayed response leaves the native copy intact');
  await retry.click();
  await commandStep.getByText('Copied', { exact: true }).waitFor();
  await commandStep.getByRole('button', { name: 'Show key' }).click();
  assert.ok(await clipboard() === await command.textContent(), 'explicit retry uses the issued key');
  await commandStep.getByRole('button', { name: 'Hide key' }).click();
  assert.equal(mints.length, 4);
  await card.getByRole('button', { name: 'Hide', exact: true }).click();
  // The agent card stays, for the key the quick start made, and a harness's drawer now offers a new one itself.
  await agents.getByRole('heading', { name: 'Connect your coding agent' }).waitFor();
  // A link can open a harness's drawer straight away.
  await page.goto(`${base}/?agent=pi`);
  const piDrawer = page.getByRole('dialog', { name: 'Connect Pi' });
  await piDrawer.getByText('Export your saved Quick start key as', { exact: false }).waitFor();
  await piDrawer.getByRole('link', { name: 'Manage API keys' }).waitFor();
});

for (const pending of ['discovery', 'clipboard success', 'clipboard denial']) {
  test(`Quick start forgets the key on expiry during ${pending} and restores the template on reentry`, async ({ t }) => {
    const page = await openPage(t, browser, base);
    const card = page.locator('section.quick-start');
    const template = card.getByRole('button', { name: 'Copy template' });
    const placeholder = 'fixture-only-quick-start-value';
    let issued = 0;
    await page.route('**/control/v1/inference-keys**', (route) => {
      const request = route.request();
      if (request.method() === 'GET' && new URL(request.url()).searchParams.get('tag') === 'quick-start') {
        return route.fulfill({ json: { data: [] } });
      }
      if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/control/v1/inference-keys') return route.fallback();
      issued++;
      return route.fulfill({ status: 201, json: { ...request.postDataJSON(), id: 'fixture-issued', token: placeholder } });
    });
    await page.route('**/control/keys', (route) => route.fulfill({ json: [
      { name: 'FIXTURE_KEY', source: 'store', providers: ['fixture'] },
    ] }));
    await signInWithKey(page, base, key);
    await template.waitFor();
    // Hold the reply in the page so even a transport that ignores abort settles after expiry.
    await page.evaluate((pending) => {
      const send = window.fetch.bind(window);
      window.writes = 0;
      window.fetch = (url, init) => {
        if (!String(url).endsWith('/v1/models')) return send(url, init);
        const reply = Response.json({ data: [{ id: 'fixture-chat' }] });
        if (pending !== 'discovery') return Promise.resolve(reply);
        return new Promise((resolve) => { window.finishDiscovery = () => resolve(reply); });
      };
      navigator.clipboard.writeText = () => {
        window.writes++;
        return new Promise((resolve, reject) => {
          window.finishWrite = () => pending === 'clipboard denial' ? reject(new DOMException('Denied', 'NotAllowedError')) : resolve();
        });
      };
    }, pending);
    await card.getByRole('button', { name: 'Create API key & copy cURL' }).click();
    await page.waitForFunction(() => Boolean(window.finishDiscovery || window.finishWrite));
    await card.getByRole('button', { name: 'Show key' }).click();
    const visible = () => page.evaluate((value) => document.body.textContent.includes(value), placeholder);
    assert.ok(await visible());
    await page.route('**/control/v1/me', (route) => route.fulfill({ status: 401, json: { error: { code: 'invalid_credentials' } } }), { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('alert').filter({ hasText: 'Your session expired.' }).waitFor();
    assert.ok(!(await visible()));
    assert.equal(await card.getByRole('button', { name: /Show key|Hide key|Copy command with key/ }).count(), 0);
    if (pending === 'discovery') {
      await page.evaluate(() => window.finishDiscovery());
      assert.equal(await page.evaluate(() => window.writes), 0);
    }
    await page.getByRole('link', { name: 'Sign in again.' }).click();
    const dialog = page.getByRole('dialog', { name: 'Your session expired' });
    const disclosure = dialog.getByText('Use the master key', { exact: true });
    if (await disclosure.count()) await disclosure.click();
    await dialog.getByLabel('Master key', { exact: true }).fill(key);
    await dialog.getByRole('button', { name: /^(Continue with|Sign in with) master key$/ }).click();
    await dialog.waitFor({ state: 'detached' });
    await template.waitFor();
    if (pending !== 'discovery') await page.evaluate(() => window.finishWrite());
    assert.ok(await template.isEnabled());
    assert.ok(!(await visible()));
    assert.equal(await card.getByText(/Key created\.|Couldn’t copy/).count(), 0);
    assert.equal(await page.evaluate(() => window.writes), pending === 'discovery' ? 0 : 1);
    assert.equal(issued, 1);
  });
}

test('Home and key setup keep a copyable prompt and manual instructions for an explicit-only model', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const dialect = 'openai.chat-completions';
  const row = {
    id: 'fixture/explicit-tools', clientDialects: [dialect], kind: 'group',
    clientProfiles: { [dialect]: { providerDialectIds: [dialect], reasoningEfforts: [], reasoningModes: [],
      fidelityModes: ['strict'], requiresExplicitToolChoice: true } },
  };
  await page.route('**/control/v1/catalogue/models', (route) => route.fulfill({ json: { data: [row] } }));
  await signInWithKey(page, base, key);
  const check = async (drawer, name) => {
    await drawer.locator('.notice').filter({ hasText: 'Copilot needs automatic tool selection' }).waitFor();
    assert.equal(await drawer.getByLabel('Model', { exact: true }).inputValue(), row.id);
    await shot(page, name);
    await drawer.getByRole('button', { name: 'Copy setup prompt' }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /Copilot needs automatic tool selection/);
    assert.match(copied, /leave my settings unchanged/);
    assert.doesNotMatch(copied, /<model>/);
    await drawer.getByRole('button', { name: 'Preview prompt' }).click();
    assert.equal(await drawer.getByLabel('Copilot prompt', { exact: true }).textContent(), copied);
    await drawer.getByText('Manual instructions', { exact: true }).click();
    await drawer.getByRole('tab', { name: 'CLI', exact: true }).click();
    assert.doesNotMatch(await drawer.getByLabel('Copilot command', { exact: true }).textContent(), /fixture\/explicit-tools/);
    await drawer.getByRole('tab', { name: 'Desktop app', exact: true }).click();
    assert.doesNotMatch(await drawer.getByLabel('Copilot settings', { exact: true }).textContent(), /fixture\/explicit-tools/);
  };
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.goto(`${base}/?agent=copilot`);
  await check(page.getByRole('dialog', { name: 'Connect Copilot' }), 'explicit-home');
  const created = await page.request.post(`${base}/control/v1/inference-keys`, {
    headers: { authorization: `Bearer ${key}` },
    data: { name: 'Coding agent tools', allowedModels: null, expiresIn: 'never' },
  });
  assert.equal(created.status(), 201);
  const minted = await created.json();
  await page.goto(`${base}/api-keys/?key=${minted.id}&keyTab=connect`);
  const drawer = page.getByRole('dialog', { name: 'Coding agent tools' });
  await drawer.getByRole('tab', { name: 'Copilot', exact: true }).click();
  await check(drawer, 'explicit-key');
});

test('Copilot offers a model without a thinking effort and leaves its effort out of the command', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const row = (id, reasoningEfforts) => ({
    id, clientDialects: ['openai.chat-completions'], kind: 'group', clientProfiles: {
      'openai.chat-completions': { providerDialectIds: ['openai.chat-completions'], reasoningEfforts, reasoningModes: [], fidelityModes: ['strict'] },
    },
  });
  const noEffort = row('fixture-copilot-no-effort', []);
  const withEffort = { ...row('fixture-copilot-with-effort', ['none', 'medium']), kind: 'custom' };
  await page.route('**/control/v1/catalogue/models', (route) => route.fulfill({ json: { data: [noEffort, withEffort] } }));
  await signInWithKey(page, base, key);
  const created = await page.request.post(`${base}/control/v1/inference-keys`, {
    headers: { authorization: `Bearer ${key}` },
    data: { name: 'Copilot compatibility', allowedModels: null, expiresIn: 'never' },
  });
  assert.equal(created.status(), 201);
  const minted = await created.json();
  await page.goto(`${base}/api-keys/?key=${minted.id}&keyTab=connect`);
  const drawer = page.getByRole('dialog', { name: 'Copilot compatibility' });
  await drawer.getByRole('tab', { name: 'Copilot', exact: true }).click();
  const model = drawer.getByLabel('Model', { exact: true });
  await model.waitFor();
  assert.deepEqual(await model.locator('option').evaluateAll((options) => options.map((option) => option.value)), [noEffort.id, withEffort.id]);
  await drawer.getByText('Manual instructions', { exact: true }).click();
  await drawer.getByRole('tab', { name: 'CLI', exact: true }).click();
  const command = drawer.getByLabel('Copilot command', { exact: true });
  for (const [id, launch] of [[withEffort.id, /\ncopilot --reasoning-effort medium$/], [noEffort.id, /\ncopilot$/]]) {
    await model.selectOption(id);
    await command.filter({ hasText: `export COPILOT_MODEL='${id}'` }).waitFor();
    assert.match(await command.textContent(), launch);
    await shot(page, `um-${id}`);
  }
});

// Frontend proof only: the page is shown each grant by rewriting the key's DTO in its responses, so
// this checks what the dashboard renders for a grant, not that the gateway enforces one.
test('Connect shows only the refusal once the catalogue is read and the key may run no model there, and a placeholder when it is unreadable', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const profile = (dialect) => ({ [dialect]: { providerDialectIds: [dialect], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'], ...(dialect === 'openai.responses' ? { toolNamespaceModes: ['strict'] } : {}) } });
  const chatOnly = { id: 'fixture-maker/chat-only', clientDialects: ['openai.chat-completions'], kind: 'group', clientProfiles: profile('openai.chat-completions') };
  const responses = { id: 'fixture-maker/responses', clientDialects: ['openai.responses'], kind: 'group', clientProfiles: profile('openai.responses') };
  const choices = ['translated', 'native', 'cached', 'disabled'].map((codexSearch) => ({
    ...responses, id: `${responses.id}-${codexSearch}`, codexSearch,
  }));
  let catalogue = { status: 200, json: { data: [chatOnly, ...choices] } };
  await page.route('**/control/v1/catalogue/models', (route) => route.fulfill(catalogue));
  await signInWithKey(page, base, key);
  const refusalText = 'Codex calls OpenAI Responses, and this key may call no model there that Codex supports. Allow this key a model on OpenAI Responses, or choose another agent, such as Pi or OpenCode.';
  const exportHint = 'Export your saved key as';
  // The gateway grants only models its own catalogue has, so each key is made unrestricted and the page is shown the grant.
  const open = async (name, allowedModels) => {
    const created = await page.request.post(`${base}/control/v1/inference-keys`, {
      headers: { authorization: `Bearer ${key}` },
      data: { name, allowedModels: null, expiresIn: 'never' },
    });
    assert.equal(created.status(), 201, await created.text());
    const minted = await created.json();
    const scoped = (entry) => (entry?.id === minted.id ? { ...entry, allowedModels } : entry);
    await page.unroute('**/control/v1/inference-keys**');
    await page.route('**/control/v1/inference-keys**', async (route) => {
      if (route.request().url().endsWith('/setup-efforts')) {
        return route.fulfill({ json: { data: choices.map(({ id, codexSearch }) => ({ id, codexSearch, clientDialect: 'openai.responses' })) } });
      }
      const response = await route.fetch();
      const body = await response.json().catch(() => undefined);
      if (body === undefined) return route.fulfill({ response });
      return route.fulfill({ response, json: Array.isArray(body?.data) ? { ...body, data: body.data.map(scoped) } : scoped(body) });
    });
    await page.goto(`${base}/api-keys/?key=${minted.id}&keyTab=connect`);
    const drawer = page.getByRole('dialog', { name });
    await drawer.getByRole('tab', { name: 'Codex', exact: true }).click();
    return drawer;
  };
  const options = async (drawer) => {
    const select = drawer.getByLabel('Model', { exact: true });
    await select.waitFor();
    return select.locator('option').evaluateAll((list) => list.map((option) => option.value));
  };
  const refusesOnly = async (drawer, label) => {
    await drawer.getByText(refusalText, { exact: true }).waitFor();
    for (const absent of ['Copy setup prompt', 'Preview prompt', 'Manual instructions', '<model>', 'codex --', exportHint]) {
      assert.equal(await drawer.getByText(absent, { exact: false }).count(), 0, `${label}: ${absent}`);
    }
    assert.equal(await drawer.getByLabel('Model', { exact: true }).count(), 0, label);
  };

  // The unrestricted control runs: Codex names the Responses model, with its prompt, instructions and export hint.
  const control = await open('Unrestricted control', null);
  assert.deepEqual(await options(control), choices.map(({ id }) => id));
  const picker = control.getByLabel('Model', { exact: true });
  assert.equal(await picker.inputValue(), choices[1].id);
  await picker.selectOption(choices[0].id);
  await control.getByText(/public web.*fees/).first().waitFor();
  await control.getByRole('button', { name: 'Copy setup prompt' }).waitFor();
  await control.getByText('Manual instructions', { exact: true }).waitFor();
  await control.getByText(exportHint, { exact: false }).waitFor();
  assert.equal(await control.getByText(refusalText, { exact: true }).count(), 0);
  await shot(page, 'um-connect-runnable-control');
  for (const [index, label, setting] of [[2, 'Use cached web search', 'cached'], [3, 'Continue without web search', 'disabled']]) {
    await picker.selectOption(choices[index].id);
    assert.equal(await control.getByRole('button', { name: 'Copy setup prompt' }).count(), 0);
    await control.getByRole('button', { name: label }).click();
    await control.getByText('Manual instructions', { exact: true }).click();
    for (const name of ['CLI', 'Desktop app']) {
      await control.getByRole('tab', { name, exact: true }).click();
      const config = await control.getByLabel('Codex config file', { exact: true }).textContent();
      assert.ok(config.includes(`web_search = "${setting}"`) && config.includes(choices[index].id));
    }
  }
  await picker.selectOption(choices[1].id);
  assert.doesNotMatch(await control.getByLabel('Codex config file', { exact: true }).textContent(), /web_search/);

  // A Chat-only grant reaches the page: OpenCode lists only that model, and Codex refuses.
  const chatGrant = await open('Chat-only grant', [chatOnly.id]);
  await refusesOnly(chatGrant, 'Chat-only grant');
  await shot(page, 'um-connect-refusal-cross-api');
  await chatGrant.getByRole('tab', { name: 'OpenCode', exact: true }).click();
  assert.deepEqual(await options(chatGrant), [chatOnly.id]);

  // An empty grant reaches the page: OpenCode, which runs both models unrestricted, refuses too.
  const emptyGrant = await open('Empty grant', []);
  await refusesOnly(emptyGrant, 'Empty grant');
  await shot(page, 'um-connect-refusal-empty-grant');
  await emptyGrant.getByRole('tab', { name: 'OpenCode', exact: true }).click();
  await emptyGrant.getByText('OpenCode calls OpenAI Chat Completions or OpenAI Responses, and this key may call no model there', { exact: false }).waitFor();

  // A catalogue read successfully as empty is loaded, so it refuses rather than offering a placeholder.
  catalogue = { status: 200, json: { data: [] } };
  await refusesOnly(await open('Empty catalogue', null), 'Empty catalogue');
  await shot(page, 'um-connect-refusal-empty-catalogue');

  // An unreadable catalogue is not a refusal: the setup names a placeholder to fill in and says how to list models.
  catalogue = { status: 500, json: { error: { message: 'unavailable' } } };
  const unread = await open('Unreadable catalogue', null);
  await unread.getByText('The models could not be read', { exact: false }).waitFor();
  await unread.getByText('and put one in place of', { exact: false }).waitFor();
  await unread.getByText(/compatibility is unverified/).waitFor();
  await unread.getByRole('button', { name: 'Continue without web search' }).click();
  await unread.getByRole('button', { name: 'Copy setup prompt' }).waitFor();
  assert.equal(await unread.getByText(refusalText, { exact: true }).count(), 0);
  await shot(page, 'um-connect-catalogue-unavailable');
  await page.unroute('**/control/v1/inference-keys**');

  // The only available route is a Responses Model Group compatible with Codex.
  const groups = [{ ...choices[0], kind: 'model-group' }];
  catalogue = { status: 200, json: { data: groups } };
  await page.route('**/control/v1/workspaces/*/availability', (route) => route.fulfill({ json: {
    workspaceId: new URL(route.request().url()).pathname.split('/').at(-2),
    workspaceStatus: 'active', modelAccess: { mode: 'all' },
    models: groups.map(({ id, kind }) => ({ id, kind, providers: ['fixture'], providersOff: [], status: 'available', restricted: false })),
    providers: [{ id: 'fixture', status: 'connected', models: groups.length, callableModels: groups.length }],
  } }));
  await page.route('**/control/v1/inference-keys?*', (route) =>
    new URL(route.request().url()).searchParams.get('tag') === 'quick-start'
      ? route.fulfill({ json: { data: [] } }) : route.fallback());
  await page.goto(`${base}/`);
  const home = page.locator('section.quick-start');
  await home.getByText('No Chat Completions model is available.', { exact: false }).waitFor();
  await page.waitForURL((url) => url.searchParams.has('ws'));
  await page.locator('.agent-tile-name').filter({ hasText: /^Codex$/ }).click();
  const quick = page.getByRole('dialog', { name: 'Connect Codex' });
  await quick.getByRole('button', { name: 'Create API key' }).click();
  await quick.getByLabel('Key export line', { exact: true }).waitFor();
  catalogue = { status: 200, json: { data: [chatOnly] } };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await quick.getByText(refusalText, { exact: true }).waitFor();
  await quick.getByRole('button', { name: 'Show key' }).click();
  assert.ok(/export TOKEDEX_API_KEY='?tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_/.test(await quick.getByLabel('Key export line', { exact: true }).textContent()));
  await quick.getByRole('button', { name: 'Hide key' }).click();
  await quick.getByRole('button', { name: 'Copy key line' }).click();
  assert.equal(await quick.getByText('Copy setup prompt', { exact: false }).count(), 0);
  await shot(page, 'um-quick-start-refusal-key-controls');
});

test('workspace key scopes explain custom access and let the caller select a custom model', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const customId = 'fixture/custom-endpoint';
  await page.route('**/control/v1/catalogue/models', (route) => route.fulfill({ json: { data: [
    { id: 'fixture/reviewed', clientDialects: ['openai.chat-completions'], kind: 'group' },
    { id: customId, clientDialects: ['openai.chat-completions'], kind: 'custom' },
  ] } }));
  await signInWithKey(page, base, key);
  const created = await page.request.post(`${base}/control/v1/inference-keys`, {
    headers: { authorization: `Bearer ${key}` },
    data: { name: 'Workspace access example', allowedModels: null, expiresIn: 'never' },
  });
  assert.equal(created.status(), 201);
  await page.goto(`${base}/api-keys/?ws=ws_default`);
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Workspace access example', exact: true }) });
  await row.getByRole('cell', { name: 'All permitted models', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default', exact: true });
  assert.equal(await drawer.getByRole('radio', { name: /^All permitted models/ }).isChecked(), true);
  await drawer.getByText('Includes reviewed models added later, within access limits. Custom models must be selected on this key or included in an inherited model list.', { exact: true }).waitFor();
  await shot(page, 'um-workspace-model-scope-custom-access');
  await drawer.getByRole('radio', { name: 'Only the models I choose', exact: true }).check();
  const models = drawer.getByRole('group', { name: 'Models', exact: true });
  await models.getByRole('checkbox', { name: 'fixture/reviewed', exact: true }).uncheck();
  assert.equal(await models.getByRole('checkbox', { name: customId, exact: true }).isChecked(), true);
});

test('a key\'s Connect tab sets up every coding agent, highlighted, without the key itself, in either theme or on a phone', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  // Own the fixture so this test can run alone.
  const created = await page.request.post(`${base}/control/v1/inference-keys`, {
    headers: { authorization: `Bearer ${key}` },
    data: { name: 'Syntax preview', allowedModels: null, expiresIn: 'never' },
  });
  assert.equal(created.status(), 201);
  const minted = await created.json();
  // A link can open the key straight on Connect.
  await page.goto(`${base}/api-keys/?key=${minted.id}&keyTab=connect`);
  const drawer = page.getByRole('dialog', { name: 'Syntax preview' });
  const manual = drawer.getByText('Manual instructions', { exact: true });
  // What the setups show and copy depends on the key's models: read them before comparing anything.
  const modelsRead = () => drawer.getByText('Reading the models…', { exact: true }).waitFor({ state: 'hidden' });
  await manual.waitFor();
  await modelsRead();
  await drawer.getByRole('tab', { name: 'Claude Code' }).click();
  assert.equal(await drawer.getByRole('tab', { name: 'CLI', exact: true }).isVisible(), false);
  await manual.click();
  await drawer.getByRole('tab', { name: 'CLI' }).click();
  const claude = await drawer.getByLabel('Claude Code command').textContent();
  assert.ok(claude.includes(`"ANTHROPIC_BASE_URL": "${base}"`), claude);
  assert.ok(claude.includes('export ANTHROPIC_AUTH_TOKEN="$TOKEDEX_API_KEY"'), claude);
  await drawer.getByRole('tab', { name: 'Desktop app', exact: true }).click();
  const claudeDesktop = JSON.parse(await drawer.getByLabel('Claude Code desktop app').textContent());
  assert.equal(claudeDesktop.inferenceProvider, 'gateway');
  assert.equal(claudeDesktop.inferenceGatewayBaseUrl, base);
  assert.equal(claudeDesktop.inferenceGatewayAuthScheme, 'bearer');
  const modelIds = await drawer.getByLabel('Model', { exact: true }).locator('option').evaluateAll((options) => options.map((option) => option.value));
  if (modelIds.some((id) => /claude-(?:haiku|sonnet|opus)-/i.test(id))) {
    assert.match(claudeDesktop.inferenceModels[0].name, /claude-(?:haiku|sonnet|opus)-/i);
  }
  await drawer.getByText('In Claude, enable Developer Mode', { exact: false }).waitFor();
  assert.equal(await drawer.getByRole('button', { name: 'Copy setup prompt', exact: true }).isVisible(), true, 'prompt setup remains available when manual instructions are open');
  assert.ok(await drawer.evaluate((el) => el.getBoundingClientRect().width) >= 700, 'setup drawer has room for instructions');
  assert.equal(await drawer.getByLabel('Claude Code desktop app').isVisible(), false, 'the steps are visible before the profile preview');
  await shot(page, 'um-connect-claude-desktop');
  await drawer.getByRole('tab', { name: 'Codex' }).click();
  await manual.click();
  await drawer.getByRole('tab', { name: 'CLI' }).click();
  const codex = await drawer.getByLabel('Codex config file').textContent();
  assert.ok(codex.includes(`base_url = "${base}/v1"`) && codex.includes('wire_api = "responses"'), codex);
  await drawer.getByRole('tab', { name: 'Desktop app', exact: true }).click();
  assert.equal(await drawer.getByLabel('Codex config file').count(), 1);
  assert.ok((await drawer.getByLabel('Codex command').textContent()).includes('launchctl setenv TOKEDEX_API_KEY'));
  assert.equal(await drawer.getByRole('tablist', { name: 'Codex manual setup' }).getByRole('tab').count(), 2);
  await drawer.getByRole('button', { name: 'Copy config', exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), codex);
  await drawer.getByLabel('Codex command', { exact: true }).waitFor();
  await shot(page, 'um-connect-codex-desktop');
  await drawer.getByRole('tab', { name: 'OpenCode' }).click();
  await manual.click();
  await drawer.getByRole('tab', { name: 'CLI' }).click();
  assert.deepEqual(JSON.parse(await drawer.getByLabel('OpenCode config file').textContent()).providers['tokedex'].env, ['TOKEDEX_API_KEY']);
  await drawer.getByLabel('More tools').selectOption('kimi-code');
  await manual.click();
  assert.equal(await drawer.getByRole('tablist', { name: 'Kimi Code manual setup' }).count(), 0);
  assert.ok((await drawer.getByLabel('Kimi Code command').textContent()).includes('KIMI_MODEL_API_KEY="$TOKEDEX_API_KEY"'));
  for (const id of CODING_AGENTS) {
    const tile = CODING_AGENT_LABELS[id];
    const agentTab = drawer.getByRole('tab', { name: tile, exact: true });
    if (await agentTab.count()) await agentTab.click();
    else await drawer.getByLabel('More tools').selectOption(id);
    await manual.click();
    const modes = await drawer.getByRole('tablist', { name: `${tile} manual setup` }).getByRole('tab').allTextContents();
    assert.ok(modes.length === 0 || modes.length === 2);
    assert.ok(modes.every((mode) => ['CLI', 'Desktop app'].includes(mode)));
    await drawer.getByRole('button', { name: 'Preview prompt', exact: true }).click();
    await drawer.getByRole('button', { name: 'Copy setup prompt', exact: true }).click();
    const copiedPrompt = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copiedPrompt.includes('Documentation'));
    assert.doesNotMatch(copiedPrompt, /tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_/, 'the setup prompt contains no key');
    assert.ok((await drawer.getByLabel(`${tile} prompt`).textContent()).includes('Documentation'));
  }
  // Each harness's command or config file is highlighted, and copies exactly what it shows.
  const highlighted = [['Claude Code', 'Command'], ['Codex', 'Config file'], ['OpenCode', 'Config file']];
  for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      // Theme controls live behind the modal drawer; persist the same preference and reload.
      await page.evaluate((value) => localStorage.setItem('tokedex-theme', value), theme);
      await page.reload();
      await drawer.waitFor();
      for (const [label, method] of highlighted) {
        await drawer.getByRole('tab', { name: label, exact: true }).click();
        await manual.click();
        await drawer.getByRole('tab', { name: 'CLI', exact: true }).click();
        // A reload reads the key's models again.
        await modelsRead();
        const setup = drawer.getByLabel(`${label} ${method.toLowerCase()}`, { exact: true });
        const visible = await setup.textContent();
        assert.ok(await setup.locator('.syntax-code .token').count() > 0, `${label} is tokenized`);
        const colors = await setup.locator('.token').evaluateAll((tokens) => [...new Set(tokens.map((token) => getComputedStyle(token).color))]);
        assert.ok(colors.length > 1, `${label} has distinct syntax colors in ${theme}`);
        await drawer.getByRole('button', { name: method === 'Config file' ? 'Copy config' : `Copy ${method.toLowerCase()}`, exact: true }).click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), visible, `${label} copies the original text`);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `highlighting fits ${viewport.width}px`);
      await shot(page, `um-08-connect-highlight-${viewport.width}-${theme}`);
    }
  }
  await drawer.getByRole('tab', { name: 'Cursor' }).click();
  await drawer.getByText('cannot reach this address', { exact: false }).waitFor();
  assert.doesNotMatch(await drawer.innerText(), /tokedex_ik_[0-9A-HJKMNP-TV-Z]{26}_/, 'no key is shown');
  await shot(page, 'um-08-connect-agents');
});

test('a solo principal reads none of the organisation words on any page it can reach, its Spend report included', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  assert.deepEqual(await soloVocabularyViolations(page, base), []);
  // The Spend report, on the Default workspace's Spend & budgets, once its reads have settled.
  await page.goto(`${base}/spend/`);
  await page.getByRole('group', { name: 'Group by' }).waitFor();
  assert.deepEqual(await page.getByRole('group', { name: 'Group by' }).getByRole('button').allInnerTexts(), ['Key', 'Model']);
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  assert.deepEqual((await readableText(page)).match(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi')) ?? [], []);
});

test('creating the first account signs its owner in, still solo, and still without the organisation words', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await openCreateAccount(page);
  await page.getByLabel('Name', { exact: true }).fill(OWNER.name);
  await page.getByLabel('Email', { exact: true }).fill(OWNER.email);
  await page.getByLabel('Password', { exact: true }).fill(OWNER.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const account = page.getByRole('button', { name: `Account: ${OWNER.name}` });
  await account.locator('.sb-account-detail').filter({ hasText: /^Owner$/ }).waitFor();
  assert.equal(await account.locator('.sb-avatar').textContent(), 'FO');
  assert.deepEqual(await soloVocabularyViolations(page, base), []);
  // A person's drawer is no page of its own: the owner's, on the Access tab where their access is changed.
  const me = await (await page.context().request.get(new URL('/control/v1/me', base).href)).json();
  await page.goto(`${base}/members/?user=${me.id}`);
  const drawer = page.getByRole('dialog', { name: OWNER.name });
  await drawer.getByRole('tab', { name: 'Access', exact: true }).click();
  await drawer.getByRole('table', { name: `${OWNER.name}'s workspaces` }).waitFor();
  await drawer.getByLabel('Access', { exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  assert.deepEqual((await readableText(page)).match(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi')) ?? [], []);
  await page.goto(base);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const panel = page.locator('.sb-account-menu');
  const yourAccount = panel.getByRole('link', { name: 'Your account', exact: true });
  assert.equal(await account.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).isVisible(), false, 'sign out is tucked into the account disclosure');
  await account.focus();
  await page.keyboard.press('Enter');
  await panel.waitFor();
  assert.equal(await account.getAttribute('aria-expanded'), 'true');
  assert.equal(await panel.getAttribute('id'), await account.getAttribute('aria-controls'));
  await page.keyboard.press('Tab');
  assert.equal(await yourAccount.evaluate((element) => element === document.activeElement), true, 'the account link follows its disclosure in keyboard order');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await account.getAttribute('aria-expanded'), 'false');
  assert.equal(await account.evaluate((element) => element === document.activeElement), true, 'Escape restores focus to the account');
  await openAccount(page);
  await page.keyboard.press('Tab');
  assert.equal(await yourAccount.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await panel.getByRole('button', { name: 'Sign out', exact: true }).evaluate((element) => element === document.activeElement), true, 'Tab reaches sign out after the account link');
  await page.keyboard.press('Tab');
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await themeControl(page).evaluate((element) => element === document.activeElement), true, 'tabbing out dismisses the disclosure and reaches the theme control');
  await openAccount(page);
  await page.locator('.page').first().click({ position: { x: 5, y: 5 } });
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await account.getAttribute('aria-expanded'), 'false', 'an outside click dismisses the disclosure');
  await openAccount(page);
  await yourAccount.click();
  // The workspace selector names the remembered workspace after navigation.
  // The bare /account/ URL can be gone before click() returns.
  await page.waitForURL((url) => url.pathname === '/account/' && url.searchParams.get('ws') === 'ws_default');
  await page.getByText(`Signed in as ${OWNER.name}.`).waitFor();
  await panel.waitFor({ state: 'hidden' });
  await shot(page, 'um-05-account');
  // Signing out, with no reload, shows the card of an install with an account.
  await signOut(page);
  await page.getByText('Use the master key', { exact: true }).waitFor();
  assert.equal(await page.getByText(/admin key/i).count(), 0, 'the card names only the master key');
  assert.equal(await page.getByLabel('Email', { exact: true }).isEnabled(), true);
  assert.equal(await page.getByText('You can create a user account later', { exact: false }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Where do I find it?' }).count(), 0);
});

test('CLI approval asks the person to confirm sign-in in the terminal', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const name = 'Terminal awaiting redemption';
  const started = await fetch(`${base}/control/v1/cli-sign-in/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, secret: randomBytes(32).toString('base64url') }),
  });
  assert.equal(started.status, 200);
  const { userCode, verificationUri } = await started.json();
  await page.goto(verificationUri);
  await page.getByRole('textbox', { name: 'Code from your terminal' }).fill(userCode);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('status').filter({ hasText: /^Request approved\. Return to your terminal to confirm that sign-in completed\.$/u }).waitFor();

  const tokens = await page.request.get(`${base}/control/v1/management-keys?owner=self&status=active`);
  assert.equal(tokens.status(), 200);
  assert.equal((await tokens.json()).data.some((token) => token.name === name), false, 'browser approval alone does not issue a token');
});

test('a second person\'s quick start is their own: the master key\'s key and a request served for someone else do not finish it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  // A served request the Owner may read, made with the master key's quick-start key: someone else's progress.
  const masterKeys = await (await page.request.get(`${base}/control/v1/inference-keys?tag=quick-start&limit=10`, { headers: { authorization: `Bearer ${key}` } })).json();
  assert.ok(masterKeys.data.length > 0, 'the master key went through its quick start earlier');
  const otherRow = { id: 'span-other', trajectoryId: 'trace-other', kind: 'provider_call', status: 'ok', keyId: masterKeys.data[0].id, provider: 'fixture', model: 'fixture-model', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), inputTokens: 8, outputTokens: 270, totalTokens: 278, costUsd: 0.001, costReported: true, usageReported: true };
  await page.route('**/observability/v1/calls?*', (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    const data = [otherRow].filter((row) => query.keyId === undefined || row.keyId === query.keyId);
    return route.fulfill({ json: { object: 'list', data, directory: { keys: {}, users: {}, workspaces: {} }, page: { next: null, hasMore: false, limit: Number(query.limit) } } });
  });
  const lookup = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/control/v1/inference-keys' && new URL(reply.url()).searchParams.get('tag') === 'quick-start');
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const card = page.locator('section.quick-start');
  await (await lookup).finished();
  // The provider step is the gateway's, the same for everyone, whatever it says here: wait until it is read.
  await page.waitForFunction(() => {
    const step = document.querySelector('section.quick-start li.checklist-step');
    return step !== null && !step.textContent.includes('Reading which providers');
  });
  await page.waitForTimeout(300);
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  const steps = await card.locator('li.checklist-step').evaluateAll((items) => items.map((item) => item.classList.contains('done')));
  assert.deepEqual(steps.slice(1), [false, false], 'neither the request nor the trace step is theirs yet');
  await card.getByRole('button', { name: 'Create API key' }).waitFor();
  await card.getByText('Once a request is served, its tokens, cost and trace appear here.').waitFor();
  assert.doesNotMatch(await card.innerText(), /278 tokens|You're set up/);
});

test('Home introduces what the gateway does, and its routing card opens Models filtered to the routers', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const features = page.locator('.home-features .home-card');
  assert.deepEqual((await features.locator('h3').allTextContents()).map((text) => text.replace(' (opens in a new tab)', '').trim()), ['One API for every provider', 'Benchmark-based routing', 'Observability', 'Cost management', 'Users & access', 'Workspaces & keys']);
  const guideLinks = await features.evaluateAll((cards) => cards.map((card) => [card.querySelector('h3 a')?.getAttribute('href'), card.querySelector(':scope > .docs-context-link')?.getAttribute('href')]));
  assert.ok(guideLinks.every(([title, guide]) => typeof title === 'string' && title === guide), 'each guide title opens its guide');
  assert.equal(await page.getByRole('link', { name: 'Tokedex home', exact: true }).getAttribute('href'), '/');
  assert.equal(await page.getByRole('link', { name: 'Artificial Analysis — router home', exact: true }).getAttribute('href'), '/');
  // Each leads into the workspace chosen, the Default one, once it is chosen.
  await page.locator('#home-feature-cost a[href="/spend/?ws=ws_default"]').waitFor();
  assert.deepEqual(
    await page.locator('#home-feature-cost .home-card-links a').evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
    ['/spend/?ws=ws_default', '/pricing/?ws=ws_default', '/alerts/?ws=ws_default'],
  );
  // The cards' Guide links hold hidden "opens in a new tab" text: below the fold, it must not stretch the window past the page's own scrolling pane.
  await page.setViewportSize({ width: 1024, height: 640 });
  const pageScroll = await page.evaluate(() => {
    const below = [...document.querySelectorAll('.home-features .docs-sr-only')].some((text) => text.getBoundingClientRect().top > innerHeight);
    return { below, overflow: document.scrollingElement.scrollHeight - document.scrollingElement.clientHeight };
  });
  assert.deepEqual(pageScroll, { below: true, overflow: 0 }, 'one scrollbar, the page pane\'s');
  await page.locator('#home-feature-routing').getByRole('link', { name: 'Open Routers', exact: true }).click();
  await page.locator('#routers-note').waitFor();
  assert.equal(await page.locator('#models-filter').inputValue(), ROUTER_PREFIX);
  assert.match(page.url(), /\/models\/\?q=/);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  const ids = await models.locator('tbody .models-name').allTextContents();
  assert.ok(ids.length > 0, 'the installed catalogue has routers');
  assert.ok(ids.every((id) => id.trim().startsWith(ROUTER_PREFIX)), JSON.stringify(ids));
  // Clearing the filter shows every model again, and the note goes with it.
  await page.locator('#models-filter').fill('');
  await page.locator('#routers-note').waitFor({ state: 'detached' });
  assert.ok((await models.locator('tbody tr').count()) > ids.length);
});

test('Home lists its areas two to a row on desktop and one on a phone, with invitations in the team entry', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const features = page.locator('.home-features .home-card');
  for (const [width, columns] of [[1440, 2], [1024, 2], [390, 1]]) {
    await page.setViewportSize({ width, height: 860 });
    // The shell animates the sidebar's width when it collapses on a phone.
    await page.locator('.app').evaluate(async (app) => {
      await Promise.all(app.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    });
    const cards = await features.evaluateAll((items) => items.map((item) => {
      const { x, y, width, height } = item.getBoundingClientRect();
      return { x, y, width, height };
    }));
    const rows = [];
    for (const card of cards) {
      const row = rows.find((items) => Math.abs(items[0].y - card.y) < 1);
      if (row) row.push(card);
      else rows.push([card]);
      assert.ok(card.x >= 0 && card.x + card.width <= width, `every card fits the ${width}px viewport`);
    }
    assert.deepEqual(rows.map((row) => row.length), Array(6 / columns).fill(columns), `complete rows at ${width}px`);
    for (const row of rows) {
      assert.ok(row.every((card) => Math.abs(card.width - row[0].width) < 1 && Math.abs(card.height - row[0].height) < 1), `cards align at ${width}px`);
    }
    const horizontalOverflow = await page.locator('.main').evaluate((pane) => pane.scrollWidth - pane.clientWidth);
    assert.equal(horizontalOverflow, 0, `the page needs no horizontal scrolling at ${width}px`);
  }

  // Opening the existing invitation flow remains one action away, even on a phone.
  let writes = 0;
  await page.route(`${base}/control/v1/**`, (route) => {
    if (route.request().method() !== 'GET') {
      writes += 1;
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  const team = page.getByRole('article', { name: 'Users & access' });
  await team.getByRole('button', { name: 'Invite teammate', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Invite teammate', exact: true });
  await drawer.waitFor();
  await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.equal(writes, 0, 'opening and cancelling the drawer does not create an invitation');
  assert.equal(await team.getByRole('button', { name: 'Invite teammate', exact: true }).isVisible(), true);
});

test('a master key among accounts goes straight to the dashboard, and is offered a new Owner only once none is live', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const banner = page.locator('.um-banner.warn').filter({ hasText: 'Using master key.' });
  await banner.waitFor();
  assert.equal(await banner.getByRole('button', { name: 'Create account' }).count(), 0, 'a live Owner exists, so there is nothing to recover');
  // The profile read as it is once the last Owner role lapsed, with other accounts still active.
  await page.route(`${base}/control/v1/profile`, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { kind: 'master', accountsExist: false, breakGlass: true } }) : route.continue(),
  );
  await page.reload();
  await banner.getByText('No account holds the Owner role any more', { exact: false }).waitFor();
  await banner.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('heading', { name: 'Create your account' }).waitFor();
  await page.getByRole('button', { name: 'Go to the dashboard' }).click();
  await banner.waitFor();
  await page.unroute(`${base}/control/v1/profile`);
});

test('a long account name stays accessible while its footer text truncates beside the theme toggle', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const name = 'Fatima Alexandria Montgomery-Wellington Owner';
  // Change only the name in the restored session, leaving the account and permissions intact.
  await page.route(`${base}/auth/v1/session`, async (route) => {
    const response = await route.fetch();
    const session = await response.json();
    assert.equal(session.principal.kind, 'user');
    await route.fulfill({ response, json: { ...session, principal: { ...session.principal, name } } });
  });
  await page.reload();
  const account = page.getByRole('button', { name: `Account: ${name}`, exact: true });
  await account.waitFor();
  await account.locator('.sb-account-detail').filter({ hasText: /^Owner$/ }).waitFor();
  assert.equal(await account.getAttribute('title'), `${name} — Signed in`, 'the full name, and the session state its badge shows, are available on hover');
  assert.deepEqual(await account.locator('.sb-account-name').evaluate((element) => ({
    text: element.textContent,
    clipped: element.scrollWidth > element.clientWidth,
    overflow: getComputedStyle(element).textOverflow,
  })), { text: name, clipped: true, overflow: 'ellipsis' });
  const theme = themeControl(page);
  const [accountBox, themeBox] = await Promise.all([account.boundingBox(), theme.boundingBox()]);
  assert.ok(accountBox.x + accountBox.width <= themeBox.x, 'the full account control stops before the theme button');
  await shot(page, 'um-05b-long-account-name');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await account.locator('.sb-account-details').waitFor({ state: 'hidden' });
  assert.equal(await account.isVisible(), true, 'the account keeps its accessible name when only its avatar is visible');
  assert.equal(await theme.isVisible(), true);
  const panel = await openAccount(page);
  await panel.getByRole('link', { name: 'Your account', exact: true }).click();
  await page.getByText(`Signed in as ${OWNER.name}.`).waitFor();
});

test('a new API key explains permitted models and custom access and never expires, with its limits and budget under Advanced', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.goto(`${base}/account/?tab=keys`);
  await page.getByRole('button', { name: 'Create a key' }).first().click();
  const drawer = page.getByRole('dialog', { name: 'Create an API key' });
  await drawer.getByLabel('Name', { exact: true }).fill('defaults-check');
  assert.equal(await drawer.getByRole('radio', { name: /^All permitted models/ }).isChecked(), true, 'no additional model restriction by default');
  await drawer.getByText('Includes reviewed models added later, within access limits. Custom models must be selected on this key or included in an inherited model list.', { exact: true }).waitFor();
  await shot(page, 'um-model-scope-custom-access');
  const advanced = drawer.locator('details.create-key-advanced');
  await advanced.getByText('Advanced · never expires · no request limit · no budget').waitFor();
  assert.equal(await advanced.evaluate((details) => details.open), false, 'the extra choices start closed');
  await advanced.locator('summary').click();
  await advanced.getByLabel('Requests a minute (optional)').fill('60');
  await advanced.getByLabel('Budget (optional) (USD)', { exact: true }).fill('25');
  await advanced.getByText('Advanced · never expires · 60 requests a minute · a budget of $25.00 a month').waitFor();
  const mint = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/inference-keys');
  const budget = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/budgets');
  await drawer.getByRole('button', { name: 'Create key' }).click();
  const sent = (await mint).postDataJSON();
  assert.deepEqual([sent.allowedModels, sent.expiresIn, sent.limits], [null, 'never', { rpm: 60 }]);
  const reveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await reveal.waitFor();
  const asked = (await budget).postDataJSON();
  assert.deepEqual([asked.target.kind, asked.window, asked.limit], ['key', 'month', '25.00']);
  assert.equal(await page.locator('.um-banner.warn').count(), 0, 'the budget was applied');
  await reveal.getByRole('button', { name: 'Copy key', exact: true }).click();
  await reveal.getByRole('button', { name: 'Done', exact: true }).click();
  await reveal.waitFor({ state: 'detached' });
  const keyRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'defaults-check', exact: true }) });
  await keyRow.getByRole('cell', { name: 'All permitted models', exact: true }).waitFor();
  await keyRow.getByRole('cell', { name: 'defaults-check', exact: true }).click();
  const detail = page.getByRole('dialog', { name: 'defaults-check', exact: true });
  await detail.getByText('All permitted models', { exact: true }).waitFor();
  await detail.getByText('Reviewed models within access limits, plus custom models included in an inherited model list.', { exact: true }).waitFor();
  await shot(page, 'um-key-detail-custom-access');
});

test('an access token asks the person to confirm it is them when the gateway wants a fresh sign-in, then retries once', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // The first mint is answered as a stale session would be; the retry is real.
  let refused = false;
  await page.route('**/control/v1/management-keys', async (route) => {
    if (!refused && route.request().method() === 'POST') {
      refused = true;
      return route.fulfill({ status: 403, json: { error: { message: 'confirm it is you', type: 'permission_error', code: 'reauthentication_required' } } });
    }
    return route.continue();
  });
  await page.goto(`${base}/account/?tab=tokens`);
  await page.getByRole('button', { name: 'Create access token' }).first().click();
  await page.getByRole('dialog', { name: 'Create an access token' }).getByRole('button', { name: 'Create key' }).click();
  const confirm = page.getByRole('dialog', { name: "Confirm it's you" });
  await confirm.waitFor();
  await shot(page, 'um-06-step-up');
  await confirm.getByLabel('Your password').fill(OWNER.password);
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  const reveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await reveal.waitFor();
  assert.match(await reveal.getByLabel('Your key').inputValue(), /^tokedex_mk_/);
  assert.equal(refused, true);
});

test('the playground makes its own key, holds it in memory only, and makes a new one after sign-in', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const mints = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys') mints.push(request.postDataJSON());
  });
  await page.goto(`${base}/playground/`);
  // No clicks: opening the Playground mints the session's key.
  await page.locator('.key-picker-summary').filter({ hasText: /This session's playground key · ends in/ }).waitFor();
  // Discovery now runs with that key: the list is what it may call.
  await page.getByText('Choices reflect public discovery for this API.').waitFor();
  assert.notEqual(await page.locator('#test-model').inputValue(), '', 'a model it can call is chosen');
  await shot(page, 'um-09-playground-key');
  assert.deepEqual(mints, [{ workspaceId: 'ws_default', ttlSeconds: 3600 }]);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.ok(!/tokedex_ik_/.test(stored), 'no key is stored');
  await signOut(page);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.goto(`${base}/playground/`);
  await page.locator('.key-picker-summary').filter({ hasText: /This session's playground key/ }).waitFor();
  assert.equal(mints.length, 2, 'the new session made its own key');
});

test('pricing overrides a catalogue price with the operator\'s own, and goes back to the catalogue', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.goto(`${base}/pricing/`);
  const table = page.getByRole('table', { name: 'Model prices' });
  await table.getByRole('columnheader', { name: 'Actions', exact: true }).waitFor();
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Model', 'Provider', 'Price from', 'Input', 'Cached input', 'Output', 'Actions']);
  // The table pages at 25 rows; search so the row is shown whatever the catalogue's size.
  await page.getByRole('searchbox', { name: 'Search Model prices' }).fill('gemini-3.5-flash-lite');
  const row = table.getByRole('row').filter({ hasText: 'gemini-3.5-flash-lite' }).filter({ hasText: 'google' }).first();
  await row.getByText('Catalogue').waitFor();
  const actions = row.getByRole('cell').last();
  assert.deepEqual(await actions.getByRole('button').allTextContents(), ['Mark as free', 'Set price']);
  await page.setViewportSize({ width: 390, height: 844 });
  const scroller = page.locator('#page-pricing .tbl-scroll');
  await page.waitForFunction((element) => element.scrollWidth > element.clientWidth, await scroller.elementHandle());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'only the table scrolls horizontally');
  await actions.getByRole('button', { name: 'Mark as free' }).click();
  await page.getByRole('alertdialog', { name: 'Mark gemini-3.5-flash-lite as free?' }).getByRole('button', { name: 'Mark as free' }).click();
  await row.getByText('Your price').waitFor();
  assert.equal(await row.getByRole('cell', { name: 'Free' }).count(), 3, 'input, cached input and output');
  await actions.getByRole('button', { name: 'Use the default' }).click();
  await row.getByText('Catalogue').waitFor();
});

test('a sidebar link clicked before the workspace list is read opens its page, never cancelled by the address naming the workspace', async ({ t }) => {
  const page = await openPage(t, browser, base);
  // Hold back the list the workspace scope settles on, and the Alerts page's code, so the click lands while both are on their way.
  await page.route((url) => url.pathname === '/control/v1/workspaces', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.route('**/_next/static/chunks/pages/alerts-*.js', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.locator('.sb-nav').getByText('Alerts', { exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/alerts/');
  await page.getByText('No unread alerts').waitFor();
  await page.waitForURL((url) => url.pathname === '/alerts/' && url.searchParams.get('ws') === 'ws_default');
});

test('an invite makes the install a team: the link is shown once, accepted from its fragment, and the new person can be offboarded', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  const drawer = page.getByRole('dialog', { name: 'Invite teammate' });
  await drawer.getByLabel('Their email (optional)').fill(INVITEE.email);
  await drawer.getByRole('button', { name: 'Create invite link' }).click();
  const link = await drawer.getByLabel('Invite link').inputValue();
  assert.match(link, /\/#invite=tokedex_iv_/);
  await drawer.getByRole('button', { name: 'Done' }).click();
  // The next invitation stays in the team card, and the pending invite makes the Workspaces page count each workspace's people without a reload.
  const team = page.getByRole('article', { name: 'Users & access' });
  await team.getByRole('button', { name: 'Invite teammate', exact: true }).waitFor();
  await team.getByRole('link', { name: 'Open Members', exact: true }).waitFor();
  await page.locator('.sb-nav').getByText('Workspaces', { exact: true }).click();
  await page.waitForURL('**/workspaces/**');
  await page.getByRole('table', { name: 'Workspaces' }).getByRole('columnheader', { name: 'People' }).waitFor({ timeout: 10_000 });

  const invitee = await openPage(t, browser, base);
  await invitee.goto(link);
  await invitee.getByRole('heading', { name: "You're invited" }).waitFor();
  assert.equal(new URL(invitee.url()).hash, '', 'the token leaves the address bar before anything is sent');
  await invitee.getByLabel('Your name').fill(INVITEE.name);
  // The rules are stated before anything is typed; a short password is counted, and a weak one is refused under its field, saying why.
  await invitee.getByText('At least 8 characters, and not a common password, your name or your email.', { exact: false }).waitFor();
  await invitee.getByLabel('Choose a password').fill('short');
  await invitee.getByText('5 of 8 characters', { exact: true }).waitFor();
  assert.equal(await invitee.getByRole('button', { name: 'Accept and sign in' }).isDisabled(), true);
  await invitee.getByLabel('Choose a password').fill('password1234');
  await invitee.getByRole('button', { name: 'Accept and sign in' }).click();
  await invitee.getByRole('alert').filter({ hasText: 'That password is one of the first that attackers try. A few unrelated words make a strong one.' }).waitFor();
  assert.equal(await invitee.getByLabel('Choose a password').getAttribute('aria-invalid'), 'true');
  await invitee.getByRole('button', { name: 'Show password' }).click();
  assert.equal(await invitee.getByLabel('Choose a password').getAttribute('type'), 'text', 'what was typed can be checked');
  await invitee.getByLabel('Choose a password').fill(INVITEE.password);
  await invitee.getByRole('button', { name: 'Accept and sign in' }).click();
  await invitee.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();

  // Two people: people administration appears, and usage groups by person.
  await page.goto(`${base}/usage/`);
  await page.locator('.groupby').getByRole('button', { name: 'Person', exact: true }).waitFor();
  await page.locator('.sb-nav').getByText('Members', { exact: true }).waitFor();
  await page.goto(`${base}/members/`);
  await page.getByRole('cell', { name: INVITEE.name }).click();
  const user = page.getByRole('dialog', { name: INVITEE.name });
  await user.getByRole('tab', { name: 'Danger zone' }).click();
  await user.getByRole('button', { name: 'Offboard…' }).click();
  const wizard = page.getByRole('dialog', { name: `Offboard ${INVITEE.name}` });
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByLabel(new RegExp(`Type ${INVITEE.email.replace('.', '\\.')} to offboard them`)).fill(INVITEE.email);
  await shot(page, 'um-07-offboard');
  await wizard.getByRole('button', { name: 'Offboard', exact: true }).click();
  await wizard.getByText(`${INVITEE.name} is offboarded.`).waitFor();
});

test('a sign-out everywhere, a reset link and a new password each say which keys keep working', async ({ t }) => {
  const person = { name: 'Rae Recovering', email: 'rae@example.test', password: 'walnut ferry copper sonnet', reset: 'plum anchor tundra whistle', changed: 'fennel harbour quartz mitten' };
  const owner = await openPage(t, browser, base);
  await signInWithPassword(owner, base, OWNER.email, OWNER.password);
  await owner.goto(`${base}/members/`);
  await owner.getByRole('button', { name: 'Invite teammate' }).first().click();
  const invite = owner.getByRole('dialog', { name: 'Invite teammate' });
  await invite.getByLabel('Their email (optional)').fill(person.email);
  // The role that lets them hold keys of their own, which a new invite starts on.
  assert.equal(await invite.getByRole('radio', { name: /^Developer/ }).isChecked(), true);
  await invite.getByRole('button', { name: 'Create invite link' }).click();
  const link = await invite.getByLabel('Invite link').inputValue();
  await invite.getByRole('button', { name: 'Done' }).click();

  const invited = await openPage(t, browser, base);
  await invited.goto(link);
  await invited.getByLabel('Your name').fill(person.name);
  await invited.getByLabel('Choose a password').fill(person.password);
  await invited.getByRole('button', { name: 'Accept and sign in' }).click();
  await invited.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await invited.goto(`${base}/account/?tab=keys`);
  await invited.getByRole('button', { name: 'Create a key' }).first().click();
  const creating = invited.getByRole('dialog', { name: 'Create an API key' });
  await creating.getByLabel('Name').fill('rae-app');
  await creating.getByRole('button', { name: 'Create key' }).click();
  await invited.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();

  // Asked before it happens, by whoever signs them out.
  await owner.goto(`${base}/members/`);
  await owner.getByRole('cell', { name: person.name }).click();
  const drawer = owner.getByRole('dialog', { name: person.name });
  await drawer.getByRole('tab', { name: 'Danger zone' }).click();
  await drawer.getByRole('button', { name: 'Sign out everywhere' }).click();
  const confirm = owner.getByRole('alertdialog', { name: `Sign ${person.name} out everywhere?` });
  await confirm.getByText('1 key they hold keeps working.', { exact: false }).waitFor();
  await shot(owner, 'um-sign-out-keys-working');
  const review = await confirm.getByRole('link', { name: 'Review their keys' }).getAttribute('href');
  // Their keys are in whichever workspace they were made, so the list opens on All workspaces.
  assert.match(review, /^\/api-keys\/\?ws=all&heldBy=usr_/);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  const resetLink = async () => {
    await owner.goto(`${base}/members/`);
    await owner.getByRole('cell', { name: person.name }).click();
    await drawer.getByRole('tab', { name: 'Danger zone' }).click();
    await drawer.getByRole('button', { name: 'Create reset link' }).click();
    return drawer.getByLabel('Reset link').inputValue();
  };
  const resetUrl = await resetLink();

  // The link goes to the list of every key, narrowed to what they hold.
  await owner.goto(`${base}${review}`);
  await owner.getByRole('cell', { name: 'rae-app', exact: true }).waitFor();

  // Told after a reset, once signed in.
  const useResetLink = async (url) => {
    const page = await openPage(t, browser, base);
    await page.goto(url);
    await page.getByRole('heading', { name: 'Set a new password' }).waitFor();
    await page.getByLabel('New password').fill(person.reset);
    await page.getByLabel('The same password again').fill(person.reset);
    await page.getByRole('button', { name: 'Set password and sign in' }).click();
    return page;
  };
  const signedOutLater = await useResetLink(resetUrl);
  const told = signedOutLater.locator('.um-banner', { hasText: 'Password set.' });
  await told.waitFor();

  // Told once: a later sign-in on the same page ended nothing.
  await signOut(signedOutLater);
  await signedOutLater.getByLabel('Email', { exact: true }).fill(person.email);
  await signedOutLater.getByLabel('Password', { exact: true }).fill(person.reset);
  await signedOutLater.getByRole('button', { name: 'Sign in', exact: true }).click();
  await signedOutLater.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  assert.equal(await told.count(), 0);

  const recovering = await useResetLink(await resetLink());
  const banner = recovering.locator('.um-banner', { hasText: 'Password set.' });
  await banner.getByText('Your other sessions and access tokens have ended.', { exact: false }).waitFor();
  await banner.getByText('1 key you hold keeps working.', { exact: false }).waitFor();
  await shot(recovering, 'um-reset-keys-working');
  assert.equal(await banner.getByRole('link', { name: 'Review your keys' }).getAttribute('href'), '/account/?tab=keys');
  await banner.getByRole('button', { name: 'Dismiss' }).click();
  await banner.waitFor({ state: 'detached' });

  // Told after changing it from the account. A wrong current password is said under its field, and the session it was sent from stays.
  await recovering.goto(`${base}/account/`);
  await recovering.getByLabel('Current password').fill('not the current one at all');
  await recovering.getByLabel('New password').fill(person.changed);
  await recovering.getByRole('button', { name: 'Change password' }).click();
  await recovering.getByRole('alert').filter({ hasText: 'That is not your current password' }).waitFor();
  assert.equal(await recovering.getByLabel('Current password').getAttribute('aria-invalid'), 'true');
  assert.equal(await recovering.getByText('Your session expired.', { exact: false }).count(), 0, 'a wrong current password is not a session ending');
  await recovering.getByLabel('Current password').fill(person.reset);
  await recovering.getByLabel('New password').fill(person.changed);
  await recovering.getByRole('button', { name: 'Change password' }).click();
  await recovering.getByText('Password changed. Other sessions and your access tokens have ended.').waitFor();
  await recovering.getByText('1 key you hold keeps working.', { exact: false }).waitFor();
  await shot(recovering, 'um-password-changed-keys-working');
});

test('a refused control request reads as "Your session expired", and signing in again keeps the page', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.goto(`${base}/members/`);
  await page.getByRole('cell', { name: OWNER.email, exact: true }).waitFor();
  await page.route('**/control/v1/users?*', (route) => route.fulfill({ status: 401, json: { error: { message: 'invalid control credential', type: 'authentication_error', code: 'invalid_credentials' } } }), { times: 1 });
  await page.getByLabel('Status', { exact: true }).selectOption({ label: 'Everyone' });
  await page.getByRole('alert').filter({ hasText: 'Your session expired.' }).waitFor();
  assert.equal(await page.getByRole('status', { name: 'Session status', exact: true }).textContent(), 'Session expired');
  await page.getByRole('link', { name: 'Sign in again.' }).click();
  const dialog = page.getByRole('dialog', { name: 'Your session expired' });
  const email = dialog.getByLabel('Email', { exact: true });
  const heading = dialog.getByRole('heading', { name: 'Your session expired' });
  await email.waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 860 });
    // The dialog opens by growing from 97% about its centre, and each box is
    // read at its own moment: wait for the dialog to come to rest first.
    await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
    const [frame, title, field] = await Promise.all([dialog.boundingBox(), heading.boundingBox(), email.boundingBox()]);
    assert.ok(frame && title && field, 'the dialog heading and email field are visible');
    const leftInset = field.x - frame.x;
    const rightInset = frame.x + frame.width - field.x - field.width;
    assert.ok(Math.abs(field.x - title.x) < 1, `the email field aligns with the heading at ${width}px`);
    assert.ok(Math.abs(leftInset - rightInset) < 1, `the email field has equal side insets at ${width}px`);
    await shot(page, `um-session-expired-${width}`);
  }
  await email.fill(OWNER.email);
  await dialog.getByLabel('Password', { exact: true }).fill(OWNER.password);
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).pathname, '/members/', 'the same person signing in again keeps the page');
  await page.getByRole('cell', { name: OWNER.email, exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Your session expired.' }).count(), 0);
  assert.equal(await page.getByRole('status', { name: 'Session status', exact: true }).textContent(), 'Signed in');
});

test('dark mode renders every page from the theme tokens, without a CSP violation', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await chooseTheme(page, 'Dark');
  for (const path of ['/', '/api-keys/', '/spend/', '/settings/', '/pricing/', '/account/', '/members/', '/workspaces/', '/usage/']) {
    await page.goto(new URL(path, base).href);
    await page.locator('.page').first().waitFor();
    const background = await page.locator('#app-root').evaluate((element) => getComputedStyle(element).backgroundColor);
    assert.equal(background, 'rgb(13, 11, 18)', `${path} is dark`);
  }
  await page.goto(`${base}/api-keys/`);
  await page.getByRole('cell', { name: 'Claude Code', exact: true }).click();
  // The drawer takes the key's name once it has read the key.
  await page.getByRole('dialog', { name: 'Claude Code' }).waitFor();
  await shot(page, 'um-08-dark-key');
});
