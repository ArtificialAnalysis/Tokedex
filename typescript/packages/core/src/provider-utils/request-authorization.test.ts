import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ConfigurationError } from '@tokedex/core';
import { FidelityError } from '@tokedex/core/ir';
import { requestAuthorization, staticRequestAuthorizer } from '@tokedex/core/provider-utils';

test('final authorization checks canonical URL and independently trusted origin before reading secrets', async () => {
  for (const url of ['https://other.fixture.invalid/invoke', 'https://trusted.fixture.invalid/models/./invoke', 'https://trusted.fixture.invalid/models/../invoke', 'https://trusted.fixture.invalid/models/%2e/invoke', 'https://trusted.fixture.invalid/models/%252e/invoke']) {
    const safe = url.includes('%252e');
    let reads = 0;
    let authorizations = 0;
    const authorize = staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { reads++; return 'synthetic-key'; });
    const scope = requestAuthorization((request, context) => { authorizations++; return authorize(request, context); }, 'https://trusted.fixture.invalid');
    const headers = () => scope.headers({ method: 'POST', url, headers: { 'content-type': 'application/json' }, body: '{}' }, new AbortController().signal);
    if (safe) assert.equal((await headers())['authorization'], 'Bearer synthetic-key');
    else await assert.rejects(headers, ConfigurationError);
    assert.equal(reads, safe ? 1 : 0);
    assert.equal(authorizations, safe ? 1 : 0);
  }
});

test('authorization sensitivity includes only configured, explicit and added or changed header values', async () => {
  const scope = requestAuthorization(async (_request, context) => {
    context.registerSensitiveValues('explicit-synthetic-secret');
    return { 'content-type': 'application/json', 'Anthropic-Version': '2023-06-01', 'X-Changed': 'changed-synthetic-secret', 'X-New': 'added-synthetic-secret' };
  }, 'https://trusted.fixture.invalid', ['configured-synthetic-secret', 'slot-synthetic-value']);
  await scope.headers({ method: 'POST', url: 'https://trusted.fixture.invalid/invoke', body: '{}',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-changed': 'ordinary-old-value' },
  }, new AbortController().signal);
  assert.deepEqual(new Set(scope.secrets), new Set(['configured-synthetic-secret', 'slot-synthetic-value', 'explicit-synthetic-secret', 'changed-synthetic-secret', 'added-synthetic-secret']));
});

test('bearer authorization replaces lowercase caller authorization rather than appending another spelling', async () => {
  const key = 'SYNTHETIC_BEARER_KEY_DO_NOT_USE_0123456789';
  const scope = requestAuthorization(staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => key), 'https://trusted.fixture.invalid');
  const original = { authorization: 'caller-owned-value', 'content-type': 'application/json' };
  const headers = await scope.headers({ method: 'POST', url: 'https://trusted.fixture.invalid/invoke', body: '{}', headers: original }, new AbortController().signal);
  assert.deepEqual(headers, { 'content-type': 'application/json', Authorization: `Bearer ${key}` });
  assert.equal(new Headers(headers).get('authorization'), `Bearer ${key}`);
  assert.equal(original.authorization, 'caller-owned-value');
  assert.deepEqual(new Set(scope.secrets), new Set([key, `Bearer ${key}`]));
});

test('an authorizer refusing the request for its content stays a request fidelity refusal; other failures stay configuration errors', async () => {
  const request = { method: 'POST', url: 'https://trusted.fixture.invalid/v1', headers: {}, body: '{}' };
  const refusal = new FidelityError([{ path: '$.contents[0]', feature: 'fixture state', fidelity: 'unsupported' }], 'request');
  await assert.rejects(requestAuthorization(async () => { throw refusal; }, 'https://trusted.fixture.invalid').headers(request, new AbortController().signal), (error) => error === refusal);
  const responsePhase = new FidelityError([{ path: '$', feature: 'fixture state', fidelity: 'unsupported' }], 'response');
  await assert.rejects(requestAuthorization(async () => { throw responsePhase; }, 'https://trusted.fixture.invalid').headers(request, new AbortController().signal), ConfigurationError);
  await assert.rejects(requestAuthorization(async () => { throw new Error('fixture failure'); }, 'https://trusted.fixture.invalid').headers(request, new AbortController().signal), ConfigurationError);
});

test('a JSON document in a static key slot is refused before it becomes a header', async () => {
  for (const value of ['{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"pod"}', ' \n{"type":"service_account"}']) {
    const scope = requestAuthorization(staticRequestAuthorizer({ type: 'api-key', header: 'x-api-key' }, () => value), 'https://trusted.fixture.invalid');
    await assert.rejects(scope.headers({ method: 'POST', url: 'https://trusted.fixture.invalid/v1', headers: {}, body: '{}' }, new AbortController().signal),
      (error) => error instanceof ConfigurationError && !error.message.includes('fixture') && !error.message.includes('service_account'));
  }
});
