import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { clientSafeErrorMessage, ConfigurationError, NetworkError, ProviderError, type CanonicalRequestContext, type ChatDelta, type ChatRequest, type ProviderClient } from '@tokedex/core';
import { assertModelInvocationResult, assertModelStreamEvent, type CanonicalResponse, type CanonicalResponseRequest, type InputItem, type JsonObject, type ModelStreamEvent, type OutputItem } from '@tokedex/core/ir';
import { createCompiledXaiResponsesClient, normalizedXaiErrorBody, xai } from './index.js';
import { promptCacheAffinity } from '@tokedex/core/provider-utils';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { XAI_DOCUMENT_TOOL_ANSWER, xaiDocumentToolResponse, xaiDocumentToolStream } from '../../../codecs/src/responses/xai-document-tool.fixtures.js';

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const TEAM = 'ab45db4b-4cd9-493c-92d0-f420267761a9';
const BLOB = 'xai-encrypted-reasoning-fixture';

function client(respond: (call: Call) => Response): { readonly provider: ProviderClient; readonly calls: Call[] } {
  const calls: Call[] = [];
  const provider = createCompiledXaiResponsesClient({
    requestGuard: () => {},
    baseUrl: 'https://api.x.ai',
    authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'xai-test-key'),
    fetch: async (input, init) => {
      const call = {
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      calls.push(call);
      return respond(call);
    },
  });
  return { provider, calls };
}

function context(provider: ProviderClient): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  };
}

const RESPONSE = {
  id: '87bf51b4-f7eb-990f-b1f7-07f0ca80c3e0', object: 'response', created_at: 1, completed_at: 2, model: 'grok-4.6', status: 'completed',
  output: [
    { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: BLOB },
    { id: 'fc_1', type: 'function_call', status: 'completed', call_id: 'call-1', name: 'lookup', arguments: '{}' },
  ],
  usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 15, cost_in_usd_ticks: 1 },
};

const REQUEST: CanonicalResponseRequest = {
  model: 'grok-4.6',
  input: [
    { type: 'message', role: 'user', content: 'look it up' },
    { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [], summary: [], providerState: [{ type: 'xai.reasoning', encryptedContent: BLOB }] },
    { type: 'function_call', assistantMessageId: 'am_1', callId: 'call-1', callIdSource: 'provider', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', callId: 'call-1', output: 'found' },
  ],
  tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
  include: ['reasoning.encrypted_content'],
};

function sse(frames: readonly unknown[], done = false): Response {
  const text = frames.map((frame) => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('xAI Responses client', () => {
  it('posts the replayed state to /v1/responses and decodes reasoning back as xAI state', async () => {
    const { provider, calls } = client(() => new Response(JSON.stringify(RESPONSE), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await provider.invoke!(REQUEST, context(provider));
    assert.equal(calls[0]?.url, 'https://api.x.ai/v1/responses');
    assert.equal(calls[0]?.headers['Authorization'], 'Bearer xai-test-key');
    assert.equal(calls[0]?.body['store'], false);
    assert.equal(calls[0]?.body['stream'], false);
    const reasoning = (calls[0]?.body['input'] as Record<string, unknown>[])[1];
    assert.deepEqual(reasoning, { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: BLOB });
    const output = result.responses[0]?.output[0];
    assert.ok(output?.type === 'reasoning');
    assert.deepEqual(output.providerState, [{ type: 'xai.reasoning', encryptedContent: BLOB }]);
  });

  it('always asks xAI for encrypted reasoning and decodes it as state only for a request that asked', async () => {
    const { include: _include, ...unasked } = REQUEST;
    for (const [label, request, asked] of [
      ['no include', unasked, false],
      ['a null include', { ...unasked, include: null }, false],
      ['the include', REQUEST, true],
    ] as const) {
      const { provider, calls } = client(() => new Response(JSON.stringify(RESPONSE), { status: 200, headers: { 'content-type': 'application/json' } }));
      const result = await provider.invoke!(request, context(provider));
      assert.deepEqual(calls[0]?.body['include'], ['reasoning.encrypted_content'], label);
      const output = result.responses[0]?.output[0];
      assert.ok(output?.type === 'reasoning', label);
      assert.deepEqual(output.providerState, asked ? [{ type: 'xai.reasoning', encryptedContent: BLOB }] : undefined, label);
    }
  });

  it('classifies the original 404 before normalizing a flat error', async () => {
    for (const [body, target] of [
      ['{"error":"missing","model_id":"other"}', 'other'],
      ['{"error":"missing"}', 'unspecified'],
      [JSON.stringify({ error: 'missing', padding: 'é'.repeat(32768) }), undefined],
      [new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('read failed')); } }), undefined],
    ] as const) {
      const { provider } = client(() => new Response(body, { status: 404 }));
      const error = await provider.invoke!(REQUEST, context(provider)).catch((caught: unknown) => caught);
      assert.ok(error instanceof ProviderError);
      assert.equal(error.data.upstream?.notFound, target);
      if (target === undefined) assert.equal(error.data.upstream, undefined);
    }
  });

  it('maps a flat not-found body, keeping the code and never the team id', async () => {
    const { provider } = client(() => new Response(JSON.stringify({
      code: 'not-found',
      error: `The model grok-x does not exist or your team ${TEAM} does not have access to it.`,
    }), { status: 404, headers: { 'content-type': 'application/json' } }));
    const error = await provider.invoke!({ model: 'grok-x', input: 'hi' }, context(provider)).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.statusCode, 404);
    assert.equal(error.data.providerCode, 'not-found');
    assert.ok(!JSON.stringify(error.data).includes(TEAM));
    assert.ok(!clientSafeErrorMessage(error, { upstreamMessage: true }).includes(TEAM));
  });

  it('relays a caller-fixable 400 and a 422 schema error the shared way', async () => {
    for (const [status, body, message] of [
      [400, { code: 'invalid-argument', error: 'Invalid reasoning effort.' }, 'Invalid reasoning effort.'],
      [422, { error: 'Failed to deserialize the JSON body into the target type: temperature: invalid type' }, 'Failed to deserialize the JSON body into the target type: temperature: invalid type'],
    ] as const) {
      const { provider } = client(() => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
      const error = await provider.invoke!({ model: 'grok-4.6', input: 'hi' }, context(provider)).then(() => undefined, (caught: unknown) => caught);
      assert.ok(error instanceof ProviderError);
      assert.equal(error.data.subkind, 'BadRequest');
      assert.equal(error.data.upstream?.message, message);
    }
  });

  it('normalizes only the flat shape, and scrubs UUIDs from anything else', () => {
    assert.equal(normalizedXaiErrorBody(JSON.stringify({ error: { message: 'nested' } })), JSON.stringify({ error: { message: 'nested' } }));
    assert.equal(normalizedXaiErrorBody(`team ${TEAM}`), 'team <id>');
  });


  it('fails a stream that closes before a terminal event', async () => {
    const { provider } = client(() => sse([{ type: 'response.created', sequence_number: 0, response: { ...RESPONSE, status: 'in_progress', output: [] } }]));
    await assert.rejects(() => collect(provider.streamEvents!(REQUEST, context(provider))), /before a terminal response event/);
  });

  it('classifies a body read failure as a network error without its transport detail', async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...RESPONSE, status: 'in_progress', output: [] } })}\n\n`));
        },
        pull(stream) {
          if (aborted) controller.abort();
          stream.error(new Error('socket reset at 10.0.0.1'));
        },
      });
      const { provider } = client(() => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const error = await collect(provider.streamEvents!(REQUEST, { ...context(provider), signal: controller.signal })).then(() => undefined, (caught: unknown) => caught);
      assert.ok(error instanceof NetworkError, String(error));
      assert.equal(error.data.subkind, aborted ? 'Abort' : 'Other');
      assert.ok(!JSON.stringify(error.data).includes('10.0.0.1') && !error.message.includes('10.0.0.1'));
    }
  });

  it('sends a caller-scoped affinity value as prompt_cache_key, never the key itself', async () => {
    const sent = async (scope: string) => {
      const { provider, calls } = client(() => new Response(JSON.stringify(RESPONSE), { status: 200, headers: { 'content-type': 'application/json' } }));
      await provider.invoke!({ model: 'grok-4.6', input: 'hi', promptCache: { key: 'conversation-1' } }, { ...context(provider), promptCacheScope: scope });
      return calls[0]?.body['prompt_cache_key'];
    };
    const first = await sent('virtual:a');
    assert.equal(first, await promptCacheAffinity('xai', 'grok-4.6', 'virtual:a', 'conversation-1'));
    assert.match(String(first), /^[0-9a-f]{64}$/u);
    assert.notEqual(await sent('virtual:b'), first);
    assert.equal(await sent('virtual:a'), first);
  });


  it('refuses to send a prompt-cache key without a cache scope', async () => {
    const { provider, calls } = client(() => new Response('{}', { status: 200 }));
    await assert.rejects(
      () => provider.invoke!({ model: 'grok-4.6', input: 'hi', promptCache: { key: 'conversation-1' } }, context(provider)),
      (error: unknown) => error instanceof ConfigurationError && error.data.subkind === 'InvalidConfig' && /without a cache scope/u.test(error.message),
    );
    assert.equal(calls.length, 0);
  });

  it('refuses before dispatch what xAI rejects', async () => {
    const { provider, calls } = client(() => new Response('{}', { status: 200 }));
    await assert.rejects(() => provider.invoke!({ model: 'grok-4.6', input: 'hi', tools: [{ type: 'namespace', config: { name: 'clock', description: 'c', tools: [] } }] }, context(provider)));
    assert.equal(calls.length, 0);
  });
});

describe("xai({ api: 'responses' })", () => {
  const PDF = { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' };
  const ANSWER = {
    ...RESPONSE, model: 'grok-4.6',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'LGGRHJ7K', annotations: [] }] }],
  };
  const READ: ChatRequest = { model: 'grok-4.6', messages: [{ role: 'user', content: [{ type: 'text', text: 'Code?' }, { type: 'file', filename: 'audit.pdf', source: PDF }] }] };
  function direct(respond: (call: Call) => Response, options: Record<string, unknown> = {}) {
    const calls: Call[] = [];
    // The fixture models are not reviewed, so the client declares the documents it sends.
    const provider = xai({
      api: 'responses', apiKey: 'xai-test-key', inputModalities: ['image', 'file'], ...options,
      fetch: async (input, init) => {
        const call = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
        calls.push(call);
        return respond(call);
      },
    });
    return { provider, calls };
  }
  const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const inputFile = (call: Call | undefined) => JSON.stringify(call?.body['input']).includes('"type":"input_file"');

  it('sends canonical requests, files included, to xAI Responses', async () => {
    const { provider, calls } = direct(json(ANSWER));
    const request: CanonicalResponseRequest = { model: 'grok-4.6', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Code?' }, { type: 'input_file', filename: 'audit.pdf', source: PDF }] }] };
    const result = await provider.invoke!(request, context(provider));
    assert.equal(calls[0]?.url, 'https://api.x.ai/v1/responses');
    assert.equal(calls[0]?.headers['Authorization'], 'Bearer xai-test-key');
    assert.ok(inputFile(calls[0]));
    const message = result.responses[0]?.output[0];
    assert.ok(message?.type === 'message');
    assert.deepEqual(typeof message.content === 'string' ? [message.content] : message.content.map((part) => part.type === 'output_text' ? part.text : ''), ['LGGRHJ7K']);
  });


  // xAI reads an attached PDF with a tool it runs itself (pdf_browse), returned
  // mid-output as a custom tool call with the answer after it, and gives both
  // reasoning items around it the one id it derives from the response's own.
  const DOCUMENT_MODEL = 'grok-document-fixture';
  const NATIVE_REASONING = String((xaiDocumentToolResponse(DOCUMENT_MODEL)['output'] as JsonObject[])[0]?.['id']);
  const SEGMENTS = [`rs_xai_${NATIVE_REASONING}`, `rs_xai_${NATIVE_REASONING}_seg2`] as const;
  const SEGMENT_STATE = [
    [{ type: 'xai.reasoning', encryptedContent: 'xai-encrypted-reasoning-1' }],
    [{ type: 'xai.reasoning', encryptedContent: 'xai-encrypted-reasoning-2' }],
  ];
  const DOCUMENT_INPUT: readonly InputItem[] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Code?' }, { type: 'input_file', filename: 'audit.pdf', source: PDF }] }];
  const DOCUMENT: CanonicalResponseRequest = { model: DOCUMENT_MODEL, input: DOCUMENT_INPUT, include: ['reasoning.encrypted_content'] };
  const READ_DOCUMENT: ChatRequest = { ...READ, model: DOCUMENT_MODEL };
  const DOCUMENT_TOOL_NOTICE = 'provider.xai.document_tool_calls_reported';
  const answerOf = (output: readonly OutputItem[]) => output.flatMap((item) => item.type !== 'message' ? []
    : typeof item.content === 'string' ? [item.content] : item.content.map((part) => part.type === 'output_text' ? part.text : '')).join('');
  /** The reasoning items xAI gave its one id, with their state, in order. */
  const segmentsOf = (items: readonly { readonly type: string; readonly id?: string; readonly providerState?: unknown }[]) => items.flatMap((item) => (
    item.type === 'reasoning' && item.id?.startsWith(SEGMENTS[0]) === true ? [[item.id, item.providerState]] : []
  ));

  function assertDocumentAnswer(response: CanonicalResponse | undefined, label: string): void {
    assert.ok(response !== undefined, label);
    assert.equal(response.status, 'completed', label);
    assert.equal(response.termination?.reason, 'stop', label);
    assert.equal(answerOf(response.output), XAI_DOCUMENT_TOOL_ANSWER, label);
    assert.equal(JSON.stringify(response.output).includes('pdf_browse'), false, label);
    const ids = response.output.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length, `${label}: ${ids.join(', ')}`);
    assert.deepEqual(segmentsOf(response.output), [[SEGMENTS[0], SEGMENT_STATE[0]], [SEGMENTS[1], SEGMENT_STATE[1]]], label);
    const calls = response.extensions?.['xai.responses']?.['serverSideToolCalls'];
    assert.deepEqual((calls as JsonObject[] | undefined)?.map((call) => [call['name'], call['input']]), [['pdf_browse', '{"document_id":"doc01","pages":"1"}']], label);
  }

  it('answers from a PDF xAI read with its own tool on the canonical lanes, buffered and streamed, without that tool in the output', async () => {
    const buffered = direct(json(xaiDocumentToolResponse(DOCUMENT_MODEL)));
    assert.ok(buffered.provider.analyzeRequest!(DOCUMENT).issues.some((issue) => issue.code === DOCUMENT_TOOL_NOTICE));
    const result = await buffered.provider.invoke!(DOCUMENT, context(buffered.provider));
    assert.ok(inputFile(buffered.calls[0]));
    assert.equal(buffered.calls[0]?.body['tools'], undefined);
    assertModelInvocationResult(result);
    assertDocumentAnswer(result.responses[0], 'buffered');

    const streamed = direct(() => sse(xaiDocumentToolStream(DOCUMENT_MODEL)));
    const packets = await collect(streamed.provider.streamEvents!(DOCUMENT, context(streamed.provider)));
    assert.equal(streamed.calls[0]?.body['stream'], true);
    assert.ok(inputFile(streamed.calls[0]));
    for (const packet of packets) assertModelStreamEvent(packet);
    const events = packets.map(({ event }) => event);
    assert.equal(events.some((event) => event.type.startsWith('response.custom_tool_call')), false);
    // The answer moves up into the place xAI's own call left.
    for (const type of ['response.output_item.added', 'response.output_item.done'] as const) {
      const placed = events.flatMap((event) => event.type === type ? [[event.outputIndex, event.item.type === 'reasoning' ? event.item.id : event.item.type]] : []);
      assert.deepEqual(placed, [[0, SEGMENTS[0]], [1, SEGMENTS[1]], [2, 'message']], type);
    }
    const done = events.flatMap((event) => event.type === 'response.output_item.done' ? [event.item] : []);
    assert.deepEqual(segmentsOf(done), [[SEGMENTS[0], SEGMENT_STATE[0]], [SEGMENTS[1], SEGMENT_STATE[1]]]);
    const text = events.flatMap((event) => event.type === 'response.output_text.delta' ? [event] : []);
    assert.equal(text.map((event) => event.delta).join(''), XAI_DOCUMENT_TOOL_ANSWER);
    assert.ok(text.every((event) => event.outputIndex === 2));
    const completed = events.find((event) => event.type === 'response.completed');
    assert.ok(completed?.type === 'response.completed');
    assertDocumentAnswer(completed.response, 'streamed');
  });

  it('answers a Chat request from a PDF xAI read with its own tool, buffered and streamed, with no tool call and a replayable turn', async () => {
    const buffered = direct(json(xaiDocumentToolResponse(DOCUMENT_MODEL)));
    const response = await buffered.provider.chat(READ_DOCUMENT, { signal: new AbortController().signal });
    assert.ok(inputFile(buffered.calls[0]));
    assert.equal(response.text, XAI_DOCUMENT_TOOL_ANSWER);
    assert.equal(response.finishReason, 'stop');
    assert.deepEqual(response.toolCalls, []);
    assert.equal(JSON.stringify(response).includes('pdf_browse'), false);
    assert.ok(response.fidelity?.issues?.some((issue) => issue.code === DOCUMENT_TOOL_NOTICE), JSON.stringify(response.fidelity));
    assert.ok(response.assistant !== null, 'buffered: a replayable assistant turn');
    assert.deepEqual(response.assistant.toolCalls, []);
    const replay = response.assistant.replay?.items ?? [];
    assert.deepEqual(segmentsOf(replay).map(([id]) => id), SEGMENTS);
    assert.equal(new Set(replay.map((item) => item.id)).size, replay.length);

    const streamed = direct(() => sse(xaiDocumentToolStream(DOCUMENT_MODEL)));
    const deltas: ChatDelta[] = [];
    for await (const delta of streamed.provider.stream!(READ_DOCUMENT, { signal: new AbortController().signal })) deltas.push(delta);
    assert.equal(streamed.calls[0]?.body['stream'], true);
    assert.ok(inputFile(streamed.calls[0]));
    assert.equal(deltas.map((delta) => delta.text ?? '').join(''), XAI_DOCUMENT_TOOL_ANSWER);
    assert.equal(deltas.some((delta) => delta.toolCallDelta !== undefined), false);
    assert.equal(JSON.stringify(deltas).includes('pdf_browse'), false);
    assert.ok(deltas[0]?.fidelity?.issues?.some((issue) => issue.code === DOCUMENT_TOOL_NOTICE), JSON.stringify(deltas[0]));
    const terminal = deltas.filter((delta) => delta.finishReason !== undefined);
    assert.deepEqual(terminal.map((delta) => delta.finishReason), ['stop']);
    const assistant = terminal[0]?.assistant;
    assert.ok(assistant !== undefined, 'streamed: a replayable assistant turn');
    assert.deepEqual(assistant.toolCalls, []);
    const streamedReplay = assistant.replay?.items ?? [];
    assert.deepEqual(streamedReplay.map((item) => item.type === 'reasoning' ? item.id : item.type), [...SEGMENTS, 'message']);
  });

  it('replays each reasoning segment to xAI under its own id, with its own encrypted content', async () => {
    const first = direct(() => sse(xaiDocumentToolStream(DOCUMENT_MODEL)));
    const completed = (await collect(first.provider.streamEvents!(DOCUMENT, context(first.provider)))).find(({ event }) => event.type === 'response.completed')?.event;
    assert.ok(completed?.type === 'response.completed');
    const next = direct(json(ANSWER));
    const followUp: CanonicalResponseRequest = { ...DOCUMENT, input: [...DOCUMENT_INPUT, ...completed.response.output, { type: 'message', role: 'user', content: 'And the page count?' }] };
    await next.provider.invoke!(followUp, context(next.provider));
    const input = next.calls[0]?.body['input'] as JsonObject[];
    assert.deepEqual(input.map((item) => item['type']), ['message', 'reasoning', 'reasoning', 'message', 'message']);
    assert.equal(JSON.stringify(input).includes('pdf_browse'), false);
    assert.deepEqual(input.filter((item) => item['type'] === 'reasoning').map((item) => [item['id'], item['encrypted_content']]), [
      [NATIVE_REASONING, 'xai-encrypted-reasoning-1'],
      [NATIVE_REASONING, 'xai-encrypted-reasoning-2'],
    ]);
  });

  it('refuses before dispatch a Chat control xAI Responses cannot carry', async () => {
    const { provider, calls } = direct(json(ANSWER));
    await assert.rejects(() => provider.chat({ ...READ, stopSequences: ['END'] }, { signal: new AbortController().signal, fidelity: 'strict' }), /stop/u);
    assert.equal(calls.length, 0);
  });


});
