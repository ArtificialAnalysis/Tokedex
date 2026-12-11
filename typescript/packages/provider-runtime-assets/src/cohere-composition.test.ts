import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities} from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest, type ModelStreamEvent } from '@tokedex/core/ir';
import { createEngine, createHealthTracker, compileCatalogueAdapterBindings, createCompiledRoute, type CompiledEngine, type CompiledEnginePorts } from '@tokedex/engine';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { testStaticAuthentication } from '../../engine/src/catalogue/compiled-authentication.fixtures.js';

import { AdapterRegistrySnapshotSchema, type AdapterManifest, type AdapterRegistrySnapshot } from '@tokedex/provider-configuration/schemas';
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
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from './trusted-composition.js';

// An invented authority serving one fixture model on Cohere's v2 Chat API,
// compiled and admitted through the real trusted composition. Cohere has no
// catalogue row yet, so the adapter manifest and upstream declarations are
// the fixture's own. Projections and routing keep their installed pins. Its
// one deployment serves a Chat Group and a Responses Group, and its policy
// approves the Responses callers' namespace flattening and prompt-cache drop
// by default, as the generated Cohere template does.

const MODEL = 'fixture-cohere-model';
const UPSTREAM = 'fixture-command-upstream';
const ENDPOINT = `cohere-chat--${MODEL}`;
// Streaming selects the reviewed Chat streaming contract that the installed
// openai-chat projection admits; Cohere's own contract is AA Router's to review.
const BEHAVIORS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.chat.image-input.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.cohere.chat.function-roundtrip.v1', parameterBindings: [] },
];

const RESPONSES_DROPS: AdapterManifest['operations'][number]['degradationRules'] = [
  {
    degradationId: 'flatten-tool-namespace', operationId: 'chat.completions', when: { semanticFeatureId: 'operational.tool-namespace', canonicalPath: '$.tools' },
    action: 'approximate', semanticClass: 'operational', resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.cohere.tool_namespace_flattened' },
  },
  {
    degradationId: 'drop-prompt-cache-hint', operationId: 'chat.completions', when: { semanticFeatureId: 'advisory.prompt-cache-hint', canonicalPath: '$.promptCache' },
    action: 'omit', semanticClass: 'advisory', resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.cohere.prompt_cache_hint_omitted' },
  },
];
const RESPONSES_DROP_IDS = RESPONSES_DROPS.map((rule) => rule.degradationId);

function manifest(implementationId = 'cohere.direct'): AdapterManifest {
  return {
    schemaVersion: 'adapter-manifest.v1', adapterId: 'cohere.chat', adapterVersion: '1.0.0', trustedImplementationId: implementationId,
    operations: [{
      operationId: 'chat.completions', providerDialectId: 'cohere.chat', nativeOperationIds: ['cohere.chat.create'], authProfileId: 'cohere.bearer',
      requestContractId: 'cohere.chat.request.v1', responseContractId: 'cohere.chat.response.v1', streamContractId: 'cohere.chat.stream.v1',
      replayContractId: 'cohere.chat.replay.v1', errorContractId: 'cohere.chat.error.v1',
      continuationDomainIds: ['cohere.chat.conversation'], continuationPolicyIds: ['canonical-history'], behaviorCeiling: BEHAVIORS,
      degradationRules: RESPONSES_DROPS, reportCarriers: [{ clientDialectId: 'openai.responses', reportCarrierId: 'fidelity-report-header', contractVersion: 'degradation-report.v1' }],
    }],
  } as AdapterManifest;
}

function adapterRegistry(implementationId?: string): AdapterRegistrySnapshot {
  return AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const, revisionInputs: { authorityRevision: 'fixture-cohere-v1' }, manifests: [manifest(implementationId)],
  }));
}

interface Binding { readonly origin: string; readonly credential: string; readonly providerTenantId: string }
const COHERE: Binding = { origin: 'https://api.cohere.com', credential: 'COHERE_API_KEY', providerTenantId: 'cohere-default' };

const ROUTING = {
  routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: 1,
  withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
};

function compiled(adapters: AdapterRegistrySnapshot, binding: Binding = COHERE) {
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-cohere-source', { model: MODEL }), selectorDigest: contentDigest('fixture-cohere-selector', { model: MODEL }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: [{ providerId: 'cohere', displayName: 'Cohere' }],
    providerApis: [{ providerApiId: 'cohere-chat', providerId: 'cohere', displayName: 'Cohere Chat', origin: binding.origin, adapterManifestRef: { adapterId: 'cohere.chat', adapterVersion: '1.0.0' } }],
    models: [{ modelId: MODEL, displayName: MODEL }],
    endpoints: [{ endpointId: ENDPOINT, providerApiId: 'cohere-chat', modelId: MODEL, upstreamModelId: UPSTREAM, routes: [{ operationId: 'chat.completions', nativeOperationId: 'cohere.chat.create', behaviorBindings: BEHAVIORS, degradationIds: RESPONSES_DROP_IDS }] }],
  });
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const, revisionInputs: { authorityRevision: 'fixture-cohere-v1' }, tenantId: 'production',
    providerTenants: [{ providerTenantId: binding.providerTenantId, providerId: 'cohere', credentialResolverRef: { kind: 'environment' as const, reference: binding.credential }, enabledEndpointIds: [ENDPOINT] }],
    fidelityPolicies: [{
      policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-cohere', mode: 'best_effort' as const, defaultMode: 'best_effort' as const,
      operationApprovals: [{ operationId: 'chat.completions', clientDialectId: 'openai.responses', reportCarrierId: 'fidelity-report-header', approvedDegradationIds: RESPONSES_DROP_IDS }],
    }],
    deployments: [{
      deploymentId: `${ENDPOINT}--default`, endpointId: ENDPOINT, providerTenantId: binding.providerTenantId, operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-cohere',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'cohere.chat.conversation', continuationPolicyId: 'canonical-history' }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: BEHAVIORS }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }],
    deploymentGroups: [
      {
        groupId: `${MODEL}-chat`, clientDialectId: 'openai.chat-completions', publicModelId: MODEL,
        projectionContractRef: { projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0' },
        enabled: true, discovery: { listed: true }, deploymentIds: [`${ENDPOINT}--default`], operationId: 'chat.completions', behaviorSelections: BEHAVIORS, routing: ROUTING,
      },
      {
        groupId: `${MODEL}-responses`, clientDialectId: 'openai.responses', publicModelId: MODEL,
        projectionContractRef: { projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0' },
        enabled: true, discovery: { listed: true }, deploymentIds: [`${ENDPOINT}--default`], operationId: 'responses', targetOperationId: 'chat.completions',
        behaviorSelections: BEHAVIORS, routing: ROUTING,
      },
    ],
  });
  const { revision: _revision, contentDigest: _contentDigest, ...behavior } = BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT;
  const behaviorRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', { ...behavior, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), behavior.parameterDomains) });
  // The validator reads the fixture's own manifest, whose degradation rules the policy approves.
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry, { adapterRegistry: adapters });
  const inputs = {
    catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
    projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
  };
  return { authority, inputs, compiled: compileProviderConfiguration(inputs) };
}

interface Call { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, unknown> }

function engine(respond: (call: Call) => Response, binding?: Binding, implementationId?: string): { readonly engine: CompiledEngine; readonly calls: Call[] } {
  const adapters = adapterRegistry(implementationId);
  const calls: Call[] = [];
  const fixture = compiled(adapters, binding);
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
            const call = { url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
            calls.push(call);
            return respond(call);
          },
        },
      },
    }),
  };
}

const ADDRESS = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: MODEL };
const OWNER = { ownerKey: 'owner' };

const buffered = () => new Response(JSON.stringify({
  id: 'fixture-chat-1', finish_reason: 'COMPLETE',
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Greet them.' }, { type: 'text', text: 'Hello!' }] },
  usage: { tokens: { input_tokens: 2, output_tokens: 3 } },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const streamed = () => new Response([
  { type: 'message-start', id: 'fixture-chat-2', delta: { message: { role: 'assistant' } } },
  { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
  { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hello!' } } } },
  { type: 'content-end', index: 0 },
  { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 2, output_tokens: 3 } } } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

test('a compiled Chat Group on Cohere reaches /v2/chat through the trusted Cohere client', async () => {
  const { engine: compiledEngine, calls } = engine(buffered);
  const result = await compiledEngine.respond(ADDRESS, { model: MODEL, input: 'Hi' }, OWNER);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.cohere.com/v2/chat');
  assert.equal(new Headers(calls[0]?.headers).get('authorization'), 'Bearer cohere_api_key-value');
  assert.equal(calls[0]?.body['model'], UPSTREAM);
  assert.deepEqual(result.responses[0]?.output.map((item) => item.type), ['reasoning', 'message']);
  assert.equal(result.responses[0]?.provider, 'cohere');
});

test('a compiled Chat Group on Cohere streams through the trusted Cohere client', async () => {
  const { engine: compiledEngine, calls } = engine(streamed);
  const events: ModelStreamEvent[] = [];
  for await (const event of compiledEngine.stream(ADDRESS, { model: MODEL, input: 'Hi', stream: true }, OWNER)) events.push(event);
  assert.equal(calls[0]?.body['stream'], true);
  const completed = events.find(({ event }) => event.type === 'response.completed')?.event;
  assert.equal(completed?.type === 'response.completed' ? completed.response.usage?.totalTokens : undefined, 5);
});

test('a Cohere deployment outside its reviewed binding is refused before any request', () => {
  for (const [label, binding] of [
    ['an unreviewed origin', { ...COHERE, origin: 'https://api.cohere.example.test' }],
    ['another provider credential', { ...COHERE, credential: 'OPENAI_API_KEY' }],
    ['another account', { ...COHERE, providerTenantId: 'cohere-other' }],
  ] as const) {
    let called = false;
    assert.throws(() => engine(() => { called = true; return buffered(); }, binding), /trusted|binding/u, label);
    assert.equal(called, false, label);
  }
});

test('a compiled Cohere request carrying another provider\'s raw tool options is refused before any request', async () => {
  const { engine: compiledEngine, calls } = engine(buffered);
  const raw = { tools: [{ type: 'function', function: { name: 'injected', parameters: { type: 'object' } } }], tool_choice: 'REQUIRED' };
  for (const providerOptions of [{ other: { openai: raw } }, { other: { cohere: raw } }]) {
    await assert.rejects(compiledEngine.respond(ADDRESS, { model: MODEL, input: 'Hi', providerOptions }, OWNER), JSON.stringify(Object.keys(providerOptions.other)));
  }
  assert.equal(calls.length, 0);
});

const RESPONSES_ADDRESS = { ...ADDRESS, clientDialectId: 'openai.responses' };

test('a Responses caller naming no policy has its prompt-cache hint dropped on Cohere, reported with Cohere\'s code', async () => {
  // Grok Build and Kimi Code send a cache key and no fidelity policy.
  const { engine: compiledEngine, calls } = engine(buffered);
  const result = await compiledEngine.respond(RESPONSES_ADDRESS, { model: MODEL, input: 'Hi', promptCache: { key: 'fixture-session' } }, OWNER);
  assert.deepEqual(calls.map((call) => call.body), [{ model: UPSTREAM, messages: [{ role: 'user', content: 'Hi' }] }]);
  assert.equal(result.fidelity?.policy, 'best_effort');
  assert.deepEqual(result.fidelity?.degradations.map(({ code, path, action }) => ({ code, path, action })),
    [{ code: 'provider.degradation.cohere.prompt_cache_hint_omitted', path: '$.promptCache', action: 'omit' }]);
  // Strict still refuses it, before any request.
  await assert.rejects(compiledEngine.respond(RESPONSES_ADDRESS, { model: MODEL, input: 'Hi', promptCache: { key: 'fixture-session' }, fidelity: 'strict' }, OWNER), /promptCache/u);
  assert.equal(calls.length, 1);
});

test('a best-effort Responses caller\'s tool namespace is flattened to prefixed functions on Cohere, reported with Cohere\'s code', async () => {
  // Codex sends best effort and groups tools in a namespace.
  const { engine: compiledEngine, calls } = engine(buffered);
  const namespace = { type: 'namespace', config: { name: 'fixture_tools', description: 'Fixture tools', tools: [
    { type: 'function', name: 'lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
    { type: 'function', name: 'search', description: 'Search the fixture index', parameters: { type: 'object' } },
  ] } } as const;
  const request = { model: MODEL, input: 'Hi', tools: [namespace] } as unknown as CanonicalResponseRequest;
  const result = await compiledEngine.respond(RESPONSES_ADDRESS, { ...request, fidelity: 'best_effort' }, OWNER);
  assert.deepEqual(calls[0]?.body['tools'], [
    { type: 'function', function: { name: 'fixture_tools__lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
    { type: 'function', function: { name: 'fixture_tools__search', description: 'Search the fixture index', parameters: { type: 'object' } } },
  ]);
  assert.deepEqual(result.fidelity?.degradations.map(({ code, path, action }) => ({ code, path, action })),
    [{ code: 'provider.degradation.cohere.tool_namespace_flattened', path: '$.tools', action: 'approximate' }]);
  // Strict refuses the namespace, before any request.
  await assert.rejects(compiledEngine.respond(RESPONSES_ADDRESS, { ...request, fidelity: 'strict' }, OWNER));
  assert.equal(calls.length, 1);
});
