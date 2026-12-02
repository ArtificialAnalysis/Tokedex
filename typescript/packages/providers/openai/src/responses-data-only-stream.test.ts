import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { CanonicalRequestContext } from '@tokedex/core';
import { openai } from './index.js';

const context: CanonicalRequestContext = {
  signal: new AbortController().signal,
  promptCacheScope: 'fixture-owner',
  fidelity: { policy: 'strict', providerProfileId: 'openai:responses', fidelity: 'native', degradations: [] },
};

const request: CanonicalResponseRequest = {
  model: 'fixture-model',
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say ready.' }] }],
};

const usage = { input_tokens: 9, output_tokens: 4, total_tokens: 13, output_tokens_details: { reasoning_tokens: 0 } };
const message = (text: string, status: string) => ({
  type: 'message', id: 'msg_1', role: 'assistant', status,
  content: text === '' ? [] : [{ type: 'output_text', text, annotations: [] }],
});
const response = (status: string, output: unknown[], withUsage: boolean) => ({
  id: 'resp_1', object: 'response', model: 'fixture-model', created_at: 1, status, output,
  ...(withUsage ? { usage } : {}),
});

// A data-only Responses stream: no `event:` lines, the nine event types in the
// order a live Bedrock Runtime stream carried them, then the terminator.
const frames: unknown[] = [
  { type: 'response.created', sequence_number: 0, response: response('in_progress', [], false) },
  { type: 'response.in_progress', sequence_number: 1, response: response('in_progress', [], false) },
  { type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: message('', 'in_progress') },
  { type: 'response.content_part.added', sequence_number: 3, item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', sequence_number: 4, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'rea', logprobs: [] },
  { type: 'response.output_text.delta', sequence_number: 5, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'dy λ', logprobs: [] },
  { type: 'response.output_text.done', sequence_number: 6, item_id: 'msg_1', output_index: 0, content_index: 0, text: 'ready λ', logprobs: [] },
  { type: 'response.content_part.done', sequence_number: 7, item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'ready λ', annotations: [] } },
  { type: 'response.output_item.done', sequence_number: 8, output_index: 0, item: message('ready λ', 'completed') },
  { type: 'response.completed', sequence_number: 9, response: response('completed', [message('ready λ', 'completed')], true) },
];
const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;

describe('a data-only Responses stream', () => {
  it('decodes to the full text and usage without event: lines', async () => {
    assert.ok(!body.includes('event:'));
    const provider = openai({
      api: 'responses', apiKey: 'sk-fixture', baseUrl: 'https://router.test',
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const events = [];
    for await (const { event } of provider.streamEvents!(request, context)) events.push(event);

    assert.deepEqual(events.map((event) => event.type), [
      'response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
      'response.output_text.delta', 'response.output_text.delta', 'response.output_text.done',
      'response.content_part.done', 'response.output_item.done', 'response.completed',
    ]);
    const deltas = events.flatMap((event) => event.type === 'response.output_text.delta' ? [event.delta] : []);
    assert.equal(deltas.join(''), 'ready λ');
    const completed = events.at(-1);
    assert.ok(completed?.type === 'response.completed');
    assert.equal(completed.response.status, 'completed');
    assert.deepEqual(completed.response.output, [{
      type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
      assistantMessageId: (completed.response.output[0] as { assistantMessageId?: string }).assistantMessageId,
      content: [{ type: 'output_text', text: 'ready λ', annotations: [] }],
    }]);
    assert.deepEqual(completed.response.usage, {
      inputTokens: 9, outputTokens: 4, totalTokens: 13, outputTokensDetails: { reasoningTokens: 0, answerTokens: 4 },
    });
  });
});
