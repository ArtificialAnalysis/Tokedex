import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  createInvocationSecretRegistry,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import { createResponsesStreamDecoder } from './provider/stream-decoder.js';
import { decodeResponsesResponseObject } from './provider/decode-response.js';
import { encodeResponsesRequest } from './provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './provider/profile.js';
import { decodeCanonicalResponsesRequest } from './public/decode-request.js';
import { encodeCanonicalResponsesEvent } from './public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './public/encode-response.js';

// Key spellings below are the caller's own and must reach every hop unchanged.
const deferred = {
  type: 'function', name: 'get_order_status', description: 'Look up an order.', defer_loading: true,
  parameters: { type: 'object', properties: { order_id: { type: 'string' }, orderNote: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  output_schema: { type: 'object', properties: { shipped_at: { type: 'string' }, shippedAt: { type: 'string' } }, required: ['shippedAt'] },
};

// Codex executes the search itself and answers with the matching tools.
const clientForm = {
  tools: [{ type: 'tool_search', execution: 'client', description: 'Find tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } }],
  output: [
    { id: 'tsc_client', type: 'tool_search_call', status: 'completed', arguments: { query_text: 'order status', maxResults: 3 }, call_id: 'call_search', execution: 'client' },
  ],
  result: { type: 'tool_search_output', execution: 'client', call_id: 'call_search', status: 'completed', tools: [deferred] },
};

// The provider searches deferred tools itself and returns both items in one response.
const hostedForm = {
  tools: [{ type: 'tool_search' }, { type: 'namespace', name: 'orders', description: 'Order tools.', tools: [deferred] }],
  output: [
    { id: 'tsc_hosted', type: 'tool_search_call', status: 'completed', arguments: { paths: ['orders'], query_text: 'order status', maxResults: 3 }, call_id: null, execution: 'server' },
    { id: 'tso_hosted', type: 'tool_search_output', status: 'completed', call_id: null, execution: 'server', tools: [{ type: 'namespace', name: 'orders', description: 'Order tools.', tools: [deferred] }] },
    { id: 'fc_hosted', type: 'function_call', status: 'completed', call_id: 'call_order', name: 'get_order_status', namespace: 'orders', arguments: '{"order_id":"1234"}' },
  ],
  result: { type: 'function_call_output', call_id: 'call_order', output: 'shipped' },
};

const publicContext = { dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', fidelityPolicy: 'strict' } as const;
const providerIngress: ProviderIngressContext = { profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' };

function providerResponse(output: readonly unknown[]) {
  return decodeResponsesResponseObject({
    id: 'resp_provider', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'completed', output,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }, providerIngress);
}

function providerOutput(output: readonly unknown[]) {
  const response = providerResponse(output);
  return encodeCanonicalResponsesResponse({ responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] }, {
    dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict',
  })['output'];
}

function providerStreamedItems(output: readonly unknown[]) {
  const decoder = createResponsesStreamDecoder(providerIngress);
  const response = { id: 'resp_provider', object: 'response', model: 'gpt-5.6-luna', created_at: 1, status: 'in_progress', output: [] };
  const frames = [
    { type: 'response.created', sequence_number: 0, response },
    ...output.flatMap((item, index) => [
      { type: 'response.output_item.added', sequence_number: 1 + index * 2, output_index: index, item },
      { type: 'response.output_item.done', sequence_number: 2 + index * 2, output_index: index, item },
    ]),
    { type: 'response.completed', sequence_number: 1 + output.length * 2, response: { ...response, status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const events = frames.flatMap((frame) => decoder.decode(frame)).flatMap((event) => encodeCanonicalResponsesEvent(event, { ...publicContext, transport: 'sse' }));
  assert.deepEqual(decoder.finish(), []);
  const completed = events.find((event) => event['type'] === 'response.completed');
  return {
    done: events.filter((event) => event['type'] === 'response.output_item.done').map((event) => event['item']),
    completed: (completed?.['response'] as Record<string, unknown> | undefined)?.['output'],
  };
}

function replayed(body: Record<string, unknown>) {
  const sensitiveValues = createInvocationSecretRegistry(() => 'tool-search-test');
  try {
    const { request } = decodeCanonicalResponsesRequest(body, {
      request: { dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' },
      sensitiveValues,
    }).value;
    return { request, wire: encodeResponsesRequest(request, providerEgressContext(
      OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport()),
    )) };
  } finally { sensitiveValues.dispose(); }
}

describe('tool_search items', () => {
  for (const [name, form] of [['client-executed', clientForm], ['hosted', hostedForm]] as const) {
    it(`round-trips the ${name} form from the provider to the caller and back on a stateless replay`, () => {
      assert.deepEqual(providerOutput(form.output), form.output);
      const streamed = providerStreamedItems(form.output);
      assert.deepEqual(streamed.done, form.output);
      assert.deepEqual(streamed.completed, form.output);
      const input = [{ type: 'message', role: 'user', content: 'What is the status of order 1234?' }, ...form.output, form.result];
      const { wire } = replayed({ model: 'gpt-5.6-luna', store: false, tools: form.tools, tool_choice: 'auto', input });
      assert.deepEqual(wire['tools'], form.tools);
      assert.deepEqual(wire['input'], input.map((item) => {
        if (item.type !== 'function_call' || !('status' in item)) return item;
        const { status: _status, ...replayed } = item;
        return replayed;
      }));
    });
  }

  it('keeps a provider-executed search, its output and the next call in one assistant message', () => {
    const output = providerResponse(hostedForm.output).output;
    assert.deepEqual(output.map((item) => item.type), ['tool_search_call', 'tool_search_output', 'function_call']);
    assert.equal(new Set(output.map((item) => 'assistantMessageId' in item ? item.assistantMessageId : undefined)).size, 1);
    assert.equal(typeof (output[1] as { assistantMessageId?: unknown }).assistantMessageId, 'string');

    const input = [{ type: 'message', role: 'user', content: 'Status?' }, ...hostedForm.output, hostedForm.result];
    const { request } = replayed({ model: 'gpt-5.6-luna', store: false, tools: hostedForm.tools, input });
    const groups = (request.input as unknown as readonly Record<string, unknown>[]).slice(1, 4).map((item) => item['assistantMessageId']);
    assert.equal(typeof groups[0], 'string');
    assert.deepEqual(groups, [groups[0], groups[0], groups[0]]);
  });

});
