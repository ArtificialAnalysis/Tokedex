// The workspace pages in a real browser, opt-in like the other browser
// suites. Against a DISPOSABLE, FRESH gateway (it writes: an account, keys,
// workspaces, invites) it walks a self-hoster's first run, a second workspace
// they archive and find again, the project workspaces they add (and the
// models a Sandbox starts with, from a price list answered in place of the
// gateway's), switch between with the selector at the top of the sidebar,
// and whose spend they review, a teammate who reads one of them, workspace
// budgets the API set in windows the dashboard's own forms never choose, a
// key's own budget set, changed, reset and removed from its drawer, and the
// API keys page filtered to the keys outside a workspace's policy or about
// to expire. Model calls other than listing models are refused in the
// browser, so no provider is reached; every page records CSP violations and
// uncaught errors, and a test fails on any. The tests run in order and build
// on each other. The onboarding and team phases are Playwright projects of
// their own (workspaces-onboarding, workspaces-team in playwright.config.mjs),
// each on a fresh installation, with the Owner, Atlas and its first key seeded
// for the team.
//
//   TOKEDEX_TEST_SCREENSHOTS     a directory for screenshots, optional
//   TOKEDEX_TEST_CHROMIUM        a Chromium or Chrome binary, optional

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { test as playwrightTest } from './node-test-context.mjs';
import { chromium } from 'playwright';
import { SOLO_VOCABULARY_PATTERN, formatLocal, formatUtc, parseCatalogueModels } from '../dist/user-management/shared.js';
import { newWorkspaceBody, parseCreatedWorkspace } from '../dist/user-management/workspaces.js';
import { chooseTheme, createFirstOwner, detectUserManagement, openAccount, openPage, readableText, signInWithKey, signInWithPassword, soloVocabularyViolations, themeControl } from './user-management-harness.mjs';

// The phase's gateway, set once its project starts.
let base;
const key = process.env.TOKEDEX_TEST_MASTER_KEY;
if (!key) throw new Error('Set TOKEDEX_TEST_MASTER_KEY to its master key');
const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let phase;
let config;

const test = playwrightTest;
// Each phase's project runs the cases tagged for it.
const onboardingTest = (title, body) => test(title, { tag: '@onboarding' }, body);
const teamTest = (title, body) => test(title, { tag: '@team' }, body);
// The cases build on each other: after a failure the rest do not run.
playwrightTest.describe.configure({ mode: 'serial' });
playwrightTest.beforeEach(() => playwrightTest.skip(config === null, 'the gateway has no user management'));

const OWNER = { name: 'Fatima', email: 'fatima@home-lab.example', password: 'saffron lantern harbour kettle' };
const TEAMMATE = { name: 'Jo Reviewer', email: 'jo@home-lab.example', password: 'copper meadow violin orbit' };
const DEVELOPER = { name: 'Sam Builder', email: 'sam@home-lab.example', password: 'pebble orchard lantern quiet' };
const ATLAS_FORM = { name: 'Atlas', purpose: 'project', monthlyBudget: '10', maxKeyLifetimeDays: '90' };

/** The Spend report's CSV columns, as the gateway writes them. */
const SPEND_CSV_HEADER = 'period,name,workspace_id,workspace_slug,workspace_name,key_id,key_name,key_kind,person,held_by,model,calls,unpriced_calls,estimated_calls,input_tokens,cached_input_tokens,output_tokens,cost_usd,previous_cost_usd';

let browser;
// eslint-disable-next-line no-empty-pattern -- Playwright hooks take their fixtures destructured.
playwrightTest.beforeAll(async ({}, testInfo) => {
  phase = testInfo.project.name === 'workspaces-team' ? 'team' : 'onboarding';
  base = process.env[`TOKEDEX_TEST_URL_${testInfo.project.name.toUpperCase().replaceAll('-', '_')}`];
  if (!base) throw new Error(`the ${testInfo.project.name} gateway is not up: run this suite with Playwright (playwright.config.mjs), which starts it`);
  config = await detectUserManagement(base);
  if (config === null) return;
  browser = await chromium.launch({ executablePath: process.env.TOKEDEX_TEST_CHROMIUM });
  if (phase === 'team') await seedTeamWorkspace();
});
playwrightTest.afterAll(async () => {
  await browser?.close();
});

async function seedTeamWorkspace() {
  assert.equal(config.firstRun, true, 'the team phase needs a fresh installation');
  await createFirstOwner(browser, base, key, OWNER);

  // Match the first two model choices in the onboarding form. The workspace
  // API supplies the same first-key request the form would submit.
  const catalogue = parseCatalogueModels(await control('GET', '/control/v1/catalogue/models'));
  const models = catalogue.slice(0, 2).map((model) => model.id);
  assert.equal(models.length, 2, 'the catalogue has two models to choose');
  const { firstKey } = parseCreatedWorkspace(await control('POST', '/control/v1/workspaces', newWorkspaceBody({ ...ATLAS_FORM, models })));
  assert.ok(firstKey, 'Atlas offers a first key');
  await control('POST', firstKey.path, firstKey.body);
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true, animations: 'disabled' });
}

/** Every banned word in what is on screen now, drawers and dialogs included. */
async function bannedOnScreen(page, where) {
  const text = await readableText(page);
  return [...text.matchAll(new RegExp(SOLO_VOCABULARY_PATTERN.source, 'gi'))].map((match) => `${where}: "${match[0]}" in …${text.slice(Math.max(0, match.index - 40), match.index + 40).replace(/\s+/g, ' ')}…`);
}

/**
 * A page of the selected workspace, or of the Organization, once the
 * workspace it shows is chosen and named in the address; the page's root.
 */
async function openAt(page, path) {
  await page.goto(new URL(path, base).href);
  const root = page.locator(`#page-${new URL(path, base).pathname.split('/').filter(Boolean)[0]}`);
  await root.waitFor();
  await page.waitForURL((url) => url.searchParams.has('ws'));
  return root;
}

/** The workspace selector at the top of the sidebar. */
function selector(page) {
  return page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / });
}

/** A choice in the selector's open menu, by the workspace's name. */
function menuChoice(page, name) {
  return page.getByRole('menu', { name: 'Choose a workspace' }).getByRole('menuitemradio').filter({ has: page.locator('.scope-item-name').getByText(name, { exact: true }) });
}

/** Choose a workspace, or All workspaces, from the selector's menu. */
async function choose(page, name) {
  await selector(page).click();
  await menuChoice(page, name).click();
  await page.getByRole('menu', { name: 'Choose a workspace' }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: `Workspace: ${name}`, exact: true }).waitFor();
}

/** A workspace's id, as the control API names it. */
async function workspaceId(name) {
  const found = (await control('GET', '/control/v1/workspaces')).data.find((workspace) => workspace.name === name);
  assert.ok(found !== undefined, `${name} is a workspace`);
  return found.id;
}

/** A frame later: a resized viewport's styles apply on the next frame, not when the resize returns. */
async function nextFrame(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/**
 * A phone's viewport, with motion reduced so the sidebar's 200ms slide to its
 * rail is over before anything is measured; `desktop` puts back the default
 * viewport (motion stays reduced for the rest of that page).
 */
async function phone(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await nextFrame(page);
}

async function desktop(page) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await nextFrame(page);
}

/**
 * Whether every locator sits on one line: their vertical middles within 2px.
 * All are measured in one frame, and only once two frames apart agree, so
 * content still rendering above them can't shift one measurement and not
 * another.
 */
async function oneLine(...locators) {
  const handles = await Promise.all(locators.map((locator) => locator.elementHandle()));
  const page = locators[0].page();
  const measure = () => page.evaluate((elements) => elements.map((element) => {
    const box = element.getBoundingClientRect();
    return Math.round(box.top + box.height / 2);
  }), handles);
  let middles = await measure();
  // A layout still moving after 30 double frames is measured as it stands.
  for (let frames = 0; frames < 30; frames += 1) {
    await nextFrame(page);
    const next = await measure();
    const settled = next.every((value, index) => value === middles[index]);
    middles = next;
    if (settled) break;
  }
  return Math.max(...middles) - Math.min(...middles) <= 2;
}

/** The labels of the Spend report's grouping chips, in order. */
async function groupings(page) {
  return page.getByRole('group', { name: 'Group by' }).getByRole('button').allInnerTexts();
}

/**
 * A month of spend, answered in place of the gateway's ledger (a fresh one
 * has spent nothing, since no model is called): Atlas, Default and a
 * workspace archived since, two keys and two models, each grouping adding up
 * to the same $10.00 with a row for what no line names.
 */
function spendReply(url, atlasId) {
  const groupBy = url.searchParams.get('groupBy') ?? 'workspace';
  const keyId = url.searchParams.get('keyId');
  const period = url.searchParams.get('period') ?? new Date().toISOString().slice(0, 7);
  const days = ['01', '02', '03'].map((day) => `${period}-${day}`);
  const row = (fields) => ({
    kind: 'line', workspaceId: null, workspaceSlug: null, workspaceName: null, keyId: null, keyName: null, keyKind: null, userId: null, person: null, heldBy: null, model: null,
    calls: 0, unpricedCalls: 0, estimatedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, previousCostUsd: null, ...fields,
    daily: [fields.costUsd, '0.000000', '0.000000'],
  });
  const lines = {
    workspace: [
      row({ group: atlasId, name: 'Atlas', workspaceId: atlasId, workspaceSlug: 'atlas', workspaceName: 'Atlas', calls: 60, costUsd: '6.000000', previousCostUsd: '4.000000' }),
      row({ group: 'ws_default', name: 'Default', workspaceId: 'ws_default', workspaceSlug: 'default', workspaceName: 'Default', calls: 30, costUsd: '3.000000' }),
      row({ group: 'ws_archived', name: 'Old project', workspaceId: 'ws_archived', workspaceSlug: 'old-project', workspaceName: 'Old project', calls: 5, costUsd: '0.500000' }),
      row({ group: 'other', kind: 'other', name: 'Outside workspaces', calls: 5, costUsd: '0.500000' }),
    ],
    key: [
      row({ group: 'key_cc', name: 'claude-code', workspaceId: 'ws_default', workspaceName: 'Default', keyId: 'key_cc', keyName: 'claude-code', keyKind: 'personal', calls: 70, costUsd: '7.000000' }),
      row({ group: 'key_atlas', name: 'Atlas app', workspaceId: atlasId, workspaceName: 'Atlas', keyId: 'key_atlas', keyName: 'Atlas app', keyKind: 'workspace', calls: 20, costUsd: '2.000000' }),
      row({ group: 'other', kind: 'other', name: 'Other keys', calls: 10, costUsd: '1.000000' }),
    ],
    // A model's row does not say which of its calls were unpriced or estimated: the total does.
    model: [
      row({ group: 'anthropic/claude-sonnet-4-5', name: 'anthropic/claude-sonnet-4-5', model: 'anthropic/claude-sonnet-4-5', calls: 50, unpricedCalls: null, estimatedCalls: null, inputTokens: 120000, cachedInputTokens: 90000, outputTokens: 8000, costUsd: '8.000000', ...(keyId === null ? {} : { keyId, keyName: 'claude-code' }) }),
      row({ group: 'openai/gpt-5-mini', name: 'openai/gpt-5-mini', model: 'openai/gpt-5-mini', calls: 40, unpricedCalls: null, estimatedCalls: null, inputTokens: 30000, outputTokens: 2000, costUsd: '2.000000', ...(keyId === null ? {} : { keyId, keyName: 'claude-code' }) }),
    ],
  };
  return {
    object: 'spend_report',
    period,
    current: true,
    groupBy,
    keyId,
    days,
    compare: { period: '2000-09', from: '2000-09-01T00:00:00.000Z', to: '2000-09-04T00:00:00.000Z', likeForLike: true },
    data: lines[groupBy] ?? lines.key,
    total: row({ group: 'total', kind: 'total', name: 'Total', calls: 100, unpricedCalls: 4, estimatedCalls: 2, costUsd: '10.000000', previousCostUsd: '8.000000' }),
    projectedCostUsd: '40.00',
    coverage: { calls: 100, pricedCalls: 96, unpricedCalls: 4, estimatedCalls: 2 },
  };
}

// ── A self-hoster: a fresh install ─────────────────────────────────────────

onboardingTest('the grouped sidebar keeps navigation and footer actions accessible at every width and height', async ({ t }) => {
  const page = await openPage(t, browser, base, { colorScheme: 'light' });
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const themeButton = themeControl(page);
  const account = page.getByRole('button', { name: 'Account: Master key' });
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  // The selected workspace's pages under its name, then what every workspace shares, then the organisation's.
  const expectedGroups = {
    Default: ['Observability', 'Usage', 'Spend & budgets', 'API keys', 'Playground', 'Alerts', 'Settings'],
    Gateway: ['Providers', 'Models & Routing', 'Pricing'],
    Organization: ['Workspaces', 'Members', 'Audit log'],
  };
  await page.getByRole('button', { name: 'Workspace: Default', exact: true }).waitFor();
  await navigation.getByRole('group', { name: 'Default', exact: true }).waitFor();
  assert.deepEqual(await navigation.getByRole('heading').allTextContents(), Object.keys(expectedGroups));
  for (const [name, labels] of Object.entries(expectedGroups)) {
    const group = navigation.getByRole('group', { name, exact: true });
    assert.deepEqual(await group.getByRole('link').allTextContents(), labels, `${name} contains its related destinations`);
  }
  assert.equal(await page.locator('.sb-nav-note').count(), 0, 'a heading and its links, with no line under the heading');
  assert.equal(await navigation.getByRole('link').first().getAttribute('aria-label'), 'Home');
  assert.equal(await navigation.getByRole('link', { name: 'Home', exact: true }).getAttribute('aria-current'), 'page');
  assert.equal(await navigation.locator('[aria-current="page"]').count(), 1, 'only the current page is announced');
  async function themeIs(theme, preference) {
    await page.locator(`#app-root.theme-${theme}`).waitFor();
    const next = { Light: 'Dark', Dark: 'System', System: 'Light' }[preference];
    const label = `Theme: ${preference}. Switch to ${next}`;
    assert.equal(await themeButton.getAttribute('title'), label);
    assert.equal(await themeButton.getAttribute('aria-label'), label);
    assert.equal(await themeButton.getAttribute('aria-haspopup'), null);
    assert.equal(await themeButton.getAttribute('aria-expanded'), null);
    assert.equal(await page.getByRole('menu', { name: 'Choose a theme' }).count(), 0);
    await page.locator('.scope-name').waitFor({ state: 'attached' });
    assert.deepEqual(await page.evaluate(() => {
      const selectors = {
        body: 'body', navigation: '.sb-link', brand: '.sb-brand-name',
        account: '.sb-account', accountDetail: '.sb-account-detail', workspace: '.scope-name',
      };
      return Object.fromEntries(Object.entries(selectors).map(([name, selector]) =>
        [name, getComputedStyle(document.querySelector(selector)).fontSize]));
    }), { body: '14px', navigation: '14px', brand: '20px', account: '14px', accountDetail: '13px', workspace: '14px' }, 'shared text stays readable across themes and viewport sizes');
  }
  await themeIs('light', 'System');
  const monitor = await themeButton.locator('path').getAttribute('d');
  await page.emulateMedia({ colorScheme: 'dark' });
  await themeIs('dark', 'System');
  assert.equal(await themeButton.locator('path').getAttribute('d'), monitor, 'System keeps its monitor icon as the OS appearance changes');
  await themeButton.click();
  await themeIs('light', 'Light');
  const sun = await themeButton.locator('path').getAttribute('d');
  assert.notEqual(sun, monitor);
  await page.reload();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await themeIs('light', 'Light');
  await account.focus();
  await page.keyboard.press('Tab');
  assert.equal(await themeButton.evaluate((element) => element === document.activeElement), true, 'the theme button follows the account in keyboard order');
  await page.keyboard.press('Space');
  await themeIs('dark', 'Dark');
  const moon = await themeButton.locator('path').getAttribute('d');
  assert.notEqual(moon, sun);
  assert.notEqual(moon, monitor);
  assert.equal(await themeButton.evaluate((element) => element === document.activeElement), true, 'cycling keeps focus on the theme button');
  await page.emulateMedia({ colorScheme: 'light' });
  await themeIs('dark', 'Dark');
  await page.keyboard.press('Enter');
  await themeIs('light', 'System');
  assert.equal(await themeButton.locator('path').getAttribute('d'), monitor);
  assert.equal(await page.evaluate(() => localStorage.getItem('tokedex-theme')), 'system');
  await page.reload();
  await themeIs('light', 'System');
  await page.emulateMedia({ colorScheme: 'dark' });
  await themeIs('dark', 'System');
  await page.emulateMedia({ colorScheme: 'light' });
  await themeIs('light', 'System');

  async function controlsFit(sidebarAction) {
    const sidebar = await page.locator('.sb').boundingBox();
    const viewport = page.viewportSize();
    const status = page.getByRole('status', { name: 'Session status', exact: true });
    assert.match(await status.ariaSnapshot(), /Signed in/, 'the session state stays accessible at every sidebar size');
    assert.equal(await status.getAttribute('title'), 'Signed in');
    assert.notEqual(await status.evaluate((element) => getComputedStyle(element).cursor), 'pointer', 'status does not suggest a clickable control');
    const controls = [
      ['account', account],
      ['theme', themeButton],
      ...(sidebarAction ? [[sidebarAction, page.locator('.sb-brand').getByRole('button', { name: sidebarAction })]] : []),
    ];
    const boxes = [];
    for (const [name, control] of controls) {
      const box = await control.boundingBox();
      assert.ok(box && box.width >= 32 && box.height >= 32, `${name} keeps a usable click target`);
      assert.ok(box.x >= sidebar.x && box.x + box.width <= sidebar.x + sidebar.width, `${name} fits within the sidebar`);
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${name} fits within the viewport`);
      assert.equal(await control.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight), true, `${name} content fits its control`);
      for (const [otherName, other] of boxes) {
        const overlap = box.x < other.x + other.width && box.x + box.width > other.x && box.y < other.y + other.height && box.y + box.height > other.y;
        assert.equal(overlap, false, `${name} does not overlap ${otherName}`);
      }
      boxes.push([name, box]);
    }
    const brand = page.locator('.sb-brand-name');
    if (await brand.isVisible()) {
      const brandBox = await brand.boundingBox();
      const collapseBox = await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).boundingBox();
      assert.ok(brandBox.x >= sidebar.x && brandBox.x + brandBox.width <= collapseBox.x, 'the larger wordmark fits beside its collapse control');
    }
    assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).isVisible(), false, 'sign out is hidden until the account opens');
    assert.equal(await page.locator('.sb-footer').getByRole('button').count(), 2, 'the resting footer offers only account and theme');
    for (const preference of ['Light', 'Dark', 'System']) {
      await themeButton.click();
      await themeIs(preference === 'Dark' ? 'dark' : 'light', preference);
    }
    assert.equal(await page.locator('.sb-footer').getByRole('button', { name: /^(Expand|Collapse) sidebar$/ }).count(), 0, 'the collapse control stays out of the footer');
    if (!sidebarAction) assert.equal(await page.getByRole('button', { name: /^(Expand|Collapse) sidebar$/ }).isVisible(), false, 'the narrow sidebar has no collapse control');
    for (const label of ['Home', ...Object.values(expectedGroups).flat()]) {
      const link = navigation.getByRole('link', { name: label, exact: true });
      assert.equal(await link.count(), 1, `${label} keeps an accessible name when its visible label is hidden`);
      const box = await link.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${label} has a usable target`);
      assert.ok(box.x >= sidebar.x && box.x + box.width <= sidebar.x + sidebar.width, `${label} fits within the sidebar`);
    }
  }

  async function accountMenuFits(name) {
    const panel = await openAccount(page);
    const box = await panel.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the account disclosure fits the viewport horizontally');
    assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, 'the account disclosure fits the viewport vertically');
    for (const action of [panel.getByRole('link', { name: 'Your account', exact: true }), panel.getByRole('button', { name: 'Sign out', exact: true })]) {
      assert.equal(await action.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.scrollWidth <= element.clientWidth && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), true, 'the account action is fully readable and not clipped by the sidebar');
    }
    await shot(page, name);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
  }

  await controlsFit('Collapse sidebar');
  assert.equal(await oneLine(account, themeButton), true, 'account and theme button share the desktop footer row');
  const sidebarBox = await page.locator('.sb').boundingBox();
  const themeBox = await themeButton.boundingBox();
  assert.ok(themeBox.x + themeBox.width >= sidebarBox.x + sidebarBox.width - 16, 'the theme button stays at the right edge of the expanded sidebar');
  assert.ok((await page.locator('.sb-footer').boundingBox()).height <= 76, 'the desktop footer fits the readable two-line account row and vertical padding');
  await shot(page, 'self-host-00-sidebar-desktop');
  await accountMenuFits('self-host-00-account-desktop');
  await phone(page);
  await controlsFit();
  await shot(page, 'self-host-00-sidebar-phone');
  await accountMenuFits('self-host-00-account-phone');
  await page.setViewportSize({ width: 880, height: 860 });
  await nextFrame(page);
  await controlsFit();
  await shot(page, 'self-host-00b-sidebar-tablet');
  await accountMenuFits('self-host-00b-account-tablet');
  await desktop(page);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await nextFrame(page);
  await controlsFit('Expand sidebar');
  await shot(page, 'self-host-00c-sidebar-collapsed');
  await accountMenuFits('self-host-00c-account-collapsed');

  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await page.setViewportSize({ width: 1280, height: 420 });
  await nextFrame(page);
  await controlsFit('Collapse sidebar');
  const scroll = page.locator('.sb-scroll');
  assert.equal(await scroll.getByRole('navigation', { name: 'Main navigation' }).count(), 1, 'the shared scroller contains the entire Main navigation');
  assert.deepEqual(await scroll.getByRole('navigation', { name: 'Main navigation' }).getByRole('link').allTextContents(), ['Home', ...Object.values(expectedGroups).flat()], 'every grouped navigation link is inside the shared scroller');
  assert.equal(await scroll.evaluate((element) => element.scrollHeight > element.clientHeight), true, 'the grouped navigation scrolls in a short viewport');
  const footerBefore = await page.locator('.sb-footer').boundingBox();
  const lastLink = navigation.getByRole('link').last();
  assert.equal(await lastLink.getAttribute('aria-label'), 'Audit log');
  assert.equal(new URL(await lastLink.getAttribute('href'), base).pathname, '/events/');
  await lastLink.scrollIntoViewIfNeeded();
  await lastLink.focus();
  assert.equal(await lastLink.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element === document.activeElement && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), true, 'the last destination is visible and keyboard reachable after scrolling');
  assert.equal(await scroll.evaluate((element) => element.scrollTop > 0), true, 'the shared navigation area owns the scroll');
  assert.deepEqual(await page.locator('.sb-footer').boundingBox(), footerBefore, 'navigation scrolling leaves account and theme in place');
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'navigation does not scroll the page shell');
  await lastLink.click();
  await page.waitForURL((url) => url.pathname === '/events/');
  await page.getByRole('heading', { name: 'Audit log', exact: true }).waitFor();
  assert.equal(await navigation.getByRole('link', { name: 'Audit log', exact: true }).getAttribute('aria-current'), 'page', 'clicking the last destination selects its page');
  assert.deepEqual(await page.locator('.sb-footer').boundingBox(), footerBefore, 'destination navigation leaves account and theme anchored');
  assert.equal(await page.evaluate(() => window.scrollY), 0, 'destination navigation does not scroll the page shell');
  await controlsFit('Collapse sidebar');
  await shot(page, 'self-host-00d-sidebar-short');
});

onboardingTest('the first account lands on the Default workspace with a first-key hero, and no page, drawer or Spend report reads an organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  // The master key is not a person, so the Coding agent template is closed to it, and says why beside it, with the way forward.
  await openAt(page, '/api-keys/');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const keyDrawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  const codingAgent = keyDrawer.getByRole('radio', { name: /^Coding agent/ });
  await codingAgent.waitFor();
  assert.equal(await codingAgent.isDisabled(), true);
  assert.equal(await keyDrawer.getByRole('radio', { name: /^Production service/ }).isChecked(), true, 'the master key starts from a workspace key');
  await keyDrawer.getByText('Needs your own account: the master key isn’t a person.').waitFor();
  await keyDrawer.getByRole('button', { name: 'Create account', exact: true }).click();
  await keyDrawer.getByText('Step 1 of 2: Create your own account.').waitFor();
  await keyDrawer.getByRole('button', { name: 'Back' }).click();
  await codingAgent.waitFor();
  await keyDrawer.getByRole('button', { name: 'Cancel' }).click();
  await keyDrawer.waitFor({ state: 'detached' });
  await page.goto(base);
  // Inviting someone before anyone has an account makes the master key's own account first, the Owner, and goes straight on to the invite.
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  const first = page.getByRole('dialog', { name: 'Invite teammate' });
  await first.getByText('Step 1 of 2: Create your own account.').waitFor();
  await first.getByLabel('Name', { exact: true }).fill(OWNER.name);
  await first.getByLabel('Email', { exact: true }).fill(OWNER.email);
  await first.getByLabel('Password', { exact: true }).fill(OWNER.password);
  await first.getByRole('button', { name: 'Create account and continue' }).click();
  await first.getByLabel('Their email (optional)').waitFor();
  await first.getByText('Step 2 of 2: Invite your teammate. Your account is ready.', { exact: false }).waitFor();
  await page.getByRole('button', { name: `Account: ${OWNER.name}` }).waitFor();
  await first.getByRole('button', { name: 'Cancel' }).click();
  await first.waitFor({ state: 'detached' });
  // Keys live in workspaces, from the first run: the Default workspace is the one chosen, and its API keys are a page of it.
  await page.locator('.sb-nav').getByText('Workspaces', { exact: true }).waitFor();
  await page.locator('.sb-nav').getByText('API keys', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Workspace: Default', exact: true }).waitFor();
  const keysPage = await openAt(page, '/api-keys/');
  assert.equal(new URL(page.url()).searchParams.get('ws'), 'ws_default', 'the address names the workspace chosen for it');
  await page.getByRole('heading', { name: 'Create your first API key' }).waitFor();
  // The API keys open first, a tab beside the admin keys: no click reaches them.
  const tabs = keysPage.getByRole('tablist').getByRole('tab');
  assert.deepEqual(await tabs.allInnerTexts(), ['API keys', 'Admin keys']);
  assert.equal(await keysPage.getByRole('tab', { name: 'API keys', exact: true }).getAttribute('aria-selected'), 'true');
  // The hero is the way in to a first key: the table under it says where keys appear, with nothing to find yet.
  // The empty table names its message as its description, so a reader who lands on the table hears it.
  const keysTable = page.getByRole('table', { name: 'Keys in Default' });
  await keysTable.waitFor();
  // Read once the list has loaded: the hero's own preview may still be in flight beside it.
  const keysDescription = page.locator(`[id="${await keysTable.getAttribute('aria-describedby')}"]`);
  await keysDescription.filter({ hasNotText: 'Loading…' }).waitFor();
  assert.match(await keysDescription.innerText(), /^No keys in Default yet\s+Keys appear here once one is created\.$/);
  assert.equal(await page.getByRole('button', { name: 'Create key', exact: true }).count(), 1);
  assert.equal(await page.getByLabel('Paste a key to find it').count(), 0);
  await shot(page, 'self-host-01-solo-home');
  const found = [...(await soloVocabularyViolations(page, base))];
  // The drawers and pages a solo owner opens, too.
  await openAt(page, '/workspaces/');
  await page.getByRole('button', { name: 'New workspace' }).click();
  // Alone or not, the form asks what the workspace is for, a project to begin with.
  const purposes = page.getByRole('dialog', { name: 'New workspace' }).getByRole('group', { name: 'What it is for' }).getByRole('radio');
  assert.equal(await purposes.count(), 5);
  assert.equal(await page.getByRole('dialog', { name: 'New workspace' }).getByRole('radio', { name: /^Project/ }).isChecked(), true);
  found.push(...(await bannedOnScreen(page, 'New workspace')));
  await page.getByRole('dialog', { name: 'New workspace' }).getByRole('button', { name: 'Cancel' }).click();
  // Every workspace at once: Settings shows the defaults every key is held to.
  await openAt(page, '/settings/?ws=all');
  await page.getByRole('button', { name: 'Workspace: All workspaces', exact: true }).waitFor();
  await page.locator('.sb-nav').getByRole('link', { name: 'Settings', exact: true }).waitFor();
  const defaults = page.getByRole('region', { name: 'Key defaults & limits' });
  await defaults.waitFor();
  found.push(...(await bannedOnScreen(page, 'Key defaults & limits')));
  // Save waits for a change: an untouched form has nothing to save.
  const save = defaults.getByRole('button', { name: 'Save', exact: true });
  assert.equal(await save.isDisabled(), true);
  await defaults.getByLabel('Requests a minute per key').fill('60');
  assert.equal(await save.isDisabled(), false);
  await defaults.getByLabel('Requests a minute per key').fill('');
  assert.equal(await save.isDisabled(), true);
  // One workspace: the Spend report groups by key and by model, and opens on this month.
  await openAt(page, '/spend/?ws=ws_default');
  await page.getByRole('group', { name: 'Group by' }).waitFor();
  assert.deepEqual(await groupings(page), ['Key', 'Model']);
  assert.match(await page.getByLabel('Month', { exact: true }).evaluate((select) => select.selectedOptions[0]?.textContent ?? ''), /\(to date\)$/);
  await page.getByText(/^No spend in .+ yet$/).waitFor();
  await shot(page, 'self-host-01b-solo-spend');
  found.push(...(await bannedOnScreen(page, 'Spend & budgets')));
  // A tab is a link: it opens from the address, and API keys, the first, needs none.
  await openAt(page, '/api-keys/?ws=ws_default&tab=admin');
  await page.getByRole('tab', { name: 'Admin keys', exact: true, selected: true }).waitFor();
  await page.getByRole('heading', { name: 'Admin keys of Default', exact: true }).waitFor();
  found.push(...(await bannedOnScreen(page, 'Admin keys')));
  await page.getByRole('tab', { name: 'API keys', exact: true }).click();
  await page.getByRole('tab', { name: 'API keys', exact: true, selected: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('tab'), false);
  await page.goto(base);
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  await page.getByRole('dialog', { name: 'Invite teammate' }).waitFor();
  // Nothing to set up first: the invitee joins the Default workspace, as a developer.
  await page.getByRole('dialog', { name: 'Invite teammate' }).getByText("They join Default, the workspace every install has, so there's nothing to set up first.", { exact: false }).waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Invite teammate' }).getByRole('radio', { name: /^Developer/ }).isChecked(), true);
  found.push(...(await bannedOnScreen(page, 'Invite teammate')));
  assert.deepEqual(found, []);
});

onboardingTest('the sidebar omits empty sections when a person can read only some pages or Home alone', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // Keep the real session and change only the permissions returned to this browser, all held in the Default workspace.
  // Audit and workspace permissions held in one workspace must not expose install-wide lists.
  let permissions = ['usage.read', 'inference_keys.read', 'traces.read', 'audit.read', 'workspaces.read'];
  await page.route('**/control/v1/me', async (route) => {
    const response = await route.fetch();
    const me = await response.json();
    assert.equal(me.kind, 'user');
    const grants = permissions.length === 0 ? [] : [{ permissions, scope: { workspaceIds: ['ws_default'] } }];
    await route.fulfill({ response, json: { ...me, permissions, installPermissions: [], grants } });
  });
  await page.reload();
  await page.waitForLoadState('networkidle');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await navigation.getByRole('group', { name: 'Default', exact: true }).waitFor();
  assert.deepEqual(await navigation.getByRole('heading').allTextContents(), ['Default', 'Gateway']);
  // A reader of usage finds their own requests in Observability. A reader of the workspace sees its Providers, read-only, and
  // nothing else of the Gateway's without catalogue.read; no Organization page is theirs.
  assert.deepEqual(await navigation.getByRole('link').allTextContents(), ['Home', 'Observability', 'Usage', 'API keys', 'Settings', 'Providers']);
  assert.deepEqual(await navigation.getByRole('group', { name: 'Default', exact: true }).getByRole('link').allTextContents(), ['Observability', 'Usage', 'API keys', 'Settings']);
  assert.deepEqual(await navigation.getByRole('group', { name: 'Gateway', exact: true }).getByRole('link').allTextContents(), ['Providers']);
  await navigation.getByRole('link', { name: 'Usage', exact: true }).click();
  await navigation.locator('a[aria-label="Usage"][aria-current="page"]').waitFor();
  assert.equal(await navigation.locator('[aria-current="page"]').count(), 1, 'navigation announces the newly selected page only');

  permissions = [];
  await page.goto(base);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await navigation.getByRole('link').allTextContents(), ['Home']);
  assert.equal(await navigation.getByRole('heading').count(), 0, 'Home alone needs no section heading');
  assert.equal(await navigation.getByRole('group').count(), 0, 'permission filtering leaves no empty groups');
  assert.equal(await navigation.getByRole('link', { name: 'Home', exact: true }).getAttribute('aria-current'), 'page');
});

onboardingTest('the shared first-key flow mints the owner\'s own key, shows it once, and tests it live', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/');
  // The one-click key calls every model and has the Coding agent template's 30 days and budget; the hero says so beside it, from its preview, before it is made.
  const oneClick = page.getByRole('button', { name: 'Use with Claude Code' });
  const terms = page.locator(`[id="${await oneClick.getAttribute('aria-describedby')}"]`);
  await terms.filter({ hasText: 'expires' }).waitFor();
  const shown = /^All permitted models, expires (\w{3} \d{1,2}, \d{4}) UTC, and the Coding agent budget of \$500\.00 a month$/.exec(await terms.textContent())?.[1];
  assert.ok(shown !== undefined, 'the terms describe the one-click button, not the custom path');
  const minting = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/inference-keys');
  await oneClick.click();
  const reveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await reveal.waitFor();
  const sent = (await minting).postDataJSON();
  assert.deepEqual([sent.allowedModels, sent.expiresIn], [null, undefined], 'every model, including ones added later, and an end of its own');
  const days = (Date.parse(sent.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30, `the template's 30 days: ${sent.expiresAt}`);
  assert.equal(sent.expiresAt.slice(0, 10), new Date(Date.parse(`${shown} 00:00 UTC`)).toISOString().slice(0, 10), 'on the day the button said');
  assert.match(await reveal.getByLabel('Your key').inputValue(), /^tokedex_ik_/);
  await reveal.getByRole('button', { name: 'Test key' }).click();
  await reveal.getByText(/✓ Works: \d+ models?/).waitFor();
  await shot(page, 'self-host-02-first-key-reveal');
  await reveal.getByRole('button', { name: 'Copy key' }).click();
  await reveal.getByRole('button', { name: 'Done' }).click();
  await reveal.waitFor({ state: 'detached' });
  const row = page.getByRole('row').filter({ hasText: 'Claude Code' });
  await row.waitFor();
  // The key is the owner's own, stamped with the template it came from.
  await row.getByText('You', { exact: true }).waitFor();
  await row.getByRole('button', { name: 'Why Claude Code exists' }).getByText('Coding agent').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Create your first API key' }).count(), 0, 'the hero goes once there is a key');
  // With a key to find, one bar over the table on one line: search and status on the left, find and create on the right.
  const bar = page.locator('.tbl-bar');
  const find = bar.getByLabel('Paste a key to find it');
  await find.waitFor();
  const create = bar.getByRole('button', { name: 'Create key', exact: true });
  const boxes = await Promise.all([bar.getByLabel('Search Keys in Default'), bar.getByLabel('Status'), find, create].map((control) => control.boundingBox()));
  const middles = boxes.map((box) => Math.round(box.y + box.height / 2));
  assert.ok(Math.max(...middles) - Math.min(...middles) <= 2, `the bar's controls share a line: ${middles.join(', ')}`);
  assert.ok(boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x && boxes[2].x < boxes[3].x, 'search, status, find, create, left to right');
  // The search must shrink beside the filters when the toolbar has less room.
  await page.setViewportSize({ width: 1200, height: 860 });
  await nextFrame(page);
  assert.ok(await oneLine(bar.getByLabel('Search Keys in Default'), bar.getByLabel('Status'), find, create), 'the controls share a line on a smaller desktop');
  await page.setViewportSize({ width: 768, height: 860 });
  await nextFrame(page);
  const searchOnTablet = await bar.getByLabel('Search Keys in Default').boundingBox();
  assert.ok(searchOnTablet.width >= 180, 'tablet filters wrap before search becomes too narrow to use');
  assert.ok(await oneLine(find, create), 'find and create stay together on a tablet');
  await desktop(page);
  await shot(page, 'self-host-02b-solo-keys');
  // A paste that is no key says why above the table, and the bar stays as it was.
  await find.fill('not-a-key');
  await find.press('Enter');
  await page.getByRole('status').filter({ hasText: 'That is not a Tokedex key.' }).waitFor();
  const [findAfter, createAfter] = await Promise.all([find.boundingBox(), create.boundingBox()]);
  assert.equal(createAfter.x, boxes[3].x, 'Create key keeps its place in the bar');
  assert.ok(Math.abs(createAfter.y + createAfter.height / 2 - (findAfter.y + findAfter.height / 2)) <= 2, 'beside the find field');
  // On a phone the field gives way, so Create key still sits beside it.
  await phone(page);
  const [findNarrow, createNarrow] = await Promise.all([find.boundingBox(), create.boundingBox()]);
  assert.ok(Math.abs(createNarrow.y + createNarrow.height / 2 - (findNarrow.y + findNarrow.height / 2)) <= 2, `beside the find field on a phone: ${JSON.stringify([findNarrow, createNarrow])}`);
  await desktop(page);
  // An admin key pasted on the API keys tab opens on Admin keys, where admin keys live.
  await page.getByRole('tab', { name: 'Admin keys' }).click();
  await page.getByRole('button', { name: 'Create admin key' }).click();
  const adminDrawer = page.getByRole('dialog', { name: 'Create an admin key for Default' });
  await adminDrawer.getByLabel('Name', { exact: true }).fill('deploy-bot');
  await adminDrawer.getByRole('button', { name: 'Create key' }).click();
  const adminReveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  const adminToken = await adminReveal.getByLabel('Your key').inputValue();
  assert.match(adminToken, /^tokedex_mk_/);
  await adminReveal.getByRole('button', { name: 'Copy key' }).click();
  await adminReveal.getByRole('button', { name: 'Done' }).click();
  await adminReveal.waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: 'API keys', exact: true }).click();
  await find.fill(adminToken);
  await find.press('Enter');
  await page.getByRole('tab', { name: 'Admin keys', selected: true }).waitFor();
  await page.getByRole('dialog', { name: 'deploy-bot' }).waitFor();
  assert.equal(await find.count(), 0, 'the API keys tab, and its field, are gone');
});

onboardingTest('the owner\'s key drawer starts from the template\'s budget, which they may change, in words a solo owner reads', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  await drawer.waitFor();
  assert.equal(await drawer.getByRole('radio', { name: /^Coding agent/ }).isChecked(), true);
  // The template's terms are on the closed Advanced line; opening it shows the fields.
  const advanced = drawer.locator('details.create-key-advanced > summary');
  await drawer.getByText('Advanced · expires in 30 days · no request limit · a budget of $500.00 a month').waitFor();
  await advanced.click();
  // The mint gives the key the template's budget; an owner sets budgets, so the box stays, filled with it.
  const budget = drawer.getByLabel('Budget a month (USD, optional)');
  await page.waitForFunction((input) => input.value === '500.00', await budget.elementHandle());
  assert.equal(await budget.inputValue(), '500.00');
  await drawer.getByText("Empty keeps the Coding agent template's $500.00 a month.", { exact: false }).waitFor();
  // Create waits for the key's preview, then holds for an amount that is not one, until it is one.
  const create = drawer.getByRole('button', { name: 'Create key', exact: true });
  const ready = drawer.locator('button.btn-primary:not([disabled])', { hasText: 'Create key' });
  await ready.waitFor();
  await budget.fill('fifty');
  await drawer.getByText('A dollar amount such as 50 or 12.50.').waitFor();
  assert.equal(await create.isDisabled(), true, 'an amount that is not one holds Create');
  await budget.fill('75');
  await ready.waitFor();
  const found = await bannedOnScreen(page, 'Create a key in Default');
  await shot(page, 'self-host-02b-key-drawer-budget');
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.deepEqual(found, []);
});

onboardingTest('the key drawer stays open on the template its address names until it closes, as it comes back after the master key makes its account in it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/?create=production-service');
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  await drawer.waitFor();
  assert.equal(await drawer.getByRole('radio', { name: /^Production service/ }).isChecked(), true, 'the template the address names, not the owner\'s usual Coding agent');
  // A reload under it, as a new session's makes, brings it back.
  await page.reload();
  await drawer.getByRole('radio', { name: /^Production service/ }).waitFor();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  await page.waitForURL((url) => !url.searchParams.has('create'));
});

onboardingTest('a gateway with user management has no virtual keys: no entry of their own, and /vkeys/ leads to API keys', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  assert.equal(await page.locator('.sb-nav').getByText('Virtual keys').count(), 0);
  await page.goto(`${base}/vkeys/`);
  await page.waitForURL((url) => url.pathname === '/api-keys/');
  assert.equal(await page.getByRole('region', { name: 'Virtual keys' }).count(), 0);
});

onboardingTest('a second workspace archived takes the pages back to the Default workspace, and still opens from its link, and from the Workspaces page, to be restored', async ({ t }) => {
  // Archiving the only other workspace makes the install one person's in one workspace again.
  const scratch = (await control('POST', '/control/v1/workspaces', { name: 'Scratch', purpose: 'project' })).id;
  const archive = async () => {
    const { review } = await control('POST', `/control/v1/workspaces/${scratch}/archive?dryRun=true`, {});
    await control('POST', `/control/v1/workspaces/${scratch}/archive`, { acknowledge: review.digest });
  };
  await archive();
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // A link saved while it was open opens it under its own name, with its Restore.
  const settings = await openAt(page, `/settings/?ws=${scratch}`);
  await settings.getByRole('button', { name: 'Restore', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Limits reference (opens in a new tab)', exact: true }).waitFor();
  await settings.getByRole('status').filter({ hasText: 'Scratch is archived.' }).waitFor();
  const named = [await selector(page).getAttribute('aria-label'), await page.locator('.sb-nav .sb-nav-heading').first().textContent()];
  const found = [...(await bannedOnScreen(page, 'Scratch, archived'))];
  await shot(page, 'self-host-02d-archived-from-link');
  // Its other pages say so too, and lead to the Settings that restore it.
  for (const path of ['/observability/', '/usage/', '/alerts/', '/playground/']) {
    const root = await openAt(page, `${path}?ws=${scratch}`);
    const banner = root.getByRole('status').filter({ hasText: 'Scratch is archived.' });
    await banner.waitFor();
    assert.equal(await banner.getByRole('link', { name: 'Open Settings', exact: true }).getAttribute('href'), `/settings/?ws=${scratch}`, path);
  }
  // An archived workspace is never remembered: a page the address names no workspace for opens on the Default one.
  await openAt(page, '/api-keys/');
  assert.equal(new URL(page.url()).searchParams.get('ws'), 'ws_default');
  // The Workspaces page leads to the archived workspaces, where it opens.
  const workspaces = await openAt(page, '/workspaces/');
  const which = page.getByLabel('Which workspaces');
  await which.waitFor();
  // Wait on read settlement itself, not the table's loading copy.
  const archivedHeld = Promise.withResolvers();
  const archivedReply = Promise.withResolvers();
  const archivedList = (url) => url.pathname === '/control/v1/workspaces' && url.searchParams.get('status') === 'archived';
  await page.route(archivedList, async (route) => {
    archivedHeld.resolve();
    await archivedReply.promise;
    await route.fallback();
  });
  const overview = workspaces.locator(':scope > [aria-busy]');
  try {
    await Promise.all([archivedHeld.promise, page.waitForRequest((request) => archivedList(new URL(request.url()))), which.selectOption('archived')]);
    await workspaces.locator(':scope > [aria-busy="true"]').waitFor();
    assert.equal(await workspaces.locator(':scope > [aria-busy="false"]').count(), 0, 'the list is not ready while its read is held');
  } finally {
    archivedReply.resolve();
  }
  await workspaces.locator(':scope > [aria-busy="false"]').waitFor();
  const listed = page.getByRole('table', { name: 'Workspaces' }).getByRole('row').filter({ hasText: 'Scratch' });
  assert.equal(await listed.count(), 1, 'the parsed rows have rendered when the boundary becomes ready');
  await page.unroute(archivedList);
  // A completed read's cleanup must not finish it twice or hide the next read's busy state.
  const ready = workspaces.locator(':scope > [aria-busy="false"]');
  const canceledHeld = Promise.withResolvers();
  const canceledReply = Promise.withResolvers();
  const failedHeld = Promise.withResolvers();
  const failedReply = Promise.withResolvers();
  let cancelNext = true;
  await page.route(archivedList, async (route) => {
    if (cancelNext) {
      cancelNext = false;
      canceledHeld.resolve();
      await canceledReply.promise;
      return route.abort('aborted');
    }
    failedHeld.resolve();
    await failedReply.promise;
    return route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'The archived workspace read failed.' } } });
  });
  try {
    await which.selectOption('open');
    await ready.waitFor();
    await Promise.all([canceledHeld.promise, page.waitForRequest((request) => archivedList(new URL(request.url()))), which.selectOption('archived')]);
    await which.selectOption('open');
    await ready.waitFor();
    canceledReply.resolve();
    await Promise.all([failedHeld.promise, page.waitForRequest((request) => archivedList(new URL(request.url()))), which.selectOption('archived')]);
    assert.equal(await overview.getAttribute('aria-busy'), 'true', 'a new held read stays busy after the completed and canceled reads');
    failedReply.resolve();
    await ready.waitFor();
    await overview.getByRole('alert').waitFor();
    assert.match(await overview.getByRole('alert').innerText(), /The archived workspace read failed\./);
  } finally {
    canceledReply.resolve();
    failedReply.resolve();
    await page.unroute(archivedList);
  }
  // Retry against the real archived list before continuing the original restore flow.
  await overview.getByRole('button', { name: 'Retry', exact: true }).click();
  await overview.getByRole('alert').waitFor({ state: 'detached' });
  await ready.waitFor();
  assert.equal(await overview.getByRole('alert').count(), 0, 'the retry read succeeded');
  assert.equal(await listed.count(), 1, 'retry restored the real archived workspace rows');
  found.push(...(await bannedOnScreen(page, 'Archived workspaces')));
  // Opening it chooses it, on its Settings.
  await listed.click();
  await page.waitForURL((url) => url.pathname === '/settings/' && url.searchParams.get('ws') === scratch);
  const [restored] = await Promise.all([
    page.waitForResponse((reply) => new URL(reply.url()).pathname === `/control/v1/workspaces/${scratch}/restore`),
    page.locator('#page-settings').getByRole('button', { name: 'Restore', exact: true }).click(),
  ]);
  assert.deepEqual(named, ['Workspace: Scratch', 'Scratch'], 'the selector and the sidebar name the archived workspace, not another');
  assert.equal(restored.status(), 200);
  assert.equal((await control('GET', `/control/v1/workspaces/${scratch}`)).status, 'active');
  assert.deepEqual(found, []);
  // Archived again: the project workspaces below begin from one person and the Default workspace.
  await archive();
});

// ── Project workspaces and their spend ─────────────────────────────────────

onboardingTest('a project workspace from one form, with its first key; the nav still reads "Workspaces" and no organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/workspaces/');
  await page.getByRole('button', { name: 'New workspace' }).click();
  const drawer = page.getByRole('dialog', { name: 'New workspace' });
  assert.equal(await drawer.getByRole('radio', { name: /^Project/ }).isChecked(), true, 'a project is what the form starts on');
  await drawer.getByText('A project or piece of work: its own keys, budget and limits.').first().waitFor();
  // Create without a name says what is missing and sends nothing, rather than a button that does nothing.
  let created = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/workspaces') created += 1;
  });
  await drawer.getByRole('button', { name: 'Create workspace' }).click();
  const nameError = drawer.getByText('Give the workspace a name.', { exact: true });
  await nameError.waitFor();
  const name = drawer.getByLabel('Name', { exact: true });
  assert.equal(await name.evaluate((input) => input === document.activeElement), true);
  assert.equal(await name.getAttribute('aria-invalid'), 'true');
  assert.equal(await name.getAttribute('aria-describedby'), await nameError.getAttribute('id'));
  assert.ok(await nameError.getAttribute('id'), 'the name error has an id for its field description');
  await page.waitForFunction(() => {
    const input = document.querySelector('input[aria-invalid="true"]');
    const error = input && document.getElementById(input.getAttribute('aria-describedby'));
    return input && error && getComputedStyle(input).borderTopColor === getComputedStyle(error).color;
  });
  assert.equal(created, 0);
  await name.fill(ATLAS_FORM.name);
  assert.equal(await name.getAttribute('aria-invalid'), 'false');
  assert.equal(await name.getAttribute('aria-describedby'), null);
  await nameError.waitFor({ state: 'hidden' });
  await drawer.getByText('Only the models I choose').click();
  const models = drawer.getByRole('group', { name: 'Models' }).getByRole('checkbox');
  // The catalogue has two models to choose; the picker lists them once it has loaded them.
  await models.nth(1).waitFor();
  await models.nth(0).check();
  await models.nth(1).check();
  await drawer.getByLabel('Monthly budget (USD, optional)').fill(ATLAS_FORM.monthlyBudget);
  await drawer.getByText(/Requests stop at \$10\.00 this month; running requests finish\. Resets/).waitFor();
  // Every purpose sets how long its keys may live.
  await drawer.getByLabel('Longest a key lives (days, optional)').fill(ATLAS_FORM.maxKeyLifetimeDays);
  assert.equal(await drawer.getByLabel("Create a key for Atlas's app").isChecked(), true);
  await shot(page, 'self-host-03-new-project');
  await drawer.getByRole('button', { name: 'Create workspace' }).click();
  const reveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await reveal.waitFor();
  assert.match(await reveal.getByText('Atlas app').first().innerText(), /Atlas app/);
  await reveal.getByRole('button', { name: 'Copy key' }).click();
  await reveal.getByRole('button', { name: 'Done' }).click();
  // The new workspace is the one chosen, on its API keys, where its first key is.
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') !== 'ws_default');
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await page.locator('.sb-nav').getByRole('group', { name: 'Atlas', exact: true }).waitFor();
  await page.locator('.sb-nav').getByText('Workspaces', { exact: true }).waitFor();
  await page.getByRole('table', { name: 'Keys in Atlas' }).getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  // Pausing is with Atlas's other switches, in Settings; what its keys are held to is shown there, once.
  assert.equal(await page.getByRole('button', { name: /^Pause / }).count(), 0);
  assert.equal(await page.getByRole('table', { name: 'What keys in Atlas are held to' }).count(), 0);
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create a key in Atlas' }).waitFor();
  await page.getByRole('button', { name: 'Close drawer' }).click();
  await shot(page, 'self-host-04-project-keys');
  const settings = await openAt(page, `/settings/?ws=${new URL(page.url()).searchParams.get('ws')}`);
  await settings.getByText('Project workspace. These settings apply to Atlas only.', { exact: true }).waitFor();
  // Whoever may change Atlas's limits reads each at its field, in its one limits card while the owner works alone, so no table repeats them.
  await settings.getByRole('region', { name: "Atlas's limits" }).waitFor();
  assert.equal(await settings.getByRole('table', { name: 'What keys in Atlas are held to' }).count(), 0);
  await settings.getByRole('button', { name: 'Pause Atlas' }).waitFor();
  // New workspace is in the Workspaces page's head, not in a table's bar, and in the selector's menu.
  await openAt(page, '/workspaces/');
  assert.equal(await page.locator('.page-head').getByRole('button', { name: 'New workspace' }).count(), 1);
  assert.equal(await page.locator('.tbl-bar').getByRole('button', { name: 'New workspace' }).count(), 0);
  await selector(page).click();
  await page.getByRole('menu', { name: 'Choose a workspace' }).getByRole('menuitem', { name: 'New workspace' }).waitFor();
  await page.keyboard.press('Escape');
  // The column says "this month"; each cell says how much.
  assert.match(await page.getByRole('row').filter({ hasText: 'Default' }).getByRole('cell').nth(1).innerText(), /^\$\d+\.\d{2}$/);
  // After Live keys, what each workspace's keys may call: Atlas only the two models it was made with, Default every model.
  const workspacesTable = page.getByRole('table', { name: 'Workspaces', exact: true });
  const headers = await workspacesTable.getByRole('columnheader').allInnerTexts();
  // Headers are drawn upper-case, which innerText returns.
  const modelAccess = headers.findIndex((header) => /model access/i.test(header));
  assert.ok(modelAccess > 0 && /live keys/i.test(headers[modelAccess - 1]), `Model access follows Live keys: ${headers.join(' | ')}`);
  const accessOf = (name) => workspacesTable.getByRole('row').filter({ has: page.getByText(name, { exact: true }) }).getByRole('cell').nth(modelAccess).innerText();
  const atlasAccess = await accessOf('Atlas');
  assert.equal(atlasAccess.split('\n')[0], 'Only listed (2)');
  // In full on screen, not in a tooltip a keyboard or a screen reader cannot reach.
  assert.match(atlasAccess, /\nIts list names 2 models; new models stay off until they are listed\./);
  assert.equal(await accessOf('Default'), 'Every model');
  // Create key on a workspace's API keys makes the key there, and shows it once, without leaving the page.
  await openAt(page, '/api-keys/?ws=ws_default');
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create a key in Default' }).getByRole('button', { name: 'Create key' }).click();
  const shown = page.getByRole('alertdialog', { name: 'Save your new key' });
  await shown.waitFor();
  assert.match(await shown.getByLabel('Your key').inputValue(), /^tokedex_ik_/);
  assert.deepEqual([new URL(page.url()).pathname, new URL(page.url()).searchParams.get('ws')], ['/api-keys/', 'ws_default']);
  await shown.getByRole('button', { name: 'Copy key' }).click();
  await shown.getByRole('button', { name: 'Done' }).click();
  await shown.waitFor({ state: 'detached' });
  // An empty list has one Create key, the bar's, and says it is the filter that left it empty. Atlas is the workspace remembered after this.
  await openAt(page, '/workspaces/');
  await page.getByRole('row').filter({ hasText: 'Atlas' }).getByText('Atlas', { exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/settings/');
  const atlasId = new URL(page.url()).searchParams.get('ws');
  await openAt(page, `/api-keys/?ws=${atlasId}`);
  await page.getByLabel('Status', { exact: true }).selectOption({ label: 'Revoked' });
  await page.getByText('No keys match these filters.').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('status'), 'revoked', 'the filter is in the address');
  assert.equal(await page.getByRole('button', { name: 'Create key', exact: true }).count(), 1);
  // Include the organization views and tabs beyond the current workspace's sidebar links.
  const workspacePaths = [`/api-keys/?ws=${atlasId}&tab=admin`, '/api-keys/?ws=all', '/api-keys/?ws=all&tab=admin', '/settings/?ws=all', '/spend/?ws=all', '/members/?ws=all', `/members/?ws=all&workspace=${atlasId}`];
  assert.deepEqual(await soloVocabularyViolations(page, base, workspacePaths), []);
});

onboardingTest('a Sandbox starts with the models the price list prices under $1 per million input tokens ticked, and with none of them, never every model', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // Two public ids keys may name, as the catalogue lists them, priced in place of the gateway's price list: one cheap (or, later, not), one dear.
  const offered = (await control('GET', '/control/v1/catalogue/models')).data.map((model) => model.id);
  assert.ok(offered.length >= 2, 'the catalogue has two models to price');
  const [cheap, dear] = offered;
  let cheapInput = '0.10';
  let pricingReads = 0;
  const row = (deploymentId, input) => ({ deploymentId, provider: 'fixture-provider', model: `fixture-upstream-${deploymentId}`, source: 'override', price: { input, output: '0.40' }, free: false, catalogue: null, override: null });
  await page.route('**/control/v1/pricing', (route) => {
    pricingReads += 1;
    return route.fulfill({
      json: {
        object: 'pricing',
        catalogueRevision: null,
        coverage: { deployments: 2, priced: 2, unpriced: [] },
        month: { windowStart: null, calls: 0, unpricedCalls: 0, estimatedCalls: 0 },
        data: [row('dep-cheap', cheapInput), row('dep-dear', '15.00')],
        models: [{ id: cheap, kind: 'group', deploymentIds: ['dep-cheap'] }, { id: dear, kind: 'group', deploymentIds: ['dep-dear'] }],
      },
    });
  });
  await openAt(page, '/workspaces/');
  const drawer = page.getByRole('dialog', { name: 'New workspace' });
  const sandbox = drawer.getByRole('radio', { name: /^Sandbox/ });
  const every = drawer.getByRole('radio', { name: 'Every model', exact: true });
  const chosen = drawer.getByRole('radio', { name: 'Only the models I choose', exact: true });
  const models = drawer.getByRole('group', { name: 'Models', exact: true });

  await page.getByRole('button', { name: 'New workspace' }).click();
  await sandbox.waitFor();
  assert.equal(pricingReads, 0, 'the price list is read for a Sandbox alone');
  await sandbox.check();
  await drawer.getByText('Ticked to start: the models that cost under $1 per million input tokens.', { exact: true }).waitFor();
  assert.deepEqual([await chosen.isChecked(), await every.isChecked()], [true, false]);
  assert.equal(await models.getByRole('checkbox', { name: cheap, exact: true }).isChecked(), true);
  assert.equal(await models.getByRole('checkbox', { name: dear, exact: true }).isChecked(), false);
  assert.equal(await models.getByRole('checkbox', { checked: true }).count(), 1, 'a model the price list does not price is left to the reader');
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });

  // With no model under the limit, none is ticked, the drawer says so, and the Sandbox still does not allow every model.
  cheapInput = '5.00';
  await page.getByRole('button', { name: 'New workspace' }).click();
  await sandbox.check();
  await drawer.getByText('No model costs under $1 per million input tokens: choose the models it may call.', { exact: true }).waitFor();
  assert.deepEqual([await chosen.isChecked(), await every.isChecked()], [true, false]);
  assert.equal(await models.getByRole('checkbox', { checked: true }).count(), 0);
  await drawer.getByRole('button', { name: 'Create workspace' }).click();
  await drawer.getByText('Choose at least one model, or allow every model.', { exact: true }).waitFor();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
});

onboardingTest('the selector at the top of the sidebar switches workspace: the address, the sidebar and the API keys page follow it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  await openAt(page, '/api-keys/?ws=ws_default');
  const keys = (name) => page.getByRole('table', { name: `Keys in ${name}` });
  await keys('Default').getByRole('row').filter({ hasText: 'Claude Code' }).waitFor();
  const trigger = page.getByRole('button', { name: 'Workspace: Default', exact: true });
  assert.deepEqual([await trigger.getAttribute('aria-haspopup'), await trigger.getAttribute('aria-expanded')], ['menu', 'false']);
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Choose a workspace' });
  await menu.waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  // An Owner may choose every workspace at once, then each open one; creation and management follow the choices.
  const names = await menu.locator('.scope-item-name').allInnerTexts();
  assert.equal(names[0], 'All workspaces');
  assert.ok(names.includes('Default') && names.includes('Atlas') && !names.includes('Scratch'), `the open workspaces: ${names.join(', ')}`);
  assert.deepEqual(await menu.getByRole('menuitemradio', { checked: true }).locator('.scope-item-name').allInnerTexts(), ['Default']);
  assert.equal(await menu.getByRole('menuitemradio', { checked: true }).evaluate((element) => element === document.activeElement), true, 'the chosen workspace takes focus');
  assert.equal(await menu.getByRole('menuitemradio', { checked: true }).locator('.scope-check').count(), 1, 'selection has a visible checkmark');
  assert.equal(await menu.getByRole('menuitemradio', { checked: false }).locator('.scope-check').count(), 0);
  assert.equal(await menu.getByRole('group', { name: 'Organization overview' }).getByRole('menuitemradio').count(), 1);
  assert.equal(await menu.getByRole('group', { name: 'Your workspaces' }).locator('.scope-item-name').getByText('Default', { exact: true }).count(), 1);
  assert.deepEqual(await menu.getByRole('menuitem', { exact: true }).allInnerTexts(), ['Manage workspaces', 'New workspace']);
  // One line a workspace, the chosen one marked by its check and not by a fill; a few workspaces need no search.
  assert.deepEqual(await menu.getByRole('menuitemradio').evaluateAll((items) => [...new Set(items.map((item) => item.offsetHeight))]), [32]);
  assert.equal(await menu.getByRole('menuitemradio', { checked: true }).evaluate((element) => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
  assert.equal(await page.getByRole('searchbox', { name: 'Find a workspace' }).count(), 0);
  assert.equal(await trigger.locator('.scope-kicker').count(), 0, 'the button names the workspace alone');
  // Keyboard focus remains distinct from the persistent selection highlight.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await menu.getByRole('menuitemradio', { checked: true }).evaluate((element) => {
    const style = getComputedStyle(element);
    return [element === document.activeElement, style.outlineStyle, style.outlineWidth];
  }), [true, 'solid', '2px']);
  await shot(page, 'self-host-04b-selector');
  // A short landscape viewport scrolls the entire menu instead of squeezing
  // the workspace choices between a fixed overview and create action.
  await page.setViewportSize({ width: 390, height: 320 });
  await nextFrame(page);
  assert.ok(await menu.locator('.scope-options').evaluate((element) => element.clientHeight >= 32));
  const manageWorkspaces = menu.getByRole('menuitem', { name: 'Manage workspaces' });
  await manageWorkspaces.scrollIntoViewIfNeeded();
  const manageBox = await manageWorkspaces.boundingBox();
  assert.ok(manageBox !== null && manageBox.y >= 0 && manageBox.y + manageBox.height <= 320);
  await desktop(page);
  // Escape closes the menu and gives focus back to the selector.
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
  await trigger.click();
  await menuChoice(page, 'Atlas').click();
  // The same page, in Atlas: the address names it alone, the sidebar's workspace pages are headed by it and lead into it.
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') === atlasId);
  assert.deepEqual([...new URL(page.url()).searchParams.keys()], ['ws'], 'nothing open in Default goes with it');
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  const group = navigation.getByRole('group', { name: 'Atlas', exact: true });
  await group.waitFor();
  assert.equal(await navigation.getByRole('group', { name: 'Default', exact: true }).count(), 0);
  for (const href of await navigation.getByRole('link').evaluateAll((links) => links.map((link) => link.getAttribute('href')))) {
    assert.equal(new URL(href, base).searchParams.get('ws'), atlasId, `${href} opens in Atlas`);
  }
  // Atlas's keys, and none of Default's.
  await keys('Atlas').getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  assert.equal(await keys('Atlas').getByRole('row').filter({ hasText: 'Claude Code' }).count(), 0, "Default's keys are not listed in Atlas");
  await shot(page, 'self-host-04c-selector-atlas');
  // Chosen once, it is where a page the address names no workspace for opens.
  await page.goto(`${base}/api-keys/`);
  await page.waitForURL((url) => url.searchParams.get('ws') === atlasId);
  await keys('Atlas').getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  // Management opens the organization list while retaining the chosen workspace.
  await selector(page).click();
  await menu.getByRole('menuitem', { name: 'New workspace' }).focus();
  await page.keyboard.press('ArrowUp');
  assert.equal(await manageWorkspaces.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/workspaces/' && url.searchParams.get('ws') === atlasId);
  await page.getByRole('table', { name: 'Workspaces', exact: true }).waitFor();
  await menu.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('dialog', { name: 'New workspace', exact: true }).count(), 0);
});

onboardingTest('a model opened from Models says whether the workspace shown can call it, and opens the Playground there, never in the one remembered last', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const callable = (await control('GET', `/control/v1/workspaces/${atlasId}/availability`)).models.filter((model) => model.status === 'available' && model.kind === 'group').map((model) => model.id);
  assert.ok(callable.length >= 2, 'two models Atlas can call');
  const [kept, launched] = callable;
  const restrict = async (workspaces) => {
    const body = { modelId: kept, workspaces };
    const { review } = await control('PUT', '/control/v1/policy/model-access?dryRun=true', body);
    await control('PUT', '/control/v1/policy/model-access', { ...body, acknowledge: review.digest });
  };
  await restrict(['ws_default']);
  t.after(() => restrict('all'));
  // Default is the workspace remembered last; the address names Atlas.
  await openAt(page, '/api-keys/?ws=ws_default');
  await openAt(page, `/models/?ws=${atlasId}`);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  const details = page.getByRole('dialog', { name: 'Model details' });
  const open = async (modelId) => {
    await page.locator('#models-filter').fill(modelId);
    await page.getByRole('button', { name: modelId, exact: true }).click();
    await details.waitFor();
  };
  // Restricted to Default: the drawer says so, as the table does, and offers no Playground in Atlas.
  await open(kept);
  await details.locator('.models-detail-place').getByText('Restricted', { exact: true }).waitFor();
  assert.equal(await details.getByRole('link', { name: 'Open in Playground' }).count(), 0);
  await details.getByText(/^Not callable in Atlas/).first().waitFor();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await details.waitFor({ state: 'detached' });
  // While what Atlas can call can't be read, no model is offered in its Playground; the failure stays, with Retry.
  const availabilityOf = (url) => url.pathname === `/control/v1/workspaces/${atlasId}/availability`;
  await page.route(availabilityOf, (route) => route.fulfill({ status: 502, json: { error: { code: 'upstream_unavailable', message: 'The availability read failed.' } } }));
  await page.reload();
  await open(kept);
  const failed = details.getByRole('alert').filter({ hasText: 'could not be read' });
  await failed.waitFor();
  assert.equal(await details.getByRole('link', { name: 'Open in Playground' }).count(), 0, 'nothing offered while availability is unknown');
  assert.equal(await details.getByText(/^Not callable in Atlas/).count(), 0, 'and nothing claimed about it');
  await page.unroute(availabilityOf);
  await failed.getByRole('button', { name: 'Retry', exact: true }).click();
  await details.locator('.models-detail-place').getByText('Restricted', { exact: true }).waitFor();
  assert.equal(await details.getByRole('link', { name: 'Open in Playground' }).count(), 0, 'still none once the read lands');
  await details.getByText(/^Not callable in Atlas/).first().waitFor();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await details.waitFor({ state: 'detached' });
  // Callable there: the Playground opens in Atlas, and its key is made in Atlas.
  await open(launched);
  await details.locator('.models-detail-place').getByText('Available', { exact: true }).waitFor();
  const link = details.getByRole('link', { name: 'Open in Playground' }).first();
  assert.equal(new URL(await link.getAttribute('href'), base).searchParams.get('ws'), atlasId);
  const mint = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys');
  await link.click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === atlasId);
  assert.equal((await mint).postDataJSON().workspaceId, atlasId);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
});

onboardingTest('a model opened from a Models link offers no Playground until the workspace the address names is chosen, then opens it there, never in the one remembered', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const callable = (await control('GET', `/control/v1/workspaces/${atlasId}/availability`)).models.filter((model) => model.status === 'available' && model.kind === 'group').map((model) => model.id);
  assert.ok(callable.length >= 2, 'two models Atlas can call');
  const [kept, launched] = callable;
  const restrict = async (workspaces) => {
    const body = { modelId: kept, workspaces };
    const { review } = await control('PUT', '/control/v1/policy/model-access?dryRun=true', body);
    await control('PUT', '/control/v1/policy/model-access', { ...body, acknowledge: review.digest });
  };
  await restrict(['ws_default']);
  t.after(() => restrict('all'));
  // Default is the workspace remembered last, and the one model is restricted to it.
  await openAt(page, '/api-keys/?ws=ws_default');
  // The selector chooses once the workspace list is read: held, the address's Atlas is not chosen yet.
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const listOf = (url) => url.pathname === '/control/v1/workspaces';
  await page.route(listOf, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(new URL(`/models/?ws=${atlasId}&q=${encodeURIComponent(kept)}`, base).href);
  const details = page.getByRole('dialog', { name: 'Model details' });
  await page.getByRole('button', { name: kept, exact: true }).click();
  await details.waitFor();
  assert.equal(await selector(page).count(), 0, 'the workspace is not chosen yet');
  assert.equal(await details.getByRole('link', { name: 'Open in Playground' }).count(), 0, 'no Playground, which would open in the one remembered');
  await details.getByText('Checking which workspace this page shows before offering its Playground…', { exact: true }).waitFor();
  // Chosen: Atlas, where the model is restricted, so still none.
  release();
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await details.locator('.models-detail-place').getByText('Restricted', { exact: true }).waitFor();
  await details.getByText(/^Not callable in Atlas/).first().waitFor();
  assert.equal(await details.getByRole('link', { name: 'Open in Playground' }).count(), 0);
  await page.unroute(listOf);
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await details.waitFor({ state: 'detached' });
  // A model Atlas can call opens in Atlas's Playground, and its key is made in Atlas.
  await page.locator('#models-filter').fill(launched);
  await page.getByRole('button', { name: launched, exact: true }).click();
  await details.locator('.models-detail-place').getByText('Available', { exact: true }).waitFor();
  const link = details.getByRole('link', { name: 'Open in Playground' }).first();
  assert.equal(new URL(await link.getAttribute('href'), base).searchParams.get('ws'), atlasId);
  const mint = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys');
  await link.click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === atlasId);
  assert.equal((await mint).postDataJSON().workspaceId, atlasId);
});

onboardingTest('Invites lists the invites into the workspace the sidebar has selected, keeps the tab when it switches, and lists every invite with All workspaces', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const made = [
    await asSignedIn(page, 'POST', '/control/v1/invites', { email: 'atlas.invitee@invites.example', target: { workspaceId: atlasId, role: 'developer' } }),
    await asSignedIn(page, 'POST', '/control/v1/invites', { email: 'default.invitee@invites.example', target: { workspaceId: 'ws_default', role: 'viewer' } }),
  ];
  const asked = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/control/v1/invites') asked.push(url.searchParams.get('workspaceId'));
  });
  const invites = page.getByRole('table', { name: 'Invites' });
  const listed = async () => (await invites.locator('tbody tr').allInnerTexts()).join('\n');
  try {
    await openAt(page, `/members/?ws=${atlasId}&tab=invites`);
    await invites.getByText('atlas.invitee@invites.example', { exact: true }).waitFor();
    await page.getByText('Invites into Atlas.', { exact: true }).waitFor();
    assert.doesNotMatch(await listed(), /default\.invitee/);
    assert.ok(asked.length > 0 && asked.every((id) => id === atlasId), `every read names Atlas: ${asked.join(', ')}`);
    // Invite teammate from the narrowed list invites into Atlas, and the new invite is listed there.
    await page.getByRole('button', { name: 'Invite teammate', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'Invite a teammate to Atlas' });
    await drawer.getByLabel('Their email (optional)').fill('atlas.second@invites.example');
    await drawer.getByRole('button', { name: 'Create invite link', exact: true }).click();
    await drawer.getByRole('button', { name: 'Done', exact: true }).click();
    await invites.getByText('atlas.second@invites.example', { exact: true }).waitFor();
    made.push(...(await asSignedIn(page, 'GET', `/control/v1/invites?workspaceId=${atlasId}`)).data.filter((invite) => invite.email === 'atlas.second@invites.example'));
    // The row of workspaces widens the list too, for a reader the sidebar offers no All workspaces.
    await page.getByRole('group', { name: 'Workspace' }).getByRole('button', { name: 'All workspaces', exact: true }).click();
    await invites.getByText('default.invitee@invites.example', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Invites', selected: true }).waitFor();
    await openAt(page, `/members/?ws=${atlasId}&tab=invites`);
    await invites.getByText('atlas.invitee@invites.example', { exact: true }).waitFor();
    // Another workspace chosen with the tab open: the tab stays, and lists that workspace's invites.
    asked.length = 0;
    await choose(page, 'Default');
    await page.getByRole('tab', { name: 'Invites', selected: true }).waitFor();
    await invites.getByText('default.invitee@invites.example', { exact: true }).waitFor();
    assert.doesNotMatch(await listed(), /atlas\.invitee/);
    assert.ok(asked.includes('ws_default') && !asked.includes(atlasId), `the reads name Default: ${asked.join(', ')}`);
    // All workspaces, for an org Owner: every invite, the status filter still applying.
    asked.length = 0;
    await choose(page, 'All workspaces');
    await invites.getByText('atlas.invitee@invites.example', { exact: true }).waitFor();
    await invites.getByText('default.invitee@invites.example', { exact: true }).waitFor();
    assert.ok(asked.length > 0 && asked.every((id) => id === null), `no read names a workspace: ${asked.join(', ')}`);
    await page.getByLabel('Which invites', { exact: true }).selectOption('');
    await invites.getByText('atlas.invitee@invites.example', { exact: true }).waitFor();
  } finally {
    for (const invite of made) await asSignedIn(page, 'DELETE', `/control/v1/invites/${invite.id}`);
  }
});

onboardingTest('the Spend page sums the month up, charts each day, sets each workspace\'s spend beside its budget, and drills from a key down to what it spent', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const asked = [];
  await page.route((url) => url.pathname.endsWith('/spend-report'), (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('format') === 'csv') return route.fallback();
    asked.push(`${url.pathname} ${url.searchParams.get('groupBy')} ${url.searchParams.get('keyId') ?? ''}`.trim());
    return route.fulfill({ json: spendReply(url, atlasId) });
  });
  await openAt(page, '/spend/?ws=all');
  // Every workspace: one person's budget for everything, none set yet, with where they set it.
  const everything = page.getByRole('region', { name: 'Budget for everything' });
  await everything.getByText(/^\$\S+ spent this month$/).waitFor();
  await everything.getByText(/^No budget for everything\. Each workspace is held to its own\./).waitFor();
  assert.equal(await everything.getByRole('link', { name: 'Set budget', exact: true }).getAttribute('href'), '/settings/?ws=all#budget');
  assert.deepEqual(await bannedOnScreen(page, 'Spend & budgets, every workspace'), [], 'one person reads no organisation word');
  // Each workspace's spend is beside its budget, a row each: no grouping to choose.
  const workspaceBudgets = page.getByRole('table', { name: 'Workspace budgets' });
  const atlas = workspaceBudgets.getByRole('row').filter({ hasText: 'Atlas' });
  await atlas.getByRole('cell', { name: '$10 a month', exact: true }).waitFor();
  await atlas.getByRole('cell', { name: '$6.00', exact: true }).waitFor();
  await workspaceBudgets.getByRole('row').filter({ hasText: 'Default' }).getByRole('cell', { name: 'No budget', exact: true }).waitFor();
  assert.equal(await workspaceBudgets.getByRole('row').filter({ hasText: 'Scratch' }).count(), 0, 'an archived workspace\'s budget is not one that binds');
  // What no listed workspace accounts for follows, so the rows add up to the total: a workspace archived since, then calls outside any.
  await workspaceBudgets.getByRole('row').filter({ hasText: 'Old project (archived)' }).getByRole('cell', { name: '$0.50', exact: true }).waitFor();
  const outside = workspaceBudgets.getByRole('row').filter({ hasText: 'Outside workspaces' });
  await outside.getByRole('cell', { name: '$0.50', exact: true }).waitFor();
  assert.equal(await workspaceBudgets.locator('tbody tr').last().innerText().then((text) => text.startsWith('Outside workspaces')), true, 'the rest comes last');
  assert.equal(await outside.getByRole('link').count(), 0, 'nothing to set a budget on');
  assert.equal(await page.getByRole('group', { name: 'Group by' }).count(), 0);
  const strip = page.locator('.stat-grid');
  await strip.getByText('$10.00', { exact: true }).waitFor();
  await strip.getByText(/^▲ 25% vs Sep 1–3$/).waitFor();
  await strip.getByText('~$40.00', { exact: true }).waitFor();
  await page.getByText('Cost known for 96 of 100 calls.', { exact: false }).waitFor();
  // The month, the export and Set budget share the page's head; on a phone the month gives way so the export stays beside it.
  const month = page.getByLabel('Month', { exact: true });
  const exporter = page.getByRole('button', { name: 'Export CSV' });
  assert.ok(await oneLine(month, exporter, page.getByRole('button', { name: '+ Set budget' })), 'month, export and Set budget share a line');
  await phone(page);
  assert.ok(await oneLine(month, exporter), 'month and export share a line on a phone');
  await desktop(page);
  await page.getByRole('status').getByRole('link', { name: 'Pricing' }).waitFor();
  await page.getByRole('region', { name: 'Spend per day' }).waitFor();
  await shot(page, 'self-host-05-spend');
  // A workspace's own report, for the same month: opening its row chooses it.
  await atlas.getByText('Atlas', { exact: true }).click();
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await page.waitForURL((url) => url.pathname === '/spend/' && url.searchParams.get('ws') === atlasId);
  await page.locator('#page-spend').getByText('Spend and budgets for Atlas:', { exact: false }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('month'), new Date().toISOString().slice(0, 7), 'the month read, named even when it is this one');
  assert.deepEqual(await groupings(page), ['Key', 'Model'], 'one person: no grouping by person');
  // A row per key, each with who holds it beneath its name, the row no key names last.
  const table = page.getByRole('table', { name: 'Atlas spend' });
  const rows = table.locator('tbody tr');
  await rows.first().getByText('70%', { exact: true }).waitFor();
  await rows.first().getByText('New', { exact: true }).waitFor();
  await rows.nth(1).getByText('Workspace key', { exact: true }).waitFor();
  await rows.last().getByText('Other keys', { exact: true }).waitFor();
  // A key's models, and back.
  await table.getByRole('button', { name: 'claude-code', exact: true }).click();
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
  await crumbs.getByText('claude-code', { exact: true }).waitFor();
  await table.getByRole('cell', { name: 'anthropic/claude-sonnet-4-5' }).waitFor();
  assert.equal(await table.getByRole('columnheader', { name: 'Cached' }).count(), 0, 'cost, not tokens: Usage has those');
  assert.equal(new URL(page.url()).searchParams.get('spendKey'), 'key_cc', 'the drill-down can be linked');
  await shot(page, 'self-host-06-spend-key-models');
  await crumbs.getByRole('button', { name: 'All keys' }).click();
  await table.getByRole('button', { name: 'Atlas app', exact: true }).waitFor();
  for (const read of ['/control/v1/workspaces/spend-report workspace', `/control/v1/workspaces/${atlasId}/spend-report key`, `/control/v1/workspaces/${atlasId}/spend-report model key_cc`]) assert.ok(asked.includes(read), `${read} in ${asked.join(', ')}`);
});

onboardingTest('the Spend page exports the view on screen as a tidy CSV, the Workspaces page has no export of its own, and Atlas is paused after its review, then resumed', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/workspaces/');
  await page.getByRole('table', { name: 'Workspaces' }).getByRole('row').filter({ hasText: 'Atlas' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /CSV/ }).count(), 0, 'export lives on the Spend page');
  await openAt(page, '/spend/?ws=all');
  // A month with nothing spent has nothing to export: the button stays where it is, off.
  await page.getByText(/^No spend in .+ yet$/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Export CSV' }).isDisabled(), true);
  const atlasId = await workspaceId('Atlas');
  // A month with spend on screen; the CSV itself is the gateway's.
  await page.route((url) => url.pathname.endsWith('/spend-report'), (route) => {
    const url = new URL(route.request().url());
    return url.searchParams.get('format') === 'csv' ? route.fallback() : route.fulfill({ json: spendReply(url, atlasId) });
  });
  await openAt(page, '/spend/?ws=all');
  await page.getByRole('table', { name: 'Workspace budgets' }).getByRole('cell', { name: '$6.00', exact: true }).waitFor();
  const [all] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  assert.match(all.suggestedFilename(), /^spend_all-workspaces_\d{4}-\d{2}_by-workspace\.csv$/);
  assert.equal(readFileSync(await all.path(), 'utf8').split('\n')[0], SPEND_CSV_HEADER);
  await choose(page, 'Atlas');
  await page.getByRole('table', { name: 'Atlas spend' }).getByRole('button', { name: 'Atlas app', exact: true }).waitFor();
  const [atlas] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  assert.match(atlas.suggestedFilename(), /^spend_atlas_\d{4}-\d{2}_by-key\.csv$/);
  await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Model', exact: true }).click();
  await page.getByRole('table', { name: 'Atlas spend' }).getByRole('columnheader', { name: 'Model' }).waitFor();
  const [models] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  assert.match(models.suggestedFilename(), /^spend_atlas_\d{4}-\d{2}_by-model\.csv$/);
  // Settings opens on the name, on one line with its Save; the limits' Save waits for a change.
  await openAt(page, `/settings/?ws=${atlasId}`);
  const name = page.getByRole('region', { name: 'Name' });
  assert.ok(await oneLine(name.getByLabel('Name'), name.getByRole('button', { name: 'Save' }), name.getByRole('button', { name: 'Copy as curl' })), 'name, Save and curl on one line');
  const limits = page.getByRole('region', { name: "Atlas's limits" });
  assert.ok((await name.boundingBox()).y < (await limits.boundingBox()).y, 'the name comes first');
  assert.equal(await limits.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
  // Pausing sits with archiving, in Settings.
  const danger = page.getByRole('region', { name: 'Pause and archive' });
  await danger.getByRole('button', { name: 'Pause Atlas' }).click();
  await page.getByLabel('Why (optional)').fill('security review');
  await page.getByRole('button', { name: 'Review the pause' }).click();
  const review = page.getByRole('alertdialog', { name: 'Pause Atlas?' });
  await review.getByText(/Its 1 key stops working right away\. Running requests finish\. Nothing is deleted/).waitFor();
  await review.getByText('Atlas app stops working').waitFor();
  await shot(page, 'self-host-07-pause-review');
  await review.getByRole('button', { name: 'Pause Atlas' }).click();
  await review.waitFor({ state: 'detached' });
  // Every page of Atlas says so above it.
  await page.locator('#page-settings > .um-banner').filter({ hasText: "'security review'" }).waitFor();
  await openAt(page, `/api-keys/?ws=${atlasId}`);
  await page.locator('#page-api-keys > .um-banner').filter({ hasText: /^Paused .*'security review'$/ }).waitFor();
  await page.getByRole('row').filter({ hasText: 'Atlas app' }).getByText('Suspended').waitFor();
  await shot(page, 'self-host-08-paused');
  // Paused, Settings says so where the switch was, with Resume in its place.
  await openAt(page, `/settings/?ws=${atlasId}`);
  await danger.getByText(/'security review'/).waitFor();
  await danger.getByRole('button', { name: 'Resume' }).click();
  await danger.getByRole('button', { name: 'Pause Atlas' }).waitFor();
  await page.locator('#page-settings > .um-banner').waitFor({ state: 'detached' });
});

onboardingTest('switching workspace keeps the page open, and starts the next workspace\'s view afresh', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const settings = await openAt(page, '/settings/?ws=ws_default');
  await settings.getByText('The workspace every install has. These settings apply to Default only.', { exact: true }).waitFor();
  await page.getByRole('region', { name: "Default's limits" }).waitFor();
  await settings.locator('.page-head-title').getByText('Default', { exact: true }).waitFor();
  await choose(page, 'Atlas');
  await page.getByRole('region', { name: "Atlas's limits" }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/settings/');
  // All workspaces' Settings is the defaults every key is held to.
  await choose(page, 'All workspaces');
  await page.getByRole('region', { name: 'Key defaults & limits' }).waitFor();
  await page.locator('.sb-nav').getByRole('link', { name: 'Settings', exact: true }).waitFor();
  await settings.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  await settings.locator('.page-head-title').getByText('All workspaces', { exact: true }).waitFor();
  // A month chosen in one workspace is that workspace's: the next opens on this month.
  await page.locator('.sb-nav').getByRole('link', { name: 'Spend & budgets', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/spend/' && url.searchParams.get('ws') === 'all');
  const month = page.getByLabel('Month', { exact: true });
  const current = await month.inputValue();
  const earlier = await month.locator('option').nth(1).getAttribute('value');
  await month.selectOption(earlier);
  await page.waitForURL((url) => url.searchParams.get('month') === earlier);
  await choose(page, 'Atlas');
  await page.waitForURL((url) => url.pathname === '/spend/' && !url.searchParams.has('month'));
  await page.locator('#page-spend').getByText('Spend and budgets for Atlas:', { exact: false }).waitFor();
  assert.equal(await page.getByLabel('Month', { exact: true }).inputValue(), current);
  // Opening a workspace from the Workspaces page chooses it, on its Settings.
  await openAt(page, '/workspaces/');
  await page.getByRole('row').filter({ hasText: 'Default' }).getByText('Default', { exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/settings/' && url.searchParams.get('ws') === 'ws_default');
  await page.getByRole('button', { name: 'Workspace: Default', exact: true }).waitFor();
});

onboardingTest('dashboard headings show the selected workspace or the page’s own scope', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlas = await workspaceId('Atlas');
  const cases = [
    ['/', 'Welcome to Tokedex', null],
    ['/observability/', 'Observability', 'Atlas'],
    ['/usage/', 'Usage', 'Atlas'],
    ['/spend/', 'Spend & budgets', 'Atlas'],
    ['/api-keys/', 'API keys', 'Atlas'],
    ['/playground/', 'Playground', 'Atlas'],
    ['/settings/', 'Settings', 'Atlas'],
    ['/providers/', 'Providers', 'Shared by all workspaces · showing Atlas'],
    ['/models/', 'Models & Routing', 'Shared by all workspaces · showing Atlas'],
    ['/pricing/', 'Pricing', 'Shared by all workspaces'],
    ['/workspaces/', 'Workspaces', 'All workspaces'],
    ['/members/', 'Members', 'Atlas'],
    ['/members/?workspace=all', 'Members', 'All workspaces'],
    ['/events/', 'Audit log', 'All workspaces'],
    [`/events/?workspace=${atlas}`, 'Audit log', 'Atlas'],
    ['/account/', 'Account', 'Gateway-wide'],
  ];
  for (const [path, title, label] of cases) {
    const url = new URL(path, base);
    url.searchParams.set('ws', atlas);
    await page.goto(url.href);
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    if (label === null) {
      assert.equal(await page.locator('.home-welcome .chip').count(), 0, 'the welcome heading does not repeat the sidebar workspace');
    } else {
      const heading = page.locator('.page-head-title').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
      await heading.getByText(label, { exact: true }).waitFor();
    }
  }
  await openAt(page, `/alerts/?ws=${atlas}`);
  const alerts = page.locator('#page-alerts .page-head-title');
  await alerts.getByText('Atlas', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Delivery', exact: true }).click();
  await alerts.getByText('Gateway-wide', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Inbox', exact: true }).click();
  await alerts.getByText('Atlas', { exact: true }).waitFor();
});

onboardingTest('with every workspace chosen, Create key asks which workspace first, then makes the key there without leaving the page', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/?ws=all');
  const keys = page.getByRole('table', { name: 'Keys' });
  await keys.waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  const ask = page.getByRole('dialog', { name: 'Create a key in which workspace?' });
  const where = ask.getByLabel('Workspace', { exact: true });
  const offered = await where.locator('option').allInnerTexts();
  for (const name of ['Default', 'Atlas']) assert.ok(offered.includes(name), `${name} in ${offered.join(', ')}`);
  assert.ok(!offered.includes('Scratch'), 'never an archived workspace');
  await where.selectOption({ label: 'Atlas' });
  await ask.getByRole('button', { name: 'Continue', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Atlas' });
  // Its template names it once Atlas's own read lands, a moment after the drawer opens.
  const nameField = drawer.getByLabel('Name', { exact: true });
  await nameField.waitFor();
  await page.waitForFunction((field) => field.value !== '', await nameField.elementHandle());
  const name = await nameField.inputValue();
  await drawer.getByRole('button', { name: 'Create key', exact: true }).click();
  const shown = page.getByRole('alertdialog', { name: 'Save your new key' });
  await shown.getByRole('button', { name: 'Copy key' }).click();
  await shown.getByRole('button', { name: 'Done' }).click();
  await shown.waitFor({ state: 'detached' });
  assert.deepEqual([new URL(page.url()).pathname, new URL(page.url()).searchParams.get('ws')], ['/api-keys/', 'all']);
  await keys.getByRole('row').filter({ hasText: name }).getByRole('cell', { name: 'Atlas', exact: true }).waitFor();
});

onboardingTest('on a phone the workspace pages keep a budget on one line and empty messages inside their card', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/settings/?ws=all');
  for (const resize of [desktop, phone]) {
    await resize(page);
    // The selector stays in reach on a phone, its name kept for whoever hears it.
    await page.getByRole('button', { name: 'Workspace: All workspaces', exact: true }).waitFor();
    for (const label of ['Maximum allowed per-key default', 'Budget for everything', 'Default budget per API key']) {
      const amount = page.getByLabel(`${label} (USD)`, { exact: true });
      const window = page.getByLabel(`${label}: window`, { exact: true });
      await amount.waitFor();
      const original = await amount.inputValue();
      const prefix = amount.locator('..').locator('.budget-currency');
      for (const value of ['', '0.01']) {
        await amount.fill(value);
        assert.equal(await prefix.innerText(), '$', `${label} keeps a dollar sign when ${value === '' ? 'empty' : 'filled'}`);
        assert.equal(await prefix.isVisible(), true);
        assert.equal(await amount.inputValue(), value, 'the currency symbol is not part of the editable value');
        assert.ok(await oneLine(prefix, amount, window), 'dollar sign, amount and window share one line');
        const [symbol, input, period] = await Promise.all([prefix.boundingBox(), amount.boundingBox(), window.boundingBox()]);
        const padding = await amount.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft));
        assert.ok(symbol.x + symbol.width <= input.x + padding, 'the dollar sign stays before the editable number');
        assert.ok(symbol.x >= 0 && period.x + period.width <= page.viewportSize().width, 'the currency field fits the viewport');
      }
      await amount.fill(original);
    }
    if (resize === phone) await page.getByLabel('Default budget per API key (USD)', { exact: true }).evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot(page, resize === desktop ? 'self-host-08b-budget-currency-desktop' : 'self-host-08b-budget-currency-phone');
  }
  await openAt(page, '/api-keys/?ws=all');
  await page.getByRole('table', { name: 'Keys' }).waitFor();
  await page.getByLabel('Status', { exact: true }).selectOption({ label: 'Revoked' });
  const empty = page.getByRole('heading', { name: 'No keys match these filters.' });
  await empty.waitFor();
  const [message, card] = await Promise.all([empty.boundingBox(), page.locator('.card', { has: page.getByRole('table', { name: 'Keys' }) }).boundingBox()]);
  assert.ok(message.x + message.width <= card.x + card.width, 'the message wraps inside the card');
  await shot(page, 'self-host-08b-phone');
});

// ── A read-only teammate ───────────────────────────────────────────────────

teamTest('a teammate invited as Atlas\'s Viewer reads Atlas alone, read-only: its keys, its cost and budget, and its policy', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  // Members, narrowed to Atlas, is where its people are managed and invited.
  await openAt(page, `/members/?workspace=${atlasId}`);
  await page.getByRole('group', { name: 'Workspace', exact: true }).getByRole('button', { name: 'Atlas', pressed: true }).waitFor();
  await page.getByRole('table', { name: 'People in Atlas' }).waitFor();
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  const drawer = page.getByRole('dialog', { name: 'Invite a teammate to Atlas' });
  await drawer.getByRole('radio', { name: /^Viewer/ }).check();
  await drawer.getByText("Read-only: Atlas's keys, usage, spend and limits").waitFor();
  await drawer.getByLabel('Their email (optional)').fill(TEAMMATE.email);
  await drawer.getByRole('button', { name: 'Create invite link' }).click();
  await drawer.getByText(/Send this link to jo@home-lab\.example\. It works once, expires .+, and lets anyone holding it join Atlas as Viewer\./).waitFor();
  const link = await drawer.getByLabel('Invite link').inputValue();
  const jo = await openPage(t, browser, base);
  await jo.goto(link);
  await jo.getByRole('heading', { name: "You're invited" }).waitFor();
  await jo.getByLabel('Your name').fill(TEAMMATE.name);
  await jo.getByLabel('Choose a password').fill(TEAMMATE.password);
  await jo.getByRole('button', { name: 'Accept and sign in' }).click();
  await jo.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  // Atlas is the one workspace they see, so it is the one chosen: the selector offers it alone, with no All workspaces and no New workspace.
  const chosen = jo.getByRole('button', { name: 'Workspace: Atlas', exact: true });
  await chosen.waitFor();
  await chosen.click();
  const menu = jo.getByRole('menu', { name: 'Choose a workspace' });
  assert.deepEqual(await menu.locator('.scope-item-name').allInnerTexts(), ['Atlas']);
  assert.equal(await menu.getByRole('menuitem', { name: 'New workspace' }).count(), 0);
  assert.equal(await menu.getByRole('menuitem', { name: 'Manage workspaces' }).count(), 0, 'workspace-only readers cannot open the organization list');
  await jo.keyboard.press('Escape');
  const navigation = jo.getByRole('navigation', { name: 'Main navigation' });
  const pages = await navigation.getByRole('group', { name: 'Atlas', exact: true }).getByRole('link').allTextContents();
  for (const name of ['API keys', 'Spend & budgets', 'Settings']) assert.ok(pages.includes(name), `${name} in ${pages.join(', ')}`);
  assert.equal(await navigation.getByRole('link', { name: 'Workspaces', exact: true }).count(), 0, 'no page of every workspace');
  // The cost and the budget's size, as anyone who reads Atlas sees them, with the budgets that apply there.
  await openAt(jo, `/spend/?ws=${atlasId}`);
  await jo.getByRole('region', { name: 'Spend this month' }).getByText(/^\$\d+\.\d{2} of \$10 this month$/).waitFor();
  await jo.getByRole('table', { name: 'Budgets that apply here' }).getByRole('row').filter({ hasText: 'Atlas' }).first().waitFor();
  await jo.getByRole('columnheader', { name: 'Cost' }).waitFor();
  assert.equal(await jo.getByRole('button', { name: '+ Set budget' }).count(), 0, 'a viewer sets no budget');
  await shot(jo, 'self-host-09-viewer-spend');
  // Atlas's keys, not only their own (they have none), each opened to read and nothing more.
  await openAt(jo, `/api-keys/?ws=${atlasId}`);
  await jo.getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  assert.equal(await jo.getByRole('button', { name: 'Create key' }).count(), 0);
  assert.equal(await jo.getByRole('table', { name: 'What keys in Atlas are held to' }).count(), 0, 'a viewer reads them in Settings, not twice');
  await jo.getByRole('row').filter({ hasText: 'Atlas app' }).getByText('Atlas app', { exact: true }).click();
  const key = jo.getByRole('dialog', { name: 'Atlas app' });
  await key.getByText('Held by', { exact: true }).waitFor();
  for (const name of ['Rotate', 'Disable', 'Revoke', 'Save']) assert.equal(await key.getByRole('button', { name, exact: true }).count(), 0, `no ${name}`);
  await key.getByRole('button', { name: 'Close drawer' }).click();
  await key.waitFor({ state: 'detached' });
  // Its Settings, read-only, the budget said once where it would be set.
  await openAt(jo, `/settings/?ws=${atlasId}`);
  await jo.getByRole('table', { name: 'What keys in Atlas are held to' }).waitFor();
  await jo.getByRole('region', { name: 'Budget', exact: true }).getByText(/^Atlas's own monthly budget: \$10\.00\./).waitFor();
  assert.equal(await jo.getByText(/^Atlas's own monthly budget/).count(), 1);
  await jo.getByRole('link', { name: 'Policy reference (opens in a new tab)', exact: true }).waitFor();
  await jo.getByText('Ask an org Admin or a workspace admin to change these.').waitFor();
  assert.equal(await jo.getByRole('button', { name: 'Save' }).count(), 0, 'nothing to change');
  assert.equal(await jo.getByRole('region', { name: 'Pause and archive' }).count(), 0, 'no pause or archive');
  await shot(jo, 'self-host-10-viewer-settings');
});

teamTest('a teammate invited as Atlas\'s Developer reads what their keys are held to exactly once, in Settings, read-only', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  await openAt(page, `/members/?workspace=${atlasId}`);
  await page.getByRole('table', { name: 'People in Atlas' }).waitFor();
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  const drawer = page.getByRole('dialog', { name: 'Invite a teammate to Atlas' });
  await drawer.getByRole('radio', { name: /^Developer/ }).check();
  await drawer.getByLabel('Their email (optional)').fill(DEVELOPER.email);
  await drawer.getByRole('button', { name: 'Create invite link' }).click();
  const link = await drawer.getByLabel('Invite link').inputValue();
  const sam = await openPage(t, browser, base);
  await sam.goto(link);
  await sam.getByRole('heading', { name: "You're invited" }).waitFor();
  await sam.getByLabel('Your name').fill(DEVELOPER.name);
  await sam.getByLabel('Choose a password').fill(DEVELOPER.password);
  await sam.getByRole('button', { name: 'Accept and sign in' }).click();
  await sam.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await sam.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  // The limits are in Settings, once, and theirs to read, not change; the API keys page does not repeat them.
  await sam.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await sam.waitForURL((url) => url.pathname === '/settings/' && url.searchParams.get('ws') === atlasId);
  const heldTo = sam.getByRole('table', { name: 'What keys in Atlas are held to' });
  await heldTo.waitFor();
  assert.equal(await heldTo.count(), 1);
  // A value no layer sets reads "Built-in", never "Default"; the models are Model access's, beneath, not a row here.
  const rows = await heldTo.locator('tbody td:nth-child(1)').allInnerTexts();
  const setBy = await heldTo.locator('tbody td:nth-child(3)').allInnerTexts();
  assert.ok(setBy.includes('Built-in'), `a value no layer sets is Built-in: ${setBy.join(', ')}`);
  assert.equal(rows.includes('Models'), false, `no Models row: ${rows.join(', ')}`);
  assert.equal(await sam.getByRole('button', { name: 'Save' }).count(), 0, 'nothing to change');
  // Model access is said, not offered: Atlas keeps to the models its guardrail lists.
  const access = sam.getByRole('region', { name: 'Model access' });
  await access.getByText("Only the models listed by Atlas's guardrail. New models stay off here until they are listed.", { exact: true }).waitFor();
  assert.equal(await access.getByRole('radio').count(), 0);
  await openAt(sam, `/api-keys/?ws=${atlasId}`);
  await sam.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  assert.equal(await heldTo.count(), 0);
});

teamTest('a workspace\'s identity-provider groups are in its Settings, and its Members view points there', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  // No provider signs anyone in to this gateway, so a bound group is what shows them: Atlas's reply carries one.
  await page.route((url) => url.pathname === `/control/v1/workspaces/${atlasId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), idpBindings: [{ providerId: 'fixture-idp', group: 'fixture-team', role: 'developer' }] } });
  });
  const settings = await openAt(page, `/settings/?ws=${atlasId}`);
  const groups = settings.getByRole('region', { name: 'Identity-provider groups' });
  await groups.getByText('fixture-team', { exact: true }).waitFor();
  await groups.getByText('No one signs in through fixture-idp here: this group brings nobody in').waitFor();
  const members = await openAt(page, `/members/?workspace=${atlasId}`);
  await members.getByRole('table', { name: 'People in Atlas' }).waitFor();
  const pointer = members.getByRole('link', { name: 'Settings', exact: true });
  await pointer.waitFor();
  assert.equal(await pointer.getAttribute('href'), `/settings/?ws=${atlasId}`);
  assert.equal(await members.getByRole('region', { name: 'Identity-provider groups' }).count(), 0, 'bound in Settings alone');
});

teamTest('a group edit that leaves the page to confirm it is you comes back staged, and nothing is saved', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  await page.route((url) => url.pathname === `/control/v1/workspaces/${atlasId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), idpBindings: [{ providerId: 'fixture-idp', group: 'fixture-team', role: 'developer' }] } });
  });
  const sent = [];
  await page.route((url) => url.pathname === `/control/v1/workspaces/${atlasId}/idp-bindings`, async (route) => {
    sent.push(new URL(route.request().url()).search);
    return route.fulfill({ status: 403, json: { error: { message: 'confirm it is you: sign in again to continue', type: 'invalid_request_error', code: 'reauthentication_required' } } });
  });
  const settings = await openAt(page, `/settings/?ws=${atlasId}`);
  const groups = settings.getByRole('region', { name: 'Identity-provider groups' });
  await groups.getByRole('button', { name: 'Remove group fixture-team' }).click();
  await groups.getByRole('button', { name: 'Save groups' }).click();
  await page.getByRole('dialog', { name: "Confirm it's you" }).waitFor();
  // Confirming through an identity provider leaves the page and comes back to it: a full load.
  await page.reload();
  await groups.getByText('No group brings people into Atlas yet.', { exact: false }).waitFor();
  assert.equal(await groups.getByRole('button', { name: 'Save groups' }).isEnabled(), true, 'the removal is still staged');
  assert.deepEqual(sent, ['?dryRun=true'], 'only the preview was asked; nothing was saved');
});

teamTest('dark mode renders the workspace pages from the theme tokens', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await chooseTheme(page, 'Dark');
  await openAt(page, '/workspaces/');
  const background = await page.locator('#app-root').evaluate((element) => getComputedStyle(element).backgroundColor);
  assert.equal(background, 'rgb(13, 11, 18)');
  await shot(page, 'self-host-11-dark-workspaces');
});

// ── Budgets set outside the dashboard ──────────────────────────────────────

/** A control-plane call with the master key, as a script or `curl` makes it. */
/** The control API as the person signed in on `page`, as the dashboard calls it: some routes (invites) take no bearer. */
async function asSignedIn(page, method, path, body) {
  const me = await (await page.request.get(new URL('/control/v1/me', base).href)).json();
  const response = await page.request.fetch(new URL(path, base).href, {
    method,
    headers: { 'X-TOKEDEX-CSRF': me.csrfToken, origin: new URL(base).origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { data: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok(), `${method} ${path}: HTTP ${response.status()} ${text}`);
  return text === '' ? {} : JSON.parse(text);
}

async function control(method, path, body) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: HTTP ${response.status} ${text}`);
  return JSON.parse(text);
}

/** A workspace with a budget in `window`, as the API or a policy file makes one, and when the gateway says that budget resets. */
async function budgetedWorkspace(name, window, limit) {
  const created = await control('POST', '/control/v1/workspaces', { name, budget: { window, limit } });
  assert.deepEqual(created.budget, { window, limit });
  const budgets = await control('GET', `/control/v1/budgets?targetKind=workspace&targetId=${created.id}`);
  return { id: created.id, resetsAt: budgets.data[0]?.progress?.resetsAt ?? null };
}

teamTest('the open Spend page refreshes its budgets at UTC midnight and follows the current month unless a historical one is selected', async ({ t }) => {
  const page = await openPage(t, browser, base, { colorScheme: 'light' });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  // February 1, 2027 is a Monday, so the daily, weekly and monthly budgets all reset.
  const reset = Date.parse('2027-02-01T00:00:00.000Z');
  await page.clock.install({ time: reset - 60_000 });
  await page.clock.pauseAt(reset - 1_000);
  let rolled = false;
  const limits = { day: '2027-02-02T00:00:00.000Z', week: '2027-02-08T00:00:00.000Z', month: '2027-03-01T00:00:00.000Z' };
  const budgetPath = '/control/v1/budgets';
  const subjectPath = '/control/v1/spend/subject';
  const reportPath = `/control/v1/workspaces/${atlasId}/spend-report`;
  await page.route((url) => url.pathname === budgetPath, (route) => route.fulfill({ json: {
    data: Object.entries(limits).map(([window, nextReset]) => ({
      id: `rollover-${window}`,
      target: { kind: 'workspace', id: atlasId },
      window,
      limit: { amount: '1.00', currency: 'USD' },
      progress: {
        state: rolled ? 'ok' : 'exceeded',
        spent: { amount: rolled ? '0.00' : '1.00', currency: 'USD' },
        resetsAt: rolled ? nextReset : new Date(reset).toISOString(),
      },
    })),
  } }));
  await page.route((url) => url.pathname === reportPath, (route) => route.fulfill({ json: spendReply(new URL(route.request().url()), atlasId) }));

  await openAt(page, `/spend/?ws=${atlasId}`);
  const month = page.getByLabel('Month', { exact: true });
  const budgets = page.getByRole('table', { name: 'Budgets that apply here' });
  const refusing = budgets.getByText('Refusing now', { exact: true });
  await refusing.first().waitFor();
  assert.equal(await refusing.count(), 3);
  assert.equal(await month.inputValue(), '2027-01');
  await shot(page, 'spend-rollover-before');

  const repeats = [budgetPath, subjectPath, reportPath].map((path) => page.waitForRequest((request) => new URL(request.url()).pathname === path && request.headers()['x-tokedex-passive'] === '1'));
  rolled = true;
  await page.clock.runFor(1_000);
  const [, , readReport] = await Promise.all(repeats);
  assert.equal(new URL(readReport.url()).searchParams.get('period'), '2027-02');
  await refusing.first().waitFor({ state: 'detached' });
  assert.equal(await budgets.getByText('$0.00 of $1', { exact: true }).count(), 3);
  assert.equal(await month.inputValue(), '2027-02');
  await shot(page, 'spend-rollover-after');

  const manual = page.waitForRequest((request) => new URL(request.url()).pathname === reportPath && new URL(request.url()).searchParams.get('period') === '2027-01');
  await month.selectOption('2027-01');
  assert.equal((await manual).headers()['x-tokedex-passive'], undefined);
  const nextMonth = page.waitForRequest((request) => new URL(request.url()).pathname === reportPath && request.headers()['x-tokedex-passive'] === '1');
  // A tab whose timers did not run while it was asleep catches up on focus.
  await page.clock.setSystemTime(new Date('2027-03-01T00:00:00.000Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(new URL((await nextMonth).url()).searchParams.get('period'), '2027-01');
  assert.equal(await month.inputValue(), '2027-01');
  assert.equal(await month.locator('option').first().textContent(), 'March 2027 (to date)');
});

teamTest('Settings sets each of a workspace\'s limits in one place, says beside it what the organisation holds, and keeps a budget\'s window the API set', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const contract = await budgetedWorkspace('Contract', 'total', '20.00');
  assert.equal(contract.resetsAt, null);
  // A guardrail limit as a policy file or the API sets one: Settings does not edit it, and every save there leaves it as it is.
  await control('PUT', `/control/v1/workspaces/${contract.id}/guardrail`, { guardrail: { keyRpmMax: 60 } });
  await openAt(page, `/settings/?ws=${contract.id}`);
  const access = page.getByRole('region', { name: 'Model access' });
  const budget = page.getByRole('region', { name: 'Budget', exact: true });
  const policies = page.getByRole('region', { name: "Contract's policies" });
  await policies.waitFor();
  // The page reads top to bottom: the name, what keys can call, what Contract may spend, its policies, then pausing and archiving it.
  const sections = [page.getByRole('region', { name: 'Name' }), access, budget, policies, page.getByRole('region', { name: 'Pause and archive' })];
  const tops = [];
  for (const section of sections) tops.push((await section.boundingBox()).y);
  assert.deepEqual(tops, [...tops].sort((left, right) => left - right), 'Name, Model access, Budget, policies, Pause and archive');
  // Each setting is in one place: no table repeats the form, no second list of models, and no budget said twice.
  const settings = page.locator('#page-settings');
  assert.equal(await page.getByRole('region', { name: 'In force' }).count(), 0, 'whoever may change the limits reads them at their fields');
  assert.equal(await page.getByRole('region', { name: /^Guardrail for / }).count(), 0);
  assert.equal(await policies.getByRole('radio').count(), 0, 'models are Model access\'s alone');
  // A field's label holds its hints, so the rate is found by the start of its name.
  assert.equal(await settings.getByLabel('Requests a minute per key').count(), 1, 'one rate');
  assert.equal(await settings.getByLabel('Default budget per API key (USD)', { exact: true }).count(), 1, 'one keys\' default');
  assert.equal(await settings.getByLabel('Maximum allowed per-key default (USD)', { exact: true }).count(), 0, 'no cap beside the default its own admins set');
  assert.equal(await budget.getByLabel('Default budget per API key (USD)', { exact: true }).count(), 0, 'the keys\' default is beside the most a key may be given');
  assert.equal(await settings.getByText(/^Contract's own lifetime budget/).count(), 0, 'the budget is said in its field, once');
  // The rate the organisation holds Contract to is said at the rate's field, and where it changes, with every workspace in view.
  const rate = policies.locator('label.field', { hasText: 'Requests a minute per key' });
  await rate.getByText('In force: 60 a minute').waitFor();
  assert.equal(await rate.locator('.chip').innerText(), 'Organization, for Contract');
  await policies.getByText("The organization's own limits for Contract change in Policy as a file, with All workspaces selected.").waitFor();
  assert.equal(await policies.getByRole('link', { name: 'Policy as a file', exact: true }).getAttribute('href'), '/settings/?ws=all#policy-file');
  // Its window is on screen beside the amount, so it changes only when someone changes it.
  assert.equal(await budget.getByLabel("Contract's budget: window").inputValue(), 'total');
  await budget.getByText('Requests stop at this amount; running requests finish. It never resets.').waitFor();
  await shot(page, 'self-host-12-lifetime-budget');
  // The keys' default goes with the workspace's own rules: they go back as they are, and neither the budget nor the guardrail is sent.
  const put = (route, query) => (response) => response.request().method() === 'PUT' && response.url().endsWith(`/workspaces/${contract.id}/${route}${query}`);
  const reread = () => page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === `/control/v1/workspaces/${contract.id}`);
  await policies.getByLabel('Default budget per API key (USD)', { exact: true }).fill('5');
  const rulesDryRun = page.waitForResponse(put('rules', '?dryRun=true'));
  const rulesApplied = page.waitForResponse(put('rules', ''));
  const afterRules = reread();
  await policies.getByRole('button', { name: 'Save', exact: true }).click();
  const reviewed = await rulesDryRun;
  assert.deepEqual(reviewed.request().postDataJSON(), { rules: {}, keyBudgetDefault: { window: 'month', limit: '5.00' } });
  // A new key budget holds keys back, so the review asks before it applies.
  const { review } = await reviewed.json();
  assert.deepEqual([review.requiresAcknowledgment, review.budgetsLowered.map((entry) => entry.path.split('.').at(-1))], [true, ['keyBudgetDefault']]);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes', exact: true }).click();
  assert.equal((await rulesApplied).ok(), true);
  const stored = await control('GET', `/control/v1/workspaces/${contract.id}`);
  assert.deepEqual([stored.budget, stored.keyBudgetDefault?.limit, stored.guardrail.keyRpmMax], [{ window: 'total', limit: '20.00' }, '5.00', 60]);
  await afterRules;
  await page.waitForLoadState('networkidle');
  // The workspace's budget is the Budget card's alone: it goes back in its own window, with nothing else.
  await budget.getByLabel("Contract's budget (USD)", { exact: true }).fill('25');
  const budgetDryRun = page.waitForResponse(put('guardrail', '?dryRun=true'));
  const budgetApplied = page.waitForResponse(put('guardrail', ''));
  const afterBudget = reread();
  await budget.getByRole('button', { name: 'Save', exact: true }).click();
  const budgetReview = await budgetDryRun;
  assert.deepEqual(budgetReview.request().postDataJSON(), { budget: { window: 'total', limit: '25.00' } });
  if ((await budgetReview.json()).review.requiresAcknowledgment) await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes', exact: true }).click();
  assert.equal((await budgetApplied).ok(), true);
  const raised = await control('GET', `/control/v1/workspaces/${contract.id}`);
  assert.deepEqual([raised.budget, raised.keyBudgetDefault?.limit, raised.guardrail.keyRpmMax], [{ window: 'total', limit: '25.00' }, '5.00', 60]);
  // The page reads Contract again after the save, and draws its controls afresh from what it read.
  await afterBudget;
  await page.waitForLoadState('networkidle');
  assert.equal(await access.getByRole('radio', { name: /^Everything the organization connects/ }).isChecked(), true);
  await access.getByRole('radio', { name: /^Only listed models/ }).check();
  const save = access.getByRole('button', { name: 'Save model access', exact: true });
  assert.equal(await save.isDisabled(), true, 'a list must name a model');
  const first = access.getByRole('group', { name: 'Listed models' }).locator('label').first();
  const listed = await first.innerText();
  await first.getByRole('checkbox').check();
  const modelsDryRun = page.waitForResponse(put('guardrail', '?dryRun=true'));
  const modelsApplied = page.waitForResponse(put('guardrail', ''));
  await save.click();
  // The guardrail goes back whole, its rate as the API set it, with the list in it; the budgets are left as they are.
  assert.deepEqual(JSON.parse((await modelsDryRun).request().postData()), { guardrail: { models: [listed], keyRpmMax: 60 } });
  assert.equal((await modelsApplied).ok(), true);
  const narrowed = await control('GET', `/control/v1/workspaces/${contract.id}`);
  assert.deepEqual([narrowed.guardrail.models, narrowed.guardrail.keyRpmMax, narrowed.budget], [[listed], 60, { window: 'total', limit: '25.00' }]);
  await access.getByRole('radio', { name: /^Only listed models/, checked: true }).waitFor();
  // The choice does not wait on what Contract can call: with that read failing, it is still offered, and the reason is said beside it.
  const availabilityOf = (url) => url.pathname === `/control/v1/workspaces/${contract.id}/availability`;
  await page.route(availabilityOf, (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'The availability read failed.' } } }));
  try {
    await openAt(page, `/settings/?ws=${contract.id}`);
    await access.getByRole('alert').waitFor();
    assert.match(await access.getByRole('alert').innerText(), /The availability read failed\./);
    assert.equal(await access.getByRole('radio', { name: /^Only listed models/ }).isChecked(), true);
    assert.equal(await access.getByRole('button', { name: 'Save model access', exact: true }).count(), 1);
    assert.equal(await access.getByText('No model is restricted to other workspaces.').count(), 0, 'nothing said that the read would have told');
  } finally {
    await page.unroute(availabilityOf);
  }
  // A day, a week and a month each say the reset the gateway counts to, under the budget's field.
  for (const window of ['day', 'week', 'month']) {
    const workspace = await budgetedWorkspace(`Contract by the ${window}`, window, '5.00');
    await openAt(page, `/settings/?ws=${workspace.id}`);
    const hint = await page.getByRole('region', { name: 'Budget', exact: true }).locator('.field-hint').first().innerText();
    assert.ok(hint.endsWith(`Resets ${formatUtc(workspace.resetsAt)} (${formatLocal(workspace.resetsAt)}).`), `${window}: ${hint}`);
  }
});

// ── A key's own budgets ────────────────────────────────────────────────────

teamTest('the owner sets, changes, resets and removes a key\'s own budget on its Budget tab, and a developer reads the meter alone', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const minted = await control('POST', '/control/v1/inference-keys', { name: 'budgeted-app', allowedModels: null, expiresIn: '30d', owner: { kind: 'service', workspaceId: 'ws_default' } });
  const own = async () => (await control('GET', `/control/v1/budgets?targetKind=key&targetId=${minted.id}`)).data;
  const openBudgetTab = async () => {
    await openAt(page, `/api-keys/?ws=ws_default&key=${minted.id}&type=inference`);
    const drawer = page.getByRole('dialog', { name: 'budgeted-app' });
    await drawer.getByRole('tab', { name: 'Budget' }).click();
    await drawer.getByRole('heading', { name: 'Its own budgets' }).waitFor();
    return drawer;
  };
  let drawer = await openBudgetTab();
  assert.deepEqual(await own(), []);
  // A daily budget, in a window the key has none in: it replaces any per-key default there.
  await drawer.getByLabel('Add a budget: window').selectOption('day');
  await drawer.getByText('Counts from 00:00 UTC each day. Set here, it replaces any per-key default for a daily budget on this key', { exact: false }).waitFor();
  await drawer.getByLabel('Add a budget (USD)', { exact: true }).fill('5');
  await drawer.getByRole('button', { name: 'Save', exact: true }).click();
  const daily = drawer.getByRole('group', { name: 'The daily budget' });
  await daily.getByText('$5.00 a day · $0.00 spent').waitFor();
  await daily.getByText('Replaces the per-key default', { exact: true }).waitFor();
  const [set] = await own();
  assert.deepEqual([set.window, set.limit.amount, set.overridesDefaults], ['day', '5.000000', true]);
  assert.equal(await daily.getByRole('button', { name: 'Reset spend' }).count(), 0, 'nothing is counted to give back');
  await shot(page, 'self-host-13-key-own-budget');
  // A new limit, typed over the one it had; Escape there cancels it and leaves the drawer open, Enter saves it.
  await daily.getByRole('button', { name: 'Change' }).click();
  const limit = daily.getByLabel('New daily limit (USD)');
  assert.equal(await limit.inputValue(), '5');
  assert.equal(await daily.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true, 'the same amount is no change');
  await limit.press('Escape');
  await limit.waitFor({ state: 'detached' });
  assert.equal(await drawer.isVisible(), true, 'Escape in the editor leaves the drawer open');
  await daily.getByRole('button', { name: 'Change' }).click();
  await limit.fill('7');
  await limit.press('Enter');
  await daily.getByText('$7.00 a day · $0.00 spent').waitFor();
  assert.equal((await own())[0].limit.amount, '7.000000');
  // Spend counted on it (here a correction made with the API) is given back whole, once, with the reason chosen.
  await control('POST', `/control/v1/budgets/${set.id}/adjustments`, { amount: '1.50', reasonCode: 'correction' });
  drawer = await openBudgetTab();
  await drawer.getByRole('group', { name: 'The daily budget' }).getByText('$7.00 a day · $1.50 spent').waitFor();
  await drawer.getByRole('group', { name: 'The daily budget' }).getByRole('button', { name: 'Reset spend' }).click();
  const reset = page.getByRole('dialog', { name: "Reset this key's daily spend" });
  await reset.getByText('Give back the $1.50 this key has spent today, so its daily budget starts again from $0.00.', { exact: false }).waitFor();
  await reset.getByRole('radio', { name: /^A refund/ }).check();
  await shot(page, 'self-host-14-key-budget-reset');
  const counting = (await own())[0].progress.windowStart;
  const adjusted = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith(`/control/v1/budgets/${set.id}/adjustments`));
  await reset.getByRole('button', { name: 'Reset spend' }).click();
  const sent = await adjusted;
  assert.deepEqual(JSON.parse(sent.postData()), { amount: '-1.500000', reasonCode: 'refund', windowStart: counting }, 'for the window it was read in, and no other');
  assert.match(sent.headers()['idempotency-key'] ?? '', /^dash-[0-9a-f]{32}$/);
  await reset.waitFor({ state: 'detached' });
  await drawer.getByRole('group', { name: 'The daily budget' }).getByText('$7.00 a day · $0.00 spent').waitFor();
  assert.equal((await own())[0].progress.spent.amount, '0.000000');
  // Removed after a confirmation that says what stays.
  await drawer.getByRole('group', { name: 'The daily budget' }).getByRole('button', { name: 'Remove' }).click();
  const confirm = page.getByRole('alertdialog', { name: "Remove this key's $7.00 daily budget?" });
  await confirm.getByText('The spend it counted stays.', { exact: false }).waitFor();
  await confirm.getByRole('button', { name: 'Remove budget' }).click();
  await drawer.getByRole('group', { name: 'The daily budget' }).waitFor({ state: 'detached' });
  assert.deepEqual(await own(), []);
  await drawer.getByLabel('Add a budget: window').waitFor();
  // One removed elsewhere meanwhile: the refusal keeps the confirmation open with its reason, and the list reads again.
  const weekly = await control('POST', '/control/v1/budgets', { target: { kind: 'key', id: minted.id }, window: 'week', limit: '9' });
  drawer = await openBudgetTab();
  const weeklyRow = drawer.getByRole('group', { name: 'The weekly budget' });
  await weeklyRow.getByRole('button', { name: 'Remove' }).click();
  await control('DELETE', `/control/v1/budgets/${weekly.id}`);
  const gone = page.getByRole('alertdialog', { name: "Remove this key's $9.00 weekly budget?" });
  await gone.getByRole('button', { name: 'Remove budget' }).click();
  await gone.getByText('Not found', { exact: false }).waitFor();
  await weeklyRow.waitFor({ state: 'detached' });
  await gone.getByRole('button', { name: 'Cancel' }).click();

  // A developer reads their own key's meter, and is offered none of it.
  const sam = (await control('GET', '/control/v1/users?limit=200')).data.find((user) => user.email === DEVELOPER.email);
  const atlas = (await control('GET', '/control/v1/workspaces')).data.find((workspace) => workspace.name === 'Atlas');
  const offered = await control('POST', '/control/v1/inference-keys', { name: 'sam-agent', allowedModels: null, expiresIn: '30d', secretless: true, owner: { kind: 'personal', userId: sam.id, workspaceId: atlas.id } });
  const developer = await openPage(t, browser, base);
  await signInWithPassword(developer, base, DEVELOPER.email, DEVELOPER.password);
  await openAt(developer, `/api-keys/?ws=${atlas.id}&key=${offered.id}&type=inference`);
  const samsKey = developer.getByRole('dialog', { name: 'sam-agent' });
  await samsKey.getByRole('tab', { name: 'Budget' }).click();
  await samsKey.locator('.meter').waitFor();
  await developer.waitForLoadState('networkidle');
  assert.equal(await samsKey.getByRole('heading', { name: 'Its own budgets' }).count(), 0);
});

// ── Key hygiene where keys live ────────────────────────────────────────────

teamTest('the API keys page filters a workspace\'s keys to those outside its policy or expiring, from the address, and a developer lists only their own', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const hygiene = await control('POST', '/control/v1/workspaces', { name: 'Hygiene' });
  const service = { kind: 'service', workspaceId: hygiene.id };
  await control('POST', '/control/v1/inference-keys', { name: 'hygiene-forever', allowedModels: null, expiresIn: 'never', owner: service });
  await control('POST', '/control/v1/inference-keys', { name: 'hygiene-tomorrow', allowedModels: null, expiresIn: '1d', owner: service });
  // A 30-day limit, acknowledged without shortening: the key that never expires stays outside it.
  const { review } = await control('PUT', `/control/v1/workspaces/${hygiene.id}/guardrail?dryRun=true`, { guardrail: { maxKeyLifetimeDays: 30 } });
  await control('PUT', `/control/v1/workspaces/${hygiene.id}/guardrail`, { guardrail: { maxKeyLifetimeDays: 30 }, acknowledge: review.digest });
  const table = page.getByRole('table', { name: 'Keys in Hygiene' });
  const row = (name) => table.getByRole('row').filter({ hasText: name });
  /** The list once it shows exactly the keys named: the one that arrives, and the one that leaves. */
  const listsOnly = async (shown, gone) => {
    await row(shown).waitFor();
    await row(gone).waitFor({ state: 'detached' });
    const rows = await table.locator('tbody tr').allInnerTexts();
    assert.equal(rows.length, 1, rows.join(' | '));
  };

  await openAt(page, `/api-keys/?ws=${hygiene.id}`);
  await row('hygiene-forever').waitFor();
  await row('hygiene-tomorrow').waitFor();
  const outside = page.getByRole('checkbox', { name: 'Outside the policy' });
  await outside.click();
  await listsOnly('hygiene-forever', 'hygiene-tomorrow');
  assert.equal(await outside.isChecked(), true);
  assert.equal(await page.locator('label', { has: outside }).getAttribute('title'), 'Expire later than 30 days from now, or never');
  assert.equal(new URL(page.url()).searchParams.get('outsideLimits'), 'true');
  await shot(page, 'self-host-15-keys-outside-the-policy');
  // The box follows the address, which changes a moment after the click.
  await outside.click();
  await page.waitForURL((url) => !url.searchParams.has('outsideLimits'));
  await row('hygiene-tomorrow').waitFor();
  await row('hygiene-forever').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('outsideLimits'), null);

  // A link to the keys that expire soon opens with that filter on, and the other off.
  await openAt(page, `/api-keys/?ws=${hygiene.id}&expiring=7d`);
  await listsOnly('hygiene-tomorrow', 'hygiene-forever');
  assert.equal(await page.getByRole('checkbox', { name: 'Expiring in 7 days' }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: 'Outside the policy' }).isChecked(), false);

  // Atlas's Developer lists only their own keys there: a workspace key expiring soon is the owner's to see, not theirs.
  const atlas = (await control('GET', '/control/v1/workspaces')).data.find((workspace) => workspace.name === 'Atlas');
  await control('POST', '/control/v1/inference-keys', { name: 'atlas-tomorrow', allowedModels: null, expiresIn: '1d', owner: { kind: 'service', workspaceId: atlas.id } });
  await openAt(page, `/api-keys/?ws=${atlas.id}&expiring=7d`);
  await page.getByRole('table', { name: 'Keys in Atlas' }).getByRole('row').filter({ hasText: 'atlas-tomorrow' }).waitFor();
  const developer = await openPage(t, browser, base);
  await signInWithPassword(developer, base, DEVELOPER.email, DEVELOPER.password);
  await openAt(developer, `/api-keys/?ws=${atlas.id}&expiring=7d`);
  const theirs = developer.getByRole('table', { name: 'Keys in Atlas' });
  await theirs.waitFor();
  await developer.waitForLoadState('networkidle');
  assert.deepEqual(await theirs.getByRole('row').filter({ hasText: /atlas-tomorrow|Atlas app/ }).allInnerTexts(), [], 'no workspace key of Atlas is listed for its developer');
});

teamTest('a person\'s budget is set from their drawer on Members, in the workspace chosen and across every workspace, and Spend names them', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const sam = (await control('GET', `/control/v1/users?q=${encodeURIComponent(DEVELOPER.email)}`)).data[0];
  assert.equal(sam?.displayName, DEVELOPER.name);
  // A person's budget alert links here, to the drawer's Budget tab.
  await openAt(page, `/members/?ws=${atlasId}&user=${sam.id}&userTab=budget`);
  const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
  const inAtlas = drawer.getByRole('region', { name: 'In Atlas' });
  await inAtlas.getByText(`Caps what this person spends through their own keys in Atlas`, { exact: false }).waitFor();
  const across = drawer.getByRole('region', { name: 'Across every workspace' });
  await across.waitFor();

  await inAtlas.getByLabel('Add a budget (USD)', { exact: true }).fill('25');
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/control/v1/budgets');
  await inAtlas.getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await created).status(), 201);
  await inAtlas.getByText('$25.00 a month', { exact: false }).waitFor();
  await across.getByLabel('Add a budget (USD)', { exact: true }).fill('100');
  await across.getByLabel('Add a budget: window').selectOption('week');
  await across.getByRole('button', { name: 'Save', exact: true }).click();
  await across.getByText('$100.00 a week', { exact: false }).waitFor();
  await shot(page, 'self-host-16-person-budget');
  const set = (await control('GET', `/control/v1/budgets?targetKind=user&targetId=${sam.id}`)).data;
  assert.deepEqual(set.map((budget) => [budget.target, budget.window, budget.limit.amount]).sort((left, right) => left[1].localeCompare(right[1])), [
    [{ kind: 'user', id: sam.id, within: { kind: 'workspace', id: atlasId } }, 'month', '25.000000'],
    [{ kind: 'user', id: sam.id }, 'week', '100.000000'],
  ]);

  // Atlas's Spend lists both among the budgets that apply there, naming the person.
  await openAt(page, `/spend/?ws=${atlasId}`);
  const applied = page.getByRole('region', { name: 'Budgets that apply here' });
  await applied.getByRole('row').filter({ hasText: 'All of their keys in Atlas' }).filter({ hasText: DEVELOPER.name }).waitFor();
  await applied.getByRole('row').filter({ hasText: 'All of their keys, every workspace' }).filter({ hasText: DEVELOPER.name }).filter({ hasText: 'Organization-wide' }).waitFor();

  // Removed from the drawer, it is gone; the spend it counted stays.
  await openAt(page, `/members/?ws=${atlasId}&user=${sam.id}&userTab=budget`);
  await inAtlas.getByRole('button', { name: 'Remove', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: `Remove ${DEVELOPER.name}'s $25.00 monthly budget?` });
  await confirm.getByText('The spend it counted stays.', { exact: false }).waitFor();
  await confirm.getByRole('button', { name: 'Remove budget' }).click();
  await inAtlas.getByText('$25.00 a month', { exact: false }).waitFor({ state: 'detached' });
  assert.deepEqual((await control('GET', `/control/v1/budgets?targetKind=user&targetId=${sam.id}`)).data.map((budget) => budget.window), ['week']);
});

teamTest('Set budget chooses who is told of a key\'s alerts: the organization\'s admins, the key\'s holder, both or neither', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const sam = (await control('GET', `/control/v1/users?q=${encodeURIComponent(DEVELOPER.email)}`)).data[0];
  const minted = await control('POST', '/control/v1/inference-keys', { name: 'sam-told', allowedModels: null, expiresIn: '30d', secretless: true, owner: { kind: 'personal', userId: sam.id, workspaceId: atlasId } });
  const root = await openAt(page, `/spend/?ws=${atlasId}`);

  await root.getByRole('button', { name: '+ Set budget', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Set budget' });
  await drawer.getByRole('radiogroup', { name: 'What to cap' }).getByLabel(/^A key/).check();
  await drawer.getByLabel('Search keys', { exact: true }).fill('sam-told');
  await drawer.getByRole('list', { name: 'keys' }).getByRole('button').filter({ hasText: 'sam-told' }).click();
  await drawer.getByLabel('Limit (USD)', { exact: true }).fill('30');
  const told = drawer.getByRole('group', { name: 'Who is told' });
  const admins = told.getByLabel('Organization admins', { exact: true });
  const holder = told.getByLabel(DEVELOPER.name, { exact: true });
  await holder.waitFor();
  assert.deepEqual([await admins.isChecked(), await holder.isChecked()], [true, true], 'a new budget tells both');
  const summary = drawer.getByRole('region', { name: 'What this budget does' });
  await summary.getByText(`Alerts at 80% and 100% go to Organization admins and ${DEVELOPER.name}.`, { exact: false }).waitFor();
  await admins.uncheck();
  await summary.getByText(`Alerts at 80% and 100% go to ${DEVELOPER.name}.`, { exact: false }).waitFor();
  await summary.scrollIntoViewIfNeeded();
  // The drawer scrolls; its summary keeps its height rather than being squeezed to an empty box.
  assert.ok((await summary.boundingBox()).height > 80, 'the summary is shown whole');
  await shot(page, 'self-host-17a-set-budget-who-is-told');
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/control/v1/budgets');
  await drawer.getByRole('button', { name: 'Set budget', exact: true }).click();
  assert.equal((await created).status(), 201);
  const [budget] = (await control('GET', `/control/v1/budgets?targetKind=key&targetId=${minted.id}`)).data;
  assert.deepEqual(budget?.alertRecipients, ['person']);

  // Edited from its row, it opens on that choice; with neither ticked, its alerts are only on the Alerts page.
  const applied = page.getByRole('region', { name: 'Budgets that apply here' });
  await applied.getByRole('row').filter({ hasText: 'sam-told' }).getByRole('button', { name: 'Edit', exact: true }).click();
  const editing = page.getByRole('dialog', { name: 'Edit budget' });
  const again = editing.getByRole('group', { name: 'Who is told' });
  await again.getByLabel(DEVELOPER.name, { exact: true }).waitFor();
  assert.deepEqual([await again.getByLabel('Organization admins', { exact: true }).isChecked(), await again.getByLabel(DEVELOPER.name, { exact: true }).isChecked()], [false, true]);
  await again.getByLabel(DEVELOPER.name, { exact: true }).uncheck();
  await editing.getByRole('region', { name: 'What this budget does' }).getByText('Alerts at 80% and 100% show on the Alerts page only.', { exact: false }).waitFor();
  const changed = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/control/v1/budgets/${budget.id}`);
  await editing.getByRole('button', { name: 'Save budget', exact: true }).click();
  assert.equal((await changed).status(), 200);
  assert.deepEqual((await control('GET', `/control/v1/budgets/${budget.id}`)).alertRecipients, []);
  await control('DELETE', `/control/v1/budgets/${budget.id}`);
});

teamTest('Set budget caps a model in a workspace from Spend & budgets: alert only, then refusing, filtered by level, and removed', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const root = await openAt(page, `/spend/?ws=${atlasId}`);

  await root.getByRole('button', { name: '+ Set budget', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Set budget' });
  await drawer.getByRole('radiogroup', { name: 'What to cap' }).getByLabel(/^A model/).check();
  const models = drawer.getByRole('list', { name: 'models' });
  const first = models.getByRole('button').first();
  await first.waitFor();
  const model = (await first.locator('.row-strong').innerText()).trim();
  await first.click();
  await drawer.getByLabel('Limit (USD)', { exact: true }).fill('40');
  await drawer.getByRole('radiogroup', { name: 'When it is used up' }).getByLabel(/^Only alert/).check();
  const summary = drawer.getByRole('region', { name: 'What this budget does' });
  await summary.getByText(`Calls to ${model} in Atlas can cost up to $40.00 a month in total, whoever makes them.`).waitFor();
  await summary.getByText('Once it is used up, requests keep going: it only alerts. Alerts at 80% and 100% go to Atlas admins.', { exact: false }).waitFor();
  // A model's budget is about no one person: only its admins may be told.
  const told = drawer.getByRole('group', { name: 'Who is told' });
  assert.deepEqual(await told.getByRole('checkbox').evaluateAll((boxes) => boxes.map((box) => [box.parentElement?.textContent, box.checked])), [['Atlas admins', true]]);
  await shot(page, 'self-host-17-set-model-budget');
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/control/v1/budgets');
  await drawer.getByRole('button', { name: 'Set budget', exact: true }).click();
  assert.equal((await created).status(), 201);
  await root.getByText(`Budget set for ${model}: $40.00 a month.`).waitFor();
  const [budget] = (await control('GET', `/control/v1/budgets?targetKind=model&targetId=${encodeURIComponent(model)}`)).data;
  assert.deepEqual([budget?.target, budget?.onLimit, budget?.alertThresholds, budget?.alertRecipients, budget?.limit.amount], [{ kind: 'model', id: model, within: { kind: 'workspace', id: atlasId } }, 'alert', [80, 100], ['admins'], '40.000000']);

  // Among the budgets that apply in Atlas, under Models.
  const applied = page.getByRole('region', { name: 'Budgets that apply here' });
  await applied.getByRole('group', { name: 'Show budgets' }).getByRole('button', { name: /^Models 1$/ }).click();
  const row = applied.getByRole('row').filter({ hasText: model });
  await row.filter({ hasText: 'everyone in Atlas' }).filter({ hasText: 'Only alert' }).waitFor();
  assert.equal(await applied.getByRole('row').filter({ hasText: 'Person' }).count(), 0, 'only model budgets under Models');

  // Changed from its row: it now refuses.
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  const editing = page.getByRole('dialog', { name: 'Edit budget' });
  await editing.getByLabel('Limit (USD)', { exact: true }).fill('60');
  await editing.getByRole('radiogroup', { name: 'When it is used up' }).getByLabel(/^Refuse new requests/).check();
  const changed = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/control/v1/budgets/${budget.id}`);
  await editing.getByRole('button', { name: 'Save budget', exact: true }).click();
  assert.equal((await changed).status(), 200);
  await row.filter({ hasText: 'Refuse new requests' }).filter({ hasText: '$60 a month' }).waitFor();

  // Removed from the drawer; the spend it counted stays.
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('dialog', { name: 'Edit budget' }).getByRole('button', { name: 'Remove budget', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: /^Remove the \$60\.00 a month budget on / });
  await confirm.getByText('The spend it counted stays', { exact: false }).waitFor();
  await confirm.getByRole('button', { name: 'Remove budget' }).click();
  await root.getByText(`Budget removed from ${model}.`).waitFor();
  assert.deepEqual((await control('GET', `/control/v1/budgets?targetKind=model&targetId=${encodeURIComponent(model)}`)).data, []);
});

teamTest('an existing member’s invite refusal opens their access in the chosen workspace and preserves their other roles', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const person = (await control('GET', `/control/v1/users?q=${encodeURIComponent(TEAMMATE.email)}`)).data.find((user) => user.email === TEAMMATE.email);
  assert.ok(person, 'the teammate already has an account');
  const before = (await control('GET', `/control/v1/users/${person.id}`)).assignments;
  const workspace = await control('POST', '/control/v1/workspaces', { name: 'Existing member handoff' });
  await openAt(page, `/members/?ws=${workspace.id}`);
  // The page first renders everyone while the workspace list loads. Wait for the requested scope before opening its invite.
  await page.getByRole('group', { name: 'Workspace', exact: true }).getByRole('button', { name: 'Existing member handoff', exact: true, pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Invite teammate', exact: true }).click();
  const invite = page.getByRole('dialog', { name: 'Invite a teammate to Existing member handoff', exact: true });
  await invite.getByLabel('Their email (optional)').fill(TEAMMATE.email);
  let submissions = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/invites') submissions += 1;
  });
  let releaseReply;
  const heldReply = new Promise((resolve) => { releaseReply = resolve; });
  let requestReachedGateway;
  const reachedGateway = new Promise((resolve) => { requestReachedGateway = resolve; });
  await page.route('**/control/v1/invites', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    requestReachedGateway();
    await heldReply;
    await route.fulfill({ response });
  });
  await invite.getByRole('button', { name: 'Create invite link', exact: true }).click();
  await reachedGateway;
  try {
    assert.equal(await invite.getByLabel('Their email (optional)').isDisabled(), true, 'a delayed refusal cannot be attached to a different email');
  } finally {
    releaseReply();
  }
  const handoff = invite.getByRole('link', { name: 'Open member’s access', exact: true });
  await handoff.click();
  const access = page.getByRole('dialog', { name: TEAMMATE.name, exact: true });
  await access.getByRole('tab', { name: 'Access', selected: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('ws'), workspace.id);
  await access.getByLabel('Add to a workspace', { exact: true }).locator(`option[value="${workspace.id}"]`).waitFor({ state: 'attached' });
  assert.equal(await access.getByLabel('Add to a workspace', { exact: true }).inputValue(), workspace.id);
  assert.equal(await access.getByRole('button', { name: 'Save access', exact: true }).isDisabled(), true, 'opening the hand-off has not changed access');
  await access.getByRole('button', { name: 'Add', exact: true }).click();
  await access.getByRole('button', { name: 'Save access', exact: true }).click();
  await access.getByText('Access saved.', { exact: true }).waitFor();
  const after = (await control('GET', `/control/v1/users/${person.id}`)).assignments;
  const roles = (assignments) => assignments.map(({ role, scope, expiresAt }) => ({ role, scope, expiresAt }));
  assert.deepEqual(roles(after.filter((assignment) => assignment.scope.workspaceId !== workspace.id)), roles(before), 'other roles and their expiry remain unchanged');
  assert.equal(after.filter((assignment) => assignment.scope.workspaceId === workspace.id && assignment.role === 'workspace_developer').length, 1);
  assert.equal(submissions, 1, 'the refused invitation is submitted once; recovery changes access instead of submitting it again');
  await shot(page, 'self-host-18-existing-member-handoff');
});

teamTest('the selector finds a workspace by name once there are more than its list shows', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // Enough open workspaces for the search, made here: this test runs last, so no earlier list counts them.
  const open = (await control('GET', '/control/v1/workspaces')).data.filter((workspace) => workspace.status !== 'archived');
  for (let at = open.length; at <= 8; at += 1) await control('POST', '/control/v1/workspaces', { name: `Search check ${at}` });
  const atlasId = await workspaceId('Atlas');
  await openAt(page, '/api-keys/?ws=ws_default');
  await selector(page).click();
  const menu = page.getByRole('menu', { name: 'Choose a workspace' });
  await menu.waitFor();
  const search = page.getByRole('searchbox', { name: 'Find a workspace' });
  assert.equal(await search.evaluate((element) => element === document.activeElement), true, 'the search takes focus as the menu opens');
  // The list scrolls under the search; All workspaces and the actions stay put.
  assert.ok(await menu.locator('.scope-options').evaluate((element) => element.scrollHeight > element.clientHeight), 'more workspaces than the list shows at once');
  await search.fill('atl');
  assert.deepEqual(await menu.getByRole('group', { name: 'Your workspaces' }).locator('.scope-item-name').allInnerTexts(), ['Atlas']);
  assert.equal(await menu.getByRole('group', { name: 'Organization overview' }).getByRole('menuitemradio').count(), 1, 'All workspaces is always offered');
  await search.fill('no such workspace');
  await menu.getByRole('status').getByText('No workspace matches “no such workspace”.', { exact: true }).waitFor();
  assert.equal(await menu.getByRole('group', { name: 'Your workspaces' }).getByRole('menuitemradio').count(), 0);
  // Down from the search reaches the menu; Escape closes it.
  await search.fill('');
  await page.keyboard.press('ArrowDown');
  assert.equal(await menu.getByRole('menuitemradio').first().evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  // Opened again, the search starts empty; Enter chooses the first workspace it found.
  await selector(page).click();
  assert.equal(await search.inputValue(), '');
  await search.fill('ATLAS ');
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') === atlasId);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await shot(page, 'self-host-19-selector-search');
});
