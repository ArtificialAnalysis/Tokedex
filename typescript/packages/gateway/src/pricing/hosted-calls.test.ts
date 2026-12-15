import assert from 'node:assert/strict';
import { it } from 'vitest';
import { ANTHROPIC_MESSAGES_PROFILE, decodeAnthropicResponse } from '@tokedex/codecs/anthropic';
import { decodeGeminiResponse, GEMINI_PROFILE } from '@tokedex/codecs/google';
import { createHostedCallTally, responseHostedCalls } from './hosted-calls.js';

it('charges only successful Messages searches in both buffered and streamed responses', () => {
  const search = (id: string, content: unknown) => [
    { type: 'server_tool_use', id, name: 'web_search', input: { query: 'example' } },
    { type: 'web_search_tool_result', tool_use_id: id, content },
  ];
  const response = decodeAnthropicResponse({
    id: 'msg_search', type: 'message', role: 'assistant', model: 'fixture', stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 20 },
    content: [
      ...search('failed', { type: 'web_search_tool_result_error', error_code: 'unavailable' }),
      ...search('retry', []),
    ],
  }, { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_search' }, 'anthropic', { translateWebSearch: true }).responses[0]!;
  assert.deepEqual(responseHostedCalls(response, []), { web_search: 1 });
  const tally = createHostedCallTally();
  for (const item of response.output) {
    tally.note({ ...item, status: 'in_progress' });
    tally.note(item);
  }
  tally.noteResponse(response);
  tally.noteResponse(response);
  assert.deepEqual(tally.counts(), { web_search: 1 });
});

it('charges repeated Gemini search queries once across streamed calls and terminal grounding', () => {
  const call = (id: string, queries: string[]) => ({ toolCall: { toolType: 'GOOGLE_SEARCH_WEB', id, args: { queries } } });
  const response = decodeGeminiResponse({ candidates: [{
    content: { role: 'model', parts: [call('one', ['a', 'a', 'b']), call('two', ['b', 'a'])] },
    groundingMetadata: { webSearchQueries: ['b', 'c', 'c', ''] }, finishReason: 'STOP',
  }] }, { profile: GEMINI_PROFILE, publicResponseIdFor: () => 'resp_search' }).responses[0]!;
  const tally = createHostedCallTally();
  for (const item of response.output) tally.note(item);
  assert.deepEqual(tally.counts(), { web_search: 2 });
  tally.noteResponse(response);
  for (const item of response.output) tally.note(item);
  tally.noteResponse(response);
  assert.deepEqual(tally.counts(), { web_search: 3 });
  assert.deepEqual(responseHostedCalls(response, []), { web_search: 3 });
});

it('counts a resumed Chat search once even when the provider never confirms success', () => {
  const tally = createHostedCallTally();
  const item = { type: 'web_search_call', id: 'attempt', action: { type: 'search', query: 'example' } };
  tally.note({ ...item, status: 'in_progress' });
  tally.note({ ...item, status: 'failed' });
  assert.deepEqual(tally.counts(), { web_search: 1 });
});
