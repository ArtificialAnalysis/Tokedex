// A person's budget, through the assembled root: it caps what one person
// spends through every personal key they hold, across the organisation or
// within one workspace, refuses the next request once spent, and is written by
// the org's administrators anywhere and by a workspace's admin only within
// that workspace.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'vitest';
import {
  DEFAULT_WORKSPACE_ID,
  MASTER_TOKEN,
  MEMBER_USER,
  OTHER_MEMBER,
  PROJECT_WORKSPACE,
  accessHarness,
  assignmentEntity,
  bearer,
  mintManagementKey,
  personalOwner,
  seedIdentity,
  signIn,
  userEntity,
  workspaceEntity,
  type AccessHarness,
} from '../access/control-plane.fixtures.js';
import { limitsModel } from './limits.fixtures.js';

type Body = Record<string, unknown>;

const MASTER = bearer(MASTER_TOKEN);
/** An admin of the Default workspace alone. */
const WS_ADMIN = 'usr_01J9ZX0000000000000000WSA1';
/** A developer of the project workspace alone, with no role in Default. */
const PROJECT_DEV = 'usr_01J9ZX0000000000000000PRJ1';
/** Someone offboarded. */
const GONE = 'usr_01J9ZX0000000000000000G0NE';
/** A workspace that was archived. */
const ARCHIVED = 'ws_01J9ZX0000000000000000ARC1';
/** What each answer costs at a dollar a token: one token in and one out. */
const CALL_NANO_USD = 2_000_000_000;

async function call(harness: AccessHarness, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body) };
}

function code(result: { readonly body: Body }): string | undefined {
  return (result.body['error'] as { code?: string } | undefined)?.code;
}

async function infer(harness: AccessHarness, token: string): Promise<number> {
  const response = await harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ model: limitsModel().model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  await response.arrayBuffer();
  return response.status;
}

/** A personal key of the person signed in on `page`, in the Default workspace. */
async function ownKey(harness: AccessHarness, page: Record<string, string>, userId: `usr_${string}`, name: string): Promise<string> {
  const minted = await call(harness, 'POST', '/control/v1/inference-keys', page, { name, allowedModels: null, owner: personalOwner(userId) });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  return String(minted.body['token']);
}

const person = (userId: string, workspaceId?: string): Body => ({ kind: 'user', id: userId, ...(workspaceId === undefined ? {} : { within: { kind: 'workspace', id: workspaceId } }) });

describe('a person\'s budget', () => {
  let harness: AccessHarness;

  beforeEach(async () => {
    harness = await accessHarness({
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: userEntity(WS_ADMIN, 'Wren'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000WA01', WS_ADMIN, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000WA02', WS_ADMIN, 'workspace_admin', { workspaceId: DEFAULT_WORKSPACE_ID }), expectedRevision: null },
          { op: 'put_entity', entity: userEntity(PROJECT_DEV, 'Pia'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000PD01', PROJECT_DEV, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000PD02', PROJECT_DEV, 'workspace_developer', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
          { op: 'put_entity', entity: { ...userEntity(GONE, 'Gus'), body: { ...userEntity(GONE, 'Gus').body, status: 'deprovisioned' } }, expectedRevision: null },
          { op: 'put_entity', entity: workspaceEntity(ARCHIVED, 'Old', { status: 'archived' }), expectedRevision: null },
        ]);
      },
    });
    const { provider, upstream } = limitsModel();
    const priced = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { provider, model: upstream, price: { input: '1000000', output: '1000000' } });
    assert.equal(priced.status, 201, JSON.stringify(priced.body));
  });

  afterEach(async () => {
    await harness.close();
  });

  it('caps one person across every key they hold, and no one else', async () => {
    const mine = await signIn(harness, MEMBER_USER);
    const first = await ownKey(harness, mine, MEMBER_USER, 'laptop');
    const second = await ownKey(harness, mine, MEMBER_USER, 'ci');
    const theirs = await ownKey(harness, await signIn(harness, OTHER_MEMBER), OTHER_MEMBER, 'theirs');

    const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER), window: 'day', limit: '3' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body['target'], person(MEMBER_USER));

    // $2 a call against $3: each key is admitted once, then neither is.
    assert.equal(await infer(harness, first), 200);
    assert.equal(await infer(harness, second), 200);
    assert.equal(await infer(harness, first), 402);
    assert.equal(await infer(harness, second), 402);
    assert.equal(await infer(harness, theirs), 200, 'a colleague is not bound');

    const read = await call(harness, 'GET', `/control/v1/budgets/${String(created.body['id'])}`, MASTER);
    assert.deepEqual((read.body['progress'] as Body)['spent'], { amount: '4.000000', currency: 'USD' });
    assert.equal((read.body['progress'] as Body)['state'], 'exceeded');

    const raised = await call(harness, 'PATCH', `/control/v1/budgets/${String(created.body['id'])}`, MASTER, { limit: '10' });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal(await infer(harness, second), 200, 'a raised limit binds at once');
  });

  it('within a workspace, counts only what the person spends there', async () => {
    const mine = await signIn(harness, MEMBER_USER);
    const key = await ownKey(harness, mine, MEMBER_USER, 'laptop');
    // A budget elsewhere binds none of their Default keys, however small.
    const elsewhere = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER, PROJECT_WORKSPACE), window: 'day', limit: '0.000000001' });
    assert.equal(elsewhere.status, 201, JSON.stringify(elsewhere.body));
    assert.equal(await infer(harness, key), 200);

    const here = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER, DEFAULT_WORKSPACE_ID), window: 'day', limit: '3' });
    assert.equal(here.status, 201, JSON.stringify(here.body));
    // It counts their spend there from the day's start, the call before it included.
    assert.equal(await infer(harness, key), 200);
    const refused = await harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(key), body: JSON.stringify({ model: limitsModel().model, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(refused.status, 402);
    const { error } = (await refused.json()) as { error: Body };
    assert.equal(error['code'], 'budget_exceeded');
    assert.match(String(error['message']), /the user budget in this workspace for today \(UTC\) is spent/u);
    const member = harness.runtime.limits.ledger.spent({ kind: 'member', id: `${DEFAULT_WORKSPACE_ID}:${MEMBER_USER}` }, 'day', harness.now);
    assert.equal(member, 2 * CALL_NANO_USD);
    assert.equal(harness.runtime.limits.ledger.spent({ kind: 'user', id: MEMBER_USER }, 'day', harness.now), 2 * CALL_NANO_USD);

    const listed = await call(harness, 'GET', `/control/v1/budgets?workspaceId=${DEFAULT_WORKSPACE_ID}&targetKind=user`, MASTER);
    assert.deepEqual((listed.body['data'] as Body[]).map((budget) => [budget['id'], budget['inherited']]), [[here.body['id'], false]]);
  });


  it('is scoped like any other workspace grant for an admin key, and refuses a person or workspace that is not there', async () => {
    const scoped = await mintManagementKey(harness, [{ permissions: ['budgets.manage', 'budgets.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID] } }]);
    const key = bearer(scoped.token);
    assert.equal((await call(harness, 'POST', '/control/v1/budgets', key, { target: person(MEMBER_USER, DEFAULT_WORKSPACE_ID), window: 'week', limit: '5' })).status, 201);
    assert.equal((await call(harness, 'POST', '/control/v1/budgets', key, { target: person(MEMBER_USER), window: 'week', limit: '5' })).status, 403);

    const nobody = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person('usr_01J9ZX0000000000000000NONE'), window: 'week', limit: '5' });
    assert.deepEqual([nobody.status, code(nobody)], [404, 'not_found']);
    const nowhere = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER, 'ws_01J9ZX0000000000000000NONE'), window: 'week', limit: '5' });
    assert.deepEqual([nowhere.status, code(nowhere)], [404, 'not_found']);
    const gone = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(GONE), window: 'week', limit: '5' });
    assert.deepEqual([gone.status, code(gone)], [400, 'validation_failed'], 'a deprovisioned person spends nothing more');
    const archived = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER, ARCHIVED), window: 'week', limit: '5' });
    assert.deepEqual([archived.status, code(archived)], [400, 'validation_failed'], 'nor does anyone in an archived workspace');
    // A scoped writer is told nothing of a person its grant does not reach: not whether they exist, nor whether they were offboarded.
    for (const someone of [PROJECT_DEV, GONE, 'usr_01J9ZX0000000000000000NONE']) {
      const unreached = await call(harness, 'POST', '/control/v1/budgets', key, { target: person(someone, DEFAULT_WORKSPACE_ID), window: 'week', limit: '5' });
      assert.deepEqual([unreached.status, code(unreached)], [404, 'not_found'], someone);
    }
    const orgSet = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(PROJECT_DEV, DEFAULT_WORKSPACE_ID), window: 'week', limit: '5' });
    assert.equal(orgSet.status, 201, 'the install reaches everyone');
    // Nor may the scoped writer lift or remove that cap afterwards: every write of a person's budget asks the same reach.
    const path = `/control/v1/budgets/${String(orgSet.body['id'])}`;
    for (const [method, body] of [['PATCH', { limit: '1000' }], ['DELETE', undefined]] as const) {
      const lifted = await call(harness, method, path, key, body);
      assert.deepEqual([lifted.status, code(lifted)], [404, 'not_found'], method);
    }
    assert.deepEqual(((await call(harness, 'GET', path, MASTER)).body['limit'] as Body)['amount'], '5.000000');
    const loose = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: { kind: 'user', id: `${DEFAULT_WORKSPACE_ID}:${MEMBER_USER}` }, window: 'week', limit: '5' });
    assert.deepEqual([loose.status, code(loose)], [400, 'validation_failed']);
    const twice = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: person(MEMBER_USER, DEFAULT_WORKSPACE_ID), window: 'week', limit: '9' });
    assert.deepEqual([twice.status, code(twice)], [409, 'unique_conflict']);
  });
});
