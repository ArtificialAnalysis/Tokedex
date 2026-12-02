// A model's budget, through the assembled root: it caps what every key spends
// on one public model, within one workspace or across the organisation, refuses
// the next request naming it once spent, and is written by the org's
// administrators anywhere and by a workspace's admin only within that workspace.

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
  accessModels,
  assignmentEntity,
  bearer,
  personalOwner,
  seedIdentity,
  signIn,
  userEntity,
  workspaceEntity,
  type AccessHarness,
} from '../access/control-plane.fixtures.js';
import { windowEndMs } from './gate.js';
import { limitsModel } from './limits.fixtures.js';

type Body = Record<string, unknown>;

const MASTER = bearer(MASTER_TOKEN);
/** An admin of the Default workspace alone. */
const WS_ADMIN = 'usr_01J9ZX0000000000000000WSA1';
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

async function infer(harness: AccessHarness, token: string, model = limitsModel().model): Promise<{ readonly status: number; readonly error: Body | undefined }> {
  const response = await harness.request('/v1/chat/completions', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await response.text();
  return { status: response.status, error: response.status === 200 ? undefined : (JSON.parse(text) as { error: Body }).error };
}

async function mint(harness: AccessHarness, page: Record<string, string>, name: string, owner: object): Promise<string> {
  const minted = await call(harness, 'POST', '/control/v1/inference-keys', page, { name, allowedModels: null, owner });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  return String(minted.body['token']);
}

const model = (id: string, workspaceId?: string): Body => ({ kind: 'model', id, ...(workspaceId === undefined ? {} : { within: { kind: 'workspace', id: workspaceId } }) });


describe('a model\'s budget', () => {
  let harness: AccessHarness;
  /** Personal keys in Default, a workspace key there, and one in the project workspace. */
  let mine: string;
  let theirs: string;
  let shared: string;
  let project: string;

  beforeEach(async () => {
    harness = await accessHarness({
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: userEntity(WS_ADMIN, 'Wren'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000WA01', WS_ADMIN, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000WA02', WS_ADMIN, 'workspace_admin', { workspaceId: DEFAULT_WORKSPACE_ID }), expectedRevision: null },
          { op: 'put_entity', entity: workspaceEntity(ARCHIVED, 'Old', { status: 'archived' }), expectedRevision: null },
        ]);
      },
    });
    const { provider, upstream } = limitsModel();
    const priced = await call(harness, 'POST', '/control/v1/pricing/overrides', MASTER, { provider, model: upstream, price: { input: '1000000', output: '1000000' } });
    assert.equal(priced.status, 201, JSON.stringify(priced.body));
    mine = await mint(harness, await signIn(harness, MEMBER_USER), 'laptop', personalOwner(MEMBER_USER));
    theirs = await mint(harness, await signIn(harness, OTHER_MEMBER), 'theirs', personalOwner(OTHER_MEMBER));
    shared = await mint(harness, MASTER, 'shared', { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID });
    project = await mint(harness, MASTER, 'project', { kind: 'service', workspaceId: PROJECT_WORKSPACE });
  });

  afterEach(async () => {
    await harness.close();
  });

  it('shows only refusing budgets as binding a person, while alert-only budgets stay listed', async () => {
    const target = { kind: 'user', id: MEMBER_USER };
    const alert = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target, window: 'day', limit: '0.01', onLimit: 'alert' });
    const refusing = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target, window: 'month', limit: '3' });
    assert.equal(alert.status, 201, JSON.stringify(alert.body));
    assert.equal(refusing.status, 201, JSON.stringify(refusing.body));
    assert.equal((await infer(harness, mine)).status, 200);
    assert.equal((await infer(harness, mine)).status, 200, 'an exhausted alert threshold does not refuse requests');
    const subject = await call(harness, 'GET', `/control/v1/spend/subject?userId=${MEMBER_USER}`, MASTER);
    assert.equal(subject.status, 200);
    const budgets = subject.body['budgets'] as Body[];
    assert.equal(budgets.some((budget) => budget['budgetId'] === alert.body['id']), false, 'the meter must not present an alert threshold as a binding cap');
    const binding = budgets.find((budget) => budget['budgetId'] === refusing.body['id']);
    assert.equal(binding?.['constraining'], true);
    assert.equal(binding?.['exceeded'], true);
    assert.equal((await infer(harness, mine)).status, 402, 'the refusing budget still applies');
    const listed = await call(harness, 'GET', `/control/v1/budgets/${String(alert.body['id'])}`, MASTER);
    assert.equal(listed.body['onLimit'], 'alert');
    assert.equal((listed.body['progress'] as Body)['state'], 'exceeded');
  });

  it('within a workspace, caps every key there, whoever holds it, and no other model or workspace', async () => {
    const id = limitsModel().model;
    const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: model(id, DEFAULT_WORKSPACE_ID), window: 'day', limit: '3' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body['target'], model(id, DEFAULT_WORKSPACE_ID));

    // $2 a call against $3: two people's calls spend it, and then no key there may name the model.
    assert.equal((await infer(harness, mine)).status, 200);
    assert.equal((await infer(harness, theirs)).status, 200);
    for (const token of [mine, theirs, shared]) {
      const refused = await infer(harness, token);
      assert.equal(refused.status, 402);
      assert.equal(refused.error?.['code'], 'budget_exceeded');
      assert.match(String(refused.error?.['message']), /the model budget in this workspace for today \(UTC\) is spent; it resets at /u);
      assert.doesNotMatch(String(refused.error?.['message']), /\$/u, 'a model\'s spend is everyone\'s who calls it, never the caller\'s to see');
    }
    assert.equal((await infer(harness, project)).status, 200, 'another workspace is not bound');
    assert.equal((await infer(harness, mine, accessModels().otherModel)).status, 200, 'nor is another model');

    const ledger = harness.runtime.limits.ledger;
    assert.equal(ledger.spent({ kind: 'model', id: `${DEFAULT_WORKSPACE_ID}:${id}` }, 'day', harness.now), 2 * CALL_NANO_USD);
    assert.equal(ledger.spent({ kind: 'model', id: `org_default:${id}` }, 'day', harness.now), 3 * CALL_NANO_USD, 'the organisation\'s counts every workspace');
    const read = await call(harness, 'GET', `/control/v1/budgets/${String(created.body['id'])}`, MASTER);
    assert.deepEqual([(read.body['progress'] as Body)['spent'], (read.body['progress'] as Body)['state']], [{ amount: '4.000000', currency: 'USD' }, 'exceeded']);

    const raised = await call(harness, 'PATCH', `/control/v1/budgets/${String(created.body['id'])}`, MASTER, { limit: '10' });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal((await infer(harness, shared)).status, 200, 'a raised limit binds at once');
  });

  it('across the organisation, caps the model in every workspace, counting from the window\'s start', async () => {
    const id = limitsModel().model;
    assert.equal((await infer(harness, project)).status, 200);
    const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: model(id), window: 'day', limit: '3' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await infer(harness, mine)).status, 200);
    for (const token of [mine, project]) {
      const refused = await infer(harness, token);
      assert.equal(refused.status, 402);
      assert.match(String(refused.error?.['message']), /the model budget for today \(UTC\) is spent/u);
    }

    // Listed for every workspace that may call it, as reaching it from the organisation.
    for (const workspaceId of [DEFAULT_WORKSPACE_ID, PROJECT_WORKSPACE]) {
      const listed = await call(harness, 'GET', `/control/v1/budgets?workspaceId=${workspaceId}&targetKind=model`, MASTER);
      assert.deepEqual((listed.body['data'] as Body[]).map((budget) => [budget['id'], budget['inherited']]), [[created.body['id'], true]], workspaceId);
    }
  });

  it('alert only, refuses nothing once spent, and still raises its alerts', async () => {
    const id = limitsModel().model;
    const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: model(id, DEFAULT_WORKSPACE_ID), window: 'day', limit: '3', onLimit: 'alert', alertThresholds: [50, 100] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body['onLimit'], 'alert');
    for (let sent = 0; sent < 3; sent += 1) assert.equal((await infer(harness, mine)).status, 200, `call ${sent + 1}`);
    await harness.runtime.limits.ledger.flush();
    assert.equal((await harness.plane.alerts.evaluateNow()).alerts, 1);
    const [alert] = ((await call(harness, 'GET', '/control/v1/alerts?filter=all&limit=10', MASTER)).body['data'] as Body[]);
    assert.deepEqual([(alert?.['budget'] as Body)['id'], alert?.['exhausted'], alert?.['crossed']], [created.body['id'], true, [50, 100]]);

    // Made to refuse, it binds at once.
    const refusing = await call(harness, 'PATCH', `/control/v1/budgets/${String(created.body['id'])}`, MASTER, { onLimit: 'refuse' });
    assert.deepEqual([refusing.status, refusing.body['onLimit']], [200, 'refuse']);
    assert.equal((await infer(harness, mine)).status, 402);
    const bad = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: model(id), window: 'day', limit: '3', onLimit: 'warn' });
    assert.deepEqual([bad.status, code(bad)], [400, 'validation_failed']);
  });

  it('is listed in a key\'s own view of its limits wherever it can refuse the key, never with its amounts', async () => {
    const id = limitsModel().model;
    const other = accessModels().otherModel;
    const create = async (target: Body, window: string, extra: Body = {}): Promise<void> => {
      const created = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target, window, limit: '3', ...extra });
      assert.equal(created.status, 201, JSON.stringify(created.body));
    };
    await create(model(id, DEFAULT_WORKSPACE_ID), 'day');
    await create(model(other), 'month');
    await create(model(id, PROJECT_WORKSPACE), 'week');
    // Alert-only refuses nothing, so it is not a limit on the key.
    await create(model(other, DEFAULT_WORKSPACE_ID), 'week', { onLimit: 'alert' });
    const limited = await call(harness, 'POST', '/control/v1/inference-keys', MASTER, { name: 'limited', allowedModels: [other], owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID } });
    assert.equal(limited.status, 201, JSON.stringify(limited.body));

    const modelLimits = async (token: string): Promise<readonly Body[]> => {
      const response = await harness.request('/v1/limits', { headers: bearer(token) });
      assert.equal(response.status, 200);
      return ((await response.json()) as { budgets: Body[] }).budgets.filter((budget) => budget['scope'] === 'model');
    };
    const view = (modelId: string, window: 'day' | 'week' | 'month', exhausted: boolean): Body => ({
      scope: 'model', model: modelId, window, applies_via: 'explicit', resets_at: new Date(windowEndMs(window, harness.now) ?? 0).toISOString(), exhausted,
    });
    // $2 a call: two of them spend the $3 the model has a day in Default, whoever makes them.
    assert.equal((await infer(harness, mine)).status, 200);
    assert.equal((await infer(harness, theirs)).status, 200);
    assert.deepEqual(await modelLimits(mine), [view(id, 'day', true), view(other, 'month', false)], 'its workspace\'s, then the organisation\'s');
    assert.deepEqual(await modelLimits(shared), [view(id, 'day', true), view(other, 'month', false)], 'a workspace key\'s too');
    assert.deepEqual(await modelLimits(project), [view(id, 'week', false), view(other, 'month', false)], 'another workspace\'s own');
    assert.deepEqual(await modelLimits(String(limited.body['token'])), [view(other, 'month', false)], 'only the models the key may name');
  });

  it('lets a workspace\'s admin set one within their workspace only, and reads it for the workspace\'s readers', async () => {
    const id = limitsModel().model;
    const admin = await signIn(harness, WS_ADMIN);
    const within = await call(harness, 'POST', '/control/v1/budgets', admin, { target: model(id, DEFAULT_WORKSPACE_ID), window: 'month', limit: '50' });
    assert.equal(within.status, 201, JSON.stringify(within.body));
    for (const target of [model(id), model(id, PROJECT_WORKSPACE)]) {
      const refused = await call(harness, 'POST', '/control/v1/budgets', admin, { target, window: 'month', limit: '50' });
      assert.deepEqual([refused.status, code(refused)], [403, 'permission_denied'], JSON.stringify(target));
    }
    const lowered = await call(harness, 'PATCH', `/control/v1/budgets/${String(within.body['id'])}`, admin, { limit: '20' });
    assert.equal(lowered.status, 200, JSON.stringify(lowered.body));

    // The organisation's cap on the model is out of their reach: answered as a budget that is not there.
    const orgWide = await call(harness, 'POST', '/control/v1/budgets', MASTER, { target: model(id), window: 'month', limit: '5' });
    assert.equal(orgWide.status, 201, JSON.stringify(orgWide.body));
    for (const [method, body] of [['PATCH', { limit: '1000' }], ['DELETE', undefined]] as const) {
      const lifted = await call(harness, method, `/control/v1/budgets/${String(orgWide.body['id'])}`, admin, body);
      assert.deepEqual([lifted.status, code(lifted)], [404, 'not_found'], method);
    }

    // A developer reads the workspace's model budget, and writes none.
    const developer = await signIn(harness, MEMBER_USER);
    const written = await call(harness, 'POST', '/control/v1/budgets', developer, { target: model(id, DEFAULT_WORKSPACE_ID), window: 'day', limit: '50' });
    assert.equal(written.status, 403);
    const seen = await call(harness, 'GET', `/control/v1/budgets?targetKind=model&workspaceId=${DEFAULT_WORKSPACE_ID}`, developer);
    assert.deepEqual((seen.body['data'] as Body[]).map((budget) => [budget['id'], (budget['limit'] as Body | null)?.['amount']]), [[within.body['id'], '20.000000']]);

    const removed = await call(harness, 'DELETE', `/control/v1/budgets/${String(within.body['id'])}`, admin);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });

});
