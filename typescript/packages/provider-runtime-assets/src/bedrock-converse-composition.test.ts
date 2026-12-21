import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, CatalogueArtifactSchema, projectUpstreamCapabilities } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore, createInvocationSecretRegistry, FidelityError, type CanonicalResponseRequest, type IngressRequestContext, type InputItem, type ModelInvocationResult, type ModelStreamEvent } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { decodeCanonicalResponsesRequest, encodeCanonicalResponsesEvent, encodeCanonicalResponsesResponse } from '@tokedex/codecs/responses';
import { createEngine, type CompiledAuthenticationResolver, type CompiledEngine } from '@tokedex/engine';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import { BEDROCK_CONVERSE_HOST } from '@tokedex/provider-configuration/bedrock-hosts';
import { AdapterRegistrySnapshotSchema, type AdapterManifest, type AdapterRegistrySnapshot } from '@tokedex/provider-configuration/schemas';
import { frame } from '../../providers/bedrock/src/contract.fixtures.js';
import {
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
import { installTrustedAdapters, resolveAuthProfile } from './trusted-adapters.js';
import { createTrustedGatewayRoutingStrategyRegistry } from './trusted-composition.js';
import { buildProjectionRegistry } from './trusted-registries.js';

// An invented authority serving one fixture model on Bedrock's Converse API,
// compiled and admitted through the real trusted composition. Converse has no
// catalogue row, and no reviewed behavior contract admits its signed replay
// state yet, so the fixture invents both: the adapter manifest, the Converse
// replay behaviors, and a copy of the installed Responses projection whose
// ceiling admits them. Routing keeps its installed pin. Each turn goes through
// the real public Responses encoder and decoder, so the echoed state is what a
// client would actually hold.

const MODEL = 'fixture-converse-model';
const UPSTREAM = 'fixture.converse-upstream-v1:0';
const ENDPOINT = `amazon-bedrock-converse--${MODEL}`;
const DEPLOYMENT = `${ENDPOINT}--default`;
const ORIGIN = 'https://bedrock-runtime.eu-west-3.amazonaws.com';
const REPLAY = {
  signed: 'behavior.fixture.bedrock-converse.signed-reasoning-state.v1',
  redacted: 'behavior.fixture.bedrock-converse.redacted-reasoning-state.v1',
  toolState: 'behavior.fixture.bedrock-converse.signed-tool-continuation.v1',
  tools: 'behavior.fixture.bedrock-converse.function-roundtrip.v1',
} as const;
const BASE_BEHAVIORS = [
  { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
  { behaviorContractId: 'behavior.openai.chat-completions.streaming.v1', parameterBindings: [] },
  { behaviorContractId: REPLAY.tools, parameterBindings: [] },
];
const REPLAY_BEHAVIORS = [REPLAY.signed, REPLAY.redacted, REPLAY.toolState].map((behaviorContractId) => ({ behaviorContractId, parameterBindings: [] }));

function manifest(): AdapterManifest {
  return {
    schemaVersion: 'adapter-manifest.v1', adapterId: 'amazon-bedrock.converse', adapterVersion: '1.0.0', trustedImplementationId: BEDROCK_CONVERSE_HOST.implementationId,
    operations: [{
      operationId: 'chat.completions', providerDialectId: 'bedrock.converse', nativeOperationIds: ['bedrock.converse.create'], authProfileId: 'amazon-bedrock.converse.aws-sigv4',
      requestContractId: 'bedrock.converse.request.v1', responseContractId: 'bedrock.converse.response.v1', streamContractId: 'bedrock.converse.stream.v1',
      replayContractId: 'bedrock.converse.replay.v1', errorContractId: 'bedrock.converse.error.v1',
      continuationDomainIds: ['bedrock.converse.conversation'], continuationPolicyIds: ['canonical-history'],
      behaviorCeiling: [...BASE_BEHAVIORS, ...REPLAY_BEHAVIORS], degradationRules: [], reportCarriers: [],
    }],
  } as AdapterManifest;
}

const adapters: AdapterRegistrySnapshot = AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
  schemaVersion: 'adapter-registry-snapshot.v1' as const, revisionInputs: { authorityRevision: 'fixture-converse-v1' }, manifests: [manifest()],
}));

// The installed Responses projection, with the invented Converse behaviors in its ceiling.
function projections(clientDialectId: string, projectionContractId: string) {
  const { revision: _revision, contentDigest: _digest, ...installed } = getProjectionContractRegistrySnapshot();
  const contracts = installed.contracts.map((contract) => contract.projectionContractId !== projectionContractId ? contract : {
    ...contract, behaviorCeiling: [...contract.behaviorCeiling, ...[...Object.values(REPLAY)].map((behaviorContractId) => ({ behaviorContractId, parameterBindings: [] }))],
  });
  const snapshot = sealArtifact('projection-contract-registry-snapshot.v1', { ...installed, contracts });
  const projection = contracts.find((contract) => contract.projectionContractId === projectionContractId)!;
  assert.equal(projection.clientDialectId, clientDialectId);
  return { snapshot, projection };
}

function behaviors(catalogue: unknown) {
  const { revision: _revision, contentDigest: _digest, ...installed } = getBehaviorContractRegistrySnapshot();
  const replay = (behaviorContractId: string, capabilityId: string, phase: string, area: string, requiredBehaviorContractIds: readonly string[] = []) => ({
    behaviorContractId, capabilityId, semanticOperationId: 'chat.completions', phase, area, parameterRequirements: [], requiredBehaviorContractIds,
  });
  const behaviorContracts = [
    ...installed.behaviorContracts,
    replay(REPLAY.tools, 'tools.function-roundtrip', 'cross-phase', 'tools', ['behavior.chat.history.v1']),
    replay(REPLAY.signed, 'reasoning.signed-state', 'replay', 'reasoning'),
    replay(REPLAY.redacted, 'reasoning.redacted-state', 'replay', 'reasoning'),
    replay(REPLAY.toolState, 'continuation.signed-tool-state', 'replay', 'reasoning'),
  ];
  const base = { ...installed, behaviorContracts } as typeof installed;
  return sealArtifact('behavior-contract-registry-snapshot.v1', { ...base, ...projectUpstreamCapabilities(CatalogueArtifactSchema.parse(catalogue), base.parameterDomains) });
}

interface Lane { readonly clientDialectId: string; readonly projectionContractId: string; readonly projectionContractVersion: string }
const semanticOperationOf = (lane: Lane): string => getProjectionContractRegistrySnapshot().contracts.find((contract) => contract.projectionContractId === lane.projectionContractId)!.semanticOperationId;
const RESPONSES: Lane = { clientDialectId: 'openai.responses', projectionContractId: 'gateway.openai-responses.v2', projectionContractVersion: '2.0.0' };

function compiled(options: { readonly replay?: boolean; readonly lane?: Lane; readonly native?: unknown; readonly nativeTransport?: unknown; readonly origin?: string } = {}) {
  const lane = options.lane ?? RESPONSES;
  const behaviorBindings = [...BASE_BEHAVIORS, ...(options.replay === false ? [] : REPLAY_BEHAVIORS)];
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('fixture-converse-source', { model: MODEL }), selectorDigest: contentDigest('fixture-converse-selector', { model: MODEL }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: [{ providerId: 'amazon-bedrock', displayName: 'Amazon Bedrock' }],
    providerApis: [{
      providerApiId: BEDROCK_CONVERSE_HOST.providerApiId, providerId: 'amazon-bedrock', displayName: 'Amazon Bedrock Converse',
      origin: options.origin ?? BEDROCK_CONVERSE_HOST.origin, slots: BEDROCK_CONVERSE_HOST.slots, nativeTransport: options.nativeTransport ?? BEDROCK_CONVERSE_HOST.nativeTransport,
      adapterManifestRef: { adapterId: 'amazon-bedrock.converse', adapterVersion: '1.0.0' },
    }],
    models: [{ modelId: MODEL, displayName: MODEL }],
    endpoints: [{
      endpointId: ENDPOINT, providerApiId: BEDROCK_CONVERSE_HOST.providerApiId, modelId: MODEL, upstreamModelId: UPSTREAM,
      ...(options.native === null ? {} : { native: options.native ?? { adapterId: 'amazon-bedrock.converse', converseWire: { namedToolChoice: 'absent', toolResultStatus: 'absent' } } }),
      routes: [{ operationId: 'chat.completions', nativeOperationId: 'bedrock.converse.create', behaviorBindings, degradationIds: [] }],
    }],
  });
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const, revisionInputs: { authorityRevision: 'fixture-converse-v1' }, tenantId: 'production',
    providerTenants: [{
      providerTenantId: BEDROCK_CONVERSE_HOST.providerTenantId, providerId: 'amazon-bedrock',
      credentialResolverRef: { kind: 'environment' as const, reference: BEDROCK_CONVERSE_HOST.credential },
      slotResolverRefs: BEDROCK_CONVERSE_HOST.slotResolverRefs, enabledEndpointIds: [ENDPOINT],
    }],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'fixture-strict', mode: 'strict' as const }],
    deployments: [{
      deploymentId: DEPLOYMENT, endpointId: ENDPOINT, providerTenantId: BEDROCK_CONVERSE_HOST.providerTenantId, operationIds: ['chat.completions'], fidelityPolicyId: 'fixture-strict',
      continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'bedrock.converse.conversation', continuationPolicyId: 'canonical-history' }],
      behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings }], limits: { maxNativeAttempts: 1 }, enabled: true,
    }],
    deploymentGroups: [{
      groupId: `${MODEL}-${lane.clientDialectId}`, clientDialectId: lane.clientDialectId, publicModelId: MODEL,
      projectionContractRef: { projectionContractId: lane.projectionContractId, projectionContractVersion: lane.projectionContractVersion },
      enabled: true, discovery: { listed: true }, deploymentIds: [DEPLOYMENT], operationId: semanticOperationOf(lane),
      ...(semanticOperationOf(lane) === 'chat.completions' ? {} : { targetOperationId: 'chat.completions' }), behaviorSelections: behaviorBindings,
      routing: {
        routingStrategyRef: { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: 1,
        withinGroupRetryableFailureClasses: ['provider-unavailable' as const, 'rate-limited' as const, 'timeout' as const, 'transport-error' as const], fallbackRules: [],
      },
    }],
  });
  const behaviorRegistry = behaviors(catalogue);
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const projection = projections(lane.clientDialectId, lane.projectionContractId);
  const inputs = {
    catalogue, tenantConfiguration, adapterRegistry: adapters, behaviorContractRegistry: behaviorRegistry,
    projectionContractRegistry: projection.snapshot, routingStrategyRegistry: getRoutingStrategyRegistrySnapshot(),
  };
  return { authority, inputs, projectionSnapshot: projection.snapshot, compile: () => compileProviderConfiguration(inputs as unknown as Parameters<typeof compileProviderConfiguration>[0]) };
}

// SigV4 for service bedrock from invented values; nothing is real. The
// profile comes from the real resolver, as a host resolves it, and every
// credential read is counted.
const ENV: Readonly<Record<string, string>> = {
  AWS_BEDROCK_SECRET_ACCESS_KEY: 'fixture-secret-access-value', AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_BEDROCK_SESSION_TOKEN: 'fixture-session-token-value',
};
const reads = { count: 0 };
const signingWith = (env: Readonly<Record<string, string>>): CompiledAuthenticationResolver => ({
  resolve: (identity, operation) => {
    const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
    return registry.authorizer(resolveAuthProfile(operation) as never, { tenantId: 'production', providerTenantId: identity.deployment.providerTenantId, reference: identity.deployment.credentialResolverRef.reference },
      { candidateId: 'fixture', read: () => { reads.count += 1; return env[identity.deployment.credentialResolverRef.reference]!; }, readCompanion: (name) => { reads.count += 1; return env[name]; } });
  },
  isReady: () => true,
});
const signing = signingWith(ENV);

interface Call { readonly url: string; readonly headers: Headers; readonly body: Record<string, unknown> }

function engine(respond: (call: Call, index: number) => Response, options: Parameters<typeof compiled>[0] = {}, authentication: CompiledAuthenticationResolver = signing): { readonly engine: CompiledEngine; readonly calls: Call[] } {
  const calls: Call[] = [];
  const fixture = compiled(options);
  const input = fixture.compile();
  return {
    calls,
    engine: createEngine({
      mode: 'compiled',
      compiled: {
        input,
        composition: {
          adapters: installTrustedAdapters(adapters, input.deployments),
          projections: buildProjectionRegistry(fixture.projectionSnapshot, () => {}),
          routingStrategies: createTrustedGatewayRoutingStrategyRegistry(getRoutingStrategyRegistrySnapshot()),
          behaviors: fixture.authority,
          validator: { validate: (value) => validateCompiledProviderConfiguration(value, fixture.authority) },
        },
        ports: {
          authentication,
          slotResolver: { resolve: (_identity, reference) => (reference.kind === 'environment' && reference.reference === 'AWS_BEDROCK_REGION' ? 'eu-west-3' : undefined) },
          continuationStore: createInMemoryContinuationLeaseStore(),
          fetchImpl: async (request, init) => {
            const call = { url: typeof request === 'string' ? request : request instanceof URL ? request.href : request.url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
            calls.push(call);
            return respond(call, calls.length - 1);
          },
        },
      },
    }),
  };
}

const ADDRESS = { tenantId: 'production', clientDialectId: 'openai.responses', publicModelId: MODEL };
const OWNER = { ownerKey: 'owner' };
const INGRESS: IngressRequestContext = { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01' };

const SIGNATURE = 'U0lHTkVELUZJWFRVUkUtQkVEUk9DSw==';
const REDACTED = 'UkVEQUNURUQtRklYVFVSRQ==';
const TOOLS: CanonicalResponseRequest['tools'] = [{ type: 'function', name: 'lookup_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];

// Turn 1: signed reasoning, redacted reasoning, text and a tool call, in that order.
const TURN_ONE_CONTENT = [
  { reasoningContent: { reasoningText: { text: 'Check the forecast first.', signature: SIGNATURE } } },
  { reasoningContent: { redactedContent: REDACTED } },
  { text: 'Looking it up.' },
  { toolUse: { toolUseId: 'tooluse_fixture_1', name: 'lookup_weather', input: { city: 'Tromsø' } } },
];
const turnOne = () => Response.json({
  output: { message: { role: 'assistant', content: TURN_ONE_CONTENT } }, stopReason: 'tool_use',
  usage: { inputTokens: 12, outputTokens: 30, totalTokens: 42 }, metrics: { latencyMs: 300 },
});
const turnTwo = () => Response.json({
  output: { message: { role: 'assistant', content: [{ text: 'Clear skies.' }] } }, stopReason: 'end_turn',
  usage: { inputTokens: 50, outputTokens: 4, totalTokens: 54 }, metrics: { latencyMs: 200 },
});

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const event = (type: string, payload: unknown) => frame({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, json(payload));
function streamed(): Response {
  const frames = [
    event('messageStart', { role: 'assistant' }),
    event('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Check the forecast ' } } }),
    event('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'first.' } } }),
    event('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: SIGNATURE } } }),
    event('contentBlockStop', { contentBlockIndex: 0 }),
    event('contentBlockDelta', { contentBlockIndex: 1, delta: { reasoningContent: { redactedContent: REDACTED } } }),
    event('contentBlockStop', { contentBlockIndex: 1 }),
    event('contentBlockDelta', { contentBlockIndex: 2, delta: { text: 'Looking it up.' } }),
    event('contentBlockStop', { contentBlockIndex: 2 }),
    event('contentBlockStart', { contentBlockIndex: 3, start: { toolUse: { toolUseId: 'tooluse_fixture_1', name: 'lookup_weather' } } }),
    event('contentBlockDelta', { contentBlockIndex: 3, delta: { toolUse: { input: '{"city":' } } }),
    event('contentBlockDelta', { contentBlockIndex: 3, delta: { toolUse: { input: '"Tromsø"}' } } }),
    event('contentBlockStop', { contentBlockIndex: 3 }),
    event('messageStop', { stopReason: 'tool_use' }),
    event('metadata', { usage: { inputTokens: 12, outputTokens: 30, totalTokens: 42 }, metrics: { latencyMs: 300 } }),
  ];
  return new Response(new Blob(frames as BlobPart[]), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
}

function decodePublic(body: unknown): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry(() => 'bedrock-converse-composition');
  try {
    return decodeCanonicalResponsesRequest(body, { request: INGRESS, sensitiveValues }).value.request;
  } finally {
    sensitiveValues.dispose();
  }
}

// The follow-up a client sends: the user turn, the public output it received, and the tool result.
function followUp(output: readonly unknown[]): CanonicalResponseRequest {
  const callId = (output.find((item) => (item as { type?: unknown }).type === 'function_call') as { call_id: string }).call_id;
  return decodePublic({
    model: MODEL, tools: [{ type: 'function', name: 'lookup_weather', parameters: TOOLS![0]!.type === 'function' ? TOOLS![0]!.parameters : {} }],
    input: [{ role: 'user', content: 'Weather in Tromsø?' }, ...output, { type: 'function_call_output', call_id: callId, output: '{"sky":"clear"}' }],
  });
}

const FIRST: CanonicalResponseRequest = { model: MODEL, input: [{ type: 'message', role: 'user', content: 'Weather in Tromsø?' }], tools: TOOLS };

// The assistant turn on the second Converse request is turn 1's blocks, unchanged and in order.
function assertReplayedTurn(call: Call | undefined): void {
  const messages = call?.body['messages'] as { role: string; content: unknown[] }[] | undefined;
  assert.ok(messages !== undefined);
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'user']);
  assert.deepEqual(messages[1]?.content, TURN_ONE_CONTENT);
  assert.deepEqual(messages[2]?.content, [{ toolResult: { toolUseId: 'tooluse_fixture_1', content: [{ text: '{"sky":"clear"}' }] } }]);
}

test('a compiled Responses Group on Converse reaches /converse through the trusted client, signed for bedrock in the slot region', async () => {
  const { engine: compiledEngine, calls } = engine(turnOne);
  const result = await compiledEngine.respond(ADDRESS, FIRST, OWNER);
  assert.equal(calls[0]?.url, `${ORIGIN}/model/${encodeURIComponent(UPSTREAM)}/converse`);
  assert.equal(Object.hasOwn(calls[0]!.body, 'model'), false);
  assert.match(calls[0]?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]*host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/u);
  assert.equal(calls[0]?.headers.get('x-amz-security-token'), ENV['AWS_BEDROCK_SESSION_TOKEN']);
  assert.deepEqual(result.responses[0]?.output.map((item) => item.type), ['reasoning', 'reasoning', 'message', 'function_call']);
  assert.equal(result.responses[0]?.provider, 'amazon-bedrock');
});

test('a Converse Group sends a Bedrock API key as a bearer token without the key pair, signs with the key pair when both are set, and refuses with neither', async () => {
  // Invented values only.
  const bearer = engine(turnOne, {}, signingWith({ AWS_BEDROCK_API_KEY: 'fixture-bedrock-api-key' }));
  await bearer.engine.respond(ADDRESS, FIRST, OWNER);
  assert.equal(bearer.calls[0]?.url, `${ORIGIN}/model/${encodeURIComponent(UPSTREAM)}/converse`);
  assert.equal(bearer.calls[0]?.headers.get('authorization'), 'Bearer fixture-bedrock-api-key');
  assert.deepEqual([...bearer.calls[0]!.headers.keys()].filter((name) => name.startsWith('x-amz-')), []);
  const both = engine(turnOne, {}, signingWith({ ...ENV, AWS_BEDROCK_API_KEY: 'fixture-bedrock-api-key' }));
  await both.engine.respond(ADDRESS, FIRST, OWNER);
  assert.match(both.calls[0]?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock\/aws4_request, /u);
  const neither = engine(turnOne, {}, signingWith({}));
  await assert.rejects(neither.engine.respond(ADDRESS, FIRST, OWNER));
  assert.equal(neither.calls.length, 0, 'nothing is sent without a credential');
});

test('the public Responses output of a signed Converse turn replays to the same route with its blocks, signatures and turn boundaries unchanged', async () => {
  const { engine: compiledEngine, calls } = engine((_call, index) => (index === 0 ? turnOne() : turnTwo()));
  const first: ModelInvocationResult = await compiledEngine.respond(ADDRESS, FIRST, OWNER);
  const published = JSON.parse(JSON.stringify(encodeCanonicalResponsesResponse(first, INGRESS))) as { output: unknown[] };
  const second = await compiledEngine.respond(ADDRESS, followUp(published.output), OWNER);
  assert.equal(second.responses[0]?.status, 'completed');
  assert.equal(calls.length, 2);
  assertReplayedTurn(calls[1]);
});

test('streamed output_item.done items replay to the same route exactly as the buffered output does', async () => {
  const { engine: compiledEngine, calls } = engine((_call, index) => (index === 0 ? streamed() : turnTwo()));
  const done: unknown[] = [];
  for await (const wrapped of compiledEngine.stream(ADDRESS, { ...FIRST, stream: true }, OWNER) as AsyncIterable<ModelStreamEvent>) {
    for (const publicEvent of encodeCanonicalResponsesEvent(wrapped, INGRESS)) {
      const parsed = JSON.parse(JSON.stringify(publicEvent)) as { type: string; item?: unknown };
      if (parsed.type === 'response.output_item.done') done.push(parsed.item);
    }
  }
  assert.equal(done.length, 4);
  await compiledEngine.respond(ADDRESS, followUp(done), OWNER);
  assertReplayedTurn(calls[1]);
});

test('signed Converse replay without a reviewed replay behavior is refused before dispatch', async () => {
  // Turn 1 is served by the Group that admits replay; its echo goes to a Group whose route reviewed no replay behavior.
  const served = engine(turnOne);
  const published = JSON.parse(JSON.stringify(encodeCanonicalResponsesResponse(await served.engine.respond(ADDRESS, FIRST, OWNER), INGRESS))) as { output: { type: string; encrypted_content?: string }[] };
  const reasoning = published.output.filter((item) => item.type === 'reasoning');
  const [signed, redacted] = [reasoning.find((item) => item.encrypted_content?.startsWith('tokedex.bedrock-reasoning.v1:')), reasoning.find((item) => item.encrypted_content?.startsWith('tokedex.bedrock-redacted-reasoning.v1:'))];
  assert.ok(signed !== undefined && redacted !== undefined);
  // Each state alone, so each capability's own predicate is what refuses it.
  for (const [item, capability] of [[signed, /reasoning\.signed-state/u], [redacted, /reasoning\.redacted-state/u]] as const) {
    const unreviewed = engine(turnTwo, { replay: false });
    const request = decodePublic({ model: MODEL, input: [{ role: 'user', content: 'Weather in Tromsø?' }, item, { role: 'user', content: 'And tomorrow?' }] });
    await assert.rejects(unreviewed.engine.respond(ADDRESS, request, OWNER), capability);
    assert.equal(unreviewed.calls.length, 0);
  }
});

test('another provider\'s signed reasoning is refused before dispatch on the Converse route, at both fidelities', async () => {
  const foreign: InputItem[] = [
    { type: 'reasoning', assistantMessageId: 'am_fixture', content: [{ type: 'reasoning_text', text: 't' }], summary: [], providerState: [{ type: 'anthropic.thinking', signature: 'SIG-FIXTURE' }] },
    { type: 'reasoning', assistantMessageId: 'am_fixture', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: 'REDACTED-FIXTURE' }] },
    { type: 'reasoning', assistantMessageId: 'am_fixture', content: [], summary: [], providerState: [{ type: 'minimax.thinking', signature: 'MINIMAX-SIG' }] },
  ];
  for (const item of foreign) for (const fidelity of ['strict', 'best_effort'] as const) {
    const { engine: compiledEngine, calls } = engine(turnTwo);
    const request: CanonicalResponseRequest = { model: MODEL, fidelity, input: [{ type: 'message', role: 'user', content: 'Hi' }, item, { type: 'message', role: 'user', content: 'Again.' }] };
    // No Converse drop is declared, so the Converse codec's foreign-state refusal holds at both fidelities.
    await assert.rejects(compiledEngine.respond(ADDRESS, request, OWNER), (error: unknown) => error instanceof FidelityError
      && error.issues.some((issue) => issue.code === 'provider.fidelity.bedrock.foreign_reasoning_replay' && issue.path === '$.input[1].providerState'), `${item.providerState?.[0]?.type} ${fidelity}`);
    assert.equal(calls.length, 0, `${item.providerState?.[0]?.type} ${fidelity}: nothing dispatched`);
  }
});

test('a Chat, Messages or Gemini Group served by Converse is refused at compilation, naming why', () => {
  for (const lane of [
    { clientDialectId: 'openai.chat-completions', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0' },
    { clientDialectId: 'anthropic.messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0' },
    { clientDialectId: 'google.generate-content', projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0' },
  ]) {
    assert.throws(() => compiled({ lane }).compile(), /^Error: Public exposure Group .* can't carry Bedrock signed reasoning state yet/u, lane.clientDialectId);
  }
});

test('a Chat or Messages Group that admits no signed replay is served by Converse, and a Gemini one is not', () => {
  for (const lane of [
    { clientDialectId: 'openai.chat-completions', projectionContractId: 'gateway.openai-chat.v5', projectionContractVersion: '5.0.0' },
    { clientDialectId: 'anthropic.messages', projectionContractId: 'gateway.anthropic-messages.v4', projectionContractVersion: '4.0.0' },
  ]) {
    const fixture = compiled({ lane, replay: false });
    const [group] = validateCompiledProviderConfiguration(fixture.compile(), fixture.authority).deploymentGroups;
    assert.deepEqual([group?.clientDialectId, group === undefined ? undefined : singleWireOperation(group).providerDialectId], [lane.clientDialectId, 'bedrock.converse']);
  }
  const gemini = { clientDialectId: 'google.generate-content', projectionContractId: 'gateway.google-generate-content.v3', projectionContractVersion: '3.0.0' };
  assert.throws(() => compiled({ lane: gemini, replay: false }).compile(), /can't carry Bedrock signed reasoning state yet/u);
});

test('a stored compiled Group that pairs Converse with a Chat lane is refused on validation, so an import cannot bypass compilation', () => {
  const fixture = compiled();
  const input = fixture.compile();
  const { revision: _revision, contentDigest: _digest, ...content } = structuredClone(input) as typeof input & { revision?: unknown };
  const forged = content as unknown as { deploymentGroups: { clientDialectId: string }[] };
  for (const group of forged.deploymentGroups) {
    group.clientDialectId = 'openai.chat-completions';
  }
  // Resealed, so only the lane rule can refuse it.
  const sealed = sealArtifact('compiled-provider-configuration.v1', forged as never);
  assert.throws(() => validateCompiledProviderConfiguration(sealed, fixture.authority), /Compiled Deployment Group .* can't carry Bedrock signed reasoning state yet/u);
});

test('the deployment\'s reviewed Converse wire reaches the client: a named tool choice is sent only where it is accepted', async () => {
  const named: CanonicalResponseRequest = { ...FIRST, toolChoice: { type: 'function', name: 'lookup_weather' } };
  const absent = engine(turnTwo);
  await assert.rejects(absent.engine.respond(ADDRESS, named, OWNER));
  assert.equal(absent.calls.length, 0);
  const accepted = engine(turnTwo, { native: { adapterId: 'amazon-bedrock.converse', converseWire: { namedToolChoice: 'accepted', toolResultStatus: 'absent' } } });
  await accepted.engine.respond(ADDRESS, named, OWNER);
  assert.deepEqual((accepted.calls[0]?.body['toolConfig'] as { toolChoice?: unknown }).toolChoice, { tool: { name: 'lookup_weather' } });
});

test('a Converse deployment without its reviewed wire record or transport is refused before any request', async () => {
  for (const [label, options] of [
    ['no native block', { native: null }],
    ['an invalid native block', { native: { adapterId: 'amazon-bedrock.converse', converseWire: { namedToolChoice: 'sometimes', toolResultStatus: 'absent' } } }],
    ['another transport', { nativeTransport: { basePath: '', requestPath: '/model/{model}/invoke', streamPath: '/model/{model}/converse-stream' } }],
  ] as const) {
    // Refused when the authority is admitted, or at the latest when its route is built.
    let called = false;
    let refused = false;
    try {
      const { engine: compiledEngine } = engine(() => { called = true; return turnTwo(); }, options);
      await compiledEngine.respond(ADDRESS, FIRST, OWNER);
    } catch (error) {
      refused = true;
      if (label === 'another transport') assert.match(String(error), /unreviewed transport|no credential-ready|transport/u, label);
    }
    assert.equal(refused, true, label);
    assert.equal(called, false, label);
  }
});

test('a reviewed endpoint at an origin outside the Converse host row is refused before any credential is read or request sent', async () => {
  const calls: unknown[] = [];
  reads.count = 0;
  let refused = false;
  try {
    const { engine: compiledEngine, calls: sent } = engine(() => { calls.push(true); return turnTwo(); }, { origin: 'https://bedrock-runtime.{region}.example.invalid' });
    await compiledEngine.respond(ADDRESS, FIRST, OWNER);
    calls.push(...sent);
  } catch (error) {
    refused = true;
    assert.match(String(error), /outside this trusted binding|bindings are not admitted/u);
  }
  assert.equal(refused, true);
  assert.equal(calls.length, 0, 'nothing sent');
  assert.equal(reads.count, 0, 'no credential read');
});
