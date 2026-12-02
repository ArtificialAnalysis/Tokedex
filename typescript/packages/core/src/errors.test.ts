import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  RateLimitError,
  RouterError,
  extractRouterErrorData,
  materializeRouterError,
} from './index.js';
// `isRetryable` / `backoffForAttempt` / `DEFAULT_RETRY_POLICY` are runner
// internals (not re-exported from `@tokedex/core`). Test imports go
// directly to the internal module.
import { isRetryable, backoffForAttempt, DEFAULT_RETRY_POLICY } from './internal/retry.js';
import { errorToData } from './internal/runner-shared.js';

const ROUTER_ERROR_BRAND = Symbol.for('@tokedex/core/router-error.v1');

class ForeignRouterError extends Error {
  readonly data: unknown;

  constructor(data: unknown) {
    super('foreign copy');
    Object.defineProperty(this, ROUTER_ERROR_BRAND, {
      value: true, enumerable: false, writable: false, configurable: false,
    });
    this.data = data;
  }
}

function foreign(data: unknown): Error {
  return new ForeignRouterError(data);
}

it('captures admitted failure fidelity immutably without evaluating malformed optional metadata', () => {
  const base = { kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'fixture', model: 'fixture', message: 'unavailable', statusCode: 503 };
  const decision = { policy: 'best_effort', providerProfileId: 'fixture', fidelity: 'lossy_transform', degradations: [{
    code: 'provider.degradation.fixture', path: '$.tools', action: 'omit', source: 'fixture', feature: 'fixture', reason: 'fixture',
  }] };
  const captured = extractRouterErrorData(foreign({ ...base, admittedFidelity: decision }));
  assert.ok(captured?.kind === 'Provider');
  assert.deepEqual(captured.admittedFidelity, decision);
  assert.ok(Object.isFrozen(captured.admittedFidelity?.degradations[0]));
  decision.degradations[0]!.reason = 'changed';
  assert.equal(captured.admittedFidelity?.degradations[0]?.reason, 'fixture');
  let reads = 0;
  const getter = { get policy() { reads++; throw new Error('getter'); } };
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const proxy = Proxy.revocable({}, {}); proxy.revoke();
  for (const admittedFidelity of [getter, cycle, proxy.proxy, { ...decision, unexpected: 'extra' }]) {
    const data = extractRouterErrorData(foreign({ ...base, admittedFidelity }));
    assert.ok(data?.kind === 'Provider');
    assert.equal(data.statusCode, 503);
    assert.equal(data.admittedFidelity, undefined);
  }
  const data = extractRouterErrorData(foreign(Object.defineProperty({ ...base }, 'admittedFidelity', { get() { reads++; throw new Error('getter'); } })));
  assert.equal(data?.kind, 'Provider');
  assert.equal(reads, 0);
});

function providerData(subkind: 'ServerError' | 'RateLimit' = 'ServerError') {
  return { kind: 'Provider' as const, subkind, provider: 'foreign', model: 'model', message: 'private prose' };
}

describe('materializeRouterError', () => {


  it('RouterError exposes structured `data` for switch-based handling', () => {
    const err = materializeRouterError({
      kind: 'Provider',
      subkind: 'RateLimit',
      provider: 'openai',
      model: 'gpt-4o',
      message: 'slow down',
      statusCode: 429,
      retryAfterMs: 1234,
    });
    assert.ok(err instanceof RateLimitError);
    assert.equal(err.data.kind, 'Provider');
    if (err.data.kind !== 'Provider') throw new Error('type narrow failed');
    assert.equal(err.data.subkind, 'RateLimit');
    assert.equal(err.data.statusCode, 429);
    assert.equal(err.data.retryAfterMs, 1234);
  });
});

describe('extractRouterErrorData', () => {
  it('captures local and separately bundled branded errors without sharing constructors', () => {
    const local = new RouterError(providerData('RateLimit'));
    const externalData = providerData();
    const external = foreign(externalData);
    assert.equal(external instanceof RouterError, false);
    const descriptor = Object.getOwnPropertyDescriptor(local, ROUTER_ERROR_BRAND);
    assert.deepEqual(descriptor, { value: true, writable: false, enumerable: false, configurable: false });
    assert.deepEqual(extractRouterErrorData(local), providerData('RateLimit'));
    const captured = extractRouterErrorData(external);
    assert.deepEqual(captured, providerData());
    assert.ok(Object.isFrozen(captured));
    externalData.subkind = 'RateLimit';
    assert.equal(captured?.kind, 'Provider');
    if (captured?.kind === 'Provider') assert.equal(captured.subkind, 'ServerError');
  });

  it('preserves every closed kind and subkind while keeping opaque fields opaque', () => {
    const data = [
      ...['Authentication', 'PermissionDenied', 'RateLimit', 'ContextWindowExceeded', 'BadRequest', 'ServerError', 'ServiceUnavailable', 'ContentRisk', 'SafetyBlocked'].map((subkind) => ({ kind: 'Provider', subkind, provider: 'p', model: 'm', message: 'x', raw: { circular: null as unknown } })),
      ...['Timeout', 'Abort', 'ConnectionRefused', 'DnsFailure', 'Other'].map((subkind) => ({ kind: 'Network', subkind, provider: 'p', model: 'm', message: 'x', cause: { circular: null as unknown } })),
      ...['ProviderAuthorBug', 'InvalidConfig', 'UnsupportedRequest', 'Other'].map((subkind) => ({ kind: 'Configuration', subkind, message: 'x', cause: { circular: null as unknown } })),
      ...['ToolNotFound', 'NoExecuteCallback', 'ArgValidationFailed', 'ExecuteFailed', 'Other'].map((subkind) => ({ kind: 'ToolExecution', subkind, toolName: 'tool', toolCallId: 'call', message: 'x' })),
      ...['InvalidJson', 'SchemaValidationFailed'].map((subkind) => ({ kind: 'StructuredOutput', subkind, message: 'x' })),
      { kind: 'DocumentInput', subkind: 'InvalidDocument', reason: 'unreachable', message: 'x', cause: { circular: null as unknown } },
    ];
    for (const item of data) {
      const captured = extractRouterErrorData(foreign(item));
      assert.equal(captured?.kind, item.kind);
      if (captured !== undefined && captured.kind !== 'AllRoutesFailed') assert.equal(captured.subkind, item.subkind);
    }
    const allRoutes = {
      kind: 'AllRoutesFailed' as const,
      message: 'all failed',
      attempts: [{ route: { provider: 'p', model: 'm' }, error: providerData(), durationMs: 1, startedAt: '2026-01-01T00:00:00.000Z' }],
    };
    assert.deepEqual(extractRouterErrorData(foreign(allRoutes)), allRoutes);
  });

  it('fails closed for unbranded, malformed, unknown, cyclic, accessor-backed, and revoked records', () => {
    const unbranded = Object.assign(new Error('RouterError'), { name: 'RouterError', data: providerData() });
    assert.equal(extractRouterErrorData(unbranded), undefined);
    const wrongVersion = new Error('RouterError');
    Object.defineProperty(wrongVersion, Symbol.for('@tokedex/core/router-error.v0'), { value: true });
    Object.defineProperty(wrongVersion, 'data', { value: providerData() });
    assert.equal(extractRouterErrorData(wrongVersion), undefined);
    assert.equal(extractRouterErrorData(foreign({ kind: 'Provider', subkind: 'FutureKind', provider: 'p', model: 'm', message: 'x' })), undefined);
    assert.equal(extractRouterErrorData(foreign({ kind: 'Provider', subkind: 'ServerError', provider: 'p', message: 'x' })), undefined);
    const cyclic: { kind: 'AllRoutesFailed'; message: string; attempts: unknown[] } = { kind: 'AllRoutesFailed', message: 'x', attempts: [] };
    cyclic.attempts.push({ route: { provider: 'p', model: 'm' }, error: cyclic, durationMs: 1, startedAt: 'now' });
    assert.equal(extractRouterErrorData(foreign(cyclic)), undefined);
    const accessor = foreign(providerData());
    Object.defineProperty(accessor, 'data', { get: () => { throw new Error('must not run'); } });
    assert.equal(extractRouterErrorData(accessor), undefined);
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    assert.equal(extractRouterErrorData(foreign({ kind: 'AllRoutesFailed', message: 'x', attempts: revoked.proxy })), undefined);
  });

  it('does not let unbranded or malformed branded errors enter retries', () => {
    const errors = [
      Object.assign(new Error('RouterError'), { name: 'RouterError', data: providerData() }),
      foreign({ kind: 'Provider', subkind: 'ServerError', provider: 'p', message: 'x' }),
    ];
    for (const error of errors) {
      const data = errorToData(error, { provider: { name: 'configured-provider' }, model: 'configured-model' } as never);
      assert.deepEqual(data.kind === 'Configuration' ? data.subkind : undefined, 'ProviderAuthorBug');
      assert.equal(isRetryable(data), false);
    }
  });
});

describe('isRetryable', () => {
  it('never retries retained redirects, even with a retryable category or Retry-After', () => {
    for (const subkind of ['RateLimit', 'ServerError', 'ServiceUnavailable'] as const) {
      for (let statusCode = 300; statusCode < 400; statusCode++) {
        assert.equal(isRetryable({ kind: 'Provider', subkind, statusCode, retryAfterMs: 60_000,
          provider: 'p', model: 'm', message: 'retained redirect' }), false);
      }
      for (const statusCode of [299, 400, 499, 500, 503]) {
        assert.equal(isRetryable({ kind: 'Provider', subkind, statusCode,
          provider: 'p', model: 'm', message: 'nonredirect control' }), true);
      }
    }
  });


  it('no on cancellation, terminal provider, configuration, and structured-output errors', () => {
    assert.equal(
      isRetryable({ kind: 'Network', subkind: 'Abort', provider: 'p', model: 'm', message: 'cancelled' }),
      false
    );
    for (const subkind of [
      'Authentication',
      'PermissionDenied',
      'BadRequest',
      'ContextWindowExceeded',
      'ContentRisk',
      'SafetyBlocked',
    ] as const) {
      assert.equal(
        isRetryable({
          kind: 'Provider',
          subkind,
          provider: 'p',
          model: 'm',
          message: 'x',
        }),
        false
      );
    }
    assert.equal(isRetryable({ kind: 'Configuration', subkind: 'Other', message: 'x' }), false);
    assert.equal(
      isRetryable({ kind: 'StructuredOutput', subkind: 'InvalidJson', message: 'x' }),
      false
    );
    assert.equal(
      isRetryable({
        kind: 'Provider',
        subkind: 'ServerError',
        provider: 'p',
        model: 'm',
        message: 'malformed provider response',
        invalidResponse: true,
      }),
      false
    );
  });
});

describe('backoffForAttempt', () => {

  it('honors provider retryAfterMs (capped)', () => {
    const policy = { ...DEFAULT_RETRY_POLICY, jitter: 0 };
    const err = {
      kind: 'Provider' as const,
      subkind: 'RateLimit' as const,
      provider: 'p',
      model: 'm',
      message: 'x',
      retryAfterMs: 5_000,
    };
    assert.equal(backoffForAttempt(policy, 0, err), 5_000);
    assert.equal(backoffForAttempt(policy, 0, { ...err, retryAfterMs: 1_000_000 }), policy.maxBackoffMs);
  });
});
