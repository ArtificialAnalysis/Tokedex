import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities} from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, type ModelStreamEvent } from '@tokedex/core/ir';
import { createEngine, createHealthTracker, compileCatalogueAdapterBindings, createCompiledRoute, type CompiledEngine, type CompiledEnginePorts, type HealthTracker } from '@tokedex/engine';
import type { TenantSlot, SlotReference } from '@tokedex/provider-configuration/tenant-slots';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { testCandidateAuthentication, testStaticAuthentication } from '../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { createRequestAuthorizerRegistry, staticRequestAuthorizer, type FinalProviderRequest } from '@tokedex/core/provider-utils';

import { AdapterRegistrySnapshotSchema, NativeTransportSchema, type AuthProfileDefinition, type NativeTransport, type AdapterManifest, type AdapterRegistrySnapshot } from '@tokedex/provider-configuration/schemas';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
import { installTrustedAdapters, resolveAuthProfile } from './trusted-adapters.js';
import { OPENAI_COMPATIBLE_HOSTS, type OpenAiCompatibleHost } from '@tokedex/openai-compatible';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from './trusted-composition.js';

// A fixture authority for two OpenAI-compatible hosts, compiled and admitted
// through the real trusted composition. It carries its own adapter manifests
// and upstream declarations for fixture models. Projections and routing keep
// their installed production pins.

interface Host {
  readonly providerId: string;
  readonly implementationId: string;
  readonly origin: string;
  readonly credential: string;
  readonly modelId: string;
  readonly upstreamModelId: string;
  readonly slots?: Record<string, TenantSlot>;
  readonly slotResolverRefs?: Record<string, SlotReference>;
  readonly authProfile?: AuthProfileDefinition;
  readonly nativeTransport?: NativeTransport;
  readonly modelPathSegments?: readonly string[];
  readonly wireModelId?: string;
}

const XAI: Host = {
  providerId: 'xai', implementationId: 'xai.openai-compatible', origin: 'https://api.x.ai', credential: 'XAI_API_KEY',
  modelId: 'fixture-grok', upstreamModelId: 'fixture-grok-upstream',
};
const FIREWORKS: Host = {
  providerId: 'fireworks', implementationId: 'fireworks.openai-compatible', origin: 'https://api.fireworks.ai/inference', credential: 'FIREWORKS_API_KEY',
  modelId: 'fixture-glm', upstreamModelId: 'accounts/fireworks/models/fixture-glm',
};

const BEHAVIORS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.chat.image-input.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.function-roundtrip.v1', parameterBindings: [] },
];

const endpointId = (host: Host) => `${host.providerId}-chat-completions--${host.modelId}`;

// These hosts speak the reviewed OpenAI Chat Completions wire contract.
function manifest(host: Host): AdapterManifest {
  const reviewed = ADAPTER_REGISTRY_SNAPSHOT.manifests.find((candidate) => candidate.adapterId === 'openai.chat-completions');
  const [operation] = reviewed?.operations ?? [];
  assert.ok(operation !== undefined);
  return {
    schemaVersion: 'adapter-manifest.v1', adapterId: `${host.providerId}.chat-completions`, adapterVersion: '1.0.0',
    trustedImplementationId: host.implementationId,
    operations: [{ ...operation, authProfileId: `${host.providerId}.bearer`, behaviorCeiling: BEHAVIORS }],
  };
}

function adapterRegistry(hosts: readonly Host[]): AdapterRegistrySnapshot {
  return AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: 'fixture-openai-compatible-v1' },
    manifests: hosts.map(manifest),
  }));
}

function compiled(hosts: readonly Host[], adapters: AdapterRegistrySnapshot, accounts = ['default']) {
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-openai-compatible-source', { hosts: hosts.map((host) => host.providerId) }),
      selectorDigest: contentDigest('fixture-openai-compatible-selector', { hosts: hosts.map((host) => host.providerId) }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: hosts.map((host) => ({ providerId: host.providerId, displayName: host.providerId })),
    providerApis: hosts.map((host) => ({
      providerApiId: `${host.providerId}-chat-completions`, providerId: host.providerId, displayName: `${host.providerId} Chat Completions`,
      origin: host.origin, adapterManifestRef: { adapterId: `${host.providerId}.chat-completions`, adapterVersion: '1.0.0' },
      ...(host.slots === undefined ? {} : { slots: host.slots }),
      ...(host.authProfile === undefined ? {} : { authProfiles: { [`${host.providerId}.bearer`]: host.authProfile } }),
      ...(host.nativeTransport === undefined ? {} : { nativeTransport: host.nativeTransport }),
    })),
    models: hosts.map((host) => ({ modelId: host.modelId, displayName: host.modelId })),
    endpoints: hosts.map((host) => ({
      endpointId: endpointId(host), providerApiId: `${host.providerId}-chat-completions`, modelId: host.modelId, upstreamModelId: host.upstreamModelId,
      ...(host.modelPathSegments === undefined ? {} : { modelPathSegments: [...host.modelPathSegments] }),
      routes: [{ operationId: 'chat.completions', nativeOperationId: 'openai.chat-completions.create', behaviorBindings: BEHAVIORS, degradationIds: [] }],
    })),
  });
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const,
    revisionInputs: { authorityRevision: 'fixture-openai-compatible-v1' },
    tenantId: 'production',
    providerTenants: hosts.flatMap((host) => accounts.map((account) => ({
      providerTenantId: `${host.providerId}-${account}`, providerId: host.providerId,
      credentialResolverRef: { kind: 'environment' as const, reference: account === 'default' ? host.credential : `${host.credential}_${account.toUpperCase()}` }, enabledEndpointIds: [endpointId(host)],
      ...(host.slotResolverRefs === undefined ? {} : { slotResolverRefs: Object.fromEntries(Object.entries(host.slotResolverRefs).map(([name, ref]) => [name, { ...ref, reference: `${ref.reference}_${account.toUpperCase()}` }])) }),
      ...(host.wireModelId === undefined ? {} : { modelOverrides: { [host.modelId]: host.wireModelId } }),
    }))),
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-strict', mode: 'strict' as const }],
    deployments: hosts.flatMap((host) => accounts.map((account) => ({
      deploymentId: `${endpointId(host)}--${account}`, endpointId: endpointId(host), providerTenantId: `${host.providerId}-${account}`,
      operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'openai.chat-completions.conversation', continuationPolicyId: 'canonical-history' }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: BEHAVIORS }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }))),
    deploymentGroups: hosts.flatMap((host) => accounts.map((account) => ({
      groupId: `${host.modelId}-chat${account === 'default' ? '' : `-${account}`}`, clientDialectId: 'openai.chat-completions', publicModelId: `${host.modelId}${account === 'default' ? '' : `-${account}`}`,
      projectionContractRef: { projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: [`${endpointId(host)}--${account}`], operationId: 'chat.completions',
      behaviorSelections: BEHAVIORS,
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: 1,
        withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
      },
    }))),
  });
  const { revision: _revision, contentDigest: _contentDigest, ...behavior } = BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT;
  const behaviorRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...behavior, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), behavior.parameterDomains),
  });
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const inputs = {
    catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
    projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
  };
  return { authority, inputs, compiled: compileProviderConfiguration(inputs) };
}

interface Call { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, unknown> }

function engine(hosts: readonly Host[], respond: (call: Call) => Response): { readonly engine: CompiledEngine; readonly calls: Call[] } {
  const adapters = adapterRegistry(hosts);
  const calls: Call[] = [];
  const fixture = compiled(hosts, adapters);
  return {
    calls,
    engine: createEngine({
      mode: 'compiled',
      compiled: {
        input: fixture.compiled,
        composition: {
          adapters: installTrustedAdapters(adapters, fixture.compiled.deployments),
          projections: createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
          behaviors: fixture.authority,
          validator: { validate: (input) => validateCompiledProviderConfiguration(input, fixture.authority) },
        },
        ports: {
          authentication: testStaticAuthentication(({ deployment }) => () => `${deployment.credentialResolverRef.reference.toLowerCase()}-value`),
          continuationStore: createInMemoryContinuationLeaseStore(),
          fetchImpl: async (input, init) => {
            const call = {
              url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
              headers: init?.headers as Record<string, string>,
              body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            };
            calls.push(call);
            return respond(call);
          },
        },
      },
    }),
  };
}

const address = (host: Host) => ({
  tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: host.modelId,
});

function completion(model: string): Response {
  return new Response(JSON.stringify({
    id: 'chatcmpl-host', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello!', reasoning_content: 'Greet them.' } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function stream(model: string): Response {
  const chunks = [
    { id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Greet them.' }, finish_reason: null }] },
    { id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: 'Hello!' }, finish_reason: null }] },
    { id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } },
  ];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('a compiled Chat Group on each OpenAI-compatible host reaches its reviewed origin through the trusted client', async () => {
  const { engine: compiledEngine, calls } = engine([XAI, FIREWORKS], (call) => completion(String(call.body['model'])));
  for (const [host, url] of [
    [XAI, 'https://api.x.ai/v1/chat/completions'],
    [FIREWORKS, 'https://api.fireworks.ai/inference/v1/chat/completions'],
  ] as const) {
    calls.length = 0;
    const result = await compiledEngine.respond(address(host), { model: host.modelId, input: 'Hi' }, { ownerKey: 'owner' });
    assert.equal(calls.length, 1, host.providerId);
    assert.equal(calls[0]?.url, url);
    assert.equal(new Headers(calls[0]?.headers).get('authorization'), `Bearer ${host.credential.toLowerCase()}-value`);
    assert.equal(calls[0]?.body['model'], host.upstreamModelId);
    const output = result.responses[0]?.output ?? [];
    assert.deepEqual(output.map((item) => item.type), ['reasoning', 'message'], host.providerId);
    assert.equal(result.responses[0]?.provider, host.providerId);
  }
});

test('a compiled public image request reaches the trusted compatible client with its selected binding', async () => {
  const { engine: compiledEngine, calls } = engine([XAI], (call) => completion(String(call.body['model'])));
  await compiledEngine.respond(address(XAI), {
    model: XAI.modelId,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }],
  }, { ownerKey: 'owner' });
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0]?.body), /https:\/\/example.invalid\/pixel.png/u);
});

test('a compiled Chat Group on an OpenAI-compatible host streams through the trusted client', async () => {
  const { engine: compiledEngine, calls } = engine([FIREWORKS], (call) => stream(String(call.body['model'])));
  const events: ModelStreamEvent[] = [];
  for await (const event of compiledEngine.stream(address(FIREWORKS), { model: FIREWORKS.modelId, input: 'Hi', stream: true }, { ownerKey: 'owner' })) events.push(event);
  assert.equal(calls[0]?.url, 'https://api.fireworks.ai/inference/v1/chat/completions');
  assert.deepEqual(calls[0]?.body['stream_options'], { include_usage: true });
  const kinds = events.map(({ event }) => event.type);
  assert.ok(kinds.includes('response.reasoning_text.delta') && kinds.includes('response.output_text.delta'), kinds.join(','));
  const completed = events.find(({ event }) => event.type === 'response.completed')?.event;
  assert.equal(completed?.type === 'response.completed' ? completed.response.usage?.totalTokens : undefined, 5);
});

test('an OpenAI-compatible deployment outside its reviewed binding is refused before any credential or request', () => {
  const outsideBinding = /does not match its trusted ProviderAPI, origin, tenant, or credential binding/u;
  for (const [label, host, refusal] of [
    ['an unreviewed origin', { ...XAI, origin: 'https://api.x.ai.example.test' }, outsideBinding],
    ['the Fireworks origin without its inference path', { ...FIREWORKS, origin: 'https://api.fireworks.ai' }, outsideBinding],
    ['another provider credential', { ...XAI, credential: 'OPENAI_API_KEY' }, outsideBinding],
    ['another host’s implementation', { ...XAI, implementationId: FIREWORKS.implementationId }, /crosses Provider and trusted implementation/u],
    ['an implementation no code installs', { ...XAI, implementationId: 'synthetic.openai-compatible' }, /selects an unknown trusted implementation/u],
  ] as const) {
    let resolved = false;
    assert.throws(() => {
      const adapters = adapterRegistry([host]);
      const fixture = compiled([host], adapters);
      createEngine({
        mode: 'compiled',
        compiled: {
          input: fixture.compiled,
          composition: {
            adapters: installTrustedAdapters(adapters, fixture.compiled.deployments),
            projections: createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT),
            routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
            behaviors: fixture.authority,
            validator: { validate: (input) => validateCompiledProviderConfiguration(input, fixture.authority) },
          },
          ports: {
            authentication: testStaticAuthentication(() => { resolved = true; return () => 'unreachable'; }),
            continuationStore: createInMemoryContinuationLeaseStore(),
            fetchImpl: async () => { throw new Error('no request may leave an unadmitted binding'); },
          },
        },
      });
    }, (error: unknown) => {
      const messages: string[] = [];
      for (let cause = error; cause instanceof Error; cause = cause.cause) messages.push(cause.message);
      return refusal.test(messages.join('\n')) || assert.fail(`${label}: ${messages.join(' <- ')}`);
    }, label);
    assert.equal(resolved, false, label);
  }
});

test('the installed direct registry still admits only its pinned reviewed bytes', () => {
  assert.throws(() => createTrustedDirectAdapterRegistry(adapterRegistry([XAI, FIREWORKS])), /not the reviewed direct registry/u);
  const installed = createTrustedDirectAdapterRegistry(ADAPTER_REGISTRY_SNAPSHOT);
  assert.deepEqual(
    installed.get('xai.responses')?.manifests.map((sealed) => [sealed.adapterId, sealed.operations.map((operation) => [operation.providerDialectId, operation.authProfileId])]),
    [['xai.responses', [['openai.responses', 'xai.bearer']]]],
  );
  for (const host of [XAI, FIREWORKS]) {
    const implementation = installed.get(host.implementationId);
    assert.ok(implementation !== undefined, host.implementationId);
    assert.deepEqual(
      implementation.manifests.map((sealed) => [sealed.adapterId, sealed.operations.map((operation) => operation.authProfileId)]),
      [[`${host.providerId}.chat-completions`, [`${host.providerId}.bearer`]]],
    );
  }
});

test('the trusted compatible factory cannot borrow another operation image binding', () => {
  const adapters = adapterRegistry([XAI]);
  const plan = compiled([XAI], adapters).compiled;
  const deployment = plan.deployments[0]!;
  const implementation = installTrustedAdapters(adapters, plan.deployments).get(XAI.implementationId);
  assert.ok(implementation);
  for (const [operationId, bindingId, expected] of [
    ['chat.completions', 'behavior.chat.image-input.v1', true],
    ['chat.completions', 'behavior.responses.image-input.v1', false],
    ['responses', 'behavior.chat.image-input.v1', false],
  ] as const) {
    const provider = implementation.createProvider({
      deployment,
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      operation: { ...deployment.operations[0]!, operationId, effectiveBehaviorBindings: [{ behaviorContractId: bindingId, parameterBindings: [] }] },
      capabilityIds: plan.behaviorContractDefinitions.filter((definition) => definition.behaviorContractId === bindingId && definition.semanticOperationId === operationId).map((definition) => definition.capabilityId),
      requestGuard: implementation.resolveRequestGuard(deployment.operations[0]!, []),
      parameterDomains: plan.parameterDomainDefinitions,
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'synthetic-key'),
    });
    assert.equal(provider.capabilities.has('vision'), expected);
  }
});

test('the trusted OpenAI-compatible factory forwards keepRaw to its client', async () => {
  const adapters = adapterRegistry([XAI]);
  const plan = compiled([XAI], adapters).compiled;
  const deployment = plan.deployments[0]!;
  const implementation = installTrustedAdapters(adapters, plan.deployments).get(XAI.implementationId);
  assert.ok(implementation);
  for (const keepRaw of [true, false, undefined]) {
    const provider = implementation.createProvider({
      deployment,
      endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
      operation: deployment.operations[0]!,
      capabilityIds: [],
      requestGuard: implementation.resolveRequestGuard(deployment.operations[0]!, []),
      parameterDomains: plan.parameterDomainDefinitions,
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'synthetic-key'),
      fetchImpl: async () => completion(XAI.upstreamModelId),
      ...(keepRaw === undefined ? {} : { keepRaw }),
    });
    const response = await provider.chat({ model: XAI.upstreamModelId, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    if (keepRaw === true) assert.equal(JSON.stringify(response.raw).includes('chatcmpl-host'), true, `keepRaw=${String(keepRaw)}`);
    else assert.equal(response.raw, undefined, `keepRaw=${String(keepRaw)}`);
  }
});

const SLOT_HOST: Host = {
  ...XAI, origin: 'https://{resource}.fixture.invalid/projects/{project}',
  modelId: 'fixture-tenant-slots', upstreamModelId: 'fixture-tenant-upstream',
  slots: {
    resource: { kind: 'host-label', pattern: '^account-[a-z]+$' },
    project: { kind: 'path-segment', pattern: '^project-[a-z]+$' },
    workspace: { kind: 'header', headerName: 'x-fixture-workspace', pattern: '^workspace-[a-z]+$' },
  },
  slotResolverRefs: {
    resource: { kind: 'environment', reference: 'FIXTURE_RESOURCE' },
    project: { kind: 'environment', reference: 'FIXTURE_PROJECT' },
    workspace: { kind: 'environment', reference: 'FIXTURE_WORKSPACE' },
  },
};

function slotFixture(host = SLOT_HOST, accounts = ['east', 'west']) {
  const adapters = adapterRegistry([host]);
  const fixture = compiled([host], adapters, accounts);
  const installed = installTrustedAdapters(adapters, fixture.compiled.deployments);
  const composition = {
    adapters: installed, behaviors: fixture.authority,
    projections: createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
    validator: { validate: (input: unknown) => validateCompiledProviderConfiguration(input, fixture.authority) },
  };
  const bindings = compileCatalogueAdapterBindings(fixture.compiled, installed, composition.validator, fixture.authority);
  return { ...fixture, composition, bindings };
}

/**
 * A health tracker that records the id each picked key's health on its
 * deployment is kept under, for a host whose one key is pooled.
 */
function keyRoutes() {
  const tracker = createHealthTracker();
  const routes: string[] = [];
  const health: HealthTracker = { ...tracker, attemptKey: (pick) => { routes.push(pick.route); return tracker.attemptKey(pick); } };
  return { health, routes, close: () => tracker.close() };
}
const pooledKey = (onList: (reference: string) => void = () => {}) =>
  testCandidateAuthentication(({ deployment }) => { onList(deployment.credentialResolverRef.reference); return { pooled: true, keys: [{ candidateId: 'k1' }] }; });

const slotValues: Record<string, string> = Object.fromEntries(['east', 'west'].flatMap((account) => [
  [`FIXTURE_RESOURCE_${account.toUpperCase()}`, `account-${account}`],
  [`FIXTURE_PROJECT_${account.toUpperCase()}`, `project-${account}`],
  [`FIXTURE_WORKSPACE_${account.toUpperCase()}`, `workspace-${account}`],
]));

test('reviewed tenant slots reach trusted egress with independent account credentials and immutable endpoints', async () => {
  const fixture = slotFixture();
  const before = JSON.stringify(fixture.compiled);
  const calls: Call[] = [];
  const credentials: string[] = [];
  const values = { ...slotValues };
  for (const binding of fixture.bindings) {
    const account = binding.deployment.providerTenantId.split('-').at(-1)!;
    const route = createCompiledRoute(binding, {
      operationId: 'chat.completions',
      slotResolver: { resolve: (_identity, reference) => values[reference.reference] },
      authentication: testStaticAuthentication(({ deployment }) => () => {
        credentials.push(deployment.credentialResolverRef.reference);
        return `fixture-key-${account}`;
      }),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return completion(SLOT_HOST.upstreamModelId);
      },
    });
    values[`FIXTURE_RESOURCE_${account.toUpperCase()}`] = 'changed-after-admission';
    await route.provider.chat({ model: route.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    const call = calls.at(-1)!;
    assert.equal(call.url, `https://account-${account}.fixture.invalid/projects/project-${account}/v1/chat/completions`);
    assert.equal(call.headers['x-fixture-workspace'], `workspace-${account}`);
    assert.equal(new Headers(call.headers).get('authorization'), `Bearer fixture-key-${account}`);
    assert.equal(call.body['model'], SLOT_HOST.upstreamModelId);
  }
  assert.deepEqual(credentials, ['XAI_API_KEY_EAST', 'XAI_API_KEY_WEST']);
  assert.equal(JSON.stringify(fixture.compiled), before);
  assert.ok(!before.includes('account-east') && !before.includes('workspace-west'));
});

// Each account-scoped host row compiles as written and reaches the origin its slots resolve to.
const ROW_SLOT_VALUES: Readonly<Record<string, string>> = { account: '0123456789abcdef0123456789abcdef', resource: 'fixture-resource', instance: 'fixture-workspace', region: 'us-west-2' };

test('each account-scoped OpenAI-compatible host row compiles as written and reaches its resolved origin', async () => {
  // A signing row is compiled with its own profile in the Bedrock Mantle test below.
  const rows = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).filter((row) => row.slots !== undefined && row.authProfile === undefined);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const host: Host = {
      providerId: row.providerId, implementationId: `${row.providerId}.openai-compatible`, origin: row.origin, credential: row.credential,
      modelId: `fixture-${row.providerId}`, upstreamModelId: `fixture-${row.providerId}-upstream`,
      slots: { ...row.slots! }, slotResolverRefs: { ...row.slotResolverRefs! },
    };
    const fixture = slotFixture(host, ['east']);
    const values = Object.fromEntries(Object.entries(row.slotResolverRefs!).map(([name, ref]) => [`${ref.reference}_EAST`, ROW_SLOT_VALUES[name]!]));
    const calls: Call[] = [];
    const [binding] = fixture.bindings;
    assert.ok(binding !== undefined, row.providerId);
    const route = createCompiledRoute(binding, {
      operationId: 'chat.completions',
      slotResolver: { resolve: (_identity, reference) => values[reference.reference] },
      authentication: testStaticAuthentication(() => () => 'fixture-key'),
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return completion(host.upstreamModelId);
      },
    });
    await route.provider.chat({ model: route.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    const resolved = row.origin.replace(/\{([a-z][a-z0-9-]*)\}/gu, (_, name: string) => ROW_SLOT_VALUES[name]!);
    assert.equal(calls[0]?.url, `${resolved}${row.pathPrefix}/chat/completions`, row.providerId);
    assert.equal(new Headers(calls[0]?.headers).get('authorization'), 'Bearer fixture-key', row.providerId);
    assert.equal(calls[0]?.body['model'], host.upstreamModelId, row.providerId);
  }
});

// The Bedrock Mantle row, compiled with the SigV4 profile its row declares, signs each request for the slot's region.
function mantleHost(authProfile: AuthProfileDefinition): Host {
  const row = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((candidate) => candidate.authProfile !== undefined)!;
  return {
    providerId: row.providerId, implementationId: `${row.providerId}.openai-compatible`, origin: row.origin, credential: row.credential,
    modelId: 'fixture-mantle', upstreamModelId: 'fixture-mantle-upstream', slots: { ...row.slots! }, slotResolverRefs: { ...row.slotResolverRefs! }, authProfile,
  };
}

test('the Bedrock Mantle row signs its Chat request with SigV4 for the resolved region, and only with its own profile', async () => {
  const row = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((candidate) => candidate.authProfile !== undefined)!;
  assert.equal(row.providerId, 'amazon-bedrock');
  const host = mantleHost({ ...row.authProfile! });
  const fixture = slotFixture(host, ['east']);
  const [binding] = fixture.bindings;
  assert.ok(binding !== undefined);
  const env: Record<string, string> = {
    AWS_BEDROCK_REGION_EAST: 'eu-west-3', AWS_BEDROCK_SECRET_ACCESS_KEY_EAST: 'fixture-secret-value', AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  };
  const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const calls: Call[] = [];
  const route = createCompiledRoute(binding, {
    operationId: 'chat.completions',
    slotResolver: { resolve: (_identity, reference) => env[reference.reference] },
    authentication: { isReady: () => true, resolve: (identity, operation) => registry.authorizer(resolveAuthProfile(operation),
      { tenantId: identity.tenantId, providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
      { candidateId: 'fixture', read: () => env[identity.deployment.credentialResolverRef.reference]!, readCompanion: (name) => env[name] }) },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
      return body['stream'] === true ? stream(host.upstreamModelId) : completion(host.upstreamModelId);
    },
  });
  await route.provider.chat({ model: route.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
  // Streamed through the same signed route: the body that carries `stream` is the body that was signed.
  const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: route.provider.profile!.id, fidelity: 'native' as const, degradations: [] } };
  let streamed = '';
  for await (const { event } of route.provider.streamEvents!({ model: route.model, input: 'Hi' }, context)) {
    if (event.type === 'response.output_text.delta') streamed += event.delta;
  }
  assert.equal(streamed, 'Hello!');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.body['stream'], true);
  assert.notEqual(new Headers(calls[1]?.headers).get('authorization'), new Headers(calls[0]?.headers).get('authorization'), 'each body is signed on its own');
  assert.equal(calls[0]?.url, 'https://bedrock-mantle.eu-west-3.api.aws/v1/chat/completions');
  const headers = new Headers(calls[0]?.headers);
  assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock-mantle\/aws4_request, SignedHeaders=[a-z0-9;-]*host;x-amz-date, Signature=[0-9a-f]{64}$/u);
  assert.equal(headers.get('x-amz-date'), '20260102T030405Z');
  assert.ok(!JSON.stringify(calls).includes('fixture-secret-value'), 'the secret key is never sent');

  // A catalogue that binds the row to a bearer or another signing profile is refused, so its secret is never a bearer key.
  for (const profile of [{ type: 'bearer', header: 'authorization' }, { ...row.authProfile!, service: 'bedrock' }] as AuthProfileDefinition[]) {
    assert.throws(() => slotFixture(mantleHost(profile), ['east']), /does not match its trusted ProviderAPI/u, JSON.stringify(profile));
  }
});

test('the Bedrock Mantle row sends a Bedrock API key as a bearer token without the key pair, signs with the key pair when both are set, and refuses with neither', async () => {
  const row = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((candidate) => candidate.authProfile !== undefined)!;
  assert.equal(row.authProfile?.type === 'aws-sigv4' ? row.authProfile.bearerTokenReference : undefined, 'AWS_BEDROCK_API_KEY');
  const [binding] = slotFixture(mantleHost({ ...row.authProfile! }), ['east']).bindings;
  assert.ok(binding !== undefined);
  const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  // Invented values only.
  const send = async (env: Record<string, string>) => {
    const calls: Call[] = [];
    const route = createCompiledRoute(binding, {
      operationId: 'chat.completions',
      slotResolver: { resolve: (_identity, reference) => env[reference.reference] },
      authentication: { isReady: () => true, resolve: (identity, operation) => registry.authorizer(resolveAuthProfile(operation),
        { tenantId: identity.tenantId, providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
        { candidateId: 'fixture', read: () => env[identity.deployment.credentialResolverRef.reference]!, readCompanion: (name) => env[name] }) },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return completion(binding.deployment.modelId);
      },
    });
    const outcome = await route.provider.chat({ model: route.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal })
      .then(() => 'sent', (error: unknown) => error);
    return { calls, outcome };
  };
  const region = { AWS_BEDROCK_REGION_EAST: 'eu-west-3' };
  const bearer = await send({ ...region, AWS_BEDROCK_API_KEY: 'fixture-bedrock-api-key' });
  assert.equal(bearer.outcome, 'sent');
  assert.equal(bearer.calls[0]?.url, 'https://bedrock-mantle.eu-west-3.api.aws/v1/chat/completions');
  const headers = new Headers(bearer.calls[0]?.headers);
  assert.equal(headers.get('authorization'), 'Bearer fixture-bedrock-api-key');
  assert.deepEqual([...headers.keys()].filter((name) => name.startsWith('x-amz-')), []);
  const both = await send({ ...region, AWS_BEDROCK_API_KEY: 'fixture-bedrock-api-key', AWS_BEDROCK_SECRET_ACCESS_KEY_EAST: 'fixture-secret-value', AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE' });
  assert.match(new Headers(both.calls[0]?.headers).get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock-mantle\/aws4_request, /u);
  assert.ok(!JSON.stringify(both.calls).includes('fixture-bedrock-api-key'), 'the API key is not sent beside a signature');
  const neither = await send(region);
  assert.ok(neither.outcome instanceof Error, String(neither.outcome));
  assert.equal(neither.calls.length, 0, 'nothing is sent without a credential');
});

test('missing and invalid tenant slots fail before credential resolution or fetch, including broad-pattern injection', () => {
  const cases: [string, string | undefined][] = [
    ['resource', undefined], ['resource', ''], ['resource', 'account-east.evil.invalid'],
    ['resource', 'https://evil.invalid'], ['resource', 'a@evil'], ['resource', 'a:443'],
    ['resource', 'a/b'], ['resource', 'a\\b'], ['resource', 'a%2e'], ['resource', 'accoun\u212a-east'],
    ['resource', 'a'.repeat(64)], ['resource', '-east'], ['resource', 'account-east\n'],
    ['project', '..'], ['project', '%2e%2e'], ['project', 'a/b'], ['project', 'a?x=1'],
    ['project', 'a#x'], ['project', 'a\\b'], ['workspace', 'x\r\nAuthorization: value'],
    ['workspace', 'x\u0000y'], ['workspace', ' x'], ['workspace', 'x\u007f'],
  ];
  for (const broad of [false, true]) {
    const host = broad ? { ...SLOT_HOST, slots: Object.fromEntries(Object.entries(SLOT_HOST.slots!).map(([name, slot]) => [name, { ...slot, pattern: '^.*$' }])) } : SLOT_HOST;
    const fixture = slotFixture(host, ['east']);
    for (const [slot, value] of cases) {
      let reads = 0;
      let fetches = 0;
      assert.throws(() => createCompiledRoute(fixture.bindings[0]!, {
        operationId: 'chat.completions',
        slotResolver: { resolve: (_identity, reference) => reference.reference === `FIXTURE_${slot.toUpperCase()}_EAST` ? value : slotValues[reference.reference] },
        authentication: testStaticAuthentication(() => { reads++; return () => { reads++; return 'fixture-key'; }; }),
        fetchImpl: async () => { fetches++; return completion('fixture'); },
      }), (error: unknown) => {
        assert.match((error as Error).message, /^Invalid tenant endpoint slot/u);
        return true;
      }, `${slot}/${String(value)}/broad=${String(broad)}`);
      assert.deepEqual({ reads, fetches }, { reads: 0, fetches: 0 });
    }
  }
});

test('a structurally safe value outside the reviewed pattern is refused', () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  let credentials = 0;
  assert.throws(() => createCompiledRoute(fixture.bindings[0]!, {
    operationId: 'chat.completions',
    slotResolver: { resolve: (_identity, reference) => reference.reference === 'FIXTURE_RESOURCE_EAST' ? 'unreviewed' : slotValues[reference.reference] },
    authentication: testStaticAuthentication(() => { credentials++; return () => 'fixture-key'; }),
  }), /Invalid tenant endpoint slot/);
  assert.equal(credentials, 0);
});

test('tenant header echoes are scrubbed from HTTP errors and buffered and streaming audit capture', async () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  const echoed = slotValues['FIXTURE_WORKSPACE_EAST']!;
  for (const mode of ['error', 'buffered', 'stream'] as const) {
    const route = createCompiledRoute(fixture.bindings[0]!, {
      operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
      authentication: testStaticAuthentication(),
      fetchImpl: async () => {
        if (mode === 'error') return Response.json({ error: { message: `unavailable ${echoed}` } }, { status: 500 });
        const body = await completion(SLOT_HOST.upstreamModelId).json() as Record<string, unknown>;
        if (mode === 'buffered') return Response.json({ ...body, service_note: echoed });
        const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: SLOT_HOST.upstreamModelId, service_note: echoed,
          choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const raw: unknown[] = [];
    const context = { signal: new AbortController().signal,
      fidelity: { policy: 'strict' as const, providerProfileId: route.provider.profile!.id, fidelity: 'native' as const, degradations: [] },
      captureRaw: (value: unknown) => raw.push(value), captureRawEvent: (value: unknown) => raw.push(value),
    };
    if (mode === 'error') await assert.rejects(() => route.provider.invoke!({ model: route.model, input: 'Hi' }, context), (error: unknown) => {
      assert.ok(!(error as Error).message.includes(echoed));
      assert.ok(!JSON.stringify(error).includes(echoed));
      return true;
    });
    else if (mode === 'buffered') await route.provider.invoke!({ model: route.model, input: 'Hi' }, context);
    else for await (const _event of route.provider.streamEvents!({ model: route.model, input: 'Hi' }, context)) void _event;
    assert.ok(!JSON.stringify(raw).includes(echoed));
    if (mode !== 'error') assert.ok(JSON.stringify(raw).includes('[redacted]'));
  }
});

test('slot readiness removes only the unconfigured account without reading its credential', async () => {
  const fixture = slotFixture();
  const reads: string[] = [];
  const ports: CompiledEnginePorts = {
    continuationStore: createInMemoryContinuationLeaseStore(),
    slotResolver: { resolve: (_identity, reference) => reference.reference.endsWith('_EAST') ? undefined : slotValues[reference.reference] },
    authentication: { isReady: ({ deployment }) => { reads.push(deployment.providerTenantId); return true; },
      resolve: () => { assert.fail('readiness must not resolve authorization'); } },
  };
  const engine = createEngine({ mode: 'compiled', compiled: { input: fixture.compiled, composition: fixture.composition, ports } });
  assert.deepEqual(engine.listed().map((group) => group.group.publicModelId), ['fixture-tenant-slots-west']);
  assert.deepEqual(reads, ['xai-west']);
  await assert.rejects(() => engine.respond({ ...address(SLOT_HOST), publicModelId: 'fixture-tenant-slots-east' }, { model: 'fixture-tenant-slots-east', input: 'Hi' }, { ownerKey: 'owner' }), /endpoint configuration/);
});

test('a resealed template or pattern cannot exceed the installed catalogue identity', () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  for (const edit of [
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.providerApiOrigin = 'https://{resource}.other.invalid/projects/{project}'; },
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.slots!['resource']!.pattern = '^.*$'; },
    (deployment: typeof fixture.compiled.deployments[number]) => { delete deployment.slotResolverRefs!['project']; },
  ]) {
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
    edit(body.deployments[0]!);
    const changed = sealArtifact(body.schemaVersion, body);
    assert.throws(() => compileCatalogueAdapterBindings(changed, fixture.composition.adapters, fixture.composition.validator, fixture.authority));
  }
});

test('one compiled account cannot bind conflicting slot references across deployments', () => {
  const fixture = slotFixture();
  const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
  const [east, west] = body.deployments;
  west!.providerTenantId = east!.providerTenantId;
  west!.credentialResolverRef = east!.credentialResolverRef;
  assert.throws(() => compileCatalogueAdapterBindings(sealArtifact(body.schemaVersion, body), fixture.composition.adapters, fixture.composition.validator, fixture.authority), /compiled provider configuration is invalid/);
});

test('tenant compilation and compiled validation refuse a slot that names its credential', () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  const { revision: _revision, contentDigest: _digest, ...tenant } = structuredClone(fixture.inputs.tenantConfiguration);
  const account = tenant.providerTenants[0]!;
  account.slotResolverRefs!['resource'] = { ...account.credentialResolverRef };
  assert.throws(() => compileProviderConfiguration({ ...fixture.inputs,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant),
  }), /Tenant slots must not read credential references/);
  const { revision: _compiledRevision, contentDigest: _compiledDigest, ...compiled } = structuredClone(fixture.compiled);
  const deployment = compiled.deployments[0]!;
  deployment.slotResolverRefs!['resource'] = { kind: 'environment', reference: deployment.credentialResolverRef.reference };
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact(compiled.schemaVersion, compiled), fixture.authority));
  const unused = structuredClone(fixture.inputs.tenantConfiguration.providerTenants[0]!);
  unused.providerTenantId = 'xai-unused';
  unused.credentialResolverRef = { kind: 'environment', reference: 'FIXTURE_UNUSED_KEY' };
  tenant.providerTenants.push(unused);
  account.slotResolverRefs!['resource'] = { ...unused.credentialResolverRef };
  assert.throws(() => compileProviderConfiguration({ ...fixture.inputs,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant),
  }), /Tenant slots must not read credential references/, 'even an account without a deployment retains credential custody');
});

test('installed templates cannot downgrade to literals or mix endpoint definitions, and provider credential aliases stay owned', () => {
  for (const kind of ['downgrade', 'mixed', 'alias', 'reserved', 'reserved-tokedex'] as const) {
    const fixture = slotFixture(SLOT_HOST, kind === 'mixed' ? ['east', 'west'] : ['east']);
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
    const deployment = body.deployments[0]!;
    if (kind === 'alias') deployment.credentialResolverRef.reference = 'GOOGLE_AI_API_KEY';
    else if (kind === 'reserved') deployment.credentialResolverRef.reference = 'AA_ROUTER_MASTER_KEY';
    else if (kind === 'reserved-tokedex') deployment.credentialResolverRef.reference = 'TOKEDEX_MASTER_KEY';
    else {
      delete deployment.slots;
      delete deployment.slotResolverRefs;
      deployment.providerApiOrigin = XAI.origin;
    }
    let reads = 0;
    let fetches = 0;
    assert.throws(() => createEngine({ mode: 'compiled', compiled: {
      input: sealArtifact(body.schemaVersion, body), composition: fixture.composition,
      ports: { continuationStore: createInMemoryContinuationLeaseStore(),
        authentication: testStaticAuthentication(() => { reads++; return () => { reads++; return 'fixture-key'; }; }, () => { reads++; return true; }),
        fetchImpl: async () => { fetches++; return completion('fixture'); },
      },
    } }), kind);
    assert.deepEqual({ reads, fetches }, { reads: 0, fetches: 0 });
  }
});

test('slot and reference map ordering preserves canonical admission and shared health', async () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  const { health, routes, close } = keyRoutes();
  const engine = createEngine({ mode: 'compiled', compiled: { input: fixture.compiled, composition: fixture.composition, ports: {
    health, continuationStore: createInMemoryContinuationLeaseStore(),
    slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
    authentication: pooledKey(),
    fetchImpl: async () => completion(SLOT_HOST.upstreamModelId),
  } } });
  const call = () => engine.respond({ ...address(SLOT_HOST), publicModelId: `${SLOT_HOST.modelId}-east` }, { model: SLOT_HOST.modelId, input: 'Hi' }, { ownerKey: 'owner' });
  try {
    await call();
    for (const key of ['slots', 'slotResolverRefs'] as const) {
      const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
      const deployment = body.deployments[0]!;
      Object.assign(deployment, { [key]: Object.fromEntries(Object.entries(deployment[key]!).reverse()) });
      const reordered = sealArtifact(body.schemaVersion, body);
      assert.equal(reordered.contentDigest, fixture.compiled.contentDigest);
      assert.equal(reordered.revision, fixture.compiled.revision);
      engine.replace(reordered);
      await call();
    }
    assert.equal(routes.length, 3);
    assert.equal(new Set(routes).size, 1, 'every call keeps the key\'s health under one id');
  } finally { close(); }
});

test('tenant accounts do not share failure health or credential bindings', async () => {
  const fixture = slotFixture();
  const { health, routes, close } = keyRoutes();
  const credentials: string[] = [];
  const engine = createEngine({ mode: 'compiled', compiled: { input: fixture.compiled, composition: fixture.composition, ports: {
    health, continuationStore: createInMemoryContinuationLeaseStore(),
    slotResolver: { resolve: (_identity, reference) => slotValues[reference.reference] },
    authentication: pooledKey((reference) => { credentials.push(reference); }),
    fetchImpl: async (url) => String(url).includes('account-east') ? Response.json({ error: { message: 'offline unavailable' } }, { status: 503 }) : completion(SLOT_HOST.upstreamModelId),
  } } });
  try {
    for (const account of ['east', 'west']) {
      const call = () => engine.respond({ ...address(SLOT_HOST), publicModelId: `${SLOT_HOST.modelId}-${account}` }, { model: SLOT_HOST.modelId, input: 'Hi' }, { ownerKey: 'owner' });
      if (account === 'east') await assert.rejects(call); else await call();
    }
    assert.deepEqual([...new Set(credentials)], ['XAI_API_KEY_EAST', 'XAI_API_KEY_WEST']);
    assert.equal(routes.length, 2);
    assert.equal(new Set(routes).size, 2, 'each account keeps its key\'s health under its own id');
    assert.ok(routes[0]!.includes('xai-east') && routes[1]!.includes('xai-west'));
    assert.ok(!JSON.stringify(routes).includes('account-east'), 'no resolved slot value is part of a health id');
  } finally { close(); }
});

test('health survives a publication with identical slot references but not a reference-only upstream move', async () => {
  const fixture = slotFixture(SLOT_HOST, ['east']);
  const { health, routes, close } = keyRoutes();
  const urls: string[] = [];
  const engine = createEngine({ mode: 'compiled', compiled: { input: fixture.compiled, composition: fixture.composition, ports: {
    health, continuationStore: createInMemoryContinuationLeaseStore(),
    slotResolver: { resolve: (_identity, reference) => slotValues[reference.reference] },
    authentication: pooledKey(),
    fetchImpl: async (url) => { urls.push(String(url)); return completion(SLOT_HOST.upstreamModelId); },
  } } });
  const call = () => engine.respond({ ...address(SLOT_HOST), publicModelId: `${SLOT_HOST.modelId}-east` }, { model: SLOT_HOST.modelId, input: 'Hi' }, { ownerKey: 'owner' });
  try {
    await call();
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
    body.deploymentGroups[0]!.discovery = { listed: false };
    engine.replace(sealArtifact(body.schemaVersion, body));
    await call();
    assert.equal(new Set(routes).size, 1, 'same refs retain health across an unrelated publication');
    body.deployments[0]!.slotResolverRefs!['resource'] = { kind: 'environment', reference: 'FIXTURE_RESOURCE_WEST' };
    engine.replace(sealArtifact(body.schemaVersion, body));
    await call();
    assert.deepEqual([routes.length, new Set(routes).size], [3, 2], 'changing only a slot reference starts independent health');
    assert.equal(urls.filter((url) => url.includes('account-east.fixture.invalid')).length, 2);
    assert.equal(urls.filter((url) => url.includes('account-west.fixture.invalid')).length, 1);
  } finally { close(); }
});

const NATIVE_HOST: Host = {
  ...SLOT_HOST, providerId: 'fixture-native', implementationId: 'fixture.native', credential: 'FIXTURE_NATIVE_KEY',
  authProfile: { type: 'api-key', header: 'x-fixture-key' },
  nativeTransport: { basePath: '/native/v1', requestPath: '/models/{model}/chat/completions', streamPath: '/models/{model}/chat/completions?stream=true' },
  modelPathSegments: ['publishers', 'fixture/model #'], wireModelId: 'tenant-wire-model',
};

for (const source of ['segments', 'override', 'upstream'] as const) for (const streaming of [false, true]) {
  test(`effective native model path validation: ${source}/${streaming ? 'stream' : 'buffered'}`, async () => {
    for (const value of ['.', '..', 'safe-model', 'safe/model', '%2e']) {
      const { modelPathSegments: _segments, wireModelId: _override, ...base } = NATIVE_HOST;
      const host: Host = { ...base,
        nativeTransport: { basePath: '/native/v1', requestPath: streaming ? '/invoke' : '/models/{model}/invoke', streamPath: streaming ? '/models/{model}/invoke' : '/invoke' },
        ...(source === 'segments' ? { modelPathSegments: ['publisher', value] }
          : source === 'override' ? { wireModelId: value } : { upstreamModelId: value }),
      };
      const counts = { resolve: 0, authorize: 0, read: 0, fetch: 0 };
      const invalid = value === '.' || value === '..';
      // Authored explicit segments already refuse at compilation. Effective
      // override/upstream fallbacks must refuse at the admitted route boundary.
      if (invalid && source === 'segments') {
        assert.throws(() => slotFixture(host, ['east']));
        assert.deepEqual(counts, { resolve: 0, authorize: 0, read: 0, fetch: 0 });
        continue;
      }
      const fixture = slotFixture(host, ['east']);
      const create = () => createCompiledRoute(fixture.bindings[0]!, {
        operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
        authentication: { isReady: () => true, resolve: (_identity, operation) => {
          counts.resolve++;
          const authorize = createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => { counts.read++; return 'synthetic-key'; } });
          return (request, context) => { counts.authorize++; return authorize(request, context); };
        } },
        fetchImpl: async (url, init) => {
          counts.fetch++;
          assert.equal(String(url), new Request(String(url)).url, 'authorized URL is the actual transport URL');
          assert.equal(String(url), `https://account-east.fixture.invalid/projects/project-east/native/v1/models/${source === 'segments' ? 'publisher/' : ''}${encodeURIComponent(value)}/invoke`);
          const model = (JSON.parse(String(init?.body)) as { model: string }).model;
          return streaming ? stream(model) : completion(model);
        },
      });
      if (invalid) {
        assert.throws(create, /model path/i);
        assert.deepEqual(counts, { resolve: 0, authorize: 0, read: 0, fetch: 0 });
      } else {
        const route = create();
        const request = { model: route.model, input: 'Hi' };
        const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: route.provider.profile!.id, fidelity: 'native' as const, degradations: [] } };
        if (streaming) for await (const _event of route.provider.streamEvents!(request, context)) void _event;
        else await route.provider.invoke!(request, context);
        assert.deepEqual(counts, { resolve: 1, authorize: 1, read: 1, fetch: 1 });
      }
    }
  });
}

test('body-only model identifiers do not acquire path restrictions', async () => {
  const { modelPathSegments: _segments, ...base } = NATIVE_HOST;
  for (const value of ['.', '..']) for (const explicit of [false, true]) {
    const fixture = slotFixture({ ...base, wireModelId: value,
      nativeTransport: { basePath: '/native/v1', requestPath: explicit ? '/models/{model}/invoke' : '/invoke' },
      ...(explicit ? { modelPathSegments: ['safe-model'] } : {}),
    }, ['east']);
    const route = createCompiledRoute(fixture.bindings[0]!, {
      operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
      authentication: testStaticAuthentication(() => () => 'synthetic-key'),
      fetchImpl: async (_url, init) => { assert.equal((JSON.parse(String(init?.body)) as { model: string }).model, value); return completion(value); },
    });
    await route.provider.invoke!({ model: route.model, input: 'Hi' }, { signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: route.provider.profile!.id, fidelity: 'native', degradations: [] } });
  }
});

test('installed native static profiles authorize the exact final bytes and keep canonical model identity', async () => {
  for (const profile of [{ type: 'bearer', header: 'authorization' }, { type: 'api-key', header: 'x-fixture-key' }] as const) {
    const fixture = slotFixture({ ...NATIVE_HOST, authProfile: profile }, ['east']);
    let credentialReads = 0;
    const observed: FinalProviderRequest[] = [];
    let outgoing: FinalProviderRequest | undefined;
    const route = createCompiledRoute(fixture.bindings[0]!, {
      operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
      authentication: {
        isReady: () => true,
        resolve: (_identity, operation) => {
          const authorize = createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => { credentialReads++; return 'synthetic-native-secret'; } });
          return (request, context) => { observed.push(request); return authorize(request, context); };
        },
      },
      fetchImpl: async (url, init) => {
        outgoing = { url: String(url), method: String(init?.method), headers: init?.headers as Record<string, string>, body: String(init?.body) };
        return JSON.parse(outgoing.body).stream ? stream(route.model) : completion(route.model);
      },
    });
    assert.equal(credentialReads, 0);
    assert.equal(route.model, 'tenant-wire-model');
    assert.equal(fixture.compiled.deployments[0]!.upstreamModelId, NATIVE_HOST.upstreamModelId);
    assert.equal(fixture.compiled.deployments[0]!.modelId, NATIVE_HOST.modelId);
    const invoke = { model: route.model, input: 'Hi' };
    const context = { signal: new AbortController().signal,
      fidelity: { policy: 'strict' as const, providerProfileId: route.provider.profile!.id, fidelity: 'native' as const, degradations: [] },
    };
    await route.provider.invoke!(invoke, context);
    assert.equal(observed[0]?.url, 'https://account-east.fixture.invalid/projects/project-east/native/v1/models/publishers/fixture%2Fmodel%20%23/chat/completions');
    assert.equal(observed[0]?.method, 'POST');
    assert.equal(observed[0]?.body, outgoing?.body);
    assert.equal(JSON.parse(outgoing!.body).model, 'tenant-wire-model');
    assert.deepEqual(outgoing?.headers, { ...observed[0]?.headers, [profile.header]: profile.type === 'bearer' ? 'Bearer synthetic-native-secret' : 'synthetic-native-secret' });
    assert.ok(Object.isFrozen(observed[0]) && Object.isFrozen(observed[0]?.headers));
    for await (const _event of route.provider.streamEvents!(invoke, context)) void _event;
    assert.equal(observed[1]?.url, `${observed[0]?.url}?stream=true`);
    assert.equal(observed[1]?.body, outgoing?.body);
    assert.equal(credentialReads, 2);
    const { wireModelId: _override, ...defaultHost } = NATIVE_HOST;
    const defaultFixture = slotFixture(defaultHost, ['east']);
    assert.ok(!Object.hasOwn(defaultFixture.compiled.deployments[0]!, 'wireModelId'));
    assert.deepEqual(defaultFixture.compiled.deploymentGroups[0]!.capabilities, fixture.compiled.deploymentGroups[0]!.capabilities);
  }
});

test('native auth and paths cannot be changed by resealing tenant authority', () => {
  const fixture = slotFixture(NATIVE_HOST, ['east']);
  for (const edit of [
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.nativeTransport!.basePath = '/unreviewed'; },
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.modelPathSegments = ['unreviewed']; },
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.operations[0]!.authProfile = { type: 'api-key', header: 'x-other-key' }; },
    (deployment: typeof fixture.compiled.deployments[number]) => { deployment.operations[0]!.authProfileId = 'fixture.uninstalled'; },
  ]) {
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
    edit(body.deployments[0]!);
    assert.throws(() => compileCatalogueAdapterBindings(sealArtifact(body.schemaVersion, body), fixture.composition.adapters, fixture.composition.validator, fixture.authority));
  }
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogue } = structuredClone(fixture.inputs.catalogue);
  catalogue.models.push({ modelId: `${NATIVE_HOST.modelId}-not-enabled`, displayName: 'Synthetic disabled model' });
  for (const modelId of ['unknown-canonical-model', `${NATIVE_HOST.modelId}-not-enabled`]) {
    const { revision: _revision, contentDigest: _digest, ...tenant } = structuredClone(fixture.inputs.tenantConfiguration);
    tenant.providerTenants[0]!.modelOverrides = { [modelId]: 'synthetic-wire' };
    assert.throws(() => compileProviderConfiguration({ ...fixture.inputs, catalogue: sealArtifact('catalogue.v1', catalogue), tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant) }), /enabled canonical model/u);
  }
  for (const path of ['//other.invalid/chat', '/%2e%2e/chat', '/a/../chat', '/{unknown}', '/{model}/{model}', '/chat?model={model}', '/prefix{model}', '/chat#fragment', '/chat\\evil']) {
    assert.equal(NativeTransportSchema.safeParse({ basePath: '', requestPath: path }).success, false, path);
  }
});

test('invalid native endpoint slots never resolve authentication or send a request', () => {
  const fixture = slotFixture(NATIVE_HOST, ['east']);
  for (const value of [undefined, 'account-east.evil.invalid']) {
    const counts = { resolve: 0, authorize: 0, credential: 0, fetch: 0 };
    assert.throws(() => createCompiledRoute(fixture.bindings[0]!, {
      operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => ref.reference === 'FIXTURE_RESOURCE_EAST' ? value : slotValues[ref.reference] },
      authentication: { isReady: () => true, resolve: () => {
        counts.resolve++;
        const authorize = createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(NATIVE_HOST.authProfile!, { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => { counts.credential++; return 'synthetic-key'; } });
        return (request, context) => { counts.authorize++; return authorize(request, context); };
      } },
      fetchImpl: async () => { counts.fetch++; return completion('unused'); },
    }), /Invalid tenant endpoint slot "resource"/u);
    assert.deepEqual(counts, { resolve: 0, authorize: 0, credential: 0, fetch: 0 });
  }
});

test('native authorization errors are redacted configuration failures with no transport', async () => {
  const fixture = slotFixture(NATIVE_HOST, ['east']);
  let fetches = 0;
  const route = createCompiledRoute(fixture.bindings[0]!, {
    operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
    authentication: { isReady: () => true, resolve: () => async () => { throw new Error('synthetic-private-material'); } },
    fetchImpl: async () => { fetches++; return completion('unused'); },
  });
  await assert.rejects(() => route.provider.invoke!({ model: route.model, input: 'Hi' }, {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: route.provider.profile!.id, fidelity: 'native', degradations: [] },
  }), (error: unknown) => {
    assert.equal((error as { data: { kind: string } }).data.kind, 'Configuration');
    assert.ok(!JSON.stringify(error).includes('synthetic-private-material'));
    assert.equal((error as Error).cause, undefined);
    return true;
  });
  assert.equal(fetches, 0);
});

test('overlapping native requests retain only their own rotating credential and captured slot values', async () => {
  const fixture = slotFixture(NATIVE_HOST, ['east']);
  let key = 'synthetic-first-secret';
  let release!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let calls = 0;
  const route = createCompiledRoute(fixture.bindings[0]!, {
    operationId: 'chat.completions', slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
    authentication: testStaticAuthentication(() => () => key),
    fetchImpl: async (_url, init) => {
      const transmitted = new Headers(init?.headers).get('x-fixture-key')!;
      if (++calls === 1) { entered(); await barrier; }
      return Response.json({ ...await completion(route.model).json(),
        service_note: `${transmitted} account-east project-east workspace-east`,
        other_request: transmitted === 'synthetic-first-secret' ? 'synthetic-second-secret' : 'synthetic-first-secret',
      });
    },
  });
  const captures: unknown[][] = [[], []];
  const invoke = (index: number) => route.provider.invoke!({ model: route.model, input: 'Hi' }, {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: route.provider.profile!.id, fidelity: 'native', degradations: [] },
    captureRaw: (raw) => captures[index]!.push(raw),
  });
  const first = invoke(0);
  await started;
  key = 'synthetic-second-secret';
  try { await invoke(1); } finally { release(); }
  await first;
  for (const [index, own, other] of [[0, 'first', 'second'], [1, 'second', 'first']] as const) {
    const raw = JSON.stringify(captures[index]);
    assert.ok(!raw.includes(`synthetic-${own}-secret`));
    assert.ok(raw.includes(`synthetic-${other}-secret`), 'unrelated requests do not accumulate secrets in a shared registry');
    for (const value of ['account-east', 'project-east', 'workspace-east']) assert.ok(!raw.includes(value), value);
  }
});

test('a wire model override starts independent health without changing capability identity', async () => {
  const fixture = slotFixture(NATIVE_HOST, ['east']);
  const { health, routes, close } = keyRoutes();
  const engine = createEngine({ mode: 'compiled', compiled: { input: fixture.compiled, composition: fixture.composition, ports: {
    continuationStore: createInMemoryContinuationLeaseStore(), health,
    slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] }, authentication: pooledKey(),
    fetchImpl: async (_url, init) => completion((JSON.parse(String(init?.body)) as { model: string }).model),
  } } });
  const call = () => engine.respond({ ...address(NATIVE_HOST), publicModelId: `${NATIVE_HOST.modelId}-east` }, { model: NATIVE_HOST.modelId, input: 'Hi' }, { ownerKey: 'owner' });
  try {
    await call();
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(fixture.compiled);
    body.deployments[0]!.wireModelId = 'synthetic-other-wire-model';
    engine.replace(sealArtifact(body.schemaVersion, body));
    await call();
    assert.deepEqual([routes.length, new Set(routes).size], [2, 2]);
    assert.equal(body.deployments[0]!.upstreamModelId, NATIVE_HOST.upstreamModelId);
  } finally { close(); }
});

test('compiled legacy audit blobs scrub request authorization and captured slot values', async () => {
  for (const host of [SLOT_HOST, NATIVE_HOST]) {
    const fixture = slotFixture(host, ['east']);
    const route = createCompiledRoute(fixture.bindings[0]!, {
      operationId: 'chat.completions', keepRaw: true,
      slotResolver: { resolve: (_identity, ref) => slotValues[ref.reference] },
      authentication: testStaticAuthentication(),
      fetchImpl: async () => Response.json({ ...await completion(host.upstreamModelId).json(), id: 'fixture-key account-east project-east workspace-east' }),
    });
    const response = await route.provider.chat({ model: route.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    assert.ok(response.raw !== undefined);
    for (const value of ['fixture-key', 'account-east', 'project-east', 'workspace-east']) assert.ok(!JSON.stringify(response.raw).includes(value), value);
    assert.match(JSON.stringify(response.raw), /redacted/u);
    assert.ok(response.text.length > 0, 'ordinary decoded output remains intact');
  }
});
