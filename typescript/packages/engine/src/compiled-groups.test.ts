import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { encodePublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { declareFixtureUpstreams, registerFixtureBehaviorAuthority, fixtureChatControlApplicability } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { fixtureCapabilityAuthority } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileFixture } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { TEST_CANDIDATE_HEADER, testCandidateAuthentication, testCandidateSecret, testStaticAuthentication, type TestCredentialLog, type TestCredentialPool } from './compiled-authentication.fixtures.js';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createCompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';

import {
  indexModelMetadata,
  type StrategyTree,
  type TrustedModelMetadata,
  CatalogueArtifactSchema,
  type CatalogueArtifact,
  CHAT_REASONING_OUTPUT,
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  sealArtifact,
  TenantConfigurationSchema,
  type AdapterRegistrySnapshot,
  type BehaviorContractRegistrySnapshot,
  type CompiledProviderConfiguration,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
  type TenantConfiguration,
  type UpstreamCapabilityAuthority,
} from '@tokedex/provider-configuration';
import { defineProvider as defineCoreProvider, extractRouterErrorData, NetworkError, ProviderError, RouterError, upstreamErrorBody, type CanonicalRequestContext, type ChatRequest, type ChatResponse, type ProviderClient } from '@tokedex/core';
import {
  CanonicalValidationError,
  createInMemoryContinuationLeaseStore,
  FidelityError,
  RequestBoundsError,
  REQUEST_CONTROL_MAX_ITEMS,
  REQUEST_LIST_TOTAL_MAX_ITEMS,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type ModelStreamEvent,
  type ContinuationLeaseLookup,
  type ContinuationLeaseStore,
  type InputItem,
  type BinarySource,
} from '@tokedex/core/ir';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
} from '../../provider-configuration/src/provider-configuration.fixtures.js';
import {
  CompiledGroupConfiguration,
  CompiledGroupEngine,
} from './compiled-group-engine.js';
import { NativeFallbackCustodyCeilingError, NativeWitnessCapacityError } from './fallback/native-fallback-witness.js';
import {
  isCompiledGroupError,
  CompiledFidelityRefusal,
  CompiledGroupError,
  CompiledModelUnavailableError,
  CompiledInputModalityRefusal,
  CompiledProviderExcludedError,
  CompiledProviderConfinementError,
  CompiledProviderNotServedError,
  CompiledTargetPermissionError,
} from './groups/compiled-group-errors.js';
import type {
  CompileCompiledGroupsOptions,
} from './loading/group-loading.js';
import {
  admittedFidelityPolicy,
  FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID,
  THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID,
} from './admission/behaviour-admission.js';
import {
  nativeReplayStateTypes,
} from './admission/replay-state.js';
import {
  CompiledPublicGroup,
  type CompiledPublicTarget,
} from './groups/approved-groups.js';
import type { CompiledDocumentLimits, CompiledEnginePorts } from './host/engine-ports.js';
import { ROTATE_CURSOR_LIMIT } from './credentials/credential-candidates.js';
import type { CompiledProjectedStreamEvent, CompiledExecutionContext, CompiledPublicAddress } from './host/execution-context.js';
import type { CompiledServingReceipt } from './contracts/receipts.js';
import { emulatesStopSequences } from './admission/stop-emulation.js';
import { RESPONSES_HOSTS } from '@tokedex/provider-configuration/responses-hosts';
import * as enginePublic from './index.js';
import { precomputeCompiledGroups, restoreBuildValidatedCompiledGroups } from './internal/build-validated-groups.js';
import { compiledGroupPublicMessage, compiledInputModalityMessage, compiledRequestRefusalMessage, NATIVE_WITNESS_TOO_LARGE_REFUSAL } from './serving/compiled-public-reasons.js';
import { createInMemoryResponseContinuationStore } from './continuation/response-store.js';
import { MAX_BUFFERED_STREAM_BYTES } from './continuation/response-store-limits.js';
import { canonicalResponseHistory, canonicalResponseHistoryRecord, continuationRoot } from './serving/continuation.js';
import { decodeCompiledAnthropicRequest, encodeCompiledAnthropicResponse } from '@tokedex/codecs/anthropic';
import { issueNativeRequestPreservationMarker } from '@tokedex/core/internal/native-request-preservation';
import { decodeChatSdkRequest, decodeRequest as decodeChatRequest, encodeChatSdkResponse, encodeResponse as encodeChatResponse, withChatPublicIngress } from '@tokedex/codecs/openai-chat';
import { CompiledBindingError } from './bindings/binding-error.js';
import {
  assertInstalledOperationTuple,
  type CompiledAuthenticationResolver,
  type CompiledBindingIdentity,
  type CompiledProviderFactoryInput,
  type TrustedAdapterRegistry,
} from './bindings/compiled-bindings.js';
import { createHealthTracker, type HealthTracker, type KeyAttempt, type KeyPick } from './credentials/health/tracker.js';
import { KEY_COOLDOWN_POLICY } from './credentials/health/key-cooldown-policy.js';
import { CoolingRefusals, isKeyCoolingRefusal } from './credentials/health/key-cooling-refusal.js';
import { parseServingSelection } from './contracts/serving-selection.js';
import { testFallbackFixture, compileFallbackFixture, twoMemberFallbackFixture, fallbackModelId, FALLBACK_NAMED_ID, FALLBACK_DEFAULT_ID, FALLBACK_GROUP_ID, FALLBACK_ENDPOINT_DOMAIN, FALLBACK_CEILING_DOMAIN } from '../../provider-configuration/src/provider-managed-fallback.fixtures.js';
import { testArtifact, testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { buildModelGroupStrategyRegistry } from '../../provider-runtime-assets/src/trusted-registries.js';
import { imageFixtureAuthority, selectCompiledFixture } from './compiled-configuration.fixtures.js';
import { syntheticModelMetadata, price } from '../../provider-configuration/src/model-group-coverage.fixtures.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { selectGroup, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';
import { CLASSIFIED_CHAT_CONTROLS, CLASSIFIED_RESPONSES_CONTROLS } from '@tokedex/provider-configuration/behavior-coverage';
import { CHAT_CONTROL_REQUIREMENTS } from './contracts/request-behavior.js';
import { publicErrorFor } from './serving/public-error-mapping.js';
import type { ProviderContinuationLease } from '@tokedex/core/ir';
import type { MessagesNativeBlock } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

function catalogueReceipt(value: CompiledServingReceipt | undefined) {
  assert.ok(value && value.kind !== 'provider-managed');
  return value;
}

// Routing and the independent custody stores must see the same day. Keep real timers for I/O.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 2) }); });
afterAll(() => { vi.useRealTimers(); });

const ADDRESS = {
  tenantId: 'tenant-test', clientDialectId: 'test.chat', publicModelId: 'synthetic-fourth',
} as const;

function behaviorBindings(includeStreaming = true, reasoningEffortDomain?: string, includeTools = false) {
  return [
    { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
    ...(includeStreaming ? [{ behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] }] : []),
    ...(reasoningEffortDomain === undefined ? [] : [{
      behaviorContractId: 'behavior.chat.reasoning.v1',
      parameterBindings: [{ parameterId: 'reasoning.effort', parameterDomainId: reasoningEffortDomain }],
    }]),
    ...(includeTools ? [{ behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] }] : []),
  ];
}

function syntheticTenant(groupIncludesStreaming = true, reasoningEffortDomain?: string, includeTools = false): TenantConfiguration {
  return TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const,
    revisionInputs: { authorityRevision: 'compiled-group-test-v1' },
    tenantId: ADDRESS.tenantId,
    providerTenants: [{
      providerTenantId: 'synthetic-one-test', providerId: 'synthetic-one',
      credentialResolverRef: { kind: 'environment', reference: 'SYNTHETIC_ONE_API_KEY' },
      enabledEndpointIds: ['synthetic-one-endpoint'],
    }],
    fidelityPolicies: [{
      policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'strict',
    }],
    deployments: [{
      deploymentId: 'synthetic-one-test-deployment', endpointId: 'synthetic-one-endpoint',
      providerTenantId: 'synthetic-one-test', operationIds: ['chat.completions'],
      fidelityPolicyId: 'synthetic-strict', continuationPolicies: [{
        operationId: 'chat.completions', continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay',
      }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(true, reasoningEffortDomain, includeTools) }],
      limits: { maxNativeAttempts: 1 }, enabled: true,
    }],
    deploymentGroups: [{
      groupId: 'synthetic-fourth-chat', clientDialectId: ADDRESS.clientDialectId, publicModelId: ADDRESS.publicModelId,
      projectionContractRef: { projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: ['synthetic-one-test-deployment'],
      operationId: 'chat.completions', behaviorSelections: behaviorBindings(groupIncludesStreaming, reasoningEffortDomain, includeTools),
      routing: {
        routingStrategyRef: { routingStrategyId: 'synthetic-fourth-routing', routingStrategyVersion: '1.0.0' },
        maxTotalNativeAttempts: 1, withinGroupRetryableFailureClasses: ['timeout', 'provider-unavailable'], fallbackRules: [],
      },
    }],
  }));
}

function syntheticCatalogue(reasoningEffortDomain?: string, includeTools = false) {
  const source = fixtureCatalogue();
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
  return sealArtifact('catalogue.v1', {
    ...unsealed,
    endpoints: source.endpoints.map((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint'
      ? { ...endpoint, routes: [{ ...endpoint.routes[0]!, behaviorBindings: behaviorBindings(true, reasoningEffortDomain, includeTools) }] }
      : endpoint),
  });
}

function projectionRegistry(reasoningEffortDomain?: string, includeTools = false): ProjectionContractRegistrySnapshot {
  return ProjectionContractRegistrySnapshotSchema.parse(sealArtifact('projection-contract-registry-snapshot.v1', {
    schemaVersion: 'projection-contract-registry-snapshot.v1',
    revisionInputs: { authorityRevision: 'compiled-group-projection-test-v1' },
    contracts: [{
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0',
      clientDialectId: ADDRESS.clientDialectId,
      semanticOperationId: 'chat.completions', nativeProtocolId: 'test.chat', nativeOperationId: 'test.chat.create',
      requestContractId: 'synthetic-one.request.v1', responseContractId: 'synthetic-one.response.v1',
      streamContractId: 'synthetic-one.stream.v1', replayContractId: 'synthetic-one.replay.v1', errorContractId: 'synthetic-one.error.v1',
      continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay',
      trustedImplementationId: 'projection.synthetic-fourth', trustedImplementationVersion: '1.0.0',
      behaviorCeiling: behaviorBindings(true, reasoningEffortDomain, includeTools),
      fidelityCeiling: { allowedRequestModes: ['strict'], allowedDegradationIds: [], reportCarriers: [] },
    }],
  }));
}

function behaviorRegistry(reasoningEffortDomain?: string): BehaviorContractRegistrySnapshot {
  if (reasoningEffortDomain === undefined) return fixtureBehaviorContractRegistry();
  const source = fixtureBehaviorContractRegistry();
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
  return BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...unsealed,
    behaviorContracts: [...source.behaviorContracts, {
      behaviorContractId: 'behavior.chat.reasoning.v1', capabilityId: 'reasoning.control',
      semanticOperationId: 'chat.completions', phase: 'request', area: 'reasoning',
      parameterRequirements: [{ parameterId: 'reasoning.effort', required: true }], requiredBehaviorContractIds: [],
    }],
    parameterDomains: [...source.parameterDomains, {
      parameterDomainId: reasoningEffortDomain, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: ['low'] },
    }],
  }));
}

function adapterRegistry(reasoningEffortDomain?: string, includeTools = false): AdapterRegistrySnapshot {
  if (reasoningEffortDomain === undefined && !includeTools) return fixtureAdapterRegistry();
  const source = fixtureAdapterRegistry();
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
  return AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    ...unsealed,
    manifests: source.manifests.map((manifest) => ({
      ...manifest,
      operations: manifest.operations.map((operation) => ({
        ...operation,
        behaviorCeiling: behaviorBindings(true, reasoningEffortDomain, includeTools),
      })),
    })),
  }));
}

function routingRegistry(): RoutingStrategyRegistrySnapshot {
  return RoutingStrategyRegistrySnapshotSchema.parse(sealArtifact('routing-strategy-registry-snapshot.v1', {
    schemaVersion: 'routing-strategy-registry-snapshot.v1',
    revisionInputs: { authorityRevision: 'compiled-group-routing-test-v1' },
    strategies: [{
      routingStrategyId: 'synthetic-fourth-routing', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 1,
      withinGroupRetryableFailureClasses: ['timeout', 'provider-unavailable'], fallbackEligibleFailureClasses: ['timeout', 'provider-unavailable'],
    }],
  }));
}

function compiled(groupIncludesStreaming = true, reasoningEffortDomain?: string, includeTools = false): CompiledProviderConfiguration {
  return compileProviderConfiguration({
    catalogue: syntheticCatalogue(reasoningEffortDomain, includeTools), tenantConfiguration: syntheticTenant(groupIncludesStreaming, reasoningEffortDomain, includeTools),
    adapterRegistry: adapterRegistry(reasoningEffortDomain, includeTools), behaviorContractRegistry: behaviorRegistry(reasoningEffortDomain),
    projectionContractRegistry: projectionRegistry(reasoningEffortDomain, includeTools), routingStrategyRegistry: routingRegistry(),
  });
}

function adapters(
  snapshot: AdapterRegistrySnapshot = fixtureAdapterRegistry(),
  createProvider: (input: CompiledProviderFactoryInput) => ProviderClient = () => provider(() => ({ kind: 'success' })),
): TrustedAdapterRegistry {
  return {
    adapterRegistryContentDigest: snapshot.contentDigest,
    get: (implementationId) => {
      const [installed, dialect] = implementationId.split('.on.');
      const manifest = snapshot.manifests.find((item) => item.trustedImplementationId === installed);
      return manifest === undefined ? undefined : {
        implementationId, providerId: 'synthetic-one', manifests: [{ ...manifest, trustedImplementationId: implementationId,
          operations: manifest.operations.map((operation) => ({ ...operation, providerDialectId: dialect ?? operation.providerDialectId,
            behaviorCeiling: [...operation.behaviorCeiling, ...['image', 'file', 'audio', 'video'].map((modality) => ({ behaviorContractId: `behavior.chat.${modality}-input.v1`, parameterBindings: [] }))],
          })),
        }], assertBinding: () => {},
        resolveRequestGuard: () => () => {},
        resolveChatControlApplicability: (operation) => fixtureChatControlApplicability({ ...operation,
          providerDialectId: manifest.operations.find((entry) => entry.operationId === operation.operationId)!.providerDialectId }),
        createProvider,
      };
    },
  };
}

function options(
  source: CompiledProviderConfiguration = compiled(),
  createProvider: (input: CompiledProviderFactoryInput) => ProviderClient = () => provider(() => ({ kind: 'success' })),
  adapterSnapshot: AdapterRegistrySnapshot = fixtureAdapterRegistry(),
): CompileCompiledGroupsOptions {
  return {
    adapters: adapters(adapterSnapshot, createProvider),
    projections: {
      projectionRegistryContentDigest: source.revisionInputs.projectionContractRegistryDigest,
      get: (id, version) => id === 'projection.synthetic-fourth' && version === '1.0.0'
        ? {
            implementationId: id, implementationVersion: version,
            assertProjection: ({ projection }) => {
              assert.deepEqual(projection, source.projectionContracts[0]);
            },
            prepareCanonicalRequest: ({ request }) => request,
            admitFidelity: () => {},
            createStreamProjection: () => ({ project: () => [{}] }),
          }
        : undefined,
    },
    routingStrategies: {
      routingStrategyRegistryContentDigest: source.revisionInputs.routingStrategyRegistryDigest,
      get: (id, version) => routingRegistry().strategies.find((strategy) => (
        strategy.routingStrategyId === id && strategy.routingStrategyVersion === version
      )),
    },
    behaviors: {
      ...fixtureCapabilityAuthority(source),
      behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
      getBehaviorContract: (behaviorContractId) => source.behaviorContractDefinitions.find(
        (definition) => definition.behaviorContractId === behaviorContractId,
      ),
      getParameterDomain: (parameterDomainId) => source.parameterDomainDefinitions.find(
        (domain) => domain.parameterDomainId === parameterDomainId,
      ),
    },
    validator: reviewedValidator,
  };
}

function response(model: string): CanonicalResponse {
  return {
    id: `response_${model}`, object: 'response', provider: 'synthetic', model,
    createdAt: 1, completedAt: 2, status: 'completed', output: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' },
  };
}

// Synthetic clients explicitly implement the compiled analyzer contract.
function defineProvider(definition: Partial<Omit<ProviderClient, 'capabilities'>> & { readonly name: string; readonly capabilities: readonly []; readonly chat: ProviderClient['chat'] }): ProviderClient {
  return defineCoreProvider({
    analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
    ...definition,
  });
}

function provider(outcome: () => { readonly kind: 'success' } | { readonly kind: 'timeout' }): ProviderClient {
  return defineProvider({
    name: 'synthetic-provider', capabilities: [] as const,
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    },
    async invoke(request: CanonicalResponseRequest) {
      if (outcome().kind === 'timeout') {
        throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-provider', model: request.model, message: 'timeout' });
      }
      const value = response(request.model);
      return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    },
  });
}

const REGISTRIES = testCatalogueRegistries(testCatalogue());
/**
 * The test catalogue's ordered strategy without follow-up retries, under a fixture id: the strategy of a
 * multi-member Group a test gives cross-group fallback, which the reviewed ordered strategy does not combine with
 * its follow-up retries.
 */
const FALLBACK_WALK_STRATEGY = (() => {
  const { followUpRetry: _followUpRetry, ...ordered } = REGISTRIES.routingStrategies.get('routing.ordered.v1', '2.0.0')!;
  return Object.freeze({ ...ordered, routingStrategyId: 'fixture.ordered-fallback-walk', routingStrategyVersion: '1.0.0' });
})();

it('refuses out-of-bounds canonical requests before compiled admission, projection, or dispatch', async () => {
  const source = compiled();
  const engine = new CompiledGroupEngine(source, options(source), enginePorts());
  let reads = 0;
  const trapped = (length: number): never[] => {
    const values = Array<never>(length);
    Object.defineProperty(values, 0, { get() { reads++; throw new Error('array element was read'); } });
    return values;
  };
  const model = ADDRESS.publicModelId;
  const share = Math.ceil((REQUEST_LIST_TOTAL_MAX_ITEMS + 1) / 3);
  for (const request of [
    { model, input: trapped(REQUEST_LIST_TOTAL_MAX_ITEMS + 1) },
    { model, input: 'hello', tools: [0, 1, 2].map((index) => ({
      type: 'function', name: `f${index}`, allowedCallers: index === 2 ? trapped(share) : Array<string>(share).fill('direct'),
    })) },
    { model, input: 'hello', include: trapped(REQUEST_CONTROL_MAX_ITEMS + 1) },
    { model, input: 'hello', extensions: { fixture: { value: [Number.NaN] } } },
  ] as CanonicalResponseRequest[]) {
    await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), RequestBoundsError);
    await assert.rejects(() => engine.respondProjected(ADDRESS, request, executionContext()), RequestBoundsError);
    await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), RequestBoundsError);
    await assert.rejects(() => engine.streamProjected(ADDRESS, request, executionContext()).next(), RequestBoundsError);
  }
  assert.equal(reads, 0);
});

it('preserves custom history unchanged under synthetic native Chat authority without a degradation', async () => {
  const original = behaviorRegistry();
  const { contentDigest: _digest, revision: _revision, ...body } = original;
  const behaviors = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...body,
    behaviorContracts: original.behaviorContracts.map((contract) => contract.behaviorContractId === 'behavior.chat.tools.v1'
      ? { ...contract, capabilityId: 'tools.custom-roundtrip' } : contract),
  }));
  const snapshot = adapterRegistry(undefined, true);
  const source = compileProviderConfiguration({
    catalogue: syntheticCatalogue(undefined, true), tenantConfiguration: syntheticTenant(true, undefined, true),
    adapterRegistry: snapshot, behaviorContractRegistry: behaviors,
    projectionContractRegistry: projectionRegistry(undefined, true), routingStrategyRegistry: routingRegistry(),
  });
  const history = [
    { type: 'custom_tool_call', callId: 'call_native', callIdSource: 'provider', assistantMessageId: 'assistant_native', name: 'receipt', input: 'unchanged' },
  ] as const;
  const seen: CanonicalResponseRequest[] = [];
  const base = provider(() => ({ kind: 'success' }));
  const native = defineProvider({ ...base, capabilities: [], async invoke(request: CanonicalResponseRequest) {
    seen.push(request);
    return { responses: [response(request.model)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
  } });
  const engine = new CompiledGroupEngine(source, options(source, () => native, snapshot), enginePorts());
  const result = await engine.respond(ADDRESS, { model: ADDRESS.publicModelId, input: history, tools: [{ type: 'custom', name: 'receipt' }], toolChoice: { type: 'custom', name: 'receipt' }, fidelity: 'strict' }, executionContext());
  assert.deepEqual(seen.at(-1)?.input, history);
  assert.deepEqual(seen.at(-1)?.toolChoice, { type: 'custom', name: 'receipt' });
  assert.deepEqual(result.fidelity?.degradations, []);
});

describe('reviewed cross-host routing', () => {
  for (const stream of [false, true]) for (const scenario of ['equal', 'lower', 'above', 'unknown', 'omitted', 'retry', 'pinned', 'model-group'] as const) {
    it(`known output maximum filters only violations without charging excluded members: ${scenario}, stream=${stream}`, async () => {
      const catalogue = testCatalogue();
      const { group } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
      const selected = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
      const members = selected.deploymentGroups[0]!.deploymentIds.map((id) => selected.deployments.find((deployment) => deployment.deploymentId === id)!);
      members[0]!.limits.maxOutputTokens = 10;
      members[1]!.limits.maxOutputTokens = 20;
      // Context remains discovery-only, including a known tiny window.
      members[0]!.limits.contextWindowTokens = 1;
      delete members[1]!.limits.contextWindowTokens;
      if (scenario === 'unknown') delete members[0]!.limits.maxOutputTokens;
      const { revision: _revision, contentDigest: _digest, ...body } = selected;
      if (scenario === 'model-group') {
        const template = catalogue.compiled.modelGroups!.find((entry) => entry.publicModelId === 'aa/fast')!;
        const memberGroup = selected.deploymentGroups[0]!;
        body.revisionInputs.modelGroupStrategyRegistryDigest = catalogue.compiled.revisionInputs.modelGroupStrategyRegistryDigest!;
        body.modelGroupStrategies = [template.modelGroupStrategy];
        body.modelGroups = [{ ...template, publicModelId: 'fixture/output-model-group', maxRequestNativeAttempts: 1,
          models: [{ modelId: group.canonicalModelId, deploymentGroups: [{ clientDialectId: group.clientDialectId, groupId: group.groupId }] }],
          clientDialects: [{ clientDialectId: group.clientDialectId, candidates: [{ modelId: group.canonicalModelId, groupId: group.groupId }],
            capabilities: memberGroup.capabilities, totalNativeAttemptCeiling: memberGroup.totalNativeAttemptCeiling }],
        }];
      }
      const source = sealArtifact('compiled-provider-configuration.v1', body);
      const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId,
        publicModelId: scenario === 'model-group' ? 'fixture/output-model-group' : group.publicModelId };
      const calls: string[] = [];
      const credentials: string[] = [];
      const readiness: string[] = [];
      let factories = 0;
      let pinning = scenario === 'pinned';
      let receipt: CompiledServingReceipt | undefined;
      const engine = new CompiledGroupEngine(source, reviewedOptions(() => { factories++; }), {
        ...enginePorts(),
        authentication: testStaticAuthentication(({ deployment }) => { credentials.push(deployment.deploymentId); return () => 'test-key'; },
          ({ deployment }) => { readiness.push(deployment.deploymentId); return !pinning || deployment.deploymentId === members[0]!.deploymentId; }),
        fetchImpl: async (_input, init) => {
          const native = JSON.parse(String(init?.body)) as { model: string; max_tokens?: number };
          calls.push(native.model);
          if (scenario === 'retry') return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
          const value = { id: 'output-response', created: 1, model: native.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] };
          return stream ? new Response(`data: ${JSON.stringify({ ...value, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(value);
        },
      });
      const request: CanonicalResponseRequest = { model: address.publicModelId, input: 'context deliberately not enforced '.repeat(100),
        ...(scenario === 'omitted' ? {} : { maxOutputTokens: scenario === 'lower' ? 9 : scenario === 'unknown' ? 21 : scenario === 'equal' || scenario === 'pinned' ? 10 : 11 }) };
      const run = async (context: CompiledExecutionContext = { ...executionContext(), onServingReceipt: (value) => { receipt = value; } }) => {
        if (stream) for await (const _packet of engine.streamProjected(address, request, context)) { /* drain */ }
        else await engine.respond(address, request, context);
      };
      if (scenario === 'retry') await assert.rejects(run);
      else await run();
      assert.equal(calls.length, 1);
      assert.equal(credentials.length, 1);
      assert.equal(factories, ['equal', 'lower', 'omitted'].includes(scenario) ? 2 : 1);
      if (scenario === 'above' || scenario === 'retry' || scenario === 'model-group') {
        assert.deepEqual(calls, [members[1]!.upstreamModelId]);
        assert.ok(!readiness.includes(members[0]!.deploymentId));
      }
      if (scenario === 'unknown') assert.deepEqual(calls, [members[0]!.upstreamModelId]);
      if (['equal', 'lower', 'omitted'].includes(scenario)) assert.deepEqual(credentials, [members[0]!.deploymentId]);
      if (scenario === 'pinned') {
        assert.ok(receipt);
        pinning = false;
        Object.assign(request, { maxOutputTokens: 11 });
        readiness.length = 0;
        await assert.rejects(() => run({ ...executionContext(), requiredServingReceipt: receipt! }), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.maxOutputTokens'));
        assert.equal(calls.length, 1);
        assert.equal(credentials.length, 1);
        assert.equal(factories, 1);
        assert.deepEqual(readiness, []);
      }
    });
  }

  for (const stream of [false, true]) it(`preserves image refusal when only the text-only host is ready (stream=${stream})`, async () => {
    const catalogue = testCatalogue();
    const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
    const source = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
    const deepinfra = deployments.find((deployment) => deployment.providerId === 'deepinfra')!;
    const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
    let calls = 0;
    const engine = new CompiledGroupEngine(source, { ...REGISTRIES, validator: reviewedValidator }, {
      ...enginePorts((id) => id !== deepinfra.deploymentId),
      fetchImpl: async () => { calls++; throw new Error('image request must not reach transport'); },
    });
    const request: CanonicalResponseRequest = { model: address.publicModelId, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }] };
    await assert.rejects(async () => {
      if (stream) for await (const _packet of engine.streamProjected(address, request, executionContext())) { /* drain */ }
      else await engine.respond(address, request, executionContext());
    }, (error: unknown) => {
      assert.ok(error instanceof CompiledInputModalityRefusal);
      assert.equal(publicErrorFor(error).message, `${address.publicModelId} cannot accept this image input on the available route`);
      return true;
    });
    if (!stream) await assert.rejects(() => engine.countTokens(address, request, executionContext()), {
      name: 'GatewayError', kind: 'CapabilityUnsupported', message: 'request is not supported',
    });
    assert.equal(calls, 0);
  });

  for (const stream of [false, true]) it(`routes cross-host images only to DeepInfra and refuses a Fireworks pin (stream=${stream})`, async () => {
    const catalogue = testCatalogue();
    const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
    assert.equal(group.groupId, 'fixture-multi-host-chat');
    const source = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
    const deepinfra = deployments.find((deployment) => deployment.providerId === 'deepinfra')!;
    const fireworks = deployments.find((deployment) => deployment.providerId === 'fireworks')!;
    assert.ok(deepinfra && fireworks);
    const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
    const calls: string[] = [];
    let failing = false;
    const engine = new CompiledGroupEngine(source, { ...REGISTRIES, validator: reviewedValidator }, {
      ...enginePorts(), fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        calls.push(body.model);
        if (failing) return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
        const value = { id: 'image-response', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] };
        return stream ? new Response(`data: ${JSON.stringify({ ...value, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(value);
      },
    });
    let receipt: CompiledServingReceipt | undefined;
    const request: CanonicalResponseRequest = { model: address.publicModelId, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }] };
    const run = async (context: CompiledExecutionContext = executionContext()) => {
      if (stream) for await (const _packet of engine.streamProjected(address, request, context)) { /* drain */ }
      else await engine.respond(address, request, context);
    };
    await run({ ...executionContext(), onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } });
    assert.deepEqual(calls.splice(0), [deepinfra.upstreamModelId]);
    assert.ok(receipt && receipt.kind === undefined);
    const pinned = { ...receipt, serving: { ...receipt.serving, deploymentId: fireworks.deploymentId } };
    await assert.rejects(() => run({ ...executionContext(), requiredServingReceipt: pinned }), {
      kind: 'CapabilityUnsupported', message: 'request is not supported',
    });
    assert.deepEqual(calls, []);
    failing = true;
    await assert.rejects(() => run(), {
      name: 'ServerError', message: 'unavailable',
    });
    assert.deepEqual(calls, [deepinfra.upstreamModelId], 'image failure never dispatches to text-only Fireworks');
  });

  it('preserves text on both host attempts while using each host wire model', async () => {
    const catalogue = testCatalogue();
    const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
    const source = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
    const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const engine = new CompiledGroupEngine(source, { ...REGISTRIES, validator: reviewedValidator }, {
      ...enginePorts(),
      fetchImpl: async (input, init) => {
        urls.push(String(input));
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (bodies.length === 1) return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
        return Response.json({ id: 'fixture-image', object: 'chat.completion', created: 1, model: body['model'],
          choices: [{ index: 0, message: { role: 'assistant', content: 'fixture received' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      },
    });
    await engine.respond(address, {
      model: address.publicModelId,
      input: [{ type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Describe the fixture.' },
      ] }],
    }, executionContext());
    assert.deepEqual(bodies.map((body) => body['model']), deployments.map((deployment) => deployment.upstreamModelId));
    assert.equal(new Set(urls.map((url) => new URL(url).host)).size, 2);
    for (const body of bodies) assert.deepEqual(body['messages'], [{ role: 'user', content: [
      { type: 'text', text: 'Describe the fixture.' },
    ] }]);
  });


  for (const stream of [false, true]) {
    it(`keeps the two-member budget, credential eligibility and continuation pin (stream=${stream})`, async () => {
      const catalogue = testCatalogue();
      const { group, deployments } = selectGroup(catalogue, traits.crossHost);
      const source = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
      const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
      const calls: string[] = [], credentials: string[] = [];
      let ready = true, failing = false;
      const slept: number[] = [];
      const engine = new CompiledGroupEngine(source, { ...REGISTRIES, validator: reviewedValidator }, {
        ...enginePorts((id) => ready || id !== deployments[0]!.deploymentId),
        sleep: async (ms) => { slept.push(ms); },
        authentication: testStaticAuthentication(({ deployment }) => { credentials.push(deployment.credentialResolverRef.reference); return () => 'fixture-key'; }, ({ deployment }) => ready || deployment.deploymentId !== deployments[0]!.deploymentId),
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string };
          calls.push(body.model);
          if (failing) return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
          const result = { id: 'fixture-response', created: 1, model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
          return stream ? new Response(`data: ${JSON.stringify({ ...result, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(result);
        },
      });
      let receipt: CompiledServingReceipt | undefined;
      const run = async (pinned = false) => {
        const context = { ...executionContext(), ...(pinned ? { requiredServingReceipt: receipt! } : {}),
          onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } };
        const request = { ...REQUEST, model: address.publicModelId };
        if (stream) for await (const _event of engine.streamProjected(address, request, context)) { /* drain */ }
        else await engine.respond(address, request, context);
      };
      ready = false;
      await run();
      assert.deepEqual(calls.splice(0), [deployments[1]!.upstreamModelId]);
      assert.deepEqual(credentials.splice(0), [deployments[1]!.credentialResolverRef.reference]);
      ready = true;
      failing = true;
      await assert.rejects(() => run(true));
      // A pinned continuation is a follow-up: it retries its own host in place, then ends.
      assert.deepEqual(calls.splice(0), [deployments[1]!.upstreamModelId, deployments[1]!.upstreamModelId, deployments[1]!.upstreamModelId], 'a continuation pin never fails over to the other host');
      assert.deepEqual(slept.splice(0), [500, 1000]);
      await assert.rejects(() => run());
      assert.deepEqual(calls, deployments.map((deployment) => deployment.upstreamModelId), 'one native attempt per member, two total');
    });
  }
});

describe('provider exclusion', () => {
  const excludedRefusal = (error: unknown) => error instanceof CompiledProviderExcludedError && error.phase === 'request'
    && error.issues.length === 1 && error.issues[0]!.code === 'router.provider.excluded' && error.issues[0]!.path === '$.model';

  /**
   * The test catalogue's cross-host Group, recording every readiness probe,
   * credential read, route factory and dispatch by deployment. With
   * `fallback`, a provider-unavailable failure walks on to a fallback Group
   * whose one member copies the first host onto a second account.
   */
  function crossHost(options: { readonly retireAt?: string; readonly now?: () => number; readonly operator?: boolean; readonly ready?: (deploymentId: string) => boolean; readonly fallback?: boolean; readonly toolCall?: boolean; readonly authentication?: CompiledAuthenticationResolver; readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
    const catalogue = testCatalogue();
    const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.onClientDialect('openai.chat-completions'));
    const selected = selectCompiledFixture(catalogue.compiled, { groupIds: [group.groupId] });
    const source = options.fallback === true ? withSecondAccountFallback(selected, group.groupId) : selected;
    // The fallback copies a member that serves all the Group selects, which then leads the Group.
    const [first, second] = source.deploymentGroups.find((entry) => entry.groupId === group.groupId)!.deploymentIds
      .map((id) => deployments.find((deployment) => deployment.deploymentId === id)!);
    assert.ok(first && second && first.providerId !== second.providerId);
    const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
    const probed: string[] = [], credentials: string[] = [], calls: string[] = [];
    const failing = new Set<string>();
    // A deployment's next failures, each answered with its status and headers before the deployment serves again.
    const failures = new Map<string, { readonly status: number; readonly headers?: Record<string, string> }[]>();
    let factories = 0;
    const config = options.retireAt === undefined ? source : reseal(source, source.deploymentGroups,
      source.deployments.map((member) => member.deploymentId === first.deploymentId ? { ...member, deprecatedAt: options.retireAt } : member));
    const engine = new CompiledGroupEngine(config, reviewedOptions(() => { factories += 1; }), {
      ...enginePorts(),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.operator ? { operatorOrderedGroups: new Set([group.groupId]) } : {}),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      // Each deployment's key is its own id, so a dispatch names the deployment it reached.
      authentication: options.authentication ?? testStaticAuthentication(({ deployment }) => { credentials.push(deployment.deploymentId); return () => deployment.deploymentId; },
        ({ deployment }) => { probed.push(deployment.deploymentId); return options.ready?.(deployment.deploymentId) ?? true; }),
      fetchImpl: async (_input, init) => {
        const deploymentId = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /u, '') ?? '';
        calls.push(deploymentId);
        if (failing.has(deploymentId)) return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
        const failure = failures.get(deploymentId)?.shift();
        if (failure !== undefined) return Response.json({ error: { message: 'unavailable' } }, { status: failure.status, ...(failure.headers === undefined ? {} : { headers: failure.headers }) });
        const native = JSON.parse(String(init?.body)) as { model: string; stream?: boolean; tools?: unknown[]; messages?: { role: string }[] };
        // With `toolCall`, a first turn offering tools is answered with a call, which leaves a lease.
        if (options.toolCall === true && native.tools !== undefined && !(native.messages ?? []).some((message) => message.role === 'tool')) {
          return Response.json({ id: 'fixture-tool', object: 'chat.completion', created: 1, model: native.model, choices: [{ index: 0, finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        }
        const value = { id: 'fixture-response', created: 1, model: native.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] };
        return native.stream === true
          ? new Response(`data: ${JSON.stringify({ ...value, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
          : Response.json(value);
      },
    });
    const request = { ...REQUEST, model: address.publicModelId };
    const run = async (stream: boolean, context: CompiledExecutionContext, input: CanonicalResponseRequest['input'] = request.input, fields: Partial<CanonicalResponseRequest> = {}) => {
      const turn = { ...request, ...fields, input };
      if (stream) for await (const _packet of engine.streamProjected(address, turn, context)) { /* drain */ }
      else await engine.respond(address, turn, context);
    };
    const count = (context: CompiledExecutionContext, fields: Partial<CanonicalResponseRequest> = {}) => engine.countTokens(address, { ...request, ...fields }, context);
    const copy = `${first.deploymentId}${SECOND_ACCOUNT_SUFFIX}`;
    return { run, count, first, second, copy, probed, credentials, calls, failing, failures, factories: () => factories, engine, address };
  }

  it('reads the retirement window again on the same engine and preserves state and operator order', async () => {
    let now = Date.UTC(2027, 0, 8) - 1;
    const options = { retireAt: '2027-01-22', now: () => now };
    const host = crossHost(options);
    let receipt: CompiledServingReceipt | undefined;
    await host.run(false, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
    now += 1;
    await host.run(true, executionContext());
    await host.run(false, { ...executionContext(), requiredServingReceipt: catalogueReceipt(receipt) });
    assert.deepEqual(host.calls, [host.first.deploymentId, host.second.deploymentId, host.first.deploymentId]);
    const edited = crossHost({ ...options, operator: true });
    await edited.run(false, executionContext());
    assert.deepEqual(edited.calls, [edited.first.deploymentId]);
  });

  // A turn that carries an earlier assistant answer: a follow-up, which retries a failing provider in place.
  const FOLLOW_UP: CanonicalResponseRequest['input'] = [
    { type: 'message', role: 'user', content: 'What is the answer?' },
    { type: 'message', role: 'assistant', assistantMessageId: 'msg_fixture', content: [{ type: 'output_text', text: 'Let me check.', annotations: [] }] },
    { type: 'message', role: 'user', content: 'And then?' },
  ];
  const unavailable = (count: number, headers?: Record<string, string>) => Array.from({ length: count }, () => ({ status: 503, ...(headers === undefined ? {} : { headers }) }));

  for (const stream of [false, true]) {


    it(`a credential or account refusal moves a follow-up turn to the next provider at once (stream=${stream})`, async () => {
      for (const status of [401, 402, 403, 412]) {
        const host = crossHost({ sleep: async () => assert.fail('a credential fault is not waited on') });
        host.failures.set(host.first.deploymentId, [{ status }]);
        await host.run(stream, executionContext(), FOLLOW_UP);
        assert.deepEqual(host.calls, [host.first.deploymentId, host.second.deploymentId], String(status));
      }
    });

    it(`a Retry-After within the cap is waited out on the same provider, and one above it moves on (stream=${stream})`, async () => {
      const slept: number[] = [];
      const host = crossHost({ sleep: async (ms) => { slept.push(ms); } });
      host.failures.set(host.first.deploymentId, unavailable(1, { 'retry-after': '0' }));
      await host.run(stream, executionContext(), FOLLOW_UP);
      assert.deepEqual(host.calls.splice(0), [host.first.deploymentId, host.first.deploymentId]);
      assert.deepEqual(slept.splice(0), [0]);
      host.failures.set(host.first.deploymentId, unavailable(1, { 'retry-after': '11' }));
      await host.run(stream, executionContext(), FOLLOW_UP);
      assert.deepEqual(host.calls, [host.first.deploymentId, host.second.deploymentId]);
      assert.deepEqual(slept, []);
    });

    it(`tries the caller's providers first, then the rest in the Group's order (stream=${stream})`, async () => {
      const host = crossHost();
      await host.run(stream, { ...executionContext(), providerOrder: [host.second.providerId] });
      assert.deepEqual(host.calls.splice(0), [host.second.deploymentId]);
      host.failing.add(host.second.deploymentId);
      await host.run(stream, { ...executionContext(), providerOrder: [host.second.providerId] });
      assert.deepEqual(host.calls.splice(0), [host.second.deploymentId, host.first.deploymentId]);
      await host.run(stream, { ...executionContext(), providerOrder: [host.first.providerId, host.second.providerId] });
      assert.deepEqual(host.calls, [host.first.deploymentId]);
    });


    it(`a continuation pinned to a deployment ignores the order (stream=${stream})`, async () => {
      const host = crossHost();
      let receipt: CompiledServingReceipt | undefined;
      await host.run(stream, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
      assert.deepEqual(host.calls.splice(0), [host.first.deploymentId]);
      await host.run(stream, { ...executionContext(), requiredServingReceipt: catalogueReceipt(receipt), providerOrder: [host.second.providerId] });
      assert.deepEqual(host.calls, [host.first.deploymentId]);
    });
  }

  it('an aborted wait ends a follow-up turn without another attempt', async () => {
    const controller = new AbortController();
    const host = crossHost({ sleep: async (_ms, signal) => { controller.abort(); signal.throwIfAborted(); } });
    host.failures.set(host.first.deploymentId, unavailable(1));
    await assert.rejects(() => host.run(false, { ...executionContext(), signal: controller.signal }, FOLLOW_UP),
      (error: unknown) => extractRouterErrorData(error)?.kind === 'Network');
    assert.deepEqual(host.calls, [host.first.deploymentId]);
  });

  it('a follow-up wait longer than the time left before the deadline moves on', async () => {
    const host = crossHost({ sleep: async () => assert.fail('a wait past the deadline is not waited') });
    host.failures.set(host.first.deploymentId, unavailable(1));
    await host.run(false, { ...executionContext(), remainingMs: () => 499 }, FOLLOW_UP);
    assert.deepEqual(host.calls, [host.first.deploymentId, host.second.deploymentId]);
  });

  it('a follow-up waits its backoff after a Retry-After it cannot read, and retries at once after a zero one', async () => {
    for (const [retryAfter, backoffMs] of [[undefined, 500], ['', 500], ['-1', 500], ['0', 0]] as const) {
      const slept: number[] = [];
      const announced: number[] = [];
      const host = crossHost({ sleep: async (ms) => { slept.push(ms); } });
      host.failures.set(host.first.deploymentId, unavailable(1, retryAfter === undefined ? undefined : { 'retry-after': retryAfter }));
      const observer: CompiledExecutionContext['observer'] = (event) => { if (event.stage === 'retry-attempt') announced.push(event.backoffMs); };
      await host.run(false, { ...executionContext(), observer }, FOLLOW_UP);
      const label = retryAfter === undefined ? 'no Retry-After' : `Retry-After: ${JSON.stringify(retryAfter)}`;
      assert.deepEqual(host.calls, [host.first.deploymentId, host.first.deploymentId], label);
      assert.deepEqual(announced, [backoffMs], label);
      assert.deepEqual(slept, [backoffMs], label);
    }
  });

  for (const stream of [false, true]) it(`a provider-managed fallback chain is not retried in place (stream=${stream})`, async () => {
    // The test catalogue's named-fallback Messages Group, under the strategy that retries follow-ups in place, with a
    // second member copying the first on its account, so a failure on the first moves the walk on rather than ending it.
    const { source: reviewed } = reviewedConfiguration();
    const retrying = reviewed.routingStrategies.find((strategy) => strategy.followUpRetry !== undefined)!;
    const targetModelId = fallbackModelId('fixture/fixture-anthropic-fallback-target');
    const target = reviewed.deploymentGroups.find((group) => group.clientDialectId === 'anthropic.messages' && group.canonicalModelId === targetModelId)!;
    const selected = selectCompiledFixture(reviewed, { groupIds: [FALLBACK_GROUP_ID, target.groupId] });
    const [primary] = selected.deploymentGroups.find((group) => group.groupId === FALLBACK_GROUP_ID)!.deploymentIds;
    const copy = { ...selected.deployments.find((deployment) => deployment.deploymentId === primary)!, deploymentId: `${primary}${SECOND_ACCOUNT_SUFFIX}` };
    const source = reseal(selected, selected.deploymentGroups.map((group) => group.groupId !== FALLBACK_GROUP_ID ? group : { ...group, routingStrategy: retrying,
      deploymentIds: [primary!, copy.deploymentId], totalNativeAttemptCeiling: 2, routing: { ...group.routing, maxTotalNativeAttempts: 2 } }),
    [...selected.deployments, copy], selected.projectionContracts, [...selected.routingStrategies, retrying]);
    const group = source.deploymentGroups.find((entry) => entry.groupId === FALLBACK_GROUP_ID)!;
    const targetWireModel = source.deployments.find((deployment) => deployment.deploymentId === target.deploymentIds[0])!.upstreamModelId;
    const address = { tenantId: source.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
    const calls: string[] = [], slept: number[] = [];
    const engine = new CompiledGroupEngine(source, reviewedOptions(), {
      ...enginePorts(),
      sleep: async (ms) => { slept.push(ms); },
      // Each deployment's key is its own id, so a dispatch names the deployment it reached.
      authentication: testStaticAuthentication(({ deployment }) => () => deployment.deploymentId),
      fetchImpl: async (_input, init) => {
        calls.push(new Headers(init?.headers).get('x-api-key') ?? '');
        return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'fixture failure' } }, { status: 503 });
      },
    });
    const followUp = (fallbacks?: unknown) => decodeCompiledAnthropicRequest({
      model: address.publicModelId, max_tokens: 32, ...(fallbacks === undefined ? {} : { fallbacks }), ...(stream ? { stream: true } : {}),
      messages: [{ role: 'user', content: 'What is the answer?' }, { role: 'assistant', content: 'Let me check.' }, { role: 'user', content: 'And then?' }],
    }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' }, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
    const run = async (request: CanonicalResponseRequest) => {
      const context = { ...executionContext(), exposureScope: { kind: 'unrestricted' as const } };
      if (stream) for await (const _event of engine.stream(address, request, context)) { /* drain */ }
      else await engine.respond(address, request, context);
    };
    const unavailable = (error: unknown) => {
      const data = extractRouterErrorData(error);
      return data?.kind === 'Provider' && data.statusCode === 503;
    };
    // Without a chain the Group retries the follow-up on each deployment, waiting each backoff, before moving on.
    await assert.rejects(run(followUp()), unavailable);
    assert.deepEqual(calls.splice(0), [primary, primary, primary, copy.deploymentId, copy.deploymentId, copy.deploymentId]);
    assert.deepEqual(slept.splice(0), [500, 1000, 500, 1000]);
    // The chain's failure ends each visit at once: one native call per deployment, no wait.
    await assert.rejects(run(followUp([{ model: targetWireModel }])), unavailable);
    assert.deepEqual(calls, [primary, copy.deploymentId]);
    assert.deepEqual(slept, []);
  });

  it('refuses an order naming no provider of this configuration as invalid_request with param x-tokedex-provider-order, before any provider call', async () => {
    const host = crossHost();
    for (const stream of [false, true]) {
      await assert.rejects(() => host.run(stream, { ...executionContext(), providerOrder: ['fixture-nowhere'] }),
        (error: unknown) => error instanceof enginePublic.ProviderPinError && error.param === 'x-tokedex-provider-order' && /fixture-nowhere/u.test(error.message)
          && enginePublic.publicErrorFor(error).param === 'x-tokedex-provider-order');
    }
    await assert.rejects(() => host.count({ ...executionContext(), providerOrder: ['fixture-nowhere'] }), enginePublic.ProviderPinError);
    // The order is checked before the pin, under its own header.
    await assert.rejects(() => host.run(false, { ...executionContext(), providerOrder: ['fixture-nowhere'], providerConfinement: [{ source: 'request', providers: ['fixture-elsewhere'] }] }),
      (error: unknown) => error instanceof enginePublic.ProviderPinError && error.param === 'x-tokedex-provider-order');
    await assert.rejects(() => host.run(false, { ...executionContext(), providerOrder: [host.first.providerId], providerConfinement: [{ source: 'request', providers: ['fixture-elsewhere'] }] }),
      (error: unknown) => error instanceof enginePublic.ProviderPinError && error.param === 'x-tokedex-provider');
    assert.deepEqual([host.calls, host.factories()], [[], 0]);
  });

  it('refuses a tool result leased to an excluded host as the exclusion, though the Group\'s other host could take a new call', async () => {
    const host = crossHost({ toolCall: true });
    const tools = [{ type: 'function' as const, name: 'fixture_tool', description: 'fixture', parameters: { type: 'object', properties: {}, additionalProperties: false } }];
    const ask = { model: host.address.publicModelId, input: 'Use the tool.', tools };
    const first = await host.engine.respond(host.address, ask, executionContext());
    const call = (first.responses[0]?.output ?? []).find((item) => item.type === 'function_call');
    if (call?.type !== 'function_call') throw new Error('expected a leased tool call');
    const leasedOn = host.calls.at(-1)!;
    const leased = leasedOn === host.first.deploymentId ? host.first : host.second;
    const replay = { ...ask, input: [{ type: 'message' as const, role: 'user' as const, content: 'Use the tool.' }, ...first.responses[0]!.output, { type: 'function_call_output' as const, callId: call.callId, output: '{}' }] };
    const before = host.calls.length;
    await assert.rejects(() => host.engine.respond(host.address, replay, { ...executionContext(), excludedProviders: [leased.providerId] }), excludedRefusal);
    await assert.rejects(() => host.engine.respond(host.address, replay, { ...executionContext(), providerConfinement: [{ source: 'workspace', providers: [] }] }),
      (error: unknown) => error instanceof CompiledProviderConfinementError && error.source === 'workspace');
    assert.equal(host.calls.length, before, 'refused before dispatch, never moved to the other host');
    await host.engine.respond(host.address, replay, executionContext());
    assert.deepEqual(host.calls.slice(before), [leasedOn], 'without the exclusion the lease is served where it was made');
  });

  for (const stream of [false, true]) {

    it(`intersects trusted provider layers without probing denied hosts (stream=${stream})`, async () => {
      const host = crossHost();
      const providers = [host.second.providerId];
      await host.run(stream, { ...executionContext(), providerConfinement: [
        { source: 'workspace', providers: [host.first.providerId, host.second.providerId] },
        { source: 'key', providers },
      ] });
      assert.deepEqual(host.calls, [host.second.deploymentId]);
      assert.ok(!host.probed.includes(host.first.deploymentId));
      await assert.rejects(() => host.run(stream, { ...executionContext(), providerConfinement: [
        { source: 'workspace', providers: [host.first.providerId] },
        { source: 'key', providers },
      ] }), (error: unknown) => error instanceof CompiledProviderConfinementError && error.source === 'key'
        && error.issues[0]?.code === 'router.provider.confined');
      assert.deepEqual(host.calls, [host.second.deploymentId]);
    });

    it(`routes around an excluded host without probing, reading or dispatching to it (stream=${stream})`, async () => {
      const host = crossHost();
      await host.run(stream, { ...executionContext(), excludedProviders: [host.first.providerId] });
      assert.deepEqual(host.calls, [host.second.deploymentId]);
      assert.deepEqual(host.credentials, [host.second.deploymentId]);
      assert.ok(!host.probed.includes(host.first.deploymentId), 'an excluded provider is never probed');
      assert.equal(host.factories(), 1, 'no route is built for the excluded host');
    });

    it(`passes over a fallback Group on an excluded or unready provider, so the failure that started the walk surfaces (stream=${stream})`, async () => {
      const surfaced = (error: unknown) => !(error instanceof CompiledGroupError) && !(error instanceof CompiledProviderExcludedError)
        && ['Provider', 'AllRoutesFailed'].includes(extractRouterErrorData(error)?.kind ?? '');
      let unready = '';
      const walk = crossHost({ fallback: true, ready: (deploymentId) => deploymentId !== unready });
      walk.failing.add(walk.first.deploymentId);
      walk.failing.add(walk.second.deploymentId);
      await walk.run(stream, executionContext());
      assert.deepEqual(walk.calls.splice(0), [walk.first.deploymentId, walk.second.deploymentId, walk.copy], 'the fallback Group serves the walk');
      walk.probed.length = 0;
      await assert.rejects(() => walk.run(stream, { ...executionContext(), excludedProviders: [walk.first.providerId] }), surfaced);
      assert.deepEqual(walk.calls.splice(0), [walk.second.deploymentId]);
      assert.deepEqual(walk.probed, [walk.second.deploymentId, walk.second.deploymentId], 'the excluded member and fallback are never probed');
      unready = walk.copy;
      await assert.rejects(() => walk.run(stream, executionContext()), surfaced);
      assert.deepEqual(walk.calls, [walk.first.deploymentId, walk.second.deploymentId]);
    });

    it(`refuses a receipt pinned to an excluded host, without moving it to another provider (stream=${stream})`, async () => {
      const host = crossHost();
      let receipt: CompiledServingReceipt | undefined;
      await host.run(stream, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
      const pinned = catalogueReceipt(receipt);
      assert.equal(pinned.serving.deploymentId, host.first.deploymentId);
      host.calls.length = 0;
      host.probed.length = 0;
      const factories = host.factories();
      const context = { ...executionContext(), requiredServingReceipt: pinned, excludedProviders: [host.first.providerId] };
      await assert.rejects(() => host.run(stream, context), excludedRefusal);
      await assert.rejects(() => host.count(context), excludedRefusal);
      assert.deepEqual([host.calls, host.probed, host.factories()], [[], [], factories]);
      await host.run(stream, { ...context, excludedProviders: [host.second.providerId] });
      assert.deepEqual(host.calls, [host.first.deploymentId], 'excluding another provider leaves the pin served');
    });

    it(`recommends in a pin refusal only a provider with a key that serves the request, so following it never loops (stream=${stream})`, async () => {
      // Only one of the two hosts takes image input.
      const image: CanonicalResponseRequest['input'] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is this?' }, { type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }];
      let keyed = new Set<string>();
      const host = crossHost({ ready: (deploymentId) => keyed.has(deploymentId) });
      const admitting = host.engine.admittingDeploymentIds(host.address, { ...REQUEST, model: host.address.publicModelId, input: image });
      assert.equal(admitting.length, 1, 'one host admits the request');
      const [admits, refuses] = admitting[0] === host.first.deploymentId ? [host.first, host.second] : [host.second, host.first];
      const pin = (provider: string) => ({ ...executionContext(), providerConfinement: [{ source: 'request', providers: [provider] }] });
      const attempt = async (provider: string) => [
        await host.run(stream, pin(provider), image).then(() => undefined, (error: unknown) => error),
        await host.count(pin(provider), { input: image }).then(() => undefined, (error: unknown) => error),
      ];
      // Only the refusing host has a key: pinning it answers with its own refusal, not with the host
      // that has no key.
      keyed = new Set([refuses.deploymentId]);
      for (const refused of await attempt(refuses.providerId)) {
        assert.ok(!(refused instanceof CompiledProviderNotServedError), String(refused));
        const decision = publicErrorFor(refused);
        assert.deepEqual([decision.status, decision.code], [422, 'unsupported']);
        assert.doesNotMatch(decision.message ?? '', new RegExp(admits.providerId, 'u'));
      }
      // Pinning the host without a key recommends nothing, and says what the keyed host refuses.
      for (const refused of await attempt(admits.providerId)) {
        assert.ok(refused instanceof CompiledProviderNotServedError && refused.reason === 'not-ready', String(refused));
        assert.deepEqual(refused.providers, []);
        const decision = publicErrorFor(refused);
        assert.equal(decision.code, 'provider_not_served');
        assert.match(decision.message ?? '', /Providers that can serve it here: none\. The providers configured here refuse it as sent: ./u);
        assert.doesNotMatch(decision.message ?? '', new RegExp(`(?:here|sent): [^.]*${refuses.providerId}`, 'u'));
      }
      assert.deepEqual(host.calls, [], 'no refusal reaches a provider');
      // With both keyed, a pin to the refusing host recommends the one that serves, which then does.
      keyed = new Set([refuses.deploymentId, admits.deploymentId]);
      for (const refused of await attempt(refuses.providerId)) {
        assert.ok(refused instanceof CompiledProviderNotServedError && refused.reason === 'unservable', String(refused));
        assert.deepEqual(refused.providers, [admits.providerId]);
      }
      await host.run(stream, pin(admits.providerId), image);
      assert.deepEqual(host.calls, [admits.deploymentId]);
    });

    it(`refuses a request pinned to a provider an authority's limit leaves out as that authority does, not as unserved (stream=${stream})`, async () => {
      const host = crossHost();
      const pinned = { source: 'request', providers: [host.second.providerId] };
      // The key may use only the first host, and the request names only the second: the key's limit refuses it.
      await assert.rejects(() => host.run(stream, { ...executionContext(), providerConfinement: [{ source: 'key', providers: [host.first.providerId] }, pinned] }),
        (error: unknown) => error instanceof CompiledProviderConfinementError && !(error instanceof CompiledProviderNotServedError) && error.source === 'key');
      assert.deepEqual(host.calls, []);
      // Within what the key allows, the pin chooses.
      await host.run(stream, { ...executionContext(), providerConfinement: [{ source: 'key', providers: [host.first.providerId, host.second.providerId] }, pinned] });
      assert.deepEqual(host.calls, [host.second.deploymentId]);
    });
  }

  it('never asks a host for the keys of a provider the call excludes', async () => {
    const log: TestCredentialLog = { listed: [], signed: [] };
    const host = crossHost({ authentication: testCandidateAuthentication(() => ({ keys: [{ candidateId: 'k1' }] }), log) });
    const context = { ...executionContext(), excludedProviders: [host.first.providerId] };
    for (const stream of [false, true]) await host.run(stream, context);
    await host.count(context);
    assert.deepEqual([...new Set(log.listed.map(({ deploymentId }) => deploymentId))], [host.second.deploymentId]);
    assert.deepEqual(log.signed.slice(0, 2), [`${host.second.deploymentId}:k1`, `${host.second.deploymentId}:k1`]);
    // The same host is asked for both providers' keys once nothing is excluded.
    await host.run(false, executionContext());
    assert.ok(log.listed.some(({ deploymentId }) => deploymentId === host.first.deploymentId));
  });

  it('refuses with the exclusion when it leaves no host, before any probe, credential, factory or dispatch', async () => {
    const host = crossHost();
    const context = { ...executionContext(), excludedProviders: [host.first.providerId, host.second.providerId] };
    for (const stream of [false, true]) await assert.rejects(() => host.run(stream, context), excludedRefusal);
    await assert.rejects(() => host.count(context), excludedRefusal);
    assert.deepEqual([host.probed, host.credentials, host.calls, host.factories()], [[], [], [], 0]);
  });

  it('keeps the unavailable refusal when nothing was excluded, and names the exclusion once it removed a host', async () => {
    const unready = crossHost({ ready: () => false });
    await assert.rejects(() => unready.run(false, executionContext()), (error: unknown) => isCompiledGroupError(error) && error.kind === 'NotFound');
    await assert.rejects(() => unready.run(false, { ...executionContext(), excludedProviders: ['fixture-unserved-provider'] }),
      (error: unknown) => isCompiledGroupError(error) && error.kind === 'NotFound');
    let second = '';
    const mixed = crossHost({ ready: (deploymentId) => deploymentId !== second });
    second = mixed.second.deploymentId;
    await assert.rejects(() => mixed.run(false, { ...executionContext(), excludedProviders: [mixed.first.providerId] }), excludedRefusal);
    assert.deepEqual(mixed.probed, [second], 'only the host the caller may reach is probed');
    assert.deepEqual(mixed.calls, []);
  });


  it('fails closed on a malformed exclusion before any probe or dispatch, and treats an empty one as absent', async () => {
    for (const malformed of ['provider', [''], [1], [undefined], new Array(1), { length: 1, 0: 'provider' }, null]) {
      const host = crossHost();
      const context = { ...executionContext(), excludedProviders: malformed as unknown as readonly string[] };
      for (const stream of [false, true]) {
        await assert.rejects(() => host.run(stream, context), { name: 'TypeError', message: 'excludedProviders must be a list of provider ids' });
      }
      await assert.rejects(() => host.count(context), TypeError);
      assert.deepEqual([host.probed, host.calls], [[], []], JSON.stringify(malformed));
    }
    const host = crossHost();
    await host.run(false, { ...executionContext(), excludedProviders: [] });
    assert.deepEqual(host.calls, [host.first.deploymentId]);
  });

  it('reads credential readiness only through the dispatch predicate and the Batch inventory', () => {
    // Any other readiness read would let a request path reach an excluded provider.
    const declaration = /^(?: {2}(?:static |async |\*|async \*)?(#?\w+)|(?:export )?(?:async )?function\*? (\w+))\(/gmu;
    // compiled-bindings.ts declares the port.
    const modules = readdirSync(new URL('.', import.meta.url), { recursive: true, encoding: 'utf8' }).map((file) => file.split('\\').join('/')).filter((file) => file.endsWith('.ts') && !/\.(test|fixtures)\.ts$/.test(file) && file !== 'bindings/compiled-bindings.ts');
    const readers = modules.flatMap((file) => {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      return [...source.matchAll(/\bisReady\(/gu)].map(({ index }) => {
        const enclosing = [...source.slice(0, index).matchAll(declaration)].at(-1);
        return enclosing?.[1] ?? enclosing?.[2];
      });
    });
    assert.deepEqual([...readers].sort(), ['#batchCapabilities', 'dispatchable']);
  });
});

function enginePorts(isReady: (deploymentId: string) => boolean = () => true) {
  return {
    authentication: testStaticAuthentication(undefined, ({ deployment }: CompiledBindingIdentity) => isReady(deployment.deploymentId)),
    continuationStore: createInMemoryContinuationLeaseStore(),
  };
}

function executionContext() {
  return {
    ownerKey: 'test-owner',
  };
}

const REQUEST: CanonicalResponseRequest = { model: 'caller-controlled-model', input: 'hello' };


describe('homogeneous classified Chat control admission', () => {
  function seal<T extends { revision: string; contentDigest: string }>(domain: string, value: T): T {
    const { revision: _revision, contentDigest: _digest, ...body } = value;
    return sealArtifact(domain, body as never);
  }
  const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];
  const requests: readonly Partial<CanonicalResponseRequest>[] = [
    { tools, toolChoice: { type: 'function', name: 'lookup' } },
    { tools, toolChoice: 'required' }, { tools, parallelToolCalls: false },
    { text: { format: { type: 'json_object' } } },
    { text: { format: { type: 'json_schema', name: 'fixture', description: 'preserve me', strict: true, schema: { type: 'object', properties: { value: { type: 'string' } } } } } },
  ];
  // The compiler admits no loss for a required or named tool choice, so the
  // fixture approves losses only for the other controls; the lossy examples
  // below lose disabled parallel tool use (index 2).
  const forcedChoice = (index: number) => CHAT_CONTROL_REQUIREMENTS[index]!.path === '$.toolChoice';
  function fixture(states: readonly ('EXACT' | 'LOSS_REQUIRED' | 'UNPROVEN')[], approved = true, config: { restored?: boolean; custom?: boolean; nativeCustom?: boolean; defaultStrict?: boolean; mixedDefaults?: boolean; native?: string; noTools?: boolean; members?: number; client?: string; extraApproval?: number; mixed?: boolean; mixedLossyBestEffort?: boolean; exactGroup?: boolean; cross?: boolean; retry?: boolean; mislabeled?: boolean; responses?: boolean; unclassifiedWire?: boolean; schemaExact?: boolean; losesMetadata?: 'first' | 'every'; counts?: { factories: number; credentials: number; calls: number } } = {}) {
    const clientDialectId = config.client ?? ADDRESS.clientDialectId;
    // The responses variant is the same route on the Responses operation, binding its own controls.
    const classified = config.responses ? CLASSIFIED_RESPONSES_CONTROLS : CLASSIFIED_CHAT_CONTROLS;
    const onOperation = <T,>(value: T): T => config.responses ? JSON.parse(JSON.stringify(value).replaceAll('"chat.completions"', '"responses"')) as T : value;
    const selected = classified.flatMap((control, index) => states[index] === 'UNPROVEN' ? [] : [{
      behaviorContractId: control.behaviorContractId,
      parameterBindings: [{ parameterId: 'control.honoring', parameterDomainId: `fixture.control.${states[index]!.toLowerCase().replace('_', '-')}` }],
    }]);
    const ceiling = classified.map((control) => ({ behaviorContractId: control.behaviorContractId,
      parameterBindings: [{ parameterId: 'control.honoring', parameterDomainId: 'fixture.control.ceiling' }] }));
    const rules: AdapterRegistrySnapshot['manifests'][number]['operations'][number]['degradationRules'] = [{ degradationId: 'fixture-advisory', operationId: 'chat.completions',
      when: { semanticFeatureId: 'advisory.provider-hint' as const, canonicalPath: '$.request.advisoryHint' },
      semanticClass: 'advisory' as const, action: 'omit' as const,
      resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.fixture-advisory' } }, ...CHAT_CONTROL_REQUIREMENTS.flatMap((control, index) => approved && !forcedChoice(index) && (states[index] === 'LOSS_REQUIRED' || config.extraApproval === index) ? [{
      degradationId: `fixture-loss-${index}`, operationId: 'chat.completions',
      when: { semanticFeatureId: control.semanticFeatureId, canonicalPath: control.path },
      semanticClass: 'operational' as const, action: 'forward_unhonoured' as const,
      resultContract: { kind: 'reported-degradation' as const, reportCode: control.reportCode },
    }] : [])];
    if (config.custom) rules.push({ degradationId: 'fixture-custom', operationId: 'chat.completions',
      when: { semanticFeatureId: 'operational.custom-tool', canonicalPath: '$.tools' },
      semanticClass: 'operational', action: 'approximate',
      resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.fixture-custom' } });
    const carriers = [{ clientDialectId, reportCarrierId: 'response-metadata', contractVersion: 'degradation-report.v1' as const }];
    const bindings = [...behaviorBindings(true, undefined, !config.noTools), ...selected];
    const catalogue = CatalogueArtifactSchema.parse(syntheticCatalogue(undefined, !config.noTools));
    const route = catalogue.endpoints.find((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint')!.routes[0]!;
    route.behaviorBindings = bindings;
    route.degradationIds = rules.map((rule) => rule.degradationId);
    const adapters = adapterRegistry(undefined, !config.noTools);
    const operation = adapters.manifests.find((manifest) => manifest.adapterId === 'synthetic-one-adapter')!.operations[0]!;
    operation.behaviorCeiling = [...behaviorBindings(true, undefined, !config.noTools), ...ceiling];
    operation.degradationRules = rules;
    operation.reportCarriers = carriers;
    operation.providerDialectId = config.mislabeled ? 'openai.responses' : config.native ?? 'openai.chat-completions';
    if (config.native !== undefined) {
      operation.nativeOperationIds = [`${config.native}.create`];
      operation.requestContractId = `${config.native}.request.v2`;
      operation.responseContractId = `${config.native}.response.v1`;
      operation.streamContractId = `${config.native}.stream.v1`;
      operation.replayContractId = `${config.native}.replay.v1`;
      if (config.native === 'google.generate-content') operation.replayRetentionMs = 86_400_000;
      route.nativeOperationId = operation.nativeOperationIds[0]!;
    }
    const behaviors = fixtureBehaviorContractRegistry();
    if (config.custom || config.nativeCustom) behaviors.behaviorContracts.find((entry) => entry.behaviorContractId === 'behavior.chat.tools.v1')!.capabilityId = 'tools.custom-roundtrip';
    behaviors.behaviorContracts.push(...classified.map((control) => ({ ...control,
      parameterRequirements: control.parameterRequirements.map((parameter) => ({ ...parameter })), requiredBehaviorContractIds: [] })));
    behaviors.parameterDomains.push(...(['EXACT', 'LOSS_REQUIRED', 'ceiling'] as const).map((state) => ({
      parameterDomainId: `fixture.control.${state.toLowerCase().replace('_', '-')}`, parameterId: 'control.honoring',
      bindingScope: state === 'ceiling' ? { kind: 'ceiling-only' as const } : { kind: 'unscoped' as const },
      domain: { kind: 'enum' as const, values: state === 'ceiling' ? ['EXACT', 'LOSS_REQUIRED'] : [state] },
    })));
    const tenant = syntheticTenant(true, undefined, !config.noTools);
    tenant.fidelityPolicies = [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'best_effort',
      defaultMode: config.defaultStrict ? 'strict' : 'best_effort', operationApprovals: [{ operationId: 'chat.completions', clientDialectId,
        reportCarrierId: 'response-metadata', approvedDegradationIds: rules.map((rule) => rule.degradationId) }] }];
    tenant.deployments[0]!.behaviorSelections[0]!.bindings = bindings;
    tenant.deploymentGroups[0]!.behaviorSelections = structuredClone(bindings);
    tenant.deploymentGroups[0]!.clientDialectId = clientDialectId;
    if (config.mixedDefaults) tenant.fidelityPolicies.push({ ...structuredClone(tenant.fidelityPolicies.find((policy) => policy.mode === 'best_effort')!), policyId: 'fixture-default-strict', defaultMode: 'strict' });
    for (let index = 1; index < (config.members ?? 1); index++) {
      const member = { ...structuredClone(tenant.deployments[0]!), deploymentId: `fixture-member-${index}` };
      if (config.mixedDefaults) member.fidelityPolicyId = 'fixture-default-strict';
      if (config.mixed) {
        const endpoint = structuredClone(catalogue.endpoints.find((entry) => entry.endpointId === member.endpointId)!);
        endpoint.endpointId = `fixture-endpoint-${index}`;
        endpoint.upstreamModelId = `fixture-upstream-${index}`;
        member.endpointId = endpoint.endpointId;
        tenant.providerTenants.find((entry) => entry.providerTenantId === member.providerTenantId)!.enabledEndpointIds.push(endpoint.endpointId);
        for (const bindings of [endpoint.routes[0]!.behaviorBindings, member.behaviorSelections[0]!.bindings]) {
          bindings.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[2]!.behaviorContractId)!
            .parameterBindings[0]!.parameterDomainId = 'fixture.control.exact';
          if (config.cross) bindings.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[3]!.behaviorContractId)!
            .parameterBindings[0]!.parameterDomainId = 'fixture.control.loss-required';
        }
        endpoint.routes[0]!.degradationIds = endpoint.routes[0]!.degradationIds.filter((id) => id !== 'fixture-loss-2');
        if (config.schemaExact) {
          for (const bindings of [endpoint.routes[0]!.behaviorBindings, member.behaviorSelections[0]!.bindings]) {
            bindings.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[4]!.behaviorContractId)!
              .parameterBindings[0]!.parameterDomainId = 'fixture.control.exact';
          }
          endpoint.routes[0]!.degradationIds = endpoint.routes[0]!.degradationIds.filter((id) => id !== 'fixture-loss-4');
          tenant.deploymentGroups[0]!.behaviorSelections.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[4]!.behaviorContractId)!
            .parameterBindings[0]!.parameterDomainId = 'fixture.control.ceiling';
        }
        catalogue.endpoints.push(endpoint);
        if (config.mixedLossyBestEffort) member.fidelityPolicyId = 'fixture-exact-strict';
        tenant.deploymentGroups[0]!.behaviorSelections.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[2]!.behaviorContractId)!
          .parameterBindings[0]!.parameterDomainId = config.exactGroup ? 'fixture.control.exact' : 'fixture.control.ceiling';
        if (config.cross) tenant.deploymentGroups[0]!.behaviorSelections.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[3]!.behaviorContractId)!
          .parameterBindings[0]!.parameterDomainId = 'fixture.control.ceiling';
      }
      tenant.deployments.push(member); tenant.deploymentGroups[0]!.deploymentIds.push(member.deploymentId);
    }
    // The lossy member may stay best effort beside exact members that need no loss.
    if (config.mixed && config.mixedLossyBestEffort) tenant.fidelityPolicies.push({ policyVersion: 'fidelity-admission-policy.v1', policyId: 'fixture-exact-strict', mode: 'strict' });
    else if (config.mixed) tenant.fidelityPolicies = [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'strict' }];
    const routing = routingRegistry();
    if (config.retry) {
      tenant.deploymentGroups[0]!.routing.maxTotalNativeAttempts = 2;
      tenant.deploymentGroups[0]!.deploymentIds.reverse();
      routing.strategies[0]!.maximumNativeAttempts = 2;
      routing.strategies[0]!.routingStrategyId = 'routing.ordered.v1';
      tenant.deploymentGroups[0]!.routing.routingStrategyRef.routingStrategyId = 'routing.ordered.v1';
    }
    const projections = projectionRegistry(undefined, !config.noTools);
    projections.contracts[0]!.clientDialectId = clientDialectId;
    projections.contracts[0]!.behaviorCeiling = [...behaviorBindings(true, undefined, !config.noTools), ...ceiling];
    projections.contracts[0]!.fidelityCeiling = { allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: rules.map((rule) => rule.degradationId), reportCarriers: carriers };
    const snapshot = seal('adapter-registry-snapshot.v1', onOperation(adapters));
    const source = compileProviderConfiguration({ catalogue: seal('catalogue.v1', onOperation(catalogue)), adapterRegistry: snapshot,
      tenantConfiguration: seal('tenant-configuration.v1', onOperation(tenant)), behaviorContractRegistry: seal('behavior-contract-registry-snapshot.v1', onOperation(behaviors)),
      projectionContractRegistry: seal('projection-contract-registry-snapshot.v1', onOperation(projections)), routingStrategyRegistry: seal('routing-strategy-registry-snapshot.v1', routing) });
    if (config.mislabeled) assertInstalledOperationTuple(snapshot.manifests, source.deployments[0]!.operations[0]!);
    const counts = config.counts ?? { factories: 0, credentials: 0, calls: 0 };
    const dispatched: CanonicalResponseRequest[] = [];
    const capture = (request: CanonicalResponseRequest) => { counts.calls++; dispatched.push(request); };
    const answered = (request: CanonicalResponseRequest): CanonicalResponse => ({ ...response(request.model),
      ...(request.toolChoice === 'required' ? { output: [0, 1].map((index) => ({
        type: 'function_call' as const, id: `item-${index}`, assistantMessageId: 'assistant', callId: `call-${index}`,
        callIdSource: 'provider' as const, name: 'lookup', arguments: '{}',
      })), termination: { reason: 'tool_calls' as const } } : {}),
    });
    const client = defineProvider({ ...provider(() => ({ kind: 'success' })), name: 'control-fixture', capabilities: [],
      async invoke(request) { capture(request); return { responses: [answered(request)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }; },
      async *streamEvents(request) {
        capture(request); const value = answered(request);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 0, responseId: value.id, response: value } };
      },
    });
    const attempted: string[] = [];
    const baseSetup = options(source, (input) => {
      counts.factories++; attempted.push(input.deployment.deploymentId);
      if (config.retry && attempted.length === 1) return provider(() => ({ kind: 'timeout' }));
      const loses = config.losesMetadata === 'every' || (config.losesMetadata === 'first' && input.deployment.deploymentId === source.deploymentGroups[0]!.deploymentIds[0]);
      return !loses ? client : { ...client, analyzeRequest: (request, policy) => {
        const analysis = client.analyzeRequest!(request, policy);
        return { ...analysis, fidelity: 'lossy_transform' as const, degradations: [...analysis.degradations, {
          code: 'provider.degradation.fixture.metadata_omitted' as const, path: '$.metadata', feature: 'metadata', action: 'omit' as const, source: 'metadata', target: 'omitted', reason: 'no field for it',
        }] };
      } };
    }, snapshot);
    const setup: CompileCompiledGroupsOptions = { ...baseSetup, adapters: { ...baseSetup.adapters, get(id) {
      const implementation = baseSetup.adapters.get(id);
      return implementation === undefined ? undefined : { ...implementation,
        resolveRequestGuard: () => createCompiledRequestGuard([], { customToolsAsStringFunctions: config.custom === true }),
        ...(config.responses ? { resolveChatControlApplicability: () => true } : {}),
        ...(config.unclassifiedWire ? { resolveChatControlApplicability: () => false } : {}),
      };
    } } };
    setup.routingStrategies.get = (id, version) => routing.strategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version);
    const health = createHealthTracker();
    const plan = config.restored ? restoreBuildValidatedCompiledGroups(structuredClone(source),
      JSON.parse(JSON.stringify(precomputeCompiledGroups(source, setup))) as ReturnType<typeof precomputeCompiledGroups>, setup) : undefined;
    const engine = new CompiledGroupEngine(plan?.input ?? source, plan?.createComposition() ?? setup, { ...enginePorts(), health, authentication: testStaticAuthentication(() => { counts.credentials++; return () => 'fixture-key'; }) });
    return { engine, counts, dispatched, attempted, source, setup, address: { ...ADDRESS, clientDialectId } };
  }
  it('gates encrypted Chat history with the include before any downstream codec', async () => {
    for (const fidelity of ['strict', 'best_effort'] as const) for (const include of [undefined, ['reasoning.encrypted_content']]) {
      const probe = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'EXACT']);
      const request: CanonicalResponseRequest = { ...REQUEST, fidelity, ...(include === undefined ? {} : { include }) };
      // The synthetic provider accepts everything: only engine admission can
      // refuse this history, not a downstream codec's duplicate defence.
      await probe.engine.respond(probe.address, request, executionContext());
      const before = { ...probe.counts };
      await assert.rejects(() => probe.engine.respond(probe.address, {
        ...request,
        input: [{ type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', content: [], summary: [], encryptedContent: 'opaque-provider-state' }],
      }, executionContext()), (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.path === '$.input[0].encryptedContent'));
      assert.deepEqual(probe.counts, before);
    }
  });
  it('holds a Responses route that binds the classified controls to them as a Chat route is held', async () => {
    const lossy = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { responses: true });
    assert.equal(singleWireOperation(lossy.source.deploymentGroups[0]!).operationId, 'responses');
    const lossyRequest = { ...REQUEST, ...requests[2] };
    await assert.rejects(() => lossy.engine.respond(lossy.address, { ...lossyRequest, fidelity: 'strict' }, executionContext()), FidelityError);
    assert.deepEqual(lossy.counts, { factories: 0, credentials: 0, calls: 0 });
    const decisions: FidelityDecision[] = [];
    await lossy.engine.respond(lossy.address, { ...lossyRequest, fidelity: 'best_effort' }, { ...executionContext(), onFidelityDecision: (value) => { decisions.push(value); } });
    assert.deepEqual(decisions.at(-1)!.degradations.map((loss) => loss.code), ['provider.degradation.tools.parallel_false_unhonoured']);
    assert.deepEqual(lossy.dispatched[0]!.parallelToolCalls, false);
    const unbound = fixture(['EXACT', 'EXACT', 'EXACT', 'UNPROVEN', 'EXACT'], true, { responses: true });
    await assert.rejects(() => unbound.engine.respond(unbound.address, { ...REQUEST, ...requests[3], fidelity: 'best_effort' }, executionContext()),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.feature === 'output.json-object'));
    assert.equal(unbound.counts.calls, 0);
    for (const request of requests.filter((_request, index) => index !== 3)) await unbound.engine.respond(unbound.address, { ...REQUEST, ...request }, executionContext());
    assert.equal(unbound.counts.calls, 4, 'the bound controls are served');
  });
  it('names best effort in a strict parallel_tool_calls: false refusal only where a reviewed loss lets best effort serve it', async () => {
    const request = { ...REQUEST, ...requests[2], fidelity: 'strict' as const };
    const reviewed = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true);
    const named = await reviewed.engine.respond(reviewed.address, request, executionContext()).then(() => undefined, (error: unknown) => error);
    assert.ok(named instanceof CompiledFidelityRefusal && named.publicReason === 'parallel-tool-calls-false-requires-best-effort');
    assert.match(publicErrorFor(named).message ?? '', /x-tokedex-fidelity-policy: best_effort.*or omit it/);
    const unreviewed = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], false);
    const omitted = await unreviewed.engine.respond(unreviewed.address, request, executionContext()).then(() => undefined, (error: unknown) => error);
    assert.ok(omitted instanceof FidelityError && !(omitted instanceof CompiledFidelityRefusal));
    const message = publicErrorFor(omitted).message ?? '';
    assert.match(message, /parallel_tool_calls: false; omit it$/);
    assert.doesNotMatch(message, /best_effort/);
    assert.deepEqual([reviewed.counts.calls, unreviewed.counts.calls], [0, 0]);
  });
  it('restores asymmetric Chat control admission and custom representation without borrowing permission', async () => {
    for (const restored of [false, true]) {
      const control = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { restored });
      const controlled = { ...REQUEST, ...requests[2] };
      await assert.rejects(() => control.engine.respond(control.address, { ...controlled, fidelity: 'strict' }, executionContext()), FidelityError);
      assert.deepEqual(control.counts, { factories: 0, credentials: 0, calls: 0 });
      const decisions: FidelityDecision[] = [];
      await control.engine.respond(control.address, { ...controlled, fidelity: 'best_effort' }, {
        ...executionContext(), onFidelityDecision: (value) => { decisions.push(value); },
      });
      assert.deepEqual(decisions.at(-1)!.degradations.map((loss) => loss.code), ['provider.degradation.tools.parallel_false_unhonoured']);
      assert.deepEqual(control.dispatched[0]!.parallelToolCalls, false);

      for (const custom of [false, true]) {
        const probe = fixture(['UNPROVEN', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], true,
          { restored, custom, nativeCustom: !custom, client: 'openai.chat-completions' });
        const request: CanonicalResponseRequest = { ...REQUEST,
          tools: [{ type: 'custom', name: 'lookup' }], toolChoice: { type: 'custom', name: 'lookup' }, fidelity: 'best_effort' };
        const decisions: FidelityDecision[] = [];
        if (custom) {
          await assert.rejects(() => probe.engine.respond(probe.address, request, executionContext()), FidelityError);
          assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 }, 'representation approval cannot grant the missing named control');
        } else {
          await probe.engine.respond(probe.address, request, { ...executionContext(), onFidelityDecision: (value) => { decisions.push(value); } });
          assert.deepEqual(decisions.at(-1)!.degradations, []);
          assert.deepEqual(probe.dispatched[0]!.toolChoice, request.toolChoice, 'a native custom choice is not a named function');
        }
      }
    }
  });
  for (const stream of [false, true]) it(`public Chat projected custom choice requires independent named authority (stream=${stream})`, async () => {
    for (const state of ['EXACT', 'UNPROVEN', 'LOSS_REQUIRED'] as const) for (const fidelity of ['strict', 'best_effort'] as const) for (const approval of [false, true]) {
      const probe = fixture([state, 'EXACT', 'EXACT', 'EXACT', 'EXACT'], approval, { custom: true, client: 'openai.chat-completions' });
      const body = { model: probe.address.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }],
        tools: [{ type: 'custom', custom: { name: 'lookup' } }], tool_choice: { type: 'custom', custom: { name: 'lookup' } } };
      const decoded = decodeChatRequest(body);
      const request = { ...withChatPublicIngress(decodeChatSdkRequest(decoded.request), body), fidelity };
      const decisions: FidelityDecision[] = [];
      const run = async () => {
        const context = { ...executionContext(), onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } };
        if (stream) { for await (const _packet of probe.engine.stream(probe.address, request, context)) { /* drain */ } }
        else await probe.engine.respond(probe.address, request, context);
      };
      // A named choice the member would lose is refused, approval or not: no loss can stand in for it.
      if (fidelity === 'best_effort' && state === 'EXACT') {
        await run();
        assert.equal(probe.counts.calls, 1);
        const losses = decisions.at(-1)!.degradations;
        assert.ok(losses.some((loss) => loss.code === 'provider.degradation.fixture-custom'));
        assert.equal(losses.some((loss) => loss.code === 'provider.degradation.tools.named_choice_unhonoured'), false);
      } else {
        await assert.rejects(run, (error: unknown) => fidelity === 'strict'
          ? error instanceof CompiledGroupError || error instanceof FidelityError
          : error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.toolChoice' && issue.feature === 'tools.named-function-choice'));
        assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
      }
      assert.deepEqual(request.toolChoice, { type: 'custom', name: 'lookup' });
    }
    const native = fixture(['UNPROVEN', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], false, { nativeCustom: true, client: 'openai.chat-completions' });
    const body = { model: native.address.publicModelId, messages: [{ role: 'user', content: 'Call lookup.' }], tools: [{ type: 'custom', custom: { name: 'lookup' } }], tool_choice: { type: 'custom', custom: { name: 'lookup' } } };
    const request = { ...withChatPublicIngress(decodeChatSdkRequest(decodeChatRequest(body).request), body), fidelity: 'strict' as const };
    if (stream) { for await (const _packet of native.engine.stream(native.address, request, executionContext())) { /* drain */ } }
    else await native.engine.respond(native.address, request, executionContext());
    assert.equal(native.counts.calls, 1);
    assert.deepEqual(native.dispatched[0]!.toolChoice, { type: 'custom', name: 'lookup' });
  });
  it('lowers a custom tool for a member on a wire without one only under that member\'s own approval', async () => {
    const states = ['EXACT', 'EXACT', 'EXACT', 'EXACT', 'EXACT'] as const;
    const strip = <T extends { readonly fidelityAdmission: { readonly degradationDecisions: readonly { readonly degradationId: string }[] } }>(operation: T): T => ({
      ...operation, fidelityAdmission: { ...operation.fidelityAdmission,
        degradationDecisions: operation.fidelityAdmission.degradationDecisions.filter((decision) => decision.degradationId !== 'fixture-custom') } });
    const run = (probe: ReturnType<typeof fixture>, source: typeof probe.source, fidelity: 'strict' | 'best_effort') => {
      // The fixture's Chat flag would make this pass even if the Messages check disappeared.
      const adapters = probe.setup.adapters;
      const setup = { ...probe.setup, adapters: { ...adapters, get(id: string) {
        const implementation = adapters.get(id);
        return implementation === undefined ? undefined : { ...implementation, resolveRequestGuard: () => createCompiledRequestGuard([], { customToolsAsStringFunctions: false }) };
      } } };
      const engine = new CompiledGroupEngine(source, setup, { ...enginePorts(), authentication: testStaticAuthentication(() => () => 'fixture-key') });
      return engine.respond(probe.address, { ...REQUEST, tools: [{ type: 'custom', name: 'lookup' }], fidelity }, executionContext());
    };
    assert.throws(() => fixture(states, true, { nativeCustom: true, native: 'anthropic.messages', client: 'openai.chat-completions' }),
      /admits tools\.custom-roundtrip on anthropic\.messages, which sends a custom tool as a string function, without that approximation reviewed for openai\.chat-completions/);
    const lone = fixture(states, true, { custom: true, native: 'anthropic.messages', client: 'openai.chat-completions' });
    const unapproved = reseal(lone.source, lone.source.deploymentGroups.map((group) => ({ ...group, operations: group.operations.map(strip) })),
      lone.source.deployments.map((deployment) => ({ ...deployment, operations: deployment.operations.map(strip) })));
    for (const fidelity of ['strict', 'best_effort'] as const) {
      await assert.rejects(run(lone, unapproved, fidelity), (error: unknown) => error instanceof CompiledGroupError || error instanceof FidelityError);
    }
    assert.equal(lone.counts.calls, 0);
    const pair = fixture(states, true, { custom: true, native: 'anthropic.messages', client: 'openai.chat-completions', members: 2 });
    const partial = reseal(pair.source, pair.source.deploymentGroups, pair.source.deployments.map((deployment) => deployment.deploymentId === 'fixture-member-1' ? deployment : { ...deployment, operations: deployment.operations.map(strip) }));
    await run(pair, partial, 'best_effort');
    assert.deepEqual(pair.attempted, ['fixture-member-1']);
  });
  for (const stream of [false, true]) it(`string-function lane refuses custom use without representation permission (stream=${stream})`, async () => {
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const probe = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], false, { nativeCustom: true, client: 'openai.chat-completions' });
      const adapters = probe.setup.adapters;
      const execution = { customToolsAsStringFunctions: true };
      const setup = { ...probe.setup, adapters: { ...adapters, get(id: string) {
        const implementation = adapters.get(id);
        return implementation === undefined ? undefined : { ...implementation,
          resolveRequestGuard: () => createCompiledRequestGuard([], execution),
        };
      } } };
      const engine = new CompiledGroupEngine(probe.source, setup, { ...enginePorts(), authentication: testStaticAuthentication(() => { probe.counts.credentials++; return () => 'fixture-key'; }) });
      // A registry change after binding cannot reclassify the captured encoder.
      execution.customToolsAsStringFunctions = false;
      for (const custom of [
        { tools: [{ type: 'custom' as const, name: 'lookup' }] },
        { toolChoice: { type: 'custom' as const, name: 'lookup' } },
        { input: [{ type: 'custom_tool_call' as const, id: 'item', callId: 'call', callIdSource: 'provider' as const, assistantMessageId: 'assistant', name: 'lookup', input: 'text' }] },
        { input: [{ type: 'custom_tool_call_output' as const, callId: 'call', output: 'text' }] },
        { instructions: [{ type: 'custom_tool_call' as const, id: 'item', callId: 'call', callIdSource: 'provider' as const, assistantMessageId: 'assistant', name: 'lookup', input: 'text' }] },
        { instructions: [{ type: 'custom_tool_call_output' as const, callId: 'call', output: 'text' }] },
      ]) {
        const request = { ...REQUEST, ...custom, fidelity };
        await assert.rejects(async () => {
          if (stream) { for await (const _ of engine.stream(probe.address, request, executionContext())) { /* drain */ } }
          else await engine.respond(probe.address, request, executionContext());
        }, (error: unknown) => error instanceof CompiledGroupError && error.message.includes('selected encoder requires approved custom tool representation loss'));
        assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
      }
    }
  });
  for (const stream of [false, true]) it(`custom instructions history reports its original representation path (stream=${stream})`, async () => {
    const ordinary: InputItem = { type: 'message', role: 'user', content: 'Continue.' };
    const call: InputItem = { type: 'custom_tool_call', id: 'item', callId: 'call', callIdSource: 'provider', assistantMessageId: 'assistant', name: 'lookup', input: 'text' };
    const output: InputItem = { type: 'custom_tool_call_output', callId: 'call', output: 'text' };
    const run = async (probe: ReturnType<typeof fixture>, request: CanonicalResponseRequest) => {
      const decisions: FidelityDecision[] = [];
      const context = { ...executionContext(), onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } };
      if (stream) { for await (const _ of probe.engine.stream(probe.address, request, context)) { /* drain */ } }
      else await probe.engine.respond(probe.address, request, context);
      return decisions.at(-1)!.degradations;
    };
    for (const history of [call, output]) {
      for (const fidelity of ['strict', 'best_effort'] as const) {
        const probe = fixture(['UNPROVEN', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], false, { custom: true, client: 'openai.chat-completions' });
        const request: CanonicalResponseRequest = { ...REQUEST, input: 'Continue.', instructions: [ordinary, ordinary, history], fidelity };
        if (fidelity === 'strict') {
          await assert.rejects(() => run(probe, request), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.instructions[2]' && issue.feature === 'custom tool'));
          assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
        } else {
          const losses = await run(probe, request);
          assert.deepEqual(losses.map(({ code, path, relatedPaths }) => ({ code, path, relatedPaths })), [
            { code: 'provider.degradation.fixture-custom', path: '$.instructions[2]', relatedPaths: ['$.tools'] },
          ]);
          assert.equal(probe.counts.calls, 1);
          assert.deepEqual(probe.dispatched[0]!.instructions, request.instructions);
        }
      }
      const native = fixture(['UNPROVEN', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], false, { nativeCustom: true, client: 'openai.chat-completions' });
      const request: CanonicalResponseRequest = { ...REQUEST, instructions: [ordinary, history], fidelity: 'strict' };
      assert.deepEqual(await run(native, request), []);
      assert.deepEqual(native.dispatched[0]!.instructions, request.instructions);
    }
    // Input wins when both carriers contain custom history, retaining its
    // original array index rather than an index in filtered/combined items.
    for (const [input, instructions, path] of [
      [[ordinary, call], [ordinary, ordinary, output], '$.input[1]'],
      [[ordinary, ordinary], [ordinary, output], '$.instructions[1]'],
    ] as const) {
      const probe = fixture(['UNPROVEN', 'EXACT', 'EXACT', 'EXACT', 'EXACT'], false, { custom: true, client: 'openai.chat-completions' });
      assert.deepEqual((await run(probe, { ...REQUEST, input, instructions, fidelity: 'best_effort' })).map((loss) => loss.path), [path]);
    }
  });
  for (const stream of [false, true]) for (const fallback of [false, true]) for (const site of ['member', 'analyzer']) it(`preserves attempted failure custody when a later candidate revalidation refuses: stream=${stream}, fallback=${fallback}, site=${site}`, async () => {
    const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT']);
    const strategy = { ...probe.source.routingStrategies[0]!, maximumNativeAttempts: 2 };
    const source = routedGroups(strategy, { source: probe.source, members: fallback ? ['A'] : ['A', 'B'],
      ...(fallback ? { fallback: 'B' } : {}) });
    const calls: string[] = [];
    const decisions: FidelityDecision[] = [];
    let selected = '';
    let refuseB = false;
    let selectedRequest: CanonicalResponseRequest | undefined;
    const original = probe.setup.adapters;
    const setup: CompileCompiledGroupsOptions = { ...probe.setup,
      adapters: { ...original, get(id) {
        const implementation = original.get(id);
        return implementation === undefined ? undefined : { ...implementation, createProvider({ deployment }: CompiledProviderFactoryInput) {
          const fail = (): never => {
            calls.push(deployment.deploymentId);
            throw new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503,
              provider: 'synthetic-provider', model: deployment.upstreamModelId, message: 'upstream unavailable' });
          };
          return defineProvider({ name: 'synthetic-provider', capabilities: [], async chat() { throw new Error('unused'); },
            analyzeRequest: (request, policy = 'strict') => {
              selected = deployment.deploymentId;
              selectedRequest = request;
              const refuses = site === 'analyzer' && refuseB && deployment.deploymentId === 'B';
              return { policy, fidelity: refuses ? 'unsupported' : 'native',
              issues: refuses ? [{ path: '$.input', feature: 'fixture', fidelity: 'unsupported', reason: 'candidate refused' }] : [],
              degradations: [], features: new Set() };
            },
            async invoke() { return fail(); }, async *streamEvents() { fail(); },
          });
        } };
      } },
      routingStrategies: { ...probe.setup.routingStrategies, get: (id, version) => id === strategy.routingStrategyId && version === strategy.routingStrategyVersion ? strategy : undefined },
    };
    const engine = new CompiledGroupEngine(source, setup, { ...enginePorts(), health: createHealthTracker() });
    const request = { ...REQUEST, ...requests[2], fidelity: 'best_effort' as const };
    const context = { ...executionContext(), onFidelityDecision: (decision: FidelityDecision) => {
      decisions.push(decision);
      if (selected === 'B') {
        refuseB = true;
        if (site === 'member') Object.assign(selectedRequest!, { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }] });
      }
    } };
    await assert.rejects(async () => {
      if (stream) for await (const _event of engine.stream(probe.address, request, context)) assert.fail('no public output');
      else await engine.respond(probe.address, request, context);
    }, (error: unknown) => {
      const data = extractRouterErrorData(error);
      assert.ok(data?.kind === 'Provider');
      assert.equal(data.statusCode, 503);
      assert.equal(data.message, 'upstream unavailable');
      assert.deepEqual(data.admittedFidelity, decisions[0]);
      assert.deepEqual(data.admittedFidelity?.degradations.map(({ code }) => code), ['provider.degradation.tools.parallel_false_unhonoured']);
      return true;
    });
    assert.deepEqual(calls, ['A']);
    assert.equal(refuseB, true);
    assert.equal(decisions.length, 2);
  });

  async function execute(probe: ReturnType<typeof fixture>, request: CanonicalResponseRequest, stream: boolean, expectedLosses: number) {
    let reported: FidelityDecision | undefined;
    const triggers = [typeof request.toolChoice === 'object', request.toolChoice === 'required',
      request.parallelToolCalls === false && (request.tools?.length ?? 0) > 0,
      request.text?.format?.type === 'json_object', request.text?.format?.type === 'json_schema'];
    const expected = expectedLosses === 0 ? [] : [
      { code: 'provider.degradation.tools.named_choice_unhonoured', path: '$.toolChoice', action: 'forward_unhonoured' },
      { code: 'provider.degradation.tools.required_choice_unhonoured', path: '$.toolChoice', action: 'forward_unhonoured' },
      { code: 'provider.degradation.tools.parallel_false_unhonoured', path: '$.parallelToolCalls', action: 'forward_unhonoured' },
      { code: 'provider.degradation.output.json_object_unhonoured', path: '$.text.format.type', action: 'forward_unhonoured' },
      { code: 'provider.degradation.output.json_schema_unhonoured', path: '$.text.format.type', action: 'forward_unhonoured' },
    ].filter((_control, index) => triggers[index]
      && probe.source.deployments[0]!.operations[0]!.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[index]!.behaviorContractId
        && binding.parameterBindings.some((parameter) => parameter.parameterDomainId === 'fixture.control.loss-required')));
    assert.equal(expected.length, expectedLosses);
    const tuples = (decision: FidelityDecision | undefined) => decision?.degradations.map(({ code, path, action }) => ({ code, path, action }));
    const context = { ...executionContext(), onFidelityDecision: (decision: FidelityDecision) => { reported = decision; } };
    if (stream) {
      const packets = [];
      for await (const packet of probe.engine.stream(probe.address, request, context)) packets.push(packet);
      assert.ok(packets.some((packet) => packet.fidelity !== undefined));
      for (const packet of packets) if (packet.fidelity !== undefined) assert.deepEqual(tuples(packet.fidelity), expected);
      if (request.toolChoice === 'required') assert.ok(packets.some((packet) => packet.event.type === 'response.completed' && packet.event.response.output.filter((item) => item.type === 'function_call').length === 2));
    } else {
      const result = await probe.engine.respond(probe.address, request, context);
      assert.equal(result.fidelity, reported); assert.equal(result.invocation?.fidelity, reported);
      assert.deepEqual(tuples(result.fidelity), expected);
      assert.deepEqual(tuples(result.invocation?.fidelity), expected);
      if (request.toolChoice === 'required') assert.equal(result.responses[0]!.output.filter((item) => item.type === 'function_call').length, 2);
    }
    assert.deepEqual(tuples(reported), expected);
    assert.equal(probe.counts.calls, 1);
    const sent = probe.dispatched[0]!;
    for (const key of ['toolChoice', 'parallelToolCalls', 'tools', 'text'] as const) assert.deepEqual(sent[key], request[key], key);
  }
  for (let index = 0; index < requests.length; index++) for (const state of ['EXACT', 'LOSS_REQUIRED', 'UNPROVEN'] as const) for (const fidelity of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
    it(`classifies ${index} by value, not presence: ${state} ${fidelity} stream=${stream}`, async () => {
      const states = CLASSIFIED_CHAT_CONTROLS.map((): 'EXACT' | 'LOSS_REQUIRED' | 'UNPROVEN' => 'EXACT'); states[index] = state;
      const probe = fixture(states);
      const request = { ...REQUEST, ...requests[index], fidelity };
      // A required or named choice the member would lose is refused under best effort too.
      if (state === 'EXACT' || state === 'LOSS_REQUIRED' && fidelity === 'best_effort' && !forcedChoice(index)) await execute(probe, request, stream, state === 'EXACT' ? 0 : 1);
      else {
        await assert.rejects(async () => { if (stream) { for await (const _packet of probe.engine.stream(probe.address, request, executionContext())) { /* drain */ } } else await probe.engine.respond(probe.address, request, executionContext()); },
          (error: unknown) => error instanceof FidelityError && error.issues.length === 1 && error.issues[0]!.path === CHAT_CONTROL_REQUIREMENTS[index]!.path);
        assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
      }
    });
  }
  it('aggregates parallel and object losses and parallel true removes only parallel', async () => {
    for (const stream of [false, true]) {
      const states = ['EXACT', 'EXACT', 'LOSS_REQUIRED', 'LOSS_REQUIRED', 'EXACT'] as const;
      const request = { ...REQUEST, tools, parallelToolCalls: false, ...requests[3], fidelity: 'strict' as const };
      const strict = fixture(states);
      await assert.rejects(async () => {
        if (stream) { for await (const _packet of strict.engine.stream(strict.address, request, executionContext())) { /* drain */ } }
        else await strict.engine.respond(strict.address, request, executionContext());
      }, (error: unknown) => error instanceof FidelityError && error.issues.length === 2
        && error.issues[0]!.path === '$.parallelToolCalls' && error.issues[1]!.path === '$.text.format.type');
      assert.deepEqual(strict.counts, { factories: 0, credentials: 0, calls: 0 });
      await execute(fixture(states), { ...request, fidelity: 'best_effort' }, stream, 2);
      await execute(fixture(states), { ...request, parallelToolCalls: true, fidelity: 'best_effort' }, stream, 1);
    }
  });
  it('requires loss approval for omitted and explicit best effort and preserves independent function admission', async () => {
    const unapproved = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], false);
    await assert.rejects(unapproved.engine.respond(unapproved.address, { ...REQUEST, ...requests[2], fidelity: 'best_effort' }, executionContext()));
    assert.deepEqual(unapproved.counts, { factories: 0, credentials: 0, calls: 0 });
    for (const stream of [false, true]) for (const mixedDefaults of [false, true]) {
      const approved = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true,
        mixedDefaults ? { mixedDefaults: true, members: 2 } : { defaultStrict: true });
      for (const fidelity of [undefined, 'strict'] as const) {
        const request = { ...REQUEST, ...requests[2], ...(fidelity === undefined ? {} : { fidelity }) };
        if (fidelity === undefined) {
          const unnamed = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true,
            mixedDefaults ? { mixedDefaults: true, members: 2 } : { defaultStrict: true });
          await execute(unnamed, request, stream, 1);
          continue;
        }
        const before = { ...approved.counts };
        await assert.rejects(async () => {
          if (stream) { for await (const _packet of approved.engine.stream(approved.address, request, executionContext())) { /* drain */ } }
          else await approved.engine.respond(approved.address, request, executionContext());
        }, (error: unknown) => error instanceof FidelityError && error.issues.length === 1
          && error.issues[0]!.feature === 'tools.parallel-calls-disabled'
          && error.issues[0]!.path === '$.parallelToolCalls'
          && error.issues[0]!.code === 'provider.degradation.tools.parallel_false_unhonoured');
        assert.deepEqual(approved.counts, before);
      }
      await execute(approved, { ...REQUEST, ...requests[2], fidelity: 'best_effort' }, stream, 1);
    }
    const probe = fixture(CLASSIFIED_CHAT_CONTROLS.map(() => 'EXACT'), true, { noTools: true });
    await assert.rejects(probe.engine.respond(probe.address, { ...REQUEST, ...requests[0] }, executionContext()));
    assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
  });
  it('missing authority cannot borrow a full reviewed loss tuple and forged carriers cannot authorize admission', async () => {
    const unknown = fixture(['EXACT', 'EXACT', 'UNPROVEN', 'EXACT', 'EXACT'], true, { extraApproval: 2 });
    await assert.rejects(unknown.engine.respond(unknown.address, { ...REQUEST, ...requests[2], fidelity: 'best_effort' }, executionContext()), FidelityError);
    assert.deepEqual(unknown.counts, { factories: 0, credentials: 0, calls: 0 });
    const loss = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT']);
    for (const boundary of ['deployment', 'group'] as const) {
      const source = structuredClone(loss.source);
      const operation = boundary === 'deployment' ? source.deployments[0]!.operations[0]! : singleWireOperation(source.deploymentGroups[0]!);
      operation.reviewedDegradationApprovals!.find((entry) => entry.action === 'forward_unhonoured')!.reportCarrierId = 'uninstalled-carrier';
      assert.throws(() => new CompiledGroupEngine(source, { ...loss.setup, validator: { validate: () => source } }, enginePorts()), CompiledGroupError);
    }
    assert.deepEqual(loss.counts, { factories: 0, credentials: 0, calls: 0 });
  });
  it('fails closed on forged execution tuples and malformed singleton authority with a bypassed validator', () => {
    const probe = fixture(CLASSIFIED_CHAT_CONTROLS.map(() => 'EXACT'));
    for (const key of ['providerDialectId', 'nativeOperationId', 'requestContractId', 'responseContractId', 'streamContractId', 'replayContractId'] as const) {
      const source = structuredClone(probe.source);
      source.deployments[0]!.operations[0]![key] = 'uninstalled';
      assert.throws(() => new CompiledGroupEngine(source, { ...probe.setup, validator: { validate: () => source } }, enginePorts()), CompiledGroupError, key);
    }
    const source = structuredClone(probe.source);
    source.deployments[0]!.operations[0]!.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === CLASSIFIED_CHAT_CONTROLS[0]!.behaviorContractId)!.parameterBindings.push({ parameterId: 'control.honoring', parameterDomainId: 'fixture.control.exact' });
    assert.throws(() => new CompiledGroupEngine(source, { ...probe.setup, validator: { validate: () => source } }, enginePorts()));
    assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
  });
  it('rejects retained loss permission contradicting exact classification at trusted admission', () => {
    const exact = fixture(CLASSIFIED_CHAT_CONTROLS.map(() => 'EXACT'));
    const loss = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT']);
    const decision = loss.source.deployments[0]!.operations[0]!.reviewedDegradationApprovals!.find((entry) => entry.action === 'forward_unhonoured')!;
    const source = structuredClone(exact.source);
    source.deployments[0]!.operations[0]!.reviewedDegradationApprovals!.push(decision);
    assert.throws(() => new CompiledGroupEngine(source, { ...exact.setup, validator: { validate: () => source } }, enginePorts()),
      (error: unknown) => error instanceof CompiledGroupError && String(error.cause).includes('contradicts'));
    assert.deepEqual(exact.counts, { factories: 0, credentials: 0, calls: 0 });
  });
  for (const stream of [false, true]) it(`one member's best-effort approval cannot authorize a Group loss (stream=${stream})`, async () => {
    const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 2 });
    const source = structuredClone(probe.source);
    const strict = { defaultMode: 'strict' as const, requestModes: ['strict' as const], degradationDecisions: [] };
    source.deployments[1]!.operations[0]!.fidelityAdmission = strict;
    delete source.deployments[1]!.operations[0]!.reviewedDegradationApprovals;
    singleWireOperation(source.deploymentGroups[0]!).fidelityAdmission = strict;
    delete singleWireOperation(source.deploymentGroups[0]!).reviewedDegradationApprovals;
    const sealed = seal('compiled-provider-configuration.v1', source);
    // The compiler would give this Group its best-effort member's union; a
    // Group stored narrower than that is not derived from its members, and
    // even past a bypassed validator it still binds every member.
    assert.throws(() => validateCompiledProviderConfiguration(sealed), /not derived from its members/);
    const engine = new CompiledGroupEngine(sealed, { ...probe.setup, validator: { validate: () => sealed } }, enginePorts());
    await assert.rejects(async () => {
      const request = { ...REQUEST, ...requests[2], fidelity: 'best_effort' as const };
      if (stream) for await (const _event of engine.stream(probe.address, request, executionContext())) { /* drain */ }
      else await engine.respond(probe.address, request, executionContext());
    }, FidelityError);
    assert.deepEqual(probe.counts, { factories: 0, credentials: 0, calls: 0 });
  });
  it('a strict member beside a best-effort member serves only what it admits itself, and a retry never moves a loss onto it', async () => {
    const twoMembers = (retry: boolean) => {
      const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 2, retry });
      const source = structuredClone(probe.source);
      const lenient = source.deployments[0]!.deploymentId;
      const strict = source.deployments[1]!.deploymentId;
      source.deployments[1]!.operations[0]!.fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
      delete source.deployments[1]!.operations[0]!.reviewedDegradationApprovals;
      const sealed = seal('compiled-provider-configuration.v1', source);
      // The strict member does not narrow the Group: it keeps the
      // best-effort member's decisions and default.
      assert.deepEqual(singleWireOperation(sealed.deploymentGroups[0]!).fidelityAdmission, singleWireOperation(probe.source.deploymentGroups[0]!).fidelityAdmission);
      assert.equal(singleWireOperation(sealed.deploymentGroups[0]!).fidelityAdmission.defaultMode, 'best_effort');
      assert.doesNotThrow(() => validateCompiledProviderConfiguration(sealed));
      return { probe, engine: new CompiledGroupEngine(sealed, probe.setup, enginePorts()), lenient, strict };
    };
    const lossy = { ...REQUEST, ...requests[2] };
    // A request that needs the loss, with or without naming a mode, reaches
    // only the best-effort member.
    for (const fidelity of [undefined, 'best_effort'] as const) {
      const { probe, engine, lenient } = twoMembers(false);
      await engine.respond(probe.address, { ...lossy, ...(fidelity === undefined ? {} : { fidelity }) }, executionContext());
      assert.deepEqual(probe.attempted, [lenient]);
    }
    // When that member fails, the retry never lands on the strict member.
    const failing = twoMembers(true);
    await assert.rejects(failing.engine.respond(failing.probe.address, { ...lossy, fidelity: 'best_effort' }, executionContext()));
    assert.ok(failing.probe.attempted.length > 0 && failing.probe.attempted.every((id) => id === failing.lenient));
    // A strict request that needs no loss reaches both, retrying onto the other.
    const exact = twoMembers(true);
    await exact.engine.respond(exact.probe.address, { ...REQUEST, fidelity: 'strict' }, executionContext());
    assert.deepEqual(new Set(exact.probe.attempted), new Set([exact.lenient, exact.strict]));
  });
  it('a Group that honours a control exactly never serves it through a member that would lose it', async () => {
    // Three members honour disabled parallel tool use exactly; the fourth, the
    // fixture's base deployment, can honour it only with a reported loss. The
    // Group binds the control EXACT, so that loss is not the Group's, and the
    // lossy member is skipped for the control while it still serves the rest.
    const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 4, mixed: true, mixedLossyBestEffort: true, exactGroup: true });
    const group = probe.source.deploymentGroups[0]!;
    const lossyId = group.deploymentIds.find((id) => !id.startsWith('fixture-member-'))!;
    assert.equal(group.deploymentIds[0], lossyId, 'the lossy member comes first');
    assert.ok(!singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === 'fixture-loss-2'), 'the Group does not carry the loss');
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const before = probe.attempted.length;
      const served = await probe.engine.respond(probe.address, { ...REQUEST, ...requests[2], fidelity }, executionContext());
      assert.notEqual(probe.attempted[before], lossyId, fidelity);
      assert.equal(served.fidelity?.degradations?.length ?? 0, 0, fidelity);
    }
    const before = probe.attempted.length;
    await probe.engine.respond(probe.address, { ...REQUEST, fidelity: 'best_effort' }, executionContext());
    assert.equal(probe.attempted[before], lossyId, 'it still serves a request without the control');
  });
  it('passes over a member that would lose what its catalogue entry does not let it lose', async () => {
    const request = { ...REQUEST, metadata: { team: 'fixture' }, fidelity: 'best_effort' as const };
    const exact = ['EXACT', 'EXACT', 'EXACT', 'EXACT', 'EXACT'] as const;
    for (const stream of [false, true]) {
      const some = fixture(exact, true, { members: 2, losesMetadata: 'first' });
      await execute(some, request, stream, 0);
      const none = fixture(exact, true, { members: 2, losesMetadata: 'every' });
      await assert.rejects(execute(none, request, stream, 0), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.metadata');
      assert.equal(none.counts.calls, 0);
    }
  });
  it('holds a JSON schema to reviewed authority on a wire whose adapter classifies no other control', async () => {
    const schema = { ...REQUEST, ...requests[4] };
    for (const stream of [false, true]) {
      const unreviewed = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'UNPROVEN'], true, { unclassifiedWire: true });
      for (const fidelity of ['strict', 'best_effort'] as const) {
        await assert.rejects(async () => {
          if (stream) for await (const _packet of unreviewed.engine.stream(unreviewed.address, { ...schema, fidelity }, executionContext())) assert.fail('no output');
          else await unreviewed.engine.respond(unreviewed.address, { ...schema, fidelity }, executionContext());
        }, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'provider.degradation.output.json_schema_unhonoured'), fidelity);
      }
      assert.deepEqual(unreviewed.counts, { factories: 0, credentials: 0, calls: 0 });
      await unreviewed.engine.respond(unreviewed.address, { ...REQUEST, ...requests[3], fidelity: 'strict' }, executionContext());
      assert.equal(unreviewed.counts.calls, 1);

      const ignored = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'LOSS_REQUIRED'], true, { unclassifiedWire: true });
      await assert.rejects(() => ignored.engine.respond(ignored.address, { ...schema, fidelity: 'strict' }, executionContext()), FidelityError);
      assert.equal(ignored.counts.calls, 0);
      await execute(ignored, { ...schema, fidelity: 'best_effort' }, stream, 1);
    }
  });
  it('sends a JSON schema to the member that honours it before one that would forward it unhonoured', async () => {
    for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) {
      const probe = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'LOSS_REQUIRED'], true, { members: 2, mixed: true, mixedLossyBestEffort: true, exactGroup: true, schemaExact: true, unclassifiedWire: true });
      const group = probe.source.deploymentGroups[0]!;
      const lossyId = group.deploymentIds.find((id) => !id.startsWith('fixture-member-'))!;
      assert.equal(group.deploymentIds[0], lossyId, 'the lossy member comes first');
      const request = { ...REQUEST, ...requests[4], fidelity };
      let decision: FidelityDecision | undefined;
      const context = { ...executionContext(), onFidelityDecision: (value: FidelityDecision) => { decision = value; } };
      if (stream) for await (const _packet of probe.engine.stream(probe.address, request, context)) { /* exhaust */ }
      else await probe.engine.respond(probe.address, request, context);
      assert.deepEqual(probe.dispatched.map((sent) => sent.model), ['fixture-upstream-1'], `${fidelity} stream=${stream}`);
      assert.deepEqual(decision?.degradations ?? [], []);
      assert.deepEqual(probe.dispatched[0]!.text, request.text);
    }
  });
  it('a reviewed schema loss is disclosed identically under implicit and explicit best effort and refused in strict', async () => {
    const probe = fixture(['EXACT', 'EXACT', 'EXACT', 'EXACT', 'LOSS_REQUIRED'], true, { members: 2 });
    const source = structuredClone(probe.source);
    const permissionOnly = source.deploymentGroups[0]!.deploymentIds[0]!;
    const operation = source.deployments.find((deployment) => deployment.deploymentId === permissionOnly)!.operations[0]!;
    for (const decision of [...operation.fidelityAdmission.degradationDecisions, ...operation.reviewedDegradationApprovals!]) {
      if (decision.action === 'forward_unhonoured') decision.defaultEligible = false;
    }
    const engine = new CompiledGroupEngine(source, { ...probe.setup, validator: { validate: () => source } }, enginePorts((id) => id === permissionOnly));
    const schema = { ...REQUEST, ...requests[4] };
    await assert.rejects(engine.respond(probe.address, { ...schema, fidelity: 'strict' }, executionContext()));
    assert.equal(probe.counts.calls, 0);
    const implicit = await engine.respond(probe.address, schema, executionContext());
    const explicit = await engine.respond(probe.address, { ...schema, fidelity: 'best_effort' }, executionContext());
    assert.deepEqual(probe.attempted, [permissionOnly, permissionOnly]);
    assert.deepEqual(implicit.fidelity?.degradations.map((degradation) => degradation.code), ['provider.degradation.output.json_schema_unhonoured']);
    assert.deepEqual(implicit.fidelity, explicit.fidelity);
  });
  it('a retry never loses what a best-effort request\'s first attempt did not', async () => {
    // A best-effort member serves the control only with a reported loss, and
    // two strict members serve it exactly. A retry goes only to a member that
    // loses nothing the first attempt did not.
    for (const lossyFirst of [false, true]) {
      const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 3, mixed: true, mixedLossyBestEffort: true, retry: true });
      const source = structuredClone(probe.source);
      // The fixture's base deployment keeps the lossy control; its added members are exact.
      const lossyId = source.deploymentGroups[0]!.deploymentIds.find((id) => !id.startsWith('fixture-member-'))!;
      const exactIds = source.deploymentGroups[0]!.deploymentIds.filter((id) => id !== lossyId);
      source.deploymentGroups[0]!.deploymentIds = lossyFirst ? [lossyId, ...exactIds] : [...exactIds, lossyId];
      const sealed = seal('compiled-provider-configuration.v1', source);
      // The fixture fails the first provider it creates; spend that here so
      // only the member chosen below fails.
      probe.attempted.push('unused');
      // The first member in order fails retryably; every other member answers.
      const failing = sealed.deploymentGroups[0]!.deploymentIds[0]!;
      const served: string[] = [];
      const setup: CompileCompiledGroupsOptions = { ...probe.setup, validator: { validate: () => sealed }, adapters: { ...probe.setup.adapters, get(id) {
        const implementation = probe.setup.adapters.get(id);
        return implementation === undefined ? undefined : { ...implementation, createProvider: (input: CompiledProviderFactoryInput) => {
          if (input.deployment.deploymentId === failing) return provider(() => ({ kind: 'timeout' }));
          const client = implementation.createProvider(input);
          return { ...client, invoke: async (request, context) => { served.push(input.deployment.deploymentId); return client.invoke!(request, context); } };
        } };
      } } };
      // The ordered strategy tries members in the Group's order.
      const health = createHealthTracker();
      const engine = new CompiledGroupEngine(sealed, setup, { ...enginePorts(), health, authentication: testStaticAuthentication(() => () => 'fixture-key') });
      const request = { ...REQUEST, ...requests[2], fidelity: 'best_effort' as const };
      assert.deepEqual(new Set(engine.admittingDeploymentIds(probe.address, request)), new Set([lossyId, ...exactIds]));
      const { fidelity } = await engine.respond(probe.address, request, executionContext());
      // After the lossy member fails an exact one serves, and reports no loss.
      // After an exact member fails the other exact one serves, not the lossy one.
      assert.deepEqual(served, [exactIds[lossyFirst ? 0 : 1]]);
      assert.deepEqual(fidelity?.degradations ?? [], []);
    }
  });
  it('mixed E/L retry never dispatches to L after a deliberately failing exact candidate in asymmetric order', async () => {
    const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 3, mixed: true, retry: true });
    await probe.engine.respond(probe.address, { ...REQUEST, ...requests[2], fidelity: 'strict' }, executionContext());
    assert.equal(probe.attempted.length, 2);
    assert.deepEqual(probe.source.deploymentGroups[0]!.deploymentIds, ['fixture-member-2', 'fixture-member-1', 'synthetic-one-test-deployment']);
    assert.deepEqual(probe.attempted, ['fixture-member-2', 'fixture-member-1']);
  });
  it('reports every setting a member refuses in one refusal, so following its advice for parallel_tool_calls: false meets no second refusal', async () => {
    const strict = { fidelity: 'strict' as const };
    const cases = [
      // A refused control beside a reasoning effort the model does not take.
      { states: ['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'] as const, control: requests[2]!, path: '$.parallelToolCalls', rest: { reasoning: { effort: 'high' as const } }, also: /reasoning effort \(\$\.reasoning\.effort\) is not supported by this model; omit it/ },
      // Another refused control beside a reasoning control the model does not take.
      { states: ['EXACT', 'EXACT', 'EXACT', 'UNPROVEN', 'EXACT'] as const, control: requests[3]!, path: '$.text.format.type', rest: { reasoning: { summary: 'auto' as const } }, also: /\$\.reasoning\.summary is not supported by this model; omit it/ },
    ];
    for (const { states, control, path, rest, also } of cases) {
      for (const approved of [false, true]) {
        const probe = fixture(states, approved);
        const request: CanonicalResponseRequest = { ...REQUEST, ...control, ...rest, ...strict };
        const refusals = [
          await probe.engine.respond(probe.address, request, executionContext()).then(() => undefined, (error: unknown) => error),
          await (async () => { for await (const _packet of probe.engine.stream(probe.address, request, executionContext())) { /* drain */ } })().then(() => undefined, (error: unknown) => error),
          await probe.engine.countTokens(probe.address, request, executionContext()).then(() => undefined, (error: unknown) => error),
        ];
        for (const refused of refusals) {
          assert.ok(refused instanceof FidelityError && refused.issues.some((issue) => issue.path === path), `${path}: ${String(refused)}`);
          const message = publicErrorFor(refused).message ?? '';
          assert.ok(message.includes(path), message);
          assert.match(message, also, 'the rest of the request\'s refusal is named too');
          assert.equal(message.match(new RegExp(also.source, 'gu'))?.length, 1, `each remedy once: ${message}`);
        }
        // Each refusal alone names only its own setting.
        const { reasoning: _reasoning, ...controlOnly } = request;
        const alone = await probe.engine.respond(probe.address, controlOnly, executionContext()).then(() => undefined, (error: unknown) => error);
        assert.doesNotMatch(publicErrorFor(alone).message ?? '', /reasoning/u);
        const withoutControl = { ...REQUEST, ...rest, ...strict };
        await assert.rejects(probe.engine.respond(probe.address, withoutControl, executionContext()), (error: unknown) => also.test(publicErrorFor(error).message ?? ''));
        assert.equal(probe.counts.calls, 0, 'no refusal reaches a provider');
      }
    }
    // A strict refusal best effort would serve keeps naming best effort beside the rest.
    const reviewed = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true);
    const named = await reviewed.engine.respond(reviewed.address, { ...REQUEST, ...requests[2], reasoning: { effort: 'high' }, ...strict }, executionContext()).then(() => undefined, (error: unknown) => error);
    assert.ok(named instanceof CompiledFidelityRefusal && named.publicReason === 'parallel-tool-calls-false-requires-best-effort');
    assert.match(publicErrorFor(named).message ?? '', /x-tokedex-fidelity-policy: best_effort.*or omit it; reasoning effort/u);
  });
  it('answers with the keyed member\'s refusal, not an unavailable model, when only members without keys would admit the request', async () => {
    // The base deployment can honour disabled parallel tool use only with a
    // loss that strict refuses; the two added members honour it exactly.
    const probe = fixture(['EXACT', 'EXACT', 'LOSS_REQUIRED', 'EXACT', 'EXACT'], true, { members: 3, mixed: true });
    const lossyId = probe.source.deploymentGroups[0]!.deploymentIds.find((id) => !id.startsWith('fixture-member-'))!;
    const request = { ...REQUEST, ...requests[2], fidelity: 'strict' as const };
    const engineWith = (ready: (deploymentId: string) => boolean) => new CompiledGroupEngine(probe.source, probe.setup, { ...enginePorts(ready),
      authentication: testStaticAuthentication(() => () => 'fixture-key', ({ deployment }: CompiledBindingIdentity) => ready(deployment.deploymentId)) });
    const run = async (engine: CompiledGroupEngine, stream: boolean) => {
      if (stream) { for await (const _packet of engine.stream(probe.address, request, executionContext())) { /* drain */ } }
      else await engine.respond(probe.address, request, executionContext());
    };
    for (const stream of [false, true]) {
      const before = { ...probe.counts };
      await assert.rejects(run(engineWith((id) => id === lossyId), stream), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.parallelToolCalls'));
      await assert.rejects(engineWith((id) => id === lossyId).countTokens(probe.address, request, executionContext()), (error: unknown) => error instanceof FidelityError);
      assert.deepEqual(probe.counts, before, 'the refusal reaches no provider');
      // With no keyed member the model is unavailable on this gateway.
      await assert.rejects(run(engineWith(() => false), stream), (error: unknown) => error instanceof CompiledModelUnavailableError
        && publicErrorFor(error).code === 'model_not_found');
      // A keyed member that admits the request still serves it.
      await run(engineWith((id) => id !== lossyId), stream);
      assert.equal(probe.counts.calls, before.calls + 1);
    }
  });
  it('installed and compiled Responses-labelled Chat tuple passes installation but semantic recognition rejects before activity', () => {
    const counts = { factories: 0, credentials: 0, calls: 0 };
    assert.throws(() => fixture(CLASSIFIED_CHAT_CONTROLS.map(() => 'UNPROVEN'), true, { mislabeled: true, counts }),
      (error: unknown) => error instanceof CompiledGroupError && String(error.cause).includes('Unknown fixture semantic execution tuple'));
    assert.deepEqual(counts, { factories: 0, credentials: 0, calls: 0 });
  });
});

function groupOf(target: CompiledPublicTarget): CompiledPublicGroup {
  assert.ok(target instanceof CompiledPublicGroup);
  return target;
}

let reviewedFixture: {
  readonly source: CompiledProviderConfiguration;
  readonly groupsById: ReadonlyMap<string, CompiledProviderConfiguration['deploymentGroups'][number]>;
} | undefined;

function reviewedConfiguration() {
  if (reviewedFixture === undefined) {
    const source = reviewedValidator.validate(testArtifact('compiled.v1.json'));
    reviewedFixture = { source, groupsById: new Map(source.deploymentGroups.map((group) => [group.groupId, group])) };
  }
  return reviewedFixture;
}

function reviewedOptions(onFactory?: () => void): CompileCompiledGroupsOptions {
  const registry = REGISTRIES.adapters;
  return {
    adapters: { ...registry, get(id) {
      const implementation = registry.get(id);
      return implementation === undefined ? undefined : { ...implementation, assertBinding(identity) {
        implementation.assertBinding(identity.deployment.deploymentId.endsWith(SECOND_ACCOUNT_SUFFIX)
          ? { ...identity, deployment: reviewedOriginalOf(identity.deployment) } : identity);
      }, createProvider(input) {
        onFactory?.();
        return implementation.createProvider(input);
      } };
    } },
    projections: REGISTRIES.projections,
    routingStrategies: { ...REGISTRIES.routingStrategies, get: (id, version) => (
      id === FALLBACK_WALK_STRATEGY.routingStrategyId && version === FALLBACK_WALK_STRATEGY.routingStrategyVersion
        ? FALLBACK_WALK_STRATEGY : REGISTRIES.routingStrategies.get(id, version)) },
    modelGroupStrategies: REGISTRIES.modelGroupStrategies,
    behaviors: REGISTRIES.behaviors,
    validator: reviewedValidator,
  };
}

function reseal(
  source: CompiledProviderConfiguration,
  groups: CompiledProviderConfiguration['deploymentGroups'],
  deployments: CompiledProviderConfiguration['deployments'] = source.deployments,
  projectionContracts: CompiledProviderConfiguration['projectionContracts'] = source.projectionContracts,
  routingStrategies: CompiledProviderConfiguration['routingStrategies'] = source.routingStrategies,
): CompiledProviderConfiguration {
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
  const groupsById = new Map(groups.map((group) => [group.groupId, group]));
  const modelGroups = source.modelGroups?.map((group) => ({
    ...group,
    clientDialects: group.clientDialects.map((dialect) => ({
      ...dialect,
      capabilities: dialect.capabilities.filter((capability) => dialect.candidates.every((candidate) =>
        groupsById.get(candidate.groupId)?.capabilities.includes(capability))),
    })),
  }));
  return reviewedValidator.validate(sealArtifact('compiled-provider-configuration.v1', {
    ...unsealed, deployments, deploymentGroups: groups, projectionContracts, routingStrategies,
    ...(modelGroups === undefined ? {} : { modelGroups }),
  }));
}

const SECOND_ACCOUNT_SUFFIX = '--second-account';

/**
 * The reviewed catalogue deployment a test-owned copy was made from. The copy
 * may differ only in the fields the credential rule compares.
 */
function reviewedOriginalOf(copy: CompiledBindingIdentity['deployment']): CompiledBindingIdentity['deployment'] {
  const reviewed = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const original = reviewed.deployments.find((deployment) => `${deployment.deploymentId}${SECOND_ACCOUNT_SUFFIX}` === copy.deploymentId)!;
  assert.deepEqual(copy, { ...original, deploymentId: copy.deploymentId, providerApiOrigin: copy.providerApiOrigin,
    providerTenantId: copy.providerTenantId, credentialResolverRef: copy.credentialResolverRef });
  return original;
}

/**
 * Adds a fallback Group to `groupId` whose one deployment copies the Group's
 * first deployment onto another ProviderTenant and credential.
 */
function withSecondAccountFallback(source: CompiledProviderConfiguration, groupId: string): CompiledProviderConfiguration {
  return withFallbackCopy(source, groupId, (original) => ({ providerTenantId: `${original.providerTenantId}-second`,
    credentialResolverRef: { ...original.credentialResolverRef, reference: `${original.credentialResolverRef.reference}_SECOND` } }));
}

type CompiledDeploymentEntry = CompiledProviderConfiguration['deployments'][number];

/**
 * Gives each named Group a second member: its first deployment copied onto
 * another ProviderTenant and credential (or as `vary` changes it), routed
 * in order with one attempt per member.
 */
function withSecondAccountMember(source: CompiledProviderConfiguration, groupIds: readonly string[],
  vary: (original: CompiledDeploymentEntry) => Partial<CompiledDeploymentEntry> = (original) => ({ providerTenantId: `${original.providerTenantId}-second`,
    credentialResolverRef: { ...original.credentialResolverRef, reference: `${original.credentialResolverRef.reference}_SECOND` } })): CompiledProviderConfiguration {
  // A fixture selection keeps only the strategies its Groups use.
  const ordered = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json')).routingStrategies
    .find((strategy) => strategy.routingStrategyId === 'routing.ordered.v1');
  assert.ok(ordered, 'the test catalogue needs the ordered routing strategy');
  const strategies = source.routingStrategies.some((strategy) => strategy.routingStrategyId === ordered.routingStrategyId)
    ? source.routingStrategies : [...source.routingStrategies, ordered];
  const copies = new Map<string, CompiledDeploymentEntry>();
  const groups = source.deploymentGroups.map((group) => {
    if (!groupIds.includes(group.groupId)) return group;
    const original = source.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!;
    const copy = copies.get(original.deploymentId) ?? { ...original, ...vary(original), deploymentId: `${original.deploymentId}${SECOND_ACCOUNT_SUFFIX}` };
    copies.set(original.deploymentId, copy);
    const deploymentIds = [original.deploymentId, copy.deploymentId];
    return { ...group, routingStrategy: ordered, deploymentIds, totalNativeAttemptCeiling: 2,
      routing: { ...group.routing, maxTotalNativeAttempts: 2 } };
  });
  return reseal(source, groups, [...source.deployments, ...copies.values()], source.projectionContracts, strategies);
}

/** Like withSecondAccountFallback, but the copy differs from the original only by `vary`. */
function withFallbackCopy(source: CompiledProviderConfiguration, groupId: string,
  vary: (original: CompiledDeploymentEntry) => Partial<CompiledDeploymentEntry>): CompiledProviderConfiguration {
  const reviewedRoot = source.deploymentGroups.find((group) => group.groupId === groupId)!;
  // The one-member fallback serves everything the Group selects, so it copies a member that does; that member
  // leads the root, so the walk reaches the original before its copy.
  const selected = singleWireOperation(reviewedRoot).effectiveBehaviorBindings.map((binding) => binding.behaviorContractId);
  const coversGroup = (deploymentId: string) => source.deployments.find((deployment) => deployment.deploymentId === deploymentId)!.operations
    .some((operation) => operation.operationId === singleWireOperation(reviewedRoot).operationId
      && selected.every((id) => operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === id)));
  const copied = reviewedRoot.deploymentIds.find(coversGroup) ?? reviewedRoot.deploymentIds[0]!;
  const deploymentIds = [copied, ...reviewedRoot.deploymentIds.filter((id) => id !== copied)];
  // Follow-up retries are not combined with cross-group fallback, so a root that retries follow-ups walks under
  // the fixture strategy that does not.
  const root = { ...reviewedRoot, deploymentIds,
    ...(reviewedRoot.routingStrategy.followUpRetry === undefined ? {} : { routingStrategy: FALLBACK_WALK_STRATEGY }) };
  const original = source.deployments.find((deployment) => deployment.deploymentId === copied)!;
  const copy = { ...original, ...vary(original), deploymentId: `${original.deploymentId}${SECOND_ACCOUNT_SUFFIX}` };
  const fallback = { ...root, groupId: `${groupId}-second-account`, publicModelId: `${root.publicModelId}-second-account`, deploymentIds: [copy.deploymentId],
    totalNativeAttemptCeiling: 1, routing: { ...root.routing, maxTotalNativeAttempts: 1 } };
  const groups = source.deploymentGroups.flatMap((group) => group.groupId !== groupId ? [group] : [{ ...root, routing: { ...root.routing,
    fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [fallback.groupId] }],
    maxRequestNativeAttempts: root.deploymentIds.length + 1 } }, fallback]);
  const key = (strategy: RoutingStrategy) => `${strategy.routingStrategyId}@${strategy.routingStrategyVersion}`;
  const strategies = [...new Map(groups.map((group) => [key(group.routingStrategy), group.routingStrategy])).values()]
    .sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0));
  return reseal(source, groups, [...source.deployments, copy], source.projectionContracts, strategies);
}

type RoutingStrategy = CompiledProviderConfiguration['routingStrategies'][number];

const ORDERED: RoutingStrategy = {
  routingStrategyId: 'routing.ordered.v1', routingStrategyVersion: '1.0.0', maximumNativeAttempts: 2,
  withinGroupRetryableFailureClasses: ['timeout', 'provider-unavailable'],
  fallbackEligibleFailureClasses: ['timeout', 'provider-unavailable'],
};

const SINGLE: RoutingStrategy = { ...ORDERED, routingStrategyId: 'routing.single.v1', maximumNativeAttempts: 1 };

/** A root Group of `members` sibling deployments, optionally with a one-member fallback Group. */
function routedGroups(strategy: RoutingStrategy, input: {
  readonly source?: CompiledProviderConfiguration;
  readonly members?: readonly string[];
  readonly maxTotalNativeAttempts?: number;
  readonly memberAttemptLimit?: number;
  readonly fallback?: string;
} = {}): CompiledProviderConfiguration {
  const source = input.source ?? compiled();
  const root = source.deploymentGroups[0]!;
  const template = source.deployments[0]!;
  const members = input.members ?? ['A', 'B'];
  const ids = [...members, ...(input.fallback === undefined ? [] : [input.fallback])];
  const deployments = ids.map((id) => ({ ...template, deploymentId: id,
    ...(input.memberAttemptLimit === undefined ? {} : { limits: { ...template.limits, maxNativeAttempts: input.memberAttemptLimit } }),
  }));
  const ceiling = input.maxTotalNativeAttempts ?? Math.min(members.length, strategy.maximumNativeAttempts);
  const fallbackGroupId = 'synthetic-fourth-fallback';
  const groups = [
    {
      ...root, routingStrategy: strategy, deploymentIds: [...members], totalNativeAttemptCeiling: ceiling,
      routing: {
        ...root.routing, maxTotalNativeAttempts: ceiling,
        ...(input.fallback === undefined ? {} : {
          fallbackRules: [
            { failureClassId: 'timeout' as const, fallbackGroupIds: [fallbackGroupId] },
            { failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [fallbackGroupId] },
          ],
          maxRequestNativeAttempts: ceiling + 1,
        }),
      },
    },
    ...(input.fallback === undefined ? [] : [{
      ...root, groupId: fallbackGroupId, publicModelId: 'synthetic-fourth-fallback', routingStrategy: strategy,
      deploymentIds: [input.fallback], totalNativeAttemptCeiling: 1, routing: { ...root.routing, maxTotalNativeAttempts: 1 },
    }]),
  ];
  return reseal(source, groups, deployments, source.projectionContracts, [strategy]);
}

/** The same configuration with each named deployment on that provider dialect, served by the `adapters` entry for it. */
function onWires(source: CompiledProviderConfiguration, dialects: Readonly<Record<string, string>>): CompiledProviderConfiguration {
  const deployments = source.deployments.map((deployment) => ({
    ...deployment,
    ...(dialects[deployment.deploymentId] === undefined ? {} : {
      trustedImplementationId: `${deployment.trustedImplementationId}.on.${dialects[deployment.deploymentId]}`,
      operations: deployment.operations.map((operation) => ({ ...operation, providerDialectId: dialects[deployment.deploymentId]! })),
    }),
  }));
  const groups = source.deploymentGroups.map((group) => {
    const members = group.deploymentIds.map((id) => deployments.find((deployment) => deployment.deploymentId === id)!);
    const wires = [...new Set(members.map((member) => member.operations[0]!.providerDialectId))];
    return { ...group, operations: wires.map((providerDialectId) => {
      const bound = new Set(members.flatMap((member) => member.operations.filter((operation) => operation.providerDialectId === providerDialectId))
        .flatMap((operation) => operation.effectiveBehaviorBindings).map((binding) => binding.behaviorContractId));
      const slice = group.operations[0]!;
      return { ...slice, providerDialectId, effectiveBehaviorBindings: slice.effectiveBehaviorBindings.filter((binding) => bound.has(binding.behaviorContractId)) };
    }) };
  });
  return reseal(source, groups, deployments, source.projectionContracts, source.routingStrategies);
}

function routedEngine(
  source: CompiledProviderConfiguration,
  create: (deploymentId: string) => ProviderClient,
  health?: HealthTracker,
  isReady?: (deploymentId: string) => boolean,
): CompiledGroupEngine {
  const base = options(source, (input) => create(input.deployment.deploymentId));
  return new CompiledGroupEngine(source, {
    ...base,
    routingStrategies: {
      routingStrategyRegistryContentDigest: base.routingStrategies.routingStrategyRegistryContentDigest,
      get: (id, version) => source.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
    },
  }, { ...enginePorts(isReady), ...(health === undefined ? {} : { health }) });
}

/** A provider whose every call waits on `gate` and is recorded by deployment. */
type HeldFailure = { readonly status: number; readonly subkind?: 'Authentication' | 'PermissionDenied' | 'ServerError'; readonly invalidResponse?: true; readonly credentialFault?: true; readonly body?: (model: string) => unknown };

// Provider clients classify every unmapped 4xx as BadRequest.
function heldFailure(outcome: HeldFailure, model: string): RouterError {
  return new RouterError({ kind: 'Provider', subkind: outcome.subkind ?? 'BadRequest', statusCode: outcome.status, provider: 'synthetic-provider', model, message: `HTTP ${outcome.status}`, ...(outcome.invalidResponse === true ? { invalidResponse: true } : {}), ...(outcome.credentialFault === true ? { credentialFault: true } : {}),
    ...(outcome.body === undefined && outcome.status !== 404 ? {} : {
      upstream: upstreamErrorBody(outcome.status, outcome.body === undefined ? '' : JSON.stringify(outcome.body(model)), [], model),
    }) });
}

function heldProvider(deploymentId: string, calls: string[], gate: Promise<void>, outcome: 'success' | 'timeout' | HeldFailure = 'success'): ProviderClient {
  return defineProvider({
    name: 'synthetic-provider', capabilities: [] as const,
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    },
    async invoke(request: CanonicalResponseRequest) {
      calls.push(deploymentId);
      await gate;
      if (outcome === 'timeout') {
        throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-provider', model: request.model, message: 'timeout' });
      }
      if (typeof outcome === 'object') throw heldFailure(outcome, request.model);
      return { responses: [response(request.model)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    },
    async *streamEvents(request: CanonicalResponseRequest) {
      calls.push(deploymentId);
      await gate;
      if (outcome === 'timeout') {
        throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-provider', model: request.model, message: 'timeout' });
      }
      if (typeof outcome === 'object') throw heldFailure(outcome, request.model);
      const id = `resp_${deploymentId}`;
      yield {
        responseIndex: 0, inputIndex: 0, candidateIndex: 0,
        event: { type: 'response.created', sequenceNumber: 0, responseId: id, response: { ...response(request.model), id, status: 'in_progress', completedAt: null, output: [] } },
      };
      yield {
        responseIndex: 0, inputIndex: 0, candidateIndex: 0,
        event: { type: 'response.completed', sequenceNumber: 1, responseId: id, response: { ...response(request.model), id } },
      };
    },
  });
}


describe('compiled member behavior admission', () => {
  it('rejects an oversized merged fidelity report before buffered, stream or count dispatch', async () => {
    const source = compiled();
    let calls = 0;
    const client = defineProvider({ name: 'oversized', capabilities: [],
      async chat() { throw new Error('unused'); },
      analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', degradations: [], features: new Set(),
        issues: [{ path: '$.input', feature: 'fixture', fidelity: 'native', reason: 'x'.repeat(8_000) }] }),
      async invoke() { calls++; return { responses: [response('fixture')], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }; },
      async *streamEvents() { calls++; throw new Error('unexpected stream'); },
      async countInputTokens() { calls++; return 1; },
    });
    const engine = new CompiledGroupEngine(source, options(source, () => client), enginePorts());
    await assert.rejects(engine.respond(ADDRESS, REQUEST, executionContext()), /response-header limit/);
    await assert.rejects(async () => { for await (const _packet of engine.stream(ADDRESS, REQUEST, executionContext())) { /* drain */ } }, /response-header limit/);
    await assert.rejects(engine.countTokens(ADDRESS, REQUEST, executionContext()), /response-header limit/);
    assert.equal(calls, 0);
  });

  for (const scope of ['omitted', 'none', 'low'] as const) it(`pairs same-identity member and Group parameter authority: ${scope}`, async () => {
    const wide = 'test.reasoning.wide';
    const narrow = 'test.reasoning.narrow';
    const registry = behaviorRegistry(wide);
    const { contentDigest: _digest, revision: _revision, ...body } = registry;
    const behaviors = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
      ...body,
      behaviorContracts: body.behaviorContracts.map((definition) => definition.behaviorContractId === 'behavior.chat.reasoning.v1'
        ? { ...definition, parameterRequirements: [{ parameterId: 'reasoning.effort', required: false }] } : definition),
      parameterDomains: [...body.parameterDomains.map((domain) => domain.parameterDomainId === wide
        ? { ...domain, domain: { kind: 'enum', values: ['none', 'low', 'high'] } } : domain),
      { parameterDomainId: narrow, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' }, domain: { kind: 'enum', values: ['none', ...(scope === 'low' ? ['low'] : [])] } }],
    }));
    const tenant = syntheticTenant(true, wide, true);
    const { contentDigest: _tenantDigest, revision: _tenantRevision, ...configuration } = tenant;
    const source = compileProviderConfiguration({
      catalogue: syntheticCatalogue(wide, true), adapterRegistry: adapterRegistry(wide, true), behaviorContractRegistry: behaviors,
      projectionContractRegistry: projectionRegistry(wide, true), routingStrategyRegistry: routingRegistry(),
      tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', { ...configuration,
        deploymentGroups: tenant.deploymentGroups.map((group) => ({ ...group, behaviorSelections: behaviorBindings(true, narrow, true)
          .map((binding) => scope === 'omitted' && binding.behaviorContractId === 'behavior.chat.reasoning.v1' ? { ...binding, parameterBindings: [] } : binding) })),
      })),
    });
    let factories = 0;
    let resolvers = 0;
    const base = options(source, () => { factories++; return provider(() => ({ kind: 'success' })); }, adapterRegistry(wide, true));
    const engine = new CompiledGroupEngine(source, base, { ...enginePorts(), authentication: testStaticAuthentication(() => { resolvers++; return () => 'fixture-key'; }) });
    const attempts = [
      (request: CanonicalResponseRequest) => engine.respond(ADDRESS, request, executionContext()),
      async (request: CanonicalResponseRequest) => { for await (const _packet of engine.stream(ADDRESS, request, executionContext())) { /* consume */ } },
      (request: CanonicalResponseRequest) => engine.countTokens(ADDRESS, request, executionContext()),
    ];
    for (const attempt of attempts) {
      await assert.rejects(attempt({ ...REQUEST, reasoning: { effort: 'high' } }));
    }
    assert.equal(factories, 0);
    assert.equal(resolvers, 0);
    if (scope !== 'omitted') {
      const result = await engine.respond(ADDRESS, { ...REQUEST, reasoning: { effort: scope === 'low' ? 'low' : 'none' },
        ...(scope === 'none' ? { tools: [{ type: 'function' as const, name: 'f', parameters: {} }] } : {}),
      }, { ...executionContext(), onFidelityDecision: (decision) => { assert.deepEqual(decision.degradations, []); } });
      assert.deepEqual(result.fidelity?.degradations, []);
      assert.equal(factories, 1);
    }
    if (scope === 'none') {
      // A domain of only `none` is no claim that tools need it stated: without
      // the member's reviewed pin, a tool request with no effort is served as sent.
      const result = await engine.respond(ADDRESS, { ...REQUEST, tools: [{ type: 'function' as const, name: 'f', parameters: {} }] },
        { ...executionContext(), onFidelityDecision: (decision) => { assert.deepEqual(decision.degradations, []); } });
      assert.deepEqual(result.fidelity?.degradations, []);
    }
  });

  it('preserves a narrower same-identity Group domain instead of borrowing its member domain', async () => {
    const wide = 'test.reasoning.wide';
    const narrow = 'test.reasoning.low';
    const registry = behaviorRegistry(wide);
    const { contentDigest: _digest, revision: _revision, ...body } = registry;
    const behaviors = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
      ...body, parameterDomains: [...body.parameterDomains.map((domain) => domain.parameterDomainId === wide ? { ...domain, domain: { kind: 'enum', values: ['low', 'high'] } } : domain),
        ...behaviorRegistry(narrow).parameterDomains.filter((domain) => domain.parameterDomainId === narrow)],
    }));
    const tenant = syntheticTenant(true, wide);
    const { contentDigest: _tenantDigest, revision: _tenantRevision, ...configuration } = tenant;
    const source = compileProviderConfiguration({
      catalogue: syntheticCatalogue(wide), adapterRegistry: adapterRegistry(wide), behaviorContractRegistry: behaviors,
      projectionContractRegistry: projectionRegistry(wide), routingStrategyRegistry: routingRegistry(),
      tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', { ...configuration,
        deploymentGroups: tenant.deploymentGroups.map((group) => ({ ...group, behaviorSelections: behaviorBindings(true, narrow) })),
      })),
    });
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => { factories++; return provider(() => ({ kind: 'success' })); }, adapterRegistry(wide)), enginePorts());
    await assert.rejects(engine.respond(ADDRESS, { ...REQUEST, reasoning: { effort: 'high' } }, executionContext()));
    assert.equal(factories, 0);
    await engine.respond(ADDRESS, { ...REQUEST, reasoning: { effort: 'low' } }, executionContext());
    assert.equal(factories, 1);
  });


  function mixed(narrow = false) {
    const domain = 'test.reasoning.low';
    const tenant = syntheticTenant(true, domain, true);
    const { contentDigest: _digest, revision: _revision, ...unsealed } = tenant;
    const deployment = tenant.deployments[0]!;
    const source = compileProviderConfiguration({
      catalogue: syntheticCatalogue(undefined, true),
      tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
        ...unsealed,
        deployments: ['tools', 'reasoning'].map((kind) => ({ ...deployment, deploymentId: kind,
          behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(true, undefined, kind === 'tools') }],
        })),
        deploymentGroups: tenant.deploymentGroups.map((group) => ({ ...group, deploymentIds: ['tools', 'reasoning'],
          behaviorSelections: behaviorBindings(true, undefined, true),
        })),
      })),
      adapterRegistry: adapterRegistry(domain, true), behaviorContractRegistry: behaviorRegistry(domain),
      projectionContractRegistry: projectionRegistry(domain, true), routingStrategyRegistry: routingRegistry(),
    });
    const imageSource = withImageMembers(source, ['reasoning']);
    if (!narrow) return imageSource;
    const { revision: _imageRevision, contentDigest: _imageDigest, ...body } = imageSource;
    return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
      ...body, deploymentGroups: body.deploymentGroups.map((group) => ({ ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'input.image'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.image-input.v1') }],
      })),
    }));
  }
  const tools = { ...REQUEST, tools: [{ type: 'function', name: 'test_function', parameters: { type: 'object' } }] } satisfies CanonicalResponseRequest;
  const reasoning: CanonicalResponseRequest = { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/image.png' } }] }] };
  const incapable = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest' || error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported';

  it('dispatches simple requests to their own capable member and refuses the complete conjunction in buffer and stream paths', async () => {
    const source = mixed();
    const calls: string[] = [];
    const engine = new CompiledGroupEngine(source, options(source, ({ deployment }) => heldProvider(deployment.deploymentId, calls, Promise.resolve()), adapterRegistry('test.reasoning.low', true)), enginePorts());
    let receipt: CompiledServingReceipt | undefined;
    await engine.respond(ADDRESS, tools, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
    await engine.respond(ADDRESS, reasoning, executionContext());
    for await (const _event of engine.stream(ADDRESS, reasoning, executionContext())) { /* consume */ }
    assert.deepEqual(calls, ['tools', 'reasoning', 'reasoning']);
    await assert.rejects(() => engine.respond(ADDRESS, { ...reasoning, tools: tools.tools }, executionContext()), incapable);
    await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, { ...reasoning, tools: tools.tools }, executionContext())) assert.fail('unexpected event'); }, incapable);
    assert.ok(receipt);
    await assert.rejects(() => engine.respond(ADDRESS, reasoning, { ...executionContext(), requiredServingReceipt: receipt! }), incapable);
    assert.deepEqual(calls, ['tools', 'reasoning', 'reasoning']);
  });





  // A two-host Group whose second host lacks one effort its first host has:
  // the Group binds the wide domain, and the narrow member is skipped, not
  // approximated, for the effort it lacks. The narrow member is authored
  // first, so a skip that spent an attempt would leave the wide one unreached.
  function narrowerHost(hosts: Readonly<Record<string, readonly string[]>> = { narrow: ['low', 'high', 'max'], wide: ['low', 'medium', 'high', 'max'] }) {
    const wide = 'test.reasoning.wide';
    const domainOf = (id: string) => id === 'wide' ? wide : `test.reasoning.${id}`;
    const registry = behaviorRegistry(wide);
    const { contentDigest: _behaviorDigest, revision: _behaviorRevision, ...behavior } = registry;
    const behaviors = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
      ...behavior,
      parameterDomains: [
        ...registry.parameterDomains.filter((domain) => domain.parameterDomainId !== wide),
        { parameterDomainId: wide, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' }, domain: { kind: 'enum', values: ['low', 'medium', 'high', 'max'] } },
        ...Object.entries(hosts).filter(([id]) => id !== 'wide').map(([id, values]) => (
          { parameterDomainId: domainOf(id), parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: [...values] } })),
      ],
    }));
    const tenant = syntheticTenant(true, wide);
    const { contentDigest: _tenantDigest, revision: _tenantRevision, ...configuration } = tenant;
    const base = compileProviderConfiguration({
      catalogue: syntheticCatalogue(wide),
      tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
        ...configuration,
        deployments: Object.keys(hosts).map((deploymentId) => ({ ...tenant.deployments[0]!, deploymentId,
          behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(true, domainOf(deploymentId)) }],
        })),
        deploymentGroups: tenant.deploymentGroups.map((group) => ({ ...group, deploymentIds: Object.keys(hosts) })),
      })),
      adapterRegistry: adapterRegistry(wide), behaviorContractRegistry: behaviors,
      projectionContractRegistry: projectionRegistry(wide), routingStrategyRegistry: routingRegistry(),
    });
    const root = base.deploymentGroups[0]!;
    const source = reseal(base, [{ ...root, routingStrategy: ORDERED, totalNativeAttemptCeiling: 2,
      routing: { ...root.routing, maxTotalNativeAttempts: 2 } }], base.deployments, base.projectionContracts, [ORDERED]);
    return (outcome: (id: string) => 'success' | 'timeout' = () => 'success', isReady: (id: string) => boolean = () => true) => {
      const calls: string[] = [];
      const factories: string[] = [];
      const base = options(source, ({ deployment }) => { factories.push(deployment.deploymentId); return heldProvider(deployment.deploymentId, calls, Promise.resolve(), outcome(deployment.deploymentId)); }, adapterRegistry(wide));
      const engine = new CompiledGroupEngine(source, { ...base, routingStrategies: {
        routingStrategyRegistryContentDigest: base.routingStrategies.routingStrategyRegistryContentDigest,
        get: (id, version) => source.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
      } }, enginePorts(isReady));
      return { engine, calls, factories };
    };
  }
  async function served(engine: CompiledGroupEngine, effort: string, streamed: boolean): Promise<void> {
    const request = { ...REQUEST, reasoning: { effort } } as CanonicalResponseRequest;
    if (streamed) for await (const _event of engine.stream(ADDRESS, request, executionContext())) { /* consume */ }
    else await engine.respond(ADDRESS, request, executionContext());
  }




  it('offers a setup default the efforts the members not fixed at max share, and keeps the shared efforts', () => {
    const profile = (hosts: Readonly<Record<string, readonly string[]>>, isReady?: (id: string) => boolean) =>
      narrowerHost(hosts)(undefined, isReady).engine.all()[0]!.clientProfile!;
    const mixed = { first: ['low', 'high', 'max'], second: ['low', 'medium', 'high', 'max'], fixed: ['max'] };
    const all = profile(mixed);
    assert.deepEqual([all.reasoningEfforts, all.sharedReasoningEfforts, all.setupReasoningEfforts], [['low', 'medium', 'high', 'max'], ['max'], ['low', 'high', 'max']]);
    // With only the member fixed at max enabled, there is nothing else to pick from.
    const alone = profile(mixed, (id) => id === 'fixed');
    assert.deepEqual([alone.reasoningEfforts, alone.sharedReasoningEfforts, alone.setupReasoningEfforts], [['max'], undefined, undefined]);
    // The other members share only max, so the setup keeps the shared efforts.
    const onlyMax = profile({ first: ['low', 'medium', 'max'], second: ['high', 'max'], fixed: ['max'] });
    assert.deepEqual([onlyMax.sharedReasoningEfforts, onlyMax.setupReasoningEfforts], [['max'], undefined]);
    // A member fixed at another effort keeps its shared effort for setups.
    const fixedMedium = profile({ first: ['low', 'medium', 'high', 'max'], fixed: ['medium'] });
    assert.deepEqual([fixedMedium.sharedReasoningEfforts, fixedMedium.setupReasoningEfforts], [['medium'], undefined]);
    // Members that share nothing narrow nothing to max: the setup has no shared effort to replace.
    const disjoint = profile({ first: ['low', 'medium', 'high'], fixed: ['max'] });
    assert.deepEqual([disjoint.sharedReasoningEfforts, disjoint.setupReasoningEfforts], [[], undefined]);
  });

  it('names the ready host’s efforts when all hosts refuse the requested effort', async () => {
    const run = narrowerHost({ first: ['low', 'high', 'max'], second: ['medium'] });
    const { engine, factories } = run(undefined, (id) => id === 'second');
    for (const call of [
      () => served(engine, 'none', false),
      () => served(engine, 'none', true),
      () => engine.countTokens(ADDRESS, { ...REQUEST, reasoning: { effort: 'none' } }, executionContext()),
    ]) await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof CompiledGroupError);
      assert.equal(error.publicReason, 'reasoning-effort-value-unadmitted');
      assert.deepEqual(error.publicValues, ['medium']);
      return true;
    });
    assert.deepEqual(factories, []);
  });

  it('fails an effort the only admitting host cannot serve, with no approximation and no dispatch to the narrower host', async () => {
    const run = narrowerHost();
    for (const streamed of [false, true]) {
      const unready = run(undefined, (id) => id !== 'wide');
      // The reachable host takes the rest of the request, so the refusal names the efforts it admits.
      await assert.rejects(() => served(unready.engine, 'medium', streamed), (error: unknown) => error instanceof CompiledGroupError
        && error.publicReason === 'reasoning-effort-value-unadmitted' && JSON.stringify(error.publicValues) === JSON.stringify(['low', 'high', 'max']));
      assert.deepEqual(unready.calls, []);
      assert.deepEqual(unready.factories, []);
      // The admitting host fails retryably and the Group has a second attempt
      // left: the narrower host still does not take it.
      const failing = run((id) => id === 'wide' ? 'timeout' : 'success');
      await assert.rejects(() => served(failing.engine, 'medium', streamed));
      assert.deepEqual(failing.calls, ['wide']);
      assert.ok(!failing.factories.includes('narrow'));
    }
  });


  it('keeps specialized admission when template-only members empty the discovery profile', async () => {
    const domain = 'test.reasoning.specialized';
    const tenant = syntheticTenant(true, domain);
    const { contentDigest: _digest, revision: _revision, ...configuration } = tenant;
    const build = (expanded: boolean) => {
      const members = expanded ? ['template-first', 'template-second', 'specialized'] : ['specialized'];
      const base = compileProviderConfiguration({
        catalogue: syntheticCatalogue(domain),
        tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
          ...configuration,
          deployments: members.map((deploymentId) => ({
            ...tenant.deployments[0]!, deploymentId,
            behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(true,
              deploymentId === 'specialized' ? domain : undefined) }],
            limits: { maxNativeAttempts: 1, ...(deploymentId === 'specialized'
              ? { contextWindowTokens: 100_000, maxOutputTokens: 2_000 } : {}) },
          })),
          deploymentGroups: tenant.deploymentGroups.map((group) => ({ ...group, deploymentIds: members })),
        })),
        adapterRegistry: adapterRegistry(domain), behaviorContractRegistry: behaviorRegistry(domain),
        projectionContractRegistry: projectionRegistry(domain), routingStrategyRegistry: routingRegistry(),
      });
      const root = base.deploymentGroups[0]!;
      const ceiling = expanded ? 2 : 1;
      return reseal(base, [{ ...root, routingStrategy: ORDERED, totalNativeAttemptCeiling: ceiling,
        routing: { ...root.routing, maxTotalNativeAttempts: ceiling } }], base.deployments, base.projectionContracts, [ORDERED]);
    };
    const original = build(false);
    const expanded = build(true);
    const run = (source: CompiledProviderConfiguration, isReady = (_id: string) => true, timeout = false) => {
      const calls: string[] = [];
      const factories: string[] = [];
      const base = options(source, ({ deployment }) => {
        factories.push(deployment.deploymentId);
        return heldProvider(deployment.deploymentId, calls, Promise.resolve(), timeout ? 'timeout' : 'success');
      }, adapterRegistry(domain));
      const engine = new CompiledGroupEngine(source, { ...base, routingStrategies: {
        routingStrategyRegistryContentDigest: base.routingStrategies.routingStrategyRegistryContentDigest,
        get: (id, version) => source.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
      } }, enginePorts(isReady));
      return { engine, calls, factories };
    };
    const before = run(original);
    const after = run(expanded);
    assert.deepEqual(before.engine.all()[0]!.clientProfile, {
      providerDialectIds: ['synthetic-one.chat'], functionTools: false, reasoningEfforts: ['low'], reasoningModes: [],
      fidelityModes: ['strict'], contextWindowTokens: 100_000, maxOutputTokens: 2_000,
    });
    // The specialized member still offers its effort; the members without limits empty the advertised limits.
    assert.deepEqual(after.engine.all()[0]!.clientProfile, {
      providerDialectIds: ['synthetic-one.chat'], functionTools: false, reasoningEfforts: ['low'], sharedReasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'],
    });
    const isolated = run(expanded, (id) => id === 'specialized').engine.all()[0]!;
    assert.deepEqual(isolated.clientProfile, before.engine.all()[0]!.clientProfile);
    assert.equal(isolated.contextWindowTokens, 100_000);
    assert.deepEqual(after.engine.admittingDeploymentIds(ADDRESS, REQUEST), ['template-first', 'template-second', 'specialized']);
    assert.deepEqual(after.engine.admittingDeploymentIds(ADDRESS, { ...REQUEST, reasoning: { effort: 'low' } }), ['specialized']);
    assert.deepEqual([before.calls, before.factories, after.calls, after.factories], [[], [], [], []]);
    for (const streamed of [false, true]) {
      const send = async (engine: CompiledGroupEngine, specialized: boolean) => {
        const request: CanonicalResponseRequest = specialized ? { ...REQUEST, reasoning: { effort: 'low' } } : REQUEST;
        if (streamed) for await (const _event of engine.stream(ADDRESS, request, executionContext())) { /* drain */ }
        else await engine.respond(ADDRESS, request, executionContext());
      };
      for (const source of [original, expanded]) {
        const specialized = run(source);
        await send(specialized.engine, true);
        assert.deepEqual(specialized.calls, ['specialized']);
        assert.deepEqual(specialized.factories, ['specialized']);
      }
      for (const member of ['template-first', 'template-second']) {
        const plain = run(expanded, (id) => id === member);
        await send(plain.engine, false);
        assert.deepEqual(plain.calls, [member]);
      }
      const unready = run(expanded, (id) => id !== 'specialized');
      // The reachable members bind no effort: the effort is refused, naming none, and never dropped.
      await assert.rejects(send(unready.engine, true), (error: unknown) => error instanceof CompiledGroupError
        && error.publicReason === 'reasoning-effort-value-unadmitted' && error.publicValues === undefined);
      assert.deepEqual([unready.calls, unready.factories], [[], []]);
      const failingSpecialized = run(expanded, undefined, true);
      await assert.rejects(send(failingSpecialized.engine, true));
      assert.deepEqual(failingSpecialized.calls, ['specialized'], 'a retry must not use an unqualified template');
      assert.deepEqual(failingSpecialized.factories, ['specialized']);
      const failingPlain = run(expanded, undefined, true);
      await assert.rejects(send(failingPlain.engine, false));
      assert.equal(failingPlain.calls.length, 2, 'the third eligible member does not extend the two-attempt ceiling');
      assert.equal(new Set(failingPlain.calls).size, 2, 'a retry crosses eligible members');
    }
  });

});

function withImageMembers(source: CompiledProviderConfiguration, capable: readonly string[]): CompiledProviderConfiguration {
  return withInputMembers(source, capable, 'image');
}

function withFileMembers(source: CompiledProviderConfiguration, capable: readonly string[]): CompiledProviderConfiguration {
  return withInputMembers(source, capable, 'file');
}

function withInputMembers(source: CompiledProviderConfiguration, capable: readonly string[], modality: 'image' | 'file' | 'audio' | 'video'): CompiledProviderConfiguration {
  const { contentDigest: _digest, revision: _revision, ...body } = source;
  const capabilityId = `input.${modality}`;
  const binding = { behaviorContractId: `behavior.chat.${modality}-input.v1`, parameterBindings: [] };
  const definition = {
    behaviorContractId: binding.behaviorContractId, capabilityId,
    semanticOperationId: 'chat.completions', phase: 'request', area: 'conversation',
    parameterRequirements: [], requiredBehaviorContractIds: [],
  } as const;
  // Explicit fixture policy grants the input at each already trusted chat Endpoint;
  // the compiled selections below only remove it from individual members.
  const trusted = fixtureCapabilityAuthority(source);
  const declarations = new Map(source.deployments.map((deployment) => {
    const declaration = trusted.getUpstreamCapability(deployment.providerApiId, deployment.upstreamModelId)!;
    return [JSON.stringify([declaration.providerApiId, declaration.upstreamModelId]), {
      ...declaration, routes: declaration.routes.map((route) => ({ ...route,
        behaviorBindings: [...route.behaviorBindings, ...(route.operationId === 'chat.completions' ? [binding] : [])],
      })),
    }] as const;
  }));
  const registry = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    schemaVersion: 'behavior-contract-registry-snapshot.v1', revisionInputs: { authorityRevision: `${modality}-member-fixture` },
    upstreamCapabilities: [...declarations.values()],
    behaviorContracts: [...source.behaviorContractDefinitions, definition], parameterDomains: source.parameterDomainDefinitions,
  }));
  registerFixtureBehaviorAuthority(registry, trusted);
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    revisionInputs: { ...source.revisionInputs, behaviorContractRegistry: { contentDigest: registry.contentDigest, revision: registry.revision } },
    behaviorContractDefinitions: [...source.behaviorContractDefinitions, definition],
    deployments: source.deployments.map((deployment) => ({ ...deployment,
      operations: deployment.operations.map((operation) => ({ ...operation,
        effectiveBehaviorBindings: [...operation.effectiveBehaviorBindings, ...(capable.includes(deployment.deploymentId) ? [binding] : [])],
      })),
    })),
    deploymentGroups: source.deploymentGroups.map((group) => ({ ...group,
      capabilities: [...group.capabilities, ...(group.deploymentIds.some((id) => capable.includes(id)) ? [capabilityId] : [])].sort(),
      projectionContract: { ...group.projectionContract, behaviorCeiling: [...group.projectionContract.behaviorCeiling, binding] },
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, ...(group.deploymentIds.some((id) => capable.includes(id)) ? [binding] : [])].sort((a, b) => a.behaviorContractId.localeCompare(b.behaviorContractId)) }],
    })),
    projectionContracts: source.projectionContracts.map((projection) => ({ ...projection, behaviorCeiling: [...projection.behaviorCeiling, binding] })),
  }));
}

describe('compiled caller fidelity admission', () => {
  // Members A and B, then a one-member fallback Group C: a provider failure of
  // either class tries the other member and then C.
  const failing = (calls: string[]) => (id: string) => heldProvider(id, calls, Promise.resolve(), id === 'C' ? 'success' : 'timeout');
  const vetoes = () => [
    new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'caller', model: 'caller', message: 'caller veto: unavailable' }),
    new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'caller', model: 'caller', message: 'caller veto: timeout' }),
  ];
  const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };

  it('admits every attempt of a call that fails over to its fallback Group', async () => {
    const calls: string[] = [];
    const admitted: FidelityDecision[] = [];
    const engine = routedEngine(routedGroups(ORDERED, { fallback: 'C' }), failing(calls));
    await engine.respond(ADDRESS, REQUEST, { ...executionContext(), admitFidelity: (decision: FidelityDecision) => { admitted.push(decision); } });
    assert.deepEqual(calls, ['A', 'B', 'C']);
    assert.equal(admitted.length, 3);
  });

  for (const mode of ['respond', 'stream', 'count'] as const) it(`ends a ${mode} call on a provider-shaped veto, trying no other member or fallback Group`, async () => {
    for (const veto of vetoes()) {
      const calls: string[] = [];
      const admitted: FidelityDecision[] = [];
      const engine = routedEngine(routedGroups(ORDERED, { fallback: 'C' }), failing(calls));
      // Only the first attempt is refused: a call that moved on would dispatch.
      const context = { ...executionContext(), admitFidelity: (decision: FidelityDecision) => { admitted.push(decision); if (admitted.length === 1) throw veto; } };
      const call = mode === 'respond' ? engine.respond(ADDRESS, REQUEST, context)
        : mode === 'stream' ? drain(engine.streamProjected(ADDRESS, { ...REQUEST, stream: true }, context))
          : engine.countTokens(ADDRESS, REQUEST, context);
      await assert.rejects(call, (error: unknown) => error === veto);
      assert.equal(admitted.length, 1, veto.message);
      assert.deepEqual(calls, [], veto.message);
    }
  });
});

describe('compiled image input admission', () => {
  const image = { type: 'input_image' as const, source: { type: 'url' as const, url: 'https://example.invalid/pixel.png' } };
  const imageRequest: CanonicalResponseRequest = { ...REQUEST, input: [{ type: 'message', role: 'user', content: [image] }] };
  const refuses = (error: unknown) => error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported';
  function source(capable: readonly string[], fallback?: string) {
    const base = routedGroups(ORDERED, { ...(fallback === undefined ? {} : { fallback }) });
    return withImageMembers(base, capable);
  }

  it('rejects a Group image selection over text-only members even with a pass-through validator', () => {
    const original = withImageMembers(compiled(true), []);
    assert.doesNotThrow(() => new CompiledGroupEngine(original, options(original), enginePorts()));
    const forged = structuredClone(original);
    const group = forged.deploymentGroups[0]!;
    singleWireOperation(group).effectiveBehaviorBindings.push({ behaviorContractId: 'behavior.chat.image-input.v1', parameterBindings: [] });
    singleWireOperation(group).effectiveBehaviorBindings.sort((a, b) => a.behaviorContractId.localeCompare(b.behaviorContractId));
    group.capabilities = [...group.capabilities, 'input.image'].sort();
    assert.throws(() => new CompiledGroupEngine(forged, {
      ...options(original), validator: { validate: (input) => input as CompiledProviderConfiguration },
    }, enginePorts()), (error: unknown) => error instanceof CompiledGroupError && error.message.includes(`Group ${group.groupId} exceeds its admitted member behavior union`));
  });

  it('names the uploaded file when its type is unknown and the host lacks image authority', async () => {
    const base = compiled(true, undefined, true);
    const engine = new CompiledGroupEngine(base, options(base, () => assert.fail('unexpected provider'), adapterRegistry(undefined, true)), enginePorts());
    const file = { type: 'input_file', source: { type: 'file_id', fileId: 'file-private' } } as const;
    const request: CanonicalResponseRequest = { ...REQUEST, input: [{ type: 'message', role: 'user', content: [file] }] };
    for (const run of [
      () => engine.respond(ADDRESS, request, executionContext()),
      () => engine.countTokens(ADDRESS, request, executionContext()),
      async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) assert.fail('unexpected event'); },
    ]) await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof CompiledInputModalityRefusal);
      assert.equal(publicErrorFor(error).message, `${ADDRESS.publicModelId} cannot accept this file reference on the available route. Supply the file inline with its media type.`);
      return true;
    });
    // An unrelated file must not obscure the actual image that failed.
    await assert.rejects(() => engine.respond(ADDRESS, { ...request, input: [{ type: 'message', role: 'user', content: [image, file] }] }, executionContext()), (error: unknown) => {
      assert.equal(publicErrorFor(error).message, `${ADDRESS.publicModelId} does not accept image input`);
      return true;
    });
  });

  it('refuses images and tool-result images before constructing any upstream, including streams and counts', async () => {
    let factories = 0;
    const base = compiled(true, undefined, true);
    const engine = new CompiledGroupEngine(base, options(base, () => { factories++; return heldProvider('unexpected', [], Promise.resolve()); }, adapterRegistry(undefined, true)), enginePorts());
    const requests: CanonicalResponseRequest[] = [imageRequest,
      { ...REQUEST, input: 'text', instructions: imageRequest.input as InputItem[] },
      ...(['input_audio', 'input_video'] as const).map((type): CanonicalResponseRequest => ({ ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ type, source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }] }] })),
      { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ type: 'input_audio', format: 'image/png', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }] },
      { ...REQUEST, input: [{ type: 'message', role: 'assistant', assistantMessageId: 'binary-history', content: [{ type: 'output_media', modality: 'video', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }] }] },
      { ...REQUEST, input: [{ type: 'function_call_output', callId: 'call-1', output: [image] }] },
      { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }] }] },
      { ...REQUEST, input: [{ type: 'message', role: 'assistant', assistantMessageId: 'image-history', content: [{ type: 'output_media', modality: 'image', source: image.source }] }] },
    ];
    for (const request of requests) {
      await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), refuses);
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) { assert.fail('no event before refusal'); } }, refuses);
      await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), refuses);
    }
    assert.equal(factories, 0);
  });

  it('requires image and file support for files of unknown type, file support alone for a URL declaring none or naming a PDF, and neither for opaque tool results', async () => {
    const sources: BinarySource[] = [
      { type: 'url', url: 'https://example.invalid/document.pdf' },
      { type: 'file_id', fileId: 'file-unknown' },
      { type: 'url', url: 'https://example.invalid/document.pdf', mediaType: null },
      ...['', '   ', 'application/octet-stream', ' APPLICATION/OCTET-STREAM '].flatMap((mediaType): BinarySource[] => [
        { type: 'url', url: 'https://example.invalid/document.pdf', mediaType },
        { type: 'file_id', fileId: 'file-unknown', mediaType },
        { type: 'base64', data: 'AA==', mediaType },
      ]),
    ];
    const calls: string[] = [];
    const base = compiled(true, undefined, true);
    const all = base.deployments.map((deployment) => deployment.deploymentId);
    const imageOnly = withImageMembers(base, all);
    const capableSource = withFileMembers(imageOnly, all);
    const incapable = new CompiledGroupEngine(base, options(base, () => heldProvider('A', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    const imageEngine = new CompiledGroupEngine(imageOnly, options(imageOnly, () => heldProvider('image', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    const capable = new CompiledGroupEngine(capableSource, options(capableSource, () => heldProvider('B', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    const fileAuthority = withFileMembers(base, all);
    const fileOnly = new CompiledGroupEngine(fileAuthority, options(fileAuthority, () => heldProvider('file', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    let undeclared = 0;
    for (const fileSource of sources) {
      const file = { type: 'input_file' as const, source: fileSource, filename: 'document.txt' };
      const histories: InputItem[][] = [
        [{ type: 'message', role: 'user', content: [file] }],
        [{ type: 'function_call_output', callId: 'call-1', output: [file] }],
      ];
      for (const input of histories) {
        const request = { ...REQUEST, input };
        await assert.rejects(() => incapable.respond(ADDRESS, request, executionContext()), refuses);
        await assert.rejects(async () => { for await (const _event of incapable.stream(ADDRESS, request, executionContext())) { assert.fail('unexpected event'); } }, refuses);
        await assert.rejects(() => incapable.countTokens(ADDRESS, request, executionContext()), refuses);
        await assert.rejects(() => imageEngine.respond(ADDRESS, request, executionContext()), refuses);
        // A URL that declares no type, or binary bytes at a .pdf path, is a
        // document; other files of unknown type may be images.
        if (fileSource.type === 'url' && ['', 'application/octet-stream'].includes((fileSource.mediaType ?? '').trim().toLowerCase())) {
          await fileOnly.respond(ADDRESS, request, executionContext());
          undeclared++;
        } else await assert.rejects(() => fileOnly.respond(ADDRESS, request, executionContext()), refuses);
        // The synthetic provider holds no uploaded files, so even an engine
        // with both authorities refuses a file ID, after its input checks.
        if (fileSource.type === 'file_id') {
          await assert.rejects(() => capable.respond(ADDRESS, request, executionContext()), (error: unknown) => error instanceof CompiledFidelityRefusal && error.issues[0]?.code === 'router.file_reference.incompatible_route');
        } else await capable.respond(ADDRESS, request, executionContext());
      }
    }
    assert.deepEqual(calls.filter((call) => call === 'B'), Array(sources.filter((source) => source.type !== 'file_id').length * 2).fill('B'));
    assert.equal(calls.filter((call) => call === 'file').length, undeclared);
    assert.equal(undeclared, 12);
    calls.length = 0;
    const controls: InputItem[][] = [
      [{ type: 'function_call_output', callId: 'call-1', output: JSON.stringify([{ type: 'input_file', source: sources[0] }, image]) }],
      ...['computer_call_output', 'custom_tool_call_output'].map((type): InputItem[] => [{ type: 'function_call_output', callId: 'call-1', output: JSON.stringify({ type, output: [image] }) }]),
    ];
    for (const input of controls) await incapable.respond(ADDRESS, { ...REQUEST, input }, executionContext());
    assert.deepEqual(calls, Array(controls.length).fill('A'));
    // This fixture admits function tools; custom results enter through prepared history.
    for (const output of [[{ type: 'input_file' as const, source: sources[0]! }], JSON.stringify([image, { type: 'input_file', source: sources[0] }])]) {
      const composition = options(base, () => heldProvider('custom', calls, Promise.resolve()), adapterRegistry(undefined, true));
      const engine = new CompiledGroupEngine(base, {
        ...composition,
        projections: {
          ...composition.projections,
          get: (id, version) => {
            const projection = composition.projections.get(id, version);
            return projection === undefined ? undefined : { ...projection, prepareCanonicalRequest: ({ request }) => ({ ...request, input: [{ type: 'custom_tool_call_output', callId: 'call-1', output }] }) };
          },
        },
      }, enginePorts());
      // Opaque JSON reaches the fixture's custom-tool behavior refusal, not image admission.
      if (typeof output === 'string') await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()), (error: unknown) => error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest');
      else await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()), refuses);
    }
    assert.deepEqual(calls, Array(controls.length).fill('A'));
  });

  it('refuses typed native messages disguised as opaque before dispatch', async () => {
    const calls: string[] = [];
    for (const discriminator of [{ type: 'message' }, {}]) for (const nativeType of ['message', 'reasoning'])
    for (const field of ['input', 'instructions'] as const) for (const capable of [[], ['B']]) {
      const request: CanonicalResponseRequest = { ...REQUEST, [field]: [{
        type: 'opaque', dialect: 'openai.responses', nativeType,
        data: { ...discriminator, role: 'user', content: [{ type: 'input_image', image_url: 'https://example.invalid/pixel.png' }] },
      }] };
      const engine = routedEngine(source(capable), (id) => heldProvider(id, calls, Promise.resolve()));
      const refused = (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'opaque-declaring-item';
      await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), refused);
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) { assert.fail('unexpected event'); } }, refused);
      await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), refused);
    }
    assert.deepEqual(calls, []);
  });

  it('refuses opaque computer and custom outputs by native type or payload discriminator before any upstream work', async () => {
    for (const type of ['computer_call_output', 'custom_tool_call_output'])
    for (const carrier of ['nativeType', 'payload', 'both'] as const)
    for (const field of ['input', 'instructions'] as const) for (const capable of [[], ['B']]) {
      const calls: string[] = [];
      const factories: string[] = [];
      const credentials: string[] = [];
      const request: CanonicalResponseRequest = { ...REQUEST, [field]: [{
        type: 'opaque', dialect: 'openai.responses', nativeType: carrier === 'payload' ? 'extension' : type,
        data: { ...(carrier === 'nativeType' ? {} : { type }), call_id: 'call-1',
          output: type === 'computer_call_output' ? { type: 'computer_screenshot', image_url: image.source.url } : [{ type: 'input_image', image_url: image.source.url }],
        },
      }] };
      const authority = source(capable);
      const composition = options(authority, ({ deployment }) => { factories.push(deployment.deploymentId); return heldProvider(deployment.deploymentId, calls, Promise.resolve()); });
      const engine = new CompiledGroupEngine(authority, {
        ...composition,
        routingStrategies: {
          routingStrategyRegistryContentDigest: composition.routingStrategies.routingStrategyRegistryContentDigest,
          get: (id, version) => authority.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
        },
      }, {
        ...enginePorts((id) => { credentials.push(`availability:${id}`); return true; }),
        authentication: testStaticAuthentication(({ deployment }) => { credentials.push(`resolve:${deployment.deploymentId}`); return () => { credentials.push('read'); return 'test-key'; }; }, ({ deployment }) => { credentials.push(`availability:${deployment.deploymentId}`); return true; }),
      });
      const refused = (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'opaque-declaring-item';
      await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), refused);
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) { assert.fail('unexpected event'); } }, refused);
      await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), refused);
      assert.deepEqual(factories, []);
      assert.deepEqual(credentials, []);
      assert.deepEqual(calls, []);
    }
  });

  it('checks prepared history, not only caller-authored input', async () => {
    const histories: CanonicalResponseRequest['input'][] = [imageRequest.input,
      [{ type: 'function_call_output', callId: 'call-1', output: [image] }],
      [{ type: 'custom_tool_call_output', callId: 'call-1', output: [image] }],
      [{ type: 'computer_call_output', callId: 'call-1', output: { source: image.source } }],
    ];
    for (const history of histories) for (const field of ['input', 'instructions'] as const) {
      const base = compiled(true, undefined, true);
      const composition = options(base, undefined, adapterRegistry(undefined, true));
      let factories = 0;
      const engine = new CompiledGroupEngine(base, {
        ...composition,
        adapters: adapters(adapterRegistry(undefined, true), () => { factories++; return heldProvider('unexpected', [], Promise.resolve()); }),
        projections: {
          ...composition.projections,
          get: (id, version) => {
            const projection = composition.projections.get(id, version);
            return projection === undefined ? undefined : { ...projection, prepareCanonicalRequest: ({ request }) => ({ ...request, [field]: history }) };
          },
        },
      }, enginePorts());
      await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()), refuses);
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, REQUEST, executionContext())) { assert.fail('no event before refusal'); } }, refuses);
      await assert.rejects(() => engine.countTokens(ADDRESS, REQUEST, executionContext()), refuses);
      assert.equal(factories, 0);
    }
  });

  it('filters mixed members without changing text routing or rerouting a pinned text-only continuation', async () => {
    const calls: string[] = [];
    const engine = routedEngine(source(['B']), (id) => heldProvider(id, calls, Promise.resolve()));
    let receipt: CompiledServingReceipt | undefined;
    await engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (selected) => { receipt = selected; } });
    assert.deepEqual(calls, ['A']);
    assert.ok(receipt);
    await assert.rejects(() => engine.respond(ADDRESS, imageRequest, { ...executionContext(), requiredServingReceipt: receipt! }), refuses);
    assert.deepEqual(calls, ['A']);
    await engine.respond(ADDRESS, imageRequest, executionContext());
    assert.deepEqual(calls, ['A', 'B']);
    for await (const _event of engine.stream(ADDRESS, imageRequest, executionContext())) { /* consume */ }
    assert.deepEqual(calls, ['A', 'B', 'B']);
  });

  it('cannot fall back from a capable member to a text-only deployment', async () => {
    for (const streamed of [false, true]) {
      const calls: string[] = [];
      const factories: string[] = [];
      const credentials: string[] = [];
      const engine = routedEngine(source(['A', 'B'], 'C'), (id) => { factories.push(id); return heldProvider(id, calls, Promise.resolve(), 'timeout'); }, undefined, (id) => { credentials.push(id); return true; });
      await assert.rejects(async () => {
        if (streamed) for await (const _event of engine.stream(ADDRESS, imageRequest, executionContext())) { /* consume */ }
        else await engine.respond(ADDRESS, imageRequest, executionContext());
      }, (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Timeout');
      assert.deepEqual(calls, ['A', 'B']);
      assert.ok(!factories.includes('C'));
      assert.ok(!credentials.includes('C'));
    }
  });

  it('does not borrow credentials from an incapable mixed member or misclassify unavailable pins', async () => {
    for (const pinnedCapable of [false, true]) for (const peerReady of [false, true]) for (const streamed of [false, true]) {
      let ready = true;
      const calls: string[] = [];
      const engine = routedEngine(source(pinnedCapable ? ['A'] : ['B']), (id) => heldProvider(id, calls, Promise.resolve()), undefined, (id) => ready || (peerReady && id === 'B'));
      let receipt: CompiledServingReceipt | undefined;
      await engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
      assert.ok(receipt);
      ready = false;
      const context = { ...executionContext(), requiredServingReceipt: receipt };
      await assert.rejects(async () => {
        if (streamed) for await (const _event of engine.stream(ADDRESS, imageRequest, context)) { assert.fail('no event before refusal'); }
        else await engine.respond(ADDRESS, imageRequest, context);
      }, pinnedCapable ? (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound' : refuses);
      assert.deepEqual(calls, ['A']);
    }
    const calls: string[] = [];
    const engine = routedEngine(source(['A']), (id) => heldProvider(id, calls, Promise.resolve()), undefined, (id) => id === 'B');
    for (const streamed of [false, true]) await assert.rejects(async () => {
      if (streamed) for await (const _event of engine.stream(ADDRESS, imageRequest, executionContext())) { /* consume */ }
      else await engine.respond(ADDRESS, imageRequest, executionContext());
    }, refuses);
    assert.deepEqual(calls, []);
  });

  it('reports the ready member’s refusal when every member refuses for a different reason', async () => {
    // The first member cannot take an image. Only the second is configured,
    // and it takes the image but refuses the requested output limit.
    const { contentDigest: _digest, revision: _revision, ...body } = source(['B']);
    body.deployments.find((deployment) => deployment.deploymentId === 'B')!.limits.maxOutputTokens = 10;
    const selected = sealArtifact('compiled-provider-configuration.v1', body);
    const engine = routedEngine(selected, () => assert.fail('unexpected provider'), undefined, (id) => id === 'B');
    const request = { ...imageRequest, maxOutputTokens: 11 };
    for (const run of [
      () => engine.respond(ADDRESS, request, executionContext()),
      () => engine.countTokens(ADDRESS, request, executionContext()),
      async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) assert.fail('unexpected event'); },
    ]) await assert.rejects(run, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.maxOutputTokens'));
  });

  it('reports the unavailable control when the ready member accepts the input', async () => {
    const { contentDigest: _digest, revision: _revision, ...body } = source(['A', 'B']);
    const ready = body.deployments.find((deployment) => deployment.deploymentId === 'A')!;
    ready.limits.maxOutputTokens = 10;
    const operation = ready.operations[0]!;
    operation.effectiveBehaviorBindings = operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.streaming.v1');
    const selected = sealArtifact('compiled-provider-configuration.v1', body);
    const engine = routedEngine(selected, () => assert.fail('unexpected provider'), undefined, (id) => id === 'A');
    await assert.rejects(async () => {
      for await (const _event of engine.stream(ADDRESS, imageRequest, executionContext())) assert.fail('unexpected event');
    }, (error: unknown) => {
      assert.match(publicErrorFor(error).message, /streaming/i);
      return true;
    });
    const tooLarge = { ...imageRequest, maxOutputTokens: 11 };
    for (const call of [() => engine.respond(ADDRESS, tooLarge, executionContext()), () => engine.countTokens(ADDRESS, tooLarge, executionContext())]) {
      await assert.rejects(call, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.maxOutputTokens'));
    }
  });

  it('skips an incapable fallback without constructing it and reaches a later capable sibling', async () => {
    for (const streamed of [false, true]) {
      const base = source(['B'], 'C');
      base.deployments.find((deployment) => deployment.deploymentId === 'C')!.limits.maxOutputTokens = 10;
      const fallback = base.deploymentGroups[1]!;
      const root = base.deploymentGroups[0]!;
      const plan = reseal(base, [
        { ...root, deploymentIds: ['B'], totalNativeAttemptCeiling: 1, routing: { ...root.routing, maxTotalNativeAttempts: 1, maxRequestNativeAttempts: 3, fallbackRules: [{ failureClassId: 'timeout', fallbackGroupIds: [fallback.groupId, 'capable-sibling'] }] } },
        fallback,
        { ...fallback, operations: root.operations, capabilities: root.capabilities, groupId: 'capable-sibling', publicModelId: 'capable-sibling', deploymentIds: ['D'] },
      ], [...base.deployments, { ...base.deployments[1]!, deploymentId: 'D' }]);
      const calls: string[] = [];
      const factories: string[] = [];
      const credentials: string[] = [];
      const engine = routedEngine(plan, (id) => { factories.push(id); return heldProvider(id, calls, Promise.resolve(), id === 'A' || id === 'B' ? 'timeout' : 'success'); }, undefined, (id) => { credentials.push(id); return true; });
      if (streamed) for await (const _event of engine.stream(ADDRESS, imageRequest, executionContext())) { /* consume */ }
      else await engine.respond(ADDRESS, imageRequest, executionContext());
      assert.deepEqual(calls, ['B', 'D']);
      assert.ok(!factories.includes('C'));
      assert.ok(!credentials.includes('C'));
      calls.length = 0;
      const capped = { ...REQUEST, maxOutputTokens: 11 };
      if (streamed) for await (const _event of engine.stream(ADDRESS, capped, executionContext())) { /* consume */ }
      else await engine.respond(ADDRESS, capped, executionContext());
      assert.deepEqual(calls, ['B', 'D']);
      assert.ok(!factories.includes('C'));
      assert.ok(!credentials.includes('C'));
      calls.length = 0;
      if (streamed) for await (const _event of engine.stream(ADDRESS, REQUEST, executionContext())) { /* consume */ }
      else await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(calls, ['B', 'C']);
    }
  });
});




describe('compiled file input admission', () => {
  const pdf = { type: 'input_file' as const, filename: 'report.pdf', source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'AA==' } };
  const fileRequest: CanonicalResponseRequest = { ...REQUEST, input: [{ type: 'message', role: 'user', content: [pdf] }] };
  const refuses = (error: unknown) => error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported';
  // Any binary carrier that declares a document MIME carries a file; an image carrier needs image authority as well.
  const carrier = (part: object): CanonicalResponseRequest => ({ ...REQUEST, input: [{ type: 'message', role: 'user', content: [part as never] }] });
  const replay = (source: BinarySource): CanonicalResponseRequest => ({
    ...REQUEST, input: [{ type: 'message', role: 'assistant', assistantMessageId: 'file-history', content: [{ type: 'output_media', modality: 'file', source }] }],
  });
  const variable = (part: object): CanonicalResponseRequest => ({ ...REQUEST, prompt: { id: 'pmpt-1', variables: { report: part as never } } });
  const fileCarriers = [
    carrier({ type: 'input_audio', format: 'application/pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'AA==' } }),
    carrier({ type: 'input_audio', format: 'application/pdf', source: { type: 'url', url: 'https://files.test/report' } }),
    carrier({ type: 'input_video', source: { type: 'url', url: 'https://files.test/report', mediaType: 'text/plain' } }),
    replay(pdf.source),
    // A file that declares no type is a document, settled when it is read.
    replay({ type: 'url', url: 'https://files.test/report' }),
    variable({ type: 'input_audio', input_audio: { data: 'AA==', format: 'application/pdf' } }),
  ];
  const imageCarriers = [
    carrier({ type: 'input_image', source: pdf.source }),
    carrier({ type: 'input_image', source: { type: 'url', url: 'data:application/pdf;name=report.pdf;base64,AA==' } }),
    replay({ type: 'url', url: 'https://files.test/report', mediaType: 'application/octet-stream' }),
    variable({ type: 'input_image', image_url: 'data:application/pdf;base64,AA==' }),
    variable({ type: 'input_image', image_url: 'data:application/pdf;name=report.pdf;base64,AA==' }),
  ];

  it('refuses documents without file authority before constructing any upstream, including streams and counts', async () => {
    let factories = 0;
    const base = compiled(true, undefined, true);
    // Image authority alone does not admit a document.
    const imageOnly = withImageMembers(base, base.deployments.map((deployment) => deployment.deploymentId));
    const requests: CanonicalResponseRequest[] = [fileRequest,
      { ...REQUEST, input: 'text', instructions: fileRequest.input as InputItem[] },
      { ...REQUEST, input: [{ type: 'function_call_output', callId: 'call-1', output: [pdf] }] },
      ...['text/plain', 'text/csv', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].map((mediaType): CanonicalResponseRequest => ({
        ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ ...pdf, source: { ...pdf.source, mediaType } }] }],
      })),
      { ...REQUEST, prompt: { id: 'pmpt-1', variables: { report: { type: 'input_file', file_data: 'data:application/pdf;base64,AA==' } } } },
      ...fileCarriers, ...imageCarriers,
    ];
    for (const authority of [base, imageOnly]) {
      const engine = new CompiledGroupEngine(authority, options(authority, () => { factories++; return heldProvider('unexpected', [], Promise.resolve()); }, adapterRegistry(undefined, true)), enginePorts());
      for (const request of requests) {
        await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), refuses);
        await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) { assert.fail('no event before refusal'); } }, refuses);
        await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), refuses);
      }
    }
    assert.equal(factories, 0);
  });

  it('admits documents with file authority alone, and leaves image, audio and video files to their own modalities', async () => {
    const calls: string[] = [];
    const base = compiled(true, undefined, true);
    const fileOnly = withFileMembers(base, base.deployments.map((deployment) => deployment.deploymentId));
    const engine = new CompiledGroupEngine(fileOnly, options(fileOnly, () => heldProvider('file', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    await engine.respond(ADDRESS, fileRequest, executionContext());
    await engine.countTokens(ADDRESS, fileRequest, executionContext());
    // An image file needs image authority however its MIME is padded or cased.
    for (const mediaType of ['image/png', ' IMAGE/PNG ']) {
      await assert.rejects(() => engine.respond(ADDRESS, { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ ...pdf, source: { ...pdf.source, mediaType } }] }] }, executionContext()), refuses);
    }
    // An audio or video file needs that modality's authority, not file authority.
    for (const [mediaType, modality] of [['audio/wav', 'audio'], ['video/mp4', 'video']] as const) {
      await assert.rejects(() => engine.respond(ADDRESS, { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ ...pdf, source: { ...pdf.source, mediaType } }] }] }, executionContext()),
        (error: unknown) => error instanceof CompiledInputModalityRefusal && error.publicReason === `${modality}-input-unsupported`);
    }
    assert.deepEqual(calls, ['file']);
    // File authority alone serves a document in any carrier but an image, or a replayed file of unknown binary type.
    for (const request of fileCarriers) {
      await engine.respond(ADDRESS, request, executionContext());
      for await (const _event of engine.stream(ADDRESS, request, executionContext())) { /* drain */ }
      await engine.countTokens(ADDRESS, request, executionContext());
    }
    for (const request of imageCarriers) await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), refuses);
    const imageAndFile = withFileMembers(withImageMembers(base, base.deployments.map((deployment) => deployment.deploymentId)), base.deployments.map((deployment) => deployment.deploymentId));
    const both = new CompiledGroupEngine(imageAndFile, options(imageAndFile, () => heldProvider('both', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts());
    for (const request of imageCarriers) await both.respond(ADDRESS, request, executionContext());
    assert.equal(calls.filter((call) => call === 'file').length, 1 + fileCarriers.length * 2);
    // A document format on audio bytes needs both kinds' authority.
    const audioDocument = carrier({ type: 'input_audio', format: 'application/pdf', source: { type: 'base64', mediaType: 'audio/wav', data: 'AA==' } });
    await assert.rejects(() => engine.respond(ADDRESS, audioDocument, executionContext()),
      (error: unknown) => error instanceof CompiledInputModalityRefusal && error.publicReason === 'audio-input-unsupported');
    const fileAndAudio = withInputMembers(fileOnly, base.deployments.map((deployment) => deployment.deploymentId), 'audio');
    await new CompiledGroupEngine(fileAndAudio, options(fileAndAudio, () => heldProvider('both', calls, Promise.resolve()), adapterRegistry(undefined, true)), enginePorts())
      .respond(ADDRESS, audioDocument, executionContext());
    assert.equal(calls.filter((call) => call === 'both').length, imageCarriers.length + 1);
  });

});

describe('compiled audio and video input admission', () => {
  const message = (...content: object[]): CanonicalResponseRequest => ({ ...REQUEST, input: [{ type: 'message', role: 'user', content: content as never[] }] });
  const replay = (modality: 'audio' | 'video' | 'file', source: BinarySource): CanonicalResponseRequest => ({
    ...REQUEST, input: [{ type: 'message', role: 'assistant', assistantMessageId: 'media-history', content: [{ type: 'output_media', modality, source }] }],
  });
  const variable = (part: object): CanonicalResponseRequest => ({ ...REQUEST, prompt: { id: 'pmpt-1', variables: { clip: part as never } } });
  const wav = { type: 'base64' as const, mediaType: 'audio/wav', data: 'AA==' };
  const audioPart = { type: 'input_audio', format: 'wav', source: wav } as const;
  const videoPart = { type: 'input_video', source: { type: 'url', url: 'https://files.test/clip' } } as const;
  // Each carrier a dialect decodes audio or video into: its own part, a file
  // naming the MIME (a Gemini file part), a replayed output, a tool result, or
  // a native Responses prompt variable.
  const carriers = {
    audio: [
      message(audioPart),
      message({ type: 'input_audio', format: 'mp3', source: { ...wav, mediaType: 'application/octet-stream' } }),
      message({ type: 'input_file', filename: 'clip.wav', source: wav }),
      message({ type: 'input_file', source: { type: 'url', url: 'https://files.test/clip', mediaType: ' AUDIO/MPEG ' } }),
      message({ type: 'input_video', source: { type: 'url', url: 'data:audio/ogg;base64,AA==' } }),
      replay('audio', { type: 'url', url: 'https://files.test/clip' }),
      replay('file', wav),
      { ...REQUEST, input: [{ type: 'function_call_output', callId: 'call-1', output: [audioPart] }] } satisfies CanonicalResponseRequest,
      variable({ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }),
      variable({ type: 'input_file', file_data: 'data:audio/wav;base64,AA==' }),
    ],
    video: [
      message(videoPart),
      message({ type: 'input_file', filename: 'clip.mp4', source: { type: 'base64', mediaType: 'video/mp4', data: 'AA==' } }),
      message({ type: 'input_audio', format: 'video/mp4', source: { type: 'url', url: 'https://files.test/clip' } }),
      replay('video', { type: 'base64', mediaType: 'application/octet-stream', data: 'AA==' }),
      { ...REQUEST, instructions: [{ type: 'message', role: 'user', content: [{ type: 'input_video', source: { type: 'url', url: 'https://files.test/instruction-clip' } }] }] } satisfies CanonicalResponseRequest,
      variable({ type: 'input_audio', input_audio: { data: 'AA==', format: 'video/webm' } }),
      variable({ type: 'input_file', file_url: 'https://files.test/clip', media_type: 'video/mp4' }),
    ],
  } as const;
  const named = (modality: 'audio' | 'video') => (error: unknown) => {
    assert.ok(error instanceof CompiledInputModalityRefusal);
    assert.equal(error.publicReason, `${modality}-input-unsupported`);
    assert.equal(compiledInputModalityMessage(error), `synthetic-fourth does not accept ${modality} input`);
    return true;
  };

  it('refuses audio and video without their authority before constructing any upstream, including streams and counts', async () => {
    let factories = 0;
    const base = compiled(true, undefined, true);
    const all = base.deployments.map((deployment) => deployment.deploymentId);
    // Image and file authority do not stand in for either.
    const imageAndFile = withFileMembers(withImageMembers(base, all), all);
    const engine = new CompiledGroupEngine(imageAndFile, options(imageAndFile, () => { factories++; return heldProvider('unexpected', [], Promise.resolve()); }, adapterRegistry(undefined, true)), enginePorts());
    for (const modality of ['audio', 'video'] as const) for (const request of carriers[modality]) {
      await assert.rejects(() => engine.respond(ADDRESS, request, executionContext()), named(modality));
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) { assert.fail('no event before refusal'); } }, named(modality));
      await assert.rejects(() => engine.countTokens(ADDRESS, request, executionContext()), named(modality));
    }
    // An audio format names audio whatever the source declares, since an OpenAI wire sends the clip by its format.
    for (const format of ['wav', 'mp3']) {
      await assert.rejects(() => engine.respond(ADDRESS, message({ type: 'input_audio', format, source: { ...wav, mediaType: 'application/pdf' } }), executionContext()), named('audio'));
    }
    assert.equal(factories, 0);
  });


});

describe('compiled document input', () => {
  /** A provider that records which member was sent which message content. */
  function contentProvider(deploymentId: string, seen: { readonly member: string; readonly content: unknown }[]): ProviderClient {
    const record = (request: CanonicalResponseRequest) => {
      const first = Array.isArray(request.input) ? request.input[0] : undefined;
      seen.push({ member: deploymentId, content: first?.type === 'message' ? first.content : undefined });
    };
    const held = heldProvider(deploymentId, [], Promise.resolve());
    return { ...held,
      invoke: async (request, context) => { record(request); return held.invoke!(request, context); },
      async *streamEvents(request, context) { record(request); yield* held.streamEvents!(request, context); },
    };
  }

  function documentEngine(source: CompiledProviderConfiguration, seen: { readonly member: string; readonly content: unknown }[], ports: {
    readonly documentLimits?: CompiledDocumentLimits;
  } = {}) {
    const base = options(source, (input) => contentProvider(input.deployment.deploymentId, seen));
    return new CompiledGroupEngine(source, {
      ...base,
      routingStrategies: {
        routingStrategyRegistryContentDigest: base.routingStrategies.routingStrategyRegistryContentDigest,
        get: (id, version) => source.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
      },
    }, {
      ...enginePorts(),
      ...(ports.documentLimits === undefined ? {} : { documentLimits: ports.documentLimits }),
    });
  }


  it('refuses document limits that are not positive safe integers', () => {
    const source = withFileMembers(routedGroups(ORDERED, {}), ['A', 'B']);
    for (const documentLimits of [{ maxDocuments: 0 }, { maxTotalDocumentBytes: 1.5 }, { maxDocuments: Number.MAX_SAFE_INTEGER + 1 }, { maxTotalDocumentBytes: -1 }]) {
      assert.throws(() => documentEngine(source, [], { documentLimits }), (error: unknown) => error instanceof CompiledGroupError && /compiled document limit max\w+ must be a positive safe integer/u.test(error.message), JSON.stringify(documentLimits));
    }
  });

});
describe('CompiledGroupEngine', () => {
  it('fails closed when a compiled client has no analyzer, even without profile constraints', async () => {
    let entries = 0;
    const source = compiled();
    const engine = new CompiledGroupEngine(source, options(source, () => {
      const client = provider(() => ({ kind: 'success' }));
      const { analyzeRequest: _analyze, ...missing } = client;
      return { ...missing, invoke: async (...args) => { entries++; return client.invoke!(...args); } };
    }), enginePorts());
    await assert.rejects(engine.respond(ADDRESS, REQUEST, executionContext()), /requires an analyzer/);
    assert.equal(entries, 0);
  });

  it('rechecks a materialized output maximum before native attempt reservation or provider entry', async () => {
    for (const streaming of [false, true]) {
      let materialized: CanonicalResponseRequest | undefined;
      let entries = 0;
      let receipts = 0;
      let credentials = 0;
      const { revision: _revision, contentDigest: _digest, ...body } = compiled();
      body.deployments[0]!.limits.maxOutputTokens = 10;
      const source = sealArtifact('compiled-provider-configuration.v1', body);
      const engine = new CompiledGroupEngine(source, options(source, () => {
        const client = heldProvider('unused', [], Promise.resolve());
        return { ...client, analyzeRequest: (request, policy = 'strict') => {
          materialized = request;
          return { policy, fidelity: 'native', issues: [], degradations: [], features: new Set() };
        }, invoke: async (...args) => { entries++; return client.invoke!(...args); },
        streamEvents: async function* (...args) { entries++; yield* client.streamEvents!(...args); } };
      }), { ...enginePorts(), authentication: testStaticAuthentication(() => { credentials++; return () => 'test-key'; }) });
      const context = { ...executionContext(), onServingReceipt: () => { receipts++; }, onFidelityDecision: () => {
        assert.ok(materialized);
        Object.assign(materialized, { maxOutputTokens: 11 });
      } };
      await assert.rejects(async () => {
        if (streaming) for await (const _event of engine.stream(ADDRESS, { ...REQUEST, maxOutputTokens: 10 }, context)) { /* drain */ }
        else await engine.respond(ADDRESS, { ...REQUEST, maxOutputTokens: 10 }, context);
      });
      assert.equal(entries, 0);
      assert.equal(receipts, 0);
      assert.equal(credentials, 0);
    }
  });

  it('rechecks the actual materialized input after fidelity admission before provider entry', async () => {
    for (const streaming of [false, true]) {
      let materialized: CanonicalResponseRequest | undefined;
      let entries = 0;
      let receipts = 0;
      const source = compiled();
      const engine = new CompiledGroupEngine(source, options(source, () => {
        const client = heldProvider('unused', [], Promise.resolve());
        return { ...client, analyzeRequest: (request, policy = 'strict') => {
          materialized = request;
          return { policy, fidelity: 'native', issues: [], degradations: [], features: new Set() };
        }, invoke: async (...args) => { entries++; return client.invoke!(...args); },
        streamEvents: async function* (...args) { entries++; yield* client.streamEvents!(...args); } };
      }), enginePorts());
      const context = { ...executionContext(), onServingReceipt: () => { receipts++; }, onFidelityDecision: () => {
        assert.ok(materialized);
        // Mutate the routed object, not the caller's pre-clone request.
        Object.assign(materialized, { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://offline.invalid/image.png' } }] }] });
      } };
      await assert.rejects(async () => {
        if (streaming) for await (const _event of engine.stream(ADDRESS, REQUEST, context)) { /* Drain. */ }
        else await engine.respond(ADDRESS, REQUEST, context);
      });
      assert.equal(entries, 0);
      assert.equal(receipts, 0);
      assert.equal(REQUEST.input, 'hello');
    }
  });


  it('refuses a routing strategy the installed registry does not hold before any Group executes', () => {
    const source = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
    const [group] = source.deploymentGroups;
    assert.ok(group !== undefined);
    const unpinned = { ...group.routingStrategy, routingStrategyId: 'routing.round-robin.v1' };
    const resealed = reseal(
      source,
      source.deploymentGroups.map((candidate) => (candidate.groupId === group.groupId ? { ...candidate, routingStrategy: unpinned } : candidate)),
      source.deployments, source.projectionContracts, [...source.routingStrategies, unpinned],
    );
    assert.throws(() => CompiledGroupConfiguration.compile(resealed, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, enginePorts()), /does not match its trusted routing strategy/);
  });



  it('rejects malformed gateway replay-storage ceilings before compiled admission', () => {
    const source = compiled();
    for (const continuationStorageTtlMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => new CompiledGroupEngine(source, options(source), {
          ...enginePorts(), continuationStorageTtlMs,
        }),
        /compiled continuation storage TTL must be a positive safe integer/,
      );
    }
  });

  it('keeps the five-minute Core lease for a non-catalogue replay contract', async () => {
    let now = 10_000;
    const backing = createInMemoryContinuationLeaseStore({ now: () => now });
    let storedExpiry: number | undefined;
    const continuationStore: ContinuationLeaseStore = {
      resolve: (...args) => backing.resolve(...args),
      consume: (...args) => backing.consume(...args),
      put: async (lease) => {
        storedExpiry = lease.expiresAt;
        await backing.put(lease);
      },
    };
    const source = compiled(true, undefined, true);
    const engine = new CompiledGroupEngine(source, options(source, () => defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      async chat(request: ChatRequest): Promise<ChatResponse> {
        return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      },
      async invoke(request: CanonicalResponseRequest) {
        return {
          responses: [{
            id: 'response_tool', object: 'response', provider: 'synthetic', model: request.model,
            createdAt: now, completedAt: now, status: 'completed',
            output: [{ type: 'function_call', id: 'tool_item', assistantMessageId: 'assistant_tool', callId: 'tool_call', callIdSource: 'provider', name: 'lookup', arguments: '{}' }],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'tool_calls' },
          }],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        };
      },
    }), adapterRegistry(undefined, true)), {
      ...enginePorts(), continuationStore, continuationStorageTtlMs: 24 * 60 * 60_000, now: () => now,
    });
    await engine.respond(ADDRESS, {
      model: ADDRESS.publicModelId, input: 'Use lookup', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    }, executionContext());
    assert.equal(storedExpiry, now + 5 * 60_000, 'an unrelated replay contract retains the Core default instead of inheriting the gateway storage ceiling');
  });

  it('rejects unadmitted adaptive-model reasoning controls before credential or transport access', async () => {
    const source = testArtifact('compiled.v1.json');
    let credentialResolutions = 0;
    let fetches = 0;
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(() => { credentialResolutions += 1; return () => 'unreachable'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { fetches += 1; throw new Error('unexpected transport'); },
    });
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-adaptive' };
    for (const reasoning of [
      { mode: 'manual', budgetTokens: 1024 },
      { mode: 'adaptive', budgetTokens: 1024 },
      { mode: 'adaptive', effort: 'minimal' },
    ] as const) {
      await assert.rejects(
        () => engine.respond(address, { model: address.publicModelId, input: 'hi', reasoning }, executionContext()),
        /does not admit behavior parameter|rejects behavior parameter|requires behavior parameter/,
      );
    }
    assert.equal(credentialResolutions, 0);
    assert.equal(fetches, 0);
    // The upstream serves an effort with no thinking block, so admission must
    // let this one reach the transport rather than refuse it by name.
    await assert.rejects(
      () => engine.respond(address, { model: address.publicModelId, input: 'hi', reasoning: { effort: 'high' } }, executionContext()),
      (error: unknown) => !/behavior parameter/.test(String(error)),
    );
    assert.equal(fetches, 1);
  });

  it("refuses Claude Code's adaptive request on a manual-budget Anthropic model under strict before credential or transport access, and dispatches it under best effort", async () => {
    const source = testArtifact('compiled.v1.json');
    let credentialResolutions = 0;
    let fetches = 0;
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(() => { credentialResolutions += 1; return () => 'test-key'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { fetches += 1; throw new Error('unexpected transport'); },
    });
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-manual-budget' };
    const claudeCode = JSON.parse(readFileSync(new URL('../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' };
    const request = (fidelity: 'strict' | 'best_effort') => ({
      ...decodeCompiledAnthropicRequest({ ...claudeCode, model: address.publicModelId, stream: false }, association),
      fidelity,
    });
    await assert.rejects(
      () => engine.respond(address, request('strict'), executionContext()),
      (error: unknown) => error instanceof FidelityError && error.phase === 'request'
        && error.issues.map((issue) => `${issue.code} ${issue.path}`).join('; ') === [
          'provider.degradation.anthropic.adaptive_thinking_manual_budget $.reasoning.mode',
          'provider.degradation.anthropic.reasoning_effort_manual_budget $.reasoning.effort',
        ].join('; '),
    );
    assert.equal(credentialResolutions, 0);
    assert.equal(fetches, 0);
    await assert.rejects(
      () => engine.respond(address, request('best_effort'), executionContext()),
      (error: unknown) => !(error instanceof FidelityError),
    );
    assert.equal(fetches, 1);
    // With no thinking control left to approximate, the codec still refuses
    // the per-turn reminder's hoist to a strict caller before dispatch.
    const { thinking: _thinking, output_config: _outputConfig, ...reminderOnly } = claudeCode;
    const resolutionsBefore = credentialResolutions;
    await assert.rejects(
      () => engine.respond(address, {
        ...decodeCompiledAnthropicRequest({ ...reminderOnly, model: address.publicModelId, stream: false }, association),
        fidelity: 'strict',
      }, executionContext()),
      (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.code === 'provider.degradation.anthropic.non_leading_instruction_hoisted' && issue.path === '$.input'),
    );
    assert.equal(fetches, 1);
    assert.equal(credentialResolutions, resolutionsBefore);
  });

  it('refuses adaptive-model effort none combined with another thinking control before dispatch', async () => {
    const source = testArtifact('compiled.v1.json');
    let fetches = 0;
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { fetches += 1; throw new Error('unexpected transport'); },
    });
    for (const dialect of ['anthropic.messages', 'openai.responses'] as const) {
      const address = { tenantId: 'production', clientDialectId: dialect, publicModelId: 'fixture/fixture-anthropic-adaptive' };
      for (const [reasoning, path] of [
        [{ mode: 'adaptive', effort: 'none' }, '$.reasoning.mode'],
        [{ effort: 'none', display: 'omitted' }, '$.reasoning.display'],
        [{ effort: 'none', extensions: { 'anthropic.messages': { type: 'enabled', budget_tokens: 1024 } } }, '$.reasoning.extensions'],
      ] as const) {
        await assert.rejects(
          () => engine.respond(address, { model: address.publicModelId, input: 'hi', reasoning }, executionContext()),
          (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === path,
          `${dialect} ${JSON.stringify(reasoning)}`,
        );
      }
    }
    assert.equal(fetches, 0);
  });


  it('admits a tool declared in a replayed tool list only where its family is bound, and names its path', async () => {
    const source = testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'fixture/fixture-openai-responses-native' } as const;
    const fn = { type: 'function', name: 'lookup', parameters: { type: 'object' } } as const;
    let dispatches = 0;
    // A namespaced-custom binding requires the custom one, so both go together.
    for (const [tool, capability, removed] of [
      [{ type: 'custom', name: 'exec' }, 'tools.custom-roundtrip', ['tools.custom-roundtrip', 'tools.namespaced-custom-roundtrip']],
      [{ type: 'namespace', config: { name: 'agents', description: 'Agents', tools: [fn] } }, 'tools.namespace', ['tools.namespace']],
      [{ type: 'web_search' }, 'tools.web-search', ['tools.web-search']],
    ] as const) {
      const contracts = removed.map((entry) => `behavior.openai.responses.${entry.slice('tools.'.length)}.v1`);
      const narrowed = reseal(source, source.deploymentGroups.map((group) => group.clientDialectId !== address.clientDialectId || group.publicModelId !== address.publicModelId ? group : {
        ...group, capabilities: group.capabilities.filter((entry) => !(removed as readonly string[]).includes(entry)),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => !contracts.includes(binding.behaviorContractId)) }],
      }));
      const engine = new CompiledGroupEngine(narrowed, {
        adapters: REGISTRIES.adapters,
        behaviors: REGISTRIES.behaviors,
        projections: REGISTRIES.projections,
        routingStrategies: REGISTRIES.routingStrategies,
        modelGroupStrategies: REGISTRIES.modelGroupStrategies,
        validator: { validate: validateCompiledProviderConfiguration },
      }, {
        authentication: testStaticAuthentication(),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: async () => { dispatches += 1; throw new Error('unexpected provider dispatch'); },
      });
      const user = { type: 'message', role: 'user', content: 'hello' } as const;
      const search = { type: 'tool_search_call', id: 'tsc_fixture', assistantMessageId: 'msg_fixture', callId: 'call_search', execution: 'client', arguments: {}, status: 'completed' } as const;
      for (const [input, path] of [
        [[user, search, { type: 'tool_search_output', callId: 'call_search', execution: 'client', tools: [fn, tool], status: 'completed' }], '$.input[2].tools[1]'],
        [[user, { type: 'additional_tools', role: 'developer', tools: [fn, tool] }], '$.input[1].tools[1]'],
      ] as const) {
        await assert.rejects(() => engine.respond(address, { model: address.publicModelId, input }, executionContext()), (error: unknown) => {
          assert.ok(error instanceof CompiledGroupError);
          assert.equal(error.kind, 'UnsupportedRequest');
          assert.deepEqual(error.publicValues, [path, tool.type]);
          if (capability === 'tools.web-search') {
            assert.equal(error.publicReason, 'web-search-unsupported');
            assert.equal(error.message, 'This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.');
            assert.equal(compiledGroupPublicMessage(error), error.message);
          } else {
            assert.ok(error.message.includes(capability), error.message);
            assert.equal(compiledGroupPublicMessage(error), `${path} of type "${tool.type}" is not supported by this model; omit it`);
          }
          return true;
        });
      }
    }
    assert.equal(dispatches, 0);
  });




  it('refuses native hosted declarations, choices and history with public paths before credentials', async () => {
    const source = testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'fixture/fixture-openai-responses-native' } as const;
    for (const [family, capability, contractId] of [
      ['code_interpreter', 'tools.code-interpreter', 'behavior.openai.responses.code-interpreter.v1'],
      ['image_generation', 'tools.image-generation', 'behavior.openai.responses.image-generation.v1'],
    ] as const) {
      const narrowed = reseal(source, source.deploymentGroups.map((group) => group.clientDialectId !== address.clientDialectId || group.publicModelId !== address.publicModelId ? group : {
        ...group, capabilities: group.capabilities.filter((entry) => entry !== capability),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== contractId) }],
      }));
      let credentials = 0;
      let dispatches = 0;
      let factories = 0;
      const adapters = REGISTRIES.adapters;
      const engine = new CompiledGroupEngine(narrowed, {
        adapters: { adapterRegistryContentDigest: adapters.adapterRegistryContentDigest, get(id) {
          const adapter = adapters.get(id);
          return adapter === undefined ? undefined : { ...adapter, createProvider(input) { factories += 1; return adapter.createProvider(input); } };
        } },
        behaviors: REGISTRIES.behaviors,
        projections: REGISTRIES.projections,
        routingStrategies: REGISTRIES.routingStrategies,
        modelGroupStrategies: REGISTRIES.modelGroupStrategies,
        validator: reviewedValidator,
      }, {
        authentication: testStaticAuthentication(() => { credentials += 1; return () => 'test-key'; }),
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: async () => { dispatches += 1; throw new Error('unexpected provider dispatch'); },
      });
      const tool = family === 'code_interpreter'
        ? { type: family, container: { type: 'auto' } } as const
        : { type: family } as const;
      for (const fidelity of ['strict', 'best_effort'] as const) {
        for (const [body, expectedMessage] of [
          [{ tools: [{ type: 'function', name: 'lookup', parameters: {} }, tool] }, `tools[1] of type "${family}" is not supported by this model`],
          [{ toolChoice: { type: family } }, `$.tool_choice of type "${family}" is not supported by this model; omit it`],
          [{ toolChoice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'lookup' }, { type: family }] } }, `$.tool_choice.tools[1] of type "${family}" is not supported by this model; omit it`],
          ...(family === 'code_interpreter' ? [[{ input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }, { type: 'code_interpreter_call', id: 'ci_fixture', assistantMessageId: 'msg_fixture', status: 'completed', containerId: 'container_fixture', code: 'print(4)', outputs: [] }] }, '$.input[1] of type "code_interpreter_call" is not supported by this model; omit it'] as const] : []),
        ] as const) {
          await assert.rejects(() => engine.respond(address, { model: address.publicModelId, input: 'hello', fidelity, ...body }, executionContext()), (error: unknown) => {
            assert.ok(error instanceof CompiledGroupError);
            assert.equal(error.kind, 'UnsupportedRequest');
            assert.ok(error.message.includes(capability), error.message);
            assert.equal(error.publicReason, 'tools' in body ? 'unadmitted-tool' : 'unadmitted-tool-control');
            assert.equal(compiledGroupPublicMessage(error), expectedMessage);
            return true;
          });
          assert.equal(credentials, 0);
          assert.equal(dispatches, 0);
          assert.equal(factories, 0);
        }
      }
    }
  });

  it('qualifies none-tools Responses custom tools through sealed authority and rejects unqualified forms before resolution', async () => {
    const source = testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'fixture/fixture-openai-chat-none-tools' } as const;
    const counters = { credentials: 0, factories: 0, fetches: 0 };
    const installed = REGISTRIES.adapters;
    const countedAdapters: TrustedAdapterRegistry = {
      adapterRegistryContentDigest: installed.adapterRegistryContentDigest,
      get: (implementationId) => {
        const implementation = installed.get(implementationId);
        return implementation === undefined ? undefined : {
          ...implementation,
          createProvider: (input) => {
            counters.factories += 1;
            return implementation.createProvider(input);
          },
        };
      },
    };
    const trusted = {
      adapters: countedAdapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    };
    const makeEngine = (configuration: CompiledProviderConfiguration) => new CompiledGroupEngine(configuration, trusted, {
      authentication: testStaticAuthentication(() => { counters.credentials += 1; return () => 'test-key'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        counters.fetches += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (Array.isArray(body.input)) {
          assert.equal(body.tool_choice, 'auto');
          assert.deepEqual(body.input, [
            {
              type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{
                type: 'namespace', name: 'fixture_namespace', description: 'fixture tools', tools: [
                  { type: 'custom', name: 'exec', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
                  { type: 'function', name: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
                ],
              }],
            },
            { type: 'custom_tool_call', id: 'call-item', status: 'completed', call_id: 'call_1', name: 'exec', namespace: 'fixture_namespace', input: 'WORD' },
            { type: 'function_call', id: 'function-item', call_id: 'call_2', name: 'wait', namespace: 'fixture_namespace', arguments: '{}' },
          ]);
          return Response.json({
            id: 'resp_namespaced', object: 'response', model: address.publicModelId, created_at: 1, status: 'completed',
            output: [{ type: 'function_call', id: 'response-function-item', call_id: 'call_3', name: 'request_user_input', namespace: 'fixture_namespace', arguments: '{}' }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          });
        }
        assert.deepEqual(body.tools, [{ type: 'custom', name: 'grammar', format: { type: 'grammar', syntax: 'regex', definition: '[a-z]+' } }]);
        assert.deepEqual(body.tool_choice, { type: 'custom', name: 'grammar' });
        assert.equal(body.input, 'hello');
        return Response.json({
          id: 'resp_custom', object: 'response', model: address.publicModelId, created_at: 1, status: 'completed',
          output: [{ type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      },
    });
    const request = {
      model: address.publicModelId,
      input: 'hello',
      tools: [{ type: 'custom', name: 'grammar', format: { type: 'grammar', syntax: 'regex', definition: '[a-z]+' } }],
      toolChoice: { type: 'custom', name: 'grammar' },
    } as const;
    await makeEngine(source).respond(address, request, executionContext());
    assert.deepEqual(counters, { credentials: 1, factories: 1, fetches: 1 });

    const namespacedRequest = {
      model: address.publicModelId,
      input: [
        { type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{ type: 'namespace', config: { name: 'fixture_namespace', description: 'fixture tools', tools: [
          { type: 'custom', name: 'exec', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD' } },
          { type: 'function', name: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
        ] } }] },
        { type: 'custom_tool_call', id: 'call-item', assistantMessageId: 'msg_1', callId: 'call_1', callIdSource: 'provider', name: 'exec', namespace: 'fixture_namespace', input: 'WORD', status: 'completed' },
        { type: 'function_call', id: 'function-item', assistantMessageId: 'msg_2', callId: 'call_2', callIdSource: 'provider', name: 'wait', namespace: 'fixture_namespace', arguments: '{}' },
      ],
      toolChoice: 'auto',
    } as const;
    const namespacedResult = await makeEngine(source).respond(address, namespacedRequest, executionContext());
    const namespacedFunction = namespacedResult.responses[0]?.output.find((item) => item.type === 'function_call');
    assert.equal(namespacedFunction?.type, 'function_call');
    assert.equal(namespacedFunction?.namespace, 'fixture_namespace');
    assert.deepEqual(counters, { credentials: 2, factories: 2, fetches: 2 });

    const namespacedContractId = 'behavior.openai.responses.namespaced-custom-roundtrip.v1';
    const withoutNamespaced = reseal(source, source.deploymentGroups.map((group) => (
      group.clientDialectId !== address.clientDialectId || group.publicModelId !== address.publicModelId ? group : {
        ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'tools.namespaced-custom-roundtrip'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== namespacedContractId) }],
      }
    )));
    const rejectWithoutNamespaced = new CompiledGroupEngine(withoutNamespaced, trusted, {
      authentication: testStaticAuthentication(() => { counters.credentials += 1; return () => 'unexpected'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { counters.fetches += 1; throw new Error('unexpected transport'); },
    });
    await assert.rejects(
      () => rejectWithoutNamespaced.respond(address, namespacedRequest, executionContext()),
      /tools\.namespaced-custom-roundtrip/,
    );
    const namespacedTool = { type: 'namespace', config: { name: 'fixture_namespace', description: 'fixture tools', tools: [
      { type: 'function', name: 'wait', parameters: { type: 'object' } },
      { type: 'custom', name: 'exec' },
    ] } } as const;
    await assert.rejects(
      () => rejectWithoutNamespaced.respond(address, { model: address.publicModelId, input: 'hello', tools: [namespacedTool] }, executionContext()),
      (error: unknown) => isCompiledGroupError(error) && error.publicReason === 'unadmitted-nested-tool'
        && error.message.includes('tools.namespaced-custom-roundtrip') && compiledGroupPublicMessage(error)?.startsWith('tools[0] of type "namespace"') === true,
    );

    const cacheContractId = 'behavior.openai.responses.explicit-cache-breakpoints.v1';
    const withoutCache = reseal(source, source.deploymentGroups.map((group) => (
      group.clientDialectId !== address.clientDialectId || group.publicModelId !== address.publicModelId ? group : {
        ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'conversation.explicit-cache-breakpoints'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== cacheContractId) }],
      }
    )));
    const rejectWithoutCache = new CompiledGroupEngine(withoutCache, trusted, {
      authentication: testStaticAuthentication(() => { counters.credentials += 1; return () => 'unexpected'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { counters.fetches += 1; throw new Error('unexpected transport'); },
    });
    await assert.rejects(
      () => rejectWithoutCache.respond(address, { model: address.publicModelId, input: 'hello', fidelity: 'strict', promptCache: { mode: 'explicit', ttl: '30m' } }, executionContext()),
      /conversation\.explicit-cache-breakpoints/,
    );

    const customContractId = 'behavior.openai.responses.custom-roundtrip.v1';
    const withoutCustom = reseal(source, source.deploymentGroups.map((group) => (
      group.clientDialectId !== address.clientDialectId || group.publicModelId !== address.publicModelId ? group : {
        ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'tools.custom-roundtrip' && capability !== 'tools.namespaced-custom-roundtrip'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== customContractId && binding.behaviorContractId !== namespacedContractId) }],
      }
    )));
    const rejectWithoutCustom = new CompiledGroupEngine(withoutCustom, trusted, {
      authentication: testStaticAuthentication(() => { counters.credentials += 1; return () => 'unexpected'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { counters.fetches += 1; throw new Error('unexpected transport'); },
    });
    for (const unqualified of [
      { model: address.publicModelId, fidelity: 'strict', input: [{ type: 'custom_tool_call_output', callId: 'call_1', output: 'result' }] },
      { model: address.publicModelId, input: 'hello', toolChoice: { type: 'custom', name: 'grammar' } },
      { model: address.publicModelId, input: 'hello', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, { type: 'custom', name: 'grammar' }] },
    ] as const) await assert.rejects(() => rejectWithoutCustom.respond(address, unqualified, executionContext()), /tools.custom-roundtrip/);

    const rejecting = new CompiledGroupEngine(source, trusted, {
      authentication: testStaticAuthentication(() => { counters.credentials += 1; return () => 'unexpected'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { counters.fetches += 1; throw new Error('unexpected transport'); },
    });
    const crossNative = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'fixture/fixture-openai-responses-only' } as const;
    await assert.rejects(
      () => rejecting.respond(crossNative, { model: crossNative.publicModelId, input: 'hello', tools: [{ type: 'custom', name: 'grammar' }] }, executionContext()),
      /tools\.custom-roundtrip/,
    );

    const refusedPaths = [
      // No API names its own fields this way, so the tool itself is malformed.
      '$.tools[0].extensions.future',
      '$.tools[0].format.future',
      // So is the item.
      '$.input',
      '$.input',
      '$.input[0]',
      undefined,
      '$.input',
      undefined,
    ];
    for (const [index, unqualified] of ([
      { model: address.publicModelId, input: 'hello', tools: [{ type: 'custom', name: 'grammar', extensions: { future: true } }] },
      { model: address.publicModelId, input: 'hello', tools: [{ type: 'custom', name: 'grammar', format: { type: 'grammar', syntax: 'lark', definition: 'start: WORD', future: true } }] },
      { model: address.publicModelId, input: [{ type: 'custom_tool_call', assistantMessageId: 'message-item', callId: 'call_1', callIdSource: 'provider', name: 'grammar', input: 'hello', extensions: { future: true } }] },
      { model: address.publicModelId, input: [{ type: 'custom_tool_call_output', callId: 'call_1', output: [{ type: 'input_text', text: 'result', extensions: { future: true } }] }] },
      { model: address.publicModelId, input: [{ type: 'additional_tools', role: 'user', tools: [{ type: 'custom', name: 'grammar' }] }] },
      { model: address.publicModelId, input: [{ type: 'additional_tools', id: 'tools_fixture', role: 'developer', tools: [{ type: 'namespace', config: { name: 'fixture_namespace', description: 'fixture tools', tools: [{ type: 'tool_search', config: {} }] } }] }] },
      { model: address.publicModelId, input: [{ type: 'custom_tool_call', assistantMessageId: 'message-item', callId: 'call_1', callIdSource: 'provider', name: 'grammar', namespace: 'fixture_namespace', input: 'hello', extensions: { future: true } }] },
      { model: address.publicModelId, input: [{ type: 'program', assistantMessageId: 'message-item', callId: 'call_1', code: 'test', fingerprint: 'fingerprint', status: 'completed' }] },
    ] as const).entries()) await assert.rejects(
      // Deliberately cross the typed boundary with invalid runtime input.
      () => rejecting.respond(address, unqualified as unknown as CanonicalResponseRequest, executionContext()),
      // A codec's refusal keeps the path it names; the rest are the Engine's own.
      (error: unknown) => refusedPaths[index] === undefined
        ? isCompiledGroupError(error) && error.kind === 'UnsupportedRequest'
        : error instanceof CanonicalValidationError ? error.path === refusedPaths[index]
          : error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === refusedPaths[index]),
    );
    await assert.rejects(
      () => rejecting.respond(address, { model: address.publicModelId, input: 'hello', tools: [{ type: 'custom', name: 'grammar', searchContextSize: 'low' }] } as unknown as CanonicalResponseRequest, executionContext()),
      (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === '$.tools[0].searchContextSize'),
    );
    assert.deepEqual(counters, { credentials: 2, factories: 2, fetches: 2 });
  });

  it('maps a Chat caller\'s JSON output and tool controls onto a Responses target', async () => {
    const bodies: Record<string, unknown>[] = [];
    const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), {
      adapters: REGISTRIES.adapters, projections: REGISTRIES.projections, routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies, behaviors: REGISTRIES.behaviors, validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ id: 'resp_native', object: 'response', model: 'fixture-upstream', created_at: 1, status: 'completed',
          output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{}', annotations: [] }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
      },
    });
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'fixture/fixture-openai-responses-only' };
    const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
    const schemaBody = { model: address.publicModelId, messages: [{ role: 'user', content: 'Answer in JSON.' }],
      response_format: { type: 'json_schema', json_schema: { name: 'answer', description: 'kept', schema, strict: true } } };
    await assert.rejects(() => engine.respond(address, withChatPublicIngress(decodeChatSdkRequest(decodeChatRequest(schemaBody).request), schemaBody), executionContext()),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.text.format.type'));
    assert.equal(bodies.length, 0);
    for (const controls of [
      { parallel_tool_calls: false,
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }], tool_choice: { type: 'function', function: { name: 'lookup' } } },
      { response_format: { type: 'json_object' }, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }], tool_choice: 'required' },
    ]) {
      const body = { model: address.publicModelId, messages: [{ role: 'user', content: 'Answer in JSON.' }], ...controls };
      await engine.respond(address, withChatPublicIngress(decodeChatSdkRequest(decodeChatRequest(body).request), body), executionContext());
    }
    assert.deepEqual(bodies.map((body) => [body['text'], body['tool_choice'], body['parallel_tool_calls']]), [
      [undefined, { type: 'function', name: 'lookup' }, false],
      [{ format: { type: 'json_object' } }, 'required', undefined],
    ]);
  });

  it('encodes every admitted adaptive effort on buffered and stream paths', async () => {
    const source = testArtifact('compiled.v1.json');
    const bodies: Record<string, unknown>[] = [];
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (body['stream'] === true) {
          return new Response([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"fixture-anthropic-adaptive","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(''), { headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({
          id: 'msg', type: 'message', role: 'assistant', model: 'fixture-anthropic-adaptive', content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-adaptive' };
    const adaptiveEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
    for (const effort of adaptiveEfforts) {
      await engine.respond(address, { model: address.publicModelId, input: 'hi', reasoning: { mode: 'adaptive', effort } }, executionContext());
      for await (const _event of engine.stream(address, { model: address.publicModelId, input: 'hi', reasoning: { mode: 'adaptive', effort }, stream: true }, executionContext())) {
        // Exhaust the native stream; its terminal is checked by the provider decoder.
      }
    }
    assert.equal(bodies.length, 10);
    for (const [index, body] of bodies.entries()) {
      const effort = adaptiveEfforts[Math.floor(index / 2)]!;
      assert.deepEqual(body['thinking'], { type: 'adaptive' });
      assert.deepEqual(body['output_config'], { effort });
    }
  });

  it('preserves a synthetic PNG through the reviewed adaptive Messages Group without provider egress', async () => {
    const input = imageFixtureAuthority();
    const source = compileFallbackFixture(input);
    const projections = testCatalogueRegistries({ registries: { ...testCatalogue().registries, projectionContract: input.projectionContractRegistry } }).projections;
    const bodies: Record<string, unknown>[] = [];
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({
          id: 'msg_image', type: 'message', role: 'assistant', model: 'fixture-anthropic-adaptive',
          content: [{ type: 'text', text: 'fixture received' }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-adaptive' };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl1oZcAAAAASUVORK5CYII=';

    await engine.respond(address, {
      model: address.publicModelId,
      input: [{
        type: 'message', role: 'user', content: [
          { type: 'input_text', text: 'Describe the fixture.' },
          { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: png } },
        ],
      }],
    }, executionContext());

    assert.deepEqual(bodies, [{
      model: 'fixture-anthropic-adaptive', max_tokens: 128_000, stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Describe the fixture.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
      ] }],
    }]);
  });

  it('replays adaptive signed and redacted tool state on buffered and stream paths', async () => {
    const source = testArtifact('compiled.v1.json');
    const bodies: Record<string, unknown>[] = [];
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (body['stream'] === true) {
          return new Response([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"fixture-anthropic-adaptive","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(''), { headers: { 'content-type': 'text/event-stream' } });
        }
        const messages = body['messages'] as unknown[];
        const initial = messages.length === 1;
        return new Response(JSON.stringify(initial ? {
          id: 'msg_tool', type: 'message', role: 'assistant', model: 'fixture-anthropic-adaptive',
          content: [
            { type: 'thinking', thinking: 'I should call the tool.', signature: 'anthropic-signature' },
            { type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } },
          ],
          stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        } : {
          id: 'msg', type: 'message', role: 'assistant', model: 'fixture-anthropic-adaptive', content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-adaptive' };
    const tools = [{ type: 'function' as const, name: 'get_weather', parameters: { type: 'object' } }];
    const initial = (): CanonicalResponseRequest => ({
      model: address.publicModelId, input: 'weather?', reasoning: { mode: 'adaptive', effort: 'high' }, tools,
    });
    const replay = (output: CanonicalResponse['output'], stream = false): CanonicalResponseRequest => ({
      model: address.publicModelId,
      input: [{ type: 'message', role: 'user', content: 'weather?' }, ...output, { type: 'function_call_output', id: 'result_1', callId: 'toolu_weather', output: '22C' }],
      stream, reasoning: { mode: 'adaptive', effort: 'high' }, tools,
    });
    const redacted = (stream = false): CanonicalResponseRequest => ({
      model: address.publicModelId,
      input: [
        { type: 'message', role: 'user', content: 'continue' },
        { type: 'reasoning', id: 'reasoning_2', assistantMessageId: 'assistant_2', status: 'completed', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'opaque-adaptive-state' }] },
      ],
      stream, reasoning: { mode: 'adaptive', effort: 'high' }, tools,
    });

    const bufferedInitial = await engine.respond(address, initial(), executionContext());
    const bufferedOutput = bufferedInitial.responses[0]?.output;
    assert.ok(bufferedOutput, 'the initial adaptive tool response must decode before replay');
    let credentialResolutions = 0;
    let rejectedFetches = 0;
    const signedToolContractId = 'behavior.anthropic.messages.adaptive-signed-tool-continuation.v1';
    const withoutSignedToolContract = reseal(
      source as CompiledProviderConfiguration,
      (source as CompiledProviderConfiguration).deploymentGroups.map((group) => group.publicModelId !== address.publicModelId ? group : {
        ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'continuation.signed-tool-state'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== signedToolContractId) }],
      }),
      (source as CompiledProviderConfiguration).deployments.map((deployment) => deployment.modelId !== address.publicModelId ? deployment : {
        ...deployment,
        operations: deployment.operations.map((operation) => ({
          ...operation,
          effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== signedToolContractId),
        })),
      }),
    );
    const rejectingEngine = new CompiledGroupEngine(withoutSignedToolContract, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(() => { credentialResolutions += 1; return () => 'unreachable'; }),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async () => { rejectedFetches += 1; throw new Error('unexpected transport'); },
    });
    await assert.rejects(
      () => rejectingEngine.respond(address, { ...replay(bufferedOutput), fidelity: 'strict' }, executionContext()),
      /does not admit requested behavior continuation\.signed-tool-state/,
    );
    assert.equal(credentialResolutions, 0);
    assert.equal(rejectedFetches, 0);
    await engine.respond(address, replay(bufferedOutput), executionContext());
    await engine.respond(address, redacted(), executionContext());
    const streamInitial = await engine.respond(address, initial(), executionContext());
    const streamOutput = streamInitial.responses[0]?.output;
    assert.ok(streamOutput, 'the second adaptive tool response must create a fresh continuation lease');
    for await (const _event of engine.stream(address, replay(streamOutput, true), executionContext())) {
      // Exhaust the native stream so its decoder commits the response.
    }
    for await (const _event of engine.stream(address, redacted(true), executionContext())) {
      // Exhaust the native stream so its decoder commits the response.
    }

    assert.equal(bodies.length, 6);
    for (const body of bodies) {
      assert.deepEqual(body['thinking'], { type: 'adaptive' });
      assert.deepEqual(body['output_config'], { effort: 'high' });
    }
    for (const body of [bodies[1], bodies[4]] as Record<string, unknown>[]) {
      assert.deepEqual(body['messages'], [
        { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
        { role: 'assistant', content: [
          { type: 'thinking', thinking: 'I should call the tool.', signature: 'anthropic-signature' },
          { type: 'tool_use', id: 'toolu_weather', name: 'get_weather', input: { city: 'Paris' } },
        ] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_weather', content: '22C' }] },
      ]);
    }
    for (const body of [bodies[2], bodies[5]] as Record<string, unknown>[]) {
      assert.deepEqual(body['messages'], [
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'opaque-adaptive-state' }] },
      ]);
    }
  });

  it('admits none-tools Chat reasoning only as none, preserves it across a function replay, and states it for tools only at best effort', async () => {
    const source = testArtifact('compiled.v1.json');
    const calls: Record<string, unknown>[] = [];
    const engine = new CompiledGroupEngine(source, {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
      validator: reviewedValidator,
    }, {
      authentication: testStaticAuthentication(),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (_input, init) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const first = calls.length === 1;
        return Response.json({
          id: first ? 'chatcmpl_tool' : 'chatcmpl_final', object: 'chat.completion', created: 1, model: 'fixture-openai-chat-none-tools',
          choices: [{ index: 0, finish_reason: first ? 'tool_calls' : 'stop', message: first
            ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }
            : { role: 'assistant', content: '22C' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'fixture/fixture-openai-chat-none-tools' } as const;
    const tools = [{ type: 'function' as const, name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } }];
    const first = await engine.respond(address, {
      model: address.publicModelId, input: 'Weather in Paris?', reasoning: { effort: 'none' }, tools,
      toolChoice: { type: 'function', name: 'get_weather' }, parallelToolCalls: false,
    }, executionContext());
    const output = first.responses[0]?.output ?? [];
    const functionCall = output.find((item) => item.type === 'function_call');
    assert.equal(functionCall?.type, 'function_call');
    if (functionCall?.type !== 'function_call') throw new Error('expected decoded none-tools tool call');
    const replay = await engine.respond(address, {
      model: address.publicModelId,
      input: [{ type: 'message', role: 'user', content: 'Weather in Paris?' }, ...output, { type: 'function_call_output', callId: functionCall.callId, output: '{"tempC":22}' }],
      reasoning: { effort: 'none' }, tools, toolChoice: { type: 'function', name: 'get_weather' }, parallelToolCalls: false,
    }, executionContext());
    assert.equal(replay.responses[0]?.output.some((item) => item.type === 'message'), true, 'replay produces a final response');
    assert.equal(calls.length, 2);
    for (const body of calls) assert.equal(body.reasoning_effort, 'none');
    assert.equal((calls[0]?.tools as readonly unknown[])?.length, 1);
    assert.match(JSON.stringify(calls[1]?.messages), /tool_calls/u);
    assert.match(JSON.stringify(calls[1]?.messages), /tool_call_id/u);
    for (const reasoning of [{ effort: 'low' }, { effort: 'none', mode: 'adaptive' }]) {
      await assert.rejects(
        () => engine.respond(address, { model: address.publicModelId, input: 'reject', reasoning: reasoning as NonNullable<CanonicalResponseRequest['reasoning']> }, executionContext()),
      );
      assert.equal(calls.length, 2, 'unsupported explicit reasoning must fail before native dispatch');
    }
    await engine.respond(address, { model: address.publicModelId, input: 'omit' }, executionContext());
    assert.equal(calls[2]?.reasoning_effort, undefined, 'omission remains omission; the projection has no default');
    // An empty reasoning object states nothing, so it is omission too.
    await engine.respond(address, { model: address.publicModelId, input: 'empty', reasoning: {} }, executionContext());
    assert.equal(calls[3]?.reasoning_effort, undefined, 'an empty reasoning object is omission');
    calls.splice(3, 1);
    await assert.rejects(
      () => engine.respond(address, { model: address.publicModelId, input: 'omit', tools, fidelity: 'strict' }, executionContext()),
    );
    assert.equal(calls.length, 3, 'strict tools without the admitted none effort must fail before native dispatch');
    // The Group's best-effort default states none for tools, and says so.
    await engine.respond(address, { model: address.publicModelId, input: 'omit', tools }, executionContext());
    assert.equal(calls[3]?.reasoning_effort, 'none');
  });

  const CUSTODY_OWNER = 'virtual-key:owner-a';

  const CUSTODY_DIALECTS = ['chat', 'messages'] as const;

  function custodyAddress(dialect: (typeof CUSTODY_DIALECTS)[number]) {
    const clientDialectId = dialect === 'chat' ? 'openai.chat-completions' : 'anthropic.messages';
    return {
      tenantId: 'production', clientDialectId,
      publicModelId: 'fixture/fixture-google-thinking-budget',
    } as const;
  }

  function custodyRequest(
    dialect: (typeof CUSTODY_DIALECTS)[number],
    body: Record<string, unknown>,
  ): CanonicalResponseRequest {
    return dialect === 'chat'
      ? decodeChatSdkRequest(decodeChatRequest({ model: 'fixture/fixture-google-thinking-budget', ...body }).request)
      : decodeCompiledAnthropicRequest({ model: 'fixture/fixture-google-thinking-budget', max_tokens: 128, ...body }, {
        clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2',
      });
  }

  function custodyStorage() {
    const backing = createInMemoryResponseContinuationStore();
    let reservations = 0;
    const store = {
      ...backing,
      reservePublicToolTurn: async (...args: Parameters<typeof backing.reservePublicToolTurn>) => {
        reservations += 1;
        return backing.reservePublicToolTurn(...args);
      },
    };
    return {
      reservations: () => reservations,
      context: () => ({
        ownerKey: CUSTODY_OWNER,
        publicToolReplayStorage: { ownerKey: CUSTODY_OWNER, store, now: () => Date.now(), ttlMs: 300_000 },
      }),
    };
  }

  let googleCustodyFixture: CompiledProviderConfiguration | undefined;
  function googleCustodyConfiguration(): CompiledProviderConfiguration {
    if (googleCustodyFixture === undefined) {
      const source = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
      googleCustodyFixture = selectCompiledFixture(source, {
        groupIds: source.deploymentGroups.filter((group) =>
          ['fixture/fixture-google-thinking-budget', 'aa/google'].includes(group.publicModelId)
          && ['openai.chat-completions', 'anthropic.messages'].includes(group.clientDialectId))
          .map((group) => group.groupId),
      });
      // aa/google gains a second member on another account, so a follow-up has
      // somewhere else to go.
      googleCustodyFixture = withSecondAccountMember(googleCustodyFixture, googleCustodyFixture.deploymentGroups
        .filter((group) => group.publicModelId === 'aa/google').map((group) => group.groupId));
    }
    // Preserve both public addresses, each Group's deployments and their
    // reviewed replay contracts. Each engine still validates its own input.
    return structuredClone(googleCustodyFixture);
  }

  function googleCustodyEngine(fetchImpl: typeof fetch): CompiledGroupEngine {
    return new CompiledGroupEngine(googleCustodyConfiguration(), reviewedOptions(),
      { ...enginePorts(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl });
  }

  it('serves a rewritten custody history unpinned whatever its native leases, and refuses a public lease or an abort before dispatch', async () => {
    for (const race of ['expiry', 'deletion', 'provider', 'abort', 'public lease'] as const) for (const mutationAt of [1, 2]) {
      const abort = new AbortController();
      let clock = 1_000;
      const backing = createInMemoryContinuationLeaseStore({ now: () => clock });
      let held: ProviderContinuationLease | undefined;
      let armed = false;
      let publicLookups = 0;
      let factories = 0;
      let keys = 0;
      let fetches = 0;
      let served = 0;
      const store: ContinuationLeaseStore = {
        async put(lease) { held = structuredClone(lease); await backing.put(lease); },
        consume: (lookup) => backing.consume(lookup),
        async resolve(lookup) {
          const found = await backing.resolve(lookup);
          if (armed && lookup.keys.some((key) => key.type === 'tool_call' && key.callId.startsWith('tokedex_public_tool_')) && ++publicLookups === mutationAt) {
            armed = false;
            if (race === 'expiry') clock = held!.expiresAt;
            else if (race === 'deletion') await backing.consume({ ownerKey: held!.ownerKey, publicModelGroup: held!.publicModelGroup, keys: held!.keys });
            else if (race === 'provider') await backing.put({ ...held!, target: { ...held!.target, provider: 'wrong-provider' } });
            else if (race === 'abort') abort.abort();
            else {
              const { replayItems: _replay, ...plain } = held!;
              return [{ ...plain, keys: lookup.keys }];
            }
          }
          return found;
        },
      };
      const publicStore = createInMemoryResponseContinuationStore({ now: () => clock });
      const engine = new CompiledGroupEngine(googleCustodyConfiguration(), reviewedOptions(() => { factories += 1; }), {
        ...enginePorts(), continuationStore: store, now: () => clock,
        authentication: testStaticAuthentication(() => () => { keys += 1; return 'synthetic-key'; }),
        fetchImpl: async () => {
          fetches += 1;
          return Response.json({ responseId: 'tool-turn', modelVersion: 'fixture-google-thinking-budget', candidates: [{ index: 0, content: { role: 'model', parts: fetches === 1 ? [
            { functionCall: { id: 'native-call-1', name: 'lookup', args: {} }, thoughtSignature: 'tool-signature==' },
          ] : [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
        },
      });
      const context = { signal: abort.signal, ownerKey: CUSTODY_OWNER, publicToolReplayStorage: { ownerKey: CUSTODY_OWNER, store: publicStore, now: () => clock, ttlMs: 300_000 }, onUnleasedToolCallsServed() { served += 1; } };
      const first = await engine.respondProjected(custodyAddress('chat'), custodyRequest('chat', {
        messages: [{ role: 'user', content: 'Use lookup' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      }), context);
      const call = first.publicResult.responses[0]!.output.find((item) => item.type === 'function_call');
      assert.ok(call?.type === 'function_call');
      const wire = encodeChatResponse(encodeChatSdkResponse(first.publicResult), { id: 'public', model: 'fixture-google-thinking-budget', created: 1 });
      const before = { factories, keys, fetches };
      armed = true;
      const followup = engine.respondProjected(custodyAddress('chat'), { ...custodyRequest('chat', { messages: [
        { role: 'user', content: 'Rewritten prompt' }, wire.choices[0]!.message, { role: 'tool', tool_call_id: call.callId, content: 'result' },
      ] }), fidelity: 'best_effort' }, context);
      const label = `${race}/${mutationAt}`;
      if (race === 'abort' || race === 'public lease') {
        await assert.rejects(followup, (error: unknown) => race === 'abort' ? error instanceof Error && error.name === 'AbortError' : error instanceof CompiledGroupError && error.publicReason === 'continuation-state-unavailable', label);
        assert.equal(factories, before.factories + (mutationAt === 1 ? 0 : 1), label);
        assert.deepEqual({ keys, fetches }, { keys: before.keys, fetches: before.fetches }, label);
      } else {
        await followup;
        assert.deepEqual({ keys, fetches }, { keys: before.keys + 1, fetches: before.fetches + 1 }, label);
      }
      assert.equal(served, 0, 'a rewritten custody history is not reported as unleased serving');
      assert.equal(armed, false, 'the public lookup triggered the race');
    }
  });

  // A Chat or Messages custody receipt on a Google Deployment Group may take
  // the unleased path; a ModelGroup custody receipt never does.
  // aa/google's first member is unready for turn 1, so the custody record
  // names the second and only the receipt's deployment pin keeps the
  // follow-up there.
  const [AA_GOOGLE_FIRST_MEMBER, AA_GOOGLE_SECOND_MEMBER] = googleCustodyConfiguration().deploymentGroups
    .find((group) => group.publicModelId === 'aa/google')!.deploymentIds;

  async function custodyLeaseLoss(publicModelId: string, options: { dialect: (typeof CUSTODY_DIALECTS)[number]; race: boolean; addedTurn: boolean; fidelity: 'strict' | 'best_effort' }) {
    const backing = createInMemoryContinuationLeaseStore();
    let armed = false;
    let toolLookups = 0;
    let deleted = 0;
    const store: ContinuationLeaseStore = {
      put: (lease) => backing.put(lease),
      consume: (lookup) => backing.consume(lookup),
      async resolve(lookup) {
        const found = await backing.resolve(lookup);
        if (!(options.race && armed && lookup.keys.some((key) => key.type === 'tool_call')) || ++toolLookups !== 2) return found;
        for (const lease of found) await backing.consume({ ownerKey: lease.ownerKey, publicModelGroup: lease.publicModelGroup, keys: lease.keys });
        deleted = found.length;
        return backing.resolve(lookup);
      },
    };
    const unready = new Set([AA_GOOGLE_FIRST_MEMBER!]);
    const bodies: { contents: readonly { role: string; parts: readonly Record<string, unknown>[] }[] }[] = [];
    const deployments: string[] = [];
    let served = 0;
    const engine = new CompiledGroupEngine(googleCustodyConfiguration(), reviewedOptions(), {
      ...enginePorts((id) => !unready.has(id)), continuationStore: store,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ responseId: `turn-${bodies.length}`, modelVersion: 'fixture-google-thinking-budget', candidates: [{ index: 0, content: { role: 'model', parts: bodies.length === 1 ? [
          { functionCall: { id: 'native-call-1', name: 'lookup', args: {} }, thoughtSignature: 'dG9vbC1zaWduYXR1cmU=' },
        ] : [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
      },
    });
    const address = { ...custodyAddress(options.dialect), publicModelId };
    const context = { ownerKey: CUSTODY_OWNER, publicToolReplayStorage: { ownerKey: CUSTODY_OWNER, store: createInMemoryResponseContinuationStore(), now: () => Date.now(), ttlMs: 300_000 },
      onUnleasedToolCallsServed() { served += 1; },
      onServingReceipt(value: CompiledServingReceipt) { if (value.kind === undefined) deployments.push(value.serving.deploymentId); } };
    const decode = (body: Record<string, unknown>) => ({ ...custodyRequest(options.dialect, body), model: publicModelId });
    const chat = options.dialect === 'chat';
    const tools = chat
      ? [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }]
      : [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }];
    const first = await engine.respondProjected(address, decode({ messages: [{ role: 'user', content: 'Use lookup' }], tools }), context);
    const call = first.publicResult.responses[0]!.output.find((item) => item.type === 'function_call');
    assert.ok(call?.type === 'function_call');
    unready.clear();
    const toolTurn = (id: string, args: string, result: string) => chat ? [
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: args } }] },
      { role: 'tool', tool_call_id: id, content: result },
    ] : [
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'lookup', input: JSON.parse(args) as unknown }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result }] },
    ];
    armed = true;
    const outcome = await engine.respondProjected(address, { ...decode({ tools, messages: [
      { role: 'user', content: 'Use lookup' }, ...toolTurn(call.callId, call.arguments, 'result'),
      ...(options.addedTurn ? [{ role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }, ...toolTurn('client-made-call', '{}', 'result 2')] : []),
    ] }), fidelity: options.fidelity }, context).then(() => ({ error: undefined }), (error: unknown) => ({ error }));
    return { ...outcome, followUpFetches: bodies.length - 1, followUpBody: bodies[1], deployments, served, deleted };
  }

  for (const dialect of CUSTODY_DIALECTS) for (const publicModelId of ['fixture/fixture-google-thinking-budget', 'aa/google']) for (const fidelity of ['strict', 'best_effort'] as const) {
    it(`serves a matching custody echo whose native lease is lost after the custody lookup, pinned to the custody deployment (${dialect}, ${publicModelId}, ${fidelity})`, async () => {
      const outcome = await custodyLeaseLoss(publicModelId, { dialect, race: true, addedTurn: false, fidelity });
      assert.equal(outcome.error, undefined, String(outcome.error));
      assert.equal(outcome.deleted, 1, 'the lease was deleted between the custody lookup and the engine lookup');
      assert.equal(outcome.followUpFetches, 1);
      assert.equal(outcome.deployments.length, 2);
      if (publicModelId === 'aa/google') assert.equal(outcome.deployments[0], AA_GOOGLE_SECOND_MEMBER);
      assert.equal(outcome.deployments[1], outcome.deployments[0], 'the follow-up stays on the custody record\'s deployment');
      assert.equal(outcome.served, 1, 'no lease resolved for the served tool result');
    });
  }

  for (const dialect of CUSTODY_DIALECTS) {
    it(`serves a client-added tool turn after a custody turn at best effort with Gemini's placeholder signature (${dialect})`, async () => {
      const outcome = await custodyLeaseLoss('fixture/fixture-google-thinking-budget', { dialect, race: false, addedTurn: true, fidelity: 'best_effort' });
      assert.equal(outcome.error, undefined, String(outcome.error));
      assert.equal(outcome.followUpFetches, 1);
      const calls = outcome.followUpBody!.contents.filter((content) => content.role === 'model').flatMap((content) => content.parts)
        .filter((part) => part.functionCall !== undefined).map((part) => part.thoughtSignature);
      assert.deepEqual(calls, ['dG9vbC1zaWduYXR1cmU=', 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=']);
      assert.equal(outcome.served, 1);
    });

    it(`refuses a client-added tool turn after a custody turn at strict before dispatch (${dialect})`, async () => {
      const outcome = await custodyLeaseLoss('fixture/fixture-google-thinking-budget', { dialect, race: false, addedTurn: true, fidelity: 'strict' });
      assert.ok(outcome.error instanceof FidelityError && outcome.error.issues.some((issue) => issue.path === '$.input[5].providerState'), String(outcome.error));
      assert.equal(outcome.followUpFetches, 0);
      assert.equal(outcome.served, 0);
    });
  }

  it('serves a compacted custody follow-up on another Google deployment after the one that served the call becomes unready', async () => {
    const unready = new Set<string>();
    let served: string | undefined;
    const fetched: string[] = [];
    const engine = new CompiledGroupEngine(googleCustodyConfiguration(), reviewedOptions(), {
      ...enginePorts((id) => !unready.has(id)), continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: async (input: RequestInfo | URL) => {
        fetched.push(String(input));
        return Response.json({ responseId: 'tool-turn', modelVersion: 'fixture-google-custom-tools', candidates: [{ index: 0, content: { role: 'model', parts: [
          { functionCall: { id: `native-call-${fetched.length}`, name: 'lookup', args: {} }, thoughtSignature: 'tool-signature==' },
        ] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
      },
    });
    const publicStore = createInMemoryResponseContinuationStore();
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'aa/google' } as const;
    const context = { ownerKey: CUSTODY_OWNER, publicToolReplayStorage: { ownerKey: CUSTODY_OWNER, store: publicStore, now: () => Date.now(), ttlMs: 300_000 },
      onServingReceipt: (receipt: CompiledServingReceipt) => { served = receipt.kind === 'provider-managed' ? receipt.dispatch.deploymentId : receipt.serving.deploymentId; } };
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
    const decode = (body: Record<string, unknown>) => decodeChatSdkRequest(decodeChatRequest({ model: 'aa/google', ...body }).request);
    const first = await engine.respondProjected(address, decode({ messages: [{ role: 'user', content: 'Use lookup' }], tools }), context);
    const call = first.publicResult.responses[0]!.output.find((item) => item.type === 'function_call');
    assert.ok(call?.type === 'function_call');
    const wire = encodeChatResponse(encodeChatSdkResponse(first.publicResult), { id: 'public', model: 'aa/google', created: 1 });
    const original = served;
    assert.ok(original);
    unready.add(original);
    await engine.respondProjected(address, { ...decode({ tools, messages: [
      { role: 'user', content: 'Rewritten prompt' }, wire.choices[0]!.message, { role: 'tool', tool_call_id: call.callId, content: 'result' },
    ] }), fidelity: 'best_effort' }, context);
    assert.equal(fetched.length, 2);
    assert.ok(served !== undefined && served !== original, 'the compacted turn is not pinned to the unready deployment');
  });

  it('does not reserve public tool custody for a text-only Gemini Chat or Messages turn', async () => {
    for (const dialect of CUSTODY_DIALECTS) {
      const storage = custodyStorage();
      const engine = googleCustodyEngine(async () => Response.json({
        responseId: 'gemini-text-only', modelVersion: 'fixture-google-thinking-budget',
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      }));
      const address = custodyAddress(dialect);
      const projected = await engine.respondProjected(address, custodyRequest(dialect, { messages: [{ role: 'user', content: 'Hi' }] }), storage.context());
      assert.equal(projected.publicResult.responses[0]?.output.length, 1);
      assert.equal(storage.reservations(), 0, 'a text-only turn cannot open a public tool handle');
    }
  });

  it('streams a text-only Gemini Chat or Messages turn without waiting for the native terminal', async () => {
    for (const dialect of CUSTODY_DIALECTS) {
      const storage = custodyStorage();
      const encoder = new TextEncoder();
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const engine = googleCustodyEngine(async () => new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          responseId: 'gemini-text-stream', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello' }] } }],
        })}\n\n`));
        await released;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          responseId: 'gemini-text-stream', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '!' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        })}\n\n`));
        controller.close();
      } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const address = custodyAddress(dialect);
      const stream = engine.streamProjected(address, custodyRequest(dialect, { stream: true, messages: [{ role: 'user', content: 'Hi' }] }), storage.context());
      const packets: CompiledProjectedStreamEvent[] = [];
      try {
        for (;;) {
          const next = await stream.next();
          assert.equal(next.done, false, 'public frames must arrive while the native terminal is held');
          packets.push(next.value);
          if (next.value.publicEvents.length > 0) break;
        }
      } finally { release(); }
      assert.equal(packets.some((packet) => packet.event.event.type === 'response.completed'), false, 'the public stream is not buffered until completion');
      for await (const packet of stream) packets.push(packet);
      assert.equal(packets.at(-1)?.event.event.type, 'response.completed');
      assert.equal(storage.reservations(), 0, 'a text-only stream holds no custody reservation');
    }
  });

  it('reserves public tool custody for a Gemini Chat tool request and its handle-bearing follow-up without tools', async () => {
    const storage = custodyStorage();
    const bodies: Record<string, unknown>[] = [];
    const engine = googleCustodyEngine(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(bodies.length === 1
        ? {
          responseId: 'gemini-tool-turn', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { text: 'Checking.', thoughtSignature: 'text-signature==' },
            { functionCall: { id: 'native-call-1', name: 'lookup', args: { city: 'Paris' } }, thoughtSignature: 'tool-signature==' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'gemini-answer-turn', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '22C' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    });
    const address = custodyAddress('chat');
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
    const first = await engine.respondProjected(address, custodyRequest('chat', {
      messages: [{ role: 'user', content: 'Use lookup' }], tools,
    }), storage.context());
    assert.equal(storage.reservations(), 1);
    const publicOutput = first.publicResult.responses[0]?.output ?? [];
    const call = publicOutput.find((item) => item.type === 'function_call');
    assert.ok(call?.type === 'function_call');
    if (call?.type !== 'function_call') throw new Error('expected a public function call');
    assert.match(call.callId, /^tokedex_public_tool_/);
    assert.doesNotMatch(JSON.stringify(bodies[0]), /tokedex_public_tool_/);
    const publicWire = encodeChatResponse(encodeChatSdkResponse(first.publicResult), { id: 'chat_public', model: 'fixture-google-thinking-budget', created: 1 });
    const second = await engine.respondProjected(address, custodyRequest('chat', {
      messages: [
        { role: 'user', content: 'Use lookup' },
        publicWire.choices[0]!.message,
        { role: 'tool', tool_call_id: call.callId, content: '22C' },
      ],
    }), storage.context());
    assert.equal(bodies.length, 2, 'a handle-bearing follow-up still reaches the provider');
    const replayed = JSON.stringify(bodies[1]);
    assert.match(replayed, /native-call-1/);
    assert.match(replayed, /tool-signature==/);
    assert.match(replayed, /text-signature==/);
    assert.doesNotMatch(replayed, /tokedex_public_tool_/);
    assert.equal(storage.reservations(), 2, 'restoring a public handle keeps custody engaged without request tools');
    assert.equal(second.publicResult.responses[0]?.output.length, 1);
  });

  it('admits a custody-prepared follow-up under the requested policy within the Group admission', async () => {
    // Both Gemini Groups default to best effort and honour a strict request.
    for (const [dialect, requested, expected] of [
      ['chat', undefined, 'best_effort'],
      ['chat', 'strict', 'strict'],
      ['chat', 'best_effort', 'best_effort'],
      ['messages', undefined, 'best_effort'],
      ['messages', 'strict', 'strict'],
      ['messages', 'best_effort', 'best_effort'],
    ] as const) {
      const label = `${dialect} ${requested ?? 'absent'}`;
      const storage = custodyStorage();
      let turns = 0;
      const engine = googleCustodyEngine(async () => Response.json(++turns === 1
        ? {
          responseId: 'gemini-tool-turn', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'lookup', args: { city: 'Paris' } }, thoughtSignature: 'tool-signature==' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'gemini-answer-turn', modelVersion: 'fixture-google-thinking-budget',
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '22C' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        }));
      const policies: string[] = [];
      const context = () => ({ ...storage.context(), onFidelityDecision: (decision: { readonly policy: string }) => { policies.push(decision.policy); } });
      const withPolicy = (request: CanonicalResponseRequest): CanonicalResponseRequest => (
        requested === undefined ? request : { ...request, fidelity: requested }
      );
      const address = custodyAddress(dialect);
      const first = await engine.respondProjected(address, withPolicy(custodyRequest(dialect, dialect === 'chat'
        ? { messages: [{ role: 'user', content: 'Use lookup' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }
        : { messages: [{ role: 'user', content: 'Use lookup' }], tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }] })), context());
      const call = first.publicResult.responses[0]?.output.find((item) => item.type === 'function_call');
      if (call?.type !== 'function_call') throw new Error(`${label}: expected a public function call`);
      const followUp = dialect === 'chat'
        ? {
          messages: [
            { role: 'user', content: 'Use lookup' },
            encodeChatResponse(encodeChatSdkResponse(first.publicResult), { id: 'chat_public', model: 'fixture-google-thinking-budget', created: 1 }).choices[0]!.message,
            { role: 'tool', tool_call_id: call.callId, content: '22C' },
          ],
        }
        : {
          messages: [
            { role: 'user', content: 'Use lookup' },
            { role: 'assistant', content: [{ type: 'tool_use', id: call.callId, name: 'lookup', input: { city: 'Paris' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.callId, content: '22C' }] },
          ],
          tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
        };
      await engine.respondProjected(address, withPolicy(custodyRequest(dialect, followUp)), context());
      assert.equal(turns, 2, label);
      assert.equal(storage.reservations(), 2, `${label}: the follow-up restores custody`);
      assert.deepEqual(policies, [expected, expected], label);
    }
  });



  it('requires the complete public address and preserves enabled/listed semantics', () => {
    const source = compiled();
    const config = CompiledGroupConfiguration.compile(source, options(source), enginePorts());
    assert.throws(() => config.resolve({ ...ADDRESS, clientDialectId: 'wrong' }), CompiledGroupError);
    assert.throws(() => config.resolve({ ...ADDRESS, tenantId: 'other-tenant' }), CompiledGroupError);

    const unlisted = reseal(source, source.deploymentGroups.map((group) => ({ ...group, discovery: { listed: false } })));
    const unlistedConfig = CompiledGroupConfiguration.compile(unlisted, options(unlisted), enginePorts());
    assert.equal(groupOf(unlistedConfig.resolve(ADDRESS)).group.groupId, 'synthetic-fourth-chat');
    assert.deepEqual(unlistedConfig.listed(), [], 'unlisted is routable by exact address but absent from discovery');

    const disabled = reseal(source, source.deploymentGroups.map((group) => ({ ...group, enabled: false, discovery: { listed: false } })));
    const disabledConfig = CompiledGroupConfiguration.compile(disabled, options(disabled), enginePorts());
    assert.throws(() => disabledConfig.resolve(ADDRESS), /disabled/);
    assert.deepEqual(disabledConfig.all(), [{
      providerIds: [...new Set(disabled.deployments.map((deployment) => deployment.providerId))].sort(),
      clientProfile: { providerDialectIds: ['synthetic-one.chat'], functionTools: false, reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] },
      configurationRevision: disabled.revision,
      configurationContentDigest: disabled.contentDigest,
      tenantId: ADDRESS.tenantId,
      groupId: 'synthetic-fourth-chat',
      clientDialectId: ADDRESS.clientDialectId,
      publicModelId: ADDRESS.publicModelId,
      addressable: true,
      semanticOperationId: 'chat.completions',
      nativeOperationId: 'synthetic-one.chat.create',
      continuationDomainId: 'canonical-history',
      continuationPolicyId: 'caller-replay',
      requestContractId: 'synthetic-one.request.v1',
      enabled: false,
      listed: false,
      available: true,
      projectionContractId: 'synthetic-fourth-projection',
      projectionContractVersion: '1.0.0',
      trustedProjectionImplementationId: 'projection.synthetic-fourth',
      trustedProjectionImplementationVersion: '1.0.0',
      deploymentIds: ['synthetic-one-test-deployment'],
      routingStrategyId: 'synthetic-fourth-routing',
      readyProviderIds: [],
      nativeBatch: [],
    }], 'inventory retains disabled Groups without exposing execution handles');
  });





  it('retains the last valid configuration when a replacement fails', () => {
    const source = compiled();
    const engine = new CompiledGroupEngine(source, options(source), enginePorts());
    assert.throws(() => engine.replace({ malformed: true }), CompiledGroupError);
    assert.equal(groupOf(engine.resolve(ADDRESS)).group.groupId, 'synthetic-fourth-chat');

    source.deployments[0]!.upstreamModelId = 'tampered-model';
    assert.throws(() => engine.replace(source), (error: unknown) => {
      assert.ok(error instanceof CompiledGroupError);
      assert.match(error.message, /compiled provider configuration is invalid$/);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /content digest/);
      return true;
    });
    assert.equal(groupOf(engine.resolve(ADDRESS)).group.groupId, 'synthetic-fourth-chat');
  });

  it('keeps the installed composition methods for direct replacement while preserving their receivers', () => {
    const source = compiled();
    const base = options(source);
    const originalValidate = base.validator.validate;
    const originalProjectionGet = base.projections.get;
    const validator = {
      calls: 0,
      validate(input: unknown) {
        this.calls += 1;
        return originalValidate(input, base.behaviors);
      },
    };
    const projections = {
      projectionRegistryContentDigest: base.projections.projectionRegistryContentDigest,
      calls: 0,
      get(implementationId: string, implementationVersion: string) {
        this.calls += 1;
        return originalProjectionGet(implementationId, implementationVersion);
      },
    };
    const engine = new CompiledGroupEngine(source, { ...base, validator, projections }, enginePorts());
    assert.equal(validator.calls, 1, 'construction validates the configuration once');

    validator.validate = () => { throw new Error('caller-controlled replacement validator'); };
    projections.get = () => undefined;

    engine.replace(source);
    assert.equal(groupOf(engine.resolve(ADDRESS)).group.groupId, 'synthetic-fourth-chat');
    assert.equal(validator.calls, 2, 'each admission validates once with the original validator receiver');
    assert.equal(projections.calls, 2, 'both admissions retain the original registry method');
  });

  it('isolates the validated configuration from trusted adapter admission callbacks', () => {
    const source = compiled();
    const base = options(source);
    let validated: CompiledProviderConfiguration | undefined;
    let adapterAssertions = 0;
    const engine = new CompiledGroupEngine(source, {
      ...base,
      validator: { validate(input) {
        const result = validateCompiledProviderConfiguration(input);
        validated ??= result;
        return result;
      } },
      adapters: { ...base.adapters, get(id) {
        const implementation = base.adapters.get(id);
        return implementation === undefined ? undefined : { ...implementation, assertBinding(identity) {
          implementation.assertBinding(identity);
          adapterAssertions += 1;
          identity.deployment.upstreamModelId = 'adapter-owned-model';
        } };
      } },
    }, enginePorts());

    assert.equal(adapterAssertions, 1);
    assert.equal(validated?.deployments[0]!.upstreamModelId, source.deployments[0]!.upstreamModelId);
    assert.equal(groupOf(engine.resolve(ADDRESS)).group.canonicalModelId, source.deploymentGroups[0]!.canonicalModelId);
  });


  it('keeps a stateful continuation-store resolver after its method is swapped', async () => {
    const source = compiled();
    const continuationStore: ContinuationLeaseStore & { resolveCalls: number } = {
      resolveCalls: 0,
      async put() {},
      async resolve(_lookup: ContinuationLeaseLookup) {
        this.resolveCalls += 1;
        return [];
      },
      async consume() {},
    };
    const engine = new CompiledGroupEngine(source, options(source), {
      authentication: testStaticAuthentication(),
      continuationStore,
    });
    continuationStore.resolve = async () => { throw new Error('caller-controlled continuation store'); };

    await assert.rejects(() => engine.respond(ADDRESS, REQUEST, {
      ...executionContext(),
      lookupReferences: [{ key: { type: 'provider_handle', provider: 'synthetic', handle: 'stale' }, path: '$.previous' }],
    }), /continuation lease is missing/);
    assert.equal(continuationStore.resolveCalls, 1, 'the captured resolver retains its store receiver');
  });



  it('serves caller-owned tool history after the continuation store is lost without injecting replay state', async () => {
    const source = compiled(true, undefined, true);
    const input: CanonicalResponseRequest['input'] = [
      { type: 'function_call', assistantMessageId: 'caller-message', callId: 'caller-tool', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'caller-tool', output: 'caller result' },
    ];
    let factories = 0;
    let invocations = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return defineProvider({
        name: 'synthetic-provider', capabilities: [] as const,
        async chat(request: ChatRequest): Promise<ChatResponse> {
          return { id: 'unused', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        },
        async invoke(request: CanonicalResponseRequest) {
          invocations += 1;
          assert.deepEqual(request.input, input);
          const value = response(request.model);
          return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        },
      });
    }, adapterRegistry(undefined, true)), enginePorts());

    let observed = 0;
    const result = await engine.respond(ADDRESS, { ...REQUEST, input }, { ...executionContext(), onUnleasedToolCallsServed() {
      observed += 1;
      throw new Error('observational fixture failure');
    } });
    assert.equal(observed, 1);
    assert.equal(result.responses[0]?.status, 'completed');
    assert.equal(factories, 1);
    assert.equal(invocations, 1);
  });

  for (const loss of ['restart', 'expiry', 'configuration', 'model switch', 'owner'] as const) {
    it(`serves exact caller-owned history unpinned after ${loss}`, async () => {
      const base = compiled(true, undefined, true);
      const root = base.deploymentGroups[0]!;
      const source = reseal(base, [root, { ...root, groupId: 'other-group', publicModelId: 'other-model' }]);
      let clock = 1_000;
      let backing = createInMemoryContinuationLeaseStore({ now: () => clock });
      const saved: ProviderContinuationLease[] = [];
      const lookups: ContinuationLeaseLookup[] = [];
      const store: ContinuationLeaseStore = {
        async put(lease) { saved.push(structuredClone(lease)); await backing.put(lease); },
        async consume(lookup) { await backing.consume(lookup); },
        async resolve(lookup) { lookups.push(structuredClone(lookup)); return backing.resolve(lookup); },
      };
      const callerTool = { type: 'function_call' as const, id: 'call-item', assistantMessageId: 'assistant', callId: 'caller-tool', callIdSource: 'provider' as const, name: 'lookup', arguments: '{}' };
      const history: CanonicalResponseRequest['input'] = [callerTool,
        { type: 'function_call_output', callId: 'caller-tool', output: 'caller result' },
      ];
      let invocations = 0;
      let served = 0;
      const setup = options(source, () => defineProvider({
        name: 'synthetic-provider', capabilities: [] as const,
        async chat(): Promise<ChatResponse> { throw new Error('unexpected legacy entry'); },
        async invoke(request: CanonicalResponseRequest) {
          invocations += 1;
          const value = response(request.model);
          if (typeof request.input === 'string') return { responses: [{ ...value, output: [callerTool], termination: { reason: 'tool_calls' as const } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
          assert.deepEqual(request.input, history, 'no router-held signature or replay item enters caller history');
          return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        },
      }), adapterRegistry(undefined, true));
      const ports = { ...enginePorts(), continuationStore: store, now: () => clock, leaseTtlMs: 1_000 };
      let engine = new CompiledGroupEngine(source, setup, ports);
      await engine.respond(ADDRESS, REQUEST, executionContext());
      const issued = saved[0]!;
      assert.ok(issued && issued.keys.some((key) => key.type === 'tool_call' && key.callId === 'caller-tool'));
      assert.equal((await backing.resolve({ ownerKey: issued.ownerKey, publicModelGroup: issued.publicModelGroup, keys: issued.keys })).length, 1);
      // The lease namespace names the dialect once, so the same model on another dialect never shares a lease.
      const addressed = source.deploymentGroups.find((group) => group.clientDialectId === ADDRESS.clientDialectId && group.publicModelId === ADDRESS.publicModelId)!;
      assert.deepEqual(issued.publicModelGroup.split('\0'), [
        'compiled', source.revision, ADDRESS.tenantId, ADDRESS.clientDialectId, addressed.groupId,
        singleWireOperation(addressed).continuationDomainId, addressed.continuationPolicyId,
      ]);
      let address: typeof ADDRESS | { readonly tenantId: string; readonly clientDialectId: string; readonly publicModelId: string } = ADDRESS;
      let ownerKey = executionContext().ownerKey;
      if (loss === 'restart') {
        backing = createInMemoryContinuationLeaseStore({ now: () => clock });
        engine = new CompiledGroupEngine(source, setup, ports);
      } else if (loss === 'expiry') clock = issued.expiresAt;
      else if (loss === 'configuration') {
        const { contentDigest: _digest, revision: _revision, ...document } = syntheticTenant(true, undefined, true);
        const tenantConfiguration = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', { ...document, revisionInputs: { authorityRevision: 'changed-publication' } }));
        const revised = compileProviderConfiguration({ catalogue: syntheticCatalogue(undefined, true), tenantConfiguration,
          adapterRegistry: adapterRegistry(undefined, true), behaviorContractRegistry: behaviorRegistry(),
          projectionContractRegistry: projectionRegistry(undefined, true), routingStrategyRegistry: routingRegistry() });
        engine.replace(revised);
        assert.notEqual(engine.configurationIdentity().configurationRevision, source.revision);
      } else if (loss === 'model switch') address = { ...ADDRESS, publicModelId: 'other-model' };
      else {
        ownerKey = 'other-owner';
        await backing.put({ ...issued, replayItems: [{ type: 'function_call', callId: 'caller-tool', name: 'lookup', arguments: '{}', providerState: [{ type: 'google.thought_signature', signature: 'owner-only-fixture-signature', encoding: 'base64' }] }] });
      }
      await engine.respond(address, { ...REQUEST, input: history }, { ownerKey, onUnleasedToolCallsServed() { served += 1; } });
      assert.equal(invocations, 2);
      assert.equal(served, 1);
      const lookup = lookups.at(-1)!;
      assert.equal(lookup.ownerKey, ownerKey);
      if (loss === 'configuration' || loss === 'model switch') assert.notEqual(lookup.publicModelGroup, issued.publicModelGroup);
      if (loss === 'owner') {
        assert.equal((await backing.resolve({ ownerKey: issued.ownerKey, publicModelGroup: issued.publicModelGroup, keys: issued.keys })).length, 1, 'another owner does not consume the held lease');
      }
    });
  }

  it('keeps a lease appearing at Core revalidation pinned and never reports unleased serving', async () => {
    const base = compiled(true, undefined, true);
    const root = base.deploymentGroups[0]!;
    const deployment = base.deployments[0]!;
    const source = reseal(base, [{ ...root, deploymentIds: ['A', 'B'], routingStrategy: ORDERED,
      totalNativeAttemptCeiling: 2, routing: { ...root.routing, maxTotalNativeAttempts: 2 } }],
      ['A', 'B'].map((deploymentId) => ({ ...deployment, deploymentId })), base.projectionContracts, [ORDERED]);
    const calls: string[] = [];
    let resolutions = 0;
    let served = 0;
    const store: ContinuationLeaseStore = {
      async put() {}, async consume() {},
      async resolve(lookup) {
        if (++resolutions === 1) return [];
        return [{
          schemaVersion: 1, leaseId: 'appeared', ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
          target: { originDeploymentId: 'B', providerProfileId: 'synthetic-provider', provider: 'synthetic-provider', continuationDomain: 'B', model: deployment.upstreamModelId },
          reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'caller' }], createdAt: 1, expiresAt: 10_000,
        }];
      },
    };
    const setup = options(source, ({ deployment }) => heldProvider(deployment.deploymentId, calls, Promise.resolve()), adapterRegistry(undefined, true));
    const engine = new CompiledGroupEngine(source, { ...setup, routingStrategies: {
      routingStrategyRegistryContentDigest: source.revisionInputs.routingStrategyRegistryDigest,
      get: () => ORDERED,
    } }, { ...enginePorts(), continuationStore: store });
    await engine.respond(ADDRESS, { ...REQUEST, input: [
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'caller', output: 'result' },
    ] }, { ...executionContext(), onUnleasedToolCallsServed() { served += 1; } });
    assert.deepEqual(calls, ['B']);
    assert.equal(served, 0);
    assert.equal(resolutions, 2);
  });

  it('refuses caller-held state added during either continuation lookup before provider execution', async () => {
    for (const stream of [false, true]) for (const mutationAt of [1, 2]) {
      const base = compiled(true, undefined, true);
      const root = base.deploymentGroups[0]!;
      const deployment = base.deployments[0]!;
      const source = reseal(base, [{ ...root, deploymentIds: ['A', 'B'], routingStrategy: ORDERED, totalNativeAttemptCeiling: 2,
        routing: { ...root.routing, maxTotalNativeAttempts: 2 } }], ['A', 'B'].map((deploymentId) => ({ ...deployment, deploymentId })), base.projectionContracts, [ORDERED]);
      const call = { type: 'function_call' as const, assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider' as const, name: 'lookup', arguments: '{}' };
      let resolves = 0;
      let factories = 0;
      const invocations: string[] = [];
      let served = 0;
      const store: ContinuationLeaseStore = {
        async put() {}, async consume() {},
        async resolve() {
          if (++resolves === mutationAt) Object.assign(call, { providerState: [{ type: 'google.thought_signature', signature: 'callback-added-state', encoding: 'base64' }] });
          return [];
        },
      };
      const engine = new CompiledGroupEngine(source, { ...options(source, () => {
        factories += 1;
        return heldProvider('fixture', invocations, Promise.resolve());
      }, adapterRegistry(undefined, true)), routingStrategies: { routingStrategyRegistryContentDigest: source.revisionInputs.routingStrategyRegistryDigest, get: () => ORDERED } }, { ...enginePorts(), continuationStore: store });
      const request: CanonicalResponseRequest = { ...REQUEST, input: [call, { type: 'function_call_output', callId: 'caller', output: 'result' }] };
      const context = { ...executionContext(), onUnleasedToolCallsServed() { served += 1; } };
      await assert.rejects(async () => {
        if (stream) { for await (const _packet of engine.streamProjected(ADDRESS, request, context)) { /* drain */ } }
        else await engine.respond(ADDRESS, request, context);
      }, (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'continuation-state-unavailable', `stream=${stream}/lookup=${mutationAt}`);
      assert.deepEqual(invocations, []);
      assert.equal(served, 0);
      assert.equal(resolves, mutationAt);
      if (mutationAt === 1) assert.equal(factories, 0);
    }
  });

  it('refuses compiled Google leases disappearing at Core revalidation before native dispatch', async () => {
    for (const stream of [false, true]) for (const remaining of [0, 1]) {
      let resolutions = 0;
      let fetches = 0;
      let served = 0;
      const store: ContinuationLeaseStore = {
        async put() {}, async consume() {},
        async resolve(lookup) {
          resolutions += 1;
          return ['first', 'second'].slice(0, resolutions === 1 ? 2 : remaining).map((callId) => ({
            schemaVersion: 1 as const, leaseId: callId, ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
            target: { originDeploymentId: 'fixture', providerProfileId: 'google', provider: 'google', continuationDomain: 'fixture', model: 'gemini' },
            reason: 'client_tool_calls' as const, keys: [{ type: 'tool_call' as const, callId }], createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
          }));
        },
      };
      const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), reviewedOptions(), {
        ...enginePorts(), continuationStore: store, fetchImpl: async () => { fetches += 1; throw new Error('unexpected native dispatch'); },
      });
      const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'aa/google' };
      const request: CanonicalResponseRequest = { model: address.publicModelId, fidelity: 'best_effort', input: [
        ...['first', 'second'].map((callId) => ({ type: 'function_call' as const, assistantMessageId: 'assistant', callId, callIdSource: 'provider' as const, name: 'lookup', arguments: '{}' })),
        ...['first', 'second'].map((callId) => ({ type: 'function_call_output' as const, callId, output: 'result' })),
      ] };
      const context = { ...executionContext(), onUnleasedToolCallsServed() { served += 1; } };
      await assert.rejects(async () => {
        if (stream) { for await (const _packet of engine.streamProjected(address, request, context)) { /* drain */ } }
        else await engine.respond(address, request, context);
      }, (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'router.continuation.affinity_missing'), `stream=${stream}/remaining=${remaining}`);
      assert.equal(fetches, 0);
      assert.equal(served, 0);
      assert.equal(resolutions, 2);
    }
  });

  it('refuses a partial tool-lease hit with the public state-loss reason before any factory', async () => {
    const source = compiled(true, undefined, true);
    let factories = 0;
    const store: ContinuationLeaseStore = {
      async put() {}, async consume() {},
      async resolve(lookup) {
        return [{
          schemaVersion: 1, leaseId: 'present', ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
          target: { originDeploymentId: 'synthetic-one-test-deployment', providerProfileId: 'synthetic', provider: 'synthetic', continuationDomain: 'synthetic-one-test-deployment', model: 'synthetic' },
          reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'present' }], createdAt: 1, expiresAt: 10_000,
        }];
      },
    };
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }, adapterRegistry(undefined, true)), { ...enginePorts(), continuationStore: store });
    await assert.rejects(() => engine.respond(ADDRESS, {
      ...REQUEST, input: [
        { type: 'function_call_output', callId: 'present', output: 'one' },
        { type: 'function_call_output', callId: 'missing', output: 'two' },
      ],
    }, executionContext()), (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'UnsupportedRequest' && error.publicReason === 'continuation-state-unavailable');
    assert.equal(factories, 0);
  });


  it('refuses a strict partial Google tool-lease hit before any factory', async () => {
    let factories = 0;
    let fetches = 0;
    const store: ContinuationLeaseStore = {
      async put() {}, async consume() {},
      async resolve(lookup) {
        return [{ schemaVersion: 1, leaseId: 'present', ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
          target: { originDeploymentId: 'present', providerProfileId: 'google', provider: 'google', continuationDomain: 'present', model: 'gemini' },
          reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'present' }], createdAt: 1, expiresAt: 10_000 }];
      },
    };
    const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), reviewedOptions(() => { factories += 1; }), {
      ...enginePorts(), continuationStore: store, fetchImpl: async () => { fetches += 1; throw new Error('unexpected native entry'); },
    });
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'aa/google' };
    await assert.rejects(() => engine.respond(address, { model: address.publicModelId, fidelity: 'strict', input: [
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'present', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'missing', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'present', output: 'one' },
      { type: 'function_call_output', callId: 'missing', output: 'two' },
    ] }, executionContext()), (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'UnsupportedRequest' && error.publicReason === 'continuation-state-unavailable');
    assert.equal(factories, 0);
    assert.equal(fetches, 0);
  });

  it('refuses a best-effort partial tool-lease hit outside Google\'s replay contract before any factory', async () => {
    let factories = 0;
    let fetches = 0;
    const origin = 'anthropic-messages--fixture-anthropic-manual-budget--default';
    const store: ContinuationLeaseStore = {
      async put() {}, async consume() {},
      async resolve(lookup) {
        return [{ schemaVersion: 1, leaseId: 'present', ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
          target: { originDeploymentId: origin, providerProfileId: 'anthropic', provider: 'anthropic', continuationDomain: origin, model: 'fixture-anthropic-manual-budget' },
          reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'present' }], createdAt: 1, expiresAt: 10_000 }];
      },
    };
    const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), reviewedOptions(() => { factories += 1; }), {
      ...enginePorts(), continuationStore: store, fetchImpl: async () => { fetches += 1; throw new Error('unexpected native entry'); },
    });
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'aa/anthropic' };
    await assert.rejects(() => engine.respond(address, { model: address.publicModelId, fidelity: 'best_effort', input: [
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'present', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'missing', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'present', output: 'one' },
      { type: 'function_call_output', callId: 'missing', output: 'two' },
    ] }, executionContext()), (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'UnsupportedRequest' && error.publicReason === 'continuation-state-unavailable');
    assert.equal(factories, 0);
    assert.equal(fetches, 0);
  });

  it('fails a requested continuation before factory creation when its revision-pinned lease is absent', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(() => engine.respond(ADDRESS, REQUEST, {
      ownerKey: 'test-owner',
      lookupReferences: [{ key: { type: 'provider_handle', provider: 'synthetic', handle: 'stale' }, path: '$.previous' }],
    }), /continuation lease is missing/);
    assert.equal(factories, 0);
  });

  it('rejects a behavior removed from a Group before factory, credential, or provider entry', async () => {
    const source = compiled(false);
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(
      () => engine.respond(ADDRESS, { ...REQUEST, stream: true }, executionContext()),
      (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'UnsupportedRequest'
        && /does not admit requested behavior streaming\.lifecycle/.test(error.message),
    );
    assert.equal(factories, 0);
  });



  it('does not let a selected reasoning parameter authorize an unselected reasoning control', async () => {
    const reasoningEffortDomain = 'domain.synthetic.reasoning-low.v1';
    const source = compiled(true, reasoningEffortDomain);
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }, adapterRegistry(reasoningEffortDomain)), enginePorts());
    await assert.rejects(
      () => engine.respond(ADDRESS, {
        ...REQUEST,
        reasoning: { effort: 'low', budgetTokens: 999_999 },
      }, executionContext()),
      /does not admit behavior parameter reasoning\.thinking-budget-tokens/,
    );
    assert.equal(factories, 0);
  });

  it('rejects adaptive reasoning before factory or provider access', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(
      () => engine.respond(ADDRESS, { ...REQUEST, reasoning: { mode: 'adaptive' } }, executionContext()),
      /does not admit requested behavior reasoning\.control/,
    );
    assert.equal(factories, 0);
  });

  it('rejects a behavior identity without a closed Engine admission rule at compilation', () => {
    const source = compiled();
    const unsupported = {
      ...source,
      behaviorContractDefinitions: [...source.behaviorContractDefinitions, {
        behaviorContractId: 'behavior.synthetic.unadmitted.v1', capabilityId: 'synthetic.unadmitted',
        semanticOperationId: 'chat.completions', phase: 'request' as const, area: 'conversation' as const,
        parameterRequirements: [], requiredBehaviorContractIds: [],
      }],
      deploymentGroups: source.deploymentGroups.map((group) => ({
        ...group,
        operations: [{
          ...singleWireOperation(group),
          effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, {
            behaviorContractId: 'behavior.synthetic.unadmitted.v1', parameterBindings: [],
          }],
        }],
      })),
    } as CompiledProviderConfiguration;
    assert.throws(() => CompiledGroupConfiguration.compile(unsupported, {
      ...options(source), validator: { validate: () => unsupported },
    }, enginePorts()), /without a closed Engine admission rule/);
  });


  it('rejects a selected behavior that omits a trusted required behavior contract', () => {
    const source = compiled(false);
    const altered = {
      ...source,
      behaviorContractDefinitions: source.behaviorContractDefinitions.map((definition) => (
        definition.behaviorContractId === 'behavior.chat.history.v1'
          ? { ...definition, requiredBehaviorContractIds: ['behavior.chat.streaming.v1'] }
          : definition
      )),
    } as CompiledProviderConfiguration;
    assert.throws(() => CompiledGroupConfiguration.compile(altered, {
      ...options(source),
      behaviors: {
        ...fixtureCapabilityAuthority(source),
        behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
        getBehaviorContract: (id) => altered.behaviorContractDefinitions.find((definition) => definition.behaviorContractId === id),
        getParameterDomain: (id) => altered.parameterDomainDefinitions.find((domain) => domain.parameterDomainId === id),
      },
      validator: { validate: () => altered },
    }, enginePorts()), /omits a required behavior contract/);
  });

  it('rejects an optional behavior parameter without a closed Engine extractor at compilation', () => {
    const source = compiled();
    const parameterId = 'synthetic.optional-control';
    const parameterDomainId = 'domain.synthetic.optional-control.v1';
    const behaviorContractId = 'behavior.synthetic.optional-control.v1';
    const unsupported = {
      ...source,
      behaviorContractDefinitions: [...source.behaviorContractDefinitions, {
        behaviorContractId, capabilityId: 'reasoning.control', semanticOperationId: 'chat.completions',
        phase: 'request' as const, area: 'reasoning' as const,
        parameterRequirements: [{ parameterId, required: false }], requiredBehaviorContractIds: [],
      }],
      parameterDomainDefinitions: [...source.parameterDomainDefinitions, {
        parameterDomainId, parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: [true] },
      }],
      deploymentGroups: source.deploymentGroups.map((group) => ({
        ...group,
        operations: [{
          ...singleWireOperation(group),
          effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, {
            behaviorContractId, parameterBindings: [{ parameterId, parameterDomainId }],
          }],
        }],
      })),
    } as CompiledProviderConfiguration;
    assert.throws(() => CompiledGroupConfiguration.compile(unsupported, {
      ...options(source),
      behaviors: {
        ...fixtureCapabilityAuthority(source),
        behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
        getBehaviorContract: (id) => unsupported.behaviorContractDefinitions.find((definition) => definition.behaviorContractId === id),
        getParameterDomain: (id) => unsupported.parameterDomainDefinitions.find((domain) => domain.parameterDomainId === id),
      },
      validator: { validate: () => unsupported },
    }, enginePorts()), /invalid behavior parameter binding/);
  });

  it('rejects unknown output witnesses and request-phase observation contracts', () => {
    const source = compiled();
    const parameterId = 'observation.tool-call.omitted.output';
    const parameterDomainId = 'domain.synthetic.observed-output.v1';
    const observed = {
      ...source,
      behaviorContractDefinitions: [...source.behaviorContractDefinitions, structuredClone(CHAT_REASONING_OUTPUT)],
      parameterDomainDefinitions: [...source.parameterDomainDefinitions, {
        parameterDomainId, parameterId, bindingScope: { kind: 'ceiling-only' as const },
        domain: { kind: 'enum' as const, values: ['null'] },
      }],
      deploymentGroups: source.deploymentGroups.map((group) => ({
        ...group, operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, {
          behaviorContractId: CHAT_REASONING_OUTPUT.behaviorContractId,
          parameterBindings: [{ parameterId, parameterDomainId }],
        }] }],
      })),
    } as CompiledProviderConfiguration;
    const compile = () => CompiledGroupConfiguration.compile(observed, {
      ...options(source),
      behaviors: {
        ...fixtureCapabilityAuthority(source),
        behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
        getBehaviorContract: (id) => observed.behaviorContractDefinitions.find((definition) => definition.behaviorContractId === id),
        getParameterDomain: (id) => observed.parameterDomainDefinitions.find((domain) => domain.parameterDomainId === id),
      },
      validator: { validate: () => observed },
    }, enginePorts());
    observed.parameterDomainDefinitions.at(-1)!.domain = { kind: 'enum', values: ['unknown'] };
    assert.throws(compile, /untrusted witness domain/);
    observed.parameterDomainDefinitions.at(-1)!.domain = { kind: 'enum', values: ['null'] };
    observed.behaviorContractDefinitions.at(-1)!.phase = 'request';
    assert.throws(compile, /code-owned response contract/);
  });

  it('rejects multi-item history when the Group did not admit conversation history before factory creation', async () => {
    const source = compiled();
    const withoutHistory = {
      ...source,
      deploymentGroups: source.deploymentGroups.map((group) => ({
        ...group,
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: [] }],
      })),
    } as CompiledProviderConfiguration;
    let factories = 0;
    const engine = new CompiledGroupEngine(withoutHistory, {
      ...options(source, () => {
        factories += 1;
        return provider(() => ({ kind: 'success' }));
      }),
      validator: { validate: () => withoutHistory },
    }, enginePorts());
    await assert.rejects(
      () => engine.respond(ADDRESS, { ...REQUEST, input: [{ type: 'message', role: 'user', content: 'hello' }] }, executionContext()),
      /does not admit requested behavior conversation\.history/,
    );
    assert.equal(factories, 0);
  });

  it('rejects a redacted Anthropic reasoning carrier unless a reviewed compiled class admits it', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(() => engine.respond(ADDRESS, {
      ...REQUEST,
      input: [{
        type: 'reasoning', id: 'redacted', assistantMessageId: 'assistant', status: 'completed', content: [], summary: [],
        providerState: [{ type: 'anthropic.redacted_thinking', data: 'opaque' }],
      }],
    }, executionContext()), /does not admit requested behavior reasoning\.redacted-state/);
    assert.equal(factories, 0);
  });

  it('treats encrypted reasoning as provider continuation state even without a public state identifier', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(() => engine.respond(ADDRESS, {
      ...REQUEST,
      input: [{ type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', content: [], summary: [], encryptedContent: 'opaque-provider-state' }],
    }, executionContext()), /does not admit requested behavior continuation\.provider-state/);
    assert.equal(factories, 0);
  });

  it('treats xAI encrypted reasoning as provider continuation state though it carries no encryptedContent', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    await assert.rejects(() => engine.respond(ADDRESS, {
      ...REQUEST,
      input: [{ type: 'reasoning', id: 'reasoning', assistantMessageId: 'assistant', status: 'completed', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: 'opaque-xai-state' }] }],
    }, executionContext()), /does not admit requested behavior continuation\.provider-state/);
    assert.equal(factories, 0);
  });


  it('resets an uncommitted stream session before a typed cross-Group fallback', async () => {
    const source = compiled();
    const root = source.deploymentGroups[0]!;
    const first = source.deployments[0]!;
    const fallbackDeployment = { ...first, deploymentId: 'synthetic-one-test-stream-fallback' };
    const fallback = {
      ...root,
      groupId: 'synthetic-fourth-stream-fallback',
      publicModelId: 'synthetic-fourth-stream-fallback',
      deploymentIds: [fallbackDeployment.deploymentId],
    };
    const fallbackSource = reseal(source, [
      {
        ...root,
        routing: {
          ...root.routing,
          maxRequestNativeAttempts: 2,
          fallbackRules: [{ failureClassId: 'timeout', fallbackGroupIds: [fallback.groupId] }],
        },
      },
      fallback,
    ], [...source.deployments, fallbackDeployment]);
    let factories = 0;
    let sessions = 0;
    const composition = options(fallbackSource, () => {
      const attempt = factories++;
      return defineProvider({
        name: `synthetic-provider-${attempt}`, capabilities: [] as const,
        async chat(request: ChatRequest): Promise<ChatResponse> {
          return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        },
        async invoke(request: CanonicalResponseRequest) {
          const value = response(request.model);
          return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        },
        async *streamEvents() {
          const id = attempt === 0 ? 'resp_a' : 'resp_b';
          yield {
            responseIndex: 0, inputIndex: 0, candidateIndex: 0,
            event: { type: 'response.created', sequenceNumber: 0, responseId: id, response: { ...response('synthetic-one-upstream-model'), id, status: 'in_progress', completedAt: null, output: [] } },
          };
          if (attempt === 0) {
            throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-provider-0', model: 'synthetic-one-upstream-model', message: 'transient' });
          }
          yield {
            responseIndex: 0, inputIndex: 0, candidateIndex: 0,
            event: { type: 'response.completed', sequenceNumber: 1, responseId: id, response: { ...response('synthetic-one-upstream-model'), id } },
          };
        },
      });
    });
    const compositionWithProjection: CompileCompiledGroupsOptions = {
      ...composition,
      projections: { ...composition.projections,
      get: (id, version) => id === 'projection.synthetic-fourth' && version === '1.0.0'
        ? {
            implementationId: id, implementationVersion: version,
            assertProjection: () => {}, prepareCanonicalRequest: ({ request }) => request, admitFidelity: () => {},
            createStreamProjection: () => {
              const session = ++sessions;
              return { project: (event) => event.event.type === 'response.completed' ? [{ session, terminal: event.event.responseId }] : [] };
            },
          }
        : undefined },
    };
    const engine = new CompiledGroupEngine(fallbackSource, compositionWithProjection, enginePorts());
    const packets: CompiledProjectedStreamEvent[] = [];
    for await (const packet of engine.streamProjected(ADDRESS, REQUEST, executionContext())) packets.push(packet);

    assert.equal(factories, 2);
    assert.equal(sessions, 2, 'the fallback response.created receives a fresh session');
    assert.deepEqual(packets.map((packet) => packet.publicEvents), [[], [], [{ session: 2, terminal: 'resp_b' }]]);
  });

  it('rejects absent or mismatched trusted projections before a provider factory can run', () => {
    const source = compiled();
    let factories = 0;
    const base = options(source, () => { factories += 1; return provider(() => ({ kind: 'success' })); });
    assert.throws(() => CompiledGroupConfiguration.compile(source, {
      ...base,
      projections: { ...base.projections, get: () => undefined },
    }, enginePorts()), CompiledGroupError);
    assert.throws(() => CompiledGroupConfiguration.compile(source, {
      ...base,
      projections: {
        ...base.projections,
        get: (id, version) => ({
          implementationId: id, implementationVersion: version,
          assertProjection: () => { throw new Error('wrong executable projection'); },
          prepareCanonicalRequest: ({ request }) => request,
          admitFidelity: () => {},
          createStreamProjection: () => ({ project: () => [{}] }),
        }),
      },
    }, enginePorts()), /does not match its trusted projection/);
    assert.equal(factories, 0);
  });

  it('rejects a re-sealed projection or routing strategy that differs from trusted authority', () => {
    const source = compiled();
    const originalProjection = source.projectionContracts[0]!;
    const widenedProjection = {
      ...originalProjection,
      fidelityCeiling: {
        ...originalProjection.fidelityCeiling,
        allowedRequestModes: ['strict', 'best_effort'] as Array<'strict' | 'best_effort'>,
      },
    };
    const widenedProjectionSource = reseal(
      source,
      source.deploymentGroups.map((group) => ({ ...group, projectionContract: widenedProjection })),
      source.deployments,
      [widenedProjection],
    );
    assert.throws(() => CompiledGroupConfiguration.compile(widenedProjectionSource, {
      ...options(source), validator: { validate: () => widenedProjectionSource },
    }, enginePorts()), /trusted projection/);

    const originalStrategy = source.routingStrategies[0]!;
    const widenedStrategy = { ...originalStrategy, maximumNativeAttempts: 2 };
    const widenedStrategySource = reseal(
      source,
      source.deploymentGroups.map((group) => ({ ...group, routingStrategy: widenedStrategy })),
      source.deployments,
      source.projectionContracts,
      [widenedStrategy],
    );
    assert.throws(() => CompiledGroupConfiguration.compile(widenedStrategySource, {
      ...options(source), validator: { validate: () => widenedStrategySource },
    }, enginePorts()), /trusted routing/);
  });

  it('stops a capped Group before its second member and preserves typed fallback to a sibling Group', async () => {
    const source = compiled();
    const root = source.deploymentGroups[0]!;
    const first = source.deployments[0]!;
    const second = { ...first, deploymentId: 'synthetic-one-test-deployment-two' };
    const fallback = {
      ...root,
      groupId: 'synthetic-fourth-fallback',
      publicModelId: 'synthetic-fourth-fallback',
      deploymentIds: [first.deploymentId],
    };
    const fallbackSource = reseal(source, [
      {
        ...root,
        deploymentIds: [first.deploymentId, second.deploymentId],
        routing: {
          ...root.routing,
          fallbackRules: [{ failureClassId: 'timeout', fallbackGroupIds: [fallback.groupId] }],
          maxRequestNativeAttempts: 2,
        },
      },
      fallback,
    ], [...source.deployments, second]);
    let factories = 0;
    const calls: string[] = [];
    let receipt: CompiledServingReceipt | undefined;
    const engine = new CompiledGroupEngine(fallbackSource, options(fallbackSource, () => {
      const deployment = ['A', 'B', 'C', 'D'][factories++]!;
      return provider(() => {
        calls.push(deployment);
        return deployment === 'A' ? { kind: 'timeout' } : { kind: 'success' };
      });
    }), enginePorts());
    const value = await engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (selected) => { receipt = selected; } });
    assert.equal(value.responses[0]?.model, 'synthetic-one-upstream-model');
    assert.deepEqual(calls, ['A', 'C'], 'the complete [A, B] route set preserves affinity, but Group cap 1 stops B');
    assert.equal(factories, 3, 'complete sealed route sets are built for root and fallback Groups');
    assert.ok(receipt && receipt.kind !== 'provider-managed');
    assert.equal(catalogueReceipt(receipt).serving.groupId, fallback.groupId);
    assert.ok(receipt && receipt.kind !== 'provider-managed');
    assert.equal(catalogueReceipt(receipt).serving.deploymentId, first.deploymentId);

    await engine.respond(ADDRESS, REQUEST, { ...executionContext(), requiredServingReceipt: receipt });
    assert.deepEqual(calls, ['A', 'C', 'D'], 'native replay starts at the sealed serving Group and never retries the root');
    const factoriesBeforeInvalidReceipt = factories;
    await assert.rejects(
      () => engine.respond(ADDRESS, REQUEST, {
        ...executionContext(),
        requiredServingReceipt: { ...catalogueReceipt(receipt), serving: { ...catalogueReceipt(receipt).serving, groupId: 'unreachable-serving-group' } },
      }),
      /continuation target is unavailable/,
    );
    assert.equal(factories, factoriesBeforeInvalidReceipt, 'unreachable receipts fail before any provider factory can run');
  });

  it('uses a separately bundled provider failure for the sealed fallback without exceeding the cap', async () => {
    const foreignCore = await import(new URL('../../core/src/errors.js?compiled-fallback-foreign', import.meta.url).href);
    const foreignFailure = new foreignCore.ProviderError({
      kind: 'Provider', subkind: 'ServerError', provider: 'synthetic-provider', model: 'synthetic-one-upstream-model', message: 'private foreign failure',
    });
    assert.equal(foreignFailure instanceof RouterError, false);
    const source = compiled();
    const root = source.deploymentGroups[0]!;
    const first = source.deployments[0]!;
    const second = { ...first, deploymentId: 'synthetic-one-test-deployment-two' };
    const fallback = { ...root, groupId: 'synthetic-fourth-fallback', publicModelId: 'synthetic-fourth-fallback', deploymentIds: [first.deploymentId] };
    const fallbackSource = reseal(source, [
      {
        ...root,
        deploymentIds: [first.deploymentId, second.deploymentId],
        routing: { ...root.routing, fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [fallback.groupId] }], maxRequestNativeAttempts: 2 },
      },
      fallback,
    ], [...source.deployments, second]);
    let factories = 0;
    const calls: string[] = [];
    const engine = new CompiledGroupEngine(fallbackSource, options(fallbackSource, () => {
      const deployment = ['A', 'B', 'C'][factories++]!;
      return defineProvider({
        name: 'synthetic-provider', capabilities: [] as const,
        async chat(request: ChatRequest): Promise<ChatResponse> {
          return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        },
        async invoke(request: CanonicalResponseRequest) {
          calls.push(deployment);
          if (deployment === 'A') throw foreignFailure;
          const value = response(request.model);
          return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        },
      });
    }), enginePorts());
    const value = await engine.respond(ADDRESS, REQUEST, executionContext());
    assert.equal(value.responses[0]?.model, 'synthetic-one-upstream-model');
    assert.deepEqual(calls, ['A', 'C'], 'foreign availability failure selects only the sealed sibling fallback');
    assert.equal(factories, 3, 'the capped root never enters its second admitted member');
  });

  it("falls back to a sibling Group on a refused key, but not when the refusal is itself malformed", async () => {
    const source = compiled();
    const root = source.deploymentGroups[0]!;
    const first = source.deployments[0]!;
    const fallback = { ...root, groupId: 'synthetic-fourth-fallback', publicModelId: 'synthetic-fourth-fallback', deploymentIds: [first.deploymentId] };
    const fallbackSource = reseal(source, [
      { ...root, routing: { ...root.routing, fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [fallback.groupId] }], maxRequestNativeAttempts: 2 } },
      fallback,
    ], source.deployments);
    for (const [refusal, expected] of [
      [{ status: 401, subkind: 'Authentication' }, ['A', 'B']],
      [{ status: 401, subkind: 'Authentication', invalidResponse: true }, ['A']],
    ] as const) {
      let factories = 0;
      const calls: string[] = [];
      const engine = new CompiledGroupEngine(fallbackSource, options(fallbackSource, () => {
        const deployment = ['A', 'B'][factories++]!;
        return heldProvider(deployment, calls, Promise.resolve(), deployment === 'A' ? refusal : 'success');
      }), enginePorts());
      const run = engine.respond(ADDRESS, REQUEST, executionContext());
      if (expected.length === 1) await assert.rejects(run);
      else await run;
      assert.deepEqual(calls, expected, JSON.stringify(refusal));
    }
  });

  it('never exceeds an individual Group attempt ceiling even when it has more members', async () => {
    const source = compiled();
    const first = source.deployments[0]!;
    const withTwoMembers = reseal(source, source.deploymentGroups.map((group) => ({
      ...group, deploymentIds: [first.deploymentId, 'synthetic-one-test-deployment-two'],
    })), [...source.deployments, { ...first, deploymentId: 'synthetic-one-test-deployment-two' }]);
    let calls = 0;
    const engine = new CompiledGroupEngine(withTwoMembers, options(withTwoMembers, () => provider(() => {
      calls += 1;
      return { kind: 'timeout' };
    })), enginePorts());
    await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()));
    assert.equal(calls, 1);
  });

  it('hands a gateway the native payload only when its ports keep raw and the request asks', async () => {
    const source = compiled();
    const seen: CanonicalRequestContext[] = [];
    const rawProvider = (): ProviderClient => defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      async chat(request: ChatRequest): Promise<ChatResponse> {
        return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      },
      async invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
        seen.push(ctx);
        ctx.captureRaw?.({ native: 'body' });
        return { responses: [response(request.model)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
      async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
        seen.push(ctx);
        ctx.captureRawEvent?.({ native: 'event' });
        const value = response(request.model);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed' as const, sequenceNumber: 0, responseId: value.id, response: value } };
      },
    });
    const run = async (keepRaw: boolean | undefined, ask: boolean) => {
      const captured: unknown[] = [];
      const engine = new CompiledGroupEngine(source, options(source, rawProvider), {
        ...enginePorts(),
        ...(keepRaw === undefined ? {} : { keepRaw }),
      });
      const context = {
        ...executionContext(),
        ...(ask ? { captureRaw: (raw: unknown) => captured.push(raw), captureRawEvent: (raw: unknown) => captured.push(raw) } : {}),
      };
      await engine.respond(ADDRESS, REQUEST, context);
      for await (const _event of engine.stream(ADDRESS, REQUEST, context)) void _event;
      return captured;
    };
    assert.deepEqual(await run(true, true), [{ native: 'body' }, { native: 'event' }]);
    seen.length = 0;
    for (const [keepRaw, ask] of [[undefined, true], [false, true], [true, false]] as const) {
      assert.deepEqual(await run(keepRaw, ask), [], `keepRaw=${String(keepRaw)} ask=${ask}`);
    }
    for (const ctx of seen) {
      assert.equal('captureRaw' in ctx || 'captureRawEvent' in ctx, false, 'no capture hook reaches the provider unless both allow it');
    }
  });

  it('hands the provider the caller\'s owner key as its prompt-cache scope, buffered and streamed', async () => {
    const source = compiled();
    const scopes: (string | undefined)[] = [];
    const scopedProvider = (): ProviderClient => defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      async chat(): Promise<ChatResponse> { throw new Error('unused'); },
      async invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
        scopes.push(ctx.promptCacheScope);
        return { responses: [response(request.model)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
      async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
        scopes.push(ctx.promptCacheScope);
        const value = response(request.model);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed' as const, sequenceNumber: 0, responseId: value.id, response: value } };
      },
    });
    const engine = new CompiledGroupEngine(source, options(source, scopedProvider), enginePorts());
    for (const ownerKey of ['owner-a', 'owner-b']) {
      const context = { ...executionContext(), ownerKey };
      await engine.respond(ADDRESS, REQUEST, context);
      for await (const _event of engine.stream(ADDRESS, REQUEST, context)) void _event;
    }
    assert.deepEqual(scopes, ['owner-a', 'owner-a', 'owner-b', 'owner-b']);
  });

  it('bounds the native stream events it hands a gateway by the buffered stream ceiling', async () => {
    const source = compiled();
    const oversized = { native: 'x'.repeat(MAX_BUFFERED_STREAM_BYTES) };
    const provider = (): ProviderClient => defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      async chat(request: ChatRequest): Promise<ChatResponse> {
        return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      },
      async *streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext) {
        ctx.captureRawEvent?.({ native: 'first' });
        ctx.captureRawEvent?.(oversized);
        ctx.captureRawEvent?.({ native: 'after' });
        const value = response(request.model);
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed' as const, sequenceNumber: 0, responseId: value.id, response: value } };
      },
    });
    const captured: unknown[] = [];
    let truncations = 0;
    const engine = new CompiledGroupEngine(source, options(source, provider), { ...enginePorts(), keepRaw: true });
    const events: unknown[] = [];
    for await (const event of engine.stream(ADDRESS, REQUEST, {
      ...executionContext(),
      captureRawEvent: (raw: unknown) => captured.push(raw),
      onRawEventsTruncated: () => { truncations += 1; },
    })) events.push(event);
    assert.equal(events.length, 1, 'the stream itself is served');
    assert.deepEqual(captured, [{ native: 'first' }]);
    assert.equal(truncations, 1);
  });

  describe('the fallback walk', () => {
    // A root Group whose timeout falls back through `fallbackGroupIds`, each
    // fallback Group on its own deployment. Validation is bypassed so a rule
    // can name a Group that is missing or projects elsewhere, as a stale plan could.
    function walk(
      fallbackGroupIds: readonly string[],
      fallbacks: readonly { readonly groupId: string; readonly clientDialectId?: string }[],
      maxRequestNativeAttempts = 3,
    ) {
      const source = compiled();
      const root = source.deploymentGroups[0]!;
      const deployment = source.deployments[0]!;
      const deploymentOf = (groupId: string) => `${groupId}-deployment`;
      const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
      const plan = sealArtifact('compiled-provider-configuration.v1', {
        ...unsealed,
        deployments: [...source.deployments, ...fallbacks.map((group) => ({ ...deployment, deploymentId: deploymentOf(group.groupId) }))],
        deploymentGroups: [
          { ...root, routing: { ...root.routing, fallbackRules: [{ failureClassId: 'timeout' as const, fallbackGroupIds: [...fallbackGroupIds] }], maxRequestNativeAttempts } },
          ...fallbacks.map((group) => ({
            ...root, groupId: group.groupId, publicModelId: group.groupId, clientDialectId: group.clientDialectId ?? root.clientDialectId, deploymentIds: [deploymentOf(group.groupId)],
          })),
        ],
      }) as CompiledProviderConfiguration;
      const calls: string[] = [];
      const failing = new Set<string>([deployment.deploymentId]);
      const engine = new CompiledGroupEngine(plan, {
        ...options(plan, ({ deployment: selected }) => provider(() => {
          calls.push(selected.deploymentId === deployment.deploymentId ? root.groupId : selected.deploymentId.replace(/-deployment$/u, ''));
          return failing.has(selected.deploymentId) ? { kind: 'timeout' } : { kind: 'success' };
        })),
        validator: { validate: () => plan },
      }, enginePorts());
      return { engine, calls, failing, root, deploymentOf };
    }

    it('reaches each fallback Group only after the ones before it failed', async () => {
      const served = walk(['fallback-ok', 'fallback-missing'], [{ groupId: 'fallback-ok' }]);
      await served.engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(served.calls, ['synthetic-fourth-chat', 'fallback-ok'], 'a missing later fallback is never examined');

      const failed = walk(['fallback-failing', 'fallback-missing'], [{ groupId: 'fallback-failing' }]);
      failed.failing.add(failed.deploymentOf('fallback-failing'));
      await assert.rejects(() => failed.engine.respond(ADDRESS, REQUEST, executionContext()), /^CompiledGroupError: .*fallback Group fallback-missing is unavailable$/u);
      assert.deepEqual(failed.calls, ['synthetic-fourth-chat', 'fallback-failing'], 'the missing Group is reported only after the one before it ran');
    });

    it('stops when the attempt budget is spent and surfaces the last real failure', async () => {
      const spent = walk(['fallback-one', 'fallback-two'], [{ groupId: 'fallback-one' }, { groupId: 'fallback-two' }], 2);
      spent.failing.add(spent.deploymentOf('fallback-one'));
      await assert.rejects(
        () => spent.engine.respond(ADDRESS, REQUEST, executionContext()),
        (error: unknown) => error instanceof NetworkError && error.message === 'timeout',
      );
      assert.deepEqual(spent.calls, ['synthetic-fourth-chat', 'fallback-one'], 'the second fallback is never reached');

      // A Group the spent walk never reaches is not reported unavailable.
      const unreached = walk(['fallback-one', 'fallback-missing'], [{ groupId: 'fallback-one' }], 2);
      unreached.failing.add(unreached.deploymentOf('fallback-one'));
      await assert.rejects(
        () => unreached.engine.respond(ADDRESS, REQUEST, executionContext()),
        (error: unknown) => error instanceof NetworkError && error.message === 'timeout',
      );
      assert.deepEqual(unreached.calls, ['synthetic-fourth-chat', 'fallback-one']);
    });

    it('never falls back from a pinned continuation', async () => {
      const pinned = walk(['fallback-ok'], [{ groupId: 'fallback-ok' }]);
      pinned.failing.clear();
      let receipt: CompiledServingReceipt | undefined;
      await pinned.engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (selected) => { receipt = selected; } });
      assert.ok(receipt !== undefined && receipt.kind !== 'provider-managed');
      assert.equal(catalogueReceipt(receipt).serving.groupId, pinned.root.groupId);
      pinned.failing.add(pinned.root.deploymentIds[0]!);
      const requiredServingReceipt = receipt;
      await assert.rejects(
        () => pinned.engine.respond(ADDRESS, REQUEST, { ...executionContext(), requiredServingReceipt }),
        (error: unknown) => extractRouterErrorData(error)?.kind === 'Network',
      );
      assert.deepEqual(pinned.calls, ['synthetic-fourth-chat', 'synthetic-fourth-chat'], 'the timeout is eligible, but the pin keeps the turn on its Group');
    });

    it('refuses a preserved native request by the projection it does not match', async () => {
      const source = compiled();
      const projection = source.projectionContracts[0]!;
      const association = {
        clientDialectId: ADDRESS.clientDialectId,
        requestContractId: projection.requestContractId,
      };
      const preserved = (clientDialectId: string): CanonicalResponseRequest => {
        const request: CanonicalResponseRequest = { ...REQUEST };
        issueNativeRequestPreservationMarker(request, { association: { ...association, clientDialectId }, publicModel: ADDRESS.publicModelId });
        return request;
      };
      const admitted = walk([], []);
      await assert.rejects(
        () => admitted.engine.respond(ADDRESS, preserved('elsewhere.chat'), executionContext()),
        (error: unknown) => error instanceof CompiledGroupError && error.message.endsWith('native request preservation is incompatible with the admitted public Group'),
      );
      assert.deepEqual(admitted.calls, []);
      const serving = walk(['fallback-elsewhere'], [{ groupId: 'fallback-elsewhere', clientDialectId: 'elsewhere.chat' }]);
      await assert.rejects(
        () => serving.engine.respond(ADDRESS, preserved(ADDRESS.clientDialectId), executionContext()),
        (error: unknown) => error instanceof CompiledGroupError && error.message.endsWith('native request preservation is incompatible with this serving Group'),
      );
      assert.deepEqual(serving.calls, ['synthetic-fourth-chat'], 'the fallback is refused before its provider is called');
    });
  });

  describe('routing.ordered.v1', () => {
    it('moves past a member whose provider account cannot serve (402, 412), but not past a caller rejection', async () => {
      for (const status of [402, 412]) {
        const calls: string[] = [];
        const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), id === 'A' ? { status } : 'success'), createHealthTracker());
        await engine.respond(ADDRESS, REQUEST, executionContext());
        assert.deepEqual(calls, ['A', 'B'], `HTTP ${status}`);
      }
      for (const status of [400, 413, 422]) {
        const calls: string[] = [];
        const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), id === 'A' ? { status } : 'success'), createHealthTracker());
        await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()));
        assert.deepEqual(calls, ['A'], `HTTP ${status}`);
      }
      const calls: string[] = [];
      const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), id === 'A' ? { status: 402, invalidResponse: true } : 'success'), createHealthTracker());
      await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()));
      assert.deepEqual(calls, ['A'], 'a malformed answer is not an account the next member could stand in for');
    });

    it('moves past a 404 unless a structured field identifies another model or parameter, buffered and streamed', async () => {
      const missing: readonly ((model: string) => unknown)[] = [
        (model) => ({ error: { code: 'model_not_found', message: `Model not found: ${model}` } }),
        () => ({ error: { type: 'error', code: 'NOT_FOUND', param: 'model', message: 'Model not found, inaccessible, and/or not deployed' } }),
        () => ({ code: 404, reason: 'MODEL_NOT_FOUND', message: 'model not found' }),
        () => ({ type: 'error', error: { type: 'not_found_error', message: 'Model not available.' } }),
        (model) => ({ type: 'error', error: { type: 'not_found_error', message: `model: ${model}` } }),
        (model) => ({ error: { type: 'not_found_error', message: `The model \`${model}\` does not exist` } }),
        (model) => ({ error: { type: 'resource_not_found_error', message: `Not found the model ${model} or Permission denied` } }),
        (model) => ({ error: { code: 'not-found', message: `The model ${model} does not exist or your team does not have access to it.` } }),
        (model) => ({ error: { code: 404, status: 'NOT_FOUND', message: `models/${model} is not found for API version v1beta` } }),
        (model) => [{ error: { code: 404, status: 'NOT_FOUND', message: `Publisher model \`projects/fixture/locations/global/publishers/fixture/models/${model}\` was not found` } }],
        () => ({ type: 'error', error: { type: 'not_found_error', message: 'File `file_fixture` not found.' } }),
        () => ({ type: 'error', error: { type: 'not_found_error', message: 'Invalid URL (POST /v1/messages)' } }),
        () => ({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found: cached content metadata for 1.' } }),
        () => ({ error: 'please check the model you provided' }),
        () => ({ message: 'no Route matched with those values', request_id: 'fixture' }),
        () => ({ error_code: 'ENDPOINT_NOT_FOUND' }),
        (model) => ({ error: { message: 'x'.repeat(4096), model_id: model } }),
      ];
      const terminal: readonly HeldFailure[] = [
        { status: 404, body: () => ({ error: { code: 'route_not_found' } }) },
        { status: 404, body: () => ({ path: '/wrong' }) },
        { status: 404, body: () => ({ error: { model_id: 'other', message: 'x'.repeat(4096) } }) },
        { status: 404, body: () => ({ error: { message: 'x'.repeat(4096), param: 'file' } }) },
        { status: 404, body: () => ({ type: 'error', error: { type: 'not_found_error', model_id: 'another-model' } }) },
        { status: 404, body: () => ({ error: { type: 'invalid_request_error', code: 'previous_response_not_found', param: 'previous_response_id', message: 'fixture' } }) },
        { status: 400, body: () => ({ error: { type: 'invalid_request_error', code: 'model_not_found', message: 'fixture' } }) },
      ];
      const walk = async (failure: HeldFailure, stream: boolean): Promise<{ readonly calls: string[]; readonly failed: (number | undefined)[]; readonly served: boolean }> => {
        const calls: string[] = [], failed: (number | undefined)[] = [];
        const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), id === 'A' ? failure : 'success'), createHealthTracker());
        const context = { ...executionContext(), observer: (event: Parameters<NonNullable<CompiledExecutionContext['observer']>>[0]) => {
          if (event.stage === 'error' && event.error.kind === 'Provider') failed.push(event.error.statusCode);
        } };
        try {
          if (stream) for await (const _event of engine.stream(ADDRESS, { ...REQUEST, stream: true }, context)) { /* drained */ }
          else await engine.respond(ADDRESS, REQUEST, context);
          return { calls, failed, served: true };
        } catch { return { calls, failed, served: false }; }
      };
      for (const stream of [false, true]) {
        assert.deepEqual(await walk({ status: 404 }, stream), { calls: ['A', 'B'], failed: [404], served: true });
        for (const body of missing) {
          assert.deepEqual(await walk({ status: 404, body }, stream), { calls: ['A', 'B'], failed: [404], served: true }, `${stream} ${JSON.stringify(body('MODEL'))}`);
        }
        for (const failure of terminal) {
          assert.deepEqual(await walk(failure, stream), { calls: ['A'], failed: [failure.status], served: false }, `${stream} ${JSON.stringify(failure.body?.('MODEL'))}`);
        }
      }
    });

    it("moves past a member whose provider refuses the router's own key", async () => {
      const refusals: readonly HeldFailure[] = [
        { status: 401, subkind: 'Authentication' },
        { status: 403, subkind: 'PermissionDenied' },
        { status: 401 },
        { status: 403 },
        { status: 400, credentialFault: true },
        { status: 402, credentialFault: true },
      ];
      for (const refusal of refusals) {
        const calls: string[] = [];
        const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), id === 'A' ? refusal : 'success'), createHealthTracker());
        await engine.respond(ADDRESS, REQUEST, executionContext());
        assert.deepEqual(calls, ['A', 'B'], JSON.stringify(refusal));
      }
    });

    it("classifies a member's pre-commit stream error by that member's own wire", async () => {
      // The same rate_limit_error code is a documented rate limit only on Messages.
      const calls: string[] = [];
      const engine = routedEngine(onWires(routedGroups(ORDERED), { B: 'anthropic.messages' }), (id) => defineProvider({
        name: 'synthetic-provider', capabilities: [] as const,
        async chat(): Promise<ChatResponse> { throw new Error('unused'); },
        async *streamEvents() {
          calls.push(id);
          yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'error' as const, sequenceNumber: 0, responseId: `resp_${id}`, error: { code: 'rate_limit_error', message: 'provider response failed' } } };
        },
      }), createHealthTracker());
      let failure: unknown;
      try {
        for await (const _event of engine.stream(ADDRESS, { ...REQUEST, stream: true }, executionContext())) assert.fail('unexpected public output');
      } catch (error) { failure = error; }
      const data = extractRouterErrorData(failure);
      const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
      assert.deepEqual(last?.kind === 'Provider' ? [last.subkind, last.statusCode] : last, ['RateLimit', 429]);
      assert.deepEqual(calls, ['A', 'B']);
    });

    it("lists only the provider APIs of ready members in a Group's client profile", () => {
      const source = onWires(routedGroups(ORDERED, { members: ['A', 'B', 'C'] }), { B: 'openai.chat-completions' });
      const listed = (ready: readonly string[]) => routedEngine(source, (id) => heldProvider(id, [], Promise.resolve()), undefined, (id) => ready.includes(id))
        .all()[0]!.clientProfile!.providerDialectIds;
      assert.deepEqual(listed(['A', 'B', 'C']), ['synthetic-one.chat', 'openai.chat-completions']);
      assert.deepEqual(listed(['A', 'C']), ['synthetic-one.chat']);
      assert.deepEqual(listed(['B']), ['openai.chat-completions']);
    });

    it('sends an image only to members that read images when the first member on another wire does not', async () => {
      const source = onWires(withImageMembers(routedGroups(ORDERED), ['B']), { A: 'anthropic.messages' });
      const image: CanonicalResponseRequest = { ...REQUEST, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }] };
      for (const stream of [false, true]) {
        const send = async (request: CanonicalResponseRequest, outcome: 'success' | 'timeout', isReady?: (id: string) => boolean) => {
          const calls: string[] = [];
          const engine = routedEngine(source, (id) => heldProvider(id, calls, Promise.resolve(), outcome), undefined, isReady);
          let failed = false;
          try {
            if (stream) for await (const _event of engine.stream(ADDRESS, { ...request, stream }, executionContext())) { /* drain */ }
            else await engine.respond(ADDRESS, request, executionContext());
          } catch { failed = true; }
          return { calls, failed };
        };
        assert.deepEqual(await send(REQUEST, 'success'), { calls: ['A'], failed: false }, `text, stream=${stream}`);
        assert.deepEqual(await send(image, 'success'), { calls: ['B'], failed: false }, `image, stream=${stream}`);
        assert.deepEqual(await send(image, 'timeout'), { calls: ['B'], failed: true }, `image after a timeout, stream=${stream}`);
        assert.deepEqual(await send(image, 'success', (id) => id === 'A'), { calls: [], failed: true }, `image with only A ready, stream=${stream}`);
      }
    });

    it('answers with the credential fault when every member refuses the key', async () => {
      for (const stream of [false, true]) {
        const calls: string[] = [];
        const engine = routedEngine(routedGroups(ORDERED), (id) => heldProvider(id, calls, Promise.resolve(), { status: 401, subkind: 'Authentication' }), createHealthTracker());
        const run = stream
          ? async () => { for await (const _event of engine.stream(ADDRESS, { ...REQUEST, stream: true }, executionContext())) { /* drain */ } }
          : () => engine.respond(ADDRESS, REQUEST, executionContext());
        await assert.rejects(run, (error: unknown) => {
          const data = extractRouterErrorData(error);
          const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
          return last?.kind === 'Provider' && last.subkind === 'Authentication' && last.statusCode === 401;
        }, `stream=${stream}`);
        assert.deepEqual(calls, ['A', 'B'], `stream=${stream}`);
      }
    });

    it('never exceeds the Group attempt ceiling', async () => {
      const calls: string[] = [];
      const timeout = (id: string) => heldProvider(id, calls, Promise.resolve(), 'timeout');
      await assert.rejects(() => routedEngine(routedGroups(ORDERED, { maxTotalNativeAttempts: 1 }), timeout, createHealthTracker()).respond(ADDRESS, REQUEST, executionContext()));
      assert.deepEqual(calls, ['A'], 'a ceiling of one stops before the second member');
      calls.length = 0;
      await assert.rejects(() => routedEngine(routedGroups(ORDERED, { members: ['A', 'B', 'C'] }), timeout, createHealthTracker()).respond(ADDRESS, REQUEST, executionContext()));
      assert.deepEqual(calls, ['A', 'B'], 'the strategy maximum of two bounds a three-member Group');
    });


  });



  it('rejects an unavailable receipt-pinned member without falling through', async () => {
    const source = compiled();
    const first = source.deployments[0]!;
    const second = { ...first, deploymentId: 'synthetic-one-test-deployment-two' };
    const withTwoMembers = reseal(source, source.deploymentGroups.map((group) => ({
      ...group, deploymentIds: [first.deploymentId, second.deploymentId],
    })), [...source.deployments, second]);
    let factories = 0;
    const engine = new CompiledGroupEngine(withTwoMembers, options(withTwoMembers, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts((deploymentId) => deploymentId === first.deploymentId));
    await assert.rejects(() => engine.respond(ADDRESS, REQUEST, {
      ...executionContext(),
      requiredServingReceipt: {
        authority: { tenantId: withTwoMembers.tenantId, configurationRevision: withTwoMembers.revision, configurationContentDigest: withTwoMembers.contentDigest },
        root: { groupId: withTwoMembers.deploymentGroups[0]!.groupId, clientDialectId: ADDRESS.clientDialectId, publicModelId: ADDRESS.publicModelId },
        serving: { groupId: withTwoMembers.deploymentGroups[0]!.groupId, deploymentId: second.deploymentId },
      },
    }), /continuation target is unavailable/);
    assert.equal(factories, 0);
  });

  it('refuses a ModelGroup receipt on a DeploymentGroup address before any provider factory runs', async () => {
    const source = compiled();
    let factories = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    let receipt: CompiledServingReceipt | undefined;
    await engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (selected) => { receipt = selected; } });
    assert.ok(receipt && receipt.kind !== 'provider-managed');
    assert.equal(catalogueReceipt(receipt).serving.modelGroupId, undefined, 'a DeploymentGroup address never names a ModelGroup');
    const factoriesBefore = factories;
    await assert.rejects(
      () => engine.respond(ADDRESS, REQUEST, {
        ...executionContext(),
        requiredServingReceipt: { ...catalogueReceipt(receipt), serving: { ...catalogueReceipt(receipt).serving, modelGroupId: 'synthetic-model-group' } },
      }),
      (error: unknown) => isCompiledGroupError(error) && error.kind === 'NotFound'
        && /outside the addressed authority/.test(error.message),
    );
    assert.equal(factories, factoriesBefore);
  });


  it('pins a native continuation to its actual non-first deployment before routing can enter another member', async () => {
    const source = compiled();
    const first = source.deployments[0]!;
    const second = { ...first, deploymentId: 'synthetic-one-test-deployment-two' };
    const withTwoMembers = reseal(source, source.deploymentGroups.map((group) => ({
      ...group,
      deploymentIds: [first.deploymentId, second.deploymentId],
      routing: { ...group.routing, maxRequestNativeAttempts: 2 },
    })), [...source.deployments, second]);
    let factories = 0;
    const engine = new CompiledGroupEngine(withTwoMembers, options(withTwoMembers, () => {
      factories += 1;
      return provider(() => ({ kind: 'success' }));
    }), enginePorts());
    let selected: string | undefined;
    await engine.respond(ADDRESS, REQUEST, {
      ...executionContext(),
      requiredServingReceipt: {
        authority: { tenantId: withTwoMembers.tenantId, configurationRevision: withTwoMembers.revision, configurationContentDigest: withTwoMembers.contentDigest },
        root: { groupId: withTwoMembers.deploymentGroups[0]!.groupId, clientDialectId: ADDRESS.clientDialectId, publicModelId: ADDRESS.publicModelId },
        serving: { groupId: withTwoMembers.deploymentGroups[0]!.groupId, deploymentId: second.deploymentId },
      },
      onServingReceipt: (receipt) => { selected = catalogueReceipt(receipt).serving.deploymentId; },
    });
    assert.equal(factories, 1, 'only the pinned member constructs a provider route');
    assert.equal(selected, second.deploymentId);
  });
});

describe('compiled cross-dialect degradation admission', () => {
  const DEGRADATION = {
    degradationId: 'drop-public-dialect-beta',
    operationId: 'chat.completions',
    when: { semanticFeatureId: 'advisory.public-dialect-beta' as const, canonicalPath: '$.publicDialect.anthropicBeta' },
    action: 'omit' as const,
    semanticClass: 'advisory' as const,
    resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.synthetic.public_beta_omitted' },
  };
  const CARRIER = {
    clientDialectId: ADDRESS.clientDialectId,
    reportCarrierId: 'fidelity-report-header',
    contractVersion: 'degradation-report.v1' as const,
  };
  const DROP = {
    code: DEGRADATION.resultContract.reportCode as `provider.degradation.${string}`,
    path: DEGRADATION.when.canonicalPath,
    feature: 'Anthropic beta header',
    action: DEGRADATION.action,
    source: 'anthropic.messages.anthropic-beta',
    reason: 'The target dialect has no carrier for this Anthropic transport convention.',
  };

  function bestEffortCompiled(
    defaultMode: 'strict' | 'best_effort' = 'best_effort',
    rule: AdapterRegistrySnapshot['manifests'][number]['operations'][number]['degradationRules'][number] = DEGRADATION,
  ): { readonly source: CompiledProviderConfiguration; readonly adapters: AdapterRegistrySnapshot } {
    const catalogueSource = syntheticCatalogue();
    const { contentDigest: _catalogueDigest, revision: _catalogueRevision, ...catalogueBody } = catalogueSource;
    const catalogue = sealArtifact('catalogue.v1', {
      ...catalogueBody,
      endpoints: catalogueSource.endpoints.map((endpoint) => ({
        ...endpoint,
        routes: endpoint.routes.map((route) => ({ ...route, degradationIds: [rule.degradationId] })),
      })),
    });
    const tenantSource = syntheticTenant();
    const { contentDigest: _tenantDigest, revision: _tenantRevision, ...tenantBody } = tenantSource;
    const tenantConfiguration = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
      ...tenantBody,
      fidelityPolicies: [{
        policyVersion: 'fidelity-admission-policy.v1' as const,
        policyId: 'synthetic-strict',
        mode: 'best_effort' as const,
        defaultMode,
        operationApprovals: [{
          operationId: 'chat.completions',
          clientDialectId: CARRIER.clientDialectId,
          reportCarrierId: CARRIER.reportCarrierId,
          approvedDegradationIds: [rule.degradationId],
        }],
      }],
    }));
    const adapterSource = adapterRegistry();
    const { contentDigest: _adapterDigest, revision: _adapterRevision, ...adapterBody } = adapterSource;
    const adapters = AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
      ...adapterBody,
      manifests: adapterSource.manifests.map((manifest) => ({
        ...manifest,
        operations: manifest.operations.map((operation) => ({
          ...operation, degradationRules: [rule], reportCarriers: [CARRIER],
        })),
      })),
    }));
    const projectionSource = projectionRegistry();
    const { contentDigest: _projectionDigest, revision: _projectionRevision, ...projectionBody } = projectionSource;
    const projections = ProjectionContractRegistrySnapshotSchema.parse(sealArtifact('projection-contract-registry-snapshot.v1', {
      ...projectionBody,
      contracts: projectionSource.contracts.map((contract) => ({
        ...contract,
        fidelityCeiling: {
          allowedRequestModes: ['strict', 'best_effort'],
          allowedDegradationIds: [rule.degradationId],
          reportCarriers: [CARRIER],
        },
      })),
    }));
    return {
      source: compileProviderConfiguration({
        catalogue, tenantConfiguration, adapterRegistry: adapters,
        behaviorContractRegistry: behaviorRegistry(),
        projectionContractRegistry: projections, routingStrategyRegistry: routingRegistry(),
      }),
      adapters,
    };
  }

  function engineFor(
    compiledSource: { readonly source: CompiledProviderConfiguration; readonly adapters: AdapterRegistrySnapshot },
    degradations: readonly unknown[],
    projectionOmissions: readonly unknown[] = [],
  ) {
    const { source, adapters } = compiledSource;
    const base = options(source, () => provider(() => ({ kind: 'success' })), adapters);
    return new CompiledGroupEngine(source, {
      ...base,
      projections: {
        ...base.projections,
        get: (id, version) => {
          const implementation = base.projections.get(id, version);
          return implementation === undefined ? undefined : {
            ...implementation,
            prepareCanonicalRequest: ({ request }) => ({ request, degradations: degradations as never, projectionOmissions: projectionOmissions as never }),
          };
        },
      },
    }, enginePorts());
  }

  it('compiles a reviewed client-dialect degradation into the Group admission', () => {
    const { source } = bestEffortCompiled();
    const admission = singleWireOperation(source.deploymentGroups[0]!).fidelityAdmission;
    assert.deepEqual([...admission.requestModes].sort(), ['best_effort', 'strict']);
    assert.equal(admission.defaultMode, 'best_effort');
    assert.deepEqual(admission.degradationDecisions.map((entry) => entry.degradationId), [DEGRADATION.degradationId]);
    assert.equal(admission.degradationDecisions[0]?.resultContract.reportCode, DEGRADATION.resultContract.reportCode);
  });

  it('can compare a historical catalogue but never serves a Group approving search omission', () => {
    const { source, adapters } = bestEffortCompiled('best_effort', {
      ...DEGRADATION, degradationId: 'unsafe-search', action: 'omit', semanticClass: 'operational',
      when: { semanticFeatureId: 'operational.hosted-tool-access', canonicalPath: '$.tools' },
    });
    const registration = options(source, () => assert.fail('refuse before creating a provider'), adapters);
    assert.throws(() => new CompiledGroupEngine(source, registration, enginePorts()), /may only translate hosted web search/u);
  });

  it('retained authority cannot borrow permission from only the selected static member', () => {
    const { source, adapters } = bestEffortCompiled();
    const member = source.deployments[0]!;
    const group = source.deploymentGroups[0]!;
    member.operations[0]!.fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
    singleWireOperation(group).fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
    const sibling = { ...structuredClone(member), deploymentId: 'unapproved-static-sibling' };
    delete sibling.operations[0]!.reviewedDegradationApprovals;
    source.deployments.push(sibling);
    group.deploymentIds.push(sibling.deploymentId);
    let factories = 0;
    const base = options(source, () => { factories++; return provider(() => ({ kind: 'success' })); }, adapters);
    const bypass = { ...base, validator: { validate: () => source } };
    // A Group's approvals are the union of its members': one member without
    // them leaves them standing, but none may come from no member.
    assert.doesNotThrow(() => new CompiledGroupEngine(source, bypass, enginePorts()));
    delete member.operations[0]!.reviewedDegradationApprovals;
    assert.throws(() => new CompiledGroupEngine(source, bypass, enginePorts()), /admits fidelity no member admits/);
    assert.equal(factories, 0);
    delete singleWireOperation(group).reviewedDegradationApprovals;
    assert.doesNotThrow(() => new CompiledGroupEngine(source, bypass, enginePorts()));
    assert.equal(factories, 0);
  });


  it('trusted admission rejects retained rule and carrier forgeries even with a bypassed loader', () => {
    for (const edit of [{ reportCarrierId: 'forged-carrier' }, { action: 'provider_default' },
      { resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.forged' } }]) {
      const { source, adapters } = bestEffortCompiled();
      Object.assign(source.deployments[0]!.operations[0]!.reviewedDegradationApprovals![0]!, edit);
      const base = options(source, () => { throw new Error('factory must not run'); }, adapters);
      assert.throws(() => new CompiledGroupEngine(source, { ...base, validator: { validate: () => source } }, enginePorts()),
        (error: unknown) => error instanceof CompiledGroupError && error.cause instanceof CompiledBindingError
          && error.cause.message.includes('does not match its installed contract'));
    }
  });




  it('does not let a projection declare a request omission without the sealed Chat permission and echo provenance', async () => {
    const omission = {
      code: 'provider.degradation.chat.reasoning_echo_omitted', path: '$.messages', feature: 'unsigned assistant reasoning echo',
      action: 'omit', source: 'chat.unsigned-reasoning-echo', reason: 'synthetic omission',
    };
    for (const fidelity of ['strict', 'best_effort'] as const) {
      await assert.rejects(
        engineFor(bestEffortCompiled(), [], [omission]).respond(ADDRESS, { ...REQUEST, fidelity }, executionContext()),
        (error: unknown) => error instanceof CompiledGroupError && /unreviewed request omission/u.test(error.message),
      );
    }
  });

  const refusedReturn = (error: unknown) => extractRouterErrorData(error)?.kind === 'Configuration' && /admitFidelity/u.test((error as Error).message);
  // The offered decision with every loss's members in reverse order.
  const reordered = (decision: FidelityDecision) => ({ ...decision, degradations: decision.degradations.map((loss) => Object.fromEntries(Object.entries(loss).reverse()) as unknown as typeof loss) });


  it('accepts a restated decision whatever its member order, and refuses an edited one before dispatch', async () => {
    const restated = await engineFor(bestEffortCompiled(), [DROP]).respond(ADDRESS, { ...REQUEST, fidelity: 'best_effort' }, {
      ...executionContext(), admitFidelity: reordered,
    });
    assert.deepEqual(restated.fidelity?.degradations.map((entry) => entry.code), [DEGRADATION.resultContract.reportCode]);
    await assert.rejects(engineFor(bestEffortCompiled(), [DROP]).respond(ADDRESS, { ...REQUEST, fidelity: 'best_effort' }, {
      ...executionContext(),
      admitFidelity: (decision: FidelityDecision) => Object.assign(decision, { fidelity: 'native', degradations: [] }),
    }), refusedReturn);
  });


  it('rejects a forged Group default even with a bypassed loader', () => {
    const { source, adapters } = bestEffortCompiled();
    singleWireOperation(source.deploymentGroups[0]!).fidelityAdmission.defaultMode = 'strict';
    const { contentDigest: _digest, revision: _revision, ...unsealed } = source;
    const forged = sealArtifact('compiled-provider-configuration.v1', unsealed);
    assert.throws(() => validateCompiledProviderConfiguration(forged));
    let factories = 0;
    const base = options(forged, () => { factories++; throw new Error('factory must not run'); }, adapters);
    assert.throws(() => new CompiledGroupEngine(forged, {
      ...base, validator: { validate: () => forged },
    }, enginePorts()), CompiledGroupError);
    assert.equal(factories, 0);

  });

  it('applies best effort by default to reviewed operations, including bypassed loaders', async () => {
    const compiledSource = bestEffortCompiled('strict');
    const { source, adapters } = compiledSource;
    const base = options(source, () => { throw new Error('factory must not run during validation'); }, adapters);
    assert.doesNotThrow(() => new CompiledGroupEngine(source, { ...base, validator: { validate: () => source } }, enginePorts()));
    for (const fidelity of [undefined, 'strict', 'best_effort'] as const) {
      const engine = engineFor(compiledSource, [DROP]);
      assert.equal(admittedFidelityPolicy(groupOf(engine.resolve(ADDRESS)), fidelity), fidelity ?? 'best_effort');
      const response = engine.respond(ADDRESS, { ...REQUEST, ...(fidelity === undefined ? {} : { fidelity }) }, executionContext());
      if (fidelity !== 'strict') {
        const result = await response;
        assert.deepEqual(result.fidelity?.degradations.map((entry) => entry.code), [DEGRADATION.resultContract.reportCode]);
      } else {
        await assert.rejects(response, (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === DROP.code);
      }
    }
    const deploymentAdmission = source.deployments[0]!.operations[0]!.fidelityAdmission;
    deploymentAdmission.requestModes = ['strict'];
    assert.throws(() => new CompiledGroupEngine(source, { ...base, validator: { validate: () => source } }, enginePorts()), CompiledGroupError);
    deploymentAdmission.requestModes = ['strict', 'best_effort'];
    singleWireOperation(source.deploymentGroups[0]!).fidelityAdmission.requestModes = ['strict'];
    assert.throws(() => new CompiledGroupEngine(source, { ...base, validator: { validate: () => source } }, enginePorts()), CompiledGroupError);
  });

  const strictCompiled = () => ({ source: compiled(), adapters: adapterRegistry() });


  it('refuses any other policy the Group does not admit', () => {
    const strictOnly = groupOf(engineFor(strictCompiled(), []).resolve(ADDRESS));
    const withoutStrict = new CompiledPublicGroup(
      strictOnly.configurationRevision,
      strictOnly.configurationContentDigest,
      strictOnly.tenantId,
      {
        ...strictOnly.group,
        operations: [{
          ...singleWireOperation(strictOnly.group),
          fidelityAdmission: { defaultMode: 'best_effort', requestModes: ['best_effort'], degradationDecisions: [] },
        }],
      },
      strictOnly.deploymentIds,
    );
    assert.throws(() => admittedFidelityPolicy(withoutStrict, 'strict'), /rejects fidelity policy strict/);
    assert.throws(() => admittedFidelityPolicy(strictOnly, 'lossy' as never), /rejects fidelity policy lossy/);
  });

});

describe('compiled sibling reasoning bindings', () => {
  const EFFORT_DOMAIN = 'domain.synthetic.reasoning-effort';
  const BUDGET_BINDING = {
    behaviorContractId: 'behavior.chat.budget-reasoning.v1',
    parameterBindings: [
      { parameterId: 'reasoning.thinking-budget-tokens', parameterDomainId: 'domain.synthetic.thinking-budget' },
      { parameterId: 'reasoning.mode', parameterDomainId: 'domain.synthetic.reasoning-mode' },
    ],
  };
  const APPROXIMATION = {
    degradationId: 'approximate-reasoning-effort',
    operationId: 'chat.completions',
    when: { semanticFeatureId: 'advisory.reasoning-effort' as const, canonicalPath: '$.reasoning.effort' },
    action: 'approximate' as const,
    semanticClass: 'advisory' as const,
    resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.synthetic.reasoning_effort_approximated' },
  };
  const CARRIER = {
    clientDialectId: ADDRESS.clientDialectId,
    reportCarrierId: 'fidelity-report-header',
    contractVersion: 'degradation-report.v1' as const,
  };
  type Reported = readonly { readonly code: string; readonly path: string; readonly action: string }[];

  function resealed<T extends { readonly contentDigest: string; readonly revision: string; readonly revisionInputs: object }>(
    domain: string,
    source: T,
    patch: (body: Omit<T, 'contentDigest' | 'revision'>) => object,
  ): T {
    const { contentDigest: _contentDigest, revision: _revision, ...body } = source;
    return sealArtifact(domain, patch(body) as never);
  }

  function defaultEffortFixture(loss: 'pin' | 'forced-pin' | 'approximate' | 'drop', sibling = false, hostDefault = 'low') {
    const rule = { ...APPROXIMATION,
      degradationId: loss === 'pin' ? 'pin-reasoning-effort-none-with-tools' : loss === 'forced-pin' ? FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID : `${loss}-default-effort`,
      action: loss === 'drop' ? 'provider_default' as const : 'approximate' as const };
    const catalogue = resealed('catalogue.v1', syntheticCatalogue(EFFORT_DOMAIN, true), (body) => ({ ...body,
      endpoints: body.endpoints.map((endpoint) => endpoint.endpointId !== 'synthetic-one-endpoint' ? endpoint : { ...endpoint,
        routes: endpoint.routes.map((route) => ({ ...route, hostDefaultReasoningEffort: hostDefault, degradationIds: [rule.degradationId] })) }) }));
    const adapters = AdapterRegistrySnapshotSchema.parse(resealed('adapter-registry-snapshot.v1', adapterRegistry(EFFORT_DOMAIN, true), (body) => ({ ...body,
      manifests: body.manifests.map((manifest) => ({ ...manifest, operations: manifest.operations.map((operation) => ({ ...operation,
        degradationRules: [rule], reportCarriers: [CARRIER] })) })) })));
    // Broaden the independent source domain before compiling, not the compiled
    // member or its trusted adapter ceiling after validation.
    const behaviors = declareFixtureUpstreams(catalogue, BehaviorContractRegistrySnapshotSchema.parse(resealed('behavior-contract-registry-snapshot.v1', behaviorRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
      parameterDomains: body.parameterDomains.map((domain) => domain.parameterDomainId !== EFFORT_DOMAIN ? domain : { ...domain,
        domain: { kind: 'enum', values: loss === 'drop' ? ['low', 'high'] : ['none', 'low', 'high'] } }) }))));
    const tenant = TenantConfigurationSchema.parse(resealed('tenant-configuration.v1', syntheticTenant(true, EFFORT_DOMAIN, true), (body) => ({ ...body,
      fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'best_effort', defaultMode: 'best_effort',
        operationApprovals: [{ operationId: 'chat.completions', clientDialectId: CARRIER.clientDialectId,
          reportCarrierId: CARRIER.reportCarrierId, approvedDegradationIds: [rule.degradationId] }] },
        ...(sibling ? [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'exact-sibling', mode: 'strict' }] : [])],
      deployments: body.deployments.flatMap((deployment) => sibling ? [deployment, { ...deployment, deploymentId: 'exact-sibling', fidelityPolicyId: 'exact-sibling' }] : [deployment]),
      deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, defaultReasoningEffort: 'high',
        ...(sibling ? { deploymentIds: [...group.deploymentIds, 'exact-sibling'] } : {}) })) })));
    const projections = ProjectionContractRegistrySnapshotSchema.parse(resealed('projection-contract-registry-snapshot.v1', projectionRegistry(EFFORT_DOMAIN, true), (body) => ({ ...body,
      contracts: body.contracts.map((contract) => ({ ...contract,
        fidelityCeiling: { allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: [rule.degradationId], reportCarriers: [CARRIER] } })) })));
    return { source: compileProviderConfiguration({ catalogue, tenantConfiguration: tenant, adapterRegistry: adapters,
      behaviorContractRegistry: behaviors, projectionContractRegistry: projections, routingStrategyRegistry: routingRegistry() }), adapters };
  }

  for (const loss of ['pin', 'approximate'] as const) it(`omitted default effort stays exact instead of accepting a later ${loss}`, async () => {
    const { source, adapters } = defaultEffortFixture(loss);
    let factories = 0;
    let credentials = 0;
    const seen: CanonicalResponseRequest[] = [];
    const decisions: FidelityDecision[] = [];
    const engine = new CompiledGroupEngine(source, options(source, () => {
      factories++;
      const client = provider(() => ({ kind: 'success' }));
      return { ...client, invoke: async (request, context) => { seen.push(request); return client.invoke!(request, context); } };
    }, adapters), { ...enginePorts(), authentication: testStaticAuthentication(() => { credentials++; return () => 'offline-placeholder'; }) });
    const request: CanonicalResponseRequest = { ...REQUEST, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] };
    for (const fidelity of ['strict', 'best_effort'] as const) {
      assert.deepEqual(engine.admittingDeploymentIds(ADDRESS, { ...request, fidelity }), []);
      await assert.rejects(engine.respond(ADDRESS, { ...request, fidelity }, executionContext()));
      await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, { ...request, fidelity }, executionContext())) assert.fail('unexpected event'); });
      await assert.rejects(engine.countTokens(ADDRESS, { ...request, fidelity }, executionContext()));
    }
    assert.deepEqual({ factories, credentials, calls: seen.length }, { factories: 0, credentials: 0, calls: 0 });
    await engine.respond(ADDRESS, { ...request, reasoning: { effort: 'low' }, fidelity: 'best_effort' }, {
      ...executionContext(), onFidelityDecision: (decision) => { decisions.push(decision); },
    });
    assert.equal(seen.at(-1)!.reasoning?.effort, loss === 'pin' ? 'none' : 'low', 'explicit client effort retains its reviewed approximation');
    assert.ok(decisions.at(-1)!.degradations.some((entry) => entry.path === '$.reasoning.effort' && entry.action === 'approximate'));
  });


  it('a thinking budget on a member that takes only named levels goes to it at best effort as the nearest level, and skips it under strict', async () => {
    const levels = [{ effort: 'low', budgetTokens: 1024 }, { effort: 'high', budgetTokens: 4096 }] as const;
    const rule = { ...APPROXIMATION, degradationId: THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID,
      when: { semanticFeatureId: 'advisory.reasoning-budget' as const, canonicalPath: '$.reasoning.budgetTokens' },
      resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.synthetic.thinking_budget_as_level' } };
    const budgetContract = BUDGET_BINDING.behaviorContractId;
    const withBudget = <B extends { readonly behaviorContractId: string }>(bindings: readonly B[]) => [...bindings, BUDGET_BINDING];
    // The route takes the budget for an exact sibling; the levelled member's own selection leaves it out.
    const catalogue = resealed('catalogue.v1', syntheticCatalogue(EFFORT_DOMAIN), (body) => ({ ...body,
      endpoints: body.endpoints.map((endpoint) => endpoint.endpointId !== 'synthetic-one-endpoint' ? endpoint : { ...endpoint,
        routes: endpoint.routes.map((route) => ({ ...route, behaviorBindings: withBudget(route.behaviorBindings), thinkingBudgetLevels: levels, degradationIds: [rule.degradationId] })) }) }));
    const adapters = AdapterRegistrySnapshotSchema.parse(resealed('adapter-registry-snapshot.v1', adapterRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
      manifests: body.manifests.map((manifest) => ({ ...manifest, operations: manifest.operations.map((operation) => ({ ...operation,
        behaviorCeiling: withBudget(operation.behaviorCeiling), degradationRules: [rule], reportCarriers: [CARRIER] })) })) })));
    const behaviors = declareFixtureUpstreams(catalogue, BehaviorContractRegistrySnapshotSchema.parse(resealed('behavior-contract-registry-snapshot.v1', behaviorRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
      behaviorContracts: [...body.behaviorContracts, { behaviorContractId: budgetContract, capabilityId: 'reasoning.control', semanticOperationId: 'chat.completions', phase: 'request', area: 'reasoning',
        parameterRequirements: [{ parameterId: 'reasoning.thinking-budget-tokens', required: true }, { parameterId: 'reasoning.mode', required: false }], requiredBehaviorContractIds: [] }],
      parameterDomains: [...body.parameterDomains.map((domain) => domain.parameterDomainId !== EFFORT_DOMAIN ? domain : { ...domain, domain: { kind: 'enum' as const, values: ['low', 'high'] } }),
        { parameterDomainId: 'domain.synthetic.thinking-budget', parameterId: 'reasoning.thinking-budget-tokens', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'integer-range', minimum: 1024, maximum: 4096, step: 1 } },
        { parameterDomainId: 'domain.synthetic.reasoning-mode', parameterId: 'reasoning.mode', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: ['manual'] } }] }))));
    const tenant = TenantConfigurationSchema.parse(resealed('tenant-configuration.v1', syntheticTenant(true, EFFORT_DOMAIN), (body) => ({ ...body,
      fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'best_effort', defaultMode: 'strict',
        operationApprovals: [{ operationId: 'chat.completions', clientDialectId: CARRIER.clientDialectId, reportCarrierId: CARRIER.reportCarrierId, approvedDegradationIds: [rule.degradationId] }] },
      { policyVersion: 'fidelity-admission-policy.v1', policyId: 'exact-sibling', mode: 'strict' }],
      deployments: body.deployments.flatMap((deployment) => [deployment, { ...deployment, deploymentId: 'exact-sibling', fidelityPolicyId: 'exact-sibling',
        behaviorSelections: deployment.behaviorSelections.map((selection) => ({ ...selection, bindings: withBudget(selection.bindings) })) }]),
      deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, behaviorSelections: withBudget(group.behaviorSelections),
        deploymentIds: [...group.deploymentIds, 'exact-sibling'] })) })));
    const projections = ProjectionContractRegistrySnapshotSchema.parse(resealed('projection-contract-registry-snapshot.v1', projectionRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
      contracts: body.contracts.map((contract) => ({ ...contract, behaviorCeiling: withBudget(contract.behaviorCeiling),
        fidelityCeiling: { allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: [rule.degradationId], reportCarriers: [CARRIER] } })) })));
    const source = compileProviderConfiguration({ catalogue, tenantConfiguration: tenant, adapterRegistry: adapters,
      behaviorContractRegistry: behaviors, projectionContractRegistry: projections, routingStrategyRegistry: routingRegistry() });
    const budgeted: CanonicalResponseRequest = { ...REQUEST, reasoning: { mode: 'manual', budgetTokens: 3000 } };
    const all = new CompiledGroupEngine(source, options(source, () => provider(() => ({ kind: 'success' })), adapters), enginePorts());
    assert.deepEqual(all.admittingDeploymentIds(ADDRESS, { ...budgeted, fidelity: 'strict' }), ['exact-sibling']);
    // With the exact sibling unready, the levelled member alone is left.
    const seen: CanonicalResponseRequest[] = [];
    const decisions: FidelityDecision[] = [];
    const engine = new CompiledGroupEngine(source, options(source, () => {
      const client = provider(() => ({ kind: 'success' }));
      return { ...client, invoke: async (request, context) => { seen.push(request); return client.invoke!(request, context); } };
    }, adapters), enginePorts((deploymentId) => deploymentId !== 'exact-sibling'));
    await assert.rejects(engine.respond(ADDRESS, { ...budgeted, fidelity: 'strict' }, executionContext()));
    assert.equal(seen.length, 0);
    await engine.respond(ADDRESS, { ...budgeted, fidelity: 'best_effort' }, { ...executionContext(), onFidelityDecision: (decision) => { decisions.push(decision); } });
    // 3000 is nearer 4096 than 1024.
    assert.deepEqual(seen.at(-1)!.reasoning, { effort: 'high' });
    assert.deepEqual(decisions.at(-1)!.degradations.map(({ code, path, action, source, target }) => ({ code, path, action, source, target })),
      [{ code: rule.resultContract.reportCode, path: '$.reasoning.budgetTokens', action: 'approximate', source: '3000', target: 'high' }]);
    const changes = decisions[0]!.degradations;
    assert.deepEqual(changes[0]?.reasoning, { requested: budgeted.reasoning, effective: { effort: 'high' } });
    const count = await engine.countTokens(ADDRESS, { ...budgeted, fidelity: 'best_effort' }, {
      ...executionContext(), onFidelityDecision: (decision) => { decisions.push(decision); },
    });
    assert.equal(count.estimated, true);
    assert.deepEqual(decisions.map((decision) => decision.degradations), [changes, changes]);

    // Refuse the rounded level during analysis. Only the sibling accepting
    // the original budget can count it or supply the winning report.
    const analyzed: CanonicalResponseRequest['reasoning'][] = [];
    const fallback = new CompiledGroupEngine(source, options(source, ({ deployment }) => ({
      ...provider(() => ({ kind: 'success' })),
      analyzeRequest: (request, policy = 'strict') => {
        analyzed.push(request.reasoning);
        const exact = deployment.deploymentId === 'exact-sibling';
        return { policy, fidelity: exact ? 'native' : 'unsupported', features: new Set(), degradations: [],
          issues: exact ? [] : [{ path: '$.reasoning.effort', feature: 'level', fidelity: 'unsupported' }] };
      },
      async countInputTokens(request) {
        assert.deepEqual(request.reasoning, budgeted.reasoning);
        return 17;
      },
    }), adapters), enginePorts());
    const selected: FidelityDecision[] = [];
    const served = await fallback.countTokens(ADDRESS, { ...budgeted, fidelity: 'best_effort' }, {
      ...executionContext(), onFidelityDecision: (decision) => { selected.push(decision); },
    });
    assert.equal(served.inputTokens, 17);
    assert.deepEqual(analyzed[0], { effort: 'high' });
    assert.deepEqual(analyzed.at(-1), budgeted.reasoning);
    assert.deepEqual(selected.map((decision) => decision.degradations), [[]]);
  });

  describe('stop sequences on a member whose route refuses them', () => {
    const SIBLING = 'stop-capable-sibling';
    const ANSWER = 'one two </block> three';
    // The refusing member's route says its upstream refuses stop; the sibling is
    // another upstream that honours stop. Both run a strict policy.
    const fixture = () => {
      const catalogue = resealed('catalogue.v1', syntheticCatalogue(EFFORT_DOMAIN), (body) => {
        const refusing = body.endpoints.find((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint')!;
        return { ...body, endpoints: [
          ...body.endpoints.map((endpoint) => endpoint !== refusing ? endpoint : { ...endpoint,
            routes: endpoint.routes.map((route) => ({ ...route, stopSequencesRefused: true as const })) }),
          { ...structuredClone(refusing), endpointId: 'synthetic-stop-capable-endpoint', upstreamModelId: 'synthetic-stop-capable' },
        ] };
      });
      const adapters = adapterRegistry(EFFORT_DOMAIN);
      const behaviors = declareFixtureUpstreams(catalogue, behaviorRegistry(EFFORT_DOMAIN));
      const tenant = TenantConfigurationSchema.parse(resealed('tenant-configuration.v1', syntheticTenant(true, EFFORT_DOMAIN), (body) => ({ ...body,
        providerTenants: body.providerTenants.map((providerTenant) => ({ ...providerTenant, enabledEndpointIds: [...providerTenant.enabledEndpointIds, 'synthetic-stop-capable-endpoint'] })),
        deployments: body.deployments.flatMap((deployment) => [deployment,
          { ...deployment, deploymentId: SIBLING, endpointId: 'synthetic-stop-capable-endpoint' }]),
        deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, deploymentIds: [...group.deploymentIds, SIBLING] })) })));
      const source = compileProviderConfiguration({ catalogue, tenantConfiguration: tenant, adapterRegistry: adapters,
        behaviorContractRegistry: behaviors, projectionContractRegistry: projectionRegistry(EFFORT_DOMAIN), routingStrategyRegistry: routingRegistry() });
      const seen: CanonicalResponseRequest[] = [];
      const engine = (ready: (deploymentId: string) => boolean = () => true) => new CompiledGroupEngine(source, options(source, () => {
        const client = provider(() => ({ kind: 'success' }));
        return { ...client, invoke: async (request) => {
          seen.push(request);
          const text = { type: 'output_text' as const, text: ANSWER, annotations: [] };
          const value: CanonicalResponse = { ...response(request.model), output: [{ type: 'message', id: 'msg_1', assistantMessageId: 'msg_1', role: 'assistant', status: 'completed', content: [text] }] };
          return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        } };
      }, adapters), enginePorts(ready));
      return { source, engine, seen };
    };
    const stopped: CanonicalResponseRequest = { ...REQUEST, stop: ['</block>'] };

    it('are applied by the engine under either policy and never reach it', async () => {
      const { source, engine, seen } = fixture();
      assert.equal(source.deployments.find((deployment) => deployment.deploymentId !== SIBLING)!.operations[0]!.stopSequencesRefused, true);
      assert.equal(Object.hasOwn(source.deployments.find((deployment) => deployment.deploymentId === SIBLING)!.operations[0]!, 'stopSequencesRefused'), false);
      // A compiled member that loses its route's refusal no longer matches its upstream's declaration.
      const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(source);
      delete (body.deployments.find((deployment) => deployment.deploymentId !== SIBLING)!.operations[0] as { stopSequencesRefused?: true }).stopSequencesRefused;
      assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)), /stop sequences refused/);
      assert.equal(engine().admittingDeploymentIds(ADDRESS, { ...stopped, fidelity: 'strict' }).length, 2);
      // With the stop-capable sibling unready, the refusing member alone serves.
      const alone = engine((deploymentId) => deploymentId !== SIBLING);
      for (const fidelity of ['strict', 'best_effort'] as const) {
        const decisions: FidelityDecision[] = [];
        const result = await alone.respond(ADDRESS, { ...stopped, fidelity }, { ...executionContext(), onFidelityDecision: (decision) => { decisions.push(decision); } });
        const [answer] = result.responses;
        assert.deepEqual(answer!.output.flatMap((item) => item.type === 'message' && typeof item.content !== 'string' ? item.content.map((part) => part.type === 'output_text' ? part.text : '') : []), ['one two ']);
        assert.deepEqual(answer!.termination, { reason: 'stop', stopSequence: '</block>' });
        assert.deepEqual(decisions.at(-1)!.degradations, []);
      }
      assert.equal(seen.length, 2);
      for (const request of seen) assert.equal(Object.hasOwn(request, 'stop'), false, 'the refusing upstream never receives stop');
    });
  });

  describe('a seed on a member whose upstream has none', () => {
    const rule = { degradationId: 'drop-unsupported-seed', operationId: 'chat.completions',
      when: { semanticFeatureId: 'operational.seed' as const, canonicalPath: '$.seed' }, action: 'omit' as const, semanticClass: 'operational' as const,
      resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.request.seed_omitted' } };
    // The member's policy approves the omission; the Group's ceiling may or may not admit it.
    const fixture = (ceilingAdmits: boolean) => {
      const catalogue = resealed('catalogue.v1', syntheticCatalogue(EFFORT_DOMAIN), (body) => ({ ...body,
        endpoints: body.endpoints.map((endpoint) => ({ ...endpoint, routes: endpoint.routes.map((route) => ({ ...route, degradationIds: [rule.degradationId] })) })) }));
      const adapters = AdapterRegistrySnapshotSchema.parse(resealed('adapter-registry-snapshot.v1', adapterRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
        manifests: body.manifests.map((manifest) => ({ ...manifest, operations: manifest.operations.map((operation) => ({ ...operation,
          degradationRules: [rule], reportCarriers: [CARRIER] })) })) })));
      const tenant = TenantConfigurationSchema.parse(resealed('tenant-configuration.v1', syntheticTenant(true, EFFORT_DOMAIN), (body) => ({ ...body,
        fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'omits-seed', mode: 'best_effort', defaultMode: 'strict',
          operationApprovals: [{ operationId: 'chat.completions', clientDialectId: CARRIER.clientDialectId, reportCarrierId: CARRIER.reportCarrierId, approvedDegradationIds: [rule.degradationId] }] }],
        deployments: body.deployments.map((deployment) => ({ ...deployment, fidelityPolicyId: 'omits-seed' })) })));
      const projections = ProjectionContractRegistrySnapshotSchema.parse(resealed('projection-contract-registry-snapshot.v1', projectionRegistry(EFFORT_DOMAIN), (body) => ({ ...body,
        contracts: body.contracts.map((contract) => ({ ...contract,
          fidelityCeiling: { allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: ceilingAdmits ? [rule.degradationId] : [], reportCarriers: [CARRIER] } })) })));
      const source = compileProviderConfiguration({ catalogue, tenantConfiguration: tenant, adapterRegistry: adapters,
        behaviorContractRegistry: behaviorRegistry(EFFORT_DOMAIN), projectionContractRegistry: projections, routingStrategyRegistry: routingRegistry() });
      const seen: CanonicalResponseRequest[] = [];
      const engine = new CompiledGroupEngine(source, options(source, () => {
        const client = provider(() => ({ kind: 'success' }));
        return { ...client, invoke: async (request, context) => { seen.push(request); return client.invoke!(request, context); } };
      }, adapters), enginePorts());
      return { engine, seen };
    };
    const seeded: CanonicalResponseRequest = { ...REQUEST, seed: 7 };
    const unsupported = (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.code === 'provider.parameter.unsupported' && issue.path === '$.seed');

    it('is left out and reported at best effort', async () => {
      const { engine, seen } = fixture(true);
      const decisions: FidelityDecision[] = [];
      await engine.respond(ADDRESS, { ...seeded, fidelity: 'best_effort' }, { ...executionContext(), onFidelityDecision: (decision) => { decisions.push(decision); } });
      assert.equal(seen.length, 1);
      assert.equal(Object.hasOwn(seen[0]!, 'seed'), false);
      assert.deepEqual(decisions.at(-1)!.degradations.map(({ code, path, action }) => ({ code, path, action })),
        [{ code: 'provider.degradation.request.seed_omitted', path: '$.seed', action: 'omit' }]);
    });

    it('is refused before egress under strict or without the caller\'s approval', async () => {
      const approved = fixture(true);
      await assert.rejects(approved.engine.respond(ADDRESS, { ...seeded, fidelity: 'strict' }, executionContext()), unsupported);
      const unapproved = fixture(false);
      await assert.rejects(unapproved.engine.respond(ADDRESS, { ...seeded, fidelity: 'best_effort' }, executionContext()), unsupported);
      assert.equal(approved.seen.length + unapproved.seen.length, 0);
      await unapproved.engine.respond(ADDRESS, { ...REQUEST, fidelity: 'strict' }, executionContext());
      assert.equal(unapproved.seen.length, 1, 'a request without a seed is served');
    });
  });



  it('an explicit off refusal does not prevent a reused request from selecting its default after omission', async () => {
    const { source, adapters } = defaultEffortFixture('drop');
    const seen: CanonicalResponseRequest[] = [];
    const engine = new CompiledGroupEngine(source, options(source, () => {
      const client = provider(() => ({ kind: 'success' }));
      return { ...client, invoke: async (request, context) => { seen.push(request); return client.invoke!(request, context); } };
    }, adapters), enginePorts());
    const reused: Omit<CanonicalResponseRequest, 'reasoning'> & { reasoning?: NonNullable<CanonicalResponseRequest['reasoning']> } = { ...REQUEST, fidelity: 'best_effort', reasoning: { effort: 'none' } };
    await assert.rejects(engine.respond(ADDRESS, reused, executionContext()), /reasoning.effort/);
    assert.equal(seen.length, 0);
    delete reused.reasoning;
    await engine.respond(ADDRESS, reused, executionContext());
    assert.equal(seen.at(-1)!.reasoning?.effort, 'high', 'original client objects must not retain provenance from a previous call');
  });

  // Two reasoning-control bindings, each with one required parameter: a
  // budget binding beside the effort binding the synthetic Group already has.
  function withSiblings(approximate = false, asymmetric = false, distinct = false, coSelected = false): { readonly source: CompiledProviderConfiguration; readonly adapters: AdapterRegistrySnapshot } {
    const alternate = { behaviorContractId: 'behavior.chat.alternate-reasoning.v1', parameterBindings: [{ parameterId: 'reasoning.effort', parameterDomainId: `${EFFORT_DOMAIN}.high` }] };
    const withBudget = <B extends { readonly behaviorContractId: string }>(bindings: readonly B[]) => [...bindings, distinct ? alternate : BUDGET_BINDING];
    const catalogue = resealed('catalogue.v1', syntheticCatalogue(EFFORT_DOMAIN, asymmetric), (body) => ({
      ...body,
      endpoints: body.endpoints.map((endpoint) => ({
        ...endpoint,
        routes: endpoint.routes.map((route) => ({
          ...route,
          behaviorBindings: withBudget(route.behaviorBindings),
          ...(approximate ? { degradationIds: [APPROXIMATION.degradationId] } : {}),
        })),
      })),
    }));
    const tenantConfiguration = TenantConfigurationSchema.parse(resealed('tenant-configuration.v1', syntheticTenant(true, EFFORT_DOMAIN, asymmetric), (body) => ({
      ...body,
      ...(approximate ? {
        fidelityPolicies: [{
          policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'synthetic-strict',
          mode: 'best_effort' as const, defaultMode: 'best_effort' as const,
          operationApprovals: [{
            operationId: 'chat.completions', clientDialectId: CARRIER.clientDialectId,
            reportCarrierId: CARRIER.reportCarrierId, approvedDegradationIds: [APPROXIMATION.degradationId],
          }],
        }],
      } : {}),
      deployments: body.deployments.flatMap((deployment) => (distinct ? ['low', 'high'] : asymmetric ? ['none', 'high'] : ['original']).map((effort) => ({
        ...deployment,
        ...(asymmetric || distinct ? { deploymentId: effort } : {}),
        behaviorSelections: deployment.behaviorSelections.map((selection) => ({ ...selection, bindings: withBudget(asymmetric ? behaviorBindings(true, `${EFFORT_DOMAIN}.${effort}`, true) : selection.bindings).filter((binding) => !distinct || coSelected || binding.behaviorContractId !== (effort === 'low' ? alternate.behaviorContractId : 'behavior.chat.reasoning.v1')) })),
      }))),
      deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, ...(distinct ? { deploymentIds: ['low', 'high'] } : asymmetric ? { deploymentIds: ['none', 'high'] } : {}), behaviorSelections: withBudget(group.behaviorSelections) })),
    })));
    const adapters = AdapterRegistrySnapshotSchema.parse(resealed('adapter-registry-snapshot.v1', adapterRegistry(EFFORT_DOMAIN, asymmetric), (body) => ({
      ...body,
      manifests: body.manifests.map((manifest) => ({
        ...manifest,
        operations: manifest.operations.map((operation) => ({
          ...operation,
          behaviorCeiling: withBudget(operation.behaviorCeiling),
          ...(approximate ? { degradationRules: [APPROXIMATION], reportCarriers: [CARRIER] } : {}),
        })),
      })),
    })));
    const behaviorContractRegistry = BehaviorContractRegistrySnapshotSchema.parse(resealed('behavior-contract-registry-snapshot.v1', behaviorRegistry(EFFORT_DOMAIN), (body) => ({
      ...body,
      behaviorContracts: [...body.behaviorContracts, ...(distinct ? [{ ...body.behaviorContracts.find((definition) => definition.behaviorContractId === 'behavior.chat.reasoning.v1')!, behaviorContractId: alternate.behaviorContractId }] : [{
        behaviorContractId: BUDGET_BINDING.behaviorContractId, capabilityId: 'reasoning.control',
        semanticOperationId: 'chat.completions', phase: 'request', area: 'reasoning',
        parameterRequirements: [
          { parameterId: 'reasoning.thinking-budget-tokens', required: true },
          { parameterId: 'reasoning.mode', required: false },
        ],
        requiredBehaviorContractIds: [],
      }])],
      parameterDomains: [
        ...body.parameterDomains.map((domain) => asymmetric && domain.parameterDomainId === EFFORT_DOMAIN ? { ...domain, domain: { kind: 'enum' as const, values: ['none', 'high'] } } : domain),
        ...(asymmetric ? ['none', 'high'].map((effort) => ({ parameterDomainId: `${EFFORT_DOMAIN}.${effort}`, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: [effort] } })) : []),
        ...(distinct ? [{ parameterDomainId: `${EFFORT_DOMAIN}.high`, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: ['high'] } }] : []),
        { parameterDomainId: 'domain.synthetic.thinking-budget', parameterId: 'reasoning.thinking-budget-tokens', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'integer-range', minimum: 1024, maximum: 4096, step: 1 } },
        { parameterDomainId: 'domain.synthetic.reasoning-mode', parameterId: 'reasoning.mode', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: ['manual'] } },
      ],
    })));
    const projectionContractRegistry = ProjectionContractRegistrySnapshotSchema.parse(resealed('projection-contract-registry-snapshot.v1', projectionRegistry(EFFORT_DOMAIN, asymmetric), (body) => ({
      ...body,
      contracts: body.contracts.map((contract) => ({
        ...contract,
        behaviorCeiling: withBudget(contract.behaviorCeiling),
        ...(approximate ? {
          fidelityCeiling: { allowedRequestModes: ['strict', 'best_effort'], allowedDegradationIds: [APPROXIMATION.degradationId], reportCarriers: [CARRIER] },
        } : {}),
      })),
    })));
    return {
      source: compileProviderConfiguration({
        catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry,
        projectionContractRegistry, routingStrategyRegistry: routingRegistry(),
      }),
      adapters,
    };
  }

  function engineFor({ source, adapters }: ReturnType<typeof withSiblings>, onInvoke: () => void) {
    return new CompiledGroupEngine(source, options(source, () => {
      const client = provider(() => ({ kind: 'success' }));
      return { ...client, invoke: async (...args: Parameters<NonNullable<ProviderClient['invoke']>>) => { onInvoke(); return client.invoke!(...args); } };
    }, adapters), enginePorts());
  }


  it('admits disjoint sibling effort domains without borrowing approximation permission', () => {
    for (const approved of [false, true]) {
      assert.doesNotThrow(() => withSiblings(approved, true));
    }
  });


  it('refuses conflicting co-selected reasoning identities on each actual member', async () => {
    const { source, adapters } = withSiblings(false, false, true, true);
    for (const singleMember of [false, true]) {
      const selected = singleMember ? reseal(source, source.deploymentGroups.map((group) => ({ ...group, deploymentIds: ['low'] }))) : source;
      let factories = 0;
      let resolutions = 0;
      let reads = 0;
      const engine = new CompiledGroupEngine(selected, options(selected, () => { factories++; return provider(() => ({ kind: 'success' })); }, adapters), {
        ...enginePorts(), authentication: testStaticAuthentication(() => { resolutions++; return () => { reads++; return 'fixture-key'; }; }),
      });
      for (const effort of ['low', 'high'] as const) {
        const request = { ...REQUEST, reasoning: { effort } };
        await assert.rejects(engine.respond(ADDRESS, request, executionContext()));
        await assert.rejects(async () => { for await (const _event of engine.stream(ADDRESS, request, executionContext())) assert.fail('unexpected event'); });
        await assert.rejects(engine.countTokens(ADDRESS, request, executionContext()));
      }
      assert.deepEqual({ factories, resolutions, reads }, { factories: 0, resolutions: 0, reads: 0 });
    }
  });

  it('never retries distinct reasoning alternatives onto an incapable sibling', async () => {
    const { source, adapters } = withSiblings(false, false, true);
    const calls: string[] = [];
    const strategy = { ...source.routingStrategies[0]!, maximumNativeAttempts: 2 };
    const retrying = reseal(source, source.deploymentGroups.map((group) => ({ ...group, routingStrategy: strategy, totalNativeAttemptCeiling: 2, routing: { ...group.routing, maxTotalNativeAttempts: 2 } })), source.deployments, source.projectionContracts, [strategy]);
    const installed = options(retrying, ({ deployment }) => provider(() => { calls.push(deployment.deploymentId); return { kind: 'timeout' }; }), adapters);
    const engine = new CompiledGroupEngine(retrying, { ...installed, routingStrategies: { ...installed.routingStrategies, get: () => strategy } }, enginePorts());
    await assert.rejects(engine.respond(ADDRESS, { ...REQUEST, reasoning: { effort: 'low' } }, executionContext()));
    assert.deepEqual(calls, ['low']);
  });

  function respond(
    engine: CompiledGroupEngine,
    reasoning: NonNullable<CanonicalResponseRequest['reasoning']>,
    fidelity?: 'strict' | 'best_effort',
    onReported?: (degradations: Reported) => void,
  ) {
    return engine.respond(ADDRESS, { ...REQUEST, reasoning, ...(fidelity === undefined ? {} : { fidelity }) }, {
      ...executionContext(),
      ...(onReported === undefined ? {} : { onFidelityDecision: (decision: { readonly degradations: Reported }) => onReported(decision.degradations) }),
    });
  }

  for (const mode of ['buffer', 'stream', 'count'] as const) it(`refuses newly required undisclosed approximation before ${mode} provider entry`, async () => {
    const { source, adapters } = withSiblings(true);
    let captured: CanonicalResponseRequest | undefined;
    let attempts = 0;
    const engine = new CompiledGroupEngine(source, options(source, () => {
      const client = provider(() => ({ kind: 'success' }));
      return { ...client, analyzeRequest: (request, policy) => {
        captured = request;
        return { policy: policy ?? 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() };
      }, invoke: async (...args) => { attempts++; return client.invoke!(...args); },
      streamEvents: async function* () { attempts++; throw new Error('unexpected stream'); },
      countInputTokens: async () => { attempts++; return 7; } };
    }, adapters), enginePorts());
    const request: CanonicalResponseRequest = { ...REQUEST, fidelity: 'best_effort' };
    const context = { ...executionContext(), onFidelityDecision: (decision: { readonly degradations: Reported }) => {
      assert.deepEqual(decision.degradations, []);
      assert.ok(captured);
      Object.assign(captured, { reasoning: { effort: 'high' } });
    } };
    await assert.rejects(async () => {
      if (mode === 'buffer') await engine.respond(ADDRESS, request, context);
      else if (mode === 'count') await engine.countTokens(ADDRESS, request, context);
      else for await (const _event of engine.stream(ADDRESS, request, context)) { /* consume */ }
    });
    assert.equal(attempts, 0);
  });



  it('declares a reviewed approximation of a stated control under best effort and refuses it under strict', async () => {
    let invocations = 0;
    const engine = engineFor(withSiblings(true), () => { invocations += 1; });
    let reported: Reported | undefined;
    await respond(engine, { effort: 'low' }, 'best_effort', (degradations) => { reported = degradations; });
    assert.deepEqual(reported?.map(({ code, path, action }) => ({ code, path, action })), [
      { code: APPROXIMATION.resultContract.reportCode, path: '$.reasoning.effort', action: 'approximate' },
    ]);
    assert.equal(invocations, 1);

    reported = undefined;
    await respond(engine, { budgetTokens: 2048 }, 'best_effort', (degradations) => { reported = degradations; });
    assert.deepEqual(reported, [], 'a control the request does not state is not approximated');

    await assert.rejects(
      respond(engine, { effort: 'low' }, 'strict'),
      (error: unknown) => error instanceof FidelityError
        && error.phase === 'request'
        && error.issues.length === 1
        && error.issues[0]?.code === APPROXIMATION.resultContract.reportCode
        && error.issues[0]?.path === '$.reasoning.effort',
    );
    // An approximation widens no domain and is not a drop: a value outside
    // the domain, including the off switch, is still refused.
    await assert.rejects(respond(engine, { effort: 'high' }, 'best_effort'), /rejects behavior parameter reasoning\.effort/);
    await assert.rejects(respond(engine, { effort: 'none' }, 'best_effort'), /rejects behavior parameter reasoning\.effort/);
    assert.equal(invocations, 2);
  });
});

describe('compiled explicit native fallback admission', () => {
  const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-named-fallback' } as const;
  const primaryWireModel = 'fixture-anthropic-named-fallback';
  const association = { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' };
  const configurations = new Map<boolean, CompiledProviderConfiguration>();
  function fallbackConfiguration(includeUnbound = false): CompiledProviderConfiguration {
    let configuration = configurations.get(includeUnbound);
    if (configuration === undefined) {
      const { source } = reviewedConfiguration();
      const models = new Set([address.publicModelId, 'fixture/fixture-anthropic-fallback-target', ...(includeUnbound
        ? ['fixture/fixture-anthropic-adaptive', 'fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools', 'aa/google', 'aa/xai'] : [])]);
      const groups = source.deploymentGroups.filter((group) =>
        (group.clientDialectId === address.clientDialectId && models.has(group.publicModelId))
        || (includeUnbound && group.clientDialectId === 'openai.chat-completions' && group.publicModelId === 'fixture/fixture-anthropic-fallback-target'));
      configuration = selectCompiledFixture(source, {
        groupIds: groups.map((group) => group.groupId),
        // Keep the alternate account used to distinguish exact native target identity.
        deploymentIds: includeUnbound ? source.deployments.filter((deployment) => deployment.modelId === fallbackModelId('fixture/fixture-anthropic-manual-budget')).map((deployment) => deployment.deploymentId) : [],
      });
      configurations.set(includeUnbound, configuration);
    }
    return structuredClone(configuration);
  }
  function createFallbackComposition() {
    return {
      adapters: REGISTRIES.adapters,
      projections: REGISTRIES.projections,
      routingStrategies: REGISTRIES.routingStrategies,
      modelGroupStrategies: REGISTRIES.modelGroupStrategies,
      behaviors: REGISTRIES.behaviors,
    };
  }
  let composition: ReturnType<typeof createFallbackComposition> | undefined;
  function fallbackComposition() {
    return composition ??= createFallbackComposition();
  }
  function harness(source: unknown = fallbackConfiguration(), readiness: (identity: CompiledBindingIdentity) => boolean = () => true, onPrepare: () => void = () => {}, fixtureBindings: readonly { deployment: CompiledBindingIdentity['deployment']; reviewed: CompiledBindingIdentity['deployment'] }[] = [], responseModel = 'fixture-anthropic-named-fallback', upstream?: (body: Record<string, unknown>) => Response, customStore?: ContinuationLeaseStore, fixtureBehaviors?: CompileCompiledGroupsOptions['behaviors'], modelMetadata?: TrustedModelMetadata, health?: HealthTracker) {
    const bodies: Record<string, unknown>[] = [];
    const headers: Record<string, string>[] = [];
    const factoryModels: string[] = [];
    const counts = { factories: 0, keys: 0, fetches: 0 };
    const { adapters: registry, projections, routingStrategies, modelGroupStrategies } = fallbackComposition();
    const engine = new CompiledGroupEngine(source, {
      adapters: { adapterRegistryContentDigest: registry.adapterRegistryContentDigest, get(id) {
        const adapter = registry.get(id);
        return adapter === undefined ? undefined : { ...adapter,
          assertBinding(identity) {
            const fixture = fixtureBindings.find((entry) => entry.deployment.deploymentId === identity.deployment.deploymentId);
            if (fixture === undefined) { adapter.assertBinding(identity); return; }
            // Only these exact test-owned account records supplement the catalogue's authority.
            assert.equal(identity.tenantId, address.tenantId);
            assert.deepEqual(identity.deployment, fixture.deployment);
            adapter.assertBinding({ ...identity, deployment: fixture.reviewed });
          },
          createProvider(input) { counts.factories += 1; factoryModels.push(input.deployment.upstreamModelId); return adapter.createProvider(input); } };
      } },
      projections: { projectionRegistryContentDigest: projections.projectionRegistryContentDigest, get(id, version) { const projection = projections.get(id, version); return projection === undefined ? undefined : { ...projection, prepareCanonicalRequest(input) { onPrepare(); return projection.prepareCanonicalRequest(input); } }; } },
      routingStrategies,
      modelGroupStrategies,
      behaviors: fixtureBehaviors ?? fixtureCapabilityAuthority(source),
      validator: reviewedValidator,
      ...(modelMetadata === undefined ? {} : { modelMetadata }),
    }, {
      ...(health === undefined ? {} : { health }),
      authentication: testStaticAuthentication(() => { counts.keys += 1; return () => 'fixture-key'; }, readiness),
      continuationStore: customStore ?? createInMemoryContinuationLeaseStore(),
      fetchImpl: async (url, init) => { counts.fetches += 1; const body = JSON.parse(String(init?.body)) as Record<string, unknown>; bodies.push(body); headers.push(Object.fromEntries(new Headers(init?.headers))); if (upstream !== undefined) return upstream(body); if (String(url).endsWith('/count_tokens')) return Response.json({ input_tokens: 1 }); if (body.stream === true) return new Response([
        { type: 'message_start', message: { id: 'msg_primary', type: 'message', role: 'assistant', model: responseModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'primary answer' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }); return Response.json({ id: 'msg_primary', type: 'message', role: 'assistant', model: responseModel, content: [{ type: 'text', text: 'primary answer' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }); },
    });
    return { engine, counts, bodies, headers, factoryModels };
  }
  it('retains exact reviewed records in compact, independently mutable fallback fixtures', () => {
    const reviewed = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
    for (const includeUnbound of [false, true]) {
      const fixture = fallbackConfiguration(includeUnbound);
      assert.ok(fixture.deploymentGroups.length < reviewed.deploymentGroups.length);
      assert.ok(fixture.deployments.length < reviewed.deployments.length);
      for (const group of fixture.deploymentGroups) assert.deepEqual(group, reviewed.deploymentGroups.find((entry) => entry.groupId === group.groupId));
      for (const deployment of fixture.deployments) assert.deepEqual(deployment, reviewed.deployments.find((entry) => entry.deploymentId === deployment.deploymentId));
      const first = fixture.deploymentGroups[0]!;
      const enabled = first.enabled;
      first.enabled = !enabled;
      assert.equal(fallbackConfiguration(includeUnbound).deploymentGroups[0]!.enabled, enabled);
    }
  });
  it('retains the reachable fallback plan when selecting a compact root Group', () => {
    const source = routedGroups(SINGLE, { members: ['A'], fallback: 'B' });
    const fixture = selectCompiledFixture(source, { groupIds: [source.deploymentGroups[0]!.groupId] });
    assert.deepEqual(fixture.deploymentGroups, source.deploymentGroups);
    assert.deepEqual(fixture.deployments, source.deployments);
    assert.deepEqual(fixture.projectionContracts, source.projectionContracts);
    assert.deepEqual(fixture.routingStrategies, source.routingStrategies);
  });
  it('preserves per-message output effort on the reviewed native named-fallback and fallback-target Groups', async () => {
    const messages = [
      { role: 'user', content: 'hello' },
      { role: 'system', content: [{ type: 'text', text: 'today', cache_control: { type: 'ephemeral' } }], output_config: { effort: 'high' } },
      { role: 'assistant', content: 'previous answer' },
      { role: 'system', content: [], output_config: { effort: 'low' } },
      { role: 'user', content: 'continue' },
    ];
    for (const model of ['fixture/fixture-anthropic-named-fallback', 'fixture/fixture-anthropic-fallback-target']) for (const fidelity of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
      const h = harness(undefined, undefined, undefined, undefined, model.slice('fixture/'.length));
      const request = { ...decodeCompiledAnthropicRequest({ model, max_tokens: 64_000, messages, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, stream }, association, new Headers({ 'anthropic-beta': 'mid-conversation-output-config-2026-07-01' })), fidelity };
      const target = { ...address, publicModelId: model };
      if (stream) { const events = []; for await (const event of h.engine.stream(target, request, { ownerKey: 'owner' })) events.push(event); assert.ok(events.length > 0); }
      else await h.engine.respond(target, request, { ownerKey: 'owner' });
      assert.deepEqual(h.bodies[0]?.messages, messages);
      assert.deepEqual(h.bodies[0]?.output_config, { effort: 'high' });
      assert.equal(h.bodies[0]?.max_tokens, 64_000);
      assert.ok(h.headers[0]?.['anthropic-beta']?.includes('mid-conversation-output-config-2026-07-01'));
      assert.equal(h.counts.fetches, 1);
    }
  });

  it('refuses per-message effort on unbound native and cross-dialect Groups before credentials or dispatch', async () => {
    for (const model of ['fixture/fixture-anthropic-adaptive', 'fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools', 'aa/google', 'aa/xai']) for (const fidelity of ['strict', 'best_effort'] as const) {
      const h = harness(fallbackConfiguration(true));
      const request = { ...decodeCompiledAnthropicRequest({ model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }, { role: 'system', content: [], output_config: { effort: 'low' } }] }, association, new Headers({ 'anthropic-beta': 'mid-conversation-output-config-2026-07-01' })), fidelity };
      await assert.rejects(h.engine.respond({ ...address, publicModelId: model }, request, { ownerKey: 'owner' }), /per-message effort|reasoning\.per-message-effort/);
      assert.deepEqual(h.counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });

  it('keeps stop sequences with a provider-managed fallback only when every model the chain can serve ends just its answer at a stop', async () => {
    const primaryModel = 'fixture-anthropic-named-fallback';
    const targetModel = 'fixture-anthropic-fallback-target';
    // The reviewed fact, declared on each named model's upstream route and compiled onto its operation.
    const answerOnly = (models: readonly string[]) => {
      const source = fallbackConfiguration();
      const trusted = fixtureCapabilityAuthority(source);
      const authority: UpstreamCapabilityAuthority = { ...trusted, getUpstreamCapability: (providerApiId, upstreamModelId) => {
        const declared = trusted.getUpstreamCapability.call(trusted, providerApiId, upstreamModelId);
        return declared === undefined || !models.includes(upstreamModelId) ? declared
          : { ...declared, routes: declared.routes.map((route) => ({ ...route, stopSequencesAnswerOnly: true as const })) };
      } };
      const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = source;
      const deployments = source.deployments.map((deployment) => !models.includes(deployment.upstreamModelId) ? deployment : {
        ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, stopSequencesAnswerOnly: true as const })),
      });
      return { authority, source: reviewedValidator.validate(sealArtifact('compiled-provider-configuration.v1', { ...unsealed, deployments }), authority) };
    };
    // Without the fact, both models are ones whose stop the Router would cut itself.
    const unreviewed = fallbackConfiguration();
    for (const model of [primaryModel, targetModel]) {
      const operations = unreviewed.deployments.filter((deployment) => deployment.upstreamModelId === model).flatMap((deployment) => deployment.operations);
      assert.ok(operations.length > 0 && operations.every((operation) => emulatesStopSequences(operation)));
    }
    const cases = [
      { reviewed: [primaryModel, targetModel], fallbacks: [{ model: targetModel }], kept: true },
      { reviewed: [primaryModel], fallbacks: [{ model: targetModel }], kept: false },
      { reviewed: [targetModel], fallbacks: [{ model: targetModel }], kept: false },
      // The provider picks a default target, so no reviewed fact covers it.
      { reviewed: [primaryModel, targetModel], fallbacks: 'default', kept: false },
    ] as const;
    for (const { reviewed, fallbacks, kept } of cases) for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) {
      const { source, authority } = answerOnly(reviewed);
      const h = harness(source, undefined, undefined, undefined, undefined, undefined, undefined, authority);
      const request = { ...decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], stop_sequences: ['END'], fallbacks, stream },
        association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' })), fidelity };
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      const run = async () => {
        if (stream) {
          let events = 0;
          for await (const _event of h.engine.stream(address, request, context)) events += 1;
          assert.ok(events > 0);
        } else await h.engine.respond(address, request, context);
      };
      if (kept) {
        await run();
        assert.equal(h.counts.fetches, 1);
        assert.deepEqual(h.bodies[0]?.stop_sequences, ['END']);
        assert.deepEqual(h.bodies[0]?.fallbacks, fallbacks);
      } else {
        await assert.rejects(run, (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.stop'
          && /provider-managed fallback/.test(error.issues[0].feature));
        assert.deepEqual(h.counts, { factories: 0, keys: 0, fetches: 0 });
      }
    }
  });

  it('refuses per-message effort on a narrowed named fallback target before credentials or dispatch', async () => {
    const source = fallbackConfiguration(true);
    const capability = 'reasoning.per-message-effort';
    const contractId = source.behaviorContractDefinitions.find((entry) => entry.capabilityId === capability)!.behaviorContractId;
    const narrowed = reseal(source, source.deploymentGroups.map((group) => group.clientDialectId !== address.clientDialectId || group.publicModelId !== 'fixture/fixture-anthropic-fallback-target' ? group : {
      ...group,
      capabilities: group.capabilities.filter((entry) => entry !== capability),
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((entry) => entry.behaviorContractId !== contractId) }],
    }));
    for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) {
      for (const kind of ['direct', 'fallback', 'control'] as const) {
        const h = harness(narrowed);
        const model = kind === 'direct' ? 'fixture/fixture-anthropic-fallback-target' : address.publicModelId;
        const messages = [
          { role: 'user', content: 'hello' },
          ...(kind === 'control' ? [] : [{ role: 'system', content: [], output_config: { effort: 'low' } }]),
        ];
        const fallbacks = [{ model: 'fixture-anthropic-fallback-target' }];
        const request = { ...decodeCompiledAnthropicRequest({ model, max_tokens: 32, messages, stream,
          ...(kind === 'direct' ? {} : { fallbacks }),
        }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01,mid-conversation-output-config-2026-07-01' })), fidelity };
        const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
        const run = async () => {
          if (stream) {
            let events = 0;
            for await (const _event of h.engine.stream({ ...address, publicModelId: model }, request, context)) events += 1;
            assert.ok(events > 0);
          } else await h.engine.respond({ ...address, publicModelId: model }, request, context);
        };
        if (kind === 'control') {
          await run();
          assert.deepEqual(h.counts, { factories: 1, keys: 1, fetches: 1 });
          assert.deepEqual(h.bodies[0]?.messages, messages);
          assert.deepEqual(h.bodies[0]?.fallbacks, fallbacks);
        } else {
          await assert.rejects(run, (error: unknown) => kind === 'direct'
            ? error instanceof CompiledGroupError && /reasoning\.per-message-effort/.test(error.message)
            : error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].model');
          assert.deepEqual(h.counts, { factories: 0, keys: 0, fetches: 0 });
        }
      }
    }
  });

  function native(fallbacks: unknown = [{ model: 'fixture-anthropic-fallback-target' }], controls: Record<string, unknown> = {}) {
    return decodeCompiledAnthropicRequest({ model: address.publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, fallbacks, ...controls }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
  }
  function declaredFixture(source: CompiledProviderConfiguration, edit: (catalogue: CatalogueArtifact, registry: BehaviorContractRegistrySnapshot) => void) {
    const catalogue = CatalogueArtifactSchema.parse(testArtifact('catalogue.v1.json'));
    const registry = BehaviorContractRegistrySnapshotSchema.parse(testArtifact('behavior-contract-registry.v1.json'));
    edit(catalogue, registry);
    const declared = declareFixtureUpstreams(catalogue, registry);
    registerFixtureBehaviorAuthority(declared, fixtureCapabilityAuthority(source));
    const updated = { ...source, revisionInputs: { ...source.revisionInputs, behaviorContractRegistry: {
      revision: declared.revision, contentDigest: declared.contentDigest,
    } },
      behaviorContractDefinitions: source.behaviorContractDefinitions.map((entry) => declared.behaviorContracts.find((trusted) => trusted.behaviorContractId === entry.behaviorContractId)!),
      parameterDomainDefinitions: source.parameterDomainDefinitions.map((entry) => declared.parameterDomains.find((trusted) => trusted.parameterDomainId === entry.parameterDomainId)!),
    };
    const configuration = reseal(updated, updated.deploymentGroups);
    return { configuration, behaviors: fixtureCapabilityAuthority(configuration) };
  }
  function fixtureFallbackDomains(source: CompiledProviderConfiguration, targets: readonly string[]) {
    return declaredFixture(source, (_catalogue, registry) => {
      registry.parameterDomains = registry.parameterDomains.map((domain) => domain.parameterDomainId === FALLBACK_ENDPOINT_DOMAIN
        ? { ...domain, domain: { kind: 'enum', values: [...targets] } }
        : domain.parameterDomainId === FALLBACK_CEILING_DOMAIN ? { ...domain, domain: { kind: 'enum', values: [...new Set(['fixture-anthropic-fallback-target', ...targets])] } } : domain);
    });
  }

  it('conjoins the same-identity Group domain for disabled-thinking native output effort before any activity', async () => {
    const source = fallbackConfiguration(true);
    const targetAddress = { ...address, publicModelId: 'fixture/fixture-anthropic-fallback-target' };
    const target = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === targetAddress.publicModelId)!;
    const effort = singleWireOperation(target).effectiveBehaviorBindings.flatMap((binding) => binding.parameterBindings)
      .find((parameter) => parameter.parameterId === 'reasoning.effort')!;
    const narrow = { parameterDomainId: 'domain.fixture.native-output-effort.v1', parameterId: 'reasoning.effort',
      bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: ['none', 'low'] } };
    const deploymentGroups = source.deploymentGroups.map((group) => group.groupId !== target.groupId ? group : { ...group,
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.map((binding) => ({ ...binding,
        parameterBindings: binding.parameterBindings.map((parameter) => parameter.parameterId === 'reasoning.effort' ? { ...parameter, parameterDomainId: narrow.parameterDomainId } : parameter),
      })) }] });
    const { configuration: narrowed, behaviors } = declaredFixture({ ...source, deploymentGroups, parameterDomainDefinitions: [...source.parameterDomainDefinitions, narrow] }, (_catalogue, registry) => {
      const wide = registry.parameterDomains.find((domain) => domain.parameterDomainId === effort.parameterDomainId)!;
      wide.domain = { kind: 'enum', values: ['none', 'low', 'high'] };
      registry.parameterDomains.push(narrow);
    });
    const fixture = harness(narrowed, () => true, () => {}, [], targetAddress.publicModelId, undefined, undefined, behaviors);
    const request = (effort: string) => decodeCompiledAnthropicRequest({ model: targetAddress.publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32,
      thinking: { type: 'disabled' }, output_config: { effort } }, association);
    for (const execute of [
      (value: CanonicalResponseRequest) => fixture.engine.respond(targetAddress, value, executionContext()),
      async (value: CanonicalResponseRequest) => { for await (const _event of fixture.engine.stream(targetAddress, value, executionContext())) { /* drain */ } },
      (value: CanonicalResponseRequest) => fixture.engine.countTokens(targetAddress, value, executionContext()),
    ]) await assert.rejects(execute(request('high')), /rejects behavior parameter reasoning.effort/);
    assert.deepEqual(fixture.counts, { factories: 0, keys: 0, fetches: 0 });
    await fixture.engine.respond(targetAddress, request('low'), executionContext());
    assert.deepEqual(fixture.bodies[0]?.output_config, { effort: 'low' });
    assert.deepEqual(fixture.counts, { factories: 1, keys: 1, fetches: 1 });
  });
  function nativeWithoutMaximum(fallbacks: unknown = [{ model: 'fixture-anthropic-fallback-target' }], controls: Record<string, unknown> = {}) {
    return decodeCompiledAnthropicRequest({ model: address.publicModelId, messages: [{ role: 'user', content: 'hello' }], fallbacks, ...controls }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
  }
  function wireResponse(model: string, extras: Record<string, unknown> = {}, content: Record<string, unknown>[] = [{ type: 'text', text: 'answer' }], stopReason = content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn') {
    return (body: Record<string, unknown>) => {
      const usage = { input_tokens: 1, output_tokens: 1, ...extras };
      if (body.stream !== true) return Response.json({ id: 'native', type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage });
      const events = [
        { type: 'message_start', message: { id: 'native', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0, ...extras } } },
        ...content.flatMap((block, index) => [
          { type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : block.type === 'tool_use' ? { ...block, input: {} } : block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : block },
          ...(block.type === 'text' ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }] : block.type === 'tool_use' ? [{ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }] : block.type === 'thinking' ? [{ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } }, { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } }] : []),
          { type: 'content_block_stop', index },
        ]),
        { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    };
  }
  function nativeModelGroup(publicModelId: string, models: readonly string[], maximum = 1, input = testFallbackFixture(), tree?: StrategyTree, reviewedStrategyId = 'model-group.ordered.v1') {
    const { source: base } = reviewedConfiguration();
    const { revision: _revision, contentDigest: _digest, ...tenant } = input.tenantConfiguration;
    return compileFallbackFixture({
      ...input,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, ...(tree === undefined ? {} : { modelGroupStrategies: { ...tenant.modelGroupStrategies, 'native-selection': tree } }), modelGroups: [...tenant.modelGroups!, {
        modelGroupId: 'test-native-selection', publicModelId, enabled: true, discovery: { listed: true },
        strategyRef: tree === undefined ? { modelGroupStrategyId: reviewedStrategyId, modelGroupStrategyVersion: '2.0.0' } : { operator: 'native-selection' },
        maxRequestNativeAttempts: maximum, fallbackEligibleFailureClasses: maximum === 1 ? [] : ['provider-unavailable'],
        models: models.map((publicModelId) => ({ modelId: fallbackModelId(publicModelId), deploymentGroups: [{ clientDialectId: address.clientDialectId,
          groupId: selectGroup({ ...testCatalogue(), compiled: base }, traits.publicAddress(publicModelId), traits.onClientDialect(address.clientDialectId)).group.groupId,
        }] })),
      }] }) as never,
    });
  }
  for (const stream of [false, true]) for (const strategy of ['price', 'ordered'] as const) for (const narrowed of [false, true]) {
    it(`ranks a pinned native target using its admitted effort override (${strategy}, stream=${stream}, narrowed=${narrowed})`, async () => {
      const publicModelId = 'test/effective-target-ranking';
      const targetModel = 'fixture-anthropic-fallback-target';
      const targetPublicModelId = 'fixture/fixture-anthropic-fallback-target';
      const input = testFallbackFixture();
      if (narrowed) {
        const domainId = 'domain.fixture.low-only';
        input.behaviorContractRegistry.parameterDomains.push({ parameterDomainId: domainId, parameterId: 'reasoning.effort', bindingScope: { kind: 'unscoped' }, domain: { kind: 'enum', values: ['low'] } });
        const rewrite = (value: unknown): void => {
          if (!value || typeof value !== 'object') return;
          const object = value as Record<string, unknown>;
          if (object.parameterId === 'reasoning.effort' && 'parameterDomainId' in object) object.parameterDomainId = domainId;
          for (const child of Object.values(object)) rewrite(child);
        };
        const endpoints = input.catalogue.endpoints.filter((endpoint) => endpoint.modelId === fallbackModelId(targetPublicModelId));
        const ids = new Set(endpoints.map((endpoint) => endpoint.endpointId));
        endpoints.forEach(rewrite);
        const deployments = input.tenantConfiguration.deployments.filter((deployment) => ids.has(deployment.endpointId));
        deployments.forEach(rewrite);
        const deploymentIds = new Set(deployments.map((deployment) => deployment.deploymentId));
        input.tenantConfiguration.deploymentGroups.filter((group) => group.deploymentIds.some((id) => deploymentIds.has(id))).forEach(rewrite);
        input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry, true);
      }
      const metadata = syntheticModelMetadata(Object.fromEntries(input.catalogue.endpoints.map((endpoint) => [endpoint.endpointId, price(endpoint.modelId === fallbackModelId(targetPublicModelId) ? 10 : 1, endpoint.modelId === fallbackModelId(targetPublicModelId) ? 10 : 1)])), Object.fromEntries(input.modelMetadata.models.map((model) => [model.modelId, Object.fromEntries(model.variants.map(({ variantId, effort, reasoning, intelligenceIndex }) => [variantId, { effort, reasoning, intelligenceIndex }]))])));
      input.modelMetadata = metadata;
      const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: strategy === 'price' ? [{ sort: [{ price: 'asc' }] }] : [] }, facts: strategy === 'price' ? { price: { source: 'token-blend', priceBlend: { inputWeight: 1, outputWeight: 1 } } } : {}, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] };
      const source = nativeModelGroup(publicModelId, [address.publicModelId, targetPublicModelId], 1, input, tree);
      let calls = 0;
      const f = harness(source, undefined, undefined, [], primaryWireModel, (body) => wireResponse(calls++ === 0 ? primaryWireModel : targetModel)(body), undefined, undefined, indexModelMetadata(metadata), createHealthTracker());
      const receipts: CompiledServingReceipt[] = [];
      const execute = async (fallbacks: unknown, pin?: CompiledServingReceipt) => {
        const request = decodeCompiledAnthropicRequest({ model: publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, output_config: { effort: 'high' }, fallbacks, ...(stream ? { stream: true } : {}) }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
        const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, onServingReceipt: (receipt: CompiledServingReceipt) => receipts.push(receipt), ...(pin ? { requiredServingReceipt: pin } : {}) };
        if (stream) for await (const _event of f.engine.stream({ ...address, publicModelId }, request, context)) { /* drain */ }
        else await f.engine.respond({ ...address, publicModelId }, request, context);
      };
      await execute([]);
      await execute([{ model: targetModel, output_config: { effort: 'low' } }], receipts[0]);
      assert.equal(receipts.length, 2);
      const receipt = catalogueReceipt(receipts[1]);
      const selection = parseServingSelection(receipt.serving.selection);
      assert.equal(selection.position, 2);
      assert.deepEqual(selection.keys, strategy === 'price' ? { price: 10 } : {});
      assert.deepEqual(selection.attempts, [{ model: fallbackModelId(targetPublicModelId), result: 'served' }]);
      const served = source.deployments.find((deployment) => deployment.deploymentId === receipt.serving.deploymentId)!;
      assert.equal(served.modelId, fallbackModelId(targetPublicModelId));
      assert.equal(source.deploymentGroups.find((group) => group.groupId === receipt.serving.groupId)!.canonicalModelId, fallbackModelId(targetPublicModelId));
      assert.deepEqual(f.bodies.map((body) => body.model), [primaryWireModel, primaryWireModel]);
      assert.deepEqual(f.bodies[1]?.fallbacks, [{ model: targetModel, output_config: { effort: 'low' } }]);
      assert.deepEqual(f.counts, { factories: 2, keys: 2, fetches: 2 });
    });
  }
  it('gives a pinned primary its receipt position, never a self fallback target, when the request\'s effort ranking leaves it out', async () => {
    const publicModelId = 'test/pinned-outside-slot';
    const targetModel = 'fixture-anthropic-fallback-target';
    const targetPublicModelId = 'fixture/fixture-anthropic-fallback-target';
    const input = testFallbackFixture();
    // Invented measured scores: the primary ranks first at high and has no score at low, where only the target ranks.
    const measured: Readonly<Record<string, Readonly<Record<string, { effort: 'low' | 'high'; reasoning: true; intelligenceIndex: { value: number; estimated: false } }>>>> = {
      [fallbackModelId(address.publicModelId)]: { 'v-a': { effort: 'high', reasoning: true, intelligenceIndex: { value: 60, estimated: false } } },
      [fallbackModelId(targetPublicModelId)]: {
        'v-b': { effort: 'high', reasoning: true, intelligenceIndex: { value: 50, estimated: false } },
        'v-c': { effort: 'low', reasoning: true, intelligenceIndex: { value: 30, estimated: false } },
      },
    };
    const metadata = syntheticModelMetadata(Object.fromEntries(input.modelMetadata.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.prices])), Object.fromEntries(input.modelMetadata.models.map((model) => [model.modelId,
      measured[model.modelId] ?? Object.fromEntries(model.variants.map(({ variantId, effort, reasoning, intelligenceIndex }) => [variantId, { effort, reasoning, intelligenceIndex }]))])));
    input.modelMetadata = metadata;
    const source = nativeModelGroup(publicModelId, [address.publicModelId, targetPublicModelId], 1, input, undefined, 'model-group.quality.v1');
    const f = harness(source, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel), undefined, undefined, indexModelMetadata(metadata));
    const receipts: CompiledServingReceipt[] = [];
    const execute = async (effort: string, fallbacks: unknown, pin?: CompiledServingReceipt) => {
      const request = decodeCompiledAnthropicRequest({ model: publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, output_config: { effort }, fallbacks }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
      await f.engine.respond({ ...address, publicModelId }, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, onServingReceipt: (receipt: CompiledServingReceipt) => receipts.push(receipt), ...(pin ? { requiredServingReceipt: pin } : {}) });
    };
    await execute('high', []);
    assert.equal(parseServingSelection(catalogueReceipt(receipts[0]).serving.selection).position, 1);
    // Pinned to the primary at low, which ranks only the target; the primary still serves the turn.
    await execute('low', [{ model: targetModel }], receipts[0]);
    assert.equal(receipts.length, 2);
    const receipt = catalogueReceipt(receipts[1]);
    const selection = parseServingSelection(receipt.serving.selection);
    assert.equal(source.deploymentGroups.find((group) => group.groupId === receipt.serving.groupId)!.canonicalModelId, fallbackModelId(address.publicModelId));
    assert.equal(selection.position, 2, 'after the target, the one model the low ranking holds');
    assert.equal(selection.fallbackTarget, undefined, 'the primary is no fallback target of its own turn');
    assert.deepEqual(selection.attempts, [{ model: fallbackModelId(address.publicModelId), result: 'served' }]);
    assert.deepEqual(f.bodies.map((body) => body.model), [primaryWireModel, primaryWireModel]);
  });
  it('refuses a named native fallback to a member the request\'s effort ranking leaves out, though another effort ranks it', async () => {
    const publicModelId = 'test/fallback-outside-slot';
    const targetModel = 'fixture-anthropic-fallback-target';
    const targetPublicModelId = 'fixture/fixture-anthropic-fallback-target';
    const input = testFallbackFixture();
    // Invented measured scores: the primary is scored only at high, the target only at low.
    const measured: Readonly<Record<string, Readonly<Record<string, { effort: 'low' | 'high'; reasoning: true; intelligenceIndex: { value: number; estimated: false } }>>>> = {
      [fallbackModelId(address.publicModelId)]: { 'v-a': { effort: 'high', reasoning: true, intelligenceIndex: { value: 60, estimated: false } } },
      [fallbackModelId(targetPublicModelId)]: { 'v-c': { effort: 'low', reasoning: true, intelligenceIndex: { value: 30, estimated: false } } },
    };
    const metadata = syntheticModelMetadata(Object.fromEntries(input.modelMetadata.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.prices])), Object.fromEntries(input.modelMetadata.models.map((model) => [model.modelId,
      measured[model.modelId] ?? Object.fromEntries(model.variants.map(({ variantId, effort, reasoning, intelligenceIndex }) => [variantId, { effort, reasoning, intelligenceIndex }]))])));
    input.modelMetadata = metadata;
    const source = nativeModelGroup(publicModelId, [address.publicModelId, targetPublicModelId], 2, input, undefined, 'model-group.quality.v1');
    const f = harness(source, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel), undefined, undefined, indexModelMetadata(metadata));
    const request = decodeCompiledAnthropicRequest({ model: publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, output_config: { effort: 'high' }, fallbacks: [{ model: targetModel }] }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
    await assert.rejects(f.engine.respond({ ...address, publicModelId }, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } }),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.fallbacks[0].model' && /strategy excludes it/.test(issue.feature)));
    assert.equal(f.counts.fetches, 0);
  });
  function pricedNativeModelGroup(publicModelId: string, threshold?: number, missingPriceModel?: string) {
    const input = testFallbackFixture();
    const prices = {
      ...Object.fromEntries(input.modelMetadata.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.prices])),
      ...Object.fromEntries(input.catalogue.endpoints
        .filter((endpoint) => [address.publicModelId, 'fixture/fixture-anthropic-fallback-target'].map(fallbackModelId).includes(endpoint.modelId))
        .map((endpoint) => [endpoint.endpointId, price(endpoint.modelId === fallbackModelId(address.publicModelId) ? 1 : 10, endpoint.modelId === fallbackModelId(address.publicModelId) ? 1 : 10)])),
    };
    for (const endpoint of input.catalogue.endpoints) {
      if (missingPriceModel !== undefined && endpoint.modelId === fallbackModelId(missingPriceModel)) delete prices[endpoint.endpointId];
    }
    const metadata = syntheticModelMetadata(prices, Object.fromEntries(input.modelMetadata.models.map((model) => [model.modelId,
      Object.fromEntries(model.variants.map(({ variantId, effort, reasoning, intelligenceIndex }) => [variantId, { effort, reasoning, intelligenceIndex }])),
    ])));
    input.modelMetadata = metadata;
    const tree: StrategyTree = { language: 'strategy-tree.v1',
      strategy: { pipeline: [...(threshold === undefined ? [] : [{ filter: { price: { '<=': threshold } } }]), { sort: [{ price: 'asc' }] }] },
      facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 1, outputWeight: 1 } } },
      maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [],
    };
    return { source: nativeModelGroup(publicModelId, [address.publicModelId, 'fixture/fixture-anthropic-fallback-target'], 1, input, tree), metadata: indexModelMetadata(metadata) };
  }



  for (const stream of [false, true]) {
    const run = async (f: ReturnType<typeof harness>, publicModelId: string, fallbacks: unknown, receipts: CompiledServingReceipt[] = [], overrides: Partial<CompiledExecutionContext> = {}) => {
      const request = decodeCompiledAnthropicRequest({ model: publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32,
        fallbacks, ...(stream ? { stream: true } : {}),
      }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, onServingReceipt: (receipt: CompiledServingReceipt) => receipts.push(receipt), ...overrides };
      if (stream) for await (const _event of f.engine.stream({ ...address, publicModelId }, request, context)) { /* drain */ }
      else await f.engine.respond({ ...address, publicModelId }, request, context);
    };
    it(`fails closed for unprovable native provider-default authority (${stream ? 'streamed' : 'buffered'})`, async () => {
      const f = harness();
      await assert.rejects(run(f, address.publicModelId, 'default', [], { providerConfinement: [{ source: 'key', providers: ['fixture-permitted'] }] }),
        (error: unknown) => error instanceof CompiledProviderConfinementError && error.source === 'key');
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    });

    it(`refuses a native target excluded by the ModelGroup strategy before dispatch (${stream ? 'streamed' : 'buffered'})`, async () => {
      const publicModelId = 'test/filtered-native';
      const { source, metadata } = pricedNativeModelGroup(publicModelId, 1);
      const f = harness(source, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target'), undefined, undefined, metadata);
      await assert.rejects(run(f, publicModelId, [{ model: 'fixture-anthropic-fallback-target' }]), (error: unknown) => error instanceof FidelityError
        && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].model'
        && error.issues[0].feature === `Native fallback target fixture-anthropic-fallback-target: ModelGroup ${publicModelId} strategy excludes it`);
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    });
    for (const fallback of ['named', 'default'] as const) it(`refuses ${fallback} native delegation when a sort-only tree excludes a member for missing facts (${stream ? 'streamed' : 'buffered'})`, async () => {
      const publicModelId = 'test/missing-fact-native';
      const { source, metadata } = pricedNativeModelGroup(publicModelId, undefined, 'fixture/fixture-anthropic-fallback-target');
      const f = harness(source, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target'), undefined, undefined, metadata);
      await assert.rejects(run(f, publicModelId, fallback === 'named' ? [{ model: 'fixture-anthropic-fallback-target' }] : 'default'),
        (error: unknown) => error instanceof FidelityError && error.phase === 'request'
          && error.issues[0]?.path === (fallback === 'named' ? '$.fallbacks[0].model' : '$.fallbacks')
          && error.issues[0].feature === (fallback === 'named'
            ? `Native fallback target fixture-anthropic-fallback-target: ModelGroup ${publicModelId} strategy excludes it`
            : `ModelGroup ${publicModelId} strategy excludes a member; provider-default delegation cannot enforce it`));
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    });
    it(`records a qualifying native target's own strategy keys and position (${stream ? 'streamed' : 'buffered'})`, async () => {
      const publicModelId = 'test/qualifying-native';
      const { source, metadata } = pricedNativeModelGroup(publicModelId, 10);
      const f = harness(source, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target'), undefined, undefined, metadata);
      const receipts: CompiledServingReceipt[] = [];
      await run(f, publicModelId, [{ model: 'fixture-anthropic-fallback-target' }], receipts);
      const receipt = catalogueReceipt(receipts[0]);
      const selection = parseServingSelection(receipt.serving.selection);
      assert.equal(selection.position, 2);
      assert.deepEqual(selection.keys, { price: 10 });
      assert.deepEqual(selection.attempts, [{ model: fallbackModelId('fixture/fixture-anthropic-fallback-target'), result: 'served' }]);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    });
    it(`keeps a pinned native continuation's qualifying fallback member ranking (${stream ? 'streamed' : 'buffered'})`, async () => {
      const publicModelId = 'test/pinned-qualifying-native';
      const { source, metadata } = pricedNativeModelGroup(publicModelId, 10);
      let calls = 0;
      const f = harness(source, undefined, undefined, [], primaryWireModel,
        (body) => wireResponse(calls++ === 0 ? primaryWireModel : 'fixture-anthropic-fallback-target')(body), undefined, undefined, metadata);
      const receipts: CompiledServingReceipt[] = [];
      await run(f, publicModelId, [], receipts);
      const first = catalogueReceipt(receipts[0]);
      assert.equal(first.serving.selection!.position, 1);
      assert.deepEqual(first.serving.selection!.keys, { price: 1 });
      await run(f, publicModelId, [{ model: 'fixture-anthropic-fallback-target' }], receipts, { requiredServingReceipt: first });
      assert.equal(receipts.length, 2);
      const receipt = catalogueReceipt(receipts[1]);
      assert.deepEqual(f.bodies.map((body) => body.model), [primaryWireModel, primaryWireModel]);
      assert.deepEqual(f.bodies[1]?.fallbacks, [{ model: 'fixture-anthropic-fallback-target' }]);
      assert.equal(receipt.root.groupId, first.serving.groupId);
      assert.equal(source.deploymentGroups.find((group) => group.groupId === receipt.serving.groupId)!.canonicalModelId, fallbackModelId('fixture/fixture-anthropic-fallback-target'));
      const selection = parseServingSelection(receipt.serving.selection);
      assert.equal(selection.position, 2);
      assert.deepEqual(selection.keys, { price: 10 });
      assert.deepEqual(selection.attempts, [{ model: fallbackModelId('fixture/fixture-anthropic-fallback-target'), result: 'served' }]);
      assert.deepEqual(f.counts, { factories: 2, keys: 2, fetches: 2 });
    });
    it(`checks default-delegation permission before revealing a ModelGroup filter (${stream ? 'streamed' : 'buffered'})`, async () => {
      const publicModelId = 'test/restricted-filtered-default';
      const { source, metadata } = pricedNativeModelGroup(publicModelId, 1);
      const f = harness(source, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target'), undefined, undefined, metadata);
      await assert.rejects(run(f, publicModelId, 'default', [], { exposureScope: { kind: 'models', publicModelIds: [publicModelId] } }),
        (error: unknown) => error instanceof CompiledTargetPermissionError && error.issues[0]?.path === '$.fallbacks'
          && !/strategy|filter|test-native-selection/u.test(JSON.stringify(error.issues)));
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    });
  }

  it('records the actual native named fallback model in a ModelGroup selection trace', async () => {
    const publicModelId = 'test/native-named-selection';
    const source = nativeModelGroup(publicModelId, [address.publicModelId]);
    const primary = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === address.publicModelId)!;
    for (const stream of [false, true]) {
      const f = harness(source, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target'));
      const request = decodeCompiledAnthropicRequest({ model: publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32,
        fallbacks: [{ model: 'fixture-anthropic-fallback-target' }], ...(stream ? { stream: true } : {}),
      }, association, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
      const receipts: CompiledServingReceipt[] = [];
      const execution = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, onServingReceipt: (receipt: CompiledServingReceipt) => receipts.push(receipt) };
      const target = { ...address, publicModelId };
      const bodies: unknown[] = [];
      if (stream) for await (const event of f.engine.stream(target, request, execution)) bodies.push(event);
      else bodies.push(await f.engine.respond(target, request, execution));
      assert.doesNotMatch(JSON.stringify(bodies), /fallbackTarget|test-native-selection|model-group\.ordered\.v1|"selection"|"position"/u);
      assert.equal(receipts.length, 1);
      const receipt = catalogueReceipt(receipts[0]);
      const served = source.deploymentGroups.find((group) => group.groupId === receipt.serving.groupId)!;
      assert.notEqual(served.groupId, primary.groupId);
      assert.equal(served.canonicalModelId, fallbackModelId('fixture/fixture-anthropic-fallback-target'));
      assert.equal(receipt.root.groupId, primary.groupId);
      assert.equal(receipt.serving.modelGroupId, 'test-native-selection');
      assert.deepEqual(parseServingSelection(receipt.serving.selection), receipt.serving.selection);
      assert.deepEqual(receipt.serving.selection!.fallbackTarget, { model: served.canonicalModelId });
      assert.equal(Object.hasOwn(receipt.serving.selection!, 'position'), false);
      assert.equal(Object.hasOwn(receipt.serving.selection!, 'keys'), false);
      assert.deepEqual(receipt.serving.selection!.attempts, [{ model: served.canonicalModelId, result: 'served' }]);
      await assert.rejects(async () => {
        const pinned = { ...execution, requiredServingReceipt: receipt };
        if (stream) for await (const _event of f.engine.stream(target, request, pinned)) { /* drain */ }
        else await f.engine.respond(target, request, pinned);
      }, /compiled native continuation target is unavailable/u);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });

  for (const stream of [false, true]) it(`keeps provider-managed ModelGroup traces unique and replays the receipt (${stream ? 'streamed' : 'buffered'})`, async () => {
    const publicModelId = 'test/provider-managed-selection';
    const model = 'fixture-anthropic-fallback-target';
    const input = testFallbackFixture();
    const defaultBinding = { behaviorContractId: FALLBACK_DEFAULT_ID, parameterBindings: [] };
    const primary = input.tenantConfiguration.deployments.find((deployment) => deployment.endpointId === 'anthropic-messages--' + model)!;
    const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.clientDialectId === address.clientDialectId && candidate.deploymentIds.includes(primary.deploymentId))!;
    input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === primary.endpointId)!.routes
      .find((route) => route.operationId === group.operationId)!.behaviorBindings.push(defaultBinding);
    primary.behaviorSelections.find((operation) => operation.operationId === group.operationId)!.bindings.push(defaultBinding);
    group.behaviorSelections.push(defaultBinding);
    const source = nativeModelGroup(publicModelId, ['fixture/fixture-anthropic-fallback-target', address.publicModelId], 2, input);
    const reviewed = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
    const fixtureBindings = source.deployments.filter((deployment) => deployment.modelId === fallbackModelId('fixture/fixture-anthropic-fallback-target') && deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_DEFAULT_ID)))
      .map((deployment) => ({ deployment, reviewed: reviewed.deployments.find((entry) => entry.deploymentId === deployment.deploymentId)! }));
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const f = harness(source, undefined, undefined, fixtureBindings, model, (body) => body.model === model
      ? new Response('unavailable', { status: 503 }) : wireResponse(model, { iterations: null, fallback_credit: null }, content)(body));
    const target = { ...address, publicModelId };
    const messages: Record<string, unknown>[] = [{ role: 'user', content: 'hello' }];
    let previous: CompiledServingReceipt | undefined;
    for (let turn = 0; turn < 2; turn += 1) {
      const receipts: CompiledServingReceipt[] = [];
      const request = decodeCompiledAnthropicRequest({ model: publicModelId, max_tokens: 32, messages: structuredClone(messages), fallbacks: 'default', ...(stream ? { stream: true } : {}) }, association);
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const },
        ...(previous === undefined ? {} : { requiredServingReceipt: previous }), onServingReceipt: (receipt: CompiledServingReceipt) => receipts.push(receipt) };
      if (stream) for await (const _packet of f.engine.streamProjected(target, request, context)) { /* drain */ }
      else {
        const projected = await f.engine.respondProjected(target, request, context);
        await projected.finalizeNativeResponse!(structuredClone(projected.publicResult));
      }
      assert.equal(receipts.length, 1);
      const receipt = receipts[0]!;
      assert.equal(receipt.kind, 'provider-managed');
      if (receipt.kind !== 'provider-managed') assert.fail('expected provider-managed receipt');
      assert.equal(receipt.serving.model, model);
      assert.equal(receipt.dispatch.modelGroupId, 'test-native-selection');
      assert.equal(receipt.dispatch.groupId, selectGroup({ ...testCatalogue(), compiled: source }, traits.onClientDialect(address.clientDialectId), traits.publicAddress(address.publicModelId)).group.groupId);
      const selection = parseServingSelection(receipt.serving.selection);
      assert.equal(selection.position, turn === 0 ? 2 : 1);
      assert.deepEqual(selection.attempts, [
        ...(turn === 0 ? [{ model: fallbackModelId('fixture/fixture-anthropic-fallback-target'), result: 'failed:provider-unavailable' }] : []),
        { model: fallbackModelId(address.publicModelId), result: 'served' },
      ]);
      previous = receipt;
      messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] });
    }
    assert.deepEqual(f.bodies.map((body) => body.model), [model, primaryWireModel, primaryWireModel]);
    assert.deepEqual(f.counts, { factories: 3, keys: 3, fetches: 3 });
  });

  it('refuses provider-default delegation for a model-restricted principal before factories', async () => {
    for (const stream of [false, true]) {
      const f = harness();
      const request = native('default', stream ? { stream: true } : {});
      const context = { ownerKey: 'owner', exposureScope: { kind: 'models' as const, publicModelIds: [address.publicModelId] } };
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, request, context)) { /* exhaust */ }
        else await f.engine.respondProjected(address, request, context);
      }, (error: unknown) => error instanceof CompiledTargetPermissionError);
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('refuses a credit-bearing native tool continuation without its ordinary primary lease', async () => {
    for (const stream of [false, true]) {
      const f = harness();
      const request = native(null, { fallback_credit_token: 'fixture-credit', ...(stream ? { stream: true } : {}),
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'unowned', name: 'lookup', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unowned', content: 'result' }] },
        ],
      });
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ }
        else await f.engine.respondProjected(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('preserves standalone native credit accounting on buffered and streamed public wire', async () => {
    const extras = { iterations: null, fallback_credit: { status: { type: 'redeemed' } } };
    for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, extras));
      const request = native(null, { fallback_credit_token: 'fixture-credit', ...(stream ? { stream: true } : {}) });
      const context = { ownerKey: 'owner', exposureScope: { kind: 'models' as const, publicModelIds: [address.publicModelId] } };
      if (stream) {
        const frames: string[] = [];
        for await (const packet of f.engine.streamProjected(address, request, context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
        const delta = frames.find((frame) => frame.startsWith('event: message_delta'))!;
        const wire = JSON.parse(delta.split('data: ')[1]!) as { usage: Record<string, unknown> };
        assert.deepEqual(wire.usage.fallback_credit, extras.fallback_credit);
        assert.equal(wire.usage.iterations, null);
      } else {
        const projected = await f.engine.respondProjected(address, request, context);
        const encoded = projected.finalizeNativeResponse === undefined ? encodeCompiledAnthropicResponse(projected.publicResult, { id: 'native', model: address.publicModelId }) : JSON.parse(await projected.finalizeNativeResponse(structuredClone(projected.publicResult)));
        assert.deepEqual((encoded as { usage: Record<string, unknown> }).usage.fallback_credit, extras.fallback_credit);
        assert.equal((encoded as { usage: Record<string, unknown> }).usage.iterations, null);
      }
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  for (const stream of [false, true]) it(`preserves ordinary header text in provider-managed fallback evidence (${stream ? 'streamed' : 'buffered'})`, async (t) => {
    const model = 'claude-provider-selected-fixture';
    const text = 'Send Content-Type: application/json, version 2023-06-01, beta server-side-fallback-2026-07-01.';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'text', text },
    ];
    const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, {}, content));
    const request = native('default', { ...(stream ? { stream: true } : {}) });
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    if (stream) {
      const frames: string[] = [];
      for await (const packet of f.engine.streamProjected(address, request, context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
      const texts = frames.filter((frame) => frame.startsWith('event: content_block_delta')).map((frame) => (JSON.parse(frame.split('data: ')[1]!) as { delta: { text?: string } }).delta.text).filter((value) => value !== undefined);
      await t.annotate(`projected text: ${JSON.stringify(texts)}`);
      assert.deepEqual(texts, [text]);
      assert.match(frames.at(-1)!, /event: message_stop/);
    } else {
      const projected = await f.engine.respondProjected(address, request, context);
      const wire = JSON.parse(await projected.finalizeNativeResponse!(structuredClone(projected.publicResult))) as { content: unknown };
      await t.annotate(`projected content: ${JSON.stringify(wire.content)}`);
      assert.deepEqual(wire.content, content);
    }
    assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('preserves provider-managed default identity and owned original-primary continuation without a catalogue target', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    for (const stream of [false, true]) {
      const leases = createInMemoryContinuationLeaseStore();
      const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
      const store: ContinuationLeaseStore = { ...leases, async put(lease) { saved.push(structuredClone(lease)); await leases.put(lease); } };
      const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, { iterations: null, fallback_credit: null }, content), store);
      const messages: Record<string, unknown>[] = [{ role: 'user', content: 'hello' }];
      for (let turn = 0; turn < 2; turn += 1) {
        let receipt: CompiledServingReceipt | undefined;
        const request = decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, messages: structuredClone(messages), fallbacks: 'default', ...(stream ? { stream: true } : {}) }, association);
        const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } };
        if (stream) {
          const frames: string[] = [];
          for await (const packet of f.engine.streamProjected(address, request, context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
          assert.match(frames.at(-1)!, /event: message_stop/);
          assert.match(frames[0]!, new RegExp(model));
        } else {
          const projected = await f.engine.respondProjected(address, request, context);
          const wire = JSON.parse(await projected.finalizeNativeResponse!(structuredClone(projected.publicResult))) as { model: string; content: unknown; usage: Record<string, unknown> };
          assert.equal(wire.model, model);
          assert.deepEqual(wire.content, content);
          assert.equal(wire.usage.fallback_credit, null);
        }
        assert.equal(receipt?.kind, 'provider-managed');
        if (receipt?.kind !== 'provider-managed') assert.fail('expected trusted provider-managed receipt');
        assert.equal(receipt.serving.model, model);
        assert.equal(Object.hasOwn(receipt.serving, 'deploymentId'), false);
        assert.equal(saved.length, turn + 1);
        const lease = saved.at(-1)!;
        assert.equal(lease.target.model, model);
        assert.equal(lease.nativeWitness?.dispatchTarget.model, primaryWireModel);
        assert.equal(lease.target.originDeploymentId, lease.nativeWitness?.dispatchTarget.originDeploymentId);
        assert.equal(lease.nativeWitness?.blocks.length, 2);
        assert.equal(JSON.stringify(lease).includes('fixture-signature'), false);
        messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] });
      }
      assert.deepEqual(f.counts, { factories: 2, keys: 2, fetches: 2 });
      assert.ok(f.bodies.every((body) => body.model === primaryWireModel && body.fallbacks === 'default'));
      assert.ok(f.headers.every((header) => header['anthropic-beta'] === 'server-side-fallback-2026-07-01'));
      const changed = structuredClone(messages);
      changed[0]!.content = 'changed prefix';
      await assert.rejects(f.engine.respond(address, native('default', { messages: changed }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), FidelityError);
      assert.deepEqual(f.counts, { factories: 2, keys: 2, fetches: 2 });
    }
  });
  it('names the provider a provider-managed turn continues on when the next turn pins another, before any provider call', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [{ type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } }, { type: 'text', text: 'answer' }];
    const source = fallbackConfiguration(true);
    const f = harness(source, undefined, undefined, [], model, wireResponse(model, {}, content));
    let receipt: CompiledServingReceipt | undefined;
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    await f.engine.respond(address, native('default'), { ...context, onServingReceipt(value) { receipt = value; } });
    assert.ok(receipt?.kind === 'provider-managed');
    const { deploymentId } = receipt.dispatch;
    const { providerId } = source.deployments.find((deployment) => deployment.deploymentId === deploymentId)!;
    const other = source.deployments.find((deployment) => deployment.providerId !== providerId)!.providerId;
    const pinned = { ...context, requiredServingReceipt: receipt, providerConfinement: [{ source: 'request', providers: [other] }] };
    const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
    const before = { ...f.counts };
    for (const [call, next] of Object.entries({
      respond: () => f.engine.respond(address, native(null), pinned),
      respondProjected: () => f.engine.respondProjected(address, native(null), pinned),
      stream: () => drain(f.engine.stream(address, native(null, { stream: true }), pinned)),
      streamProjected: () => drain(f.engine.streamProjected(address, native(null, { stream: true }), pinned)),
      countTokens: () => f.engine.countTokens(address, native(null), pinned),
    })) {
      await assert.rejects(next, (error: unknown) => {
        assert.ok(error instanceof CompiledProviderNotServedError, `${call}: ${String(error)}`);
        assert.deepEqual([error.reason, error.providers], ['continuation', [providerId]], call);
        return true;
      });
    }
    assert.deepEqual(f.counts, before);
  });
  it('refuses a provider-managed receipt after its Group removes default authority', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [{ type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } }, { type: 'text', text: 'answer' }];
    const first = harness(undefined, undefined, undefined, [], model, wireResponse(model, {}, content));
    let receipt: CompiledServingReceipt | undefined;
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    await first.engine.respond(address, native('default'), { ...context, onServingReceipt(value) { receipt = value; } });
    assert.ok(receipt?.kind === 'provider-managed');
    const source = fallbackConfiguration(true);
    const without = reseal(source, source.deploymentGroups.map((group) => ({ ...group,
      capabilities: group.capabilities.filter((capability) => capability !== 'routing.provider-managed-fallback.default'),
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_DEFAULT_ID) }] })));
    const revoked = harness(without);
    await assert.rejects(revoked.engine.respond(address, native(null), { ...context, requiredServingReceipt: receipt }), (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound');
    // Isolate current policy from the independent stale-authority stamp check.
    const currentStamp = { ...receipt, authority: { ...receipt.authority, configurationRevision: without.revision, configurationContentDigest: without.contentDigest } };
    await assert.rejects(revoked.engine.respond(address, native(null), { ...context, requiredServingReceipt: currentStamp }), (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound');
    assert.deepEqual(revoked.counts, { factories: 0, keys: 0, fetches: 0 });
  });


  it('carries the latest owned proofs through a turn without owned blocks and refuses unproven later blocks', async () => {
    const model = 'claude-provider-selected-fixture';
    const owned = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const text = [{ type: 'text', text: 'answer' }];
    let reply: Record<string, unknown>[] = owned;
    const leases = createInMemoryContinuationLeaseStore();
    const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
    const store: ContinuationLeaseStore = { ...leases, async put(lease) { saved.push(structuredClone(lease)); await leases.put(lease); } };
    const f = harness(undefined, undefined, undefined, [], model, (body) => wireResponse(model, { iterations: null, fallback_credit: null }, reply)(body), store);
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const request = (messages: readonly Record<string, unknown>[]) => decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, messages: structuredClone(messages), fallbacks: 'default' }, association);
    const run = async (messages: readonly Record<string, unknown>[]) => { const projected = await f.engine.respondProjected(address, request(messages), context); await projected.finalizeNativeResponse!(structuredClone(projected.publicResult)); };
    const messages: Record<string, unknown>[] = [{ role: 'user', content: 'hello' }];
    await run(messages);
    messages.push({ role: 'assistant', content: owned }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] });
    reply = text;
    await run(messages);
    messages.push({ role: 'assistant', content: text }, { role: 'user', content: 'next' });
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1]!.nativeWitness?.blocks, saved[0]!.nativeWitness?.blocks);
    assert.ok(saved[1]!.expiresAt >= saved[0]!.expiresAt);
    await run(messages);
    assert.equal(f.counts.fetches, 3);
    const forged = structuredClone(messages);
    forged[3]!.content = [{ type: 'thinking', thinking: 'unproven', signature: 'fixture-unproven' }, ...text];
    await assert.rejects(f.engine.respond(address, request(forged), context), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.equal(f.counts.fetches, 3);
  });
  it('refuses a latest owned turn no lease could hold before hashing or dispatch', async () => {
    const f = harness();
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const history = (count: number) => [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: Array.from({ length: count }, (_, index) => ({ type: 'tool_use', id: `call-${index}`, name: 'lookup', input: {} })) },
      { role: 'user', content: Array.from({ length: count }, (_, index) => ({ type: 'tool_result', tool_use_id: `call-${index}`, content: 'result' })) },
    ];
    for (const stream of [false, true]) {
      const request = native('default', { messages: history(65), ...(stream ? { stream: true } : {}) });
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, request, context)) { /* exhaust */ }
        else await f.engine.respond(address, request, context);
      }, NativeFallbackCustodyCeilingError);
    }
    await assert.rejects(f.engine.respond(address, native('default', { messages: history(64) }), context), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('names the proof bound when a turn is too large to prove, before dispatch', async () => {
    const f = harness();
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    // Only a body cap raised past the proof bound admits this conversation.
    const messages = [
      { role: 'user', content: 'x'.repeat(MAX_BUFFERED_STREAM_BYTES) },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] },
    ];
    for (const stream of [false, true]) {
      const request = native('default', { messages, ...(stream ? { stream: true } : {}) });
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, request, context)) { /* exhaust */ }
        else await f.engine.respond(address, request, context);
      }, (error: unknown) => {
        assert.ok(error instanceof NativeWitnessCapacityError);
        assert.equal(error.phase, 'request');
        assert.equal(compiledRequestRefusalMessage(error), `request cannot be represented by this deployment without losing required state: $.messages; ${NATIVE_WITNESS_TOO_LARGE_REFUSAL}`);
        return true;
      });
    }
    assert.match(NATIVE_WITNESS_TOO_LARGE_REFUSAL, /capped at 12 MB/u);
    assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('reports a single turn too large for fallback custody as the named ceiling, never a raw lease bound', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      ...Array.from({ length: 33 }, (_, index) => ({ type: 'tool_use', id: `call-${index}`, name: 'lookup', input: { query: 'fixture' } })),
    ];
    for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, { iterations: null, fallback_credit: null }, content));
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      await assert.rejects(async () => {
        const request = decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], fallbacks: 'default', ...(stream ? { stream: true } : {}) }, association);
        if (stream) for await (const _packet of f.engine.streamProjected(address, request, context)) { /* exhaust */ }
        else {
          const projected = await f.engine.respondProjected(address, request, context);
          await projected.finalizeNativeResponse!(structuredClone(projected.publicResult));
        }
      }, NativeFallbackCustodyCeilingError);
      assert.equal(f.counts.fetches, 1);
    }
  });
  it('refuses corrupt default serving identities from owned resolution before another factory', async () => {
    const model = 'fixture-provider-selected';
    const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    for (const invalid of [' ', undefined, 7, 'x'.repeat(8193)]) for (const stream of [false, true]) {
      let corrupt = false;
      const backing = createInMemoryContinuationLeaseStore();
      const store: ContinuationLeaseStore = { ...backing, async resolve(lookup) { return (await backing.resolve(lookup)).map((lease) => corrupt ? { ...lease, target: { ...lease.target, model: invalid as string } } : lease); } };
      const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, {}, content), store);
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      await f.engine.respond(address, native('default'), context);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
      corrupt = true;
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native('default', { messages, stream: true }), context)) { /* exhaust */ }
        else await f.engine.respond(address, native('default', { messages }), context);
      }, (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('grants neither fallback mode when the Group omits both selections', async () => {
    const source = fallbackConfiguration(true);
    const without = reseal(source, source.deploymentGroups.map((group) => ({ ...group,
      capabilities: group.capabilities.filter((capability) => !capability.startsWith('routing.provider-managed-fallback.')),
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID && binding.behaviorContractId !== FALLBACK_DEFAULT_ID) }] })));
    for (const fallback of ['default', [{ model: 'fixture-anthropic-fallback-target' }]]) for (const stream of [false, true]) {
      const f = harness(without);
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native(fallback, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* exhaust */ }
        else await f.engine.respond(address, native(fallback), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('refuses unobserved provider-default iteration identities on both ingress paths', async () => {
    const extras = { iterations: [{ type: 'message', model: 'unobserved-fixture', input_tokens: 1, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }] };
    for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, extras));
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native('default', { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* exhaust */ }
        else await f.engine.respond(address, native('default'), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true && !error.message.includes('unobserved-fixture'));
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('keeps ordinary signed and tool history valid for a protected direct credit request', async () => {
    for (const stream of [false, true]) {
      const leases = createInMemoryContinuationLeaseStore();
      const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
      const store: ContinuationLeaseStore = { ...leases, async put(lease) { saved.push(structuredClone(lease)); await leases.put(lease); } };
      const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, {}, content), store);
      const first = await f.engine.respond(address, native(null), { ownerKey: 'owner' });
      assert.equal(first.responses.length, 1);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.nativeWitness, undefined);
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
      const request = native(null, { messages, fallback_credit_token: 'fixture-credit', ...(stream ? { stream: true } : {}) });
      if (stream) for await (const _packet of f.engine.streamProjected(address, request, { ownerKey: 'owner' })) { /* exhaust */ }
      else { const projected = await f.engine.respondProjected(address, request, { ownerKey: 'owner' }); await projected.finalizeNativeResponse!(structuredClone(projected.publicResult)); }
      assert.equal(saved.length, 2);
      assert.equal(saved[1]!.nativeWitness, undefined);
      assert.deepEqual(saved[1]!.target, saved[0]!.target);
      assert.deepEqual(f.counts, { factories: 2, keys: 2, fetches: 2 });
    }
  });
  it('withholds protected default and credit custody on malformed transport tails and typed terminal audit vetoes', async () => {
    const content = [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    for (const mode of ['default', 'credit'] as const) for (const failure of ['tail', 'audit'] as const) {
      let writes = 0;
      const base = createInMemoryContinuationLeaseStore();
      const store: ContinuationLeaseStore = { ...base, async put(lease) { writes += 1; await base.put(lease); } };
      const upstream = wireResponse(primaryWireModel, { fallback_credit: null }, content);
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, (body) => {
        const response = upstream(body);
        if (failure !== 'tail') return response;
        return new Response(new ReadableStream({ async start(controller) {
          controller.enqueue(new TextEncoder().encode(await response.text()));
          controller.enqueue(new TextEncoder().encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n'));
          controller.close();
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }, store);
      const veto = new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'anthropic', model: address.publicModelId, message: 'fixture terminal veto' });
      const controls = mode === 'credit' ? { fallback_credit_token: 'fixture-credit', stream: true } : { stream: true };
      const request = native(mode === 'default' ? 'default' : null, controls);
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, ...(failure === 'audit' ? { beforeNativeContinuationCommit() { throw veto; } } : {}) };
      const frames: string[] = [];
      await assert.rejects(async () => { for await (const packet of f.engine.streamProjected(address, request, context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord)); }, (error: unknown) => failure === 'audit' ? error === veto : error instanceof ProviderError && error.data.invalidResponse === true);
      assert.equal(frames.some((frame) => frame.startsWith('event: message_stop')), false);
      assert.equal(writes, 0);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('rejects overwritten serving iterations that never ran in named or default execution', async () => {
    for (const mode of ['named', 'default'] as const) {
    const upstream = wireResponse(primaryWireModel, { iterations: [] });
    const f = harness(undefined, undefined, undefined, [], primaryWireModel, (body) => new Response(new ReadableStream({ async start(controller) {
      const text = await upstream(body).text();
      const intermediate = { type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 1, iterations: [{ type: 'message', model: mode === 'default' ? 'unobserved-fixture-model' : 'fixture-anthropic-fallback-target', input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }] } };
      controller.enqueue(new TextEncoder().encode(text.replace('event: message_delta', `event: message_delta\ndata: ${JSON.stringify(intermediate)}\n\nevent: message_delta`)));
      controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } }));
    await assert.rejects(async () => { for await (const _packet of f.engine.streamProjected(address, native(mode === 'default' ? 'default' : [{ model: 'fixture-anthropic-fallback-target' }], { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* exhaust */ } }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true && !error.message.includes('unobserved-fixture-model'));
    assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('preserves bounded opaque provider model identities without inventing vendor grammar', async () => {
    for (const model of [`fixture-${'x'.repeat(300)}`, 'fixture-é', 'fixture-😀']) for (const stream of [false, true]) {
      let writes = 0;
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
      const content = [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
      const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, {}, content), store);
      const run = async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native('default', { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* exhaust */ }
        else await f.engine.respond(address, native('default'), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      };
      await run();
      assert.equal(writes, 1);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('accepts direct-credit signed history without delegated witness authority', async () => {
    const f = harness();
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'fixture imported reasoning', signature: 'fixture-imported-signature' }, { type: 'text', text: 'prior answer' }] }, { role: 'user', content: 'next question' }];
    await f.engine.respond(address, native(null, { messages, fallback_credit_token: 'fixture-credit' }), { ownerKey: 'owner' });
    assert.deepEqual(f.bodies[0]?.messages, messages);
    assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('rejects unadmitted and contradictory serving iteration identities without another dispatch', async () => {
    for (const [model, type] of [['unadmitted-model', 'fallback_message'], ['fixture-anthropic-fallback-target', 'fallback_message'], ['fixture-anthropic-fallback-target', 'message']]) for (const stream of [false, true]) {
      const iteration = { type, model, input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const { engine, counts } = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, { iterations: [iteration] }));
      await assert.rejects(async () => {
        if (stream) for await (const _event of engine.stream(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ }
        else await engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true && !error.message.includes('unadmitted-model'));
      assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('rejects primary-attempt usage contradicting marker-free sticky target output on both paths', async () => {
    const counts = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const iterations = [{ type: 'message', model: primaryWireModel, ...counts }, { type: 'fallback_message', model: 'fixture-anthropic-fallback-target', ...counts }];
    for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', { iterations }));
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ }
        else await f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
      const sticky = [{ type: 'message', model: 'fixture-anthropic-fallback-target', ...counts }, { type: 'message', model: null, ...counts }, { type: 'compaction', ...counts }, { type: 'fallback_message', model: 'fixture-anthropic-fallback-target', ...counts }];
      const valid = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', { iterations: sticky }));
      if (stream) for await (const _packet of valid.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ }
      else await valid.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      assert.deepEqual(valid.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('preserves repeated, nullable and non-serving iteration arms without inventing serving authority', async () => {
    const counts = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const iterations = [
      { type: 'message', model: primaryWireModel, ...counts },
      { type: 'message', model: primaryWireModel, ...counts },
      { type: 'message', model: null, ...counts },
      { type: 'compaction', ...counts },
      { type: 'advisor_message', model: 'non-serving-advisor', ...counts },
    ];
    for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, { iterations }));
      if (stream) {
        const events: ModelStreamEvent[] = [];
        for await (const event of f.engine.stream(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) events.push(event);
        const last = events.at(-1)!;
        assert.ok('response' in last.event);
        assert.deepEqual(last.event.response.extensions?.['anthropic.messages']?.usage, { effective: { iterations }, message_start: { iterations }, message_delta: { iterations } });
      } else assert.deepEqual((await f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })).responses[0]?.extensions?.['anthropic.messages']?.usage, { effective: { iterations } });
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('commits checked primary named tool output once through the terminal barrier on both paths', async () => {
    for (const stream of [false, true]) {
      let puts = 0;
      const store: ContinuationLeaseStore = { async put() { puts += 1; }, async resolve() { return []; }, async consume() {} };
      const { engine, counts } = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, {}, [{ type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } }]), store);
      if (stream) for await (const _event of engine.stream(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* exhaust */ }
      else assert.equal((await engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })).responses[0]?.output[0]?.type, 'function_call');
      assert.equal(puts, 1);
      assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('does not repeat native execution after an asynchronous custody write has an uncertain outcome', async () => {
    for (const stream of [false, true]) {
      let writes = 0;
      const failure = new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'anthropic', model: 'fixture-anthropic-fallback-target', message: 'fixture store acknowledgement lost' });
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; await Promise.resolve(); throw failure; } };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }]), store);
      const frames: string[] = [];
      await assert.rejects(async () => {
        if (stream) for await (const packet of f.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
        else await f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error === failure);
      assert.equal(writes, 1);
      assert.equal(frames.some((frame) => frame.includes('event: message_stop')), false);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  // The SDK's Responses stream hands the engine a host projection that shows
  // its caller each typed canonical event. The SDK's own request shape cannot
  // author Anthropic's native fallback list, so these drive that seam with the
  // native Messages decoder.
  describe('a native named fallback behind the SDK stream projection', () => {
    const target = 'fixture-anthropic-fallback-target';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model: target }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const terminal = (event: unknown) => ['response.completed', 'response.incomplete', 'response.failed'].includes((event as { type: string }).type);
    function delegated(store: ContinuationLeaseStore) {
      const source = fallbackConfiguration();
      const f = harness(source, undefined, undefined, [], target, wireResponse(target, {}, content), store);
      const receipts: CompiledServingReceipt[] = [];
      const packets = f.engine.streamProjected(address, native([{ model: target }], { stream: true }), {
        ownerKey: 'owner', exposureScope: { kind: 'unrestricted' },
        onServingReceipt: (receipt) => receipts.push(receipt),
        hostStreamProjection: () => ({ project: (event) => [event.event] }),
      });
      return { ...f, source, receipts, packets };
    }
    function assertDelegatedDispatch(f: ReturnType<typeof delegated>) {
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
      assert.equal(f.bodies[0]!.model, primaryWireModel);
      assert.deepEqual(f.bodies[0]!.fallbacks, [{ model: target }]);
    }

    it('withholds the typed terminal until the witness write lands, then delivers it once', async () => {
      const leases = createInMemoryContinuationLeaseStore();
      const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
      let started!: () => void;
      const writing = new Promise<void>((resolve) => { started = resolve; });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const store: ContinuationLeaseStore = { ...leases, async put(lease) {
        saved.push(structuredClone(lease));
        started();
        await released;
        await leases.put(lease);
      } };
      const f = delegated(store);
      const packets = f.packets[Symbol.asyncIterator]();
      const shown: unknown[] = [];
      let next = packets.next();
      for (;;) {
        const step = await Promise.race([next, writing.then(() => undefined)]);
        if (step === undefined) break;
        if (step.done === true) assert.fail('the stream ended before its witness write');
        shown.push(...step.value.publicEvents);
        next = packets.next();
      }
      let settled = false;
      void next.then(() => { settled = true; }, () => { settled = true; });
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, 'the terminal waits on the pending witness write');
      assert.ok(shown.length > 0);
      assert.equal(shown.some(terminal), false);

      release();
      const last = await next;
      if (last.done === true) assert.fail('the stream ended without its terminal');
      shown.push(...last.value.publicEvents);
      assert.equal((await packets.next()).done, true);
      assert.deepEqual(shown.filter(terminal).map((event) => (event as { type: string }).type), ['response.completed']);

      assertDelegatedDispatch(f);
      assert.equal(f.receipts.length, 1);
      const served = f.source.deploymentGroups.find((group) => group.groupId === catalogueReceipt(f.receipts[0]).serving.groupId)!;
      assert.equal(served.canonicalModelId, fallbackModelId('fixture/fixture-anthropic-fallback-target'));
      assert.equal(saved.length, 1);
      const lease = saved[0]!;
      assert.equal(lease.target.model, target);
      assert.equal(lease.nativeWitness?.dispatchTarget.model, primaryWireModel);
      assert.ok(lease.nativeWitness.blocks.length > 0);
      assert.ok(lease.nativeWitness.blocks.every((block) => block.segmentTarget.model === target));
      assert.deepEqual(lease.keys.filter((key) => key.type === 'tool_call'), [{ type: 'tool_call', callId: 'call' }]);
      assert.equal((await leases.resolve({ ownerKey: lease.ownerKey, publicModelGroup: lease.publicModelGroup, keys: lease.keys })).length, 1);
    });

    it('ends with a failed witness write and no typed terminal, without another dispatch', async () => {
      let writes = 0;
      // Retryable by its kind: the engine must still not dispatch the turn again.
      const failure = new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'anthropic', model: target, message: 'fixture witness write failed' });
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; await Promise.resolve(); throw failure; } };
      const f = delegated(store);
      const shown: unknown[] = [];
      await assert.rejects(async () => {
        for await (const packet of f.packets) shown.push(...packet.publicEvents);
      }, (error: unknown) => error === failure);
      assert.equal(writes, 1);
      assert.equal(shown.some(terminal), false);
      assert.ok(f.receipts.length <= 1);
      assertDelegatedDispatch(f);
    });
  });
  it('rejects an unadmitted serving model before buffered or streamed output', async () => {
    for (const stream of [false, true]) {
      const { engine, counts } = harness(undefined, undefined, undefined, [], 'unadmitted-model');
      const events: ModelStreamEvent[] = [];
      const run = async () => {
        if (stream) for await (const event of engine.stream(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) events.push(event);
        else await engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      };
      await assert.rejects(run, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true && !error.message.includes('unadmitted-model'));
      assert.equal(events.length, 0);
      assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('rejects malformed native billing as sanitized invalidResponse on both actual provider paths', async () => {
    for (const extras of [{ service_tier: 'opaque-unrecognized-tier' }, { cache_creation: { ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: 0 } }]) for (const stream of [false, true]) {
      let writes = 0;
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', extras), store);
      await assert.rejects(async () => {
        if (stream) for await (const _packet of f.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ }
        else await f.engine.respondProjected(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true && !error.message.includes('opaque-unrecognized-tier'));
      assert.equal(writes, 0);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('refuses valid native projection overflow as response fidelity before persistence without retrying', async () => {
    let writes = 0;
    const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
    // Raw typed native content exceeds the existing bounded projection record;
    // the selected model and billing remain small and grammatically valid.
    const content = [{ type: 'text', text: 'x'.repeat(MAX_BUFFERED_STREAM_BYTES + 1) }];
    const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content), store);
    await assert.rejects(f.engine.respondProjected(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'response');
    assert.equal(writes, 0);
    assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('allows only the checked final public view to cross the buffered custody commit boundary', async () => {
    let writes = 0;
    const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
    const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, [{ type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } }]), store);
    const projected = await f.engine.respondProjected(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    const changed = { ...structuredClone(projected.publicResult), responses: projected.publicResult.responses.map((response) => ({ ...response, model: address.publicModelId })) };
    await assert.rejects(projected.finalizeNativeResponse!(changed), (error: unknown) => error instanceof FidelityError && error.phase === 'response');
    assert.equal(writes, 0);
    await projected.finalizeNativeResponse!(structuredClone(projected.publicResult));
    assert.equal(writes, 1);
    await assert.rejects(projected.finalizeNativeResponse!(structuredClone(projected.publicResult)));
    assert.equal(writes, 1);
  });
  it('publishes a checked incomplete native refusal and qualified audit identity without creating owned continuation state', async () => {
    for (const stream of [false, true]) {
      let writes = 0;
      let audited = 0;
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
      const content = [{ type: 'tool_use', id: 'declined-call', name: 'lookup', input: {} }];
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content, 'refusal'), store);
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const }, beforeNativeContinuationCommit(response: CanonicalResponse, receipt: CompiledServingReceipt) {
        assert.equal(response.status, 'incomplete');
        assert.equal(catalogueReceipt(receipt).serving.deploymentId.includes('fixture-anthropic-fallback-target'), true);
        assert.equal(writes, 0);
        audited += 1;
      } };
      if (stream) {
        const frames: string[] = [];
        for await (const packet of f.engine.streamProjected(address, native(undefined, { stream: true }), context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
        assert.match(frames.at(-1)!, /event: message_stop/);
        assert.ok(frames.some((frame) => frame.includes('"stop_reason":"refusal"')));
      } else {
        const projected = await f.engine.respondProjected(address, native(), context);
        const wire = JSON.parse(await projected.finalizeNativeResponse!(structuredClone(projected.publicResult)));
        assert.equal(wire.stop_reason, 'refusal');
        assert.deepEqual(wire.content, content);
      }
      assert.equal(audited, 1);
      assert.equal(writes, 0);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('preserves owned signed and full tool prefixes across original-primary dispatch and reused call IDs', async () => {
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' }, caller: { type: 'direct' }, toolset_name: null },
    ];
    for (const stream of [false, true]) {
      const leases = createInMemoryContinuationLeaseStore();
      const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
      const store: ContinuationLeaseStore = { ...leases, async put(lease) { saved.push(structuredClone(lease)); await leases.put(lease); } };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content), store);
      const messages: Record<string, unknown>[] = [{ role: 'user', content: 'hello' }];
      for (let turn = 0; turn < 3; turn += 1) {
        const request = native(undefined, { messages: structuredClone(messages), ...(stream ? { stream: true } : {}) });
        if (stream) {
          const packets: CompiledProjectedStreamEvent[] = [];
          for await (const packet of f.engine.streamProjected(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) packets.push(packet);
          assert.match(encodePublicStreamRecord(packets.at(-1)?.publicEvents.at(-1)), /event: message_stop/);
        } else {
          const projected = await f.engine.respondProjected(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
          const wire = JSON.parse(await projected.finalizeNativeResponse!(structuredClone(projected.publicResult))) as Record<string, unknown>;
          assert.deepEqual(wire.content, content);
        }
        assert.equal(saved.length, turn + 1);
        const lease = saved.at(-1)!;
        assert.equal(lease.target.model, 'fixture-anthropic-fallback-target');
        assert.equal(lease.nativeWitness?.dispatchTarget.model, primaryWireModel);
        assert.equal(lease.nativeWitness?.blocks.length, 2);
        assert.deepEqual(lease.keys.filter((key) => key.type === 'tool_call'), [{ type: 'tool_call', callId: 'call' }]);
        assert.equal(JSON.stringify(lease).includes('fixture-signature'), false);
        assert.equal(JSON.stringify(lease).includes('fixture reasoning'), false);
        messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] });
      }
      assert.deepEqual(f.counts, { factories: 3, keys: 3, fetches: 3 });
      assert.ok(f.bodies.every((body) => body.model === primaryWireModel));
      assert.ok(f.bodies.every((body) => JSON.stringify(body.fallbacks) === JSON.stringify([{ model: 'fixture-anthropic-fallback-target' }])));
      const tampered = structuredClone(messages);
      tampered[0]!.content = 'changed prefix';
      await assert.rejects(f.engine.respond(address, native(undefined, { messages: tampered }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.deepEqual(f.counts, { factories: 3, keys: 3, fetches: 3 });
    }
  });
  describe('a followup may change its fallback list', () => {
    const named = [{ model: 'fixture-anthropic-fallback-target' }];
    const thinking = { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' };
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    async function send(f: ReturnType<typeof harness>, fallbacks: unknown, stream: boolean, controls: Record<string, unknown> = {}) {
      const request = fallbacks === undefined
        ? decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, ...controls, ...(stream ? { stream: true } : {}) }, association, new Headers())
        : native(fallbacks, { ...controls, ...(stream ? { stream: true } : {}) });
      if (stream) { for await (const _packet of f.engine.streamProjected(address, request, context)) { /* drain */ } return; }
      const projected = await f.engine.respondProjected(address, request, context);
      await projected.finalizeNativeResponse?.(structuredClone(projected.publicResult));
    }
    for (const stream of [false, true]) it(`admits a block a named target served under "default" (${stream ? 'streamed' : 'buffered'})`, async () => {
      const boundary = { type: 'fallback', from: { model: primaryWireModel }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } };
      const content = [boundary, thinking, { type: 'text', text: 'answer' }];
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content));
      await send(f, named, stream);
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'continue' }];
      const forged = structuredClone(messages);
      (forged[1]!.content as Record<string, unknown>[])[1]!.signature = 'fixture-forged-signature';
      await assert.rejects(send(f, 'default', stream, { messages: forged }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.equal(f.counts.fetches, 1);
      await send(f, 'default', stream, { messages });
      assert.equal(f.counts.fetches, 2);
      assert.equal(f.bodies[1]!.fallbacks, 'default');
    });
    for (const stream of [false, true]) it(`admits a block from a "default" turn Anthropic routed straight to another model under a named list without that model (${stream ? 'streamed' : 'buffered'})`, async () => {
      const routed = 'claude-provider-selected-fixture';
      const content = [thinking, { type: 'text', text: 'answer' }];
      const iterations = [{ type: 'fallback_message', model: routed, input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }];
      let calls = 0;
      const f = harness(undefined, undefined, undefined, [], routed, (body) => (++calls === 1 ? wireResponse(routed, { iterations }, content) : wireResponse(primaryWireModel))(body));
      await send(f, 'default', stream);
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'continue' }];
      const forged = structuredClone(messages);
      (forged[1]!.content as Record<string, unknown>[])[0]!.signature = 'fixture-forged-signature';
      await assert.rejects(send(f, named, stream, { messages: forged }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.equal(f.counts.fetches, 1);
      await send(f, named, stream, { messages });
      assert.equal(f.counts.fetches, 2);
      assert.deepEqual(f.bodies[1]!.fallbacks, named);
    });
    for (const [from, model] of [[named, 'fixture-anthropic-fallback-target'], ['default', 'claude-provider-selected-fixture']] as const) for (const stream of [false, true]) {
      it(`refuses a followup without fallbacks after a target tool_use from ${JSON.stringify(from)} before dispatch (${stream ? 'streamed' : 'buffered'})`, async () => {
        const boundary = { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } };
        const content = [boundary, { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } }];
        const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, {}, content));
        await send(f, from, stream);
        const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
        await assert.rejects(send(f, undefined, stream, { messages }), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'router.continuation.affinity_unavailable'));
        assert.equal(f.counts.fetches, 1);
        await send(f, from, stream, { messages });
        assert.equal(f.counts.fetches, 2);
      });
    }
    for (const stream of [false, true]) it(`resumes with a different list after a text-only turn sent without fallbacks (${stream ? 'streamed' : 'buffered'})`, async () => {
      const content = [thinking, { type: 'text', text: 'answer' }];
      let calls = 0;
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, (body) => wireResponse(primaryWireModel, {}, ++calls === 2 ? [{ type: 'text', text: 'plain' }] : content)(body));
      await send(f, named, stream);
      const history = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'continue' }];
      await send(f, undefined, stream, { messages: history });
      assert.equal(f.bodies[1]!.fallbacks, undefined);
      await send(f, 'default', stream, { messages: [...history, { role: 'assistant', content: [{ type: 'text', text: 'plain' }] }, { role: 'user', content: 'more' }] });
      assert.equal(f.counts.fetches, 3);
      assert.equal(f.bodies[2]!.fallbacks, 'default');
    });
  });
  it('keeps custody for a turn cut short at max_tokens', async () => {
    const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'text', text: 'The answer is' }];
    for (const fallbacks of [[{ model: 'fixture-anthropic-fallback-target' }], 'default'] as const) for (const stream of [false, true]) {
      const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, {}, content, 'max_tokens'));
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      if (stream) for await (const _packet of f.engine.streamProjected(address, native(fallbacks, { stream: true }), context)) { /* drain */ }
      else {
        const first = await f.engine.respondProjected(address, native(fallbacks), context);
        await first.finalizeNativeResponse!(structuredClone(first.publicResult));
      }
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'Go on.' }];
      await f.engine.respond(address, native(fallbacks, { messages }), context);
      assert.equal(f.counts.fetches, 2);
      assert.deepEqual((f.bodies[1]!.messages as Record<string, unknown>[])[1]!.content, content);
    }
  });
  it('leaves fallback blocks out of the proof, so a client may keep, move or drop them', async () => {
    const boundary = { type: 'fallback', from: { model: primaryWireModel }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } };
    const thinking = { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' };
    const text = { type: 'text', text: 'answer' };
    for (const fallbacks of [[{ model: 'fixture-anthropic-fallback-target' }], 'default'] as const) for (const echoed of [[boundary, thinking, text], [thinking, text, boundary], [thinking, text]]) {
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, [boundary, thinking, text]));
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      const first = await f.engine.respondProjected(address, native(fallbacks), context);
      await first.finalizeNativeResponse!(structuredClone(first.publicResult));
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: echoed }, { role: 'user', content: 'continue' }];
      await f.engine.respond(address, native(fallbacks, { messages }), context);
      assert.equal(f.counts.fetches, 2, JSON.stringify(echoed.map((block) => block.type)));
      assert.deepEqual((f.bodies[1]!.messages as Record<string, unknown>[])[1]!.content, echoed);
    }
  });
  it('keeps one owner from continuing another owner\'s fallback custody, even through a store that ignores owners', async () => {
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
    for (const ownerBlind of [false, true]) for (const fallbacks of [[{ model: 'fixture-anthropic-fallback-target' }], 'default'] as const) {
      const leases = createInMemoryContinuationLeaseStore();
      const owners = new Set<string>();
      const store: ContinuationLeaseStore = { ...leases, async put(lease) { owners.add(lease.ownerKey); await leases.put(lease); },
        resolve: ownerBlind ? async (lookup) => (await Promise.all([...owners].map((ownerKey) => leases.resolve({ ...lookup, ownerKey })))).flat() : (lookup) => leases.resolve(lookup) };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content), store);
      const first = await f.engine.respondProjected(address, native(fallbacks), { ownerKey: 'owner-a', exposureScope: { kind: 'unrestricted' } });
      await first.finalizeNativeResponse!(structuredClone(first.publicResult));
      await assert.rejects(f.engine.respond(address, native(fallbacks, { messages }), { ownerKey: 'owner-b', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('refuses direct credit over a target-served lease before dispatch', async () => {
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content));
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const first = await f.engine.respondProjected(address, native(), context);
    await first.finalizeNativeResponse!(structuredClone(first.publicResult));
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
    await assert.rejects(f.engine.respond(address, native(null, { messages, fallback_credit_token: 'fixture-credit' }), context),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.feature === 'native continuation lacks current owned exact-prefix authority'));
    assert.equal(f.counts.fetches, 1);
  });
  it('refuses a member that became ready after fallback admission before any route factory', async () => {
    const source = fallbackConfiguration(true);
    const primary = source.deployments.find((deployment) => deployment.upstreamModelId === primaryWireModel)!;
    const group = source.deploymentGroups.find((entry) => entry.clientDialectId === address.clientDialectId && entry.deploymentIds.includes(primary.deploymentId))!;
    const second = { ...primary, deploymentId: 'fixture-second-named-fallback' };
    const widened = reseal(source, source.deploymentGroups.map((entry) => entry === group ? { ...entry, deploymentIds: [...entry.deploymentIds, second.deploymentId] } : entry), [...source.deployments, second]);
    let checks = 0;
    // Not ready for fallback admission; ready once semantically admitted routes are built.
    const f = harness(widened, (identity) => identity.deployment.deploymentId !== second.deploymentId || ++checks > 1, () => {}, [{ deployment: second, reviewed: primary }]);
    await assert.rejects(f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), /outside the admitted member set/);
    assert.deepEqual(f.counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('leaves which named target reads primary-served thinking to the provider, and still refuses a changed block', async () => {
    const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    const f = harness(undefined, undefined, undefined, [], primaryWireModel, wireResponse(primaryWireModel, {}, content));
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const first = await f.engine.respondProjected(address, native(), context);
    await first.finalizeNativeResponse!(structuredClone(first.publicResult));
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
    const forged = structuredClone(messages);
    (forged[1]!.content as Record<string, unknown>[])[0]!.signature = 'fixture-forged-signature';
    await assert.rejects(f.engine.respond(address, native(undefined, { messages: forged }), context), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.equal(f.counts.fetches, 1);
    await f.engine.respond(address, native(undefined, { messages }), context);
    assert.equal(f.counts.fetches, 2);
    assert.equal(f.bodies[1]!.model, primaryWireModel);
    assert.deepEqual(f.bodies[1]!.fallbacks, [{ model: 'fixture-anthropic-fallback-target' }]);
    assert.deepEqual((f.bodies[1]!.messages as Record<string, unknown>[])[1]!.content, content);
  });
  it('keeps a thinking followup on its primary when a router fallback Group could take it to another model', async () => {
    const source = fallbackConfiguration(true);
    const root = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === address.publicModelId)!;
    const primary = source.deployments.find((deployment) => root.deploymentIds.includes(deployment.deploymentId))!;
    const other = { ...primary, deploymentId: 'fixture-other-model-primary', endpointId: 'fixture-other-model-endpoint', upstreamModelId: 'fixture-other-model' };
    const additional = { ...root, groupId: 'fixture-other-model-group', publicModelId: 'fixture/other-model', deploymentIds: [other.deploymentId], routing: { ...root.routing, fallbackRules: [] }, discovery: { listed: false } };
    const { configuration } = declaredFixture({ ...source,
      deploymentGroups: [...source.deploymentGroups.map((group) => group === root ? { ...group, routing: { ...group.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [additional.groupId] }] } } : group), additional], deployments: [...source.deployments, other],
    }, (catalogue) => {
      const endpoint = catalogue.endpoints.find((entry) => entry.upstreamModelId === primaryWireModel)!;
      catalogue.endpoints.push({ ...structuredClone(endpoint), endpointId: 'fixture-other-model-endpoint', upstreamModelId: 'fixture-other-model' });
    });
    const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'text', text: 'answer' }];
    let calls = 0;
    const f = harness(configuration, undefined, undefined, [{ deployment: other, reviewed: primary }], primaryWireModel, (body) => ++calls === 1 ? wireResponse(primaryWireModel, {}, content)(body) : Response.json({ type: 'error', error: { type: 'api_error', message: 'unavailable' } }, { status: 503 }));
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const first = await f.engine.respondProjected(address, native(), context);
    await first.finalizeNativeResponse!(structuredClone(first.publicResult));
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'continue' }];
    await assert.rejects(f.engine.respond(address, native(undefined, { messages }), context), (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'router.continuation.affinity_unavailable'));
    assert.ok(f.counts.fetches >= 2);
    assert.ok(f.bodies.every((body) => body.model === primaryWireModel), JSON.stringify(f.bodies.map((body) => body.model)));
  });
  it('refuses a followup whose latest owned proof was consumed', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    const leases = createInMemoryContinuationLeaseStore();
    const saved: Parameters<ContinuationLeaseStore['put']>[0][] = [];
    const store: ContinuationLeaseStore = { ...leases, async put(lease) { saved.push(structuredClone(lease)); await leases.put(lease); } };
    const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, { iterations: null, fallback_credit: null }, content), store);
    const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
    const first = await f.engine.respondProjected(address, native('default'), context);
    await first.finalizeNativeResponse!(structuredClone(first.publicResult));
    const lease = saved.at(-1)!;
    const thinking = lease.keys.find((key) => key.type === 'provider_handle')!;
    await leases.consume({ ownerKey: lease.ownerKey, publicModelGroup: lease.publicModelGroup, keys: [thinking] });
    assert.equal((await leases.resolve({ ownerKey: lease.ownerKey, publicModelGroup: lease.publicModelGroup, keys: lease.keys.filter((key) => key !== thinking) }))[0]?.nativeWitness?.blocks.length, 1);
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
    await assert.rejects(f.engine.respond(address, native('default', { messages }), context), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.equal(f.counts.fetches, 1);
  });
  it('refuses a default-mode proof whose recorded serving target is not an Anthropic Messages model', async () => {
    const model = 'claude-provider-selected-fixture';
    const content = [
      { type: 'fallback', from: { model: primaryWireModel }, to: { model }, trigger: { type: 'refusal', category: 'general_harms' } },
      { type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'fixture' } },
    ];
    for (const corrupt of [false, true]) {
      const leases = createInMemoryContinuationLeaseStore();
      let armed = false;
      const store: ContinuationLeaseStore = { ...leases, async resolve(lookup) {
        const found = structuredClone(await leases.resolve(lookup));
        return !armed || !corrupt ? found : found.map((lease) => ({ ...lease, nativeWitness: { ...lease.nativeWitness!, blocks: lease.nativeWitness!.blocks.map((block) => ({ ...block, segmentTarget: { ...block.segmentTarget, provider: 'foreign-provider' } })) } }));
      } };
      const f = harness(undefined, undefined, undefined, [], model, wireResponse(model, { iterations: null, fallback_credit: null }, content), store);
      const context = { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } };
      const first = await f.engine.respondProjected(address, native('default'), context);
      await first.finalizeNativeResponse!(structuredClone(first.publicResult));
      armed = true;
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
      const followup = f.engine.respondProjected(address, native('default', { messages }), context);
      if (corrupt) await assert.rejects(followup, (error: unknown) => error instanceof FidelityError && error.phase === 'request');
      else { const projected = await followup; await projected.finalizeNativeResponse!(structuredClone(projected.publicResult)); }
      assert.equal(f.counts.fetches, corrupt ? 1 : 2);
    }
  });
  it('refuses ambiguous or foreign terminal owned proof records before another factory or credential access', async () => {
    const content = [{ type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' }, { type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    for (const corruption of ['ambiguous', 'terminal', 'account', 'authority']) {
      const leases = createInMemoryContinuationLeaseStore();
      let corrupt = false;
      const store: ContinuationLeaseStore = { ...leases, async resolve(lookup) {
        const found = structuredClone(await leases.resolve(lookup));
        if (!corrupt) return found;
        if (corruption === 'ambiguous') return [...found, ...found.map((lease) => ({ ...lease, leaseId: 'second-owned-record' }))];
        return found.map((lease) => corruption === 'terminal'
          ? { ...lease, target: { ...lease.target, providerProfileId: 'foreign-profile' } }
          : { ...lease, nativeWitness: { ...lease.nativeWitness!,
            ...(corruption === 'account' ? { accountDigest: `sha256:${'0'.repeat(64)}` } : {}),
            ...(corruption === 'authority' ? { authorityDigest: `sha256:${'0'.repeat(64)}` } : {}),
          } });
      } };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content), store);
      await f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      corrupt = true;
      const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
      await assert.rejects(f.engine.respond(address, native(undefined, { messages }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.messages');
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 }, corruption);
    }
  });
  it('refuses an abort during the last owned continuation lookup before another factory or credential access', async () => {
    const leases = createInMemoryContinuationLeaseStore();
    const controller = new AbortController();
    let replay = false;
    let resolutions = 0;
    let writes = 0;
    const store: ContinuationLeaseStore = { ...leases, async put(lease) { writes += 1; await leases.put(lease); }, async resolve(lookup) {
      const result = await leases.resolve(lookup);
      if (replay && ++resolutions === 2) controller.abort();
      return result;
    } };
    const content = [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, content), store);
    await f.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    replay = true;
    const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] }];
    await assert.rejects(f.engine.respond(address, native(undefined, { messages }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' }, signal: controller.signal }), (error: unknown) => error === controller.signal.reason);
    assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    assert.equal(writes, 1);
  });
  it('withholds the named terminal and never writes custody on iterator return or trailing invalid native data', async () => {
    const content = [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }];
    for (const trailing of [false, true]) {
      let writes = 0;
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
      const upstream = (body: Record<string, unknown>) => {
        const response = wireResponse('fixture-anthropic-fallback-target', {}, content)(body);
        if (!trailing) return response;
        const reader = response.body!.getReader();
        return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
          for (;;) { const next = await reader.read(); if (next.done) break; controller.enqueue(next.value); }
          controller.enqueue(new TextEncoder().encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"garbage after stop"}}\n\n'));
          controller.close();
        } }), { headers: { 'content-type': 'text/event-stream' } });
      };
      const f = harness(undefined, undefined, undefined, [], 'fixture-anthropic-fallback-target', upstream, store);
      const packets: CompiledProjectedStreamEvent[] = [];
      if (trailing) await assert.rejects(async () => { for await (const packet of f.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) packets.push(packet); }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
      else { const iterator = f.engine.streamProjected(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }); packets.push((await iterator.next()).value!); await iterator.return(); }
      assert.equal(packets.some((packet) => packet.publicEvents.some((frame) => encodePublicStreamRecord(frame).includes('event: message_stop'))), false);
      assert.equal(writes, 0);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('checks an omitted target maximum against the primary maximum actually sent on the wire', async () => {
    const source = fallbackConfiguration(true);
    const narrowed = reseal(source, source.deploymentGroups, source.deployments.map((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target' ? { ...deployment, limits: { ...deployment.limits, maxOutputTokens: 32_768 } } : deployment));
    for (const stream of [false, true]) {
      const rejected = harness(narrowed);
      const request = nativeWithoutMaximum(undefined, stream ? { stream: true } : {});
      const run = async () => { if (stream) { for await (const _event of rejected.engine.stream(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })) { /* drain */ } } else await rejected.engine.respond(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }); };
      await assert.rejects(run, (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].max_tokens');
      assert.deepEqual(rejected.counts, { factories: 0, keys: 0, fetches: 0 });
    }
    const accepted = harness(narrowed);
    const targets = [{ model: 'fixture-anthropic-fallback-target', max_tokens: 32_768 }];
    await accepted.engine.respond(address, nativeWithoutMaximum(targets), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.equal(accepted.bodies[0]?.max_tokens, 128_000);
    assert.deepEqual(accepted.bodies[0]?.fallbacks, targets);
    assert.deepEqual(accepted.counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('checks a target thinking budget against its inherited primary wire maximum rather than its own ceiling', async () => {
    const source = fallbackConfiguration(true);
    const primary = source.deployments.find((deployment) => deployment.upstreamModelId === primaryWireModel)!;
    const target = source.deployments.find((deployment) => deployment.providerApiId === primary.providerApiId && deployment.modelId === fallbackModelId('fixture/fixture-anthropic-manual-budget') && deployment.deploymentId.endsWith('--default'))!;
    // A finite test-owned directed edge exercises the installed manual-thinking
    // target. The catalogue's own target thinks adaptively, so it cannot prove this budget branch.
    const fixture = { ...primary, limits: { ...primary.limits, maxOutputTokens: 16_384 } };
    const otherAccount = { ...target, deploymentId: target.deploymentId.replace(/--default$/, '--other-account'), credentialResolverRef: { ...target.credentialResolverRef, reference: 'FIXTURE_OTHER_ANTHROPIC_KEY' } };
    const modified = { ...source, deployments: [...source.deployments.map((deployment) => deployment === primary ? fixture : deployment), otherAccount] };
    const { configuration, behaviors } = fixtureFallbackDomains(modified, [target.modelId]);
    const bindings = [{ deployment: fixture, reviewed: primary }, { deployment: otherAccount, reviewed: target }];
    const rejected = harness(configuration, () => true, () => {}, bindings, undefined, undefined, undefined, behaviors);
    await assert.rejects(rejected.engine.respond(address, nativeWithoutMaximum([{ model: target.upstreamModelId, thinking: { type: 'enabled', budget_tokens: 20_000 } }]), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].thinking.budget_tokens');
    assert.deepEqual(rejected.counts, { factories: 0, keys: 0, fetches: 0 });
    for (const controls of [{ thinking: { type: 'enabled', budget_tokens: 16_000 } }, { max_tokens: 32_768, thinking: { type: 'enabled', budget_tokens: 20_000 } }]) {
      const accepted = harness(configuration, () => true, () => {}, bindings, undefined, undefined, undefined, behaviors);
      const targets = [{ model: target.upstreamModelId, ...controls }];
      await accepted.engine.respond(address, nativeWithoutMaximum(targets), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      assert.equal(accepted.bodies[0]?.max_tokens, 16_384);
      assert.deepEqual(accepted.bodies[0]?.fallbacks, targets);
      assert.deepEqual(accepted.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('refuses an explicit destination missing from authenticated exposure grants before all factories', async () => {
    const { engine, counts } = harness();
    await assert.rejects(() => engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'models' as const, publicModelIds: [address.publicModelId] } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].model');
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('refuses generation-only explicit fallback controls on nongenerating count before factories', async () => {
    const { engine, counts } = harness();
    await assert.rejects(() => engine.countTokens(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' as const } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks');
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('authorizes an installed renamed exposure only for its exact target binding', async () => {
    const source = fallbackConfiguration(true);
    const target = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === 'fixture/fixture-anthropic-fallback-target');
    assert.ok(target);
    const renamed = reseal(source, source.deploymentGroups.map((group) => group === target ? { ...group, publicModelId: 'operator/qualified-target' } : group));
    const { engine, counts } = harness(renamed);
    await engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'models', publicModelIds: [address.publicModelId, 'operator/qualified-target'] } });
    assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('refuses absent, disabled and ambiguous installed targets without constructing any route', async () => {
    const source = fallbackConfiguration(true);
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target');
    const targetGroup = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.deploymentIds.includes(target!.deploymentId));
    assert.ok(target && targetGroup);
    const disabled = reseal(source, source.deploymentGroups.map((group) => group.clientDialectId === address.clientDialectId && group.deploymentIds.includes(target.deploymentId) ? { ...group, enabled: false, discovery: { listed: false } } : group));
    const duplicate = { ...target, deploymentId: 'duplicate-target-binding' };
    const ambiguous = reseal(source, [...source.deploymentGroups, { ...targetGroup, groupId: 'duplicate-target-group', publicModelId: 'operator/duplicate-target', deploymentIds: [duplicate.deploymentId] }], [...source.deployments, duplicate]);
    for (const [configuration, targets] of [[source, [{ model: 'fixture-unlisted-target' }]], [disabled, [{ model: target.upstreamModelId }]], [ambiguous, [{ model: target.upstreamModelId }]]] as const) {
      const { engine, counts } = harness(configuration);
      await assert.rejects(engine.respond(address, native(targets), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.fallbacks[0].model');
      assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('refuses valid native overrides with unreviewed or incompatible effective capabilities at fixed paths', async () => {
    for (const [override, path, controls] of [
      [{ thinking: { type: 'between_tools' } }, '.thinking.type', {}],
      [{ thinking: { type: 'adaptive', display: 'updates' } }, '.thinking.display', {}],
      [{ thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } } }, '.thinking.block_binding', {}],
      [{ output_config: { task_budget: { type: 'tokens', total: 1024 } } }, '.output_config.task_budget', {}],
      [{ speed: 'fast' }, '.speed', {}],
      [{ max_tokens: 1_000_000 }, '.max_tokens', {}],
      [{ thinking: null }, '.thinking', {}],
      [{ output_config: { effort: 'high' } }, '.output_config', { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }],
    ] as const) {
      const { engine, counts } = harness();
      await assert.rejects(engine.respond(address, native([{ model: 'fixture-anthropic-fallback-target', ...override }], controls), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === `$.fallbacks[0]${path}`);
      assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });

  it('refuses an unavailable target and malformed truthy readiness before dispatch', async () => {
    for (const unavailable of [false, Promise.resolve(false), 'ready']) {
      const { engine, counts } = harness(fallbackConfiguration(), ({ deployment }) => (deployment.upstreamModelId === 'fixture-anthropic-fallback-target' ? unavailable : true) as boolean);
      await assert.rejects(engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.fallbacks[0].model');
      assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('dispatches default fallback with the primary adaptive wire encoding', async () => {
    const { engine, counts, bodies } = harness();
    await engine.respond(address, native('default', { thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.deepEqual(bodies[0]?.thinking, { type: 'adaptive' });
    assert.deepEqual(bodies[0]?.output_config, { effort: 'medium' });
    assert.equal(bodies[0]?.fallbacks, 'default');
    assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
  });
  it('refuses a named or default chain whose primary the caller excludes, before any probe, factory or key', async () => {
    const source = fallbackConfiguration();
    const group = source.deploymentGroups.find((entry) => entry.publicModelId === address.publicModelId && entry.clientDialectId === address.clientDialectId)!;
    const excludedProviders = [...new Set(group.deploymentIds.map((id) => source.deployments.find((deployment) => deployment.deploymentId === id)!.providerId))];
    for (const request of [native(), native('default')]) {
      const probed: string[] = [];
      const { engine, counts } = harness(source, ({ deployment }) => { probed.push(deployment.deploymentId); return true; });
      await assert.rejects(engine.respond(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' }, excludedProviders }),
        CompiledProviderExcludedError);
      assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
      assert.deepEqual(probed, []);
    }
  });

  for (const kind of ['default', 'named'] as const) it(`refuses ${kind} fallback admission using only the primary deployment wire`, async () => {
    const source = fallbackConfiguration(true);
    const primary = source.deployments.find((deployment) => deployment.upstreamModelId === primaryWireModel)!;
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    assert.equal((primary.native as MessagesNativeBlock).messagesWire.disabledThinking, 'refused');
    assert.equal((target.native as MessagesNativeBlock).messagesWire.disabledThinking, 'accepted');
    // Admit the test's control in the behavior domain so only the primary wire refuses it.
    const { configuration, behaviors } = declaredFixture(source, (_catalogue, registry) => {
      const domain = registry.parameterDomains.find((entry) => entry.parameterDomainId === 'domain.anthropic.fixture-anthropic-named-fallback.reasoning-effort.v1')!;
      assert.equal(domain.domain.kind, 'enum');
      if (domain.domain.kind === 'enum') domain.domain.values.push('none');
    });
    const { engine, counts } = harness(configuration, () => true, () => {}, [], undefined, undefined, undefined, behaviors);
    await assert.rejects(
      engine.respond(address, native(kind === 'default' ? 'default' : [{ model: target.upstreamModelId }], { thinking: { type: 'disabled' } }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }),
      (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks'
        && error.issues[0]?.feature === (kind === 'default' ? 'protected native request requires unmodified primary controls' : 'native fallback chain requires an unmodified admitted primary request'),
    );
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });

  it('builds the effective fallback maximum with the primary wire rather than the target wire', async () => {
    const source = fallbackConfiguration(true);
    const group = source.deploymentGroups.find((entry) => entry.publicModelId === address.publicModelId && entry.clientDialectId === address.clientDialectId)!;
    const primary = source.deployments.find((deployment) => group.deploymentIds.includes(deployment.deploymentId))!;
    const fixture = { ...primary, limits: { ...primary.limits, maxOutputTokens: 1024 } };
    const deployments = source.deployments.map((deployment) => deployment === primary ? fixture : deployment.upstreamModelId === 'fixture-anthropic-fallback-target'
      ? { ...deployment, native: { adapterId: 'anthropic.messages' as const, messagesWire: { ...(deployment.native as MessagesNativeBlock).messagesWire, adaptiveThinking: 'absent' as const } } } : deployment);
    const target = deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    assert.equal((primary.native as MessagesNativeBlock).messagesWire.adaptiveThinking, 'accepted');
    assert.equal((target.native as MessagesNativeBlock).messagesWire.adaptiveThinking, 'absent');
    const { configuration } = declaredFixture({ ...source, deployments }, (catalogue) => {
      (catalogue.endpoints.find((entry) => entry.upstreamModelId === 'fixture-anthropic-fallback-target')!.native as MessagesNativeBlock).messagesWire.adaptiveThinking = 'absent';
    });
    const { engine, counts, bodies } = harness(configuration, () => true, () => {}, [{ deployment: fixture, reviewed: primary }]);
    const targets = [{ model: target.upstreamModelId, thinking: { type: 'disabled' } }];
    await engine.respond(address, nativeWithoutMaximum(targets, { thinking: { type: 'adaptive' } }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.equal(bodies[0]?.max_tokens, 1024);
    assert.deepEqual(bodies[0]?.thinking, { type: 'adaptive' });
    assert.deepEqual(bodies[0]?.fallbacks, targets);
    assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
  });

  it('analyzes target-specific native wire refusal before any factory despite otherwise sufficient behavior leaves', async () => {
    const source = fallbackConfiguration(true);
    const deployments: CompiledProviderConfiguration['deployments'] = source.deployments.map((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target' || deployment.upstreamModelId === primaryWireModel
      ? { ...deployment, native: { adapterId: 'anthropic.messages', messagesWire: { ...(deployment.native as MessagesNativeBlock).messagesWire, disabledThinking: deployment.upstreamModelId === primaryWireModel ? 'accepted' : 'refused' } } } : deployment);
    const { configuration: narrowed } = declaredFixture({ ...source, deployments }, (catalogue) => {
      for (const endpoint of catalogue.endpoints) if (endpoint.upstreamModelId === 'fixture-anthropic-fallback-target' || endpoint.upstreamModelId === primaryWireModel) {
        (endpoint.native as MessagesNativeBlock).messagesWire.disabledThinking = endpoint.upstreamModelId === primaryWireModel ? 'accepted' : 'refused';
      }
    });
    assert.equal((narrowed.deployments.find((deployment) => deployment.upstreamModelId === primaryWireModel)!.native as MessagesNativeBlock).messagesWire.disabledThinking, 'accepted');
    assert.equal((narrowed.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!.native as MessagesNativeBlock).messagesWire.disabledThinking, 'refused');
    const { engine, counts } = harness(narrowed);
    await assert.rejects(engine.respond(address, native([{ model: 'fixture-anthropic-fallback-target', thinking: { type: 'disabled' } }]), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.fallbacks[0].thinking');
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });

  it('rejects an unqualified eager member or reachable Group before constructing a route', () => {
    const source = fallbackConfiguration(true);
    const root = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === address.publicModelId)!;
    const primary = source.deployments.find((deployment) => root.deploymentIds.includes(deployment.deploymentId))!;
    const other = { ...primary, deploymentId: 'fixture-unqualified-primary', operations: primary.operations.map((operation) => ({ ...operation,
      effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID) })) };
    const additional = { ...root, groupId: 'fixture-unqualified-group', publicModelId: 'fixture/unqualified', deploymentIds: [other.deploymentId], discovery: { listed: false },
      capabilities: root.capabilities.filter((capability) => capability !== 'routing.provider-managed-fallback.named'),
      operations: [{ ...singleWireOperation(root), effectiveBehaviorBindings: singleWireOperation(root).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID) }] };
    // A member without the named fallback may join: the Group keeps it, and
    // a request delegating it skips that member.
    assert.doesNotThrow(() => reseal(source, source.deploymentGroups.map((group) => group === root ? { ...group, deploymentIds: [...group.deploymentIds, other.deploymentId] } : group), [...source.deployments, other]));
    assert.throws(() => reseal(source, [...source.deploymentGroups.map((group) => group === root ? { ...group, routing: { ...group.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [additional.groupId] }] } } : group), additional], [...source.deployments, other]), /continuation-incompatible fallback/);
  });

  function candidateConfiguration(models: readonly string[] = ['fixture/fixture-anthropic-fallback-target', address.publicModelId]): CompiledProviderConfiguration {
    const { revision: _revision, contentDigest: _digest, ...tenant } = testArtifact('tenant.v1.json') as TenantConfiguration;
    const strategy = (testArtifact('model-group-strategy-registry.v1.json') as { strategies: { id: string }[] }).strategies.find((entry) => entry.id === 'model-group.ordered.v1')!;
    const source = compileProviderConfiguration({
      catalogue: testArtifact('catalogue.v1.json') as never,
      tenantConfiguration: TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', { ...tenant, modelGroups: [{ modelGroupId: 'fixture-named-candidates', publicModelId: 'fixture/named-candidates', enabled: true, discovery: { listed: false }, strategyRef: { modelGroupStrategyId: strategy.id, modelGroupStrategyVersion: '2.0.0' }, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'], models: models.map((publicModelId) => ({ modelId: fallbackModelId(publicModelId), deploymentGroups: [{ clientDialectId: address.clientDialectId, groupId: selectGroup(testCatalogue(), traits.publicAddress(publicModelId), traits.onClientDialect(address.clientDialectId)).group.groupId }] })) }] })),
      adapterRegistry: testArtifact('adapter-registry.v1.json'), behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'), projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'), routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'), modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'), modelMetadata: testArtifact('model-metadata.v1.json'),
    });
    return selectCompiledFixture(source, {
      groupIds: fallbackConfiguration().deploymentGroups.map((group) => group.groupId),
      modelGroupIds: ['fixture-named-candidates'],
    });
  }
  it('never retries a typed local terminal veto across otherwise admitted named ModelGroup candidates', async () => {
    const source = candidateConfiguration([address.publicModelId, 'fixture/fixture-anthropic-manual-budget']);
    // A second test-owned eligible primary isolates local finalization from
    // provider failure routing; the catalogue does not grant this manual-budget edge.
    const named = singleWireOperation(source.deploymentGroups.find((group) => group.groupId === FALLBACK_GROUP_ID)!).effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!;
    const fixtures = source.deployments.filter((deployment) => deployment.modelId === fallbackModelId('fixture/fixture-anthropic-manual-budget')).map((reviewed) => ({ reviewed,
      deployment: { ...reviewed, operations: reviewed.operations.map((operation) => ({ ...operation,
        effectiveBehaviorBindings: [...operation.effectiveBehaviorBindings, named].sort((a, b) => a.behaviorContractId.localeCompare(b.behaviorContractId)) })) } }));
    const withSharedCapability = { ...source, modelGroups: source.modelGroups!.map((group) => ({ ...group,
      clientDialects: group.clientDialects.map((dialect) => ({ ...dialect, capabilities: [...dialect.capabilities, 'routing.provider-managed-fallback.named'].sort() })) })) };
    const fixtureGroups = source.deploymentGroups.map((group) => group.clientDialectId === address.clientDialectId && group.canonicalModelId === fallbackModelId('fixture/fixture-anthropic-manual-budget')
      ? { ...group, capabilities: [...group.capabilities, 'routing.provider-managed-fallback.named'].sort(), operations: [{ ...singleWireOperation(group),
          effectiveBehaviorBindings: [...singleWireOperation(group).effectiveBehaviorBindings, named].sort((a, b) => a.behaviorContractId.localeCompare(b.behaviorContractId)) }] } : group);
    const fixtureDeployments = source.deployments.map((deployment) => fixtures.find((fixture) => fixture.reviewed === deployment)?.deployment ?? deployment);
    const { configuration } = declaredFixture({ ...withSharedCapability, deploymentGroups: fixtureGroups, deployments: fixtureDeployments }, (catalogue) => {
      const endpoint = catalogue.endpoints.find((entry) => entry.upstreamModelId === 'fixture-anthropic-manual-budget')!;
      for (const route of endpoint.routes) route.behaviorBindings.push(structuredClone(named));
    });
    const groupAddress = { ...address, publicModelId: 'fixture/named-candidates' };
    for (const veto of [new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'anthropic', model: 'fixture-anthropic-fallback-target', message: 'fixture local network veto' }), new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'anthropic', model: 'fixture-anthropic-fallback-target', message: 'fixture local provider-shaped veto' })]) {
      let writes = 0;
      let hooks = 0;
      const store: ContinuationLeaseStore = { async resolve() { return []; }, async consume() {}, async put() { writes += 1; } };
      const f = harness(configuration, undefined, undefined, fixtures, 'fixture-anthropic-fallback-target', wireResponse('fixture-anthropic-fallback-target', {}, [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }]), store);
      await assert.rejects(f.engine.respond(groupAddress, native(undefined, { model: groupAddress.publicModelId }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' }, onModelGroupAdmission(outcomes) { assert.equal(outcomes.filter((outcome) => outcome.admitted).length, 2); }, beforeNativeContinuationCommit() { hooks += 1; throw veto; } }), (error: unknown) => error === veto);
      assert.equal(hooks, 1);
      assert.equal(writes, 0);
      assert.deepEqual(f.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });
  it('retains request permission denial when every ModelGroup candidate lacks destination grants', async () => {
    const { engine, counts } = harness(candidateConfiguration());
    const groupAddress = { ...address, publicModelId: 'fixture/named-candidates' };
    await assert.rejects(engine.respond(groupAddress, native(undefined, { model: groupAddress.publicModelId }), { ownerKey: 'owner', exposureScope: { kind: 'models', publicModelIds: [groupAddress.publicModelId] } }), CompiledTargetPermissionError);
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });
  it('snapshots authenticated nested grants before trusted callbacks on buffered and streamed execution', async () => {
    for (const stream of [false, true]) for (const initiallyPermitted of [false, true]) {
      const grants = initiallyPermitted ? [address.publicModelId, 'fixture/fixture-anthropic-fallback-target'] : [address.publicModelId];
      const { engine, counts } = harness(fallbackConfiguration(), () => true, () => { grants.splice(0, grants.length, ...(initiallyPermitted ? [] : [address.publicModelId, 'fixture/fixture-anthropic-fallback-target'])); });
      const context = { ownerKey: 'owner', exposureScope: { kind: 'models' as const, publicModelIds: grants } };
      const run = async () => {
        if (stream) { for await (const _event of engine.streamProjected(address, native(undefined, { stream }), context)) { /* drain */ } }
        else await engine.respondProjected(address, native(), context);
      };
      if (initiallyPermitted) { await run(); assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 }); }
      else { await assert.rejects(run, CompiledTargetPermissionError); assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 }); }
    }
  });
  it('refuses a streamed ungranted chain before any provider and preserves ordinary count', async () => {
    const { engine, counts } = harness();
    await assert.rejects(async () => { for await (const _event of engine.stream(address, native(undefined, { stream: true }), { ownerKey: 'owner', exposureScope: { kind: 'models', publicModelIds: [address.publicModelId] } })) { /* drain */ } }, CompiledTargetPermissionError);
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
    assert.equal((await engine.countTokens(address, native(null), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } })).inputTokens, 1);
    assert.deepEqual(counts, { factories: 1, keys: 1, fetches: 1 });
  });

  it('refuses a target naming the primary itself before any factory, and a target named twice at decode', async () => {
    const source = fallbackConfiguration(true);
    const primary = source.deployments.find((deployment) => deployment.upstreamModelId === primaryWireModel)!;
    // The primary is admitted as a target too, so only target uniqueness can refuse it.
    const { configuration, behaviors } = fixtureFallbackDomains(source, [primary.modelId, fallbackModelId('fixture/fixture-anthropic-fallback-target')]);
    const { engine, counts } = harness(configuration, () => true, () => {}, undefined, undefined, undefined, undefined, behaviors);
    await assert.rejects(engine.respond(address, native([{ model: primaryWireModel }]), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }),
      (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].model');
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
    assert.throws(() => native([{ model: 'fixture-anthropic-fallback-target' }, { model: 'fixture-anthropic-fallback-target' }]), /\$\.fallbacks\[1\]\.model: duplicate model identifier/u);
  });
  it('isolates exact account, credential and origin namespaces before target uniqueness', async () => {
    const source = fallbackConfiguration(true);
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    const group = source.deploymentGroups.find((entry) => entry.clientDialectId === address.clientDialectId && entry.deploymentIds.includes(target.deploymentId))!;
    for (const change of [
      { providerTenantId: 'fixture-other-account' },
      { credentialResolverRef: { ...target.credentialResolverRef, reference: 'FIXTURE_OTHER_ANTHROPIC_KEY' } },
      { providerApiOrigin: 'https://fixture-anthropic.invalid' },
    ]) {
      const alternate = { ...target, ...change, deploymentId: 'fixture-other-target' };
      const additional = { ...group, groupId: 'fixture-other-target-group', publicModelId: 'fixture/other-target', deploymentIds: [alternate.deploymentId], discovery: { listed: false } };
      const isolated = reseal(source, [...source.deploymentGroups, additional], [...source.deployments, alternate]);
      const admitted = harness(isolated, () => true, () => {}, [{ deployment: alternate, reviewed: target }]);
      await admitted.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      assert.deepEqual(admitted.counts, { factories: 1, keys: 1, fetches: 1 }, 'unrelated same-name account does not create target ambiguity');
      const replaced = reseal(source, source.deploymentGroups, source.deployments.map((entry) => entry === target ? { ...alternate, deploymentId: target.deploymentId } : entry));
      const rejected = harness(replaced, () => true, () => {}, [{ deployment: { ...alternate, deploymentId: target.deploymentId }, reviewed: target }]);
      await assert.rejects(rejected.engine.respond(address, native(), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), FidelityError);
      assert.deepEqual(rejected.counts, { factories: 0, keys: 0, fetches: 0 });
    }
  });
  it('does not infer signed-history custody from eligibility or caller-authored fallback markers', async () => {
    const { engine, counts } = harness();
    const request = native(undefined, { messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'private thought', signature: 'fixture-unowned-signature' }, { type: 'text', text: 'answer' }] }, { role: 'user', content: 'continue' }] });
    await assert.rejects(engine.respond(address, request, { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.deepEqual(counts, { factories: 0, keys: 0, fetches: 0 });
  });

  it('refuses opaque inherited native context edits before factory creation and preserves an empty edit set', async () => {
    const rejected = harness();
    await assert.rejects(rejected.engine.respond(address, native(undefined, { context_management: { edits: [{ type: 'fixture_unknown_context_edit', nested: { opaque: true } }] } }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].context_management');
    assert.deepEqual(rejected.counts, { factories: 0, keys: 0, fetches: 0 });
    const accepted = harness();
    await accepted.engine.respond(address, native(undefined, { context_management: { edits: [] }, tools: [{ name: 'lookup', input_schema: { type: 'object' } }] }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.deepEqual(accepted.bodies[0]!.context_management, { edits: [] });
    assert.deepEqual(accepted.bodies[0]!.tools, [{ name: 'lookup', input_schema: { type: 'object' } }]);
    assert.deepEqual(accepted.counts, { factories: 1, keys: 1, fetches: 1 });
  });

  it('refuses raw inherited caching without target analysis while ordinary native caching remains exact', async () => {
    const controls = { tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { cache_control: { type: 'string' } } }, cache_control: { type: 'ephemeral', ttl: '1h' } }] };
    const refused = harness();
    await assert.rejects(refused.engine.respond(address, native(undefined, controls), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].cache_control');
    assert.deepEqual(refused.counts, { factories: 0, keys: 0, fetches: 0 });
    const ordinary = harness();
    await ordinary.engine.respond(address, native(null, controls), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.deepEqual(ordinary.bodies[0]!.tools, controls.tools);
    assert.deepEqual(ordinary.counts, { factories: 1, keys: 1, fetches: 1 });
    const schemaData = harness();
    const tool = { name: 'lookup', input_schema: { type: 'object', properties: { cache_control: { type: 'string' } } } };
    await schemaData.engine.respond(address, native(undefined, { tools: [tool], context_management: null }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
    assert.deepEqual(schemaData.bodies[0]!.tools, [tool]);
    assert.equal(schemaData.bodies[0]!.context_management, null);
    assert.deepEqual(schemaData.counts, { factories: 1, keys: 1, fetches: 1 });
  });

  it('refuses a partial inherited thinking override while preserving complete and unchanged native controls', async () => {
    const thinking = { type: 'adaptive', display: 'summarized' };
    const refused = harness();
    await assert.rejects(refused.engine.respond(address, native([{ model: 'fixture-anthropic-fallback-target', thinking: { type: 'adaptive' } }], { thinking }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } }), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].thinking');
    assert.deepEqual(refused.counts, { factories: 0, keys: 0, fetches: 0 });
    for (const target of [{ model: 'fixture-anthropic-fallback-target', thinking: { type: 'adaptive', display: 'omitted' } }, { model: 'fixture-anthropic-fallback-target' }]) {
      const admitted = harness();
      await admitted.engine.respond(address, native([target], { thinking }), { ownerKey: 'owner', exposureScope: { kind: 'unrestricted' } });
      assert.deepEqual(admitted.bodies[0]!.thinking, thinking);
      assert.deepEqual(admitted.bodies[0]!.fallbacks, [target]);
      assert.deepEqual(admitted.counts, { factories: 1, keys: 1, fetches: 1 });
    }
  });

});

function compileProviderConfiguration(input: Parameters<typeof compileFixture>[0]) {
  return compileFixture({ ...input, behaviorContractRegistry: declareFixtureUpstreams(
    CatalogueArtifactSchema.parse(input.catalogue), BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry)),
  });
}

describe('unleased tool result guards', () => {
  function plainToolEngine(store: ContinuationLeaseStore, counter: { invocations: number }, onInvoke?: () => void) {
    const source = compiled(true, undefined, true);
    const callerTool = { type: 'function_call' as const, id: 'call-item', assistantMessageId: 'assistant', callId: 'caller-tool', callIdSource: 'provider' as const, name: 'lookup', arguments: '{}' };
    const setup = options(source, () => defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      async chat(): Promise<ChatResponse> { throw new Error('unexpected legacy entry'); },
      async invoke(request: CanonicalResponseRequest) {
        counter.invocations += 1;
        onInvoke?.();
        const value = response(request.model);
        if (typeof request.input === 'string') return { responses: [{ ...value, output: [callerTool], termination: { reason: 'tool_calls' as const } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
        return { responses: [value], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
      async *streamEvents(request: CanonicalResponseRequest) {
        counter.invocations += 1;
        const value = { ...response(request.model), id: 'resp_plain' };
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created' as const, sequenceNumber: 0, responseId: value.id, response: { ...value, status: 'in_progress' as const, completedAt: null, output: [] } } };
        yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed' as const, sequenceNumber: 1, responseId: value.id, response: value } };
        onInvoke?.();
      },
    }), adapterRegistry(undefined, true));
    const history: CanonicalResponseRequest['input'] = [callerTool, { type: 'function_call_output', callId: 'caller-tool', output: 'caller result' }];
    return { engine: new CompiledGroupEngine(source, setup, { ...enginePorts(), continuationStore: store }), history };
  }

  it('refuses a zero-lease tool result that carries a serving receipt on a direct Group', async () => {
    const counter = { invocations: 0 };
    const first = plainToolEngine(createInMemoryContinuationLeaseStore(), counter);
    let receipt: CompiledServingReceipt | undefined;
    await first.engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } });
    assert.ok(receipt);
    const lost = plainToolEngine(createInMemoryContinuationLeaseStore(), counter);
    let served = 0;
    await assert.rejects(lost.engine.respond(ADDRESS, { ...REQUEST, input: lost.history }, { ...executionContext(), requiredServingReceipt: receipt, onUnleasedToolCallsServed() { served += 1; } }));
    assert.equal(counter.invocations, 1);
    assert.equal(served, 0);
  });

  it('counts fallback Group deployments when caller-held reasoning state needs one credential', async () => {
    const base = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
    assert.equal(base.deploymentGroups.find((group) => group.groupId === 'openai-fixture-openai-chat-none-tools-responses')?.deploymentIds.length, 1, 'the primary Group alone reaches one deployment');
    let fetches = 0;
    const engine = new CompiledGroupEngine(withSecondAccountFallback(base, 'openai-fixture-openai-chat-none-tools-responses'), reviewedOptions(), { ...enginePorts(), fetchImpl: async () => { fetches += 1; throw new Error('unexpected provider entry'); } });
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'fixture/fixture-openai-chat-none-tools' };
    await assert.rejects(engine.respond(address, { model: address.publicModelId, input: [
      { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], encryptedContent: 'client-held' },
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'caller', output: 'result' },
    ] }, executionContext()), (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'continuation-state-unavailable');
    assert.equal(fetches, 0);
  });

  describe('caller-held Gemini thought signatures after the lease store is lost', () => {
    const address = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: 'aa/google' } as const;
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];

    async function lostStateFollowUp(source: CompiledProviderConfiguration, fidelity?: 'strict' | 'best_effort', signedThought = false) {
      const bodies: string[] = [];
      const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json(bodies.length === 1
          ? { responseId: 'tool-turn', modelVersion: 'fixture-google-custom-tools', candidates: [{ index: 0, content: { role: 'model', parts: [
            ...(signedThought ? [{ text: 'Planning.', thought: true, thoughtSignature: 'thought-signature==' }] : []),
            { functionCall: { id: 'native-call', name: 'lookup', args: {} }, thoughtSignature: 'tool-signature==' },
          ] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }
          : { responseId: 'answer-turn', modelVersion: 'fixture-google-custom-tools', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } });
      };
      const fresh = () => new CompiledGroupEngine(source, reviewedOptions(), { ...enginePorts(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl });
      const first = await fresh().respond(address, { model: address.publicModelId, input: 'Use lookup', tools }, executionContext());
      const output = first.responses[0]!.output;
      const call = output.find((item) => item.type === 'function_call');
      assert.ok(call?.type === 'function_call');
      assert.ok(call.providerState?.some((state) => state.type === 'google.thought_signature'), 'the caller holds the thought signature');
      let served = 0;
      const request: CanonicalResponseRequest = { model: address.publicModelId, tools, ...(fidelity === undefined ? {} : { fidelity }), input: [
        { type: 'message', role: 'user', content: 'Use lookup' }, ...output as readonly InputItem[],
        { type: 'function_call_output', callId: call.callId, output: 'result' },
      ] };
      const settled = await fresh().respond(address, request, { ...executionContext(), onUnleasedToolCallsServed() { served += 1; } })
        .then((result) => ({ result }), (error: unknown) => ({ error }));
      return { ...settled, followUpFetches: bodies.length - 1, followUpBody: bodies[1], served };
    }

    it('serves the catalogue Group, whose one deployment holds the credential, with one provider call', async () => {
      const source = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
      assert.equal(source.deploymentGroups.find((group) => group.groupId === 'aa-google-responses')!.deploymentIds.length, 1);
      const outcome = await lostStateFollowUp(source);
      assert.ok('result' in outcome, String((outcome as { error?: unknown }).error));
      assert.equal(outcome.followUpFetches, 1);
      assert.equal(outcome.served, 1);
      assert.match(outcome.followUpBody!, /tool-signature==/, 'the caller-held signature reaches Google unchanged');
    });

    it('refuses before dispatch when a reachable deployment uses another ProviderTenant', async () => {
      const outcome = await lostStateFollowUp(withSecondAccountFallback(validateCompiledProviderConfiguration(testArtifact('compiled.v1.json')), 'aa-google-responses'));
      assert.ok('error' in outcome && outcome.error instanceof CompiledGroupError && outcome.error.publicReason === 'continuation-state-unavailable', String((outcome as { error?: unknown }).error));
      assert.equal(outcome.followUpFetches, 0);
      assert.equal(outcome.served, 0);
    });

    for (const [difference, vary] of [
      ['credential reference', (original: CompiledDeploymentEntry) => ({ credentialResolverRef: { ...original.credentialResolverRef, reference: `${original.credentialResolverRef.reference}_SECOND` } })],
      ['provider API origin', () => ({ providerApiOrigin: 'https://second-origin.example.test' })],
    ] as const) it(`refuses before dispatch when a reachable deployment differs only by its ${difference}`, async () => {
      const outcome = await lostStateFollowUp(withFallbackCopy(validateCompiledProviderConfiguration(testArtifact('compiled.v1.json')), 'aa-google-responses', vary));
      assert.ok('error' in outcome && outcome.error instanceof CompiledGroupError && outcome.error.publicReason === 'continuation-state-unavailable', String((outcome as { error?: unknown }).error));
      assert.equal(outcome.followUpFetches, 0);
      assert.equal(outcome.served, 0);
    });

  });

  describe('Google replay Groups with a lease missing beside the stored or leased state', () => {
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];
    const googleAddress = (publicModelId: string) => ({ tenantId: 'production', clientDialectId: 'openai.responses', publicModelId });
    // Every Responses Group the catalogue serves on Google generate-content, aliases included.
    const GOOGLE_RESPONSES_MODELS = (() => {
      const { compiled } = testCatalogue();
      const providerApiOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerApiId]));
      return compiled.deploymentGroups.filter((group) => group.clientDialectId === 'openai.responses'
        && group.deploymentIds.some((id) => providerApiOf.get(id) === 'google-generate-content')).map((group) => group.publicModelId);
    })();
    const toolTurn = { candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'native-call', name: 'lookup', args: {} }, thoughtSignature: 'dG9vbC1zaWduYXR1cmU=' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    const answerTurn = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } };

    function googleHarness(publicModelId: string, secondAccountFallback?: string) {
      const { source: reviewed } = reviewedConfiguration();
      const source = secondAccountFallback === undefined ? reviewed : withSecondAccountFallback(reviewed, secondAccountFallback);
      const bodies: Record<string, unknown>[] = [];
      const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const value = { responseId: `turn-${bodies.length}`, modelVersion: publicModelId, ...(bodies.length === 1 ? toolTurn : answerTurn) };
        return String(input).includes(':streamGenerateContent')
          ? new Response(`data: ${JSON.stringify(value)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
          : Response.json(value);
      };
      const engine = (store: ContinuationLeaseStore) => new CompiledGroupEngine(source, reviewedOptions(), { ...enginePorts(), continuationStore: store, fetchImpl });
      return { bodies, engine, address: googleAddress(publicModelId) };
    }

    async function settle(engine: CompiledGroupEngine, address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext, stream: boolean) {
      try {
        if (stream) { for await (const _packet of engine.streamProjected(address, request, context)) { /* drain */ } }
        else await engine.respond(address, request, context);
        return undefined;
      } catch (error) { return error; }
    }

    async function firstTurn(harness: ReturnType<typeof googleHarness>, store: ContinuationLeaseStore) {
      let receipt: CompiledServingReceipt | undefined;
      const first = await harness.engine(store).respond(harness.address, { model: harness.address.publicModelId, input: 'Use lookup', tools }, { ...executionContext(), onServingReceipt(value: CompiledServingReceipt) { receipt = value; } });
      const output = first.responses[0]!.output as readonly InputItem[];
      const call = output.find((item) => item.type === 'function_call');
      assert.ok(call?.type === 'function_call' && receipt !== undefined && receipt.kind === undefined);
      return { output, call, receipt };
    }

    const restoredUnder = (body: Record<string, unknown> | undefined) => {
      const contents = body?.contents as readonly { role: string; parts: readonly Record<string, unknown>[] }[];
      return contents.find((content) => content.role === 'model')!.parts.filter((part) => part.functionCall !== undefined);
    };

    for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) {
      it(`serves a stored-response follow-up whose tool-call lease expired, pinned to the receipt's deployment (${stream ? 'streamed' : 'buffered'}, ${fidelity})`, async () => {
        assert.ok(GOOGLE_RESPONSES_MODELS.length > 1);
        for (const publicModelId of GOOGLE_RESPONSES_MODELS) {
          const harness = googleHarness(publicModelId);
          const { output, call, receipt } = await firstTurn(harness, createInMemoryContinuationLeaseStore());
          const group = reviewedConfiguration().groupsById.get(receipt.serving.groupId)!;
          for (const deploymentId of group.deploymentIds) {
            const pinned = { ...receipt, serving: { ...receipt.serving, deploymentId } };
            const before = harness.bodies.length;
            let served = 0;
            let servedBy: string | undefined;
            const error = await settle(harness.engine(createInMemoryContinuationLeaseStore()), harness.address, { model: publicModelId, tools, fidelity, input: [
              { type: 'message', role: 'user', content: 'Use lookup' }, ...output, { type: 'function_call_output', callId: call.callId, output: 'result' },
            ] }, { ...executionContext(), requiredServingReceipt: pinned, onUnleasedToolCallsServed() { served += 1; }, onServingReceipt(value: CompiledServingReceipt) { servedBy = value.kind === undefined ? value.serving.deploymentId : undefined; } }, stream);
            assert.equal(error, undefined, `${publicModelId}: ${String(error)}`);
            assert.equal(harness.bodies.length - before, 1, publicModelId);
            assert.equal(servedBy, deploymentId, publicModelId);
            assert.equal(served, 1, publicModelId);
            assert.deepEqual(restoredUnder(harness.bodies.at(-1)).map((part) => part.thoughtSignature), ['dG9vbC1zaWduYXR1cmU='], publicModelId);
          }
        }
      });
    }

    it('counts only the receipt\'s credential when a fallback Group reaches another', async () => {
      const harness = googleHarness('aa/google', 'aa-google-responses');
      const { output, call, receipt } = await firstTurn(harness, createInMemoryContinuationLeaseStore());
      const request: CanonicalResponseRequest = { model: 'aa/google', tools, input: [
        { type: 'message', role: 'user', content: 'Use lookup' }, ...output, { type: 'function_call_output', callId: call.callId, output: 'result' },
      ] };
      const refused = await settle(harness.engine(createInMemoryContinuationLeaseStore()), harness.address, request, executionContext(), false);
      assert.ok(refused instanceof CompiledGroupError && refused.publicReason === 'continuation-state-unavailable', String(refused));
      assert.equal(harness.bodies.length, 1, 'without a receipt the second credential is reachable');
      const error = await settle(harness.engine(createInMemoryContinuationLeaseStore()), harness.address, request, { ...executionContext(), requiredServingReceipt: receipt }, false);
      assert.equal(error, undefined, String(error));
      assert.equal(harness.bodies.length, 2);
    });

    for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) for (const added of ['none', 'signed', 'unsigned'] as const) {
      const served = added === 'none' || fidelity === 'best_effort';
      it(`${served ? 'serves' : 'refuses'} a leased tool call ${added === 'none' ? 'alone' : `with a ${added} call the client added to its turn`} (${stream ? 'streamed' : 'buffered'}, ${fidelity})`, async () => {
        for (const publicModelId of ['aa/google', 'fixture/fixture-google-thinking-budget']) {
          const harness = googleHarness(publicModelId);
          const store = createInMemoryContinuationLeaseStore();
          const { output, call, receipt } = await firstTurn(harness, store);
          const extra: InputItem[] = added === 'none' ? [] : [{ type: 'function_call', assistantMessageId: call.assistantMessageId, callId: 'client-added', callIdSource: 'provider', name: 'lookup', arguments: '{}',
            ...(added === 'signed' ? { providerState: [{ type: 'google.thought_signature' as const, signature: 'Y2xpZW50LXNpZ25hdHVyZQ==', encoding: 'base64' as const }] } : {}) }];
          let servedBy: string | undefined;
          const error = await settle(harness.engine(store), harness.address, { model: publicModelId, tools, fidelity, input: [
            { type: 'message', role: 'user', content: 'Use lookup' }, ...output, ...extra,
            { type: 'function_call_output', callId: call.callId, output: 'result' },
            ...(added === 'none' ? [] : [{ type: 'function_call_output' as const, callId: 'client-added', output: 'added result' }]),
          ] }, { ...executionContext(), onServingReceipt(value: CompiledServingReceipt) { servedBy = value.kind === undefined ? value.serving.deploymentId : undefined; } }, stream);
          if (!served) {
            assert.ok(error instanceof CompiledGroupError && error.publicReason === 'continuation-state-unavailable', `${publicModelId}: ${String(error)}`);
            assert.equal(harness.bodies.length, 1, `${publicModelId}: refused before dispatch`);
            continue;
          }
          assert.equal(error, undefined, `${publicModelId}: ${String(error)}`);
          assert.equal(harness.bodies.length, 2, publicModelId);
          assert.equal(servedBy, receipt.serving.deploymentId, `${publicModelId}: pinned to the lease`);
          const calls = restoredUnder(harness.bodies[1]);
          assert.equal(calls[0]!.thoughtSignature, 'dG9vbC1zaWduYXR1cmU=', `${publicModelId}: the turn's first call carries its leased signature`);
          assert.deepEqual(calls.slice(1).map((part) => part.thoughtSignature), added === 'none' ? [] : [added === 'signed' ? 'Y2xpZW50LXNpZ25hdHVyZQ==' : undefined], publicModelId);
        }
      });
    }
  });

  it('fails closed for a plain tool result when the lease store is unavailable', async () => {
    for (const stream of [false, true]) {
      const counter = { invocations: 0 };
      const store: ContinuationLeaseStore = { async put() {}, async consume() {}, async resolve() { throw new Error('store down'); } };
      const probe = plainToolEngine(store, counter);
      let served = 0;
      const context = { ...executionContext(), onUnleasedToolCallsServed() { served += 1; } };
      await assert.rejects(async () => {
        if (stream) { for await (const _packet of probe.engine.streamProjected(ADDRESS, { ...REQUEST, input: probe.history }, context)) { /* drain */ } }
        else await probe.engine.respond(ADDRESS, { ...REQUEST, input: probe.history }, context);
      }, /store down/);
      assert.equal(counter.invocations, 0);
      assert.equal(served, 0);
    }
  });

  for (const stream of [false, true]) {
    it(`does not report unleased serving for a ${stream ? 'streamed' : 'buffered'} request the caller aborted after the provider answered`, async () => {
      const abort = new AbortController();
      const counter = { invocations: 0 };
      const probe = plainToolEngine(createInMemoryContinuationLeaseStore(), counter, () => abort.abort());
      let served = 0;
      const context = { ...executionContext(), signal: abort.signal, onUnleasedToolCallsServed() { served += 1; } };
      await assert.rejects(async () => {
        if (stream) { for await (const _packet of probe.engine.streamProjected(ADDRESS, { ...REQUEST, input: probe.history }, context)) { /* drain */ } }
        else await probe.engine.respondProjected(ADDRESS, { ...REQUEST, input: probe.history }, context);
      }, (error: unknown) => error instanceof Error && error.name === 'AbortError');
      assert.equal(counter.invocations, 1);
      assert.equal(served, 0);
    });
  }

  it('returns a completed result without tool results even when the caller aborts after the provider answered', async () => {
    for (const stream of [false, true]) {
      const abort = new AbortController();
      const counter = { invocations: 0 };
      const probe = plainToolEngine(createInMemoryContinuationLeaseStore(), counter, () => abort.abort());
      const context = { ...executionContext(), signal: abort.signal };
      if (stream) { for await (const _packet of probe.engine.streamProjected(ADDRESS, { ...REQUEST, input: [{ type: 'message', role: 'user', content: 'hello' }] }, context)) { /* drain */ } }
      else await probe.engine.respondProjected(ADDRESS, { ...REQUEST, input: [{ type: 'message', role: 'user', content: 'hello' }] }, context);
      assert.equal(counter.invocations, 1, stream ? 'streamed' : 'buffered');
    }
  });
});


describe('provider-managed fallback Group authority', () => {
  const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-named-fallback' };
  function declareTargetPeer(input: ReturnType<typeof twoMemberFallbackFixture>, source: CompiledProviderConfiguration, target: CompiledProviderConfiguration['deployments'][number], peer: CompiledProviderConfiguration['deployments'][number], replacement?: { from: string; to: string }) {
    const authority = fixtureCapabilityAuthority(source);
    const original = authority.getUpstreamCapability(target.providerApiId, target.upstreamModelId)!;
    const declarations = new Map(source.deployments.filter((entry) => entry.deploymentId !== peer.deploymentId).map((entry) => {
      const declaration = authority.getUpstreamCapability(entry.providerApiId, entry.upstreamModelId)!;
      return [JSON.stringify([entry.providerApiId, entry.upstreamModelId]), declaration] as const;
    }));
    declarations.set(JSON.stringify([peer.providerApiId, peer.upstreamModelId]), { ...original, upstreamModelId: peer.upstreamModelId });
    if (replacement !== undefined) declarations.set(JSON.stringify([target.providerApiId, target.upstreamModelId]), {
      ...original, routes: original.routes.map((route) => ({ ...route, behaviorBindings: route.behaviorBindings.map((binding) =>
        binding.behaviorContractId === replacement.from ? { ...binding, behaviorContractId: replacement.to } : binding) })),
    });
    const parameterDomains = input.behaviorContractRegistry.parameterDomains.map((domain) => ({ ...domain,
      bindingScope: domain.bindingScope.kind === 'upstreams' && domain.bindingScope.upstreams.some((owner) => owner.providerApiId === target.providerApiId && owner.upstreamModelId === target.upstreamModelId)
        ? { kind: 'upstreams' as const, upstreams: [...domain.bindingScope.upstreams, { providerApiId: peer.providerApiId, upstreamModelId: peer.upstreamModelId }] } : domain.bindingScope,
    }));
    const registry = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
      schemaVersion: 'behavior-contract-registry-snapshot.v1', revisionInputs: { authorityRevision: 'native-target-peer-fixture' },
      upstreamCapabilities: [...declarations.values()], behaviorContracts: input.behaviorContractRegistry.behaviorContracts, parameterDomains,
    }));
    const { revision: _adapterRevision, contentDigest: _adapterDigest, ...adapterBody } = input.adapterRegistry;
    registerFixtureBehaviorAuthority(registry, sealArtifact('adapter-registry-snapshot.v1', adapterBody));
    input.behaviorContractRegistry = registry;
    return { ...source, parameterDomainDefinitions: source.parameterDomainDefinitions.map((domain) => parameterDomains.find((entry) => entry.parameterDomainId === domain.parameterDomainId)!), revisionInputs: { ...source.revisionInputs, behaviorContractRegistry: { contentDigest: registry.contentDigest, revision: registry.revision } } };
  }
  function fixtureEngine(input: ReturnType<typeof twoMemberFallbackFixture>, source = compileFallbackFixture(input), bypassValidator = false, calls = { factories: 0, credentials: 0, transports: 0 }, guardFor?: (implementationId: string, operationId: string) => (request: CanonicalResponseRequest) => void, execution?: { provider: ProviderClient; admitFidelity: () => Promise<void> }, authentication?: CompiledAuthenticationResolver) {
    let factories = 0;
    const stop = new Error('fixture factory reached');
    const behaviors = BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry);
    const routing = RoutingStrategyRegistrySnapshotSchema.parse(input.routingStrategyRegistry);
    const adapters = AdapterRegistrySnapshotSchema.parse(input.adapterRegistry);
    const configured: CompileCompiledGroupsOptions = {
      adapters: { adapterRegistryContentDigest: source.revisionInputs.adapterRegistryDigest, get(id) {
        const manifests = adapters.manifests.filter((manifest) => manifest.trustedImplementationId === id);
        const deployment = source.deployments.find((candidate) => candidate.trustedImplementationId === id);
        return deployment === undefined || manifests.length === 0 ? undefined : { implementationId: id, providerId: deployment.providerId, manifests,
          assertBinding() {}, resolveChatControlApplicability: fixtureChatControlApplicability, resolveRequestGuard: (operation) => guardFor?.(id, operation.operationId) ?? (() => {}), createProvider() { factories += 1; calls.factories += 1; if (execution !== undefined) return execution.provider; throw stop; } };
      } },
      behaviors: { getUpstreamCapability: (api, model) => behaviors.upstreamCapabilities.find((entry) => entry.providerApiId === api && entry.upstreamModelId === model), behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
        getAdapterManifest: (id, version) => adapters.manifests.find((candidate) => candidate.adapterId === id && candidate.adapterVersion === version),
        getBehaviorContract: (id) => behaviors.behaviorContracts.find((candidate) => candidate.behaviorContractId === id),
        getParameterDomain: (id) => behaviors.parameterDomains.find((candidate) => candidate.parameterDomainId === id) },
      projections: { projectionRegistryContentDigest: source.revisionInputs.projectionContractRegistryDigest, get(id, version) {
        const projection = source.projectionContracts.find((candidate) => candidate.trustedImplementationId === id && candidate.trustedImplementationVersion === version);
        return projection === undefined ? undefined : { implementationId: id, implementationVersion: version, assertProjection() {},
          prepareCanonicalRequest: ({ request }) => request, admitFidelity: execution?.admitFidelity ?? (() => {}), createStreamProjection: () => ({ project: () => [] }) };
      } },
      routingStrategies: { routingStrategyRegistryContentDigest: source.revisionInputs.routingStrategyRegistryDigest,
        get: (id, version) => routing.strategies.find((candidate) => candidate.routingStrategyId === id && candidate.routingStrategyVersion === version) },
      modelGroupStrategies: buildModelGroupStrategyRegistry(input.modelGroupStrategyRegistry, () => {}),
      validator: { validate: bypassValidator ? (candidate) => candidate as CompiledProviderConfiguration : validateCompiledProviderConfiguration },
    };
    return { engine: new CompiledGroupEngine(source, configured, {
      ...enginePorts(),
      authentication: authentication ?? testStaticAuthentication(() => { calls.credentials += 1; return () => 'fixture-key'; }),
      fetchImpl: async () => { calls.transports += 1; throw stop; },
    }), factories: () => factories, stop };
  }
  function named(model: string, stream?: boolean) {
    return decodeCompiledAnthropicRequest({ model: address.publicModelId, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, fallbacks: [{ model }], ...(stream === undefined ? {} : { stream }) },
      { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' },
      new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
  }
  const context = { ownerKey: 'fixture-owner', exposureScope: { kind: 'unrestricted' as const } };

  it('keeps a named fallback one member offers, and sends a request naming it only through that member', async () => {
    // As with a host that has no named fallback beside one that does, on the
    // same account or on its own.
    for (const ownAccount of [false, true]) {
      const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
      const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
      const without = input.tenantConfiguration.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[1])!;
      const withoutEndpoint = input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === without.endpointId)!;
      for (const route of withoutEndpoint.routes) route.behaviorBindings = route.behaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID);
      for (const operation of without.behaviorSelections) operation.bindings = operation.bindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID);
      if (ownAccount) {
        // Its own ProviderTenant and credential, so no target shares its account.
        const shared = input.tenantConfiguration.providerTenants.find((tenant) => tenant.providerTenantId === without.providerTenantId)!;
        shared.enabledEndpointIds = shared.enabledEndpointIds.filter((id) => id !== withoutEndpoint.endpointId);
        input.tenantConfiguration.providerTenants.push({ ...structuredClone(shared), providerTenantId: 'fixture-second-account',
          credentialResolverRef: { kind: 'environment', reference: 'FIXTURE_SECOND_ACCOUNT_KEY' }, enabledEndpointIds: [withoutEndpoint.endpointId] });
        without.providerTenantId = 'fixture-second-account';
      }
      input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry, true);
      // The member without it comes first, so only member-skipping avoids it.
      group.deploymentIds.reverse();
      const compiled = compileFallbackFixture(input);
      const compiledGroup = compiled.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
      assert.ok(singleWireOperation(compiledGroup).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID), 'the Group keeps the named fallback');
      const offering = compiled.deployments.find((deployment) => deployment.deploymentId === compiledGroup.deploymentIds.find((id) => id !== without.deploymentId))!;
      const seen: string[] = [];
      const stop = new Error('fixture provider reached');
      const reached = provider(() => ({ kind: 'success' }));
      const f = fixtureEngine(input, compiled, false, undefined, undefined, { provider: { ...reached, invoke: async (request) => { seen.push(request.model); throw stop; } }, admitFidelity: async () => {} });
      await assert.rejects(f.engine.respond(address, named('fixture-anthropic-fallback-target'), context), (error: unknown) => error === stop || (error instanceof Error && error.cause === stop) || String(error).includes('fixture provider reached'));
      assert.deepEqual(seen, [offering.upstreamModelId], ownAccount ? 'own account' : 'shared account');
    }
  });

  it('skips a member whose fallback has a different upstream name', async () => {
    const targetName = 'fixture-anthropic-fallback-target';
    const targetAddress = `fixture/${targetName}`;
    const input = twoMemberFallbackFixture([targetAddress], [targetAddress], 'best_effort');
    const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    const [offeringId, alternateId] = group.deploymentIds;
    const alternate = input.tenantConfiguration.deployments.find((deployment) => deployment.deploymentId === alternateId)!;
    const alternateSource = input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === alternate.endpointId)!;
    const targetEndpoint = input.catalogue.endpoints.find((endpoint) => endpoint.upstreamModelId === targetName)!;
    const targetDeployment = input.tenantConfiguration.deployments.find((deployment) => deployment.endpointId === targetEndpoint.endpointId)!;
    const targetGroup = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.deploymentIds.includes(targetDeployment.deploymentId))!;

    // Each ProviderApi exposes the same canonical target under its own name.
    const originalApi = input.catalogue.providerApis.find((api) => api.providerApiId === alternateSource.providerApiId)!;
    const alternateApi = { ...structuredClone(originalApi), providerApiId: 'fixture-alternate-spelling-api' };
    input.catalogue.providerApis.push(alternateApi);
    alternateSource.providerApiId = alternateApi.providerApiId;
    const alternateTarget = {
      ...structuredClone(targetEndpoint),
      endpointId: 'fixture-alternate-spelling-endpoint',
      providerApiId: alternateApi.providerApiId,
      upstreamModelId: 'fixture-anthropic-alternate-spelling',
    };
    input.catalogue.endpoints.push(alternateTarget);

    const originalTenant = input.tenantConfiguration.providerTenants.find((tenant) => tenant.providerTenantId === alternate.providerTenantId)!;
    originalTenant.enabledEndpointIds = originalTenant.enabledEndpointIds.filter((id) => id !== alternateSource.endpointId);
    const alternateTenant = {
      ...structuredClone(originalTenant),
      providerTenantId: 'fixture-second-account',
      credentialResolverRef: { kind: 'environment' as const, reference: 'FIXTURE_SECOND_ACCOUNT_KEY' },
      enabledEndpointIds: [alternateSource.endpointId, alternateTarget.endpointId],
    };
    input.tenantConfiguration.providerTenants.push(alternateTenant);
    alternate.providerTenantId = alternateTenant.providerTenantId;
    const alternateTargetDeployment = {
      ...structuredClone(targetDeployment),
      deploymentId: 'fixture-alternate-spelling-deployment',
      endpointId: alternateTarget.endpointId,
      providerTenantId: alternateTenant.providerTenantId,
    };
    input.tenantConfiguration.deployments.push(alternateTargetDeployment);
    targetGroup.deploymentIds.push(alternateTargetDeployment.deploymentId);
    input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry, true);

    const expectOfferingMember = async (description: string) => {
      const compiled = compileFallbackFixture(input);
      const offering = compiled.deployments.find((deployment) => deployment.deploymentId === offeringId)!;
      const seen: string[] = [];
      const stop = new Error('fixture provider reached');
      const reached = provider(() => ({ kind: 'success' }));
      const f = fixtureEngine(input, compiled, false, undefined, undefined, {
        provider: { ...reached, invoke: async (request) => { seen.push(request.model); throw stop; } },
        admitFidelity: async () => {},
      });
      await assert.rejects(f.engine.respond(address, named(targetName), context),
        (error: unknown) => error instanceof RouterError && error.data.kind === 'Configuration' && error.data.cause === stop, description);
      assert.deepEqual(seen, [offering.upstreamModelId], description);
    };

    // The request reaches the member with that wire name even with a sibling
    // ordered first that offers the target only under its alternate name.
    group.deploymentIds = [offeringId!];
    await expectOfferingMember('single-member control');
    group.deploymentIds = [alternateId!, offeringId!];
    await expectOfferingMember('alternate-spelling member comes first');
  });

  it('loads a Group whose members approve one degradation through different report carriers', () => {
    // The compiler's second-carrier case: only the second member's adapter
    // declares a carrier the projection admits, and its policy uses it.
    const input = testFallbackFixture();
    const group = input.tenantConfiguration.deploymentGroups.find((entry) => entry.groupId === 'fixture-multi-host-chat')!;
    group.clientDialectId = 'openai.responses';
    const projection = input.projectionContractRegistry.contracts.find((entry) => entry.clientDialectId === group.clientDialectId)!;
    group.projectionContractRef = { projectionContractId: projection.projectionContractId, projectionContractVersion: projection.projectionContractVersion };
    group.targetOperationId = group.operationId;
    group.operationId = projection.semanticOperationId;
    delete input.tenantConfiguration.modelGroups;
    input.tenantConfiguration.deploymentGroups = [group];
    const members = group.deploymentIds.map((id) => input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === id)!);
    input.tenantConfiguration.deployments = members;
    const manifestOf = (deployment: typeof members[number]) => {
      const endpoint = input.catalogue.endpoints.find((entry) => entry.endpointId === deployment.endpointId)!;
      const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
      return input.adapterRegistry.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
    };
    assert.notEqual(manifestOf(members[0]!), manifestOf(members[1]!));
    const operation = manifestOf(members[1]!).operations[0]!;
    operation.reportCarriers.push({ ...operation.reportCarriers.find((entry) => entry.clientDialectId === group.clientDialectId)!, reportCarrierId: 'fixture-alternate-report' });
    projection.fidelityCeiling.reportCarriers.push({ ...projection.fidelityCeiling.reportCarriers.find((entry) => entry.clientDialectId === group.clientDialectId)!, reportCarrierId: 'fixture-alternate-report' });
    const policy = input.tenantConfiguration.fidelityPolicies.find((entry) => entry.policyId === members[1]!.fidelityPolicyId)!;
    assert.ok(policy.mode === 'best_effort');
    policy.operationApprovals.find((entry) => entry.clientDialectId === group.clientDialectId)!.reportCarrierId = 'fixture-alternate-report';
    const compiled = compileFallbackFixture(input);
    const approvals = singleWireOperation(compiled.deploymentGroups[0]!).reviewedDegradationApprovals ?? [];
    const carriers = (degradationId: string) => approvals.filter((decision) => decision.degradationId === degradationId).map((decision) => decision.reportCarrierId);
    assert.ok(approvals.some((decision) => carriers(decision.degradationId).length === 2), 'one degradation approved through two carriers');
    assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
    assert.doesNotThrow(() => fixtureEngine(input, compiled));
  });
  it('refuses a provider-managed fallback whose primary or target has a pooled slot, before any factory', async () => {
    const input = testFallbackFixture();
    const source = compileFallbackFixture(input);
    const primary = source.deployments.find((deployment) => source.deploymentGroups.some((group) => group.publicModelId === address.publicModelId
      && group.clientDialectId === address.clientDialectId && group.deploymentIds.includes(deployment.deploymentId)))!;
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    assert.notEqual(target.deploymentId, primary.deploymentId);
    const attempt = async (pooledDeploymentId: string | undefined, stream: boolean) => {
      const f = fixtureEngine(input, source, false, undefined, undefined, undefined, testCandidateAuthentication(
        ({ deployment }) => ({ pooled: deployment.deploymentId === pooledDeploymentId, keys: [{ candidateId: 'k1' }] })));
      const request = named(target.upstreamModelId, stream);
      const outcome = await (stream ? (async () => { for await (const _event of f.engine.stream(address, request, context)) { /* drain */ } })() : f.engine.respond(address, request, context))
        .then(() => undefined, (error: unknown) => error);
      return { outcome, factories: f.factories(), stop: f.stop };
    };
    for (const stream of [false, true]) {
      const served = await attempt(undefined, stream);
      assert.equal(served.outcome, served.stop, 'with one key and no pool the chain reaches its provider factory');
      for (const pooled of [primary, target]) {
        const refused = await attempt(pooled.deploymentId, stream);
        assert.ok(refused.outcome instanceof CompiledGroupError && refused.outcome.kind === 'UnsupportedRequest', pooled.upstreamModelId);
        assert.equal(refused.factories, 0);
      }
    }
  });

  it('checks the named target guard independently of the primary guard before dispatch', async () => {
    const input = testFallbackFixture();
    const source = structuredClone(compileFallbackFixture(input));
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    const originalId = target.trustedImplementationId;
    const targetId = `${originalId}.target-guard`;
    target.trustedImplementationId = targetId;
    const adapters = AdapterRegistrySnapshotSchema.parse(input.adapterRegistry);
    adapters.manifests.push(...adapters.manifests.filter((manifest) => manifest.trustedImplementationId === originalId)
      .map((manifest) => ({ ...manifest, trustedImplementationId: targetId })));
    input.adapterRegistry = adapters;
    const calls = { factories: 0, credentials: 0, transports: 0 };
    const seen: string[] = [];
    const refusal = new Error('target guard refuses synthetic composition contract');
    // A composition-contract proof, not an assertion about native Messages grammar.
    const f = fixtureEngine(input, source, true, calls, (id, operationId) => (request) => {
      seen.push(id);
      if (id === targetId) {
        assert.equal(operationId, target.operations[0]!.operationId);
        assert.equal(request.maxOutputTokens, 32);
        throw refusal;
      }
    });
    for (const mode of ['buffered', 'stream'] as const) {
      await assert.rejects(async () => {
        const request = named(target.upstreamModelId, mode === 'stream');
        if (mode === 'buffered') await f.engine.respond(address, request, context);
        else for await (const _event of f.engine.stream(address, request, context)) { /* Drain. */ }
      }, (error: unknown) => error === refusal);
    }
    assert.ok(seen.includes(originalId), 'primary guard admitted');
    assert.equal(seen.filter((id) => id === targetId).length, 2);
    assert.deepEqual(calls, { factories: 0, credentials: 0, transports: 0 });
  });

  for (const stream of [false, true]) it(`rechecks the named target guard after awaited fidelity admission (${stream ? 'streamed' : 'buffered'})`, async () => {
    const input = testFallbackFixture();
    const source = structuredClone(compileFallbackFixture(input));
    const target = source.deployments.find((deployment) => deployment.upstreamModelId === 'fixture-anthropic-fallback-target')!;
    const originalId = target.trustedImplementationId;
    const targetId = `${originalId}.target-dispatch-guard`;
    target.trustedImplementationId = targetId;
    const adapters = AdapterRegistrySnapshotSchema.parse(input.adapterRegistry);
    adapters.manifests.push(...adapters.manifests.filter((manifest) => manifest.trustedImplementationId === originalId)
      .map((manifest) => ({ ...manifest, trustedImplementationId: targetId })));
    input.adapterRegistry = adapters;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const admission = new Promise<void>((resolve) => { entered = resolve; });
    let dispatched = false;
    let targetAdmitted = false;
    let targetRechecked = false;
    let primaryAdmitted = false;
    let invocations = 0;
    let receipts = 0;
    const guard = createCompiledRequestGuard([{
      location: 'extensions', namespace: 'synthetic', key: 'carrier', rejects: () => true,
    }]);
    let refusal!: FidelityError;
    try {
      guard({ model: 'synthetic', input: 'hello', extensions: { synthetic: { carrier: true } } });
      assert.fail('synthetic carrier must be refused');
    } catch (error) {
      assert.ok(error instanceof FidelityError);
      refusal = error;
    }
    const calls = { factories: 0, credentials: 0, transports: 0 };
    const client = provider(() => ({ kind: 'success' }));
    const f = fixtureEngine(input, source, true, calls, (id, operationId) => (request) => {
      if (id !== targetId) { primaryAdmitted = true; return; }
      assert.equal(operationId, target.operations[0]!.operationId);
      assert.equal(request.maxOutputTokens, 32);
      if (!dispatched) { targetAdmitted = true; return; }
      targetRechecked = true;
      throw refusal;
    }, {
      provider: { ...client,
        analyzeRequest: (_request, policy) => ({ policy: policy ?? 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() }),
        invoke: async () => { invocations += 1; throw new Error('unexpected provider invocation'); },
        streamEvents: async function* () { invocations += 1; throw new Error('unexpected provider stream'); },
      },
      async admitFidelity() { entered(); await gate; dispatched = true; },
    });
    const pending = (async () => {
      const request = named(target.upstreamModelId, stream);
      const execution = { ...context, onServingReceipt() { receipts += 1; } };
      if (stream) for await (const _packet of f.engine.streamProjected(address, request, execution)) { /* drain */ }
      else await f.engine.respondProjected(address, request, execution);
    })();
    const rejected = assert.rejects(pending, (error: unknown) => {
      assert.equal(error, refusal);
      assert.ok(error instanceof FidelityError);
      assert.equal(error.phase, 'request');
      assert.deepEqual(error.issues, [{ path: '$.extensions["synthetic"]["carrier"]', feature: 'unsupported compiled raw request carrier', fidelity: 'unsupported' }]);
      return true;
    });
    await admission;
    assert.equal(targetAdmitted, true, 'target admitted before the explicit await');
    assert.equal(targetRechecked, false);
    release();
    await rejected;
    assert.equal(primaryAdmitted, true, 'primary guard stays admitting');
    assert.equal(targetRechecked, true, 'dispatch independently rechecks TARGET');
    assert.equal(invocations, 0);
    assert.equal(receipts, 0);
    assert.equal(calls.credentials, 0);
    assert.equal(calls.transports, 0);
    // Attempt budgets are private; the dispatch guard precedes reserve() in budgetedProvider.
  });

  for (const alternateContract of [false, true]) it(`does not lend a sibling target its native per-message effort contract (${alternateContract ? 'different contract' : 'missing contract'})`, async () => {
    const input = testFallbackFixture();
    const source = compileFallbackFixture(input);
    const targetGroup = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === 'fixture/fixture-anthropic-fallback-target')!;
    const target = source.deployments.find((deployment) => deployment.deploymentId === targetGroup.deploymentIds[0])!;
    const peer = { ...structuredClone(target), deploymentId: `${target.deploymentId}-peer`, upstreamModelId: 'fixture-target-peer' };
    const definition = source.behaviorContractDefinitions.find((definition) => definition.capabilityId === 'reasoning.per-message-effort')!;
    const contract = definition.behaviorContractId;
    const otherContract = `${contract}.synthetic-alternate`;
    if (alternateContract) {
      const behaviors = BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry);
      behaviors.behaviorContracts.push({ ...definition, behaviorContractId: otherContract });
      input.behaviorContractRegistry = behaviors;
      const adapters = AdapterRegistrySnapshotSchema.parse(input.adapterRegistry);
      for (const manifest of adapters.manifests) for (const operation of manifest.operations) {
        const binding = operation.behaviorCeiling.find((entry) => entry.behaviorContractId === contract);
        if (binding !== undefined) operation.behaviorCeiling.push({ ...binding, behaviorContractId: otherContract });
      }
      input.adapterRegistry = adapters;
    }
    const narrowed = { ...target, operations: target.operations.map((operation) => ({ ...operation,
      effectiveBehaviorBindings: operation.effectiveBehaviorBindings.flatMap((binding) => binding.behaviorContractId !== contract ? [binding]
        : alternateContract ? [{ ...binding, behaviorContractId: otherContract }] : []),
    })) };
    const mixed = { ...source,
      behaviorContractDefinitions: [...source.behaviorContractDefinitions, ...(alternateContract ? [{ ...definition, behaviorContractId: otherContract }] : [])],
      deployments: [...source.deployments.map((deployment) => deployment === target ? narrowed : deployment), peer],
      deploymentGroups: source.deploymentGroups.map((group) => group === targetGroup ? { ...group, deploymentIds: [...group.deploymentIds, peer.deploymentId] } : group) };
    const calls = { factories: 0, credentials: 0, transports: 0 };
    const f = fixtureEngine(input, declareTargetPeer(input, mixed, target, peer, alternateContract ? { from: contract, to: otherContract } : undefined), true, calls);
    for (const stream of [false, true]) {
      const request = decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32, stream,
        fallbacks: [{ model: target.upstreamModelId }],
        messages: [{ role: 'user', content: 'hello' }, { role: 'system', content: [], output_config: { effort: 'low' } }],
      }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' },
      new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01,mid-conversation-output-config-2026-07-01' }));
      await assert.rejects(async () => {
        if (stream) for await (const _event of f.engine.stream(address, request, context)) { /* consume */ }
        else await f.engine.respond(address, request, context);
      }, (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.fallbacks[0].model');
    }
    assert.deepEqual(calls, { factories: 0, credentials: 0, transports: 0 });
  });

  it('refuses native image delegation to a text-only named target or an unknown default target set', async () => {
    const input = imageFixtureAuthority();
    const target = input.catalogue.endpoints.find((endpoint) => endpoint.modelId === fallbackModelId('fixture/fixture-anthropic-fallback-target'))!;
    for (const route of target.routes) route.behaviorBindings = route.behaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.image-input.v1');
    const targetIds = new Set(input.tenantConfiguration.deployments.filter((deployment) => deployment.endpointId === target.endpointId).map((deployment) => deployment.deploymentId));
    for (const deployment of input.tenantConfiguration.deployments) if (targetIds.has(deployment.deploymentId)) for (const selection of deployment.behaviorSelections) selection.bindings = selection.bindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.image-input.v1');
    for (const group of input.tenantConfiguration.deploymentGroups) if (group.deploymentIds.every((id) => targetIds.has(id))) group.behaviorSelections = group.behaviorSelections.filter((binding) => binding.behaviorContractId !== 'behavior.chat.image-input.v1');
    const calls = { factories: 0, credentials: 0, transports: 0 };
    const f = fixtureEngine(input, compileFallbackFixture(input), false, calls);
    for (const fallbacks of [[{ model: target.upstreamModelId }], 'default'] as const) {
      const request = decodeCompiledAnthropicRequest({
        model: address.publicModelId, max_tokens: 32, fallbacks,
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }],
      }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' }, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
      await assert.rejects(() => f.engine.respond(address, request, context), (error: unknown) => error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported');
    }
    assert.deepEqual(calls, { factories: 0, credentials: 0, transports: 0 });
  });

  it('refuses native delegation when a target member lacks the requested effort domain', async () => {
    const input = testFallbackFixture();
    const compiled = compileFallbackFixture(input);
    const source = selectCompiledFixture(compiled, { groupIds: compiled.deploymentGroups.filter((group) => group.clientDialectId === address.clientDialectId
      && [address.publicModelId, 'fixture/fixture-anthropic-fallback-target'].includes(group.publicModelId)).map((group) => group.groupId) });
    const targetGroup = source.deploymentGroups.find((group) => group.clientDialectId === address.clientDialectId && group.publicModelId === 'fixture/fixture-anthropic-fallback-target')!;
    const target = source.deployments.find((deployment) => deployment.deploymentId === targetGroup.deploymentIds[0])!;
    const decision = { ...compiled.deploymentGroups.flatMap((group) => singleWireOperation(group).fidelityAdmission.degradationDecisions)
      .find((entry) => entry.when.canonicalPath === '$.reasoning.effort' && entry.action === 'provider_default')!, clientDialectId: address.clientDialectId };
    const admission: CompiledProviderConfiguration['deploymentGroups'][number]['operations'][number]['fidelityAdmission'] = { defaultMode: 'best_effort', requestModes: ['strict', 'best_effort'], degradationDecisions: [decision] };
    const { clientDialectId: _dialect, reportCarrierId: _carrier, ...rule } = decision;
    for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
      if (operation.operationId !== decision.operationId) continue;
      if (!operation.degradationRules.some((candidate) => candidate.degradationId === rule.degradationId)) operation.degradationRules.push(rule);
      if (!operation.reportCarriers.some((carrier) => carrier.clientDialectId === address.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId)) operation.reportCarriers.push({ clientDialectId: address.clientDialectId, reportCarrierId: decision.reportCarrierId, contractVersion: 'degradation-report.v1' });
    }
    for (const endpoint of input.catalogue.endpoints) for (const route of endpoint.routes) {
      if (route.operationId === decision.operationId && !route.degradationIds.includes(decision.degradationId)) route.degradationIds.push(decision.degradationId);
    }
    input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry);
    const peer = { ...structuredClone(target), deploymentId: `${target.deploymentId}-peer`, upstreamModelId: 'fixture-target-peer' };
    const narrowed = { ...target, operations: target.operations.map((operation) => ({ ...operation,
      effectiveBehaviorBindings: operation.effectiveBehaviorBindings.map((binding) => ({ ...binding,
        parameterBindings: binding.parameterBindings.filter((parameter) => parameter.parameterId !== 'reasoning.effort'),
      })),
    })) };
    const mixed = { ...source,
      deployments: [...source.deployments.map((deployment) => deployment === target ? narrowed : deployment), peer].map((deployment) => ({ ...deployment,
        operations: deployment.operations.map((operation) => ({ ...operation, reviewedDegradationApprovals: [decision], fidelityAdmission: deployment.deploymentId === target.deploymentId || deployment.deploymentId === peer.deploymentId ? admission : { ...admission, degradationDecisions: [] } })),
      })),
      deploymentGroups: source.deploymentGroups.map((group) => ({ ...group,
        ...(group === targetGroup ? { deploymentIds: [...group.deploymentIds, peer.deploymentId] } : {}),
        operations: [{ ...singleWireOperation(group), reviewedDegradationApprovals: [decision], fidelityAdmission: group === targetGroup ? admission : { ...admission, degradationDecisions: [] } }],
        projectionContract: { ...group.projectionContract, fidelityCeiling: { ...group.projectionContract.fidelityCeiling,
          allowedRequestModes: admission.requestModes, allowedDegradationIds: [...group.projectionContract.fidelityCeiling.allowedDegradationIds, decision.degradationId],
          reportCarriers: [...group.projectionContract.fidelityCeiling.reportCarriers, { clientDialectId: address.clientDialectId, reportCarrierId: decision.reportCarrierId, contractVersion: 'degradation-report.v1' as const }],
        } },
      })),
      projectionContracts: source.projectionContracts.map((projection) => ({ ...projection, fidelityCeiling: { ...projection.fidelityCeiling,
        allowedRequestModes: admission.requestModes, allowedDegradationIds: [...projection.fidelityCeiling.allowedDegradationIds, decision.degradationId],
        reportCarriers: [...projection.fidelityCeiling.reportCarriers, { clientDialectId: address.clientDialectId, reportCarrierId: decision.reportCarrierId, contractVersion: 'degradation-report.v1' as const }],
      } })),
    };
    const calls = { factories: 0, credentials: 0, transports: 0 };
    const f = fixtureEngine(input, declareTargetPeer(input, mixed, target, peer), true, calls);
    const request = decodeCompiledAnthropicRequest({ model: address.publicModelId, max_tokens: 32,
      fallbacks: [{ model: target.upstreamModelId }], output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'hello' }],
    }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' },
    new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
    await assert.rejects(() => f.engine.respond(address, request, context),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.fallbacks[0].model');
    assert.deepEqual(calls, { factories: 0, credentials: 0, transports: 0 });
  });

  it('admits image-capable named targets but still refuses unknown provider-default image targets', async () => {
    const input = imageFixtureAuthority();
    const f = fixtureEngine(input);
    const target = input.catalogue.endpoints.find((endpoint) => endpoint.modelId === fallbackModelId('fixture/fixture-anthropic-fallback-target'))!;
    assert.ok(target.routes.some((route) => route.behaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.image-input.v1')));
    for (const fallbacks of ['default', [{ model: target.upstreamModelId }]] as const) {
      const request = decodeCompiledAnthropicRequest({
        model: address.publicModelId, max_tokens: 32, fallbacks,
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/pixel.png' } }] }],
      }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' }, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
      await assert.rejects(() => f.engine.respond(address, request, context), (error: unknown) => fallbacks === 'default'
        ? error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported'
        : error === f.stop);
    }
    assert.equal(f.factories(), 1);
  });


  it('admits only the shared named target even when another member supports the refused target', async () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
    // The target only the first member offers is admitted through it; the
    // Group's union offers both.
    const onlyFirst = fixtureEngine(input);
    await assert.rejects(onlyFirst.engine.respond(address, named('fixture-anthropic-adaptive'), context));
    assert.equal(onlyFirst.factories(), 1, 'the target the first member offers passes admission and reaches the test-owned stop');
    const unoffered = fixtureEngine(input);
    await assert.rejects(unoffered.engine.respond(address, named('fixture-third-target'), context), (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues[0]?.path === '$.fallbacks[0].model');
    assert.equal(unoffered.factories(), 0);
    const admitted = fixtureEngine(input);
    await assert.rejects(admitted.engine.respond(address, named('fixture-anthropic-fallback-target'), context));
    assert.equal(admitted.factories(), 1, 'the shared target passes admission and reaches the test-owned stop');
  });

  it('rejects altered or unregistered Group domains even when a custom validator bypasses derivation', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
    const original = compileFallbackFixture(input);
    assert.doesNotThrow(() => fixtureEngine(input, original, true));
    for (const kind of ['altered', 'unregistered']) {
      const forged = structuredClone(original);
      const group = forged.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
      const parameter = singleWireOperation(group).effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!;
      const domain = forged.parameterDomainDefinitions.find((candidate) => candidate.parameterDomainId === parameter.parameterDomainId)!;
      if (kind === 'altered') domain.domain = { kind: 'enum', values: ['fixture-forged-target'] };
      else { parameter.parameterDomainId = 'domain.fixture.forged-targets.v1'; forged.parameterDomainDefinitions.push({ ...domain, parameterDomainId: parameter.parameterDomainId }); }
      assert.throws(() => fixtureEngine(input, forged, true), CompiledGroupError);
    }
  });


  it('refuses the fallback target parameter owned by another selected capability', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
    const source = compileFallbackFixture(input);
    const forged = structuredClone(source);
    const otherId = 'behavior.anthropic.messages.adaptive-reasoning.v1';
    const parameter = { parameterId: 'routing.provider-managed-fallback.target-model', parameterDomainId: FALLBACK_CEILING_DOMAIN };
    const addParameter = (bindings: { behaviorContractId: string; parameterBindings: { parameterId: string; parameterDomainId: string }[] }[]) => {
      const binding = bindings.find((candidate) => candidate.behaviorContractId === otherId);
      if (binding !== undefined) binding.parameterBindings.push({ ...parameter });
    };
    for (const registry of [input.behaviorContractRegistry.behaviorContracts, forged.behaviorContractDefinitions]) {
      registry.find((contract) => contract.behaviorContractId === otherId)!.parameterRequirements.push({ parameterId: parameter.parameterId, required: true });
    }
    for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) addParameter(operation.behaviorCeiling);
    for (const deployment of forged.deployments) for (const operation of deployment.operations) addParameter(operation.effectiveBehaviorBindings);
    for (const group of forged.deploymentGroups) addParameter(singleWireOperation(group).effectiveBehaviorBindings);
    for (const projection of forged.projectionContracts) addParameter(projection.behaviorCeiling);
    for (const declaration of input.behaviorContractRegistry.upstreamCapabilities) for (const route of declaration.routes) addParameter(route.behaviorBindings);
    input.behaviorContractRegistry.parameterDomains.find((domain) => domain.parameterDomainId === FALLBACK_CEILING_DOMAIN)!.bindingScope = { kind: 'unscoped' };
    forged.parameterDomainDefinitions.find((domain) => domain.parameterDomainId === FALLBACK_CEILING_DOMAIN)!.bindingScope = { kind: 'unscoped' };
    assert.throws(() => fixtureEngine(input, forged, true), (error: unknown) => error instanceof CompiledGroupError && /fallback target parameter requires its code-owned named capability/.test(error.message));
  });

  it('refuses a retained named binding when recomputation has no shared target', () => {
    // A Group keeps a named binding that no member offers any more.
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-adaptive'], 'best_effort');
    const source = compileFallbackFixture(input);
    const forged = structuredClone(source);
    const group = forged.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    assert.ok(singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID));
    for (const deployment of forged.deployments) if (group.deploymentIds.includes(deployment.deploymentId)) {
      for (const operation of deployment.operations) operation.effectiveBehaviorBindings = operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== FALLBACK_NAMED_ID);
    }
    const { revision: _revision, contentDigest: _digest, ...body } = forged;
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)));
    assert.throws(() => fixtureEngine(input, forged, true), CompiledGroupError);
  });



  it('a forged member domain cannot widen fallback targets past the Group selection or either ceiling', () => {
    const parameterId = 'routing.provider-managed-fallback.target-model';
    for (const bound of ['selection', 'adapter', 'unregistered'] as const) {
      const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
      const narrowId = 'domain.fixture.security-bound.v1';
      const widerId = 'domain.fixture.forged-member.v1';
      input.behaviorContractRegistry.parameterDomains.push({ parameterDomainId: narrowId, parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: [fallbackModelId('fixture/fixture-anthropic-fallback-target')] } });
      const widerValues = [...['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'].map(fallbackModelId), ...(bound === 'adapter' ? ['fixture-outside-ceilings'] : [])];
      input.behaviorContractRegistry.parameterDomains.push({ parameterDomainId: widerId, parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: widerValues } });
      const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
      if (bound === 'selection') group.behaviorSelections.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = narrowId;
      if (bound === 'adapter') {
        for (const endpoint of input.catalogue.endpoints) for (const route of endpoint.routes) route.behaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)?.parameterBindings.forEach((parameter) => { parameter.parameterDomainId = narrowId; });
        for (const deployment of input.tenantConfiguration.deployments) for (const operation of deployment.behaviorSelections) operation.bindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)?.parameterBindings.forEach((parameter) => { parameter.parameterDomainId = narrowId; });
        for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) operation.behaviorCeiling.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)?.parameterBindings.forEach((parameter) => { parameter.parameterDomainId = narrowId; });
        group.behaviorSelections.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = narrowId;
      }
      const peerEndpoint = input.catalogue.endpoints.at(-1)!;
      const declaration = input.behaviorContractRegistry.upstreamCapabilities.find((entry) => entry.providerApiId === peerEndpoint.providerApiId && entry.upstreamModelId === peerEndpoint.upstreamModelId)!;
      for (const route of declaration.routes) for (const binding of route.behaviorBindings) if (binding.behaviorContractId === FALLBACK_NAMED_ID) binding.parameterBindings[0]!.parameterDomainId = widerId;
      const source = compileFallbackFixture(input);
      assert.doesNotThrow(() => fixtureEngine(input, source, true), bound);
      const forged = structuredClone(source);
      const deployment = forged.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[1])!;
      const referenceId = bound === 'unregistered' ? 'domain.fixture.unregistered.v1' : widerId;
      deployment.operations.find((operation) => operation.operationId === group.operationId)!.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = referenceId;
      forged.parameterDomainDefinitions.push({ parameterDomainId: referenceId, parameterId, bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum', values: widerValues } });
      if (bound === 'unregistered' || bound === 'adapter') assert.throws(() => fixtureEngine(input, forged, true), CompiledGroupError);
      else {
        const admitted = fixtureEngine(input, forged, true).engine.all().find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!.providerManagedFallback!.targetModelIds;
        assert.deepEqual(admitted, [fallbackModelId('fixture/fixture-anthropic-fallback-target')], bound);
      }
    }
  });

  it('refuses a resealed registered-member transplant through normal admission', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
    const source = compileFallbackFixture(input);
    const group = source.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    const honest = fixtureEngine(input, source, true).engine.all().find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
    assert.deepEqual(honest.providerManagedFallback?.targetModelIds, ['fixture/fixture-anthropic-fallback-target', 'fixture/fixture-anthropic-adaptive'].map(fallbackModelId).sort());
    const forged = structuredClone(source);
    const peer = forged.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[1])!;
    peer.operations.find((operation) => operation.operationId === singleWireOperation(group).operationId)!.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === FALLBACK_NAMED_ID)!.parameterBindings[0]!.parameterDomainId = FALLBACK_ENDPOINT_DOMAIN;
    const { revision: _revision, contentDigest: _contentDigest, ...body } = forged;
    assert.throws(() => fixtureEngine(input, sealArtifact('compiled-provider-configuration.v1', body), false), /does not own.*domain/);
  });

  it('refuses a transplanted native wire and absent or foreign native blocks', () => {
    const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-fallback-target'], 'best_effort');
    const source = compileFallbackFixture(input);
    const seal = (candidate: CompiledProviderConfiguration) => {
      const { revision: _revision, contentDigest: _digest, ...body } = candidate;
      return sealArtifact('compiled-provider-configuration.v1', body);
    };
    const original = source.deployments.find((entry) => entry.upstreamModelId === 'fixture-anthropic-named-fallback')!;
    assert.doesNotThrow(() => fixtureEngine(input, source, true));
    const inside = structuredClone(source);
    (inside.deployments.find((entry) => entry.deploymentId === original.deploymentId)!.native as MessagesNativeBlock).messagesWire.disabledThinking = 'accepted';
    const sealed = seal(inside);
    assert.throws(() => validateCompiledProviderConfiguration(sealed), /does not own native/);
    assert.throws(() => fixtureEngine(input, sealed), /does not own native/);
    for (const kind of ['native-extra', 'wire-extra', 'bad-enum', 'wire-missing', 'field-missing'] as const) {
      const forged = structuredClone(source), native = forged.deployments.find((entry) => entry.deploymentId === original.deploymentId)!.native as MessagesNativeBlock;
      if (kind === 'native-extra') Object.assign(native, { unreviewed: true });
      if (kind === 'wire-extra') Object.assign(native.messagesWire, { unreviewed: true });
      if (kind === 'bad-enum') Object.assign(native.messagesWire, { disabledThinking: 'nonsense' });
      if (kind === 'wire-missing') Reflect.deleteProperty(native, 'messagesWire');
      if (kind === 'field-missing') Reflect.deleteProperty(native.messagesWire, 'disabledThinking');
      const calls = { factories: 0, credentials: 0, transports: 0 };
      assert.throws(() => fixtureEngine(input, seal(forged), true, calls), (error: unknown) => error instanceof CompiledGroupError && /native block is not admitted/.test(String(error.cause)), kind);
      assert.deepEqual(calls, { factories: 0, credentials: 0, transports: 0 }, kind);
    }
    for (const kind of ['absent', 'foreign'] as const) {
      const forged = structuredClone(source), deployment = forged.deployments.find((entry) => entry.deploymentId === original.deploymentId)!;
      if (kind === 'absent') delete deployment.native;
      else Object.assign(deployment.native!, { adapterId: 'openai.responses' });
      assert.throws(() => fixtureEngine(input, seal(forged), true), (error: unknown) => error instanceof CompiledGroupError && /compiled deployment bindings are not admitted/.test(error.message) && String(error.cause).includes(kind === 'absent' ? 'has no reviewed native block for anthropic.messages' : 'native adapter does not match its installed manifest'));
    }
    const forged = structuredClone(source), other = forged.deployments.find((entry) => entry.adapterManifestRef.adapterId === 'openai.responses')!;
    other.native = structuredClone(original.native);
    assert.throws(() => fixtureEngine(input, seal(forged), true), (error: unknown) => error instanceof CompiledGroupError && String(error.cause).includes('native adapter does not match its installed manifest'));
  });

});

describe('provider file references in a Group', () => {
  const reviewed = () => validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  // The test catalogue's aa/* Groups on one client dialect, found by the
  // provider and wire their one member serves through.
  function routeOf(source: CompiledProviderConfiguration, clientDialectId: string, providerDialectId: string, served: (providerId: string) => boolean) {
    const group = source.deploymentGroups.find((candidate) => candidate.publicModelId.startsWith('aa/') && candidate.clientDialectId === clientDialectId && candidate.deploymentIds.length === 1
      && candidate.deploymentIds.every((id) => {
        const deployment = source.deployments.find((entry) => entry.deploymentId === id)!;
        return served(deployment.providerId) && deployment.operations.some((operation) => operation.operationId === singleWireOperation(candidate).operationId && operation.providerDialectId === providerDialectId);
      }))!;
    const deployment = source.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
    return { groupId: group.groupId, owner: deployment.providerId, address: { tenantId: 'production', clientDialectId, publicModelId: group.publicModelId } as const };
  }
  const responses = (source: CompiledProviderConfiguration) => routeOf(source, 'openai.responses', 'openai.responses', () => true);
  function run(source: CompiledProviderConfiguration, isReady: (deploymentId: string) => boolean = () => true, authentication?: CompiledAuthenticationResolver) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    let factories = 0;
    const engine = new CompiledGroupEngine(source, reviewedOptions(() => { factories += 1; }), { ...enginePorts(isReady), ...(authentication === undefined ? {} : { authentication }), fetchImpl: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return String(input).endsWith('/chat/completions')
        ? Response.json({ id: 'chatcmpl-files', object: 'chat.completion', created: 1, model: 'upstream', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
        : Response.json({ id: 'resp_files', object: 'response', created_at: 1, model: 'upstream', status: 'completed', output: [{ type: 'message', id: 'msg_files', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    } });
    return { engine, calls, factories: () => factories };
  }
  const ask = (model: string, ...parts: readonly unknown[]): CanonicalResponseRequest => ({
    model, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize it.' }, ...parts] }],
  } as CanonicalResponseRequest);
  const document = (provider?: string) => ({ type: 'input_file', source: { type: 'file_id', fileId: 'file-fixture', mediaType: 'application/pdf', ...(provider === undefined ? {} : { provider }) } });
  const refusedFor = (code: string) => (error: unknown) => error instanceof CompiledFidelityRefusal && error.issues[0]?.code === code;


  it('sends an OpenAI Chat file ID as a Chat file part, and refuses an image file ID there before dispatch', async () => {
    const source = reviewed();
    const chat = routeOf(source, 'openai.chat-completions', 'openai.chat-completions', (providerId) => providerId === responses(source).owner);
    const decoded = (part: unknown) => decodeChatSdkRequest(decodeChatRequest({ model: chat.address.publicModelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize it.' }, part] }] }).request);
    const served = run(source);
    await served.engine.respond(chat.address, decoded({ type: 'file', file: { file_id: 'file-chat', filename: 'report.pdf' } }), executionContext());
    assert.deepEqual((served.calls[0]!.body['messages'] as { content: unknown[] }[])[0]!.content[1], { type: 'file', file: { file_id: 'file-chat' } });
    const refused = run(source);
    await assert.rejects(() => refused.engine.respond(chat.address, ask(chat.address.publicModelId, { type: 'input_image', source: { type: 'file_id', fileId: 'file-chat', provider: chat.owner } }), executionContext()),
      refusedFor('router.file_reference.incompatible_route'));
    assert.equal(refused.calls.length, 0);
  });

  it('refuses a reference whose one account is on a provider the caller excludes, before any factory', async () => {
    const source = reviewed();
    const route = responses(source);
    const { engine, calls, factories } = run(source);
    const context = { ...executionContext(), excludedProviders: [route.owner] };
    for (const owner of [undefined, route.owner]) {
      const request = ask(route.address.publicModelId, document(owner));
      await assert.rejects(() => engine.respond(route.address, request, context), CompiledProviderExcludedError);
      await assert.rejects(() => engine.countTokens(route.address, request, context), CompiledProviderExcludedError);
    }
    assert.equal(calls.length, 0);
    assert.equal(factories(), 0);
  });

  it('refuses a reference on a Group whose provider reads none, before any factory', async () => {
    const source = reviewed();
    const route = routeOf(source, 'openai.responses', 'google.generate-content', () => true);
    const { engine, calls, factories } = run(source);
    await assert.rejects(() => engine.respond(route.address, ask(route.address.publicModelId, document()), executionContext()), refusedFor('router.file_reference.incompatible_route'));
    await assert.rejects(() => engine.countTokens(route.address, ask(route.address.publicModelId, document()), executionContext()), refusedFor('router.file_reference.incompatible_route'));
    assert.equal(calls.length, 0);
    assert.equal(factories(), 0);
  });

  it('refuses a reference two accounts could hold, as a member or a fallback, ready or not, before any factory', async () => {
    const route = responses(reviewed());
    for (const source of [withSecondAccountMember(reviewed(), [route.groupId]), withSecondAccountFallback(reviewed(), route.groupId)]) {
      const { engine, calls, factories } = run(source, (id) => !id.endsWith(SECOND_ACCOUNT_SUFFIX));
      for (const owner of [undefined, route.owner]) {
        await assert.rejects(() => engine.respond(route.address, ask(route.address.publicModelId, document(owner)), executionContext()), refusedFor('router.file_reference.ambiguous_owner'));
        await assert.rejects(async () => { for await (const _event of engine.stream(route.address, { ...ask(route.address.publicModelId, document(owner)), stream: true }, executionContext())) { /* drain */ } }, refusedFor('router.file_reference.ambiguous_owner'));
        await assert.rejects(() => engine.countTokens(route.address, ask(route.address.publicModelId, document(owner)), executionContext()), refusedFor('router.file_reference.ambiguous_owner'));
      }
      assert.equal(calls.length, 0);
      assert.equal(factories(), 0);
    }
    // A stored prompt's file variable is a reference too, wherever the prompt rides.
    const prompted = run(withSecondAccountMember(reviewed(), [route.groupId]));
    const fileVariable = { report: { type: 'input_file', file_id: 'file-fixture' } };
    for (const promptRequest of [
      { ...ask(route.address.publicModelId), prompt: { id: 'pmpt_fixture', variables: fileVariable } },
      { ...ask(route.address.publicModelId), prompt: { id: 'pmpt_fixture', extensions: { 'openai.responses': { variables: fileVariable } } } },
      { ...ask(route.address.publicModelId), extensions: { 'openai.responses': { prompt: { id: 'pmpt_fixture', variables: fileVariable } } } },
    ] as CanonicalResponseRequest[]) {
      await assert.rejects(() => prompted.engine.respond(route.address, promptRequest, executionContext()), refusedFor('router.file_reference.ambiguous_owner'));
    }
    assert.equal(prompted.calls.length, 0);
    // A request with no file reference still fails over between the accounts.
    const { engine, calls } = run(withSecondAccountMember(reviewed(), [route.groupId]));
    await engine.respond(route.address, ask(route.address.publicModelId), executionContext());
    assert.equal(calls.length, 1);
  });

  // Each key of a pool is its own provider account, whether or not it can serve.
  const keyPools: readonly (readonly [string, TestCredentialPool, boolean])[] = [
    ['one key in a slot that holds no other', { keys: [{ candidateId: 'k1' }] }, true],
    ['two enabled keys', { keys: [{ candidateId: 'k1' }, { candidateId: 'k2' }] }, false],
    ['one enabled key and one disabled', { keys: [{ candidateId: 'k1' }, { candidateId: 'k2', enabled: false }] }, false],
    ['one key in a slot that holds others', { pooled: true, keys: [{ candidateId: 'k1' }] }, true],
  ];

  const clientHeldState = (model: string): CanonicalResponseRequest => ({ model, input: [
    { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], encryptedContent: 'fixture-encrypted-state' },
    { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', callId: 'caller', output: 'result' },
  ] });


  it('refuses a reference when the call has more than one key that could own it, and admits it with exactly one', async () => {
    const route = responses(reviewed());
    for (const [name, pool, admitted] of keyPools) {
      const log: TestCredentialLog = { listed: [], signed: [] };
      const { engine, calls, factories } = run(reviewed(), undefined, testCandidateAuthentication(() => pool, log));
      const request = ask(route.address.publicModelId, document());
      if (admitted) {
        await engine.respond(route.address, request, executionContext());
        assert.equal(calls.length, 1, name);
        assert.equal(log.signed.length, 1, name);
        assert.ok(log.signed[0]!.endsWith(':k1'), name);
        continue;
      }
      await assert.rejects(() => engine.respond(route.address, request, executionContext()), refusedFor('router.file_reference.ambiguous_owner'), name);
      await assert.rejects(async () => { for await (const _event of engine.stream(route.address, { ...request, stream: true }, executionContext())) { /* drain */ } }, refusedFor('router.file_reference.ambiguous_owner'), name);
      await assert.rejects(() => engine.countTokens(route.address, request, executionContext()), refusedFor('router.file_reference.ambiguous_owner'), name);
      assert.equal(calls.length, 0, name);
      assert.equal(factories(), 0, name);
      assert.deepEqual(log.signed, [], name);
      // The same call without a reference is served by the first enabled key.
      await engine.respond(route.address, ask(route.address.publicModelId), executionContext());
      assert.equal(log.signed.length, 1, name);
    }
  });

  it('refuses client-held provider state when the call has more than one key that could own it, and admits it with exactly one', async () => {
    const route = responses(reviewed());
    const held = clientHeldState(route.address.publicModelId);
    const unlisted = run(reviewed());
    await unlisted.engine.respond(route.address, held, executionContext());
    assert.equal(unlisted.calls.length, 1, 'a host that lists no keys has one credential for the state');
    for (const [name, pool, admitted] of keyPools) {
      const log: TestCredentialLog = { listed: [], signed: [] };
      const { engine, calls, factories } = run(reviewed(), undefined, testCandidateAuthentication(() => pool, log));
      if (admitted) {
        await engine.respond(route.address, held, executionContext());
        assert.equal(calls.length, 1, name);
        assert.equal(log.signed.length, 1, name);
        continue;
      }
      await assert.rejects(() => engine.respond(route.address, held, executionContext()), (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'UnsupportedRequest' && error.publicReason === 'continuation-state-unavailable', name);
      assert.equal(calls.length, 0, name);
      assert.equal(factories(), 0, name);
      assert.deepEqual(log.signed, [], name);
    }
  });

  // A Code Interpreter container mounts files by ID: canonically, or as raw
  // tools in the request's Responses extension, which reach the wire as given.
  const interpreter = (source: CompiledProviderConfiguration) => {
    const group = source.deploymentGroups.find((candidate) => candidate.publicModelId.startsWith('aa/') && candidate.clientDialectId === 'openai.responses'
      && candidate.deploymentIds.length === 1 && candidate.capabilities.includes('tools.code-interpreter'))!;
    return { groupId: group.groupId, address: { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: group.publicModelId } as const };
  };
  const WIRE_TOOL = { type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-data'] } };
  const CONTAINERS = [
    { name: 'a canonical container', path: '$.tools[0].container.fileIds[0]',
      request: (model: string) => ({ model, input: 'Chart the data.', tools: [{ type: 'code_interpreter', container: { type: 'auto', fileIds: ['file-data'] } }] }) as CanonicalResponseRequest },
    { name: 'a raw extension tool', path: '$.extensions.openai.responses.tools[0].container.file_ids[0]',
      request: (model: string) => ({ model, input: 'Chart the data.', extensions: { 'openai.responses': { tools: [WIRE_TOOL] } } }) as CanonicalResponseRequest },
  ] as const;
  const RESPONSES_STREAM = (model: string) => {
    const response = { id: 'resp_files', object: 'response', created_at: 1, model, status: 'completed', output: [{ type: 'message', id: 'msg_files', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    return new Response([
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 1, response })}\n\n`,
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  /** A Responses upstream that answers 503 to the calls `failing` names (by order), streams when asked, and records each call. */
  function interpreterUpstream(source: CompiledProviderConfiguration, failing: ReadonlySet<number> = new Set()) {
    const calls: { body: Record<string, unknown>; authorization: string | null }[] = [];
    let factories = 0;
    const engine = new CompiledGroupEngine(source, reviewedOptions(() => { factories += 1; }), { ...enginePorts(), fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ body, authorization: new Headers(init?.headers).get('authorization') });
      if (failing.has(calls.length)) return Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 });
      return body['stream'] === true ? RESPONSES_STREAM('upstream') : Response.json({ id: 'resp_files', object: 'response', created_at: 1, model: 'upstream', status: 'completed', output: [{ type: 'message', id: 'msg_files', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    } });
    return { engine, calls, factories: () => factories };
  }
  const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };

  for (const container of CONTAINERS) {
    it(`serves ${container.name}'s files on the one account a Group reaches, buffered and streamed`, async () => {
      const source = reviewed();
      const route = interpreter(source);
      const { engine, calls } = interpreterUpstream(source);
      await engine.respond(route.address, container.request(route.address.publicModelId), executionContext());
      await drain(engine.stream(route.address, { ...container.request(route.address.publicModelId), stream: true }, executionContext()));
      assert.equal(calls.length, 2);
      for (const call of calls) assert.deepEqual(call.body['tools'], [WIRE_TOOL]);
      assert.equal(calls[1]!.body['stream'], true);
    });

    it(`refuses ${container.name}'s files when two accounts could hold them, as a member or a fallback, naming the tool field, before any factory`, async () => {
      const route = interpreter(reviewed());
      const refused = (error: unknown) => refusedFor('router.file_reference.ambiguous_owner')(error) && (error as CompiledFidelityRefusal).issues[0]!.path === container.path;
      for (const source of [withSecondAccountMember(reviewed(), [route.groupId]), withSecondAccountFallback(reviewed(), route.groupId)]) {
        // The first account would fail, so the request would otherwise move to the second.
        const { engine, calls, factories } = interpreterUpstream(source, new Set([1]));
        await assert.rejects(() => engine.respond(route.address, container.request(route.address.publicModelId), executionContext()), refused);
        await assert.rejects(() => drain(engine.stream(route.address, { ...container.request(route.address.publicModelId), stream: true }, executionContext())), refused);
        await assert.rejects(() => engine.countTokens(route.address, container.request(route.address.publicModelId), executionContext()), refused);
        assert.equal(calls.length, 0);
        assert.equal(factories(), 0);
      }
    });
  }

  it('retries and falls back with Code Interpreter files only within the account that holds them', async () => {
    const route = interpreter(reviewed());
    const ask = CONTAINERS[0].request(route.address.publicModelId);
    // A second member on the same account: a retry after a failure may use it.
    const sameAccount = withSecondAccountMember(reviewed(), [route.groupId], () => ({}));
    const retried = interpreterUpstream(sameAccount, new Set([1]));
    let receipt: CompiledServingReceipt | undefined;
    await retried.engine.respond(route.address, ask, { ...executionContext(), onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } });
    assert.equal(retried.calls.length, 2);
    for (const call of retried.calls) assert.deepEqual(call.body['tools'], [WIRE_TOOL]);
    assert.equal(new Set(retried.calls.map((call) => call.authorization)).size, 1, 'both attempts use the one credential');
    const firstDeployment = receipt !== undefined && receipt.kind === undefined ? receipt.serving.deploymentId : undefined;
    assert.ok(firstDeployment !== undefined);
    // A fallback Group on the same account may serve them too.
    const fallback = interpreterUpstream(withFallbackCopy(reviewed(), route.groupId, () => ({})), new Set([1]));
    await fallback.engine.respond(route.address, ask, executionContext());
    assert.equal(fallback.calls.length, 2);
    for (const call of fallback.calls) assert.deepEqual(call.body['tools'], [WIRE_TOOL]);
  });
});

describe('provider key pools', () => {
  type KeyFailure = {
    readonly status: number;
    readonly subkind: 'RateLimit' | 'Authentication' | 'PermissionDenied' | 'BadRequest' | 'ServiceUnavailable';
    readonly invalidResponse?: true;
    readonly credentialFault?: true;
    readonly retryAfterMs?: number;
    /** What the upstream's error names, where it is not the synthetic provider. */
    readonly names?: { readonly provider: string; readonly providerCode: string };
  };
  /** What a synthetic provider does with one signed call; `afterFirstEvent` fails a stream once it has sent an event, and `no-event` ends a stream before it sends one. */
  type KeyOutcome = 'success' | 'tool-call' | 'timeout' | 'transport-error' | 'no-event' | KeyFailure | { readonly afterFirstEvent: KeyFailure };

  const RATE_LIMITED: KeyFailure = { status: 429, subkind: 'RateLimit' };
  const INVALID_KEY: KeyFailure = { status: 401, subkind: 'Authentication' };
  const UNAVAILABLE: KeyFailure = { status: 503, subkind: 'ServiceUnavailable' };

  const EVERY_CLASS = ['rate-limited', 'provider-unavailable', 'timeout', 'transport-error'] as const;
  type FailureClass = (typeof EVERY_CLASS)[number];

  /** Outcomes by signature, `deployment:key`; a host that lists no keys signs as `deployment:`. Anything unnamed succeeds. */
  function outcomes(table: Readonly<Record<string, KeyOutcome>>): (signature: string) => KeyOutcome {
    return (signature) => table[signature] ?? 'success';
  }

  function failure(outcome: KeyFailure, model: string): RouterError {
    return new RouterError({
      kind: 'Provider', subkind: outcome.subkind, statusCode: outcome.status, provider: 'synthetic-provider', model, message: `HTTP ${outcome.status}`, ...outcome.names,
      ...(outcome.invalidResponse === true ? { invalidResponse: true } : {}), ...(outcome.credentialFault === true ? { credentialFault: true } : {}),
      ...(outcome.retryAfterMs === undefined ? {} : { retryAfterMs: outcome.retryAfterMs }),
    });
  }

  /** A provider that signs every call through the route's authorizer and behaves as the signing key is scripted to. */
  function keyedProvider(
    input: CompiledProviderFactoryInput, outcomeOf: (signature: string) => KeyOutcome, dispatched: string[],
    analyzed?: (request: CanonicalResponseRequest) => void,
  ): ProviderClient {
    const dispatch = async (request: CanonicalResponseRequest, context: CanonicalRequestContext) => {
      const headers = await input.authorize({ method: 'POST', url: 'https://synthetic.invalid/v1', headers: {}, body: '' }, { signal: context.signal, registerSensitiveValues: () => {} });
      const signature = `${input.deployment.deploymentId}:${headers[TEST_CANDIDATE_HEADER] ?? ''}`;
      dispatched.push(signature);
      const call = dispatched.length;
      context.captureRawEvent?.({ sentBy: signature });
      const outcome = outcomeOf(signature);
      if (outcome === 'timeout') throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-provider', model: request.model, message: 'timeout' });
      if (outcome === 'transport-error') throw new NetworkError({ kind: 'Network', subkind: 'Other', provider: 'synthetic-provider', model: request.model, message: 'connection reset' });
      if (typeof outcome === 'object' && !('afterFirstEvent' in outcome)) throw failure(outcome, request.model);
      return { call, signature, toolCall: outcome === 'tool-call', empty: outcome === 'no-event', late: typeof outcome === 'object' ? outcome.afterFirstEvent : undefined };
    };
    const result = (model: string, call: number, toolCall: boolean): CanonicalResponse => ({
      ...response(model), id: `resp_${input.deployment.deploymentId}_call_${call}`,
      ...(toolCall ? {
        output: [{ type: 'function_call', id: 'tool-item', assistantMessageId: 'assistant', callId: `call-${call}`, callIdSource: 'provider', name: 'lookup', arguments: '{}' }],
        termination: { reason: 'tool_calls' },
      } : {}),
    });
    return defineProvider({
      name: 'synthetic-provider', capabilities: [] as const,
      ...(analyzed === undefined ? {} : {
        analyzeRequest: ((request, policy = 'strict') => {
          analyzed(request);
          return { policy, fidelity: 'native', issues: [], degradations: [], features: new Set() };
        }) satisfies NonNullable<ProviderClient['analyzeRequest']>,
      }),
      async chat(request: ChatRequest): Promise<ChatResponse> {
        return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      },
      async invoke(request: CanonicalResponseRequest, context: CanonicalRequestContext) {
        const { call, toolCall } = await dispatch(request, context);
        return { responses: [toolCall ? result(request.model, call, true) : response(request.model)], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
      async *streamEvents(request: CanonicalResponseRequest, context: CanonicalRequestContext) {
        const { call, signature, empty, late, toolCall } = await dispatch(request, context);
        if (empty) return;
        // Names the deployment and the provider call that produced it, never the key.
        const id = `resp_${input.deployment.deploymentId}_call_${call}`;
        yield {
          responseIndex: 0, inputIndex: 0, candidateIndex: 0,
          event: { type: 'response.created', sequenceNumber: 0, responseId: id, response: { ...response(request.model), id, status: 'in_progress', completedAt: null, output: [] } },
        };
        context.captureRawEvent?.({ sentBy: signature, after: 'its first event' });
        if (late !== undefined) throw failure(late, request.model);
        yield {
          responseIndex: 0, inputIndex: 0, candidateIndex: 0,
          event: { type: 'response.completed', sequenceNumber: 1, responseId: id, response: result(request.model, call, toolCall) },
        };
      },
      async countInputTokens(request: CanonicalResponseRequest, context: CanonicalRequestContext) {
        await dispatch(request, context);
        return 7;
      },
    });
  }

  /** A fallback Group: its deployments, the classes its own rule leads on from, and the Groups that rule names, in order. */
  type FallbackGroup = { readonly members: readonly string[]; readonly on?: readonly FailureClass[]; readonly then?: readonly FallbackGroup[] };

  /**
   * A root Group of sibling deployments under the ordered strategy, which
   * walks them in authored order. `classes` are the failure classes the Group
   * retries within itself.
   */
  function keyedGroups(input: {
    readonly source?: CompiledProviderConfiguration;
    readonly members?: readonly string[];
    readonly classes?: readonly FailureClass[];
    readonly maxTotalNativeAttempts?: number;
    readonly memberAttemptLimit?: number;
    /** The fallback Group's own deployment, or a list of its deployments, any of which the root Group may hold too. */
    readonly fallback?: string | readonly string[];
    /** The attempt ceiling of a fallback Group given as a list, where it is authored below its strategy's. */
    readonly fallbackAttempts?: number;
    /** The failure classes that lead to the fallback Group: a timeout and an unavailable provider unless it names others. */
    readonly fallbackOn?: readonly FailureClass[];
    /**
     * Fallback Groups in a line after the root: each is the fallback of the one
     * before it, on the classes `on` names (`fallbackOn` unless it names others).
     */
    readonly chain?: readonly Omit<FallbackGroup, 'then'>[];
    /** The Groups the root's rule names, in order, each with the Groups its own rule names. */
    readonly tree?: readonly FallbackGroup[];
  } = {}): CompiledProviderConfiguration {
    const { classes = EVERY_CLASS, fallback, fallbackAttempts, fallbackOn = ['timeout', 'provider-unavailable'], chain, tree: _tree, ...shape } = input;
    const tree = input.tree ?? chain?.reduceRight<readonly FallbackGroup[]>((then, link) => [{ ...link, then }], []);
    const strategy: RoutingStrategy = {
      ...ORDERED, withinGroupRetryableFailureClasses: [...EVERY_CLASS], fallbackEligibleFailureClasses: [...EVERY_CLASS],
    };
    const routed = routedGroups(strategy, typeof fallback === 'string' ? { ...shape, fallback } : shape);
    const root = routed.deploymentGroups[0]!;
    let fallbacks = routed.deploymentGroups.slice(1);
    let deployments = routed.deployments;
    let requestAttempts = root.routing.maxRequestNativeAttempts;
    if (fallback !== undefined && typeof fallback !== 'string') {
      const ceiling = fallbackAttempts ?? Math.min(fallback.length, strategy.maximumNativeAttempts);
      fallbacks = [{
        ...root, groupId: 'synthetic-fourth-fallback', publicModelId: 'synthetic-fourth-fallback',
        deploymentIds: [...fallback], totalNativeAttemptCeiling: ceiling, routing: { ...root.routing, maxTotalNativeAttempts: ceiling },
      }];
      deployments = [...deployments, ...fallback.filter((id) => !root.deploymentIds.includes(id)).map((deploymentId) => ({ ...deployments[0]!, deploymentId }))];
      requestAttempts = root.totalNativeAttemptCeiling + ceiling;
    }
    let rootTargets = fallbacks.map((group) => group.groupId);
    if (tree !== undefined) {
      fallbacks = [];
      /** Adds a Group ahead of the Groups its rule names, and answers the attempts a request may spend from it on. */
      const add = (node: FallbackGroup): { readonly groupId: string; readonly attempts: number } => {
        const ceiling = Math.min(node.members.length, strategy.maximumNativeAttempts);
        const place = fallbacks.push(root);
        const groupId = `synthetic-fallback-${place}`;
        const targets = (node.then ?? []).map(add);
        const attempts = targets.reduce((sum, target) => sum + target.attempts, ceiling);
        fallbacks[place - 1] = {
          ...root, groupId, publicModelId: groupId, deploymentIds: [...node.members], totalNativeAttemptCeiling: ceiling,
          routing: {
            ...root.routing, maxTotalNativeAttempts: ceiling,
            ...(targets.length === 0 ? {} : {
              fallbackRules: (node.on ?? fallbackOn).map((failureClassId) => ({ failureClassId, fallbackGroupIds: targets.map((target) => target.groupId) })),
              maxRequestNativeAttempts: attempts,
            }),
          },
        };
        return { groupId, attempts };
      };
      const targets = tree.map(add);
      rootTargets = targets.map((target) => target.groupId);
      requestAttempts = targets.reduce((sum, target) => sum + target.attempts, root.totalNativeAttemptCeiling);
      const known = new Set(deployments.map((deployment) => deployment.deploymentId));
      for (const deploymentId of fallbacks.flatMap((group) => group.deploymentIds)) {
        if (known.has(deploymentId)) continue;
        known.add(deploymentId);
        deployments = [...deployments, { ...deployments[0]!, deploymentId }];
      }
    }
    const fallbackRules = fallbackOn.map((failureClassId) => ({ failureClassId, fallbackGroupIds: rootTargets }));
    return reseal(routed, [{
      ...root,
      routing: {
        ...root.routing, withinGroupRetryableFailureClasses: [...classes],
        ...(fallbacks.length === 0 ? {} : { fallbackRules, maxRequestNativeAttempts: requestAttempts! }),
      },
    }, ...fallbacks], deployments, routed.projectionContracts, [strategy]);
  }

  /** An engine over `source`; `built` lists the deployment of every provider a factory built, `dispatched` every signed provider call. */
  function keyedEngine(
    source: CompiledProviderConfiguration,
    authentication: CompiledAuthenticationResolver,
    outcomeOf: (signature: string) => KeyOutcome = () => 'success',
    ports: Partial<CompiledEnginePorts> = {},
    adapterSnapshot?: AdapterRegistrySnapshot,
    analyzed?: (request: CanonicalResponseRequest) => void,
  ) {
    const built: string[] = [];
    const dispatched: string[] = [];
    const base = options(source, (input) => {
      built.push(input.deployment.deploymentId);
      return keyedProvider(input, outcomeOf, dispatched, analyzed);
    }, adapterSnapshot);
    const engine = new CompiledGroupEngine(source, {
      ...base,
      routingStrategies: {
        routingStrategyRegistryContentDigest: base.routingStrategies.routingStrategyRegistryContentDigest,
        get: (id, version) => source.routingStrategies.find((strategy) => strategy.routingStrategyId === id && strategy.routingStrategyVersion === version),
      },
    }, { continuationStore: createInMemoryContinuationLeaseStore(), ...ports, authentication });
    return { engine, built, dispatched };
  }

  /** A host that lists no keys: one credential per deployment, resolved as today. */
  function unlistedAuthentication(resolved: string[] = []): CompiledAuthenticationResolver {
    return {
      resolve: ({ deployment }) => {
        resolved.push(deployment.deploymentId);
        return async (request) => ({ ...request.headers });
      },
      isReady: () => true,
    };
  }

  function credentialLog(): TestCredentialLog {
    return { listed: [], signed: [] };
  }

  async function drain(events: AsyncIterable<unknown>): Promise<void> {
    for await (const _event of events) { /* drain */ }
  }

  describe('the keys a host lists', () => {
    it('keeps credential resolution as it is for a host that lists none', async () => {
      const source = keyedGroups();
      const resolved: string[] = [];
      const tracker = createHealthTracker();
      const { engine, dispatched } = keyedEngine(source, unlistedAuthentication(resolved), outcomes({ 'A:': 'timeout' }), { health: tracker });
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(dispatched, ['A:', 'B:']);
      assert.deepEqual(resolved, ['A', 'B'], 'one credential resolution for each routed deployment');
    });



    it('treats a deployment with no enabled key for the call as not ready, and never falls back to the unscoped credential', async () => {
      for (const unusable of [[{ candidateId: 'off-one', enabled: false }, { candidateId: 'off-two', enabled: false }], []] as const) {
        const log = credentialLog();
        const everywhere = { value: false };
        const pool = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => everywhere.value || deployment.deploymentId === 'A' ? { keys: unusable } : { keys: [{ candidateId: 'k1' }] };
        const { engine, built } = keyedEngine(keyedGroups(), testCandidateAuthentication(pool, log));
        await engine.respond(ADDRESS, REQUEST, executionContext());
        assert.deepEqual(log.signed, ['B:k1']);
        assert.deepEqual(engine.admittingDeploymentIds(ADDRESS, REQUEST), ['A', 'B']);
        assert.deepEqual(engine.admittingDeploymentIds(ADDRESS, REQUEST, {}), ['B']);
        assert.deepEqual(built, ['B'], 'no provider is built for the deployment without a usable key');
        everywhere.value = true;
        await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()), (error: unknown) => error instanceof CompiledGroupError
          && error.kind === 'NotFound' && /no credential-ready deployment/.test(error.message));
        assert.deepEqual(log.signed, ['B:k1']);
        // Inventory has no call, so it still reads the host's own readiness answer.
        assert.deepEqual(engine.readyDeploymentIds(), ['A', 'B']);
      }
    });

    it('refuses a malformed listing before any provider is built', async () => {
      const key = { candidateId: 'k1', healthGeneration: 0, origin: 'global', enabled: true, authorizer: () => async () => ({}) };
      const listing = { strategy: 'fill-first', pooled: true, candidates: [key] };
      const vanishing: unknown[] = [key, { ...key, candidateId: 'k2' }];
      Object.defineProperty(vanishing, 0, { get: () => { Reflect.deleteProperty(vanishing, 1); return key; } });
      const malformed: readonly (readonly [string, unknown])[] = [
        ['not an object', 'fill-first'],
        ['a Promise', Promise.resolve(listing)],
        ['an unknown strategy', { ...listing, strategy: 'least-used' }],
        ['a pooled flag that is not a boolean', { ...listing, pooled: 'yes' }],
        ['candidates that are not an array', { ...listing, candidates: { 0: key, length: 1 } }],
        ['two keys in a slot that is not pooled', { ...listing, pooled: false, candidates: [key, { ...key, candidateId: 'k2' }] }],
        ['a repeated id', { ...listing, candidates: [key, { ...key }] }],
        ['an empty id', { ...listing, candidates: [{ ...key, candidateId: '' }] }],
        ['an enabled key without an authorizer', { ...listing, candidates: [{ ...key, authorizer: undefined }] }],
        ['an enabled flag that is not a boolean', { ...listing, candidates: [{ ...key, enabled: 1 }] }],
        ['a negative generation', { ...listing, candidates: [{ ...key, healthGeneration: -1 }] }],
        ['a fractional generation', { ...listing, candidates: [{ ...key, healthGeneration: 0.5 }] }],
        ['an unknown origin', { ...listing, candidates: [{ ...key, origin: 'shared' }] }],
        ['a workspace\'s own key after a global one', { ...listing, candidates: [key, { ...key, candidateId: 'k2', origin: 'workspace' }] }],
        ['a hole', { ...listing, candidates: Object.assign(new Array(2), [key]) }],
        ['an entry whose getter removes the entry after it', { ...listing, candidates: vanishing }],
      ];
      for (const [name, value] of malformed) {
        const authentication = { ...unlistedAuthentication(), candidates: () => value } as unknown as CompiledAuthenticationResolver;
        const { engine, built } = keyedEngine(keyedGroups({ members: ['A'] }), authentication);
        await assert.rejects(() => engine.respond(ADDRESS, REQUEST, executionContext()), TypeError, name);
        assert.deepEqual(built, [], name);
      }
      const { engine, dispatched } = keyedEngine(keyedGroups({ members: ['A'] }), { ...unlistedAuthentication(), candidates: () => listing } as unknown as CompiledAuthenticationResolver);
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(dispatched, ['A:'], 'the well-formed listing the cases vary is served');
    });

  });

  describe('state that names a deployment and no key', () => {
    const toolTurn: CanonicalResponseRequest = { ...REQUEST, input: [
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'caller', output: 'result' },
    ] };
    /** A store whose lookups find a lease naming deployment B, from the lookup numbered `from` on. */
    function leaseStore(from: number): ContinuationLeaseStore {
      let lookups = 0;
      return {
        async put() {}, async consume() {},
        async resolve(lookup) {
          if (++lookups < from) return [];
          return [{
            schemaVersion: 1, leaseId: 'held', ownerKey: lookup.ownerKey, publicModelGroup: lookup.publicModelGroup,
            target: { originDeploymentId: 'B', providerProfileId: 'synthetic-provider', provider: 'synthetic-provider', continuationDomain: 'B', model: 'synthetic-one-upstream-model' },
            reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'caller' }], createdAt: 1, expiresAt: 10_000,
          }];
        },
      };
    }
    const unavailableLease = (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'router.continuation.affinity_unavailable';

    it('refuses a receipt for a deployment whose slot is pooled, though the call has one key', async () => {
      const log = credentialLog();
      const slot = { pooled: false };
      const { engine, built } = keyedEngine(keyedGroups({ members: ['A'] }), testCandidateAuthentication(() => ({ pooled: slot.pooled, keys: [{ candidateId: 'k1' }] }), log));
      let receipt: CompiledServingReceipt | undefined;
      await engine.respond(ADDRESS, REQUEST, { ...executionContext(), onServingReceipt: (value) => { receipt = value; } });
      const pinned = { ...executionContext(), requiredServingReceipt: receipt! };
      await engine.respond(ADDRESS, REQUEST, pinned);
      assert.deepEqual(log.signed, ['A:k1', 'A:k1'], 'the receipt is honoured while the slot holds one key');
      slot.pooled = true;
      const factories = built.length;
      const unavailable = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound' && error.message.endsWith('compiled continuation target deployment is unavailable');
      await assert.rejects(() => engine.respond(ADDRESS, REQUEST, pinned), unavailable);
      await assert.rejects(() => drain(engine.stream(ADDRESS, { ...REQUEST, stream: true }, pinned)), unavailable);
      await assert.rejects(() => engine.countTokens(ADDRESS, REQUEST, pinned), unavailable);
      assert.equal(log.signed.length, 2);
      assert.equal(built.length, factories, 'no provider is built for the refused pin');
      // The same call without the pin is served by its one key.
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.equal(log.signed.length, 3);
    });

    for (const [found, from] of [['at admission', 1], ['only at the provider walk\'s own lookup', 2]] as const) {
      it(`refuses a lease for a deployment whose slot is pooled, found ${found}`, async () => {
        const base = compiled(true, undefined, true);
        for (const pooled of [false, true]) {
          const log = credentialLog();
          const { engine, built } = keyedEngine(
            keyedGroups({ source: base }),
            testCandidateAuthentication(({ deployment }) => ({ pooled: pooled && deployment.deploymentId === 'B', keys: [{ candidateId: 'k1' }] }), log),
            undefined, { continuationStore: leaseStore(from) }, adapterRegistry(undefined, true),
          );
          if (pooled) {
            await assert.rejects(() => engine.respond(ADDRESS, toolTurn, executionContext()), unavailableLease);
            await assert.rejects(() => drain(engine.stream(ADDRESS, { ...toolTurn, stream: true }, executionContext())), unavailableLease);
            assert.deepEqual(log.signed, []);
            if (from === 1) assert.deepEqual(built, []);
          } else {
            await engine.respond(ADDRESS, toolTurn, executionContext());
            assert.deepEqual(log.signed, ['B:k1'], 'the lease pins its deployment while the slot holds one key');
          }
        }
      });
    }
  });

  describe('credential affinity for hosted custom models', () => {
    for (const mode of ['buffered', 'streamed'] as const) {
      it(`resumes a ${mode} turn on the key that served after a bounded retry`, async () => {
        const source = keyedGroups({
          source: compiled(true, undefined, true), members: ['A'],
          memberAttemptLimit: 2, maxTotalNativeAttempts: 2,
        });
        const now = () => 1_000;
        const backing = createInMemoryContinuationLeaseStore({ now });
        const stored: { lease?: ProviderContinuationLease; receipt?: CompiledServingReceipt } = {};
        const continuationStore: ContinuationLeaseStore = {
          resolve: (lookup) => backing.resolve(lookup),
          consume: async () => {}, // Let the test exercise both replay entry points on one turn.
          put: async (lease) => { await backing.put(lease); stored.lease = lease; },
        };
        const primary = { candidateId: 'first' };
        const serving = { candidateId: 'ambient', origin: 'environment' as const, credentialVersion: 'fixture-original' };
        let outcome: KeyOutcome = 'tool-call';
        let servingKey: TestCredentialPool['keys'][number] = serving;
        let primaryLimited = true;
        const providerPool = testCandidateAuthentication((_identity, workspace) => ({
          strategy: 'rotate', pooled: true, keys: workspace === 'foreign' ? [primary] : [primary, servingKey],
        }));
        const { engine, dispatched } = keyedEngine(source, { ...providerPool, credentialAffinity: () => true }, (signature) => (
          primaryLimited && signature.endsWith(':first') ? RATE_LIMITED : outcome
        ), { now, continuationStore }, adapterRegistry(undefined, true));
        const initial = { ...REQUEST, tools: [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }] };
        const capture = { ...executionContext(), onServingReceipt: (receipt: CompiledServingReceipt) => { stored.receipt = receipt; } };
        let opened: CanonicalResponse | undefined;
        if (mode === 'streamed') {
          for await (const { event } of engine.stream(ADDRESS, { ...initial, stream: true }, capture)) {
            if (event.type !== 'response.completed') continue;
            opened = event.response;
            assert.ok(stored.lease?.credentialAffinity, 'the terminal tool frame is already pinned');
          }
        } else {
          opened = (await engine.respond(ADDRESS, initial, capture)).responses[0];
        }
        assert.deepEqual(dispatched.splice(0), ['A:first', 'A:ambient']);
        assert.ok(opened !== undefined && stored.receipt !== undefined && stored.receipt.kind !== 'provider-managed');
        assert.ok(stored.lease?.credentialAffinity);
        assert.equal(stored.lease.credentialAffinity, stored.receipt.serving.credentialAffinity);
        const call = opened.output[0];
        assert.ok(call?.type === 'function_call');
        const followUp: CanonicalResponseRequest = { ...REQUEST, input: [
          call, { type: 'function_call_output', callId: call.callId, output: 'finished' },
        ] };
        const root = continuationRoot({ kind: 'group', group: engine.all().find(({ publicModelId }) => publicModelId === ADDRESS.publicModelId)! });
        const records = createInMemoryResponseContinuationStore({ now });
        const record = canonicalResponseHistoryRecord({
          now, ttlMs: 100, owner: capture.ownerKey, root, receipt: stored.receipt, input: [],
          response: { id: opened.id, output: opened.output },
        });
        assert.ok(record !== undefined);
        await records.put(record);
        const retained = canonicalResponseHistory(await records.get(opened.id, capture.ownerKey), now, capture.ownerKey, root, opened.id);
        assert.ok(retained !== undefined);
        const pinned = { ...executionContext(), requiredServingReceipt: retained.receipt };
        outcome = 'success';
        primaryLimited = false;
        await engine.respond(ADDRESS, REQUEST, executionContext());
        await engine.respond(ADDRESS, REQUEST, executionContext());
        assert.deepEqual(dispatched.splice(0), ['A:ambient', 'A:first'], 'fresh calls continue rotating the pool');
        await engine.respond(ADDRESS, followUp, executionContext());
        await drain(engine.stream(ADDRESS, { ...REQUEST, stream: true }, pinned));
        assert.deepEqual(dispatched.splice(0), ['A:ambient', 'A:ambient']);

        assert.ok(retained.receipt.kind !== 'provider-managed');
        const conflicting = { ...retained.receipt, serving: { ...retained.receipt.serving, credentialAffinity: `sha256:${'1'.repeat(64)}` } };
        await assert.rejects(() => engine.respond(ADDRESS, followUp, { ...pinned, requiredServingReceipt: conflicting }),
          (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'router.continuation.affinity_conflict');
        assert.deepEqual(dispatched, [], 'a receipt and lease must name the same credential');

        outcome = RATE_LIMITED;
        await assert.rejects(() => engine.respond(ADDRESS, followUp, executionContext()),
          (error: unknown) => extractRouterErrorData(error)?.kind === 'Provider');
        assert.deepEqual(dispatched.splice(0), ['A:ambient'], 'a continuation failure tries no alternative key');
        outcome = 'success';

        for (const replacement of [
          { ...serving, credentialVersion: 'fixture-replaced' },
          { ...serving, healthGeneration: 1 },
          { ...serving, enabled: false },
        ]) {
          servingKey = replacement;
          await assert.rejects(() => engine.respond(ADDRESS, followUp, executionContext()),
            (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'router.continuation.affinity_unavailable');
          await assert.rejects(() => engine.respond(ADDRESS, REQUEST, pinned), { kind: 'NotFound' });
        }
        servingKey = serving;
        await assert.rejects(() => engine.respond(ADDRESS, REQUEST, { ...pinned, credentialScope: 'foreign' }), { kind: 'NotFound' });
        assert.deepEqual(dispatched, []);
      });
    }
  });

  describe('moving to a deployment\'s next key', () => {
    const ACCOUNT_REFUSED: KeyFailure = { status: 402, subkind: 'BadRequest' };
    const TWO_KEYS: TestCredentialPool = { keys: [{ candidateId: 'k1' }, { candidateId: 'k2' }] };
    /** Deployment A holds two keys and every other deployment one. */
    const twoKeysOnA = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => deployment.deploymentId === 'A' ? TWO_KEYS : { keys: [{ candidateId: 'k1' }] };
    /** The caller received the provider's own refusal with this status, not a router guard error. */
    const refusedWith = (status: number) => (error: unknown) => {
      const data = extractRouterErrorData(error);
      return data?.kind === 'Provider' && data.statusCode === status;
    };




    it('moves keys only on a failure class the Group retries within itself', async () => {
      const signedFor = async (classes: readonly FailureClass[], refused: KeyFailure) => {
        const log = credentialLog();
        const { engine } = keyedEngine(keyedGroups({ classes }), testCandidateAuthentication(twoKeysOnA, log), outcomes({ 'A:k1': refused }));
        await engine.respond(ADDRESS, REQUEST, executionContext()).then(
          () => { assert.equal(log.signed.length, 2, 'served only after a move'); },
          (error: unknown) => { assert.ok(refusedWith(refused.status)(error)); },
        );
        return log.signed;
      };
      // A refused credential is in the provider-unavailable class; a rate limit has its own.
      const withoutRateLimits = EVERY_CLASS.filter((entry) => entry !== 'rate-limited');
      assert.deepEqual(await signedFor(withoutRateLimits, RATE_LIMITED), ['A:k1']);
      assert.deepEqual(await signedFor(withoutRateLimits, INVALID_KEY), ['A:k1', 'A:k2']);
      const withoutUnavailable = EVERY_CLASS.filter((entry) => entry !== 'provider-unavailable');
      assert.deepEqual(await signedFor(withoutUnavailable, INVALID_KEY), ['A:k1']);
      assert.deepEqual(await signedFor(withoutUnavailable, RATE_LIMITED), ['A:k1', 'A:k2']);
      assert.deepEqual(await signedFor([], RATE_LIMITED), ['A:k1']);
      assert.deepEqual(await signedFor([], INVALID_KEY), ['A:k1']);
    });

    it('leaves a deployment\'s other keys alone when the failure is not about the key', async () => {
      const observe = async (outcome: KeyOutcome) => {
        const log = credentialLog();
        const { engine, built } = keyedEngine(keyedGroups(), testCandidateAuthentication(() => TWO_KEYS, log), outcomes({ 'A:k1': outcome }));
        await engine.respond(ADDRESS, REQUEST, executionContext()).catch(() => {});
        return { signed: log.signed, built };
      };
      // The deployment failed: the next deployment is tried, with its own first key.
      for (const outcome of [UNAVAILABLE, 'timeout', 'transport-error'] as const) {
        assert.deepEqual(await observe(outcome), { signed: ['A:k1', 'B:k1'], built: ['A', 'B'] }, JSON.stringify(outcome));
      }
      // The request or the response was at fault: nothing else is tried.
      for (const outcome of [{ status: 400, subkind: 'BadRequest' }, { ...INVALID_KEY, invalidResponse: true }] as const) {
        assert.deepEqual(await observe(outcome), { signed: ['A:k1'], built: ['A', 'B'] }, JSON.stringify(outcome));
      }
    });

    it('moves on every failure that is about the key', async () => {
      const aboutTheKey: readonly KeyFailure[] = [
        RATE_LIMITED, INVALID_KEY, ACCOUNT_REFUSED,
        { status: 412, subkind: 'BadRequest' },
        { status: 403, subkind: 'PermissionDenied' },
        { status: 400, subkind: 'BadRequest', credentialFault: true },
      ];
      for (const refused of aboutTheKey) {
        const log = credentialLog();
        const { engine } = keyedEngine(keyedGroups(), testCandidateAuthentication(twoKeysOnA, log), outcomes({ 'A:k1': refused }));
        await engine.respond(ADDRESS, REQUEST, executionContext());
        assert.deepEqual(log.signed, ['A:k1', 'A:k2'], JSON.stringify(refused));
      }
    });

    describe('on a rate limit that carries the credential-fault marker', () => {
      const MARKED_RATE_LIMIT: KeyFailure = { ...RATE_LIMITED, credentialFault: true };
      /** A's first provider call, signed by its first key, its only key, or the credential of a host that lists none. */
      const FIRST_CALL = ['A:k1', 'A:only', 'A:'];
      /** What signed, and how the call ended, when A's first call answers `refused` in a Group of A and B that retries only `classes` within itself. */
      const walked = async (classes: readonly FailureClass[], refused: KeyFailure, authentication?: CompiledAuthenticationResolver) => {
        const log = credentialLog();
        const { engine, dispatched } = keyedEngine(keyedGroups({ classes }), authentication ?? testCandidateAuthentication(twoKeysOnA, log), (signature) => FIRST_CALL.includes(signature) ? refused : 'success');
        const ended = await engine.respond(ADDRESS, REQUEST, executionContext()).then(() => 'served', (error: unknown) => {
          const data = extractRouterErrorData(error);
          return data?.kind === 'Provider' ? data.statusCode : error;
        });
        return { signed: authentication === undefined ? log.signed : dispatched.map((signature) => signature.split(':')[0]), ended };
      };
      it('moves to the next key in a Group that retries only an unavailable provider within itself', async () => {
        // The marker wins over the client's own class: this is a refused credential, not a rate limit.
        assert.deepEqual(await walked(['provider-unavailable'], MARKED_RATE_LIMIT), { signed: ['A:k1', 'A:k2'], ended: 'served' });
      });

      it('does not move to the next key in a Group that retries only rate limits within itself', async () => {
        // The Group's own walk still reads the client's class, so the other deployment is tried.
        assert.deepEqual(await walked(['rate-limited'], MARKED_RATE_LIMIT), { signed: ['A:k1', 'B:k1'], ended: 'served' });
      });

      it('keeps the class of a rate limit without the marker, and moves on no malformed response', async () => {
        assert.deepEqual(await walked(['provider-unavailable'], RATE_LIMITED), { signed: ['A:k1'], ended: 429 });
        assert.deepEqual(await walked(['rate-limited'], RATE_LIMITED), { signed: ['A:k1', 'A:k2'], ended: 'served' });
        for (const malformed of [{ ...MARKED_RATE_LIMIT, invalidResponse: true }, { ...RATE_LIMITED, invalidResponse: true }] as const) {
          for (const classes of [['provider-unavailable'], ['rate-limited'], EVERY_CLASS] as const) {
            assert.deepEqual(await walked(classes, malformed), { signed: ['A:k1'], ended: 429 }, JSON.stringify({ malformed, classes }));
          }
        }
      });


      it('still chooses a fallback Group by the client\'s class, a rate limit', async () => {
        // No key is left to move to: the slot holds one key, or the Group one attempt.
        const pools: readonly TestCredentialPool[] = [{ keys: [{ candidateId: 'k1' }] }, TWO_KEYS];
        for (const pool of pools) {
          const walk = async (fallbackOn: readonly FailureClass[]) => {
            const log = credentialLog();
            const source = keyedGroups({ members: ['A'], fallback: 'C', fallbackOn });
            assert.equal(source.deploymentGroups[0]!.totalNativeAttemptCeiling, 1);
            const { engine } = keyedEngine(source, testCandidateAuthentication(() => pool, log), outcomes({ 'A:k1': MARKED_RATE_LIMIT }));
            const ended = await engine.respond(ADDRESS, REQUEST, executionContext()).then(() => 'served', (error: unknown) => refusedWith(429)(error) ? 429 : error);
            return { signed: log.signed, ended };
          };
          assert.deepEqual(await walk(['rate-limited']), { signed: ['A:k1', 'C:k1'], ended: 'served' }, 'the fallback Group for rate limits is entered');
          assert.deepEqual(await walk(['provider-unavailable']), { signed: ['A:k1'], ended: 429 }, 'the fallback Group for an unavailable provider is not');
        }
      });
    });


    it('moves a stream to the next key before its first event, and only then', async () => {
      const responseIds = async (engine: CompiledGroupEngine, context: CompiledExecutionContext = executionContext()) => {
        const created: string[] = [];
        for await (const packet of engine.stream(ADDRESS, { ...REQUEST, stream: true }, context)) if (packet.event.type === 'response.created') created.push(packet.event.responseId);
        return created;
      };
      const moved = credentialLog();
      const rawEvents: unknown[] = [];
      const first = keyedEngine(keyedGroups(), testCandidateAuthentication(twoKeysOnA, moved), outcomes({ 'A:k1': RATE_LIMITED }), { keepRaw: true });
      assert.deepEqual(await responseIds(first.engine, { ...executionContext(), captureRawEvent: (raw) => { rawEvents.push(raw); } }), ['resp_A_call_2']);
      assert.deepEqual(moved.signed, ['A:k1', 'A:k2']);
      assert.deepEqual(rawEvents, [{ sentBy: 'A:k2' }, { sentBy: 'A:k2', after: 'its first event' }],
        'the audit record holds the serving key\'s native events, each once and in order, and none of the refused key\'s');

      const single = credentialLog();
      const oneAttempt = keyedEngine(keyedGroups({ members: ['A'] }), testCandidateAuthentication(() => TWO_KEYS, single), outcomes({ 'A:k1': RATE_LIMITED }));
      await assert.rejects(() => responseIds(oneAttempt.engine), refusedWith(429));
      assert.deepEqual(single.signed, ['A:k1']);

      // A stream that has sent an event belongs to its key: its later failure is the deployment's.
      const late = credentialLog();
      const started = keyedEngine(keyedGroups(), testCandidateAuthentication(twoKeysOnA, late), outcomes({ 'A:k1': { afterFirstEvent: RATE_LIMITED } }));
      await assert.rejects(() => responseIds(started.engine), refusedWith(429));
      assert.deepEqual(late.signed, ['A:k1']);
    });

    it('does not move once the caller has cancelled', async () => {
      const log = credentialLog();
      const controller = new AbortController();
      const { engine } = keyedEngine(keyedGroups(), testCandidateAuthentication(twoKeysOnA, log), (signature) => {
        if (signature === 'A:k1') controller.abort();
        return RATE_LIMITED;
      });
      await assert.rejects(() => engine.respond(ADDRESS, REQUEST, { ...executionContext(), signal: controller.signal }));
      assert.deepEqual(log.signed, ['A:k1']);
    });

    it('charges the request one attempt for a key move, leaving a fallback Group the attempt compiled for it', async () => {
      const log = credentialLog();
      const source = keyedGroups({ fallback: 'C' });
      const root = source.deploymentGroups[0]!;
      assert.deepEqual([root.totalNativeAttemptCeiling, root.routing.maxRequestNativeAttempts], [2, 3]);
      // A holds a third key and the request a third attempt, but the Group has two: the third attempt is the fallback Group's.
      const threeKeysOnA = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => ({ keys: (deployment.deploymentId === 'A' ? ['k1', 'k2', 'k3'] : ['k1']).map((candidateId) => ({ candidateId })) });
      const { engine, built } = keyedEngine(source, testCandidateAuthentication(threeKeysOnA, log), (signature) => signature.startsWith('A:') ? INVALID_KEY : 'success');
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed, ['A:k1', 'A:k2', 'C:k1']);
      assert.equal(built.filter((deploymentId) => deploymentId === 'A').length, 2, 'no provider is built for the third key');
    });

    it('puts only descriptive key identity in receipts and no key material in any observation', async () => {
      const keys = { keys: [{ candidateId: 'first-listed-key' }, { candidateId: 'second-listed-key' }] };
      const records: unknown[] = [];
      const receipts: CompiledServingReceipt[] = [];
      const context: CompiledExecutionContext = {
        ...executionContext(),
        observer: (event) => { records.push(event); },
        onServingReceipt: (receipt) => { receipts.push(receipt); },
        onFidelityDecision: (decision) => { records.push(decision); },
      };
      const log = credentialLog();
      const refusal = (signature: string): KeyOutcome => signature === 'A:first-listed-key' ? RATE_LIMITED : 'success';
      const authentication = testCandidateAuthentication(({ deployment }) => deployment.deploymentId === 'A' ? keys : { keys: [{ candidateId: 'k1' }] }, log);
      const moving = keyedEngine(keyedGroups(), authentication, refusal);
      await moving.engine.respond(ADDRESS, REQUEST, context);
      await drain(moving.engine.stream(ADDRESS, { ...REQUEST, stream: true }, context));
      const failing = keyedEngine(keyedGroups({ members: ['A'] }), authentication, refusal);
      await failing.engine.respond(ADDRESS, REQUEST, context).catch((error: unknown) => { records.push(extractRouterErrorData(error)); });
      const everyKeyRefused = keyedEngine(keyedGroups(), authentication, (signature) => signature.startsWith('A:') ? RATE_LIMITED : 'success');
      await everyKeyRefused.engine.respond(ADDRESS, REQUEST, context).catch((error: unknown) => { records.push(extractRouterErrorData(error)); });
      // A buffered move, a streamed move, a one-attempt refusal, and a refusal by both keys.
      assert.deepEqual(log.signed, [
        'A:first-listed-key', 'A:second-listed-key', 'A:first-listed-key', 'A:second-listed-key',
        'A:first-listed-key', 'A:first-listed-key', 'A:second-listed-key',
      ]);
      assert.ok(records.length > 6);
      const identity = { id: 'second-listed-key', origin: 'global',
        slot: keyedGroups().deployments.find((deployment) => deployment.deploymentId === 'A')!.credentialResolverRef.reference };
      assert.deepEqual(receipts.map((receipt) => receipt.providerKey), [identity, identity]);
      const written = JSON.stringify([records, receipts]);
      const withoutAttribution = JSON.stringify([records, receipts.map(({ providerKey: _providerKey, ...rest }) => rest)]);
      for (const key of keys.keys) {
        assert.ok(!withoutAttribution.includes(key.candidateId), key.candidateId);
        assert.ok(!written.includes(testCandidateSecret(key.candidateId)));
      }
    });
  });

  describe('keys the request has already tried', () => {
    const keysOnA = (...ids: readonly string[]) => ({ deployment }: CompiledBindingIdentity): TestCredentialPool => ({ keys: (deployment.deploymentId === 'A' ? ids : ['k1']).map((candidateId) => ({ candidateId })) });
    /** What signed, how many provider calls were made and how the call ended: served, or refused with a provider status. */
    const walked = async (source: CompiledProviderConfiguration, authentication: (log: TestCredentialLog) => CompiledAuthenticationResolver, refused: readonly string[], stream: boolean, refusal: KeyOutcome = INVALID_KEY) => {
      const log = credentialLog();
      const { engine, dispatched } = keyedEngine(source, authentication(log), (signature) => refused.includes(signature) ? refusal : 'success');
      const call = stream ? drain(engine.stream(ADDRESS, { ...REQUEST, stream: true }, executionContext())) : engine.respond(ADDRESS, REQUEST, executionContext());
      const ended = await call.then(() => 'served', (error: unknown) => {
        const data = extractRouterErrorData(error);
        return data?.kind === 'Provider' ? data.statusCode : error;
      });
      return { signed: log.signed, calls: dispatched, ended };
    };
    /** The Groups' deployments and attempt ceilings, and the request's ceiling, as the validator admitted them. */
    const shape = (source: CompiledProviderConfiguration) => ({
      groups: source.deploymentGroups.map((group) => [group.deploymentIds, group.totalNativeAttemptCeiling]),
      request: source.deploymentGroups[0]!.routing.maxRequestNativeAttempts,
    });
    /** A host that lists one key for every deployment. */
    const oneKey = (pooled: boolean) => (log: TestCredentialLog) => testCandidateAuthentication(() => ({ pooled, keys: [{ candidateId: 'k1' }] }), log);
    /** The failure classes each Group's own rule leads on from, root first. */
    const rules = (source: CompiledProviderConfiguration) => source.deploymentGroups.map((group) => group.routing.fallbackRules.map((rule) => rule.failureClassId));
    const LEADS_ON = ['timeout', 'provider-unavailable'];

    for (const stream of [false, true]) {
      const how = stream ? 'streaming' : 'buffered';

      it(`starts a fallback Group on the key the request has not tried, in three provider calls (${how})`, async () => {
        const source = keyedGroups({ fallback: ['A'] });
        assert.deepEqual(shape(source), { groups: [[['A', 'B'], 2], [['A'], 1]], request: 3 });
        const outcome = await walked(source, (log) => testCandidateAuthentication(keysOnA('k1', 'k2', 'k3'), log), ['A:k1', 'A:k2'], stream);
        // The first two keys pass over at no cost: the fallback Group has one attempt and the request one left.
        assert.deepEqual(outcome, { signed: ['A:k1', 'A:k2', 'A:k3'], calls: ['A:k1', 'A:k2', 'A:k3'], ended: 'served' });
      });



      it(`tries a deployment whose slot is not pooled again in a fallback Group, with the same key and at the same cost as before (${how})`, async () => {
        const listed = (log: TestCredentialLog) => testCandidateAuthentication(() => ({ pooled: false, keys: [{ candidateId: 'k1' }] }), log);
        const alone = keyedGroups({ members: ['A'], fallback: ['A'] });
        assert.deepEqual(await walked(alone, listed, ['A:k1'], stream), { signed: ['A:k1', 'A:k1'], calls: ['A:k1', 'A:k1'], ended: 401 });
        // The second try spends the fallback Group's one attempt and the request's last, so C is never entered.
        const beside = keyedGroups({ members: ['A'], fallback: ['A', 'C'], fallbackAttempts: 1 });
        assert.deepEqual(await walked(beside, listed, ['A:k1'], stream), { signed: ['A:k1', 'A:k1'], calls: ['A:k1', 'A:k1'], ended: 401 });
        // A host that lists no keys makes the same calls.
        for (const source of [alone, beside]) {
          assert.deepEqual(await walked(source, () => unlistedAuthentication(), ['A:'], stream), { signed: [], calls: ['A:', 'A:'], ended: 401 });
        }
      });

      it(`leaves a key open that a Group held a route for and never signed with (${how})`, async () => {
        const source = keyedGroups({ maxTotalNativeAttempts: 1, fallback: ['B'] });
        assert.deepEqual(shape(source), { groups: [[['A', 'B'], 1], [['B'], 1]], request: 2 });
        const pooled = (log: TestCredentialLog) => testCandidateAuthentication(() => ({ pooled: true, keys: [{ candidateId: 'k1' }] }), log);
        // The first Group's one attempt went to A, so B's only key never signed there and the fallback Group may use it.
        assert.deepEqual(await walked(source, pooled, ['A:k1'], stream), { signed: ['A:k1', 'B:k1'], calls: ['A:k1', 'B:k1'], ended: 'served' });
      });

      it(`hands on from a fallback Group passed over for tried keys to that Group's own fallback (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], chain: [{ members: ['A'] }, { members: ['B'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['A'], 1], [['B'], 1]], request: 3 });
        assert.deepEqual(rules(source), [LEADS_ON, LEADS_ON, []]);
        assert.deepEqual(await walked(source, oneKey(true), ['A:k1'], stream), { signed: ['A:k1', 'B:k1'], calls: ['A:k1', 'B:k1'], ended: 'served' });
      });

      it(`hands on through two fallback Groups passed over for tried keys in a row (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], chain: [{ members: ['A'] }, { members: ['A'] }, { members: ['B'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['A'], 1], [['A'], 1], [['B'], 1]], request: 4 });
        assert.deepEqual(await walked(source, oneKey(true), ['A:k1'], stream), { signed: ['A:k1', 'B:k1'], calls: ['A:k1', 'B:k1'], ended: 'served' });
      });

      it(`hands on from a passed-over fallback Group that also holds a deployment the call cannot dispatch to (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], chain: [{ members: ['A', 'X'] }, { members: ['B'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['A', 'X'], 2], [['B'], 1]], request: 4 });
        const pools = (log: TestCredentialLog) => testCandidateAuthentication(({ deployment }) => ({ pooled: true, keys: [{ candidateId: 'k1', enabled: deployment.deploymentId !== 'X' }] }), log);
        assert.deepEqual(await walked(source, pools, ['A:k1'], stream), { signed: ['A:k1', 'B:k1'], calls: ['A:k1', 'B:k1'], ended: 'served' });
      });


      it(`tries a deployment whose slot is not pooled again in each Group of a chain, as before (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], chain: [{ members: ['A'] }, { members: ['B'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['A'], 1], [['B'], 1]], request: 3 });
        assert.deepEqual(await walked(source, oneKey(false), ['A:k1'], stream), { signed: ['A:k1', 'A:k1', 'B:k1'], calls: ['A:k1', 'A:k1', 'B:k1'], ended: 'served' });
        assert.deepEqual(await walked(source, () => unlistedAuthentication(), ['A:'], stream), { signed: [], calls: ['A:', 'A:', 'B:'], ended: 'served' });
      });

      it(`does not go on from a fallback Group the call can dispatch none of (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], chain: [{ members: ['X'] }, { members: ['B'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['X'], 1], [['B'], 1]], request: 3 });
        assert.deepEqual(rules(source), [LEADS_ON, LEADS_ON, []]);
        // X has no enabled key, or its credential is not ready: its Group is passed over and its fallback is not entered.
        const disabled = (pooled: boolean) => (log: TestCredentialLog) => testCandidateAuthentication(({ deployment }) => ({ pooled, keys: [{ candidateId: 'k1', enabled: deployment.deploymentId !== 'X' }] }), log);
        for (const pooled of [true, false]) {
          assert.deepEqual(await walked(source, disabled(pooled), ['A:k1'], stream), { signed: ['A:k1'], calls: ['A:k1'], ended: 401 }, `pooled: ${pooled}`);
        }
        const unready = (): CompiledAuthenticationResolver => ({ ...unlistedAuthentication(), isReady: ({ deployment }) => deployment.deploymentId !== 'X' });
        assert.deepEqual(await walked(source, unready, ['A:'], stream), { signed: [], calls: ['A:'], ended: 401 });
      });

      it(`walks every Group a passed-over fallback Group's rule names, in its order, before the next fallback of the Group that failed (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], tree: [{ members: ['A'], then: [{ members: ['B'] }, { members: ['C'] }] }, { members: ['D'] }] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['A'], 1], [['B'], 1], [['C'], 1], [['D'], 1]], request: 5 });
        assert.deepEqual(source.deploymentGroups.map((group) => group.routing.fallbackRules[0]?.fallbackGroupIds ?? []), [
          ['synthetic-fallback-1', 'synthetic-fallback-4'], ['synthetic-fallback-2', 'synthetic-fallback-3'], [], [], [],
        ]);
        // B fails as A did, so the walk goes on to C. D, the root's next fallback, is not reached.
        assert.deepEqual(await walked(source, oneKey(true), ['A:k1', 'B:k1'], stream), { signed: ['A:k1', 'B:k1', 'C:k1'], calls: ['A:k1', 'B:k1', 'C:k1'], ended: 'served' });
        // When C fails too, the walk goes on to D, in four of the request's five attempts.
        const everyTarget = await walked(source, oneKey(true), ['A:k1', 'B:k1', 'C:k1'], stream);
        assert.deepEqual(everyTarget, { signed: ['A:k1', 'B:k1', 'C:k1', 'D:k1'], calls: ['A:k1', 'B:k1', 'C:k1', 'D:k1'], ended: 'served' });
      });

      it(`asks a host about no more members of a fallback Group than the first the call can use (${how})`, async () => {
        const source = keyedGroups({ members: ['A'], fallback: ['B', 'C'] });
        assert.deepEqual(shape(source), { groups: [[['A'], 1], [['B', 'C'], 2]], request: 3 });
        // A host that lists no keys is asked whether A is ready to admit the call and to route it, whether B is
        // ready to enter the fallback Group, and whether B and C are ready to route in it.
        const probed: string[] = [];
        const unlisted = (): CompiledAuthenticationResolver => ({ ...unlistedAuthentication(), isReady: ({ deployment }) => { probed.push(deployment.deploymentId); return true; } });
        assert.deepEqual(await walked(source, unlisted, ['A:'], stream), { signed: [], calls: ['A:', 'B:'], ended: 'served' });
        assert.deepEqual(probed, ['A', 'A', 'B', 'B', 'C']);
        // A host that lists keys is asked for each deployment's keys once, as the walk reaches it.
        let listed: TestCredentialLog['listed'] = [];
        const unpooled = (log: TestCredentialLog) => { listed = log.listed; return oneKey(false)(log); };
        assert.deepEqual(await walked(source, unpooled, ['A:k1'], stream), { signed: ['A:k1', 'B:k1'], calls: ['A:k1', 'B:k1'], ended: 'served' });
        assert.deepEqual(listed.map((listing) => listing.deploymentId), ['A', 'B', 'C']);
      });
    }

    it('keeps the request\'s turn under the rotate strategy: a fallback Group goes on from it and takes no second turn', async () => {
      const log = credentialLog();
      const pool = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => deployment.deploymentId === 'A'
        ? { strategy: 'rotate', keys: ['k1', 'k2', 'k3'].map((candidateId) => ({ candidateId })) } : { keys: [{ candidateId: 'k1' }] };
      const refused = new Set<string>();
      const { engine } = keyedEngine(keyedGroups({ fallback: ['A'] }), testCandidateAuthentication(pool, log), (signature) => refused.has(signature) ? INVALID_KEY : 'success');
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed, ['A:k1']);
      // The second request's turn starts on the second key. Its Group tries the second and the third; the fallback Group the one left.
      refused.add('A:k2').add('A:k3');
      const ended = await engine.respond(ADDRESS, REQUEST, executionContext()).then(() => 'served', () => 'refused');
      assert.deepEqual({ signed: log.signed.slice(1), ended }, { signed: ['A:k2', 'A:k3', 'A:k1'], ended: 'served' });
      // It took one turn, not one for each Group: the third request starts on the third key.
      refused.clear();
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed.slice(4), ['A:k3']);
    });

    it('walks the keys a fallback Group has left in the order of the request\'s turn under the rotate strategy', async () => {
      const log = credentialLog();
      const pool = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => deployment.deploymentId === 'A'
        ? { strategy: 'rotate', keys: ['k1', 'k2', 'k3', 'k4'].map((candidateId) => ({ candidateId })) } : { keys: [{ candidateId: 'k1' }] };
      const refused = new Set<string>();
      const source = keyedGroups({ fallback: ['A', 'C'] });
      assert.deepEqual(shape(source), { groups: [[['A', 'B'], 2], [['A', 'C'], 2]], request: 4 });
      const { engine } = keyedEngine(source, testCandidateAuthentication(pool, log), (signature) => refused.has(signature) ? INVALID_KEY : 'success');
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed, ['A:k1']);
      // The second request's turn runs second, third, fourth, first. Its Group tries the second and the third.
      refused.add('A:k2').add('A:k3').add('A:k4');
      const ended = await engine.respond(ADDRESS, REQUEST, executionContext()).then(() => 'served', () => 'refused');
      // The fallback Group goes on with the fourth and then the first, not back to the first key as authored.
      assert.deepEqual({ signed: log.signed.slice(1), ended }, { signed: ['A:k2', 'A:k3', 'A:k4', 'A:k1'], ended: 'served' });
      // No second turn was taken: the third request starts one key after the second did.
      refused.clear();
      await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed.slice(5), ['A:k3']);
    });

    it('keeps the order of the request\'s turn over the keys a fallback Group has left, rather than taking turns among them', async () => {
      const log = credentialLog();
      const pool = ({ deployment }: CompiledBindingIdentity): TestCredentialPool => deployment.deploymentId === 'A'
        ? { strategy: 'rotate', keys: ['k1', 'k2', 'k3', 'k4'].map((candidateId) => ({ candidateId })) } : { keys: [{ candidateId: 'k1' }] };
      const refused = new Set<string>();
      const source = keyedGroups({ fallback: ['A', 'C'] });
      assert.deepEqual(shape(source), { groups: [[['A', 'B'], 2], [['A', 'C'], 2]], request: 4 });
      const { engine } = keyedEngine(source, testCandidateAuthentication(pool, log), (signature) => refused.has(signature) ? INVALID_KEY : 'success');
      for (let request = 0; request < 3; request += 1) await engine.respond(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed, ['A:k1', 'A:k2', 'A:k3']);
      // The fourth request's turn runs fourth, first, second, third. Its Group tries the fourth and the first.
      refused.add('A:k4').add('A:k1').add('A:k2');
      const ended = await engine.respond(ADDRESS, REQUEST, executionContext()).then(() => 'served', () => 'refused');
      // The fallback Group goes on with the second and then the third: the two keys left do not take a turn of their own.
      assert.deepEqual({ signed: log.signed.slice(3), ended }, { signed: ['A:k4', 'A:k1', 'A:k2', 'A:k3'], ended: 'served' });
    });

  });

  describe('taking turns under the rotate strategy', () => {
    const rotating = (...ids: readonly string[]): TestCredentialPool => ({ strategy: 'rotate', keys: ids.map((candidateId) => ({ candidateId })) });
    const respondTimes = async (engine: CompiledGroupEngine, times: number, context: CompiledExecutionContext = executionContext()) => {
      for (let request = 0; request < times; request += 1) await engine.respond(ADDRESS, REQUEST, context).catch(() => {});
    };






    it('counts with the first enabled key in pool order, without a turn or a move', async () => {
      const log = credentialLog();
      const first = { enabled: true };
      const refused = new Set<string>();
      const { engine } = keyedEngine(keyedGroups(), testCandidateAuthentication(() => ({ strategy: 'rotate', keys: [{ candidateId: 'k1', enabled: first.enabled }, { candidateId: 'k2' }, { candidateId: 'k3' }] }), log),
        (signature) => refused.has(signature) ? RATE_LIMITED : 'success');
      await respondTimes(engine, 1);
      await engine.countTokens(ADDRESS, REQUEST, executionContext());
      await engine.countTokens(ADDRESS, REQUEST, executionContext());
      await respondTimes(engine, 1);
      assert.deepEqual(log.signed, ['A:k1', 'A:k1', 'A:k1', 'A:k2']);
      // A count whose key refuses it is estimated, as it is today: no other key counts.
      refused.add('A:k1');
      assert.equal((await engine.countTokens(ADDRESS, REQUEST, executionContext())).estimated, true);
      assert.deepEqual(log.signed.slice(4), ['A:k1']);
      first.enabled = false;
      await engine.countTokens(ADDRESS, REQUEST, executionContext());
      assert.deepEqual(log.signed.slice(5), ['A:k2']);
    });

    it('forgets the pool used longest ago once it remembers the bounded number of positions', async () => {
      const log = credentialLog();
      const { engine } = keyedEngine(keyedGroups({ members: ['A'] }), testCandidateAuthentication((_identity, scope) => rotating(`${scope}-k1`, `${scope}-k2`, `${scope}-k3`), log));
      const startOf = async (credentialScope: string) => {
        await engine.respond(ADDRESS, REQUEST, { ...executionContext(), credentialScope });
        return log.signed.at(-1);
      };
      assert.equal(await startOf('first'), 'A:first-k1');
      assert.equal(await startOf('kept'), 'A:kept-k1');
      // Other pools fill every remaining position: nothing is forgotten yet.
      for (let other = 2; other < ROTATE_CURSOR_LIMIT; other += 1) await startOf(`other-${other}`);
      assert.equal(await startOf('kept'), 'A:kept-k2');
      // One pool too many: `first` was used longest ago and starts again; `kept` was used since and goes on.
      await startOf('one-too-many');
      assert.equal(await startOf('first'), 'A:first-k1');
      assert.equal(await startOf('kept'), 'A:kept-k3');
    });
  });

  describe('provider key health', () => {
    const { refusalStepMs: STEP, refusalStepFactor: FACTOR, retryAfterCapMs: RETRY_CAP } = KEY_COOLDOWN_POLICY;
    const REFUSED: KeyFailure = { status: 403, subkind: 'PermissionDenied' };
    const START = 1_000_000;
    type Pool = (identity: CompiledBindingIdentity, credentialScope: string | undefined) => TestCredentialPool;
    /** Every deployment's slot is pooled; a deployment `keys` does not name has the one key `k1`. */
    const keysOn = (keys: Readonly<Record<string, readonly string[]>>, strategy: NonNullable<TestCredentialPool['strategy']> = 'fill-first'): Pool => ({ deployment }) => ({
      pooled: true, strategy, keys: (keys[deployment.deploymentId] ?? ['k1']).map((candidateId) => ({ candidateId })),
    });

    /** The deployment part of a key's health id on it, written out here rather than taken from the engine: replicas and stores hold these strings. */
    function deploymentHealthId(source: CompiledProviderConfiguration, deploymentId: string): string {
      const deployment = source.deployments.find((entry) => entry.deploymentId === deploymentId)!;
      const { kind, reference } = deployment.credentialResolverRef;
      return JSON.stringify([
        ADDRESS.tenantId, deployment.deploymentId, deployment.endpointId, deployment.providerTenantId, deployment.providerApiOrigin, deployment.upstreamModelId, kind, reference,
      ]);
    }

    /** A key's health ids, written out the same way. */
    function keyIds(source: CompiledProviderConfiguration, deploymentId: string, candidateId: string, generation = 0) {
      const { kind, reference } = source.deployments.find((entry) => entry.deploymentId === deploymentId)!.credentialResolverRef;
      return {
        slot: JSON.stringify(['key', ADDRESS.tenantId, kind, reference, candidateId, generation]),
        route: JSON.stringify(['key', deploymentHealthId(source, deploymentId), candidateId, generation]),
      };
    }

    /** How a call ended: the key-cooling refusal with its retry-after, or the status of the last real provider failure. */
    const ended = (error: unknown): unknown => {
      const data = extractRouterErrorData(error);
      if (isKeyCoolingRefusal(error)) return { keysCooling: data?.kind === 'Provider' ? data.retryAfterMs ?? 'no retry-after' : undefined };
      const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
      return last?.kind === 'Provider' ? last.statusCode ?? last.message : last?.kind === 'Network' ? last.subkind : error;
    };

    /**
     * Holds every signing with `candidateId` until `release`, and fails it then if its request was aborted.
     * `hold` holds the signings after a release again; `waiting` resolves when one reaches the hold.
     */
    function gate(candidateId: string) {
      let release!: () => void;
      let reached!: () => void;
      let opened!: Promise<void>;
      let waiting!: Promise<void>;
      const hold = (): void => {
        opened = new Promise<void>((resolve) => { release = resolve; });
        waiting = new Promise<void>((resolve) => { reached = resolve; });
      };
      hold();
      const wrap = (inner: CompiledAuthenticationResolver): CompiledAuthenticationResolver => ({
        ...inner,
        candidates: (identity, credentialScope) => {
          const listing = inner.candidates!(identity, credentialScope);
          return {
            ...listing,
            candidates: listing.candidates.map((candidate) => !candidate.enabled || candidate.candidateId !== candidateId ? candidate : {
              ...candidate,
              authorizer: (operation) => {
                const authorize = candidate.authorizer(operation);
                return async (request, context) => {
                  reached();
                  // An abort ends the wait, as it ends a provider call that honours the signal.
                  await Promise.race([opened, new Promise<void>((resolve) => { context.signal?.addEventListener('abort', () => resolve(), { once: true }); })]);
                  context.signal?.throwIfAborted();
                  return authorize(request, context);
                };
              },
            }),
          };
        },
      });
      return { wrap, hold, release: () => release(), get waiting() { return waiting; } };
    }

    /**
     * An engine and its health tracker on one clock. `picks` is every key pick the engine made through the tracker, `reports` everything its attempts reported.
     * `ports` are the engine's other ports.
     */
    function tracked(source: CompiledProviderConfiguration, pool: Pool, wrap: (authentication: CompiledAuthenticationResolver) => CompiledAuthenticationResolver = (authentication) => authentication, ports: Partial<CompiledEnginePorts> = {}) {
      let at = START;
      const now = () => at;
      const tracker = createHealthTracker({ now });
      const picks: KeyPick[] = [];
      const reports: Parameters<KeyAttempt>[0][] = [];
      const spied = (inner: HealthTracker): HealthTracker => ({
        ...inner,
        // `healthRead` runs before the snapshot is taken, so a hook that moves the clock moves what the snapshot sees;
        // `snapshotRead` runs after, so a hook that moves the clock moves it past what the snapshot saw.
        snapshot: () => { hooks.healthRead?.(); const snapshot = inner.snapshot(); hooks.snapshotRead?.(); return snapshot; },
        attemptKey: (pick) => {
          picks.push(pick);
          const report = inner.attemptKey(pick);
          return report === undefined ? undefined : (outcome) => { reports.push(outcome); report(outcome); };
        },
      });
      const log = credentialLog();
      const script: Record<string, KeyOutcome> = {};
      const hooks: { dispatched?: (signature: string) => void; analyzed?: (request: CanonicalResponseRequest) => void; healthRead?: () => void; snapshotRead?: () => void } = {};
      const { engine, dispatched } = keyedEngine(source, wrap(testCandidateAuthentication(pool, log)), (signature) => {
        hooks.dispatched?.(signature);
        return script[signature] ?? 'success';
      }, { ...ports, health: spied(tracker), now }, undefined, (request) => hooks.analyzed?.(request));
      const send = (options: { readonly stream?: boolean; readonly context?: Partial<CompiledExecutionContext>; readonly request?: CanonicalResponseRequest } = {}): Promise<unknown> => {
        const context = { ...executionContext(), ...options.context };
        const request = options.request ?? REQUEST;
        const call = options.stream === true ? drain(engine.stream(ADDRESS, { ...request, stream: true }, context)) : engine.respond(ADDRESS, request, context);
        return call.then(() => 'served', ended);
      };
      /** Reports a failure of a key that has not cooled, as another request's attempt that claims no trial would. */
      const fail = (deploymentId: string, candidateId: string, outcome: KeyFailure, generation = 0): void => {
        tracker.attemptKey({ ...keyIds(source, deploymentId, candidateId, generation), claims: false })!({ error: extractRouterErrorData(failure(outcome, 'synthetic-model'))! });
      };
      /** Picks a key as another request's attempt would, claiming the trial it awaits. */
      const claim = (deploymentId: string, candidateId: string): KeyAttempt | undefined => tracker.attemptKey({ ...keyIds(source, deploymentId, candidateId), claims: true });
      const keyState = (deploymentId: string, candidateId: string, generation = 0) => {
        const ids = keyIds(source, deploymentId, candidateId, generation);
        return { slot: tracker.snapshot().get(ids.slot), route: tracker.snapshot().get(ids.route) };
      };
      /** The state under every id the engine has picked a key by. */
      const state = () => Object.fromEntries([...new Set(picks.flatMap((pick) => [pick.slot, pick.route]))].map((id) => [id, tracker.snapshot().get(id)]));
      return { engine, tracker, picks, reports, log, script, hooks, dispatched, send, fail, claim, keyState, state, now, advance: (ms: number) => { at += ms; } };
    }

    describe('cooling the key a provider refuses', () => {
      for (const strategy of ['fill-first', 'rotate'] as const) {
        it(`fails the request a refused key served, in one provider call, and sends the next requests with the next key under ${strategy}`, async () => {
          for (const refusal of [REFUSED, INVALID_KEY, { ...RATE_LIMITED, retryAfterMs: RETRY_CAP / 5 }]) {
            const source = keyedGroups({ members: ['A'] });
            assert.equal(source.deploymentGroups[0]!.totalNativeAttemptCeiling, 1);
            const host = tracked(source, keysOn({ A: ['k1', 'k2'] }, strategy));
            host.script['A:k1'] = refusal;
            assert.equal(await host.send(), refusal.status);
            assert.deepEqual(host.dispatched, ['A:k1'], 'the Group\'s one attempt');
            // Under rotate the turns go to the usable keys, and the second is the only one.
            assert.deepEqual([await host.send(), await host.send()], ['served', 'served']);
            assert.deepEqual(host.dispatched, ['A:k1', 'A:k2', 'A:k2'], JSON.stringify(refusal));
          }
        });
      }

      it('cools a key whose account or credential the provider refuses on every deployment of its slot, and any other refused key on that deployment only', async () => {
        const retryAfter = { ...RATE_LIMITED, retryAfterMs: RETRY_CAP / 5 };
        const cases: readonly (readonly [KeyFailure, string])[] = [
          [INVALID_KEY, 'B:k2'], [{ status: 402, subkind: 'BadRequest' }, 'B:k2'], [{ ...RATE_LIMITED, credentialFault: true }, 'B:k2'],
          [REFUSED, 'B:k1'], [retryAfter, 'B:k1'],
        ];
        for (const [refusal, onTheSibling] of cases) {
          const source = keyedGroups();
          assert.equal(source.deploymentGroups[0]!.totalNativeAttemptCeiling, 2);
          const host = tracked(source, keysOn({ A: ['k1', 'k2'], B: ['k1', 'k2'] }));
          host.script['A:k1'] = refusal;
          // The request moves to A's second key with the Group's second attempt.
          assert.equal(await host.send(), 'served');
          assert.deepEqual(host.dispatched, ['A:k1', 'A:k2']);
          // A failure that is not about the key sends the next request on to B, which has never used either key.
          host.script['A:k2'] = UNAVAILABLE;
          assert.equal(await host.send(), 'served');
          assert.deepEqual(host.dispatched.slice(2), ['A:k2', onTheSibling], JSON.stringify(refusal));
        }
      });


      it('cools no key on a malformed response, or on a rate limit without a retry-after', async () => {
        for (const outcome of [{ ...INVALID_KEY, invalidResponse: true as const }, { ...RATE_LIMITED, invalidResponse: true as const }, RATE_LIMITED]) {
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1', 'k2'] }));
          host.script['A:k1'] = outcome;
          await host.send();
          await host.send();
          assert.deepEqual(host.dispatched, ['A:k1', 'A:k1'], JSON.stringify(outcome));
          assert.deepEqual([host.keyState('A', 'k1').slot, host.keyState('A', 'k1').route], [undefined, undefined]);
        }
      });

      it('cools a key its provider refuses before a stream\'s first event, so the next stream signs with the next key', async () => {
        const source = keyedGroups({ members: ['A'] });
        assert.equal(source.deploymentGroups[0]!.totalNativeAttemptCeiling, 1);
        const host = tracked(source, keysOn({ A: ['k1', 'k2'] }));
        host.script['A:k1'] = INVALID_KEY;
        assert.equal(await host.send({ stream: true }), 401);
        assert.deepEqual(host.keyState('A', 'k1').slot, { cooledDown: true, cooledDownUntil: host.now() + STEP });
        assert.equal(await host.send({ stream: true }), 'served');
        assert.deepEqual(host.dispatched, ['A:k1', 'A:k2']);
      });

      it('takes a stream\'s first event as its key working: a refusal after it cools the key for the first step again', async () => {
        const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1'] }));
        host.fail('A', 'k1', REFUSED);
        host.advance(STEP);
        host.script['A:k1'] = { afterFirstEvent: REFUSED };
        await host.send({ stream: true });
        assert.deepEqual(host.dispatched, ['A:k1']);
        // The trial succeeded at the first event, so this is a first refusal, not a refused trial that doubles the step.
        assert.equal(host.keyState('A', 'k1').route?.cooledDownUntil, host.now() + STEP);
      });


      it('takes a buffered response as its key working: a key refused twice, served on its trial and refused again cools for the first step', async () => {
        const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1'] }));
        host.script['A:k1'] = REFUSED;
        assert.equal(await host.send(), 403);
        host.advance(STEP);
        assert.equal(await host.send(), 403);
        assert.deepEqual(await host.send(), { keysCooling: STEP * FACTOR }, 'the refused trial doubled the step');
        host.advance(STEP * FACTOR);
        delete host.script['A:k1'];
        assert.equal(await host.send(), 'served');
        host.script['A:k1'] = REFUSED;
        assert.equal(await host.send(), 403);
        assert.deepEqual(await host.send(), { keysCooling: STEP });
        assert.deepEqual(host.dispatched, ['A:k1', 'A:k1', 'A:k1', 'A:k1']);
      });




    });

    describe('passing keys over', () => {

      it('does not count a key it passed over as tried: a fallback Group uses it once it is usable', async () => {
        for (const heldBack of ['cooling', 'another attempt\'s trial'] as const) {
          const source = keyedGroups({ members: ['A'], fallback: ['A'] });
          assert.deepEqual(source.deploymentGroups.map((group) => [group.deploymentIds, group.totalNativeAttemptCeiling]), [[['A'], 1], [['A'], 1]]);
          const host = tracked(source, keysOn({ A: ['k1', 'k2'] }));
          host.fail('A', 'k1', REFUSED);
          let other: KeyAttempt | undefined;
          if (heldBack !== 'cooling') {
            host.advance(STEP);
            other = host.claim('A', 'k1');
            assert.equal(typeof other, 'function');
          }
          // While the second key's call is out, the first stops being held back.
          host.script['A:k2'] = UNAVAILABLE;
          host.hooks.dispatched = (signature) => {
            if (signature !== 'A:k2') return;
            if (other === undefined) host.advance(STEP);
            else other();
          };
          assert.equal(await host.send(), 'served', heldBack);
          assert.deepEqual(host.dispatched, ['A:k2', 'A:k1'], heldBack);
        }
      });



      it('gives the trial of a key whose cooldown has ended to one of several requests at once, and the others the next key', async () => {
        const held = gate('k1');
        const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1', 'k2'] }), held.wrap);
        host.fail('A', 'k1', REFUSED);
        host.advance(STEP);
        const calls = [host.send(), host.send(), host.send()];
        await held.waiting;
        await new Promise((resolve) => { setImmediate(resolve); });
        assert.deepEqual(host.dispatched, ['A:k2', 'A:k2'], 'the two that did not get the trial are served meanwhile');
        assert.equal(host.keyState('A', 'k1').route?.trialHeld, true);
        held.release();
        assert.deepEqual(await Promise.all(calls), ['served', 'served', 'served']);
        assert.deepEqual(host.dispatched, ['A:k2', 'A:k2', 'A:k1']);
        assert.equal(host.keyState('A', 'k1').route?.cooledDown, false, 'the trial\'s success ends the cooled state');
      });

      it('releases a trial when its attempt is served, fails for any reason, is aborted before it is sent, or is a stream its caller stops reading', async () => {
        const endings: Readonly<Record<string, KeyOutcome | 'aborted' | 'cancelled'>> = {
          'served': 'success', 'a server error': UNAVAILABLE, 'a timeout': 'timeout', 'a transport error': 'transport-error',
          'a rate limit without a retry-after': RATE_LIMITED, 'a malformed response': { ...INVALID_KEY, invalidResponse: true },
          'aborted before it was sent': 'aborted', 'a stream stopped after its first event': 'cancelled',
        };
        for (const [name, ending] of Object.entries(endings)) {
          const held = gate('k1');
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1', 'k2'] }), ending === 'aborted' ? held.wrap : undefined);
          host.fail('A', 'k1', REFUSED);
          host.advance(STEP);
          if (ending === 'aborted') {
            const abort = new AbortController();
            const call = host.send({ context: { signal: abort.signal } });
            await held.waiting;
            assert.equal(host.keyState('A', 'k1').route?.trialHeld, true, name);
            abort.abort();
            held.release();
            assert.notEqual(await call, 'served');
            assert.deepEqual(host.dispatched, [], 'it was never sent');
          } else if (ending === 'cancelled') {
            for await (const _event of host.engine.stream(ADDRESS, { ...REQUEST, stream: true }, executionContext())) break;
          } else {
            host.script['A:k1'] = ending;
            await host.send();
            delete host.script['A:k1'];
          }
          assert.notEqual(host.keyState('A', 'k1').route?.trialHeld, true, name);
          // The next request picks the key: it is the trial, or the key is no longer cooled.
          const sent = host.dispatched.length;
          assert.equal(await host.send(), 'served', name);
          assert.deepEqual(host.dispatched.slice(sent), ['A:k1'], name);
        }
      });

      for (const stream of [false, true]) {
        const how = stream ? 'streaming' : 'buffered';

        it(`releases a trial whose attempt is refused after its key is picked and before the provider is called (${how})`, async () => {
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1', 'k2'] }));
          host.fail('A', 'k1', REFUSED);
          host.advance(STEP);
          // The request is changed once it has been admitted, which the last check before the provider call refuses.
          let admitted = false;
          host.hooks.analyzed = (request) => {
            if (admitted) issueNativeRequestPreservationMarker(request, { association: { clientDialectId: ADDRESS.clientDialectId, requestContractId: 'synthetic-contract' }, publicModel: ADDRESS.publicModelId });
          };
          const end = await host.send({ stream, context: { admitFidelity: () => { admitted = true; } } });
          assert.match(String(end), /native request preservation capability was replaced before provider dispatch/);
          assert.deepEqual(host.picks.map((pick) => pick.claims), [true], 'the key was picked, and its trial claimed');
          assert.deepEqual(host.dispatched, []);
          delete host.hooks.analyzed;
          assert.notEqual(host.keyState('A', 'k1').route?.trialHeld, true);
          assert.equal(await host.send(), 'served');
          assert.deepEqual(host.dispatched, ['A:k1']);
        });

        it(`spends no attempt on a deployment that is left no key when the request reaches it (${how})`, async () => {
          const source = keyedGroups({ members: ['A', 'B', 'C'] });
          assert.deepEqual([source.deploymentGroups[0]!.deploymentIds, source.deploymentGroups[0]!.totalNativeAttemptCeiling], [['A', 'B', 'C'], 2]);
          const host = tracked(source, keysOn({ A: ['a1'], B: ['b1'], C: ['c1'] }));
          host.fail('B', 'b1', REFUSED);
          host.advance(STEP);
          host.script['A:a1'] = UNAVAILABLE;
          // While A's call is out, another attempt takes the trial B's key awaits, so B has no key when it is reached.
          let other: KeyAttempt | undefined;
          host.hooks.dispatched = (signature) => { if (signature === 'A:a1') other = host.claim('B', 'b1'); };
          // A spent the first of the Group's two attempts. B spends none, which leaves the second for C.
          assert.equal(await host.send({ stream }), 'served');
          assert.equal(typeof other, 'function', 'the other attempt took the trial');
          assert.deepEqual(host.dispatched, ['A:a1', 'C:c1']);
        });
      }




      it('keeps the order of the request\'s turn over the keys a fallback Group has left where the request\'s own failures cooled the keys before them', async () => {
        const source = keyedGroups({ fallback: ['A', 'C'] });
        assert.deepEqual(source.deploymentGroups.map((group) => [group.deploymentIds, group.totalNativeAttemptCeiling]), [[['A', 'B'], 2], [['A', 'C'], 2]]);
        const host = tracked(source, keysOn({ A: ['k1', 'k2', 'k3', 'k4'] }, 'rotate'));
        for (let request = 0; request < 3; request += 1) assert.equal(await host.send(), 'served');
        assert.deepEqual(host.dispatched, ['A:k1', 'A:k2', 'A:k3']);
        // The fourth request's turn runs fourth, first, second, third. Its Group tries the fourth and the first, and each refusal cools its key.
        for (const key of ['A:k4', 'A:k1', 'A:k2']) host.script[key] = INVALID_KEY;
        assert.equal(await host.send(), 'served');
        // The fallback Group goes on with the second and then the third: the two usable keys left take no turn of their own.
        assert.deepEqual(host.dispatched.slice(3), ['A:k4', 'A:k1', 'A:k2', 'A:k3']);
      });
    });

    describe('where a trial stays claimed', () => {
      /** Deployment A's key `trial` awaits its trial, and every signing with it is held. `before` is that key's state, with no trial claimed. */
      const awaiting = (source: CompiledProviderConfiguration, keys: readonly string[], trial: string) => {
        const held = gate(trial);
        const host = tracked(source, keysOn({ A: keys, B: ['b1'] }), held.wrap);
        host.fail('A', trial, REFUSED);
        host.advance(STEP);
        const state = () => host.keyState('A', trial);
        return { host, held, state, before: state() };
      };
      const open = (host: ReturnType<typeof tracked>, context: Partial<CompiledExecutionContext> = {}) => host.engine.stream(ADDRESS, { ...REQUEST, stream: true }, { ...executionContext(), ...context });
      const pending = async (promise: Promise<unknown>): Promise<boolean> => {
        let settled = false;
        const mark = () => { settled = true; };
        promise.then(mark, mark);
        await new Promise((resolve) => { setImmediate(resolve); });
        return !settled;
      };
      const SERVED = { cooledDown: false };

      it('picks no key for a stream its caller obtains and never reads', async () => {
        const { host, held, state, before } = awaiting(keyedGroups({ members: ['A'] }), ['k1', 'k2'], 'k1');
        const stream = open(host);
        await new Promise((resolve) => { setImmediate(resolve); });
        assert.deepEqual([host.picks, host.dispatched], [[], []]);
        assert.deepEqual(state(), before);
        held.release();
        assert.equal(await host.send(), 'served');
        assert.deepEqual(host.dispatched, ['A:k1'], 'the next request is the trial');
        assert.equal(typeof stream.next, 'function');
      });

      for (const provider of ['sends its first chunk', 'fails'] as const) {
        it(`holds the trial of a stream that awaits its first chunk until the provider ${provider}, which decides it`, async () => {
          for (const keys of [['k1', 'k2'], ['k1']]) {
            const { host, held, state } = awaiting(keyedGroups({ members: ['A'] }), keys, 'k1');
            if (provider === 'fails') host.script['A:k1'] = REFUSED;
            const stream = open(host);
            const first = stream.next();
            await held.waiting;
            assert.equal(state().route?.trialHeld, true);
            // Another request meanwhile takes the next key, or is refused where it has none.
            assert.deepEqual(await host.send(), keys.length > 1 ? 'served' : { keysCooling: 'no retry-after' });
            assert.deepEqual(host.dispatched, keys.length > 1 ? ['A:k2'] : []);
            assert.equal(state().route?.trialHeld, true);
            held.release();
            if (provider === 'fails') {
              await assert.rejects(first);
              assert.deepEqual(state().route, { cooledDown: true, cooledDownUntil: host.now() + STEP * FACTOR }, 'the refused trial doubles the step');
            } else {
              assert.equal((await first).done, false);
              assert.deepEqual(state().route, SERVED, 'decided at the first chunk, before the stream ends');
              await drain(stream);
            }
          }
        });
      }

      it('releases undecided the trial of a stream whose caller aborts before its first chunk', async () => {
        const { host, held, state, before } = awaiting(keyedGroups({ members: ['A'] }), ['k1', 'k2'], 'k1');
        const abort = new AbortController();
        const first = open(host, { signal: abort.signal }).next();
        await held.waiting;
        assert.equal(state().route?.trialHeld, true);
        abort.abort();
        await assert.rejects(first);
        assert.deepEqual(state(), before);
        assert.deepEqual(host.dispatched, []);
        // Still the trial of the same cooldown: refused, the next request doubles the step.
        host.script['A:k1'] = REFUSED;
        held.release();
        assert.equal(await host.send(), 403);
        assert.deepEqual(state().route, { cooledDown: true, cooledDownUntil: host.now() + STEP * FACTOR });
      });

      for (const provider of ['sends its first chunk', 'fails'] as const) {
        it(`documents, with no ruled expectation, a stream whose caller returns from it before its first chunk without aborting: the return waits and the trial stays held until the provider ${provider}, which decides it`, async () => {
          const { host, held, state } = awaiting(keyedGroups({ members: ['A'] }), ['k1', 'k2'], 'k1');
          if (provider === 'fails') host.script['A:k1'] = REFUSED;
          const stream = open(host);
          const first = stream.next();
          await held.waiting;
          const returned = stream.return(undefined);
          assert.equal(await pending(returned), true, 'the return does not settle while the provider has neither sent nor failed');
          assert.equal(await pending(first), true);
          assert.equal(state().route?.trialHeld, true);
          assert.equal(await host.send(), 'served');
          assert.deepEqual(host.dispatched, ['A:k2'], 'another request is passed over the held key');
          assert.equal(state().route?.trialHeld, true);
          held.release();
          if (provider === 'fails') {
            await assert.rejects(first);
            assert.deepEqual(state().route, { cooledDown: true, cooledDownUntil: host.now() + STEP * FACTOR });
          } else {
            assert.equal((await first).done, false);
            assert.deepEqual(state().route, SERVED);
          }
          assert.equal((await returned).done, true);
          assert.deepEqual(host.dispatched, ['A:k2', 'A:k1']);
        });
      }

      for (const abandoned of ['returns from it', 'drops it'] as const) {
        it(`holds no trial for a stream whose caller ${abandoned} after its first chunk: the chunk decided it`, async () => {
          const { host, held, state } = awaiting(keyedGroups({ members: ['A'] }), ['k1', 'k2'], 'k1');
          held.release();
          const stream = open(host);
          assert.equal((await stream.next()).done, false);
          if (abandoned === 'returns from it') assert.equal((await stream.return(undefined)).done, true);
          assert.deepEqual(state().route, SERVED);
          assert.deepEqual(await Promise.all([host.send(), host.send()]), ['served', 'served']);
          assert.deepEqual(host.dispatched, ['A:k1', 'A:k1', 'A:k1'], 'no request is passed over the key');
        });
      }


      it('reports no outcome for a key whose signing fails before anything is sent, whatever its authorizer throws: the key is not cooled, and its trial is left undecided', async () => {
        const thrown = { 'a plain error': () => new Error('synthetic signing failure'), 'a provider\'s refusal of the credential': () => failure(INVALID_KEY, 'synthetic-model') };
        for (const [what, error] of Object.entries(thrown)) for (const key of ['awaits its trial', 'has no history'] as const) for (const call of ['buffered', 'streaming', 'count'] as const) {
          const name = `${what}, on a key that ${key}, ${call}`;
          const failing = { now: true };
          const throwing = (inner: CompiledAuthenticationResolver): CompiledAuthenticationResolver => ({
            ...inner,
            candidates: (identity, credentialScope) => {
              const listing = inner.candidates!(identity, credentialScope);
              return {
                ...listing,
                candidates: listing.candidates.map((candidate) => !candidate.enabled ? candidate : {
                  ...candidate,
                  authorizer: (operation) => {
                    const authorize = candidate.authorizer(operation);
                    return async (request, context) => {
                      if (failing.now) throw error();
                      return authorize(request, context);
                    };
                  },
                }),
              };
            },
          });
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['k1'] }), throwing);
          if (key === 'awaits its trial') {
            host.fail('A', 'k1', REFUSED);
            host.advance(STEP);
          }
          const before = host.keyState('A', 'k1');
          const send = (): Promise<unknown> => call === 'count'
            ? host.engine.countTokens(ADDRESS, REQUEST, executionContext()).then(() => 'served', (failed: unknown) => failed)
            : host.send({ stream: call === 'streaming' });
          assert.notEqual(await send(), 'served', name);
          assert.deepEqual(host.picks.map((pick) => pick.claims), [call !== 'count'], `${name}: the key was picked`);
          assert.deepEqual(host.dispatched, [], name);
          assert.ok(host.reports.length > 0 && host.reports.every((outcome) => outcome === undefined), `${name}: the attempt reports no outcome`);
          assert.deepEqual(host.keyState('A', 'k1'), before, name);
          // The next request picks the key: as the trial where it awaited one, and with no step taken either way.
          failing.now = false;
          assert.equal(await send(), 'served', name);
          assert.deepEqual(host.dispatched, ['A:k1'], name);
        }
      });

      it('reports each attempt\'s own provider failure, one for each key that was sent to', async () => {
        for (const stream of [false, true]) {
          const host = tracked(keyedGroups(), keysOn({ A: ['a1'], B: ['b1'] }));
          Object.assign(host.script, { 'A:a1': REFUSED, 'B:b1': UNAVAILABLE });
          assert.equal(await host.send({ stream }), 503);
          assert.deepEqual(host.dispatched, ['A:a1', 'B:b1']);
          const failures = host.reports.flatMap((outcome) => outcome !== undefined && 'error' in outcome ? [outcome.error] : []);
          assert.deepEqual(failures.map((error) => [error.kind, error.kind === 'Provider' ? error.statusCode : undefined]), [['Provider', 403], ['Provider', 503]]);
        }
      });

      it('cools a key the request moved to when its buffered call is refused, as it cools the first key: the next request signs with neither', async () => {
        const source = keyedGroups();
        assert.deepEqual([source.deploymentGroups[0]!.deploymentIds, source.deploymentGroups[0]!.totalNativeAttemptCeiling], [['A', 'B'], 2]);
        const host = tracked(source, keysOn({ A: ['k1', 'k2', 'k3'] }));
        Object.assign(host.script, { 'A:k1': INVALID_KEY, 'A:k2': INVALID_KEY });
        assert.equal(await host.send(), INVALID_KEY.status);
        assert.deepEqual(host.dispatched, ['A:k1', 'A:k2'], 'the move spends the Group\'s second attempt');
        for (const key of ['k1', 'k2']) assert.equal(host.keyState('A', key).slot?.cooledDownUntil, START + STEP, key);
        assert.equal(await host.send(), 'served');
        assert.deepEqual(host.dispatched.slice(2), ['A:k3']);
      });
    });

    describe('a request whose keys are all cooling', () => {
      it('is refused without a provider call for the rest of the cooldown where its one key in a pooled slot cools, and the key is then tried once', async () => {
        const pool: Pool = (_identity, credentialScope) => ({ pooled: true, keys: [{ candidateId: `${credentialScope}-key` }] });
        const host = tracked(keyedGroups({ members: ['A'] }), pool);
        const one = { context: { credentialScope: 'workspace-one' } };
        const two = { context: { credentialScope: 'workspace-two' } };
        host.script['A:workspace-one-key'] = REFUSED;
        assert.equal(await host.send(one), 403);
        host.advance(STEP / 5);
        const cooled = host.state();
        assert.deepEqual(await host.send(one), { keysCooling: STEP - STEP / 5 });
        assert.deepEqual(await host.send({ ...one, stream: true }), { keysCooling: STEP - STEP / 5 });
        assert.deepEqual(host.dispatched, ['A:workspace-one-key'], 'no provider call while it cools');
        assert.deepEqual(host.state(), cooled, 'a refusal counts against no key');
        assert.equal(await host.send(two), 'served', 'another workspace\'s key keeps serving');
        // After the cooldown one request is the trial. Refused again, the key cools for the doubled step.
        host.advance(STEP - STEP / 5);
        assert.equal(await host.send(one), 403);
        assert.deepEqual(await host.send(one), { keysCooling: STEP * FACTOR });
        host.advance(STEP * FACTOR);
        delete host.script['A:workspace-one-key'];
        assert.deepEqual([await host.send(one), await host.send(one)], ['served', 'served']);
        assert.deepEqual(host.dispatched, ['A:workspace-one-key', 'A:workspace-two-key', 'A:workspace-one-key', 'A:workspace-one-key', 'A:workspace-one-key']);
      });


      it('carries the shortest wait across its routes as the retry-after, each route waiting for the later of its two scopes', async () => {
        const source = keyedGroups();
        const host = tracked(source, keysOn({ A: ['a1'], B: ['b1'] }));
        const short = RETRY_CAP / 5;
        const longer = short * 2;
        assert.ok(longer < STEP);
        // A's key cools across its slot for the step and on A for the short time; B's key cools on B for the longer time.
        host.fail('A', 'a1', INVALID_KEY);
        host.fail('A', 'a1', { ...RATE_LIMITED, retryAfterMs: short });
        host.fail('B', 'b1', { ...RATE_LIMITED, retryAfterMs: longer });
        host.advance(short / 2);
        assert.deepEqual(await host.send(), { keysCooling: longer - short / 2 });
        // B's cooldown ends and another attempt is its trial: a trial in flight is not a wait the caller can be told.
        host.advance(longer - short / 2);
        const other = host.claim('B', 'b1');
        assert.equal(typeof other, 'function');
        assert.deepEqual(await host.send(), { keysCooling: 'no retry-after' });
        assert.deepEqual(host.dispatched, []);
        other!();
        assert.equal(await host.send(), 'served');
        assert.deepEqual(host.dispatched, ['B:b1']);
      });

      it('takes an upstream\'s failure that names what the router\'s refusal names, and carries a status, for a provider\'s failure', async () => {
        const cooling = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['a1'] }));
        cooling.fail('A', 'a1', REFUSED);
        const own: unknown = await cooling.engine.respond(ADDRESS, REQUEST, executionContext()).then(() => undefined, (error: unknown) => error);
        const refusal = extractRouterErrorData(own);
        assert.ok(isKeyCoolingRefusal(own) && refusal?.kind === 'Provider' && refusal.providerCode !== undefined && refusal.statusCode === undefined);
        assert.equal(refusal.subkind, UNAVAILABLE.subkind);
        const names = { provider: refusal.provider, providerCode: refusal.providerCode };
        const answered = async (outcome: KeyFailure) => {
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['a1'] }));
          host.script['A:a1'] = outcome;
          return { ended: await host.send(), dispatched: host.dispatched, key: host.keyState('A', 'a1') };
        };
        const plain = await answered(UNAVAILABLE);
        assert.deepEqual([plain.ended, plain.dispatched], [UNAVAILABLE.status, ['A:a1']]);
        assert.deepEqual(await answered({ ...UNAVAILABLE, names }), plain);
        // Nor is it one of the refusals a request that sent nothing is told as one: the router's own stands alone beside it, and it is never replaced.
        const upstream = failure({ ...UNAVAILABLE, names }, 'synthetic-model');
        const told = new CoolingRefusals(() => START);
        told.note(own);
        told.note(upstream);
        assert.equal(told.surfaced(own, 'synthetic-model', 'Group root'), own);
        told.note(own);
        assert.equal(told.surfaced(upstream, 'synthetic-model', 'Group root'), upstream);
        assert.notEqual(told.surfaced(own, 'synthetic-model', 'Group root'), own, 'two of the router\'s own refusals are told as one');
      });

      it('carries no retry-after once the cooldown it would have told has ended by the time the request is refused', async () => {
        for (const past of [0, 1]) {
          const host = tracked(keyedGroups({ members: ['A'] }), keysOn({ A: ['a1'] }));
          host.fail('A', 'a1', REFUSED);
          // The cooldown ends after the keys' health is read and before the refusal is made.
          host.hooks.snapshotRead = () => {
            delete host.hooks.snapshotRead;
            host.advance(STEP + past);
          };
          assert.deepEqual(await host.send(), { keysCooling: 'no retry-after' }, `${past}ms after the cooldown's end`);
          assert.equal(host.hooks.snapshotRead, undefined);
          assert.deepEqual(host.dispatched, []);
        }
      });

    });

    describe('a Group with fallback Groups', () => {
      it('goes on to the fallback of a root Group whose every key is cooling', async () => {
        const source = keyedGroups({ members: ['A'], fallback: 'C' });
        assert.deepEqual(source.deploymentGroups.map((group) => group.deploymentIds), [['A'], ['C']]);
        const host = tracked(source, keysOn({ A: ['a1'], C: ['c1'] }));
        host.fail('A', 'a1', REFUSED);
        assert.equal(await host.send(), 'served');
        assert.equal(await host.send({ stream: true }), 'served');
        assert.deepEqual(host.dispatched, ['C:c1', 'C:c1']);
      });

      for (const stream of [false, true]) {
        const how = stream ? 'streaming' : 'buffered';
        const BAD_GATEWAY: KeyFailure = { status: 502, subkind: 'ServiceUnavailable' };
        const real = [[UNAVAILABLE, 503], ['timeout', 'Timeout']] as const;

        it(`gives the caller the failure of the Group that was sent to, where a fallback Group's keys are all cooling (${how})`, async () => {
          for (const [rootFailure, received] of real) {
            const source = keyedGroups({ members: ['B'], fallback: 'A' });
            assert.deepEqual(source.deploymentGroups.map((group) => group.deploymentIds), [['B'], ['A']]);
            const host = tracked(source, keysOn({ A: ['a1'], B: ['b1'] }));
            host.fail('A', 'a1', REFUSED);
            host.script['B:b1'] = rootFailure;
            assert.equal(await host.send({ stream }), received);
            assert.deepEqual(host.dispatched, ['B:b1']);
          }
        });

        it(`passes a fallback Group whose keys are all cooling and goes on to the next fallback of the Group that failed (${how})`, async () => {
          for (const [rootFailure] of real) {
            const source = keyedGroups({ members: ['B'], tree: [{ members: ['A'] }, { members: ['D'] }] });
            assert.deepEqual(source.deploymentGroups.map((group) => group.deploymentIds), [['B'], ['A'], ['D']]);
            assert.deepEqual(source.deploymentGroups[0]!.routing.fallbackRules.map((rule) => rule.fallbackGroupIds.length), [2, 2]);
            const host = tracked(source, keysOn({ A: ['a1'], B: ['b1'], D: ['d1'] }));
            host.fail('A', 'a1', REFUSED);
            host.script['B:b1'] = rootFailure;
            assert.equal(await host.send({ stream }), 'served');
            assert.deepEqual(host.dispatched, ['B:b1', 'D:d1']);
          }
        });

        it(`still consults the own fallback rule of a fallback Group whose keys are all cooling, for an unavailable provider (${how})`, async () => {
          for (const [rootFailure, received] of real) {
            const chain = () => {
              const source = keyedGroups({ members: ['B'], chain: [{ members: ['A'] }, { members: ['C'] }] });
              assert.deepEqual(source.deploymentGroups.map((group) => group.deploymentIds), [['B'], ['A'], ['C']]);
              const host = tracked(source, keysOn({ A: ['a1'], B: ['b1'], C: ['c1'] }));
              host.fail('A', 'a1', REFUSED);
              host.script['B:b1'] = rootFailure;
              return host;
            };
            const serving = chain();
            assert.equal(await serving.send({ stream }), 'served');
            assert.deepEqual(serving.dispatched, ['B:b1', 'C:c1']);
            // The Group reached that way fails for real: its failure is the last one a provider gave.
            const failing = chain();
            failing.script['C:c1'] = BAD_GATEWAY;
            assert.equal(await failing.send({ stream }), 502);
            assert.deepEqual(failing.dispatched, ['B:b1', 'C:c1']);
            // Its keys are cooling as well: the one failure a provider gave stands.
            const cooling = chain();
            cooling.fail('C', 'c1', REFUSED);
            assert.equal(await cooling.send({ stream }), received);
            assert.deepEqual(cooling.dispatched, ['B:b1']);
          }
        });

        it(`refuses a request that sent nothing, and whose fallback Groups' keys are all cooling too, with the shortest wait across its Groups (${how})`, async () => {
          const unit = RETRY_CAP / 5;
          const waits = (...units: readonly number[]): readonly KeyFailure[] => units.map((count) => ({ ...RATE_LIMITED, retryAfterMs: unit * count }));
          for (const [root, fallback] of [waits(1, 2), waits(2, 1)]) {
            const host = tracked(keyedGroups({ members: ['A'], fallback: 'C' }), keysOn({ A: ['a1'], C: ['c1'] }));
            host.fail('A', 'a1', root!);
            host.fail('C', 'c1', fallback!);
            host.advance(unit / 2);
            assert.deepEqual(await host.send({ stream }), { keysCooling: unit - unit / 2 });
            assert.deepEqual(host.dispatched, []);
          }
          // Three Groups in a line, the one in the middle with the shortest wait.
          const source = keyedGroups({ members: ['A'], chain: [{ members: ['C'] }, { members: ['D'] }] });
          assert.deepEqual(source.deploymentGroups.map((group) => group.deploymentIds), [['A'], ['C'], ['D']]);
          const line = tracked(source, keysOn({ A: ['a1'], C: ['c1'], D: ['d1'] }));
          const [first, middle, last] = waits(3, 1, 2);
          line.fail('A', 'a1', first!);
          line.fail('C', 'c1', middle!);
          line.fail('D', 'd1', last!);
          line.advance(unit / 2);
          assert.deepEqual(await line.send({ stream }), { keysCooling: unit - unit / 2 });
          assert.deepEqual(line.dispatched, []);
        });

        it(`tells no wait where the shortest cooldown ended while a later Group was read (${how})`, async () => {
          const unit = RETRY_CAP / 5;
          const host = tracked(keyedGroups({ members: ['A'], fallback: 'C' }), keysOn({ A: ['a1'], C: ['c1'] }));
          host.fail('A', 'a1', { ...RATE_LIMITED, retryAfterMs: unit });
          host.fail('C', 'c1', { ...RATE_LIMITED, retryAfterMs: unit * 4 });
          // Each Group reads health once as it is ordered. The root's cooldown ends before the fallback Group is.
          let reads = 0;
          host.hooks.healthRead = () => { if ((reads += 1) === 2) host.advance(unit * 2); };
          assert.deepEqual(await host.send({ stream }), { keysCooling: 'no retry-after' });
          assert.equal(reads, 2);
          assert.deepEqual(host.dispatched, []);
        });

        it(`refuses a request that sent nothing with the key-cooling error and no retry-after where a trial in flight holds back one of its Groups (${how})`, async () => {
          // Another attempt is the trial of the root's key, while the fallback Group's key cools.
          const trial = tracked(keyedGroups({ members: ['A'], fallback: 'C' }), keysOn({ A: ['a1'], C: ['c1'] }));
          trial.fail('A', 'a1', REFUSED);
          trial.advance(STEP);
          trial.fail('C', 'c1', REFUSED);
          const other = trial.claim('A', 'a1');
          assert.equal(typeof other, 'function');
          assert.deepEqual(await trial.send({ stream }), { keysCooling: 'no retry-after' });
          assert.deepEqual(trial.dispatched, []);
          // The root's key cools, and the fallback Group loses its key's trial to another attempt as it picks.
          const pick = tracked(keyedGroups({ members: ['A'], fallback: 'C' }), keysOn({ A: ['a1'], C: ['c1'] }));
          pick.fail('C', 'c1', REFUSED);
          pick.advance(STEP);
          pick.fail('A', 'a1', REFUSED);
          let taken: KeyAttempt | undefined;
          assert.deepEqual(await pick.send({ stream, context: { admitFidelity: () => { taken ??= pick.claim('C', 'c1'); } } }), { keysCooling: 'no retry-after' });
          assert.equal(typeof taken, 'function');
          assert.deepEqual(pick.picks.map((entry) => entry.claims), [true], 'the fallback Group was refused at its pick');
          assert.deepEqual(pick.dispatched, []);
        });

      }
    });

    describe('a key lost between ordering and the pick', () => {
      /** A request during whose admission another attempt takes the trial of `key` on `deploymentId`, once `admissions` are reached. */
      const losingTrial = (host: ReturnType<typeof tracked>, deploymentId: string, key: string, admissions = 1) => {
        const taken: { other?: KeyAttempt | undefined } = {};
        let reached = 0;
        const context: Partial<CompiledExecutionContext> = {
          admitFidelity: () => {
            reached += 1;
            if (reached === admissions) taken.other = host.claim(deploymentId, key);
          },
        };
        return { context, taken };
      };

      for (const stream of [false, true]) {
        const how = stream ? 'streaming' : 'buffered';

        it(`ends the Group's call with the key-cooling error when its first deployment is left no key, without calling the deployment that could have served, and counts it against nothing (${how})`, async () => {
          const host = tracked(keyedGroups(), keysOn({ A: ['a1'], B: ['b1'] }));
          host.script['A:a1'] = REFUSED;
          assert.equal(await host.send(), 'served');
          assert.deepEqual(host.dispatched, ['A:a1', 'B:b1']);
          delete host.script['A:a1'];
          host.advance(STEP);
          const before = host.state();
          const { context, taken } = losingTrial(host, 'A', 'a1');
          assert.deepEqual(await host.send({ stream, context }), { keysCooling: 'no retry-after' });
          assert.equal(typeof taken.other, 'function', 'the other attempt took the trial');
          assert.deepEqual(host.dispatched, ['A:a1', 'B:b1'], 'nothing is sent to A, and B is not called');
          taken.other!();
          assert.deepEqual(host.state(), before);
        });

        it(`moves on from a later deployment that is left no key, so the caller receives the earlier deployment's failure, and counts it against nothing (${how})`, async () => {
          const host = tracked(keyedGroups(), keysOn({ A: ['a1'], B: ['b1'] }));
          Object.assign(host.script, { 'A:a1': UNAVAILABLE, 'B:b1': REFUSED });
          assert.equal(await host.send(), 403);
          host.advance(STEP);
          const before = host.state();
          const { context, taken } = losingTrial(host, 'B', 'b1');
          assert.equal(await host.send({ stream, context }), 503);
          assert.equal(typeof taken.other, 'function');
          assert.deepEqual(host.dispatched, ['A:a1', 'B:b1', 'A:a1'], 'one provider call, to A');
          taken.other!();
          // A's own failure is not about its key: no key's state changed.
          assert.deepEqual(host.state(), before);
        });

        it(`goes on to a root Group's fallback when the root's first deployment is left no key, and past a fallback Group left none to the failure that led to it (${how})`, async () => {
          const root = tracked(keyedGroups({ members: ['A'], fallback: 'C' }), keysOn({ A: ['a1'], C: ['c1'] }));
          root.fail('A', 'a1', REFUSED);
          root.advance(STEP);
          const lost = losingTrial(root, 'A', 'a1');
          assert.equal(await root.send({ stream, context: lost.context }), 'served');
          assert.equal(typeof lost.taken.other, 'function');
          assert.deepEqual(root.dispatched, ['C:c1']);

          const fallback = tracked(keyedGroups({ members: ['B'], fallback: 'A' }), keysOn({ A: ['a1'], B: ['b1'] }));
          fallback.fail('A', 'a1', REFUSED);
          fallback.advance(STEP);
          fallback.script['B:b1'] = UNAVAILABLE;
          // The fallback Group is ordered after the root fails, so the trial is taken at its own admission, the second.
          const later = losingTrial(fallback, 'A', 'a1', 2);
          assert.equal(await fallback.send({ stream, context: later.context }), 503);
          assert.equal(typeof later.taken.other, 'function');
          assert.deepEqual(fallback.dispatched, ['B:b1']);
        });
      }
    });

    describe('a follow-up turn retried in place', () => {
      // A turn that carries an earlier assistant answer: a follow-up, which retries a failing deployment in place.
      const FOLLOW_UP: CanonicalResponseRequest = { ...REQUEST, input: [
        { type: 'message', role: 'user', content: 'What is the answer?' },
        { type: 'message', role: 'assistant', assistantMessageId: 'msg_fixture', content: [{ type: 'output_text', text: 'Let me check.', annotations: [] }] },
        { type: 'message', role: 'user', content: 'And then?' },
      ] };
      /** The ordered strategy with in-place retries on a follow-up turn: up to three native calls a visit. */
      const RETRYING: RoutingStrategy = {
        ...ORDERED, maximumNativeAttempts: 6, withinGroupRetryableFailureClasses: [...EVERY_CLASS], fallbackEligibleFailureClasses: [...EVERY_CLASS],
        followUpRetry: { attemptsPerDeployment: 3, backoffMs: [500, 1000], maxRetryAfterMs: 10_000 },
      };
      /** Only B's slot is pooled, with two keys; A and C each sign with their one key. */
      const pool: Pool = ({ deployment }) => deployment.deploymentId === 'B'
        ? { pooled: true, keys: [{ candidateId: 'b1' }, { candidateId: 'b2' }] }
        : { pooled: false, keys: [{ candidateId: 'k1' }] };

      for (const stream of [false, true]) {
        const how = stream ? 'streaming' : 'buffered';

        it(`ends with the last provider failure, never the budget, when a retry finds no key left on the Group's last visit (${how})`, async () => {
          for (const left of ['every key tried', 'the other key cooling'] as const) {
            // Three members and two visits: B's visit is the last, so C is never entered.
            const host = tracked(routedGroups(RETRYING, { members: ['A', 'B', 'C'], maxTotalNativeAttempts: 2 }), pool, undefined, { sleep: async () => {} });
            Object.assign(host.script, { 'A:k1': 'timeout', 'B:b1': UNAVAILABLE, 'B:b2': UNAVAILABLE });
            if (left === 'the other key cooling') host.fail('B', 'b2', REFUSED);
            // A's timeouts are not B's 503: the call ends with the failure of B's last provider call.
            assert.equal(await host.send({ stream, request: FOLLOW_UP }), 503, left);
            assert.deepEqual(host.dispatched, ['A:k1', 'A:k1', 'A:k1', 'B:b1', ...(left === 'every key tried' ? ['B:b2'] : [])], left);
          }
        });

      }
    });

    describe('counts, and deployments that are not pooled', () => {
      it('counts with the first enabled key whatever its health, claims no trial, is never refused, and reports as an attempt that claims none', async () => {
        const source = keyedGroups({ members: ['A'] });
        const host = tracked(source, keysOn({ A: ['k1', 'k2'] }));
        const count = () => host.engine.countTokens(ADDRESS, REQUEST, executionContext()).then(() => 'counted', () => 'failed');
        // A key with no history: the count's refusal cools it.
        host.script['A:k1'] = INVALID_KEY;
        await count();
        assert.equal(host.keyState('A', 'k1').slot?.cooledDownUntil, START + STEP);
        // While it cools, a count still uses it, and neither a success nor a refusal changes its state.
        const cooled = host.keyState('A', 'k1');
        delete host.script['A:k1'];
        await count();
        host.script['A:k1'] = INVALID_KEY;
        await count();
        assert.deepEqual(host.keyState('A', 'k1'), cooled);
        // While another attempt is its trial, a count is not refused and leaves the trial with that attempt.
        host.advance(STEP);
        const other = host.claim('A', 'k1');
        delete host.script['A:k1'];
        await count();
        assert.equal(host.keyState('A', 'k1').slot?.trialHeld, true);
        other!();
        // A count takes no trial: the key still awaits one, which the next request is.
        await count();
        assert.notEqual(host.keyState('A', 'k1').slot?.trialHeld, true);
        assert.equal(host.keyState('A', 'k1').slot?.cooledDownUntil, START + STEP);
        assert.deepEqual(host.dispatched, ['A:k1', 'A:k1', 'A:k1', 'A:k1', 'A:k1']);
        assert.equal(host.picks.length, 5);
        assert.ok(host.picks.every((pick) => pick.claims === false && pick.route === keyIds(source, 'A', 'k1').route));
        assert.equal(await host.send(), 'served');
        assert.equal(host.dispatched.at(-1), 'A:k1');
        assert.equal(host.picks.at(-1)?.claims, true);
      });


      it('reads health as a Group is entered exactly as before where no member\'s slot is pooled: not at all under a strategy that walks its members in order', async () => {
        /** An engine whose tracker counts the times its health is read as a snapshot. */
        const counting = (source: CompiledProviderConfiguration, authentication: CompiledAuthenticationResolver) => {
          let snapshots = 0;
          const spied = (inner: HealthTracker): HealthTracker => ({
            ...inner,
            snapshot: () => { snapshots += 1; return inner.snapshot(); },
          });
          const { engine, dispatched } = keyedEngine(source, authentication, undefined, { health: spied(createHealthTracker()) });
          const send = async (stream: boolean): Promise<number> => {
            const before = snapshots;
            if (stream) await drain(engine.stream(ADDRESS, { ...REQUEST, stream: true }, executionContext()));
            else await engine.respond(ADDRESS, REQUEST, executionContext());
            return snapshots - before;
          };
          return { send, dispatched };
        };
        const ordered = keyedGroups();
        const hosts: Readonly<Record<string, () => CompiledAuthenticationResolver>> = {
          'lists no keys': () => unlistedAuthentication(),
          'lists one key in a slot that is not pooled': () => testCandidateAuthentication(() => ({ keys: [{ candidateId: 'k1' }] }), credentialLog()),
        };
        for (const [name, authentication] of Object.entries(hosts)) {
          for (const stream of [false, true]) {
            assert.equal(await counting(ordered, authentication()).send(stream), 0, `${name}, in order, ${stream ? 'streaming' : 'buffered'}`);
          }
        }
        // Where a member's slot is pooled its keys' health is read.
        const pooled = (): CompiledAuthenticationResolver => testCandidateAuthentication(() => ({ pooled: true, keys: [{ candidateId: 'k1' }] }), credentialLog());
        assert.ok(await counting(ordered, pooled()).send(false) > 0);
      });

    });
  });
});

it('every Responses host row\'s continuation domain reads OpenAI\'s reasoning state as its own, so another host\'s item is foreign', () => {
  // A domain with no row reads nothing as foreign, and would forward another host's encrypted reasoning.
  for (const host of RESPONSES_HOSTS) assert.deepEqual(nativeReplayStateTypes(host.continuationDomainId), ['openai.reasoning'], host.implementationId);
});
