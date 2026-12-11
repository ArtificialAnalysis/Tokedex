import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  accumulateModelInvocationStream,
  type CanonicalResponse,
  type CandidateModelStreamEvent,
  type ModelStreamEvent,
  type OutputItem,
} from '@tokedex/core/ir';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { decodeCompiledAnthropicRequest, encodeCompiledAnthropicResponse } from '@tokedex/codecs/anthropic';
import { encodeOpenAiChatPublicResponse } from '@tokedex/codecs/openai-chat';
import { encodePublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import { reviewedValidator } from './compiled-validator.fixtures.js';
import { CompiledGroupEngine } from './compiled-groups.js';
import { stoppedResult, stoppedStream } from './stop-emulation.js';

const RESPONSE_ID = 'response-fixture';
const coordinate = { responseIndex: 0, inputIndex: 0, candidateIndex: 0 } as const;

function response(output: readonly OutputItem[], status: CanonicalResponse['status'] = 'completed'): CanonicalResponse {
  return {
    id: RESPONSE_ID, object: 'response', provider: 'fixture', model: 'fixture-model', createdAt: 1, status, output,
    usage: { inputTokens: 3, outputTokens: 9, totalTokens: 12 }, termination: { reason: 'stop' },
  };
}

function message(id: string, text: string): OutputItem {
  return { type: 'message', role: 'assistant', id, assistantMessageId: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
}

const call: OutputItem = {
  type: 'function_call', id: 'call-item', assistantMessageId: 'assistant', callId: 'call-1', callIdSource: 'provider',
  name: 'lookup', arguments: '{"q":"END"}', status: 'completed',
};

/** A Responses-shaped stream of one text item whose text arrives in `deltas`. */
function textStream(deltas: readonly string[], trailing: readonly OutputItem[] = []): CandidateModelStreamEvent[] {
  return partsStream([deltas], trailing);
}

/** A Responses-shaped stream of one text item with a text part per entry, each arriving in its deltas. */
function partsStream(partDeltas: readonly (readonly string[])[], trailing: readonly OutputItem[] = []): CandidateModelStreamEvent[] {
  const texts = partDeltas.map((deltas) => deltas.join(''));
  const item: OutputItem = { type: 'message', role: 'assistant', id: 'message-item', assistantMessageId: 'assistant', status: 'completed',
    content: texts.map((text) => ({ type: 'output_text' as const, text, annotations: [] })) };
  const added: OutputItem = { type: 'message', role: 'assistant', id: 'message-item', assistantMessageId: 'assistant', status: 'in_progress', content: [] };
  const { usage: _usage, termination: _termination, ...created } = response([], 'in_progress');
  let sequenceNumber = 0;
  const next = () => sequenceNumber++;
  const events: CandidateModelStreamEvent['event'][] = [
    { type: 'response.created', sequenceNumber: next(), responseId: RESPONSE_ID, response: created },
    { type: 'response.output_item.added', sequenceNumber: next(), responseId: RESPONSE_ID, outputIndex: 0, item: added },
  ];
  for (const [contentIndex, deltas] of partDeltas.entries()) {
    const base = { responseId: RESPONSE_ID, itemId: 'message-item', outputIndex: 0, contentIndex };
    const text = texts[contentIndex]!;
    events.push(
      { ...base, type: 'response.content_part.added', sequenceNumber: next(), part: { type: 'output_text', text: '', annotations: [] } },
      ...deltas.map((delta) => ({ ...base, type: 'response.output_text.delta' as const, sequenceNumber: next(), delta })),
      { ...base, type: 'response.output_text.done', sequenceNumber: next(), text },
      { ...base, type: 'response.content_part.done', sequenceNumber: next(), part: { type: 'output_text', text, annotations: [] } },
    );
  }
  events.push({ type: 'response.output_item.done', sequenceNumber: next(), responseId: RESPONSE_ID, outputIndex: 0, item });
  for (const [index, entry] of trailing.entries()) {
    events.push(
      { type: 'response.output_item.added', sequenceNumber: next(), responseId: RESPONSE_ID, outputIndex: 1 + index, item: entry },
      { type: 'response.output_item.done', sequenceNumber: next(), responseId: RESPONSE_ID, outputIndex: 1 + index, item: entry },
    );
  }
  events.push({ type: 'response.completed', sequenceNumber: 100, responseId: RESPONSE_ID, response: response([item, ...trailing]) });
  return events.map((event) => ({ ...coordinate, event }) as CandidateModelStreamEvent);
}

/** The source as an iterator that records whether the consumer closed it early. */
function upstream(events: readonly ModelStreamEvent[]) {
  const state = { closed: false, pulled: 0 };
  async function* source(): AsyncGenerator<ModelStreamEvent> {
    try {
      for (const event of events) {
        state.pulled++;
        yield event;
      }
    } finally {
      state.closed = state.pulled < events.length;
    }
  }
  return { source: source(), state };
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function deltas(events: readonly ModelStreamEvent[]): string[] {
  return events.flatMap(({ event }) => event.type === 'response.output_text.delta' ? [event.delta ?? ''] : []);
}

function messageText(value: CanonicalResponse): string {
  const item = value.output[0];
  assert.ok(item?.type === 'message' && typeof item.content !== 'string');
  return item.content.map((part) => part.type === 'output_text' ? part.text : '').join('');
}

describe('stop sequence emulation', () => {
  it('cuts a buffered answer at the earliest match and drops what follows it', () => {
    const result = stoppedResult({
      responses: [response([message('message-item', 'one two END three STOP'), call])], coordinates: [coordinate],
    }, ['STOP', 'END']);
    const [cut] = result.responses;
    assert.equal(messageText(cut!), 'one two ');
    assert.deepEqual(cut!.termination, { reason: 'stop', stopSequence: 'END' });
    assert.equal(cut!.status, 'completed');
    assert.deepEqual(cut!.output.map((item) => item.type), ['message']);
    assert.deepEqual(cut!.usage, { inputTokens: 3, outputTokens: 9, totalTokens: 12 });
  });

  it('leaves a buffered answer without a match untouched', () => {
    const result = { responses: [response([message('message-item', 'nothing to stop'), call])], coordinates: [coordinate] };
    assert.equal(stoppedResult(result, ['END']), result);
  });

  it('streams up to the match, ends the response there and reports the usage the provider bills', async () => {
    const { source, state } = upstream(textStream(['Hello wor', 'ld. END more', ' text'], [call]));
    const events = await collect(stoppedStream(source, ['END']));
    assert.equal(deltas(events).join(''), 'Hello world. ');
    const [accumulated] = accumulateModelInvocationStream(events).responses;
    assert.equal(messageText(accumulated!), 'Hello world. ');
    assert.deepEqual(accumulated!.termination, { reason: 'stop', stopSequence: 'END' });
    assert.deepEqual(accumulated!.output.map((item) => item.type), ['message']);
    assert.ok(!events.some(({ event }) => event.type === 'response.output_item.added' && event.outputIndex > 0));
    assert.equal(events.at(-1)!.event.type, 'response.completed');
    assert.deepEqual(accumulated!.usage, { inputTokens: 3, outputTokens: 9, totalTokens: 12 });
    assert.equal(state.closed, false);
  });

  it('finds a sequence split across deltas without sending its first half', async () => {
    const { source } = upstream(textStream(['abc ST', 'O', 'P def']));
    const events = await collect(stoppedStream(source, ['STOP']));
    assert.deepEqual(deltas(events), ['abc ']);
    const [accumulated] = accumulateModelInvocationStream(events).responses;
    assert.equal(messageText(accumulated!), 'abc ');
    assert.equal(accumulated!.termination?.stopSequence, 'STOP');
  });

  it('cuts a buffered answer at a match that spans two text parts', () => {
    const parts = [{ type: 'output_text' as const, text: 'Hello ST', annotations: [] }, { type: 'output_text' as const, text: 'OP suffix', annotations: [] }];
    const item: OutputItem = { type: 'message', role: 'assistant', id: 'message-item', assistantMessageId: 'assistant', status: 'completed', content: parts };
    const [cut] = stoppedResult({ responses: [response([item, call])], coordinates: [coordinate] }, ['STOP']).responses;
    assert.equal(messageText(cut!), 'Hello ');
    assert.deepEqual(cut!.termination, { reason: 'stop', stopSequence: 'STOP' });
    assert.deepEqual(cut!.output.map((entry) => entry.type), ['message']);
  });

  it('streams up to a match that spans two text parts, holding the first part\'s end until it is known', async () => {
    const { source } = upstream(partsStream([['Hello ST'], ['OP suffix']], [call]));
    const events = await collect(stoppedStream(source, ['STOP']));
    assert.equal(deltas(events).join(''), 'Hello ');
    const [accumulated] = accumulateModelInvocationStream(events).responses;
    assert.equal(messageText(accumulated!), 'Hello ');
    assert.deepEqual(accumulated!.termination, { reason: 'stop', stopSequence: 'STOP' });
    assert.deepEqual(accumulated!.output.map((item) => item.type), ['message']);
    assert.ok(!events.some(({ event }) => event.type === 'response.content_part.added' && event.contentIndex > 0));
  });

  it('sends the next part\'s events once a held part end turns out to begin no match', async () => {
    const { source } = upstream(partsStream([['Hello ST'], ['ART here']], [call]));
    const events = await collect(stoppedStream(source, ['STOP']));
    assert.equal(deltas(events).join(''), 'Hello START here');
    const order = events.map(({ event }) => event.type === 'response.output_text.delta' ? `delta:${event.delta}` : event.type);
    assert.deepEqual(order.slice(order.indexOf('delta:ST'), order.indexOf('delta:ART here') + 1),
      ['delta:ST', 'response.output_text.done', 'response.content_part.done', 'response.content_part.added', 'delta:ART here']);
    const [accumulated] = accumulateModelInvocationStream(events).responses;
    assert.equal(messageText(accumulated!), 'Hello START here');
    assert.deepEqual(accumulated!.termination, { reason: 'stop' });
    assert.deepEqual(accumulated!.output.map((item) => item.type), ['message', 'function_call']);
  });

  it('never splits a character between two sent deltas', async () => {
    const { source } = upstream(textStream(['\u{1F600}x', 'abc']));
    const events = await collect(stoppedStream(source, ['END']));
    assert.deepEqual(deltas(events), ['\u{1F600}x', 'abc']);
    assert.ok(deltas(events).every((delta) => !/\p{Cs}/u.test(delta)));
  });

  it('releases held text when the part ends without a match', async () => {
    const { source, state } = upstream(textStream(['no st', 'op here', ' ST'], [call]));
    const events = await collect(stoppedStream(source, ['STOP']));
    assert.equal(deltas(events).join(''), 'no stop here ST');
    const [accumulated] = accumulateModelInvocationStream(events).responses;
    assert.equal(messageText(accumulated!), 'no stop here ST');
    assert.deepEqual(accumulated!.termination, { reason: 'stop' });
    assert.deepEqual(accumulated!.output.map((item) => item.type), ['message', 'function_call']);
    assert.equal(state.closed, false);
  });
});

// The test catalogue serves one Responses-only model to Chat and Messages callers.
const MODEL = 'fixture/fixture-openai-responses-only';
const ANSWER = 'one two END three';

function responsesEngine() {
  const bodies: Record<string, unknown>[] = [];
  const common = { output_index: 0, item_id: 'msg_1', content_index: 0 };
  const part = { type: 'output_text', text: ANSWER, annotations: [] };
  const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [part] };
  const body = { id: 'resp_native', object: 'response', model: 'fixture-openai-responses-only', created_at: 1, status: 'completed', output: [item], usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 } };
  const events = [
    { type: 'response.created', sequence_number: 0, response: { id: body.id, object: body.object, model: body.model, created_at: 1, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', sequence_number: 2, ...common, part: { ...part, text: '' } },
    ...['one two E', 'ND three'].map((delta, index) => ({ type: 'response.output_text.delta', sequence_number: 3 + index, ...common, delta, logprobs: [] })),
    { type: 'response.output_text.done', sequence_number: 5, ...common, text: ANSWER, logprobs: [] },
    { type: 'response.content_part.done', sequence_number: 6, ...common, part },
    { type: 'response.output_item.done', sequence_number: 7, output_index: 0, item },
    { type: 'response.completed', sequence_number: 8, response: body },
  ];
  const registries = testCatalogueRegistries(testCatalogue());
  const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), {
    adapters: registries.adapters, projections: registries.projections, routingStrategies: registries.routingStrategies,
    modelGroupStrategies: registries.modelGroupStrategies, behaviors: registries.behaviors, validator: reviewedValidator,
  }, {
    authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (_input, init) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(sent);
      return sent['stream'] === true
        ? new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
        : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    },
  });
  return { engine, bodies };
}

describe('stop sequences on a Responses member', () => {
  const context = { ownerKey: 'test-owner' };
  const request = (stream: boolean): CanonicalResponseRequest => ({ model: MODEL, input: 'hello', stop: ['END'], ...(stream ? { stream: true } : {}) });

  it('a Chat caller is answered up to its stop sequence, which never reaches the member', async () => {
    const { engine, bodies } = responsesEngine();
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: MODEL };
    const projected = await engine.respondProjected(address, request(false), context);
    const wire = encodeOpenAiChatPublicResponse(projected.publicResult, { id: 'chatcmpl_public', model: MODEL, created: 1 });
    assert.equal(wire.choices[0]!.message.content, 'one two ');
    assert.equal(wire.choices[0]!.finish_reason, 'stop');
    const frames: string[] = [];
    for await (const packet of engine.streamProjected(address, request(true), context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
    const chunks = frames.flatMap((frame) => frame.split('\n')).filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { choices: { delta: { content?: string }; finish_reason: string | null }[] });
    assert.equal(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? '')).join(''), 'one two ');
    assert.deepEqual(chunks.flatMap((chunk) => chunk.choices.flatMap((choice) => choice.finish_reason ?? [])), ['stop']);
    assert.equal(bodies.length, 2);
    for (const sent of bodies) assert.equal('stop' in sent, false);
  });

  it('a Messages caller is told which stop sequence ended the answer', async () => {
    const { engine, bodies } = responsesEngine();
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: MODEL };
    const messages = (stream: boolean) => decodeCompiledAnthropicRequest({
      model: MODEL, max_tokens: 64, stop_sequences: ['END'], messages: [{ role: 'user', content: 'hello' }], ...(stream ? { stream: true } : {}),
    }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' });
    const projected = await engine.respondProjected(address, messages(false), context);
    const wire = encodeCompiledAnthropicResponse(projected.publicResult, { id: 'msg_public', model: MODEL });
    assert.deepEqual(wire['content'], [{ type: 'text', text: 'one two ' }]);
    assert.equal(wire['stop_reason'], 'stop_sequence');
    assert.equal(wire['stop_sequence'], 'END');
    const frames: string[] = [];
    for await (const packet of engine.streamProjected(address, messages(true), context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
    const delta = JSON.parse(frames.find((frame) => frame.startsWith('event: message_delta'))!.split('data: ')[1]!) as { delta: Record<string, unknown> };
    assert.deepEqual(delta.delta, { stop_reason: 'stop_sequence', stop_sequence: 'END' });
    assert.equal(bodies.length, 2);
    for (const sent of bodies) assert.equal('stop' in sent, false);
  });
});
