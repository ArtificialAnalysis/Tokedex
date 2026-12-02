// Which workspaces may call a model: every model is in every workspace until
// the organisation restricts it to some, and a workspace created later is not
// among them. A restriction is reviewed like any change that reduces access,
// takes a key's model away at once on `/v1` and in its model list, and is
// lifted the same way; a workspace's availability says, for each model it
// serves, why its keys can or cannot call it.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { NO_DENIED_MODELS, modelDenied } from '../../auth/access-types.js';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { parseModelAccessBody } from './model.js';
import { buildWorkspacesState, MODEL_ACCESS_KIND, deniedModelsIn } from './state.js';
import { DAN, as, infer, mint, ok, otherModel, refusal, reviewThenApply, servedModel, setUpNorthwind, workspacesHarness, type Body, type Northwind } from './workspaces.fixtures.js';

const EMPTY_IDENTITY = { users: new Map(), assignments: new Map(), identities: new Map() } as never;

describe('model access: the record and what each workspace may not call', () => {
  it('keeps a restricted model from every workspace it does not list, one shared list a workspace', () => {
    const entities = new Map([
      ['workspace', new Map([['ws_01J9ZX0000000000000000AAA1', { slug: 'a', name: 'A', purpose: null, tags: [], status: 'active', statusChangedAt: null, statusReason: null, guardrail: {}, rules: {}, idpBindings: [], policyRevision: 0, createdAt: 0 }]])],
      [MODEL_ACCESS_KIND.kind, new Map<string, unknown>([
        ['mac_01J9ZX0000000000000000AAA1', { modelId: 'fixture/one', workspaceIds: ['ws_default'] }],
        ['mac_01J9ZX0000000000000000AAA2', { modelId: 'fixture/two', workspaceIds: [] }],
        // In every workspace again: kept as a record, restricting nothing.
        ['mac_01J9ZX0000000000000000AAA3', { modelId: 'fixture/three', workspaceIds: null }],
      ])],
    ]);
    const vs = buildWorkspacesState({ entities, identity: EMPTY_IDENTITY });
    assert.deepEqual(deniedModelsIn(vs, 'ws_default'), ['fixture/two']);
    assert.deepEqual(deniedModelsIn(vs, 'ws_01J9ZX0000000000000000AAA1'), ['fixture/one', 'fixture/two'], 'a workspace not listed, as one made later is not');
    assert.equal(deniedModelsIn(vs, null), NO_DENIED_MODELS, 'a key in no workspace');
    assert.deepEqual([...vs.modelAccess.keys()].sort(), ['fixture/one', 'fixture/two']);
    assert.equal(vs.modelAccessIds.get('fixture/three'), 'mac_01J9ZX0000000000000000AAA3', 'its record is rewritten when it is restricted again');
    assert.equal(modelDenied(deniedModelsIn(vs, 'ws_default'), 'fixture/two'), true);
    assert.equal(modelDenied(NO_DENIED_MODELS, 'fixture/two'), false);
  });

  it('reads a record strictly: a model id, and sorted distinct workspace ids or null', () => {
    assert.deepEqual(parseModelAccessBody({ modelId: 'fixture/one', workspaceIds: ['ws_default', 'ws_01J9ZX0000000000000000AAA1'] }).workspaceIds, ['ws_01J9ZX0000000000000000AAA1', 'ws_default']);
    assert.throws(() => parseModelAccessBody({ modelId: 'fixture/one', workspaceIds: ['ws_default', 'ws_default'] }), { code: 'validation_failed' });
    assert.throws(() => parseModelAccessBody({ modelId: 'fixture/one', workspaceIds: ['acme'] }), { code: 'validation_failed' });
    assert.throws(() => parseModelAccessBody({ modelId: 'fixture/one', workspaceIds: null, extra: true }), { code: 'validation_failed' });
  });
});

describe('model access: restricting a model to some workspaces', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  const served = servedModel().model;
  const other = otherModel();

  beforeEach(async () => {
    harness = await workspacesHarness({ record: true });
    nw = await setUpNorthwind(harness);
  });

  afterEach(async () => {
    await harness.close();
  });

  const restrict = (modelId: string, workspaces: readonly string[] | 'all') =>
    reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/model-access${query}`, { modelId, workspaces, ...extra }));





  it('says what each model is to a workspace: available, restricted, or not on its list', async () => {
    await restrict(other, [nw.search]);
    const statusIn = async (workspaceId: string, caller = nw.priya) => {
      const reply = await ok(await caller.get(`/control/v1/workspaces/${workspaceId}/availability`));
      return new Map((reply['models'] as Body[]).map((model) => [String(model['id']), String(model['status'])]));
    };
    assert.equal((await statusIn(nw.search)).get(other), 'available');
    assert.equal((await statusIn(nw.support)).get(other), 'restricted');
    assert.equal((await statusIn(nw.support)).get(served), 'available');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.sandbox}/guardrail${query}`, { guardrail: { models: [served] }, ...extra }));
    const sandbox = await ok(await nw.priya.get(`/control/v1/workspaces/${nw.sandbox}/availability`));
    assert.deepEqual(sandbox['modelAccess'], { mode: 'listed', listed: [served], source: 'guardrail' });
    assert.equal((await statusIn(nw.sandbox)).get(other), 'restricted', 'a restriction is said before the list');
    // A developer of Search reads Search's, not another workspace's.
    const dan = await as(harness, DAN);
    assert.equal((await statusIn(nw.search, dan)).get(other), 'available');
    assert.equal((await dan.get(`/control/v1/workspaces/${nw.support}/availability`)).status, 404);
  });

  it('says every model is workspace_paused while the workspace is paused, and gives each its status back when it resumes', async () => {
    await restrict(other, [nw.search]);
    const availability = async (workspaceId: string) => ok(await nw.priya.get(`/control/v1/workspaces/${workspaceId}/availability`));
    const statuses = (reply: Body) => new Map((reply['models'] as Body[]).map((model) => [String(model['id']), model['status']]));
    const key = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    const before = await availability(nw.support);
    assert.equal(before['workspaceStatus'], 'active');
    assert.deepEqual([statuses(before).get(served), statuses(before).get(other)], ['available', 'restricted']);
    const search = await availability(nw.search);

    await reviewThenApply((query, extra) => nw.priya.post(`/control/v1/workspaces/${nw.support}/pause${query}`, { reason: 'security review', ...extra }));
    const paused = await availability(nw.support);
    assert.equal(paused['workspaceStatus'], 'paused');
    assert.deepEqual(new Set(statuses(paused).values()), new Set(['workspace_paused']), 'said before every other reason');
    assert.deepEqual([...statuses(paused).keys()], [...statuses(before).keys()], 'every model is still listed');
    assert.equal((paused['models'] as Body[]).find((model) => model['id'] === other)?.['restricted'], true, 'restricted still says what model access does');
    assert.ok((paused['providers'] as Body[]).every((provider) => provider['callableModels'] === 0), JSON.stringify(paused['providers']));
    assert.equal((await infer(harness, key.token, served)).status, 403, 'as its keys are refused');
    assert.deepEqual(await availability(nw.search), search, 'another workspace is not paused with it');

    await ok(await nw.priya.post(`/control/v1/workspaces/${nw.support}/resume`, {}));
    assert.deepEqual(await availability(nw.support), before);
    assert.equal((await infer(harness, key.token, served)).status, 200);
  });

  it('refuses an acknowledgement once something its review read has moved, with the fresh review', async () => {
    const change = { modelId: other, workspaces: [nw.search] };
    const preview = await ok(await nw.priya.put('/control/v1/policy/model-access?dryRun=true', change));
    const digest = (preview['review'] as Body)['digest'];
    const late = await mint(nw.priya, { name: 'late-app', owner: { kind: 'service', workspaceId: nw.support } });
    const stale = await refusal(await nw.priya.put('/control/v1/policy/model-access', { ...change, acknowledge: digest }));
    assert.deepEqual([stale.status, stale.code], [409, 'review_stale']);
    const fresh = (stale.body['error'] as Body)['review'] as Body;
    assert.notEqual(fresh['digest'], digest);
    assert.ok((fresh['keysLosingModels'] as Body[]).some((entry) => entry['name'] === 'late-app'), 'the fresh review names the key minted since');
    assert.deepEqual((await ok(await nw.priya.get('/control/v1/policy/model-access')))['data'], [], 'nothing is restricted yet');
    assert.equal((await infer(harness, late.token, other)).status, 200);
    await ok(await nw.priya.put('/control/v1/policy/model-access', { ...change, acknowledge: fresh['digest'] }));
    assert.equal((await infer(harness, late.token, other)).status, 403);
  });


  it('exports restricted models in the policy file by workspace slug', async () => {
    await restrict(other, [nw.search]);
    const file = await ok(await nw.priya.get('/control/v1/policy/export?format=json'));
    assert.deepEqual(file['modelAccess'], [{ model: other, workspaces: ['search'] }]);
  });

  it('restricts a model from a policy file by workspace slug, and lifts it with all', async () => {
    const inSearch = await mint(nw.priya, { name: 'search-app', owner: { kind: 'service', workspaceId: nw.search } });
    const inSupport = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    const file = await ok(await nw.priya.get('/control/v1/policy/export?format=json'));
    const apply = async (modelAccess: unknown): Promise<Body> => {
      const document = JSON.stringify({ ...file, modelAccess });
      const planned = await ok(await nw.priya.post('/control/v1/policy/plan', { document }));
      assert.ok((planned['plan'] as Body[]).some((change) => change['path'] === `modelAccess.${other}`), JSON.stringify(planned['plan']));
      await ok(await nw.priya.post('/control/v1/policy/apply', { document, acknowledge: (planned['review'] as Body)['digest'] }));
      return planned['review'] as Body;
    };
    const accessList = async () => ((await ok(await nw.priya.get('/control/v1/policy/model-access')))['data'] as Body[])
      .map((entry) => [entry['modelId'], (entry['workspaces'] as Body[]).map((workspace) => workspace['slug'])]);

    const restricted = await apply([{ model: other, workspaces: ['search'] }]);
    assert.ok((restricted['keysLosingModels'] as Body[]).some((entry) => entry['name'] === 'support-app'), 'the plan names the keys that lose it');
    assert.deepEqual(await accessList(), [[other, ['search']]]);
    assert.equal((await infer(harness, inSupport.token, other)).status, 403);
    assert.equal((await infer(harness, inSearch.token, other)).status, 200);

    await apply([{ model: other, workspaces: 'all' }]);
    assert.deepEqual(await accessList(), []);
    assert.equal((await infer(harness, inSupport.token, other)).status, 200, 'lifted without a key minted again');
  });
});
