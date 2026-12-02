// Who an alert is sent to when it is raised: the channels whose filter takes
// it, each person who may see it, each listed address once, and an address a
// person holds judged as that person. No address is ever in a delivery.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, it } from 'vitest';
import { createInMemoryAccessStore, type SpendAlert } from '@tokedex/ports';
import { ADMIN_USER, MEMBER_USER, PROJECT_VIEWER, PROJECT_WORKSPACE, T0, assignmentEntity, seedIdentity, userEntity } from '../control-plane.fixtures.js';
import { loadAccessModel } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { alertAddressRecipient } from '../../limits/alert-channels.js';
import type { AlertChannel, AlertChannelFilter, EmailAlertChannel, SlackAlertChannel } from '../../limits/entities.js';
import { addressHolders, channelAdmits, deliveryDrafts } from './fan-out.js';

const OTHER_WORKSPACE = 'ws_01J9ZX0000000000000000OTHR';
const VIEWER: `usr_${string}` = 'usr_01J9ZX0000000000000000VW01';
const SUSPENDED: `usr_${string}` = 'usr_01J9ZX0000000000000000SUS1';
/** An org viewer removed from the gateway, whose verified address was pat@example.test. */
const REMOVED: `usr_${string}` = 'usr_01J9ZX0000000000000000RM01';
/** A member who typed cfo@example.test when accepting an invite that named no address. */
const CLAIMANT: `usr_${string}` = 'usr_01J9ZX0000000000000000CM01';
/** Rae was removed and invited again: two records, one address. */
const RAE_BEFORE: `usr_${string}` = 'usr_01J9ZX0000000000000000RA01';
const RAE_AGAIN: `usr_${string}` = 'usr_01J9ZX0000000000000000RA02';
const KEY = '01J9ZX0000000000000000KEY1';

let sequence = 0;
const newId = (): string => `dlv_${String(++sequence).padStart(26, '0')}`;

const ANYWHERE: AlertChannelFilter = { minThreshold: 1, workspaceIds: null, perKeyDefaults: false };
const SETTER = { kind: 'master_key' as const, id: null };

function slack(id: string, filter: Partial<AlertChannelFilter> = {}, enabled = true): SlackAlertChannel {
  return {
    channelId: `ach_01J9ZX000000000000000000${id}` as SlackAlertChannel['channelId'],
    kind: 'slack', name: `slack ${id}`, enabled, filter: { ...ANYWHERE, ...filter }, destinationSetBy: SETTER, createdAt: T0, updatedAt: T0, destinationVersion: 1, slack: null,
  };
}

function email(id: string, people: readonly string[], addresses: readonly string[], filter: Partial<AlertChannelFilter> = {}): EmailAlertChannel {
  return {
    channelId: `ach_01J9ZX000000000000000000${id}` as EmailAlertChannel['channelId'],
    kind: 'email', name: `mail ${id}`, enabled: true, filter: { ...ANYWHERE, ...filter }, destinationSetBy: SETTER, createdAt: T0, updatedAt: T0,
    people: people as EmailAlertChannel['people'], addresses,
  };
}

type Subjected = Pick<SpendAlert, 'scope' | 'subject'>;

const ORG_ALERT: Subjected = {
  scope: { kind: 'org', id: 'org_default' },
  subject: { target: { kind: 'org' }, appliesVia: 'explicit', workspaceId: null, budgetWorkspaceId: null, keyOwnerUserId: null, names: { workspace: null, key: null } },
};
const PROJECT_ALERT: Subjected = {
  scope: { kind: 'workspace', id: PROJECT_WORKSPACE },
  subject: { target: { kind: 'workspace', id: PROJECT_WORKSPACE }, appliesVia: 'explicit', workspaceId: PROJECT_WORKSPACE, budgetWorkspaceId: PROJECT_WORKSPACE, keyOwnerUserId: null, names: { workspace: 'Project', key: null } },
};
const PER_KEY_ALERT: Subjected = {
  scope: { kind: 'key', id: KEY },
  subject: { target: { kind: 'each', member: 'key' }, appliesVia: 'default', workspaceId: PROJECT_WORKSPACE, budgetWorkspaceId: null, keyOwnerUserId: null, names: { workspace: 'Project', key: 'ci' } },
};

let model: AccessModel;

beforeAll(async () => {
  const store = createInMemoryAccessStore({ now: () => T0 });
  await seedIdentity(store, { projectViewer: true });
  const suspended = userEntity(SUSPENDED, 'Sam');
  await store.commit(randomUUID(), [
    // An org viewer, who sees every alert, and an org viewer whose account is disabled.
    { op: 'put_entity', entity: userEntity(VIEWER, 'Val'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000FV01', VIEWER, 'viewer'), expectedRevision: null },
    { op: 'put_entity', entity: { ...suspended, body: { ...suspended.body, status: 'disabled' } }, expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000FV02', SUSPENDED, 'viewer'), expectedRevision: null },
    { op: 'put_entity', entity: withBody(userEntity(REMOVED, 'Pat'), { status: 'deprovisioned' }), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000FV03', REMOVED, 'viewer'), expectedRevision: null },
    { op: 'put_entity', entity: withBody(userEntity(CLAIMANT, 'Cid'), { email: 'cfo@example.test', emailVerified: false }), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000FV04', CLAIMANT, 'member'), expectedRevision: null },
    { op: 'put_entity', entity: withBody(userEntity(RAE_BEFORE, 'Rae'), { status: 'deprovisioned' }), expectedRevision: null },
    { op: 'put_entity', entity: userEntity(RAE_AGAIN, 'Rae'), expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000FV05', RAE_AGAIN, 'viewer'), expectedRevision: null },
  ]);
  model = await loadAccessModel(store, T0);
});

function withBody<T extends { readonly body: object }>(entity: T, changes: Record<string, unknown>): T {
  return { ...entity, body: { ...entity.body, ...changes } };
}

function fanOut(alert: Subjected, channels: readonly AlertChannel[]) {
  return deliveryDrafts({ alert, channels, model, now: T0, newId });
}

describe('spend alerts: fan-out', () => {
  it('sends to a channel only what its filter takes: its workspaces, and per-key defaults when it opts in', () => {
    const anywhere = slack('S1');
    const project = slack('S2', { workspaceIds: [PROJECT_WORKSPACE] });
    const other = slack('S3', { workspaceIds: [OTHER_WORKSPACE] });
    const perKey = slack('S4', { perKeyDefaults: true });
    const off = slack('S5', {}, false);
    const channels = [anywhere, project, other, perKey, off];
    const to = (alert: Subjected) => fanOut(alert, channels).map((draft) => draft.channelId);
    // The whole gateway's alert reaches only channels with no workspace list.
    assert.deepEqual(to(ORG_ALERT), [anywhere.channelId, perKey.channelId]);
    assert.deepEqual(to(PROJECT_ALERT), [anywhere.channelId, project.channelId, perKey.channelId]);
    // One default can raise an alert per key: only a channel that asked for them.
    assert.deepEqual(to(PER_KEY_ALERT), [perKey.channelId]);
    assert.equal(channelAdmits(other.filter, PROJECT_ALERT), false);
  });


  it('sends a person only an alert they may see, and only while they are active', () => {
    const channel = email('E1', [ADMIN_USER, VIEWER, MEMBER_USER, PROJECT_VIEWER, SUSPENDED], []);
    const recipients = (alert: Subjected) => fanOut(alert, [channel]).map((draft) => draft.recipient);
    // The org's money is for org readers; a workspace viewer and a member see none of it.
    assert.deepEqual(recipients(ORG_ALERT), [`user:${ADMIN_USER}`, `user:${VIEWER}`]);
    // The project's own budget is its viewer's too.
    assert.deepEqual(recipients(PROJECT_ALERT), [`user:${ADMIN_USER}`, `user:${VIEWER}`, `user:${PROJECT_VIEWER}`]);
  });

  it('names an address by its digest alone, and judges one a person holds as that person', () => {
    const outside = 'finance@outside.example';
    // Mo is a member: an address of theirs typed into the channel still only gets what Mo may see.
    const channel = email('E1', [], [outside, 'mo@example.test', 'val@example.test']);
    const drafts = fanOut(ORG_ALERT, [channel]);
    assert.deepEqual(drafts.map((draft) => [draft.recipientKind, draft.recipient]), [
      ['address', alertAddressRecipient(outside)],
      ['address', alertAddressRecipient('val@example.test')],
    ]);
    assert.match(drafts[0]!.recipient, /^address:[0-9a-f]{64}$/);
    const text = JSON.stringify(drafts);
    for (const address of [outside, 'mo@example.test', 'val@example.test', 'outside.example']) assert.equal(text.includes(address), false, address);
  });

  it('sends nothing to the address of someone removed, and judges no address by a claim nobody verified', () => {
    const channel = email('E1', [], ['pat@example.test', 'cfo@example.test', 'rae@example.test']);
    // Pat could see the org's money, and is gone: their mailbox gets nothing,
    // not everything the channel takes. Cid only typed the CFO's address, so
    // it is still the CFO's, sent what the channel takes. Rae is back: hers.
    assert.deepEqual(fanOut(ORG_ALERT, [channel]).map((draft) => draft.recipient), [alertAddressRecipient('cfo@example.test'), alertAddressRecipient('rae@example.test')]);
    const holders = addressHolders(model.identity.users.values());
    assert.equal(holders.get('pat@example.test')?.id, REMOVED);
    assert.equal(holders.get('rae@example.test')?.id, RAE_AGAIN, 'the person on the gateway before the one removed');
    assert.equal(holders.has('cfo@example.test'), false);
  });

});
