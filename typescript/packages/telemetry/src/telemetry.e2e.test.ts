import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { chat, createRouter, defineProvider, tool } from '@tokedex/core';
import type { ChatRequest, ChatResponse, RequestContext } from '@tokedex/core';
import * as z from 'zod';

import { tokedexTelemetry, flushTelemetry } from './index.js';

// End-to-end on the SDK's real responsibility: a chat() call → the telemetry
// sink → the outgoing POST. We capture the request the sink would send to the
// configured collector (recording mock fetch) and assert its shape — URL, auth,
// and the batch body carrying request_start + response metadata. The receive
// side (storing the batch) is not part of this package.

interface CapturedRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: string;
}

function captureFetch(captured: CapturedRequest[]): typeof globalThis.fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    captured.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return new Response('{"accepted":1}', { status: 202 });
  };
}

function stubProvider() {
  return defineProvider({
    name: 'stub',
    capabilities: [] as const,
    chat: async (req: ChatRequest, _ctx: RequestContext): Promise<ChatResponse> => ({
      id: 'resp_e2e',
      provider: 'stub',
      model: req.model,
      text: 'hi',
      assistant: { role: 'assistant', content: 'hi', toolCalls: [] },
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    }),
  });
}

describe('telemetry end-to-end', () => {
  test('a chat() call produces an outgoing POST carrying the lifecycle events', async () => {
    const captured: CapturedRequest[] = [];
    const telemetry = tokedexTelemetry({
      collectorToken: 'synthetic-collector-token',
      endpoint: 'http://local/api/v1/events',
      fetch: captureFetch(captured),
    });

    const router = createRouter({
      routes: [{ provider: stubProvider(), model: 'demo-model', tags: ['prod'] }],
      sinks: [telemetry.sink],
    });

    await chat(router, 'hello');
    await flushTelemetry(telemetry); // ship the buffered batch

    assert.equal(captured.length, 1, 'expected exactly one outgoing POST');
    const req = captured[0];
    assert.ok(req);
    assert.equal(req.url, 'http://local/api/v1/events');
    assert.equal(req.authorization, 'Bearer synthetic-collector-token');

    const batch = JSON.parse(req.body);
    assert.equal(batch.schemaVersion, 1);
    assert.equal(batch.sdk.name, '@tokedex/telemetry');

    const events: Array<Record<string, unknown>> = batch.events;
    const start = events.find((e) => e['type'] === 'request_start');
    assert.ok(start, 'expected a request_start event in the batch');
    assert.equal(start['model'], 'demo-model');
    assert.deepEqual(start['routeTags'], ['prod']);

    const response = events.find((e) => e['type'] === 'response');
    assert.ok(response, 'expected a response event in the batch');
    assert.equal((response['usage'] as Record<string, unknown>)['totalTokens'], 7);
    assert.equal(response['finishReason'], 'stop');
  });

  // ── Metadata-only guarantee (the whole reason this SDK exists) ────────────
  // Drive a REAL chat() carrying distinctive content in every channel that
  // could leak — user prompt, prior tool-call arguments, tool-result text, the
  // tool's name/description, and the model's completion + tool-call arguments —
  // then assert NONE of those strings appear anywhere in the serialized batch
  // the sink POSTs. This pins the guarantee structurally: a regression that
  // folded `req.messages`/`req.tools` into request_start, or `response.text`/
  // `response.toolCalls` into the response event, fails HERE rather than
  // silently shipping user content to the collector. (The sink's mappers pick named
  // metadata fields today; this test is the tripwire if that ever changes.)
  test('no prompt, completion, tool name/args, or tool-result text appears in the batch body', async () => {
    const PROMPT = 'PROMPT_must_not_leak_alpha';
    const COMPLETION = 'COMPLETION_must_not_leak_bravo';
    const TOOL_NAME = 'tool_name_must_not_leak_charlie';
    const TOOL_DESC = 'TOOL_DESCRIPTION_must_not_leak_delta';
    const PRIOR_ARGS = 'PRIOR_TOOL_ARGS_must_not_leak_echo';
    const TOOL_RESULT = 'TOOL_RESULT_must_not_leak_foxtrot';
    const RESPONSE_ARGS = 'RESPONSE_TOOL_ARGS_must_not_leak_golf';
    const sentinels = [PROMPT, COMPLETION, TOOL_NAME, TOOL_DESC, PRIOR_ARGS, TOOL_RESULT, RESPONSE_ARGS];

    const secretTool = tool({
      name: TOOL_NAME,
      description: TOOL_DESC,
      parameters: z.object({ query: z.string() }),
    });

    const toolProvider = defineProvider({
      name: 'stub',
      capabilities: ['toolCalling'] as const,
      chat: async (req: ChatRequest, _ctx: RequestContext): Promise<ChatResponse> => ({
        id: 'resp_tools',
        provider: 'stub',
        model: req.model,
      text: COMPLETION,
      assistant: { role: 'assistant', content: COMPLETION, toolCalls: [{ id: 'call_1', name: TOOL_NAME, arguments: { query: RESPONSE_ARGS } }] },
        toolCalls: [{ id: 'call_1', name: TOOL_NAME, arguments: { query: RESPONSE_ARGS } }],
        finishReason: 'tool_calls',
        usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
      }),
    });

    const captured: CapturedRequest[] = [];
    const telemetry = tokedexTelemetry({
      collectorToken: 'synthetic-collector-token',
      endpoint: 'http://local/api/v1/events',
      fetch: captureFetch(captured),
    });
    const router = createRouter({
      routes: [{ provider: toolProvider, model: 'demo-model' }],
      sinks: [telemetry.sink],
    });

    // A multi-turn request that packs content into every leak-prone channel.
    const request: ChatRequest = {
      model: 'demo-model',
      tools: [secretTool],
      messages: [
        { role: 'user', content: PROMPT },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: TOOL_NAME, arguments: { query: PRIOR_ARGS } }] },
        { role: 'tool', toolCallId: 'call_0', content: TOOL_RESULT },
        { role: 'user', content: 'and now?' },
      ],
    };

    await chat(router, request);
    await flushTelemetry(telemetry);

    assert.equal(captured.length, 1, 'expected exactly one outgoing POST');
    const req = captured[0];
    assert.ok(req);

    // Sanity: the batch really did carry the lifecycle metadata (proving the
    // sink ran and serialized something) — otherwise "no sentinel found" would
    // be vacuously true.
    const batch = JSON.parse(req.body);
    const events: Array<Record<string, unknown>> = batch.events;
    const start = events.find((e) => e['type'] === 'request_start');
    assert.ok(start, 'expected a request_start event');
    const summary = start['requestSummary'] as Record<string, unknown>;
    assert.equal(summary['hasTools'], true, 'request_start should record that tools were present (as a flag)');
    assert.equal(summary['toolCount'], 1, 'request_start should record the tool COUNT (metadata), not the tools');
    assert.equal(summary['messageCount'], 4);
    const respEvent = events.find((e) => e['type'] === 'response');
    assert.ok(respEvent, 'expected a response event');
    assert.equal(respEvent['finishReason'], 'tool_calls');

    // The actual guarantee: not one sentinel may appear in the POST body.
    for (const secret of sentinels) {
      assert.ok(
        !req.body.includes(secret),
        `metadata-only guarantee broken: "${secret}" leaked into the telemetry batch body`
      );
    }
  });
});
