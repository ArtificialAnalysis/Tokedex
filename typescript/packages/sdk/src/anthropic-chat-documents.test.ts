import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { anthropic } from '@tokedex/anthropic';
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import type { ChatDelta, ChatRequest, ChatResponse, RouterConfig, Sink } from '@tokedex/core';
import { chat, createRouter, respond, stream, streamResponse, type TokedexRouter } from '@tokedex/core';
import { streamText } from '@tokedex/stream-utils';

const pdf = { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } as const;
const messages: ChatRequest['messages'] = [{
  role: 'user',
  content: [{ type: 'text', text: 'summarise' }, { type: 'file', filename: 'report.pdf', source: pdf }],
}];
const document = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, title: 'report.pdf' };

const reply = {
  id: 'msg_doc', type: 'message', role: 'assistant', model: 'invented-model',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const sse = [
  { type: 'message_start', message: { ...reply, content: [], stop_reason: null } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

function transport() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return body['stream'] === true
      ? new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { bodies, fetch };
}

type Extra = Pick<RouterConfig, 'hooks' | 'sinks'>;
type Input = Omit<ChatRequest, 'model'>;

function router(fetch: typeof globalThis.fetch, extra: Extra = {}): TokedexRouter {
  // The invented model is not reviewed, so the client declares the document input it sends.
  return createRouter({ ...extra, routes: [{ provider: anthropic({ apiKey: 'k', fetch, maxOutputTokens: 256, inputModalities: ['file'] }), model: 'invented-model' }] });
}

interface Lane {
  create(target: TokedexRouter, input: Input): Promise<ChatResponse>;
  stream(target: TokedexRouter, input: Input): AsyncIterable<ChatDelta>;
  streamText(target: TokedexRouter, input: Input): AsyncIterable<string>;
}

// The SDK Chat projection over canonical execution, as the compiled Router serves it.
const canonical: Lane = {
  create: async (target, input) => encodeReplayableChatSdkResponse(await respond(target, decodeChatSdkRequest({ ...input, model: target.routes[0]!.model }))),
  stream: (target, input) => encodeReplayableChatSdkStream(streamResponse(target, decodeChatSdkRequest({ ...input, model: target.routes[0]!.model, stream: true }))),
  async *streamText(target, input) {
    for await (const delta of canonical.stream(target, input)) if (delta.text !== undefined) yield delta.text;
  },
};
// Core's Chat lane, which runs hooks and sinks.
const core: Lane = { create: chat, stream, streamText };

const variants: ReadonlyArray<{ readonly name: string; readonly lane: Lane; readonly extra: Extra; readonly stopSequences?: readonly string[] }> = [
  { name: 'the canonical projection', lane: canonical, extra: {} },
  { name: 'core chat()', lane: core, extra: {} },
  { name: 'an onCompletion hook', lane: core, extra: { hooks: { onCompletion: [(response) => response] } } },
  { name: 'a response sink', lane: core, extra: { sinks: [{ onResponse: () => undefined } satisfies Sink] } },
  { name: 'stop sequences', lane: core, extra: {}, stopSequences: ['END'] },
];

function userContent(body: Record<string, unknown> | undefined): unknown {
  return (body?.['messages'] as Array<{ content: unknown }> | undefined)?.[0]?.content;
}

describe('SDK: an Anthropic Chat PDF does not depend on the lane, hooks, sinks or stop sequences', () => {
  for (const variant of variants) {
    const input = { messages, ...(variant.stopSequences === undefined ? {} : { stopSequences: variant.stopSequences }) };

    it(`create sends the PDF as a document with ${variant.name}`, async () => {
      const wire = transport();
      const response = await variant.lane.create(router(wire.fetch, variant.extra), input);
      assert.equal(response.text, 'ok');
      assert.deepEqual(userContent(wire.bodies[0]), [{ type: 'text', text: 'summarise' }, document]);
      if (variant.stopSequences !== undefined) assert.deepEqual(wire.bodies[0]?.['stop_sequences'], variant.stopSequences);
    });

    it(`stream and streamText send the PDF as a document with ${variant.name}`, async () => {
      const wire = transport();
      const target = router(wire.fetch, variant.extra);
      let streamed = '';
      for await (const delta of variant.lane.stream(target, input)) streamed += delta.text ?? '';
      let text = '';
      for await (const chunk of variant.lane.streamText(target, input)) text += chunk;
      assert.equal(streamed, 'ok');
      assert.equal(text, 'ok');
      for (const body of wire.bodies) {
        assert.deepEqual(userContent(body), [{ type: 'text', text: 'summarise' }, document]);
        if (variant.stopSequences !== undefined) assert.deepEqual(body['stop_sequences'], variant.stopSequences);
      }
      assert.equal(wire.bodies.length, 2);
    });
  }

});
