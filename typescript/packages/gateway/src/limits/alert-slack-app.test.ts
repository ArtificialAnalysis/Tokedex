// The Slack app as the model reads it and as a plan writes it. A record this
// build cannot read reads as no app connected, with one warning, and the model
// still builds over it; its sealed record never enters the model; a plan
// writes over that record at the revision its mutation prefetched, and
// removes it with the app.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { createInMemoryAccessStore, type StoredEntity } from '@tokedex/ports';
import { MASTER, workspacesService } from '../access/access.fixtures.js';
import type { AccessService, FoundationAccessTx } from '../access/service.js';
import type { SealedAlertField } from './alert-channels.js';
import { alertSlackAppSecretRef, parseAlertSlackAppSecrets, type AlertSlackAppSecrets } from './alert-slack-app.js';
import {
  ALERT_SLACK_APP_ID,
  ALERT_SLACK_APP_KIND,
  ALERT_SLACK_APP_SECRET_KIND,
  LIMITS_NAMESPACE,
  parseAlertSlackAppBody,
  readLimitsEntities,
  serializeAlertSlackApp,
  type AlertSlackApp,
} from './entities.js';

const NOW = Date.UTC(2026, 9, 17, 12);
const ULID = (tail: string): string => `01J9ZX${'0'.repeat(20 - tail.length)}${tail}`;

const APP: AlertSlackApp = {
  connectionId: 'Q2FuYXJ5Q29ubmVjdGlvbg',
  clientId: '1234567890.9876543210',
  version: 2,
  redirectUrl: 'https://gateway.example.com/alerts/slack/',
  connectedBy: { kind: 'user', id: `usr_${ULID('ADM1')}` },
  createdAt: NOW,
  updatedAt: NOW,
};

const sealed = (tail: string): SealedAlertField => ({ sealId: ULID(tail), envelope: { ciphertext: 'opaque at this layer' } });
const SECRETS: AlertSlackAppSecrets = { clientSecret: sealed('0001') };

function entity(kind: string, body: Record<string, unknown>, id: string = ALERT_SLACK_APP_ID, recordRevision = 1): StoredEntity {
  const at = new Date(NOW).toISOString();
  return { namespace: LIMITS_NAMESPACE, kind, id, uniqueKey: null, parentId: null, status: null, body: body as StoredEntity['body'], createdAt: at, updatedAt: at, deletedAt: null, recordRevision };
}

function draftOf(app: AlertSlackApp): Omit<AlertSlackApp, 'createdAt' | 'updatedAt'> {
  const { createdAt: _created, updatedAt: _updated, ...draft } = app;
  return draft;
}

function write<R>(service: AccessService, plan: (tx: FoundationAccessTx) => R, prefetch = false): Promise<R> {
  return service.mutate(MASTER, {
    action: 'alert_slack_app.set',
    resource: { type: 'alert_slack_app', id: ALERT_SLACK_APP_ID },
    ...(prefetch ? { prefetch: [alertSlackAppSecretRef()] } : {}),
    plan,
  });
}

describe('the Slack app: the stored shape', () => {
  it('round-trips, its connection included, and ignores a field a later build adds', () => {
    assert.deepEqual(parseAlertSlackAppBody(ALERT_SLACK_APP_ID, serializeAlertSlackApp(APP)), APP);
    assert.deepEqual(parseAlertSlackAppBody(ALERT_SLACK_APP_ID, { ...serializeAlertSlackApp(APP), cloud: 'commercial' }), APP);
    assert.deepEqual(parseAlertSlackAppBody(ALERT_SLACK_APP_ID, serializeAlertSlackApp({ ...APP, redirectUrl: null })).redirectUrl, null);
    assert.deepEqual(parseAlertSlackAppSecrets(JSON.parse(JSON.stringify(SECRETS))), SECRETS);
  });

  it('refuses a malformed app by the field at fault', () => {
    for (const [change, param] of [
      [{ connectionId: 'short' }, 'connectionId'],
      [{ connectionId: undefined }, 'connectionId'],
      [{ clientId: '1234567890' }, 'clientId'],
      [{ clientId: '1234.5678 ' }, 'clientId'],
      [{ version: 0 }, 'version'],
      [{ redirectUrl: 'http://gateway.example.com/alerts/slack/' }, 'redirectUrl'],
      [{ connectedBy: { kind: 'anyone', id: null } }, 'connectedBy'],
      [{ updatedAt: 'now' }, 'updatedAt'],
    ] as const) {
      assert.throws(() => parseAlertSlackAppBody(ALERT_SLACK_APP_ID, { ...serializeAlertSlackApp(APP), ...change }), { param }, JSON.stringify(change));
    }
    assert.throws(() => parseAlertSlackAppBody('set_other', serializeAlertSlackApp(APP)), { param: 'id' });
    assert.throws(() => parseAlertSlackAppSecrets({ clientSecret: { sealId: 'x', envelope: {} } }), { param: 'clientSecret' });
  });
});

describe('the Slack app: the model reads it tolerantly', () => {
  it('reads an app it cannot read as none connected, warning once for each record, and reads every other record', () => {
    const warnings: string[] = [];
    const readable = readLimitsEntities([entity(ALERT_SLACK_APP_KIND, serializeAlertSlackApp(APP))], (message) => warnings.push(message));
    assert.deepEqual(readable.alertSlackApp, APP);
    assert.equal(readLimitsEntities([], (message) => warnings.push(message)).alertSlackApp, null, 'none connected');

    const unreadable = [entity(ALERT_SLACK_APP_KIND, { ...serializeAlertSlackApp(APP), clientId: 'not-a-client-id' }, ALERT_SLACK_APP_ID, 7)];
    assert.equal(readLimitsEntities(unreadable, (message) => warnings.push(message)).alertSlackApp, null);
    readLimitsEntities(unreadable, (message) => warnings.push(message));
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0]!, /^\[tokedex\] spend alerts: the connected Slack app cannot be read by this build \(clientId is a Slack app's Client ID\), so it reads as not connected$/);
    assert.equal(warnings[0]!.includes('not-a-client-id'), false, 'the value is not repeated into the log');
    // Written again, it is a record of its own, and said once more.
    readLimitsEntities([{ ...unreadable[0]!, recordRevision: 8 }], (message) => warnings.push(message));
    assert.equal(warnings.length, 2);

    // Only the singleton is the app, and a sealed record is never read as one.
    const stray = readLimitsEntities([
      entity(ALERT_SLACK_APP_KIND, serializeAlertSlackApp(APP)),
      entity(ALERT_SLACK_APP_KIND, serializeAlertSlackApp({ ...APP, clientId: '1.1' }), 'set_other'),
      entity(ALERT_SLACK_APP_SECRET_KIND, JSON.parse(JSON.stringify(SECRETS)) as Record<string, unknown>),
    ], (message) => warnings.push(message));
    assert.deepEqual(stray.alertSlackApp, APP);
    assert.equal(warnings.length, 2);
  });

});

describe('the Slack app: written in a plan', () => {
  async function seeded(): Promise<{ readonly service: AccessService; readonly store: ReturnType<typeof createInMemoryAccessStore> }> {
    const store = createInMemoryAccessStore();
    const { service } = await workspacesService({ store, now: () => NOW });
    await write(service, (tx) => tx.alertSlackApp.put(draftOf(APP), SECRETS), true);
    return { service, store };
  }

  async function storedSecrets(store: ReturnType<typeof createInMemoryAccessStore>): Promise<StoredEntity | undefined> {
    return store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID);
  }


  it('writes over the sealed record at the revision its mutation prefetched', async () => {
    const { store } = await seeded();
    const replaced: AlertSlackAppSecrets = { clientSecret: sealed('0002') };
    const later = NOW + 60_000;
    const { service: next } = await workspacesService({ store, now: () => later });
    const written = await write(next, (tx) => tx.alertSlackApp.put({ ...draftOf(APP), version: 3 }, replaced), true);
    assert.deepEqual([written.createdAt, written.updatedAt], [NOW, later], 'the same connection keeps when it began');
    const record = await storedSecrets(store);
    assert.deepEqual(parseAlertSlackAppSecrets(record?.body), replaced);
    assert.equal(record?.recordRevision, 2, 'written over the revision the plan read, not as a new record');
    assert.equal(next.model().limitsRecords.alertSlackApp?.version, 3);
    // Another connection begins again.
    const other = await write(next, (tx) => tx.alertSlackApp.put({ ...draftOf(APP), connectionId: 'T3RoZXJDb25uZWN0aW9uWA', version: 1 }, replaced), true);
    assert.equal(other.createdAt, later);
  });

  it('refuses a draft the model would not read, naming the field, and stages nothing', async () => {
    const { service, store } = await seeded();
    await assert.rejects(write(service, (tx) => tx.alertSlackApp.put({ ...draftOf(APP), clientId: 'abc' }, SECRETS), true), { code: 'validation_failed', details: { param: 'clientId' } });
    await assert.rejects(write(service, (tx) => tx.alertSlackApp.put(draftOf(APP), { clientSecret: { sealId: 'x', envelope: {} } }), true), { code: 'validation_failed', details: { param: 'clientSecret' } });
    assert.equal((await storedSecrets(store))?.recordRevision, 1);
  });

  it('removes the app with its sealed record, readable or not, and a staged removal never reads back', async (t: TestContext) => {
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, store } = await seeded();
    await write(service, (tx) => {
      tx.alertSlackApp.remove();
      assert.equal(tx.alertSlackApp.get(), undefined);
    }, true);
    assert.equal(await store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID), undefined);
    assert.equal(await storedSecrets(store), undefined);
    assert.equal(service.model().limitsRecords.alertSlackApp, null);
    await assert.rejects(write(service, (tx) => tx.alertSlackApp.remove(), true), { code: 'not_found' });

    // One this build cannot read goes too.
    await store.commit(randomUUID(), [{ op: 'put_entity', entity: entity(ALERT_SLACK_APP_KIND, { clientId: 42 }), expectedRevision: null }]);
    const { service: reread } = await workspacesService({ store, warn: () => undefined });
    await write(reread, (tx) => tx.alertSlackApp.remove(), true);
    assert.equal(await store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID), undefined);
  });
});
