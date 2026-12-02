import assert from 'node:assert/strict';
import { test } from 'vitest';
import { extractRouterErrorData, isCredentialFault, type ProviderErrorData } from '@tokedex/core';
import { createRequestAuthorizerRegistry, requestAuthorization, type AuthProfile } from '@tokedex/core/provider-utils';
import { isProviderAccountRefusal } from '@tokedex/engine';
import { compiledPublicError } from './errors.js';

const TRUSTED = 'https://provider.fixture.invalid';
const REQUEST = Object.freeze({ method: 'POST', url: `${TRUSTED}/v1/invoke`, body: '{}', headers: Object.freeze({ 'content-type': 'application/json' }) });
const SCOPE = Object.freeze({ tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_SERVICE_ACCOUNT_JSON' });
const PROFILE: AuthProfile = Object.freeze({
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: 'https://oauth2.fixture.invalid/token',
  scope: 'https://scope.fixture.invalid/auth/fixture', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 1,
});

const PEM_BEGIN = '-----BEGIN PRIVATE KEY-----';
const PEM_END = '-----END PRIVATE KEY-----';
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
const MATERIAL = JSON.stringify({
  type: 'service_account', client_email: 'robot@fixture.invalid', private_key_id: 'fixture-key-id',
  private_key: `${PEM_BEGIN}\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n${PEM_END}\n`,
});

const BODY = 'synthetic-token-endpoint-body';
const status = (code: number) => () => new Response(BODY, { status: code });


async function failure(respond: () => Response | Promise<Response>): Promise<unknown> {
  const registry = createRequestAuthorizerRegistry({ kinds: ['oauth2-jwt-bearer'], fetch: (async () => respond()) as typeof fetch });
  const authorize = registry.authorizer(PROFILE, SCOPE, { candidateId: 'fixture-candidate', read: () => MATERIAL });
  return requestAuthorization(authorize, TRUSTED).headers(REQUEST, new AbortController().signal).then(
    () => assert.fail('the exchange must fail'),
    (error: unknown) => error,
  );
}


test('a 402 from the token endpoint is an account refusal, not a credential refusal', async () => {
  const error = await failure(status(402));
  const data = extractRouterErrorData(error) as ProviderErrorData;
  assert.equal(data.kind, 'Provider');
  assert.notEqual(data.subkind, 'Authentication');
  assert.notEqual(data.subkind, 'PermissionDenied');
  assert.equal(data.credentialFault, undefined);
  assert.equal(data.invalidResponse, undefined);
  assert.equal(isCredentialFault(data), false);
  assert.equal(isProviderAccountRefusal(data), true);
  const published = compiledPublicError(error);
  assert.equal(published.message, 'upstream provider account is not accepted');
  assert.notEqual(published.message, compiledPublicError(await failure(status(401))).message, 'not the credentials text');
});

test('every 5xx from the token endpoint is the same unavailable error', async () => {
  const subkinds = await Promise.all([500, 502, 503, 504, 599].map(async (code) => {
    const data = extractRouterErrorData(await failure(status(code))) as ProviderErrorData;
    return [data.kind, data.subkind];
  }));
  for (const subkind of subkinds) assert.deepEqual(subkind, ['Provider', 'ServiceUnavailable']);
});

test('unusable service-account material stays a configuration error', async () => {
  const registry = createRequestAuthorizerRegistry({ kinds: ['oauth2-jwt-bearer'], fetch: (async () => assert.fail('no exchange')) as typeof fetch });
  const authorize = registry.authorizer(PROFILE, SCOPE, { candidateId: 'fixture-candidate', read: () => 'not json' });
  const error = await requestAuthorization(authorize, TRUSTED).headers(REQUEST, new AbortController().signal).catch((caught: unknown) => caught);
  assert.equal(extractRouterErrorData(error)?.kind, 'Configuration');
  assert.deepEqual([compiledPublicError(error).status, compiledPublicError(error).code], [500, 'configuration_error']);
});
