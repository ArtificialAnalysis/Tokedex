import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { onTestFinished, test } from 'vitest';
import { Hono } from 'hono';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { sealArtifact, type AdapterRegistrySnapshot, type BehaviorContractRegistrySnapshot, type CatalogueArtifact, type CompiledProviderConfiguration, type ModelGroupStrategyRegistrySnapshot, type ProjectionContractRegistrySnapshot, type RoutingStrategyRegistrySnapshot, type TenantConfiguration } from '@tokedex/provider-configuration';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getProjectionContractRegistrySnapshot, getRoutingStrategyRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
import { declareFixtureUpstreams, registerFixtureBehaviorAuthority, validateFixtureCompiled } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { accessHarness, signIn } from '../access/control-plane.fixtures.js';
import { createAccessControlPlane } from '../access/control-plane.js';
import { DEFAULT_WORKSPACE_ID } from '../access/workspaces/model.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { narrowProviderKeyPools } from '../config/provider-key-pools.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { testEnv } from '../test-env.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore, createCompiledQualificationDepsFromStore, createReviewedAuthenticationFromStore } from './from-store.js';
import { composeInstalledCompiledGatewayAuthority, defaultTestAuthority } from './installed-authority.fixtures.js';
import { compileStoredAuthoring } from './authoring.js';
import { operatorProviderAuthentication, resolveOperatorProviderCredential } from './operator/provider-credentials.js';
import { narrowOperatorDeclarations } from './operator/declarations.js';
import { compileOperatorAuthority, OPERATOR_TENANT_ID } from '@tokedex/custom-models';

const EAST = 'synthetic-east';
const WEST = 'synthetic-west';
const MASTER = 'synthetic-provider-reference-master';
const POLICY = { allowPrivateNetworkOrigins: true };
const ENV = testEnv({ EAST_SLOT: 'synthetic-ambient-east', WEST_SLOT: 'synthetic-ambient-west' });

/**
 * Two invented provider accounts share a native loopback API, but not a credential slot.
 * Only WEST's deployment serves a reviewed group, so a router can keep a catalogue member
 * beside a custom model on EAST's key.
 */
const REVIEWED_WEST = 'invented/west-reviewed';
function providerAuthority(origin: string) {
  const baseline = defaultTestAuthority();
  const compiled = baseline.authority.input as CompiledProviderConfiguration;
  const native = compiled.deployments.find((deployment) => deployment.operations.some((operation) => operation.providerDialectId === 'openai.chat-completions'))!;
  const { contentDigest: _catalogueDigest, revision: _catalogueRevision, ...catalogue } = structuredClone(baseline.authoring.catalogue) as CatalogueArtifact;
  const { contentDigest: _tenantDigest, revision: _tenantRevision, ...tenant } = structuredClone(baseline.authoring.tenantConfiguration) as TenantConfiguration;
  const api = catalogue.providerApis.find((entry) => entry.providerApiId === native.providerApiId)!;
  const endpoint = catalogue.endpoints.find((entry) => entry.endpointId === native.endpointId)!;
  const deployment = tenant.deployments.find((entry) => entry.deploymentId === native.deploymentId)!;
  delete tenant.modelGroups;
  const accounts = [EAST, WEST].map((providerId, index) => ({ providerId, slot: index === 0 ? 'EAST_SLOT' : 'WEST_SLOT' }));
  const { contentDigest: _adapterDigest, revision: _adapterRevision, ...adapters } = baseline.authoring.adapterRegistry as AdapterRegistrySnapshot;
  const manifest = adapters.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
  const syntheticManifests = accounts.map(({ providerId }) => ({ ...manifest, adapterId: `${providerId}.native`, trustedImplementationId: `${providerId}.native` }));
  const adapterRegistry = sealArtifact('adapter-registry-snapshot.v1', { ...adapters, manifests: [...adapters.manifests, ...syntheticManifests] });
  const syntheticCatalogue = sealArtifact('catalogue.v1', { ...catalogue,
      providers: [...catalogue.providers, ...accounts.map(({ providerId }) => ({ providerId, displayName: `Label ${providerId}` }))],
      providerApis: [...catalogue.providerApis, ...accounts.map(({ providerId }) => ({ ...api, providerId, providerApiId: `${providerId}-api`, origin, adapterManifestRef: { ...api.adapterManifestRef, adapterId: `${providerId}.native` } }))],
      endpoints: [...catalogue.endpoints, ...accounts.map(({ providerId }) => ({ ...endpoint, endpointId: `${providerId}-endpoint`, providerApiId: `${providerId}-api` }))],
  });
  const authoring = { ...baseline.authoring, catalogue: syntheticCatalogue, adapterRegistry,
    behaviorContractRegistry: declareFixtureUpstreams(syntheticCatalogue, baseline.authoring.behaviorContractRegistry as BehaviorContractRegistrySnapshot),
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant,
      providerTenants: accounts.map(({ providerId, slot }) => ({ providerId, providerTenantId: `${providerId}-account`, credentialResolverRef: { kind: 'environment', reference: slot }, enabledEndpointIds: [`${providerId}-endpoint`] })),
      deployments: accounts.map(({ providerId }) => ({ ...deployment, deploymentId: `${providerId}-deployment`, endpointId: `${providerId}-endpoint`, providerTenantId: `${providerId}-account` })),
      deploymentGroups: tenant.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.includes(native.deploymentId)).slice(0, 1)
        .map((group) => ({ ...group, groupId: 'west-reviewed-chat', publicModelId: REVIEWED_WEST, deploymentIds: [`${WEST}-deployment`], behaviorSelections: [], routing: { ...group.routing, maxTotalNativeAttempts: 1 } })),
    }),
  };
  const compiledSynthetic = compileStoredAuthoring(authoring);
  registerFixtureBehaviorAuthority(authoring.behaviorContractRegistry, adapterRegistry);
  return composeInstalledCompiledGatewayAuthority({ authoring, compiled: compiledSynthetic, composition: () => {
    const registries = testCatalogueRegistries({ registries: { adapter: adapterRegistry, behaviorContract: authoring.behaviorContractRegistry,
      projectionContract: authoring.projectionContractRegistry as ProjectionContractRegistrySnapshot,
      routingStrategy: authoring.routingStrategyRegistry as RoutingStrategyRegistrySnapshot,
      modelGroupStrategy: authoring.modelGroupStrategyRegistry as ModelGroupStrategyRegistrySnapshot } }, compiledSynthetic.deployments);
    const original = baseline.authority.composition.adapters.get(native.trustedImplementationId)!;
    return { ...baseline.authority.composition, ...registries, modelMetadata: baseline.authority.modelMetadata!, validator: { validate: validateFixtureCompiled },
      adapters: { adapterRegistryContentDigest: adapterRegistry.contentDigest, get: (id) => {
        const index = syntheticManifests.findIndex((entry) => entry.trustedImplementationId === id);
        if (index < 0) return registries.adapters.get(id);
        return { ...original, implementationId: id, providerId: accounts[index]!.providerId, manifests: [syntheticManifests[index]!],
          assertBinding: ({ deployment: bound }) => { assert.equal(bound.providerApiOrigin, origin); assert.equal(bound.providerId, accounts[index]!.providerId); },
          createProvider: () => { throw new Error('reviewed provider factory must never run in custom native proof'); } };
      } },
    };
  } });
}

function emptyState(installed: ReturnType<typeof providerAuthority>): StoreState {
  return initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } }, keys: {} } as StoreState, installed);
}

const declaration = (origin: string, provider = EAST) => ({ publicModelId: 'private-native-model', upstreamModelId: 'invented-upstream',
  protocol: 'openai.chat-completions' as const, baseUrl: origin, credential: { provider }, price: { input: '2', output: '9' }, listed: true });

test('provider references repeat strict origin/auth/account admission and qualification binds the logical slot only', () => {
  const origin = 'http://127.0.0.1:9812';
  const installed = providerAuthority(origin);
  const state = emptyState(installed);
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(), providerCredentials: { baseEnv: ENV } });
  const model = declaration(origin);
  const admitted = manager.add(state, model);
  assert.deepEqual(manager.list(admitted)[0]!.credential, { provider: EAST });
  // Its edit re-enters the provider's exact API address, which the list names in full.
  assert.equal(manager.list(admitted)[0]!.providerApiOrigin, origin);
  const binding = manager.credentialBinding(admitted, model, ENV);
  assert.equal(manager.credentialBinding({ ...admitted, credentialVersions: { EAST_SLOT: 99 } }, model, { EAST_SLOT: 'synthetic-rotated' }), binding);
  assert.notEqual(manager.credentialBinding(admitted, declaration(origin, WEST), ENV), binding);
  const input = installed.authority.input as CompiledProviderConfiguration;
  const first = input.deployments.find((entry) => entry.providerId === EAST)!;
  for (const patch of [
    { baseUrl: `${origin}/other` }, { baseUrl: 'https://attacker.example.test' }, { credential: { provider: 'unknown-provider' } },
    { protocol: 'openai.responses' }, { credential: { provider: EAST, environment: 'EAST_SLOT' } },
    { credential: { environment: 'EAST_SLOT' } },
  ]) assert.throws(() => manager.add(state, { ...model, ...patch }));
  for (const changed of [
    { ...first, credentialResolverRef: { kind: 'environment' as const, reference: 'OTHER_SLOT' } },
    { ...first, providerTenantId: 'other-account' },
    { ...first, slotResolverRefs: { account: { kind: 'environment' as const, reference: 'ACCOUNT_SLOT' } } },
    { ...first, nativeTransport: { basePath: '', requestPath: '/different' } },
    { ...first, operations: first.operations.map((operation) => ({ ...operation, authProfile: { type: 'api-key' as const, header: 'x-other-key' } })) },
  ]) assert.throws(() => resolveOperatorProviderCredential({ deployments: [first, changed] }, model));
  assert.notEqual(resolveOperatorProviderCredential({ deployments: [{ ...first, credentialResolverRef: { kind: 'environment', reference: 'REMAPPED_SLOT' } }] }, model).binding, binding);
  const choices = manager.providers(state);
  assert.deepEqual(choices.filter((choice) => choice.providerId === EAST || choice.providerId === WEST).map((choice) => [choice.providerId, choice.label, choice.workspaceDependent]), [
    [EAST, `Label ${EAST}`, false], [WEST, `Label ${WEST}`, false],
  ]);
  // Every other catalogue provider still has a row, which says this gateway serves nothing from it.
  const idle = choices.filter((choice) => choice.providerId !== EAST && choice.providerId !== WEST);
  assert.ok(idle.length > 0);
  for (const choice of idle) {
    assert.deepEqual(choice.protocols, []);
    assert.match(choice.unavailableReason!, /this gateway serves nothing from it/u);
  }
});

test('custom provider delegation preserves workspace pool candidates, exclusions, strategy and identity without opening custody', () => {
  const origin = 'http://127.0.0.1:9813';
  const installed = providerAuthority(origin);
  const state = { ...emptyState(installed), sealedKeys: { EAST_SLOT: {} as never } };
  const input = installed.authority.input as CompiledProviderConfiguration;
  const model = declaration(origin);
  const admitted = narrowOperatorDeclarations([model], { policy: POLICY, custody: true, reservedCredentialNames: new Set(),
    providerCredential: (value) => { resolveOperatorProviderCredential(input, value); } });
  const authority = compileOperatorAuthority(admitted, {
    reviewedAdapterRegistry: getAdapterRegistrySnapshot(),
    projectionContractRegistry: getProjectionContractRegistrySnapshot(),
    routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
    behaviorContractRegistry: getBehaviorContractRegistrySnapshot(),
  }, installed.authority.bindings.filter((binding) => binding.clientDialectId === model.protocol));
  const operatorDeployment = authority.compiled.deployments[0]!;
  const env = { ...ENV, POOL_RED: 'synthetic-red', POOL_BLUE: 'synthetic-blue', POOL_GLOBAL: 'synthetic-global', POOL_DISABLED: 'synthetic-disabled' };
  let opens = 0;
  for (const strategy of ['fill-first', 'rotate'] as const) for (const fallback of ['none', 'global'] as const) {
    const providerKeyPools = narrowProviderKeyPools({ slots: [{ slot: 'EAST_SLOT', strategy, entries: [
      { id: 'red-disabled', label: 'Disabled red', enabled: false, availability: ['red'], healthGeneration: 7, secret: { environment: 'POOL_DISABLED' } },
      { id: 'red-own', label: 'Red', enabled: true, availability: ['red'], healthGeneration: 13, secret: { environment: 'POOL_RED' } },
      { id: 'blue-own', label: 'Blue', enabled: true, availability: ['blue'], healthGeneration: 29, secret: { environment: 'POOL_BLUE' } },
      { id: 'shared', label: 'Shared', enabled: true, availability: 'global', healthGeneration: 31, secret: { environment: 'POOL_GLOBAL' } },
    ] }], workspaces: [{ id: 'red', providerKeyFallback: fallback }, { id: 'blue' }, { id: 'empty' }] });
    const options = { baseEnv: env, providerKeyPools, resolveSealedKey: () => { opens++; throw new Error('custody must not open'); }, isSealedKeyReady: () => true };
    const reviewed = createReviewedAuthenticationFromStore({ ...options, state, authority: installed.authority });
    const delegated = operatorProviderAuthentication(authority, input, installed.authority.tenantId, reviewed, ['red', 'blue', 'empty']);
    const identity = { tenantId: OPERATOR_TENANT_ID, deployment: operatorDeployment };
    const reviewedIdentity = { tenantId: installed.authority.tenantId, deployment: resolveOperatorProviderCredential(input, model).deployment };
    const selected = reviewed.candidates!(reviewedIdentity, 'red');
    assert.equal(selected.strategy, strategy);
    assert.equal(selected.pooled, true);
    assert.deepEqual(selected.candidates.map(({ candidateId, healthGeneration, enabled, origin }) => [candidateId, healthGeneration, enabled, origin]), [
      ['red-disabled', 7, false, 'workspace'], ['red-own', 13, true, 'workspace'], ...(fallback === 'global' ? [['shared', 31, true, 'global']] : []),
    ]);
    assert.deepEqual(reviewed.candidates!(reviewedIdentity, 'blue').candidates.map((entry) => entry.candidateId), ['blue-own']);
    assert.deepEqual(reviewed.candidates!(reviewedIdentity, 'empty').candidates.map((entry) => entry.candidateId), ['shared']);
    for (const workspace of ['red', 'blue', 'empty']) {
      const forwarded = delegated.candidates!(identity, workspace);
      assert.equal(forwarded.strategy, strategy);
      assert.equal(forwarded.pooled, true);
      const identityOf = ({ candidateId, origin, enabled, healthGeneration, credentialVersion }: typeof forwarded.candidates[number]) =>
        [candidateId, origin, enabled, healthGeneration, credentialVersion];
      assert.deepEqual(forwarded.candidates.map(identityOf), reviewed.candidates!(reviewedIdentity, workspace).candidates.map(identityOf));
    }
    assert.throws(() => delegated.candidates!(identity, 'undeclared'));
    assert.throws(() => delegated.resolve(identity, operatorDeployment.operations[0]!));
    const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(), providerCredentials: options });
    for (const workspace of ['red', 'undeclared']) {
      const choice = manager.providers(state, workspace).find((entry) => entry.providerId === EAST)!;
      assert.match(choice.unavailableReason!, /requires a matching installed and active provider API/u);
    }
  }
  for (const variant of ['ambient-fallback', 'disabled', 'foreign'] as const) {
    const providerKeyPools = narrowProviderKeyPools({ slots: [{ slot: 'EAST_SLOT', strategy: 'fill-first', entries: [
      { id: 'only', label: 'Only', enabled: variant !== 'disabled', availability: variant === 'disabled' ? 'global' : ['red'], healthGeneration: 47, secret: { environment: 'POOL_RED' } },
    ] }], workspaces: [{ id: 'red', providerKeyFallback: 'none' }, { id: 'blue', providerKeyFallback: 'none' }] });
    const withoutAmbient = { ...env, EAST_SLOT: '' };
    const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(), providerCredentials: {
      baseEnv: variant === 'ambient-fallback' ? env : withoutAmbient, providerKeyPools,
    } });
    const scope = variant === 'foreign' ? 'blue' : 'red';
    const choice = manager.providers(state, scope).find((entry) => entry.providerId === EAST)!;
    assert.match(choice.unavailableReason!, /requires a matching installed and active provider API/u);
    if (variant === 'ambient-fallback') assert.doesNotThrow(() => manager.assertProviderCredential(state, model, scope));
    else assert.throws(() => manager.assertProviderCredential(state, model, scope));
  }
  assert.equal(opens, 0, 'candidate and picker metadata never decrypt a retained seal');
});

for (const strategy of ['unpooled', 'single-global', 'single-workspace', 'single-ambient', 'single-disabled', 'single-foreign', 'fill-first', 'rotate', 'dedicated'] as const) test(`provider-backed model lifecycle or pre-spend pool refusal (${strategy})`, async (t) => {
  const authorizations: string[] = [];
  const upstreamPaths: string[] = [];
  let rateLimited = false;
  let rateLimitedKey: string | undefined;
  const upstream = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      authorizations.push(request.headers.authorization ?? '');
      upstreamPaths.push(request.url ?? '');
      if (rateLimited || (rateLimitedKey !== undefined && request.headers.authorization === rateLimitedKey)) {
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'synthetic rate limit', type: 'rate_limit_error' } }));
        return;
      }
      const body = JSON.parse(text) as { model: string; messages: { role: string; content: string }[]; tools?: unknown; stream?: boolean };
      const token = /(?:code exactly: |no punctuation: |with token )([a-f0-9]{8})/u.exec(text)?.[1];
      const output = body.messages.find((message) => message.role === 'tool')?.content;
      const answer = output === undefined ? token ?? 'ordinary-inference' : (JSON.parse(output) as { result: string }).result;
      const tool = body.tools !== undefined && output === undefined;
      const usage = { prompt_tokens: 113, completion_tokens: 17, total_tokens: 130 };
      const message = tool ? { role: 'assistant', content: null, tool_calls: [{ id: `call_synthetic_${authorizations.length}`, type: 'function', function: { name: 'qualification_echo', arguments: JSON.stringify({ token }) } }] }
        : { role: 'assistant', content: answer };
      if (body.stream) {
        response.setHeader('content-type', 'text/event-stream');
        const chunk = (delta: unknown, finish_reason: string | null, ownUsage?: unknown) => `data: ${JSON.stringify({ id: 'chatcmpl_synthetic', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }], usage: ownUsage })}\n\n`;
        response.end(`${chunk(message, null)}${chunk({}, 'stop', usage)}data: [DONE]\n\n`);
      } else {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ id: 'chatcmpl_synthetic', object: 'chat.completion', created: 1, model: body.model, usage,
          choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }] }));
      }
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  onTestFinished(async () => { upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
  const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const ownUrl = `${origin}/own-endpoint`;
  const ownDeclaration = strategy === 'dedicated' ? { ...declaration(ownUrl), credential: { pool: 'self-hosted' } } : declaration(origin);
  const installed = providerAuthority(origin);
  const harness = await accessHarness({ fresh: true });
  harness.now = Date.now();
  const { runtime } = harness;
  const custody = testCredentialCustody();
  const workspaceHeaders = await signIn(harness, null, undefined, 'http://localhost');
  const workspaceResponse = await harness.app.request('http://localhost/control/v1/workspaces', { method: 'POST', headers: workspaceHeaders, body: JSON.stringify({ name: 'Other synthetic workspace', purpose: 'project' }) });
  assert.equal(workspaceResponse.status, 201, await workspaceResponse.clone().text());
  const foreignWorkspace = (await workspaceResponse.json() as { id: string }).id;
  const poolEnv: Record<string, string> = { ...ENV, POOL_FIRST: 'synthetic-pool-first', POOL_SECOND: 'synthetic-pool-second', POOL_FOREIGN: 'synthetic-foreign', POOL_DISABLED: 'synthetic-disabled', POOL_GLOBAL: 'synthetic-global',
    AA_OPERATOR_KEY_FIRST: 'synthetic-pool-first', AA_OPERATOR_KEY_SECOND: 'synthetic-pool-second' };
  if (strategy === 'single-workspace' || strategy === 'single-disabled' || strategy === 'single-foreign') delete poolEnv.EAST_SLOT;
  const single = strategy.startsWith('single-');
  const providerKeyPools = strategy === 'unpooled' ? undefined : narrowProviderKeyPools({ slots: strategy === 'dedicated' ? [] : [{ slot: 'EAST_SLOT', strategy: strategy === 'rotate' ? 'rotate' : 'fill-first',
    entries: single ? [{ id: 'first', label: 'First', enabled: strategy !== 'single-disabled',
      availability: strategy === 'single-global' || strategy === 'single-disabled' ? 'global' : [strategy === 'single-foreign' ? foreignWorkspace : DEFAULT_WORKSPACE_ID],
      healthGeneration: 11, secret: { environment: 'POOL_FIRST' } }] : [
    { id: 'disabled', label: 'Disabled', enabled: false, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 3, secret: { environment: 'POOL_DISABLED' } },
    { id: 'foreign', label: 'Foreign', enabled: true, availability: [foreignWorkspace], healthGeneration: 7, secret: { environment: 'POOL_FOREIGN' } },
    { id: 'first', label: 'First', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 11, secret: { environment: 'POOL_FIRST' } },
    { id: 'second', label: 'Second', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 19, secret: { environment: 'POOL_SECOND' } },
    { id: 'global', label: 'Global', enabled: true, availability: 'global', healthGeneration: 23, secret: { environment: 'POOL_GLOBAL' } },
  ] }], ...(strategy !== 'dedicated' ? {} : { customPools: [{ id: 'self-hosted', baseUrl: ownUrl, protocol: 'openai.chat-completions', strategy: 'fill-first', entries: [
    { id: 'first', label: 'First', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 11, secret: { environment: 'AA_OPERATOR_KEY_FIRST' } },
    { id: 'second', label: 'Second', enabled: true, availability: [DEFAULT_WORKSPACE_ID], healthGeneration: 16, secret: { environment: 'AA_OPERATOR_KEY_SECOND' } },
  ] }] }), workspaces: [{ id: DEFAULT_WORKSPACE_ID, providerKeyFallback: 'none' }, { id: foreignWorkspace, providerKeyFallback: 'none' }] });
  const providerCredentials = { baseEnv: poolEnv, ...(providerKeyPools === undefined ? {} : { providerKeyPools }), resolveSealedKey: (state: StoreState, name: string) => custody.resolveBinding(state, name),
    isSealedKeyReady: (state: StoreState, name: string) => custody.isBindingReady(state, name) };
  let activePools = providerKeyPools;
  const continuationStore = createInMemoryContinuationLeaseStore();
  const manager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(['EAST_SLOT', 'WEST_SLOT']), providerCredentials });
  const depsFor = (state: StoreState) => ({ ...providerCredentials, ...(activePools === undefined ? {} : { providerKeyPools: activePools }),
    state, authority: resolveAdminState(state, installed), continuationStore, logger: () => {},
    userManagement: { access: runtime.holder, limits: runtime.limits.gate }, operatorModels: { policy: POLICY } });
  const controller = createCompiledGatewayController(emptyState(installed), { createDeps: (state) => createCompiledGatewayDepsFromStore(depsFor(state)) });
  const plane = await createAccessControlPlane(runtime, { masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), env: ENV, bindHost: '127.0.0.1',
    catalogue: () => controller.catalogue?.(), coordinator: harness.coordinator, now: () => harness.now, alerts: { keyWrapper: () => new InMemoryKeyWrapper() } });
  const qualificationLogs: unknown[] = [];
  const control = createControlPlaneApp({ controller, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV), persist: () => undefined,
    custody, env: ENV, coordinator: harness.coordinator, customModels: manager, compiledAddresses: createAdminAddressManager(installed),
    qualification: { log: (entry) => { qualificationLogs.push(entry); }, access: runtime, createCandidate: async (state, claim) => createCompiledGatewayApp(await createCompiledQualificationDepsFromStore(depsFor(state), claim)) },
    access: { api: plane.api, actor: plane.actor, stillAuthorized: plane.stillAuthorized, readsCredentials: plane.readsCredentials,
      sessionIdleDeadline: async (c) => { const session = await plane.sessions.resolve(c, undefined, { fresh: true }); return session === undefined ? undefined : Date.parse(session.view.idleExpiresAt); } },
  });
  const root = new Hono();
  root.use('/control/*', plane.gate.middleware);
  root.route('/control', control);
  const headers = await signIn({ plane }, null, undefined, 'http://localhost');
  const call = (method: string, path: string, body?: unknown) => root.request(`http://localhost/control${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const read = () => manager.list(controller.state())[0]!;
  const qualify = (workspaceId: string = DEFAULT_WORKSPACE_ID) => call('POST', `/compiled/custom-models/${read().publicModelId}/qualification`, { revision: read().revision,
    previousRunId: read().qualification?.runId, workspaceId, capUsd: '0.10', consent: true });
  try {
    const choices = await call('GET', '/compiled/custom-model-providers');
    assert.equal(choices.status, 200);
    const metadata = await choices.text();
    assert.match(metadata, /Label synthetic-east/);
    assert.doesNotMatch(metadata, /EAST_SLOT|WEST_SLOT|synthetic-ambient/);
    for (const baseUrl of ['https://attacker.example.test', `${origin}/other`]) {
      assert.equal((await call('POST', '/compiled/custom-models', { ...ownDeclaration, baseUrl })).status, 400);
    }
    if (strategy === 'dedicated') {
      const response = await call('GET', '/compiled/custom-model-pools');
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { pools: [{ id: 'self-hosted', baseUrl: origin, protocol: 'openai.chat-completions', available: true }] });
      const foreign = await call('GET', `/compiled/custom-model-pools?workspaceId=${foreignWorkspace}`);
      const foreignMetadata = await foreign.text();
      assert.match(foreignMetadata, /"available":false/u);
      assert.doesNotMatch(foreignMetadata, /own-endpoint|AA_OPERATOR_KEY|synthetic-pool/u);
      assert.equal((await call('POST', '/compiled/custom-models', { ...ownDeclaration, protocol: 'openai.responses' })).status, 400);
      assert.equal((await call('POST', '/compiled/custom-models', { ...ownDeclaration, credential: { environment: 'AA_OPERATOR_KEY_FIRST' } })).status, 400);
    }
    if (strategy === 'single-disabled' || strategy === 'single-foreign') {
      const reason = /No enabled provider key/;
      // The synthetic binding may lend a key to its exact server URL, but it has no installed hosting template.
      const scoped = await call('GET', `/compiled/custom-model-providers?workspaceId=${DEFAULT_WORKSPACE_ID}`);
      assert.equal(scoped.status, 200);
      assert.match(await scoped.text(), /requires a matching installed and active provider API/u);
      const before = controller.state();
      const refused = await call('POST', '/compiled/custom-models', declaration(origin));
      assert.equal(refused.status, strategy === 'single-foreign' ? 201 : 400, await refused.clone().text());
      if (strategy !== 'single-foreign') {
        assert.match(await refused.text(), reason);
        assert.equal(controller.state(), before, 'refused save cannot publish or mutate qualification');
      }
      assert.equal(authorizations.length, 0);
      assert.equal(qualificationLogs.length, 0, 'refused save cannot start qualification');
      if (strategy !== 'single-foreign') {
        const oldManager = createAdminCustomModelManager(installed, { policy: POLICY, reservedCredentialNames: new Set(), providerCredentials: { baseEnv: { ...poolEnv, EAST_SLOT: 'synthetic-old-key' } } });
        controller.apply(oldManager.add(before, declaration(origin)));
      }
      assert.equal(controller.catalogue?.().accepts(read().publicModelId), false, 'startup configuration cannot publish an old ambiguous reference');
      const stale = controller.state();
      const keyInventory = await call('GET', '/v1/inference-keys');
      assert.equal(keyInventory.status, 200);
      const keysBefore = await keyInventory.text();
      const qualification = await qualify();
      assert.equal(qualification.status, 400, await qualification.clone().text());
      assert.match(await qualification.text(), reason);
      assert.equal(controller.state(), stale, 'preflight refusal cannot claim or mutate qualification');
      const keysAfter = await call('GET', '/v1/inference-keys');
      assert.equal(keysAfter.status, 200);
      assert.equal(await keysAfter.text(), keysBefore, 'preflight refusal cannot mint a temporary inference key');
      assert.equal(qualificationLogs.length, 0, 'preflight refusal precedes qualification_start');
      assert.equal(authorizations.length, 0, 'preflight refusal spends no upstream calls');
      return;
    }
    const added = await call('POST', '/compiled/custom-models', ownDeclaration);
    assert.equal(added.status, 201, await added.clone().text());
    assert.equal(authorizations.length, 0);
    assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
    const qualified = await qualify();
    assert.equal(qualified.status, 200, `${await qualified.clone().text()} ${JSON.stringify({ model: read(), authorizations, qualificationLogs })}`);
    assert.equal(read().qualification?.status, 'enabled');
    assert.deepEqual(authorizations, Array(4).fill(strategy === 'unpooled' ? 'Bearer synthetic-ambient-east' : 'Bearer synthetic-pool-first'));
    if (strategy === 'dedicated') assert.deepEqual(upstreamPaths, Array(4).fill('/own-endpoint/v1/chat/completions'));
    if (strategy === 'single-workspace' || strategy === 'dedicated') {
      const before = controller.state();
      const logsBefore = qualificationLogs.length;
      const refused = await qualify(foreignWorkspace);
      assert.equal(refused.status, 400, await refused.clone().text());
      assert.match(await refused.text(), /No enabled (?:provider )?key/);
      assert.equal(controller.state(), before);
      assert.equal(qualificationLogs.length, logsBefore);
      assert.equal(authorizations.length, 4, 'foreign-workspace qualification must refuse before upstream traffic');
    }
    const minted = await call('POST', '/v1/inference-keys', { name: 'normal-custom-consumer', allowedModels: [read().publicModelId], owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID } });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = await minted.json() as { token: string };
    const invoke = (token = key.token, input: Record<string, unknown> = {}) => controller.fetch(new Request('http://localhost/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: read().publicModelId, messages: [{ role: 'user', content: 'ordinary' }], max_tokens: 128, ...input }) }));
    assert.equal((await invoke()).status, 200);
    if (strategy === 'single-workspace' || strategy === 'dedicated') {
      const foreignKey = await call('POST', '/v1/inference-keys', { name: 'foreign-custom-consumer', allowedModels: [read().publicModelId], owner: { kind: 'service', workspaceId: foreignWorkspace } });
      assert.equal(foreignKey.status, 201, await foreignKey.clone().text());
      const foreignToken = (await foreignKey.json() as { token: string }).token;
      const before = authorizations.length;
      const foreignCall = await invoke(foreignToken);
      assert.equal(foreignCall.status, 404, `a workspace without a key refuses the model as unavailable, not as a server fault: ${await foreignCall.clone().text()}`);
      assert.equal(authorizations.length, before, 'an admitted foreign workspace cannot borrow the sole workspace key');
      // Discovery follows the same caller-scoped credential as inference.
      const discover = (token: string, path = '/v1/models') => controller.fetch(new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } }));
      const listed = async (token: string) => ((await (await discover(token)).json()) as { data: { id: string }[] }).data.map((entry) => entry.id);
      const lookup = `/v1/models/${encodeURIComponent(read().publicModelId)}`;
      assert.ok((await listed(key.token)).includes(read().publicModelId), 'the owning workspace lists its custom model');
      assert.equal((await discover(key.token, lookup)).status, 200, 'the owning workspace retrieves its custom model');
      assert.ok(!(await listed(foreignToken)).includes(read().publicModelId), 'a foreign workspace does not list a model it cannot call');
      assert.equal((await discover(foreignToken, lookup)).status, 404, 'a foreign workspace cannot retrieve a model it cannot call');
      // A router probes its custom member in each caller's workspace. A workspace with
      // no key for it still lists and retrieves the router through its ready reviewed member.
      const ROUTER = 'workspace-custom-router';
      const saved = await call('PUT', `/compiled/model-groups/${ROUTER}`, { strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
        members: [{ customModel: read().publicModelId }, { sourceGroupIds: { 'openai.chat-completions': 'west-reviewed-chat' } }],
        maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true });
      assert.equal(saved.status, 201, await saved.clone().text());
      const pointed = await call('PATCH', '/compiled/addresses', { changes: [{ clientDialectId: 'openai.chat-completions', address: ROUTER, entry: { target: { modelGroupId: ROUTER }, replaces: null } }] });
      assert.equal(pointed.status, 200, await pointed.clone().text());
      for (const workspaceId of [DEFAULT_WORKSPACE_ID, foreignWorkspace]) {
        const minted = await call('POST', '/v1/inference-keys', { name: `router-consumer-${workspaceId}`, allowedModels: [ROUTER], owner: { kind: 'service', workspaceId } });
        assert.equal(minted.status, 201, await minted.clone().text());
        const { token } = await minted.json() as { token: string };
        const listing = await discover(token);
        assert.equal(listing.status, 200, await listing.clone().text());
        assert.ok((await listed(token)).includes(ROUTER), 'the router lists through its reviewed member');
        assert.equal((await discover(token, `/v1/models/${ROUTER}`)).status, 200, 'the router is retrievable through its reviewed member');
      }
      assert.ok(!(await listed(foreignToken)).includes(read().publicModelId));
      assert.equal(authorizations.length, before, 'discovery never reaches the endpoint');
    }
    const binding = manager.credentialBinding(controller.state(), ownDeclaration, ENV);
    const rotated = await call('PUT', '/keys/EAST_SLOT', { value: 'synthetic-custody-rotated' });
    assert.equal(rotated.status, 200, await rotated.clone().text());
    assert.equal(manager.credentialBinding(controller.state(), ownDeclaration, ENV), binding);
    assert.equal(controller.catalogue?.().accepts(read().publicModelId), true);
    assert.equal((await invoke()).status, 200);
    if (strategy !== 'rotate') assert.equal(authorizations.at(-1), strategy === 'unpooled' ? 'Bearer synthetic-custody-rotated' : 'Bearer synthetic-pool-first', 'an explicit pool owns the slot even after a retained seal rotates');
    rateLimited = true;
    const beforeFailure = authorizations.length;
    assert.notEqual((await invoke()).status, 200);
    assert.equal(authorizations.length - beforeFailure, strategy === 'fill-first' || strategy === 'rotate' || strategy === 'dedicated' ? 2 : 1, 'a fresh request spends at most two native attempts');
    rateLimited = false;
    if (strategy === 'dedicated' || strategy === 'fill-first') {
      const tools = [{ type: 'function', function: { name: 'qualification_echo', parameters: { type: 'object' } } }];
      rateLimitedKey = 'Bearer synthetic-pool-first';
      const beforeTool = authorizations.length;
      const first = await invoke(key.token, { tools });
      assert.equal(first.status, 200, await first.clone().text());
      assert.deepEqual(authorizations.slice(beforeTool), ['Bearer synthetic-pool-first', 'Bearer synthetic-pool-second']);
      const followUpOf = async (response: Response, foreign = false) => {
        const { choices: [{ message: assistant }] } = await response.json() as { choices: [{ message: { tool_calls: [{ id: string }] } }] };
        if (foreign) assistant.tool_calls[0].id = 'unleased-tool-call';
        return { tools, messages: [{ role: 'user', content: 'ordinary' }, assistant,
          { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: JSON.stringify({ result: 'continued' }) }] };
      };
      const unknownFollowUp = await followUpOf(first.clone(), true);
      const followUp = await followUpOf(first);
      rateLimitedKey = undefined;
      controller.apply(controller.state());
      const beforeFollowUp = authorizations.length;
      const continued = await invoke(key.token, followUp);
      assert.equal(continued.status, 200, await continued.clone().text());
      assert.deepEqual(authorizations.slice(beforeFollowUp), ['Bearer synthetic-pool-second']);
      const beforeUnleased = authorizations.length;
      assert.equal((await invoke(key.token, unknownFollowUp)).status, 422);
      assert.equal(authorizations.length, beforeUnleased, 'a tool result without an owned lease cannot select a pool key');
      rateLimitedKey = 'Bearer synthetic-pool-first';
      const pending = await invoke(key.token, { tools });
      assert.equal(pending.status, 200, await pending.clone().text());
      const pendingFollowUp = await followUpOf(pending);
      rateLimitedKey = undefined;
      const beforeRefusal = authorizations.length;
      poolEnv[strategy === 'dedicated' ? 'AA_OPERATOR_KEY_SECOND' : 'POOL_SECOND'] = 'synthetic-rotated-backup';
      const beforeReload = await invoke(key.token, pendingFollowUp);
      assert.notEqual(beforeReload.status, 200);
      assert.equal(authorizations.length, beforeRefusal, 'a stale snapshot can sign with neither a retired key nor its replacement');
      controller.apply(controller.state());
      assert.equal(read().qualification?.status, 'enabled');
      assert.equal(controller.catalogue?.().accepts(read().publicModelId), true, 'rotating a key retains endpoint qualification');
      const refused = await invoke(key.token, pendingFollowUp);
      assert.equal(refused.status, 422, await refused.clone().text());
      assert.match(await refused.text(), /"code":"unsupported"/u);
      assert.equal(authorizations.length, beforeRefusal, 'a rotated key cannot serve an existing turn');

      rateLimitedKey = 'Bearer synthetic-pool-first';
      const beforeRemovalTool = authorizations.length;
      const removable = await invoke(key.token, { tools });
      assert.equal(removable.status, 200, await removable.clone().text());
      assert.deepEqual(authorizations.slice(beforeRemovalTool), ['Bearer synthetic-pool-first', 'Bearer synthetic-rotated-backup']);
      const removedFollowUp = await followUpOf(removable);
      rateLimitedKey = undefined;
      const removeBackup = <T extends { entries: { id: string }[] }>(pool: T): T => ({ ...pool, entries: pool.entries.filter(({ id }) => id !== 'second') });
      activePools = narrowProviderKeyPools({ ...activePools!, slots: activePools!.slots.map(removeBackup), customPools: activePools!.customPools?.map(removeBackup) });
      controller.apply(controller.state());
      assert.equal(controller.catalogue?.().accepts(read().publicModelId), true, 'removing a key retains endpoint qualification');
      const beforeRemoval = authorizations.length;
      const removed = await invoke(key.token, removedFollowUp);
      assert.equal(removed.status, 422, await removed.clone().text());
      const removalCalls = authorizations.length - beforeRemoval;
      assert.equal(removalCalls, 0, 'removing the original key refuses the turn before dispatch');

      await t.annotate(`${strategy === 'dedicated' ? 'Dedicated URL pool' : 'Borrowed catalogue pool'} (loopback fixture)\n`
        + `  Qualification: HTTP ${qualified.status}, four calls on primary\n`
        + `  Fresh tool call: primary HTTP 429, backup HTTP ${first.status}\n`
        + `  Follow-up after gateway reload: HTTP ${continued.status}, backup only\n`
        + `  After backup removal: HTTP ${removed.status}, ${removalCalls} upstream calls, endpoint stays qualified`, 'info');
    }
    const edited = await call('PUT', `/compiled/custom-models/${read().publicModelId}`, { revision: read().revision, declaration: declaration(origin, WEST) });
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.equal(read().qualification?.status, 'pending');
    assert.equal(controller.catalogue?.().accepts(read().publicModelId), false);
    const before = authorizations.length;
    assert.notEqual((await invoke()).status, 200);
    assert.equal(authorizations.length, before, 'pending reference edit never reaches the endpoint');
    const requalified = await qualify();
    assert.equal(requalified.status, 200, await requalified.clone().text());
    assert.equal(authorizations.length - before, 4);
    assert.deepEqual(authorizations.slice(before), Array(4).fill('Bearer synthetic-ambient-west'));
    assert.equal((await invoke()).status, 200);
    assert.equal(authorizations.at(-1), 'Bearer synthetic-ambient-west');
  } finally {
    await control.closeQualifications();
    await controller.close();
    await plane.alerts.close();
    await harness.close();
  }
});
