import { deploymentOperation, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { declareFixtureUpstreams, fixtureCapabilityAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { getInstalledRouterPlan } from '@tokedex/provider-runtime-assets/trusted-composition';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { createResponsesStreamDecoder, OPENAI_RESPONSES_PROFILE } from '@tokedex/codecs/responses';
import { createOpenAiChatPublicEventProjector } from '@tokedex/codecs/openai-chat';
import { publicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, test, vi } from 'vitest';
import { ApiError, GoogleGenAI } from '@google/genai';
import { defineProvider, NetworkError, type CanonicalRequestContext, type ChatRequest, type ChatResponse } from '@tokedex/core';
import { createInMemoryContinuationLeaseStore, fidelityDecisionSchema, REQUEST_LIST_TOTAL_MAX_ITEMS, REQUEST_OBJECT_MAX_KEYS, type CanonicalResponseRequest, type ContinuationLeaseStore, type InputItem } from '@tokedex/core/ir';
import { BehaviorContractRegistrySnapshotSchema, CatalogueArtifactSchema, ProjectionContractRegistrySnapshotSchema, sealArtifact} from '@tokedex/provider-configuration';

import { indexModelMetadata, validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import { anthropicContractFixtures } from '../../../providers/anthropic/src/contract.fixtures.js';
import { openAiContractFixtures } from '../../../providers/openai/src/contract.fixtures.js';
import { type AccessAuthority, type InferenceKeyAuth } from '../auth/access-types.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../config/request-body-limit.js';
import { createCompiledGatewayApp } from './app.js';
import { walkCandidatePrices } from './app/candidate-prices.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import type { CompiledGatewaySnapshotInput } from './app/snapshot.js';
import { startCompiledNodeGateway } from './node.js';
import type { RequestLogEntry } from '../logging/logger.js';
import { BACKGROUND_EXECUTION_REFUSAL, GOOGLE_V1BETA_REFUSAL, CompiledGroupError, createEngine, createInMemoryResponseContinuationStore, MAX_BUFFERED_STREAM_BYTES, PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL, ResponseContinuationCapacityError, ResponseContinuationStoreUnavailableError, STORED_TURN_TOO_LARGE_REFUSAL, requestBodyTooLargeRefusal, type CompiledEngineOptions, type ReservableResponseContinuationStore, type StoredResponseContinuation } from '@tokedex/engine';
import type { SourceRecord } from '../observability/request-context.js';
import type { GatewayDialectBinding as DialectBinding } from './standard-bindings.js';
import {
  compiledAnthropicMessagesBinding,
  compiledGoogleGenerateContentBinding,
  compiledOpenAiChatBinding,
  compiledResponsesBinding,
} from './standard-bindings.js';
import { SYNTHETIC_FOURTH_ADDRESS, syntheticFourthCompiled, syntheticFourthComposition } from './synthetic-fourth.fixtures.js';
import { XAI_RECORDED_STREAM_WITHOUT_INCLUDE } from './xai-responses-wire.fixtures.js';
import { XAI_DOCUMENT_TOOL_ANSWER, xaiDocumentToolResponse, xaiDocumentToolStream } from '../../../codecs/src/responses/xai-document-tool.fixtures.js';
import { MESSAGES_SHAPES } from './messages-shapes.fixtures.js';
import { createObservabilityRecorder } from '../observability/observability-recorder.js';
import type { OtelExportPayload } from '../observability/otel.js';
import { createEmbeddedObservability } from '../observability/store/index.js';
import { catalogueMetadata, catalogueOf } from '../pricing/catalogue-prices.fixtures.js';
import type { ResolvedPrice } from '../pricing/types.js';
import { callRowFromSpanRow, createInMemorySpendStore } from '@tokedex/ports';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import { MESSAGES_HOSTS } from '@tokedex/provider-configuration/messages-hosts';
import { createObservabilityReadApp } from '../observability/read-api/router.js';
import { createAdminConfiguration } from './admin-configuration.js';
import { productionArtifact, productionCatalogue, testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileTestWithGroups, XAI_CHAT_GROUP, XAI_FILE_GROUP } from '../../../provider-configuration/src/capability-routes.fixtures.js';
import { directGroupId, testModelId } from '../../../provider-configuration/src/model-group-coverage.fixtures.js';
import { REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS, REVIEWED_ANTHROPIC_MODEL_ALIASES } from '../../../codecs/src/anthropic/reviewed-anthropic-facts.generated.js';
import { DEFAULT_UNREPORTED_OUTPUT_TOKENS } from '../limits/meter.js';
import { createLimitsGate } from '../limits/gate.js';
import { openSpendLedger } from '../limits/ledger.js';
import { LimitRefusal, type CandidatePrice } from '../limits/port.js';
import { EMPTY_LIMITS, type ExplicitBudgetRule } from '../limits/snapshot.js';
import { servesCalls, servesOwnId } from './served-groups.fixtures.js';
import { selectCompiledFixture } from '../../../engine/src/compiled-configuration.fixtures.js';
import { selectGroups, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testCatalogueInstalledAuthority as defaultTestAuthority } from './installed-authority.fixtures.js';
import { accessHarness, ENV as ACCESS_ENV, MASTER_AUTH } from '../access/control-plane.fixtures.js';
import { COMPILED_GATEWAY_TEST_INPUT, compiledGatewayTestValidator, createCompiledGatewayTestComposition, productionGatewayTestAuthority } from './app.fixtures.js';

const authority = { input: COMPILED_GATEWAY_TEST_INPUT, validator: compiledGatewayTestValidator, createComposition: createCompiledGatewayTestComposition };
const compiledDocument = (): unknown => testArtifact('compiled.v1.json');

/** The upstream model a Group sends to its first member, for fake provider payloads. */
function memberUpstream(publicModelId: string, clientDialectId = 'openai.chat-completions'): string {
  const artifact = validateCompiledProviderConfiguration(compiledDocument());
  const group = artifact.deploymentGroups.find((candidate) => candidate.publicModelId === publicModelId && candidate.clientDialectId === clientDialectId);
  const deployment = artifact.deployments.find((candidate) => candidate.deploymentId === group?.deploymentIds[0]);
  assert.ok(deployment !== undefined, `${publicModelId} serves ${clientDialectId}`);
  return deployment.upstreamModelId;
}

// Test-catalogue models in the roles these cases need, each shaped like the shipped model the case was written against.
/** OpenAI: Chat admits best effort and needs effort none for tools under strict; Responses native; Messages over Responses. */
const OPENAI = 'fixture/fixture-openai-chat-none-tools';
/** OpenAI: Chat admits strict only; Responses native; Messages over Responses. */
const OPENAI_STRICT = 'fixture/fixture-openai-responses-native';
/** Anthropic: Chat and Messages admit strict only. */
const ANTHROPIC = 'fixture/fixture-anthropic-adaptive';
/** Anthropic, on a manual thinking budget: every dialect admits best effort too. */
const ANTHROPIC_LENIENT = 'fixture/fixture-anthropic-manual-budget';
/** The Anthropic member of aa/fast and aa/cost. */
const ANTHROPIC_TWIN = 'fixture/fixture-anthropic-twin';
const GOOGLE = 'fixture/fixture-google-thinking-budget';
/** Google with no reviewed context window, as gemma has none. */
const GOOGLE_NO_CONTEXT_WINDOW = 'fixture/fixture-google-no-context-window';
/** OpenAI served on Chat for every dialect: Messages and Responses over Chat. */
const OPENAI_CHAT_ONLY = 'fixture/fixture-openai-chat-only';
/** OpenAI served on Responses for every dialect: Chat and Messages over Responses. */
const OPENAI_RESPONSES_ONLY = 'fixture/fixture-openai-responses-only';
/** An Anthropic model whose native default fallback is FALLBACK_TARGET. */
const NAMED_FALLBACK = 'fixture/fixture-anthropic-named-fallback';
const FALLBACK_TARGET = 'fixture/fixture-anthropic-fallback-target';
const NAMED_FALLBACK_WIRE = memberUpstream(NAMED_FALLBACK);
const FALLBACK_TARGET_WIRE = memberUpstream(FALLBACK_TARGET);
const directGroup = (modelId: string, clientDialectId: string) => directGroupId(testCatalogue(), modelId, clientDialectId);

/**
 * Waits for a request to reach `point`, failing with its response if it
 * answers first: a model the catalogue lacks answers 404 without reaching it,
 * and with nothing else pending the runner cancels every later case.
 */
async function reachedBeforeAnswer(point: Promise<unknown>, answer: Response | Promise<Response>, label: string): Promise<void> {
  const first = await Promise.race([point.then(() => undefined), Promise.resolve(answer)]);
  if (first !== undefined) assert.fail(`${label}: answered ${first.status} before reaching it: ${await first.clone().text()}`);
}

const ENV = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
const loopbackFetch = globalThis.fetch.bind(globalThis);
const masterHeaders = { authorization: 'Bearer master', 'content-type': 'application/json' };
const CODEX_FIRST_REQUEST_FIXTURE_BYTES = 37_902;
const CODEX_FIRST_REQUEST_FIXTURE_SHA256 = '668b84181e9e1e220e36bfff7a984556dd441c2242b63427c54d7c0b6f5f5acb';

/** The pinned Codex capture, addressed to `model`; only that field differs from the captured bytes. */
function codexFirstRequestFixture(model: string): { readonly body: string; readonly expectedNativeBody: Record<string, unknown> } {
  const body = readFileSync(new URL('../../../../../conformance/fixtures/codex_first_request.json', import.meta.url), 'utf8');
  assert.equal(Buffer.byteLength(body), CODEX_FIRST_REQUEST_FIXTURE_BYTES, 'Codex fixture byte length');
  assert.equal(createHash('sha256').update(body).digest('hex'), CODEX_FIRST_REQUEST_FIXTURE_SHA256, 'Codex fixture digest');
  const expectedNativeBody = JSON.parse(body) as unknown;
  assert.ok(expectedNativeBody !== null && typeof expectedNativeBody === 'object' && !Array.isArray(expectedNativeBody), 'Codex fixture request object');
  const addressed = { ...expectedNativeBody as Record<string, unknown>, model };
  return { body: JSON.stringify(addressed), expectedNativeBody: addressed };
}

/**
 * A sealed plan body without its ModelGroups, for fixtures that reshape the
 * Groups a ModelGroup derives from, which would then fail validation.
 */
function withoutModelGroups<Body extends {
  readonly revisionInputs: { readonly modelGroupStrategyRegistryDigest?: string | undefined };
  readonly modelGroups?: unknown;
  readonly modelGroupStrategies?: unknown;
}>(body: Body) {
  const { modelGroups: _modelGroups, modelGroupStrategies: _strategies, revisionInputs, ...rest } = body;
  const { modelGroupStrategyRegistryDigest: _digest, ...remainingInputs } = revisionInputs;
  return { ...rest, revisionInputs: remainingInputs };
}

function validOtherTenantArtifact() {
  const original = validateCompiledProviderConfiguration(compiledDocument());
  const { contentDigest: _contentDigest, ...body } = structuredClone(original);
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    tenantId: 'other-tenant',
  }));
}

function validEmptyArtifact(tenantId?: string) {
  const original = validateCompiledProviderConfiguration(compiledDocument());
  const { contentDigest: _contentDigest, revision: _revision, ...body } = structuredClone(original);
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    ...(tenantId === undefined ? {} : { tenantId }),
    deployments: [], deploymentGroups: [], projectionContracts: [], routingStrategies: [],
    behaviorContractDefinitions: [], parameterDomainDefinitions: [],
  }));
}

function twoMemberArtifact(publicModelId: string, clientDialectId: string) {
  const original = selectCompiledFixture(COMPILED_GATEWAY_TEST_INPUT, {
    groupIds: COMPILED_GATEWAY_TEST_INPUT.deploymentGroups
      .filter((group) => group.publicModelId === publicModelId && group.clientDialectId === clientDialectId)
      .map((group) => group.groupId),
  });
  const mutable = structuredClone(original) as Omit<typeof original, 'contentDigest' | 'deployments' | 'deploymentGroups'> & {
    contentDigest: string;
    deployments: Array<(typeof original.deployments)[number]>;
    deploymentGroups: Array<(typeof original.deploymentGroups)[number]>;
  };
  const groupIndex = mutable.deploymentGroups.findIndex((group) => (
    group.publicModelId === publicModelId && group.clientDialectId === clientDialectId
  ));
  if (groupIndex < 0) throw new Error(`missing compiled ${clientDialectId} group for ${publicModelId}`);
  const group = mutable.deploymentGroups[groupIndex]!;
  const firstDeploymentId = group.deploymentIds[0];
  if (firstDeploymentId === undefined) throw new Error(`missing compiled ${clientDialectId} deployment`);
  const first = mutable.deployments.find((deployment) => deployment.deploymentId === firstDeploymentId);
  if (first === undefined) throw new Error(`missing compiled ${clientDialectId} deployment binding`);
  const second = { ...first, deploymentId: `${first.deploymentId}-secondary` };
  mutable.deployments.push(second);
  mutable.deploymentGroups[groupIndex] = { ...group, deploymentIds: [first.deploymentId, second.deploymentId] };
  const { contentDigest: _contentDigest, ...body } = mutable;
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', withoutModelGroups(body)));
}


function twoMemberRetryArtifact(publicModelId: string, clientDialectId: string) {
  const source = twoMemberArtifact(publicModelId, clientDialectId);
  const { contentDigest: _contentDigest, ...body } = structuredClone(source);
  const rootIndex = body.deploymentGroups.findIndex((group) => group.publicModelId === publicModelId && group.clientDialectId === clientDialectId);
  if (rootIndex < 0) throw new Error(`missing compiled ${clientDialectId} group for ${publicModelId}`);
  const root = body.deploymentGroups[rootIndex]!;
  const widenedStrategy = { ...root.routingStrategy, maximumNativeAttempts: 2 };
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    routingStrategies: [widenedStrategy],
    deploymentGroups: body.deploymentGroups.map((group, index) => ({
      ...group,
      routingStrategy: widenedStrategy,
      ...(index === rootIndex ? {
        routing: { ...group.routing, maxTotalNativeAttempts: 2 },
        totalNativeAttemptCeiling: 2,
      } : {}),
    })),
  }));
}

function siblingFallbackArtifact(publicModelId: string, clientDialectId: string) {
  const original = selectCompiledFixture(COMPILED_GATEWAY_TEST_INPUT, {
    groupIds: COMPILED_GATEWAY_TEST_INPUT.deploymentGroups
      .filter((group) => group.publicModelId === publicModelId && group.clientDialectId === clientDialectId)
      .map((group) => group.groupId),
  });
  const mutable = structuredClone(original) as Omit<typeof original, 'contentDigest' | 'deployments' | 'deploymentGroups'> & {
    contentDigest: string;
    deployments: Array<(typeof original.deployments)[number]>;
    deploymentGroups: Array<(typeof original.deploymentGroups)[number]>;
  };
  const rootIndex = mutable.deploymentGroups.findIndex((group) => group.publicModelId === publicModelId && group.clientDialectId === clientDialectId);
  if (rootIndex < 0) throw new Error(`missing compiled ${clientDialectId} group for ${publicModelId}`);
  const root = mutable.deploymentGroups[rootIndex]!;
  const deploymentId = root.deploymentIds[0];
  const deployment = mutable.deployments.find((candidate) => candidate.deploymentId === deploymentId);
  if (deployment === undefined) throw new Error(`missing compiled ${clientDialectId} deployment binding`);
  const fallbackDeployment = { ...deployment, deploymentId: `${deployment.deploymentId}-fallback` };
  const fallbackGroupId = `${root.groupId}-fallback`;
  const widenedStrategy = { ...root.routingStrategy, maximumNativeAttempts: 2 };
  const fallback = {
    ...root,
    groupId: fallbackGroupId,
    publicModelId: `${root.publicModelId}-fallback`,
    deploymentIds: [fallbackDeployment.deploymentId],
    routing: { ...root.routing, maxTotalNativeAttempts: 1, fallbackRules: [] },
    routingStrategy: widenedStrategy,
    totalNativeAttemptCeiling: 1,
  };
  mutable.deployments.push(fallbackDeployment);
  mutable.routingStrategies = [widenedStrategy];
  mutable.deploymentGroups = [
    ...mutable.deploymentGroups.map((candidate, index) => ({
      ...candidate,
      routingStrategy: widenedStrategy,
      ...(index === rootIndex ? {
        routing: {
          ...candidate.routing,
          maxTotalNativeAttempts: 1,
          maxRequestNativeAttempts: 2,
          fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [fallbackGroupId] }],
        },
        totalNativeAttemptCeiling: 1,
      } : {}),
    })),
    fallback,
  ];
  const { contentDigest: _contentDigest, ...body } = mutable;
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', withoutModelGroups(body)));
}

// A sealed Group and its cross-Group fallbacks all share one canonical model,
// so a fallback attempt never lands on a different model. What does vary per
// attempt is the DEPLOYMENT, and the ceiling is projected onto the deployment:
// this Group's second member carries a different reviewed maximum so the
// assertion can tell which attempt encoded which.
function perDeploymentCeilingArtifact() {
  const source = twoMemberRetryArtifact(ANTHROPIC, 'openai.responses');
  const { contentDigest: _contentDigest, ...body } = structuredClone(source);
  const groupId = directGroup(ANTHROPIC, 'openai.responses');
  const group = body.deploymentGroups.find((candidate) => candidate.groupId === groupId);
  const secondaryId = group?.deploymentIds[1];
  if (secondaryId === undefined) throw new Error('missing the second sealed member');
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    deployments: body.deployments.map((deployment) => (deployment.deploymentId === secondaryId
      ? { ...deployment, limits: { ...deployment.limits, maxOutputTokens: 64_000 } }
      : deployment)),
  }));
}

function incompatibleFallbackArtifact() {
  const original = validateCompiledProviderConfiguration(compiledDocument());
  const { contentDigest: _contentDigest, ...body } = structuredClone(original);
  const rootIndex = body.deploymentGroups.findIndex((group) => group.publicModelId === ANTHROPIC_LENIENT && group.clientDialectId === 'anthropic.messages');
  const incompatible = body.deploymentGroups.find((group) => group.clientDialectId === 'openai.chat-completions');
  if (rootIndex < 0 || incompatible === undefined) throw new Error('missing incompatible fallback fixture groups');
  const root = body.deploymentGroups[rootIndex]!;
  const widenedStrategy = { ...root.routingStrategy, maximumNativeAttempts: 2 };
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    routingStrategies: [widenedStrategy],
    deploymentGroups: body.deploymentGroups.map((group, index) => ({
      ...group,
      routingStrategy: widenedStrategy,
      ...(index === rootIndex ? {
        routing: {
          ...group.routing, maxTotalNativeAttempts: 1, maxRequestNativeAttempts: 2,
          fallbackRules: [{ failureClassId: 'provider-unavailable' as const, fallbackGroupIds: [incompatible.groupId] }],
        },
        totalNativeAttemptCeiling: 1,
      } : {}),
    })),
  }));
}

interface ProviderCall {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

interface ProviderHarness {
  readonly fetch: typeof fetch;
  readonly calls: ProviderCall[];
  readonly authentication: CompiledEngineOptions['compiled']['ports']['authentication'];
  readonly credentialFactoryAcquisitions: () => number;
  readonly secretReads: () => number;
  readonly events: readonly string[];
}

// Reuse recorded valid provider fixtures. The gateway codecs, rather
// than the fake upstream responses, project these onto public HTTP dialects.
const OPENAI_CHAT_RESPONSE = openAiContractFixtures.base.basicNativeResponse;
const OPENAI_RESPONSES_RESPONSE = {
  id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-4o-mini', status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
  usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
};
const ANTHROPIC_MESSAGES_RESPONSE = anthropicContractFixtures.base.basicNativeResponse;






const GOOGLE_GENERATE_CONTENT_RESPONSE = {
  responseId: 'google-native-response', modelVersion: GOOGLE,
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello from Google.' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 },
};

test('compiled Chat and Messages preserve Codex tool history through native Responses', async () => {
  for (const dialect of ['messages', 'chat/completions'] as const) {
    const provider = providerHarness({ openAiResponsesResponses: [
      { ...OPENAI_RESPONSES_RESPONSE, output: [{ type: 'function_call', id: 'fc_weather', call_id: 'call_weather', name: 'weather', arguments: '{"city":"Paris"}', status: 'completed' }] },
      OPENAI_RESPONSES_RESPONSE,
    ] });
    const app = createCompiledGatewayApp({ ...deps(provider), bindings: [dialect === 'messages' ? compiledAnthropicMessagesBinding() : compiledOpenAiChatBinding()] }).app;
    const first = await app.request(`/v1/${dialect}`, {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({
        model: OPENAI_RESPONSES_ONLY, ...(dialect === 'messages' ? { max_tokens: 64 } : {}),
        messages: [{ role: 'user', content: 'Weather in Paris?' }],
        tools: dialect === 'messages'
          ? [{ name: 'weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }]
          : [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      }),
    });
    const initial = await first.json() as { content: Record<string, unknown>[]; choices: { message: Record<string, unknown> }[] };
    assert.equal(first.status, 200, JSON.stringify(initial));
    const assistant = dialect === 'messages' ? { role: 'assistant', content: initial.content } : initial.choices[0]!.message;
    const call = dialect === 'messages' ? initial.content.find((part) => part.type === 'tool_use')!
      : (assistant as { tool_calls: Record<string, unknown>[] }).tool_calls[0]!;
    assert.equal(call.id, 'call_weather');
    const toolResult = dialect === 'messages'
      ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '22C' }] }
      : { role: 'tool', tool_call_id: call.id, content: '22C' };
    const second = await app.request(`/v1/${dialect}`, {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, ...(dialect === 'messages' ? { max_tokens: 64 } : {}), messages: [{ role: 'user', content: 'Weather in Paris?' }, assistant, toolResult] }),
    });
    const final = await second.json();
    assert.equal(second.status, 200, JSON.stringify(final));
    assert.equal(provider.calls.length, 2);
    assert.ok(provider.calls.every((call) => call.url === 'https://api.openai.com/v1/responses' && call.body.model === memberUpstream(OPENAI_RESPONSES_ONLY)));
    const history = provider.calls[1]!.body.input as Record<string, unknown>[];
    assert.ok(history.some((item) => item.type === 'function_call' && item.call_id === 'call_weather' && item.name === 'weather' && item.arguments === '{"city":"Paris"}'));
    assert.ok(history.some((item) => item.type === 'function_call_output' && item.call_id === 'call_weather' && item.output === '22C'));
    assert.equal(provider.secretReads(), 2);
  }
});
const GOOGLE_GENERATE_CONTENT_STREAM = [
  { responseId: 'google-native-stream', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }] },
  { responseId: 'google-native-stream', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'stream.' }] }, finishReason: 'STOP', safetyRatings: [] }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 } },
] as const;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sse(events: readonly unknown[]): Response {
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}

function googleSse(events: readonly unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}

const OPENAI_CHAT_STREAM = [
  { id: 'chatcmpl_stream_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
  { id: 'chatcmpl_stream_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: { content: 'Hello!' }, finish_reason: null }] },
  { id: 'chatcmpl_stream_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
] as const;

const OPENAI_RESPONSES_STREAM = [
  { type: 'response.created', sequence_number: 0, response: { id: 'resp_stream_1', object: 'response', created_at: 1, model: 'provider-private-model', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_stream_1', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: 'msg_stream_1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: 'msg_stream_1', content_index: 0, delta: 'Hello!', logprobs: [] },
  { type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: 'msg_stream_1', content_index: 0, text: 'Hello!', logprobs: [] },
  { type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: 'msg_stream_1', content_index: 0, part: { type: 'output_text', text: 'Hello!', annotations: [] } },
  { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: { type: 'message', id: 'msg_stream_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello!', annotations: [] }] } },
  { type: 'response.completed', sequence_number: 7, response: { id: 'resp_stream_1', object: 'response', created_at: 1, model: 'provider-private-model', status: 'completed', output: [{ type: 'message', id: 'msg_stream_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello!', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
] as const;

test('compiled Codex Chat and Messages deliver HTTP text deltas before native Responses completes', async (t) => {
  for (const dialect of ['messages', 'chat/completions'] as const) {
    const base = providerHarness();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const encoder = new TextEncoder();
    const provider: ProviderHarness = { ...base, fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(body.model, memberUpstream(OPENAI_RESPONSES_ONLY));
      assert.equal(body.stream, true);
      base.calls.push({ url, body, headers: new Headers(init?.headers) });
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        const send = (events: readonly unknown[]) => controller.enqueue(encoder.encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')));
        send(OPENAI_RESPONSES_STREAM.slice(0, 4));
        await released;
        send(OPENAI_RESPONSES_STREAM.slice(4));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream' } });
    } };
    await withBlockedAmbientFetch(async () => {
      const binding = dialect === 'messages' ? compiledAnthropicMessagesBinding() : compiledOpenAiChatBinding();
      const gateway = await startCompiledNodeGateway({ ...deps(provider), bindings: [binding] }, { port: 0, hostname: '127.0.0.1' });
      const abort = () => { release(); void gateway.close(); };
      t.signal.addEventListener('abort', abort, { once: true });
      try {
        const response = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/${dialect}`, {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, stream: true, ...(dialect === 'messages' ? { max_tokens: 64 } : {}), messages: [{ role: 'user', content: 'Hi' }] }),
        });
        assert.equal(response.status, 200);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let wire = '';
        while (!wire.includes('Hello!')) {
          const next = await reader.read();
          assert.equal(next.done, false, 'public text must arrive while the native terminal is held');
          wire += decoder.decode(next.value, { stream: true });
        }
        assert.doesNotMatch(wire, /message_stop|\[DONE\]/u);
        release();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          wire += decoder.decode(next.value, { stream: true });
        }
        assert.match(wire, dialect === 'messages' ? /event: message_stop/u : /data: \[DONE\]/u);
        assert.doesNotMatch(wire, /internal_error|event: error/u);
      } finally {
        t.signal.removeEventListener('abort', abort);
        release();
        await gateway.close();
      }
    });
    assert.equal(base.calls.length, 1);
    assert.equal(base.secretReads(), 1);
  }
});

const TOGETHER_CHAT_URL = 'https://api.together.ai/v1/chat/completions';
const MESSAGES_HOST_URLS: ReadonlySet<string> = new Set(MESSAGES_HOSTS.map((host) => `${host.origin}/v1/messages`));
const OPENAI_COMPATIBLE_CHAT_URLS = new Set([
  'https://api.x.ai/v1/chat/completions',
  'https://api.meta.ai/v1/chat/completions',
  'https://api.fireworks.ai/inference/v1/chat/completions',
  'https://api.deepinfra.com/v1/openai/chat/completions',
  'https://api.deepseek.com/v1/chat/completions',
  'https://api.moonshot.ai/v1/chat/completions',
  'https://inference.celeris.ai/celeris-1/v1/chat/completions',
  'https://api.xiaomimimo.com/v1/chat/completions',
  'https://api.compactif.ai/v1/chat/completions',
  'https://api.minimax.io/v1/chat/completions',
  'https://api.tokenfactory.nebius.com/v1/chat/completions',
  'https://api.parasail.io/v1/chat/completions',
  TOGETHER_CHAT_URL,
  'https://apihub.agnes-ai.com/v1/chat/completions',
]);
// xAI's Responses API answers as OpenAI's does for these fixtures.
const XAI_RESPONSES_URL = 'https://api.x.ai/v1/responses';

function providerHarness(options: {
  readonly anthropicMessagesResponse?: unknown;
  readonly anthropicMessagesResponses?: readonly unknown[];
  readonly anthropicStreamBody?: string;
  readonly anthropicStreamBodies?: readonly string[];
  readonly openAiChatResponse?: unknown;
  readonly openAiChatResponses?: readonly unknown[];
  readonly openAiChatStream?: readonly unknown[];
  readonly openAiChatStreams?: readonly (readonly unknown[])[];
  readonly openAiResponsesResponse?: unknown;
  readonly openAiResponsesResponses?: readonly unknown[];
  readonly openAiResponsesStream?: readonly unknown[];
  readonly googleGenerateContentResponse?: unknown;
} = {}): ProviderHarness {
  const calls: ProviderCall[] = [];
  const events: string[] = [];
  let acquisitions = 0;
  let reads = 0;
  let openAiChatResponses = 0;
  let openAiChatStreams = 0;
  let anthropicMessagesResponses = 0;
  let anthropicStreamBodies = 0;
  let openAiResponsesResponses = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const requested = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // The OpenAI-compatible hosts answer as OpenAI Chat Completions does.
    const url = OPENAI_COMPATIBLE_CHAT_URLS.has(requested) ? 'https://api.openai.com/v1/chat/completions'
      // The Messages hosts answer as Anthropic's Messages API does.
      : MESSAGES_HOST_URLS.has(requested) ? 'https://api.anthropic.com/v1/messages'
      : requested === XAI_RESPONSES_URL ? 'https://api.openai.com/v1/responses' : requested;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: requested, headers: new Headers(init?.headers), body });
    events.push('fakeFetch');
    if (url.endsWith('/v1/messages/count_tokens')) return json({ input_tokens: 4242 });
    if (url.includes('generativelanguage.googleapis.com') && url.endsWith(':countTokens')) return json({ totalTokens: 321 });
    if (url === 'https://api.openai.com/v1/chat/completions' && body.stream === true) return sse(options.openAiChatStreams?.[openAiChatStreams++] ?? options.openAiChatStream ?? OPENAI_CHAT_STREAM);
    if (url === 'https://api.openai.com/v1/responses' && body.stream === true) return sse(options.openAiResponsesStream ?? OPENAI_RESPONSES_STREAM);
    if (url === 'https://api.anthropic.com/v1/messages' && body.stream === true) return new Response(options.anthropicStreamBodies?.[anthropicStreamBodies++] ?? options.anthropicStreamBody ?? anthropicContractFixtures.streaming!.basicStreamingSseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (url === 'https://api.openai.com/v1/chat/completions') return json(options.openAiChatResponses?.[openAiChatResponses++] ?? options.openAiChatResponse ?? OPENAI_CHAT_RESPONSE);
    if (url === 'https://api.openai.com/v1/responses') return json(options.openAiResponsesResponses?.[openAiResponsesResponses++] ?? options.openAiResponsesResponse ?? OPENAI_RESPONSES_RESPONSE);
    if (url === 'https://api.anthropic.com/v1/messages') return json(options.anthropicMessagesResponses?.[anthropicMessagesResponses++] ?? options.anthropicMessagesResponse ?? ANTHROPIC_MESSAGES_RESPONSE);
    if (url.includes('generativelanguage.googleapis.com') && url.includes(':streamGenerateContent')) {
      const prompt = JSON.stringify(body);
      return googleSse(prompt.includes('blocked')
        ? [{ responseId: 'google-blocked-stream', modelVersion: GOOGLE, candidates: [], promptFeedback: { blockReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }] }, usageMetadata: { promptTokenCount: 2, totalTokenCount: 2 } }]
        : GOOGLE_GENERATE_CONTENT_STREAM);
    }
    if (url.includes('generativelanguage.googleapis.com') && body.stream !== true) return json(options.googleGenerateContentResponse ?? GOOGLE_GENERATE_CONTENT_RESPONSE);
    throw new Error(`unexpected provider destination: ${url}`);
  };
  return {
    fetch,
    calls,
    authentication: testStaticAuthentication(() => {
        acquisitions += 1;
        events.push('credentialFactory');
        return () => {
          reads += 1;
          events.push('secretRead');
          return 'test-key';
        };
      }),
    credentialFactoryAcquisitions: () => acquisitions,
    secretReads: () => reads,
    events,
  };
}

// Routing and the independent custody stores must see the same day. Keep real timers for I/O.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 2) }); });
afterAll(() => { vi.useRealTimers(); });

function compiled(
  harness: ProviderHarness,
  given?: unknown,
  routingStrategyOverride?: (ReturnType<typeof validateCompiledProviderConfiguration>['routingStrategies'])[number],
  on: typeof authority = authority,
): { readonly tenantId: string; readonly compiled: CompiledEngineOptions['compiled'] } {
  const input = given ?? on.input;
  const validated = on.validator.validate(input);
  const composition = on.createComposition();
  const installedRoutingStrategies = composition.routingStrategies;
  const routingStrategies = routingStrategyOverride === undefined
    ? installedRoutingStrategies
    : {
      routingStrategyRegistryContentDigest: installedRoutingStrategies.routingStrategyRegistryContentDigest,
      get(routingStrategyId: string, routingStrategyVersion: string) {
        if (
          routingStrategyId === routingStrategyOverride.routingStrategyId
          && routingStrategyVersion === routingStrategyOverride.routingStrategyVersion
        ) return routingStrategyOverride;
        return installedRoutingStrategies.get(routingStrategyId, routingStrategyVersion);
      },
    };
  return {
    tenantId: validated.tenantId,
    compiled: {
      input,
      composition: {
        ...composition,
        routingStrategies,
      },
      ports: {
        authentication: harness.authentication,
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: harness.fetch,
      },
    },
  };
}

function deps(harness: ProviderHarness, marker?: string): CompiledGatewayDeps {
  const admitted = compiled(harness);
  return {
    compiled: admitted.compiled,
    bindings: bindings(marker),
    tenantId: admitted.tenantId,
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  };
}

test('Messages rejects an undeclared tool choice before calling a provider', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  for (const tools of [[], [{ name: 'read_sample', input_schema: { type: 'object' } }]]) {
    for (const stream of [false, true]) {
      const response = await app.request('/v1/messages', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: GOOGLE, max_tokens: 64, messages: [{ role: 'user', content: 'Read the sample.' }],
          stream, tools, tool_choice: { type: 'tool', name: 'write_sample' } }),
      });
      assert.equal(response.status, 400);
      const { error } = await response.json() as { error: { type: string; message: string } };
      assert.equal(error.type, 'invalid_request_error');
      assert.match(error.message, /tool_choice.name: must name a declared tool/);
    }
  }
  assert.equal(provider.calls.length, 0);
});

for (const stream of [false, true]) {
  test(`compiled gateway preserves HTTP 503 when an operator ModelGroup exhausts its budget inside a member (${stream ? 'streamed' : 'buffered'})`, async () => {
    // The last member is a Chat Group with two deployments on different
    // ProviderTenants and a ceiling of two: it still has an attempt left when
    // the request budget is spent.
    const artifact = validateCompiledProviderConfiguration(compiledDocument());
    const deploymentOf = (id: string) => artifact.deployments.find((deployment) => deployment.deploymentId === id)!;
    const multiHost = artifact.deploymentGroups.find((group) => group.clientDialectId === 'openai.chat-completions'
      && group.totalNativeAttemptCeiling >= 2 && new Set(group.deploymentIds.map((id) => deploymentOf(id).providerTenantId)).size >= 2);
    assert.ok(multiHost, 'the test catalogue needs a multi-host Chat Group with a ceiling of at least two');
    const multiHostUpstreams = multiHost.deploymentIds.map((id) => deploymentOf(id).upstreamModelId);
    for (const maximum of [1, 2]) {
      const input = createAdminConfiguration(defaultTestAuthority().authoring, {
        sourceEdits: {},
        addresses: { 'openai.chat-completions': { 'test/twins': { target: { modelGroupId: 'twins' }, replaces: null } } },
        modelGroups: {
          twins: {
            strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
            members: [
              ...(maximum === 1 ? [] : [{ sourceGroupIds: { 'openai.chat-completions': 'aa-anthropic-chat-completions' } }]),
              { sourceGroupIds: { 'openai.chat-completions': multiHost.groupId } },
            ],
            maxRequestNativeAttempts: maximum,
            fallbackEligibleFailureClasses: ['provider-unavailable'],
            enabled: true, listed: true,
          },
        },
      });
      const base = providerHarness();
      const provider: ProviderHarness = {
        ...base,
        fetch: async (destination, init) => {
          const url = String(destination);
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          base.calls.push({ url, body, headers: new Headers(init?.headers) });
          return Response.json({ error: { type: 'server_error', message: 'upstream unavailable' } }, { status: 503 });
        },
      };
      const admitted = compiled(provider, input.compiled);
      const { app } = createCompiledGatewayApp({ ...deps(provider), tenantId: admitted.tenantId, compiled: admitted.compiled });
      const response = await app.request('/v1/chat/completions', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: 'test/twins', messages: [{ role: 'user', content: 'Hi' }], stream }),
      });
      assert.equal(response.status, 503, await response.clone().text());
      const wire = await response.json() as { error: { type: string; code: string; message: string } };
      assert.equal(wire.error.type, 'api_error');
      assert.equal(wire.error.code, 'provider_unavailable');
      assert.equal(wire.error.message, 'upstream unavailable');
      const models = base.calls.map((call) => String(call.body.model));
      assert.equal(models.length, maximum, 'only the budgeted native calls reach transport');
      assert.deepEqual(models.slice(0, -1), maximum === 1 ? [] : [memberUpstream(ANTHROPIC_TWIN)]);
      assert.ok(multiHostUpstreams.includes(models.at(-1)!), 'the last native call reaches the multi-host member');
    }
  });
}

test('compiled gateway answers the Claude Code startup probe without a credential or a provider call', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  for (const method of ['HEAD', 'GET']) {
    const response = await app.request('/api/hello', { method });
    assert.equal(response.status, 200, method);
    assert.equal(await response.text(), '', method);
  }
  assert.equal((await app.request('/api/hello/other', { method: 'GET' })).status, 404);
  assert.equal(provider.calls.length, 0);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
});

const COUNT_TOKENS_TOOL = { name: 'lookup', description: 'Look up a city.', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
// Claude Code's count_tokens body: no max_tokens, and tools and system as on the turn.
const countTokensBody = (model: string) => ({
  model,
  system: [{ type: 'text', text: 'You are terse.' }],
  tools: [COUNT_TOKENS_TOOL],
  messages: [{ role: 'user', content: 'Weather in Paris?' }],
});

test('native Responses MCP credentials remain scoped when reviewed capabilities refuse the tool', async () => {
  const provider = providerHarness();
  const records: unknown[] = [];
  const { app } = createCompiledGatewayApp({ ...deps(provider), audit: (record) => records.push(record) });
  const response = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'Hi', store: false,
      tools: [{ type: 'mcp', server_label: 'fixture', server_url: 'https://mcp.example.test', authorization: 'fixture-mcp-token', headers: { 'x-fixture': 'fixture-mcp-header' } }],
    }),
  });
  const output = await response.text();
  assert.equal(response.status, 422, output);
  assert.equal(provider.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(records), /fixture-mcp-(?:token|header)/);
  assert.doesNotMatch(output, /fixture-mcp-(?:token|header)/);
});

test('native Messages scopes MCP credentials for buffered generation and token counts', async () => {
  for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
    const provider = providerHarness();
    const records: SourceRecord[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), audit: (record) => records.push(record) });
    const mcpServer = { type: 'url', name: 'fixture', url: 'https://mcp.example.test', authorization_token: 'fixture-mcp-token' };
    const originalRequest = { ...countTokensBody(ANTHROPIC), task_type: 'general', max_tokens: 128, mcp_servers: [mcpServer] };
    const response = await app.request(path, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify(originalRequest),
    });
    const output = await response.text();
    assert.equal(response.status, 200, output);
    assert.equal((provider.calls[0]!.body.mcp_servers as Record<string, unknown>[])[0]!.authorization_token, 'fixture-mcp-token');
    if (path === '/v1/messages') assert.deepEqual(records[0]?.originalRequest, {
      ...originalRequest, mcp_servers: [{ ...mcpServer, authorization_token: '[redacted]' }],
    });
    assert.doesNotMatch(JSON.stringify(records), /fixture-mcp-token/);
    assert.doesNotMatch(output, /fixture-mcp-token/);
  }
});

test('native Messages MCP streaming refuses before dispatch and error captures redact tokens', async () => {
  const provider = providerHarness();
  const records: unknown[] = [];
  const base = deps(provider);
  const { app } = createCompiledGatewayApp({ ...base, audit: (record) => records.push(record) });
  const response = await app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ ...countTokensBody(ANTHROPIC), max_tokens: 128, stream: true,
      mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://mcp.example.test', authorization_token: 'fixture-mcp-token' }],
    }),
  });
  const output = await response.text();
  assert.equal(response.status, 422, output);
  assert.equal(provider.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(records), /fixture-mcp-token/);
  assert.doesNotMatch(output, /fixture-mcp-token/);
});




test('compiled Messages count_tokens keeps Messages authentication, model scoping and errors', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const post = (headers: Record<string, string>, body: unknown) => app.request('/v1/messages/count_tokens', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const unauthenticated = await post({}, countTokensBody(ANTHROPIC));
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { type?: string }).type, 'error');
  const unknown = await post({ 'x-api-key': 'master' }, countTokensBody('no-such-model'));
  assert.equal(unknown.status, 404, await unknown.clone().text());
  assert.equal((await unknown.json() as { type?: string }).type, 'error');
  const malformed = await post({ 'x-api-key': 'master' }, { model: ANTHROPIC, messages: 'Hi' });
  assert.equal(malformed.status, 400);
  // Only a Messages route gains a count_tokens sibling.
  for (const path of ['/v1/chat/completions/count_tokens', '/v1/responses/count_tokens']) {
    const other = await app.request(path, { method: 'POST', headers: { authorization: 'Bearer master' }, body: '{}' });
    assert.equal(other.status, 404, path);
  }
  assert.equal(provider.calls.length, 0);
});

test('compiled Chat keeps pre-dispatch rejection independent of disclosed encrypted output omission', async () => {
  const harness = providerHarness({
    openAiResponsesResponse: {
      id: 'signed-output-response', object: 'response', created_at: 1, model: OPENAI_RESPONSES_ONLY, status: 'completed',
      output: [
        { id: 'rs_1', type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Thinking.' }], encrypted_content: 'cHJpdmF0ZS1zdGF0ZQ==' },
        { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello.', annotations: [] }] },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  });
  const { app } = createCompiledGatewayApp(deps(harness));
  const rejectedInput = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, messages: [
      { role: 'assistant', content: [{ type: 'text', text: 'prior', signature: 'unsupported-state' }] },
      { role: 'user', content: 'continue' },
    ] }),
  });
  assert.equal(rejectedInput.status, 422);
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.secretReads(), 0);
  const servedOutput = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, messages: [{ role: 'user', content: 'Hello' }] }),
  });
  assert.equal(servedOutput.status, 200);
  assert.equal(harness.calls.length, 1, 'output omission follows one successful fake upstream response');
  assert.equal(harness.secretReads(), 1, 'output omission is not pre-dispatch evidence');
  const report = JSON.parse(servedOutput.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { policy: string; fidelity: string; degradations: unknown[] };
  assert.equal(report.policy, 'strict');
  assert.equal(report.fidelity, 'lossy_transform');
  assert.equal(report.degradations.length, 1);
  const body = await servedOutput.text();
  assert.match(body, /Hello\./);
  assert.doesNotMatch(body, /cHJpdmF0ZS1zdGF0ZQ==|encrypted_content/);
});

test('a compiled Chat Gemini text-part signature projects as text with no signature on the wire', async () => {
  const base = providerHarness();
  let completions = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async () => {
      completions += 1;
      return Response.json({
        responseId: 'signed-text-response',
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ text: 'Hello.', thoughtSignature: 'cHJpdmF0ZS1zdGF0ZQ==' }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, messages: [{ role: 'user', content: 'Hello' }] }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(completions, 1);
  assert.equal((JSON.parse(body) as { choices: { message: { content: string } }[] }).choices[0]?.message.content, 'Hello.');
  assert.doesNotMatch(body, /cHJpdmF0ZS1zdGF0ZQ==|thoughtSignature/);
});

for (const dialect of ['chat', 'messages'] as const) {
  for (const stream of [false, true]) {
  test(`compiled ${dialect} ${stream ? 'SSE' : 'buffered'} custodies signed tools across three standard HTTP turns`, async () => {
    const base = providerHarness();
    const nativeBodies: Record<string, unknown>[] = [];
    const provider: ProviderHarness = {
      ...base,
      fetch: async (_input, init) => {
        nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const turn = nativeBodies.length;
        const native = {
          responseId: `native-tool-response-${turn}`, modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { text: `Tool ${turn}`, thoughtSignature: `text-signature-${turn}` },
            { functionCall: { id: `native-call-${turn}`, name: 'lookup', args: { turn } }, thoughtSignature: `tool-signature-${turn}` },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        };
        return stream ? googleSse([native]) : Response.json(native);
      },
    };
    const virtual = mintVirtualKey(0, ENV);
    const stranger = mintVirtualKey(1, ENV);
    const input = deps(provider);
    const logEntries: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...input, logger: (entry) => logEntries.push(entry), auth: { ...input.auth, virtualKeys: [virtual.entry, stranger.entry] } });
    const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
    const messages: Record<string, unknown>[] = [{ role: 'user', content: 'Use lookup' }];
    const path = dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages';
    const requestBody = () => ({ model: GOOGLE, max_tokens: 128, messages, stream,
      tools: dialect === 'chat'
        ? [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }]
        : [{ name: 'lookup', input_schema: { type: 'object', properties: { turn: { type: 'number' } } } }],
    });
    const decode = (wire: string) => !stream ? JSON.parse(wire) : (() => {
      const frames = wire.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
      if (dialect === 'chat') {
        let content = '';
        const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
        for (const frame of frames) {
          const delta = frame.choices?.[0]?.delta;
          content += delta?.content ?? '';
          for (const call of delta?.tool_calls ?? []) {
            const current = calls[call.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
            current.id += call.id ?? '';
            current.function.name += call.function?.name ?? '';
            current.function.arguments += call.function?.arguments ?? '';
          }
        }
        return { choices: [{ message: { role: 'assistant', content, tool_calls: calls } }] };
      }
      const content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }> = [];
      const argumentsByIndex = new Map<number, string>();
      for (const frame of frames) {
        if (frame.type === 'content_block_start') content[frame.index] = frame.content_block;
        if (frame.type === 'content_block_delta') {
          const block = content[frame.index]!;
          if (frame.delta.type === 'text_delta') block.text = (block.text ?? '') + frame.delta.text;
          if (frame.delta.type === 'input_json_delta') argumentsByIndex.set(frame.index, (argumentsByIndex.get(frame.index) ?? '') + frame.delta.partial_json);
        }
      }
      for (const [index, args] of argumentsByIndex) content[index]!.input = JSON.parse(args);
      return { content };
    })();
    for (let turn = 1; turn <= 3; turn += 1) {
      const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(requestBody()) });
      const wire = await response.text();
      assert.equal(response.status, 200, wire);
      assert.doesNotMatch(wire, /native-call|text-signature|tool-signature|providerState|thoughtSignature/);
      const decoded = decode(wire);
      if (dialect === 'chat') {
        const assistant = decoded.choices[0].message;
        assert.match(assistant.tool_calls[0].id, /^tokedex_public_tool_/);
        messages.push(assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: `result ${turn}` });
      } else {
        const call = decoded.content.find((part: { type: string }) => part.type === 'tool_use');
        assert.match(call.id, /^tokedex_public_tool_/);
        messages.push({ role: 'assistant', content: decoded.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: `result ${turn}` }] });
      }
      const nativeWire = JSON.stringify(nativeBodies[turn - 1]);
      assert.doesNotMatch(nativeWire, /tokedex_public_tool_/);
      for (let prior = 1; prior < turn; prior += 1) {
        assert.match(nativeWire, new RegExp(`text-signature-${prior}`));
        assert.match(nativeWire, new RegExp(`tool-signature-${prior}`));
        assert.match(nativeWire, new RegExp(`native-call-${prior}`));
        assert.match(nativeWire, new RegExp(`result ${prior}`));
      }
    }
    const wrongOwner = await app.request(path, { method: 'POST', headers: { ...headers, authorization: `Bearer ${stranger.token}` }, body: JSON.stringify(requestBody()) });
    assert.equal(wrongOwner.status, 404, await wrongOwner.text());
    assert.equal(nativeBodies.length, 3, 'wrong owner fails before provider dispatch');
    messages[0] = { role: 'user', content: 'tampered public prefix' };
    // A tampered history never receives the recorded native turn, so its
    // unsigned replayed call is judged at the codec's loss point: strict
    // refuses it by name before dispatch, and the Group's best-effort
    // default replays it behind Google's placeholder.
    const tampered = await app.request(path, {
      method: 'POST', headers: { ...headers, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(requestBody()),
    });
    const tamperedWire = await tampered.text();
    assert.equal(tampered.status, 422, tamperedWire);
    assert.match(tamperedWire, /without losing required state: \$\.input\[2\]\.providerState/);
    assert.doesNotMatch(tamperedWire, /native-call|tool-signature|text-signature/);
    assert.equal(nativeBodies.length, 3, 'tampered public history fails before provider dispatch');
    assert.equal(base.secretReads(), 3, 'rejected replay never acquires a provider secret');
    const substituted = await app.request(path, { method: 'POST', headers, body: JSON.stringify(requestBody()) });
    const substitutedWire = await substituted.text();
    assert.equal(substituted.status, 200, substitutedWire);
    assert.equal(logEntries.at(-1)?.tags, undefined, 'owned signature substitution is not fresh unleased serving');
    assert.deepEqual(
      fidelityReport(substituted).degradations.map(({ code, path }) => [code, path]),
      [['provider.degradation.google.thought_signature_substituted', '$.input']],
    );
    const substitutedNative = JSON.stringify(nativeBodies.at(-1));
    assert.match(substitutedNative, new RegExp(btoa('skip_thought_signature_validator')));
    assert.doesNotMatch(substitutedNative, /native-call|tool-signature|text-signature/);
    // The next turn echoes the substituted turn and restores its own record.
    const resumed = decode(substitutedWire);
    if (dialect === 'chat') {
      const assistant = resumed.choices[0].message;
      messages.push(assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'result 4' });
    } else {
      const call = resumed.content.find((part: { type: string }) => part.type === 'tool_use');
      messages.push({ role: 'assistant', content: resumed.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'result 4' }] });
    }
    const followUp = await app.request(path, { method: 'POST', headers, body: JSON.stringify(requestBody()) });
    assert.equal(followUp.status, 200, await followUp.text());
    const followUpNative = JSON.stringify(nativeBodies.at(-1));
    assert.match(followUpNative, /native-call-4/);
    assert.match(followUpNative, /tool-signature-4/);
    assert.doesNotMatch(followUpNative, /native-call-[123]|tool-signature-[123]/);
  });
  }
}

test('a compiled Chat history that drops an earlier tool turn is refused under strict and served unrestored at best effort', async () => {
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const turn = nativeBodies.length;
      return Response.json({
        responseId: `native-tool-response-${turn}`, modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [
          { functionCall: { id: `native-call-${turn}`, name: 'lookup', args: { turn } }, thoughtSignature: `tool-signature-${turn}` },
        ] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }];
  const send = (messages: unknown[], policy?: string) => app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...headers, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
    body: JSON.stringify({ model: GOOGLE, messages, tools }),
  });
  const messages: Record<string, unknown>[] = [{ role: 'user', content: 'Use lookup' }];
  for (let turn = 1; turn <= 2; turn += 1) {
    const response = await send(messages);
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    const assistant = (JSON.parse(wire) as { choices: { message: { tool_calls: { id: string }[] } }[] }).choices[0]!.message;
    messages.push(assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0]!.id, content: `result ${turn}` });
  }
  // A partial compaction drops turn 1's call and result and keeps turn 2.
  const dropped = [messages[0], ...messages.slice(3)];
  const refused = await send(dropped, 'strict');
  const refusedWire = await refused.text();
  assert.equal(refused.status, 422, refusedWire);
  assert.match(refusedWire, /without losing required state/);
  assert.match(refusedWire, /signature cannot be restored, because the conversation before it changed .*send x-tokedex-fidelity-policy: best_effort/);
  assert.equal(nativeBodies.length, 2, 'strict refuses before dispatch');
  const served = await send(dropped, 'best_effort');
  assert.equal(served.status, 200, await served.text());
  assert.deepEqual(fidelityReport(served).degradations.map(({ code }) => code), ['provider.degradation.google.thought_signature_substituted']);
  const sent = JSON.stringify(nativeBodies.at(-1));
  assert.match(sent, new RegExp(btoa('skip_thought_signature_validator')));
  assert.doesNotMatch(sent, /native-call-[12]|tool-signature-[12]/);
});

test('a compiled Gemini tool turn past the per-owner ceiling evicts the oldest custody record instead of refusing', async () => {
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const turn = nativeBodies.length;
      return Response.json({
        responseId: `native-tool-response-${turn}`, modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [
          { text: `Tool ${turn}`, thoughtSignature: `text-signature-${turn}` },
          { functionCall: { id: `native-call-${turn}`, name: 'lookup', args: { turn } }, thoughtSignature: `tool-signature-${turn}` },
        ] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input,
    responseContinuationStore: createInMemoryResponseContinuationStore({ maxRecords: 16, maxRecordsPerOwner: 2, maxBytes: 64 * 1024 * 1024, maxBytesPerOwner: 32 * 1024 * 1024 }),
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  // Independent sessions on one credential: each turn writes a custody record
  // and none replays an earlier one.
  for (let turn = 1; turn <= 3; turn += 1) {
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({
        model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: `Use lookup ${turn}` }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }],
      }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.match((JSON.parse(wire) as { choices: { message: { tool_calls: { id: string }[] } }[] }).choices[0]!.message.tool_calls[0]!.id, /^tokedex_public_tool_/);
  }
  assert.equal(nativeBodies.length, 3, 'the turn past the per-owner ceiling still reaches the provider');
});

for (const dialect of ['chat', 'messages'] as const) {
  test(`a compiled ${dialect} tool turn tells a full store apart from an unavailable one`, async () => {
    const path = dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages';
    const toolCall = {
      responseId: 'native-tool-response', modelVersion: GOOGLE,
      candidates: [{ index: 0, content: { role: 'model', parts: [
        { text: 'Tool', thoughtSignature: 'text-signature' },
        { functionCall: { id: 'native-call', name: 'lookup', args: {} }, thoughtSignature: 'tool-signature' },
      ] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    const body = async (failure: Error): Promise<string> => {
      const backing = createInMemoryResponseContinuationStore();
      const input = deps({ ...providerHarness(), fetch: async () => Response.json(toolCall) });
      const virtual = mintVirtualKey(0, ENV);
      const { app } = createCompiledGatewayApp({
        ...input,
        responseContinuationStore: { ...backing, reservePublicToolTurn: async () => { throw failure; } } as ReservableResponseContinuationStore,
        auth: { ...input.auth, virtualKeys: [virtual.entry] },
      });
      const response = await app.request(path, {
        method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Use lookup' }],
          tools: dialect === 'chat'
            ? [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
            : [{ name: 'lookup', input_schema: { type: 'object' } }],
        }),
      });
      assert.equal(response.status, 503);
      return await response.text();
    };

    const full = await body(new ResponseContinuationCapacityError('owner'));
    assert.match(full, /continuation storage capacity reached for this credential/);
    const exhausted = await body(new ResponseContinuationCapacityError('store'));
    assert.match(exhausted, /continuation storage capacity reached/);
    assert.doesNotMatch(exhausted, /this credential/, 'a store the caller did not fill is not attributed to it');
    const down = await body(new ResponseContinuationStoreUnavailableError(new Error('store is down')));
    assert.match(down, /compiled response continuation storage is unavailable/);
    assert.doesNotMatch(down, /capacity/);
  });
}

/** A Gemini tool turn on a scoped key, whose tool results the caller supplies. */
function pdfToolTurns(dialect: 'chat' | 'messages', stream: boolean, text = '') {
  const base = providerHarness();
  const nativeBodies: string[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(String(init?.body));
      const turn = nativeBodies.length;
      const native = {
        responseId: `native-tool-response-${turn}`, modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [
          ...(text === '' ? [] : [{ text }]),
          { functionCall: { id: `native-call-${turn}`, name: 'fetch_report', args: { page: 1 } }, thoughtSignature: `tool-signature-${turn}` },
        ] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      return stream ? googleSse([native]) : Response.json(native);
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const messages: unknown[] = [{ role: 'user', content: 'Fetch the report.' }];
  const send = () => app.request(dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages', {
    method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: GOOGLE, max_tokens: 128, stream, messages,
      tools: dialect === 'chat'
        ? [{ type: 'function', function: { name: 'fetch_report', parameters: { type: 'object', properties: { page: { type: 'number' } } } } }]
        : [{ name: 'fetch_report', input_schema: { type: 'object', properties: { page: { type: 'number' } } } }],
    }),
  });
  /** Echo the turn in `wire` and answer its call with `result`: a PDF's base64, or text. */
  const answer = (wire: string, result: { readonly pdf: string } | string) => {
    const id = /"id":"(tokedex_public_tool_[0-9a-f-]+_0)"/u.exec(wire)?.[1];
    assert.ok(id !== undefined, wire.slice(0, 500));
    if (dialect === 'chat') {
      messages.push(
        { role: 'assistant', content: text === '' ? null : text, tool_calls: [{ id, type: 'function', function: { name: 'fetch_report', arguments: '{"page":1}' } }] },
        { role: 'tool', tool_call_id: id, content: typeof result === 'string' ? result : [{ type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${result.pdf}` } }] },
      );
    } else {
      messages.push(
        { role: 'assistant', content: [...(text === '' ? [] : [{ type: 'text', text }]), { type: 'tool_use', id, name: 'fetch_report', input: { page: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: typeof result === 'string' ? result : [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: result.pdf } }] }] },
      );
    }
  };
  return { send, answer, nativeBodies, secretReads: base.secretReads };
}

/** Base64 of a PDF of this many bytes; its content does not matter here. */
function pdfOf(bytes: number): string {
  return 'A'.repeat(Math.ceil(bytes / 3) * 4);
}

for (const dialect of ['chat', 'messages'] as const) {
  for (const stream of [false, true]) {
    test(`a compiled ${dialect} ${stream ? 'SSE' : 'buffered'} tool result keeps its PDF once in custody, and one past the record is refused before dispatch`, async () => {
      // Each PDF is in both custody histories. 500 KB fitted before they shared
      // it; 900 KB fits only shared; 1.2 MB is past the 1.5 MB record alone.
      for (const [bytes, served] of [[500_000, true], [900_000, true], [1_200_000, false]] as const) {
        const label = `${bytes} bytes`;
        const turns = pdfToolTurns(dialect, stream);
        const first = await turns.send();
        const firstWire = await first.text();
        assert.equal(first.status, 200, firstWire);
        const pdf = pdfOf(bytes);
        turns.answer(firstWire, { pdf });
        const second = await turns.send();
        const secondWire = await second.text();
        if (!served) {
          assert.equal(second.status, 413, `${label}: ${secondWire.slice(0, 300)}`);
          assert.equal((JSON.parse(secondWire) as { error: { message: string } }).error.message, PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL);
          assert.equal(turns.nativeBodies.length, 1, `${label}: refused with no provider call`);
          assert.equal(turns.secretReads(), 1, `${label}: refused before any credential`);
          continue;
        }
        assert.equal(second.status, 200, `${label}: ${secondWire.slice(0, 300)}`);
        assert.ok(turns.nativeBodies[1]!.includes(pdf), label);
        // The next turn replays the PDF and both signatures from the record.
        turns.answer(secondWire, 'done');
        const third = await turns.send();
        assert.equal(third.status, 200, `${label}: ${(await third.text()).slice(0, 300)}`);
        const replayed = turns.nativeBodies[2]!;
        assert.ok(replayed.includes(pdf), label);
        assert.match(replayed, /tool-signature-1/u, label);
        assert.match(replayed, /tool-signature-2/u, label);
      }
    });
  }

  test(`a compiled ${dialect} tool turn whose output overflows its record still fails at commit, after its one provider call`, async () => {
    // Each turn's text is kept in both histories. With the PDF, the input
    // fits the record (1.44 MB) and the next output's text takes it past.
    const turns = pdfToolTurns(dialect, false, 'x'.repeat(100_000));
    const first = await turns.send();
    const firstWire = await first.text();
    assert.equal(first.status, 200, firstWire.slice(0, 300));
    turns.answer(firstWire, { pdf: pdfOf(930_000) });
    const second = await turns.send();
    const wire = await second.text();
    assert.equal(second.status, 413, wire.slice(0, 300));
    assert.equal((JSON.parse(wire) as { error: { message: string } }).error.message, PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL);
    assert.equal(turns.nativeBodies.length, 2);
  });
}

function countingPublicToolStore() {
  const backing = createInMemoryResponseContinuationStore();
  let reservations = 0;
  return {
    reservations: () => reservations,
    store: {
      ...backing,
      reservePublicToolTurn: async (...args: Parameters<typeof backing.reservePublicToolTurn>) => {
        reservations += 1;
        return backing.reservePublicToolTurn(...args);
      },
    } as ReservableResponseContinuationStore,
  };
}

for (const dialect of ['chat', 'messages'] as const) {
  test(`compiled ${dialect} text-only Gemini turns hold no custody reservation and stream before the native terminal`, async () => {
    const path = dialect === 'chat' ? '/v1/chat/completions' : '/v1/messages';
    const buffered = countingPublicToolStore();
    const base = providerHarness();
    const textOnly = {
      responseId: 'gemini-text-only', modelVersion: GOOGLE,
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    const virtual = mintVirtualKey(0, ENV);
    const input = deps({ ...base, fetch: async () => Response.json(textOnly) });
    const { app } = createCompiledGatewayApp({
      ...input, responseContinuationStore: buffered.store,
      auth: { ...input.auth, virtualKeys: [virtual.entry] },
    });
    const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
    const body = { model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Hello' }] };
    const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.match(wire, /Hello\./u);
    assert.equal(buffered.reservations(), 0, 'a text-only turn opens no 1.5 MiB custody reservation');

    const streamed = countingPublicToolStore();
    const encoder = new TextEncoder();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const streamBase = providerHarness();
    const streamInput = deps({ ...streamBase, fetch: async () => new Response(new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        responseId: 'gemini-text-stream', modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello' }] } }],
      })}\n\n`));
      await released;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        responseId: 'gemini-text-stream', modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '!' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })}\n\n`));
      controller.close();
    } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const streamApp = createCompiledGatewayApp({
      ...streamInput, responseContinuationStore: streamed.store,
      auth: { ...streamInput.auth, virtualKeys: [virtual.entry] },
    }).app;
    try {
      const streaming = await streamApp.request(path, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: true }) });
      assert.equal(streaming.status, 200);
      const reader = streaming.body!.getReader();
      const decoder = new TextDecoder();
      let seen = '';
      while (!seen.includes('Hello')) {
        const next = await reader.read();
        assert.equal(next.done, false, 'public text must arrive while the native terminal is held');
        seen += decoder.decode(next.value, { stream: true });
      }
      assert.doesNotMatch(seen, /message_stop|\[DONE\]/u, 'a text-only stream is not buffered to its terminal');
      release();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        seen += decoder.decode(next.value, { stream: true });
      }
      assert.match(seen, dialect === 'messages' ? /event: message_stop/u : /data: \[DONE\]/u);
    } finally { release(); }
    assert.equal(streamed.reservations(), 0, 'a text-only stream opens no custody reservation');
  });
}

test('a compiled Chat follow-up that drops tools still restores native custody history and pins its deployment', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { text: 'Checking.', thoughtSignature: 'text-signature-1' },
            { functionCall: { id: 'native-call-1', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'tool-signature-1' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const first = await app.request('/v1/chat/completions', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, messages: [{ role: 'user', content: 'Use lookup' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } } } }] }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire).choices[0].message;
  assert.match(assistant.tool_calls[0].id, /^tokedex_public_tool_/);
  assert.equal(counted.reservations(), 1);
  const second = await app.request('/v1/chat/completions', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, messages: [
      { role: 'user', content: 'Use lookup' },
      assistant,
      { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'result 1' },
    ] }),
  });
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'a follow-up without tools still reaches the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /native-call-1/u);
  assert.match(replayed, /text-signature-1/u);
  assert.match(replayed, /tool-signature-1/u);
  assert.match(replayed, /result 1/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
  assert.doesNotMatch(secondWire, /native-call-1|text-signature-1|tool-signature-1/u);
  assert.equal(counted.reservations(), 2, 'restoring a public handle keeps custody engaged without request tools');
});

test('a compiled Messages follow-up restores custody when the client re-serialises one turn text-first', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          // Gemini emits the call before the step's text, and closes the step
          // with a content-free signature carrier.
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'tool-signature-1' },
            { text: 'Checking.', thoughtSignature: 'text-signature-1' },
            { text: '', thoughtSignature: 'carrier-signature-1' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'lookup', input_schema: { type: 'object', properties: { turn: { type: 'number' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Use lookup' }], tools }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire) as { content: { type: string; text?: string; id?: string }[] };
  assert.deepEqual(assistant.content.map((block) => block.type), ['tool_use', 'text']);
  assert.deepEqual(assistant.content.flatMap((block) => block.type === 'text' ? [block.text] : []), ['Checking.']);
  const publicCallId = assistant.content[0]!.id!;
  assert.match(publicCallId, /^tokedex_public_tool_/u);
  const followUp = (content: unknown) => app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [
      { role: 'user', content: 'Use lookup' },
      { role: 'assistant', content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: publicCallId, content: 'result 1' }] },
    ], tools }),
  });
  const second = await followUp([...assistant.content].reverse());
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'the reordered echo still reaches the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /native-call-1/u);
  assert.match(replayed, /text-signature-1/u);
  assert.match(replayed, /tool-signature-1/u);
  assert.match(replayed, /result 1/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
  assert.doesNotMatch(secondWire, /native-call-1|text-signature-1|tool-signature-1/u);
  const edited = await followUp([{ type: 'text', text: 'Edited.' }, assistant.content[0]]);
  assert.equal(edited.status, 400, await edited.text());
  assert.equal(nativeBodies.length, 2, 'an edited assistant turn never reaches the provider');
});

test('a compiled Messages follow-up restores custody when the client re-serialises tool input in another key order', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'bash', args: { description: 'List the files', command: 'ls -a' } }, thoughtSignature: 'tool-signature-1' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'List files' }], tools }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  // The public projection keeps the provider's own member order, which is not
  // the order the tool schema declares.
  assert.ok(firstWire.indexOf('"description"') < firstWire.indexOf('"command"'));
  const assistant = JSON.parse(firstWire) as { content: { type: string; id?: string; input?: Record<string, unknown> }[] };
  const call = assistant.content.find((block) => block.type === 'tool_use')!;
  assert.deepEqual(call.input, { description: 'List the files', command: 'ls -a' });
  const publicCallId = call.id!;
  const followUp = (toolInput: unknown) => app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [
      { role: 'user', content: 'List files' },
      { role: 'assistant', content: [{ type: 'tool_use', id: publicCallId, name: 'bash', input: toolInput }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: publicCallId, content: 'a b' }] },
    ], tools }),
  });
  const second = await followUp({ command: 'ls -a', description: 'List the files' });
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'the re-ordered tool input still reaches the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /native-call-1/u);
  assert.match(replayed, /tool-signature-1/u);
  assert.match(replayed, /"description":"List the files","command":"ls -a"/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
  const edited = await followUp({ command: 'ls -al', description: 'List the files' });
  assert.equal(edited.status, 400, await edited.text());
  const widened = await followUp({ command: 'ls -a', description: 'List the files', timeout: 5 });
  assert.equal(widened.status, 400, await widened.text());
  assert.equal(nativeBodies.length, 2, 'an edited tool input never reaches the provider');
});

test('a compiled Messages follow-up restores custody when the client echoes the minting schema default', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'Edit', args: { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' } }, thoughtSignature: 'tool-signature-1' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Edited.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{
    name: 'Edit',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean', default: false },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, tools, messages: [{ role: 'user', content: 'Rename x to y' }] }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire) as { content: { type: string; id?: string; input?: Record<string, unknown> }[] };
  const call = assistant.content.find((block) => block.type === 'tool_use')!;
  assert.deepEqual(call.input, { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' });
  const followUp = (toolInput: unknown, followUpTools: unknown = tools) => app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, ...(followUpTools === undefined ? {} : { tools: followUpTools }), messages: [
      { role: 'user', content: 'Rename x to y' },
      { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'Edit', input: toolInput }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'edited' }] },
    ] }),
  });
  const second = await followUp({ replace_all: false, file_path: 'src/a.ts', old_string: 'x', new_string: 'y' });
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'the echoed default still reaches the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /native-call-1/u);
  assert.match(replayed, /tool-signature-1/u);
  assert.match(replayed, /"file_path":"src\/a\.ts","old_string":"x","new_string":"y"/u);
  // `replace_all` still travels in the forwarded tool schema; only the replayed
  // call arguments must stay exactly what the provider emitted.
  assert.doesNotMatch(replayed, /"args":\{[^{}]*"replace_all"/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
  // The record carries the default, so the follow-up need not resend the tool.
  const withoutTools = await followUp({ replace_all: false, file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }, undefined);
  assert.equal(withoutTools.status, 200, await withoutTools.text());
  assert.equal(nativeBodies.length, 3);
  const flipped = await followUp({ replace_all: true, file_path: 'src/a.ts', old_string: 'x', new_string: 'y' });
  assert.equal(flipped.status, 400, await flipped.text());
  // A follow-up that redeclares the default cannot authorise a different call.
  const swapped = tools.map((tool) => ({
    ...tool,
    input_schema: {
      ...tool.input_schema,
      properties: { ...tool.input_schema.properties, replace_all: { type: 'boolean', default: true } },
    },
  }));
  const swappedSchema = await followUp({ replace_all: true, file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }, swapped);
  assert.equal(swappedSchema.status, 400, await swappedSchema.text());
  const undeclared = await followUp({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y', dry_run: false });
  assert.equal(undeclared.status, 400, await undeclared.text());
  assert.equal(nativeBodies.length, 3, 'a changed tool input never reaches the provider');
});

test('a compiled Messages follow-up restores custody for parallel tool calls answered in one user turn', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'bash', args: { command: 'ls' } }, thoughtSignature: 'tool-signature-1' },
            { functionCall: { id: 'native-call-2', name: 'bash', args: { command: 'pwd' } } },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Call both tools now' }], tools }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire) as { content: { type: string; id?: string }[] };
  const publicCallIds = assistant.content.flatMap((block) => block.type === 'tool_use' ? [block.id!] : []);
  assert.equal(publicCallIds.length, 2, firstWire);
  const followUp = (results: readonly unknown[][]) => app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [
      { role: 'user', content: 'Call both tools now' },
      { role: 'assistant', content: assistant.content },
      ...results.map((content) => ({ role: 'user', content })),
    ], tools }),
  });
  const second = await followUp([[
    { type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' },
    { type: 'tool_result', tool_use_id: publicCallIds[1], content: '/tmp' },
  ]]);
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'both parallel results reach the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /"functionCall":\{"id":"native-call-1","name":"bash","args":\{"command":"ls"\}\},"thoughtSignature":"tool-signature-1"/u);
  assert.match(replayed, /"functionCall":\{"id":"native-call-2","name":"bash","args":\{"command":"pwd"\}\}\}\]/u);
  assert.deepEqual(
    (nativeBodies[1] as { readonly contents: readonly { readonly role: string; readonly parts: readonly Record<string, unknown>[] }[] }).contents.at(-1),
    { role: 'user', parts: [
      { functionResponse: { id: 'native-call-1', name: 'bash', response: { result: 'a b' } } },
      { functionResponse: { id: 'native-call-2', name: 'bash', response: { result: '/tmp' } } },
    ] },
  );
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
  const reversed = await followUp([[
    { type: 'tool_result', tool_use_id: publicCallIds[1], content: '/tmp' },
    { type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' },
  ]]);
  assert.equal(reversed.status, 200, await reversed.text());
  // Results answered out of order still name the call each one answers.
  assert.deepEqual(
    (nativeBodies[2] as { readonly contents: readonly { readonly parts: readonly Record<string, unknown>[] }[] }).contents.at(-1)?.parts,
    [
      { functionResponse: { id: 'native-call-2', name: 'bash', response: { result: '/tmp' } } },
      { functionResponse: { id: 'native-call-1', name: 'bash', response: { result: 'a b' } } },
    ],
  );
  const split = await followUp([
    [{ type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' }],
    [{ type: 'tool_result', tool_use_id: publicCallIds[1], content: '/tmp' }],
  ]);
  assert.equal(split.status, 200, await split.text());
  assert.equal(nativeBodies.length, 4, 'every parallel result grouping reaches the provider');
  const firstOnly = await followUp([[{ type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' }]]);
  assert.equal(firstOnly.status, 200, await firstOnly.text());
  assert.equal(nativeBodies.length, 5, 'a partial parallel result set still reaches the provider');
  const edited = await followUp([[
    { type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' },
    { type: 'tool_result', tool_use_id: 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_1', content: '/tmp' },
  ]]);
  assert.equal(edited.status, 404, await edited.text());
  assert.equal(nativeBodies.length, 5, 'a foreign result handle never reaches the provider');
});

test('a compiled Messages follow-up refuses under strict, and substitutes at best effort, a parallel tool turn Gemini signed on its later call', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { functionCall: { id: 'native-call-1', name: 'bash', args: { command: 'ls' } } },
            { functionCall: { id: 'native-call-2', name: 'bash', args: { command: 'pwd' } }, thoughtSignature: 'tool-signature-2' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Call both tools now' }], tools }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire) as { content: { type: string; id?: string }[] };
  const publicCallIds = assistant.content.flatMap((block) => block.type === 'tool_use' ? [block.id!] : []);
  assert.equal(publicCallIds.length, 2, firstWire);
  const followUp = (policy: 'strict' | 'best_effort') => app.request('/v1/messages', {
    method: 'POST', headers: { ...headers, 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [
      { role: 'user', content: 'Call both tools now' },
      { role: 'assistant', content: assistant.content },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' },
        { type: 'tool_result', tool_use_id: publicCallIds[1], content: '/tmp' },
      ] },
    ], tools }),
  });
  const second = await followUp('strict');
  assert.equal(second.status, 422, await second.text());
  assert.equal(nativeBodies.length, 1, 'a strict turn whose first call is unsigned never reaches the provider');
  const substituted = await followUp('best_effort');
  assert.equal(substituted.status, 200, await substituted.text());
  assert.deepEqual(fidelityReport(substituted).degradations.map(({ code }) => code), ['provider.degradation.google.thought_signature_substituted']);
  const replayed = (nativeBodies[1]?.contents as { parts: { thoughtSignature?: string }[] }[])[1]?.parts.map((part) => part.thoughtSignature);
  assert.deepEqual(replayed, [btoa('skip_thought_signature_validator'), 'tool-signature-2']);
});

test('a compiled Messages stream records parallel tool calls and replays both results', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return nativeBodies.length === 1
        ? googleSse([
          {
            responseId: 'native-tool-stream', modelVersion: GOOGLE,
            candidates: [{ index: 0, content: { role: 'model', parts: [
              { functionCall: { id: 'native-call-1', name: 'bash', args: { command: 'ls' } }, thoughtSignature: 'tool-signature-1' },
            ] } }],
          },
          {
            responseId: 'native-tool-stream', modelVersion: GOOGLE,
            candidates: [{ index: 0, content: { role: 'model', parts: [
              { functionCall: { id: 'native-call-2', name: 'bash', args: { command: 'pwd' } } },
            ] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          },
        ])
        : Response.json({
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, stream: true, messages: [{ role: 'user', content: 'Call both tools now' }], tools }),
  });
  assert.equal(first.status, 200);
  const streamed = await first.text();
  const publicCallIds = [...streamed.matchAll(/"id":"(tokedex_public_tool_[0-9a-f-]+_\d+)"/gu)].map((match) => match[1]!);
  assert.equal(new Set(publicCallIds).size, 2, streamed);
  assert.doesNotMatch(streamed, /native-call-1|tool-signature-1/u);
  const second = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, messages: [
      { role: 'user', content: 'Call both tools now' },
      { role: 'assistant', content: [
        { type: 'tool_use', id: publicCallIds[0], name: 'bash', input: { command: 'ls' } },
        { type: 'tool_use', id: publicCallIds[1], name: 'bash', input: { command: 'pwd' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: publicCallIds[0], content: 'a b' },
        { type: 'tool_result', tool_use_id: publicCallIds[1], content: '/tmp' },
      ] },
    ], tools }),
  });
  assert.equal(second.status, 200, await second.text());
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /"functionCall":\{"id":"native-call-1","name":"bash","args":\{"command":"ls"\}\},"thoughtSignature":"tool-signature-1"/u);
  assert.match(replayed, /"functionCall":\{"id":"native-call-2","name":"bash","args":\{"command":"pwd"\}\}\}\]/u);
  assert.match(replayed, /"functionResponse":\{"id":"native-call-1","name":"bash","response":\{"result":"a b"\}\}\},\{"functionResponse":\{"id":"native-call-2","name":"bash","response":\{"result":"\/tmp"\}\}\}/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
});

// Anthropic clients keep exactly one trailing cache_control breakpoint, so the
// same user text arrives as a one-block array while it holds the breakpoint and
// as a bare string once the breakpoint moves to the tool result.
test('a compiled Messages follow-up restores custody when a moved cache breakpoint reshapes the echoed user text', async () => {
  const counted = countingPublicToolStore();
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(nativeBodies.length === 1
        ? {
          responseId: 'native-tool-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { text: 'Checking.', thoughtSignature: 'text-signature-1' },
            { functionCall: { id: 'native-call-1', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'tool-signature-1' },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }
        : {
          responseId: 'native-answer-response', modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({
    ...input, responseContinuationStore: counted.store,
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [{ name: 'lookup', input_schema: { type: 'object', properties: { turn: { type: 'number' } } } }];
  const first = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, tools, messages: [
      { role: 'user', content: [{ type: 'text', text: 'Use lookup', cache_control: { type: 'ephemeral' } }] },
    ] }),
  });
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const assistant = JSON.parse(firstWire) as { content: { type: string; text?: string; id?: string }[] };
  const publicCallId = assistant.content.find((block) => block.type === 'tool_use')?.id;
  assert.match(String(publicCallId), /^tokedex_public_tool_/u);
  const second = await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, tools, messages: [
      { role: 'user', content: 'Use lookup' },
      { role: 'assistant', content: assistant.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: publicCallId, content: 'result 1', cache_control: { type: 'ephemeral' } }] },
    ] }),
  });
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  assert.equal(nativeBodies.length, 2, 'the reshaped echo still reaches the provider');
  const replayed = JSON.stringify(nativeBodies[1]);
  assert.match(replayed, /native-call-1/u);
  assert.match(replayed, /tool-signature-1/u);
  assert.match(replayed, /result 1/u);
  assert.doesNotMatch(replayed, /tokedex_public_tool_/u);
});


// The Messages projection declares the drops a Gemini target has no carrier
// for; custody (a virtual key) must report them as the direct path does.
async function projectedDropsOverTwoTurns(model: string, custody: boolean, stream = false): Promise<readonly (readonly string[])[]> {
  const base = providerHarness();
  let googleCalls = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, _init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('generativelanguage.googleapis.com')) {
        return Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 });
      }
      googleCalls += 1;
      const answer = {
        responseId: `gemini-${googleCalls}`, modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: googleCalls === 1
          ? [{ functionCall: { name: 'lookup', args: { city: 'Paris' } }, thoughtSignature: 'SIG_GEMINI==' }]
          : [{ text: 'Sunny.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      assert.equal(url.includes(':streamGenerateContent'), stream, url);
      return stream ? googleSse([answer]) : Response.json(answer);
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const headers = {
    authorization: custody ? `Bearer ${virtual.token}` : masterHeaders.authorization,
    'content-type': 'application/json',
    'anthropic-beta': 'interleaved-thinking-2025-05-14',
    'x-tokedex-fidelity-policy': 'best_effort',
  };
  const prompt = { role: 'user', content: 'Weather in Paris?' };
  const send = async (messages: readonly unknown[]): Promise<Response> => await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({
      model, max_tokens: 2048, messages, ...(stream ? { stream } : {}),
      system: [{ type: 'text', text: 'Be terse.', cache_control: { type: 'ephemeral' } }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
    }),
  });
  const codes = (response: Response): readonly string[] => ((JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as {
    degradations?: readonly { code: string }[];
  } | null)?.degradations ?? []).map((entry) => entry.code).sort();
  const first = await send([prompt]);
  const firstWire = await first.text();
  assert.equal(first.status, 200, `${model}: ${firstWire}`);
  type Block = { type: string; id?: string; input?: unknown };
  const call = stream
    ? firstWire.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as { type: string; content_block?: Block })
      .filter((event) => event.type === 'content_block_start' && event.content_block?.type === 'tool_use')
      .map((event) => ({ ...event.content_block!, input: { city: 'Paris' } }))[0]
    : (JSON.parse(firstWire) as { content: Block[] }).content.find((block) => block.type === 'tool_use');
  assert.ok(call?.id !== undefined, `${model}: expected a tool call`);
  assert.equal(call.id.startsWith('tokedex_public_tool_'), custody, `${model}: custody ${custody ? 'holds' : 'does not hold'} the turn`);
  const second = await send([
    prompt,
    { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'lookup', input: call.input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'sunny' }] },
  ]);
  assert.equal(second.status, 200, `${model}: ${await second.clone().text()}`);
  assert.equal(googleCalls, 2, model);
  return [codes(first), codes(second)];
}

for (const [label, model, projected] of [
  ['a Gemini Group', GOOGLE, ['public_beta_omitted', 'cache_control_omitted']],
  ['aa/google, which drops the thinking budget', 'aa/google', ['public_beta_omitted', 'cache_control_omitted', 'reasoning_budget_omitted']],
  ['aa/fast when its Gemini member serves', 'aa/fast', ['public_beta_omitted', 'cache_control_omitted']],
] as const) {
  test(`${label} reports its projected Messages drops the same with or without tool custody`, async () => {
    // Without custody the next turn has no signature to restore, which the
    // codec reports on its own; everything else must match.
    const substituted = 'provider.degradation.google.thought_signature_substituted';
    const direct = await projectedDropsOverTwoTurns(model, false);
    const held = await projectedDropsOverTwoTurns(model, true);
    for (const code of projected) assert.ok(direct[0]!.includes(`provider.degradation.google.${code}`), `the direct path reports ${code}`);
    assert.deepEqual(held[0], direct[0], 'turn 1');
    assert.deepEqual(held[1]!.filter((code) => code !== substituted), direct[1]!.filter((code) => code !== substituted), 'the restored turn 2');
  });
}

test('a Gemini Group reports its projected Messages drops on streamed turns the same with or without tool custody', async () => {
  const substituted = 'provider.degradation.google.thought_signature_substituted';
  const direct = await projectedDropsOverTwoTurns(GOOGLE, false, true);
  const held = await projectedDropsOverTwoTurns(GOOGLE, true, true);
  for (const code of ['public_beta_omitted', 'cache_control_omitted']) assert.ok(direct[0]!.includes(`provider.degradation.google.${code}`), `the direct stream reports ${code}`);
  assert.deepEqual(held[0], direct[0], 'turn 1');
  assert.deepEqual(held[1]!.filter((code) => code !== substituted), direct[1]!.filter((code) => code !== substituted), 'the restored turn 2');
});

// Claude Code stamps is_error on every shell/search tool result and omits it on
// file reads, so a session's second tool round is the first one carrying the flag.
async function claudeCodeTwoToolRound(isError: boolean): Promise<{ readonly status: number; readonly fidelity: string | null; readonly wire: readonly Record<string, unknown>[]; readonly body: string }> {
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const turn = nativeBodies.length;
      if (turn < 3) {
        return Response.json({
          responseId: `native-tool-response-${turn}`, modelVersion: GOOGLE,
          candidates: [{ index: 0, content: { role: 'model', parts: [
            { text: turn === 1 ? 'Reading the README.' : 'Searching the repo.', thoughtSignature: `text-signature-${turn}` },
            { functionCall: { id: `native-call-${turn}`, name: turn === 1 ? 'Read' : 'Bash', args: turn === 1 ? { file_path: '/repo/README.md' } : { command: 'git grep -n "cache write"' } }, thoughtSignature: `tool-signature-${turn}` },
          ] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        });
      }
      return Response.json({
        responseId: 'native-answer-response', modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Cache write is the cache-creation leg.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
      });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const tools = [
    { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    { name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
  ];
  const prompt = { role: 'user', content: 'Read the README, then grep for "cache write".' };
  const send = async (messages: readonly unknown[]): Promise<Response> => await app.request('/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: GOOGLE, max_tokens: 128, tools, messages }),
  });
  const first = await send([prompt]);
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const readTurn = (JSON.parse(firstWire) as { content: { type: string; id?: string }[] }).content;
  const readCallId = readTurn.find((block) => block.type === 'tool_use')?.id;
  const second = await send([
    prompt,
    { role: 'assistant', content: readTurn },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: readCallId, content: '1\t# tokedex\n' }] },
  ]);
  const secondWire = await second.text();
  assert.equal(second.status, 200, secondWire);
  const bashTurn = (JSON.parse(secondWire) as { content: { type: string; id?: string }[] }).content;
  const bashCallId = bashTurn.find((block) => block.type === 'tool_use')?.id;
  const third = await send([
    prompt,
    { role: 'assistant', content: readTurn },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: readCallId, content: '1\t# tokedex\n' }] },
    { role: 'assistant', content: bashTurn },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: bashCallId, content: 'docs/cache.md:72: cache write', is_error: isError }] },
  ]);
  return { status: third.status, fidelity: third.headers.get('x-tokedex-fidelity-v1'), wire: nativeBodies, body: await third.text() };
}


test('a failed Claude-Code shell round replays on Gemini as a function response error', async () => {
  const { status, fidelity, wire, body } = await claudeCodeTwoToolRound(true);
  assert.equal(status, 200, body);
  assert.equal((JSON.parse(fidelity!) as { fidelity: string }).fidelity, 'native', 'the Gemini error response shape carries the flag losslessly');
  assert.equal(wire.length, 3);
  assert.match(JSON.stringify(wire[2]), /"error":"docs\/cache\.md:72: cache write"/u);
});

test('a Claude-Code shell failure reaches a Chat member as its result with "Error: " before it, disclosed', async () => {
  const tool = { name: 'Bash', description: 'run a shell command', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };
  const send = async (isError: boolean) => {
    const provider = providerHarness({ openAiChatResponse: {
      id: 'chatcmpl_bash_1', object: 'chat.completion', created: 1, model: OPENAI_CHAT_ONLY,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_bash', type: 'function', function: { name: 'Bash', arguments: '{"command":"pnpm build"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    } });
    const app = createCompiledGatewayApp(deps(provider)).app;
    const ask = async (messages: readonly unknown[]): Promise<Response> => await app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI_CHAT_ONLY, max_tokens: 128, tools: [tool], messages }),
    });
    const prompt = { role: 'user', content: 'Run the build.' };
    const first = await ask([prompt]);
    const firstWire = await first.text();
    assert.equal(first.status, 200, firstWire);
    const call = (JSON.parse(firstWire) as { content: { type: string; id?: string }[] }).content;
    const callId = call.find((block) => block.type === 'tool_use')?.id;
    const replay = await ask([
      prompt,
      { role: 'assistant', content: call },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'error: exit 1', is_error: isError }] },
    ]);
    const toolMessage = (provider.calls[1]?.body as { messages?: { role: string; content: unknown }[] } | undefined)?.messages?.find((message) => message.role === 'tool');
    const fidelity = JSON.parse(replay.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { issues?: { code?: string }[] } | null;
    return { status: replay.status, wire: await replay.text(), upstreamCalls: provider.calls.length, toolMessage, codes: (fidelity?.issues ?? []).map((issue) => issue.code) };
  };
  const failed = await send(true);
  assert.equal(failed.status, 200, failed.wire);
  assert.equal(failed.upstreamCalls, 2);
  assert.equal(failed.toolMessage?.content, 'Error: error: exit 1');
  assert.ok(failed.codes.includes('provider.openai.tool_error_flag_inlined'), failed.codes.join(', '));
  const succeeded = await send(false);
  assert.equal(succeeded.status, 200, succeeded.wire);
  assert.equal(succeeded.upstreamCalls, 2);
  assert.equal(succeeded.toolMessage?.content, 'error: exit 1');
  assert.ok(!succeeded.codes.includes('provider.openai.tool_error_flag_inlined'));
});

test('a Messages document asking for citations is refused under strict by every other upstream, and best effort serves it without them, disclosed', async () => {
  const document = { type: 'document', title: 'notes.txt', citations: { enabled: true }, source: { type: 'text', media_type: 'text/plain', data: 'The access code is 4417.' } };
  for (const [model, code] of [
    [GOOGLE, 'provider.degradation.google.document_citations_omitted'],
    [OPENAI_CHAT_ONLY, 'provider.degradation.openai.document_citations_omitted'],
    [OPENAI_RESPONSES_ONLY, 'provider.degradation.openai.document_citations_omitted'],
    ['aa/xai', 'provider.degradation.openai.document_citations_omitted'],
  ] as const) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const send = async (policy: string) => await app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: [document, { type: 'text', text: 'What is the access code?' }] }] }),
    });
    const refused = await send('strict');
    const refusedWire = await refused.text();
    assert.equal(refused.status, 422, `${model}: ${refusedWire}`);
    assert.match(refusedWire, /without losing required state: \$\.input; a document asks for citations, which only Anthropic models return; send x-tokedex-fidelity-policy: best_effort/, model);
    assert.equal(provider.calls.length, 0, `${model}: strict refuses before dispatch`);
    const served = await send('best_effort');
    assert.equal(served.status, 200, `${model}: ${await served.text()}`);
    assert.deepEqual(fidelityReport(served).degradations.map(({ code: lossCode, path }) => ({ code: lossCode, path })), [{ code, path: '$.input' }], model);
    assert.equal(provider.calls.length, 1, model);
    const sent = JSON.stringify(provider.calls[0]!.body);
    assert.ok(sent.includes('The access code is 4417.') || sent.includes(btoa('The access code is 4417.')), `${model}: ${sent}`);
    assert.doesNotMatch(sent, /citations/, model);
  }
});

test('tool custody publishes no SSE handle before commit, on commit failure, or on cancellation', async () => {
  for (const outcome of ['complete', 'fail', 'cancel'] as const) {
    const base = providerHarness();
    const provider: ProviderHarness = { ...base, fetch: async () => googleSse([{
      responseId: 'tool-gated', modelVersion: GOOGLE,
      candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'native-gated', name: 'lookup', args: {} }, thoughtSignature: 'private-gated-signature' }] }, finishReason: 'STOP' }],
    }]) };
    const backing = createInMemoryResponseContinuationStore();
    let entered!: () => void;
    const committing = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store = { ...backing, reservePublicToolTurn: async (...args: Parameters<typeof backing.reservePublicToolTurn>) => {
      const reserved = await backing.reservePublicToolTurn(...args);
      return { release: reserved.release, commit: async (...commitArgs: Parameters<typeof reserved.commit>) => {
        entered(); await gate;
        if (outcome === 'fail') throw new ResponseContinuationCapacityError();
        await reserved.commit(...commitArgs);
      } };
    } };
    const virtual = mintVirtualKey(0, ENV);
    const input = deps(provider);
    const { app } = createCompiledGatewayApp({ ...input, responseContinuationStore: store, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
    const abort = new AbortController();
    let published = false;
    const pending = Promise.resolve(app.request('/v1/chat/completions', {
      method: 'POST', signal: abort.signal, headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: GOOGLE, stream: true, messages: [{ role: 'user', content: 'lookup' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }),
    })).then((response) => { published = true; return response; });
    await reachedBeforeAnswer(committing, pending, `${outcome}: tool commit`);
    assert.equal(published, false, 'no public response exists while commit is pending');
    if (outcome === 'cancel') abort.abort();
    release();
    const response = await pending;
    const wire = await response.text();
    if (outcome === 'complete') { assert.equal(response.status, 200, wire); assert.match(wire, /tokedex_public_tool_/); }
    else { assert.doesNotMatch(wire, /tokedex_public_tool_|native-gated|private-gated-signature/); }
    if (outcome === 'fail') assert.equal(response.status, 503, wire);
  }
});


test('compiled stored Responses preserves signed text across three standard previous_response_id requests', async () => {
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const turn = nativeBodies.length;
      return Response.json({
        responseId: `native-signed-${turn}`,
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: `Answer ${turn}`, thoughtSignature: `c2lnbmF0dXJl${turn}` }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const { app } = createCompiledGatewayApp(deps(provider));
  let previousResponseId: string | undefined;
  for (let turn = 1; turn <= 3; turn += 1) {
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: GOOGLE, input: `Question ${turn}`, ...(previousResponseId === undefined ? {} : { previous_response_id: previousResponseId }) }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /c2lnbmF0dXJl|providerState|thoughtSignature/);
    const decoded = JSON.parse(wire) as { id: string; output: Array<{ content?: Array<{ text?: string }> }> };
    assert.equal(decoded.output[0]?.content?.[0]?.text, `Answer ${turn}`);
    previousResponseId = decoded.id;
    const contents = nativeBodies[turn - 1]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.deepEqual(contents, Array.from({ length: turn * 2 - 1 }, (_, index) => index % 2 === 0
      ? { role: 'user', parts: [{ text: `Question ${index / 2 + 1}` }] }
      : { role: 'model', parts: [{ text: `Answer ${(index + 1) / 2}`, thoughtSignature: `c2lnbmF0dXJl${(index + 1) / 2}` }] }));
  }
  assert.equal(nativeBodies.length, 3);
  assert.equal(base.secretReads(), 3);
  // With no custody to retain it, the signed state is withheld under the
  // Group's reviewed drop rather than smuggled onto the public wire.
  const stateless = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, input: 'No storage', store: false }),
  });
  const statelessWire = await stateless.text();
  assert.equal(stateless.status, 200, statelessWire);
  assert.doesNotMatch(statelessWire, /c2lnbmF0dXJl|providerState|thoughtSignature/);
  assert.equal(nativeBodies.length, 4);
});

test('a price-only model metadata refresh keeps the compiled revision, so a stored Responses continuation survives the deploy', async () => {
  const installed = defaultTestAuthority();
  const authoring = installed.authoring as Parameters<typeof compileProviderConfiguration>[0];
  const snapshot = validateModelMetadataArtifact(structuredClone(installed.authoring.modelMetadata));
  const before = compileProviderConfiguration(authoring);
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(snapshot);
  const endpointId = `google-generate-content--${memberUpstream(GOOGLE)}`;
  const entry = body.endpoints.find((candidate) => candidate.endpointId === endpointId);
  assert.ok(entry);
  entry.prices = { ...entry.prices, input: String(Number(entry.prices.input) + 1), output: String(Number(entry.prices.output) + 1) };
  // The refresh reprices the schedule entry in effect; earlier ones keep their own prices.
  entry.schedule = entry.schedule.map((scheduled, index) => index === entry.schedule.length - 1 ? { ...scheduled, prices: entry.prices } : scheduled);
  const repriced = validateModelMetadataArtifact(sealArtifact('model-metadata.v3', body));
  assert.notEqual(repriced.contentDigest, snapshot.contentDigest);
  const after = compileProviderConfiguration({ ...authoring, modelMetadata: repriced });
  assert.equal(after.revision, before.revision);
  assert.equal(after.contentDigest, before.contentDigest);

  const store = createInMemoryResponseContinuationStore();
  const nativeBodies: Record<string, unknown>[] = [];
  const base = providerHarness();
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        responseId: `native-${nativeBodies.length}`,
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: `Answer ${nativeBodies.length}` }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const deploy = (input: unknown, metadata: ReturnType<typeof indexModelMetadata>) => {
    const base = deps(provider);
    return createCompiledGatewayApp({
      ...base,
      compiled: { ...base.compiled, input, composition: { ...base.compiled.composition, modelMetadata: metadata } },
      modelMetadata: metadata,
      responseContinuationStore: store,
    }).app;
  };
  const turn = (app: ReturnType<typeof deploy>, input: string, previous?: string) => app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, input, ...(previous === undefined ? {} : { previous_response_id: previous }) }),
  });

  const first = await turn(deploy(before, indexModelMetadata(snapshot)), 'Question 1');
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  const firstId = (JSON.parse(firstWire) as { id: string }).id;

  const second = await turn(deploy(after, indexModelMetadata(repriced)), 'Question 2', firstId);
  assert.equal(second.status, 200, await second.text());
  assert.deepEqual(nativeBodies[1]?.contents, [
    { role: 'user', parts: [{ text: 'Question 1' }] },
    { role: 'model', parts: [{ text: 'Answer 1' }] },
    { role: 'user', parts: [{ text: 'Question 2' }] },
  ]);

  // Control: a deploy whose compiled revision did move does not resume it.
  const moved = createAdminConfiguration(installed.authoring, {
    sourceEdits: {},
    addresses: { 'openai.chat-completions': { 'test/twins': { target: { modelGroupId: 'twins' }, replaces: null } } },
    modelGroups: {
      twins: {
        strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
        members: [{ sourceGroupIds: { 'openai.chat-completions': 'aa-openai-chat-completions' } }],
        maxRequestNativeAttempts: 1,
        fallbackEligibleFailureClasses: ['provider-unavailable'],
        enabled: true, listed: true,
      },
    },
  }).compiled;
  assert.notEqual(moved.revision, before.revision);
  const movedApp = deploy(moved, indexModelMetadata(repriced));
  const refused = await turn(movedApp, 'Question 2', firstId);
  assert.equal(refused.status, 404, await refused.text());
  assert.equal(nativeBodies.length, 2);
  const fresh = await turn(movedApp, 'Question 3');
  assert.equal(fresh.status, 200, await fresh.text());
});

test('compiled stored Responses streams late signed parts and replays three standard turns', async () => {
  const base = providerHarness();
  const nativeBodies: Record<string, unknown>[] = [];
  const provider: ProviderHarness = {
    ...base,
    fetch: async (_input, init) => {
      nativeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const turn = nativeBodies.length;
      return googleSse([
        { responseId: `stream-${turn}`, modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Answer ' }] } }] },
        { responseId: `stream-${turn}`, modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: String(turn), thoughtSignature: `c2lnbmF0dXJl${turn}` }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } },
      ]);
    },
  };
  const { app } = createCompiledGatewayApp(deps(provider));
  let previousResponseId: string | undefined;
  for (let turn = 1; turn <= 3; turn += 1) {
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: GOOGLE, input: `Question ${turn}`, stream: true, ...(previousResponseId === undefined ? {} : { previous_response_id: previousResponseId }) }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /c2lnbmF0dXJl|providerState|thoughtSignature|event: error/);
    const completed = wire.split('\n\n').filter((frame) => frame.startsWith('event: response.completed\n'));
    assert.equal(completed.length, 1, wire);
    const data = completed[0]!.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    const decoded = JSON.parse(data) as { response: { id: string; output: Array<{ content?: Array<{ text?: string }> }> } };
    assert.equal(decoded.response.output.flatMap((item) => item.content ?? []).map((part) => part.text).join(''), `Answer ${turn}`);
    previousResponseId = decoded.response.id;
    const contents = nativeBodies[turn - 1]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.deepEqual(contents, Array.from({ length: turn * 2 - 1 }, (_, index) => index % 2 === 0
      ? { role: 'user', parts: [{ text: `Question ${index / 2 + 1}` }] }
      : { role: 'model', parts: [{ text: 'Answer ' }, { text: String((index + 1) / 2), thoughtSignature: `c2lnbmF0dXJl${(index + 1) / 2}` }] }));
  }
  assert.equal(nativeBodies.length, 3);
});

test('stored Responses publishes no stream handle before commit, on commit failure, or on cancellation', async () => {
  for (const outcome of ['complete', 'fail', 'cancel'] as const) {
    const base = providerHarness();
    let dispatches = 0;
    const provider: ProviderHarness = { ...base, fetch: async () => {
      dispatches += 1;
      return googleSse([{ responseId: 'signed-stream', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello', thoughtSignature: 'c2lnbmF0dXJl' }] }, finishReason: 'STOP' }] }]);
    } };
    let entered!: () => void;
    const committing = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let commits = 0;
    const store: ReservableResponseContinuationStore = {
      get: async () => undefined, put: async () => undefined,
      reserveWrite: async () => ({ commit: async () => {
        entered();
        await gate;
        if (outcome === 'fail') throw new ResponseContinuationCapacityError();
        commits += 1;
      }, release: async () => undefined }),
    };
    const { app } = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store });
    const abort = new AbortController();
    let published = false;
    const pending = Promise.resolve(app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders, signal: abort.signal,
      body: JSON.stringify({ model: GOOGLE, input: 'Hello', stream: true }),
    })).then((response) => { published = true; return response; });
    await reachedBeforeAnswer(committing, pending, `${outcome}: stored response commit`);
    assert.equal(published, false, `${outcome}: headers and usable IDs wait for commit`);
    if (outcome === 'cancel') abort.abort();
    release();
    const response = await pending;
    const wire = await response.text();
    if (outcome === 'complete') {
      assert.equal(response.status, 200, wire);
      assert.match(wire, /event: response.completed/);
      assert.equal(commits, 1);
    } else {
      assert.notEqual(response.status, 200, wire);
      if (outcome === 'fail') assert.equal(response.status, 503);
      assert.doesNotMatch(wire, /event: response.created|event: response.completed|"id":"resp_/);
    }
    assert.equal(dispatches, 1, `${outcome}: no second provider attempt`);
  }
});

test('stored Responses discards an uncommitted failed attempt before publishing the successful retry', async () => {
  const base = providerHarness();
  let attempts = 0;
  const provider: ProviderHarness = { ...base, fetch: async () => {
    attempts += 1;
    if (attempts === 1) {
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        if (!sent) {
          sent = true;
          const frame = { responseId: 'failed-attempt', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'FAILED_PRIVATE_PREFIX' }] } }] };
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
        } else controller.error(new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'test', model: 'test', message: 'transient fixture' }));
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return googleSse([{ responseId: 'successful-attempt', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'SUCCESS', thoughtSignature: 'c2lnbmF0dXJl' }] }, finishReason: 'STOP' }] }]);
  } };
  const input = twoMemberRetryArtifact(GOOGLE, 'openai.responses');
  const admitted = compiled(provider, input, input.routingStrategies[0]);
  const { app } = createCompiledGatewayApp({ ...deps(provider), ...admitted });
  const response = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, input: 'Hello', stream: true }),
  });
  const wire = await response.text();
  assert.equal(response.status, 200, wire);
  assert.equal(attempts, 2);
  assert.match(wire, /SUCCESS/);
  assert.doesNotMatch(wire, /FAILED_PRIVATE_PREFIX|failed-attempt|c2lnbmF0dXJl/);
  assert.equal(wire.split('event: response.completed\n').length - 1, 1);
});

function depsForCompiledInput(harness: ProviderHarness, input: unknown): CompiledGatewayDeps {
  const admitted = compiled(harness, input);
  return {
    compiled: admitted.compiled,
    bindings: [],
    tenantId: admitted.tenantId,
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  };
}

function depsWithCompiledInput(harness: ProviderHarness, input: unknown, on: typeof authority = authority): CompiledGatewayDeps {
  const admitted = compiled(harness, input, undefined, on);
  return {
    compiled: admitted.compiled,
    bindings: bindings(),
    tenantId: admitted.tenantId,
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  };
}

function bindings(marker?: string): readonly DialectBinding[] {
  const chat = compiledOpenAiChatBinding();
  if (marker === undefined) return [chat, compiledResponsesBinding(), compiledAnthropicMessagesBinding()];
  const tagged: DialectBinding = {
    ...chat,
    codec: {
      ...chat.codec,
      encode(result, publicModel) {
        const encoded = chat.codec.encode(result, publicModel);
        if (typeof encoded !== 'object' || encoded === null || Array.isArray(encoded)) throw new Error('expected an object response');
        return { ...encoded, marker };
      },
    },
  };
  return [tagged, compiledResponsesBinding(), compiledAnthropicMessagesBinding()];
}

function snapshotInput(harness: ProviderHarness, marker?: string): CompiledGatewaySnapshotInput & { readonly tenantId: string } {
  const admitted = compiled(harness);
  return { tenantId: admitted.tenantId, compiled: admitted.compiled, bindings: bindings(marker) };
}

function deferredProviderHarness(): {
  readonly harness: ProviderHarness;
  readonly started: Promise<void>;
  release(): void;
} {
  const base = providerHarness();
  let began!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    began();
    await blocked;
    return base.fetch(input, init);
  };
  return { harness: { ...base, fetch }, started, release: unblock };
}

function gatedResponsesStreamProvider(events: readonly unknown[], gateAfter: number): {
  readonly harness: ProviderHarness;
  release(): void;
} {
  const base = providerHarness();
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let released = false;
  let cancelled = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const recorded = await base.fetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://api.openai.com/v1/responses' || base.calls.at(-1)?.body.stream !== true) return recorded;
    return new Response(new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
        for (const event of events.slice(0, gateAfter)) streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return {
    harness: { ...base, fetch },
    release() {
      if (released) return;
      released = true;
      // A client that cancelled its stream has already torn the upstream body down.
      if (controller === undefined || cancelled) return;
      for (const event of events.slice(gateAfter)) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  };
}

async function withBlockedAmbientFetch<Result>(run: () => Promise<Result>): Promise<Result> {
  const before = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error('compiled provider request escaped the injected fetch port'); });
  try {
    return await run();
  } finally {
    globalThis.fetch = before;
  }
}

async function postOverLocalhost(provider: ProviderHarness, path: string, body: unknown, input = deps(provider), token = 'master'): Promise<Response> {
  return withBlockedAmbientFetch(async () => {
    const gateway = await startCompiledNodeGateway(input, { port: 0, hostname: '127.0.0.1' });
    try {
      return await loopbackFetch(`http://127.0.0.1:${gateway.port}${path}`, {
        method: 'POST', headers: { ...masterHeaders, authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      });
    } finally {
      await gateway.close();
    }
  });
}

test('compiled Node fixture serves one public request only through its injected transport', async () => {
  const provider = providerHarness();
  const response = await postOverLocalhost(provider, '/v1/chat/completions', {
    model: OPENAI, messages: [{ role: 'user', content: 'fixture request' }],
  });
  assert.equal(response.status, 200);
  assert.equal(provider.calls.length, 1, 'one public request reaches exactly one injected native transport');
  assert.equal(provider.calls[0]?.body.model, memberUpstream(OPENAI));
});

test('compiled Node fixture admits a restricted virtual key only for its reviewed public model', async () => {
  const provider = providerHarness();
  const virtual = mintVirtualKey(0, ENV);
  const allowed = OPENAI;
  const input = deps(provider);
  const response = await postOverLocalhost(provider, '/v1/chat/completions', {
    model: allowed, messages: [{ role: 'user', content: 'restricted fixture request' }],
  }, { ...input, auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [allowed] }] } }, virtual.token);
  assert.equal(response.status, 200);
  assert.equal(provider.calls.length, 1);
  const denied = await postOverLocalhost(provider, '/v1/chat/completions', {
    model: OPENAI_STRICT, messages: [{ role: 'user', content: 'must not dispatch' }],
  }, { ...input, auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [allowed] }] } }, virtual.token);
  assert.equal(denied.status, 403);
  assert.equal(provider.calls.length, 1, 'the forbidden model must not reach native transport');
});

function streamPost(body: ReadableStream<Uint8Array>, token = 'master'): Request {
  return new Request('http://compiled.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body,
    duplex: 'half',
  } as RequestInit);
}


// Strict refuses the reviewed effort-none degradation by its path, and says
// how to get the request served.
const LUNA_CHAT_TOOLS_STRICT_REFUSAL = 'request cannot be represented by this deployment without losing required state: $.reasoning.effort; tools on this model require reasoning_effort "none" on Chat Completions: send it, send x-tokedex-fidelity-policy: best_effort to have it sent for you, or use /v1/responses for reasoning with tools';

test('compiled gateway admits explicit Chat effort none on OpenAI, preserves it on replay, and rejects other strict efforts before fetch', async () => {
  const provider = providerHarness({ openAiChatResponse: {
    id: 'chatcmpl_luna_tool', object: 'chat.completion', created: 1, model: OPENAI,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } });
  const app = createCompiledGatewayApp(deps(provider)).app;
  const tool = { type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
  const first = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, reasoning_effort: 'none', tools: [tool], tool_choice: { type: 'function', function: { name: 'get_weather' } }, parallel_tool_calls: false, messages: [{ role: 'user', content: 'Weather in Paris?' }] }),
  });
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json() as { choices: Array<{ message: unknown }> };
  const replay = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, reasoning_effort: 'none', tools: [tool], messages: [
      { role: 'user', content: 'Weather in Paris?' },
      firstBody.choices[0]?.message,
      { role: 'tool', tool_call_id: 'call_weather', content: '{"tempC":22}' },
    ], tool_choice: { type: 'function', function: { name: 'get_weather' } }, parallel_tool_calls: false }),
  });
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.equal(provider.calls.length, 2);
  for (const call of provider.calls) assert.equal(call.body.reasoning_effort, 'none');
  assert.ok(Array.isArray(provider.calls[0]?.body.tools), 'the admitted call carries the declared tools alongside the effort');
  assert.match(JSON.stringify(provider.calls[1]?.body.messages), /tool_call_id/u);
  const rejected = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, reasoning_effort: 'high', messages: [{ role: 'user', content: 'reject' }] }),
  });
  assert.equal(rejected.status, 422);
  assert.equal(provider.calls.length, 2, 'unsupported explicit reasoning cannot reach the native fetch');
  const unstated = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: OPENAI, tools: [tool], messages: [{ role: 'user', content: 'Weather in Paris?' }] }),
  });
  assert.equal(unstated.status, 422, await unstated.clone().text());
  assert.deepEqual(await unstated.json(), { error: {
    code: 'unsupported',
    message: LUNA_CHAT_TOOLS_STRICT_REFUSAL,
    type: 'invalid_request_error',
  } }, 'the caller is told which control it is missing, without a Group id');
  assert.equal(provider.calls.length, 2, 'strict tools without the admitted none effort cannot reach the native fetch');
});



test('a non-Chat Group refused by the same effort-none tool rule keeps the unnamed public message', async () => {
  const source = syntheticFourthCompiled({ effortNoneTools: true });
  let invocations = 0;
  const built = createCompiledGatewayApp({
    tenantId: source.tenantId,
    compiled: {
      input: source,
      composition: syntheticFourthComposition(source, () => defineProvider({
        name: 'synthetic-fourth-provider', capabilities: [] as const,
        analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
        async chat(request: ChatRequest): Promise<ChatResponse> {
          return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        },
        async invoke(request: CanonicalResponseRequest) {
          invocations += 1;
          return {
            responses: [{ id: 'synthetic-response', object: 'response', provider: 'synthetic', model: request.model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' } }],
            coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
          };
        },
      }), { effortNoneTools: true }),
      ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() },
    },
    bindings: [{
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
      method: 'POST', path: '/v1/synthetic-fourth',
      codec: {
        decode(body: unknown) {
          const { model, effort } = body as { model?: unknown; effort?: unknown };
          if (model !== SYNTHETIC_FOURTH_ADDRESS.publicModelId) throw new Error('invalid synthetic model');
          return {
            model, input: 'synthetic request',
            tools: [{ type: 'function' as const, name: 'get_weather', parameters: { type: 'object', properties: {} } }],
            ...(effort === undefined ? {} : { reasoning: { effort: effort as 'none' } }),
          };
        },
        encode(result, publicModel) { return { model: publicModel, total_tokens: result.responses[0]?.usage?.totalTokens }; },
      },
    }],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  });
  const refused = await built.app.request('/v1/synthetic-fourth', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: SYNTHETIC_FOURTH_ADDRESS.publicModelId }),
  });
  assert.equal(refused.status, 422, await refused.clone().text());
  assert.equal((await refused.json() as { error: { message: string } }).error.message, 'request is not supported', 'a non-Chat caller is never told to use Chat Completions or Responses');
  assert.equal(invocations, 0);
  const admitted = await built.app.request('/v1/synthetic-fourth', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: SYNTHETIC_FOURTH_ADDRESS.publicModelId, effort: 'none' }),
  });
  assert.equal(admitted.status, 200, await admitted.clone().text());
  assert.equal(invocations, 1, 'the rule itself still applies off the Chat dialect');
});

test('compiled Chat tools are admitted for the cross-dialect Groups and refused only where the upstream rule bites strictly', async () => {
  const tool = { type: 'function', function: { name: 'get_weather', description: 'get weather', parameters: { type: 'object', properties: { location: { type: 'string' } }, required: ['location'] } } };
  const request = (model: string, extra: Record<string, unknown> = {}) => ({
    method: 'POST' as const, headers: masterHeaders,
    body: JSON.stringify({ model, max_tokens: 256, tools: [tool], messages: [{ role: 'user', content: 'weather in paris?' }], ...extra }),
  });
  for (const model of [ANTHROPIC, GOOGLE] as const) {
    const provider = providerHarness();
    const app = createCompiledGatewayApp(deps(provider)).app;
    const response = await app.request('/v1/chat/completions', request(model));
    assert.equal(response.status, 200, `${model}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 1, model);
  }
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const admitted = await app.request('/v1/chat/completions', request(OPENAI, { reasoning_effort: 'none' }));
  assert.equal(admitted.status, 200, await admitted.clone().text());
  assert.equal(provider.calls[0]?.body.reasoning_effort, 'none');
  assert.ok(Array.isArray(provider.calls[0]?.body.tools));
  const refused = await app.request('/v1/chat/completions', { ...request(OPENAI), headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' } });
  assert.equal(refused.status, 422, await refused.clone().text());
  assert.equal((await refused.json() as { error: { message: string } }).error.message, LUNA_CHAT_TOOLS_STRICT_REFUSAL);
  // A Group that admits no tool behaviour at all is a different refusal,
  // named by the capability it lacks.
  const unbound = await app.request('/v1/chat/completions', request(OPENAI_STRICT));
  assert.equal(unbound.status, 422, await unbound.clone().text());
  assert.equal((await unbound.json() as { error: { message: string } }).error.message, 'function tools and tool calls are not supported by this model');
  assert.equal(provider.calls.length, 1, 'only the admitted Luna call reaches the upstream');
});


// Installed gateway binding, verifier, scope and provider credential custody.
for (const carrier of ['native', 'bearer', 'both'] as const) {
  test(`Messages authentication accepts ${carrier} and preserves model scope and provider custody`, async () => {
    const provider = providerHarness();
    const base = deps(provider);
    const virtual = mintVirtualKey(0, ENV);
    const { app } = createCompiledGatewayApp({ ...base, auth: { ...base.auth,
      virtualKeys: [{ ...virtual.entry, allowedModels: [ANTHROPIC] }],
    } });
    const headers = { 'content-type': 'application/json',
      ...(carrier === 'bearer' ? {} : { 'x-api-key': virtual.token }),
      ...(carrier === 'native' ? {} : { authorization: `Bearer ${virtual.token}` }),
    };
    const call = (model: string) => app.request('/v1/messages?beta=true', {
      method: 'POST', headers,
      body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const accepted = await call(ANTHROPIC);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0]?.headers.get('x-api-key'), 'test-key');
    assert.equal(provider.calls[0]?.headers.get('authorization'), null);
    assert.ok(!JSON.stringify(provider.calls[0]?.body).includes(virtual.token));
    const denied = await call(OPENAI);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { error: { type: string } }).error.type, 'permission_error');
    assert.equal(provider.calls.length, 1, 'scope denial never dispatches');
  });
}

test('Messages authentication rejects conflicting, empty, malformed and missing carriers before provider credentials', async () => {
  const virtual = mintVirtualKey(0, ENV);
  const other = mintVirtualKey(0, ENV);
  const bearer = `Bearer ${virtual.token}`;
  const cases: readonly Record<string, string>[] = [
    {}, { 'x-api-key': '' }, { authorization: '' },
    { 'x-api-key': 'unknown-fixture-key' },
    { authorization: bearer, 'x-api-key': other.token },
    { authorization: bearer, 'x-api-key': '' },
    { authorization: '', 'x-api-key': virtual.token },
    { authorization: 'Basic fixture', 'x-api-key': virtual.token },
    { authorization: 'Bearer', 'x-api-key': virtual.token },
    { authorization: `${bearer}, ${bearer}`, 'x-api-key': virtual.token },
    { authorization: bearer, 'x-api-key': `${virtual.token}, ${virtual.token}` },
    { authorization: bearer, 'x-api-key': 'malformed key' },
    { authorization: `Bearer ${virtual.token} extra`, 'x-api-key': virtual.token },
    { authorization: `Bearer\t${virtual.token}`, 'x-api-key': virtual.token },
    { authorization: bearer, 'x-api-key': 'x'.repeat(513) },
  ];
  const provider = providerHarness();
  const base = deps(provider);
  const { app } = createCompiledGatewayApp({ ...base, auth: { ...base.auth, virtualKeys: [virtual.entry, other.entry] } });
  for (const headers of cases) {
    const response = await app.request('/v1/messages', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{invalid body',
    });
    assert.equal(response.status, 401, JSON.stringify(Object.keys(headers)));
    assert.deepEqual(await response.json(), { type: 'error', error: { code: 'invalid_api_key', type: 'authentication_error', message: 'authentication failed' } });
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.secretReads(), 0);
    assert.equal(provider.calls.length, 0);
  }
});

test('compiled Node accepts one-byte and 512-byte registered Bearer credentials', async () => {
  for (const token of ['x', 'x'.repeat(512)]) {
    const provider = providerHarness();
    const base = deps(provider);
    const { app } = createCompiledGatewayApp({
      ...base,
      auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(token, ENV) } },
    });
    const response = await app.request('/v1/messages', {
      method: 'POST',
      headers: { authorization: `bEaReR   ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: ANTHROPIC, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(response.status, 200, token.length.toString());
  }
});

test('compiled Responses refuses background execution before dispatch', async () => {
  for (const stream of [false, true]) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI, input: 'Hi', background: true, stream }),
    });
    assert.equal(response.status, 400, `stream=${stream}`);
    assert.deepEqual((await response.json() as { error: { code: string; message: string } }).error, {
      code: 'invalid_request', message: BACKGROUND_EXECUTION_REFUSAL, type: 'invalid_request_error',
    });
    assert.equal(provider.calls.length, 0);
  }
  const provider = providerHarness();
  const foreground = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, input: 'Hi', background: false }),
  });
  assert.equal(foreground.status, 200, await foreground.clone().text());
});

test('model discovery takes a native x-api-key as Messages does, and refuses an ambiguous pair', async () => {
  const { app } = createCompiledGatewayApp(deps(providerHarness()));
  const listed = await app.request('/v1/models', { headers: { 'x-api-key': 'master' } });
  assert.equal(listed.status, 200);
  assert.ok(((await listed.json()) as { data: readonly unknown[] }).data.length > 0);
  for (const headers of [{ 'x-api-key': 'master', authorization: 'Bearer other' }, { 'x-api-key': '' }, { 'x-api-key': 'master,master' }]) {
    assert.equal((await app.request('/v1/models', { headers })).status, 401, JSON.stringify(headers));
  }
});

test('Messages native authentication does not extend to the inventory, other inference dialects or auxiliary routes', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  for (const path of ['/v1/compiled/groups', '/v1/chat/completions', '/v1/responses']) {
    const response = await app.request(path, { method: path.includes('models') || path.includes('groups') ? 'GET' : 'POST', headers: { 'x-api-key': 'master' } });
    assert.equal(response.status, 401, path);
  }
  const batches = await app.request('/v1/messages/batches', { method: 'POST', headers: { 'x-api-key': 'master' } });
  assert.equal(batches.status, 404);
  assert.equal(provider.calls.length, 0);
});



for (const current of [
  { path: '/v1/responses', model: OPENAI_STRICT, body: (model: string) => ({ model, input: 'Hi', store: false }) },
  { path: '/v1/chat/completions', model: OPENAI_STRICT, body: (model: string) => ({ model, messages: [{ role: 'user', content: 'Hi' }] }) },
  { path: '/v1/messages', model: ANTHROPIC, body: (model: string) => ({ model, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] }) },
]) {
  test(`retired body selectors never dispatch through stale grants on ${current.path}`, async () => {
    const provider = providerHarness();
    const input = deps(provider);
    const virtual = mintVirtualKey(0, ENV);
    const retired = current.model.slice(current.model.indexOf('/') + 1);
    const { app } = createCompiledGatewayApp({ ...input,
      auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [retired] }] },
    });
    const request = (model: string) => app.request(current.path, {
      method: 'POST', headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(current.body(model)),
    });
    const missing = await request(retired);
    assert.equal(missing.status, 404, await missing.clone().text());
    const ungranted = await request(current.model);
    assert.equal(ungranted.status, 403, await ungranted.clone().text());
    assert.equal(provider.calls.length, 0, 'a stale grant cannot revive an alias or grant the installed model');
  });
}

test('the Codex Responses picker routes its recorded request under the qualified model grant', async () => {
  const slug = 'picker-fixture';
  const model = `openai/${slug}`;
  // Another maker uses the same short name. Only the OpenAI ID belongs to the picker.
  const modelIds = new Map([[OPENAI_STRICT, model], [ANTHROPIC, `other/${slug}`]]);
  const { contentDigest: _digest, ...body } = COMPILED_GATEWAY_TEST_INPUT;
  const compiled = sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, publicModelId: modelIds.get(group.publicModelId) ?? group.publicModelId })),
  });
  const provider = providerHarness();
  const input = depsWithCompiledInput(provider, compiled);
  const allowed = mintVirtualKey(0, ENV);
  const stale = mintVirtualKey(1, ENV);
  const { app, runtime } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [
    { ...allowed.entry, allowedModels: [model] }, { ...stale.entry, allowedModels: [slug] },
  ] } });
  const post = (id: string, token: string) => app.request('/v1/responses', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: codexFirstRequestFixture(id).body,
  });
  const denied = await post(slug, stale.token);
  assert.equal(denied.status, 403, await denied.text());
  const unknown = await post('unknown-picker-fixture', 'master');
  assert.equal(unknown.status, 404, await unknown.text());
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.calls.length, 0);

  for (const id of [model, slug]) {
    const response = await post(id, allowed.token);
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    assert.match(stream, /^event: response.completed$/mu);
    assert.doesNotMatch(stream, /^event: (?:response.failed|error)$/mu);
  }
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[0]?.body.input, codexFirstRequestFixture(model).expectedNativeBody['input']);
  assert.deepEqual(provider.calls[1], provider.calls[0], 'both spellings dispatch the same full native request with the same credential');

  // The operator tier reserves equivalent IDs even when its endpoint is disabled.
  for (const publicModelId of [slug, slug.toUpperCase(), slug.replace('p', 'ｐ')]) {
    runtime.replace({ ...input, operator: { models: [{ publicModelId, status: 'disabled' }] } });
    const reserved = await post(slug, 'master');
    assert.equal(reserved.status, 404, await reserved.text());
  }
  assert.equal(provider.calls.length, 2);
});

test('body model pickers share unambiguous native IDs across client APIs', async () => {
  const model = 'anthropic/fixture.anthropic.adaptive';
  const native = 'fixture-anthropic-adaptive';
  const provider = providerHarness();
  const { contentDigest: _digest, ...body } = COMPILED_GATEWAY_TEST_INPUT;
  const source = body.deploymentGroups.find((group) => group.publicModelId === ANTHROPIC && group.clientDialectId === 'anthropic.messages')!;
  const aliasGroup = (ambiguous: boolean) => sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    deploymentGroups: body.deploymentGroups.map((group) => group.publicModelId === ANTHROPIC ? { ...group, publicModelId: model } : group)
      .concat(ambiguous ? [{ ...source, groupId: 'alternate-picker-group', publicModelId: 'anthropic/fixture-anthropic.adaptive' }] : []),
  });
  const input = depsWithCompiledInput(provider, aliasGroup(false));
  const { app, runtime } = createCompiledGatewayApp(input);
  const post = (path: string, id: string) => app.request(path, {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
  });
  for (const path of ['/v1/messages', '/v1/chat/completions']) {
    for (const id of [model, native]) {
      const response = await post(path, id);
      assert.equal(response.status, 200, await response.text());
    }
  }
  assert.equal(provider.calls.length, 4);
  runtime.replace(depsWithCompiledInput(provider, aliasGroup(true)));
  const ambiguous = await post('/v1/messages', native);
  assert.equal(ambiguous.status, 404, await ambiguous.text());
  assert.equal(provider.calls.length, 4);
});

test('Google public paths share exact namespaced admission, authentication and malformed-address rejection', async () => {
  const model = 'fixture/fixture-google.v1.2';
  const { contentDigest: _digest, revision: _revision, ...body } = structuredClone(validateCompiledProviderConfiguration(compiledDocument()));
  const inputWithDottedAddress = sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    deploymentGroups: body.deploymentGroups.map((group) => group.publicModelId === GOOGLE ? { ...group, publicModelId: model } : group),
  });
  for (const basePath of [undefined, '/api/ai']) {
    const provider = providerHarness();
    const input = depsWithCompiledInput(provider, inputWithDottedAddress);
    const virtual = mintVirtualKey(0, ENV);
    const { app } = createCompiledGatewayApp({ ...input, bindings: [compiledGoogleGenerateContentBinding()],
      auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [model] }] },
      ...(basePath === undefined ? {} : { basePath }),
    });
    const request = (address: string, suffix = ':generateContent', token = virtual.token, method = 'POST') => app.request(
      `${basePath ?? ''}/v1/models/${address}${suffix}`, {
        method, headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }) } : {}),
      });
    for (const address of [model, encodeURIComponent(model)]) {
      for (const suffix of [':generateContent', ':streamGenerateContent?alt=sse', ':countTokens']) {
        const before = provider.calls.length;
        const response = await request(address, suffix);
        assert.equal(response.status, 200, `${address}${suffix}: ${await response.clone().text()}`);
        await response.text();
        assert.equal(provider.calls.length, before + 1);
        const action = suffix.split('?')[0];
        const nativeUrl = new URL(provider.calls.at(-1)!.url);
        assert.ok(nativeUrl.pathname.endsWith(`/models/${encodeURIComponent(memberUpstream(GOOGLE, 'google.generate-content'))}${action}`), nativeUrl.href);
        assert.equal(nativeUrl.search, suffix.includes('?') ? '?alt=sse' : '');
        assert.equal(provider.calls.at(-1)!.headers.get('x-goog-api-key'), 'test-key');
      }
      const lookup = await request(address, '', virtual.token, 'GET');
      assert.equal(lookup.status, 200, await lookup.clone().text());
      assert.equal((await lookup.json() as { baseModelId: string }).baseModelId, model);
      for (const suffix of [':generateContent', ':streamGenerateContent?alt=sse', ':countTokens']) {
        assert.equal((await request(address, suffix, 'invalid-credential')).status, 401);
      }
    }
    const before = provider.calls.length;
    assert.equal((await request(GOOGLE_NO_CONTEXT_WINDOW)).status, 403, 'a valid credential does not grant another installed model');
    assert.equal((await request(GOOGLE_NO_CONTEXT_WINDOW, '', virtual.token, 'GET')).status, 404, 'metadata does not disclose an ungranted model');
    const [maker, name] = model.split('/') as [string, string];
    for (const address of [name, `${maker.toUpperCase()}/${name}`, '', `${maker}/`, `/${name}`, `${maker}//${name}`,
      `${model}/extra`, `${maker}%2f${name}`, `${maker}%252F${name}`, `${maker}/%${name.charCodeAt(0).toString(16).toUpperCase()}${name.slice(1)}`,
      `${maker}%2F${name.replace('-', '%2D')}`,
      `${maker}%2F${name}/extra`, `${maker}%2F.`, `${maker}%2F..`, `${maker}%2F${name}%252Fextra`,
      `${maker}%2G${name}`, `${maker}%5C${name}`, `${model}.json`, `${model}.js`]) {
      const response = await request(address, ':generateContent', 'master');
      assert.equal(response.status, 404, `${address}: ${await response.clone().text()}`);
      assert.equal((await request(address, '', 'master', 'GET')).status, 404, address);
    }
    for (const suffix of [':streamGenerateContent', ':streamGenerateContent?alt=json', ':generateContent?alt=sse',
      ':countTokens?key=untrusted', ':embedContent', ':batchGenerateContent', ':generateContent:countTokens', ':generateContent.json']) {
      assert.equal((await request(model, suffix)).status, 404, suffix);
    }
    assert.equal(provider.calls.length, before, 'authentication, retired ids and malformed paths never dispatch');
  }
});

test('suffix-changing public MODEL renames retire the exact dated addresses without aliases', async () => {
  const provider = providerHarness();
  const admitted = compiled(provider, undefined, undefined, productionGatewayTestAuthority());
  const { app } = createCompiledGatewayApp({ ...deps(provider), ...admitted });
  const post = (model: string) => app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  const current = 'anthropic/claude-haiku-4.5';
  const response = await post(current);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json() as { model: string }).model, current);
  assert.equal(provider.calls.length, 1);
  // Haiku retained its public name. Both OpenAI models retired under both names.
  for (const retired of ['claude-haiku-4-5-20251001', 'o3-2025-04-16', 'openai/o3', 'gpt-5-nano-2025-08-07', 'openai/gpt-5-nano']) {
    const missing = await post(retired);
    assert.equal(missing.status, 404, await missing.clone().text());
    assert.equal(provider.calls.length, 1, 'an exact retired address never dispatches');
  }
});

for (const stream of [false, true]) {
  test(`compiled Messages rejects malformed fallback grammar before provider access (${stream ? 'streamed' : 'buffered'})`, async () => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
      method: 'POST', headers: { 'x-api-key': 'master', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ANTHROPIC_LENIENT, max_tokens: 32, stream,
        messages: [{ role: 'user', content: 'Hi' }],
        ...(stream
          ? { fallback_credit_token: { token: 'private-token-sentinel', mode: 'invalid' } }
          : { fallbacks: [{ model: 'private-model-sentinel', thinking: { type: 'enabled', budget_tokens: 1023 } }] }),
      }),
    });
    assert.equal(response.status, 400);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/u, 'pre-dispatch errors use the ordinary Messages error envelope');
    const wire = await response.json() as { type: string; error: { type: string; code: string; message: string } };
    assert.equal(wire.type, 'error');
    assert.equal(wire.error.type, 'invalid_request_error');
    assert.equal(wire.error.code, 'invalid_request');
    assert.match(wire.error.message, stream ? /\$\.fallback_credit_token\.mode/u : /\$\.fallbacks\[0\]\.thinking\.budget_tokens/u);
    assert.doesNotMatch(wire.error.message, /private-(?:token|model)-sentinel/u);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.secretReads(), 0);
    assert.equal(provider.calls.length, 0);
  });
}


test('compiled gateway rejects oversized native Google credentials before provider access', async () => {
  const provider = providerHarness();
  const base = deps(provider);
  const built = createCompiledGatewayApp({ ...base, bindings: [compiledGoogleGenerateContentBinding()] });
  const response = await built.app.request(`/v1/models/${GOOGLE}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'x'.repeat(513) },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }),
  });
  assert.equal(response.status, 401);
  assert.equal(provider.calls.length, 0);
});


test('admitted native Anthropic and Google paths retry one typed precommit availability failure within their sealed Group', async () => {
  const cases = [
    {
      publicModelId: ANTHROPIC_LENIENT, clientDialectId: 'anthropic.messages', bindings: [compiledAnthropicMessagesBinding()],
      path: '/v1/messages', headers: masterHeaders,
      body: { model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Retry Anthropic.' }] },
      assertPublic: async (response: Response) => assert.equal((await response.json() as { model: string }).model, ANTHROPIC_LENIENT),
    },
    {
      publicModelId: GOOGLE, clientDialectId: 'google.generate-content', bindings: [compiledGoogleGenerateContentBinding()],
      path: `/v1/models/${GOOGLE}:generateContent`, headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
      body: { contents: [{ role: 'user', parts: [{ text: 'Retry Google.' }] }] },
      assertPublic: async (response: Response) => assert.equal((await response.json() as { responseId: string }).responseId, 'google-native-response'),
    },
    {
      publicModelId: GOOGLE, clientDialectId: 'google.generate-content', bindings: [compiledGoogleGenerateContentBinding()],
      path: `/v1/models/${GOOGLE}:streamGenerateContent?alt=sse`, headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
      body: { contents: [{ role: 'user', parts: [{ text: 'Retry Google stream.' }] }] },
      assertPublic: async (response: Response) => assert.match(await response.text(), /"Hello "/),
    },
  ] as const;

  for (const current of cases) {
    const source = twoMemberRetryArtifact(current.publicModelId, current.clientDialectId);
    const base = providerHarness();
    let attempts = 0;
    const provider: ProviderHarness = {
      ...base,
      fetch: async (input, init) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'test-only unavailable' } }), {
            status: 503, headers: { 'content-type': 'application/json' },
          });
        }
        return base.fetch(input, init);
      },
    };
    const admitted = compiled(provider, source, source.routingStrategies[0]);
    const records: RequestLogEntry[] = [];
    const response = await createCompiledGatewayApp({
      tenantId: admitted.tenantId, compiled: admitted.compiled, bindings: current.bindings,
      authEnv: ENV, auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } }, logger: (entry) => records.push(entry),
    }).app.request(current.path, { method: 'POST', headers: current.headers, body: JSON.stringify(current.body) });
    assert.equal(response.status, 200, `${current.clientDialectId} should serve the sealed second member`);
    await current.assertPublic(response);
    assert.equal(attempts, 2, `${current.clientDialectId} must make exactly its sealed two attempts`);
    assert.equal(base.calls.length, 1, `${current.clientDialectId} only sends the serving attempt after the typed failure`);
    assert.equal(base.credentialFactoryAcquisitions(), 2, `${current.clientDialectId} resolves credentials only for admitted attempts`);
    assert.equal(base.secretReads(), 2, `${current.clientDialectId} reads only the two selected member credentials`);
    assert.equal(records[0]?.deploymentId, source.deploymentGroups.find((group) => group.publicModelId === current.publicModelId && group.clientDialectId === current.clientDialectId)?.deploymentIds[1]);
  }
});

test('an admitted Anthropic Messages request crosses only to its sealed compatible sibling Group before public output', async () => {
  const source = siblingFallbackArtifact(ANTHROPIC_LENIENT, 'anthropic.messages');
  const base = providerHarness();
  let attempts = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'test-only unavailable' } }), {
          status: 503, headers: { 'content-type': 'application/json' },
        });
      }
      return base.fetch(input, init);
    },
  };
  const admitted = compiled(provider, source, source.routingStrategies[0]);
  const records: RequestLogEntry[] = [];
  const response = await createCompiledGatewayApp({
    tenantId: admitted.tenantId, compiled: admitted.compiled, bindings: [compiledAnthropicMessagesBinding()],
    authEnv: ENV, auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } }, logger: (entry) => records.push(entry),
  }).app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Fallback Anthropic.' }] }),
  });
  assert.equal((await response.json() as { model: string }).model, ANTHROPIC_LENIENT, 'the root public identity is never replaced by a fallback alias');
  assert.equal(attempts, 2, 'the one root attempt then its one sibling attempt consume the sealed request budget');
  assert.equal(base.calls.length, 1);
  assert.equal(records[0]?.groupId, directGroup(ANTHROPIC_LENIENT, 'anthropic.messages'), 'observability retains the caller-admitted root Group');
  assert.equal(records[0]?.deploymentId, `anthropic-messages--${memberUpstream(ANTHROPIC_LENIENT)}--default-fallback`);
  assert.equal(response.headers.get('x-tokedex-deployment'), `anthropic-messages--${memberUpstream(ANTHROPIC_LENIENT)}--default-fallback`, 'disclosure names the deployment that served');
  assert.equal(response.headers.get('x-tokedex-strategy'), source.routingStrategies[0]?.routingStrategyId);
});

test('compiled admission rejects an incompatible native fallback before any credential or fetch port exists', () => {
  const base = providerHarness();
  assert.throws(() => incompatibleFallbackArtifact(), /cross-protocol or continuation-incompatible fallback/);
  assert.equal(base.calls.length, 0);
  assert.equal(base.credentialFactoryAcquisitions(), 0);
  assert.equal(base.secretReads(), 0);
});

test('a committed native Google SSE frame prevents a second sealed member attempt', async () => {
  const source = twoMemberRetryArtifact(GOOGLE, 'google.generate-content');
  const base = providerHarness();
  let attempts = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes(':streamGenerateContent')) return base.fetch(input, init);
      attempts += 1;
      return googleSse([
        GOOGLE_GENERATE_CONTENT_STREAM[0],
        { error: { message: 'test-only upstream interruption after commitment' } },
      ]);
    },
  };
  const admitted = compiled(provider, source, source.routingStrategies[0]);
  const response = await createCompiledGatewayApp({
    tenantId: admitted.tenantId, compiled: admitted.compiled, bindings: [compiledGoogleGenerateContentBinding()],
    authEnv: ENV, auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  }).app.request(`/v1/models/${GOOGLE}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Commit then cancel.' }] }] }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"Hello "/, 'the public Google stream committed a projected frame before failure');
  assert.match(body, /"error"/, 'the committed stream closes with a public error frame');
  assert.equal(attempts, 1, 'a committed Google stream cannot fall through to the second member after an availability failure');
});


test('compiled gateway streams a genuine Google prompt block without inventing a candidate', async () => {
  const provider = providerHarness();
  const base = deps(provider);
  const built = createCompiledGatewayApp({ ...base, bindings: [compiledGoogleGenerateContentBinding()] });
  const response = await built.app.request(`/v1/models/${GOOGLE}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'blocked' }] }] }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual((await response.text()).trim(), 'data: {"modelVersion":"' + GOOGLE + '","responseId":"google-blocked-stream","usageMetadata":{"promptTokenCount":2,"totalTokenCount":2},"promptFeedback":{"blockReason":"SAFETY","safetyRatings":[{"category":"HARM_CATEGORY_HATE_SPEECH","probability":"HIGH"}]}}');
});

test('official Google SDK reaches the local Node gateway at the exact native buffered URL', async () => {
  const provider = providerHarness();
  const base = deps(provider);
  const gateway = await startCompiledNodeGateway({ ...base, bindings: [compiledGoogleGenerateContentBinding()] }, { port: 0, hostname: '127.0.0.1' });
  const previousFetch = globalThis.fetch;
  const clientUrls: string[] = [];
  const origin = `http://127.0.0.1:${gateway.port}`;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(new URL(url).origin, origin, 'only the local gateway may receive SDK requests');
    clientUrls.push(url);
    return loopbackFetch(input, init);
  };
  try {
    const client = new GoogleGenAI({ apiKey: 'master', httpOptions: { baseUrl: `http://127.0.0.1:${gateway.port}`, apiVersion: 'v1' } });
    const result = await client.models.generateContent({ model: `models/${GOOGLE}`, contents: 'Hi' });
    assert.equal(result.text, 'Hello from Google.');
    assert.equal(result.modelVersion, GOOGLE);
    assert.deepEqual(clientUrls, [`${origin}/v1/models/${GOOGLE}:generateContent`]);
    assert.equal(provider.calls.length, 1);
    assert.ok(provider.calls[0]!.url.endsWith(`/models/${encodeURIComponent(memberUpstream(GOOGLE, 'google.generate-content'))}:generateContent`));
    assert.equal(provider.calls[0]?.headers.get('x-goog-api-key'), 'test-key');
  } finally {
    globalThis.fetch = previousFetch;
    await gateway.close();
  }
});











/** Every installed dialect, so Google discovery is seen leaving the others out. */
const allDialectBindings = () => [compiledOpenAiChatBinding(), compiledResponsesBinding(), compiledAnthropicMessagesBinding(), compiledGoogleGenerateContentBinding()];
const GOOGLE_METHODS = ['generateContent', 'countTokens', 'streamGenerateContent'];


test('official Google SDK lists and gets the google-dialect models /v1/models lists, with their catalogue limits', async () => {
  const provider = providerHarness();
  const gateway = await startCompiledNodeGateway({ ...deps(provider), bindings: allDialectBindings() }, { port: 0, hostname: '127.0.0.1' });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const discovery = await (await loopbackFetch(`${base}/v1/models`, { headers: masterHeaders })).json() as { data: { id: string; client_dialect_id: string }[] };
    const googleIds = discovery.data.filter((row) => row.client_dialect_id === 'google.generate-content').map((row) => row.id).sort();
    assert.ok(googleIds.includes(GOOGLE) && googleIds.includes(GOOGLE_NO_CONTEXT_WINDOW), JSON.stringify(googleIds));
    assert.ok(discovery.data.some((row) => row.client_dialect_id !== 'google.generate-content' && !googleIds.includes(row.id)), 'models of other dialects are installed');
    const inventory = await (await loopbackFetch(`${base}/v1/compiled/groups`, { headers: masterHeaders })).json() as {
      data: { publicModelId: string; clientDialectId: string; contextWindowTokens?: number; clientProfile?: { maxOutputTokens?: number } }[];
    };
    const group = (id: string) => inventory.data.find((row) => row.publicModelId === id && row.clientDialectId === 'google.generate-content')!;
    assert.notEqual(group(GOOGLE).contextWindowTokens, undefined, 'the fixture names a context window');
    assert.equal(group(GOOGLE_NO_CONTEXT_WINDOW).contextWindowTokens, undefined, 'and one it leaves unreviewed');

    const client = new GoogleGenAI({ apiKey: 'master', httpOptions: { baseUrl: base, apiVersion: 'v1' } });
    const listed = [];
    for await (const model of await client.models.list()) listed.push(model);
    assert.deepEqual(listed.map((model) => model.name).sort(), googleIds.map((id) => `models/${id}`));
    for (const model of listed) {
      const id = model.name!.slice('models/'.length);
      assert.equal(model.displayName, id);
      assert.equal(model.description, 'Tokedex compiled model');
      assert.equal(model.inputTokenLimit, group(id).contextWindowTokens, id);
      assert.equal(model.outputTokenLimit, group(id).clientProfile?.maxOutputTokens, id);
      assert.deepEqual(model.supportedActions, GOOGLE_METHODS, id);
    }
    const got = await client.models.get({ model: GOOGLE });
    assert.deepEqual(got, listed.find((model) => model.name === `models/${GOOGLE}`));

    // The wire: one page with no paging token, whatever paging the caller asks for, and Google's Model fields.
    const wire = await loopbackFetch(`${base}/v1/models?pageSize=1&pageToken=ignored`, { headers: { 'x-goog-api-key': 'master' } });
    assert.equal(wire.status, 200);
    const page = await wire.json() as { models: Record<string, unknown>[]; nextPageToken?: string };
    assert.equal(page.models.length, googleIds.length);
    assert.equal('nextPageToken' in page, false);
    assert.deepEqual(page.models.find((model) => model.name === `models/${GOOGLE_NO_CONTEXT_WINDOW}`), {
      name: `models/${GOOGLE_NO_CONTEXT_WINDOW}`, baseModelId: GOOGLE_NO_CONTEXT_WINDOW, displayName: GOOGLE_NO_CONTEXT_WINDOW, description: 'Tokedex compiled model',
      ...(group(GOOGLE_NO_CONTEXT_WINDOW).clientProfile?.maxOutputTokens === undefined ? {} : { outputTokenLimit: group(GOOGLE_NO_CONTEXT_WINDOW).clientProfile?.maxOutputTokens }),
      supportedGenerationMethods: GOOGLE_METHODS,
    });
    assert.equal(provider.calls.length, 0, 'discovery reaches no provider');
  } finally {
    await gateway.close();
  }
});

test('official Google SDK gets a 404 NOT_FOUND for a model the gateway does not serve', async () => {
  const provider = providerHarness();
  const gateway = await startCompiledNodeGateway({ ...deps(provider), bindings: allDialectBindings() }, { port: 0, hostname: '127.0.0.1' });
  try {
    const client = new GoogleGenAI({ apiKey: 'master', httpOptions: { baseUrl: `http://127.0.0.1:${gateway.port}`, apiVersion: 'v1' } });
    // A model of another dialect is no Gemini model, as an absent one is not.
    for (const model of ['absent-fixture-model', OPENAI_STRICT]) {
      await assert.rejects(client.models.get({ model }), (error: unknown) => {
        assert.ok(error instanceof ApiError, String(error));
        assert.equal(error.status, 404);
        assert.deepEqual(JSON.parse(error.message), { error: { code: 404, status: 'NOT_FOUND', message: 'model is not available on this gateway' } });
        return true;
      }, model);
    }
    const ambiguous = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/models`, { headers: { 'x-goog-api-key': 'master', authorization: 'Bearer master' } });
    assert.equal(ambiguous.status, 401, 'Google discovery takes the Gemini credential carrier alone');
    assert.equal((await ambiguous.json() as { error: { status: string } }).error.status, 'UNAUTHENTICATED');
    const openAi = await (await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/models`, { headers: { authorization: 'Bearer master' } })).json() as { object?: string };
    assert.equal(openAi.object, 'list', 'without x-goog-api-key, /v1/models stays the OpenAI list');
  } finally {
    await gateway.close();
  }
});


test('compiled Google countTokens takes a whole generateContentRequest naming only the URL model, in Google errors', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp({ ...deps(provider), bindings: [compiledGoogleGenerateContentBinding()] });
  const count = (body: unknown, model = GOOGLE) => app.request(`/v1/models/${model}:countTokens`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' }, body: JSON.stringify(body),
  });
  const request = { contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }], systemInstruction: { parts: [{ text: 'Be terse.' }] } };
  const whole = await count({ generateContentRequest: { model: `models/${GOOGLE}`, ...request } });
  assert.equal(whole.status, 200, await whole.clone().text());
  assert.deepEqual(await whole.json(), { totalTokens: 321 });
  assert.deepEqual((provider.calls[0]!.body.generateContentRequest as Record<string, unknown>).systemInstruction, { parts: [{ text: 'Be terse.' }] });
  const explicit = await app.request(`/v1/models/${GOOGLE}:countTokens`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master', 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ generateContentRequest: request }),
  });
  assert.deepEqual(await explicit.json(), { totalTokens: 321 });
  // The fixture only admits strict. The caller still asked for a report.
  assert.equal(explicit.headers.get('x-tokedex-fidelity-policy'), 'strict');
  const report = fidelityDecisionSchema.parse(JSON.parse(explicit.headers.get('x-tokedex-fidelity-v1')!));
  assert.deepEqual(report.degradations, []);
  for (const body of [
    { generateContentRequest: { model: `models/${GOOGLE_NO_CONTEXT_WINDOW}`, ...request } },
    { generateContentRequest: { ...request, stream: true } },
    { ...request },
  ]) {
    const refused = await count(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal((await refused.json() as { error: { status: string } }).error.status, 'INVALID_ARGUMENT', JSON.stringify(body));
  }
  const unknown = await count({ contents: request.contents }, 'absent-fixture-model');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as { error: { status: string } }).error.status, 'NOT_FOUND');
  assert.equal(provider.calls.length, 2);
});

test('Google discovery shows a key only the models it may call, and the rest as absent', async () => {
  const access = await accessHarness();
  try {
    const reply = await access.request('/control/v1/inference-keys', {
      method: 'POST', headers: { ...MASTER_AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'google-discovery-scope', allowedModels: [GOOGLE_NO_CONTEXT_WINDOW], allowedProviders: null }),
    });
    assert.equal(reply.status, 201, await reply.clone().text());
    const { token } = await reply.json() as { token: string };
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp({ ...deps(provider), bindings: allDialectBindings(), authEnv: ACCESS_ENV, now: () => access.now, userManagement: { access: access.runtime.holder, limits: access.runtime.limits.gate } });
    const get = (path: string) => app.request(path, { headers: { 'x-goog-api-key': token } });
    const listed = await get('/v1/models');
    assert.equal(listed.status, 200, await listed.clone().text());
    assert.deepEqual((await listed.json() as { models: { name: string }[] }).models.map((model) => model.name), [`models/${GOOGLE_NO_CONTEXT_WINDOW}`]);
    assert.equal((await get(`/v1/models/${GOOGLE_NO_CONTEXT_WINDOW}`)).status, 200);
    const hidden = await get(`/v1/models/${GOOGLE}`);
    const absent = await get('/v1/models/absent-fixture-model');
    assert.equal(hidden.status, 404);
    assert.deepEqual(await hidden.json(), await absent.json(), 'a model the key may not see is answered as one that does not exist');
    const counted = await app.request(`/v1/models/${GOOGLE_NO_CONTEXT_WINDOW}:countTokens`, {
      method: 'POST', headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }),
    });
    assert.equal(counted.status, 200, await counted.clone().text());
    assert.deepEqual(await counted.json(), { totalTokens: 321 });
  } finally {
    await access.close();
  }
});

test('compiled gateway refuses an unserved Gemini method in Google\'s error shape and leaves other 404s alone', async () => {
  const provider = providerHarness();
  for (const basePath of [undefined, '/api/ai']) {
    const { app } = createCompiledGatewayApp({ ...deps(provider), bindings: allDialectBindings(), ...(basePath === undefined ? {} : { basePath }) });
    const at = (path: string) => `${basePath ?? ''}${path}`;
    for (const method of ['embedContent', 'batchGenerateContent']) {
      const response = await app.request(at(`/v1/models/${GOOGLE}:${method}`), { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' }, body: '{}' });
      assert.equal(response.status, 404, method);
      assert.deepEqual(await response.json(), { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }, method);
      assert.ok(response.headers.get('x-request-id'), `${method}: the request id still answers`);
    }
    const bearerLookup = await app.request(at(`/v1/models/${GOOGLE}`), { headers: masterHeaders });
    assert.equal(bearerLookup.status, 200);
    assert.equal((await bearerLookup.json() as { object: string }).object, 'model', 'a bearer lookup uses the shared discovery view');
    assert.equal(await (await app.request(at('/nowhere'))).text(), '404 Not Found');
    const openAi = await app.request(at('/v1/nowhere'), { method: 'POST', headers: masterHeaders, body: '{}' });
    assert.equal(openAi.status, 404);
    assert.equal(typeof (await openAi.json() as { error: { type?: string } }).error.type, 'string', 'other paths keep the OpenAI envelope');
  }
  assert.equal(provider.calls.length, 0);
});




test('compiled gateway refuses /v1beta in Google\'s envelope before authentication, only when it serves Gemini', async () => {
  const provider = providerHarness();
  const googleBody = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] });
  const refusal = { error: { code: 404, status: 'NOT_FOUND', message: GOOGLE_V1BETA_REFUSAL } };
  for (const basePath of [undefined, '/api/ai']) {
    const { app } = createCompiledGatewayApp({ ...deps(provider), bindings: [compiledGoogleGenerateContentBinding()], ...(basePath === undefined ? {} : { basePath }) });
    for (const [method, path] of [['POST', `/v1beta/models/${GOOGLE}:generateContent`], ['POST', `/v1beta/models/${GOOGLE}:streamGenerateContent?alt=sse`], ['GET', '/v1beta/models'], ['GET', `/v1beta/models/${GOOGLE}`], ['DELETE', '/v1beta/files/one']] as const) {
      const response = await app.request(`${basePath ?? ''}${path}`, method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: googleBody } : { method });
      assert.equal(response.status, 404, `${method} ${basePath ?? ''}${path}`);
      assert.deepEqual(await response.json(), refusal, `${method} ${basePath ?? ''}${path}`);
    }
  }
  assert.equal(provider.calls.length, 0);
  const { app: chatOnly } = createCompiledGatewayApp({ ...deps(provider), bindings: [compiledOpenAiChatBinding()] });
  const unserved = await chatOnly.request(`/v1beta/models/${GOOGLE}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' }, body: googleBody });
  assert.equal(unserved.status, 404);
  assert.equal((await unserved.json() as { error: { code: string } }).error.code, 'not_found', 'without Gemini, /v1beta is an ordinary unserved route');
  assert.equal((await chatOnly.request('/v1beta/models')).status, 404);
});


test('compiled Node gateway emits a safe failed-request record over its HTTP boundary', async () => {
  const records: RequestLogEntry[] = [];
  const gateway = await startCompiledNodeGateway({ ...deps(providerHarness()), logger: (entry) => records.push(entry) }, { port: 0, hostname: '127.0.0.1' });
  try {
    const response = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: 'node-caller-model-secret', messages: [{ role: 'user', content: 'ignored' }] }),
    });
    assert.equal(response.status, 404);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.status, 404);
    assert.doesNotMatch(JSON.stringify(records[0]), /node-caller-model-secret|ignored/);
  } finally {
    await gateway.close();
  }
});

test('compiled gateway serves a sealed synthetic fourth exposure through an explicitly installed trusted binding', async () => {
  const source = syntheticFourthCompiled();
  let factories = 0;
  let invocations = 0;
  const input: CompiledGatewayDeps = {
    tenantId: source.tenantId,
    compiled: {
      input: source,
      composition: syntheticFourthComposition(source, () => {
        factories += 1;
        return defineProvider({
          name: 'synthetic-fourth-provider', capabilities: [] as const,
          analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
          async chat(request: ChatRequest): Promise<ChatResponse> {
            return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
          },
          async invoke(request: CanonicalResponseRequest) {
            invocations += 1;
            return {
              responses: [{ id: 'synthetic-response', object: 'response', provider: 'synthetic', model: request.model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' } }],
              coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
            };
          },
        });
      }),
      ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() },
    },
    bindings: [{
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
      method: 'POST', path: '/v1/synthetic-fourth',
      codec: {
        decode(body: unknown) {
          const model = (body as { model?: unknown }).model;
          if (model !== SYNTHETIC_FOURTH_ADDRESS.publicModelId) throw new Error('invalid synthetic model');
          return { model, input: 'synthetic request' };
        },
        encode(result, publicModel) { return { model: publicModel, total_tokens: result.responses[0]?.usage?.totalTokens }; },
      },
    }],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  };
  const built = createCompiledGatewayApp(input);

  const discovery = await built.app.request('/v1/models', { headers: { authorization: 'Bearer master' } });
  assert.equal(discovery.status, 200);
  assert.deepEqual((await discovery.json() as { data: readonly { id: string }[] }).data.map((item) => item.id), ['synthetic-fourth']);
  const response = await built.app.request('/v1/synthetic-fourth', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: 'synthetic-fourth' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { model: 'synthetic-fourth', total_tokens: 5 });
  assert.equal(factories, 1);
  assert.equal(invocations, 1);
});

test('compiled gateway prefetches trusted stream frames and aborts a pending upstream read on client cancellation', async () => {
  const source = syntheticFourthCompiled();
  let aborted = false;
  const telemetryErrors: unknown[] = [];
  const records: RequestLogEntry[] = [];
  const composition = syntheticFourthComposition(source, () => defineProvider({
    name: 'synthetic-fourth-provider', capabilities: [] as const,
    analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    },
    async invoke(request: CanonicalResponseRequest) {
      return { responses: [{ id: 'synthetic-response', object: 'response', provider: 'synthetic', model: request.model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' } }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
    },
    async *streamEvents(_request, context) {
      const started = { id: 'synthetic-response', object: 'response' as const, provider: 'synthetic', model: 'synthetic-one-upstream-model', createdAt: 1, completedAt: null, status: 'in_progress' as const, output: [] };
      yield { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created' as const, sequenceNumber: 0, responseId: started.id, response: started } };
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
      throw new NetworkError({ kind: 'Network', subkind: 'Abort', provider: 'synthetic-fourth-provider', model: 'synthetic-one-upstream-model', message: 'cancelled' });
    },
  }));
  const originalProjection = composition.projections.get;
  const compositionWithProjection: CompiledEngineOptions['compiled']['composition'] = {
    ...composition,
    projections: {
    ...composition.projections,
    get(id, version) {
      const projection = originalProjection(id, version);
      return projection === undefined ? undefined : {
        ...projection,
        createStreamProjection: () => ({
          project: (event) => event.event.type === 'response.created' ? [publicStreamRecord({ phase: 'start' })] : [],
        }),
      };
    },
    },
  };
  const input: CompiledGatewayDeps = {
    tenantId: source.tenantId,
    compiled: {
      input: source,
      composition: compositionWithProjection,
      ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() },
    },
    bindings: [{
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
      method: 'POST', path: '/v1/synthetic-fourth-stream',
      codec: {
        decode(body: unknown) {
          const model = (body as { model?: unknown }).model;
          const stream = (body as { stream?: unknown }).stream;
          if (model !== SYNTHETIC_FOURTH_ADDRESS.publicModelId || stream !== true) throw new Error('invalid synthetic stream request');
          return { model, input: 'synthetic request', stream: true };
        },
        encode: () => ({}),
        stream: { contentType: 'text/event-stream; charset=utf-8' },
      },
      errors: { stream: () => ['data: {"error":"safe"}\n\n'] },
    }],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    observability: { sinkFor: () => ({ onError: ({ data }) => { telemetryErrors.push(data); } }) },
    logger: (entry) => records.push(entry),
  };
  const built = createCompiledGatewayApp(input);
  const response = await built.app.request('/v1/synthetic-fourth-stream', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: 'synthetic-fourth', stream: true }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'data: {"phase":"start"}\n\n');
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(aborted, true, 'cancellation aborts the request-scoped upstream signal without waiting for next()');
  assert.equal(telemetryErrors.length, 1, 'cancellation closes the active observability call');
  assert.deepEqual(telemetryErrors[0], { kind: 'Network', subkind: 'Abort', provider: 'synthetic-fourth-provider', model: 'synthetic-one-upstream-model', message: 'client cancelled compiled stream' });
  assert.equal(records.length, 1, 'post-commit cancellation emits one request terminal record');
  assert.equal(records[0]?.status, 200);
  assert.deepEqual(records[0]?.error, {
    kind: 'Network', subkind: 'Abort', code: 'client_cancelled', message: 'client cancelled request',
  });
});

test('public Chat rejects terminal-only custom identity changes in band without retry after role commitment', async () => {
  for (const mutation of [{ callId: 'other' }, { name: 'renamed' }, 'removed', 'function'] as const) {
    const source = syntheticFourthCompiled({ twoMembers: true });
    let attempts = 0;
    const composition = syntheticFourthComposition(source, () => defineProvider({
      name: 'synthetic-fourth-provider', capabilities: [] as const,
      analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
      async chat(): Promise<ChatResponse> { throw new Error('unexpected legacy invocation'); },
      async invoke() { throw new Error('unexpected buffered invocation'); },
      async *streamEvents() {
        attempts++;
        const started = { id: 'synthetic-response', object: 'response' as const, provider: 'synthetic', model: 'synthetic-one-upstream-model', createdAt: 1, status: 'in_progress' as const, output: [] };
        const item = { type: 'custom_tool_call' as const, id: 'item', callId: 'call', callIdSource: 'provider' as const, assistantMessageId: 'assistant', name: 'edit', input: 'patch\ncafé' };
        const coordinates = { responseIndex: 0, inputIndex: 0, candidateIndex: 0 };
        yield { ...coordinates, event: { type: 'response.created' as const, sequenceNumber: 0, responseId: started.id, response: started } };
        yield { ...coordinates, event: { type: 'response.output_item.added' as const, sequenceNumber: 1, responseId: started.id, outputIndex: 0, item } };
        yield { ...coordinates, event: { type: 'response.output_item.done' as const, sequenceNumber: 2, responseId: started.id, outputIndex: 0, item } };
        const output = mutation === 'removed' ? [] : mutation === 'function'
          ? [{ type: 'function_call' as const, id: item.id, callId: item.callId, callIdSource: item.callIdSource, assistantMessageId: item.assistantMessageId, name: item.name, arguments: '{}' }]
          : [{ ...item, ...mutation }];
        yield { ...coordinates, event: { type: 'response.completed' as const, sequenceNumber: 3, responseId: started.id, response: { ...started, status: 'completed' as const, completedAt: 2, output, termination: { reason: 'stop' as const } } } };
      },
    }));
    const logs: RequestLogEntry[] = [];
    const app = createCompiledGatewayApp({
      tenantId: source.tenantId,
      compiled: {
        input: source,
        composition: { ...composition, projections: { ...composition.projections, get(id, version) {
          const projection = composition.projections.get(id, version);
          return projection === undefined ? undefined : { ...projection, createStreamProjection: () => createOpenAiChatPublicEventProjector({ id: 'public-chat', model: 'synthetic-fourth', created: 1 }) };
        } } },
        ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() },
      },
      bindings: [{
        clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
        projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
        method: 'POST', path: '/v1/synthetic-chat-identity',
        codec: { decode: () => ({ model: 'synthetic-fourth', input: 'safe synthetic input', stream: true }), encode: () => ({}), stream: compiledOpenAiChatBinding().codec.stream! },
        errors: compiledOpenAiChatBinding().errors!,
      }],
      authEnv: ENV,
      auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
      logger: (entry) => logs.push(entry),
    });
    const response = await app.app.request('/v1/synthetic-chat-identity', { method: 'POST', headers: masterHeaders, body: '{}' });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.match(wire, /"role":"assistant"/u);
    assert.match(wire, /"type":"custom"/u);
    assert.match(wire, /data: \{"error":/u);
    assert.doesNotMatch(wire, /"finish_reason":"tool_calls"/u);
    assert.doesNotMatch(wire, /"finish_reason":"(?:stop|length|content_filter)"/u);
    assert.equal(attempts, 1);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]?.error);
  }
});

test('compiled gateway does not record a precommit stream cancellation as HTTP 200', async () => {
  const source = syntheticFourthCompiled();
  let opened!: () => void;
  const streamOpened = new Promise<void>((resolve) => { opened = resolve; });
  const composition = syntheticFourthComposition(source, () => defineProvider({
    name: 'synthetic-fourth-provider', capabilities: [] as const,
    analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    },
    async invoke() { throw new Error('unexpected buffered invocation'); },
    async *streamEvents(_request, context) {
      opened();
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new NetworkError({ kind: 'Network', subkind: 'Abort', provider: 'synthetic-fourth-provider', model: 'synthetic-one-upstream-model', message: 'cancelled before public frame' });
    },
  }));
  const records: RequestLogEntry[] = [];
  const app = createCompiledGatewayApp({
    tenantId: source.tenantId,
    compiled: { input: source, composition, ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() } },
    bindings: [{
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
      method: 'POST', path: '/v1/synthetic-fourth-precommit-cancel',
      codec: {
        decode: () => ({ model: 'synthetic-fourth', input: 'safe synthetic input', stream: true }), encode: () => ({}),
        stream: { contentType: 'text/event-stream' },
      },
      errors: { stream: () => ['data: {"error":"safe"}\n\n'] },
    }],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    logger: (entry) => records.push(entry),
  });
  const abort = new AbortController();
  const pending = app.app.fetch(new Request('http://router.test/v1/synthetic-fourth-precommit-cancel', {
    method: 'POST', headers: masterHeaders, body: '{}', signal: abort.signal,
  }));
  await streamOpened;
  abort.abort();
  const response = await pending;
  assert.equal(response.status, 499);
  assert.equal(await response.text(), '');
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, response.status);
  assert.equal(records[0]?.error?.code, 'client_cancelled');
  assert.doesNotMatch(JSON.stringify(records[0]), /cancelled before public frame/);
});

test('compiled gateway uses sealed root identity for valid empty configurations and atomic replacement', () => {
  const provider = providerHarness();
  const empty = depsForCompiledInput(provider, validEmptyArtifact());
  const emptyGateway = createCompiledGatewayApp(empty);
  assert.deepEqual(emptyGateway.runtime.inventory(), []);
  assert.deepEqual(emptyGateway.runtime.discovery(), []);
  assert.throws(
    () => createCompiledGatewayApp({ ...empty, tenantId: 'untrusted-tenant' }),
    /tenantId must exactly match/,
  );

  const populated = createCompiledGatewayApp(deps(provider));
  const populatedInventory = populated.runtime.inventory();
  const otherTenantEmpty = depsForCompiledInput(provider, validEmptyArtifact('other-tenant'));
  assert.throws(
    () => populated.runtime.replace({ compiled: otherTenantEmpty.compiled, bindings: [] }),
    /tenantId must exactly match/,
    'an honestly resealed empty artifact still has to match the installed gateway tenant',
  );
  assert.deepEqual(populated.runtime.inventory(), populatedInventory, 'an admitted-root mismatch leaves populated state intact');
  populated.runtime.replace(empty);
  assert.deepEqual(populated.runtime.inventory(), []);
  assert.throws(
    () => populated.runtime.replace({ compiled: otherTenantEmpty.compiled, bindings: [] }),
    /tenantId must exactly match/,
    'omitting the caller declaration cannot conceal a different admitted root tenant',
  );
  assert.throws(
    () => populated.runtime.replace({ ...empty, tenantId: 'untrusted-tenant' }),
    /cannot change tenantId/,
  );
  assert.deepEqual(populated.runtime.inventory(), [], 'a rejected replacement leaves the admitted empty state intact');
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});


test('compiled discovery is scoped for virtual keys while compiled inventory is master-only', async () => {
  const provider = providerHarness();
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const allowed = OPENAI_STRICT;
  const disallowed = OPENAI;
  const built = createCompiledGatewayApp({
    ...input,
    auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [allowed] }] },
  });
  const virtualHeaders = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };

  const models = await built.app.request('/v1/models', { headers: virtualHeaders });
  assert.equal(models.status, 200);
  const visible = await models.json() as { data: Array<{ id: string }> };
  assert.ok(visible.data.length > 0);
  assert.deepEqual([...new Set(visible.data.map((model) => model.id))], [allowed]);
  for (const headers of [virtualHeaders, { 'x-api-key': virtual.token }]) {
    assert.equal((await built.app.request(`/v1/models/${allowed}`, { headers })).status, 200);
    const hidden = await built.app.request(`/v1/models/${disallowed}`, { headers });
    const absent = await built.app.request('/v1/models/absent-fixture-model', { headers });
    assert.equal(hidden.status, 404);
    assert.equal(absent.status, 404);
    const hiddenError = await hidden.json();
    assert.deepEqual(hiddenError, await absent.json());
    assert.deepEqual(hiddenError, 'x-api-key' in headers
      ? { type: 'error', error: { code: 'model_not_found', type: 'not_found_error', message: 'model is not available on this gateway' } }
      : { error: { code: 'model_not_found', type: 'invalid_request_error', message: 'model is not available on this gateway' } });
  }
  assert.equal((await built.app.request('/v1/compiled/groups', { headers: virtualHeaders })).status, 403);
  const inventory = await built.app.request('/v1/compiled/groups', { headers: { authorization: 'Bearer master' } });
  assert.equal(inventory.status, 200);
  const disclosed = await inventory.json() as { data: { groupId: string; providerManagedFallback?: { targetModelIds: string[]; defaultEnabled: boolean } }[] };
  assert.deepEqual(disclosed.data.find((group) => group.groupId === directGroup(NAMED_FALLBACK, 'anthropic.messages'))?.providerManagedFallback,
    { targetModelIds: [testModelId(FALLBACK_TARGET)], defaultEnabled: true });
  for (const dialect of ['openai.chat-completions', 'openai.responses']) {
    const group = disclosed.data.find((candidate) => candidate.groupId === directGroup(NAMED_FALLBACK, dialect));
    assert.ok(group !== undefined, `${dialect}: the Group is in the inventory`);
    assert.equal(group.providerManagedFallback, undefined, dialect);
  }

  const permitted = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: virtualHeaders,
    body: JSON.stringify({ model: allowed, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(permitted.status, 200);
  const forbidden = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: virtualHeaders,
    body: JSON.stringify({ model: disallowed, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});

test('compiled discovery serves Codex limits from each Group reviewed context window, and none where it is unreviewed', async () => {
  const built = createCompiledGatewayApp(deps(providerHarness()));
  const response = await built.app.request('/v1/models', { headers: { authorization: 'Bearer master' } });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    readonly data: readonly Record<string, unknown>[];
    readonly models: readonly Record<string, unknown>[];
  };
  const codex = (slug: string, dialect: string) => body.models.find((row) => row.slug === slug && row.client_dialect_id === dialect);
  const openAi = (id: string, dialect: string) => body.data.find((row) => row.id === id && row.client_dialect_id === dialect);
  const unverifiedBatch = (operation: string) => [{ operation, status: 'unverified', available: false, unavailableReason: 'unverified' }];
  const limited = (slug: string, dialect: string, window: number, autoCompact: number, batchOperation: string) => ({
    slug, display_name: slug, description: 'Tokedex compiled model', supported_in_api: true, visibility: 'list',
    client_dialect_id: dialect, available: true,
    native_batch: unverifiedBatch(batchOperation),
    context_window: window, max_context_window: window, auto_compact_token_limit: autoCompact,
  });
  assert.deepEqual(codex(OPENAI, 'openai.responses'), limited(OPENAI, 'openai.responses', 1_050_000, 577_500, 'responses'));
  assert.deepEqual(codex(GOOGLE, 'openai.responses'), limited(GOOGLE, 'openai.responses', 1_048_576, 576_716, 'generateContent'));
  assert.deepEqual(codex(ANTHROPIC_LENIENT, 'anthropic.messages'), limited(ANTHROPIC_LENIENT, 'anthropic.messages', 200_000, 110_000, 'messages'));
  assert.deepEqual(openAi(OPENAI, 'openai.chat-completions'), {
    id: OPENAI, object: 'model', created: 0, owned_by: 'tokedex', client_dialect_id: 'openai.chat-completions',
    native_batch: unverifiedBatch('chat.completions'),
    context_window: 1_050_000, max_input_tokens: 1_050_000, provider_ids: ['openai'],
  });
  // Every row is a complete OpenAI Model object, as the managed Worker serves it.
  assert.ok(body.data.every((row) => row.object === 'model' && row.created === 0 && row.owned_by === 'tokedex' && typeof row.id === 'string'));

  // A model whose window is not reviewed is sealed without one, and nothing is invented.
  const gemma = codex(GOOGLE_NO_CONTEXT_WINDOW, 'openai.responses');
  assert.ok(gemma !== undefined);
  for (const field of ['context_window', 'max_context_window', 'auto_compact_token_limit']) assert.equal(field in gemma, false, field);
  const gemmaData = openAi(GOOGLE_NO_CONTEXT_WINDOW, 'openai.responses');
  assert.ok(gemmaData !== undefined);
  for (const field of ['context_window', 'max_input_tokens']) assert.equal(field in gemmaData, false, field);

  assert.deepEqual(
    body.models.map((row) => `${String(row.slug)} ${String(row.client_dialect_id)}`).sort(),
    body.data.map((row) => `${String(row.id)} ${String(row.client_dialect_id)}`).sort(),
    'the Codex rows list exactly the discoverable Groups',
  );
});

test('compiled gateway rejects a chunked over-limit body before provider access', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp({ ...deps(provider), maxRequestBytes: 8 });
  const bytes = new TextEncoder().encode(JSON.stringify({ model: OPENAI, messages: [{ role: 'user', content: 'Hi' }] }));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

  const response = await built.app.request(streamPost(body));
  assert.equal(response.status, 413);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});



test('compiled gateway names its body cap in the 413, apart from the stored-conversation bound', async () => {
  const named = (bytes: number, megabytes: string) => `request body too large: this gateway accepts a request body of at most ${bytes} bytes (${megabytes} MB), inline files and images included after base64 encoding; send smaller or fewer files and images`;
  assert.equal(requestBodyTooLargeRefusal(DEFAULT_MAX_REQUEST_BYTES), named(12_000_000, '12'));
  assert.notEqual(named(12_000_000, '12'), STORED_TURN_TOO_LARGE_REFUSAL);
  for (const [maxRequestBytes, message] of [[undefined, named(12_000_000, '12')], [64, named(64, '0.000064')]] as const) {
    const limit = maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    for (const [path, model] of [['/v1/chat/completions', OPENAI_STRICT], ['/v1/messages', ANTHROPIC]] as const) {
      for (const declared of [false, true]) {
        const provider = providerHarness();
        const { app } = createCompiledGatewayApp({ ...deps(provider), ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }) });
        const body = JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] });
        const result = await app.request(path, {
          method: 'POST',
          // A declared length over the cap is refused unread; otherwise the read stops at it.
          headers: { ...masterHeaders, ...(declared ? { 'content-length': String(limit + 1) } : {}) },
          body: declared ? body : `${' '.repeat(limit + 1)}${body}`,
        });
        const label = `${path} cap=${limit} declared=${declared}`;
        assert.equal(result.status, 413, label);
        const error = (await result.json() as { error: { code: string; type: string; message: string } }).error;
        assert.equal(error.message, message, label);
        assert.equal(error.code, 'request_too_large', label);
        assert.equal(error.type, path === '/v1/messages' ? 'request_too_large' : 'invalid_request_error', label);
        assert.equal(provider.calls.length, 0, label);
      }
    }
  }
});

test('the default body cap carries an 8 MiB file inline on every dialect', async () => {
  const pdf = Buffer.alloc(8 * 1024 * 1024, 0x25).toString('base64');
  assert.equal(pdf.length, 11_184_812);
  const dataUrl = `data:application/pdf;base64,${pdf}`;
  for (const [dialect, path, body] of [
    ['openai.chat-completions', '/v1/chat/completions', { messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarise.' }, { type: 'file', file: { filename: 'scan.pdf', file_data: dataUrl } }] }] }],
    ['anthropic.messages', '/v1/messages', { max_tokens: 256, messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarise.' }, { type: 'document', title: 'scan.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }] }] }],
    // A stored turn this size exceeds the 1.5 MB record, so it is sent stateless.
    ['openai.responses', '/v1/responses', { store: false, input: [{ role: 'user', content: [{ type: 'input_text', text: 'Summarise.' }, { type: 'input_file', filename: 'scan.pdf', file_data: dataUrl }] }] }],
  ] as const) {
    const { group } = selectGroups(testCatalogue(), traits.onClientDialect(dialect), traits.fileInput)[0]!;
    const provider = providerHarness();
    const raw = JSON.stringify({ model: group.publicModelId, ...body });
    assert.ok(raw.length < DEFAULT_MAX_REQUEST_BYTES, dialect);
    const result = await createCompiledGatewayApp(deps(provider)).app.request(path, { method: 'POST', headers: masterHeaders, body: raw });
    const label = `${group.groupId}: ${(await result.clone().text()).slice(0, 300)}`;
    assert.equal(result.status, 200, label);
    const files = upstreamFiles(provider.calls[0]!);
    assert.equal(files.length, 1, label);
    assert.ok(JSON.stringify(files[0]).includes(pdf), label);
  }
});

test('compiled gateway does not await a stalled stream cancellation before returning 413', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp({ ...deps(provider), maxRequestBytes: 8 });
  const bytes = new TextEncoder().encode(JSON.stringify({ model: OPENAI, messages: [{ role: 'user', content: 'Hi' }] }));
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes); },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => undefined);
    },
  });

  const response = await Promise.race([
    built.app.request(streamPost(body)),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('413 waited for stream cancellation')), 250)),
  ]);
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});

test('compiled gateway snapshots verifier controls without touching unrelated provider-key getters', async () => {
  const provider = providerHarness();
  let providerGetterReads = 0;
  const authEnv = Object.defineProperty({ ...ENV }, 'OPENAI_API_KEY', {
    enumerable: true,
    get() {
      providerGetterReads += 1;
      throw new Error('auth snapshot read a provider key');
    },
  });
  const built = createCompiledGatewayApp({ ...deps(provider), authEnv });
  assert.equal(providerGetterReads, 0, 'construction reads only verifier-root controls');
  assert.equal((await built.app.request('/v1/models', { headers: { authorization: 'Bearer master' } })).status, 200);
  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(providerGetterReads, 0, 'requests do not read unrelated provider-key getters');
});


test('compiled native Chat preserves a function call/result replay in order without a protocol bridge', async () => {
  const provider = providerHarness({ openAiChatResponse: {
    id: 'chatcmpl_tool_1', object: 'chat.completion', created: 1, model: OPENAI_CHAT_ONLY,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_weather', type: 'function', function: { name: 'weather', arguments: '{"city":"Tokyo"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
  } });
  const built = createCompiledGatewayApp(deps(provider));
  const first = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI_CHAT_ONLY,
      messages: [{ role: 'user', content: 'Weather in Tokyo?' }],
      tools: [{ type: 'function', function: { name: 'weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
      tool_choice: { type: 'function', function: { name: 'weather' } },
      parallel_tool_calls: false,
    }),
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { choices: Array<{ message: unknown }> };
  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI_CHAT_ONLY,
      messages: [{ role: 'user', content: 'Weather in Tokyo?' }, firstBody.choices[0]?.message, { role: 'tool', tool_call_id: 'call_weather', content: '{"temperature_c":22}' }],
      tools: [{ type: 'function', function: { name: 'weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
      tool_choice: { type: 'function', function: { name: 'weather' } }, parallel_tool_calls: false,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1]?.body, {
    model: memberUpstream(OPENAI_CHAT_ONLY),
    messages: [
      { role: 'user', content: 'Weather in Tokyo?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_weather', type: 'function', function: { name: 'weather', arguments: '{"city":"Tokyo"}' } }] },
      { role: 'tool', tool_call_id: 'call_weather', content: '{"temperature_c":22}' },
    ],
    tools: [{ type: 'function', function: { name: 'weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, strict: false } }],
    tool_choice: { type: 'function', function: { name: 'weather' } },
    parallel_tool_calls: false,
    stream: false,
  });
});


test('compiled gateway streams the installed native Responses binding as Responses SSE', async () => {
  const provider = providerHarness();
  const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, stream: true, input: 'Hi' }) });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /event: response\.created/);
  assert.ok(body.includes(`"model":"${OPENAI_STRICT}"`), body);
  assert.match(body, /event: response\.output_text\.delta/);
  assert.match(body, /event: response\.completed/);
  assert.equal(provider.calls[0]?.body.stream, true);
});

test('compiled gateway streams the installed native Anthropic Messages binding as Messages SSE', async () => {
  const provider = providerHarness();
  const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Hi' }] }) });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /event: message_start/);
  assert.ok(body.includes(`"model":"${ANTHROPIC_LENIENT}"`), body);
  assert.match(body, /"text":"Hello"/);
  assert.match(body, /event: message_stop/);
  assert.equal(provider.calls[0]?.body.stream, true);
});

function servedDisclosure(publicModelId: string, clientDialectId: string) {
  const configuration = COMPILED_GATEWAY_TEST_INPUT;
  const group = configuration.deploymentGroups.find((candidate) => candidate.publicModelId === publicModelId && candidate.clientDialectId === clientDialectId);
  const deployment = configuration.deployments.find((candidate) => candidate.deploymentId === group?.deploymentIds[0]);
  if (group === undefined || deployment === undefined) throw new Error(`missing compiled ${clientDialectId} group for ${publicModelId}`);
  return {
    'x-tokedex-provider': deployment.providerId,
    'x-tokedex-model': deployment.upstreamModelId,
    'x-tokedex-deployment': deployment.deploymentId,
    'x-tokedex-strategy': group.routingStrategy.routingStrategyId,
  };
}

function disclosureOf(response: Response): Record<string, string | null> {
  return Object.fromEntries(['x-tokedex-provider', 'x-tokedex-model', 'x-tokedex-deployment', 'x-tokedex-strategy']
    .map((name) => [name, response.headers.get(name)]));
}

for (const dialect of [
  { name: 'Chat', path: '/v1/chat/completions', clientDialectId: 'openai.chat-completions', model: OPENAI_STRICT, body: { messages: [{ role: 'user', content: 'Hi' }] } },
  { name: 'Responses', path: '/v1/responses', clientDialectId: 'openai.responses', model: OPENAI_STRICT, body: { input: 'Hi', store: false } },
  { name: 'Messages', path: '/v1/messages', clientDialectId: 'anthropic.messages', model: ANTHROPIC_LENIENT, body: { max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] } },
] as const) for (const stream of [false, true]) {
  test(`compiled ${dialect.name} stream=${stream} discloses the serving deployment and its sealed strategy`, async () => {
    const response = await createCompiledGatewayApp(deps(providerHarness())).app.request(dialect.path, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: dialect.model, stream, ...dialect.body }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    assert.deepEqual(disclosureOf(response), servedDisclosure(dialect.model, dialect.clientDialectId));
    assert.equal(response.headers.get('x-tokedex-tokedex-slug'), null);
    assert.equal(response.headers.get('x-tokedex-catalogue-version'), null);
  });
}

test('a compiled stream carries its fidelity report from commitment', async () => {
  const response = await createCompiledGatewayApp(deps(providerHarness())).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, input: 'Hi', stream: true, store: false }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(await response.text(), /event: response\.completed/);
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as {
    readonly fidelity: string;
    readonly issues?: readonly { readonly code?: string }[];
  } | null;
  assert.equal(report?.fidelity, 'native');
  assert.deepEqual(report?.issues?.map((issue) => issue.code), ['provider.max_output_tokens.provider_default']);

  const stated = await createCompiledGatewayApp(deps(providerHarness())).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, input: 'Hi', stream: true, store: false, max_output_tokens: 32 }),
  });
  assert.equal(stated.status, 200, await stated.clone().text());
  await stated.text();
  assert.equal(fidelityReport(stated).fidelity, 'native');
});

const embedChatBody = { model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] } as const;

function embedPost(body: unknown, headers: Record<string, string> = masterHeaders): RequestInit {
  return { method: 'POST', headers, body: JSON.stringify(body) };
}


test('an embedded compiled gateway audits the verbatim request of every served dialect', async () => {
  const records: SourceRecord[] = [];
  const base = deps(providerHarness());
  const { app } = createCompiledGatewayApp({ ...base, bindings: [...base.bindings, compiledGoogleGenerateContentBinding()], audit: (record) => records.push(record) });
  assert.equal((await app.request('/v1/chat/completions', embedPost(embedChatBody, { 'content-type': 'application/json' }))).status, 401);
  assert.equal(records.length, 0, 'a refused request served nothing to audit');

  await (await app.request('/v1/chat/completions', embedPost(embedChatBody))).text();
  const bufferedBody = { model: OPENAI_STRICT, input: 'Hi', store: false };
  const buffered = await (await app.request('/v1/responses', embedPost(bufferedBody))).json() as { id: string };
  const streamedBody = { ...bufferedBody, stream: true };
  const streamed = await app.request('/v1/responses', embedPost(streamedBody));
  const streamedId = /"id":"(resp_[^"]+)"/u.exec(await streamed.text())?.[1];
  const googleBody = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  await (await app.request(`/v1/models/${GOOGLE}:generateContent`, embedPost(googleBody, { 'content-type': 'application/json', 'x-goog-api-key': 'master' }))).text();
  assert.deepEqual(records.map(({ id: _id, originalResponse: _response, ...record }) => record), [
    { provider: 'openai', endpoint: 'chat_completions', originalRequest: embedChatBody },
    { provider: 'openai', endpoint: 'responses', originalRequest: bufferedBody },
    { provider: 'openai', endpoint: 'responses', originalRequest: streamedBody },
    { provider: 'google', endpoint: 'generate_content', originalRequest: googleBody },
  ]);
  // The gateway's response id: what the Responses dialect returns, buffered or streamed.
  assert.equal(records[1]?.id, buffered.id);
  assert.equal(records[2]?.id, streamedId);
  assert.ok(records.every((record) => /^resp_/u.test(record.id)), JSON.stringify(records.map((record) => record.id)));
  assert.equal(new Set(records.map((record) => record.id)).size, records.length);

  // A stream is audited at completion; see the throwing-sink stream test below.
  const logs: RequestLogEntry[] = [];
  const failing = createCompiledGatewayApp({ ...base, logger: (entry) => logs.push(entry), audit: () => { throw new Error('audit sink down'); } });
  const refused = await failing.app.request('/v1/chat/completions', embedPost(embedChatBody));
  assert.equal(refused.status, 500, 'an unaudited response is never served');
  assert.deepEqual(logs.map((entry) => entry.status), [500]);
  assert.equal(logs[0]?.auditFailed, true);
  assert.throws(
    () => createCompiledGatewayApp({ ...base, bindings: [{ ...compiledOpenAiChatBinding(), clientDialectId: 'test.chat' }], audit: () => undefined }),
    /audit has no endpoint for public protocol test\.chat/,
  );
});

// The native payload a fake upstream sent: the buffered body, or the stream's
// parsed `data:` events.
function nativePayload(text: string, contentType: string): unknown {
  if (!contentType.includes('text/event-stream')) return JSON.parse(text);
  return text.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)) as unknown);
}

function recordingUpstream(base: ProviderHarness): { readonly harness: ProviderHarness; readonly payloads: unknown[] } {
  const payloads: unknown[] = [];
  return {
    payloads,
    harness: {
      ...base,
      fetch: async (input, init) => {
        const response = await base.fetch(input, init);
        payloads.push(nativePayload(await response.clone().text(), response.headers.get('content-type') ?? ''));
        return response;
      },
    },
  };
}

const googleHeaders = { 'content-type': 'application/json', 'x-goog-api-key': 'master' };
const AUDITED_ROUTES = [
  {
    label: 'Chat', headers: masterHeaders,
    buffered: { path: '/v1/chat/completions', body: embedChatBody },
    streamed: { path: '/v1/chat/completions', body: { ...embedChatBody, stream: true } },
  },
  {
    label: 'Responses', headers: masterHeaders,
    buffered: { path: '/v1/responses', body: { model: OPENAI_STRICT, input: 'Hi', store: false } },
    streamed: { path: '/v1/responses', body: { model: OPENAI_STRICT, input: 'Hi', store: false, stream: true } },
  },
  {
    label: 'Messages', headers: masterHeaders,
    buffered: { path: '/v1/messages', body: claudeCodeBody({ model: ANTHROPIC_LENIENT }) },
    streamed: { path: '/v1/messages', body: claudeCodeBody({ model: ANTHROPIC_LENIENT, stream: true }) },
  },
  {
    label: 'Google', headers: googleHeaders,
    buffered: { path: `/v1/models/${GOOGLE}:generateContent`, body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] } },
    streamed: { path: `/v1/models/${GOOGLE}:streamGenerateContent?alt=sse`, body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] } },
  },
] as const;

function auditedApp(harness: ProviderHarness, extra: Partial<CompiledGatewayDeps> = {}) {
  const base = deps(harness);
  return createCompiledGatewayApp({ ...base, bindings: [...base.bindings, compiledGoogleGenerateContentBinding()], ...extra });
}

test('an audited compiled gateway records the native upstream response of every dialect, buffered and streamed', async () => {
  for (const route of AUDITED_ROUTES) {
    for (const mode of ['buffered', 'streamed'] as const) {
      const label = `${route.label} ${mode}`;
      const upstream = recordingUpstream(providerHarness());
      const records: SourceRecord[] = [];
      const { app } = auditedApp(upstream.harness, { audit: (record) => records.push(record) });
      const response = await app.request(route[mode].path, embedPost(route[mode].body, route.headers));
      assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
      await response.text();
      assert.equal(upstream.payloads.length, 1, label);
      assert.equal(records.length, 1, label);
      assert.deepEqual(records[0]?.originalResponse, upstream.payloads[0], label);
      assert.equal(records[0]?.originalResponseIncomplete, undefined, label);
    }
  }
});

test('an unaudited compiled gateway retains no native payload', async () => {
  const run = async (extra: Partial<CompiledGatewayDeps>, portsKeepRaw?: boolean) => {
    const keepRaw: unknown[] = [];
    const contexts: CanonicalRequestContext[] = [];
    const base = deps(providerHarness());
    const adapters = base.compiled.composition.adapters;
    const observed = {
      ...adapters,
      get: (id: string) => {
        const implementation = adapters.get(id);
        return implementation === undefined ? undefined : {
          ...implementation,
          createProvider: (input: Parameters<typeof implementation.createProvider>[0]) => {
            keepRaw.push(input.keepRaw);
            const provider = implementation.createProvider(input);
            return {
              ...provider,
              invoke: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => { contexts.push(ctx); return provider.invoke!(request, ctx); },
              streamEvents: (request: CanonicalResponseRequest, ctx: CanonicalRequestContext) => { contexts.push(ctx); return provider.streamEvents!(request, ctx); },
            };
          },
        };
      },
    };
    const { app } = createCompiledGatewayApp({
      ...base,
      compiled: {
        ...base.compiled,
        composition: { ...base.compiled.composition, adapters: observed },
        ports: { ...base.compiled.ports, ...(portsKeepRaw === undefined ? {} : { keepRaw: portsKeepRaw }) },
      },
      ...extra,
    });
    for (const stream of [false, true]) {
      await (await app.request('/v1/chat/completions', embedPost({ ...embedChatBody, stream }))).text();
    }
    return { keepRaw, contexts };
  };
  for (const [label, extra, portsKeepRaw] of [
    ['no audit', {}, undefined],
    ['no audit, gateway ports asking to keep raw', {}, true],
  ] as const) {
    const { keepRaw, contexts } = await run(extra, portsKeepRaw);
    assert.ok(keepRaw.length > 0 && contexts.length === 2, label);
    assert.ok(keepRaw.every((value) => value !== true), `${label}: a provider was built to keep raw`);
    assert.ok(contexts.every((ctx) => !('captureRaw' in ctx) && !('captureRawEvent' in ctx)), `${label}: a capture hook reached the provider`);
  }
  const audited = await run({ audit: () => undefined });
  assert.ok(audited.keepRaw.every((value) => value === true), 'an audited gateway builds providers that keep raw');
  const [bufferedContext, streamedContext] = audited.contexts;
  assert.ok(bufferedContext !== undefined && 'captureRaw' in bufferedContext, 'an audited gateway asks for the buffered body');
  assert.ok(streamedContext !== undefined && 'captureRawEvent' in streamedContext, 'an audited gateway asks for the native stream events');
});

test('a stream the client cancels is audited with what arrived, marked incomplete', async () => {
  for (const failingSink of [false, true]) {
    const gated = gatedResponsesStreamProvider(OPENAI_RESPONSES_STREAM, 4);
    const records: SourceRecord[] = [];
    const logs: RequestLogEntry[] = [];
    const { app } = auditedApp(gated.harness, {
      logger: (entry) => logs.push(entry),
      audit: (record) => { records.push(record); if (failingSink) throw new Error('audit sink down'); },
    });
    try {
      const response = await app.request('/v1/responses', embedPost({ model: OPENAI_STRICT, input: 'Hi', store: false, stream: true }));
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(records.length, 1, `failing=${failingSink}`);
      const arrived = records[0]?.originalResponse as unknown[];
      assert.ok(arrived.length >= 1 && arrived.length <= 4, JSON.stringify(arrived));
      assert.deepEqual(arrived, OPENAI_RESPONSES_STREAM.slice(0, arrived.length));
      assert.equal(records[0]?.originalResponseIncomplete, true);
      assert.equal(logs.length, 1);
      assert.equal(logs[0]?.error?.code, 'client_cancelled');
      assert.equal(logs[0]?.auditFailed, failingSink ? true : undefined);
      assert.equal(JSON.stringify(logs).includes('resp_stream_1'), false, 'the log carries no native payload');
    } finally {
      gated.release();
    }
  }
});

test('a stream the provider breaks after commitment is audited with what arrived, marked incomplete', async () => {
  const body = anthropicContractFixtures.streaming!.midStreamErrorSseBody;
  const records: SourceRecord[] = [];
  const logs: RequestLogEntry[] = [];
  const { app } = auditedApp(providerHarness({ anthropicStreamBody: body }), {
    logger: (entry) => logs.push(entry),
    audit: (record) => records.push(record),
  });
  const response = await app.request('/v1/messages', embedPost(claudeCodeBody({ model: ANTHROPIC_LENIENT, stream: true })));
  assert.match(await response.text(), /event: error/u);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.originalResponse, nativePayload(body, 'text/event-stream'));
  assert.equal(records[0]?.originalResponseIncomplete, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.error?.code, 'provider_unavailable');
  assert.equal(logs[0]?.auditFailed, undefined);
});

test('an audited stream stops collecting native events past its bound and is marked incomplete', async () => {
  const oversized = { ...OPENAI_CHAT_STREAM[1], choices: [{ index: 0, delta: { content: 'x'.repeat(MAX_BUFFERED_STREAM_BYTES) }, finish_reason: null }] };
  const records: SourceRecord[] = [];
  const { app } = auditedApp(providerHarness({ openAiChatStream: [OPENAI_CHAT_STREAM[0], oversized, OPENAI_CHAT_STREAM[2]] }), {
    audit: (record) => records.push(record),
  });
  const response = await app.request('/v1/chat/completions', embedPost({ ...embedChatBody, stream: true }));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /data: \[DONE\]\n\n$/u, 'the stream itself is served in full');
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.originalResponse, [OPENAI_CHAT_STREAM[0]]);
  assert.equal(records[0]?.originalResponseIncomplete, true);
});

test('a stream whose audit sink throws at completion ends with the dialect’s in-band error', async () => {
  const inBandError: Record<(typeof AUDITED_ROUTES)[number]['label'], RegExp> = {
    Chat: /data: \{"error":\{"code":"internal_error"[^\n]*\n\ndata: \[DONE\]\n\n$/u,
    Responses: /event: error\ndata: \{"type":"error","sequence_number":7,"code":"internal_error","message":"internal server error","param":null\}\n\n$/u,
    Messages: /event: error\ndata: \{"type":"error","error":\{"code":"internal_error"[^\n]*\n\n$/u,
    Google: /data: \{"error":\{"code":500,"status":"INTERNAL"[^\n]*\n\n$/u,
  };
  for (const route of AUDITED_ROUTES) {
    const logs: RequestLogEntry[] = [];
    const { app } = auditedApp(providerHarness(), { logger: (entry) => logs.push(entry), audit: () => { throw new Error('audit sink down'); } });
    const response = await app.request(route.streamed.path, embedPost(route.streamed.body, route.headers));
    const text = await response.text();
    assert.equal(response.status, 200, `${route.label}: ${text}`);
    assert.match(text, inBandError[route.label], route.label);
    assert.doesNotMatch(text, /audit sink down/u, route.label);
    assert.doesNotMatch(text, /response\.completed|message_stop/u, route.label);
    assert.equal(logs.length, 1, route.label);
    assert.equal(logs[0]?.auditFailed, true, route.label);
    assert.equal(logs[0]?.error?.code, 'internal_error', route.label);
    if (route.label === 'Responses') {
      const events = text.split('\n\n').flatMap(frame => frame.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as Record<string, unknown>));
      assert.deepEqual(events.map(event => event['sequence_number']), [0, 1, 2, 3, 4, 5, 6, 7], 'the withheld completion does not advance the emitted sequence');
      const decoder = createResponsesStreamDecoder({ profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_audit_failure' });
      for (const event of events) decoder.decode(event);
      assert.doesNotThrow(() => decoder.finish(), 'the whole emitted Responses stream decodes through its terminal error');
    }
  }
});

test('the native payload reaches only the audit record, never logs, sinks, observability or the client', async () => {
  const SENTINEL = 'UPSTREAM-PAYLOAD-SENTINEL-7c41';
  const marked = <T extends object>(value: T): T => ({ ...value, x_upstream_sentinel: SENTINEL });
  const markSse = (text: string) => text.replace(/^data: (\{.*\})$/gmu, (_line, json: string) => `data: ${JSON.stringify(marked(JSON.parse(json) as object))}`);
  const anthropicStream = markSse(anthropicContractFixtures.streaming!.basicStreamingSseBody);
  const base = providerHarness({
    openAiChatResponse: marked(OPENAI_CHAT_RESPONSE as object),
    openAiChatStream: OPENAI_CHAT_STREAM.map(marked),
    openAiResponsesResponse: marked(OPENAI_RESPONSES_RESPONSE),
    openAiResponsesStream: OPENAI_RESPONSES_STREAM.map(marked),
    anthropicMessagesResponse: marked(ANTHROPIC_MESSAGES_RESPONSE as object),
    anthropicStreamBody: anthropicStream,
  });
  const harness: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      const response = await base.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('generativelanguage.googleapis.com') || url.endsWith(':countTokens')) return response;
      const text = await response.text();
      const streamed = (response.headers.get('content-type') ?? '').includes('text/event-stream');
      return new Response(streamed ? markSse(text) : JSON.stringify(marked(JSON.parse(text) as object)), { status: response.status, headers: response.headers });
    },
  };
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: true });
  try {
    const records: SourceRecord[] = [];
    const logs: RequestLogEntry[] = [];
    const sinkEvents: unknown[] = [];
    const record = (event: unknown) => { sinkEvents.push(event); };
    const { app } = auditedApp(harness, {
      audit: (entry) => records.push(entry),
      logger: (entry) => logs.push(entry),
      sinks: [{ onRequestStart: record, onResponse: record, onError: record, onStreamStart: record, onStreamChunk: record, onStreamEnd: record }],
      observability: createObservabilityRecorder({ otelDrains: [embedded.drain] }),
      observabilityEnabled: true,
      traceByDefault: true,
    });
    const clientSeen: string[] = [];
    for (const route of AUDITED_ROUTES) {
      for (const mode of ['buffered', 'streamed'] as const) {
        const response = await app.request(route[mode].path, embedPost(route[mode].body, route.headers));
        assert.equal(response.status, 200, `${route.label} ${mode}: ${await response.clone().text()}`);
        clientSeen.push(`${[...response.headers.entries()].join('\n')}\n${await response.text()}`);
      }
    }
    embedded.flush();
    const tables = embedded.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const stored = tables.map(({ name }) => JSON.stringify(embedded.store.db.prepare(`SELECT * FROM "${name}"`).all()));
    assert.ok(stored.some((rows) => rows.length > 2), 'observability stored something to scan');
    assert.equal(records.length, 8);
    assert.ok(records.every((entry) => JSON.stringify(entry.originalResponse).includes(SENTINEL)), 'every audit record carries the native payload');
    for (const [sink, text] of [['logs', JSON.stringify(logs)], ['sinks', JSON.stringify(sinkEvents)], ['observability', stored.join('\n')], ['client', clientSeen.join('\n')]] as const) {
      assert.equal(text.includes(SENTINEL), false, `the native payload reached ${sink}`);
    }
  } finally {
    await embedded.close();
  }
});



for (const dialect of [
  { name: 'Chat', path: '/v1/chat/completions', model: OPENAI_STRICT, body: { messages: [{ role: 'user', content: 'Hi' }] } },
  { name: 'Responses', path: '/v1/responses', model: OPENAI_STRICT, body: { input: 'Hi' } },
  { name: 'Messages', path: '/v1/messages', model: ANTHROPIC_LENIENT, body: { max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] } },
] as const) for (const [status, stream] of [[401, false], [403, true]] as const) {
  test(`compiled gateway maps upstream HTTP ${status} on ${dialect.name} stream=${stream} to a safe configuration fault`, async () => {
    const base = providerHarness();
    let upstreamCalls = 0;
    const provider: ProviderHarness = {
      ...base,
      fetch: async (_url, init) => {
        upstreamCalls += 1;
        const headers = new Headers(init?.headers);
        assert.ok(headers.get('authorization') === 'Bearer test-key' || headers.get('x-api-key') === 'test-key');
        return Response.json({
          error: {
            type: status === 401 ? 'authentication_error' : 'permission_error',
            code: 'fixture-private-upstream-code',
            message: 'fixture-private-upstream-message test-key',
          },
        }, { status, headers: { 'x-request-id': 'fixture-private-request-id' } });
      },
    };
    const response = await createCompiledGatewayApp(deps(provider)).app.request(dialect.path, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: dialect.model, stream, ...dialect.body }),
    });
    const wire = await response.text();
    assert.ok(upstreamCalls > 0, 'the mocked upstream credential rejection must be reached');
    assert.equal(response.status, 502, wire);
    assert.deepEqual((JSON.parse(wire) as { error: unknown }).error, {
      code: 'provider_configuration_error', type: 'api_error',
      message: 'upstream provider credentials are not accepted',
    });
    assert.doesNotMatch(wire, /fixture-private-|test-key|authentication_error|permission_error/u);
  });
}

for (const dialect of [
  { name: 'Chat', path: '/v1/chat/completions', model: OPENAI_STRICT, body: { messages: [{ role: 'user', content: 'Hi' }] } },
  { name: 'Responses', path: '/v1/responses', model: OPENAI_STRICT, body: { input: 'Hi' } },
  { name: 'Messages', path: '/v1/messages', model: ANTHROPIC_LENIENT, body: { max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] } },
] as const) for (const [status, stream] of [[402, false], [412, true]] as const) {
  test(`compiled gateway maps upstream HTTP ${status} on ${dialect.name} stream=${stream} to the provider account fault`, async () => {
    const base = providerHarness();
    let upstreamCalls = 0;
    const provider: ProviderHarness = {
      ...base,
      fetch: async () => {
        upstreamCalls += 1;
        return Response.json({
          error: { type: 'invalid_request_error', code: 'fixture-private-upstream-code', message: 'fixture-private-account is suspended test-key' },
        }, { status, headers: { 'x-request-id': 'fixture-private-request-id' } });
      },
    };
    const response = await createCompiledGatewayApp(deps(provider)).app.request(dialect.path, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: dialect.model, stream, ...dialect.body }),
    });
    const wire = await response.text();
    assert.ok(upstreamCalls > 0, 'the mocked upstream account refusal must be reached');
    assert.equal(response.status, 502, wire);
    assert.deepEqual((JSON.parse(wire) as { error: unknown }).error, {
      code: 'provider_configuration_error', type: 'api_error',
      message: 'upstream provider account is not accepted',
    });
    assert.doesNotMatch(wire, /fixture-private-|test-key|suspended/u);
  });
}

for (const dialect of [
  { name: 'Chat over Responses', path: '/v1/chat/completions', model: OPENAI_STRICT, body: { messages: [{ role: 'user', content: 'Hi' }] } },
  { name: 'Responses', path: '/v1/responses', model: OPENAI_STRICT, body: { input: 'Hi' } },
  { name: 'Messages SDK', path: '/v1/messages', model: ANTHROPIC_LENIENT, body: { max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] } },
  { name: 'Google through Chat', path: '/v1/chat/completions', model: GOOGLE, body: { messages: [{ role: 'user', content: 'Hi' }] } },
] as const) for (const stream of [false, true]) {
  test(`compiled gateway rejects retained redirects before HTTP commitment: ${dialect.name} stream=${stream}`, async () => {
    for (const status of [300, 301, 302, 303, 304, 307, 308, 399, 400, 429, 500, 503]) {
      let calls = 0;
      const base = providerHarness();
      const provider: ProviderHarness = { ...base, fetch: async (_url, init) => {
        calls++;
        assert.equal(init?.redirect, 'manual');
        const error = status < 400
          ? { type: 'rate_limit_error', status: 'RESOURCE_EXHAUSTED', message: 'synthetic-private-redirect test-key' }
          : { message: 'synthetic-private-error test-key' };
        return new Response(status === 304 ? null : JSON.stringify({ error }), {
          status, headers: { location: 'https://redirect-target.test/private', 'retry-after': '2' },
        });
      } };
      const response = await createCompiledGatewayApp(deps(provider)).app.request(dialect.path, {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: dialect.model, stream, ...dialect.body }),
      });
      const wire = await response.text();
      assert.ok(calls > 0, `upstream reached: HTTP ${status}`);
      assert.equal(response.status, status < 400 ? 502 : status === 400 ? 400 : status === 429 ? 429 : 503, `HTTP ${status}: ${wire}`);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/u, 'pre-stream failure is JSON, not a committed SSE stream');
      assert.equal(response.headers.get('location'), null);
      assert.doesNotMatch(wire, /test-key|redirect-target/u);
      // The existing opt-in provider reason is still allowed for a real 400.
      if (status !== 400) assert.doesNotMatch(wire, /synthetic-private-/u);
      const parsed = JSON.parse(wire) as { error: { code?: string; type?: string; message?: string } };
      assert.equal(parsed.error.code, status < 400 ? 'invalid_upstream_response' : status === 400 ? 'invalid_request' : status === 429 ? 'rate_limited' : 'provider_unavailable');
      assert.equal(parsed.error.type, status === 400 ? 'invalid_request_error' : status === 429 ? 'rate_limit_error' : 'api_error');
      if (status < 400) assert.equal(parsed.error.message, 'upstream returned an invalid response');
      if (status === 429) assert.equal(response.headers.get('retry-after'), '2');
    }
  });
}

test('compiled gateway maps native credential stream events before and after each client dialect commits', async () => {
  const dialects = [
    {
      name: 'Chat', path: '/v1/chat/completions', model: OPENAI_STRICT,
      body: { messages: [{ role: 'user', content: 'Hi' }] },
      first: (model: string) => `data: ${JSON.stringify({
        id: 'chat-auth', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
      })}\n\n`,
      error: (type: string) => `data: ${JSON.stringify({ error: { type, message: 'upstream-secret-marker' } })}\n\n`,
    },
    {
      name: 'Messages', path: '/v1/messages', model: ANTHROPIC_LENIENT,
      body: { max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }] },
      first: (model: string) => `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start', message: {
          id: 'msg-auth', type: 'message', role: 'assistant', model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
        },
      })}\n\n`,
      error: (type: string) => `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message: 'upstream-secret-marker' } })}\n\n`,
    },
    {
      name: 'Responses', path: '/v1/responses', model: OPENAI_STRICT, body: { input: 'Hi' },
      first: (model: string) => `event: response.created\ndata: ${JSON.stringify({
        type: 'response.created', sequence_number: 0, response: {
          id: 'resp-auth', object: 'response', created_at: 1, model, status: 'in_progress', output: [],
        },
      })}\n\n`,
      error: (type: string) => `event: error\ndata: ${JSON.stringify({
        type: 'error', sequence_number: 1, code: type, message: 'upstream-secret-marker', param: null,
      })}\n\n`,
    },
  ] as const;
  const terminalError = (wire: string, flat: boolean) => {
    const event = wire.split('\n\n').flatMap((frame) => {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data === undefined || data === 'data: [DONE]') return [];
      return [JSON.parse(data.slice('data: '.length)) as Record<string, unknown>];
    }).at(-1);
    return flat ? event : event?.['error'];
  };

  for (const dialect of dialects) for (const type of ['authentication_error', 'permission_error'] as const) for (const committed of [false, true]) {
    const base = providerHarness();
    const provider: ProviderHarness = {
      ...base,
      fetch: async () => new Response(
        `${committed ? dialect.first(dialect.model) : ''}${dialect.error(type)}`,
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    };
    const response = await createCompiledGatewayApp(deps(provider)).app.request(dialect.path, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: dialect.model, stream: true, ...dialect.body }),
    });
    const wire = await response.text();
    assert.equal(response.status, committed ? 200 : 502, `${dialect.name}/${type}/committed=${committed}: ${wire}`);
    const flat = committed && dialect.name === 'Responses';
    const error = committed
      ? terminalError(wire, flat)
      : (JSON.parse(wire) as { error?: { code?: string; type?: string } }).error;
    assert.deepEqual(error, flat ? {
      type: 'error', sequence_number: 1, code: 'provider_configuration_error',
      message: 'upstream provider credentials are not accepted', param: null,
    } : {
      code: 'provider_configuration_error', type: 'api_error',
      message: 'upstream provider credentials are not accepted',
    });
    if (flat) {
      assert.equal(wire.match(/^event: error$/gm)?.length, 1, 'one Responses terminal error');
      assert.doesNotMatch(wire, /\[DONE\]/u, 'Responses has no Chat terminator');
    }
    assert.doesNotMatch(wire, /upstream-secret-marker/);
  }
});


test('compiled native Responses admits a Codex responses-lite additional_tools declaration without an id', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const response = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI,
      input: [
        { type: 'message', role: 'user', content: 'run it' },
        {
          type: 'additional_tools', role: 'developer', tools: [{
            type: 'namespace', name: 'fixture_namespace', description: 'fixture tools', tools: [
              { type: 'function', name: 'wait', description: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
            ],
          }],
        },
      ],
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(provider.calls[0]?.url, 'https://api.openai.com/v1/responses');
  const forwardedInput = provider.calls[0]?.body.input as readonly Record<string, unknown>[];
  const declaration = forwardedInput.find((item) => item.type === 'additional_tools');
  assert.ok(declaration, 'forwarded additional_tools declaration');
  assert.equal(declaration.id, undefined);
  assert.deepEqual(declaration.tools, [{
    type: 'namespace', name: 'fixture_namespace', description: 'fixture tools', tools: [
      { type: 'function', name: 'wait', description: 'wait', strict: false, parameters: { type: 'object', additionalProperties: false } },
    ],
  }]);
  assert.equal(provider.calls[0]?.body.tools, undefined);
});

test('compiled Chat canonicalizes its reviewed Anthropic Messages member for buffered, SSE, and tool requests', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const tool = { type: 'function', function: { name: 'lookup', description: 'lookup a value', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } };
  const buffered = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, max_completion_tokens: 32, tools: [tool], messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(buffered.status, 200, await buffered.clone().text());
  assert.equal((await buffered.json() as { model: string }).model, ANTHROPIC);
  assert.equal(provider.calls[0]?.url, 'https://api.anthropic.com/v1/messages');
  assert.ok(Array.isArray(provider.calls[0]?.body.tools));
  const streamed = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, max_completion_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(streamed.status, 200, await streamed.clone().text());
  const body = await streamed.text();
  assert.match(body, /"object":"chat\.completion\.chunk"/);
  assert.match(body, /data: \[DONE\]/);
  assert.doesNotMatch(body, /event: message_stop/);
  assert.equal(provider.calls[1]?.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(provider.calls[1]?.body.stream, true);
});

test("compiled OpenAI-dialect requests that state no output maximum reach Anthropic at that model's reviewed ceiling", async () => {
  // Sonnet 5 and Haiku 4.5 carry different reviewed ceilings, so the number on
  // the wire tracks the selected deployment rather than one router constant.
  const cases = [
    { model: ANTHROPIC, ceiling: 128_000 },
    { model: ANTHROPIC_LENIENT, ceiling: 64_000 },
  ] as const;
  const shapes = [
    { label: 'buffered Responses', path: 'responses', body: { input: 'Hi' } },
    { label: 'streamed Responses', path: 'responses', body: { input: 'Hi', stream: true } },
    { label: 'buffered Chat', path: 'chat/completions', body: { messages: [{ role: 'user', content: 'Hi' }] } },
    { label: 'streamed Chat', path: 'chat/completions', body: { messages: [{ role: 'user', content: 'Hi' }], stream: true } },
  ] as const;
  for (const { model, ceiling } of cases) {
    const provider = providerHarness();
    const app = createCompiledGatewayApp(deps(provider)).app;
    for (const [index, shape] of shapes.entries()) {
      const response = await app.request(`/v1/${shape.path}`, {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model, ...shape.body }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      await response.text();
      assert.equal(provider.calls[index]?.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(provider.calls[index]?.body.max_tokens, ceiling, `${model} ${shape.label}`);
    }
  }
});

test('the substituted Anthropic output maximum is readable in the request log and the fidelity header', async () => {
  // The Codex shape: a strict, native, undegraded Responses request that
  // states no maximum. Nothing else in the record separates a 128 000-token
  // answer the model was allowed from one the caller asked for.
  const records: RequestLogEntry[] = [];
  const provider = providerHarness();
  const response = await createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) })
    .app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, input: 'Hi' }),
    });
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.equal(provider.calls[0]?.body.max_tokens, 128_000);
  assert.deepEqual(records[0]?.fidelityIssues, ['provider.max_output_tokens.provider_default']);
  assert.equal(records[0]?.fidelityDegradations, undefined);
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as {
    fidelity: string;
    degradations: readonly unknown[];
    issues?: readonly { code?: string; path: string }[];
  } | null;
  assert.equal(report?.fidelity, 'native');
  assert.deepEqual(report?.degradations, []);
  assert.deepEqual(
    report?.issues?.map((issue) => [issue.code, issue.path]),
    [['provider.max_output_tokens.provider_default', '$.maxOutputTokens']],
  );

  // A stated maximum substitutes nothing, so neither carrier mentions it.
  const stated = await createCompiledGatewayApp({ ...deps(providerHarness()), logger: (entry) => records.push(entry) })
    .app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, input: 'Hi', max_output_tokens: 32 }),
    });
  assert.equal(stated.status, 200, await stated.clone().text());
  await stated.text();
  assert.equal(records[1]?.fidelityIssues, undefined);
  assert.equal(fidelityReport(stated).fidelity, 'native');
});

for (const stream of [false, true]) for (const scenario of ['equal', 'above', 'refused', 'unknown'] as const) {
  test(`compiled gateway shared ID honors member output maxima over HTTP: ${scenario}, stream=${stream}`, async () => {
    const original = twoMemberRetryArtifact(ANTHROPIC_LENIENT, 'anthropic.messages');
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(original);
    const group = body.deploymentGroups[0]!;
    const members = group.deploymentIds.map((id) => body.deployments.find((deployment) => deployment.deploymentId === id)!);
    members[0]!.limits.maxOutputTokens = 10;
    members[1]!.limits.maxOutputTokens = 20;
    if (scenario === 'unknown') delete members[0]!.limits.maxOutputTokens;
    const source = validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body));
    const provider = providerHarness();
    const admitted = compiled(provider, source, source.routingStrategies[0]);
    const maximum = scenario === 'equal' ? 10 : scenario === 'above' ? 11 : 21;
    const response = await createCompiledGatewayApp({
      ...deps(provider), tenantId: admitted.tenantId, compiled: admitted.compiled,
    }).app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
      body: JSON.stringify({ model: group.publicModelId, messages: [{ role: 'user', content: 'Hi' }], max_tokens: maximum, stream }),
    });
    const wire = await response.text();
    if (scenario === 'refused') {
      assert.equal(response.status, 422, wire);
      assert.match(wire, /maxOutputTokens/);
      assert.equal(provider.calls.length, 0);
      return;
    }
    assert.equal(response.status, 200, wire);
    const served = members[scenario === 'above' ? 1 : 0]!;
    assert.equal(response.headers.get('x-tokedex-deployment'), served.deploymentId);
    assert.equal(response.headers.get('x-tokedex-model'), served.upstreamModelId);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0]?.url, `${served.providerApiOrigin}/v1/messages`);
    assert.equal(provider.calls[0]?.body.model, served.upstreamModelId);
    assert.equal(provider.calls[0]?.body.max_tokens, maximum);
    assert.equal(provider.calls[0]?.body.stream, stream);
    if (stream) assert.match(wire, /event: message_stop/);
    else assert.equal((JSON.parse(wire) as { model: string }).model, group.publicModelId);
  });
}

test("each Anthropic attempt encodes its own deployment's reviewed ceiling", async () => {
  const source = perDeploymentCeilingArtifact();
  const base = providerHarness();
  let attempts = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      attempts += 1;
      if (attempts === 1) {
        // Record the refused attempt's body too: the assertion is about what
        // each attempt encoded, not only about what finally served.
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        base.calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(JSON.stringify({ error: { message: 'test-only unavailable' } }), {
          status: 503, headers: { 'content-type': 'application/json' },
        });
      }
      return base.fetch(input, init);
    },
  };
  const admitted = compiled(provider, source, source.routingStrategies[0]);
  const response = await createCompiledGatewayApp({
    tenantId: admitted.tenantId, compiled: admitted.compiled, bindings: bindings(),
    authEnv: ENV, auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  }).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, input: 'Hi' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.equal(attempts, 2);
  assert.equal(base.calls[0]?.body.max_tokens, 128_000, 'the first member encodes its own ceiling');
  assert.equal(base.calls[1]?.body.max_tokens, 64_000, 'the second member encodes its own, different, ceiling');
});


// Runs on the shipped catalogue on purpose: the reviewed ceilings the Anthropic
// codec falls back to are projected from it, keyed by shipped upstream ids.
test('an Anthropic binding whose deployment carries no ceiling resolves the projected reviewed one', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const reviewedCeiling = (upstreamModelId: string) => REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS.get(REVIEWED_ANTHROPIC_MODEL_ALIASES.get(upstreamModelId) ?? upstreamModelId);
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  // A ceiling no other source would produce, so the value on the wire can only have come from the table.
  const largest = Math.max(...REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS.values());
  // A Claude Group may span other hosts; the test serves its Anthropic member alone.
  const anthropicMember = (candidate: (typeof original.deploymentGroups)[number]) => candidate.deploymentIds
    .map((id) => deployments.get(id)).find((deployment) => deployment?.providerId === 'anthropic');
  const group = original.deploymentGroups.find((candidate) => {
    const member = anthropicMember(candidate);
    const ceiling = member === undefined ? undefined : reviewedCeiling(member.upstreamModelId);
    return servesCalls(candidate) && candidate.clientDialectId === 'openai.responses'
      && ceiling !== undefined && ceiling !== largest && ceiling !== DEFAULT_UNREPORTED_OUTPUT_TOKENS;
  });
  if (group === undefined) throw new Error('the shipped catalogue serves no Anthropic Responses Group whose reviewed ceiling differs from both the largest reviewed ceiling and DEFAULT_UNREPORTED_OUTPUT_TOKENS');
  const member = anthropicMember(group)!;
  const upstreamModelId = member.upstreamModelId;
  const single = original.deploymentGroups.find((candidate) => candidate.clientDialectId === group.clientDialectId && candidate.deploymentIds.length === 1)!;
  const { contentDigest: _contentDigest, ...body } = structuredClone(original);
  const stripped = validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...withoutModelGroups(body),
    deploymentGroups: body.deploymentGroups.map((candidate) => (candidate.groupId === group.groupId
      ? { ...candidate, deploymentIds: [member.deploymentId], routing: single.routing, routingStrategy: single.routingStrategy, totalNativeAttemptCeiling: single.totalNativeAttemptCeiling }
      : candidate)),
    deployments: body.deployments.map(({ limits, ...deployment }) => (deployment.providerId === 'anthropic'
      ? { ...deployment, limits: { maxNativeAttempts: limits.maxNativeAttempts } }
      : { ...deployment, limits })),
  }));
  const provider = providerHarness();
  const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, stripped, shipped)).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: group.publicModelId, input: 'Hi' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.equal(provider.calls[0]?.body.model, upstreamModelId);
  assert.equal(provider.calls[0]?.body.max_tokens, reviewedCeiling(upstreamModelId));
});

test('a thinking budget the reviewed ceiling cannot serve is refused before dispatch', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  // Haiku 4.5's reviewed ceiling and its bound budget domain share a maximum,
  // so a budget at the top leaves no room for a reply.
  const refused = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, input: 'Hi', reasoning: { budget_tokens: 64_000 } }),
  });
  assert.equal(refused.status, 422, await refused.clone().text());
  assert.equal(provider.calls.length, 0, 'nothing reaches the provider');
  // A budget the ceiling can serve keeps the resolved default above it.
  const served = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, input: 'Hi', reasoning: { budget_tokens: 32_000 } }),
  });
  assert.equal(served.status, 200, await served.clone().text());
  await served.text();
  assert.equal(provider.calls[0]?.body.max_tokens, 64_000);
  assert.deepEqual(provider.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 32_000 });
});


test('compiled adaptive Anthropic client dialects consume only default task_type before native Anthropic dispatch', async () => {
  const dialects = [
    { path: 'messages', body: { max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] } },
    { path: 'chat/completions', body: { messages: [{ role: 'user', content: 'Hi' }] } },
    { path: 'responses', body: { input: 'Hi' } },
  ] as const;
  for (const dialect of dialects) {
    for (const taskType of [undefined, 'general'] as const) {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request(`/v1/${dialect.path}`, {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: ANTHROPIC, ...dialect.body, ...(taskType === undefined ? {} : { task_type: taskType }) }),
      });
      assert.equal(response.status, 200, `${dialect.path}/${taskType ?? 'absent'}: ${await response.text()}`);
      assert.equal(provider.calls.length, 1, `${dialect.path}/${taskType ?? 'absent'}`);
      assert.equal(provider.calls[0]?.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(provider.calls[0]?.body.model, memberUpstream(ANTHROPIC));
      assert.equal(Object.hasOwn(provider.calls[0]?.body ?? {}, 'task_type'), false);
      assert.equal(provider.secretReads(), 1);
    }
  }
});




const ADAPTIVE_MANUAL_BUDGET = 'provider.degradation.anthropic.adaptive_thinking_manual_budget';
const EFFORT_MANUAL_BUDGET = 'provider.degradation.anthropic.reasoning_effort_manual_budget';
const INSTRUCTION_HOISTED = 'provider.degradation.anthropic.non_leading_instruction_hoisted';

function fidelityReport(response: Response): { readonly fidelity?: string; readonly degradations: readonly { readonly code: string; readonly path: string }[] } {
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{"degradations":[]}') as { fidelity?: string; degradations: { code: string; path: string }[] };
  return { ...report, degradations: report.degradations.map(({ code, path }) => ({ code, path })) };
}



test('a Group with no carrier for reasoning effort names it when it refuses', async () => {
  for (const fidelity of ['strict', 'best_effort']) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity },
      body: JSON.stringify({ model: GOOGLE, reasoning_effort: 'medium', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const body = await response.json() as { error?: { code?: string; message?: string } };
    assert.equal(response.status, 422, fidelity);
    assert.deepEqual(body.error?.code, 'unsupported', fidelity);
    assert.equal(body.error?.message, 'reasoning effort ($.reasoning.effort) is not supported by this model; omit it', fidelity);
    assert.equal(provider.calls.length, 0, fidelity);
  }
});

test("a compiled manual-budget Anthropic model hoists a mid-conversation system turn exactly as the legacy manual-budget lane did", async () => {
  const golden = JSON.parse(readFileSync(new URL('../app.anthropic-thinking-lanes.golden.json', import.meta.url), 'utf8')) as Record<string, { readonly upstream: string | null }>;
  // The golden's manual-budget lane is the one that served an adaptive request as an enabled budget.
  const manualBudgetLanes = Object.entries(golden).flatMap(([key, record]) => {
    const [, lane, shape, mode, fidelity] = key.split(' ');
    if (shape !== 'adaptive' || mode !== 'buffered' || fidelity !== 'best_effort' || record.upstream === null) return [];
    return (JSON.parse(record.upstream) as { thinking?: { type?: string } }).thinking?.type === 'enabled' ? [lane!] : [];
  });
  assert.equal(manualBudgetLanes.length, 1, `one manual-budget lane in the golden: ${manualBudgetLanes.join(', ')}`);
  const manualBudgetLane = manualBudgetLanes[0]!;
  const shapes = [
    'trailing-system', 'system-between-turns', 'system-before-prefill', 'system-before-tool-result',
    'leading-system-message', 'consecutive-system', 'system-before-image-turn', 'claude-code',
  ] as const;
  for (const shape of shapes) {
    const fields = MESSAGES_SHAPES[shape]!;
    // A tool result replays a stored call, so that shape first makes the call.
    const toolTurn = shape === 'system-before-tool-result';
    const provider = providerHarness(toolTurn ? {
      anthropicMessagesResponses: [{
        id: 'msg_tool', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT,
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }],
        stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      }],
    } : {});
    const { app } = createCompiledGatewayApp(deps(provider));
    const send = (body: Record<string, unknown>) => app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32_000, stream: false, ...body }),
    });
    if (toolTurn) {
      const first = await send({ ...fields, messages: (fields.messages as readonly unknown[]).slice(0, 1) });
      assert.equal(first.status, 200, await first.text());
    }
    const response = await send(fields);
    assert.equal(response.status, 200, `${shape}: ${await response.clone().text()}`);
    // Only the legacy lane's model differs.
    const legacy: Record<string, unknown> = { ...(JSON.parse(golden[`messages ${manualBudgetLane} ${shape} buffered best_effort`]!.upstream!) as Record<string, unknown>), model: memberUpstream(ANTHROPIC_LENIENT) };
    const sent = provider.calls.at(-1)?.body ?? {};
    assert.equal(JSON.stringify(sent.messages), JSON.stringify(legacy.messages), shape);
    assert.equal(JSON.stringify(sent.system), JSON.stringify(legacy.system), shape);
    // Beyond the history, the preserved body differs from legacy only where
    // legacy drops context management and marks each tool non-strict.
    const differing = [...new Set([...Object.keys(sent), ...Object.keys(legacy)])]
      .filter((key) => JSON.stringify(sent[key]) !== JSON.stringify(legacy[key]))
      .sort();
    const expected = shape === 'claude-code' ? ['context_management', 'tools'] : toolTurn ? ['tools'] : [];
    assert.deepEqual(differing, expected, shape);
    for (const [index, tool] of ((legacy.tools ?? []) as readonly Record<string, unknown>[]).entries()) {
      const { strict, ...rest } = tool;
      assert.equal(strict, false, shape);
      const preserved = (sent.tools as readonly Record<string, unknown>[])[index]!;
      assert.equal(JSON.stringify({ description: '', ...preserved }), JSON.stringify({ description: '', ...rest }), shape);
    }
    const hoisted = shape === 'leading-system-message' ? [] : [{ code: INSTRUCTION_HOISTED, path: '$.input' }];
    assert.deepEqual(
      fidelityReport(response).degradations,
      shape === 'claude-code'
        ? [{ code: ADAPTIVE_MANUAL_BUDGET, path: '$.reasoning.mode' }, { code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' }, ...hoisted]
        : hoisted,
      shape,
    );
  }
});

test('a strict caller on a compiled manual-budget Anthropic model is refused adaptive thinking, a named effort and a hoisted reminder before any credential or dispatch', async () => {
  const claudeCode = JSON.parse(readFileSync(new URL('../../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const { thinking: _thinking, output_config: _outputConfig, ...reminderOnly } = claudeCode;
  const cases = [
    // The thinking controls are refused before the reminder is examined.
    ['/v1/messages', { ...claudeCode, model: ANTHROPIC_LENIENT }, '$.reasoning.mode, $.reasoning.effort'],
    ['/v1/messages', { ...claudeCode, model: ANTHROPIC_LENIENT, stream: false }, '$.reasoning.mode, $.reasoning.effort'],
    ['/v1/messages', { ...reminderOnly, model: ANTHROPIC_LENIENT, stream: false }, '$.input'],
    ['/v1/messages', { model: ANTHROPIC_LENIENT, max_tokens: 32_000, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'Hi' }] }, '$.reasoning.mode'],
    ['/v1/messages', { model: ANTHROPIC_LENIENT, max_tokens: 32_000, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'Hi' }] }, '$.reasoning.effort'],
    ['/v1/chat/completions', { model: ANTHROPIC_LENIENT, reasoning_effort: 'medium', messages: [{ role: 'user', content: 'Hi' }] }, '$.reasoning.effort'],
    ['/v1/responses', { model: ANTHROPIC_LENIENT, reasoning: { effort: 'medium' }, input: 'Hi' }, '$.reasoning.effort'],
  ] as const;
  for (const [path, body, fields] of cases) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 422, `${path}: ${text}`);
    assert.ok(text.includes(`losing required state: ${fields}`), text);
    // A refused effort says how to have it served.
    assert.equal(
      text.includes('is served by this model only approximately, and reported; send x-tokedex-fidelity-policy: best_effort, or omit it'),
      fields.includes('$.reasoning.effort'),
      text,
    );
    assert.equal(provider.credentialFactoryAcquisitions(), 0, path);
    assert.equal(provider.calls.length, 0, path);
  }
  // The same Claude Code request named best effort is served, as with no header.
  const provider = providerHarness();
  const served = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' }, body: JSON.stringify({ ...claudeCode, model: ANTHROPIC_LENIENT, stream: false }),
  });
  assert.equal(served.status, 200, await served.clone().text());
  assert.deepEqual(provider.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 1024 });
});

test('Claude Code\'s strict tool turn is refused at plan on aa/openai-fast, before any credential or provider call, and aa/fast serves it on its Anthropic member', async () => {
  // Every member of aa/openai-fast refuses this shape at admission:
  // adaptive thinking under strict, with Claude Code's tools and cache marks.
  const claudeCode = JSON.parse(readFileSync(new URL('../../../../../conformance/fixtures/claude_code_adaptive_request.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  for (const stream of [false, true]) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
      method: 'POST',
      headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31, fine-grained-tool-streaming-2025-05-14' },
      body: JSON.stringify({ ...claudeCode, model: 'aa/fast', stream }),
    });
    assert.equal(response.status, 200, `aa/fast stream ${stream}: ${await response.clone().text()}`);
    await response.text();
    assert.equal(response.headers.get('x-tokedex-model'), memberUpstream(ANTHROPIC_TWIN));
    assert.deepEqual(provider.calls.map((call) => call.body.model), [memberUpstream(ANTHROPIC_TWIN)]);
  }
  for (const model of ['aa/openai-fast']) {
    for (const stream of [false, true]) {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
        method: 'POST',
        headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31, fine-grained-tool-streaming-2025-05-14' },
        body: JSON.stringify({ ...claudeCode, model, stream }),
      });
      const text = await response.text();
      assert.equal(response.status, 422, `${model} stream ${stream}: ${text}`);
      assert.equal((JSON.parse(text) as { error?: { code?: string } }).error?.code, 'unsupported', text);
      assert.equal(provider.credentialFactoryAcquisitions(), 0, model);
      assert.equal(provider.calls.length, 0, model);
    }
  }
});

// Runs on the shipped catalogue on purpose: a Messages host's approximations
// policy is reviewed input, and only its shipped Group shows whether the Group
// admits the adaptive mode the policy approves.
test('a shipped Messages host approximations Group sends adaptive thinking as a reported manual budget beside the effort', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const hosts = new Set(MESSAGES_HOSTS.map((host) => host.providerApiId));
  // The Group may span other hosts; the request is pinned to the approximating member.
  const approximating = (candidate: (typeof original.deploymentGroups)[number]) => candidate.deploymentIds
    .map((id) => deployments.get(id)).find((member) => {
      const wire = member?.native !== undefined && 'messagesWire' in member.native ? member.native.messagesWire : undefined;
      return member !== undefined && hosts.has(member.providerApiId)
        && member.operations.some((operation) => operation.fidelityAdmission.degradationDecisions
          .some((decision) => decision.degradationId === 'approximate-adaptive-thinking-manual-budget' && decision.clientDialectId === 'anthropic.messages'))
        && wire?.adaptiveThinking === 'absent' && wire.outputEffort === 'accepted'
        // The test asks for effort max, above the manual ladder.
        && member.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => binding.parameterBindings
          .some((parameter) => {
            const domain = original.parameterDomainDefinitions.find((row) => row.parameterDomainId === parameter.parameterDomainId)?.domain;
            return parameter.parameterId === 'reasoning.effort' && domain?.kind === 'enum' && domain.values.includes('max');
          })));
    });
  const group = original.deploymentGroups.find((candidate) => servesCalls(candidate)
    && candidate.clientDialectId === 'anthropic.messages' && approximating(candidate) !== undefined);
  if (group === undefined) throw new Error('the shipped catalogue serves no Messages host Group on an approximations policy whose wire takes an effort but no adaptive thinking');
  const pinned = approximating(group)!.providerId;
  const messages = [{ role: 'user', content: 'Hi' }];
  const send = async (fidelity: 'strict' | 'best_effort', effort?: string) => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity, 'x-tokedex-provider': pinned },
      body: JSON.stringify({ model: group.publicModelId, max_tokens: 32_000, messages, thinking: { type: 'adaptive' }, ...(effort === undefined ? {} : { output_config: { effort } }) }),
    });
    return { response, text: await response.clone().text(), calls: provider.calls };
  };
  // An effort above the manual ladder takes its top tier; the effort itself is sent beside it.
  for (const effort of [undefined, 'max'] as const) {
    const served = await send('best_effort', effort);
    assert.equal(served.response.status, 200, `${String(effort)}: ${served.text}`);
    assert.equal(served.calls.length, 1);
    assert.ok(MESSAGES_HOST_URLS.has(served.calls[0]!.url), served.calls[0]!.url);
    assert.deepEqual(served.calls[0]!.body.thinking, { type: 'enabled', budget_tokens: 16_384 }, String(effort));
    assert.deepEqual(served.calls[0]!.body.output_config, effort === undefined ? undefined : { effort }, String(effort));
    assert.deepEqual(fidelityReport(served.response).degradations, [{ code: ADAPTIVE_MANUAL_BUDGET, path: '$.reasoning.mode' }], String(effort));
  }
  const strict = await send('strict', 'max');
  assert.equal(strict.response.status, 422, strict.text);
  assert.equal(strict.calls.length, 0, 'strict sends nothing');
});

// Runs on the shipped catalogue on purpose: whether a Messages host takes
// adaptive thinking is a reviewed wire fact, and a host may refuse a thinking
// budget beside an effort, so adaptive thinking must not become that pair.
test('a shipped Messages host that takes adaptive thinking gets adaptive thinking and the effort as sent, with no budget beside the effort', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const hosts = new Set(MESSAGES_HOSTS.map((host) => host.providerApiId));
  const takesHigh = (member: (typeof original.deployments)[number]) => member.operations.some((operation) => operation.effectiveBehaviorBindings
    .some((binding) => binding.parameterBindings.some((parameter) => {
      const domain = original.parameterDomainDefinitions.find((row) => row.parameterDomainId === parameter.parameterDomainId)?.domain;
      return parameter.parameterId === 'reasoning.effort' && domain?.kind === 'enum' && domain.values.includes('high');
    })));
  const adaptiveMember = (candidate: (typeof original.deploymentGroups)[number]) => candidate.deploymentIds
    .map((id) => deployments.get(id)).find((member) => {
      const wire = member?.native !== undefined && 'messagesWire' in member.native ? member.native.messagesWire : undefined;
      return member !== undefined && hosts.has(member.providerApiId)
        && wire?.adaptiveThinking === 'accepted' && wire.outputEffort === 'accepted' && takesHigh(member);
    });
  const groups = original.deploymentGroups.filter((candidate) => servesCalls(candidate)
    && candidate.clientDialectId === 'anthropic.messages' && adaptiveMember(candidate) !== undefined);
  if (groups.length === 0) throw new Error('the shipped catalogue serves no Messages Group on a Messages host whose wire takes adaptive thinking and an effort');
  const messages = [{ role: 'user', content: 'Hi' }];
  // Claude Code's shape: adaptive thinking with an effort.
  for (const group of groups) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-provider': adaptiveMember(group)!.providerId },
      body: JSON.stringify({ model: group.publicModelId, max_tokens: 32_000, messages, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }),
    });
    const label = group.publicModelId;
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 1, label);
    assert.ok(MESSAGES_HOST_URLS.has(provider.calls[0]!.url), provider.calls[0]!.url);
    assert.deepEqual(provider.calls[0]!.body.thinking, { type: 'adaptive' }, label);
    assert.deepEqual(provider.calls[0]!.body.output_config, { effort: 'high' }, label);
  }
});

// The Group's default effort applies to a request that names no reasoning, in
// strict too, and a same-protocol member replays it as its own output effort,
// beside an output format the request carries, on create and on count.
test('a shipped Messages Group whose default effort differs from its host default sends it in a plain native request, and leaves reasoning the caller sent', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const groups = original.deploymentGroups.filter((candidate) => servesCalls(candidate)
    && candidate.clientDialectId === 'anthropic.messages' && candidate.defaultReasoningEffort !== undefined)
    // Other hosts may share the default or not state one, so each call is pinned to a host that differs.
    // No tenant setting is configured here, so a host that needs one can't serve.
    .flatMap((candidate) => candidate.deploymentIds.flatMap((id) => {
      const deployment = deployments.get(id)!;
      const { providerDialectId, hostDefaultReasoningEffort: host } = deploymentOperation(deployment);
      return providerDialectId === 'anthropic.messages' && host !== undefined && host !== candidate.defaultReasoningEffort && deployment.slotResolverRefs === undefined
        ? [{ ...candidate, provider: deployment.providerId }] : [];
    }));
  if (groups.length === 0) throw new Error('the shipped catalogue has no native Messages member whose host default differs from the Group default');
  const send = async (group: (typeof groups)[number], controls: Record<string, unknown>, policy?: string, path = '/v1/messages') => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-provider': group.provider, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
      body: JSON.stringify({ model: group.publicModelId, max_tokens: 32_000, messages: [{ role: 'user', content: 'Hi' }], ...controls }),
    });
    const label = `${path} ${group.publicModelId} ${JSON.stringify(controls)} ${policy ?? 'no policy'}`;
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 1, label);
    const report = response.headers.get('x-tokedex-fidelity-v1');
    return { body: provider.calls[0]!.body, degradations: report === null ? [] : JSON.parse(report).degradations, label };
  };
  for (const group of groups) {
    for (const policy of [undefined, 'strict', 'best_effort']) {
      const plain = await send(group, {}, policy);
      assert.deepEqual(plain.body.output_config, { effort: group.defaultReasoningEffort }, plain.label);
      assert.deepEqual(plain.degradations, [], plain.label);
      const format = { type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } };
      const formatted = await send(group, { output_config: { format } }, policy);
      assert.deepEqual(formatted.body.output_config, { format, effort: group.defaultReasoningEffort }, formatted.label);
      assert.deepEqual(formatted.degradations, [], formatted.label);
      const stated = await send(group, { output_config: { format, effort: 'low' } }, policy);
      assert.deepEqual(stated.body.output_config, { format, effort: 'low' }, stated.label);
      // An empty output_config names no effort either.
      const empty = await send(group, { output_config: {} }, policy);
      assert.deepEqual(empty.body.output_config, { effort: group.defaultReasoningEffort }, empty.label);
      // Native token counting is admitted as its create request is.
      for (const controls of [{}, { output_config: { format } }]) {
        const counted = await send(group, controls, policy, '/v1/messages/count_tokens');
        assert.deepEqual(counted.body.output_config, { ...controls.output_config, effort: group.defaultReasoningEffort }, counted.label);
      }
    }
    for (const controls of [{ thinking: { type: 'enabled', budget_tokens: 1024 } }, { thinking: { type: 'adaptive' } }]) {
      for (const policy of ['strict', 'best_effort']) {
        const sent = await send(group, controls, policy);
        assert.deepEqual(sent.body.thinking, controls.thinking, sent.label);
        assert.equal(sent.body.output_config, undefined, sent.label);
        assert.deepEqual(sent.degradations, [], sent.label);
      }
    }
  }
});

// Kimi Code sends a thinking budget beside an effort. A host that refuses the
// pair gets adaptive thinking at the effort, reported, and strict refuses it.
test('a shipped Messages Group whose hosts refuse a thinking budget beside an effort sends the pair as adaptive thinking at the effort and reports the budget', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const refusesPair = (id: string) => {
    const native = deployments.get(id)?.native;
    return native !== undefined && 'messagesWire' in native && native.messagesWire.budgetWithEffort === 'refused';
  };
  const groups = original.deploymentGroups.filter((candidate) => servesCalls(candidate)
    && candidate.clientDialectId === 'anthropic.messages')
    // Other hosts may accept the pair, so each call is pinned to a host that refuses it.
    .flatMap((candidate) => candidate.deploymentIds.filter(refusesPair).map((id) => ({ ...candidate, provider: deployments.get(id)!.providerId })));
  if (groups.length === 0) throw new Error('the shipped catalogue serves no Messages Group whose hosts refuse a thinking budget beside an effort');
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped));
  const send = async (group: (typeof groups)[number], controls: Record<string, unknown>, policy?: string, count = false) => {
    const start = provider.calls.length;
    const response = await app.request(count ? '/v1/messages/count_tokens' : '/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-provider': group.provider, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
      body: JSON.stringify({ model: group.publicModelId, max_tokens: 32_000, messages: [{ role: 'user', content: 'Hi' }], ...controls }),
    });
    const header = response.headers.get('x-tokedex-fidelity-v1');
    const report = header === null ? undefined : fidelityDecisionSchema.parse(JSON.parse(header));
    return {
      response, calls: provider.calls.slice(start), label: `${group.publicModelId} ${JSON.stringify(controls)} ${policy ?? 'no policy'}`,
      report, degradations: report?.degradations.map((entry) => entry.code) ?? [],
    };
  };
  const pair = { thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { effort: 'high' } };
  for (const group of groups) {
    for (const [effort, budgetTokens, policy] of [['high', 1024, 'best_effort'], ['medium', 2048, undefined]] as const) {
      const controls = { thinking: { type: 'enabled', budget_tokens: budgetTokens }, output_config: { effort } };
      const counted = await send(group, controls, policy, true);
      assert.deepEqual(await counted.response.json(), { input_tokens: 4242 });
      assert.equal(counted.response.headers.get('x-tokedex-token-count'), null);
      const streamed = await send(group, { ...controls, stream: true }, policy);
      assert.match(await streamed.response.text(), /message_stop/);
      for (const sent of [counted, streamed, await send(group, controls, policy)]) {
        assert.equal(sent.response.status, 200, sent.label);
        assert.equal(sent.calls.length, 1, sent.label);
        assert.deepEqual(sent.calls[0]!.body.thinking, { type: 'adaptive' }, sent.label);
        assert.deepEqual(sent.calls[0]!.body.output_config, { effort }, sent.label);
        assert.deepEqual(sent.degradations, ['provider.degradation.anthropic.thinking_budget_omitted'], sent.label);
        assert.deepEqual(sent.report, counted.report);
        const change = sent.report!.degradations[0]!;
        assert.deepEqual(change.reasoning, { requested: { mode: 'manual', effort, budgetTokens }, effective: { mode: 'adaptive', effort } });
        assert.ok(change.reason.includes(`budgetTokens=${budgetTokens}`) && change.reason.includes(`effort=${effort}`));
      }
    }
    const moved = await send(group, MESSAGES_SHAPES['system-between-turns']!, 'best_effort', true);
    assert.deepEqual(moved.degradations, [INSTRUCTION_HOISTED]);
    assert.equal(moved.report!.degradations[0]!.reasoning, undefined);
    for (const count of [true, false]) {
      const strict = await send(group, pair, 'strict', count);
      assert.equal(strict.response.status, 422, `${strict.label}: ${await strict.response.clone().text()}`);
      assert.equal(strict.calls.length, 0, strict.label);
      // A budget alone or adaptive thinking at an effort goes out as sent and native, in strict too.
      for (const controls of [{ thinking: { type: 'enabled', budget_tokens: 1024 } }, { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }]) {
        const sent = await send(group, controls, 'strict', count);
        assert.equal(sent.response.status, 200, `${sent.label}: ${await sent.response.clone().text()}`);
        assert.deepEqual(sent.calls[0]!.body.thinking, controls.thinking, sent.label);
        assert.deepEqual(sent.calls[0]!.body.output_config, controls.output_config, sent.label);
        assert.deepEqual(sent.degradations, [], sent.label);
      }
    }
  }
});

test('a shipped Messages host Group that binds redacted reasoning hands it to a Responses client and sends it back upstream unchanged', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const hosts = new Set(MESSAGES_HOSTS.map((host) => host.providerApiId));
  const group = original.deploymentGroups.find((candidate) => {
    const member = candidate.deploymentIds.length === 1 ? deployments.get(candidate.deploymentIds[0]!) : undefined;
    return servesCalls(candidate) && candidate.clientDialectId === 'openai.responses' && member !== undefined && hosts.has(member.providerApiId)
      && singleWireOperation(candidate).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.redacted-reasoning-state.v1');
  });
  if (group === undefined) throw new Error('the shipped catalogue serves no Responses Group on a Messages host that binds redacted reasoning state');
  const member = deployments.get(group.deploymentIds[0]!)!;
  const data = 'synthetic-redacted-thinking-data';
  const answer = (text: string) => ({ id: 'msg_fixture', type: 'message', role: 'assistant', model: member.upstreamModelId, stop_reason: 'end_turn', stop_sequence: null,
    content: [{ type: 'redacted_thinking', data }, { type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } });
  const provider = providerHarness({ anthropicMessagesResponses: [answer('first'), answer('second')] });
  const app = createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app;
  const send = async (input: unknown) => app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: group.publicModelId, store: false, include: ['reasoning.encrypted_content'], input }),
  });
  const first = await send('Hi');
  const firstText = await first.text();
  assert.equal(first.status, 200, firstText);
  const output = (JSON.parse(firstText) as { output: Record<string, unknown>[] }).output;
  const reasoning = output.find((item) => item.type === 'reasoning')!;
  assert.equal(reasoning.encrypted_content, `tokedex.anthropic-redacted-thinking.v1:${data}`);
  const second = await send([{ role: 'user', content: 'Hi' }, ...output, { role: 'user', content: 'Again' }]);
  assert.equal(second.status, 200, await second.text());
  assert.equal(provider.calls.length, 2);
  const replayed = provider.calls[1]!.body.messages as { role: string; content: unknown }[];
  const assistant = replayed.find((message) => message.role === 'assistant')!;
  assert.deepEqual((assistant.content as Record<string, unknown>[])[0], { type: 'redacted_thinking', data });
});

test('a shipped Chat Group over Messages drops redacted thinking with a report under best effort and refuses it under strict', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  // Every shipped Chat projection contract lists the omission, so any Chat Group over Messages shows it,
  // except on a host that needs a tenant setting, which isn't configured here.
  const group = original.deploymentGroups.find((candidate) => servesCalls(candidate) && candidate.clientDialectId === 'openai.chat-completions'
    && candidate.operations.every((slice) => slice.providerDialectId === 'anthropic.messages') && candidate.deploymentIds.length === 1
    && deployments.get(candidate.deploymentIds[0]!)?.slotResolverRefs === undefined);
  if (group === undefined) throw new Error('the shipped catalogue serves no single-member Chat Group over Messages');
  const model = deployments.get(group.deploymentIds[0]!)!.upstreamModelId;
  const data = 'synthetic-redacted-thinking-data';
  const buffered = { id: 'msg_fixture', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', stop_sequence: null,
    content: [{ type: 'redacted_thinking', data }, { type: 'text', text: 'answer' }], usage: { input_tokens: 10, output_tokens: 10 } };
  const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
  const streamed = [
    frame({ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }),
    frame({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data } }),
    frame({ type: 'content_block_stop', index: 0 }),
    frame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }),
    frame({ type: 'content_block_stop', index: 1 }),
    frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }),
    frame({ type: 'message_stop' }),
  ].join('');
  for (const stream of [false, true]) {
    const send = async (fidelity: 'strict' | 'best_effort') => {
      const provider = providerHarness({ anthropicMessagesResponse: buffered, anthropicStreamBody: streamed });
      const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity },
        body: JSON.stringify({ model: group.publicModelId, messages: [{ role: 'user', content: 'Hi' }], ...(stream ? { stream: true } : {}) }),
      });
      return { response, text: await response.clone().text() };
    };
    const lenient = await send('best_effort');
    assert.equal(lenient.response.status, 200, `${String(stream)}: ${lenient.text}`);
    assert.match(lenient.text, /answer/u);
    assert.doesNotMatch(lenient.text, new RegExp(data, 'u'));
    assert.ok(chatOutputReport(lenient.response, lenient.text, stream).degradations.some((entry) => entry.code === 'provider.degradation.anthropic.redacted_thinking_omitted'), `${String(stream)}: ${lenient.text}`);
    const strict = await send('strict');
    if (stream) assert.doesNotMatch(strict.text, /answer/u, strict.text);
    else assert.equal(strict.response.status, 422, strict.text);
  }
});

test('a shipped Messages route that refuses stop sequences never receives them, and the engine applies them for Chat and Messages clients in both modes', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const refusing = new Set(original.deployments.filter((deployment) => deployment.operations.some((operation) => operation.stopSequencesRefused === true))
    .map((deployment) => deployment.deploymentId));
  const groups = original.deploymentGroups.filter((candidate) => servesCalls(candidate) && candidate.deploymentIds.length === 1 && refusing.has(candidate.deploymentIds[0]!));
  const chat = groups.find((candidate) => candidate.clientDialectId === 'openai.chat-completions');
  const native = groups.find((candidate) => candidate.clientDialectId === 'anthropic.messages' && candidate.publicModelId === chat?.publicModelId);
  if (chat === undefined || native === undefined) throw new Error('the shipped catalogue serves no Chat and Messages Groups on a route that refuses stop sequences');
  const send = async (path: string, fidelity: 'strict' | 'best_effort', body: Record<string, unknown>) => {
    const provider = providerHarness({ anthropicMessagesResponse: {
      id: 'msg_refusing', type: 'message', role: 'assistant', model: 'upstream', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: 'one two END three' }], usage: { input_tokens: 3, output_tokens: 5 },
    } });
    const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }], ...body }),
    });
    return { response, text: await response.clone().text(), calls: provider.calls };
  };
  for (const fidelity of ['best_effort', 'strict'] as const) {
    const fromChat = await send('/v1/chat/completions', fidelity, { model: chat.publicModelId, stop: ['END'] });
    assert.equal(fromChat.response.status, 200, `${fidelity}: ${fromChat.text}`);
    const completion = JSON.parse(fromChat.text) as { choices: { message: { content: string }; finish_reason: string }[] };
    assert.equal(completion.choices[0]!.message.content, 'one two ', fidelity);
    assert.equal(completion.choices[0]!.finish_reason, 'stop', fidelity);
    assert.equal(fromChat.calls.length, 1, fidelity);
    assert.equal(fromChat.calls[0]!.body.stop_sequences, undefined, fidelity);
    assert.ok(!fidelityReport(fromChat.response).degradations.some((entry) => entry.path === '$.stop'), fromChat.text);
    // A native Messages request is sent as the client wrote it, less the stop sequences the engine applies.
    const fromMessages = await send('/v1/messages', fidelity, { model: native.publicModelId, max_tokens: 1024, stop_sequences: ['END'] });
    assert.equal(fromMessages.response.status, 200, `${fidelity}: ${fromMessages.text}`);
    const message = JSON.parse(fromMessages.text) as { content: { type: string; text?: string }[]; stop_reason: string; stop_sequence: string | null };
    assert.deepEqual(message.content, [{ type: 'text', text: 'one two ' }], fidelity);
    assert.deepEqual([message.stop_reason, message.stop_sequence], ['stop_sequence', 'END'], fidelity);
    assert.equal(fromMessages.calls.length, 1, fidelity);
    assert.equal(fromMessages.calls[0]!.body.stop_sequences, undefined, fidelity);
  }
});

test('a shipped reasoning member whose host ends only the answer at a stop sequence receives it, and one without that evidence never does', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const REASONING = new Set(['behavior.openai.chat-completions.reasoning.v1', 'behavior.anthropic.messages.adaptive-reasoning.v1', 'behavior.anthropic.messages.reasoning.v1']);
  // A Group with a member of the kind asked for on a host this harness answers for, pinned to that member's provider.
  const HARNESS_HOSTS = new Set(['anthropic-messages', 'deepseek-chat-completions', 'deepinfra-chat-completions']);
  const pick = (clientDialectId: string, providerDialectId: string, answerOnly: boolean) => {
    for (const group of original.deploymentGroups.filter((candidate) => servesCalls(candidate) && candidate.clientDialectId === clientDialectId)) {
      const deployment = original.deployments.find((candidate) => group.deploymentIds.includes(candidate.deploymentId) && HARNESS_HOSTS.has(candidate.providerApiId)
        && candidate.operations.every((operation) => operation.providerDialectId === providerDialectId && operation.stopSequencesRefused !== true
          && (operation.stopSequencesAnswerOnly === true) === answerOnly
          && operation.effectiveBehaviorBindings.some((binding) => REASONING.has(binding.behaviorContractId))));
      if (deployment !== undefined) return { model: group.publicModelId, provider: deployment.providerId };
    }
    throw new Error(`the shipped catalogue serves no ${clientDialectId} Group with a reasoning member that is ${answerOnly ? '' : 'not '}answer-only`);
  };
  const chatAnswerOnly = pick('openai.chat-completions', 'openai.chat-completions', true);
  const chatEmulated = pick('openai.chat-completions', 'openai.chat-completions', false);
  const messagesAnswerOnly = pick('anthropic.messages', 'anthropic.messages', true);
  const send = async (path: string, target: { readonly model: string; readonly provider: string }, body: Record<string, unknown>, text: string) => {
    const provider = providerHarness({
      openAiChatResponse: { id: 'chatcmpl-stop', object: 'chat.completion', created: 1, model: 'upstream',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } },
      anthropicMessagesResponse: { id: 'msg_stop', type: 'message', role: 'assistant', model: 'upstream', stop_reason: 'stop_sequence', stop_sequence: 'END',
        content: [{ type: 'text', text }], usage: { input_tokens: 3, output_tokens: 5 } },
    });
    const response = await createCompiledGatewayApp(depsWithCompiledInput(provider, original, shipped)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-provider': target.provider },
      body: JSON.stringify({ model: target.model, messages: [{ role: 'user', content: 'Hi' }], ...body }),
    });
    const reply = await response.text();
    assert.equal(response.status, 200, reply);
    assert.equal(provider.calls.length, 1, reply);
    return { reply: JSON.parse(reply) as Record<string, unknown>, sent: provider.calls[0]!.body };
  };
  // The host ends the answer at the stop itself, so it is sent on and the host's answer returned as it is.
  const native = await send('/v1/chat/completions', chatAnswerOnly, { stop: ['END'] }, 'one two ');
  assert.deepEqual(native.sent.stop, ['END'], chatAnswerOnly.model);
  assert.equal((native.reply as { choices: { message: { content: string } }[] }).choices[0]!.message.content, 'one two ');
  const messages = await send('/v1/messages', messagesAnswerOnly, { max_tokens: 1024, stop_sequences: ['END'] }, 'one two ');
  assert.deepEqual(messages.sent.stop_sequences, ['END'], messagesAnswerOnly.model);
  assert.deepEqual([messages.reply['stop_reason'], messages.reply['stop_sequence']], ['stop_sequence', 'END']);
  // Without that evidence the engine keeps the stop from the host and cuts the answer itself.
  const emulated = await send('/v1/chat/completions', chatEmulated, { stop: ['END'] }, 'one two END three');
  assert.equal(Object.hasOwn(emulated.sent, 'stop'), false, chatEmulated.model);
  const choice = (emulated.reply as { choices: { message: { content: string }; finish_reason: string }[] }).choices[0]!;
  assert.deepEqual([choice.message.content, choice.finish_reason], ['one two ', 'stop']);
});

test('a compiled manual-budget Anthropic model budgets each reviewed effort and keeps its exact manual route', async () => {
  const messages = [{ role: 'user', content: 'Hi' }];
  const send = async (path: string, body: Record<string, unknown>) => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC_LENIENT, messages, ...body }),
    });
    return { response, text: await response.clone().text(), calls: provider.calls, credentials: provider.credentialFactoryAcquisitions };
  };
  for (const [effort, budget] of [['low', 1024], ['medium', 4096], ['high', 16_384]] as const) {
    const chat = await send('/v1/chat/completions', { reasoning_effort: effort });
    assert.equal(chat.response.status, 200, `chat ${effort}: ${chat.text}`);
    assert.deepEqual(chat.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: budget }, `chat ${effort}`);
    assert.equal(chat.calls[0]?.body.output_config, undefined, `chat ${effort}`);
    assert.deepEqual(fidelityReport(chat.response).degradations, [
      { code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' },
    ], `chat ${effort}`);

    const native = await send('/v1/messages', { max_tokens: 32_000, output_config: { effort } });
    assert.equal(native.response.status, 200, `messages ${effort}: ${native.text}`);
    assert.deepEqual(native.calls[0]?.body, { model: memberUpstream(ANTHROPIC_LENIENT), messages, max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: budget } }, `messages ${effort}`);
    assert.deepEqual(fidelityReport(native.response).degradations, [{ code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' }], `messages ${effort}`);
  }
  // Adaptive thinking that names no effort takes Anthropic's default high tier.
  const adaptive = await send('/v1/messages', { max_tokens: 32_000, thinking: { type: 'adaptive' } });
  assert.equal(adaptive.response.status, 200, adaptive.text);
  assert.deepEqual(adaptive.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 16_384 });
  assert.deepEqual(fidelityReport(adaptive.response).degradations, [{ code: ADAPTIVE_MANUAL_BUDGET, path: '$.reasoning.mode' }]);
  for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
    const capped = await send(path, { max_tokens: 4096, thinking: { type: 'adaptive' } });
    assert.equal(capped.response.status, 200, capped.text);
    assert.deepEqual(capped.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 1024 });
    const report = fidelityDecisionSchema.parse(JSON.parse(capped.response.headers.get('x-tokedex-fidelity-v1')!));
    assert.deepEqual(report.degradations[0]?.reasoning, {
      requested: { mode: 'adaptive' }, effective: { mode: 'manual', budgetTokens: 1024 },
    });
  }
  // The caller's own manual budget is exact: sent as is, with nothing to report.
  const manual = { max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 2048 } };
  const exact = await send('/v1/messages', manual);
  assert.equal(exact.response.status, 200, exact.text);
  assert.deepEqual(exact.calls[0]?.body, { model: memberUpstream(ANTHROPIC_LENIENT), messages, ...manual });
  assert.deepEqual(fidelityReport(exact.response).degradations, []);
  // The disabled switch is independent of the manual budget tiers.
  for (const [path, body] of [
    ['/v1/chat/completions', { reasoning_effort: 'none' }],
    ['/v1/messages', { max_tokens: 32_000, thinking: { type: 'disabled' } }],
  ] as const) {
    const off = await send(path, body);
    assert.equal(off.response.status, 200, off.text);
    assert.deepEqual(off.calls[0]?.body.thinking, { type: 'disabled' });
    assert.equal(off.calls[0]?.body.output_config, undefined);
    assert.deepEqual(fidelityReport(off.response).degradations, []);
  }
  for (const effort of ['minimal', 'xhigh'] as const) {
    const refused = await send('/v1/chat/completions', { reasoning_effort: effort });
    assert.equal(refused.response.status, 422, `chat ${effort}: ${refused.text}`);
    assert.equal(refused.calls.length, 0, `chat ${effort}`);
    assert.equal(refused.credentials(), 0, `chat ${effort}`);
  }
  for (const body of [{ output_config: { effort: 'max' } }]) {
    const refused = await send('/v1/messages', { max_tokens: 32_000, ...body });
    assert.equal(refused.response.status, 422, `${JSON.stringify(body)}: ${refused.text}`);
    assert.equal(refused.calls.length, 0, JSON.stringify(body));
    assert.equal(refused.credentials(), 0, JSON.stringify(body));
  }
});


test('compiled Chat rejects cross-dialect reasoning and retained assistant replay before credential or provider access', async () => {
  const cases = [
    { name: 'reasoning control outside the effort domain', status: 422, body: { reasoning_effort: 'minimal' } },
    { name: 'assistant reasoning replay', status: 422, body: { messages: [{ role: 'assistant', content: 'thinking', reasoning_content: 'private', signature: 'signed-state' }, { role: 'user', content: 'continue' }] } },
    { name: 'assistant text-part signature replay', status: 422, body: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'thinking', signature: 'signed-state' }] }, { role: 'user', content: 'continue' }] } },
    { name: 'assistant text-part reasoning replay', status: 422, body: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'thinking', reasoning_content: 'private' }] }, { role: 'user', content: 'continue' }] } },
    { name: 'assistant tool signature replay', status: 422, body: { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', extra_content: { google: { thought_signature: 'state' } }, function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'call_1', content: 'result' }] } },
    { name: 'unknown nested assistant tool state', status: 422, body: { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}', signed_state: 'unrepresentable' } }] }, { role: 'tool', tool_call_id: 'call_1', content: 'result' }] } },
  ] as const;
  for (const stream of [false, true]) for (const entry of cases) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, stream, messages: [{ role: 'user', content: 'Hi' }], ...entry.body }),
    });
    assert.equal(response.status, entry.status, `${entry.name}, stream=${stream}: ${await response.clone().text()}`);
    assert.equal(provider.credentialFactoryAcquisitions(), 0, `${entry.name}, stream=${stream}`);
    assert.equal(provider.secretReads(), 0, `${entry.name}, stream=${stream}`);
    assert.equal(provider.calls.length, 0, `${entry.name}, stream=${stream}`);
  }
});



test('compiled Chat rejects unreviewed state added to a returned tool call before its second provider access', async () => {
  const provider = providerHarness({ anthropicMessagesResponses: [
    { id: 'msg_tool', type: 'message', role: 'assistant', model: ANTHROPIC, content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { query: 'Hi' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
  ] });
  const app = createCompiledGatewayApp(deps(provider)).app;
  const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } };
  const first = await app.request('/v1/chat/completions', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, tools: [tool], messages: [{ role: 'user', content: 'Hi' }] }) });
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json() as { choices: { message: { tool_calls: { extra_content?: unknown }[] } }[] };
  firstBody.choices[0]!.message.tool_calls[0]!.extra_content = { signed_state: 'unreviewed' };
  const second = await app.request('/v1/chat/completions', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, tools: [tool], messages: [{ role: 'user', content: 'Hi' }, firstBody.choices[0]!.message, { role: 'tool', tool_call_id: 'toolu_1', content: 'result' }] }) });
  assert.equal(second.status, 422);
  assert.equal(provider.credentialFactoryAcquisitions(), 1);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});


test('compiled Messages classifies unsupported cross-dialect input before credential or provider access', async () => {
  const cases: readonly Readonly<{ name: string; status: number; body: Readonly<Record<string, unknown>>; headers?: Readonly<Record<string, string>> }>[] = [
    { name: 'unknown field', status: 400, body: { unknown_field: 'sentinel' } },
    // It decodes into a canonical field on every route, so the loss is
    // classified by fidelity admission rather than hidden as a parse failure.
    { name: 'named thinking budget', status: 422, body: { thinking: { type: 'enabled', budget_tokens: 1024 } }, headers: { 'x-tokedex-fidelity-policy': 'strict' } },
  ];
  for (const stream of [false, true]) for (const entry of cases) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
      method: 'POST',
      headers: { ...masterHeaders, ...entry.headers },
      body: JSON.stringify({ model: OPENAI, max_tokens: 32, stream, messages: [{ role: 'user', content: 'Hi' }], ...entry.body }),
    });
    assert.equal(response.status, entry.status, `${entry.name}, stream=${stream}: ${await response.clone().text()}`);
    assert.equal(provider.credentialFactoryAcquisitions(), 0, `${entry.name}, stream=${stream}`);
    assert.equal(provider.secretReads(), 0, `${entry.name}, stream=${stream}`);
    assert.equal(provider.calls.length, 0, `${entry.name}, stream=${stream}`);
  }
  // A cache breakpoint and a clear-thinking edit are reviewed drops on this
  // Group, not rejections, on both transports, and the metadata label rides
  // the Responses request natively; only the buffered transport can still
  // carry a report header.
  for (const stream of [false, true]) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({
        model: OPENAI, max_tokens: 32, stream, messages: [{ role: 'user', content: 'Hi' }],
        system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }],
        metadata: { user_id: 'x' },
        context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
      }),
    });
    assert.equal(response.status, 200, `cache control, stream=${stream}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 1, `cache control, stream=${stream}`);
  }
});

test('compiled gateway passes a provider rate limit\'s Retry-After through in whole seconds', async () => {
  for (const [upstream, expected, stream] of [['7', '7', false], ['7', '7', true], ['0.2', '1', false], [undefined, null, false], ['90000', null, false]] as const) {
    const provider = providerHarness();
    const limited: ProviderHarness = {
      ...provider,
      fetch: async () => new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), {
        status: 429, headers: { 'content-type': 'application/json', ...(upstream === undefined ? {} : { 'retry-after': upstream }) },
      }),
    };
    const response = await createCompiledGatewayApp(deps(limited)).app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, max_tokens: 32, stream, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(response.status, 429, `${upstream}, stream=${stream}`);
    assert.equal(response.headers.get('retry-after'), expected, `${upstream}, stream=${stream}`);
  }
});

test('compiled Messages forwards eager_input_streaming to an Anthropic model and refuses it for another', async () => {
  const body = (model: string) => JSON.stringify({
    model, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'Write', input_schema: { type: 'object' }, eager_input_streaming: true }],
  });
  const native = providerHarness();
  const served = await createCompiledGatewayApp(deps(native)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: body(ANTHROPIC) });
  assert.equal(served.status, 200, await served.clone().text());
  assert.deepEqual((native.calls[0]?.body.tools as readonly Record<string, unknown>[] | undefined)?.map((tool) => tool['eager_input_streaming']), [true]);

  const crossed = providerHarness();
  const refused = await createCompiledGatewayApp(deps(crossed)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: body(OPENAI) });
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /\$\.tools\[0\]\.eager_input_streaming/);
  assert.equal(crossed.calls.length, 0);
});

test('compiled Messages forwards defer_loading to an Anthropic model, and loads every tool for another at best effort with the drop reported', async () => {
  // Claude Code declares tools it would load on demand with defer_loading.
  const body = (model: string) => JSON.stringify({
    model, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'Read', input_schema: { type: 'object' } }, { name: 'Placeholder', input_schema: { type: 'object' }, defer_loading: true }],
  });
  const native = providerHarness();
  const served = await createCompiledGatewayApp(deps(native)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: body(ANTHROPIC) });
  assert.equal(served.status, 200, await served.clone().text());
  assert.deepEqual((native.calls[0]?.body.tools as readonly Record<string, unknown>[] | undefined)?.map((tool) => tool['defer_loading']), [undefined, true]);

  const crossed = providerHarness();
  const dropped = await createCompiledGatewayApp(deps(crossed)).app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' }, body: body(OPENAI),
  });
  assert.equal(dropped.status, 200, await dropped.clone().text());
  assert.equal(crossed.calls.length, 1);
  assert.match(JSON.stringify(crossed.calls[0]?.body.tools), /"Placeholder"/u, 'the deferred tool is sent with the request');
  const report = JSON.parse(dropped.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations: { code: string }[] };
  assert.ok(report.degradations.some((degradation) => degradation.code.endsWith('.tool_deferral_omitted')), JSON.stringify(report));

  const strict = await createCompiledGatewayApp(deps(crossed)).app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: body(OPENAI),
  });
  assert.equal(strict.status, 422);
  assert.equal(crossed.calls.length, 1, 'strict refuses before dispatch');
});

test('compiled Messages serves a tool result for a call another Group gave a custody handle', async () => {
  // A client that switches model while Gemini's call is pending sends the
  // handle custody gave that call. A Group that never held its state reads
  // it as an ordinary call id.
  const handle = 'tokedex_public_tool_00000000-0000-4000-8000-000000000000_0';
  const body = (model: string) => JSON.stringify({
    model, max_tokens: 32,
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Look it up.' },
      { role: 'assistant', content: [{ type: 'tool_use', id: handle, name: 'lookup', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: handle, content: 'found' }] },
    ],
  });
  for (const model of [ANTHROPIC, OPENAI]) {
    const native = providerHarness();
    const served = await createCompiledGatewayApp(deps(native)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: body(model) });
    assert.equal(served.status, 200, `${model}: ${await served.clone().text()}`);
    assert.match(JSON.stringify(native.calls[0]?.body), new RegExp(handle));
  }
});

test('compiled gateway serves the model swaps Claude Code and Codex sent mid tool call, or refuses them naming the state it cannot take', async () => {
  // The request sequences Claude Code and Codex sent when the user changed
  // model between a tool call and the next turn, in each direction that once
  // failed, with invented ids and placeholder text. Model A's turns run here
  // first, so the ids, custody handles and signed state B receives are the
  // ones this gateway issued. The default reports reviewed omissions while
  // strict rejects them before any incompatible dispatch.
  type Item = Record<string, unknown>;
  // Shaped like the models swapped live: Claude takes a per-turn effort on
  // Messages and best effort over Responses; OpenAI is Responses-native.
  const HAIKU = 'fixture/fixture-anthropic-adaptive-only', LUNA = OPENAI_STRICT;
  const scripted: unknown[] = [];
  const sent: Item[] = [];
  const base = providerHarness();
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Item;
      sent.push(body);
      // B's turns stream, as both clients sent them; A's are scripted.
      return body.stream === true || scripted.length === 0 ? base.fetch(input, init) : Response.json(scripted.shift());
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  // The Codex session requests cached search on every turn. Give its
  // Messages destination the reviewed cached-to-live translation.
  const search = searchTranslationAuthority(false, HAIKU);
  const input = depsWithCompiledInput(provider, search.input, search.on);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await app.request(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json', ...headers },
    });
    return { status: response.status, text: await response.text(), report: response.headers.get('x-tokedex-fidelity-v1') ?? '' };
  };
  const usage = { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 };
  const geminiCall = (name: string, args: Item) => ({
    responseId: 'fixture-gemini-tool', modelVersion: GOOGLE, usageMetadata: usage,
    candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [
      { functionCall: { id: 'fixture-gemini-call', name, args }, thoughtSignature: 'fixture-gemini-signature' },
    ] } }],
  });

  // Claude Code: A is Gemini, whose call custody holds behind a public handle.
  const claudeTools = ['Agent', 'Bash', 'Edit', 'Read', 'Write'].map((name) => ({ name, description: `${name} (placeholder)`, input_schema: { type: 'object', properties: {} } }));
  const claudeTurn = (model: string, stream: boolean, messages: unknown[]) => ({
    model, max_tokens: 32_000, stream, metadata: { user_id: 'fixture-user' },
    thinking: { type: 'adaptive', display: 'updates' }, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }, output_config: { effort: 'high' },
    system: [{ type: 'text', text: 'Placeholder preamble.' }, { type: 'text', text: 'Placeholder identity.', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Placeholder system prompt.', cache_control: { type: 'ephemeral' } }],
    tools: claudeTools, messages,
  });
  const prompt = { role: 'user', content: [{ type: 'text', text: 'Placeholder reminder.' }, { type: 'text', text: 'Run pwd with Bash.' }] };
  const context = { role: 'system', content: [{ type: 'text', text: 'Placeholder session context.', cache_control: { type: 'ephemeral' } }] };
  const betas = ['claude-code-20250219', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27', 'mid-conversation-tool-changes-2026-07-01',
    'thinking-token-count-2026-05-13', 'effort-2025-11-24', 'thinking-display-updates-2026-08-18'];
  const claudeHeaders = (perTurn: boolean) => ({ 'anthropic-version': '2023-06-01', 'anthropic-beta': [...betas, ...(perTurn ? ['per-turn-control-2026-07-01'] : [])].join(',') });
  for (const model of [HAIKU, LUNA]) {
    scripted.push(geminiCall('Bash', { command: 'pwd', description: 'Print the working directory' }));
    const first = await post('/v1/messages', claudeTurn(GOOGLE, false, [prompt, context]), claudeHeaders(false));
    assert.equal(first.status, 200, first.text);
    const call = (JSON.parse(first.text) as { content: Item[] }).content.find((block) => block.type === 'tool_use')!;
    assert.match(String(call.id), /^tokedex_public_tool_/u);
    // Toward Claude, Claude Code also lowered the effort for this turn.
    const perTurn = model === HAIKU;
    const swapped = await post('/v1/messages', claudeTurn(model, true, [
      prompt, { role: 'system', content: 'Placeholder agent and skill listing.', ...(perTurn ? { output_config: { effort: 'medium' } } : {}) },
      { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '/fixture/workdir', is_error: false }, { type: 'text', text: 'Placeholder reminder.' }] },
      context,
    ]), claudeHeaders(perTurn));
    assert.equal(swapped.status, 200, `Claude Code, Gemini to ${model}: ${swapped.text}`);
    assert.ok(JSON.stringify(sent.at(-1)).includes(String(call.id)), 'B reads the handle as the call id');
  }

  // Codex: each exec runs the tool and answers, and the next resumes the
  // session on B with every item echoed.
  const codexTools = [
    { type: 'function', name: 'exec_command', description: 'Runs a command (placeholder).', strict: false,
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'], additionalProperties: false } },
    { type: 'namespace', name: 'multi_agent_v1', description: 'Placeholder agent tools.',
      tools: [{ type: 'function', name: 'send_input', description: 'Placeholder.', strict: false, parameters: { type: 'object', properties: {} } }] },
    { type: 'web_search', external_web_access: false },
  ];
  const codexTurn = (model: string, stream: boolean, input: unknown[]) => ({
    model, instructions: 'Placeholder agent instructions.', tools: codexTools, tool_choice: 'auto', parallel_tool_calls: true,
    reasoning: { effort: 'high', summary: 'auto' }, store: false, stream, include: ['reasoning.encrypted_content'],
    prompt_cache_key: '00000000-0000-4000-8000-0000000000c0',
    client_metadata: { session_id: '00000000-0000-4000-8000-0000000000c1', turn_id: '00000000-0000-4000-8000-0000000000c2' }, input,
  });
  const codexMessage = (n: number, role: string, text: string) => ({
    type: 'message', id: `msg_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, role, content: [{ type: 'input_text', text }],
  });
  const opening = [codexMessage(1, 'developer', 'Placeholder permissions.'), codexMessage(2, 'user', 'Placeholder environment context.'), codexMessage(3, 'user', 'Run pwd with exec_command.')];
  const closing = [codexMessage(5, 'developer', 'Placeholder model switch notice.'), codexMessage(6, 'user', 'Say done.')];
  // The keys of an output item Codex keeps when it echoes it.
  const echo = (item: Item): Item => item.type === 'reasoning'
    ? { type: 'reasoning', id: item.id, summary: item.summary, content: null, encrypted_content: item.encrypted_content }
    : item.type === 'function_call' ? { type: 'function_call', id: item.id, name: item.name, arguments: item.arguments, call_id: item.call_id }
      : { type: 'message', id: item.id, role: 'assistant', content: (item.content as Item[]).map((part) => ({ type: 'output_text', text: part.text })), ...(item.phase ? { phase: item.phase } : {}) };
  const outputOf = (text: string) => (JSON.parse(text) as { output: Item[] }).output;
  const nativeTurn = {
    anthropic: (content: unknown[]) => ({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content,
      stop_reason: content.some((block) => (block as Item).type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
    openai: (output: unknown[]) => ({ ...OPENAI_RESPONSES_RESPONSE, id: 'resp_fixture', output }),
  };
  const openAiId = (prefix: string, n: number) => `${prefix}_${'0a'.repeat(24)}${String(n).padStart(2, '0')}`;
  const dropped = (report: string) => (JSON.parse(report) as { degradations: { code: string }[] }).degradations.map((loss) => loss.code);
  const assertSearch = (model: string, report: string) => {
    const tools = sent.at(-1)!.tools as Item[];
    if (model === HAIKU) {
      assert.ok(tools.some((tool) => tool.type === 'web_search_20250305' && tool.name === 'web_search'));
      assert.match(report, /cached_search_as_live_search/u);
    } else {
      assert.deepEqual(tools.find((tool) => tool.type === 'web_search'), { type: 'web_search', external_web_access: false });
      assert.doesNotMatch(report, /cached_search_as_live_search/u);
    }
  };
  const beforeStrict = sent.length;
  const strict = await post('/v1/responses', codexTurn(HAIKU, false, opening), { 'x-tokedex-fidelity-policy': 'strict' });
  assert.equal(strict.status, 422, strict.text);
  assert.equal((JSON.parse(strict.text) as { error: { message: string } }).error.message, SEARCH_REFUSAL);
  assert.equal(sent.length, beforeStrict);
  const codexCells = [
    // OpenAI takes only the item ids it issued.
    { a: HAIKU, b: LUNA, refused: undefined, turns: [
      nativeTurn.anthropic([{ type: 'tool_use', id: 'toolu_fixture000000000001', name: 'exec_command', input: { cmd: 'pwd' } }]),
      nativeTurn.anthropic([{ type: 'text', text: 'The directory is /fixture/workdir.' }]),
    ] },
    // Claude cannot read OpenAI's encrypted reasoning. Strict refuses to drop it.
    { a: LUNA, b: HAIKU, refused: /encrypted reasoning from another model/u, turns: [
      nativeTurn.openai([
        { type: 'reasoning', id: openAiId('rs', 1), summary: [], encrypted_content: 'fixture-openai-encrypted-reasoning' },
        { type: 'message', id: openAiId('msg', 2), role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Running pwd.', annotations: [] }] },
        { type: 'function_call', id: openAiId('fc', 3), call_id: 'call_fixtureLunaCall00001', name: 'exec_command', arguments: '{"cmd":"pwd"}', status: 'completed' },
      ]),
      nativeTurn.openai([{ type: 'message', id: openAiId('msg', 4), role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }]),
    ] },
  ];
  for (const { a, b, refused, turns } of codexCells) {
    scripted.push(...turns);
    const call = await post('/v1/responses', codexTurn(a, false, opening));
    assert.equal(call.status, 200, call.text);
    assertSearch(a, call.report);
    const called = outputOf(call.text).map(echo);
    const result = { type: 'function_call_output', id: 'fco_00000000-0000-4000-8000-000000000004', call_id: called.find((item) => item.type === 'function_call')!.call_id, output: '/fixture/workdir' };
    const answer = await post('/v1/responses', codexTurn(a, false, [...opening, ...called, result]));
    assert.equal(answer.status, 200, answer.text);
    assertSearch(a, answer.report);
    const answered = outputOf(answer.text).map(echo);
    const history = [...opening, ...called, result, ...answered, ...closing];
    const beforeSwap = sent.length;
    // Search, summary and tool namespaces independently require translation.
    // Isolate the signed-history refusal before replaying the full default request.
    const turn = codexTurn(b, true, history);
    const swapped = refused
      ? await post('/v1/responses', { ...turn, reasoning: { effort: 'high' }, tools: [codexTools[0]] }, { 'x-tokedex-fidelity-policy': 'strict' })
      : await post('/v1/responses', turn);
    const label = `Codex, ${a} to ${b}`;
    if (refused === undefined) {
      assert.equal(swapped.status, 200, `${label}: ${swapped.text}`);
      assertSearch(b, swapped.report);
      const upstream = JSON.stringify(sent.at(-1));
      for (const item of [...called, ...answered]) assert.ok(!upstream.includes(String(item.id)), `${label}: A's item id ${String(item.id)} reaches B`);
      continue;
    }
    assert.equal(swapped.status, 422, `${label}: ${swapped.text}`);
    assert.match(swapped.text, refused, label);
    assert.equal(sent.length, beforeSwap);
    const permitted = await post('/v1/responses', turn);
    assert.equal(permitted.status, 200, `${label} at best_effort: ${permitted.text}`);
    assertSearch(b, permitted.report);
    assert.ok(dropped(permitted.report).includes('provider.degradation.anthropic.foreign_reasoning_state_dropped'), permitted.report);
    assert.ok(!JSON.stringify(sent.at(-1)).includes('fixture-openai-encrypted-reasoning'), `${label}: the encrypted reasoning reaches B`);
  }

  // A Responses client that echoes Gemini's call as served, signature and all.
  const ask = { role: 'user', content: 'Run pwd with exec_command.' };
  const rawTurn = (model: string, input: unknown[]) => ({
    model, input, tools: [codexTools[0]], store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'high', summary: 'auto' }, max_output_tokens: 1024,
  });
  for (const model of [HAIKU, LUNA]) {
    scripted.push(geminiCall('exec_command', { cmd: 'pwd' }));
    const first = await post('/v1/responses', rawTurn(GOOGLE, [ask]));
    assert.equal(first.status, 200, first.text);
    const call = outputOf(first.text).find((item) => item.type === 'function_call')!;
    assert.ok(JSON.stringify(call.extra_content).includes('fixture-gemini-signature'), JSON.stringify(call));
    const history = [ask, call, { type: 'function_call_output', call_id: call.call_id, output: '/fixture/workdir' }];
    const swapped = await post('/v1/responses', { ...rawTurn(model, history), reasoning: { effort: 'high' } }, { 'x-tokedex-fidelity-policy': 'strict' });
    const permitted = await post('/v1/responses', rawTurn(model, history));
    assert.equal(swapped.status, 422, `Gemini to ${model}: ${swapped.text}`);
    assert.match(swapped.text, /signed tool-call state this model cannot take/u);
    assert.equal(permitted.status, 200, `Gemini to ${model} at best_effort: ${permitted.text}`);
    const family = model === LUNA ? 'openai' : 'anthropic';
    assert.ok(dropped(permitted.report).includes(`provider.degradation.${family}.foreign_reasoning_state_dropped`), permitted.report);
    assert.ok(!JSON.stringify(sent.at(-1)).includes('fixture-gemini-signature'), 'the signature reaches B');
  }
});

test('compiled Messages keeps an unexpected trusted projection failure closed as an internal error', async () => {
  const provider = providerHarness();
  const input = deps(provider);
  const installed = input.compiled.composition.projections;
  (input.compiled.composition as { projections: typeof installed }).projections = {
    projectionRegistryContentDigest: installed.projectionRegistryContentDigest,
    get(implementationId, implementationVersion) {
      const projection = installed.get(implementationId, implementationVersion);
      if (projection === undefined) return undefined;
      return {
        ...projection,
        prepareCanonicalRequest() { throw new Error('projection programming sentinel'); },
      };
    },
  };
  const response = await createCompiledGatewayApp(input).app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /projection programming sentinel/u);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});

test('compiled Messages replays a client tool result only after its own OpenAI Chat tool call', async () => {
  const provider = providerHarness({ openAiChatResponses: [{
    id: 'chatcmpl_tool', object: 'chat.completion', created: 1, model: 'provider-private-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"query":"Hi"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }] });
  const app = createCompiledGatewayApp(deps(provider)).app;
  const tool = { name: 'lookup', description: 'lookup a value', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };
  const first = await app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_CHAT_ONLY, max_tokens: 32, tools: [tool], messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(first.status, 200, await first.clone().text());
  const firstWire = await first.json() as { readonly content: unknown };
  assert.deepEqual(firstWire.content, [{ type: 'tool_use', id: 'call_lookup', name: 'lookup', input: { query: 'Hi' } }]);
  const second = await app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI_CHAT_ONLY, max_tokens: 32, tools: [tool],
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: firstWire.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_lookup', content: 'found it' }] },
      ],
    }),
  });
  assert.equal(second.status, 200, await second.clone().text());
  assert.equal(provider.calls.length, 2, 'each ordinary Messages HTTP request makes one recorded native request');
  assert.equal(provider.calls[0]?.url, 'https://api.openai.com/v1/chat/completions');
  assert.deepEqual(provider.calls[0]?.body, {
    model: memberUpstream(OPENAI_CHAT_ONLY), max_completion_tokens: 32,
    tools: [{ type: 'function', function: { name: 'lookup', description: 'lookup a value', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }],
    messages: [{ role: 'user', content: 'Hi' }], stream: false,
  });
  assert.deepEqual(provider.calls[1]?.body.messages, [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"query":"Hi"}' } }] },
    { role: 'tool', tool_call_id: 'call_lookup', content: 'found it' },
  ]);
});

test('compiled Messages serves caller-owned plain cross-dialect tool history without a lease pin', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const response = await app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI, max_tokens: 32,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'invented_call', name: 'lookup', input: { query: 'Hi' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'invented_call', content: 'found it' }] },
      ],
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0]?.body.input, [
    { type: 'message', role: 'user', content: 'Hi' },
    { type: 'function_call', call_id: 'invented_call', name: 'lookup', arguments: '{"query":"Hi"}' },
    { type: 'function_call_output', call_id: 'invented_call', output: 'found it' },
  ]);
});



test('compiled native Anthropic cancellation after public commitment aborts its one upstream attempt', async () => {
  const base = providerHarness();
  const encoder = new TextEncoder();
  let attempts = 0;
  let aborted = false;
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as { stream?: unknown };
      if (url !== 'https://api.anthropic.com/v1/messages' || body.stream !== true) return base.fetch(input, init);
      attempts += 1;
      const signal = init?.signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            'event: message_start',
            'data: {"type":"message_start","message":{"id":"msg_cancel","type":"message","role":"assistant","model":"' + ANTHROPIC_LENIENT + '","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}', '',
            'event: content_block_start',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}', '',
            'event: content_block_delta',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"committed"}}', '',
          ].join('\n')));
          signal?.addEventListener('abort', () => {
            aborted = true;
            controller.error(signal.reason ?? new DOMException('cancelled', 'AbortError'));
          }, { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  };
  const built = createCompiledGatewayApp(deps(provider));
  const response = await built.app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Stop after commitment.' }] }),
  });
  assert.equal(response.status, 200);
  const reader = response.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  assert.equal(first.done, false, 'the native public stream committed a frame before cancellation');
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(aborted, true, 'client cancellation aborts the native upstream transport after commitment');
  assert.equal(attempts, 1, 'a cancelled committed native stream cannot fall through to another provider attempt');
});

test('compiled gateway emits a sanitized native Anthropic error after a committed upstream stream failure', async () => {
  const provider = providerHarness({ anthropicStreamBody: anthropicContractFixtures.streaming!.midStreamErrorSseBody });
  const records: RequestLogEntry[] = [];
  const response = await createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) }).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Hi' }] }) });
  const body = await response.text();
  assert.match(body, /event: message_start/);
  assert.match(body, /event: error/);
  assert.doesNotMatch(body, /Overloaded/);
  assert.doesNotMatch(body, /event: message_stop/);
  assert.equal(response.status, 200, 'the committed HTTP transport status cannot be rewritten');
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, 200);
  assert.deepEqual(records[0]?.error, {
    kind: 'CompiledGateway', subkind: '503', code: 'provider_unavailable', message: 'upstream unavailable',
  });
  assert.doesNotMatch(JSON.stringify(records[0]), /Overloaded/);
});

test('compiled gateway serves a buffered native Responses result with its exact public model', async () => {
  const provider = providerHarness();
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'First' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'Second' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Third' }] },
  ];
  const response = await postOverLocalhost(provider, '/v1/responses', { model: OPENAI_STRICT, input });
  assert.equal(response.status, 200);
  const responseBody = await response.json() as {
    model: string; status: string; output: Array<{ content: Array<{ text: string }> }>; usage: { total_tokens: number };
  };
  assert.equal(responseBody.model, OPENAI_STRICT);
  assert.equal(responseBody.status, 'completed');
  assert.equal(responseBody.output[0]?.content[0]?.text, 'hello');
  assert.equal(responseBody.usage.total_tokens, 5);
  assert.equal(provider.credentialFactoryAcquisitions(), 1);
  assert.equal(provider.secretReads(), 1);
  assert.deepEqual(provider.events, ['credentialFactory', 'secretRead', 'fakeFetch']);
  assert.equal(provider.calls.length, 1);
  const call = provider.calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://api.openai.com/v1/responses');
  assert.equal(call.headers.get('authorization'), 'Bearer test-key');
  assert.deepEqual(call.body, {
    model: memberUpstream(OPENAI_STRICT),
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Second', annotations: [] }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Third' }] },
    ],
    stream: false,
  });
});

for (const dialect of ['messages', 'responses'] as const) for (const retentionMs of [undefined, 8 * 60_000]) for (const storageRetentionMs of [undefined, 3 * 60_000]) for (const delayMs of [storageRetentionMs === undefined ? 6 * 60_000 : 2 * 60_000, Math.min(retentionMs ?? 24 * 60 * 60_000, storageRetentionMs ?? Infinity) + 1]) {
  test(`compiled native ${dialect} tool leases follow ${retentionMs ?? "default"} gateway retention and ${storageRetentionMs ?? "default"} storage ceiling after ${delayMs}ms`, async () => {
    let now = 1_800_000_000_000;
    const provider = providerHarness({
      anthropicMessagesResponse: {
        id: 'msg_tool', type: 'message', role: 'assistant', model: ANTHROPIC,
        content: [{ type: 'tool_use', id: 'call_weather', name: 'weather', input: { city: 'Tokyo' } }],
        stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 1 },
      },
      openAiResponsesResponse: {
        id: 'resp_tool', object: 'response', created_at: 1, model: OPENAI_STRICT, status: 'completed',
        output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_weather', name: 'weather', arguments: '{"city":"Tokyo"}', status: 'completed' }],
        usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
      },
    });
    const base = deps(provider);
    const backing = createInMemoryContinuationLeaseStore({ now: () => now });
    const expires: number[] = [];
    const leases: Parameters<ContinuationLeaseStore['put']>[0][] = [];
    const logs: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({
      ...base, logger: (entry) => logs.push(entry), now: () => now, ...(retentionMs === undefined ? {} : { continuationTtlMs: retentionMs }),
      compiled: { ...base.compiled, ports: { ...base.compiled.ports, now: () => now,
        ...(storageRetentionMs === undefined ? {} : { continuationStorageTtlMs: storageRetentionMs }),
        continuationStore: {
          resolve: (...args) => backing.resolve(...args), consume: (...args) => backing.consume(...args),
          put: async (lease) => { expires.push(lease.expiresAt); leases.push(structuredClone(lease)); await backing.put(lease); },
        },
      } },
    });
    const model = dialect === 'messages' ? ANTHROPIC : OPENAI_STRICT;
    const initial = dialect === 'messages'
      ? { model, max_tokens: 128, messages: [{ role: 'user', content: 'Weather in Tokyo?' }], tools: [{ name: 'weather', input_schema: { type: 'object' } }] }
      : { model, store: false, input: 'Weather in Tokyo?', tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' } }] };
    const post = (body: unknown) => app.request(`/v1/${dialect}`, { method: 'POST', headers: masterHeaders, body: JSON.stringify(body) });
    const first = await post(initial);
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = await first.json() as { content: unknown[]; output: unknown[] };
    assert.equal(expires.length, 1, 'the tool call must issue a native continuation lease');
    const followUp = dialect === 'messages'
      ? { ...initial, messages: [
        { role: 'user', content: 'Weather in Tokyo?' }, { role: 'assistant', content: firstBody.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_weather', content: '22C' }] },
      ] }
      : { ...initial, input: [
        { role: 'user', content: 'Weather in Tokyo?' }, ...firstBody.output,
        { type: 'function_call_output', call_id: 'call_weather', output: '22C' },
      ] };
    now += delayMs;
    const held = leases[0]!;
    const expired = delayMs > Math.min(retentionMs ?? 24 * 60 * 60_000, storageRetentionMs ?? Infinity);
    assert.equal((await backing.resolve({ ownerKey: held.ownerKey, publicModelGroup: held.publicModelGroup, keys: held.keys })).length, expired ? 0 : 1);
    const response = await post(followUp);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.equal(provider.calls.length, 2);
    assert.match(JSON.stringify(provider.calls[1]!.body), /22C/u);
    assert.equal(logs.length, 2);
    assert.deepEqual(logs[1]?.tags, expired ? ['continuation.unleased_served'] : undefined,
      'expiry changes affinity to an explicit unpinned lookup without changing plain caller history');
    assert.equal(expires[0], 1_800_000_000_000 + Math.min(retentionMs ?? 24 * 60 * 60_000, storageRetentionMs ?? Infinity));
  });
}

// These exact ordinary Groups are the same-model native continuation subjects
// of the sanitized Alpha probes of 2026-11-18, not synthetic capability fixtures.
describe('reviewed ordinary Responses Groups admit echoed native encrypted reasoning', () => {
  const shipped = productionGatewayTestAuthority();
  for (const groupId of ['openai-gpt-6-1-terra-responses', 'openai-gpt-6-sol-responses']) {
    test(groupId, async () => {
      const group = shipped.input.deploymentGroups.find((candidate) => candidate.groupId === groupId);
      assert.ok(group, `the reviewed ordinary Group ${groupId} exists`);
      const deployment = shipped.input.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0]);
      assert.ok(deployment);
      const reasoning = { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'synthetic-native-encrypted-reasoning' };
      const provider = providerHarness({ openAiResponsesResponse: {
        id: 'resp_native', object: 'response', created_at: 1, model: deployment.upstreamModelId, status: 'completed',
        output: [reasoning], usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
      } });
      await withBlockedAmbientFetch(async () => {
        const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, shipped.input, shipped));
        const post = (input: unknown) => app.request('/v1/responses', {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify({ model: group.publicModelId, store: false, include: ['reasoning.encrypted_content'], input }),
        });
        const first = await post('Think about the next step.');
        assert.equal(first.status, 200, await first.clone().text());
        const firstBody = await first.json() as { output: Record<string, unknown>[] };
        const echoed = firstBody.output.find((item) => item.type === 'reasoning');
        assert.deepEqual(echoed, { ...reasoning, content: [] }, 'turn one exposes the native encrypted reasoning');
        const second = await post([echoed, { role: 'user', content: 'Continue.' }]);
        assert.equal(second.status, 200, await second.clone().text());
        await second.text();
        assert.equal(provider.calls.length, 2);
        assert.equal(provider.calls[1]?.url, 'https://api.openai.com/v1/responses');
        assert.equal(provider.calls[1]?.body.model, deployment.upstreamModelId);
        assert.equal(provider.calls[1]?.body.store, false);
        assert.deepEqual((provider.calls[1]?.body.input as unknown[])[0], reasoning,
          'normal compiled admission forwards the echoed item without dropping or rewriting state');
      });
    });
  }
});

test('compiled native Responses preserves encrypted reasoning and function continuation while forwarding store:false', async () => {
  const provider = providerHarness({ openAiResponsesResponse: {
    id: 'resp_tool_1', object: 'response', created_at: 1, model: OPENAI_STRICT, status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', status: 'completed', content: [], summary: [{ type: 'summary_text', text: 'Use the weather tool.' }], encrypted_content: 'enc_native_reasoning' },
      { type: 'function_call', id: 'fc_1', call_id: 'call_weather', name: 'weather', arguments: '{"city":"Tokyo"}', status: 'completed' },
    ], usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
  } });
  const built = createCompiledGatewayApp(deps(provider));
  const first = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'Weather in Tokyo?', tools: [{ type: 'function', name: 'weather', parameters: { type: 'object' } }] }),
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { output: unknown[] };
  const response = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: OPENAI_STRICT,
      store: false,
      input: [
        { type: 'message', id: 'msg_user', role: 'user', content: [{ type: 'input_text', text: 'Weather in Tokyo?' }] },
        ...firstBody.output,
        { type: 'function_call_output', id: 'fco_1', call_id: 'call_weather', output: '{"temperature_c":22}', status: 'completed' },
      ],
      reasoning: { effort: 'low' },
      tools: [{ type: 'function', name: 'weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
      tool_choice: { type: 'function', name: 'weather' },
      parallel_tool_calls: false,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1]?.body, {
    model: memberUpstream(OPENAI_STRICT),
    store: false,
    input: [
      { type: 'message', id: 'msg_user', role: 'user', content: [{ type: 'input_text', text: 'Weather in Tokyo?' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Use the weather tool.' }], encrypted_content: 'enc_native_reasoning' },
      { type: 'function_call', id: 'fc_1', call_id: 'call_weather', name: 'weather', arguments: '{"city":"Tokyo"}' },
      { type: 'function_call_output', id: 'fco_1', call_id: 'call_weather', output: '{"temperature_c":22}' },
    ],
    reasoning: { effort: 'low' },
    tools: [{ type: 'function', name: 'weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    tool_choice: { type: 'function', name: 'weather' },
    parallel_tool_calls: false,
    stream: false,
  });
});

const HISTORY_REFUSAL = `$.input: brings the request past ${REQUEST_LIST_TOTAL_MAX_ITEMS} list items in all, including any conversation history restored for this request`;

for (const stream of [false, true]) {
  test(`compiled HTTP rejects Chat expansion past the request list total before dispatch: stream=${stream}`, async () => {
    const provider = providerHarness();
    const messages = [0, 1].map((i) => ({ role: 'assistant', content: 'hello',
      tool_calls: Array.from({ length: REQUEST_LIST_TOTAL_MAX_ITEMS / 2 }, (_, j) => ({
        id: `c${i}_${j}`, type: 'function', function: { name: 'f', arguments: '{}' },
      })),
    }));
    const response = await postOverLocalhost(provider, '/v1/chat/completions', { model: OPENAI_STRICT, messages, stream });
    assert.equal(response.status, 400, await response.clone().text());
    const error = (await response.json() as { error: { code: string; message: string } }).error;
    assert.deepEqual([error.code, error.message], ['invalid_request', HISTORY_REFUSAL]);
    assert.equal(response.headers.get('content-type')?.includes('text/event-stream'), false);
    assert.equal(provider.calls.length, 0);
    assert.equal(provider.secretReads(), 0);
  });

  test(`compiled HTTP rejects restored history past the request list total before dispatch: stream=${stream}`, async () => {
    const provider = providerHarness();
    const records: StoredResponseContinuation[] = [];
    const store: ReservableResponseContinuationStore = {
      get: async (responseId, owner) => records.find((record) => record.responseId === responseId && record.ownerKey === owner),
      put: async (record) => { records.push(record); },
      reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
    };
    const input = { ...deps(provider), responseContinuationStore: store, now: () => 1_000 };
    const first = await postOverLocalhost(provider, '/v1/responses', { model: ANTHROPIC, input: 'Hi' }, input);
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = await first.json() as { id: string };
    const stored = records[0];
    assert.ok(stored?.compiledCanonicalHistory);
    records[0] = { ...stored, history: Array.from({ length: REQUEST_LIST_TOTAL_MAX_ITEMS }, () => ({ type: 'message', role: 'user', content: 'Hi' })) };
    const callsBefore = provider.calls.length;
    const secretReadsBefore = provider.secretReads();
    // A stored follow-up of this size meets the 413 record ceiling first.
    const response = await postOverLocalhost(provider, '/v1/responses', { model: ANTHROPIC, input: 'Next', previous_response_id: id, stream, store: false }, input);
    assert.equal(response.status, 400, await response.clone().text());
    const error = (await response.json() as { error: { code: string; message: string } }).error;
    assert.deepEqual([error.code, error.message], ['invalid_request', HISTORY_REFUSAL]);
    assert.equal(response.headers.get('content-type')?.includes('text/event-stream'), false);
    assert.equal(provider.calls.length, callsBefore);
    assert.equal(provider.secretReads(), secretReadsBefore);
    assert.equal(records.length, 1);
  });
}

test('compiled HTTP refuses custody-restored native history past the request list total with a 400', async () => {
  const backing = createInMemoryResponseContinuationStore();
  let inflate = false;
  const store = {
    ...backing,
    getPublicToolTurn: async (...args: Parameters<typeof backing.getPublicToolTurn>) => {
      const record = await backing.getPublicToolTurn(...args);
      return inflate && record !== undefined
        ? { ...record, history: [...Array<InputItem>(REQUEST_LIST_TOTAL_MAX_ITEMS).fill({ type: 'message', role: 'user', content: 'earlier' }), ...record.history] }
        : record;
    },
  } as ReservableResponseContinuationStore;
  const base = providerHarness();
  let fetches = 0;
  const provider: ProviderHarness = {
    ...base,
    fetch: async () => {
      fetches += 1;
      return Response.json({
        responseId: 'native-tool-response', modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: [
          { functionCall: { id: 'native-call-1', name: 'lookup', args: {} }, thoughtSignature: 'tool-signature-1' },
        ] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  };
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const { app } = createCompiledGatewayApp({ ...input, responseContinuationStore: store, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const headers = { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' };
  const first = await app.request('/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({
    model: GOOGLE, messages: [{ role: 'user', content: 'Use lookup' }],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
  }) });
  assert.equal(first.status, 200, await first.clone().text());
  const assistant = (await first.json() as { choices: { message: { tool_calls: { id: string }[] } }[] }).choices[0]!.message;
  assert.match(assistant.tool_calls[0]!.id, /^tokedex_public_tool_/u);
  inflate = true;
  const second = await app.request('/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({
    model: GOOGLE, messages: [{ role: 'user', content: 'Use lookup' }, assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0]!.id, content: 'result' }],
  }) });
  assert.equal(second.status, 400, await second.clone().text());
  const error = (await second.json() as { error: { code: string; message: string } }).error;
  assert.deepEqual([error.code, error.message], ['invalid_request', HISTORY_REFUSAL]);
  assert.equal(fetches, 1, 'the restored request is refused before dispatch');
});



test('compiled HTTP refuses deep nesting, non-finite numbers and huge objects with a 400 before dispatch', async () => {
  const deep = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
  const infinities = `[${Array<string>(4_096).fill('1e400').join(',')}]`;
  const keys = `{${Array.from({ length: REQUEST_OBJECT_MAX_KEYS + 1 }, (_, index) => `"k${index}":0`).join(',')}}`;
  for (const [path, body, message] of [
    ['/v1/responses', `{"model":"${OPENAI_STRICT}","input":"hi","tools":[{"type":"function","name":"f","parameters":{"type":"object","x":${deep(10_000)}}}]}`, /^invalid request body: \$\.tools\[0\]\.parameters\.x\[0\]\[0\]\[0\]\[0\]…: nesting is deeper than 256 levels$/],
    ['/v1/chat/completions', `{"model":"${OPENAI}","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","x":${deep(10_000)}}}}]}`, /: nesting is deeper than 256 levels$/],
    ['/v1/chat/completions', `{"model":"${OPENAI}","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","x":[${infinities}]}}}]}`, /^invalid request body: \$\.tools\[0\]\.function\.parameters\.x\[0\]\[0\]: number must be finite$/],
    ['/v1/responses', `{"model":"${OPENAI_STRICT}","input":"hi","metadata":${keys}}`, /^invalid request body: \$\.metadata: has more than 100000 keys$/],
  ] as const) {
    const provider = providerHarness();
    const app = createCompiledGatewayApp(deps(provider)).app;
    const response = await app.request(path, { method: 'POST', headers: masterHeaders, body });
    assert.equal(response.status, 400, `${path}: ${(await response.clone().text()).slice(0, 500)}`);
    const error = (await response.json() as { error: { code: string; message: string } }).error;
    assert.equal(error.code, 'invalid_request');
    assert.match(error.message, message);
    assert.equal(provider.calls.length, 0);
  }
});

test('compiled HTTP refuses lists in repeated items past the request list total on every dialect with a 400 before dispatch', async () => {
  // Three repeated items, each list under its own limit, together past the total.
  const share = Math.ceil((REQUEST_LIST_TOTAL_MAX_ITEMS + 1) / 3);
  const zeros = Array<number>(share).fill(0);
  const repeated = (item: (index: number) => unknown) => [0, 1, 2].map(item);
  const roles = (index: number, other: string) => index === 1 ? other : 'user';
  for (const [path, body] of [
    ['/v1/responses', { model: OPENAI_STRICT, input: 'hi', tools: repeated((index) => ({ type: 'function', name: `f${index}`, parameters: { type: 'object' }, allowed_callers: zeros })) }],
    ['/v1/responses', { model: OPENAI_STRICT, input: 'hi', tools: repeated(() => ({ type: 'file_search', vector_store_ids: zeros })) }],
    ['/v1/responses', { model: OPENAI_STRICT, input: 'hi', tools: repeated((index) => ({ type: 'mcp', server_label: `s${index}`, server_url: 'https://mcp.invalid', allowed_tools: zeros })) }],
    ['/v1/responses', { model: OPENAI_STRICT, input: repeated((index) => ({ type: 'web_search_call', id: `ws_${index}`, status: 'completed', queries: zeros })) }],
    // Chat joins text parts into one string, so image parts keep the list.
    ['/v1/chat/completions', { model: OPENAI, messages: repeated(() => ({ role: 'user', content: Array(share).fill({ type: 'image_url', image_url: { url: 'https://images.invalid/a.png' } }) })) }],
    ['/v1/messages', { model: ANTHROPIC, max_tokens: 16, messages: repeated((index) => ({ role: roles(index, 'assistant'), content: Array(share).fill({ type: 'text', text: 'x' }) })) }],
    [`/v1/models/${GOOGLE}:generateContent`, { contents: repeated((index) => ({ role: roles(index, 'model'), parts: Array(share).fill({ text: 'x' }) })) }],
  ] as const) {
    const provider = providerHarness();
    const base = deps(provider);
    const app = createCompiledGatewayApp({ ...base, bindings: [...base.bindings, compiledGoogleGenerateContentBinding()] }).app;
    const headers = path.startsWith('/v1/models/') ? { 'content-type': 'application/json', 'x-goog-api-key': 'master' } : masterHeaders;
    const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, 400, `${path}: ${text.slice(0, 500)}`);
    assert.match(text, new RegExp(`brings the request past ${REQUEST_LIST_TOTAL_MAX_ITEMS} list items in all, including any conversation history restored for this request`), `${path}: ${text.slice(0, 500)}`);
    assert.equal(provider.calls.length, 0);
  }
});


test('compiled HTTP sanitizes decoder paths and caps detail exactly at the small boundaries', async () => {
  const prefix = '$.stream_options: unsupported fields ';
  for (const key of ['field\n\u0000\u001b\u007f\u202ename', ...[511, 512, 513].map((length) => 'x'.repeat(length - prefix.length))]) {
    const provider = providerHarness();
    const app = createCompiledGatewayApp(deps(provider)).app;
    const response = await app.request('/v1/responses', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', stream_options: { [key]: true } }) });
    assert.equal(response.status, 400);
    const error = (await response.json() as { error: { message: string } }).error;
    const detail = prefix + key.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
    assert.equal(error.message, `invalid request body: ${detail.length > 512 ? `${detail.slice(0, 511)}…` : detail}`);
    assert.equal(provider.calls.length, 0);
  }
});

test('compiled HTTP refuses invalid hosted-tool items with a 400 before dispatch', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  // 1.28 MB: with a plain item union this ended a gateway process that had a 2 GiB heap.
  const input = Array.from({ length: 20_000 }, () => ({ type: 'computer_call', call_id: 5, pending_safety_checks: [] }));
  const response = await app.request('/v1/responses', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input, store: false }) });
  assert.equal(response.status, 400, (await response.clone().text()).slice(0, 500));
  const error = (await response.json() as { error: { code: string; message: string } }).error;
  assert.deepEqual([error.code, error.message], ['invalid_request', 'invalid request body: $.input: Invalid input']);
  assert.equal(provider.calls.length, 0);
});

test('compiled canonical-history Responses treats an explicit store:true as the omitted default', async () => {
  const reply = (id: string) => ({ id, type: 'message', role: 'assistant', model: ANTHROPIC, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  const provider = providerHarness({ anthropicMessagesResponses: [reply('msg_a'), reply('msg_b'), reply('msg_c')] });
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async (responseId, owner) => records.find((record) => record.responseId === responseId && record.ownerKey === owner),
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  const app = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 }).app;
  const post = async (body: Record<string, unknown>) => app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, input: 'Hi', ...body }),
  });

  for (const [index, body] of [{ store: true }, {}, { store: false }].entries()) {
    const response = await post(body);
    assert.equal(response.status, 200, await response.clone().text());
    // The target codec admits no storage control but `store:false`; OpenAI's
    // default must not reach it as one.
    assert.equal(provider.calls[index]?.body.store, undefined);
  }
  // Only the two turns that asked to persist are continuable.
  assert.equal(records.length, 2);
});




test('compiled Google Responses rejects tampered function replay carriers before credentials or fetch', async () => {
  for (const [name, extraContent] of [
    ['empty Google signature', { google: { thought_signature: '' } }],
    ['unknown replay carrier', { google: { thought_signature: 'U0lHTkVE' }, unreviewed: { state: 'foreign' } }],
  ] as const) {
    const provider = providerHarness();
    const admitted = deps(provider);
    const app = createCompiledGatewayApp({ ...admitted, bindings: [compiledResponsesBinding()] }).app;
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({
        model: GOOGLE,
        input: [
          { type: 'function_call', id: 'fc_client', call_id: 'call_client', name: 'get_weather', arguments: '{"city":"Paris"}', extra_content: extraContent },
          { type: 'function_call_output', call_id: 'call_client', output: '{"tempC":22}' },
        ],
      }),
    });
    assert.equal(response.status, 422, `${name}: ${await response.text()}`);
    assert.equal(provider.credentialFactoryAcquisitions(), 0, `${name} acquired a credential factory`);
    assert.equal(provider.secretReads(), 0, `${name} read a credential`);
    assert.equal(provider.calls.length, 0, `${name} fetched upstream`);
  }
});

test('compiled native OpenAI Responses forwards the captured Codex all_turns context unchanged and isolates unadmitted contexts', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp({ ...deps(provider), bindings: [compiledResponsesBinding()] }).app;
  // OPENAI_STRICT admits reasoning context auto, as the captured model does; OPENAI does not.
  const fixture = codexFirstRequestFixture(OPENAI_STRICT);
  const captured = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: fixture.body,
  });
  assert.equal(captured.status, 200);
  const capturedWire = await captured.text();
  const capturedEvents = capturedWire.trim().split(/\n\n/u).flatMap((frame) => {
    const event = /^event: (.+)$/mu.exec(frame)?.[1];
    const data = /^data: (.+)$/mu.exec(frame)?.[1];
    return event === undefined || data === undefined || data === '[DONE]' ? [] : [{ event, payload: JSON.parse(data) as Record<string, unknown> }];
  });
  const completed = capturedEvents.filter((frame) => frame.event === 'response.completed');
  assert.equal(completed.length, 1, 'captured stream must complete exactly once');
  assert.equal(capturedEvents.some((frame) => frame.event === 'error' || frame.event === 'response.failed'), false, 'captured stream must not fail');
  const expectedNativeBody: Record<string, unknown> = {
    ...fixture.expectedNativeBody,
    model: memberUpstream(OPENAI_STRICT),
    prompt_cache_key: promptCacheAffinity('openai', memberUpstream(OPENAI_STRICT), 'master', String(fixture.expectedNativeBody['prompt_cache_key'])),
  };
  assert.deepEqual(provider.calls[0]?.body, expectedNativeBody, 'captured request must reach native Responses unchanged except for caller-scoped affinity');
  assert.deepEqual(provider.calls[0]?.body.reasoning, { effort: 'medium', context: 'all_turns' });
  const accepted = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', reasoning: { effort: 'medium', context: 'auto' } }),
  });
  assert.equal(accepted.status, 200, await accepted.text());
  assert.deepEqual(provider.calls[1]?.body.reasoning, { effort: 'medium', context: 'auto' });
  const noContext = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', reasoning: { effort: 'medium' } }),
  });
  assert.equal(noContext.status, 200, await noContext.text());
  assert.deepEqual(provider.calls[2]?.body.reasoning, { effort: 'medium' });
  for (const context of ['current_turn'] as const) {
    const acceptedContext = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', reasoning: { effort: 'medium', context } }),
    });
    assert.equal(acceptedContext.status, 200, context);
    assert.deepEqual(provider.calls.at(-1)?.body.reasoning, { effort: 'medium', context });
  }
  for (const reasoning of [{ summary: 'auto' }, { effort: 'medium', summary: 'auto' }] as const) {
    const acceptedSummary = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI, input: 'hi', reasoning }),
    });
    assert.equal(acceptedSummary.status, 200, JSON.stringify(reasoning));
    assert.deepEqual(provider.calls.at(-1)?.body.reasoning, reasoning);
  }
  const unknownField = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', reasoning: { display: 'summarized' } }),
  });
  assert.equal(unknownField.status, 200, 'OpenAI judges a reasoning field Responses does not have');
  assert.deepEqual(provider.calls.at(-1)?.body.reasoning, { display: 'summarized' });
  const malformed = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'hi', reasoning: { context: 'invalid' } }),
  });
  assert.equal(malformed.status, 400);
  for (const context of ['auto'] as const) {
    const unadmitted = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI, input: 'hi', reasoning: { context } }),
    });
    assert.equal(unadmitted.status, 422, `${OPENAI} ${context}`);
  }
  assert.equal(provider.credentialFactoryAcquisitions(), 7);
  assert.equal(provider.secretReads(), 7);
  assert.equal(provider.calls.length, 7);
});

test('compiled Responses rejects foreign, expired, resealed, and forged canonical continuations before credentials', async () => {
  const provider = providerHarness({ anthropicMessagesResponses: [
    { id: 'msg_tool', type: 'message', role: 'assistant', model: ANTHROPIC, content: [{ type: 'text', text: 'stored' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
  ] });
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    // Deliberately disregard the caller here: gateway-side authority must reject a
    // record whose stored owner is foreign even if a store implementation is
    // misconfigured to return it.
    get: async (responseId) => records.find((record) => record.responseId === responseId),
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  let now = 1_000;
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, continuationTtlMs: 100, now: () => now });
  const initial = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, input: 'First' }),
  });
  assert.equal(initial.status, 200);
  const initialBody = await initial.json() as { readonly id: string };
  const original = records[0];
  assert.ok(original?.compiledCanonicalHistory);
  const assertRejected = async (label: string): Promise<void> => {
    const response = await built.app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, input: label, previous_response_id: initialBody.id }),
    });
    assert.equal(response.status, 404, `${label}: ${await response.text()}`);
    assert.equal(provider.credentialFactoryAcquisitions(), 1, `${label} must not acquire another credential factory`);
    assert.equal(provider.secretReads(), 1, `${label} must not read another credential`);
    assert.equal(provider.calls.length, 1, `${label} must not fetch upstream`);
  };

  records[0] = { ...original, ownerKey: 'foreign-owner' };
  await assertRejected('foreign');

  records[0] = { ...original, expiresAt: now };
  await assertRejected('expired');

  records[0] = {
    ...original,
    compiledCanonicalHistory: { ...original.compiledCanonicalHistory, configurationRevision: 'sha256:resealed-revision' },
  };
  await assertRejected('resealed');

  records[0] = {
    ...original,
    compiledCanonicalHistory: { ...original.compiledCanonicalHistory, servingGroupId: 'forged-serving-group' },
  };
  await assertRejected('forged-serving');
});

for (const stream of [false, true]) {
  test(`compiled Responses answers a stored turn past its lease as timed out, not as the provider's failure (${stream ? 'streamed' : 'buffered'})`, async () => {
    const provider = providerHarness();
    // The upstream answers only when the deadline aborts it, as fetch does.
    const stalled: ProviderHarness = {
      ...provider,
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error), { once: true });
      }),
    };
    const built = createCompiledGatewayApp({ ...deps(stalled), continuationTtlMs: 50, now: () => 1_000 });
    const response = await built.app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, input: 'First', stream }),
    });
    const body = await response.text();
    assert.equal(response.status, 503, body);
    assert.match(body, /continuation execution timed out/);
  });
}


test('compiled Responses-to-Anthropic honors explicit store:false without creating canonical history', async () => {
  const provider = providerHarness({ anthropicMessagesResponse: {
    id: 'msg_stateless', type: 'message', role: 'assistant', model: ANTHROPIC, content: [{ type: 'text', text: 'stateless' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  } });
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async () => undefined,
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  const response = await createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 }).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, input: 'No persistence', store: false }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(records.length, 0);
  assert.equal(provider.calls.length, 1);
});


test('compiled Responses-to-Anthropic streams text before terminal canonical persistence', async (t) => {
  const base = providerHarness();
  const encoder = new TextEncoder();
  let releaseUpstream: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { releaseUpstream = resolve; });
  const provider: ProviderHarness = {
    ...base,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as { readonly stream?: unknown };
      if (url !== 'https://api.anthropic.com/v1/messages' || body.stream !== true) return base.fetch(input, init);
      base.calls.push({ url, headers: new Headers(init?.headers), body });
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode([
            'event: message_start',
            'data: {"type":"message_start","message":{"id":"msg_cross_stream","type":"message","role":"assistant","model":"' + ANTHROPIC + '","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}', '',
            'event: content_block_start',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}', '',
            'event: content_block_delta',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"incremental"}}', '', '',
          ].join('\n')));
          await released;
          controller.enqueue(encoder.encode([
            'event: content_block_stop',
            'data: {"type":"content_block_stop","index":0}', '',
            'event: message_delta',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}', '',
            'event: message_stop',
            'data: {"type":"message_stop"}', '', '',
          ].join('\n')));
          controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  };
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async () => undefined,
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  await withBlockedAmbientFetch(async () => {
    const gateway = await startCompiledNodeGateway({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 }, { port: 0, hostname: '127.0.0.1' });
    const abort = () => { releaseUpstream(); void gateway.close(); };
    t.signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/responses`, {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: ANTHROPIC, input: 'Hi', stream: true }),
      });
      assert.equal(response.status, 200);
      const reader = response.body?.getReader();
      assert.ok(reader);
      const decoder = new TextDecoder();
      let wire = '';
      while (!wire.includes('event: response.output_text.delta')) {
        const next = await reader.read();
        assert.equal(next.done, false, 'the text delta must arrive before the upstream terminal is released');
        wire += decoder.decode(next.value, { stream: true });
      }
      assert.match(wire, /"delta":"incremental"/u);
      assert.doesNotMatch(wire, /event: response\.completed/u);
      assert.equal(records.length, 0, 'canonical continuation persistence waits for the terminal result, not the first public delta');
      releaseUpstream();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        wire += decoder.decode(next.value, { stream: true });
      }
      wire += decoder.decode();
      assert.match(wire, /event: response\.completed/u);
      assert.equal(records.length, 1);
    } finally {
      t.signal.removeEventListener('abort', abort);
      releaseUpstream();
      await gateway.close();
    }
  });
  assert.equal(base.calls.length, 1, 'one fake upstream attempt carries the complete cross-dialect stream');
});

test('compiled Messages and Responses end a committed native Responses failure with one public error', async () => {
  const privateDetail = 'fixture-private-upstream-detail';
  const explicit = { type: 'error', sequence_number: 4, code: 'server_error', message: privateDetail, param: null };
  for (const dialect of ['messages', 'responses'] as const) for (const fault of ['explicit', 'eof'] as const) {
    const label = `${dialect} after ${fault}`;
    const base = providerHarness();
    const provider: ProviderHarness = { ...base, fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      base.calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
      const events = [...OPENAI_RESPONSES_STREAM.slice(0, 4), ...(fault === 'explicit' ? [explicit] : [])];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    } };
    const records: RequestLogEntry[] = [];
    const response = await withBlockedAmbientFetch(async () => createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) }).app.request(`/v1/${dialect}`, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify(dialect === 'messages'
        ? { model: OPENAI_RESPONSES_ONLY, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] }
        : { model: OPENAI_RESPONSES_ONLY, stream: true, store: false, input: 'Hi' }),
    }));
    assert.equal(response.status, 200, label);
    const body = await response.text();
    const frames = body.trim().split(/\n\n/u).map((frame) => ({
      event: /^event: (.+)$/mu.exec(frame)?.[1],
      payload: JSON.parse(/^data: (.+)$/mu.exec(frame)?.[1] ?? 'null') as Record<string, unknown>,
    }));
    const errors = frames.filter((frame) => frame.event === 'error');
    assert.equal(errors.length, 1, `${label}: one upstream failure is one public terminal error`);
    assert.equal(frames.at(-1), errors[0], `${label}: nothing follows the terminal error`);
    assert.equal(errors[0]?.payload.type, 'error', label);
    if (dialect === 'messages') {
      const error = errors[0]?.payload.error as Record<string, unknown> | undefined;
      assert.equal(typeof error?.type, 'string', label);
      assert.equal(typeof error?.message, 'string', label);
      assert.equal(frames.filter((frame) => frame.event === 'content_block_delta').map((frame) => (frame.payload.delta as { text?: string }).text).join(''), 'Hello!', label);
      assert.ok(!frames.some((frame) => frame.event === 'message_stop'), label);
    } else {
      assert.equal(typeof errors[0]?.payload.code, 'string', label);
      assert.equal(typeof errors[0]?.payload.message, 'string', label);
      assert.equal(errors[0]?.payload.sequence_number, (frames.at(-2)?.payload.sequence_number as number) + 1, `${label}: the error takes the next sequence number`);
      assert.equal(frames.filter((frame) => frame.event === 'response.output_text.delta').map((frame) => frame.payload.delta).join(''), 'Hello!', label);
      assert.ok(!frames.some((frame) => frame.event === 'response.completed'), label);
    }
    assert.doesNotMatch(body, new RegExp(privateDetail, 'u'), label);
    assert.equal(base.calls.length, 1, `${label}: a committed stream makes no second attempt`);
    assert.equal(records.length, 1, `${label}: one terminal record`);
    assert.equal(records[0]?.status, 200, label);
    assert.notEqual(records[0]?.error, undefined, `${label}: the record still accounts the failure`);
  }
});

test('compiled Responses stream completes after text before late encrypted reasoning state', async (t) => {
  const message = {
    type: 'message', id: 'msg_stream_text_first', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Text is delivered first.', annotations: [] }],
  };
  const reasoning = {
    type: 'reasoning', id: 'rs_stream_late', status: 'completed', content: [],
    summary: [{ type: 'summary_text', text: 'late reasoning state' }], encrypted_content: 'enc_late_stream_state',
  };
  const events = [
    { type: 'response.created', sequence_number: 0, response: { id: 'resp_late_state', object: 'response', created_at: 1, model: OPENAI_STRICT, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_stream_text_first', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: 'msg_stream_text_first', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: 'msg_stream_text_first', content_index: 0, delta: 'Text is delivered first.', logprobs: [] },
    { type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: 'msg_stream_text_first', content_index: 0, text: 'Text is delivered first.', logprobs: [] },
    { type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: 'msg_stream_text_first', content_index: 0, part: { type: 'output_text', text: 'Text is delivered first.', annotations: [] } },
    { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: message },
    { type: 'response.output_item.added', sequence_number: 7, output_index: 1, item: { type: 'reasoning', id: 'rs_stream_late', status: 'in_progress', content: [], summary: [] } },
    { type: 'response.output_item.done', sequence_number: 8, output_index: 1, item: reasoning },
    { type: 'response.completed', sequence_number: 9, response: { id: 'resp_late_state', object: 'response', created_at: 1, model: OPENAI_STRICT, status: 'completed', output: [message, reasoning], usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 } } },
  ];
  const gated = gatedResponsesStreamProvider(events, 4);
  let body = '';
  await withBlockedAmbientFetch(async () => {
    const gateway = await startCompiledNodeGateway(deps(gated.harness), { port: 0, hostname: '127.0.0.1' });
    const abort = () => {
      gated.release();
      void gateway.close();
    };
    t.signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/responses`, {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: OPENAI_STRICT, input: 'reason carefully', stream: true, reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'] }),
      });
      assert.equal(response.status, 200);
      const reader = response.body?.getReader();
      assert.ok(reader);
      const decoder = new TextDecoder();
      let textDeltaFrame: string | undefined;
      while (textDeltaFrame === undefined) {
        const next = await reader.read();
        assert.equal(next.done, false, 'the text delta must arrive before the gated late state');
        body += decoder.decode(next.value, { stream: true });
        textDeltaFrame = body.split('\n\n').slice(0, -1).find((frame) => frame.startsWith('event: response.output_text.delta\ndata: '));
      }
      assert.match(textDeltaFrame, /event: response\.output_text\.delta\ndata: .*"delta":"Text is delivered first\."/u);
      assert.doesNotMatch(body, /rs_stream_late|response\.completed/u, 'the late reasoning state and terminal remain gated after public text');
      gated.release();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        body += decoder.decode(next.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      t.signal.removeEventListener('abort', abort);
      gated.release();
      await gateway.close();
    }
  });
  assert.equal(gated.harness.calls.length, 1, 'one native fetch serves the complete encrypted-state stream');
  assert.deepEqual(gated.harness.calls[0]?.body, {
    model: memberUpstream(OPENAI_STRICT), input: 'reason carefully', stream: true,
    reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'],
  });
  assert.doesNotMatch(body, /data: \[DONE\]/u, 'Responses streams terminate only with their lifecycle event');
  const frames = body.trim().split(/\n\n/u).flatMap((frame) => {
    const event = /^event: (.+)$/mu.exec(frame)?.[1];
    const data = /^data: (.+)$/mu.exec(frame)?.[1];
    return event === undefined || data === undefined || data === '[DONE]' ? [] : [{ event, payload: JSON.parse(data) as Record<string, unknown> }];
  });
  const textDelta = frames.find((frame) => frame.event === 'response.output_text.delta')?.payload;
  const added = frames.filter((frame) => frame.event === 'response.output_item.added').at(-1)?.payload;
  const done = frames.filter((frame) => frame.event === 'response.output_item.done').at(-1)?.payload;
  const completed = frames.filter((frame) => frame.event === 'response.completed');
  assert.deepEqual(frames.map((frame) => frame.event), [
    'response.created', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
    'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.output_item.done', 'response.completed',
  ]);
  assert.deepEqual(
    frames
      .filter((frame) => frame.event === 'response.output_item.added' || frame.event === 'response.output_item.done')
      .map((frame) => ({
        event: frame.event,
        outputIndex: frame.payload.output_index,
        itemId: (frame.payload.item as Record<string, unknown> | undefined)?.id,
      })),
    [
      { event: 'response.output_item.added', outputIndex: 0, itemId: 'msg_stream_text_first' },
      { event: 'response.output_item.done', outputIndex: 0, itemId: 'msg_stream_text_first' },
      { event: 'response.output_item.added', outputIndex: 1, itemId: 'rs_stream_late' },
      { event: 'response.output_item.done', outputIndex: 1, itemId: 'rs_stream_late' },
    ],
  );
  assert.equal(textDelta?.item_id, 'msg_stream_text_first');
  assert.equal(textDelta?.delta, 'Text is delivered first.');
  assert.deepEqual((added?.item as Record<string, unknown> | undefined)?.encrypted_content, undefined);
  assert.equal((done?.item as Record<string, unknown> | undefined)?.encrypted_content, 'enc_late_stream_state');
  assert.equal(completed.length, 1);
  const terminalResponse = completed[0]?.payload.response as Record<string, unknown> | undefined;
  const terminalOutput = terminalResponse?.output as Array<Record<string, unknown>> | undefined;
  const terminalMessage = terminalOutput?.[0] as { readonly content?: readonly { readonly text?: string }[] } | undefined;
  assert.deepEqual(terminalOutput?.map((item) => item.id), ['msg_stream_text_first', 'rs_stream_late']);
  assert.equal(terminalMessage?.content?.[0]?.text, 'Text is delivered first.');
  assert.equal(terminalOutput?.[1]?.encrypted_content, 'enc_late_stream_state');
  assert.deepEqual(terminalResponse?.usage, {
    input_tokens: 3,
    output_tokens: 5,
    total_tokens: 8,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  });
  assert.equal(frames.some((frame) => frame.event === 'error' || frame.event === 'response.failed' || frame.event === 'response.incomplete'), false);
});

test('compiled Responses persists owner-scoped native handles by default and pins buffered and streamed follow-ups', async () => {
  const provider = providerHarness();
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async (responseId, owner) => records.find((record) => record.responseId === responseId && record.ownerKey === owner),
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });

  const buffered = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(buffered.status, 200);
  const bufferedBody = await buffered.json() as { id: string };
  assert.equal(records.length, 1);
  assert.equal(records[0]?.responseId, bufferedBody.id);
  assert.equal(records[0]?.compiledNativeHandle?.nativeResponseId, 'resp_1');
  assert.equal(records[0]?.history.length, 0);

  const bufferedFollowUp = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Second', previous_response_id: bufferedBody.id }),
  });
  assert.equal(bufferedFollowUp.status, 200);
  assert.equal(provider.calls[1]?.body.previous_response_id, 'resp_1');

  const storedCount = records.length;
  const stateless = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Stateless', store: false }),
  });
  assert.equal(stateless.status, 200);
  assert.equal(records.length, storedCount, 'store:false must not create a native handle');

  const streamed = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Third', stream: true }),
  });
  assert.equal(streamed.status, 200);
  await streamed.text();
  const streamedRecord = records.find((record) => record.compiledNativeHandle?.nativeResponseId === 'resp_stream_1');
  assert.ok(streamedRecord);
  const streamedFollowUp = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Fourth', previous_response_id: streamedRecord.responseId }),
  });
  assert.equal(streamedFollowUp.status, 200);
  assert.equal(provider.calls[4]?.body.previous_response_id, 'resp_stream_1');
});

test('compiled Responses reserves continuation capacity before provider execution', async () => {
  const provider = providerHarness();
  const store: ReservableResponseContinuationStore = {
    get: async () => undefined,
    put: async () => undefined,
    reserveWrite: async () => { throw new ResponseContinuationCapacityError('owner'); },
  };
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });
  const response = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /continuation storage capacity reached for this credential/, 'a full store names the condition on the Responses dialect too');
  assert.equal(provider.calls.length, 0, 'capacity admission must fail before the provider factory/transport path');
});

test('a compiled Responses store:true turn past the per-owner ceiling evicts the oldest record instead of refusing', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp({
    ...deps(provider),
    responseContinuationStore: createInMemoryResponseContinuationStore({ now: () => 1_000, maxRecords: 16, maxRecordsPerOwner: 2, maxBytes: 64 * 1024 * 1024, maxBytesPerOwner: 32 * 1024 * 1024 }),
    now: () => 1_000,
  });
  const stored: string[] = [];
  for (const input of ['First', 'Second', 'Third']) {
    const response = await built.app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    stored.push((JSON.parse(wire) as { id: string }).id);
  }
  assert.equal(provider.calls.length, 3, 'the response past the per-owner ceiling still reaches the provider');

  const evicted = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Fourth', previous_response_id: stored[0] }),
  });
  assert.equal(evicted.status, 404, 'an evicted handle replays as missing, like an expired one');
  assert.equal(provider.calls.length, 3, 'a missing handle fails before provider dispatch');
  const retained = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Fifth', previous_response_id: stored[2] }),
  });
  assert.equal(retained.status, 200, await retained.text());
});

test('a compiled Responses turn the ceiling cannot fit is refused by name, without taking a record with it', async () => {
  const provider = providerHarness();
  // The reservation is a whole record's worth, so an owner ceiling below it can
  // never be made to fit by eviction.
  const store = createInMemoryResponseContinuationStore({ now: () => 1_000, maxRecords: 16, maxRecordsPerOwner: 8, maxBytes: 64 * 1024 * 1024, maxBytesPerOwner: 500_000 });
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });

  const refused = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /continuation storage capacity reached for this credential/);
  assert.equal(provider.calls.length, 0, 'an unfittable reservation fails before provider dispatch');

  const stateless = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Second', store: false }),
  });
  assert.equal(stateless.status, 200, await stateless.text());
  assert.equal(provider.calls.length, 1, 'a turn that stores nothing is unaffected by the ceiling');
});

test('compiled Responses rejects malformed reservations and captures valid methods before provider execution', async () => {
  const malformedProvider = providerHarness();
  const malformed: ReservableResponseContinuationStore = {
    get: async () => undefined, put: async () => undefined,
    reserveWrite: async () => ({}) as never,
  };
  const malformedApp = createCompiledGatewayApp({ ...deps(malformedProvider), responseContinuationStore: malformed, now: () => 1_000 });
  const rejected = await malformedApp.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(rejected.status, 503);
  assert.equal(malformedProvider.calls.length, 0);

  const provider = providerHarness();
  const records: StoredResponseContinuation[] = [];
  const reservation = {
    commit: async (record: StoredResponseContinuation) => { records.push(record); },
    release: async () => undefined,
  };
  const mutable: ReservableResponseContinuationStore = {
    get: async () => undefined, put: async () => undefined,
    reserveWrite: async () => {
      setTimeout(() => { reservation.commit = async () => { throw new Error('mutated after admission'); }; }, 0);
      return reservation;
    },
  };
  const app = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: mutable, now: () => 1_000 });
  const accepted = await app.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(accepted.status, 200);
  assert.equal(records.length, 1, 'the pre-admitted reservation methods are immutable gateway captures');
});

test('compiled Responses rejects a reservation whose store latency consumed its lease before provider execution', async () => {
  let now = 1_000;
  let released = false;
  const provider = providerHarness();
  const store: ReservableResponseContinuationStore = {
    get: async () => undefined, put: async () => undefined,
    reserveWrite: async () => {
      now = 1_200;
      return { commit: async () => undefined, release: async () => { released = true; } };
    },
  };
  const app = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, continuationTtlMs: 100, now: () => now });
  const response = await app.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  assert.equal(response.status, 503);
  assert.equal(released, true);
  assert.equal(provider.calls.length, 0);
});

test('compiled Responses streaming never emits a successful terminal when continuation commit fails', async () => {
  const provider = providerHarness();
  let released = false;
  const store: ReservableResponseContinuationStore = {
    get: async () => undefined,
    put: async () => undefined,
    reserveWrite: async () => ({
      commit: async () => { throw new ResponseContinuationCapacityError(); },
      release: async () => { released = true; },
    }),
  };
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });
  const response = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First', stream: true }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.equal(body.includes('response.completed'), false);
  assert.equal(released, true);
});

test('compiled Responses rejects expired or deployment-mismatched native handles before credential resolution', async () => {
  const provider = providerHarness();
  const records: StoredResponseContinuation[] = [];
  let now = 1_000;
  const store: ReservableResponseContinuationStore = {
    get: async (responseId) => records.find((record) => record.responseId === responseId),
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, continuationTtlMs: 100, now: () => now });
  const initial = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  const initialBody = await initial.json() as { id: string };
  assert.equal(initial.status, 200);
  const callsBeforeReject = provider.calls.length;
  now = 1_100;
  const expired = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Second', previous_response_id: initialBody.id }),
  });
  assert.equal(expired.status, 404);
  assert.equal(provider.calls.length, callsBeforeReject);

  const record = records[0];
  assert.ok(record?.compiledNativeHandle);
  records[0] = {
    ...record,
    expiresAt: 2_000,
    compiledNativeHandle: { ...record.compiledNativeHandle, deploymentId: 'wrong-deployment' },
  };
  now = 1_200;
  const mismatched = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Third', previous_response_id: initialBody.id }),
  });
  assert.equal(mismatched.status, 404);
  assert.equal(provider.calls.length, callsBeforeReject);

});

test('compiled Responses rejects an owner-mismatched native handle before credential resolution', async () => {
  const provider = providerHarness();
  const records: StoredResponseContinuation[] = [];
  const store: ReservableResponseContinuationStore = {
    get: async (responseId) => records.find((record) => record.responseId === responseId),
    put: async (record) => { records.push(record); },
    reserveWrite: async () => ({ commit: async (record) => { records.push(record); }, release: async () => undefined }),
  };
  const built = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });
  const initial = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'First' }),
  });
  const initialBody = await initial.json() as { id: string };
  assert.equal(initial.status, 200);
  const record = records[0];
  assert.ok(record);
  records[0] = { ...record, ownerKey: 'different-owner' };
  const callsBeforeReject = provider.calls.length;
  const rejected = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, input: 'Second', previous_response_id: initialBody.id }),
  });
  assert.equal(rejected.status, 404);
  assert.equal(provider.calls.length, callsBeforeReject);
});


test('compiled gateway rejects an invalid injected continuation clock during gateway snapshot', () => {
  const provider = providerHarness();
  assert.throws(
    () => createCompiledGatewayApp({ ...deps(provider), now: () => Number.NaN }),
    /clock must return a nonnegative safe integer/,
  );
});




test('compiled gateway admits only bounded Anthropic protocol headers before credential resolution', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const request = { model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }] };
  const response = await app.request('/v1/messages', {
    method: 'POST',
    headers: { ...masterHeaders, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31, fine-grained-tool-streaming-2025-05-14', 'x-caller-secret': 'must-not-forward' },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 200);
  const call = provider.calls[0];
  assert.ok(call);
  assert.equal(call.headers.get('anthropic-version'), '2023-06-01');
  assert.equal(call.headers.get('anthropic-beta'), 'prompt-caching-2024-07-31,fine-grained-tool-streaming-2025-05-14');
  assert.equal(call.headers.get('authorization'), null);
  assert.equal(call.headers.get('x-caller-secret'), null);

  const unsupported = await app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'anthropic-version': '2099-01-01' }, body: JSON.stringify(request),
  });
  assert.equal(unsupported.status, 400);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.credentialFactoryAcquisitions(), 1);
});

test('compiled gateway forwards Claude Code thinking updates only with the exact Anthropic beta', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const beta = 'thinking-display-updates-2026-08-18';
  const post = (thinking: { type: string; display: string }, header?: string) => app.request('/v1/messages', {
    method: 'POST',
    headers: { ...masterHeaders, ...(header === undefined ? {} : { 'anthropic-beta': header }) },
    body: JSON.stringify({ model: ANTHROPIC, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }], thinking, stream: true }),
  });
  const thinking = { type: 'adaptive', display: 'updates' };
  for (const headers of [undefined, 'prompt-caching-2024-07-31']) {
    const refused = await post(thinking, headers);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /thinking\.display.*requires anthropic-beta/);
  }
  const disabled = await post({ ...thinking, type: 'disabled' }, beta);
  assert.equal(disabled.status, 400);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);

  const accepted = await post(thinking, `prompt-caching-2024-07-31, ${beta}`);
  const streamed = await accepted.text();
  assert.equal(accepted.status, 200, streamed);
  assert.match(streamed, /event: message_stop/);
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0]!.body.thinking, thinking);
  assert.equal(provider.calls[0]!.headers.get('anthropic-beta'), `prompt-caching-2024-07-31,${beta}`);
});


test('compiled Anthropic refusal details remain native-only and absent from logs and observability', async () => {
  const sentinel = 'provider-refusal-prose-must-not-escape';
  const provider = providerHarness({ anthropicMessagesResponse: {
    id: 'msg_refusal', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT,
    content: [], stop_reason: 'refusal', stop_sequence: null,
    stop_details: { type: 'refusal', explanation: sentinel },
    usage: { input_tokens: 8, output_tokens: 0 },
  } });
  const records: RequestLogEntry[] = [];
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
  try {
    const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain] });
    const response = await createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry), observability: recorder }).app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'unsafe request' }] }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(sentinel));
    embedded.flush();
    const spans = embedded.store.db.prepare('SELECT request_json, response_json, error_message FROM spans').all();
    assert.doesNotMatch(JSON.stringify({ records, spans }), new RegExp(sentinel));
  } finally {
    await embedded.close();
  }
});

test('compiled native Anthropic preserves signed thinking, tool replay, and ordering for buffered and streamed requests', async () => {
  const richStream = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_tool_stream","type":"message","role":"assistant","model":"' + ANTHROPIC_LENIENT + '","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":4,"output_tokens":0}}}', '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}', '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Need weather."}}', '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_thinking"}}', '',
    'event: content_block_stop', 'data: {"type":"content_block_stop","index":0}', '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque-redacted"}}', '',
    'event: content_block_stop', 'data: {"type":"content_block_stop","index":1}', '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_weather","name":"weather","input":{}}}', '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"Tokyo\\"}"}}', '',
    'event: content_block_stop', 'data: {"type":"content_block_stop","index":2}', '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":1}}', '',
    'event: message_stop', 'data: {"type":"message_stop"}', '', '',
  ].join('\n');
  const provider = providerHarness({ anthropicStreamBody: richStream, anthropicMessagesResponse: {
    id: 'msg_tool_1', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT,
    content: [
      { type: 'thinking', thinking: 'Need weather.', signature: 'sig_thinking' },
      { type: 'redacted_thinking', data: 'opaque-redacted' },
      { type: 'tool_use', id: 'toolu_weather', name: 'weather', input: { city: 'Tokyo' } },
    ], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 1 },
  } });
  const built = createCompiledGatewayApp(deps(provider));
  const initial = {
    model: ANTHROPIC_LENIENT, max_tokens: 2048,
    thinking: { type: 'enabled', budget_tokens: 1024 },
    tools: [{ name: 'weather', description: 'Look up weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, strict: true }],
    messages: [
      { role: 'user', content: 'Weather in Tokyo?' },
    ],
  };
  const first = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ ...initial, stream: true }) });
  assert.equal(first.status, 200);
  const blocks: Record<string, unknown>[] = [];
  for (const frame of (await first.text()).split('\n\n')) {
    const match = /^event: ([^\n]+)\ndata: (.+)$/su.exec(frame);
    if (match?.[1] === 'content_block_start' && match[2] !== undefined) {
      const event = JSON.parse(match[2]) as { index: number; content_block: Record<string, unknown> };
      blocks[event.index] = structuredClone(event.content_block);
    } else if (match?.[1] === 'content_block_delta' && match[2] !== undefined) {
      const event = JSON.parse(match[2]) as { index: number; delta: { type: string; thinking?: string; signature?: string; partial_json?: string } };
      const block = blocks[event.index];
      if (block?.type === 'thinking' && event.delta.type === 'thinking_delta') block.thinking = `${String(block.thinking ?? '')}${event.delta.thinking ?? ''}`;
      if (block?.type === 'thinking' && event.delta.type === 'signature_delta') block.signature = `${String(block.signature ?? '')}${event.delta.signature ?? ''}`;
      if (block?.type === 'tool_use' && event.delta.type === 'input_json_delta' && event.delta.partial_json !== undefined) block.input = JSON.parse(event.delta.partial_json);
    }
  }
  assert.deepEqual(blocks, [
    { type: 'thinking', thinking: 'Need weather.', signature: 'sig_thinking' },
    { type: 'redacted_thinking', data: 'opaque-redacted' },
    { type: 'tool_use', id: 'toolu_weather', name: 'weather', input: { city: 'Tokyo' } },
  ]);
  const request = {
    ...initial,
    messages: [
      { role: 'user', content: 'Weather in Tokyo?' },
      { role: 'assistant', content: blocks },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_weather', content: '{"temperature_c":22}' }] },
    ],
  };
  const buffered = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify(request) });
  assert.equal(buffered.status, 200);
  const streamed = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ ...request, stream: true }) });
  assert.equal(streamed.status, 200);
  await streamed.text();
  assert.equal(provider.calls.length, 3);
  assert.deepEqual(provider.calls[1]?.body, { ...request, model: memberUpstream(request.model) });
  assert.deepEqual(provider.calls[2]?.body, { ...request, model: memberUpstream(request.model), stream: true });
});


test('compiled gateway rejects malformed and unpromoted models before credential resolution or provider access', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp(deps(provider));
  const malformed = await built.app.request('/v1/chat/completions', { method: 'POST', headers: masterHeaders, body: '{}' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: { code: 'invalid_request', message: 'invalid request body: "model" is required and must be a non-empty string', type: 'invalid_request_error' } });
  const missing = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: 'absent', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: { code: 'model_not_found', message: 'model is not available on this gateway', type: 'invalid_request_error' } });
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});

test('compiled native Anthropic keeps adaptive-only admission at the HTTP boundary', async () => {
  const rejected = providerHarness();
  const rejectedGateway = createCompiledGatewayApp(deps(rejected));
  const rejectedResponse = await rejectedGateway.app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: ANTHROPIC, max_tokens: 2048, messages: [{ role: 'user', content: 'Hi' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
    }),
  });
  assert.equal(rejectedResponse.status, 422);
  assert.deepEqual(await rejectedResponse.json(), {
    type: 'error', error: { code: 'unsupported', type: 'invalid_request_error', message: 'the reasoning control $.reasoning.budgetTokens is not supported by this model; omit it' },
  });
  assert.equal(rejected.credentialFactoryAcquisitions(), 0);
  assert.equal(rejected.secretReads(), 0);
  assert.equal(rejected.calls.length, 0);

  const admitted = providerHarness();
  const admittedGateway = createCompiledGatewayApp(deps(admitted));
  const admittedResponse = await admittedGateway.app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({
      model: ANTHROPIC, max_tokens: 2048, messages: [{ role: 'user', content: 'Hi' }],
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    }),
  });
  assert.equal(admittedResponse.status, 200, await admittedResponse.text());
  assert.equal(admitted.calls.length, 1);
  assert.deepEqual(admitted.calls[0]?.body['thinking'], { type: 'adaptive' });
  assert.deepEqual(admitted.calls[0]?.body['output_config'], { effort: 'high' });
});

test('compiled native Anthropic preserves valid cache controls and rejects unsupported control combinations before dispatch', async () => {
  const provider = providerHarness({ anthropicMessagesResponses: [
    { id: 'msg_cache_one', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT, content: [{ type: 'text', text: 'one' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    { id: 'msg_cache_two', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT, content: [{ type: 'text', text: 'two' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    { id: 'msg_cache_tool', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT, content: [{ type: 'tool_use', id: 'tool_cache', name: 'weather', input: {} }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    { id: 'msg_cache_done', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT, content: [{ type: 'text', text: '22C' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } },
  ] });
  const built = createCompiledGatewayApp(deps(provider));
  const cacheable = [
    {
      model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }],
      tools: [{ name: 'weather', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    },
    {
      model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }],
      system: [{ type: 'text', text: 'System', cache_control: { type: 'ephemeral' } }],
    },
  ];
  for (const body of cacheable) {
    const response = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
  }
  const initial = { model: ANTHROPIC_LENIENT, max_tokens: 32, tools: [{ name: 'weather', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'Use the tool.' }] };
  const first = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify(initial) });
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json() as { readonly content: unknown };
  const toolResult = { ...initial, messages: [...initial.messages, { role: 'assistant', content: firstBody.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_cache', content: '22C', cache_control: { type: 'ephemeral', ttl: '5m' } }] }] };
  const second = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify(toolResult) });
  assert.equal(second.status, 200, await second.clone().text());
  assert.deepEqual(provider.calls.map((call) => call.body), [...cacheable, initial, toolResult].map((body) => ({ ...body, model: memberUpstream(body.model) })));
  const rejected = await built.app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({
    model: ANTHROPIC_LENIENT, max_tokens: 32, messages: [{ role: 'user', content: 'Hi' }],
    thinking: { type: 'enabled', budget_tokens: 128 }, output_config: { effort: 'high' },
  }) });
  // The grammar carries the pair; this Group binds no output effort beside its budget.
  assert.equal(rejected.status, 422);
  assert.equal(provider.credentialFactoryAcquisitions(), 4);
  assert.equal(provider.secretReads(), 4);
  assert.equal(provider.calls.length, 4);
});

test('compiled Responses rejects gateway-uninstalled sensitive input before provider access', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp(deps(provider));
  const response = await built.app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, input: 'Hi', tools: [{ type: 'mcp', server_url: 'https://example.invalid', authorization: 'secret' }] }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: 'invalid_request', message: 'invalid request body: $.tools[0].server_label: expected a string', type: 'invalid_request_error' } });
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.equal(provider.calls.length, 0);
});

test('compiled gateway keeps the admitted tenant when its caller-owned deps object is later mutated', async () => {
  const provider = providerHarness();
  const input = deps(provider);
  const built = createCompiledGatewayApp(input);
  (input as { tenantId: string }).tenantId = 'untrusted-tenant';

  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 200, 'the post-admission caller mutation must not change request addressing');
  assert.equal((await response.json() as { model: string }).model, OPENAI_STRICT);
  assert.equal(provider.credentialFactoryAcquisitions(), 1);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});


test('compiled gateway keeps its admitted credential resolver when a caller later swaps its method', async () => {
  const provider = providerHarness();
  const input = deps(provider);
  const resolver = input.compiled.ports.authentication;
  const built = createCompiledGatewayApp(input);
  (resolver as { resolve: typeof resolver.resolve }).resolve = () => staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'caller-controlled');

  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(provider.calls[0]?.headers.get('authorization'), 'Bearer test-key');
  assert.equal(provider.credentialFactoryAcquisitions(), 1);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});

test('compiled gateway keeps the admitted credential resolver method while allowing its value to rotate', async () => {
  const provider = providerHarness();
  const input = deps(provider);
  const rotatingResolver = {
    value: 'first-key',
    isReady: () => true,
    resolve() {
      return staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => this.value);
    },
  };
  (input.compiled.ports as unknown as { authentication: typeof rotatingResolver }).authentication = rotatingResolver;
  const built = createCompiledGatewayApp(input);
  const request = {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  } as const;

  assert.equal((await built.app.request('/v1/chat/completions', request)).status, 200);
  rotatingResolver.value = 'rotated-key';
  rotatingResolver.resolve = () => staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'caller-controlled');
  assert.equal((await built.app.request('/v1/chat/completions', request)).status, 200);

  assert.equal(provider.calls[0]?.headers.get('authorization'), 'Bearer first-key');
  assert.equal(provider.calls[1]?.headers.get('authorization'), 'Bearer rotated-key');
});

test('compiled gateway rejects an invalid replacement atomically and keeps the serving snapshot', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp(deps(provider));
  const discovery = built.runtime.discovery();
  const invalid = snapshotInput(provider);
  const malformed = { ...invalid.compiled, input: { invalid: true } };

  assert.throws(() => built.runtime.replace({ tenantId: invalid.tenantId, compiled: malformed, bindings: bindings() }));
  assert.deepEqual(built.runtime.discovery(), discovery, 'a rejected candidate must not disturb the installed snapshot');
  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { model: string }).model, OPENAI_STRICT);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});

test('compiled gateway rejects valid cross-tenant replacement candidates before they change the installed snapshot', async () => {
  const provider = providerHarness();
  const built = createCompiledGatewayApp(deps(provider));
  const discovery = built.runtime.discovery();
  const crossTenant = validOtherTenantArtifact();
  assert.equal(validateCompiledProviderConfiguration(crossTenant).tenantId, 'other-tenant');
  const candidate = snapshotInput(provider);

  assert.throws(
    () => built.runtime.replace({ ...candidate, tenantId: crossTenant.tenantId, compiled: { ...candidate.compiled, input: crossTenant } }),
    /tenant/i,
    'the honest alternate tenant must be rejected by the gateway before candidate install',
  );
  assert.deepEqual(built.runtime.discovery(), discovery, 'honest cross-tenant rejection is atomic');
  // The altered artifact is sealed and schema-valid, but the installed direct
  // registry itself intentionally admits only production tenant bindings. This
  // stale declaration case therefore proves atomic registry rejection, not an
  // isolated post-Engine tenant guard.
  assert.throws(
    () => built.runtime.replace({ ...candidate, compiled: { ...candidate.compiled, input: crossTenant } }),
    (error: unknown) => error instanceof CompiledGroupError && error.kind === 'Configuration',
    'a stale gateway tenant must be safely rejected by the installed direct registry',
  );
  assert.deepEqual(built.runtime.discovery(), discovery, 'the stale-gateway-tenant rejection is atomic too');
  const response = await built.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 200, 'both rejected candidates leave the original endpoint serving');
  assert.equal((await response.json() as { model: string }).model, OPENAI_STRICT);
  assert.equal(provider.secretReads(), 1);
  assert.equal(provider.calls.length, 1);
});


test('compiled gateway swaps same-tenant snapshots atomically without moving an in-flight request', async () => {
  const old = deferredProviderHarness();
  const next = providerHarness();
  const built = createCompiledGatewayApp(deps(old.harness, 'old'));
  const request = { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'Hi' }] }) } as const;

  const inFlight = built.app.request('/v1/chat/completions', request);
  let afterReplacement: Response;
  let beforeReplacement: Response;
  try {
    await reachedBeforeAnswer(old.started, inFlight, 'in-flight request upstream');
    built.runtime.replace(snapshotInput(next, 'next'));
    afterReplacement = await built.app.request('/v1/chat/completions', request);
  } finally {
    old.release();
  }
  beforeReplacement = await inFlight;

  assert.equal(afterReplacement.status, 200);
  assert.equal(beforeReplacement.status, 200);
  const afterBody = await afterReplacement.json() as { model: string; marker: string };
  const beforeBody = await beforeReplacement.json() as { model: string; marker: string };
  assert.equal(afterBody.model, OPENAI_STRICT);
  assert.equal(afterBody.marker, 'next');
  assert.equal(beforeBody.model, OPENAI_STRICT);
  assert.equal(beforeBody.marker, 'old');
  assert.equal(old.harness.secretReads(), 1);
  assert.equal(old.harness.calls.length, 1);
  assert.equal(next.secretReads(), 1);
  assert.equal(next.calls.length, 1);
});



test('compiled gateway logs early admission rejection without caller-controlled identity or credential access', async () => {
  const provider = providerHarness();
  const records: RequestLogEntry[] = [];
  const response = await createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) }).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: 'caller-controlled-model-secret', messages: [{ role: 'user', content: 'ignored' }] }),
  });
  assert.equal(response.status, 404);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.secretReads(), 0);
  assert.deepEqual(records, [{
    id: records[0]?.id,
    route: 'compiled:openai.chat-completions',
    model: '', stream: false, status: 404,
    latencyMs: records[0]?.latencyMs,
    error: { kind: 'CompiledGateway', subkind: '404', code: 'model_not_found', message: 'model is not available on this gateway' },
  }]);
  assert.doesNotMatch(JSON.stringify(records[0]), /caller-controlled-model-secret|ignored/);
});

test('an untyped throw on the request path is a 500 whose log line and call row name its cause, never its message', async () => {
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: true });
  try {
    const logs: RequestLogEntry[] = [];
    const backing = createInMemoryResponseContinuationStore();
    async function restoreStoredTurn(): Promise<never> {
      throw new TypeError('stored turn call_SECRETID does not match sk-live-SECRETTOKEN https://user:SECRETPASS@example.test');
    }
    const { app } = createCompiledGatewayApp({
      ...deps(providerHarness()), logger: (entry) => logs.push(entry),
      observability: createObservabilityRecorder({ otelDrains: [embedded.drain] }),
      responseContinuationStore: { ...backing, get: restoreStoredTurn },
    });
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, input: 'Continue', previous_response_id: 'resp_missing' }),
    });
    const wire = await response.text();
    assert.equal(response.status, 500, wire);
    assert.match(wire, /internal_error/);
    embedded.flush();
    const row = embedded.store.db.prepare('SELECT kind, error_code, error_message, error_cause_class, error_check, error_fingerprint FROM spans').get() as Record<string, unknown>;
    assert.deepEqual([row['kind'], row['error_code'], row['error_message']], ['gateway_request_outcome', 'internal_error', null]);
    assert.equal(row['error_cause_class'], 'TypeError');
    assert.match(String(row['error_check']), /^app\.test:(?:Object\.)?restoreStoredTurn$/u);
    assert.match(String(row['error_fingerprint']), /^[0-9a-f]{16}$/u);
    const logged = logs[0]?.error;
    assert.deepEqual([logs.length, logged?.code, logged?.causeClass, logged?.check, logged?.fingerprint],
      [1, 'internal_error', 'TypeError', row['error_check'], row['error_fingerprint']]);
    const read = createObservabilityReadApp({
      masterKeyVerifier: computeMasterKeyVerifier('master', ENV), env: ENV, readModel: embedded.readModel,
      captureText: embedded.captureText, status: () => embedded.status(),
    });
    const expected = {
      httpStatus: 500, code: 'internal_error', type: 'compiled_gateway', retryable: true,
      causeClass: 'TypeError', check: row['error_check'], fingerprint: row['error_fingerprint'],
    };
    const traces = await (await read.request('/v1/traces', { headers: { authorization: 'Bearer master' } })).json() as { data: Array<{ id: string }> };
    const detail = await (await read.request(`/v1/traces/${encodeURIComponent(traces.data[0]!.id)}`, { headers: { authorization: 'Bearer master' } })).json() as { calls: Array<{ error: unknown }> };
    assert.deepEqual(detail.calls[0]?.error, expected);
    // The call list, in both SQL backends, reads its rows through this one mapper.
    const listed = callRowFromSpanRow(embedded.store.db.prepare('SELECT * FROM spans').get() as Record<string, unknown>);
    assert.deepEqual(listed.error, expected);
    const recorded = JSON.stringify([wire, logs, row, detail, listed]);
    assert.doesNotMatch(recorded, /SECRET|does not match|\.ts:\d+/u);
  } finally {
    await embedded.close();
  }
});

test('compiled admission rejection preserves its sanitized trajectory context as one providerless outcome', async () => {
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
  try {
    const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain] });
    const provider = providerHarness();
    const response = await createCompiledGatewayApp({ ...deps(provider), observability: recorder }).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-trajectory-id': 'compiled-admission-rejection' },
      body: JSON.stringify({ model: 'caller-model-secret', messages: [{ role: 'user', content: 'caller-prompt-secret' }] }),
    });
    assert.equal(response.status, 404);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    embedded.flush();
    const span = embedded.store.db.prepare('SELECT kind, provider, model, status, error_http_status, error_code, error_type, request_json, response_json, error_message FROM spans').get() as Record<string, unknown>;
    assert.equal(span['kind'], 'gateway_request_outcome');
    assert.equal(span['provider'], null);
    assert.equal(span['model'], null);
    assert.equal(span['status'], 'error');
    assert.equal(span['error_http_status'], 404);
    assert.equal(span['error_code'], 'model_not_found');
    assert.equal(span['error_type'], 'compiled_gateway');
    assert.equal(span['request_json'], null);
    assert.equal(span['response_json'], null);
    assert.equal(span['error_message'], null);
    const read = createObservabilityReadApp({
      masterKeyVerifier: computeMasterKeyVerifier('master', ENV), env: ENV, readModel: embedded.readModel,
      captureText: embedded.captureText, status: () => embedded.status(),
    });
    const traces = await read.request('/v1/traces', { headers: { authorization: 'Bearer master' } });
    const body = await traces.json() as { data: Array<{ id: string; callCount: number; clientTrajectoryId?: string; sessionSource?: string }> };
    assert.equal(traces.status, 200);
    assert.equal(body.data.length, 1);
    // The trajectory an authenticated caller named is its key's session.
    assert.match(body.data[0]?.id ?? '', /^ses_/);
    assert.deepEqual([body.data[0]?.sessionSource, body.data[0]?.clientTrajectoryId], ['header', 'compiled-admission-rejection']);
    assert.equal(body.data[0]?.callCount, 1, 'one request outcome, never a provider retry/attempt');
    const usage = await read.request('/v1/usage?groupBy=provider', { headers: { authorization: 'Bearer master' } });
    const usageBody = await usage.json() as { data: unknown[]; summary: { calls: number } };
    assert.equal(usage.status, 200);
    assert.deepEqual(usageBody.data, [], 'providerless outcomes never create a null provider rollup');
    assert.equal(usageBody.summary.calls, 0, 'providerless outcomes contribute zero provider calls/usage');
  } finally {
    await embedded.close();
  }
});

test('model-not-found requests retain only a bounded printable requested model in local reads, never telemetry', async () => {
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
  const telemetry: unknown[] = [];
  const expected = `invented-missing-${'z'.repeat(110)}😀`;
  try {
    const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain, {
      export: (payload, call) => { telemetry.push([payload, call]); },
    }] });
    const response = await createCompiledGatewayApp({ ...deps(providerHarness()), observability: recorder }).app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: `invented-\u0000\n\u001b\u007f\u0085missing-${'z'.repeat(110)}${'😀'.repeat(200)}`, messages: [{ role: 'user', content: 'synthetic prompt' }] }),
    });
    assert.equal(response.status, 404);
    embedded.flush();
    const read = createObservabilityReadApp({
      masterKeyVerifier: computeMasterKeyVerifier('master', ENV), env: ENV, readModel: embedded.readModel,
      captureText: embedded.captureText, status: () => embedded.status(),
    });
    const headers = { authorization: 'Bearer master' };
    const traces = await (await read.request(`/v1/traces?model=${encodeURIComponent(expected)}`, { headers })).json() as { data: Array<{ id: string }> };
    assert.equal(traces.data.length, 1);
    const detail = await (await read.request(`/v1/traces/${encodeURIComponent(traces.data[0]!.id)}`, { headers })).json() as { calls: Array<{ requestedModel?: string; model: string | null; provider: string | null }> };
    assert.equal(detail.calls[0]?.requestedModel, expected);
    assert.equal(detail.calls[0]?.model, null);
    assert.equal(detail.calls[0]?.provider, null);
    assert.equal(embedded.store.db.prepare('SELECT requested_model FROM spans').get()?.['requested_model'], expected);
    assert.equal(telemetry.length, 1);
    assert.doesNotMatch(JSON.stringify(telemetry), /invented-|requestedModel|requested_model/u);
  } finally {
    await embedded.close();
  }
});


test('compiled admission rejection treats a blank trajectory header as absent', async () => {
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
  try {
    const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain] });
    const response = await createCompiledGatewayApp({ ...deps(providerHarness()), observability: recorder }).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-trajectory-id': '   ' },
      body: JSON.stringify({ model: 'caller-model-secret', messages: [{ role: 'user', content: 'caller-prompt-secret' }] }),
    });
    assert.equal(response.status, 404);
    embedded.flush();
    const read = createObservabilityReadApp({
      masterKeyVerifier: computeMasterKeyVerifier('master', ENV), env: ENV, readModel: embedded.readModel,
      captureText: embedded.captureText, status: () => embedded.status(),
    });
    const traces = await read.request('/v1/traces', { headers: { authorization: 'Bearer master' } });
    const body = await traces.json() as { data: Array<{ id: string; callCount: number }> };
    assert.equal(body.data.length, 1);
    assert.notEqual(body.data[0]?.id, '   ');
    assert.equal(body.data[0]?.callCount, 1, 'the fallback outcome remains one providerless request');
  } finally {
    await embedded.close();
  }
});



test('compiled gateway logs a safe terminal record for upstream failure and leaves a throwing logger noninterfering', async () => {
  const provider = providerHarness();
  const base = deps(provider);
  const records: RequestLogEntry[] = [];
  const app = createCompiledGatewayApp({
    ...base,
    compiled: {
      ...base.compiled,
      ports: {
        ...base.compiled.ports,
        fetchImpl: async () => new Response('provider-origin-diagnostic', { status: 503 }),
      },
    },
    logger: (entry) => records.push(entry),
  });
  const response = await app.app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'ignored' }] }),
  });
  assert.equal(response.status, 503);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, 503);
  assert.equal(records[0]?.model, OPENAI_STRICT);
  assert.equal(typeof records[0]?.groupId, 'string');
  assert.equal(records[0]?.deploymentId, undefined, 'a failed pre-response attempt does not invent a selected deployment');
  // The public vocabulary stays closed; the operator log alone carries the
  // provider's own error body.
  assert.deepEqual(records[0]?.error, {
    kind: 'CompiledGateway', subkind: '503', code: 'provider_unavailable', message: 'upstream unavailable',
    upstream: { status: 503, body: 'provider-origin-diagnostic' },
  });
  assert.doesNotMatch(JSON.stringify(records[0]), /ignored/);
  assert.doesNotMatch(await response.text(), /provider-origin-diagnostic/);

  const unaffected = await createCompiledGatewayApp({ ...deps(providerHarness()), logger: () => { throw new Error('logger failure'); } }).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'still served' }] }),
  });
  assert.equal(unaffected.status, 200);

  let disabledSinkCalls = 0;
  const disabled = await createCompiledGatewayApp({
    ...deps(providerHarness()),
    observabilityEnabled: false,
    observability: { sinkFor: () => ({ onRequestStart: () => { disabledSinkCalls += 1; } }) },
    logger: () => undefined,
  }).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'still served' }] }),
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabledSinkCalls, 0, 'explicit observability opt-out remains effective');

  let throwingSinkCalls = 0;
  const throwingSink = await createCompiledGatewayApp({
    ...deps(providerHarness()),
    observability: {
      sinkFor: () => ({
        onRequestStart: () => { throwingSinkCalls += 1; throw new Error('sink failure'); },
        onResponse: () => { throwingSinkCalls += 1; throw new Error('sink failure'); },
      }),
    },
    logger: () => undefined,
  }).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI_STRICT, messages: [{ role: 'user', content: 'still served' }] }),
  });
  assert.equal(throwingSink.status, 200);
  assert.equal(throwingSinkCalls, 2, 'best-effort observability must not affect execution');
});

test('compiled gateway logs only final success after a trusted two-member retry', async () => {
  const source = syntheticFourthCompiled({ twoMembers: true });
  let attempts = 0;
  const composition = syntheticFourthComposition(source, () => defineProvider({
    name: 'synthetic-fourth-provider', capabilities: [] as const,
    analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    },
    async invoke(request: CanonicalResponseRequest) {
      attempts += 1;
      if (attempts === 1) {
        throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'synthetic-fourth-provider', model: request.model, message: 'first-provider-secret' });
      }
      return {
        responses: [{ id: 'synthetic-response', object: 'response', provider: 'synthetic', model: request.model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' } }],
        coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
      };
    },
  }));
  const records: RequestLogEntry[] = [];
  const app = createCompiledGatewayApp({
    tenantId: source.tenantId,
    compiled: { input: source, composition, ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() } },
    bindings: [{
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
      method: 'POST', path: '/v1/synthetic-fourth-retry',
      codec: { decode: () => ({ model: 'synthetic-fourth', input: 'safe synthetic input' }), encode: () => ({ ok: true }) },
    }],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
    logger: (entry) => records.push(entry),
  });
  const response = await app.app.request('/v1/synthetic-fourth-retry', { method: 'POST', headers: masterHeaders, body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, 200);
  assert.equal(records[0]?.error, undefined);
  assert.equal(typeof records[0]?.deploymentId, 'string');
  assert.doesNotMatch(JSON.stringify(records[0]), /first-provider-secret/);
});

// Claude Code sends Anthropic-native conventions that have no carrier on a
// cross-dialect target. Each case below is the exact rejection a live client
// receives today; the compiled group's reviewed admission is the only thing
// that may turn one into a reported drop.
const CLAUDE_CODE_NO_OP_BETAS = [
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'thinking-token-count-2026-05-13',
  'context-management-2025-06-27',
  'prompt-caching-scope-2026-01-05',
  'mid-conversation-system-2026-04-07',
  'effort-2025-11-24',
  'mid-conversation-tool-changes-2026-07-01',
  'afk-mode-2026-01-31',
  'structured-outputs-2025-11-13',
] as const;


function claudeCodeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Hi' }],
    ...overrides,
  };
}




test('a strict cross-dialect Messages group names each breakpoint it refuses', async () => {
  for (const stream of [false, true]) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request('/v1/messages', {
      method: 'POST',
      headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({
        model: OPENAI, max_tokens: 32, stream, messages: [{ role: 'user', content: 'Look x up.' }],
        tools: [{ name: 'lookup', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
      }),
    });
    const body = await response.json() as { readonly error: { readonly code: string; readonly message: string } };
    assert.equal(response.status, 422, JSON.stringify(body));
    assert.equal(body.error.code, 'unsupported');
    assert.match(body.error.message, /: \$\.tools\[0\]\.cache_control$/);
    assert.equal(provider.calls.length, 0);
  }
});







test('Chat Groups that bind no reasoning contract still refuse reasoning_effort before dispatch', async () => {
  const compiledArtifact = validateCompiledProviderConfiguration(compiledDocument());
  const capabilities = new Map(compiledArtifact.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition.capabilityId]));
  const unbound = compiledArtifact.deploymentGroups.filter((group) => servesOwnId(group, 'openai.chat-completions')
    && !singleWireOperation(group).effectiveBehaviorBindings.some((binding) => capabilities.get(binding.behaviorContractId)?.startsWith('reasoning.') === true));
  assert.ok(unbound.length > 0, 'the catalogue serves no Chat Group without a reasoning contract');
  const drops = (group: (typeof unbound)[number]) => singleWireOperation(group).fidelityAdmission.degradationDecisions
    .some((decision) => decision.degradationId === 'drop-unbound-reasoning-effort');
  assert.ok(unbound.some(drops), 'the catalogue serves no Chat Group that drops an unbound effort');
  for (const group of unbound) {
    const model = group.publicModelId;
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const post = (headers: Record<string, string>) => app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, ...headers },
      body: JSON.stringify({ model, reasoning_effort: 'low', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const response = await post({ 'x-tokedex-fidelity-policy': 'strict' });
    assert.equal(response.status, 422, `${model}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 0, model);
    if (!drops(group)) continue;
    // A Group that approves the drop serves the effort-free request at its best-effort default, and reports the loss.
    const dropped = await post({});
    assert.equal(dropped.status, 200, `${model}: ${await dropped.clone().text()}`);
    assert.equal(provider.calls.length, 1, model);
    assert.equal(provider.calls[0]?.body.reasoning_effort, undefined, model);
    assert.equal((provider.calls[0]?.body.reasoning as { effort?: unknown } | undefined)?.effort, undefined, model);
    const report = JSON.parse(dropped.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { policy: string; degradations: { path: string }[] };
    assert.equal(report.policy, 'best_effort', model);
    assert.ok(report.degradations.some((degradation) => degradation.path === '$.reasoning.effort'), JSON.stringify(report));
  }
});


test('the adaptive Anthropic route refuses an off switch combined with another reasoning control before dispatch', async () => {
  const messages = [{ role: 'user', content: 'Hi' }];
  for (const [label, path, body, status] of [
    ['Messages disabled + budget', '/v1/messages', claudeCodeBody({ model: ANTHROPIC, thinking: { type: 'disabled', budget_tokens: 2048 } }), 400],
    ['Messages disabled + display', '/v1/messages', claudeCodeBody({ model: ANTHROPIC, thinking: { type: 'disabled', display: 'omitted' } }), 422],
    ['Responses none + adaptive mode', '/v1/responses', { model: ANTHROPIC, input: 'Hi', reasoning: { effort: 'none', mode: 'adaptive' } }, 422],
    ['Responses none + manual mode', '/v1/responses', { model: ANTHROPIC, input: 'Hi', reasoning: { effort: 'none', mode: 'manual' } }, 422],
    ['Responses none + thinking object', '/v1/responses', { model: ANTHROPIC, input: 'Hi', reasoning: { effort: 'none', thinking: { type: 'enabled', budget_tokens: 2048 } } }, 422],
    ['Responses none + budget', '/v1/responses', { model: ANTHROPIC, input: 'Hi', reasoning: { effort: 'none', budget_tokens: 2048 } }, 422],
    ['Chat none + verbosity', '/v1/chat/completions', { model: ANTHROPIC, messages, reasoning_effort: 'none', verbosity: 'low' }, 400],
    ['Chat none + thinking budget', '/v1/chat/completions', { model: ANTHROPIC, messages, reasoning_effort: 'none', thinking: { type: 'enabled', budget_tokens: 2048 } }, 400],
  ] as const) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request(path, { method: 'POST', headers: masterHeaders, body: JSON.stringify(body) });
    assert.equal(response.status, status, `${label}: ${await response.clone().text()}`);
    assert.equal(provider.calls.length, 0, label);
    if (status === 422 && path === '/v1/messages') {
      const { error } = await response.json() as { readonly error: { readonly message: string } };
      assert.equal(error.message, 'request cannot be represented by this deployment without losing required state: $.reasoning.display', label);
    }
  }
});


test('cross-dialect Messages groups still refuse thinking disabled with an output effort before dispatch', async () => {
  for (const model of [GOOGLE, OPENAI] as const) {
    for (const effort of ['low', 'high', 'max'] as const) {
      for (const stream of [false, true]) {
        const provider = providerHarness();
        const { app } = createCompiledGatewayApp(deps(provider));
        const response = await app.request('/v1/messages', {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify(claudeCodeBody({ model, stream, thinking: { type: 'disabled' }, output_config: { effort } })),
        });
        assert.equal(response.status, 400, `${model}/${effort}/stream=${stream}: ${await response.clone().text()}`);
        assert.equal((await response.json() as { error: { message: string } }).error.message, 'invalid request');
        assert.equal(provider.calls.length, 0, `${model}/${effort}/stream=${stream}`);
      }
    }
  }
});


// A named budget is an instruction, not a hint: no reviewed rule approves it.
// Gemini 3.5 Flash-Lite binds a thinking budget, so an Anthropic manual
// budget reaches it natively as thinkingBudget; Luna has none, so strict
// refuses it (best effort drops it, tested with the drop).
test('a cross-dialect Messages group serves a named thinking budget where the model binds one, and refuses it under strict where not', async () => {
  for (const fidelity of ['strict', 'best_effort'] as const) {
    const provider = providerHarness();
    const records: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
    const response = await app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity },
      body: JSON.stringify(claudeCodeBody({ model: GOOGLE, max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 } })),
    });
    assert.equal(response.status, 200, `${fidelity}: ${await response.text()}`);
    assert.deepEqual((provider.calls[0]?.body.generationConfig as { thinkingConfig?: unknown } | undefined)?.thinkingConfig, { thinkingBudget: 2048 }, fidelity);
    assert.deepEqual(records[0]?.fidelityDegradations, undefined, fidelity);
  }
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify(claudeCodeBody({ model: OPENAI, thinking: { type: 'enabled', budget_tokens: 2048 } })),
  });
  assert.equal(response.status, 422, await response.text());
  assert.equal(provider.calls.length, 0);
});




// A synthesised stand-in for Claude Code's first request: the same shape and
// the same controls, with its own prompt text.
function claudeCodeFullBody(model: string): Record<string, unknown> {
  return {
    model,
    max_tokens: 512,
    stream: true,
    system: [
      { type: 'text', text: 'You are a coding agent.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Prefer the smallest change that works.' },
    ],
    messages: [
      { role: 'user', content: 'List the files.' },
      { role: 'system', content: 'The working directory changed.' },
    ],
    tools: [
      { name: 'Bash', description: 'Run a shell command', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
      { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, cache_control: { type: 'ephemeral' } },
      { name: 'Edit', description: 'Edit a file', input_schema: { type: 'object', properties: { path: { type: 'string' }, patch: { type: 'string' } }, required: ['path', 'patch'] } },
    ],
    thinking: { type: 'adaptive', display: 'omitted' },
    output_config: { effort: 'high' },
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    metadata: { user_id: 'user_synthetic' },
  };
}

test("a Gemini Messages group serves Claude Code's full request shape", async () => {
  const provider = providerHarness();
  const records: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
  const response = await app.request('/v1/messages', {
    method: 'POST',
    headers: { ...masterHeaders, 'anthropic-beta': CLAUDE_CODE_NO_OP_BETAS.join(',') },
    body: JSON.stringify(claudeCodeFullBody(GOOGLE)),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(provider.calls.length, 1);
  const wire = JSON.stringify(provider.calls[0]?.body ?? {});
  // The admitted thinking level reached the wire; every approved drop did not.
  assert.match(wire, /"thinkingLevel":"high"/);
  assert.doesNotMatch(wire, /cache_control|user_synthetic|clear_thinking|anthropic/i);
  assert.equal(provider.calls[0]?.headers.get('anthropic-beta'), null);
  // Both instruction blocks and the trailing system turn reached Gemini's
  // systemInstruction rather than being dropped.
  assert.match(wire, /working directory changed/);
  assert.match(wire, /smallest change that works/);
  const applied = records[0]?.fidelityDegradations ?? [];
  for (const code of [
    'provider.degradation.google.public_beta_omitted',
    'provider.degradation.google.cache_control_omitted',
    'provider.degradation.google.request_metadata_omitted',
    'provider.degradation.google.context_management_noop',
    'provider.degradation.google.reasoning_control_omitted',
    'provider.degradation.google.reasoning_display_noop',
    'provider.degradation.google.non_leading_instruction_hoisted',
  ]) {
    assert.ok(applied.includes(code), `${code} missing from ${JSON.stringify(applied)}`);
  }
});

test('Claude Code thinking updates follow the configured cross-dialect beta policy', async () => {
  const provider = providerHarness();
  const records: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
  const post = (policy: 'strict' | 'best_effort') => app.request('/v1/messages', {
    method: 'POST',
    headers: { ...masterHeaders, 'anthropic-beta': 'thinking-display-updates-2026-08-18', 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ ...claudeCodeFullBody(GOOGLE), thinking: { type: 'adaptive', display: 'updates' } }),
  });
  const strict = await post('strict');
  assert.equal(strict.status, 422);
  assert.equal(provider.calls.length, 0);

  const bestEffort = await post('best_effort');
  const streamed = await bestEffort.text();
  assert.equal(bestEffort.status, 200, streamed);
  assert.match(streamed, /event: message_stop/);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]!.headers.get('anthropic-beta'), null);
  assert.doesNotMatch(JSON.stringify(provider.calls[0]!.body), /display|updates/);
  assert.ok(records.at(-1)?.fidelityDegradations?.includes('provider.degradation.google.public_beta_omitted'));
});






// A Codex text turn: stateless, with the reasoning-replay include and the
// cache key it always sends. The signed Gemini part has no Responses carrier.
const CODEX_SIGNED_GOOGLE_RESPONSE = {
  responseId: 'codex-signed-response',
  candidates: [{
    index: 0,
    content: { role: 'model', parts: [{ text: 'Hello.', thoughtSignature: 'cHJpdmF0ZS1zdGF0ZQ==' }] },
    finishReason: 'STOP',
  }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
};

const CODEX_SIGNED_GOOGLE_STREAM = [{
  responseId: 'codex-signed-stream',
  modelVersion: GOOGLE,
  candidates: [{
    index: 0,
    content: { role: 'model', parts: [{ text: 'Hello.', thoughtSignature: 'cHJpdmF0ZS1zdGF0ZQ==' }] },
    finishReason: 'STOP',
  }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
}] as const;

function signedGoogleHarness(): ProviderHarness {
  const base = providerHarness();
  return {
    ...base,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('generativelanguage.googleapis.com')) return base.fetch(input, init);
      base.calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return url.includes(':streamGenerateContent') ? googleSse(CODEX_SIGNED_GOOGLE_STREAM) : Response.json(CODEX_SIGNED_GOOGLE_RESPONSE);
    },
  };
}


test('a streamed stateless Responses turn on Gemini is served under strict with no drop, its content signatures kept off the wire', async () => {
  for (const model of [GOOGLE, 'aa/google']) {
    const provider = signedGoogleHarness();
    const records: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model, input: 'Hi', max_output_tokens: 32, store: false, stream: true }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, `${model}: ${wire}`);
    assert.equal(provider.calls.length, 1, model);
    assert.match(wire, /event: response\.completed/, model);
    assert.match(wire, /Hello\./, model);
    assert.equal(response.headers.get('x-tokedex-fidelity-policy'), 'strict', model);
    assert.doesNotMatch(wire, /cHJpdmF0ZS1zdGF0ZQ==|thought_signature|provider_replay_state|providerState|internal_error/, model);
    assert.deepEqual(records[0]?.fidelityDegradations, undefined, model);
  }
});



// A stateless Gemini tool loop loses nothing on its first turn. The call's
// signature leaves on the Responses wire as extra_content, streamed or not,
// and the continuation ledger keeps it by call_id, so a later turn that
// replays the call without it is still sent signed. A call the ledger no
// longer holds (expired, or on another replica) reaches the loss point:
// strict refuses it, naming the call, and best effort sends Gemini's
// documented placeholder.
function completedOutput(wire: string, stream: boolean): readonly Record<string, unknown>[] {
  if (!stream) return (JSON.parse(wire) as { output: Record<string, unknown>[] }).output;
  const completed = wire.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as { type?: string; response?: { output: Record<string, unknown>[] } })
    .find((event) => event.type === 'response.completed');
  return completed?.response?.output ?? [];
}


test('a stored Responses turn on Gemini keeps the signed content state in custody without a drop', async () => {
  const provider = signedGoogleHarness();
  const records: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
  const response = await app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, input: 'Hi', max_output_tokens: 32 }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.doesNotMatch(body, /cHJpdmF0ZS1zdGF0ZQ==/);
  assert.deepEqual(records[0]?.fidelityDegradations, undefined);
});









test("an empty reasoning object, as Codex sends with its summary off, asks for nothing and is served", async () => {
  // model_reasoning_summary = "none" makes Codex send `reasoning: {}`. It states
  // no control, so no Group's reasoning requirements apply to it.
  // flash-lite refuses a strict store:false request on its own replay-state
  // rule, whatever the reasoning, so it is asked at best effort.
  for (const [model, policy] of [
    [OPENAI, 'strict'], [OPENAI_STRICT, 'strict'], [ANTHROPIC_LENIENT, 'strict'],
    [GOOGLE, 'best_effort'], ['aa/fast', 'strict'], ['aa/openai-fast', 'strict'],
  ] as const) {
    for (const stream of [false, true]) {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, input: 'Hi', store: false, stream, reasoning: {} }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, `${model} stream ${stream}: ${text}`);
      assert.equal(provider.calls.length, 1, model);
      const wire = JSON.stringify(provider.calls[0]?.body ?? {});
      assert.doesNotMatch(wire, /"effort"|"summary"|"thinking[A-Za-z]*"|"includeThoughts"/u, `${model}: nothing is stated upstream`);
    }
  }
});

// Haiku summarizes its thinking by default, so a Responses caller's automatic
// summary is native there: the thinking it returns comes back as summary parts.
test('Manual-budget Anthropic Responses Groups serve an automatic reasoning summary natively under strict', async () => {
  for (const model of [ANTHROPIC_LENIENT]) {
    const provider = providerHarness({ anthropicMessagesResponse: {
      id: 'msg_summary', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT,
      content: [{ type: 'thinking', thinking: 'Weigh the options.', signature: 'sig_summary' }, { type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 },
    } });
    const records: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
    const request = (reasoning: Record<string, unknown>) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model, input: 'Hi', max_output_tokens: 2048, store: false, reasoning }),
    });
    const thinking = await request({ summary: 'auto', budget_tokens: 1024 });
    const text = await thinking.text();
    assert.equal(thinking.status, 200, `${model}: ${text}`);
    assert.deepEqual(records[0]?.fidelityDegradations ?? [], [], model);
    assert.deepEqual(provider.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 1024 }, model);
    assert.doesNotMatch(JSON.stringify(provider.calls[0]?.body ?? {}), /summary|display/, model);
    const output = (JSON.parse(text) as { output: { type: string; summary?: unknown }[] }).output;
    assert.deepEqual(output.find((item) => item.type === 'reasoning')?.summary, [{ type: 'summary_text', text: 'Weigh the options.' }], model);
    // With no thinking asked for there is nothing to summarize, and nothing is lost.
    const bare = await request({ summary: 'auto' });
    assert.equal(bare.status, 200, `${model}: ${await bare.text()}`);
    assert.deepEqual(records[1]?.fidelityDegradations ?? [], [], model);
    // Only the automatic summary is admitted.
    const detailed = await request({ summary: 'detailed', budget_tokens: 1024 });
    assert.equal(detailed.status, 422, `${model}: ${await detailed.text()}`);
    assert.equal(provider.calls.length, 2, model);
  }
});

// Runs on the shipped catalogue on purpose: which models take a named effort
// beside a manual budget, and still summarize the thinking, is reviewed input.
test('a shipped Claude Group that takes both an effort and a thinking budget serves an automatic summary of budgeted thinking under strict', async () => {
  const shipped = productionGatewayTestAuthority();
  const original = validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json'));
  const deployments = new Map(original.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const serving = (candidate: (typeof original.deploymentGroups)[number]) => candidate.deploymentIds.map((id) => deployments.get(id)).find((member) => {
    const wire = member?.native !== undefined && 'messagesWire' in member.native ? member.native.messagesWire : undefined;
    return member?.providerApiId === 'anthropic-messages' && wire?.adaptiveThinking === 'absent' && wire.outputEffort === 'accepted';
  });
  const group = original.deploymentGroups.find((candidate) => servesCalls(candidate) && candidate.clientDialectId === 'openai.responses' && serving(candidate) !== undefined);
  if (group === undefined) throw new Error('the shipped catalogue serves no Responses Group on an Anthropic model that takes an effort but no adaptive thinking');
  const member = serving(group)!;
  // Effort alone turns on no thinking, so a summary with no budget has nothing to summarize and nothing to report.
  for (const { effort, budget } of [{ budget: 2048 }, { budget: 2048, effort: 'high' }, { effort: 'high' }] as { effort?: string; budget?: number }[]) {
    const label = `effort ${String(effort)}, budget ${String(budget)}`;
    const provider = providerHarness({ anthropicMessagesResponse: {
      id: 'msg_summary', type: 'message', role: 'assistant', model: member.upstreamModelId,
      content: [...(budget === undefined ? [] : [{ type: 'thinking', thinking: 'Weigh the options.', signature: 'sig_summary' }]), { type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 },
    } });
    const records: RequestLogEntry[] = [];
    const response = await createCompiledGatewayApp({ ...depsWithCompiledInput(provider, original, shipped), logger: (entry) => records.push(entry) }).app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict', 'x-tokedex-provider': member.providerId },
      body: JSON.stringify({ model: group.publicModelId, input: 'Hi', max_output_tokens: 4096, store: false, reasoning: { summary: 'auto', ...(budget === undefined ? {} : { budget_tokens: budget }), ...(effort === undefined ? {} : { effort }) } }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${label}: ${text}`);
    assert.equal(provider.calls.length, 1);
    assert.deepEqual(provider.calls[0]!.body.thinking, budget === undefined ? undefined : { type: 'enabled', budget_tokens: budget }, label);
    assert.deepEqual(provider.calls[0]!.body.output_config, effort === undefined ? undefined : { effort }, label);
    assert.equal(records.length, 1, label);
    assert.deepEqual(records[0]!.fidelityDegradations ?? [], [], label);
    const output = (JSON.parse(text) as { output: { type: string; summary?: unknown }[] }).output;
    assert.deepEqual(output.find((item) => item.type === 'reasoning')?.summary, budget === undefined ? undefined : [{ type: 'summary_text', text: 'Weigh the options.' }], label);
    assert.equal(output.some((item) => item.type === 'reasoning'), budget !== undefined, label);
  }
});

// Copilot declares apply_patch as a custom tool with a Lark grammar.
const APPLY_PATCH_CUSTOM = {
  name: 'apply_patch', description: 'Use the `apply_patch` tool to edit files.',
  format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch hunk+ end_patch' },
} as const;
const APPLY_PATCH = '*** Begin Patch\n*** Add File: café.txt\n+"quoted" \\ tab\t✓\n*** End Patch\n';
const BASH_TOOL = { type: 'function', name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } as const;
const BASH_CHAT_TOOL = { type: 'function', function: { name: 'bash', parameters: BASH_TOOL.parameters } } as const;

test('shipped routes that require explicit tool choice reject automatic and omitted choices before dispatch', async () => {
  const shipped = productionGatewayTestAuthority();
  const explicit = new Set(shipped.input.deployments.filter((deployment) =>
    deployment.operations.some((operation) => operation.requiresExplicitToolChoice)).map((deployment) => deployment.deploymentId));
  const models = new Set(shipped.input.deploymentGroups.filter((group) => group.enabled && group.addressable !== false
    && group.deploymentIds.length === 1 && explicit.has(group.deploymentIds[0]!)).map((group) => group.publicModelId));
  assert.ok(models.size > 0);
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
  const messages = [{ role: 'user', content: 'Check the date' }];
  const requests = [
    { path: '/v1/chat/completions', body: { messages, tools: [BASH_CHAT_TOOL] }, auto: 'auto' },
    { path: '/v1/responses', body: { input: 'Check the date', store: false, tools: [BASH_TOOL] }, auto: 'auto' },
    { path: '/v1/messages', body: { messages, max_tokens: 128, tools: [{ name: 'bash', input_schema: BASH_TOOL.parameters }] }, auto: { type: 'auto' } },
  ];
  for (const model of models) for (const { path, body, auto } of requests) {
    for (const policy of ['strict', 'best_effort']) for (const stale of [false, true]) {
      for (const tool_choice of [undefined, auto]) {
        const response = await app.request(path, {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy, ...(stale ? { 'x-tokedex-tool-once': 'bash' } : {}) },
          body: JSON.stringify({ model, ...body, tool_choice }),
        });
        const text = await response.text();
        assert.equal(response.status, 422, `${model} ${path} ${policy}: ${text}`);
        assert.match(text, /\$\.toolChoice/u);
        assert.equal(provider.calls.length, 0);
      }
    }
  }
});

test('automatic tool selection survives two consecutive tool rounds with a stale header on each API', async () => {
  const user = { role: 'user', content: 'Check the date and time' };
  const calls = ['date', 'time'].map((command) => ({
    id: 'call_' + command, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) },
  }));
  const actions = calls.map((call) => ({
    id: 'chatcmpl_' + call.id, object: 'chat.completion', created: 1, model: OPENAI_CHAT_ONLY,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
  }));
  for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/responses']) {
    const answer = { ...actions[0], choices: [{ index: 0, message: { role: 'assistant', content: 'Both checks complete' }, finish_reason: 'stop' }] };
    const provider = providerHarness({ openAiChatResponses: [...actions, answer] });
    const { app } = createCompiledGatewayApp(deps(provider));
    for (let turn = 0; turn <= calls.length; turn++) {
      const history = calls.slice(0, turn);
      const body = path === '/v1/responses' ? {
        tools: [BASH_TOOL], store: false, tool_choice: 'auto',
        input: [{ type: 'message', ...user }, ...history.flatMap(({ id, function: fn }) => [
          { type: 'function_call', call_id: id, name: fn.name, arguments: fn.arguments },
          { type: 'function_call_output', call_id: id, output: id },
        ])],
      } : path === '/v1/messages' ? {
        max_tokens: 128, tools: [{ name: 'bash', input_schema: BASH_TOOL.parameters }], tool_choice: { type: 'auto' },
        messages: [user, ...history.flatMap(({ id, function: fn }) => [
          { role: 'assistant', content: [{ type: 'tool_use', id, name: fn.name, input: JSON.parse(fn.arguments) }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: id }] },
        ])],
      } : {
        tools: [BASH_CHAT_TOOL], tool_choice: 'auto',
        messages: [user, ...history.flatMap((call) => [
          { role: 'assistant', content: null, tool_calls: [call] },
          { role: 'tool', tool_call_id: call.id, content: call.id },
        ])],
      };
      const response = await app.request(path, {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-tool-once': 'bash' },
        body: JSON.stringify({ model: OPENAI_CHAT_ONLY, ...body }),
      });
      const result = await response.text();
      assert.equal(response.status, 200, result);
      assert.ok(result.includes(calls[turn]?.id ?? 'Both checks complete'), result);
      const upstream = provider.calls[turn]!.body.messages as { role: string; tool_call_id?: string }[];
      assert.deepEqual(upstream.filter((message) => message.role === 'tool').map((message) => message.tool_call_id), history.map((call) => call.id));
    }
    assert.deepEqual(provider.calls.map(({ body }) => body.tool_choice), ['auto', 'auto', 'auto'], path);
    assert.ok(provider.calls.every(({ headers }) => !headers.has('x-tokedex-tool-once')));
  }
});

test('public Responses custom tools are refused under strict before credentials and roundtrip by default at best effort on every kind of member', async () => {
  const shipped = productionGatewayTestAuthority();
  // A direct model's Responses Group over a reviewed Chat or Anthropic member reshapes a custom tool only at best effort, the default.
  const groups = shipped.input.deploymentGroups.filter((group) => [
    'openai-responses-claude-haiku-5-5', 'openai-responses-claude-sonnet-5-5',
    'fireworks-kimi-k3-responses', 'deepinfra-glm-5-3-responses',
  ].includes(group.groupId));
  assert.equal(groups.length, 4);
  await withBlockedAmbientFetch(async () => {
    for (const group of groups) {
      const provider = providerHarness({
        anthropicMessagesResponses: [
          { id: 'msg_patch', type: 'message', role: 'assistant', model: group.publicModelId, content: [{ type: 'tool_use', id: 'call_patch', name: 'apply_patch', input: { input: APPLY_PATCH } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 } },
          { id: 'msg_patch_ok', type: 'message', role: 'assistant', model: group.publicModelId, content: [{ type: 'text', text: 'APPLY_PATCH_OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 } },
        ],
        openAiChatResponses: [
          { id: 'chatcmpl_patch', object: 'chat.completion', created: 0, model: group.publicModelId, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: APPLY_PATCH }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
          { id: 'chatcmpl_patch_ok', object: 'chat.completion', created: 0, model: group.publicModelId, choices: [{ index: 0, message: { role: 'assistant', content: 'APPLY_PATCH_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
        ],
      });
      const admitted = compiled(provider, undefined, undefined, shipped);
      const { app } = createCompiledGatewayApp({ ...deps(provider), ...admitted });
      const post = (policy?: string, input: unknown = 'Add an inert file.') => app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
        body: JSON.stringify({ model: group.publicModelId, input, tools: [{ type: 'custom', name: 'apply_patch', format: { type: 'text' } }], max_output_tokens: 2048, store: false, stream: false }),
      });
      const refused = await post('strict');
      assert.equal(refused.status, 422, `${group.groupId}: ${await refused.clone().text()}`);
      assert.match(await refused.text(), /only at best effort/u);
      assert.equal(refused.headers.get('x-tokedex-fidelity-v1'), null);
      assert.equal(refused.headers.get('x-tokedex-fidelity-policy'), null);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
      const code = singleWireOperation(group).fidelityAdmission.degradationDecisions.find((decision) => decision.degradationId === 'custom-tool-as-string-function')!.resultContract.reportCode;
      const checkDisclosure = (response: Response) => {
        assert.equal(response.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
        const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations: { code: string }[] };
        assert.deepEqual(report.degradations.map((entry) => entry.code), [code]);
      };
      // A request naming no policy is served at the Group's best-effort default.
      assert.equal(singleWireOperation(group).fidelityAdmission.defaultMode, 'best_effort', group.groupId);
      const first = await post();
      assert.equal(first.status, 200, await first.clone().text());
      checkDisclosure(first);
      const body = await first.json() as { output: Record<string, unknown>[] };
      const call = body.output.find((item) => item.type === 'custom_tool_call')!;
      assert.deepEqual({ name: call.name, input: call.input, call_id: call.call_id }, { name: 'apply_patch', input: APPLY_PATCH, call_id: 'call_patch' });
      const second = await post('best_effort', [
        { type: 'message', role: 'user', content: 'Add an inert file.' }, ...body.output,
        { type: 'custom_tool_call_output', call_id: call.call_id, output: 'Patch applied. Reply APPLY_PATCH_OK.' },
      ]);
      assert.equal(second.status, 200, await second.clone().text());
      checkDisclosure(second);
      const final = await second.json() as { output: { type: string; content?: { type: string; text?: string }[] }[] };
      assert.ok(final.output.some((item) => item.type === 'message' && item.content?.some((part) => part.type === 'output_text' && part.text === 'APPLY_PATCH_OK')));
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [2, 2, 2]);
      assert.match(JSON.stringify(provider.calls[1]!.body.messages), /call_patch/u, 'custom call/output replay reaches the fake upstream');
    }
  });
});

// An answer says who made each tool result in it. A client that sends the
// result back sends that too, and no provider's request has a place for it.
test('public Responses requests are served with the created_by of a returned tool result, which no provider is sent', async () => {
  const binds = (group: (typeof authority.input.deploymentGroups)[number], family: string) => singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId.includes(family));
  const native = authority.input.deploymentGroups.find((group) => group.clientDialectId === 'openai.responses' && singleWireOperation(group).providerDialectId === 'openai.responses'
    && ['function-roundtrip', 'custom-roundtrip', 'namespace'].every((family) => binds(group, family)));
  assert.ok(native, 'a Responses Group that takes every kind of tool the caller runs');
  const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
  const tools = [lookup, { type: 'custom', name: 'apply_patch' }, { type: 'namespace', name: 'crm', description: 'Customer records.', tools: [lookup] }];
  const conversation = (by: Record<string, unknown>) => [
    { role: 'user', content: 'Look it up, then patch it.' },
    { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'found', ...by },
    { type: 'custom_tool_call', call_id: 'call_2', name: 'apply_patch', input: APPLY_PATCH },
    { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Patch applied.', ...by },
    { type: 'function_call', call_id: 'call_3', name: 'lookup', namespace: 'crm', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_3', output: 'found', namespace: 'crm', ...by },
  ];
  // xAI is sent custom tools and namespaces as functions, which only best effort allows.
  for (const [model, policy] of [[native.publicModelId, 'strict'], [native.publicModelId, 'best_effort'], ['aa/xai', 'best_effort']] as const) for (const stream of [false, true]) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const reports: (string | null)[] = [];
    for (const by of [{}, { created_by: 'user_1' }, { created_by: null }]) {
      const response = await app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, store: false, stream, tools, input: conversation(by) }),
      });
      assert.equal(response.status, 200, `${model} ${policy} stream=${stream} ${JSON.stringify(by)}: ${await response.text()}`);
      reports.push(response.headers.get('x-tokedex-fidelity-v1'));
    }
    const [plain, ...replayed] = provider.calls.map(({ body }) => body);
    assert.equal((plain!.input as unknown[]).length, 7);
    assert.deepEqual(replayed, [plain, plain], `${model} ${policy} stream=${stream}`);
    assert.deepEqual(reports, [reports[0], reports[0], reports[0]]);
  }
});

test('public Chat custom projection identity includes refusing candidates without granting them custom acceptance', () => {
  const binding = compiledOpenAiChatBinding();
  const groups = productionGatewayTestAuthority().input.deploymentGroups.filter((group) => group.clientDialectId === binding.clientDialectId);
  const roundTrips = groups.filter((group) => group.operations.some((slice) => slice.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId.includes('custom-roundtrip'))));
  assert.ok(roundTrips.length > 0 && roundTrips.length < groups.length);
  for (const group of groups) {
    assert.equal(group.projectionContract.projectionContractId, binding.projectionContractId);
    assert.equal(group.projectionContract.projectionContractVersion, binding.projectionContractVersion);
    assert.equal(group.projectionContract.trustedImplementationId, binding.trustedProjectionImplementationId);
    assert.equal(group.projectionContract.trustedImplementationVersion, binding.trustedProjectionImplementationVersion);
  }
});

/**
 * The test catalogue's OpenAI model whose Chat route pins effort none for
 * tools, with the Chat projection widened to offer custom tools as a string
 * function the tenant approves.
 */
function directChatCustomLossAuthority() {
  const CUSTOM = { behaviorContractId: 'behavior.openai.chat-completions.custom-roundtrip.v1', parameterBindings: [] };
  const LOSS = 'custom-tool-as-string-function';
  const source = structuredClone(defaultTestAuthority().authoring) as Parameters<typeof compileProviderConfiguration>[0];
  const registry = ProjectionContractRegistrySnapshotSchema.parse(source.projectionContractRegistry);
  const plain = registry.contracts.find((contract) => contract.projectionContractId === 'gateway.openai-chat.v5');
  assert.ok(plain !== undefined, 'the test catalogue projects Chat');
  const custom = { ...plain,
    behaviorCeiling: [CUSTOM, ...plain.behaviorCeiling],
    fidelityCeiling: { ...plain.fidelityCeiling, allowedDegradationIds: [LOSS, ...plain.fidelityCeiling.allowedDegradationIds] } };
  const { revision: _registryRevision, contentDigest: _registryDigest, ...registryBody } = registry;
  const projectionContractRegistry = ProjectionContractRegistrySnapshotSchema.parse(sealArtifact('projection-contract-registry-snapshot.v1', {
    ...registryBody, contracts: registry.contracts.map((contract) => contract === plain ? custom : contract) }));
  const tenant = structuredClone(testCatalogue().tenantConfiguration);
  tenant.deploymentGroups = tenant.deploymentGroups.filter((group) => group.publicModelId === OPENAI).map((group) => group.clientDialectId === 'openai.chat-completions'
    ? { ...group, behaviorSelections: [...group.behaviorSelections, CUSTOM] }
    : group);
  delete tenant.modelGroups;
  const chat = tenant.deploymentGroups.find((group) => group.clientDialectId === 'openai.chat-completions');
  const member = tenant.deployments.find((deployment) => deployment.deploymentId === chat?.deploymentIds[0]);
  const policy = tenant.fidelityPolicies.find((candidate) => candidate.policyId === member?.fidelityPolicyId);
  const approval = (policy?.mode === 'best_effort' ? policy.operationApprovals : []).find((entry) => entry.clientDialectId === 'openai.chat-completions');
  assert.ok(approval !== undefined && approval.approvedDegradationIds.includes('pin-reasoning-effort-none-with-tools'), `${OPENAI} pins effort none for Chat tools`);
  approval.approvedDegradationIds.push(LOSS);
  const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenantBody } = tenant;
  const input = compileProviderConfiguration({ ...source, projectionContractRegistry,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', tenantBody) });
  const behaviors = fixtureCapabilityAuthority(input);
  const validator = { validate: (candidate: unknown) => validateCompiledProviderConfiguration(candidate, behaviors) };
  const { projections } = testCatalogueRegistries({ ...testCatalogue(), registries: { ...testCatalogue().registries, projectionContract: projectionContractRegistry } });
  return { input, on: { ...authority, validator, createComposition: () => ({ ...authority.createComposition(), projections, behaviors, validator }) } };
}

test('direct OpenAI Chat admits the request-local custom loss and pins tools reasoning while strict remains inactive', async () => {
  const provider = providerHarness({ openAiChatResponse: {
    id: 'chat_custom_direct', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: APPLY_PATCH }) } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  } });
  const { input, on } = directChatCustomLossAuthority();
  const admitted = compiled(provider, input, undefined, on);
  const gateway = await createCompiledGatewayApp({ ...deps(provider), ...admitted });
  await withBlockedAmbientFetch(async () => {
    for (const model of [OPENAI]) {
      const post = (policy: string) => gateway.app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, ...(policy === 'strict' ? { reasoning_effort: 'none' } : {}), messages: [{ role: 'user', content: 'Edit the file.' }],
          tools: [{ type: 'custom', custom: APPLY_PATCH_CUSTOM }], tool_choice: { type: 'custom', custom: { name: 'apply_patch' } } }),
      });
      const before = [provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length];
      const strict = await post('strict');
      assert.equal(strict.status, 422, await strict.clone().text());
      assert.match(await strict.text(), /only at best effort/u);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], before);
      const served = await post('best_effort');
      assert.equal(served.status, 200, await served.clone().text());
      const body = await served.json() as { choices: { message: { tool_calls: unknown[] } }[] };
      assert.deepEqual(body.choices[0]!.message.tool_calls, [{ id: 'call_patch', type: 'custom', custom: { name: 'apply_patch', input: APPLY_PATCH } }]);
      assert.equal(provider.calls.at(-1)!.body.reasoning_effort, 'none');
      assert.deepEqual(provider.calls.at(-1)!.body.tool_choice, { type: 'function', function: { name: 'apply_patch' } });
      const report = JSON.parse(served.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations: { code: string }[] };
      assert.ok(report.degradations.some(({ code }) => code === 'provider.degradation.openai.custom_tool_as_string_function'));
      assert.ok(report.degradations.some(({ code }) => code.includes('reasoning_effort')));
    }
  });
});

test('Fireworks Chat Groups with the custom approximation refuse Copilot apply_patch under strict and serve it at best effort as a string function', async () => {
  const provider = providerHarness({ openAiChatResponse: {
    id: 'chat_fireworks_patch', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call_patch', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: APPLY_PATCH }) } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  } });
  const shipped = productionGatewayTestAuthority();
  const fireworks = new Set(shipped.input.deployments.filter((deployment) => deployment.providerId === 'fireworks').map((deployment) => deployment.deploymentId));
  const groups = shipped.input.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions'
    && group.deploymentIds.every((id) => fireworks.has(id))
    && singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === 'custom-tool-as-string-function'));
  const toolGroups = shipped.input.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions'
    && group.deploymentIds.every((id) => fireworks.has(id)) && group.capabilities.includes('tools.function-roundtrip'));
  assert.deepEqual(groups.map((group) => group.groupId), toolGroups.map((group) => group.groupId), 'every Fireworks Chat Group with function tools serves custom tools');
  const gateway = await createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
  await withBlockedAmbientFetch(async () => {
    for (const group of groups) {
      const post = (policy: string) => gateway.app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: group.publicModelId, messages: [{ role: 'user', content: 'Edit the file.' }], tools: [BASH_CHAT_TOOL, { type: 'custom', custom: APPLY_PATCH_CUSTOM }] }),
      });
      const before = provider.calls.length;
      const strict = await post('strict');
      assert.equal(strict.status, 422, `${group.groupId}: ${await strict.clone().text()}`);
      assert.match(await strict.text(), /tools\[1\] of type \\"custom\\" is served by this model only at best effort/u);
      assert.equal(provider.calls.length, before);
      const served = await post('best_effort');
      assert.equal(served.status, 200, `${group.groupId}: ${await served.clone().text()}`);
      const body = await served.json() as { choices: { message: { tool_calls: unknown[] } }[] };
      assert.deepEqual(body.choices[0]!.message.tool_calls, [{ id: 'call_patch', type: 'custom', custom: { name: 'apply_patch', input: APPLY_PATCH } }]);
      assert.deepEqual((provider.calls.at(-1)!.body.tools as { type: string }[]).map((tool) => tool.type), ['function', 'function']);
      const report = JSON.parse(served.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations: { code: string }[] };
      assert.ok(report.degradations.some(({ code }) => code === 'provider.degradation.openai.custom_tool_as_string_function'), group.groupId);
    }
  });
});

test('public Chat strict custom admission precedes lowering with zero credential and upstream activity', async () => {
  const provider = providerHarness({ openAiChatResponse: {
    id: 'chat_custom', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call_receipt', type: 'function', function: { name: 'emit_receipt', arguments: JSON.stringify({ input: APPLY_PATCH }) } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }, openAiChatStream: [
    { id: 'chat_custom', object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_receipt', type: 'function', function: { name: 'emit_receipt', arguments: '' } }] }, finish_reason: null }] },
    { id: 'chat_custom', object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ input: APPLY_PATCH }) } }] }, finish_reason: null }] },
    { id: 'chat_custom', object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
  ] });
  const shipped = productionGatewayTestAuthority();
  const admitted = compiled(provider, undefined, undefined, shipped);
  const input = { ...deps(provider), ...admitted };
  await withBlockedAmbientFetch(async () => {
    const gateway = await startCompiledNodeGateway(input, { port: 0, hostname: '127.0.0.1' });
    try {
      const post = (tools: unknown[], policy?: string, stream = false) => loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: 'POST', headers: { ...masterHeaders, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) },
        body: JSON.stringify({ model: 'xiaomi/mimo-v2.6-flash', reasoning_effort: 'low', max_completion_tokens: 2048,
          messages: [{ role: 'user', content: 'Reply READY without using any tool.' }], tools, tool_choice: 'none', stream }),
      });
      // MiMo's Chat Group now defaults to best effort, so strict is asked for.
      const refused = await post([{ type: 'custom', custom: { name: 'emit_receipt', description: 'Synthetic receipt', format: { type: 'text' } } }], 'strict');
      assert.equal(refused.status, 422, await refused.clone().text());
      assert.deepEqual(await refused.json(), { error: { code: 'unsupported', type: 'invalid_request_error', message: 'tools[0] of type "custom" is served by this model only at best effort, reshaped and reported; send x-tokedex-fidelity-policy: best_effort, or leave the tool out' } });
      assert.equal(refused.headers.get('x-tokedex-fidelity-policy'), null);
      assert.equal(refused.headers.get('x-tokedex-fidelity-v1'), null);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
      const explicitStrict = await post([{ type: 'custom', custom: { name: 'emit_receipt', format: { type: 'text' } } }], 'strict');
      assert.equal(explicitStrict.status, 422, await explicitStrict.clone().text());
      assert.match(await explicitStrict.text(), /only at best effort/u);
      assert.equal(explicitStrict.headers.get('x-tokedex-fidelity-v1'), null);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
      const served = await post([{ type: 'function', function: { name: 'emit_receipt', parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false } } }]);
      assert.equal(served.status, 200, await served.clone().text());
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [1, 1, 1]);
      assert.equal((provider.calls[0]!.body.tools as { type: string }[])[0]!.type, 'function');
      const approximated = await post([{ type: 'custom', custom: { name: 'emit_receipt', description: 'Synthetic receipt', format: { type: 'text' } } }], 'best_effort');
      const wire = (provider.calls[1]!.body.tools as { type: string; function: { name: string; parameters: unknown } }[])[0]!;
      assert.equal(wire.type, 'function');
      assert.equal(wire.function.name, 'emit_receipt');
      assert.deepEqual(wire.function.parameters, { type: 'object', properties: { input: { type: 'string', description: 'Input constrained by the caller\'s custom format: {"type":"text"}' } }, required: ['input'], additionalProperties: false });
      assert.equal(approximated.status, 200, await approximated.clone().text());
      assert.equal(approximated.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
      const report = JSON.parse(approximated.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations?: { code: string }[] };
      assert.deepEqual(report.degradations?.map(({ code }) => code), ['provider.degradation.openai.custom_tool_as_string_function']);
      const body = await approximated.json() as { choices: { message: { tool_calls: unknown[] } }[] };
      assert.deepEqual(body.choices[0]!.message.tool_calls, [{ id: 'call_receipt', type: 'custom', custom: { name: 'emit_receipt', input: APPLY_PATCH } }]);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [2, 2, 2]);
      const continued = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
        body: JSON.stringify({ model: 'xiaomi/mimo-v2.6-flash', reasoning_effort: 'low', max_completion_tokens: 2048,
          tools: [{ type: 'custom', custom: { name: 'emit_receipt', format: { type: 'text' } } }], tool_choice: 'none',
          messages: [{ role: 'user', content: 'Emit a receipt.' }, body.choices[0]!.message, { role: 'tool', tool_call_id: 'call_receipt', content: 'Receipt accepted.' }] }),
      });
      assert.equal(continued.status, 200, await continued.clone().text());
      const history = provider.calls[2]!.body.messages as { role: string; tool_calls?: { type: string; function: { name: string; arguments: string } }[]; tool_call_id?: string }[];
      assert.deepEqual(history.find((message) => message.role === 'assistant')?.tool_calls, [{ id: 'call_receipt', type: 'function', function: { name: 'emit_receipt', arguments: JSON.stringify({ input: APPLY_PATCH }) } }]);
      assert.equal(history.find((message) => message.role === 'tool')?.tool_call_id, 'call_receipt');
      for (const messages of [
        [{ role: 'user', content: 'Emit a receipt.' }, body.choices[0]!.message, { role: 'tool', tool_call_id: 'call_receipt', content: 'Receipt accepted.' }],
        [{ role: 'user', content: 'Emit a receipt.' }, body.choices[0]!.message],
      ]) {
        for (const policy of ['strict', 'best_effort']) {
          const before = [provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length];
          const replay = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
            method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
            body: JSON.stringify({ model: 'xiaomi/mimo-v2.6-flash', reasoning_effort: 'low', max_completion_tokens: 2048, messages }),
          });
          assert.equal(replay.status, policy === 'strict' ? 422 : 200, await replay.clone().text());
          assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length].map((value, index) => value - before[index]!), policy === 'strict' ? [0, 0, 0] : [1, 1, 1]);
          if (policy === 'best_effort') {
            const disclosure = JSON.parse(replay.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations: { code: string; path: string }[] };
            assert.deepEqual(disclosure.degradations.map(({ code, path }) => ({ code, path })), [{ code: 'provider.degradation.openai.custom_tool_as_string_function', path: '$.input[1]' }]);
            const forwarded = provider.calls.at(-1)!.body.messages as typeof history;
            assert.deepEqual(forwarded.find((message) => message.role === 'assistant')?.tool_calls, history.find((message) => message.role === 'assistant')?.tool_calls);
          } else {
            assert.equal(replay.headers.get('x-tokedex-fidelity-policy'), null);
            assert.equal(replay.headers.get('x-tokedex-fidelity-v1'), null);
            assert.match(await replay.text(), /\$\.input\[1\]/u);
          }
        }
      }
      const streamed = await post([{ type: 'custom', custom: { name: 'emit_receipt', format: { type: 'text' } } }], 'best_effort', true);
      assert.equal(streamed.status, 200);
      const streamText = await streamed.text();
      assert.doesNotMatch(streamText, /"error"/);
      assert.match(streamText, /"type":"custom"/);
      const deltas = streamText.split('\n\n').filter((frame) => frame.startsWith('data: {')).map((frame) => JSON.parse(frame.slice(6)) as { choices: { delta: { tool_calls?: { index: number; custom?: { input?: string } }[] } }[] });
      const customDeltas = deltas.flatMap((frame) => frame.choices.flatMap((choice) => choice.delta.tool_calls ?? []));
      assert.deepEqual(customDeltas.map((delta) => delta.index), customDeltas.map(() => 0));
      assert.equal(customDeltas.map((delta) => delta.custom?.input ?? '').join(''), APPLY_PATCH);
      assert.ok(streamText.endsWith('data: [DONE]\n\n'));
    } finally { await gateway.close(); }
  });
});

for (const input of [
  [{ type: 'custom_tool_call', assistantMessageId: 'assistant', callIdSource: 'provider', callId: 'custom', namespace: 'agents', name: 'exec', input: 'rawinput' }],
  [
    { type: 'custom_tool_call_output', callId: 'custom', output: 'done' },
    { type: 'function_call', assistantMessageId: 'assistant', callIdSource: 'provider', callId: 'function', namespace: 'agents', name: 'exec', arguments: '{}' },
    { type: 'function_call_output', callId: 'function', namespace: 'agents', name: 'exec', output: 'done' },
  ],
] satisfies CanonicalResponseRequest['input'][]) test(`public engine sends namespace history as text alongside custom loss, and refuses it under strict: ${input[0]!.type}`, async () => {
  const provider = providerHarness();
  const admitted = compiled(provider, undefined, undefined, productionGatewayTestAuthority());
  const engine = createEngine({ mode: 'compiled', compiled: admitted.compiled });
  const address = { tenantId: admitted.tenantId, clientDialectId: 'openai.chat-completions', publicModelId: 'xiaomi/mimo-v2.6-flash' };
  await withBlockedAmbientFetch(async () => {
    const request = { model: address.publicModelId, reasoning: { effort: 'low' }, maxOutputTokens: 2048, input } as const;
    await assert.rejects(engine.respond(address, { ...request, fidelity: 'strict' }, { ownerKey: 'history-owner' }), /namespace/iu);
    assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    const { fidelity } = await engine.respond(address, { ...request, fidelity: 'best_effort' }, { ownerKey: 'history-owner' });
    assert.ok(fidelity?.degradations?.some(({ code }) => code === 'provider.degradation.openai.conversation_detail_omitted'));
    assert.match(JSON.stringify(provider.calls[0]?.body['messages']), /Tool call \w+ \(agents\.exec\): /u);
  });
});

test('public engine admits output-only custom history on Chat only as the reviewed approximation', async () => {
  const provider = providerHarness();
  const admitted = compiled(provider, undefined, undefined, productionGatewayTestAuthority());
  const engine = createEngine({ mode: 'compiled', compiled: admitted.compiled });
  const address = { tenantId: admitted.tenantId, clientDialectId: 'openai.chat-completions', publicModelId: 'xiaomi/mimo-v2.6-flash' };
  const request: CanonicalResponseRequest = {
    model: address.publicModelId, reasoning: { effort: 'low' }, maxOutputTokens: 2048,
    input: [{ type: 'custom_tool_call_output', callId: 'call_receipt', output: 'Receipt accepted.' }],
  };
  await withBlockedAmbientFetch(async () => {
    await assert.rejects(engine.respond(address, { ...request, fidelity: 'strict' }, { ownerKey: 'history-owner' }), /\$\.input\[0\]/u);
    assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    const result = await engine.respond(address, { ...request, fidelity: 'best_effort' }, { ownerKey: 'history-owner' });
    assert.deepEqual(result.fidelity?.degradations.map(({ code }) => code), ['provider.degradation.openai.custom_tool_as_string_function']);
    assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [1, 1, 1]);
    assert.deepEqual(provider.calls[0]!.body.messages, [{ role: 'tool', tool_call_id: 'call_receipt', content: 'Receipt accepted.' }]);
  });
});

for (const stream of [false, true]) test(`admitted terminal custom failure preserves HTTP body and discloses actual loss, stream=${stream}`, async () => {
  const base = providerHarness();
  const provider: ProviderHarness = { ...base, fetch: async (destination, init) => {
    base.calls.push({ url: String(destination), body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
    return Response.json({ error: { type: 'server_error', message: 'synthetic unavailable' } }, { status: 503 });
  } };
  const admitted = compiled(provider);
  await withBlockedAmbientFetch(async () => {
    const gateway = await startCompiledNodeGateway({ ...deps(provider), ...admitted,
      auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-offline-master', ENV) } },
    }, { port: 0, hostname: '127.0.0.1' });
    try {
      const denied = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'best_effort' }, body: '{}',
      });
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get('x-tokedex-fidelity-policy'), null);
      assert.equal(denied.headers.get('x-tokedex-fidelity-v1'), null);
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
      const failed = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/responses`, {
        method: 'POST', headers: { authorization: 'Bearer synthetic-offline-master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': 'best_effort' },
        body: JSON.stringify({ model: 'aa/anthropic', input: 'Add an inert test file.', max_output_tokens: 256, store: false,
          tools: [{ type: 'custom', name: 'emit_receipt', description: 'Synthetic receipt', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } }],
          ...(stream ? { stream } : {}) }),
      });
      assert.equal(failed.status, 503, await failed.clone().text());
      assert.deepEqual(await failed.json(), { error: { code: 'provider_unavailable', message: 'upstream unavailable', type: 'api_error' } });
      assert.equal(failed.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
      const report = JSON.parse(failed.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { degradations?: { code: string }[] };
      assert.deepEqual(report.degradations?.map(({ code }) => code), ['provider.degradation.anthropic.custom_tool_as_string_function']);
      const attempts = validateCompiledProviderConfiguration(compiledDocument()).deploymentGroups.find((group) => group.publicModelId === 'aa/anthropic' && group.clientDialectId === 'openai.responses')!.totalNativeAttemptCeiling;
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [attempts, attempts, attempts]);
    } finally { await gateway.close(); }
  });
});








const CODEX_NAMESPACE_TOOL = {
  type: 'namespace', name: 'multi_agent_v1', description: 'Tools for spawning sub-agents.',
  tools: [
    { type: 'function', name: 'spawn_agent', description: 'Start an agent', parameters: { type: 'object', properties: { task: { type: 'string' } } } },
    { type: 'function', name: 'close_agent', description: 'Stop an agent', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
  ],
};





// A client is handed the flattened name and also knows the namespace it
// declared, so it may echo a call back carrying both. That names one tool.
// Google is the target that carries the name into its own result part.
test('a cross-dialect Responses group reads an echoed namespace and flattened name as one tool', async () => {
  for (const echoed of ['spawn_agent', 'multi_agent_v1__spawn_agent'] as const) {
    const base = providerHarness();
    const provider: ProviderHarness = { ...base, fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('generativelanguage.googleapis.com')) return base.fetch(input, init);
      base.calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json(base.calls.length > 1 ? GOOGLE_GENERATE_CONTENT_RESPONSE : {
        responseId: 'google-namespace-call',
        candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'multi_agent_v1__spawn_agent', args: { task: 'x' } }, thoughtSignature: 'c2lnbmVkLWNhbGw=' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    } };
    const stored: StoredResponseContinuation[] = [];
    const store: ReservableResponseContinuationStore = {
      get: async (responseId, owner) => stored.find((record) => record.responseId === responseId && record.ownerKey === owner),
      put: async (record) => { stored.push(record); },
      reserveWrite: async () => ({ commit: async (record) => { stored.push(record); }, release: async () => undefined }),
    };
    const { app } = createCompiledGatewayApp({ ...deps(provider), responseContinuationStore: store, now: () => 1_000 });
    const tools = [CODEX_NAMESPACE_TOOL];
    const first = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: GOOGLE, input: 'Spawn one', max_output_tokens: 32, tools }),
    });
    assert.equal(first.status, 200, `${echoed}: ${await first.clone().text()}`);
    const firstBody = await first.json() as { readonly id: string; readonly output: readonly { readonly type?: string; readonly call_id?: string; readonly name?: string }[] };
    const call = firstBody.output.find((item) => item.type === 'function_call');
    assert.equal(call?.name, 'multi_agent_v1__spawn_agent', echoed);
    const second = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({
        model: GOOGLE, previous_response_id: firstBody.id, max_output_tokens: 32, tools,
        input: [{ type: 'function_call_output', call_id: call.call_id, name: echoed, namespace: 'multi_agent_v1', output: 'started' }],
      }),
    });
    assert.equal(second.status, 200, `${echoed}: ${await second.clone().text()}`);
    const wire = JSON.stringify(provider.calls[1]?.body ?? {});
    assert.match(wire, /"name":"multi_agent_v1__spawn_agent"/, echoed);
    assert.doesNotMatch(wire, /multi_agent_v1__multi_agent_v1|"namespace"/, echoed);
  }
});


// Add the same narrow permission to one synthetic route that the production
// generator adds after a search and function-tool coexistence check.
function searchTranslationAuthority(hosted = false, model = ANTHROPIC, options: { translatedFirst?: boolean; maxToolDefinitions?: number } = {}) {
  const base = structuredClone(testCatalogue());
  const { catalogue, tenantConfiguration: tenant } = base;
  const { adapter, projectionContract } = base.registries;
  const group = tenant.deploymentGroups.find((entry) => entry.publicModelId === model && entry.clientDialectId === 'openai.responses')!;
  if (options.translatedFirst) {
    // Ordered candidates: Anthropic (translate), Gemini (incapable), OpenAI (native).
    const fast = tenant.modelGroups!.find((entry) => entry.publicModelId === 'aa/fast')!;
    fast.models.push(fast.models.shift()!);
  }
  const member = tenant.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
  const endpoint = catalogue.endpoints.find((entry) => entry.endpointId === member.endpointId)!;
  const policy = structuredClone(tenant.fidelityPolicies.find((entry) => entry.policyId === member.fidelityPolicyId)!);
  member.fidelityPolicyId = policy.policyId = 'search-translation';
  tenant.fidelityPolicies.push(policy);
  const api = catalogue.providerApis.find((entry) => entry.providerApiId === endpoint.providerApiId)!;
  const manifest = adapter.manifests.find((entry) => entry.adapterId === api.adapterManifestRef.adapterId)!;
  const projection = projectionContract.contracts.find((entry) => entry.projectionContractId === group.projectionContractRef.projectionContractId)!;
  const id = 'translate-cached-web-search';
  const operation = manifest.operations.find((entry) => entry.operationId === 'chat.completions')!;
  const search = {
    operationId: operation.operationId, semanticClass: 'operational',
    when: { semanticFeatureId: 'operational.hosted-tool-access', canonicalPath: '$.tools' },
  } as const;
  operation.degradationRules.push({
    ...search, degradationId: id, action: 'approximate',
    resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.responses.cached_search_as_live_search' },
  });
  projection.fidelityCeiling.allowedDegradationIds.push(id);
  const route = endpoint.routes.find((entry) => entry.operationId === operation.operationId)!;
  route.degradationIds.push(id);
  if (options.maxToolDefinitions !== undefined) route.maxToolDefinitions = options.maxToolDefinitions;
  assert.equal(policy.mode, 'best_effort');
  policy.operationApprovals.find((entry) => entry.clientDialectId === 'openai.responses')!.approvedDegradationIds.push(id);
  if (hosted) {
    const live = 'translate-hosted-web-search';
    operation.degradationRules.push({
      ...search, degradationId: live, action: 'approximate',
      resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.hosted_web_search_translated' },
    });
    endpoint.routes.find((entry) => entry.operationId === operation.operationId)!.degradationIds.push(live);
    for (const clientDialectId of ['openai.responses', 'anthropic.messages', 'openai.chat-completions'] as const) {
      const row = tenant.deploymentGroups.find((entry) => entry.publicModelId === model && entry.clientDialectId === clientDialectId)!;
      const target = projectionContract.contracts.find((entry) => entry.projectionContractId === row.projectionContractRef.projectionContractId)!;
      target.fidelityCeiling.allowedDegradationIds.push(live);
      if (!operation.reportCarriers.some((carrier) => carrier.clientDialectId === clientDialectId)) {
        operation.reportCarriers.push({ clientDialectId, reportCarrierId: 'fidelity-report-header', contractVersion: 'degradation-report.v1' });
      }
      const scope = policy.operationApprovals.find((entry) => entry.operationId === operation.operationId && entry.clientDialectId === clientDialectId);
      if (scope === undefined) policy.operationApprovals.push({
        clientDialectId, operationId: operation.operationId, reportCarrierId: 'fidelity-report-header', approvedDegradationIds: [live],
      });
      else scope.approvedDegradationIds.push(live);
    }
  }
  const { revision: _ar, contentDigest: _ad, ...adapters } = adapter;
  const { revision: _pr, contentDigest: _pd, ...projections } = projectionContract;
  const { revision: _cr, contentDigest: _cd, ...endpoints } = catalogue;
  const { revision: _tr, contentDigest: _td, ...configuration } = tenant;
  const registries = { ...base.registries, behaviorContract: declareFixtureUpstreams(catalogue, base.registries.behaviorContract), adapter: sealArtifact('adapter-registry-snapshot.v1', adapters),
    projectionContract: sealArtifact('projection-contract-registry-snapshot.v1', projections) };
  const input = compileProviderConfiguration({ ...defaultTestAuthority().authoring,
    adapterRegistry: registries.adapter, projectionContractRegistry: registries.projectionContract, behaviorContractRegistry: registries.behaviorContract,
    catalogue: sealArtifact('catalogue.v1', endpoints), tenantConfiguration: sealArtifact('tenant-configuration.v1', configuration) });
  const behaviors = fixtureCapabilityAuthority(input);
  const validator = { validate: (candidate: unknown) => validateCompiledProviderConfiguration(candidate, behaviors) };
  const installed = testCatalogueRegistries({ registries }, input.deployments);
  return { input, on: { ...authority, validator, createComposition: () => ({ ...authority.createComposition(), ...installed, behaviors, validator }) } };
}

const SEARCH_REFUSAL = 'This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.';

test('a Messages search can disable thinking on a reviewed manual-budget model without selecting an output effort', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true, ANTHROPIC_LENIENT);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }];
  const selected = { type: 'tool', name: 'web_search' };
  const send = (policy: string) => app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy, 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, max_tokens: 1024, messages: [{ role: 'user', content: 'Search for the title.' }],
      tools, tool_choice: selected, thinking: { type: 'disabled' }, temperature: 1 }),
  });
  assert.equal((await send('strict')).status, 422);
  assert.equal(provider.calls.length, 0);
  const response = await send('best_effort');
  assert.equal(response.status, 200, await response.text());
  const body = provider.calls[0]!.body;
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.output_config, undefined);
  assert.deepEqual(body.tools, tools);
  assert.deepEqual(body.tool_choice, selected);
});

test('Messages web search carries domain restrictions to the reviewed provider or refuses before dispatch', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const declaration = { type: 'web_search_20250305', name: 'web_search', max_uses: 8 };
  const send = (tool: object, policy = 'best_effort', model = ANTHROPIC) => app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content: 'Find the title.' }], tools: [tool] }),
  });
  const allowed = { ...declaration, allowed_domains: ['rfc-editor.org'] };
  const blocked = { ...declaration, blocked_domains: ['example.org'] };
  assert.equal((await send(allowed, 'strict')).status, 422);
  assert.equal((await send(blocked, 'best_effort', GOOGLE)).status, 422);
  assert.equal((await send({ ...allowed, ...blocked })).status, 400);
  assert.equal((await send({ ...declaration, allowed_domains: [true] })).status, 400);
  assert.equal(provider.calls.length, 0);
  for (const tool of [allowed, blocked]) {
    const response = await send(tool);
    assert.equal(response.status, 200, await response.text());
    assert.match(response.headers.get('x-tokedex-fidelity-v1')!, /hosted_web_search_translated/);
    assert.doesNotMatch(response.headers.get('x-tokedex-fidelity-v1')!, /hosted_web_search_unverified/);
    assert.deepEqual(provider.calls.at(-1)!.body.tools, [tool]);
  }
});

const searchPrefix = [
  { type: 'thinking', thinking: 'Check.', signature: 'signed-before' },
  { type: 'server_tool_use', name: 'web_search', id: 'srvtoolu_check', input: { query: 'reference' } },
  { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_check', content: [
    { type: 'web_search_result', url: 'https://example.org', title: 'Reference', page_age: null, encrypted_content: 'private-result' },
  ] },
  { type: 'thinking', thinking: 'Found it.', signature: 'signed-after' },
];
const searchAnswer = {
  id: 'msg_search', type: 'message', role: 'assistant', model: ANTHROPIC,
  content: [...searchPrefix, { type: 'text', text: 'Reference.', citations: [{
    type: 'web_search_result_location', url: 'https://example.org', title: 'Reference', cited_text: 'Reference', encrypted_index: 'private-index',
  }] }],
  stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 20 },
};

function signedSearchStream() {
  const frames: Record<string, unknown>[] = [
    { type: 'message_start', message: { ...searchAnswer, content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 0 } } },
  ];
  searchAnswer.content.forEach((block, index) => {
    const start = block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' }
      : block.type === 'server_tool_use' ? { ...block, input: {} } : block.type === 'text' ? { type: 'text', text: '' } : block;
    frames.push({ type: 'content_block_start', index, content_block: start });
    const delta = (delta: object) => frames.push({ type: 'content_block_delta', index, delta });
    if ('signature' in block && block.signature) {
      delta({ type: 'thinking_delta', thinking: block.thinking });
      delta({ type: 'signature_delta', signature: block.signature });
    }
    if ('input' in block && block.input) delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) });
    if ('citations' in block && block.citations) delta({ type: 'citations_delta', citation: block.citations[0] });
    if ('text' in block) delta({ type: 'text_delta', text: block.text });
    frames.push({ type: 'content_block_stop', index });
  });
  frames.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } }, { type: 'message_stop' });
  return frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}

for (const stream of [false, true]) for (const api of ['messages', 'responses'] as const) {
  test(`signed search replay preserves the native prefix on ${api} (stream=${stream})`, async () => {
    const provider = providerHarness({ anthropicMessagesResponse: searchAnswer, anthropicStreamBody: signedSearchStream() });
    const { input, on } = searchTranslationAuthority(true);
    const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
    const post = (fields: object) => app.request('/v1/' + api, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
      body: JSON.stringify({ model: ANTHROPIC, ...fields }),
    });
    const user = { role: 'user', content: 'Find a reference.' };
    const next = { role: 'user', content: 'Repeat the title.' };
    const messages = api === 'messages';
    const tools = messages ? [{ type: 'web_search_20250305', name: 'web_search' }] : [{ type: 'web_search' }];
    const initial = messages ? { messages: [user], max_tokens: 1024 } : { input: user.content };
    for (const store of messages ? [false] : [true, false]) {
      const first = await post({ ...initial, tools, stream, ...(messages ? {} : { store }) });
      const wire = await first.text();
      assert.equal(first.status, 200, wire);
      assert.doesNotMatch(wire, /private-result|private-index/);
      assert.match(wire, /srvtoolu_tokedex_v1_/);
      assert.match(wire, messages ? /web_search_result_location/ : /url_citation/);
      const result = (!stream ? JSON.parse(wire) : messages ? { content: anthropicStreamContent(wire) }
        : sseFrames(wire).find((event) => event.type === 'response.completed')?.response) as {
          id: string; output: unknown[]; content: unknown[];
        };
      const manual = messages
        ? { max_tokens: 1024, messages: [user, { role: 'assistant', content: result.content }, next] }
        : { input: [user, ...result.output, next] };
      const turns = store ? [manual, { previous_response_id: result.id, input: next.content }]
        : messages ? [manual, { max_tokens: 1024, messages: [user, { role: 'assistant', content: searchAnswer.content }, next] }] : [manual];
      for (const turn of turns) {
        const replay = await post({ ...turn, tools });
        assert.equal(replay.status, 200, await replay.text());
        const outbound = provider.calls.at(-1)!.body;
        const native = messages && turn !== manual;
        assert.deepEqual((outbound.messages as { content: unknown[] }[])[1]!.content,
          native ? searchAnswer.content : [...searchPrefix, { type: 'text', text: 'Reference.' }]);
        assert.deepEqual(outbound.tools, provider.calls[0]!.body.tools);
        const count = provider.calls.length;
        const refused = await post({ ...turn, stream: true });
        assert.equal(refused.status, 422);
        assert.match(await refused.text(), /same tools/);
        assert.equal(provider.calls.length, count);
      }
    }
  });
}

for (const route of ['alternate', 'fallback'] as const) {
  test(`raw signed search history refuses an ambiguous ${route} deployment before dispatch`, async () => {
    const { input, on } = searchTranslationAuthority(true);
    const { contentDigest: _digest, ...body } = input;
    const root = input.deploymentGroups.find((group) => group.clientDialectId === 'anthropic.messages' && group.publicModelId === ANTHROPIC)!;
    const deployment = input.deployments.find((entry) => entry.deploymentId === root.deploymentIds[0])!;
    const sibling = { ...deployment, deploymentId: `${deployment.deploymentId}-other` };
    const groupId = `${root.groupId}-other`;
    const strategy = { ...root.routingStrategy, maximumNativeAttempts: 2 };
    const routing = route === 'alternate' ? { ...root.routing, whenUnavailableGroupId: groupId } : {
      ...root.routing, maxTotalNativeAttempts: 1, maxRequestNativeAttempts: 2,
      fallbackRules: [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [groupId] }],
    };
    const source = sealArtifact('compiled-provider-configuration.v1', {
      ...withoutModelGroups(body), routingStrategies: [strategy],
      deployments: [...body.deployments, sibling],
      deploymentGroups: [
        ...body.deploymentGroups.map((group) => ({ ...group, routingStrategy: strategy, ...(group === root ? { routing } : {}) })),
        { ...root, groupId, routingStrategy: strategy, deploymentIds: [sibling.deploymentId], addressable: false, discovery: { listed: false } },
      ],
    });
    const provider = providerHarness();
    const admitted = compiled({
      ...provider, authentication: testStaticAuthentication(() => () => 'test-key',
        ({ deployment }) => route === 'fallback' || deployment.deploymentId === sibling.deploymentId),
    }, source, strategy, on);
    const { app } = createCompiledGatewayApp({ ...depsWithCompiledInput(provider, input, on), ...admitted });
    const history = JSON.stringify({
      model: ANTHROPIC, tools: [{ type: 'web_search_20250305', name: 'web_search' }], max_tokens: 1024,
      messages: [{ role: 'user', content: 'Search.' }, { role: 'assistant', content: searchAnswer.content }, { role: 'user', content: 'Repeat.' }],
    });
    for (const headers of [masterHeaders, { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' }]) {
      const result = await app.request('/v1/messages', { method: 'POST', headers, body: history });
      assert.equal(result.status, 422, await result.text());
      assert.equal(provider.calls.length, 0);
    }
  });
}

// Use real routing groups here. One has multiple hosts for the same model,
// the other has a distinct signed thinking format on the Messages wire.
test('signed search replay follows the issuing deployment across shipped Messages hosts', async () => {
  const shipped = productionGatewayTestAuthority();
  const catalogue = shipped.validator.validate(shipped.input);
  const calls: { url: string; body: { messages: { content: unknown[] }[] } }[] = [];
  const deps = depsWithCompiledInput(providerHarness(), shipped.input, shipped);
  const { app } = createCompiledGatewayApp({
    ...deps, compiled: { ...deps.compiled, ports: {
      ...deps.compiled.ports,
      slotResolver: { resolve: () => 'fixture-resource' },
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: unknown[] }[] };
        calls.push({ url: String(input), body });
        return Response.json({ ...searchAnswer, model: body.model });
      },
    } },
  });
  const user = { role: 'user', content: 'Find a reference.' };
  const next = { role: 'user', content: 'Repeat the title.' };
  for (const provider of ['azure', 'minimax']) {
    const member = catalogue.deployments.find((deployment) => deployment.providerId === provider && deployment.enabled
      && deployment.operations.some((operation) => operation.providerDialectId === 'anthropic.messages'
        && operation.fidelityAdmission.degradationDecisions.some((decision) =>
          decision.resultContract.reportCode === 'provider.degradation.hosted_web_search_translated')));
    assert.ok(member);
    const group = catalogue.deploymentGroups.find((entry) => entry.clientDialectId === 'anthropic.messages'
      && entry.deploymentIds.includes(member.deploymentId) && servesCalls(entry));
    assert.ok(group);
    for (const messages of [true, false]) {
      const tools = messages ? [{ type: 'web_search_20250305', name: 'web_search' }] : [{ type: 'web_search' }];
      const post = async (fields: object, pin: string = provider): Promise<Response> => app.request(messages ? '/v1/messages' : '/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, ...(pin && { 'x-tokedex-provider': pin }), 'x-tokedex-fidelity-policy': 'best_effort' },
        body: JSON.stringify({ model: group.publicModelId, ...fields }),
      });
      const first = await post(messages ? { messages: [user], max_tokens: 1024, tools } : { input: [user], tools });
      const wire = await first.text();
      assert.equal(first.status, 200, wire);
      assert.doesNotMatch(wire, /private-result|private-index/);
      const answer = JSON.parse(wire);
      const replay = messages
        ? { messages: [user, { role: 'assistant', content: answer.content }, next], max_tokens: 1024 }
        : { input: [user, ...answer.output, next] };
      const count = calls.length;
      assert.equal((await post(replay)).status, 422);
      if (provider === 'azure') {
        assert.ok(catalogue.deployments.some((d) => d.providerId === 'anthropic' && group.deploymentIds.includes(d.deploymentId)));
        assert.equal((await post({ ...replay, tools }, 'anthropic')).status, 422);
      }
      if (messages) {
        // No host pin for a multi-host model, or no MiniMax origin
        // envelope for a raw signature. Neither is safe to guess.
        const native = { max_tokens: 1024, tools, messages: [user, { role: 'assistant', content: searchAnswer.content }, next] };
        assert.equal((await post(native, '')).status, 422);
      }
      assert.equal(calls.length, count);
      // The protected ID alone must keep the follow-up on the original host.
      const second = await post({ ...replay, tools }, '');
      assert.equal(second.status, 200, await second.text());
      assert.equal(calls.length, count + 1);
      assert.equal(calls[count]!.url, calls[count - 1]!.url);
      assert.deepEqual(calls[count]!.body.messages[1]!.content.slice(0, searchPrefix.length), searchPrefix);
    }
  }
});

test('signed search history refuses a different owner, altered results, changed tools and a foreign provider before dispatch', async () => {
  const provider = providerHarness({ anthropicMessagesResponse: searchAnswer });
  const { input, on } = searchTranslationAuthority(true);
  const config = depsWithCompiledInput(provider, input, on);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({
    ...config, auth: { ...config.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [ANTHROPIC] }] },
  });
  const tools = [{ type: 'web_search', external_web_access: true }];
  const user = { role: 'user', content: 'Find a reference.' };
  const send = (fields: object, authorization = masterHeaders.authorization) => app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, authorization, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: ANTHROPIC, store: false, tools, ...fields }),
  });
  const first = await send({ input: [user] });
  assert.equal(first.status, 200);
  const { output } = await first.json() as { output: Record<string, unknown>[] };
  const replay = (items = output) => ({ input: [user, ...items, { role: 'user', content: 'Again?' }] });
  const accepted = await send(replay());
  assert.equal(accepted.status, 200, await accepted.text());
  const calls = provider.calls.length;
  const altered = (fields: object) => replay(output.map((item) => item.type === 'web_search_call' ? { ...item, ...fields } : item));
  for (const refused of [
    await send(replay(), `Bearer ${virtual.token}`),
    await send(altered({ action: { type: 'search', query: 'edited' } })),
    await send(altered({ id: 'srvtoolu_missing' })),
    await send({ ...replay(), tools: [...tools, { type: 'function', name: 'other', parameters: { type: 'object' } }] }),
    await send({ ...replay(), model: GOOGLE }),
  ]) {
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.match(await refused.text(), /same tools/);
  }
  assert.equal(provider.calls.length, calls);
});

test('signed Messages search keeps the original limit when the provider sees the prior use', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const client = { name: 'lookup', input_schema: { type: 'object', properties: {} } };
  const send = (max_uses: number) => app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({
      model: ANTHROPIC, max_tokens: 1024,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses }, client],
      messages: [
        { role: 'user', content: 'Look it up.' },
        { role: 'assistant', content: [...searchPrefix, { type: 'tool_use', name: 'lookup', id: 'call', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }] },
      ],
    }),
  });
  assert.equal((await send(1)).status, 422);
  assert.equal(provider.calls.length, 0);
  const result = await send(2);
  assert.equal(result.status, 200, await result.text());
  assert.deepEqual(provider.calls[0]!.body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }, client]);
  assert.deepEqual((provider.calls[0]!.body.messages as { content: unknown[] }[])[1]!.content.slice(0, 4), searchPrefix);
});

test('Messages rejects an exhausted search limit and preserves the remaining allowance across a client tool result', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const search = { type: 'web_search_20250305', name: 'web_search', allowed_domains: ['example.org'] };
  const client = { name: 'lookup', input_schema: { type: 'object', properties: {} } };
  const messages = [
    { role: 'user', content: 'Find a reference.' },
    { role: 'assistant', content: [
      { type: 'server_tool_use', name: 'web_search', id: 'srvtoolu_s', input: { query: 'reference' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_s', content: [
        { type: 'web_search_result', url: 'https://example.org', title: 'Reference', encrypted_content: 'fixture-result' },
      ] },
      { type: 'tool_use', name: 'lookup', id: 'call', input: {} },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }] },
  ];
  const send = (max_uses: number) => app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: ANTHROPIC, max_tokens: 1024, messages, tools: [{ ...search, max_uses }, client] }),
  });
  const refused = await send(1);
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /max_uses/);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.calls.length, 0);
  const served = await send(2);
  assert.equal(served.status, 200, await served.text());
  assert.deepEqual(provider.calls[0]?.body.tools, [{ ...search, max_uses: 1 }, client]);
  assert.doesNotMatch(JSON.stringify(provider.calls[0]?.body), /fixture-result/);
});

test('Messages verifies fallback against the caller contract before translating search to a different protocol', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true, GOOGLE);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const send = (extra: Record<string, unknown>) => app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({
      model: GOOGLE, max_tokens: 128, messages: [{ role: 'user', content: 'Find a source.' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }], ...extra,
    }),
  });
  const refusal = await send({ fallbacks: 'default' });
  assert.equal(refusal.status, 422);
  assert.equal((await refusal.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.calls.length, 0);
  const translated = await send({});
  assert.equal(translated.status, 200, await translated.text());
  assert.match(translated.headers.get('x-tokedex-fidelity-v1')!, /hosted_web_search_translated/);
  assert.deepEqual(provider.calls[0]?.body.tools, [{ googleSearch: {} }]);
});

test('reviewed hosted search preserves ordinary functions, Messages limits and caller choice across public dialects', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(true);
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const messages = [{ role: 'user', content: 'find a source' }];
  const declaration = { type: 'web_search_20250305', name: 'web_search', max_uses: 8 };
  const schema = { type: 'object', properties: {} };
  const send = (path: string, body: Record<string, unknown>, policy = 'best_effort') => app.request(path, {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({ model: ANTHROPIC, ...body }),
  });
  const chat = { messages, max_tokens: 128, web_search_options: {}, tools: [{ type: 'function', function: { name: 'shell', parameters: schema } }] };
  const anthropic = { messages, max_tokens: 128, tools: [{ name: 'shell', input_schema: schema }, declaration], tool_choice: { type: 'auto' } };
  const preview = { input: 'find a source', max_output_tokens: 128, tools: [{ type: 'web_search_preview' }] };
  const live = { ...preview, tools: [{ type: 'function', name: 'shell', parameters: schema }, { type: 'web_search', external_web_access: true }] };
  const requests = [['/v1/chat/completions', chat], ['/v1/messages', anthropic], ['/v1/responses', preview], ['/v1/responses', live]] as const;
  for (const options of [{ external_web_access: null }, { external_web_access: true, filters: { allowed_domains: ['example.org'] } }]) {
    assert.equal((await send('/v1/responses', { ...live, tools: [{ type: 'web_search', ...options }] })).status, 422);
  }
  for (const [path, body] of requests) {
    const refusal = await send(path, body, 'strict');
    assert.equal(refusal.status, 422);
    assert.equal((await refusal.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
    const none = await send(path, { ...body, tool_choice: body === anthropic ? { type: 'none' } : 'none' });
    assert.equal(none.status, 422, await none.clone().text());
    assert.equal((await none.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
  }
  assert.equal((await send('/v1/chat/completions', { ...chat, web_search_options: { search_context_size: 'high' } })).status, 422);
  assert.equal((await send('/v1/messages', { ...anthropic, model: GOOGLE })).status, 422);
  for (const fallbacks of ['default', [{ model: 'fixture-target' }]]) {
    const refusal = await send('/v1/messages', { ...anthropic, fallbacks });
    assert.equal(refusal.status, 422);
    assert.equal((await refusal.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
  }
  assert.equal(provider.calls.length, 0);
  for (const [path, body] of requests) {
    const response = await send(path, body);
    assert.equal(response.status, 200, path + ' ' + await response.text());
    assert.match(response.headers.get('x-tokedex-fidelity-v1')!, /hosted_web_search_translated/);
    const native = provider.calls.at(-1)!.body;
    assert.match(JSON.stringify(native), /web_search_20250305/);
    if (body !== preview) assert.match(JSON.stringify(native), /shell/);
    if (body === live) assert.doesNotMatch(JSON.stringify(native), /external_web_access/);
    if (body === anthropic) assert.match(JSON.stringify(native), /"max_uses":8/);
  }
  const named = { type: 'tool', name: 'web_search' };
  const selected = await send('/v1/messages', { ...anthropic, tools: [declaration], tool_choice: named, thinking: { type: 'disabled' } });
  assert.equal(selected.status, 200, await selected.text());
  assert.deepEqual(provider.calls.at(-1)!.body.tool_choice, named);
  const local = await send('/v1/messages', { ...anthropic, tools: [{ name: 'web_search', input_schema: schema }] });
  assert.equal(local.status, 200, await local.text());
  assert.doesNotMatch(JSON.stringify(provider.calls.at(-1)?.body), /web_search_2025/);
});

test('Responses translates only automatic cached search on the reviewed member at effective best effort', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority();
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const cached = { type: 'web_search', external_web_access: false };
  const shell = { type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } };
  const send = (policy: string, extra: Record<string, unknown> = {}, gateway = app) => gateway.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, ...(policy ? { 'x-tokedex-fidelity-policy': policy } : {}) },
    body: JSON.stringify({ model: ANTHROPIC, input: 'find a source', max_output_tokens: 32, store: false,
      tools: [shell, cached], tool_choice: 'auto', ...extra }),
  });
  assert.equal((await send('strict')).status, 422);
  assert.equal((await send('best_effort', { tools: [shell, { type: 'web_search' }] })).status, 422);
  assert.equal(provider.calls.length, 0);
  const defaulted = await send('');
  assert.equal(defaulted.status, 200, await defaulted.text());
  assert.match(defaulted.headers.get('x-tokedex-fidelity-v1')!, /cached_search_as_live_search/);
  const calls = provider.calls.length;
  for (const extra of [
    { tools: [shell, { ...cached, filters: { allowed_domains: ['example.org'] } }] },
    { tools: [shell, { ...cached, type: 'web_search_preview' }] },
    { tools: [cached, cached] },
    { instructions: [{ type: 'web_search_call', id: 'ws_source', status: 'completed', action: { type: 'search', query: 'reference' } }] },
    { instructions: [{ type: 'additional_tools', role: 'developer', tools: [cached] }] },
    { tool_choice: 'none' },
    { tool_choice: 'required' },
    { tool_choice: { type: 'function', name: 'shell' } },
    { tools: [{ ...shell, name: 'web_search' }, cached] },
  ]) {
    const refused = await send('best_effort', extra);
    assert.equal(refused.status, 422, JSON.stringify(extra));
    assert.equal((await refused.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
    assert.equal(provider.calls.length, calls);
  }
  const result = await send('best_effort', { include: ['web_search_call.action.sources'] });
  assert.equal(result.status, 200, await result.text());
  const report = result.headers.get('x-tokedex-fidelity-v1')!;
  assert.match(report, /cached_search_as_live_search/);
  assert.equal(report.match(/cached_search_as_live_search/g)?.length, 1);
  const body = JSON.stringify(provider.calls.at(-1)?.body);
  assert.match(body, /web_search_20250305/);
  assert.match(body, /shell/);
  const prior = { tools: [shell], input: [
    { type: 'web_search_call', id: 'ws_history', status: 'completed', action: {
      type: 'search', query: 'a query', private: 'opaque-value',
      sources: [{ type: 'url', url: 'https://example.org/source' }, { type: 'url', url: 'https://reader@private.example/' }],
    } },
    { type: 'web_search_call', id: 'ws_page', status: 'completed', action: { type: 'open_page', url: 'https://:placeholder@private.example/' } },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'report', annotations: [
      { type: 'url_citation', url: 'https://example.org/cited', title: 'source', start_index: 0, end_index: 6 },
      { type: 'url_citation', url: 'https://reader:placeholder@private.example/', title: 'other', start_index: 0, end_index: 6 },
    ] }] },
    { type: 'message', role: 'user', content: 'summarise' },
  ] };
  // With no search on this turn, earlier searches reach the model as text.
  const refused = await send('strict', prior);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
  const asText = await send('best_effort', prior);
  assert.equal(asText.status, 200, await asText.text());
  assert.match(asText.headers.get('x-tokedex-fidelity-v1')!, /conversation_detail_omitted/);
  const sentAsText = JSON.stringify(provider.calls.at(-1)?.body);
  assert.match(sentAsText, /Web search \(completed\): .*https:\/\/example\.org\/source/);
  assert.doesNotMatch(sentAsText, /private\.example|opaque-value|web_search_20250305/);
  const beforeReplay = provider.calls.length;

  const hosted = searchTranslationAuthority(true);
  const both = createCompiledGatewayApp(depsWithCompiledInput(provider, hosted.input, hosted.on));
  const replay = await send('best_effort', prior, both.app);
  assert.equal(replay.status, 200, await replay.text());
  assert.equal(provider.calls.length, beforeReplay + 1);
  const replayReport = replay.headers.get('x-tokedex-fidelity-v1')!;
  assert.match(replayReport, /hosted_web_search_translated/);
  assert.doesNotMatch(replayReport, /cached_search_as_live_search/);
  const history = JSON.stringify(provider.calls.at(-1)?.body);
  assert.match(history, /shell/);
  assert.match(history, /a query/);
  assert.match(history, /example\.org\/source/);
  assert.match(history, /example\.org\/cited/);
  assert.doesNotMatch(history, /opaque-value|web_search_20250305|private\.example/);
});

test('a translated search counts against the deployment tool limit without displacing a client function', async () => {
  const provider = providerHarness();
  const { input, on } = searchTranslationAuthority(false, ANTHROPIC, { maxToolDefinitions: 1 });
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, input, on));
  const local = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
  const cached = { type: 'web_search', external_web_access: false };
  const send = (tools: object[]) => app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: ANTHROPIC, input: 'Find the source.', max_output_tokens: 128, store: false, tools }),
  });
  const refusal = await send([local, cached]);
  assert.equal(refusal.status, 422, await refusal.clone().text());
  assert.match(await refusal.text(), /tools/);
  assert.equal(provider.credentialFactoryAcquisitions(), 0);
  assert.equal(provider.calls.length, 0);
  for (const tool of [local, cached]) {
    const response = await send([tool]);
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual(provider.calls.map(({ body }) => body.tools), [
    [{ name: 'lookup', input_schema: local.parameters, cache_control: { type: 'ephemeral' } }], [{ name: 'web_search', type: 'web_search_20250305' }],
  ]);
});

test('a router keeps its ranking, skips incapable fallbacks and refuses incompatible provider pins before dispatch', async () => {
  const { input, on } = searchTranslationAuthority(true, ANTHROPIC_TWIN, { translatedFirst: true });
  const cached = { type: 'web_search', external_web_access: false };
  for (const stream of [false, true]) {
    const provider = providerHarness();
    let failTranslation = false;
    const { app, runtime } = createCompiledGatewayApp(depsWithCompiledInput({
      ...provider, fetch: async (url, init) => {
        const response = await provider.fetch(url, init);
        if (failTranslation && provider.calls.at(-1)?.body.model === memberUpstream(ANTHROPIC_TWIN)) {
          return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }, { status: 503 });
        }
        return response;
      },
    }, input, on));
    const profile = runtime.modelGroupDiscovery().find((row) => row.publicModelId === 'aa/fast' && row.clientDialectId === 'openai.responses')!.clientProfile!;
    assert.equal(runtime.codexSearch('aa/fast', profile, {}), 'translated');
    assert.equal(runtime.codexSearch('aa/fast', profile, { providerConfinement: [{ source: 'key', providers: ['openai'] }] }), 'native');
    const send = (policy: string, pin?: string, tool: object = cached) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy, ...(pin && { 'x-tokedex-provider': pin }) },
      body: JSON.stringify({ model: 'aa/fast', input: 'Find the source.', store: false, max_output_tokens: 64, stream, tools: [tool] }),
    });
    const refused = await send('best_effort', 'google');
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.equal((await refused.json() as { error: { message: string } }).error.message, SEARCH_REFUSAL);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.calls.length, 0);

    const strict = await send('strict');
    assert.equal(strict.status, 200, await strict.text());
    assert.deepEqual(provider.calls.map(({ body }) => body.tools), [[cached]]);
    const translated = await send('best_effort');
    assert.equal(translated.status, 200, await translated.text());
    assert.match(translated.headers.get('x-tokedex-fidelity-v1')!, /cached_search_as_live_search/);
    assert.deepEqual(provider.calls.at(-1)?.body.tools, [{ type: 'web_search_20250305', name: 'web_search' }]);

    failTranslation = true;
    const fallback = await send('best_effort');
    assert.equal(fallback.status, 200, await fallback.text());
    assert.deepEqual(provider.calls.slice(2).map(({ body }) => body.tools), [[{ type: 'web_search_20250305', name: 'web_search' }], [cached]]);
    assert.doesNotMatch(fallback.headers.get('x-tokedex-fidelity-v1') ?? '', /cached_search_as_live_search/);
    for (const tool of [{ type: 'web_search' }, { type: 'web_search', external_web_access: true }]) {
      const before: number = provider.calls.length;
      const live = await send('best_effort', undefined, tool);
      assert.equal(live.status, 200, await live.text());
      assert.deepEqual(provider.calls.slice(before).map(({ body }) => body.tools), [[{ type: 'web_search_20250305', name: 'web_search' }], [tool]]);
      assert.doesNotMatch(live.headers.get('x-tokedex-fidelity-v1') ?? '', /hosted_web_search_translated/);
    }
  }
});

test('a Responses group without search refuses even a cached declaration before a buffered or streaming dispatch', async () => {
  for (const model of [GOOGLE, ANTHROPIC]) {
    const provider = providerHarness();
    const records: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
    const local = { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } };
    const hosted = { type: 'web_search', external_web_access: false };
    const send = (policy: string, stream: boolean, tools: object[]) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, ...(policy ? { 'x-tokedex-fidelity-policy': policy } : {}) },
      body: JSON.stringify({ model, input: 'Hi', max_output_tokens: 32, store: false, stream, tools }),
    });
    for (const policy of ['', 'strict', 'best_effort']) {
      for (const stream of [false, true]) {
        const response = await send(policy, stream, [local, hosted]);
        assert.equal(response.status, 422, model);
        assert.deepEqual(await response.json(), { error: { code: 'unsupported', message: SEARCH_REFUSAL, type: 'invalid_request_error' } });
        assert.equal(records.at(-1)?.error?.message, SEARCH_REFUSAL);
        assert.equal(provider.calls.length, 0);
      }
    }
    const disabled = await send('best_effort', false, [local]);
    assert.equal(disabled.status, 200, await disabled.text());
    assert.match(JSON.stringify(provider.calls[0]?.body), /exec_command/);
    assert.doesNotMatch(JSON.stringify(provider.calls[0]?.body), /web_search/);
  }
});

// Hosted web access is a capability, not a naming convention: no reviewed rule
// turns a target without it into one that has it.
test('a cross-dialect Responses group still refuses a web-search tool that reaches the web', async () => {
  for (const tool of [{ type: 'web_search' }, { type: 'web_search', external_web_access: true }]) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: GOOGLE, input: 'Hi', max_output_tokens: 32, store: false, tools: [tool] }),
    });
    assert.equal(response.status, 422, JSON.stringify(tool));
    assert.equal(provider.calls.length, 0);
  }
});

// The reviewed contract for every tool family a coding client may declare on
// /v1/responses, per kind of compiled target. Each family is carried natively,
// carried with a named degradation, or refused before any provider call with
// a message that names the tool. None is refused as an invalid body, which is
// what the flat Responses ingress answers for anything but a function tool.
const RESPONSES_TOOL_FAMILIES = {
  custom: { type: 'custom', name: 'apply_patch', description: 'Apply a patch' },
  namespace: CODEX_NAMESPACE_TOOL,
  closedWebSearch: { type: 'web_search', external_web_access: false },
  openWebSearch: { type: 'web_search' },
  localShell: { type: 'local_shell' },
  fileSearch: { type: 'file_search', vector_store_ids: ['vs_1'] },
  mcp: { type: 'mcp', server_label: 'docs', server_url: 'https://mcp.example' },
  imageGeneration: { type: 'image_generation' },
  codeInterpreter: { type: 'code_interpreter', container: { type: 'auto' } },
  computerUse: { type: 'computer_use_preview', display_width: 1024, display_height: 768, environment: 'linux' },
} as const;

type ToolContract = 'native' | `degraded:${string}` | `refused:${string}`;

function crossDialectToolContract(provider: 'anthropic' | 'google' | 'openai', customRoundtrip = provider !== 'google'): Readonly<Record<keyof typeof RESPONSES_TOOL_FAMILIES, ToolContract>> {
  return {
    // Both codecs send a custom tool as a function taking one string, where
    // the Group selects the round trip (every Anthropic Group, and Google Groups that review it).
    custom: customRoundtrip
      ? `degraded:provider.degradation.${provider}.custom_tool_as_string_function`
      : 'refused:tools[1] of type "custom" is not supported by this model',
    namespace: `degraded:provider.degradation.${provider}.tool_namespace_flattened`,
    closedWebSearch: `refused:${SEARCH_REFUSAL}`,
    openWebSearch: `refused:${SEARCH_REFUSAL}`,
    localShell: 'refused:tools[1] of type "local_shell" is not supported by this model',
    fileSearch: 'refused:tools[1] of type "file_search" is not supported by this model',
    mcp: 'refused:tools[1] of type "mcp" is not supported by this model',
    imageGeneration: 'refused:tools[1] of type "image_generation" is not supported by this model',
    codeInterpreter: 'refused:tools[1] of type "code_interpreter" is not supported by this model',
    computerUse: 'refused:tools[1] of type "computer_use_preview" is not supported by this model',
  };
}

function nativeResponsesToolContract(custom: ToolContract): Readonly<Record<keyof typeof RESPONSES_TOOL_FAMILIES, ToolContract>> {
  return {
    custom,
    namespace: 'native',
    closedWebSearch: 'native',
    openWebSearch: 'native',
    localShell: 'refused:tools[1] of type "local_shell" is not supported by this model',
    fileSearch: 'refused:tools[1] of type "file_search" is not supported by this model',
    mcp: 'refused:tools[1] of type "mcp" is not supported by this model',
    imageGeneration: 'native',
    codeInterpreter: 'native',
    computerUse: 'refused:tools[1] of type "computer_use_preview" is not supported by this model',
  };
}

// Every sealed Responses Group, classified by the ProviderAPI that serves it:
// a cross-dialect Anthropic or Google target, a native OpenAI or xAI Responses
// target, the OpenAI-compatible Chat host (Fireworks), which takes the same
// reviewed tool reshapes as the cross-dialect targets on Chat Completions, or
// an OpenAI model served on Chat Completions with no tool projection reviewed.
type ToolContracts = Readonly<Record<keyof typeof RESPONSES_TOOL_FAMILIES, ToolContract>>;
const REFUSED_CUSTOM: ToolContract = 'refused:tools[1] of type "custom" is not supported by this model';
const RESPONSES_TOOL_CONTRACTS = new Map<string, (customRoundtrip: boolean) => ToolContracts>([
  ['anthropic-messages', () => crossDialectToolContract('anthropic')],
  ['google-generate-content', (customRoundtrip) => crossDialectToolContract('google', customRoundtrip)],
  ['openai-responses', (customRoundtrip) => nativeResponsesToolContract(customRoundtrip ? 'native' : REFUSED_CUSTOM)],
  // xAI's Responses wire rejects custom and namespace tools, so they are
  // reshaped as on the OpenAI-compatible Chat host, with the same codes;
  // a custom tool only where the Group reviews its round trip.
  ['xai-responses', (customRoundtrip) => crossDialectToolContract('openai', customRoundtrip)],
  ['fireworks-chat-completions', () => crossDialectToolContract('openai')],
  ['openai-chat-completions', () => ({
    ...Object.fromEntries(Object.entries(RESPONSES_TOOL_FAMILIES).map(([family, tool]) => [
      family, `refused:tools[1] of type "${tool.type}" is not supported by this model`,
    ])) as Record<keyof typeof RESPONSES_TOOL_FAMILIES, ToolContract>,
    closedWebSearch: `refused:${SEARCH_REFUSAL}`,
    openWebSearch: `refused:${SEARCH_REFUSAL}`,
  })],
]);

function responsesToolContracts(): ReadonlyArray<readonly [string, ToolContracts]> {
  const artifact = COMPILED_GATEWAY_TEST_INPUT;
  const customRoundtrip = new Set(artifact.behaviorContractDefinitions
    .filter((definition) => definition.capabilityId === 'tools.custom-roundtrip')
    .map((definition) => definition.behaviorContractId));
  const reached = new Set<string>();
  const contracts = artifact.deploymentGroups.filter((group) => group.clientDialectId === 'openai.responses').map((group) => {
    const providerApiId = String(artifact.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])?.providerApiId);
    const contract = RESPONSES_TOOL_CONTRACTS.get(providerApiId);
    if (contract === undefined) throw new Error(`no tool contract for ${group.publicModelId} on ${providerApiId}`);
    reached.add(providerApiId);
    return [group.publicModelId, contract(
      singleWireOperation(group).effectiveBehaviorBindings.some((binding) => customRoundtrip.has(binding.behaviorContractId)),
    )] as const;
  });
  // An arm no Group reaches can never fail, so it must not stay.
  assert.deepEqual([...RESPONSES_TOOL_CONTRACTS.keys()].filter((providerApiId) => !reached.has(providerApiId)), [], 'every tool-contract arm is reached by a Responses Group');
  return contracts;
}

test('every compiled Responses target carries, degrades or names its refusal of each non-function tool family', async () => {
  const contracts = responsesToolContracts();
  assert.ok(contracts.some(([, contract]) => contract.custom === 'native'), 'a Group carries custom tools');
  for (const [model, contract] of contracts) {
    const input = selectCompiledFixture(authority.input, {
      groupIds: authority.input.deploymentGroups
        .filter((group) => group.publicModelId === model && group.clientDialectId === 'openai.responses')
        .map((group) => group.groupId),
    });
    for (const [family, tool] of Object.entries(RESPONSES_TOOL_FAMILIES) as [keyof typeof RESPONSES_TOOL_FAMILIES, unknown][]) {
      const label = `${model} ${family}`;
      const expected = contract[family];
      const provider = providerHarness();
      const records: RequestLogEntry[] = [];
      const { app } = createCompiledGatewayApp({ ...depsWithCompiledInput(provider, input), logger: (entry) => records.push(entry) });
      const response = await app.request('/v1/responses', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({
          model, input: 'Hi', max_output_tokens: 32, store: false,
          tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }, tool],
        }),
      });
      const body = await response.text();
      if (expected.startsWith('refused:')) {
        assert.equal(response.status, 422, `${label}: ${body}`);
        assert.equal((JSON.parse(body) as { error: { message: string } }).error.message, expected.slice('refused:'.length), label);
        assert.equal(records[0]?.error?.message, expected.slice('refused:'.length), label);
        assert.equal(provider.calls.length, 0, label);
        continue;
      }
      assert.equal(response.status, 200, `${label}: ${body}`);
      assert.equal(provider.calls.length, 1, label);
      const degradations = records[0]?.fidelityDegradations ?? [];
      if (expected === 'native') {
        assert.ok(!degradations.some((code) => code.includes('tool')), `${label}: ${JSON.stringify(degradations)}`);
      } else {
        assert.ok(degradations.includes(expected.slice('degraded:'.length)), `${label}: ${JSON.stringify(degradations)}`);
      }
    }
  }
});


// A base64 data URI is how the OpenAI SDK sends a local image. Each target
// must receive it in its own inline-bytes slot: Anthropic and Gemini refuse a
// data URI in their URL slots, OpenAI takes the URI itself.
const CHAT_IMAGE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function upstreamParts(call: ProviderCall, matches: (part: Record<string, unknown>) => boolean): unknown[] {
  const found: unknown[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (matches(record)) {
      found.push(record);
      return;
    }
    Object.values(record).forEach(visit);
  };
  visit(call.body);
  return found;
}

function upstreamImages(call: ProviderCall): unknown[] {
  return upstreamParts(call, (part) => part.type === 'image' || part.type === 'image_url' || part.type === 'input_image' || 'inlineData' in part || 'fileData' in part);
}

test('text-only image requests refuse before upstream or streaming headers across client dialects', async () => {
  for (const stream of [false, true]) {
    for (const clientDialectId of ['openai.chat-completions', 'openai.responses', 'anthropic.messages']) {
      const { group } = selectGroups(testCatalogue(), traits.onClientDialect(clientDialectId), traits.textOnly)[0]!;
      const provider = providerHarness();
      const { app } = createCompiledGatewayApp(deps(provider));
      const url = 'https://example.invalid/pixel.png';
      const body = clientDialectId === 'openai.responses'
        ? { input: [{ role: 'user', content: [{ type: 'input_image', image_url: url }] }] }
        : { messages: [{ role: 'user', content: [clientDialectId === 'anthropic.messages'
          ? { type: 'image', source: { type: 'url', url } }
          : { type: 'image_url', image_url: { url } }] }], max_tokens: 256 };
      const path = clientDialectId === 'openai.responses' ? '/v1/responses'
        : clientDialectId === 'anthropic.messages' ? '/v1/messages' : '/v1/chat/completions';
      const result = await app.request(path, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: group.publicModelId, stream, ...body }) });
      assert.equal(result.status, 422, `${clientDialectId}: ${await result.clone().text()}`);
      assert.match(result.headers.get('content-type') ?? '', /application\/json/u);
      const error = await result.json() as { error: { code?: string; type: string; message: string } };
      assert.equal(error.error.message, `${group.publicModelId} does not accept image input`);
      if (clientDialectId !== 'anthropic.messages') assert.equal(error.error.code, 'unsupported');
      assert.equal(error.error.type, 'invalid_request_error');
      assert.equal(provider.calls.length, 0);
    }
  }
});

test('shipped Meta Groups apply Chat stop in the engine and refuse a none tool choice before upstream, strict and best effort', async () => {
  const shipped = productionGatewayTestAuthority();
  const tool = { type: 'function', function: { name: 'lookup', description: 'Look up a word.', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } } };
  const cases = [
    { field: 'tool_choice', body: { tools: [tool], tool_choice: 'none' }, code: '\\$\\.toolChoice' },
  ];
  const answer = {
    id: 'chatcmpl-meta', object: 'chat.completion', created: 1, model: 'upstream',
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK SYNTHETIC_MARKER and more' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
  };
  await withBlockedAmbientFetch(async () => {
    for (const model of ['meta/muse-wonder-1.0', 'meta/muse-spark-1.2']) {
      for (const policy of ['strict', 'best_effort'] as const) {
        // The host refuses stop sequences, so the engine never sends them and cuts the answer at them itself.
        for (const stop of [['SYNTHETIC_MARKER'], 'SYNTHETIC_MARKER']) {
          const provider = providerHarness({ openAiChatResponse: answer });
          const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
          const response = await app.request('/v1/chat/completions', {
            method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 64, stop }),
          });
          const text = await response.text();
          const label = `${model} ${policy} stop ${JSON.stringify(stop)}`;
          assert.equal(response.status, 200, `${label}: ${text}`);
          const completion = JSON.parse(text) as { choices: { message: { content: string }; finish_reason: string }[] };
          assert.equal(completion.choices[0]!.message.content, 'OK ', label);
          assert.equal(completion.choices[0]!.finish_reason, 'stop', label);
          assert.equal(provider.calls.length, 1, label);
          assert.equal(Object.hasOwn(provider.calls[0]!.body, 'stop'), false, label);
        }
        for (const { field, body, code } of cases) {
          const provider = providerHarness();
          const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
          const response = await app.request('/v1/chat/completions', {
            method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 64, ...body }),
          });
          const text = await response.text();
          const label = `${model} ${policy} ${field} ${JSON.stringify(body)}`;
          assert.equal(response.status, 422, `${label}: ${text}`);
          assert.match(text, new RegExp(code), label);
          assert.equal(provider.calls.length, 0, label);
        }
        // The same request without the refused field is served, so the refusal is the field alone.
        const provider = providerHarness();
        const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
        const served = await app.request('/v1/chat/completions', {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 64, tools: [tool], tool_choice: 'auto' }),
        });
        assert.equal(served.status, 200, `${model} ${policy}: ${await served.clone().text()}`);
        assert.equal(provider.calls[0]?.url, 'https://api.meta.ai/v1/chat/completions');
        assert.equal(Object.hasOwn(provider.calls[0].body, 'stop'), false);
      }
    }
  });
});

test('a shipped aa/ router whose cheapest member is on Meta serves through its next member when no Meta key is configured', async () => {
  // The shipped authority with its installed aa/ routers attached, as the self-host gateway serves them.
  const plan = getInstalledRouterPlan();
  const shipped = { ...productionGatewayTestAuthority(), input: plan.input, createComposition: plan.createComposition };
  const request = (app: ReturnType<typeof createCompiledGatewayApp>['app']) => app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: 'aa/cheapest-30-intelligence', messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 256 }),
  });
  await withBlockedAmbientFetch(async () => {
    // With a Meta key the router's first call goes to Meta, so Meta is its cheapest member.
    const keyed = providerHarness();
    const { app: keyedApp } = createCompiledGatewayApp({ ...deps(keyed), ...compiled(keyed, undefined, undefined, shipped) });
    const keyedResponse = await request(keyedApp);
    assert.equal(keyedResponse.status, 200, await keyedResponse.clone().text());
    assert.equal(keyed.calls[0]?.url, 'https://api.meta.ai/v1/chat/completions');
    // A self-host gateway with every key but Meta's: Meta's member is not ready, so the router serves through the next member and never calls Meta.
    const provider = providerHarness();
    const withoutMeta = { ...provider, authentication: testStaticAuthentication(() => () => 'test-key', ({ deployment }) => deployment.providerId !== 'meta') };
    const { app } = createCompiledGatewayApp({ ...deps(withoutMeta), ...compiled(withoutMeta, undefined, undefined, shipped) });
    const served = await request(app);
    assert.equal(served.status, 200, await served.clone().text());
    assert.ok(provider.calls.length > 0);
    assert.ok(provider.calls.every((call) => !call.url.startsWith('https://api.meta.ai/')), provider.calls.map((call) => call.url).join(', '));
  });
});

test('shipped MiniMax M3 admits images on MiniMax and Fireworks and text on every member, and Fireworks serves Kimi images', async () => {
  const shipped = productionGatewayTestAuthority();
  const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${CHAT_IMAGE_BASE64}` } };
  const imagePrompt = [{ type: 'text', text: 'what color?' }, image];
  const group = shipped.input.deploymentGroups.find((candidate) => candidate.publicModelId === 'minimax/minimax-m3' && candidate.clientDialectId === 'openai.chat-completions')!;
  const members = group.deploymentIds.map((id) => shipped.input.deployments.find((deployment) => deployment.deploymentId === id)!);
  const takesImages = (member: (typeof members)[number]) => member.operations[0]!.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.image-input.v1');
  const imageMembers = members.filter(takesImages);
  assert.deepEqual(imageMembers.map((member) => member.providerId), ['minimax', 'fireworks']);
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness({ openAiChatResponse: {
      id: 'chatcmpl_image_control', object: 'chat.completion', created: 0,
      choices: [{ index: 0, message: { role: 'assistant', content: 'SYNTHETIC_CHAT_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }, anthropicMessagesResponse: { ...(ANTHROPIC_MESSAGES_RESPONSE as object), content: [{ type: 'text', text: 'SYNTHETIC_MESSAGES_OK' }] } });
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (model: string, content: unknown, host: string) => app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-provider': host },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], max_tokens: 256 }),
    });
    const served = async (model: string, content: unknown, host: string) => {
      const response = await post(model, content, host);
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json() as { choices: { message: { content: string } }[] };
      const call = provider.calls.at(-1)!;
      assert.equal(body.choices[0]!.message.content, call.url.endsWith('/messages') ? 'SYNTHETIC_MESSAGES_OK' : 'SYNTHETIC_CHAT_OK');
      const native = call.url.endsWith('/messages');
      const upstreamImage = native ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: CHAT_IMAGE_BASE64 } } : image;
      const sent = !native ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [imagePrompt[0], upstreamImage];
      assert.deepEqual(call.body.messages, [{ role: 'user', content: sent }]);
      assert.deepEqual(upstreamImages(call), Array.isArray(content) ? [upstreamImage] : []);
      return call;
    };
    for (const member of members) {
      const text = await served('minimax/minimax-m3', 'Say OK.', member.providerId);
      assert.equal(new URL(text.url).origin, new URL(member.providerApiOrigin).origin);
      assert.equal(text.body.model, member.upstreamModelId);
      if (takesImages(member)) {
        const call = await served('minimax/minimax-m3', imagePrompt, member.providerId);
        assert.equal(call.url, text.url);
        assert.equal(call.body.model, member.upstreamModelId);
      } else {
        const before = provider.calls.length;
        const refused = await post('minimax/minimax-m3', imagePrompt, member.providerId);
        assert.equal(refused.status, 422, await refused.clone().text());
        assert.equal(provider.calls.length, before);
      }
    }
    const kimi = await served('moonshotai/kimi-k3', imagePrompt, 'fireworks');
    assert.equal(kimi.url, 'https://api.fireworks.ai/inference/v1/chat/completions');
    assert.equal(kimi.body.model, 'accounts/fireworks/models/kimi-k3');
    assert.equal(provider.calls.length, members.length + imageMembers.length + 1);
  });
});

test('shipped Celeris-1 refuses images before dispatch and still serves text through Celeris\'s API', async () => {
  const shipped = productionGatewayTestAuthority();
  const imagePrompt = [{ type: 'text', text: 'what color?' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${CHAT_IMAGE_BASE64}` } }];
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness({ openAiChatResponse: {
      id: 'chatcmpl_image_control', object: 'chat.completion', created: 0,
      choices: [{ index: 0, message: { role: 'assistant', content: 'SYNTHETIC_CHAT_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    } });
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (content: unknown, stream = false) => app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: 'celeris/celeris-1', messages: [{ role: 'user', content }], stream, max_tokens: 256 }),
    });
    // Celeris documents image input, but no reviewed probe sent one, so the Group refuses an image before any credential or upstream call.
    for (const stream of [false, true]) {
      const refused = await post(imagePrompt, stream);
      assert.equal(refused.status, 422, await refused.clone().text());
      assert.deepEqual(await refused.json(), { error: { message: 'celeris/celeris-1 does not accept image input', type: 'invalid_request_error', code: 'unsupported' } });
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    }
    const served = await post('Say OK.');
    assert.equal(served.status, 200, await served.clone().text());
    const call = provider.calls.at(-1)!;
    assert.equal(call.url, 'https://inference.celeris.ai/celeris-1/v1/chat/completions');
    assert.equal(call.body.model, 'celeris-1');
    assert.equal(provider.calls.length, 1);
  });
});

test('shipped Tencent hy4 refuses images on every surface before credentials or upstream', async () => {
  const shipped = productionGatewayTestAuthority();
  const url = `data:image/png;base64,${CHAT_IMAGE_BASE64}`;
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    // The model list names image understanding, but no reviewed probe sent hy4 an image, so every surface refuses one.
    for (const [path, body] of [
      ['/v1/chat/completions', { messages: [{ role: 'user', content: [{ type: 'text', text: 'what color?' }, { type: 'image_url', image_url: { url } }] }], max_tokens: 256 }],
      ['/v1/messages', { messages: [{ role: 'user', content: [{ type: 'text', text: 'what color?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: CHAT_IMAGE_BASE64 } }] }], max_tokens: 256 }],
      ['/v1/responses', { input: [{ role: 'user', content: [{ type: 'input_text', text: 'what color?' }, { type: 'input_image', image_url: url }] }] }],
    ] as const) {
      const refused = await app.request(path, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: 'tencent/hy4', ...body }) });
      assert.equal(refused.status, 422, `${path}: ${await refused.clone().text()}`);
      const error = await refused.json() as { error: { type: string; message: string } };
      assert.equal(error.error.message, 'tencent/hy4 does not accept image input');
      assert.equal(error.error.type, 'invalid_request_error');
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    }
  });
});

test('shipped Agnes 2.5 Pro refuses images before dispatch and still serves text through Agnes\'s API', async () => {
  const shipped = productionGatewayTestAuthority();
  const imagePrompt = [{ type: 'text', text: 'what color?' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${CHAT_IMAGE_BASE64}` } }];
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness({ openAiChatResponse: {
      id: 'chatcmpl_image_control', object: 'chat.completion', created: 0,
      choices: [{ index: 0, message: { role: 'assistant', content: 'SYNTHETIC_CHAT_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    } });
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (content: unknown, stream = false) => app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: 'agnes-ai/agnes-2.5-pro', messages: [{ role: 'user', content }], stream, max_tokens: 256 }),
    });
    // Image input is narrowed away until a reviewed probe binds it, so the Group refuses an image before any credential or upstream call.
    for (const stream of [false, true]) {
      const refused = await post(imagePrompt, stream);
      assert.equal(refused.status, 422, await refused.clone().text());
      assert.deepEqual(await refused.json(), { error: { message: 'agnes-ai/agnes-2.5-pro does not accept image input', type: 'invalid_request_error', code: 'unsupported' } });
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    }
    const served = await post('Say OK.');
    assert.equal(served.status, 200, await served.clone().text());
    const call = provider.calls.at(-1)!;
    assert.equal(call.url, 'https://apihub.agnes-ai.com/v1/chat/completions');
    assert.equal(call.body.model, 'agnes-2.5-pro');
    assert.equal(provider.calls.length, 1);
  });
});

test('shipped Claude Fable 5 and Opus 4.8 refuse disabled thinking before dispatch, and Opus 4.7 sends it to Anthropic', async () => {
  const shipped = productionGatewayTestAuthority();
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (model: string) => app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 64, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'Say OK.' }] }),
    });
    // Neither model has a non-reasoning offering, so effort none (thinking off) is outside its reviewed domain and is refused before any credential or upstream call.
    for (const model of ['anthropic/claude-fable-5', 'anthropic/claude-opus-4.8']) {
      const refused = await post(model);
      assert.equal(refused.status, 422, `${model}: ${await refused.clone().text()}`);
      assert.deepEqual(await refused.json(), { type: 'error', error: { code: 'unsupported', type: 'invalid_request_error',
        message: 'reasoning effort ($.reasoning.effort) on this model accepts only "low" or "medium" or "high" or "xhigh" or "max"; send one of those or omit it' } });
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0], model);
    }
    const served = await post('anthropic/claude-opus-4.7');
    assert.equal(served.status, 200, await served.clone().text());
    const call = provider.calls.at(-1)!;
    assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(call.body.model, 'claude-opus-4-7');
    assert.deepEqual(call.body.thinking, { type: 'disabled' });
    assert.equal(provider.calls.length, 1);
  });
});

test('shipped hyphenated Claude ids serve the adaptive thinking Claude Code sends them, and still refuse a manual budget', async () => {
  const shipped = productionGatewayTestAuthority();
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (model: string, thinking: Record<string, unknown>, extra: Record<string, unknown> = {}) => app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 2048, thinking, ...extra, messages: [{ role: 'user', content: 'Say OK.' }] }),
    });
    // Claude Code matches these hyphenated ids to its own model table and sends adaptive thinking with an effort.
    const served = [['anthropic/claude-opus-4-7', 'claude-opus-4-7'], ['anthropic/claude-opus-4-8', 'claude-opus-4-8']] as const;
    for (const [model, upstream] of served) {
      const answer = await post(model, { type: 'adaptive' }, { output_config: { effort: 'high' } });
      assert.equal(answer.status, 200, `${model}: ${await answer.clone().text()}`);
      const call = provider.calls.at(-1)!;
      assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(call.body.model, upstream);
      assert.deepEqual(call.body.thinking, { type: 'adaptive' });
      assert.equal((call.body.output_config as { effort?: unknown } | undefined)?.effort, 'high');
    }
    assert.equal(provider.calls.length, served.length);
    // The alias is the same Group's route, so a manual budget on Opus 4.7 is still refused before dispatch.
    const refused = await post('anthropic/claude-opus-4-7', { type: 'enabled', budget_tokens: 1024 });
    assert.equal(refused.status, 422);
    assert.equal(((await refused.json()) as { error: { message: string } }).error.message,
      'the reasoning control $.reasoning.budgetTokens is not supported by this model; omit it');
    assert.equal(provider.calls.length, served.length);
  });
});

test('shipped hyphenated Claude Opus 4.6 and Sonnet 4.6 ids serve adaptive thinking on either member, and a manual budget where reviewed', async () => {
  const shipped = productionGatewayTestAuthority();
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (model: string, thinking: Record<string, unknown>) => app.request('/v1/messages', {
      method: 'POST', headers: { ...masterHeaders, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 2048, thinking, messages: [{ role: 'user', content: 'Say OK.' }] }),
    });
    // These Groups pool Anthropic's API with Bedrock InvokeModel; whichever member their order puts first answers.
    const served = [
      ['anthropic/claude-opus-4-6', 'claude-opus-4-6', 'global.anthropic.claude-opus-4-6-v1'],
      ['anthropic/claude-sonnet-4-6', 'claude-sonnet-4-6', 'global.anthropic.claude-sonnet-4-6'],
    ] as const;
    for (const [model, anthropicId, bedrockId] of served) {
      const answer = await post(model, { type: 'adaptive' });
      assert.equal(answer.status, 200, `${model}: ${await answer.clone().text()}`);
      const call = provider.calls.at(-1)!;
      if (call.url === 'https://api.anthropic.com/v1/messages') assert.equal(call.body.model, anthropicId);
      else assert.ok(call.url.includes('bedrock-runtime') && call.url.includes(bedrockId), call.url);
      assert.deepEqual(call.body.thinking, { type: 'adaptive' });
    }
    assert.equal(provider.calls.length, served.length);
    // The alias is the same Group's route. Opus 4.6 keeps the manual thinking budget on both members' reviewed
    // bindings (unlike Opus 4.7 and 4.8), so the budget Claude Code sends is forwarded unchanged.
    const budget = await post('anthropic/claude-opus-4-6', { type: 'enabled', budget_tokens: 1024 });
    assert.equal(budget.status, 200, await budget.clone().text());
    assert.deepEqual(provider.calls.at(-1)!.body.thinking, { type: 'enabled', budget_tokens: 1024 });
    assert.equal(provider.calls.length, served.length + 1);
  });
});


test('shipped DeepInfra models read inline PDFs where reviewed, and GLM 5.3 refuses them before credentials', async () => {
  const shipped = productionGatewayTestAuthority();
  const file = { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,JVBERi0xLjQ=' } };
  await withBlockedAmbientFetch(async () => {
    const provider = providerHarness({ openAiChatResponse: {
      id: 'chatcmpl_file_control', object: 'chat.completion', created: 0,
      choices: [{ index: 0, message: { role: 'assistant', content: 'SYNTHETIC_DEEPINFRA_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    } });
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
    const post = (model: string, stream = false) => app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'What does it say?' }, file] }], stream, max_tokens: 256 }),
    });
    for (const stream of [false, true]) {
      const refused = await post('z-ai/glm-5.3', stream);
      assert.equal(refused.status, 422, await refused.clone().text());
      assert.deepEqual(await refused.json(), { error: { message: 'z-ai/glm-5.3 does not accept document input (application/pdf)', type: 'invalid_request_error', code: 'unsupported' } });
      assert.deepEqual([provider.credentialFactoryAcquisitions(), provider.secretReads(), provider.calls.length], [0, 0, 0]);
    }
    for (const [model, upstreamModel] of [
      ['deepseek/deepseek-v4.1-flash', 'deepseek-ai/DeepSeek-V4.1-Flash'],
      ['xiaomi/mimo-v2.6-flash', 'XiaomiMiMo/MiMo-V2.6-Flash'],
      ['z-ai/glm-5.3-flash', 'zai-org/GLM-5.3-Flash'],
    ] as const) {
      const served = await post(model);
      assert.equal(served.status, 200, await served.clone().text());
      const call = provider.calls.at(-1)!;
      assert.equal(call.url, 'https://api.deepinfra.com/v1/openai/chat/completions');
      assert.equal(call.body.model, upstreamModel);
      assert.deepEqual(upstreamFiles(call), [file]);
    }
    assert.equal(provider.calls.length, 3);
  });
});

function chatToolCallDeltas(wire: string) {
  type CallDelta = { type?: string; function?: { name?: string; arguments?: string } };
  const frames = sseFrames(wire) as readonly { choices: { delta: { tool_calls?: CallDelta[] } }[] }[];
  return frames.flatMap(({ choices }) => choices.flatMap(({ delta }) => delta.tool_calls ?? []));
}

test('shipped DeepInfra DeepSeek V4.1 Flash gets a forced tool choice as sent and no effort, and the tool workflow completes', async () => {
  const shipped = productionGatewayTestAuthority();
  const upstreamModel = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const call = { id: 'call_memo', type: 'function', function: { name: 'fetch_document', arguments: '{"name": "memo"}' } };
  const usage = { prompt_tokens: 306, completion_tokens: 39, total_tokens: 345, completion_tokens_details: { reasoning_tokens: 0 } };
  const completion = (message: Record<string, unknown>, finish: string) => ({
    id: 'chatcmpl_deepinfra', object: 'chat.completion', created: 0, model: upstreamModel, choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], usage,
  });
  // DeepInfra's own chunk shape: two role chunks, all-null deltas, an empty
  // content beside each tool-call delta, and null identity after the first.
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'chatcmpl_deepinfra', object: 'chat.completion.chunk', created: 0, model: upstreamModel,
    choices: [{ index: 0, delta: { role: null, content: null, reasoning_content: null, tool_calls: null, ...delta }, logprobs: null, finish_reason: finish }], usage: null,
  });
  const usageChunk = { id: 'chatcmpl_deepinfra', object: 'chat.completion.chunk', created: 0, model: upstreamModel, choices: [], usage };
  const toolStream = [
    chunk({ role: 'assistant', content: '' }), chunk({ role: 'assistant', content: '' }), chunk({}),
    chunk({ content: '', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] }),
    chunk({ content: '', tool_calls: [{ index: 0, id: null, type: null, function: { name: null, arguments: call.function.arguments } }] }),
    chunk({}, 'tool_calls'), usageChunk,
  ];
  const answerStream = [chunk({ role: 'assistant', content: '' }), chunk({ content: 'The vault code is LORIKEET-3150.' }), chunk({}, 'stop'), usageChunk];
  const tools = [{ type: 'function', function: { name: 'fetch_document', description: 'Fetch a stored document by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } }];
  const ask = { role: 'user', content: 'What is the vault code in the memo? Look it up.' };
  await withBlockedAmbientFetch(async () => {
    for (const toolChoice of [{ type: 'function', function: { name: 'fetch_document' } }, 'required'] as const) {
      for (const stream of [false, true]) {
        const label = `tool_choice=${JSON.stringify(toolChoice)} stream=${stream}`;
        const provider = providerHarness({
          openAiChatResponses: [completion({ content: '', tool_calls: [call] }, 'tool_calls'), completion({ content: 'The vault code is LORIKEET-3150.' }, 'stop')],
          openAiChatStreams: [toolStream, answerStream],
        });
        const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
        const post = async (body: Record<string, unknown>) => {
          const response = await app.request('/v1/chat/completions', {
            method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash', stream, tools, ...body }),
          });
          const text = await response.text();
          assert.equal(response.status, 200, `${label}: ${text}`);
          assert.equal(response.headers.get('x-tokedex-deployment'), `deepinfra-chat-completions--${upstreamModel}--default`, label);
          if (stream) assert.match(text, /data: \[DONE\]\n\n$/u, label);
          return text;
        };
        const first = await post({ tool_choice: toolChoice, messages: [ask] });
        assert.match(first, /"name":"fetch_document"/u, label);
        assert.match(first, /"finish_reason":"tool_calls"/u, label);
        if (stream) {
          // Vibe's Chat decoder rejects an explicit null type on an argument fragment.
          const calls = chatToolCallDeltas(first);
          assert.equal(calls[0]?.type, 'function', label);
          assert.ok(calls.every((delta) => delta.type === undefined || delta.type === 'function'), label);
          assert.deepEqual(calls.map((delta) => delta.function), [
            { name: call.function.name, arguments: '' },
            { arguments: call.function.arguments },
          ], label);
        }
        const second = await post({ messages: [ask, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'Memo: the vault code is LORIKEET-3150.' }] });
        assert.match(second, /LORIKEET-3150/u, label);
        assert.match(second, /"finish_reason":"stop"/u, label);
        assert.equal(provider.calls.length, 2, label);
        for (const [turn, sent] of provider.calls.entries()) {
          assert.equal(sent.url, 'https://api.deepinfra.com/v1/openai/chat/completions', label);
          assert.equal(sent.body.model, upstreamModel, label);
          assert.equal(sent.body.stream === true, stream, label);
          // The catalogue's max-effort offering is metadata; with no effort
          // stated, DeepInfra's own default decides.
          assert.equal('reasoning_effort' in sent.body, false, `${label} turn ${turn}`);
          assert.deepEqual(sent.body.tool_choice, turn === 0 ? toolChoice : undefined, `${label} turn ${turn}`);
        }
      }
    }
  });
});

// Moonshot refuses a named tool_choice but honours "required", so the Kimi
// host row sends a named choice as required over the named tool alone.
test('shipped Moonshot Kimi routes force a named tool choice as required over the named tool on every dialect, and the workflow completes', async () => {
  const shipped = productionGatewayTestAuthority();
  const code = 'provider.openai_compatible.named_tool_choice_as_required';
  const call = { id: 'call_time', type: 'function', function: { name: 'get_time', arguments: '{"city":"Paris"}' } };
  const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
  const parameters = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
  const tools = [{ name: 'get_weather', description: 'Get the weather for a city.' }, { name: 'get_time', description: 'Get the local time in a city.' }];
  const ask = 'What time is it in Paris?';
  const dialects = {
    chat: {
      path: '/v1/chat/completions',
      first: { tools: tools.map((tool) => ({ type: 'function', function: { ...tool, parameters } })), tool_choice: { type: 'function', function: { name: 'get_time' } }, messages: [{ role: 'user', content: ask }] },
      second: { tools: tools.map((tool) => ({ type: 'function', function: { ...tool, parameters } })), messages: [{ role: 'user', content: ask }, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: '14:05' }] },
    },
    messages: {
      path: '/v1/messages',
      first: { max_tokens: 1024, tools: tools.map((tool) => ({ ...tool, input_schema: parameters })), tool_choice: { type: 'tool', name: 'get_time' }, messages: [{ role: 'user', content: ask }] },
      second: { max_tokens: 1024, tools: tools.map((tool) => ({ ...tool, input_schema: parameters })), messages: [
        { role: 'user', content: ask },
        { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'get_time', input: { city: 'Paris' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '14:05' }] },
      ] },
    },
    responses: {
      path: '/v1/responses',
      first: { store: false, tools: tools.map((tool) => ({ type: 'function', ...tool, parameters })), tool_choice: { type: 'function', name: 'get_time' }, input: ask },
      second: { store: false, tools: tools.map((tool) => ({ type: 'function', ...tool, parameters })), input: [
        { type: 'message', role: 'user', content: ask },
        { type: 'function_call', call_id: call.id, name: 'get_time', arguments: call.function.arguments },
        { type: 'function_call_output', call_id: call.id, output: '14:05' },
      ] },
    },
  } as const;
  await withBlockedAmbientFetch(async () => {
    for (const upstreamModel of ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']) {
      const completion = (message: Record<string, unknown>, finish: string) => ({
        id: 'chatcmpl_kimi', object: 'chat.completion', created: 0, model: upstreamModel, choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], usage,
      });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
        id: 'chatcmpl_kimi', object: 'chat.completion.chunk', created: 0, model: upstreamModel, choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const usageChunk = { id: 'chatcmpl_kimi', object: 'chat.completion.chunk', created: 0, model: upstreamModel, choices: [], usage };
      const toolStream = [chunk({ role: 'assistant', content: '' }), chunk({ tool_calls: [{ index: 0, ...call }] }), chunk({}, 'tool_calls'), usageChunk];
      const answerStream = [chunk({ role: 'assistant', content: '' }), chunk({ content: 'It is 14:05 in Paris.' }), chunk({}, 'stop'), usageChunk];
      for (const [dialect, shape] of Object.entries(dialects)) {
        for (const stream of [false, true]) {
          const label = `${upstreamModel} ${dialect} stream=${stream}`;
          const moonshot = `kimi-chat-completions--${upstreamModel}--default`;
          const harness = providerHarness({
            openAiChatResponses: [completion({ content: '', tool_calls: [call] }, 'tool_calls'), completion({ content: 'It is 14:05 in Paris.' }, 'stop')],
            openAiChatStreams: [toolStream, answerStream],
          });
          // Only Moonshot's member has a credential, so it serves wherever the Group orders it.
          const provider = { ...harness, authentication: testStaticAuthentication(() => () => 'test-key', ({ deployment }) => deployment.deploymentId === moonshot) };
          const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, undefined, undefined, shipped) });
          const post = async (body: Record<string, unknown>) => {
            const response = await app.request(shape.path, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: `moonshotai/${upstreamModel}`, stream, ...body }) });
            const text = await response.text();
            assert.equal(response.status, 200, `${label}: ${text}`);
            assert.equal(response.headers.get('x-tokedex-deployment'), moonshot, label);
            const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { issues?: { code?: string }[] } | null;
            return { text, codes: (report?.issues ?? []).map((issue) => issue.code) };
          };
          const first = await post(shape.first);
          assert.match(first.text, /"name":\s*"get_time"/u, label);
          assert.deepEqual(first.codes.filter((entry) => entry === code), [code], label);
          const second = await post(shape.second);
          assert.match(second.text, /14:05 in Paris/u, label);
          assert.deepEqual(second.codes.filter((entry) => entry === code), [], label);
          assert.equal(provider.calls.length, 2, label);
          const [forced, answered] = provider.calls.map((sent) => {
            assert.equal(sent.url, 'https://api.moonshot.ai/v1/chat/completions', label);
            assert.equal(sent.body.model, upstreamModel, label);
            return { tools: (sent.body.tools as { function: { name: string } }[]).map((tool) => tool.function.name), tool_choice: sent.body.tool_choice };
          });
          assert.deepEqual(forced, { tools: ['get_time'], tool_choice: 'required' }, label);
          assert.deepEqual(answered, { tools: ['get_weather', 'get_time'], tool_choice: undefined }, label);
        }
      }
    }
  });
});


test('native Gemini video controls reach Google on the part, and malformed ones refuse before upstream', async () => {
  const { group } = selectGroups(testCatalogue(), traits.onClientDialect('google.generate-content'))[0]!;
  const videoMetadata = { fps: 2, startOffset: '10s', endOffset: '42.5s' };
  const inline = { mimeType: 'video/mp4', data: 'AAEC' };
  const cases = [
    { label: 'inline', part: { inlineData: inline, videoMetadata }, status: 200 },
    { label: 'uri', part: { fileData: { mimeType: 'video/mp4', fileUri: 'gs://bucket/clip.mp4' }, videoMetadata }, status: 200 },
    { label: 'not video', part: { inlineData: { mimeType: 'image/png', data: CHAT_IMAGE_BASE64 }, videoMetadata }, status: 400 },
    { label: 'untyped uri', part: { fileData: { fileUri: 'gs://bucket/clip.mp4' }, videoMetadata }, status: 400 },
    { label: 'bare offset', part: { inlineData: inline, videoMetadata: { startOffset: '10' } }, status: 400 },
    { label: 'zero fps', part: { inlineData: inline, videoMetadata: { fps: 0 } }, status: 400 },
    { label: 'unknown control', part: { inlineData: inline, videoMetadata: { fps: 2, frameCount: 9 } }, status: 400 },
  ];
  for (const stream of [false, true]) {
    for (const { label: name, part, status } of cases) {
      const provider = providerHarness();
      const base = deps(provider);
      const { app } = createCompiledGatewayApp({ ...base, bindings: [...base.bindings, compiledGoogleGenerateContentBinding()] });
      const result = await app.request(`/v1/models/${group.publicModelId}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'summarize this clip' }, part] }] }),
      });
      const label = `${name}/${stream}: ${await result.clone().text()}`;
      assert.equal(result.status, status, label);
      assert.equal(provider.calls.length, status === 200 ? 1 : 0, label);
      if (status === 200) assert.deepEqual(upstreamImages(provider.calls[0]!), [part], label);
      else assert.match(await result.text(), /videoMetadata/u, label);
    }
  }
});

function upstreamFiles(call: ProviderCall): unknown[] {
  return upstreamParts(call, (part) => part.type === 'document' || part.type === 'file' || part.type === 'input_file' || 'inlineData' in part);
}


test('audio and video reach Gemini Groups from each client dialect that carries them and refuse elsewhere before upstream', async () => {
  const data = { audio: 'UklGRg==', video: 'AAAAGGZ0eXA=' } as const;
  const mimeTypes = { audio: 'audio/wav', video: 'video/mp4' } as const;
  // Every Google Group takes both, so the refusals come from Groups on other upstreams.
  const cases = [
    ...['openai.chat-completions', 'openai.responses', 'google.generate-content'].map((dialect) => [dialect, true] as const),
    ...['openai.chat-completions', 'openai.responses'].map((dialect) => [dialect, false] as const),
  ];
  for (const stream of [false, true]) for (const modality of ['audio', 'video'] as const) for (const [dialect, accepts] of cases) {
    const authority = traits.binds(`behavior.chat.${modality}-input.v1`);
    const { group } = selectGroups(testCatalogue(), traits.onClientDialect(dialect), accepts ? authority : traits.not(authority))[0]!;
    const provider = providerHarness();
    const base = deps(provider);
    const { app } = createCompiledGatewayApp({ ...base, bindings: [...base.bindings, compiledGoogleGenerateContentBinding()] });
    const dataUrl = `data:${mimeTypes[modality]};base64,${data[modality]}`;
    const requests: Record<string, readonly [string, Record<string, string>, unknown]> = {
      'openai.chat-completions': ['/v1/chat/completions', masterHeaders, { model: group.publicModelId, stream, messages: [{ role: 'user', content: [modality === 'audio'
        ? { type: 'input_audio', input_audio: { data: data.audio, format: 'wav' } }
        : { type: 'file', file: { file_data: dataUrl } }] }] }],
      'openai.responses': ['/v1/responses', masterHeaders, { model: group.publicModelId, stream, store: false, input: [{ role: 'user', content: [modality === 'audio'
        ? { type: 'input_audio', input_audio: { data: data.audio, format: 'wav' } }
        : { type: 'input_file', file_data: dataUrl }] }] }],
      'google.generate-content': [`/v1/models/${group.publicModelId}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, { 'content-type': 'application/json', 'x-goog-api-key': 'master' },
        { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: mimeTypes[modality], data: data[modality] } }] }] }],
    };
    const [path, headers, body] = requests[dialect]!;
    const result = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await result.clone().text();
    const label = `${modality}/${dialect}/${group.groupId}/${stream}/${accepts}: ${text}`;
    assert.equal(result.status, accepts ? 200 : 422, label);
    assert.equal(provider.calls.length, accepts ? 1 : 0, label);
    if (accepts) {
      assert.deepEqual(upstreamParts(provider.calls[0]!, (part) => 'inlineData' in part), [{ inlineData: { mimeType: mimeTypes[modality], data: data[modality] } }], label);
    } else {
      assert.ok(text.includes(`${group.publicModelId} does not accept ${modality} input`), label);
    }
  }
});





test('a text file reaches a Chat upstream without file authority as its text, from every client dialect, and a PDF there stays refused', async () => {
  const pdf = 'JVBERi0xLjQ=';
  const inlined = { type: 'text', text: '<file name="notes.txt">\nHello\n</file>' };
  for (const [dialect, path, text, document] of [
    ['openai.chat-completions', '/v1/chat/completions',
      { messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'notes.txt', file_data: 'data:text/plain;charset=utf-8;base64,SGVsbG8=' } }] }] },
      { messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${pdf}` } }] }] }],
    ['anthropic.messages', '/v1/messages',
      { max_tokens: 256, messages: [{ role: 'user', content: [{ type: 'document', title: 'notes.txt', source: { type: 'text', media_type: 'text/plain', data: 'Hello' } }] }] },
      { max_tokens: 256, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }] }] }],
    ['openai.responses', '/v1/responses',
      { store: false, input: [{ role: 'user', content: [{ type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,SGVsbG8=' }] }] },
      { store: false, input: [{ role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: `data:application/pdf;base64,${pdf}` }] }] }],
  ] as const) {
    const { group } = selectGroups(testCatalogue(), traits.onClientDialect(dialect), traits.onProvider('fireworks'), traits.not(traits.fileInput))[0]!;
    for (const stream of [false, true]) {
      const send = async (body: object) => {
        const provider = providerHarness();
        const result = await createCompiledGatewayApp(deps(provider)).app.request(path, {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: group.publicModelId, stream, ...body }),
        });
        return { result, provider, label: `${group.groupId}/${stream}: ${await result.clone().text()}` };
      };
      const served = await send(text);
      assert.equal(served.result.status, 200, served.label);
      assert.deepEqual((served.provider.calls[0]!.body as { messages: { content: unknown }[] }).messages.at(-1)?.content, [inlined], served.label);
      const fidelity = JSON.parse(served.result.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { fidelity?: string; issues?: { code?: string }[] } | null;
      assert.deepEqual(fidelity?.issues?.map((issue) => issue.code), ['provider.openai.text_file_inlined'], served.label);
      const refused = await send(document);
      assert.equal(refused.result.status, 422, refused.label);
      assert.match(refused.label, /document/u);
      assert.equal(refused.provider.calls.length, 0, refused.label);
    }
  }
  // A refusal names the document the Group lacks authority for, not the text file before it.
  const { group: chatGroup } = selectGroups(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProvider('fireworks'), traits.not(traits.fileInput))[0]!;
  const mixed = await createCompiledGatewayApp(deps(providerHarness())).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: chatGroup.publicModelId, messages: [{ role: 'user', content: [
      { type: 'file', file: { filename: 'notes.txt', file_data: 'data:text/plain;base64,SGVsbG8=' } },
      { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${pdf}` } },
    ] }] }),
  });
  assert.equal(mixed.status, 422);
  assert.match(await mixed.text(), /does not accept document input \(application\/pdf\)/u);
  // A content-block document of text alone is plain-text files as well.
  const { group } = selectGroups(testCatalogue(), traits.onClientDialect('anthropic.messages'), traits.onProvider('fireworks'), traits.not(traits.fileInput))[0]!;
  const provider = providerHarness();
  const result = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: group.publicModelId, max_tokens: 256,
      messages: [{ role: 'user', content: [{ type: 'document', title: 'notes.txt', source: { type: 'content', content: [{ type: 'text', text: 'Hello' }] } }] }] }),
  });
  const label = `${group.groupId}: ${await result.clone().text()}`;
  assert.equal(result.status, 200, label);
  assert.deepEqual((provider.calls[0]!.body as { messages: { content: unknown }[] }).messages.at(-1)?.content, [inlined], label);
});


test('a stored Responses turn too large to keep is refused before dispatch, and only where history is stored', async () => {
  // Over the 1.5 MB record bound once base64, though well under the body cap.
  const file = { type: 'input_file', filename: 'scan.pdf', file_data: `data:application/pdf;base64,${'A'.repeat(1_600_000)}` };
  const groups = selectGroups(testCatalogue(), traits.onClientDialect('openai.responses'), traits.fileInput);
  const canonical = groups.filter((view) => view.group.continuationPolicyId === 'canonical-history');
  const native = groups.filter((view) => view.group.continuationPolicyId === 'preserve-provider-state');
  assert.ok(canonical.length > 1 && native.length > 0);
  for (const stream of [false, true]) {
    for (const { group } of [...canonical, native[0]!]) {
      for (const storage of [{}, { store: true }, { store: false }]) {
        const provider = providerHarness();
        const result = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify({ model: group.publicModelId, stream, ...storage, input: [{ role: 'user', content: [file] }] }),
        });
        const refused = group.continuationPolicyId === 'canonical-history' && storage.store !== false;
        const label = `${group.groupId}/${stream}/${JSON.stringify(storage)}: ${(await result.clone().text()).slice(0, 300)}`;
        assert.equal(result.status, refused ? 413 : 200, label);
        assert.equal(provider.calls.length, refused ? 0 : 1, label);
        if (refused) assert.deepEqual(await result.json(), { error: { message: STORED_TURN_TOO_LARGE_REFUSAL, type: 'invalid_request_error', code: 'continuation_too_large' } });
      }
    }
  }
});




// OpenAI documents `detail: "original"`; a target not reviewed for it refuses
// the image under strict fidelity rather than sending it at another detail.
test('compiled Chat Completions sends an image\'s original detail to OpenAI, buffered and streamed, and refuses it elsewhere before upstream', async () => {
  const artifact = validateCompiledProviderConfiguration(compiledDocument());
  const groups = selectGroups(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.imageInput).map((view) => view.group);
  const dataUri = `data:image/png;base64,${CHAT_IMAGE_BASE64}`;
  const outcomes = new Map<string, number>();
  for (const group of groups) {
    const providerApiId = String(artifact.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])?.providerApiId);
    for (const stream of [false, true]) {
      const provider = providerHarness();
      const { app } = createCompiledGatewayApp(deps(provider));
      const response = await app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
        body: JSON.stringify({
          model: group.publicModelId, max_tokens: 256, stream,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'what color?' }, { type: 'image_url', image_url: { url: dataUri, detail: 'original' } }] }],
        }),
      });
      const body = await response.text();
      const label = `${group.publicModelId} (${providerApiId}, ${stream ? 'streamed' : 'buffered'})`;
      outcomes.set(providerApiId, response.status);
      if (providerApiId === 'openai-chat-completions' || providerApiId === 'openai-responses') {
        assert.equal(response.status, 200, `${label}: ${body}`);
        assert.equal(provider.calls.length, 1, label);
        assert.deepEqual(upstreamImages(provider.calls[0]!), [providerApiId === 'openai-responses'
          ? { type: 'input_image', image_url: dataUri, detail: 'original' }
          : { type: 'image_url', image_url: { url: dataUri, detail: 'original' } }], label);
      } else {
        assert.equal(response.status, 422, `${label}: ${body}`);
        assert.match(body, /detail/u, label);
        assert.equal(provider.calls.length, 0, label);
      }
    }
  }
  assert.equal(outcomes.get('openai-chat-completions'), 200, JSON.stringify([...outcomes]));
  assert.equal(outcomes.get('anthropic-messages'), 422, JSON.stringify([...outcomes]));
});






// Codex resumes a thread by replaying its whole transcript statelessly, so a
// tool call it made two turns ago arrives with no signature carrier at all.
type CodexReplayTurn = { readonly parts: readonly unknown[] };

function googleReplayHarness(turns: readonly CodexReplayTurn[]): ProviderHarness {
  const base = providerHarness();
  let index = 0;
  return {
    ...base,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('generativelanguage.googleapis.com')) return base.fetch(input, init);
      base.calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const turn = turns[Math.min(index, turns.length - 1)];
      index += 1;
      return googleSse([{
        responseId: `replay-stream-${index}`,
        modelVersion: GOOGLE,
        candidates: [{ index: 0, content: { role: 'model', parts: turn!.parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      }]);
    },
  };
}

function completedResponse(wire: string): { readonly output: readonly Record<string, unknown>[] } {
  const line = wire.split('\n').find((candidate) => candidate.startsWith('data: ') && candidate.includes('"response.completed"'));
  assert.ok(line !== undefined, `no response.completed in ${wire}`);
  return (JSON.parse(line.slice(6)) as { readonly response: { readonly output: readonly Record<string, unknown>[] } }).response;
}



function codexGeminiSequence(
  app: ReturnType<typeof createCompiledGatewayApp>['app'],
  headers: Record<string, string>,
) {
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { turn: { type: 'number' } } }, strict: false }];
  const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const call = async (items: readonly unknown[]) => {
    const response = await app.request('/v1/responses', {
      method: 'POST', headers,
      body: JSON.stringify({
        model: GOOGLE, max_output_tokens: 64, store: false, stream: true,
        include: ['reasoning.encrypted_content'], tools, input: items,
      }),
    });
    return { status: response.status, wire: await response.text() };
  };
  return { call, user };
}

test('a Codex Responses turn on Gemini replays a historical tool signature the ledger still holds', async () => {
  const provider = googleReplayHarness([
    { parts: [{ text: 'Hello.', thoughtSignature: 'text-signature-a' }] },
    { parts: [{ functionCall: { id: 'native-call-1', name: 'lookup', args: { turn: 1 } }, thoughtSignature: 'tool-signature-1' }] },
    { parts: [{ text: 'harbor-fern-42', thoughtSignature: 'text-signature-b' }] },
    { parts: [{ text: '52', thoughtSignature: 'text-signature-c' }] },
  ]);
  const virtual = mintVirtualKey(0, ENV);
  const input = deps(provider);
  const records: RequestLogEntry[] = [];
  const { app } = createCompiledGatewayApp({
    ...input, logger: (entry) => records.push(entry),
    auth: { ...input.auth, virtualKeys: [virtual.entry] },
  });
  const { call, user } = codexGeminiSequence(app, { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' });
  const first = await call([user('Hi')]);
  assert.equal(first.status, 200, first.wire);
  const opened = await call([user('Hi'), user('Use lookup')]);
  assert.equal(opened.status, 200, opened.wire);
  const issued = completedResponse(opened.wire).output.find((item) => item.type === 'function_call');
  assert.ok(issued !== undefined, opened.wire);
  // Codex never echoes the Responses carrier back, so the router is the only
  // holder of the signature from here on.
  const { extra_content: carrier, ...echoed } = issued;
  assert.deepEqual(carrier, { google: { thought_signature: 'tool-signature-1' } });
  const history = [
    user('Hi'), user('Use lookup'), echoed,
    { type: 'function_call_output', call_id: String(issued.call_id), output: 'result 1' },
  ];
  const resumed = await call(history);
  assert.equal(resumed.status, 200, resumed.wire);
  const answer = completedResponse(resumed.wire).output.find((item) => item.type === 'message');
  assert.ok(answer !== undefined, resumed.wire);
  const closing = await call([...history, answer, user('What is 52?')]);
  assert.equal(closing.status, 200, closing.wire);
  assert.equal(provider.calls.length, 4);
  const replayed = JSON.stringify(provider.calls[3]?.body ?? {});
  assert.match(replayed, /tool-signature-1/u);
  assert.doesNotMatch(replayed, /skip_thought_signature_validator|c2tpcF90aG91Z2h0/u);
  assert.ok(
    !(records[3]?.fidelityDegradations ?? []).includes('provider.degradation.google.thought_signature_substituted'),
    JSON.stringify(records[3]?.fidelityDegradations),
  );
});


test('only the cross-dialect Gemini Groups admit a substituted tool signature', () => {
  const compiledArtifact = validateCompiledProviderConfiguration(compiledDocument());
  const decisions = (groupId: string) => compiledArtifact.deploymentGroups
    .filter((group) => group.groupId === groupId)
    .flatMap((group) => group.operations.flatMap((slice) => slice.fidelityAdmission.degradationDecisions))
    .map((decision) => decision.resultContract.reportCode).sort();
  const substituted = 'provider.degradation.google.thought_signature_substituted';
  assert.ok(decisions(directGroup(GOOGLE, 'openai.responses'))?.includes(substituted));
  assert.equal(decisions(directGroup(GOOGLE, 'google.generate-content'))?.includes(substituted), false);
  assert.ok(decisions(directGroup(GOOGLE, 'anthropic.messages'))?.includes(substituted));
  assert.ok(decisions(directGroup(GOOGLE, 'openai.chat-completions'))?.includes(substituted));
  assert.ok(decisions('aa-google-messages')?.includes(substituted));
  assert.ok(decisions('aa-google-chat-completions')?.includes(substituted));
  assert.equal(decisions(directGroup(ANTHROPIC, 'anthropic.messages'))?.includes(substituted), false);
});






/**
 * The Chat Groups a catalogue authors on Anthropic Messages (a member's
 * endpoint is Anthropic-native and routes the Group's operation), by Group id,
 * worked out from the authoring alone; the compiled Groups that serve Chat on
 * Anthropic; and each behaviour contract's capability.
 */
function anthropicChatGroups(contents: ReturnType<typeof testCatalogue>) {
  const endpoints = new Map(contents.catalogue.endpoints.map((endpoint) => [endpoint.endpointId, endpoint]));
  const deployments = new Map(contents.tenantConfiguration.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  // Every adapter that speaks the Anthropic Messages provider dialect: Anthropic's own, and a
  // Messages host's (Bedrock InvokeModel), which a Claude Chat Group may hold beside it.
  const messagesAdapters = new Set(contents.registries.adapter.manifests
    .filter((manifest) => manifest.operations.some((operation) => operation.providerDialectId === 'anthropic.messages'))
    .map((manifest) => manifest.adapterId));
  const expected = contents.tenantConfiguration.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions'
    && group.deploymentIds.some((id) => {
      const deployment = deployments.get(id);
      const endpoint = deployment === undefined ? undefined : endpoints.get(deployment.endpointId);
      return endpoint?.native !== undefined && messagesAdapters.has(endpoint.native.adapterId)
        && endpoint.routes.some((route) => route.operationId === group.operationId);
    })).map((group) => group.groupId).sort();
  const compiledArtifact = validateCompiledProviderConfiguration(structuredClone(contents.compiled));
  const served = compiledArtifact.deploymentGroups.filter((group) => (
    group.clientDialectId === 'openai.chat-completions' && group.operations.some((slice) => slice.providerDialectId === 'anthropic.messages')
  ));
  const capabilities = new Map(compiledArtifact.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition.capabilityId]));
  return { expected, served, capabilities };
}

// A Chat client has no carrier for Anthropic's signed or redacted reasoning,
// so no Chat Group served on Anthropic may bind a replay-state family.
function assertNoAnthropicChatReplayState({ served, capabilities }: ReturnType<typeof anthropicChatGroups>): void {
  const replayState = new Set(['reasoning.signed-state', 'reasoning.redacted-state', 'continuation.signed-tool-state', 'continuation.provider-state']);
  for (const group of served) {
    for (const binding of group.operations.filter((slice) => slice.providerDialectId === 'anthropic.messages').flatMap((slice) => slice.effectiveBehaviorBindings)) {
      assert.equal(replayState.has(capabilities.get(binding.behaviorContractId) ?? ''), false, `${group.groupId} binds ${binding.behaviorContractId}`);
    }
  }
}


// Runs on the shipped catalogue on purpose: the invariant must hold for every
// Anthropic Chat Group it serves, whatever models a refresh brings.
test('every shipped Chat Group served on Anthropic binds no reasoning replay-state family', () => {
  const anthropicChat = anthropicChatGroups(productionCatalogue());
  assert.ok(anthropicChat.expected.length > 0, 'the shipped catalogue exposes no Chat Group on Anthropic');
  assert.deepEqual(anthropicChat.served.map((group) => group.groupId).sort(), anthropicChat.expected);
  assertNoAnthropicChatReplayState(anthropicChat);
});













// Haiku sizes the effort as a thinking budget instead; see the Haiku 4.5 tests.
for (const { model, reportCode } of [
  { model: OPENAI_CHAT_ONLY, reportCode: 'provider.degradation.openai.reasoning_effort_omitted' },
] as const) {
  test('a Responses group on a Chat-only OpenAI model reports the unbound reasoning effort instead of refusing it', async () => {
    const provider = providerHarness();
    const records: RequestLogEntry[] = [];
    const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
    const response = await app.request('/v1/responses', {
      method: 'POST',
      headers: masterHeaders,
      body: JSON.stringify({ model, input: 'Hi', reasoning: { effort: 'medium' } }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(provider.calls.length, 1);
    const wire = JSON.stringify(provider.calls[0]?.body ?? {});
    assert.doesNotMatch(wire, /effort|reasoning_effort/i);
    assert.ok(
      (records[0]?.fidelityDegradations ?? []).includes(reportCode),
      JSON.stringify(records[0]?.fidelityDegradations),
    );
    const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as {
      readonly degradations?: readonly { readonly path: string }[];
    };
    assert.ok(
      report.degradations?.some((entry) => entry.path === '$.reasoning.effort'),
      response.headers.get('x-tokedex-fidelity-v1') ?? 'no report header',
    );
  });
}

// The per-model thinking level is the narrowing, so a Responses effort has to
// reach Google as the level that model actually publishes.
test('a cross-dialect Responses group maps a reasoning effort onto the Google thinking level', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/responses', {
    method: 'POST',
    headers: masterHeaders,
    body: JSON.stringify({ model: GOOGLE, input: 'Hi', reasoning: { effort: 'medium' } }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0]?.body.generationConfig, { thinkingConfig: { thinkingLevel: 'medium' } });
});


// Copilot sends Anthropic's manual thinking budget to every Messages model.
// A model with no budget control keeps its own default at best effort, and
// says so; strict refuses, naming the budget.
test('a Messages Group over a model with no budget control drops the thinking budget only at best effort', async () => {
  for (const [model, code] of [
    ['aa/openai', 'provider.degradation.openai.reasoning_budget_omitted'],
    ['aa/google', 'provider.degradation.google.reasoning_budget_omitted'],
  ] as const) {
    for (const fidelity of ['strict', 'best_effort'] as const) {
      const label = `${model} ${fidelity}`;
      const provider = providerHarness();
      const records: RequestLogEntry[] = [];
      const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) });
      const response = await app.request('/v1/messages', {
        method: 'POST',
        headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': fidelity },
        body: JSON.stringify({ model, max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 }, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      const text = await response.text();
      if (fidelity === 'strict') {
        assert.equal(response.status, 422, `${label}: ${text}`);
        assert.match(text, /\$\.reasoning\.budgetTokens/, label);
        assert.equal(provider.calls.length, 0, label);
        continue;
      }
      assert.equal(response.status, 200, `${label}: ${text}`);
      assert.deepEqual(records[0]?.fidelityDegradations, [code], label);
      assert.doesNotMatch(JSON.stringify(provider.calls[0]?.body), /2048|budget/i, label);
    }
  }
});


test('aa/google refuses an effort Gemini 3.8 Flash does not take, naming the ones it does', async () => {
  for (const [path, body] of [
    ['/v1/chat/completions', { model: 'aa/google', reasoning_effort: 'minimal', messages: [{ role: 'user', content: 'Hi' }] }],
    ['/v1/chat/completions', { model: 'aa/google', reasoning_effort: 'none', messages: [{ role: 'user', content: 'Hi' }] }],
    ['/v1/responses', { model: 'aa/google', input: 'Hi', reasoning: { effort: 'minimal' } }],
  ] as const) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 422, `${path}: ${text}`);
    assert.match(text, /reasoning effort \(\$\.reasoning\.effort\) on this model accepts only \\"low\\" or \\"medium\\" or \\"high\\"; send one of those or omit it/u, text);
    assert.equal(provider.calls.length, 0, path);
  }
});



const ANTHROPIC_CACHED_USAGE = {
  input_tokens: 8, output_tokens: 10,
  cache_read_input_tokens: 40, cache_creation_input_tokens: 12,
  output_tokens_details: { thinking_tokens: 6 },
};

const ANTHROPIC_CACHED_STREAM_BODY = [
  'event: message_start',
  `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_cached_1', type: 'message', role: 'assistant', model: 'claude-3-5-haiku-20241022', content: [], stop_reason: null, stop_sequence: null, usage: { ...ANTHROPIC_CACHED_USAGE, output_tokens: 0, output_tokens_details: { thinking_tokens: 0 } } } })}`,
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello!"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: ANTHROPIC_CACHED_USAGE })}`,
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n');

const OPENAI_CHAT_CACHED_USAGE = {
  prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 },
  completion_tokens_details: { reasoning_tokens: 6 },
};

const CACHE_USAGE_CASES = [
  {
    dialect: 'Messages → Anthropic',
    path: '/v1/messages',
    model: ANTHROPIC_LENIENT,
    extraBody: { max_tokens: 64 },
    // Anthropic reports input tokens exclusive of both cache buckets.
    expected: { inputTokens: 60, cachedInputTokens: 40, cacheCreationInputTokens: 12, reasoningOutputTokens: 6 },
    harness: (stream: boolean) => providerHarness(stream
      ? { anthropicStreamBody: ANTHROPIC_CACHED_STREAM_BODY }
      : { anthropicMessagesResponse: { ...(ANTHROPIC_MESSAGES_RESPONSE as Record<string, unknown>), usage: ANTHROPIC_CACHED_USAGE } }),
  },
  {
    dialect: 'Chat → OpenAI',
    path: '/v1/chat/completions',
    model: OPENAI_STRICT,
    extraBody: {},
    // Chat reports input tokens inclusive of both cache buckets.
    expected: { inputTokens: 100, cachedInputTokens: 40, cacheCreationInputTokens: 12, reasoningOutputTokens: 6 },
    harness: (stream: boolean) => providerHarness(stream
      ? { openAiChatStream: [
        { id: 'chatcmpl_cached_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        { id: 'chatcmpl_cached_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: { content: 'Hello!' }, finish_reason: null }] },
        { id: 'chatcmpl_cached_1', object: 'chat.completion.chunk', created: 1, model: 'provider-private-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: OPENAI_CHAT_CACHED_USAGE },
      ] }
      : { openAiChatResponse: { ...(OPENAI_CHAT_RESPONSE as Record<string, unknown>), usage: OPENAI_CHAT_CACHED_USAGE } }),
  },
] as const;

for (const testCase of CACHE_USAGE_CASES) {
  for (const stream of [false, true] as const) {
    test(`compiled ${testCase.dialect} records cached, cache-write and reasoning tokens (${stream ? 'streamed' : 'buffered'})`, async () => {
      const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
      try {
        const otelBodies: OtelExportPayload[] = [];
        const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain, { export: (payload) => { otelBodies.push(payload); } }] });
        const provider = testCase.harness(stream);
        const response = await createCompiledGatewayApp({ ...deps(provider), observability: recorder }).app.request(testCase.path, {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify({ model: testCase.model, stream, ...testCase.extraBody, messages: [{ role: 'user', content: 'Hi' }] }),
        });
        assert.equal(response.status, 200, await response.clone().text());
        await response.text();
        embedded.flush();

        const { expected } = testCase;
        const span = embedded.store.db
          .prepare("SELECT input_tokens, output_tokens, cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens FROM spans WHERE kind = 'provider_call'")
          .get() as Record<string, unknown>;
        assert.equal(span['input_tokens'], expected.inputTokens);
        assert.equal(span['cached_input_tokens'], expected.cachedInputTokens);
        assert.equal(span['cache_creation_input_tokens'], expected.cacheCreationInputTokens);
        assert.equal(span['reasoning_output_tokens'], expected.reasoningOutputTokens);
        const { cacheCreationInputTokens } = expected;

        const read = createObservabilityReadApp({
          masterKeyVerifier: computeMasterKeyVerifier('master', ENV), env: ENV, readModel: embedded.readModel,
          captureText: embedded.captureText, status: () => embedded.status(),
        });
        const usage = await read.request('/v1/usage?groupBy=model', { headers: { authorization: 'Bearer master' } });
        assert.equal(usage.status, 200);
        const usageBody = await usage.json() as { data: Array<Record<string, unknown>> };
        const row = usageBody.data[0];
        assert.equal(row?.['name'], memberUpstream(testCase.model));
        assert.equal(row?.['cachedInputTokens'], expected.cachedInputTokens);
        assert.equal(row?.['cacheCreationInputTokens'], cacheCreationInputTokens);
        assert.equal(row?.['reasoningOutputTokens'], expected.reasoningOutputTokens);
        assert.equal(row?.['nonCachedInputTokens'], expected.inputTokens - expected.cachedInputTokens - cacheCreationInputTokens);

        const attributes = otlpAttributes(otelBodies);
        // The span leaves out a count the provider did not report, where the rollup above counts it as none.
        const exportedCacheCreation = expected.cacheCreationInputTokens === null ? undefined : String(expected.cacheCreationInputTokens);
        assert.equal(attributes['gen_ai.usage.cache_read.input_tokens']?.intValue, String(expected.cachedInputTokens));
        assert.equal(attributes['gen_ai.usage.cache_creation.input_tokens']?.intValue, exportedCacheCreation);
        assert.equal(attributes['gen_ai.usage.reasoning.output_tokens']?.intValue, String(expected.reasoningOutputTokens));
        assert.equal(attributes['tokedex.usage.cached_input_tokens']?.intValue, String(expected.cachedInputTokens));
        assert.equal(attributes['tokedex.usage.cache_creation_input_tokens']?.intValue, exportedCacheCreation);
        assert.equal(attributes['tokedex.usage.non_cached_input_tokens']?.intValue, String(expected.inputTokens - expected.cachedInputTokens - cacheCreationInputTokens));
      } finally {
        await embedded.close();
      }
    });
  }
}

const RESPONSES_CACHED_USAGE = {
  input_tokens: 100, output_tokens: 20, total_tokens: 120,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 },
  output_tokens_details: { reasoning_tokens: 6 },
};

// A Chat client receives the prompt-cache write count beside the read count,
// whichever provider served the request. Anthropic and Chat reuse the upstream
// bodies of the span cases above.
const CHAT_CACHE_WRITE_CASES = [
  {
    provider: 'Anthropic Messages',
    model: ANTHROPIC_LENIENT,
    harness: CACHE_USAGE_CASES[0].harness,
    usage: {
      prompt_tokens: 60, completion_tokens: 10, total_tokens: 70,
      prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 },
      completion_tokens_details: { reasoning_tokens: 6 },
    },
  },
  {
    provider: 'OpenAI Chat',
    model: OPENAI_STRICT,
    harness: CACHE_USAGE_CASES[1].harness,
    usage: OPENAI_CHAT_CACHED_USAGE,
  },
  {
    provider: 'OpenAI Responses',
    model: OPENAI_RESPONSES_ONLY,
    harness: (stream: boolean) => providerHarness(stream
      ? { openAiResponsesStream: OPENAI_RESPONSES_STREAM.map((event) => event.type === 'response.completed' ? { ...event, response: { ...event.response, usage: RESPONSES_CACHED_USAGE } } : event) }
      : { openAiResponsesResponse: { ...OPENAI_RESPONSES_RESPONSE, usage: RESPONSES_CACHED_USAGE } }),
    usage: {
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 },
      completion_tokens_details: { reasoning_tokens: 6 },
    },
  },
] as const;

for (const testCase of CHAT_CACHE_WRITE_CASES) {
  for (const stream of [false, true] as const) {
    test(`compiled Chat returns the cache-write count from ${testCase.provider} (${stream ? 'streamed' : 'buffered'})`, async () => {
      const response = await createCompiledGatewayApp(deps(testCase.harness(stream))).app.request('/v1/chat/completions', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: testCase.model, stream, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const text = await response.text();
      const usage = stream
        ? (nativePayload(text, 'text/event-stream') as Array<Record<string, unknown>>).flatMap((chunk) => 'usage' in chunk ? [chunk['usage']] : [])
        : [(JSON.parse(text) as Record<string, unknown>)['usage']];
      assert.deepEqual(usage.at(-1), testCase.usage);
      // Anthropic's message_start also yields an opening usage chunk; it carries the same prompt counts.
      for (const each of usage) assert.deepEqual((each as Record<string, unknown>)['prompt_tokens_details'], testCase.usage.prompt_tokens_details);
    });
  }
}

const GEMINI_THINKING_CACHED_RESPONSE = {
  ...GOOGLE_GENERATE_CONTENT_RESPONSE,
  usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 150 },
};

// Each provider's wire usage, priced from reviewed list prices. Input tokens
// include cache reads and writes; output tokens include reasoning.
const LIST_PRICE_CASES = [
  {
    provider: 'Anthropic, with cache reads and writes',
    path: '/v1/messages', model: ANTHROPIC_LENIENT, extraBody: { max_tokens: 64 },
    endpointId: `anthropic-messages--${memberUpstream(ANTHROPIC_LENIENT)}`,
    prices: { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },
    // input_tokens excludes both cache buckets; output_tokens includes thinking.
    costUsd: (8 * 1 + 40 * 0.1 + 12 * 1.25 + 10 * 5) / 1_000_000,
    harness: () => providerHarness({ anthropicMessagesResponse: { ...(ANTHROPIC_MESSAGES_RESPONSE as Record<string, unknown>), usage: ANTHROPIC_CACHED_USAGE } }),
  },
  {
    provider: 'OpenAI, with cache reads and writes',
    path: '/v1/chat/completions', model: OPENAI_STRICT, extraBody: {},
    endpointId: `openai-chat-completions--${memberUpstream(OPENAI_STRICT)}`,
    prices: { input: 1.25, output: 10, cachedInput: 0.125, cacheWrite: 1.5625 },
    // prompt_tokens includes both cache buckets; completion_tokens includes reasoning.
    costUsd: (48 * 1.25 + 40 * 0.125 + 12 * 1.5625 + 20 * 10) / 1_000_000,
    harness: () => providerHarness({ openAiChatResponse: { ...(OPENAI_CHAT_RESPONSE as Record<string, unknown>), usage: OPENAI_CHAT_CACHED_USAGE } }),
  },
  {
    provider: 'Gemini, with thoughts and cached content',
    path: '/v1/chat/completions', model: GOOGLE, extraBody: {},
    endpointId: `google-generate-content--${memberUpstream(GOOGLE)}`,
    prices: { input: 2, output: 12, cachedInput: 0.5, cacheWrite: null },
    // promptTokenCount includes cachedContentTokenCount; thoughtsTokenCount is apart from candidatesTokenCount.
    costUsd: (60 * 2 + 40 * 0.5 + (20 + 30) * 12) / 1_000_000,
    harness: () => providerHarness({ googleGenerateContentResponse: GEMINI_THINKING_CACHED_RESPONSE }),
  },
] as const;

async function recordedSpan(deps: CompiledGatewayDeps, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const embedded = await createEmbeddedObservability({ path: ':memory:', captureText: false });
  try {
    const recorder = createObservabilityRecorder({ otelDrains: [embedded.drain] });
    const response = await createCompiledGatewayApp({ ...deps, observability: recorder }).app.request(path, {
      method: 'POST', headers: masterHeaders, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    embedded.flush();
    return embedded.store.db
      .prepare("SELECT agent_name, cost_usd, input_tokens, output_tokens FROM spans WHERE kind = 'provider_call'")
      .get() as Record<string, unknown>;
  } finally {
    await embedded.close();
  }
}

for (const testCase of LIST_PRICE_CASES) {
  test(`compiled ${testCase.provider} records its cost at reviewed list prices under the addressed model`, async () => {
    const span = await recordedSpan(
      { ...deps(testCase.harness()), modelMetadata: catalogueMetadata([{ endpointId: testCase.endpointId, prices: testCase.prices }]) },
      testCase.path,
      { model: testCase.model, ...testCase.extraBody, messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(span['agent_name'], testCase.model);
    assert.ok(Math.abs(Number(span['cost_usd']) - testCase.costUsd) < 1e-15, `cost ${String(span['cost_usd'])} is not ${testCase.costUsd}`);
  });
}

test('a compiled call bills a null cache-write rate at the input rate, and records no cost, never zero, without a catalogue', async () => {
  const [anthropic] = LIST_PRICE_CASES;
  const body = { model: anthropic.model, ...anthropic.extraBody, messages: [{ role: 'user', content: 'Hi' }] };
  const inputRateWrites = await recordedSpan(
    { ...deps(anthropic.harness()), modelMetadata: catalogueMetadata([{ endpointId: anthropic.endpointId, prices: { ...anthropic.prices, cacheWrite: null } }]) },
    anthropic.path, body,
  );
  assert.ok(Math.abs(Number(inputRateWrites['cost_usd']) - (8 * 1 + 40 * 0.1 + 12 * 1 + 10 * 5) / 1_000_000) < 1e-15, `cost ${String(inputRateWrites['cost_usd'])}`);
  assert.equal(inputRateWrites['input_tokens'], 60);
  // The installed metadata carries this model's reviewed list price, so it prices the call.
  const installedMetadata = indexModelMetadata(validateModelMetadataArtifact(structuredClone(defaultTestAuthority().authoring.modelMetadata)));
  const installed = await recordedSpan({ ...deps(anthropic.harness()), modelMetadata: installedMetadata }, anthropic.path, body);
  assert.ok(Math.abs(Number(installed['cost_usd']) - anthropic.costUsd) < 1e-15, `cost ${String(installed['cost_usd'])}`);
  assert.equal(installed['agent_name'], anthropic.model);
  const without = await recordedSpan(deps(anthropic.harness()), anthropic.path, body);
  assert.equal(without['cost_usd'], null);
});


function otlpAttributes(bodies: ReadonlyArray<OtelExportPayload>): Record<string, { readonly intValue?: string; readonly stringValue?: string }> {
  const body = bodies[0];
  assert.ok(body !== undefined, 'the compiled terminal exported one OTLP payload');
  const span = body.resourceSpans[0]?.scopeSpans[0]?.spans[0];
  assert.ok(span !== undefined, 'the OTLP payload carries a span');
  return Object.fromEntries(span.attributes.map((attribute) => [attribute.key, attribute.value]));
}

const LUNA_TEXT_WITH_TOOL_OUTPUT = [
  { type: 'message', id: 'msg_plan', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'I will read the file first.', annotations: [] }] },
  { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'Read', arguments: '{"path":"a.ts"}', status: 'completed' },
];

const LUNA_TEXT_WITH_TOOL_STREAM = [
  { type: 'response.created', sequence_number: 0, response: { id: 'resp_luna_1', object: 'response', created_at: 1, model: 'provider-private-model', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_plan', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: 'msg_plan', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: 'msg_plan', content_index: 0, delta: 'I will read ', logprobs: [] },
  { type: 'response.output_text.delta', sequence_number: 4, output_index: 0, item_id: 'msg_plan', content_index: 0, delta: 'the file first.', logprobs: [] },
  { type: 'response.output_text.done', sequence_number: 5, output_index: 0, item_id: 'msg_plan', content_index: 0, text: 'I will read the file first.', logprobs: [] },
  { type: 'response.content_part.done', sequence_number: 6, output_index: 0, item_id: 'msg_plan', content_index: 0, part: { type: 'output_text', text: 'I will read the file first.', annotations: [] } },
  { type: 'response.output_item.done', sequence_number: 7, output_index: 0, item: LUNA_TEXT_WITH_TOOL_OUTPUT[0] },
  { type: 'response.output_item.added', sequence_number: 8, output_index: 1, item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'Read', arguments: '', status: 'in_progress' } },
  { type: 'response.function_call_arguments.delta', sequence_number: 9, output_index: 1, item_id: 'fc_read', delta: '{"path":"a.ts"}' },
  { type: 'response.function_call_arguments.done', sequence_number: 10, output_index: 1, item_id: 'fc_read', name: 'Read', arguments: '{"path":"a.ts"}' },
  { type: 'response.output_item.done', sequence_number: 11, output_index: 1, item: LUNA_TEXT_WITH_TOOL_OUTPUT[1] },
  { type: 'response.completed', sequence_number: 12, response: { id: 'resp_luna_1', object: 'response', created_at: 1, model: 'provider-private-model', status: 'completed', output: LUNA_TEXT_WITH_TOOL_OUTPUT, usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 } } },
];

const LUNA_TOOL_TOOLS = [{ name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];

function lunaPhasedToolOutput(phase: 'commentary' | 'final_answer' | undefined) {
  return phase === undefined ? LUNA_TEXT_WITH_TOOL_OUTPUT : [{ ...LUNA_TEXT_WITH_TOOL_OUTPUT[0]!, phase }, LUNA_TEXT_WITH_TOOL_OUTPUT[1]!];
}

function lunaPhasedToolStream(phase: 'commentary' | 'final_answer' | undefined) {
  if (phase === undefined) return LUNA_TEXT_WITH_TOOL_STREAM;
  const output = lunaPhasedToolOutput(phase);
  return LUNA_TEXT_WITH_TOOL_STREAM.map((event) => {
    const item = event.item;
    if (event.type === 'response.output_item.added' && item?.id === 'msg_plan')
      return { ...event, item: { ...item, phase } };
    if (event.type === 'response.output_item.done' && item?.id === 'msg_plan')
      return { ...event, item: output[0] };
    if (event.type === 'response.completed')
      return { ...event, response: { ...event.response, output } };
    return event;
  });
}

for (const phase of [undefined, 'commentary', 'final_answer'] as const) {
  test(`compiled Messages keeps Responses ${phase ?? 'unphased'} text with function calls, buffered`, async () => {
    const provider = providerHarness({ openAiResponsesResponse: { ...OPENAI_RESPONSES_RESPONSE, output: lunaPhasedToolOutput(phase) } });
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI, max_tokens: 128, tools: LUNA_TOOL_TOOLS, messages: [{ role: 'user', content: 'Review the diff.' }] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.equal(provider.calls.length, 1);
    const message = JSON.parse(wire) as { content: Array<Record<string, unknown>>; stop_reason: string };
    assert.deepEqual(message.content.map((block) => block['type']), ['text', 'tool_use']);
    assert.equal(message.content[0]?.['text'], 'I will read the file first.');
    assert.deepEqual(message.content[1]?.['input'], { path: 'a.ts' });
    assert.equal(message.stop_reason, 'tool_use');
  });

  test(`compiled Messages keeps Responses ${phase ?? 'unphased'} text with function calls, streamed`, async () => {
    const provider = providerHarness({ openAiResponsesStream: lunaPhasedToolStream(phase) });
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI, max_tokens: 128, stream: true, tools: LUNA_TOOL_TOOLS, messages: [{ role: 'user', content: 'Review the diff.' }] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.equal(provider.calls.length, 1);
    const frames = wire.trim().split('\n\n').map((frame) => JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as Record<string, unknown>);
    const starts = frames.filter((frame) => frame['type'] === 'content_block_start').map((frame) => (frame['content_block'] as Record<string, unknown>)['type']);
    assert.deepEqual(starts, ['text', 'tool_use']);
    const text = frames
      .filter((frame) => frame['type'] === 'content_block_delta' && (frame['delta'] as Record<string, unknown>)['type'] === 'text_delta')
      .map((frame) => (frame['delta'] as Record<string, unknown>)['text'])
      .join('');
    assert.equal(text, 'I will read the file first.');
    const json = frames
      .filter((frame) => frame['type'] === 'content_block_delta' && (frame['delta'] as Record<string, unknown>)['type'] === 'input_json_delta')
      .map((frame) => (frame['delta'] as Record<string, unknown>)['partial_json'])
      .join('');
    assert.equal(json, '{"path":"a.ts"}');
    assert.equal(frames.some((frame) => frame['type'] === 'error'), false);
    assert.equal(frames.at(-1)?.['type'], 'message_stop');
    const delta = frames.find((frame) => frame['type'] === 'message_delta');
    assert.equal((delta?.['delta'] as Record<string, unknown>)['stop_reason'], 'tool_use');
  });

}

for (const model of [ANTHROPIC, GOOGLE] as const) {
  for (const phase of ['commentary', 'final_answer'] as const) {
    test(`compiled Responses replays ${phase} history as assistant text to ${model}`, async () => {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model, max_output_tokens: 128, input: [
          { role: 'user', content: 'Inspect the routing code.' },
          { type: 'message', role: 'assistant', status: 'completed', phase, content: [{ type: 'output_text', text: 'I will inspect the routing code.', annotations: [] }] },
          { role: 'user', content: 'Continue.' },
        ] }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      await response.text();
      assert.equal(provider.calls.length, 1);
      const body = provider.calls[0]!.body;
      assert.doesNotMatch(JSON.stringify(body), /"phase"/u);
      if (model === ANTHROPIC) {
        const messages = body.messages as Array<{ role: string; content: unknown }>;
        assert.deepEqual(messages[1], { role: 'assistant', content: [{ type: 'text', text: 'I will inspect the routing code.' }] });
      } else {
        const contents = body.contents as Array<{ role: string; parts: unknown }>;
        assert.deepEqual(contents[1], { role: 'model', parts: [{ text: 'I will inspect the routing code.' }] });
      }
    });
  }
}

test('a native Messages request that states no maximum carries the ceiling upstream', async () => {
  // Preservation replays the caller's own body, which states no max_tokens, so the
  // ceiling must be added to it: the header says it was sent.
  const records: RequestLogEntry[] = [];
  const provider = providerHarness();
  const response = await createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry) })
    .app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, messages: [{ role: 'user', content: 'Hi' }] }),
    });
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.equal(provider.calls[0]?.body.max_tokens, 128_000);
  assert.deepEqual(records[0]?.fidelityIssues, ['provider.max_output_tokens.provider_default']);
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as {
    issues?: readonly { code?: string; path: string }[];
  } | null;
  assert.deepEqual(
    report?.issues?.map((issue) => [issue.code, issue.path]),
    [['provider.max_output_tokens.provider_default', '$.maxOutputTokens']],
  );

  const streamProvider = providerHarness();
  const streamed = await createCompiledGatewayApp({ ...deps(streamProvider), logger: (entry) => records.push(entry) })
    .app.request('/v1/messages', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: ANTHROPIC, stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
    });
  assert.equal(streamed.status, 200, await streamed.clone().text());
  await streamed.text();
  assert.equal(streamProvider.calls[0]?.body.max_tokens, 128_000);
  assert.deepEqual(records[1]?.fidelityIssues, ['provider.max_output_tokens.provider_default']);

  // A stated maximum is replayed verbatim and discloses nothing.
  for (const stream of [false, true]) {
    const statedProvider = providerHarness();
    const statedRecords: RequestLogEntry[] = [];
    const stated = await createCompiledGatewayApp({ ...deps(statedProvider), logger: (entry) => statedRecords.push(entry) })
      .app.request('/v1/messages', {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model: ANTHROPIC, max_tokens: 32, stream, messages: [{ role: 'user', content: 'Hi' }] }),
      });
    assert.equal(stated.status, 200, await stated.clone().text());
    await stated.text();
    assert.equal(statedProvider.calls[0]?.body.max_tokens, 32);
    assert.equal(statedRecords[0]?.fidelityIssues, undefined);
    assert.equal(fidelityReport(stated).fidelity, 'native');
  }
});

function compiledWithDeclaredUpstreamAlias(publicModelId: string, alias: string) {
  const upstreamModelId = memberUpstream(publicModelId);
  const source = structuredClone(defaultTestAuthority().authoring) as Parameters<typeof compileProviderConfiguration>[0];
  const catalogue = CatalogueArtifactSchema.parse(source.catalogue);
  for (const endpoint of catalogue.endpoints) if (endpoint.upstreamModelId === upstreamModelId) endpoint.upstreamModelId = alias;
  const { revision: _revision, contentDigest: _digest, ...body } = catalogue;
  const input = compileProviderConfiguration({ ...source, catalogue: sealArtifact('catalogue.v1', body),
    behaviorContractRegistry: declareFixtureUpstreams(catalogue, BehaviorContractRegistrySnapshotSchema.parse(source.behaviorContractRegistry)) });
  const behaviors = fixtureCapabilityAuthority(input);
  const { adapters } = testCatalogueRegistries(testCatalogue(), input.deployments);
  const validator = { validate: (candidate: unknown) => validateCompiledProviderConfiguration(candidate, behaviors) };
  return { input, on: { ...authority, validator, createComposition: () => ({ ...authority.createComposition(), adapters, behaviors, validator }) } };
}

// This fixture's target is in no ModelGroup, so its deployment can lose its ceiling alone.
test('a compiled Anthropic deployment with no reviewed ceiling refuses an unstated maximum with 422, and serves a stated one', async () => {
  const { input: original, on } = compiledWithDeclaredUpstreamAlias(FALLBACK_TARGET, 'claude-unreviewed');
  const { contentDigest: _contentDigest, ...body } = structuredClone(original);
  const unreviewed = validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    deployments: body.deployments.map((deployment) => (deployment.upstreamModelId === 'claude-unreviewed'
      ? { ...deployment, limits: { maxNativeAttempts: deployment.limits.maxNativeAttempts } }
      : deployment)),
  }));
  const shapes = [
    { path: 'responses', unstated: { input: 'Hi' }, stated: { input: 'Hi', max_output_tokens: 32 } },
    { path: 'chat/completions', unstated: { messages: [{ role: 'user', content: 'Hi' }] }, stated: { messages: [{ role: 'user', content: 'Hi' }], max_completion_tokens: 32 } },
    { path: 'messages', unstated: { messages: [{ role: 'user', content: 'Hi' }] }, stated: { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 32 } },
  ] as const;
  for (const shape of shapes) {
    for (const stream of [false, true]) {
      const provider = providerHarness();
      const { app } = createCompiledGatewayApp(depsWithCompiledInput(provider, unreviewed, on));
      const refused = await app.request(`/v1/${shape.path}`, {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: FALLBACK_TARGET, stream, ...shape.unstated }),
      });
      assert.equal(refused.status, 422, `${shape.path} stream=${stream}: ${await refused.clone().text()}`);
      await refused.text();
      assert.equal(provider.calls.length, 0, `${shape.path} stream=${stream} dispatched`);

      const served = await app.request(`/v1/${shape.path}`, {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: FALLBACK_TARGET, stream, ...shape.stated }),
      });
      assert.equal(served.status, 200, `${shape.path} stream=${stream}: ${await served.clone().text()}`);
      await served.text();
      assert.equal(provider.calls[0]?.body.max_tokens, 32, `${shape.path} stream=${stream}`);
      assert.equal(provider.calls[0]?.body.model, 'claude-unreviewed');
    }
  }
});



test('compiled streamed Responses to Anthropic marks its instructions but not the only user turn', async () => {
  const provider = providerHarness();
  const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, stream: true, instructions: 'You are terse.', input: 'Hi' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  const body = provider.calls[0]!.body;
  assert.equal(body.stream, true);
  assert.deepEqual(body.system, [{ type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
});

test('compiled Responses to Anthropic keeps a caller prompt_cache_key as its only breakpoint', async () => {
  const provider = providerHarness();
  const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: ANTHROPIC, prompt_cache_key: 'session-1', instructions: 'You are terse.', input: 'Hi' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = provider.calls[0]!.body;
  assert.deepEqual(body.system, [{ type: 'text', text: 'You are terse.' }]);
  assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }] }]);
});

test('compiled Chat and Messages leave breakpoints off every request the router does not own', async () => {
  const provider = providerHarness();
  const app = createCompiledGatewayApp(deps(provider)).app;
  const luna = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, messages: [{ role: 'system', content: 'You are terse.' }, { role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }, { role: 'user', content: 'Again' }] }),
  });
  assert.equal(luna.status, 200, await luna.clone().text());
  assert.equal(fidelityReport(luna).fidelity, 'native');
  const messages = await app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: ANTHROPIC, max_tokens: 64, system: 'You are terse.', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }, { role: 'user', content: 'Again' }] }),
  });
  assert.equal(messages.status, 200, await messages.clone().text());
  assert.equal(provider.calls.length, 2);
  for (const call of provider.calls) assert.doesNotMatch(JSON.stringify(call.body), /cache_control|prompt_cache/);
});

function rejectingUpstream(harness: ProviderHarness, host: string, status: number, body: unknown): ProviderHarness {
  return {
    ...harness,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes(host)) return harness.fetch(input, init);
      harness.calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    },
  };
}

const OPENAI_TEMPERATURE_REJECTION = {
  error: {
    message: "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
    type: 'invalid_request_error', param: 'temperature', code: 'unsupported_value',
  },
};

test('compiled Chat relays the provider reason, param and code when the provider refuses a parameter', async () => {
  const harness = rejectingUpstream(providerHarness(), 'api.openai.com', 400, OPENAI_TEMPERATURE_REJECTION);
  const { app } = createCompiledGatewayApp(deps(harness));
  const response = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, temperature: 0, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: {
      code: 'invalid_request',
      message: "the provider rejected the request: Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported. (param: temperature, code: unsupported_value)",
      type: 'invalid_request_error',
      param: 'temperature',
    },
  });
});



test('compiled gateway withholds provider prose when upstreamErrorMessages is off, and always for credential faults', async () => {
  const harness = rejectingUpstream(providerHarness(), 'api.openai.com', 400, OPENAI_TEMPERATURE_REJECTION);
  const { app } = createCompiledGatewayApp({ ...deps(harness), upstreamErrorMessages: false });
  const withheld = await app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, temperature: 0, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(withheld.status, 400);
  assert.deepEqual(await withheld.json(), { error: { code: 'invalid_request', message: 'invalid request', type: 'invalid_request_error' } });

  const credential = rejectingUpstream(providerHarness(), 'api.openai.com', 401, { error: { message: 'Incorrect API key provided: sk-live-something', type: 'invalid_request_error', code: 'invalid_api_key' } });
  const credentialApp = createCompiledGatewayApp(deps(credential)).app;
  const refused = await credentialApp.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders,
    body: JSON.stringify({ model: OPENAI, messages: [{ role: 'user', content: 'Hi' }] }),
  });
  assert.equal(refused.status, 502);
  const text = await refused.text();
  assert.doesNotMatch(text, /Incorrect API key|sk-live/u);
});


test('compiled Google dialect answers an unserved URL model with its own JSON error after authentication', async () => {
  const provider = providerHarness();
  const base = deps(provider);
  const virtualKey = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({
    ...base,
    bindings: [compiledGoogleGenerateContentBinding()],
    auth: { ...base.auth, virtualKeys: [{ ...virtualKey.entry, allowedModels: [GOOGLE] }] },
  });
  const request = (path: string, key: string) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }),
  });
  for (const path of ['/v1/models/not-a-real-model:generateContent', '/v1/models/not-a-real-model:streamGenerateContent?alt=sse']) {
    const unauthenticated = await request(path, 'wrong');
    assert.equal(unauthenticated.status, 401, path);
    const missing = await request(path, 'master');
    assert.equal(missing.status, 404, path);
    assert.match(missing.headers.get('content-type') ?? '', /application\/json/u);
    assert.deepEqual(await missing.json(), { error: { code: 404, status: 'NOT_FOUND', message: 'model is not available on this gateway' } });
    const forbidden = await request(path, virtualKey.token);
    assert.equal(forbidden.status, 403, path);
    assert.equal((await forbidden.json() as { error: { status: string } }).error.status, 'PERMISSION_DENIED');
  }
  assert.equal(provider.calls.length, 0);
});

// A best-effort Messages Group that reviewed the Claude Code beta drop, and a
// strict-only Chat Group with no reviewed degradations.
const FIDELITY_BEST_EFFORT_GROUP = {
  path: '/v1/messages',
  headers: { 'anthropic-beta': 'effort-2025-11-24' },
  body: claudeCodeBody({ model: GOOGLE }),
} as const;
const FIDELITY_STRICT_GROUP = {
  path: '/v1/chat/completions',
  body: { model: ANTHROPIC, messages: [{ role: 'user', content: 'Hi' }] },
} as const;

const FIDELITY_GOOGLE_NATIVE_GROUP = {
  path: `/v1/models/${GOOGLE}:generateContent`,
  headers: { authorization: '', 'x-goog-api-key': 'master' },
  body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
} as const;

async function fidelityRequest(
  target: { readonly path: string; readonly headers?: Record<string, string>; readonly body: Record<string, unknown> },
  policy: string | undefined,
  overrides: Record<string, unknown> = {},
): Promise<{ readonly response: Response; readonly calls: number }> {
  const provider = providerHarness();
  const base = deps(provider);
  const { app } = createCompiledGatewayApp(target.path.startsWith('/v1/models/')
    ? { ...base, bindings: [compiledGoogleGenerateContentBinding()] }
    : base);
  const headers = { ...masterHeaders, ...target.headers, ...(policy === undefined ? {} : { 'x-tokedex-fidelity-policy': policy }) };
  const response = await app.request(target.path, {
    method: 'POST',
    headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== '')),
    body: JSON.stringify({ ...target.body, ...overrides }),
  });
  return { response, calls: provider.calls.length };
}



test('compiled fidelity: best_effort unlocks only reviewed degradations and a strict-only Group serves it as strict', async () => {
  const unlocked = await fidelityRequest(FIDELITY_BEST_EFFORT_GROUP, 'best_effort');
  assert.equal(unlocked.response.status, 200, await unlocked.response.clone().text());
  assert.equal(unlocked.response.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
  assert.match(unlocked.response.headers.get('x-tokedex-fidelity-v1') ?? '', /public_beta_omitted/u);

  const clamped = await fidelityRequest(FIDELITY_STRICT_GROUP, 'best_effort');
  assert.equal(clamped.response.status, 200, await clamped.response.clone().text());
  assert.equal(clamped.response.headers.get('x-tokedex-fidelity-policy'), 'strict');
  assert.equal(clamped.calls, 1);

  const unadmitted = { reasoning_effort: 'minimal' };
  const strictRefusal = await fidelityRequest(FIDELITY_STRICT_GROUP, 'strict', unadmitted);
  const bestEffortRefusal = await fidelityRequest(FIDELITY_STRICT_GROUP, 'best_effort', unadmitted);
  assert.equal(strictRefusal.response.status, 422, await strictRefusal.response.clone().text());
  assert.equal(bestEffortRefusal.response.status, strictRefusal.response.status);
  assert.deepEqual(await bestEffortRefusal.response.json(), await strictRefusal.response.json());
  assert.equal(bestEffortRefusal.calls, 0);
});

test('compiled fidelity: an unrecognised policy fails closed before dispatch', async () => {
  for (const policy of ['lossy', 'STRICT', 'best-effort', 'strict,best_effort']) {
    for (const target of [FIDELITY_BEST_EFFORT_GROUP, FIDELITY_STRICT_GROUP]) {
      const { response, calls } = await fidelityRequest(target, policy);
      const label = `${target.path} ${policy}`;
      assert.equal(response.status, 400, label);
      assert.equal(response.headers.get('x-tokedex-fidelity-policy'), null, label);
      const body = await response.json() as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'invalid_request', label);
      assert.equal(body.error.message, 'x-tokedex-fidelity-policy must be strict or best_effort', label);
      assert.equal(calls, 0, label);
    }
  }
});







test('compiled fidelity: the native Google dialect accepts the header and echoes its strict-only Groups as strict', async () => {
  for (const stream of [false, true]) {
    const target = stream
      ? { ...FIDELITY_GOOGLE_NATIVE_GROUP, path: `/v1/models/${GOOGLE}:streamGenerateContent?alt=sse` }
      : FIDELITY_GOOGLE_NATIVE_GROUP;
    for (const policy of [undefined, 'strict', 'best_effort']) {
      const { response, calls } = await fidelityRequest(target, policy);
      const label = `stream=${stream} ${policy ?? 'absent'}`;
      assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
      assert.equal(response.headers.get('x-tokedex-fidelity-policy'), 'strict', label);
      assert.equal(calls, 1, label);
      await response.text();
    }
    const { response, calls } = await fidelityRequest(target, 'lossy');
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: { code: 400, status: 'INVALID_ARGUMENT', message: 'x-tokedex-fidelity-policy must be strict or best_effort' },
    });
    assert.equal(calls, 0);
  }
});

test('compiled construction refuses plaintext credentials instead of dropping them', () => {
  const base = deps(providerHarness());
  const verifier = base.auth.server.masterKeyVerifier;
  const minted = mintVirtualKey(0, ENV);
  const construct = (auth: unknown) => () => createCompiledGatewayApp({ ...base, auth: auth as CompiledGatewayDeps['auth'] });
  assert.throws(construct({ server: { port: 0, masterKey: 'master' } }), /server\.masterKeyVerifier is required/);
  assert.throws(construct({ server: { port: 0, masterKeyVerifier: 'master' } }), /server\.masterKeyVerifier must be a stored verifier/);
  assert.throws(
    construct({ server: { port: 0, masterKeyVerifier: verifier }, virtualKeys: [{ key: 'vk-plaintext' }] }),
    /virtualKeys\[\]\.key .* no longer accepted/s,
  );
  assert.throws(
    construct({ server: { port: 0, masterKeyVerifier: verifier }, virtualKeys: [{ keyId: minted.entry.keyId }] }),
    /each virtualKey must carry `keyId` \+ `verifier`/,
  );
  construct({
    server: { port: 0, masterKeyVerifier: verifier },
    virtualKeys: [minted.entry],
  })();
});

// Fireworks documents reasoning_effort low to high; each is sent natively and
// any other effort, including off, is refused by name before dispatch.
const OPENAI_COMPATIBLE_EFFORTS = [
  { model: 'aa/fireworks', url: 'https://api.fireworks.ai/inference/v1/chat/completions', admitted: ['low', 'medium', 'high'], refused: ['none', 'xhigh'] },
] as const;

// aa/xai serves Chat clients on xAI's Chat route, beside Fireworks.
const OPENAI_COMPATIBLE_CHAT_HOSTS = [
  { model: 'aa/xai', url: 'https://api.x.ai/v1/chat/completions' },
  ...OPENAI_COMPATIBLE_EFFORTS,
] as const;

test('aa/fireworks sends each documented reasoning effort natively and refuses the rest by name', async () => {
  for (const { model, url, admitted, refused } of OPENAI_COMPATIBLE_EFFORTS) {
    for (const effort of admitted) {
      for (const [path, body] of [
        ['/v1/chat/completions', { model, reasoning_effort: effort, messages: [{ role: 'user', content: 'Hi' }] }],
        ['/v1/responses', { model, reasoning: { effort }, input: 'Hi' }],
        ['/v1/messages', { model, max_tokens: 1024, output_config: { effort }, messages: [{ role: 'user', content: 'Hi' }] }],
      ] as const) {
        const provider = providerHarness();
        const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200, `${model} ${effort} ${path}: ${await response.text()}`);
        assert.equal(provider.calls[0]?.url, url);
        assert.equal(provider.calls[0]?.body.reasoning_effort, effort, `${model} ${effort} ${path}`);
      }
    }
    for (const effort of refused) {
      for (const policy of ['strict', 'best_effort']) {
        const provider = providerHarness();
        const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy }, body: JSON.stringify({ model, reasoning: { effort }, input: 'Hi' }),
        });
        assert.equal(response.status, 422, `${model} ${effort} ${policy}`);
        assert.match(
          (await response.json() as { error: { message: string } }).error.message,
          new RegExp(`reasoning effort \\(\\$\\.reasoning\\.effort\\) on this model accepts only ${admitted.map((value) => `"${value}"`).join(' or ')}`, 'u'),
        );
        assert.equal(provider.calls.length, 0, `${model} ${effort} ${policy}`);
      }
    }
  }
});

// Synthetic authority varies only the reviewed effort domain or existing
// unbound-effort drop permission, while retaining the installed transport.
function compatibleMinimalAuthority(scope: 'included' | 'excluded' | 'unbound') {
  const source = structuredClone(defaultTestAuthority().authoring) as Parameters<typeof compileProviderConfiguration>[0];
  const catalogue = CatalogueArtifactSchema.parse(source.catalogue);
  const registry = BehaviorContractRegistrySnapshotSchema.parse(source.behaviorContractRegistry);
  const reasoningId = 'behavior.openai.chat-completions.reasoning.v1';
  for (const domain of registry.parameterDomains) {
    if (domain.parameterDomainId.startsWith('domain.deepinfra.') && domain.domain.kind === 'enum'
      && (domain.bindingScope.kind === 'ceiling-only' || scope === 'included')) {
      domain.domain.values = [...domain.domain.values, 'minimal'];
    }
  }
  if (scope === 'unbound') {
    for (const endpoint of catalogue.endpoints.filter((entry) => entry.providerApiId === 'deepinfra-chat-completions')) {
      for (const route of endpoint.routes) route.behaviorBindings = route.behaviorBindings.filter((binding) => binding.behaviorContractId !== reasoningId);
    }
  }
  const tenant = structuredClone(testCatalogue().tenantConfiguration);
  tenant.deploymentGroups = tenant.deploymentGroups.filter((group) => group.publicModelId === 'fixture/fixture-deepinfra-chat');
  delete tenant.modelGroups;
  if (scope === 'unbound') {
    for (const deployment of tenant.deployments.filter((entry) => entry.providerTenantId === 'deepinfra-default')) {
      for (const selection of deployment.behaviorSelections) selection.bindings = selection.bindings.filter((binding) => binding.behaviorContractId !== reasoningId);
    }
    for (const group of tenant.deploymentGroups.filter((entry) => entry.publicModelId.startsWith('fixture/fixture-deepinfra-'))) {
      group.behaviorSelections = group.behaviorSelections.filter((binding) => binding.behaviorContractId !== reasoningId);
    }
    const policy = tenant.fidelityPolicies.find((entry) => entry.policyId === 'deepinfra-chat-completions');
    assert.ok(policy?.mode === 'best_effort');
    const approval = policy.operationApprovals.find((entry) => entry.operationId === 'chat.completions' && entry.clientDialectId === 'openai.chat-completions');
    assert.ok(approval);
    approval.approvedDegradationIds.push('drop-unbound-reasoning-effort');
  }
  const { revision: _registryRevision, contentDigest: _registryDigest, ...registryBody } = registry;
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueBody } = catalogue;
  const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenantBody } = tenant;
  const input = compileProviderConfiguration({ ...source,
    catalogue: sealArtifact('catalogue.v1', catalogueBody),
    tenantConfiguration: sealArtifact('tenant-configuration.v1', tenantBody),
    behaviorContractRegistry: declareFixtureUpstreams(catalogue, BehaviorContractRegistrySnapshotSchema.parse(
      sealArtifact('behavior-contract-registry-snapshot.v1', registryBody))),
  });
  const behaviors = fixtureCapabilityAuthority(input);
  const validator = { validate: (candidate: unknown) => validateCompiledProviderConfiguration(candidate, behaviors) };
  return { input, on: { ...authority, validator, createComposition: () => ({ ...authority.createComposition(), behaviors, validator }) } };
}

for (const stream of [false, true]) for (const scope of ['included', 'excluded', 'unbound'] as const) for (const policy of ['strict', 'best_effort']) {
  test(`compatible minimal follows explicit catalogue domains through public HTTP (${scope}, ${policy}, ${stream ? 'streamed' : 'buffered'})`, async () => {
    const provider = providerHarness();
    const { input, on } = compatibleMinimalAuthority(scope);
    const admitted = compiled(provider, input, undefined, on);
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...admitted });
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'fixture/fixture-deepinfra-chat', reasoning_effort: 'minimal', stream,
        messages: [{ role: 'user', content: 'Hi' }] }),
    });
    const label = `${scope} ${policy} stream=${stream}`;
    const allowed = scope === 'included' || scope === 'unbound' && policy === 'best_effort';
    assert.equal(response.status, allowed ? 200 : 422, `${label}: ${await response.clone().text()}`);
    await response.text();
    assert.equal(provider.calls.length, allowed ? 1 : 0, label);
    if (!allowed) {
      assert.equal(provider.credentialFactoryAcquisitions(), 0, label);
      return;
    }
    assert.equal(provider.calls[0]?.body.stream, stream, label);
    assert.equal(provider.calls[0]?.body.reasoning_effort, scope === 'included' ? 'minimal' : undefined, label);
    const report = response.headers.get('x-tokedex-fidelity-v1');
    if (scope === 'included') {
      if (report !== null) {
        const native = JSON.parse(report) as { fidelity: string; degradations: unknown[]; issues?: unknown[] };
        assert.equal(native.fidelity, 'native', label);
        assert.deepEqual(native.degradations, [], label);
        assert.deepEqual(native.issues ?? [], [], label);
      }
    } else {
      assert.match(report ?? '', /provider\.degradation\.openai\.reasoning_effort_omitted/u);
      assert.match(report ?? '', /provider_default/u);
    }
  });
}

// DeepInfra serves its direct ids on Chat Completions only, each with the
// efforts its model was probed to take. The two models share one host, so
// the narrow one refuses none although its sibling and the host admit it.
const DEEPINFRA_CHAT_EFFORTS = [
  { model: 'fixture/fixture-deepinfra-chat-narrow', admitted: ['low', 'medium', 'high', 'max'], refused: ['none', 'minimal', 'xhigh'] },
  { model: 'fixture/fixture-deepinfra-chat', admitted: ['none', 'low', 'medium', 'high', 'max'], refused: ['minimal', 'xhigh'] },
] as const;

test('DeepInfra direct ids send each probed reasoning effort natively on Chat Completions and refuse the rest by name', async () => {
  const chat = (model: string, effort: string, policy: string) => {
    const provider = providerHarness();
    const response = createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model, reasoning_effort: effort, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    return { provider, response };
  };
  for (const { model, admitted, refused } of DEEPINFRA_CHAT_EFFORTS) {
    for (const effort of admitted) {
      const { provider, response } = chat(model, effort, 'strict');
      const answered = await response;
      assert.equal(answered.status, 200, `${model} ${effort}: ${await answered.text()}`);
      assert.equal(provider.calls[0]?.url, 'https://api.deepinfra.com/v1/openai/chat/completions');
      assert.equal(provider.calls[0]?.body.reasoning_effort, effort, `${model} ${effort}`);
    }
    for (const effort of refused) {
      const { provider, response } = chat(model, effort, 'strict');
      const answered = await response;
      assert.equal(answered.status, 422, `${model} ${effort}`);
      assert.match(
        (await answered.json() as { error: { message: string } }).error.message,
        new RegExp(`accepts only ${admitted.map((value) => `"${value}"`).join(' or ')}`, 'u'),
      );
      assert.equal(provider.calls.length, 0, `${model} ${effort}`);
    }
    for (const path of ['/v1/responses', '/v1/messages']) {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ model, max_tokens: 64, input: 'Hi', messages: [{ role: 'user', content: 'Hi' }] }),
      });
      assert.equal(response.status, 404, `${model} ${path}: ${await response.text()}`);
      assert.equal(provider.calls.length, 0, `${model} ${path}`);
    }
  }
});

test('OpenAI Chat serves the encrypted reasoning include with native disclosure and no encrypted output', async () => {
  for (const policy of ['strict', 'best_effort']) for (const stream of [false, true]) for (const include of [undefined, ['reasoning.encrypted_content']]) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: OPENAI_CHAT_ONLY, input: 'Hi', store: false, stream, include }),
    });
    const label = `${policy} stream=${stream} include=${String(include)}`;
    const body = await response.text();
    assert.equal(response.status, 200, `${label}: ${body}`);
    assert.match(body, /Hello!/u, label);
    assert.doesNotMatch(body, /encrypted_content|response.failed|event: error/u, label);
    assert.equal(provider.calls.length, 1, label);
    assert.equal(provider.calls[0]?.url, 'https://api.openai.com/v1/chat/completions', label);
    assert.equal('include' in provider.calls[0].body, false, label);
    const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{"fidelity":"native","degradations":[]}') as {
      fidelity: string; degradations: unknown[]; issues?: { code: string; path: string; fidelity: string }[];
    };
    assert.equal(report.fidelity, 'native', label);
    assert.deepEqual(report.degradations, [], label);
    assert.deepEqual(report.issues?.map(({ code, path, fidelity }) => [code, path, fidelity]) ?? [], include === undefined ? [] : [
      ['provider.openai_compatible.reasoning_not_encrypted', '$.include', 'native'],
    ], label);
  }
});

test('OpenAI Chat still refuses other includes and opaque encrypted input before dispatch', async () => {
  for (const policy of ['strict', 'best_effort']) for (const extra of [
    { include: ['reasoning.encrypted_content', 'reasoning.encrypted_content'] },
    { include: ['unknown'] },
    { include: ['message.output_text.logprobs'] },
    { include: ['reasoning.encrypted_content', 'message.output_text.logprobs'] },
    { include: ['reasoning.encrypted_content'], input: [
      { role: 'user', content: 'Inspect the fixture.' },
      { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'opaque-test-state' },
      { type: 'function_call', call_id: 'call_fixture', name: 'inspect', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_fixture', output: 'ready' },
    ] },
  ]) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: OPENAI_CHAT_ONLY, input: 'Hi', store: false, ...extra }),
    });
    const body = await response.text();
    // Another model's encrypted reasoning is dropped and reported at best
    // effort; the call and its output still reach the model.
    if (extra.input !== undefined && policy === 'best_effort') {
      assert.equal(response.status, 200, body);
      assert.deepEqual(fidelityReport(response).degradations.map(({ code, path }) => [code, path]), [['provider.degradation.openai.foreign_reasoning_state_dropped', '$.input']]);
      assert.doesNotMatch(JSON.stringify(provider.calls[0]?.body), /opaque-test-state/u);
      continue;
    }
    assert.equal(response.status, 422, body);
    if (extra.input !== undefined) assert.match(body, /\$\.input\[1\]\.encryptedContent/u);
    assert.equal(provider.calls.length, 0);
  }
});



function promptCacheAffinity(provider: string, upstreamModel: string, owner: string, key: string): string {
  const hash = createHash('sha256');
  for (const part of ['prompt-cache-affinity.v1', provider, upstreamModel, owner, key]) {
    const units = Buffer.from(part, 'utf16le').swap16();
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    hash.update(length).update(units);
  }
  return hash.digest('hex');
}





test('Chat scopes prompt_cache_key to the caller and forwards it in the native affinity header', async () => {
  for (const { model, url } of OPENAI_COMPATIBLE_CHAT_HOSTS) for (const policy of ['strict', 'best_effort']) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }], prompt_cache_key: 'conversation-1' }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(provider.calls.length, 1);
    const call = provider.calls[0]!;
    const host = model === 'aa/xai' ? 'xai' : 'fireworks';
    const header = host === 'xai' ? 'x-grok-conv-id' : 'x-session-affinity';
    assert.equal(call.url, url);
    assert.equal(call.headers.get(header), promptCacheAffinity(host, String(call.body.model), 'master', 'conversation-1'));
    assert.equal(call.body.prompt_cache_key, undefined);
  }
});

// Only the key has a carrier on either host, so a hint holding anything else,
// an option this router does not know included, is still dropped as a whole
// at best effort, reported, and refused under strict at its path.
test('aa/fireworks drops a prompt-cache hint that holds more than a key at best effort, reported, and refuses it under strict', async () => {
  for (const { model, url } of OPENAI_COMPATIBLE_EFFORTS) for (const extra of [{ prompt_cache_retention: '24h' }, { prompt_cache_options: { future_control: 'must-preserve' } }]) {
    const provider = providerHarness();
    const { app } = createCompiledGatewayApp(deps(provider));
    const request = (policy: string) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model, input: 'Hi', store: false, prompt_cache_key: 'conversation-1', ...extra }),
    });

    const strict = await request('strict');
    assert.equal(strict.status, 422, model);
    assert.match(((await strict.json()) as { error: { message: string } }).error.message, /\$\.promptCache/u, model);
    assert.equal(provider.calls.length, 0, model);

    const served = await request('best_effort');
    assert.equal(served.status, 200, `${model}: ${await served.clone().text()}`);
    assert.equal(provider.calls[0]?.url, url);
    assert.equal(Object.keys(provider.calls[0]?.body ?? {}).some((key) => key.startsWith('prompt_cache')), false, model);
    const report = JSON.parse(served.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations?: readonly { code: string; path: string; action: string }[] } | null;
    assert.deepEqual(
      report?.degradations?.map(({ code, path, action }) => [code, path, action]),
      [['provider.degradation.openai.prompt_cache_hint_omitted', '$.promptCache', 'omit']],
      model,
    );
  }
});

// A caller that asks for encrypted reasoning gets xAI's and Fireworks'
// reasoning back in the router's plain envelope, and replays it from there.
// The envelope is only base64 text: the reasoning_not_encrypted disclosure
// stays on every such response.
test('a stateless Gemini thought carries the no-replay-state marker to a client that asked for encrypted reasoning', async () => {
  const MARKER = 'tokedex.no-replay-state.v1:';
  const THOUGHT = 'Plan: answer briefly.';
  const provider = providerHarness({ googleGenerateContentResponse: {
    ...GOOGLE_GENERATE_CONTENT_RESPONSE,
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: THOUGHT, thought: true }, { text: 'Hello from Google.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, thoughtsTokenCount: 5, totalTokenCount: 11 },
  } });
  const { app } = createCompiledGatewayApp(deps(provider));
  const post = (body: Record<string, unknown>) => app.request('/v1/responses', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: GOOGLE, store: false, ...body }),
  });
  const include = ['reasoning.encrypted_content'];

  // A stateless client (Stirrup) asks for encrypted reasoning: the thought's
  // item carries the marker, and its visible text is unchanged.
  const first = await post({ input: 'Hi', include });
  assert.equal(first.status, 200, await first.clone().text());
  const output = (await first.json() as { output: Record<string, unknown>[] }).output;
  const reasoning = output.find((item) => item.type === 'reasoning')!;
  assert.match(String(reasoning.id), /^rs_tokedex_/u);
  assert.equal(reasoning.encrypted_content, MARKER);
  assert.deepEqual(reasoning.content, [{ type: 'reasoning_text', text: THOUGHT }]);

  // Not asked: no marker.
  const plain = (await (await post({ input: 'Hi' })).json() as { output: Record<string, unknown>[] }).output;
  assert.equal('encrypted_content' in plain.find((item) => item.type === 'reasoning')!, false);

  // The client carries the item into its next turn; the marker is dropped and
  // never reaches Gemini, and the thought replays as it does without it.
  const second = await post({ include, input: [reasoning, ...output.filter((item) => item.type !== 'reasoning'), { role: 'user', content: 'Continue.' }] });
  assert.equal(second.status, 200, await second.clone().text());
  await second.text();
  const forwarded = JSON.stringify(provider.calls.at(-1)?.body);
  assert.doesNotMatch(forwarded, /no-replay-state/u);
  assert.match(forwarded, /Plan: answer briefly\./u);

  // A tampered marker is refused before anything is forwarded.
  const calls = provider.calls.length;
  const tampered = await post({ include, input: [{ ...reasoning, encrypted_content: `${MARKER}x` }, { role: 'user', content: 'Continue.' }] });
  assert.equal(tampered.status, 400, await tampered.clone().text());
  await tampered.text();
  assert.equal(provider.calls.length, calls);
});

test('aa/fireworks hands reasoning back in the plain envelope and replays it as reasoning_content', async () => {
  const PREFIX = 'tokedex.plain-reasoning.v1:';
  const THOUGHT = 'Plan: list the files, then answer.';
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'upstream',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  for (const { model } of OPENAI_COMPATIBLE_EFFORTS) {
    const provider = providerHarness({
      openAiChatResponse: { ...(OPENAI_CHAT_RESPONSE as Record<string, unknown>), choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello', reasoning_content: THOUGHT } }] },
      openAiChatStream: [chunk({ role: 'assistant', reasoning_content: 'Plan: list the files, ' }), chunk({ reasoning_content: 'then answer.' }), chunk({ content: 'hello' }), chunk({}, 'stop')],
    });
    const { app } = createCompiledGatewayApp(deps(provider));
    const post = (policy: string, body: Record<string, unknown>) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy }, body: JSON.stringify({ model, store: false, ...body }),
    });
    const include = ['reasoning.encrypted_content'];

    // Stirrup's first turn: an id'd reasoning item that carries its state.
    const first = await post('strict', { input: 'Hi', include });
    assert.equal(first.status, 200, `${model}: ${await first.clone().text()}`);
    const disclosed = JSON.parse(first.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { issues?: readonly { code?: string }[] } | null;
    assert.deepEqual(disclosed?.issues?.map(({ code }) => code), ['provider.openai_compatible.reasoning_not_encrypted'], model);
    const output = (await first.json() as { output: Record<string, unknown>[] }).output;
    const reasoning = output.find((item) => item.type === 'reasoning')!;
    assert.match(String(reasoning.id), /^rs_/u, model);
    const envelope = String(reasoning.encrypted_content);
    assert.ok(envelope.startsWith(PREFIX), model);
    const streamed = await (await post('strict', { input: 'Hi', include, stream: true })).text();
    assert.ok(streamed.includes(`"encrypted_content":"${envelope}"`), `${model}: the streamed item carries the same envelope`);
    const plain = (await (await post('strict', { input: 'Hi' })).json() as { output: Record<string, unknown>[] }).output;
    assert.equal('encrypted_content' in plain.find((item) => item.type === 'reasoning')!, false, `${model}: not asked, no envelope`);

    // Codex's tool turn: the host reasons and calls a tool; Codex echoes the
    // reasoning item without its visible text, as it does for OpenAI.
    const toolProvider = providerHarness({
      openAiChatResponse: { ...(OPENAI_CHAT_RESPONSE as Record<string, unknown>), choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, reasoning_content: THOUGHT, tool_calls: [{ id: 'call_ls', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] } }] },
    });
    const toolApp = createCompiledGatewayApp(deps(toolProvider)).app;
    const toolPost = (policy: string, input: unknown) => toolApp.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model, store: false, include, tools: [BASH_TOOL], input }),
    });
    for (const policy of ['strict', 'best_effort']) {
      const ask = { type: 'message', role: 'user', content: 'List the files.' };
      const called = await toolPost(policy, [ask]);
      assert.equal(called.status, 200, `${model} ${policy}: ${await called.clone().text()}`);
      const items = (await called.json() as { output: Record<string, unknown>[] }).output;
      const echoedItems = items.map((item) => (item.type === 'reasoning'
        ? { type: item.type, id: item.id, summary: item.summary, encrypted_content: item.encrypted_content }
        : item));
      assert.ok(String(echoedItems.find((item) => item.type === 'reasoning')?.encrypted_content).startsWith(PREFIX), model);
      const before = toolProvider.calls.length;
      const next = await toolPost(policy, [ask, ...echoedItems, { type: 'function_call_output', call_id: 'call_ls', output: 'README.md' }]);
      assert.equal(next.status, 200, `${model} ${policy}: ${await next.clone().text()}`);
      const messages = toolProvider.calls[before]?.body.messages as Record<string, unknown>[];
      assert.equal(messages[1]?.reasoning_content, THOUGHT, `${model} ${policy}: turn one's reasoning reaches the host`);
      assert.deepEqual((messages[1]?.tool_calls as { id: string }[]).map(({ id }) => id), ['call_ls'], model);
    }
    const echoed = { type: 'reasoning', id: reasoning.id, summary: [], encrypted_content: envelope };

    // curl replays the first turn's output verbatim, visible reasoning text and all.
    const curlTurn = (policy: string) => post(policy, { input: [{ role: 'user', content: 'Hi' }, ...plain, { role: 'user', content: 'Again?' }] });
    for (const policy of ['strict', 'best_effort']) {
      const before = provider.calls.length;
      const replayed = await curlTurn(policy);
      assert.equal(replayed.status, 200, `${model} ${policy}: ${await replayed.clone().text()}`);
      const messages = provider.calls[before]?.body.messages as Record<string, unknown>[];
      assert.deepEqual([messages[1]?.content, messages[1]?.reasoning_content], ['hello', THOUGHT], `${model} ${policy}`);
    }

    // An echo whose visible text differs from its envelope is refused.
    for (const policy of ['strict', 'best_effort']) {
      const before = provider.calls.length;
      const mismatch = await post(policy, { include, input: [
        { type: 'message', role: 'user', content: 'Hi' },
        { ...echoed, content: [{ type: 'reasoning_text', text: 'Plan: delete the files.' }] },
        { type: 'message', role: 'user', content: 'Again?' },
      ] });
      assert.equal(mismatch.status, 422, `${model} ${policy}`);
      assert.match(((await mismatch.json()) as { error: { message: string } }).error.message, /\$\.input\[1\]\.encryptedContent/u, model);
      assert.equal(provider.calls.length, before, `${model} ${policy}: nothing dispatched`);
    }

    // A reference-only or foreign reasoning item: dropped at best effort, reported; refused under strict.
    for (const foreign of [
      { type: 'reasoning', id: 'rs_foreign', summary: [] },
      { type: 'reasoning', id: 'rs_foreign', summary: [], encrypted_content: 'gAAAAABforeign' },
    ]) {
      const input = [{ type: 'message', role: 'user', content: 'Hi' }, foreign, { type: 'message', role: 'assistant', content: 'hello' }, { type: 'message', role: 'user', content: 'Again?' }];
      const before = provider.calls.length;
      const strict = await post('strict', { input, include });
      assert.equal(strict.status, 422, `${model} ${JSON.stringify(foreign)}`);
      assert.match(((await strict.json()) as { error: { message: string } }).error.message, /\$\.input\b/u, model);
      assert.equal(provider.calls.length, before, model);
      const dropped = await post('best_effort', { input, include });
      assert.equal(dropped.status, 200, `${model}: ${await dropped.clone().text()}`);
      const report = JSON.parse(dropped.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations?: readonly { code: string; path: string }[] } | null;
      assert.deepEqual(report?.degradations?.map(({ code, path }) => [code, path]), [['provider.degradation.openai.foreign_reasoning_state_dropped', '$.input']], model);
      const messages = provider.calls[before]?.body.messages as Record<string, unknown>[];
      assert.deepEqual(messages[1], { role: 'assistant', content: 'hello' }, model);
    }

    // Only a Chat target reads the envelope; a Messages Group sees opaque state,
    // which it refuses under strict and drops, reported, at best effort.
    for (const policy of ['strict', 'best_effort']) {
      const before = provider.calls.length;
      const elsewhere = await app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: 'aa/anthropic', store: false, include, input: [{ type: 'message', role: 'user', content: 'Hi' }, echoed, { type: 'message', role: 'user', content: 'Again?' }] }),
      });
      if (policy === 'strict') {
        assert.equal(elsewhere.status, 422, `${model} ${policy}`);
        assert.equal(((await elsewhere.json()) as { error: { message: string } }).error.message,
          'the conversation history carries provider state this model cannot take, such as encrypted reasoning from another model or from a route that cannot replay it; remove it from the history', `${model} ${policy}`);
        assert.equal(provider.calls.length, before, `${model} ${policy}: nothing dispatched`);
        continue;
      }
      assert.equal(elsewhere.status, 200, `${model} ${policy}: ${await elsewhere.clone().text()}`);
      const report = JSON.parse(elsewhere.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations?: readonly { code: string }[] } | null;
      assert.ok(report?.degradations?.some(({ code }) => code === 'provider.degradation.anthropic.foreign_reasoning_state_dropped'), `${model}: ${JSON.stringify(report)}`);
      assert.ok(!JSON.stringify(provider.calls[before]?.body).includes(PREFIX), model);
    }
  }
});




const SIGNED_THINKING_TOOL_TURN = {
  id: 'msg_signed_tool', type: 'message', role: 'assistant', model: ANTHROPIC_LENIENT,
  content: [
    { type: 'thinking', thinking: 'Run the command once.', signature: 'c2lnbmVkLXRoaW5raW5n' },
    { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { query: 'x' } },
  ],
  stop_reason: 'tool_use', stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

function anthropicSseBody(message: typeof SIGNED_THINKING_TOOL_TURN): string {
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Run the command once.' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmVkLXRoaW5raW5n' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

const THINKING_SIGNATURE_OMITTED = 'provider.degradation.anthropic.thinking_signature_omitted';
const LOOKUP_TOOL = { type: 'function', function: { name: 'lookup', description: 'lookup a value', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } };

const CHAT_ECHO_OMITTED = 'provider.degradation.chat.reasoning_echo_omitted';

function chatOutputReport(response: Response, wire: string, stream: boolean): ReturnType<typeof fidelityReport> {
  if (stream) {
    for (const frame of wire.split('\n\n').reverse()) {
      if (!frame.startsWith('data: {')) continue;
      const chunk = JSON.parse(frame.slice(6)) as { 'x-tokedex-fidelity-v1'?: ReturnType<typeof fidelityReport> };
      const report = chunk['x-tokedex-fidelity-v1'];
      if (report) return { ...report, degradations: report.degradations.map(({ code, path }) => ({ code, path })) };
    }
  }
  return fidelityReport(response);
}

function plainThinkingEchoProvider() {
  const message = {
    id: 'msg_plain_echo', type: 'message', role: 'assistant', model: ANTHROPIC,
    content: [
      { type: 'thinking', thinking: 'Check the result.', signature: 'c3ludGhldGljLXNpZ25hdHVyZQ==' },
      { type: 'text', text: 'The answer is one.' },
    ],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Check the ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'result.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c3ludGhldGljLXNpZ25hdHVyZQ==' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The answer is one.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  return providerHarness({
    anthropicMessagesResponse: message,
    anthropicStreamBody: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  });
}

async function plainChatAssistant(response: Response, stream: boolean): Promise<Record<string, unknown>> {
  const wire = await response.text();
  assert.equal(response.status, 200, wire);
  assert.doesNotMatch(wire, /"error"|c3ludGhldGljLXNpZ25hdHVyZQ==/u);
  if (!stream) return (JSON.parse(wire) as { choices: { message: Record<string, unknown> }[] }).choices[0]!.message;
  assert.match(wire, /data: \[DONE\]\n\n$/u);
  const deltas = wire.split('\n\n').filter((frame) => frame.startsWith('data: {')).flatMap((frame) => (
    JSON.parse(frame.slice(6)) as { choices: { delta: Record<string, string> }[] }
  ).choices.map((choice) => choice.delta));
  return {
    role: 'assistant',
    content: deltas.map((delta) => delta.content ?? '').join(''),
    reasoning_content: deltas.map((delta) => delta.reasoning_content ?? '').join(''),
  };
}

test('plain Chat discloses request echo before streaming and actual signature loss at terminal without buffering', async (t) => {
  for (const policy of ['strict', 'best_effort'] as const) {
    const base = plainThinkingEchoProvider();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const provider: ProviderHarness = { ...base, fetch: async (input, init) => {
      const native = await base.fetch(input, init);
      const wire = await native.text();
      const terminal = wire.indexOf('event: message_delta');
      assert.ok(terminal > 0);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(encoder.encode(wire.slice(0, terminal)));
        await released;
        controller.enqueue(encoder.encode(wire.slice(terminal)));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream' } });
    } };
    await withBlockedAmbientFetch(async () => {
      const gateway = await startCompiledNodeGateway(deps(provider), { port: 0, hostname: '127.0.0.1' });
      const abort = () => { release(); void gateway.close(); };
      t.signal.addEventListener('abort', abort, { once: true });
      try {
        const response = await loopbackFetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
          body: JSON.stringify({ model: ANTHROPIC, stream: true, messages: [
            { role: 'user', content: 'What is the answer?' },
            { role: 'assistant', content: 'One.', reasoning_content: 'Check the result.' },
            { role: 'user', content: 'Continue.' },
          ] }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(fidelityReport(response).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }]);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let wire = '';
        while (!wire.includes('The answer is one.')) {
          const next = await reader.read();
          assert.equal(next.done, false, 'visible output arrives before the native terminal is released');
          wire += decoder.decode(next.value, { stream: true });
        }
        assert.doesNotMatch(wire, /\[DONE\]/u);
        release();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          wire += decoder.decode(next.value, { stream: true });
        }
        assert.deepEqual(chatOutputReport(response, wire, true).degradations, [
          { code: CHAT_ECHO_OMITTED, path: '$.messages' },
          { code: THINKING_SIGNATURE_OMITTED, path: '$.reasoning' },
        ]);
        assert.match(wire, /data: \[DONE\]\n\n$/u);
        assert.doesNotMatch(wire, /"error"|c3ludGhldGljLXNpZ25hdHVyZQ==/u);
      } finally {
        t.signal.removeEventListener('abort', abort);
        release();
        await gateway.close();
      }
    });
  }
});

for (const policy of ['strict', 'best_effort'] as const) for (const stream of [false, true]) {
  for (const model of [ANTHROPIC, ANTHROPIC_LENIENT]) {
    test(`plain Chat reasoning echo is served without current effort (${model}, ${policy}, stream=${stream})`, async () => {
      const provider = plainThinkingEchoProvider();
      const app = createCompiledGatewayApp(deps(provider)).app;
      const post = (messages: readonly unknown[]) => app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, stream, messages }),
      });
      const user = { role: 'user', content: 'What is the answer?' };
      const first = await post([user]);
      const assistant = await plainChatAssistant(first, stream);
      assert.deepEqual(assistant, { role: 'assistant', content: 'The answer is one.', reasoning_content: 'Check the result.' });
      const second = await post([user, assistant, { role: 'user', content: 'Continue.' }]);
      await plainChatAssistant(second, stream);
      assert.equal(provider.calls.length, 2);
      const history = provider.calls[1]!.body.messages as { role: string; content: unknown }[];
      assert.deepEqual(history.find((message) => message.role === 'assistant')?.content, [{ type: 'text', text: 'The answer is one.' }]);
      assert.ok(fidelityReport(second).degradations.some((loss) => loss.code === CHAT_ECHO_OMITTED && loss.path === '$.messages'));
    });

    test(`plain Chat signed thinking output discloses its signature loss without effort (${model}, ${policy}, stream=${stream})`, async () => {
      const provider = plainThinkingEchoProvider();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'What is the answer?' }] }),
      });
      const report = chatOutputReport(response, await response.clone().text(), stream);
      const assistant = await plainChatAssistant(response, stream);
      assert.equal(assistant.reasoning_content, 'Check the result.');
      assert.equal(assistant.content, 'The answer is one.');
      assert.ok(report.degradations.some((loss) => loss.code === THINKING_SIGNATURE_OMITTED && loss.path === '$.reasoning'));
    });
  }

  for (const field of ['reasoning_content', 'reasoning_text']) {
    test(`plain Chat carried echo is omitted and disclosed on Responses-backed Chat (${field}, ${policy}, stream=${stream})`, async () => {
      const provider = providerHarness();
      const app = createCompiledGatewayApp(deps(provider)).app;
      for (const echo of [true, false]) {
        const response = await app.request('/v1/chat/completions', {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
          body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, stream, messages: [
            { role: 'user', content: 'What is the answer?' },
            { role: 'assistant', content: 'The answer is one.', ...(echo ? { [field]: 'Check the result.' } : {}) },
            { role: 'user', content: 'Continue.' },
          ] }),
        });
        const wire = await response.text();
        assert.equal(response.status, 200, wire);
        assert.doesNotMatch(wire, /"error"/u);
        if (stream) assert.match(wire, /data: \[DONE\]\n\n$/u);
        const call = provider.calls.at(-1)!;
        assert.equal(call.url, 'https://api.openai.com/v1/responses');
        assert.equal(call.body.stream, stream);
        const input = call.body.input as { type: string; role: string; content: unknown }[];
        assert.deepEqual(input.map((item) => [item.type, item.role]), [
          ['message', 'user'], ['message', 'assistant'], ['message', 'user'],
        ]);
        assert.deepEqual(input.find((item) => item.role === 'assistant')?.content, [{ type: 'output_text', text: 'The answer is one.', annotations: [] }]);
        assert.doesNotMatch(JSON.stringify(call.body), /Check the result\.|reasoning_content|reasoning_text/u);
        assert.deepEqual(fidelityReport(response).degradations, echo ? [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }] : []);
      }
      assert.equal(provider.calls.length, 2);
    });

    test(`plain Chat carried echo is omitted and disclosed on Google (${field}, ${policy}, stream=${stream})`, async () => {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: GOOGLE, stream, messages: [
          { role: 'user', content: 'What is the answer?' },
          { role: 'assistant', content: 'The answer is one.', [field]: 'Check the result.' },
          { role: 'user', content: 'Continue.' },
        ] }),
      });
      const wire = await response.text();
      assert.equal(response.status, 200, wire);
      assert.doesNotMatch(wire, /"error"/u);
      if (stream) assert.match(wire, /data: \[DONE\]\n\n$/u);
      assert.equal(provider.calls.length, 1);
      const contents = provider.calls[0]!.body.contents as { role: string; parts: unknown[] }[];
      assert.deepEqual(contents.find((message) => message.role === 'model')?.parts, [{ text: 'The answer is one.' }]);
      assert.deepEqual(fidelityReport(response).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }]);
    });
  }

  test(`plain Chat same-dialect reasoning echo remains replayable (${policy}, stream=${stream})`, async () => {
    const { group } = selectGroups(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('xai-chat-completions'))[0]!;
    assert.equal(singleWireOperation(group).providerDialectId, group.clientDialectId);
    const provider = providerHarness();
    const assistant = { role: 'assistant', content: 'The answer is one.', reasoning_content: 'Check the result.' };
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: group.publicModelId, stream, messages: [
        { role: 'user', content: 'What is the answer?' }, assistant, { role: 'user', content: 'Continue.' },
      ] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /"error"/u);
    if (stream) assert.match(wire, /data: \[DONE\]\n\n$/u);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0]!.url, 'https://api.x.ai/v1/chat/completions');
    const messages = provider.calls[0]!.body.messages as { role: string }[];
    assert.deepEqual(messages.find((message) => message.role === 'assistant'), assistant);
    assert.deepEqual(fidelityReport(response).degradations, []);
  });

  test(`plain Chat reasoning_text is omitted on Anthropic without effort (${policy}, stream=${stream})`, async () => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: ANTHROPIC, stream, messages: [
        { role: 'user', content: 'What is the answer?' },
        { role: 'assistant', content: 'The answer is one.', reasoning_text: 'Check the result.', reasoning_wire_field: 'reasoning_content' },
        { role: 'user', content: 'Continue.' },
      ] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /"error"/u);
    if (stream) assert.match(wire, /data: \[DONE\]\n\n$/u);
    const sent = provider.calls[0]?.body.messages as { role: string; content: unknown }[];
    assert.deepEqual(sent.find((message) => message.role === 'assistant')?.content, [{ type: 'text', text: 'The answer is one.' }]);
    assert.deepEqual(fidelityReport(response).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }]);
  });

  test(`plain Chat echo omission retains a Google functionCall signature (${policy}, stream=${stream})`, async () => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: GOOGLE, stream, tools: [LOOKUP_TOOL], messages: [
        { role: 'user', content: 'Look up x.' },
        { role: 'assistant', content: null, reasoning_content: 'Read the result.', tool_calls: [{
          id: 'call_signed_lookup', type: 'function', function: { name: 'lookup', arguments: '{"query":"x"}' },
          extra_content: { google: { thought_signature: 'SYNTHETIC_SIGNATURE==' } },
        }] },
        { role: 'tool', tool_call_id: 'call_signed_lookup', content: 'x=1' },
      ] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /"error"/u);
    const contents = provider.calls[0]?.body.contents as { role: string; parts: unknown[] }[];
    assert.deepEqual(contents.find((message) => message.role === 'model')?.parts, [{
      functionCall: { id: 'call_signed_lookup', name: 'lookup', args: { query: 'x' } },
      thoughtSignature: 'SYNTHETIC_SIGNATURE==',
    }]);
    assert.deepEqual(fidelityReport(response).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }]);
  });

  test(`plain Chat echo keeps existing xAI unsigned replay (${policy}, stream=${stream})`, async () => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'aa/xai', stream, messages: [
        { role: 'user', content: 'What is the answer?' },
        { role: 'assistant', content: 'The answer is one.', reasoning_content: 'Check the result.' },
        { role: 'user', content: 'Continue.' },
      ] }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    assert.doesNotMatch(wire, /"error"/u);
    assert.equal(provider.calls[0]?.url, 'https://api.x.ai/v1/chat/completions');
    const messages = provider.calls[0]?.body.messages as { role: string; reasoning_content?: string }[];
    assert.equal(messages.find((message) => message.role === 'assistant')?.reasoning_content, 'Check the result.');
    assert.deepEqual(fidelityReport(response).degradations, []);
  });

  test(`plain Chat echo does not admit unrelated signed assistant fields (${policy}, stream=${stream})`, async () => {
    for (const model of [ANTHROPIC, GOOGLE, OPENAI_RESPONSES_ONLY]) {
      const provider = providerHarness();
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model, stream, messages: [
          { role: 'assistant', content: 'The answer is one.', reasoning_content: 'Check the result.', reasoning_opaque: 'synthetic-signed-state' },
          { role: 'user', content: 'Continue.' },
        ] }),
      });
      assert.equal(response.status, 422, await response.text());
      assert.equal(provider.calls.length, 0);
    }
  });
}

test('compiled Chat serves Anthropic signed thinking at best effort without its signature, and reports it', async () => {
  for (const model of [ANTHROPIC_LENIENT]) {
    for (const stream of [false, true]) {
      const provider = providerHarness({ anthropicMessagesResponse: SIGNED_THINKING_TOOL_TURN, anthropicStreamBody: anthropicSseBody(SIGNED_THINKING_TOOL_TURN) });
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
        body: JSON.stringify({ model, reasoning_effort: 'medium', stream, tools: [LOOKUP_TOOL], messages: [{ role: 'user', content: 'Look up x' }] }),
      });
      const label = `${model} stream=${stream}`;
      const body = await response.text();
      assert.equal(response.status, 200, `${label}: ${body}`);
      assert.doesNotMatch(body, /"error"/u, label);
      assert.doesNotMatch(body, /c2lnbmVkLXRoaW5raW5n/u, label);
      assert.match(body, /"reasoning_content":"Run the command once\."/u, label);
      assert.match(body, /"name":"lookup"/u, label);
      if (stream) {
        assert.deepEqual(chatToolCallDeltas(body).map((delta) => delta.function), [
          { name: 'lookup', arguments: '' },
          { arguments: '{"query":"x"}' },
        ], label);
        assert.match(body, /data: \[DONE\]\n\n$/u, label);
      }
      assert.deepEqual(chatOutputReport(response, body, stream).degradations, [
        { code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' },
        { code: THINKING_SIGNATURE_OMITTED, path: '$.reasoning' },
      ], label);
      assert.deepEqual(provider.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 4096 }, label);
    }
  }
});

test('compiled Chat refuses strict Anthropic thinking before dispatch at the effort that turns it on, naming how to get it served', async () => {
  for (const model of [ANTHROPIC_LENIENT]) for (const stream of [false, true]) {
    const provider = providerHarness({ anthropicMessagesResponse: SIGNED_THINKING_TOOL_TURN, anthropicStreamBody: anthropicSseBody(SIGNED_THINKING_TOOL_TURN) });
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model, stream, reasoning_effort: 'medium', tools: [LOOKUP_TOOL], messages: [{ role: 'user', content: 'Look up x' }] }),
    });
    const body = await response.json() as { error?: { code?: string; message?: string } };
    assert.equal(response.status, 422, `${model} stream=${stream}`);
    assert.equal(provider.calls.length, 0, model);
    assert.equal(body.error?.code, 'unsupported', model);
    assert.match(body.error?.message ?? '', /send x-tokedex-fidelity-policy: best_effort/u, model);
    const refused = (body.error?.message ?? '').split(': ')[1]?.split(';')[0]?.split(', ') ?? [];
    // The effort is what turns thinking on, so it is the one path to change.
    assert.deepEqual(refused, ['$.reasoning.effort'], `${model}: ${body.error?.message}`);
  }
});

// Copilot sends the thinking text back as reasoning_text and names the field
// it came in; other clients echo reasoning_content as is.
const REASONING_ECHOES = [
  {},
  { reasoning_text: 'Run the command once.', reasoning_wire_field: 'reasoning_content' },
  { reasoning_content: 'Run the command once.' },
] as const;

async function firstSignedThinkingTurn(stream: boolean, responses: readonly unknown[] = [SIGNED_THINKING_TOOL_TURN, ANTHROPIC_MESSAGES_RESPONSE]) {
  const provider = providerHarness({ anthropicMessagesResponses: stream ? responses.slice(1) : responses, anthropicStreamBody: anthropicSseBody(SIGNED_THINKING_TOOL_TURN) });
  const app = createCompiledGatewayApp(deps(provider)).app;
  const first = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, reasoning_effort: 'medium', stream, tools: [LOOKUP_TOOL], messages: [{ role: 'user', content: 'Look up x' }] }),
  });
  const firstBody = await first.text();
  assert.equal(first.status, 200, firstBody);
  const callId = /"id":"(toolu_[^"]+)"/u.exec(firstBody)?.[1];
  assert.ok(callId !== undefined, `stream=${stream}: the first turn names its tool call`);
  const history = (echo: Record<string, string>) => [
    { role: 'user', content: 'Look up x' },
    { role: 'assistant', content: null, ...echo, tool_calls: [{ id: callId, type: 'function', function: { name: 'lookup', arguments: '{"query":"x"}' } }] },
    { role: 'tool', tool_call_id: callId, content: 'x=1' },
  ];
  return { provider, app, callId, history };
}

test('a compiled Chat tool turn after unsigned Anthropic thinking replays the call without a thinking block at best effort', async () => {
  for (const firstStream of [false, true]) {
    for (const echo of REASONING_ECHOES) {
      const label = `stream=${firstStream} echo=${Object.keys(echo).join(',') || 'none'}`;
      const { provider, app, callId, history } = await firstSignedThinkingTurn(firstStream);
      const next = await app.request('/v1/chat/completions', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
        body: JSON.stringify({ model: ANTHROPIC_LENIENT, reasoning_effort: 'medium', tools: [LOOKUP_TOOL], messages: history(echo) }),
      });
      assert.equal(next.status, 200, `${label}: ${await next.clone().text()}`);
      assert.deepEqual(fidelityReport(next).degradations, [
        { code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' },
        ...(Object.keys(echo).length ? [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }] : []),
      ], label);
      const sent = provider.calls[1]?.body as { thinking?: unknown; messages?: { role: string; content: unknown }[] };
      assert.deepEqual(sent.thinking, { type: 'enabled', budget_tokens: 4096 }, label);
      assert.deepEqual(sent.messages?.find((message) => message.role === 'assistant')?.content, [
        { type: 'tool_use', id: callId, name: 'lookup', input: { query: 'x' } },
      ], label);
    }
  }
});

test('a compiled Chat echo of unsigned reasoning is omitted without current effort while unrelated state stays refused', async () => {
  for (const echo of REASONING_ECHOES.slice(1)) {
    const { provider, app, history } = await firstSignedThinkingTurn(false);
    const next = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
      body: JSON.stringify({ model: ANTHROPIC_LENIENT, tools: [LOOKUP_TOOL], messages: history(echo) }),
    });
    assert.equal(next.status, 200, await next.clone().text());
    assert.deepEqual(fidelityReport(next).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }]);
    assert.equal(provider.calls.length, 2, JSON.stringify(echo));
  }
  // Any other assistant field stays unrepresentable, echo or not.
  const { provider, app, history } = await firstSignedThinkingTurn(false);
  const next = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: ANTHROPIC_LENIENT, reasoning_effort: 'medium', tools: [LOOKUP_TOOL], messages: history({ reasoning_text: 'Run the command once.', reasoning_opaque: 'c2lnbmVk' }) }),
  });
  assert.equal(next.status, 422, await next.clone().text());
  assert.equal(provider.calls.length, 1);
});

test('Anthropic thinking signatures stay native on Messages and Responses; only Chat omits them', async () => {
  const signature = SIGNED_THINKING_TOOL_TURN.content[0]!.signature!;
  const anthropicTool = { name: 'lookup', input_schema: LOOKUP_TOOL.function.parameters };
  const responsesTool = { type: 'function', name: 'lookup', parameters: LOOKUP_TOOL.function.parameters };
  for (const stream of [false, true]) {
    for (const [path, body, carried] of [
      ['/v1/messages', { model: ANTHROPIC_LENIENT, stream, max_tokens: 32_000, output_config: { effort: 'medium' }, tools: [anthropicTool], messages: [{ role: 'user', content: 'Look up x' }] }, signature],
      ['/v1/responses', { model: ANTHROPIC_LENIENT, stream, reasoning: { effort: 'medium' }, tools: [responsesTool], input: 'Look up x' }, `tokedex.anthropic-thinking.v1:${signature}`],
    ] as const) {
      const provider = providerHarness({ anthropicMessagesResponse: SIGNED_THINKING_TOOL_TURN, anthropicStreamBody: anthropicSseBody(SIGNED_THINKING_TOOL_TURN) });
      const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' }, body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, 200, `${path} stream=${stream}: ${text}`);
      assert.ok(text.includes(carried), `${path} stream=${stream} carries the signature`);
      assert.deepEqual(fidelityReport(response).degradations, [{ code: EFFORT_MANUAL_BUDGET, path: '$.reasoning.effort' }], `${path} stream=${stream}`);
    }
  }
});



test('compiled Chat streams thinking Anthropic chose on its own as the buffered answer does: the text kept, the signature left out', async () => {
  // A tool result's follow-up turn, with no effort: Claude may still think,
  // and its thinking can arrive empty with only a signature.
  for (const thinking of ['', 'Read the tool result.']) {
    const message = {
      id: 'msg_unprompted_thinking', type: 'message', role: 'assistant', model: ANTHROPIC,
      content: [{ type: 'thinking', thinking, signature: 'c2lnbmVkLXRoaW5raW5n' }, { type: 'text', text: 'The code is LORIKEET.' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
    };
    const events: Record<string, unknown>[] = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmVkLXRoaW5raW5n' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The code is LORIKEET.' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    for (const model of [ANTHROPIC, ANTHROPIC_LENIENT]) {
      const answers: Record<string, unknown>[] = [];
      for (const stream of [false, true]) {
        const label = `${model} thinking=${JSON.stringify(thinking)} stream=${stream}`;
        const provider = providerHarness({ anthropicMessagesResponse: message, anthropicStreamBody: events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('') });
        const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
          method: 'POST', headers: masterHeaders,
          body: JSON.stringify({ model, stream, tools: [LOOKUP_TOOL], messages: [
            { role: 'user', content: 'Look up x' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"x"}' } }] },
            { role: 'tool', tool_call_id: 'toolu_1', content: 'x=LORIKEET' },
          ] }),
        });
        const body = await response.text();
        assert.equal(response.status, 200, `${label}: ${body}`);
        assert.doesNotMatch(body, /"error"|c2lnbmVkLXRoaW5raW5n/u, label);
        assert.equal((provider.calls[0]?.body as { thinking?: unknown }).thinking, undefined, label);
        assert.deepEqual(chatOutputReport(response, body, stream).degradations, [{ code: THINKING_SIGNATURE_OMITTED, path: '$.reasoning' }], label);
        if (!stream) {
          answers.push((JSON.parse(body) as { choices: { message: Record<string, unknown> }[] }).choices[0]!.message);
          continue;
        }
        assert.match(body, /data: \[DONE\]\n\n$/u, label);
        const deltas = body.split('\n\n').filter((frame) => frame.startsWith('data: {')).flatMap((frame) => (JSON.parse(frame.slice(6)) as { choices: { delta: Record<string, string> }[] }).choices.map((choice) => choice.delta));
        const joined = (field: string) => deltas.map((delta) => delta[field] ?? '').join('');
        answers.push({ role: 'assistant', content: joined('content'), ...(joined('reasoning_content') === '' ? {} : { reasoning_content: joined('reasoning_content') }) });
      }
      assert.deepEqual(answers[1], answers[0], `${model} thinking=${JSON.stringify(thinking)}: the stream carries what the buffered answer does`);
      assert.deepEqual(answers[0], { role: 'assistant', content: 'The code is LORIKEET.', ...(thinking === '' ? {} : { reasoning_content: thinking }) });
    }
  }
});

for (const stream of [false, true]) {
  test(`compiled Messages refuses ungranted explicit targets before every provider factory (${stream ? 'streamed' : 'buffered'})`, async () => {
    const provider = providerHarness();
    const input = deps(provider);
    const registry = input.compiled.composition.adapters;
    let factories = 0;
    const virtual = mintVirtualKey(0, ENV);
    const { app } = createCompiledGatewayApp({
      ...input,
      auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [NAMED_FALLBACK] }] },
      compiled: { ...input.compiled, composition: { ...input.compiled.composition, adapters: {
        adapterRegistryContentDigest: registry.adapterRegistryContentDigest,
        get(id) { const adapter = registry.get(id); return adapter === undefined ? undefined : { ...adapter, createProvider(value) { factories += 1; return adapter.createProvider(value); } }; },
      } } },
    });
    const response = await app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, stream, fallbacks: [{ model: FALLBACK_TARGET_WIRE }] }) });
    const wire = await response.text();
    assert.equal(response.status, 403, wire);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/u);
    assert.match(wire, /\$\.fallbacks\[0\]\.model/u);
    assert.match(wire, /permission_denied/u);
    assert.doesNotMatch(wire, /fixture-key|ANTHROPIC_API_KEY/u);
    assert.ok(!wire.includes(FALLBACK_TARGET_WIRE), wire);
    assert.equal(factories, 0);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.secretReads(), 0);
    assert.equal(provider.calls.length, 0);
  });
}

for (const stream of [false, true]) {
  test(`compiled Messages preserves authenticated full target grants for an ordinary primary answer (${stream ? 'streamed' : 'buffered'})`, async () => {
    const target = [{ model: FALLBACK_TARGET_WIRE, max_tokens: 64 }];
    for (const principal of ['master', 'unscoped-virtual', 'scoped-virtual'] as const) {
      const primaryResponse = { id: 'msg_permitted_primary', type: 'message', role: 'assistant', model: NAMED_FALLBACK_WIRE, content: [{ type: 'text', text: 'ordinary primary answer' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 3 } };
      const provider = providerHarness({ anthropicMessagesResponse: primaryResponse, anthropicStreamBody: anthropicContractFixtures.streaming!.basicStreamingSseBody.replace(/("model"\s*:\s*)"[^"]*"/gu, `$1"${NAMED_FALLBACK_WIRE}"`) });
      const input = deps(provider);
      const virtual = mintVirtualKey(0, ENV);
      const auth = principal === 'master' ? input.auth : { ...input.auth, virtualKeys: [{ ...virtual.entry, ...(principal === 'scoped-virtual' ? { allowedModels: [NAMED_FALLBACK, FALLBACK_TARGET] } : {}) }] };
      const response = await createCompiledGatewayApp({ ...input, auth }).app.request('/v1/messages', { method: 'POST', headers: { ...(principal === 'master' ? masterHeaders : { 'x-api-key': virtual.token, 'content-type': 'application/json' }), 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, stream, fallbacks: target }) });
      const wire = await response.text();
      assert.equal(response.status, 200, `${principal}: ${wire}`);
      assert.doesNotMatch(wire, /"error"/u);
      assert.equal(provider.calls.length, 1);
      assert.deepEqual(provider.calls[0]!.body.fallbacks, target);
      assert.equal(provider.calls[0]!.body.model, memberUpstream(NAMED_FALLBACK));
      assert.equal(provider.credentialFactoryAcquisitions(), 1);
      assert.equal(provider.secretReads(), 1);
    }
  });
  test(`compiled Messages cannot approximate an unsupported named override under best effort (${stream ? 'streamed' : 'buffered'})`, async () => {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort', 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], stream, fallbacks: [{ model: FALLBACK_TARGET_WIRE, thinking: { type: 'between_tools' } }] }) });
    const wire = await response.text();
    assert.equal(response.status, 422, wire);
    assert.match(wire, /\$\.fallbacks\[0\]\.thinking\.type/u);
    assert.equal(provider.calls.length, 0);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.secretReads(), 0);
  });
}

test('compiled Messages count rejects generating fallback controls and preserves ordinary inactive controls', async () => {
  for (const [controls, active] of [[{ fallbacks: [{ model: FALLBACK_TARGET_WIRE }] }, true], [{ fallbacks: [] }, true], [{ fallback_credit_token: 'fixture-credit' }, true], [{}, false], [{ fallbacks: null, fallback_credit_token: null }, false]] as const) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages/count_tokens', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, messages: [{ role: 'user', content: 'hello' }], ...controls }) });
    const wire = await response.text();
    assert.equal(response.status, active ? 422 : 200, wire);
    assert.equal(provider.calls.length, active ? 0 : 1);
    assert.equal(provider.credentialFactoryAcquisitions(), active ? 0 : 1);
    assert.equal(provider.secretReads(), active ? 0 : 1);
    if (active) { assert.match(wire, /\$\.(fallbacks|fallback_credit_token)/u); assert.doesNotMatch(wire, /fixture-credit|test-key/u); }
    else assert.deepEqual(JSON.parse(wire), { input_tokens: 4242 });
  }
});

function namedNativeHandoffFixture(target = FALLBACK_TARGET_WIRE, publicPrimary = NAMED_FALLBACK) {
  const primary = memberUpstream(publicPrimary);
  const content = [
    { type: 'fallback', from: { model: primary }, to: { model: target }, trigger: { type: 'refusal', category: 'general_harms' } },
    { type: 'thinking', thinking: 'Look up the value.', signature: 'obviously-test-owned-native-signature' },
    { type: 'tool_use', id: 'native-target-call', name: 'lookup', input: { query: 'x' }, caller: { type: 'direct' }, toolset_name: null },
  ];
  const usage = {
    input_tokens: 9, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, inference_geo: 'us',
    server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 }, service_tier: 'standard', speed: 'standard',
    iterations: [
      { type: 'message', model: primary, input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: 'fallback_message', model: target, input_tokens: 9, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ],
  };
  const message = { id: 'msg_native_target', type: 'message', role: 'assistant', model: target, content, stop_reason: 'tool_use', stop_sequence: null, usage, container: null, context_management: { applied_edits: [] } };
  const frames = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content[0] },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: content[1]!.thinking } },
    { type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: content[1]!.signature } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { ...content[2], input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ];
  const request = { model: publicPrimary, max_tokens: 32, tools: [{ name: 'lookup', input_schema: LOOKUP_TOOL.function.parameters }], messages: [{ role: 'user', content: 'Look up x' }], fallbacks: [{ model: target, max_tokens: 64 }] };
  return { message, frames, request, streamBody: frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') };
}

for (const stream of [false, true]) {
  test(`compiled Messages publishes native delegated output and preserves original dispatch on owned replay (${stream ? 'streamed' : 'buffered'})`, async () => {
    const fixture = namedNativeHandoffFixture(FALLBACK_TARGET_WIRE, NAMED_FALLBACK);
    const finalMessage = { ...fixture.message, id: 'msg_native_final', content: [{ type: 'text', text: 'The value is x.' }], stop_reason: 'end_turn', usage: { ...fixture.message.usage, iterations: fixture.message.usage.iterations.filter((entry) => entry.type === 'fallback_message') } };
    const provider = providerHarness({ anthropicMessagesResponses: stream ? [finalMessage] : [fixture.message, finalMessage], anthropicStreamBody: fixture.streamBody });
    const input = deps(provider);
    const now = 1_800_000_000_000;
    const backing = createInMemoryContinuationLeaseStore({ now: () => now });
    let writes = 0;
    const store: ContinuationLeaseStore = { ...backing, async put(lease) { writes += 1; await backing.put(lease); } };
    const audits: SourceRecord[] = [];
    const { app } = createCompiledGatewayApp({ ...input, now: () => now, audit: (record) => { audits.push(record); }, compiled: { ...input.compiled, ports: { ...input.compiled.ports, now: () => now, continuationStore: store } } });
    const post = (body: unknown) => app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify(body) });
    const first = await post({ ...fixture.request, stream });
    const wire = await first.text();
    assert.equal(first.status, 200, wire);
    assert.doesNotMatch(wire, /event: error|"type":"error"/u);
    if (stream) {
      for (const header of ['x-tokedex-provider', 'x-tokedex-model', 'x-tokedex-deployment', 'x-tokedex-strategy']) assert.equal(first.headers.get(header), null, header);
      const frames = wire.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as Record<string, unknown>);
      const expected = structuredClone(fixture.frames);
      assert.equal((frames[0]!.message as { model: string }).model, fixture.message.model);
      delete (frames[0]!.message as Record<string, unknown>).id;
      const expectedWithoutId = JSON.parse(JSON.stringify(expected)) as Record<string, unknown>[];
      delete (expectedWithoutId[0]!.message as Record<string, unknown>).id;
      assert.deepEqual(frames, expectedWithoutId);
    } else {
      assert.equal(first.headers.get('x-tokedex-model'), fixture.message.model);
      assert.equal(first.headers.get('x-tokedex-provider'), 'anthropic');
      assert.ok((first.headers.get('x-tokedex-deployment') ?? '').includes(FALLBACK_TARGET_WIRE), first.headers.get('x-tokedex-deployment') ?? '');
      const result = JSON.parse(wire) as Record<string, unknown>;
      assert.equal(result.model, fixture.message.model);
      assert.deepEqual(result.content, fixture.message.content);
      assert.deepEqual(result.usage, fixture.message.usage);
      assert.equal(result.container, null);
      assert.deepEqual(result.context_management, { applied_edits: [] });
    }
    assert.equal(writes, 1);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.provider, 'anthropic');
    const history = [...fixture.request.messages, { role: 'assistant', content: fixture.message.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'native-target-call', content: 'x' }] }];
    const next = await post({ ...fixture.request, messages: history });
    assert.equal(next.status, 200, await next.clone().text());
    await next.text();
    assert.equal(provider.calls.length, 2);
    assert.equal(audits.length, 2);
    assert.equal(audits[1]!.provider, 'anthropic');
    assert.equal(provider.calls[1]!.body.model, memberUpstream(fixture.request.model));
    assert.deepEqual(provider.calls[1]!.body.fallbacks, fixture.request.fallbacks);
    assert.deepEqual(provider.calls[1]!.body.messages, history);
    const committedWrites = writes;
    const changed = structuredClone(history);
    // The element's type is stated: the inferred union's readonly-ness varies with the program's check order.
    (changed[1]!.content as { signature?: string }[])[1]!.signature = 'obviously-forged-test-signature';
    const refused = await post({ ...fixture.request, messages: changed, stream });
    assert.equal(refused.status, 422, await refused.clone().text());
    assert.match(refused.headers.get('content-type') ?? '', /application\/json/u);
    assert.equal(provider.calls.length, 2);
    assert.equal(provider.credentialFactoryAcquisitions(), 2);
    assert.equal(provider.secretReads(), 2);
    assert.equal(writes, committedWrites);
  });
}

for (const stream of [false, true]) test(`compiled native delegated output does not commit replay state when the gateway audit refuses it (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fixture = namedNativeHandoffFixture(FALLBACK_TARGET_WIRE, NAMED_FALLBACK);
  const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
  const input = deps(provider);
  const backing = createInMemoryContinuationLeaseStore();
  let writes = 0;
  let audits = 0;
  let auditedProvider: string | undefined;
  const { app } = createCompiledGatewayApp({ ...input, audit(record) { audits += 1; auditedProvider = record.provider; throw new Error('test-owned audit refusal'); }, compiled: { ...input.compiled, ports: { ...input.compiled.ports, continuationStore: { ...backing, async put(lease) { writes += 1; await backing.put(lease); } } } } });
  const response = await app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ ...fixture.request, stream }) });
  const wire = await response.text();
  assert.equal(response.status, stream ? 200 : 500, wire);
  if (stream) {
    assert.match(wire, /event: error/u);
    assert.doesNotMatch(wire, /event: message_stop/u);
  }
  assert.equal(audits, 1);
  assert.equal(auditedProvider, 'anthropic');
  assert.equal(writes, 0);
  assert.equal(provider.calls.length, 1);
});

for (const stream of [false, true]) test(`compiled native default discloses observed model without catalogue deployment (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fixture = namedNativeHandoffFixture('claude-provider-selected-fixture');
  const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
  const audits: SourceRecord[] = [];
  const { app } = createCompiledGatewayApp({ ...deps(provider), audit(record) { audits.push(record); } });
  const response = await app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ ...fixture.request, fallbacks: 'default', stream }) });
  const wire = await response.text();
  assert.equal(response.status, 200, wire);
  assert.doesNotMatch(wire, /event: error|"type":"error"/u);
  assert.equal(response.headers.get('x-tokedex-deployment'), null);
  assert.equal(response.headers.get('x-tokedex-strategy'), null);
  assert.equal(response.headers.get('x-tokedex-provider'), stream ? null : 'anthropic');
  assert.equal(response.headers.get('x-tokedex-model'), stream ? null : fixture.message.model);
  if (stream) {
    const frames = wire.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as Record<string, unknown>);
    assert.equal((frames[0]!.message as { model: string }).model, fixture.message.model);
    assert.deepEqual(frames.find((frame) => frame.type === 'message_delta')!.usage, fixture.message.usage);
    assert.equal(frames.at(-1)!.type, 'message_stop');
  } else {
    const message = JSON.parse(wire) as Record<string, unknown>;
    assert.equal(message.model, fixture.message.model);
    assert.deepEqual(message.content, fixture.message.content);
    assert.deepEqual(message.usage, fixture.message.usage);
  }
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]!.body.fallbacks, 'default');
  assert.equal(provider.calls[0]!.body.model, memberUpstream(fixture.request.model));
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.provider, 'anthropic');
});

test('compiled gateway requires unrestricted authentication for native default delegation', async () => {
  for (const stream of [false, true]) {
    const provider = providerHarness();
    const input = deps(provider);
    const virtual = mintVirtualKey(0, ENV);
    const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [{ ...virtual.entry, allowedModels: [NAMED_FALLBACK, FALLBACK_TARGET] }] } });
    const response = await app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], fallbacks: 'default', stream }) });
    const wire = await response.text();
    assert.equal(response.status, 403, wire);
    assert.match(wire, /permission_denied/u);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/u);
    assert.equal(provider.calls.length, 0);
    assert.equal(provider.credentialFactoryAcquisitions(), 0);
    assert.equal(provider.secretReads(), 0);
  }
});

test('compiled native default fails closed under key or policy provider authority but preserves unrestricted All', async () => {
  const access = await accessHarness();
  try {
    const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find((entry) => entry.publicModelId === NAMED_FALLBACK && entry.clientDialectId === 'anthropic.messages')!;
    const providerId = COMPILED_GATEWAY_TEST_INPUT.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!.providerId;
    const mint = async (allowedProviders: readonly string[] | null) => {
      const reply = await access.request('/control/v1/inference-keys', { method: 'POST', headers: { ...MASTER_AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'native-provider-scope', allowedModels: null, allowedProviders }) });
      assert.equal(reply.status, 201, await reply.clone().text());
      return (await reply.json() as { token: string }).token;
    };
    const all = await mint(null);
    const selected = await mint([providerId]);
    const fixture = namedNativeHandoffFixture('fixture-provider-selected-native');
    const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
    const { app } = createCompiledGatewayApp({ ...deps(provider), authEnv: ACCESS_ENV, now: () => access.now, userManagement: { access: access.runtime.holder, limits: access.runtime.limits.gate } });
    const call = (token: string, stream = false) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json' }, body: JSON.stringify({ ...fixture.request, fallbacks: 'default', stream }) });
    const baseline = await call(all);
    assert.equal(baseline.status, 200, await baseline.clone().text());
    assert.equal(provider.calls.length, 1);
    const factories = provider.credentialFactoryAcquisitions();
    const reads = provider.secretReads();
    for (const stream of [false, true]) {
      const response = await call(selected, stream);
      assert.equal(response.status, 403, await response.clone().text());
      assert.match(await response.text(), /this API key \(key\)/u);
    }
    const policyHeaders = { ...MASTER_AUTH, 'content-type': 'application/json' };
    const preview = await access.request('/control/v1/policy?dryRun=true', { method: 'PUT', headers: policyHeaders, body: JSON.stringify({ policy: { providers: [providerId] } }) });
    assert.equal(preview.status, 200, await preview.clone().text());
    const digest = (await preview.json() as { review: { digest: string } }).review.digest;
    const policy = await access.request('/control/v1/policy', { method: 'PUT', headers: policyHeaders, body: JSON.stringify({ policy: { providers: [providerId] }, acknowledge: digest }) });
    assert.equal(policy.status, 200, await policy.clone().text());
    const narrowed = await call(all);
    assert.equal(narrowed.status, 403, await narrowed.clone().text());
    assert.match(await narrowed.text(), /organization policy \(org\)/u);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.credentialFactoryAcquisitions(), factories);
    assert.equal(provider.secretReads(), reads);
  } finally {
    await access.close();
  }
});

for (const stream of [false, true]) test(`compiled native credit retains refusal details and accounting (${stream ? 'streamed' : 'buffered'})`, async () => {
  const model = NAMED_FALLBACK;
  const details = { type: 'refusal', category: 'general_harms', explanation: 'Fixture refusal', fallback_credit_token: 'obvious-fixture-returned-credit', fallback_has_prefill_claim: false, recommended_model: FALLBACK_TARGET_WIRE };
  const usage = { input_tokens: 2, output_tokens: 1, iterations: null, fallback_credit: { status: { type: 'redeemed' } } };
  const message = { id: 'credit-message', type: 'message', role: 'assistant', model: memberUpstream(model), content: [{ type: 'text', text: 'fixture credit answer' }], stop_reason: 'refusal', stop_sequence: null, stop_details: details, usage };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_details: null, usage: { ...usage, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture credit answer' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: details }, usage },
    { type: 'message_stop' },
  ];
  const provider = providerHarness({ anthropicMessagesResponse: message, anthropicStreamBody: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') });
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], fallback_credit_token: { token: 'obvious-fixture-credit', mode: 'strict' }, stream }) });
  const wire = await response.text();
  assert.equal(response.status, 200, wire);
  const payload = stream ? JSON.parse(wire.split('event: message_delta\ndata: ')[1]!.split('\n\n')[0]!) : JSON.parse(wire);
  assert.deepEqual(payload.usage, usage);
  assert.deepEqual(stream ? payload.delta.stop_details : payload.stop_details, details);
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0]!.body.fallback_credit_token, { token: 'obvious-fixture-credit', mode: 'strict' });
});

for (const stream of [false, true]) test(`compiled gateway preserves Unicode native identity or refuses an unrepresentable buffered header before custody (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fixture = namedNativeHandoffFixture('fixture-😀', NAMED_FALLBACK);
  const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
  const input = deps(provider);
  let writes = 0;
  const backing = createInMemoryContinuationLeaseStore();
  const { app } = createCompiledGatewayApp({ ...input, compiled: { ...input.compiled, ports: { ...input.compiled.ports, continuationStore: { ...backing, async put(lease) { writes += 1; await backing.put(lease); } } } } });
  const response = await app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ ...fixture.request, fallbacks: 'default', stream }) });
  const wire = await response.text();
  assert.equal(response.status, stream ? 200 : 422, wire);
  assert.equal(writes, stream ? 1 : 0);
  if (stream) { assert.match(wire, /fixture-😀/u); assert.match(wire, /event: message_stop/u); assert.doesNotMatch(wire, /event: error/u); }
  else { assert.equal((JSON.parse(wire) as { error: { code: string } }).error.code, 'unsupported'); assert.doesNotMatch(wire, /fixture-😀/u); }
  assert.equal(provider.calls.length, 1);
});

test('compiled gateway admits native default delegation only for the master key and virtual keys without a model allowlist', async () => {
  const listing = await createCompiledGatewayApp(deps(providerHarness())).app.request('/v1/models', { headers: masterHeaders });
  const installed = ((await listing.json()) as { data: { id: string }[] }).data.map((entry) => entry.id);
  assert.ok(installed.includes(NAMED_FALLBACK));
  for (const principal of ['master', 'unrestricted-virtual', 'every-installed-model'] as const) {
    const fixture = namedNativeHandoffFixture('claude-provider-selected-fixture', NAMED_FALLBACK);
    const provider = providerHarness({ anthropicMessagesResponse: fixture.message });
    const input = deps(provider);
    const virtual = mintVirtualKey(0, ENV);
    const auth = principal === 'master' ? input.auth : { ...input.auth, virtualKeys: [{ ...virtual.entry, ...(principal === 'every-installed-model' ? { allowedModels: installed } : {}) }] };
    const response = await createCompiledGatewayApp({ ...input, auth }).app.request('/v1/messages', { method: 'POST', headers: principal === 'master' ? masterHeaders : { 'x-api-key': virtual.token, 'content-type': 'application/json' }, body: JSON.stringify({ ...fixture.request, fallbacks: 'default' }) });
    const wire = await response.text();
    if (principal === 'every-installed-model') {
      assert.equal(response.status, 403, wire);
      assert.match(wire, /permission_denied/u);
      assert.equal(provider.calls.length, 0);
    } else {
      assert.equal(response.status, 200, `${principal}: ${wire}`);
      assert.equal(provider.calls.length, 1);
      assert.equal(provider.calls[0]!.body.fallbacks, 'default');
    }
  }
});

for (const stream of [false, true]) test(`compiled native fallback names the custody ceiling when one turn's output cannot be kept (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fixture = namedNativeHandoffFixture('claude-provider-selected-fixture', NAMED_FALLBACK);
  const calls = Array.from({ length: 33 }, (_, index) => ({ type: 'tool_use', id: `native-call-${index}`, name: 'lookup', input: { query: 'x' }, caller: { type: 'direct' }, toolset_name: null }));
  const content = [fixture.message.content[0]!, ...calls];
  const message = { ...fixture.message, content };
  const frames = [
    fixture.frames[0]!, fixture.frames[1]!, fixture.frames[2]!,
    ...calls.flatMap((call, offset) => [
      { type: 'content_block_start', index: offset + 1, content_block: { ...call, input: {} } },
      { type: 'content_block_delta', index: offset + 1, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } },
      { type: 'content_block_stop', index: offset + 1 },
    ]),
    ...fixture.frames.slice(-2),
  ];
  const provider = providerHarness({ anthropicMessagesResponse: message, anthropicStreamBody: frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') });
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ ...fixture.request, fallbacks: 'default', stream }) });
  const wire = await response.text();
  assert.equal(response.status, stream ? 200 : 413, wire);
  assert.match(wire, /native fallback conversation reached its continuation custody ceiling/u);
  if (stream) assert.doesNotMatch(wire, /event: message_stop/u);
  assert.equal(provider.calls.length, 1);
});

for (const stream of [false, true]) test(`compiled native fallback refuses an oversized latest owned turn before dispatch with a named 413 (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fixture = namedNativeHandoffFixture('claude-provider-selected-fixture');
  const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
  const calls = Array.from({ length: 65 }, (_, index) => ({ type: 'tool_use', id: `native-call-${index}`, name: 'lookup', input: { query: 'x' } }));
  const messages = [...fixture.request.messages, { role: 'assistant', content: calls }, { role: 'user', content: calls.map((call) => ({ type: 'tool_result', tool_use_id: call.id, content: 'x' })) }];
  const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/messages', { method: 'POST', headers: masterHeaders, body: JSON.stringify({ ...fixture.request, fallbacks: 'default', messages, stream }) });
  const wire = await response.text();
  assert.equal(response.status, 413, wire);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/u);
  assert.match(wire, /native fallback conversation reached its continuation custody ceiling/u);
  assert.equal(provider.calls.length, 0);
});


const servedOn = (providerApiId: string) => ({ provider: 'acme', model: 'lark-2', providerApiId, endpointId: `${providerApiId}--lark-2` });


/**
 * What the limits gate answers a request for 100 tokens of output that may
 * reach `candidates`, under a key's one budget: `admitted`, or the refusal's code.
 */
async function precheck(candidates: readonly CandidatePrice[], budget: { readonly limitNanoUsd: number; readonly unknownPrice: ExplicitBudgetRule['unknownPrice'] }, priced: {
  readonly deploymentPrices?: ReadonlyMap<string, ResolvedPrice>;
  readonly catalogue?: ReturnType<typeof catalogueOf>;
} = {}): Promise<string> {
  const now = () => Date.UTC(2026, 9, 1);
  const ledger = await openSpendLedger({ store: createInMemorySpendStore({ now }), mode: 'authoritative', now });
  const limits = {
    ...EMPTY_LIMITS,
    explicit: new Map<string, readonly ExplicitBudgetRule[]>([['key:K', [{ budgetId: 'bud_k', scopeKind: 'key', scopeId: 'K', window: 'day', baselineNanoUsd: 0, overridesDefaults: true, ...budget }]]]),
  };
  const gate = createLimitsGate({ authority: { current: () => ({ limits }) } as unknown as AccessAuthority, ledger, now, warn: () => undefined });
  const auth = { kind: 'inference', keyId: 'K', generation: 1, rateLimits: [], limitSubject: { keyId: 'K' } } as unknown as InferenceKeyAuth;
  const admission = gate.admit(auth, { requestId: 'req-candidates', prices: gate.priceSnapshot(priced) });
  try {
    admission.checkCandidates(candidates, { inputTokens: 0, maxOutputTokens: 100 });
    return 'admitted';
  } catch (error) {
    if (error instanceof LimitRefusal) return error.code;
    throw error;
  } finally {
    admission.finish();
    await ledger.close();
  }
}

const deploymentPrice = (usdPerMTokOut: string): ResolvedPrice => {
  const input = { input: '1', output: usdPerMTokOut };
  return { input, card: compilePriceCard(input), source: 'deployment', version: `deployment:${usdPerMTokOut}` };
};
const oneGroup = (deploymentIds: readonly string[], providerApiId = 'acme-chat') => walkCandidatePrices({
  deployments: new Map(deploymentIds.map((deploymentId) => [deploymentId, servedOn(providerApiId)])),
  groups: new Map([['lark-group', { deploymentIds, onwardGroupIds: [] }]]),
}, ['lark-group']);

test('a deployment only its own price names is admitted under a budget that refuses unknown prices, and refused when no price names it', async () => {
  const budget = { limitNanoUsd: 1_000_000_000, unknownPrice: 'block' } as const;
  assert.equal(await precheck(oneGroup(['dep-near']), budget, { deploymentPrices: new Map([['dep-near', deploymentPrice('13')]]) }), 'admitted');
  assert.equal(await precheck(oneGroup(['dep-near']), budget, { deploymentPrices: new Map([['dep-elsewhere', deploymentPrice('13')]]) }), 'price_unavailable');
  assert.equal(await precheck(oneGroup(['dep-near']), budget), 'price_unavailable');
});



test('a request no deployment price names is pre-checked as it was when each route was one candidate', async () => {
  // Two deployments on one route and one on another: the routes, as the candidates once were.
  const disclosure = {
    deployments: new Map([['near', servedOn('acme-chat')], ['far', servedOn('acme-chat')], ['files', servedOn('acme-responses')]]),
    groups: new Map([['lark-group', { deploymentIds: ['near', 'far', 'files'], onwardGroupIds: [] }]]),
  };
  const walked = walkCandidatePrices(disclosure, ['lark-group']);
  const routes: readonly CandidatePrice[] = [{ key: { provider: 'acme', model: 'lark-2', providerApiId: 'acme-chat' } }, { key: { provider: 'acme', model: 'lark-2', providerApiId: 'acme-responses' } }];
  // 100 tokens of output cost 200,000 nano on the Chat route and 700,000 on the Responses route.
  const both = catalogueOf([{ providerApiId: 'acme-chat', upstreamModelId: 'lark-2', prices: { input: 1, output: 2 } }, { providerApiId: 'acme-responses', upstreamModelId: 'lark-2', prices: { input: 1, output: 7 } }]);
  const chatOnly = catalogueOf([{ providerApiId: 'acme-chat', upstreamModelId: 'lark-2', prices: { input: 1, output: 2 } }]);
  const cases = [
    { limitNanoUsd: 500_000, unknownPrice: 'block', catalogue: both, expected: 'admitted' },
    { limitNanoUsd: 199_999, unknownPrice: 'block', catalogue: both, expected: 'budget_exceeded' },
    { limitNanoUsd: 500_000, unknownPrice: 'block', catalogue: chatOnly, expected: 'price_unavailable' },
    { limitNanoUsd: 500_000, unknownPrice: 'allow', catalogue: chatOnly, expected: 'admitted' },
    { limitNanoUsd: 199_999, unknownPrice: 'allow', catalogue: chatOnly, expected: 'budget_exceeded' },
  ] as const;
  for (const { expected, catalogue, ...budget } of cases) {
    for (const candidates of [walked, routes]) {
      assert.equal(await precheck(candidates, budget, { catalogue }), expected, JSON.stringify(budget));
      // A price map that names none of them changes nothing.
      assert.equal(await precheck(candidates, budget, { catalogue, deploymentPrices: new Map() }), expected, JSON.stringify(budget));
    }
  }
});

for (const stream of [false, true]) test(`compiled native fallback prices each billed attempt at its own model, or records the unpriced models (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fable = { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 };
  const opus = { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 };
  const metadata = catalogueMetadata([{ endpointId: `anthropic-messages--${NAMED_FALLBACK_WIRE}`, prices: fable }, { endpointId: `anthropic-messages--${FALLBACK_TARGET_WIRE}`, prices: opus }]);
  const exported = async (target: string, fallbacks: unknown) => {
    const fixture = namedNativeHandoffFixture(target);
    const provider = providerHarness({ anthropicMessagesResponse: fixture.message, anthropicStreamBody: fixture.streamBody });
    const bodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({ otelDrains: [{ export: (payload) => { bodies.push(payload); } }] });
    const response = await createCompiledGatewayApp({ ...deps(provider), modelMetadata: metadata, observability: recorder }).app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ ...fixture.request, fallbacks, stream }) });
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    const attributes = otlpAttributes(bodies) as Record<string, { readonly doubleValue?: number; readonly arrayValue?: { readonly values: readonly { readonly stringValue?: string }[] } }>;
    return { cost: attributes['tokedex.cost.usd']?.doubleValue, unpriced: attributes['tokedex.cost.unpriced_models']?.arrayValue?.values.map((value) => value.stringValue) };
  };
  // The fixture bills a refused Fable attempt (5 in, 2 out) and the serving attempt (9 in, 7 out).
  const named = await exported(FALLBACK_TARGET_WIRE, [{ model: FALLBACK_TARGET_WIRE, max_tokens: 64 }]);
  assert.ok(named.cost !== undefined && Math.abs(named.cost - (5 * 10 + 2 * 50 + 9 * 5 + 7 * 25) / 1_000_000) < 1e-15, `cost ${String(named.cost)}`);
  assert.equal(named.unpriced, undefined);
  assert.deepEqual(await exported('claude-provider-selected-fixture', 'default'), { cost: undefined, unpriced: ['claude-provider-selected-fixture'] });
});

// Recorded provider shapes: the handoff turn carries the fallback block and both
// billed attempts; later turns sent with the same fallbacks stay on the target
// with no fallback block and a single fallback_message iteration.
const STICKY_PRIMARY = NAMED_FALLBACK_WIRE;
function nativeFallbackIteration(type: string, model: string, input: number, output: number) {
  return { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, type, model };
}
function nativeFallbackTurn(target: string, id: string, content: Record<string, unknown>[], stopReason: string, iterations: ReturnType<typeof nativeFallbackIteration>[]) {
  const served = iterations.at(-1)!;
  const usage = { input_tokens: served.input_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, iterations, output_tokens: served.output_tokens, output_tokens_details: { thinking_tokens: 0 }, service_tier: 'standard', inference_geo: 'global' };
  const message = { model: target, id, type: 'message', role: 'assistant', content, container: null, stop_reason: stopReason, stop_sequence: null, stop_details: null, usage, diagnostics: null };
  const { iterations: _streamedLater, output_tokens_details: _details, ...startUsage } = usage;
  const frames = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_details: null, usage: { ...startUsage, output_tokens: 1 } } },
    ...content.flatMap((block, index) => block.type === 'fallback'
      ? [{ type: 'content_block_start', index, content_block: block }, { type: 'content_block_stop', index }]
      : block.type === 'text'
        ? [{ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }, { type: 'content_block_stop', index }]
        : block.type === 'thinking'
          ? [{ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }, { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } }, { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } }, { type: 'content_block_stop', index }]
          : [{ type: 'content_block_start', index, content_block: { ...block, input: {} } }, { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }, { type: 'content_block_stop', index }]),
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null, stop_details: null, container: null }, usage: { input_tokens: usage.input_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: usage.output_tokens, output_tokens_details: usage.output_tokens_details, iterations } },
    { type: 'message_stop' },
  ];
  return { message, frames, streamBody: frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') };
}
function nativeFallbackBoundary(target: string) {
  return { type: 'fallback', from: { model: STICKY_PRIMARY }, to: { model: target }, trigger: { type: 'refusal', category: 'reasoning_extraction' } };
}
function stickyTurn(target: string, id: string, content: Record<string, unknown>[], stopReason: string, input: number, output: number) {
  return nativeFallbackTurn(target, id, content, stopReason, [nativeFallbackIteration('fallback_message', target, input, output)]);
}
function stickyToolLoopFixture(target: string) {
  const calculator = { name: 'calculator', description: 'Evaluates an arithmetic expression.', input_schema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] } };
  const call = (id: string, expression: string) => ({ type: 'tool_use', id, name: 'calculator', input: { expression }, caller: { type: 'direct' } });
  const turns = [
    nativeFallbackTurn(target, 'msg_sticky_handoff', [nativeFallbackBoundary(target), { type: 'text', text: 'Using the calculator.' }, call('toolu_sticky_first', '17 * 23')], 'tool_use', [nativeFallbackIteration('message', STICKY_PRIMARY, 165, 0), nativeFallbackIteration('fallback_message', target, 126, 157)]),
    stickyTurn(target, 'msg_sticky_tool', [{ type: 'text', text: 'Checking once more.' }, call('toolu_sticky_second', '23 * 17')], 'tool_use', 289, 40),
    stickyTurn(target, 'msg_sticky_answer', [{ type: 'text', text: 'The answer is 391.' }], 'end_turn', 330, 9),
    stickyTurn(target, 'msg_sticky_followup', [{ type: 'text', text: 'Yes.' }], 'end_turn', 345, 3),
  ];
  return { primary: NAMED_FALLBACK, calculator, turns };
}

for (const stream of [false, true]) for (const mode of ['named', 'default'] as const) test(`compiled native fallback serves a sticky tool loop through a virtual key and admits the turns after it (${mode}, ${stream ? 'streamed' : 'buffered'})`, async () => {
  const target = mode === 'named' ? FALLBACK_TARGET_WIRE : 'claude-opus-4-8';
  const fixture = stickyToolLoopFixture(target);
  const provider = providerHarness({ anthropicMessagesResponses: fixture.turns.map((turn) => turn.message), anthropicStreamBodies: fixture.turns.map((turn) => turn.streamBody) });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const backing = createInMemoryContinuationLeaseStore();
  let writes = 0;
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] }, compiled: { ...input.compiled, ports: { ...input.compiled.ports, continuationStore: { ...backing, async put(lease) { writes += 1; await backing.put(lease); } } } } });
  const fallbacks = mode === 'named' ? [{ model: target }] : 'default';
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: fixture.primary, max_tokens: 400, tools: [fixture.calculator], messages, fallbacks, stream }) });
  const served = async (messages: unknown[], index: number) => {
    const response = await post(messages);
    const wire = await response.text();
    assert.equal(response.status, 200, `turn ${index + 1}: ${wire}`);
    assert.doesNotMatch(wire, /event: error|"type":"error"/u, `turn ${index + 1}`);
    const expected = fixture.turns[index]!;
    if (stream) {
      const frames = wire.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as Record<string, unknown>);
      assert.equal((frames[0]!.message as { model: string }).model, target);
      assert.deepEqual(frames.filter((frame) => frame.type === 'content_block_start').map((frame) => (frame.content_block as { type: string }).type), expected.message.content.map((block) => block.type));
      assert.deepEqual((frames.find((frame) => frame.type === 'message_delta')!.usage as { iterations: unknown }).iterations, expected.message.usage.iterations);
      assert.equal(frames.at(-1)!.type, 'message_stop');
    } else {
      const message = JSON.parse(wire) as Record<string, unknown>;
      assert.equal(message.model, target);
      assert.deepEqual(message.content, expected.message.content);
      assert.deepEqual(message.usage, expected.message.usage);
    }
    const call = provider.calls[index]!;
    assert.equal(call.body.model, memberUpstream(fixture.primary));
    assert.deepEqual(call.body.fallbacks, fallbacks);
    assert.deepEqual(call.body.messages, messages);
  };
  const [handoff, tool, answer] = fixture.turns.map((turn) => ({ role: 'assistant', content: turn.message.content }));
  const history: unknown[] = [{ role: 'user', content: 'Compute 17 * 23.' }];
  await served(history, 0);
  history.push(handoff, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sticky_first', content: '391' }] });
  await served(history, 1);
  history.push(tool, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sticky_second', content: '391' }] });
  await served(history, 2);
  history.push(answer, { role: 'user', content: 'Thanks. Is that final?' });
  await served(history, 3);
  assert.equal(provider.calls.length, 4);
  assert.equal(writes, 4);
  const forged = structuredClone(history) as { content: { input?: unknown }[] }[];
  forged[3]!.content[1]!.input = { expression: '1 + 1' };
  const refused = await post(forged);
  assert.equal(refused.status, 422, await refused.clone().text());
  assert.equal(provider.calls.length, 4);
});

for (const stream of [false, true]) for (const mode of ['named', 'default'] as const) for (const echo of ['with', 'without'] as const) test(`compiled native fallback serves the sticky turn after a text handoff echoed ${echo} its fallback block (${mode}, ${stream ? 'streamed' : 'buffered'})`, async () => {
  const target = mode === 'named' ? FALLBACK_TARGET_WIRE : 'claude-opus-4-8';
  const handoff = nativeFallbackTurn(target, 'msg_text_handoff', [nativeFallbackBoundary(target), { type: 'text', text: 'The answer is 391.' }], 'end_turn', [nativeFallbackIteration('message', STICKY_PRIMARY, 103, 0), nativeFallbackIteration('fallback_message', target, 56, 105)]);
  const sticky = stickyTurn(target, 'msg_text_sticky', [{ type: 'text', text: 'Yes.' }], 'end_turn', 158, 3);
  const provider = providerHarness({ anthropicMessagesResponses: [handoff.message, sticky.message], anthropicStreamBodies: [handoff.streamBody, sticky.streamBody] });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const fallbacks = mode === 'named' ? [{ model: target }] : 'default';
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 400, messages, fallbacks, stream }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }]);
  assert.equal(first.status, 200, await first.clone().text());
  await first.text();
  const echoed = echo === 'with' ? handoff.message.content : handoff.message.content.filter((block) => block.type !== 'fallback');
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: echoed }, { role: 'user', content: 'Is that final?' }];
  const next = await post(history);
  const wire = await next.text();
  assert.equal(next.status, 200, wire);
  assert.doesNotMatch(wire, /event: error|"type":"error"/u);
  if (stream) {
    assert.match(wire, new RegExp(`"model":"${target}"`, 'u'));
    assert.doesNotMatch(wire, /"type":"fallback"/u);
    assert.match(wire, /event: message_stop/u);
  } else {
    const message = JSON.parse(wire) as Record<string, unknown>;
    assert.equal(message.model, target);
    assert.deepEqual(message.content, sticky.message.content);
    assert.deepEqual(message.usage, sticky.message.usage);
  }
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[1]!.body.model, STICKY_PRIMARY);
  assert.deepEqual(provider.calls[1]!.body.fallbacks, fallbacks);
  assert.deepEqual(provider.calls[1]!.body.messages, history);
});

for (const stream of [false, true]) test(`compiled native fallback prices a sticky turn's single fallback attempt at the target, or names an unlisted target as unpriced (${stream ? 'streamed' : 'buffered'})`, async () => {
  const fable = { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 };
  const opus = { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 };
  const metadata = catalogueMetadata([{ endpointId: `anthropic-messages--${NAMED_FALLBACK_WIRE}`, prices: fable }, { endpointId: `anthropic-messages--${FALLBACK_TARGET_WIRE}`, prices: opus }]);
  const exported = async (target: string, fallbacks: unknown) => {
    const turn = stickyTurn(target, 'msg_sticky_priced', [{ type: 'text', text: 'Yes.' }], 'end_turn', 158, 3);
    const provider = providerHarness({ anthropicMessagesResponse: turn.message, anthropicStreamBody: turn.streamBody });
    const bodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({ otelDrains: [{ export: (payload) => { bodies.push(payload); } }] });
    const response = await createCompiledGatewayApp({ ...deps(provider), modelMetadata: metadata, observability: recorder }).app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 400, messages: [{ role: 'user', content: 'Compute 17 * 23.' }], fallbacks, stream }) });
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    const attributes = otlpAttributes(bodies) as Record<string, { readonly doubleValue?: number; readonly arrayValue?: { readonly values: readonly { readonly stringValue?: string }[] } }>;
    return { cost: attributes['tokedex.cost.usd']?.doubleValue, unpriced: attributes['tokedex.cost.unpriced_models']?.arrayValue?.values.map((value) => value.stringValue) };
  };
  const named = await exported(FALLBACK_TARGET_WIRE, [{ model: FALLBACK_TARGET_WIRE }]);
  assert.ok(named.cost !== undefined && Math.abs(named.cost - (158 * 5 + 3 * 25) / 1_000_000) < 1e-15, `cost ${String(named.cost)}`);
  assert.equal(named.unpriced, undefined);
  assert.deepEqual(await exported('claude-opus-4-8', 'default'), { cost: undefined, unpriced: ['claude-opus-4-8'] });
});

for (const stream of [false, true]) test(`compiled native default fallback serves, prices and continues a turn Anthropic routed straight to the fallback model (${stream ? 'streamed' : 'buffered'})`, async () => {
  const target = 'claude-opus-4-8';
  const thinking = { type: 'thinking', thinking: 'Multiply the numbers.', signature: 'obviously-test-owned-native-signature' };
  const routed = stickyTurn(target, 'msg_pre_routed', [thinking, { type: 'text', text: 'The answer is 391.' }], 'end_turn', 120, 30);
  const next = stickyTurn(target, 'msg_pre_routed_next', [{ type: 'text', text: 'Yes.' }], 'end_turn', 158, 3);
  const plain = nativeFallbackTurn(STICKY_PRIMARY, 'msg_pre_routed_plain', [{ type: 'text', text: 'Yes.' }], 'end_turn', [{ ...nativeFallbackIteration('message', STICKY_PRIMARY, 158, 3), model: null } as unknown as ReturnType<typeof nativeFallbackIteration>]);
  const provider = providerHarness({ anthropicMessagesResponses: [routed.message, next.message, plain.message, plain.message], anthropicStreamBodies: [routed.streamBody, next.streamBody, plain.streamBody, plain.streamBody] });
  const metadata = catalogueMetadata([{ endpointId: `anthropic-messages--${NAMED_FALLBACK_WIRE}`, prices: { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 } }]);
  const bodies: OtelExportPayload[] = [];
  const recorder = createObservabilityRecorder({ otelDrains: [{ export: (payload) => { bodies.push(payload); } }] });
  const { app } = createCompiledGatewayApp({ ...deps(provider), modelMetadata: metadata, observability: recorder });
  const post = (messages: unknown[], fallbacks: unknown) => app.request('/v1/messages', { method: 'POST', headers: { ...masterHeaders, 'anthropic-beta': 'server-side-fallback-2026-07-01' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 400, thinking: { type: 'adaptive' }, messages, ...(fallbacks === undefined ? {} : { fallbacks }), stream }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }], 'default');
  const wire = await first.text();
  assert.equal(first.status, 200, wire);
  assert.match(wire, new RegExp(`"model":"${target}"`, 'u'));
  assert.doesNotMatch(wire, /"type":"fallback"/u);
  const attributes = otlpAttributes(bodies) as Record<string, { readonly doubleValue?: number; readonly arrayValue?: { readonly values: readonly { readonly stringValue?: string }[] } }>;
  assert.equal(attributes['tokedex.cost.usd'], undefined);
  assert.deepEqual(attributes['tokedex.cost.unpriced_models']?.arrayValue?.values.map((value) => value.stringValue), [target]);
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: routed.message.content }, { role: 'user', content: 'Is that final?' }];
  const same = await post(history, 'default');
  assert.equal(same.status, 200, await same.text());
  assert.equal(provider.calls.length, 2);
  const forged = structuredClone(history);
  (forged[1]!.content as Record<string, unknown>[])[0]!.signature = 'obviously-test-forged-signature';
  const refused = await post(forged, [{ model: FALLBACK_TARGET_WIRE }]);
  assert.equal(refused.status, 422, await refused.text());
  assert.equal(provider.calls.length, 2);
  const named = await post(history, [{ model: FALLBACK_TARGET_WIRE }]);
  assert.equal(named.status, 200, await named.text());
  assert.equal(provider.calls.length, 3);
  assert.deepEqual(provider.calls[2]!.body.fallbacks, [{ model: FALLBACK_TARGET_WIRE }]);
  const none = await post(history, undefined);
  assert.equal(none.status, 200, await none.text());
  assert.equal(provider.calls.length, 4);
  assert.equal(provider.calls[3]!.body.fallbacks, undefined);
});

for (const mode of ['named', 'default'] as const) for (const echo of ['kept', 'moved', 'removed'] as const) test(`compiled native fallback serves the sticky turn after a thinking handoff whose fallback block the client ${echo} (${mode})`, async () => {
  const target = mode === 'named' ? FALLBACK_TARGET_WIRE : 'claude-opus-4-8';
  const boundary = nativeFallbackBoundary(target);
  const thinking = { type: 'thinking', thinking: 'Multiply the numbers.', signature: 'obviously-test-owned-native-signature' };
  const text = { type: 'text', text: 'The answer is 391.' };
  const handoff = nativeFallbackTurn(target, 'msg_thinking_handoff', [boundary, thinking, text], 'end_turn', [nativeFallbackIteration('message', STICKY_PRIMARY, 103, 0), nativeFallbackIteration('fallback_message', target, 56, 105)]);
  const sticky = stickyTurn(target, 'msg_thinking_sticky', [{ type: 'text', text: 'Yes.' }], 'end_turn', 158, 3);
  const provider = providerHarness({ anthropicMessagesResponses: [handoff.message, sticky.message] });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const fallbacks = mode === 'named' ? [{ model: target }] : 'default';
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 400, thinking: { type: 'adaptive' }, messages, fallbacks }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }]);
  assert.equal(first.status, 200, await first.clone().text());
  assert.deepEqual((await first.json() as { content: unknown }).content, handoff.message.content);
  const echoed = { kept: [boundary, thinking, text], moved: [thinking, text, boundary], removed: [thinking, text] }[echo];
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: echoed }, { role: 'user', content: 'Is that final?' }];
  const next = await post(history);
  const wire = await next.text();
  assert.equal(next.status, 200, wire);
  assert.deepEqual((JSON.parse(wire) as { content: unknown }).content, sticky.message.content);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1]!.body.messages, history);
  assert.deepEqual(provider.calls[1]!.body.fallbacks, fallbacks);
});

for (const stream of [false, true]) {
  test(`logs unleased tool serving only after successful public completion (${stream ? 'streamed' : 'buffered'})`, async () => {
    const body = {
      model: 'aa/openai', stream, reasoning_effort: 'none',
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      messages: [
        { role: 'assistant', content: null, tool_calls: [{ id: 'caller-owned', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'caller-owned', content: 'result' },
      ],
    };
    for (const outcome of ['served', 'audit refusal', 'provider refusal'] as const) {
      const records: RequestLogEntry[] = [];
      const base = providerHarness();
      const provider = outcome === 'provider refusal' ? { ...base, fetch: async () => new Response(JSON.stringify({ error: { message: 'fixture refusal', type: 'invalid_request_error' } }), { status: 400 }) } : base;
      const { app } = createCompiledGatewayApp({ ...deps(provider), logger: (entry) => records.push(entry),
        ...(outcome === 'audit refusal' ? { audit: () => { throw new Error('fixture audit refusal'); } } : {}),
      });
      const result = await app.request('/v1/chat/completions', { method: 'POST', headers: masterHeaders, body: JSON.stringify(body) });
      const wire = await result.text();
      assert.equal(records.length, 1, outcome);
      if (outcome === 'served') {
        assert.equal(result.status, 200, wire);
        assert.deepEqual(records[0]?.tags, ['continuation.unleased_served']);
        assert.equal(base.calls.length, 1);
        assert.deepEqual(base.calls[0]?.body.messages, body.messages);
      } else {
        assert.equal(records[0]?.tags, undefined, outcome);
        assert.ok(records[0]?.error, `${outcome}: terminal failure must be logged`);
        if (outcome === 'audit refusal') assert.equal(records[0]?.auditFailed, true);
      }
    }
  });
}

for (const stream of [false, true]) test(`compiled native default fallback admits the turn after a primary-served thinking turn cut short at max_tokens (${stream ? 'streamed' : 'buffered'})`, async () => {
  const thinking = { type: 'thinking', thinking: 'Multiply the numbers.', signature: 'obviously-test-owned-native-signature' };
  const primaryOnly = { ...nativeFallbackIteration('message', STICKY_PRIMARY, 103, 512), model: null } as unknown as ReturnType<typeof nativeFallbackIteration>;
  const truncated = nativeFallbackTurn(STICKY_PRIMARY, 'msg_primary_truncated', [thinking, { type: 'text', text: 'The answer is' }], 'max_tokens', [primaryOnly]);
  const next = nativeFallbackTurn(STICKY_PRIMARY, 'msg_primary_next', [{ type: 'text', text: '391.' }], 'end_turn', [{ ...primaryOnly, output_tokens: 3 }]);
  const provider = providerHarness({ anthropicMessagesResponses: [truncated.message, next.message], anthropicStreamBodies: [truncated.streamBody, next.streamBody] });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 512, thinking: { type: 'adaptive' }, messages, fallbacks: 'default', stream }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }]);
  const firstWire = await first.text();
  assert.equal(first.status, 200, firstWire);
  assert.match(firstWire, /"stop_reason":"max_tokens"/u);
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: truncated.message.content }, { role: 'user', content: 'Go on.' }];
  const second = await post(history);
  const wire = await second.text();
  assert.equal(second.status, 200, wire);
  assert.doesNotMatch(wire, /event: error|"type":"error"/u);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1]!.body.messages, history);
});

for (const mode of ['named', 'default'] as const) test(`compiled native fallback refuses a followup that changes the text before a fallback tool call (${mode})`, async () => {
  const target = mode === 'named' ? FALLBACK_TARGET_WIRE : 'claude-opus-4-8';
  const fixture = stickyToolLoopFixture(target);
  const [handoff, tool] = fixture.turns;
  const provider = providerHarness({ anthropicMessagesResponses: [handoff!.message, tool!.message] });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const fallbacks = mode === 'named' ? [{ model: target }] : 'default';
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: fixture.primary, max_tokens: 400, tools: [fixture.calculator], messages, fallbacks }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }]);
  assert.equal(first.status, 200, await first.text());
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: handoff!.message.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sticky_first', content: '391' }] }];
  const changed = structuredClone(history);
  (changed[1]!.content as Record<string, unknown>[]).find((block) => block.type === 'text')!.text = 'Not using the calculator.';
  const refused = await post(changed);
  assert.equal(refused.status, 422, await refused.text());
  assert.equal(provider.calls.length, 1);
  const served = await post(history);
  assert.equal(served.status, 200, await served.text());
  assert.equal(provider.calls.length, 2);
});

for (const stopReason of ['end_turn', 'max_tokens'] as const) for (const stream of [false, true]) test(`compiled native named fallback admits the turn after primary-served thinking that the named target does not read (${stopReason}, ${stream ? 'streamed' : 'buffered'})`, async () => {
  const thinking = { type: 'thinking', thinking: 'Multiply the numbers.', signature: 'obviously-test-owned-native-signature' };
  const primaryOnly = { ...nativeFallbackIteration('message', STICKY_PRIMARY, 103, 512), model: null } as unknown as ReturnType<typeof nativeFallbackIteration>;
  const turn = nativeFallbackTurn(STICKY_PRIMARY, 'msg_primary_thinking', [thinking, { type: 'text', text: 'The answer is' }], stopReason, [primaryOnly]);
  const next = nativeFallbackTurn(STICKY_PRIMARY, 'msg_primary_next', [{ type: 'text', text: '391.' }], 'end_turn', [{ ...primaryOnly, output_tokens: 3 }]);
  const provider = providerHarness({ anthropicMessagesResponses: [turn.message, next.message], anthropicStreamBodies: [turn.streamBody, next.streamBody] });
  const input = deps(provider);
  const virtual = mintVirtualKey(0, ENV);
  const { app } = createCompiledGatewayApp({ ...input, auth: { ...input.auth, virtualKeys: [virtual.entry] } });
  const fallbacks = [{ model: FALLBACK_TARGET_WIRE }];
  const post = (messages: unknown[]) => app.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': virtual.token, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ model: NAMED_FALLBACK, max_tokens: 512, thinking: { type: 'adaptive' }, messages, fallbacks, stream }) });
  const first = await post([{ role: 'user', content: 'Compute 17 * 23.' }]);
  assert.equal(first.status, 200, await first.text());
  const history = [{ role: 'user', content: 'Compute 17 * 23.' }, { role: 'assistant', content: turn.message.content }, { role: 'user', content: 'Go on.' }];
  const forged = structuredClone(history);
  (forged[1]!.content as Record<string, unknown>[])[0]!.signature = 'obviously-test-forged-signature';
  const refused = await post(forged);
  assert.equal(refused.status, 422, await refused.text());
  assert.equal(provider.calls.length, 1);
  const second = await post(history);
  const wire = await second.text();
  assert.equal(second.status, 200, wire);
  assert.doesNotMatch(wire, /event: error|"type":"error"/u);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1]!.body.messages, history);
  assert.deepEqual(provider.calls[1]!.body.fallbacks, fallbacks);
});

for (const stream of [false, true]) for (const principal of ['master', 'virtual'] as const) {
  test(`a Google previous_response_id tool result whose lease expired is served from the stored response, and refused once that is gone (${stream ? 'streamed' : 'buffered'}, ${principal} key)`, async () => {
    for (const model of ['aa/google', GOOGLE]) for (const policy of ['strict', 'best_effort']) {
      const base = providerHarness();
      const provider: ProviderHarness = { ...base, fetch: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        base.calls.push({ url, headers: new Headers(init?.headers), body });
        const value = base.calls.length === 1
          ? { responseId: 'google-tool-turn', modelVersion: GOOGLE, candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'native-call', name: 'lookup', args: {} }, thoughtSignature: 'c3RvcmVkLXNpZ25hdHVyZQ==' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }
          : GOOGLE_GENERATE_CONTENT_RESPONSE;
        return url.includes(':streamGenerateContent') ? googleSse([value]) : json(value);
      } };
      const leases = createInMemoryContinuationLeaseStore();
      let leasesLost = false;
      const responses = createInMemoryResponseContinuationStore();
      let responsesLost = false;
      const virtual = mintVirtualKey(0, ENV);
      const input = deps(provider);
      const logs: RequestLogEntry[] = [];
      const { app } = createCompiledGatewayApp({
        ...input, logger: (entry) => logs.push(entry),
        auth: { ...input.auth, virtualKeys: [virtual.entry] },
        responseContinuationStore: { ...responses, get: async (id, owner) => responsesLost ? undefined : responses.get(id, owner) },
        compiled: { ...input.compiled, ports: { ...input.compiled.ports, continuationStore: {
          put: (lease) => leases.put(lease), consume: (lookup) => leases.consume(lookup),
          resolve: async (lookup) => leasesLost ? [] : leases.resolve(lookup),
        } } },
      });
      const headers = { ...(principal === 'master' ? masterHeaders : { authorization: `Bearer ${virtual.token}`, 'content-type': 'application/json' }), 'x-tokedex-fidelity-policy': policy };
      const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
      const label = `${model} ${policy}`;
      const first = await app.request('/v1/responses', { method: 'POST', headers, body: JSON.stringify({ model, input: 'Use lookup', tools }) });
      const firstBody = await first.json() as { readonly id: string; readonly output: readonly { readonly type?: string; readonly call_id?: string }[] };
      assert.equal(first.status, 200, `${label}: ${JSON.stringify(firstBody)}`);
      const call = firstBody.output.find((item) => item.type === 'function_call')!;
      leasesLost = true;
      const followUp = () => app.request('/v1/responses', { method: 'POST', headers, body: JSON.stringify({
        model, stream, tools, previous_response_id: firstBody.id, input: [{ type: 'function_call_output', call_id: call.call_id, output: 'result' }],
      }) });
      const served = await followUp();
      assert.equal(served.status, 200, `${label}: ${await served.text()}`);
      assert.equal(base.calls.length, 2, label);
      const parts = (base.calls[1]!.body.contents as readonly { role: string; parts: readonly Record<string, unknown>[] }[])
        .filter((content) => content.role === 'model').flatMap((content) => content.parts).filter((part) => part.functionCall !== undefined);
      assert.deepEqual(parts.map((part) => part.thoughtSignature), ['c3RvcmVkLXNpZ25hdHVyZQ=='], `${label}: the stored response restores the signature`);
      assert.ok(logs[0]?.deploymentId !== undefined, label);
      assert.equal(logs[1]?.deploymentId, logs[0]?.deploymentId, `${label}: pinned to the receipt's deployment`);
      responsesLost = true;
      const refused = await followUp();
      assert.equal(refused.status, 404, `${label}: ${await refused.text()}`);
      assert.equal(base.calls.length, 2, `${label}: refused before dispatch`);
    }
  });
}



test('a model addressed on one dialect is served by that dialect\'s binding and not by another\'s', async () => {
  const source = syntheticFourthCompiled();
  let invocations = 0;
  const binding = (clientDialectId: string, path: string): CompiledGatewayDeps['bindings'] extends readonly (infer Binding)[] | undefined ? Binding : never => ({
    clientDialectId,
    projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0', trustedProjectionImplementationId: 'projection.synthetic-fourth', trustedProjectionImplementationVersion: '1.0.0',
    method: 'POST', path,
    codec: {
      decode(body: unknown) { return { model: String((body as { model?: unknown }).model), input: 'synthetic request' }; },
      encode(result, publicModel) { return { model: publicModel, total_tokens: result.responses[0]?.usage?.totalTokens }; },
    },
  });
  const built = createCompiledGatewayApp({
    tenantId: source.tenantId,
    compiled: {
      input: source,
      composition: syntheticFourthComposition(source, () => defineProvider({
        name: 'synthetic-fourth-provider', capabilities: [] as const,
        analyzeRequest: (_request, policy = 'strict') => ({ policy, fidelity: 'native', issues: [], degradations: [], features: new Set() }),
        async chat(request: ChatRequest): Promise<ChatResponse> {
          return { id: 'legacy', provider: 'synthetic', model: request.model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
        },
        async invoke(request: CanonicalResponseRequest) {
          invocations += 1;
          return {
            responses: [{ id: 'synthetic-response', object: 'response', provider: 'synthetic', model: request.model, createdAt: 1, completedAt: 2, status: 'completed', output: [], usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, termination: { reason: 'stop' } }],
            coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
          };
        },
      })),
      ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore() },
    },
    bindings: [binding(SYNTHETIC_FOURTH_ADDRESS.clientDialectId, '/v1/synthetic-fourth'), binding('test.unserved', '/v1/unserved')],
    authEnv: ENV,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV) } },
  });
  const post = (path: string) => built.app.request(path, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: SYNTHETIC_FOURTH_ADDRESS.publicModelId }) });

  const other = await post('/v1/unserved');
  assert.equal(other.status, 404);
  assert.deepEqual(await other.json(), { error: { code: 'model_not_found', message: 'model is not available on this gateway', type: 'invalid_request_error' } });
  assert.equal(invocations, 0);

  const own = await post('/v1/synthetic-fourth');
  assert.equal(own.status, 200);
  assert.equal(invocations, 1);
});

// aa/xai is served on xAI's Responses API. Its encrypted reasoning reaches
// the client in the router's envelope, is read back only by xAI, and is
// dropped (best effort) or refused (strict) anywhere else.
const XAI_BLOB = 'xai-encrypted-reasoning-fixture';

const XAI_RESPONSES_MODEL = memberUpstream('aa/xai', 'openai.responses');
const XAI_RESPONSES_TOOL = { type: 'function', name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } };
const XAI_USAGE = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 15 };
const XAI_TOOL_TURN = {
  id: '87bf51b4-f7eb-990f-b1f7-07f0ca80c3e0', object: 'response', created_at: 1, completed_at: 2, model: XAI_RESPONSES_MODEL, status: 'completed',
  output: [
    { id: 'rs_87bf51b4', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'list the files first' }], encrypted_content: XAI_BLOB },
    { id: 'fc_87bf51b4_0', type: 'function_call', status: 'completed', call_id: 'call_ls', name: 'bash', arguments: '{"command":"ls"}' },
  ],
  usage: XAI_USAGE,
};
const XAI_ANSWER = {
  ...XAI_TOOL_TURN, id: '87bf51b4-f7eb-990f-b1f7-07f0ca80c3e1',
  output: [{ id: 'msg_87bf51b4', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'README.md', annotations: [] }] }],
};

/** xAI's streamed tool turn, in the order the 2026-10-15 probe observed. */
function xaiToolStream(turn: typeof XAI_TOOL_TURN): readonly unknown[] {
  const reasoning = turn.output[0]!;
  const call = turn.output[1]!;
  const text = reasoning.summary![0]!.text;
  const start = { ...turn, status: 'in_progress', completed_at: null, output: [] };
  return [
    { type: 'response.created', response: start },
    { type: 'response.in_progress', response: start },
    { type: 'response.output_item.added', output_index: 0, item: { id: reasoning.id, type: 'reasoning', status: 'in_progress', summary: [] } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: reasoning.id, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: reasoning.id, summary_index: 0, delta: text },
    { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: reasoning.id, summary_index: 0, text },
    { type: 'response.reasoning_summary_part.done', output_index: 0, item_id: reasoning.id, summary_index: 0, part: { type: 'summary_text', text } },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: { ...call, status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: call.id, delta: call.arguments },
    { type: 'response.function_call_arguments.done', output_index: 1, item_id: call.id, name: call.name, arguments: call.arguments },
    { type: 'response.output_item.done', output_index: 1, item: call },
    { type: 'response.completed', response: turn },
  ].map((frame, sequence_number) => ({ ...frame, sequence_number }));
}

test('an xAI model serves a Chat client\'s PDF on xAI Responses through its file route, buffered and streamed, and refuses what that route cannot carry', async () => {
  // The test catalogue's xAI model, with a file route added.
  const routed = compileTestWithGroups();
  const pdf = { type: 'file', file: { filename: 'audit.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } };
  const read = { model: 'fixture/fixture-xai-chat', reasoning_effort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'What does it say?' }, pdf] }] };
  const sendsFile = (body: unknown) => JSON.stringify((body as { input?: unknown }).input).includes('"type":"input_file"');
  // Buffered, with no fidelity header: the file route's best-effort default is
  // echoed, not the strict default of the Chat Group the caller addressed.
  const buffered = providerHarness({ openAiResponsesResponse: XAI_ANSWER });
  const response = await createCompiledGatewayApp(depsWithCompiledInput(buffered, routed)).app.request('/v1/chat/completions', {
    method: 'POST', headers: masterHeaders, body: JSON.stringify(read),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(buffered.calls[0]?.url, XAI_RESPONSES_URL);
  assert.equal(buffered.calls[0]?.body.model, memberUpstream('fixture/fixture-xai-chat', 'openai.responses'));
  assert.ok(sendsFile(buffered.calls[0]?.body));
  assert.deepEqual(buffered.calls[0]?.body['reasoning'], { effort: 'high' });
  const defaultMode = (groupId: string) => routed.deploymentGroups.filter((group) => group.groupId === groupId).map((group) => singleWireOperation(group).fidelityAdmission.defaultMode)[0];
  assert.deepEqual([defaultMode(XAI_CHAT_GROUP), defaultMode(XAI_FILE_GROUP)], ['strict', 'best_effort']);
  assert.equal(response.headers.get('x-tokedex-fidelity-policy'), 'best_effort');
  assert.match(response.headers.get('x-tokedex-deployment') ?? '', /^xai-responses--fixture-xai-chat--/u);
  const body = await response.json() as { model: string; choices: { message: { content: string }; finish_reason: string }[] };
  assert.deepEqual([body.model, body.choices[0]?.message.content, body.choices[0]?.finish_reason], ['fixture/fixture-xai-chat', 'README.md', 'stop']);
  // Streamed.
  const item = XAI_ANSWER.output[0]!;
  const start = { ...XAI_ANSWER, status: 'in_progress', completed_at: null, output: [] };
  const streamed = providerHarness({ openAiResponsesStream: [
    { type: 'response.created', response: start },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: 'README.md', logprobs: [] },
    { type: 'response.output_text.done', output_index: 0, item_id: item.id, content_index: 0, text: 'README.md', logprobs: [] },
    { type: 'response.content_part.done', output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: XAI_ANSWER },
  ].map((frame, sequence_number) => ({ ...frame, sequence_number })) });
  const stream = await createCompiledGatewayApp(depsWithCompiledInput(streamed, routed)).app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ ...read, reasoning_effort: 'xhigh', stream: true }),
  });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.equal(streamed.calls[0]?.url, XAI_RESPONSES_URL);
  assert.ok(sendsFile(streamed.calls[0]?.body));
  assert.deepEqual(streamed.calls[0]?.body['reasoning'], { effort: 'xhigh' });
  const chunks = text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as { choices: { delta: { content?: string }; finish_reason: string | null }[] });
  assert.equal(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? '')).join(''), 'README.md');
  assert.ok(chunks.some((chunk) => chunk.choices.some((choice) => choice.finish_reason === 'stop')));
  assert.ok(text.trimEnd().endsWith('data: [DONE]'));
  // xAI Responses has no off switch; its missing stop field is emulated by the engine.
  const refused = providerHarness();
  const { app } = createCompiledGatewayApp(depsWithCompiledInput(refused, routed));
  for (const [control, path] of [[{ reasoning_effort: 'none' }, /\$\.reasoning\.effort/u]] as const) {
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ ...read, ...control }),
    });
    assert.equal(response.status, 422);
    assert.match(await response.text(), path);
  }
  assert.equal(refused.calls.length, 0);
});

// xAI reads an attached PDF with a document tool it runs itself, returning
// that call mid-output with the answer after it, and reasons again under the
// first reasoning item's id. A client gets the answer and none of the call.
const XAI_DOCUMENT_CALL = (xaiDocumentToolResponse(XAI_RESPONSES_MODEL).output as readonly Record<string, unknown>[]).find((item) => item.type === 'custom_tool_call') as { readonly id: string; readonly call_id: string; readonly name: string };

/** Whether a client's wire shows any of xAI's own document tool call. */
function showsXaiDocumentCall(wire: string): boolean {
  return [XAI_DOCUMENT_CALL.name, XAI_DOCUMENT_CALL.id, XAI_DOCUMENT_CALL.call_id].some((mark) => wire.includes(mark));
}

function fidelityIssueCodes(response: Response): readonly (string | undefined)[] {
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? '{}') as { issues?: readonly { code?: string }[] };
  return (report.issues ?? []).map((issue) => issue.code);
}


const XAI_DOCUMENT_PDF = { type: 'file', file: { filename: 'code.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } };
const XAI_DOCUMENT_READ = [{ role: 'user', content: [{ type: 'text', text: 'What is the document code?' }, XAI_DOCUMENT_PDF] }] as const;

/** The file route's first Chat turn on a PDF, and the assistant message it returns. */
async function xaiDocumentReadTurn(app: ReturnType<typeof createCompiledGatewayApp>['app'], policy: string): Promise<Record<string, unknown>> {
  const first = await app.request('/v1/chat/completions', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy }, body: JSON.stringify({ model: 'fixture/fixture-xai-chat', messages: XAI_DOCUMENT_READ }),
  });
  assert.equal(first.status, 200, `${policy}: ${await first.clone().text()}`);
  const message = ((await first.json()) as { choices: { message: Record<string, unknown> }[] }).choices[0]!.message;
  assert.equal(message.content, XAI_DOCUMENT_TOOL_ANSWER, policy);
  assert.ok(typeof message.reasoning_content === 'string' && message.reasoning_content !== '', `${policy}: the first turn returns reasoning_content`);
  return message;
}

const XAI_DOCUMENT_FOLLOW_UP = { role: 'user', content: 'Say the code again.' };


test('the xAI Chat route refuses a Chat reasoning echo beside a field that is not one, sending nothing, and omits Copilot\'s reasoning_text echo', async () => {
  const routed = compileTestWithGroups();
  const upstream = memberUpstream('fixture/fixture-xai-chat', 'openai.responses');
  for (const policy of ['strict', 'best_effort']) {
    const answer = await xaiDocumentReadTurn(createCompiledGatewayApp(depsWithCompiledInput(providerHarness({ openAiResponsesResponse: xaiDocumentToolResponse(upstream) }), routed)).app, policy);
    const { reasoning_content: echoed, ...withoutEcho } = answer;
    const provider = providerHarness({ openAiResponsesResponse: xaiDocumentToolResponse(upstream) });
    const app = createCompiledGatewayApp(depsWithCompiledInput(provider, routed)).app;
    const follow = (assistant: Record<string, unknown>) => app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'fixture/fixture-xai-chat', messages: [...XAI_DOCUMENT_READ, assistant, XAI_DOCUMENT_FOLLOW_UP] }),
    });
    for (const [name, assistant] of [
      ['a signature beside the echo', { ...answer, signature: 'signed-state' }],
      ['reasoning_opaque beside the echo', { ...answer, reasoning_opaque: 'c2lnbmVk' }],
    ] as const) {
      const label = `${policy} ${name}`;
      const refused = await follow(assistant);
      const body = await refused.json() as { error?: { code?: string; message?: string } };
      assert.equal(refused.status, 422, `${label}: ${JSON.stringify(body)}`);
      assert.equal(body.error?.code, 'unsupported', label);
      assert.match(body.error?.message ?? '', /\$\.messages/u, label);
      assert.equal(provider.calls.length, 0, `${label}: nothing dispatched`);
    }
    // Copilot's echo is not carried as a reasoning item, so it is omitted and the omission disclosed.
    const copilot = await follow({ ...withoutEcho, reasoning_text: echoed, reasoning_wire_field: 'reasoning_content' });
    assert.equal(copilot.status, 200, `${policy}: ${await copilot.clone().text()}`);
    assert.deepEqual(fidelityReport(copilot).degradations, [{ code: CHAT_ECHO_OMITTED, path: '$.messages' }], policy);
    assert.ok((provider.calls[0]?.body.input as Record<string, unknown>[]).every((item) => item.type !== 'reasoning'), `${policy}: no reasoning replayed`);
    // The same history with only the unchanged echo is served and replays it.
    const served = await follow(answer);
    assert.equal(served.status, 200, `${policy}: ${await served.clone().text()}`);
    assert.deepEqual(fidelityReport(served).degradations, [], policy);
    assert.ok((provider.calls[1]?.body.input as Record<string, unknown>[]).some((item) => item.type === 'reasoning'), `${policy}: reasoning replayed`);
    assert.deepEqual(provider.calls.map((call) => call.url), [XAI_RESPONSES_URL, XAI_RESPONSES_URL], policy);
  }
});


test('aa/xai forwards a request for encrypted reasoning and replays the state it returns on the next turn', async () => {
  for (const stream of [false, true]) {
    const provider = providerHarness({ openAiResponsesResponses: [XAI_TOOL_TURN, XAI_ANSWER], openAiResponsesStream: xaiToolStream(XAI_TOOL_TURN) });
    const app = createCompiledGatewayApp(deps(provider)).app;
    const post = (input: unknown, streamed: boolean) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
      body: JSON.stringify({ model: 'aa/xai', store: false, stream: streamed, include: ['reasoning.encrypted_content'], tools: [XAI_RESPONSES_TOOL], input }),
    });
    const ask = [{ role: 'user', content: 'List the files.' }];
    const first = await post(ask, stream);
    const wire = await first.text();
    assert.equal(first.status, 200, wire);
    assert.equal(provider.calls[0]?.body.stream, stream);
    assert.deepEqual(provider.calls[0]?.body.include, ['reasoning.encrypted_content']);
    const output = (stream ? completedResponse(wire) : JSON.parse(wire) as { output: Record<string, unknown>[] }).output;
    assert.equal(output[0]?.id, 'rs_xai_rs_87bf51b4', `stream=${stream}`);
    assert.equal(output[0]?.encrypted_content, `tokedex.xai-reasoning.v1:${XAI_BLOB}`, `stream=${stream}`);
    assert.equal(output[1]?.call_id, 'call_ls', `stream=${stream}`);
    const second = await post([...ask, ...output, { type: 'function_call_output', call_id: 'call_ls', output: 'README.md' }], false);
    assert.equal(second.status, 200, await second.clone().text());
    const reasoning = (provider.calls[1]?.body.input as Record<string, unknown>[]).find((item) => item.type === 'reasoning');
    assert.deepEqual(reasoning, { type: 'reasoning', id: 'rs_87bf51b4', summary: [{ type: 'summary_text', text: 'list the files first' }], encrypted_content: XAI_BLOB }, `stream=${stream}`);
  }
});

// Codex's compaction request: earlier tool calls in history, an empty tool
// list, tool_choice auto and the parallel switch.
test('aa/xai sends Codex\'s compaction request without its auto choice or parallel switch, keeping the empty tool list and the tool history', async () => {
  for (const policy of ['strict', 'best_effort']) {
    const provider = providerHarness({ openAiResponsesResponses: [XAI_TOOL_TURN, XAI_ANSWER] });
    const app = createCompiledGatewayApp(deps(provider)).app;
    const post = (body: Record<string, unknown>) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'aa/xai', store: false, include: ['reasoning.encrypted_content'], ...body }),
    });
    const ask = [{ role: 'user', content: 'List the files.' }];
    const first = await post({ tools: [XAI_RESPONSES_TOOL], tool_choice: 'auto', parallel_tool_calls: false, input: ask });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal((provider.calls[0]?.body.tools as unknown[]).length, 1, `${policy}: a declared tool list is kept`);
    assert.equal(provider.calls[0]?.body.tool_choice, 'auto', policy);
    assert.equal(provider.calls[0]?.body.parallel_tool_calls, false, policy);
    const { output } = await first.json() as { output: Record<string, unknown>[] };
    const compaction = await post({
      tools: [], tool_choice: 'auto', parallel_tool_calls: false,
      input: [...ask, ...output, { type: 'function_call_output', call_id: 'call_ls', output: 'README.md' }, { role: 'user', content: 'Summarize the conversation.' }],
    });
    assert.equal(compaction.status, 200, `${policy}: ${await compaction.clone().text()}`);
    const sent = provider.calls[1]?.body ?? {};
    assert.deepEqual(sent.tools, [], policy);
    assert.equal('tool_choice' in sent, false, policy);
    assert.equal('parallel_tool_calls' in sent, false, policy);
    assert.deepEqual((sent.input as Record<string, unknown>[]).map((item) => item.type), ['message', 'reasoning', 'function_call', 'function_call_output', 'message'], policy);
  }
});

test('aa/xai resumes previous_response_id from router-held history that keeps the encrypted reasoning', async () => {
  const provider = providerHarness({ openAiResponsesResponses: [XAI_TOOL_TURN, XAI_ANSWER] });
  const app = createCompiledGatewayApp(deps(provider)).app;
  const first = await app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: 'aa/xai', store: true, include: ['reasoning.encrypted_content'], tools: [XAI_RESPONSES_TOOL], input: 'List the files.' }),
  });
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(provider.calls[0]?.body.store, false, 'xAI is never asked to store');
  const { id } = await first.json() as { id: string };
  const second = await app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: 'aa/xai', previous_response_id: id, tools: [XAI_RESPONSES_TOOL], input: [{ type: 'function_call_output', call_id: 'call_ls', output: 'README.md' }] }),
  });
  assert.equal(second.status, 200, await second.clone().text());
  assert.equal('previous_response_id' in (provider.calls[1]?.body ?? {}), false);
  const input = provider.calls[1]?.body.input as Record<string, unknown>[];
  assert.deepEqual(input.map((item) => item.type), ['message', 'reasoning', 'function_call', 'function_call_output']);
  assert.equal(input[1]?.encrypted_content, XAI_BLOB);
  assert.equal(input[1]?.id, 'rs_87bf51b4');
});

// Replay state is provider-keyed: aa/xai and aa/openai share the Responses
// wire, and neither is sent the other's reasoning.
const FOREIGN_REASONING_TURN = (item: Record<string, unknown>) => [
  { role: 'user', content: 'List the files.' },
  item,
  { type: 'function_call', call_id: 'call_ls', name: 'bash', arguments: '{"command":"ls"}' },
  { type: 'function_call_output', call_id: 'call_ls', output: 'README.md' },
];

test('aa/xai drops OpenAI reasoning at best effort, reported, and refuses it under strict', async () => {
  for (const item of [
    { type: 'reasoning', id: 'rs_0a1b2c', summary: [], encrypted_content: 'openai-ciphertext' },
    { type: 'reasoning', id: 'rs_0a1b2c', summary: [{ type: 'summary_text', text: 'openai summary' }] },
  ]) {
    for (const policy of ['strict', 'best_effort'] as const) {
      const label = `${policy} ${'encrypted_content' in item ? 'encrypted' : 'reference'}`;
      const provider = providerHarness({ openAiResponsesResponse: XAI_ANSWER });
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: 'aa/xai', store: false, tools: [XAI_RESPONSES_TOOL], input: FOREIGN_REASONING_TURN(item) }),
      });
      if (policy === 'strict') {
        assert.equal(response.status, 422, `${label}: ${await response.clone().text()}`);
        assert.equal(provider.calls.length, 0, label);
        continue;
      }
      assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
      assert.equal(provider.calls[0]?.url, XAI_RESPONSES_URL, label);
      const sent = JSON.stringify(provider.calls[0]?.body.input);
      assert.ok(!sent.includes('rs_0a1b2c') && !sent.includes('ciphertext') && !sent.includes('summary'), `${label}: ${sent}`);
      assert.deepEqual(fidelityReport(response).degradations.map(({ code, path }) => [code, path]), [['provider.degradation.openai.foreign_reasoning_state_dropped', '$.input']], label);
    }
  }
});

test('compiled Chat replays the thinking another provider signed as plain text, without its signature, under either policy', async () => {
  const messages = [
    { role: 'user', content: 'List the files.' },
    { role: 'assistant', content: null,
      reasoning_details: [{ type: 'reasoning.text', format: 'anthropic-claude-v1', text: 'Run ls.', signature: 'claude-signature', index: 0,
        tokedex: { provider: 'anthropic', continuation_domain: 'anthropic.messages.conversation', model: 'claude-fixture' } }],
      tool_calls: [{ id: 'call_ls', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'call_ls', content: 'README.md' },
  ];
  const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
  // A Chat client carries signed state only as router-tagged reasoning, so a
  // model swap never meets the foreign-reasoning drop: nothing is refused.
  for (const policy of ['strict', 'best_effort'] as const) {
    const provider = providerHarness();
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'aa/openai', reasoning_effort: 'none', tools, messages }),
    });
    assert.equal(response.status, 200, `${policy}: ${await response.clone().text()}`);
    const sent = provider.calls[0]?.body.messages as Record<string, unknown>[];
    assert.ok(!JSON.stringify(sent).includes('claude-signature'), JSON.stringify(sent));
    assert.deepEqual(sent.map((message) => message['role']), ['user', 'assistant', 'tool'], policy);
  }
});

// xAI rejects custom and namespace tools, so Codex's apply_patch and an MCP
// namespace reach it as functions, as they did on main's Chat route, and the
// call comes back to the client as the custom call it asked for.
const XAI_PATCH = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch';
const XAI_CUSTOM_TOOLS = [
  { type: 'custom', name: 'apply_patch', description: 'Edit files.' },
  { type: 'namespace', name: 'mcp', description: 'MCP tools.', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] },
];
const XAI_CUSTOM_GRAMMAR_TOOL = { ...XAI_CUSTOM_TOOLS[0], format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } };
const XAI_PATCH_TURN = {
  ...XAI_TOOL_TURN,
  output: [
    XAI_TOOL_TURN.output[0]!,
    { id: 'fc_87bf51b4_0', type: 'function_call', status: 'completed', call_id: 'call_patch', name: 'apply_patch', arguments: JSON.stringify({ input: XAI_PATCH }) },
  ],
};

test('aa/xai sends custom and namespace tools as functions at best effort, maps the call back, and refuses them under strict', async () => {
  for (const stream of [false, true]) {
    const label = `stream=${stream}`;
    const provider = providerHarness({ openAiResponsesResponses: [XAI_PATCH_TURN, XAI_ANSWER], openAiResponsesStream: xaiToolStream(XAI_PATCH_TURN) });
    const app = createCompiledGatewayApp(deps(provider)).app;
    const post = (input: unknown, streamed: boolean, policy: string) => app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'aa/xai', store: false, stream: streamed, tools: XAI_CUSTOM_TOOLS, input }),
    });
    const ask = [{ role: 'user', content: 'Add a.txt.' }];
    const refused = await post(ask, stream, 'strict');
    assert.equal(refused.status, 422, `${label}: ${await refused.clone().text()}`);
    assert.equal(provider.calls.length, 0, label);

    const first = await post(ask, stream, 'best_effort');
    const wire = await first.text();
    assert.equal(first.status, 200, `${label}: ${wire}`);
    const sentTools = provider.calls[0]?.body.tools as Record<string, unknown>[];
    assert.deepEqual(sentTools.map((tool) => [tool.type, tool.name]), [['function', 'apply_patch'], ['function', 'mcp__lookup']], label);
    assert.deepEqual((sentTools[0]?.parameters as { required: string[] }).required, ['input'], label);
    assert.deepEqual(
      fidelityReport(first).degradations.map(({ code }) => code).sort(),
      ['provider.degradation.openai.custom_tool_as_string_function', 'provider.degradation.openai.tool_namespace_flattened'],
      label,
    );
    if (stream) assert.match(wire, /response\.custom_tool_call_input\.done/u, label);
    assert.doesNotMatch(wire, /function_call_arguments/u, label);
    const output = (stream ? completedResponse(wire) : JSON.parse(wire) as { output: Record<string, unknown>[] }).output;
    assert.deepEqual(
      { type: output[1]?.type, name: output[1]?.name, call_id: output[1]?.call_id, input: output[1]?.input },
      { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_patch', input: XAI_PATCH },
      label,
    );

    const second = await post([...ask, ...output, { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'Done.' }], false, 'best_effort');
    assert.equal(second.status, 200, `${label}: ${await second.clone().text()}`);
    const replayed = (provider.calls[1]?.body.input as Record<string, unknown>[]).filter((item) => item.call_id === 'call_patch');
    assert.deepEqual(
      replayed.map((item) => [item.type, item.name, item.arguments, item.output]),
      [['function_call', 'apply_patch', JSON.stringify({ input: XAI_PATCH }), undefined], ['function_call_output', undefined, undefined, 'Done.']],
      label,
    );
  }
});

test('aa/xai refuses an unenforceable custom grammar under strict before dispatch, and at best effort tells the model it, in either transport mode', async () => {
  for (const stream of [false, true]) for (const policy of ['strict', 'best_effort']) {
    const provider = providerHarness({ openAiResponsesResponse: XAI_PATCH_TURN, openAiResponsesStream: xaiToolStream(XAI_PATCH_TURN) });
    const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: 'aa/xai', store: false, stream, tools: [XAI_CUSTOM_GRAMMAR_TOOL], input: 'Add a.txt.' }),
    });
    const text = await response.text();
    if (policy === 'strict') {
      assert.equal(response.status, 422, `${policy} stream=${stream}: ${text}`);
      assert.equal(provider.calls.length, 0);
      continue;
    }
    // A one-string function can't enforce the grammar, so the model is told it, as xAI Chat did.
    assert.equal(response.status, 200, `${policy} stream=${stream}: ${text}`);
    assert.match(text, /custom_tool_as_string_function/u);
    const [tool] = provider.calls[0]!.body.tools as { type: string; parameters: { properties: { input: { description: string } } } }[];
    assert.equal(tool?.type, 'function');
    assert.equal(tool?.parameters.properties.input.description, `Input constrained by the caller's custom format: ${JSON.stringify(XAI_CUSTOM_GRAMMAR_TOOL.format)}`);
  }
});

// xAI has no custom tool, so a catalogue that drops the custom-tool decision
// from aa/xai narrows custom tools away rather than sending them as functions.
function xaiArtifactWithoutToolDecisions(removed: readonly string[]) {
  const original = validateCompiledProviderConfiguration(compiledDocument());
  const { contentDigest: _contentDigest, revision: _revision, ...body } = structuredClone(original);
  // Every Group on a narrowed deployment narrows with it, or its operation no longer derives from its members.
  const narrowed = new Set(body.deployments.filter((deployment) => deployment.providerApiId === 'xai-responses').map((deployment) => deployment.deploymentId));
  const kept = <Decision extends { readonly when: { readonly semanticFeatureId: string } }>(decisions: readonly Decision[]) => (
    decisions.filter((decision) => !removed.includes(decision.when.semanticFeatureId))
  );
  return validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...body,
    deployments: body.deployments.map((deployment) => deployment.providerApiId !== 'xai-responses' ? deployment : {
      ...deployment,
      operations: deployment.operations.map((operation) => ({
        ...operation,
        fidelityAdmission: { ...operation.fidelityAdmission, degradationDecisions: kept(operation.fidelityAdmission.degradationDecisions) },
      })),
    }),
    deploymentGroups: body.deploymentGroups.map((group) => !group.deploymentIds.some((id) => narrowed.has(id)) ? group : {
      ...group,
      operations: [{
        ...singleWireOperation(group),
        fidelityAdmission: { ...singleWireOperation(group).fidelityAdmission, degradationDecisions: kept(singleWireOperation(group).fidelityAdmission.degradationDecisions) },
      }],
    }),
  }));
}

test('aa/xai refuses a custom tool under both policies when its Group does not declare the approximation', async () => {
  // Without any $.tools decision the Group keeps the caller's tools, so the
  // refusal must not depend on the projection running.
  for (const removed of [['operational.custom-tool'], ['operational.custom-tool', 'operational.tool-namespace', 'operational.hosted-tool-access']]) {
    const narrowed = xaiArtifactWithoutToolDecisions(removed);
    for (const stream of [false, true]) {
      for (const policy of ['strict', 'best_effort']) {
        const label = `removed=${removed.length} stream=${stream} ${policy}`;
        const provider = providerHarness({ openAiResponsesResponse: XAI_ANSWER });
        const app = createCompiledGatewayApp(depsWithCompiledInput(provider, narrowed)).app;
        const response = await app.request('/v1/responses', {
          method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
          body: JSON.stringify({ model: 'aa/xai', store: false, stream, input: 'Hi', tools: [XAI_CUSTOM_TOOLS[0]] }),
        });
        const text = await response.text();
        assert.equal(response.status, 422, `${label}: ${text}`);
        assert.match(text, /tools\[0\] of type \\"custom\\" is not supported/u, label);
        assert.equal(provider.calls.length, 0, label);
      }
    }
  }
  const provider = providerHarness({ openAiResponsesResponse: XAI_ANSWER });
  const namespaced = await createCompiledGatewayApp(depsWithCompiledInput(provider, xaiArtifactWithoutToolDecisions(['operational.custom-tool']))).app.request('/v1/responses', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'best_effort' },
    body: JSON.stringify({ model: 'aa/xai', store: false, input: 'Hi', tools: [XAI_CUSTOM_TOOLS[1]] }),
  });
  assert.equal(namespaced.status, 200, await namespaced.clone().text());
  assert.deepEqual((provider.calls[0]?.body.tools as Record<string, unknown>[]).map((tool) => [tool.type, tool.name]), [['function', 'mcp__lookup']]);
});





/** The content blocks an Anthropic SSE stream builds, as a Messages client assembles them. */
function anthropicStreamContent(wire: string): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const json: string[] = [];
  for (const line of wire.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const frame = JSON.parse(line.slice(6)) as { type: string; index: number; content_block?: Record<string, unknown>; delta?: Record<string, string> };
    if (frame.type === 'content_block_start') { blocks[frame.index] = { ...frame.content_block }; json[frame.index] = ''; }
    if (frame.type === 'content_block_delta' && frame.delta?.type === 'thinking_delta') blocks[frame.index]!.thinking = `${String(blocks[frame.index]!.thinking)}${frame.delta.thinking}`;
    if (frame.type === 'content_block_delta' && frame.delta?.type === 'input_json_delta') json[frame.index] = `${json[frame.index] ?? ''}${frame.delta.partial_json ?? ''}`;
    if (frame.type === 'content_block_delta' && frame.delta?.type === 'citations_delta') {
      const citations = (blocks[frame.index]!.citations ??= []) as unknown[];
      citations.push(frame.delta.citation);
    }
    if (frame.type === 'content_block_delta' && frame.delta?.type === 'signature_delta') blocks[frame.index]!.signature = frame.delta.signature;
    if (frame.type === 'content_block_delta' && frame.delta?.type === 'text_delta') blocks[frame.index]!.text = frame.delta.text;
    if (frame.type === 'content_block_stop' && ['tool_use', 'server_tool_use'].includes(String(blocks[frame.index]!.type))) blocks[frame.index]!.input = JSON.parse(json[frame.index]!);
  }
  return blocks;
}

// xAI always summarizes its reasoning. The router always asks for its
// encrypted state, which some models return regardless, and a Messages client
// has no carrier for it, so the client gets the summary as unsigned thinking,
// never the state, and its echo of that block is never sent back as state.
test('aa/xai gives a Messages client grok\'s summary as unsigned thinking, with or without encrypted state, and takes its echo on the tool-result turn', async () => {
  const messagesTool = { name: 'bash', input_schema: XAI_RESPONSES_TOOL.parameters };
  const { encrypted_content: _blob, ...plainReasoning } = XAI_TOOL_TURN.output[0]!;
  const plainTurn = { ...XAI_TOOL_TURN, output: [plainReasoning, XAI_TOOL_TURN.output[1]] } as unknown as typeof XAI_TOOL_TURN;
  for (const [shape, turn] of [['encrypted', XAI_TOOL_TURN], ['summary-only', plainTurn]] as const) for (const stream of [false, true]) {
    for (const policy of ['strict', 'best_effort']) {
      const label = `${shape} stream=${stream} ${policy}`;
      const provider = providerHarness({ openAiResponsesResponses: [turn, XAI_ANSWER], openAiResponsesStream: xaiToolStream(turn) });
      const app = createCompiledGatewayApp(deps(provider)).app;
      const post = (messages: readonly unknown[], streamed: boolean) => app.request('/v1/messages', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: 'aa/xai', max_tokens: 1024, stream: streamed, tools: [messagesTool], messages }),
      });
      const ask = { role: 'user', content: 'List the files.' };
      const first = await post([ask], stream);
      const wire = await first.text();
      assert.equal(first.status, 200, `${label}: ${wire}`);
      assert.doesNotMatch(wire, /"type":"error"/u, label);
      assert.ok(!wire.includes(XAI_BLOB), label);
      assert.deepEqual(provider.calls[0]?.body.include, ['reasoning.encrypted_content'], label);
      const content = stream ? anthropicStreamContent(wire) : (JSON.parse(wire) as { content: Record<string, unknown>[] }).content;
      assert.deepEqual(content, [
        { type: 'thinking', thinking: 'list the files first', ...(stream ? { signature: '' } : {}) },
        { type: 'tool_use', id: 'call_ls', name: 'bash', input: { command: 'ls' } },
      ], label);
      const next = await post([ask, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_ls', content: 'README.md' }] }], false);
      assert.equal(next.status, 200, `${label}: ${await next.clone().text()}`);
      const input = provider.calls[1]?.body.input as Record<string, unknown>[];
      assert.ok(input.every((item) => item.type !== 'reasoning' || (item.encrypted_content === undefined && !JSON.stringify(item).includes('signature'))), `${label}: ${JSON.stringify(input)}`);
      assert.deepEqual(input.filter((item) => item.type !== 'reasoning').map((item) => item.type), ['message', 'function_call', 'function_call_output'], label);
    }
  }
});


test('xAI\'s recorded stream without include reaches Messages and Responses clients, its summary as each one\'s reasoning', async () => {
  for (const policy of ['strict', 'best_effort']) {
    for (const [path, body, expected] of [
      ['/v1/messages', { model: 'aa/xai', max_tokens: 1024, messages: [{ role: 'user', content: 'Hello' }] }, /"thinking_delta","thinking":"The user requested a"[\s\S]*"text_delta","text":"OK"[\s\S]*event: message_stop/u],
      ['/v1/responses', { model: 'aa/xai', input: 'Hello' }, /"response.reasoning_summary_text.delta"[\s\S]*"response.output_text.delta"[\s\S]*event: response.completed/u],
    ] as const) {
      const provider = providerHarness({ openAiResponsesStream: XAI_RECORDED_STREAM_WITHOUT_INCLUDE });
      const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy }, body: JSON.stringify({ ...body, stream: true }),
      });
      const wire = await response.text();
      assert.equal(response.status, 200, `${policy} ${path}: ${wire}`);
      assert.doesNotMatch(wire, /event: error|"error":/u, `${policy} ${path}`);
      assert.match(wire, expected, `${policy} ${path}`);
    }
  }
});

/** The data frames of a client's SSE wire. */
function sseFrames(wire: string): readonly Record<string, unknown>[] {
  return wire.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

test('aa/xai answers a Messages or Responses client\'s PDF read by xAI\'s own document tool under strict, buffered and streamed, and shows none of that tool\'s call', async () => {
  const pdf = 'JVBERi0=';
  const ask = 'What is the document code?';
  for (const [path, request] of [
    ['/v1/messages', { model: 'aa/xai', max_tokens: 1024, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }, { type: 'text', text: ask }] }] }],
    ['/v1/responses', { model: 'aa/xai', store: false, include: ['reasoning.encrypted_content'], input: [{ role: 'user', content: [{ type: 'input_file', filename: 'code.pdf', file_data: `data:application/pdf;base64,${pdf}` }, { type: 'input_text', text: ask }] }] }],
  ] as const) for (const stream of [false, true]) {
    const label = `${path} stream=${stream}`;
    const provider = providerHarness({ openAiResponsesResponse: xaiDocumentToolResponse(XAI_RESPONSES_MODEL), openAiResponsesStream: xaiDocumentToolStream(XAI_RESPONSES_MODEL) });
    const response = await createCompiledGatewayApp(deps(provider)).app.request(path, {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' }, body: JSON.stringify({ ...request, stream }),
    });
    const wire = await response.text();
    assert.equal(response.status, 200, `${label}: ${wire}`);
    assert.equal(provider.calls.length, 1, label);
    assert.equal(provider.calls[0]?.url, XAI_RESPONSES_URL, label);
    assert.ok(JSON.stringify(provider.calls[0]?.body.input).includes('"type":"input_file"'), label);
    assert.ok(!showsXaiDocumentCall(wire), `${label}: ${wire}`);
    assert.doesNotMatch(wire, /event: error|"type":"error"/u, label);
    assert.ok(fidelityIssueCodes(response).includes('provider.xai.document_tool_calls_reported'), `${label}: ${response.headers.get('x-tokedex-fidelity-v1')}`);
    if (path === '/v1/messages') {
      if (stream) {
        const frames = sseFrames(wire) as readonly { type: string; content_block?: { type: string }; delta?: { type?: string; text?: string; stop_reason?: string } }[];
        assert.equal(frames.filter((frame) => frame.delta?.type === 'text_delta').map((frame) => frame.delta?.text).join(''), XAI_DOCUMENT_TOOL_ANSWER, label);
        assert.deepEqual(frames.filter((frame) => frame.type === 'message_delta').map((frame) => frame.delta?.stop_reason), ['end_turn'], label);
        assert.ok(frames.every((frame) => frame.content_block?.type !== 'tool_use'), label);
        assert.match(wire, /event: message_stop/u, label);
      } else {
        const body = JSON.parse(wire) as { stop_reason: string; content: { type: string; text?: string }[] };
        assert.equal(body.stop_reason, 'end_turn', label);
        assert.equal(body.content.filter((block) => block.type === 'text').map((block) => block.text).join(''), XAI_DOCUMENT_TOOL_ANSWER, label);
        assert.ok(body.content.every((block) => block.type !== 'tool_use'), label);
      }
      continue;
    }
    const output = completedOutput(wire, stream);
    const ids = output.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length, `${label}: ${JSON.stringify(ids)}`);
    assert.deepEqual(output.map((item) => item.type).filter((type) => type !== 'reasoning'), ['message'], label);
    const message = output.find((item) => item.type === 'message') as { content: { text?: string }[] };
    assert.equal(message.content.map((part) => part.text ?? '').join(''), XAI_DOCUMENT_TOOL_ANSWER, label);
    // Each reasoning segment keeps its own encrypted state, in output order.
    assert.deepEqual(output.flatMap((item) => item.encrypted_content === undefined ? [] : [item.encrypted_content]), ['tokedex.xai-reasoning.v1:xai-encrypted-reasoning-1', 'tokedex.xai-reasoning.v1:xai-encrypted-reasoning-2'], label);
    if (stream) {
      const frames = sseFrames(wire) as readonly { type: string; output_index?: number; item?: { id: string }; delta?: string; response?: { status: string } }[];
      const added = frames.filter((frame) => frame.type === 'response.output_item.added');
      assert.deepEqual(added.map((frame) => frame.output_index), added.map((_, index) => index), label);
      assert.deepEqual(added.map((frame) => frame.item?.id), ids, label);
      assert.equal(frames.filter((frame) => frame.type === 'response.output_text.delta').map((frame) => frame.delta).join(''), XAI_DOCUMENT_TOOL_ANSWER, label);
      assert.equal(frames.find((frame) => frame.type === 'response.completed')?.response?.status, 'completed', label);
      assert.match(wire, /event: response\.completed/u, label);
    } else {
      assert.equal((JSON.parse(wire) as { status: string }).status, 'completed', label);
    }
  }
});

test('aa/xai passes grok\'s encrypted reasoning only to a Responses client that asked for it, and always asks xAI', async () => {
  for (const policy of ['strict', 'best_effort'] as const) {
    for (const include of [undefined, ['reasoning.encrypted_content']]) {
      const label = `${policy} include=${JSON.stringify(include)}`;
      const provider = providerHarness({ openAiResponsesResponse: XAI_TOOL_TURN });
      const response = await createCompiledGatewayApp(deps(provider)).app.request('/v1/responses', {
        method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
        body: JSON.stringify({ model: 'aa/xai', store: false, tools: [XAI_RESPONSES_TOOL], input: 'List the files.', ...(include === undefined ? {} : { include }) }),
      });
      const body = await response.json() as { output: Record<string, unknown>[] };
      assert.equal(response.status, 200, `${label}: ${JSON.stringify(body)}`);
      assert.deepEqual(provider.calls[0]?.body.include, ['reasoning.encrypted_content'], label);
      const reasoning = body.output.find((item) => item.type === 'reasoning');
      assert.deepEqual(reasoning?.summary, [{ type: 'summary_text', text: 'list the files first' }], label);
      assert.equal(reasoning?.encrypted_content, include === undefined ? undefined : `tokedex.xai-reasoning.v1:${XAI_BLOB}`, label);
    }
  }
});


test('DeepSeek native Chat serves logprobs under strict and forwards them to the provider', async () => {
  // DeepSeek honours logprobs (a live probe returned top_logprobs), so a
  // native Group passes the request through rather than refusing it.
  const provider = providerHarness();
  const admitted = compiled(provider, undefined, undefined, productionGatewayTestAuthority());
  const gateway = await createCompiledGatewayApp({ ...deps(provider), ...admitted });
  await withBlockedAmbientFetch(async () => {
    const response = await gateway.app.request('/v1/chat/completions', {
      method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict', 'x-tokedex-provider': 'deepseek' },
      body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro-0813', logprobs: true, top_logprobs: 1, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get('x-tokedex-fidelity-policy'), 'strict');
  });
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]!.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(provider.calls[0]!.body.logprobs, true);
  assert.equal(provider.calls[0]!.body.top_logprobs, 1);
});

function foreignSignedCallRequest(policy: 'strict' | 'best_effort') {
  const group = validateCompiledProviderConfiguration(compiledDocument()).deploymentGroups.find((candidate) => candidate.enabled
    && candidate.addressable !== false && candidate.clientDialectId === 'openai.responses'
    && singleWireOperation(candidate).providerDialectId === 'openai.chat-completions'
    && !candidate.capabilities.includes('continuation.signed-tool-state'));
  assert.ok(group);
  return {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': policy },
    body: JSON.stringify({
      model: group.publicModelId, store: false,
      instructions: [
        { type: 'message', role: 'user', content: 'Continue.' },
        { type: 'function_call', call_id: 'call-fixture', name: 'lookup', arguments: '{}', extra_content: { google: { thought_signature: 'U0lHLUZJWFRVUkU=' } } },
        { type: 'function_call_output', call_id: 'call-fixture', output: 'ok' },
      ],
      input: [{ type: 'message', role: 'user', content: 'Again.' }],
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
    }),
  };
}

test('Responses HTTP refuses a foreign signed call in instructions before Chat dispatch', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/responses', foreignSignedCallRequest('strict'));
  const body = await response.text();
  assert.equal(response.status, 422, body);
  assert.deepEqual(JSON.parse(body), { error: { code: 'unsupported', message: 'the conversation history carries signed tool-call state this model cannot take, such as state another model produced; remove it from the history', type: 'invalid_request_error' } });
  assert.doesNotMatch(body, /U0lHLUZJWFRVUkU=/);
  assert.deepEqual(provider.calls, []);
  assert.equal(provider.secretReads(), 0);
});

test('Responses HTTP keeps a foreign signed call and its output for Chat at best effort, without the signature, and reports the drop', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/responses', foreignSignedCallRequest('best_effort'));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(provider.calls.length, 1);
  const sent = JSON.stringify(provider.calls[0]!.body);
  assert.doesNotMatch(sent, /U0lHLUZJWFRVUkU=/u);
  assert.match(sent, /call-fixture/u, 'the call and its output still reach the model');
  const report = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { degradations: { code: string; feature: string }[] };
  assert.ok(report.degradations.some((degradation) => degradation.feature === 'foreign signed tool call' && degradation.code.endsWith('.foreign_reasoning_state_dropped')), JSON.stringify(report));
});

test('compiled Messages names the capability a model lacks when it refuses signed reasoning it cannot take', async () => {
  const provider = providerHarness();
  const { app } = createCompiledGatewayApp(deps(provider));
  const response = await app.request('/v1/messages', {
    method: 'POST', headers: { ...masterHeaders, 'x-tokedex-fidelity-policy': 'strict' },
    body: JSON.stringify({ model: OPENAI, max_tokens: 64, messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Thinking.', signature: 'signature-from-another-model' }, { type: 'text', text: 'Hello' }] },
      { role: 'user', content: 'Again' },
    ] }),
  });
  assert.equal(response.status, 422);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'unsupported');
  assert.match(body.error.message, /signed reasoning this model cannot take/u);
  assert.equal(provider.calls.length, 0);
});

describe('a Group\'s default reasoning summary', () => {
  const MEMBER = 'openai-responses--fixture-openai-responses-only--default';
  const SUMMARY_CONTRACT = 'behavior.openai.responses.reasoning-summary.v1';
  const THOUGHT = 'Weigh the options.';
  const REASONING = { type: 'reasoning', id: 'rs_summary', status: 'completed', summary: [{ type: 'summary_text', text: THOUGHT }] };
  const MESSAGE = { type: 'message', id: 'msg_summary', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Take the train.', annotations: [] }] };
  const ANSWER = { id: 'resp_summary', object: 'response', created_at: 1, model: memberUpstream(OPENAI_RESPONSES_ONLY), status: 'completed',
    output: [REASONING, MESSAGE], usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 } };
  const STREAM = [
    { type: 'response.created', response: { ...ANSWER, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...REASONING, status: 'in_progress', summary: [] } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: REASONING.id, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: REASONING.id, summary_index: 0, delta: THOUGHT },
    { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: REASONING.id, summary_index: 0, text: THOUGHT },
    { type: 'response.reasoning_summary_part.done', output_index: 0, item_id: REASONING.id, summary_index: 0, part: { type: 'summary_text', text: THOUGHT } },
    { type: 'response.output_item.done', output_index: 0, item: REASONING },
    { type: 'response.output_item.added', output_index: 1, item: { ...MESSAGE, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 1, item_id: MESSAGE.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 1, item_id: MESSAGE.id, content_index: 0, delta: 'Take the train.', logprobs: [] },
    { type: 'response.output_text.done', output_index: 1, item_id: MESSAGE.id, content_index: 0, text: 'Take the train.', logprobs: [] },
    { type: 'response.content_part.done', output_index: 1, item_id: MESSAGE.id, content_index: 0, part: MESSAGE.content[0] },
    { type: 'response.output_item.done', output_index: 1, item: MESSAGE },
    { type: 'response.completed', response: ANSWER },
  ].map((frame, sequence_number) => ({ ...frame, sequence_number }));

  // The Responses-only fixture's Groups state a default summary. With a silent
  // member, its Chat Group first tries a copy whose route binds no summary.
  function summaryAuthority(silentMember: boolean) {
    const source = structuredClone(defaultTestAuthority().authoring) as Parameters<typeof compileProviderConfiguration>[0];
    const tenant = structuredClone(testCatalogue().tenantConfiguration);
    const member = tenant.deployments.find((deployment) => deployment.deploymentId === MEMBER)!;
    const silent = { ...structuredClone(member), deploymentId: `${MEMBER}--silent`, behaviorSelections: member.behaviorSelections.map((selection) => ({
      ...selection, bindings: selection.bindings.filter((binding) => binding.behaviorContractId !== SUMMARY_CONTRACT) })) };
    tenant.deployments.push(silent);
    tenant.deploymentGroups = tenant.deploymentGroups.filter((group) => group.publicModelId === OPENAI_RESPONSES_ONLY).map((group) => ({
      ...group, defaultReasoningSummary: 'auto' as const,
      ...(silentMember && group.clientDialectId === 'openai.chat-completions' ? {
        deploymentIds: [silent.deploymentId, ...group.deploymentIds],
        routing: { ...group.routing, routingStrategyRef: { routingStrategyId: 'routing.ordered.v1', routingStrategyVersion: '2.0.0' }, maxTotalNativeAttempts: 2 },
      } : {}),
    }));
    delete tenant.modelGroups;
    const { revision: _revision, contentDigest: _digest, ...tenantBody } = tenant;
    const input = compileProviderConfiguration({ ...source, tenantConfiguration: sealArtifact('tenant-configuration.v1', tenantBody) });
    const behaviors = fixtureCapabilityAuthority(input);
    const validator = { validate: (candidate: unknown) => validateCompiledProviderConfiguration(candidate, behaviors) };
    return { input, on: { ...authority, validator, createComposition: () => ({ ...authority.createComposition(), behaviors, validator }) } };
  }

  // A request without a summary is refused upstream, so only a summarized one is answered.
  function summaryGateway(silentMember = false) {
    const base = providerHarness();
    const provider: ProviderHarness = { ...base, fetch: async (destination, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      base.calls.push({ url: String(destination), body, headers: new Headers(init?.headers) });
      if ((body.reasoning as { summary?: unknown } | undefined)?.summary === undefined) {
        return Response.json({ error: { type: 'server_error', message: 'upstream unavailable' } }, { status: 503 });
      }
      return body.stream === true ? sse(STREAM) : json(ANSWER);
    } };
    const { input, on } = summaryAuthority(silentMember);
    const { app } = createCompiledGatewayApp({ ...deps(provider), ...compiled(provider, input, undefined, on) });
    return { app, calls: base.calls };
  }

  test('reaches each member whose route admits it and no other', async () => {
    const { app, calls } = summaryGateway(true);
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls.map((call) => call.body.reasoning), [undefined, { summary: 'auto' }]);
  });

  test('is no caller summary when a Messages caller counts tokens', async () => {
    const { app } = summaryGateway();
    const response = await app.request('/v1/messages/count_tokens', {
      method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.ok((await response.json() as { input_tokens: number }).input_tokens > 0);
  });

  test('gives way to the caller\'s own summary', async () => {
    const { app, calls } = summaryGateway();
    const response = await app.request('/v1/responses', {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, store: false, input: 'Hi', reasoning: { summary: 'detailed' } }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls.map((call) => call.body.reasoning), [{ summary: 'detailed' }]);
  });

  for (const stream of [false, true]) {
    test(`reaches a Chat caller as reasoning_content (${stream ? 'streamed' : 'buffered'})`, async () => {
      const { app } = summaryGateway();
      const response = await app.request('/v1/chat/completions', {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, stream, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      const wire = await response.text();
      assert.equal(response.status, 200, wire);
      const payload = nativePayload(wire, response.headers.get('content-type') ?? '');
      const messages = stream
        ? (payload as { choices: { delta: { content?: string | null; reasoning_content?: string | null } }[] }[]).map((chunk) => chunk.choices[0]?.delta ?? {})
        : [(payload as { choices: { message: { content: string | null; reasoning_content?: string } }[] }).choices[0]!.message];
      assert.equal(messages.map((message) => message.reasoning_content ?? '').join(''), THOUGHT);
      assert.equal(messages.map((message) => message.content ?? '').join(''), 'Take the train.');
    });

    test(`reaches a Messages caller as thinking (${stream ? 'streamed' : 'buffered'})`, async () => {
      const { app } = summaryGateway();
      const response = await app.request('/v1/messages', {
        method: 'POST', headers: masterHeaders, body: JSON.stringify({ model: OPENAI_RESPONSES_ONLY, max_tokens: 64, stream, messages: [{ role: 'user', content: 'Hi' }] }),
      });
      const wire = await response.text();
      assert.equal(response.status, 200, wire);
      const payload = nativePayload(wire, response.headers.get('content-type') ?? '');
      const thinking = stream
        ? (payload as { type: string; delta?: { type: string; thinking?: string } }[]).filter((event) => event.delta?.type === 'thinking_delta').map((event) => event.delta!.thinking).join('')
        : (payload as { content: { type: string; thinking?: string }[] }).content.filter((block) => block.type === 'thinking').map((block) => block.thinking).join('');
      assert.equal(thinking, THOUGHT);
    });
  }
});
