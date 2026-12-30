import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { declareFixtureUpstreams, validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { assertNoEngineParts, recordingHost } from './host-view.fixtures.js';
import * as publicEngine from './index.js';
import { Owners } from './groups/owners.js';
import { GroupDirectory } from './loading/group-directory.js';
import { KeySelection } from './credentials/key-selection.js';
import { MemberEligibility } from './admission/member-eligibility.js';
import { TransportSelection } from './routing/transport-selection.js';
import { PinServability } from './routing/pin-servability.js';
import { ServingReceipts } from './affinity/serving-receipts.js';
import { ContinuationAffinity } from './affinity/continuation-affinity.js';
import { FileAffinity } from './affinity/file-affinity.js';
import { NativeFallback } from './fallback/native-fallback.js';
import { StreamedResponse } from './execution/streamed-response.js';
import { BufferedResponse } from './execution/buffered-response.js';
import { TokenCount } from './execution/token-count.js';
import { ModelGroupWalk } from './execution/model-group-walk.js';
import { CallAdmission } from './execution/call-admission.js';
import { RequestInspection } from './discovery/request-inspection.js';
import { ModelGroupPlanner } from './routing/model-group-plan.js';
import { BatchDispatch } from './batch/batch-dispatch.js';
import { GroupInventory } from './discovery/group-inventory.js';
import { CallOptions } from './execution/call-options.js';
import { MemberRouter } from './execution/member-router.js';
import { testCandidateAuthentication, testStaticAuthentication, type TestCredentialLog, type TestCredentialPool } from './compiled-authentication.fixtures.js';
import type { CompiledAuthenticationResolver } from './bindings/compiled-bindings.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  fallbackTargetModelIds,
  indexModelMetadata,
  memberOnlyGroup,
  memberOnlyGroupId,
  retargetGroupReferences,
  sealArtifact,
  type CompiledProviderConfiguration,
  type TenantConfiguration,
  type StrategyTree,
  compiledStrategyTree,
  compileOperatorModelGroupStrategy,
  compileReviewedModelGroupStrategy,
  type ModelGroupStrategyRegistrySnapshot,
  type ModelMetadataArtifact,
  type CatalogueArtifact,
  type BehaviorContractRegistrySnapshot,
} from '@tokedex/provider-configuration';
import fc from 'fast-check';
import { parseServingSelection } from './contracts/serving-selection.js';
import { publicErrorFor } from './serving/public-error-mapping.js';
import {
  compileWithModelGroups,
  modelGroupInputs,
  directGroupId,
  testModelId,
  openAiPrices,
  price,
  syntheticModelMetadata,
} from '../../provider-configuration/src/model-group-coverage.fixtures.js';
import { extractRouterErrorData, ProviderError } from '@tokedex/core';
import { createInMemoryContinuationLeaseStore, FidelityError, type CanonicalResponseRequest, type ContinuationLeaseStore, type FidelityDecision } from '@tokedex/core/ir';
import { decodeCompiledAnthropicRequest } from '@tokedex/codecs/anthropic';
import { decodeChatSdkRequest, decodeRequest as decodeChatRequest } from '@tokedex/codecs/openai-chat';
import { testCatalogueRegistries } from '../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { openAiContractFixtures } from '../../providers/openai/src/contract.fixtures.js';
import { anthropicContractFixtures } from '../../providers/anthropic/src/contract.fixtures.js';
import { createHealthTracker, isKeyCoolingRefusal, KEY_COOLDOWN_POLICY, type HealthTracker, type KeyPick } from './credentials/health/index.js';
import { createInMemoryResponseContinuationStore } from './continuation/response-store.js';
import { MAX_RESPONSE_CONTINUATION_RECORD_BYTES, PublicToolTurnTooLargeError, ResponseContinuationKeyError } from './continuation/response-store-limits.js';
import type { TrustedModelMetadata } from '@tokedex/provider-configuration';
import { CompiledGroupConfiguration, CompiledGroupEngine } from './compiled-group-engine.js';
import {
  admitCompiledGroups,
  inspectAdmittedRouterRankings,
  resolveShadowRouter,
} from './loading/group-loading.js';
import type { CompiledModelGroupAdmission, CompiledServingReceipt } from './contracts/receipts.js';
import type { CompiledForeignMembers } from './host/inventory-types.js';
import type { CompiledEnginePorts } from './host/engine-ports.js';
import {
  CompiledFidelityRefusal,
  CompiledModelUnavailableError,
  CompiledGroupError,
  CompiledInputModalityRefusal,
  CompiledProviderExcludedError,
  CompiledProviderConfinementError,
} from './groups/compiled-group-errors.js';
import { testArtifact, testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { imageFixtureAuthority } from './compiled-configuration.fixtures.js';
import { compiledGroupPublicMessage, compiledInputModalityMessage } from './serving/compiled-public-reasons.js';
import { canonicalResponseHistory, continuationRoot } from './serving/continuation.js';
import { DialectRoutePlan, DialectRouteTable } from './serving/dialect-bindings.js';
import { openAiChatDialectBinding } from './serving/standard-bindings.js';
import { DocumentInputError } from '@tokedex/core/provider-utils';
import { precomputeCompiledGroups, restoreBuildValidatedCompiledGroups } from './internal/build-validated-groups.js';
import { createEngine, type CompiledEngine } from './engine.js';

function catalogueReceipt(value: CompiledServingReceipt | undefined) {
  assert.ok(value && value.kind !== 'provider-managed');
  return value;
}

const DIALECTS = ['openai.chat-completions', 'anthropic.messages', 'openai.responses'] as const;
type Dialect = (typeof DIALECTS)[number];

const AUTHORITY = testCatalogue();
const REGISTRIES = testCatalogueRegistries(AUTHORITY);
// Each member's own Group, the one its model id addresses, on the given client dialect.
const memberGroup = (modelId: string, clientDialectId: Dialect) => directGroupId(AUTHORITY, modelId, clientDialectId);

// Public selections and native responder keys are deliberately separate.
function wireModel(publicModelId: string): string {
  const groupId = memberGroup(publicModelId, 'openai.chat-completions');
  const group = AUTHORITY.compiled.deploymentGroups.find((candidate) => candidate.groupId === groupId)!;
  return AUTHORITY.compiled.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!.upstreamModelId;
}

const ALL_CLASSES = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error', 'context-length-exceeded'] as const;

interface ModelGroupSpec {
  readonly providers?: readonly string[];
  readonly memberProviders?: Readonly<Record<string, readonly string[]>>;
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly models: readonly string[];
  readonly ranking?: 'ordered' | 'cost' | 'quality';
  readonly maxRequestNativeAttempts?: number;
  readonly fallbackEligibleFailureClasses?: readonly (typeof ALL_CLASSES)[number][];
  readonly rankingVariants?: Readonly<Record<string, string>>;
  readonly operatorStrategy?: StrategyTree;
  /** The client dialects every member is addressed on; all three by default. */
  readonly dialects?: readonly Dialect[];
}

const STRATEGY_REGISTRY = testArtifact('model-group-strategy-registry.v1.json') as ModelGroupStrategyRegistrySnapshot;

function strategyFor(ranking: NonNullable<ModelGroupSpec['ranking']>) {
  return STRATEGY_REGISTRY.strategies.find((strategy) => strategy.id === `model-group.${ranking}.v1`)!;
}

type TenantEdit = (tenant: Omit<TenantConfiguration, 'revision' | 'contentDigest'>) => Omit<TenantConfiguration, 'revision' | 'contentDigest'>;

function customModelGroupTenant(tenant: Parameters<TenantEdit>[0], catalogue: CatalogueArtifact, behaviorRegistry: BehaviorContractRegistrySnapshot, addedGroupIds: readonly string[]): Parameters<TenantEdit>[0] {
  const groups = new Map(tenant.deploymentGroups.map((group) => [group.groupId, group]));
  const deployments = new Map(tenant.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const endpoints = new Map(catalogue.endpoints.map((endpoint) => [endpoint.endpointId, endpoint]));
  const registry = {
    contracts: new Map(behaviorRegistry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract])),
    domains: new Map(behaviorRegistry.parameterDomains.map((domain) => [domain.parameterDomainId, domain])),
  };
  // Keep direct-address controls as well as edited member-only/twin references.
  const groupIds = new Set([
    // Every direct Group of the test catalogue's models: the tests address members by model id.
    ...tenant.deploymentGroups.filter((group) => !group.publicModelId.startsWith('aa/')).map((group) => group.groupId),
    // The custody comparison also exercises the reviewed Google projection directly.
    ...tenant.deploymentGroups.filter((group) => group.clientDialectId === 'anthropic.messages' && group.publicModelId === 'aa/google').map((group) => group.groupId),
    ...addedGroupIds,
    ...(tenant.modelGroups ?? []).flatMap((group) => group.models.flatMap((member) => member.deploymentGroups.map((ref) => ref.groupId))),
  ]);
  const nativeTargets = (deploymentId: string) => {
    const source = deployments.get(deploymentId)!;
    const endpoint = endpoints.get(source.endpointId)!;
    const modelIds = new Set(endpoint.routes.flatMap((route) => fallbackTargetModelIds(route.behaviorBindings, registry)));
    return tenant.deployments.filter((candidate) => candidate.enabled && candidate.providerTenantId === source.providerTenantId
      && endpoints.get(candidate.endpointId)!.providerApiId === endpoint.providerApiId
      && modelIds.has(endpoints.get(candidate.endpointId)!.modelId));
  };
  for (const id of groupIds) {
    const source = groups.get(id);
    if (source === undefined) continue; // An edit may deliberately release a direct address.
    for (const rule of source.routing.fallbackRules) for (const target of rule.fallbackGroupIds) groupIds.add(target);
    // Named native targets are authorized through compatible public Groups,
    // not just the Endpoint/deployment dependencies required by the compiler.
    const targets = new Set(source.deploymentIds.flatMap((deploymentId) => nativeTargets(deploymentId).map((target) => target.deploymentId)));
    for (const candidate of tenant.deploymentGroups) {
      if (candidate.enabled && candidate.clientDialectId === source.clientDialectId && candidate.operationId === source.operationId
        && candidate.deploymentIds.some((deploymentId) => targets.has(deploymentId))) groupIds.add(candidate.groupId);
    }
  }
  const deploymentGroups = tenant.deploymentGroups.filter((group) => groupIds.has(group.groupId));
  const deploymentIds = new Set(deploymentGroups.flatMap((group) => group.deploymentIds));
  for (const id of deploymentIds) for (const target of nativeTargets(id)) deploymentIds.add(target.deploymentId);
  return { ...tenant, deploymentGroups, deployments: tenant.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId)) };
}

const defaultPlans = new Map<string, CompiledProviderConfiguration>();

/** Plans for each spec list compile once and come back frozen. Empty specs retain the complete test authority. */
function modelGroupPlan(specs: readonly ModelGroupSpec[], edit?: TenantEdit, strategyRegistry = STRATEGY_REGISTRY, modelMetadata?: ModelMetadataArtifact): CompiledProviderConfiguration {
  if (edit !== undefined || strategyRegistry !== STRATEGY_REGISTRY || modelMetadata !== undefined) return reviewedValidator.validate(compiledModelGroupPlan(specs, edit ?? ((tenant) => tenant), strategyRegistry, undefined, modelMetadata));
  const key = JSON.stringify(specs);
  let plan = defaultPlans.get(key);
  if (plan === undefined) {
    plan = reviewedValidator.validate(compiledModelGroupPlan(specs, (tenant) => tenant, strategyRegistry));
    defaultPlans.set(key, plan);
  }
  return plan;
}

/** Compile fixture ModelGroups against the test catalogue's reviewed sources. */
function compiledModelGroupPlan(specs: readonly ModelGroupSpec[], edit: TenantEdit, strategyRegistry: ModelGroupStrategyRegistrySnapshot, imageAuthority?: ReturnType<typeof imageFixtureAuthority>, modelMetadata?: ModelMetadataArtifact,
  catalogue = testArtifact('catalogue.v1.json') as CatalogueArtifact): CompiledProviderConfiguration {
  const { revision: _revision, contentDigest: _digest, ...tenant } = imageAuthority?.tenantConfiguration ?? testArtifact('tenant.v1.json') as TenantConfiguration;
  const behaviorContractRegistry = testArtifact('behavior-contract-registry.v1.json') as BehaviorContractRegistrySnapshot;
  const modelGroups = specs.map((spec) => ({
    modelGroupId: spec.modelGroupId, publicModelId: spec.publicModelId, enabled: true, discovery: { listed: true },
    ...(spec.providers === undefined ? {} : { providers: [...spec.providers] }),
    strategyRef: spec.operatorStrategy === undefined
      ? { modelGroupStrategyId: strategyFor(spec.ranking ?? 'ordered').id, modelGroupStrategyVersion: '2.0.0' }
      : { operator: `${spec.modelGroupId}-strategy` },
    maxRequestNativeAttempts: spec.maxRequestNativeAttempts ?? spec.models.length,
    fallbackEligibleFailureClasses: [...(spec.fallbackEligibleFailureClasses ?? ALL_CLASSES)],
    models: spec.models.map((modelId) => ({
      modelId: testModelId(modelId),
      ...(spec.memberProviders?.[modelId] === undefined ? {} : { providers: [...spec.memberProviders[modelId]] }),
      deploymentGroups: (spec.dialects ?? DIALECTS).map((clientDialectId) => ({ clientDialectId, groupId: memberGroup(modelId, clientDialectId) })),
      ...(spec.rankingVariants?.[modelId] === undefined ? {} : { rankingVariantId: spec.rankingVariants[modelId] }),
    })),
  }));
  const edited = edit({
    ...tenant, ...(modelGroups.length === 0 ? {} : { modelGroups }),
    ...(specs.some((spec) => spec.operatorStrategy !== undefined) ? { modelGroupStrategies: Object.fromEntries(specs.flatMap((spec) => spec.operatorStrategy === undefined ? [] : [[`${spec.modelGroupId}-strategy`, spec.operatorStrategy]])) } : {}),
  });
  const reviewedGroupIds = new Set(tenant.deploymentGroups.map((group) => group.groupId));
  const addedGroupIds = edited.deploymentGroups.filter((group) => !reviewedGroupIds.has(group.groupId)).map((group) => group.groupId);
  const compiled = compileProviderConfiguration({
    catalogue,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', specs.length === 0 ? edited : customModelGroupTenant(edited, catalogue, behaviorContractRegistry, addedGroupIds)),
    adapterRegistry: testArtifact('adapter-registry.v1.json'),
    behaviorContractRegistry,
    projectionContractRegistry: imageAuthority?.projectionContractRegistry ?? testArtifact('projection-contract-registry.v1.json'),
    routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'),
    modelGroupStrategyRegistry: strategyRegistry,
    // The tenant's cost and quality ModelGroups are checked against it, for custom and full-catalogue controls alike.
    modelMetadata: modelMetadata ?? testArtifact('model-metadata.v1.json'),
  });
  return compiled;
}

function address(clientDialectId: Dialect, publicModelId: string) {
  return { tenantId: 'production', clientDialectId, publicModelId } as const;
}

interface Call { readonly url: string; readonly model: string; readonly body: Record<string, unknown> }

type Responder = (call: Call, index: number) => Response | Promise<Response>;

const OPENAI_RESPONSES_RESPONSE = {
  id: 'resp_1', object: 'response', created_at: 1, model: 'upstream', status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
  usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
};
const GOOGLE_RESPONSE = {
  responseId: 'google-1', modelVersion: 'gemini',
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello from Google.' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 },
};

function success(call: Call): Response {
  const stream = call.body.stream === true || call.url.includes(':streamGenerateContent');
  // OpenAI-compatible hosts answer Chat Completions in OpenAI's shape.
  if (call.url.endsWith('/chat/completions')) {
    return stream
      ? new Response(openAiContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : Response.json(openAiContractFixtures.base.basicNativeResponse);
  }
  if (call.url === 'https://api.openai.com/v1/responses') return Response.json(OPENAI_RESPONSES_RESPONSE);
  if (call.url === 'https://api.anthropic.com/v1/messages/count_tokens') return Response.json({ input_tokens: 42 });
  if (call.url === 'https://api.anthropic.com/v1/messages') {
    return stream
      ? new Response(anthropicContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : Response.json(anthropicContractFixtures.base.basicNativeResponse);
  }
  if (call.url.includes('generativelanguage.googleapis.com')) {
    return stream
      ? new Response(`data: ${JSON.stringify(GOOGLE_RESPONSE)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : Response.json(GOOGLE_RESPONSE);
  }
  throw new Error(`unexpected provider destination: ${call.url}`);
}

function harness(responders: Readonly<Record<string, Responder>> = {}) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = url.includes('generativelanguage.googleapis.com') ? /models\/([^:]+):/u.exec(url)?.[1] ?? '' : String(body.model);
    const call = { url, model, body };
    const index = calls.filter((entry) => entry.model === model).length;
    calls.push(call);
    const responder = responders[model];
    return responder === undefined ? success(call) : responder(call, index);
  };
  return { calls, fetchImpl, models: () => calls.map((call) => call.model) };
}

const PRICES: Readonly<Record<string, { readonly input: number; readonly output: number }>> = {};

function metadata(
  prices: (endpointId: string) => { readonly input: number; readonly output: number } | undefined = (endpointId) => PRICES[endpointId],
  intelligence: TrustedModelMetadata['intelligence'] = () => undefined,
): TrustedModelMetadata {
  const price = (endpointId: string) => {
    const found = prices(endpointId);
    return found === undefined ? undefined : { input: String(found.input), output: String(found.output) };
  };
  return { modelMetadataContentDigest: 'sha256:test-metadata', publishedMetrics: ['aa-intelligence-index.v5'], price, intelligence, costPerTask: () => undefined, timePerTask: () => undefined, variants: () => undefined };
}

function engine(
  plan: CompiledProviderConfiguration,
  fetchImpl: typeof fetch,
  options: {
    readonly restored?: boolean;
    readonly health?: HealthTracker;
    readonly projections?: typeof REGISTRIES.projections;
    readonly adapters?: typeof REGISTRIES.adapters;
    readonly behaviors?: typeof REGISTRIES.behaviors;
    readonly modelMetadata?: TrustedModelMetadata;
    readonly strategyRegistry?: typeof REGISTRIES.modelGroupStrategies;
    readonly isReady?: (deploymentId: string) => boolean;
    readonly continuationStore?: ContinuationLeaseStore;
    readonly validate?: (input: unknown) => CompiledProviderConfiguration;
    readonly documentFetch?: typeof fetch;
    readonly documentLimits?: { readonly maxDocuments?: number; readonly maxTotalDocumentBytes?: number };
    readonly authentication?: CompiledAuthenticationResolver;
    readonly now?: () => number;
  } = {},
): CompiledGroupEngine {
  const composition = {
    adapters: options.adapters ?? REGISTRIES.adapters,
    projections: options.projections ?? REGISTRIES.projections,
    routingStrategies: REGISTRIES.routingStrategies,
    behaviors: options.behaviors ?? REGISTRIES.behaviors,
    modelGroupStrategies: options.strategyRegistry ?? REGISTRIES.modelGroupStrategies,
    validator: options.validate === undefined ? reviewedValidator : { validate: options.validate },
    ...(options.modelMetadata === undefined ? {} : { modelMetadata: options.modelMetadata }),
  };
  const restored = options.restored ? restoreBuildValidatedCompiledGroups(structuredClone(plan),
    JSON.parse(JSON.stringify(precomputeCompiledGroups(plan, composition))) as ReturnType<typeof precomputeCompiledGroups>, composition) : undefined;
  return new CompiledGroupEngine(restored?.input ?? plan, restored?.createComposition() ?? composition, {
    authentication: options.authentication ?? testStaticAuthentication(undefined, ({ deployment }) => options.isReady?.(deployment.deploymentId) ?? true),
    continuationStore: options.continuationStore ?? createInMemoryContinuationLeaseStore(),
    fetchImpl,
    ...(options.health === undefined ? {} : { health: options.health }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.documentFetch === undefined ? {} : { documentFetch: options.documentFetch }),
    ...(options.documentLimits === undefined ? {} : { documentLimits: options.documentLimits }),
  });
}

function chat(body: Record<string, unknown>, publicModelId: string): CanonicalResponseRequest {
  return decodeChatSdkRequest(decodeChatRequest({ model: publicModelId, messages: [{ role: 'user', content: 'Hi' }], ...body }).request);
}

const MESSAGES_ASSOCIATION = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;

function context(extra: Record<string, unknown> = {}) {
  return { ownerKey: 'owner-a', ...extra };
}

const toolCall = (callId: string) => ({
  id: `chatcmpl-${callId}`, object: 'chat.completion', created: 1, model: 'upstream',
  choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] } }],
  usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
});

const TOOLS = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];

const GEMINI_TOOL_CALL = {
  responseId: 'gemini-tool', modelVersion: 'fixture-google-thinking-budget',
  candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { city: 'Paris' } }, thoughtSignature: 'SIG_GEMINI==' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
};

function custodyStore() {
  const backing = createInMemoryResponseContinuationStore();
  let commits = 0;
  let releases = 0;
  let reads = 0;
  const store = {
    ...backing,
    getPublicToolTurn: async (...args: Parameters<typeof backing.getPublicToolTurn>) => {
      reads += 1;
      return backing.getPublicToolTurn(...args);
    },
    reservePublicToolTurn: async (...args: Parameters<typeof backing.reservePublicToolTurn>) => {
      const reservation = await backing.reservePublicToolTurn(...args);
      return {
        commit: async (record: Parameters<typeof reservation.commit>[0]) => { commits += 1; await reservation.commit(record); },
        release: async () => { releases += 1; await reservation.release(); },
      };
    },
  };
  return {
    commits: () => commits,
    releases: () => releases,
    reads: () => reads,
    context: () => context({ publicToolReplayStorage: { ownerKey: 'owner-a', store, now: () => Date.now(), ttlMs: 300_000 } }),
  };
}

/** The client sees the last real provider failure, never an internal budget error. */
function lastProviderFailure(provider: string) {
  return (error: unknown): boolean => {
    const data = extractRouterErrorData(error);
    const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
    return last?.kind === 'Provider' && last.subkind === 'ServiceUnavailable' && last.provider === provider;
  };
}

describe('compiled ModelGroup execution', () => {
  it('offers automatic tool selection only when one ready candidate can serve the whole request', async () => {
    const publicModelId = 'test/automatic-tools';
    const dialect = 'openai.chat-completions';
    const tools = 'fixture/fixture-multi-host';
    const text = 'fixture/fixture-openai-responses-native';
    const { revision: _revision, contentDigest: _digest, ...catalogue } = testArtifact('catalogue.v1.json') as CatalogueArtifact;
    const endpoint = catalogue.endpoints.find((entry) => entry.modelId === testModelId(tools) && entry.providerApiId.startsWith('fireworks'))!;
    for (const route of endpoint.routes) route.requiresExplicitToolChoice = true;
    const source = sealArtifact('catalogue.v1', catalogue);
    const plan = compiledModelGroupPlan([{ modelGroupId: 'automatic-tools', publicModelId, models: [text, tools], dialects: [dialect] }],
      (tenant) => tenant, STRATEGY_REGISTRY, undefined, undefined, source);
    const behaviorContract = declareFixtureUpstreams(source, AUTHORITY.registries.behaviorContract);
    const { behaviors } = testCatalogueRegistries({ registries: { ...AUTHORITY.registries, behaviorContract } });
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl, { behaviors });
    const target = address(dialect, publicModelId);
    const request = chat({ tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }, publicModelId);
    const pin = { providerConfinement: [{ source: 'request', providers: ['openai', 'fireworks'] }] };
    const profile = (scope?: typeof pin) => compiled.modelGroups(scope).find((group) => group.publicModelId === publicModelId)!.clientProfile!;
    assert.equal(profile(pin).requiresExplicitToolChoice, true);
    assert.equal(profile().requiresExplicitToolChoice, undefined);
    for (const fidelity of ['strict', 'best_effort'] as const) {
      await assert.rejects(compiled.respond(target, { ...request, fidelity }, context(pin)));
      assert.deepEqual(provider.models(), []);
      await compiled.respond(target, { ...request, fidelity }, context());
      assert.deepEqual(provider.models(), [plan.deployments.find((entry) => entry.providerId === 'deepinfra')!.upstreamModelId]);
      provider.calls.length = 0;
    }
  });

  it('lists the namespace modes any available candidate admits', () => {
    const supported = 'fixture/fixture-openai-responses-native';
    const unsupported = 'fixture/fixture-openai-chat-only';
    const clientDialectId = 'openai.responses';
    const publicModelId = 'test/namespace-support';
    const plan = modelGroupPlan([{ modelGroupId: 'namespace-support', publicModelId, models: [supported, unsupported], dialects: [clientDialectId] }]);
    let readyModels = new Set<string>();
    const compiled = engine(plan, async () => assert.fail('discovery must not dispatch'), {
      isReady: (deploymentId) => readyModels.has(plan.deployments.find((deployment) => deployment.deploymentId === deploymentId)!.modelId),
    });
    const { toolNamespaceModes: structuralModes, ...structuralProfile } = compiled.routes().modelGroups.find((row) => row.publicModelId === publicModelId)!.clientProfile!;
    assert.deepEqual(structuralModes, ['strict', 'best_effort']);

    for (const [models, modes] of [
      [[supported], ['strict', 'best_effort']],
      [[supported, unsupported], ['strict', 'best_effort']],
      [[unsupported], undefined],
      [[], undefined],
    ] as const) {
      readyModels = new Set(models.map(testModelId));
      const inventory = compiled.modelGroups().find((row) => row.publicModelId === publicModelId)!;
      const { toolNamespaceModes, ...profile } = inventory.clientProfile!;
      assert.equal(inventory.available, models.length > 0);
      assert.deepEqual(toolNamespaceModes, modes);
      if (models.length === 1) {
        const candidate = compiled.all().find((row) => row.publicModelId === models[0] && row.clientDialectId === clientDialectId)!;
        const { toolNamespaceModes: _candidateModes, ...candidateProfile } = candidate.clientProfile!;
        assert.deepEqual(profile, candidateProfile);
      } else {
        assert.deepEqual(profile, structuralProfile);
      }
    }
  });

  it('offers native Chat cache keys only when every available member can carry one', () => {
    const models = ['fixture/fixture-multi-host', 'fixture/fixture-openai-chat-only'];
    const publicModelId = 'test/cache-key';
    const clientDialectId = 'openai.chat-completions';
    const plan = modelGroupPlan([{ modelGroupId: 'cache-key', publicModelId, models, dialects: [clientDialectId] }]);
    let providers = new Set<string>();
    const compiled = engine(plan, async () => assert.fail('discovery must not dispatch'), {
      adapters: { ...REGISTRIES.adapters, get(id) {
        const implementation = REGISTRIES.adapters.get(id);
        if (implementation?.providerId !== 'deepinfra') return implementation;
        const { supportsScopedChatCaching: _unsupported, ...withoutCache } = implementation;
        return withoutCache;
      } },
      isReady: (id) => providers.has(plan.deployments.find((deployment) => deployment.deploymentId === id)!.providerId),
    });
    for (const [ready, group, router] of [
      [['deepinfra', 'fireworks', 'openai'], undefined, undefined],
      [['fireworks', 'openai'], true, true],
      [['openai'], undefined, true],
      [[], undefined, undefined],
    ] as const) {
      providers = new Set(ready);
      assert.equal(compiled.all().find((row) => row.publicModelId === models[0] && row.clientDialectId === clientDialectId)!.clientProfile?.supportsScopedChatCaching, group);
      assert.equal(compiled.modelGroups().find((row) => row.publicModelId === publicModelId)!.clientProfile?.supportsScopedChatCaching, router);
    }
  });

  it('lists the smallest output maximum any candidate states', () => {
    const models = ['fixture/fixture-openai-responses-native', 'fixture/fixture-openai-chat-only', 'fixture/fixture-anthropic-twin'];
    const advertised = (maximums: readonly (number | undefined)[]) => {
      const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(modelGroupPlan([{ modelGroupId: 'output-caps', publicModelId: 'test/output-caps', models, dialects: ['openai.responses'] }]));
      for (const deployment of body.deployments) {
        const maximum = maximums[models.findIndex((model) => testModelId(model) === deployment.modelId)];
        if (maximum === undefined) delete deployment.limits.maxOutputTokens;
        else deployment.limits.maxOutputTokens = maximum;
      }
      const compiled = engine(sealArtifact('compiled-provider-configuration.v1', body), async () => assert.fail('discovery must not dispatch'));
      return compiled.routes().modelGroups.find((row) => row.publicModelId === 'test/output-caps')!.clientProfile!.maxOutputTokens;
    };
    assert.equal(advertised([128_000, 32_768, undefined]), 32_768);
    assert.equal(advertised([undefined, undefined, undefined]), undefined);
  });

  for (const stream of [false, true]) for (const fidelity of ['strict', 'best_effort'] as const) it(`does not rank different models by context fit, stream=${stream}, fidelity=${fidelity}`, async () => {
    const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-twin'];
    const original = modelGroupPlan([{ modelGroupId: 'context-pair', publicModelId: 'test/context-pair', models }]);
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(original);
    for (const deployment of body.deployments) deployment.limits.contextWindowTokens = deployment.modelId === testModelId(models[0]!) ? 1 : 20_000;
    for (const group of body.modelGroups ?? []) for (const dialect of group.clientDialects) dialect.contextWindowTokens = 1;
    const plan = sealArtifact('compiled-provider-configuration.v1', body);
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl);
    const target = address('openai.chat-completions', 'test/context-pair');
    const request = { ...chat({ max_tokens: 17, messages: [{ role: 'user', content: 'Different-model context ranking must remain policy-owned. '.repeat(20) }] }, target.publicModelId), fidelity };
    let decision: FidelityDecision | undefined;
    const execution = context({ onFidelityDecision: (value: FidelityDecision) => { decision = value; } });
    if (stream) for await (const _packet of compiled.streamProjected(target, request, execution)) { /* drain */ }
    else await compiled.respond(target, request, execution);
    assert.deepEqual(provider.models(), [models[0]!].map(wireModel));
    assert.deepEqual(decision?.degradations, []);
  });






  it('serves the first admissible candidate in ranked order and skips a candidate whose own Group refuses the request', async () => {
    // An aa/quality shape with responses-native ranked first: its Chat Group admits no tools.
    const plan = modelGroupPlan([{
      modelGroupId: 'test-quality', publicModelId: 'test/quality', ranking: 'quality',
      models: ['fixture/fixture-anthropic-adaptive', 'fixture/fixture-google-no-context-window', 'fixture/fixture-openai-responses-native'],
      rankingVariants: { 'fixture/fixture-anthropic-adaptive': 'high', 'fixture/fixture-google-no-context-window': 'high', 'fixture/fixture-openai-responses-native': 'high' },
    }]);
    const index: Readonly<Record<string, number>> = { 'fixture/fixture-openai-responses-native': 70, 'fixture/fixture-anthropic-adaptive': 60, 'fixture/fixture-google-no-context-window': 50 };
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl, {
      modelMetadata: metadata(undefined, (modelId, variantId) => (variantId === 'high' ? { value: Object.entries(index).find(([publicId]) => testModelId(publicId) === modelId)![1], estimated: false } : undefined)),
    });
    const target = address('openai.chat-completions', 'test/quality');
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(target, chat({ tools: TOOLS }, 'test/quality'), context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; },
    }));
    assert.deepEqual(provider.models(), ['fixture-anthropic-adaptive'], 'responses-native is skipped before any provider call');
    assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [
      [testModelId('fixture/fixture-openai-responses-native'), false], [testModelId('fixture/fixture-anthropic-adaptive'), true], [testModelId('fixture/fixture-google-no-context-window'), true],
    ]);
    assert.match(outcomes[0]!.reason ?? '', /does not admit requested behavior tools/);
    assert.equal(outcomes[0]!.code, 'capability-unadmitted');
    assert.ok(receipt && receipt.kind !== 'provider-managed');
    assert.equal(catalogueReceipt(receipt).serving.modelGroupId, 'test-quality');
    assert.equal(receipt?.root.publicModelId, 'test/quality');
    assert.equal(receipt?.root.groupId, 'openai-chat-fixture-anthropic-adaptive');

    await compiled.respond(target, chat({}, 'test/quality'), context());
    assert.deepEqual(provider.models(), ['fixture-anthropic-adaptive', 'fixture-openai-responses-native'], 'without tools the top-ranked candidate serves');
  });

  it('skips a candidate that refuses a control only another provider dialect carries', async () => {
    const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'] }]);
    const provider = harness();
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    const request = decodeCompiledAnthropicRequest({
      model: 'test/pair', max_tokens: 1024, thinking: { type: 'disabled' }, output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'Hi' }],
    }, MESSAGES_ASSOCIATION);
    await engine(plan, provider.fetchImpl).respond(address('anthropic.messages', 'test/pair'), request, context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
    }));
    assert.match(outcomes[0]?.reason ?? '', /no carrier for output_config.effort/);
    assert.deepEqual(provider.models(), ['fixture-anthropic-adaptive']);
  });

  describe('a member core refuses after admission, before any provider call', () => {
    // Thinking-budget's Messages Group admits a tool request at plan time, but its
    // codec serializes a disabled parallel tool use, a degradation the Group
    // does not admit, so core refuses it at $.parallelToolCalls before
    // invoking the provider.
    // One attempt in all: a skip that charged the budget would leave manual-budget none.
    const plan = modelGroupPlan([{
      modelGroupId: 'test-thinking', publicModelId: 'test/thinking',
      models: ['fixture/fixture-google-thinking-budget', 'fixture/fixture-anthropic-manual-budget'], maxRequestNativeAttempts: 1,
    }]);
    const target = address('anthropic.messages', 'test/thinking');
    const request = (stream: boolean): CanonicalResponseRequest => ({
      ...decodeCompiledAnthropicRequest({
        model: 'test/thinking', max_tokens: 4096, stream, tools: [{ name: 'bash', input_schema: { type: 'object' } }], tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        messages: [{ role: 'user', content: 'Hi' }],
      }, MESSAGES_ASSOCIATION),
      fidelity: 'best_effort',
    });



    it('answers with the last provider failure, not a later member\'s refusal', async () => {
      // Manual-budget is attempted and fails over on a 503; thinking-budget then refuses before dispatch.
      const order = modelGroupPlan([{
        modelGroupId: 'test-order', publicModelId: 'test/order',
        models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-google-thinking-budget'], maxRequestNativeAttempts: 2,
      }]);
      const provider = harness({ 'fixture-anthropic-manual-budget': () => Response.json(OVERLOADED, { status: 503 }) });
      const ordered = {
        ...decodeCompiledAnthropicRequest({
          model: 'test/order', max_tokens: 4096, tools: [{ name: 'bash', input_schema: { type: 'object' } }], tool_choice: { type: 'auto', disable_parallel_tool_use: true },
          messages: [{ role: 'user', content: 'Hi' }],
        }, MESSAGES_ASSOCIATION),
        fidelity: 'best_effort' as const,
      };
      await assert.rejects(
        () => engine(order, provider.fetchImpl).respond(address('anthropic.messages', 'test/order'), ordered, context()),
        lastProviderFailure('anthropic'),
      );
      assert.deepEqual(provider.models(), ['fixture-anthropic-manual-budget']);
    });

    it('stays on a continuation\'s pinned member, which refuses', async () => {
      const provider = harness();
      const compiled = engine(plan, provider.fetchImpl);
      let receipt: CompiledServingReceipt | undefined;
      const plain = decodeCompiledAnthropicRequest({
        model: 'test/thinking', max_tokens: 4096, messages: [{ role: 'user', content: 'Hi' }],
      }, MESSAGES_ASSOCIATION);
      await compiled.respond(target, plain, context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.ok(receipt && receipt.kind !== 'provider-managed');
    assert.equal(catalogueReceipt(receipt).serving.groupId, 'anthropic-fixture-google-thinking-budget-messages');
      await assert.rejects(
        () => compiled.respond(target, request(false), context({ requiredServingReceipt: receipt })),
        (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.parallelToolCalls'),
      );
      assert.deepEqual(provider.models(), ['fixture-google-thinking-budget'], 'the pinned refusal reaches no other member');
    });

    it('refuses a ModelGroup receipt rooted on another dialect, before any member is called', async () => {
      const provider = harness();
      const compiled = engine(plan, provider.fetchImpl);
      let receipt: CompiledServingReceipt | undefined;
      const plain = decodeCompiledAnthropicRequest({
        model: 'test/thinking', max_tokens: 4096, messages: [{ role: 'user', content: 'Hi' }],
      }, MESSAGES_ASSOCIATION);
      await compiled.respond(target, plain, context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      const issued = catalogueReceipt(receipt);
      assert.equal(issued.root.clientDialectId, target.clientDialectId);
      const calls = provider.calls.length;
      await assert.rejects(
        () => compiled.respond(target, plain, context({ requiredServingReceipt: { ...issued, root: { ...issued.root, clientDialectId: 'openai.responses' } } })),
        (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound' && /outside the addressed authority/.test(error.message),
      );
      assert.equal(provider.calls.length, calls);
      await compiled.respond(target, plain, context({ requiredServingReceipt: issued }));
      assert.equal(provider.calls.length, calls + 1, 'the unaltered receipt is still honoured');
    });

    it('answers with a request-phase refusal, calling no provider, when every member refuses before dispatch', async () => {
      const alone = modelGroupPlan([{ modelGroupId: 'test-alone', publicModelId: 'test/alone', models: ['fixture/fixture-google-thinking-budget', 'fixture/fixture-google-no-context-window'] }]);
      const provider = harness();
      const request = {
        ...decodeCompiledAnthropicRequest({
          model: 'test/alone', max_tokens: 4096, tools: [{ name: 'bash', input_schema: { type: 'object' } }], tool_choice: { type: 'auto', disable_parallel_tool_use: true },
          messages: [{ role: 'user', content: 'Hi' }],
        }, MESSAGES_ASSOCIATION),
        fidelity: 'best_effort' as const,
      };
      await assert.rejects(
        () => engine(alone, provider.fetchImpl).respond(address('anthropic.messages', 'test/alone'), request, context()),
        (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.some((issue) => issue.path === '$.parallelToolCalls'),
      );
      assert.deepEqual(provider.models(), []);
    });
  });

  it('admits each candidate of a request naming no policy under its own Group\'s default, as a direct request; a named policy applies to every candidate', async () => {
    // Manual-budget ranked first. Its Messages Group defaults to best effort, so a request
    // naming no policy reaches it, as one sent to that Group directly would; strict skips it.
    const plan = modelGroupPlan([
      { modelGroupId: 'test-exact', publicModelId: 'test/exact', models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-anthropic-adaptive'] },
      { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools', 'fixture/fixture-google-thinking-budget'] },
      { modelGroupId: 'test-clamp', publicModelId: 'test/clamp', models: ['fixture/fixture-anthropic-adaptive', 'fixture/fixture-anthropic-manual-budget'] },
    ]);
    const claudeCode = JSON.parse(readFileSync(new URL('../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const request = (publicModelId: string, fidelity?: 'strict' | 'best_effort'): CanonicalResponseRequest => {
      const { fidelity: _decoded, ...decoded } = decodeCompiledAnthropicRequest({ ...claudeCode, model: publicModelId, stream: false }, MESSAGES_ASSOCIATION);
      return fidelity === undefined ? decoded : { ...decoded, fidelity };
    };

    const headerless = harness();
    const decisions: FidelityDecision[] = [];
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    await engine(plan, headerless.fetchImpl).respond(address('anthropic.messages', 'test/exact'), request('test/exact'), context({
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
    }));
    assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [[testModelId('fixture/fixture-anthropic-manual-budget'), true], [testModelId('fixture/fixture-anthropic-adaptive'), true]]);
    assert.deepEqual(headerless.models(), ['fixture-anthropic-manual-budget'], 'its own best-effort default admits it');
    assert.deepEqual(decisions.map((decision) => decision.policy), ['best_effort']);
    const routed = decisions[0]!.degradations.map((degradation) => degradation.code);
    assert.ok(routed.length > 0, 'the degradations are disclosed');
    const direct = harness();
    decisions.length = 0;
    await engine(plan, direct.fetchImpl).respond(address('anthropic.messages', 'fixture/fixture-anthropic-manual-budget'), request('fixture/fixture-anthropic-manual-budget'), context({
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
    }));
    assert.deepEqual(decisions.map((decision) => [decision.policy, decision.degradations.map((degradation) => degradation.code)]), [['best_effort', routed]], 'the same disclosure as a direct request');

    const strict = harness();
    decisions.length = 0;
    await engine(plan, strict.fetchImpl).respond(address('anthropic.messages', 'test/exact'), request('test/exact', 'strict'), context({
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
    }));
    assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [[testModelId('fixture/fixture-anthropic-manual-budget'), false], [testModelId('fixture/fixture-anthropic-adaptive'), true]]);
    assert.deepEqual(strict.models(), ['fixture-anthropic-adaptive'], 'manual-budget would need to degrade, so strict skips it');
    assert.deepEqual(decisions.map((decision) => [decision.policy, decision.degradations.length]), [['strict', 0]], 'the next member serves exactly');

    const bestEffort = harness();
    decisions.length = 0;
    await engine(plan, bestEffort.fetchImpl).respond(address('anthropic.messages', 'test/exact'), request('test/exact', 'best_effort'), context({
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
    }));
    assert.deepEqual(bestEffort.models(), ['fixture-anthropic-manual-budget']);
    assert.deepEqual(decisions.map((decision) => decision.policy), ['best_effort']);
    const codes = decisions[0]!.degradations.map((degradation) => degradation.code);
    for (const code of ['provider.degradation.anthropic.adaptive_thinking_manual_budget', 'provider.degradation.anthropic.reasoning_effort_manual_budget']) {
      assert.ok(codes.includes(code as never), code);
    }

    // A strict-only candidate clamps a requested best effort to strict and serves exactly.
    const strictOnly = structuredClone(plan);
    const only = strictOnly.deploymentGroups.find((group) => group.groupId === memberGroup('fixture/fixture-anthropic-adaptive', 'anthropic.messages'))!;
    only.operations = [{ ...singleWireOperation(only), fidelityAdmission: { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] } }];
    const clamped = harness();
    decisions.length = 0;
    await engine(strictOnly, clamped.fetchImpl, { validate: () => strictOnly }).respond(address('anthropic.messages', 'test/clamp'), request('test/clamp', 'best_effort'), context({
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
    }));
    assert.deepEqual(clamped.models(), ['fixture-anthropic-adaptive']);
    assert.deepEqual(decisions.map((decision) => [decision.policy, decision.degradations.length]), [['strict', 0]]);

    // With the real aa/fast members nobody serves this request exactly, so
    // strict returns the first authored candidate's own refusal and calls nobody.
    const none = harness();
    await assert.rejects(
      () => engine(plan, none.fetchImpl).respond(address('anthropic.messages', 'test/fast'), request('test/fast', 'strict'), context({
        onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      })),
      (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === '$.reasoning.mode'),
    );
    assert.deepEqual(outcomes.map((outcome) => outcome.admitted), [false, false, false]);
    assert.deepEqual(none.models(), []);
  });

  const status = (code: number, body: unknown): Response => Response.json(body, { status: code });
  const OVERLOADED = { error: { message: 'overloaded', type: 'server_error' } };

  it('moves to the next model only on its own eligible failure classes, never on a request the provider refused', async () => {
    const eligible = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], fallbackEligibleFailureClasses: ['provider-unavailable'] }]);
    const target = address('openai.chat-completions', 'test/pair');
    const receipts: CompiledServingReceipt[] = [];
    const unavailable = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED) });
    await engine(eligible, unavailable.fetchImpl).respond(target, chat({}, 'test/pair'), context({ onServingReceipt: (receipt: CompiledServingReceipt) => { receipts.push(receipt); } }));
    assert.deepEqual(unavailable.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive']);
    assert.deepEqual(receipts.map((receipt) => { assert.ok(receipt.kind !== 'provider-managed'); return [catalogueReceipt(receipt).serving.modelGroupId, catalogueReceipt(receipt).serving.groupId]; }), [
      ['test-pair', 'openai-chat-fixture-anthropic-adaptive'],
    ], 'the receipt names the deployment that produced the response');

    for (const [code, body] of [
      [429, { error: { message: 'slow down', type: 'rate_limit_error' } }],
      [400, { error: { message: 'bad request', type: 'invalid_request_error', code: 'invalid_value' } }],
    ] as const) {
      const refused = harness({ 'fixture-openai-chat-none-tools': () => status(code, body) });
      await assert.rejects(() => engine(eligible, refused.fetchImpl).respond(target, chat({}, 'test/pair'), context()));
      assert.deepEqual(refused.models(), ['fixture-openai-chat-none-tools'], `HTTP ${code} is not an eligible cross-model failure here`);
    }
  });

  it('ends the walk on a later model\'s refused request, and reports the earlier model\'s failure beside it', async () => {
    const eligible = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], fallbackEligibleFailureClasses: ['provider-unavailable'] }]);
    const refused = harness({
      'fixture-openai-chat-none-tools': () => status(503, OVERLOADED),
      'fixture-anthropic-adaptive': () => status(400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } }),
    });
    const error = await engine(eligible, refused.fetchImpl).respond(address('openai.chat-completions', 'test/pair'), chat({}, 'test/pair'), context()).then(() => assert.fail('served'), (failure: unknown) => failure);
    assert.deepEqual(refused.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive']);
    const decision = publicErrorFor(error);
    assert.equal(decision.code, 'invalid_request', 'the later refusal still decides the answer');
    assert.match(decision.message, /an earlier model, fixture\/fixture-openai-chat-none-tools, failed first: .*unavailable/u);
  });

  it("moves to the next model when a provider refuses the router's own key, and answers with that refusal when every model does", async () => {
    const eligible = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], fallbackEligibleFailureClasses: ['provider-unavailable'] }]);
    const target = address('openai.chat-completions', 'test/pair');
    for (const [code, type] of [[401, 'invalid_request_error'], [403, 'permission_error']] as const) {
      const refused = harness({ 'fixture-openai-chat-none-tools': () => status(code, { error: { message: 'bad key', type, code: 'invalid_api_key' } }) });
      await engine(eligible, refused.fetchImpl).respond(target, chat({}, 'test/pair'), context());
      assert.deepEqual(refused.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive'], `HTTP ${code}`);
    }
    const everyone = harness({
      'fixture-openai-chat-none-tools': () => status(401, { error: { message: 'bad key', type: 'invalid_request_error', code: 'invalid_api_key' } }),
      'fixture-anthropic-adaptive': () => status(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
    });
    await assert.rejects(
      () => engine(eligible, everyone.fetchImpl).respond(target, chat({}, 'test/pair'), context()),
      (error: unknown) => {
        const data = extractRouterErrorData(error);
        const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
        return last?.kind === 'Provider' && last.statusCode === 401 && last.provider === 'anthropic';
      },
    );
    assert.deepEqual(everyone.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive']);
  });

  describe('context-length refusals', () => {
    const OPENAI_CONTEXT = { error: { message: "This model's maximum context length is 128000 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' } };

    it('stays terminal where the ModelGroup does not name the class', async () => {
      const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], fallbackEligibleFailureClasses: ['provider-unavailable'] }]);
      const provider = harness({ 'fixture-openai-chat-none-tools': () => status(400, OPENAI_CONTEXT) });
      await assert.rejects(() => engine(plan, provider.fetchImpl).respond(address('openai.chat-completions', 'test/pair'), chat({}, 'test/pair'), context()));
      assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools']);
    });
  });

  it('skips a member its codec refuses before any HTTP request, and answers with that refusal when it is the only one', async () => {
    const provider = harness();
    // Manual-budget takes only a manual thinking budget, and no budget fits under
    // this maximum, so the codec refuses before any HTTP request.
    const request = (model: string): CanonicalResponseRequest => ({
      ...decodeCompiledAnthropicRequest({
        model, max_tokens: 512, thinking: { type: 'adaptive' }, output_config: { effort: 'low' },
        messages: [{ role: 'user', content: 'Hi' }],
      }, MESSAGES_ASSOCIATION),
      fidelity: 'best_effort',
    });
    const pair = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools'] }]);
    await engine(pair, provider.fetchImpl).respond(address('anthropic.messages', 'test/pair'), request('test/pair'), context());
    assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools'], 'manual-budget is never called; the next model serves');

    const alone = modelGroupPlan([{ modelGroupId: 'test-alone', publicModelId: 'test/alone', models: ['fixture/fixture-anthropic-manual-budget'] }]);
    await assert.rejects(
      () => engine(alone, provider.fetchImpl).respond(address('anthropic.messages', 'test/alone'), request('test/alone'), context()),
      FidelityError,
    );
    assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools'], 'nothing more is called');
  });

  it("runs a member's same-model fallback before any cross-model move, all inside the ModelGroup's budget", async () => {
    const withBackup: TenantEdit = (tenant) => {
      const noneTools = tenant.deploymentGroups.find((group) => group.groupId === 'openai-fixture-openai-chat-none-tools-chat')!;
      const backup = { ...noneTools, groupId: 'openai-fixture-openai-chat-none-tools-chat-backup', publicModelId: 'fixture-openai-chat-none-tools-backup', discovery: { listed: false } };
      return {
        ...tenant,
        deploymentGroups: [
          ...tenant.deploymentGroups.map((group) => (group.groupId !== noneTools.groupId ? group : {
            ...group,
            routing: { ...group.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [backup.groupId] }] },
          })),
          backup,
        ],
      };
    };
    const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], maxRequestNativeAttempts: 2 }], withBackup);
    const target = address('openai.chat-completions', 'test/pair');
    let receipt: CompiledServingReceipt | undefined;
    const recovered = harness({ 'fixture-openai-chat-none-tools': (_call, index) => (index === 0 ? status(503, OVERLOADED) : success(_call)) });
    await engine(plan, recovered.fetchImpl).respond(target, chat({}, 'test/pair'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
    assert.deepEqual(recovered.models(), ['fixture-openai-chat-none-tools', 'fixture-openai-chat-none-tools'], 'the same model recovers before another model is tried');
    assert.deepEqual([receipt?.root.groupId, catalogueReceipt(receipt).serving.groupId], ['openai-fixture-openai-chat-none-tools-chat', 'openai-fixture-openai-chat-none-tools-chat-backup']);

    const exhausted = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED) });
    await assert.rejects(() => engine(plan, exhausted.fetchImpl).respond(target, chat({}, 'test/pair'), context()), lastProviderFailure('openai'));
    assert.deepEqual(exhausted.models(), ['fixture-openai-chat-none-tools', 'fixture-openai-chat-none-tools'], 'the budget of two is spent before adaptive');
  });

  describe('a spent ModelGroup budget', () => {
    // The last candidate is a Chat Group with two deployments on different
    // ProviderTenants and a member ceiling of two, so it still has an attempt
    // left when the request budget is spent.
    const multiHost = AUTHORITY.compiled.deploymentGroups.find((group) => group.clientDialectId === 'openai.chat-completions'
      && group.totalNativeAttemptCeiling >= 2
      && new Set(group.deploymentIds.map((id) => AUTHORITY.compiled.deployments.find((deployment) => deployment.deploymentId === id)!.providerTenantId)).size >= 2)!;
    assert.ok(multiHost, 'the test catalogue needs a multi-host Chat Group with a ceiling of at least two');
    const multiHostDeployments = multiHost.deploymentIds.map((id) => AUTHORITY.compiled.deployments.find((deployment) => deployment.deploymentId === id)!);
    const twinGroups: Readonly<Record<string, Partial<Readonly<Record<Dialect, string>>>>> = {
      [multiHost.publicModelId]: { 'openai.chat-completions': multiHost.groupId },
      'fixture/fixture-anthropic-twin': { 'openai.chat-completions': 'aa-anthropic-chat-completions' },
    };
    const twinEdit: TenantEdit = (tenant) => ({
      ...tenant,
      modelGroups: tenant.modelGroups!.map((group) => ({
        ...group,
        models: group.models.map((member) => ({
          ...member,
          deploymentGroups: member.deploymentGroups.map((entry) => ({
            ...entry,
            groupId: Object.entries(twinGroups).find(([publicId]) => testModelId(publicId) === member.modelId)![1][entry.clientDialectId as Dialect]!,
          })),
        })),
      })),
    });
    const twinPlan = (models: readonly string[], maxRequestNativeAttempts: number) => modelGroupPlan(
      [{ modelGroupId: 'test-twins', publicModelId: 'test/twins', models, maxRequestNativeAttempts, dialects: ['openai.chat-completions'] }],
      twinEdit,
    );

    for (const stream of [false, true]) {
      for (const maximum of [1, 2]) {
        it(`preserves the last upstream failure when a candidate has attempts left but the request budget of ${maximum} is spent (${stream ? 'streamed' : 'buffered'})`, async () => {
          const models = maximum === 1 ? [multiHost.publicModelId] : ['fixture/fixture-anthropic-twin', multiHost.publicModelId];
          const plan = twinPlan(models, maximum);
          const upstreams = [...(maximum === 1 ? [] : ['fixture-anthropic-twin']), ...multiHostDeployments.map((deployment) => deployment.upstreamModelId)];
          const provider = harness(Object.fromEntries(upstreams.map((model) => [model, () => status(503, {
            error: { message: `unavailable: ${model}`, type: 'server_error' },
          })])));
          // The multi-host candidate's first deployment spends the request budget.
          const compiled = engine(plan, provider.fetchImpl);
          await assert.rejects(async () => {
            const target = address('openai.chat-completions', 'test/twins');
            const request = chat({ stream }, 'test/twins');
            if (stream) {
              for await (const _packet of compiled.streamProjected(target, request, context())) assert.fail('no public output is committed');
            } else {
              await compiled.respond(target, request, context());
            }
          }, (error: unknown) => {
            const data = extractRouterErrorData(error);
            const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
            assert.equal(last?.kind, 'Provider');
            if (last?.kind !== 'Provider') return false;
            assert.equal(last.subkind, 'ServiceUnavailable');
            assert.equal(last.statusCode, 503);
            const served = multiHostDeployments.find((deployment) => deployment.upstreamModelId === provider.models().at(-1));
            assert.ok(served, 'the last native call reaches the multi-host candidate');
            assert.equal(last.provider, served.providerId);
            assert.equal(last.model, served.upstreamModelId);
            assert.equal(last.message, `unavailable: ${served.upstreamModelId}`, 'the upstream failure itself surfaces');
            return true;
          });
          assert.equal(provider.models().length, maximum, 'only the budgeted native calls reach transport');
          if (maximum === 2) assert.equal(provider.models()[0], 'fixture-anthropic-twin');
        });
      }
    }

    describe('with deployments that hold two keys', () => {
      const TWO_KEYS: TestCredentialPool = { keys: [{ candidateId: 'k1' }, { candidateId: 'k2' }] };
      const multiHostModels = multiHostDeployments.map((deployment) => deployment.upstreamModelId);
      const target = address('openai.chat-completions', 'test/twins');
      /** Every deployment's first call is refused as `first`, and its second as `second` when one is named. */
      const refusing = (first: number, second?: number) => harness(Object.fromEntries([...multiHostModels, 'fixture-anthropic-twin'].map((model) => [model, (call: Call, index: number) => {
        const code = [first, second][index];
        return code === undefined ? success(call) : status(code, { error: { message: `refused: ${code}`, type: 'invalid_request_error' } });
      }])));
      const lastStatus = (code: number) => (error: unknown): boolean => {
        const data = extractRouterErrorData(error);
        const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
        return last?.kind === 'Provider' && last.statusCode === code;
      };
      /** Each signature's deployment, and the keys in the order they signed. */
      const signedBy = (log: TestCredentialLog) => ({
        deployments: new Set(log.signed.map((signature) => signature.slice(0, signature.lastIndexOf(':')))).size,
        keys: log.signed.map((signature) => signature.slice(signature.lastIndexOf(':') + 1)),
      });

      it('makes one provider call under a ModelGroup budget of one, though the member Group and its deployment have more to try', async () => {
        assert.ok(multiHost.routing.withinGroupRetryableFailureClasses.includes('provider-unavailable'));
        const log: TestCredentialLog = { listed: [], signed: [] };
        const provider = refusing(401);
        const compiled = engine(twinPlan([multiHost.publicModelId], 1), provider.fetchImpl, { authentication: testCandidateAuthentication(() => TWO_KEYS, log) });
        await assert.rejects(() => compiled.respond(target, chat({}, 'test/twins'), context()), lastStatus(401));
        assert.deepEqual(signedBy(log), { deployments: 1, keys: ['k1'] });
        assert.equal(provider.calls.length, 1);
      });

      it('spends a ModelGroup budget of two on one deployment\'s keys, so the next model is not entered', async () => {
        const log: TestCredentialLog = { listed: [], signed: [] };
        const provider = refusing(401, 403);
        const compiled = engine(twinPlan([multiHost.publicModelId, 'fixture/fixture-anthropic-twin'], 2), provider.fetchImpl, { authentication: testCandidateAuthentication(() => TWO_KEYS, log) });
        // The caller receives the second key's refusal.
        await assert.rejects(() => compiled.respond(target, chat({}, 'test/twins'), context()), lastStatus(403));
        assert.deepEqual(signedBy(log), { deployments: 1, keys: ['k1', 'k2'] });
        assert.equal(provider.calls.length, 2);
        assert.ok(provider.models().every((model) => multiHostModels.includes(model)), 'the second model is never called');
      });

      for (const fallbackEligibleFailureClasses of [undefined, []] as const) {
        it(`moves to the second key ${fallbackEligibleFailureClasses === undefined ? 'inside a ModelGroup' : 'though the ModelGroup moves between models on no failure class'}`, async () => {
          const log: TestCredentialLog = { listed: [], signed: [] };
          const provider = refusing(401);
          const plan = modelGroupPlan(
            [{ modelGroupId: 'test-twins', publicModelId: 'test/twins', models: [multiHost.publicModelId, 'fixture/fixture-anthropic-twin'], maxRequestNativeAttempts: 2, dialects: ['openai.chat-completions'], ...(fallbackEligibleFailureClasses === undefined ? {} : { fallbackEligibleFailureClasses }) }],
            twinEdit,
          );
          const compiled = engine(plan, provider.fetchImpl, { authentication: testCandidateAuthentication(() => TWO_KEYS, log) });
          await compiled.respond(target, chat({}, 'test/twins'), context());
          assert.deepEqual(signedBy(log), { deployments: 1, keys: ['k1', 'k2'] });
          assert.equal(provider.calls.length, 2);
        });
      }
    });

    const withBackups = (count: number): TenantEdit => (tenant) => {
      const noneTools = tenant.deploymentGroups.find((group) => group.groupId === 'openai-fixture-openai-chat-none-tools-chat')!;
      const backups = Array.from({ length: count }, (_, index) => ({
        ...noneTools, groupId: `openai-fixture-openai-chat-none-tools-chat-backup-${index + 1}`, publicModelId: `fixture-openai-chat-none-tools-backup-${index + 1}`, discovery: { listed: false },
      }));
      return {
        ...tenant,
        deploymentGroups: [
          ...tenant.deploymentGroups.map((group) => (group.groupId !== noneTools.groupId ? group : {
            ...group,
            routing: {
              ...group.routing, maxRequestNativeAttempts: count + 1,
              fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: backups.map((backup) => backup.groupId) }],
            },
          })),
          ...backups,
        ],
      };
    };
    const target = address('openai.chat-completions', 'test/pair');
    const plan = (maxRequestNativeAttempts: number, backups: number) => modelGroupPlan(
      [{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'], maxRequestNativeAttempts }],
      withBackups(backups),
    );

    it("runs no member fallback once the root spends it, and the root's failure surfaces", async () => {
      const spent = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED) });
      await assert.rejects(() => engine(plan(1, 1), spent.fetchImpl).respond(target, chat({}, 'test/pair'), context()), lastProviderFailure('openai'));
      assert.deepEqual(spent.models(), ['fixture-openai-chat-none-tools'], 'neither the fallback nor adaptive runs');
    });

    it('stops the walk before the next fallback, and the last real failure surfaces', async () => {
      const last = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED) });
      await assert.rejects(() => engine(plan(2, 2), last.fetchImpl).respond(target, chat({}, 'test/pair'), context()), lastProviderFailure('openai'));
      assert.deepEqual(last.models(), ['fixture-openai-chat-none-tools', 'fixture-openai-chat-none-tools'], 'the second fallback is never called');
    });


    for (const stream of [false, true]) {
      it(`charges nothing for a fallback Group passed over for tried keys, so a budget of two still reaches the next model (${stream ? 'streaming' : 'buffered'})`, async () => {
        // Both fallback Groups hold the root's deployment; every deployment lists one key.
        const walk = async (pooled: boolean) => {
          const log: TestCredentialLog = { listed: [], signed: [] };
          const provider = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED) });
          const compiled = engine(plan(2, 2), provider.fetchImpl, { authentication: testCandidateAuthentication(() => ({ pooled, keys: [{ candidateId: 'k1' }] }), log) });
          const call = async () => {
            if (!stream) return void await compiled.respond(target, chat({}, 'test/pair'), context());
            for await (const _packet of compiled.streamProjected(target, chat({ stream: true }, 'test/pair'), context())) { /* drain */ }
          };
          const ended = await call().then(() => 'served', (error: unknown) => lastProviderFailure('openai')(error) ? 'unavailable' : error);
          return { models: provider.models(), signed: log.signed.length, ended };
        };
        // Pooled: the key was tried in the root, both fallback Groups are passed over, and the second attempt is the next model's.
        assert.deepEqual(await walk(true), { models: ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive'], signed: 2, ended: 'served' });
        // Not pooled: the first fallback Group tries the deployment again and spends the budget, as before.
        assert.deepEqual(await walk(false), { models: ['fixture-openai-chat-none-tools', 'fixture-openai-chat-none-tools'], signed: 2, ended: 'unavailable' });
      });
    }
  });

  it('caps every attempt across candidates at the request budget', async () => {
    const plan = modelGroupPlan([{ modelGroupId: 'test-three', publicModelId: 'test/three', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive', 'fixture/fixture-openai-responses-native'], maxRequestNativeAttempts: 2 }]);
    const provider = harness({ 'fixture-openai-chat-none-tools': () => status(503, OVERLOADED), 'fixture-anthropic-adaptive': () => status(503, { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }) });
    await assert.rejects(() => engine(plan, provider.fetchImpl).respond(address('openai.chat-completions', 'test/three'), chat({}, 'test/three'), context()), lastProviderFailure('anthropic'));
    assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-adaptive']);
  });


  describe("none-tools' Chat Group states reasoning effort none for tools, at best effort only", () => {
    const plan = modelGroupPlan([]);
    const noneTools = address('openai.chat-completions', 'fixture/fixture-openai-chat-none-tools');
    const PIN = 'provider.degradation.openai.chat_tools_reasoning_effort_none';


    it('refuses under strict as a fidelity refusal of that degradation, naming how to get it served, calling no provider', async () => {
      const provider = harness();
      await assert.rejects(
        () => engine(plan, provider.fetchImpl).respond(noneTools, { ...chat({ tools: TOOLS, reasoning_effort: 'medium' }, 'fixture/fixture-openai-chat-none-tools'), fidelity: 'strict' }, context()),
        (error: unknown) => error instanceof CompiledFidelityRefusal
          && error instanceof FidelityError && error.phase === 'request'
          && error.publicReason === 'chat-tools-require-effort-none-or-best-effort'
          && JSON.stringify(error.issues.map(({ code, path }) => [code, path])) === JSON.stringify([[PIN, '$.reasoning.effort']]),
      );
      assert.equal(provider.calls.length, 0);
    });


  });


  it('admits a Responses reasoning summary only through the Groups that bind it, and names the refusal where none does', async () => {
    const SUMMARY = 'behavior.openai.responses.reasoning-summary.v1';
    const request = { model: 'aa/openai-fast', input: 'Hi', reasoning: { effort: 'medium', summary: 'auto' }, fidelity: 'strict' } as const;
    const served = harness();
    await engine(modelGroupPlan([]), served.fetchImpl).respond(address('openai.responses', 'aa/openai-fast'), request, context());
    assert.deepEqual(served.models(), ['fixture-openai-chat-none-tools']);
    assert.equal((served.calls[0]?.body['reasoning'] as Record<string, unknown> | undefined)?.['summary'], 'auto');
    // The same plan without the summary binding refuses it by name.
    const unbound: TenantEdit = (tenant) => ({
      ...tenant,
      deploymentGroups: tenant.deploymentGroups.map((group) => ({
        ...group,
        behaviorSelections: group.behaviorSelections.filter((selection) => selection.behaviorContractId !== SUMMARY),
      })),
    });
    const refused = harness();
    await assert.rejects(
      () => engine(modelGroupPlan([], unbound), refused.fetchImpl).respond(address('openai.responses', 'aa/openai-fast'), request, context()),
      (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-summary-unadmitted',
    );
    assert.equal(refused.calls.length, 0);
  });

  describe('answers with the first authored candidate\'s refusal when none can serve, whichever ranks first', () => {
    const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
    function held() {
      const releases: (() => void)[] = [];
      return { hold: ((call) => new Promise<Response>((resolve) => { releases.push(() => resolve(success(call))); })) as Responder, release: () => { for (const release of releases.splice(0)) release(); } };
    }
    // A quality strategy that ranks the candidate authored second first.
    const ranksSecondFirst = (first: string, second: string) => indexModelMetadata(syntheticModelMetadata({}, {
      [testModelId(first)]: { default: { effort: null, reasoning: false, intelligenceIndex: { value: 20, estimated: false } } },
      [testModelId(second)]: { default: { effort: null, reasoning: false, intelligenceIndex: { value: 80, estimated: false } } },
    }));

    it('when every candidate is refused at plan, buffered and streamed', async () => {
      // Claude Code's strict turn: none-tools' Group does not admit it, and manual-budget
      // could serve it only through a reviewed approximation.
      const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-manual-budget'] as const;
      const refusing = modelGroupPlan([{ modelGroupId: 'test-refused', publicModelId: 'test/refused', ranking: 'quality', models }]);
      const claudeCode = JSON.parse(readFileSync(new URL('../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8')) as Record<string, unknown>;
      for (const restored of [false, true]) for (const stream of [false, true]) {
        const request = { ...decodeCompiledAnthropicRequest({ ...claudeCode, model: 'test/refused', stream }, MESSAGES_ASSOCIATION), fidelity: 'strict' as const };
        const provider = harness();
        const compiled = engine(refusing, provider.fetchImpl, { restored, modelMetadata: ranksSecondFirst(...models) });
        let outcomes: readonly CompiledModelGroupAdmission[] = [];
        const options = context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } });
        const target = address('anthropic.messages', 'test/refused');
        await assert.rejects(
          () => (stream ? drain(compiled.streamProjected(target, request, options)) : compiled.respond(target, request, options)),
          (error: unknown) => error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest' && /anthropic-fixture-openai-chat-none-tools-messages/.test(error.message),
        );
        assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [
          [testModelId(models[1]), false], [testModelId(models[0]), false],
        ], `stream ${stream}: manual-budget ranks first and both are refused`);
        assert.deepEqual(provider.models(), [], 'no request reached a provider');
      }
    });

    it('when every candidate passes the plan and core refuses it before dispatch, buffered and streamed', async () => {
      // Strict: manual-budget cannot carry a seed, and thinking-budget cannot keep
      // parallel tool calls off. Both pass the plan; core refuses each.
      const models = ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-google-thinking-budget'] as const;
      const refusing = modelGroupPlan([{ modelGroupId: 'test-walk', publicModelId: 'test/walk', ranking: 'quality', models }]);
      for (const stream of [false, true]) {
        const gate = held();
        const provider = harness({ [wireModel(models[0])]: gate.hold, [wireModel(models[1])]: gate.hold });
        const compiled = engine(refusing, provider.fetchImpl, { modelMetadata: ranksSecondFirst(...models) });
        try {
          let outcomes: readonly CompiledModelGroupAdmission[] = [];
          const options = context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } });
          const request: CanonicalResponseRequest = { ...chat({ seed: 7, tools: TOOLS, parallel_tool_calls: false, ...(stream ? { stream: true } : {}) }, 'test/walk'), fidelity: 'strict' };
          const target = address('openai.chat-completions', 'test/walk');
          await assert.rejects(
            () => (stream ? drain(compiled.streamProjected(target, request, options)) : compiled.respond(target, request, options)),
            (error: unknown) => error instanceof FidelityError && error.phase === 'request' && error.issues.map((issue) => issue.path).join() === '$.seed',
          );
          assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [
            [testModelId(models[1]), true], [testModelId(models[0]), true],
          ], `stream ${stream}: thinking-budget ranks first and both pass the plan`);
          assert.deepEqual(provider.models(), [], 'no request reached a provider');
        } finally {
          gate.release();
        }
      }
    });
  });

  it('answers with the refusal of the candidate that has keys, not an unavailable model, when only a candidate without keys admits the request', async () => {
    // Strict tools at medium effort: none-tools' Group refuses them at plan,
    // and multi-host admits them. Only none-tools has keys.
    const refusing = 'fixture/fixture-openai-chat-none-tools';
    const admitting = 'fixture/fixture-multi-host';
    const publicModelId = 'test/keyed-refusal';
    const plan = modelGroupPlan([{ modelGroupId: 'test-keyed-refusal', publicModelId, models: [admitting, refusing], dialects: ['openai.chat-completions'] }]);
    const modelOf = (deploymentId: string) => plan.deployments.find((deployment) => deployment.deploymentId === deploymentId)!.modelId;
    const target = address('openai.chat-completions', publicModelId);
    const request: CanonicalResponseRequest = { ...chat({ tools: TOOLS, reasoning_effort: 'medium' }, publicModelId), fidelity: 'strict' };
    for (const stream of [false, true]) {
      const run = (compiled: CompiledGroupEngine) => stream
        ? (async () => { for await (const _event of compiled.streamProjected(target, { ...request, stream: true }, context())) { /* drain */ } })()
        : compiled.respond(target, request, context());
      const provider = harness();
      await assert.rejects(run(engine(plan, provider.fetchImpl, { isReady: (id) => modelOf(id) === testModelId(refusing) })),
        (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === 'chat-tools-require-effort-none-or-best-effort');
      // With no keyed candidate the model is unavailable on this gateway.
      await assert.rejects(run(engine(plan, provider.fetchImpl, { isReady: () => false })),
        (error: unknown) => error instanceof CompiledModelUnavailableError && publicErrorFor(error).code === 'model_not_found');
      assert.deepEqual(provider.models(), [], 'no request reached a provider');
      // With keys for both, the candidate that admits the request serves it.
      await run(engine(plan, provider.fetchImpl));
      assert.deepEqual(provider.models(), [wireModel(admitting)]);
    }
    // A count answers the same way, naming the keyed candidate's refusal.
    const provider = harness();
    await assert.rejects(engine(plan, provider.fetchImpl, { isReady: (id) => modelOf(id) === testModelId(refusing) }).countTokens(target, request, context()),
      (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === 'chat-tools-require-effort-none-or-best-effort');
    await assert.rejects(engine(plan, provider.fetchImpl, { isReady: () => false }).countTokens(target, request, context()),
      (error: unknown) => error instanceof CompiledModelUnavailableError && publicErrorFor(error).code === 'model_not_found');
  });

  describe('provider key cooling', () => {
    const { refusalStepMs: STEP } = KEY_COOLDOWN_POLICY;
    const START = 1_000_000;
    const FIRST = 'fixture/fixture-openai-chat-none-tools';
    const SECOND = 'fixture/fixture-openai-responses-native';
    const THIRD = 'fixture/fixture-anthropic-twin';
    const target = address('openai.chat-completions', 'test/keyed');

    /**
     * A ModelGroup on a host whose every slot is pooled, with a tracker and an engine on one clock.
     * `answers` is the status a model answers with; a model it does not name serves.
     */
    function keyed(spec: Pick<ModelGroupSpec, 'models' | 'ranking' | 'fallbackEligibleFailureClasses'>, options: {
      readonly keys?: readonly string[];
      readonly wrap?: (authentication: CompiledAuthenticationResolver) => CompiledAuthenticationResolver;
    } = {}) {
      let at = START;
      const now = () => at;
      const answers: Record<string, number> = {};
      const provider = harness(Object.fromEntries(spec.models.map((model) => [wireModel(model), (call: Call) => (
        answers[model] === undefined ? success(call) : status(answers[model], { error: { message: `refused: ${answers[model]}`, type: 'invalid_request_error' } })
      )])));
      const tracker = createHealthTracker({ now });
      const picks: KeyPick[] = [];
      const spied = (inner: HealthTracker): HealthTracker => ({
        ...inner,
        attemptKey: (pick) => { picks.push(pick); return inner.attemptKey(pick); },
      });
      const compiled = engine(modelGroupPlan([{ modelGroupId: 'test-keyed', publicModelId: 'test/keyed', dialects: ['openai.chat-completions'], ...spec }]), provider.fetchImpl, {
        health: spied(tracker), now,
        authentication: (options.wrap ?? ((authentication) => authentication))(
          testCandidateAuthentication(() => ({ pooled: true, keys: (options.keys ?? ['k1']).map((candidateId) => ({ candidateId })) }), { listed: [], signed: [] }),
        ),
      });
      const seen: { refusal?: ReturnType<typeof extractRouterErrorData> } = {};
      /** How a call ended: the key-cooling refusal with its retry-after, or the status of the last failure a provider gave. */
      const ended = (error: unknown): unknown => {
        const data = extractRouterErrorData(error);
        seen.refusal = data;
        if (isKeyCoolingRefusal(error)) return { keysCooling: data?.kind === 'Provider' ? data.retryAfterMs ?? 'no retry-after' : undefined };
        const last = data?.kind === 'AllRoutesFailed' ? data.attempts.at(-1)?.error : data;
        return last?.kind === 'Provider' && last.statusCode !== undefined ? last.statusCode : error;
      };
      /** Sends to the ModelGroup, or to one model's own address. */
      const send = (options: { readonly stream?: boolean; readonly model?: string; readonly context?: Record<string, unknown> } = {}): Promise<unknown> => {
        const to = options.model === undefined ? target : address('openai.chat-completions', options.model);
        const request = chat(options.stream === true ? { stream: true } : {}, options.model ?? 'test/keyed');
        const call = options.stream === true
          ? (async () => { for await (const _packet of compiled.streamProjected(to, request, context(options.context))) { /* drain */ } })()
          : compiled.respond(to, request, context(options.context));
        return call.then(() => 'served', ended);
      };
      /** Has the model's provider answer one request, sent to its own address, with `code`. */
      const answerOnce = async (model: string, code: number): Promise<void> => {
        answers[model] = code;
        assert.equal(await send({ model }), code);
        delete answers[model];
      };
      return { provider, tracker, picks, answers, seen, send, answerOnce, now, advance: (ms: number) => { at += ms; } };
    }

    it('cools no key through a provider client when the key\'s authorizer throws a provider\'s refusal before anything is sent', async () => {
      for (const stream of [false, true]) {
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
                    if (failing.now) throw new ProviderError({ kind: 'Provider', subkind: 'Authentication', statusCode: 401, provider: 'fixture', model: 'm', message: 'refused' });
                    return authorize(request, context);
                  };
                },
              }),
            };
          },
        });
        const host = keyed({ ranking: 'ordered', models: [FIRST] }, { wrap: throwing });
        assert.notEqual(await host.send({ stream }), 'served');
        assert.equal(host.provider.calls.length, 0, 'nothing is sent');
        assert.deepEqual(host.picks.map((pick) => pick.claims), [true]);
        const [pick] = host.picks;
        assert.deepEqual([host.tracker.snapshot().get(pick!.slot), host.tracker.snapshot().get(pick!.route)], [undefined, undefined], 'no key cooldown');
        failing.now = false;
        assert.equal(await host.send({ stream }), 'served');
        assert.equal(host.provider.calls.length, 1);
      }
    });

    for (const stream of [false, true]) {
      const how = stream ? 'streamed' : 'buffered';

      it(`refuses an ordered request that sent nothing with the shortest wait across the models it could have tried (${how})`, async () => {
        const host = keyed({ ranking: 'ordered', models: [FIRST, SECOND] });
        await host.answerOnce(SECOND, 403);
        host.advance(STEP / 5);
        await host.answerOnce(FIRST, 403);
        host.advance(STEP / 10);
        assert.deepEqual(await host.send({ stream }), { keysCooling: STEP - STEP / 5 - STEP / 10 });
        assert.deepEqual(host.provider.models(), [SECOND, FIRST].map(wireModel), 'nothing is sent');
        // One refusal for both models is the ModelGroup's own.
        assert.equal(host.seen.refusal?.kind === 'Provider' ? host.seen.refusal.model : undefined, 'test/keyed');
        assert.match(host.seen.refusal?.message ?? '', /for ModelGroup test-keyed is cooling down/u);
      });

      it(`leaves the refusal of the one model a request could have tried as that model's Group gave it (${how})`, async () => {
        const host = keyed({ ranking: 'ordered', models: [FIRST] });
        await host.answerOnce(FIRST, 403);
        host.advance(STEP / 5);
        assert.deepEqual(await host.send({ stream }), { keysCooling: STEP - STEP / 5 });
        assert.equal(host.provider.calls.length, 1, 'nothing is sent');
        assert.equal(host.seen.refusal?.kind === 'Provider' ? host.seen.refusal.model : undefined, FIRST);
        assert.ok(host.seen.refusal?.message.includes(`for Group ${memberGroup(FIRST, 'openai.chat-completions')} is cooling down`), host.seen.refusal?.message);
      });

      it(`passes a model whose keys are cooling once the request has sent an attempt, whatever classes lead on: the next model serves, or the provider's failure stands (${how})`, async () => {
        const classes = ['rate-limited'] as const;
        const served = keyed({ ranking: 'ordered', models: [FIRST, SECOND, THIRD], fallbackEligibleFailureClasses: classes });
        await served.answerOnce(SECOND, 403);
        served.answers[FIRST] = 429;
        assert.equal(await served.send({ stream }), 'served');
        assert.deepEqual(served.provider.models().slice(1), [FIRST, THIRD].map(wireModel));
        const failed = keyed({ ranking: 'ordered', models: [FIRST, SECOND], fallbackEligibleFailureClasses: classes });
        await failed.answerOnce(SECOND, 403);
        failed.answers[FIRST] = 429;
        assert.equal(await failed.send({ stream }), 429);
        assert.deepEqual(failed.provider.models().slice(1), [FIRST].map(wireModel));
      });

    }
  });

  describe('cost and quality', () => {
    const catalogue = testArtifact('catalogue.v1.json') as { endpoints: readonly { endpointId: string; modelId: string }[] };
    const modelOf = (endpointId: string) => catalogue.endpoints.find((endpoint) => endpoint.endpointId === endpointId)?.modelId;
    const byModel = (prices: Readonly<Record<string, { input: number; output: number }>>) => (endpointId: string) => Object.entries(prices).find(([publicId]) => testModelId(publicId) === modelOf(endpointId))?.[1];


    for (const selection of ['router', 'member', 'strategy'] as const) it(`qualifies and ranks prices using authored ${selection} providers before dispatch`, async () => {
      const models = ['fixture/fixture-multi-host', 'fixture/fixture-openai-chat-only'];
      const deployments = AUTHORITY.compiled.deployments.filter((deployment) => models.map(testModelId).includes(deployment.modelId));
      const first = deployments.find((deployment) => deployment.providerId === 'deepinfra')!;
      for (const forbiddenPrice of [undefined, price(10, 10)]) {
        const metadataArtifact = syntheticModelMetadata(Object.fromEntries(deployments.flatMap((deployment) => {
          const value = deployment.providerId === 'deepinfra' ? price(1, 1) : deployment.providerId === 'fireworks' ? forbiddenPrice : price(5, 5);
          return value === undefined ? [] : [[deployment.endpointId, value]];
        })));
        let input: Parameters<typeof compileProviderConfiguration>[0] = modelGroupInputs([{ modelGroupId: 'test-provider-prices', publicModelId: 'test/provider-prices', strategyId: 'model-group.cost.v1', models, dialects: ['openai.chat-completions'],
          ...(selection === 'router' ? { providers: ['deepinfra', 'openai'] } : selection === 'member' ? { memberProviders: { [models[0]!]: ['deepinfra'] } } : {}),
        }], { modelMetadata: metadataArtifact });
        if (selection === 'strategy') {
          const { revision: _revision, contentDigest: _digest, ...tenant } = input.tenantConfiguration;
          const strategy: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [
            { filter: { provider: { in: ['deepinfra', 'openai'] } } }, { sort: [{ price: 'asc' }] },
          ] }, facts: { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } }, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
          input = { ...input, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant,
            modelGroupStrategies: { 'test-provider-prices-strategy': strategy },
            modelGroups: tenant.modelGroups!.map((group) => ({ ...group, strategyRef: { operator: 'test-provider-prices-strategy' } })),
          }) };
        }
        const plan = compileProviderConfiguration(input);
        for (const restored of [false, true]) for (const stream of [false, true]) {
          const provider = harness();
          const probed: string[] = [];
          const compiled = engine(plan, provider.fetchImpl, { restored, modelMetadata: indexModelMetadata(metadataArtifact), isReady: (id) => { probed.push(id); return true; } });
          const target = address('openai.chat-completions', 'test/provider-prices');
          const row = compiled.modelGroups().find((row) => row.publicModelId === target.publicModelId && row.clientDialectId === target.clientDialectId)!;
          assert.deepEqual(row.strategyExclusions, []);
          if (stream) for await (const _packet of compiled.streamProjected(target, chat({ stream }, target.publicModelId), context())) { /* drain */ }
          else await compiled.respond(target, chat({}, target.publicModelId), context());
          assert.deepEqual(provider.models(), [first.upstreamModelId]);
          assert.ok(!probed.some((id) => deployments.some((deployment) => deployment.deploymentId === id && deployment.providerId === 'fireworks')));
        }
      }
    });

    it('still attempts a cost-ranked fallback that starts cooling after the first fails', async () => {
      const plan = modelGroupPlan([{ modelGroupId: 'test-cost', publicModelId: 'test/cost', ranking: 'cost', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] }]);
      for (const stream of [false, true]) {
        const tracker = createHealthTracker({ now: () => 1000 });
        let cooling = false;
        const health: HealthTracker = {
          ...tracker,
          snapshot() {
            const snapshot = tracker.snapshot();
            return { get: (key) => cooling ? { ...snapshot.get(key), cooledDown: true } : snapshot.get(key) };
          },
        };
        const provider = harness({
          'fixture-openai-chat-none-tools': () => { cooling = true; return status(503, OVERLOADED); },
          'fixture-openai-responses-native': (call) => { assert.equal(cooling, true, 'the fallback is already cooling'); return success(call); },
        });
        const compiled = engine(plan, provider.fetchImpl, { health, modelMetadata: metadata(byModel({ 'fixture/fixture-openai-chat-none-tools': { input: 1, output: 1 }, 'fixture/fixture-openai-responses-native': { input: 2, output: 2 } })) });
        const target = address('openai.chat-completions', 'test/cost');
        const request = chat({ stream }, 'test/cost');
        if (stream) for await (const _packet of compiled.streamProjected(target, request, context())) { /* drain */ }
        else await compiled.respond(target, request, context());
        assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools', 'fixture-openai-responses-native'], `stream=${stream}`);
        tracker.close();
      }
    });


    it('excludes individual metadata gaps and refuses only a zero-qualifying group, at load', async () => {
      const plan = modelGroupPlan([
        { modelGroupId: 'test-cost', publicModelId: 'test/cost', ranking: 'cost', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] },
        { modelGroupId: 'test-quality', publicModelId: 'test/quality', ranking: 'quality', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'], rankingVariants: { 'fixture/fixture-openai-chat-none-tools': 'high', 'fixture/fixture-openai-responses-native': 'high' } },
        { modelGroupId: 'test-ordered', publicModelId: 'test/ordered', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] },
      ]);
      const gaps = [
        { name: 'a missing price', prices: { 'fixture/fixture-openai-chat-none-tools': { input: 1, output: 1 } }, index: { value: 50, estimated: false }, gap: 'test-cost' },
        { name: 'an estimated index', prices: { 'fixture/fixture-openai-chat-none-tools': { input: 1, output: 1 }, 'fixture/fixture-openai-responses-native': { input: 1, output: 1 } }, index: { value: 50, estimated: true }, gap: 'test-quality' },
      ] as const;
      for (const { name, prices, index, gap } of gaps) {
        const compiled = engine(plan, harness().fetchImpl, { modelMetadata: metadata(byModel(prices), () => index) });
        const unavailable = compiled.modelGroups().filter((row) => row.unavailableReason === 'no-qualifying-member').map((row) => row.modelGroupId);
        assert.deepEqual([...new Set(unavailable)], gap === 'test-quality' ? [gap] : [], name);
        if (gap === 'test-quality') await assert.rejects(() => compiled.respond(address('openai.chat-completions', 'test/quality'), chat({}, 'test/quality'), context()), /no qualifying member/, name);
        else assert.doesNotThrow(() => compiled.resolve(address('openai.chat-completions', 'test/cost')), name);
        await compiled.respond(address('openai.chat-completions', 'test/ordered'), chat({}, 'test/ordered'), context());
      }
      // One member priced differently on two of its endpoints is a gap too.
      const split = engine(plan, harness().fetchImpl, { modelMetadata: metadata((endpointId) => (
        endpointId.startsWith('openai-responses--') ? { input: 9, output: 9 } : { input: 1, output: 1 }
      ), () => ({ value: 50, estimated: false })) });
      assert.deepEqual([...new Set(split.modelGroups().filter((row) => !row.available).map((row) => row.modelGroupId))], ['test-cost']);
    });

    describe('over reviewed model metadata', () => {
      const cost = (models: readonly string[]) => ({ modelGroupId: 'test-cost', publicModelId: 'test/cost', strategyId: 'model-group.cost.v1', models });
      const quality = (models: readonly string[], rankingVariants: Record<string, string>) => ({
        modelGroupId: 'test-quality', publicModelId: 'test/quality', strategyId: 'model-group.quality.v1', models, rankingVariants,
      });
      const ordered = { modelGroupId: 'test-ordered', publicModelId: 'test/ordered', strategyId: 'model-group.ordered.v1', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] };
      const HIGH_ADAPTIVE = { effort: 'high', reasoning: true, intelligenceIndex: { value: 60, estimated: false } } as const;
      const LOW_ADAPTIVE = { effort: 'low', reasoning: true, intelligenceIndex: null } as const;
      const INDEX = {
        [testModelId('fixture/fixture-anthropic-adaptive')]: { high: HIGH_ADAPTIVE, low: LOW_ADAPTIVE },
        [testModelId('fixture/fixture-google-no-context-window')]: { default: { effort: null, reasoning: true, intelligenceIndex: { value: 55, estimated: false } } },
      } as const;



      const availabilityOf = (compiled: ReturnType<typeof engine>) => [...new Set(compiled.modelGroups().map((row) => JSON.stringify([
        row.modelGroupId, row.unavailableReason ?? 'available',
      ])))].sort().map((row) => JSON.parse(row) as unknown);

      it('loads a ranking variant with no published index, or an unknown one, as a named gap and keeps other ModelGroups serving', async () => {
        const plan = compileWithModelGroups(
          [quality(['fixture/fixture-anthropic-adaptive', 'fixture/fixture-google-no-context-window'], { 'fixture/fixture-anthropic-adaptive': 'high', 'fixture/fixture-google-no-context-window': 'default' }), ordered],
          { modelMetadata: syntheticModelMetadata({}, INDEX) },
        );
        const installed = [
          ['a known variant with no published index', { ...INDEX, [testModelId('fixture/fixture-anthropic-adaptive')]: { high: { ...HIGH_ADAPTIVE, intelligenceIndex: null } } }, 'no-published-index'],
          ['a variant the metadata does not know', { ...INDEX, [testModelId('fixture/fixture-anthropic-adaptive')]: { low: LOW_ADAPTIVE } }, 'unknown-variant'],
          ['an estimated index', { ...INDEX, [testModelId('fixture/fixture-anthropic-adaptive')]: { high: { ...HIGH_ADAPTIVE, intelligenceIndex: { value: 60, estimated: true } } } }, 'estimated-index'],
        ] as const;
        for (const [name, index, reason] of installed) {
          const provider = harness();
          const compiled = engine(plan, provider.fetchImpl, { modelMetadata: indexModelMetadata(syntheticModelMetadata({}, index)) });
          assert.deepEqual(availabilityOf(compiled), [
            ['test-ordered', 'available'],
            ['test-quality', 'available'],
          ], name);
          await compiled.respond(address('openai.chat-completions', 'test/ordered'), chat({}, 'test/ordered'), context());
          await compiled.respond(address('openai.chat-completions', 'test/quality'), chat({}, 'test/quality'), context());
          assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools', 'fixture-google-no-context-window'], name);
          assert.ok(compiled.modelGroups().find((row) => row.modelGroupId === 'test-quality')!.strategyExplanation!.members.some((member) => member.outcome === 'excluded' && member.model === testModelId('fixture/fixture-anthropic-adaptive') && member.reason === 'missing-fact' && member.detail === reason));
        }
      });

      it('excludes missing cost members and refuses when installed metadata covers none', async () => {
        const reviewed = openAiPrices({ 'fixture-openai-chat-none-tools': price(1, 2), 'fixture-openai-responses-native': price(10, 20) });
        const plan = compileWithModelGroups([cost(['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native']), ordered], { modelMetadata: syntheticModelMetadata(reviewed) });
        const { 'openai-responses--fixture-openai-responses-native': _dropped, ...partial } = reviewed;
        const native = (reason: string) => ({ modelId: 'fixture/fixture-openai-responses-native', reason });
        const installed = [
          ['a missing price', syntheticModelMetadata(partial), [native('missing-price')]],
          ['disagreeing prices', syntheticModelMetadata({ ...reviewed, 'openai-responses--fixture-openai-responses-native': price(10, 21) }), [native('disagreeing-prices')]],
          ['uncaptured metadata', syntheticModelMetadata({}, {}, false), [{ modelId: 'fixture/fixture-openai-chat-none-tools', reason: 'missing-price' }, native('missing-price')]],
        ] as const;
        for (const [name, metadataArtifact, gaps] of installed) {
          const provider = harness();
          const compiled = engine(plan, provider.fetchImpl, { modelMetadata: indexModelMetadata(metadataArtifact) });
          assert.deepEqual(availabilityOf(compiled), [
            ['test-cost', gaps.length === 2 ? 'no-qualifying-member' : 'available'],
            ['test-ordered', 'available'],
          ], name);
          if (gaps.length === 2) await assert.rejects(() => compiled.respond(address('openai.chat-completions', 'test/cost'), chat({}, 'test/cost'), context()), /no qualifying member/, name);
          else { await compiled.respond(address('openai.chat-completions', 'test/cost'), chat({}, 'test/cost'), context()); assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools']); provider.calls.length = 0; }
          const excluded = compiled.modelGroups().find((row) => row.modelGroupId === 'test-cost')!.strategyExplanation!.members.filter((member) => member.outcome === 'excluded');
          assert.deepEqual(excluded.map((member) => ({ modelId: member.model, reason: member.outcome === 'excluded' && member.reason === 'missing-fact' ? member.detail : undefined })), gaps.map((gap) => ({ ...gap, modelId: testModelId(gap.modelId) })));
          await compiled.respond(address('openai.chat-completions', 'fixture/fixture-openai-responses-native'), chat({}, 'fixture/fixture-openai-responses-native'), context());
          assert.deepEqual(provider.models(), ['fixture-openai-responses-native'], `${name}: members still serve directly`);
        }
      });
    });
  });

  describe('provider exclusion', () => {
    /** The deployments a member's own Group dispatches to on `clientDialectId`. */
    const membersOf = (source: CompiledProviderConfiguration, model: string, clientDialectId: Dialect = 'openai.chat-completions') => {
      const group = source.deploymentGroups.find((entry) => entry.groupId === memberGroup(model, clientDialectId))!;
      return group.deploymentIds.map((id) => source.deployments.find((deployment) => deployment.deploymentId === id)!);
    };
    const providersOf = (source: CompiledProviderConfiguration, model: string) => [...new Set(membersOf(source, model).map((deployment) => deployment.providerId))];
    const excluded = (error: unknown) => error instanceof CompiledProviderExcludedError && error.issues[0]?.code === 'router.provider.excluded';
    const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'] as const;
    const pair = () => modelGroupPlan([{ modelGroupId: 'test-excluded', publicModelId: 'test/excluded', models: [...models] }]);
    const target = address('openai.chat-completions', 'test/excluded');

    for (const stream of [false, true]) it(`a router orders each member's providers by the caller's order and keeps its member ranking (stream=${stream})`, async () => {
      const ranked = ['fixture/fixture-multi-host', 'fixture/fixture-openai-chat-only'] as const;
      const source = modelGroupPlan([{ modelGroupId: 'test-caller-order', publicModelId: 'test/caller-order', models: [...ranked], dialects: ['openai.chat-completions'] }]);
      const hosts = membersOf(source, ranked[0]);
      const other = providersOf(source, ranked[1]).find((providerId) => !hosts.some((deployment) => deployment.providerId === providerId))!;
      assert.ok(hosts.length >= 2 && other !== undefined, 'the first member has two hosts and the second a provider of its own');
      const orderedTarget = address('openai.chat-completions', 'test/caller-order');
      const run = async (providerOrder: readonly string[]) => {
        const provider = harness();
        const compiled = engine(source, provider.fetchImpl);
        const request = chat({ stream }, orderedTarget.publicModelId);
        if (stream) for await (const _packet of compiled.streamProjected(orderedTarget, request, context({ providerOrder }))) { /* drain */ }
        else await compiled.respond(orderedTarget, request, context({ providerOrder }));
        return provider.models();
      };
      // The second host of the first member is tried first within it.
      assert.deepEqual(await run([hosts[1]!.providerId]), [hosts[1]!.upstreamModelId]);
      // Naming the second member's provider first never moves that member ahead of the first.
      assert.deepEqual(await run([other, hosts[1]!.providerId]), [hosts[1]!.upstreamModelId]);
    });

    for (const stream of [false, true]) it(`intersects router and member limits, skipping the first denied candidate (stream=${stream})`, async () => {
      const baseline = pair();
      const first = providersOf(baseline, models[0]), second = providersOf(baseline, models[1]);
      const source = modelGroupPlan([{ modelGroupId: 'test-excluded', publicModelId: target.publicModelId, models: [...models],
        providers: [...first, ...second], memberProviders: { [models[0]]: second, [models[1]]: second } }]);
      const provider = harness();
      const probed: string[] = [];
      const compiled = engine(source, provider.fetchImpl, { isReady: (deploymentId) => { probed.push(deploymentId); return true; } });
      const request = chat({ stream }, target.publicModelId);
      if (stream) for await (const _packet of compiled.streamProjected(target, request, context())) { /* drain */ }
      else await compiled.respond(target, request, context());
      assert.deepEqual(provider.models(), [models[1]].map(wireModel));
      assert.ok(!membersOf(source, models[0]).some((deployment) => probed.includes(deployment.deploymentId)));
    });



    for (const limit of ['router-empty', 'member-empty', 'disjoint'] as const) for (const restored of [false, true]) it(`saves a provider-empty cost router and names its limit without price facts (${limit}, restored=${restored})`, async () => {
      const source = modelGroupPlan([{ modelGroupId: 'test-excluded', publicModelId: target.publicModelId, models: [...models], ranking: 'cost',
        ...(limit === 'router-empty' ? { providers: [] } : limit === 'member-empty' ? { memberProviders: { [models[0]]: [], [models[1]]: [] } }
          : { providers: ['openai'], memberProviders: { [models[0]]: ['anthropic'], [models[1]]: ['anthropic'] } }),
      }]);
      const provider = harness();
      const compiled = engine(source, provider.fetchImpl, { restored, isReady: () => assert.fail('denied provider probed') });
      const row = compiled.modelGroups().find((row) => row.publicModelId === target.publicModelId && row.clientDialectId === target.clientDialectId)!;
      assert.equal(row.available, false);
      assert.deepEqual(row.strategyExclusions, []);
      const denied = (error: unknown) => error instanceof CompiledProviderConfinementError && error.source === `router ${target.publicModelId} provider limit`;
      await assert.rejects(() => compiled.respond(target, chat({}, target.publicModelId), context()), denied);
      await assert.rejects(async () => { for await (const _packet of compiled.streamProjected(target, chat({ stream: true }, target.publicModelId), context())) { /* drain */ } }, denied);
      await assert.rejects(() => compiled.countTokens(target, chat({}, target.publicModelId), context()), denied);
      assert.deepEqual(provider.calls, []);
    });


    /** The ModelGroup pair, recording the provider of every deployment whose readiness is probed. */
    function pairEngine(options: { readonly secondReady?: boolean } = {}) {
      const source = pair();
      const [first, second] = models.map((model) => providersOf(source, model));
      assert.ok(!first!.some((providerId) => second!.includes(providerId)), 'the candidates are on different providers');
      const probed: string[] = [];
      const provider = harness();
      const compiled = engine(source, provider.fetchImpl, { isReady: (deploymentId) => {
        const { providerId } = source.deployments.find((deployment) => deployment.deploymentId === deploymentId)!;
        probed.push(providerId);
        return options.secondReady !== false || !second!.includes(providerId);
      } });
      return { compiled, provider, probed, first: first!, second: second! };
    }

    for (const stream of [false, true]) it(`routes around an excluded candidate without probing its provider (stream=${stream})`, async () => {
      const { compiled, provider, probed, first } = pairEngine();
      let outcomes: readonly CompiledModelGroupAdmission[] = [];
      const execution = context({ excludedProviders: first, onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } });
      const request = chat({ stream }, target.publicModelId);
      if (stream) for await (const _packet of compiled.streamProjected(target, request, execution)) { /* drain */ }
      else await compiled.respond(target, request, execution);
      assert.deepEqual(provider.models(), [models[1]].map(wireModel));
      assert.ok(probed.length > 0 && !probed.some((providerId) => first.includes(providerId)), 'an excluded provider is never probed');
      assert.deepEqual(outcomes.map((outcome) => outcome.admitted), [true, true], 'admission reports the request, not the caller\'s exclusion');
    });

    it('refuses with the exclusion when every candidate is excluded, buffered, streamed and counted, before any probe or dispatch', async () => {
      const { compiled, provider, probed, first, second } = pairEngine();
      const execution = context({ excludedProviders: [...first, ...second] });
      await assert.rejects(() => compiled.respond(target, chat({}, target.publicModelId), execution), excluded);
      await assert.rejects(async () => {
        for await (const _packet of compiled.streamProjected(target, chat({ stream: true }, target.publicModelId), execution)) { /* drain */ }
      }, excluded);
      await assert.rejects(() => compiled.countTokens(target, chat({}, target.publicModelId), execution), excluded);
      assert.deepEqual([provider.calls, probed], [[], []]);
    });


    it('names the exclusion over another candidate\'s refusal, buffered, streamed and counted', async () => {
      // Responses-native's Chat Group takes no tools, so it refuses this request
      // whatever the caller excludes; adaptive admits it.
      const refusing = ['fixture/fixture-openai-responses-native', models[1]];
      const source = modelGroupPlan([{ modelGroupId: 'test-refused', publicModelId: 'test/refused', models: refusing }]);
      const [first, second] = refusing.map((model) => providersOf(source, model));
      assert.ok(!first!.some((providerId) => second!.includes(providerId)), 'the candidates are on different providers');
      const provider = harness();
      const compiled = engine(source, provider.fetchImpl);
      const refused = address('openai.chat-completions', 'test/refused');
      const request = (body: Record<string, unknown> = {}) => chat({ tools: TOOLS, reasoning_effort: 'none', ...body }, refused.publicModelId);
      await compiled.countTokens(refused, request(), context());
      assert.deepEqual(provider.models(), [models[1]].map(wireModel), 'without the exclusion the second candidate counts');
      const execution = context({ excludedProviders: second });
      await assert.rejects(() => compiled.respond(refused, request(), execution), excluded);
      await assert.rejects(async () => {
        for await (const _packet of compiled.streamProjected(refused, request({ stream: true }), execution)) { /* drain */ }
      }, excluded);
      await assert.rejects(() => compiled.countTokens(refused, request(), execution), excluded);
      assert.equal(provider.calls.length, 1);
    });

  });

  describe('continuations', () => {
    const plan = () => modelGroupPlan([
      { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] },
      { modelGroupId: 'test-cost', publicModelId: 'test/cost', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] },
    ]);
    const fast = address('openai.chat-completions', 'test/fast');
    const cost = address('openai.chat-completions', 'test/cost');
    const notFound = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound';


    const followUp = (publicModelId: string, callIds: readonly string[]) => chat({
      tools: TOOLS,
      reasoning_effort: 'none',
      messages: [
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: null, tool_calls: callIds.map((id) => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } })) },
        ...callIds.map((id) => ({ role: 'tool', tool_call_id: id, content: 'sunny' })),
      ],
    }, publicModelId);

    it('refuses a receipt and a lease that pin a member whose slot is pooled, before any provider call', async () => {
      const log: TestCredentialLog = { listed: [], signed: [] };
      const slot = { pooled: false };
      const provider = harness({ 'fixture-openai-chat-none-tools': (call) => Response.json(
        Array.isArray(call.body.messages) && call.body.messages.some((message) => (message as { role?: unknown }).role === 'assistant')
          ? openAiContractFixtures.base.basicNativeResponse : toolCall('call_pooled_member'),
      ) });
      const compiled = engine(plan(), provider.fetchImpl, { authentication: testCandidateAuthentication(() => ({ pooled: slot.pooled, keys: [{ candidateId: 'k1' }] }), log) });
      let receipt: CompiledServingReceipt | undefined;
      await compiled.respond(fast, chat({ tools: TOOLS, reasoning_effort: 'none' }, 'test/fast'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.equal(catalogueReceipt(receipt).serving.modelGroupId, 'test-fast');
      // While the slot holds one key, the receipt and the lease both pin their member.
      await compiled.respond(fast, chat({}, 'test/fast'), context({ requiredServingReceipt: receipt }));
      await compiled.respond(fast, followUp('test/fast', ['call_pooled_member']), context());
      assert.equal(provider.calls.length, 3);
      await compiled.respond(fast, chat({ tools: TOOLS, reasoning_effort: 'none' }, 'test/fast'), context());
      slot.pooled = true;
      const calls = provider.calls.length;
      const signatures = log.signed.length;
      await assert.rejects(() => compiled.respond(fast, chat({}, 'test/fast'), context({ requiredServingReceipt: receipt })), notFound);
      await assert.rejects(() => compiled.respond(fast, followUp('test/fast', ['call_pooled_member']), context()),
        (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === 'router.continuation.affinity_unavailable'));
      assert.equal(provider.calls.length, calls);
      assert.equal(log.signed.length, signatures);
    });


    it('serves caller-held encrypted reasoning on aa/openai-fast, whose two models share one credential', async () => {
      const provider = harness();
      const compiled = engine(modelGroupPlan([]), provider.fetchImpl);
      let served = 0;
      await compiled.respond(address('openai.responses', 'aa/openai-fast'), { model: 'aa/openai-fast', input: [
        { type: 'message', role: 'user', content: 'Weather?' },
        { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], encryptedContent: 'caller-owned-state' },
        { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', callId: 'caller', output: 'sunny' },
      ] }, context({ onUnleasedToolCallsServed: () => { served += 1; } }));
      assert.equal(provider.calls.length, 1);
      assert.ok(['fixture-openai-chat-none-tools', 'fixture-openai-responses-native'].includes(provider.calls[0]!.model));
      assert.match(JSON.stringify(provider.calls[0]!.body), /caller-owned-state/, 'the encrypted reasoning reaches OpenAI unchanged');
      assert.equal(served, 1);
    });

    it('serves caller-held Gemini signatures when ModelGroup candidates are different models on one credential', async () => {
      const geminiPlan = modelGroupPlan([{ modelGroupId: 'test-gemini', publicModelId: 'test/gemini', models: ['fixture/fixture-google-thinking-budget', 'fixture/fixture-google-no-context-window'] }]);
      const memberIds = new Set(geminiPlan.deploymentGroups.filter((group) => ['fixture/fixture-google-thinking-budget', 'fixture/fixture-google-no-context-window'].includes(group.publicModelId)).flatMap((group) => group.deploymentIds));
      const deployments = geminiPlan.deployments.filter((deployment) => memberIds.has(deployment.deploymentId));
      assert.deepEqual(new Set(deployments.map((deployment) => `${deployment.providerTenantId}/${deployment.credentialResolverRef.reference}`)).size, 1, 'one credential');
      const provider = harness();
      const compiled = engine(geminiPlan, provider.fetchImpl);
      const gemini = address('openai.responses', 'test/gemini');
      const history = (signed: boolean): CanonicalResponseRequest => ({ model: 'test/gemini', fidelity: 'best_effort', input: [
        { type: 'message', role: 'user', content: 'Weather?' },
        { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}',
          ...(signed ? { providerState: [{ type: 'google.thought_signature' as const, signature: 'caller-held==', encoding: 'base64' as const }] } : {}) },
        { type: 'function_call_output', callId: 'caller', output: 'sunny' },
      ] });
      let served = 0;
      await compiled.respond(gemini, history(true), context({ onUnleasedToolCallsServed: () => { served += 1; } }));
      assert.equal(provider.calls.length, 1);
      assert.match(JSON.stringify(provider.calls[0]!.body), /caller-held==/, 'the caller-held signature reaches Google unchanged');
      assert.equal(served, 1);
    });


    /** A two-provider ModelGroup and the providers its second candidate is served on. */
    function twoProviders() {
      const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-adaptive'];
      const source = modelGroupPlan([{ modelGroupId: 'test-fast', publicModelId: 'test/fast', models }]);
      const group = source.deploymentGroups.find((entry) => entry.groupId === memberGroup(models[1]!, 'openai.chat-completions'))!;
      const providers = [...new Set(group.deploymentIds.map((id) => source.deployments.find((deployment) => deployment.deploymentId === id)!.providerId))];
      return { source, models, providers };
    }

    const excludedRefusal = (error: unknown) => error instanceof CompiledProviderExcludedError && error.issues[0]?.code === 'router.provider.excluded';

    /** The second candidate serves a tool call while the first is down, leaving its lease and serving receipt. */
    async function leasedOnSecond() {
      const { source, models, providers } = twoProviders();
      const leasedCall = {
        id: 'msg_tool', type: 'message', role: 'assistant', model: wireModel(models[1]!), stop_reason: 'tool_use', stop_sequence: null,
        content: [{ type: 'tool_use', id: 'toolu_excluded', name: 'lookup', input: { city: 'Paris' } }],
        usage: { input_tokens: 4, output_tokens: 3 },
      };
      let firstDown = true;
      const provider = harness({
        [wireModel(models[0]!)]: (call) => (firstDown ? status(503, OVERLOADED) : success(call)),
        [wireModel(models[1]!)]: () => Response.json(leasedCall),
      });
      const compiled = engine(source, provider.fetchImpl);
      let receipt: CompiledServingReceipt | undefined;
      await compiled.respond(fast, chat({ tools: TOOLS, reasoning_effort: 'none' }, 'test/fast'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.deepEqual(provider.models(), models.map(wireModel), 'the second candidate served and leased the tool call');
      assert.equal(catalogueReceipt(receipt).serving.groupId, memberGroup(models[1]!, 'openai.chat-completions'));
      firstDown = false;
      return { compiled, provider, models, providers, receipt: receipt! };
    }

    it('refuses a tool result leased to a candidate on an excluded provider as the exclusion, rather than moving it', async () => {
      const { compiled, provider, models, providers } = await leasedOnSecond();
      const before = provider.calls.length;
      await assert.rejects(() => compiled.respond(fast, followUp('test/fast', ['toolu_excluded']), context({ excludedProviders: providers })), excludedRefusal);
      assert.equal(provider.calls.length, before, 'the leased candidate is refused before dispatch, never replaced');
      await compiled.respond(fast, followUp('test/fast', ['toolu_excluded']), context());
      assert.deepEqual(provider.models().slice(before), [models[1]!].map(wireModel));
    });

    it('refuses a receipt pinned to a candidate on an excluded provider as the exclusion, with or without a lease', async () => {
      const { compiled, provider, models, providers, receipt } = await leasedOnSecond();
      const before = provider.calls.length;
      const pinned = context({ excludedProviders: providers, requiredServingReceipt: receipt });
      await assert.rejects(() => compiled.respond(fast, chat({}, 'test/fast'), pinned), excludedRefusal);
      await assert.rejects(() => compiled.respond(fast, followUp('test/fast', ['toolu_excluded']), pinned), excludedRefusal);
      await assert.rejects(() => compiled.countTokens(fast, chat({}, 'test/fast'), pinned), excludedRefusal);
      assert.equal(provider.calls.length, before, 'a pinned turn is refused before dispatch, never moved');
      await compiled.respond(fast, chat({}, 'test/fast'), context({ requiredServingReceipt: receipt }));
      assert.deepEqual(provider.models().slice(before), [models[1]!].map(wireModel));
    });

    it('counts every candidate credential before an exclusion can relax client-state safety', async () => {
      const { source, models, providers } = twoProviders();
      const provider = harness();
      const compiled = engine(source, provider.fetchImpl);
      const request = followUp('test/fast', ['missing-tool']);
      assert.ok(Array.isArray(request.input));
      const withState = { ...request, input: [{ type: 'reasoning' as const, encryptedContent: 'caller-owned-state' }, ...request.input] };
      await assert.rejects(() => compiled.respond(fast, withState, context({ excludedProviders: providers })),
        (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === 'continuation-state-unavailable');
      assert.deepEqual(provider.calls, [], 'an excluded candidate still belongs to the full routing authority');
      let served = 0;
      await compiled.respond(fast, request, context({ excludedProviders: providers, onUnleasedToolCallsServed: () => { served += 1; } }));
      assert.deepEqual(provider.models(), [models[0]!].map(wireModel));
      assert.equal(served, 1);
    });

    const custodyPlan = () => modelGroupPlan([
      { modelGroupId: 'test-fast', publicModelId: 'test/fast', models: ['fixture/fixture-google-thinking-budget', 'fixture/fixture-anthropic-adaptive'] },
      { modelGroupId: 'test-cost', publicModelId: 'test/cost', models: ['fixture/fixture-google-thinking-budget', 'fixture/fixture-anthropic-adaptive'] },
    ]);

    describe('reports the drops its projection declared, whether or not custody holds the turn', () => {
      const MESSAGES_TOOLS = [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }];
      const PROMPT = { role: 'user', content: 'Weather in Paris?' };
      const turn = (publicModelId: string, messages: readonly unknown[], stream = false): CanonicalResponseRequest => ({
        ...decodeCompiledAnthropicRequest({
          model: publicModelId, max_tokens: 2048, tools: MESSAGES_TOOLS, ...(stream ? { stream } : {}),
          system: [{ type: 'text', text: 'Be terse.', cache_control: { type: 'ephemeral' } }],
          thinking: { type: 'enabled', budget_tokens: 1024 },
          messages,
        }, MESSAGES_ASSOCIATION, new Headers({ 'anthropic-beta': 'interleaved-thinking-2025-05-14' })),
        fidelity: 'best_effort',
      });
      // Without custody the next turn has no signature to restore, which the
      // codec reports on its own; everything else must match.
      const SUBSTITUTED = 'provider.degradation.google.thought_signature_substituted';

      async function twoTurns(publicModelId: string, upstreamModel: string, custody: boolean): Promise<readonly (readonly string[])[]> {
        const reported: string[][] = [];
        const provider = harness({ [upstreamModel]: (call, index) => (index === 0 ? Response.json(GEMINI_TOOL_CALL) : success(call)) });
        const compiled = engine(custodyPlan(), provider.fetchImpl);
        const storage = custodyStore();
        const options = () => ({
          ...(custody ? storage.context() : context()),
          onFidelityDecision: (decision: FidelityDecision) => { reported.push(decision.degradations.map((entry) => entry.code).sort()); },
        });
        const target = address('anthropic.messages', publicModelId);
        const first = await compiled.respondProjected(target, turn(publicModelId, [PROMPT]), options());
        const call = first.publicResult.responses[0]?.output.find((item) => item.type === 'function_call');
        if (call?.type !== 'function_call') throw new Error(`${publicModelId}: expected a tool call`);
        await compiled.respondProjected(target, turn(publicModelId, [
          PROMPT,
          { role: 'assistant', content: [{ type: 'tool_use', id: call.callId, name: 'lookup', input: JSON.parse(call.arguments) as unknown }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.callId, content: 'sunny' }] },
        ]), options());
        assert.deepEqual(provider.models(), [upstreamModel, upstreamModel]);
        assert.equal(storage.commits(), custody ? 1 : 0, `${publicModelId}: custody ${custody ? 'holds' : 'does not hold'} the turn`);
        return reported;
      }

      it('a streamed turn on a Gemini Group', async () => {
        const streamed = async (custody: boolean): Promise<readonly string[]> => {
          let reported: readonly string[] = [];
          const provider = harness({
            'fixture-google-thinking-budget': () => new Response(`data: ${JSON.stringify(GEMINI_TOOL_CALL)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
          });
          const storage = custodyStore();
          const options = {
            ...(custody ? storage.context() : context()),
            onFidelityDecision: (decision: FidelityDecision) => { reported = decision.degradations.map((entry) => entry.code).sort(); },
          };
          const target = address('anthropic.messages', 'fixture/fixture-google-thinking-budget');
          for await (const _packet of engine(custodyPlan(), provider.fetchImpl).streamProjected(target, turn('fixture/fixture-google-thinking-budget', [PROMPT], true), options)) { /* drain */ }
          assert.equal(storage.commits(), custody ? 1 : 0, `custody ${custody ? 'holds' : 'does not hold'} the streamed turn`);
          return reported;
        };
        const direct = await streamed(false);
        for (const code of ['public_beta_omitted', 'cache_control_omitted']) assert.ok(direct.includes(`provider.degradation.google.${code}`), `the direct stream reports ${code}`);
        assert.deepEqual(await streamed(true), direct);
      });

      for (const [label, publicModelId, upstreamModel, projected] of [
        ['a Gemini Group that binds the thinking budget', 'fixture/fixture-google-thinking-budget', 'fixture-google-thinking-budget', ['public_beta_omitted', 'cache_control_omitted']],
        ['aa/google, which drops the thinking budget', 'aa/google', 'fixture-google-custom-tools', ['public_beta_omitted', 'cache_control_omitted', 'reasoning_budget_omitted']],
        ['a ModelGroup whose Gemini member serves', 'test/fast', 'fixture-google-thinking-budget', ['public_beta_omitted', 'cache_control_omitted']],
      ] as const) {
        it(label, async () => {
          const direct = await twoTurns(publicModelId, upstreamModel, false);
          const held = await twoTurns(publicModelId, upstreamModel, true);
          for (const code of projected) assert.ok(direct[0]!.includes(`provider.degradation.google.${code}`), `the direct path reports ${code}`);
          assert.deepEqual(held[0], direct[0], 'turn 1');
          assert.deepEqual(held[1]!.filter((code) => code !== SUBSTITUTED), direct[1]!.filter((code) => code !== SUBSTITUTED), 'the restored turn 2');
        });
      }
    });

    it('restores tool custody only through the ModelGroup that recorded it', async () => {
      const storage = custodyStore();
      const provider = harness({ 'fixture-google-thinking-budget': (call, index) => (index === 0 ? Response.json(GEMINI_TOOL_CALL) : success(call)) });
      const compiled = engine(custodyPlan(), provider.fetchImpl);
      const first = await compiled.respondProjected(fast, chat({ tools: TOOLS }, 'test/fast'), storage.context());
      assert.equal(storage.commits(), 1);
      const call = first.publicResult.responses[0]?.output.find((item) => item.type === 'function_call');
      assert.ok(call?.type === 'function_call' && call.callId.startsWith('tokedex_public_tool_'));
      if (call?.type !== 'function_call') throw new Error('expected a public tool call');
      const turn = (publicModelId: string) => chat({
        tools: TOOLS,
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: call.callId, type: 'function', function: { name: 'lookup', arguments: call.arguments } }] },
          { role: 'tool', tool_call_id: call.callId, content: 'sunny' },
        ],
      }, publicModelId);
      await compiled.respondProjected(fast, turn('test/fast'), storage.context());
      const restored = provider.calls.at(-1)!;
      assert.equal(restored.model, 'fixture-google-thinking-budget');
      assert.match(JSON.stringify(restored.body), /SIG_GEMINI==/u, 'the signed call is restored from custody');

      const calls = provider.calls.length;
      const reads = storage.reads();
      await assert.rejects(() => compiled.respondProjected(cost, turn('test/cost'), storage.context()), ResponseContinuationKeyError);
      // Refused at the ModelGroup pin, before custody restore reads the record again.
      assert.equal(storage.reads() - reads, 1);
      await assert.rejects(() => compiled.respondProjected(address('openai.chat-completions', 'fixture/fixture-google-thinking-budget'), turn('fixture/fixture-google-thinking-budget'), storage.context()), ResponseContinuationKeyError);
      assert.equal(provider.calls.length, calls);
    });

    it('moves past a Gemini candidate whose custody record cannot hold the tool turn, and refuses it by size when none other serves', async () => {
      const messages = [{ role: 'user', content: [
        { type: 'text', text: 'Summarise.' },
        { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${'A'.repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES)}` } },
      ] }];
      for (const stream of [false, true]) {
        const storage = custodyStore();
        const provider = harness({ 'fixture-google-thinking-budget': () => Response.json(GEMINI_TOOL_CALL) });
        const compiled = engine(custodyPlan(), provider.fetchImpl);
        const request = chat({ tools: TOOLS, messages, stream }, 'test/fast');
        if (stream) for await (const _packet of compiled.streamProjected(fast, request, storage.context())) { /* drain */ }
        else await compiled.respondProjected(fast, request, storage.context());
        assert.deepEqual(provider.models(), ['fixture-anthropic-adaptive'], `stream ${stream}`);
        assert.equal(storage.commits(), 0);
      }
      const storage = custodyStore();
      const provider = harness({ 'fixture-google-thinking-budget': () => Response.json(GEMINI_TOOL_CALL) });
      const compiled = engine(modelGroupPlan([{ modelGroupId: 'test-fast', publicModelId: 'test/fast', models: ['fixture/fixture-google-thinking-budget'] }]), provider.fetchImpl);
      await assert.rejects(() => compiled.respondProjected(fast, chat({ tools: TOOLS, messages }, 'test/fast'), storage.context()), PublicToolTurnTooLargeError);
      await assert.rejects(() => compiled.respondProjected(address('openai.chat-completions', 'fixture/fixture-google-thinking-budget'), chat({ tools: TOOLS, messages }, 'fixture/fixture-google-thinking-budget'), storage.context()), PublicToolTurnTooLargeError);
      assert.equal(provider.calls.length, 0);
    });

    // Unlike a Google Deployment Group, a ModelGroup custody echo is never
    // served without its native leases, even pinned by the custody record.
    async function custodyFollowUp(options: { race: boolean; addedTurn: boolean; fidelity: 'strict' | 'best_effort' }) {
      const storage = custodyStore();
      const backing = createInMemoryContinuationLeaseStore();
      let armed = false;
      let toolLookups = 0;
      let deleted = 0;
      const leases: ContinuationLeaseStore = {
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
      const provider = harness({ 'fixture-google-thinking-budget': (call, index) => (index === 0 ? Response.json(GEMINI_TOOL_CALL) : success(call)) });
      const compiled = engine(custodyPlan(), provider.fetchImpl, { continuationStore: leases });
      let served = 0;
      const turnContext = { ...storage.context(), onUnleasedToolCallsServed() { served += 1; } };
      const toolTurn = (id: string, args: string, result: string) => [
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: args } }] },
        { role: 'tool', tool_call_id: id, content: result },
      ];
      const first = await compiled.respondProjected(fast, chat({ tools: TOOLS }, 'test/fast'), turnContext);
      const call = first.publicResult.responses[0]?.output.find((item) => item.type === 'function_call');
      if (call?.type !== 'function_call') throw new Error('expected a public tool call');
      armed = true;
      const before = provider.calls.length;
      const outcome = await compiled.respondProjected(fast, { ...chat({ tools: TOOLS, messages: [
        { role: 'user', content: 'Hi' }, ...toolTurn(call.callId, call.arguments, 'sunny'),
        ...(options.addedTurn ? [{ role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }, ...toolTurn('client-made-call', '{}', 'rainy')] : []),
      ] }, 'test/fast'), fidelity: options.fidelity }, turnContext).then(() => undefined, (error: unknown) => error);
      return { error: outcome, followUpCalls: provider.calls.length - before, deleted, served };
    }
    const stateUnavailable = (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'continuation-state-unavailable';

    for (const fidelity of ['strict', 'best_effort'] as const) {
      it(`refuses a custody echo whose native lease is lost after the custody lookup before dispatch (${fidelity})`, async () => {
        const outcome = await custodyFollowUp({ race: true, addedTurn: false, fidelity });
        assert.ok(stateUnavailable(outcome.error), String(outcome.error));
        assert.equal(outcome.deleted, 1, 'the lease was deleted between the custody lookup and the engine lookup');
        assert.equal(outcome.followUpCalls, 0);
        assert.equal(outcome.served, 0);
      });
    }

    it('refuses a client-added tool turn after a custody turn at best effort before dispatch', async () => {
      const outcome = await custodyFollowUp({ race: false, addedTurn: true, fidelity: 'best_effort' });
      assert.ok(stateUnavailable(outcome.error), String(outcome.error));
      assert.equal(outcome.followUpCalls, 0);
      assert.equal(outcome.served, 0);
    });

    it('releases a candidate custody reservation when the walk moves on, leaving nothing to restore', async () => {
      const storage = custodyStore();
      const provider = harness({ 'fixture-google-thinking-budget': () => status(503, { error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } }) });
      const compiled = engine(custodyPlan(), provider.fetchImpl);
      await compiled.respondProjected(fast, chat({ tools: TOOLS }, 'test/fast'), storage.context());
      assert.deepEqual(provider.models(), ['fixture-google-thinking-budget', 'fixture-anthropic-adaptive']);
      assert.deepEqual([storage.commits(), storage.releases()], [0, 1]);
    });
  });

  it('refuses a count nobody admits with the first candidate\'s own refusal', async () => {
    // Under strict, none-tools' Chat Group refuses stating effort none for tools;
    // responses-native's takes no tools at all.
    const plan = modelGroupPlan([{ modelGroupId: 'test-pair', publicModelId: 'test/pair', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'] }]);
    const provider = harness();
    await assert.rejects(
      () => engine(plan, provider.fetchImpl).countTokens(address('openai.chat-completions', 'test/pair'), { ...chat({ tools: TOOLS }, 'test/pair'), fidelity: 'strict' }, context()),
      (error: unknown) => error instanceof CompiledFidelityRefusal && error.issues.map(({ path }) => path).join() === '$.reasoning.effort',
    );
    assert.deepEqual(provider.models(), []);
  });





  describe('Groups without an address', () => {
    const ANTHROPIC_CHAT = 'openai-chat-fixture-anthropic-manual-budget';
    const MEMBER_ONLY = memberOnlyGroupId(ANTHROPIC_CHAT);
    const fallback = { modelGroupId: 'test-fallback', publicModelId: 'test/fallback', models: ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-manual-budget'], fallbackEligibleFailureClasses: ['rate-limited', 'provider-unavailable'] } as const;
    const target = address('openai.chat-completions', 'test/fallback');
    // Manual-budget's Chat address is re-pointed to thinking-budget, or released; the ModelGroup keeps manual-budget.
    const displaced = (repoint: boolean): TenantEdit => (tenant) => {
      const anthropic = tenant.deploymentGroups.find((group) => group.groupId === ANTHROPIC_CHAT)!;
      const gemini = tenant.deploymentGroups.find((group) => group.groupId === 'openai-chat-fixture-google-thinking-budget')!;
      const retargeted = retargetGroupReferences(tenant, new Map([[ANTHROPIC_CHAT, MEMBER_ONLY]]));
      return {
        ...retargeted,
        deploymentGroups: [
          ...retargeted.deploymentGroups.flatMap((group) => (group.groupId !== ANTHROPIC_CHAT ? [group] : repoint ? [{ ...gemini, groupId: ANTHROPIC_CHAT, publicModelId: anthropic.publicModelId }] : [])),
          memberOnlyGroup(anthropic),
        ],
      };
    };

    it('is never resolved by address, listed or discovered, but inventoried as such', () => {
      const compiled = engine(modelGroupPlan([fallback], displaced(false)), harness().fetchImpl);
      assert.throws(() => compiled.resolve(address('openai.chat-completions', 'fixture/fixture-anthropic-manual-budget')), (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound');
      const row = compiled.all().find((group) => group.groupId === MEMBER_ONLY);
      assert.deepEqual([row?.addressable, row?.listed, row?.available], [false, false, true]);
      assert.ok(compiled.all().filter((group) => group.groupId !== MEMBER_ONLY).every((group) => group.addressable));
      assert.equal(compiled.listed().some((group) => group.group.groupId === MEMBER_ONLY), false);
    });

    it('serves as a ModelGroup member after its address is re-pointed', async () => {
      const plan = modelGroupPlan([fallback], displaced(true));
      const provider = harness({ 'fixture-openai-chat-none-tools': () => status(429, { error: { message: 'slow down', type: 'rate_limit_error' } }) });
      const compiled = engine(plan, provider.fetchImpl);
      let receipt: CompiledServingReceipt | undefined;
      await compiled.respond(target, chat({}, 'test/fallback'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools', 'fixture-anthropic-manual-budget'], 'the member still reaches manual-budget');
      assert.deepEqual([receipt?.root.groupId, catalogueReceipt(receipt).serving.groupId, receipt?.root.publicModelId], [MEMBER_ONLY, MEMBER_ONLY, 'test/fallback']);

      await compiled.respond(address('openai.chat-completions', 'fixture/fixture-anthropic-manual-budget'), chat({}, 'fixture/fixture-anthropic-manual-budget'), context());
      assert.equal(provider.models().at(-1), 'fixture-google-thinking-budget', 'the address serves its new target');
    });

    it('serves as a fallback rule target', async () => {
      const RESERVE = 'openai-fixture-openai-chat-none-tools-chat-reserve';
      const withReserve: TenantEdit = (tenant) => {
        const noneTools = tenant.deploymentGroups.find((group) => group.groupId === 'openai-fixture-openai-chat-none-tools-chat')!;
        return {
          ...tenant,
          deploymentGroups: [
            ...tenant.deploymentGroups.map((group) => (group.groupId !== noneTools.groupId ? group : {
              ...group,
              routing: { ...group.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [RESERVE] }] },
            })),
            { ...noneTools, groupId: RESERVE, addressable: false as const, discovery: { listed: false } },
          ],
        };
      };
      const provider = harness({ 'fixture-openai-chat-none-tools': (call, index) => (index === 0 ? status(503, OVERLOADED) : success(call)) });
      const compiled = engine(modelGroupPlan([], withReserve), provider.fetchImpl);
      let receipt: CompiledServingReceipt | undefined;
      const noneTools = address('openai.chat-completions', 'fixture/fixture-openai-chat-none-tools');
      assert.equal((compiled.resolve(noneTools) as { group: { groupId: string } }).group.groupId, 'openai-fixture-openai-chat-none-tools-chat', 'the reserve shares the address but never takes it');
      await compiled.respond(noneTools, chat({}, 'fixture/fixture-openai-chat-none-tools'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.deepEqual([receipt?.root.groupId, catalogueReceipt(receipt).serving.groupId], ['openai-fixture-openai-chat-none-tools-chat', RESERVE]);
    });
  });
});

describe('operator strategy trust and execution', () => {
  const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native', 'fixture/fixture-openai-chat-only'];
  const publicModelId = 'test/operator';
  const target = address('openai.chat-completions', publicModelId);
  const failure = () => Response.json({ error: { type: 'server_error', message: 'overloaded' } }, { status: 503 });
  function tree(): StrategyTree {
    return {
      language: 'strategy-tree.v1',
      strategy: { pipeline: [
        { filter: { and: [{ intelligence: { '>=': 50 } }, { price: { '<=': 3 } }] } },
        { sort: [{ price: 'asc' }] },
      ] },
      facts: { intelligence: { metric: 'aa-intelligence-index.v5' }, price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } },
      maximumNativeAttempts: 16, fallbackEligibleFailureClasses: [...ALL_CLASSES],
    };
  }
  function plan(program = tree()) {
    return modelGroupPlan([{ modelGroupId: 'test-operator', publicModelId, models, operatorStrategy: program,
      rankingVariants: Object.fromEntries(models.map((model) => [model, 'high'])) }]);
  }
  interface Fact { price?: number | undefined; intelligence?: number | undefined; estimated?: boolean; fail?: boolean }
  function facts(compiled: CompiledProviderConfiguration, values: readonly Fact[]): TrustedModelMetadata {
    const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    const byEndpoint = new Map(compiled.deploymentGroups.flatMap((group) => group.deploymentIds.map((id) => [deployments.get(id)!.endpointId, values[models.map(testModelId).indexOf(group.canonicalModelId)]] as const)));
    return metadata((endpointId) => {
      const value = byEndpoint.get(endpointId)?.price;
      return value === undefined ? undefined : { input: value, output: value };
    }, (modelId, variantId) => {
      const value = values[models.map(testModelId).indexOf(modelId)];
      return variantId !== 'high' || value?.intelligence === undefined ? undefined : { value: value.intelligence, estimated: value.estimated ?? false };
    });
  }
  async function run(compiled: CompiledGroupEngine, streamed: boolean, extra: Record<string, unknown> = {}): Promise<unknown> {
    if (streamed) {
      const events = [];
      for await (const event of compiled.stream(target, chat({ stream: true }, publicModelId), context(extra))) events.push(event);
      return events;
    }
    return compiled.respond(target, chat({}, publicModelId), context(extra));
  }
  function inventory(compiled: CompiledGroupEngine) {
    return compiled.modelGroups().find((group) => group.publicModelId === publicModelId && group.clientDialectId === target.clientDialectId)!;
  }
  it('round-trips an operator definition and reference without changing the reviewed registry', () => {
    const compiled = plan();
    assert.deepEqual(validateCompiledProviderConfiguration(compiled), compiled);
    const group = compiled.modelGroups!.find((entry) => entry.modelGroupId === 'test-operator')!;
    assert.equal(group.strategySource, 'operator');
    assert.deepEqual(group.modelGroupStrategy, compileOperatorModelGroupStrategy('test-operator-strategy', tree()));
    assert.equal(group.modelGroupStrategy.language, 'strategy-tree.v1');
    assert.equal(compiled.revisionInputs.modelGroupStrategyRegistryDigest,
      (testArtifact('model-group-strategy-registry.v1.json') as {contentDigest: string}).contentDigest);
  });

  it('rejects reviewed tree and ceiling changes under installed ids and versions', () => {
    const original = modelGroupPlan([{ modelGroupId: 'reviewed-ordered', publicModelId: 'test/reviewed-ordered', ranking: 'ordered', models: models.slice(0, 2) }]);
    const mutations: Array<[string, (strategy: Extract<CompiledProviderConfiguration['modelGroupStrategies'], readonly unknown[]>[number]) => void]> = [
      ['tree', (strategy) => { assert.ok(strategy.language === 'strategy-tree.v1'); strategy.strategy = { pipeline: [{ filter: { provider: { in: ['openai'] } } }] }; }],
      ['ceiling', (strategy) => { strategy.maximumNativeAttempts = 15; }],
      ['carried digest', (strategy) => { strategy.strategyDigest = `sha256:${'0'.repeat(64)}`; }],
    ];
    for (const [name, mutate] of mutations) {
      const forged = structuredClone(original);
      const group = forged.modelGroups![0]!;
      assert.equal(group.modelGroupStrategy.modelGroupStrategyId, 'model-group.ordered.v1');
      assert.equal(group.modelGroupStrategy.modelGroupStrategyVersion, '2.0.0');
      mutate(group.modelGroupStrategy);
      const provider = harness();
      assert.throws(() => engine(forged, provider.fetchImpl, { validate: (input) => input as CompiledProviderConfiguration }), /does not match its trusted ModelGroup strategy/, name);
      assert.deepEqual(provider.models(), []);
    }
  });

  it('sorts qualifying members out of authored price order before dispatch', async () => {
    const compiledPlan = plan();
    for (const streamed of [false, true]) {
      const provider = harness({ [wireModel(models[2]!)]: failure, [wireModel(models[1]!)]: failure });
      const compiled = engine(compiledPlan, provider.fetchImpl, { modelMetadata: facts(compiledPlan, [
        { price: 3, intelligence: 70 }, { price: 2, intelligence: 70 }, { price: 1, intelligence: 70 },
      ]) });
      await run(compiled, streamed);
      assert.deepEqual(provider.models(), [models[2]!, models[1]!, models[0]!].map(wireModel));
    }
  });

  it('refuses a receipt pin whose member is excluded by newly installed metadata', async () => {
    const compiledPlan = plan();
    let receipt: CompiledServingReceipt | undefined;
    const provider = harness();
    const original = engine(compiledPlan, provider.fetchImpl, { modelMetadata: facts(compiledPlan, models.map(() => ({ price: 1, intelligence: 70 }))) });
    await run(original, false, { onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } });
    assert.ok(receipt);
    const changedProvider = harness();
    const changed = engine(compiledPlan, changedProvider.fetchImpl, { modelMetadata: facts(compiledPlan, [{ price: 1, intelligence: 10 }, { price: 1, intelligence: 70 }, { price: 1, intelligence: 70 }]) });
    for (const streamed of [false, true]) await assert.rejects(() => run(changed, streamed, { requiredServingReceipt: receipt }));
    assert.deepEqual(changedProvider.models(), []);
  });

  it('filters before the real buffered and streamed fallback walks, with canonical explanation identity', async () => {
    const compiledPlan = plan();
    for (const restored of [false, true]) for (const streamed of [false, true]) {
      const provider = harness({ 'fixture-openai-responses-native': failure });
      const compiled = engine(compiledPlan, provider.fetchImpl, { restored, modelMetadata: facts(compiledPlan, [
        { price: 0.1, intelligence: 20 }, { price: 1, intelligence: 60 }, { price: 2, intelligence: 70 },
      ]) });
      const view = inventory(compiled);
      assert.equal(view.available, true);
      assert.equal(view.strategySource, 'operator');
      assert.deepEqual(view.strategyExclusions?.map((entry) => [entry.modelId, entry.reason]), [[testModelId(models[0]!), 'filter']]);
      assert.deepEqual(view.strategyExplanation?.strategy, { source: 'operator', id: 'test-operator-strategy', digest: view.modelGroupStrategyVersion });
      assert.equal(view.strategyExplanation?.members[0]?.model, testModelId(models[0]!));
      await run(compiled, streamed);
      assert.deepEqual(provider.models(), [models[1]!, models[2]!].map(wireModel));
    }
  });

  it('marks static exclusions unavailable at load, including withdrawn metrics and estimated scores', async () => {
    const compiledPlan = plan();
    const variants = [
      facts(compiledPlan, models.map(() => ({ price: 1, intelligence: 10 }))),
      facts(compiledPlan, models.map(() => ({ price: 1, intelligence: 70, estimated: true }))),
      { ...facts(compiledPlan, models.map(() => ({ price: 1, intelligence: 70 }))), publishedMetrics: [] },
    ];
    for (const restored of [false, true]) for (const [index, modelMetadata] of variants.entries()) {
      const provider = harness();
      const compiled = engine(compiledPlan, provider.fetchImpl, { modelMetadata, restored });
      const view = inventory(compiled);
      assert.equal(view.available, false);
      assert.equal(view.unavailableReason, 'no-qualifying-member');
      assert.equal(view.strategyExclusions?.length, 3);
      assert.ok(view.strategyExclusions?.every((entry) => entry.reason === (index === 0 ? 'filter' : 'missing-fact')));
      if (index === 2) {
        const errors = view.strategyErrors;
        assert.ok(errors, 'withdrawn metrics retain their public strategy diagnostic');
        assert.equal(errors[0]?.code, 'unknown-metric');
        assert.equal(Object.isFrozen(errors), true);
        assert.ok(errors.every((error) => Object.isFrozen(error)));
        assert.equal(Reflect.set(errors, 'length', 0), false);
        assert.equal(Reflect.set(errors[0], 'message', 'changed'), false);
      }
      for (const streamed of [false, true]) await assert.rejects(() => run(compiled, streamed), /no qualifying member/);
      assert.deepEqual(provider.models(), []);
      await compiled.respond(address('openai.chat-completions', models[0]!), chat({}, models[0]!), context());
      assert.deepEqual(provider.models(), [models[0]!].map(wireModel), 'unavailability stays local to the ModelGroup');
    }
  });

  it('keeps an all-missing counterexample unavailable without any dispatch', async () => {
    const compiledPlan = plan();
    const provider = harness();
    const compiled = engine(compiledPlan, provider.fetchImpl, { modelMetadata: facts(compiledPlan, [{}, {}, {}]) });
    for (const streamed of [false, true]) await assert.rejects(() => run(compiled, streamed));
    assert.equal(inventory(compiled).unavailableReason, 'no-qualifying-member');
    assert.ok(inventory(compiled).strategyExclusions?.every((entry) => entry.reason === 'missing-fact'));
    assert.deepEqual(provider.models(), []);
  });

  it('receipts record only the actual qualifying walk, position and static keys, with no public result leakage', async () => {
    const compiledPlan = plan();
    for (const streamed of [false, true]) {
      const provider = harness({ 'fixture-openai-responses-native': failure });
      const compiled = engine(compiledPlan, provider.fetchImpl, { modelMetadata: facts(compiledPlan, [
        { price: 0.1, intelligence: 20 }, { price: 1, intelligence: 60 }, { price: 2, intelligence: 70 },
      ]) });
      const receipts: CompiledServingReceipt[] = [];
      const result = await run(compiled, streamed, { onServingReceipt: (value: CompiledServingReceipt) => { receipts.push(value); } });
      assert.equal(receipts.length, 1, 'failed candidates never publish a serving receipt');
      const receipt = receipts[0];
      const selection = catalogueReceipt(receipt).serving.selection!;
      assert.deepEqual(selection, { strategy: { source: 'operator', id: 'test-operator-strategy', digest: inventory(compiled).modelGroupStrategyVersion },
        position: 2, keys: { price: 2 }, attempts: [{ model: testModelId(models[1]!), result: 'failed:provider-unavailable' }, { model: testModelId(models[2]!), result: 'served' }] });
      assert.deepEqual(provider.models(), [models[1]!, models[2]!].map(wireModel));
      assert.ok(Object.isFrozen(selection) && Object.isFrozen(selection.keys) && Object.isFrozen(selection.attempts) && selection.attempts.every(Object.isFrozen));
      assert.doesNotMatch(JSON.stringify(result), /"selection"|test-operator-strategy|"failed:provider-unavailable"/);
    }
  });

  it('rejects an operator id that collides with a registered id outside the reserved prefix', () => {
    const original = plan();
    const registry = REGISTRIES.modelGroupStrategies;
    const strategyRegistry = { ...registry, strategies: [...registry.strategies, { ...STRATEGY_REGISTRY.strategies[0]!, id: 'test-operator-strategy' }] };
    assert.equal('test-operator-strategy'.startsWith('model-group.'), false);
    const provider = harness();
    assert.throws(() => engine(original, provider.fetchImpl, { strategyRegistry }), /operator strategy id uses the reviewed namespace/);
    assert.deepEqual(provider.models(), []);
  });

  it('rejects a stale strategy digest after repeated validation cache hits', () => {
    const original = plan();
    assert.strictEqual(reviewedValidator.validate(original), original);
    const provider = harness();
    const compiled = engine(original, provider.fetchImpl);
    compiled.replace(original);
    const retained = compiled.resolve(target);
    assert.strictEqual(reviewedValidator.validate(original), original);
    const forged = structuredClone(original);
    const strategy = forged.modelGroupStrategies!.find((entry) => entry.modelGroupStrategyId === 'test-operator-strategy')!;
    strategy.strategyDigest = `sha256:${'0'.repeat(64)}`;
    for (const group of forged.modelGroups!) {
      if (group.modelGroupStrategy.modelGroupStrategyId === strategy.modelGroupStrategyId) group.modelGroupStrategy = strategy;
    }
    const { revision: _revision, contentDigest: _digest, ...body } = forged;
    const sealed = sealArtifact('compiled-provider-configuration.v1', body);
    assert.throws(() => compiled.replace(sealed), (error: unknown) => error instanceof CompiledGroupError
      && error.cause instanceof Error && /inconsistent strategy tree/u.test(error.cause.message));
    assert.strictEqual(compiled.resolve(target), retained);
    assert.deepEqual(provider.models(), []);
  });

  it('revalidates bounded tree syntax, digest, source and ceilings even with an injected validator', () => {
    const original = plan();
    const mutations: Array<(group: Record<string, any>) => void> = [
      (group) => { group.strategySource = 'reviewed'; },
      (group) => { group.modelGroupStrategy.modelGroupStrategyId = 'model-group.reserved'; },
      (group) => { group.modelGroupStrategy.modelGroupStrategyId = STRATEGY_REGISTRY.strategies[0]!.id; },
      (group) => { group.strategySource = 'forged'; },
      (group) => { group.modelGroupStrategy.strategy.pipeline = [{ or: [] }]; },
      (group) => { group.modelGroupStrategy['x'.repeat(20_000)] = 1; },
      (group) => { group.modelGroupStrategy.modelGroupStrategyVersion = 'sha256:forged'; },
      (group) => { group.modelGroupStrategy.strategyDigest = `sha256:${'0'.repeat(64)}`; },
      (group) => { group.modelGroupStrategy.modelGroupStrategyVersion = group.modelGroupStrategy.strategyDigest = `sha256:${'0'.repeat(64)}`; },
      (group) => { group.modelGroupStrategy.maximumNativeAttempts = 17; },
      (group) => { group.maxRequestNativeAttempts = 17; },
      (group) => { group.modelGroupStrategy.fallbackEligibleFailureClasses = []; group.modelGroupStrategy = compileOperatorModelGroupStrategy('test-operator-strategy', compiledStrategyTree(group.modelGroupStrategy)); },
    ];
    for (const mutate of mutations) {
      const forged = structuredClone(original);
      mutate(forged.modelGroups!.find((group) => group.modelGroupId === 'test-operator')!);
      const provider = harness();
      assert.throws(() => engine(forged, provider.fetchImpl, { validate: (input) => input as CompiledProviderConfiguration }), CompiledGroupError);
      assert.deepEqual(provider.models(), []);
      const { revision: _revision, contentDigest: _digest, ...body } = forged;
      const tampered = body.modelGroups!.find((group) => group.modelGroupId === 'test-operator')!;
      const sealed = sealArtifact('compiled-provider-configuration.v1', {
        ...body, modelGroupStrategies: body.modelGroupStrategies!.map((strategy) => strategy.modelGroupStrategyId === 'test-operator-strategy' ? tampered.modelGroupStrategy : strategy),
      });
      // Reviewed identity is authenticated by the installed registry at engine load.
      if (tampered.strategySource === 'reviewed') assert.doesNotThrow(() => validateCompiledProviderConfiguration(sealed));
      else assert.throws(() => validateCompiledProviderConfiguration(sealed));
    }
  });

  it('never dispatches a statically excluded member through real buffered and streamed walks (property 4)', async (test) => {
    const seed = 3104;
    await test.annotate(`fast-check seed: ${seed}; numRuns: 25`);
    const value = fc.record({
      price: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined }),
      intelligence: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
      estimated: fc.boolean(), fail: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(fc.oneof({ weight: 1, arbitrary: fc.array(value, { minLength: 3, maxLength: 3 }) }, { weight: 4, arbitrary: fc.tuple(fc.record({ price: fc.integer({ min: 0, max: 3 }), intelligence: fc.integer({ min: 50, max: 100 }), estimated: fc.constant(false), fail: fc.boolean() }), fc.record({ price: fc.integer({ min: 0, max: 3 }), intelligence: fc.integer({ min: 50, max: 100 }), estimated: fc.constant(false), fail: fc.boolean() }), value) }), async (values) => {
      const compiledPlan = plan();
      const qualifying = models.filter((_model, index) => {
        const fact = values[index]!;
        return fact.price !== undefined && fact.price <= 3 && fact.intelligence !== undefined && fact.intelligence >= 50 && !fact.estimated;
      });
      const ranked = [...qualifying].sort((a, b) => values[models.indexOf(a)]!.price! - values[models.indexOf(b)]!.price!);
      const expected: string[] = [];
      for (const model of ranked) {
        expected.push(model);
        if (!values[models.indexOf(model)]!.fail) break;
      }
      for (const streamed of [false, true]) {
        const provider = harness(Object.fromEntries(models.filter((_model, index) => values[index]!.fail).map((model) => [wireModel(model), failure])));
        const compiled = engine(compiledPlan, provider.fetchImpl, { modelMetadata: facts(compiledPlan, values), health: createHealthTracker() });
        const rejects = expected.length === 0 || expected.every((model) => values[models.indexOf(model)]!.fail);
        if (rejects) await assert.rejects(() => run(compiled, streamed)); else await run(compiled, streamed);
        assert.deepEqual(provider.models(), expected.map(wireModel));
        assert.ok(provider.models().every((model) => qualifying.map(wireModel).includes(model)));
        assert.equal(inventory(compiled).unavailableReason === 'no-qualifying-member', qualifying.length === 0);
      }
    }), { seed, numRuns: 25 });
  });
});


describe('receipt member positions beyond the native-attempt bound', () => {
  // One member more than the reviewed strategies' native-attempt ceiling.
  const CEILING = Math.max(...STRATEGY_REGISTRY.strategies.map((strategy) => strategy.maximumNativeAttempts));
  const WIDE = CEILING + 1;

  function widePlan(refuseStreaming: boolean) {
    const baseline = testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
    const { revision: _revision, contentDigest: _digest, ...tenant } = testArtifact('tenant.v1.json') as TenantConfiguration;
    const sourceIds = new Set(tenant.deploymentGroups.map((group) => group.groupId));
    const available = [...new Map(baseline.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions' && group.enabled && sourceIds.has(group.groupId))
      .map((group) => [group.canonicalModelId, group])).values()];
    if (available.length < WIDE) throw new Error(`the test catalogue has ${available.length} distinct Chat models; these tests need ${WIDE}, one more than the native-attempt ceiling of ${CEILING}`);
    const native = available.find((group) => group.canonicalModelId === testModelId('fixture/fixture-openai-responses-native'))!;
    const members = [...available.filter((group) => group !== native).slice(0, CEILING), native];
    assert.equal(members.length, WIDE);
    const refusing = new Set(members.slice(0, CEILING).map((group) => group.groupId));
    const program: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: ['provider-unavailable'] };
    return compileProviderConfiguration({
      catalogue: testArtifact('catalogue.v1.json') as never,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant,
        deploymentGroups: tenant.deploymentGroups.map((group) => refuseStreaming && refusing.has(group.groupId) ? { ...group, behaviorSelections: group.behaviorSelections.filter((behavior) => !behavior.behaviorContractId.includes('.streaming.')) } : group),
        modelGroupStrategies: { wide: program },
        modelGroups: [{ modelGroupId: 'test-wide', publicModelId: 'test/wide', enabled: true, discovery: { listed: true }, strategyRef: { operator: 'wide' }, maxRequestNativeAttempts: 1,
          fallbackEligibleFailureClasses: ['provider-unavailable'], models: members.map((group) => ({ modelId: group.canonicalModelId, deploymentGroups: [{ clientDialectId: group.clientDialectId, groupId: group.groupId }] })) }],
      }),
      adapterRegistry: testArtifact('adapter-registry.v1.json'), behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'),
      projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'), routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'),
      modelGroupStrategyRegistry: testArtifact('model-group-strategy-registry.v1.json'), modelMetadata: testArtifact('model-metadata.v1.json'),
    });
  }

  it('serves the member one past the native-attempt ceiling, parses and replays its receipt, and refuses a position beyond the compiled member count', async () => {
    const plan = widePlan(true);
    assert.deepEqual(validateCompiledProviderConfiguration(plan), plan);
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl);
    const target = address('openai.chat-completions', 'test/wide');
    let receipt: CompiledServingReceipt | undefined;
    const run = async (requiredServingReceipt?: CompiledServingReceipt) => {
      for await (const _event of compiled.stream(target, chat({ stream: true }, 'test/wide'), context({
        ...(requiredServingReceipt === undefined ? {} : { requiredServingReceipt }), onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; },
      }))) { /* drain */ }
    };
    await run();
    const first = receipt!;
    const selection = catalogueReceipt(first).serving.selection!;
    assert.equal(selection.position, WIDE);
    assert.equal(parseServingSelection(selection).position, WIDE);
    assert.equal(selection.attempts.length, 1);
    assert.deepEqual(provider.models(), ['fixture-openai-responses-native']);
    await run(first);
    assert.deepEqual(provider.models(), ['fixture-openai-responses-native', 'fixture-openai-responses-native']);
    const ordinary = catalogueReceipt(first);
    const forged = { ...ordinary, serving: { ...ordinary.serving, selection: { ...selection, position: WIDE + 1 } } };
    await assert.rejects(() => run(forged), /selection position is outside the ModelGroup/);
    assert.equal(provider.calls.length, 2);
  });
});

function withoutInputMembers(original: CompiledProviderConfiguration, models: readonly string[], modality: 'image' | 'file') {
  models = models.map(testModelId);
  const capabilityId = `input.${modality}`;
  const contracts = new Set([`behavior.chat.${modality}-input.v1`, `behavior.responses.${modality}-input.v1`]);
  const { revision: _revision, contentDigest: _digest, ...body } = original;
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    deployments: original.deployments.map((deployment) => !models.includes(deployment.modelId) ? deployment : {
      ...deployment, operations: deployment.operations.map((operation) => ({
        ...operation, effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => !contracts.has(binding.behaviorContractId)),
      })),
    }),
    deploymentGroups: original.deploymentGroups.map((group) => !models.includes(group.canonicalModelId) ? group : {
      ...group, capabilities: group.capabilities.filter((capability) => capability !== capabilityId),
      operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => !contracts.has(binding.behaviorContractId)) }],
    }),
    modelGroups: original.modelGroups?.map((group) => ({ ...group, clientDialects: group.clientDialects.map((dialect) => ({
      ...dialect, capabilities: dialect.capabilities.filter((capability) => capability !== capabilityId),
    })) })),
  }));
}

describe('whole-member file admission before ModelGroup availability', () => {
  const models = ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools'];
  const pdf = { type: 'input_file' as const, filename: 'report.pdf', source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' } };
  const request: CanonicalResponseRequest = { model: 'test/file-admission', input: [{ type: 'message', role: 'user', content: [pdf] }] };
  const target = address('openai.chat-completions', request.model);
  const plan = (incapable: readonly string[]) => withoutInputMembers(modelGroupPlan([{ modelGroupId: 'test-file-admission', publicModelId: request.model, models, ranking: 'ordered' }]), incapable, 'file');


  it('refuses a document before readiness when no candidate takes files', async () => {
    const provider = harness();
    const health = createHealthTracker();
    const compiled = engine(plan(models), provider.fetchImpl, { health, isReady: () => { assert.fail('file refusal must precede readiness'); } });
    try {
      for (const mode of ['buffered', 'stream', 'count']) await assert.rejects(async () => {
        if (mode === 'buffered') await compiled.respond(target, request, context());
        else if (mode === 'count') await compiled.countTokens(target, request, context());
        else for await (const _event of compiled.stream(target, request, context())) { /* drain */ }
      }, (error: unknown) => error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported');
      assert.deepEqual(provider.models(), []);
    } finally { health.close(); }
  });
});

describe('whole-member image admission before ModelGroup availability', () => {
  function textOnlyMembers(original: CompiledProviderConfiguration, models: readonly string[]) {
    return withoutInputMembers(original, models, 'image');
  }

  it('preserves aggregated raw refusal paths across ModelGroup buffered, streamed and count admission', async () => {
    const source = textOnlyMembers(modelGroupPlan([{ modelGroupId: 'test-raw-refusal', publicModelId: 'test/raw-refusal', models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-anthropic-adaptive'], ranking: 'ordered' }]), ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-anthropic-adaptive']);
    const provider = harness();
    const health = createHealthTracker();
    const compiled = engine(source, provider.fetchImpl, { health, isReady: () => { assert.fail('raw refusal must precede readiness'); } });
    const system = [{ type: 'image', source: { type: 'url', url: 'https://offline.invalid/image.png' } }];
    const request: CanonicalResponseRequest = { model: 'test/raw-refusal', input: 'hello', extensions: { 'anthropic.messages': { system } }, providerOptions: { other: { anthropic: { system } } } };
    const target = address('anthropic.messages', request.model);
    try {
      for (const mode of ['buffered', 'stream', 'count']) await assert.rejects(async () => {
        if (mode === 'buffered') await compiled.respond(target, request, context());
        else if (mode === 'count') await compiled.countTokens(target, request, context());
        else for await (const _event of compiled.stream(target, request, context())) { /* drain */ }
      }, (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        assert.equal(error.phase, 'request');
        assert.deepEqual(error.issues.map((issue) => issue.path), ['$.extensions["anthropic.messages"]["system"]', '$.providerOptions.other["anthropic"]["system"]']);
        return true;
      });
      assert.deepEqual(provider.models(), []);
    } finally { health.close(); }
  });

  for (const streamed of [false, true]) it(`allows a genuinely capable alternative after a raw candidate refusal (${streamed ? 'streamed' : 'buffered'})`, async () => {
    const source = textOnlyMembers(modelGroupPlan([{ modelGroupId: 'test-raw-alternative', publicModelId: 'test/raw-alternative', models: ['fixture/fixture-anthropic-manual-budget', 'fixture/fixture-openai-chat-none-tools'], ranking: 'ordered' }]), ['fixture/fixture-anthropic-manual-budget']);
    const provider = harness();
    const health = createHealthTracker();
    const incapableIds = new Set(source.deployments.filter((deployment) => deployment.modelId === testModelId('fixture/fixture-anthropic-manual-budget')).map((deployment) => deployment.deploymentId));
    const compiled = engine(source, provider.fetchImpl, { health, isReady: (id) => {
      assert.ok(!incapableIds.has(id), 'raw-refused candidate must not consult readiness');
      return true;
    } });
    const request: CanonicalResponseRequest = { model: 'test/raw-alternative', input: 'hello', extensions: { 'anthropic.messages': { system: [{ type: 'image', source: { type: 'url', url: 'https://offline.invalid/image.png' } }] } } };
    const target = address('openai.chat-completions', request.model);
    try {
      if (streamed) for await (const _event of compiled.stream(target, request, context())) { /* drain */ }
      else await compiled.respond(target, request, context());
      assert.deepEqual(provider.models(), ['fixture-openai-chat-none-tools']);
    } finally { health.close(); }
  });

  const authority = imageFixtureAuthority();
  const projections = testCatalogueRegistries({ registries: { ...AUTHORITY.registries, projectionContract: authority.projectionContractRegistry } }).projections;
  const models = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'];
  const publicModelId = 'test/image-admission';
  const target = address('openai.chat-completions', publicModelId);
  const request = chat({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image.png' } }] }] }, publicModelId);

  function plan(allIncapable = false) {
    const original = compiledModelGroupPlan([{ modelGroupId: 'test-image-admission', publicModelId, models, ranking: 'ordered' }], (tenant) => tenant, STRATEGY_REGISTRY, authority);
    const capable = original.deployments.find((deployment) => deployment.modelId === testModelId(models[1]!))!;
    const peer = { ...capable, deploymentId: `${capable.deploymentId}-text-only`, operations: capable.operations.map((operation) => ({ ...operation,
      effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => !['behavior.chat.image-input.v1', 'behavior.responses.image-input.v1'].includes(binding.behaviorContractId)),
    })) };
    const { revision: _revision, contentDigest: _digest, ...body } = original;
    return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
      ...body, deployments: [...original.deployments.map((deployment) => ({ ...deployment,
        operations: deployment.operations.map((operation) => ({ ...operation,
          effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => !allIncapable && deployment.modelId === testModelId(models[1]!)
            || !['behavior.chat.image-input.v1', 'behavior.responses.image-input.v1'].includes(binding.behaviorContractId)),
        })),
      })), peer],
      deploymentGroups: original.deploymentGroups.map((group) => !allIncapable && group.canonicalModelId === testModelId(models[1]!) ? { ...group,
        deploymentIds: group.deploymentIds.includes(capable.deploymentId) ? [peer.deploymentId, ...group.deploymentIds] : group.deploymentIds,
      } : { ...group,
        capabilities: group.capabilities.filter((capability) => capability !== 'input.image'),
        operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => !['behavior.chat.image-input.v1', 'behavior.responses.image-input.v1'].includes(binding.behaviorContractId)) }],
      }),
      modelGroups: original.modelGroups?.map((group) => ({ ...group, clientDialects: group.clientDialects.map((dialect) => ({ ...dialect, capabilities: dialect.capabilities.filter((capability) => capability !== 'input.image') })) })),
    }));
  }

  for (const streamed of [false, true]) for (const state of ['ready', 'unready', 'all-incapable', 'only-incapable-keyed'] as const) {
    it(`reports incapable candidates independently of ${state} capability availability (${streamed ? 'streamed' : 'buffered'})`, async () => {
      const source = plan(state === 'all-incapable');
      const provider = harness();
      const capableIds = new Set(source.deployments.filter((deployment) => state !== 'all-incapable' && deployment.modelId === testModelId(models[1]!) && !deployment.deploymentId.endsWith('-text-only')).map((deployment) => deployment.deploymentId));
      const base = createHealthTracker();
      const health: HealthTracker = {
        ...base,
        snapshot: () => {
          assert.notEqual(state, 'all-incapable', 'all-incapable admission must not access health');
          return { get: (key) => {
            assert.ok(capableIds.has((JSON.parse(key) as string[])[1]!), 'incapable member health must not be read');
            return { cooledDown: false };
          } };
        },
      };
      const compiled = engine(source, provider.fetchImpl, { health, projections, isReady: (id) => {
        // Once no capable member is ready, an incapable member's readiness
        // decides whether its refusal or the missing keys answer.
        assert.ok(capableIds.has(id) || state === 'unready' || state === 'only-incapable-keyed', 'incapable member readiness must not be read');
        return state === 'only-incapable-keyed' ? !capableIds.has(id) : state !== 'unready';
      } });
      let outcomes: readonly CompiledModelGroupAdmission[] = [];
      const run = async () => {
        const options = context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } });
        if (streamed) for await (const _event of compiled.stream(target, request, options)) { /* consume */ }
        else await compiled.respond(target, request, options);
      };
      if (state === 'ready') await run();
      else if (state === 'all-incapable' || state === 'only-incapable-keyed') await assert.rejects(run, (error: unknown) => error instanceof Error && 'kind' in error && error.kind === 'CapabilityUnsupported');
      else await assert.rejects(run, (error: unknown) => error instanceof CompiledModelUnavailableError);
      assert.deepEqual(outcomes.map((entry) => [entry.modelId, entry.admitted]), [[testModelId(models[0]!), false], [testModelId(models[1]!), state !== 'all-incapable']]);
      assert.deepEqual(provider.models(), state === 'ready' ? [wireModel(models[1]!)] : []);
      base.close();
    });
  }
});

describe('ModelGroup document readers', () => {
  // The candidate with no file authority ranks first, so the reader serving
  // shows whole-member admission rather than the ranking.
  const models = ['fixture/fixture-xai-chat', 'fixture/fixture-openai-chat-none-tools'];
  const publicModelId = 'test/document-readers';
  const target = address('openai.chat-completions', publicModelId);
  const pdf = { type: 'input_file' as const, filename: 'report.pdf', source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' } };
  const request: CanonicalResponseRequest = { model: publicModelId, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read it.' }, pdf] }] };
  const plan = () => modelGroupPlan([{ modelGroupId: 'test-document-readers', publicModelId, models, dialects: ['openai.chat-completions'] }]);
  const xai: Responder = (call) => call.body.stream === true
    ? new Response(openAiContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    : Response.json(openAiContractFixtures.base.basicNativeResponse);

  it('sends a document to the candidate that reads it', async () => {
    const provider = harness({ [wireModel(models[0]!)]: xai });
    const compiled = engine(plan(), provider.fetchImpl);
    await compiled.respond(target, request, context());
    for await (const _event of compiled.stream(target, request, context())) { /* drain */ }
    assert.deepEqual(provider.models(), [models[1]!, models[1]!].map(wireModel));
    // Without a document the ranking stands.
    await compiled.respond(target, { ...request, input: 'Hi' }, context());
    assert.equal(provider.models().at(-1), wireModel(models[0]!));
  });

  it('fetches a document URL for the native reader, within the composed document limits', async () => {
    const provider = harness({ [wireModel(models[0]!)]: xai });
    let fetches = 0;
    const documentFetch: typeof fetch = async () => { fetches += 1; return new Response('%PDF-1.7'); };
    const limits = { maxDocuments: 1 };
    const compiled = engine(plan(), provider.fetchImpl, { documentFetch, documentLimits: limits });
    // The engine keeps the limits it was composed with.
    limits.maxDocuments = 5;
    const paper = { type: 'input_file' as const, filename: 'paper.pdf', source: { type: 'url' as const, url: 'https://files.test/paper.pdf' } };
    const papers = (count: number): CanonicalResponseRequest => ({ model: publicModelId, input: [{ type: 'message', role: 'user', content: Array.from({ length: count }, () => paper) }] });
    await assert.rejects(() => compiled.respond(target, papers(2), context()), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError);
      assert.deepEqual([error.data.reason, error.data.requestLimit], ['too-large', { unit: 'documents', maximum: 1 }]);
      return true;
    });
    assert.equal(fetches, 0);
    assert.deepEqual(provider.models(), []);
    const tight = engine(plan(), provider.fetchImpl, { documentFetch, documentLimits: { maxTotalDocumentBytes: 4 } });
    await assert.rejects(() => tight.respond(target, papers(1), context()), (error: unknown) => {
      assert.ok(error instanceof DocumentInputError);
      assert.deepEqual([error.data.reason, error.data.requestLimit], ['too-large', { unit: 'bytes', maximum: 4 }]);
      return true;
    });
    assert.deepEqual(provider.models(), []);
    fetches = 0;
    await compiled.respond(target, papers(1), context());
    assert.equal(fetches, 1);
    assert.deepEqual(provider.models(), [models[1]!].map(wireModel));
    const messages = provider.calls[0]!.body.messages as readonly { readonly role: string; readonly content: unknown }[];
    assert.deepEqual(messages.at(-1)?.content, [{ type: 'file', file: { filename: 'paper.pdf', file_data: `data:application/pdf;base64,${btoa('%PDF-1.7')}` } }]);
  });

  it('keeps a document URL that cannot be fetched off the reader: no attempt, no health signal, and counting fetches nothing', async () => {
    const provider = harness({ [wireModel(models[0]!)]: xai });
    const health = createHealthTracker();
    try {
      let fetches = 0;
      const compiled = engine(plan(), provider.fetchImpl, { health, documentFetch: async () => { fetches += 1; return new Response('gone', { status: 404 }); } });
      const paper = { type: 'input_file' as const, filename: 'paper.pdf', source: { type: 'url' as const, url: 'https://files.test/missing.pdf' } };
      const missing: CanonicalResponseRequest = { model: publicModelId, input: [{ type: 'message', role: 'user', content: [paper] }] };
      for (const mode of ['buffered', 'stream']) {
        await assert.rejects(async () => {
          if (mode === 'buffered') await compiled.respond(target, missing, context());
          else for await (const _event of compiled.stream(target, missing, context())) { /* drain */ }
        }, (error: unknown) => {
          assert.ok(error instanceof DocumentInputError);
          assert.deepEqual([error.data.subkind, error.data.reason, error.data.path, error.data.statusCode], ['InvalidDocument', 'unreachable', '$.input[0].content[0]', 404]);
          return true;
        });
      }
      assert.equal(fetches, 2);
      assert.deepEqual(provider.models(), [], 'no candidate was called');
      await compiled.countTokens(target, missing, context());
      assert.equal(fetches, 2, 'counting fetches nothing');
    } finally { health.close(); }
  });

  it('does not move on to another reader when a document URL cannot be fetched', async () => {
    const provider = harness({});
    let fetches = 0;
    const readers = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-chat-only'];
    const twoReaders = modelGroupPlan([{ modelGroupId: 'test-two-readers', publicModelId: 'test/two-readers', models: readers, dialects: ['openai.chat-completions'] }]);
    const compiled = engine(twoReaders, provider.fetchImpl, { documentFetch: async () => { fetches += 1; return new Response('gone', { status: 404 }); } });
    const missing: CanonicalResponseRequest = { model: 'test/two-readers', input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'paper.pdf', source: { type: 'url', url: 'https://files.test/missing.pdf' } }] }] };
    for (let turn = 0; turn < 3; turn++) {
      await assert.rejects(() => compiled.respond(address('openai.chat-completions', 'test/two-readers'), missing, context()), (error: unknown) => error instanceof DocumentInputError && error.data.reason === 'unreachable');
    }
    assert.equal(fetches, 3, 'the second reader was not tried');
    assert.deepEqual(provider.models(), []);
  });

  it('names the ModelGroup the caller addressed when no candidate can read the document', async () => {
    const provider = harness({ [wireModel(models[0]!)]: xai });
    // The reader's file authority removed, so no candidate reads documents.
    const compiled = engine(withoutInputMembers(plan(), [models[1]!], 'file'), provider.fetchImpl);
    for (const mode of ['buffered', 'stream', 'count']) {
      await assert.rejects(async () => {
        if (mode === 'buffered') await compiled.respond(target, request, context());
        else if (mode === 'count') await compiled.countTokens(target, request, context());
        else for await (const _event of compiled.stream(target, request, context())) { /* drain */ }
      }, (error: unknown) => {
        assert.ok(error instanceof CompiledInputModalityRefusal);
        assert.equal(compiledInputModalityMessage(error), `${publicModelId} does not accept document input (application/pdf)`);
        return true;
      });
    }
    assert.deepEqual(provider.models(), []);
  });
});

describe('provider-confined ownership in a ModelGroup', () => {
  const first = 'fixture/fixture-openai-chat-none-tools', second = 'fixture/fixture-anthropic-twin';
  const spec = { modelGroupId: 'test-authority-probe', publicModelId: 'test/authority-probe', models: [first, second] };
  const pair = modelGroupPlan([spec]);
  const ids = new Set(pair.deploymentGroups.filter((group) => group.canonicalModelId === testModelId(first)).flatMap((group) => group.deploymentIds));
  const allowed = [...new Set(pair.deployments.filter((deployment) => ids.has(deployment.deploymentId)).map((deployment) => deployment.providerId))];
  const target = address('openai.responses', spec.publicModelId);
  const requests: readonly [string, CanonicalResponseRequest][] = [
    ['unknown-owner PDF', { model: spec.publicModelId, input: [{ type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'Summarize it.' },
      { type: 'input_file', source: { type: 'file_id', fileId: 'file-fixture', mediaType: 'application/pdf' } },
    ] }] }],
    ['caller-held reasoning and tool result', { model: spec.publicModelId, input: [
      { type: 'message', role: 'user', content: 'Weather?' },
      { type: 'reasoning', assistantMessageId: 'assistant', content: [], summary: [], encryptedContent: 'caller-owned-state' },
      { type: 'function_call', assistantMessageId: 'assistant', callId: 'caller', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', callId: 'caller', output: 'sunny' },
    ] }],
  ];
  for (const [name, request] of requests) for (const mode of ['only-first', 'trusted', 'member'] as const) it(`serves ${name} with only the authorized owner (${mode})`, async () => {
    const plan = mode === 'only-first' ? modelGroupPlan([{ ...spec, models: [first] }])
      : mode === 'member' ? modelGroupPlan([{ ...spec, memberProviders: { [second]: [] } }]) : pair;
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl);
    await compiled.respond(target, structuredClone(request), context(mode === 'trusted' ? { providerConfinement: [{ source: 'key', providers: allowed }] } : {}));
    assert.deepEqual(provider.models(), [wireModel(first)]);
  });
  for (const [name, request] of requests) it(`keeps unready owners within authority when admitting ${name}`, async () => {
    const provider = harness();
    const compiled = engine(pair, provider.fetchImpl, { isReady: (id) => ids.has(id) });
    await assert.rejects(() => compiled.respond(target, structuredClone(request), context()), (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.code === (name === 'unknown-owner PDF' ? 'router.file_reference.ambiguous_owner' : 'router.continuation.affinity_missing')));
    assert.deepEqual(provider.calls, []);
  });
});

describe('provider file references in a ModelGroup', () => {
  // Candidates are told apart by the provider and credential that serve them,
  // so each case states the accounts it reaches.
  const deploymentsOf = (plan: CompiledProviderConfiguration, model: string) => {
    const groupIds = new Set(DIALECTS.map((dialect) => memberGroup(model, dialect)));
    const ids = new Set(plan.deploymentGroups.filter((group) => groupIds.has(group.groupId)).flatMap((group) => group.deploymentIds));
    return plan.deployments.filter((deployment) => ids.has(deployment.deploymentId));
  };
  const accounts = (plan: CompiledProviderConfiguration, model: string) => [...new Set(deploymentsOf(plan, model).map((deployment) => `${deployment.providerId}/${deployment.credentialResolverRef.reference}`))];
  const MIXED = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-anthropic-twin', 'fixture/fixture-google-thinking-budget'];
  const SHARED = ['fixture/fixture-openai-chat-none-tools', 'fixture/fixture-openai-responses-native'];
  const mixed = () => modelGroupPlan([{ modelGroupId: 'test-files', publicModelId: 'test/files', models: MIXED }]);
  const shared = () => modelGroupPlan([{ modelGroupId: 'test-shared-files', publicModelId: 'test/shared-files', models: SHARED }]);
  const ask = (publicModelId: string, ...parts: readonly unknown[]): CanonicalResponseRequest => ({
    model: publicModelId, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize it.' }, ...parts] }],
  } as CanonicalResponseRequest);
  const pdf = (provider?: string) => ({ type: 'input_file', source: { type: 'file_id', fileId: 'file-fixture', mediaType: 'application/pdf', ...(provider === undefined ? {} : { provider }) } });
  const refusedFor = (reason: string, code: string) => (error: unknown) => error instanceof CompiledFidelityRefusal && error.publicReason === reason && error.issues[0]?.code === code;
  const unavailable = () => Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 });
  const ownerOf = (plan: CompiledProviderConfiguration, model: string) => deploymentsOf(plan, model)[0]!.providerId;

  it('reaches one account per candidate, on a different provider each, or one account for both', () => {
    const plan = mixed();
    assert.deepEqual(MIXED.map((model) => accounts(plan, model).length), [1, 1, 1]);
    assert.equal(new Set(MIXED.map((model) => ownerOf(plan, model))).size, 3);
    assert.deepEqual(accounts(shared(), SHARED[0]!), accounts(shared(), SHARED[1]!));
  });

  it('refuses a file ID of unknown owner that two candidates\' accounts could hold, before any provider call or count', async () => {
    const provider = harness();
    const compiled = engine(mixed(), provider.fetchImpl);
    const target = address('openai.responses', 'test/files');
    const refused = refusedFor('file-reference-ambiguous-owner', 'router.file_reference.ambiguous_owner');
    await assert.rejects(() => compiled.respond(target, ask('test/files', pdf()), context()), refused);
    await assert.rejects(async () => { for await (const _event of compiled.stream(target, { ...ask('test/files', pdf()), stream: true }, context())) { /* drain */ } }, refused);
    await assert.rejects(() => compiled.countTokens(target, ask('test/files', pdf()), context()), refused);
    assert.deepEqual(provider.models(), []);
  });

  it('refuses a reference no candidate\'s provider holds', async () => {
    const provider = harness();
    await assert.rejects(() => engine(mixed(), provider.fetchImpl).respond(address('openai.responses', 'test/files'), ask('test/files', pdf('fixture-elsewhere')), context()),
      refusedFor('file-reference-incompatible-route', 'router.file_reference.incompatible_route'));
    assert.deepEqual(provider.models(), []);
  });

  it('pins an owned reference to its provider\'s candidate, and never moves to another provider when that one fails', async () => {
    const plan = mixed();
    const owner = ownerOf(plan, MIXED[0]!);
    const served = harness();
    await engine(plan, served.fetchImpl).respond(address('openai.responses', 'test/files'), ask('test/files', pdf(owner)), context());
    assert.deepEqual(served.models(), [deploymentsOf(plan, MIXED[0]!).find((deployment) => deployment.operations.some((operation) => operation.providerDialectId === 'openai.responses'))!.upstreamModelId]);
    assert.deepEqual((served.calls[0]!.body['input'] as { content: unknown[] }[])[0]!.content[1], { type: 'input_file', file_id: 'file-fixture' });
    const failing = harness(Object.fromEntries(MIXED.flatMap((model) => deploymentsOf(plan, model).map((deployment) => [deployment.upstreamModelId, unavailable]))));
    await assert.rejects(() => engine(plan, failing.fetchImpl).respond(address('openai.responses', 'test/files'), ask('test/files', pdf(owner)), context()), lastProviderFailure(owner));
    assert.deepEqual(new Set(failing.calls.map((call) => new URL(call.url).origin)), new Set([new URL(served.calls[0]!.url).origin]), 'the failure surfaces; no other provider is tried');
  });


  it('refuses a reference a continuation\'s pinned candidate cannot read, before any provider call or count', async () => {
    const plan = mixed();
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl);
    const target = address('openai.responses', 'test/files');
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(target, ask('test/files'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
    assert.equal(catalogueReceipt(receipt).serving.groupId, memberGroup(MIXED[0]!, 'openai.responses'));
    const calls = provider.calls.length;
    const elsewhere = ask('test/files', pdf(ownerOf(plan, MIXED[1]!)));
    const conflict = refusedFor('file-reference-incompatible-route', 'router.file_reference.affinity_conflict');
    await assert.rejects(() => compiled.respond(target, elsewhere, context({ requiredServingReceipt: receipt })), conflict);
    await assert.rejects(() => compiled.countTokens(target, elsewhere, context({ requiredServingReceipt: receipt })), conflict);
    assert.equal(provider.calls.length, calls);
    // The pinned candidate's own provider still reads its references.
    await compiled.respond(target, ask('test/files', pdf(ownerOf(plan, MIXED[0]!))), context({ requiredServingReceipt: receipt }));
    assert.equal(provider.calls.length, calls + 1);
  });

  it('refuses a reference when a member has more than one key that could own it, and admits it with one', async () => {
    const plan = shared();
    const first = deploymentsOf(plan, SHARED[0]!).find((deployment) => deployment.operations.some((operation) => operation.providerDialectId === 'openai.responses'))!.upstreamModelId;
    const pools: readonly (readonly [TestCredentialPool, boolean])[] = [
      [{ keys: [{ candidateId: 'k1' }, { candidateId: 'k2' }] }, false],
      [{ keys: [{ candidateId: 'k1' }, { candidateId: 'k2', enabled: false }] }, false],
      [{ pooled: true, keys: [{ candidateId: 'k1' }] }, true],
    ];
    for (const [pool, admitted] of pools) {
      const log: TestCredentialLog = { listed: [], signed: [] };
      const provider = harness();
      const compiled = engine(plan, provider.fetchImpl, { authentication: testCandidateAuthentication(() => pool, log) });
      const call = () => compiled.respond(address('openai.responses', 'test/shared-files'), ask('test/shared-files', pdf()), context());
      if (admitted) {
        await call();
        assert.deepEqual(provider.models(), [first]);
        assert.equal(log.signed.length, 1);
        continue;
      }
      await assert.rejects(call, refusedFor('file-reference-ambiguous-owner', 'router.file_reference.ambiguous_owner'));
      assert.deepEqual(provider.models(), []);
      assert.deepEqual(log.signed, []);
    }
  });


  // A Code Interpreter container mounts files by ID over the Responses API
  // only, so its files bind like a file part's: to the one account whose
  // Responses wire reaches them.
  const interpreterAsk = (publicModelId: string) => ({ model: publicModelId, input: 'Chart the data.', tools: [{ type: 'code_interpreter', container: { type: 'auto', fileIds: ['file-data'] } }] }) as CanonicalResponseRequest;
  const WIRE_TOOL = { type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-data'] } };
  const responsesModel = (plan: CompiledProviderConfiguration, model: string) => deploymentsOf(plan, model).find((deployment) => deployment.operations.some((operation) => operation.providerDialectId === 'openai.responses'))!.upstreamModelId;
  // A model whose Responses address another provider serves through its own Responses API.
  const otherResponsesProvider = () => {
    const owner = ownerOf(mixed(), MIXED[0]!);
    const deployments = new Map(AUTHORITY.compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
    const ownerModel = AUTHORITY.compiled.deploymentGroups.find((group) => group.groupId === memberGroup(MIXED[0]!, 'openai.responses'))!.canonicalModelId;
    return AUTHORITY.compiled.deploymentGroups.find((group) => {
      if (group.clientDialectId !== 'openai.responses' || group.canonicalModelId === ownerModel || group.addressable === false || testModelId(group.publicModelId) !== group.canonicalModelId) return false;
      try { if (memberGroup(group.publicModelId, 'openai.responses') !== group.groupId) return false; } catch { return false; }
      return group.deploymentIds.every((id) => deployments.get(id)!.providerId !== owner && deployments.get(id)!.operations.every((operation) => operation.providerDialectId === 'openai.responses'));
    })?.publicModelId;
  };

  it('refuses Code Interpreter files two candidates\' accounts could mount, naming the tool field, before any provider call or count', async () => {
    const other = otherResponsesProvider();
    assert.ok(other !== undefined, 'the test catalogue serves a model through another provider\'s Responses API');
    const plan = modelGroupPlan([{ modelGroupId: 'test-interpreter', publicModelId: 'test/interpreter', models: [MIXED[0]!, other], dialects: ['openai.responses'] }]);
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl);
    const target = address('openai.responses', 'test/interpreter');
    const refused = (error: unknown) => refusedFor('file-reference-ambiguous-owner', 'router.file_reference.ambiguous_owner')(error) && (error as CompiledFidelityRefusal).issues[0]!.path === '$.tools[0].container.fileIds[0]';
    await assert.rejects(() => compiled.respond(target, interpreterAsk('test/interpreter'), context()), refused);
    await assert.rejects(async () => { for await (const _event of compiled.stream(target, { ...interpreterAsk('test/interpreter'), stream: true }, context())) { /* drain */ } }, refused);
    await assert.rejects(() => compiled.countTokens(target, interpreterAsk('test/interpreter'), context()), refused);
    assert.deepEqual(provider.models(), []);
    // The same model group still serves a request without them.
    await compiled.respond(target, { ...interpreterAsk('test/interpreter'), tools: [] }, context());
    assert.equal(provider.models().length, 1);
  });

  it('keeps Code Interpreter files on the candidate whose wire mounts them, and lets that account\'s candidates serve them in turn', async () => {
    const plan = mixed();
    const served = harness();
    await engine(plan, served.fetchImpl).respond(address('openai.responses', 'test/files'), interpreterAsk('test/files'), context());
    assert.deepEqual(served.models(), [responsesModel(plan, MIXED[0]!)]);
    assert.deepEqual(served.calls[0]!.body['tools'], [WIRE_TOOL]);
    const failing = harness(Object.fromEntries(MIXED.flatMap((model) => deploymentsOf(plan, model).map((deployment) => [deployment.upstreamModelId, unavailable]))));
    await assert.rejects(() => engine(plan, failing.fetchImpl).respond(address('openai.responses', 'test/files'), interpreterAsk('test/files'), context()), lastProviderFailure(ownerOf(plan, MIXED[0]!)));
    assert.deepEqual(new Set(failing.calls.map((call) => new URL(call.url).origin)), new Set([new URL(served.calls[0]!.url).origin]), 'the failure surfaces; no other provider is tried');
    const sharing = shared();
    const [first, second] = SHARED.map((model) => responsesModel(sharing, model));
    const turn = harness({ [first!]: unavailable });
    await engine(sharing, turn.fetchImpl).respond(address('openai.responses', 'test/shared-files'), interpreterAsk('test/shared-files'), context());
    assert.deepEqual(turn.models(), [first, second]);
    for (const call of turn.calls) assert.deepEqual(call.body['tools'], [WIRE_TOOL]);
  });

  it('refuses Code Interpreter files when a continuation is pinned to a candidate that cannot mount them, before any provider call or count', async () => {
    const plan = mixed();
    // The first candidate fails, so another provider's candidate serves and is pinned.
    const provider = harness({ [responsesModel(plan, MIXED[0]!)]: unavailable });
    const compiled = engine(plan, provider.fetchImpl);
    const target = address('openai.responses', 'test/files');
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(target, ask('test/files'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
    assert.notEqual(catalogueReceipt(receipt).serving.groupId, memberGroup(MIXED[0]!, 'openai.responses'));
    const calls = provider.calls.length;
    // Every candidate that mounts files is a Responses candidate, so the pinned
    // one is refused the Code Interpreter tool itself, before its files bind.
    const refused = (error: unknown) => error instanceof Error && /unadmitted tool family|router\.file_reference/u.test(`${error.message} ${JSON.stringify((error as { issues?: unknown }).issues ?? [])}`);
    await assert.rejects(() => compiled.respond(target, interpreterAsk('test/files'), context({ requiredServingReceipt: receipt })), refused);
    await assert.rejects(async () => { for await (const _event of compiled.stream(target, { ...interpreterAsk('test/files'), stream: true }, context({ requiredServingReceipt: receipt }))) { /* drain */ } }, refused);
    await assert.rejects(() => compiled.countTokens(target, interpreterAsk('test/files'), context({ requiredServingReceipt: receipt })), refused);
    assert.equal(provider.calls.length, calls);
  });
});

describe('an Intelligence Index group ranked at the request\'s reasoning effort', () => {
  // Chat-only members whose effort domains differ: deepinfra lacks xhigh, xai lacks max.
  const A = 'fixture/fixture-anthropic-adaptive', D = 'fixture/fixture-deepinfra-chat', X = 'fixture/fixture-xai-chat', P = 'fixture/fixture-anthropic-twin', R = 'fixture/fixture-openai-responses-native';
  const UPSTREAM: Readonly<Record<string, string>> = { [A]: 'fixture-anthropic-adaptive', [D]: 'fixture-org/fixture-deepinfra-chat', [X]: 'fixture-xai-chat', [P]: 'fixture-anthropic-twin', [R]: 'fixture-openai-responses-native' };
  // One measured variant per key: an AA effort with reasoning on, `default` with reasoning on at no stated effort, `off` with reasoning off.
  const MEASURED = ['low', 'medium', 'high', 'xhigh', 'max', 'default', 'off'] as const;
  type Measured = (typeof MEASURED)[number];
  type Table = Readonly<Record<string, Readonly<Partial<Record<Measured, number | null>>>>>;
  // Invented scores. A's xhigh beats its max; D's best (xhigh) and X's best (max) are efforts their deployments refuse; P reasons never.
  const SCORES: Table = {
    [A]: { low: 20, medium: 30, high: 40, xhigh: 70, max: 65 },
    [D]: { low: 45, medium: 55, high: 68, xhigh: 99, max: 50 },
    [X]: { low: 25, medium: 35, high: 50, xhigh: 60, max: 95 },
    [P]: { off: 62 },
  };
  /**
   * Real indexed metadata over an invented sealed artifact. Variant ids are
   * meaningless and sort against effort order, so only the structured effort
   * and reasoning fields can classify them; `ids` names a variant explicitly.
   */
  const scores = (table: Table, ids: Readonly<Record<string, Partial<Record<Measured, string>>>> = {}): TrustedModelMetadata => indexModelMetadata(syntheticModelMetadata({},
    Object.fromEntries(Object.entries(table).map(([publicId, row]) => [testModelId(publicId), Object.fromEntries(MEASURED.flatMap((key, index) => {
      const value = row[key];
      if (value === undefined) return [];
      return [[ids[publicId]?.[key] ?? `v-${'zyxwvut'[index]}`, {
        effort: key === 'default' || key === 'off' ? null : key, reasoning: key !== 'off', intelligenceIndex: value === null ? null : { value, estimated: false },
      }]];
    }))]))));
  const group = (models: readonly string[], rankingVariants?: Readonly<Record<string, string>>, dialects: readonly Dialect[] = ['openai.chat-completions']) => modelGroupPlan([{
    modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models, dialects,
    ...(rankingVariants === undefined ? {} : { rankingVariants }),
  }]);
  const target = address('openai.chat-completions', 'test/effort');
  const status = (code: number): Response => Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: code });
  const sentEffort = (call: Call) => call.body['reasoning_effort'] ?? (call.body['output_config'] as { effort?: unknown } | undefined)?.effort;
  const NOT_SET = 'router.reasoning_effort.not_set';
  const noted = (decision: FidelityDecision) => decision.issues?.some((issue) => issue.code === NOT_SET) === true;
  // The informational issue naming the effort the router chose, as [path, fidelity, the effort its reason names].
  const selectedEffort = (decision: FidelityDecision) => (decision.issues ?? []).filter((issue) => issue.code === 'router.reasoning_effort.selected')
    .map((issue) => [issue.path, issue.fidelity, /the ModelGroup sent (\w+),/.exec(issue.reason ?? '')?.[1]]);
  async function admissionOrder(compiled: CompiledGroupEngine, body: Record<string, unknown>, at = target, request?: CanonicalResponseRequest) {
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    await compiled.respond(at, request ?? chat(body, 'test/effort'), context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } })).catch(() => undefined);
    return outcomes.map((outcome) => outcome.modelId);
  }
  const explained = (compiled: CompiledGroupEngine, dialect: Dialect = 'openai.chat-completions') => compiled.modelGroups().find((row) => row.modelGroupId === 'test-effort' && row.clientDialectId === dialect)!
    .strategyExplanation!.members.map((entry) => entry.outcome === 'ranked' ? [entry.position, entry.metrics.intelligence] : [entry.outcome, entry.reason === 'missing-fact' ? entry.detail : entry.reason]);

  it('ranks an unaddressed shadow row like ordinary admission without changing serving lookup', async () => {
    const dialect = 'openai.chat-completions';
    const shadowAddress = address(dialect, 'test/shadow-effort');
    const a = testModelId(A), d = testModelId(D);
    const alternateGroups = new Set(AUTHORITY.compiled.deploymentGroups.filter((entry) => entry.clientDialectId === dialect
      && entry.canonicalModelId === d && entry.groupId !== memberGroup(D, dialect)).map((entry) => entry.groupId));
    const input = modelGroupPlan([{ modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models: [D, A], dialects: [dialect] }],
      (tenant) => ({ ...tenant, deploymentGroups: tenant.deploymentGroups.filter((entry) => !alternateGroups.has(entry.groupId)) }));
    const variantIds = { [A]: { high: 'displayed' }, [D]: { high: 'displayed' } };
    const run = async (aHigh: number, swapped: boolean) => {
      const modelMetadata = scores({ [A]: { low: 20, high: aHigh, xhigh: 70 }, [D]: { low: 45, high: 68, xhigh: 99 } }, variantIds);
      const composition = { ...testCatalogueRegistries(AUTHORITY), validator: reviewedValidator, modelMetadata };
      for (const registration of Object.values(composition)) Object.freeze(registration);
      const plan = admitCompiledGroups(input, composition);
      const provider = harness();
      const serving = new CompiledGroupEngine(plan.input, plan.createComposition(), {
        authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl: provider.fetchImpl,
      });
      const ownAddress = address(dialect, A);
      const own = serving.resolve(ownAddress), ordinaryHandle = serving.resolve(target);
      const notFound = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound';
      assert.throws(() => serving.resolve(shadowAddress), notFound);

      const ordinary = inspectAdmittedRouterRankings(plan)[0]!;
      const { modelGroupId: _id, ...expectedRanking } = ordinary;
      const strategy = plan.input.modelGroups![0]!.modelGroupStrategy;
      const revisionInputs = { catalogueRevision: 'invented', configurationContentDigest: input.contentDigest, modelMetadataContentDigest: modelMetadata.modelMetadataContentDigest };
      const shadow = resolveShadowRouter(plan, revisionInputs.catalogueRevision, {
        revisionInputs,
        endpoints: [...new Set(input.deployments.map(({ endpointId }) => endpointId))].map((endpointId) => ({ endpointId, keptSourceDeleted: false })),
      }, {
        modelGroupId: 'test-shadow-effort', publicModelId: 'test/shadow-effort', enabled: true, discovery: { listed: true },
        strategyRef: { modelGroupStrategyId: strategy.modelGroupStrategyId, modelGroupStrategyVersion: strategy.modelGroupStrategyVersion },
        clientDialectIds: [dialect], capabilities: { [dialect]: [] }, maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: [],
      });
      assert.equal(shadow.state, 'resolved');
      const placements = ({ order, explanation }: typeof ordinary.ranking) => order.map((modelId) => {
        const entry = explanation.members.find((member) => member.model === modelId);
        assert(entry?.outcome === 'ranked');
        return [modelId, entry.position, entry.metrics];
      });
      const high = swapped ? [[a, 1, { intelligence: aHigh }], [d, 2, { intelligence: 68 }]]
        : [[d, 1, { intelligence: 68 }], [a, 2, { intelligence: aHigh }]];
      // Shadow members pin no variant, so each request ranks them per effort, as ordinary admission does.
      assert.ok(shadow.row.models.every((member) => !('rankingVariantId' in member)));
      const ranked = shadow.rankings[0]!;
      assert.deepEqual(ranked, expectedRanking);
      assert.deepEqual(placements(ranked.ranking), [[a, 1, { intelligence: swapped ? 78 : 70 }], [d, 2, { intelligence: 68 }]]);
      assert.deepEqual(ranked.efforts!.offered, ['low', 'high', 'xhigh']);
      assert.deepEqual(ranked.efforts!.best.sends, [{ modelId: a, effort: swapped ? 'high' : 'xhigh' }, { modelId: d, effort: 'high' }]);
      const slot = (effort: string) => ranked.efforts!.byEffort.find((entry) => entry.effort === effort)!.ranking;
      assert.deepEqual(placements(slot('low')), [[d, 1, { intelligence: 45 }], [a, 2, { intelligence: 20 }]]);
      assert.deepEqual(placements(slot('high')), high);
      assert.deepEqual(placements(slot('xhigh')), [[a, 1, { intelligence: 70 }]], 'D scores 99 but does not accept xhigh');
      assert.deepEqual([slot('low').sends, slot('high').sends, slot('xhigh').sends], [[], [], []], 'explicit slots do not override the client');

      assert.strictEqual(serving.resolve(ownAddress), own);
      assert.strictEqual(serving.resolve(target), ordinaryHandle);
      assert.throws(() => serving.resolve(shadowAddress), notFound);
      const receipts: CompiledServingReceipt[] = [];
      for (const body of [{}, { reasoning_effort: 'high' }]) await serving.respond(target, chat(body, 'test/effort'), context({
        onServingReceipt: (receipt: CompiledServingReceipt) => { receipts.push(receipt); },
      }));
      assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[swapped ? A : D]]);
      assert.deepEqual(provider.calls.map(sentEffort), [swapped ? 'high' : 'xhigh', 'high']);
      assert.deepEqual(receipts.map((receipt) => catalogueReceipt(receipt).serving.selection?.keys), [{ intelligence: swapped ? 78 : 70 }, { intelligence: swapped ? 78 : 68 }]);
      return shadow.row.models;
    };
    const before = await run(40, false);
    assert.deepEqual(await run(78, true), before, 'changing only the metric must not change members, variants or own Groups');
  });

  for (const restored of [false, true]) it(`without an effort, ranks each model once at its best accepted effort and sends that effort, restored=${restored}`, async () => {
    const plan = group([P, X, D, A]);
    const provider = harness();
    let receipt: CompiledServingReceipt | undefined;
    const compiled = engine(plan, provider.fetchImpl, { restored, modelMetadata: scores(SCORES) });
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    await compiled.respond(target, chat({}, 'test/effort'), context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; },
    }));
    assert.deepEqual(outcomes.map((outcome) => outcome.modelId), [A, D, P, X].map(testModelId), 'A at xhigh 70, D at high 68, P at 62, X at xhigh 60');
    assert.deepEqual(provider.models(), [UPSTREAM[A]]);
    assert.equal(sentEffort(provider.calls[0]!), 'xhigh', 'the scored effort, not the higher max, reaches the provider');
    assert.deepEqual(catalogueReceipt(receipt).serving.selection?.keys, { intelligence: 70 });
    assert.equal(catalogueReceipt(receipt).serving.selection?.position, 1);
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
    assert.deepEqual(row.clientProfile!.reasoningEfforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(explained(compiled), [[3, 62], [4, 60], [2, 68], [1, 70]]);
    assert.deepEqual(row.strategyExplanation!.members.map((entry) => entry.rankingVariantId), ['v-t', 'v-w', 'v-x', 'v-w'],
      'the explanation identifies the measured off, xhigh, high and xhigh variants, including after restore');
  });

  it('a model ranked below its unaccepted best effort is sent the next best effort its domain admits, and a failure falls back to a different model', async () => {
    const provider = harness({ [UPSTREAM[A]!]: () => status(503) });
    const receipts: CompiledServingReceipt[] = [];
    await engine(group([X, D, A]), provider.fetchImpl, { modelMetadata: scores(SCORES) }).respond(target, chat({}, 'test/effort'), context({
      onServingReceipt: (value: CompiledServingReceipt) => { receipts.push(value); },
    }));
    assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[D]], 'the fallback is another model, not A at a lower effort');
    assert.deepEqual(provider.calls.map(sentEffort), ['xhigh', 'high']);
    const served = catalogueReceipt(receipts.at(-1));
    assert.equal(served.serving.deploymentId.includes('fixture-deepinfra-chat'), true);
    assert.equal(served.serving.selection?.position, 2);
    assert.deepEqual(served.serving.selection?.keys, { intelligence: 68 });
    assert.deepEqual(served.serving.selection?.attempts, [{ model: testModelId(A), result: 'failed:provider-unavailable' }, { model: testModelId(D), result: 'served' }]);
  });




  it('ranks a reasoning model only at the five AA efforts, never at its higher-scoring reasoning-off variant, and not at all for minimal', async () => {
    // On Responses, G's candidate accepts minimal and high. Its reasoning-off score would lead the group if an effort ranking read it.
    const G = 'fixture/fixture-google-no-context-window';
    const table: Table = { [G]: { high: 40, off: 99 }, [P]: { off: 62 } };
    const plan = group([G, P], undefined, ['openai.responses']);
    const responses = address('openai.responses', 'test/effort');
    const request = (effort?: string) => ({ model: 'test/effort', input: 'Hi', ...(effort === undefined ? {} : { reasoning: { effort } }), fidelity: 'strict' }) as CanonicalResponseRequest;
    const compiled = engine(plan, harness().fetchImpl, { modelMetadata: scores(table) });
    assert.deepEqual(explained(compiled, 'openai.responses'), [[2, 40], [1, 62]]);
    assert.deepEqual(compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['none', 'high']);
    for (const [effort, expected] of [
      [undefined, [P, G]], ['low', [P]], ['medium', [P]], ['high', [P, G]], ['xhigh', [P]], ['max', [P]], ['minimal', [P]],
    ] as const) assert.deepEqual(await admissionOrder(compiled, {}, responses, request(effort)), expected.map(testModelId), effort ?? 'no effort');
    const provider = harness({ [wireModel(P)]: () => status(503) });
    await engine(plan, provider.fetchImpl, { modelMetadata: scores(table) }).respond(responses, request(), context());
    assert.deepEqual(provider.models(), [P, G].map(wireModel));
    const thinking = JSON.stringify(provider.calls[1]!.body['generationConfig']);
    assert.ok(thinking.includes('"high"') && !thinking.includes('minimal'), `G is sent its best AA effort: ${thinking}`);
  });


  it('ranks a model with effort-labelled scores by them, ignoring its higher score measured at no stated effort', async () => {
    const compiled = engine(group([A, D]), harness().fetchImpl, { modelMetadata: scores({ [A]: { low: 30, high: 50, default: 99 }, [D]: { high: 60 } }) });
    assert.deepEqual(explained(compiled), [[2, 50], [1, 60]]);
    assert.deepEqual(compiled.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['low', 'high']);
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'low' }), [testModelId(A)]);
    const provider = harness({ [UPSTREAM[D]!]: () => status(503) });
    await engine(group([A, D]), provider.fetchImpl, { modelMetadata: scores({ [A]: { low: 30, high: 50, default: 99 }, [D]: { high: 60 } }) }).respond(target, chat({}, 'test/effort'), context());
    assert.deepEqual(provider.calls.map(sentEffort), ['high', 'high'], 'A is sent its labelled best, not left at the provider default');
  });

  it('ranks a model scored only with reasoning on at no stated effort and with reasoning off by the score its request asks for', async () => {
    // A's Chat candidate accepts efforts; R's accepts none.
    const compiled = engine(group([A, R]), harness().fetchImpl, { modelMetadata: scores({ [A]: { default: 70, off: 20 }, [R]: { default: 60, off: 40 } }) });
    assert.deepEqual(explained(compiled), [[1, 70], [2, 60]], 'without an effort, the reasoning score');
    assert.deepEqual(compiled.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['none'], 'a score with no stated effort offers no AA effort');
    assert.deepEqual(await admissionOrder(compiled, {}), [A, R].map(testModelId));
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'none' }), [R, A].map(testModelId), 'thinking disabled: the reasoning-off scores');
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'low' }), [testModelId(R)], 'a stated effort keeps only the member whose deployment takes no effort');
  });

  it('ranks a model scored only at no stated effort at that score as its default effort, sending none, with the informational note', async () => {
    const provider = harness({ [UPSTREAM[A]!]: () => status(503) });
    const decisions: FidelityDecision[] = [];
    await engine(group([P, A]), provider.fetchImpl, { modelMetadata: scores({ [A]: { low: 10, high: 80 }, [P]: { default: 62 } }) }).respond(target, chat({}, 'test/effort'),
      context({ onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
    assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[P]]);
    assert.deepEqual(provider.calls.map(sentEffort), ['high', undefined], 'P runs at its provider default');
    assert.deepEqual(decisions.map(noted), [false, true]);
  });

  it('decides only membership, leaving a stated effort to planning: strict refuses where best effort drops it with its disclosure', async () => {
    // O's Responses candidate takes no effort, so its one reasoning score stays in at low.
    const O = 'fixture/fixture-openai-chat-only';
    const metadata = scores({ [O]: { default: 90 }, [R]: { low: 10 } });
    for (const [fidelity, served] of [['strict', R], ['best_effort', O]] as const) {
      const provider = harness();
      const decisions: FidelityDecision[] = [];
      let outcomes: readonly CompiledModelGroupAdmission[] = [];
      const request = { model: 'test/effort', input: 'Hi', reasoning: { effort: 'low' }, fidelity } as CanonicalResponseRequest;
      await engine(group([R, O], undefined, ['openai.responses']), provider.fetchImpl, { modelMetadata: metadata }).respond(address('openai.responses', 'test/effort'), request,
        context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; }, onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
      assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [[testModelId(O), fidelity === 'best_effort'], [testModelId(R), true]], fidelity);
      assert.deepEqual(provider.models(), [served].map(wireModel), fidelity);
      const decision = decisions.at(-1)!;
      assert.equal(decision.degradations.some((degradation) => degradation.path === '$.reasoning.effort'), fidelity === 'best_effort', fidelity);
      assert.equal(noted(decision), fidelity === 'best_effort', 'the note stays apart from the degradation');
    }
  });

  it('discloses that the router did not set the effort as an informational issue, never a degradation, with which a strict request is served', async () => {
    const provider = harness();
    const decisions: FidelityDecision[] = [];
    await engine(group([P]), provider.fetchImpl, { modelMetadata: scores({ [P]: { default: 62 } }) }).respond(target, { ...chat({}, 'test/effort'), fidelity: 'strict' },
      context({ onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
    assert.deepEqual(provider.models(), [UPSTREAM[P]]);
    const [decision] = decisions;
    assert.equal(decision?.policy, 'strict');
    assert.deepEqual(decision?.degradations, []);
    assert.deepEqual(decision?.issues?.filter((issue) => issue.code === NOT_SET).map((issue) => [issue.path, issue.fidelity]), [['$.reasoning.effort', 'native']]);
  });

  it('discloses the effort the router chose for a request that omitted one as an informational issue, never a degradation, with which a strict request is served', async () => {
    // R takes every AA effort on Responses and scores best at max.
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const provider = harness();
      const decisions: FidelityDecision[] = [];
      const compiled = engine(group([R], undefined, ['openai.responses']), provider.fetchImpl, { modelMetadata: scores({ [R]: { low: 30, max: 80 } }) });
      const request = { model: 'test/effort', input: 'Hi', fidelity } as CanonicalResponseRequest;
      await compiled.respond(address('openai.responses', 'test/effort'), request, context({ onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
      assert.deepEqual(provider.models(), [UPSTREAM[R]], fidelity);
      assert.equal(sentEffort(provider.calls[0]!) ?? (provider.calls[0]!.body['reasoning'] as { effort?: unknown } | undefined)?.effort, 'max', fidelity);
      assert.deepEqual(decisions.map((decision) => decision.degradations), [[]], fidelity);
      if (fidelity === 'strict') assert.equal(decisions[0]!.policy, 'strict', 'served under strict');
      assert.deepEqual(decisions.map(selectedEffort), [[['$.reasoning.effort', 'native', 'max']]], fidelity);
      assert.deepEqual(decisions.map(noted), [false], fidelity);
      // A stated effort is the caller's, so nothing is disclosed for it.
      decisions.length = 0;
      await compiled.respond(address('openai.responses', 'test/effort'), { ...request, reasoning: { effort: 'low' } }, context({ onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
      assert.deepEqual(decisions.map(selectedEffort), [[]], fidelity);
    }
  });

  it('refuses a member that would serve the effort the router chose only approximately, rather than approximating it, and moves to another model', async () => {
    // B's Chat candidate reviews serving a named effort approximately, as a thinking budget; a caller's effort may take that loss at best effort.
    const B = 'fixture/fixture-anthropic-manual-budget';
    const compiled = (provider: ReturnType<typeof harness>) => engine(group([B, D]), provider.fetchImpl, { modelMetadata: scores({ [B]: { high: 80 }, [D]: { high: 60 } }) });
    const chosen = harness();
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    await compiled(chosen).respond(target, { ...chat({}, 'test/effort'), fidelity: 'best_effort' }, context({ onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; } }));
    assert.deepEqual(outcomes.map((outcome) => [outcome.modelId, outcome.admitted]), [[testModelId(B), false], [testModelId(D), true]]);
    assert.deepEqual(chosen.models(), [UPSTREAM[D]]);
    assert.equal(sentEffort(chosen.calls[0]!), 'high');
    // The caller's own high is served approximately by B, with the disclosure.
    const stated = harness();
    const decisions: FidelityDecision[] = [];
    await compiled(stated).respond(target, { ...chat({ reasoning_effort: 'high' }, 'test/effort'), fidelity: 'best_effort' }, context({ onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); } }));
    assert.equal(stated.calls.length, 1);
    assert.notEqual(stated.models()[0], UPSTREAM[D]);
    assert.deepEqual(decisions.map((decision) => decision.degradations.some(({ path, action }) => path === '$.reasoning.effort' && action === 'approximate')), [true]);
  });

  it('ranks by the effort model metadata measured, never the effort its Endpoint variant serves', async () => {
    // D's Endpoint serves variant `max` at max; metadata measured that variant at high.
    const metadata = scores({ [D]: { high: 68, max: 50 }, [A]: { low: 20, high: 40, max: 65 } }, { [D]: { high: 'max' } });
    const provider = harness();
    const compiled = engine(group([A, D]), provider.fetchImpl, { modelMetadata: metadata });
    await compiled.respond(target, chat({}, 'test/effort'), context());
    assert.deepEqual(provider.models(), [UPSTREAM[D]]);
    assert.equal(sentEffort(provider.calls[0]!), 'high');
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'high' }), [D, A].map(testModelId));
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'max' }), [A, D].map(testModelId));
  });

  function filteredQualityPlan() {
    const { revision: _revision, contentDigest: _digest, ...body } = STRATEGY_REGISTRY;
    const filtered: StrategyTree['strategy'] = { pipeline: [{ filter: { intelligence: { '<': 60 } } }, { sort: [{ intelligence: 'desc' }] }] };
    const registry = sealArtifact('model-group-strategy-registry-snapshot.v1', { ...body, strategies: body.strategies.map((strategy) => strategy.id === 'model-group.quality.v1'
      ? { ...strategy, strategy: filtered } : strategy) });
    const installed = { modelGroupStrategyRegistryContentDigest: registry.contentDigest, strategies: registry.strategies,
      get: (id: string, version: string) => { const strategy = registry.strategies.find((entry) => entry.id === id && entry.version === version); return strategy === undefined ? undefined : { ...strategy, strategyDigest: compileReviewedModelGroupStrategy(strategy).strategyDigest }; } };
    const plan = modelGroupPlan([{ modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models: [D, A], dialects: ['openai.chat-completions'] }], undefined, registry);
    return { plan, strategyRegistry: installed };
  }

  it('refuses a request without an effort with the efforts the group offers when a filter leaves models only below their best effort', async () => {
    const { plan, strategyRegistry } = filteredQualityPlan();
    const provider = harness();
    // Each model's best effort (A at xhigh 70, D at high 68) fails the filter; their low efforts pass it.
    const compiled = engine(plan, provider.fetchImpl, { strategyRegistry, modelMetadata: scores(SCORES) });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
    assert.equal(row.available, true);
    // A's low to max pass the filter except xhigh 70 and max 65; D's xhigh 99 fails it and its candidate refuses xhigh anyway.
    const offered = ['low', 'medium', 'high', 'max'];
    assert.deepEqual(row.clientProfile!.reasoningEfforts, offered);
    await assert.rejects(() => compiled.respond(target, chat({}, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'UnsupportedRequest' && error.publicReason === 'reasoning-effort-value-unadmitted' && JSON.stringify(error.publicValues) === JSON.stringify(offered)
      // The request sent no effort, so it is asked for one, not told to omit it.
      && compiledGroupPublicMessage(error) === 'this model serves this request only with a reasoning effort ($.reasoning.effort); send "low" or "medium" or "high" or "max"');
    assert.deepEqual(provider.models(), []);
    assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'low' }), [D, A].map(testModelId));
    assert.deepEqual(provider.models(), [UPSTREAM[D]]);
    assert.equal(sentEffort(provider.calls[0]!), 'low');
  });

  it('refuses an omitted-effort continuation when only a different member meets the strategy filter with reasoning off', async () => {
    const { plan, strategyRegistry } = filteredQualityPlan();
    const provider = harness();
    let ready = true;
    const compiled = engine(plan, provider.fetchImpl, { strategyRegistry,
      modelMetadata: scores({ [A]: { low: 20, high: 80, off: 70 }, [D]: { xhigh: 95, off: 40 } }),
      isReady: (id) => ready || !id.includes(wireModel(A)) });
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(target, chat({ reasoning_effort: 'low' }, target.publicModelId),
      context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
    assert.ok(receipt);
    // A qualified at low. Its best and off scores both exceed the filter.
    const request = chat({}, target.publicModelId);
    for (const pinReady of [true, false]) {
      ready = pinReady;
      await assert.rejects(() => compiled.respond(target, request, context({ requiredServingReceipt: receipt })),
        (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-effort-value-unadmitted'
          && error.message.includes('continued member'));
    }
    assert.deepEqual(provider.models(), [UPSTREAM[A]]);
    await compiled.respond(target, request, context());
    assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[D]]);
    assert.deepEqual(provider.calls.map(sentEffort), ['low', 'none']);
  });

  // Invented facts per measured effort: [Intelligence Index, cost per task in USD, time per task in seconds].
  type Costed = Readonly<Record<string, Readonly<Partial<Record<'low' | 'medium' | 'high' | 'xhigh' | 'max', readonly [number, string, number?]>>>>>;
  const costed = (table: Costed) => syntheticModelMetadata({},
    Object.fromEntries(Object.entries(table).map(([publicId, row]) => [testModelId(publicId), Object.fromEntries(Object.entries(row).map(([effort, [value, usd, seconds]]) =>
      [`v-${effort}`, { effort: effort as keyof Costed[string], reasoning: true, intelligenceIndex: { value, estimated: false }, costPerTask: { usd },
        ...(seconds === undefined ? {} : { timePerTask: { seconds } }) }]))])));
  const costedEngine = (tree: StrategyTree['strategy'], table: Costed, responders?: Parameters<typeof harness>[0], facts?: StrategyTree['facts']) => {
    const { revision: _revision, contentDigest: _digest, ...body } = STRATEGY_REGISTRY;
    const registry = sealArtifact('model-group-strategy-registry-snapshot.v1', { ...body, strategies: body.strategies.map((strategy) => strategy.id === 'model-group.quality.v1'
      ? { ...strategy, strategy: tree,
        facts: facts ?? { ...strategy.facts, 'cost-per-task': { metric: 'aa-intelligence-index.v5' } } } : strategy) });
    const installed = { modelGroupStrategyRegistryContentDigest: registry.contentDigest, strategies: registry.strategies,
      get: (id: string, version: string) => { const strategy = registry.strategies.find((entry) => entry.id === id && entry.version === version); return strategy === undefined ? undefined : { ...strategy, strategyDigest: compileReviewedModelGroupStrategy(strategy).strategyDigest }; } };
    const metadata = costed(table);
    const plan = modelGroupPlan([{ modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models: [A, D], dialects: ['openai.chat-completions'] }], undefined, registry, metadata);
    const provider = harness(responders);
    return { plan, provider, compiled: engine(plan, provider.fetchImpl, { strategyRegistry: installed, modelMetadata: indexModelMetadata(metadata) }) };
  };

  describe('a threshold then cost-per-task strategy', () => {
    const COSTED: Costed = {
      [A]: { low: [20, '1'], medium: [30, '2'], high: [40, '3'], xhigh: [70, '9'], max: [65, '7'] },
      // D's deployment refuses xhigh, so its 99 there never ranks.
      [D]: { low: [45, '0.5'], medium: [55, '1.5'], high: [68, '2.5'], xhigh: [99, '0.1'], max: [50, '4'] },
    };
    const thresholdEngine = (threshold: number) =>
      costedEngine({ pipeline: [{ filter: { intelligence: { '>=': threshold } } }, { sort: [{ 'cost-per-task': 'asc' }] }] }, COSTED);

    it('offers only efforts at which a reachable model meets the router threshold', () => {
      const { compiled, plan } = thresholdEngine(50);
      for (const [model, expected] of [[A, ['xhigh', 'max']], [D, ['medium', 'high', 'max']]] as const) {
        const provider = plan.deployments.find((deployment) => deployment.modelId === testModelId(model))!.providerId;
        const rows = compiled.modelGroups({ providerConfinement: [{ source: 'key', providers: [provider] }] });
        assert.deepEqual(rows.find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, expected);
      }
      assert.deepEqual(compiled.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['medium', 'high', 'xhigh', 'max']);
    });

    it('without an effort sends each member its cheapest effort that meets the threshold', async () => {
      const { provider, compiled } = thresholdEngine(50);
      // A meets 50 only at xhigh ($9) and max ($7); D at medium ($1.5), high ($2.5) and max ($4).
      assert.deepEqual(await admissionOrder(compiled, {}), [D, A].map(testModelId));
      assert.deepEqual(provider.models(), [UPSTREAM[D]]);
      assert.equal(sentEffort(provider.calls[0]!), 'medium');
    });

    it('skips a member below the threshold at the stated effort and refuses an effort no member meets', async () => {
      const { provider, compiled } = thresholdEngine(40);
      // At low only D (45) meets 40; A (20) is left out rather than tried after it.
      assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'low' }), [D].map(testModelId));
      assert.equal(sentEffort(provider.calls[0]!), 'low');
      const strict = thresholdEngine(50);
      await assert.rejects(() => strict.compiled.respond(target, chat({ reasoning_effort: 'low' }, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'UnsupportedRequest' && error.publicReason === 'reasoning-effort-value-unadmitted'
        && JSON.stringify(error.publicValues) === JSON.stringify(['medium', 'high', 'xhigh', 'max']));
      assert.deepEqual(strict.provider.models(), []);
    });

    it('serves no member when none meets the threshold at any accepted effort', async () => {
      // D's 99 is at xhigh, which its deployment refuses; every accepted score is below 75.
      const { provider, compiled } = thresholdEngine(75);
      await assert.rejects(() => compiled.respond(target, chat({}, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError);
      await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'xhigh' }, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError);
      assert.deepEqual(provider.models(), []);
      assert.deepEqual(explained(compiled).map(([outcome]) => outcome), ['excluded', 'excluded']);
    });

    it('refuses a continued turn whose pinned member is below the threshold at the stated effort', async () => {
      const { provider, compiled } = thresholdEngine(50);
      let receipt: CompiledServingReceipt | undefined;
      // At xhigh only A (70) ranks, since D's deployment refuses xhigh.
      await compiled.respond(target, chat({ reasoning_effort: 'xhigh' }, 'test/effort'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.deepEqual(provider.models(), [UPSTREAM[A]]);
      // A is 40 at high, where D (68) ranks, and 20 at low, where no member does.
      for (const effort of ['high', 'low']) {
        await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: effort }, 'test/effort'), context({ requiredServingReceipt: receipt })),
          (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-effort-value-unadmitted' && error.message.includes('continued member'), effort);
      }
      assert.deepEqual(provider.models(), [UPSTREAM[A]]);
      await compiled.respond(target, chat({ reasoning_effort: 'max' }, 'test/effort'), context({ requiredServingReceipt: receipt }));
      assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[A]]);
    });
  });

  describe('a cost ceiling then intelligence strategy', () => {
    // Under $3, A's best is high and D's is max: neither is its cheapest
    // qualifying effort (low) nor its highest accepted score (xhigh, high).
    const CEILED: Costed = {
      [A]: { low: [20, '0.5'], medium: [45, '2'], high: [60, '2.5'], xhigh: [70, '4'], max: [65, '6'] },
      // D's deployment refuses xhigh, so its cheap 99 there never ranks.
      [D]: { low: [30, '0.2'], medium: [50, '1'], high: [68, '3.5'], xhigh: [99, '0.1'], max: [55, '2.8'] },
    };
    const ceilingEngine = (responders?: Parameters<typeof harness>[0]) =>
      costedEngine({ pipeline: [{ filter: { 'cost-per-task': { '<=': 3 } } }, { sort: [{ intelligence: 'desc' }] }] }, CEILED, responders);

    it('without an effort sends each member its highest-scoring effort under the ceiling', async () => {
      const { provider, compiled } = ceilingEngine({ [UPSTREAM[A]!]: () => status(503) });
      assert.deepEqual(await admissionOrder(compiled, {}), [A, D].map(testModelId));
      assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[D]]);
      assert.deepEqual(provider.calls.map(sentEffort), ['high', 'max']);
    });

    it('skips a member over the ceiling at the stated effort and refuses an effort no member stays under', async () => {
      const { provider, compiled } = ceilingEngine();
      // At max only D ($2.8) is under; A ($6) is left out rather than tried after it.
      assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: 'max' }), [D].map(testModelId));
      assert.equal(sentEffort(provider.calls[0]!), 'max');
      await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'xhigh' }, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'UnsupportedRequest' && error.publicReason === 'reasoning-effort-value-unadmitted'
        && JSON.stringify(error.publicValues) === JSON.stringify(['low', 'medium', 'high', 'max']));
      assert.deepEqual(provider.models(), [UPSTREAM[D]]);
    });

    it('refuses a continued turn whose pinned member is over the ceiling at the stated effort', async () => {
      const { provider, compiled } = ceilingEngine();
      let receipt: CompiledServingReceipt | undefined;
      await compiled.respond(target, chat({}, 'test/effort'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
      assert.deepEqual(provider.models(), [UPSTREAM[A]]);
      // A costs $6 at max, where D ranks.
      await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'max' }, 'test/effort'), context({ requiredServingReceipt: receipt })),
        (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-effort-value-unadmitted' && error.message.includes('continued member'));
      await compiled.respond(target, chat({ reasoning_effort: 'medium' }, 'test/effort'), context({ requiredServingReceipt: receipt }));
      assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[A]]);
    });
  });

  describe('a cost ceiling then time-per-task strategy that reads no Intelligence Index', () => {
    // Under $3, A's fastest is medium and D's is max: neither is its cheapest, its
    // highest-scoring nor its fastest accepted effort. D's low has no measured time.
    const TIMED: Costed = {
      [A]: { low: [20, '0.5', 50], medium: [45, '2', 30], high: [60, '2.5', 40], xhigh: [70, '4', 10], max: [65, '6', 5] },
      [D]: { low: [30, '0.2'], medium: [50, '1', 60], high: [68, '3.5', 20], xhigh: [99, '0.1', 1], max: [55, '2.8', 55] },
    };
    const timedEngine = (responders?: Parameters<typeof harness>[0]) => costedEngine({ pipeline: [{ filter: { 'cost-per-task': { '<=': 3 } } }, { sort: [{ 'time-per-task': 'asc' }] }] },
      TIMED, responders, { 'cost-per-task': { metric: 'aa-intelligence-index.v5' }, 'time-per-task': { metric: 'aa-intelligence-index.v5' } });

    it('without an effort sends each unpinned member its fastest effort under the ceiling', async () => {
      const { provider, compiled } = timedEngine({ [UPSTREAM[A]!]: () => status(503) });
      assert.deepEqual(await admissionOrder(compiled, {}), [A, D].map(testModelId));
      assert.deepEqual(provider.calls.map(sentEffort), ['medium', 'max']);
    });

    it('leaves a member out at a stated effort it costs too much at or has no time for', async () => {
      const { provider, compiled } = timedEngine();
      // D costs $3.5 at high and has no time at low.
      for (const effort of ['high', 'low']) assert.deepEqual(await admissionOrder(compiled, { reasoning_effort: effort }), [A].map(testModelId), effort);
      assert.deepEqual(provider.calls.map(sentEffort), ['high', 'low']);
    });
  });




  it('refuses an effort no model ranks at, before any provider call, listing the efforts the group offers', async () => {
    const provider = harness();
    const compiled = engine(group([X, D]), provider.fetchImpl, { modelMetadata: scores({ [X]: { high: 50, xhigh: 60, max: 95 }, [D]: { xhigh: 99 } }) });
    for (const effort of ['low', 'max', 'minimal']) {
      await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: effort }, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'UnsupportedRequest' && error.publicReason === 'reasoning-effort-value-unadmitted'
        && JSON.stringify(error.publicValues) === JSON.stringify(['high', 'xhigh'])
        && compiledGroupPublicMessage(error) === 'reasoning effort ($.reasoning.effort) on this model accepts only "high" or "xhigh"; send one of those or omit it', effort);
    }
    assert.deepEqual(provider.models(), []);
    assert.deepEqual(compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['high', 'xhigh']);
    await compiled.respond(target, chat({ reasoning_effort: 'high' }, 'test/effort'), context());
    assert.deepEqual(provider.models(), [UPSTREAM[X]]);
  });

  const messages = (body: Record<string, unknown>, model = 'test/effort') => decodeCompiledAnthropicRequest({ model, max_tokens: 4096, messages: [{ role: 'user', content: 'Hi' }], ...body }, MESSAGES_ASSOCIATION);
  /**
   * Test-owned authority: the member's Group on the dialect gains the reviewed
   * drop at the path that the donor's Group on that dialect, or on Messages,
   * already reviews, though no installed adapter declares it for the member.
   */
  function withReviewedDrop(base: CompiledProviderConfiguration, modelId: string, dialect: Dialect, path: string, donorModelId: string) {
    const plan = structuredClone(base);
    const own = plan.deploymentGroups.find((entry) => entry.groupId === memberGroup(modelId, dialect))!;
    const donors = [memberGroup(donorModelId, dialect), memberGroup(donorModelId, 'anthropic.messages')].map((groupId) => plan.deploymentGroups.find((entry) => entry.groupId === groupId));
    const drop = donors.flatMap((donor) => donor === undefined ? [] : singleWireOperation(donor).fidelityAdmission.degradationDecisions).find((entry) => entry.when.canonicalPath === path && entry.action !== 'approximate')!;
    const decision = { ...drop, operationId: singleWireOperation(own).operationId, clientDialectId: own.clientDialectId };
    const admission = { ...singleWireOperation(own).fidelityAdmission, defaultMode: 'best_effort' as const, requestModes: ['strict', 'best_effort'] as ('strict' | 'best_effort')[], degradationDecisions: [...singleWireOperation(own).fidelityAdmission.degradationDecisions, decision] };
    // Approvals stay in their sealed order.
    const key = (entry: typeof decision) => `${entry.degradationId}\0${entry.clientDialectId}\0${entry.reportCarrierId}`;
    const approve = (approvals: readonly (typeof decision)[] | undefined) => [...(approvals ?? []), decision].sort((left, right) => key(left) < key(right) ? -1 : 1);
    own.operations = [{ ...singleWireOperation(own), fidelityAdmission: admission, reviewedDegradationApprovals: approve(singleWireOperation(own).reviewedDegradationApprovals) }];
    for (const deployment of plan.deployments) if (own.deploymentIds.includes(deployment.deploymentId)) {
      deployment.operations = deployment.operations.map((operation) => operation.operationId !== singleWireOperation(own).operationId ? operation
        : { ...operation, reviewedDegradationApprovals: approve(operation.reviewedDegradationApprovals),
          fidelityAdmission: { ...operation.fidelityAdmission, degradationDecisions: [...operation.fidelityAdmission.degradationDecisions, decision] } });
    }
    const { clientDialectId: _d, reportCarrierId: _c, ...rule } = decision;
    const ref = plan.deployments.find((deployment) => own.deploymentIds.includes(deployment.deploymentId))!;
    const adapters: typeof REGISTRIES.adapters = { ...REGISTRIES.adapters, get(id) {
      const implementation = REGISTRIES.adapters.get(id);
      if (implementation === undefined || id !== ref.trustedImplementationId) return implementation;
      return { ...implementation, manifests: implementation.manifests.map((manifest) => manifest.adapterId !== ref.adapterManifestRef.adapterId ? manifest : { ...manifest,
        operations: manifest.operations.map((operation) => operation.operationId !== singleWireOperation(own).operationId ? operation : { ...operation,
          degradationRules: [...operation.degradationRules, rule],
          reportCarriers: operation.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId) ? operation.reportCarriers
            : [...operation.reportCarriers, { clientDialectId: decision.clientDialectId, reportCarrierId: decision.reportCarrierId, contractVersion: 'degradation-report.v1' as const }] }) }) };
    } };
    const getUpstreamCapability = (providerApiId: string, upstreamModelId: string) => {
      const declared = REGISTRIES.behaviors.getUpstreamCapability(providerApiId, upstreamModelId);
      if (declared === undefined || providerApiId !== ref.providerApiId || upstreamModelId !== ref.upstreamModelId) return declared;
      return { ...declared, routes: declared.routes.map((route) => route.operationId !== singleWireOperation(own).operationId ? route : { ...route, degradationIds: [...route.degradationIds, decision.degradationId] }) };
    };
    const behaviors: typeof REGISTRIES.behaviors = { ...REGISTRIES.behaviors, getUpstreamCapability };
    return { plan, adapters, behaviors };
  }

  const messagesTarget = address('anthropic.messages', 'test/effort');
  async function messagesRun(table: Table, body: Record<string, unknown>, fail: readonly string[] = [], models: readonly string[] = [A, R], fidelity?: 'strict' | 'best_effort') {
    const provider = harness(Object.fromEntries(fail.map((model) => [wireModel(model), () => status(503)])));
    const decisions: FidelityDecision[] = [];
    const receipts: CompiledServingReceipt[] = [];
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    let error: unknown;
    await engine(group(models, undefined, ['anthropic.messages']), provider.fetchImpl, { modelMetadata: scores(table) }).respond(messagesTarget, fidelity === undefined ? messages(body) : { ...messages(body), fidelity }, context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
      onServingReceipt: (value: CompiledServingReceipt) => { receipts.push(value); },
    })).catch((caught: unknown) => { error = caught; });
    return { provider, decisions, receipts, error, order: outcomes.map((outcome) => outcome.modelId) };
  }

  // Copilot's shape: a manual thinking budget and no effort. A replays the native body and takes adaptive thinking only, so it refuses the budget.
  const BUDGET = { thinking: { type: 'enabled', budget_tokens: 4096 } } as const;
  const budgetRefused = (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-control-unadmitted'
    && JSON.stringify(error.publicValues) === JSON.stringify(['$.reasoning.budgetTokens']);
  const sentReasoning = (call: Call) => call.body['reasoning'] as { effort?: unknown } | undefined;

  it('ranks a member that drops a manual budget at best effort as if no reasoning control were sent, serving it at its best accepted effort with the drop disclosed', async () => {
    // R accepts low to high on Messages, so its unaccepted max 90 is not its best.
    const run = await messagesRun({ [A]: { high: 60, max: 70 }, [R]: { low: 10, high: 50, max: 90 } }, BUDGET, [], [A, R], 'best_effort');
    assert.equal(run.error, undefined);
    assert.deepEqual(run.order, [A, R].map(testModelId), 'A at its default-effort 60 is refused; R ranks at its high 50');
    assert.deepEqual(run.provider.models(), [R].map(wireModel));
    assert.deepEqual(sentReasoning(run.provider.calls[0]!), { effort: 'high' });
    assert.deepEqual(catalogueReceipt(run.receipts.at(-1)).serving.selection?.keys, { intelligence: 50 });
    assert.deepEqual(run.decisions.map((decision) => decision.degradations.map(({ code, path }) => [code, path])), [[['provider.degradation.openai.reasoning_budget_omitted', '$.reasoning.budgetTokens']]]);
    assert.deepEqual(run.decisions.map(noted), [false], 'the router set the effort');
    assert.deepEqual(run.decisions.map(selectedEffort), [[['$.reasoning.effort', 'native', 'high']]], 'and discloses the one it chose');
    // Scored only with reasoning on at no stated effort, R is sent no effort, with the note.
    const single = await messagesRun({ [A]: { high: 60 }, [R]: { default: 45 } }, BUDGET, [], [A, R], 'best_effort');
    assert.deepEqual(single.provider.models(), [R].map(wireModel));
    assert.equal(sentReasoning(single.provider.calls[0]!)?.effort, undefined);
    assert.deepEqual(single.decisions.map(noted), [true]);
    assert.deepEqual(single.decisions.map((decision) => decision.degradations.map(({ code }) => code)), [['provider.degradation.openai.reasoning_budget_omitted']]);
    // C's Messages candidate has no effort domain and drops the budget too: it is sent no effort, with the drop and the note.
    const C = 'fixture/fixture-openai-chat-only';
    const unbound = await messagesRun({ [A]: { high: 30 }, [C]: { default: 45 } }, BUDGET, [], [A, C], 'best_effort');
    assert.equal(unbound.error, undefined, String(unbound.error));
    assert.deepEqual(unbound.order, [C, A].map(testModelId));
    assert.equal(unbound.provider.calls.length, 1);
    assert.equal(sentEffort(unbound.provider.calls[0]!) ?? sentReasoning(unbound.provider.calls[0]!)?.effort, undefined);
    assert.deepEqual(unbound.decisions.map(noted), [true]);
    assert.deepEqual(unbound.decisions.map(selectedEffort), [[]], 'no effort was sent, so none was selected');
    assert.deepEqual(unbound.decisions.map((decision) => decision.degradations.map(({ code, path }) => [code, path])), [[['provider.degradation.openai.reasoning_budget_omitted', '$.reasoning.budgetTokens']]]);
    // B replays the native body and takes the budget, so it keeps the default-effort basis: its high 30, not its higher low 60.
    const B = 'fixture/fixture-anthropic-manual-budget';
    const taken = await messagesRun({ [B]: { low: 60, high: 30 }, [R]: { low: 10, high: 50 } }, BUDGET, [], [B, R], 'best_effort');
    assert.deepEqual(taken.order, [R, B].map(testModelId));
    // G's projected candidate keeps the budget, so it stays on the default-effort basis, where it has no measured score.
    const G = 'fixture/fixture-google-thinking-budget';
    const kept = await messagesRun({ [G]: { low: 10, high: 20, default: 15 }, [R]: { low: 1 } }, BUDGET, [], [G, R], 'best_effort');
    assert.deepEqual(kept.order, [testModelId(R)]);
  });

  it('still refuses a manual budget without an effort under strict, ranking no member that would have to drop it', async () => {
    const run = await messagesRun({ [A]: { high: 60, max: 70 }, [R]: { low: 10, high: 50, max: 90 } }, BUDGET, [], [A, R], 'strict');
    assert.deepEqual(run.order, [testModelId(A)], 'R needs the drop, which strict refuses, so it stays out of the default slot');
    assert.ok(budgetRefused(run.error), String(run.error));
    assert.deepEqual(run.provider.models(), []);
  });

  it('leaves adaptive thinking and requests without thinking at best effort as before, on the default slot and the native replay', async () => {
    const table: Table = { [A]: { high: 60, max: 70 }, [R]: { low: 10, high: 50, max: 90 } };
    const direct = harness();
    await engine(group([A, R], undefined, ['anthropic.messages']), direct.fetchImpl, { modelMetadata: scores({}) })
      .respond(address('anthropic.messages', A), { ...messages({ thinking: { type: 'adaptive' } }, A), fidelity: 'best_effort' }, context());
    const adaptive = await messagesRun(table, { thinking: { type: 'adaptive' } }, [], [A, R], 'best_effort');
    assert.deepEqual(adaptive.order, [testModelId(A)], 'R states no default, so it stays out though best effort would drop its adaptive mode');
    assert.deepEqual(adaptive.provider.calls[0]!.body, direct.calls[0]!.body, 'the native body reaches A unchanged');
    assert.deepEqual(catalogueReceipt(adaptive.receipts.at(-1)).serving.selection?.keys, { intelligence: 60 });
    const plain = await messagesRun(table, {}, [A], [A, R], 'best_effort');
    assert.deepEqual(plain.order, [A, R].map(testModelId), 'A at its default-effort 60, R at its best accepted 50');
    assert.deepEqual(plain.provider.models(), [A, R].map(wireModel));
    assert.deepEqual(plain.provider.calls.map((call) => sentEffort(call) ?? sentReasoning(call)?.effort), [undefined, 'high']);
  });

  it('keeps a replaying member whose Group drops the manual budget at best effort on its default-effort basis, never sending it an effort', async () => {
    // Test-owned authority: A's native Messages Group gains a reviewed budget drop, which no installed Messages adapter declares.
    const { plan, adapters, behaviors } = withReviewedDrop(group([A, R], undefined, ['anthropic.messages']), A, 'anthropic.messages', '$.reasoning.budgetTokens', R);
    const provider = harness();
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    const decisions: FidelityDecision[] = [];
    const receipts: CompiledServingReceipt[] = [];
    // A's best accepted effort (low 80) would lead; its default effort (high 40) ranks it behind R's high 50.
    const compiled = engine(plan, provider.fetchImpl, { adapters, behaviors, validate: (input) => input as CompiledProviderConfiguration, modelMetadata: scores({ [A]: { low: 80, high: 40 }, [R]: { low: 10, high: 50 } }) });
    const error = await compiled.respond(messagesTarget, { ...messages(BUDGET), fidelity: 'best_effort' }, context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
      onServingReceipt: (value: CompiledServingReceipt) => { receipts.push(value); },
    })).then(() => undefined, (caught: unknown) => caught);
    assert.equal(error, undefined, String(error));
    assert.deepEqual(outcomes.map((outcome) => outcome.modelId), [R, A].map(testModelId));
    const refused = outcomes.find((outcome) => outcome.modelId === testModelId(A))!;
    assert.equal(refused.admitted, false);
    assert.doesNotMatch(refused.reason ?? '', /ranked reasoning effort cannot preserve the native request/, 'A is never sent a ranked effort');
    assert.deepEqual(provider.models(), [R].map(wireModel), 'the native body is never altered for A, which is not dispatched');
    assert.deepEqual(catalogueReceipt(receipts.at(-1)).serving.selection?.keys, { intelligence: 50 });
    assert.deepEqual(decisions.map((decision) => decision.degradations.map(({ code }) => code)), [['provider.degradation.openai.reasoning_budget_omitted']]);
  });

  // A stated effort no ranked member can be sent: C's candidates bind no effort, R's Messages and X's Chat candidates take no none.
  const OFF_FALLBACK = { C: 'fixture/fixture-openai-chat-only' } as const;
  async function statedRun(dialect: Dialect, models: readonly string[], table: Table, request: CanonicalResponseRequest, drop?: string) {
    const provider = harness();
    const decisions: FidelityDecision[] = [];
    let outcomes: readonly CompiledModelGroupAdmission[] = [];
    const base = group(models, undefined, [dialect]);
    // X's Chat Group gains the reviewed effort drop R's Messages Group has, which no installed Chat adapter declares.
    const authority = drop === undefined ? undefined : withReviewedDrop(base, drop, dialect, '$.reasoning.effort', R);
    const compiled = engine(authority?.plan ?? base, provider.fetchImpl, { modelMetadata: scores(table),
      ...(authority === undefined ? {} : { adapters: authority.adapters, behaviors: authority.behaviors, validate: (input: unknown) => input as CompiledProviderConfiguration }) });
    const error = await compiled.respond(address(dialect, 'test/effort'), request, context({
      onModelGroupAdmission: (value: readonly CompiledModelGroupAdmission[]) => { outcomes = value; },
      onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
    })).then(() => undefined, (caught: unknown) => caught);
    const offered = compiled.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts;
    return { provider, decisions, error, offered, order: outcomes.map((outcome) => outcome.modelId) };
  }
  const canonical = (effort: string, fidelity: 'strict' | 'best_effort') => ({ model: 'test/effort', input: 'Hi', reasoning: { effort }, fidelity }) as CanonicalResponseRequest;
  const effortDrop = (decision: FidelityDecision) => decision.degradations.filter((degradation) => degradation.path === '$.reasoning.effort').map(({ code }) => code.endsWith('.reasoning_effort_omitted'));
  // No model is scored with reasoning off, and A, which accepts none, is ranked nowhere for it.
  const STATED: readonly { readonly name: string; readonly dialect: Dialect; readonly models: readonly string[]; readonly table: Table; readonly request: (fidelity: 'strict' | 'best_effort') => CanonicalResponseRequest; readonly drop?: string; readonly offered: readonly string[] }[] = [
    { name: 'Responses none', dialect: 'openai.responses', models: [A, OFF_FALLBACK.C], table: { [A]: { high: 60, max: 70 }, [OFF_FALLBACK.C]: { default: 50 } },
      request: (fidelity) => canonical('none', fidelity), offered: ['high', 'max'] },
    { name: 'Messages thinking disabled', dialect: 'anthropic.messages', models: [A, R], table: { [A]: { high: 60, max: 70 }, [R]: { low: 10, high: 50, max: 90 } },
      request: (fidelity) => ({ ...messages({ thinking: { type: 'disabled' } }), fidelity }), offered: ['low', 'high', 'max'] },
    { name: 'Chat none', dialect: 'openai.chat-completions', models: [A, X], table: { [A]: { high: 60, max: 70 }, [X]: { low: 30, high: 40 } },
      request: (fidelity) => canonical('none', fidelity), drop: X, offered: ['low', 'high', 'max'] },
  ];

  for (const entry of STATED) for (const fidelity of ['strict', 'best_effort'] as const) it(`under ${fidelity}, refuses ${entry.name} when no member ranks with thinking off`, async () => {
    const run = await statedRun(entry.dialect, entry.models, entry.table, entry.request(fidelity), entry.drop);
    assert.ok(run.error instanceof CompiledGroupError && run.error.kind === 'UnsupportedRequest' && run.error.publicReason === 'reasoning-effort-value-unadmitted'
      && JSON.stringify(run.error.publicValues) === JSON.stringify(entry.offered) && !run.error.publicFieldOmitted, String(run.error));
    assert.deepEqual(run.order, [], 'refused while ranking, before any member is admitted');
    assert.deepEqual(run.provider.calls, []);
  });

  it('never reranks an unscored fallback at a positive effort when the off slot fails', async () => {
    const B = 'fixture/fixture-anthropic-manual-budget';
    const run = await statedRun('openai.chat-completions', [R, B], { [R]: { off: 50 }, [B]: { low: 30, high: 40 } }, canonical('none', 'best_effort'), B);
    assert.deepEqual(run.order, [testModelId(R)]);
    assert.ok(run.error instanceof CompiledGroupError && run.error.publicReason === 'reasoning-effort-value-unadmitted', String(run.error));
    assert.deepEqual(run.provider.calls, []);
  });


  for (const fidelity of ['strict', 'best_effort'] as const) it(`keeps thinking disabled across a retry past an incompatible member under ${fidelity}`, async () => {
    const provider = harness({ [UPSTREAM[A]!]: () => status(503) });
    const modelMetadata = scores({ [A]: { off: 80 }, [X]: { off: 70, high: 99 }, [D]: { off: 60 } });
    await engine(group([A, X, D]), provider.fetchImpl, { modelMetadata }).respond(target, canonical('none', fidelity), context());
    assert.deepEqual(provider.models(), [UPSTREAM[A], UPSTREAM[D]]);
    assert.deepEqual(provider.calls[0]!.body['thinking'], { type: 'disabled' });
    assert.equal(sentEffort(provider.calls[1]!), 'none');
  });

  it('counts a strict-only member ranked in the slot that keeps the stated effort as serving it, adding no candidate that would drop it', async () => {
    // A's Chat candidate is strict-only and takes none; X, given the reviewed drop, would drop it at its high 40.
    const run = await statedRun('openai.chat-completions', [A, X], { [A]: { high: 60, off: 20 }, [X]: { low: 30, high: 40 } }, canonical('none', 'best_effort'), X);
    assert.equal(run.error, undefined, String(run.error));
    assert.deepEqual(run.order, [testModelId(A)], 'X is not added');
    assert.deepEqual(run.provider.calls[0]!.body['thinking'], { type: 'disabled' }, 'A is sent none, as thinking disabled');
    assert.deepEqual(run.decisions.map(effortDrop), [[]]);
  });

  it('counts a member ranked in the slot that is refused for something other than the effort as serving it, so the caller hears its refusal', async () => {
    // B ranks for thinking disabled but takes no detailed summary on Responses; G would drop none and take it.
    const G = 'fixture/fixture-google-thinking-budget';
    const request = { model: 'test/effort', input: 'Hi', reasoning: { effort: 'none', summary: 'detailed' }, fidelity: 'best_effort' } as CanonicalResponseRequest;
    const run = await statedRun('openai.responses', ['fixture/fixture-anthropic-manual-budget', G], { 'fixture/fixture-anthropic-manual-budget': { off: 40 }, [G]: { high: 70 } }, request);
    assert.ok(run.error instanceof CompiledGroupError && run.error.publicReason === 'reasoning-summary-value-unadmitted', String(run.error));
    assert.deepEqual(run.provider.calls, []);
  });

  it('rejects an off request pinned to a previous turn with only positive scores', async () => {
    const authority = withReviewedDrop(group([A, R], undefined, ['openai.responses']), R, 'openai.responses', '$.reasoning.effort', R);
    const provider = harness();
    const compiled = engine(authority.plan, provider.fetchImpl, { modelMetadata: scores({ [A]: { high: 60, max: 70 }, [R]: { low: 30, max: 50 } }),
      adapters: authority.adapters, behaviors: authority.behaviors, validate: (input: unknown) => input as CompiledProviderConfiguration });
    const at = address('openai.responses', 'test/effort');
    const decisions: FidelityDecision[] = [];
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(at, canonical('high', 'best_effort'), context({
      onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; }, onFidelityDecision: (decision: FidelityDecision) => { decisions.push(decision); },
    }));
    assert.ok(receipt);
    await assert.rejects(compiled.respond(at, canonical('none', 'best_effort'), context({ requiredServingReceipt: receipt })));
    assert.equal(provider.calls.length, 1);
    assert.deepEqual(decisions.map(effortDrop), [[]]);
  });

  it('serves minimal at best effort through the member that drops it, as its slot already ranked it, and refuses it under strict with the group refusal', async () => {
    // C binds no effort, so it ranks for an effort outside the AA vocabulary and drops it; A's domain does not take minimal.
    const table: Table = { [A]: { high: 60, max: 70 }, [OFF_FALLBACK.C]: { default: 50 } };
    const best = await statedRun('openai.responses', [A, OFF_FALLBACK.C], table, canonical('minimal', 'best_effort'));
    assert.equal(best.error, undefined, String(best.error));
    assert.deepEqual(best.order, [testModelId(OFF_FALLBACK.C)]);
    assert.equal(sentEffort(best.provider.calls[0]!) ?? sentReasoning(best.provider.calls[0]!)?.effort, undefined);
    assert.deepEqual(best.decisions.map(effortDrop), [[true]]);
    assert.deepEqual(best.decisions.map(noted), [true]);
    const strict = await statedRun('openai.responses', [A, OFF_FALLBACK.C], table, canonical('minimal', 'strict'));
    assert.ok(strict.error instanceof CompiledGroupError && strict.error.publicReason === 'reasoning-effort-value-unadmitted'
      && JSON.stringify(strict.error.publicValues) === JSON.stringify(['high', 'max']), String(strict.error));
    assert.deepEqual(strict.provider.calls, []);
  });

  it('refuses minimal on Chat with the group refusal under strict and best effort alike, since no candidate there reviews dropping it', async () => {
    // R's Chat candidate binds no effort, so it ranks for minimal; with no reviewed drop it refuses it, as A does.
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const run = await statedRun('openai.chat-completions', [A, R], { [A]: { high: 60, max: 70 }, [R]: { default: 50 } }, canonical('minimal', fidelity));
      assert.ok(run.error instanceof CompiledGroupError && run.error.kind === 'UnsupportedRequest' && run.error.publicReason === 'reasoning-effort-value-unadmitted'
        && JSON.stringify(run.error.publicValues) === JSON.stringify(['high', 'max']), `${fidelity}: ${String(run.error)}`);
      assert.deepEqual(run.order, [testModelId(R)], fidelity);
      assert.deepEqual(run.provider.calls, [], fidelity);
    }
  });


  it('keeps a member that would drop the manual budget out when it has no measured score its candidate accepts', async () => {
    // R is scored only at xhigh and max, which its Messages candidate does not accept.
    const run = await messagesRun({ [A]: { high: 60 }, [R]: { xhigh: 80, max: 90 } }, BUDGET, [], [A, R], 'best_effort');
    assert.deepEqual(run.order, [testModelId(A)]);
    assert.ok(budgetRefused(run.error), String(run.error));
    assert.deepEqual(run.provider.models(), []);
  });

  it('keeps a native Messages request without an effort byte-identical on its replaying member, ranked at the provider default effort\'s score, and leaves it out without one', async () => {
    // A replays the native body; R is projected and can be sent its best effort.
    const direct = harness();
    await engine(group([A, R], undefined, ['anthropic.messages']), direct.fetchImpl, { modelMetadata: scores({}) }).respond(address('anthropic.messages', A), messages({}, A), context());
    const atDefault = await messagesRun({ [A]: { high: 60, max: 70 }, [R]: { low: 10, high: 50 } }, {});
    assert.deepEqual(atDefault.order, [A, R].map(testModelId), 'A at its high 60, not its max 70; R at its best 50');
    assert.deepEqual(atDefault.provider.calls[0]!.body, direct.calls[0]!.body, 'the native body reaches A unchanged');
    assert.deepEqual(catalogueReceipt(atDefault.receipts.at(-1)).serving.selection?.keys, { intelligence: 60 });
    assert.deepEqual(atDefault.decisions.map(noted), [true]);
    // A has no score at the default effort, so it is out of this slot, though its max 70 would lead.
    const unscored = await messagesRun({ [A]: { low: 65, max: 70 }, [R]: { low: 10, high: 50 } }, {}, [R]);
    assert.deepEqual(unscored.order, [testModelId(R)]);
    assert.deepEqual(unscored.provider.models(), [R].map(wireModel), 'A is never dispatched in this slot, even after R fails');
    assert.equal(sentEffort(unscored.provider.calls[0]!) ?? (unscored.provider.calls[0]!.body['reasoning'] as { effort?: unknown } | undefined)?.effort, 'high');
    // With A alone the slot is empty: the group exists, so it answers with the efforts it offers.
    const alone = await messagesRun({ [A]: { low: 65, max: 70 } }, {}, [], [A]);
    assert.deepEqual(alone.provider.models(), []);
    assert.ok(alone.error instanceof CompiledGroupError && alone.error.kind === 'UnsupportedRequest' && alone.error.publicReason === 'reasoning-effort-value-unadmitted'
      && JSON.stringify(alone.error.publicValues) === JSON.stringify(['low', 'max']), String(alone.error));
    assert.equal(compiledGroupPublicMessage(alone.error), 'this model serves this request only with a reasoning effort ($.reasoning.effort); send "low" or "max"');
  });

  it('ranks disabled thinking by reasoning-off scores, leaving out a member without one, and adaptive or budgeted thinking without an effort at the default effort\'s score, sending none', async () => {
    // A takes adaptive thinking, B a thinking budget; each replays the native body.
    const B = 'fixture/fixture-anthropic-manual-budget';
    const table: Table = { [A]: { high: 30, max: 70 }, [B]: { high: 30, max: 70 }, [R]: { high: 50, off: 5 } };
    for (const [thinking, member] of [[{ type: 'adaptive' }, A], [{ type: 'enabled', budget_tokens: 2048 }, B]] as const) {
      // R's codec states no default for a projected request, so R is out of this slot. Strict:
      // at R's own best-effort default, R would drop the budget and rank into it.
      const run = await messagesRun(table, { thinking }, [], [member, R], 'strict');
      assert.deepEqual(run.order, [testModelId(member)], JSON.stringify(thinking));
      assert.equal(run.error, undefined);
      assert.equal(sentEffort(run.provider.calls[0]!), undefined, 'no effort is added');
      assert.deepEqual(catalogueReceipt(run.receipts.at(-1)).serving.selection?.keys, { intelligence: 30 });
      assert.deepEqual(run.decisions.map(noted), [true]);
    }
    const disabled = await messagesRun(table, { thinking: { type: 'disabled' } });
    assert.deepEqual(disabled.order, [testModelId(R)], 'R at its reasoning-off 5; A, which has none, is out of this slot');
  });

  it('ranks a model scored with reasoning on at no stated effort and with it off at its reasoning-on score for adaptive or budgeted thinking without an effort, sending none, with the note', async () => {
    // A takes adaptive thinking, B a thinking budget; P replays too and is scored at the default effort, between the two scores.
    const B = 'fixture/fixture-anthropic-manual-budget';
    for (const [thinking, member] of [[{ type: 'adaptive' }, A], [{ type: 'enabled', budget_tokens: 2048 }, B]] as const) {
      const run = await messagesRun({ [member]: { default: 70, off: 10 }, [P]: { high: 40 } }, { thinking }, [], [member, P]);
      assert.deepEqual(run.order, [member, P].map(testModelId), `${JSON.stringify(thinking)}: the reasoning-on 70, not the reasoning-off 10`);
      assert.deepEqual(run.provider.models(), [member].map(wireModel));
      assert.equal(sentEffort(run.provider.calls[0]!), undefined, 'no effort is added');
      assert.deepEqual(catalogueReceipt(run.receipts.at(-1)).serving.selection?.keys, { intelligence: 70 });
      assert.deepEqual(run.decisions.map(noted), [true]);
    }
  });

  it('advertises none exactly when thinking disabled ranks a member, and serves it only then', async () => {
    const withOff = engine(group([A, P]), harness().fetchImpl, { modelMetadata: scores({ [A]: { low: 20, high: 40 }, [P]: { off: 62 } }) });
    assert.deepEqual(withOff.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['none', 'low', 'high']);
    assert.deepEqual(await admissionOrder(withOff, { reasoning_effort: 'none' }), [testModelId(P)]);
    const provider = harness();
    const without = engine(group([A, D]), provider.fetchImpl, { modelMetadata: scores({ [A]: { low: 20, high: 40 }, [D]: { high: 60 } }) });
    assert.deepEqual(without.modelGroups().find((row) => row.modelGroupId === 'test-effort')!.clientProfile!.reasoningEfforts, ['low', 'high']);
    await assert.rejects(() => without.respond(target, chat({ reasoning_effort: 'none' }, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
      && error.kind === 'UnsupportedRequest' && error.publicReason === 'reasoning-effort-value-unadmitted' && JSON.stringify(error.publicValues) === JSON.stringify(['low', 'high']));
    assert.deepEqual(provider.models(), []);
  });


  it('answers 404 only for a group no ranking holds a member of, which discovery lists as unavailable', async () => {
    // Every score is null or estimated, so no slot ranks either model.
    const provider = harness();
    const unscored = indexModelMetadata(syntheticModelMetadata({}, Object.fromEntries([A, D].map((model) => [testModelId(model), {
      'v-a': { effort: 'high', reasoning: true, intelligenceIndex: null },
      'v-b': { effort: 'low', reasoning: true, intelligenceIndex: { value: 90, estimated: true } },
      'v-c': { effort: null, reasoning: false, intelligenceIndex: null },
    }]))));
    const compiled = engine(group([A, D]), provider.fetchImpl, { modelMetadata: unscored });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
    assert.equal(row.available, false);
    assert.equal(row.unavailableReason, 'no-qualifying-member');
    for (const body of [{}, { reasoning_effort: 'high' }, { reasoning_effort: 'none' }]) {
      await assert.rejects(() => compiled.respond(target, chat(body, 'test/effort'), context()), (error: unknown) => error instanceof CompiledGroupError
        && error.kind === 'NotFound' && /has no qualifying member/.test(error.message), JSON.stringify(body));
    }
    assert.deepEqual(provider.models(), []);
  });


  it('judges availability by the members that can serve a ranked slot, so an unsendable reasoning-off member never makes the group discoverable', async () => {
    // A ranks at high but is not credential-ready; R is ready, but ranks only with reasoning off and its Chat candidate cannot be sent none.
    const provider = harness();
    const compiled = engine(group([A, R]), provider.fetchImpl, { modelMetadata: scores({ [A]: { high: 40 }, [R]: { max: 90, off: 50 } }),
      isReady: (deploymentId) => !deploymentId.includes(wireModel(A)) });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
    assert.equal(row.available, false);
    assert.equal(row.unavailableReason, 'no-ready-candidate');
    assert.deepEqual(row.clientProfile!.reasoningEfforts, ['high']);
    // The route plan both hosts list from: the gateway's discovery, and the Worker's inventory with its availability.
    const plan = new DialectRoutePlan(Object.assign(compiled, { mode: 'compiled' as const }), new DialectRouteTable([openAiChatDialectBinding()]));
    assert.deepEqual(plan.modelGroupDiscovery().filter((entry) => entry.modelGroupId === 'test-effort'), []);
    assert.deepEqual(plan.modelGroupInventory().filter((entry) => entry.modelGroupId === 'test-effort').map((entry) => [entry.gatewayStatus, entry.available]), [['routeable', false]]);
    assert.deepEqual(provider.models(), []);
  });

  function multiHostEffortPlan() {
    const model = 'fixture/fixture-multi-host';
    const dialect = 'openai.chat-completions';
    const groupId = memberGroup(model, dialect);
    const plan = modelGroupPlan([{ modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models: [model], dialects: [dialect] }], (tenant) => {
      const source = tenant.deploymentGroups.find((entry) => entry.groupId === memberGroup(D, dialect))!;
      const effort = source.behaviorSelections.find((entry) => entry.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.effort'))!;
      return { ...tenant, deploymentGroups: tenant.deploymentGroups.map((entry) => entry.groupId === groupId
        ? { ...entry, behaviorSelections: entry.behaviorSelections.map((selection) => selection.behaviorContractId === effort.behaviorContractId ? effort : selection) }
        : entry) };
    });
    const capable = plan.deployments.find((entry) => entry.upstreamModelId === UPSTREAM[D])!;
    return { plan, model, capable };
  }

  it('advertises an output budget the ranked effort can actually serve', async () => {
    const { plan, model, capable } = multiHostEffortPlan();
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(plan);
    for (const deployment of body.deployments) {
      deployment.limits.maxOutputTokens = deployment.deploymentId === capable.deploymentId ? 2048 : 4096;
    }
    const config = sealArtifact('compiled-provider-configuration.v1', body);
    const provider = harness();
    const metadata = scores({ [model]: { high: 70, max: 95 } });
    const compiled = engine(config, provider.fetchImpl, { modelMetadata: metadata });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
    assert.equal(row.clientProfile!.maxOutputTokens, 2048);
    assert.equal(compiled.routes().modelGroups.find((entry) => entry.modelGroupId === 'test-effort')!.clientProfile!.maxOutputTokens, 2048);
    assert.equal(compiled.all().find((entry) => entry.publicModelId === model)!.clientProfile!.maxOutputTokens, 4096);
    await compiled.respond(target, chat({ max_tokens: row.clientProfile!.maxOutputTokens }, target.publicModelId), context());
    assert.deepEqual(provider.calls.map(sentEffort), ['max']);
    await assert.rejects(() => compiled.respond(target, chat({ max_tokens: 4096 }, target.publicModelId), context()));
    assert.equal(provider.calls.length, 1);
    const other = engine(config, provider.fetchImpl, { modelMetadata: metadata, isReady: (id) => id !== capable.deploymentId });
    assert.equal(other.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!.clientProfile!.maxOutputTokens, 4096);
  });

  it('ranks a measured effort on the enabled deployment and preserves it across a retry', async () => {
    const { plan, model, capable } = multiHostEffortPlan();
    const metadata = scores({ [model]: { max: 95 } });
    for (const enabled of [true, false]) {
      const provider = harness();
      const compiled = engine(plan, provider.fetchImpl, { modelMetadata: metadata, isReady: (id) => (id === capable.deploymentId) === enabled });
      const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
      assert.equal(row.available, enabled);
      if (enabled) {
        await compiled.respond(target, chat({}, target.publicModelId), context());
        assert.deepEqual(provider.calls.map(sentEffort), ['max']);
      } else {
        await assert.rejects(() => compiled.respond(target, chat({}, target.publicModelId), context()));
        assert.deepEqual(provider.calls, []);
      }
    }
    const lower = harness();
    const lowerScore = engine(plan, lower.fetchImpl, {
      modelMetadata: scores({ [model]: { high: 70, max: 95 } }),
      isReady: (id) => id !== capable.deploymentId,
    });
    await lowerScore.respond(target, chat({}, target.publicModelId), context());
    assert.deepEqual(lower.calls.map(sentEffort), ['high']);

    for (const controls of [{}, { reasoning_effort: 'max' }]) {
      const failing = harness({ [capable.upstreamModelId]: () => status(503) });
      const compiled = engine(plan, failing.fetchImpl, { modelMetadata: metadata });
      await assert.rejects(() => compiled.respond(target, chat(controls, target.publicModelId), context()));
      assert.ok(failing.calls.length > 0);
      assert.ok(failing.models().every((id) => id === capable.upstreamModelId));
      assert.ok(failing.calls.every((call) => sentEffort(call) === 'max'));
    }
  });

  it('lists a reasoning-off router only where an available deployment can send none', async () => {
    const { plan, model, capable } = multiHostEffortPlan();
    const metadata = scores({ [model]: { xhigh: 95, off: 80 } });
    for (const enabled of [true, false]) {
      const provider = harness();
      const compiled = engine(plan, provider.fetchImpl, { modelMetadata: metadata, isReady: (id) => (id === capable.deploymentId) === enabled });
      const row = compiled.modelGroups().find((entry) => entry.modelGroupId === 'test-effort')!;
      assert.equal(row.available, enabled);
      if (enabled) {
        assert.deepEqual(row.clientProfile!.reasoningEfforts, ['none']);
        await compiled.respond(target, chat({}, target.publicModelId), context());
        await compiled.respond(target, chat({ reasoning_effort: 'none' }, target.publicModelId), context());
        await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'high' }, target.publicModelId), context()),
          (error: unknown) => error instanceof CompiledGroupError && error.kind === 'UnsupportedRequest');
        assert.deepEqual(provider.models(), [capable.upstreamModelId, capable.upstreamModelId]);
        assert.deepEqual(provider.calls.map(sentEffort), ['none', 'none']);
      } else {
        await assert.rejects(() => compiled.respond(target, chat({}, target.publicModelId), context()));
        assert.deepEqual(provider.calls, []);
      }
    }
  });

  it('selects the verified off switch for a Messages turn projected onto a Chat deployment', async () => {
    const dialect = 'anthropic.messages' as const;
    const plan = modelGroupPlan([{ modelGroupId: 'test-effort', publicModelId: 'test/effort', ranking: 'quality', models: [D], dialects: ['openai.chat-completions'] }], (tenant) => {
      const template = tenant.deploymentGroups.find((g) => g.clientDialectId === dialect)!;
      const deploymentGroups = tenant.deploymentGroups.map((group) => group.groupId === memberGroup(D, 'openai.chat-completions')
        ? { ...group, clientDialectId: dialect, projectionContractRef: template.projectionContractRef } : group);
      const modelGroups = tenant.modelGroups!.map((group) => ({
        ...group,
        models: group.models.map((member) => ({
          ...member, deploymentGroups: member.deploymentGroups.map((binding) => ({ ...binding, clientDialectId: dialect })),
        })),
      }));
      return { ...tenant, deploymentGroups, modelGroups };
    });
    const provider = harness();
    const compiled = engine(plan, provider.fetchImpl, { modelMetadata: scores({ [D]: { xhigh: 95, off: 75 } }) });
    await compiled.respond(messagesTarget, messages({}), context());
    assert.deepEqual(provider.models(), [UPSTREAM[D]]);
    assert.equal(sentEffort(provider.calls[0]!), 'none');
  });

  it('keeps reasoning disabled on an unfiltered router when a tool result pins its only ready member', async () => {
    const provider = harness({ [UPSTREAM[D]!]: (call, index) => index === 0 ? Response.json(toolCall('call_ranked_off')) : success(call) });
    const compiled = engine(group([D, A]), provider.fetchImpl, { modelMetadata: scores({ [D]: { xhigh: 95, off: 90 }, [A]: { high: 40 } }),
      isReady: (id) => !id.includes(wireModel(A)) });
    const first = chat({ tools: TOOLS }, target.publicModelId);
    await compiled.respond(target, first, context());
    const second = chat({ tools: TOOLS, messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_ranked_off', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_ranked_off', content: 'result' },
    ] }, target.publicModelId);
    await compiled.respond(target, second, context());
    assert.deepEqual(provider.calls.map(sentEffort), ['none', 'none']);
  });

  it('keeps the normal ranking when another ready model qualifies without disabling reasoning', async () => {
    const provider = harness();
    const compiled = engine(group([D, A]), provider.fetchImpl, { modelMetadata: scores({ [D]: { xhigh: 95, off: 90 }, [A]: { high: 40 } }) });
    await compiled.respond(target, chat({}, target.publicModelId), context());
    assert.deepEqual(provider.models(), [UPSTREAM[A]]);
    assert.equal(sentEffort(provider.calls[0]!), 'high');
  });

  it('keeps a continuation on its pinned member when the request\'s slot ranks no member', async () => {
    const provider = harness();
    const compiled = engine(group([X, D]), provider.fetchImpl, { modelMetadata: scores({ [X]: { high: 50, xhigh: 60, max: 95 }, [D]: { xhigh: 99 } }) });
    let receipt: CompiledServingReceipt | undefined;
    await compiled.respond(target, chat({ reasoning_effort: 'high' }, 'test/effort'), context({ onServingReceipt: (value: CompiledServingReceipt) => { receipt = value; } }));
    assert.ok(receipt);
    // Unpinned, low ranks no member and is refused.
    await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'low' }, 'test/effort'), context()),
      (error: unknown) => error instanceof CompiledGroupError && error.publicReason === 'reasoning-effort-value-unadmitted');
    await compiled.respond(target, chat({ reasoning_effort: 'low' }, 'test/effort'), context({ requiredServingReceipt: receipt }));
    assert.deepEqual(provider.models(), [UPSTREAM[X], UPSTREAM[X]]);
    assert.deepEqual(provider.calls.map(sentEffort), ['high', 'low']);
    // A pinned turn its member cannot take keeps that member's own refusal, not the group's.
    await assert.rejects(() => compiled.respond(target, chat({ reasoning_effort: 'max' }, 'test/effort'), context({ requiredServingReceipt: receipt })), (error: unknown) => error instanceof CompiledGroupError
      && error.publicReason === 'reasoning-effort-value-unadmitted' && /: Group \S+ rejects behavior parameter reasoning\.effort$/.test(error.message));
    assert.equal(provider.calls.length, 2);
  });


});

describe('foreign router members', () => {
  // An invented second authority under its own tenant, owning one Group copied
  // from the test catalogue under new ids, with its own ports.
  const OWNER_TENANT = 'invented-owner';
  const OWNED_ADDRESS = 'invented/owned-model';
  const OWNED_GROUP = 'invented-owned-group';
  const OWNED_DEPLOYMENT = 'invented-owned-deployment';
  const CATALOGUE_MEMBER = 'fixture/fixture-openai-chat-none-tools';
  const OWNED_SOURCE = 'fixture/fixture-deepinfra-chat';
  const ROUTER = { modelGroupId: 'test-foreign', publicModelId: 'test/foreign', dialects: ['openai.chat-completions'] as const };
  const target = address('openai.chat-completions', ROUTER.publicModelId);
  const failure = () => Response.json({ error: { type: 'server_error', message: 'overloaded' } }, { status: 503 });

  const ODD_ADDRESS = 'invented/odd-model';
  const ODD_GROUP = 'invented-odd-group';

  /** The owner's plan; `odd` adds a second Group whose projection no catalogue Group shares. */
  function ownerPlan(options: { readonly unlisted?: boolean; readonly odd?: boolean; readonly source?: string; readonly dialect?: Dialect; readonly backup?: boolean; readonly fallbackTarget?: string; readonly nativeBatch?: boolean } = {}): CompiledProviderConfiguration {
    const { revision: _revision, contentDigest: _digest, modelGroups: _routers, ...tenant } = testArtifact('tenant.v1.json') as TenantConfiguration;
    const source = tenant.deploymentGroups.find((group) => group.groupId === memberGroup(options.source ?? OWNED_SOURCE, options.dialect ?? 'openai.chat-completions'))!;
    const deployment = tenant.deployments.find((entry) => entry.deploymentId === source.deploymentIds[0])!;
    const owned = { ...deployment, deploymentId: OWNED_DEPLOYMENT };
    const targetSource = options.fallbackTarget === undefined ? undefined : tenant.deploymentGroups.find((group) => group.groupId === memberGroup(options.fallbackTarget!, options.dialect ?? 'openai.chat-completions'))!;
    const target = targetSource === undefined ? [] : [{ ...tenant.deployments.find((entry) => entry.deploymentId === targetSource.deploymentIds[0])!, deploymentId: 'invented-target-deployment' }];
    const plan = reviewedValidator.validate(compileProviderConfiguration({
      catalogue: testArtifact('catalogue.v1.json') as CatalogueArtifact,
      tenantConfiguration: sealArtifact('tenant-configuration.v1', {
        ...tenant, tenantId: OWNER_TENANT,
        providerTenants: tenant.providerTenants.filter((entry) => entry.providerTenantId === deployment.providerTenantId),
        deployments: [owned, ...target, ...(options.odd === true ? [{ ...deployment, deploymentId: 'invented-odd-deployment' }] : [])],
        deploymentGroups: [
          ...(options.backup === true ? [{ ...source, groupId: 'invented-backup-group', publicModelId: 'custom/invented-backup', deploymentIds: [OWNED_DEPLOYMENT], discovery: { listed: false } }] : []),
          ...(targetSource === undefined ? [] : [{ ...targetSource, groupId: 'invented-target-group', publicModelId: 'custom/invented-target', deploymentIds: ['invented-target-deployment'] }]),
          { ...source, groupId: OWNED_GROUP, publicModelId: OWNED_ADDRESS, deploymentIds: [OWNED_DEPLOYMENT],
          ...(options.backup === true ? { routing: { ...source.routing, maxRequestNativeAttempts: 2, fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: ['invented-backup-group'] }] } } : {}),
          ...(options.unlisted === true ? { discovery: { ...source.discovery, listed: !source.discovery.listed } } : {}) },
          ...(options.odd === true ? [{ ...source, groupId: ODD_GROUP, publicModelId: ODD_ADDRESS, deploymentIds: ['invented-odd-deployment'] }] : [])],
      }),
      adapterRegistry: testArtifact('adapter-registry.v1.json'),
      behaviorContractRegistry: testArtifact('behavior-contract-registry.v1.json'),
      projectionContractRegistry: testArtifact('projection-contract-registry.v1.json'),
      routingStrategyRegistry: testArtifact('routing-strategy-registry.v1.json'),
    }));
    if (options.nativeBatch === true) {
      const { revision: _batchSeal, contentDigest: _batchDigest, ...batchable } = plan;
      return sealArtifact('compiled-provider-configuration.v1', { ...batchable, deployments: batchable.deployments.map((entry) => ({ ...entry, nativeBatch: { status: 'supported' as const, sourceUrls: ['https://evidence.invalid/batch'] } })) });
    }
    if (options.odd !== true) return plan;
    const { revision: _sealed, contentDigest: _sealedDigest, ...body } = structuredClone(plan);
    for (const group of body.deploymentGroups) if (group.groupId === ODD_GROUP) group.projectionContract = { ...group.projectionContract, requestContractId: 'invented.request.v1' };
    const odd = sealArtifact('compiled-provider-configuration.v1', body);
    ODD_SOURCES.set(odd, plan);
    return odd;
  }
  // No test catalogue Group projects a dialect differently, so the odd plan stands in for an owner whose projection does: it is validated as its source, and its projection is not checked.
  const ODD_SOURCES = new WeakMap<object, CompiledProviderConfiguration>();
  const OWNER_PLAN = ownerPlan();
  const OWNED_UPSTREAM = OWNER_PLAN.deployments[0]!.upstreamModelId;
  const OWNED_MODEL = OWNER_PLAN.deploymentGroups[0]!.canonicalModelId;

  // The fixture registries admit the reviewed tenant only; the owner reuses their structural checks.
  const ownerComposition = {
    ...REGISTRIES,
    validator: { validate: (input: unknown, authority?: Parameters<typeof reviewedValidator.validate>[1]) => {
      const source = typeof input === 'object' && input !== null ? ODD_SOURCES.get(input) : undefined;
      if (source === undefined) return reviewedValidator.validate(input, authority);
      reviewedValidator.validate(source, authority);
      return input as CompiledProviderConfiguration;
    } },
    adapters: {
      adapterRegistryContentDigest: REGISTRIES.adapters.adapterRegistryContentDigest,
      get: (id: string) => {
        const base = REGISTRIES.adapters.get(id);
        return base === undefined ? undefined : {
          implementationId: base.implementationId, providerId: base.providerId, manifests: base.manifests,
          assertBinding: (identity: Parameters<typeof base.assertBinding>[0]) => base.assertBinding({ ...identity, tenantId: 'production' }),
          resolveRequestGuard: (...args: Parameters<typeof base.resolveRequestGuard>) => base.resolveRequestGuard(...args),
          resolveChatControlApplicability: (...args: Parameters<typeof base.resolveChatControlApplicability>) => base.resolveChatControlApplicability(...args),
          createProvider: (input: Parameters<typeof base.createProvider>[0]) => base.createProvider(input),
        };
      },
    },
    projections: {
      projectionRegistryContentDigest: REGISTRIES.projections.projectionRegistryContentDigest,
      get: (id: string, version: string) => {
        const base = REGISTRIES.projections.get(id, version);
        return base === undefined ? undefined : {
          implementationId: base.implementationId, implementationVersion: base.implementationVersion,
          assertProjection: (input: Parameters<typeof base.assertProjection>[0]) => input.group.groupId === ODD_GROUP ? undefined : base.assertProjection({ ...input, tenantId: 'production' }),
          prepareCanonicalRequest: (input: Parameters<typeof base.prepareCanonicalRequest>[0]) => base.prepareCanonicalRequest(input),
          admitFidelity: (input: Parameters<typeof base.admitFidelity>[0]) => base.admitFidelity(input),
          createStreamProjection: (input: Parameters<typeof base.createStreamProjection>[0]) => base.createStreamProjection(input),
        };
      },
    },
  };

  interface Setup {
    readonly position?: number;
    readonly ranking?: ModelGroupSpec['ranking'];
    readonly modelMetadata?: TrustedModelMetadata;
    readonly members?: CompiledForeignMembers['routers'][number]['members'];
    readonly reviewed?: Readonly<Record<string, Responder>>;
    readonly owned?: Readonly<Record<string, Responder>>;
    readonly member?: string;
    readonly catalogue?: readonly string[];
    readonly routerPorts?: Pick<CompiledEnginePorts, 'continuationStore' | 'leaseTtlMs' | 'continuationStorageTtlMs' | 'now' | 'randomUuid'>;
    readonly ownerPlan?: CompiledProviderConfiguration;
    readonly ownerPorts?: Partial<Pick<CompiledEnginePorts, 'authentication' | 'continuationStore' | 'fetchImpl'>>;
    readonly routerAuthentication?: CompiledAuthenticationResolver;
    /** The client dialect the router is addressed on; Chat Completions by default. */
    readonly dialect?: Dialect;
    /** More routers, each with one catalogue member and these foreign ones. */
    readonly routers?: readonly { readonly modelGroupId: string; readonly publicModelId: string; readonly model: string; readonly members: CompiledForeignMembers['routers'][number]['members'] }[];
  }

  function setup(options: Setup = {}) {
    const reviewedProvider = harness(options.reviewed);
    const ownedProvider = harness(options.owned);
    // Each side answers only for its own tenant, so a member dispatched on the router's ports fails.
    const owner = createEngine({ mode: 'compiled', compiled: { input: options.ownerPlan ?? OWNER_PLAN, composition: ownerComposition, ports: {
      authentication: testStaticAuthentication(undefined, ({ tenantId }) => tenantId === OWNER_TENANT),
      continuationStore: createInMemoryContinuationLeaseStore(),
      fetchImpl: ownedProvider.fetchImpl,
      ...options.ownerPorts,
    } } });
    const routerStore = options.routerPorts?.continuationStore ?? createInMemoryContinuationLeaseStore();
    const extra = options.routers ?? [];
    const dialect = options.dialect ?? 'openai.chat-completions';
    const plan = modelGroupPlan([{ ...ROUTER, dialects: [dialect], models: options.catalogue ?? [options.member ?? CATALOGUE_MEMBER], ...(options.ranking === undefined ? {} : { ranking: options.ranking }) },
      ...extra.map((router) => ({ modelGroupId: router.modelGroupId, publicModelId: router.publicModelId, dialects: [dialect], models: [router.model] }))]);
    const compiled = createEngine({ mode: 'compiled', compiled: {
      input: plan,
      composition: {
        adapters: REGISTRIES.adapters, projections: REGISTRIES.projections, routingStrategies: REGISTRIES.routingStrategies,
        behaviors: REGISTRIES.behaviors, modelGroupStrategies: REGISTRIES.modelGroupStrategies, validator: reviewedValidator,
        ...(options.modelMetadata === undefined ? {} : { modelMetadata: options.modelMetadata }),
      },
      ports: {
        authentication: options.routerAuthentication ?? testStaticAuthentication(undefined, ({ tenantId }) => tenantId === 'production'),
        continuationStore: routerStore,
        fetchImpl: reviewedProvider.fetchImpl,
        ...options.routerPorts,
      },
      foreignMembers: {
        owner,
        routers: [{ modelGroupId: ROUTER.modelGroupId, clientDialectId: dialect, maxRequestNativeAttempts: 2,
          members: options.members ?? [{ position: options.position ?? 1, publicModelId: OWNED_ADDRESS }] },
        ...extra.map((router) => ({ modelGroupId: router.modelGroupId, clientDialectId: dialect, members: router.members }))],
      },
    } });
    return { compiled, owner, reviewedProvider, ownedProvider, routerStore };
  }

  async function run(compiled: CompiledEngine, stream: boolean, extra: Record<string, unknown> = {}) {
    const receipts: CompiledServingReceipt[] = [];
    const admissions: (readonly CompiledModelGroupAdmission[])[] = [];
    const execution = context({ onServingReceipt: (receipt: CompiledServingReceipt) => { receipts.push(receipt); },
      onModelGroupAdmission: (outcomes: readonly CompiledModelGroupAdmission[]) => { admissions.push(outcomes); }, ...extra });
    const request = chat({ stream }, ROUTER.publicModelId);
    if (stream) for await (const _packet of compiled.streamProjected(target, request, execution)) { /* drain */ }
    else await compiled.respond(target, request, execution);
    return { receipt: catalogueReceipt(receipts.at(-1)), admissions };
  }

  for (const stream of [false, true]) {
    it(`falls back from a failing catalogue member to the foreign member, on the owner's ports, stream=${stream}`, async () => {
      const { compiled, owner, reviewedProvider, ownedProvider } = setup({ reviewed: { [wireModel(CATALOGUE_MEMBER)]: failure } });
      const { receipt } = await run(compiled, stream);
      assert.deepEqual(reviewedProvider.models(), [wireModel(CATALOGUE_MEMBER)]);
      assert.deepEqual(ownedProvider.models(), [OWNED_UPSTREAM]);
      assert.deepEqual(receipt.authority, { tenantId: 'production', configurationRevision: compiled.configurationIdentity().configurationRevision,
        configurationContentDigest: `${compiled.configurationIdentity().configurationContentDigest}+${owner.configurationIdentity().configurationContentDigest}` });
      assert.deepEqual([receipt.root.groupId, receipt.root.publicModelId], [OWNED_GROUP, ROUTER.publicModelId]);
      assert.deepEqual([receipt.serving.modelGroupId, receipt.serving.groupId, receipt.serving.deploymentId], [ROUTER.modelGroupId, OWNED_GROUP, OWNED_DEPLOYMENT]);
      assert.deepEqual(receipt.serving.selection?.attempts, [
        { model: testModelId(CATALOGUE_MEMBER), result: 'failed:provider-unavailable' }, { model: OWNED_MODEL, result: 'served' },
      ]);
      assert.equal(receipt.serving.selection?.position, 2);
    });

    it(`falls back from a failing foreign member to the catalogue member, stream=${stream}`, async () => {
      const { compiled, reviewedProvider, ownedProvider } = setup({ position: 0, owned: { [OWNED_UPSTREAM]: failure } });
      const { receipt } = await run(compiled, stream);
      assert.deepEqual(ownedProvider.models(), [OWNED_UPSTREAM]);
      assert.deepEqual(reviewedProvider.models(), [wireModel(CATALOGUE_MEMBER)]);
      assert.equal(receipt.serving.groupId, memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'));
      assert.deepEqual(receipt.serving.selection?.attempts?.map((attempt) => attempt.result), ['failed:provider-unavailable', 'served']);
    });
  }



  it('leaves the foreign member out of a price ranking for want of a catalogue price, and serves the catalogue member', async () => {
    // Every endpoint the catalogue knows is priced, the copied one included: only its owner keeps it unpriced.
    const { compiled, reviewedProvider, ownedProvider } = setup({ position: 0, ranking: 'cost', modelMetadata: metadata(() => ({ input: 1, output: 1 })) });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === ROUTER.modelGroupId)!;
    const explained = row.strategyExplanation?.members.filter((member) => member.model === OWNED_MODEL);
    assert.equal(explained?.length, 1);
    assert.ok(explained[0]!.outcome === 'excluded' && explained[0]!.reason === 'missing-fact');
    assert.deepEqual([explained[0]!.fact, explained[0]!.detail], ['price', 'missing-price']);
    assert.deepEqual(row.foreignMembers, [{ publicModelId: OWNED_ADDRESS, groupId: OWNED_GROUP, available: false, reason: 'strategy-missing-fact' }]);
    const { receipt } = await run(compiled, false);
    assert.deepEqual(reviewedProvider.models(), [wireModel(CATALOGUE_MEMBER)]);
    assert.deepEqual(ownedProvider.models(), []);
    assert.equal(receipt.serving.groupId, memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'));
  });



  it('times a foreign tool turn\'s lease by the router\'s ports, not the owner\'s', async () => {
    const toolCall = { id: 'chatcmpl-owned', object: 'chat.completion', created: 1, model: 'upstream',
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_owned', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] } }],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } };
    const member = 'fixture/fixture-openai-chat-only';
    const ttl = 12_345;
    const store = createInMemoryContinuationLeaseStore();
    const leases: { createdAt: number; expiresAt: number }[] = [];
    const routerStore: typeof store = { ...store, put: async (lease) => { leases.push({ createdAt: lease.createdAt, expiresAt: lease.expiresAt }); return store.put(lease); },
      resolve: (lookup) => store.resolve(lookup), consume: (lookup) => store.consume(lookup) };
    const { compiled } = setup({ member, position: 0, routerPorts: { continuationStore: routerStore, leaseTtlMs: ttl, continuationStorageTtlMs: ttl,
      now: () => 1_000_000, randomUuid: () => '00000000-0000-4000-8000-00000000abcd' },
      owned: { [OWNED_UPSTREAM]: () => Response.json(toolCall) } });
    await compiled.respond(target, chat({ tools: TOOLS }, ROUTER.publicModelId), context());
    assert.ok(leases.length > 0, 'the tool turn leases its call');
    for (const lease of leases) assert.deepEqual(lease, { createdAt: 1_000_000, expiresAt: 1_000_000 + ttl });
  });

  describe('a Gemini-hosted foreign member', () => {
    const geminiSetup = (dialect: Dialect, reply: unknown, stream: boolean) => {
      const plan = ownerPlan({ source: 'fixture/fixture-google-thinking-budget', dialect });
      const upstream = plan.deployments[0]!.upstreamModelId;
      return setup({ position: 0, dialect, ownerPlan: plan, owned: { [upstream]: (call, index) => (index > 0 ? success(call)
        : stream ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }) : Response.json(reply)) } });
    };

    for (const stream of [false, true]) {
      for (const dialect of ['openai.chat-completions', 'anthropic.messages'] as const) {
        it(`has its tool turn held and restored by the router's custody, ${dialect}, stream=${stream}`, async () => {
          const { compiled, reviewedProvider, ownedProvider } = geminiSetup(dialect, GEMINI_TOOL_CALL, stream);
          const routed = address(dialect, ROUTER.publicModelId);
          const storage = custodyStore();
          const receipts: CompiledServingReceipt[] = [];
          const execution = () => ({ ...storage.context(), onServingReceipt: (receipt: CompiledServingReceipt) => { receipts.push(receipt); } });
          const request = (echoed?: string): CanonicalResponseRequest => dialect === 'anthropic.messages'
            ? decodeCompiledAnthropicRequest({ model: ROUTER.publicModelId, max_tokens: 2048, stream,
              tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
              messages: [{ role: 'user', content: 'Hi' }, ...(echoed === undefined ? [] : [
                { role: 'assistant', content: [{ type: 'tool_use', id: echoed, name: 'lookup', input: { city: 'Paris' } }] },
                { role: 'user', content: [{ type: 'tool_result', tool_use_id: echoed, content: 'sunny' }] },
              ])] }, MESSAGES_ASSOCIATION, new Headers())
            : chat({ stream, tools: TOOLS, messages: [{ role: 'user', content: 'Hi' }, ...(echoed === undefined ? [] : [
              { role: 'assistant', content: null, tool_calls: [{ id: echoed, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
              { role: 'tool', tool_call_id: echoed, content: 'sunny' },
            ])] }, ROUTER.publicModelId);
          const serve = async (body: CanonicalResponseRequest): Promise<string> => {
            if (!stream) return JSON.stringify((await compiled.respondProjected(routed, body, execution())).publicResult);
            const events: unknown[] = [];
            for await (const packet of compiled.streamProjected(routed, body, execution())) events.push(...packet.publicEvents);
            return JSON.stringify(events);
          };

          const handle = /tokedex_public_tool_[0-9a-f-]{36}_0/u.exec(await serve(request()))?.[0];
          assert.ok(handle !== undefined, 'the caller receives a public tool handle');
          assert.equal(storage.commits(), 1);
          assert.equal(catalogueReceipt(receipts.at(-1)).authority.tenantId, 'production');
          await serve(request(handle));
          assert.equal(ownedProvider.calls.length, 2);
          assert.match(JSON.stringify(ownedProvider.calls.at(-1)!.body), /SIG_GEMINI==/u, 'the signed call is restored from custody');
          assert.deepEqual(reviewedProvider.models(), []);
        });
      }
    }

    it('has its stored Responses stream resumed through the router', async () => {
      const { compiled, ownedProvider } = geminiSetup('openai.responses', GOOGLE_RESPONSE, true);
      const routed = address('openai.responses', ROUTER.publicModelId);
      const store = createInMemoryResponseContinuationStore();
      const now = () => Date.now();
      const reservationExpiresAt = now() + 60_000;
      const reservation = await store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: MAX_RESPONSE_CONTINUATION_RECORD_BYTES, expiresAt: reservationExpiresAt });
      const request: CanonicalResponseRequest = { model: ROUTER.publicModelId, input: [{ type: 'message', role: 'user', content: 'Hi' }], stream: true };
      let responseId: string | undefined;
      for await (const packet of compiled.streamProjected(routed, request, context({
        canonicalHistoryStorage: { ownerKey: 'owner-a', reservation, now, ttlMs: 60_000, reservationExpiresAt },
      }))) if (packet.event.event.type === 'response.completed') responseId = packet.event.event.response.id;
      assert.ok(responseId !== undefined);

      const modelGroup = compiled.modelGroups().find((entry) => entry.modelGroupId === ROUTER.modelGroupId)!;
      const root = continuationRoot({ kind: 'model-group', modelGroup, candidates: modelGroup.foreignCandidates! });
      const prior = canonicalResponseHistory(await store.get(responseId, 'owner-a'), now, 'owner-a', root, responseId);
      assert.ok(prior !== undefined, 'previous_response_id finds the turn under the router');
      await compiled.respondProjected(routed, { ...request, stream: false, input: [...prior.history, { type: 'message', role: 'user', content: 'Again' }] },
        context({ requiredServingReceipt: prior.receipt }));
      assert.equal(ownedProvider.calls.length, 2);
      assert.match(JSON.stringify(ownedProvider.calls.at(-1)!.body), /Hello from Google/u);
    });
  });

  it('refuses a turn pinned under a router once its owner\'s authority changes', async () => {
    const notFound = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound';
    const pinned = async (failing: 'reviewed' | 'owned') => {
      const responders = { [failing]: { [failing === 'reviewed' ? wireModel(CATALOGUE_MEMBER) : OWNED_UPSTREAM]: failure } };
      return (await run(setup({ position: failing === 'reviewed' ? 1 : 0, ...responders }).compiled, false)).receipt;
    };
    const foreign = await pinned('reviewed');
    const catalogue = await pinned('owned');
    assert.equal(foreign.serving.groupId, OWNED_GROUP);
    assert.equal(catalogue.serving.groupId, memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'));
    // A rebuild of the same authorities still honours the receipt.
    const same = setup({ position: 1 });
    await run(same.compiled, false, { requiredServingReceipt: foreign });
    assert.deepEqual(same.ownedProvider.models(), [OWNED_UPSTREAM]);
    const changed = setup({ ownerPlan: ownerPlan({ unlisted: true }) });
    await assert.rejects(() => run(changed.compiled, false, { requiredServingReceipt: foreign }), notFound);
    // The router's authority includes its owner's, so its catalogue-pinned turns go stale with it.
    await assert.rejects(() => run(changed.compiled, false, { requiredServingReceipt: catalogue }), notFound);
    assert.deepEqual([changed.ownedProvider.models(), changed.reviewedProvider.models()], [[], []]);
  });

  it('keeps out only the members a router cannot take, saying why', async () => {
    const other = { modelGroupId: 'test-foreign-other', publicModelId: 'test/foreign-other', model: 'fixture/fixture-openai-chat-only' };
    const { compiled, ownedProvider } = setup({
      ownerPlan: ownerPlan({ odd: true }), position: 0, reviewed: { [wireModel(CATALOGUE_MEMBER)]: failure },
      routers: [{ ...other, members: [{ position: 0, publicModelId: ODD_ADDRESS }] }],
    });
    const rows = new Map(compiled.modelGroups().map((row) => [row.modelGroupId, row]));
    assert.deepEqual(rows.get(other.modelGroupId)?.foreignMembers, [{ publicModelId: ODD_ADDRESS, available: false, reason: 'incompatible-member' }]);
    assert.deepEqual(rows.get(other.modelGroupId)?.candidateGroupIds, [memberGroup(other.model, 'openai.chat-completions')]);
    assert.deepEqual(rows.get(other.modelGroupId)?.foreignCandidates, []);
    assert.deepEqual(rows.get(ROUTER.modelGroupId)?.foreignMembers, [{ publicModelId: OWNED_ADDRESS, groupId: OWNED_GROUP, available: true }]);
    const { receipt } = await run(compiled, false);
    assert.equal(receipt.serving.groupId, OWNED_GROUP);
    assert.deepEqual(ownedProvider.models(), [OWNED_UPSTREAM]);
  });

  it('adds only the accepted members to the sealed attempt budget', () => {
    const { compiled } = setup({ members: [
      { position: 1, publicModelId: OWNED_ADDRESS }, { position: 2, publicModelId: 'invented/unqualified', unavailableReason: 'unqualified' },
    ] });
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === ROUTER.modelGroupId)!;
    // The authored budget of 2 is an upper bound; the sealed 1 plus one accepted member meets it.
    assert.equal(row.maxRequestNativeAttempts, 2);
    const none = setup({ members: [{ position: 1, publicModelId: 'invented/unqualified', unavailableReason: 'unqualified' }] }).compiled;
    assert.equal(none.modelGroups().find((entry) => entry.modelGroupId === ROUTER.modelGroupId)?.maxRequestNativeAttempts, 1);
  });

  it('skips the foreign member, with its reason, when the request excludes its provider', async () => {
    const provider = OWNER_PLAN.deployments[0]!.providerId;
    const { compiled, reviewedProvider, ownedProvider } = setup({ position: 0 });
    const { receipt, admissions } = await run(compiled, false, { excludedProviders: [provider] });
    assert.deepEqual(ownedProvider.models(), []);
    assert.deepEqual(reviewedProvider.models(), [wireModel(CATALOGUE_MEMBER)]);
    assert.equal(receipt.serving.groupId, memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'));
    assert.deepEqual(admissions.at(-1)?.map((entry) => [entry.groupId, entry.admitted, entry.code]), [
      [OWNED_GROUP, false, 'provider_excluded'], [memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'), true, undefined],
    ]);
  });

  it('leaves out, with a reason, members offered a router dialect the configuration does not author, and still serves', async () => {
    const unauthored = [
      { modelGroupId: 'test-unauthored', clientDialectId: 'openai.chat-completions', members: [{ position: 0, publicModelId: OWNED_ADDRESS }] },
      { modelGroupId: ROUTER.modelGroupId, clientDialectId: 'openai.responses', members: [{ position: 1, publicModelId: OWNED_ADDRESS }] },
    ];
    const reviewedProvider = harness();
    const owner = createEngine({ mode: 'compiled', compiled: { input: OWNER_PLAN, composition: ownerComposition, ports: {
      authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl: harness().fetchImpl,
    } } });
    const compiled = createEngine({ mode: 'compiled', compiled: {
      input: modelGroupPlan([{ ...ROUTER, models: [CATALOGUE_MEMBER] }]),
      composition: { ...REGISTRIES, validator: reviewedValidator },
      ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl: reviewedProvider.fetchImpl },
      foreignMembers: { owner, routers: unauthored },
    } });
    assert.deepEqual(compiled.unplacedForeignMembers(), unauthored.map(({ modelGroupId, clientDialectId }) => ({
      modelGroupId, clientDialectId, foreignMembers: [{ publicModelId: OWNED_ADDRESS, available: false, reason: 'router-unavailable' }],
    })));
    const row = compiled.modelGroups().find((entry) => entry.modelGroupId === ROUTER.modelGroupId);
    assert.equal(row?.foreignMembers, undefined);
    const { receipt } = await run(compiled, false);
    assert.equal(receipt.serving.groupId, memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'));
    assert.deepEqual(reviewedProvider.models(), [wireModel(CATALOGUE_MEMBER)]);
  });

  describe('what the owner supplies and what the router keeps', () => {
    type Mode = 'buffered' | 'streamed' | 'count';
    const MODES = ['buffered', 'streamed', 'count'] as const;
    const notFound = (error: unknown) => error instanceof CompiledGroupError && error.kind === 'NotFound';
    const refusedAs = (code: string) => (error: unknown) => error instanceof CompiledFidelityRefusal && error.issues[0]?.code === code;

    /** One call in one mode: its receipt and everything the caller received. */
    async function call(compiled: CompiledEngine, mode: Mode | 'native', request: CanonicalResponseRequest, extra: Record<string, unknown> = {}, dialect: Dialect = 'openai.chat-completions') {
      const receipts: CompiledServingReceipt[] = [];
      const execution = context({ ...extra, onServingReceipt: (receipt: CompiledServingReceipt) => { receipts.push(receipt); } });
      const to = address(dialect, ROUTER.publicModelId);
      const received: unknown[] = [];
      if (mode === 'count') received.push(await compiled.countTokens(to, request, execution));
      else if (mode === 'native') received.push(await compiled.respond(to, request, execution));
      else if (mode === 'buffered') received.push(await compiled.respondProjected(to, request, execution));
      else for await (const packet of compiled.streamProjected(to, { ...request, stream: true }, execution)) received.push(packet);
      return { receipt: receipts.at(-1), received };
    }

    function countedStore() {
      const backing = createInMemoryContinuationLeaseStore();
      const uses = { put: 0, resolve: 0 };
      const store: ContinuationLeaseStore = {
        put: (lease) => { uses.put += 1; return backing.put(lease); },
        resolve: (lookup) => { uses.resolve += 1; return backing.resolve(lookup); },
        consume: (lookup) => backing.consume(lookup),
      };
      return { store, uses };
    }

    const CALL_CHUNKS = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_owned', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } },
    ].map((chunk) => `data: ${JSON.stringify({ id: 'chatcmpl-owned', object: 'chat.completion.chunk', created: 1, model: 'upstream', ...chunk })}\n\n`);

    for (const mode of MODES) {
      it(`sends a tool follow-up to the owner's key and deployment, and reads its state from the router, ${mode}`, async () => {
        // A count does not open a receipt's key pin, so it can follow up on one key only.
        const keys = mode === 'count' ? ['k1'] : ['k1', 'k2'];
        const first = mode === 'count' ? 'buffered' : mode;
        const owned: TestCredentialLog = { listed: [], signed: [] };
        const routerListed: TestCredentialLog = { listed: [], signed: [] };
        const ownerStore = countedStore();
        const routerStore = countedStore();
        const { compiled, reviewedProvider, ownedProvider } = setup({
          position: 0,
          owned: { [OWNED_UPSTREAM]: (sent) => JSON.stringify(sent.body).includes('"role":"tool"') ? success(sent) : sent.body.stream !== true ? Response.json(toolCall('call_owned'))
            : new Response(`${CALL_CHUNKS.join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
          ownerPorts: {
            authentication: { ...testCandidateAuthentication(() => ({ strategy: 'rotate', keys: keys.map((candidateId) => ({ candidateId })) }), owned), credentialAffinity: () => true },
            continuationStore: ownerStore.store,
          },
          routerAuthentication: testCandidateAuthentication(() => ({ keys: [{ candidateId: 'router-key' }] }), routerListed),
          routerPorts: { continuationStore: routerStore.store },
        });
        await call(compiled, first, chat({}, ROUTER.publicModelId));
        const turn = await call(compiled, first, chat({ tools: TOOLS }, ROUTER.publicModelId));
        // Two calls took two turns of the owner's one cursor.
        assert.deepEqual(owned.signed, [`${OWNED_DEPLOYMENT}:k1`, `${OWNED_DEPLOYMENT}:${keys.at(-1)}`]);
        const receipt = catalogueReceipt(turn.receipt);
        assert.equal(receipt.authority.tenantId, 'production');
        assert.deepEqual([receipt.serving.modelGroupId, receipt.serving.groupId, receipt.serving.deploymentId], [ROUTER.modelGroupId, OWNED_GROUP, OWNED_DEPLOYMENT]);
        assert.ok(receipt.serving.credentialAffinity);
        assert.ok(routerStore.uses.put > 0);

        const before = { listed: owned.listed.length, resolved: routerStore.uses.resolve, sent: ownedProvider.calls.length };
        const followUp = await call(compiled, mode, chat({ tools: TOOLS, messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_owned', type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
          { role: 'tool', tool_call_id: 'call_owned', content: 'sunny' },
        ] }, ROUTER.publicModelId), { requiredServingReceipt: receipt });
        assert.equal(owned.listed.length, before.listed + 1, 'one call lists the owner\'s keys once');
        if (mode !== 'count') {
          // The next turn of the cursor is k1, so only the continuation can have chosen k2.
          assert.equal(owned.signed.at(-1), `${OWNED_DEPLOYMENT}:k2`);
          assert.equal(ownedProvider.calls.length, before.sent + 1);
          assert.ok(routerStore.uses.resolve > before.resolved);
          const served = catalogueReceipt(followUp.receipt);
          assert.deepEqual([served.authority, served.serving.credentialAffinity], [receipt.authority, receipt.serving.credentialAffinity]);
        }
        assert.deepEqual(ownerStore.uses, { put: 0, resolve: 0 });
        assert.deepEqual([reviewedProvider.models(), routerListed.signed], [[], []]);
        assert.ok(routerListed.listed.every(({ deploymentId }) => deploymentId !== OWNED_DEPLOYMENT), 'the router\'s host is never asked for the owner\'s keys');
      });

      it(`refuses a receipt that joins one side's candidate to the other's Group, before any call, ${mode}`, async () => {
        const receipts = await Promise.all([1, 0].map(async (position) => {
          const { compiled } = setup({ position });
          return catalogueReceipt((await call(compiled, 'buffered', chat({}, ROUTER.publicModelId))).receipt);
        }));
        const [reviewed, foreign] = receipts as [ReturnType<typeof catalogueReceipt>, ReturnType<typeof catalogueReceipt>];
        assert.deepEqual([reviewed.serving.groupId, foreign.serving.groupId], [memberGroup(CATALOGUE_MEMBER, 'openai.chat-completions'), OWNED_GROUP]);
        const { compiled, owner, reviewedProvider, ownedProvider } = setup();
        const direct = owner.configurationIdentity();
        for (const receipt of [
          { ...reviewed, serving: foreign.serving },
          { ...foreign, serving: reviewed.serving },
          { ...foreign, authority: { tenantId: OWNER_TENANT, configurationRevision: direct.configurationRevision, configurationContentDigest: direct.configurationContentDigest } },
          { ...foreign, serving: { ...foreign.serving, modelGroupId: 'test-elsewhere' } },
        ]) await assert.rejects(() => call(compiled, mode, chat({}, ROUTER.publicModelId), { requiredServingReceipt: receipt }), notFound);
        assert.deepEqual([reviewedProvider.models(), ownedProvider.models()], [[], []]);
      });

      it(`refuses a file reference that the router's account and the owner's could both hold, ${mode}`, async () => {
        const dialect = 'openai.responses';
        const catalogue = 'fixture/fixture-anthropic-twin';
        const files = { position: 0, member: catalogue, dialect, ownerPlan: ownerPlan({ source: 'fixture/fixture-openai-responses-native', dialect }) } as const;
        const ask = (provider?: string): CanonicalResponseRequest => ({ model: ROUTER.publicModelId, input: [{ type: 'message', role: 'user', content: [
          { type: 'input_text', text: 'Summarize it.' },
          ...(provider === undefined ? [] : [{ type: 'input_file', source: { type: 'file_id', fileId: 'file-fixture', mediaType: 'application/pdf', ...(provider === 'unknown' ? {} : { provider }) } }]),
        ] }] } as CanonicalResponseRequest);
        const { compiled, reviewedProvider, ownedProvider } = setup(files);
        await assert.rejects(() => call(compiled, mode, ask('unknown'), {}, dialect), refusedAs('router.file_reference.ambiguous_owner'));
        assert.deepEqual([reviewedProvider.models(), ownedProvider.models()], [[], []]);

        // The follow-up is pinned to the owner, whose own account alone would not look ambiguous.
        const { receipt } = await call(compiled, 'buffered', ask(), {}, dialect);
        assert.equal(catalogueReceipt(receipt).serving.groupId, OWNED_GROUP);
        const sent = ownedProvider.calls.length;
        await assert.rejects(() => call(compiled, mode, ask('unknown'), { requiredServingReceipt: receipt }, dialect), refusedAs('router.file_reference.ambiguous_owner'));
        await assert.rejects(() => call(compiled, mode, ask('anthropic'), { requiredServingReceipt: receipt }, dialect), refusedAs('router.file_reference.affinity_conflict'));
        assert.deepEqual([reviewedProvider.models(), ownedProvider.calls.length], [[], sent]);
      });
    }

    it('honours an owner that serves tool results only from a lease', async () => {
      const followUp = chat({ tools: TOOLS, messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_unknown', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_unknown', content: 'sunny' },
      ] }, ROUTER.publicModelId);
      for (const stream of ['buffered', 'streamed'] as const) for (const policy of [undefined, 'require-lease'] as const) {
        const { compiled, reviewedProvider, ownedProvider } = setup({ position: 0, ownerPorts: {
          authentication: { ...testStaticAuthentication(), ...(policy === undefined ? {} : { credentialAffinity: () => policy }) },
        } });
        if (policy === undefined) await call(compiled, stream, followUp);
        else await assert.rejects(() => call(compiled, stream, followUp), refusedAs('router.continuation.affinity_missing'));
        assert.deepEqual([ownedProvider.models(), reviewedProvider.models()], [policy === undefined ? [OWNED_UPSTREAM] : [], []]);
      }
    });

    const messagesRequest = (body: Record<string, unknown> = {}) => decodeCompiledAnthropicRequest({
      model: ROUTER.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], ...body,
    }, MESSAGES_ASSOCIATION, new Headers({ 'anthropic-beta': 'server-side-fallback-2026-07-01' }));
    const messagesAnswer = (model: string, content: readonly unknown[]) => () => Response.json({
      id: 'msg_owned', type: 'message', role: 'assistant', model, content, stop_reason: content.some((block) => (block as { type: string }).type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 2 },
    });
    const messagesMember = { position: 0, member: 'fixture/fixture-anthropic-adaptive', dialect: 'anthropic.messages' } as const;
    const chain = () => ownerPlan({ source: 'fixture/fixture-anthropic-named-fallback', dialect: 'anthropic.messages', fallbackTarget: 'fixture/fixture-anthropic-fallback-target' });
    const NAMED_FALLBACK = 'fixture-anthropic-named-fallback';
    const unrestricted = { exposureScope: { kind: 'unrestricted' } };

    it('counts natively on the owner', async () => {
      const { compiled, reviewedProvider, ownedProvider } = setup({ ...messagesMember, ownerPlan: ownerPlan({ source: 'fixture/fixture-anthropic-twin', dialect: 'anthropic.messages' }) });
      const { received } = await call(compiled, 'count', messagesRequest(), {}, 'anthropic.messages');
      assert.equal((received[0] as { inputTokens: number }).inputTokens, 42);
      assert.deepEqual(ownedProvider.calls.map(({ url }) => new URL(url).pathname), ['/v1/messages/count_tokens']);
      assert.deepEqual(reviewedProvider.calls, []);
    });

    for (const mode of ['buffered', 'streamed'] as const) it(`keeps a foreign member's tool custody with the router, ${mode}`, async () => {
      const plan = ownerPlan({ source: 'fixture/fixture-google-thinking-budget' });
      const [ownerStore, routerStore] = [countedStore(), countedStore()];
      const { compiled, ownedProvider } = setup({ position: 0, ownerPlan: plan,
        owned: { [plan.deployments[0]!.upstreamModelId]: (sent) => (JSON.stringify(sent.body).includes('functionResponse') ? success(sent)
          : sent.url.includes(':streamGenerateContent') ? new Response(`data: ${JSON.stringify(GEMINI_TOOL_CALL)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
            : Response.json(GEMINI_TOOL_CALL)) },
        ownerPorts: { continuationStore: ownerStore.store }, routerPorts: { continuationStore: routerStore.store },
      });
      const storage = { publicToolReplayStorage: { ownerKey: 'owner-a', store: createInMemoryResponseContinuationStore(), now: () => Date.now(), ttlMs: 300_000 } };
      const turn = await call(compiled, mode, chat({ tools: TOOLS }, ROUTER.publicModelId), storage);
      const callId = /tokedex_public_tool_[\w-]+/u.exec(JSON.stringify(turn.received))?.[0];
      assert.ok(callId);
      await call(compiled, mode, chat({ tools: TOOLS, messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'lookup', arguments: '{"city":"Paris"}' } }] },
        { role: 'tool', tool_call_id: callId, content: 'sunny' },
      ] }, ROUTER.publicModelId), storage);
      assert.match(JSON.stringify(ownedProvider.calls.at(-1)!.body), /SIG_GEMINI==/u);
      assert.ok(routerStore.uses.put > 0);
      assert.deepEqual(ownerStore.uses, { put: 0, resolve: 0 });
    });

    it("finds a named fallback among the owner's models, and keeps its witness with the router", async () => {
      const [ownerStore, routerStore] = [countedStore(), countedStore()];
      const { compiled, reviewedProvider, ownedProvider } = setup({ ...messagesMember, ownerPlan: chain(),
        owned: { [NAMED_FALLBACK]: messagesAnswer('fixture-anthropic-fallback-target', [
          { type: 'fallback', from: { model: NAMED_FALLBACK }, to: { model: 'fixture-anthropic-fallback-target' }, trigger: { type: 'refusal', category: 'general_harms' } }, { type: 'tool_use', id: 'toolu_owned', name: 'lookup', input: { city: 'Paris' } },
        ]) },
        ownerPorts: { continuationStore: ownerStore.store }, routerPorts: { continuationStore: routerStore.store },
      });
      const fallbacks = [{ model: 'fixture-anthropic-fallback-target' }];
      await call(compiled, 'native', messagesRequest({ fallbacks, tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }] }), unrestricted, 'anthropic.messages');
      assert.deepEqual(ownedProvider.calls.map(({ body }) => body['fallbacks']), [fallbacks]);
      assert.deepEqual(reviewedProvider.calls, []);
      assert.ok(routerStore.uses.put > 0);
      assert.deepEqual(ownerStore.uses, { put: 0, resolve: 0 });
    });

    it('follows up a turn the provider moved to a model of its own choice', async () => {
      const chosen = 'claude-provider-selected-fixture';
      const content = [{ type: 'fallback', from: { model: NAMED_FALLBACK }, to: { model: chosen }, trigger: { type: 'refusal', category: 'general_harms' } }, { type: 'text', text: 'answer' }];
      const { compiled, reviewedProvider, ownedProvider } = setup({ ...messagesMember, ownerPlan: chain(), owned: { [NAMED_FALLBACK]: messagesAnswer(chosen, content) } });
      const first = await call(compiled, 'native', messagesRequest({ fallbacks: 'default' }), unrestricted, 'anthropic.messages');
      assert.ok(first.receipt?.kind === 'provider-managed');
      assert.equal(first.receipt.dispatch.groupId, OWNED_GROUP);
      await call(compiled, 'native', messagesRequest({ fallbacks: 'default', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content }, { role: 'user', content: 'again' }] }),
        { ...unrestricted, requiredServingReceipt: first.receipt }, 'anthropic.messages');
      assert.deepEqual([ownedProvider.models(), reviewedProvider.calls], [[NAMED_FALLBACK, NAMED_FALLBACK], []]);
    });

    it("follows up a turn the owner's same-model fallback served", async () => {
      const { compiled, reviewedProvider, ownedProvider } = setup({ position: 0, ownerPlan: ownerPlan({ backup: true }), owned: { [OWNED_UPSTREAM]: (sent, index) => (index === 0 ? failure() : success(sent)) } });
      const first = await call(compiled, 'buffered', chat({}, ROUTER.publicModelId));
      const receipt = catalogueReceipt(first.receipt);
      assert.deepEqual([receipt.root.groupId, receipt.serving.groupId], [OWNED_GROUP, 'invented-backup-group']);
      const second = await call(compiled, 'buffered', chat({}, ROUTER.publicModelId), { requiredServingReceipt: receipt });
      assert.equal(catalogueReceipt(second.receipt).serving.groupId, 'invented-backup-group');
      assert.deepEqual([ownedProvider.calls.length, reviewedProvider.calls], [3, []]);
    });

    it('serves a request pinned to the provider of its foreign member', async () => {
      const providerId = OWNER_PLAN.deployments[0]!.providerId;
      const { compiled, ownedProvider } = setup();
      await call(compiled, 'buffered', chat({}, ROUTER.publicModelId), { providerConfinement: [{ source: 'request', providers: [providerId] }] });
      assert.deepEqual(ownedProvider.models(), [OWNED_UPSTREAM]);
    });

    it("runs no batch and keeps no file on the owner's deployments", async () => {
      const to = address('openai.chat-completions', ROUTER.publicModelId);
      // The router's own credentials say yes to any tenant, so only the ownership rule keeps the owner's Group out.
      const batch = setup({ position: 0, routerAuthentication: testStaticAuthentication(), ownerPlan: ownerPlan({ source: 'fixture/fixture-openai-chat-only', nativeBatch: true }) });
      assert.ok(batch.owner.all().find((row) => row.publicModelId === OWNED_ADDRESS)!.nativeBatch!.some(({ available }) => available));
      assert.ok(!batch.compiled.modelGroups().find((row) => row.publicModelId === ROUTER.publicModelId)!.nativeBatch!.some(({ available }) => available));
      const submission = { operation: 'chat.completions', items: [{ customId: 'one', body: { messages: [{ role: 'user', content: 'Hi' }] } }] } as const;
      await assert.rejects(() => batch.compiled.submitBatch(to, submission), /no available deployment supports Native Batch/u);
      assert.deepEqual([batch.reviewedProvider.calls, batch.ownedProvider.calls], [[], []]);

      const files = setup({ position: 0, ownerPlan: ownerPlan({ source: 'fixture/fixture-google-thinking-budget' }) });
      await assert.rejects(() => files.compiled.providerFileAccount({ exposureScope: { kind: 'models', publicModelIds: [ROUTER.publicModelId] } }), notFound);
    });

    it('hands the host none of its working parts', async () => {
      const { received, watch } = recordingHost();
      const store = () => watch({ ...createInMemoryContinuationLeaseStore() });
      const provider = harness();
      const { compiled, owner } = setup({
        ownerPorts: watch({ authentication: testStaticAuthentication(), continuationStore: store(), fetchImpl: provider.fetchImpl }),
        routerAuthentication: watch(testStaticAuthentication()),
        routerPorts: watch({ continuationStore: store(), now: () => Date.now(), randomUuid: () => crypto.randomUUID() }),
      });
      const callbacks = watch(Object.fromEntries([
        'onServingReceipt', 'onProviderKeyAttempt', 'onProviderKeySigned', 'onProviderKeyRetry', 'admitFidelity', 'onFidelityDecision', 'onResponseProjectionReport',
        'onUnleasedToolCallsServed', 'captureRaw', 'captureRawEvent', 'observeUsage', 'beforeNativeContinuationCommit', 'onRawEventsTruncated', 'onModelGroupAdmission',
      ].map((name) => [name, () => undefined])));
      for (const target of [ROUTER.publicModelId, CATALOGUE_MEMBER]) {
        const to = address('openai.chat-completions', target);
        const execution = () => context({ ...callbacks, excludedProviders: [] });
        received.push(await compiled.countTokens(to, chat({}, target), execution()));
        received.push(await compiled.respondProjected(to, chat({ tools: TOOLS }, target), execution()), await compiled.respond(to, chat({}, target), execution()));
        for await (const event of compiled.stream(to, { ...chat({}, target), stream: true }, execution())) received.push(event);
        received.push(compiled.inspectToolRequest(to, chat({ tools: TOOLS }, target), {}));
        if (target === CATALOGUE_MEMBER) received.push(compiled.admittingDeploymentIds(to, chat({}, target)));
        for await (const packet of compiled.streamProjected(to, { ...chat({ tools: TOOLS }, target), stream: true }, execution())) received.push(packet);
        const refused = { requiredServingReceipt: { kind: 'provider-managed' } };
        for (const attempt of [() => compiled.respond(to, chat({}, target), context(refused)), () => compiled.countTokens(to, chat({}, target), context(refused))]) {
          received.push(await attempt().then(() => assert.fail('expected a refusal'), (error: unknown) => error));
        }
        received.push(compiled.resolve(to));
      }
      assert.ok(received.length > 20);
      received.push(compiled, owner, compiled.all(), compiled.modelGroups(), compiled.routes(), compiled.deploymentProfiles());
      const ports = { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl: provider.fetchImpl };
      const options = { ...REGISTRIES, validator: reviewedValidator };
      const engines = [new CompiledGroupEngine(modelGroupPlan([]), options, ports), CompiledGroupConfiguration.compile(modelGroupPlan([]), options, ports)];
      assertNoEngineParts(received, engines);
      assert.throws(() => assertNoEngineParts([engines[1]]), /CompiledGroupConfiguration/u);
      assert.throws(() => assertNoEngineParts([{ nested: new Map([['part', new Owners({}, undefined)]]) }]), /Owners/u);
      const exported = Object.values(publicEngine as Record<string, unknown>);
      assert.deepEqual([Owners, GroupDirectory, KeySelection, MemberEligibility, TransportSelection, PinServability, ServingReceipts, ContinuationAffinity, FileAffinity, NativeFallback, MemberRouter, CallOptions, GroupInventory, BatchDispatch, ModelGroupPlanner, RequestInspection, CallAdmission, ModelGroupWalk, TokenCount, BufferedResponse, StreamedResponse].filter((part) => exported.includes(part)), []);
    });

    for (const stream of [false, true]) for (const [position, order] of [[0, ['owned', 'router']], [1, ['router', 'owned']]] as const) {
      it(`spends one attempt budget across the ${order.join(' and the ')}, stream=${stream}`, async () => {
        const catalogue = [CATALOGUE_MEMBER, 'fixture/fixture-openai-chat-only'];
        const { compiled, reviewedProvider, ownedProvider } = setup({
          position, catalogue, owned: { [OWNED_UPSTREAM]: failure }, reviewed: Object.fromEntries(catalogue.map((model) => [wireModel(model), failure])),
        });
        await assert.rejects(() => call(compiled, stream ? 'streamed' : 'buffered', chat({}, ROUTER.publicModelId)));
        // The router allows two attempts, so its second catalogue member is never tried.
        assert.deepEqual([ownedProvider.models(), reviewedProvider.models()], [[OWNED_UPSTREAM], [wireModel(CATALOGUE_MEMBER)]]);
      });
    }
  });

  it('refuses an owner this module did not build', () => {
    const plan = modelGroupPlan([{ ...ROUTER, models: [CATALOGUE_MEMBER] }]);
    const ports = { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl: harness().fetchImpl };
    const members = [{ position: 0, publicModelId: OWNED_ADDRESS }];
    assert.throws(() => new CompiledGroupEngine(plan, { ...REGISTRIES, validator: reviewedValidator }, ports,
      { owner: {}, routers: [{ modelGroupId: ROUTER.modelGroupId, clientDialectId: 'openai.chat-completions', members }] }), /did not build/u);
  });
});
