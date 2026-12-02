import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  AuthenticationError,
  ServerError,
  chat,
  createRouter,
  stream,
  type ChatDelta,
  type ChatRequest,
  type ChatResponse,
  type LifecycleEvent,
  type LifecycleObserver,
  type ProviderClient,
} from './index.js';
import { setSinkWarnLogger } from './internal/sinks.js';
import type { ProviderCapability } from './provider-utils/capabilities.js';

// ── helpers ──────────────────────────────────────────────────────────

function chatProvider(
  handler: (req: ChatRequest, attempt: { n: number }) => Promise<ChatResponse>,
  name = 'fake'
): { provider: ProviderClient; attempts: { n: number } } {
  const attempts = { n: 0 };
  const provider: ProviderClient = {
    name,
    capabilities: new Set(),
    async chat(req) {
      const n = attempts.n;
      attempts.n += 1;
      return handler(req, { n });
    },
  };
  return { provider, attempts };
}

const STREAM_CAP: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(['streaming']);

function streamingProvider(deltas: ReadonlyArray<ChatDelta>, name = 'fake'): ProviderClient {
  return {
    name,
    capabilities: STREAM_CAP,
    chat: async () => {
      throw new Error('chat not used in stream tests');
    },
    stream: async function* () {
      for (const d of deltas) yield d;
    },
  };
}

function helloResponse(model = 'm1', text = 'hello'): ChatResponse {
  return {
    id: 'resp_1',
    provider: 'fake',
    model,
    text,
    assistant: { role: 'assistant', content: text, toolCalls: [] },
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

// ── tests ────────────────────────────────────────────────────────────

describe('observers — chat path', () => {



  it('fires error + retry-attempt + a second route-select/pre-submit/completion on a single retry', async () => {
    const events: LifecycleEvent[] = [];
    const { provider } = chatProvider(async (_req, { n }) => {
      if (n === 0) {
        throw new ServerError({
          kind: 'Provider',
          subkind: 'ServerError',
          provider: 'fake',
          model: 'm1',
          message: 'boom',
          statusCode: 500,
        });
      }
      return helloResponse();
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      retries: { maxAttempts: 2, initialBackoffMs: 0, jitter: 0 },
      observers: [(e) => events.push(e)],
    });
    await chat(router, 'go', { sleep: async () => {} });
    const stages = events.map((e) => e.stage);
    assert.deepEqual(stages, [
      'route-select',
      'pre-submit',
      'error',
      'retry-attempt',
      'route-select',
      'pre-submit',
      'completion',
    ]);
  });
});

describe('observers — stream path', () => {
  it('fires the full sequence including chunk-per-delta and stream-end BEFORE completion', async () => {
    const events: LifecycleEvent[] = [];
    const provider = streamingProvider([
      { text: 'a' },
      { text: 'b' },
      { text: 'c' },
      { finishReason: 'stop' },
      { usage: { inputTokens: 1, outputTokens: 3, totalTokens: 4 } },
    ]);
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [(e) => events.push(e)],
    });
    const out: ChatDelta[] = [];
    for await (const d of stream(router, 'go')) out.push(d);
    const stages = events.map((e) => e.stage);
    // 1 route-select, 1 pre-submit, 1 stream-start, 5 chunks, 1 stream-end, 1 completion = 10 events
    assert.deepEqual(stages, [
      'route-select',
      'pre-submit',
      'stream-start',
      'chunk',
      'chunk',
      'chunk',
      'chunk',
      'chunk',
      'stream-end',
      'completion',
    ]);
    // Canonical order: stream-end BEFORE completion.
    const streamEndIdx = stages.indexOf('stream-end');
    const completionIdx = stages.indexOf('completion');
    assert.ok(streamEndIdx < completionIdx, 'stream-end must fire before completion');
  });

  it('fires route-select + pre-submit + cache-lookup ONLY on stream cache hit (no stream-start)', async () => {
    const events: LifecycleEvent[] = [];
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
    const provider = streamingProvider([], 'fake'); // Never used
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: { onCacheLookup: [async () => cached] },
      observers: [(e) => events.push(e)],
    });
    const out: ChatDelta[] = [];
    for await (const d of stream(router, 'go')) out.push(d);
    const stages = events.map((e) => e.stage);
    assert.deepEqual(stages, ['route-select', 'pre-submit', 'cache-lookup']);
  });
});

describe('observers — fanout semantics', () => {
  it('fires every observer on every event; one throwing does NOT block the others', async () => {
    const captured: number[] = [];
    const restoreWarnLogger = setSinkWarnLogger(() => {
      /* silence the suppressed-throw stack during the test */
    });
    try {
      const observerA: LifecycleObserver = () => {
        throw new Error('observer A explodes');
      };
      const observerB: LifecycleObserver = () => captured.push(1);
      const observerC: LifecycleObserver = () => captured.push(2);
      const { provider } = chatProvider(async () => helloResponse());
      const router = createRouter({
        routes: [{ provider, model: 'm1' }],
        observers: [observerA, observerB, observerC],
      });
      await chat(router, 'go');
    } finally {
      restoreWarnLogger();
    }
    // 3 events (route-select, pre-submit, completion) × 2 surviving observers = 6 captures.
    assert.equal(captured.length, 6);
    assert.deepEqual(captured, [1, 2, 1, 2, 1, 2]);
  });

  it('an observer throw is caught + routed through sinkWarn; never propagates to the user', async () => {
    const warnings: { message: string; error: unknown }[] = [];
    const restoreWarnLogger = setSinkWarnLogger((message, error) => {
      warnings.push({ message, error });
    });
    try {
      const observer: LifecycleObserver = () => {
        throw new Error('observer kaboom');
      };
      const { provider } = chatProvider(async () => helloResponse());
      const router = createRouter({
        routes: [{ provider, model: 'm1' }],
        observers: [observer],
      });
      // Must not throw despite observer kaboom.
      const response = await chat(router, 'go');
      assert.equal(response.text, 'hello');
    } finally {
      restoreWarnLogger();
    }
    // Three suppressed-throw warnings (one per fired event).
    assert.equal(warnings.length, 3);
    assert.ok(warnings.every((w) => /observer threw — suppressed/.test(w.message)));
    assert.ok(warnings.every((w) => w.error instanceof Error && /observer kaboom/.test(String(w.error))));
  });
});

describe('observers — event payload', () => {


  it('preserves the same requestId across all events of one call', async () => {
    const events: LifecycleEvent[] = [];
    const { provider } = chatProvider(async () => helloResponse());
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [(e) => events.push(e)],
    });
    await chat(router, 'go');
    assert.ok(events.length > 1);
    const firstId = events[0]?.requestId;
    assert.ok(firstId);
    assert.ok(events.every((e) => e.requestId === firstId));
  });
});

describe('observers — failover across routes', () => {
  it('fires error on route A, then route-select / pre-submit / completion on route B', async () => {
    const events: LifecycleEvent[] = [];
    const a = chatProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'mA',
        message: 'bad key',
        statusCode: 401,
      });
    }, 'A');
    const b = chatProvider(async () => helloResponse('mB', 'from B'), 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      observers: [(e) => events.push(e)],
    });
    await chat(router, 'go', { sleep: async () => {} });
    const stages = events.map((e) => e.stage);
    assert.deepEqual(stages, ['route-select', 'pre-submit', 'error', 'route-select', 'pre-submit', 'completion']);
    // Provider names match the route hop.
    assert.equal(events[0]?.providerName, 'A');
    assert.equal(events[3]?.providerName, 'B');
  });
});
