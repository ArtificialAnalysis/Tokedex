import type { RequestContext } from '@tokedex/core';
import assert from 'node:assert/strict';

import type { ChatRequest, ProviderClient, RouterErrorData } from '@tokedex/core';
import { RouterError } from '@tokedex/core';

import type { RecordedHttpResponse, StreamFraming } from '../fixtures.js';

// Shared scaffolding consumed by every capability-split contract suite.
// Lives under `internal/` because it's a runner-side detail — provider
// authors don't import it directly; they import the `run<X>Contract`
// functions from `@tokedex/_test-suite`.

// Provider factory: receives a mock fetch + returns a ProviderClient
// wired to it. Each invariant test instantiates the provider fresh so
// fetches don't leak between tests.
export type ProviderFactory = (fetchImpl: typeof globalThis.fetch) => ProviderClient;

export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string | undefined;
}

export interface MockFetchHarness {
  readonly fetch: typeof fetch;
  readonly calls: ReadonlyArray<RecordedCall>;
}

export function makeRecordingFetch(handler: (call: RecordedCall) => Response | Promise<Response>): MockFetchHarness {
  const calls: RecordedCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = readHeaders(init?.headers);
    const bodyText = readBodyText(init?.body);
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers,
      bodyText,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f, calls };
}

function readHeaders(raw: HeadersInit | undefined): Readonly<Record<string, string>> {
  if (raw === undefined) return {};
  if (raw instanceof Headers) {
    const out: Record<string, string> = {};
    raw.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of raw) {
      if (k !== undefined && v !== undefined) out[k] = v;
    }
    return out;
  }
  return { ...raw };
}

function readBodyText(body: BodyInit | null | undefined): string | undefined {
  if (typeof body === 'string') return body;
  return undefined;
}

export function serveRecorded(recorded: RecordedHttpResponse): Response {
  const body = typeof recorded.body === 'string' ? recorded.body : JSON.stringify(recorded.body);
  return new Response(body, {
    status: recorded.status,
    headers: {
      'Content-Type': 'application/json',
      ...(recorded.headers ?? {}),
    },
  });
}

/**
 * A streaming body as the provider's wire sends it: the SSE text itself, or
 * each record framed by the fixture's `StreamFraming`.
 */
export function streamResponse(body: string, framing: StreamFraming | undefined): Response {
  if (framing === undefined) return sseResponse(body);
  const frames = streamRecords(body).filter((record) => record.trim() !== '').map((record) => framing.encode(record.replace(/\n\n$/u, '')));
  return new Response(new Blob(frames as BlobPart[]), { status: 200, headers: { 'Content-Type': framing.contentType } });
}

/**
 * Split an SSE body into individual records on the blank-line terminator,
 * re-appending the `\n\n` so each emitted chunk is a complete, parseable SSE
 * record.
 */
export function streamRecords(body: string): string[] {
  const parts = body.split('\n\n');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const isLast = i === parts.length - 1;
    const chunk = isLast ? (parts[i] ?? '') : `${parts[i] ?? ''}\n\n`;
    if (chunk.length > 0) out.push(chunk);
  }
  return out;
}

export function sseResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

// Takes NO fetch. Providers bind their fetch at FACTORY construction and
// RequestContext has no per-request override (see the DELIBERATELY ABSENT
// note on RequestContext in @tokedex/core, and the
// tokedex/no-request-context-fetch lint rule that enforces it).
//
// The parameter used to exist and was retained, unused, when the field was
// removed — which kept 22 call sites passing a dead argument that still
// compiled and still read as deliberate. A vestigial parameter is the same trap
// as a vestigial field, one level up: it makes stale callers invisible instead
// of forcing them to change. Return type is the real RequestContext rather than
// a hand-mirrored shape, so it cannot drift from the contract again.
export function makeCtx(): RequestContext {
  return { signal: new AbortController().signal };
}

export function deepFreezeRequest(req: ChatRequest): ChatRequest {
  // We freeze the top-level + the messages array + each message — enough
  // to catch the common mutation patterns. Translators that try to push
  // into messages will throw; translators that spread-copy will pass.
  const frozenMessages = req.messages.map((m) => Object.freeze({ ...m }));
  const cloned: ChatRequest = { ...req, messages: Object.freeze(frozenMessages) };
  return Object.freeze(cloned);
}

export function getRouterErrorData(err: unknown): RouterErrorData {
  assert.ok(err instanceof RouterError, 'expected a RouterError');
  return err.data;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Subset match, mirroring the Rust suite's `assert_json_subset`: every key in
// `expected` must be present + equal on `actual`; arrays compare element-wise
// (same length); primitives by strict equality. Extra keys on `actual` are
// ignored so a translator may add fields the fixture does not pin.
export function assertJsonSubset(actual: unknown, expected: unknown, path: string): void {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array`);
    assert.equal(actual.length, expected.length, `${path}: array length diverged`);
    expected.forEach((item, i) => assertJsonSubset(actual[i], item, `${path}[${i}]`));
    return;
  }
  if (isObject(expected)) {
    assert.ok(isObject(actual), `${path}: expected an object`);
    for (const key of Object.keys(expected)) {
      assertJsonSubset(actual[key], expected[key], `${path}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, `${path}: value diverged from fixture`);
}
