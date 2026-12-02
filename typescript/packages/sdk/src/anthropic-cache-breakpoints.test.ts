import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import * as z from 'zod';

import { anthropic } from '@tokedex/anthropic';
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse } from '@tokedex/codecs/openai-chat';
import { chat, createRouter, respond, tool, type ChatRequest, type ChatResponse, type TokedexRouter } from '@tokedex/core';

const reply = {
  id: 'msg_cache', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function transport() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { bodies, fetch };
}

function router(fetch: typeof globalThis.fetch, baseUrl?: string): TokedexRouter {
  return createRouter({ routes: [{ provider: anthropic({ apiKey: 'k', fetch, ...(baseUrl === undefined ? {} : { baseUrl }) }), model: 'claude-sonnet-5' }] });
}

// The SDK Chat projection over canonical execution, as the compiled Router serves it.
async function createChat(target: TokedexRouter, input: Omit<ChatRequest, 'model'>): Promise<ChatResponse> {
  return encodeReplayableChatSdkResponse(await respond(target, decodeChatSdkRequest({ ...input, model: target.routes[0]!.model })));
}

function markedText(body: Record<string, unknown> | undefined): string[] {
  const marked: string[] = [];
  for (const block of (body?.['system'] ?? []) as Array<Record<string, unknown>>) {
    if (block['cache_control'] !== undefined) marked.push(`system:${String(block['text'])}`);
  }
  for (const message of (body?.['messages'] ?? []) as Array<{ role: string; content: Array<Record<string, unknown>> }>) {
    for (const block of message.content) {
      if (block['cache_control'] !== undefined) marked.push(`${message.role}:${String(block['text'])}`);
    }
  }
  return marked;
}

describe('SDK: prompt caching on Anthropic routes', () => {

  // A gateway may route the Messages request to a target that cannot honour a
  // breakpoint, and a strict one refuses the whole request.
  it('adds no breakpoint of its own through a gateway base URL', async () => {
    const lookup = tool({ name: 'lookup', description: 'Look it up.', parameters: z.object({ q: z.string() }), execute: async () => 'found' });
    const toolCacheControls = (body: Record<string, unknown> | undefined) =>
      ((body?.['tools'] ?? []) as Array<Record<string, unknown>>).map((entry) => entry['cache_control']);

    const direct = transport();
    await createChat(router(direct.fetch), { messages: [{ role: 'user', content: 'Look x up.' }], tools: [lookup] });
    assert.deepEqual(toolCacheControls(direct.bodies[0]), [{ type: 'ephemeral' }]);

    const gateway = transport();
    const viaGateway = router(gateway.fetch, 'https://gateway.test');
    await createChat(viaGateway, { messages: [{ role: 'user', content: 'Look x up.' }], tools: [lookup] });
    assert.deepEqual(toolCacheControls(gateway.bodies[0]), [undefined]);
    await respond(viaGateway, { model: 'claude-sonnet-5', instructions: 'Be brief.', input: 'Look x up.', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] });
    assert.deepEqual(toolCacheControls(gateway.bodies[1]), [undefined]);
    assert.deepEqual(markedText(gateway.bodies[1]), []);
  });

  // Core's chat() takes the older Chat path, which places none of its own but
  // sends the caller's.
  it('sends a caller breakpoint on the canonical projection and on core chat()', async () => {
    const messages = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: [{ type: 'text', text: 'first', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', ttl: '1h' } }] },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'second' },
    ] as const;
    const lanes = [
      (target: TokedexRouter) => createChat(target, { messages }),
      (target: TokedexRouter) => chat(target, { messages }),
    ];
    for (const lane of lanes) {
      const wire = transport();
      await lane(router(wire.fetch));
      const user = (wire.bodies[0]?.['messages'] as Array<{ content: Array<Record<string, unknown>> }>)[0];
      assert.deepEqual(user?.content, [{ type: 'text', text: 'first', cache_control: { type: 'ephemeral', ttl: '1h' } }]);
      assert.deepEqual(markedText(wire.bodies[0]), ['user:first']);
    }
  });

});
