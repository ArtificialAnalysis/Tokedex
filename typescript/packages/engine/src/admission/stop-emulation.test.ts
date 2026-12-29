import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import {
  accumulateModelInvocationStream,
  isCandidateModelStreamEvent as isCandidate,
  type CanonicalResponse,
  type CandidateModelStreamEvent,
  type ModelStreamEvent,
  type OutputItem,
} from '@tokedex/core/ir';
import { createInMemoryContinuationLeaseStore, type CanonicalResponseRequest } from '@tokedex/core/ir';
import type { ProviderClient } from '@tokedex/core';
import { analyzeAnthropicRequest, decodeCompiledAnthropicRequest, encodeCompiledAnthropicResponse } from '@tokedex/codecs/anthropic';
import { compiledAnthropicRequestHeaders } from '@tokedex/codecs/internal/anthropic-native';
import { OPENAI_CHAT_PROFILE, createOpenAiChatStreamDecoder, decodeOpenAiChatResponse, encodeOpenAiChatPublicResponse } from '@tokedex/codecs/openai-chat';
import { encodePublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { testStaticAuthentication } from '../compiled-authentication.fixtures.js';
import { reviewedValidator } from '../compiled-validator.fixtures.js';
import { CompiledGroupEngine } from '../compiled-group-engine.js';
import { emulatesStopSequences, stopEmulatingProvider, stoppedResult, stoppedStream } from './stop-emulation.js';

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
  return events.map((event) => ({ ...coordinate, event }));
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

  it('never turns a turn that failed its schema into a finished answer, buffered or streamed', async () => {
    const termination = { reason: 'length', nativeReason: 'schema_enforcement_failed' } as const;
    const failed: CanonicalResponse = { ...response([message('message-item', 'one END two')], 'incomplete'), termination };
    const result = { responses: [failed], coordinates: [coordinate] };
    const buffered = stoppedResult(result, ['END']).responses[0]!;
    assert.deepEqual(buffered.termination, termination);
    assert.ok(!JSON.stringify(buffered.output).includes('END'));
    const events = textStream(['one END two']).map((packet): CandidateModelStreamEvent => packet.event.type === 'response.completed'
      ? { ...packet, event: { ...packet.event, type: 'response.incomplete', response: failed } } : packet);
    const cut = await collect(stoppedStream(upstream(events).source, ['END']));
    assert.equal(deltas(cut).join(''), 'one ');
    const last = cut.at(-1)!.event;
    assert.ok(last.type === 'response.incomplete');
    assert.deepEqual(last.response.termination, termination);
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

  it('cuts each candidate apart, so one candidate\'s text never completes another\'s match and a stop ends only its own', async () => {
    const as = (candidateIndex: number, events: readonly CandidateModelStreamEvent[]) => events.map((packet) => ({ ...packet, candidateIndex }));
    const first = as(0, textStream(['alpha ST', 'ays here']));
    const second = as(1, textStream(['OP beta END', ' gone']));
    // The two candidates' events interleave, as a Chat stream with n=2 sends them.
    const interleaved = first.flatMap((packet, index) => [packet, ...(second[index] === undefined ? [] : [second[index]])]);
    const events = await collect(stoppedStream((async function* () { yield* interleaved; })(), ['STOP', 'END']));
    const of = (candidateIndex: number) => events.filter((packet) => isCandidate(packet) && packet.candidateIndex === candidateIndex);
    assert.equal(deltas(of(0)).join(''), 'alpha STays here');
    assert.equal(deltas(of(1)).join(''), 'OP beta ');
    const completed = (candidateIndex: number) => of(candidateIndex).flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : []);
    assert.deepEqual(completed(0).map((value) => value.termination), [{ reason: 'stop' }]);
    assert.deepEqual(completed(1).map((value) => [messageText(value), value.termination]), [['OP beta ', { reason: 'stop', stopSequence: 'END' }]]);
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

// Replies recorded from reasoning hosts whose native stop matches inside the reasoning and ends the reply before any
// answer. Each was asked without a stop, as an emulated request is sent.
const RECORDED = JSON.parse(readFileSync(new URL('../../../../../conformance/fixtures/stop_in_reasoning_replies.json', import.meta.url), 'utf8')) as {
  readonly prompt: string;
  readonly stop: readonly string[];
  readonly chat: { readonly buffered: Record<string, unknown>; readonly stream: string };
  readonly messages: { readonly buffered: Record<string, unknown>; readonly stream: string };
};

function reasoningHostEngine() {
  const bodies: { readonly url: string; readonly body: Record<string, unknown> }[] = [];
  const registries = testCatalogueRegistries(testCatalogue());
  const engine = new CompiledGroupEngine(testArtifact('compiled.v1.json'), {
    adapters: registries.adapters, projections: registries.projections, routingStrategies: registries.routingStrategies,
    modelGroupStrategies: registries.modelGroupStrategies, behaviors: registries.behaviors, validator: reviewedValidator,
  }, {
    authentication: testStaticAuthentication(),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push({ url, body: sent });
      const recorded = url.includes('/chat/completions') ? RECORDED.chat : RECORDED.messages;
      return sent['stream'] === true
        ? new Response(recorded.stream, { headers: { 'content-type': 'text/event-stream' } })
        : new Response(JSON.stringify(recorded.buffered), { headers: { 'content-type': 'application/json' } });
    },
  });
  return { engine, bodies };
}

describe('stop sequences on a reasoning Chat or Messages member', () => {
  const context = { ownerKey: 'test-owner' };

  it('a Chat caller gets the answer up to the stop, though the reasoning holds it too, and the host never sees it', async () => {
    const { engine, bodies } = reasoningHostEngine();
    const address = { tenantId: 'production', clientDialectId: 'openai.chat-completions', publicModelId: 'fixture/fixture-deepinfra-chat' };
    const request = (stream: boolean): CanonicalResponseRequest => ({ model: address.publicModelId, input: RECORDED.prompt, stop: [...RECORDED.stop], ...(stream ? { stream: true } : {}) });
    const projected = await engine.respondProjected(address, request(false), context);
    const wire = encodeOpenAiChatPublicResponse(projected.publicResult, { id: 'chatcmpl_public', model: address.publicModelId, created: 1 });
    const message = wire.choices[0]!.message as { content: string; reasoning_content?: string };
    assert.equal(message.content, '\none two ');
    assert.match(message.reasoning_content ?? '', /one two three four five/u, 'the reasoning passes through whole');
    assert.equal(wire.choices[0]!.finish_reason, 'stop');
    const frames: string[] = [];
    for await (const packet of engine.streamProjected(address, request(true), context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
    const chunks = frames.flatMap((frame) => frame.split('\n')).filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { choices: { delta: { content?: string; reasoning_content?: string }; finish_reason: string | null }[] });
    assert.equal(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? '')).join(''), '\none two ');
    assert.match(chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.reasoning_content ?? '')).join(''), /one two three four five/u);
    assert.deepEqual(chunks.flatMap((chunk) => chunk.choices.flatMap((choice) => choice.finish_reason ?? [])), ['stop']);
    assert.equal(bodies.length, 2);
    for (const { body } of bodies) assert.equal('stop' in body, false);
  });

  it('a Messages caller sending a native body is told which stop ended the answer, and the host never sees it', async () => {
    const { engine, bodies } = reasoningHostEngine();
    const address = { tenantId: 'production', clientDialectId: 'anthropic.messages', publicModelId: 'fixture/fixture-anthropic-adaptive' };
    const messages = (stream: boolean) => decodeCompiledAnthropicRequest({
      model: address.publicModelId, max_tokens: 512, stop_sequences: [...RECORDED.stop], messages: [{ role: 'user', content: RECORDED.prompt }], ...(stream ? { stream: true } : {}),
    }, { clientDialectId: address.clientDialectId, requestContractId: 'anthropic.messages.request.v2' });
    const projected = await engine.respondProjected(address, messages(false), context);
    const wire = encodeCompiledAnthropicResponse(projected.publicResult, { id: 'msg_public', model: address.publicModelId });
    const content = wire['content'] as { type: string; text?: string; thinking?: string }[];
    assert.deepEqual(content.filter((block) => block.type === 'text'), [{ type: 'text', text: 'one two ' }]);
    assert.match(content.find((block) => block.type === 'thinking')?.thinking ?? '', /one two three four five/u, 'the thinking passes through whole');
    assert.equal(wire['stop_reason'], 'stop_sequence');
    assert.equal(wire['stop_sequence'], 'three');
    const frames: string[] = [];
    for await (const packet of engine.streamProjected(address, messages(true), context)) frames.push(...packet.publicEvents.map(encodePublicStreamRecord));
    const events = frames.map((frame) => JSON.parse(frame.split('data: ')[1]!) as { type: string; delta?: Record<string, unknown> });
    assert.equal(events.flatMap((event) => event.type === 'content_block_delta' && event.delta?.['type'] === 'text_delta' ? [event.delta['text']] : []).join(''), 'one two ');
    assert.deepEqual(events.find((event) => event.type === 'message_delta')!.delta, { stop_reason: 'stop_sequence', stop_sequence: 'three' });
    assert.equal(bodies.length, 2);
    for (const { body } of bodies) assert.equal('stop_sequences' in body, false);
  });
});

describe('a stop-emulating provider', () => {
  it('analyses and sends a preserved native request whole, so the headers bound to it stay readable', async () => {
    const request = decodeCompiledAnthropicRequest({
      model: 'fixture/fixture-anthropic-adaptive', max_tokens: 64, stop_sequences: ['three'], messages: [{ role: 'user', content: 'Count' }],
    }, { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' }, new Headers({ 'anthropic-beta': 'fixture-beta-2099-01-01' }));
    const read: (readonly string[] | undefined)[] = [];
    const told: (true | undefined)[] = [];
    const provider = stopEmulatingProvider({
      analyzeRequest: (seen: CanonicalResponseRequest) => {
        read.push(compiledAnthropicRequestHeaders(seen)?.betas);
        return { policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() };
      },
      invoke: async (seen: CanonicalResponseRequest, context: { readonly stopSequencesEmulated?: true }) => {
        read.push(compiledAnthropicRequestHeaders(seen)?.betas);
        told.push(context.stopSequencesEmulated);
        return { responses: [response([message('msg_1', 'one two three')])], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
      },
    } as unknown as ProviderClient);
    provider.analyzeRequest!(request, 'strict');
    const result = await provider.invoke!(request, { signal: new AbortController().signal } as Parameters<NonNullable<ProviderClient['invoke']>>[1]);
    assert.deepEqual(read, [['fixture-beta-2099-01-01'], ['fixture-beta-2099-01-01']]);
    assert.deepEqual(told, [true], 'the provider leaves the stop out of the native body it sends');
    assert.deepEqual(result.responses[0]!.termination, { reason: 'stop', stopSequence: 'three' });
  });
});

describe('a stop-emulating provider analysing a native request', () => {
  it('sets aside what its host would do with a stop it never receives, and keeps every other finding', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const body = {
      model: 'fixture/fixture-anthropic-adaptive', max_tokens: 64, tool_choice: { type: 'any' },
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'Count' }],
    };
    const request = decodeCompiledAnthropicRequest({ ...body, stop_sequences: ['three'] }, association);
    const unstopped = decodeCompiledAnthropicRequest(body, association);
    const stopOnly = decodeCompiledAnthropicRequest({ model: body.model, max_tokens: 64, stop_sequences: ['three'], messages: body.messages }, association);
    // A Messages host whose reviewed wire takes stop_sequences and a forced tool choice but ignores both.
    const wire = {
      midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted',
      stopSequences: 'ignored', toolChoice: 'ignored',
    } as const;
    const host = { analyzeRequest: (seen: CanonicalResponseRequest, policy?: 'strict' | 'best_effort') => analyzeAnthropicRequest(seen, undefined, policy, wire) } as unknown as ProviderClient;
    const findings = (analysis: ReturnType<NonNullable<ProviderClient['analyzeRequest']>>) => [...analysis.issues, ...analysis.degradations].map((finding) => finding.path).sort();
    for (const policy of ['strict', 'best_effort'] as const) {
      assert.ok(findings(host.analyzeRequest!(request, policy)).includes('$.stop'), `${policy}: the host alone would not keep the stop`);
      // Wrapped, the analysis is the host's own of the request without its stop.
      const analysis = stopEmulatingProvider(host).analyzeRequest!(request, policy);
      const expected = host.analyzeRequest!(unstopped, policy);
      assert.deepEqual(findings(analysis), findings(expected), policy);
      assert.ok(findings(analysis).includes('$.toolChoice'), `${policy}: the ignored tool choice is still found`);
      assert.equal(analysis.fidelity, expected.fidelity, policy);
      const admitted = stopEmulatingProvider(host).analyzeRequest!(stopOnly, policy);
      assert.deepEqual([admitted.issues, admitted.degradations], [[], []], policy);
      assert.equal(admitted.fidelity, 'native', policy);
    }
  });
});

describe('Chat logprobs at an emulated stop', () => {
  const tokens = ['one', ' ', 'END', ' hidden'];
  const chatLogprobs = (texts: readonly string[]) => ({ content: texts.map((token, index) => ({ token, logprob: -index, bytes: null, top_logprobs: [] })), refusal: null });
  const tokenTexts = (logprobs: unknown) => (logprobs as { content: { token: string }[] } | undefined)?.content.map((entry) => entry.token);

  it('a buffered Chat answer keeps only the tokens before the stop, in the logprobs a Chat caller reads', () => {
    const decoded = decodeOpenAiChatResponse({
      id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model: 'fixture-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: tokens.join('') }, logprobs: chatLogprobs(tokens) }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }, { profile: OPENAI_CHAT_PROFILE, requestModel: 'fixture-model', publicResponseIdFor: () => 'resp_1' });
    const wire = encodeOpenAiChatPublicResponse(stoppedResult(decoded, ['END']), { id: 'chatcmpl_public', model: 'fixture-model', created: 1 });
    assert.equal(wire.choices[0]!.message.content, 'one ');
    assert.deepEqual(tokenTexts(wire.choices[0]!.logprobs), ['one', ' ']);
  });

  it('a streamed Chat answer sends each delta\'s logprobs with its text and none past the stop', async () => {
    const decoder = createOpenAiChatStreamDecoder({ profile: OPENAI_CHAT_PROFILE, requestModel: 'fixture-model', publicResponseIdFor: () => 'resp_1' });
    const chunk = (delta: Record<string, unknown>, logprobs?: unknown, finish: string | null = null) => ({
      id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
      choices: [{ index: 0, delta, finish_reason: finish, ...(logprobs === undefined ? {} : { logprobs }) }],
    });
    // 'one ' arrives whole; ' EN' could begin the stop and is held; 'D hidden' completes it inside a delta.
    const events = [
      ...decoder.decode(chunk({ role: 'assistant', content: 'one ' }, chatLogprobs(['one', ' ']))),
      ...decoder.decode(chunk({ content: 'EN' }, chatLogprobs(['EN']))),
      ...decoder.decode(chunk({ content: 'D hidden' }, chatLogprobs(['D', ' hidden']))),
      ...decoder.decode(chunk({}, undefined, 'stop')),
      ...decoder.finish(),
    ];
    const cut = await collect(stoppedStream((async function* () { yield* events; })(), ['END']));
    const sent = cut.flatMap(({ event }) => event.type === 'response.output_text.delta' ? [event] : []);
    assert.equal(sent.map((event) => event.delta).join(''), 'one ');
    assert.deepEqual(sent.flatMap((event) => tokenTexts(event.extensions?.['openai.chat']?.['logprobs']) ?? []), ['one', ' ']);
  });
});

describe('which members have their stop sequences emulated', () => {
  const operation = (providerDialectId: string, contracts: readonly string[], facts: { readonly stopSequencesRefused?: true; readonly stopSequencesAnswerOnly?: true } = {}) => ({
    providerDialectId, effectiveBehaviorBindings: contracts.map((behaviorContractId) => ({ behaviorContractId })), ...facts,
  });
  it('emulates on Responses, on a refusing route and on a reasoning Chat or Messages member unless its host ends only the answer', () => {
    assert.equal(emulatesStopSequences(operation('openai.responses', [])), true);
    assert.equal(emulatesStopSequences(operation('openai.chat-completions', [], { stopSequencesRefused: true })), true);
    for (const [dialect, contract] of [
      ['openai.chat-completions', 'behavior.openai.chat-completions.reasoning.v1'],
      ['openai.chat-completions', 'behavior.chat.reasoning-output-observation.v1'],
      ['anthropic.messages', 'behavior.anthropic.messages.reasoning.v1'],
      ['anthropic.messages', 'behavior.anthropic.messages.adaptive-reasoning.v1'],
    ] as const) {
      assert.equal(emulatesStopSequences(operation(dialect, ['behavior.chat.history.v1', contract])), true, contract);
      assert.equal(emulatesStopSequences(operation(dialect, [contract], { stopSequencesAnswerOnly: true })), false, contract);
    }
    assert.equal(emulatesStopSequences(operation('openai.chat-completions', ['behavior.chat.history.v1'])), false);
    assert.equal(emulatesStopSequences(operation('google.generate-content', ['behavior.anthropic.messages.reasoning.v1'])), false);
    assert.equal(emulatesStopSequences(operation('openai.chat-completions', [], { stopSequencesRefused: true, stopSequencesAnswerOnly: true })), true);
  });
});
