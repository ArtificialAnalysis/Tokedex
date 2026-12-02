// What leaving takes away, and what it must not: another person's key stays
// theirs and is never revealed to whoever offboards; the leaver's own
// management-key secrets end with them; the plan follows every key minted or
// revealed through a key of theirs, however deep; and disabling someone stops
// the management keys whose secret they hold, however it reached them, until
// they are enabled again, and none whose secret they were never shown.

import assert from 'node:assert/strict';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest';
import type { AccessKeyRecord, ControlPrincipal } from '../contract/index.js';
import { ADMIN_USER, DEFAULT_WORKSPACE_ID, MEMBER_USER, OTHER_MEMBER, bearer, accessHarness, signIn, type AccessHarness, accessModels } from '../control-plane.fixtures.js';
import { keysHeldBy, personKeyLineage } from '../key-lineage.js';
import { errorCode, json, masterPage } from './identity.fixtures.js';

const chatBody = () => ({ model: accessModels().model, messages: [{ role: 'user', content: 'hi' }] });
const ADMIN_GRANTS = [{ permissions: ['management_keys.manage', 'management_keys.read', 'inference_keys.manage', 'inference_keys.read'], scope: {} }];

type Row = { keyId: string; actions: string[]; defaultAction: string; graces: string[]; defaultGrace: string | null; holdsSecret: boolean; via: string | null; holder: string | null };

function chat(harness: AccessHarness, token: string): Promise<Response> {
  return harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(token), body: JSON.stringify(chatBody()) });
}

async function created(response: Response): Promise<{ readonly id: string; readonly token: string }> {
  const body = await json(response);
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: String(body['id']), token: String(body['token']) };
}

function managementKey(harness: AccessHarness, headers: Record<string, string>, name: string): Promise<{ readonly id: string; readonly token: string }> {
  return harness.request('/control/v1/management-keys', { method: 'POST', headers, body: JSON.stringify({ name, grants: ADMIN_GRANTS }) }).then(created);
}

function me(harness: AccessHarness, token: string): Promise<number> {
  return harness.request('/control/v1/me', { headers: bearer(token) }).then((response) => response.status);
}

async function planOf(harness: AccessHarness, headers: Record<string, string>, userId: string): Promise<Record<string, unknown>> {
  const response = await harness.request(`/control/v1/users/${userId}/offboarding`, { headers });
  const plan = await json(response);
  assert.equal(response.status, 200, JSON.stringify(plan));
  return plan;
}

const rows = (plan: Record<string, unknown>, list: string) => plan[list] as Row[];

describe('offboarding: the plan', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('is flat: where personal keys may go, the roles held and the notes sit beside the key rows', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    await created(await harness.request('/control/v1/inference-keys', {
      method: 'POST',
      headers: ada,
      body: JSON.stringify({ name: 'mo-agent', allowedModels: null, owner: { kind: 'personal', userId: MEMBER_USER, workspaceId: DEFAULT_WORKSPACE_ID }, secretless: true }),
    }));
    const plan = await planOf(harness, ada, MEMBER_USER);
    assert.deepEqual(Object.keys(plan).sort(), [
      'automationKeys', 'notes', 'object', 'othersKeys', 'pendingInvites', 'personalKeys', 'personalTokens', 'planDigest', 'roles', 'sessions', 'transferTargets', 'userId',
    ]);
    assert.deepEqual(plan['transferTargets'], [{ owner: { kind: 'service', userId: null, workspaceId: DEFAULT_WORKSPACE_ID }, label: 'Workspace key in Default' }]);
    assert.deepEqual(plan['roles'], [
      { role: 'member', workspaceId: null, workspaceName: null, source: 'manual', providerId: null, expiresAt: null },
      { role: 'developer', workspaceId: DEFAULT_WORKSPACE_ID, workspaceName: 'Default', source: 'manual', providerId: null, expiresAt: null },
    ]);
    assert.ok((plan['notes'] as string[]).includes('Developer of Default (manual)'));
  });
});

describe('offboarding: other people\'s keys', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('offboarding-keeps-holders-keys: an offerer\'s leaving keeps the keys they offered, reveals none of them, and succeeds with an offer outstanding', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const offer = (userId: string, name: string) => harness.request('/control/v1/inference-keys', {
      method: 'POST',
      headers: ada,
      body: JSON.stringify({ name, allowedModels: null, owner: { kind: 'personal', userId, workspaceId: null }, secretless: true }),
    }).then(async (response) => String((await json(response))['id']));
    const forMo = await offer(MEMBER_USER, 'for mo');
    const forNoor = await offer(OTHER_MEMBER, 'for noor, not picked up yet');
    const mo = await signIn(harness, MEMBER_USER);
    const picked = await created(await harness.request(`/control/v1/inference-keys/${forMo}/pickup`, { method: 'POST', headers: mo }));
    assert.equal((await chat(harness, picked.token)).status, 200);

    const master = await masterPage(harness);
    const plan = await planOf(harness, master, ADMIN_USER);
    assert.deepEqual(rows(plan, 'automationKeys').map((row) => row.keyId), [], 'another person\'s key is not the leaver\'s automation');
    const others = rows(plan, 'othersKeys');
    assert.deepEqual(others.map((row) => [row.keyId, row.holder, row.actions, row.defaultAction, row.graces]).sort(), [
      [forMo, MEMBER_USER, ['keep', 'revoke'], 'keep', []],
      [forNoor, OTHER_MEMBER, ['keep', 'revoke'], 'keep', []],
    ].sort());
    const rotate = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: { [forMo]: { action: 'rotate', grace: 'now' } } }) });
    assert.equal(rotate.status, 400, 'rotating someone else\'s key is not on offer');
    const beyondKeys = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {}, decision: null }) });
    assert.equal(beyondKeys.status, 400, 'a deprovision takes the plan digest and its key decisions, nothing else');
    assert.equal(await errorCode(beyondKeys), 'validation_failed');
    const noted = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: { [forMo]: { action: 'keep', note: 'stays with Mo' } } }) });
    assert.equal(noted.status, 400, 'a key decision takes action, to and grace, nothing else');
    assert.deepEqual(await json(noted).then((reply) => reply['error']), { message: 'unknown field "note"', type: 'invalid_request_error', code: 'validation_failed', param: `keys.${forMo}.note` });

    const done = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'] }) });
    const body = await json(done);
    assert.equal(done.status, 200, JSON.stringify(body));
    assert.deepEqual(body['revealed'], [], 'nothing of anyone else\'s was revealed');
    harness.now += 25 * 3_600_000;
    assert.equal((await chat(harness, picked.token)).status, 200, 'Mo\'s key is still his, past any grace window');
    const record = harness.runtime.service.model().records.get(forMo);
    assert.equal(record?.heldBy?.userId, MEMBER_USER);
    const noor = await signIn(harness, OTHER_MEMBER);
    assert.equal((await harness.request(`/control/v1/inference-keys/${forNoor}/pickup`, { method: 'POST', headers: noor })).status, 201, 'the offer outlives its offerer');
  });
});

describe('offboarding: the leaver\'s management-key secrets and what was minted through them', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('offboarding-ends-held-secrets: a default deprovision ends the old secret of a management key the leaver held, and no grace is accepted for it', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const scripts = await managementKey(harness, ada, 'ada-scripts');
    const master = await masterPage(harness);
    const plan = await planOf(harness, master, ADMIN_USER);
    const row = rows(plan, 'automationKeys').find((entry) => entry.keyId === scripts.id);
    assert.deepEqual([row?.actions, row?.defaultAction, row?.graces, row?.defaultGrace, row?.holdsSecret], [['rotate', 'revoke'], 'rotate', ['now'], 'now', true]);
    const graced = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: { [scripts.id]: { action: 'rotate', grace: '24h' } } }) });
    assert.equal(graced.status, 400);
    assert.match(await graced.text(), /management key's old secret ends with the offboarding/);

    const done = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    const body = await json(done);
    assert.equal(done.status, 200, JSON.stringify(body));
    assert.equal(await me(harness, scripts.token), 401, 'her copy of the old secret stopped with her');
    const persisted = await harness.request('/control/v1/management-keys', { method: 'POST', headers: bearer(scripts.token), body: JSON.stringify({ name: 'ci-helper', grants: ADMIN_GRANTS }) });
    assert.equal(persisted.status, 401, 'so it mints nothing that could outlive the plan');
    const revealed = (body['revealed'] as { keyId: string; token: string; warning: string | null }[]).find((entry) => entry.keyId === scripts.id);
    assert.equal(revealed?.warning, null);
    assert.equal(await me(harness, String(revealed?.token)), 200, 'the automation carries on with the secret the administrator now holds');
  });
});

describe('offboarding: keys minted or revealed through the leaver\'s keys', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('offboarding-follows-lineage: the plan lists every key minted through hers, transitively, even through one she revoked', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const first = await managementKey(harness, ada, 'ada-scripts');
    const second = await managementKey(harness, bearer(first.token), 'nightly-export');
    const third = await managementKey(harness, bearer(second.token), 'deeper');
    const inference = await created(await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(third.token), body: JSON.stringify({ name: 'after-leaving', allowedModels: null }) }));
    // Covering her tracks: the first key goes, what it minted stays.
    assert.equal((await harness.request(`/control/v1/management-keys/${first.id}/revoke`, { method: 'POST', headers: ada, body: JSON.stringify({ reason: 'operator' }) })).status, 200);

    const master = await masterPage(harness);
    const plan = await planOf(harness, master, ADMIN_USER);
    const listed = rows(plan, 'automationKeys');
    assert.deepEqual(listed.map((row) => [row.keyId, row.via, row.holdsSecret]).sort(), [
      [second.id, first.id, true],
      [third.id, second.id, true],
      [inference.id, third.id, true],
    ].sort());
    const keys = Object.fromEntries(listed.map((row) => [row.keyId, { action: 'revoke' }]));
    const done = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys }) });
    assert.equal(done.status, 200, await done.clone().text());
    assert.equal(await me(harness, second.token), 401);
    assert.equal(await me(harness, third.token), 401);
    assert.equal((await chat(harness, inference.token)).status, 401);
  });
});

describe('disabling someone who holds management keys', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('disable-suspends-held-keys: the keys whose secret she holds stop by projection, rotating one cannot leave her old secret a grace window, and enabling restores them', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const scripts = await managementKey(harness, ada, 'ada-scripts');
    const planted = await managementKey(harness, bearer(scripts.token), 'planted');
    const revisions = [scripts.id, planted.id].map((keyId) => harness.runtime.service.model().records.get(keyId)?.recordRevision);

    const master = await masterPage(harness);
    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/disable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
    assert.equal(await me(harness, scripts.token), 401, 'the key she minted and holds');
    assert.equal(await me(harness, planted.token), 401, 'and the key revealed through it');
    assert.equal((await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(planted.token), body: JSON.stringify({ name: 'while-disabled', allowedModels: null }) })).status, 401);
    assert.deepEqual([scripts.id, planted.id].map((keyId) => harness.runtime.service.model().records.get(keyId)?.recordRevision), revisions, 'no key was written');

    const graced = await harness.request(`/control/v1/management-keys/${scripts.id}/rotate`, { method: 'POST', headers: master, body: JSON.stringify({ grace: '24h' }) });
    assert.equal(graced.status, 400, await graced.clone().text());
    assert.equal(await errorCode(graced), 'validation_failed');

    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/enable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
    assert.equal(await me(harness, scripts.token), 200);
    assert.equal(await me(harness, planted.token), 200);
  });
});

describe('disabling someone who re-secreted management keys through keys she holds', () => {
  let harness: AccessHarness;
  let master: Record<string, string>;
  beforeEach(async () => {
    harness = await accessHarness();
    master = await masterPage(harness);
  });
  afterEach(async () => {
    await harness.close();
  });

  const rotate = (headers: Record<string, string>, keyId: string) =>
    harness.request(`/control/v1/management-keys/${keyId}/rotate`, { method: 'POST', headers, body: JSON.stringify({ grace: 'now' }) }).then(created);
  const disableAda = async () => {
    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/disable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
  };
  /** Each key is on her plan as one whose secret she holds, never offered keep, and a keep for it is refused. */
  const heldOnHerPlan = async (keyIds: readonly string[]) => {
    const plan = await planOf(harness, master, ADMIN_USER);
    const listed = rows(plan, 'automationKeys');
    for (const keyId of keyIds) {
      const row = listed.find((entry) => entry.keyId === keyId);
      assert.deepEqual([row?.holdsSecret, row?.actions, row?.defaultAction], [true, ['rotate', 'revoke'], 'rotate'], keyId);
      const kept = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: { [keyId]: { action: 'keep' } } }) });
      assert.equal(kept.status, 400, keyId);
      assert.equal(await errorCode(kept), 'validation_failed');
    }
    return listed;
  };

  it('a key re-secreted through itself stays hers: it stops when she is disabled, mints nothing while she is, cannot leave her a grace window, and is never offered keep', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const scripts = await managementKey(harness, ada, 'ada-scripts');
    const rotated = await rotate(bearer(scripts.token), scripts.id);
    assert.equal(await me(harness, scripts.token), 401, 'the old secret ended');
    assert.equal(harness.runtime.service.model().records.get(scripts.id)?.heldBy?.userId, ADMIN_USER, 'whoever presented its old secret was shown the new one');

    await disableAda();
    assert.equal(await me(harness, rotated.token), 401);
    const planted = await harness.request('/control/v1/management-keys', { method: 'POST', headers: bearer(rotated.token), body: JSON.stringify({ name: 'planted', grants: ADMIN_GRANTS }) });
    assert.equal(planted.status, 401, 'so it plants nothing that could outlive her');
    const graced = await harness.request(`/control/v1/management-keys/${scripts.id}/rotate`, { method: 'POST', headers: master, body: JSON.stringify({ grace: '24h' }) });
    assert.equal(graced.status, 400, 'rotating it ends the secret she holds at once');
    assert.equal(await errorCode(graced), 'validation_failed');
    await heldOnHerPlan([scripts.id]);
  });

  it('two keys re-secreted through each other both stay hers', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const first = await managementKey(harness, ada, 'ada-first');
    const second = await managementKey(harness, ada, 'ada-second');
    const firstNow = await rotate(bearer(second.token), first.id);
    const secondNow = await rotate(bearer(firstNow.token), second.id);

    await disableAda();
    assert.deepEqual([await me(harness, firstNow.token), await me(harness, secondNow.token)], [401, 401]);
    await heldOnHerPlan([first.id, second.id]);
  });

  it('a key minted through hers stays hers after someone else re-secrets the key it came through', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const parent = await managementKey(harness, ada, 'ada-scripts');
    const child = await managementKey(harness, bearer(parent.token), 'nightly-export');
    // The operator takes the parent over: its current secret is theirs now, the child's is still hers.
    const parentNow = await rotate(master, parent.id);

    await disableAda();
    assert.equal(await me(harness, child.token), 401, 'she was shown the child\'s secret');
    assert.equal(await me(harness, parentNow.token), 200, 'the parent\'s secret is the operator\'s');
    const listed = await heldOnHerPlan([child.id]);
    const parentRow = listed.find((entry) => entry.keyId === parent.id);
    assert.deepEqual([parentRow?.holdsSecret, parentRow?.actions], [false, ['rotate', 'revoke', 'keep']]);
  });

  it('a key minted through hers by a request that commits after her disable stops with her too', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const scripts = await managementKey(harness, ada, 'ada-scripts');
    // Re-secreted through itself, so nothing but its own stamp ties it to her.
    await rotate(bearer(scripts.token), scripts.id);
    const record = harness.runtime.service.model().records.get(scripts.id)!;
    // Resolved through her key before her disable landed, and planned after
    // it, on the service directly: the control gate would judge such a
    // request again and refuse it, so here only the key's stamp ties it to her.
    const viaHerKey: ControlPrincipal = { kind: 'management_key', keyId: scripts.id, generation: 1, owner: record.owner, grants: record.grants!, via: { method: 'bearer' } };
    await disableAda();
    const planted = await harness.runtime.service.mutate(viaHerKey, {
      action: 'management_key.create',
      resource: { type: 'management_key', id: 'pending' },
      plan: (tx) => tx.keys.create({ type: 'management', name: 'planted', owner: { kind: 'none', userId: null, workspaceId: null }, expiresAt: record.expiresAt, grants: ADMIN_GRANTS }),
    });
    assert.equal(harness.runtime.service.model().records.get(planted.keyId)?.heldBy?.userId, ADMIN_USER);
    assert.equal(await me(harness, String(planted.token)), 401);
    await heldOnHerPlan([planted.keyId]);
  });

  it('a key revealed through one of hers before she held it is not hers, nor is a secret revealed through it since: they keep working, and keep is offered', async () => {
    const shared = await managementKey(harness, master, 'ops-shared');
    const exporter = await managementKey(harness, bearer(shared.token), 'nightly-export');
    const ada = await signIn(harness, ADMIN_USER);
    const sharedNow = await rotate(ada, shared.id);
    // The script goes on re-secreting its key and minting through it after
    // she takes the shared key over; she is shown none of these secrets.
    const exporterNow = await rotate(bearer(exporter.token), exporter.id);
    const child = await managementKey(harness, bearer(exporterNow.token), 'nightly-child');
    const records = harness.runtime.service.model().records;
    assert.deepEqual([records.get(exporter.id)?.heldBy?.userId, records.get(child.id)?.heldBy?.userId], [null, null]);

    await disableAda();
    assert.equal(await me(harness, sharedNow.token), 401, 'she holds the shared key\'s secret now');
    assert.deepEqual([await me(harness, exporterNow.token), await me(harness, child.token)], [200, 200], 'she was never shown these');
    await heldOnHerPlan([shared.id]);
    const listed = rows(await planOf(harness, master, ADMIN_USER), 'automationKeys');
    const row = (keyId: string) => listed.find((entry) => entry.keyId === keyId);
    assert.deepEqual([row(exporter.id)?.holdsSecret, row(exporter.id)?.via, row(exporter.id)?.actions], [false, shared.id, ['rotate', 'revoke', 'keep']]);
    assert.deepEqual([row(child.id)?.holdsSecret, row(child.id)?.via, row(child.id)?.actions], [false, exporter.id, ['rotate', 'revoke', 'keep']]);
  });

  it('a secret a rotation superseded reveals nothing in its grace window, so it can neither plant a key nor take its own back', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const scripts = await managementKey(harness, ada, 'ada-scripts');
    // The operator takes her key over, leaving her old secret a grace window.
    const taken = await created(await harness.request(`/control/v1/management-keys/${scripts.id}/rotate`, { method: 'POST', headers: master, body: JSON.stringify({ grace: '24h' }) }));
    assert.equal(await me(harness, scripts.token), 200, 'her old secret still works until its grace ends');
    const keyCount = harness.runtime.service.model().records.size;

    const refused = [
      await harness.request('/control/v1/management-keys', { method: 'POST', headers: bearer(scripts.token), body: JSON.stringify({ name: 'planted', grants: ADMIN_GRANTS }) }),
      await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(scripts.token), body: JSON.stringify({ name: 'planted', allowedModels: null, owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID } }) }),
      await harness.request(`/control/v1/management-keys/${scripts.id}/rotate`, { method: 'POST', headers: bearer(scripts.token), body: JSON.stringify({ grace: 'now', endPreviousGrace: true }) }),
    ];
    assert.deepEqual(refused.map((response) => response.status), [403, 403, 403]);
    assert.deepEqual(await Promise.all(refused.map(errorCode)), ['permission_denied', 'permission_denied', 'permission_denied']);
    assert.equal(harness.runtime.service.model().records.size, keyCount, 'nothing was minted');
    assert.equal(await me(harness, taken.token), 200, 'the operator still holds the key');
    await created(await harness.request('/control/v1/management-keys', { method: 'POST', headers: bearer(taken.token), body: JSON.stringify({ name: 'operators', grants: ADMIN_GRANTS }) }));
  });
});

describe('key lineage', () => {
  const base = (keyId: string, overrides: Partial<AccessKeyRecord>): AccessKeyRecord => ({
    keyId,
    type: 'management',
    name: keyId,
    description: null,
    status: 'active',
    owner: { kind: 'none', userId: null, workspaceId: null },
    createdAt: 0,
    createdBy: { kind: 'master_key', id: null },
    updatedAt: 0,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: null,
    allowedProviders: null,
    grants: [],
    preset: null,
    limits: { rpm: null },
    tags: [],
    extensions: {},
    secrets: [],
    heldBy: null,
    recordRevision: 1,
    ...overrides,
  });

  it('follows createdBy and heldBy through revoked keys, ends at a cycle, and tells what the person could hold from the stamps alone', () => {
    const user = 'usr_01J9ZX0000000000000000ADM1';
    const other = 'usr_01J9ZX0000000000000000MEM2';
    const records = [
      base('A', { createdBy: { kind: 'user', id: user }, heldBy: { userId: user, viaKeyId: null, label: null }, status: 'revoked' }),
      // Minted through A while she held it: the stamp names her.
      base('B', { createdBy: { kind: 'management_key', id: 'A' }, heldBy: { userId: user, viaKeyId: 'A', label: null } }),
      // Re-secreted by someone else since: still reached by createdBy, no longer held.
      base('C', { createdBy: { kind: 'management_key', id: 'B' }, heldBy: { userId: other, viaKeyId: null, label: null } }),
      // Two keys she re-secreted through each other: the walk ends, and both stay hers.
      base('D', { heldBy: { userId: user, viaKeyId: 'E', label: null } }),
      base('E', { createdBy: { kind: 'management_key', id: 'B' }, heldBy: { userId: user, viaKeyId: 'D', label: null } }),
      // A stamp that names no person is not followed: reached through B, not hers to hold.
      base('G', { heldBy: { userId: null, viaKeyId: 'B', label: null } }),
      // Revealed through C before someone else re-secreted C: still hers.
      base('H', { heldBy: { userId: user, viaKeyId: 'C', label: null } }),
      base('F', {}),
    ];
    const lineage = personKeyLineage(records, user);
    assert.deepEqual([...lineage.reach.entries()].sort(), [['B', 'A'], ['C', 'B'], ['D', 'E'], ['E', 'D'], ['G', 'B'], ['H', 'C']]);
    assert.deepEqual([...lineage.seen].sort(), ['B', 'D', 'E', 'H']);
    assert.deepEqual([...keysHeldBy(records, (holder) => holder === other)], ['C']);
  });
});
