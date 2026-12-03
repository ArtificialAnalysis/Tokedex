// The spend-alert administration routes through the assembled root.
//
// Only a person in a dashboard session who may change server settings and
// read every budget and all spend reaches them: an owner, an org admin, or the
// master key signed in. A viewer, a workspace administrator, any bearer
// credential (a management key, a personal access token, the master key in a
// header) is refused, and every write needs a recent sign-in. A Slack
// channel's incoming-webhook URL is sealed and no view shows any of it; the
// plan writes it at the version it was sealed for. Every refusal names a
// field and repeats no value, and the journal records field names only.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createInMemorySpendAlertStore, spendAlertUserRecipient, type AccessJson, type AccessStore, type SpendAlertStore } from '@tokedex/ports';
import { conformanceCrossing } from '@tokedex/ports/conformance';
import {
  ADMIN_USER,
  MASTER_AUTH,
  MEMBER_USER,
  ORIGIN,
  PLANE_ENV,
  PROJECT_VIEWER,
  PROJECT_WORKSPACE,
  accessHarness,
  assignmentEntity,
  mintManagementKey,
  seedIdentity,
  sessionLastSeen,
  signIn,
  userEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { MASTER } from '../access.fixtures.js';
import { PASSIVE_REQUEST_HEADER, STEP_UP_WINDOW_MS } from '../contract/index.js';
import { AuditUnavailableError } from '../../control-plane/mutation-coordinator.js';
import { alertAddressRecipient, parseAlertChannelSecrets } from '../../limits/alert-channels.js';
import { ALERT_CHANNEL_KIND, ALERT_CHANNEL_SECRET_KIND, LIMITS_NAMESPACE, type SlackAlertChannel } from '../../limits/entities.js';
import { slackHookUrl, slackMessageOf, startSlackMock, startStubSmtp, type SlackMock, type StubSmtp } from './alerts.fixtures.js';
import { alertSecretSlot, openAlertField, sealAlertField } from './channel-secrets.js';
import { TEST_SEND_INTERVAL_MS } from './routes.js';

type Body = Record<string, unknown>;

const ORG_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000ADM2';
const ORG_VIEWER: `usr_${string}` = 'usr_01J9ZX0000000000000000VW01';
const WORKSPACE_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000WSA1';
/** Removed from the gateway; their verified address was pat@example.test. */
const REMOVED: `usr_${string}` = 'usr_01J9ZX0000000000000000RM01';
/** Signed up with an address nobody verified: cfo@example.com. */
const CLAIMANT: `usr_${string}` = 'usr_01J9ZX0000000000000000CM01';

// Distinctive values no reply, view or journal line may repeat.
const HOOK_TOKEN = 'canaryHookToken3f9a';
const HOOK_URL = slackHookUrl(HOOK_TOKEN);
const SMTP_USER = 'canary-smtp-user';
const SMTP_PASSWORD = 'canary-smtp-password-b44f';
const SMTP_ENV = {
  TOKEDEX_SMTP_HOST: 'smtp.example.test',
  TOKEDEX_SMTP_PORT: '2525',
  TOKEDEX_SMTP_USER: SMTP_USER,
  TOKEDEX_SMTP_PASSWORD: SMTP_PASSWORD,
  TOKEDEX_SMTP_FROM: 'Spend Alerts <alerts@example.test>',
};
const MASTER_AUTH_JSON = { ...MASTER_AUTH, 'content-type': 'application/json' };

async function seed(store: AccessStore): Promise<void> {
  await seedIdentity(store, { projectViewer: true });
  await store.commit(randomUUID(), [
    { op: 'put_entity', entity: userEntity(ORG_ADMIN, 'Ari'), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(ORG_VIEWER, 'Val'), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(WORKSPACE_ADMIN, 'Wes'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA11', ORG_ADMIN, 'admin'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA12', ORG_VIEWER, 'viewer'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA13', WORKSPACE_ADMIN, 'member'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA14', WORKSPACE_ADMIN, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
    { op: 'put_entity', entity: withBody(userEntity(REMOVED, 'Pat'), { status: 'deprovisioned' }), expectedRevision: null },
    { op: 'put_entity', entity: withBody(userEntity(CLAIMANT, 'Cid'), { email: 'cfo@example.com', emailVerified: false }), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA15', CLAIMANT, 'member'), expectedRevision: null },
  ]);
}

function withBody<T extends { readonly body: object }>(entity: T, changes: Record<string, unknown>): T {
  return { ...entity, body: { ...entity.body, ...changes } };
}

interface Reply {
  readonly status: number;
  readonly body: Body;
  readonly text: string;
  readonly headers: Headers;
}

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const response = await harness.request(`/control/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body), text, headers: response.headers };
}

function code(reply: Reply): string | undefined {
  return (reply.body['error'] as { code?: string } | undefined)?.code;
}

function param(reply: Reply): string | undefined {
  return (reply.body['error'] as { param?: string } | undefined)?.param;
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


function assertNoSecret(text: string, where: string, also: readonly string[] = []): void {
  for (const secret of [HOOK_TOKEN, SMTP_PASSWORD, ...also]) assert.equal(text.includes(secret), false, `${where} holds ${secret}`);
}

async function sealedRecord(harness: AccessHarness, channelId: string) {
  const entity = await harness.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, channelId);
  return entity === undefined ? undefined : { revision: entity.recordRevision, secrets: parseAlertChannelSecrets(entity.body), text: JSON.stringify(entity) };
}

function storedChannel(harness: AccessHarness, channelId: string): SlackAlertChannel {
  const channel = harness.runtime.service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === channelId);
  assert.ok(channel?.kind === 'slack');
  return channel;
}


describe('spend alerts: who may administer channels', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness({ seed, planeEnv: { ...PLANE_ENV, ...SMTP_ENV } });
  });
  after(async () => {
    await harness.close();
  });

  const slackBody = { kind: 'slack', name: 'Ops', url: HOOK_URL };


  it('refuses a viewer, a workspace administrator and a member, whatever they ask', async () => {
    for (const userId of [ORG_VIEWER, WORKSPACE_ADMIN, PROJECT_VIEWER, MEMBER_USER]) {
      const page = await signIn(harness, userId);
      for (const [method, path, body] of [['GET', '/alert-channels'], ['GET', '/alert-settings'], ['POST', '/alert-channels', slackBody]] as const) {
        const reply = await call(harness, method, path, page, body);
        assert.equal(reply.status, 403, `${userId} ${method} ${path}`);
        assert.equal(code(reply), 'permission_denied');
      }
    }
  });

  it('refuses every bearer credential: the master key, an admin key and an owner\'s personal token', async () => {
    const owner = await signIn(harness, ADMIN_USER);
    const pat = await call(harness, 'POST', '/management-keys', owner, { name: 'cli', personal: true, expiresIn: '7d', grants: [{ permissions: ['settings.manage', 'spend.read', 'budgets.read'], scope: {} }] });
    assert.equal(pat.status, 201, pat.text);
    const adminKey = await mintManagementKey(harness, [{ permissions: ['settings.manage', 'spend.read', 'budgets.read'], scope: {} }]);
    const operatorKey = await call(harness, 'POST', '/management-keys', MASTER_AUTH_JSON, { name: 'ops', preset: 'operator' });
    assert.equal(operatorKey.status, 201, operatorKey.text);
    const before = harness.runtime.service.model().limitsRecords.alertChannels.length;
    for (const [who, token] of [['master key', null], ['admin key', adminKey.token], ['operator key', String(operatorKey.body['token'])], ['personal token', String(pat.body['token'])]] as const) {
      const headers = token === null ? MASTER_AUTH_JSON : { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      for (const [method, path, body] of [['GET', '/alert-channels'], ['POST', '/alert-channels', slackBody]] as const) {
        const reply = await call(harness, method, path, headers, body);
        assert.equal(reply.status, 403, `${who} ${method} ${path}`);
        assert.equal(code(reply), 'session_required', who);
      }
    }
    assert.equal(harness.runtime.service.model().limitsRecords.alertChannels.length, before, 'no bearer created a channel');
  });

  it('needs a sign-in within the step-up window for every write, but not to read', async () => {
    const fresh = await signIn(harness, ADMIN_USER);
    const created = await call(harness, 'POST', '/alert-channels', fresh, slackBody);
    const id = String(created.body['id']);
    const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    for (const [method, path, body] of [
      ['POST', '/alert-channels', slackBody],
      ['PATCH', `/alert-channels/${id}`, { name: 'Renamed' }],
      ['DELETE', `/alert-channels/${id}`, undefined],
    ] as const) {
      const reply = await call(harness, method, path, stale, body);
      assert.equal(reply.status, 403, `${method} ${path}`);
      assert.equal(code(reply), 'reauthentication_required');
    }
    assert.equal((await call(harness, 'GET', `/alert-channels/${id}`, stale)).status, 200);
  });
});

describe('spend alerts: Slack channels', () => {
  let harness: AccessHarness;
  const wrapper = new InMemoryKeyWrapper();
  const keyWrapper = () => wrapper;
  before(async () => {
    harness = await accessHarness({ seed, planeEnv: { ...PLANE_ENV, ...SMTP_ENV }, alerts: { keyWrapper } });
  });
  after(async () => {
    await harness.close();
  });

  async function create(page: Record<string, string>, body: Body = {}): Promise<{ readonly id: string; readonly reply: Reply }> {
    const reply = await call(harness, 'POST', '/alert-channels', page, { kind: 'slack', name: 'Ops', url: HOOK_URL, ...body });
    assert.equal(reply.status, 201, reply.text);
    return { id: String(reply.body['id']), reply };
  }


  it('replaces the URL at the next version, so the one before it no longer opens, and leaves it alone otherwise', async () => {
    const created = await signIn(harness, ORG_ADMIN);
    const { id } = await create(created);
    const first = (await sealedRecord(harness, id))!;
    const page = await signIn(harness, ADMIN_USER);
    const next = slackHookUrl(`${HOOK_TOKEN}2`);
    const moved = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { url: next });
    assert.equal(moved.status, 200, moved.text);
    assertNoSecret(moved.text, 'the patch reply', [`${HOOK_TOKEN}2`]);
    assert.deepEqual(moved.body['destinationSetBy'], { kind: 'user', id: ADMIN_USER, displayName: 'Ada', current: true }, 'whoever set the URL last');
    const channel = storedChannel(harness, id);
    const sealed = (await sealedRecord(harness, id))!;
    assert.equal(channel.destinationVersion, 2);
    assert.equal(sealed.revision, first.revision + 1, 'written over the record it read');
    assert.equal(await openAlertField(keyWrapper, alertSecretSlot(channel), sealed.secrets.url), next);
    await assert.rejects(openAlertField(keyWrapper, alertSecretSlot(channel), first.secrets.url), 'the old URL, put back, does not open');

    // A rename writes the channel and leaves the sealed record and who set the URL where they were.
    const renamer = await signIn(harness, ORG_ADMIN);
    const renamed = await call(harness, 'PATCH', `/alert-channels/${id}`, renamer, { name: 'Renamed', filter: { perKeyDefaults: true } });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal((await sealedRecord(harness, id))!.revision, sealed.revision);
    assert.equal(storedChannel(harness, id).destinationVersion, 2);
    assert.deepEqual(storedChannel(harness, id).destinationSetBy, { kind: 'user', id: ADMIN_USER });
    assert.deepEqual(storedChannel(harness, id).filter, { minThreshold: 1, workspaceIds: null, perKeyDefaults: true });
    // Asking for nothing new writes nothing.
    const changes = (await committed(harness)).length;
    assert.equal((await call(harness, 'PATCH', `/alert-channels/${id}`, page, { name: 'Renamed' })).status, 200);
    assert.equal((await committed(harness)).length, changes);

    assert.deepEqual((await committed(harness)).filter(([action]) => action === 'alert_channel.update').slice(-2).map(([, fields]) => fields), [
      ['alertDestination'],
      ['alertChannelName', 'alertFilter'],
    ]);
  });

  it('replaces the URL and the other fields an edit names in one commit, and refuses it whole over a workspace the gateway lacks', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const { id } = await create(page);
    const first = (await sealedRecord(harness, id))!;
    const refused = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { url: slackHookUrl(`${HOOK_TOKEN}3`), filter: { workspaceIds: ['ws_01J9ZX0000000000000000ZZZ9'] } });
    assert.deepEqual([refused.status, param(refused)], [400, 'filter.workspaceIds[0]'], refused.text);
    assert.equal((await sealedRecord(harness, id))!.revision, first.revision, 'nothing sealed was stored');
    assert.equal(storedChannel(harness, id).destinationVersion, 1);

    const next = slackHookUrl(`${HOOK_TOKEN}4`);
    const changes = (await committed(harness)).length;
    const moved = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { url: next, name: 'Moved', filter: { minThreshold: 75, workspaceIds: [PROJECT_WORKSPACE] } });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual([moved.body['name'], moved.body['filter']], ['Moved', { minThreshold: 75, workspaceIds: [PROJECT_WORKSPACE], perKeyDefaults: false }]);
    const channel = storedChannel(harness, id);
    assert.equal(channel.destinationVersion, 2);
    assert.equal(await openAlertField(keyWrapper, alertSecretSlot(channel), (await sealedRecord(harness, id))!.secrets.url), next);
    assert.deepEqual((await committed(harness)).slice(changes), [['alert_channel.update', ['alertChannelName', 'alertFilter', 'alertDestination']]]);
  });




  it('refuses a URL that is not one Slack issues, and every other bad field, repeating no value', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const before = (await committed(harness)).length;
    for (const [body, field] of [
      [{ url: HOOK_URL.replace('https:', 'http:') }, 'url'],
      [{ url: HOOK_URL.replace('hooks.slack.com', 'hooks.example.com') }, 'url'],
      [{ url: HOOK_URL.replace('hooks.slack.com', 'hooks.slack.com:8443') }, 'url'],
      [{ url: HOOK_URL.replace('https://', `https://user:${HOOK_TOKEN}@`) }, 'url'],
      [{ url: `${HOOK_URL}?token=${HOOK_TOKEN}` }, 'url'],
      [{ url: `${HOOK_URL}#${HOOK_TOKEN}` }, 'url'],
      [{ url: `${HOOK_URL}/extra` }, 'url'],
      [{ url: undefined }, 'url'],
      [{ kind: 'teams' }, 'kind'],
      [{ bearerToken: HOOK_TOKEN }, 'bearerToken'],
      [{ people: [ADMIN_USER] }, 'people'],
      [{ name: `Ops\u0007${HOOK_TOKEN}` }, 'name'],
      [{ filter: { minThreshold: 101 } }, 'filter.minThreshold'],
      [{ filter: { workspaceIds: ['ws_01J9ZX0000000000000000ZZZ9'] } }, 'filter.workspaceIds[0]'],
      [{ filter: { colour: 'red' } }, 'filter.colour'],
    ] as const) {
      const reply = await call(harness, 'POST', '/alert-channels', page, { kind: 'slack', name: 'Ops', url: HOOK_URL, ...body });
      assert.equal(reply.status, 400, `${JSON.stringify(body)}: ${reply.text}`);
      assert.equal(code(reply), 'validation_failed');
      assert.equal(param(reply), field, reply.text);
      assertNoSecret(reply.text, `the refusal of ${field}`);
    }
    const { id } = await create(page);
    for (const [body, field] of [[{ url: `${HOOK_URL}?again` }, 'url'], [{ addresses: ['ap@example.com'] }, 'addresses']] as const) {
      const reply = await call(harness, 'PATCH', `/alert-channels/${id}`, page, body);
      assert.deepEqual([reply.status, param(reply)], [400, field], reply.text);
      assertNoSecret(reply.text, `the refusal of ${field}`);
    }
    assert.equal((await committed(harness)).length, before + 1, 'nothing refused was journaled as committed');
  });
});

describe('spend alerts: email channels', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness({ seed, planeEnv: { ...PLANE_ENV, ...SMTP_ENV } });
  });
  after(async () => {
    await harness.close();
  });


  it('refuses an address that is a person\'s, one that is not a plain mailbox, and a person who is not here', async () => {
    const page = await signIn(harness, ADMIN_USER);
    for (const [body, field, message] of [
      [{ addresses: ['MO@example.test'] }, 'addresses[0]', /belongs to a person on this gateway/],
      // Sent nothing once its holder is gone, rather than everything the filter takes.
      [{ addresses: ['ok@example.com', 'pat@example.test'] }, 'addresses[1]', /belongs to a person removed from this gateway/],
      [{ addresses: ['ok@example.com', 'Boss <boss@example.com>'] }, 'addresses[1]', undefined],
      [{ addresses: ['ap@example.com, boss@example.com'] }, 'addresses[0]', undefined],
      [{ addresses: ['ap@example.com\r\nbcc: boss@example.com'] }, 'addresses[0]', undefined],
      [{ addresses: ['ap@example.com', 'AP@example.com'] }, 'addresses[1]', undefined],
      [{ people: ['usr_01J9ZX0000000000000000GHST'] }, 'people[0]', /not a person on this gateway/],
      [{ people: [MEMBER_USER, MEMBER_USER] }, 'people[1]', undefined],
      [{ people: [] }, 'people', /at least one/],
      [{ url: HOOK_URL }, 'url', undefined],
    ] as const) {
      const reply = await call(harness, 'POST', '/alert-channels', page, { kind: 'email', name: 'Finance', ...body });
      assert.equal(reply.status, 400, `${JSON.stringify(body)}: ${reply.text}`);
      assert.equal(param(reply), field, reply.text);
      if (message !== undefined) assert.match(String((reply.body['error'] as Body)['message']), message);
      assertNoSecret(reply.text, field);
    }
  });

  it('takes an address an account only claims, unverified, as the address it is', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const reply = await call(harness, 'POST', '/alert-channels', page, { kind: 'email', name: 'Board', addresses: ['cfo@example.com'] });
    assert.equal(reply.status, 201, reply.text);
    assert.deepEqual((reply.body['email'] as Body)['addresses'], ['cfo@example.com']);
    const again = await call(harness, 'PATCH', `/alert-channels/${String(reply.body['id'])}`, page, { addresses: ['cfo@example.com', 'board@example.com'] });
    assert.equal(again.status, 200, 'and keeps taking it');
  });

  it('judges an edit against the channel as another replica left it, naming what its own commit changed', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const created = await call(harness, 'POST', '/alert-channels', page, { kind: 'email', name: 'Finance', addresses: ['ap@example.com'] });
    assert.equal(created.status, 201, created.text);
    const id = String(created.body['id']);
    const stored = () => harness.runtime.service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === id);
    /** A change another replica commits, which this one has not read. */
    const elsewhere = async (changes: Readonly<Record<string, AccessJson>>) => {
      const { recordRevision, ...entity } = (await harness.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, id))!;
      await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...entity, body: { ...entity.body, ...changes } }, expectedRevision: recordRevision }]);
    };

    // Renamed and readdressed elsewhere: the name and addresses this edit repeats from its stale view are changes, and the event says so.
    await elsewhere({ name: 'Renamed elsewhere', addresses: ['billing@example.com'] });
    assert.equal(stored()?.name, 'Finance', 'this replica has not read the change');
    let changes = (await committed(harness)).length;
    const edited = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { name: 'Finance', addresses: ['ap@example.com'], enabled: false });
    assert.equal(edited.status, 200, edited.text);
    assert.deepEqual([edited.body['name'], (edited.body['email'] as Body)['addresses'], edited.body['enabled']], ['Finance', ['ap@example.com'], false]);
    assert.deepEqual((await committed(harness)).slice(changes), [['alert_channel.update', ['alertChannelName', 'alertChannelEnabled', 'alertRecipients']]]);

    // Turned back on elsewhere: asking for what is already so writes and journals nothing.
    await elsewhere({ enabled: true });
    assert.equal(stored()?.enabled, false, 'this replica has not read it');
    changes = (await committed(harness)).length;
    const repeated = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { enabled: true });
    assert.equal(repeated.status, 200, repeated.text);
    assert.equal(repeated.body['enabled'], true);
    assert.equal((await committed(harness)).length, changes);
  });


  it('refuses an email channel where no mail server is configured', async () => {
    const plain = await accessHarness({ seed });
    try {
      const page = await signIn(plain, ADMIN_USER);
      const refused = await call(plain, 'POST', '/alert-channels', page, { kind: 'email', name: 'Finance', addresses: ['ap@example.com'] });
      assert.equal(refused.status, 409);
      assert.equal(code(refused), 'email_not_configured');
      assert.equal((await call(plain, 'POST', '/alert-channels', page, { kind: 'slack', name: 'Ops', url: HOOK_URL })).status, 201, 'Slack needs no mail server');
      assert.deepEqual((await call(plain, 'GET', '/alert-settings', page)).body['email'], { configured: false });

      // A channel another replica made: this one says once, at start, that it sends none of its email.
      await plain.runtime.service.mutate(MASTER, {
        action: 'alert_channel.create',
        resource: { type: 'alert_channel', id: 'ach_01J9ZX0000000000000000EMA9' },
        plan: (tx) => tx.alertChannels.create({
          channelId: 'ach_01J9ZX0000000000000000EMA9', kind: 'email', name: 'Finance', enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false },
          people: [], addresses: ['ap@example.com'], destinationSetBy: { kind: 'master_key', id: null },
        }, null),
      });
      plain.plane.alerts.start();
      plain.plane.alerts.start();
      assert.deepEqual(plain.warnings.filter((warning) => warning.includes('email channel')), [
        '[tokedex] spend alerts: 1 email channel is enabled, but TOKEDEX_SMTP_* is not set on this replica, so it sends none of their email',
      ]);
      // The harness's public URL is plain http, so Slack channels are pasted only.
      assert.match(plain.plane.alerts.describe(), /^spend alerts: in-app inbox; email off \(TOKEDEX_SMTP_\* unset\); Slack by pasted webhook only \(Add to Slack needs an https TOKEDEX_PUBLIC_URL\); /);
    } finally {
      await plain.close();
    }
  });
});

describe('spend alerts: settings and deliveries', () => {
  let harness: AccessHarness;
  let store: SpendAlertStore;
  before(async () => {
    store = createInMemorySpendAlertStore();
    harness = await accessHarness({ seed, planeEnv: { ...PLANE_ENV, ...SMTP_ENV, TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS: '0' }, alertStore: store });
  });
  after(async () => {
    await harness.close();
  });



  it('lists a channel\'s and an alert\'s deliveries, naming each recipient and every network failure alike', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const hook = String((await call(harness, 'POST', '/alert-channels', page, { kind: 'slack', name: 'Ops', url: HOOK_URL })).body['id']);
    const mail = String((await call(harness, 'POST', '/alert-channels', page, { kind: 'email', name: 'Finance', people: [ADMIN_USER], addresses: ['ap@example.com'] })).body['id']);
    const alertId = 'alr_01J9ZX0000000000000000AA01';
    await store.recordCrossing(conformanceCrossing({
      alertId,
      deliveries: [
        { deliveryId: 'dlv_01J9ZX0000000000000000DV01', channelId: hook, channelKind: 'slack', recipientKind: 'endpoint', recipient: 'endpoint', minThreshold: 1, maxAttempts: 10 },
        { deliveryId: 'dlv_01J9ZX0000000000000000DV02', channelId: mail, channelKind: 'email', recipientKind: 'address', recipient: alertAddressRecipient('ap@example.com'), minThreshold: 1, maxAttempts: 10 },
        { deliveryId: 'dlv_01J9ZX0000000000000000DV03', channelId: mail, channelKind: 'email', recipientKind: 'user', recipient: spendAlertUserRecipient(ADMIN_USER), minThreshold: 1, maxAttempts: 10 },
      ],
    }));
    const [claimed] = (await store.claimDeliveries({ owner: 'test', kinds: ['slack'], limit: 1, perChannelLimit: 1, leaseMs: 60_000, giveUpAfterMs: 86_400_000 })).claimed;
    assert.ok(claimed !== undefined);
    assert.equal(await store.completeDelivery({ deliveryId: claimed.delivery.deliveryId, token: claimed.token }, { kind: 'retry', error: 'dns', status: 503, delayMs: 30_000 }), true);

    const forHook = await call(harness, 'GET', `/alert-channels/${hook}/deliveries`, page);
    assert.equal(forHook.status, 200, forHook.text);
    const [row] = forHook.body['data'] as Body[];
    assert.deepEqual(
      [row?.['recipient'], row?.['status'], row?.['attempts'], row?.['lastError'], row?.['lastStatus']],
      [{ kind: 'endpoint' }, 'pending', 1, 'unreachable', '5xx'],
    );

    const forAlert = await call(harness, 'GET', `/alerts/${alertId}/deliveries`, page);
    assert.deepEqual((forAlert.body['data'] as Body[]).map((entry) => entry['recipient']).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [
      { kind: 'address', address: 'ap@example.com' },
      { kind: 'endpoint' },
      { kind: 'user', id: ADMIN_USER, displayName: 'Ada' },
    ]);
    const first = await call(harness, 'GET', `/alerts/${alertId}/deliveries?limit=2`, page);
    assert.equal((first.body['data'] as Body[]).length, 2);
    const rest = await call(harness, 'GET', `/alerts/${alertId}/deliveries?limit=2&cursor=${encodeURIComponent(String(first.body['nextCursor']))}`, page);
    assert.equal((rest.body['data'] as Body[]).length, 1);
    assert.equal(rest.body['nextCursor'], undefined);

    // An address that leaves the channel is no longer named: only its digest was stored.
    await call(harness, 'PATCH', `/alert-channels/${mail}`, page, { addresses: [] });
    const after = await call(harness, 'GET', `/alert-channels/${mail}/deliveries`, page);
    assert.ok((after.body['data'] as Body[]).some((entry) => JSON.stringify(entry['recipient']) === JSON.stringify({ kind: 'address', address: null })));

    assert.equal(code(await call(harness, 'GET', `/alerts/${alertId}/deliveries?cursor=not-a-cursor`, page)), 'invalid_cursor');
    assert.equal(code(await call(harness, 'GET', `/alerts/${alertId}/deliveries?limit=0`, page)), 'validation_failed');
    assert.equal((await call(harness, 'GET', '/alerts/bud_01J9ZX0000000000000000AA01/deliveries', page)).status, 404);
    assert.equal((await call(harness, 'GET', '/alerts/alr_01J9ZX0000000000000000AA99/deliveries', page)).body['data'] instanceof Array, true);
  });

  it('reads a delivery history again without moving the idle deadline when the read says so, as an open one is while a send is under way', async () => {
    harness.now += 1_000;
    const page = await signIn(harness, ADMIN_USER);
    const signedInAt = await sessionLastSeen(harness, ADMIN_USER);
    const repeat = { ...page, [PASSIVE_REQUEST_HEADER]: '1' };
    harness.now += 60_000;
    assert.equal((await call(harness, 'GET', '/alerts/alr_01J9ZX0000000000000000AA01/deliveries', repeat)).status, 200);
    assert.equal((await call(harness, 'GET', '/alert-channels/ach_01J9ZX0000000000000000AA01/deliveries', repeat)).status, 200);
    assert.equal(await sessionLastSeen(harness, ADMIN_USER), signedInAt, 'a history read again on its own is not activity');
    await call(harness, 'GET', '/alerts/alr_01J9ZX0000000000000000AA01/deliveries', page);
    assert.equal(await sessionLastSeen(harness, ADMIN_USER), harness.now, 'opening one is');
  });

});

describe('spend alerts: test sends', () => {
  let harness: AccessHarness;
  let slack: SlackMock;
  let smtp: StubSmtp;
  const wrapper = new InMemoryKeyWrapper();
  const extra: AccessHarness[] = [];
  const SMTP_LOOPBACK = (port: number) => ({ TOKEDEX_SMTP_HOST: '127.0.0.1', TOKEDEX_SMTP_PORT: String(port), TOKEDEX_SMTP_TLS: 'none', TOKEDEX_SMTP_FROM: 'Spend Alerts <alerts@example.test>' });
  before(async () => {
    slack = startSlackMock();
    smtp = await startStubSmtp({ rcpt: (address) => (address.startsWith('gone') ? '550 5.1.1 no such mailbox' : '250 2.1.5 ok') });
    harness = await accessHarness({
      seed,
      planeEnv: { ...PLANE_ENV, ...SMTP_LOOPBACK(smtp.port) },
      alerts: { keyWrapper: () => wrapper, slackDispatcher: slack.dispatcher },
    });
  });
  after(async () => {
    await harness.close();
    for (const gateway of extra) await gateway.close();
    await slack.close();
    await smtp.close();
  });

  async function gatewayWith(options: Parameters<typeof accessHarness>[0]): Promise<AccessHarness> {
    const gateway = await accessHarness(options);
    extra.push(gateway);
    return gateway;
  }

  async function createSlack(gateway: AccessHarness, page: Record<string, string>, body: Body = {}): Promise<{ readonly id: string }> {
    const reply = await call(gateway, 'POST', '/alert-channels', page, { kind: 'slack', name: 'Ops', url: HOOK_URL, ...body });
    assert.equal(reply.status, 201, reply.text);
    return { id: String(reply.body['id']) };
  }

  async function test(gateway: AccessHarness, page: Record<string, string>, id: string): Promise<Reply> {
    return call(gateway, 'POST', `/alert-channels/${id}/test`, page);
  }

  it('journals the test, then posts a message carrying no spend to the channel\'s URL', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const { id } = await createSlack(harness, page);
    const revision = await harness.store.revision();
    let journaledFirst: Promise<boolean> | undefined;
    slack.respond = () => {
      // Read as the post arrives: nothing the test does after it is journaled.
      journaledFirst = committed(harness).then((changes) => changes.some(([action]) => action === 'alert_channel.test'));
      return { status: 200, body: `ok; your URL ${HOOK_URL}` };
    };
    const before = slack.received.length;
    let reply: Reply;
    try {
      reply = await test(harness, page, id);
    } finally {
      slack.respond = () => ({ status: 200, body: 'ok' });
    }
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.deepEqual(reply.body, {
      object: 'alert_channel_test',
      channelId: id,
      // The channel as the test went through it, as a read of it answers.
      channel: (await call(harness, 'GET', `/alert-channels/${id}`, page)).body,
      results: [{ recipient: { kind: 'endpoint' }, outcome: 'sent', error: null, status: '2xx' }],
    });
    assertNoSecret(reply.text, 'the test reply');
    assert.equal(await journaledFirst, true, 'the test was journaled before the request left');

    const seen = slack.received.slice(before);
    assert.equal(seen.length, 1);
    const [post] = seen;
    assert.deepEqual([post!.origin, post!.path], ['https://hooks.slack.com', new URL(HOOK_URL).pathname]);
    assert.equal(post!.headers['content-type'], 'application/json; charset=utf-8');
    const message = slackMessageOf(post!);
    assert.equal(message.text, 'Test alert from the connection "Ops"');
    assert.match(post!.body, /carries no spend/u);
    assert.match(post!.body, new RegExp(`the Tokedex gateway at ${ORIGIN.replaceAll('.', '\\.')}`, 'u'), 'named by its public URL');
    assert.doesNotMatch(post!.body, /\$/u);

    assert.deepEqual(await harness.store.revision(), revision, 'the cooldown does not change the access revision');
    assert.deepEqual((await committed(harness)).filter(([action]) => action === 'alert_channel.test').at(-1), ['alert_channel.test', undefined]);
    assertNoSecret(JSON.stringify(await harness.journal()), 'the journal');
    assert.ok(harness.warnings.every((warning) => !warning.includes(HOOK_TOKEN)));
  });







  it('allows another test after the cooldown ends or the connection changes', async () => {
    const page = await signIn(harness, ADMIN_USER);
    const { id } = await createSlack(harness, page);
    const before = slack.received.length;
    assert.equal((await test(harness, page, id)).status, 200);
    harness.now += TEST_SEND_INTERVAL_MS - 1;
    const blocked = await test(harness, page, id);
    assert.deepEqual([blocked.status, code(blocked), blocked.headers.get('retry-after')], [429, 'test_send_throttled', '1']);
    harness.now += 1;
    assert.equal((await test(harness, page, id)).status, 200);
    const edit = await call(harness, 'PATCH', `/alert-channels/${id}`, page, { name: 'Finance' });
    assert.equal(edit.status, 200, edit.text);
    assert.equal((await test(harness, page, id)).status, 200);
    assert.equal(slack.received.length, before + 3);
  });

  it('releases a test allowance when journaling fails before the send', async () => {
    const gateway = await gatewayWith({ seed, alerts: { keyWrapper: () => wrapper, slackDispatcher: slack.dispatcher } });
    const page = await signIn(gateway, ADMIN_USER);
    const { id } = await createSlack(gateway, page);
    const before = slack.received.length;
    const runMutation = gateway.coordinator.runMutation;
    try {
      gateway.coordinator.runMutation = async () => { throw new AuditUnavailableError('journal_degraded'); };
      assert.equal((await test(gateway, page, id)).status, 503);
      assert.equal(slack.received.length, before);
    } finally {
      gateway.coordinator.runMutation = runMutation;
    }
    assert.equal((await test(gateway, page, id)).status, 200);
    assert.equal(slack.received.length, before + 1);
  });

  it('refuses a test whose URL the key cannot open, sending nothing', async () => {
    let current = new InMemoryKeyWrapper();
    const gateway = await gatewayWith({ seed, alerts: { keyWrapper: () => current, slackDispatcher: slack.dispatcher } });
    const page = await signIn(gateway, ADMIN_USER);
    const { id } = await createSlack(gateway, page);
    current = new InMemoryKeyWrapper();
    const before = slack.received.length;
    const reply = await test(gateway, page, id);
    assert.equal(reply.status, 503, reply.text);
    assert.equal(code(reply), 'secret_storage_unavailable');
    assert.equal(slack.received.length, before);
    assertNoSecret(reply.text, 'the refusal');
    assert.ok(gateway.warnings.some((warning) => warning.includes(`channel ${id}'s URL could not be opened`)));
  });

  it('answers a test that raced a replacement of the URL as a conflict to retry, never as a key fault', async () => {
    const gateway = await gatewayWith({ seed, alerts: { keyWrapper: () => wrapper, slackDispatcher: slack.dispatcher } });
    const page = await signIn(gateway, ADMIN_USER);
    const { id } = await createSlack(gateway, page);
    // The sealed record as a replacement committed after the test read the channel leaves it: the URL at the next version.
    const next = await sealAlertField(() => wrapper, alertSecretSlot({ channelId: storedChannel(gateway, id).channelId, destinationVersion: 2 }), slackHookUrl(`${HOOK_TOKEN}Next`), () => undefined);
    const read = gateway.store.getEntity.bind(gateway.store);
    let raced = false;
    gateway.store.getEntity = async (namespace, kind, entityId) => {
      const entity = await read(namespace, kind, entityId);
      if (kind !== ALERT_CHANNEL_SECRET_KIND || entity === undefined) return entity;
      raced = true;
      return { ...entity, body: JSON.parse(JSON.stringify({ url: next })) as typeof entity.body };
    };
    const before = slack.received.length;
    const reply = await test(gateway, page, id);
    assert.ok(raced);
    assert.equal(reply.status, 409, reply.text);
    assert.equal(code(reply), 'write_conflict');
    assert.equal(slack.received.length, before, 'nothing is sent to either URL');
    assert.equal(gateway.warnings.some((warning) => warning.includes('could not be opened')), false);
  });


});
