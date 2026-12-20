import assert from 'node:assert/strict';
import { test } from 'vitest';
import { countInputTokens, createRouter, defineProvider, extractRouterErrorData, RateLimitError, respond, streamResponse, type RouterLifecycleEvent } from './index.js';
import type { FidelityDecision, ModelStreamEvent } from './ir/index.js';

for (const operation of ['respond', 'stream', 'count'] as const) {
  for (const pending of [false, true]) test(`${operation} cancels ${pending ? 'pending' : 'before'} admission without invoking a candidate`, async () => {
    let calls = 0;
    const provider = defineProvider({
      name: 'fixture', capabilities: [],
      profile: { id: 'fixture:test', provider: 'fixture', dialect: 'fixture.test', capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
      async chat() { throw new Error('unused'); },
      async invoke() { calls++; throw new Error('unexpected invoke'); },
      async *streamEvents(): AsyncIterable<ModelStreamEvent> { calls++; throw new Error('unexpected stream'); },
      async countInputTokens() { calls++; return 1; },
    });
    const router = createRouter({ routes: [{ provider, model: 'first' }, { provider, model: 'fallback' }], retries: { maxAttempts: 2 } });
    const controller = new AbortController();
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    let admissions = 0;
    const lifecycle: RouterLifecycleEvent[] = [];
    if (!pending) controller.abort();
    const options = { signal: controller.signal, admitFidelity: async () => { admissions++; started(); await held; }, observers: [(event: RouterLifecycleEvent) => { lifecycle.push(event); }] };
    const task = operation === 'respond' ? respond(router, { model: 'public', input: 'Hi' }, options)
      : operation === 'count' ? countInputTokens(router, { model: 'public', input: 'Hi' }, options)
        : (async () => { for await (const _event of streamResponse(router, { model: 'public', input: 'Hi' }, options)) { /* drain */ } })();
    if (pending) { await entered; controller.abort(); }
    let released = false;
    const timer = setTimeout(() => { released = true; finish(); }, 500);
    try {
      await assert.rejects(task, (error: unknown) => {
        const data = extractRouterErrorData(error);
        assert.equal(data?.kind, 'Network');
        assert.ok(data?.kind === 'Network');
        assert.equal(data.subkind, 'Abort');
        assert.equal(data.admittedFidelity, undefined);
        return true;
      });
      assert.equal(released, false, 'cancellation must not wait for admission to finish');
      assert.equal(calls, 0);
      assert.equal(admissions, pending ? 1 : 0);
      // A cancellation is not an admission veto: the attempt records it.
      if (operation !== 'count') {
        assert.equal(lifecycle.filter((event) => event.stage === 'route-select').length, 1);
        assert.equal(lifecycle.filter((event) => event.stage === 'error').length, 1);
      }
    } finally { clearTimeout(timer); finish(); }
  });
}

for (const operation of ['respond', 'stream'] as const) {
  test(`${operation} tries no other candidate once a deadline signal has fired`, async () => {
    const controller = new AbortController();
    const models: string[] = [];
    const expire = (model: string): never => {
      models.push(model);
      const reason = new DOMException('fixture deadline', 'TimeoutError');
      controller.abort(reason);
      throw reason;
    };
    const provider = defineProvider({
      name: 'fixture', capabilities: [],
      profile: { id: 'fixture:test', provider: 'fixture', dialect: 'fixture.test', capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
      async chat() { throw new Error('unused'); },
      async invoke(request) { return expire(request.model); },
      async *streamEvents(request): AsyncIterable<ModelStreamEvent> { expire(request.model); },
      async countInputTokens() { return 1; },
    });
    const router = createRouter({ routes: [{ provider, model: 'first' }, { provider, model: 'fallback' }], retries: { maxAttempts: 2 } });
    const lifecycle: RouterLifecycleEvent[] = [];
    const options = { signal: controller.signal, observers: [(event: RouterLifecycleEvent) => { lifecycle.push(event); }] };
    const task = operation === 'respond' ? respond(router, { model: 'public', input: 'Hi' }, options)
      : (async () => { for await (const _event of streamResponse(router, { model: 'public', input: 'Hi' }, options)) { /* drain */ } })();
    await assert.rejects(task, (error: unknown) => {
      const data = extractRouterErrorData(error);
      assert.ok(data?.kind === 'Network');
      assert.equal(data.subkind, 'Timeout');
      return true;
    });
    assert.deepEqual(models, ['first']);
    assert.equal(lifecycle.filter((event) => event.stage === 'route-select').length, 1);
  });
}

test('respond reports a deadline that fires during retry backoff as its timeout', async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = defineProvider({
    name: 'fixture', capabilities: [],
    profile: { id: 'fixture:test', provider: 'fixture', dialect: 'fixture.test', capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
    async chat() { throw new Error('unused'); },
    async invoke() {
      calls++;
      throw new RateLimitError({ kind: 'Provider', subkind: 'RateLimit', provider: 'fixture', model: 'first', message: 'slow down', statusCode: 429 });
    },
    async *streamEvents(): AsyncIterable<ModelStreamEvent> { throw new Error('unused'); },
    async countInputTokens() { return 1; },
  });
  const router = createRouter({ routes: [{ provider, model: 'first' }], retries: { maxAttempts: 3, initialBackoffMs: 1 } });
  const sleep = (_ms: number, signal: AbortSignal) => {
    controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
    return Promise.reject(signal.reason);
  };
  await assert.rejects(respond(router, { model: 'public', input: 'Hi' }, { signal: controller.signal, sleep }), (error: unknown) => {
    const data = extractRouterErrorData(error);
    assert.ok(data?.kind === 'Network');
    assert.equal(data.subkind, 'Timeout');
    return true;
  });
  assert.equal(calls, 1);
});

for (const operation of ['respond', 'stream', 'count'] as const) {
  test(`${operation} cancels between admission resolution and dispatch without reserving continuation`, async () => {
    let calls = 0;
    let reservations = 0;
    const controller = new AbortController();
    const provider = defineProvider({
      name: 'fixture', capabilities: [],
      profile: { id: 'fixture:test', provider: 'fixture', dialect: 'fixture.test', capabilities: {}, usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
      async chat() { throw new Error('unused'); },
      async invoke() { calls++; throw new Error('unexpected invoke'); },
      async *streamEvents(): AsyncIterable<ModelStreamEvent> { calls++; throw new Error('unexpected stream'); },
      async countInputTokens() { calls++; return 1; },
    });
    const router = createRouter({ routes: [{ provider, model: 'first' }, { provider, model: 'fallback' }], retries: { maxAttempts: 2 } });
    const options = {
      signal: controller.signal,
      admitFidelity(decision: FidelityDecision) {
        // Cancellation can run after the admission promise resolves but before
        // the awaiting execution owner resumes in the next microtask.
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort())));
        return decision;
      },
      continuationSession: {
        beginAttempt() {
          reservations++;
          return { validateResult() {}, validateEvent() {}, stage() {}, complete() {}, discard() {} };
        },
      },
    };
    const task = operation === 'respond' ? respond(router, { model: 'public', input: 'Hi' }, options)
      : operation === 'count' ? countInputTokens(router, { model: 'public', input: 'Hi' }, options)
        : (async () => { for await (const _event of streamResponse(router, { model: 'public', input: 'Hi' }, options)) { /* drain */ } })();
    await assert.rejects(task, (error: unknown) => {
      const data = extractRouterErrorData(error);
      assert.ok(data?.kind === 'Network');
      assert.equal(data.subkind, 'Abort');
      assert.equal(data.admittedFidelity, undefined);
      return true;
    });
    assert.equal(calls, 0);
    assert.equal(reservations, 0);
  });
}
