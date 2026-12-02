import assert from 'node:assert/strict';
import { it } from 'vitest';

import { ProviderError, type ChatDelta, type EncodeMeta } from '@tokedex/core';
import { encodeStream } from './encode.js';

const META: EncodeMeta = {
  created: 1_700_000_000,
  id: 'resp_stream_error',
  model: 'test-model',
};

async function* failingStream(): AsyncIterable<ChatDelta> {
  yield { text: 'partial' };
  throw new Error('unexpected stream failure');
}

async function* errorFinishStream(): AsyncIterable<ChatDelta> {
  yield { finishReason: 'error' };
}

// The upstream body's own `error.code`/`error.type`. `providerCode`/`providerType`
// are lifted verbatim out of the provider's JSON envelope by the provider clients,
// so their contents are upstream-controlled — a hostile or compromised upstream
// picks these bytes. They are present on BOTH provider fixtures below so the
// assertions can pin their ABSENCE from the client-facing frame.
const UPSTREAM_CODE = 'UPSTREAM-CODE-2f9c11ae';
const UPSTREAM_TYPE = 'UPSTREAM-TYPE-6d40b7c3';

async function* invalidProviderStream(): AsyncIterable<ChatDelta> {
  yield { text: 'partial' };
  throw new ProviderError({
    kind: 'Provider',
    subkind: 'ServerError',
    provider: 'proxy',
    model: 'upstream-model',
    invalidResponse: true,
    providerCode: UPSTREAM_CODE,
    providerType: UPSTREAM_TYPE,
    message: 'proxy returned malformed stream data',
  });
}

async function* exoticProviderStream(): AsyncIterable<ChatDelta> {
  yield { text: 'partial' };
  throw new ProviderError({
    kind: 'Provider',
    subkind: 'RateLimit',
    provider: 'proxy',
    model: 'upstream-model',
    statusCode: 429,
    requestId: 'req_upstream_1',
    providerCode: UPSTREAM_CODE,
    providerType: UPSTREAM_TYPE,
    message: 'slow down',
  });
}

async function* authenticationFailureStream(): AsyncIterable<ChatDelta> {
  yield { text: 'partial' };
  throw new ProviderError({
    kind: 'Provider', subkind: 'BadRequest', provider: 'proxy', model: 'upstream-model',
    statusCode: 401, requestId: 'private-request-id', message: 'private rejected credential',
  });
}

async function rawFrames(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const frame of stream) out += frame;
  return out;
}

async function dataPayloads(stream: AsyncIterable<string>): Promise<Record<string, unknown>[]> {
  const payloads: Record<string, unknown>[] = [];
  for await (const frame of stream) {
    for (const line of frame.split('\n')) {
      if (line.startsWith('data: ')) {
        payloads.push(JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
      }
    }
  }
  return payloads;
}

it('types unexpected response.failed stream errors consistently', async () => {
  let failure: Record<string, unknown> | undefined;
  for await (const frame of encodeStream(failingStream(), META)) {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = JSON.parse(line.slice('data: '.length)) as Record<string, unknown>;
      if (payload['type'] === 'response.failed') failure = payload;
    }
  }

  assert.deepEqual(failure?.['error'], {
    code: 'stream_error',
    // An unclassified throw is an internal bug of unknown provenance —
    // its text does not cross to the caller. The `code`/`type` vocabulary is
    // unchanged, which is what clients switch on.
    message: 'stream failed: internal error',
    type: 'api_error',
  });
});

it('uses response.failed when the provider reports the canonical error finish reason', async () => {
  const payloads = await dataPayloads(encodeStream(errorFinishStream(), META));
  const failed = payloads.find((payload) => payload['type'] === 'response.failed');
  assert.ok(failed !== undefined);
  assert.equal((failed['response'] as Record<string, unknown>)['status'], 'failed');
  assert.deepEqual(failed['error'], {
    code: 'stream_error',
    message: 'The provider stream ended with an error.',
    type: 'api_error',
  });
  assert.equal(payloads.some((payload) => payload['type'] === 'response.completed'), false);
});

it('maps a post-commit upstream credential rejection to the closed gateway code without diagnostics', async () => {
  const payloads = await dataPayloads(encodeStream(authenticationFailureStream(), META));
  const failed = payloads.find((payload) => payload['type'] === 'response.failed');
  assert.deepEqual(failed?.['error'], {
    code: 'provider_configuration_error',
    message: 'upstream provider credentials are not accepted',
    type: 'api_error',
  });
});

it('preserves invalid-response classification in post-commit stream failures — in OUR vocabulary only', async () => {
  const frames = await rawFrames(encodeStream(invalidProviderStream(), META));
  const payloads = await dataPayloads(encodeStream(invalidProviderStream(), META));
  const failed = payloads.find((payload) => payload['type'] === 'response.failed');
  assert.deepEqual(failed?.['error'], {
    // The CLASSIFICATION survives (that is what this test is about) —
    // but it is OURS. `provider_invalid_response` is a marker WE set, not the
    // upstream's `error.code`, which the fixture also carries and which must not
    // appear. Likewise the upstream's own prose does not cross: a `Provider`
    // message can quote the credential the provider rejected. See
    // `clientSafeErrorMessage` in core.
    code: 'provider_invalid_response',
    message: 'upstream provider request failed: proxy returned ServerError for model upstream-model',
    type: 'api_error',
    provider: 'proxy',
    model: 'upstream-model',
  });
  // PRESENCE/ABSENCE pairing: our vocabulary is published, the upstream's is not
  // — anywhere in the stream, not merely in the fields we happened to deepEqual.
  assert.equal(frames.includes('provider_invalid_response'), true, 'our classification ships');
  assert.equal(frames.includes(UPSTREAM_CODE), false, `upstream error.code reached the client: ${frames}`);
  assert.equal(frames.includes(UPSTREAM_TYPE), false, `upstream error.type reached the client: ${frames}`);
});

it('publishes our vocabulary, not upstream error.code/error.type, on a post-commit provider failure', async () => {
  const frames = await rawFrames(encodeStream(exoticProviderStream(), META));
  const payloads = await dataPayloads(encodeStream(exoticProviderStream(), META));
  const failed = payloads.find((payload) => payload['type'] === 'response.failed');
  // Classification stays in router-owned vocabulary: this frame is
  // client-facing and post-first-byte, so there is no HTTP status left to fall
  // back on. `code`/`type` are drawn from a closed set we own. This DELIBERATELY
  // changes behaviour that shipped on main, where `code` was
  // `data.providerCode ?? 'provider_error'` and `type` was `data.providerType ??
  // 'api_error'` — both lifted verbatim from the upstream JSON error body.
  assert.deepEqual(failed?.['error'], {
    code: 'provider_error',
    message: 'upstream provider request failed: proxy returned RateLimit (HTTP 429) for model upstream-model',
    type: 'api_error',
    provider: 'proxy',
    model: 'upstream-model',
    provider_status: 429,
    provider_request_id: 'req_upstream_1',
  });
  assert.equal(frames.includes('provider_error'), true, 'our classification ships');
  assert.equal(frames.includes(UPSTREAM_CODE), false, `upstream error.code reached the client: ${frames}`);
  assert.equal(frames.includes(UPSTREAM_TYPE), false, `upstream error.type reached the client: ${frames}`);
});
