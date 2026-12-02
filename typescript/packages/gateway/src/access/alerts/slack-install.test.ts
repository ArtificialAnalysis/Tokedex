// Add to Slack's round trip through the assembled root, on a gateway whose
// public URL is https, with slack.com and Slack's webhook hosts mocked in
// process and no network connection allowed.
//
// Start runs only on an https public URL, from the page at it, through a
// connected app, for an alert administrator signed in long enough ago to
// outlast a trip to Slack; it writes nothing durable and journals nothing,
// and a reconnect refuses a channel on GovSlack. Complete finishes only the
// caller's own live round trip with its completion key, once, and refuses
// before any exchange when the app, the public URL or the channel moved, or
// the sign-in would not outlast the commit. It writes the channel as the
// paste form does, with what Slack named of where it posts, even when the
// browser has gone, and says a webhook is left in Slack only once Slack made
// one. Cancel answers the same whatever it finds and burns only the caller's
// own round trip.

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { InMemoryKeyWrapper, type KeyWrapper } from '@tokedex/credential-envelope';
import { AccessStoreUnavailableError, type AccessJson, type AccessStore } from '@tokedex/ports';
import { slackInstallRefusalWords, type SlackInstallPurpose } from '../../../../gateway-dashboard/src/user-management/alerts.js';
import { controlErrorText } from '../../../../gateway-dashboard/src/user-management/shared.js';
import { ADMIN_USER, MASTER_AUTH, PLANE_ENV, accessHarness, assignmentEntity, seedIdentity, signIn, userEntity, type AccessHarness } from '../control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { parseAlertChannelSecrets } from '../../limits/alert-channels.js';
import { ALERT_CHANNEL_SECRET_KIND, ALERT_SLACK_APP_SECRET_KIND, LIMITS_NAMESPACE, type SlackAlertChannel } from '../../limits/entities.js';
import { AuditUnavailableError, type MutationCoordinator } from '../../control-plane/mutation-coordinator.js';
import { slackHookUrl, slackJsonReply, slackOauthAccess, startSlackApiMock, startSlackMock, type SlackMock } from './alerts.fixtures.js';
import { alertSecretSlot, openAlertField } from './channel-secrets.js';
import { SLACK_INSTALL_KIND, SLACK_INSTALL_NAMESPACE, createSlackInstallStore } from './slack-install-transaction.js';

type Body = Record<string, unknown>;

const HTTPS = 'https://gateway.test';
const HTTPS_ENV = { ...PLANE_ENV, TOKEDEX_PUBLIC_URL: HTTPS };
const REDIRECT_URL = `${HTTPS}/alerts/slack/`;
const ORG_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000ADM2';
const CLIENT_ID = '1234567890.9876543210';
const CLIENT_SECRET = 'canaryClientSecret5d0e7a19';
const CODE = 'canary-code.4f1e';
const MINUTE = 60_000;
const WRAPPER = new InMemoryKeyWrapper();

async function seed(store: AccessStore): Promise<void> {
  await seedIdentity(store);
  await store.commit(randomUUID(), [
    { op: 'put_entity', entity: userEntity(ORG_ADMIN, 'Ari'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA11', ORG_ADMIN, 'admin'), expectedRevision: null },
  ]);
}

interface Gateway {
  readonly h: AccessHarness;
  /** slack.com, where the code is redeemed. */
  readonly api: SlackMock;
  /** Slack's webhook hosts, where a channel posts. */
  readonly hooks: SlackMock;
  close(): Promise<void>;
}

async function gateway(options: { readonly planeEnv?: Readonly<Record<string, string>>; readonly keyWrapper?: () => KeyWrapper; readonly api?: SlackMock } = {}): Promise<Gateway> {
  const api = options.api ?? startSlackApiMock();
  const hooks = startSlackMock();
  const h = await accessHarness({
    seed,
    planeEnv: options.planeEnv ?? HTTPS_ENV,
    alerts: { keyWrapper: options.keyWrapper ?? (() => WRAPPER), slackApiDispatcher: api.dispatcher, slackDispatcher: hooks.dispatcher },
  });
  return {
    h,
    api,
    hooks,
    close: async () => {
      await h.close();
      await api.close();
      await hooks.close();
    },
  };
}

interface Reply {
  readonly status: number;
  readonly body: Body;
  readonly text: string;
  readonly headers: Headers;
}

async function call(h: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown, origin = HTTPS, signal?: AbortSignal): Promise<Reply> {
  const response = await h.request(`/control/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal === undefined ? {} : { signal }) }, origin);
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body), text, headers: response.headers };
}

function error(reply: Reply): Body {
  return (reply.body['error'] as Body | undefined) ?? {};
}

/** A refusal's status, code, and the extra fields it carries beside them. */
function refusal(reply: Reply): readonly [number, unknown, Body] {
  const { message: _message, type: _type, code, param: _param, ...extra } = error(reply);
  return [reply.status, code, extra];
}

/** What the dashboard tells the person of a refusal, from the reply as it came. */
function shown(reply: Reply, purpose: SlackInstallPurpose): string {
  const [, code, extra] = refusal(reply);
  return slackInstallRefusalWords({ code: typeof code === 'string' ? code : null, message: controlErrorText(reply.status, reply.body), extra }, REDIRECT_URL, purpose).words;
}

const WEBHOOK_LEFT = " Slack made a webhook this gateway did not keep; remove it on your app's Incoming Webhooks page.";

/** A page at the https public URL, signed in. */
function page(h: AccessHarness, userId: `usr_${string}` | null = ADMIN_USER, authenticatedAt?: number): Promise<Record<string, string>> {
  return signIn(h, userId, authenticatedAt, HTTPS);
}

async function connect(h: AccessHarness, headers: Record<string, string>, clientId = CLIENT_ID, clientSecret = CLIENT_SECRET): Promise<void> {
  const reply = await call(h, 'PUT', '/alert-slack/app', headers, { clientId, clientSecret });
  assert.equal(reply.status, 200, reply.text);
}

async function paste(h: AccessHarness, headers: Record<string, string>, name: string, url = slackHookUrl()): Promise<string> {
  const reply = await call(h, 'POST', '/alert-channels', headers, { kind: 'slack', name, url });
  assert.equal(reply.status, 201, reply.text);
  return String(reply.body['id']);
}

interface Started {
  readonly state: string;
  readonly completionKey: string;
}

async function start(h: AccessHarness, headers: Record<string, string>, body: Body = {}): Promise<Started> {
  const reply = await call(h, 'POST', '/alert-slack/installs', headers, body);
  assert.equal(reply.status, 200, reply.text);
  return { state: String(reply.body['state']), completionKey: String(reply.body['completionKey']) };
}

function complete(h: AccessHarness, headers: Record<string, string>, started: Started, code = CODE, signal?: AbortSignal): Promise<Reply> {
  return call(h, 'POST', '/alert-slack/installs/complete', headers, { state: started.state, code, completionKey: started.completionKey }, HTTPS, signal);
}

function cancel(h: AccessHarness, headers: Record<string, string>, started: Started): Promise<Reply> {
  return call(h, 'POST', '/alert-slack/installs/cancel', headers, { state: started.state, completionKey: started.completionKey });
}

/** SHA-256 in base64url: what the store keeps of a state, as the record's id, and of a completion key. */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

/** The live record of a round trip, as the store holds it. */
function record(h: AccessHarness, state: string) {
  return h.store.ephemeral.get(SLACK_INSTALL_NAMESPACE, SLACK_INSTALL_KIND, digest(state), new Date(h.now).toISOString());
}

function exchanges(api: SlackMock) {
  return api.received.filter((post) => post.path === '/api/oauth.v2.access');
}

/** The changes that committed: each one's action and the fields it named. */
async function committed(h: AccessHarness): Promise<readonly (readonly [string, unknown])[]> {
  const journal = await h.journal();
  const operation = (entry: Body) => (entry['correlation'] as Body)['operationId'];
  const done = new Set(journal.filter((entry) => entry['eventType'] === 'control.change.completed' && (entry['data'] as Body)['outcome'] === 'committed').map(operation));
  return journal
    .filter((entry) => entry['eventType'] === 'control.change.requested' && done.has(operation(entry)))
    .map((entry) => [String((entry['data'] as Body)['action']), (entry['data'] as Body)['changedFields']] as const);
}

function channelOf(h: AccessHarness, channelId: string): SlackAlertChannel {
  const channel = h.runtime.service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === channelId);
  assert.ok(channel?.kind === 'slack', `no Slack channel ${channelId}`);
  return channel;
}

function slackChannels(h: AccessHarness): readonly SlackAlertChannel[] {
  return h.runtime.service.model().limitsRecords.alertChannels.filter((entry): entry is SlackAlertChannel => entry.kind === 'slack');
}

async function sealedUrl(h: AccessHarness, channel: SlackAlertChannel): Promise<string> {
  const entity = await h.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, channel.channelId);
  assert.ok(entity !== undefined);
  return openAlertField(() => WRAPPER, alertSecretSlot(channel), parseAlertChannelSecrets(entity.body).url);
}

/** Every round trip begun from here on. */
function countBegun(t: TestContext, h: AccessHarness): { readonly count: () => number } {
  let begun = 0;
  const ephemeral = h.runtime.service.store.ephemeral;
  const original = ephemeral.putIfAbsent.bind(ephemeral);
  // node:test restored a case's `t.mock` replacements when the case ended.
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(ephemeral, 'putIfAbsent').mockImplementation((draft: Parameters<typeof ephemeral.putIfAbsent>[0]) => {
    if (draft.kind === SLACK_INSTALL_KIND) begun += 1;
    return original(draft);
  });
  return { count: () => begun };
}

/** A reply Slack holds back until `release` is called. */
function heldReply(body: unknown = slackOauthAccess()): { readonly release: () => void; readonly reply: ReturnType<typeof slackJsonReply> } {
  let release!: () => void;
  const settled = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, reply: { ...(slackJsonReply(body) as Exclude<ReturnType<typeof slackJsonReply>, 'hang'>), after: settled } };
}

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}


describe('Add to Slack: starting', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  let emailId: string;
  before(async () => {
    g = await gateway({ planeEnv: { ...HTTPS_ENV, TOKEDEX_SMTP_HOST: 'smtp.example.test', TOKEDEX_SMTP_FROM: 'alerts@example.test' } });
    owner = await page(g.h);
    const email = await call(g.h, 'POST', '/alert-channels', owner, { kind: 'email', name: 'Finance', addresses: ['ap@outside.example'] });
    assert.equal(email.status, 201, email.text);
    emailId = String(email.body['id']);
  });
  after(async () => {
    await g.close();
  });

  it('refuses while no Slack app is connected', async () => {
    const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, {});
    assert.deepEqual(refusal(reply), [409, 'slack_app_not_connected', {}], reply.text);
    await connect(g.h, owner);
  });

  it('refuses a bearer credential, a sign-in past the step-up window, and one too close to its end to outlast Slack', async (t) => {
    const begun = countBegun(t, g.h);
    const bearer = await call(g.h, 'POST', '/alert-slack/installs', { ...MASTER_AUTH, 'content-type': 'application/json' }, {});
    assert.deepEqual([bearer.status, error(bearer)['code']], [403, 'session_required']);
    const stale = await call(g.h, 'POST', '/alert-slack/installs', await page(g.h, ADMIN_USER, g.h.now - STEP_UP_WINDOW_MS - 1), {});
    assert.deepEqual([stale.status, error(stale)['code']], [403, 'reauthentication_required']);
    // Inside the window at the gate, but with less than five minutes of it left.
    const late = await call(g.h, 'POST', '/alert-slack/installs', await page(g.h, ADMIN_USER, g.h.now - STEP_UP_WINDOW_MS + 4 * MINUTE), {});
    assert.deepEqual([late.status, error(late)['code']], [403, 'reauthentication_required'], late.text);
    assert.equal(begun.count(), 0);
    await start(g.h, await page(g.h, ADMIN_USER, g.h.now - STEP_UP_WINDOW_MS + 6 * MINUTE));
    assert.equal(begun.count(), 1, 'with six minutes left it starts');
  });

  it('refuses a bad name, a filter naming no workspace here, a reconnect sent with a new channel\'s fields, and a missing or email target', async (t) => {
    const begun = countBegun(t, g.h);
    for (const [body, status, code, param] of [
      [{ name: ' ' }, 400, 'validation_failed', 'name'],
      [{ filter: { workspaceIds: ['ws_01J9ZX000000000000000N0NE1'] } }, 400, 'validation_failed', 'filter.workspaceIds[0]'],
      [{ enabled: 'yes' }, 400, 'validation_failed', 'enabled'],
      [{ team: 'T0' }, 400, 'validation_failed', 'team'],
      ...['name', 'enabled', 'filter'].map((field) => [{ reconnect: { channelId: emailId }, [field]: field === 'enabled' ? true : field === 'name' ? 'x' : {} }, 400, 'validation_failed', 'reconnect'] as const),
      [{ reconnect: 'ach_x' }, 400, 'validation_failed', 'reconnect'],
      [{ reconnect: { channelId: 'ach_x' } }, 400, 'validation_failed', 'reconnect.channelId'],
      [{ reconnect: { channelId: 'ach_01J9ZX0000000000000000G0NE' } }, 404, 'not_found', undefined],
      [{ reconnect: { channelId: emailId } }, 400, 'validation_failed', 'reconnect.channelId'],
    ] as const) {
      const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, body);
      assert.deepEqual([reply.status, error(reply)['code'], error(reply)['param']], [status, code, param], `${JSON.stringify(body)}: ${reply.text}`);
    }
    assert.equal(begun.count(), 0);
  });

  it('refuses to reconnect a channel on GovSlack: Add to Slack here runs on commercial Slack', async (t) => {
    const gov = await paste(g.h, owner, 'Gov', slackHookUrl('canaryGovHook', 'hooks.slack-gov.com'));
    const begun = countBegun(t, g.h);
    const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, { reconnect: { channelId: gov } });
    assert.deepEqual([reply.status, error(reply)['code'], error(reply)['param']], [400, 'validation_failed', 'reconnect'], reply.text);
    assert.equal(reply.text.includes('slack-gov') || reply.text.includes('canaryGovHook'), false, reply.text);
    assert.equal(begun.count(), 0);
  });

  it('answers with Slack\'s authorize URL, the state and a completion key, keeping only their digests and journaling nothing', async () => {
    const before = await g.h.store.revision();
    const events = (await g.h.journal()).length;
    const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, { name: 'Finance alerts', enabled: false, filter: { minThreshold: 75 } });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(reply.body).sort(), ['authorizeUrl', 'completionKey', 'object', 'state']);
    assert.equal(reply.body['object'], 'alert_slack_install');
    const started = { state: String(reply.body['state']), completionKey: String(reply.body['completionKey']) };
    assert.match(started.state, /^[A-Za-z0-9_-]{43}$/);
    assert.match(started.completionKey, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(started.state, started.completionKey);
    const authorize = new URL(String(reply.body['authorizeUrl']));
    assert.equal(`${authorize.origin}${authorize.pathname}`, 'https://slack.com/oauth/v2/authorize');
    assert.deepEqual(Object.fromEntries(authorize.searchParams), { client_id: CLIENT_ID, scope: 'incoming-webhook,team:read', redirect_uri: REDIRECT_URL, state: started.state });

    const stored = await record(g.h, started.state);
    assert.ok(stored !== undefined);
    assert.equal(stored.parentId, null);
    assert.equal(stored.expiresAt, new Date(g.h.now + 10 * MINUTE).toISOString());
    const app = g.h.runtime.service.model().limitsRecords.alertSlackApp!;
    assert.deepEqual(stored.body, {
      actor: { kind: 'user', id: ADMIN_USER },
      completionKeyHash: digest(started.completionKey),
      app: { connectionId: app.connectionId, version: app.version },
      redirectUri: REDIRECT_URL,
      target: { kind: 'create', name: 'Finance alerts', enabled: false, filter: { minThreshold: 75, workspaceIds: null, perKeyDefaults: false } },
    });
    const text = JSON.stringify(stored);
    assert.equal(text.includes(started.state) || text.includes(started.completionKey), false, 'neither value is stored');
    assert.deepEqual(await g.h.store.revision(), before, 'nothing durable changed');
    assert.equal((await g.h.journal()).length, events, 'nothing was journaled');
  });

});

describe('Add to Slack: reading a reconnected channel\'s URL', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  let broken = false;
  before(async () => {
    g = await gateway({
      keyWrapper: () => {
        if (broken) throw new Error('cannot read /var/lib/aa/auth/credential-kek.json');
        return WRAPPER;
      },
    });
    owner = await page(g.h);
    await connect(g.h, owner);
  });
  after(async () => {
    await g.close();
  });

  /** Runs `change` as another replica would, between start's read of the model and its read of the sealed record. */
  function between(t: TestContext, change: () => Promise<void>): void {
    const store = g.h.runtime.service.store;
    const original = store.getEntity.bind(store);
    let ran = false;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(store, 'getEntity').mockImplementation(async (namespace: string, kind: string, id: string) => {
      if (kind === ALERT_CHANNEL_SECRET_KIND && !ran) {
        ran = true;
        await change();
      }
      return original(namespace, kind, id);
    });
  }

  it('reads a channel deleted, or its URL replaced, after the model was read as a channel that changed, and says nothing to the operator', async (t) => {
    const deleted = await paste(g.h, owner, 'Deleted');
    const replaced = await paste(g.h, owner, 'Replaced');
    for (const [channelId, change] of [
      [deleted, () => call(g.h, 'DELETE', `/alert-channels/${deleted}`, owner)],
      [replaced, () => call(g.h, 'PATCH', `/alert-channels/${replaced}`, owner, { url: slackHookUrl('canaryReplacedHook') })],
    ] as const) {
      const begun = countBegun(t, g.h);
      between(t, async () => {
        assert.ok((await change()).status < 300);
      });
      const events = (await committed(g.h)).length;
      const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, { reconnect: { channelId } });
      assert.deepEqual([reply.status, error(reply)['code']], [409, 'write_conflict'], reply.text);
      assert.equal(begun.count(), 0);
      assert.equal((await committed(g.h)).length, events + 1, 'only the other replica\'s change');
      vi.restoreAllMocks();
    }
    assert.deepEqual(g.h.warnings.filter((line) => line.includes('Add to Slack')), []);
  });

  it('refuses when the key cannot open the URL, telling the operator once and the caller nothing of it', async (t) => {
    const id = await paste(g.h, owner, 'Locked', slackHookUrl('canaryLockedHook'));
    const begun = countBegun(t, g.h);
    broken = true;
    try {
      const reply = await call(g.h, 'POST', '/alert-slack/installs', owner, { reconnect: { channelId: id } });
      assert.deepEqual([reply.status, error(reply)['code']], [503, 'secret_storage_unavailable'], reply.text);
      assert.equal(reply.text.includes('credential-kek'), false);
    } finally {
      broken = false;
    }
    const lines = g.h.warnings.filter((line) => line.includes('cannot be reconnected through Add to Slack'));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes('canaryLockedHook'), false);
    assert.equal(begun.count(), 0);
  });

});

describe('Add to Slack: completing', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  before(async () => {
    g = await gateway();
    owner = await page(g.h);
    await connect(g.h, owner);
  });
  after(async () => {
    await g.close();
  });



  it('answers anything but the caller\'s own live round trip with its key as expired, telling the operator of another\'s or a wrong key', async () => {
    const started = await start(g.h, owner);
    const exchanged = exchanges(g.api).length;
    const other = await page(g.h, ORG_ADMIN);
    const forged = (await start(g.h, owner)).completionKey;
    for (const [headers, body, warning] of [
      [owner, { ...started, state: 'u'.repeat(43) }, undefined],
      [other, started, 'named another person\'s round trip'],
      [owner, { ...started, completionKey: forged }, 'presented the wrong completion key'],
      // A state read from a log, with a code the reader got by authorizing the app themselves.
      [owner, { ...started, completionKey: forged, code: 'foreign-code.9' }, 'presented the wrong completion key'],
    ] as const) {
      const warned = g.h.warnings.length;
      const reply = await call(g.h, 'POST', '/alert-slack/installs/complete', headers, { code: CODE, ...body });
      assert.deepEqual(refusal(reply), [410, 'slack_install_expired', {}], reply.text);
      const lines = g.h.warnings.slice(warned);
      assert.deepEqual(lines.map((line) => line.includes(warning ?? '\u0000')), warning === undefined ? [] : [true]);
      for (const line of lines) assert.equal([started.state, started.completionKey, forged, CODE].some((value) => line.includes(value)), false, line);
    }
    // A key missing, or not of the shape start makes, is refused by its field before anything is read.
    for (const completionKey of [undefined, 'short', `${started.completionKey}x`]) {
      const reply = await call(g.h, 'POST', '/alert-slack/installs/complete', owner, { state: started.state, code: CODE, completionKey });
      assert.deepEqual([reply.status, error(reply)['code'], error(reply)['param']], [400, 'validation_failed', 'completionKey']);
    }
    assert.equal(exchanges(g.api).length, exchanged, 'none cost an exchange');
    assert.ok((await record(g.h, started.state)) !== undefined, 'nothing used it up');
    assert.equal((await complete(g.h, owner, started)).status, 201, 'its own tab still finishes');
  });

  it('refuses a round trip past its ten minutes', async () => {
    const started = await start(g.h, owner);
    g.h.now += 10 * MINUTE + 1;
    try {
      assert.deepEqual(refusal(await complete(g.h, await page(g.h), started)), [410, 'slack_install_expired', {}]);
    } finally {
      g.h.now -= 10 * MINUTE + 1;
    }
  });

  it('answers a stored round trip not of the shape start writes as expired, asking Slack nothing, and cancels it alike', async () => {
    const app = g.h.runtime.service.model().limitsRecords.alertSlackApp!;
    const completionKey = randomBytes(32).toString('base64url');
    const create = { kind: 'create', name: null, enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } };
    const written = {
      actor: { kind: 'user', id: ADMIN_USER },
      completionKeyHash: digest(completionKey),
      app: { connectionId: app.connectionId, version: app.version },
      redirectUri: REDIRECT_URL,
      target: create,
    };
    const stored = async (body: Body): Promise<Started> => {
      const state = randomBytes(32).toString('base64url');
      const put = await g.h.store.ephemeral.putIfAbsent({
        namespace: SLACK_INSTALL_NAMESPACE,
        kind: SLACK_INSTALL_KIND,
        id: digest(state),
        parentId: null,
        body: body as Record<string, AccessJson>,
        expiresAt: new Date(g.h.now + 10 * MINUTE).toISOString(),
      });
      assert.ok(put !== undefined);
      return { state, completionKey };
    };
    const exchanged = exchanges(g.api).length;
    for (const [what, body] of [
      ['an actor of no kind', { ...written, actor: { kind: 'robot', id: ADMIN_USER } }],
      ['a key digest of another shape', { ...written, completionKeyHash: 'not-a-digest' }],
      ['a connection id of another shape', { ...written, app: { ...written.app, connectionId: 'not-a-connection' } }],
      ['a target of no kind', { ...written, target: { ...create, kind: 'move' } }],
      ['a filter of no shape', { ...written, target: { ...create, filter: { ...create.filter, minThreshold: 0 } } }],
    ] as const) {
      const started = await stored(body);
      assert.deepEqual(refusal(await complete(g.h, owner, started)), [410, 'slack_install_expired', {}], what);
      assert.equal((await cancel(g.h, owner, started)).status, 204, what);
    }
    assert.equal(exchanges(g.api).length, exchanged, 'none cost an exchange');
    // The same record, of the shape start writes, finishes.
    assert.equal((await complete(g.h, owner, await stored(written))).status, 201);
  });

  it('refuses a sign-in past the window with the round trip intact, and finishes after the person confirms it is them', async () => {
    // Signed in nearly five minutes ago: enough to start, not to come back five minutes later.
    const signedIn = await page(g.h, ADMIN_USER, g.h.now - 5 * MINUTE + 1_000);
    const started = await start(g.h, signedIn);
    g.h.now += 5 * MINUTE + 2_000;
    try {
      const exchanged = exchanges(g.api).length;
      const stale = await complete(g.h, signedIn, started);
      assert.deepEqual([stale.status, error(stale)['code']], [403, 'reauthentication_required']);
      assert.ok((await record(g.h, started.state)) !== undefined, 'the round trip is intact');
      // A confirmation issues a new session for the same person.
      assert.equal((await complete(g.h, await page(g.h), started)).status, 201);
      assert.equal(exchanges(g.api).length, exchanged + 1);
    } finally {
      g.h.now -= 5 * MINUTE + 2_000;
    }
  });


  it('uses the round trip up without asking Slack when opening the Client Secret leaves the sign-in too little of its window, telling the operator', async (t) => {
    const signedIn = g.h.now;
    const headers = await page(g.h, ADMIN_USER, signedIn);
    const started = await start(g.h, headers);
    // Enough left to read the round trip; then a key slow to open the secret takes most of it.
    g.h.now = signedIn + 10 * MINUTE - 80_000;
    const store = g.h.runtime.service.store;
    const original = store.getEntity.bind(store);
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(store, 'getEntity').mockImplementation((namespace: string, kind: string, id: string) => {
      if (kind === ALERT_SLACK_APP_SECRET_KIND) g.h.now += 40_000;
      return original(namespace, kind, id);
    });
    try {
      const exchanged = exchanges(g.api).length;
      const warned = g.h.warnings.length;
      const late = await complete(g.h, headers, started);
      assert.deepEqual(refusal(late), [410, 'slack_install_expired', {}], late.text);
      assert.equal(exchanges(g.api).length, exchanged, 'Slack made no webhook');
      assert.equal(await record(g.h, started.state), undefined, 'used up');
      assert.deepEqual(g.h.warnings.slice(warned).map((line) => line.includes('would not outlast the exchange')), [true]);
    } finally {
      g.h.now = signedIn;
    }
  });


  it('cancels only the caller\'s own round trip with its key, answering the same whatever it finds and needing no fresh sign-in', async () => {
    const started = await start(g.h, owner);
    const other = await page(g.h, ORG_ADMIN);
    for (const [headers, body] of [
      [owner, { ...started, completionKey: (await start(g.h, owner)).completionKey }],
      [other, started],
      [owner, { ...started, state: 'u'.repeat(43) }],
    ] as const) {
      const reply = await cancel(g.h, headers, body);
      assert.deepEqual([reply.status, reply.text, reply.headers.get('cache-control')], [204, '', 'no-store']);
      assert.ok((await record(g.h, started.state)) !== undefined, 'left as it was');
    }
    const stale = await page(g.h, ADMIN_USER, g.h.now - STEP_UP_WINDOW_MS - 1);
    const reply = await cancel(g.h, stale, started);
    assert.equal(reply.status, 204);
    assert.equal(await record(g.h, started.state), undefined, 'burned');
    assert.deepEqual(refusal(await complete(g.h, owner, started)), [410, 'slack_install_expired', {}]);
    assert.equal((await cancel(g.h, owner, started)).status, 204, 'and again, the same');
  });
});

describe('Add to Slack: what changed while the person was in Slack', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  let broken = false;
  before(async () => {
    g = await gateway({
      keyWrapper: () => {
        if (broken) throw new Error('cannot read /var/lib/aa/auth/credential-kek.json');
        return WRAPPER;
      },
    });
    owner = await page(g.h);
    await connect(g.h, owner);
  });
  after(async () => {
    await g.close();
  });

  it('refuses when the app\'s credentials were replaced, it was disconnected, or another connected after it, before asking Slack', async () => {
    const exchanged = exchanges(g.api).length;
    const disconnect = async (): Promise<void> => {
      assert.equal((await call(g.h, 'DELETE', '/alert-slack/app', owner)).status, 204);
    };
    for (const change of [
      () => connect(g.h, owner, CLIENT_ID, 'canaryRotatedSecret0b1c2d'),
      disconnect,
      // Disconnected and connected again: version 1 once more, on another connection.
      async () => {
        await disconnect();
        await connect(g.h, owner);
      },
    ]) {
      if (g.h.runtime.service.model().limitsRecords.alertSlackApp === null) await connect(g.h, owner);
      const before = g.h.runtime.service.model().limitsRecords.alertSlackApp!;
      const started = await start(g.h, owner);
      await change();
      const now = g.h.runtime.service.model().limitsRecords.alertSlackApp;
      assert.ok(now === null || now.connectionId !== before.connectionId || now.version !== before.version);
      const reply = await complete(g.h, owner, started);
      assert.deepEqual(refusal(reply), [409, 'slack_app_changed', {}], reply.text);
      assert.equal(await record(g.h, started.state), undefined, 'used up');
    }
    assert.equal(g.h.runtime.service.model().limitsRecords.alertSlackApp?.version, 1, 'the last change reconnected at version 1');
    assert.equal(exchanges(g.api).length, exchanged);
  });

  it('refuses a round trip started under another public URL', async () => {
    const app = g.h.runtime.service.model().limitsRecords.alertSlackApp!;
    const started = await createSlackInstallStore(g.h.store.ephemeral).begin({
      actor: { kind: 'user', id: ADMIN_USER },
      app: { connectionId: app.connectionId, version: app.version },
      redirectUri: 'https://old.example.com/alerts/slack/',
      target: { kind: 'create', name: null, enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } },
    }, g.h.now);
    assert.deepEqual(refusal(await complete(g.h, owner, started)), [409, 'slack_app_changed', {}]);
  });

  it('reads a sealed secret replaced after the model was read as the app changing, and says nothing to the operator', async (t) => {
    const started = await start(g.h, owner);
    const store = g.h.runtime.service.store;
    const original = store.getEntity.bind(store);
    let raced = false;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(store, 'getEntity').mockImplementation(async (namespace: string, kind: string, id: string) => {
      if (kind === ALERT_SLACK_APP_SECRET_KIND && !raced) {
        raced = true;
        await connect(g.h, owner, CLIENT_ID, 'canaryRacingSecret7e8f9a');
      }
      return original(namespace, kind, id);
    });
    const exchanged = exchanges(g.api).length;
    const reply = await complete(g.h, owner, started);
    assert.deepEqual(refusal(reply), [409, 'slack_app_changed', {}], reply.text);
    assert.equal(raced, true);
    assert.equal(exchanges(g.api).length, exchanged);
    assert.deepEqual(g.h.warnings.filter((line) => line.includes('Client Secret')), []);
  });

  it('refuses when the key cannot open the app\'s secret, telling the operator once', async () => {
    const started = await start(g.h, owner);
    broken = true;
    try {
      const reply = await complete(g.h, owner, started);
      assert.deepEqual([reply.status, error(reply)['code']], [503, 'secret_storage_unavailable'], reply.text);
      assert.equal(reply.text.includes('credential-kek'), false);
    } finally {
      broken = false;
    }
    const lines = g.h.warnings.filter((line) => line.includes('Client Secret could not be opened'));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes(CLIENT_SECRET), false);
  });

  it('reads the app\'s sealed secret gone while the app is as it was as damage, not a change, and tells the operator', async () => {
    const started = await start(g.h, owner);
    const sealed = (await g.h.store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_SECRET_KIND, 'set_default'))!;
    await g.h.store.commit(randomUUID(), [{ op: 'purge_entity', namespace: LIMITS_NAMESPACE, kind: ALERT_SLACK_APP_SECRET_KIND, id: 'set_default', expectedRevision: sealed.recordRevision }]);
    const warned = g.h.warnings.filter((line) => line.includes('Client Secret could not be opened')).length;
    const exchanged = exchanges(g.api).length;
    const reply = await complete(g.h, owner, started);
    assert.deepEqual([reply.status, error(reply)['code']], [503, 'secret_storage_unavailable'], reply.text);
    assert.equal(g.h.warnings.filter((line) => line.includes('Client Secret could not be opened')).length, warned + 1);
    assert.equal(exchanges(g.api).length, exchanged);
    // Connecting again writes a new sealed secret, and Add to Slack runs.
    await connect(g.h, owner);
    assert.equal((await complete(g.h, owner, await start(g.h, owner))).status, 201);
  });

  it('refuses a reconnect whose channel was deleted or had its URL replaced since start, before asking Slack', async () => {
    const exchanged = exchanges(g.api).length;
    for (const [change, status, code] of [
      [(id: string) => call(g.h, 'DELETE', `/alert-channels/${id}`, owner), 404, 'not_found'],
      [(id: string) => call(g.h, 'PATCH', `/alert-channels/${id}`, owner, { url: slackHookUrl('canaryMovedOn') }), 409, 'write_conflict'],
    ] as const) {
      const id = await paste(g.h, owner, 'Moving');
      const started = await start(g.h, owner, { reconnect: { channelId: id } });
      assert.ok((await change(id)).status < 300);
      const reply = await complete(g.h, owner, started);
      assert.deepEqual(refusal(reply), [status, code, {}], reply.text);
      assert.equal(await record(g.h, started.state), undefined, 'used up');
      if (status === 409) assert.equal((await call(g.h, 'DELETE', `/alert-channels/${id}`, owner)).status, 204);
    }
    assert.equal(exchanges(g.api).length, exchanged);
  });

  it('refuses once the public URL is no longer https, or is unset, by its reason', async () => {
    const { TOKEDEX_PUBLIC_URL: _unset, ...unsetEnv } = PLANE_ENV;
    for (const [env, origin, reason] of [[PLANE_ENV, 'http://gateway.test', 'public_url_not_https'], [unsetEnv, 'http://127.0.0.1', 'public_url_unset']] as const) {
      const other = await gateway({ planeEnv: env });
      try {
        const headers = await signIn(other.h, ADMIN_USER, undefined, origin);
        // A round trip an https replica started, finished on one without it.
        const started = await createSlackInstallStore(other.h.store.ephemeral).begin({
          actor: { kind: 'user', id: ADMIN_USER },
          app: { connectionId: 'Q2FuYXJ5Q29ubmVjdGlvbg', version: 1 },
          redirectUri: REDIRECT_URL,
          target: { kind: 'create', name: null, enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false } },
        }, other.h.now);
        const reply = await call(other.h, 'POST', '/alert-slack/installs/complete', headers, { ...started, code: CODE }, origin);
        assert.deepEqual(refusal(reply), [409, 'slack_install_unavailable', { reason }], reply.text);
        assert.equal(exchanges(other.api).length, 0);
      } finally {
        await other.close();
      }
    }
  });
});


describe('Add to Slack: Slack\'s answers', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  before(async () => {
    g = await gateway();
    owner = await page(g.h);
    await connect(g.h, owner);
  });
  after(async () => {
    await g.close();
  });


  it('refuses a webhook it cannot keep, saying it is left in Slack and where to remove it, and keeps nothing', async () => {
    const count = slackChannels(g.h).length;
    for (const url of ['https://hooks.slack.com/services/T0/B0/x?token=canaryQuery', slackHookUrl('canaryGovReply', 'hooks.slack-gov.com')]) {
      g.api.respond = () => slackJsonReply(slackOauthAccess(url));
      const answer = await complete(g.h, owner, await start(g.h, owner));
      assert.deepEqual(refusal(answer), [502, 'slack_install_failed', { reason: 'malformed_reply', slackWebhookLeft: true, manageUrl: 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks' }], answer.text);
      assert.equal(answer.text.includes('canary'), false, answer.text);
    }
    assert.equal(slackChannels(g.h).length, count);
  });

  it('says the webhook is left in Slack when the write fails on a fault, telling the operator of a store outage as any request does', async () => {
    const coordinator = g.h.coordinator as { runMutation: MutationCoordinator['runMutation'] };
    const runMutation = coordinator.runMutation;
    const count = slackChannels(g.h).length;
    for (const [fault, code] of [
      [new AccessStoreUnavailableError('canaryStoreFault: the access store is locked'), 'access_store_unavailable'],
      [new AuditUnavailableError('journal_degraded'), 'AuditUnavailable'],
    ] as const) {
      // Slack takes the code and makes the webhook; the write that follows fails.
      g.api.respond = () => {
        coordinator.runMutation = async () => {
          throw fault;
        };
        return slackJsonReply(slackOauthAccess());
      };
      try {
        const answer = await complete(g.h, owner, await start(g.h, owner));
        assert.deepEqual(refusal(answer), [503, code, { slackWebhookLeft: true, manageUrl: 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks' }], answer.text);
        assert.equal(answer.text.includes('canaryStoreFault'), false, answer.text);
      } finally {
        coordinator.runMutation = runMutation;
        g.api.respond = () => slackJsonReply(slackOauthAccess());
      }
    }
    assert.equal(slackChannels(g.h).length, count);
    const outage = g.h.warnings.filter((line) => line.includes('while the access store cannot be read or written'));
    assert.equal(outage.length, 1);
    assert.match(outage[0]!, /canaryStoreFault/);
  });

  it('fails closed when slack.com is not one the mock takes: nothing reaches the network', async () => {
    const closed = await gateway({ api: startSlackMock() });
    try {
      const headers = await page(closed.h);
      await connect(closed.h, headers);
      const answer = await complete(closed.h, headers, await start(closed.h, headers));
      assert.deepEqual(refusal(answer), [502, 'slack_install_failed', { reason: 'unreachable' }], answer.text);
      assert.equal(slackChannels(closed.h).length, 0);
    } finally {
      await closed.close();
    }
  });
});

describe('Add to Slack: the channel limit', () => {
  let g: Gateway;
  let owner: Record<string, string>;
  before(async () => {
    g = await gateway();
    owner = await page(g.h);
    await connect(g.h, owner);
    for (let index = 0; index < 9; index += 1) await paste(g.h, owner, `Channel ${index}`);
  });
  after(async () => {
    await g.close();
  });

  it('refuses before asking Slack when another create took the last slot after start', async () => {
    const started = await start(g.h, owner);
    const last = await paste(g.h, owner, 'Tenth');
    const exchanged = exchanges(g.api).length;
    const answer = await complete(g.h, owner, started);
    assert.deepEqual(refusal(answer), [400, 'validation_failed', {}], answer.text);
    assert.equal(exchanges(g.api).length, exchanged);
    assert.equal(await record(g.h, started.state), undefined);
    const full = await call(g.h, 'POST', '/alert-slack/installs', owner, {});
    assert.deepEqual([full.status, error(full)['code']], [400, 'validation_failed'], 'and start refuses at the limit');
    assert.equal((await call(g.h, 'DELETE', `/alert-channels/${last}`, owner)).status, 204);
  });


  it('says the webhook is left in Slack when a reconnected channel\'s URL is replaced during the exchange', async () => {
    const id = await paste(g.h, owner, 'Racing');
    const held = heldReply();
    g.api.respond = () => held.reply;
    const exchanged = exchanges(g.api).length;
    const finishing = complete(g.h, owner, await start(g.h, owner, { reconnect: { channelId: id } }));
    await until(() => exchanges(g.api).length === exchanged + 1);
    assert.equal((await call(g.h, 'PATCH', `/alert-channels/${id}`, owner, { url: slackHookUrl('canaryRacedHook') })).status, 200);
    held.release();
    const answer = await finishing;
    assert.deepEqual(refusal(answer), [409, 'write_conflict', { slackWebhookLeft: true, manageUrl: 'https://api.slack.com/apps/A0CANARYAPP/incoming-webhooks' }], answer.text);
    assert.equal(shown(answer, 'reconnect'), `The connection changed while it was being reconnected, so it was not reconnected. Reopen it, then choose Reconnect again.${WEBHOOK_LEFT}`);
    assert.equal(await sealedUrl(g.h, channelOf(g.h, id)), slackHookUrl('canaryRacedHook'), 'the URL that won stays');
    g.api.respond = () => slackJsonReply(slackOauthAccess());
  });
});

describe('Add to Slack: what the settings and channels say of the app', () => {
  it('names the app as Slack named it, until other credentials connect, and a pasted URL clears a channel\'s Slack block while a rename keeps it', async () => {
    const g = await gateway();
    try {
      const owner = await page(g.h);
      await connect(g.h, owner);
      const settings = async () => ((await call(g.h, 'GET', '/alert-settings', owner)).body['slack'] as Body);
      assert.equal(((await settings())['app'] as Body)['seenAs'], null, 'no channel was added through it yet');
      assert.deepEqual((await settings())['install'], { available: true });

      const added = await complete(g.h, owner, await start(g.h, owner));
      assert.equal(added.status, 201, added.text);
      const id = String(added.body['id']);
      assert.deepEqual(((await settings())['app'] as Body)['seenAs'], { appId: 'A0CANARYAPP', teamName: 'Canary Team' });

      // A rename leaves where it posts alone.
      const renamed = await call(g.h, 'PATCH', `/alert-channels/${id}`, owner, { name: 'Renamed' });
      assert.equal(renamed.status, 200, renamed.text);
      assert.equal((renamed.body['slack'] as Body)['channelName'], 'alerts');

      // Other credentials: the channel was added through a previous app.
      await connect(g.h, owner, '1111111111.2222222222');
      assert.equal(((await settings())['app'] as Body)['seenAs'], null);
      const listed = (await call(g.h, 'GET', `/alert-channels/${id}`, owner)).body;
      assert.equal((listed['slack'] as Body)['currentApp'], false);

      const pasted = await call(g.h, 'PATCH', `/alert-channels/${id}`, owner, { url: slackHookUrl('canaryRepasted') });
      assert.equal(pasted.status, 200, pasted.text);
      assert.equal(pasted.body['slack'], null, 'a pasted URL could point anywhere');
      assert.equal(channelOf(g.h, id).slack, null);
    } finally {
      await g.close();
    }
  });

});
