// The Slack app routes through the assembled root, on a gateway whose public
// URL is https, as Add to Slack needs.
//
// Only an alert administrator in a dashboard session, signed in recently,
// connects, replaces or disconnects the app: no bearer credential, no
// management key's session, no page on another origin. The Client Secret is
// sealed under the app's connection and version and never comes back out, in
// a reply, a refusal or the journal, which names the fields a change made.
// Disconnecting removes the sealed record with the app, and the channels
// already added keep posting. An app this build cannot read is still
// disconnected, or connected over as a new app by new credentials, but never
// by a connect with `If-None-Match: *`. The delivery settings say
// whether Add to Slack runs, what Slack app to make, and which one is
// connected, in every state.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { SLACK_CREATE_APP_PREFIX } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import type { AccessStore, StoredEntity } from '@tokedex/ports';
import {
  ADMIN_USER,
  MASTER_AUTH,
  PLANE_ENV,
  T0,
  accessHarness,
  assignmentEntity,
  mintManagementKey,
  seedIdentity,
  signIn,
  userEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { createKekKeyWrapper } from '../../control-plane/kek-custody.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { parseAlertSlackAppSecrets } from '../../limits/alert-slack-app.js';
import { ALERT_SLACK_APP_ID, ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_SECRET_KIND, LIMITS_NAMESPACE, type AlertSlackApp } from '../../limits/entities.js';
import { startSlackMock, type SlackMock } from './alerts.fixtures.js';
import { openAlertField, slackAppSecretBinding } from './channel-secrets.js';
import type { SlackAppManifest } from './slack-manifest.js';

type Body = Record<string, unknown>;

const HTTPS = 'https://gateway.test';
const HTTPS_ENV = { ...PLANE_ENV, TOKEDEX_PUBLIC_URL: HTTPS };
const REDIRECT_URL = `${HTTPS}/alerts/slack/`;
const ORG_VIEWER: `usr_${string}` = 'usr_01J9ZX0000000000000000VW01';
const ORG_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000ADM2';

const CLIENT_ID = '1234567890.9876543210';
// Distinctive values no reply, refusal or journal line may repeat.
const CLIENT_SECRET = 'canaryClientSecret5d0e7a19';
const OTHER_SECRET = 'canaryOtherSecret80c1f2aa';

async function seed(store: AccessStore): Promise<void> {
  await seedIdentity(store);
  await store.commit(randomUUID(), [
    { op: 'put_entity', entity: userEntity(ORG_VIEWER, 'Val'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA12', ORG_VIEWER, 'viewer'), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(ORG_ADMIN, 'Ari'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA11', ORG_ADMIN, 'admin'), expectedRevision: null },
  ]);
}

interface Reply {
  readonly status: number;
  readonly body: Body;
  readonly text: string;
  readonly headers: Headers;
}

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown, origin = HTTPS): Promise<Reply> {
  const response = await harness.request(`/control/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, origin);
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body), text, headers: response.headers };
}

function code(reply: Reply): string | undefined {
  return (reply.body['error'] as { code?: string } | undefined)?.code;
}

function param(reply: Reply): string | undefined {
  return (reply.body['error'] as { param?: string } | undefined)?.param;
}

/** A page at the https public URL, signed in. */
function page(harness: AccessHarness, userId: `usr_${string}` | null = ADMIN_USER, authenticatedAt?: number): Promise<Record<string, string>> {
  return signIn(harness, userId, authenticatedAt, HTTPS);
}

/** The changes that committed: each one's action and the fields it named. */
async function committed(harness: AccessHarness): Promise<readonly (readonly [string, unknown])[]> {
  const journal = await harness.journal();
  const operation = (record: Body) => (record['correlation'] as Body)['operationId'];
  const done = new Set(journal.filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as Body)['outcome'] === 'committed').map(operation));
  return journal
    .filter((record) => record['eventType'] === 'control.change.requested' && done.has(operation(record)))
    .map((record) => [String((record['data'] as Body)['action']), (record['data'] as Body)['changedFields']] as const);
}

function connected(harness: AccessHarness): AlertSlackApp {
  const app = harness.runtime.service.model().limitsRecords.alertSlackApp;
  assert.ok(app !== null, 'an app is connected');
  return app;
}

async function sealedSecret(harness: AccessHarness) {
  const entity = await harness.store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID);
  return entity === undefined ? undefined : { revision: entity.recordRevision, secrets: parseAlertSlackAppSecrets(entity.body) };
}

/** The manifest a Create New App link carries. */
function manifestOf(link: unknown): SlackAppManifest {
  assert.equal(typeof link, 'string');
  assert.ok(String(link).startsWith(SLACK_CREATE_APP_PREFIX), String(link));
  return JSON.parse(decodeURIComponent(String(link).slice(SLACK_CREATE_APP_PREFIX.length))) as SlackAppManifest;
}

async function settings(harness: AccessHarness, headers: Record<string, string>, origin = HTTPS): Promise<Body> {
  const reply = await call(harness, 'GET', '/alert-settings', headers, undefined, origin);
  assert.equal(reply.status, 200, reply.text);
  return reply.body['slack'] as Body;
}

describe('the Slack app: who may connect it', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness({ seed, planeEnv: HTTPS_ENV, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } });
  });
  after(async () => {
    await harness.close();
  });

  const credentials = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

  it('refuses every bearer credential and a management key\'s session, whichever change it asks for', async () => {
    const adminKey = await mintManagementKey(harness, [{ permissions: ['settings.manage', 'spend.read', 'budgets.read'], scope: {} }]);
    const exchanged = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: HTTPS, 'content-type': 'application/json' }, body: JSON.stringify({ credential: adminKey.token }) }, HTTPS);
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const keySession = { cookie: exchanged.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': String(((await exchanged.json()) as Body)['csrfToken']), origin: HTTPS, 'content-type': 'application/json' };
    for (const [who, headers] of [
      ['master key', { ...MASTER_AUTH, 'content-type': 'application/json' }],
      ['admin key', { authorization: `Bearer ${adminKey.token}`, 'content-type': 'application/json' }],
      ['admin key session', keySession],
    ] as const) {
      for (const [method, body] of [['PUT', credentials], ['DELETE', undefined]] as const) {
        const reply = await call(harness, method, '/alert-slack/app', headers, body);
        assert.deepEqual([reply.status, code(reply)], [403, 'session_required'], `${who} ${method}: ${reply.text}`);
        assert.equal(reply.text.includes(CLIENT_SECRET), false);
      }
    }
    assert.equal(harness.runtime.service.model().limitsRecords.alertSlackApp, null);
  });

  it('refuses a person who may not administer alerts, a page on another origin, and a request without its CSRF token', async () => {
    const viewer = await call(harness, 'PUT', '/alert-slack/app', await page(harness, ORG_VIEWER), credentials);
    assert.deepEqual([viewer.status, code(viewer)], [403, 'permission_denied']);
    const owner = await page(harness);
    const { 'x-tokedex-csrf': _csrf, ...withoutCsrf } = owner;
    for (const headers of [withoutCsrf, { ...owner, origin: 'http://gateway.test' }, { ...owner, origin: 'https://elsewhere.example' }]) {
      const reply = await call(harness, 'PUT', '/alert-slack/app', headers, credentials);
      assert.deepEqual([reply.status, code(reply)], [403, 'csrf_failed'], reply.text);
    }
    assert.equal(harness.runtime.service.model().limitsRecords.alertSlackApp, null);
  });

  it('needs a sign-in within the step-up window to connect or disconnect, but not to read the settings', async () => {
    const stale = await page(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    for (const [method, body] of [['PUT', credentials], ['DELETE', undefined]] as const) {
      const reply = await call(harness, method, '/alert-slack/app', stale, body);
      assert.deepEqual([reply.status, code(reply)], [403, 'reauthentication_required'], `${method}: ${reply.text}`);
    }
    assert.equal((await call(harness, 'GET', '/alert-settings', stale)).status, 200);
    assert.equal((await call(harness, 'PUT', '/alert-slack/app', await page(harness, ORG_ADMIN), credentials)).status, 200, 'an org admin connects one');
  });
});

describe('the Slack app: connected, replaced and disconnected', () => {
  let harness: AccessHarness;
  let slack: SlackMock;
  const wrapper = new InMemoryKeyWrapper();
  const keyWrapper = () => wrapper;
  before(async () => {
    slack = startSlackMock();
    harness = await accessHarness({ seed, planeEnv: HTTPS_ENV, alerts: { keyWrapper, slackDispatcher: slack.dispatcher } });
  });
  after(async () => {
    await harness.close();
    await slack.close();
  });

  it('connects an app, sealing its Client Secret under the connection, and shows everything but the secret', async () => {
    const owner = await page(harness);
    const before = (await committed(harness)).length;
    const reply = await call(harness, 'PUT', '/alert-slack/app', owner, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.deepEqual(reply.body, {
      object: 'alert_slack_app',
      clientId: CLIENT_ID,
      redirectUrl: REDIRECT_URL,
      redirectCurrent: true,
      connectedBy: { kind: 'user', id: ADMIN_USER, displayName: 'Ada', current: true },
      updatedAt: new Date(harness.now).toISOString(),
      // No channel has been added through it yet, so Slack has not named it.
      seenAs: null,
    });
    const app = connected(harness);
    assert.match(app.connectionId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(app.version, 1);
    const sealed = (await sealedSecret(harness))!;
    assert.equal(await openAlertField(keyWrapper, slackAppSecretBinding(app), sealed.secrets.clientSecret), CLIENT_SECRET);
    assert.equal(JSON.stringify(sealed).includes(CLIENT_SECRET), false, 'sealed at rest');
    assert.deepEqual((await committed(harness)).slice(before), [['alert_slack_app.set', ['alertSlackApp', 'alertSlackAppSecret']]]);
    assert.equal(JSON.stringify(await harness.journal()).includes(CLIENT_SECRET), false);
    const { object: _object, ...block } = reply.body;
    assert.deepEqual((await settings(harness, owner))['app'], block, 'the settings show the same app');
  });

  it('replaces the secret on the same connection, moving its version, and names a new Client ID as a change of app', async () => {
    const owner = await page(harness);
    const first = connected(harness);
    const before = (await committed(harness)).length;
    const rotated = await call(harness, 'PUT', '/alert-slack/app', owner, { clientId: first.clientId, clientSecret: OTHER_SECRET });
    assert.equal(rotated.status, 200, rotated.text);
    const second = connected(harness);
    assert.deepEqual([second.connectionId, second.version], [first.connectionId, first.version + 1]);
    const sealed = (await sealedSecret(harness))!;
    assert.equal(await openAlertField(keyWrapper, slackAppSecretBinding(second), sealed.secrets.clientSecret), OTHER_SECRET);
    assert.equal(sealed.revision, 2, 'written over the sealed record, not beside it');

    const moved = await call(harness, 'PUT', '/alert-slack/app', owner, { clientId: '1111111111.2222222222', clientSecret: CLIENT_SECRET });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual([connected(harness).connectionId, connected(harness).version], [first.connectionId, first.version + 2]);
    assert.deepEqual((await committed(harness)).slice(before), [
      ['alert_slack_app.set', ['alertSlackAppSecret']],
      ['alert_slack_app.set', ['alertSlackApp', 'alertSlackAppSecret']],
    ]);
  });

  it('refuses the second of two secrets sealed for the same version, rather than store one that would not open', async () => {
    const owner = await page(harness);
    const replies = await Promise.all([CLIENT_SECRET, OTHER_SECRET].map((clientSecret) => call(harness, 'PUT', '/alert-slack/app', owner, { clientId: CLIENT_ID, clientSecret })));
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409], replies.map((reply) => reply.text).join('\n'));
    assert.equal(code(replies.find((reply) => reply.status === 409)!), 'write_conflict');
    const won = replies.findIndex((reply) => reply.status === 200) === 0 ? CLIENT_SECRET : OTHER_SECRET;
    assert.equal(await openAlertField(keyWrapper, slackAppSecretBinding(connected(harness)), (await sealedSecret(harness))!.secrets.clientSecret), won);
  });

  it('refuses a Client ID or Client Secret that is not one Slack issues, and every other field, repeating no value', async () => {
    const owner = await page(harness);
    const before = (await committed(harness)).length;
    const version = connected(harness).version;
    for (const [body, field] of [
      [{ clientId: undefined }, 'clientId'],
      [{ clientId: 'A0123456789' }, 'clientId'],
      [{ clientId: `${CLIENT_ID}.1` }, 'clientId'],
      [{ clientId: 1234567890.987 }, 'clientId'],
      [{ clientSecret: undefined }, 'clientSecret'],
      [{ clientSecret: 'shortSecret' }, 'clientSecret'],
      [{ clientSecret: `${CLIENT_SECRET}-x` }, 'clientSecret'],
      [{ clientSecret: `${CLIENT_SECRET}\n` }, 'clientSecret'],
      [{ signingSecret: CLIENT_SECRET }, 'signingSecret'],
    ] as const) {
      const reply = await call(harness, 'PUT', '/alert-slack/app', owner, { clientId: CLIENT_ID, clientSecret: OTHER_SECRET, ...body });
      assert.deepEqual([reply.status, code(reply), param(reply)], [400, 'validation_failed', field], `${JSON.stringify(body)}: ${reply.text}`);
      assert.equal(reply.text.includes(CLIENT_SECRET) || reply.text.includes(OTHER_SECRET), false, reply.text);
    }
    assert.equal((await committed(harness)).length, before, 'nothing refused was journaled');
    assert.equal(connected(harness).version, version);
  });


  it('connects with If-None-Match: * only where no app is, so a connect never replaces one another administrator just connected', async () => {
    const owner = await page(harness);
    const onlyNew = { ...owner, 'if-none-match': '*' };
    const present = connected(harness);
    const before = (await committed(harness)).length;
    const refused = await call(harness, 'PUT', '/alert-slack/app', onlyNew, { clientId: '1111111111.2222222222', clientSecret: OTHER_SECRET });
    assert.deepEqual([refused.status, code(refused)], [409, 'slack_app_already_connected'], refused.text);
    assert.equal(refused.text.includes(OTHER_SECRET), false, refused.text);
    assert.deepEqual([connected(harness).clientId, connected(harness).version], [present.clientId, present.version], 'the app connected stays as it was');
    assert.equal((await committed(harness)).length, before, 'nothing refused was journaled');

    // Two administrators connecting at once: the second finds the first's app, whichever commits first.
    assert.equal((await call(harness, 'DELETE', '/alert-slack/app', owner)).status, 204);
    const replies = await Promise.all(
      [[CLIENT_ID, CLIENT_SECRET], ['1111111111.2222222222', OTHER_SECRET]].map(([clientId, clientSecret]) => call(harness, 'PUT', '/alert-slack/app', onlyNew, { clientId, clientSecret })),
    );
    assert.deepEqual(replies.map((reply) => [reply.status, code(reply) ?? null]).sort(), [[200, null], [409, 'slack_app_already_connected']], replies.map((reply) => reply.text).join('\n'));
    const won = replies.find((reply) => reply.status === 200)!;
    assert.deepEqual([connected(harness).clientId, connected(harness).version], [won.body['clientId'], 1]);
  });
});

describe('the Slack app: a record this build cannot read', () => {
  const wrapper = new InMemoryKeyWrapper();
  const keyWrapper = () => wrapper;

  function limitsEntity(kind: string, body: Record<string, unknown>): Omit<StoredEntity, 'recordRevision'> {
    const at = new Date(T0).toISOString();
    return { namespace: LIMITS_NAMESPACE, kind, id: ALERT_SLACK_APP_ID, uniqueKey: null, parentId: null, status: null, body: body as StoredEntity['body'], createdAt: at, updatedAt: at, deletedAt: null };
  }

  /** Stores an app this build cannot read, beside that app's sealed record, as a newer build might. */
  async function storeUnreadable(store: AccessStore): Promise<void> {
    await store.commit(randomUUID(), [
      { op: 'put_entity', entity: limitsEntity(ALERT_SLACK_APP_KIND, { clientId: 42 }), expectedRevision: null },
      { op: 'put_entity', entity: limitsEntity(ALERT_SLACK_APP_SECRET_KIND, { clientSecret: { sealId: '01J9ZX00000000000000000001', envelope: { opaque: true } } }), expectedRevision: null },
    ]);
  }

  async function storedApp(harness: AccessHarness): Promise<readonly StoredEntity[]> {
    return (await harness.store.load({ namespaces: [LIMITS_NAMESPACE] })).entities.filter((entity) => entity.kind.startsWith('alert_slack_app'));
  }

  /** A gateway that stored an app it can no longer read, beside that app's sealed record. */
  function unreadable(t: TestContext): Promise<AccessHarness> {
    // The model says once that it cannot read the app; that warning is the limits suite's to pin.
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return accessHarness({
      seed: async (store) => {
        await seed(store);
        await storeUnreadable(store);
      },
      planeEnv: HTTPS_ENV,
      alerts: { keyWrapper },
    });
  }



  it('refuses a connect with If-None-Match: * over it, so a connect never replaces an app a newer build connected', async (t) => {
    const harness = await unreadable(t);
    try {
      const kept = await storedApp(harness);
      const before = (await committed(harness)).length;
      const reply = await call(harness, 'PUT', '/alert-slack/app', { ...(await page(harness)), 'if-none-match': '*' }, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
      assert.deepEqual([reply.status, code(reply)], [409, 'slack_app_already_connected'], reply.text);
      assert.deepEqual(await storedApp(harness), kept, 'the app and its sealed record stay as they were');
      assert.equal((await committed(harness)).length, before, 'nothing refused was journaled');
    } finally {
      await harness.close();
    }
  });

  it('refuses a connect, or new credentials, that read no app but find one it cannot read when they commit', async (t) => {
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const [headers, refusal] of [[{ 'if-none-match': '*' }, 'slack_app_already_connected'], [{}, 'write_conflict']] as const) {
      const harness = await accessHarness({ seed, planeEnv: HTTPS_ENV, alerts: { keyWrapper } });
      try {
        const owner = await page(harness);
        // Past this replica's model, as another replica on a newer build connects one.
        await storeUnreadable(harness.store);
        const kept = await storedApp(harness);
        const reply = await call(harness, 'PUT', '/alert-slack/app', { ...owner, ...headers }, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
        assert.deepEqual([reply.status, code(reply)], [409, refusal], reply.text);
        assert.deepEqual(await storedApp(harness), kept, `${refusal}: the app and its sealed record stay as they were`);
      } finally {
        await harness.close();
      }
    }
  });
});

describe('the Slack app: a key that cannot seal', () => {
  it('refuses the connect, naming nothing, and stores and journals nothing; the log says why', async () => {
    const harness = await accessHarness({
      seed,
      planeEnv: HTTPS_ENV,
      alerts: {
        keyWrapper: () => {
          throw new Error('cannot read /var/lib/aa/auth/credential-kek.json');
        },
      },
    });
    try {
      const before = (await committed(harness)).length;
      const reply = await call(harness, 'PUT', '/alert-slack/app', await page(harness), { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
      assert.deepEqual([reply.status, code(reply)], [503, 'secret_storage_unavailable'], reply.text);
      assert.equal(reply.text.includes('credential-kek') || reply.text.includes(CLIENT_SECRET), false, reply.text);
      assert.deepEqual(harness.warnings.filter((warning) => warning.includes('could not be sealed')).length, 1);
      assert.equal(harness.warnings.some((warning) => warning.includes(CLIENT_SECRET)), false);
      assert.equal(harness.runtime.service.model().limitsRecords.alertSlackApp, null);
      assert.equal(await sealedSecret(harness), undefined);
      assert.equal((await committed(harness)).length, before);
    } finally {
      await harness.close();
    }
  });

  it('logs only what kind of fault the key file has, never what a parser quotes of it', async () => {
    // A key file the real file custody cannot parse: its parser's message quotes the bytes around the fault.
    const dir = mkdtempSync(join(tmpdir(), 'aa-alert-kek-'));
    writeFileSync(join(dir, 'credential-kek.json'), '{"format":"tokedex/credential-envelope/file-kek/v1","kekId":"kek_canary","currentVersion":1,"generations":{"1": c4n4ryKekB1tes91e0}}', { mode: 0o600 });
    const harness = await accessHarness({ seed, planeEnv: HTTPS_ENV, alerts: { keyWrapper: () => createKekKeyWrapper({ TOKEDEX_KEK_CUSTODY: 'file', TOKEDEX_KEK_DIR: dir }) } });
    try {
      const reply = await call(harness, 'PUT', '/alert-slack/app', await page(harness), { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
      assert.deepEqual([reply.status, code(reply)], [503, 'secret_storage_unavailable'], reply.text);
      const sealing = harness.warnings.filter((warning) => warning.includes('could not be sealed'));
      assert.equal(sealing.length, 1);
      assert.match(sealing[0]!, /SyntaxError/, 'what kind of fault it was');
      assert.equal(harness.warnings.some((warning) => warning.includes('c4n4ry') || warning.includes(CLIENT_SECRET)), false, harness.warnings.join(' | '));
    } finally {
      await harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the Slack app: in the delivery settings', () => {

  it('offers only the webhook-only link without an https public URL, and connects an app with no Redirect URL', async () => {
    const LOOPBACK = 'http://127.0.0.1';
    const { TOKEDEX_PUBLIC_URL: _public, ...unsetEnv } = PLANE_ENV;
    const plain = await accessHarness({ seed, planeEnv: PLANE_ENV, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } });
    const unset = await accessHarness({ seed, planeEnv: unsetEnv, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } });
    try {
      for (const [gateway, origin, description, reason] of [
        [plain, 'http://gateway.test', 'Spend alerts from gateway.test', 'public_url_not_https'],
        [unset, LOOPBACK, 'Spend alerts from a Tokedex gateway', 'public_url_unset'],
      ] as const) {
        const headers = await signIn(gateway, ADMIN_USER, undefined, origin);
        const slack = await settings(gateway, headers, origin);
        assert.deepEqual([slack['redirectUrl'], slack['createAppUrl'], slack['app']], [null, null, null], origin);
        assert.deepEqual(slack['install'], { available: false, reason }, origin);
        const manifest = manifestOf(slack['createWebhookAppUrl']);
        assert.equal('redirect_urls' in manifest.oauth_config, false, origin);
        assert.equal(manifest.display_information.description, description);
        const reply = await call(gateway, 'PUT', '/alert-slack/app', headers, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, origin);
        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual([reply.body['redirectUrl'], reply.body['redirectCurrent']], [null, true], 'no Redirect URL to keep current');
        assert.deepEqual((await settings(gateway, headers, origin))['install'], { available: false, reason }, 'a connected app needs an https public URL too');
      }
    } finally {
      await plain.close();
      await unset.close();
    }
  });
});
