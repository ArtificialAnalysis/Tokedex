import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import type { ChatDelta, ChatRequest, ChatResponse } from '@tokedex/core';
import { chat, createRouter, respond, stream, streamResponse, type ResponseCallOptions, type ResponseStreamOptions, type TokedexRouter } from '@tokedex/core';
import {
  isCandidateModelStreamEvent,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type FidelityDecision,
  type FidelityPolicy,
  type InputItem,
  type OutputItem,
} from '@tokedex/core/ir';
import { xai } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { XAI_DOCUMENT_TOOL_ANSWER, xaiDocumentToolResponse, xaiDocumentToolStream } from '../../codecs/src/responses/xai-document-tool.fixtures.js';

// xAI reads an attached PDF with a document tool it runs itself, returns that
// call as a custom tool call with the answer after it, and gives both of the
// response's reasoning items one id. Every SDK lane answers the caller with
// the answer alone, and a later turn sends xAI its own reasoning back.

const MODEL = 'xai-document-fixture';
const PDF = { type: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' };
const DOCUMENT_NOTICE = 'provider.xai.document_tool_calls_reported';
const WIRE_OUTPUT = xaiDocumentToolResponse(MODEL)['output'] as readonly Record<string, unknown>[];
// xAI's own tool call, and the one id xAI gave both reasoning items.
const WIRE_CALL = WIRE_OUTPUT.find((item) => item['type'] === 'custom_tool_call')!;
const NATIVE_REASONING_ID = String(WIRE_OUTPUT.find((item) => item['type'] === 'reasoning')!['id']);
const REASONING_STATES = ['xai-encrypted-reasoning-1', 'xai-encrypted-reasoning-2'];

interface Wire { readonly bodies: Record<string, unknown>[]; readonly fetch: typeof globalThis.fetch }

/** xAI answering every request with the recorded document-tool trace, streamed or buffered as asked. */
function documentTool(): Wire {
  const bodies: Record<string, unknown>[] = [];
  return {
    bodies,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body['stream'] !== true) return Response.json(xaiDocumentToolResponse(MODEL));
      const frames = xaiDocumentToolStream(MODEL).map((frame) => `event: ${String(frame['type'])}\ndata: ${JSON.stringify(frame)}\n\n`);
      return new Response(`${frames.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
  };
}

function routerFor(wire: Wire): TokedexRouter {
  // The fixture model is not reviewed, so the client declares the document it sends.
  return createRouter({ routes: [{ provider: xai({ api: 'responses', apiKey: 'obvious-placeholder', fetch: wire.fetch, inputModalities: ['file'] }), model: MODEL }] });
}

async function createResponse(router: TokedexRouter, request: CanonicalResponseRequest, options?: ResponseCallOptions): Promise<CanonicalResponse> {
  const { responses } = await respond(router, request, options);
  assert.equal(responses.length, 1);
  return responses[0]!;
}

async function* streamResponseEvents(router: TokedexRouter, request: CanonicalResponseRequest, options?: ResponseStreamOptions): AsyncGenerator<CanonicalStreamEvent, void, void> {
  for await (const wrapped of streamResponse(router, { ...request, stream: true }, options)) {
    assert.ok(isCandidateModelStreamEvent(wrapped));
    yield wrapped.event;
  }
}

interface ChatLane {
  readonly name: string;
  create(router: TokedexRouter, input: Omit<ChatRequest, 'model'>, options: { readonly fidelity: FidelityPolicy }): Promise<ChatResponse>;
  stream(router: TokedexRouter, input: Omit<ChatRequest, 'model'>, options: { readonly fidelity: FidelityPolicy }): AsyncIterable<ChatDelta>;
}

// Core's Chat lane, and the SDK Chat projection over canonical execution that the compiled Router serves.
const CHAT_LANES: readonly ChatLane[] = [
  {
    name: 'the canonical Chat projection',
    create: async (router, input, options) => encodeReplayableChatSdkResponse(await respond(router, decodeChatSdkRequest({ ...input, model: MODEL }), options)),
    stream: (router, input, options) => encodeReplayableChatSdkStream(streamResponse(router, decodeChatSdkRequest({ ...input, model: MODEL, stream: true }), options)),
  },
  { name: 'core chat()', create: chat, stream },
];

const READ: Omit<ChatRequest, 'model'> = {
  messages: [{ role: 'user', content: [{ type: 'text', text: 'What is the DOCUMENT_CODE?' }, { type: 'file', filename: 'code.pdf', source: PDF }] }],
};
const QUESTION = {
  model: MODEL,
  include: ['reasoning.encrypted_content'],
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the DOCUMENT_CODE?' }, { type: 'input_file', filename: 'code.pdf', source: PDF }] }],
} satisfies CanonicalResponseRequest;

function answerOf(output: readonly OutputItem[]): string {
  return output.flatMap((item) => item.type !== 'message' ? [] : typeof item.content === 'string' ? [item.content] : item.content.map((part) => part.type === 'output_text' ? part.text : '')).join('');
}

function assertUnique(ids: readonly (string | undefined)[], label: string): void {
  assert.ok(ids.every((id) => id !== undefined), `${label}: ${JSON.stringify(ids)}`);
  assert.equal(new Set(ids).size, ids.length, `${label}: ${JSON.stringify(ids)}`);
}

/** No caller tool call and no trace of xAI's own in the output items. */
function assertNoToolCall(output: readonly OutputItem[], label: string): void {
  assert.deepEqual(output.filter((item) => item.type === 'custom_tool_call' || item.type === 'function_call'), [], label);
  assert.doesNotMatch(JSON.stringify(output), /pdf_browse/u, label);
}

/** The response's xAI metadata names the call xAI ran, as xAI returned it. */
/** xAI's call, as the metadata reports it; a buffered response also carries what the tool read. */
function assertReported(response: CanonicalResponse, label: string, toolOutput: boolean): void {
  assert.equal(WIRE_CALL['name'], 'pdf_browse');
  const calls = response.extensions?.['xai.responses']?.['serverSideToolCalls'];
  assert.ok(Array.isArray(calls) && calls.length === 1, label);
  const { output, ...call } = calls[0] as Record<string, unknown>;
  assert.deepEqual(call, { id: WIRE_CALL['id'], callId: WIRE_CALL['call_id'], name: WIRE_CALL['name'], input: WIRE_CALL['input'], status: WIRE_CALL['status'] }, label);
  assert.equal(typeof output === 'string' && output.includes(XAI_DOCUMENT_TOOL_ANSWER), toolOutput, label);
}

/** Each reasoning item that carries xAI state, with its id and that state, in output order. */
function xaiReasoning(output: readonly OutputItem[]): { readonly id: string | undefined; readonly state: string | undefined }[] {
  return output.flatMap((item) => {
    if (item.type !== 'reasoning' || item.providerState === undefined) return [];
    const state = item.providerState[0];
    return [{ id: item.id, state: state?.type === 'xai.reasoning' ? state.encryptedContent : undefined }];
  });
}

function hasNotice(decision: FidelityDecision | undefined, code: string): boolean {
  return decision?.issues?.some((issue) => issue.code === code) === true;
}

async function drained<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}

function completedOf(events: readonly CanonicalStreamEvent[]): CanonicalResponse {
  const completed = events.filter((event) => event.type === 'response.completed');
  assert.equal(completed.length, 1, events.map((event) => event.type).join(', '));
  const [event] = completed;
  assert.ok(event?.type === 'response.completed');
  return event.response;
}

/** What the follow-up turn sent xAI: its input items, and every reasoning item among them. */
function sentInput(body: Record<string, unknown> | undefined): { readonly items: readonly Record<string, unknown>[]; readonly reasoning: readonly Record<string, unknown>[] } {
  assert.ok(Array.isArray(body?.['input']), JSON.stringify(body));
  const items = body['input'] as Record<string, unknown>[];
  return { items, reasoning: items.filter((item) => item['type'] === 'reasoning') };
}

/** The follow-up names no xAI tool call, and no reasoning id xAI did not issue. */
function assertNativeReplay(body: Record<string, unknown> | undefined, label: string): void {
  const { items } = sentInput(body);
  assert.deepEqual(items.filter((item) => item['type'] === 'custom_tool_call' || item['type'] === 'function_call'), [], label);
  assert.doesNotMatch(JSON.stringify(body), /pdf_browse|rs_xai_|_seg[0-9]/u, label);
}

describe('SDK: xAI reads an attached document with its own tool', () => {

  it('streamResponse leaves xAI\'s tool call out of every event, and its item ids match the completed response\'s', async () => {
    const wire = documentTool();
    const events = await drained(streamResponseEvents(routerFor(wire), QUESTION, { fidelity: 'strict' }));
    const completed = completedOf(events);
    assert.equal(wire.bodies[0]?.['stream'], true);

    assert.equal(completed.status, 'completed');
    assert.equal(completed.termination?.reason, 'stop');
    assert.equal(answerOf(completed.output), XAI_DOCUMENT_TOOL_ANSWER);
    assert.equal(events.flatMap((event) => event.type === 'response.output_text.delta' ? [event.delta] : []).join(''), XAI_DOCUMENT_TOOL_ANSWER);
    assertNoToolCall(completed.output, 'completed output');
    assertReported(completed, 'completed response', false);
    assertUnique(completed.output.map((item) => item.id), 'completed output ids');
    assert.deepEqual(xaiReasoning(completed.output).map((reasoning) => reasoning.state), REASONING_STATES);

    // Only the completed response's xAI metadata names the tool.
    assert.doesNotMatch(JSON.stringify(events.filter((event) => event.type !== 'response.completed')), /pdf_browse|custom_tool_call/u);
    const added = events.flatMap((event) => event.type === 'response.output_item.added' ? [event] : []);
    assert.deepEqual(added.map((event) => event.outputIndex), completed.output.map((_item, index) => index));
    for (const event of events) {
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        assert.equal(event.item.id, completed.output[event.outputIndex]?.id, `${event.type} at ${event.outputIndex}`);
      } else if ('itemId' in event && 'outputIndex' in event) {
        assert.equal(event.itemId, completed.output[event.outputIndex]?.id, `${event.type} at ${event.outputIndex}`);
      }
    }
    const done = events.flatMap((event) => event.type === 'response.output_item.done' ? [event.item] : []);
    assert.deepEqual(xaiReasoning(done), xaiReasoning(completed.output));
  });

  for (const lane of CHAT_LANES) {
    it(`a Chat call on ${lane.name} answers with stop and no trace of xAI's tool`, async () => {
      const wire = documentTool();
      const response = await lane.create(routerFor(wire), READ, { fidelity: 'strict' });

      assert.equal(response.text, XAI_DOCUMENT_TOOL_ANSWER);
      assert.equal(response.finishReason, 'stop');
      assert.deepEqual(response.toolCalls, []);
      assert.doesNotMatch(JSON.stringify(response), /pdf_browse/u);
      assert.ok(response.assistant?.replay, 'the turn can be taken back');
      assertUnique(response.assistant.replay.items.map((item) => item.id), 'replay ids');
      assert.ok(hasNotice(response.fidelity, DOCUMENT_NOTICE), JSON.stringify(response.fidelity));
    });

    it(`a Chat stream on ${lane.name} streams the answer and ends with stop, with no trace of xAI's tool`, async () => {
      const wire = documentTool();
      const deltas: ChatDelta[] = await drained(lane.stream(routerFor(wire), READ, { fidelity: 'strict' }));

      assert.equal(wire.bodies[0]?.['stream'], true);
      assert.equal(deltas.map((delta) => delta.text ?? '').join(''), XAI_DOCUMENT_TOOL_ANSWER);
      assert.equal(deltas.at(-1)?.finishReason, 'stop', JSON.stringify(deltas.at(-1)));
      assert.deepEqual(deltas.filter((delta) => delta.toolCallDelta !== undefined), []);
      assert.doesNotMatch(JSON.stringify(deltas), /pdf_browse/u);
      assert.ok(hasNotice(deltas[0]?.fidelity, DOCUMENT_NOTICE), JSON.stringify(deltas[0]));
      const replay = deltas.at(-1)?.assistant?.replay;
      assert.ok(replay, 'the stream ends on a turn that can be taken back');
      assertUnique(replay.items.map((item) => item.id), 'streamed replay ids');
    });

    // A Chat request cannot ask for xAI's encrypted reasoning (it has no
    // include), so the Chat lane withholds that state, says so, and a later
    // turn sends the reasoning back without the ids xAI resolves only with it.
    it(`a Chat call on ${lane.name} takes back the turn, sending xAI no id of the router's own`, async () => {
      const wire = documentTool();
      const router = routerFor(wire);
      const first: ChatResponse = await lane.create(router, READ, { fidelity: 'strict' });
      assert.ok(first.assistant);
      assert.ok(hasNotice(first.fidelity, 'provider.xai.reasoning_state_withheld'), JSON.stringify(first.fidelity));

      const second = await lane.create(router, { messages: [...READ.messages, first.assistant, { role: 'user', content: 'Thanks.' }] }, { fidelity: 'strict' });
      assert.equal(second.text, XAI_DOCUMENT_TOOL_ANSWER);
      assert.equal(wire.bodies.length, 2);
      assertNativeReplay(wire.bodies[1], 'chat follow-up');
      const { items, reasoning } = sentInput(wire.bodies[1]);
      assert.ok(reasoning.length > 0, JSON.stringify(items.map((item) => item['type'])));
      assert.deepEqual(reasoning.filter((item) => item['id'] !== undefined || item['encrypted_content'] !== undefined), []);
      assert.ok(items.some((item) => item['type'] === 'message' && item['role'] === 'assistant' && JSON.stringify(item['content']).includes(XAI_DOCUMENT_TOOL_ANSWER)));
    });
  }

  for (const streamed of [false, true]) {
    it(`respond takes back a ${streamed ? 'streamed' : 'buffered'} turn, sending each reasoning segment with xAI's own id and its own state`, async () => {
      const wire = documentTool();
      const router = routerFor(wire);
      const first = streamed
        ? completedOf(await drained(streamResponseEvents(router, QUESTION, { fidelity: 'strict' })))
        : await createResponse(router, QUESTION, { fidelity: 'strict' });
      assert.equal(wire.bodies[0]?.['stream'] === true, streamed);
      const input: InputItem[] = [...QUESTION.input, ...first.output, { type: 'message', role: 'user', content: 'Thanks.' }];

      const second = await createResponse(router, { ...QUESTION, input }, { fidelity: 'strict' });
      assert.equal(answerOf(second.output), XAI_DOCUMENT_TOOL_ANSWER);
      assert.equal(wire.bodies.length, 2);
      assert.deepEqual(wire.bodies[1]?.['include'], ['reasoning.encrypted_content']);
      assertNativeReplay(wire.bodies[1], 'responses follow-up');
      const { reasoning } = sentInput(wire.bodies[1]);
      assert.deepEqual(
        reasoning.filter((item) => item['encrypted_content'] !== undefined).map((item) => ({ id: item['id'], encrypted_content: item['encrypted_content'] })),
        REASONING_STATES.map((state) => ({ id: NATIVE_REASONING_ID, encrypted_content: state })),
      );
    });
  }
});
