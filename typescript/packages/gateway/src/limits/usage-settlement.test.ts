import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { ANTHROPIC_MESSAGES_PROFILE, createAnthropicStreamDecoder, decodeAnthropicResponse } from '@tokedex/codecs/anthropic';
import { createOpenAiChatStreamDecoder, decodeOpenAiChatResponse, OPENAI_CHAT_PROFILE } from '@tokedex/codecs/openai-chat';
import { decodeResponsesEvent, decodeResponsesResponse, OPENAI_RESPONSES_PROFILE } from '@tokedex/codecs/responses';
import type { LifecycleObserver, RouterLifecycleEvent } from '@tokedex/core';
import type { ProviderIngressContext } from '@tokedex/core/ir';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import type { SpendSettlement } from '@tokedex/ports';
import { createRequestMeter } from './meter.js';

const rates = { input: '1', output: '5' };
const pricer = { prices: () => [{ input: rates, card: compilePriceCard(rates), source: 'catalogue' as const, version: 'catalogue:test' }] };
const base = { protocol: 'responses', providerName: 'fixture', model: 'fixture-model', attempt: 0, routeIndex: 0, requestId: 'provider-call', at: '2026-11-06T00:00:00Z' } as const;

function emit(observer: LifecycleObserver<RouterLifecycleEvent>, event: Record<string, unknown>): void {
  observer({ ...base, ...event } as unknown as RouterLifecycleEvent);
}

/** What one attempt settles, once `answer` has told the meter's observer what the provider sent. */
function settle(answer: (observer: LifecycleObserver<RouterLifecycleEvent>) => void): readonly SpendSettlement[] {
  const settled: SpendSettlement[] = [];
  const meter = createRequestMeter({
    requestId: 'gateway-request', admittedAt: 0, scopes: [], pricer,
    settle: (entry) => settled.push(entry), now: () => 1,
    inputEstimate: () => 1_000, outputBound: () => 5, warn: () => undefined,
  });
  const observer = meter.observer();
  emit(observer, { stage: 'pre-submit', request: { model: 'fixture-model', input: 'hello' } });
  answer(observer);
  meter.finish();
  meter.finish();
  return settled;
}

describe('decoded provider usage settles spend', () => {
  for (const dialect of ['chat', 'responses'] as const) {
    const input = dialect === 'chat' ? 'prompt_tokens' : 'input_tokens';
    const output = dialect === 'chat' ? 'completion_tokens' : 'output_tokens';
    const context: ProviderIngressContext = {
      profile: dialect === 'chat' ? OPENAI_CHAT_PROFILE : OPENAI_RESPONSES_PROFILE,
      requestModel: 'fixture-model',
      publicResponseIdFor: () => 'resp_fixture',
    };
    const cases = [
      { name: 'absent', usage: undefined },
      { name: 'null', usage: null },
      { name: 'empty', usage: {} },
      { name: 'input only', usage: { [input]: 100 } },
      { name: 'output only', usage: { [output]: 4 } },
      { name: 'total only', usage: { total_tokens: 104 } },
      { name: 'complete', usage: { [input]: 100, [output]: 4, total_tokens: 104 }, expected: { inputTokens: 100, outputTokens: 4, costNanoUsd: 120_000 } },
      { name: 'reported zero', usage: { [input]: 0, [output]: 0, total_tokens: 0 }, expected: { inputTokens: 0, outputTokens: 0, costNanoUsd: 0 } },
    ];
    for (const streamed of [false, true]) for (const testCase of cases) {
      it(`${dialect} ${streamed ? 'streamed' : 'buffered'}: ${testCase.name}`, () => {
        const response = {
          id: 'upstream', model: 'fixture-model', status: 'completed', output: [],
          ...(testCase.usage === undefined ? {} : { usage: testCase.usage }),
        };
        const settled = settle((observer) => {
          if (streamed) {
            const decoder = dialect === 'chat' ? createOpenAiChatStreamDecoder(context) : undefined;
            const events = decoder === undefined
              ? decodeResponsesEvent({ type: 'response.completed', sequence_number: 0, response }, context)
              : [...decoder.decode({ id: 'upstream', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }], usage: testCase.usage }), ...decoder.finish()];
            for (const event of events) emit(observer, { stage: 'chunk', event });
          } else {
            const result = dialect === 'chat'
              ? decodeOpenAiChatResponse({ ...response, choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] }, context)
              : decodeResponsesResponse(response, context);
            emit(observer, { stage: 'completion', durationMs: 1, result });
          }
        });
        const expected = testCase.expected ?? { inputTokens: 1_000, outputTokens: 5, costNanoUsd: 1_025_000 };
        assert.deepEqual(settled.map((entry) => [entry.settlementId, entry.pricing, entry.usage, entry.costNanoUsd]), [[
          'gateway-request:1', testCase.expected === undefined ? 'estimated' : 'priced',
          { inputTokens: expected.inputTokens, outputTokens: expected.outputTokens }, expected.costNanoUsd,
        ]]);
      });
    }
  }

  // Messages has no other partial report: half of one is refused.
  for (const streamed of [false, true]) for (const [name, usage] of [['absent', undefined], ['null', null], ['empty', {}]] as const) {
    it(`messages ${streamed ? 'streamed' : 'buffered'}: ${name}`, () => {
      const context: ProviderIngressContext = { profile: ANTHROPIC_MESSAGES_PROFILE, requestModel: 'fixture-model', publicResponseIdFor: () => 'resp_fixture' };
      const message = { id: 'upstream', type: 'message', role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', stop_sequence: null, usage };
      const settled = settle((observer) => {
        if (!streamed) return emit(observer, { stage: 'completion', durationMs: 1, result: decodeAnthropicResponse(message, context) });
        const decoder = createAnthropicStreamDecoder(context);
        const events = [
          { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
          { type: 'message_stop' },
        ];
        for (const event of events.flatMap((sent) => decoder.decode(sent.type, sent))) emit(observer, { stage: 'chunk', event });
      });
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage, entry.costNanoUsd]), [['estimated', { inputTokens: 1_000, outputTokens: 5 }, 1_025_000]]);
    });
  }
});
