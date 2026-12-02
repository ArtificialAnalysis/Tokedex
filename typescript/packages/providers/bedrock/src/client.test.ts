import assert from 'node:assert/strict';
import { describe, test } from 'vitest';

import { ConfigurationError, NetworkError, ProviderError } from '@tokedex/core';
import type { CanonicalResponseRequest, ModelStreamEvent } from '@tokedex/core/ir';
import { createRequestAuthorizerRegistry } from '@tokedex/core/provider-utils';
import { MAX_EVENT_JSON_DEPTH, createCompiledBedrockConverseClient, type CompiledBedrockConverseOptions } from './index.js';
import { frame } from './contract.fixtures.js';

// The compiled Converse client: a SigV4 signer from the authorizer registry and
// event-stream bodies encoded here from invented events. No value is real and
// nothing leaves the process.

const ORIGIN = 'https://bedrock-runtime.eu-west-3.amazonaws.com';
// An inference-profile ARN: its `:` and `/` are one encoded path segment.
const ARN = 'arn:aws:bedrock:eu-west-3:000000000000:inference-profile/eu.fixture-converse-v1:0';
const MODEL = 'fixture-converse-route';
const SECRET = 'fixture-secret-access-value';
const SESSION = 'fixture-session-token-value';
const ENV: Readonly<Record<string, string>> = { AWS_BEDROCK_SECRET_ACCESS_KEY: SECRET, AWS_BEDROCK_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_BEDROCK_SESSION_TOKEN: SESSION };

interface Sent { readonly url: string; readonly init: RequestInit; readonly headers: Headers; readonly body: Record<string, unknown> }

type Overrides = { readonly [K in keyof CompiledBedrockConverseOptions]?: CompiledBedrockConverseOptions[K] | undefined };

function client(reply: (sent: Sent) => Response, options: Overrides = {}, guard: (request: CanonicalResponseRequest) => void = () => {}) {
  const sent: Sent[] = [];
  const registry = createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const authorize = registry.authorizer(
    { type: 'aws-sigv4', service: 'bedrock', accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN' },
    { tenantId: 'fixture', providerTenantId: 'fixture-bedrock', reference: 'AWS_BEDROCK_SECRET_ACCESS_KEY' },
    { candidateId: 'fixture', read: () => ENV['AWS_BEDROCK_SECRET_ACCESS_KEY']!, readCompanion: (name) => ENV[name] },
  );
  const converse = createCompiledBedrockConverseClient({
    baseUrl: ORIGIN,
    providerId: 'fixture-bedrock',
    modelPathSegments: [ARN],
    authorize,
    fetch: async (input, init) => {
      const record = { url: String(input), init: init ?? {}, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
      sent.push(record);
      return reply(record);
    },
    ...options,
  } as CompiledBedrockConverseOptions, guard);
  return { converse, sent };
}

function context() {
  return { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: 'amazon-bedrock-converse-default', fidelity: 'native' as const, degradations: [] } };
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const event = (type: string, payload: unknown) => frame({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, json(payload));
const exception = (type: string, message: string) => frame({ ':exception-type': type, ':content-type': 'application/json', ':message-type': 'exception' }, json({ message }));
const nested = (depth: number): unknown => (depth === 0 ? 0 : [nested(depth - 1)]);

const STREAM = [
  event('messageStart', { role: 'assistant' }),
  event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Klar ' } }),
  event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'himmel.' } }),
  event('contentBlockStop', { contentBlockIndex: 0 }),
  event('messageStop', { stopReason: 'end_turn' }),
  event('metadata', { usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 }, metrics: { latencyMs: 210 } }),
];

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

async function collect(stream: AsyncIterable<ModelStreamEvent>) {
  let text = '';
  let completed = 0;
  let error: unknown;
  try {
    for await (const { event: inner } of stream) {
      if (inner.type === 'response.output_text.delta') text += inner.delta;
      if (inner.type === 'response.completed') completed += 1;
    }
  } catch (caught) {
    error = caught;
  }
  return { text, completed, error };
}

const REQUEST: CanonicalResponseRequest = { model: MODEL, input: 'Weather in Tromsø?', maxOutputTokens: 256 };
const BUFFERED = {
  output: { message: { role: 'assistant', content: [{ text: 'Klar himmel.' }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
  metrics: { latencyMs: 210 },
};
const encodedArn = encodeURIComponent(ARN);

describe('Bedrock Converse transport', () => {
  test('a buffered request goes to /converse with the model only in the path and a bedrock SigV4 signature', async () => {
    const { converse, sent } = client(() => Response.json(BUFFERED));
    const result = await converse.invoke!(REQUEST, context());
    assert.equal(result.responses[0]?.status, 'completed');
    const [call] = sent;
    assert.equal(call?.url, `${ORIGIN}/model/${encodedArn}/converse`);
    assert.ok(call?.url.includes('%3A') && call.url.includes('%2F'), 'the ARN is a single encoded segment');
    for (const absent of ['model', 'stream', 'modelId']) assert.equal(Object.hasOwn(call!.body, absent), false, absent);
    assert.deepEqual(call?.body['inferenceConfig'], { maxTokens: 256 });
    assert.equal(call?.init.redirect, 'manual');
    assert.equal(call?.headers.get('accept'), 'application/json');
    assert.match(call?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/eu-west-3\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]*host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/u);
    assert.equal(call?.headers.get('x-amz-security-token'), SESSION);
    assert.ok(!JSON.stringify(sent).includes(SECRET), 'the secret key is never sent');
  });



  test('the request guard runs before anything is signed or sent', async () => {
    const { converse, sent } = client(() => Response.json(BUFFERED), {}, () => { throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'fixture guard' }); });
    await assert.rejects(converse.invoke!(REQUEST, context()), /fixture guard/u);
    assert.equal(sent.length, 0);
  });


  test('a raw capture is the redacted event, keyed by its event type', async () => {
    const captured: unknown[] = [];
    const { converse } = client(() => eventStream(STREAM));
    await collect(converse.streamEvents!({ ...REQUEST, stream: true }, { ...context(), captureRawEvent: (raw: unknown) => { captured.push(raw); } }));
    assert.deepEqual(captured[0], { messageStart: { role: 'assistant' } });
    assert.equal(captured.length, STREAM.length);
  });
});

describe('Bedrock Converse stream failures', () => {
  test('each documented stream exception is a classified provider error, and an unlisted one a server error', async () => {
    const cases = [
      ['throttlingException', 'RateLimit'], ['serviceUnavailableException', 'ServiceUnavailable'], ['validationException', 'BadRequest'],
      ['internalServerException', 'ServerError'], ['modelStreamErrorException', 'ServerError'], ['fixtureNewException', 'ServerError'],
    ] as const;
    for (const [type, subkind] of cases) {
      const { converse } = client(() => eventStream([STREAM[0]!, STREAM[1]!, exception(type, `fixture ${SECRET}`)]));
      const { text, error } = await collect(converse.streamEvents!({ ...REQUEST, stream: true }, context()));
      assert.equal(text, 'Klar ', type);
      assert.ok(error instanceof ProviderError, type);
      assert.equal(error.data.subkind, subkind, type);
      assert.equal(error.data.providerType, type === 'fixtureNewException' ? undefined : type, type);
      assert.ok(!JSON.stringify(error.data).includes(SECRET), `${type}: no provider prose is carried`);
    }
  });

  test('on the Chat lane a stream exception is the same classified provider error', async () => {
    const { converse } = client(() => eventStream([STREAM[0]!, STREAM[1]!, exception('throttlingException', 'slow down')]));
    const deltas: unknown[] = [];
    await assert.rejects(async () => {
      for await (const delta of converse.stream!({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, { signal: new AbortController().signal })) deltas.push(delta);
    }, (error: unknown) => error instanceof ProviderError && error.data.subkind === 'RateLimit');
    assert.ok(deltas.length >= 1);
  });


  test('a corrupt frame, a malformed payload and a truncated body are refused as an invalid response', async () => {
    const corrupt = STREAM.map((part, index) => {
      if (index !== 1) return part;
      const copy = part.slice();
      copy[copy.length - 1] = copy[copy.length - 1]! ^ 1;
      return copy;
    });
    const all = STREAM.reduce((sum, part) => sum + part.length, 0);
    const joined = new Uint8Array(all);
    let offset = 0;
    for (const part of STREAM) { joined.set(part, offset); offset += part.length; }
    const cases: [string, readonly Uint8Array[]][] = [
      ['corrupt', corrupt],
      ['truncated', [joined.slice(0, all - 3)]],
      ['not-json', [STREAM[0]!, frame({ ':event-type': 'contentBlockDelta', ':message-type': 'event' }, new TextEncoder().encode('{not json'))]],
      // 0xC3 0x28 is not UTF-8.
      ['not-utf8', [STREAM[0]!, frame({ ':event-type': 'contentBlockDelta', ':message-type': 'event' }, new Uint8Array([0xc3, 0x28]))]],
      ['too-deep', [STREAM[0]!, event('fixtureFutureEvent', { n: nested(MAX_EVENT_JSON_DEPTH) })]],
      ['codec-refusal', [STREAM[0]!, event('contentBlockDelta', { contentBlockIndex: 1, delta: { text: 'x' } })]],
      ['no-event-type', [STREAM[0]!, frame({ ':message-type': 'event' }, json({}))]],
      ['no-message-type', [STREAM[0]!, frame({ ':event-type': 'messageStop' }, json({ stopReason: 'end_turn' }))]],
      ['other-message-type', [STREAM[0]!, frame({ ':event-type': 'messageStop', ':message-type': 'fixture' }, json({ stopReason: 'end_turn' }))]],
      ['no-exception-type', [STREAM[0]!, frame({ ':message-type': 'exception' }, json({ message: 'x' }))]],
      ['no-error-code', [STREAM[0]!, frame({ ':message-type': 'error', ':error-message': 'fixture' }, new Uint8Array())]],
      ['no-error-message', [STREAM[0]!, frame({ ':message-type': 'error', ':error-code': 'FixtureError' }, new Uint8Array())]],
      ...(['null', '[]', '"x"', '7'] as const).map((payload): [string, readonly Uint8Array[]] => [`exception-payload-${payload}`,
        [STREAM[0]!, frame({ ':exception-type': 'validationException', ':content-type': 'application/json', ':message-type': 'exception' }, new TextEncoder().encode(payload))]]),
    ];
    for (const [name, frames] of cases) {
      const { converse } = client(() => eventStream(frames));
      const { error } = await collect(converse.streamEvents!({ ...REQUEST, stream: true }, context()));
      assert.ok(error instanceof ProviderError, name);
      assert.equal(error.data.subkind, 'ServerError', name);
      assert.equal(error.data.invalidResponse, true, name);
    }
  });

  test('a protocol error frame is a server error, never skipped', async () => {
    const { converse } = client(() => eventStream([STREAM[0]!, frame({ ':message-type': 'error', ':error-code': 'FixtureError', ':error-message': 'fixture' }, new Uint8Array())]));
    const { error } = await collect(converse.streamEvents!({ ...REQUEST, stream: true }, context()));
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.subkind, 'ServerError');
  });

  test('a body that ends before metadata, or carries no frame, is a network failure', async () => {
    for (const [name, frames] of [['no-metadata', STREAM.slice(0, -1)], ['empty', []]] as const) {
      const { converse } = client(() => eventStream(frames));
      const { error } = await collect(converse.streamEvents!({ ...REQUEST, stream: true }, context()));
      assert.ok(error instanceof NetworkError, name);
    }
  });
});

describe('Bedrock Converse HTTP errors', () => {
  const invoke = (converse: ReturnType<typeof client>['converse']) => converse.invoke!(REQUEST, context()).then(() => undefined, (error: unknown) => error);

  test('a sent credential echoed in any field of an HTTP error is scrubbed from every field of the error', async () => {
    const body = JSON.stringify({ message: `token ${SESSION} rejected for ${SECRET}`, __type: `com.amazonaws#Fixture${SESSION}`, code: SECRET });
    const { converse } = client(() => new Response(body, { status: 403, headers: { 'content-type': 'application/json', 'x-amzn-errortype': `Fixture:${SESSION}`, 'x-amzn-requestid': `req-${SESSION}` } }));
    const error = await invoke(converse);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.subkind, 'PermissionDenied');
    assert.match(error.data.upstream?.body ?? '', /\[redacted\]/);
    for (const view of [JSON.stringify(error.data), String(error), error.stack ?? '']) {
      for (const sent of [SECRET, SESSION]) assert.equal(view.includes(sent), false, view);
    }
  });

  test('AWS {message} bodies classify by status, an overflow 400 by its prose, and echoed credentials are scrubbed', async () => {
    const rows = [
      [400, 'ValidationException', 'Malformed input request, please reformat your input and try again.', 'BadRequest'],
      [400, 'ValidationException', 'Input is too long for requested model.', 'ContextWindowExceeded'],
      [401, 'UnrecognizedClientException', 'The security token included in the request is invalid.', 'Authentication'],
      [403, 'AccessDeniedException', 'You don\'t have access to the model with the specified model ID.', 'PermissionDenied'],
      [404, 'ResourceNotFoundException', 'The model is not available.', 'BadRequest'],
      [424, 'ModelErrorException', 'The model returned an error.', 'BadRequest'],
      [429, 'ThrottlingException', 'Too many requests, please wait before trying again.', 'RateLimit'],
      [500, 'InternalServerException', 'Internal server error.', 'ServerError'],
      [503, 'ServiceUnavailableException', 'Service is temporarily unavailable.', 'ServiceUnavailable'],
    ] as const;
    for (const [status, type, message, subkind] of rows) {
      const { converse } = client(() => new Response(JSON.stringify({ message: `${message} ${SECRET} ${SESSION}` }), { status, headers: { 'content-type': 'application/json', 'x-amzn-errortype': type } }));
      const error = await invoke(converse);
      assert.ok(error instanceof ProviderError, `${status} ${type}`);
      assert.equal(error.data.subkind, subkind, `${status} ${type}`);
      assert.equal(error.data.statusCode, status);
      assert.equal(error.data.provider, 'fixture-bedrock');
      assert.equal(error.data.credentialFault, status === 401 ? true : undefined, `${status}`);
      const serialized = JSON.stringify(error.data);
      for (const secret of [SECRET, SESSION]) assert.ok(!serialized.includes(secret), `${status}: ${secret === SECRET ? 'secret key' : 'session token'} scrubbed`);
    }
  });


  test('an error body that stalls or fails partway is classified but never carried as diagnostics', async () => {
    // The session token split at the final read: the exact-value scrub never sees it whole.
    const prefix = `{"message":"echo ${SESSION.slice(0, 16)}`;
    const bodies = {
      stalled: () => new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(prefix)); },
        pull() { return new Promise<void>(() => undefined); },
      }),
      errored: () => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error('fixture reset'));
            else { sent = true; controller.enqueue(new TextEncoder().encode(prefix)); }
          },
        });
      },
    };
    for (const [name, body] of Object.entries(bodies)) {
      const { converse } = client(() => new Response(body(), { status: 400, headers: { 'x-amzn-errortype': 'ValidationException' } }));
      const error = await invoke(converse);
      assert.ok(error instanceof ProviderError, name);
      assert.equal(error.data.subkind, 'BadRequest', name);
      assert.equal(error.data.upstream, undefined, name);
      assert.ok(!JSON.stringify(error.data).includes(SESSION.slice(0, 16)), `${name}: no partial token`);
    }
  });

  test('a redirect is never followed and is a server error, not a credential fault', async () => {
    const { converse, sent } = client(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.invalid/' } }));
    const error = await invoke(converse);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.subkind, 'ServerError');
    assert.equal(error.data.credentialFault, undefined);
    assert.equal(sent.length, 1);
  });

  test('a malformed buffered response is an invalid response', async () => {
    const { converse } = client(() => Response.json({ ...BUFFERED, stopReason: 'malformed_model_output' }));
    const error = await invoke(converse);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.invalidResponse, true);
  });
});

describe('Bedrock Converse configuration', () => {
  test('the origin must be HTTPS, with no credentials, path, query or fragment', () => {
    for (const baseUrl of ['http://bedrock-runtime.eu-west-3.amazonaws.com', `${ORIGIN}/v1`, `${ORIGIN}/wrong/..`, `${ORIGIN}/./`, `${ORIGIN}?x=1`, `${ORIGIN}#x`, 'https://user:pass@bedrock-runtime.eu-west-3.amazonaws.com', '']) {
      assert.throws(() => client(() => Response.json(BUFFERED), { baseUrl }), ConfigurationError, baseUrl);
    }
    assert.doesNotThrow(() => client(() => Response.json(BUFFERED), { baseUrl: `${ORIGIN}/` }));
  });


  test('a compiled client needs an authorizer and a request guard', () => {
    assert.throws(() => createCompiledBedrockConverseClient({ baseUrl: ORIGIN } as CompiledBedrockConverseOptions, () => {}), ConfigurationError);
    assert.throws(() => createCompiledBedrockConverseClient({ baseUrl: ORIGIN, authorize: async () => ({}) }, undefined as never), TypeError);
  });
});
