import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { ProviderError, upstreamErrorBody, type AttemptData, type ProviderErrorData, type RouterErrorData } from '@tokedex/core';
import { FidelityError } from '@tokedex/core/ir';

import {
  CODE_BY_KIND,
  GatewayError,
  OPENAI_ERROR_TYPE_BY_KIND,
  STATUS_BY_KIND,
  isProviderAccountRefusal,
  canFailOver404,
  isUnsupportedRequest,
  providerRequestRejection,
  refusedRequestFields,
  representativeFailureAttempt,
} from './errors.js';

// A translator refusing the caller's request surfaces from core as a
// `Configuration` error (single route) or folded into `AllRoutesFailed`
// (multi-route). Both must read as a client error at the HTTP edge.

const refusal: RouterErrorData = { kind: 'Configuration', subkind: 'UnsupportedRequest', message: 'no carrier' };
const misconfig: RouterErrorData = { kind: 'Configuration', subkind: 'InvalidConfig', message: 'empty apiKey' };

function attempt(error: RouterErrorData): AttemptData {
  return { route: { provider: 'p', model: 'm' }, error, durationMs: 1, startedAt: '2026-01-01T00:00:00.000Z' };
}

describe('isUnsupportedRequest', () => {
  it('is true for a translator refusal and false for operator misconfiguration', () => {
    assert.equal(isUnsupportedRequest(refusal), true);
    assert.equal(isUnsupportedRequest(misconfig), false);
  });

  it('is true for AllRoutesFailed only when every attempt was such a refusal', () => {
    assert.equal(
      isUnsupportedRequest({ kind: 'AllRoutesFailed', attempts: [attempt(refusal), attempt(refusal)], message: 'x' }),
      true
    );
    assert.equal(
      isUnsupportedRequest({ kind: 'AllRoutesFailed', attempts: [attempt(refusal), attempt(misconfig)], message: 'x' }),
      false
    );
    assert.equal(isUnsupportedRequest({ kind: 'AllRoutesFailed', attempts: [], message: 'x' }), false);
  });
});

describe('isProviderAccountRefusal', () => {
  const account = (extra: Partial<ProviderErrorData>): ProviderErrorData => ({ kind: 'Provider', subkind: 'BadRequest', provider: 'p', model: 'm', message: 'm', statusCode: 402, ...extra });
  it('is an account the provider will not serve (402, 412), never a malformed answer or a rejected credential', () => {
    assert.equal(isProviderAccountRefusal(account({})), true);
    assert.equal(isProviderAccountRefusal(account({ statusCode: 412 })), true);
    assert.equal(isProviderAccountRefusal(account({ statusCode: 400 })), false);
    assert.equal(isProviderAccountRefusal(account({ invalidResponse: true })), false);
    assert.equal(isProviderAccountRefusal(account({ credentialFault: true })), false);
  });
});

describe('representativeFailureAttempt', () => {

  it('keeps the last non-refusal so a late translator refusal cannot mask an outage', () => {
    const unavailable = attempt({
      kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'p', model: 'm', statusCode: 503, message: 'down',
    });
    const refusalAfterOutage = attempt(refusal);
    assert.equal(
      representativeFailureAttempt({ kind: 'AllRoutesFailed', attempts: [unavailable, refusalAfterOutage], message: 'x' }),
      unavailable,
    );
  });
});

describe('gateway write conflicts', () => {
  it('has one 409/OpenAI-shaped taxonomy for a refused durable write', () => {
    const error = new GatewayError('Conflict', 'stale write');
    assert.equal(error.kind, 'Conflict');
    assert.equal(error.status, 409);
    assert.equal(error.code, 'write_conflict');
    assert.equal(error.openAiType, 'invalid_request_error');
    assert.equal(STATUS_BY_KIND.Conflict, error.status);
    assert.equal(CODE_BY_KIND.Conflict, error.code);
    assert.equal(OPENAI_ERROR_TYPE_BY_KIND.Conflict, error.openAiType);
  });
});

describe('providerRequestRejection', () => {
  const body = (error: Record<string, unknown>) => upstreamErrorBody(400, JSON.stringify({ error }));
  const provider = (overrides: Partial<ProviderErrorData>): ProviderErrorData => ({
    kind: 'Provider', subkind: 'BadRequest', provider: 'openai', model: 'native', statusCode: 400, message: 'untrusted',
    upstream: body({ message: 'temperature is pinned', param: 'temperature', code: 'unsupported_value' }),
    ...overrides,
  });

  it('carries the scrubbed upstream message with identifier-shaped param and code', () => {
    assert.deepEqual(providerRequestRejection(new ProviderError(provider({}))), {
      message: 'temperature is pinned', param: 'temperature', code: 'unsupported_value',
    });
    assert.deepEqual(
      providerRequestRejection(new ProviderError(provider({ upstream: body({ message: 'bad', param: 'not an identifier', code: 7 }) }))),
      { message: 'bad' },
    );
  });

  it('explains how to continue after Anthropic rejects a signed thinking block', () => {
    const message = 'messages.5.content.0: Invalid `signature` in `thinking` block';
    const invalidThinking = { providerType: 'invalid_request_error', upstream: body({ message }) };
    const rejection = providerRequestRejection(new ProviderError(provider({ ...invalidThinking, provider: 'anthropic' })));
    assert.match(rejection?.message ?? '', /Start a new session after switching providers or models/);
    assert.equal(providerRequestRejection(new ProviderError(provider(invalidThinking)))?.message, message);
  });

  it('replaces unsupported prefix mismatch advice regardless of the Messages host', () => {
    const message = 'The signed context changed. Set thinking.block_binding.prefix_mismatch_behavior to drop_block.';
    const rejection = providerRequestRejection(new ProviderError(provider({
      provider: 'messages-host', providerType: 'invalid_request_error', upstream: body({ message }),
    })));
    assert.match(rejection!.message, /same tools, model and provider/);
    assert.match(rejection!.message, /plain text/);
    assert.doesNotMatch(rejection!.message, /block_binding|drop_block/);
  });

  it('never carries credential, rate-limit, server or invalid-response failures', () => {
    for (const overrides of [
      { subkind: 'Authentication', statusCode: 401 },
      { statusCode: 403 },
      { credentialFault: true },
      { subkind: 'RateLimit', statusCode: 429 },
      { subkind: 'ServerError', statusCode: 500 },
      { invalidResponse: true },
      { subkind: 'ContentRisk' },
      { upstream: undefined },
      { statusCode: 404, upstream: body({ message: 'The model `native-internal` does not exist', code: 'model_not_found' }) },
      { statusCode: 402 },
      { statusCode: undefined },
      { upstream: body({ message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' }) },
    ] as const) {
      assert.equal(providerRequestRejection(new ProviderError(provider(overrides as Partial<ProviderErrorData>))), undefined, JSON.stringify(overrides));
    }
  });
});

describe('providerRequestRejection operator faults', () => {
  it('withholds a Google FAILED_PRECONDITION whose body was truncated past parsing', () => {
    const upstream = upstreamErrorBody(400, JSON.stringify({ error: {
      code: 400, message: 'Billing is not enabled for this project.', status: 'FAILED_PRECONDITION', details: [{ note: 'x'.repeat(2_500) }],
    } }));
    assert.throws(() => JSON.parse(upstream.body ?? ''));
    assert.equal(upstream.message, 'Billing is not enabled for this project.');
    const error = new ProviderError({
      kind: 'Provider', subkind: 'BadRequest', provider: 'google', model: 'native', statusCode: 400, message: 'untrusted',
      providerType: 'FAILED_PRECONDITION', upstream,
    });
    assert.equal(providerRequestRejection(error), undefined);
  });
});

describe('refusedRequestFields', () => {
  it('names the fields an unavailable continuation target could not encode', () => {
    assert.deepEqual(refusedRequestFields(new FidelityError([{
      code: 'router.continuation.affinity_unavailable', path: '$.input[3]', relatedPaths: ['$.input[4].encryptedContent'],
      feature: 'provider continuation affinity', fidelity: 'unsupported',
    }], 'request')), ['$.input[3]', '$.input[4].encryptedContent']);
    assert.deepEqual(refusedRequestFields(new FidelityError([{ path: '$.input[3]', relatedPaths: ['$.other'], feature: 'f', fidelity: 'unsupported' }], 'request')), ['$.input[3]']);
  });

  it('names distinct request paths, bounded', () => {
    assert.deepEqual(refusedRequestFields(new FidelityError([
      { path: '$.logprobs', feature: 'logprobs', fidelity: 'unsupported' },
      { path: '$.logprobs', feature: 'logprobs', fidelity: 'unsupported' },
      { path: '', feature: 'unnamed', fidelity: 'unsupported' },
    ], 'request')), ['$.logprobs']);
    const long = `$.${'k'.repeat(200)}`;
    assert.deepEqual(refusedRequestFields(new FidelityError([{ path: long, feature: 'f', fidelity: 'unsupported' }], 'request')), [`${long.slice(0, 128)}…`]);
  });
});

describe('model 404 with a provider resource', () => {
  const body = (error: Record<string, unknown>) => upstreamErrorBody(404, JSON.stringify({ error }));
  const error: ProviderErrorData = {
    kind: 'Provider', provider: 'fixture', subkind: 'BadRequest', model: 'native', statusCode: 404, message: 'missing',
    upstream: upstreamErrorBody(404, JSON.stringify({ error: { code: 'model_not_found', message: 'Model not found: native' } })),
  };
  for (const message of ['Model ID "other-2" not found', 'Model not found: double-check the model name', 'Model not found: other-2']) {
    it(`ignores free text in a 404: ${message}`, () => {
      for (const upstream of [upstreamErrorBody(404, message), body({ message }), body({ model: 'native', detail: message })]) {
        assert.equal(canFailOver404({ ...error, upstream }, { model: 'fixture', input: 'hi' }), true);
      }
    });
  }
  it('requires a structured model signal for a 404 on a custom server URL', () => {
    for (const detail of [{}, { message: 'model not found' }, { code: 'ENDPOINT_NOT_FOUND' }]) {
      const data = { ...error, upstream: body(detail) };
      assert.equal(canFailOver404(data, { model: 'fixture', input: 'hi' }, true), false);
      assert.equal(canFailOver404(data, { model: 'fixture', input: 'hi' }), true);
    }
    assert.equal(canFailOver404(error, { model: 'fixture', input: 'hi' }, true), true);
  });
  it('stops on unreadable or malformed JSON 404s', () => {
    for (const text of ['{"error":', 'x'.repeat(65537)]) {
      const upstream = upstreamErrorBody(404, text, [], error.model);
      assert.equal(canFailOver404({ ...error, upstream }, { model: 'fixture', input: 'hi' }), false);
    }
  });
  const metadata = { prompt: 'text', batch: 'text', file_id: 'text', conversation: 'text' };
  const schema = { type: 'object', properties: Object.fromEntries(Object.keys(metadata).map((key) => [key, { type: 'string' }])) };
  for (const callerData of [
    { tools: [{ type: 'function', name: 'run', parameters: schema }] },
    { metadata },
    { text: { format: { type: 'json_schema', name: 'result', schema } } },
  ] as const) {
    it(`moves on with caller-defined properties in ${Object.keys(callerData)[0]}`, () => {
      assert.equal(canFailOver404(error, { model: 'fixture', input: 'hi', ...callerData }), true);
    });
  }
  for (const request of [
    { model: 'ft:fixture:owner:id', input: 'next' },
    { previousResponseId: 'resp_fixture', input: 'next' },
    { input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', source: { type: 'file_id', fileId: 'file_fixture' } }] }] },
    { input: [{ type: 'item_reference', id: 'item_fixture' }] },
    { input: 'next', conversation: 'conv_fixture' },
    { input: 'next', prompt: { id: 'pmpt_fixture' } },
    { input: 'next', providerOptions: { anthropic: { container: { id: 'cntr_fixture' } } } },
    { input: 'next', tools: [{ type: 'image_generation', extensions: { 'openai.responses': { input_image_mask: { file_id: 'file_fixture' } } } }] },
    { input: 'next', tools: [{ type: 'function_shell', config: { environment: { type: 'container_auto', file_ids: ['file_fixture'] } } }] },
    { input: 'next', extensions: { 'anthropic.messages': { container: 'cntr_fixture' } } },
    { input: 'next', providerOptions: { other: { anthropic: { container: 'cntr_fixture' } } } },
    { input: 'next', providerOptions: { google: { cachedContent: 'cachedContents/fixture' } } },
    { input: 'next', providerOptions: { other: { google: { cachedContent: 'cachedContents/fixture' } } } },
    { input: 'next', extensions: { 'google.gemini': { cachedContent: 'cachedContents/fixture' } } },
    { input: 'next', providerOptions: { anthropic: { container: { skills: [{ type: 'custom', skill_id: 'skill_fixture' }] } } } },
    { input: 'next', tools: [{ type: 'code_interpreter', container: { type: 'auto', fileIds: ['file_fixture'] } }] },
    { input: 'next', tools: [{ type: 'file_search', vectorStoreIds: ['vs_fixture'] }] },
    { input: 'next', extensions: { 'openai.responses': { batch_id: 'batch_fixture' } } },
  ] as const) {
    it(`ends the call for ${JSON.stringify(request)}`, () => {
      for (const upstream of [
        error.upstream!, upstreamErrorBody(404, ''),
        body({ type: 'not_found_error', message: 'File `file_fixture` not found.' }),
        body({ status: 'NOT_FOUND', message: 'Not found: cached content metadata for 1.' }),
      ]) {
        for (const stream of [false, true]) assert.equal(canFailOver404({ ...error, upstream }, { model: 'fixture', stream, ...request }), false);
      }
    });
  }
});
