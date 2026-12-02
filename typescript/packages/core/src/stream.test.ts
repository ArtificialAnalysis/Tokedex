import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  AllRoutesFailedError,
  AuthenticationError,
  createRouter,
  DocumentInputError,
  RateLimitError,
  NetworkError,
  ServerError,
  stream,
  type ChatDelta,
  type ChatRequest,
  type ChatResponse,
  type ChunkHook,
  type ProviderClient,
  type ResponseEvent,
  type Sink,
  type StreamChunkEvent,
  type StreamEndEvent,
  type StreamStartEvent,
} from './index.js';
import type { ProviderCapability } from './provider-utils/capabilities.js';
import { newStreamAccumulator } from './provider-utils/index.js';

const ALL_CAPS: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(['streaming']);

// Helpers ---------------------------------------------------------------

function streamingProvider(
  deltasOrThrow: ReadonlyArray<ChatDelta> | ((req: ChatRequest) => AsyncIterable<ChatDelta>),
  name = 'fake'
): ProviderClient {
  return {
    name,
    capabilities: ALL_CAPS,
    chat: async () => {
      throw new Error('chat not used in stream tests');
    },
    stream:
      typeof deltasOrThrow === 'function'
        ? deltasOrThrow
        : async function* () {
            for (const d of deltasOrThrow) yield d;
          },
  };
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of iter) out.push(v);
  return out;
}

// Tests -----------------------------------------------------------------

describe('stream() — happy path', () => {
  it("yields the provider's deltas through to the consumer", async () => {
    const provider = streamingProvider([
      { text: 'Hi' },
      { text: ' there' },
      { finishReason: 'stop' },
      { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
    ]);
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
    });
    const deltas = await collect(stream(router, 'go'));
    assert.equal(deltas.length, 4);
    assert.equal(deltas[0]?.text, 'Hi');
    assert.equal(deltas[1]?.text, ' there');
    assert.equal(deltas[2]?.finishReason, 'stop');
    assert.equal(deltas[3]?.usage?.totalTokens, 3);
  });

  it('supports the prompt-string shortcut', async () => {
    let observedMessages: ChatRequest['messages'] | undefined;
    const provider = streamingProvider((req) => {
      observedMessages = req.messages;
      return (async function* () {
        yield { text: 'ok' };
      })();
    });
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    await collect(stream(router, 'Hello'));
    assert.equal(observedMessages?.length, 1);
    assert.equal(observedMessages?.[0]?.role, 'user');
    assert.equal(observedMessages?.[0]?.content, 'Hello');
  });

  it('preserves a naturally exhausted stream when its signal aborts after the final delta', async () => {
    const controller = new AbortController();
    const provider = streamingProvider(async function* () {
      yield { text: 'complete' };
      yield { finishReason: 'stop' };
      controller.abort('too late to cancel');
    });
    let completed: ChatResponse | undefined;
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCompletion: [(response) => ((completed = response), response)] },
    });

    const deltas = await collect(stream(router, 'go', { signal: controller.signal }));

    assert.deepEqual(deltas, [{ text: 'complete' }, { finishReason: 'stop' }]);
    assert.equal(completed?.text, 'complete');
    assert.equal(completed?.finishReason, 'stop');
  });
});

describe('stream() — onChunk hook', () => {
  it('transforms each delta through the onChunk chain', async () => {
    const provider = streamingProvider([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    const upper: ChunkHook = (delta) => (delta.text !== undefined ? { text: delta.text.toUpperCase() } : delta);
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onChunk: [upper] },
    });
    const deltas = await collect(stream(router, 'go'));
    assert.deepEqual(
      deltas.map((d) => d.text),
      ['A', 'B', 'C']
    );
  });

  it('dropping a delta (return undefined) yields zero downstream', async () => {
    const provider = streamingProvider([{ text: 'keep' }, { text: 'DROP' }, { text: 'also keep' }]);
    const drop: ChunkHook = (delta) => (delta.text === 'DROP' ? undefined : delta);
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onChunk: [drop] },
    });
    const out = await collect(stream(router, 'go'));
    assert.deepEqual(
      out.map((d) => d.text),
      ['keep', 'also keep']
    );
  });

  it('expanding (return array) yields N downstream per source delta', async () => {
    const provider = streamingProvider([{ text: 'ab' }]);
    const split: ChunkHook = (delta) =>
      delta.text !== undefined ? delta.text.split('').map((c) => ({ text: c })) : [delta];
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onChunk: [split] },
    });
    const out = await collect(stream(router, 'go'));
    assert.deepEqual(
      out.map((d) => d.text),
      ['a', 'b']
    );
  });
});

describe('stream() — onCacheLookup short-circuit', () => {
  it('returns a single-delta stream from a cached ChatResponse', async () => {
    // Provider should never be invoked.
    const provider = streamingProvider(() => {
      throw new Error('provider should not be called on cache hit');
    });
    const cached: ChatResponse = {
      id: 'cached-1',
      provider: 'cache',
      model: 'm1',
      text: 'cached!',
      assistant: { role: 'assistant', content: 'cached!', toolCalls: [] },
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 1, totalTokens: 1 },
    };
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCacheLookup: [async () => cached] },
    });
    const deltas = await collect(stream(router, 'go'));
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]?.text, 'cached!');
    assert.equal(deltas[0]?.finishReason, 'stop');
  });
});

describe('stream() — failover semantics', () => {
  it("fails over to next route when first route's stream open throws non-retryable", async () => {
    const a = streamingProvider(() => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'mA',
        message: 'bad key',
        statusCode: 401,
      });
    }, 'A');
    const b = streamingProvider([{ text: 'from-B' }, { finishReason: 'stop' }], 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });
    const out = await collect(stream(router, 'go'));
    assert.equal(out[0]?.text, 'from-B');
  });

  it('throws AllRoutesFailedError when all routes fail to open the stream', async () => {
    const throwAuth = (name: string) => () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: name,
        model: name,
        message: 'bad key on ' + name,
        statusCode: 401,
      });
    };
    const a = streamingProvider(throwAuth('A'), 'A');
    const b = streamingProvider(throwAuth('B'), 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });
    await assert.rejects(
      async () => {
        for await (const _ of stream(router, 'go')) {
          // consume — should never yield
        }
      },
      (err: unknown) => err instanceof AllRoutesFailedError
    );
  });

  it('retryable errors on streams also failover (no retry-within-route on v0.1 streams)', async () => {
    const a = streamingProvider(() => {
      throw new RateLimitError({
        kind: 'Provider',
        subkind: 'RateLimit',
        provider: 'A',
        model: 'mA',
        message: 'slow down',
        statusCode: 429,
      });
    }, 'A');
    const b = streamingProvider([{ text: 'from-B' }, { finishReason: 'stop' }], 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });
    const out = await collect(stream(router, 'go'));
    assert.equal(out[0]?.text, 'from-B');
  });

  it('keeps a provider-invalid pre-yield stream failure terminal', async () => {
    const a = streamingProvider(() => {
      throw new ServerError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'A',
        model: 'mA',
        message: 'provider returned an invalid stream payload',
        invalidResponse: true,
      });
    }, 'A');
    let secondCalls = 0;
    const b = streamingProvider(() => {
      secondCalls += 1;
      return (async function* () {
        yield { text: 'must-not-run' };
      })();
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });

    await assert.rejects(
      async () => collect(stream(router, 'go')),
      (err: unknown) => err instanceof ServerError && err.data.invalidResponse === true,
    );
    assert.equal(secondCalls, 0, 'invalid provider output must not open a sibling stream');
  });

  it('keeps a pre-yield document the provider could not read terminal', async () => {
    const a = streamingProvider(() => {
      throw new DocumentInputError({
        kind: 'DocumentInput',
        subkind: 'InvalidDocument',
        reason: 'unreachable',
        statusCode: 404,
        message: 'document answered HTTP 404',
      });
    }, 'A');
    let secondCalls = 0;
    const b = streamingProvider(() => {
      secondCalls += 1;
      return (async function* () {
        yield { text: 'must-not-run' };
      })();
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });

    await assert.rejects(
      async () => collect(stream(router, 'go')),
      (err: unknown) => err instanceof DocumentInputError && err.data.reason === 'unreachable',
    );
    assert.equal(secondCalls, 0, 'an unreadable document must not open a sibling stream');
  });

  it('treats a pre-yield cancellation as terminal without opening the next route', async () => {
    const a = streamingProvider(() => {
      throw new DOMException('Aborted', 'AbortError');
    }, 'A');
    let secondCalls = 0;
    const b = streamingProvider(() => {
      secondCalls += 1;
      return (async function* () {
        yield { text: 'must-not-run' };
      })();
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });

    await assert.rejects(
      async () => collect(stream(router, 'go')),
      (err: unknown) => err instanceof NetworkError && err.data.subkind === 'Abort'
    );
    assert.equal(secondCalls, 0);
  });

  it('opens no next route once a deadline signal has fired', async () => {
    const controller = new AbortController();
    const a = streamingProvider(() => {
      const reason = new DOMException('fixture deadline', 'TimeoutError');
      controller.abort(reason);
      throw reason;
    }, 'A');
    let secondCalls = 0;
    const b = streamingProvider(() => {
      secondCalls += 1;
      return (async function* () {
        yield { text: 'must-not-run' };
      })();
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });

    await assert.rejects(
      async () => collect(stream(router, 'go', { signal: controller.signal })),
      (err: unknown) => err instanceof NetworkError && err.data.subkind === 'Timeout'
    );
    assert.equal(secondCalls, 0);
  });

  it('runs a mutating onPreSubmit hook exactly once per route iteration over a 2-route stream failover', async () => {
    // Regression mirroring the chat-path test for run-call.ts: the stream
    // runner used to seed the failover iteration from `preparedRequest`
    // (the post-hook request), so a hook that prepends a system message
    // would re-prepend on top of its own output every failover. Failover
    // iterations must restart from `initialRequest` so onPreSubmit applies
    // exactly once per route.
    const seenByA: ChatRequest[] = [];
    const seenByB: ChatRequest[] = [];
    const a = streamingProvider((req) => {
      seenByA.push(req);
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'mA',
        message: 'bad key on A',
        statusCode: 401,
      });
    }, 'A');
    const b = streamingProvider((req) => {
      seenByB.push(req);
      return (async function* () {
        yield { text: 'from-B' };
        yield { finishReason: 'stop' as const };
      })();
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
      hooks: {
        onPreSubmit: [
          async (req) => ({
            ...req,
            messages: [{ role: 'system', content: 'INJECTED' }, ...req.messages],
          }),
        ],
      },
    });
    await collect(stream(router, 'go'));

    function countInjected(req: ChatRequest): number {
      return req.messages.filter((m) => m.role === 'system' && m.content === 'INJECTED').length;
    }
    assert.equal(seenByA.length, 1);
    assert.equal(seenByB.length, 1);
    const reqA = seenByA[0];
    const reqB = seenByB[0];
    assert.ok(reqA);
    assert.ok(reqB);
    assert.equal(countInjected(reqA), 1, 'route A must see exactly one injected system message');
    assert.equal(
      countInjected(reqB),
      1,
      'route B must also see exactly one — onPreSubmit must NOT accumulate across stream failovers'
    );
  });
});

describe('stream() — post-yield error propagation', () => {
  it('throws to the consumer mid-stream after a delta has been yielded (no failover)', async () => {
    const a = streamingProvider(async function* () {
      yield { text: 'partial' };
      throw new Error('midstream boom');
    }, 'A');
    const b = streamingProvider([{ text: 'should-not-fire' }], 'B');
    const router = createRouter({
      routes: [
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
    });
    const seen: ChatDelta[] = [];
    await assert.rejects(async () => {
      for await (const d of stream(router, 'go')) seen.push(d);
    });
    // Must have seen the first delta from A before the throw; must NOT
    // have failed over to B (consumer already saw partial output).
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.text, 'partial');
  });
});

describe('stream() — route.model overlay on failover', () => {
  it("failover to route B sends B's model, not the request's original model", async () => {
    let bSawModel: string | undefined;
    const a = streamingProvider(() => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'a-model',
        message: 'bad key',
        statusCode: 401,
      });
    }, 'A');
    const b: ProviderClient = {
      name: 'B',
      capabilities: ALL_CAPS,
      chat: async () => {
        throw new Error('chat unused');
      },
      stream: (req) => {
        bSawModel = req.model;
        return (async function* () {
          yield { text: 'from B' };
          yield { finishReason: 'stop' };
        })();
      },
    };
    const router = createRouter({
      routes: [
        { provider: a, model: 'a-model' },
        { provider: b, model: 'b-model' },
      ],
    });
    const out = await collect(stream(router, { messages: [{ role: 'user', content: 'go' }] }));
    assert.equal(out[0]?.text, 'from B');
    assert.equal(bSawModel, 'b-model', 'route B must see its own model');
  });
});

describe('stream() — cache hit with toolCalls', () => {
  it('synthesizes toolCallDelta entries before the terminal delta', async () => {
    const cachedResponse: ChatResponse = {
      id: 'cached-tools',
      provider: 'cache',
      model: 'm1',
      text: '',
      assistant: { role: 'assistant', content: '', toolCalls: [
        { id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' } },
        { id: 'c2', name: 'get_news', arguments: { topic: 'sports' } },
      ] },
      toolCalls: [
        { id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' } },
        { id: 'c2', name: 'get_news', arguments: { topic: 'sports' } },
      ],
      finishReason: 'tool_calls',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
    const provider = streamingProvider(() => {
      throw new Error('provider must not be invoked on cache hit');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCacheLookup: [async () => cachedResponse] },
    });
    const deltas = await collect(stream(router, 'go'));
    // 2 toolCallDeltas + 1 terminal delta
    assert.equal(deltas.length, 3);
    const tcd0 = deltas[0]?.toolCallDelta;
    const tcd1 = deltas[1]?.toolCallDelta;
    assert.ok(tcd0 && tcd1);
    assert.equal(tcd0.id, 'c1');
    assert.equal(tcd0.name, 'get_weather');
    assert.equal(tcd0.argumentsChunk, JSON.stringify({ city: 'Tokyo' }));
    assert.equal(tcd1.id, 'c2');
    assert.equal(tcd1.name, 'get_news');
    assert.equal(deltas[2]?.finishReason, 'tool_calls');
  });

  it('carries a cached per-call thought signature through the replay stream', async () => {
    const cachedResponse: ChatResponse = {
      id: 'cached-signed',
      provider: 'cache',
      model: 'm1',
      text: '',
      assistant: { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }] },
      toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }],
      finishReason: 'tool_calls',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
    const provider = streamingProvider(() => {
      throw new Error('provider must not be invoked on cache hit');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCacheLookup: [async () => cachedResponse] },
    });
    // The synthesized tool-call delta carries the complete signature, and the
    // shared accumulator folds it back onto ToolCall.signature — so a
    // cached signed response served via stream() matches the live-stream path.
    const acc = newStreamAccumulator();
    for (const delta of await collect(stream(router, 'go'))) acc.accumulate(delta);
    const tc = acc.snapshot().toolCalls[0];
    assert.equal(tc?.signature, 'c2lnLTEyMw==');
  });

  it('emits no signature for an unsigned cached tool call (byte-identical replay)', async () => {
    const cachedResponse: ChatResponse = {
      id: 'cached-unsigned',
      provider: 'cache',
      model: 'm1',
      text: '',
      assistant: { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' } }] },
      toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
      finishReason: 'tool_calls',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
    const provider = streamingProvider(() => {
      throw new Error('provider must not be invoked on cache hit');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCacheLookup: [async () => cachedResponse] },
    });
    const deltas = await collect(stream(router, 'go'));
    const tcd = deltas[0]?.toolCallDelta;
    assert.ok(tcd !== undefined);
    assert.equal(tcd.signature, undefined);
    // The synthesized delta carries exactly id + name + argumentsChunk (no
    // signature key), unchanged from before Gap C.
    assert.deepEqual(tcd, {
      index: 0,
      id: 'c1',
      name: 'get_weather',
      argumentsChunk: JSON.stringify({ city: 'Tokyo' }),
    });
    const acc = newStreamAccumulator();
    for (const delta of deltas) acc.accumulate(delta);
    assert.equal(acc.snapshot().toolCalls[0]?.signature, undefined);
  });
});

describe('stream() — accumulator + onCompletion / onResponse', () => {
  it('fires onCompletion with the assembled ChatResponse on natural close', async () => {
    const provider = streamingProvider([
      { text: 'Hello' },
      { text: ' world' },
      { finishReason: 'stop' },
      { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
    ]);
    let assembled: ChatResponse | undefined;
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: {
        onCompletion: [
          async (res) => {
            assembled = res;
            return res;
          },
        ],
      },
    });
    await collect(stream(router, 'go'));
    assert.ok(assembled, 'onCompletion should fire on natural close');
    if (assembled === undefined) return;
    assert.equal(assembled.text, 'Hello world');
    assert.equal(assembled.finishReason, 'stop');
    assert.equal(assembled.usage.inputTokens, 5);
    assert.equal(assembled.usage.outputTokens, 2);
  });

  it('emits sink onResponse with real usage + finishReason (not zeros)', async () => {
    const provider = streamingProvider([
      { text: 'Hi' },
      { finishReason: 'stop' },
      { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
    ]);
    type Captured = { usage: { inputTokens: number; outputTokens: number; totalTokens: number }; finishReason: string };
    let observed: Captured | undefined;
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      sinks: [
        {
          onResponse: (e) => {
            if (e.usage === undefined) throw new Error('expected streamed sink response usage');
            observed = { usage: e.usage, finishReason: e.finishReason };
          },
        },
      ],
    });
    await collect(stream(router, 'go'));
    assert.ok(observed);
    if (observed === undefined) return;
    assert.equal(observed.usage.inputTokens, 3);
    assert.equal(observed.usage.totalTokens, 4);
    assert.equal(observed.finishReason, 'stop');
  });

  it('emits metadata-only stream sink events with timing and chunk counts', async () => {
    const provider = streamingProvider([
      { text: 'Hi' },
      { reasoning: 'think' },
      { toolCallDelta: { index: 0, argumentsChunk: '{"city":"Paris"}' } },
      { finishReason: 'tool_calls' },
      { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
    ]);
    const events: Array<
      | { readonly type: 'stream_start'; readonly event: StreamStartEvent }
      | { readonly type: 'stream_chunk'; readonly event: StreamChunkEvent }
      | { readonly type: 'stream_end'; readonly event: StreamEndEvent }
    > = [];
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      sinks: [
        {
          onStreamStart: (event) => {
            events.push({ type: 'stream_start', event });
          },
          onStreamChunk: (event) => {
            events.push({ type: 'stream_chunk', event });
          },
          onStreamEnd: (event) => {
            events.push({ type: 'stream_end', event });
          },
        },
      ],
    });

    await collect(stream(router, 'go'));

    assert.deepEqual(
      events.map((event) => event.type),
      ['stream_start', 'stream_chunk', 'stream_chunk', 'stream_chunk', 'stream_chunk', 'stream_chunk', 'stream_end']
    );

    const chunks = events
      .filter(
        (entry): entry is { readonly type: 'stream_chunk'; readonly event: StreamChunkEvent } =>
          entry.type === 'stream_chunk'
      )
      .map((entry) => entry.event);
    assert.deepEqual(
      chunks.map((event) => event.chunkIndex),
      [0, 1, 2, 3, 4]
    );
    assert.deepEqual(
      chunks.map((event) => event.textDeltaChars),
      [2, 0, 0, 0, 0]
    );
    assert.deepEqual(
      chunks.map((event) => event.reasoningDeltaChars),
      [0, 5, 0, 0, 0]
    );
    assert.deepEqual(
      chunks.map((event) => event.toolArgumentDeltaChars),
      [0, 0, 16, 0, 0]
    );
    assert.equal(chunks[3]?.hasFinishReason, true);
    assert.equal(chunks[4]?.hasUsage, true);

    const streamEnd = events[6];
    assert.ok(streamEnd?.type === 'stream_end');
    assert.equal(streamEnd.event.chunkCount, 5);
    assert.equal(streamEnd.event.textChars, 2);
    assert.equal(streamEnd.event.reasoningChars, 5);
    assert.equal(streamEnd.event.toolArgumentChars, 16);
    // Timing fields must be PRESENT (populated, not dropped). The numeric
    // value is wall-clock-dependent, so we assert the field is a defined
    // number rather than a tautological `>= 0`.
    assert.equal(typeof streamEnd.event.durationMs, 'number');
    assert.equal(typeof streamEnd.event.timeToFirstChunkMs, 'number');
    assert.equal(typeof streamEnd.event.timeToFirstTokenMs, 'number');
  });

  it('assembles toolCalls from streamed toolCallDelta fragments', async () => {
    const provider = streamingProvider([
      { toolCallDelta: { index: 0, id: 'call_1', name: 'get_weather' } },
      { toolCallDelta: { index: 0, argumentsChunk: '{"city":"' } },
      { toolCallDelta: { index: 0, argumentsChunk: 'Paris"}' } },
      { finishReason: 'tool_calls' },
    ]);
    let assembled: ChatResponse | undefined;
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCompletion: [async (res) => ((assembled = res), res)] },
    });
    await collect(stream(router, 'go'));
    assert.ok(assembled);
    if (assembled === undefined) return;
    assert.equal(assembled.toolCalls.length, 1);
    const tc = assembled.toolCalls[0];
    assert.equal(tc?.id, 'call_1');
    assert.equal(tc?.name, 'get_weather');
    assert.deepEqual(tc?.arguments, { city: 'Paris' });
  });
});

// The runtime "user-supplied request.model is overlaid" test that lived
// here was deleted in #57's F1 — `StreamCallInput` now structurally
// forbids `model`, so the test no longer compiles. The type-level
// assertion in `model-authoritative.test-d.ts` enforces the policy at
// the boundary.

describe('stream() — accumulator runs POST-onChunk (F2)', () => {
  it('synthesizes onCompletion/onResponse from the post-hook delta stream, not raw upstream', async () => {
    // A redaction onChunk hook strips the text payload. The synthesized
    // ChatResponse handed to onCompletion (and emitted via sink.onResponse)
    // must reflect what the consumer SAW — the redacted text — not the
    // raw upstream text. Otherwise logs/metrics disagree with reality.
    const provider = streamingProvider([
      { text: 'SECRET' },
      { finishReason: 'stop' as const },
      { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ]);
    const redact: ChunkHook = (delta) => (delta.text !== undefined ? { ...delta, text: '[REDACTED]' } : delta);
    const seenResponses: ChatResponse[] = [];
    const seenSinkResponses: ResponseEvent[] = [];
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: {
        onChunk: [redact],
        onCompletion: [
          (res) => {
            seenResponses.push(res);
            return res;
          },
        ],
      },
      sinks: [{ onResponse: (e) => void seenSinkResponses.push(e) }],
    });
    const out = await collect(stream(router, 'go'));
    const yieldedTexts = out.map((d) => d.text).filter((t) => t !== undefined);
    assert.deepEqual(yieldedTexts, ['[REDACTED]'], 'consumer must see only redacted text');
    assert.equal(seenResponses.length, 1);
    assert.equal(
      seenResponses[0]?.text,
      '[REDACTED]',
      'onCompletion must see the redacted text — accumulator runs POST-onChunk'
    );
    assert.equal(seenSinkResponses.length, 1);
    // sink.onResponse uses the post-onCompletion model/usage/finishReason,
    // but the accumulated text is exposed via onCompletion above; the
    // sink event itself doesn't carry text (privacy invariant). The
    // assertion above on onCompletion's response.text is the load-bearing
    // one for this fix.
  });
});

describe('stream() — cache-hit sink.onResponse emission (F3)', () => {
  it('emits sink.onResponse with durationMs:0 on a cached stream, mirroring chat()', async () => {
    const provider = streamingProvider(() => {
      throw new Error('provider should not be called on cache hit');
    });
    const cached: ChatResponse = {
      id: 'cached-1',
      provider: 'cache',
      model: 'm1',
      text: 'cached!',
      assistant: { role: 'assistant', content: 'cached!', toolCalls: [] },
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 1, totalTokens: 1 },
    };
    const seen: ResponseEvent[] = [];
    const sink: Sink = { onResponse: (e) => void seen.push(e) };
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      sinks: [sink],
      hooks: { onCacheLookup: [async () => cached] },
    });
    await collect(stream(router, 'go'));
    assert.equal(seen.length, 1, 'cached stream must emit exactly one onResponse');
    const evt = seen[0];
    assert.ok(evt);
    assert.equal(evt.durationMs, 0, 'cache hit always uses durationMs:0');
    assert.equal(evt.model, cached.model);
    assert.equal(evt.finishReason, cached.finishReason);
    assert.deepEqual(evt.usage, cached.usage);
  });
});
