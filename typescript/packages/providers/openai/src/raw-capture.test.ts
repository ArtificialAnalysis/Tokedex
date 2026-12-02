import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { openAiContractFixtures } from './contract.fixtures.js';
import { createCompiledOpenAiResponsesClient, openai } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// Canonical streams report each parsed native event for audit capture.

const RESPONSES_STREAM = [
  { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', sequence_number: 2, output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'Hi', logprobs: [] },
  { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi', annotations: [] }] } },
  { type: 'response.completed', sequence_number: 4, response: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
];

const policy = {
  deploymentModel: 'gpt-5.6-luna',
  origin: 'https://router.test',
  nativeOperationId: 'openai.responses.create' as const,
  requestContractId: 'openai.responses.request.v1' as const,
  behaviorContractId: 'behavior.openai.responses.explicit-cache-breakpoints.v1' as const,
  mode: 'explicit' as const,
  ttl: '30m' as const,
  placements: ['message.input_text', 'message.input_image', 'function_call_output.input_text'] as const,
  maxBreakpoints: 4,
};

function sseBody(events: readonly unknown[]): string {
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
}

function dataPayloads(body: string): unknown[] {
  return body.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)) as unknown);
}

function streamFetch(body: string): typeof fetch {
  return async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function capturedStream(provider: ProviderClient, request: CanonicalResponseRequest, captured: unknown[] = []): Promise<unknown[]> {
  const ctx: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRawEvent: (raw) => captured.push(raw),
  };
  for await (const _event of provider.streamEvents!(request, ctx)) void _event;
  return captured;
}

describe('OpenAI native stream capture', () => {

  it('reports every parsed Responses event in order, on the compiled Responses client too', async () => {
    const body = sseBody(RESPONSES_STREAM);
    const provider = openai({ apiKey: 'sk-test', api: 'responses', fetch: streamFetch(body) });
    assert.deepEqual(await capturedStream(provider, { model: 'gpt-5', input: 'Hi' }), RESPONSES_STREAM);
    const compiled = createCompiledOpenAiResponsesClient(policy, { authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'sk-test'), baseUrl: 'https://router.test', fetch: streamFetch(body) }, () => {});
    assert.deepEqual(await capturedStream(compiled, { model: 'gpt-5.6-luna', input: 'Hi' }), RESPONSES_STREAM);
  });

  it('never reports an upstream credential error event, on every stream loop', async () => {
    const echoed = 'sk-echoed-by-the-provider';
    const [firstChunk] = dataPayloads(openAiContractFixtures.streaming!.basicStreamingSseBody);
    const chatBody = `data: ${JSON.stringify(firstChunk)}\n\ndata: ${JSON.stringify({ error: { type: 'authentication_error', code: 'invalid_api_key', message: `Incorrect API key provided: ${echoed}` } })}\n\n`;
    const responsesBody = `data: ${JSON.stringify(RESPONSES_STREAM[0])}\n\ndata: ${JSON.stringify({ type: 'error', code: 'invalid_api_key', message: `Incorrect API key provided: ${echoed}` })}\n\n`;
    const cases = [
      { label: 'Chat Completions', first: firstChunk, run: (captured: unknown[]) => capturedStream(openai({ apiKey: 'sk-test', api: 'chat_completions', fetch: streamFetch(chatBody) }), { model: 'gpt-4o-mini', input: 'Hi' }, captured) },
      { label: 'Responses', first: RESPONSES_STREAM[0], run: (captured: unknown[]) => capturedStream(openai({ apiKey: 'sk-test', api: 'responses', fetch: streamFetch(responsesBody) }), { model: 'gpt-5', input: 'Hi' }, captured) },
      { label: 'compiled Responses', first: RESPONSES_STREAM[0], run: (captured: unknown[]) => capturedStream(createCompiledOpenAiResponsesClient(policy, { authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'sk-test'), baseUrl: 'https://router.test', fetch: streamFetch(responsesBody) }, () => {}), { model: 'gpt-5.6-luna', input: 'Hi' }, captured) },
    ];
    for (const { label, first, run } of cases) {
      const captured: unknown[] = [];
      await assert.rejects(run(captured), ProviderError, label);
      assert.deepEqual(captured, [first], `${label}: only the event before the credential error is reported`);
      assert.equal(JSON.stringify(captured).includes(echoed), false, label);
    }
  });
});
