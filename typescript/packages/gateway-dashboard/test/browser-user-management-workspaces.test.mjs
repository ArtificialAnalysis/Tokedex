// The workspace pages in a real browser, each test on a gateway of its own. It
// walks a self-hoster's first run, a second workspace they archive and find
// again, the project workspaces they add (and the models a Sandbox starts
// with, from a price list answered in place of the gateway's), switch between
// with the selector at the top of the sidebar, and whose spend they review, a
// teammate who reads one of them, workspace budgets the API set in windows the
// dashboard's own forms never choose, a key's own budget set, changed, reset
// and removed from its drawer, and the API keys page filtered to the keys
// outside a workspace's policy or about to expire. Model calls other than
// listing models are refused in the browser, so no provider is reached; every
// page records CSP violations and uncaught errors, and a test fails on any.
//
//   TOKEDEX_TEST_SCREENSHOTS     a directory for screenshots, optional

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { expect, seeded, test as isolatedTest } from './node-test-context.mjs';
import { settled } from './settled.mjs';
import { SOLO_VOCABULARY_PATTERN, formatLocal, formatUtc, parseCatalogueModels } from '../src/user-management/shared.ts';
import { newWorkspaceBody, parseCreatedWorkspace } from '../src/user-management/workspaces.ts';
import { chooseTheme, createFirstOwner, holdRefresh, literally, masterKeyApi, openAccount, openPage, readableText, signInWithKey, signInWithPassword, soloVocabularyViolations, themeControl } from './user-management-harness.mjs';

const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const OWNER = { name: 'Fatima', email: 'fatima@home-lab.example', password: 'saffron lantern harbour kettle' };
const TEAMMATE = { name: 'Jo Reviewer', email: 'jo@home-lab.example', password: 'copper meadow violin orbit' };
const DEVELOPER = { name: 'Sam Builder', email: 'sam@home-lab.example', password: 'pebble orchard lantern quiet' };
const ATLAS_FORM = { name: 'Atlas', purpose: 'project', monthlyBudget: '10', maxKeyLifetimeDays: '90' };

/** The Spend report's CSV columns, as the gateway writes them. */
const SPEND_CSV_HEADER = 'period,name,workspace_id,workspace_slug,workspace_name,key_id,key_name,key_kind,person,held_by,model,calls,unpriced_calls,estimated_calls,input_tokens,cached_input_tokens,output_tokens,cost_usd,previous_cost_usd';

// The test's own gateway and browser.
let base;
let key;
let browser;
const test = isolatedTest.extend({
  installed: [
    async ({ gateway, browser: launched }, use) => {
      ({ base, masterKey: key } = gateway);
      browser = launched;
      await use(gateway);
    },
    { auto: true },
  ],
});
/** Archives a workspace, through the gateway's review. */
async function archive(id, call = control) {
  const { review } = await call('POST', `/control/v1/workspaces/${id}/archive?dryRun=true`, {});
  await call('POST', `/control/v1/workspaces/${id}/archive`, { acknowledge: review.digest });
}

const seedOwner = (gateway) => createFirstOwner(gateway, OWNER);
/**
 * An install its Owner has used a while: a key in the Default workspace, a
 * project workspace, Atlas, with its first key, and another, Scratch, archived.
 */
async function seedAtlas(gateway) {
  await seedOwner(gateway);
  const { control: call, invited } = await masterKeyApi(gateway);
  await call('POST', '/control/v1/inference-keys', { name: 'Claude Code', allowedModels: null, expiresIn: '30d', owner: { kind: 'service', workspaceId: 'ws_default' } });
  const scratch = await call('POST', '/control/v1/workspaces', { name: 'Scratch', purpose: 'project' });
  await archive(scratch.id, call);
  // The first two model choices in the New workspace form, and the first-key request it would send.
  const models = parseCatalogueModels(await call('GET', '/control/v1/catalogue/models')).slice(0, 2).map((model) => model.id);
  assert.equal(models.length, 2, 'the catalogue has two models to choose');
  const { workspace, firstKey } = parseCreatedWorkspace(await call('POST', '/control/v1/workspaces', newWorkspaceBody({ ...ATLAS_FORM, models })));
  assert.ok(firstKey, 'Atlas offers a first key');
  await call('POST', firstKey.path, firstKey.body);
  return { atlas: workspace.id, invited };
}
/** A test of an install whose first account, OWNER, is made. */
const ownerTest = seeded(test, seedOwner);
/** A test of the install `seedAtlas` describes. */
const atlasTest = seeded(test, async (gateway) => void await seedAtlas(gateway));
/** An `atlasTest` with DEVELOPER in Atlas. */
const developerTest = seeded(test, async (gateway) => {
  const { atlas, invited } = await seedAtlas(gateway);
  await invited(DEVELOPER, { workspaceId: atlas, role: 'developer' });
});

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

/**
 * A phone's viewport, with motion reduced so the sidebar's 200ms slide to its
 * rail is over before anything is measured; `desktop` puts back the default
 * viewport (motion stays reduced for the rest of that page).
 */
async function phone(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
}

const desktop = (page) => page.setViewportSize({ width: 1280, height: 860 });

/**
 * Every locator sits on one line: their vertical middles are within 2px, all
 * measured at once, so content still rendering above them can't shift one
 * and not another.
 */
async function expectOneLine(message, ...locators) {
  await expect(async () => {
    const elements = await Promise.all(locators.map((locator) => locator.elementHandle()));
    const middles = await locators[0].page().evaluate((elements) => elements.map((element) => {
      const box = element.getBoundingClientRect();
      return Math.round(box.top + box.height / 2);
    }), elements);
    assert.ok(Math.max(...middles) - Math.min(...middles) <= 2, `${message}: ${middles.join(', ')}`);
  }).toPass();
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

test('the grouped sidebar keeps navigation and footer actions accessible at every width and height', async ({ t }) => {
  const page = await openPage(t, browser, base, { colorScheme: 'light' });
  await signInWithKey(page, base, key);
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
  await expect.poll(() => navigation.getByRole('heading').allTextContents()).toEqual(Object.keys(expectedGroups));
  for (const [name, labels] of Object.entries(expectedGroups)) {
    const group = navigation.getByRole('group', { name, exact: true });
    await expect.poll(() => group.getByRole('link').allTextContents(), `${name} contains its related destinations`).toEqual(labels);
  }
  await expect(page.locator('.sb-nav-note'), 'a heading and its links, with no line under the heading').toHaveCount(0);
  await expect(navigation.getByRole('link').first()).toHaveAttribute('aria-label', 'Home');
  await expect(navigation.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(navigation.locator('[aria-current="page"]'), 'only the current page is announced').toHaveCount(1);
  async function themeIs(theme, preference) {
    await page.locator(`#app-root.theme-${theme}`).waitFor();
    const next = { Light: 'Dark', Dark: 'System', System: 'Light' }[preference];
    const label = `Theme: ${preference}. Switch to ${next}`;
    await expect.poll(() => themeButton.getAttribute('title')).toBe(label);
    await expect.poll(() => themeButton.getAttribute('aria-label')).toBe(label);
    await expect(themeButton).not.toHaveAttribute('aria-haspopup');
    await expect(themeButton).not.toHaveAttribute('aria-expanded');
    await expect(page.getByRole('menu', { name: 'Choose a theme' })).toHaveCount(0);
    await page.locator('.scope-name').waitFor({ state: 'attached' });
    await expect.poll(() => page.evaluate(() => {
      const selectors = {
        body: 'body', navigation: '.sb-link', brand: '.sb-brand-name',
        account: '.sb-account', accountDetail: '.sb-account-detail', workspace: '.scope-name',
      };
      return Object.fromEntries(Object.entries(selectors).map(([name, selector]) =>
        [name, getComputedStyle(document.querySelector(selector)).fontSize]));
    }), 'shared text stays readable across themes and viewport sizes').toStrictEqual({ body: '14px', navigation: '14px', brand: '20px', account: '14px', accountDetail: '13px', workspace: '14px' });
  }
  await themeIs('light', 'System');
  const icon = themeButton.locator('path');
  const monitor = await icon.getAttribute('d');
  await page.emulateMedia({ colorScheme: 'dark' });
  await themeIs('dark', 'System');
  await expect(icon, 'System keeps its monitor icon as the OS appearance changes').toHaveAttribute('d', monitor);
  await themeButton.click();
  await themeIs('light', 'Light');
  await expect(icon).not.toHaveAttribute('d', monitor);
  const sun = await icon.getAttribute('d');
  await page.reload();
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  await themeIs('light', 'Light');
  await account.focus();
  await page.keyboard.press('Tab');
  await expect(themeButton, 'the theme button follows the account in keyboard order').toBeFocused();
  await page.keyboard.press('Space');
  await themeIs('dark', 'Dark');
  await expect(icon).not.toHaveAttribute('d', sun);
  await expect(icon).not.toHaveAttribute('d', monitor);
  await expect(themeButton, 'cycling keeps focus on the theme button').toBeFocused();
  await page.emulateMedia({ colorScheme: 'light' });
  await themeIs('dark', 'Dark');
  await page.keyboard.press('Enter');
  await themeIs('light', 'System');
  await expect.poll(() => themeButton.locator('path').getAttribute('d')).toBe(monitor);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('tokedex-theme'))).toBe('system');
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
    await expect.poll(() => status.ariaSnapshot(), 'the session state stays accessible at every sidebar size').toMatch(/Signed in/);
    await expect(status).toHaveAttribute('title', 'Signed in');
    await expect.poll(() => status.evaluate((element) => getComputedStyle(element).cursor), 'status does not suggest a clickable control').not.toBe('pointer');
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
      await expect.poll(() => control.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight), `${name} content fits its control`).toBe(true);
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
    await expect(page.getByRole('button', { name: 'Sign out', exact: true }), 'sign out is hidden until the account opens').toBeHidden();
    await expect(page.locator('.sb-footer').getByRole('button'), 'the resting footer offers only account and theme').toHaveCount(2);
    for (const preference of ['Light', 'Dark', 'System']) {
      await themeButton.click();
      await themeIs(preference === 'Dark' ? 'dark' : 'light', preference);
    }
    await expect(page.locator('.sb-footer').getByRole('button', { name: /^(Expand|Collapse) sidebar$/ }), 'the collapse control stays out of the footer').toHaveCount(0);
    if (!sidebarAction) await expect(page.getByRole('button', { name: /^(Expand|Collapse) sidebar$/ }), 'the narrow sidebar has no collapse control').toBeHidden();
    for (const label of ['Home', ...Object.values(expectedGroups).flat()]) {
      const link = navigation.getByRole('link', { name: label, exact: true });
      await expect(link, `${label} keeps an accessible name when its visible label is hidden`).toHaveCount(1);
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
      await expect.poll(() => action.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.scrollWidth <= element.clientWidth && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), 'the account action is fully readable and not clipped by the sidebar').toBe(true);
    }
    await shot(page, name);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
  }

  await controlsFit('Collapse sidebar');
  await expectOneLine('account and theme button share the desktop footer row', account, themeButton);
  const sidebarBox = await page.locator('.sb').boundingBox();
  const themeBox = await themeButton.boundingBox();
  assert.ok(themeBox.x + themeBox.width >= sidebarBox.x + sidebarBox.width - 16, 'the theme button stays at the right edge of the expanded sidebar');
  await expect.poll(async () => (await page.locator('.sb-footer').boundingBox()).height <= 76, 'the desktop footer fits the readable two-line account row and vertical padding').toBeTruthy();
  await shot(page, 'self-host-00-sidebar-desktop');
  await accountMenuFits('self-host-00-account-desktop');
  await phone(page);
  await controlsFit();
  await shot(page, 'self-host-00-sidebar-phone');
  await accountMenuFits('self-host-00-account-phone');
  await page.setViewportSize({ width: 880, height: 860 });
  await controlsFit();
  await shot(page, 'self-host-00b-sidebar-tablet');
  await accountMenuFits('self-host-00b-account-tablet');
  await desktop(page);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await page.getByRole('button', { name: 'Expand sidebar' }).waitFor();
  await controlsFit('Expand sidebar');
  await shot(page, 'self-host-00c-sidebar-collapsed');
  await accountMenuFits('self-host-00c-account-collapsed');

  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await page.getByRole('button', { name: 'Collapse sidebar' }).waitFor();
  await page.setViewportSize({ width: 1280, height: 420 });
  await controlsFit('Collapse sidebar');
  const scroll = page.locator('.sb-scroll');
  await expect(scroll.getByRole('navigation', { name: 'Main navigation' }), 'the shared scroller contains the entire Main navigation').toHaveCount(1);
  await expect.poll(() => scroll.getByRole('navigation', { name: 'Main navigation' }).getByRole('link').allTextContents(), 'every grouped navigation link is inside the shared scroller').toEqual(['Home', ...Object.values(expectedGroups).flat()]);
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight > element.clientHeight), 'the grouped navigation scrolls in a short viewport').toBe(true);
  const footerBefore = await page.locator('.sb-footer').boundingBox();
  const lastLink = navigation.getByRole('link').last();
  await expect(lastLink).toHaveAttribute('aria-label', 'Audit log');
  await expect(async () => assert.equal(new URL(await lastLink.getAttribute('href'), base).pathname, '/events/')).toPass();
  await lastLink.scrollIntoViewIfNeeded();
  await lastLink.focus();
  await expect.poll(() => lastLink.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element === document.activeElement && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), 'the last destination is visible and keyboard reachable after scrolling').toBe(true);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop > 0), 'the shared navigation area owns the scroll').toBe(true);
  await expect.poll(() => page.locator('.sb-footer').boundingBox(), 'navigation scrolling leaves account and theme in place').toStrictEqual(footerBefore);
  await expect.poll(() => page.evaluate(() => window.scrollY), 'navigation does not scroll the page shell').toBe(0);
  await lastLink.click();
  await page.waitForURL((url) => url.pathname === '/events/');
  await page.getByRole('heading', { name: 'Audit log', exact: true }).waitFor();
  await expect(navigation.getByRole('link', { name: 'Audit log', exact: true }), 'clicking the last destination selects its page').toHaveAttribute('aria-current', 'page');
  await expect.poll(() => page.locator('.sb-footer').boundingBox(), 'destination navigation leaves account and theme anchored').toStrictEqual(footerBefore);
  await expect.poll(() => page.evaluate(() => window.scrollY), 'destination navigation does not scroll the page shell').toBe(0);
  await controlsFit('Collapse sidebar');
  await shot(page, 'self-host-00d-sidebar-short');
});

test('the first account lands on the Default workspace with a first-key hero', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  // The master key is not a person, so the Coding agent template is closed to it, and says why beside it, with the way forward.
  await openAt(page, '/api-keys/');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const keyDrawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  const codingAgent = keyDrawer.getByRole('radio', { name: /^Coding agent/ });
  await codingAgent.waitFor();
  await expect(codingAgent).toBeDisabled();
  await expect(keyDrawer.getByRole('radio', { name: /^Production service/ }), 'the master key starts from a workspace key').toBeChecked();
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
  await expect.poll(() => new URL(page.url()).searchParams.get('ws'), 'the address names the workspace chosen for it').toBe('ws_default');
  await page.getByRole('heading', { name: 'Create your first API key' }).waitFor();
  // The API keys open first, a tab beside the admin keys: no click reaches them.
  const tabs = keysPage.getByRole('tablist').getByRole('tab');
  await expect.poll(() => tabs.allInnerTexts()).toEqual(['API keys', 'Admin keys']);
  await expect(keysPage.getByRole('tab', { name: 'API keys', exact: true })).toHaveAttribute('aria-selected', 'true');
  // The hero is the way in to a first key: the table under it says where keys appear, with nothing to find yet.
  // The empty table names its message as its description, so a reader who lands on the table hears it.
  const keysTable = page.getByRole('table', { name: 'Keys in Default' });
  await keysTable.waitFor();
  // Read once the list has loaded: the hero's own preview may still be in flight beside it.
  const keysDescription = page.locator(`[id="${await keysTable.getAttribute('aria-describedby')}"]`);
  await keysDescription.filter({ hasNotText: 'Loading…' }).waitFor();
  await expect(keysDescription).toHaveText(/^No keys in Default yet\s+Keys appear here once one is created\.$/, { useInnerText: true });
  await expect(page.getByRole('button', { name: 'Create key', exact: true })).toHaveCount(1);
  await expect(page.getByLabel('Paste a key to find it')).toHaveCount(0);
  await shot(page, 'self-host-01-solo-home');
});

ownerTest('no page the sidebar offers a solo owner reads an organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  assert.deepEqual(await soloVocabularyViolations(page, base), []);
});

ownerTest('no page, drawer or Spend report a solo owner opens reads an organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const found = [];
  // The drawers, and the pages the sidebar does not link to.
  await openAt(page, '/workspaces/');
  await page.getByRole('button', { name: 'New workspace' }).click();
  // Alone or not, the form asks what the workspace is for, a project to begin with.
  const purposes = page.getByRole('dialog', { name: 'New workspace' }).getByRole('group', { name: 'What it is for' }).getByRole('radio');
  await expect(purposes).toHaveCount(5);
  await expect(page.getByRole('dialog', { name: 'New workspace' }).getByRole('radio', { name: /^Project/ })).toBeChecked();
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
  await expect(save).toBeDisabled();
  await defaults.getByLabel('Requests a minute per key').fill('60');
  await expect(save).toBeEnabled();
  await defaults.getByLabel('Requests a minute per key').fill('');
  await expect(save).toBeDisabled();
  // One workspace: the Spend report groups by key and by model, and opens on this month.
  await openAt(page, '/spend/?ws=ws_default');
  await page.getByRole('group', { name: 'Group by' }).waitFor();
  assert.deepEqual(await groupings(page), ['Key', 'Model']);
  await expect.poll(() => page.getByLabel('Month', { exact: true }).evaluate((select) => select.selectedOptions[0]?.textContent ?? '')).toMatch(/\(to date\)$/);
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
  await expect.poll(() => new URL(page.url()).searchParams.has('tab')).toBe(false);
  await page.goto(base);
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  await page.getByRole('dialog', { name: 'Invite teammate' }).waitFor();
  // Nothing to set up first: the invitee joins the Default workspace, as a developer.
  await page.getByRole('dialog', { name: 'Invite teammate' }).getByText("They join Default, the workspace every install has, so there's nothing to set up first.", { exact: false }).waitFor();
  await expect(page.getByRole('dialog', { name: 'Invite teammate' }).getByRole('radio', { name: /^Developer/ })).toBeChecked();
  found.push(...(await bannedOnScreen(page, 'Invite teammate')));
  assert.deepEqual(found, []);
});

ownerTest('the sidebar omits empty sections when a person can read only some pages or Home alone', async ({ t }) => {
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
  await settled(page);
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await navigation.getByRole('group', { name: 'Default', exact: true }).waitFor();
  await expect.poll(() => navigation.getByRole('heading').allTextContents()).toEqual(['Default', 'Gateway']);
  // A reader of usage finds their own requests in Observability. A reader of the workspace sees its Providers, read-only, and
  // nothing else of the Gateway's without catalogue.read; no Organization page is theirs.
  await expect.poll(() => navigation.getByRole('link').allTextContents()).toEqual(['Home', 'Observability', 'Usage', 'API keys', 'Settings', 'Providers']);
  await expect.poll(() => navigation.getByRole('group', { name: 'Default', exact: true }).getByRole('link').allTextContents()).toEqual(['Observability', 'Usage', 'API keys', 'Settings']);
  await expect.poll(() => navigation.getByRole('group', { name: 'Gateway', exact: true }).getByRole('link').allTextContents()).toEqual(['Providers']);
  await navigation.getByRole('link', { name: 'Usage', exact: true }).click();
  await navigation.locator('a[aria-label="Usage"][aria-current="page"]').waitFor();
  await expect(navigation.locator('[aria-current="page"]'), 'navigation announces the newly selected page only').toHaveCount(1);

  permissions = [];
  await page.goto(base);
  await settled(page);
  await expect.poll(() => navigation.getByRole('link').allTextContents()).toEqual(['Home']);
  await expect(navigation.getByRole('heading'), 'Home alone needs no section heading').toHaveCount(0);
  await expect(navigation.getByRole('group'), 'permission filtering leaves no empty groups').toHaveCount(0);
  await expect(navigation.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
});

ownerTest('the shared first-key flow mints the owner\'s own key, shows it once, and tests it live', async ({ t }) => {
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
  await expect(reveal.getByLabel('Your key')).toHaveValue(/^tokedex_ik_/);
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
  await expect(page.getByRole('heading', { name: 'Create your first API key' }), 'the hero goes once there is a key').toHaveCount(0);
  // With a key to find, one bar over the table on one line: search and status on the left, find and create on the right.
  const bar = page.locator('.tbl-bar');
  const find = bar.getByLabel('Paste a key to find it');
  await find.waitFor();
  const create = bar.getByRole('button', { name: 'Create key', exact: true });
  await expectOneLine("the bar's controls share a line", bar.getByLabel('Search Keys in Default'), bar.getByLabel('Status'), find, create);
  const boxes = await Promise.all([bar.getByLabel('Search Keys in Default'), bar.getByLabel('Status'), find, create].map((control) => control.boundingBox()));
  assert.ok(boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x && boxes[2].x < boxes[3].x, 'search, status, find, create, left to right');
  // The search must shrink beside the filters when the toolbar has less room.
  await page.setViewportSize({ width: 1200, height: 860 });
  await expectOneLine('the controls share a line on a smaller desktop', bar.getByLabel('Search Keys in Default'), bar.getByLabel('Status'), find, create);
  await page.setViewportSize({ width: 768, height: 860 });
  const searchOnTablet = await bar.getByLabel('Search Keys in Default').boundingBox();
  assert.ok(searchOnTablet.width >= 180, 'tablet filters wrap before search becomes too narrow to use');
  await expectOneLine('find and create stay together on a tablet', find, create);
  await desktop(page);
  await shot(page, 'self-host-02b-solo-keys');
  // A paste that is no key says why above the table, and the bar stays as it was.
  await find.fill('not-a-key');
  await find.press('Enter');
  await page.getByRole('status').filter({ hasText: 'That is not a Tokedex key.' }).waitFor();
  await expectOneLine('beside the find field', find, create);
  await expect.poll(async () => (await create.boundingBox()).x, 'Create key keeps its place in the bar').toBe(boxes[3].x);
  // On a phone the field gives way, so Create key still sits beside it.
  await phone(page);
  await expectOneLine('beside the find field on a phone', find, create);
  await desktop(page);
  // An admin key pasted on the API keys tab opens on Admin keys, where admin keys live.
  await page.getByRole('tab', { name: 'Admin keys' }).click();
  await page.getByRole('button', { name: 'Create admin key' }).click();
  const adminDrawer = page.getByRole('dialog', { name: 'Create an admin key for Default' });
  await adminDrawer.getByLabel('Name', { exact: true }).fill('deploy-bot');
  await adminDrawer.getByRole('button', { name: 'Create key' }).click();
  const adminReveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await expect(adminReveal.getByLabel('Your key')).toHaveValue(/^tokedex_mk_/);
  const adminToken = await adminReveal.getByLabel('Your key').inputValue();
  await adminReveal.getByRole('button', { name: 'Copy key' }).click();
  await adminReveal.getByRole('button', { name: 'Done' }).click();
  await adminReveal.waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: 'API keys', exact: true }).click();
  await find.fill(adminToken);
  await find.press('Enter');
  await page.getByRole('tab', { name: 'Admin keys', selected: true }).waitFor();
  await page.getByRole('dialog', { name: 'deploy-bot' }).waitFor();
  await expect(find, 'the API keys tab, and its field, are gone').toHaveCount(0);
});

ownerTest('the owner\'s key drawer starts from the template\'s budget, which they may change, in words a solo owner reads', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  await drawer.waitFor();
  await expect(drawer.getByRole('radio', { name: /^Coding agent/ })).toBeChecked();
  // The template's terms are on the closed Advanced line; opening it shows the fields.
  const advanced = drawer.locator('details.create-key-advanced > summary');
  await drawer.getByText('Advanced · expires in 30 days · no request limit · a budget of $500.00 a month').waitFor();
  await advanced.click();
  // The mint gives the key the template's budget; an owner sets budgets, so the box stays, filled with it.
  const budget = drawer.getByLabel('Budget a month (USD, optional)');
  await page.waitForFunction((input) => input.value === '500.00', await budget.elementHandle());
  await expect(budget).toHaveValue('500.00');
  await drawer.getByText("Empty keeps the Coding agent template's $500.00 a month.", { exact: false }).waitFor();
  // Create waits for the key's preview, then holds for an amount that is not one, until it is one.
  const create = drawer.getByRole('button', { name: 'Create key', exact: true });
  const ready = drawer.locator('button.btn-primary:not([disabled])', { hasText: 'Create key' });
  await ready.waitFor();
  await budget.fill('fifty');
  await drawer.getByText('A dollar amount such as 50 or 12.50.').waitFor();
  await expect(create, 'an amount that is not one holds Create').toBeDisabled();
  await budget.fill('75');
  await ready.waitFor();
  const found = await bannedOnScreen(page, 'Create a key in Default');
  await shot(page, 'self-host-02b-key-drawer-budget');
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.deepEqual(found, []);
});

ownerTest('the key drawer stays open on the template its address names until it closes, as it comes back after the master key makes its account in it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/?create=production-service');
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  await drawer.waitFor();
  await expect(drawer.getByRole('radio', { name: /^Production service/ }), 'the template the address names, not the owner\'s usual Coding agent').toBeChecked();
  // A reload under it, as a new session's makes, brings it back.
  await page.reload();
  await drawer.getByRole('radio', { name: /^Production service/ }).waitFor();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  await page.waitForURL((url) => !url.searchParams.has('create'));
});

test('a gateway with user management has no virtual keys: no entry of their own, and /vkeys/ leads to API keys', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, key);
  await expect(page.locator('.sb-nav').getByText('Virtual keys')).toHaveCount(0);
  await page.goto(`${base}/vkeys/`);
  await page.waitForURL((url) => url.pathname === '/api-keys/');
  await expect(page.getByRole('region', { name: 'Virtual keys' })).toHaveCount(0);
});

ownerTest('a second workspace archived takes the pages back to the Default workspace, and still opens from its link, and from the Workspaces page, to be restored', async ({ t }) => {
  // Archiving the only other workspace makes the install one person's in one workspace again.
  const scratch = (await control('POST', '/control/v1/workspaces', { name: 'Scratch', purpose: 'project' })).id;
  await archive(scratch);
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
    await expect(banner.getByRole('link', { name: 'Open Settings', exact: true }), path).toHaveAttribute('href', `/settings/?ws=${scratch}`);
  }
  // An archived workspace is never remembered: a page the address names no workspace for opens on the Default one.
  await openAt(page, '/api-keys/');
  await expect.poll(() => new URL(page.url()).searchParams.get('ws')).toBe('ws_default');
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
    await expect(workspaces.locator(':scope > [aria-busy="false"]'), 'the list is not ready while its read is held').toHaveCount(0);
  } finally {
    archivedReply.resolve();
  }
  await workspaces.locator(':scope > [aria-busy="false"]').waitFor();
  const listed = page.getByRole('table', { name: 'Workspaces' }).getByRole('row').filter({ hasText: 'Scratch' });
  await expect(listed, 'the parsed rows have rendered when the boundary becomes ready').toHaveCount(1);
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
    await expect(overview, 'a new held read stays busy after the completed and canceled reads').toHaveAttribute('aria-busy', 'true');
    failedReply.resolve();
    await ready.waitFor();
    await overview.getByRole('alert').waitFor();
    await expect(overview.getByRole('alert')).toHaveText(/The archived workspace read failed\./, { useInnerText: true });
  } finally {
    canceledReply.resolve();
    failedReply.resolve();
    await page.unroute(archivedList);
  }
  // Retry against the real archived list before continuing the original restore flow.
  await overview.getByRole('button', { name: 'Retry', exact: true }).click();
  await overview.getByRole('alert').waitFor({ state: 'detached' });
  await ready.waitFor();
  await expect(overview.getByRole('alert'), 'the retry read succeeded').toHaveCount(0);
  await expect(listed, 'retry restored the real archived workspace rows').toHaveCount(1);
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
  await archive(scratch);
});

// ── Project workspaces and their spend ─────────────────────────────────────

ownerTest('a project workspace from one form, with its first key', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/workspaces/');
  await page.getByRole('button', { name: 'New workspace' }).click();
  const drawer = page.getByRole('dialog', { name: 'New workspace' });
  await expect(drawer.getByRole('radio', { name: /^Project/ }), 'a project is what the form starts on').toBeChecked();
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
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(async () => assert.equal(await name.getAttribute('aria-describedby'), await nameError.getAttribute('id'))).toPass();
  await expect(async () => assert.ok(await nameError.getAttribute('id'), 'the name error has an id for its field description')).toPass();
  await page.waitForFunction(() => {
    const input = document.querySelector('input[aria-invalid="true"]');
    const error = input && document.getElementById(input.getAttribute('aria-describedby'));
    return input && error && getComputedStyle(input).borderTopColor === getComputedStyle(error).color;
  });
  assert.equal(created, 0);
  await name.fill(ATLAS_FORM.name);
  await expect(name).toHaveAttribute('aria-invalid', 'false');
  await expect(name).not.toHaveAttribute('aria-describedby');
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
  await expect(drawer.getByLabel("Create a key for Atlas's app")).toBeChecked();
  await shot(page, 'self-host-03-new-project');
  await drawer.getByRole('button', { name: 'Create workspace' }).click();
  const reveal = page.getByRole('alertdialog', { name: 'Save your new key' });
  await reveal.waitFor();
  await expect(reveal.getByText('Atlas app').first()).toHaveText(/Atlas app/, { useInnerText: true });
  await reveal.getByRole('button', { name: 'Copy key' }).click();
  await reveal.getByRole('button', { name: 'Done' }).click();
  // The new workspace is the one chosen, on its API keys, where its first key is.
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') !== 'ws_default');
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await page.locator('.sb-nav').getByRole('group', { name: 'Atlas', exact: true }).waitFor();
  await page.locator('.sb-nav').getByText('Workspaces', { exact: true }).waitFor();
  await page.getByRole('table', { name: 'Keys in Atlas' }).getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  // Pausing is with Atlas's other switches, in Settings; what its keys are held to is shown there, once.
  await expect(page.getByRole('button', { name: /^Pause / })).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'What keys in Atlas are held to' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create a key in Atlas' }).waitFor();
  await page.getByRole('button', { name: 'Close drawer' }).click();
  await shot(page, 'self-host-04-project-keys');
  const settings = await openAt(page, `/settings/?ws=${new URL(page.url()).searchParams.get('ws')}`);
  await settings.getByText('Project workspace. These settings apply to Atlas only.', { exact: true }).waitFor();
  // Whoever may change Atlas's limits reads each at its field, in its one limits card while the owner works alone, so no table repeats them.
  await settings.getByRole('region', { name: "Atlas's limits" }).waitFor();
  await expect(settings.getByRole('table', { name: 'What keys in Atlas are held to' })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Pause Atlas' }).waitFor();
});

atlasTest('the Workspaces page says what each workspace may call and spends, and each workspace makes its own keys', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // New workspace is in the Workspaces page's head, not in a table's bar, and in the selector's menu.
  await openAt(page, '/workspaces/');
  await expect(page.locator('.page-head').getByRole('button', { name: 'New workspace' })).toHaveCount(1);
  await expect(page.locator('.tbl-bar').getByRole('button', { name: 'New workspace' })).toHaveCount(0);
  await selector(page).click();
  await page.getByRole('menu', { name: 'Choose a workspace' }).getByRole('menuitem', { name: 'New workspace' }).waitFor();
  await page.keyboard.press('Escape');
  // The column says "this month"; each cell says how much.
  await expect(page.getByRole('row').filter({ hasText: 'Default' }).getByRole('cell').nth(1)).toHaveText(/^\$\d+\.\d{2}$/, { useInnerText: true });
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
  await expect(shown.getByLabel('Your key')).toHaveValue(/^tokedex_ik_/);
  await expect.poll(() => [new URL(page.url()).pathname, new URL(page.url()).searchParams.get('ws')]).toStrictEqual(['/api-keys/', 'ws_default']);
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
  await expect.poll(() => new URL(page.url()).searchParams.get('status'), 'the filter is in the address').toBe('revoked');
  await expect(page.getByRole('button', { name: 'Create key', exact: true })).toHaveCount(1);
});

atlasTest('with a second workspace the nav still reads "Workspaces", and no page an owner alone opens reads an organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  await openAt(page, `/api-keys/?ws=${atlasId}`);
  await page.locator('.sb-nav').getByText('Workspaces', { exact: true }).waitFor();
  assert.deepEqual(await soloVocabularyViolations(page, base), []);
});

atlasTest('with a second workspace, no organization view or tab beyond the sidebar links reads an organisation word', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const workspacePaths = [`/api-keys/?ws=${atlasId}&tab=admin`, '/api-keys/?ws=all', '/api-keys/?ws=all&tab=admin', '/settings/?ws=all', '/spend/?ws=all', '/members/?ws=all', `/members/?ws=all&workspace=${atlasId}`];
  assert.deepEqual(await soloVocabularyViolations(page, base, workspacePaths), []);
});

ownerTest('a Sandbox starts with the models the price list prices under $1 per million input tokens ticked, and with none of them, never every model', async ({ t }) => {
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
  await expect(async () => assert.deepEqual([await chosen.isChecked(), await every.isChecked()], [true, false])).toPass();
  await expect(models.getByRole('checkbox', { name: cheap, exact: true })).toBeChecked();
  await expect(models.getByRole('checkbox', { name: dear, exact: true })).not.toBeChecked();
  await expect(models.getByRole('checkbox', { checked: true }), 'a model the price list does not price is left to the reader').toHaveCount(1);
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });

  // With no model under the limit, none is ticked, the drawer says so, and the Sandbox still does not allow every model.
  cheapInput = '5.00';
  await page.getByRole('button', { name: 'New workspace' }).click();
  await sandbox.check();
  await drawer.getByText('No model costs under $1 per million input tokens: choose the models it may call.', { exact: true }).waitFor();
  await expect(async () => assert.deepEqual([await chosen.isChecked(), await every.isChecked()], [true, false])).toPass();
  await expect(models.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Create workspace' }).click();
  await drawer.getByText('Choose at least one model, or allow every model.', { exact: true }).waitFor();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
});

atlasTest('the selector at the top of the sidebar switches workspace: the address, the sidebar and the API keys page follow it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  await openAt(page, '/api-keys/?ws=ws_default');
  const keys = (name) => page.getByRole('table', { name: `Keys in ${name}` });
  await keys('Default').getByRole('row').filter({ hasText: 'Claude Code' }).waitFor();
  const trigger = page.getByRole('button', { name: 'Workspace: Default', exact: true });
  await expect(async () => assert.deepEqual([await trigger.getAttribute('aria-haspopup'), await trigger.getAttribute('aria-expanded')], ['menu', 'false'])).toPass();
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Choose a workspace' });
  await menu.waitFor();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  // An Owner may choose every workspace at once, then each open one; creation and management follow the choices.
  await expect.poll(async () => {
    const [first, ...others] = await menu.locator('.scope-item-name').allInnerTexts();
    return [first, ...others.sort()];
  }, 'every workspace first, then the open ones').toEqual(['All workspaces', 'Atlas', 'Default']);
  await expect.poll(() => menu.getByRole('menuitemradio', { checked: true }).locator('.scope-item-name').allInnerTexts()).toEqual(['Default']);
  await expect(menu.getByRole('menuitemradio', { checked: true }), 'the chosen workspace takes focus').toBeFocused();
  await expect(menu.getByRole('menuitemradio', { checked: true }).locator('.scope-check'), 'selection has a visible checkmark').toHaveCount(1);
  await expect(menu.getByRole('menuitemradio', { checked: false }).locator('.scope-check')).toHaveCount(0);
  await expect(menu.getByRole('group', { name: 'Organization overview' }).getByRole('menuitemradio')).toHaveCount(1);
  await expect(menu.getByRole('group', { name: 'Your workspaces' }).locator('.scope-item-name').getByText('Default', { exact: true })).toHaveCount(1);
  await expect.poll(() => menu.getByRole('menuitem', { exact: true }).allInnerTexts()).toEqual(['Manage workspaces', 'New workspace']);
  // One line a workspace, the chosen one marked by its check and not by a fill; a few workspaces need no search.
  await expect.poll(() => menu.getByRole('menuitemradio').evaluateAll((items) => [...new Set(items.map((item) => item.offsetHeight))])).toStrictEqual([32]);
  await expect.poll(() => menu.getByRole('menuitemradio', { checked: true }).evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  await expect(page.getByRole('searchbox', { name: 'Find a workspace' })).toHaveCount(0);
  await expect(trigger.locator('.scope-kicker'), 'the button names the workspace alone').toHaveCount(0);
  // Keyboard focus remains distinct from the persistent selection highlight.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => menu.getByRole('menuitemradio', { checked: true }).evaluate((element) => {
    const style = getComputedStyle(element);
    return [element === document.activeElement, style.outlineStyle, style.outlineWidth];
  })).toStrictEqual([true, 'solid', '2px']);
  await shot(page, 'self-host-04b-selector');
  // A short landscape viewport scrolls the entire menu instead of squeezing
  // the workspace choices between a fixed overview and create action.
  await page.setViewportSize({ width: 390, height: 320 });
  await expect.poll(() => menu.locator('.scope-options').evaluate((element) => element.clientHeight >= 32)).toBeTruthy();
  const manageWorkspaces = menu.getByRole('menuitem', { name: 'Manage workspaces' });
  await manageWorkspaces.scrollIntoViewIfNeeded();
  const manageBox = await manageWorkspaces.boundingBox();
  assert.ok(manageBox !== null && manageBox.y >= 0 && manageBox.y + manageBox.height <= 320);
  await desktop(page);
  // Escape closes the menu and gives focus back to the selector.
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await expect(trigger).toBeFocused();
  await trigger.click();
  await menuChoice(page, 'Atlas').click();
  // The same page, in Atlas: the address names it alone, the sidebar's workspace pages are headed by it and lead into it.
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') === atlasId);
  await expect.poll(() => [...new URL(page.url()).searchParams.keys()], 'nothing open in Default goes with it').toStrictEqual(['ws']);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  const group = navigation.getByRole('group', { name: 'Atlas', exact: true });
  await group.waitFor();
  await expect(navigation.getByRole('group', { name: 'Default', exact: true })).toHaveCount(0);
  for (const href of await navigation.getByRole('link').evaluateAll((links) => links.map((link) => link.getAttribute('href')))) {
    assert.equal(new URL(href, base).searchParams.get('ws'), atlasId, `${href} opens in Atlas`);
  }
  // Atlas's keys, and none of Default's.
  await keys('Atlas').getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  await expect(keys('Atlas').getByRole('row').filter({ hasText: 'Claude Code' }), "Default's keys are not listed in Atlas").toHaveCount(0);
  await shot(page, 'self-host-04c-selector-atlas');
  // Chosen once, it is where a page the address names no workspace for opens.
  await page.goto(`${base}/api-keys/`);
  await page.waitForURL((url) => url.searchParams.get('ws') === atlasId);
  await keys('Atlas').getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  // Management opens the organization list while retaining the chosen workspace.
  await selector(page).click();
  await menu.getByRole('menuitem', { name: 'New workspace' }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(manageWorkspaces).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/workspaces/' && url.searchParams.get('ws') === atlasId);
  await page.getByRole('table', { name: 'Workspaces', exact: true }).waitFor();
  await menu.waitFor({ state: 'detached' });
  await expect(page.getByRole('dialog', { name: 'New workspace', exact: true })).toHaveCount(0);
});

atlasTest('a model opened from Models says whether the workspace shown can call it, and opens the Playground there, never in the one remembered last', async ({ t }) => {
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
  await expect(details.getByRole('link', { name: 'Open in Playground' })).toHaveCount(0);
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
  await expect(details.getByRole('link', { name: 'Open in Playground' }), 'nothing offered while availability is unknown').toHaveCount(0);
  await expect(details.getByText(/^Not callable in Atlas/), 'and nothing claimed about it').toHaveCount(0);
  await page.unroute(availabilityOf);
  await failed.getByRole('button', { name: 'Retry', exact: true }).click();
  await details.locator('.models-detail-place').getByText('Restricted', { exact: true }).waitFor();
  await expect(details.getByRole('link', { name: 'Open in Playground' }), 'still none once the read lands').toHaveCount(0);
  await details.getByText(/^Not callable in Atlas/).first().waitFor();
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await details.waitFor({ state: 'detached' });
  // Callable there: the Playground opens in Atlas, and its key is made in Atlas.
  await open(launched);
  await details.locator('.models-detail-place').getByText('Available', { exact: true }).waitFor();
  const link = details.getByRole('link', { name: 'Open in Playground' }).first();
  await expect(async () => assert.equal(new URL(await link.getAttribute('href'), base).searchParams.get('ws'), atlasId)).toPass();
  const mint = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys');
  await link.click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === atlasId);
  assert.equal((await mint).postDataJSON().workspaceId, atlasId);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
});

atlasTest('a model opened from a Models link offers no Playground until the workspace the address names is chosen, then opens it there, never in the one remembered', async ({ t }) => {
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
    await route.fallback();
  });
  await page.goto(new URL(`/models/?ws=${atlasId}&q=${encodeURIComponent(kept)}`, base).href);
  const details = page.getByRole('dialog', { name: 'Model details' });
  await page.getByRole('button', { name: kept, exact: true }).click();
  await details.waitFor();
  await expect(selector(page), 'the workspace is not chosen yet').toHaveCount(0);
  await expect(details.getByRole('link', { name: 'Open in Playground' }), 'no Playground, which would open in the one remembered').toHaveCount(0);
  await details.getByText('Checking which workspace this page shows before offering its Playground…', { exact: true }).waitFor();
  // Chosen: Atlas, where the model is restricted, so still none.
  release();
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await details.locator('.models-detail-place').getByText('Restricted', { exact: true }).waitFor();
  await details.getByText(/^Not callable in Atlas/).first().waitFor();
  await expect(details.getByRole('link', { name: 'Open in Playground' })).toHaveCount(0);
  await page.unroute(listOf);
  await details.getByRole('button', { name: 'Done', exact: true }).click();
  await details.waitFor({ state: 'detached' });
  // A model Atlas can call opens in Atlas's Playground, and its key is made in Atlas.
  await page.locator('#models-filter').fill(launched);
  await page.getByRole('button', { name: launched, exact: true }).click();
  await details.locator('.models-detail-place').getByText('Available', { exact: true }).waitFor();
  const link = details.getByRole('link', { name: 'Open in Playground' }).first();
  await expect(async () => assert.equal(new URL(await link.getAttribute('href'), base).searchParams.get('ws'), atlasId)).toPass();
  const mint = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/control/v1/playground-keys');
  await link.click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === atlasId);
  assert.equal((await mint).postDataJSON().workspaceId, atlasId);
});

atlasTest('Invites lists the invites into the workspace the sidebar has selected, keeps the tab when it switches, and lists every invite with All workspaces', async ({ t }) => {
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

atlasTest('the Spend page sums the month up, charts each day, sets each workspace\'s spend beside its budget, and drills from a key down to what it spent', async ({ t }) => {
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
  await expect(everything.getByRole('link', { name: 'Set budget', exact: true })).toHaveAttribute('href', '/settings/?ws=all#budget');
  assert.deepEqual(await bannedOnScreen(page, 'Spend & budgets, every workspace'), [], 'one person reads no organisation word');
  // Each workspace's spend is beside its budget, a row each: no grouping to choose.
  const workspaceBudgets = page.getByRole('table', { name: 'Workspace budgets' });
  const atlas = workspaceBudgets.getByRole('row').filter({ hasText: 'Atlas' });
  await atlas.getByRole('cell', { name: '$10 a month', exact: true }).waitFor();
  await atlas.getByRole('cell', { name: '$6.00', exact: true }).waitFor();
  await workspaceBudgets.getByRole('row').filter({ hasText: 'Default' }).getByRole('cell', { name: 'No budget', exact: true }).waitFor();
  await expect(workspaceBudgets.getByRole('row').filter({ hasText: 'Scratch' }), 'an archived workspace\'s budget is not one that binds').toHaveCount(0);
  // What no listed workspace accounts for follows, so the rows add up to the total: a workspace archived since, then calls outside any.
  await workspaceBudgets.getByRole('row').filter({ hasText: 'Old project (archived)' }).getByRole('cell', { name: '$0.50', exact: true }).waitFor();
  const outside = workspaceBudgets.getByRole('row').filter({ hasText: 'Outside workspaces' });
  await outside.getByRole('cell', { name: '$0.50', exact: true }).waitFor();
  assert.equal(await workspaceBudgets.locator('tbody tr').last().innerText().then((text) => text.startsWith('Outside workspaces')), true, 'the rest comes last');
  await expect(outside.getByRole('link'), 'nothing to set a budget on').toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Group by' })).toHaveCount(0);
  const strip = page.locator('.stat-grid');
  await strip.getByText('$10.00', { exact: true }).waitFor();
  await strip.getByText(/^▲ 25% vs Sep 1–3$/).waitFor();
  await strip.getByText('~$40.00', { exact: true }).waitFor();
  await page.getByText('Cost known for 96 of 100 calls.', { exact: false }).waitFor();
  // The month, the export and Set budget share the page's head; on a phone the month gives way so the export stays beside it.
  const month = page.getByLabel('Month', { exact: true });
  const exporter = page.getByRole('button', { name: 'Export CSV' });
  await expectOneLine('month, export and Set budget share a line', month, exporter, page.getByRole('button', { name: '+ Set budget' }));
  await phone(page);
  await expectOneLine('month and export share a line on a phone', month, exporter);
  await desktop(page);
  await page.getByRole('status').getByRole('link', { name: 'Pricing' }).waitFor();
  await page.getByRole('region', { name: 'Spend per day' }).waitFor();
  await shot(page, 'self-host-05-spend');
  // A workspace's own report, for the same month: opening its row chooses it.
  await atlas.getByText('Atlas', { exact: true }).click();
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await page.waitForURL((url) => url.pathname === '/spend/' && url.searchParams.get('ws') === atlasId);
  await page.locator('#page-spend').getByText('Spend and budgets for Atlas:', { exact: false }).waitFor();
  await expect.poll(() => new URL(page.url()).searchParams.get('month'), 'the month read, named even when it is this one').toBe(new Date().toISOString().slice(0, 7));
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
  await expect(table.getByRole('columnheader', { name: 'Cached' }), 'cost, not tokens: Usage has those').toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.get('spendKey'), 'the drill-down can be linked').toBe('key_cc');
  await shot(page, 'self-host-06-spend-key-models');
  await crumbs.getByRole('button', { name: 'All keys' }).click();
  await table.getByRole('button', { name: 'Atlas app', exact: true }).waitFor();
  for (const read of ['/control/v1/workspaces/spend-report workspace', `/control/v1/workspaces/${atlasId}/spend-report key`, `/control/v1/workspaces/${atlasId}/spend-report model key_cc`]) assert.ok(asked.includes(read), `${read} in ${asked.join(', ')}`);
});

atlasTest('the Spend page exports the view on screen as a tidy CSV, the Workspaces page has no export of its own, and Atlas is paused after its review, then resumed', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/workspaces/');
  await page.getByRole('table', { name: 'Workspaces' }).getByRole('row').filter({ hasText: 'Atlas' }).waitFor();
  await expect(page.getByRole('button', { name: /CSV/ }), 'export lives on the Spend page').toHaveCount(0);
  await openAt(page, '/spend/?ws=all');
  // A month with nothing spent has nothing to export: the button stays where it is, off.
  await page.getByText(/^No spend in .+ yet$/).waitFor();
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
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
  await expectOneLine('name, Save and curl on one line', name.getByLabel('Name'), name.getByRole('button', { name: 'Save' }), name.getByRole('button', { name: 'Copy as curl' }));
  const limits = page.getByRole('region', { name: "Atlas's limits" });
  await expect.poll(async () => (await name.boundingBox()).y < (await limits.boundingBox()).y, 'the name comes first').toBeTruthy();
  await expect(limits.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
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

atlasTest('switching workspace keeps the page open, and starts the next workspace\'s view afresh', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const settings = await openAt(page, '/settings/?ws=ws_default');
  await settings.getByText('The workspace every install has. These settings apply to Default only.', { exact: true }).waitFor();
  await page.getByRole('region', { name: "Default's limits" }).waitFor();
  await settings.locator('.page-head-title').getByText('Default', { exact: true }).waitFor();
  await choose(page, 'Atlas');
  await page.getByRole('region', { name: "Atlas's limits" }).waitFor();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/settings/');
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
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue(current);
  // Opening a workspace from the Workspaces page chooses it, on its Settings.
  await openAt(page, '/workspaces/');
  await page.getByRole('row').filter({ hasText: 'Default' }).getByText('Default', { exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/settings/' && url.searchParams.get('ws') === 'ws_default');
  await page.getByRole('button', { name: 'Workspace: Default', exact: true }).waitFor();
});

atlasTest('dashboard headings show the selected workspace or the page’s own scope', async ({ t }) => {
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
      await expect(page.locator('.home-welcome .chip'), 'the welcome heading does not repeat the sidebar workspace').toHaveCount(0);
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

atlasTest('with every workspace chosen, Create key asks which workspace first, then makes the key there without leaving the page', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/api-keys/?ws=all');
  const keys = page.getByRole('table', { name: 'Keys' });
  await keys.waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  const ask = page.getByRole('dialog', { name: 'Create a key in which workspace?' });
  const where = ask.getByLabel('Workspace', { exact: true });
  for (const name of ['Default', 'Atlas']) await expect(where.locator('option', { hasText: literally(name) }), name).toHaveCount(1);
  await expect(where.locator('option', { hasText: 'Scratch' }), 'never an archived workspace').toHaveCount(0);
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
  await expect.poll(() => [new URL(page.url()).pathname, new URL(page.url()).searchParams.get('ws')]).toStrictEqual(['/api-keys/', 'all']);
  await keys.getByRole('row').filter({ hasText: name }).getByRole('cell', { name: 'Atlas', exact: true }).waitFor();
});

atlasTest('on a phone the workspace pages keep a budget on one line and empty messages inside their card', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await openAt(page, '/settings/?ws=all');
  for (const show of [desktop, phone]) {
    await show(page);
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
        await expect.poll(() => prefix.innerText(), `${label} keeps a dollar sign when ${value === '' ? 'empty' : 'filled'}`).toBe('$');
        await expect(prefix).toBeVisible();
        await expect(amount, 'the currency symbol is not part of the editable value').toHaveValue(value);
        await expectOneLine('dollar sign, amount and window share one line', prefix, amount, window);
        const [symbol, input, period] = await Promise.all([prefix.boundingBox(), amount.boundingBox(), window.boundingBox()]);
        const padding = await amount.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft));
        assert.ok(symbol.x + symbol.width <= input.x + padding, 'the dollar sign stays before the editable number');
        assert.ok(symbol.x >= 0 && period.x + period.width <= page.viewportSize().width, 'the currency field fits the viewport');
      }
      await amount.fill(original);
    }
    if (show === phone) await page.getByLabel('Default budget per API key (USD)', { exact: true }).evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot(page, show === desktop ? 'self-host-08b-budget-currency-desktop' : 'self-host-08b-budget-currency-phone');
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

atlasTest('a teammate invited as Atlas\'s Viewer reads Atlas alone, read-only: its keys, its cost and budget, and its policy', async ({ t }) => {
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
  await expect.poll(() => menu.locator('.scope-item-name').allInnerTexts()).toEqual(['Atlas']);
  await expect(menu.getByRole('menuitem', { name: 'New workspace' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Manage workspaces' }), 'workspace-only readers cannot open the organization list').toHaveCount(0);
  await jo.keyboard.press('Escape');
  const navigation = jo.getByRole('navigation', { name: 'Main navigation' });
  const pages = navigation.getByRole('group', { name: 'Atlas', exact: true }).getByRole('link');
  for (const name of ['API keys', 'Spend & budgets', 'Settings']) await expect(pages.filter({ hasText: literally(name) }), name).toHaveCount(1);
  await expect(navigation.getByRole('link', { name: 'Workspaces', exact: true }), 'no page of every workspace').toHaveCount(0);
  // The cost and the budget's size, as anyone who reads Atlas sees them, with the budgets that apply there.
  await openAt(jo, `/spend/?ws=${atlasId}`);
  await jo.getByRole('region', { name: 'Spend this month' }).getByText(/^\$\d+\.\d{2} of \$10 this month$/).waitFor();
  await jo.getByRole('table', { name: 'Budgets that apply here' }).getByRole('row').filter({ hasText: 'Atlas' }).first().waitFor();
  await jo.getByRole('columnheader', { name: 'Cost' }).waitFor();
  await expect(jo.getByRole('button', { name: '+ Set budget' }), 'a viewer sets no budget').toHaveCount(0);
  await shot(jo, 'self-host-09-viewer-spend');
  // Atlas's keys, not only their own (they have none), each opened to read and nothing more.
  await openAt(jo, `/api-keys/?ws=${atlasId}`);
  await jo.getByRole('row').filter({ hasText: 'Atlas app' }).waitFor();
  await expect(jo.getByRole('button', { name: 'Create key' })).toHaveCount(0);
  await expect(jo.getByRole('table', { name: 'What keys in Atlas are held to' }), 'a viewer reads them in Settings, not twice').toHaveCount(0);
  await jo.getByRole('row').filter({ hasText: 'Atlas app' }).getByText('Atlas app', { exact: true }).click();
  const key = jo.getByRole('dialog', { name: 'Atlas app' });
  await key.getByText('Held by', { exact: true }).waitFor();
  for (const name of ['Rotate', 'Disable', 'Revoke', 'Save']) await expect(key.getByRole('button', { name, exact: true }), `no ${name}`).toHaveCount(0);
  await key.getByRole('button', { name: 'Close drawer' }).click();
  await key.waitFor({ state: 'detached' });
  // Its Settings, read-only, the budget said once where it would be set.
  await openAt(jo, `/settings/?ws=${atlasId}`);
  await jo.getByRole('table', { name: 'What keys in Atlas are held to' }).waitFor();
  await jo.getByRole('region', { name: 'Budget', exact: true }).getByText(/^Atlas's own monthly budget: \$10\.00\./).waitFor();
  await expect(jo.getByText(/^Atlas's own monthly budget/)).toHaveCount(1);
  await jo.getByRole('link', { name: 'Policy reference (opens in a new tab)', exact: true }).waitFor();
  await jo.getByText('Ask an org Admin or a workspace admin to change these.').waitFor();
  await expect(jo.getByRole('button', { name: 'Save' }), 'nothing to change').toHaveCount(0);
  await expect(jo.getByRole('region', { name: 'Pause and archive' }), 'no pause or archive').toHaveCount(0);
  await shot(jo, 'self-host-10-viewer-settings');
});

atlasTest('a teammate invited as Atlas\'s Developer reads what their keys are held to exactly once, in Settings, read-only', async ({ t }) => {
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
  await expect(heldTo).toHaveCount(1);
  // A value no layer sets reads "Built-in", never "Default"; the models are Model access's, beneath, not a row here.
  await expect(heldTo.locator('tbody td:nth-child(3)').filter({ hasText: literally('Built-in') }), 'a value no layer sets is Built-in').not.toHaveCount(0);
  await expect(heldTo.locator('tbody td:nth-child(1)').filter({ hasText: literally('Models') }), 'no Models row').toHaveCount(0);
  await expect(sam.getByRole('button', { name: 'Save' }), 'nothing to change').toHaveCount(0);
  // Model access is said, not offered: Atlas keeps to the models its guardrail lists.
  const access = sam.getByRole('region', { name: 'Model access' });
  await access.getByText("Only the models listed by Atlas's guardrail. New models stay off here until they are listed.", { exact: true }).waitFor();
  await expect(access.getByRole('radio')).toHaveCount(0);
  await openAt(sam, `/api-keys/?ws=${atlasId}`);
  await sam.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  await expect(heldTo).toHaveCount(0);
});

atlasTest('a workspace\'s identity-provider groups are in its Settings, and its Members view points there', async ({ t }) => {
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
  await expect(pointer).toHaveAttribute('href', `/settings/?ws=${atlasId}`);
  await expect(members.getByRole('region', { name: 'Identity-provider groups' }), 'bound in Settings alone').toHaveCount(0);
});

atlasTest('a group edit that leaves the page to confirm it is you comes back staged, and nothing is saved', async ({ t }) => {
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
  await expect(groups.getByRole('button', { name: 'Save groups' }), 'the removal is still staged').toBeEnabled();
  assert.deepEqual(sent, ['?dryRun=true'], 'only the preview was asked; nothing was saved');
});

atlasTest('dark mode renders the workspace pages from the theme tokens', async ({ t }) => {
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

atlasTest('the open Spend page refreshes its budgets at UTC midnight and follows the current month unless a historical one is selected', async ({ t }) => {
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
  await expect(refusing).toHaveCount(3);
  await expect(month).toHaveValue('2027-01');
  await shot(page, 'spend-rollover-before');

  const repeats = [budgetPath, subjectPath, reportPath].map((path) => page.waitForRequest((request) => new URL(request.url()).pathname === path && request.headers()['x-tokedex-passive'] === '1'));
  rolled = true;
  await page.clock.runFor(1_000);
  const [, , readReport] = await Promise.all(repeats);
  assert.equal(new URL(readReport.url()).searchParams.get('period'), '2027-02');
  await refusing.first().waitFor({ state: 'detached' });
  await expect(budgets.getByText('$0.00 of $1', { exact: true })).toHaveCount(3);
  await expect(month).toHaveValue('2027-02');
  await shot(page, 'spend-rollover-after');

  const manual = page.waitForRequest((request) => new URL(request.url()).pathname === reportPath && new URL(request.url()).searchParams.get('period') === '2027-01');
  await month.selectOption('2027-01');
  assert.equal((await manual).headers()['x-tokedex-passive'], undefined);
  const nextMonth = page.waitForRequest((request) => new URL(request.url()).pathname === reportPath && request.headers()['x-tokedex-passive'] === '1');
  // A tab whose timers did not run while it was asleep catches up on focus.
  await page.clock.setSystemTime(new Date('2027-03-01T00:00:00.000Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(new URL((await nextMonth).url()).searchParams.get('period'), '2027-01');
  await expect(month).toHaveValue('2027-01');
  await expect.poll(() => month.locator('option').first().textContent()).toBe('March 2027 (to date)');
});

developerTest('Settings sets each of a workspace\'s limits in one place, says beside it what the organisation holds, and keeps a budget\'s window the API set', async ({ t }) => {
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
  await expect(page.getByRole('region', { name: 'In force' }), 'whoever may change the limits reads them at their fields').toHaveCount(0);
  await expect(page.getByRole('region', { name: /^Guardrail for / })).toHaveCount(0);
  await expect(policies.getByRole('radio'), 'models are Model access\'s alone').toHaveCount(0);
  // A field's label holds its hints, so the rate is found by the start of its name.
  await expect(settings.getByLabel('Requests a minute per key'), 'one rate').toHaveCount(1);
  await expect(settings.getByLabel('Default budget per API key (USD)', { exact: true }), 'one keys\' default').toHaveCount(1);
  await expect(settings.getByLabel('Maximum allowed per-key default (USD)', { exact: true }), 'no cap beside the default its own admins set').toHaveCount(0);
  await expect(budget.getByLabel('Default budget per API key (USD)', { exact: true }), 'the keys\' default is beside the most a key may be given').toHaveCount(0);
  await expect(settings.getByText(/^Contract's own lifetime budget/), 'the budget is said in its field, once').toHaveCount(0);
  // The rate the organisation holds Contract to is said at the rate's field, and where it changes, with every workspace in view.
  const rate = policies.locator('label.field', { hasText: 'Requests a minute per key' });
  await rate.getByText('In force: 60 a minute').waitFor();
  await expect.poll(() => rate.locator('.chip').innerText()).toBe('Organization, for Contract');
  await policies.getByText("The organization's own limits for Contract change in Policy as a file, with All workspaces selected.").waitFor();
  await expect(policies.getByRole('link', { name: 'Policy as a file', exact: true })).toHaveAttribute('href', '/settings/?ws=all#policy-file');
  // Its window is on screen beside the amount, so it changes only when someone changes it.
  await expect(budget.getByLabel("Contract's budget: window")).toHaveValue('total');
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
  await settled(page);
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
  // The page reads Contract again after the save, and its controls follow what it read.
  await afterBudget;
  await settled(page);
  await expect(access.getByRole('radio', { name: /^Everything the organization connects/ })).toBeChecked();
  await access.getByRole('radio', { name: /^Only listed models/ }).check();
  const save = access.getByRole('button', { name: 'Save model access', exact: true });
  await expect(save, 'a list must name a model').toBeDisabled();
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
    await expect(access.getByRole('alert')).toHaveText(/The availability read failed\./, { useInnerText: true });
    await expect(access.getByRole('radio', { name: /^Only listed models/ })).toBeChecked();
    await expect(access.getByRole('button', { name: 'Save model access', exact: true })).toHaveCount(1);
    await expect(access.getByText('No model is restricted to other workspaces.'), 'nothing said that the read would have told').toHaveCount(0);
  } finally {
    await page.unroute(availabilityOf);
  }
  // A day, a week and a month each say the reset the gateway counts to, under the budget's field.
  for (const window of ['day', 'week', 'month']) {
    const workspace = await budgetedWorkspace(`Contract by the ${window}`, window, '5.00');
    await openAt(page, `/settings/?ws=${workspace.id}`);
    const hint = page.getByRole('region', { name: 'Budget', exact: true }).locator('.field-hint').first();
    const resets = `Resets ${formatUtc(workspace.resetsAt)} (${formatLocal(workspace.resetsAt)}).`;
    await expect.poll(async () => (await hint.innerText()).slice(-resets.length), window).toBe(resets);
  }
});

/** A policy change made elsewhere, by a script or another admin, through its review. */
async function changeElsewhere(path, body) {
  const { review } = await control('PUT', `${path}?dryRun=true`, body);
  await control('PUT', path, { ...body, acknowledge: review.digest });
}

/** Saves the card, and applies its review when it asks for one, once the change is made. */
async function saveCard(page, card, name, path) {
  const applied = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === path && new URL(response.url()).search === '');
  const reviewed = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === path && new URL(response.url()).search !== '');
  await card.getByRole('button', { name, exact: true }).click();
  if ((await (await reviewed).json()).review.requiresAcknowledgment) await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes', exact: true }).click();
  assert.equal((await applied).ok(), true);
}

developerTest('an unsaved edit in each of a workspace\'s Settings cards is kept when another card is saved, with what changed elsewhere taken in around it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const path = `/control/v1/workspaces/${atlasId}`;
  // No provider signs anyone in to this gateway, so the groups are the test's.
  const team = { providerId: 'fixture-idp', group: 'fixture-team', role: 'developer' };
  let idpBindings = [team];
  await page.route((url) => url.pathname === path, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), idpBindings } });
  });
  const settings = await openAt(page, `/settings/?ws=${atlasId}`);
  const access = settings.getByRole('region', { name: 'Model access' });
  const budget = settings.getByRole('region', { name: 'Budget', exact: true });
  const policies = settings.getByRole('region', { name: /'s policies$/ });
  const groups = settings.getByRole('region', { name: 'Identity-provider groups' });
  const models = access.getByRole('group', { name: 'Listed models' });
  const [kept, dropped] = (await control('GET', path)).guardrail.models;
  await expect(models.getByLabel(kept, { exact: true })).toBeChecked();
  const added = (await models.locator('label').filter({ has: page.locator('input:not(:checked)') }).first().innerText()).trim();

  await models.getByLabel(added, { exact: true }).check();
  await budget.getByLabel("Atlas's monthly budget (USD)", { exact: true }).fill('25');
  await policies.getByLabel('Longest a key lives (days)').fill('30');
  await groups.getByRole('button', { name: 'Remove group fixture-team' }).click();
  // Meanwhile someone else narrows the models, sets the keys' rate and default budget, and binds another group.
  await changeElsewhere(`${path}/guardrail`, { guardrail: { models: [kept] } });
  await changeElsewhere(`${path}/rules`, { rules: { keyRpmMax: 40 }, keyBudgetDefault: { window: 'month', limit: '5' } });
  idpBindings = [team, { ...team, group: 'fixture-other' }];
  // Saving the name reads the workspace again, for every card.
  const name = settings.getByRole('region', { name: 'Name' });
  await name.getByLabel('Name').fill('Atlas two');
  await name.getByRole('button', { name: 'Save', exact: true }).click();
  await groups.getByText('fixture-other', { exact: true }).waitFor();
  await settled(page);

  await expect(name.getByLabel('Name'), 'the name saved').toHaveValue('Atlas two');
  await expect(budget.getByLabel("Atlas two's monthly budget (USD)", { exact: true }), 'the budget typed').toHaveValue('25');
  await expect(policies.getByLabel('Longest a key lives (days)'), 'the lifetime typed').toHaveValue('30');
  await expect(policies.getByLabel('Requests a minute per key'), 'the rate set elsewhere').toHaveValue('40');
  await expect(policies.getByLabel('Default budget per API key (USD)', { exact: true }), 'the default set elsewhere').toHaveValue('5.00');
  await expect(models.getByLabel(added, { exact: true }), 'the model ticked').toBeChecked();
  await expect(models.getByLabel(dropped, { exact: true }), 'the model taken off elsewhere').not.toBeChecked();
  await expect(groups.getByText('fixture-team', { exact: true }), 'the group removed').toHaveCount(0);
  // Each card then saves its own edit, over nothing anyone else changed.
  await saveCard(page, access, 'Save model access', `${path}/guardrail`);
  await saveCard(page, budget, 'Save', `${path}/guardrail`);
  await saveCard(page, policies, 'Save', `${path}/rules`);
  const stored = await control('GET', path);
  assert.deepEqual(
    [stored.name, [...stored.guardrail.models].sort(), stored.budget.limit, stored.rules, stored.keyBudgetDefault.limit],
    ['Atlas two', [kept, added].sort(), '25.00', { maxKeyLifetimeDays: 30, keyRpmMax: 40 }, '5.00'],
  );
});

developerTest('a limit typed while the last save is being read back is kept, for a workspace and the organization', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const workspace = `/control/v1/workspaces/${atlasId}`;
  for (const { ws, card: title, read, saves, limits } of [
    { ws: atlasId, card: "Atlas's policies", read: workspace, saves: `${workspace}/rules`, limits: (reply) => reply.rules },
    { ws: 'all', card: 'Organization policy', read: '/control/v1/policy', saves: '/control/v1/policy', limits: (reply) => reply.policy },
  ]) {
    const settings = await openAt(page, `/settings/?ws=${ws}`);
    const card = settings.getByRole('region', { name: title, exact: true });
    const lifetime = card.getByLabel('Longest a key lives (days)');
    const rate = card.getByLabel('Requests a minute per key');
    const lock = card.getByRole('checkbox', { name: 'Only the organisation binds identity-provider groups to workspace roles' });
    await lifetime.fill('60');
    // A save the gateway could not answer says so, until one goes through.
    await page.route((url) => url.pathname === saves, (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'The review failed.' } } }), { times: 1 });
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await card.getByRole('alert').getByText('The review failed.', { exact: false }).waitFor();
    const { held, land } = await holdRefresh(page, read, undefined, saves);
    await saveCard(page, card, 'Save', saves);
    await held;
    await rate.fill('70');
    if (ws === 'all') await lock.check();
    const landed = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === read);
    land();
    await landed;
    await settled(page);
    await expect(rate, 'the rate typed').toHaveValue('70');
    await expect(lifetime, 'the lifetime saved').toHaveValue('60');
    await expect(card.getByRole('alert'), 'the failure before it').toHaveCount(0);
    if (ws === 'all') await expect(lock, 'the box ticked').toBeChecked();
    await saveCard(page, card, 'Save', saves);
    assert.deepEqual(limits(await control('GET', read)), { maxKeyLifetimeDays: 60, keyRpmMax: 70 });
    await settled(page);
    await expect(card.getByRole('button', { name: 'Save', exact: true }), 'nothing is left to save').toBeDisabled();
  }
  assert.equal((await control('GET', '/control/v1/policy')).lockIdpBindings, true);
});

// ── A key's own budgets ────────────────────────────────────────────────────

developerTest('the owner sets, changes, resets and removes a key\'s own budget on its Budget tab, and a developer reads the meter alone', async ({ t }) => {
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
  await expect(daily.getByRole('button', { name: 'Reset spend' }), 'nothing is counted to give back').toHaveCount(0);
  await shot(page, 'self-host-13-key-own-budget');
  // A new limit, typed over the one it had; Escape there cancels it and leaves the drawer open, Enter saves it.
  await daily.getByRole('button', { name: 'Change' }).click();
  const limit = daily.getByLabel('New daily limit (USD)');
  await expect(limit).toHaveValue('5');
  await expect(daily.getByRole('button', { name: 'Save', exact: true }), 'the same amount is no change').toBeDisabled();
  await limit.press('Escape');
  await limit.waitFor({ state: 'detached' });
  await expect(drawer, 'Escape in the editor leaves the drawer open').toBeVisible();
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
  await settled(developer);
  await expect(samsKey.getByRole('heading', { name: 'Its own budgets' })).toHaveCount(0);
});

// ── Key hygiene where keys live ────────────────────────────────────────────

developerTest('the API keys page filters a workspace\'s keys to those outside its policy or expiring, from the address, and a developer lists only their own', async ({ t }) => {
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
  /**
   * The list once it shows only the key named. The key that leaves is waited for first: a new filter empties the
   * list until its keys are read, and until it does the old list still shows both.
   */
  const listsOnly = async (shown, gone) => {
    await row(gone).waitFor({ state: 'detached' });
    await row(shown).waitFor();
    await expect(table.locator('tbody tr')).toHaveCount(1);
  };

  await openAt(page, `/api-keys/?ws=${hygiene.id}`);
  await row('hygiene-forever').waitFor();
  await row('hygiene-tomorrow').waitFor();
  const outside = page.getByRole('checkbox', { name: 'Outside the policy' });
  await outside.click();
  await listsOnly('hygiene-forever', 'hygiene-tomorrow');
  await expect(outside).toBeChecked();
  await expect(page.locator('label', { has: outside })).toHaveAttribute('title', 'Expire later than 30 days from now, or never');
  await expect.poll(() => new URL(page.url()).searchParams.get('outsideLimits')).toBe('true');
  await shot(page, 'self-host-15-keys-outside-the-policy');
  // The box follows the address, which changes a moment after the click.
  await outside.click();
  await page.waitForURL((url) => !url.searchParams.has('outsideLimits'));
  await row('hygiene-tomorrow').waitFor();
  await row('hygiene-forever').waitFor();
  await expect.poll(() => new URL(page.url()).searchParams.get('outsideLimits')).toBe(null);

  // A link to the keys that expire soon opens with that filter on, and the other off.
  await openAt(page, `/api-keys/?ws=${hygiene.id}&expiring=7d`);
  await listsOnly('hygiene-tomorrow', 'hygiene-forever');
  await expect(page.getByRole('checkbox', { name: 'Expiring in 7 days' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Outside the policy' })).not.toBeChecked();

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
  await settled(developer);
  await expect.poll(() => theirs.getByRole('row').filter({ hasText: /atlas-tomorrow|Atlas app/ }).allInnerTexts(), 'no workspace key of Atlas is listed for its developer').toEqual([]);
});

atlasTest('a new key filter opens on its first page, and shows no keys read under other filters while they are read or after that fails', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const paged = await control('POST', '/control/v1/workspaces', { name: 'Paged' });
  await control('POST', '/control/v1/inference-keys', { name: 'paged-one', allowedModels: null, expiresIn: '30d', owner: { kind: 'service', workspaceId: paged.id } });
  const pageTwo = 'second-page-of-paged';
  const revokedReads = [];
  let failRevoked = true;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route((url) => url.pathname === '/control/v1/inference-keys' && url.searchParams.get('workspaceId') === paged.id && url.searchParams.get('limit') === '100', async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    if (url.searchParams.get('status') === 'revoked') {
      revokedReads.push(cursor);
      if (!failRevoked) return route.fallback();
      await held;
      return route.fulfill({ status: 502, json: { error: { message: 'The keys could not be read.', type: 'api_error', code: 'upstream_unavailable' } } }).catch(() => {});
    }
    url.searchParams.delete('cursor');
    const response = await route.fetch({ url: url.href });
    const json = await response.json();
    const data = cursor === pageTwo ? [{ ...json.data[0], id: 'key_second_page', name: 'paged-two' }] : json.data;
    return route.fulfill({ response, json: { ...json, data, page: { ...json.page, next: cursor === pageTwo ? null : pageTwo, hasMore: cursor !== pageTwo } } });
  });
  await openAt(page, `/api-keys/?ws=${paged.id}`);
  const table = page.getByRole('table', { name: 'Keys in Paged' });
  const row = (name) => table.getByRole('row').filter({ hasText: name });
  const next = page.getByRole('button', { name: 'Next', exact: true, disabled: false });
  await row('paged-one').waitFor();
  await next.click();
  await row('paged-two').waitFor();

  await page.getByLabel('Status', { exact: true }).selectOption({ label: 'Revoked' });
  await page.locator('table[aria-label="Keys in Paged"][aria-busy="true"]').waitFor();
  await expect(row('paged-two'), 'an active key is not shown while the revoked are read').toHaveCount(0);
  await expect(next, 'no Next into the active keys').toHaveCount(0);
  release();
  await page.getByRole('alert').filter({ hasText: 'The keys could not be read.' }).waitFor();
  await page.getByText('These keys could not be read', { exact: true }).waitFor();
  await expect(row('paged-two'), 'nor once their read failed').toHaveCount(0);
  await expect(next).toHaveCount(0);
  assert.ok(revokedReads.length > 0 && revokedReads.every((cursor) => cursor === null), `the revoked are read from their first page: ${JSON.stringify(revokedReads)}`);
  await shot(page, 'keys-filter-read-failed');
  failRevoked = false;
  await page.getByRole('alert').filter({ hasText: 'The keys could not be read.' }).getByRole('button', { name: 'Retry' }).click();
  await page.getByText('No keys match these filters.', { exact: true }).waitFor();
  await expect(page.getByText('These keys could not be read', { exact: true })).toHaveCount(0);
});

developerTest('a person\'s budget is set from their drawer on Members, in the workspace chosen and across every workspace, and Spend names them', async ({ t }) => {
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

developerTest('access changed again while the last change is being read back is kept, and saves', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const people = () => control('GET', `/control/v1/users?q=${encodeURIComponent(DEVELOPER.email)}`);
  const sam = (await people()).data[0];
  const path = `/control/v1/users/${sam.id}`;
  await openAt(page, `/members/?ws=${atlasId}&user=${sam.id}&userTab=access`);
  const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
  const { held, land } = await holdRefresh(page, path, undefined, `${path}/role-assignments`);
  await drawer.getByLabel('Access in Atlas', { exact: true }).selectOption('viewer');
  await drawer.getByRole('button', { name: 'Save access', exact: true }).click();
  await held;
  await drawer.getByLabel('Add to a workspace', { exact: true }).selectOption('ws_default');
  await drawer.getByRole('button', { name: 'Add', exact: true }).click();
  await drawer.getByLabel('Org role', { exact: true }).selectOption('viewer');
  land();
  await expect(drawer.getByRole('button', { name: 'Save access', exact: true })).toBeEnabled();
  await settled(page);
  await expect(drawer.getByLabel('Access in Default', { exact: true }), 'the workspace added').toHaveValue('developer');
  await expect(drawer.getByLabel('Org role', { exact: true }), 'the role chosen').toHaveValue('viewer');
  await expect(drawer.getByLabel('Access in Atlas', { exact: true }), 'what was saved').toHaveValue('viewer');
  await drawer.getByRole('button', { name: 'Save access', exact: true }).click();
  await drawer.getByText('Access saved.', { exact: true }).waitFor();
  const roles = (await people()).data[0].assignments.map((assignment) => [assignment.role, assignment.scope.workspaceId ?? null]).sort();
  assert.deepEqual(roles, [['viewer', null], ['workspace_developer', 'ws_default'], ['workspace_viewer', atlasId]]);
});

atlasTest('Members offers an invite only once it knows whose people it shows, so one begun is not lost', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  for (const tab of ['people', 'invites']) {
    const held = Promise.withResolvers();
    const listOf = (url) => url.pathname === '/control/v1/workspaces';
    await page.route(listOf, async (route) => {
      await held.promise;
      await route.fallback();
    });
    await page.goto(new URL(`/members/?tab=${tab}`, base).href);
    await page.getByRole('tabpanel').getByText('Loading…', { exact: true }).waitFor();
    await settled(page, 1);
    const invite = page.getByRole('button', { name: 'Invite teammate', exact: true });
    await expect(invite, `${tab}: whose people are shown is not known`).toHaveCount(0);
    held.resolve();
    await invite.first().click();
    const drawer = page.getByRole('dialog', { name: /^Invite/ });
    const email = drawer.getByLabel('Their email (optional)');
    await email.fill('new@example.test');
    await page.waitForURL((url) => url.searchParams.has('ws'));
    await settled(page);
    await expect(email, `${tab}: the invite begun`).toHaveValue('new@example.test');
    await page.unroute(listOf);
  }
});

developerTest('a limit typed before the budgets are read is kept when the key turns out to have one', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const atlasId = await workspaceId('Atlas');
  const minted = await control('POST', '/control/v1/inference-keys', { name: 'capped', allowedModels: null, expiresIn: '30d', owner: { kind: 'service', workspaceId: atlasId } });
  await control('POST', '/control/v1/budgets', { target: { kind: 'key', id: minted.id }, window: 'month', limit: '9', onLimit: 'alert' });
  let land;
  const landed = new Promise((resolve) => { land = resolve; });
  await page.route((url) => url.pathname === '/control/v1/budgets', async (route) => {
    await landed;
    await route.fallback();
  });
  const root = await openAt(page, `/spend/?ws=${atlasId}`);
  await root.getByRole('button', { name: '+ Set budget', exact: true }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('radiogroup', { name: 'What to cap' }).getByLabel(/^A key/).check();
  await drawer.getByRole('list', { name: 'keys' }).getByRole('button').filter({ hasText: 'capped' }).click();
  await drawer.getByLabel('Limit (USD)', { exact: true }).fill('30');
  land();
  await drawer.getByText('capped already has a budget a month, so you are editing it.', { exact: false }).waitFor();
  await expect(drawer.getByLabel('Limit (USD)', { exact: true }), 'the limit typed').toHaveValue('30');
  await expect(drawer.getByRole('radio', { name: 'Only alert' }), 'what was not touched is the budget\'s own').toBeChecked();
  // Another choice is another budget, or none: what the drawer shows is that one's.
  await control('POST', '/control/v1/budgets', { target: { kind: 'key', id: minted.id }, window: 'week', limit: '4' });
  await page.reload();
  await root.getByRole('button', { name: '+ Set budget', exact: true }).click();
  await drawer.getByRole('radiogroup', { name: 'What to cap' }).getByLabel(/^A key/).check();
  await drawer.getByRole('list', { name: 'keys' }).getByRole('button').filter({ hasText: 'capped' }).filter({ hasText: 'Budget' }).click();
  await expect(drawer.getByLabel('Limit (USD)', { exact: true })).toHaveValue('9');
  await drawer.getByLabel('Limit (USD)', { exact: true }).fill('12');
  await drawer.getByLabel('Window', { exact: true }).selectOption('week');
  await expect(drawer.getByLabel('Limit (USD)', { exact: true })).toHaveValue('4');
});

developerTest('Set budget chooses who is told of a key\'s alerts: the organization\'s admins, the key\'s holder, both or neither', async ({ t }) => {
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
  await expect(async () => assert.deepEqual([await admins.isChecked(), await holder.isChecked()], [true, true], 'a new budget tells both')).toPass();
  const summary = drawer.getByRole('region', { name: 'What this budget does' });
  await summary.getByText(`Alerts at 80% and 100% go to Organization admins and ${DEVELOPER.name}.`, { exact: false }).waitFor();
  await admins.uncheck();
  await summary.getByText(`Alerts at 80% and 100% go to ${DEVELOPER.name}.`, { exact: false }).waitFor();
  await summary.scrollIntoViewIfNeeded();
  // The drawer scrolls; its summary keeps its height rather than being squeezed to an empty box.
  await expect.poll(async () => (await summary.boundingBox()).height > 80, 'the summary is shown whole').toBeTruthy();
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
  await expect(async () => assert.deepEqual([await again.getByLabel('Organization admins', { exact: true }).isChecked(), await again.getByLabel(DEVELOPER.name, { exact: true }).isChecked()], [false, true])).toPass();
  await again.getByLabel(DEVELOPER.name, { exact: true }).uncheck();
  await editing.getByRole('region', { name: 'What this budget does' }).getByText('Alerts at 80% and 100% show on the Alerts page only.', { exact: false }).waitFor();
  const changed = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/control/v1/budgets/${budget.id}`);
  await editing.getByRole('button', { name: 'Save budget', exact: true }).click();
  assert.equal((await changed).status(), 200);
  assert.deepEqual((await control('GET', `/control/v1/budgets/${budget.id}`)).alertRecipients, []);
  await control('DELETE', `/control/v1/budgets/${budget.id}`);
});

atlasTest('Set budget caps a model in a workspace from Spend & budgets: alert only, then refusing, filtered by level, and removed', async ({ t }) => {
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
  await expect.poll(() => told.getByRole('checkbox').evaluateAll((boxes) => boxes.map((box) => [box.parentElement?.textContent, box.checked]))).toStrictEqual([['Atlas admins', true]]);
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
  await expect(applied.getByRole('row').filter({ hasText: 'Person' }), 'only model budgets under Models').toHaveCount(0);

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

atlasTest('an existing member’s invite refusal opens their access in the chosen workspace and preserves their other roles', async ({ t, gateway }) => {
  const { invited } = await masterKeyApi(gateway);
  await invited(TEAMMATE, { workspaceId: await workspaceId('Atlas'), role: 'viewer' });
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
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    requestReachedGateway();
    await heldReply;
    await route.fulfill({ response });
  });
  await invite.getByRole('button', { name: 'Create invite link', exact: true }).click();
  await reachedGateway;
  try {
    await expect(invite.getByLabel('Their email (optional)'), 'a delayed refusal cannot be attached to a different email').toBeDisabled();
  } finally {
    releaseReply();
  }
  const handoff = invite.getByRole('link', { name: 'Open member’s access', exact: true });
  await handoff.click();
  const access = page.getByRole('dialog', { name: TEAMMATE.name, exact: true });
  await access.getByRole('tab', { name: 'Access', selected: true }).waitFor();
  await expect.poll(() => new URL(page.url()).searchParams.get('ws')).toBe(workspace.id);
  await access.getByLabel('Add to a workspace', { exact: true }).locator(`option[value="${workspace.id}"]`).waitFor({ state: 'attached' });
  await expect(access.getByLabel('Add to a workspace', { exact: true })).toHaveValue(workspace.id);
  await expect(access.getByRole('button', { name: 'Save access', exact: true }), 'opening the hand-off has not changed access').toBeDisabled();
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

atlasTest('the selector finds a workspace by name once there are more than its list shows', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // Enough open workspaces for the search, made here.
  const open = (await control('GET', '/control/v1/workspaces')).data.filter((workspace) => workspace.status !== 'archived');
  for (let at = open.length; at <= 8; at += 1) await control('POST', '/control/v1/workspaces', { name: `Search check ${at}` });
  const atlasId = await workspaceId('Atlas');
  await openAt(page, '/api-keys/?ws=ws_default');
  await selector(page).click();
  const menu = page.getByRole('menu', { name: 'Choose a workspace' });
  await menu.waitFor();
  const search = page.getByRole('searchbox', { name: 'Find a workspace' });
  await expect(search, 'the search takes focus as the menu opens').toBeFocused();
  // The list scrolls under the search; All workspaces and the actions stay put.
  await expect.poll(() => menu.locator('.scope-options').evaluate((element) => element.scrollHeight > element.clientHeight), 'more workspaces than the list shows at once').toBeTruthy();
  await search.fill('atl');
  await expect.poll(() => menu.getByRole('group', { name: 'Your workspaces' }).locator('.scope-item-name').allInnerTexts()).toEqual(['Atlas']);
  await expect(menu.getByRole('group', { name: 'Organization overview' }).getByRole('menuitemradio'), 'All workspaces is always offered').toHaveCount(1);
  await search.fill('no such workspace');
  await menu.getByRole('status').getByText('No workspace matches “no such workspace”.', { exact: true }).waitFor();
  await expect(menu.getByRole('group', { name: 'Your workspaces' }).getByRole('menuitemradio')).toHaveCount(0);
  // Down from the search reaches the menu; Escape closes it.
  await search.fill('');
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitemradio').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  // Opened again, the search starts empty; Enter chooses the first workspace it found.
  await selector(page).click();
  await expect(search).toHaveValue('');
  await search.fill('ATLAS ');
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/api-keys/' && url.searchParams.get('ws') === atlasId);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await shot(page, 'self-host-19-selector-search');
});
