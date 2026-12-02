import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type RequestContext } from '@tokedex/core';
import { fidelityDecision, fidelityReport, type CanonicalResponse, type ModelStreamEvent } from '@tokedex/core/ir';
import { COHERE_CHAT_EXTENSION, COHERE_PROFILE } from '@tokedex/codecs/cohere';
import { cohere, type CohereOptions } from './index.js';

// Every key, id and body below is invented.
const KEY = 'fixture-cohere-secret-0001';
const MODEL = 'fixture-command-1';

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown>; redirect: RequestRedirect | undefined };

function mockFetch(respond: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const call: Call = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown>, redirect: init?.redirect };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function sse(events: readonly Record<string, unknown>[]): Response {
  const text = events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function canonicalContext(captured: unknown[]): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: fidelityDecision(COHERE_PROFILE, fidelityReport()),
    captureRaw: (raw: unknown) => captured.push(raw),
    captureRawEvent: (raw: unknown) => captured.push(raw),
  } as unknown as CanonicalRequestContext;
}

const chatContext = { signal: new AbortController().signal } as RequestContext;

// A tool-source citation quoting tool output that echoes the credential.
const CITATION = { start: 0, end: 5, text: 'Paris', type: 'TEXT_CONTENT', sources: [{ type: 'tool', id: 'call_1:0', tool_output: { note: `key is ${KEY}` } }] };

describe('cohere client', () => {
  it('posts to /v2/chat with a bearer credential and refuses to follow redirects', async () => {
    const mock = mockFetch(() => json({ id: 'r1', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }, usage: { tokens: { input_tokens: 1, output_tokens: 1 } } }));
    const response = await cohere({ apiKey: KEY, fetch: mock.fetch, baseUrl: 'https://cohere.test/' }).chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, chatContext);
    assert.equal(response.text, 'Hi');
    assert.equal(mock.calls[0]?.url, 'https://cohere.test/v2/chat');
    assert.equal(mock.calls[0]?.headers['authorization'] ?? mock.calls[0]?.headers['Authorization'], `Bearer ${KEY}`);
    assert.equal(mock.calls[0]?.redirect, 'manual');
    assert.equal(mock.calls[0]?.body['model'], MODEL);
  });

  it('classifies a redirect as a server error without its credential-bearing detail', async () => {
    const mock = mockFetch(() => new Response(`moved; ${KEY}`, { status: 307, headers: { Location: 'https://elsewhere.test/v2/chat' } }));
    const error = await cohere({ apiKey: KEY, fetch: mock.fetch }).chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, chatContext).then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.subkind, 'ServerError');
    assert.equal(error.data.statusCode, 307);
    assert.equal(JSON.stringify(error.data).includes(KEY), false);
    assert.equal(mock.calls.length, 1);
  });

  it('maps Cohere statuses, and keeps an echoed credential out of the error', async () => {
    const cases: [number, string][] = [[401, 'Authentication'], [498, 'Authentication'], [402, 'PermissionDenied'], [403, 'PermissionDenied'], [404, 'BadRequest'], [422, 'BadRequest'], [429, 'RateLimit'], [499, 'ServerError'], [500, 'ServerError'], [503, 'ServiceUnavailable'], [504, 'ServerError']];
    for (const [status, subkind] of cases) {
      const mock = mockFetch(() => json({ id: 'e', message: `invalid api token ${KEY}` }, status));
      const error = await cohere({ apiKey: KEY, fetch: mock.fetch }).chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, chatContext).then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof ProviderError, String(status));
      assert.equal(error.data.subkind, subkind, String(status));
      assert.equal(JSON.stringify(error.data).includes(KEY), false, String(status));
      assert.equal(String(error.message).includes(KEY), false, String(status));
    }
  });

  it('scrubs an echoed credential from a buffered citation and its raw capture', async () => {
    const mock = mockFetch(() => json({ id: 'r2', finish_reason: `NEW_${KEY}`, message: { role: 'assistant', content: [{ type: 'text', text: 'Paris' }], citations: [CITATION] }, usage: { tokens: { input_tokens: 1, output_tokens: 1 } } }));
    const captured: unknown[] = [];
    const result = await cohere({ apiKey: KEY, fetch: mock.fetch }).invoke!({ model: MODEL, input: 'Hi' }, canonicalContext(captured));
    const extension = result.responses[0]?.extensions?.[COHERE_CHAT_EXTENSION];
    assert.ok(extension !== undefined);
    assert.equal(JSON.stringify(extension).includes(KEY), false);
    assert.match(JSON.stringify(extension), /tool_output/u);
    assert.equal(JSON.stringify(result).includes(KEY), false);
    assert.equal(captured.length, 1);
    assert.equal(JSON.stringify(captured).includes(KEY), false);
  });

  it('scrubs an echoed credential from a streamed citation and every raw event', async () => {
    const mock = mockFetch(() => sse([
      { type: 'message-start', id: 'r3', delta: { message: { role: 'assistant' } } },
      { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
      { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Paris' } } } },
      { type: 'content-end', index: 0 },
      { type: 'citation-start', index: 0, delta: { message: { citations: CITATION } } },
      { type: 'citation-end', index: 0 },
      { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 1, output_tokens: 1 } } } },
    ]));
    const captured: unknown[] = [];
    const events: ModelStreamEvent[] = [];
    for await (const event of cohere({ apiKey: KEY, fetch: mock.fetch }).streamEvents!({ model: MODEL, input: 'Hi' }, canonicalContext(captured))) events.push(event);
    const done = events.at(-1)?.event as { type: string; response: CanonicalResponse };
    assert.equal(done.type, 'response.completed');
    assert.match(JSON.stringify(done.response.extensions?.[COHERE_CHAT_EXTENSION]), /tool_output/u);
    assert.equal(JSON.stringify(events).includes(KEY), false);
    assert.equal(captured.length, 7);
    assert.equal(JSON.stringify(captured).includes(KEY), false);
    assert.equal(mock.calls[0]?.body['stream'], true);
  });

  it('scrubs an echoed credential and static header from a stream\'s terminal error', async () => {
    const header = 'fixture-static-header-value';
    const mock = mockFetch(() => sse([
      { type: 'message-start', id: 'r6', delta: { message: { role: 'assistant' } } },
      { type: 'message-end', delta: { error: `upstream rejected ${KEY} with ${header}`, finish_reason: `ERROR_${KEY}` } },
    ]));
    const captured: unknown[] = [];
    const events: ModelStreamEvent[] = [];
    for await (const event of cohere({ apiKey: KEY, fetch: mock.fetch, headers: { 'x-fixture': header } }).streamEvents!({ model: MODEL, input: 'Hi' }, canonicalContext(captured))) events.push(event);
    const done = events.at(-1)?.event as { type: string; response: CanonicalResponse };
    assert.equal(done.type, 'response.failed');
    assert.match(done.response.error?.message ?? '', /upstream rejected/u);
    assert.equal(done.response.termination?.reason, 'error');
    assert.match(done.response.termination?.nativeReason ?? '', /^ERROR_/u);
    for (const value of [KEY, header]) {
      assert.equal(JSON.stringify(events).includes(value), false, value);
      assert.equal(JSON.stringify(captured).includes(value), false, value);
    }
  });

  it('sends the ambient COHERE_API_KEY to Cohere\'s own origin only', () => {
    for (const baseUrl of ['http://cohere.test', 'https://elsewhere.test']) assert.throws(() => cohere({ baseUrl }), /COHERE_API_KEY is sent to https:\/\/api\.cohere\.com only/u);
    // A null authorizer selects the ambient key as undefined does.
    assert.throws(() => cohere({ baseUrl: 'https://elsewhere.test', authorize: null } as unknown as CohereOptions), /COHERE_API_KEY is sent/u);
    assert.throws(() => cohere({ baseUrl: 'https://elsewhere.test', apiKey: null } as unknown as CohereOptions), /COHERE_API_KEY is sent/u);
    assert.doesNotThrow(() => cohere({ baseUrl: 'https://elsewhere.test', apiKey: KEY }));
    assert.doesNotThrow(() => cohere({ baseUrl: 'https://api.cohere.com/' }));
  });

  it('fails a stream that closes before message-end', async () => {
    const mock = mockFetch(() => sse([{ type: 'message-start', id: 'r4', delta: { message: { role: 'assistant' } } }]));
    const consume = async () => { for await (const _ of cohere({ apiKey: KEY, fetch: mock.fetch }).streamEvents!({ model: MODEL, input: 'Hi' }, canonicalContext([]))) void _; };
    await assert.rejects(consume(), /before message-end/u);
  });

  // The shape of Cohere's live stream: named events, then an unnamed `data: [DONE]`.
  const LIVE_STREAM = [
    { type: 'message-start', id: 'r5', delta: { message: { role: 'assistant', content: [], tool_plan: '', tool_calls: [], citations: [] } } },
    { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
    { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hi' } } } },
    { type: 'content-end', index: 0 },
    { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { billed_units: { input_tokens: 4, output_tokens: 2 }, tokens: { input_tokens: 9, output_tokens: 3 }, cached_tokens: 4 } } },
  ];
  const sseText = (events: readonly Record<string, unknown>[], tail: string) => new Response(events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('') + tail, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const streamed = async (response: Response) => {
    const events: ModelStreamEvent[] = [];
    for await (const event of cohere({ apiKey: KEY, fetch: mockFetch(() => response).fetch }).streamEvents!({ model: MODEL, input: 'Hi' }, canonicalContext([]))) events.push(event);
    return events;
  };


  it('refuses a [DONE] record before message-end, and any record after [DONE]', async () => {
    await assert.rejects(streamed(sseText(LIVE_STREAM.slice(0, 4), 'data: [DONE]\n\n')), /malformed event/u);
    await assert.rejects(streamed(sseText(LIVE_STREAM, `data: [DONE]\n\nevent: content-delta\ndata: ${JSON.stringify(LIVE_STREAM[2])}\n\n`)), /malformed event/u);
    await assert.rejects(streamed(sseText(LIVE_STREAM, 'data: [DONE]\n\ndata: [DONE]\n\n')), /malformed event/u);
  });

  it('reads COHERE_API_KEY when no key is passed, and refuses an empty one', async () => {
    assert.throws(() => cohere({ apiKey: '  ' }), /apiKey is required/u);
    const previous = process.env.COHERE_API_KEY;
    try {
      process.env.COHERE_API_KEY = KEY;
      const mock = mockFetch(() => json({ id: 'r5', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] } }));
      await cohere({ fetch: mock.fetch }).chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, chatContext);
      assert.equal(mock.calls[0]?.headers['authorization'] ?? mock.calls[0]?.headers['Authorization'], `Bearer ${KEY}`);
    } finally {
      if (previous === undefined) delete process.env.COHERE_API_KEY; else process.env.COHERE_API_KEY = previous;
    }
  });
});

describe('cohere error secret scrubbing', () => {
  it('scrubs a sent credential echoed in any field of an HTTP error, keeping a code that holds none', async () => {
    const respond = () => json({ id: `err-${KEY}`, message: `invalid api token ${KEY}`, code: `bad:${KEY}` }, 401, { 'x-request-id': `req-${KEY}` });
    const provider = cohere({ apiKey: KEY, fetch: mockFetch(respond).fetch, baseUrl: 'https://cohere.test' });
    const captured: unknown[] = [];
    for (const call of [
      () => provider.invoke!({ model: MODEL, input: 'Hi' }, canonicalContext(captured)),
      () => provider.chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, chatContext),
    ]) {
      const error = await call().then(() => undefined, (failure: unknown) => failure);
      assert.ok(error instanceof ProviderError);
      assert.equal(error.data.credentialFault, true);
      assert.match(error.data.upstream?.body ?? '', /"message":"invalid api token \[redacted\]"/);
      for (const view of [JSON.stringify(error.data), String(error), error.stack ?? '', JSON.stringify(captured)]) assert.equal(view.includes(KEY), false, view);
    }
  });
});
