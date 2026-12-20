// What each role is offered on a key or a person, in a real browser: a
// control is shown exactly where the gateway allows the action it makes. A
// developer manages their own key from its drawer; an organisation viewer is
// offered no API key or admin key and no lifecycle on any key, but an access
// token from the presets it holds; a workspace admin creates only keys they
// may, and is offered no install-wide account action on another person; an
// admin key signed in to the dashboard is offered no action on a person that
// needs a person's session; a member with no workspace role, or someone with
// no organisation role, is offered no access token, and that member calls
// models in the Playground with a key they paste; a developer in two
// workspaces chooses where their first key goes with the workspace selector,
// which offers All workspaces to none of them; a workspace admin changes
// when a member's access ends, and an organisation viewer is offered no such
// change; an organisation admin changes it from the person's drawer, once
// other edits are saved, and gives an ended role a new end. Each test reads
// what the page offers, makes the action
// through the gateway, and fails when the two disagree. Then what an
// organisation Admin's changes keep: a provider they turn off in one
// workspace, which its Settings and its developer then read as off, a model
// they restrict to one workspace, which another's Playground stops offering, the
// expiry they choose for an admin key, an archived workspace they can still
// open and restore, and the secrets an offboarding shows once. Last, what a
// page offers once what it read changes under it: a workspace whose read is
// refused when it is opened again, and a developer and an organisation Admin
// made viewers while their page is open.
// Opt-in like the other browser suites, against a DISPOSABLE, FRESH gateway:
// it creates three workspaces, nine people by invite, and keys.
//
//   TOKEDEX_TEST_URL             the fresh gateway
//   TOKEDEX_TEST_MASTER_KEY      its master key
//   TOKEDEX_TEST_SCREENSHOTS     a directory for screenshots, optional
//   TOKEDEX_TEST_CHROMIUM        a Chromium or Chrome binary, optional

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test as playwrightTest } from './node-test-context.mjs';
import { chromium } from 'playwright';
import { ROUTER_PREFIX } from '../dist/model-choice.js';
import { syntheticCatalogueReport } from '../src/catalogue-report.fixtures.ts';
import { detectUserManagement, openPage, signInWithKey, signInWithPassword } from './user-management-harness.mjs';
import { assertReadOnlyUserDrawer } from './read-only-user-drawer.mjs';

const base = process.env.TOKEDEX_TEST_URL_ROLES;
if (!base) throw new Error('TOKEDEX_TEST_URL_ROLES is unset: run this suite with Playwright (playwright.config.mjs), which starts the disposable, fresh gateway');
const key = process.env.TOKEDEX_TEST_MASTER_KEY;
if (!key) throw new Error('Set TOKEDEX_TEST_MASTER_KEY to its master key');
const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const config = await detectUserManagement(base);
const test = config === null ? playwrightTest.skip : playwrightTest;
// The cases build on each other: after a failure the rest do not run.
playwrightTest.describe.configure({ mode: 'serial' });

const VIEWER = { name: 'Olu Viewer', email: 'olu@roles.example', password: 'amber thistle canoe whistle' };
const WORKSPACE_ADMIN = { name: 'Tariq Admin', email: 'tariq@roles.example', password: 'granite poppy lantern ferry' };
const DEVELOPER = { name: 'Dana Developer', email: 'dana@roles.example', password: 'willow copper basin echo' };
const ORG_ADMIN = { name: 'Ada Admin', email: 'ada@roles.example', password: 'harbour violet pebble lantern' };
const TWO_PLACES = { name: 'Bo Builder', email: 'bo@roles.example', password: 'meadow quartz ripple anchor' };
const MEMBER = { name: 'Mo Member', email: 'mo@roles.example', password: 'cobalt fern harbour spindle' };
const LEAVER = { name: 'Lee Leaver', email: 'lee@roles.example', password: 'tundra saffron kettle orbit' };
const DEMOTED_DEVELOPER = { name: 'Remy Developer', email: 'remy@roles.example', password: 'lagoon ember walnut prism' };
const DEMOTED_ADMIN = { name: 'Nia Admin', email: 'nia@roles.example', password: 'juniper flint marble kite' };

const origin = new URL(base).origin;
let browser;
let atlas;
let beta;
const people = {};
let adminKey;
let serviceKey;

/** A master-key session, as the sign-in card exchanges one: some routes (invites) take no bearer. */
let session;
async function masterSession() {
  const exchanged = await fetch(new URL('/auth/v1/session', base), { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ credential: key }) });
  if (!exchanged.ok) throw new Error(`the master key was not exchanged for a session: HTTP ${exchanged.status} ${await exchanged.text()}`);
  const cookie = exchanged.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const me = await (await fetch(new URL('/control/v1/me', base), { headers: { cookie } })).json();
  return { cookie, csrf: me.csrfToken };
}

/** The control API as the master key's session. */
async function control(method, path, body) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: { cookie: session.cookie, 'X-TOKEDEX-CSRF': session.csrf, 'content-type': 'application/json', origin },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text}`);
  return text === '' ? {} : JSON.parse(text);
}

/** An invite to `target`, accepted with a password; the new person's id. */
async function invited(person, target) {
  const invite = await control('POST', '/control/v1/invites', { email: person.email, target });
  const token = String(invite.url).slice(String(invite.url).indexOf('#invite=') + '#invite='.length);
  const accepted = await fetch(new URL('/auth/v1/invites/accept', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ token, displayName: person.name, password: person.password }),
  });
  if (!accepted.ok) throw new Error(`accepting ${person.email}: HTTP ${accepted.status} ${await accepted.text()}`);
  // The person an invite makes takes its id.
  return `usr_${String(invite.id).slice('inv_'.length)}`;
}

/** A control call from the signed-in page, as the dashboard makes it: its session and CSRF token. */
async function asPage(page, method, path, body) {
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

/** Which of these buttons a drawer offers. */
async function offered(drawer, names) {
  const shown = [];
  for (const name of names) if ((await drawer.getByRole('button', { name, exact: true }).count()) > 0) shown.push(name);
  return shown;
}

/** The status of the control call a click makes. */
async function statusOfClick(page, pattern, click) {
  const [response] = await Promise.all([page.waitForResponse((reply) => pattern.test(new URL(reply.url()).pathname) && reply.request().method() !== 'GET'), click()]);
  return response.status();
}

const NONE_FITS = 'An access token acts with permissions you hold, and you hold none it can carry yet.';
const NO_ORG_ROLE = 'Access tokens come with a role in the organisation. Ask an admin for one.';

function responseTo(page, pathname) {
  return page.waitForResponse((reply) => new URL(reply.url()).pathname === pathname && reply.request().method() === 'GET');
}

/**
 * The access tokens tab, settled: the presets its drawer offers once they and
 * the workspaces they name are read, with the one it starts on; or, when it
 * offers no Create button, which reason the tab gives.
 */
async function tokenPresets(page) {
  await page.goto(`${base}/account/?tab=tokens`);
  const create = page.getByRole('button', { name: 'Create access token' });
  await create.or(page.getByText(NONE_FITS)).or(page.getByText(NO_ORG_ROLE)).first().waitFor();
  if ((await create.count()) === 0) return { reason: (await page.getByText(NONE_FITS).count()) > 0 ? NONE_FITS : NO_ORG_ROLE };
  await create.click();
  const presets = page.getByRole('dialog', { name: 'Create an access token' }).getByRole('group', { name: 'What it can do' });
  await presets.getByRole('radio').first().waitFor();
  const rows = presets.locator('.option-row');
  // A workspace is named once the page's list of them has rendered, which it reads for every page, not for the drawer.
  await rows.filter({ hasText: /ws_[0-9A-Z]{20,}/ }).first().waitFor({ state: 'detached' });
  const labels = (await rows.allInnerTexts()).map((text) => text.split('\n')[0].trim());
  const checked = await rows.evaluateAll((elements) => elements.findIndex((element) => element.querySelector('input')?.checked === true));
  return { labels, chosen: labels[checked] };
}

/** Choose a preset by the start of its label. */
async function choosePreset(page, label) {
  await page.getByRole('dialog', { name: 'Create an access token' }).getByRole('radio', { name: new RegExp(`^${label}`) }).check();
}

/** A stored key's grants, in an order that does not depend on how the gateway stores them. */
function sortedGrants(grants) {
  return (grants ?? []).map((statement) => JSON.stringify({ permissions: [...statement.permissions].sort(), scope: statement.scope })).sort();
}

/** Create the access token the drawer has chosen, and the status the gateway answers. */
async function createToken(page) {
  const drawer = page.getByRole('dialog', { name: 'Create an access token' });
  return statusOfClick(page, /^\/control\/v1\/management-keys$/, () => drawer.getByRole('button', { name: 'Create key' }).click());
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true, animations: 'disabled' });
}

/** A `datetime-local` value in the browser's zone, which the test process shares. */
function localInput(ms) {
  const at = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The control call a click makes, and what it sent. */
async function callOfClick(page, pathname, click) {
  const [response] = await Promise.all([page.waitForResponse((reply) => new URL(reply.url()).pathname === pathname && reply.request().method() === 'POST'), click()]);
  return { status: response.status(), sent: response.request().postDataJSON(), reply: await response.json() };
}

playwrightTest.beforeAll(async () => {
  if (config === null) return;
  browser = await chromium.launch({ executablePath: process.env.TOKEDEX_TEST_CHROMIUM });
  session = await masterSession();
  await control('POST', '/control/v1/profile', { displayName: 'Test operator', email: 'operator@roles.example', password: 'maple thistle canoe whistle' });
  session = await masterSession();
  atlas = (await control('POST', '/control/v1/workspaces', { name: 'Atlas', purpose: 'project' })).id;
  beta = (await control('POST', '/control/v1/workspaces', { name: 'Beta', purpose: 'project' })).id;
  people.viewer = await invited(VIEWER, { role: 'viewer' });
  people.admin = await invited(WORKSPACE_ADMIN, { workspaceId: atlas, role: 'admin' });
  people.developer = await invited(DEVELOPER, { workspaceId: atlas, role: 'developer' });
  // Org members as well, as a team's people are: an org role is what lets a person hold access tokens.
  for (const [userId, role] of [[people.admin, 'workspace_admin'], [people.developer, 'workspace_developer']]) {
    await control('PUT', `/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'member' }, { role, scope: { workspaceId: atlas } }] });
  }
  people.orgAdmin = await invited(ORG_ADMIN, { role: 'admin' });
  people.member = await invited(MEMBER, { role: 'member' });
  // A developer in two workspaces, neither of them the Default workspace.
  people.twoPlaces = await invited(TWO_PLACES, { workspaceId: atlas, role: 'developer' });
  await control('PUT', `/control/v1/users/${people.twoPlaces}/role-assignments`, {
    assignments: [{ role: 'workspace_developer', scope: { workspaceId: atlas } }, { role: 'workspace_developer', scope: { workspaceId: beta } }],
  });
  adminKey = (await control('POST', '/control/v1/management-keys', { name: 'ci-admin', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } })).id;
  serviceKey = (await control('POST', '/control/v1/inference-keys', { name: 'atlas-app', allowedModels: null, owner: { kind: 'service', workspaceId: atlas } })).id;
});

playwrightTest.afterAll(async () => {
  await browser?.close();
});

const LIFECYCLE = ['Rotate', 'Disable', 'Enable', 'Revoke', 'Save'];

test('a Developer manages their own key from its drawer, as the gateway lets them', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEVELOPER.email, DEVELOPER.password);
  const minted = await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'dana-laptop', allowedModels: null, owner: { kind: 'personal', userId: people.developer, workspaceId: atlas } });
  assert.equal(minted.status, 201, `the developer mints their own key: ${JSON.stringify(minted.body)}`);
  const keyId = minted.body.id;

  await page.goto(`${base}/api-keys/?ws=${atlas}&key=${keyId}&type=inference`);
  const drawer = page.getByRole('dialog', { name: 'dana-laptop' });
  await drawer.getByText('Held by', { exact: true }).waitFor();
  const shown = await offered(drawer, LIFECYCLE);
  await shot(page, 'roles-01-developer-own-key');

  // The same person, through the gateway.
  const api = {
    edit: (await asPage(page, 'PATCH', `/control/v1/inference-keys/${keyId}`, { name: 'dana-laptop-renamed' })).status,
    disable: (await asPage(page, 'POST', `/control/v1/inference-keys/${keyId}/disable`, {})).status,
    enable: (await asPage(page, 'POST', `/control/v1/inference-keys/${keyId}/enable`, {})).status,
    rotate: (await asPage(page, 'POST', `/control/v1/inference-keys/${keyId}/rotate`, {})).status,
  };
  for (const [action, status] of Object.entries(api)) assert.ok(status >= 200 && status < 300, `the gateway lets the developer ${action} their key (HTTP ${status})`);
  assert.deepEqual(shown, ['Rotate', 'Disable', 'Revoke', 'Save'], `the drawer offers ${JSON.stringify(shown)}, though the gateway answered ${JSON.stringify(api)}`);
});

test('an organisation Viewer is offered no All workspaces, and no admin-key creation or lifecycle', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, VIEWER.email, VIEWER.password);
  // Every workspace at once is an org administrator's: an address asking for it opens the Default workspace instead.
  await page.goto(`${base}/api-keys/?ws=all&tab=admin`);
  await page.waitForURL((url) => url.searchParams.get('ws') === 'ws_default');
  await page.getByRole('heading', { name: 'Admin keys of Default', exact: true }).waitFor();
  await page.locator('.sb-scope').getByRole('button', { name: 'Workspace: Default', exact: true }).click();
  const choices = await page.getByRole('menu', { name: 'Choose a workspace' }).locator('.scope-item-name').allInnerTexts();
  await page.keyboard.press('Escape');
  assert.deepEqual(choices.sort(), ['Atlas', 'Beta', 'Default'], 'each workspace, and not All workspaces');
  // The organisation's admin key, opened by its address.
  await page.goto(`${base}/api-keys/?ws=ws_default&tab=admin&key=${adminKey}&type=management`);
  await page.getByRole('heading', { name: 'Admin keys of Default', exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  const create = await page.getByRole('button', { name: 'Create admin key' }).count();
  const drawer = page.getByRole('dialog', { name: 'ci-admin' });
  await drawer.getByText('Held by', { exact: true }).waitFor();
  const shown = await offered(drawer, LIFECYCLE);
  await shot(page, 'roles-02-viewer-admin-key');

  const disabled = shown.includes('Disable') ? await statusOfClick(page, new RegExp(`/control/v1/management-keys/${adminKey}/disable$`), () => drawer.getByRole('button', { name: 'Disable', exact: true }).click()) : null;
  const status = (await control('GET', `/control/v1/management-keys/${adminKey}`)).status;
  assert.equal(status, 'active', 'the gateway refuses the viewer: the key is unchanged');
  assert.deepEqual({ create, shown }, { create: 0, shown: [] }, `a viewer is offered Create admin key ×${create} and ${JSON.stringify(shown)}; clicking Disable answered HTTP ${disabled}`);
});

test('an organisation Viewer is offered no lifecycle in the API keys page\'s drawer', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, VIEWER.email, VIEWER.password);
  await page.goto(`${base}/api-keys/?ws=${atlas}&key=${serviceKey}&type=inference`);
  const drawer = page.getByRole('dialog', { name: 'atlas-app' });
  await drawer.getByText('Held by', { exact: true }).waitFor();
  const shown = await offered(drawer, LIFECYCLE);
  await shot(page, 'roles-03-viewer-api-key');

  const disabled = shown.includes('Disable') ? await statusOfClick(page, new RegExp(`/control/v1/inference-keys/${serviceKey}/disable$`), () => drawer.getByRole('button', { name: 'Disable', exact: true }).click()) : null;
  const status = (await control('GET', `/control/v1/inference-keys/${serviceKey}`)).status;
  assert.equal(status, 'active', 'the gateway refuses the viewer: the key is unchanged');
  assert.deepEqual(shown, [], `a viewer is offered ${JSON.stringify(shown)}; clicking Disable answered HTTP ${disabled}`);
});

test('an organisation Viewer is offered no key creation on the API keys page', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, VIEWER.email, VIEWER.password);
  await page.goto(`${base}/api-keys/?ws=${atlas}`);
  await page.getByRole('table', { name: 'Keys in Atlas' }).getByText('atlas-app', { exact: true }).waitFor();
  const apiKey = await page.getByRole('button', { name: 'Create key', exact: true }).count();
  await page.getByRole('tab', { name: 'Admin keys' }).click();
  await page.getByRole('table', { name: 'Admin keys of Atlas' }).waitFor();
  await page.waitForLoadState('networkidle');
  const adminKey = await page.getByRole('button', { name: 'Create admin key' }).count();
  await shot(page, 'roles-06-viewer-api-keys-page');

  // What each drawer would send by default, through the gateway.
  const minted = {
    apiKey: await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'viewer-key', allowedModels: null, owner: { kind: 'none', userId: null, workspaceId: null } }),
    adminKey: await asPage(page, 'POST', '/control/v1/management-keys', { name: 'viewer-admin', preset: 'viewer' }),
  };
  assert.deepEqual([minted.apiKey.status, minted.adminKey.status], [403, 403], `the gateway refuses the viewer both: ${JSON.stringify(minted)}`);
  assert.deepEqual({ apiKey, adminKey }, { apiKey: 0, adminKey: 0 }, `a viewer is offered Create key ×${apiKey} and Create admin key ×${adminKey}`);
});

test('a Workspace Admin creates an API key of their own in their workspace, and is offered no organisation admin key', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, WORKSPACE_ADMIN.email, WORKSPACE_ADMIN.password);
  // Atlas is the one workspace they see: the pages open on it.
  await page.goto(`${base}/api-keys/`);
  await page.waitForURL((url) => url.searchParams.get('ws') === atlas);
  await page.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Atlas' });
  await drawer.getByRole('radio', { name: /^You \(personal\)/ }).waitFor();
  await drawer.getByLabel('Name', { exact: true }).fill('tariq-laptop');
  const own = await drawer.getByRole('radio', { name: /^You \(personal\)/ }).isChecked();
  // A key offered to someone, or one in the Default workspace, which they do not run, is not theirs to make.
  const offer = await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'for-dana', allowedModels: null, owner: { kind: 'personal', userId: people.developer, workspaceId: null }, secretless: true });
  assert.equal(offer.status, 403, `the gateway refuses them an offer to Dana: ${JSON.stringify(offer.body)}`);
  await shot(page, 'roles-07-workspace-admin-create-api-key');
  const created = await statusOfClick(page, /^\/control\/v1\/inference-keys$/, () => drawer.getByRole('button', { name: 'Create key' }).click());
  assert.equal(created, 201, 'the drawer sends a key the gateway mints: their own, in Atlas');
  assert.equal(own, true, 'their own key is where the drawer starts');
  await page.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();
  const mine = (await control('GET', `/control/v1/inference-keys?workspaceId=${atlas}&limit=100`)).data.find((entry) => entry.name === 'tariq-laptop');
  assert.deepEqual(mine?.owner, { kind: 'personal', userId: people.admin, workspaceId: atlas });

  // The organisation's admin keys are listed under All workspaces, which is not theirs to choose: Atlas's own open instead.
  const fresh = await openPage(t, browser, base);
  await signInWithPassword(fresh, base, WORKSPACE_ADMIN.email, WORKSPACE_ADMIN.password);
  await fresh.goto(`${base}/api-keys/?ws=all&tab=admin`);
  await fresh.waitForURL((url) => url.searchParams.get('ws') === atlas);
  await fresh.getByRole('table', { name: 'Admin keys of Atlas' }).waitFor();
  const orgList = await fresh.getByRole('table', { name: 'Admin keys', exact: true }).count();
  const refused = await asPage(fresh, 'POST', '/control/v1/management-keys', { name: 'org-admin', preset: 'viewer' });
  assert.equal(refused.status, 403, `an organisation admin key is not theirs to mint: ${JSON.stringify(refused.body)}`);
  assert.equal(orgList, 0, 'a workspace admin is shown no organisation admin keys to create');
});

test('an organisation Admin\'s key in the Default workspace is their own or the workspace\'s, and the gateway refuses an offer to someone who holds no key there', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/api-keys/?ws=ws_default`);
  await page.getByRole('table', { name: 'Keys in Default' }).waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create a key in Default' });
  const whose = drawer.getByRole('group', { name: 'Who it belongs to' });
  await whose.getByRole('radio').first().waitFor();
  const choices = (await whose.locator('.option-row').allInnerTexts()).map((text) => text.split('\n')[0].trim());
  await whose.getByRole('radio', { name: /^Workspace key/ }).check();
  await drawer.getByLabel('Name', { exact: true }).fill('default-service');
  await shot(page, 'roles-08-org-admin-workspace-key');
  const minted = await callOfClick(page, '/control/v1/inference-keys', () => drawer.getByRole('button', { name: 'Create key' }).click());
  await page.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();
  // An org viewer and Atlas's people hold no key in Default; the gateway refuses an offer to any of them.
  const refused = await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'for-dana', allowedModels: null, owner: { kind: 'personal', userId: people.developer, workspaceId: null }, secretless: true });
  assert.deepEqual([refused.status, refused.body.error?.code], [403, 'holder_cannot_hold_keys']);
  assert.deepEqual(choices, ['You (personal)', 'Workspace key'], 'an org admin makes keys of their own and of the workspace');
  assert.equal(minted.status, 201, JSON.stringify(minted.reply));
  assert.notEqual(minted.reply.owner?.kind, 'personal', 'the workspace key is held by nobody');
  assert.equal(minted.reply.owner?.workspaceId, 'ws_default');
});

test('a developer in two workspaces makes their first key in the one chosen at the top of the sidebar, and is never offered Default', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, TWO_PLACES.email, TWO_PLACES.password);
  // They hold no key yet, so the list is its empty state, with the first-key flow, in the first workspace they develop in.
  await page.goto(`${base}/api-keys/`);
  await page.waitForURL((url) => url.searchParams.get('ws') === atlas);
  await page.getByRole('heading', { name: 'Create your first API key' }).waitFor();
  const trigger = page.locator('.sb-scope').getByRole('button', { name: 'Workspace: Atlas', exact: true });
  await trigger.click();
  const places = (await page.getByRole('menu', { name: 'Choose a workspace' }).locator('.scope-item-name').allInnerTexts()).sort();
  await shot(page, 'roles-09-two-workspaces-first-key');
  await page.getByRole('menu', { name: 'Choose a workspace' }).getByRole('menuitemradio').filter({ has: page.locator('.scope-item-name').getByText('Beta', { exact: true }) }).click();
  await page.waitForURL((url) => url.searchParams.get('ws') === beta);
  await page.getByRole('table', { name: 'Keys in Beta' }).waitFor();
  const first = page.getByRole('button', { name: 'Use with Claude Code' });
  const minted = await callOfClick(page, '/control/v1/inference-keys', () => first.click());
  await page.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();
  const refused = await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'personal-first', allowedModels: null, owner: { kind: 'personal', userId: people.twoPlaces, workspaceId: 'ws_default' } });
  assert.equal(refused.status, 403, `the gateway refuses them a key in Default: ${JSON.stringify(refused.body)}`);
  assert.deepEqual(places, ['Atlas', 'Beta'], 'the workspaces they develop in, and not Default');
  assert.deepEqual([minted.status, minted.sent.owner], [201, { kind: 'personal', userId: people.twoPlaces, workspaceId: beta }], JSON.stringify(minted.reply));
});

test('the quick start makes a developer in two workspaces their key in the one chosen at the top of the sidebar, though they cannot see provider credentials', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, TWO_PLACES.email, TWO_PLACES.password);
  const card = page.locator('section.quick-start');
  await card.getByRole('heading', { name: 'Quick start' }).waitFor();
  // Credentials are an administrator's to see, but the models the gateway can call show that a provider is connected: the step is ticked.
  await card.getByText('A provider is connected:', { exact: false }).waitFor();
  assert.equal(await card.locator('li.checklist-step').first().getAttribute('class'), 'checklist-step done');
  const createKey = card.getByRole('button', { name: 'Create API key' });
  const trigger = page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / });
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Choose a workspace' });
  assert.deepEqual((await menu.locator('.scope-item-name').allInnerTexts()).sort(), ['Atlas', 'Beta'], 'never sent to Default');
  await menu.getByRole('menuitemradio').filter({ has: page.locator('.scope-item-name').getByText('Beta', { exact: true }) }).click();
  await page.waitForURL((url) => url.searchParams.get('ws') === beta);
  await page.getByRole('button', { name: 'Workspace: Beta', exact: true }).waitFor();
  const minted = await callOfClick(page, '/control/v1/inference-keys', () => createKey.click());
  assert.deepEqual([minted.status, minted.sent.owner, minted.sent.tags], [201, { kind: 'personal', userId: people.twoPlaces, workspaceId: beta }, ['quick-start']]);
  await card.locator('.quick-start-command pre').waitFor();
  await card.getByRole('button', { name: 'Show key' }).click();
  assert.ok((await card.locator('.quick-start-command pre').textContent()).includes(minted.reply.token));
  await trigger.click();
  await menu.getByRole('menuitemradio').filter({ has: page.locator('.scope-item-name').getByText('Atlas', { exact: true }) }).click();
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  await card.getByRole('button', { name: 'Copy template' }).waitFor();
  assert.ok(!(await card.textContent()).includes(minted.reply.token));
  assert.equal(await card.getByRole('button', { name: 'Show key' }).count(), 0);
});

test('a member with no role in a workspace, and someone with no org role, are offered no access token', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, MEMBER.email, MEMBER.password);
  const presets = await tokenPresets(page);
  await shot(page, 'roles-10-member-access-tokens');
  const refused = await asPage(page, 'POST', '/control/v1/management-keys', { name: 'my viewer', personal: true, preset: 'viewer', expiresIn: '30d' });
  assert.deepEqual([refused.status, refused.body.error?.code], [403, 'grant_not_permitted'], 'the gateway refuses the member every preset: they hold none of one');
  assert.deepEqual(presets, { reason: NONE_FITS }, 'no Create access token for the member, and why');

  // Bo develops in two workspaces and holds no org role, which is what confers access tokens.
  const bo = await openPage(t, browser, base);
  await signInWithPassword(bo, base, TWO_PLACES.email, TWO_PLACES.password);
  const boPresets = await tokenPresets(bo);
  const boRefused = await asPage(bo, 'POST', '/control/v1/management-keys', { name: 'my keys', personal: true, preset: 'workspace-key-manager', scope: { workspaceIds: [atlas], userIds: [people.twoPlaces] }, expiresIn: '30d' });
  assert.equal(boRefused.status, 403, `the gateway refuses them any token: ${JSON.stringify(boRefused.body)}`);
  assert.deepEqual(boPresets, { reason: NO_ORG_ROLE }, 'no Create access token without an org role, and why');
});

/** The sidebar's Gateway group: its links, in order. */
async function gatewayEntries(page) {
  const group = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('group', { name: 'Gateway', exact: true });
  await group.waitFor();
  return group.getByRole('link').allTextContents();
}

test('a Developer sees the Providers their workspace can use, read-only, and none of the credentials behind them', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEVELOPER.email, DEVELOPER.password);
  await page.goto(`${base}/?ws=${atlas}`);
  await page.getByRole('button', { name: 'Workspace: Atlas', exact: true }).waitFor();
  assert.deepEqual(await gatewayEntries(page), ['Providers', 'Models & Routing'], 'what the gateway calls, as Atlas sees it');

  await page.goto(`${base}/providers/?ws=${atlas}`);
  const table = page.getByRole('table', { name: 'Providers in Atlas', exact: true });
  await table.waitFor();
  await shot(page, 'roles-providers-read-only');
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Provider', 'In Atlas', 'Models']);
  const providersPage = page.locator('#page-providers');
  const text = await providersPage.innerText();
  assert.doesNotMatch(text, /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, 'no env-var name');
  assert.doesNotMatch(text, /Stored in the gateway|From the environment|set in the environment/, 'no credential source');
  for (const name of ['+ Add key', 'Remove', 'Manage access']) assert.equal(await providersPage.getByRole('button', { name, exact: true }).count(), 0, `no ${name}`);
  assert.equal(await providersPage.getByRole('link', { name: 'Get key' }).count(), 0, 'no Get key');
  assert.equal(await providersPage.locator('.explainer').count(), 0, 'no credentials explainer');
  // What the page leaves out is what the gateway refuses them.
  const bindings = await asPage(page, 'GET', '/control/keys');
  assert.equal(bindings.status, 403, `the gateway refuses the developer the credential bindings: ${JSON.stringify(bindings.body)}`);
  // Each model count opens Models in Atlas, filtered to that provider.
  const counts = table.getByRole('link');
  if ((await counts.count()) > 0) {
    await counts.first().click();
    await page.waitForURL((url) => url.pathname === '/models/' && url.searchParams.get('ws') === atlas && url.searchParams.has('provider'));
  }
});

test('a Developer\'s Models page loads with what Atlas can call, and offers nothing to add or change', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEVELOPER.email, DEVELOPER.password);
  await page.goto(`${base}/models/?ws=${atlas}`);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  await models.waitFor();
  await models.getByRole('columnheader', { name: 'In Atlas', exact: true }).waitFor();
  // What each model Atlas's keys can call costs there, though a Developer may not read the price list.
  await models.getByRole('columnheader', { name: 'Price per 1M tokens', exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  await shot(page, 'roles-models-read-only');
  const modelsPage = page.locator('#page-models');
  assert.equal(await modelsPage.getByRole('alert').count(), 0, `no error: ${await modelsPage.getByRole('alert').allInnerTexts()}`);
  assert.match(await modelsPage.locator('.page-head').innerText(), /The models Atlas’s keys can call\. An administrator sets providers and routing\./);
  assert.equal(await modelsPage.getByRole('button', { name: '+ Add model', exact: true }).count(), 0, 'no Add model');
  assert.equal(await modelsPage.getByRole('tab', { name: 'Routing', exact: true }).count(), 0, 'no Routing tab');
  // A model's details offer its ID and the Playground, and no change.
  const first = models.locator('tbody .models-name').first();
  if ((await first.count()) > 0) {
    await first.click();
    const drawer = page.getByRole('dialog', { name: 'Model details', exact: true });
    await drawer.waitFor();
    assert.equal(await drawer.getByRole('button', { name: 'Copy model ID' }).count(), 1);
    assert.deepEqual(await offered(drawer, ['Edit router', 'Delete custom model']), []);
    assert.equal(await drawer.getByRole('button', { name: /^(Change routing|Rename) / }).count(), 0, 'no Change routing or Rename');
    assert.equal(await drawer.getByRole('checkbox').count(), 0, 'no access or discovery setting');
  }
});

test('a Developer reads a model\'s provider order with no drag handles and nothing to change it with', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEVELOPER.email, DEVELOPER.password);
  // A model on two providers in order on two APIs, the only one this page is told of, as a gateway serving it would answer.
  const model = 'fixture/developer-ordered-model';
  const groups = [['openai.chat-completions', 'chat'], ['anthropic.messages', 'messages']].map(([clientDialectId, api]) => ({
    groupId: `fixture-developer-${api}`, publicModelId: model, clientDialectId, enabled: true, listed: true, addressable: true, available: true, gatewayStatus: 'routeable',
    providerIds: ['alpha', 'beta'], readyProviderIds: ['alpha', 'beta'], routingStrategyId: 'routing.ordered.v1',
    deploymentIds: [`fixture-developer-alpha-${api}`, `fixture-developer-beta-${api}`],
  }));
  const deployments = groups.flatMap((group) => [['alpha', 'Alpha Fixture'], ['beta', 'Beta Fixture']].map(([providerId, providerName]) => ({
    deploymentId: `fixture-developer-${providerId}-${group.groupId.split('-').at(-1)}`, providerId, providerName, upstreamModelId: `${providerId}-upstream`, ready: true,
    groups: [{ groupId: group.groupId, publicModelId: model, clientDialectId: group.clientDialectId, addressable: true }],
  })));
  await page.route('**/control/v1/catalogue/groups', (route) => route.fulfill({ json: { data: groups, model_groups: [], deployments } }));
  const sources = groups.map(({ groupId, clientDialectId }) => ({ groupId, publicModelId: model, clientDialectId, enabled: true, listed: true }));
  await page.route('**/control/compiled/addresses', (route) => route.fulfill({ json: {
    sources, intent: { sourceEdits: {}, addresses: {} }, problems: [], modelGroups: [], serving: { memberOnly: [], unaddressed: [] },
    addresses: sources.map((source) => ({ clientDialectId: source.clientDialectId, address: model, groupId: source.groupId, reviewedHolder: source.groupId, sourceGroupId: source.groupId, origin: 'reviewed' })),
  } }));
  await page.goto(`${base}/models/?ws=${atlas}`);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  await models.getByRole('button', { name: model, exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Model details', exact: true });
  for (const api of ['Chat Completions', 'Messages']) {
    const order = drawer.getByRole('region', { name: `${api} provider order`, exact: true });
    await order.getByText('Default: cheapest, then first-party, then A–Z', { exact: true }).waitFor();
    assert.deepEqual(await order.locator('.models-provider-order-name > span:first-child').allTextContents(), ['Alpha Fixture', 'Beta Fixture']);
  }
  assert.equal(await drawer.getByRole('button', { name: /^Drag / }).count(), 0, 'no drag handle');
  assert.equal(await drawer.locator('[draggable="true"]').count(), 0, 'no row drags');
  assert.equal(await drawer.getByRole('button', { name: 'Change provider routing', exact: true }).count(), 0, 'no editor');
});

test('a member with no role in a workspace is not shown Providers', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, MEMBER.email, MEMBER.password);
  assert.deepEqual(await gatewayEntries(page), ['Models & Routing'], 'the models every reader may see, and no workspace\'s providers');
});

test('a member with no role in a workspace opens the Playground from the sidebar and calls models with a key they paste', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const mints = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/control/v1/playground-keys') mints.push(request.method());
  });
  await signInWithPassword(page, base, MEMBER.email, MEMBER.password);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Playground', exact: true }).click();
  const picker = page.getByRole('group', { name: 'Key for this playground' });
  await picker.getByText('Paste an API key to call models.', { exact: true }).waitFor();
  await picker.getByRole('button', { name: 'Use a different key', exact: true }).click();
  await picker.getByLabel('Paste an API key').waitFor();
  await shot(page, 'roles-member-playground');
  assert.equal(await page.getByText('No workspace yet').count(), 0, 'the page itself, not the workspace fallback');
  assert.deepEqual(mints, [], 'no playground key is made: there is no workspace to make it in');
});

test('catalogue reports follow refreshed grants even when an old read completes late', async ({ t }) => {
  const page = await openPage(t, browser, base);
  const reason = 'A saved key loses access to a model.';
  const reports = { reports: [{ ...syntheticCatalogueReport, verdict: 'review', reasons: [reason] }] };
  const path = '/control/catalogue/reports';
  await page.route('**' + path, (route) => route.fulfill({ json: reports }));
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  const banner = page.getByRole('status', { name: 'Catalogue updated' });
  await banner.getByText('Review catalogue changes', { exact: true }).click();
  await banner.getByText(reason).waitFor();

  // A normal demotion retains catalogue.read. Also exercise a context with no read grant.
  const admin = await (await page.request.get(base + '/control/v1/me')).json();
  const refresh = async (permissions) => {
    const me = permissions === null ? admin : { ...admin, permissions, installPermissions: permissions, grants: [] };
    await page.route('**/control/v1/me', (route) => route.fulfill({ json: me }), { times: 1 });
    const reread = responseTo(page, '/control/v1/me');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await reread;
  };
  await refresh(['catalogue.read']);
  await banner.getByText('An administrator can acknowledge these changes.').waitFor();
  assert.equal(await banner.getByText(reason).count(), 0);
  await refresh([]);
  await banner.waitFor({ state: 'detached' });

  const late = Promise.withResolvers();
  await page.route('**' + path, (route) => late.resolve(route), { times: 1 });
  await refresh(null);
  const pending = await late.promise;
  const updates = page.getByRole('button', { name: 'Gateway updates', exact: true });
  await updates.waitFor();
  await refresh([]);
  await updates.waitFor({ state: 'detached' });
  const reply = responseTo(page, path);
  await pending.fulfill({ json: reports });
  await (await reply).finished();
  await page.waitForLoadState('networkidle');
  assert.equal(await banner.count(), 0, 'a late report cannot reappear after permission loss');
});

/** Only the release versions/check are synthetic. Preserve the running gateway's authentication, catalogue and readiness. */
async function newerRelease(page) {
  const release = { running: '0.4.1', available: '0.5.0' };
  await page.route(/\/control\/v1\/release(?:\?verify=1)?$/u, async (route) => {
    // Each intercepted read crosses a real gateway connection, including after a reload.
    const reply = await route.fetch({ headers: { ...await route.request().allHeaders(), connection: 'close' } });
    if (!reply.ok()) return route.fulfill({ response: reply });
    const body = await reply.json();
    const { running, available } = release;
    const update = available === null
      ? { state: 'off', latest: null, url: null, checkedAt: null, catalogue: null }
      : { state: 'available', latest: available, url: `https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v${available}`, checkedAt: Date.now(), catalogue: 'check' };
    await route.fulfill({ response: reply, json: { ...body, version: running, update } });
  });
  return release;
}

test('a newer Tokedex release is shown to an organisation Admin until they dismiss it, and never to a member', async ({ t }) => {
  const admin = await openPage(t, browser, base);
  const release = await newerRelease(admin);
  await signInWithPassword(admin, base, ORG_ADMIN.email, ORG_ADMIN.password);
  // An onboarded admin avoids Home's first-key preview during the upgrade checks.
  const { status, body: { id } } = await asPage(admin, 'POST', '/control/v1/inference-keys', {
    name: 'Quick start', tags: ['quick-start'], allowedModels: null, expiresIn: '30d',
    owner: { kind: 'personal', userId: people.orgAdmin, workspaceId: 'ws_default' },
  });
  assert.equal(status, 201);
  assert.ok(typeof id === 'string' && id.length > 0);
  t.after(async () => { await control('POST', `/control/v1/inference-keys/${id}/revoke`, { reason: 'operator' }); });
  await admin.reload();
  const banner = admin.getByRole('region', { name: 'Gateway update' });
  await banner.waitFor();
  const notice = await banner.getByRole('status').innerText();
  assert.match(notice, /A new version of Tokedex is available/u);
  assert.ok(notice.includes('Gateway 0.4.1 → 0.5.0'));
  assert.ok(notice.includes('Check the catalogue before upgrading.'));
  assert.ok(notice.includes('Model impact unknown.'));
  await shot(admin, 'roles-update-banner');
  const review = admin.getByRole('dialog', { name: 'Review upgrade' });
  const requestChanges = [];
  const probes = [];
  admin.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname === '/readyz' || (pathname === '/control/v1/release' && search)) probes.push(pathname + search);
    if (request.method() !== 'GET' && /^\/(control|recovery)\//u.test(new URL(request.url()).pathname)) requestChanges.push(request.method());
  });
  await banner.getByRole('button', { name: 'Review upgrade' }).click();
  await review.waitFor();
  assert.equal(await review.getByRole('link', { name: 'Release notes', exact: true }).getAttribute('href'), 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.5.0');
  assert.equal(await review.getByRole('link', { name: 'Upgrade guide', exact: true }).getAttribute('href'), '/docs/upgrades/');
  assert.equal(await review.getByRole('combobox').inputValue(), '', 'no guessed installation');
  assert.equal(await review.getByRole('button', { name: /Upgrade now|Schedule upgrade|Acknowledge changes/u }).count(), 0);
  await review.getByText('Recovery plan', { exact: true }).click();
  await review.getByRole('link', { name: 'Backup and restore' }).waitFor();
  await shot(admin, 'roles-upgrade-review');
  await review.getByRole('button', { name: 'Cancel' }).click();
  await review.waitFor({ state: 'detached' });
  await banner.getByRole('button', { name: 'Remind me later', exact: true }).click();
  await banner.waitFor({ state: 'detached' });
  await admin.reload();
  await admin.locator('.sb-release').filter({ hasText: '0.5.0 available' }).waitFor({ state: 'attached' });
  assert.equal(await banner.count(), 0, 'dismissed for this release');
  await admin.getByRole('navigation', { name: 'Help' }).getByRole('button', { name: 'Review upgrade' }).click();
  await review.getByRole('combobox').selectOption({ label: 'Terminal (npx)' });
  await review.getByRole('button', { name: 'Copy check command', exact: true }).waitFor();
  await review.getByRole('button', { name: 'Copy start command', exact: true }).waitFor();
  await review.getByRole('combobox').selectOption({ label: 'Docker (docker run)' });
  await review.getByRole('button', { name: 'Copy download command', exact: true }).waitFor();
  await review.locator('.upgrade-steps').getByText(/persistent volume/u).waitFor();
  const prompt = review.getByRole('button', { name: 'Copy prompt for your agent', exact: true });
  const tooltip = review.getByRole('tooltip');
  await prompt.focus();
  await tooltip.waitFor();
  const focusedPrompt = await tooltip.innerText();
  assert.match(focusedPrompt, /docker pull tokedex\/gateway:0\.5\.0/u);
  await admin.keyboard.press('Tab');
  await tooltip.waitFor({ state: 'hidden' });
  await prompt.hover();
  await tooltip.waitFor();
  // The scrollable preview can cover the download button. Leave it via the dialog header.
  await tooltip.hover();
  assert.equal(await tooltip.innerText(), focusedPrompt);
  await review.getByRole('heading', { name: 'Review upgrade', exact: true }).hover();
  await tooltip.waitFor({ state: 'hidden' });
  await review.getByRole('button', { name: 'Copy download command', exact: true }).hover();
  await tooltip.waitFor({ state: 'hidden' });
  // A tall viewport lets the centred dialog move if blur collapses the preview mid-click.
  const originalViewport = admin.viewportSize();
  assert.ok(originalViewport);
  await admin.setViewportSize({ width: 1650, height: 1280 });
  await prompt.focus();
  await tooltip.waitFor();
  await review.getByRole('button', { name: 'Preview prompt', exact: true }).click();
  assert.equal(await review.getByRole('button', { name: 'Hide prompt', exact: true }).getAttribute('aria-expanded'), 'true');
  await tooltip.waitFor();
  assert.equal(await tooltip.innerText(), focusedPrompt);
  await review.getByRole('button', { name: 'Hide prompt', exact: true }).click();
  await admin.setViewportSize(originalViewport);
  await review.getByRole('button', { name: 'Verify upgrade' }).click();
  await review.getByText(/hasn’t reported 0\.5\.0/u).waitFor();
  release.running = release.available;
  release.available = null;
  await review.getByRole('button', { name: 'Verify upgrade' }).click();
  await review.getByText('Reconnected.', { exact: true }).waitFor();
  assert.deepEqual(probes, ['/control/v1/release?verify=1', '/control/v1/release?verify=1'], 'each verification asks one replica for both release and health');
  await shot(admin, 'roles-upgrade-verified');
  await review.getByRole('button', { name: 'Reload dashboard' }).click();
  await admin.locator('.sb-release').filter({ hasText: 'update check off' }).waitFor({ state: 'attached' });
  await admin.getByRole('button', { name: 'Gateway updates', exact: true }).click();
  const guide = admin.getByRole('dialog', { name: 'Gateway updates' });
  await guide.getByText(/Background checks are off/u).waitFor();
  assert.equal(await guide.getByRole('button', { name: 'Verify upgrade' }).count(), 0);
  await guide.getByRole('button', { name: 'Verify gateway' }).click();
  await guide.getByText('Gateway ready.', { exact: true }).waitFor();
  await shot(admin, 'roles-upgrade-off');
  await admin.keyboard.press('Escape');
  await guide.waitFor({ state: 'detached' });
  release.available = '0.6.0';
  await admin.reload();
  await banner.getByText('Gateway 0.5.0 → 0.6.0').waitFor();
  await admin.setViewportSize({ width: 390, height: 844 });
  await banner.getByRole('button', { name: 'Review upgrade' }).click();
  await review.getByRole('combobox').selectOption({ label: 'Docker Compose' });
  await review.locator('.upgrade-steps').getByText(/one-off gateway service/u).waitFor();
  assert.equal(await review.evaluate((element) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().width <= window.innerWidth), true);
  await shot(admin, 'roles-upgrade-mobile');
  assert.deepEqual(requestChanges, [], 'review, reminders and verification do not write to the gateway');

  const member = await openPage(t, browser, base);
  await newerRelease(member);
  await signInWithPassword(member, base, MEMBER.email, MEMBER.password);
  // Help names the newer release to everyone signed in. Only administrators can review it.
  await member.locator('.sb-release').filter({ hasText: '0.5.0 available' }).waitFor({ state: 'attached' });
  assert.equal(await member.getByText('A new version of Tokedex is available').count(), 0, 'a member cannot upgrade the gateway');
  assert.equal(await member.getByRole('button', { name: /Review upgrade|Gateway updates/u }).count(), 0);
});

/** Text matched literally inside a regular expression. */
const literally = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** On in every workspace again, through the gateway's review, whatever a failed test left. */
async function providerOnEverywhere(providerId) {
  const listed = await control('GET', '/control/v1/policy/provider-access');
  if (!listed.data.some((entry) => entry.providerId === providerId)) return;
  const body = { providerId, workspaces: 'all' };
  const { review } = await control('PUT', '/control/v1/policy/provider-access?dryRun=true', body);
  await control('PUT', '/control/v1/policy/provider-access', review.requiresAcknowledgment ? { ...body, acknowledge: review.digest } : body);
}

test('an organisation Admin turns a provider off in Atlas from Providers, through the review, and Atlas\'s Settings and Developer see it off', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/providers/?ws=${atlas}`);
  // One table: each binding, what its providers are in Atlas, and which workspaces they are on in.
  const table = page.getByRole('table', { name: 'Providers', exact: true });
  for (const header of ['In Atlas', 'Workspace access']) await table.getByRole('columnheader', { name: header, exact: true }).waitFor();
  const manage = table.getByRole('button', { name: /^Manage access for / }).first();
  await manage.waitFor();
  const label = (await manage.getAttribute('aria-label')).slice('Manage access for '.length);
  // The provider's id: the page calls each provider a binding feeds by its display name, or by its id without one.
  const bindings = await asPage(page, 'GET', '/control/keys');
  assert.equal(bindings.status, 200, JSON.stringify(bindings.body));
  const named = (binding, id) => binding.providerInfo?.find((info) => info.id === id)?.displayName || id;
  const providerId = bindings.body.flatMap((binding) => binding.providers.filter((id) => named(binding, id) === label))[0];
  assert.ok(providerId, `a binding feeds ${label}`);
  // Its row, and its own lines there: a key several providers share has a line for each.
  const row = table.getByRole('row').filter({ has: page.getByRole('button', { name: `Manage access for ${label}`, exact: true }) });
  const inAtlas = row.locator(`td[data-label="In Atlas"] [data-provider=${JSON.stringify(providerId)}]`);
  const access = row.locator(`td[data-label="Workspace access"] [data-provider=${JSON.stringify(providerId)}]`);
  await access.getByText('All workspaces', { exact: true }).waitFor();
  const { slug } = await control('GET', `/control/v1/workspaces/${atlas}`);
  try {
    await manage.click();
    const drawer = page.getByRole('dialog', { name: label, exact: true });
    await drawer.waitFor();
    assert.equal(await drawer.getByRole('radio', { name: /^All workspaces/ }).isChecked(), true, 'on in every workspace to begin with');
    await drawer.getByRole('radio', { name: /^Selected workspaces/ }).check();
    await drawer.getByRole('checkbox', { name: 'Atlas', exact: true }).uncheck();
    const previewed = page.waitForRequest((request) => new URL(request.url()).pathname === '/control/v1/policy/provider-access' && request.method() === 'PUT');
    await drawer.getByRole('button', { name: 'Save', exact: true }).click();
    const preview = await previewed;
    assert.equal(new URL(preview.url()).searchParams.get('dryRun'), 'true', 'reviewed before it applies');
    const sent = preview.postDataJSON();
    assert.equal(sent.providerId, providerId, 'the change is to the provider whose access was opened');
    assert.ok(Array.isArray(sent.workspaces) && sent.workspaces.length > 0 && !sent.workspaces.includes(atlas), `on everywhere but Atlas: ${JSON.stringify(sent.workspaces)}`);

    // Turning a provider off asks for an acknowledgement, and the review names where.
    const review = page.getByRole('alertdialog', { name: `Workspace access for ${label}`, exact: true });
    await review.waitFor();
    const turnedOff = review.getByRole('region', { name: 'Providers turned off', exact: true });
    const lines = await turnedOff.getByRole('listitem').allInnerTexts();
    assert.equal(lines.length, 1, `one provider off in one workspace: ${JSON.stringify(lines)}`);
    assert.match(lines[0], new RegExp(`^${literally(providerId)} off in ${literally(slug)}(:|$)`));
    await shot(page, 'roles-provider-access-review');
    await review.getByRole('button', { name: 'Save access', exact: true }).click();
    await drawer.waitFor({ state: 'detached' });
    await access.getByText(/^\d+ of \d+ workspaces$/).waitFor();
    assert.doesNotMatch(await access.innerText(), /\bAtlas\b/, 'Atlas is not among the workspaces it is on in');
    // What it is in Atlas is read again with the change.
    await inAtlas.getByText('Turned off in Atlas', { exact: true }).waitFor();

    // Atlas's Settings says so, by the provider's name.
    await page.goto(`${base}/settings/?ws=${atlas}`);
    const notice = page.getByRole('region', { name: 'Model access', exact: true }).getByText(/^Provider turned off in Atlas: /);
    await notice.waitFor();
    assert.match(await notice.innerText(), new RegExp(`^Provider turned off in Atlas: ${literally(label)}\\. `));

    // And a Developer in Atlas reads it off on their Providers page.
    const developer = await openPage(t, browser, base);
    await signInWithPassword(developer, base, DEVELOPER.email, DEVELOPER.password);
    await developer.goto(`${base}/providers/?ws=${atlas}`);
    const developerTable = developer.getByRole('table', { name: 'Providers in Atlas', exact: true });
    await developerTable.waitFor();
    await developerTable.getByRole('row').filter({ has: developer.getByRole('cell', { name: label, exact: true }) }).getByText('Turned off in Atlas', { exact: true }).waitFor();

    // On in every workspace again: allowing it is no narrowing, so it applies without a review.
    await page.goto(`${base}/providers/?ws=${atlas}`);
    await inAtlas.getByText('Turned off in Atlas', { exact: true }).waitFor();
    await table.getByRole('button', { name: `Manage access for ${label}`, exact: true }).click();
    await drawer.waitFor();
    await drawer.getByRole('radio', { name: /^All workspaces/ }).check();
    await drawer.getByRole('button', { name: 'Save', exact: true }).click();
    await drawer.waitFor({ state: 'detached' });
    await access.getByText('All workspaces', { exact: true }).waitFor();
    await inAtlas.getByText('Turned off in Atlas', { exact: true }).waitFor({ state: 'detached' });
    assert.equal((await control('GET', '/control/v1/policy/provider-access')).data.some((entry) => entry.providerId === providerId), false, 'no longer restricted');
  } finally {
    await providerOnEverywhere(providerId);
  }
});

/** In every workspace again, through the gateway's review, whatever a failed test left. */
async function modelInEveryWorkspace(modelId) {
  const listed = await control('GET', '/control/v1/policy/model-access');
  if (!listed.data.some((entry) => entry.modelId === modelId)) return;
  const body = { modelId, workspaces: 'all' };
  const { review } = await control('PUT', '/control/v1/policy/model-access?dryRun=true', body);
  await control('PUT', '/control/v1/policy/model-access', review.requiresAcknowledgment ? { ...body, acknowledge: review.digest } : body);
}

/** The models the Playground offers on Chat Completions in a workspace, once its key is made there and their list is read. */
async function playgroundModels(page, workspaceId) {
  await page.goto(`${base}/playground/?ws=${workspaceId}`);
  await page.locator('.key-picker-summary').filter({ hasText: "This session's playground key" }).waitFor();
  await page.locator('#test-endpoint').selectOption('chat');
  await page.waitForFunction(() => /Choices reflect public discovery for this API\.|This ID is not listed for this API\.|No public models are listed for this API\./.test(document.querySelector('#pg-model-status')?.textContent ?? ''));
  return page.locator('#test-model-listbox [role="option"]').allTextContents();
}

test('an organisation Admin restricts a model to Atlas from Models, through the review, and Beta\'s Playground stops offering it while Atlas\'s still does', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  // A model Atlas's Playground offers, not a router, which chooses among models of its own.
  const offered = await playgroundModels(page, atlas);
  const modelId = offered.find((id) => !id.startsWith(ROUTER_PREFIX)) ?? offered[0];
  assert.ok(modelId, `Atlas's Playground offers a model on Chat Completions: ${JSON.stringify(offered)}`);
  const models = page.getByRole('region', { name: 'Models', exact: true });
  const row = models.getByRole('row').filter({ has: page.getByRole('button', { name: modelId, exact: true }) });
  const drawer = page.getByRole('dialog', { name: modelId, exact: true });
  /** Its row on Atlas's Models page, found by its id. */
  const openModels = async () => {
    await page.goto(`${base}/models/?ws=${atlas}`);
    await models.getByRole('columnheader', { name: 'Workspace access', exact: true }).waitFor();
    await models.getByLabel('Search models', { exact: true }).fill(modelId);
    await row.waitFor();
  };
  try {
    await openModels();
    await row.getByText('All workspaces', { exact: true }).waitFor();
    await models.getByRole('columnheader', { name: 'Price per 1M tokens', exact: true }).waitFor();
    await page.setViewportSize({ width: 1024, height: 860 });
    const modelTable = models.getByRole('group', { name: 'Model table', exact: true });
    assert.ok(await modelTable.evaluate((element) => element.scrollWidth > element.clientWidth), 'the workspace columns make the Models table scroll at a narrow desktop width');
    assert.ok(await page.locator('main').evaluate((main) => main.scrollWidth <= main.clientWidth + 1), 'the page stays within the viewport');
    await row.getByRole('button', { name: 'Manage access', exact: true }).click();
    assert.ok(await modelTable.evaluate((element) => element.scrollLeft > 0), 'the workspace action is reachable by scrolling the table');
    await page.setViewportSize({ width: 1280, height: 860 });
    await drawer.waitFor();
    assert.equal(await drawer.getByRole('radio', { name: /^All workspaces/ }).isChecked(), true, 'in every workspace to begin with');
    await drawer.getByRole('radio', { name: /^Selected workspaces/ }).check();
    for (const box of await drawer.getByRole('checkbox').all()) {
      const name = (await box.evaluate((input) => input.closest('label')?.textContent ?? '')).trim();
      if (name === 'Atlas') await box.check();
      else await box.uncheck();
    }
    const [preview] = await Promise.all([
      page.waitForResponse((reply) => new URL(reply.url()).pathname === '/control/v1/policy/model-access' && reply.request().method() === 'PUT'),
      drawer.getByRole('button', { name: 'Save', exact: true }).click(),
    ]);
    assert.equal(new URL(preview.url()).searchParams.get('dryRun'), 'true', 'reviewed before it applies');
    assert.deepEqual(preview.request().postDataJSON(), { modelId, workspaces: [atlas] }, 'the model opened, in Atlas only');
    // Keys elsewhere that call every model lose it: the review names them, and is acknowledged.
    if ((await preview.json()).review.requiresAcknowledgment) {
      const review = page.getByRole('alertdialog', { name: `Workspace access for ${modelId}`, exact: true });
      await review.getByRole('button', { name: 'Save access', exact: true }).click();
    }
    await drawer.waitFor({ state: 'detached' });
    await row.getByText(/^1 of \d+ workspaces$/).waitFor();
    const restricted = (await control('GET', '/control/v1/policy/model-access')).data.find((entry) => entry.modelId === modelId);
    assert.deepEqual(restricted?.workspaces.map((workspace) => workspace.id), [atlas]);

    // Beta's Playground leaves it out, and says a model is not available there.
    const inBeta = await playgroundModels(page, beta);
    assert.ok(inBeta.length > 0, 'Beta still offers its other models');
    assert.equal(inBeta.includes(modelId), false, `Beta's Playground offers ${modelId}`);
    const notice = page.locator('#pg-model-status .pg-model-notice').filter({ hasText: /not available in Beta: / });
    await notice.waitFor();
    assert.match(await notice.innerText(), /connected models? (?:is|are) not available in Beta: .*restrict/);
    await shot(page, 'roles-model-restricted-playground');
    // Atlas's still offers it.
    assert.equal((await playgroundModels(page, atlas)).includes(modelId), true, `Atlas's Playground still offers ${modelId}`);

    // Opened again, the drawer starts where the model is; in every workspace again is no narrowing, so it applies without a review.
    await openModels();
    await row.getByRole('button', { name: 'Manage access', exact: true }).click();
    await drawer.waitFor();
    assert.equal(await drawer.getByRole('radio', { name: /^Selected workspaces/ }).isChecked(), true);
    assert.equal(await drawer.getByRole('checkbox', { name: 'Atlas', exact: true }).isChecked(), true);
    await drawer.getByRole('radio', { name: /^All workspaces/ }).check();
    await drawer.getByRole('button', { name: 'Save', exact: true }).click();
    await drawer.waitFor({ state: 'detached' });
    await row.getByText('All workspaces', { exact: true }).waitFor();
    assert.equal((await control('GET', '/control/v1/policy/model-access')).data.some((entry) => entry.modelId === modelId), false, 'no longer restricted');
  } finally {
    await modelInEveryWorkspace(modelId);
  }
});

/** A workspace's guardrail or rules as the master key sets them, acknowledging the review when it asks. */
async function reviewedLayer(workspaceId, route, body) {
  const { review } = await control('PUT', `/control/v1/workspaces/${workspaceId}/${route}?dryRun=true`, body);
  await control('PUT', `/control/v1/workspaces/${workspaceId}/${route}`, review.requiresAcknowledgment ? { ...body, acknowledge: review.digest } : body);
}

test('a Workspace Admin narrows Atlas\'s models in Model access, the one place its Settings sets them, and reads at each limit what the organisation holds it to', async ({ t }) => {
  const availability = await control('GET', `/control/v1/workspaces/${atlas}/availability`);
  const allowed = availability.models.filter((model) => model.status === 'available' && !model.id.startsWith(ROUTER_PREFIX)).map((model) => model.id).slice(0, 3);
  assert.equal(allowed.length, 3, `Atlas can call three models: ${JSON.stringify(availability.models.map((model) => model.id))}`);
  try {
    await reviewedLayer(atlas, 'guardrail', { guardrail: { models: allowed, maxKeyLifetimeDays: 30 } });
    const page = await openPage(t, browser, base);
    await signInWithPassword(page, base, WORKSPACE_ADMIN.email, WORKSPACE_ADMIN.password);
    await page.goto(`${base}/settings/?ws=${atlas}`);
    const access = page.getByRole('region', { name: 'Model access' });
    const policies = page.getByRole('region', { name: "Atlas's policies" });
    await policies.waitFor();
    // Each limit is in one place: no table repeats the form, and the models are Model access's alone.
    assert.equal(await page.getByRole('region', { name: 'In force' }).count(), 0);
    assert.equal(await policies.getByRole('radio').count(), 0);
    // The workspace's budget is the organisation's; its keys' default is its admins' to set or lower, with no cap beside it.
    assert.equal(await page.getByRole('region', { name: 'Budget', exact: true }).getByRole('button', { name: 'Save' }).count(), 0);
    await policies.getByText('Applies to existing and new keys. You can set one or lower it; an org Admin raises or removes it.').waitFor();
    assert.equal(await policies.getByLabel('Maximum allowed per-key default (USD)', { exact: true }).count(), 0);
    // What the organisation holds Atlas to is said where it would be tightened, with who set it.
    const lifetime = policies.locator('label.field', { hasText: 'Longest a key lives (days)' });
    await lifetime.getByText('In force: 30 days').waitFor();
    assert.equal(await lifetime.locator('.chip').innerText(), 'Organization, for Atlas');
    // Their list chooses only from what the organisation allows here.
    const every = access.getByRole('radio', { name: /^Every model the organization allows here/ });
    await every.waitFor();
    assert.equal(await every.isChecked(), true);
    await access.getByRole('radio', { name: /^Only listed models/ }).check();
    const boxes = access.getByRole('group', { name: 'Listed models' }).locator('label');
    assert.deepEqual((await boxes.allInnerTexts()).map((text) => text.trim()).sort(), [...allowed].sort());
    const first = (await boxes.first().innerText()).trim();
    await boxes.first().getByRole('checkbox').check();
    const rulesPut = (query) => (response) => response.request().method() === 'PUT' && response.url().endsWith(`/workspaces/${atlas}/rules${query}`);
    const dryRun = page.waitForResponse(rulesPut('?dryRun=true'));
    const applied = page.waitForResponse(rulesPut(''));
    await access.getByRole('button', { name: 'Save model access', exact: true }).click();
    const reviewed = await dryRun;
    assert.deepEqual(reviewed.request().postDataJSON(), { rules: { models: [first] } }, 'Atlas\'s own rules, with no budget sent');
    if ((await reviewed.json()).review.requiresAcknowledgment) await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes', exact: true }).click();
    assert.equal((await applied).ok(), true);
    const stored = await control('GET', `/control/v1/workspaces/${atlas}`);
    assert.deepEqual([stored.rules.models, [...stored.guardrail.models].sort()], [[first], [...allowed].sort()], 'the organisation\'s list stays as it was');
    await access.getByRole('radio', { name: /^Only listed models/, checked: true }).waitFor();
    await shot(page, 'roles-workspace-admin-model-access');

    // An organisation Admin reads the list in force there and may lift it, through the review; changing it is Atlas's admins'.
    const admin = await openPage(t, browser, base);
    await signInWithPassword(admin, base, ORG_ADMIN.email, ORG_ADMIN.password);
    await admin.goto(`${base}/settings/?ws=${atlas}`);
    const orgAccess = admin.getByRole('region', { name: 'Model access' });
    await orgAccess.getByText("Keys here are also held to the models listed by Atlas's policies:", { exact: true }).waitFor();
    assert.deepEqual(await orgAccess.locator('.tag').allInnerTexts(), [first]);
    const preview = admin.waitForResponse(rulesPut('?dryRun=true'));
    const lifted = admin.waitForResponse(rulesPut(''));
    await orgAccess.getByRole('button', { name: "Remove Atlas's own list", exact: true }).click();
    assert.deepEqual((await preview).request().postDataJSON(), { rules: {} });
    if ((await (await preview).json()).review.requiresAcknowledgment) await admin.getByRole('alertdialog').getByRole('button', { name: 'Apply changes', exact: true }).click();
    assert.equal((await lifted).ok(), true);
    assert.equal((await control('GET', `/control/v1/workspaces/${atlas}`)).rules.models, undefined, 'Atlas calls what the organisation allows again');
    await orgAccess.getByRole('button', { name: "Remove Atlas's own list", exact: true }).waitFor({ state: 'detached' });
  } finally {
    await reviewedLayer(atlas, 'rules', { rules: {} });
    await reviewedLayer(atlas, 'guardrail', { guardrail: {} });
  }
});

test('a Developer is offered access tokens for their own keys in their workspace, and the gateway mints one', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEVELOPER.email, DEVELOPER.password);
  const presets = await tokenPresets(page);
  assert.deepEqual(presets, { labels: ['Workspace key manager · Yours only, in Atlas', 'Workspace viewer · Yours only, in Atlas'], chosen: 'Workspace viewer · Yours only, in Atlas' }, 'starting on the least');
  await shot(page, 'roles-11-developer-access-token');
  await choosePreset(page, 'Workspace key manager');
  assert.equal(await createToken(page), 201);
  await page.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();
  const token = (await control('GET', '/control/v1/management-keys?limit=200')).data.find((entry) => entry.owner.userId === people.developer);
  // Atlas's budgets stay workspace-wide, as the developer holds them; their keys, spend and usage are theirs only.
  assert.deepEqual(sortedGrants(token?.grants), sortedGrants([
    { permissions: ['budgets.read'], scope: { workspaceIds: [atlas] } },
    { permissions: ['inference_keys.read', 'inference_keys.manage', 'spend.read', 'usage.read'], scope: { workspaceIds: [atlas], userIds: [people.developer] } },
  ]));
});

test('a Workspace Admin and an org Viewer are offered access tokens where they hold them, and the gateway mints each', async ({ t }) => {
  for (const [who, expected] of [
    [WORKSPACE_ADMIN, { labels: ['Workspace admin · In Atlas', 'Workspace key manager · In Atlas', 'Workspace viewer · In Atlas'], chosen: 'Workspace viewer · In Atlas' }],
    [VIEWER, { labels: ['Viewer', 'Finance'], chosen: 'Viewer' }],
  ]) {
    const page = await openPage(t, browser, base);
    await signInWithPassword(page, base, who.email, who.password);
    assert.deepEqual(await tokenPresets(page), expected, who.name);
    assert.equal(await createToken(page), 201, `${who.name}'s starting choice mints`);
    await page.getByRole('alertdialog', { name: 'Save your new key' }).waitFor();
  }
});

test('an admin key that holds no whole preset is offered no admin key to create, for the organisation or a workspace', async ({ t }) => {
  // It reads workspaces and keys, and manages admin keys, install-wide; every preset asks for more.
  const minted = await control('POST', '/control/v1/management-keys', {
    name: 'partial-admin',
    owner: { kind: 'none', userId: null, workspaceId: null },
    grants: [{ permissions: ['workspaces.read', 'inference_keys.read', 'management_keys.read', 'management_keys.manage'], scope: {} }],
  });
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, minted.token);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  // The organisation's admin keys are under All workspaces, which is an org administrator's: the Default workspace's open instead.
  await page.goto(`${base}/api-keys/?ws=all&tab=admin`);
  await page.waitForURL((url) => url.searchParams.get('ws') === 'ws_default');
  await page.getByRole('table', { name: 'Admin keys of Default' }).waitFor();
  // Settled: whatever the page reads to decide what it offers has been read.
  await page.waitForLoadState('networkidle');
  const orgList = await page.getByRole('table', { name: 'Admin keys', exact: true }).count();
  const create = await page.getByRole('button', { name: 'Create admin key' }).count();
  await shot(page, 'roles-12-partial-admin-key-automation');
  const asKey = (body) => fetch(new URL('/control/v1/management-keys', base), {
    method: 'POST',
    headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  });
  const refused = await asKey({ name: 'more', preset: 'viewer', owner: { kind: 'none', userId: null, workspaceId: null } });
  const body = await refused.json();
  // What the workspace's drawer sends by default.
  const inDefault = await asKey({ name: 'default-automation', preset: 'workspace-key-manager', scope: { workspaceIds: ['ws_default'] }, owner: { kind: 'service', workspaceId: 'ws_default' }, expiresIn: '90d' });
  assert.deepEqual([refused.status, body.error?.code], [403, 'grant_not_permitted'], 'the gateway refuses it every organisation preset');
  assert.equal(orgList, 0, 'no list of the organisation\'s admin keys to create one in');
  assert.equal(create > 0, inDefault.status === 201, `Create admin key ×${create} in Default, where the gateway answers its default preset with HTTP ${inDefault.status} ${await inDefault.text()}`);
});

test('a Workspace Admin is offered no install-wide account actions on another person', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, WORKSPACE_ADMIN.email, WORKSPACE_ADMIN.password);
  await page.goto(`${base}/members/?user=${people.developer}`);
  const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
  await drawer.getByRole('tab', { name: 'Profile' }).waitFor();
  const tabs = await drawer.getByRole('tab').allInnerTexts();
  const save = await drawer.getByRole('button', { name: 'Save', exact: true }).count();
  await shot(page, 'roles-04-workspace-admin-profile');

  let renamed = null;
  if (save > 0) {
    await drawer.getByLabel('Name').fill(`${DEVELOPER.name} renamed`);
    renamed = await statusOfClick(page, new RegExp(`/control/v1/users/${people.developer}$`), () => drawer.getByRole('button', { name: 'Save', exact: true }).click());
  }
  let danger = [];
  let reset = null;
  if (tabs.includes('Danger zone')) {
    await drawer.getByRole('tab', { name: 'Danger zone' }).click();
    danger = await offered(drawer, ['Disable', 'Create reset link', 'Sign out everywhere', 'Offboard…']);
    await shot(page, 'roles-05-workspace-admin-danger-zone');
    if (danger.includes('Create reset link')) reset = await statusOfClick(page, new RegExp(`/control/v1/users/${people.developer}/password-reset$`), () => drawer.getByRole('button', { name: 'Create reset link', exact: true }).click());
  }
  const name = (await control('GET', `/control/v1/users/${people.developer}`)).displayName;
  assert.equal(name, DEVELOPER.name, 'the gateway refuses the rename');
  assert.deepEqual(
    { save, danger },
    { save: 0, danger: [] },
    `tabs ${JSON.stringify(tabs)}; Save ×${save} (answered HTTP ${renamed}); Danger zone offers ${JSON.stringify(danger)} (Create reset link answered HTTP ${reset})`,
  );
});

test('a Workspace Admin changes when a member\'s access ends from Members, and an organisation Viewer is offered no change', { tag: '@manual' }, async ({ t }) => {
  const title = (person, role) => `Change when ${person.name}'s ${role} role in Atlas ends`;
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, WORKSPACE_ADMIN.email, WORKSPACE_ADMIN.password);
  await page.goto(`${base}/members/?workspace=${atlas}`);
  // The workspace they run is the one chip beside everyone, kept for its people though it is the only one.
  const chips = page.getByRole('group', { name: 'Workspace', exact: true });
  await chips.getByRole('button', { name: 'Atlas', pressed: true }).waitFor();
  assert.deepEqual(await chips.getByRole('button').allInnerTexts(), ['All workspaces', 'Atlas']);
  await page.getByRole('button', { name: title(DEVELOPER, 'Developer') }).click();
  const dialog = page.getByRole('dialog', { name: title(DEVELOPER, 'Developer') });
  await dialog.getByRole('radio', { name: 'In 30 days' }).check();
  // A workspace admin is not shown org roles, one of which could keep Dana's keys working.
  await dialog.getByRole('status').filter({ hasText: "Their Developer role in Atlas ends on" }).filter({ hasText: "instead of never. Their own keys there stop then too, unless they are an org Owner or Admin, which you can't see." }).waitFor();
  await shot(page, 'roles-04b-workspace-admin-access-end');
  const asked = Date.now();
  const [response] = await Promise.all([
    page.waitForResponse((reply) => new URL(reply.url()).pathname === `/control/v1/users/${people.developer}/role-assignments` && reply.request().method() === 'PUT'),
    dialog.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  const sent = response.request().postDataJSON();
  await dialog.waitFor({ state: 'detached' });
  const own = await page.getByRole('button', { name: title(WORKSPACE_ADMIN, 'Admin') }).count();
  const role = (await control('GET', `/control/v1/users/${people.developer}`)).assignments.find((assignment) => assignment.scope.workspaceId === atlas);
  // Opened again on that end, set at a time of day, the dialog changes nothing until told to.
  await page.getByRole('row').filter({ hasText: DEVELOPER.email }).getByText('Never', { exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: title(DEVELOPER, 'Developer') }).click();
  await dialog.getByRole('radio', { name: 'On a date' }).waitFor();
  const reopened = {
    day: await dialog.getByLabel('Access ends on').inputValue(),
    save: await dialog.getByRole('button', { name: 'Save', exact: true }).isDisabled(),
    said: await dialog.getByRole('status').count(),
  };
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  try {
    assert.equal(response.status(), 200);
    assert.deepEqual(sent.assignments.map((assignment) => assignment.scope?.workspaceId), [atlas], 'a workspace admin sends the role in their workspace alone');
    assert.ok(Math.abs(Date.parse(role.expiresAt) - (asked + 30 * 86_400_000)) < 10 * 60_000, `the gateway reads ${role.expiresAt}`);
    assert.equal(own, 0, 'no change to their own role');
    assert.deepEqual(reopened, { day: role.expiresAt.slice(0, 10), save: true, said: 0 });

    const viewer = await openPage(t, browser, base);
    await signInWithPassword(viewer, base, VIEWER.email, VIEWER.password);
    await viewer.goto(`${base}/members/?workspace=${atlas}`);
    await viewer.getByRole('cell', { name: DEVELOPER.email }).waitFor();
    assert.equal(await viewer.getByRole('button', { name: /^Change when/ }).count(), 0);
    assert.equal(await viewer.getByRole('combobox', { name: `${DEVELOPER.name}'s access in Atlas` }).count(), 0, 'their role in words');

    // Their role there, changed from their row: the new role in place of the old, keeping its end, in Atlas alone.
    const [changed] = await Promise.all([
      page.waitForResponse((reply) => new URL(reply.url()).pathname === `/control/v1/users/${people.developer}/role-assignments` && reply.request().method() === 'PUT'),
      page.getByRole('combobox', { name: `${DEVELOPER.name}'s access in Atlas` }).selectOption('viewer'),
    ]);
    assert.equal(changed.status(), 200);
    const body = changed.request().postDataJSON();
    assert.deepEqual(body.assignments.map((assignment) => [assignment.role, assignment.scope?.workspaceId, assignment.expiresAt]), [['workspace_viewer', atlas, role.expiresAt]]);
    assert.deepEqual(body.places, [{ workspaceId: atlas }]);
  } finally {
    await control('PUT', `/control/v1/users/${people.developer}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: atlas } }] });
  }
});

test('an organisation Admin changes when a role ends from the person\'s drawer, once other edits are saved, and gives an ended role a new end', { tag: '@manual' }, async ({ t }) => {
  const title = (place) => `Change when ${DEVELOPER.name}'s Developer role in ${place} ends`;
  // Dana's role in Beta ends a moment from now, so it has ended when the drawer opens.
  await control('PUT', `/control/v1/users/${people.developer}/role-assignments`, {
    assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: atlas } }, { role: 'workspace_developer', scope: { workspaceId: beta }, expiresAt: new Date(Date.now() + 2_000).toISOString() }],
  });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  try {
    const page = await openPage(t, browser, base);
    await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
    await page.goto(`${base}/members/?user=${people.developer}`);
    const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
    await drawer.getByRole('tab', { name: 'Access' }).click();
    const inAtlas = drawer.getByRole('button', { name: title('Atlas') });
    await inAtlas.waitFor();
    // Another edit not yet saved: the change, which saves at once, waits for it.
    await drawer.getByLabel('Org role').selectOption('viewer');
    const waiting = { disabled: await inAtlas.isDisabled(), title: await inAtlas.getAttribute('title') };
    await drawer.getByLabel('Org role').selectOption('member');
    const undone = await inAtlas.isDisabled();
    await drawer.getByRole('row').filter({ hasText: 'Beta' }).getByText(/^Ended \d{4}-\d{2}-\d{2}/).waitFor();
    await shot(page, 'roles-04c-org-admin-drawer-access-end');

    await page.setViewportSize({ width: 350, height: 844 });
    const accessTable = drawer.getByRole('table', { name: `${DEVELOPER.name}'s workspaces` });
    const accessLayout = await accessTable.evaluate((table) => {
      const scroller = table.parentElement;
      return {
        scrollable: getComputedStyle(scroller).overflowX === 'auto' && scroller.scrollWidth > scroller.clientWidth,
        fits: scroller.getBoundingClientRect().right <= table.closest('.drawer-body').getBoundingClientRect().right,
      };
    });
    assert.deepEqual(accessLayout, { scrollable: true, fits: true }, 'the Access table scrolls within the drawer');
    await drawer.getByRole('button', { name: title('Beta') }).click();
    const dialog = page.getByRole('dialog', { name: title('Beta') });
    await dialog.getByRole('radio', { name: 'In 7 days' }).check();
    await dialog.getByRole('status').filter({ hasText: 'starts again now' }).waitFor();
    const asked = Date.now();
    const [response] = await Promise.all([
      page.waitForResponse((reply) => new URL(reply.url()).pathname === `/control/v1/users/${people.developer}/role-assignments` && reply.request().method() === 'PUT'),
      dialog.getByRole('button', { name: 'Save', exact: true }).click(),
    ]);
    await dialog.waitFor({ state: 'detached' });
    const roles = (await control('GET', `/control/v1/users/${people.developer}`)).assignments;
    const inBeta = roles.find((assignment) => assignment.scope.workspaceId === beta);
    assert.deepEqual([waiting, undone], [{ disabled: true, title: 'Save or undo your other changes first' }, false]);
    assert.equal(response.status(), 200);
    assert.ok(Math.abs(Date.parse(inBeta.expiresAt) - (asked + 7 * 86_400_000)) < 10 * 60_000, `the gateway reads ${inBeta.expiresAt}`);
    assert.deepEqual(roles.map((assignment) => [assignment.role, assignment.scope.workspaceId ?? null]).sort(), [['member', null], ['workspace_developer', atlas], ['workspace_developer', beta]].sort());
  } finally {
    await control('PUT', `/control/v1/users/${people.developer}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: atlas } }] });
  }
});

test('an admin key signed in to the dashboard is offered only what a key may do to a person', async ({ t }) => {
  const minted = await control('POST', '/control/v1/management-keys', { name: 'people-admin', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } });
  const page = await openPage(t, browser, base);
  await signInWithKey(page, base, minted.token);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  // Dana holds no administrative authority: a key renames and disables her, and takes nothing only a person's session may.
  await page.goto(`${base}/members/?user=${people.developer}`);
  const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
  await drawer.getByRole('tab', { name: 'Danger zone' }).click();
  const danger = await offered(drawer, ['Disable', 'Create reset link', 'Sign out everywhere', 'Offboard…']);
  await shot(page, 'roles-14-admin-key-danger-zone');
  const reset = await fetch(new URL(`/control/v1/users/${people.developer}/password-reset`, base), { method: 'POST', headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json', origin }, body: '{}' });
  const refused = (await reset.json()).error?.code;
  // Ada, an org Admin, holds administrative authority: only a person's session acts on her at all.
  await page.goto(`${base}/members/?user=${people.orgAdmin}`);
  // The drawer may show the person before /me is read, then read them again under the key's grants:
  // check it once the sidebar's workspace, which needs /me, is chosen.
  await page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / }).waitFor();
  await assertReadOnlyUserDrawer(page, ORG_ADMIN.name);
  assert.deepEqual([reset.status, refused], [403, 'session_required'], 'the gateway refuses a key a reset link');
  assert.deepEqual(danger, ['Disable'], 'no reset link, sign-out or offboarding');
});

test('an organisation Admin\'s workspace admin key ends when they chose, and is not created before they choose a valid date', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/api-keys/?ws=${atlas}&tab=admin`);
  await page.getByRole('button', { name: 'Create admin key' }).click();
  const drawer = page.getByRole('dialog', { name: /Create an admin key/ });
  await drawer.getByRole('radio', { name: 'Custom date' }).check();
  const create = drawer.getByRole('button', { name: 'Create key' });
  // The picker reports the empty date a render later, so Create is given a moment to wait.
  const waits = await page.waitForFunction((button) => button.disabled, await create.elementHandle(), { timeout: 2_000 }).then(() => true, () => false);
  const chosen = localInput(Date.now() + 2 * 86_400_000);
  await drawer.locator('input[type="datetime-local"]').fill(chosen);
  await shot(page, 'roles-10-workspace-admin-key-custom-expiry');
  const minted = await callOfClick(page, '/control/v1/management-keys', () => create.click());
  const endsAt = new Date(chosen).toISOString();
  assert.equal(waits, true, 'Create waits for a date');
  assert.equal(minted.status, 201, JSON.stringify(minted.reply));
  assert.deepEqual([minted.sent.expiresAt, 'expiresIn' in minted.sent], [endsAt, false], 'the chosen end, and no 90-day default beside it');
  assert.equal(minted.reply.expiresAt, endsAt);
});

test('an archived workspace opens from its link under its own name, with its Restore, and the Workspaces page lists it under Archived', async ({ t }) => {
  const legacy = (await control('POST', '/control/v1/workspaces', { name: 'Legacy', purpose: 'project' })).id;
  const review = (await control('POST', `/control/v1/workspaces/${legacy}/archive?dryRun=true`, {})).review;
  await control('POST', `/control/v1/workspaces/${legacy}/archive`, { acknowledge: review.digest });
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  // The selector remembers the last workspace chosen: never shown under the archived one's address.
  await page.goto(`${base}/settings/?ws=${atlas}`);
  await page.getByRole('button', { name: 'Pause Atlas' }).waitFor();
  await page.goto(`${base}/settings/?ws=${legacy}`);
  const restore = page.getByRole('button', { name: 'Restore', exact: true });
  await restore.waitFor();
  const heading = [await page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / }).getAttribute('aria-label'), await page.locator('.sb-nav .sb-nav-heading').first().textContent()];
  const elsewhere = await page.getByRole('button', { name: /^(Pause|Archive)/ }).count();
  await shot(page, 'roles-11-archived-workspace');
  await page.goto(`${base}/workspaces/`);
  await page.getByLabel('Which workspaces').selectOption('archived');
  const listed = page.getByRole('row').filter({ hasText: 'Legacy' });
  await listed.waitFor();
  await listed.click();
  await page.waitForURL((url) => url.pathname === '/settings/' && url.searchParams.get('ws') === legacy);
  const status = await statusOfClick(page, new RegExp(`/control/v1/workspaces/${legacy}/restore$`), () => page.getByRole('button', { name: 'Restore', exact: true }).click());
  assert.deepEqual([heading, elsewhere], [['Workspace: Legacy', 'Legacy'], 0], 'the archived workspace, and no other workspace\'s Pause or Archive');
  assert.equal(status, 200);
  assert.equal((await control('GET', `/control/v1/workspaces/${legacy}`)).status, 'active');
});

test('a refusal reads in plain words, a link to a workspace that is not there says so, and a reply that is not the gateway\'s gives its status', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  const missing = 'ws_01J9ZX0000000000000000NXWS';
  await page.goto(`${base}/api-keys/?ws=${missing}`);
  await page.getByRole('alert').filter({ hasText: 'Not found: it may have been removed, or it is outside what you can see.' }).waitFor();
  await page.getByRole('button', { name: 'Go to Default', exact: true }).waitFor();
  const elsewhere = await page.getByRole('tab').count();
  const named = [await page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / }).getAttribute('aria-label'), await page.locator('.sb-nav .sb-nav-heading').first().textContent()];
  // The pages that draw their own heads say the same, in place of themselves, and offer the same way back.
  for (const path of ['/observability/', '/usage/', '/alerts/', '/playground/']) {
    await page.goto(`${base}${path}?ws=${missing}`);
    const root = page.locator(`#page-${path.split('/')[1]}`);
    await root.getByRole('alert').filter({ hasText: 'Not found: it may have been removed, or it is outside what you can see.' }).waitFor();
    await root.getByRole('button', { name: 'Go to Default', exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Go to Default', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/playground/' && url.searchParams.get('ws') === 'ws_default');
  await page.getByRole('button', { name: 'Go to Default', exact: true }).waitFor({ state: 'detached' });
  await page.locator('#page-playground').getByRole('button', { name: 'Refresh models', exact: true }).waitFor();
  await page.route(`**/control/v1/workspaces/${atlas}`, (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<html><title>502 Bad Gateway</title></html>' }), { times: 1 });
  await page.goto(`${base}/api-keys/?ws=${atlas}`);
  await page.getByRole('alert').filter({ hasText: 'The request failed (502) and no reason came back. Try again in a moment.' }).waitFor();
  await shot(page, 'roles-13-proxy-error');
  assert.equal(elsewhere, 0, 'no other workspace\'s tabs under the missing one\'s address');
  assert.deepEqual(named, [`Workspace: ${missing}`, missing], 'the selector and the sidebar name the address, not another workspace');
});

test('an offboarding\'s new secrets stay on screen until each is copied: Escape asks first, and Done waits', async ({ t }) => {
  // An admin of Atlas who was shown the secret of a key Atlas owns, which offboarding rotates by default.
  people.leaver = await invited(LEAVER, { workspaceId: atlas, role: 'admin' });
  const leaver = await openPage(t, browser, base);
  await signInWithPassword(leaver, base, LEAVER.email, LEAVER.password);
  const bot = await asPage(leaver, 'POST', '/control/v1/inference-keys', { name: 'leaver-bot', allowedModels: null, owner: { kind: 'service', workspaceId: atlas } });
  assert.equal(bot.status, 201, JSON.stringify(bot.body));

  const page = await openPage(t, browser, base);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/members/?user=${people.leaver}`);
  const drawer = page.getByRole('dialog', { name: LEAVER.name });
  await drawer.getByRole('tab', { name: 'Danger zone' }).click();
  await drawer.getByRole('button', { name: 'Offboard…' }).click();
  const wizard = page.getByRole('dialog', { name: `Offboard ${LEAVER.name}` });
  await wizard.getByText('leaver-bot').first().waitFor();
  await wizard.getByRole('button', { name: 'Next' }).click();
  await page.setViewportSize({ width: 350, height: 844 });
  const decisions = wizard.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Decision' }) });
  await decisions.waitFor();
  assert.equal(await decisions.evaluate((table) => getComputedStyle(table.parentElement).overflowX), 'auto');
  assert.ok(await wizard.locator('.modal-body').evaluate((body) => body.scrollWidth <= body.clientWidth + 1), 'the plan table stays within the dialog');
  await page.setViewportSize({ width: 1280, height: 860 });
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByLabel(`Type ${LEAVER.email} to offboard them`).fill(LEAVER.email);
  await wizard.getByRole('button', { name: 'Offboard', exact: true }).click();
  const secret = wizard.getByLabel('New secret for leaver-bot');
  await secret.waitFor();
  const done = wizard.getByRole('button', { name: 'Done', exact: true });
  const waits = await done.isDisabled();
  await page.keyboard.press('Escape');
  const asked = page.getByRole('alertdialog', { name: 'Close without saving?' });
  await asked.waitFor();
  await shot(page, 'roles-12-offboarding-secret-close');
  await asked.getByRole('button', { name: 'Keep it open' }).click();
  const kept = await secret.isVisible();
  await wizard.getByRole('button', { name: 'Copy', exact: true }).click();
  await wizard.getByText('Copied. Keep them somewhere safe.').waitFor();
  const opens = await done.isEnabled();
  await done.click();
  await wizard.waitFor({ state: 'detached' });
  assert.deepEqual({ waits, kept, opens }, { waits: true, kept: true, opens: true });
  assert.equal((await control('GET', `/control/v1/users/${people.leaver}`)).status, 'deprovisioned');
});

test('a stale workspace review can be retried after the refresh fails', async ({ t }) => {
  const workspace = await control('POST', '/control/v1/workspaces', { name: 'Review Recovery', purpose: 'project' });
  const mint = (name) => control('POST', '/control/v1/inference-keys', { name, allowedModels: null, owner: { kind: 'service', workspaceId: workspace.id } });
  await mint('reviewed app');
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/settings/?ws=${workspace.id}`);
  await page.getByRole('region', { name: 'Pause and archive' }).getByRole('button', { name: 'Pause Review Recovery' }).click();
  await page.getByRole('button', { name: 'Review the pause' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Pause Review Recovery?' });
  const apply = dialog.getByRole('button', { name: 'Pause Review Recovery', exact: true });
  await dialog.getByText('reviewed app stops working').waitFor();
  await mint('new app');
  const path = `/control/v1/workspaces/${workspace.id}/pause`;
  await page.route((url) => url.pathname === path && url.searchParams.has('dryRun'), (route) => route.fulfill({
    status: 503, json: { error: { code: 'gateway_unavailable', message: 'Review temporarily unavailable.' } },
  }), { times: 1 });
  const applyStatus = () => statusOfClick(page, new RegExp(`${path}$`), () => apply.click());
  assert.equal(await applyStatus(), 409);
  await dialog.getByRole('alert').filter({ hasText: 'Review temporarily unavailable.' }).waitFor();
  assert.equal(await apply.count(), 0, 'the stale acknowledgement cannot be resubmitted');
  assert.equal(await dialog.getByRole('button', { name: 'Cancel', exact: true }).isEnabled(), true);
  assert.equal((await control('GET', `/control/v1/workspaces/${workspace.id}`)).status, 'active');

  await dialog.getByRole('button', { name: 'Retry review' }).click();
  await dialog.getByText('new app stops working').waitFor();
  assert.equal((await control('GET', `/control/v1/workspaces/${workspace.id}`)).status, 'active', 'retry reviews without applying');
  assert.equal(await applyStatus(), 200);
  await dialog.waitFor({ state: 'detached' });
  assert.equal((await control('GET', `/control/v1/workspaces/${workspace.id}`)).status, 'paused');
});

test('a stale offboarding plan cannot be used while reloading or after a failed reload', async ({ t }) => {
  const leaver = { name: 'Plan Tester', email: 'plan@roles.example', password: 'paper spruce canoe rain' };
  const userId = await invited(leaver, { workspaceId: atlas, role: 'admin' });
  const leaving = await openPage(t, browser, base);
  await signInWithPassword(leaving, base, leaver.email, leaver.password);
  const mint = (name) => asPage(leaving, 'POST', '/control/v1/inference-keys', { name, allowedModels: null, owner: { kind: 'service', workspaceId: atlas } });
  assert.equal((await mint('original key')).status, 201);

  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/members/?user=${userId}`);
  const drawer = page.getByRole('dialog', { name: leaver.name });
  await drawer.getByRole('tab', { name: 'Danger zone' }).click();
  await drawer.getByRole('button', { name: 'Offboard…' }).click();
  const wizard = page.getByRole('dialog', { name: `Offboard ${leaver.name}` });
  const next = wizard.getByRole('button', { name: 'Next', exact: true });
  const confirmation = wizard.getByLabel(`Type ${leaver.email} to offboard them`);
  await wizard.getByRole('cell', { name: /^original key/ }).waitFor();
  await next.click();
  await next.click();
  await confirmation.fill(leaver.email);
  assert.equal((await mint('new key')).status, 201);

  const planPath = `/control/v1/users/${userId}/offboarding`;
  const held = Promise.withResolvers();
  await page.route((url) => url.pathname === planPath, async (route) => {
    await held.promise;
    await route.fulfill({ status: 503, json: { error: { code: 'gateway_unavailable', message: 'Plan temporarily unavailable.' } } });
  }, { times: 1 });
  try {
    const outcome = await statusOfClick(page, new RegExp(`/control/v1/users/${userId}/deprovision$`), () => wizard.getByRole('button', { name: 'Offboard', exact: true }).click());
    assert.equal(outcome, 409);
    await wizard.getByRole('status').filter({ hasText: 'Reading what they hold…' }).waitFor();
    assert.equal(await next.isDisabled(), true);
    assert.equal(await wizard.getByRole('cell', { name: /^original key/ }).count(), 0);
  } finally {
    held.resolve();
  }
  await wizard.getByRole('alert').filter({ hasText: 'Plan temporarily unavailable.' }).waitFor();
  assert.equal(await next.isDisabled(), true);
  assert.equal((await control('GET', `/control/v1/users/${userId}`)).status, 'active');

  await wizard.getByRole('button', { name: 'Retry review' }).click();
  await wizard.getByRole('cell', { name: /^new key/ }).waitFor();
  await next.click();
  await next.click();
  assert.equal(await confirmation.inputValue(), '', 'the refreshed plan needs a new confirmation');
  assert.equal(await wizard.getByRole('button', { name: 'Offboard', exact: true }).isDisabled(), true);
  await wizard.getByRole('button', { name: 'Cancel', exact: true }).click();
  await wizard.waitFor({ state: 'detached' });
  assert.equal((await control('GET', `/control/v1/users/${userId}`)).status, 'active');
});

test('a workspace chosen again in the selector shows its refused read, not the page an earlier read offered', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, ORG_ADMIN.email, ORG_ADMIN.password);
  await page.goto(`${base}/api-keys/?ws=${atlas}`);
  await page.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  const selector = page.locator('.sb-scope').getByRole('button', { name: /^Workspace: / });
  const choose = async (name) => {
    await selector.click();
    await page.getByRole('menu', { name: 'Choose a workspace' }).getByRole('menuitemradio').filter({ has: page.locator('.scope-item-name').getByText(name, { exact: true }) }).click();
  };
  await choose('All workspaces');
  await page.getByRole('table', { name: 'Keys', exact: true }).waitFor();
  await page.route(`**/control/v1/workspaces/${atlas}`, (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<html><title>502 Bad Gateway</title></html>' }), { times: 1 });
  await choose('Atlas');
  const refused = page.getByRole('alert').filter({ hasText: 'The request failed (502) and no reason came back. Try again in a moment.' });
  await refused.waitFor();
  const tabs = await page.getByRole('tab').count();
  await shot(page, 'roles-15-refused-again');
  await refused.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  assert.equal(tabs, 0, 'no tab from the read before');
});

test('a Developer made a Viewer while their workspace is open is offered no Create key once the page reads who they are again', async ({ t }) => {
  const userId = await invited(DEMOTED_DEVELOPER, { workspaceId: atlas, role: 'developer' });
  const roles = (role) => control('PUT', `/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'member' }, { role, scope: { workspaceId: atlas } }] });
  await roles('workspace_developer');
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEMOTED_DEVELOPER.email, DEMOTED_DEVELOPER.password);
  await page.goto(`${base}/api-keys/?ws=${atlas}`);
  const create = page.getByRole('button', { name: 'Create key', exact: true });
  await create.waitFor();
  await roles('workspace_viewer');
  // The page reads who they are again when it is focused, as when they come back to its tab.
  const reread = responseTo(page, '/control/v1/me');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await reread;
  await page.waitForLoadState('networkidle');
  await page.getByRole('table', { name: 'Keys in Atlas' }).waitFor();
  const offered = await create.count();
  await shot(page, 'roles-16-developer-made-viewer');
  const minted = await asPage(page, 'POST', '/control/v1/inference-keys', { name: 'after-demotion', allowedModels: null, owner: { kind: 'personal', userId, workspaceId: atlas } });
  assert.equal(minted.status, 403, 'the gateway refuses them a key of their own');
  assert.equal(offered, 0, 'no Create key');
});

test('an organisation Admin made a Viewer while a person\'s drawer is open is offered no change to them once the page reads who they are again', async ({ t }) => {
  const userId = await invited(DEMOTED_ADMIN, { role: 'admin' });
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, DEMOTED_ADMIN.email, DEMOTED_ADMIN.password);
  await page.goto(`${base}/members/?user=${people.developer}`);
  const drawer = page.getByRole('dialog', { name: DEVELOPER.name });
  const save = drawer.getByRole('button', { name: 'Save', exact: true });
  await save.waitFor();
  const before = await drawer.getByRole('tablist').evaluate((tablist) => [...tablist.querySelectorAll('[role="tab"]')].map((tab) => tab.innerText));
  await control('PUT', `/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'viewer' }] });
  const reread = responseTo(page, '/control/v1/me');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await reread;
  await page.waitForLoadState('networkidle');
  await drawer.getByRole('tab', { name: 'Profile' }).waitFor();
  const after = await drawer.getByRole('tablist').evaluate((tablist) => [...tablist.querySelectorAll('[role="tab"]')].map((tab) => tab.innerText));
  const saves = await save.count();
  await shot(page, 'roles-17-admin-made-viewer');
  const renamed = await asPage(page, 'PATCH', `/control/v1/users/${people.developer}`, { displayName: DEVELOPER.name });
  assert.equal(renamed.status, 403, 'the gateway refuses the rename');
  assert.ok(before.includes('Danger zone'), `an Admin's drawer: ${JSON.stringify(before)}`);
  assert.deepEqual({ saves, danger: after.includes('Danger zone') }, { saves: 0, danger: false });
});
