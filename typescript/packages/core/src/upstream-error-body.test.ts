import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { CanonicalResponse } from './ir/types.js';

import {
  clientSafeErrorMessage,
  extractRouterErrorData,
  ProviderError,
  redactSecretsInCanonicalResponse,
  redactSecretsInProviderError,
  redactSecretsInStreamEvent,
  redactSecretsInValue,
  upstreamErrorBody,
  type ProviderErrorData,
} from './index.js';

const SECRET = 'sk-upstream-body-exact-secret';

// Two real provider rejection bodies, byte for byte.
const FIREWORKS_SUSPENDED = JSON.stringify({
  error: {
    message: 'Account anonires-9d1hc9cphg5 is suspended, possibly due to reaching the monthly spending limit or failure to pay past invoices. Please go to https://fireworks.ai/account/billing for more information.',
    code: 'PRECONDITION_FAILED',
    type: 'error',
  },
});
const OPENAI_TOOLS_WITH_EFFORT = JSON.stringify({
  error: {
    message: "Function tools with reasoning_effort are not supported for gpt-5.6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
    type: 'invalid_request_error',
    param: 'reasoning_effort',
  },
});

function providerError(upstream: ProviderErrorData['upstream'], extra: Partial<ProviderErrorData> = {}): ProviderError {
  return new ProviderError({
    kind: 'Provider',
    subkind: 'BadRequest',
    provider: 'openai',
    model: 'gpt-5.6-luna',
    statusCode: 400,
    message: 'openai: provider request failed',
    clientSafeDetail: 'provider returned HTTP 400',
    ...(upstream !== undefined ? { upstream } : {}),
    ...extra,
  });
}

describe('upstreamErrorBody', () => {
  it('keeps the body verbatim and lifts error.message', () => {
    const upstream = upstreamErrorBody(412, FIREWORKS_SUSPENDED);
    assert.deepEqual(upstream, {
      status: 412,
      body: FIREWORKS_SUSPENDED,
      message: JSON.parse(FIREWORKS_SUSPENDED).error.message,
    });
    assert.ok(Object.isFrozen(upstream));
  });

  it('keeps a body with nothing to scrub byte for byte', () => {
    const text = '{\n  "error": {\n    "message": "m",\n    "id": 9007199254740993,\n    "b": 1,\n    "a": 2,\n    "a": 3\n  }\n}';
    assert.equal(upstreamErrorBody(400, text, [SECRET]).body, text);
  });

  it('removes a numeric secret before JSON parsing can round it', () => {
    const secret = '12345678901234567890';
    const upstream = upstreamErrorBody(400, `{"error":{"message":"x","account":${secret}}}`, [secret]);
    assert.equal(upstream.body.includes(secret.slice(0, 12)), false, upstream.body);
  });

  it('withholds a body the raw scrub left unparseable when the decoded walk also redacts', () => {
    const numeric = '12345678901234567890';
    const escaped = `{"error":{"message":"x","account":${numeric},"k":"example\\/key-value"}}`;
    assert.deepEqual(upstreamErrorBody(400, escaped, [numeric, 'example/key-value']), {
      status: 400,
      body: '[redacted: unparseable after scrub]',
      truncated: true,
    });
    const plain = upstreamErrorBody(400, `{"error":{"message":"x","account":${numeric}}}`, [numeric]);
    assert.deepEqual(plain, { status: 400, body: '{"error":{"message":"x","account":[redacted]}}', message: 'x' });
  });

  it('removes a secret inside a string that is itself JSON', () => {
    const secret = 'abcd/efgh1234';
    const text = JSON.stringify({ error: { message: JSON.stringify({ e: `bad ${secret}` }).replace('/', '\\/') } });
    const upstream = upstreamErrorBody(401, text, [secret]);
    for (const value of [upstream.body, upstream.message ?? '']) {
      assert.equal(value.includes('efgh1234'), false, value);
    }
    assert.equal(upstream.message, JSON.stringify({ e: 'bad [redacted]' }));
  });

  it('removes the trimmed spelling of a whitespace-padded secret', () => {
    const upstream = upstreamErrorBody(400, '{"error":{"message":"bad custom-secret-token"}}', [' custom-secret-token\n']);
    assert.equal(upstream.message, 'bad [redacted]');
  });


  it('removes a secret joined by a control character in the message', () => {
    const upstream = upstreamErrorBody(400, JSON.stringify({ error: { message: 'bad key-part\u0001two' } }), ['key-part two']);
    assert.equal(upstream.message, 'bad [redacted]');
  });



  it('removes a secret in its JSON-escaped spelling from the raw body', () => {
    const secret = 'tok"with\\quote-and-slash';
    const text = JSON.stringify({ error: { message: `bad token ${secret}` } });
    // The raw body holds the escaped spelling, not the plain one.
    assert.equal(text.includes(secret), false);
    const upstream = upstreamErrorBody(401, text, [secret]);
    assert.equal(upstream.body, JSON.stringify({ error: { message: 'bad token [redacted]' } }));
    assert.equal(upstream.message, 'bad token [redacted]');
  });

  it('removes a secret hidden behind an alternate JSON escape spelling', () => {
    const secret = 'example/key-value';
    const unicode = [...secret].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    for (const spelled of [secret.replace('/', '\\/'), unicode]) {
      const text = `{"error":{"message":"bad key ${spelled}","type":"invalid_request_error"}}`;
      assert.equal(JSON.parse(text).error.message, `bad key ${secret}`);
      const upstream = upstreamErrorBody(401, text, [secret]);
      assert.equal(upstream.body, JSON.stringify({ error: { message: 'bad key [redacted]', type: 'invalid_request_error' } }));
      assert.equal(upstream.message, 'bad key [redacted]');
      assert.equal(JSON.stringify(JSON.parse(upstream.body)).includes(secret), false);
    }
  });

  it('removes a secret from every decoded field and key, not only error.message', () => {
    const secret = 'example/key-value';
    const text = `{"error":{"message":"denied","param":"x-custom","details":[{"echo":"${secret.replace('/', '\\/')}"}],"example\\/key-value":1}}`;
    const upstream = upstreamErrorBody(400, text, [secret]);
    assert.deepEqual(JSON.parse(upstream.body), {
      error: { message: 'denied', param: 'x-custom', details: [{ echo: '[redacted]' }], '[redacted]': 1 },
    });
    assert.equal(upstream.message, 'denied');
  });



});

describe('clientSafeErrorMessage with an upstream body', () => {
  const error = providerError(upstreamErrorBody(400, OPENAI_TOOLS_WITH_EFFORT));



  it('never publishes upstream prose for a credential fault, even when opted in', () => {
    const body = upstreamErrorBody(401, JSON.stringify({ error: { message: 'Incorrect API key provided: sk-proj-****WXYZ.' } }));
    for (const extra of [
      { subkind: 'Authentication', statusCode: 401 },
      { subkind: 'PermissionDenied', statusCode: 403 },
      { subkind: 'BadRequest', statusCode: 403 },
      // Gemini's bad-key 400: the provider client marks it.
      { subkind: 'BadRequest', statusCode: 400, credentialFault: true },
    ] as const) {
      const credential = providerError(body, extra);
      assert.equal(clientSafeErrorMessage(credential, { upstreamMessage: true }), clientSafeErrorMessage(credential));
    }
  });

  it('is unchanged when opted in but the upstream gave no error.message', () => {
    const bare = providerError(upstreamErrorBody(400, 'not json'));
    assert.equal(clientSafeErrorMessage(bare, { upstreamMessage: true }), clientSafeErrorMessage(bare));
  });
});

describe('extractRouterErrorData with an upstream body', () => {

  it('captures the credentialFault marker and fails closed on any other value', () => {
    const captured = extractRouterErrorData(providerError(undefined, { credentialFault: true }));
    assert.equal(captured?.kind === 'Provider' ? captured.credentialFault : undefined, true);
    assert.equal(extractRouterErrorData(providerError(undefined, { credentialFault: false as never })), undefined);
  });

  it('fails closed on a malformed upstream body', () => {
    for (const upstream of [null, 'text', { status: '400', body: '' }, { status: 400 }, { status: 400, body: '', message: 1 }, { status: 400, body: '', truncated: false }]) {
      assert.equal(extractRouterErrorData(providerError(upstream as never)), undefined, JSON.stringify(upstream));
    }
  });
});

describe('redactSecretsInValue', () => {
  it('returns a value with nothing to scrub unchanged', () => {
    const value = { choices: [{ message: { content: 'hello' } }], usage: { total_tokens: 4 } };
    assert.equal(redactSecretsInValue(value, [SECRET]), value);
  });

  it('removes a secret from every string and key, nested JSON included', () => {
    const value = {
      note: `served with ${SECRET}`,
      [SECRET]: 'key',
      nested: [{ deep: `x${SECRET}y` }],
      json: JSON.stringify({ echoed: SECRET }),
    };
    const scrubbed = redactSecretsInValue(value, [SECRET]);
    assert.equal(JSON.stringify(scrubbed).includes(SECRET), false);
    assert.deepEqual(scrubbed, {
      note: 'served with [redacted]',
      '[redacted]': 'key',
      nested: [{ deep: 'x[redacted]y' }],
      json: JSON.stringify({ echoed: '[redacted]' }),
    });
    assert.equal(value.note, `served with ${SECRET}`, 'the input is not mutated');
  });

  it('withholds a value whose secret is not a string', () => {
    assert.equal(redactSecretsInValue({ echoed: 91234567890129 }, ['123456789012']), '[redacted: secret outside a string]');
  });
});

describe('redactSecretsInProviderError', () => {
  it('scrubs a sent value from every field a provider error carries and keeps every other value', () => {
    const data: ProviderErrorData = {
      kind: 'Provider', subkind: 'Authentication', provider: 'fixture', model: 'fixture-model', statusCode: 401,
      message: `rejected ${SECRET}`, providerCode: `code:${SECRET}`, providerType: `type:${SECRET}`, requestId: `req-${SECRET}`,
      clientSafeDetail: `detail ${SECRET}`, upstream: { status: 401, body: `body ${SECRET}`, message: `upstream ${SECRET}` },
      raw: { nested: [`raw ${SECRET}`] }, retryAfterMs: 5,
    };
    const scrubbed = redactSecretsInProviderError(data, [SECRET]);
    assert.equal(JSON.stringify(scrubbed).includes(SECRET), false);
    assert.deepEqual(scrubbed, {
      ...data,
      message: 'rejected [redacted]', providerCode: 'code:[redacted]', providerType: 'type:[redacted]', requestId: 'req-[redacted]',
      clientSafeDetail: 'detail [redacted]', upstream: { status: 401, body: 'body [redacted]', message: 'upstream [redacted]' },
      raw: { nested: ['raw [redacted]'] },
    });
    const clean: ProviderErrorData = { kind: 'Provider', subkind: 'Authentication', provider: 'fixture', model: 'm', message: 'm', providerCode: 'invalid_api_key', providerType: 'invalid_request_error', requestId: 'req_1' };
    assert.deepEqual(redactSecretsInProviderError(clean, [SECRET]), clean);
  });
});

describe('redactSecretsInStreamEvent', () => {
  it('scrubs the upstream diagnostics an event carries and leaves model output alone', () => {
    const base = { responseIndex: 0, inputIndex: 0, candidateIndex: 0 } as const;
    const error = redactSecretsInStreamEvent({ ...base, event: { type: 'error', sequenceNumber: 1, responseId: 'r', error: { code: `c:${SECRET}`, message: `m ${SECRET}` } } }, [SECRET]);
    assert.deepEqual(error.event, { type: 'error', sequenceNumber: 1, responseId: 'r', error: { code: 'c:[redacted]', message: 'm [redacted]' } });
    const opaque = redactSecretsInStreamEvent({ ...base, event: { type: 'opaque', sequenceNumber: 2, responseId: 'r', dialect: 'openai-responses', nativeType: 'x', data: { note: SECRET } } }, [SECRET]);
    assert.equal(JSON.stringify(opaque).includes(SECRET), false);
    const text = { ...base, event: { type: 'response.output_text.delta', sequenceNumber: 3, responseId: 'r', itemId: 'i', outputIndex: 0, contentIndex: 0, delta: SECRET } } as const;
    assert.equal(redactSecretsInStreamEvent(text, [SECRET]), text);
  });
});

describe('redactSecretsInCanonicalResponse', () => {
  it('keeps typed schema keys when a registered credential spells one, scrubbing only values and dynamic JSON', () => {
    // Valid synthetic credentials that collide with typed field and dialect names.
    const secrets = ['nativeReason', 'stopSequence', 'providerResponseId', 'openai-responses'];
    const response = {
      id: 'r', object: 'response', provider: 'fixture', model: 'm', createdAt: 1, status: 'incomplete', output: [],
      providerResponseId: 'upstream-providerResponseId',
      error: { code: 'server_error', message: 'held nativeReason' },
      incompleteDetails: { reason: 'stopSequence', nativeReason: 'x' },
      termination: { reason: 'unknown', nativeReason: 'halted: nativeReason', stopSequence: 'stopSequence' },
      extensions: { 'openai-responses': { note: 'openai-responses', stopSequence: 1 } },
    } satisfies CanonicalResponse;
    const scrubbed = redactSecretsInCanonicalResponse(response, secrets);
    assert.deepEqual(scrubbed, {
      ...response,
      providerResponseId: 'upstream-[redacted]',
      error: { code: 'server_error', message: 'held [redacted]' },
      incompleteDetails: { reason: '[redacted]', '[redacted]': 'x' },
      termination: { reason: 'unknown', nativeReason: 'halted: [redacted]', stopSequence: '[redacted]' },
      extensions: { 'openai-responses': { note: '[redacted]', '[redacted]': 1 } },
    });
  });
});

describe('exact-value redaction', () => {
  it('removes a value that is exactly a sent secret of any length, as a string, key or number, and keeps text that only contains one', () => {
    const short = 'abc123';
    const numeric = '424242';
    assert.deepEqual(
      redactSecretsInValue({ code: short, [short]: 1, n: 424242, list: [424242, 4242420], note: `x${short}y`, flag: true }, [short, numeric]),
      { code: '[redacted]', '[redacted]': 1, n: '[redacted]', list: ['[redacted]', 4242420], note: `x${short}y`, flag: true },
    );
    const data: ProviderErrorData = { kind: 'Provider', subkind: 'Authentication', provider: 'fixture', model: 'm', message: short, providerCode: short, providerType: 'invalid_request_error', requestId: ` ${short} `.trim(), raw: { echoed: 424242 } };
    assert.deepEqual(redactSecretsInProviderError(data, [short, numeric]), { ...data, message: '[redacted]', providerCode: '[redacted]', requestId: '[redacted]', raw: { echoed: '[redacted]' } });
    assert.deepEqual(redactSecretsInValue({ n: 123456789012 }, ['123456789012']), { n: '[redacted]' });
  });
});
