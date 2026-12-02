import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  chat,
  createRouter,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  AllRoutesFailedError,
  ConfigurationError,
  DocumentInputError,
  RateLimitError,
  AuthenticationError,
  NetworkError,
  ServerError,
} from './index.js';

function fakeProvider(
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

function helloResponse(model: string, text = 'hello'): ChatResponse {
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

describe('chat() — happy path', () => {


  it('runs onPreSubmit then onCompletion in declared order', async () => {
    const trace: string[] = [];
    const { provider } = fakeProvider(async (req) => {
      assert.equal(req.temperature, 0.5);
      trace.push('provider');
      return helloResponse(req.model);
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      hooks: {
        onPreSubmit: [
          async (req) => {
            trace.push('pre-A');
            return { ...req, temperature: 0.2 };
          },
          async (req) => {
            trace.push('pre-B');
            return { ...req, temperature: 0.5 };
          },
        ],
        onCompletion: [
          async (res) => {
            trace.push('post-A');
            return { ...res, text: res.text + '!' };
          },
          async (res) => {
            trace.push('post-B');
            return { ...res, text: res.text + '?' };
          },
        ],
      },
    });
    const response = await chat(router, 'go');
    assert.deepEqual(trace, ['pre-A', 'pre-B', 'provider', 'post-A', 'post-B']);
    assert.equal(response.text, 'hello!?');
  });
});

describe('chat() — retry + error paths', () => {

  it('does not retry non-retryable errors (auth)', async () => {
    const { provider, attempts } = fakeProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'fake',
        model: 'm1',
        message: 'bad key',
        statusCode: 401,
      });
    });
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    await assert.rejects(
      chat(router, 'go', { sleep: async () => {} }),
      (err: unknown) => err instanceof AuthenticationError
    );
    assert.equal(attempts.n, 1);
  });

  it('classifies untyped provider throws as ConfigurationError (no retry, fast-fail)', async () => {
    const { provider, attempts } = fakeProvider(async () => {
      throw new Error('provider bug — should not retry');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    let sleepCalls = 0;
    await assert.rejects(
      chat(router, 'go', {
        sleep: async () => {
          sleepCalls += 1;
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationError);
        assert.equal(err.data.subkind, 'ProviderAuthorBug');
        assert.match(err.message, /untyped error/);
        assert.match(err.message, /fake/);
        return true;
      }
    );
    // Configuration is non-retryable; the call must fast-fail without
    // consuming the retry budget on a provider-author bug. Assert the
    // observable fact (exactly one provider attempt, zero backoff sleeps)
    // rather than a flaky wall-clock threshold.
    assert.equal(attempts.n, 1, 'should not retry on untyped provider error');
    assert.equal(sleepCalls, 0, 'fast-fail must not schedule a retry backoff sleep');
  });

  it('retries nothing once a deadline signal has fired', async () => {
    const controller = new AbortController();
    const a = fakeProvider(async () => {
      const reason = new DOMException('fixture deadline', 'TimeoutError');
      controller.abort(reason);
      throw reason;
    }, 'A');
    const b = fakeProvider(async () => helloResponse('mB', 'must-not-run'), 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0 },
    });
    await assert.rejects(
      chat(router, 'go', { signal: controller.signal }),
      (err: unknown) => err instanceof NetworkError && err.data.subkind === 'Timeout'
    );
    assert.equal(a.attempts.n, 1);
    assert.equal(b.attempts.n, 0);
  });

  it('classifies AbortError throws as NetworkError (transport signal, not config bug)', async () => {
    const { provider } = fakeProvider(async () => {
      throw new DOMException('Aborted', 'AbortError');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof NetworkError);
      assert.equal(err.data.subkind, 'Abort');
      return true;
    });
  });

  it('classifies Error with name=AbortError as NetworkError (preserves the legitimate transport branch)', async () => {
    const { provider } = fakeProvider(async () => {
      const e = new Error('aborted via Error+name');
      e.name = 'AbortError';
      throw e;
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof NetworkError);
      assert.equal(err.data.subkind, 'Abort');
      return true;
    });
  });

  it('treats cancellation as terminal without retrying or failing over', async () => {
    const first = fakeProvider(async () => {
      throw new DOMException('Aborted', 'AbortError');
    }, 'first');
    const second = fakeProvider(async () => helloResponse('m2'), 'second');
    const router = createRouter({
      routes: [
        { provider: first.provider, model: 'm1' },
        { provider: second.provider, model: 'm2' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    let sleepCalls = 0;

    await assert.rejects(
      chat(router, 'go', {
        sleep: async () => {
          sleepCalls += 1;
        },
      }),
      (err: unknown) => err instanceof NetworkError && err.data.subkind === 'Abort'
    );
    assert.equal(first.attempts.n, 1);
    assert.equal(second.attempts.n, 0);
    assert.equal(sleepCalls, 0);
  });

  it('runs a mutating onPreSubmit hook exactly once per same-route retry iteration', async () => {
    // Regression: previously the runner seeded same-route retry iterations
    // from `preparedRequest` (the post-hook request), so a prepending hook
    // would re-prepend on top of its own output on every retry. Retry
    // iterations must restart from `initialRequest` so onPreSubmit applies
    // exactly once per attempt.
    const seen: ChatRequest[] = [];
    const { provider } = fakeProvider(async (req, { n }) => {
      seen.push(req);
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
      return helloResponse('m1');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      retries: { maxAttempts: 2, initialBackoffMs: 0, jitter: 0 },
      hooks: {
        onPreSubmit: [
          async (req) => ({
            ...req,
            messages: [{ role: 'system', content: 'INJECTED' }, ...req.messages],
          }),
        ],
      },
    });
    await chat(router, 'go', { sleep: async () => {} });

    function countInjected(req: ChatRequest): number {
      return req.messages.filter((m) => m.role === 'system' && m.content === 'INJECTED').length;
    }
    assert.equal(seen.length, 2, 'expected two attempts (first errors, second succeeds)');
    const firstAttempt = seen[0];
    const secondAttempt = seen[1];
    assert.ok(firstAttempt);
    assert.ok(secondAttempt);
    assert.equal(countInjected(firstAttempt), 1, 'first attempt must see exactly one injected system message');
    assert.equal(
      countInjected(secondAttempt),
      1,
      'second attempt must also see exactly one — onPreSubmit must NOT accumulate across retries'
    );
  });
});


describe('chat() — failover across routes', () => {
  it('retries on the same route on retryable errors; second route never sees traffic', async () => {
    const a = fakeProvider(async (_req, { n }) => {
      if (n < 2) {
        throw new RateLimitError({
          kind: 'Provider',
          subkind: 'RateLimit',
          provider: 'A',
          model: 'mA',
          message: 'slow down',
          statusCode: 429,
        });
      }
      return helloResponse('mA', 'from A');
    }, 'A');
    const b = fakeProvider(async () => helloResponse('mB', 'from B'), 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    const response = await chat(router, 'go', { sleep: async () => {} });
    assert.equal(response.text, 'from A');
    assert.equal(a.attempts.n, 3, 'expected 3 attempts on A (2 retries + success)');
    assert.equal(b.attempts.n, 0, 'B should never see traffic');
  });

  it('fails over to the next route on a non-retryable error; second route succeeds', async () => {
    const a = fakeProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'mA',
        message: 'bad key on A',
        statusCode: 401,
      });
    }, 'A');
    const b = fakeProvider(async () => helloResponse('mB', 'from B'), 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    const response = await chat(router, 'go', { sleep: async () => {} });
    assert.equal(response.text, 'from B');
    assert.equal(a.attempts.n, 1, 'A errored once, no retry on non-retryable');
    assert.equal(b.attempts.n, 1, 'B should serve the failed-over call');
  });

  it('keeps a provider-invalid 2xx terminal instead of opening a sibling route', async () => {
    const a = fakeProvider(async () => {
      throw new ServerError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'A',
        model: 'mA',
        message: 'provider returned an invalid success payload',
        invalidResponse: true,
      });
    }, 'A');
    const b = fakeProvider(async () => helloResponse('mB', 'must-not-run'), 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
      hooks: { onError: [async () => ({ action: 'retry' as const })] },
    });

    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof ServerError);
      assert.equal(err.data.invalidResponse, true);
      return true;
    });
    assert.equal(a.attempts.n, 1, 'hook policy must not create a second native attempt');
    assert.equal(b.attempts.n, 0, 'invalid provider output must not select a sibling route');
  });

  for (const retryHook of [false, true]) {
    it(`keeps a document the provider could not read terminal instead of opening a sibling route (${retryHook ? 'retry hook' : 'no hooks'})`, async () => {
      const a = fakeProvider(async () => {
        throw new DocumentInputError({
          kind: 'DocumentInput',
          subkind: 'InvalidDocument',
          reason: 'unreachable',
          statusCode: 404,
          message: 'document answered HTTP 404',
        });
      }, 'A');
      const b = fakeProvider(async () => helloResponse('mB', 'must-not-run'), 'B');
      const router = createRouter({
        routes: [
          { provider: a.provider, model: 'mA' },
          { provider: b.provider, model: 'mB' },
        ],
        retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
        ...(retryHook ? { hooks: { onError: [async () => ({ action: 'retry' as const })] } } : {}),
      });

      await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
        assert.ok(err instanceof DocumentInputError, `expected DocumentInputError, got ${String(err)}`);
        assert.equal(err.data.reason, 'unreachable');
        return true;
      });
      assert.equal(a.attempts.n, 1, 'the document must not be read again');
      assert.equal(b.attempts.n, 0, 'an unreadable document must not select a sibling route');
    });
  }

  it('throws AllRoutesFailedError with attempts[] when every route fails on non-retryable errors', async () => {
    const a = fakeProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'mA',
        message: 'bad key on A',
        statusCode: 401,
      });
    }, 'A');
    const b = fakeProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'B',
        model: 'mB',
        message: 'bad key on B',
        statusCode: 401,
      });
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof AllRoutesFailedError);
      assert.equal(err.data.kind, 'AllRoutesFailed');
      if (err.data.kind !== 'AllRoutesFailed') return false;
      assert.equal(err.data.attempts.length, 2);
      assert.equal(err.data.attempts[0]?.route.provider, 'A');
      assert.equal(err.data.attempts[1]?.route.provider, 'B');
      return true;
    });
    assert.equal(a.attempts.n, 1);
    assert.equal(b.attempts.n, 1);
  });

  it("throws the route's typed error (NOT AllRoutesFailed) when retry budget exhausts on a single route", async () => {
    const a = fakeProvider(async () => {
      throw new ServerError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'A',
        model: 'mA',
        message: 'boom on A',
        statusCode: 503,
      });
    }, 'A');
    const b = fakeProvider(async () => helloResponse('mB'), 'B');
    const c = fakeProvider(async () => helloResponse('mC'), 'C');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
        { provider: c.provider, model: 'mC' },
      ],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof ServerError, 'expected ServerError, not AllRoutesFailed');
      return true;
    });
    assert.equal(a.attempts.n, 3, 'A burns through the full budget');
    assert.equal(b.attempts.n, 0, 'B never sees traffic (failover gated by budget)');
    assert.equal(c.attempts.n, 0, 'C never sees traffic');
  });

  it("overlays route.model on the request — failover to route B sends B's model to its provider", async () => {
    // Route A errors (401). The user's request specifies model "a-model".
    // After failover, route B's provider must receive model "b-model" —
    // NOT the user's original "a-model".
    let bSawModel: string | undefined;
    const a = fakeProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'A',
        model: 'a-model',
        message: 'bad key on A',
        statusCode: 401,
      });
    }, 'A');
    const b = fakeProvider(async (req) => {
      bSawModel = req.model;
      return helloResponse(req.model, 'from B');
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'a-model' },
        { provider: b.provider, model: 'b-model' },
      ],
    });
    const response = await chat(router, { messages: [{ role: 'user', content: 'go' }] }, { sleep: async () => {} });
    assert.equal(response.text, 'from B');
    assert.equal(bSawModel, 'b-model', 'route B must see its own model');
  });

  // The runtime "user-supplied request.model is overlaid" test that lived
  // here was deleted in #57's F1 — `ChatCallInput` now structurally
  // forbids `model`, so the test no longer compiles. The type-level
  // assertion in `model-authoritative.test-d.ts` enforces the policy at
  // the boundary.

  it('runs a mutating onPreSubmit hook exactly once per route iteration over a 2-route failover', async () => {
    // Regression: previously the runner seeded each failover iteration
    // from `preparedRequest` (the post-hook request), so a hook that
    // prepends a system message would re-prepend on top of its own output
    // every failover. Failover iterations must restart from
    // `initialRequest` so onPreSubmit applies exactly once per route.
    const seenByA: ChatRequest[] = [];
    const seenByB: ChatRequest[] = [];
    const a = fakeProvider(async (req) => {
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
    const b = fakeProvider(async (req) => {
      seenByB.push(req);
      return helloResponse(req.model, 'from B');
    }, 'B');
    const router = createRouter({
      routes: [
        { provider: a.provider, model: 'mA' },
        { provider: b.provider, model: 'mB' },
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
    await chat(router, 'go', { sleep: async () => {} });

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
      'route B must also see exactly one — onPreSubmit must NOT accumulate across failovers'
    );
  });
});
