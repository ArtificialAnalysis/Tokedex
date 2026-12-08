import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, describe, it } from 'vitest';
import { AccessRecordConflictError, createInMemoryAccessStore, type AccessStore } from '@tokedex/ports';
import { matchKeySecret, matchVerifiers } from '../auth/access-token.js';
import { accessCandidateRevision, createMutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { ROOT_ENV } from '../test-env.fixtures.js';
import { DEFAULT_WORKSPACE_ID, defaultWorkspace } from './workspaces/model.js';
import { WORKSPACE_KIND } from './workspaces/state.js';
import { INFERENCE_DRAFT, MASTER, mintInferenceKey, workspacesService } from './access.fixtures.js';
import { assignmentEntity, userEntity } from './control-plane.fixtures.js';
import { generateKeyId } from '../auth/key-id.js';
import { BUDGET_KIND, LIMITS_NAMESPACE } from '../limits/entities.js';
import { scopeIndexKey } from '../limits/snapshot.js';
import { ACCESS_WRITE_CONFLICT_RETRIES, type AccessService, type FoundationAccessTx } from './service.js';
import { AccessApiError, type ControlPrincipal, type GrantStatement } from './contract/index.js';
import { qualificationCapNanoUsd, withQualificationInferenceKey, type QualificationIdentityOptions } from './qualification-key.js';

const root = mkdtempSync(join(tmpdir(), 'aa-access-service-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const journalDir = () => join(root, `journal-${(dirs += 1)}`);

const WORKSPACE = 'ws_01J9ZX0000000000000000EEE2';
const HOLDER = 'usr_01J9ZX0000000000000000EEE1';

/** A store holding a person who develops in the Default workspace, where a personal key lives. */
async function storeWithHolder(status: 'active' | 'disabled' = 'active'): Promise<AccessStore> {
  const store = createInMemoryAccessStore();
  const person = userEntity(HOLDER, 'Eve');
  await store.commit('seed', [
    { op: 'put_entity', entity: { ...person, body: { ...person.body, status } }, expectedRevision: null },
    { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000EEE1', HOLDER, 'workspace_developer', { workspaceId: DEFAULT_WORKSPACE_ID }), expectedRevision: null },
  ]);
  return store;
}

/** The budget set on this key alone, if any, as the model holds it. */
function ownBudget(service: AccessService, keyId: string) {
  return service.model().limitsRecords.budgets.find((budget) => budget.target.kind === 'key' && budget.target.id === keyId);
}

describe('access service', () => {
  it('keeps a qualification key server-only, names one candidate and commits its entered total budget with it', async () => {
    const { service, store } = await workspacesService();
    const now = Date.now();
    const principal: ControlPrincipal = { kind: 'master', breakGlass: false, credentialFingerprint: 'hmac1:v1:fixture',
      via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1', csrfToken: 'synthetic', authenticatedAt: now,
        credentialBinding: { kind: 'master', verifierDigest: 'synthetic', bootEpoch: 1 } } };
    const controller = new AbortController();
    let dispatched = 0;
    let keyId = '';
    let bearer = '';
    let expectedRevision = 1;
    let stillAuthorized = true;
    const options: QualificationIdentityOptions = { service, principal, workspaceId: DEFAULT_WORKSPACE_ID, publicModelId: 'invented-candidate',
      protocol: 'openai.responses', capUsd: '0.021', sessionIdleDeadline: now + 60_000, signal: controller.signal,
      stillAuthorized: async () => stillAuthorized,
      handler: async (request) => {
        dispatched++;
        assert.equal(new URL(request.url).pathname, '/v1/responses');
        bearer = request.headers.get('authorization')!.slice('Bearer '.length);
        const keys = [...service.snapshot().keys.values()];
        assert.equal(keys.length, 1);
        keyId = keys[0]!.keyId;
        assert.equal(matchKeySecret(bearer, service.snapshot().keys, ['ik'], ROOT_ENV, Date.now())?.key.keyId, keyId);
        assert.deepEqual(keys[0]!.modelLayers, [['invented-candidate']]);
        assert.deepEqual(service.model().records.get(keyId)?.owner, { kind: 'none', userId: null, workspaceId: DEFAULT_WORKSPACE_ID });
        assert.equal((await store.revision()).revision, expectedRevision, 'key and explicit budget share one commit');
        assert.deepEqual([ownBudget(service, keyId)?.limitNanoUsd, ownBudget(service, keyId)?.window, ownBudget(service, keyId)?.unknownPrice], [21_000_000, 'total', 'block']);
        return Response.json({ ok: true });
      } };
    const body = { model: 'invented-candidate', max_output_tokens: 128, input: 'synthetic' };
    const result = await withQualificationInferenceKey(options, async (send) => {
      for (let count = 0; count < 4; count++) assert.equal((await send(body)).status, 200);
      await assert.rejects(send(body), /four native calls/);
      return { completed: true };
    });
    assert.deepEqual(result, { completed: true });
    assert.equal(dispatched, 4);
    assert.equal(service.snapshot().keys.size, 0);
    assert.equal(service.model().records.get(keyId)?.status, 'revoked');
    assert.equal(ownBudget(service, keyId), undefined, 'revocation ends the budget but not historical spend');
    assert.equal(matchKeySecret(bearer, service.snapshot().keys, ['ik'], ROOT_ENV, Date.now()), undefined);
    assert.doesNotMatch(JSON.stringify(result), /tokedex_ik_/);

    expectedRevision = 3;
    await assert.rejects(withQualificationInferenceKey(options, async (send) => {
      const reply = await send(body); await reply.text();
      stillAuthorized = false;
      await send(body);
    }), /no longer authorized/);
    assert.equal(dispatched, 5, 'a lost admin session cannot dispatch another qualification request');
    assert.equal(service.snapshot().keys.size, 0);
    stillAuthorized = true;
    expectedRevision = 5;
    await assert.rejects(withQualificationInferenceKey(options, async (send) => {
      const reply = await send(body); await reply.text();
      controller.abort();
      await send(body);
    }), (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
    assert.equal(dispatched, 6, 'cancellation dispatches nothing after the one admitted request');
    assert.equal(service.snapshot().keys.size, 0);
  });

  it('attributes a qualification key to its real administrator and retains workspace admission restrictions', async () => {
    const { service } = await workspacesService({ store: await storeWithHolder() });
    const now = Date.now();
    const principal: ControlPrincipal = { kind: 'user', userId: HOLDER, displayName: 'Eve',
      grants: [{ permissions: ['catalogue.manage', 'credentials.manage', 'pricing.manage', 'inference_keys.manage', 'budgets.manage'], scope: {} }],
      via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1', csrfToken: 'synthetic', authenticatedAt: now,
        credentialBinding: { kind: 'user', authEpoch: 0 } } };
    let calls = 0;
    let keyId = '';
    const options: QualificationIdentityOptions = { service, principal, workspaceId: DEFAULT_WORKSPACE_ID, publicModelId: 'invented-personal-candidate',
      protocol: 'anthropic.messages', capUsd: '0.01', sessionIdleDeadline: now + 60_000, signal: new AbortController().signal,
      stillAuthorized: async () => true,
      handler: (request) => {
        calls++;
        assert.equal(new URL(request.url).pathname, '/v1/messages');
        const token = request.headers.get('authorization')!.slice('Bearer '.length);
        const authenticated = matchKeySecret(token, service.snapshot().keys, ['ik'], ROOT_ENV, Date.now());
        assert.ok(authenticated !== undefined);
        keyId = authenticated.key.keyId;
        assert.deepEqual(service.model().records.get(keyId)?.owner, { kind: 'personal', userId: HOLDER, workspaceId: DEFAULT_WORKSPACE_ID });
        assert.equal(service.model().records.get(keyId)?.heldBy?.userId, HOLDER);
        assert.equal(ownBudget(service, keyId)?.limitNanoUsd, 10_000_000);
        return Response.json({ ok: true });
      } };
    await withQualificationInferenceKey(options, async (send) => send({ model: options.publicModelId, max_tokens: 128, messages: [] }));
    assert.equal(calls, 1);
    assert.equal(service.model().records.get(keyId)?.status, 'revoked');
    assert.equal(service.snapshot().keys.size, 0);
    await assert.rejects(withQualificationInferenceKey({ ...options, workspaceId: WORKSPACE }, async () => undefined), AccessApiError,
      'install management rights do not create a missing workspace');
    assert.equal(calls, 1);
    assert.equal(service.snapshot().keys.size, 0);
  });

  it('refuses absent or excessive qualification caps and noninteractive or insufficient principals before mint or dispatch', async () => {
    for (const cap of [undefined, null, '', '0', '-0.01', '0.100000001', '0.50', '1', '5', '10', '1234567', '9007199.254740991', '9007199.254740992', '01', '0.0000000001', '1e-2', 0.01]) {
      assert.throws(() => qualificationCapNanoUsd(cap), /positive canonical USD decimal/);
    }
    assert.equal(qualificationCapNanoUsd('0.000000001'), 1);
    assert.equal(qualificationCapNanoUsd('0.10'), 100_000_000);
    const { service, store } = await workspacesService();
    let dispatched = 0;
    const signal = new AbortController().signal;
    const options: QualificationIdentityOptions = { service, principal: MASTER, workspaceId: DEFAULT_WORKSPACE_ID, publicModelId: 'invented-candidate',
      protocol: 'openai.chat-completions', capUsd: '0.01', sessionIdleDeadline: Date.now() + 60_000, signal,
      stillAuthorized: async () => true,
      handler: () => { dispatched++; return new Response(); } };
    await assert.rejects(withQualificationInferenceKey(options, async (send) => send({ model: 'invented-candidate', max_tokens: 128 })), /interactive administrator/);
    const limited: ControlPrincipal = { kind: 'user', userId: HOLDER, displayName: 'Fixture', grants: [{ permissions: ['catalogue.manage'], scope: {} }],
      via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1', csrfToken: 'synthetic', authenticatedAt: Date.now(), credentialBinding: { kind: 'user', authEpoch: 0 } } };
    await assert.rejects(withQualificationInferenceKey({ ...options, principal: limited }, async () => undefined), /install-level/);
    const noPricing: ControlPrincipal = { ...limited, grants: [{ permissions: ['catalogue.manage', 'credentials.manage', 'inference_keys.manage', 'budgets.manage'], scope: {} }] };
    await assert.rejects(withQualificationInferenceKey({ ...options, principal: noPricing }, async () => undefined), /install-level/);
    assert.equal((await store.revision()).revision, 0);
    assert.equal(dispatched, 0);
  });


  it('refuses a write assertKeyWrite rejects, and changes nothing', async () => {
    const { service, store } = await workspacesService();
    const { keyId } = await mintInferenceKey(service);
    await service.mutate(MASTER, { action: 'inference_key.revoke', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.revoke(keyId, 'operator') });
    const snapshot = service.snapshot();
    assert.equal(snapshot.keys.has(keyId), false, 'a revoked key leaves the snapshot');
    await assert.rejects(
      service.mutate(MASTER, { action: 'inference_key.rotate', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.rotate(keyId, { grace: '24h' }) }),
      (error: unknown) => error instanceof AccessApiError && error.code === 'key_revoked',
    );
    assert.equal(service.snapshot(), snapshot);
    assert.equal((await store.revision()).revision, 2);
  });

  it('rotates with grace: both generations authenticate until the old one\'s grace ends', async () => {
    const { service } = await workspacesService();
    const { keyId, token } = await mintInferenceKey(service);
    const rotated = await service.mutate(MASTER, {
      action: 'inference_key.rotate',
      resource: { type: 'inference_key', id: keyId },
      plan: (tx) => tx.keys.rotate(keyId, { grace: '1h' }),
    });
    const key = service.snapshot().keys.get(keyId)!;
    assert.deepEqual(key.secrets.map((secret) => secret.generation), [1, 0], 'newest first');
    assert.equal(matchVerifiers(rotated.token, key.secrets.map((secret) => secret.verifier), ROOT_ENV), 0);
    assert.equal(matchVerifiers(token, key.secrets.map((secret) => secret.verifier), ROOT_ENV), 1);
    assert.ok(key.secrets[1]!.notAfterMs !== null);
  });




  it('discards a templated key\'s budget with the key when the plan refuses after the mint', async () => {
    const { service, store } = await workspacesService();
    const before = (await store.revision()).revision;
    const keyId = generateKeyId();
    await assert.rejects(
      service.mutate(MASTER, {
        action: 'inference_key.create',
        resource: { type: 'inference_key', id: keyId },
        plan: (tx) => {
          tx.keys.create({ ...INFERENCE_DRAFT, extension: { templateId: 'coding-agent' } }, { keyId });
          throw new AccessApiError('permission_denied', 'refused after the mint');
        },
      }),
      (error: unknown) => error instanceof AccessApiError && error.code === 'permission_denied',
    );
    assert.equal((await store.revision()).revision, before);
    assert.equal(service.model().records.has(keyId), false);
    assert.deepEqual(service.model().limitsRecords.budgets, []);
  });

  it('ends a key\'s own budget in the commit that revokes it, whichever way it is revoked, and keeps every other budget', async () => {
    const { service, store } = await workspacesService();
    await service.mutate({ kind: 'system' }, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'each-key' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'each', member: 'key' }, window: 'month', limitNanoUsd: 10_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null }),
    });
    const templated = { ...INFERENCE_DRAFT, extension: { templateId: 'coding-agent' } };
    const [a, b, c] = [(await mintInferenceKey(service, templated)).keyId, (await mintInferenceKey(service, templated)).keyId, (await mintInferenceKey(service, templated)).keyId];
    const budgetIds = new Map([a, b, c].map((keyId) => [keyId, ownBudget(service, keyId)!.budgetId]));
    const ends = async (keyId: string, how: string, plan: (tx: FoundationAccessTx) => void) => {
      const before = (await store.revision()).revision;
      await service.mutate(MASTER, { action: 'inference_key.revoke', resource: { type: 'inference_key', id: keyId }, plan });
      assert.equal((await store.revision()).revision, before + 1, `${how}: the key and its budget end in one commit`);
      assert.equal(await store.getEntity(LIMITS_NAMESPACE, BUDGET_KIND, budgetIds.get(keyId)!), undefined, how);
      assert.equal(ownBudget(service, keyId), undefined, how);
      assert.equal(service.snapshot().limits.explicit.has(scopeIndexKey('key', keyId)), false, how);
    };
    await ends(a, 'revoke', (tx) => tx.keys.revoke(a, 'operator'));
    await ends(b, 'offboarding', (tx) => tx.keys.revokeForOffboarding(b));
    assert.equal(ownBudget(service, c)?.budgetId, budgetIds.get(c), 'a key still serving keeps its own');
    assert.ok(service.snapshot().limits.explicit.has(scopeIndexKey('key', c)));
    assert.equal(service.snapshot().limits.defaults.length, 1, 'the per-key default stays');

    // A revoked key takes no new budget; once purged, nor does its id, nor one no key ever held.
    const put = (keyId: string) => service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: 1_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null }),
    });
    const revision = (await store.revision()).revision;
    await assert.rejects(put(a), { code: 'key_revoked' });
    await service.mutate(MASTER, { action: 'inference_key.purge', resource: { type: 'inference_key', id: a }, plan: (tx) => tx.keys.purge(a) });
    await assert.rejects(put(a), { code: 'not_found' });
    await assert.rejects(put(generateKeyId()), { code: 'not_found' });
    assert.equal((await store.revision()).revision, revision + 1, 'only the purge committed');
  });

  it('never commits a key\'s budget and its revocation unseen by each other, whichever replica writes first', async () => {
    const store = createInMemoryAccessStore();
    const { service } = await workspacesService({ store });
    const elsewhere = (await workspacesService({ store })).service;
    const budgetFor = (keyId: string) => ({
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx: FoundationAccessTx) => {
        tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: 1_000_000_000, unknownPrice: 'block', alertThresholds: [], note: null });
      },
    });
    const revoke = (keyId: string) => ({ action: 'inference_key.revoke', resource: { type: 'inference_key', id: keyId }, plan: (tx: FoundationAccessTx) => tx.keys.revoke(keyId, 'operator') });

    // Revoked here first: the budget, planned there on the key while it was
    // live, is planned again over the revocation and refused.
    const revokedFirst = (await mintInferenceKey(service)).keyId;
    await elsewhere.serialiser.run(() => elsewhere.refreshUnserialized());
    await service.mutate(MASTER, revoke(revokedFirst));
    await assert.rejects(elsewhere.mutate(MASTER, budgetFor(revokedFirst)), (error: unknown) => error instanceof AccessApiError && error.code === 'key_revoked');

    // Budgeted there first: the revocation, planned here before the budget
    // was seen, is planned again over it and ends it in the same commit.
    const budgetedFirst = (await mintInferenceKey(service)).keyId;
    await elsewhere.serialiser.run(() => elsewhere.refreshUnserialized());
    await elsewhere.mutate(MASTER, budgetFor(budgetedFirst));
    await service.mutate(MASTER, revoke(budgetedFirst));
    assert.deepEqual(service.model().limitsRecords.budgets, []);
    assert.deepEqual((await store.load({ namespaces: [LIMITS_NAMESPACE] })).entities.filter((entity) => entity.kind === BUDGET_KIND), []);
  });

  it('m10-in-the-transaction: a new secret on a person\'s key is revealed to that person alone, whoever writes it', async () => {
    const { service } = await workspacesService({ store: await storeWithHolder() });
    const holder = HOLDER;
    const session = (userId: `usr_${string}`, grants: readonly GrantStatement[]): ControlPrincipal => ({
      kind: 'user',
      userId,
      displayName: userId,
      grants,
      via: { method: 'session', sessionId: 'ses_01J9ZX0000000000000000SES1' as const, csrfToken: 'csrf', authenticatedAt: Date.now(), credentialBinding: { kind: 'user', authEpoch: 0 } },
    });
    const admin = session('usr_01J9ZX0000000000000000EEE3', [{ permissions: ['inference_keys.manage', 'inference_keys.read'], scope: {} }]);
    const owner = { kind: 'personal' as const, userId: holder, workspaceId: DEFAULT_WORKSPACE_ID };
    const keyId = '01J9ZX0000000000000000ABCE';
    const refused = (error: unknown) => error instanceof AccessApiError && error.code === 'permission_denied';
    // Neither the master key nor an administrator mints it with a secret...
    for (const actor of [MASTER, admin]) {
      await assert.rejects(service.mutate(actor, { action: 'inference_key.create', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.create({ ...INFERENCE_DRAFT, owner }, { keyId }) }), refused);
    }
    // ...so it is offered, and its holder picks it up.
    await service.mutate(admin, { action: 'inference_key.create', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.create({ ...INFERENCE_DRAFT, owner }, { keyId, secretless: true }) });
    await service.mutate(session(holder, [{ permissions: ['inference_keys.manage'], scope: { self: true } }]), { action: 'inference_key.pickup', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.issueFirstSecret(keyId) });
    // Nobody else rotates it through the transaction, whatever route or plan asks: an offboarding included.
    for (const actor of [MASTER, admin]) {
      await assert.rejects(service.mutate(actor, { action: 'inference_key.rotate', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.rotate(keyId, { grace: 'now' }) }), refused);
    }
    const rotated = await service.mutate(session(holder, [{ permissions: ['inference_keys.manage'], scope: { self: true } }]), { action: 'inference_key.rotate', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.rotate(keyId, { grace: 'now' }) });
    assert.equal(typeof rotated.token, 'string');
    assert.equal(service.model().records.get(keyId)?.heldBy?.userId, holder);
  });


  it('re-plans after losing a record race, and reports write_conflict when it keeps losing for its whole budget', async () => {
    const store = createInMemoryAccessStore();
    const first = await workspacesService({ store });
    const second = await workspacesService({ store });
    const { keyId } = await mintInferenceKey(first.service);
    await second.service.serialiser.run(() => second.service.refreshUnserialized());
    const rename = (name: string) => ({
      action: 'inference_key.update',
      resource: { type: 'inference_key', id: keyId },
      plan: (tx: Parameters<Parameters<typeof first.service.mutate>[1]['plan']>[0]) => tx.keys.update(keyId, { name }),
    });
    await first.service.mutate(MASTER, rename('first'));
    // `second` still plans on the key at record revision 1: its commit loses,
    // it refreshes from the change log, re-plans and wins.
    await second.service.mutate(MASTER, rename('second'));
    assert.equal((await store.getKey(keyId))?.name, 'second');
    assert.equal(second.service.model().records.get(keyId)?.recordRevision, 3);

    const racing: AccessStore = {
      ...store,
      commit: async () => { throw new AccessRecordConflictError(keyId); },
    };
    const loser = await workspacesService({ store: racing, writeConflictRetryMs: 0 });
    await assert.rejects(mintInferenceKey(loser.service), (error: unknown) => error instanceof AccessApiError && error.code === 'write_conflict');
  });

  it('plans a lost commit again at least eight times, and counts its budget from that first loss, so waiting behind this replica\'s own writes costs it no attempt', async () => {
    const store = createInMemoryAccessStore();
    let refusals = Number.POSITIVE_INFINITY;
    let lost = 0;
    const racing: AccessStore = {
      ...store,
      commit: async (...args) => {
        if (lost < refusals) {
          lost += 1;
          throw new AccessRecordConflictError('revision');
        }
        return store.commit(...args);
      },
    };
    const spent = await workspacesService({ store: racing, writeConflictRetryMs: 0 });
    await assert.rejects(mintInferenceKey(spent.service), (error: unknown) => error instanceof AccessApiError && error.code === 'write_conflict');
    assert.equal(lost, 1 + ACCESS_WRITE_CONFLICT_RETRIES, 'planned again eight times with its budget already spent');

    lost = 0;
    refusals = ACCESS_WRITE_CONFLICT_RETRIES + 2;
    const queued = await workspacesService({ store: racing, writeConflictRetryMs: 1_000 });
    // This replica's own writes hold the serialiser for longer than the whole budget.
    const busy = queued.service.serialiser.run(() => new Promise((resolve) => setTimeout(resolve, 1_100)));
    const minting = mintInferenceKey(queued.service);
    await busy;
    const { keyId } = await minting;
    assert.equal(lost, refusals, 'lost more often than the fewest retries, all inside the budget after its first loss');
    assert.ok(queued.service.snapshot().keys.has(keyId));
  });




  it('refuses a change reviewed before another replica\'s commit, rather than write it over that commit', async () => {
    const acme = { ...defaultWorkspace(), slug: 'acme', name: 'Acme', purpose: 'project' as const };
    const store = createInMemoryAccessStore();
    const local = await workspacesService({ store });
    const remote = await workspacesService({ store });
    await local.service.mutate(MASTER, { action: 'workspace.create', resource: { type: 'workspace', id: WORKSPACE }, plan: (tx) => tx.entities.put(WORKSPACE_KIND, WORKSPACE, acme) });
    await remote.service.serialiser.run(() => remote.service.refreshUnserialized());
    // A rename, reviewed here at this revision...
    const reviewed = local.service.model().revision;
    // ...while the other replica pauses the workspace, unseen here.
    await remote.service.mutate(MASTER, { action: 'workspace.pause', resource: { type: 'workspace', id: WORKSPACE }, plan: (tx) => tx.entities.put(WORKSPACE_KIND, WORKSPACE, { ...acme, status: 'paused' }) });
    const planned: number[] = [];
    const rename = local.service.mutate(MASTER, {
      action: 'workspace.update',
      resource: { type: 'workspace', id: WORKSPACE },
      plan: (tx: FoundationAccessTx) => {
        planned.push(tx.revision);
        // What a reviewed change checks before it writes the documents it was reviewed on.
        if (tx.revision !== reviewed) throw new AccessApiError('review_stale', 'the store moved since the review');
        tx.entities.put(WORKSPACE_KIND, WORKSPACE, { ...acme, name: 'Acme renamed' });
      },
    });
    await assert.rejects(rename, (error: unknown) => error instanceof AccessApiError && error.code === 'review_stale');
    assert.deepEqual(planned, [1, 2], 'its commit on revision 1 was refused, and its plan on revision 2 refuses itself');
    const stored = await store.getEntity('workspaces', WORKSPACE_KIND.kind, WORKSPACE);
    assert.deepEqual([stored?.body['status'], stored?.body['name']], ['paused', 'Acme'], 'the pause stands');
  });


  describe('skipIfUnchanged', () => {
    const user = { type: 'user', id: HOLDER };

    it('journals a plan that stages nothing not at all, and one that refuses as a rejected change, as a plain mutation does', async () => {
      const coordinator = createMutationCoordinator({ journalDir: journalDir(), mode: 'local-required' });
      try {
        const { service, store } = await workspacesService({ store: await storeWithHolder(), coordinator });
        const events = async () => (await coordinator.journal!.readAll()).map((entry) => entry.record as Record<string, unknown>);
        await service.mutate(MASTER, { action: 'user.roles_set', resource: user, plan: () => undefined }, { skipIfUnchanged: true });
        assert.deepEqual(await events(), [], 'nothing to write, nothing to journal');

        const refused = {
          action: 'user.roles_set',
          resource: user,
          plan: () => {
            throw new AccessApiError('grant_not_permitted', 'assigning owner needs every grant it confers');
          },
        };
        const outcomes = async () => (await events()).map((event) => [event['eventType'], (event['data'] as { outcome?: string }).outcome ?? null, (event['data'] as { reasonCode?: string }).reasonCode ?? null]);
        await assert.rejects(service.mutate(MASTER, refused), (error: unknown) => error instanceof AccessApiError && error.code === 'grant_not_permitted');
        const plain = await outcomes();
        await assert.rejects(service.mutate(MASTER, refused, { skipIfUnchanged: true }), (error: unknown) => error instanceof AccessApiError && error.code === 'grant_not_permitted');
        const skipped = (await outcomes()).slice(plain.length);
        assert.deepEqual(skipped, [['control.change.requested', null, null], ['control.change.completed', 'rejected', 'validation_failed']]);
        assert.deepEqual(skipped, plain);
        assert.equal((await store.revision()).revision, 1, 'and nothing was written');
      } finally {
        await coordinator.close();
      }
    });
  });

  it('journals each mutation under an access-store revision that reconciles by its nonce', async () => {
    const store = createInMemoryAccessStore();
    const coordinator = createMutationCoordinator({ journalDir: journalDir(), mode: 'local-required' });
    try {
      const { service } = await workspacesService({ store, coordinator });
      const { storeId } = await store.revision();
      const keyId = '01J9ZX0000000000000000ABCE';
      await service.mutate(MASTER, {
        action: 'inference_key.create',
        resource: { type: 'inference_key', id: keyId },
        correlationId: 'review-digest',
        plan: (tx) => tx.keys.create(INFERENCE_DRAFT, { keyId }),
      }, { requestId: 'req_1' });
      const events = (await coordinator.journal!.readAll()).map((entry) => entry.record as Record<string, unknown>);
      const [requested, completed] = events.slice(-2);
      assert.equal(requested?.['eventType'], 'control.change.requested');
      assert.deepEqual(requested?.['resource'], { type: 'inference_key', id: keyId });
      const revisions = requested?.['revisions'] as { before: string; candidate: string };
      assert.equal(revisions.before, `access.v1:${storeId}:0`);
      assert.match(revisions.candidate, new RegExp(`^access\\.v1:${storeId}:`));
      assert.deepEqual(requested?.['correlation'], { operationId: (requested?.['correlation'] as { operationId: string }).operationId, requestId: 'req_1', correlationId: 'review-digest' });
      assert.equal((completed?.['data'] as { outcome: string }).outcome, 'committed');
      const nonce = revisions.candidate.slice(`access.v1:${storeId}:`.length);
      assert.equal(await store.committed(nonce), true);
      assert.equal(revisions.candidate, accessCandidateRevision(storeId, nonce));
    } finally {
      await coordinator.close();
    }
  });

  it('commits under the nonce its caller supplies, and writes nothing under a nonce that already landed', async () => {
    const store = createInMemoryAccessStore();
    const { service } = await workspacesService({ store, writeConflictRetryMs: 0 });
    const create = (keyId: string) => ({ action: 'inference_key.create', resource: { type: 'inference_key', id: keyId }, plan: (tx: FoundationAccessTx) => tx.keys.create(INFERENCE_DRAFT, { keyId }) });
    const first = '01J9ZX0000000000000000ABCF';
    await service.mutate(MASTER, create(first), { nonce: 'caller-nonce' });
    assert.equal(await store.committed('caller-nonce'), true);
    const again = '01J9ZX0000000000000000ABCG';
    await assert.rejects(service.mutate(MASTER, create(again), { nonce: 'caller-nonce' }), (error: unknown) => error instanceof AccessApiError && error.code === 'write_conflict');
    assert.equal(await store.getKey(again), undefined);
  });

  it('refuses every write with audit_disabled when auditing is off', async () => {
    const coordinator = createMutationCoordinator({ mode: 'off' });
    const { service, store } = await workspacesService({ coordinator });
    await assert.rejects(mintInferenceKey(service), (error: unknown) => error instanceof AccessApiError && error.code === 'audit_disabled' && error.status === 403);
    assert.equal((await store.revision()).revision, 0);
  });

  it('acts for a principal only within its grants', async () => {
    const { service } = await workspacesService();
    const member: ControlPrincipal = {
      kind: 'management_key',
      keyId: '01J9ZX0000000000000000ABCF',
      generation: 0,
      owner: { kind: 'service', userId: null, workspaceId: null },
      grants: [{ permissions: ['inference_keys.read'], scope: {} }],
      via: { method: 'bearer' },
    };
    await assert.rejects(
      service.mutate(member, { action: 'inference_key.create', resource: { type: 'inference_key', id: 'x' }, plan: (tx) => tx.keys.create(INFERENCE_DRAFT) }),
      (error: unknown) => error instanceof AccessApiError && error.code === 'permission_denied',
    );
  });

});
