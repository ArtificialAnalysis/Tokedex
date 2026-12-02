import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AuthenticationError, ConfigurationError, isCredentialFault } from '../errors.js';
import { CredentialExchangeError } from './oauth2-jwt-bearer.js';
import { requestAuthorization } from './request-authorization.js';
import { createRequestAuthorizerRegistry, type AuthProfile, type CredentialCandidate } from './request-authorizers.js';

const TRUSTED = 'https://provider.fixture.invalid';
const REQUEST = Object.freeze({ method: 'POST', url: `${TRUSTED}/v1/invoke`, body: '{}', headers: Object.freeze({ 'content-type': 'application/json' }) });
const SCOPE = Object.freeze({ tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_CREDENTIAL' });
const OAUTH: AuthProfile = Object.freeze({
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://oauth2.fixture.invalid/token',
  scope: 'https://scope.fixture.invalid/auth/fixture', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 30,
});

function counted(value: string, candidateId = 'fixture-candidate'): CredentialCandidate & { reads: number } {
  const candidate = { candidateId, reads: 0, read: () => { candidate.reads++; return value; } };
  return candidate;
}

function context() {
  return { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
}

test('static header kinds authorize as the static authorizer does', async () => {
  const registry = createRequestAuthorizerRegistry({ kinds: ['static-header'] });
  assert.deepEqual(
    await registry.authorizer({ type: 'bearer', header: 'authorization' }, SCOPE, counted('synthetic-bearer'))(REQUEST, context()),
    { 'content-type': 'application/json', authorization: 'Bearer synthetic-bearer' },
  );
  assert.deepEqual(
    await registry.authorizer({ type: 'api-key', header: 'x-fixture-key' }, SCOPE, counted('synthetic-key'))(REQUEST, context()),
    { 'content-type': 'application/json', 'x-fixture-key': 'synthetic-key' },
  );
});

test('a kind the host does not install is unsupported and refused before any read or fetch', () => {
  let fetches = 0;
  const registry = createRequestAuthorizerRegistry({ kinds: ['static-header'], fetch: (async () => { fetches++; return new Response(); }) as typeof fetch });
  const candidate = counted('{}');
  assert.equal(registry.supports({ type: 'bearer' }), true);
  assert.equal(registry.supports({ type: 'api-key' }), true);
  assert.equal(registry.supports(OAUTH), false);
  assert.equal(registry.supports({ type: 'request-signing' }), false);
  assert.throws(() => registry.authorizer(OAUTH, SCOPE, candidate), (error: unknown) =>
    error instanceof ConfigurationError && error.message === 'request authorization kind oauth2-jwt-bearer is not installed on this host');
  assert.throws(() => registry.authorizer({ type: 'request-signing' } as unknown as AuthProfile, SCOPE, candidate), (error: unknown) =>
    error instanceof ConfigurationError && error.message === 'request authorization kind unknown is not installed on this host');
  assert.equal(candidate.reads, 0);
  assert.equal(fetches, 0);
});

test('installing the token exchange requires an injected fetch, and unknown kinds are refused', () => {
  assert.throws(() => createRequestAuthorizerRegistry({ kinds: ['oauth2-jwt-bearer'] }), ConfigurationError);
  assert.throws(() => createRequestAuthorizerRegistry({ kinds: ['request-signing' as never] }), ConfigurationError);
  const registry = createRequestAuthorizerRegistry({ kinds: ['oauth2-jwt-bearer'], fetch: (async () => new Response()) as typeof fetch });
  assert.equal(registry.supports(OAUTH), true);
  assert.equal(registry.supports({ type: 'bearer' }), false);
});

test('an opaque candidate id isolates its cached token and is never read as a name', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
  const body = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const material = JSON.stringify({ type: 'service_account', client_email: 'robot@fixture.invalid', private_key_id: 'fixture-key-id', private_key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n` });
  let exchanges = 0;
  const registry = createRequestAuthorizerRegistry({
    kinds: ['oauth2-jwt-bearer'], now: () => Date.UTC(2026, 10, 15),
    fetch: (async () => Response.json({ access_token: `pooled-token-${exchanges++}`, expires_in: 3600, token_type: 'Bearer' })) as typeof fetch,
  });
  const pooled = counted(material, 'pool-entry:7f3a/x');
  const other = counted(material, 'pool-entry:7f3a/y');
  const first = await registry.authorizer(OAUTH, SCOPE, pooled)(REQUEST, context());
  assert.equal(first['authorization'], 'Bearer pooled-token-0');
  assert.equal((await registry.authorizer(OAUTH, SCOPE, pooled)(REQUEST, context()))['authorization'], 'Bearer pooled-token-0');
  assert.equal((await registry.authorizer(OAUTH, SCOPE, other)(REQUEST, context()))['authorization'], 'Bearer pooled-token-1');
  assert.equal(exchanges, 2);
});

test('only a branded exchange failure leaves request authorization as a provider credential fault', async () => {
  const branded = requestAuthorization(async () => { throw new CredentialExchangeError('http-status', 401); }, TRUSTED);
  const error = await branded.headers(REQUEST, new AbortController().signal).catch((caught: unknown) => caught);
  assert.ok(error instanceof AuthenticationError);
  assert.equal(error.data.subkind, 'Authentication');
  assert.equal(error.data.credentialFault, true);
  assert.equal(error.data.statusCode, undefined, 'the token endpoint status is not the provider status');
  assert.equal(error.message, 'credential exchange failed: http status 401');
  assert.equal(isCredentialFault(error.data), true);

  const lookalike = Object.assign(new Error('credential exchange failed: http status 401'), { name: 'CredentialExchangeError', reason: 'http-status', status: 401 });
  for (const thrown of [lookalike, new Error('authorizer failed'), new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'credential exchange failed: invalid service-account material' })]) {
    const refused = await requestAuthorization(async () => { throw thrown; }, TRUSTED).headers(REQUEST, new AbortController().signal).catch((caught: unknown) => caught);
    assert.ok(refused instanceof ConfigurationError);
    assert.equal(refused.message, 'Request authorization is unavailable');
  }

  const aborted = new AbortController();
  const pending = requestAuthorization(async () => { aborted.abort(); throw new CredentialExchangeError('timeout'); }, TRUSTED).headers(REQUEST, aborted.signal);
  await assert.rejects(pending, (caught: unknown) => caught instanceof DOMException && caught.name === 'AbortError');
});
