import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { compileStoredAuthoring } from './authoring.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { MutationCoordinator, MutationDescriptor } from '../control-plane/mutation-coordinator.js';
import type { StoreState } from '../config/store-state.js';
import type { VirtualKey } from '../config/types.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager, type AdminAddressChange, type AdminAddressesView } from './admin-addresses.js';
import { createAdminConfiguration } from './admin-configuration.js';
import type { AdminAddressEntry } from './admin-intent.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'address-control-openai-placeholder', TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'address-control-master';
const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const TARGET_CHAT = 'openai-fixture-openai-responses-namespace-chat';
const CHAT_ONLY = 'openai-fixture-openai-chat-spare-chat';
const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';

function addressAuthority(): AdminInstalledAuthority {
  return compactAdminAuthority([
    TARGET_CHAT, 'anthropic-fixture-openai-responses-namespace-messages', 'openai-fixture-openai-responses-namespace-responses',
    CHAT_ONLY, PRIMARY_CHAT, 'anthropic-fixture-openai-chat-none-tools-messages', 'openai-fixture-openai-chat-none-tools-responses',
  ]);
}


function harness(options: { installed?: AdminInstalledAuthority; manage?: AdminInstalledAuthority; virtualKeys?: VirtualKey[]; fetchImpl?: typeof fetch; baseEnv?: Record<string, string> } = {}) {
  const installed = options.installed ?? addressAuthority();
  const manage = options.manage ?? installed;
  const state = initializeAdminState({

    compiledAuthoring: installed.authoring,
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
      ...(options.virtualKeys === undefined ? {} : { virtualKeys: options.virtualKeys }),
    },
  }, installed);
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: next, baseEnv: options.baseEnv ?? ENV, authority: resolveAdminState(next, installed), installed: { input: compileStoredAuthoring(installed.authoring) },
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    }),
  });
  const persisted: StoreState[] = [];
  const audited: MutationDescriptor[] = [];
  const coordinator = {
    fingerprint: (value: string) => value,
    async runMutation(descriptor: MutationDescriptor, run: { prepare(): unknown; persist(prepared: unknown): Promise<void> | void; activate(prepared: unknown): void }) {
      audited.push(descriptor);
      const prepared = run.prepare();
      await run.persist(prepared);
      run.activate(prepared);
    },
  } as unknown as MutationCoordinator;
  const app = createControlPlaneApp({
    controller,
    masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
    persist: (next) => { persisted.push(next); },
    custody: testCredentialCustody(),
    env: ENV,
    coordinator,
    compiledGroups: createAdminGroupManager(manage),
    compiledAddresses: createAdminAddressManager(manage),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(new Request(`http://gateway.test${path}`, {
      method,
      headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const edit = (changes: AdminAddressChange[]) => call('PATCH', '/compiled/addresses', { changes });
  const models = async () => {
    const response = await controller.fetch(new Request('http://gateway.test/v1/models', { headers: { authorization: `Bearer ${MASTER}` } }));
    return ((await response.json()) as { data: Array<{ id: string; client_dialect_id: string }> }).data;
  };
  const modelResponse = (model: string, clientDialectId?: string) => {
    const query = clientDialectId === undefined ? '' : `?${new URLSearchParams({ client_dialect_id: clientDialectId })}`;
    return controller.fetch(new Request(`http://gateway.test/v1/models/${encodeURIComponent(model)}${query}`, { headers: { authorization: `Bearer ${MASTER}` } }));
  };
  const detail = async (model: string, clientDialectId?: string) => (await (await modelResponse(model, clientDialectId)).json()) as {
    client_dialect_id: string; provider_ids?: string[]; routing?: { strategy: string; set_by: string; order?: string[] };
  };
  const groups = async () => {
    const response = await controller.fetch(new Request('http://gateway.test/v1/compiled/groups', { headers: { authorization: `Bearer ${MASTER}` } }));
    return ((await response.json()) as { data: Array<{ groupId: string; publicModelId: string; clientDialectId: string; enabled: boolean; listed: boolean }> }).data;
  };
  const chat = async (token: string, model: string) => (await controller.fetch(new Request('http://gateway.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
  }))).status;
  return { call, edit, models, detail, modelResponse, groups, chat, persisted, audited };
}

const errorMessage = (body: Record<string, unknown>) => (body['error'] as { message?: string } | undefined)?.message ?? '';
const view = (body: Record<string, unknown>) => body as unknown as AdminAddressesView;
const change = (address: string, entry: AdminAddressEntry | null, clientDialectId = CHAT): AdminAddressChange => ({ clientDialectId, address, entry });
const to = (sourceGroupId: string, replaces: string | null): AdminAddressEntry => ({ target: { sourceGroupId }, replaces });

describe('compiled admin address control routes', () => {
  it('retrieves the exact requested API row without falling back to another API', async () => {
    const { groups, detail, modelResponse } = harness();
    const { publicModelId } = (await groups()).find((row) => row.groupId === TARGET_CHAT)!;
    assert.equal((await detail(publicModelId)).client_dialect_id, CHAT);
    assert.equal((await detail(publicModelId, RESPONSES)).client_dialect_id, RESPONSES);
    assert.equal((await modelResponse(publicModelId, 'fixture.unserved')).status, 404);
  });

  it('omits members without a ready credential from an operator’s provider order', async () => {
    const installed = compactAdminAuthority(['fixture-multi-host-chat']);
    const { call, detail, groups } = harness({ installed, baseEnv: { ...ENV, FIREWORKS_API_KEY: 'address-control-fireworks-placeholder' } });
    const compiled = createAdminConfiguration(installed.authoring).compiled;
    const group = (await groups()).find((row) => row.clientDialectId === CHAT)!;
    const providers = [...new Set(compiled.deployments.map((deployment) => deployment.providerId))];
    assert.equal(providers.length, 2);
    const ready = (await detail(group.publicModelId, CHAT)).provider_ids;
    assert.equal(ready?.length, 1);
    const edit = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { providerOrder: providers } });
    assert.equal(edit.status, 200, errorMessage(edit.body));
    assert.deepEqual((await detail(group.publicModelId, CHAT)).routing, { strategy: 'routing.ordered.v1', set_by: 'operator', order: ready });
  });

  it('sets a Group\'s provider routing, which its inventory and model details report as the operator\'s', async () => {
    const installed = defaultTestAuthority();
    const compiled = createAdminConfiguration(installed.authoring).compiled;
    const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
    // Model details answer only for a model the gateway can serve, so every provider has a key.
    const baseEnv = { ...ENV, DEEPINFRA_API_KEY: 'address-control-deepinfra-placeholder', FIREWORKS_API_KEY: 'address-control-fireworks-placeholder' };
    const { call, groups, detail, models } = harness({ installed, baseEnv });
    const discovered = new Set((await models()).filter((row) => row.client_dialect_id === CHAT).map((row) => row.id));
    const group = compiled.deploymentGroups.find((row) => row.enabled && row.addressable !== false && row.discovery.listed && row.clientDialectId === CHAT
      && discovered.has(row.publicModelId) && new Set(row.deploymentIds.map((id) => providerOf.get(id))).size >= 2);
    assert.ok(group, 'a served Chat Group on two or more providers');
    const providers = [...new Set(group.deploymentIds.map((id) => providerOf.get(id)!))];
    const last = providers.at(-1)!;
    type Served = { routingStrategyId: string; routingSetBy?: string; defaultProviderOrder?: string[]; deploymentIds: string[] };
    const served = async () => (await groups()).find((row) => row.groupId === group.groupId) as unknown as Served;
    // Before any edit the catalogue set the routing, whatever strategy it authored.
    assert.equal((await served()).routingSetBy, undefined);
    assert.equal((await served()).defaultProviderOrder, undefined, 'the effective order is the default one');
    assert.equal((await detail(group.publicModelId)).routing?.set_by, 'catalogue');
    const set = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { providerOrder: [last] } });
    assert.equal(set.status, 200, errorMessage(set.body));
    assert.deepEqual(view(set.body).intent.sourceEdits[group.groupId], { routing: { providerOrder: [last] } });
    const routed = await served();
    assert.equal(routed.routingStrategyId, 'routing.ordered.v1');
    assert.equal(routed.routingSetBy, 'operator');
    // The catalogue's order, which a reset restores, beside the operator's.
    assert.deepEqual(routed.defaultProviderOrder, providers);
    assert.equal(providerOf.get(routed.deploymentIds[0]!), last);
    assert.deepEqual((await detail(group.publicModelId)).routing, { strategy: 'routing.ordered.v1', set_by: 'operator', order: [last, ...providers.slice(0, -1)] });
    // A routing that names a strategy beside its order is the old shape, which is refused.
    assert.equal((await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { strategy: 'ordered', providerOrder: [last] } })).status, 400);
    const cleared = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: null });
    assert.equal(cleared.status, 200, errorMessage(cleared.body));
    assert.equal(view(cleared.body).intent.sourceEdits[group.groupId], undefined);
    const restored = await served();
    assert.equal(restored.routingStrategyId, group.routingStrategy.routingStrategyId);
    assert.equal(restored.routingSetBy, undefined);
    assert.equal(restored.defaultProviderOrder, undefined);
    assert.equal((await detail(group.publicModelId)).routing?.set_by, 'catalogue');
  });

  it('refuses a provider order naming a provider that does not serve the Group', async () => {
    const installed = defaultTestAuthority();
    const compiled = createAdminConfiguration(installed.authoring).compiled;
    const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
    const group = compiled.deploymentGroups.find((row) => row.enabled && new Set(row.deploymentIds.map((id) => providerOf.get(id))).size >= 2);
    assert.ok(group, 'a Group on two or more providers');
    const providers = [...new Set(group.deploymentIds.map((id) => providerOf.get(id)!))];
    // A provider of this configuration, just not one of this Group's.
    const stranger = compiled.deployments.map((deployment) => deployment.providerId).find((provider) => !providers.includes(provider));
    assert.ok(stranger, 'a provider that does not serve the Group');
    const { call } = harness({ installed });
    const refused = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { providerOrder: [providers[0]!, stranger] } });
    assert.equal(refused.status, 400);
    assert.match(errorMessage(refused.body), new RegExp(`provider "${stranger}" does not serve reviewed source Group "${group.groupId}"; it serves ${providers.join(', ')}`, 'u'));
    assert.equal(view((await call('GET', '/compiled/addresses')).body).intent.sourceEdits[group.groupId], undefined, 'nothing is saved');
    // A partial order of the Group's own providers is taken.
    const partial = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { providerOrder: [providers.at(-1)!] } });
    assert.equal(partial.status, 200, errorMessage(partial.body));
  });

  it('refuses a provider order for a Group with one provider, and still clears one', async () => {
    const installed = defaultTestAuthority();
    const group = createAdminConfiguration(installed.authoring).compiled.deploymentGroups.find((row) => row.enabled && row.deploymentIds.length === 1);
    assert.ok(group, 'a Group with one member');
    const { call } = harness({ installed });
    const refused = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: { providerOrder: ['fixture-provider'] } });
    assert.equal(refused.status, 400);
    assert.match(errorMessage(refused.body), new RegExp(`reviewed source Group "${group.groupId}" has one provider, so it has no provider order to set`, 'u'));
    assert.equal(view((await call('GET', '/compiled/addresses')).body).intent.sourceEdits[group.groupId], undefined, 'nothing is saved');
    // Clearing an order sets nothing on such a Group, so it is not refused.
    const cleared = await call('PATCH', `/compiled/source-edits/${group.groupId}`, { routing: null });
    assert.equal(cleared.status, 200, errorMessage(cleared.body));
    assert.equal(view(cleared.body).intent.sourceEdits[group.groupId], undefined);
  });


  it('adds one address on two dialects in one publication, serving and auditing it', async () => {
    const { edit, models, audited, persisted } = harness();
    const added = await edit([change('team-target', to(TARGET_CHAT, null)), change('team-target', to('openai-fixture-openai-responses-namespace-responses', null), 'openai.responses')]);
    assert.equal(added.status, 200, errorMessage(added.body));
    assert.deepEqual(view(added.body).addresses.filter((row) => row.address === 'team-target').map((row) => [row.clientDialectId, row.origin]).sort(), [
      [CHAT, 'added'], ['openai.responses', 'added'],
    ]);
    assert.deepEqual((await models()).filter((model) => model.id === 'team-target').map((model) => model.client_dialect_id).sort(), [CHAT, 'openai.responses'],
      'discovery lists the address once per client dialect');
    const removed = await edit([change('team-target', null), change('team-target', null, 'openai.responses')]);
    assert.equal(removed.status, 200);
    assert.equal((await models()).some((model) => model.id === 'team-target'), false);
    assert.equal(persisted.length, 2);
    assert.deepEqual(audited.map(({ action, resource, changedFields }) => ({ action, resource, changedFields })), [
      { action: 'compiled_group.create', resource: { type: 'public_exposure_group', id: `${CHAT}/team-target, openai.responses/team-target` }, changedFields: ['adminConfiguration'] },
      { action: 'compiled_group.delete', resource: { type: 'public_exposure_group', id: `${CHAT}/team-target, openai.responses/team-target` }, changedFields: ['adminConfiguration'] },
    ]);
  });

  it('re-points a reviewed id and restores it, auditing the model change', async () => {
    const { edit, groups, models, audited } = harness();
    const repointed = await edit([change('fixture/fixture-openai-chat-spare', to(TARGET_CHAT, CHAT_ONLY))]);
    assert.equal(repointed.status, 200, errorMessage(repointed.body));
    assert.deepEqual(view(repointed.body).addresses.find((row) => row.clientDialectId === CHAT && row.address === 'fixture/fixture-openai-chat-spare'), {
      clientDialectId: CHAT, address: 'fixture/fixture-openai-chat-spare', groupId: CHAT_ONLY, reviewedHolder: CHAT_ONLY, sourceGroupId: TARGET_CHAT, origin: 'repointed',
    });
    assert.equal((await models()).filter((model) => model.id === 'fixture/fixture-openai-chat-spare' && model.client_dialect_id === CHAT).length, 1);
    assert.equal((await groups()).filter((group) => group.clientDialectId === CHAT && group.publicModelId === 'fixture/fixture-openai-chat-spare').length, 1);
    const restored = await edit([change('fixture/fixture-openai-chat-spare', null)]);
    assert.equal(view(restored.body).addresses.find((row) => row.clientDialectId === CHAT && row.address === 'fixture/fixture-openai-chat-spare')?.origin, 'reviewed');
    assert.deepEqual(view(restored.body).intent.addresses, {});
    assert.deepEqual(audited.map(({ action, changedFields }) => ({ action, changedFields })), [
      { action: 'compiled_group.create', changedFields: ['modelId', 'adminConfiguration'] },
      { action: 'compiled_group.delete', changedFields: ['modelId', 'adminConfiguration'] },
    ]);
  });



  it('keeps a per-address listing override and drops an edit that restates a reviewed address', async () => {
    const { edit, models } = harness();
    const noop = await edit([change('fixture/fixture-openai-responses-namespace', to(TARGET_CHAT, TARGET_CHAT))]);
    assert.deepEqual(view(noop.body).intent.addresses, {});
    const hidden = await edit([change('fixture/fixture-openai-responses-namespace', { ...to(TARGET_CHAT, TARGET_CHAT), listed: false })]);
    assert.deepEqual(view(hidden.body).intent.addresses, { [CHAT]: { 'fixture/fixture-openai-responses-namespace': { ...to(TARGET_CHAT, TARGET_CHAT), listed: false } } });
    const target = (await models()).filter((model) => model.id === 'fixture/fixture-openai-responses-namespace').map((model) => model.client_dialect_id).sort();
    assert.deepEqual(target, ['anthropic.messages', 'openai.responses']);
  });

  it('refuses an edit it cannot derive, naming why and persisting nothing', async () => {
    const { call, edit, persisted, audited } = harness();
    const cases: Array<[unknown, number, RegExp]> = [
      [{ changes: [change('fixture/fixture-openai-chat-none-tools', to(TARGET_CHAT, null))] }, 400,
        /address "fixture\/fixture-openai-chat-none-tools" on openai\.chat-completions is held by reviewed Group "openai-fixture-openai-chat-none-tools-chat", but its entry says it replaces no reviewed Group/],
      [{ changes: [change('fixture/fixture-openai-chat-none-tools', to(TARGET_CHAT, CHAT_ONLY))] }, 400, /replaces Group "openai-fixture-openai-chat-spare-chat"/],
      [{ changes: [change('house-target', to('anthropic-fixture-openai-responses-namespace-messages', null))] }, 400, /reviewed source Group "anthropic-fixture-openai-responses-namespace-messages" for address "house-target"/],
      [{ changes: [change('aa/house', to(TARGET_CHAT, null))] }, 400, /reserved for the reviewed catalogue/],
      [{}, 400, /body must be \{ "changes"/],
      [{ changes: [] }, 400, /1 to 64 address edits/],
      [{ changes: [{ clientDialectId: CHAT, address: 'house-target' }] }, 400, /entry null to remove it/],
      [{ changes: [change('house-target', { target: null } as unknown as AdminAddressEntry)] }, 400, /must set "target" and "replaces"/],
      [{ changes: [change('house-target', { target: null, replaces: null })] }, 400, /must set a target or release/],
      [{ changes: [change('house-target', to(TARGET_CHAT, null)), change('house-target', null)] }, 400, /changed twice/],
      [{ changes: [change('house-target', to(TARGET_CHAT, null), 'Chat')] }, 400, /dialect id must be a lowercase slug/],
      [{ changes: [change('never-added', null)] }, 404, /no saved entry for address "never-added" on openai\.chat-completions/],
    ];
    for (const [body, status, message] of cases) {
      const result = await call('PATCH', '/compiled/addresses', body);
      assert.equal(result.status, status, `${JSON.stringify(body)}: ${JSON.stringify(result.body)}`);
      assert.match(errorMessage(result.body), message, JSON.stringify(body));
    }
    for (const [path, body, status, message] of [
      ['/compiled/source-edits/retired-group', { enabled: false }, 404, /no reviewed source Group "retired-group"/],
      [`/compiled/source-edits/${TARGET_CHAT}`, { publicModelId: 'house-target' }, 400, /body must set at least one of/],
      [`/compiled/source-edits/${TARGET_CHAT}`, { enabled: false, listed: true }, 400, /a disabled Group cannot be listed/],
    ] as const) {
      const result = await call('PATCH', path, body);
      assert.equal(result.status, status, path);
      assert.match(errorMessage(result.body), message, path);
    }
    assert.equal((await edit([change('house-target', to(TARGET_CHAT, null))])).status, 200);
    assert.equal(persisted.length, 1, 'only the valid edit is persisted');
    assert.equal(audited.length, 1);
  });

  it('keeps an address named after an Object.prototype member as an ordinary own key', async () => {
    const { edit, audited } = harness();
    for (const address of ['constructor', '__proto__']) {
      assert.equal((await edit([change(address, null)])).status, 404, address);
      const added = await edit([change(address, to(TARGET_CHAT, null))]);
      assert.equal(added.status, 200, address);
      assert.ok(Object.hasOwn(view(added.body).intent.addresses[CHAT]!, address), address);
      assert.equal((await edit([change(address, to(CHAT_ONLY, null))])).status, 200, address);
      assert.equal((await edit([change(address, null)])).status, 200, address);
    }
    assert.deepEqual(audited.map(({ action }) => action), [
      'compiled_group.create', 'compiled_group.update', 'compiled_group.delete',
      'compiled_group.create', 'compiled_group.update', 'compiled_group.delete',
    ]);
  });

  it('reports an internal derivation failure as a server error, not the caller\'s', async () => {
    const installed = addressAuthority();
    const broken: AdminInstalledAuthority = { ...installed, admit: () => { throw new TypeError('admission invariant broke'); } };
    const { edit, persisted } = harness({ manage: broken });
    assert.equal((await edit([change('house-target', to(TARGET_CHAT, null))])).status, 500);
    assert.equal(persisted.length, 0);
  });


});
