// Which workspaces may call an upstream provider: every provider is on in
// every workspace until the organisation restricts it to some, and a
// workspace created later is not among them. Turning one off is reviewed
// (which models nothing else can serve there, which route elsewhere), takes
// effect on `/v1` and in a key's model list at once, and is lifted the same
// way; a workspace's availability says which providers are on there.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { NO_DENIED_PROVIDERS, providerDenied } from '../../auth/access-types.js';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';
import { buildWorkspacesState, PROVIDER_ACCESS_KIND, deniedProvidersIn } from './state.js';
import { DAN, as, infer, mint, ok, otherModel, priceEveryCall, refusal, reviewThenApply, servedModel, setUpNorthwind, workspacesHarness, type Body, type Northwind } from './workspaces.fixtures.js';

const EMPTY_IDENTITY = { users: new Map(), assignments: new Map(), identities: new Map() } as never;

describe('provider access: the record and what each workspace has turned off', () => {
  it('turns a restricted provider off in every workspace it does not list, one shared list a workspace', () => {
    const entities = new Map([
      ['workspace', new Map([['ws_01J9ZX0000000000000000AAA1', { slug: 'a', name: 'A', purpose: null, tags: [], status: 'active', statusChangedAt: null, statusReason: null, guardrail: {}, rules: {}, idpBindings: [], policyRevision: 0, createdAt: 0 }]])],
      [PROVIDER_ACCESS_KIND.kind, new Map<string, unknown>([
        ['pac_01J9ZX0000000000000000AAA1', { providerId: 'fixture-one', workspaceIds: ['ws_default'] }],
        ['pac_01J9ZX0000000000000000AAA2', { providerId: 'fixture-two', workspaceIds: [] }],
        // On in every workspace again: kept as a record, restricting nothing.
        ['pac_01J9ZX0000000000000000AAA3', { providerId: 'fixture-three', workspaceIds: null }],
      ])],
    ]);
    const vs = buildWorkspacesState({ entities, identity: EMPTY_IDENTITY });
    assert.deepEqual(deniedProvidersIn(vs, 'ws_default'), ['fixture-two']);
    assert.deepEqual(deniedProvidersIn(vs, 'ws_01J9ZX0000000000000000AAA1'), ['fixture-one', 'fixture-two'], 'a workspace not listed, as one made later is not');
    assert.equal(deniedProvidersIn(vs, 'ws_default'), deniedProvidersIn(vs, 'ws_default'), 'one shared array per workspace');
    assert.equal(deniedProvidersIn(vs, null), NO_DENIED_PROVIDERS, 'a key in no workspace');
    assert.deepEqual([...vs.providerAccess.keys()].sort(), ['fixture-one', 'fixture-two']);
    assert.equal(vs.providerAccessIds.get('fixture-three'), 'pac_01J9ZX0000000000000000AAA3', 'its record is rewritten when it is restricted again');
    assert.equal(providerDenied(deniedProvidersIn(vs, 'ws_default'), 'fixture-two'), true);
    assert.equal(providerDenied(NO_DENIED_PROVIDERS, 'fixture-two'), false);
  });

});

describe('provider access: turning a provider off in some workspaces', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  const { model: served, provider } = servedModel();
  const other = otherModel();

  beforeEach(async () => {
    harness = await workspacesHarness({ record: true });
    nw = await setUpNorthwind(harness);
  });

  afterEach(async () => {
    await harness.close();
  });

  const restrict = (providerId: string, workspaces: readonly string[] | 'all') =>
    reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/provider-access${query}`, { providerId, workspaces, ...extra }));

  const listed = async (token: string): Promise<readonly string[]> => {
    const response = await harness.request('/v1/models', { headers: { authorization: `Bearer ${token}` } });
    return ((await ok(response))['data'] as Body[]).map((entry) => String(entry['id']));
  };

  const availability = async (workspaceId: string, caller = nw.priya) => ok(await caller.get(`/control/v1/workspaces/${workspaceId}/availability`));

  it('confines a shared model to the selected provider without contacting the excluded transport', async () => {
    const reach = harness.catalogue()!.reach.find((entry) => entry.readyProviders.length >= 2);
    assert.ok(reach, 'the invented catalogue has a shared model');
    const call = (token: string) => harness.request('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: reach.id, messages: [{ role: 'user', content: 'hi' }] }) });
    const unrestricted = await mint(nw.priya, { name: 'all-providers', owner: { kind: 'service', workspaceId: nw.support } });
    const first = await call(unrestricted.token);
    assert.equal(first.status, 200, await first.clone().text());
    const excluded = first.headers.get('x-tokedex-provider')!;
    const excludedUrl = harness.upstream.urls.at(-1)!;
    const selected = reach.readyProviders.find((id) => id !== excluded)!;
    const scoped = await mint(nw.priya, { name: 'selected-provider', allowedProviders: [selected], owner: { kind: 'service', workspaceId: nw.support } });
    const start = harness.upstream.urls.length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await call(scoped.token);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('x-tokedex-provider'), selected);
    }
    const contacted = harness.upstream.urls.slice(start);
    assert.ok(contacted.length >= 2, 'the allowed transport actually answered');
    assert.ok(!contacted.includes(excludedUrl), `excluded transport was never contacted: ${excluded}`);
    assert.ok((await listed(scoped.token)).includes(reach.id), 'a model with an allowed ready deployment remains discoverable');
  });

  it('refuses an excluded-only key before transport and preserves malformed/model authorization precedence', async () => {
    const different = harness.catalogue()!.providerIds!.find((id) => id !== provider)!;
    const scoped = await mint(nw.priya, { name: 'excluded-only', allowedModels: [served], allowedProviders: [different], owner: { kind: 'service', workspaceId: nw.support } });
    const start = harness.upstream.calls;
    const denied = await infer(harness, scoped.token, served);
    assert.equal(denied.status, 403);
    assert.equal((denied.body['error'] as Body)['code'], 'permission_denied');
    assert.match(JSON.stringify(denied.body), /this API key \(key\)/u);
    assert.ok(!(await listed(scoped.token)).includes(served), 'explicit model scope cannot advertise an excluded-only model');
    const otherDenied = await infer(harness, scoped.token, other);
    assert.equal(otherDenied.status, 403);
    assert.doesNotMatch(JSON.stringify(otherDenied.body), /provider access/u);
    const malformed = await harness.request('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${scoped.token}`, 'content-type': 'application/json' }, body: '{' });
    assert.equal(malformed.status, 400);
    const unauthenticated = await harness.request('/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer invalid-fixture-token', 'content-type': 'application/json' }, body: '{' });
    assert.equal(unauthenticated.status, 401);
    assert.equal(harness.upstream.calls, start);
  });

  it('narrows an existing All key at runtime and names the actual independent policy blocker', async () => {
    const different = harness.catalogue()!.providerIds!.find((id) => id !== provider)!;
    const all = await mint(nw.priya, { name: 'policy-all', owner: { kind: 'service', workspaceId: nw.support } });
    assert.equal(all.body['allowedProviders'], null);
    assert.equal((await infer(harness, all.token, served)).status, 200);
    assert.ok((await listed(all.token)).includes(served), 'unrestricted All preserves discovery');
    for (const source of ['rules', 'guardrail', 'org'] as const) {
      const allows = [provider, different];
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/rules${query}`, { rules: {}, ...extra }));
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/guardrail${query}`, { guardrail: {}, ...extra }));
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: { providers: source === 'org' ? [different] : allows }, ...extra }));
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/guardrail${query}`, { guardrail: { providers: source === 'guardrail' || source === 'org' ? [different] : allows }, ...extra }));
      await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/rules${query}`, { rules: { providers: [different] }, ...extra }));
      const start = harness.upstream.calls;
      const denied = await infer(harness, all.token, served);
      assert.equal(denied.status, 403);
      assert.ok(String((denied.body['error'] as Body)['message']).endsWith(`(${source})`));
      assert.equal(harness.upstream.calls, start);
      assert.ok(!(await listed(all.token)).includes(served), `All narrowed by ${source} excludes the model from discovery`);
    }
  });

  it('refuses every model only it serves to every other workspace\'s keys at once, after a review naming them, and gives them back when lifted', async () => {
    const inSearch = await mint(nw.priya, { name: 'search-app', owner: { kind: 'service', workspaceId: nw.search } });
    const inSupport = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    assert.equal((await infer(harness, inSupport.token, served)).status, 200);

    const unacknowledged = await refusal(await nw.priya.put('/control/v1/policy/provider-access', { providerId: provider, workspaces: [nw.search] }));
    assert.deepEqual([unacknowledged.status, unacknowledged.code], [409, 'review_required']);
    const { review } = await restrict(provider, [nw.search]);
    assert.equal(review['kind'], 'policy.provider_access');
    assert.ok((review['changes'] as Body[]).some((change) => change['path'] === `providerAccess.${provider}`));
    // Support is one of the workspaces it goes off in, and the served model has no other provider there.
    const narrowed = (review['providersNarrowed'] as Body[]).find((entry) => entry['workspace'] === 'support');
    assert.ok(narrowed !== undefined, JSON.stringify(review['providersNarrowed']));
    assert.equal(narrowed['providerId'], provider);
    assert.ok((narrowed['unreachable'] as string[]).includes(served), JSON.stringify(narrowed));
    assert.ok(!(review['providersNarrowed'] as Body[]).some((entry) => entry['workspace'] === 'search'), 'the workspace it stays on in');
    const losing = (review['keysLosingModels'] as Body[]).find((entry) => entry['name'] === 'support-app');
    assert.ok(losing !== undefined && (losing['providerOff'] as string[]).includes(served), JSON.stringify(review['keysLosingModels']));
    assert.ok(!(review['keysLosingModels'] as Body[]).some((entry) => entry['name'] === 'search-app'));
    assert.equal((review['counts'] as Body)['providersNarrowed'], (review['providersNarrowed'] as Body[]).length);

    const refused = await infer(harness, inSupport.token, served);
    assert.equal(refused.status, 403, 'refused at once, needing no key minted again');
    assert.equal((await infer(harness, inSearch.token, served)).status, 200, 'the workspace it is on in');
    assert.ok(!(await listed(inSupport.token)).includes(served), 'and its model list leaves the model out');
    assert.ok((await listed(inSearch.token)).includes(served));

    const access = await ok(await nw.priya.get('/control/v1/policy/provider-access'));
    assert.deepEqual((access['data'] as Body[]).map((entry) => [entry['providerId'], (entry['workspaces'] as Body[]).map((workspace) => workspace['slug'])]), [[provider, ['search']]]);

    const lifted = await ok(await nw.priya.put('/control/v1/policy/provider-access', { providerId: provider, workspaces: 'all' }));
    const widening = (lifted['review'] as Body)['widening'] as Body[];
    assert.equal((lifted['review'] as Body)['requiresAcknowledgment'], false);
    assert.ok(widening.some((entry) => entry['reason'] === 'providers allowed again' && entry['path'] === 'workspaces.support.providers'), JSON.stringify(widening));
    assert.equal((await infer(harness, inSupport.token, served)).status, 200);
    assert.deepEqual((await ok(await nw.priya.get('/control/v1/policy/provider-access')))['data'], []);
  });

  it('routes a model more than one ready provider serves to another where one is off, never calling it there', async () => {
    const before = await availability(nw.support);
    const connected = new Set((before['providers'] as Body[]).filter((entry) => entry['status'] === 'connected').map((entry) => String(entry['id'])));
    // Any model, a router included, that two connected providers serve.
    const shared = (before['models'] as Body[]).find((entry) => entry['status'] === 'available' && (entry['providers'] as string[]).filter((id) => connected.has(id)).length >= 2);
    assert.ok(shared !== undefined, 'the test catalogue serves a model on two connected providers');
    const key = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    const call = () => harness.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: shared['id'], messages: [{ role: 'user', content: 'hi' }] }),
    });
    // The provider that serves it now is the one turned off.
    const first = await call();
    assert.equal(first.status, 200, await first.clone().text());
    const off = first.headers.get('x-tokedex-provider')!;
    const others = (shared['providers'] as string[]).filter((id) => connected.has(id) && id !== off);
    assert.ok(connected.has(off) && others.length > 0, `${off} among ${JSON.stringify(shared['providers'])}`);
    const { review } = await restrict(off, [nw.search]);
    const narrowed = (review['providersNarrowed'] as Body[]).find((entry) => entry['workspace'] === 'support')!;
    assert.ok((narrowed['rerouted'] as string[]).includes(String(shared['id'])), JSON.stringify(narrowed));
    assert.ok(!(narrowed['unreachable'] as string[]).includes(String(shared['id'])));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await call();
      assert.equal(response.status, 200, await response.clone().text());
      const provider = response.headers.get('x-tokedex-provider');
      assert.ok(provider !== null && provider !== off && others.includes(provider), `served by ${provider}, not ${off}`);
    }
    assert.equal(((await availability(nw.support))['models'] as Body[]).find((entry) => entry['id'] === shared['id'])?.['status'], 'available');
    assert.ok((await listed(key.token)).includes(String(shared['id'])), 'and it stays in the model list');
  });


  it('names, for a workspace that allows only listed models, only the listed models it takes or moves', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.sandbox}/guardrail${query}`, { guardrail: { models: [served] }, ...extra }));
    const preview = await ok(await nw.priya.put('/control/v1/policy/provider-access?dryRun=true', { providerId: provider, workspaces: [nw.search] }));
    const sandbox = ((preview['review'] as Body)['providersNarrowed'] as Body[]).find((entry) => entry['workspace'] === 'sandbox')!;
    assert.deepEqual([...(sandbox['unreachable'] as string[]), ...(sandbox['rerouted'] as string[])], [served], JSON.stringify(sandbox));
    const support = ((preview['review'] as Body)['providersNarrowed'] as Body[]).find((entry) => entry['workspace'] === 'support')!;
    assert.ok((support['unreachable'] as string[]).length + (support['rerouted'] as string[]).length > 1, 'a workspace allowing every model names every one');
  });

  it('keeps a restricted provider off in a workspace created later, until it is listed', async () => {
    await restrict(provider, [nw.search]);
    const created = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Labs', purpose: 'project' }), 201))['id']);
    const key = await mint(nw.priya, { name: 'labs-app', owner: { kind: 'service', workspaceId: created } });
    assert.equal((await infer(harness, key.token, served)).status, 403);
    await restrict(provider, [nw.search, created]);
    assert.equal((await infer(harness, key.token, served)).status, 200);
  });

  it('refuses a provider the gateway does not route to, an unknown workspace, a malformed id, and anyone but an org administrator', async () => {
    assert.equal((await refusal(await nw.priya.put('/control/v1/policy/provider-access', { providerId: 'fixture-no-such-provider', workspaces: [] }))).code, 'unknown_upstream_provider');
    assert.equal((await refusal(await nw.priya.put('/control/v1/policy/provider-access', { providerId: provider, workspaces: ['ws_01J9ZX0000000000000000ZZZ9'] }))).code, 'unknown_workspace');
    assert.equal((await refusal(await nw.priya.put('/control/v1/policy/provider-access', { providerId: 'Not A Provider', workspaces: [] }))).code, 'validation_failed');
    assert.equal((await refusal(await nw.priya.put('/control/v1/policy/provider-access', { providerId: provider, workspaces: 'some' }))).code, 'validation_failed');
    const dan = await as(harness, DAN);
    assert.equal((await dan.put('/control/v1/policy/provider-access', { providerId: provider, workspaces: [] })).status, 403);
    assert.equal((await dan.get('/control/v1/policy/provider-access')).status, 403, 'it is the organisation\'s to read');
  });




  it('counts, on each workspace row, the models and providers the organisation keeps from it', async () => {
    const summary = async () => new Map(((await ok(await nw.priya.get('/control/v1/workspaces')))['data'] as Body[]).map((row) => [String(row['id']), row['modelAccess'] as Body]));
    assert.deepEqual((await summary()).get(nw.support), { mode: 'all', listed: null, restricted: 0, providersOff: 0 });
    await restrict(provider, [nw.search]);
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/model-access${query}`, { modelId: other, workspaces: [nw.search], ...extra }));
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.sandbox}/guardrail${query}`, { guardrail: { models: [served] }, ...extra }));
    const after = await summary();
    assert.deepEqual(after.get(nw.support), { mode: 'all', listed: null, restricted: 1, providersOff: 1 });
    assert.deepEqual(after.get(nw.search), { mode: 'all', listed: null, restricted: 0, providersOff: 0 });
    assert.deepEqual(after.get(nw.sandbox), { mode: 'listed', listed: 1, restricted: 1, providersOff: 1 });
    // Its availability says the model is restricted there even where its provider being off is said first.
    const support = await availability(nw.support);
    const kept = (support['models'] as Body[]).find((entry) => entry['id'] === other)!;
    assert.equal(kept['restricted'], true, JSON.stringify(kept));
    assert.ok((support['models'] as Body[]).filter((entry) => entry['id'] !== other).every((entry) => entry['restricted'] === false));
    const detail = await ok(await nw.priya.get(`/control/v1/workspaces/${nw.support}`));
    assert.deepEqual(detail['modelAccess'], after.get(nw.support), 'a workspace\'s own reply says the same');
  });

  it('counts a custom model as the provider whose API it calls, and any other as Custom endpoints, which a workspace can turn off too', async () => {
    // A custom model on the served model's provider's API, as a fine-tune on it would be, and one on a server of the operator's own.
    const deployments = (defaultTestAuthority().authority.input as { readonly deployments: readonly { readonly providerId: string; readonly providerApiOrigin: string }[] }).deployments;
    const api = deployments.find((deployment) => deployment.providerId === provider && !deployment.providerApiOrigin.includes('{'))!;
    await harness.close();
    harness = await workspacesHarness({
      record: true,
      customModels: [
        { publicModelId: 'provider-tune', protocol: 'openai.chat-completions', baseUrl: new URL(api.providerApiOrigin).origin, upstreamModelId: 'tuned-upstream', price: { free: true } },
        { publicModelId: 'self-hosted', protocol: 'openai.chat-completions', baseUrl: 'https://llm.example.test', upstreamModelId: 'served-upstream', price: { free: true } },
      ],
    });
    nw = await setUpNorthwind(harness);
    const model = (reply: Body, id: string) => (reply['models'] as Body[]).find((entry) => entry['id'] === id);
    const providerRow = (reply: Body, id: string) => (reply['providers'] as Body[]).find((entry) => entry['id'] === id);
    const before = await availability(nw.support);
    assert.deepEqual([model(before, 'provider-tune')?.['providers'], model(before, 'provider-tune')?.['status']], [[provider], 'available'], JSON.stringify(model(before, 'provider-tune')));
    assert.deepEqual([model(before, 'self-hosted')?.['providers'], model(before, 'self-hosted')?.['status']], [['operator'], 'available']);
    assert.deepEqual(providerRow(before, 'operator'), { id: 'operator', displayName: 'Custom endpoints', status: 'connected', models: 1, callableModels: 1 });

    const { review } = await restrict(provider, [nw.search]);
    const narrowed = (review['providersNarrowed'] as Body[]).find((entry) => entry['workspace'] === 'support')!;
    assert.ok((narrowed['unreachable'] as string[]).includes('provider-tune'), JSON.stringify(narrowed));
    const providerOff = await availability(nw.support);
    assert.deepEqual([model(providerOff, 'provider-tune')?.['status'], model(providerOff, 'provider-tune')?.['providersOff']], ['provider_off', [provider]]);
    assert.equal(model(providerOff, 'self-hosted')?.['status'], 'available', 'a custom model on any other server is not the provider\'s');

    await restrict('operator', [nw.search]);
    const off = await availability(nw.support);
    assert.equal(model(off, 'self-hosted')?.['status'], 'provider_off');
    assert.deepEqual(providerRow(off, 'operator'), { id: 'operator', displayName: 'Custom endpoints', status: 'off', models: 1, callableModels: 0 });
    assert.equal(model(await availability(nw.search), 'self-hosted')?.['status'], 'available', 'on in the workspace it is restricted to');
    const key = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support }, allowedModels: ['provider-tune', 'self-hosted'] });
    for (const id of ['provider-tune', 'self-hosted']) assert.equal((await infer(harness, key.token, id)).status, 403, id);
    assert.deepEqual((await listed(key.token)).filter((id) => id === 'provider-tune' || id === 'self-hosted'), []);
  });


  it('shows reviewed-origin custom prices by access eligibility without changing their sealed pricing identity', async () => {
    const deployments = (defaultTestAuthority().authority.input as { readonly deployments: readonly { readonly providerId: string; readonly providerApiOrigin: string }[] }).deployments;
    const origins = deployments.filter((entry) => !entry.providerApiOrigin.includes('{'));
    const originOf = (entry: typeof origins[number]) => new URL(entry.providerApiOrigin).origin;
    const hosted = origins.find((entry) => new Set(origins.filter((other) => originOf(other) === originOf(entry)).map((other) => other.providerId)).size === 1);
    assert.ok(hosted, 'the fixture has a uniquely owned reviewed origin');
    await harness.close();
    harness = await workspacesHarness({ customModels: [
      { publicModelId: 'hosted-priced', protocol: 'openai.chat-completions', baseUrl: originOf(hosted), upstreamModelId: 'synthetic-hosted-upstream', price: { input: '2', output: '9' } },
      { publicModelId: 'unmatched-priced', protocol: 'openai.chat-completions', baseUrl: 'https://unmatched.fixture.test', upstreamModelId: 'synthetic-unmatched-upstream', price: { input: '7', output: '3' } },
      { publicModelId: 'unlisted-priced', protocol: 'openai.chat-completions', baseUrl: originOf(hosted), upstreamModelId: 'synthetic-unlisted-upstream', price: { input: '11', output: '5' }, listed: false },
    ] });
    nw = await setUpNorthwind(harness);
    const dan = await as(harness, DAN);
    const model = (reply: Body, id: string) => (reply['models'] as Body[]).find((entry) => entry['id'] === id);
    const hostedPrice = [{ provider: 'operator', model: 'synthetic-hosted-upstream', price: { input: '2', output: '9' }, free: false }];
    const peerPrice = [{ provider: 'operator', model: 'synthetic-unmatched-upstream', price: { input: '7', output: '3' }, free: false }];
    const before = await availability(nw.search, dan);
    assert.deepEqual([model(before, 'hosted-priced')?.['providers'], model(before, 'hosted-priced')?.['status']], [[hosted.providerId], 'available']);
    assert.deepEqual(model(before, 'hosted-priced')?.['prices'], hostedPrice);
    assert.deepEqual(model(before, 'unmatched-priced')?.['prices'], peerPrice);
    assert.equal(model(before, 'unlisted-priced'), undefined, 'unlisted custom endpoints are absent from workspace reach');
    assert.equal((await dan.get('/control/v1/pricing')).status, 403, 'workspace readership grants no organisation price-list access');
    const organisation = await ok(await nw.priya.get('/control/v1/pricing'));
    const orgRows = (organisation['data'] as Body[]).filter((entry) => ['synthetic-hosted-upstream', 'synthetic-unmatched-upstream'].includes(String(entry['model'])));
    assert.deepEqual(orgRows.map((entry) => [entry['provider'], entry['source'], entry['price']]), [
      ['operator', 'deployment', { input: '2', output: '9' }], ['operator', 'deployment', { input: '7', output: '3' }],
    ]);

    await restrict(hosted.providerId, [nw.support]);
    const off = await availability(nw.search, dan);
    assert.deepEqual([model(off, 'hosted-priced')?.['status'], model(off, 'hosted-priced')?.['prices']], ['provider_off', undefined]);
    assert.deepEqual(model(off, 'unmatched-priced')?.['prices'], peerPrice);
    await restrict(hosted.providerId, 'all');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/model-access${query}`, { modelId: 'hosted-priced', workspaces: [nw.support], ...extra }));
    const restricted = await availability(nw.search, dan);
    assert.deepEqual([model(restricted, 'hosted-priced')?.['status'], model(restricted, 'hosted-priced')?.['prices']], ['restricted', undefined]);
    assert.deepEqual(model(restricted, 'unmatched-priced')?.['prices'], peerPrice);
    assert.deepEqual(model(await availability(nw.support), 'hosted-priced')?.['prices'], hostedPrice);
    assert.equal(harness.upstream.calls, 0, 'price visibility and access changes require no upstream dispatch');
  });

  it('gives a workspace\'s readers the prices of the models they can call there, and only those', async () => {
    await priceEveryCall(harness);
    const { upstream } = servedModel(harness.installed);
    const dan = await as(harness, DAN);
    assert.equal((await dan.get('/control/v1/pricing')).status, 403, 'the price list stays the organisation\'s');
    const prices = async () => (((await availability(nw.search, dan))['models'] as Body[]).find((entry) => entry['id'] === served))?.['prices'] as Body[] | undefined;
    const callable = await prices();
    assert.ok(callable !== undefined && callable.length > 0, 'a developer of Search sees what the served model costs there');
    assert.deepEqual(callable.find((entry) => entry['provider'] === provider && entry['model'] === upstream), { provider, model: upstream, price: { input: '1000000', output: '1000000' }, free: false });
    assert.ok(callable.every((entry) => Object.keys(entry).sort().join() === 'free,model,price,provider'), 'not where a price comes from, nor an override\'s note');
    const other = ((await availability(nw.search, dan))['models'] as Body[]).filter((entry) => entry['status'] !== 'available');
    assert.ok(other.every((entry) => entry['prices'] === undefined), 'no price of a model it cannot call');

    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy/model-access${query}`, { modelId: served, workspaces: [nw.support], ...extra }));
    assert.equal(await prices(), undefined, 'nor of one kept from the workspace');
  });


});
