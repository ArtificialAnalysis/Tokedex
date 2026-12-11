import { ANTHROPIC_MESSAGES_PROFILE } from '@tokedex/codecs/anthropic';
import type { RouterErrorData } from '@tokedex/core';
import type { CanonicalResponse } from '@tokedex/core/ir';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { GatewayError, createInMemoryResponseContinuationStore } from '@tokedex/engine';
import { compileProviderConfiguration, sealArtifact } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { productionCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { createEngineClient } from '../serving/client.fixtures.js';

// Invented public addresses and routing inventory, compiled against the exact
// installed model contracts. Every native dialect and Chat projection must remain reachable.
function fixture(compatibleMessages = false) {
  const source = productionCatalogue();
  const { registries } = source;
  const contracts = registries.behaviorContract.behaviorContracts;
  const fallbackContracts = new Set(contracts.filter((row) => row.capabilityId.startsWith('routing.provider-managed-fallback.')).map((row) => row.behaviorContractId));
  const functionContracts = new Set(contracts.filter((row) => row.capabilityId === 'tools.function-roundtrip').map((row) => row.behaviorContractId));
  const strategy = registries.routingStrategy.strategies.find((row) => row.routingStrategyId === 'routing.single.v1')!;
  const projections = registries.projectionContract.contracts.filter((row) =>
    row.clientDialectId === row.nativeProtocolId && row.semanticOperationId !== 'countTokens');
  const entries = projections.map((projection, index) => {
    const ceiling = new Set(projection.behaviorCeiling.map((row) => row.behaviorContractId));
    // The native Messages fixture also resumes a function call across clients.
    const needsFunctionRoundtrip = projection.nativeProtocolId === 'anthropic.messages' && !compatibleMessages;
    const deployment = source.compiled.deployments.find((row) => row.operations.some((operation) =>
      operation.providerDialectId === projection.nativeProtocolId && operation.nativeOperationId === projection.nativeOperationId
      && operation.effectiveBehaviorBindings.every((binding) => !fallbackContracts.has(binding.behaviorContractId))
      && (!needsFunctionRoundtrip || operation.effectiveBehaviorBindings.some(({ behaviorContractId }) => ceiling.has(behaviorContractId) && functionContracts.has(behaviorContractId))))
      && (!compatibleMessages || projection.nativeProtocolId !== 'anthropic.messages' || row.providerId !== ANTHROPIC_MESSAGES_PROFILE.provider)
      && row.credentialResolverRef.kind === 'environment'
      && (Object.keys(row.slotResolverRefs ?? {}).length === 0 || (compatibleMessages && projection.nativeProtocolId === 'anthropic.messages'
        && row.operations.some((operation) => operation.authProfile?.type === 'api-key'))))!;
    assert.ok(deployment, `installed native projection ${projection.projectionContractId} needs an executable fixture`);
    const authored = source.tenantConfiguration.deployments.find((row) => row.deploymentId === deployment.deploymentId)!;
    const operation = deployment.operations.find((row) => row.nativeOperationId === projection.nativeOperationId)!;
    return { projection, authored, providerId: deployment.providerId, model: `fixture-model-${index}`, upstream: deployment.wireModelId ?? deployment.upstreamModelId, id: `fixture-deployment-${index}`, bindings: operation.effectiveBehaviorBindings.filter((row) => ceiling.has(row.behaviorContractId)) };
  });
  assert.deepEqual(new Set(entries.map(({ projection }) => projection.clientDialectId)), new Set(['openai.responses', 'openai.chat-completions', 'anthropic.messages', 'google.generate-content']));
  const withoutSeal = <T extends { revision: string; contentDigest: string }>(value: T) => {
    const { revision: _revision, contentDigest: _digest, ...body } = value;
    return body;
  };
  const { modelGroups: _modelGroups, ...tenant } = withoutSeal(source.tenantConfiguration);
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    ...tenant,
    deployments: entries.map(({ authored, id }) => ({ ...authored, deploymentId: id })),
    deploymentGroups: entries.map(({ projection, id, model, bindings }) => ({
      groupId: id, publicModelId: model, clientDialectId: projection.clientDialectId, enabled: true, discovery: { listed: true },
      projectionContractRef: { projectionContractId: projection.projectionContractId, projectionContractVersion: projection.projectionContractVersion },
      deploymentIds: [id], operationId: projection.semanticOperationId, ...(projection.semanticOperationId === 'responses' ? {} : { targetOperationId: 'chat.completions' }), behaviorSelections: bindings,
      routing: { routingStrategyRef: { routingStrategyId: strategy.routingStrategyId, routingStrategyVersion: strategy.routingStrategyVersion }, maxTotalNativeAttempts: 1, withinGroupRetryableFailureClasses: [], fallbackRules: [] },
    })),
  });
  return { entries, authority: compileProviderConfiguration({ catalogue: source.catalogue, tenantConfiguration, adapterRegistry: registries.adapter, behaviorContractRegistry: registries.behaviorContract, projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy, modelGroupStrategyRegistry: registries.modelGroupStrategy }) };
}

const frame = (value: unknown, event?: string) => `${event === undefined ? '' : `event: ${event}\n`}data: ${JSON.stringify(value)}\n\n`;
const responseText = (response: CanonicalResponse) => response.output.flatMap((item) => item.type === 'message' && Array.isArray(item.content) ? item.content.flatMap((part) => part.type === 'output_text' ? [part.text] : []) : []).join('');
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

function reply(dialect: string, model: string, stream: boolean): Response {
  const usage = { input_tokens: 3, output_tokens: 2 };
  if (dialect === 'anthropic.messages') {
    const message = { id: 'fixture-message', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage };
    return stream ? new Response([
      frame({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start'),
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } }, 'content_block_delta'),
      frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, 'message_delta'), frame({ type: 'message_stop' }, 'message_stop'),
    ].join(''), { headers: { 'content-type': 'text/event-stream' } }) : Response.json(message);
  }
  if (dialect === 'google.generate-content') {
    const result = { responseId: 'fixture-google', modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ready' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } };
    return stream ? new Response(frame(result), { headers: { 'content-type': 'text/event-stream' } }) : Response.json(result);
  }
  if (dialect === 'openai.responses') {
    const result = { id: 'fixture-response', object: 'response', created_at: 1, model, status: 'completed', output: [{ type: 'message', id: 'fixture-item', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ready', annotations: [] }] }], usage: { ...usage, total_tokens: 5 } };
    const item = result.output[0]!;
    const event = (value: Record<string, unknown>, type: string) => frame({ response_id: result.id, ...value }, type);
    return stream ? new Response([
      event({ type: 'response.created', sequence_number: 0, response: { ...result, status: 'in_progress', output: [], usage: null } }, 'response.created'),
      event({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, status: 'in_progress', content: [] } }, 'response.output_item.added'),
      event({ type: 'response.content_part.added', sequence_number: 2, output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }, 'response.content_part.added'),
      event({ type: 'response.output_text.delta', sequence_number: 3, output_index: 0, item_id: item.id, content_index: 0, delta: 'ready', logprobs: [] }, 'response.output_text.delta'),
      event({ type: 'response.output_text.done', sequence_number: 4, output_index: 0, item_id: item.id, content_index: 0, text: 'ready', logprobs: [] }, 'response.output_text.done'),
      event({ type: 'response.content_part.done', sequence_number: 5, output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] }, 'response.content_part.done'),
      event({ type: 'response.output_item.done', sequence_number: 6, output_index: 0, item }, 'response.output_item.done'),
      event({ type: 'response.completed', sequence_number: 7, response: result }, 'response.completed'),
    ].join(''), { headers: { 'content-type': 'text/event-stream' } }) : Response.json(result);
  }
  const base = { id: 'fixture-chat', created: 1, model };
  return stream ? new Response([
    frame({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }] }),
    frame({ ...base, object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), 'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } }) : Response.json({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
}

describe('EngineClient native dialect and Chat projection selection', () => {
  const { entries, authority } = fixture();
  for (const entry of entries) for (const operation of ['responses.create', 'responses.stream', 'chat.create', 'chat.stream'] as const) {
    it(`${operation} serves ${entry.projection.projectionContractId}`, async () => {
      const sent: Request[] = [];
      const fetchStub: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        sent.push(request.clone());
        return reply(entry.projection.nativeProtocolId, entry.upstream, operation.endsWith('.stream'));
      };
      const router = createEngineClient({ authority, credentials: () => 'obvious-fixture-key', fetch: fetchStub });
      let text = '';
      if (operation === 'responses.create') {
        const response = await router.respond({ model: entry.model, input: 'Reply ready.', maxOutputTokens: 128, store: false });
        assert.equal(response.status, 'completed');
        assert.equal(response.provider, entry.providerId);
        text = responseText(response);
      } else if (operation === 'responses.stream') {
        const events = [];
        for await (const event of router.streamResponse({ model: entry.model, input: 'Reply ready.', maxOutputTokens: 128, store: false })) events.push(event);
        const terminal = events.flatMap((event) => event.type === 'response.completed' && event.response !== undefined ? [event.response] : []);
        assert.equal(terminal.length, 1);
        assert.equal(terminal[0]!.provider, entry.providerId);
        text = responseText(terminal[0]!);
      } else if (operation === 'chat.create') text = (await router.chat({ model: entry.model, messages: [{ role: 'user', content: 'Reply ready.' }], maxOutputTokens: 128 })).text;
      else for await (const event of router.streamChat({ model: entry.model, messages: [{ role: 'user', content: 'Reply ready.' }], maxOutputTokens: 128 })) text += event.text ?? '';
      assert.equal(text, 'ready');
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.method, 'POST');
      const body = await sent[0]!.json() as Record<string, unknown>;
      if (entry.projection.nativeProtocolId === 'google.generate-content') assert.ok(decodeURIComponent(sent[0]!.url).includes(`/models/${entry.upstream}:`));
      else assert.equal(body['model'], entry.upstream);
    });
  }

  const compatible = fixture(true);
  const compatibleMessages = compatible.entries.find((entry) => entry.projection.clientDialectId === 'anthropic.messages')!;
  for (const streamed of [false, true]) it(`compiled Messages response metadata names the selected route provider, stream=${streamed}`, async () => {
    let dispatches = 0;
    const router = createEngineClient({ authority: compatible.authority, credentials: () => 'obvious-fixture-key', fetch: async () => {
      dispatches++;
      return reply('anthropic.messages', compatibleMessages.upstream, streamed);
    } });
    const input = { model: compatibleMessages.model, input: 'Reply ready.', maxOutputTokens: 128, store: false };
    const response = streamed
      ? (await collect(router.streamResponse(input))).flatMap((event) => event.type === 'response.completed' && event.response !== undefined ? [event.response] : [])[0]!
      : await router.respond(input);
    assert.equal(response.provider, compatibleMessages.providerId);
    assert.equal(responseText(response), 'ready');
    assert.equal(dispatches, 1);
  });

  for (const streamed of [false, true]) for (const kind of ['Provider', 'Network'] as const) it(`compiled Messages failure metadata names the selected route provider, stream=${streamed}, kind=${kind}`, async () => {
    const failures: RouterErrorData[] = [];
    let dispatches = 0;
    const router = createEngineClient({ authority: compatible.authority, credentials: () => 'obvious-fixture-key', observer(event) {
      if (event.stage === 'error') failures.push(event.error);
    }, fetch: async () => {
      dispatches++;
      if (kind === 'Network') throw new Error('fixture transport failed');
      return Response.json({ error: { type: 'invalid_request_error', message: 'fixture input rejected' } }, { status: 400 });
    } });
    const input = { model: compatibleMessages.model, input: 'Reply ready.', maxOutputTokens: 128, store: false };
    await assert.rejects(streamed ? collect(router.streamResponse(input)) : router.respond(input));
    assert.equal(dispatches, 1);
    assert.equal(failures.length, 1);
    const failure = failures[0]!;
    assert.equal(failure.kind, kind);
    assert.ok(failure.kind === 'Provider' || failure.kind === 'Network');
    assert.equal(failure.provider, compatibleMessages.providerId);
  });

  const messages = entries.find((entry) => entry.projection.clientDialectId === 'anthropic.messages')!;
  const missingHistory = (error: unknown) => error instanceof GatewayError && error.kind === 'PreviousResponseNotFound';
  for (const streamed of [false, true]) it(`Responses native Messages storage preserves history and isolates owners and revisions, stream=${streamed}`, async () => {
    const sent: Record<string, unknown>[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      sent.push(JSON.parse(init!.body as string) as Record<string, unknown>);
      return reply('anthropic.messages', messages.upstream, streamed);
    };
    const store = createInMemoryResponseContinuationStore();
    const leaseStore = createInMemoryContinuationLeaseStore();
    const options = { authority, credentials: () => 'obvious-fixture-key', fetch: fetchStub, continuation: { store, leaseStore, ownerKey: 'fixture-owner' } };
    const router = createEngineClient(options);
    const request = { model: messages.model, input: 'First fixture turn.', maxOutputTokens: 128, store: true };
    const first = streamed
      ? (await collect(router.streamResponse(request))).flatMap((event) => event.type === 'response.completed' && event.response !== undefined ? [event.response] : [])[0]!
      : await router.respond(request);
    const followup = { model: messages.model, previousResponseId: first.id, input: 'Second fixture turn.', maxOutputTokens: 128, store: false };
    const foreign = createEngineClient({ ...options, continuation: { store, leaseStore, ownerKey: 'another-owner' } });
    await assert.rejects(foreign.respond(followup), missingHistory);
    const { revision: _revision, contentDigest: _digest, ...body } = authority;
    const changed = sealArtifact('compiled-provider-configuration.v1', { ...body, deploymentGroups: body.deploymentGroups.map((group) => ({ ...group, discovery: { listed: false } })) });
    await assert.rejects(createEngineClient({ ...options, authority: changed }).respond(followup), missingHistory);
    assert.equal(sent.length, 1, 'foreign owners and revisions cannot dispatch stored history');
    const response = streamed
      ? (await collect(router.streamResponse(followup))).flatMap((event) => event.type === 'response.completed' && event.response !== undefined ? [event.response] : [])[0]!
      : await router.respond(followup);
    assert.equal(responseText(response), 'ready');
    assert.equal(sent.length, 2);
    assert.ok(JSON.stringify(sent[1]).includes('First fixture turn.'));
    assert.ok(JSON.stringify(sent[1]).includes('ready'));
    assert.ok(JSON.stringify(sent[1]).includes('Second fixture turn.'));
    assert.equal(sent[1]!['store'], undefined);
    assert.equal(sent[1]!['previous_response_id'], undefined);
  });


});
