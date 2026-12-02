import { decodeChatSdkRequest } from '@tokedex/codecs/openai-chat';
import { RouterError, chat, createRouter, respond } from '@tokedex/core';
import { promptCacheAffinity } from '@tokedex/core/provider-utils';
import { openai } from '@tokedex/openai';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

// Core's chat() sends a call through `provider.chat()`, and the canonical
// projection the compiled Router serves sends it through `invoke`; OpenAI's
// own request options must reach OpenAI the same way on either path.

const CHAT_OPTIONS = {
  prompt_cache_key: 'conversation-1',
  prompt_cache_retention: '24h',
  safety_identifier: 'user-hash',
  prediction: { type: 'content', content: 'draft' },
};
// The Responses API has no predicted output, so the default lane compares the rest.
const { prediction: _prediction, ...RESPONSES_OPTIONS } = CHAT_OPTIONS;

const COMPLETION = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'gpt-test',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const RESPONSE = {
  id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-test', status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};

const LANES = ['canonical', 'chat', 'stop sequences'] as const;

async function sent(api: 'chat_completions' | 'responses', lane: typeof LANES[number], options: Record<string, unknown>) {
  const bodies: { readonly path: string; readonly body: Record<string, unknown> }[] = [];
  const provider = openai({
    apiKey: 'synthetic-key', baseUrl: 'https://openai.test', api,
    fetch: async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
      bodies.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json(path.endsWith('/responses') ? RESPONSE : COMPLETION);
    },
  });
  const router = createRouter({ routes: [{ provider, model: 'gpt-test' }] });
  const request = {
    messages: [{ role: 'user' as const, content: 'Hi' }],
    providerOptions: { openai: options },
    ...(lane === 'stop sequences' ? { stopSequences: ['END'] } : {}),
  };
  if (lane === 'canonical') await respond(router, decodeChatSdkRequest({ ...request, model: 'gpt-test' }), { promptCacheScope: 'fixture-owner' });
  else await chat(router, request, { promptCacheScope: 'fixture-owner' });
  assert.equal(bodies.length, 1);
  return bodies[0]!;
}

describe('SDK OpenAI request options', () => {
  for (const lane of LANES) {
    it(`sends them to Chat Completions on the ${lane} lane`, async () => {
      const { path, body } = await sent('chat_completions', lane, CHAT_OPTIONS);
      assert.equal(path, '/v1/chat/completions');
      for (const [key, value] of Object.entries(CHAT_OPTIONS)) assert.deepEqual(body[key], key === 'prompt_cache_key' ? await promptCacheAffinity('openai', 'gpt-test', 'fixture-owner', String(value)) : value, key);
    });

  }

  it('still refuses moderation, which Chat Completions does not take', async () => {
    await assert.rejects(sent('chat_completions', 'stop sequences', { moderation: { model: 'omni-moderation-latest' } }),
      (error: unknown) => error instanceof RouterError && error.data.kind === 'Configuration' && error.data.subkind === 'UnsupportedRequest');
  });
});
