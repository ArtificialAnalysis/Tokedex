import assert from 'node:assert/strict';
import { describe, test } from 'vitest';

import { ProviderError } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type ModelStreamEvent } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry, type NativeTransport } from '@tokedex/core/provider-utils';
import type { AnthropicMessagesWire } from '@tokedex/codecs/anthropic';
import { MAX_CHUNK_JSON_DEPTH } from './aws-event-stream-sse.js';
import { createCompiledAnthropicClient } from './client.js';
import { BEDROCK_FIXTURE_MODEL as MODEL, bedrockMessage, bedrockStreamEvents } from './client.bedrock-wire.fixtures.js';

// The compiled Messages client on Bedrock InvokeModel: the reviewed envelope
// of `BEDROCK_MESSAGES_HOST`, a SigV4 signer, and event-stream bodies encoded
// here from invented events. No value is real and nothing leaves the process.

const TRANSPORT: NativeTransport = {
  basePath: '',
  requestPath: '/model/{model}/invoke',
  streamPath: '/model/{model}/invoke-with-response-stream',
  messagesEnvelope: { model: 'path', anthropicVersion: 'bedrock-2023-05-31', stream: 'path', betas: 'body', streamFraming: 'aws-event-stream' },
};
const ORIGIN = 'https://bedrock-runtime.eu-west-3.amazonaws.com';
// An inference-profile ARN: its `:` and `/` are one encoded path segment.
const ARN = 'arn:aws:bedrock:eu-west-3:000000000000:inference-profile/eu.fixture-model-v1:0';
const SECRET = 'fixture-secret-access-value';
const ENV: Readonly<Record<string, string>> = { AWS_BEDROCK_SECRET_ACCESS_KEY: SECRET, AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE' };
const WIRE: AnthropicMessagesWire = { midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'refused' };

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// One event-stream frame with string headers, as the Smithy spec lays it out.
function frame(headers: Readonly<Record<string, string>>, payload: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const parts: number[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = encoder.encode(name), v = encoder.encode(value);
    parts.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const total = 12 + parts.length + payload.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, parts.length);
  view.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(parts, 12);
  out.set(payload, 12 + parts.length);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

// `depth` nested arrays.
const nested = (depth: number): unknown => (depth === 0 ? 0 : [nested(depth - 1)]);
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const chunk = (event: unknown) => frame({ ':event-type': 'chunk', ':content-type': 'application/json', ':message-type': 'event' },
  json({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') }));
const exception = (type: string, message: string) => frame({ ':exception-type': type, ':content-type': 'application/json', ':message-type': 'exception' }, json({ message }));

// Splits the bytes at awkward offsets, so frames straddle reads.
function eventStream(frames: readonly Uint8Array[], cut = 7): Response {
  const bytes = new Uint8Array(frames.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of frames) { bytes.set(part, offset); offset += part.length; }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += cut) controller.enqueue(bytes.slice(at, at + cut));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
}

interface Sent { readonly url: string; readonly headers: Headers; readonly text: string; readonly body: Record<string, unknown> }

function client(reply: (sent: Sent) => Response, options: { readonly anthropicBeta?: readonly string[]; readonly refusedBetas?: readonly string[]; readonly env?: Readonly<Record<string, string>> } = {}) {
  const sent: Sent[] = [];
  const env = options.env ?? ENV;
  const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const authorize = registry.authorizer(
    { type: 'aws-sigv4', service: 'bedrock', accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN', bearerTokenReference: 'AWS_BEDROCK_API_KEY' },
    { tenantId: 'fixture', providerTenantId: 'fixture-bedrock', reference: 'AWS_BEDROCK_SECRET_ACCESS_KEY' },
    { candidateId: 'fixture', read: () => env['AWS_BEDROCK_SECRET_ACCESS_KEY']!, readCompanion: (name) => env[name] },
  );
  const messages = createCompiledAnthropicClient({
    baseUrl: ORIGIN,
    providerId: 'fixture-bedrock',
    messagesWire: WIRE,
    nativeTransport: options.refusedBetas === undefined ? TRANSPORT : { ...TRANSPORT, messagesEnvelope: { ...TRANSPORT.messagesEnvelope!, refusedBetas: options.refusedBetas } },
    modelPathSegments: [ARN],
    ...(options.anthropicBeta === undefined ? {} : { anthropicBeta: options.anthropicBeta }),
    authorize,
    fetch: async (input, init) => {
      const text = String(init?.body);
      const record = { url: String(input), headers: new Headers(init?.headers), text, body: JSON.parse(text) as Record<string, unknown> };
      sent.push(record);
      return reply(record);
    },
  }, () => {});
  return { messages, sent };
}

function context() {
  return { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: 'anthropic:messages', fidelity: 'native' as const, degradations: [] } };
}

async function collect(stream: AsyncIterable<ModelStreamEvent>) {
  let text = '';
  let completed = 0;
  let error: unknown;
  const errors: string[] = [];
  try {
    for await (const { event } of stream) {
      if (event.type === 'response.output_text.delta') text += event.delta;
      if (event.type === 'response.completed') completed += 1;
      if (event.type === 'error') errors.push(event.error.code);
    }
  } catch (caught) {
    error = caught;
  }
  return { text, completed, error, errors };
}

const REQUEST: CanonicalResponseRequest = { model: MODEL, input: 'Weather in Tromsø?', maxOutputTokens: 256 };
const encodedArn = encodeURIComponent(ARN);

// A frame whose `:event-type` is an int32, not a string.
function intEventType(payload: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const header = (name: string, kind: number, value: number[]) => { const n = encoder.encode(name); return [n.length, ...n, kind, ...value]; };
  const message = encoder.encode('event');
  const parts = [...header(':message-type', 7, [0, message.length, ...message]), ...header(':event-type', 4, [0, 0, 0, 1])];
  const total = 12 + parts.length + payload.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, parts.length);
  view.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(parts, 12);
  out.set(payload, 12 + parts.length);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

describe('Bedrock InvokeModel Messages transport', () => {
  test('a buffered request goes to /invoke with the model only in the path, the version in the body, and a bedrock SigV4 signature', async () => {
    const { messages, sent } = client(() => Response.json(bedrockMessage()), { anthropicBeta: ['fixture-beta-2099-01-01'] });
    const result = await messages.invoke!(REQUEST, context());
    assert.equal(result.responses[0]?.status, 'completed');
    const [call] = sent;
    assert.equal(call?.url, `${ORIGIN}/model/${encodedArn}/invoke`);
    assert.ok(call?.url.includes('%3A') && call.url.includes('%2F'), 'the ARN is a single encoded segment');
    assert.equal(call?.body['anthropic_version'], 'bedrock-2023-05-31');
    assert.deepEqual(call?.body['anthropic_beta'], ['fixture-beta-2099-01-01']);
    for (const absent of ['model', 'stream']) assert.equal(Object.hasOwn(call!.body, absent), false, absent);
    for (const header of ['anthropic-version', 'anthropic-beta', 'x-api-key']) assert.equal(call?.headers.get(header), null, header);
    assert.match(call?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]*host;x-amz-date, Signature=[0-9a-f]{64}$/u);
    assert.ok(!JSON.stringify(sent).includes(SECRET), 'the secret key is never sent');
    assert.notEqual(call?.headers.get('accept'), 'application/vnd.amazon.eventstream');
  });

  test('a Bedrock API key is sent as a bearer token, buffered and streamed, when the key pair is not set; with neither nothing is sent', async () => {
    const env = { AWS_BEDROCK_API_KEY: 'fixture-bedrock-api-key' };
    const buffered = client(() => Response.json(bedrockMessage()), { env });
    await buffered.messages.invoke!(REQUEST, context());
    const streamed = client(() => eventStream(bedrockStreamEvents().map(chunk)), { env });
    const { completed } = await collect(streamed.messages.streamEvents!({ ...REQUEST, stream: true }, context()));
    assert.equal(completed, 1);
    for (const [call, path] of [[buffered.sent[0], 'invoke'], [streamed.sent[0], 'invoke-with-response-stream']] as const) {
      assert.equal(call?.url, `${ORIGIN}/model/${encodedArn}/${path}`);
      assert.equal(call?.headers.get('authorization'), 'Bearer fixture-bedrock-api-key');
      assert.deepEqual([...call!.headers.keys()].filter((name) => name.startsWith('x-amz-')), []);
    }
    // Both set: the key pair signs.
    const both = client(() => Response.json(bedrockMessage()), { env: { ...ENV, ...env } });
    await both.messages.invoke!(REQUEST, context());
    assert.match(both.sent[0]?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /u);
    const neither = client(() => Response.json(bedrockMessage()), { env: {} });
    await assert.rejects(neither.messages.invoke!(REQUEST, context()));
    assert.equal(neither.sent.length, 0);
  });

  test('a beta the host refuses is reported unsupported for this deployment and never sent; the others still are', async () => {
    const refused = 'fixture-refused-beta-2099-01-01';
    const { messages, sent } = client(() => Response.json(bedrockMessage()), { refusedBetas: [refused] });
    const carrying = (betas: readonly string[]) => ({ ...REQUEST, providerOptions: { anthropic: { betas: [...betas] } } }) as CanonicalResponseRequest;
    const issues = messages.analyzeRequest!(carrying([refused, 'fixture-beta-2099-01-01']), 'strict').issues;
    assert.deepEqual(issues.filter((issue) => issue.path === '$.headers.anthropic-beta').map((issue) => [issue.fidelity, issue.feature]),
      [['unsupported', `anthropic-beta ${refused} on fixture-bedrock`]]);
    await assert.rejects(messages.invoke!(carrying([refused, 'fixture-beta-2099-01-01']), context()), (error: unknown) => error instanceof FidelityError && error.phase === 'request');
    assert.equal(sent.length, 0, 'nothing was sent');
    assert.equal(messages.analyzeRequest!(carrying(['fixture-beta-2099-01-01']), 'strict').issues.some((issue) => issue.path === '$.headers.anthropic-beta'), false);
    await messages.invoke!(carrying(['fixture-beta-2099-01-01']), context());
    assert.deepEqual(sent[0]?.body['anthropic_beta'], ['fixture-beta-2099-01-01']);
  });

  test('an unknown event with its required headers is skipped, so a later AWS event does not break the stream', async () => {
    const unknown = frame({ ':event-type': 'fixtureFutureEvent', ':content-type': 'application/json', ':message-type': 'event' }, json({}));
    const events = bedrockStreamEvents().map(chunk);
    const { messages } = client(() => eventStream([events[0]!, unknown, ...events.slice(1)]));
    const { text, completed, error } = await collect(messages.streamEvents!({ ...REQUEST, stream: true }, context()));
    assert.equal(error, undefined);
    assert.equal(completed, 1);
    assert.equal(text, 'Checking the forecast.');
  });


  test('stream exceptions end the canonical stream with the matching Anthropic error, and an unlisted one as api_error', async () => {
    const start = chunk(bedrockStreamEvents()[0]);
    for (const [type, code] of [
      ['throttlingException', 'rate_limit_error'], ['serviceUnavailableException', 'overloaded_error'],
      ['validationException', 'invalid_request_error'], ['modelStreamErrorException', 'api_error'], ['fixtureUnlistedException', 'api_error'],
    ] as const) {
      const { messages } = client(() => eventStream([start, exception(type, 'fixture exception text')]));
      const { error, errors } = await collect(messages.streamEvents!({ ...REQUEST, stream: true }, context()));
      assert.equal(error, undefined, type);
      assert.deepEqual(errors, [code], type);
    }
  });

  test('on the Chat lane a stream exception is a classified provider error', async () => {
    const { messages } = client(() => eventStream([chunk(bedrockStreamEvents()[0]), exception('throttlingException', 'fixture exception text')]));
    let error: unknown;
    try {
      for await (const _delta of messages.stream({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }], maxOutputTokens: 64 }, { signal: new AbortController().signal })) { /* drain */ }
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof ProviderError, String(error));
    assert.equal(error.data.subkind, 'RateLimit');
  });


  test('a corrupt frame, a malformed chunk and a truncated stream are refused as an invalid response', async () => {
    const events = bedrockStreamEvents().map(chunk);
    const corrupt = events.map((part, index) => {
      if (index !== 1) return part;
      const copy = part.slice();
      copy[copy.length - 1] = copy[copy.length - 1]! ^ 1;
      return copy;
    });
    const notBase64 = frame({ ':event-type': 'chunk', ':message-type': 'event' }, json({ bytes: '***' }));
    // 0xC3 0x28 is not UTF-8: refused as a malformed chunk, not a read failure.
    const notUtf8 = frame({ ':event-type': 'chunk', ':message-type': 'event' }, json({ bytes: 'wyg=' }));
    // A valid ping, `eyJ0eXBlIjoicGluZyJ9IA==`, with nonzero padding bits: atob decodes the same bytes, the decoder must refuse it.
    const looseBase64 = frame({ ':event-type': 'chunk', ':message-type': 'event' }, json({ bytes: 'eyJ0eXBlIjoicGluZyJ9IB==' }));
    const errorPayload = json({ type: 'error', error: { type: 'api_error', message: 'smuggled' } });
    // A frame its message type requires a header for, without it or with another type, is refused, never skipped.
    const missing = [
      frame({ ':message-type': 'event' }, json({ bytes: Buffer.from(JSON.stringify({ type: 'ping' })).toString('base64') })),
      frame({ ':message-type': 'exception' }, errorPayload),
      frame({ ':message-type': 'error', ':error-message': 'fixture' }, new Uint8Array()),
      frame({ ':message-type': 'error', ':error-code': 'fixture' }, new Uint8Array()),
      frame({}, errorPayload),
    ];
    const all = events.reduce((sum, part) => sum + part.length, 0);
    const joined = new Uint8Array(all);
    let offset = 0;
    for (const part of events) { joined.set(part, offset); offset += part.length; }
    const cases: [string, readonly Uint8Array[]][] = [
      ['corrupt', corrupt], ['not-base64', [events[0]!, notBase64]], ['not-utf8', [events[0]!, notUtf8]],
      ['loose-base64', [events[0]!, looseBase64]], ['truncated', [joined.slice(0, all - 3)]],
      ['too-deep', [events[0]!, chunk({ type: 'ping', n: nested(MAX_CHUNK_JSON_DEPTH) })]],
      ['int-event-type', [events[0]!, intEventType(json({ bytes: 'eyJ0eXBlIjoicGluZyJ9' })), ...events.slice(1)]],
      ...missing.map((part, index): [string, readonly Uint8Array[]] => [`missing-header-${index}`, [events[0]!, part, ...events.slice(1)]]),
    ];
    for (const [name, frames] of cases) {
      const { messages } = client(() => eventStream(frames));
      const { error } = await collect(messages.streamEvents!({ ...REQUEST, stream: true }, context()));
      assert.ok(error instanceof ProviderError, name);
      assert.equal(error.data.subkind, 'ServerError', name);
      assert.equal(error.data.invalidResponse, true, name);
    }
  });
});
