import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { RouterError, UPSTREAM_ERROR_BODY_MAX_CHARS, type ChatRequest } from '@tokedex/core';
import { createCompiledGoogleClient, google } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  bodyText: string | undefined;
  redirect: RequestRedirect | undefined;
}

function recordingFetch(handler: () => Response): { fetch: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    const raw = init?.headers;
    if (raw instanceof Headers) raw.forEach((v, k) => (headers[k] = v));
    else if (raw !== undefined && !Array.isArray(raw)) Object.assign(headers, raw);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, headers, bodyText, redirect: init?.redirect });
    return handler();
  };
  return { fetch: f, calls };
}

const ctx = () => ({ signal: new AbortController().signal });
const okBody = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
};
const basicReq: ChatRequest = { model: 'gemini-2.0-flash', messages: [{ role: 'user', content: 'Hi' }] };

describe('google client: URL + auth', () => {
  test('compiled construction rejects an uninstalled request contract before credential resolution', () => {
    assert.throws(
      () => createCompiledGoogleClient('google.generate-content.request.v3' as never, { authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => { throw new Error('must not resolve'); }) }, () => {}),
      /request contract is not installed/,
    );
  });

  test('a compiled GenerateContent host owns its typed provider errors', async () => {
    const { fetch } = recordingFetch(() => Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status: 429 }));
    const provider = createCompiledGoogleClient('google.generate-content.request.v2', {
      providerId: 'fixture-host', fetch, authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'fixture-token'),
    }, () => {});
    await assert.rejects(provider.chat(basicReq, ctx()), (error: unknown) =>
      error instanceof RouterError && error.data.kind === 'Provider' && error.data.provider === 'fixture-host' && error.data.statusCode === 429);
  });

  test('adapter-owned authentication headers cannot be overridden by static headers', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const provider = google({
      apiKey: 'trusted-key',
      fetch: f,
      headers: {
        'x-goog-api-key': 'untrusted-key',
        Authorization: 'Bearer untrusted',
        'Content-Type': 'text/plain',
        'x-router-trace': 'trace',
      },
    });
    await provider.chat(basicReq, ctx());
    assert.equal(calls[0]?.headers['x-goog-api-key'], 'trusted-key');
    assert.equal(calls[0]?.headers['Authorization'], undefined);
    assert.equal(calls[0]?.headers['Content-Type'], 'application/json');
    assert.equal(calls[0]?.headers['x-router-trace'], 'trace');
  });

  test('snapshots caller headers before any credential resolution', async () => {
    let keyReads = 0;
    let fetchCalls = 0;
    const headers = Object.defineProperty({}, 'x-router-trace', {
      enumerable: true,
      get() {
        throw new Error('hostile header getter');
      },
    }) as Record<string, string>;

    assert.throws(
      () => google({
        apiKey: async () => {
          keyReads += 1;
          return 'secret-key';
        },
        headers,
        fetch: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify(okBody), { status: 200 });
        },
      }),
      /headers must be valid HTTP headers/,
    );
    assert.equal(keyReads, 0);
    assert.equal(fetchCalls, 0);
  });


  test('constructs legacy target URLs before resolving credentials', async () => {
    let keyReads = 0;
    const provider = google({
      apiKey: async () => {
        keyReads += 1;
        return 'secret-key';
      },
    });
    const invalidModelRequest = { ...basicReq, model: '\ud800' };

    await assert.rejects(provider.chat(invalidModelRequest, ctx()), URIError);
    const iterator = provider.stream(invalidModelRequest, ctx())[Symbol.asyncIterator]();
    await assert.rejects(iterator.next(), URIError);
    assert.equal(keyReads, 0);
  });

  test('rejects unsafe base URLs at construction', () => {
    assert.throws(() => google({ apiKey: 'k', baseUrl: 'https://key@proxy.example/v1beta' }), /baseUrl must be an HTTP/);
    assert.throws(() => google({ apiKey: 'k', baseUrl: 'https://proxy.example/v1beta?target=elsewhere' }), /baseUrl must be an HTTP/);
  });


  test('canonical defaultArgs participate in analysis and exact provider encoding', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const provider = google({ apiKey: 'k', fetch: f, defaultArgs: { generationConfig: { thinkingConfig: { thinkingBudget: 256 } }, x_provider_default: true } });
    assert.equal(provider.analyzeRequest?.({ model: 'gemini-2.0-flash', input: 'Hi' }).fidelity, 'native');
    assert.ok(provider.invoke);
    await provider.invoke({ model: 'gemini-2.0-flash', input: 'Hi' }, {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    });
    const body = JSON.parse(calls[0]?.bodyText ?? '{}') as Record<string, unknown>;
    assert.deepEqual(body['generationConfig'], { thinkingConfig: { thinkingBudget: 256 } });
    assert.equal(body['x_provider_default'], true);

    assert.equal(provider.analyzeRequest?.({ model: 'gemini-2.0-flash', input: 'Hi', temperature: 0.5 }).fidelity, 'unsupported');
  });


  test('a per-call Google option replaces the default of the same field', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const defaults = { safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }], labels: { team: 'default' }, cachedContent: 'cachedContents/default' };
    const provider = google({ apiKey: 'k', fetch: f, defaultArgs: defaults });
    const perCall = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];
    await provider.chat({ ...basicReq, providerOptions: { google: { safetySettings: perCall } }, extra: { google: { labels: { team: 'call' } } } }, ctx());
    const body = JSON.parse(calls[0]?.bodyText ?? '{}') as Record<string, unknown>;
    assert.deepEqual(body['safetySettings'], perCall);
    assert.deepEqual(body['labels'], { team: 'call' });
    assert.equal(body['cachedContent'], 'cachedContents/default', 'a default the call leaves alone is still sent');
  });

  test('a Chat-lane stream that never reports modelVersion answers for the requested model', async () => {
    const sse = `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] })}\n\n`;
    const { fetch: f } = recordingFetch(() => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const deltas = [];
    for await (const delta of google({ apiKey: 'k', fetch: f }).stream(basicReq, ctx())) deltas.push(delta);
    assert.equal(deltas.map((delta) => delta.text ?? '').join(''), 'hi');
    assert.equal(deltas.at(-1)?.finishReason, 'stop');
  });

  test('a Chat-lane reasoning effort becomes the canonical encoder thinking config', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const provider = google({ apiKey: 'k', fetch: f });
    await provider.chat({ ...basicReq, model: 'gemini-unreviewed', reasoning: { effort: 'medium' } }, ctx());
    await provider.chat({ ...basicReq, model: 'gemini-unreviewed', reasoning: { budgetTokens: 2048 } }, ctx());
    const thinking = calls.map((call) => (JSON.parse(call.bodyText ?? '{}') as { generationConfig?: { thinkingConfig?: Record<string, unknown> } }).generationConfig?.thinkingConfig);
    assert.deepEqual(thinking[0], { thinkingLevel: 'MEDIUM', includeThoughts: true });
    assert.deepEqual(thinking[1], { thinkingBudget: 2048, includeThoughts: true });
  });

  test('a Chat-lane request for several candidates is refused before dispatch', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    await assert.rejects(google({ apiKey: 'k', fetch: f }).chat({ ...basicReq, providerOptions: { google: { generationConfig: { candidateCount: 2 } } } }, ctx()),
      (error: unknown) => error instanceof RouterError && error.data.kind === 'Configuration' && error.data.subkind === 'UnsupportedRequest' && /several response candidates/.test(error.message));
    assert.equal(calls.length, 0);
  });

  test('google() sends a caller-set includeThoughts, and asks for thoughts when only the thinking is set', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const provider = google({ apiKey: 'k', fetch: f });
    for (const reasoning of [{ budgetTokens: 256 }, { budgetTokens: 256, includeThoughts: false }, { includeThoughts: true }]) await provider.chat({ ...basicReq, reasoning }, ctx());
    assert.deepEqual(calls.map(({ bodyText }) => JSON.parse(bodyText!).generationConfig), [
      { thinkingConfig: { thinkingBudget: 256, includeThoughts: true } },
      { thinkingConfig: { thinkingBudget: 256, includeThoughts: false } },
      { thinkingConfig: { includeThoughts: true } },
    ]);
  });
});

describe('google client: streaming URL', () => {
  test('stream hits :streamGenerateContent?alt=sse', async () => {
    const sse = 'data: {"modelVersion":"gemini-2.0-flash","candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n';
    const { fetch: f, calls } = recordingFetch(
      () => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    );
    const provider = google({ apiKey: 'k', fetch: f });
    const deltas = [];
    for await (const d of provider.stream(basicReq, { signal: new AbortController().signal })) {
      deltas.push(d);
    }
    assert.equal(
      calls[0]?.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse'
    );
    assert.ok(deltas.some((d) => d.text === 'hi'));
  });
});

// Real Gemini stream frames name the serving model; the canonical decoder requires it.
function sseOf(frames: readonly Record<string, unknown>[]): string {
  return frames.map((frame) => `data: ${JSON.stringify({ modelVersion: 'gemini-2.0-flash', ...frame })}\n\n`).join('');
}

async function streamed(sse: string) {
  const { fetch: f } = recordingFetch(
    () => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  );
  const deltas = [];
  for await (const delta of google({ apiKey: 'k', fetch: f }).stream(basicReq, ctx())) deltas.push(delta);
  return deltas;
}

function replaySignatures(assistant: { replay?: { items: readonly unknown[] } } | null | undefined): string[] {
  return JSON.stringify(assistant?.replay?.items ?? []).match(/"signature":"[^"]+"/g)?.map((match) => match.slice(13, -1)) ?? [];
}

describe('google client: Chat-lane stream cleanup', () => {
  // One frame, then a body that never ends: only a cancel can close it.
  function openStream(frame: Record<string, unknown>) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(sseOf([frame]))); },
      cancel() { cancelled = true; },
    });
    const provider = google({ apiKey: 'k', fetch: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) });
    return { stream: provider.stream(basicReq, ctx()), cancelled: () => cancelled };
  }

  test('a caller that stops early cancels the upstream body', async () => {
    const { stream, cancelled } = openStream({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] });
    for await (const delta of stream) if (delta.text !== undefined) break;
    assert.equal(cancelled(), true);
  });

  test('an answer with no Chat projection cancels the upstream body', async () => {
    const { stream, cancelled } = openStream({ candidates: [0, 1].map((index) => ({ index, content: { role: 'model', parts: [{ text: `c${index}` }] } })) });
    await assert.rejects((async () => { for await (const _ of stream) { /* drain */ } })(),
      (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.invalidResponse === true);
    assert.equal(cancelled(), true);
  });
});

describe('google client: Chat-lane stream terminal evidence', () => {
  async function collectStream(sse: string): Promise<RouterError> {
    try {
      await streamed(sse);
      assert.fail('expected stream failure');
    } catch (error) {
      assert.ok(error instanceof RouterError);
      return error;
    }
  }

  test('fails closed when EOF arrives before a candidate terminal finish reason', async () => {
    const error = await collectStream(sseOf([{ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] }]));
    assert.equal(error.data.kind, 'Network');
    assert.equal(error.data.message, 'google stream: connection closed before every candidate had a finish reason');
  });

  test('classifies a terminal prompt block without exposing its provider prose', async () => {
    const secret = 'provider-controlled-prompt-block-detail';
    const error = await collectStream(sseOf([{ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: secret } }]));
    assert.equal(error.data.kind, 'Provider');
    if (error.data.kind === 'Provider') {
      assert.equal(error.data.subkind, 'SafetyBlocked');
      assert.equal(error.data.message, 'google stream: provider blocked the prompt');
      assert.equal(JSON.stringify(error.data).includes(secret), false);
    }
  });

  test('fails safe for a future prompt block reason without reflecting it', async () => {
    const sentinel = 'FUTURE_PROVIDER_BLOCK_REASON';
    const error = await collectStream(sseOf([{ promptFeedback: { blockReason: sentinel } }]));
    assert.equal(error.data.kind, 'Provider');
    if (error.data.kind !== 'Provider') return;
    assert.equal(error.data.subkind, 'SafetyBlocked');
    assert.equal(JSON.stringify(error.data).includes(sentinel), false);
  });

  test('reports a failed Gemini turn as an error and a filtered one as content_filter', async () => {
    for (const [nativeReason, finishReason] of [['OTHER', 'error'], ['MISSING_THOUGHT_SIGNATURE', 'error'], ['IMAGE_SAFETY', 'content_filter'], ['LANGUAGE', 'content_filter']] as const) {
      const deltas = await streamed(sseOf([{ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason: nativeReason }] }]));
      assert.equal(deltas.at(-1)?.finishReason, finishReason, nativeReason);
    }
  });


  test('accepts a safety-metadata-only intermediate frame before a terminal candidate', async () => {
    const deltas = await streamed(sseOf([
      { candidates: [{ index: 0, safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }] }] },
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
    ]));
    assert.ok(deltas.some((delta) => delta.text === 'ok'));
    assert.ok(deltas.some((delta) => delta.finishReason === 'stop'));
  });

  test('carries a signed reasoning part in the replay, not as a reasoning signature', async () => {
    const deltas = await streamed(sseOf([{
      candidates: [{ content: { role: 'model', parts: [{ text: 'thinking', thought: true, thoughtSignature: 'SIG_REASON==' }] }, finishReason: 'STOP' }],
    }]));
    assert.deepEqual(deltas.filter((delta) => delta.reasoning !== undefined).map(({ fidelity: _decision, ...delta }) => delta), [{ reasoning: 'thinking' }]);
    assert.equal(deltas[0]?.fidelity?.policy, 'best_effort', 'the stream reports its decision on its first delta');
    assert.equal(deltas.some((delta) => delta.reasoningSignature !== undefined), false);
    assert.deepEqual(replaySignatures(deltas.at(-1)?.assistant), ['SIG_REASON==']);
  });

  test('carries an empty thought part that holds only its signature in the replay', async () => {
    const deltas = await streamed(sseOf([{
      candidates: [{ content: { role: 'model', parts: [{ text: '', thought: true, thoughtSignature: 'SIG_ONLY==' }] }, finishReason: 'STOP' }],
    }]));
    assert.deepEqual(replaySignatures(deltas.at(-1)?.assistant), ['SIG_ONLY==']);
  });

  for (const [name, candidates] of [
    ['multiple candidates', [
      { index: 0, content: { role: 'model', parts: [{ text: 'one' }] }, finishReason: 'STOP' },
      { index: 1, content: { role: 'model', parts: [{ text: 'two' }] }, finishReason: 'STOP' },
    ]],
    ['output media', [{
      content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] },
      finishReason: 'STOP',
    }]],
  ] as const) {
    test(`fails closed for ${name}`, async () => {
      const error = await collectStream(sseOf([{ candidates }]));
      assert.equal(error.data.kind, 'Provider');
      if (error.data.kind !== 'Provider') return;
      assert.equal(error.data.subkind, 'ServerError');
      assert.equal(error.data.invalidResponse, true);
      assert.equal(error.data.message, 'google: upstream response has no Chat projection');
    });
  }
});

describe('google client: Chat-lane response projection', () => {
  async function buffered(body: unknown) {
    const { fetch: f } = recordingFetch(() => new Response(JSON.stringify(body), { status: 200 }));
    return google({ apiKey: 'k', fetch: f }).chat(basicReq, ctx());
  }


  test('carries one signed reasoning part in the replay, not as a reasoning signature', async () => {
    const response = await buffered({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ text: 'thinking', thought: true, thoughtSignature: 'SIG_REASON==' }],
        },
        finishReason: 'STOP',
      }],
    });
    assert.equal(response.reasoning, 'thinking');
    assert.equal(response.reasoningSignature, undefined);
    assert.deepEqual(replaySignatures(response.assistant), ['SIG_REASON==']);
  });

  test('keeps every signed reasoning part, in order, in the replay', async () => {
    const response = await buffered({
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { text: 'one', thought: true, thoughtSignature: 'SIG_1==' },
            { text: 'two', thought: true, thoughtSignature: 'SIG_2==' },
            { text: 'unsigned', thought: true },
          ],
        },
        finishReason: 'STOP',
      }],
    });
    assert.equal(response.reasoning, 'onetwounsigned');
    assert.deepEqual(replaySignatures(response.assistant), ['SIG_1==', 'SIG_2==']);
  });

  test('fails closed for multiple candidates', async () => {
    await assert.rejects(
      buffered({
        candidates: [
          { content: { role: 'model', parts: [{ text: 'one' }] }, finishReason: 'STOP' },
          { content: { role: 'model', parts: [{ text: 'two' }] }, finishReason: 'STOP' },
        ],
      }),
      (error: unknown) => error instanceof RouterError
        && error.data.kind === 'Provider'
        && error.data.invalidResponse === true,
    );
  });
});

describe('google client: canonical usage', () => {
  const additiveUsage = {
    promptTokenCount: 108,
    candidatesTokenCount: 35,
    thoughtsTokenCount: 96,
    totalTokenCount: 239,
  };


  test('keeps streamGenerateContent usage cumulative through the terminal response', async () => {
    const chunks = [
      {
        responseId: 'gemini-native', modelVersion: 'gemini-2.5-flash',
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] } }],
        usageMetadata: { promptTokenCount: 108, candidatesTokenCount: 10, thoughtsTokenCount: 20, totalTokenCount: 138 },
      },
      {
        responseId: 'gemini-native', modelVersion: 'gemini-2.5-flash',
        candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
        usageMetadata: additiveUsage,
      },
      {
        responseId: 'gemini-native', modelVersion: 'gemini-2.5-flash',
        candidates: [], usageMetadata: additiveUsage,
      },
    ];
    const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
    const { fetch: f } = recordingFetch(() => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const provider = google({ apiKey: 'k', fetch: f });
    assert.ok(provider.streamEvents);

    const events = [];
    for await (const event of provider.streamEvents(
      { model: 'gemini-2.5-flash', input: 'Hi', stream: true },
      {
        signal: new AbortController().signal,
        fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
      },
    )) events.push(event);

    const terminal = events.at(-1)?.event;
    assert.equal(terminal?.type, 'response.completed');
    if (terminal?.type !== 'response.completed') return;
    assert.deepEqual(terminal.response.usage, {
      inputTokens: 108,
      outputTokens: 131,
      totalTokens: 239,
      outputTokensDetails: { reasoningTokens: 96, answerTokens: 35 },
    });
  });
});

describe('google client: error classification', () => {
  async function classify(status: number, body: unknown, headers: Record<string, string> = {}) {
    const { fetch: f } = recordingFetch(
      () => new Response(JSON.stringify(body), { status, headers })
    );
    const provider = google({ apiKey: 'k', fetch: f });
    try {
      await provider.chat(basicReq, ctx());
      assert.fail('expected throw');
    } catch (e) {
      assert.ok(e instanceof RouterError);
      return e.data;
    }
  }

  test('200 malformed JSON → retryable typed invalid-upstream error', async () => {
    const { fetch: f } = recordingFetch(() => new Response('{not-json', { status: 200 }));
    const provider = google({ apiKey: 'k', fetch: f });
    let caught: unknown;
    try {
      await provider.chat(basicReq, ctx());
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof RouterError);
    if (!(caught instanceof RouterError) || caught.data.kind !== 'Provider') return;
    assert.equal(caught.data.subkind, 'ServerError');
    assert.equal(caught.data.invalidResponse, true);
  });

  test('200 completed candidate with empty content → an empty stop turn', async () => {
    const { fetch: f } = recordingFetch(
      () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] }),
          { status: 200 }
        )
    );
    const response = await google({ apiKey: 'k', fetch: f }).chat(basicReq, ctx());
    assert.equal(response.text, '');
    assert.equal(response.finishReason, 'stop');
  });

  test('200 empty safety candidate → valid content-filter response', async () => {
    const { fetch: f } = recordingFetch(
      () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'SAFETY' }] }),
          { status: 200 }
        )
    );
    const provider = google({ apiKey: 'k', fetch: f });

    const response = await provider.chat(basicReq, ctx());

    assert.equal(response.text, '');
    assert.equal(response.finishReason, 'content_filter');
  });

  test('UNAUTHENTICATED 401 → Authentication', async () => {
    const data = await classify(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'bad key' } });
    assert.equal(data.kind, 'Provider');
    if (data.kind === 'Provider') {
      assert.equal(data.subkind, 'Authentication');
      assert.equal(data.statusCode, 401);
    }
  });

  test('RESOURCE_EXHAUSTED 429 + Retry-After → RateLimit with retryAfterMs', async () => {
    const data = await classify(
      429,
      { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } },
      { 'Retry-After': '5' }
    );
    if (data.kind === 'Provider') {
      assert.equal(data.subkind, 'RateLimit');
      assert.equal(data.retryAfterMs, 5000);
    }
  });



  test('RESOURCE_EXHAUSTED 429 takes its wait from RetryInfo when no Retry-After header names one', async () => {
    const error = {
      code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '24.5s' },
      ],
    };
    const bodyOnly = await classify(429, { error });
    const withHeader = await classify(429, { error }, { 'Retry-After': '3' });
    assert.equal(bodyOnly.kind === 'Provider' ? bodyOnly.retryAfterMs : undefined, 24_500);
    assert.equal(withHeader.kind === 'Provider' ? withHeader.retryAfterMs : undefined, 3_000);
  });

  test('INVALID_ARGUMENT 400 with reason API_KEY_INVALID → BadRequest with the credentialFault marker', async () => {
    const data = await classify(400, {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'API key not valid. Please pass a valid API key.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }],
      },
    });
    assert.equal(data.kind, 'Provider');
    if (data.kind === 'Provider') {
      assert.equal(data.subkind, 'BadRequest');
      assert.equal(data.statusCode, 400);
      assert.equal(data.credentialFault, true);
    }
  });

  test('INVALID_ARGUMENT 400 without a credential reason carries no credentialFault marker', async () => {
    const data = await classify(400, {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'bad field',
        details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [] }],
      },
    });
    if (data.kind === 'Provider') assert.equal(data.credentialFault, undefined);
  });



  test('keeps provider error prose on the upstream body only', async () => {
    const prose = 'provider-prose-stays-on-upstream';
    const data = await classify(500, { error: { code: 500, status: 'INTERNAL', message: `upstream said ${prose}` } });
    assert.equal(data.kind, 'Provider');
    if (data.kind === 'Provider') {
      assert.equal(data.message, 'google: provider request failed');
      assert.equal(data.clientSafeDetail, 'provider returned HTTP 500');
      const { upstream, ...published } = data;
      assert.equal(JSON.stringify(published).includes(prose), false);
      // The operator-facing carrier keeps it.
      assert.equal(upstream?.status, 500);
      assert.equal(upstream?.message, `upstream said ${prose}`);
    }
  });

  test('bounds and cancels an oversized streaming non-2xx body', async () => {
    const bytes = new TextEncoder().encode('x'.repeat(128 * 1024));
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); },
      cancel() { cancelled = true; },
    });
    const { fetch: f } = recordingFetch(() => new Response(body, { status: 500 }));
    const provider = google({ apiKey: 'k', fetch: f });
    let caught: unknown;
    try {
      await provider.chat(basicReq, ctx());
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RouterError);
    if (caught instanceof RouterError && caught.data.kind === 'Provider') {
      assert.equal(caught.data.statusCode, 500);
      assert.equal(caught.data.message, 'google: provider request failed');
      // The carried body is bounded, and says so.
      assert.equal(caught.data.upstream?.body.length, UPSTREAM_ERROR_BODY_MAX_CHARS);
      assert.equal(caught.data.upstream?.truncated, true);
    }
    assert.equal(cancelled, true);
  });

  test('does not await a stalled error body or its cancel hook', async () => {
    let cancelled = false;
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('partial diagnostic')); },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => undefined);
      },
    });
    const { fetch: f } = recordingFetch(() => new Response(body, { status: 500 }));
    const provider = google({ apiKey: 'k', fetch: f });
    try {
      await Promise.race([
        assert.rejects(provider.chat(basicReq, ctx()), RouterError),
        new Promise<never>((_resolve, reject) => {
          guardTimer = setTimeout(() => reject(new Error('google error inspection hung')), 1_000);
        }),
      ]);
    } finally {
      if (guardTimer !== undefined) clearTimeout(guardTimer);
    }
    assert.equal(cancelled, true);
  });
});

describe('google client: countTokens', () => {
  const fidelity = (provider: ReturnType<typeof google>) => ({ policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] });

  test('counts the whole generateContent request through :countTokens', async () => {
    const { fetch: f, calls } = recordingFetch(() => new Response(JSON.stringify({ totalTokens: 12 }), { status: 200 }));
    const provider = createCompiledGoogleClient('google.generate-content.request.v2', { authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => 'k'), fetch: f }, () => {});
    const count = await provider.countInputTokens!(
      { model: 'gemini-3.5-flash', instructions: 'Be brief.', input: 'Hi' },
      { signal: new AbortController().signal, fidelity: fidelity(provider) },
    );
    assert.equal(count, 12);
    assert.equal(calls[0]?.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:countTokens');
    assert.equal(calls[0]?.headers['x-goog-api-key'], 'k');
    const body = JSON.parse(calls[0]?.bodyText ?? '{}') as { generateContentRequest?: Record<string, unknown> };
    assert.equal(body.generateContentRequest?.['model'], 'models/gemini-3.5-flash');
    assert.deepEqual(body.generateContentRequest?.['contents'], [{ role: 'user', parts: [{ text: 'Hi' }] }]);
    assert.deepEqual(body.generateContentRequest?.['systemInstruction'], { parts: [{ text: 'Be brief.' }] });
  });

  test('a response without totalTokens is an invalid provider response', async () => {
    const { fetch: f } = recordingFetch(() => new Response('{}', { status: 200 }));
    const provider = createCompiledGoogleClient('google.generate-content.request.v2', { authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => 'k'), fetch: f }, () => {});
    await assert.rejects(
      provider.countInputTokens!({ model: 'gemini-3.5-flash', input: 'Hi' }, { signal: new AbortController().signal, fidelity: fidelity(provider) }),
      (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.invalidResponse === true,
    );
  });
});
