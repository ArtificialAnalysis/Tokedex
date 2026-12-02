import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { chat, createRouter, NetworkError, ProviderError, RouterError } from '@tokedex/core';
import { staticRequestAuthorizer, type FinalProviderRequest, type RequestAuthorizer } from '@tokedex/core/provider-utils';
import { assertHeaderSnapshotScrubbed } from '@tokedex/_test-suite';
import { openAiCompatible } from './index.js';

// In-process fetch mocks — mirror the openai package's test style.

interface MockCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly bodyJson: unknown;
}

function recordingFetch(handler: (call: MockCall) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const rawBody = init?.body;
    let bodyJson: unknown;
    if (typeof rawBody === 'string') {
      try {
        bodyJson = JSON.parse(rawBody);
      } catch {
        bodyJson = rawBody;
      }
    }
    const call: MockCall = { url, init, bodyJson };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f, calls };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const passed = init.headers;
  if (passed !== undefined) {
    if (passed instanceof Headers) {
      passed.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(passed)) {
      for (const [k, v] of passed) headers[k] = v;
    } else {
      for (const [k, v] of Object.entries(passed)) headers[k] = v;
    }
  }
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}


describe('openAiCompatible() factory', () => {

  it('refuses invalid base URLs clearly at construction without reading credentials or fetching', () => {
    let reads = 0;
    let fetches = 0;
    for (const baseUrl of ['not-a-url', 'file:///fixture', 'https://placeholder:placeholder@fixture.invalid', 'https://fixture.invalid/?query', 'https://fixture.invalid/#fragment', 'https://fixture.invalid?', 'https://fixture.invalid#']) {
      assert.throws(() => openAiCompatible({ baseUrl, apiKey: () => { reads++; return 'unused-synthetic-key'; },
        fetch: async () => { fetches++; return Response.json({}); },
      }), /baseUrl must be an absolute HTTP\(S\) URL without credentials, query or fragment/);
    }
    assert.equal(reads, 0);
    assert.equal(fetches, 0);
  });

  for (const [baseUrl, expected] of [
    ['http://localhost:80', 'http://localhost/v1/chat/completions'],
    ['http://LocalHost:11434', 'http://localhost:11434/v1/chat/completions'],
    ['https://API.fixture.invalid:443/base/', 'https://api.fixture.invalid/base/v1/chat/completions'],
  ] as const) for (const mode of ['none', 'api-key', 'authorizer'] as const) for (const stream of [false, true]) {
    it(`canonicalizes a public base URL once (${baseUrl}, ${mode}, ${stream ? 'streamed' : 'buffered'})`, async () => {
      const key = 'SYNTHETIC_COMPATIBLE_KEY_DO_NOT_USE_0123456789';
      let reads = 0;
      let authorized: FinalProviderRequest | undefined;
      const read = () => { reads++; return key; };
      const authorize: RequestAuthorizer = (request, context) => { authorized = request; return staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, read)(request, context); };
      const { fetch: f, calls } = recordingFetch(() => jsonResponse({ error: { message: `unavailable ${key}` } }, { status: 503 }));
      const client = openAiCompatible({ baseUrl, fetch: f, ...(mode === 'api-key' ? { apiKey: read } : mode === 'authorizer' ? { authorize } : {}) });
      assert.equal(reads, 0);
      const request = { model: 'fixture-model', input: 'Hi' };
      const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: client.profile!.id, fidelity: 'native' as const, degradations: [] } };
      await assert.rejects(async () => {
        if (stream) for await (const _event of client.streamEvents!(request, context)) { /* Drain. */ }
        else await client.invoke!(request, context);
      }, ProviderError);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, expected);
      assert.equal(new Request(calls[0]!.url, calls[0]!.init).url, expected);
      assert.equal(new Headers(calls[0]!.init?.headers).get('authorization'), mode === 'none' ? null : `Bearer ${key}`);
      assert.equal(reads, mode === 'none' ? 0 : 1);
      if (mode === 'authorizer') {
        assert.equal(authorized?.url, expected);
        assert.equal(authorized?.body, calls[0]!.init?.body);
        assert.equal(authorized?.method, calls[0]!.init?.method);
      }
    });
  }




  it('classifies a 401 from a local proxy as Authentication', async () => {
    const { fetch: f } = recordingFetch(() => jsonResponse({ error: { message: 'Unauthorized' } }, { status: 401 }));
    const router = createRouter({
      routes: [
        {
          provider: openAiCompatible({
            fetch: f,
            baseUrl: 'http://localhost:9999',
            name: 'proxy',
          }),
          model: 'm',
        },
      ],
    });
    let caught: unknown;
    try {
      await chat(router, 'Hi');
    } catch (e) {
      caught = e;
    }
    // Assert the CLASSIFIED error taxonomy, not just a message substring — a
    // 500 (or any status) whose body happened to echo "Unauthorized" would
    // sail past `message.includes(...)`. Pin the kind/subkind/statusCode so a
    // regression that mis-classifies a 401 (or stops classifying it) fails here.
    assert.ok(caught instanceof RouterError, 'expected a classified RouterError');
    if (!(caught instanceof RouterError)) return;
    assert.equal(caught.data.kind, 'Provider');
    if (caught.data.kind !== 'Provider') return;
    assert.equal(caught.data.subkind, 'Authentication');
    assert.equal(caught.data.statusCode, 401);
    assert.match(caught.data.message, /Unauthorized/);
  });

  it('reads a Retry-After it can parse, and a blank, negative or malformed one as none rather than zero', { tags: 'manual' }, async () => {
    const retryAfterMs = async (value: string): Promise<number | undefined> => {
      const { fetch: f } = recordingFetch(() => jsonResponse({ error: { message: 'slow down' } }, { status: 429, headers: { 'Retry-After': value } }));
      const provider = openAiCompatible({ fetch: f, baseUrl: 'http://localhost:9999', name: 'fixture' });
      const caught = await provider.chat({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal }).then(() => undefined, (e: unknown) => e);
      assert.ok(caught instanceof ProviderError, value);
      assert.equal(caught.data.subkind, 'RateLimit');
      return caught.data.retryAfterMs;
    };
    for (const [value, ms] of [['5', 5_000], ['0', 0], ['1.5', 1_500], [new Date(Date.now() - 60_000).toUTCString(), 0]] as const) {
      assert.equal(await retryAfterMs(value), ms, value);
    }
    const ahead = await retryAfterMs(new Date(Date.now() + 30_000).toUTCString());
    assert.ok(ahead !== undefined && ahead > 25_000 && ahead <= 30_000, String(ahead));
    for (const value of ['', '   ', '-1', '+5', '1e3', 'soon', 'foo 1']) assert.equal(await retryAfterMs(value), undefined, JSON.stringify(value));
  });

  // A suspended Fireworks account answers HTTP 412. The body
  // is the only place the reason lives, so it rides on `upstream`, scrubbed of
  // the credential and static header values this client sent.
  it('carries the scrubbed upstream error body on a 4xx', async () => {
    const key = 'fw-upstream-body-exact-key';
    const headerValue = 'static-header-exact-value';
    const reason = 'Account anonires-9d1hc9cphg5 is suspended, possibly due to reaching the monthly spending limit or failure to pay past invoices. Please go to https://fireworks.ai/account/billing for more information.';
    const { fetch: f } = recordingFetch(() => jsonResponse(
      { error: { message: `${reason} (key ${key}, header ${headerValue})`, code: 'PRECONDITION_FAILED', type: 'error' } },
      { status: 412 },
    ));
    const provider = openAiCompatible({ fetch: f, baseUrl: 'http://localhost:9999', name: 'fireworks', apiKey: key, headers: { 'X-Static': headerValue } });
    const router = createRouter({ routes: [{ provider, model: 'accounts/fireworks/models/glm-5p3-flash' }] });
    const caught = await chat(router, 'Hi').then(() => undefined, (e: unknown) => e);
    assert.ok(caught instanceof ProviderError);
    const upstream = caught.data.upstream;
    assert.equal(upstream?.status, 412);
    assert.equal(upstream?.message, `${reason} (key [redacted], header [redacted])`);
    assert.match(upstream?.body ?? '', /"code":"PRECONDITION_FAILED"/);
    for (const sent of [key, headerValue]) assert.equal(JSON.stringify(caught.data).includes(sent), false, sent);
  });

  it('sends and scrubs the headers given at construction, not later mutations', async () => {
    const key = 'fw-header-snapshot-exact-key';
    await assertHeaderSnapshotScrubbed(key, (headers, fetchImpl) => {
      const provider = openAiCompatible({ fetch: fetchImpl, baseUrl: 'http://localhost:9999', apiKey: key, headers });
      return () => provider.chat({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal });
    });
  });

  // The effort is the CALLER's choice. This adapter fronts hosts whose
  // reasoning tiers it cannot know, so it declares the full named vocabulary
  // and lets the upstream answer for itself; an allowlist here would refuse
  // efforts real upstreams accept. Admission must not be the thing that stops
  // a tier — asserted through `analyzeRequest`, which is what the canonical
  // runner consults before it will dispatch a candidate.
  it('declares every named effort, leaving model support to catalogue domains', () => {
    const provider = openAiCompatible({ baseUrl: 'http://localhost:9999', name: 'proxy', capabilities: ['reasoning'] });
    assert.deepEqual(provider.profile?.reasoningEffort?.named, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    // `analyzeRequest` is what the canonical runner consults before it will
    // dispatch a candidate, so an effort admitted here is one that can ship.
    // `none` is included: asking an upstream to turn reasoning OFF is a request
    // it is entitled to answer for itself.
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const report = provider.analyzeRequest?.({ model: 'm', input: 'hi', reasoning: { effort } } as never, 'strict');
      assert.notEqual(report?.fidelity, 'unsupported', effort);
      assert.ok(
        !(report?.issues ?? []).some((issue) => issue.path === '$.reasoning.effort'),
        `${effort} raises no issue against $.reasoning.effort`
      );
    }
  });

  // END-TO-END counterpart: a declared vocabulary is only real if the effort
  // survives candidate admission and lands on the wire. `xhigh` and `max` are
  // the tiers that previously died at admission, so they are the ones worth
  // pinning against the upstream body rather than against the profile alone.

  it('classifies malformed or empty successful response shapes as invalid upstream evidence', async () => {
    for (const choices of ['not-an-array', []] as const) {
      const { fetch: f } = recordingFetch(() => jsonResponse({ object: 'chat.completion', choices }));
      const router = createRouter({
        routes: [
          {
            provider: openAiCompatible({
              fetch: f,
              baseUrl: 'http://localhost:9999',
              name: 'proxy',
            }),
            model: 'm',
          },
        ],
        retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
      });

      await assert.rejects(chat(router, 'Hi'), (error: unknown) => {
        assert.ok(error instanceof RouterError);
        if (error.data.kind !== 'Provider') return false;
        assert.equal(error.data.subkind, 'ServerError');
        assert.equal(error.data.invalidResponse, true);
        assert.equal(error.data.statusCode, undefined);
        return true;
      });
    }
  });
});

describe('openAiCompatible() stream credential events', () => {
  const request = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };

  async function streamFailure(body: unknown): Promise<unknown> {
    const provider = openAiCompatible({
      baseUrl: 'http://localhost:9999',
      name: 'proxy',
      fetch: async () =>
        new Response(`data: ${JSON.stringify(body)}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    });
    try {
      for await (const _ of provider.streamEvents!(
        { model: request.model, input: 'hi' },
        {
          signal: new AbortController().signal,
          fidelity: {
            policy: 'strict' as const,
            providerProfileId: provider.profile?.id ?? '',
            fidelity: 'native' as const,
            degradations: [],
          },
        },
      )) void _;
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it('classifies nested authentication events without retaining upstream prose', async () => {
    const secret = 'compat-upstream-secret-marker';
    const error = await streamFailure({
      error: { type: 'invalid_request_error', code: 'invalid_api_key', message: secret },
    });

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.subkind, 'Authentication');
    assert.equal(error.data.statusCode, undefined);
    assert.equal(JSON.stringify(error.data).includes(secret), false);
  });


  it('ends the response on any other error the provider sends, with a fixed message and none of its prose', async () => {
    const secret = 'compat-upstream-outage-marker';
    for (const body of [{ error: { message: secret, type: 'server_error', param: null, code: 503 } }, { error: secret }]) {
      const error = await streamFailure(body);
      assert.ok(error instanceof ProviderError);
      assert.equal(error.data.subkind, 'ServerError');
      assert.equal(error.data.message, 'proxy stream: upstream sent an error event');
      assert.equal(error.data.statusCode, undefined);
      assert.equal(JSON.stringify(error.data).includes(secret), false);
    }
  });
});

describe('openAiCompatible() stream body', () => {
  const chunk = `data: ${JSON.stringify({ id: 'chunk', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`;
  const context = (provider: ReturnType<typeof openAiCompatible>, signal: AbortSignal) => ({
    signal,
    fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] },
  });

  it('classifies a body read failure as a network error without its transport detail', async () => {
    for (const aborted of [false, true]) {
      const controller = new AbortController();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(chunk));
        },
        pull(stream) {
          if (aborted) controller.abort();
          // What a reset socket surfaces as from a fetch body.
          stream.error(new TypeError('terminated', { cause: new Error('socket reset at 10.0.0.1') }));
        },
      });
      const provider = openAiCompatible({ baseUrl: 'http://localhost:9999', name: 'proxy', fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
      let error: unknown;
      try {
        for await (const _ of provider.streamEvents!({ model: 'm', input: 'hi' }, context(provider, controller.signal))) void _;
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof NetworkError, String(error));
      assert.equal(error.data.subkind, aborted ? 'Abort' : 'Other');
      assert.equal(error.message, aborted ? 'proxy stream aborted' : 'proxy stream: response read failed');
      assert.ok(!JSON.stringify(error.data).includes('10.0.0.1') && !error.message.includes('10.0.0.1'));
    }
  });

  it('cancels the upstream body when the caller stops after a delta', async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      // An upstream that never sends its terminal chunk.
      start(stream) { stream.enqueue(new TextEncoder().encode(chunk)); },
      cancel() { cancellations += 1; },
    });
    const provider = openAiCompatible({ baseUrl: 'http://localhost:9999', name: 'proxy', fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
    for await (const event of provider.streamEvents!({ model: 'm', input: 'hi' }, context(provider, new AbortController().signal))) {
      if (event.event.type === 'response.output_text.delta') break;
    }
    assert.equal(cancellations, 1);
  });
});
