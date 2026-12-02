// The Alerts page's rules without a browser: what each spend-alert route is
// sent and how its reply is read (tolerantly, and never following a link
// off this dashboard or to anywhere on Slack but its Create New App form and
// its app pages),
// who administers delivery and whose badge polls, what the badge says, the
// words an alert and a delivery read as (none a solo install may not read),
// how Mark all read goes on from call to call,
// and the body a channel edit or the Slack app's credentials send.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RequestSpec } from '../client.js';
import {
  SLACK_APPS_URL,
  SLACK_AUTHORIZE_URL,
  SLACK_INSTALL_FAILURE_REASONS,
  SLACK_INSTALL_LANDING_OUTCOMES,
  SLACK_INSTALL_SETTINGS_REASONS,
  SLACK_INSTALL_TTL_MS,
  SLACK_INSTALL_UNAVAILABLE_REASONS,
} from '../alert-slack-install-codes.js';
import type { AlertChannelPersonView, AlertDeliveryStatus, AlertView, MeView } from './shared-dto.js';
import { PASSIVE_HEADER, passiveRead } from '../client-kit.js';
import {
  DELIVERY_RECHECK_MS,
  MARK_ALL_READ_CALLS,
  NO_CHANNEL_TESTS,
  SLACK_APP_ALREADY_CONNECTED_WORDS,
  SLACK_APP_CONNECT_FOUND_WORDS,
  SLACK_APP_CONNECT_UNKNOWN_WORDS,
  SLACK_APP_RECHECK_DELAYS_MS,
  SLACK_INSTALL_COPY,
  SLACK_INSTALL_PAGE_REFUSALS,
  SLACK_INSTALL_PURPOSES,
  SLACK_SETUP_STATES,
  SLACK_WEBHOOK_STAYS_WORDS,
  alertBudgetWords,
  alertLink,
  alertTabs,
  alertsRequests,
  badgeLabel,
  badgeText,
  channelAddedWords,
  channelDestinationWords,
  channelDraft,
  channelDraftProblems,
  channelFilterWords,
  channelPatchBody,
  channelSaveEnded,
  channelSavesSeen,
  channelTestLanded,
  channelTestShown,
  dashboardPath,
  deliveriesRecheckIn,
  deliveryOffersReconnect,
  deliveryTone,
  deliveryWords,
  inboxOffersNext,
  inboxStepBack,
  isAlertAdmin,
  isSlackAuthorizeUrl,
  markAllAlertsRead,
  markAllReadNotice,
  minThresholdChoices,
  minThresholdWords,
  parseAlert,
  parseAlertChannel,
  parseAlertChannelTest,
  parseAlertDeliveryList,
  parseAlertSettings,
  peopleChoices,
  peopleRequest,
  personChoice,
  rememberPeople,
  senderWords,
  slackAppBody,
  slackAppChangeWords,
  slackAppProblems,
  slackInstallEntryAfterReturn,
  slackInstallExpiredWords,
  slackInstallFinishedWords,
  slackInstallLandingWords,
  slackInstallOutcomeUnknown,
  slackInstallPageWords,
  slackInstallPurpose,
  slackInstallRefusalWords,
  slackInstallSettingsStale,
  slackInstallStartBody,
  slackInstallStartUsable,
  slackInstallUnavailableWords,
  slackInstallUnknownWords,
  slackPublicOrigin,
  slackReconnectWords,
  slackSetupState,
  smtpTlsWords,
  type SlackInstallEntry,
  type SlackInstallRefusal,
  thresholdTone,
  needsPriceOf,
  unreadAfterFailure,
  watchesUnpriced,
} from './alerts.js';

const WS = 'ws_01J9ZX0000000000000000SUP1';
const KEY = 'key_01J9ZX0000000000000000CI01';
const CHANNEL = 'ach_01J9ZX0000000000000000CH01';

/** An alert as `GET /control/v1/alerts` answers with it. */
function alertJson(overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    object: 'spend_alert',
    id: 'alr_01J9ZX0000000000000000AL01',
    createdAt: '2026-10-14T09:30:00.000Z',
    observedAt: '2026-10-14T09:29:58.000Z',
    read: false,
    threshold: 90,
    crossed: [75, 90],
    percent: 91,
    exhausted: false,
    spent: { amount: '9.10', currency: 'USD' },
    period: { start: '2026-10-01T00:00:00.000Z', end: '2026-11-01T00:00:00.000Z' },
    budget: { id: 'bud_01J9ZX0000000000000000BU01', window: 'month', target: { kind: 'key', id: KEY }, appliesVia: 'explicit', limit: { amount: '10.00', currency: 'USD' }, thresholds: [50, 75, 90, 100], exists: true },
    affected: { kind: 'key', id: KEY, name: 'ci-bot', workspace: { id: WS, name: 'Support' } },
    links: { spend: `/spend/?ws=${WS}&month=2026-10&by=model&spendKey=${KEY}`, fallback: null },
    ...overrides,
  };
}

function alert(overrides: Readonly<Record<string, unknown>> = {}): AlertView {
  return parseAlert(alertJson(overrides));
}

function channelJson(overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    object: 'alert_channel',
    id: CHANNEL,
    kind: 'email',
    name: 'Finance',
    enabled: true,
    filter: { minThreshold: 75, workspaceIds: null, perKeyDefaults: false },
    email: {
      people: [{ id: 'usr_01J9ZX0000000000000000ADA1', displayName: 'Ada', email: 'ada@example.com', emailVerified: true, status: 'active' }],
      addresses: ['finance@example.com'],
    },
    destinationSetBy: { kind: 'user', id: 'usr_01J9ZX0000000000000000ADA1', displayName: 'Ada', current: true },
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

const SLACK_JSON = channelJson({ kind: 'slack', name: 'Ops in Slack', email: null });

/** A well-formed Slack incoming-webhook URL, as Slack gives one. */
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXX';

function me(kind: MeView['kind'], permissions: readonly string[], installPermissions: readonly string[] = permissions): Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> {
  return { kind, permissions, installPermissions };
}

const ADMIN = ['settings.manage', 'spend.read', 'budgets.read'];
const STATUSES: readonly AlertDeliveryStatus[] = ['pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled'];

describe('request builders', () => {



  it('connects, replaces and disconnects the Slack app from a session alone, never offered as a script', () => {
    const put = alertsRequests.setSlackApp(slackAppBody(' 1234567890.1234567890 ', ' secret '));
    assert.deepEqual([put.method, put.url, JSON.parse(put.body!), put.sessionOnly], ['PUT', '/control/v1/alert-slack/app', { clientId: '1234567890.1234567890', clientSecret: 'secret' }, true]);
    assert.equal(put.headers['if-none-match'], undefined, 'replacing credentials goes over the app there is');
    // Connecting asks for no app to be there, so it never replaces one another administrator just connected.
    const connect = alertsRequests.connectSlackApp(slackAppBody('1234567890.1234567890', 'secret'));
    assert.deepEqual([connect.method, connect.url, JSON.parse(connect.body!), connect.headers, connect.sessionOnly], [
      'PUT',
      '/control/v1/alert-slack/app',
      { clientId: '1234567890.1234567890', clientSecret: 'secret' },
      { ...put.headers, 'if-none-match': '*' },
      true,
    ]);
    const remove = alertsRequests.removeSlackApp();
    assert.deepEqual([remove.method, remove.url, remove.body, remove.sessionOnly], ['DELETE', '/control/v1/alert-slack/app', undefined, true]);
  });

  it('starts, finishes and cancels Add to Slack from a session alone, the round trip\'s values only in bodies', () => {
    const round = { state: 's'.repeat(43), completionKey: 'k'.repeat(43) };
    for (const [spec, url, body] of [
      [alertsRequests.startSlackInstall({ name: 'Finance', enabled: true }), '/control/v1/alert-slack/installs', { name: 'Finance', enabled: true }],
      [alertsRequests.startSlackInstall({ reconnect: { channelId: CHANNEL } }), '/control/v1/alert-slack/installs', { reconnect: { channelId: CHANNEL } }],
      [alertsRequests.completeSlackInstall({ ...round, code: 'c.1' }), '/control/v1/alert-slack/installs/complete', { ...round, code: 'c.1' }],
      [alertsRequests.cancelSlackInstall(round), '/control/v1/alert-slack/installs/cancel', round],
    ] as const) {
      assert.deepEqual([spec.method, spec.url, JSON.parse(spec.body!), spec.sessionOnly], ['POST', url, body, true]);
    }
  });
});

describe('replies', () => {


  it('follows only paths on this dashboard, never a link to another origin', () => {
    assert.equal(dashboardPath('/spend/?ws=all'), '/spend/?ws=all');
    for (const unsafe of ['https://evil.example/', '//evil.example/', '/\\evil.example', 'javascript:alert(1)', 'workspaces/', '/a\nb', 7, null]) {
      assert.equal(dashboardPath(unsafe), null, String(unsafe));
    }
    const parsed = alert({ links: { spend: 'https://evil.example/', fallback: '/workspaces/' } });
    assert.deepEqual(parsed.links, { spend: null, fallback: '/workspaces/' });
  });


  it('reads the Slack app settings, following only links to Slack\'s Create New App form', () => {
    const create = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D';
    const app = { clientId: '1234567890.1234567890', redirectUrl: 'https://gw.example.com/alerts/slack/', redirectCurrent: false, connectedBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: false }, updatedAt: '2026-10-17T12:00:00.000Z', clientSecret: 'never read' };
    const read = parseAlertSettings({ slack: { install: { available: true }, redirectUrl: 'https://gw.example.com/alerts/slack/', createAppUrl: create, createWebhookAppUrl: create, app } }).slack;
    assert.deepEqual(read, {
      install: { available: true },
      redirectUrl: 'https://gw.example.com/alerts/slack/',
      createAppUrl: create,
      createWebhookAppUrl: create,
      app: { clientId: '1234567890.1234567890', redirectUrl: 'https://gw.example.com/alerts/slack/', redirectCurrent: false, connectedBy: { kind: 'user', id: 'usr_1', displayName: 'Ada', current: false }, updatedAt: '2026-10-17T12:00:00.000Z', seenAs: null },
    });
    const seen = parseAlertSettings({ slack: { app: { ...app, seenAs: { appId: 'A0CANARYAPP', teamName: 'Acme', teamId: 'T0' } } } }).slack.app?.seenAs;
    assert.deepEqual(seen, { appId: 'A0CANARYAPP', teamName: 'Acme' });
    for (const reason of SLACK_INSTALL_SETTINGS_REASONS) {
      assert.deepEqual(parseAlertSettings({ slack: { install: { available: false, reason } } }).slack.install, { available: false, reason });
    }
    // Available only when the gateway says so; a reason this build does not know is one an administrator can act on here.
    assert.deepEqual(parseAlertSettings({ slack: { install: { available: 'yes', reason: 'later' } } }).slack.install, { available: false, reason: 'app_not_connected' });
    for (const unsafe of ['javascript:alert(1)', 'https://evil.example/apps?new_app=1&manifest_json=', 'https://api.slack.com/apps', 7]) {
      const slack = parseAlertSettings({ slack: { createAppUrl: unsafe, createWebhookAppUrl: unsafe } }).slack;
      assert.deepEqual([slack.createAppUrl, slack.createWebhookAppUrl], [null, 'https://api.slack.com/apps'], String(unsafe));
    }
    // A replica that says nothing of Slack offers Slack's own list of apps, no app, and no Add to Slack.
    assert.deepEqual(parseAlertSettings({}).slack, { install: { available: false, reason: 'app_not_connected' }, redirectUrl: null, createAppUrl: null, createWebhookAppUrl: 'https://api.slack.com/apps', app: null });
    assert.deepEqual(parseAlertSettings({ slack: { app: { clientId: '1.1' } } }).slack.app?.connectedBy.current, true, 'taken as current unless the gateway says otherwise');
    assert.equal(parseAlertSettings({ slack: { app: { clientId: '1.1' } } }).slack.app?.redirectCurrent, true);
  });


  it('reads where an Add to Slack channel posts, following a Manage link only to Slack\'s own app pages', () => {
    const manageUrl = `${SLACK_APPS_URL}/A0CANARYAPP/incoming-webhooks`;
    const added = parseAlertChannel({ ...SLACK_JSON, slack: { channelName: 'finance-alerts', teamName: 'Acme', manageUrl, currentApp: false, channelId: 'C0' } });
    assert.deepEqual(added.slack, { channelName: 'finance-alerts', teamName: 'Acme', manageUrl, currentApp: false });
    for (const unsafe of ['https://evil.example/apps/A0', 'https://api.slack.com/appsX', 'javascript:alert(1)', 7]) {
      assert.equal(parseAlertChannel({ ...SLACK_JSON, slack: { channelName: 'x', manageUrl: unsafe } }).slack?.manageUrl, SLACK_APPS_URL, String(unsafe));
    }
    assert.deepEqual(parseAlertChannel({ ...SLACK_JSON, slack: { channelName: 'x' } }).slack, { channelName: 'x', teamName: null, manageUrl: SLACK_APPS_URL, currentApp: true }, 'taken as the connected app\'s unless the gateway says otherwise');
  });


  it('reads deliveries and test results, and a later code without words of its own', () => {
    const page = parseAlertDeliveryList({
      object: 'list',
      data: [
        { object: 'alert_delivery', id: 'dlv_1', alertId: 'alr_1', channelId: CHANNEL, channelKind: 'slack', recipient: { kind: 'endpoint' }, status: 'pending', attempts: 2, maxAttempts: 10, lastError: 'unreachable', lastStatus: null, createdAt: '2026-10-14T09:30:00.000Z', updatedAt: '2026-10-14T09:31:00.000Z', nextAttemptAt: '2026-10-14T09:33:00.000Z', finishedAt: null },
        { id: 'dlv_2', recipient: { kind: 'address', address: null }, status: 'failed', lastError: 'a_code_from_later' },
      ],
      nextCursor: 'n',
    });
    assert.equal(page.next, 'n');
    assert.equal(page.data[0]?.lastError, 'unreachable');
    assert.deepEqual([page.data[0]?.channelKind, page.data[0]?.recipient], ['slack', { kind: 'endpoint' }]);
    assert.deepEqual(page.data[1]?.recipient, { kind: 'address', address: null });
    assert.equal(page.data[1]?.lastError, null);
    const test = parseAlertChannelTest({ object: 'alert_channel_test', channelId: CHANNEL, channel: channelJson(), results: [{ recipient: { kind: 'user', id: 'usr_1', displayName: 'Ada' }, outcome: 'sent', error: null, status: '2xx' }] });
    assert.deepEqual(test.results[0], { recipient: { kind: 'user', id: 'usr_1', displayName: 'Ada' }, outcome: 'sent', error: null, status: '2xx' });
  });
});

describe('who sees what', () => {
  it('lets a person or the master key holding settings, all spend and every budget administer delivery, never an admin key', () => {
    assert.equal(isAlertAdmin(me('master', [])), true);
    assert.equal(isAlertAdmin(me('user', ADMIN)), true);
    assert.equal(isAlertAdmin(me('management_key', ADMIN)), false);
    // Held in one workspace only, as a workspace admin's budgets.read is, is not enough.
    assert.equal(isAlertAdmin(me('user', ADMIN, ['settings.manage', 'spend.read'])), false);
    assert.equal(isAlertAdmin(me('user', ['spend.read', 'budgets.read'])), false);
    assert.equal(isAlertAdmin(null), false);
    assert.deepEqual(alertTabs(me('user', ADMIN)), ['inbox', 'delivery']);
    assert.deepEqual(alertTabs(me('user', ['budgets.read'])), ['inbox']);
    assert.deepEqual(alertTabs(null), ['inbox']);
  });

});

describe('the badge', () => {
  it('says nothing at zero, the count, 99+ past it, and a floor when the gateway stopped counting', () => {
    assert.equal(badgeText({ count: 0, capped: false }), null);
    assert.equal(badgeText({ count: 0, capped: true }), null);
    assert.equal(badgeText({ count: 7, capped: false }), '7');
    assert.equal(badgeText({ count: 12, capped: true }), '12+');
    assert.equal(badgeText({ count: 100, capped: true }), '99+');
    assert.equal(badgeLabel({ count: 1, capped: false }), '1 unread alert');
    assert.equal(badgeLabel({ count: 7, capped: false }), '7 unread alerts');
    assert.equal(badgeLabel({ count: 12, capped: true }), 'At least 12 unread alerts');
    assert.equal(badgeLabel({ count: 100, capped: true }), 'More than 99 unread alerts');
  });

  it('counts each model serving calls with no price until it has one, for a reader who can set one', () => {
    assert.equal(badgeText({ count: 0, capped: false }, 2), '2');
    assert.equal(badgeText({ count: 3, capped: false }, 1), '4');
    assert.equal(badgeText({ count: 12, capped: true }, 1), '13+');
    assert.equal(badgeLabel({ count: 0, capped: false }, 1), '1 model serving calls with no price');
    assert.equal(badgeLabel({ count: 2, capped: false }, 3), '2 unread alerts, 3 models serving calls with no price');
    const row = { provider: 'acme', model: 'beta-1', models: [], calls: 2, estimatedCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, firstSeenAt: null, lastSeenAt: null };
    const covered = { source: 'override', free: false };
    assert.deepEqual(needsPriceOf({ retentionDays: 400, data: [
      { ...row, price: null, uncoveredCalls: 2 },
      { ...row, model: 'alpha-1', price: covered, uncoveredCalls: 0 },
      // A price covers some of its calls, not all: it still needs one.
      { ...row, model: 'gamma-1', price: covered, uncoveredCalls: 1 },
    ] }).map((needs) => needs.model), ['beta-1', 'gamma-1']);
    assert.deepEqual(needsPriceOf(null), []);
    assert.equal(watchesUnpriced(me('user', ['pricing.manage'])), true);
    assert.equal(watchesUnpriced(me('user', ['pricing.manage'], [])), false, 'prices are install-wide');
    assert.equal(watchesUnpriced(me('user', ['pricing.read', 'budgets.read'])), false);
    assert.equal(watchesUnpriced(me('master', [])), true);
  });

  it('hides quietly where the route is missing or refused, and keeps its count through anything else', () => {
    const previous = { count: 4, capped: false };
    assert.deepEqual(unreadAfterFailure(previous, 404), { count: 0, capped: false });
    assert.deepEqual(unreadAfterFailure(previous, 403), { count: 0, capped: false });
    for (const status of [401, 429, 500, 503, null]) assert.equal(unreadAfterFailure(previous, status), previous);
  });
});

describe('inbox pages', () => {
  it('step back a page when one past the first comes back empty, so the inbox never says there is nothing while earlier pages hold alerts', () => {
    const cursors = [undefined, 'page-2', 'page-3'];
    assert.deepEqual(inboxStepBack(cursors, { data: [], next: null }), { cursors: [undefined, 'page-2'], deadEnd: 'page-3' });
    assert.equal(inboxStepBack(cursors, { data: [{}], next: null }), null, 'a page with alerts stays');
    assert.equal(inboxStepBack(cursors, { data: [], next: 'page-4' }), null, 'an empty page with a next page of its own stays, offering Next');
    assert.equal(inboxStepBack(cursors, null), null, 'nothing read for it yet');
    assert.equal(inboxStepBack([undefined], { data: [], next: null }), null, 'an empty first page is an empty inbox');
  });

  it('never offer Next again to a page that came back empty, so Next is never a control that only bounces back', () => {
    assert.equal(inboxOffersNext('page-3', 'page-3'), false);
    assert.equal(inboxOffersNext('page-4', 'page-3'), true, 'a page that moved on has a cursor of its own');
    assert.equal(inboxOffersNext('page-2', undefined), true);
    assert.equal(inboxOffersNext(null, undefined), false);
  });



});

describe('mark all read', () => {
  /** A gateway answering each call with the next of `replies` (an error is thrown), and the bodies it was sent. */
  function scripted(replies: readonly unknown[]): { readonly request: (spec: RequestSpec) => Promise<unknown>; readonly sent: readonly unknown[] } {
    const sent: unknown[] = [];
    const request = async (spec: RequestSpec): Promise<unknown> => {
      assert.deepEqual([spec.method, spec.url], ['POST', '/control/v1/alerts/read']);
      sent.push(JSON.parse(spec.body!));
      const reply = replies[sent.length - 1];
      assert.notEqual(reply, undefined, 'no call past the last reply');
      if (reply instanceof Error) throw reply;
      return reply;
    };
    return { request, sent };
  }

  it('goes on after each reply\'s cursor until the gateway says none remain, adding up what each call marked', async () => {
    const gateway = scripted([
      { object: 'alert_read', marked: 5000, more: true, nextCursor: 'c/1' },
      { object: 'alert_read', marked: 5000, more: true, nextCursor: 'c/2' },
      { object: 'alert_read', marked: 3, more: false },
    ]);
    assert.deepEqual(await markAllAlertsRead(gateway.request), { marked: 10_003, remain: false });
    assert.deepEqual(gateway.sent, [{ all: true }, { all: true, cursor: 'c/1' }, { all: true, cursor: 'c/2' }]);
    const once = scripted([{ object: 'alert_read', marked: 0, more: false }]);
    assert.deepEqual(await markAllAlertsRead(once.request), { marked: 0, remain: false });
  });





  it('keeps its last call for the newest when it goes on, and leaves where it got to in either part', async () => {
    const older = scripted(Array.from({ length: MARK_ALL_READ_CALLS }, (_, n) => ({ marked: 5000, more: true, nextCursor: `c/${n + 1}` })));
    const last = `c/${MARK_ALL_READ_CALLS - 1}`;
    assert.deepEqual(await markAllAlertsRead(older.request, 'c/0'), { marked: 5000 * (MARK_ALL_READ_CALLS - 1), remain: true, resume: last });
    assert.equal(older.sent.length, MARK_ALL_READ_CALLS - 1);
    const newer = scripted([
      ...Array.from({ length: MARK_ALL_READ_CALLS - 2 }, (_, n) => ({ marked: 5000, more: true, nextCursor: `c/${n + 1}` })),
      { marked: 7, more: false },
      { marked: 5000, more: true, nextCursor: 'n/1' },
    ]);
    assert.deepEqual(await markAllAlertsRead(newer.request, 'c/0'), { marked: 5000 * (MARK_ALL_READ_CALLS - 1) + 7, remain: true, resume: 'n/1' });
    assert.deepEqual(newer.sent.at(-1), { all: true }, 'its last call from the newest');
  });

  it('lets a failed call\'s error through, after the calls before it, having said where they got to', async () => {
    const reached: (string | undefined)[] = [];
    const failing = scripted([{ marked: 5000, more: true, nextCursor: 'c/1' }, new Error('Gateway unavailable')]);
    await assert.rejects(markAllAlertsRead(failing.request, 'c/0', (cursor) => reached.push(cursor)), /Gateway unavailable/);
    assert.deepEqual(failing.sent, [{ all: true, cursor: 'c/0' }, { all: true, cursor: 'c/1' }]);
    assert.deepEqual(reached, ['c/1']);
  });

  it('says something only when unread alerts may remain, and offers choosing it again only when that goes on', () => {
    assert.equal(markAllReadNotice({ marked: 12, remain: false }), null);
    assert.equal(markAllReadNotice({ marked: 0, remain: false }), null);
    assert.equal(markAllReadNotice({ marked: 100_000, remain: true, resume: 'c/19' }), 'Marked 100,000 alerts read, but unread alerts may remain. Choose Mark all read again to go on.');
    assert.equal(markAllReadNotice({ marked: 0, remain: true, resume: 'c/19' }), 'Unread alerts may remain. Choose Mark all read again to go on.');
    assert.equal(markAllReadNotice({ marked: 1, remain: true }), 'Marked 1 alert read, but unread alerts may remain that Mark all read could not reach.');
    assert.equal(markAllReadNotice({ marked: 0, remain: true }), 'Unread alerts may remain that Mark all read could not reach.');
  });
});

describe('a read repeated on its own', () => {
  it('asks the gateway not to count it as activity, and only a read can', () => {
    assert.deepEqual(passiveRead(alertsRequests.unreadCount()).headers, { [PASSIVE_HEADER]: '1' });
    const write = alertsRequests.markAllRead();
    assert.equal(passiveRead(write), write);
  });
});

describe('an alert in words', () => {

  it('says whose budget it was: its own, or the default every key gets', () => {
    assert.equal(alertBudgetWords(alert()), "The key's own monthly budget");
    assert.equal(alertBudgetWords(alert({ budget: { window: 'month', target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: WS } }, appliesVia: 'default' } })), 'The monthly budget every key in Support gets');
    assert.equal(alertBudgetWords(alert({ budget: { window: 'day', target: { kind: 'each', member: 'key' }, appliesVia: 'default' } })), 'The daily budget every key gets');
    assert.equal(alertBudgetWords(alert({ budget: { window: 'month', target: { kind: 'org' } } })), "The whole gateway's monthly budget");
  });



  it('warns below the limit, and reads as an error once a budget is used up', () => {
    assert.equal(thresholdTone(alert()), 'warn');
    assert.equal(thresholdTone(alert({ threshold: 100 })), 'err');
    assert.equal(thresholdTone(alert({ threshold: 90, exhausted: true })), 'err');
  });

  it('links to the spend when the reader may open it, else to the key or the workspace', () => {
    assert.deepEqual(alertLink(alert()), { href: `/spend/?ws=${WS}&month=2026-10&by=model&spendKey=${KEY}`, label: 'View spend' });
    assert.deepEqual(alertLink(alert({ links: { spend: null, fallback: `/api-keys/?ws=${WS}&key=${KEY}&type=inference` } })), { href: `/api-keys/?ws=${WS}&key=${KEY}&type=inference`, label: 'Open key' });
    assert.deepEqual(alertLink(alert({ links: { spend: null, fallback: `/settings/?ws=${WS}` } }))?.label, 'Open workspace');
    assert.deepEqual(alertLink(alert({ links: { spend: null, fallback: '/workspaces/' } }))?.label, 'Open workspaces');
    assert.deepEqual(alertLink(alert({ links: { spend: null, fallback: `/members/?ws=${WS}&user=usr_a&userTab=budget` } }))?.label, 'View budget', 'a person\'s budget, on their drawer');
    assert.equal(alertLink(alert({ links: { spend: null, fallback: null } })), null);
  });
});

describe('deliveries in words', () => {
  const delivery = { attempts: 0, maxAttempts: 10, lastError: null, lastStatus: null } as const;

  it('reads every state, waiting rather than queued', () => {
    assert.equal(deliveryWords({ ...delivery, status: 'pending' }), 'Waiting to send');
    assert.equal(deliveryWords({ ...delivery, status: 'pending', attempts: 2, lastError: 'http_unavailable', lastStatus: '5xx' }), 'Retrying, 2 of 10 tries: Slack was unavailable (5xx)');
    assert.equal(deliveryWords({ ...delivery, status: 'sending' }), 'Sending');
    assert.equal(deliveryWords({ ...delivery, status: 'sent', attempts: 1 }), 'Sent');
    assert.equal(deliveryWords({ ...delivery, status: 'failed', lastError: 'http_gone', lastStatus: '4xx' }), 'Gave up: Slack no longer accepts this webhook: it was removed, or its Slack channel was archived or deleted (4xx)');
    assert.equal(deliveryWords({ ...delivery, status: 'skipped', lastError: 'not_visible' }), 'Skipped: the person may no longer see this alert');
    assert.equal(deliveryWords({ ...delivery, status: 'cancelled', lastError: 'channel_deleted' }), 'Cancelled: the connection was deleted');
    assert.equal(deliveryWords({ ...delivery, status: 'failed' }), 'Gave up');
    assert.deepEqual(STATUSES.map(deliveryTone), ['accent', 'accent', 'ok', 'err', 'neutral', 'neutral']);
  });

});

describe('an open list of deliveries', () => {
  it('is read again a little after the soonest delivery still on its way is due, and not once all have settled', () => {
    const now = Date.parse('2026-10-15T12:00:00.000Z');
    const at = (ms: number) => new Date(now + ms).toISOString();
    assert.equal(deliveriesRecheckIn([{ status: 'sending', nextAttemptAt: at(120_000) }], now), DELIVERY_RECHECK_MS, 'a send under way, whatever its lease');
    assert.equal(deliveriesRecheckIn([{ status: 'pending', nextAttemptAt: at(-1_000) }], now), DELIVERY_RECHECK_MS, 'due already');
    assert.equal(deliveriesRecheckIn([{ status: 'pending', nextAttemptAt: at(90_000) }, { status: 'pending', nextAttemptAt: at(30_000) }, { status: 'sent', nextAttemptAt: null }], now), 30_000 + DELIVERY_RECHECK_MS, 'the soonest retry');
    assert.equal(deliveriesRecheckIn(STATUSES.filter((status) => status !== 'pending' && status !== 'sending').map((status) => ({ status, nextAttemptAt: null })), now), null);
    assert.equal(deliveriesRecheckIn([], now), null);
  });

});

describe('connections in words', () => {
  const email = parseAlertChannel(channelJson());
  const slack = parseAlertChannel(SLACK_JSON);

  it('says where a connection sends and which alerts', () => {
    assert.equal(channelDestinationWords(email), '1 person and 1 address');
    assert.equal(channelDestinationWords(slack), 'Posts to the Slack channel its incoming webhook was made for');
    assert.equal(channelDestinationWords(parseAlertChannel(channelJson({ email: { people: [], addresses: [] } }))), 'Nobody');
    assert.equal(channelFilterWords(email.filter, (id) => id), '75% and above · every workspace and the whole gateway');
    assert.equal(channelFilterWords({ minThreshold: 1, workspaceIds: [WS], perKeyDefaults: true }, () => 'Support'), 'Every threshold · only Support · per-key defaults too');
    assert.equal(minThresholdWords(100), 'Only budgets used up');
    assert.deepEqual(minThresholdChoices(60).map((choice) => choice.value), [1, 50, 60, 75, 90, 100]);
    assert.deepEqual(minThresholdChoices(75).map((choice) => choice.value), [1, 50, 75, 90, 100]);
    assert.equal(smtpTlsWords('implicit'), 'TLS from the start');
    assert.equal(senderWords({ name: 'Gateway', address: 'alerts@example.com' }), 'Gateway <alerts@example.com>');
  });



  it('offers Reconnect for a delivery only while the page runs Add to Slack, and only through a connection still listed', () => {
    const delivery = { channelId: 'ach_01J9ZX0000000000000000CH01' };
    const listed = new Map([[delivery.channelId, 'Ops in Slack']]);
    assert.equal(deliveryOffersReconnect(delivery, true, listed), true);
    assert.equal(deliveryOffersReconnect(delivery, true, null), true, 'every row is the open channel\'s');
    assert.equal(deliveryOffersReconnect({ channelId: 'ach_01J9ZX0000000000000000CH09' }, true, listed), false, 'a deleted channel has nothing to reconnect');
    assert.equal(deliveryOffersReconnect(delivery, false, listed), false);
  });
});

describe('a channel\'s test result', () => {
  const slack = parseAlertChannel(SLACK_JSON);
  const later = '2026-10-19T12:09:43.653Z';
  const ENDPOINT_SENT = [{ recipient: { kind: 'endpoint' }, outcome: 'sent', error: null, status: '2xx' }];
  /** A test's reply as the gateway answers one sent through `channel`. */
  const testOf = (channel: Readonly<Record<string, unknown>>, results: readonly unknown[] = ENDPOINT_SENT) =>
    parseAlertChannelTest({ object: 'alert_channel_test', channelId: channel['id'], channel, results });
  const sent = testOf(SLACK_JSON);




  it('shows on a card the list had not caught up with only once the channels are read again', () => {
    // Sent from the Add to Slack banner after an edit, or from a card read before another administrator's change.
    const asSent = testOf({ ...SLACK_JSON, updatedAt: later });
    assert.equal(channelTestShown(asSent, slack), undefined, 'the card still lists the channel as it was');
    assert.equal(channelTestShown(asSent, parseAlertChannel({ ...SLACK_JSON, updatedAt: later })), asSent);
  });

  it("goes once a person an email channel lists has another address or status, which does not write the channel", () => {
    const email = channelJson();
    const test = testOf(email, [{ recipient: { kind: 'user', id: 'usr_01J9ZX0000000000000000ADA1', displayName: 'Ada' }, outcome: 'sent', error: null, status: null }]);
    const ada = (email['email'] as { people: readonly Readonly<Record<string, unknown>>[] }).people[0]!;
    const listing = (person: Readonly<Record<string, unknown>>) => parseAlertChannel(channelJson({ email: { people: [person], addresses: ['finance@example.com'] } }));
    assert.equal(channelTestShown(test, parseAlertChannel(email)), test);
    assert.equal(channelTestShown(test, listing({ ...ada, displayName: 'Ada L.' })), test, 'a new display name sends nowhere else');
    assert.equal(channelTestShown(test, listing({ ...ada, email: 'ada@new.example.com' })), undefined, 'her address changed');
    assert.equal(channelTestShown(test, listing({ ...ada, status: 'disabled' })), undefined, 'she was disabled');
    assert.equal(channelTestShown(test, listing({ ...ada, status: null })), undefined, 'she was removed');
  });

  it("shows nothing without a test, nor another channel's", () => {
    assert.equal(channelTestShown(undefined, slack), undefined);
    assert.equal(channelTestShown({ ...sent, channelId: 'ach_01J9ZX0000000000000000CH09' }, slack), undefined);
    assert.equal(channelTestShown(testOf({ ...SLACK_JSON, id: 'ach_01J9ZX0000000000000000CH09' }), slack), undefined);
  });

  it('keeps a test landing after a save of its channel ended as nothing, and drops the result shown when one ends', () => {
    const other = 'ach_01J9ZX0000000000000000CH09';
    const kept = channelTestLanded(NO_CHANNEL_TESTS, sent, channelSavesSeen(NO_CHANNEL_TESTS, CHANNEL));
    assert.equal(kept.tests[CHANNEL], sent);
    // A save that went through, or failed with its answer perhaps lost: the result goes either way.
    const saved = channelSaveEnded(kept, CHANNEL);
    assert.equal(saved.tests[CHANNEL], undefined);
    assert.equal(channelSavesSeen(saved, CHANNEL), 1);
    // A test sent before the save ended lands after it: the list may still show the channel it went through.
    assert.equal(channelTestLanded(saved, sent, 0), saved);
    // One sent since is kept, as is one of another channel, whose saves are its own.
    assert.equal(channelTestLanded(saved, sent, channelSavesSeen(saved, CHANNEL)).tests[CHANNEL], sent);
    const elsewhere = testOf({ ...SLACK_JSON, id: other });
    assert.equal(channelTestLanded(saved, elsewhere, channelSavesSeen(saved, other)).tests[other], elsewhere);
    assert.equal(channelSaveEnded(saved, other).tests[CHANNEL], undefined);
    assert.deepEqual(NO_CHANNEL_TESTS, { tests: {}, saves: {} }, 'nothing shared was written');
  });
});

describe('the connection form', () => {
  const email = parseAlertChannel(channelJson());
  const slack = parseAlertChannel(SLACK_JSON);


  it('sends only what an edit changed, and nothing for an edit that changed nothing', () => {
    assert.deepEqual(channelPatchBody(email, channelDraft('email', email)), {});
    assert.deepEqual(channelPatchBody(slack, channelDraft('slack', slack)), {});
    assert.deepEqual(channelPatchBody(email, { ...channelDraft('email', email), name: 'Finance team' }), { name: 'Finance team' });
    assert.deepEqual(channelPatchBody(email, { ...channelDraft('email', email), perKeyDefaults: true }), { filter: { minThreshold: 75, workspaceIds: null, perKeyDefaults: true } });
    assert.deepEqual(channelPatchBody(email, { ...channelDraft('email', email), addresses: 'finance@example.com\nboard@example.com' }), { addresses: ['finance@example.com', 'board@example.com'] });
    assert.deepEqual(channelPatchBody(email, { ...channelDraft('email', email), people: [] }), { people: [] });
  });

  it('replaces a Slack URL only when one is pasted, and an edit starts without one', () => {
    const base = channelDraft('slack', slack);
    assert.equal(base.url, '');
    assert.deepEqual(channelPatchBody(slack, { ...base, url: '   ' }), {});
    assert.deepEqual(channelPatchBody(slack, { ...base, url: ` ${SLACK_URL} ` }), { url: SLACK_URL });
    assert.deepEqual(channelPatchBody(slack, { ...base, name: 'Ops alerts', url: SLACK_URL }), { name: 'Ops alerts', url: SLACK_URL });
  });


  it('says what stops a save before asking the gateway', () => {
    assert.deepEqual(channelDraftProblems(channelDraft('email'), false), ['Give the connection a name.', 'Add at least one person or address.']);
    assert.deepEqual(channelDraftProblems({ ...channelDraft('slack'), name: 'Ops' }, false), ['Paste the webhook URL.']);
    assert.deepEqual(channelDraftProblems({ ...channelDraft('slack', slack) }, true), [], 'an edit keeps the URL it has');
    assert.deepEqual(channelDraftProblems({ ...channelDraft('slack'), name: 'Ops', url: SLACK_URL, workspaceIds: [] }, false), ['Pick at least one workspace, or send alerts about every workspace.']);
  });

  it('asks for neither a URL nor a name when Slack gives both through Add to Slack, and starts with the name only when one was given', () => {
    const viaSlack = channelDraft('slack', null, 'add_to_slack');
    assert.equal(viaSlack.via, 'add_to_slack');
    assert.deepEqual(channelDraftProblems(viaSlack, false), []);
    assert.deepEqual(channelDraftProblems({ ...viaSlack, workspaceIds: [] }, false), ['Pick at least one workspace, or send alerts about every workspace.']);
    assert.deepEqual(channelDraftProblems({ ...viaSlack, via: 'paste' }, false), ['Give the connection a name.', 'Paste the webhook URL.'], 'a webhook URL still asks for both');
    assert.equal(channelDraft('slack', slack, 'add_to_slack').via, 'paste', 'an edit is always pasted');
    assert.equal(channelDraft('email', null, 'add_to_slack').via, 'paste');
    assert.deepEqual(slackInstallStartBody({ ...viaSlack, name: '  ', minThreshold: 90, workspaceIds: [WS] }), { enabled: true, filter: { minThreshold: 90, workspaceIds: [WS], perKeyDefaults: false } });
    assert.deepEqual(slackInstallStartBody({ ...viaSlack, name: ' Finance ', enabled: false }), { name: 'Finance', enabled: false, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } });
  });



  it('finds people past the first page by searching, and keeps everyone chosen on offer', () => {
    assert.equal(peopleRequest('').url, '/control/v1/users?status=active&limit=200');
    assert.equal(peopleRequest(' rae ').url, '/control/v1/users?status=active&q=rae&limit=200');
    const person = (id: string, name: string): AlertChannelPersonView => personChoice({ id, displayName: name, email: `${name.toLowerCase()}@example.com`, emailVerified: true, status: 'active' });
    const [ada, bo, rae, sam] = [person('usr_1', 'Ada'), person('usr_2', 'Bo'), person('usr_350', 'Rae'), person('usr_9', 'Sam')];
    const firstPage = [ada, bo];
    let seen = rememberPeople(new Map(), firstPage);
    assert.equal(rememberPeople(seen, firstPage), seen, 'a listing of nobody new changes nothing');
    // Rae is past the first page: a search finds her, and she is chosen.
    const found = [rae];
    seen = rememberPeople(seen, found);
    const ids = (people: readonly AlertChannelPersonView[]) => people.map((entry) => entry.id);
    assert.deepEqual(ids(peopleChoices({ named: [], chosen: [], seen, listed: found })), ['usr_350']);
    // Searching for someone else, then clearing the search, never hides her.
    assert.deepEqual(ids(peopleChoices({ named: [], chosen: ['usr_350'], seen, listed: [sam] })), ['usr_350', 'usr_9']);
    assert.deepEqual(ids(peopleChoices({ named: [], chosen: ['usr_350'], seen, listed: firstPage })), ['usr_350', 'usr_1', 'usr_2']);
    // Whom the connection names come first, whatever they are now, and nobody twice.
    const gone: AlertChannelPersonView = { ...bo, status: 'deprovisioned' };
    assert.deepEqual(peopleChoices({ named: [gone], chosen: ['usr_2', 'usr_1'], seen, listed: firstPage }), [gone, ada]);
  });
});

describe('the Slack app', () => {

  it('says what stops its credentials saving before asking the gateway, by the shapes Slack issues them in', () => {
    assert.deepEqual(slackAppProblems(slackAppBody('', ' ')), ['Paste the Client ID and Client Secret.'], 'neither yet: both named at once');
    assert.deepEqual(slackAppProblems(slackAppBody('', '0123456789abcdefABCDEF')), ['Paste the Client ID from Basic Information, App Credentials in Slack.']);
    assert.deepEqual(slackAppProblems(slackAppBody('1234567890.1234567890', '')), ['Paste the Client Secret from Basic Information, App Credentials in Slack.']);
    assert.deepEqual(slackAppProblems(slackAppBody('A01234', 'short')), ['A Client ID is digits, a dot, then digits: 1234567890.1234567890.', 'A Client Secret is 16 to 128 letters and digits.']);
    assert.deepEqual(slackAppProblems(slackAppBody(' 1234567890.1234567890 ', ' 0123456789abcdefABCDEF ')), [], 'pasted with spaces around them');
  });


  it('says that a connection was created here, that a Slack app was already connected, and that no answer to connecting came', () => {
    assert.equal(channelAddedWords({ name: 'Finance in Slack' }), 'Created Finance in Slack. Send a test to check that alerts arrive.');
    assert.equal(SLACK_APP_ALREADY_CONNECTED_WORDS, 'A Slack app is already connected, so this gateway uses it.');
    assert.equal(
      SLACK_APP_CONNECT_UNKNOWN_WORDS,
      "The gateway's answer did not reach this page, so it cannot tell whether the Slack app was connected. This page reads the delivery settings again, which show the app if it was; if they do not, try again.",
    );
    assert.equal(SLACK_APP_CONNECT_FOUND_WORDS, 'A Slack app is connected now. Choose Continue in Slack to pick the Slack channel.');
    // Read again soon, for a replica's next poll of the access store, and on for a while after an answer that was lost.
    assert.deepEqual(SLACK_APP_RECHECK_DELAYS_MS, [2_000, 5_000, 15_000, 50_000]);
  });




  it('says under Settings what the Slack app card connected or disconnected, never twice what the card says itself', () => {
    for (const cardShown of [false, true]) {
      assert.equal(slackAppChangeWords('connected', cardShown), 'Slack app connected. Choose Reconnect on a Slack connection, or Create Slack connection, to use it.');
      assert.equal(slackAppChangeWords('meanwhile', cardShown), SLACK_APP_ALREADY_CONNECTED_WORDS);
    }
    assert.equal(slackAppChangeWords('disconnected', true), 'Slack app disconnected.', 'the card stays, and says Slack connections keep posting');
    assert.equal(slackAppChangeWords('disconnected', false), 'Slack app disconnected. Slack connections already created keep posting.', 'the card is gone');
  });
});

/** A round trip's state and completion key, as start makes them. */
const STATE = 'St4te_-' + 'a'.repeat(36);
const KEY_ = 'K3y_-' + 'b'.repeat(38);
const STARTED = 1_000_000;
const PENDING: SlackInstallEntry = { state: STATE, completionKey: KEY_, startedAt: STARTED, purpose: 'add' };
const REDIRECT = 'https://gw.example.com/alerts/slack/';


/** Every refusal start and complete can answer with that has words of its own: each code, with each of its reasons. */
function everySlackRefusal(): readonly SlackInstallRefusal[] {
  return [
    ...SLACK_INSTALL_UNAVAILABLE_REASONS.map((reason) => ({ code: 'slack_install_unavailable', message: 'gateway sentence', extra: { reason } })),
    ...SLACK_INSTALL_FAILURE_REASONS.map((reason) => ({ code: 'slack_install_failed', message: 'gateway sentence', extra: { reason } })),
    ...['slack_app_not_connected', 'slack_app_changed', 'slack_install_expired', 'reauthentication_required'].map((code) => ({ code, message: 'gateway sentence', extra: {} })),
    ...Object.entries(SLACK_INSTALL_COPY).flatMap(([code, sentences]) => Object.keys(sentences).map((message) => ({ code, message, extra: {} }))),
  ];
}

describe('Add to Slack in the browser', () => {
  const APP = parseAlertSettings({ slack: { app: { clientId: '1234567890.1234567890', redirectUrl: REDIRECT, connectedBy: { kind: 'user', displayName: 'Ada' }, updatedAt: '2026-10-17T12:00:00.000Z' } } }).slack.app!;
  const ready = { install: { available: true as const }, redirectUrl: REDIRECT, app: APP };
  const noApp = { install: { available: false as const, reason: 'app_not_connected' as const }, redirectUrl: REDIRECT, app: null };

  it('says how far a page is from picking Slack channels in Slack, the first that holds', () => {
    const PAGE = 'https://gw.example.com';
    for (const [name, slack, pageOrigin, state] of [
      ['ready: an app connected, on a page at the public URL', ready, PAGE, 'ready'],
      ['no app yet, so the first Create Slack connection connects one', noApp, PAGE, 'connect'],
      ['an app the replica says cannot run yet', { ...ready, install: noApp.install }, PAGE, 'connect'],
      ['a loopback name reaches the gateway, but not the session Slack returns to', ready, 'http://127.0.0.1:4000', 'elsewhere'],
      ['a page whose origin is not known yet', ready, null, 'elsewhere'],
      ['no app, at another origin', noApp, 'http://127.0.0.1:4000', 'elsewhere'],
      ['no public URL', { install: { available: false as const, reason: 'public_url_unset' as const }, redirectUrl: null, app: null }, PAGE, 'no_https'],
      ['an http public URL, an app still connected', { install: { available: false as const, reason: 'public_url_not_https' as const }, redirectUrl: null, app: APP }, PAGE, 'no_https'],
      ['no https before another origin', { ...noApp, install: { available: false as const, reason: 'public_url_not_https' as const } }, 'http://127.0.0.1:4000', 'no_https'],
      ['no Redirect URL, whatever the replica says', { ...ready, redirectUrl: null }, PAGE, 'no_https'],
    ] as const) {
      assert.equal(slackSetupState(slack, pageOrigin), state, name);
    }
    assert.deepEqual(SLACK_SETUP_STATES, ['no_https', 'elsewhere', 'connect', 'ready']);
    assert.equal(slackPublicOrigin(ready), 'https://gw.example.com');
    assert.equal(slackPublicOrigin({ redirectUrl: null }), null);
    assert.equal(slackInstallUnavailableWords('not_public_address', REDIRECT), 'Slack channels are picked in Slack only from the dashboard at https://gw.example.com. Open it there, or paste a webhook URL here.');
    assert.equal(slackInstallUnavailableWords('not_public_address', null), 'Slack channels are picked in Slack only from the dashboard at TOKEDEX_PUBLIC_URL. Open it there, or paste a webhook URL here.');
    assert.equal(
      slackInstallUnavailableWords('public_url_unset', null),
      'Picking a Slack channel in Slack needs TOKEDEX_PUBLIC_URL to be an https URL that browsers use to reach this gateway. Until it is, create a Slack connection with a webhook URL.',
    );
    assert.equal(slackInstallUnavailableWords('public_url_not_https', null), slackInstallUnavailableWords('public_url_unset', null));
  });



  it('notes what Slack sent back only in a tab still waiting on its own round trip, and the code only for this tab\'s state', () => {
    const now = STARTED + 60_000;
    const back = (search: string, entry: SlackInstallEntry | null = PENDING, at = now) => slackInstallEntryAfterReturn(entry, search, at);
    assert.deepEqual(back(`?code=1234.5678.ab&state=${STATE}`), { ...PENDING, outcome: 'returned', code: '1234.5678.ab' });
    assert.deepEqual(back(`?code=1234.5678.ab&state=${'Z'.repeat(43)}`), { ...PENDING, outcome: 'mismatch' });
    assert.deepEqual(back(`?error=access_denied&state=${STATE}`), { ...PENDING, outcome: 'cancelled' });
    assert.deepEqual(back(`?error=invalid_team_for_non_distributed_app&state=${STATE}`), { ...PENDING, outcome: 'refused' });
    assert.deepEqual(back(`?error=access_denied&error=x&state=${STATE}`), { ...PENDING, outcome: 'refused' });
    for (const search of ['', '?code=1234', `?code=c&state=${STATE.slice(1)}`, `?code=c&state=${STATE}&state=${STATE}`]) {
      assert.deepEqual(back(search), { ...PENDING, outcome: 'malformed' }, search);
    }
    for (const search of [`?state=${STATE}`, `?code=a%20b&state=${STATE}`, `?code=c&code=d&state=${STATE}`, `?code=${'c'.repeat(257)}&state=${STATE}`]) {
      assert.deepEqual(back(search), { ...PENDING, outcome: 'refused' }, `${search}: this tab's own state, with no code of Slack's shape`);
    }
    assert.equal(back(`?code=c&state=${STATE}`, null), 'missing', 'a tab that started nothing: a new tab, or a crafted link');
    assert.equal(back(`?code=c&state=${STATE}`, PENDING, STARTED + SLACK_INSTALL_TTL_MS), 'missing', 'too old to finish');
    assert.equal(back(`?code=c&state=${STATE}`, { ...PENDING, outcome: 'returned', code: 'first' }), 'missing', 'Slack\'s answer is noted once');
    assert.deepEqual(back(`?code=c&state=${STATE}`, { ...PENDING, outcome: 'mismatch' }), { ...PENDING, outcome: 'returned', code: 'c' }, 'an answer noted that was not for it leaves it waiting');
    assert.deepEqual(back(`?code=c&state=${'Z'.repeat(43)}`, { ...PENDING, outcome: 'malformed' }), { ...PENDING, outcome: 'mismatch' });
    assert.equal(back(`?code=c&state=${STATE}`, { ...PENDING, outcome: 'cancelled' }), 'missing', 'one for it ends it');
    const reconnect: SlackInstallEntry = { ...PENDING, purpose: 'reconnect' };
    assert.deepEqual(back(`?code=1234.5678.ab&state=${STATE}`, reconnect), { ...reconnect, outcome: 'returned', code: '1234.5678.ab' }, 'what the round trip is for stays with it');
    assert.deepEqual(back(`?error=access_denied&state=${STATE}`, reconnect), { ...reconnect, outcome: 'cancelled' });
  });

  it('takes a cancel or refusal in Slack as this tab\'s only with this tab\'s own state, as Slack sends it, like a code', () => {
    const back = (search: string) => slackInstallEntryAfterReturn(PENDING, search, STARTED + 60_000);
    assert.deepEqual(back(`?error=access_denied&state=${'Z'.repeat(43)}`), { ...PENDING, outcome: 'mismatch' }, 'another round trip\'s cancel');
    assert.deepEqual(back(`?error=invalid_team_for_non_distributed_app&state=${'Z'.repeat(43)}`), { ...PENDING, outcome: 'mismatch' }, 'another round trip\'s refusal');
    for (const search of ['?error=access_denied', '?error=invalid_scope', `?error=access_denied&state=${STATE.slice(1)}`, `?error=access_denied&state=${STATE}&state=${STATE}`]) {
      assert.deepEqual(back(search), { ...PENDING, outcome: 'malformed' }, search);
    }
  });

  it('follows start\'s link only to Slack\'s authorize page carrying this round trip\'s state, once', () => {
    const link = (rest: string) => `${SLACK_AUTHORIZE_URL}?client_id=1.2&scope=${encodeURIComponent('incoming-webhook,team:read')}&redirect_uri=${encodeURIComponent(REDIRECT)}${rest}`;
    assert.equal(SLACK_AUTHORIZE_URL, 'https://slack.com/oauth/v2/authorize');
    assert.equal(isSlackAuthorizeUrl(link(`&state=${STATE}`), STATE), true);
    for (const url of [
      link(''),
      link(`&state=${'Z'.repeat(43)}`),
      link(`&state=${STATE}&state=${STATE}`),
      `https://slack.com.evil.example/oauth/v2/authorize?state=${STATE}`,
      `https://slack.com@evil.example/oauth/v2/authorize?state=${STATE}`,
      `http://slack.com/oauth/v2/authorize?state=${STATE}`,
      `https://slack.com/oauth/v2/authorize/extra?state=${STATE}`,
      `https://evil.example/?next=${SLACK_AUTHORIZE_URL}?state=${STATE}`,
      `javascript:alert(1)//${SLACK_AUTHORIZE_URL}?state=${STATE}`,
    ]) {
      assert.equal(isSlackAuthorizeUrl(url, STATE), false, url);
    }
    const start = { authorizeUrl: link(`&state=${STATE}`), state: STATE, completionKey: KEY_ };
    assert.equal(slackInstallStartUsable(start), true);
    assert.equal(slackInstallStartUsable({ ...start, completionKey: 'short' }), false, 'a key this tab could not keep');
    assert.equal(slackInstallStartUsable({ ...start, authorizeUrl: link('&state=short'), state: 'short' }), false);
  });

  it('has words for every way a round trip ends: each code and reason, what came back from Slack, and this page\'s own refusals', () => {
    const words = (refusal: SlackInstallRefusal) => slackInstallRefusalWords(refusal, REDIRECT, 'add');
    for (const refusal of everySlackRefusal()) {
      const notice = words(refusal);
      assert.equal(notice.tone, 'err');
      assert.notEqual(notice.words, refusal.message, `${refusal.code} ${String(refusal.extra['reason'] ?? refusal.message)} has words of its own`);
      assert.equal(notice.manageUrl, null, 'no webhook is left in Slack unless the gateway says so');
    }
    assert.equal(words({ code: 'slack_install_expired', message: 'x', extra: {} }).words, slackInstallExpiredWords('add'));
    assert.equal(slackInstallExpiredWords('add'), 'That Slack round trip expired or was already used. Choose Create Slack connection again.');
    assert.deepEqual(
      words({ code: 'slack_app_not_connected', message: 'x', extra: {} }),
      { tone: 'err', words: 'No Slack app is connected any more, so nothing was created. Connect one to continue.', manageUrl: null, slackAppGone: true },
      'a drawer that connected one asks for one again',
    );
    assert.deepEqual(everySlackRefusal().filter((refusal) => words(refusal).slackAppGone === true).map((refusal) => refusal.code), ['slack_app_not_connected']);
    assert.match(words({ code: 'slack_install_failed', message: 'x', extra: { reason: 'redirect_mismatch' } }).words, /Add https:\/\/gw\.example\.com\/alerts\/slack\/ to the app's Redirect URLs in Slack/);
    assert.equal(
      words({ code: 'slack_install_failed', message: 'x', extra: { reason: 'wrong_workspace' } }).words,
      'This Slack app can only be added to the Slack workspace it was made in, so nothing was created; use a webhook URL for other Slack workspaces. If the Slack app was made in the wrong Slack workspace, disconnect it on the Slack app card under Settings, then connect one made in the right Slack workspace.',
    );
    assert.equal(
      words({ code: 'slack_install_failed', message: 'x', extra: { reason: 'credentials_rejected' } }).words,
      "Slack refused the Slack app's credentials, so nothing was created. Replace them on the Slack app card under Settings, then choose Create Slack connection again.",
    );
    assert.equal(
      words({ code: 'slack_install_unavailable', message: 'x', extra: { reason: 'not_public_address' } }).words,
      'Slack channels are picked in Slack only from the dashboard at https://gw.example.com. Open it there, or paste a webhook URL here.',
    );
    assert.equal(
      words({ code: 'validation_failed', message: 'this channel posts to Slack for government, and Add to Slack here runs on commercial Slack; paste a new webhook URL instead', extra: {} }).words,
      'This connection posts to Slack for government, and picking a Slack channel in Slack here uses commercial Slack, so paste a new webhook URL instead.',
    );
    assert.equal(
      words({ code: 'write_conflict', message: 'the channel changed while Add to Slack was starting; re-read it and retry', extra: {} }).words,
      'The connection changed while Slack was being opened, so nothing was started. Reopen it, then choose Reconnect again.',
    );
    assert.equal(
      words({ code: 'validation_failed', message: 'an install has at most 10 alert channels; remove one first', extra: {} }).words,
      'This gateway already has 10 connections, the most it keeps, so no connection was created. Delete one to create another.',
    );
    // A key unavailable, a reason a later gateway adds: the gateway's own words.
    assert.equal(words({ code: 'secret_storage_unavailable', message: 'the key that seals alert secrets is unavailable, so nothing was saved', extra: {} }).words, 'the key that seals alert secrets is unavailable, so nothing was saved');
    assert.equal(words({ code: 'slack_install_failed', message: 'later words', extra: { reason: 'a_later_reason' } }).words, 'later words');
    assert.equal(words({ code: 'slack_install_unavailable', message: 'later words', extra: {} }).words, 'later words');
    assert.equal(words({ code: null, message: 'The request failed (502) and no reason came back. Try again in a moment.', extra: {} }).words, 'The request failed (502) and no reason came back. Try again in a moment.');
    for (const outcome of SLACK_INSTALL_LANDING_OUTCOMES.filter((each) => each !== 'returned')) assert.match(slackInstallLandingWords(outcome, 'add'), /Nothing was created/);
    assert.equal(slackInstallLandingWords('cancelled', 'add'), 'You cancelled in Slack. Nothing was created.');
    assert.equal(slackInstallLandingWords('mismatch', 'add'), 'That answer from Slack was not for the round trip this tab started. Nothing was created; that one can still finish in Slack, or choose Create Slack connection again.');
    assert.equal(slackInstallLandingWords('malformed', 'add'), slackInstallLandingWords('mismatch', 'add'));
    for (const refusal of SLACK_INSTALL_PAGE_REFUSALS) assert.notEqual(slackInstallPageWords(refusal, 'add'), '');
    assert.equal(slackInstallPageWords('storage_unavailable', 'add'), 'This browser does not let the page keep the round trip in this tab, so the Slack channel cannot be picked in Slack here. Use a webhook URL instead.');
    assert.equal(slackInstallPageWords('could_not_start', 'add'), 'Slack could not be opened from here. Nothing was created.');
    assert.equal(slackInstallPageWords('could_not_start', 'reconnect'), 'Slack could not be opened from here. Nothing changed.');
    assert.equal(slackInstallPageWords('confirmation_declined', 'add'), "Confirm it's you, then choose Create Slack connection again. Nothing was created.");
  });

  it('tells a Reconnect round trip from one that creates a connection, saying to choose Reconnect again and that nothing changed', () => {
    assert.equal(slackInstallPurpose({ reconnect: { channelId: CHANNEL } }), 'reconnect');
    assert.equal(slackInstallPurpose({ name: 'Finance' }), 'add');
    assert.equal(slackInstallPurpose({}), 'add');
    const reconnecting = [
      ...everySlackRefusal().map((refusal) => slackInstallRefusalWords(refusal, REDIRECT, 'reconnect').words),
      ...SLACK_INSTALL_LANDING_OUTCOMES.filter((each) => each !== 'returned').map((outcome) => slackInstallLandingWords(outcome, 'reconnect')),
      ...SLACK_INSTALL_PAGE_REFUSALS.map((refusal) => slackInstallPageWords(refusal, 'reconnect')),
      slackInstallExpiredWords('reconnect'),
      slackInstallUnknownWords('reconnect'),
    ];
    assert.deepEqual(reconnecting.filter((words) => /Create Slack connection again|nothing was created/i.test(words)), [], 'a Reconnect creates no connection, and is not started again with Create Slack connection');
    assert.equal(slackInstallExpiredWords('reconnect'), 'That Slack round trip expired or was already used. Choose Reconnect again.');
    assert.equal(slackInstallPageWords('confirmation_declined', 'reconnect'), "Confirm it's you, then choose Reconnect again. Nothing changed.");
    assert.equal(slackInstallLandingWords('cancelled', 'reconnect'), 'You cancelled in Slack. Nothing changed.');
    assert.equal(slackInstallLandingWords('mismatch', 'reconnect'), 'That answer from Slack was not for the round trip this tab started. Nothing changed; that one can still finish in Slack, or choose Reconnect again.');
    assert.equal(
      slackInstallRefusalWords({ code: 'slack_install_failed', message: 'x', extra: { reason: 'credentials_rejected' } }, REDIRECT, 'reconnect').words,
      "Slack refused the Slack app's credentials, so nothing changed. Replace them on the Slack app card under Settings, then choose Reconnect again.",
    );
    assert.equal(
      slackInstallRefusalWords({ code: 'slack_app_not_connected', message: 'x', extra: {} }, REDIRECT, 'reconnect').words,
      'No Slack app is connected any more, so nothing changed. Connect one on the Slack app card under Settings, then choose Reconnect again.',
    );
  });

  it('reads the delivery settings again only when start says the Slack app or this replica can no longer run Add to Slack', () => {
    assert.equal(slackInstallSettingsStale({ code: 'slack_app_not_connected' }), true);
    assert.equal(slackInstallSettingsStale({ code: 'slack_install_unavailable' }), true);
    for (const code of ['slack_app_changed', 'slack_install_expired', 'validation_failed', 'reauthentication_required', null]) assert.equal(slackInstallSettingsStale({ code }), false, String(code));
  });

  it('cannot tell what complete did only when no answer reached the page, or a server error came without the gateway\'s code, and says to look before starting again', () => {
    for (const [name, refusal, unknown] of [
      ['no answer: the request failed, or its answer could not be read', null, true],
      ["a proxy's 502", { status: 502, code: null }, true],
      ["a load balancer's 504", { status: 504, code: null }, true],
      ['a fault the gateway answered itself', { status: 500, code: 'internal_error' }, false],
      ['a store the gateway could not reach', { status: 503, code: 'access_store_unavailable' }, false],
      ['a round trip used up', { status: 410, code: 'slack_install_expired' }, false],
      ['a refusal before the gateway, of a request it never read', { status: 413, code: null }, false],
    ] as const) {
      assert.equal(slackInstallOutcomeUnknown(refusal), unknown, name);
    }
    assert.equal(
      slackInstallUnknownWords('add'),
      "The gateway's answer did not reach this page, so it cannot tell whether the connection was created. The gateway may still be creating it, which can take up to a minute and a half; this page reads Connections below again until then. Do not choose Create Slack connection again before that: creating it again makes a second connection. If it is still not there after that, Slack may have made a webhook anyway; check your Slack app's Incoming Webhooks page.",
    );
    assert.equal(
      slackInstallUnknownWords('reconnect'),
      "The gateway's answer did not reach this page, so it cannot tell whether the connection was reconnected. The gateway may still be reconnecting it, which can take up to a minute and a half; this page reads the connections below again until then. Look at its card after that, before you choose Reconnect again.",
    );
    for (const purpose of SLACK_INSTALL_PURPOSES) assert.doesNotMatch(slackInstallUnknownWords(purpose), /try again/i, 'never an invitation to start again unseen');
    // A connection missing from a read made at once is no sign it was never created: the webhook Slack may have left is spoken of only after the wait.
    const add = slackInstallUnknownWords('add');
    assert.ok(add.indexOf('may still be creating it') < add.indexOf('Slack may have made a webhook'));
  });



  it('links where to remove a webhook only when Slack made one the gateway did not keep, and says one may exist when the answer was never read', () => {
    const manageUrl = `${SLACK_APPS_URL}/A0CANARYAPP/incoming-webhooks`;
    const LEFT = " Slack made a webhook this gateway did not keep; remove it on your app's Incoming Webhooks page.";
    const left = slackInstallRefusalWords({ code: 'validation_failed', message: 'an install has at most 10 alert channels; remove one first', extra: { slackWebhookLeft: true, manageUrl } }, REDIRECT, 'add');
    assert.deepEqual(left, { tone: 'err', words: `This gateway already has 10 connections, the most it keeps, so no connection was created. Delete one to create another.${LEFT}`, manageUrl });
    // After the exchange the round trip is used up: words that never say to retry it, each a sentence of its own before the notice.
    const leftWords = (code: string, message: string, purpose: 'add' | 'reconnect' = 'add') => slackInstallRefusalWords({ code, message, extra: { slackWebhookLeft: true, manageUrl } }, REDIRECT, purpose).words;
    assert.equal(
      leftWords('write_conflict', 'the channel changed while this edit was being saved; re-read it and retry', 'reconnect'),
      `The connection changed while it was being reconnected, so it was not reconnected. Reopen it, then choose Reconnect again.${LEFT}`,
    );
    assert.equal(leftWords('Internal', 'the gateway could not complete this request; its log has the detail'), `The gateway could not complete this request; its log has the detail.${LEFT}`);
    assert.equal(leftWords('secret_storage_unavailable', 'the key that seals alert secrets is unavailable, so nothing was saved'), `The key that seals alert secrets is unavailable, so nothing was saved.${LEFT}`);
    assert.equal(leftWords('later_code', 'Already a sentence.'), `Already a sentence.${LEFT}`);
    assert.equal(leftWords('reauthentication_required', 'confirm it is you: sign in again to continue'), `Your sign-in ran out before the connection was saved, so nothing was created. Confirm it's you, then choose Create Slack connection again.${LEFT}`);
    assert.equal(leftWords('reauthentication_required', 'confirm it is you: sign in again to continue', 'reconnect'), `Your sign-in ran out before the connection was saved, so nothing changed. Confirm it's you, then choose Reconnect again.${LEFT}`);
    assert.equal(slackInstallRefusalWords({ code: 'slack_install_failed', message: 'x', extra: { reason: 'malformed_reply', slackWebhookLeft: true, manageUrl: 'https://evil.example/' } }, REDIRECT, 'add').manageUrl, SLACK_APPS_URL, 'a link anywhere but Slack\'s app pages is never followed');
    for (const reason of SLACK_INSTALL_FAILURE_REASONS) {
      const notice = slackInstallRefusalWords({ code: 'slack_install_failed', message: 'x', extra: { reason } }, REDIRECT, 'add');
      const unread = reason === 'unreachable' || reason === 'malformed_reply';
      assert.equal(notice.words.endsWith(" Slack may have made a webhook anyway; check your Slack app's Incoming Webhooks page."), unread, reason);
      assert.equal(notice.manageUrl, null, `${reason}: no answer named the app`);
    }
    assert.doesNotMatch(slackInstallRefusalWords({ code: 'slack_install_failed', message: 'x', extra: { reason: 'malformed_reply', slackWebhookLeft: true, manageUrl } }, REDIRECT, 'add').words, /may have made/);
  });

  it('says what finishing created or reconnected, what Reconnect does first, and that deleting leaves the webhook in Slack', () => {
    const added = parseAlertChannel({ ...SLACK_JSON, name: 'Finance', slack: { channelName: 'finance-alerts', teamName: 'Acme', currentApp: true } });
    assert.equal(slackInstallFinishedWords(added, 'add'), 'Created a Slack connection to #finance-alerts (Acme).');
    assert.equal(slackInstallFinishedWords({ ...added, slack: { ...added.slack!, teamName: null } }, 'add'), 'Created a Slack connection to #finance-alerts.');
    assert.equal(slackInstallFinishedWords({ ...added, slack: null }, 'add'), 'Created Finance.', 'an answer that named no Slack channel names the connection');
    assert.equal(slackInstallFinishedWords(added, 'reconnect'), 'Reconnected Finance to #finance-alerts (Acme).');
    assert.equal(slackInstallFinishedWords({ ...added, slack: null }, 'reconnect'), 'Reconnected Finance.');
    const pasted = parseAlertChannel(SLACK_JSON);
    assert.equal(slackReconnectWords(added, 'Acme', null), 'Choose the Slack channel again in Slack. The webhook this connection uses now stops being used here; it stays in your Slack app until you remove it there.');
    assert.match(slackReconnectWords(pasted, 'Acme', null), / It will post to the Slack channel you pick in Acme, which may not be where it posts now\.$/);
    assert.match(slackReconnectWords(pasted, null, null), /pick in the Slack app's Slack workspace, which/);
    const previousApp = { ...added, slack: { ...added.slack!, currentApp: false } };
    assert.match(slackReconnectWords(previousApp, 'Acme', null), / It will post to the Slack channel you pick in Acme, which may not be where it posts now\.$/, 'a previous Slack app may be in another Slack workspace than the current one');
    // An address changed since the app was connected: Slack refuses the round trip until the app lists the new Redirect URL.
    assert.equal(
      slackReconnectWords(added, 'Acme', REDIRECT),
      "Choose the Slack channel again in Slack. The webhook this connection uses now stops being used here; it stays in your Slack app until you remove it there. This gateway's address changed since the Slack app was connected: add https://gw.example.com/alerts/slack/ to its Redirect URLs in Slack first, or Slack refuses.",
    );
    assert.match(slackReconnectWords(pasted, 'Acme', REDIRECT), /which may not be where it posts now\. This gateway's address changed since the Slack app was connected: add https:\/\/gw\.example\.com\/alerts\/slack\/ to its Redirect URLs in Slack first, or Slack refuses\.$/);
    assert.equal(SLACK_WEBHOOK_STAYS_WORDS, 'The webhook stays in your Slack app until you remove it there.');
  });

});
