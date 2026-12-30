import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { AdapterRegistrySnapshotSchema, CatalogueArtifactSchema, ModelMetadataArtifactSchema, sealArtifact, TenantConfigurationSchema, ProjectionContractRegistrySnapshotSchema, type BehaviorContractBinding, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { CompileCompiledGroupsOptions } from '@tokedex/engine';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileFixtureProviderConfiguration, declareFixtureUpstreams, validateFixtureCompiled } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testStaticAuthentication } from '../../../engine/src/compiled-authentication.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createCompiledGatewayApp } from './app.js';
import { COMPILED_GATEWAY_TEST_INPUT, createCompiledGatewayTestComposition } from './app.fixtures.js';
import { compiledAnthropicMessagesBinding, compiledOpenAiChatBinding, compiledResponsesBinding } from './standard-bindings.js';

// The replay-state contracts a native Responses projection reviews, which a
// Chat or Messages projection must also admit for its Groups to take back the
// state they carry to a client.
const REPLAY_CAPABILITIES = new Set(['continuation.provider-state', 'reasoning.signed-state', 'reasoning.redacted-state']);

const sortedBy = <T, K extends keyof T>(entries: readonly T[], key: K): T[] => [...entries].sort((left, right) => (left[key] < right[key] ? -1 : left[key] > right[key] ? 1 : 0));

function reseal<T extends Parameters<typeof sealArtifact>[1] & { revision: string; contentDigest: string }>(domain: string, value: T) {
  const { revision: _revision, contentDigest: _digest, ...body } = value;
  return sealArtifact(domain, body);
}

/**
 * The invented test catalogue recompiled in memory with its Chat and Messages
 * projection ceilings widened to the replay-state contracts and the contracts
 * they require, and each Group on them selecting whichever of those all its
 * members bind, plus one invented Group whose members serve different
 * upstream models and one Anthropic-served Messages Group on an unlisted
 * continuation domain. Nothing else changes.
 */
function widenedAuthority(): { input: CompiledProviderConfiguration; composition: CompileCompiledGroupsOptions } {
  const base = structuredClone(testCatalogue());
  const definition = (id: string) => base.registries.behaviorContract.behaviorContracts.find((entry) => entry.behaviorContractId === id)!;
  const contracts = base.registries.projectionContract.contracts;
  // A reviewed ceiling entry for every contract, as some existing projection declares it.
  const reviewed = new Map(contracts.flatMap((contract) => contract.behaviorCeiling).map((binding) => [binding.behaviorContractId, binding]));
  const replayIds = [...reviewed.keys()].filter((id) => REPLAY_CAPABILITIES.has(definition(id).capabilityId ?? ''));
  const closure = (id: string): string[] => [id, ...definition(id).requiredBehaviorContractIds.flatMap(closure)];
  const widened = new Map<string, ReadonlyMap<string, BehaviorContractBinding>>();
  const projectionContract = ProjectionContractRegistrySnapshotSchema.parse(reseal('projection-contract-registry-snapshot.v1', {
    ...base.registries.projectionContract,
    contracts: contracts.map((contract) => {
      if (contract.clientDialectId !== 'openai.chat-completions' && contract.clientDialectId !== 'anthropic.messages') return contract;
      const present = new Set(contract.behaviorCeiling.map((binding) => binding.behaviorContractId));
      const added = [...new Set(replayIds.flatMap(closure))].filter((id) => !present.has(id)).map((id) => reviewed.get(id)!);
      const behaviorCeiling = [...contract.behaviorCeiling, ...added];
      widened.set(contract.projectionContractId, new Map(behaviorCeiling.map((binding) => [binding.behaviorContractId, binding])));
      return { ...contract, behaviorCeiling };
    }),
  }));
  // An invented Group of two members serving different upstream ids of one
  // canonical model: a Chat-on-Responses member that binds provider
  // continuation state, and an invented twin of its endpoint.
  const continues = (deploymentId: string, operationId: string) => (base.compiled.deployments.find((entry) => entry.deploymentId === deploymentId)!
    .operations.find((operation) => operation.operationId === operationId)?.effectiveBehaviorBindings ?? [])
    .some((binding) => definition(binding.behaviorContractId).capabilityId === 'continuation.provider-state');
  const template = base.tenantConfiguration.deploymentGroups.find((group) => group.enabled && group.clientDialectId === 'openai.chat-completions'
    && group.targetOperationId !== undefined && group.deploymentIds.length === 1 && continues(group.deploymentIds[0]!, group.targetOperationId))!;
  const deployment = base.tenantConfiguration.deployments.find((entry) => entry.deploymentId === template.deploymentIds[0])!;
  const endpoint = base.catalogue.endpoints.find((entry) => entry.endpointId === deployment.endpointId)!;
  const twinEndpointId = `${endpoint.providerApiId}--${MIXED_GROUP_ID}`;
  const twinDeploymentId = `${twinEndpointId}--default`;
  // An invented Messages Group served over the Anthropic wire on a
  // continuation domain the Engine has no replay table entry for: an invented
  // twin of an Anthropic-served Messages member whose manifest declares it.
  const nativeMessages = base.tenantConfiguration.deploymentGroups.find((group) => group.enabled && group.clientDialectId === 'anthropic.messages' && group.deploymentIds.length === 1
    && base.tenantConfiguration.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!.continuationPolicies.some((policy) => policy.continuationDomainId === 'anthropic.messages.conversation'))!;
  const nativeDeployment = base.tenantConfiguration.deployments.find((entry) => entry.deploymentId === nativeMessages.deploymentIds[0])!;
  const nativeEndpoint = base.catalogue.endpoints.find((entry) => entry.endpointId === nativeDeployment.endpointId)!;
  const unlistedEndpointId = `${nativeEndpoint.providerApiId}--${UNLISTED_GROUP_ID}`;
  const unlistedDeploymentId = `${unlistedEndpointId}--default`;
  const adapterId = base.compiled.deployments.find((entry) => entry.deploymentId === nativeDeployment.deploymentId)!.adapterManifestRef.adapterId;
  const adapter = AdapterRegistrySnapshotSchema.parse(reseal('adapter-registry-snapshot.v1', {
    ...base.registries.adapter,
    manifests: base.registries.adapter.manifests.map((manifest) => manifest.adapterId !== adapterId ? manifest : {
      ...manifest, operations: manifest.operations.map((operation) => ({ ...operation, continuationDomainIds: [...operation.continuationDomainIds, UNLISTED_DOMAIN_ID].sort() })),
    }),
  }));
  const unlisted = { ...nativeMessages, groupId: UNLISTED_GROUP_ID, publicModelId: UNLISTED_GROUP_ID, deploymentIds: [unlistedDeploymentId], routing: { ...nativeMessages.routing, fallbackRules: [] } };
  const catalogue = CatalogueArtifactSchema.parse(reseal('catalogue.v1', {
    ...base.catalogue, endpoints: sortedBy([...base.catalogue.endpoints, { ...endpoint, endpointId: twinEndpointId, upstreamModelId: MIXED_GROUP_ID },
      { ...nativeEndpoint, endpointId: unlistedEndpointId, upstreamModelId: UNLISTED_GROUP_ID }], 'endpointId'),
  }));
  const metadata = ModelMetadataArtifactSchema.parse(base.modelMetadata);
  const modelMetadata = ModelMetadataArtifactSchema.parse(reseal('model-metadata.v3', {
    ...metadata, endpoints: sortedBy([...metadata.endpoints, { ...metadata.endpoints.find((entry) => entry.endpointId === endpoint.endpointId)!, endpointId: twinEndpointId },
      { ...metadata.endpoints.find((entry) => entry.endpointId === nativeEndpoint.endpointId)!, endpointId: unlistedEndpointId }], 'endpointId'),
  }));
  const mixed = { ...template, groupId: MIXED_GROUP_ID, publicModelId: MIXED_GROUP_ID, deploymentIds: [deployment.deploymentId, twinDeploymentId],
    routing: { ...template.routing, routingStrategyRef: { routingStrategyId: 'routing.ordered.v1', routingStrategyVersion: '2.0.0' }, maxTotalNativeAttempts: 2 } };
  const memberBindings = (ceiling: ReadonlyMap<string, BehaviorContractBinding>, deploymentIds: readonly string[], operationId: string): readonly BehaviorContractBinding[] => {
    const bound = deploymentIds.map((id) => base.compiled.deployments.find((entry) => entry.deploymentId === (id === twinDeploymentId ? deployment.deploymentId : id === unlistedDeploymentId ? nativeDeployment.deploymentId : id))!
      .operations.find((operation) => operation.operationId === operationId)?.effectiveBehaviorBindings ?? []);
    const common = (id: string) => bound.every((bindings) => bindings.some((entry) => entry.behaviorContractId === id));
    const ids = replayIds.filter((id) => closure(id).every(common)).flatMap(closure);
    return [...new Set(ids)].map((id) => ceiling.get(id)!);
  };
  const tenantConfiguration = TenantConfigurationSchema.parse(reseal('tenant-configuration.v1', {
    ...base.tenantConfiguration,
    providerTenants: base.tenantConfiguration.providerTenants.map((tenant) => ({ ...tenant, enabledEndpointIds: [...tenant.enabledEndpointIds,
      ...(tenant.providerTenantId === deployment.providerTenantId ? [twinEndpointId] : []),
      ...(tenant.providerTenantId === nativeDeployment.providerTenantId ? [unlistedEndpointId] : [])].sort() })),
    deployments: sortedBy([...base.tenantConfiguration.deployments, { ...deployment, deploymentId: twinDeploymentId, endpointId: twinEndpointId },
      { ...nativeDeployment, deploymentId: unlistedDeploymentId, endpointId: unlistedEndpointId,
        continuationPolicies: nativeDeployment.continuationPolicies.map((policy) => ({ ...policy, continuationDomainId: UNLISTED_DOMAIN_ID })) }], 'deploymentId'),
    deploymentGroups: sortedBy([...base.tenantConfiguration.deploymentGroups, mixed, unlisted], 'groupId').map((group) => {
      const ceiling = widened.get(group.projectionContractRef.projectionContractId);
      if (ceiling === undefined) return group;
      const added = memberBindings(ceiling, group.deploymentIds, group.targetOperationId ?? group.operationId)
        .filter((binding) => !group.behaviorSelections.some((entry) => entry.behaviorContractId === binding.behaviorContractId));
      return added.length === 0 ? group : { ...group, behaviorSelections: [...group.behaviorSelections, ...added] };
    }),
  }));
  const input = compileFixtureProviderConfiguration({ catalogue, tenantConfiguration, adapterRegistry: adapter,
    behaviorContractRegistry: base.registries.behaviorContract, projectionContractRegistry: projectionContract,
    routingStrategyRegistry: base.registries.routingStrategy, modelGroupStrategyRegistry: base.registries.modelGroupStrategy!, modelMetadata });
  // The fixture compiler declares the invented twin's upstream in the behavior registry it seals.
  const registries = { ...base.registries, adapter, projectionContract, behaviorContract: declareFixtureUpstreams(catalogue, base.registries.behaviorContract) };
  return { input, composition: { ...testCatalogueRegistries({ registries }, input.deployments), validator: { validate: validateFixtureCompiled } } };
}

const MIXED_GROUP_ID = 'invented-mixed-members';
const UNLISTED_GROUP_ID = 'invented-unlisted-domain';
const UNLISTED_DOMAIN_ID = 'invented.messages.conversation';
const WIDENED = widenedAuthority();
const UNWIDENED = { input: COMPILED_GATEWAY_TEST_INPUT, composition: createCompiledGatewayTestComposition() };

// Groups are chosen from the invented test catalogue by wire traits: the
// public dialect, the serving dialect, and whether their deployments share an
// upstream model. No production name or count is assumed.
const input = WIDENED.input;
type Group = (typeof input.deploymentGroups)[number];
const deploymentOf = (id: string) => input.deployments.find((entry) => entry.deploymentId === id)!;
const upstreamOf = (group: Group) => {
  const deployments = group.deploymentIds.map(deploymentOf);
  return deployments.every((entry) => entry.upstreamModelId === deployments[0]!.upstreamModelId && entry.providerId === deployments[0]!.providerId)
    ? `${deployments[0]!.providerId}/${deployments[0]!.upstreamModelId}` : undefined;
};
const groups = (client: string, served: string) => input.deploymentGroups.filter((group) => group.enabled
  && group.clientDialectId === client && singleWireOperation(group).providerDialectId === served && upstreamOf(group) !== undefined);
const providerOf = (group: Group) => deploymentOf(group.deploymentIds[0]!).providerId;
const binds = (group: Group, capabilityId: string) => group.capabilities.includes(capabilityId);
const dropsForeign = (group: Group) => singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.when.semanticFeatureId === 'operational.foreign-reasoning-replay');

const chatResponses = groups('openai.chat-completions', 'openai.responses').find((group) => binds(group, 'continuation.provider-state'))!;
const messagesResponses = groups('anthropic.messages', 'openai.responses').find((group) => upstreamOf(group) === upstreamOf(chatResponses) && binds(group, 'continuation.provider-state'))!;
const messagesOtherModel = groups('anthropic.messages', 'openai.responses').find((group) => providerOf(group) === providerOf(messagesResponses)
  && upstreamOf(group) !== upstreamOf(messagesResponses))!;
const messagesDropping = groups('anthropic.messages', 'openai.responses').find((group) => providerOf(group) !== providerOf(messagesResponses) && dropsForeign(group))!;
const chatAnthropic = groups('openai.chat-completions', 'anthropic.messages')
  .filter((group) => singleWireOperation(group).fidelityAdmission.requestModes.includes('strict') && group.projectionContract.requestInputOmissions !== undefined && binds(group, 'reasoning.signed-state'));
const [chatClaude, chatOtherClaude] = [chatAnthropic[0]!, chatAnthropic.find((group) => upstreamOf(group) !== upstreamOf(chatAnthropic[0]!))!];
const messagesClaude = groups('anthropic.messages', 'anthropic.messages').find((group) => upstreamOf(group) === upstreamOf(chatClaude))!;
for (const group of [chatResponses, messagesResponses, messagesOtherModel, messagesDropping, chatClaude, chatOtherClaude, messagesClaude]) assert.ok(group);

const CIPHERTEXT = 'invented-ciphertext-λ"\\';
const SIGNATURE = 'aW52ZW50ZWQtc2lnbmF0dXJl';

function responsesTurn(id: string) {
  const reasoning = { type: 'reasoning', id: 'rs_invented', summary: [{ type: 'summary_text', text: 'Invented plan.' }], encrypted_content: CIPHERTEXT };
  const message = { type: 'message', id: 'msg_invented', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Invented answer.', annotations: [] }] };
  const response = { id, object: 'response', created_at: 1, model: 'invented-upstream', status: 'completed', output: [reasoning, message], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: reasoning.id, summary: [] } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: reasoning.id, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: reasoning.id, summary_index: 0, delta: 'Invented plan.' },
    { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: reasoning.id, summary_index: 0, text: 'Invented plan.' },
    { type: 'response.reasoning_summary_part.done', output_index: 0, item_id: reasoning.id, summary_index: 0, part: { type: 'summary_text', text: 'Invented plan.' } },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: { ...message, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 1, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 1, item_id: message.id, content_index: 0, delta: 'Invented answer.', logprobs: [] },
    { type: 'response.output_text.done', output_index: 1, item_id: message.id, content_index: 0, text: 'Invented answer.', logprobs: [] },
    { type: 'response.content_part.done', output_index: 1, item_id: message.id, content_index: 0, part: message.content[0] },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.completed', response },
  ].map((event, sequence) => ({ ...event, sequence_number: sequence }));
  return { response, sse: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') };
}

/** `thoughtLast` puts the signed thinking after the text. */
function anthropicTurn(signature: string, thoughtLast = false) {
  const [thoughtAt, textAt] = thoughtLast ? [1, 0] : [0, 1];
  const thinking = { type: 'thinking', thinking: 'Invented thought.', signature };
  const text = { type: 'text', text: 'Invented answer.' };
  const message = {
    id: 'msg_invented', type: 'message', role: 'assistant', model: 'invented-upstream',
    content: thoughtLast ? [text, thinking] : [thinking, text],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 },
  };
  const thought = [
    { type: 'content_block_start', index: thoughtAt, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: thoughtAt, delta: { type: 'thinking_delta', thinking: 'Invented thought.' } },
    { type: 'content_block_delta', index: thoughtAt, delta: { type: 'signature_delta', signature } },
    { type: 'content_block_stop', index: thoughtAt },
  ];
  const answer = [
    { type: 'content_block_start', index: textAt, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: textAt, delta: { type: 'text_delta', text: 'Invented answer.' } },
    { type: 'content_block_stop', index: textAt },
  ];
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
    ...(thoughtLast ? [...answer, ...thought] : [...thought, ...answer]),
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return { response: message, sse: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') };
}

function gateway(authority: { input: CompiledProviderConfiguration; composition: CompileCompiledGroupsOptions } = WIDENED, signature = SIGNATURE, thoughtLast = false) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (destination, init) => {
    const path = new URL(String(destination)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    const turn = path.endsWith('/responses') ? responsesTurn(`resp_${calls.length}`) : anthropicTurn(signature, thoughtLast);
    return body.stream === true
      ? new Response(turn.sse, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(turn.response);
  };
  const env = { TOKEDEX_VERIFIER_ROOT: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' };
  const { app, runtime } = createCompiledGatewayApp({
    tenantId: authority.input.tenantId,
    compiled: { input: authority.input, composition: authority.composition, ports: { authentication: testStaticAuthentication(), continuationStore: createInMemoryContinuationLeaseStore(), fetchImpl } },
    bindings: [compiledOpenAiChatBinding(), compiledAnthropicMessagesBinding(), compiledResponsesBinding()],
    authEnv: env,
    auth: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } },
  });
  const post = async (group: Group, body: Record<string, unknown>, policy = 'strict') => {
    const response = await app.request(group.clientDialectId === 'anthropic.messages' ? '/v1/messages' : '/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer master', 'content-type': 'application/json', 'x-tokedex-fidelity-policy': policy },
      body: JSON.stringify({ model: group.publicModelId, max_tokens: 64, ...body }),
    });
    const wire = await response.text();
    return { response, wire };
  };
  return { calls, post, close: () => runtime.close() };
}

const dataFrames = (wire: string) => wire.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);

function report(response: Response, wire: string, stream: boolean): { fidelity?: string; degradations: { code: string }[] } {
  const header = JSON.parse(response.headers.get('x-tokedex-fidelity-v1') ?? 'null') as { fidelity?: string; degradations: { code: string }[] } | null;
  if (!stream) return header ?? { degradations: [] };
  const terminal = dataFrames(wire).map((frame) => frame['x-tokedex-fidelity-v1']).filter((value) => value !== undefined).at(-1) as typeof header;
  return terminal ?? header ?? { degradations: [] };
}

/** The assistant message a Chat client would echo, from a buffered body or the accumulated stream. */
function chatAssistant(wire: string, stream: boolean): Record<string, unknown> {
  if (!stream) return (JSON.parse(wire) as { choices: { message: Record<string, unknown> }[] }).choices[0]!.message;
  const deltas = dataFrames(wire).flatMap((frame) => (frame['choices'] as { delta: Record<string, unknown> }[]).map((choice) => choice.delta));
  const reasoning = deltas.map((delta) => delta['reasoning_content'] ?? '').join('');
  return {
    role: 'assistant', content: deltas.map((delta) => delta['content'] ?? '').join(''),
    ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
    reasoning_details: deltas.flatMap((delta) => (delta['reasoning_details'] as unknown[] | undefined) ?? []),
  };
}

/** The assistant turn a Messages client would echo. */
function messagesAssistant(wire: string, stream: boolean): Record<string, unknown> {
  if (!stream) return { role: 'assistant', content: (JSON.parse(wire) as { content: unknown[] }).content };
  const blocks: Record<string, unknown>[] = [];
  for (const frame of dataFrames(wire)) {
    if (frame['type'] === 'content_block_start') blocks[frame['index'] as number] = { ...(frame['content_block'] as object) };
    if (frame['type'] !== 'content_block_delta') continue;
    const block = blocks[frame['index'] as number]!;
    const delta = frame['delta'] as Record<string, string>;
    if (delta['type'] === 'thinking_delta') block['thinking'] = `${block['thinking'] as string}${delta['thinking']}`;
    if (delta['type'] === 'signature_delta') block['signature'] = `${block['signature'] as string}${delta['signature']}`;
    if (delta['type'] === 'text_delta') block['text'] = `${block['text'] as string}${delta['text']}`;
  }
  return { role: 'assistant', content: blocks.map(({ citations: _citations, ...block }) => block) };
}

const user = { role: 'user', content: 'Invented question.' };
const next = { role: 'user', content: 'Invented follow-up.' };

for (const stream of [false, true]) for (const policy of ['strict', 'best_effort']) test(`Chat never moves signed thinking the next turn must return in place (stream=${stream}, ${policy})`, async () => {
  const host = gateway(WIDENED, SIGNATURE, true);
  try {
    const turn = await host.post(chatClaude, { stream, messages: [user] }, policy);
    assert.equal(turn.response.status, stream ? 200 : 422, turn.wire);
    assert.match(turn.wire, /losing required state/u);
    assert.equal(host.calls.length, 1, 'the provider is not asked again');
  } finally { await host.close(); }
});

for (const stream of [false, true]) test(`Chat on a Responses Group carries encrypted reasoning back to the same model (stream=${stream})`, async () => {
  const host = gateway();
  try {
    const first = await host.post(chatResponses, { stream, messages: [user] });
    assert.equal(first.response.status, 200, first.wire);
    assert.deepEqual(report(first.response, first.wire, stream).degradations, [], 'nothing is lost, so nothing is disclosed');
    const assistant = chatAssistant(first.wire, stream);
    const deployment = deploymentOf(chatResponses.deploymentIds[0]!);
    const tokedex = { provider: deployment.providerId, continuation_domain: singleWireOperation(chatResponses).continuationDomainId, model: deployment.upstreamModelId };
    assert.deepEqual(assistant['reasoning_details'], [
      { type: 'reasoning.summary', id: 'rs_invented', format: 'openai-responses-v1', summary: 'Invented plan.', index: 0, tokedex },
      { type: 'reasoning.encrypted', id: 'rs_invented', format: 'openai-responses-v1', data: CIPHERTEXT, index: 1, tokedex },
    ]);
    assert.equal(assistant['reasoning_content'], 'Invented plan.');
    const second = await host.post(chatResponses, { stream, messages: [user, assistant, next] });
    assert.equal(second.response.status, 200, second.wire);
    assert.deepEqual(report(second.response, second.wire, stream).degradations, []);
    assert.equal(host.calls.length, 2);
    const replayed = (host.calls[1]!.body['input'] as Record<string, unknown>[]).find((item) => item['type'] === 'reasoning');
    assert.deepEqual(replayed, { type: 'reasoning', id: 'rs_invented', summary: [{ type: 'summary_text', text: 'Invented plan.' }], encrypted_content: CIPHERTEXT });
  } finally { await host.close(); }
});

for (const stream of [false, true]) test(`Chat on an Anthropic Group carries the thinking signature back to the same model (stream=${stream})`, async () => {
  const host = gateway();
  try {
    const first = await host.post(chatClaude, { stream, messages: [user] });
    assert.equal(first.response.status, 200, first.wire);
    assert.deepEqual(report(first.response, first.wire, stream).degradations, []);
    const assistant = chatAssistant(first.wire, stream);
    assert.deepEqual((assistant['reasoning_details'] as Record<string, unknown>[]).map(({ tokedex: _tag, ...detail }) => detail), [
      { type: 'reasoning.text', format: 'anthropic-claude-v1', text: 'Invented thought.', signature: SIGNATURE, index: 0 },
    ]);
    const second = await host.post(chatClaude, { stream, messages: [user, assistant, next] });
    assert.equal(second.response.status, 200, second.wire);
    assert.deepEqual(report(second.response, second.wire, stream).degradations, []);
    const history = host.calls[1]!.body['messages'] as { role: string; content: unknown }[];
    assert.deepEqual(history.find((message) => message.role === 'assistant')?.content, [
      { type: 'thinking', thinking: 'Invented thought.', signature: SIGNATURE },
      { type: 'text', text: 'Invented answer.' },
    ]);
  } finally { await host.close(); }
});

for (const stream of [false, true]) test(`Messages on a Responses Group carries encrypted reasoning in the thinking signature (stream=${stream})`, async () => {
  const host = gateway();
  try {
    const first = await host.post(messagesResponses, { stream, messages: [user] });
    assert.equal(first.response.status, 200, first.wire);
    assert.deepEqual(report(first.response, first.wire, stream).degradations, []);
    const assistant = messagesAssistant(first.wire, stream);
    const thinking = (assistant['content'] as Record<string, string>[])[0]!;
    assert.equal(thinking['type'], 'thinking');
    assert.equal(thinking['thinking'], 'Invented plan.');
    assert.match(thinking['signature']!, /^tokedex\.openai-reasoning\.v1:/u);
    const second = await host.post(messagesResponses, { stream, messages: [user, assistant, next] });
    assert.equal(second.response.status, 200, second.wire);
    assert.deepEqual(report(second.response, second.wire, stream).degradations, []);
    const replayed = (host.calls[1]!.body['input'] as Record<string, unknown>[]).find((item) => item['type'] === 'reasoning');
    assert.deepEqual(replayed, { type: 'reasoning', id: 'rs_invented', summary: [{ type: 'summary_text', text: 'Invented plan.' }], encrypted_content: CIPHERTEXT });
  } finally { await host.close(); }
});


test('Messages refuses or drops carried encrypted reasoning for another model or provider', async () => {
  const host = gateway();
  try {
    const assistant = messagesAssistant((await host.post(messagesResponses, { messages: [user] })).wire, false);
    const refused = await host.post(messagesOtherModel, { messages: [user, assistant, next] });
    assert.equal(refused.response.status, 422, refused.wire);
    assert.equal(host.calls.length, 1, 'refused before any upstream call');
    const dropped = await host.post(messagesDropping, { messages: [user, assistant, next] }, 'best_effort');
    assert.equal(dropped.response.status, 200, dropped.wire);
    assert.deepEqual(report(dropped.response, dropped.wire, false).degradations.map((entry) => entry.code),
      [singleWireOperation(messagesDropping).fidelityAdmission.degradationDecisions.find((decision) => decision.when.semanticFeatureId === 'operational.foreign-reasoning-replay')!.resultContract.reportCode]);
    assert.doesNotMatch(JSON.stringify(host.calls.at(-1)!.body), /invented-ciphertext/u);
  } finally { await host.close(); }
});



// The same Groups in the unwidened authority, whose Chat and Messages ceilings
// are shaped as production's are: they admit no carried replay state back.
const unwidened = (group: Group) => UNWIDENED.input.deploymentGroups.find((entry) => entry.groupId === group.groupId)!;

for (const stream of [false, true]) test(`an unwidened Group omits and discloses exactly as before (stream=${stream})`, async () => {
  const host = gateway(UNWIDENED);
  try {
    for (const [group, code] of [
      [unwidened(chatResponses), 'provider.degradation.response.encrypted_reasoning_omitted'],
      [unwidened(messagesResponses), 'provider.degradation.response.encrypted_reasoning_omitted'],
      [unwidened(chatClaude), 'provider.degradation.anthropic.thinking_signature_omitted'],
    ] as const) {
      assert.equal(group.capabilities.some((capability) => capability === 'continuation.provider-state' || capability === 'reasoning.signed-state'), false);
      const turn = await host.post(group, { stream, messages: [user] });
      assert.equal(turn.response.status, 200, turn.wire);
      const disclosed = report(turn.response, turn.wire, stream);
      assert.equal(disclosed.fidelity, 'lossy_transform');
      assert.deepEqual(disclosed.degradations.map((entry) => entry.code), [code]);
      assert.doesNotMatch(turn.wire, /reasoning_details|tokedex\.openai-reasoning|invented-ciphertext|aW52ZW50ZWQtc2lnbmF0dXJl/u);
    }
  } finally { await host.close(); }
});



for (const authority of ['widened', 'unwidened'] as const) for (const stream of [false, true]) {
  test(`native Messages thinking signatures round-trip to the same Claude model unchanged (${authority}, stream=${stream})`, async () => {
    const host = gateway(authority === 'widened' ? WIDENED : UNWIDENED);
    try {
      const first = await host.post(messagesClaude, { stream, messages: [user] });
      assert.equal(first.response.status, 200, first.wire);
      assert.deepEqual(report(first.response, first.wire, stream).degradations, []);
      const assistant = messagesAssistant(first.wire, stream);
      assert.deepEqual((assistant['content'] as Record<string, unknown>[])[0], { type: 'thinking', thinking: 'Invented thought.', signature: SIGNATURE });
      const second = await host.post(messagesClaude, { stream, messages: [user, assistant, next] });
      assert.equal(second.response.status, 200, second.wire);
      const history = host.calls[1]!.body['messages'] as { role: string; content: unknown }[];
      assert.deepEqual(history.find((message) => message.role === 'assistant')?.content, [
        { type: 'thinking', thinking: 'Invented thought.', signature: SIGNATURE },
        { type: 'text', text: 'Invented answer.' },
      ]);
    } finally { await host.close(); }
  });
}


for (const stream of [false, true]) test(`a widened Group whose members serve different models omits and discloses as before (stream=${stream})`, async () => {
  const mixed = input.deploymentGroups.find((group) => group.groupId === MIXED_GROUP_ID)!;
  assert.equal(upstreamOf(mixed), undefined);
  assert.ok(binds(mixed, 'continuation.provider-state'), 'the Group admits the replay its members bind');
  const host = gateway();
  try {
    const turn = await host.post(mixed, { stream, messages: [user] });
    assert.equal(turn.response.status, 200, turn.wire);
    const disclosed = report(turn.response, turn.wire, stream);
    assert.equal(disclosed.fidelity, 'lossy_transform');
    assert.deepEqual(disclosed.degradations.map((entry) => entry.code), ['provider.degradation.response.encrypted_reasoning_omitted']);
    assert.doesNotMatch(turn.wire, /reasoning_details|invented-ciphertext/u);
  } finally { await host.close(); }
});


test('a router envelope never reaches an Anthropic-wire target on a continuation domain without a replay table entry', async () => {
  const group = input.deploymentGroups.find((entry) => entry.groupId === UNLISTED_GROUP_ID)!;
  assert.equal(singleWireOperation(group).providerDialectId, 'anthropic.messages');
  assert.equal(singleWireOperation(group).continuationDomainId, UNLISTED_DOMAIN_ID);
  const envelope = `tokedex.openai-reasoning.v1:${JSON.stringify({ ...{ provider: providerOf(messagesResponses), continuationDomain: singleWireOperation(messagesResponses).continuationDomainId, model: deploymentOf(messagesResponses.deploymentIds[0]!).upstreamModelId }, itemId: 'rs_invented', encryptedContent: CIPHERTEXT })}`;
  const lookalike = 'tokedex.openai-reasoning.v1:{"model":"looks-routed"}';
  const turn = (signature: string) => ({ messages: [user, { role: 'assistant', content: [{ type: 'thinking', thinking: 'Invented thought.', signature }, { type: 'text', text: 'Invented answer.' }] }, next] });
  const host = gateway();
  try {
    for (const policy of ['strict', 'best_effort']) {
      // Bare signatures identify Claude history, even on an unlisted Messages domain.
      for (const signature of [envelope, 'tokedex.openai-reasoning.v1:{}', SIGNATURE]) {
        const calls = host.calls.length;
        const foreign = await host.post(group, turn(signature), policy);
        if (policy === 'strict') {
          assert.equal(foreign.response.status, 422, foreign.wire);
          assert.match(foreign.wire, /losing required state: \$\.input; .*cannot replay reasoning state from another provider or model/u);
          assert.equal(host.calls.length, calls, 'refused before dispatch');
          continue;
        }
        assert.equal(foreign.response.status, 200, foreign.wire);
        assert.deepEqual(report(foreign.response, foreign.wire, false).degradations.map((entry) => entry.code), ['provider.degradation.anthropic.foreign_reasoning_state_dropped']);
        assert.deepEqual(host.calls.at(-1)?.body['messages'], [user, { role: 'assistant', content: [{ type: 'text', text: 'Invented answer.' }] }, next]);
      }
      for (const native of [SIGNATURE, lookalike]) {
        const issuer = gateway(WIDENED, native);
        try {
          const first = await issuer.post(group, { messages: [user] }, policy);
          assert.equal(first.response.status, 200, first.wire);
          const assistant = messagesAssistant(first.wire, false);
          const sent = (assistant['content'] as Record<string, unknown>[])[0]!['signature'];
          assert.equal(sent, `tokedex.messages-thinking.v1:${JSON.stringify({
            provider: providerOf(group), continuationDomain: UNLISTED_DOMAIN_ID, model: group.canonicalModelId, kind: 'anthropic.thinking', bytes: native,
          })}`);
          const served = await issuer.post(group, { messages: [user, assistant, next] }, policy);
          assert.equal(served.response.status, 200, served.wire);
          assert.deepEqual(issuer.calls[1]!.body['messages'], turn(native).messages);
        } finally { await issuer.close(); }
      }
    }
  } finally { await host.close(); }
});
