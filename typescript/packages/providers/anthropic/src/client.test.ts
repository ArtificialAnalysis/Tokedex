import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatRequest } from '@tokedex/core';
import { RouterError } from '@tokedex/core';

import { anthropic } from './client.js';

// End-to-end tests of the anthropic factory's `chat()` method —
// translator + parse + structured-output unwrap, all glued. Network is
// mocked via a recording fetch.

function recordingFetch(handler: (init: RequestInit) => Response): {
  fetch: typeof fetch;
  lastBody: () => unknown;
} {
  let lastInit: RequestInit | undefined;
  const f: typeof fetch = async (_input, init) => {
    lastInit = init;
    return handler(init ?? {});
  };
  return {
    fetch: f,
    lastBody: () => {
      const body = lastInit?.body;
      if (typeof body !== 'string') return undefined;
      return JSON.parse(body);
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}


describe('anthropic client: structured output (tool-use under the hood)', () => {
  const structuredRequest: ChatRequest = {
    model: 'claude-3-5-haiku-latest',
    messages: [{ role: 'user', content: 'Extract: name=Alice, age=30' }],
    responseFormat: {
      jsonSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, age: { type: 'number' } },
        required: ['name', 'age'],
      },
    },
  };


  test('throws ProviderError ServerError when model fails to invoke the synthetic tool', async () => {
    const harness = recordingFetch(() =>
      jsonResponse({
        id: 'msg_no_tool',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku-20241022',
        // Model returned text instead of calling the tool — shouldn't
        // happen with forced tool_choice, but the runtime check guards
        // against it.
        content: [{ type: 'text', text: 'sorry, no' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 3 },
      })
    );
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-test', fetch: harness.fetch });
    const ctx = { signal: new AbortController().signal };
    let caught: unknown;
    try {
      await provider.chat(structuredRequest, ctx);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof RouterError);
    if (!(caught instanceof RouterError)) return;
    assert.equal(caught.data.kind, 'Provider');
    if (caught.data.kind !== 'Provider') return;
    assert.equal(caught.data.subkind, 'ServerError');
    assert.equal(caught.data.invalidResponse, true);
    assert.equal(caught.data.statusCode, undefined);
    assert.equal(caught.data.message, 'anthropic: provider returned a malformed response');
    assert.equal(caught.data.clientSafeDetail, 'malformed provider response shape');
  });

});

describe('anthropic client: error mapping (F2-b)', () => {
  test('200 response with no content blocks → retryable typed invalid-upstream error', async () => {
    const harness = recordingFetch(() =>
      jsonResponse({
        id: 'msg_empty',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku-20241022',
        content: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 0 },
      })
    );
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-test', fetch: harness.fetch });
    const ctx = { signal: new AbortController().signal };
    let caught: unknown;
    try {
      await provider.chat({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }, ctx);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof RouterError);
    if (!(caught instanceof RouterError) || caught.data.kind !== 'Provider') return;
    assert.equal(caught.data.subkind, 'ServerError');
    assert.equal(caught.data.invalidResponse, true);
    assert.equal(caught.data.statusCode, undefined);
  });

  test('200 malformed JSON → retryable typed invalid-upstream error', async () => {
    const harness = recordingFetch(() => new Response('{not-json', { status: 200 }));
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-test', fetch: harness.fetch });
    const ctx = { signal: new AbortController().signal };
    let caught: unknown;
    try {
      await provider.chat({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }, ctx);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof RouterError);
    if (!(caught instanceof RouterError) || caught.data.kind !== 'Provider') return;
    assert.equal(caught.data.subkind, 'ServerError');
    assert.equal(caught.data.invalidResponse, true);
  });


  test('retains Anthropic retry-after-ms with precedence over retry-after', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-test',
      fetch: async () => new Response(JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'slow down' },
      }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after-ms': '125',
          'retry-after': '9',
        },
      }),
    });

    await assert.rejects(
      provider.chat(
        { model: 'claude-3-5-haiku-latest', messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
      (error: unknown) => {
        assert.ok(error instanceof RouterError);
        assert.equal(error.data.kind, 'Provider');
        if (error.data.kind === 'Provider') assert.equal(error.data.retryAfterMs, 125);
        return true;
      },
    );
  });

  test('ignores invalid retry-after-ms and falls back without publishing the header', async () => {
    for (const invalid of ['', '   ', '-1', 'unsafe-retry-marker']) {
      const provider = anthropic({ maxOutputTokens: 4096,
        apiKey: 'sk-ant-test',
        fetch: async () => new Response(JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'slow down' },
        }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after-ms': invalid, 'retry-after': '3' },
        }),
      });

      await assert.rejects(
        provider.chat(
          { model: 'claude-3-5-haiku-latest', messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal },
        ),
        (error: unknown) => {
          assert.ok(error instanceof RouterError);
          assert.equal(error.data.kind, 'Provider');
          if (error.data.kind === 'Provider') {
            assert.equal(error.data.retryAfterMs, 3_000);
            assert.equal(JSON.stringify(error.data).includes('unsafe-retry-marker'), false);
          }
          return true;
        },
      );
    }
  });
});

describe('anthropic client: the output maximum on every lane', () => {
  const ctx = { signal: new AbortController().signal };
  const request: ChatRequest = { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hi' }] };
  const reply = () => jsonResponse({
    id: 'msg_max_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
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
  const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
  const canonicalContext = (provider: ReturnType<typeof anthropic>) => ({
    signal: new AbortController().signal,
    fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] },
  });
  const lanes = [
    { name: 'chat', respond: reply, run: (provider: ReturnType<typeof anthropic>, model: string, max?: number) =>
      provider.chat({ model, messages: [{ role: 'user', content: 'Hi' }], ...(max === undefined ? {} : { maxOutputTokens: max }) }, ctx) },
    { name: 'stream', respond: streamReply, run: (provider: ReturnType<typeof anthropic>, model: string, max?: number) =>
      drain(provider.stream!({ model, messages: [{ role: 'user', content: 'Hi' }], stream: true, ...(max === undefined ? {} : { maxOutputTokens: max }) }, ctx)) },
    { name: 'invoke', respond: reply, run: (provider: ReturnType<typeof anthropic>, model: string, max?: number) =>
      provider.invoke!({ model, input: 'Hi', ...(max === undefined ? {} : { maxOutputTokens: max }) }, canonicalContext(provider)) },
    { name: 'streamEvents', respond: streamReply, run: (provider: ReturnType<typeof anthropic>, model: string, max?: number) =>
      drain(provider.streamEvents!({ model, input: 'Hi', stream: true, ...(max === undefined ? {} : { maxOutputTokens: max }) }, canonicalContext(provider))) },
  ];

  for (const lane of lanes) {
    test(`${lane.name}: stated verbatim without metadata, else declared, else reviewed, else an UnsupportedRequest refusal`, async () => {
      const sent = async (options: { readonly model: string; readonly declared?: number; readonly stated?: number }) => {
        const harness = recordingFetch(lane.respond);
        const provider = anthropic({ apiKey: 'k', fetch: harness.fetch, ...(options.declared === undefined ? {} : { maxOutputTokens: options.declared }) });
        await lane.run(provider, options.model, options.stated);
        return (harness.lastBody() as { max_tokens: number }).max_tokens;
      };
      assert.equal(await sent({ model: 'claude-custom', stated: 32 }), 32);
      assert.equal(await sent({ model: 'claude-sonnet-5' }), 128_000);
      assert.equal(await sent({ model: 'claude-sonnet-5', declared: 64_000 }), 64_000);
      assert.equal(await sent({ model: 'claude-custom', declared: 32_000 }), 32_000);

      let resolved = 0;
      const harness = recordingFetch(lane.respond);
      const provider = anthropic({ apiKey: () => { resolved += 1; return 'k'; }, fetch: harness.fetch });
      await assert.rejects(lane.run(provider, 'claude-custom'), (error: unknown) => {
        assert.ok(error instanceof RouterError);
        assert.equal(error.data.kind, 'Configuration');
        assert.equal(error.data.kind === 'Configuration' ? error.data.subkind : undefined, 'UnsupportedRequest');
        assert.match(error.data.message, /"claude-custom"/);
        assert.match(error.data.message, /state a maximum on the request or configure maxOutputTokens/);
        return true;
      });
      assert.equal(resolved, 0);
      assert.equal(harness.lastBody(), undefined);
    });
  }


  test('a native max_tokens stated through providerOptions or extra crosses verbatim', async () => {
    const lanes = [
      { expected: 555, stated: { providerOptions: { anthropic: { max_tokens: 555 } } } },
      { expected: 444, stated: { extra: { anthropic: { max_tokens: 444 } } } },
    ];
    for (const { expected, stated } of lanes) {
      const withCeiling = recordingFetch(reply);
      await anthropic({ apiKey: 'k', fetch: withCeiling.fetch, maxOutputTokens: 128_000 })
        .chat({ ...request, ...stated }, ctx);
      assert.equal((withCeiling.lastBody() as { max_tokens: number }).max_tokens, expected);

      // The caller stated a maximum, so there is nothing to substitute and
      // nothing to refuse.
      const noCeiling = recordingFetch(reply);
      await anthropic({ apiKey: 'k', fetch: noCeiling.fetch }).chat({ ...request, model: 'claude-custom', ...stated }, ctx);
      assert.equal((noCeiling.lastBody() as { max_tokens: number }).max_tokens, expected);
    }
  });

  test('a thinking budget the ceiling cannot serve is refused, as on the canonical lane', async () => {
    const harness = recordingFetch(reply);
    const provider = anthropic({ apiKey: 'k', fetch: harness.fetch, maxOutputTokens: 64_000 });
    await assert.rejects(
      provider.chat({ ...request, reasoning: { budgetTokens: 64_000 } }, ctx),
      /leaves no room under the 64000-token output maximum/,
    );
    const served = recordingFetch(reply);
    await anthropic({ apiKey: 'k', fetch: served.fetch, maxOutputTokens: 64_000 })
      .chat({ ...request, reasoning: { budgetTokens: 32_000 } }, ctx);
    const body = served.lastBody() as { max_tokens: number; thinking: unknown };
    assert.equal(body.max_tokens, 64_000);
    assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 32_000 });
  });
});
