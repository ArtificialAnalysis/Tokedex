import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { IngressRequestContext, ProviderIngressContext } from '@tokedex/core/ir';
import { createResponsesStreamDecoder } from './provider/stream-decoder.js';
import { decodeResponsesEvent } from './provider/decode-event.js';
import { decodeResponsesResponse } from './provider/decode-response.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { encodeCanonicalResponsesEvent } from './public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './public/encode-response.js';

const ingress: ProviderIngressContext = {
  profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_placeholder',
};
const publicIngress: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses',
  transport: 'sse', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};

it('keeps provider search totals for billing across buffered and streamed Responses', () => {
  const base = {
    id: 'resp_placeholder', object: 'response', created_at: 1, model: 'fixture', status: 'completed',
    output: [{ id: 'ws_one', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'example' } }],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
  };
  const publicResponse = encodeCanonicalResponsesResponse(decodeResponsesResponse(base, ingress), publicIngress);
  for (const count of [0, 3, -1, 0.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
    for (const response of [
      { ...base, tool_usage: { web_search: { num_requests: count } } },
      { ...base, usage: { ...base.usage, server_side_tool_usage_details: { web_search_calls: count, x_search_calls: 7 } } },
    ]) {
      const expected = count === 0 || count === 3 ? count : undefined;
      const result = decodeResponsesResponse(response, ingress);
      assert.equal(result.responses[0]?.extensions?.['tokedex.usage']?.['web_search'], expected);
      assert.deepEqual(encodeCanonicalResponsesResponse(result, publicIngress), publicResponse);
      const [event] = decodeResponsesEvent({ type: 'response.completed', sequence_number: 1, response }, ingress);
      assert.ok(event && 'event' in event && event.event.type === 'response.completed');
      assert.equal(event.event.response.extensions?.['tokedex.usage']?.['web_search'], expected);
    }
  }
});

it('round-trips recorded web-search progress before action arrives and preserves terminal usage', () => {
  const response = {
    id: 'resp_placeholder', object: 'response', created_at: 1,
    status: 'in_progress', model: 'gpt-5.3-codex', output: [],
  };
  const recorded = [
    { type: 'response.created', sequence_number: 0, response },
    { type: 'response.in_progress', sequence_number: 1, response },
    { type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: {
      id: 'ws_placeholder', type: 'web_search_call', status: 'in_progress',
      internal_chat_message_metadata_passthrough: { turn_id: 'placeholder' },
      metadata: { turn_id: 'placeholder' },
    } },
    { type: 'response.web_search_call.in_progress', sequence_number: 3, output_index: 0, item_id: 'ws_placeholder' },
  ];
  const item = { type: 'web_search_call', id: 'ws_placeholder', status: 'completed', action: { type: 'search', query: 'example' } };
  const usage = {
    input_tokens: 4, output_tokens: 2, total_tokens: 6,
    input_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 1 },
  };
  const stream = [
    ...recorded,
    { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item },
    { type: 'response.completed', sequence_number: 5, response: {
      id: 'resp_placeholder', object: 'response', model: 'gpt-5.3-codex', created_at: 1,
      status: 'completed', output: [item], usage,
    } },
  ];
  const decoder = createResponsesStreamDecoder(ingress);
  const encoded = stream.flatMap((frame) => decoder.decode(frame).flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress)));
  assert.deepEqual(decoder.finish(), []);
  assert.deepEqual(encoded[2], recorded[2]);
  assert.deepEqual(encoded[3], recorded[3]);
  assert.deepEqual(encoded[4], stream[4]);
  assert.deepEqual((encoded[5]?.['response'] as Record<string, unknown>)['usage'], usage);
});

const partialCalls = [
  { type: 'file_search_call', status: 'in_progress' },
  { type: 'computer_call', status: 'in_progress', call_id: 'call_placeholder' },
  { type: 'code_interpreter_call', status: 'in_progress', code: null, outputs: null },
  { type: 'mcp_call', status: 'in_progress', server_label: 'placeholder', name: 'example' },
  { type: 'mcp_list_tools', server_label: 'placeholder' },
  { type: 'mcp_approval_request', server_label: 'placeholder', name: 'example' },
  { type: 'local_shell_call', status: 'in_progress', call_id: 'call_placeholder' },
  { type: 'shell_call', status: 'in_progress', call_id: 'call_placeholder', environment: { type: 'local' } },
  { type: 'apply_patch_call', status: 'in_progress', call_id: 'call_placeholder' },
  { type: 'tool_search_call', status: 'in_progress', call_id: 'call_placeholder', execution: 'server' },
  { type: 'program', status: 'in_progress', call_id: 'call_placeholder' },
];

for (const partial of partialCalls) {
  it(`preserves absent late fields on an added ${partial.type}`, () => {
    const frame = { type: 'response.output_item.added', sequence_number: 0, output_index: 0, item: { id: 'item_placeholder', ...partial } };
    const events = decodeResponsesEvent(frame, ingress);
    assert.deepEqual(events.flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress)), [frame]);
  });
}

for (const partial of [
  { type: 'file_search_call', status: 'searching' },
  { type: 'code_interpreter_call', status: 'interpreting' },
  { type: 'image_generation_call', status: 'generating' },
  { type: 'mcp_call', status: 'calling', server_label: 'placeholder', name: 'example' },
]) {
  it(`preserves ${partial.status} on added items and streaming snapshots`, () => {
    const item = { id: 'item_placeholder', ...partial };
    const frame = { type: 'response.output_item.added', sequence_number: 0, output_index: 0, item };
    assert.deepEqual(decodeResponsesEvent(frame, ingress).flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress)), [frame]);
    for (const status of ['in_progress', 'incomplete', 'failed']) {
      const snapshot = { type: `response.${status}`, sequence_number: 0, response: {
        id: 'resp_placeholder', object: 'response', model: 'example', created_at: 1, status, output: [item],
      } };
      const encoded = decodeResponsesEvent(snapshot, ingress).flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress));
      assert.deepEqual((encoded[0]?.['response'] as Record<string, unknown>)['output'], [item]);
    }
  });
}


for (const item of [
  { type: 'web_search_call' }, { type: 'file_search_call' },
  { type: 'code_interpreter_call' },
  { type: 'mcp_list_tools', server_label: 'placeholder' },
  { type: 'local_shell_call', call_id: 'call_placeholder' },
  { type: 'shell_call', call_id: 'call_placeholder', environment: { type: 'local' } },
  { type: 'apply_patch_call', call_id: 'call_placeholder' },
  { type: 'tool_search_call', call_id: 'call_placeholder', execution: 'server' },
  { type: 'program', call_id: 'call_placeholder' },
]) {
  it(`still rejects a done ${item.type} missing required fields even with in-progress status`, () => {
    const partial = { id: 'item_placeholder', status: 'in_progress', ...item };
    assert.throws(() => decodeResponsesEvent({ type: 'response.output_item.done', sequence_number: 0, output_index: 0, item: partial }, ingress), TypeError);
    assert.throws(() => decodeResponsesResponse({ id: 'resp_placeholder', status: 'completed', output: [partial] }, ingress), TypeError);
  });
}

it('preserves in-progress calls in incomplete terminal snapshots', () => {
  const decoder = createResponsesStreamDecoder(ingress);
  const partial = { type: 'web_search_call', id: 'item_placeholder', status: 'in_progress' };
  const frame = { type: 'response.incomplete', sequence_number: 0, response: {
    id: 'resp_placeholder', object: 'response', model: 'example', created_at: 1,
    status: 'incomplete', output: [partial], incomplete_details: { reason: 'max_output_tokens' },
  } };
  const encoded = decoder.decode(frame).flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress));
  assert.deepEqual((encoded[0]?.['response'] as Record<string, unknown>)['output'], [partial]);
  assert.deepEqual(decoder.finish(), []);
});




for (const item of [
  { type: 'code_interpreter_call', code: '', complete: { container_id: 'container_placeholder' } },
  { type: 'program', call_id: 'call_placeholder', code: '', complete: { fingerprint: '' } },
  { type: 'program', call_id: 'call_placeholder', fingerprint: '', complete: { code: '' } },
]) {
  it(`accepts empty ${'code' in item ? 'code' : 'fingerprint'} on partial and complete ${item.type} items`, () => {
    const { complete, ...payload } = item;
    for (const [type, status, lateFields] of [
      ['response.output_item.added', 'in_progress', {}],
      ['response.output_item.done', 'completed', complete],
    ] as const) {
      const native = { id: 'item_placeholder', status, ...payload, ...lateFields };
      const events = decodeResponsesEvent({ type, sequence_number: 0, output_index: 0, item: native }, ingress);
      const encoded = events.flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress));
      assert.deepEqual(encoded[0]?.['item'], native);
    }
  });
}

it('rejects finished added items and non-progress snapshots with missing final fields', () => {
  for (const status of ['completed', 'failed', 'incomplete']) {
    const item = { type: 'web_search_call', id: 'item_placeholder', status };
    assert.throws(() => decodeResponsesEvent({ type: 'response.output_item.added', sequence_number: 0, output_index: 0, item }, ingress), TypeError);
    assert.throws(() => decodeResponsesResponse({ id: 'resp_placeholder', status: 'incomplete', output: [item] }, ingress), TypeError);
  }
});



it('retains partial calls in streaming queued snapshots and non-streaming terminal bodies', () => {
  const item = { type: 'web_search_call', id: 'item_placeholder', status: 'in_progress' };
  const response = { id: 'resp_placeholder', object: 'response', model: 'example', created_at: 1, status: 'queued', output: [item] };
  const events = decodeResponsesEvent({ type: 'response.queued', sequence_number: 0, response }, ingress);
  const encoded = events.flatMap((event) => encodeCanonicalResponsesEvent(event, publicIngress));
  assert.deepEqual((encoded[0]?.['response'] as Record<string, unknown>)['output'], [item]);
  for (const status of ['incomplete', 'failed', 'cancelled']) {
    const result = decodeResponsesResponse({ ...response, status }, ingress);
    const partial = result.responses[0]?.output[0];
    assert.ok(partial?.type === 'opaque');
    assert.equal(partial.nativeType, 'web_search_call');
    assert.deepEqual(partial.data, item);
  }
});
