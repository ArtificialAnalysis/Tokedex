import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { CanonicalRequestContext } from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';

import { anthropic, createCompiledAnthropicClient } from './client.js';

const reply = () => new Response(JSON.stringify({
  id: 'msg_cache_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

const streamReply = () => new Response(
  new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const record of [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ]) controller.enqueue(encoder.encode(`${record}\n\n`));
      controller.close();
    },
  }),
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

function recording(respond: () => Response) {
  const bodies: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return respond();
  };
  return { fetch, last: () => bodies.at(-1) as Record<string, unknown> };
}

const conversation: CanonicalResponseRequest = {
  model: 'claude-sonnet-5',
  maxOutputTokens: 64,
  instructions: 'Be brief.',
  input: [
    { type: 'message', role: 'user', content: 'first' },
    { type: 'message', role: 'assistant', content: 'one', assistantMessageId: 'a1' },
    { type: 'message', role: 'user', content: 'second' },
    { type: 'message', role: 'assistant', content: 'two', assistantMessageId: 'a2' },
    { type: 'message', role: 'user', content: 'third' },
  ],
};

function context(placement?: 'caller'): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: 'anthropic:messages', fidelity: 'native', degradations: [] },
    ...(placement === undefined ? {} : { promptCachePlacement: placement }),
  };
}

const ephemeral = { type: 'ephemeral' };

function markedBlocks(body: Record<string, unknown>): string[] {
  const marked: string[] = [];
  for (const block of body.system as Array<Record<string, unknown>>) {
    if (block.cache_control !== undefined) marked.push(`system:${String(block.text)}`);
  }
  for (const message of body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>) {
    for (const block of message.content) {
      if (block.cache_control !== undefined) {
        assert.deepEqual(block.cache_control, ephemeral);
        marked.push(`${message.role}:${String(block.text)}`);
      }
    }
  }
  return marked;
}

describe('anthropic client: router-placed prompt-cache breakpoints', () => {
  const lanes = [
    {
      name: 'invoke',
      respond: reply,
      run: (provider: ReturnType<typeof anthropic>, ctx: CanonicalRequestContext) => provider.invoke!(conversation, ctx),
    },
    {
      name: 'streamEvents',
      respond: streamReply,
      run: async (provider: ReturnType<typeof anthropic>, ctx: CanonicalRequestContext) => {
        for await (const _event of provider.streamEvents!({ ...conversation, stream: true }, ctx)) { /* drain */ }
      },
    },
  ];

  for (const lane of lanes) {

  }

  test('places nothing of its own behind another base URL, unless the client opts in', async () => {
    for (const lane of lanes) {
      const gateway = recording(lane.respond);
      await lane.run(anthropic({ apiKey: 'k', baseUrl: 'https://gateway.test', fetch: gateway.fetch }), context());
      assert.deepEqual(markedBlocks(gateway.last()), [], lane.name);

      const optedIn = recording(lane.respond);
      await lane.run(anthropic({ apiKey: 'k', baseUrl: 'https://gateway.test', promptCachePlacement: 'automatic', fetch: optedIn.fetch }), context());
      assert.deepEqual(markedBlocks(optedIn.last()), ['system:Be brief.', 'user:first', 'user:second'], lane.name);
    }
  });

  test("Anthropic's own base URL keeps automatic placement, and the client can leave it to the caller", async () => {
    const spelled = recording(reply);
    await anthropic({ apiKey: 'k', baseUrl: 'https://api.anthropic.com/', fetch: spelled.fetch }).invoke!(conversation, context());
    assert.deepEqual(markedBlocks(spelled.last()), ['system:Be brief.', 'user:first', 'user:second']);

    const callerOwned = recording(reply);
    await anthropic({ apiKey: 'k', promptCachePlacement: 'caller', fetch: callerOwned.fetch }).invoke!(conversation, context());
    assert.deepEqual(markedBlocks(callerOwned.last()), []);
  });

  test('sends the breakpoints a request carries behind another base URL', async () => {
    const harness = recording(reply);
    const marked: CanonicalResponseRequest = {
      model: 'claude-sonnet-5',
      maxOutputTokens: 64,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look up x', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }] }],
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' }, promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } }],
    };
    await anthropic({ apiKey: 'k', baseUrl: 'https://gateway.test', fetch: harness.fetch }).invoke!(marked, context());
    const body = harness.last();
    assert.deepEqual((body.tools as Array<Record<string, unknown>>).map((tool) => tool.cache_control), [ephemeral]);
    assert.deepEqual((body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]?.content[0]?.cache_control, ephemeral);
  });


  describe('a compiled host that leaves placement to the caller', () => {
    const compiled = (fetch: typeof globalThis.fetch, promptCachePlacement?: 'caller') => createCompiledAnthropicClient({
      baseUrl: 'https://caller-placement-host.test/anthropic',
      authorize: async (request) => request.headers,
      maxOutputTokens: 64,
      messagesWire: { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'absent' },
      fetch,
      ...(promptCachePlacement === undefined ? {} : { promptCachePlacement }),
    }, () => {});
    const toolTurns: CanonicalResponseRequest = {
      ...conversation,
      model: 'fixture-caller-placement-model',
      tools: [
        { type: 'function', name: 'lookup_first', parameters: { type: 'object' } },
        { type: 'function', name: 'lookup_last', parameters: { type: 'object' } },
      ],
    };
    const toolMarks = (body: Record<string, unknown>) =>
      (body.tools as Array<Record<string, unknown>>).map((tool) => tool.cache_control === undefined ? '-' : String(tool.name));

    for (const lane of lanes) {
      test(`${lane.name}: adds no breakpoint of its own, where an unset option places them`, async () => {
        const run = (provider: ReturnType<typeof compiled>) => lane.name === 'invoke'
          ? provider.invoke!(toolTurns, context())
          : (async () => { for await (const _event of provider.streamEvents!({ ...toolTurns, stream: true }, context())) { /* drain */ } })();

        const unset = recording(lane.respond);
        await run(compiled(unset.fetch));
        assert.deepEqual(markedBlocks(unset.last()), ['system:Be brief.', 'user:first', 'user:second']);
        assert.deepEqual(toolMarks(unset.last()), ['-', 'lookup_last']);

        const callerOwned = recording(lane.respond);
        await run(compiled(callerOwned.fetch, 'caller'));
        assert.equal(JSON.stringify(callerOwned.last()).includes('cache_control'), false);
        assert.deepEqual(toolMarks(callerOwned.last()), ['-', '-']);
      });
    }


    test('still sends exactly the breakpoints the request carries', async () => {
      const harness = recording(reply);
      const breakpoint = { type: 'prompt_cache_breakpoint' } as const;
      await compiled(harness.fetch, 'caller').invoke!({
        ...toolTurns,
        input: [
          { type: 'message', role: 'user', content: 'first' },
          { type: 'message', role: 'assistant', content: 'one', assistantMessageId: 'a1' },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second', promptCacheBreakpoint: breakpoint }] },
          { type: 'message', role: 'assistant', content: 'two', assistantMessageId: 'a2' },
          { type: 'message', role: 'user', content: 'third' },
        ],
        tools: [
          { type: 'function', name: 'lookup_first', parameters: { type: 'object' }, promptCacheBreakpoint: breakpoint },
          { type: 'function', name: 'lookup_last', parameters: { type: 'object' } },
        ],
      }, context());
      assert.deepEqual(markedBlocks(harness.last()), ['user:second']);
      assert.deepEqual(toolMarks(harness.last()), ['lookup_first', '-']);
    });
  });

  test('a prompt cache key stays the only breakpoint', async () => {
    const harness = recording(reply);
    await anthropic({ apiKey: 'k', fetch: harness.fetch }).invoke!(
      { ...conversation, promptCache: { key: 'session-1' } },
      context(),
    );
    assert.deepEqual(markedBlocks(harness.last()), ['user:third']);
  });
});
