// The Alerts tests, each on a gateway of its own with one account, the Owner's.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { expect, seeded, test as isolatedTest } from './node-test-context.mjs';
import { settled } from './settled.mjs';
import { SLACK_CREATE_APP_PREFIX, SLACK_INSTALL_REDIRECT_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_INSTALL_STORAGE_KEY } from '../src/alert-slack-install-codes.ts';
import { MARK_ALL_READ_CALLS } from '../src/user-management/alerts.ts';
import { createFirstOwner, cspViolations, literally, openPage, signInWithPassword, USER_MANAGEMENT_OWNER as OWNER } from './user-management-harness.mjs';

const shots = process.env.TOKEDEX_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

// The test's own gateway and browser.
let base;
let browser;
const test = seeded(isolatedTest, (gateway) => createFirstOwner(gateway, OWNER));
test.beforeEach(async ({ gateway, browser: launched }) => {
  base = gateway.base;
  browser = launched;
});

async function shot(page, name) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
}

/** An address without the workspace the selector writes into every page's, which follows the page a moment after it loads. */
function unscoped(href) {
  const url = new URL(href);
  url.searchParams.delete('ws');
  return url.href;
}

test('alerts: the owner reads an empty inbox and the mail server read-only, and a Slack connection takes its webhook URL write-only and never shows it again', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  await page.locator('.sb-nav').getByText('Alerts', { exact: true }).click();
  await page.getByText('No unread alerts').waitFor();
  await expect(page.locator('.sb-badge'), 'no badge with nothing unread').toHaveCount(0);
  await page.getByRole('tab', { name: 'Delivery' }).click();
  await page.getByText('Configured on the gateway host (TOKEDEX_SMTP_*). Read-only here.').waitFor();
  // Connections first, with both ways to create one, Slack's the primary; then Settings, what they send through.
  const [connections, settings] = await Promise.all(
    ['Connections', 'Settings'].map((name) => page.getByRole('heading', { name, exact: true }).boundingBox()),
  );
  assert.ok(connections.y < settings.y, 'Connections comes before Settings');
  await expect(page.getByRole('button', { name: 'Create email connection', exact: true })).toHaveAttribute('class', /\bbtn-secondary\b/);
  await expect(page.getByRole('button', { name: 'Create Slack connection', exact: true })).toHaveAttribute('class', /\bbtn-primary\b/);
  await page.getByText('No connections yet').waitFor();
  // Without an https TOKEDEX_PUBLIC_URL nothing is picked in Slack: no Slack app card, nor any word of one under Settings.
  await expect(page.getByRole('region', { name: 'Slack app' })).toHaveCount(0);
  await page.getByText('What connections send through: the mail server set on the gateway host.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  // The Slack app's way is offered but off, saying why; the webhook URL's is chosen.
  await expect(drawer.getByRole('radio', { name: 'Slack app', exact: true })).toBeDisabled();
  await expect(drawer.getByRole('radio', { name: 'Webhook URL', exact: true })).toBeChecked();
  await drawer.getByText('Picking a Slack channel in Slack needs TOKEDEX_PUBLIC_URL to be an https URL that browsers use to reach this gateway.', { exact: false }).waitFor();
  const url = drawer.getByLabel('Slack webhook URL');
  await expect(url).toHaveAttribute('type', 'password');
  await expect(url).toHaveAttribute('autocomplete', 'off');
  await expect(drawer.getByText(/curl/i), 'no copy as curl beside a URL anyone can post with').toHaveCount(0);
  // The webhook steps' link fills in Slack's Create New App form for an app with
  // incoming webhooks and no Redirect URL. Its scopes and bot user make Slack's
  // Create and Install pick the Slack channel, the one pick this way makes.
  const createLink = drawer.getByRole('link', { name: 'Create a Slack app ↗' });
  await expect(createLink).toHaveAttribute('href', new RegExp(`^${literally(SLACK_CREATE_APP_PREFIX)}`));
  const create = await createLink.getAttribute('href');
  const manifest = JSON.parse(decodeURIComponent(create.slice(SLACK_CREATE_APP_PREFIX.length)));
  assert.equal(manifest.oauth_config.redirect_urls, undefined, 'no Redirect URL, so the app works wherever the gateway runs');
  assert.deepEqual(manifest.oauth_config.scopes.bot, ['incoming-webhook', 'team:read']);
  assert.equal(typeof manifest.features.bot_user.display_name, 'string', 'Slack refuses a bot scope without a bot user');
  assert.equal(manifest.settings.incoming_webhooks.incoming_webhooks_enabled, true);
  await drawer.getByLabel('Name').fill('Finance in Slack');
  const add = drawer.getByRole('button', { name: 'Create Slack connection' });
  // A URL that is not Slack's is turned away before the gateway is asked.
  await url.fill('https://hooks.example.test/spend');
  await drawer.getByText('A Slack webhook URL starts with https://hooks.slack.com/services/').waitFor();
  await expect(add).toBeDisabled();
  // Well formed, so the gateway takes it. Nothing is ever sent to it: only a
  // test send or an alert would, and this test makes neither.
  await url.fill('https://hooks.slack.com/services/T000/B000/UrlSentinel');
  await shot(page, 'um-10-alerts-slack-channel');
  await add.click();
  await drawer.waitFor({ state: 'detached' });
  // The tab says it was created, and offers a test; nothing is sent here.
  await page.getByRole('status').filter({ hasText: 'Created Finance in Slack.' }).getByRole('button', { name: 'Send test' }).waitFor();
  const card = page.getByRole('region', { name: 'Finance in Slack' });
  await card.getByText('Posts to the Slack channel its incoming webhook was made for').waitFor();
  assert.ok(!(await page.content()).includes('UrlSentinel'), 'the URL is not on the page');
  // An edit starts without the URL, and keeps it unless another is pasted.
  await card.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Finance in Slack' });
  const kept = edit.getByLabel('Slack webhook URL');
  await expect(kept).toHaveValue('');
  await expect(kept).toHaveAttribute('placeholder', 'Leave empty to keep the current URL');
  // One line says where a new URL comes from, and no steps make pasting one read as required.
  await edit.getByText('The current URL is never shown. To post somewhere else, paste a new webhook URL', { exact: false }).waitFor();
  await expect(edit.getByText('Paste it below.', { exact: true })).toHaveCount(0);
  assert.ok(!(await page.content()).includes('UrlSentinel'), 'not in the edit either');
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await edit.waitFor({ state: 'detached' });
  await card.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('alertdialog', { name: 'Delete Finance in Slack?' }).getByRole('button', { name: 'Delete' }).click();
  await page.getByText('No connections yet').waitFor();
});

test('alerts: Mark all read goes on after each reply\'s cursor, says so when unread alerts may remain, and goes on from where it ran out of calls', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const now = new Date().toISOString();
  // One unread alert, so Mark all read is offered; the marks are answered here.
  let listed = [
    {
      object: 'spend_alert',
      id: 'alr_01J9ZX0000000000000000BRW2',
      createdAt: now,
      observedAt: now,
      read: false,
      threshold: 50,
      crossed: [50],
      percent: 60,
      exhausted: false,
      spent: { amount: '6.00', currency: 'USD' },
      period: { start: null, end: null },
      budget: { id: 'bud_01J9ZX0000000000000000BRW2', window: 'total', target: { kind: 'org' }, appliesVia: 'explicit', limit: { amount: '10.00', currency: 'USD' }, thresholds: [50], exists: true },
      affected: { kind: 'org', id: 'org', name: null, workspace: null },
      links: { spend: null, fallback: null },
    },
  ];
  await page.route(
    (url) => url.pathname === '/control/v1/alerts',
    (route) => route.fulfill({ json: { object: 'list', data: listed, nextCursor: null } }),
  );
  let replies = [];
  const sent = [];
  await page.route(
    (url) => url.pathname === '/control/v1/alerts/read',
    (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { object: 'alert_read', ...replies.shift() } });
    },
  );
  await page.goto(`${base}/alerts/`);
  const markAll = page.getByRole('button', { name: 'Mark all read' });
  const remain = page.getByRole('status').filter({ hasText: 'unread alerts may remain' });
  // Two batches: the second goes on after the first's cursor, and nothing is said.
  replies = [{ marked: 5000, more: true, nextCursor: 'n1' }, { marked: 1, more: false }];
  const second = page.waitForResponse((response) => new URL(response.url()).pathname === '/control/v1/alerts/read' && sent.length === 2);
  await markAll.click();
  await second;
  // Enabled again once the page has read the last answer.
  await markAll.click({ trial: true });
  assert.deepEqual(sent, [{ all: true, workspaceId: 'ws_default' }, { all: true, cursor: 'n1', workspaceId: 'ws_default' }], 'the alerts of the workspace chosen, the Default one');
  await expect(remain).toHaveCount(0);
  // A call that reached nothing it could mark, though more may remain: the inbox says so.
  replies = [{ marked: 0, more: true }];
  await markAll.click();
  await page.getByRole('status').filter({ hasText: 'Unread alerts may remain that Mark all read could not reach.' }).waitFor();
  assert.deepEqual(sent.slice(2), [{ all: true, workspaceId: 'ws_default' }]);
  await page.getByLabel('Which alerts').selectOption('all');
  await remain.waitFor({ state: 'detached' });
  // Out of calls with more to go: once those marked are gone from the list and
  // the badge, Mark all read is still offered, and goes on from where it got to.
  sent.length = 0;
  replies = Array.from({ length: MARK_ALL_READ_CALLS }, (_, n) => ({ marked: 5000, more: true, nextCursor: `c/${n}` }));
  await markAll.click();
  // Emptied once the click is in, so the list is read empty only after the marks.
  listed = [];
  await page.getByRole('status').filter({ hasText: `Marked ${(5000 * MARK_ALL_READ_CALLS).toLocaleString('en-US')} alerts read, but unread alerts may remain. Choose Mark all read again to go on.` }).waitFor();
  assert.equal(sent.length, MARK_ALL_READ_CALLS);
  await page.getByText('No alerts yet').waitFor();
  // The older rest, then once more from the newest, for an alert that arrived since.
  replies = [{ marked: 1, more: false }, { marked: 1, more: false }];
  const resumed = page.waitForResponse((response) => new URL(response.url()).pathname === '/control/v1/alerts/read' && sent.length === MARK_ALL_READ_CALLS + 2);
  await markAll.click();
  await resumed;
  assert.deepEqual(sent.slice(MARK_ALL_READ_CALLS), [{ all: true, cursor: `c/${MARK_ALL_READ_CALLS - 1}`, workspaceId: 'ws_default' }, { all: true, workspaceId: 'ws_default' }]);
  // Done, with nothing unread shown: not offered again, and nothing said.
  await page.getByRole('button', { name: 'Mark all read', disabled: true }).waitFor();
  await expect(remain).toHaveCount(0);
});

/**
 * Answers every test send `page` makes as the gateway answers one Slack
 * took, so nothing is posted to Slack: through the channel as the gateway
 * holds it when the test arrives, read with the page's session. While `hold`
 * is set, the answer waits for it, after the channel was read. `tested` names
 * each channel a test was sent to, once its channel was read.
 */
async function answerTests(page) {
  const origin = new URL(base).origin;
  const answering = { tested: [], hold: null };
  await page.route(`${origin}/control/v1/alert-channels/*/test`, async (route) => {
    const channelId = new URL(route.request().url()).pathname.split('/').at(-2);
    const read = await page.request.get(`${origin}/control/v1/alert-channels/${channelId}`, { headers: { Origin: origin } });
    assert.equal(read.status(), 200, await read.text());
    const channel = await read.json();
    answering.tested.push(channelId);
    if (answering.hold !== null) await answering.hold;
    return route.fulfill({ json: { object: 'alert_channel_test', channelId, channel, results: [{ recipient: { kind: 'endpoint' }, outcome: 'sent', error: null, status: '2xx' }] } });
  });
  return answering;
}

/** Creates a Slack connection with a webhook URL: the Webhook URL way, which a page that does not run Add to Slack has chosen already. */
async function addPastedSlackChannel(page, name, url) {
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  await drawer.getByRole('radio', { name: 'Webhook URL', exact: true }).check();
  await drawer.getByLabel('Name').fill(name);
  await drawer.getByLabel('Slack webhook URL').fill(url);
  await drawer.getByRole('button', { name: 'Create Slack connection' }).click();
  await drawer.waitFor({ state: 'detached' });
  await page.getByRole('region', { name, exact: true }).waitFor();
}

/** Opens the channel `name`'s drawer, changes what `change` does to it, and saves; returns the drawer, which closes once the save went through. */
async function editChannel(page, name, change) {
  await page.getByRole('region', { name, exact: true }).getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name });
  await change(edit);
  await edit.getByRole('button', { name: 'Save' }).click();
  return edit;
}

/** Deletes each channel named, then waits for the empty list the next test starts from. */
async function deleteChannels(page, names) {
  for (const name of names) {
    await page.getByRole('region', { name, exact: true }).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('alertdialog', { name: `Delete ${name}?` }).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('region', { name, exact: true }).waitFor({ state: 'detached' });
  }
  await page.getByText('No connections yet').waitFor();
}

test('alerts: a test\'s result goes from its card once the channel\'s destination is replaced, here or in another session', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const { tested } = await answerTests(page);
  const replaceUrl = async (target, url) => {
    const edit = await editChannel(target, 'Ops in Slack', (drawer) => drawer.getByLabel('Slack webhook URL').fill(url));
    await edit.waitFor({ state: 'detached' });
  };
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await addPastedSlackChannel(page, 'Ops in Slack', 'https://hooks.slack.com/services/T000/B000/FirstUrl');
  const card = page.getByRole('region', { name: 'Ops in Slack', exact: true });
  const result = card.getByRole('status', { name: 'Test of Ops in Slack' });
  await card.getByRole('button', { name: 'Send test' }).click();
  await result.getByText('The Slack channel: Sent (2xx)').waitFor();
  // Another URL saved here: what the first one answered says nothing of it.
  await replaceUrl(page, 'https://hooks.slack.com/services/T000/B000/SecondUrl');
  await expect(result, 'the result was the first URL\'s').toHaveCount(0);
  assert.equal(tested.length, 1, 'nothing was sent to the second URL');
  // A test of the second URL, from a page whose channels are read fresh.
  await page.reload();
  await card.getByRole('button', { name: 'Send test' }).click();
  await result.getByText('The Slack channel: Sent (2xx)').waitFor();
  // Another session replaces it; this page sees that the next time it reads the channels.
  const other = await openPage(t, browser, base);
  await signInWithPassword(other, base, OWNER.email, OWNER.password);
  await other.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await replaceUrl(other, 'https://hooks.slack.com/services/T000/B000/ThirdUrl');
  await addPastedSlackChannel(page, 'Support in Slack', 'https://hooks.slack.com/services/T000/B000/SupportUrl');
  await expect(result, 'the result was the second URL\'s').toHaveCount(0);
  assert.equal(tested.length, 2);
  await deleteChannels(page, ['Ops in Slack', 'Support in Slack']);
});

test('alerts: a test sent before a save of its channel ended shows nothing on the card, nor does a result once a save\'s answer is lost', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const origin = new URL(base).origin;
  const answering = await answerTests(page);
  // While set, the channels cannot be read again, so the page still lists a channel as it was.
  let listingsFail = false;
  await page.route(`${origin}/control/v1/alert-channels`, (route) =>
    route.request().method() === 'GET' && listingsFail
      ? route.fulfill({ status: 503, json: { error: { message: 'the store is unavailable', type: 'server_error', code: 'store_unavailable' } } })
      : route.fallback(),
  );
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await addPastedSlackChannel(page, 'Ops in Slack', 'https://hooks.slack.com/services/T000/B000/FirstUrl');
  const card = page.getByRole('region', { name: 'Ops in Slack', exact: true });
  const result = card.getByRole('status', { name: 'Test of Ops in Slack' });
  const sendTest = card.getByRole('button', { name: 'Send test' });
  // A test goes through the first URL, and its answer is held while the URL is replaced.
  let release = () => undefined;
  answering.hold = new Promise((resolve) => {
    release = resolve;
  });
  await sendTest.click();
  for (let tries = 0; tries < 50 && answering.tested.length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answering.tested.length, 1, 'the test read the channel before the save');
  listingsFail = true;
  const replaced = await editChannel(page, 'Ops in Slack', (drawer) => drawer.getByLabel('Slack webhook URL').fill('https://hooks.slack.com/services/T000/B000/SecondUrl'));
  await replaced.waitFor({ state: 'detached' });
  // The test's answer lands now, through the first URL, on a card still listed as it was.
  answering.hold = null;
  release();
  await sendTest.click({ trial: true });
  await expect(result, 'the result was the first URL\'s, sent before the save ended').toHaveCount(0);
  // A save the gateway commits whose answer never reaches the page.
  listingsFail = false;
  await page.reload();
  await sendTest.click();
  await result.getByText('The Slack channel: Sent (2xx)').waitFor();
  await page.route(`${origin}/control/v1/alert-channels/*`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const committed = await route.fetch({ headers: { ...route.request().headers(), origin } });
    assert.equal(committed.status(), 200, await committed.text());
    return route.abort('connectionreset');
  });
  const lost = await editChannel(page, 'Ops in Slack', async (drawer) => {
    await drawer.getByLabel('Name').fill('Ops renamed');
    await drawer.getByLabel('Slack webhook URL').fill('https://hooks.slack.com/services/T000/B000/ThirdUrl');
  });
  await lost.getByRole('button', { name: 'Save' }).click({ trial: true });
  await lost.getByRole('button', { name: 'Cancel' }).click();
  await lost.waitFor({ state: 'detached' });
  // Read again after the failure, so the channel shows as the gateway saved it, without the result.
  await page.getByRole('region', { name: 'Ops renamed', exact: true }).waitFor();
  await expect(page.getByRole('status', { name: /^Test of / }), 'the result was the second URL\'s').toHaveCount(0);
  assert.equal(answering.tested.length, 2);
  await deleteChannels(page, ['Ops renamed']);
});

/** 32 random bytes, base64url: a state or completion key as start makes one. */
function slackToken() {
  return randomBytes(32).toString('base64url');
}

const SLACK_CLIENT_ID = '1234567890.1234567890';

/** A Slack channel as complete answers with one added through Add to Slack. */
function addedSlackChannel() {
  const now = new Date().toISOString();
  return {
    object: 'alert_channel',
    id: 'ach_01J9ZX0000000000000000SLK1',
    kind: 'slack',
    name: 'finance-alerts',
    enabled: true,
    filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false },
    email: null,
    slack: { channelName: 'finance-alerts', teamName: 'Acme', manageUrl: 'https://api.slack.com/apps/A0BROWSERAPP/incoming-webhooks', currentApp: true },
    destinationSetBy: { kind: 'user', id: null, displayName: OWNER.name, current: true },
    createdAt: now,
    updatedAt: now,
  };
}

/** A connected Slack app as the delivery settings show one, its Redirect URL at this page's own origin, named as Slack named it once a channel was added (`seenAs`). */
function connectedSlackApp(seenAs = null) {
  return {
    clientId: SLACK_CLIENT_ID,
    redirectUrl: `${new URL(base).origin}${SLACK_INSTALL_REDIRECT_PATH}`,
    redirectCurrent: true,
    connectedBy: { kind: 'user', id: null, displayName: OWNER.name, current: true },
    updatedAt: new Date().toISOString(),
    seenAs,
  };
}

/**
 * Alerts as a gateway that runs Add to Slack serves it: its delivery settings
 * say Add to Slack runs, with the Redirect URL at this page's own origin and a
 * connected app (or `app`, when given, called as each read is sent), and
 * start answers with a round trip whose link is Slack's. Slack is the test's:
 * it sends the browser straight back to the Redirect URL, an absolute
 * Location, with `back(state)` as the query. Cancel answers as the gateway
 * does; complete is `complete`'s to answer, and the real gateway's otherwise,
 * as is every other request. `start` may answer start first. Returns the
 * round trip start made, what each Add to Slack route was sent, and how many
 * times the settings were read since the browser last went to Slack.
 */
async function serveAddToSlack(page, { back, complete, start, app }) {
  const origin = new URL(base).origin;
  const redirectUrl = `${origin}${SLACK_INSTALL_REDIRECT_PATH}`;
  const round = { state: slackToken(), completionKey: slackToken() };
  const connected = app ?? connectedSlackApp();
  const sent = [];
  let settingsReads = 0;
  await page.route(`${origin}/control/v1/alert-settings`, async (route) => {
    settingsReads += 1;
    const current = typeof connected === 'function' ? connected() : connected;
    const response = await route.fetch();
    const json = await response.json();
    const install = current === null ? { available: false, reason: 'app_not_connected' } : { available: true };
    await route.fulfill({ response, json: { ...json, slack: { ...json.slack, install, redirectUrl, createAppUrl: `${SLACK_CREATE_APP_PREFIX}${encodeURIComponent('{}')}`, app: current } } });
  });
  await page.route(`${origin}/control/v1/alert-slack/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    sent.push({ method: request.method(), path, body: request.postDataJSON() });
    if (path === '/control/v1/alert-slack/installs') {
      if ((await start?.(route)) === true) return undefined;
      const authorizeUrl = `https://slack.com/oauth/v2/authorize?client_id=${SLACK_CLIENT_ID}&scope=${encodeURIComponent('incoming-webhook,team:read')}&redirect_uri=${encodeURIComponent(redirectUrl)}&state=${round.state}`;
      return route.fulfill({ json: { object: 'alert_slack_install', authorizeUrl, ...round } });
    }
    if (path === '/control/v1/alert-slack/installs/cancel') return route.fulfill({ status: 204, body: '' });
    if (path === '/control/v1/alert-slack/installs/complete' && complete !== undefined) return complete(route);
    return route.fallback();
  });
  await page.route('https://slack.com/**', (route) => {
    settingsReads = 0;
    return route.fulfill({ status: 302, headers: { location: `${redirectUrl}?${back(round.state)}` } });
  });
  return { round, sent, redirectUrl, settingsReadsSinceSlack: () => settingsReads };
}

/** What each Add to Slack route was sent, by path, without the prefix every one shares. */
function slackRoutes(sent) {
  return sent.map(({ path }) => path.replace('/control/v1/alert-slack/', ''));
}

/** Adds `channel` to every listing of the channels the page reads, once `shown()` says so. */
async function listChannel(page, channel, shown = () => true) {
  await page.route(`${new URL(base).origin}/control/v1/alert-channels`, async (route) => {
    if (route.request().method() !== 'GET' || !shown()) return route.fallback();
    const response = await route.fetch();
    const json = await response.json();
    return route.fulfill({ response, json: { ...json, data: [...json.data, channel] } });
  });
}

test('alerts: Add to Slack hands this tab to Slack and back, and finishes only there, leaving no value in the address or the tab', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const code = '1234567890.1234567890.browsercode';
  const added = addedSlackChannel();
  let finished = false;
  let refused = false;
  const seenAs = { appId: 'A0BROWSERAPP', teamName: 'Acme' };
  const slack = await serveAddToSlack(page, {
    back: (state) => `code=${code}&state=${state}`,
    // Slack names the app and its Slack workspace once a channel is added through it.
    app: () => connectedSlackApp(finished ? seenAs : null),
    // Start is refused first as a sign-in too old for the trip would be: confirmed before Slack, then sent again.
    start: async (route) => {
      if (refused) return false;
      refused = true;
      await route.fulfill({ status: 403, json: { error: { message: 'confirm it is you: sign in again to continue', type: 'permission_error', code: 'reauthentication_required' } } });
      return true;
    },
    // Answered only once the page back from Slack has read the settings, so only a read made after finishing names the app.
    complete: async (route) => {
      while (slack.settingsReadsSinceSlack() === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      finished = true;
      return route.fulfill({ status: 201, json: added });
    },
  });
  // Once finished, the list the page reads again holds the channel added.
  await listChannel(page, added, () => finished);
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  await expect(drawer.getByRole('radio', { name: 'Slack app', exact: true }), 'the Slack app is the way wherever the page picks in Slack').toBeChecked();
  await drawer.getByText('Leave empty to name it after the Slack channel you pick.').waitFor();
  await expect(drawer.getByLabel('Slack webhook URL'), 'no URL to paste').toHaveCount(0);
  await expect(drawer.getByRole('group', { name: 'Connect a Slack app' }), 'an app is connected, so there is nothing to connect first').toHaveCount(0);
  await shot(page, 'um-11-add-to-slack');
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  const confirm = page.getByRole('dialog', { name: "Confirm it's you" });
  await confirm.getByLabel('Your password').fill(OWNER.password);
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await page.getByRole('status').filter({ hasText: 'Created a Slack connection to #finance-alerts (Acme).' }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['installs', 'installs', 'installs/complete']);
  assert.deepEqual(slack.sent[1].body, { enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } }, 'no name: the Slack channel names it');
  // The round trip survived the trip to slack.com and back in this tab's storage, and only complete's body carried it.
  assert.deepEqual(slack.sent[2].body, { state: slack.round.state, code, completionKey: slack.round.completionKey });
  await expect.poll(() => unscoped(page.url()), 'nothing Slack sent stays in the address').toBe(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), SLACK_INSTALL_STORAGE_KEY), 'nor in the tab').toBe(null);
  const card = page.getByRole('region', { name: 'finance-alerts' });
  await card.getByText('Posts to #finance-alerts in Acme').waitFor();
  await expect(card).toHaveAttribute('class', /\bis-new\b/);
  await expect.poll(() => card.getByRole('link', { name: 'Manage in Slack ↗' }).getAttribute('href')).toBe(added.slack.manageUrl);
  await page.getByRole('status').filter({ hasText: 'Created a Slack connection to #finance-alerts' }).getByRole('button', { name: 'Send test' }).waitFor();
  // The settings are read again too, so the Slack app card names the app and the Slack workspace it was added to.
  const app = page.getByRole('region', { name: 'Slack app' });
  await app.getByText(seenAs.appId, { exact: true }).waitFor();
  await app.getByText(seenAs.teamName, { exact: true }).waitFor();
  await app.getByText('Connected', { exact: true }).waitFor();
  await shot(page, 'um-12-added-from-slack');
  // Back leads to the page before Slack, never to one with Slack's code.
  await page.goBack();
  await expect.poll(() => new URL(unscoped(page.url())).search).toBe('?tab=delivery');
  await page.getByRole('heading', { name: 'Connections', exact: true }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['installs', 'installs', 'installs/complete'], 'and sends nothing again');
});

test('alerts: Send test on the notice Add to Slack left shows its result on the card, though the channel was changed since', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const origin = new URL(base).origin;
  const answering = await answerTests(page);
  // A channel the gateway holds, pasted before this page ran Add to Slack.
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await addPastedSlackChannel(page, 'Ops in Slack', 'https://hooks.slack.com/services/T000/B000/FirstUrl');
  const listed = await page.request.get(`${origin}/control/v1/alert-channels`, { headers: { Origin: origin } });
  const ops = (await listed.json()).data.find((channel) => channel.name === 'Ops in Slack');
  // Complete answers with it as Slack named it, as it would a channel reconnected.
  await serveAddToSlack(page, {
    back: (state) => `code=1234567890.1234567890.afteredit&state=${state}`,
    complete: (route) =>
      route.fulfill({
        status: 201,
        json: { ...ops, slack: { channelName: 'ops-alerts', teamName: 'Acme', manageUrl: 'https://api.slack.com/apps/A0BROWSERAPP/incoming-webhooks', currentApp: true } },
      }),
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Slack connection' }).getByRole('button', { name: 'Continue in Slack' }).click();
  const notice = page.getByRole('status').filter({ hasText: 'Created a Slack connection to #ops-alerts (Acme).' });
  await notice.getByRole('button', { name: 'Send test' }).waitFor();
  // Changed while the notice shows, so complete's answer is no longer the channel as it is.
  const renamed = await editChannel(page, 'Ops in Slack', (drawer) => drawer.getByLabel('Name').fill('Ops renamed'));
  await renamed.waitFor({ state: 'detached' });
  const card = page.getByRole('region', { name: 'Ops renamed', exact: true });
  await card.waitFor();
  await notice.getByRole('button', { name: 'Send test' }).click();
  await card.getByRole('status', { name: 'Test of Ops renamed' }).getByText('The Slack channel: Sent (2xx)').waitFor();
  assert.deepEqual(answering.tested, [ops.id]);
  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await deleteChannels(page, ['Ops renamed']);
});

test('alerts: a Slack answer for another round trip leaves this tab\'s own waiting, finishing and cancelling nothing', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const slack = await serveAddToSlack(page, { back: () => `code=1234.5678.other&state=${slackToken()}` });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Slack connection' }).getByRole('button', { name: 'Continue in Slack' }).click();
  await page.getByRole('alert').filter({ hasText: 'That answer from Slack was not for the round trip this tab started. Nothing was created; that one can still finish in Slack, or choose Create Slack connection again.' }).waitFor();
  // A cancel is never waited for: give one the time it would take.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(slackRoutes(slack.sent), ['installs']);
  const kept = JSON.parse(await page.evaluate((key) => sessionStorage.getItem(key), SLACK_INSTALL_STORAGE_KEY));
  assert.deepEqual([kept.state, kept.completionKey, kept.outcome], [slack.round.state, slack.round.completionKey, undefined], 'still waiting for Slack');
  await expect.poll(() => unscoped(page.url())).toBe(`${base}${SLACK_INSTALL_RETURN_PATH}`);
});

/** Waits a moment for best-effort requests (a cancel is never waited for), then holds what Add to Slack sent to `paths`. */
async function expectSlackRoutes(slack, paths) {
  for (let tries = 0; tries < 20 && slack.sent.length < paths.length; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(slackRoutes(slack.sent), paths);
}

test('alerts: a crafted Slack link opened in a tab that started nothing makes no request and asks for no confirmation', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  // Another tab of the same signed-in browser: its own sessionStorage, the same cookies.
  const fresh = await page.context().newPage();
  const errors = [];
  fresh.on('pageerror', (error) => errors.push(error.message));
  const reached = [];
  fresh.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/control/') || pathname.startsWith('/auth/')) reached.push(pathname);
  });
  await fresh.goto(`${base}${SLACK_INSTALL_REDIRECT_PATH}?code=1234.5678.crafted&state=${slackToken()}`);
  await fresh.getByText('This Slack round trip did not start in this tab, or it expired, so nothing was created.', { exact: false }).waitFor();
  await settled(fresh);
  assert.deepEqual(reached, [], 'the landing sends nothing, to the control plane or the sign-in plane');
  await expect.poll(() => new URL(fresh.url()).search, 'and leaves no value in the address').toBe('');
  await expect.poll(() => fresh.evaluate((key) => sessionStorage.getItem(key), SLACK_INSTALL_STORAGE_KEY), 'nor writes anything').toBe(null);
  await fresh.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await fresh.getByRole('heading', { name: 'Connections', exact: true }).waitFor();
  await settled(fresh);
  assert.deepEqual(reached.filter((path) => path.startsWith('/control/v1/alert-slack/')), [], 'Alerts finds no round trip to finish');
  await expect(fresh.getByRole('dialog', { name: "Confirm it's you" })).toHaveCount(0);
  assert.deepEqual(errors, []);
  assert.deepEqual(await cspViolations(fresh), []);
  await fresh.close();
});

test('alerts: the page Slack sends the browser back to reads what Slack sent, however late the list of the build\'s pages arrives', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await page.clock.install();
  let arrive;
  const arrived = new Promise((resolve) => { arrive = resolve; });
  await page.route('**/_buildManifest.js', async (route) => {
    await arrived;
    await route.fallback();
  });
  const code = page.waitForResponse((response) => /\/chunks\/pages\/alerts\/slack-/.test(response.url()));
  await page.goto(`${base}${SLACK_INSTALL_REDIRECT_PATH}?code=1234.5678.crafted&state=${slackToken()}`, { waitUntil: 'commit' });
  await (await code).finished();
  await page.getByText('Returning to the gateway…', { exact: true }).waitFor();
  // Next waits 3.8 seconds for the list, from when it is first idle.
  for (let second = 0; second < 10; second += 1) await page.clock.runFor(1_000);
  arrive();
  await page.getByText('This Slack round trip did not start in this tab, or it expired, so nothing was created.', { exact: false }).waitFor();
});

test('alerts: complete reaches the real gateway with the session after Slack\'s cross-site return, which answers that round trip as unknown', async ({ t }) => {
  const page = await openPage(t, browser, base);
  // A sign-in just now, so the gate's recent-sign-in check passes and the gateway answers for the round trip itself.
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const slack = await serveAddToSlack(page, { back: (state) => `code=1234.5678.unknown&state=${state}` });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === '/control/v1/alert-slack/installs/complete');
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Slack connection' }).getByRole('button', { name: 'Continue in Slack' }).click();
  const response = await answered;
  // Not a 401 or a sign-in: the SameSite=Strict session cookie and the CSRF token arrived after the landing's hop.
  assert.equal(response.status(), 410);
  assert.equal((await response.json()).error.code, 'slack_install_expired');
  await page.getByRole('alert').filter({ hasText: 'That Slack round trip expired or was already used. Choose Create Slack connection again.' }).waitFor();
  await expect.poll(() => page.getByRole('status', { name: 'Session status', exact: true }).textContent()).toBe('Signed in');
  assert.deepEqual(slackRoutes(slack.sent), ['installs', 'installs/complete']);
});

test('alerts: a complete whose answer is lost after the gateway saved the channel shows the channel and says the page cannot tell what happened', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const origin = new URL(base).origin;
  const added = addedSlackChannel();
  let saved = false;
  let listings = 0;
  const slack = await serveAddToSlack(page, {
    back: (state) => `code=1234567890.1234567890.lostanswer&state=${state}`,
    // The gateway saves the channel while Slack's exchange runs, so the Delivery
    // tab's first read of the channels back from Slack is answered before it;
    // then the connection is reset, and the answer never reaches the page.
    complete: async (route) => {
      while (listings === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      saved = true;
      return route.abort('connectionreset');
    },
  });
  await page.route('https://slack.com/**', (route) => {
    listings = 0;
    return route.fallback();
  });
  // Every listing holds the channel once the gateway saved it, and counts once answered.
  await page.route(`${origin}/control/v1/alert-channels`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, data: saved ? [...json.data, added] : json.data } });
    listings += 1;
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Slack connection' }).getByRole('button', { name: 'Continue in Slack' }).click();
  const banner = page.getByRole('alert').filter({ hasText: "The gateway's answer did not reach this page, so it cannot tell whether the connection was created." });
  await banner.getByText('creating it again makes a second connection', { exact: false }).waitFor();
  await expect(page.getByText('Failed to fetch')).toHaveCount(0);
  // Read again with no reload of the page, so the connection saved is there before anyone chooses Create Slack connection again.
  await page.getByRole('region', { name: 'finance-alerts' }).getByText('Posts to #finance-alerts in Acme').waitFor();
  await expect.poll(() => banner.getByRole('button').allTextContents()).toEqual(['Check again', 'Dismiss']);
  assert.deepEqual(slackRoutes(slack.sent), ['installs', 'installs/complete'], 'the round trip is used up, so nothing is let go or sent again');
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), SLACK_INSTALL_STORAGE_KEY)).toBe(null);
  const read = listings;
  await banner.getByRole('button', { name: 'Check again' }).click();
  for (let tries = 0; tries < 50 && listings === read; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(listings > read, 'Check again reads the channels again');
});

test('alerts: a complete whose answer is lost before the gateway saved the channel says it may still be creating it, and the channel shows once saved with no reload or Check again', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const origin = new URL(base).origin;
  const added = addedSlackChannel();
  let lost = false;
  let saved = false;
  let listingsSinceLost = 0;
  /** A read of the channels waits for this while it is set, so one under way can be seen. */
  let hold = null;
  const slack = await serveAddToSlack(page, {
    back: (state) => `code=1234567890.1234567890.stillsaving&state=${state}`,
    // The connection drops while Slack's exchange runs: the page hears at once,
    // and the gateway, which goes on without it, saves the channel only later.
    complete: (route) => {
      lost = true;
      return route.abort('connectionreset');
    },
  });
  await page.route(`${origin}/control/v1/alert-channels`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (hold !== null) await hold;
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, data: saved ? [...json.data, added] : json.data } });
    if (lost) listingsSinceLost += 1;
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create Slack connection' }).getByRole('button', { name: 'Continue in Slack' }).click();
  const banner = page.getByRole('alert').filter({ hasText: "The gateway's answer did not reach this page, so it cannot tell whether the connection was created." });
  await banner.getByText('The gateway may still be creating it', { exact: false }).waitFor();
  // The read made at once comes back without the channel: no sign it was never added, so nothing says so.
  for (let tries = 0; tries < 50 && listingsSinceLost === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(listingsSinceLost > 0, 'the channels are read again once the answer is lost');
  const card = page.getByRole('region', { name: 'finance-alerts' });
  await expect(card, 'not saved yet').toHaveCount(0);
  await banner.getByText('If it is still not there after that', { exact: false }).waitFor();
  await banner.getByText('Do not choose Create Slack connection again before that', { exact: false }).waitFor();
  await banner.getByText('Connections last read at', { exact: false }).waitFor();
  // The gateway commits now. The page's own reads on a timer find the channel.
  saved = true;
  await card.getByText('Posts to #finance-alerts in Acme').waitFor({ timeout: 20_000 });
  // Check again shows its read while it is under way, and that it landed.
  let release;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const before = listingsSinceLost;
  await banner.getByRole('button', { name: 'Check again' }).click();
  const checking = banner.getByRole('button', { name: 'Checking…' });
  await checking.waitFor();
  await expect(checking, 'one read at a time').toBeDisabled();
  hold = null;
  release();
  await banner.getByRole('button', { name: 'Check again' }).waitFor();
  for (let tries = 0; tries < 50 && listingsSinceLost === before; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(listingsSinceLost > before, 'Check again read the channels');
  await banner.getByText('Connections last read at', { exact: false }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['installs', 'installs/complete'], 'the round trip is used up, so nothing is let go or sent again');
});

test('alerts: a start refused because the Slack app went reads the settings again, so the drawer goes back to connecting a Slack app', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = connectedSlackApp();
  const slack = await serveAddToSlack(page, {
    back: () => '',
    app: () => app,
    // Disconnected on another replica since the page read the settings.
    start: async (route) => {
      app = null;
      await route.fulfill({ status: 409, json: { error: { message: 'no Slack app is connected; connect one under Slack app, then choose Add to Slack again', type: 'invalid_request_error', code: 'slack_app_not_connected' } } });
      return true;
    },
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  const create = page.getByRole('button', { name: 'Create Slack connection', exact: true });
  await create.click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  await drawer.getByText('No Slack app is connected any more, so nothing was created. Connect one to continue.').waitFor();
  // The drawer, still open, asks for a Slack app's credentials too, which Continue in Slack waits for.
  const connectStep = async () => {
    const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
    await group.getByLabel('Client ID').waitFor();
    await group.getByLabel('Client Secret').waitFor();
    await expect(drawer.getByRole('radio', { name: 'Slack app', exact: true })).toBeChecked();
    await drawer.getByText('Paste the Client ID and Client Secret.', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: 'Continue in Slack', disabled: true }).waitFor();
  };
  await connectStep();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  // Opened again, it asks for them from the start.
  await create.click();
  await connectStep();
  assert.deepEqual(slackRoutes(slack.sent), ['installs']);
});

test('alerts: Reconnect picks a channel\'s Slack channel again, a refusal shown in its own words, and Delete links to the webhook it leaves in Slack', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const added = addedSlackChannel();
  let refused = false;
  const slack = await serveAddToSlack(page, {
    // The person cancels in Slack.
    back: (state) => `error=access_denied&state=${state}`,
    // The first start is refused as the gateway refuses a channel on Slack for government.
    start: async (route) => {
      if (refused) return false;
      refused = true;
      const message = 'this channel posts to Slack for government, and Add to Slack here runs on commercial Slack; paste a new webhook URL instead';
      await route.fulfill({ status: 400, json: { error: { message, type: 'invalid_request_error', code: 'validation_failed', param: 'reconnect' } } });
      return true;
    },
  });
  await listChannel(page, added);
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  const card = page.getByRole('region', { name: 'finance-alerts' });
  await card.getByRole('button', { name: 'Reconnect' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Reconnect finance-alerts?' });
  await confirm.getByText('Choose the Slack channel again in Slack. The webhook this connection uses now stops being used here; it stays in your Slack app until you remove it there.').waitFor();
  await confirm.getByRole('button', { name: 'Continue in Slack' }).click();
  await confirm.getByRole('alert').filter({ hasText: 'This connection posts to Slack for government, and picking a Slack channel in Slack here uses commercial Slack, so paste a new webhook URL instead.' }).waitFor();
  // Again, to Slack and back: Alerts lets the round trip go, in a Reconnect's words.
  await confirm.getByRole('button', { name: 'Continue in Slack' }).click();
  await page.getByRole('alert').filter({ hasText: 'You cancelled in Slack. Nothing changed.' }).waitFor();
  await expectSlackRoutes(slack, ['installs', 'installs', 'installs/cancel']);
  assert.deepEqual(
    slack.sent.slice(0, 2).map(({ body }) => body),
    [{ reconnect: { channelId: added.id } }, { reconnect: { channelId: added.id } }],
  );
  assert.deepEqual(slack.sent[2].body, { state: slack.round.state, completionKey: slack.round.completionKey });
  await card.getByRole('button', { name: 'Delete' }).click();
  const remove = page.getByRole('alertdialog', { name: 'Delete finance-alerts?' });
  await remove.getByText('The webhook stays in your Slack app until you remove it there.', { exact: false }).waitFor();
  await expect.poll(() => remove.getByRole('link', { name: 'Manage in Slack ↗' }).getAttribute('href')).toBe(added.slack.manageUrl);
  await remove.getByRole('button', { name: 'Cancel' }).click();
  await remove.waitFor({ state: 'detached' });
});

test('alerts: an alert\'s delivery to a webhook Slack no longer accepts says Reconnect mends it, in the inbox too, where the page runs Add to Slack', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  const added = addedSlackChannel();
  const now = new Date().toISOString();
  const alertId = 'alr_01J9ZX0000000000000000BRW1';
  await serveAddToSlack(page, { back: () => '' });
  await listChannel(page, added);
  await page.route(
    (url) => url.pathname === '/control/v1/alerts',
    (route) =>
      route.fulfill({
        json: {
          object: 'list',
          data: [
            {
              object: 'spend_alert',
              id: alertId,
              createdAt: now,
              observedAt: now,
              read: true,
              threshold: 100,
              crossed: [100],
              percent: 100,
              exhausted: true,
              spent: { amount: '10.00', currency: 'USD' },
              period: { start: null, end: null },
              budget: { id: 'bud_01J9ZX0000000000000000BRW1', window: 'total', target: { kind: 'org' }, appliesVia: 'explicit', limit: { amount: '10.00', currency: 'USD' }, thresholds: [100], exists: true },
              affected: { kind: 'org', id: 'org', name: null, workspace: null },
              links: { spend: null, fallback: null },
            },
          ],
          nextCursor: null,
        },
      }),
  );
  await page.route(
    (url) => url.pathname === `/control/v1/alerts/${alertId}/deliveries`,
    (route) =>
      route.fulfill({
        json: {
          object: 'list',
          data: [
            {
              object: 'alert_delivery',
              id: 'dlv_01J9ZX0000000000000000BRW1',
              alertId,
              channelId: added.id,
              channelKind: 'slack',
              recipient: { kind: 'endpoint' },
              status: 'failed',
              attempts: 3,
              maxAttempts: 3,
              lastError: 'http_gone',
              lastStatus: '4xx',
              createdAt: now,
              updatedAt: now,
              nextAttemptAt: null,
              finishedAt: now,
            },
          ],
          nextCursor: null,
        },
      }),
  );
  await page.goto(`${base}/alerts/`);
  await page.getByRole('cell', { name: 'Used up' }).click();
  const deliveries = page.getByRole('dialog').getByRole('table', { name: 'Deliveries of this alert' });
  await deliveries.getByRole('columnheader', { name: 'Connection', exact: true }).waitFor();
  await deliveries.getByRole('cell', { name: 'finance-alerts' }).waitFor();
  await deliveries.getByText('choose Reconnect to pick its Slack channel again', { exact: false }).waitFor();
});

/**
 * Answers `/alert-slack/app` as the gateway does, through `answer`, noting
 * what each request was sent in `slack.sent`, with its `If-None-Match`, and
 * handing `answer` that note.
 */
async function answerSlackApp(page, slack, answer) {
  const origin = new URL(base).origin;
  await page.route((url) => url.origin === origin && url.pathname === '/control/v1/alert-slack/app', async (route) => {
    const request = route.request();
    const sent = { method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON(), ifNoneMatch: (await request.allHeaders())['if-none-match'] ?? null };
    slack.sent.push(sent);
    return answer(route, sent);
  });
}

/** A Client Secret of the shape Slack issues; no Slack ever sees it. */
const SLACK_CLIENT_SECRET = 'browserTestSecret0123456789';

/** Types the Slack app's credentials into the fields `form` holds. */
async function fillSlackCredentials(form) {
  await form.getByLabel('Client ID').fill(SLACK_CLIENT_ID);
  await form.getByLabel('Client Secret').fill(SLACK_CLIENT_SECRET);
}

test('alerts: the first Create Slack connection takes a Slack app\'s credentials, and one Continue in Slack connects it, then opens Slack, where the Slack channel is picked once', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = null;
  const view = connectedSlackApp();
  let secretAtStart = null;
  const slack = await serveAddToSlack(page, {
    // The person cancels in Slack, so there is nothing to finish.
    back: (state) => `error=access_denied&state=${state}`,
    app: () => app,
    // Start arrives once the app is connected, the page's last moment before Slack.
    start: async () => {
      secretAtStart = (await page.content()).includes(SLACK_CLIENT_SECRET);
      return false;
    },
  });
  let puts = 0;
  await answerSlackApp(page, slack, (route) => {
    puts += 1;
    // The first is refused, as a gateway that cannot reach its access store refuses it.
    if (puts === 1) return route.fulfill({ status: 503, json: { error: { message: 'the access store could not be read or written', type: 'server_error', code: 'access_store_unavailable' } } });
    app = view;
    return route.fulfill({ json: { object: 'alert_slack_app', ...view } });
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('heading', { name: 'Connections', exact: true }).waitFor();
  await expect(page.getByRole('region', { name: 'Slack app' }), 'nothing to show before an app is connected').toHaveCount(0);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  await expect(drawer.getByRole('radio', { name: 'Slack app', exact: true })).toBeChecked();
  // No step of its own: the app's credentials are a group under the connection's own fields.
  const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
  await expect(group.getByRole('link', { name: 'Create the Slack app ↗' })).toHaveAttribute('href', new RegExp(`^${literally(SLACK_CREATE_APP_PREFIX)}`));
  await group.getByText(slack.redirectUrl, { exact: true }).waitFor();
  await group.getByRole('button', { name: 'Copy', exact: true }).waitFor();
  const secret = group.getByLabel('Client Secret');
  await expect(secret).toHaveAttribute('type', 'password');
  await expect(secret).toHaveAttribute('autocomplete', 'off');
  await expect(drawer.getByText(/curl/i)).toHaveCount(0);
  const continueInSlack = drawer.getByRole('button', { name: 'Continue in Slack' });
  await drawer.getByText('Paste the Client ID and Client Secret.', { exact: true }).waitFor();
  await expect(continueInSlack).toBeDisabled();
  // The webhook URL's way drops what was typed for the app's, and the app's way what was pasted.
  await group.getByLabel('Client ID').fill(SLACK_CLIENT_ID);
  await drawer.getByRole('radio', { name: 'Webhook URL', exact: true }).check();
  await expect(group).toHaveCount(0);
  await drawer.getByLabel('Slack webhook URL').fill('https://hooks.slack.com/services/T000/B000/SwitchedUrl');
  await drawer.getByRole('radio', { name: 'Slack app', exact: true }).check();
  await expect(group.getByLabel('Client ID')).toHaveValue('');
  await drawer.getByRole('radio', { name: 'Webhook URL', exact: true }).check();
  await expect(drawer.getByLabel('Slack webhook URL')).toHaveValue('');
  await drawer.getByRole('radio', { name: 'Slack app', exact: true }).check();
  await fillSlackCredentials(group);
  // Refused: said in the drawer, which keeps the credentials, and Slack is not opened.
  await continueInSlack.click();
  await drawer.getByRole('alert').filter({ hasText: 'The gateway could not reach its access store. Try again in a moment.' }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['app']);
  await expect(group.getByLabel('Client ID')).toHaveValue(SLACK_CLIENT_ID);
  await shot(page, 'um-13-connect-slack-app');
  // Again: connected, then Slack is opened with what the drawer chose, and sends the tab back.
  await continueInSlack.click();
  await page.getByRole('alert').filter({ hasText: 'You cancelled in Slack. Nothing was created.' }).waitFor();
  await expectSlackRoutes(slack, ['app', 'app', 'installs', 'installs/cancel']);
  // Connected only where no app is, so it never replaces one another administrator just connected.
  const credentials = { clientId: SLACK_CLIENT_ID, clientSecret: SLACK_CLIENT_SECRET };
  assert.deepEqual(slack.sent.slice(0, 2).map(({ method, body, ifNoneMatch }) => [method, body, ifNoneMatch]), [
    ['PUT', credentials, '*'],
    ['PUT', credentials, '*'],
  ]);
  assert.deepEqual(slack.sent[2].body, { enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } }, 'start takes the connection\'s settings, and no credentials');
  assert.equal(secretAtStart, false, 'the Client Secret is not on the page');
  await expect.poll(async () => !(await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + location.href)).includes(SLACK_CLIENT_SECRET), 'nor in the tab or its address').toBeTruthy();
});

test('alerts: a Slack app another administrator connected first is the one Continue in Slack goes on with, once it is chosen again', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = null;
  const slack = await serveAddToSlack(page, { back: (state) => `error=access_denied&state=${state}`, app: () => app });
  await answerSlackApp(page, slack, (route) => {
    // Connected by someone else between this page's read of the settings and the PUT.
    app = connectedSlackApp();
    const message = 'a Slack app is already connected; disconnect it before connecting another, or replace its credentials';
    return route.fulfill({ status: 409, json: { error: { message, type: 'invalid_request_error', code: 'slack_app_already_connected' } } });
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
  await fillSlackCredentials(group);
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  // Said in the drawer, which goes on with that app, but does not open Slack with one the person did not choose.
  await drawer.getByRole('status').filter({ hasText: 'A Slack app is already connected, so this gateway uses it.' }).waitFor();
  await group.waitFor({ state: 'detached' });
  await drawer.getByRole('button', { name: 'Continue in Slack', disabled: false }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['app']);
  assert.equal(slack.sent[0].ifNoneMatch, '*');
  // Chosen again, it opens Slack, and sends no credentials.
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  await page.getByRole('alert').filter({ hasText: 'You cancelled in Slack. Nothing was created.' }).waitFor();
  await expectSlackRoutes(slack, ['app', 'installs', 'installs/cancel']);
});

test('alerts: the Slack app card replaces the credentials and disconnects the app, then, with Slack connections left, connects another from its credentials alone', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = connectedSlackApp();
  const slack = await serveAddToSlack(page, { back: () => '', app: () => app });
  await listChannel(page, addedSlackChannel());
  await answerSlackApp(page, slack, (route, { method }) => {
    if (method === 'DELETE') {
      app = null;
      return route.fulfill({ status: 204, body: '' });
    }
    app ??= connectedSlackApp();
    return route.fulfill({ json: { object: 'alert_slack_app', ...app } });
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  const card = page.getByRole('region', { name: 'Slack app' });
  await card.getByText('Not used yet', { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Replace credentials' }).click();
  await fillSlackCredentials(card);
  await card.getByRole('button', { name: 'Save credentials' }).click();
  await card.getByRole('status').filter({ hasText: 'Saved. Slack checks them the next time a Slack connection is created or reconnected.' }).waitFor();
  await card.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByRole('alertdialog', { name: 'Disconnect the Slack app?' }).getByRole('button', { name: 'Disconnect' }).click();
  // Said under Settings, where focus goes, since the card can go with the app; briefly, since the card stays and says the rest.
  await page.getByRole('status').filter({ hasText: /^Slack app disconnected\.$/ }).waitFor();
  await page.waitForFunction((element) => element === document.activeElement, await page.getByRole('heading', { name: 'Settings', exact: true }).elementHandle());
  // A Slack connection remains to reconnect, so the card stays, offering to connect another.
  await card.getByText('Not connected', { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Connect a Slack app' }).click();
  const drawer = page.getByRole('dialog', { name: 'Connect a Slack app' });
  // Its credentials alone: no way to choose, and no webhook URL.
  await drawer.getByRole('link', { name: 'Create the Slack app ↗' }).waitFor();
  await expect(drawer.getByRole('radio')).toHaveCount(0);
  await expect(drawer.getByLabel('Slack webhook URL')).toHaveCount(0);
  const connect = drawer.getByRole('button', { name: 'Connect', exact: true });
  await drawer.getByText('Paste the Client ID and Client Secret.', { exact: true }).waitFor();
  await expect(connect).toBeDisabled();
  await fillSlackCredentials(drawer);
  await connect.click();
  await drawer.waitFor({ state: 'detached' });
  await page.getByRole('status').filter({ hasText: 'Slack app connected. Choose Reconnect on a Slack connection, or Create Slack connection, to use it.' }).waitFor();
  await card.getByText('Not used yet', { exact: true }).waitFor();
  // Replaced over the app there was; connected only where none is.
  const credentials = { clientId: SLACK_CLIENT_ID, clientSecret: SLACK_CLIENT_SECRET };
  assert.deepEqual(slack.sent.map(({ method, body, ifNoneMatch }) => [method, body, ifNoneMatch]), [
    ['PUT', credentials, null],
    ['DELETE', null, null],
    ['PUT', credentials, '*'],
  ]);
  assert.ok(!(await page.content()).includes(SLACK_CLIENT_SECRET), 'the Client Secret is not on the page');
});

test('alerts: a Slack app connected by Continue in Slack is the drawer\'s though the settings read next have not caught up, a refused start included, and the tab reads them until they do', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = null;
  // Reads of the settings another replica answers before it has read the commit.
  let behind = 0;
  const view = connectedSlackApp();
  const slack = await serveAddToSlack(page, {
    back: () => '',
    app: () => (behind > 0 ? ((behind -= 1), null) : app),
    // Refused once the app is connected, as start is once another administrator filled the last slot.
    start: async (route) => {
      await route.fulfill({ status: 400, json: { error: { message: 'an install has at most 10 alert channels; remove one first', type: 'invalid_request_error', code: 'validation_failed', param: 'kind' } } });
      return true;
    },
  });
  await answerSlackApp(page, slack, (route) => {
    app = view;
    behind = 2;
    return route.fulfill({ json: { object: 'alert_slack_app', ...view } });
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
  await fillSlackCredentials(group);
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  await drawer.getByRole('alert').filter({ hasText: 'This gateway already has 10 connections, the most it keeps, so no connection was created. Delete one to create another.' }).waitFor();
  assert.deepEqual(slackRoutes(slack.sent), ['app', 'installs']);
  // Whatever the settings say, the drawer goes on with the app it connected, asking for no credentials again.
  await expect(group).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Continue in Slack', disabled: false }).waitFor();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  // Read again a few seconds later, the settings show the app, and the card names it.
  await page.getByRole('region', { name: 'Slack app' }).getByText('Not used yet', { exact: true }).waitFor({ timeout: 15_000 });
});

test('alerts: connecting whose answer never arrives says so and opens nothing, and once the settings show the app the next Continue in Slack goes on with it', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = null;
  let behind = 0;
  const view = connectedSlackApp();
  const slack = await serveAddToSlack(page, { back: (state) => `error=access_denied&state=${state}`, app: () => (behind > 0 ? ((behind -= 1), null) : app) });
  await answerSlackApp(page, slack, (route) => {
    // The gateway connects the app, and its answer is lost on the way back.
    app = view;
    behind = 1;
    return route.abort('connectionreset');
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
  await fillSlackCredentials(group);
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  await drawer.getByRole('alert').filter({ hasText: "The gateway's answer did not reach this page, so it cannot tell whether the Slack app was connected." }).waitFor();
  // The settings read again a moment later show the app, so the drawer asks for no credentials, and says so in place of what it could not tell; nothing opened Slack meanwhile.
  await group.waitFor({ state: 'detached', timeout: 15_000 });
  await drawer.getByRole('status').filter({ hasText: 'A Slack app is connected now. Choose Continue in Slack to pick the Slack channel.' }).waitFor();
  await expect(drawer.getByRole('alert').filter({ hasText: 'cannot tell whether the Slack app was connected' })).toHaveCount(0);
  assert.deepEqual(slackRoutes(slack.sent), ['app']);
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  await page.getByRole('alert').filter({ hasText: 'You cancelled in Slack. Nothing was created.' }).waitFor();
  await expectSlackRoutes(slack, ['app', 'installs', 'installs/cancel']);
});

test('alerts: a start that finds no Slack app right after Continue in Slack connected one is asked once more, then the drawer asks for an app again', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);
  let app = null;
  const view = connectedSlackApp();
  const slack = await serveAddToSlack(page, {
    back: () => '',
    app: () => app,
    // Disconnected by another administrator as soon as it was connected, so each start finds none.
    start: async (route) => {
      app = null;
      await route.fulfill({ status: 409, json: { error: { message: 'no Slack app is connected; connect one under Slack app, then choose Add to Slack again', type: 'invalid_request_error', code: 'slack_app_not_connected' } } });
      return true;
    },
  });
  await answerSlackApp(page, slack, (route) => {
    app = view;
    return route.fulfill({ json: { object: 'alert_slack_app', ...view } });
  });
  await page.goto(`${base}${SLACK_INSTALL_RETURN_PATH}`);
  await page.getByRole('button', { name: 'Create Slack connection', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Create Slack connection' });
  const group = drawer.getByRole('group', { name: 'Connect a Slack app' });
  await fillSlackCredentials(group);
  await drawer.getByRole('button', { name: 'Continue in Slack' }).click();
  // A replica may not have read the app yet, so start is asked once more a moment later; still none, the drawer says so and asks for one.
  await drawer.getByRole('alert').filter({ hasText: 'No Slack app is connected any more, so nothing was created. Connect one to continue.' }).waitFor({ timeout: 15_000 });
  assert.deepEqual(slackRoutes(slack.sent), ['app', 'installs', 'installs']);
  await group.getByLabel('Client ID').waitFor();
  await expect(group.getByLabel('Client ID'), 'the credentials sent went with the app').toHaveValue('');
  await drawer.getByRole('button', { name: 'Continue in Slack', disabled: true }).waitFor();
});
