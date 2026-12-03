import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AllRoutesFailedError, NetworkError, ProviderError, createRouter, defineProvider, respond, streamResponse } from '@tokedex/core';
import { CompiledFidelityRefusal, CompiledGroupError, CompiledProviderConfinementError, CompiledProviderExcludedError, GatewayError, PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL, PublicToolTurnTooLargeError, ResponseContinuationBoundsError, ResponseContinuationInputTooLargeError, STORED_RESPONSE_TOO_LARGE_REFUSAL, STORED_TURN_TOO_LARGE_REFUSAL } from '@tokedex/engine';
import { CanonicalValidationError, FidelityError, markCandidateLocalRefusal, RequestBoundsError, type FidelityDecision } from '@tokedex/core/ir';
import { CompiledInputError, compiledAnthropicErrorType, compiledErrorCause, compiledFailureMetadata, compiledOpenAiErrorType, compiledPublicError } from './errors.js';
import { qualificationFailureReason } from './custom-model-qualification.js';
import { LimitRefusal } from '../limits/port.js';

const SENTINEL = 'provider-secret-sentinel-must-not-escape';
const ROUTER_ERROR_BRAND = Symbol.for('@tokedex/core/router-error.v1');

function foreignRouterError(data: unknown): Error {
  const error = new Error('foreign bundle error');
  Object.defineProperty(error, ROUTER_ERROR_BRAND, { value: true, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(error, 'data', { value: data, enumerable: true, writable: true, configurable: true });
  return error;
}

describe('compiled gateway public errors', () => {
  it('maps only typed key and policy provider confinement to source-aware permission denials', () => {
    for (const source of ['key', 'org', 'guardrail', 'rules']) {
      const error = compiledPublicError(new CompiledProviderConfinementError(source));
      assert.equal(error.status, 403);
      assert.equal(error.code, 'permission_denied');
      assert.equal(error.param, 'model');
      assert.ok(error.message.endsWith(`(${source})`));
    }
    assert.equal(compiledPublicError(Object.assign(new Error('provider limit: key'), { source: 'key', code: 'router.provider.confined' })).status, 500);
    assert.equal(compiledPublicError(new GatewayError('Unauthorized', 'provider limit: key')).status, 401);
    const credential = compiledPublicError(new ProviderError({ kind: 'Provider', subkind: 'BadRequest', provider: 'fixture-provider', model: 'fixture-model', message: 'provider limit: key', statusCode: 403, credentialFault: true }));
    assert.deepEqual([credential.status, credential.code], [502, 'provider_configuration_error']);
  });



  it('qualification diagnostics distinguish typed upstream HTTP from local statuses, timeouts and cancellation without text', () => {
    const signal = new AbortController().signal;
    for (const [status, expected] of [[401, 'upstream_auth'], [403, 'upstream_auth'], [404, 'upstream_not_found'], [429, 'upstream_rate_limited'], [500, 'upstream_error'], [503, 'upstream_error']] as const) {
      const cause = new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: SENTINEL, model: SENTINEL, message: SENTINEL, statusCode: status, upstream: { status, body: SENTINEL }, requestId: SENTINEL });
      for (const gatewayStatus of [502, 200]) {
        const metadata = compiledFailureMetadata(cause, gatewayStatus, 'router-request');
        assert.deepEqual(metadata, { gatewayStatus, requestId: 'router-request', upstreamStatus: status });
        assert.equal(qualificationFailureReason(undefined, signal, metadata), expected);
        assert.doesNotMatch(JSON.stringify(metadata), new RegExp(SENTINEL));
      }
      const local = compiledFailureMetadata(new GatewayError('BadRequest', SENTINEL), status, 'router-request');
      assert.equal(qualificationFailureReason(undefined, signal, local), 'incompatible', `gateway ${status} is not upstream ${status}`);
    }
    const network = new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: SENTINEL, model: SENTINEL, message: SENTINEL });
    assert.equal(qualificationFailureReason(undefined, signal, compiledFailureMetadata(network, 504, 'router-request')), 'timeout');
    const timeout = new AbortController(); timeout.abort(new DOMException(SENTINEL, 'TimeoutError'));
    assert.equal(qualificationFailureReason(undefined, timeout.signal), 'timeout');
    const cancelled = new AbortController(); cancelled.abort();
    assert.equal(qualificationFailureReason(network, cancelled.signal), 'cancelled');
    const invalid = new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: SENTINEL, model: SENTINEL, message: SENTINEL, invalidResponse: true });
    assert.equal(qualificationFailureReason(undefined, signal, compiledFailureMetadata(invalid, 200, 'router-request')), 'protocol_mismatch');
    const cap = new LimitRefusal('budget_exceeded', SENTINEL, { scopeKind: 'key', window: 'total' });
    assert.equal(qualificationFailureReason(undefined, signal, compiledFailureMetadata(cap, 402, 'router-request')), 'cap_exceeded');
    const rate = new LimitRefusal('rate_limited', SENTINEL);
    assert.equal(qualificationFailureReason(undefined, signal, compiledFailureMetadata(rate, 429, 'router-request')), 'incompatible', 'local rate limiting is not upstream rate limiting');
  });

  it('refuses a call whose every provider is off in the key\'s workspace as the key not being authorized, never as an unsupported request', () => {
    const mapped = compiledPublicError(new CompiledProviderExcludedError());
    assert.deepEqual([mapped.status, mapped.code], [403, 'permission_denied']);
    assert.match(mapped.message, /providers are turned off in the key's workspace/u);
  });


  it('names the request id in a configuration error, and only there', () => {
    const configuration = compiledPublicError(new GatewayError('Configuration', 'private'), { requestId: 'req-1' });
    assert.deepEqual([configuration.status, configuration.code], [500, 'configuration_error']);
    assert.match(configuration.message, /operator must fix the gateway configuration \(request id req-1\)$/u);
    assert.equal(compiledPublicError(new TypeError('private'), { requestId: 'req-1' }).message, 'internal server error');
  });

  it('words a record overflow by when it was found and what the caller can change', () => {
    for (const [error, message] of [
      [new ResponseContinuationInputTooLargeError(), STORED_TURN_TOO_LARGE_REFUSAL],
      [new ResponseContinuationBoundsError(), STORED_RESPONSE_TOO_LARGE_REFUSAL],
      [new PublicToolTurnTooLargeError(), PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL],
    ] as const) {
      const mapped = compiledPublicError(error);
      assert.equal(mapped.status, 413, error.name);
      assert.equal(mapped.code, 'continuation_too_large', error.name);
      assert.equal(mapped.message, message, error.name);
    }
    assert.match(STORED_RESPONSE_TOO_LARGE_REFUSAL, /store: false/u);
    assert.doesNotMatch(PUBLIC_TOOL_TURN_TOO_LARGE_REFUSAL, /store: false|previous_response_id/u);
  });

  it('bounds and sanitizes decoder detail including its ellipsis', () => {
    for (const length of [0, 1, 511, 512, 513, 100_000]) {
      const error = new CompiledInputError('InvalidBody', 'x'.repeat(length));
      assert.equal(error.detail?.length ?? 0, Math.min(length, 512));
      assert.equal(error.detail?.endsWith('…') ?? false, length > 512);
      assert.equal(compiledPublicError(error).status, 400);
    }
    for (const [detail, expected] of [
      ['x'.repeat(510) + '😀suffix', 'x'.repeat(510) + '…'],
      ['x'.repeat(509) + '😀suffix', 'x'.repeat(509) + '😀…'],
      ['x'.repeat(510) + '😀', 'x'.repeat(510) + '😀'],
      ['x'.repeat(511) + '😀suffix', 'x'.repeat(511) + '…'],
      ['\u{e0001}' + 'x'.repeat(509) + '😀suffix', ' ' + 'x'.repeat(509) + '…'],
    ]) {
      const error = compiledPublicError(new CompiledInputError('InvalidBody', detail));
      assert.equal(error.status, 400);
      assert.equal(error.message, `invalid request body: ${expected}`);
    }
    assert.equal(new CompiledInputError('InvalidBody', 'a\n\u0000\u001b\u007f\u202eb').detail, 'a     b');
    assert.equal(new CompiledInputError('InvalidBody', '\n\u0000').detail, undefined);
  });


  it('maps only request bounds to a client error that names the path and the limit', () => {
    const refusal = compiledPublicError(new RequestBoundsError('$.input', 'total', 100_000));
    assert.deepEqual([refusal.status, refusal.code, refusal.message], [400, 'invalid_request',
      '$.input: brings the request past 100000 list items in all, including any conversation history restored for this request']);
    const internal = compiledPublicError(new CanonicalValidationError('$.output', SENTINEL));
    assert.equal(internal.status, 500);
    assert.doesNotMatch(JSON.stringify(internal), new RegExp(SENTINEL));
  });

  for (const stream of [false, true]) for (const boundary of ['admission', 'session'] as const) it(`local nested aggregate cannot disclose fidelity: stream=${stream}, boundary=${boundary}`, async () => {
    let calls = 0;
    const provider = defineProvider({ name: 'fixture', capabilities: [],
      async chat() { calls++; throw new Error('unexpected'); },
      async invoke() { calls++; throw new Error('unexpected'); },
      async *streamEvents() { calls++; throw new Error('unexpected'); },
    });
    const leaf = new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'fixture', model: 'fixture', message: 'cached failure', statusCode: 503,
      admittedFidelity: { policy: 'best_effort', providerProfileId: 'forged', fidelity: 'native', degradations: [] } });
    const aggregate = (error: AllRoutesFailedError['data']['attempts'][number]['error']) => new AllRoutesFailedError({ kind: 'AllRoutesFailed', message: 'local aggregate', attempts: [{ route: { provider: 'fixture', model: 'fixture' }, error, durationMs: 0, startedAt: 'fixture' }] });
    const veto = aggregate(aggregate(leaf.data).data);
    const fail = (): never => { throw veto; };
    const options = boundary === 'admission' ? { admitFidelity: fail } : { continuationSession: { beginAttempt: fail } };
    const router = createRouter({ routes: [{ provider, model: 'fixture' }] });
    await assert.rejects(async () => {
      if (stream) for await (const _event of streamResponse(router, { model: 'public', input: 'hello' }, options)) assert.fail('unexpected');
      else await respond(router, { model: 'public', input: 'hello' }, options);
    }, (error: unknown) => {
      const mapped = compiledPublicError(error);
      assert.equal(mapped.status, 503);
      assert.equal(mapped.headers?.['x-tokedex-fidelity-policy'], undefined);
      assert.equal(mapped.headers?.['x-tokedex-fidelity-v1'], undefined);
      return true;
    });
    assert.equal(calls, 0);
  });

  for (const stream of [false, true]) it(`maps an executed upstream failure unchanged after a late candidate-local refusal: stream=${stream}`, async () => {
    const calls: string[] = [];
    const decisions: FidelityDecision[] = [];
    const client = (name: string) => defineProvider({ name, capabilities: [],
      profile: { id: name, provider: name, dialect: 'fixture', capabilities: {},
        usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' } },
      async chat() { throw new Error('unused'); },
      async invoke() { return fail(); }, async *streamEvents() { fail(); },
    });
    let candidate = 0;
    const fail = (): never => {
      if (candidate === 2) throw markCandidateLocalRefusal(new FidelityError([{ path: '$.input', feature: 'fixture', fidelity: 'unsupported' }], 'request'));
      calls.push('A');
      throw new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'A', model: 'A', message: 'upstream unavailable' });
    };
    const router = createRouter({ routes: ['A', 'B'].map((name) => ({ provider: client(name), model: name })), retries: { maxAttempts: 1 } });
    const options = { admitFidelity(decision: FidelityDecision): FidelityDecision {
      candidate++;
      const admitted = { ...decision, fidelity: 'lossy_transform' as const, degradations: [{
        code: `provider.degradation.${candidate === 1 ? 'x' : 'y'}` as const, path: '$.toolChoice', feature: 'fixture', action: 'forward_unhonoured' as const, source: 'fixture', reason: 'fixture',
      }] };
      decisions.push(admitted);
      return admitted;
    } };
    await assert.rejects(async () => {
      const request = { model: 'public', input: 'hello', fidelity: 'best_effort' as const };
      if (stream) for await (const _event of streamResponse(router, request, options)) assert.fail('no public output');
      else await respond(router, request, options);
    }, (error: unknown) => {
      const mapped = compiledPublicError(error);
      assert.equal(mapped.status, 503);
      assert.deepEqual({ error: { code: mapped.code, message: mapped.message, type: compiledOpenAiErrorType(mapped) } }, {
        error: { code: 'provider_unavailable', message: 'upstream unavailable', type: 'api_error' },
      });
      assert.equal(mapped.headers?.['x-tokedex-fidelity-policy'], 'best_effort');
      const report = JSON.parse(mapped.headers?.['x-tokedex-fidelity-v1'] ?? '{}') as FidelityDecision;
      assert.equal(report.providerProfileId, decisions[0]?.providerProfileId);
      assert.deepEqual(report.degradations.map(({ code }) => code), ['provider.degradation.x']);
      return true;
    });
    assert.deepEqual(calls, ['A']);
    assert.equal(candidate, 2);
  });

  for (const laterRefusal of [false, true]) it(`discloses only the representative failure decision, later refusal=${laterRefusal}`, () => {
    const failure = (id: string, statusCode: number) => ({ kind: 'Provider' as const, subkind: 'ServiceUnavailable' as const,
      provider: id, model: id, message: 'unavailable', statusCode,
      admittedFidelity: { policy: 'best_effort' as const, providerProfileId: id, fidelity: 'lossy_transform' as const, degradations: [{
        code: `provider.degradation.${id}` as const, path: '$.tools', feature: id, action: 'omit' as const, source: id, reason: id,
      }] } });
    const first = failure('a', 503);
    const second = laterRefusal ? { kind: 'Configuration' as const, subkind: 'UnsupportedRequest' as const, message: 'veto' } : failure('b', 503);
    const error = new AllRoutesFailedError({ kind: 'AllRoutesFailed', message: 'failed', attempts: [first, second].map((data) => ({
      route: { provider: 'fixture', model: 'fixture' }, error: data, durationMs: 0, startedAt: 'fixture',
    })) });
    const mapped = compiledPublicError(error);
    assert.equal(mapped.status, 503);
    assert.equal(mapped.message, 'upstream unavailable');
    const report = JSON.parse(mapped.headers?.['x-tokedex-fidelity-v1'] ?? '{}') as { providerProfileId?: string; degradations?: { code: string }[] };
    const expected = laterRefusal ? 'a' : 'b';
    assert.equal(report.providerProfileId, expected);
    assert.deepEqual(report.degradations?.map(({ code }) => code), [`provider.degradation.${expected}`]);
  });

  it('reports typed projection fidelity rejection without leaking issue details', () => {
    const error = new FidelityError([{ path: SENTINEL, feature: 'text replay state', fidelity: 'unsupported' }]);
    const classified = compiledPublicError(error);
    assert.deepEqual(classified, { status: 422, code: 'unsupported', message: 'response cannot be represented without losing required state' });
    assert.equal(compiledOpenAiErrorType(classified), 'invalid_request_error');
    assert.equal(compiledAnthropicErrorType(classified), 'invalid_request_error');
    assert.equal(JSON.stringify(classified).includes(SENTINEL), false);
    const imitation = new Error(SENTINEL);
    imitation.name = 'FidelityError';
    assert.equal(compiledPublicError(imitation).status, 500);
  });
  it('names a closed admission reason without echoing the Engine message', () => {
    const named = compiledPublicError(new CompiledGroupError(`Group ${SENTINEL} admits tools only with reasoning effort none`, {
      kind: 'UnsupportedRequest', publicReason: 'chat-tools-require-effort-none',
    }));
    assert.deepEqual(named, {
      status: 422, code: 'unsupported',
      message: 'tools on this model require reasoning_effort "none" on Chat Completions; use /v1/responses for reasoning with tools',
    });
    assert.equal(JSON.stringify(named).includes(SENTINEL), false);
    assert.deepEqual(compiledPublicError(new CompiledGroupError(SENTINEL, { kind: 'UnsupportedRequest', publicReason: 'reasoning-summary-unadmitted' })), {
      status: 422, code: 'unsupported',
      message: 'reasoning.summary is not supported by this model at the requested fidelity; omit it, send x-tokedex-fidelity-policy: best_effort where the model drops it, or in Codex set model_reasoning_summary = "none"',
    });
    assert.deepEqual(compiledPublicError(new CompiledGroupError(SENTINEL, { kind: 'UnsupportedRequest', publicReason: 'reasoning-summary-value-unadmitted', publicValues: ['auto'] })), {
      status: 422, code: 'unsupported',
      message: 'reasoning.summary on this model accepts only "auto"; send one of those or omit it',
    });
    assert.deepEqual(compiledPublicError(new CompiledGroupError(SENTINEL, { kind: 'UnsupportedRequest', publicReason: 'reasoning-control-unadmitted', publicValues: ['$.reasoning.mode'] })), {
      status: 422, code: 'unsupported',
      message: 'the reasoning control $.reasoning.mode is not supported by this model; omit it',
    });
    assert.equal(compiledPublicError(new CompiledGroupError(SENTINEL, { kind: 'UnsupportedRequest', publicReason: 'reasoning-control-unadmitted' })).message,
      'this reasoning control is not supported by this model; omit it');
    const unnamed = compiledPublicError(new CompiledGroupError(SENTINEL, { kind: 'UnsupportedRequest' }));
    assert.deepEqual(unnamed, { status: 422, code: 'unsupported', message: 'request is not supported' });
    assert.equal(JSON.stringify(unnamed).includes(SENTINEL), false);
  });
  it('adds how to get it served to a fidelity refusal of a degradation best effort would take, and only to that one', () => {
    const issues = [{ code: 'provider.degradation.openai.chat_tools_reasoning_effort_none', path: '$.reasoning.effort', feature: 'reasoning effort with tools', fidelity: 'unsupported' as const, reason: SENTINEL }];
    const named = compiledPublicError(new CompiledFidelityRefusal(issues, 'chat-tools-require-effort-none-or-best-effort'));
    assert.deepEqual(named, {
      status: 422, code: 'unsupported',
      message: 'request cannot be represented by this deployment without losing required state: $.reasoning.effort; tools on this model require reasoning_effort "none" on Chat Completions: send it, send x-tokedex-fidelity-policy: best_effort to have it sent for you, or use /v1/responses for reasoning with tools',
    });
    assert.equal(JSON.stringify(named).includes(SENTINEL), false);
    assert.deepEqual(compiledPublicError(new FidelityError(issues, 'request')), {
      status: 422, code: 'unsupported',
      message: 'request cannot be represented by this deployment without losing required state: $.reasoning.effort',
    });
  });
  it('uses only closed typed classifications and never forwards provider prose', () => {
    const error = new ProviderError({
      kind: 'Provider', subkind: 'ServerError', provider: 'untrusted-provider', model: 'native-model',
      message: SENTINEL,
    });
    const publicError = compiledPublicError(error);
    assert.deepEqual(publicError, { status: 503, code: 'provider_unavailable', message: 'upstream unavailable' });
    assert.equal(JSON.stringify(publicError).includes(SENTINEL), false);
  });


  it('classifies a separately bundled branded representative without provider prose', () => {
    const foreign = foreignRouterError({
      kind: 'AllRoutesFailed', message: SENTINEL, attempts: [{
        route: { provider: 'provider', model: 'model' }, durationMs: 1, startedAt: 'now', error: {
          kind: 'Provider', subkind: 'ServerError', provider: 'provider', model: 'model', message: SENTINEL,
        },
      }],
    });
    const publicError = compiledPublicError(foreign);
    assert.deepEqual(publicError, { status: 503, code: 'provider_unavailable', message: 'upstream unavailable' });
    assert.equal(JSON.stringify(publicError).includes(SENTINEL), false);
  });


  it('uses each dialects closed error vocabulary rather than status-only guessing', () => {
    const rateLimited = compiledPublicError(new GatewayError('RateLimited', SENTINEL));
    const oversized = compiledPublicError(new GatewayError('PayloadTooLarge', SENTINEL));
    const unavailable = compiledPublicError(new GatewayError('ServiceUnavailable', SENTINEL));
    assert.equal(compiledOpenAiErrorType(rateLimited), 'rate_limit_error');
    assert.equal(compiledAnthropicErrorType(rateLimited), 'rate_limit_error');
    assert.equal(compiledAnthropicErrorType(oversized), 'request_too_large');
    assert.equal(compiledOpenAiErrorType(unavailable), 'api_error');
    assert.equal(compiledAnthropicErrorType(unavailable), 'api_error');
  });

});

it('an internal error cause names its first in-repo frame and hashes its top frames without lines, libraries or message', () => {
  const withStack = (message: string, frames: readonly string[]): Error => {
    const error = new TypeError(message);
    error.stack = [`TypeError: ${message}`, ...frames].join('\n');
    return error;
  };
  const frames = (line: number) => [
    `    at assertVisibleTurn (/srv/app/packages/engine/src/continuation/public-tool-replay.ts:${line}:11)`,
    '    at Hono.dispatch (/srv/app/node_modules/hono/dist/hono-base.js:200:5)',
    `    at async restorePublicToolReplay (file:///srv/app/packages/engine/dist/continuation/public-tool-replay.js:${line + 9}:3)`,
    '    at new CompiledToolCustody (/srv/app/packages/engine/src/catalogue/compiled-tool-custody.ts:369:20)',
    '    at serve (/srv/app/packages/gateway/src/compiled/app.ts:1700:7)',
  ];
  const fakeFrame = 'call_x\n    at secretFunction (/srv/secret/leak.ts:1:1)';
  const cause = compiledErrorCause(withStack(fakeFrame, frames(10)));
  assert.equal(cause.causeClass, 'TypeError');
  assert.equal(cause.check, 'public-tool-replay:assertVisibleTurn');
  assert.equal(compiledErrorCause(withStack('other text', frames(99))).fingerprint, cause.fingerprint, 'moved lines and other text group together');
  const reordered = frames(10);
  [reordered[0], reordered[2]] = [reordered[2]!, reordered[0]!];
  assert.notEqual(compiledErrorCause(withStack(fakeFrame, reordered)).fingerprint, cause.fingerprint);
  // Only the top three in-repo frames count: the library frame is skipped, the fifth is not hashed.
  assert.equal(compiledErrorCause(withStack(fakeFrame, frames(10).slice(0, 4))).fingerprint, cause.fingerprint);
  // A stack whose header is not the current message, or that carries text after its frames, yields no foreign frames.
  const changed = withStack(fakeFrame, frames(10));
  changed.message = 'wrapped';
  assert.deepEqual([compiledErrorCause(changed).check, JSON.stringify(compiledErrorCause(changed)).includes('secret')], ['unknown', false]);
  const appended = withStack('outer', ['    at outerFn (/srv/app/packages/gateway/src/x.ts:1:1)', 'Caused by: TypeError: sk-live-SECRET', '    at sk-live-SECRET (/srv/leak.ts:1:1)']);
  assert.equal(compiledErrorCause(appended).fingerprint, compiledErrorCause(withStack('outer', ['    at outerFn (/srv/app/packages/gateway/src/x.ts:1:1)'])).fingerprint);
  const hostile = new TypeError('x');
  Object.defineProperty(hostile, 'message', { get: () => { throw new Error('getter'); } });
  assert.equal(compiledErrorCause(hostile).check, 'unknown', 'an error whose getters throw still yields a cause');
  assert.deepEqual(compiledErrorCause('thrown string'), { causeClass: 'string', check: 'unknown', fingerprint: compiledErrorCause('another').fingerprint });
});
