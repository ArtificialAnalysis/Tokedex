import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatDelta, type ChatRequest, type RequestContext } from '@tokedex/core';
import { anthropic } from './index.js';

// Mid-stream provider prose is untrusted. Error events and malformed SSE frames
// must publish fixed authored diagnostics rather than filtering raw bytes.

const KEY = 'sk-ant-SENTINEL-PROVIDER-7b1e4d05';
// GUARD SHAPE 1 — a non-secret-shaped marker planted at a DROP site, asserted to
// VANISH. (The "GUARD SHAPE n" label names one of four deliberately non-uniform guard
// shapes and adds no assertion.)
//
// A non-credential token in the SAME upstream prose. At these MID-STREAM sites it
// must ALSO VANISH: the ruling is DROP the untrusted detail rather than redact it,
// because `detail` is upstream-controlled bytes and redaction removes only values
// we hold. Its survival is asserted at the HTTP-ERROR sites instead — in TS that
// is GUARD SHAPE 2 in `providers/local-llm/src/delegation-negative.test.ts`
// (`assertScrubbed`), with the Python `test_credential_scrub` HTTP cases as the
// port. (This pointer used to name ONLY Python, which read as though canon had no
// counterpart of its own; it does.) There the prose is ours to keep and
// exact-value removal IS the mechanism. Keeping both assertions, one per site
// type, is what stops the two layers being "harmonized" into one.
//
// NAMING HAZARD, deliberate to record rather than silently live with: this
// constant and the shape-2 one share the NAME `BYSTANDER` while holding different
// values and asserting OPPOSITE outcomes. Python names its drop-site plant
// `marker` instead, which is the clearer convention.
const BYSTANDER = 'req_01HZY9ABCDEF';

const request: ChatRequest = {
  model: 'claude-haiku-4-5',
  messages: [{ role: 'user', content: 'Hi' }],
};
const context = { signal: new AbortController().signal };

// A COMMITTED stream: real events first, so the failure is post-first-byte and
// takes the in-stream path rather than the HTTP-error path.
const COMMITTED =
  'event: message_start\n' +
  'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant",' +
  '"model":"claude-haiku-4-5","content":[],"stop_reason":null,"stop_sequence":null,' +
  '"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
  'event: content_block_start\n' +
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\n' +
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n';

function streamingProvider(tail: string) {
  return anthropic({ maxOutputTokens: 4096,
    apiKey: KEY,
    fetch: async () =>
      new Response(COMMITTED + tail, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  });
}

async function drain(provider: ReturnType<typeof anthropic>): Promise<{ deltas: ChatDelta[]; err: unknown }> {
  const deltas: ChatDelta[] = [];
  try {
    const stream = (provider as { stream: (r: ChatRequest, c: RequestContext) => AsyncIterable<ChatDelta> }).stream;
    for await (const d of stream(request, context)) deltas.push(d);
    return { deltas, err: undefined };
  } catch (err) {
    return { deltas, err };
  }
}

describe('layer 2: mid-stream errors drop provider-controlled detail', () => {
  it('a mid-stream `event: error` quoting the key does not carry it on the error object', async () => {
    // The mid-stream vector: the upstream commits a 200, streams a delta, then quotes
    // the credential it rejected in an error event.
    const tail =
      'event: error\n' +
      `data: {"type":"error","error":{"type":"authentication_error","message":"Incorrect API key provided: ${KEY}. Request ${BYSTANDER}."}}\n\n`;

    const { deltas, err } = await drain(streamingProvider(tail));

    assert.equal(deltas.length > 0, true, 'PRECONDITION: the stream must be committed before the error');
    assert.ok(err instanceof ProviderError, 'a typed ProviderError is raised');
    const message = err.data.message;
    assert.equal(message.includes(KEY), false, `the credential rode the error object: ${message}`);
    assert.equal(
      message.includes(BYSTANDER),
      false,
      'the whole upstream detail must be DROPPED here, not filtered — a surviving bystander token would mean we kept upstream bytes'
    );
    assert.equal(message, 'anthropic stream: upstream sent an error event', 'the static, authored message');
  });

  it('a malformed mid-stream SSE frame does not carry the key through the parse error', async () => {
    // V8 quotes the first ~10 bytes of the offending input into
    // SyntaxError.message, so raw upstream bytes ride out on this path.
    const tail = `event: content_block_delta\ndata: ${KEY} not json\n\n`;

    const { err } = await drain(streamingProvider(tail));

    assert.ok(err instanceof ProviderError);
    assert.equal(
      err.data.message.includes(KEY),
      false,
      `the credential rode the parse error: ${err.data.message}`
    );
  });

  it('classification is retained without provider prose', async () => {
    const tail =
      'event: error\n' +
      `data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded ${KEY}"}}\n\n`;

    const { err } = await drain(streamingProvider(tail));

    assert.ok(err instanceof ProviderError);
    assert.equal(err.data.kind, 'Provider');
    assert.equal(err.data.subkind, 'ServiceUnavailable', 'the allowlisted provider type preserves classification');
    assert.equal(err.data.providerType, 'overloaded_error');
    assert.equal(err.data.statusCode, undefined, 'HTTP succeeded, so no statusCode is attached');
  });
});
