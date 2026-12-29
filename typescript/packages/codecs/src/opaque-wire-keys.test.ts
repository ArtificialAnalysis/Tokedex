import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type ModelStreamEvent,
  type IngressRequestContext,
  type ProviderIngressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { decodeResponsesEvent } from './responses/provider/decode-event.js';
import { decodeResponsesResponse } from './responses/provider/decode-response.js';
import { encodeResponsesRequest } from './responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';
import { encodeCanonicalResponsesEvent } from './responses/public/encode-event.js';
import { encodeCanonicalResponsesResponse } from './responses/public/encode-response.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { decodeAnthropicResponse } from './anthropic/provider/decode-response.js';
import { encodeAnthropicRequest } from './anthropic/provider/encode-request.js';
import { createAnthropicPublicStreamProjector } from './anthropic/public-canonical.js';

// Opaque payloads are whatever the provider sent: decoding must not rename
// their keys, or egress hands the caller (or the provider, on replay) keys
// the provider never used.

function ingressContext(dialect: ProviderProfile['dialect']): ProviderIngressContext {
  const profile: ProviderProfile = {
    id: `${dialect}:opaque`, provider: 'test', dialect, capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  };
  return { profile, publicResponseIdFor: () => 'resp_public' };
}

const RESPONSES_INGRESS: IngressRequestContext = {
  dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01',
};

const UNMODELLED_ITEM = { type: 'future_call', id: 'fc_future', call_id: 'call_1', nested_args: { Mixed_Key: 1, camelKey: 2 } };
const UNKNOWN_ANNOTATION = { type: 'future_citation', start_index: 0, source_ref: { file_id: 'f_1', pageRange: [1, 2] } };

function responsesResult(): ReturnType<typeof decodeResponsesResponse> {
  return decodeResponsesResponse({
    id: 'resp_upstream', model: 'gpt-test', created_at: 1, completed_at: 2, status: 'completed',
    output: [
      { type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'answer', annotations: [UNKNOWN_ANNOTATION] }] },
      UNMODELLED_ITEM,
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }, ingressContext('openai.responses'));
}

describe('opaque payloads keep their wire keys', () => {
  it('Responses: an unmodelled output item and an unknown annotation reach public egress unrenamed', () => {
    const wire = encodeCanonicalResponsesResponse(responsesResult(), RESPONSES_INGRESS);
    const output = wire['output'] as readonly Record<string, unknown>[];
    assert.deepEqual((output[0]?.['content'] as readonly Record<string, unknown>[])[0]?.['annotations'], [UNKNOWN_ANNOTATION]);
    assert.deepEqual(output[1], UNMODELLED_ITEM);
  });

  it('Responses: a replayed unmodelled item and unknown annotation reach the provider unrenamed', () => {
    const response = responsesResult().responses[0] as CanonicalResponse;
    const body = encodeResponsesRequest(
      { model: 'gpt-test', input: response.output },
      providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport())),
    ) as unknown as { input: readonly unknown[] };
    const message = body.input[0] as { content: readonly { annotations: readonly unknown[] }[] };
    assert.deepEqual(message.content[0]?.annotations, [UNKNOWN_ANNOTATION]);
    assert.deepEqual(body.input[1], UNMODELLED_ITEM);
  });

  it('Responses: unmodelled and hosted-tool progress stream events reach public egress unrenamed', () => {
    const context = ingressContext('openai.responses');
    const opaque = { type: 'response.future_event', sequence_number: 4, item_id: 'fc_future', delta_payload: { Mixed_Key: 'x' } };
    const progress = { type: 'response.mcp_call.in_progress', sequence_number: 5, item_id: 'mcp_1', output_index: 1, server_label: 'docs' };
    for (const raw of [opaque, progress]) {
      const [wrapped] = decodeResponsesEvent(raw, context);
      assert.ok(wrapped !== undefined);
      const [encoded] = encodeCanonicalResponsesEvent(wrapped, RESPONSES_INGRESS);
      for (const [key, value] of Object.entries(raw)) assert.deepEqual((encoded as Record<string, unknown>)[key], value, `${raw.type}.${key}`);
      assert.equal(Object.keys(encoded as object).some((key) => /[A-Z]/u.test(key)), false, `${raw.type}: ${Object.keys(encoded as object).join()}`);
    }
  });

  it('Anthropic: raw settings take wire names, but for the JSON the caller named', () => {
    const named = { type: 'object', properties: { userName: { type: 'string' } } };
    const raw = {
      system: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png' } }], thinking: { type: 'enabled', budgetTokens: 1024 },
      tools: [{ name: 'lookup', inputSchema: named, inputExamples: [{ userName: 'a' }] }], outputConfig: { format: { type: 'json_schema', schema: named } },
    };
    const wire = {
      system: [{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }], thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'lookup', input_schema: named, input_examples: [{ userName: 'a' }] }], output_config: { format: { type: 'json_schema', schema: named } },
    };
    const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://provider.test/v1/messages', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport()), 64);
    for (const fields of [{ extensions: { 'anthropic.messages': raw } }, { providerOptions: { other: { anthropic: raw } } }]) {
      const { model: _model, messages: _messages, max_tokens: _limit, ...sent } = { ...encodeAnthropicRequest({ model: 'claude-test', input: 'Hi', ...fields }, context) };
      assert.deepEqual(sent, wire);
    }
  });

  it('Anthropic: a buffered citation reaches public egress and replay unrenamed', () => {
    const citation = { type: 'web_search_result_location', cited_text: 'quoted', url: 'https://example.test', title: 'Example', encrypted_index: 'enc', futureField: { Mixed_Key: 1 } };
    const decoded = decodeAnthropicResponse({
      id: 'msg_upstream', type: 'message', model: 'claude-test', role: 'assistant',
      content: [{ type: 'text', text: 'answer', citations: [citation] }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }, ingressContext('anthropic.messages'));
    const message = (decoded.responses[0] as CanonicalResponse).output[0];
    assert.ok(message?.type === 'message' && typeof message.content !== 'string');
    const part = message.content[0];
    assert.ok(part?.type === 'output_text');

    const current = { ...(decoded.responses[0] as CanonicalResponse), output: [], status: 'in_progress' as const };
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event });
    const projector = createAnthropicPublicStreamProjector();
    const frames = [
      ...projector.project(wrap({ type: 'response.created', sequenceNumber: 0, responseId: current.id, response: current })),
      ...projector.project(wrap({ type: 'response.output_item.added', sequenceNumber: 1, responseId: current.id, outputIndex: 0, item: { ...message, content: [] } })),
      ...projector.project(wrap({ type: 'response.content_part.added', sequenceNumber: 2, responseId: current.id, itemId: message.id, outputIndex: 0, contentIndex: 0, part })),
    ];
    const deltas = frames
      .map((frame) => JSON.parse(/^event: [^\n]+\ndata: (.+)\n\n$/su.exec(frame)?.[1] ?? 'null') as { delta?: { type?: string; citation?: unknown } } | null)
      .filter((data) => data?.delta?.type === 'citations_delta');
    assert.deepEqual(deltas.map((data) => data?.delta?.citation), [citation]);

    const body = encodeAnthropicRequest(
      { model: 'claude-test', input: [{ type: 'message', role: 'user', content: 'q' }, message] },
      providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://provider.test/v1/messages', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport()), 128_000),
    ) as unknown as { messages: readonly { content: readonly Record<string, unknown>[] }[] };
    assert.deepEqual(body.messages[1]?.content[0]?.['citations'], [citation]);
  });
});
