// Alert channels as the model reads them and as a plan writes them. A channel
// this build cannot read is left out with one warning, and the model still
// builds over it, keys and budgets included; what Add to Slack learned of
// where a Slack channel posts is read when it is of the shape written and
// dropped, keeping the channel, when it is not; a channel's sealed record never
// enters the model; a plan reads that record only as its mutation prefetched
// it, a removal it staged reads as gone, and slots the store keeps unique
// hold an install to ten channels.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import { createInMemoryAccessStore, type StoredEntity } from '@tokedex/ports';
import { MASTER, workspacesService } from '../access/access.fixtures.js';
import { newEntityId, type EntityId } from '../access/contract/index.js';
import type { AccessService, FoundationAccessTx } from '../access/service.js';
import {
  MAX_ALERT_CHANNELS,
  alertAddressRecipient,
  alertChannelSecretRef,
  serializeSealedRecord,
  type AlertChannelDraft,
  type AlertChannelSecrets,
  type SealedAlertField,
} from './alert-channels.js';
import {
  ALERT_CHANNEL_KIND,
  ALERT_CHANNEL_SECRET_KIND,
  LIMITS_NAMESPACE,
  parseAlertChannelBody,
  parseSlackWebhookMeta,
  readLimitsEntities,
  serializeAlertChannel,
  type EmailAlertChannel,
  type SlackAlertChannel,
  type SlackWebhookMeta,
} from './entities.js';

const NOW = Date.UTC(2026, 9, 14, 12);
const ULID = (tail: string): string => `01J9ZX${'0'.repeat(20 - tail.length)}${tail}`;

const EMAIL: EmailAlertChannel = {
  channelId: `ach_${ULID('EMA1')}`,
  kind: 'email',
  name: 'Finance',
  enabled: true,
  filter: { minThreshold: 75, workspaceIds: null, perKeyDefaults: false },
  people: [`usr_${ULID('ADM1')}`],
  addresses: ['ap@example.com'],
  destinationSetBy: { kind: 'master_key', id: null },
  createdAt: NOW,
  updatedAt: NOW,
};

const SLACK: SlackAlertChannel = {
  channelId: `ach_${ULID('SC01')}`,
  kind: 'slack',
  name: 'Ops',
  enabled: true,
  filter: { minThreshold: 1, workspaceIds: [`ws_${ULID('CAB1')}`], perKeyDefaults: true },
  destinationVersion: 2,
  destinationSetBy: { kind: 'user', id: `usr_${ULID('ADM1')}` },
  createdAt: NOW,
  updatedAt: NOW,
  slack: null,
};

const META: SlackWebhookMeta = {
  via: 'add_to_slack',
  clientId: '1234567890.1234567890',
  redirectUrl: 'https://gateway.example.com/alerts/slack/',
  appId: 'A0CANARYAPP',
  channelId: 'C0CANARY',
  channelName: 'alerts',
  teamName: 'Canary Team',
};

/** A kind no build knows yet. */
const LATER_KIND = 'pager';

const sealed = (tail: string): SealedAlertField => ({ sealId: ULID(tail), envelope: { ciphertext: 'opaque at this layer' } });
const SECRETS: AlertChannelSecrets = { url: sealed('0001') };

function entity(kind: string, id: string, body: Record<string, unknown>, uniqueKey: string | null = null): Omit<StoredEntity, 'recordRevision'> {
  const at = new Date(NOW).toISOString();
  return { namespace: LIMITS_NAMESPACE, kind, id, uniqueKey, parentId: null, status: null, body: body as StoredEntity['body'], createdAt: at, updatedAt: at, deletedAt: null };
}

function draftOf<C extends EmailAlertChannel | SlackAlertChannel>(channel: C): Omit<C, 'createdAt' | 'updatedAt'> {
  const { createdAt: _created, updatedAt: _updated, ...draft } = channel;
  return draft;
}

function emailDraft(channelId: EntityId<'ach'> = newEntityId('ach')): AlertChannelDraft {
  return { ...draftOf(EMAIL), channelId };
}

function write<R>(service: AccessService, plan: (tx: FoundationAccessTx) => R, prefetch = false, channelId: string = SLACK.channelId): Promise<R> {
  return service.mutate(MASTER, {
    action: 'alert_channel.update',
    resource: { type: 'alert_channel', id: channelId },
    ...(prefetch ? { prefetch: [alertChannelSecretRef(channelId)] } : {}),
    plan,
  });
}

describe('alert channels: the stored shape', () => {

  it('refuses a malformed channel by the field at fault', () => {
    const body = (channel: object, change: Record<string, unknown>) => ({ ...serializeAlertChannel(channel as EmailAlertChannel), ...change });
    for (const [change, param] of [
      [{ name: 'Fin‮ance' }, 'name'],
      [{ name: ' Finance' }, 'name'],
      [{ addresses: ['ap@example.com, boss@example.com'] }, 'addresses[0]'],
      [{ addresses: ['Ap <ap@example.com>'] }, 'addresses[0]'],
      [{ addresses: ['ap@example.com', 'ap@example.com'] }, 'addresses[1]'],
      [{ people: ['someone'] }, 'people[0]'],
      [{ filter: { minThreshold: 0, workspaceIds: null, perKeyDefaults: false } }, 'filter.minThreshold'],
      [{ filter: { minThreshold: 50, workspaceIds: [], perKeyDefaults: false } }, 'filter.workspaceIds'],
      [{ kind: LATER_KIND }, 'kind'],
      [{ destinationSetBy: { kind: 'anyone', id: null } }, 'destinationSetBy'],
    ] as const) {
      assert.throws(() => parseAlertChannelBody(EMAIL.channelId, body(EMAIL, change)), { param }, JSON.stringify(change));
    }
    assert.throws(() => parseAlertChannelBody(SLACK.channelId, body(SLACK, { destinationVersion: 0 })), { param: 'destinationVersion' });
    // Nothing of where a Slack channel sends is ever on its record: a URL there is not read back.
    assert.deepEqual(parseAlertChannelBody(SLACK.channelId, body(SLACK, { url: 'https://hooks.slack.com/services/T0/B0/x' })), SLACK);
    assert.throws(() => parseAlertChannelBody('ach_x', serializeAlertChannel(EMAIL)), { param: 'channelId' });
  });

  it('keeps what Add to Slack learned of a Slack channel, and stores nothing for a pasted one', () => {
    const added: SlackAlertChannel = { ...SLACK, slack: META };
    assert.deepEqual(parseAlertChannelBody(added.channelId, serializeAlertChannel(added)), added);
    assert.deepEqual(serializeAlertChannel(added)['slack'], META);
    assert.equal('slack' in serializeAlertChannel(SLACK), false, 'a pasted channel\'s record says nothing of it');
    // Only what this build wrote is read: a field a later build adds is dropped.
    assert.deepEqual(parseSlackWebhookMeta({ ...META, cloud: 'gov' }), META);
    assert.deepEqual(parseSlackWebhookMeta({ ...META, appId: null, teamName: null }), { ...META, appId: null, teamName: null });
  });


  it('names an address by its digest only', () => {
    assert.equal(alertAddressRecipient('ap@example.com'), `address:${createHash('sha256').update('ap@example.com').digest('hex')}`);
  });
});

describe('alert channels: the model reads them tolerantly', () => {
  it('leaves out a channel it cannot read, warning once for each, and reads every other record', () => {
    const unknownKind = `ach_${ULID('SK11')}`;
    const malformed = `ach_${ULID('BAD1')}`;
    const entities = [
      entity(ALERT_CHANNEL_KIND, unknownKind, { ...serializeAlertChannel(EMAIL), kind: LATER_KIND }),
      entity(ALERT_CHANNEL_KIND, malformed, { name: 42 }),
      entity(ALERT_CHANNEL_KIND, 'not-an-id', serializeAlertChannel(EMAIL)),
      entity(ALERT_CHANNEL_KIND, SLACK.channelId, serializeAlertChannel(SLACK)),
      entity(ALERT_CHANNEL_KIND, EMAIL.channelId, serializeAlertChannel(EMAIL)),
      // A sealed record is never read as a channel.
      entity(ALERT_CHANNEL_SECRET_KIND, SLACK.channelId, serializeSealedRecord(SECRETS)),
    ].map((stored) => ({ ...stored, recordRevision: 1 }));
    const warnings: string[] = [];
    const read = readLimitsEntities(entities, (message) => warnings.push(message));
    assert.deepEqual(read.alertChannels, [EMAIL, SLACK]);
    readLimitsEntities(entities, (message) => warnings.push(message));
    assert.equal(warnings.length, 3, warnings.join('\n'));
    assert.ok(warnings.some((warning) => warning.includes(unknownKind)) && warnings.some((warning) => warning.includes(malformed)));
    assert.ok(warnings.some((warning) => warning.includes('a malformed id')), 'an id that is not a channel id is not repeated into the log');
    assert.ok(warnings.every((warning) => warning.startsWith('[tokedex] spend alerts: ') && !warning.includes('example.com')));
  });

});

describe('alert channels: written in a plan', () => {
  async function seeded(): Promise<{ readonly service: AccessService; readonly store: ReturnType<typeof createInMemoryAccessStore> }> {
    const { service, store } = await workspacesService();
    await write(service, (tx) => tx.alertChannels.create(draftOf(SLACK), SECRETS));
    return { service, store: store as ReturnType<typeof createInMemoryAccessStore> };
  }

  async function storedSecrets(store: ReturnType<typeof createInMemoryAccessStore>): Promise<StoredEntity | undefined> {
    return store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, SLACK.channelId);
  }



  it('removes a channel with its sealed record, and a staged removal never reads back', async () => {
    const { service, store } = await seeded();
    await write(service, (tx) => {
      tx.alertChannels.remove(SLACK.channelId);
      assert.equal(tx.alertChannels.get(SLACK.channelId), undefined);
      assert.equal(tx.alertChannels.secrets(SLACK.channelId), undefined, 'the prefetched record does not resurrect');
      assert.deepEqual(tx.alertChannels.list(), []);
    }, true);
    assert.equal(await store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, SLACK.channelId), undefined);
    assert.equal(await storedSecrets(store), undefined);
    assert.deepEqual(service.model().limitsRecords.alertChannels, []);
  });

  it('keeps a channel\'s kind and id, and pairs a sealed record only with a Slack channel', async () => {
    const { service } = await seeded();
    await assert.rejects(write(service, (tx) => tx.alertChannels.update({ ...emailDraft(SLACK.channelId) })), { code: 'validation_failed', details: { param: 'kind' } });
    await assert.rejects(write(service, (tx) => tx.alertChannels.create(draftOf(SLACK), SECRETS)), { code: 'unique_conflict' });
    await assert.rejects(write(service, (tx) => tx.alertChannels.create(emailDraft(), SECRETS)), /no sealed record/);
    await assert.rejects(write(service, (tx) => tx.alertChannels.create({ ...draftOf(SLACK), channelId: newEntityId('ach') }, null)), /created with its sealed record/);
    await assert.rejects(write(service, (tx) => tx.alertChannels.update(emailDraft())), { code: 'not_found' });
  });

  it('holds an install to ten channels, by slots the store keeps unique across writers', async () => {
    const store = createInMemoryAccessStore();
    const { service } = await workspacesService({ store });
    // Planned on the empty store, as another replica that has not yet seen the first create would be.
    const { service: stale } = await workspacesService({ store });
    const create = (on: AccessService) => write(on, (tx) => tx.alertChannels.create(emailDraft(), null));
    await create(service);
    // The store refuses the stale plan, and the writer plans again on what it
    // now reads, so the second create takes the next slot, never the first's.
    await create(stale);
    const stored = (await store.load({ namespaces: [LIMITS_NAMESPACE] })).entities.filter((entity) => entity.kind === ALERT_CHANNEL_KIND);
    assert.deepEqual(stored.map((entity) => entity.uniqueKey).sort(), ['slot:0', 'slot:1'], 'two writers never both take one slot');
    for (let index = 2; index < MAX_ALERT_CHANNELS; index += 1) await create(service);
    assert.equal(service.model().limitsRecords.alertChannels.length, MAX_ALERT_CHANNELS);
    await assert.rejects(create(service), { code: 'validation_failed' });
    const first = service.model().limitsRecords.alertChannels[0]!;
    await write(service, (tx) => tx.alertChannels.remove(first.channelId), false, first.channelId);
    await create(service);
    assert.equal(service.model().limitsRecords.alertChannels.length, MAX_ALERT_CHANNELS, 'a removed channel frees its slot');
  });
});
