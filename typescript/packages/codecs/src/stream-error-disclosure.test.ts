import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta, EncodeMeta } from '@tokedex/core';
import { NetworkError, ProviderError, ConfigurationError } from '@tokedex/core';
import { encodeStream as encodeResponsesStream } from './responses/encode.js';

// The Responses ChatDelta self-framer owns its post-commit error disclosure.
// Compiled Anthropic projection and gateway errors have separate boundary tests.

const SENTINEL = 'SENTINEL-PROVIDER-7b1e4d05';

const META: EncodeMeta = { id: 'msg_x', model: 'fast', created: 1_700_000_000 };

// A stream that commits one delta (so the status is committed) and then raises.
function committedThenThrow(err: unknown): AsyncIterable<ChatDelta> {
  return {
    async *[Symbol.asyncIterator]() {
      const delta: ChatDelta = { text: 'partial' };
      yield delta;
      throw err;
    },
  };
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = '';
  for await (const frame of gen) out += frame;
  return out;
}

// The three classes of mid-stream failure that can reach these framers.
const CASES = [
  {
    name: 'Provider (malformed mid-stream SSE — V8 quotes raw upstream bytes)',
    err: new ProviderError({
      kind: 'Provider',
      subkind: 'ServerError',
      provider: 'openai',
      model: 'gpt-4o-mini',
      // Exactly what providers/openai builds at client.ts:251.
      message: `openai stream: upstream returned malformed JSON in SSE data: Unexpected token 'S', "${SENTINEL}"... is not valid JSON`,
    }),
    expected: 'upstream provider request failed: openai returned ServerError for model gpt-4o-mini',
    // The Responses framer publishes a STRUCTURED classification alongside the
    // message (`streamErrorWire`). That vocabulary is ours (or a field we already
    // publish) and is deliberately preserved — only the prose is dropped.
    responsesCode: 'provider_error',
  },
  {
    name: 'Network (message carries a credential-bearing baseUrl)',
    err: new NetworkError({
      kind: 'Network',
      subkind: 'Other',
      provider: 'openai',
      model: 'gpt-4o-mini',
      message: `connect failed to https://user:${SENTINEL}@up.test/v1/chat/completions`,
    }),
    expected: 'upstream network failure: Other',
    responsesCode: 'provider_unavailable',
  },
  {
    name: 'unknown/internal (an encoder bug, not a typed router error)',
    err: new TypeError(`Cannot read properties of undefined (reading '${SENTINEL}')`),
    expected: 'stream failed: internal error',
    responsesCode: 'stream_error',
  },
] as const;

describe('the Responses SSE self-framer never republishes raw error text', () => {
  for (const { name, err, expected, responsesCode } of CASES) {
    it(`classifies a mid-stream ${name}`, async () => {
      const out = await collect(encodeResponsesStream(committedThenThrow(err), META));

      assert.equal(out.includes('response.failed'), true, 'the terminal frame is still emitted');
      assert.equal(out.includes(SENTINEL), false, `raw error text reached the client: ${out}`);

      const failed = out
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => JSON.parse(l.slice('data: '.length)) as Record<string, unknown>)
        .find((d) => d['type'] === 'response.failed');
      assert.notEqual(failed, undefined, 'a response.failed event was framed');
      const error = failed?.['error'] as { code: string; message: string };
      assert.equal(error.message, expected, 'the classified message is published');
      // Dialect vocabulary is preserved — this framer carries a richer structured
      // classification than the Anthropic one, and NONE of it is dropped. Only
      // the prose is.
      assert.equal(error.code, responsesCode);
    });
  }
});

// The prose ban is CATEGORICAL about text we did not write — it was never meant
// to erase our own classification. `clientSafeDetail` is the narrow, opt-in
// channel for the latter (a literal authored at the provider client, no
// interpolation), and the Responses framer publishes it. Without it, a caller watching a
// post-commit stream cannot tell a malformed SSE frame from any other
// ServerError: there is no HTTP status left to classify with.
//
// This is the PAIRING that matters, so both halves are asserted on one error: the
// authored detail crosses, the untrusted message does not.
describe('an authored clientSafeDetail crosses; the untrusted message still does not', () => {
  const err = new ProviderError({
    kind: 'Provider',
    subkind: 'ServerError',
    provider: 'openai',
    model: 'gpt-4o-mini',
    invalidResponse: true,
    clientSafeDetail: 'malformed JSON in SSE data',
    // Exactly what a V8 parse failure on a hostile upstream line looks like.
    message: `openai stream: upstream returned malformed JSON in SSE data: Unexpected token 'S', "${SENTINEL}"... is not valid JSON`,
  });
  const expected =
    'upstream provider request failed: openai returned ServerError for model gpt-4o-mini — malformed JSON in SSE data';

  it('publishes the classification, not the prose, on the Responses framer', async () => {
    const out = await collect(encodeResponsesStream(committedThenThrow(err), META));
    assert.equal(out.includes(SENTINEL), false, `raw error text reached the client: ${out}`);
    const failed = out
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice('data: '.length)) as Record<string, unknown>)
      .find((d) => d['type'] === 'response.failed');
    const error = failed?.['error'] as { code: string; message: string };
    assert.equal(error.message, expected);
    assert.equal(error.code, 'provider_invalid_response');
  });


});

describe('Configuration messages stay verbatim (they name bindings, not values)', () => {
  it('an operator-actionable Configuration message survives the Responses framer', async () => {
    const err = new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'openai: env var OPENAI_API_KEY is not set',
    });

    const responses = await collect(encodeResponsesStream(committedThenThrow(err), META));

    for (const out of [responses]) {
      assert.equal(
        out.includes('openai: env var OPENAI_API_KEY is not set'),
        true,
        'the env-var BINDING must survive — it is what tells an operator what to fix'
      );
      assert.equal(out.includes(SENTINEL), false);
    }
  });
});
