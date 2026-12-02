import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  AuthenticationError,
  ConfigurationError,
  ServerError,
  chat,
  consoleObserver,
  createRouter,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type RouterLifecycleEvent,
} from '../index.js';
import type { ProviderCapability } from '../provider-utils/capabilities.js';

// ── helpers ──────────────────────────────────────────────────────────

function chatProvider(
  handler: (req: ChatRequest, attempt: { n: number }) => Promise<ChatResponse>,
  name = 'fake'
): ProviderClient {
  const attempts = { n: 0 };
  return {
    name,
    capabilities: new Set(),
    async chat(req) {
      const n = attempts.n;
      attempts.n += 1;
      return handler(req, { n });
    },
  };
}

const STREAM_CAP: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(['streaming']);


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

function capture(): { lines: string[]; log: (line: string) => void } {
  const lines: string[] = [];
  return { lines, log: (line) => lines.push(line) };
}

// ── tests ────────────────────────────────────────────────────────────

describe('consoleObserver — default output', () => {
  it('prefers invocation aggregate usage for multi-response canonical completions', () => {
    const { lines, log } = capture();
    const observer = consoleObserver({ log }) as (event: RouterLifecycleEvent) => void;
    observer({
      protocol: 'responses', stage: 'completion', providerName: 'fake', model: 'm1',
      attempt: 0, routeIndex: 0, requestId: 'req_multi', at: new Date(0).toISOString(), durationMs: 1,
      result: {
        invocation: { id: 'inv_1', usage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 } },
        responses: [
          { id: 'r1', object: 'response', provider: 'fake', model: 'm1', createdAt: 1, status: 'completed', output: [], termination: { reason: 'stop' } },
          { id: 'r2', object: 'response', provider: 'fake', model: 'm1', createdAt: 1, status: 'completed', output: [], termination: { reason: 'stop' } },
        ],
        coordinates: [
          { responseIndex: 0, inputIndex: 0, candidateIndex: 0 },
          { responseIndex: 1, inputIndex: 0, candidateIndex: 1 },
        ],
      },
    });
    assert.match(lines[0] ?? '', /tokens=7\/11/);
  });


  it('makes failover visible: error on route A, then route B selection and completion', async () => {
    const { lines, log } = capture();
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
        { provider: a, model: 'mA' },
        { provider: b, model: 'mB' },
      ],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'go', { sleep: async () => {}, requestIdOverride: 'req_fo' });
    assert.equal(lines.length, 4);
    assert.equal(lines[0], '[tokedex] route-select A/mA route=0 attempt=0 req=req_fo');
    assert.match(
      lines[1] ?? '',
      /^\[tokedex\] error A\/mA route=0 attempt=0 Provider\/Authentication status=401 \d+ms req=req_fo$/
    );
    assert.equal(lines[2], '[tokedex] route-select B/mB route=1 attempt=0 req=req_fo');
    assert.match(
      lines[3] ?? '',
      /^\[tokedex\] completion B\/mB route=1 attempt=0 \d+ms finish=stop tokens=1\/1 req=req_fo$/
    );
  });

  it('distinguishes the routes of a same-provider same-model failover pair', async () => {
    const { lines, log } = capture();
    const primary = chatProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'openai',
        model: 'gpt-4o-mini',
        message: 'bad key',
        statusCode: 401,
      });
    }, 'openai');
    const fallback = chatProvider(async () => helloResponse('gpt-4o-mini'), 'openai');
    const router = createRouter({
      routes: [
        { provider: primary, model: 'gpt-4o-mini' },
        { provider: fallback, model: 'gpt-4o-mini' },
      ],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'go', { sleep: async () => {}, requestIdOverride: 'req_same' });

    const routeSelects = lines.filter((l) => l.includes(' route-select '));
    assert.equal(routeSelects.length, 2);
    // The whole point of the failover trace: the second selection must be
    // readably a DIFFERENT route, not a re-selection of the first.
    assert.notEqual(routeSelects[0], routeSelects[1]);
    assert.equal(routeSelects[0], '[tokedex] route-select openai/gpt-4o-mini route=0 attempt=0 req=req_same');
    assert.equal(routeSelects[1], '[tokedex] route-select openai/gpt-4o-mini route=1 attempt=0 req=req_same');
  });


  it('prints a retry line carrying the backoff and the error classification', async () => {
    const { lines, log } = capture();
    const provider = chatProvider(async (_req, { n }) => {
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
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'go', { sleep: async () => {}, requestIdOverride: 'req_retry' });
    const retryLine = lines.find((l) => l.includes(' retry '));
    assert.equal(
      retryLine,
      '[tokedex] retry fake/m1 route=0 attempt=1 backoff=0ms Provider/ServerError status=500 req=req_retry'
    );
  });



  it('writes through console.error by default', async () => {
    const lines: unknown[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => {
      lines.push(parts.join(' '));
    };
    try {
      const router = createRouter({
        routes: [{ provider: chatProvider(async () => helloResponse()), model: 'm1' }],
        observers: [consoleObserver()],
      });
      await chat(router, 'go');
    } finally {
      console.error = original;
    }
    assert.equal(lines.length, 2);
    assert.ok(String(lines[0]).startsWith('[tokedex] route-select fake/m1 route=0 attempt=0'));
  });
});

describe('consoleObserver — privacy', () => {
  it('never prints request or response content', async () => {
    const { lines, log } = capture();
    const router = createRouter({
      routes: [{ provider: chatProvider(async () => helloResponse('m1', 'TOPSECRET-REPLY')), model: 'm1' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'TOPSECRET-PROMPT');
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(!line.includes('TOPSECRET-PROMPT'), `prompt leaked: ${line}`);
      assert.ok(!line.includes('TOPSECRET-REPLY'), `response leaked: ${line}`);
    }
  });

  it('never republishes upstream provider prose, which quotes rejected credentials', async () => {
    const { lines, log } = capture();
    const provider = chatProvider(async () => {
      throw new AuthenticationError({
        kind: 'Provider',
        subkind: 'Authentication',
        provider: 'openai',
        model: 'm1',
        // Shape taken from the credential-redaction conformance vectors:
        // real upstreams echo the key they rejected, and the prompt can ride
        // along in a 400 body.
        message: 'Incorrect API key provided: sk-live-SECRET123. Prompt was: TOPSECRET-PROMPT',
        statusCode: 401,
      });
    }, 'openai');
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'TOPSECRET-PROMPT', { sleep: async () => {} }).catch(() => undefined);
    const errorLine = lines.find((l) => l.includes(' error '));
    assert.ok(errorLine !== undefined);
    assert.ok(!errorLine.includes('sk-live-SECRET123'), `credential leaked: ${errorLine}`);
    assert.ok(!errorLine.includes('TOPSECRET-PROMPT'), `prompt leaked: ${errorLine}`);
    assert.ok(!errorLine.includes('Incorrect API key'), `upstream prose leaked: ${errorLine}`);
    // What survives is our own classification.
    assert.match(errorLine, /Provider\/Authentication status=401/);
  });

  it('does not leak an untyped provider throw, which is normalized into a Configuration message', async () => {
    const { lines, log } = capture();
    const provider = chatProvider(async () => {
      // errorToData() funnels this into Configuration/ProviderAuthorBug with
      // the exception text interpolated verbatim.
      throw new Error('sk-live-SECRET TOPSECRET-PROMPT');
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'TOPSECRET-PROMPT', { sleep: async () => {} }).catch(() => undefined);
    const errorLine = lines.find((l) => l.includes(' error '));
    assert.ok(errorLine !== undefined);
    assert.ok(!errorLine.includes('sk-live-SECRET'), `credential leaked: ${errorLine}`);
    assert.ok(!errorLine.includes('TOPSECRET-PROMPT'), `prompt leaked: ${errorLine}`);
    assert.match(errorLine, /Configuration\/ProviderAuthorBug/);
  });

  it('does not leak a ConfigurationError thrown directly by third-party provider code', async () => {
    const { lines, log } = capture();
    const provider = chatProvider(async () => {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'sk-live-SECRET TOPSECRET-PROMPT',
      });
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'TOPSECRET-PROMPT', { sleep: async () => {} }).catch(() => undefined);
    const errorLine = lines.find((l) => l.includes(' error '));
    assert.ok(errorLine !== undefined);
    assert.ok(!errorLine.includes('sk-live-SECRET'), `credential leaked: ${errorLine}`);
    assert.ok(!errorLine.includes('TOPSECRET-PROMPT'), `prompt leaked: ${errorLine}`);
    assert.match(errorLine, /Configuration\/InvalidConfig/);
  });

  it('keeps one event on one line when a provider name or model carries control characters', async () => {
    const { lines, log } = capture();
    const hostile = chatProvider(async () => helloResponse('m\x1b[31mX'), 'evil\nFAKE-INJECTED-LINE');
    const router = createRouter({
      routes: [{ provider: hostile, model: 'm\x1b[31mX' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'go', { requestIdOverride: 'req\nforged' });
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.equal(line.split('\n').length, 1, `forged extra line: ${line}`);
      assert.doesNotMatch(line, /[\u0000-\u001F\u007F-\u009F]/u, `raw control character reached the terminal: ${line}`);
    }
    assert.ok(lines[0]?.includes('evil\\nFAKE-INJECTED-LINE'));
  });


  it('escapes and caps the one sanctioned prose channel, clientSafeDetail', async () => {
    const { lines, log } = capture();
    const provider = chatProvider(async () => {
      throw new ServerError({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'fake',
        model: 'm1',
        message: 'sk-live-SECRET upstream prose',
        statusCode: 500,
        clientSafeDetail: `malformed SSE frame\nFAKE-INJECTED-LINE\rmore\x07bell ${'x'.repeat(300)}${'\u{1F600}'}`,
      });
    });
    const router = createRouter({
      routes: [{ provider, model: 'm1' }],
      observers: [consoleObserver({ log })],
    });
    await chat(router, 'go', { sleep: async () => {} }).catch(() => undefined);
    const errorLine = lines.find((l) => l.includes(' error '));
    assert.ok(errorLine !== undefined);
    // The contracted field crosses; the untrusted sibling `message` does not.
    assert.match(errorLine, /malformed SSE frame/);
    assert.ok(!errorLine.includes('sk-live-SECRET'), `credential leaked: ${errorLine}`);
    assert.equal(errorLine.split('\n').length, 1);
    assert.doesNotMatch(errorLine, /[\u0000-\u001F\u007F-\u009F]/u);
    assert.doesNotMatch(errorLine, /[\uD800-\uDFFF]/u, 'lone surrogate survived truncation');
    assert.ok(errorLine.length < 400, `line was ${errorLine.length} chars`);
    assert.match(errorLine, /…/);
  });
});
