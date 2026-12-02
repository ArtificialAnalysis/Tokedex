import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ProviderError, type CanonicalRequestContext, type ProviderClient, type ProviderErrorSubkind } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { anthropic } from '@tokedex/anthropic';
import { google } from '@tokedex/google';
import { openAiCompatible } from '@tokedex/openai-compatible';
import { assertStoredCallShape } from '@tokedex/ports';
import { createObservabilityRecorder } from '../observability/observability-recorder.js';
import { otelCallExportsFromPayload } from '../observability/ingest-api/otlp-to-call.js';
import { toStoredRecord } from '../observability/store/ingest.js';
import { compiledPublicError } from './errors.js';

const clients = [
  { name: 'OpenAI SDK', create: (fetch: typeof globalThis.fetch) => openai({ apiKey: 'synthetic-redirect-key', fetch }) },
  { name: 'Anthropic SDK', create: (fetch: typeof globalThis.fetch) => anthropic({ apiKey: 'synthetic-redirect-key', maxOutputTokens: 16, fetch }) },
  { name: 'Google', create: (fetch: typeof globalThis.fetch) => google({ apiKey: 'synthetic-redirect-key', fetch }) },
  { name: 'OpenAI-compatible', create: (fetch: typeof globalThis.fetch) => openAiCompatible({ baseUrl: 'https://provider.test', apiKey: 'synthetic-redirect-key', fetch }) },
];

async function call(provider: ProviderClient, lane: string): Promise<void> {
  const context: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  };
  const request = { model: 'fixture-model', input: 'Hi', maxOutputTokens: 16 };
  if (lane === 'invoke') await provider.invoke!(request, context);
  else if (lane === 'streamEvents') {
    for await (const _event of provider.streamEvents!({ ...request, stream: true }, context)) assert.fail('unexpected canonical event');
  } else if (lane === 'chat') await provider.chat({ model: request.model, messages: [{ role: 'user', content: 'Hi' }] }, { signal: context.signal });
  else for await (const _delta of provider.stream!({ model: request.model, messages: [{ role: 'user', content: 'Hi' }], stream: true }, { signal: context.signal })) assert.fail('unexpected delta');
}

for (const client of clients) for (const lane of ['invoke', 'streamEvents', 'chat', 'stream']) {
  test(`${client.name} ${lane}: every retained 3xx is a server failure, not a caller refusal`, async () => {
    for (let status = 300; status < 400; status++) {
      let calls = 0;
      const provider = client.create(async (_url, init) => {
        calls++;
        assert.equal(init?.redirect, 'manual');
        // A redirect must outrank structured authentication categories too.
        const body = status === 304 ? null : JSON.stringify({ error: {
          type: 'authentication_error', status: 'UNAUTHENTICATED', message: 'synthetic-private-error',
        } });
        return new Response(body, { status, headers: { location: 'https://target.test/private' } });
      });
      await assert.rejects(call(provider, lane), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.subkind, 'ServerError', `HTTP ${status}`);
        assert.equal(error.data.statusCode, status);
        assert.equal(error.data.upstream?.status, status);
        assert.equal(error.data.invalidResponse, undefined);
        assert.equal(compiledPublicError(error).status, 502);
        return true;
      });
      assert.equal(calls, 1, 'no SDK retry or redirect follow');
    }
  });
}

for (const reason of ['API_KEY_INVALID', 'API_KEY_EXPIRED']) for (const lane of ['invoke', 'streamEvents']) {
  test(`Google credential reasons ${reason} ${lane}: redirects retain metadata without a credential marker; real 400 keeps it`, async () => {
    for (const status of [300, 302, 307, 308, 399, 400]) {
      let calls = 0;
      const body = JSON.stringify({ error: { code: status, status: 'INVALID_ARGUMENT', message: 'synthetic-private-credential-detail',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }] } });
      const provider = google({ apiKey: 'synthetic-redirect-key', fetch: async (_url, init) => {
        calls++;
        assert.equal(init?.redirect, 'manual');
        return new Response(body, { status, headers: { location: 'https://target.test/private', 'retry-after': '2' } });
      } });
      await assert.rejects(call(provider, lane), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.subkind, status === 400 ? 'BadRequest' : 'ServerError');
        assert.equal(error.data.statusCode, status);
        assert.equal(error.data.providerType, 'INVALID_ARGUMENT');
        assert.equal(error.data.retryAfterMs, 2_000);
        assert.equal(error.data.invalidResponse, undefined);
        assert.equal(error.data.upstream?.status, status);
        assert.equal(error.data.upstream?.body, body);
        assert.equal(error.data.credentialFault, status === 400 ? true : undefined);
        assert.equal(compiledPublicError(error).code, status === 400 ? 'provider_configuration_error' : 'invalid_upstream_response');
        return true;
      });
      assert.equal(calls, 1);
    }
  });
}

test('redirect and ordinary server-failure outcomes survive OTLP ingest and the stored-record contract without a database', async () => {
  for (const statusCode of [300, 302, 307, 308, 399, 500, 503]) {
    const mapped = compiledPublicError(new ProviderError({ kind: 'Provider', subkind: 'ServerError', statusCode,
      provider: 'fixture', model: 'fixture', message: 'private-redirect-detail' }));
    let accepted = 0;
    const warnings: unknown[] = [];
    const recorder = createObservabilityRecorder({ warn: (_message, error) => warnings.push(error), otelDrains: [{
      export(payload, record) {
        assert.ok(record !== undefined);
        const parsed = otelCallExportsFromPayload(payload);
        assert.equal(parsed.spans, 1, 'the closed OTLP code/status vocabulary must accept the outcome');
        for (const stored of [toStoredRecord(record, { masterCapture: false }), toStoredRecord(parsed.calls[0]!, { masterCapture: false })]) {
          assertStoredCallShape(stored);
          assert.equal(stored.error?.httpStatus, statusCode < 400 ? 502 : 503);
          assert.equal(stored.error?.code, statusCode < 400 ? 'invalid_upstream_response' : 'provider_unavailable');
          assert.doesNotMatch(JSON.stringify(stored), /private-redirect-detail/u);
          accepted++;
        }
      },
    }] });
    await recorder.recordGatewayRequestOutcome?.({ endpoint: 'direct', traceEnabled: true }, {
      kind: 'gateway_request_outcome', requestId: 'redirect-outcome', trajectoryId: 'redirect-outcome', endpoint: 'direct',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:00.010Z',
      status: mapped.status, code: mapped.code, type: 'compiled_gateway',
    });
    assert.deepEqual(warnings, []);
    assert.equal(accepted, 2);
  }
});

for (const client of clients) for (const lane of ['invoke', 'streamEvents']) {
  test(`${client.name} ${lane}: redirect body collisions and nonredirect controls`, async () => {
    const cases: readonly [number, string, string, ProviderErrorSubkind, number][] = [
      [307, 'permission_error', 'PERMISSION_DENIED', 'ServerError', 502],
      [308, 'rate_limit_error', 'RESOURCE_EXHAUSTED', 'ServerError', 502],
      [302, 'invalid_request_error', 'INVALID_ARGUMENT', 'ServerError', 502],
      [303, 'overloaded_error', 'UNAVAILABLE', 'ServerError', 502],
      [400, '', '', 'ContextWindowExceeded', 422],
      [401, '', '', 'Authentication', 502],
      [403, '', '', 'PermissionDenied', 502],
      [429, '', '', 'RateLimit', 429],
      [500, '', '', 'ServerError', 503],
      [503, '', '', 'ServiceUnavailable', 503],
    ];
    // Anthropic refines an HTTP 400 from its prose only under a reviewed
    // structured error type, so the untyped 400 above stays a bad request.
    const own = client.name === 'Anthropic SDK'
      ? cases.map((row): typeof row => (row[0] === 400 ? [400, '', '', 'BadRequest', 400] : row))
      : cases;
    for (const [status, type, bodyStatus, subkind, httpStatus] of own) {
      const provider = client.create(async () => Response.json({ error: { type, status: bodyStatus, message: 'maximum context length; prompt is too long; input token count exceeds the maximum' } }, { status }));
      await assert.rejects(call(provider, lane), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.statusCode, status);
        assert.equal(error.data.subkind, subkind, `HTTP ${status}`);
        assert.equal(compiledPublicError(error).status, httpStatus);
        return true;
      });
    }
    // Structured categories still outrank HTTP outside the redirect range.
    if (client.name === 'Anthropic SDK' || client.name === 'Google') {
      const provider = client.create(async () => Response.json({ error: { type: 'rate_limit_error', status: 'RESOURCE_EXHAUSTED', message: 'limited' } }, { status: 400 }));
      await assert.rejects(call(provider, lane), (error: unknown) => error instanceof ProviderError && error.data.subkind === 'RateLimit' && error.data.statusCode === 400);
    }
  });
}
