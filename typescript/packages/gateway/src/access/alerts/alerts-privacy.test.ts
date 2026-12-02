// What a spend alert's secrets never reach. A distinct sentinel sits in every
// place one could hide: each part of a Slack channel's incoming-webhook URL,
// which is its credential, pasted and made by Slack through Add to Slack; the
// Slack app's Client Secret; what Slack answers a code exchange with beside
// the webhook (a bot token, a user token, the Slack workspace's id and a
// configuration URL carrying the URL's parts); the code, the round trip's
// state and its completion key; the SMTP password; and an external address
// the mail server refuses while quoting it back. A round trip is refused once
// for a wrong key and then finished, deliveries are driven through failure
// and give-up (Slack quoting the URL back as it fails), test sends through
// their replies, and then the journal, every log line, everything the process
// wrote, the alert store's rows, each delivery's last error, the access
// store and every API reply are searched. The administration API shows an
// email channel's listed addresses by design, to the people who may change
// them, and an Add to Slack channel's Slack channel and Slack workspace
// names; nothing shows any part of a Slack URL or the Client Secret, the
// access store holds both only sealed, and only start's reply carries the
// state and the completion key, which the store holds only as digests.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createInMemorySpendAlertStore, type SpendAlertStore } from '@tokedex/ports';
import { MASTER } from '../access.fixtures.js';
import { ADMIN_USER, PLANE_ENV, T0, accessHarness, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { slackJsonReply, slackOauthAccess, startSlackApiMock, startSlackMock, startStubSmtp, type SlackMock, type StubSmtp } from './alerts.fixtures.js';
import { SLACK_INSTALL_KIND, SLACK_INSTALL_NAMESPACE } from './slack-install-transaction.js';

const TEAM = 'TSENTINEL41ad';
const HOOK = 'BSENTINEL7c1f';
const SECRET = 'secretSentinel0b9d55aa';
const SLACK_URL = `https://hooks.slack.com/services/${TEAM}/${HOOK}/${SECRET}`;
// The webhook Slack makes through Add to Slack, in the same Slack workspace.
const ADDED_HOOK = 'BSENTINEL2e8d';
const ADDED_SECRET = 'addedSecretSentinel94c1';
const ADDED_URL = `https://hooks.slack.com/services/${TEAM}/${ADDED_HOOK}/${ADDED_SECRET}`;
const CONFIGURATION_HOST = 'sentinel-team.slack.com';
const BOT_TOKEN = 'xoxb-SENTINEL-5f0a9c';
const USER_TOKEN = 'xoxp-SENTINEL-77d2e1';
const CODE = 'codeSentinel.3a7f19';
const HTTPS = 'https://gateway.test';
const CLIENT_SECRET = 'clientSecretSentinel6b1e42c7';
const SMTP_PASSWORD = 'smtp-password-sentinel-e3f0';
const ADDRESS = 'ap-sentinel-9a2c@outside.example';
/** Every part of either Slack URL, and everything Slack answers a code exchange with that carries one or is a credential. */
const SLACK_SENTINELS = [TEAM, HOOK, SECRET, ADDED_HOOK, ADDED_SECRET, CONFIGURATION_HOST, BOT_TOKEN, USER_TOKEN, 'SENTINEL-'];
const USD = 1_000_000_000;

describe('spend alerts: what secrets never reach', () => {
  let h: AccessHarness;
  let store: SpendAlertStore;
  let slack: SlackMock;
  let smtp: StubSmtp;
  let api: SlackMock;
  const written: string[] = [];
  const replies: string[] = [];
  /** Start's reply: the one place the state and the completion key are sent. */
  let started: { readonly text: string; readonly state: string; readonly completionKey: string };
  /** The round trip's record as the store held it before complete used it up. */
  let roundTrip: string;
  let restore: (() => void) | undefined;

  beforeAll(async () => {
    slack = startSlackMock();
    api = startSlackApiMock();
    api.respond = () => slackJsonReply({
      ...slackOauthAccess(ADDED_URL, BOT_TOKEN),
      authed_user: { id: 'U0SENTINEL', scope: 'chat:write', access_token: USER_TOKEN, token_type: 'user' },
      team: { id: TEAM, name: 'Sentinel Team' },
      incoming_webhook: { channel: '#finance', channel_id: 'C0SENTINEL', configuration_url: `https://${CONFIGURATION_HOST}/services/${ADDED_HOOK}`, url: ADDED_URL },
    });
    // A server that takes the gateway's credentials, and refuses the external address quoting it.
    smtp = await startStubSmtp({ credentials: { user: 'alerts', pass: SMTP_PASSWORD }, rcpt: (address) => (address === ADDRESS ? `550 5.1.1 <${address}>: no such user here` : '250 2.1.5 ok') });
    let clock = (): number => T0;
    store = createInMemorySpendAlertStore({ now: () => clock() });
    h = await accessHarness({
      alertStore: store,
      planeEnv: {
        ...PLANE_ENV,
        TOKEDEX_PUBLIC_URL: HTTPS,
        TOKEDEX_SMTP_HOST: '127.0.0.1',
        TOKEDEX_SMTP_PORT: String(smtp.port),
        TOKEDEX_SMTP_TLS: 'none',
        TOKEDEX_SMTP_USER: 'alerts',
        TOKEDEX_SMTP_PASSWORD: SMTP_PASSWORD,
        TOKEDEX_SMTP_FROM: 'Spend Alerts <alerts@example.test>',
      },
      alerts: {
        slackDispatcher: slack.dispatcher,
        slackApiDispatcher: api.dispatcher,
        slackTimeouts: { totalMs: 800 },
        emailTimeouts: { connectionMs: 500, greetingMs: 500, socketMs: 500, sendMs: 1_000 },
        random: () => 0.5,
      },
    });
    clock = () => h.now;
    // Everything the process writes while the alerts run.
    const stdout = process.stdout.write.bind(process.stdout);
    const stderr = process.stderr.write.bind(process.stderr);
    const capture = (target: typeof stdout) => ((chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (target as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stdout;
    process.stdout.write = capture(stdout);
    process.stderr.write = capture(stderr);
    restore = () => {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    };

    const page = await signIn(h, ADMIN_USER, undefined, HTTPS);
    const request = async (method: string, path: string, body?: unknown): Promise<{ readonly status: number; readonly text: string }> => {
      const response = await h.request(`/control/v1${path}`, { method, headers: page, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, HTTPS);
      return { status: response.status, text: await response.text() };
    };
    const call = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
      const { status, text } = await request(method, path, body);
      replies.push(text);
      assert.ok(status < 300, `${method} ${path}: ${status} ${text}`);
      return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
    };
    const refusedWith = async (status: number, method: string, path: string, body: unknown): Promise<void> => {
      const reply = await request(method, path, body);
      replies.push(reply.text);
      assert.equal(reply.status, status, reply.text);
    };
    // Refused by field, the URL never repeated.
    await refusedWith(400, 'POST', '/alert-channels', { kind: 'slack', name: 'Ops', url: `${SLACK_URL}?token=${SECRET}` });
    const hook = await call('POST', '/alert-channels', { kind: 'slack', name: 'Ops', url: SLACK_URL });
    // The Slack app's Client Secret: refused once by its shape, then connected and replaced.
    await refusedWith(400, 'PUT', '/alert-slack/app', { clientId: '1234567890.1234567890', clientSecret: `${CLIENT_SECRET}!` });
    await call('PUT', '/alert-slack/app', { clientId: '1234567890.1234567890', clientSecret: CLIENT_SECRET });
    await call('PUT', '/alert-slack/app', { clientId: '1234567890.1234567890', clientSecret: `${CLIENT_SECRET}2` });

    // Add to Slack: started, refused once for a wrong completion key, then finished.
    const start = await request('POST', '/alert-slack/installs', { name: 'Added' });
    assert.equal(start.status, 200, start.text);
    const startBody = JSON.parse(start.text) as Record<string, unknown>;
    started = { text: start.text, state: String(startBody['state']), completionKey: String(startBody['completionKey']) };
    const stateDigest = createHash('sha256').update(started.state).digest('base64url');
    roundTrip = JSON.stringify(await h.store.ephemeral.get(SLACK_INSTALL_NAMESPACE, SLACK_INSTALL_KIND, stateDigest, new Date(h.now).toISOString()));
    await refusedWith(410, 'POST', '/alert-slack/installs/complete', { state: started.state, code: CODE, completionKey: `${started.completionKey.slice(0, -1)}${started.completionKey.endsWith('A') ? 'B' : 'A'}` });
    const added = await call('POST', '/alert-slack/installs/complete', { state: started.state, code: CODE, completionKey: started.completionKey });
    await refusedWith(410, 'POST', '/alert-slack/installs/complete', { state: started.state, code: CODE, completionKey: started.completionKey });
    await refusedWith(204, 'POST', '/alert-slack/installs/cancel', { state: started.state, completionKey: started.completionKey });

    const mail = await call('POST', '/alert-channels', { kind: 'email', name: 'Finance', people: [ADMIN_USER], addresses: [ADDRESS] });
    await call('POST', `/alert-channels/${String(hook['id'])}/test`);
    await call('POST', `/alert-channels/${String(added['id'])}/test`);

    await h.runtime.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'org' }, window: 'month', limitNanoUsd: 10 * USD, unknownPrice: 'block', alertThresholds: [50], note: null }, { policy: true }),
    });
    h.runtime.limits.ledger.settle({ settlementId: 'privacy-1', kind: 'attempt', admittedAt: h.now, settledAt: h.now, scopes: [{ kind: 'org', id: 'org_default' }], costNanoUsd: 6 * USD, pricing: 'priced' });
    await h.plane.alerts.evaluateNow();
    // Slack fails, quoting the URL back, is retried, and is given up on; one email is sent and one refused.
    slack.respond = () => ({ status: 503, body: `upstream could not post to ${SLACK_URL}` });
    await h.plane.alerts.deliverNow();
    h.now += 30_000;
    slack.respond = () => ({ status: 404, body: `no_service for ${SECRET}` });
    await h.plane.alerts.deliverNow();

    const [alert] = (await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 10 })).alerts;
    await call('GET', '/alert-channels');
    await call('GET', `/alert-channels/${String(hook['id'])}`);
    await call('GET', `/alert-channels/${String(added['id'])}`);
    await call('GET', `/alert-channels/${String(hook['id'])}/deliveries`);
    await call('GET', `/alert-channels/${String(mail['id'])}/deliveries`);
    await call('GET', `/alerts/${alert!.alertId}/deliveries`);
    await call('GET', '/alerts?filter=all');
    await call('GET', '/alert-settings');
    restore();
    restore = undefined;
  });

  afterAll(async () => {
    restore?.();
    await h.close();
    await slack.close();
    await api.close();
    await smtp.close();
  });

  it('delivered what it was asked to, so every path above was taken', async () => {
    const rows = (await store.listDeliveries({ limit: 50 })).deliveries;
    assert.deepEqual(rows.map((row) => [row.channelKind, row.recipientKind, row.status, row.lastError]).sort(), [
      ['email', 'address', 'failed', 'smtp_rejected'],
      ['email', 'user', 'sent', null],
      ['slack', 'endpoint', 'failed', 'http_gone'],
      ['slack', 'endpoint', 'failed', 'http_gone'],
    ]);
    // Each channel's test send and both attempts of the alert reached Slack, at the URL as written or as Slack made it.
    const posted = (url: string) => slack.received.filter((post) => `${post.origin}${post.path}` === url).length;
    assert.deepEqual([slack.received.length, posted(SLACK_URL), posted(ADDED_URL)], [6, 3, 3]);
    // One exchange, the refused key costing none.
    assert.equal(api.received.length, 1);
    assert.equal(new URLSearchParams(api.received[0]!.body).get('code'), CODE);
    assert.ok(h.warnings.some((line) => line.includes('gave up on')));
    assert.ok(h.warnings.some((line) => line.includes('are failing')));
  });

  it('keeps every sentinel out of the journal, the logs, what the process wrote and the store', async () => {
    const places: readonly [string, string][] = [
      ['journal', JSON.stringify(await h.journal())],
      ['warnings', h.warnings.join('\n')],
      ['process output', written.join('')],
      ['alerts', JSON.stringify(await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 10 }))],
      ['deliveries', JSON.stringify(await store.listDeliveries({ limit: 50 }))],
    ];
    const roundTripValues = [started.state, started.completionKey, CODE];
    for (const [where, text] of places) {
      for (const sentinel of [...SLACK_SENTINELS, ...roundTripValues, CLIENT_SECRET, SMTP_PASSWORD, ADDRESS, 'outside.example']) {
        assert.equal(text.includes(sentinel), false, `${where} holds ${sentinel}`);
      }
    }
    // An email channel's addresses are stored as they are; the URLs and the Client Secret only sealed.
    const accessStore = JSON.stringify(await h.store.load({ namespaces: await h.store.entityNamespaces() }));
    for (const sentinel of [...SLACK_SENTINELS, ...roundTripValues, CLIENT_SECRET, SMTP_PASSWORD]) assert.equal(accessStore.includes(sentinel), false, `the access store holds ${sentinel}`);
    // The round trip's record holds the completion key's digest, and neither value.
    assert.match(roundTrip, /"completionKeyHash":"[A-Za-z0-9_-]{43}"/);
    for (const sentinel of [...roundTripValues, CLIENT_SECRET]) assert.equal(roundTrip.includes(sentinel), false, `the round trip's record holds ${sentinel}`);
  });

  it('keeps every part of the Slack URLs, what Slack answered beside them, the Client Secret and the password out of every reply', () => {
    assert.ok(replies.length >= 16);
    for (const reply of [...replies, started.text]) {
      for (const sentinel of [...SLACK_SENTINELS, CODE, 'hooks.slack.com', CLIENT_SECRET, SMTP_PASSWORD]) assert.equal(reply.includes(sentinel), false, `a reply holds ${sentinel}: ${reply.slice(0, 200)}`);
    }
    // Only start's reply carries the state and the completion key.
    for (const reply of replies) {
      for (const value of [started.state, started.completionKey]) assert.equal(reply.includes(value), false, `a reply other than start's holds ${value}: ${reply.slice(0, 200)}`);
    }
    // What Slack named of where the channel posts is shown.
    assert.ok(replies.some((reply) => reply.includes('"channelName":"finance"') && reply.includes('"teamName":"Sentinel Team"')));
  });
});
