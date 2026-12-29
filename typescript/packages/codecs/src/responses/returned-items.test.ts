import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { IngressRequestContext, JsonObject, ProviderIngressContext } from '@tokedex/core/ir';
import { decodeResponsesResponse } from './provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { createResponsesStreamDecoder } from './provider/stream-decoder.js';
import { encodeCanonicalResponsesEvent } from './public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './public/encode-response.js';

const PUBLIC: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};
const ingress = (): ProviderIngressContext => ({ profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' });
const answer = (output: readonly JsonObject[], fields: JsonObject = {}): JsonObject => ({
  id: 'resp_native', object: 'response', model: 'fixture-model', created_at: 1, status: 'completed', output,
  usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 }, ...fields,
});
const text = (id: string): JsonObject => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: id, annotations: [] }] });

/** The answer a Responses client gets, buffered and at the end of a stream. */
function received(raw: JsonObject): readonly JsonObject[] {
  const decoder = createResponsesStreamDecoder(ingress());
  const frames = [
    { type: 'response.created', response: { ...raw, status: 'in_progress', output: [], usage: null } },
    ...(raw['output'] as readonly JsonObject[]).flatMap((item, index) => [
      { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: index, item },
    ]),
    { type: 'response.completed', response: raw },
  ].map((frame, sequence) => ({ ...frame, sequence_number: sequence }));
  const events = [...frames.flatMap((frame) => decoder.decode(frame)), ...decoder.finish()]
    .flatMap((event) => encodeCanonicalResponsesEvent(event, { ...PUBLIC, transport: 'sse' })) as readonly JsonObject[];
  return [
    JSON.parse(JSON.stringify(encodeCanonicalResponsesResponse(decodeResponsesResponse(raw, ingress()), PUBLIC))) as JsonObject,
    events.find((event) => event['type'] === 'response.completed')!['response'] as JsonObject,
  ];
}

describe("the items of OpenAI's answer", () => {
  it('may hold a tool result between other items, which ends the message before it', () => {
    const output = [
      text('msg_1'),
      { type: 'shell_call', id: 'sh_1', call_id: 'call_1', action: { commands: ['date'], timeout_ms: null }, environment: null, status: 'completed' },
      { type: 'shell_call_output', id: 'sho_1', call_id: 'call_1', output: [], max_output_length: null, status: 'completed' },
      text('msg_2'),
    ];
    for (const { output: items } of received(answer(output))) assert.deepEqual(items, output);
    const groups = decodeResponsesResponse(answer(output), ingress()).responses[0]!.output.map((item) => ('assistantMessageId' in item ? item.assistantMessageId : undefined));
    assert.equal(groups[0], groups[1]);
    assert.equal(groups[2], undefined);
    assert.notEqual(groups[3], groups[0]);
  });

  it('may give a local shell result only the ID of its call', () => {
    const result = { type: 'local_shell_call_output', id: 'call_1', output: 'done', status: 'completed' };
    for (const { output } of received(answer([result]))) assert.deepEqual(output, [{ ...result, call_id: 'call_1' }]);
  });

  it('may hold a tool result made of parts', () => {
    const result = { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', status: 'completed', output: [{ type: 'input_text', text: 'found' }, { type: 'input_image', file_id: 'file_1', detail: 'low' }] };
    for (const { output } of received(answer([result]))) assert.deepEqual(output, [result]);
  });
});

it("keeps the names a caller chose for a prompt's variables", () => {
  const prompt = { id: 'pmpt_1', version: '2', variables: { user_name: 'Ada', userName: 'Grace' } };
  for (const received_ of received(answer([text('msg_1')], { prompt }))) assert.deepEqual(received_['prompt'], prompt);
});
