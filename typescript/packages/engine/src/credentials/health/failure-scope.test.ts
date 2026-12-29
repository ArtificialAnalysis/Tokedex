import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { RouterErrorData } from '@tokedex/core';
import { keyFailureScope, type KeyFailureScope } from './failure-scope.js';
import { KEY_COOLDOWN_POLICY } from './key-cooldown-policy.js';

it('scopes a failure to the key that sent it: its slot, its route, a rate limit, or nothing', () => {
  const provider = { kind: 'Provider' as const, provider: 'fixture', model: 'm', message: 'fixture' };
  const cases: readonly (readonly [string, RouterErrorData, KeyFailureScope | undefined])[] = [
    ['authentication status', { ...provider, subkind: 'BadRequest', statusCode: 401 }, 'slot'],
    ['authentication class', { ...provider, subkind: 'Authentication' }, 'slot'],
    ['billing refusal', { ...provider, subkind: 'BadRequest', statusCode: 402 }, 'slot'],
    ['account state refusal', { ...provider, subkind: 'BadRequest', statusCode: 412 }, 'slot'],
    ['permission status', { ...provider, subkind: 'BadRequest', statusCode: 403 }, 'route'],
    ['permission class', { ...provider, subkind: 'PermissionDenied' }, 'route'],
    ['rate limit class', { ...provider, subkind: 'RateLimit' }, 'rate-limit'],
    ['rate limit class with a retry-after', { ...provider, subkind: 'RateLimit', retryAfterMs: 1 }, 'rate-limit'],
    // The marker wins over any status and over the client's own class.
    ['marker on a permission status', { ...provider, subkind: 'PermissionDenied', statusCode: 403, credentialFault: true }, 'slot'],
    ['marker on a rate limit', { ...provider, subkind: 'RateLimit', credentialFault: true }, 'slot'],
    ['marker on a server error', { ...provider, subkind: 'ServerError', statusCode: 500, credentialFault: true }, 'slot'],
    // A malformed response says nothing about the key, whatever it looks like.
    ['malformed authentication failure', { ...provider, subkind: 'Authentication', statusCode: 401, invalidResponse: true }, undefined],
    ['malformed rate limit', { ...provider, subkind: 'RateLimit', retryAfterMs: 1, invalidResponse: true }, undefined],
    ['malformed marked failure', { ...provider, subkind: 'ServerError', credentialFault: true, invalidResponse: true }, undefined],
    ['server error', { ...provider, subkind: 'ServerError', statusCode: 500 }, undefined],
    ['unavailable', { ...provider, subkind: 'ServiceUnavailable', statusCode: 503 }, undefined],
    ['caller error', { ...provider, subkind: 'BadRequest', statusCode: 400 }, undefined],
    ['timeout', { kind: 'Network', subkind: 'Timeout', provider: 'fixture', model: 'm', message: 'fixture' }, undefined],
    ['transport error', { kind: 'Network', subkind: 'Other', provider: 'fixture', model: 'm', message: 'fixture' }, undefined],
    ['abort', { kind: 'Network', subkind: 'Abort', provider: 'fixture', model: 'm', message: 'fixture' }, undefined],
    ['configuration error', { kind: 'Configuration', subkind: 'ProviderAuthorBug', message: 'fixture' }, undefined],
  ];
  for (const [name, data, scope] of cases) assert.equal(keyFailureScope(data), scope, name);
});

it('names the key cooldown policy once, as frozen positive durations whose cap is not below the first step', () => {
  assert.ok(Object.isFrozen(KEY_COOLDOWN_POLICY));
  for (const value of Object.values(KEY_COOLDOWN_POLICY)) assert.ok(Number.isSafeInteger(value) && value > 0);
  assert.ok(KEY_COOLDOWN_POLICY.refusalStepFactor > 1);
  assert.ok(KEY_COOLDOWN_POLICY.refusalStepCapMs >= KEY_COOLDOWN_POLICY.refusalStepMs);
});

it('pins the ruled key cooldown policy: five minutes, doubled up to one hour, and a retry-after honoured for at most five minutes', () => {
  assert.deepEqual({ ...KEY_COOLDOWN_POLICY }, { refusalStepMs: 300_000, refusalStepFactor: 2, refusalStepCapMs: 3_600_000, retryAfterCapMs: 300_000 });
});
