import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { resolveAuthProfile } from './trusted-adapters.js';
import { testStaticAuthentication } from '../../engine/src/compiled-authentication.fixtures.js';
import { CompiledGroupConfiguration } from '@tokedex/engine';

import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getCompiledProviderConfiguration,
  getModelGroupStrategyRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-authority.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
import * as runtime from './compiled-runtime-authority.js';
import { validateCompiledAuthority } from './compiled-validation.js';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
  getInstalledRouterPlan,
  installedRouterStrategies,
} from './trusted-composition.js';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../provider-configuration/src/catalogue-traits.fixtures.js';
import { testCatalogueRegistries } from './trusted-registries.fixtures.js';
import { buildProjectionRegistry } from './trusted-registries.js';
import { decodeChatSdkRequest, decodeRequest, withChatPublicIngress } from '@tokedex/codecs/openai-chat';
import type { InputItem } from '@tokedex/core/ir';
import { ProjectionContractSchema } from '@tokedex/provider-configuration';

const deploymentOn = (providerApiId: string) => selectGroup(testCatalogue(), traits.onProviderApi(providerApiId)).deployments[0]!;

test('exports one sealed compiled authority revision with its reviewed registries', () => {
  assert.equal(COMPILED_PROVIDER_CONFIGURATION, runtime.getCompiledProviderConfiguration());
  assert.equal(
    COMPILED_PROVIDER_CONFIGURATION.revisionInputs.adapterRegistryDigest,
    ADAPTER_REGISTRY_SNAPSHOT.contentDigest,
  );
  assert.equal(
    COMPILED_PROVIDER_CONFIGURATION.revisionInputs.behaviorContractRegistry.contentDigest,
    BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT.contentDigest,
  );
  assert.equal(
    COMPILED_PROVIDER_CONFIGURATION.revisionInputs.projectionContractRegistryDigest,
    PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contentDigest,
  );
  assert.equal(
    COMPILED_PROVIDER_CONFIGURATION.revisionInputs.routingStrategyRegistryDigest,
    ROUTING_STRATEGY_REGISTRY_SNAPSHOT.contentDigest,
  );
});

test('standalone compiled-authority admission snapshots valid input and checks malformed input', () => {
  const input = structuredClone(COMPILED_PROVIDER_CONFIGURATION);
  const admitted = validateCompiledAuthority(input);
  assert.deepEqual(admitted, input);
  assert.notEqual(admitted, input);
  assert.notEqual(admitted.deployments[0], input.deployments[0]);
  for (const malformed of [null, {}, { ...input, deployments: 'invalid' }]) {
    assert.throws(() => validateCompiledAuthority(malformed), { name: 'ZodError' });
  }
});

test('only the exact module-owned immutable asset reuses its completed canonical proof', () => {
  const admitted = validateCompiledAuthority(COMPILED_PROVIDER_CONFIGURATION);
  assert.equal(admitted, COMPILED_PROVIDER_CONFIGURATION);
  const assertFrozen = (value: unknown): void => {
    if (value !== null && typeof value === 'object') {
      assert.equal(Object.isFrozen(value), true);
      for (const child of Object.values(value)) assertFrozen(child);
    }
  };
  assertFrozen(admitted);
  const caller = Object.freeze(structuredClone(COMPILED_PROVIDER_CONFIGURATION));
  const first = validateCompiledAuthority(caller);
  const second = validateCompiledAuthority(caller);
  assert.notEqual(first, caller);
  assert.notEqual(first, second, 'even an unrelated frozen caller object is proved afresh');
  assert.equal(JSON.stringify(first), JSON.stringify(admitted));
  caller.deployments[0]!.upstreamModelId = 'fixture-tampered-after-proof';
  assert.throws(() => validateCompiledAuthority(caller), /content digest does not match/);
  assert.equal(Reflect.set(admitted.deployments[0]!, 'upstreamModelId', 'fixture-tampered-asset'), false);
});

test('standalone compiled-authority admission refuses edited content under an unchanged digest', () => {
  const input = { ...COMPILED_PROVIDER_CONFIGURATION, tenantId: 'fixture-altered-tenant' };
  assert.throws(() => validateCompiledAuthority(input), /content digest does not match its canonical content/u);
});

test('standalone compiled-authority admission refuses a resealed undeclared upstream', () => {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(COMPILED_PROVIDER_CONFIGURATION);
  assert.ok(body.deployments[0]);
  body.deployments[0].upstreamModelId = 'fixture-undeclared-upstream';
  const input = sealArtifact('compiled-provider-configuration.v1', body);
  assert.throws(() => validateCompiledAuthority(input), {
    name: 'UpstreamCapabilityError',
    message: /does not own capability declaration/u,
  });
});

test('the shipped compiled Groups load in the engine through every pinned trusted registry without credentials or factories', () => {
  let credentialResolutions = 0;
  const configuration = CompiledGroupConfiguration.compile(structuredClone(COMPILED_PROVIDER_CONFIGURATION), {
    adapters: createTrustedDirectAdapterRegistry(ADAPTER_REGISTRY_SNAPSHOT),
    projections: createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(ROUTING_STRATEGY_REGISTRY_SNAPSHOT),
    modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT),
    behaviors: createTrustedGatewayBehaviorRegistry(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT),
    validator: { validate: validateCompiledProviderConfiguration },
  }, {
    authentication: testStaticAuthentication(() => {
      credentialResolutions += 1;
      return () => 'unreachable';
    }),
    continuationStore: createInMemoryContinuationLeaseStore(),
  });
  assert.ok(configuration.listed().length > 0);
  assert.equal(credentialResolutions, 0);
});

test('trusted composition rejects altered reviewed authority bytes', () => {
  assert.throws(
    () => createTrustedDirectAdapterRegistry({ ...ADAPTER_REGISTRY_SNAPSHOT, contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }),
    /content digest|reviewed direct registry/i,
  );
  assert.throws(
    () => createTrustedGatewayBehaviorRegistry({ ...BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }),
    /content digest|reviewed gateway behavior registry/i,
  );
  assert.throws(
    () => createTrustedGatewayProjectionRegistry({ ...PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }),
    /content digest|reviewed gateway projection registry/i,
  );
  assert.throws(
    () => createTrustedGatewayRoutingStrategyRegistry({ ...ROUTING_STRATEGY_REGISTRY_SNAPSHOT, contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }),
    /content digest|reviewed gateway routing registry/i,
  );
  assert.throws(
    () => createTrustedGatewayModelGroupStrategyRegistry({ ...MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT, contentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }),
    /content digest|reviewed gateway ModelGroup strategy registry/i,
  );
});

test('every shipped ModelGroup names an installed reviewed strategy, and the ModelGroup strategy registry is pinned on its own digest domain', () => {
  assert.equal(COMPILED_PROVIDER_CONFIGURATION.modelGroups, undefined);
  assert.equal(COMPILED_PROVIDER_CONFIGURATION.modelGroupStrategies, undefined);
  assert.equal(COMPILED_PROVIDER_CONFIGURATION.revisionInputs.modelGroupStrategyRegistryDigest, MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT.contentDigest);
  const detached = getInstalledRouterPlan().modelGroups;
  const programs = installedRouterStrategies();
  assert.ok(detached.length > 0);
  assert.deepEqual(new Set(detached.map(({ modelGroupStrategy }) => `${modelGroupStrategy.modelGroupStrategyId}@${modelGroupStrategy.modelGroupStrategyVersion}`)),
    new Set(programs.map(({ id, version }) => `${id}@${version}`)));
  assert.equal(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT, runtime.getModelGroupStrategyRegistrySnapshot());

  const registry = createTrustedGatewayModelGroupStrategyRegistry(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT);
  assert.equal(registry.modelGroupStrategyRegistryContentDigest, MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT.contentDigest);
  const rankings = ['ordered', 'cost', 'quality'] as const;
  assert.deepEqual(rankings.map((ranking) => registry.get(`model-group.${ranking}.v1`, '2.0.0')?.id), rankings.map((ranking) => `model-group.${ranking}.v1`));
  assert.ok(Object.isFrozen(registry.get('model-group.ordered.v1', '2.0.0')));
  assert.equal(registry.get('model-group.ordered.v1', '1.0.0'), undefined);

  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT);
  assert.throws(
    () => createTrustedGatewayModelGroupStrategyRegistry(sealArtifact('routing-strategy-registry-snapshot.v1', body)),
    /model-group-strategy-registry-snapshot\.v1 revision does not match/,
    'the same bytes sealed under another registry domain are not this registry',
  );
  assert.throws(
    () => createTrustedGatewayModelGroupStrategyRegistry(sealArtifact('model-group-strategy-registry-snapshot.v1', {
      ...body, strategies: body.strategies.slice(0, 1),
    })),
    /not the reviewed gateway ModelGroup strategy registry/,
    'an honestly sealed registry is still refused unless it is the reviewed one',
  );
});

test('trusted Google direct composition supplies the AI Studio versioned SDK base URL', async () => {
  const deployment = deploymentOn('google-generate-content');
  const implementation = testCatalogueRegistries(testCatalogue()).adapters.get('google.direct');
  assert.ok(deployment);
  assert.ok(implementation);
  implementation.assertBinding({ tenantId: 'production', deployment });
  const operation = deployment.operations.find((candidate) => candidate.operationId === 'chat.completions');
  assert.ok(operation);

  const requests: string[] = [];
  const provider = implementation.createProvider({
    deployment,
    endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
    operation,
    capabilityIds: [],
    requestGuard: implementation.resolveRequestGuard(operation, []),
    parameterDomains: [],
    authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'synthetic-google-key' }),
    fetchImpl: async (input) => {
      requests.push(input instanceof Request ? input.url : input.toString());
      return Response.json({
        responseId: 'trusted-composition-google', modelVersion: deployment.upstreamModelId,
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    },
  });

  await provider.chat(
    { model: deployment.upstreamModelId, messages: [{ role: 'user', content: 'hello' }] },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(requests, [
    `https://generativelanguage.googleapis.com/v1beta/models/${deployment.upstreamModelId}:generateContent`,
  ]);
});

test('trusted direct factories forward keepRaw to the provider client', async () => {
  const registry = testCatalogueRegistries(testCatalogue()).adapters;
  const cases = [
    {
      implementationId: 'openai.direct', providerApiId: 'openai-chat-completions',
      native: (model: string) => ({ id: 'chatcmpl_raw', object: 'chat.completion', created: 1, model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    },
    {
      implementationId: 'anthropic.direct', providerApiId: 'anthropic-messages',
      native: (model: string) => ({ id: 'msg_raw', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
    },
    {
      implementationId: 'google.direct', providerApiId: 'google-generate-content',
      native: (model: string) => ({ responseId: 'google_raw', modelVersion: model, candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }),
    },
  ] as const;
  for (const { implementationId, providerApiId, native: nativeFor } of cases) {
    const deployment = deploymentOn(providerApiId);
    const { deploymentId } = deployment;
    const native = nativeFor(deployment.upstreamModelId);
    const implementation = registry.get(implementationId);
    assert.ok(deployment, deploymentId);
    assert.ok(implementation, implementationId);
    const operation = deployment.operations.find((candidate) => candidate.operationId === 'chat.completions') ?? deployment.operations[0];
    assert.ok(operation, deploymentId);
    for (const keepRaw of [true, false, undefined]) {
      const provider = implementation.createProvider({
        deployment,
        endpoint: () => ({ origin: deployment.providerApiOrigin, headers: {} }),
        operation,
        capabilityIds: [],
        requestGuard: implementation.resolveRequestGuard(operation, []),
        parameterDomains: testCatalogue().compiled.parameterDomainDefinitions,
        authorize: createRequestAuthorizerRegistry({ kinds: ['static-header'] }).authorizer(resolveAuthProfile(operation), { tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_KEY' }, { candidateId: 'fixture', read: () => 'synthetic-key' }),
        fetchImpl: async () => Response.json(native),
        ...(keepRaw === undefined ? {} : { keepRaw }),
      });
      const response = await provider.chat(
        { model: deployment.upstreamModelId, messages: [{ role: 'user', content: 'hello' }] },
        { signal: new AbortController().signal },
      );
      const label = `${deploymentId} keepRaw=${String(keepRaw)}`;
      if (keepRaw !== true) assert.equal(response.raw, undefined, label);
      else assert.equal(JSON.stringify(response.raw).includes(Object.values(native)[0] as string), true, label);
    }
  }
});

test('every reviewed projection refuses any tenant but the reviewed one', () => {
  const registry = createTrustedGatewayProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT);
  let checked = 0;
  for (const contract of PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contracts) {
    const implementation = registry.get(contract.trustedImplementationId, contract.trustedImplementationVersion);
    if (implementation === undefined) continue;
    checked += 1;
    assert.doesNotThrow(() => implementation.assertProjection({ tenantId: 'production', group: {} as never, projection: contract }), contract.projectionContractId);
    for (const tenantId of ['operator', 'tenant-test', '']) {
      assert.throws(() => implementation.assertProjection({ tenantId, group: {} as never, projection: contract }), contract.projectionContractId);
    }
  }
  assert.equal(checked, PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contracts.length);
});

test('the Chat projection cannot borrow echo omission permission from a signature degradation', () => {
  const snapshot = structuredClone(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT);
  for (const contract of snapshot.contracts) delete contract.requestInputOmissions;
  const { contentDigest: _digest, revision: _revision, ...body } = snapshot;
  const registry = buildProjectionRegistry(sealArtifact('projection-contract-registry-snapshot.v1', body), () => {});
  const implementation = registry.get('projection.gateway.openai-chat.v5', '5.0.0');
  assert.ok(implementation);
  const { group } = selectGroup(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('anthropic-messages'));
  const request = (ingress: Record<string, true>) => ({
    model: group.publicModelId, fidelity: 'best_effort' as const, reasoning: { effort: 'medium' as const },
    input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Look up x' }] }],
    extensions: { 'tokedex.chat-public': ingress },
  });
  const omission = {
    code: 'provider.degradation.anthropic.thinking_signature_omitted', path: '$.reasoning', feature: 'Anthropic thinking signature',
    action: 'omit', source: 'anthropic.thinking', reason: 'declared',
  } as never;
  const prepare = (ingress: Record<string, true>, declaredDegradations: readonly never[]) => implementation.prepareCanonicalRequest({
    tenantId: 'production', group, operation: singleWireOperation(group), request: request(ingress), declaredDegradations,
  });
  assert.throws(() => prepare({ unsignedReasoningEcho: true }, []), /\$\.messages|represent/u, 'nothing declared: refused');
  assert.throws(() => prepare({ unsignedReasoningEcho: true }, [omission]), /\$\.messages|represent/u, 'the output-signature declaration is not input-omission authority');
  assert.throws(() => prepare({ unrepresentableAssistantFields: true }, [omission]), /\$\.messages|represent/u, 'other assistant state stays refused');
});

test('Chat input omission permission is closed, unique, and unavailable on another public dialect', () => {
  const contract = PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contracts.find((candidate) => candidate.projectionContractId === 'gateway.openai-chat.v5')!;
  assert.doesNotThrow(() => ProjectionContractSchema.parse({ ...contract, requestInputOmissions: ['chat.unsigned-reasoning-echo'] }));
  for (const requestInputOmissions of [[], ['unreviewed'], ['chat.unsigned-reasoning-echo', 'chat.unsigned-reasoning-echo']]) {
    assert.throws(() => ProjectionContractSchema.parse({ ...contract, requestInputOmissions }));
  }
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, clientDialectId: 'anthropic.messages', requestInputOmissions: ['chat.unsigned-reasoning-echo'] }));
});

test('thinking signature output omission permission is unique, dialect-bound, and Chat-only', () => {
  const contract = PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contracts.find((candidate) => candidate.projectionContractId === 'gateway.openai-chat.v5')!;
  const signature = { kind: 'anthropic-thinking-signature', providerDialectId: 'anthropic.messages', reportCarrierId: 'fidelity-report-header-and-terminal-metadata' };
  assert.doesNotThrow(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: [signature] }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: [signature, signature] }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: [{ ...signature, providerDialectId: 'google.generate-content' }] }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, requestInputOmissions: undefined, clientDialectId: 'anthropic.messages', responseOutputOmissions: [signature] }));
});

test('block order permission is unique for each reviewed provider dialect, and Chat-only', () => {
  const contract = PROJECTION_CONTRACT_REGISTRY_SNAPSHOT.contracts.find((candidate) => candidate.projectionContractId === 'gateway.openai-chat.v5')!;
  const rule = (providerDialectId: string) => ({ kind: 'chat-block-order', providerDialectId, reportCarrierId: 'fidelity-report-header-and-terminal-metadata' });
  assert.doesNotThrow(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: ['anthropic.messages', 'openai.responses', 'google.generate-content', 'bedrock.converse'].map(rule) }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: [rule('anthropic.messages'), rule('anthropic.messages')] }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, responseOutputOmissions: [rule('openai.chat-completions')] }));
  assert.throws(() => ProjectionContractSchema.parse({ ...contract, requestInputOmissions: undefined, clientDialectId: 'anthropic.messages', responseOutputOmissions: [rule('openai.responses')] }));
});

test('sealed Chat input omission prepares plain echoes at either policy without effort and retains Google call signatures', () => {
  const snapshot = structuredClone(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT);
  const contract = snapshot.contracts.find((candidate) => candidate.projectionContractId === 'gateway.openai-chat.v5')!;
  contract.requestInputOmissions = ['chat.unsigned-reasoning-echo'];
  const { contentDigest: _digest, revision: _revision, ...body } = snapshot;
  const registry = buildProjectionRegistry(sealArtifact('projection-contract-registry-snapshot.v1', body), () => {});
  const implementation = registry.get(contract.trustedImplementationId, contract.trustedImplementationVersion);
  assert.ok(implementation);
  const { group } = selectGroup(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('google-generate-content'));
  for (const fidelity of ['strict', 'best_effort'] as const) for (const field of ['reasoning_content', 'reasoning_text']) {
    const body = { model: group.publicModelId, messages: [
      { role: 'user', content: 'Look up x.' },
      { role: 'assistant', content: 'Checking.', [field]: 'Read the result.', tool_calls: [{
        id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"query":"x"}' },
        extra_content: { google: { thought_signature: 'SYNTHETIC_SIGNATURE==' } },
      }] },
      { role: 'tool', tool_call_id: 'call_lookup', content: 'x=1' },
    ] };
    const request = { ...withChatPublicIngress(decodeChatSdkRequest(decodeRequest(body).request), body), fidelity };
    const prepared = implementation.prepareCanonicalRequest({ tenantId: 'production', group: { ...group, projectionContract: contract }, operation: singleWireOperation(group), request, declaredDegradations: [] });
    assert.ok('degradations' in prepared);
    assert.deepEqual(prepared.degradations, [], 'provider admission receives no projection omission');
    assert.deepEqual(prepared.projectionOmissions?.map(({ code, path, action }) => ({ code, path, action })), [
      { code: 'provider.degradation.chat.reasoning_echo_omitted', path: '$.messages', action: 'omit' },
    ]);
    assert.ok(Array.isArray(prepared.request.input));
    assert.ok(prepared.request.input.every((item) => item.type !== 'reasoning'));
    const call: InputItem | undefined = prepared.request.input.find((item) => item.type === 'function_call');
    assert.deepEqual(call?.providerState, [{ type: 'google.thought_signature', signature: 'SYNTHETIC_SIGNATURE==', encoding: 'base64' }]);
    assert.equal(prepared.request.fidelity, fidelity);
    assert.equal(prepared.request.extensions?.['tokedex.chat-public'], undefined);
    const noEcho = { model: group.publicModelId, fidelity, input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Hi.' }] }] };
    const unchanged = implementation.prepareCanonicalRequest({ tenantId: 'production', group, operation: singleWireOperation(group), request: noEcho, declaredDegradations: [] });
    assert.ok(!('degradations' in unchanged), 'no echo means no omission report');
    assert.ok(Array.isArray(request.input));
    const input = request.input;
    for (const state of [
      { type: 'reasoning' as const, assistantMessageId: 'assistant_1', content: [], summary: [], encryptedContent: 'synthetic-encrypted-state' },
      { type: 'reasoning' as const, assistantMessageId: 'assistant_1', content: [], summary: [], providerState: [{ type: 'anthropic.thinking' as const, signature: 'synthetic-signature' }] },
    ]) {
      assert.throws(() => implementation.prepareCanonicalRequest({
        tenantId: 'production', group, operation: singleWireOperation(group), declaredDegradations: [], request: { ...request, input: [...input, state] },
      }), /\$\.input/u, 'omitting a plain echo never authorizes signed reasoning state');
    }
  }
});

test('the Chat projection replays an unsigned reasoning echo only for a Group whose target takes unsigned reasoning back', () => {
  const snapshot = structuredClone(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT);
  for (const contract of snapshot.contracts) delete contract.requestInputOmissions;
  const { contentDigest: _digest, revision: _revision, ...body } = snapshot;
  const registry = buildProjectionRegistry(sealArtifact('projection-contract-registry-snapshot.v1', body), () => {});
  const implementation = registry.get('projection.gateway.openai-chat.v5', '5.0.0');
  assert.ok(implementation);
  const { group } = selectGroup(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('anthropic-messages'));
  const onDomain = (continuationDomainId: string) => ({ ...group, operations: [{ ...singleWireOperation(group), continuationDomainId }] });
  const echo = { type: 'reasoning' as const, content: [{ type: 'reasoning_text' as const, text: 'I will read page 1.' }], summary: [], extensions: { 'tokedex.chat-public': { reasoningContentEcho: true } } };
  const prepare = (continuationDomainId: string, ingress: Record<string, true>) => implementation.prepareCanonicalRequest({
    tenantId: 'production', group: onDomain(continuationDomainId), operation: singleWireOperation(onDomain(continuationDomainId)), declaredDegradations: [],
    request: {
      model: group.publicModelId, fidelity: 'strict',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read it.' }] }, echo, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Again?' }] }],
      extensions: { 'tokedex.chat-public': ingress },
    } as never,
  }) as unknown as { input: Array<{ type: string; content?: unknown; extensions?: unknown }>; extensions?: unknown };
  const replayed = prepare('xai.responses.conversation', { unsignedReasoningEcho: true, replayable: true });
  assert.deepEqual(replayed.input.map((item) => item.type), ['message', 'reasoning', 'message']);
  assert.deepEqual(replayed.input[1], { type: 'reasoning', content: echo.content, summary: [] });
  assert.equal(replayed.extensions, undefined);
  for (const domain of ['openai.responses.conversation', 'anthropic.messages.conversation']) {
    assert.throws(() => prepare(domain, { unsignedReasoningEcho: true, replayable: true }), /\$\.messages|represent/u, `${domain}: refused under strict`);
  }
  assert.throws(() => prepare('xai.responses.conversation', { unsignedReasoningEcho: true }), /\$\.messages|represent/u, 'an echo the input does not carry stays refused');
  assert.throws(() => prepare('xai.responses.conversation', { unrepresentableAssistantFields: true }), /\$\.messages|represent/u, 'other assistant state stays refused');
});

test('on a target that takes unsigned reasoning back, the Chat projection omits an echo it cannot replay where the contract reviews the omission', () => {
  const snapshot = structuredClone(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT);
  const contract = snapshot.contracts.find((candidate) => candidate.projectionContractId === 'gateway.openai-chat.v5')!;
  contract.requestInputOmissions = ['chat.unsigned-reasoning-echo'];
  const { contentDigest: _digest, revision: _revision, ...body } = snapshot;
  const registry = buildProjectionRegistry(sealArtifact('projection-contract-registry-snapshot.v1', body), () => {});
  const implementation = registry.get(contract.trustedImplementationId, contract.trustedImplementationVersion);
  assert.ok(implementation);
  const { group: selected } = selectGroup(testCatalogue(), traits.onClientDialect('openai.chat-completions'), traits.onProviderApi('anthropic-messages'));
  const group = { ...selected, projectionContract: contract, operations: [{ ...singleWireOperation(selected), continuationDomainId: 'xai.responses.conversation' }] };
  const prepare = (assistant: Record<string, unknown>) => {
    const chat = { model: group.publicModelId, messages: [{ role: 'user', content: 'Read it.' }, { role: 'assistant', content: 'Page 1.', ...assistant }, { role: 'user', content: 'Again?' }] };
    const request = { ...withChatPublicIngress(decodeChatSdkRequest(decodeRequest(chat).request), chat), fidelity: 'strict' as const };
    return implementation.prepareCanonicalRequest({ tenantId: 'production', group, operation: singleWireOperation(group), request, declaredDegradations: [] });
  };
  // Copilot echoes the text it was sent as reasoning_text and names the field it came in.
  const omitted = prepare({ reasoning_text: 'I will read page 1.', reasoning_wire_field: 'reasoning_content' });
  assert.ok('degradations' in omitted);
  assert.deepEqual(omitted.projectionOmissions?.map(({ code, path, action }) => ({ code, path, action })), [
    { code: 'provider.degradation.chat.reasoning_echo_omitted', path: '$.messages', action: 'omit' },
  ]);
  assert.ok(Array.isArray(omitted.request.input) && omitted.request.input.every((item) => item.type !== 'reasoning'));
  const replayed = prepare({ reasoning_content: 'I will read page 1.' });
  assert.ok(!('degradations' in replayed), 'a reasoning_content echo is replayed, not omitted');
  assert.ok(Array.isArray(replayed.input));
  assert.deepEqual(replayed.input.filter((item) => item.type === 'reasoning').map((item) => item.content), [[{ type: 'reasoning_text', text: 'I will read page 1.' }]]);
});
