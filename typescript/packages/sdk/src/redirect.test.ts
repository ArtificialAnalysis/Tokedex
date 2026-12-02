import { anthropic } from '@tokedex/anthropic';
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import { ServerError, chat, createRouter, respond, stream, streamResponse } from '@tokedex/core';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { openAiCompatible } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { test } from 'vitest';

const providers = [
  { name: 'OpenAI', create: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'synthetic-key', fetch }) },
  { name: 'Anthropic', create: (fetch: typeof globalThis.fetch) => anthropic({ apiKey: 'synthetic-key', maxOutputTokens: 16, fetch }) },
  { name: 'Google', create: (fetch: typeof globalThis.fetch) => google({ apiKey: 'synthetic-key', fetch }) },
  { name: 'OpenAI-compatible', create: (fetch: typeof globalThis.fetch) => openAiCompatible({ baseUrl: 'https://provider.test', apiKey: 'synthetic-key', fetch }) },
];

for (const provider of providers) for (const stream of [false, true]) {
  test(`core provider execution ${provider.name} stream=${stream}: redirects retain ServerError without retries; ordinary 5xx keeps its attempt policy`, async () => {
    for (const status of [302, 307, 308, 399, 500, 503]) for (const maxAttempts of [1, 2]) {
      let calls = 0;
      const router = createRouter({
        routes: [{ model: 'fixture-model', provider: provider.create(async (_url, init) => {
          calls++;
          assert.equal(init?.redirect, 'manual');
          const error = status < 400 ? { type: 'invalid_request_error', status: 'INVALID_ARGUMENT', message: 'synthetic-private-error' } : { message: 'unavailable' };
          return Response.json({ error }, {
            status, headers: { location: 'https://target.test/private' },
          });
        }) }],
        retries: { maxAttempts, initialBackoffMs: 0, maxBackoffMs: 0, jitter: 0 },
      });
      await assert.rejects(async () => {
        if (stream) for await (const _event of streamResponse(router, { model: 'fixture-model', input: 'Hi', stream: true })) assert.fail('no stream output before the HTTP error');
        else await respond(router, { model: 'fixture-model', input: 'Hi' });
      }, (error: unknown) => {
        assert.ok(error instanceof ServerError);
        assert.equal(error.data.statusCode, status);
        assert.equal(error.data.subkind, status === 503 ? 'ServiceUnavailable' : 'ServerError');
        assert.equal(error.data.invalidResponse, undefined, 'redirects must not acquire the terminal malformed-success marker');
        return true;
      });
      // Streams have always advanced to a sibling instead of retrying a route.
      assert.equal(calls, stream || status < 400 ? 1 : maxAttempts, `HTTP ${status}: redirects do not consume same-route retries`);
    }
  });
}

for (const provider of providers) for (const stream of [false, true]) {
}

// Core's Chat lane, and the SDK Chat projection over canonical execution that the compiled Router serves.
for (const lane of ['chat', 'canonical-chat', 'stream', 'canonical-stream']) {
  test(`core provider execution ${lane}: deterministic redirects fail over without retry or Retry-After sleep; ordinary 5xx keeps its policy`, async () => {
    for (const status of [302, 307, 308, 500, 503]) {
      let firstCalls = 0;
      let siblingCalls = 0;
      const sleeps: number[] = [];
      const streaming = lane.endsWith('stream');
      const first = openAiCompatible({ baseUrl: 'https://first.test', apiKey: 'synthetic-key', fetch: async () => {
        firstCalls++;
        return new Response(null, { status, headers: { location: 'https://target.test/private', 'retry-after': '3600' } });
      } });
      const sibling = openAiCompatible({ baseUrl: 'https://sibling.test', apiKey: 'synthetic-key', fetch: async () => {
        siblingCalls++;
        const choice = { index: 0, message: { role: 'assistant', content: 'authorized sibling answer' }, finish_reason: 'stop' };
        if (!streaming) return Response.json({ id: 'answer', model: 'sibling-model', choices: [choice] });
        return new Response(`data: ${JSON.stringify({ id: 'answer', model: 'sibling-model', choices: [
          { index: 0, delta: { content: 'authorized sibling answer' }, finish_reason: 'stop' },
        ] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      } });
      const router = createRouter({
        routes: [{ provider: first, model: 'first-model' }, { provider: sibling, model: 'sibling-model' }],
        retries: { maxAttempts: 3, initialBackoffMs: 60_000, maxBackoffMs: 8_000, jitter: 0 },
      });
      const options = { sleep: async (ms: number) => { sleeps.push(ms); } };
      const request = { messages: [{ role: 'user' as const, content: 'Hi' }] };
      const canonical = decodeChatSdkRequest({ ...request, model: 'first-model', ...(streaming ? { stream: true } : {}) });
      const invoke = async () => {
        if (lane === 'chat') return chat(router, request, options);
        if (lane === 'canonical-chat') return encodeReplayableChatSdkResponse(await respond(router, canonical, options));
        const output = [];
        for await (const delta of lane === 'stream' ? stream(router, request) : encodeReplayableChatSdkStream(streamResponse(router, canonical))) output.push(delta);
        return output;
      };
      if (status >= 500 && lane === 'chat') {
        await assert.rejects(invoke, (error: unknown) => error instanceof ServerError && error.data.statusCode === status);
        assert.equal(siblingCalls, 0, 'ordinary 5xx still exhausts the Chat lane\'s same-route budget without failover');
      } else {
        assert.match(JSON.stringify(await invoke()), /authorized sibling answer/u);
        assert.equal(siblingCalls, 1);
      }
      assert.equal(firstCalls, status < 400 || streaming ? 1 : 3);
      assert.deepEqual(sleeps, status < 400 || streaming ? [] : [8_000, 8_000]);
    }
  });
}
