import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import {
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type IngressRequestContext,
  type JsonObject,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import { encodeCompiledAnthropicResponse } from '../anthropic/native/encode-response.js';
import { createAnthropicPublicStreamProjector } from '../anthropic/public-canonical.js';
import { createOpenAiChatPublicStreamProjector, encodeOpenAiChatPublicResponse } from '../openai-chat/public-canonical.js';
import { decodeResponsesResponse } from './provider/decode-response.js';
import { encodeResponsesRequest } from './provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { createResponsesStreamDecoder } from './provider/stream-decoder.js';
import { decodeCanonicalResponsesRequest } from './public/decode-request.js';
import { encodeCanonicalResponsesEvent } from './public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './public/encode-response.js';

const PUBLIC: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};
const DIRECT = { type: 'direct' };
const PROGRAM = { type: 'program', caller_id: 'prog_1' };

const ingress = (): ProviderIngressContext => ({ profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' });

const functionCall = (by: JsonObject): JsonObject => ({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"key":"a"}', status: 'completed', ...by });
/** Each kind of call OpenAI marks with what made it. */
const calls = (by: JsonObject): readonly JsonObject[] => [
  functionCall(by),
  { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'patch', input: 'one', status: 'completed', ...by },
  { type: 'shell_call', id: 'sh_1', call_id: 'call_3', action: { commands: ['date'] }, environment: null, status: 'completed', ...by },
  { type: 'apply_patch_call', id: 'ap_1', call_id: 'call_4', operation: { type: 'delete_file', path: 'a' }, status: 'completed', ...by },
];

const answer = (output: readonly JsonObject[], status = 'completed'): JsonObject => ({
  id: 'resp_native', object: 'response', model: 'fixture-model', created_at: 1, status, output,
  ...(status === 'completed' ? { usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 } } : {}),
});
const buffered = (output: readonly JsonObject[]) => decodeResponsesResponse(answer(output), ingress());
function streamed(output: readonly JsonObject[]) {
  const decoder = createResponsesStreamDecoder(ingress());
  let sequence = 0;
  const frames = [
    { type: 'response.created', response: answer([], 'in_progress') },
    ...output.flatMap((item, index) => [
      { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: index, item },
    ]),
    { type: 'response.completed', response: answer(output) },
  ].map((frame) => ({ ...frame, sequence_number: sequence++ }));
  return [...frames.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()];
}

/** The items a Responses client gets: buffered, and at each event of a stream that holds them. */
function received(output: readonly JsonObject[]): Readonly<Record<string, readonly unknown[]>> {
  const events = streamed(output).flatMap((event) => encodeCanonicalResponsesEvent(event, { ...PUBLIC, transport: 'sse' })) as readonly JsonObject[];
  const items = (type: string) => events.filter((event) => event['type'] === type).map((event) => event['item']);
  const completed = events.find((event) => event['type'] === 'response.completed')?.['response'] as JsonObject;
  return {
    buffered: encodeCanonicalResponsesResponse(buffered(output), PUBLIC)['output'] as readonly unknown[],
    added: items('response.output_item.added').map((item) => ({ ...item as JsonObject, status: 'completed' })),
    done: items('response.output_item.done'),
    completed: completed['output'] as readonly unknown[],
  };
}

/** What OpenAI is sent when a client replays these items. */
function replayed(items: readonly unknown[]): readonly JsonObject[] {
  const { request } = decodeCanonicalResponsesRequest(
    { model: 'fixture-model', input: [{ role: 'user', content: 'Hi' }, ...items] },
    { request: PUBLIC, sensitiveValues: createInvocationSecretRegistry() },
  ).value;
  const context = providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://host.example/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport([], 'strict')));
  return (encodeResponsesRequest(request, context)['input'] as readonly JsonObject[]).slice(1);
}

describe("the caller of a tool call in OpenAI's answer", () => {
  for (const [name, caller] of [['the model', DIRECT], ['a program', PROGRAM]] as const) {
    it(`reaches a Responses client as OpenAI spells it, when ${name} made the call`, () => {
      const output = calls({ caller });
      for (const [where, items] of Object.entries(received(output))) assert.deepEqual(items, output, where);
    });

    it(`goes back to OpenAI unchanged with each result, when ${name} made the call`, () => {
      for (const [where, items] of Object.entries(received(calls({ caller })))) {
        const results = [
          { type: 'function_call_output', call_id: 'call_1', output: 'found', caller },
          { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done', caller },
          { type: 'shell_call_output', call_id: 'call_3', output: [], max_output_length: 10, caller },
          { type: 'apply_patch_call_output', call_id: 'call_4', output: 'done', status: 'completed', caller },
        ];
        assert.deepEqual(replayed([...items, ...results]).map((item) => item['caller']), Array.from({ length: 8 }, () => caller), where);
      }
    });
  }

  it('is left out when OpenAI names none, and a client may send null back', () => {
    for (const [where, items] of Object.entries(received(calls({ caller: null })))) assert.deepEqual(items, calls({}), where);
    const results = [{ type: 'function_call_output', call_id: 'call_1', output: 'found' }, { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done' }];
    assert.ok(replayed([...calls({}), ...results].map((item) => ({ ...item, caller: null }))).every((item) => !('caller' in item)));
  });
});

describe('an answer whose caller a client API has no field for', () => {
  const chat = { id: 'chat_1', created: 1, model: 'fixture-model' };
  const chatStream = (by: JsonObject) => {
    const projector = createOpenAiChatPublicStreamProjector(chat);
    return streamed([functionCall(by)]).flatMap((event) => projector.project(event));
  };
  const messagesStream = (by: JsonObject) => {
    const projector = createAnthropicPublicStreamProjector({ model: 'fixture-model' });
    return streamed([functionCall(by)]).flatMap((event) => projector.project(event));
  };
  const writers: Readonly<Record<string, (by: JsonObject) => unknown>> = {
    'a Chat answer': (by) => encodeOpenAiChatPublicResponse(buffered([functionCall(by)]), chat),
    'a Chat stream': chatStream,
    'a Messages answer': (by) => encodeCompiledAnthropicResponse(buffered([functionCall(by)]), { id: 'msg_1', model: 'fixture-model' }),
    'a Messages stream': messagesStream,
  };
  for (const [name, write] of Object.entries(writers)) it(`${name} is the same when the model made the call, and refused when a program did`, () => {
    assert.deepEqual(write({ caller: DIRECT }), write({}));
    assert.throws(() => write({ caller: PROGRAM }), FidelityError);
  });
});
