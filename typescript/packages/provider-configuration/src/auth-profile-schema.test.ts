import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AuthProfileDefinitionSchema, CompiledOperationContractSchema } from './schemas.js';

const OAUTH = Object.freeze({
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1',
  tokenEndpoint: 'https://oauth2.fixture.invalid/token', scope: 'https://scope.fixture.invalid/auth/a https://scope.fixture.invalid/auth/b',
  assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 30,
});

test('a reviewed OAuth 2.0 JWT-bearer profile is accepted exactly as written', () => {
  assert.deepEqual(AuthProfileDefinitionSchema.parse(OAUTH), OAUTH);
  assert.deepEqual(CompiledOperationContractSchema.shape.authProfile.parse(OAUTH), OAUTH);
  assert.deepEqual(AuthProfileDefinitionSchema.parse({ type: 'api-key', header: 'x-fixture-key' }), { type: 'api-key', header: 'x-fixture-key' });
});

test('an OAuth 2.0 JWT-bearer profile outside its reviewed bounds is refused', () => {
  const invalid: readonly Record<string, unknown>[] = [
    { tokenEndpoint: 'http://oauth2.fixture.invalid/token' },
    { tokenEndpoint: 'https://user:pass@oauth2.fixture.invalid/token' },
    { tokenEndpoint: 'https://oauth2.fixture.invalid/token?next=elsewhere' },
    { tokenEndpoint: 'https://oauth2.fixture.invalid/token#fragment' },
    { tokenEndpoint: 'https://oauth2.fixture.invalid/./token' },
    { tokenEndpoint: 'not a url' },
    { header: 'x-api-key' },
    { credentialFormat: 'service-account-json.v2' },
    { scope: '' },
    { scope: 'line\nbreak' },
    { scope: 'double  space' },
    { assertionLifetimeSeconds: 59 },
    { assertionLifetimeSeconds: 3601 },
    { assertionLifetimeSeconds: 600.5 },
    { refreshSkewSeconds: -1 },
    { refreshSkewSeconds: 3600 },
    { assertionLifetimeSeconds: 600, refreshSkewSeconds: 600 },
    { exchangeTimeoutSeconds: 0 },
    { exchangeTimeoutSeconds: 121 },
    { tokenUri: 'https://elsewhere.fixture.invalid/token' },
  ];
  for (const change of invalid) assert.equal(AuthProfileDefinitionSchema.safeParse({ ...OAUTH, ...change }).success, false, JSON.stringify(change));
  for (const field of Object.keys(OAUTH).filter((name) => name !== 'type')) {
    const { [field]: _omitted, ...missing } = OAUTH as Record<string, unknown>;
    assert.equal(AuthProfileDefinitionSchema.safeParse(missing).success, false, `missing ${field}`);
  }
});


const SIGV4 = Object.freeze({ type: 'aws-sigv4', service: 'fixture-service', accessKeyIdReference: 'FIXTURE_AWS_KEY_ID', sessionTokenReference: 'FIXTURE_AWS_TOKEN' });

test('an AWS SigV4 profile names a signing service and its companion references, never the ambient AWS names', () => {
  assert.deepEqual(AuthProfileDefinitionSchema.parse(SIGV4), SIGV4);
  const { sessionTokenReference: _token, ...withoutToken } = SIGV4;
  assert.deepEqual(AuthProfileDefinitionSchema.parse(withoutToken), withoutToken);
  for (const change of [
    { service: 'Fixture' }, { service: '' }, { accessKeyIdReference: 'lower' }, { accessKeyIdReference: 'TOKEDEX_KEY_ID' },
    { sessionTokenReference: 'AA_ROUTER_TOKEN' }, { sessionTokenReference: 'FIXTURE_AWS_KEY_ID' }, { header: 'authorization' },
    { accessKeyIdReference: 'AWS_ACCESS_KEY_ID' }, { accessKeyIdReference: 'AWS_SECRET_ACCESS_KEY' }, { sessionTokenReference: 'AWS_SESSION_TOKEN' },
  ]) assert.equal(AuthProfileDefinitionSchema.safeParse({ ...SIGV4, ...change }).success, false, JSON.stringify(change));
});

test('an AWS SigV4 profile may name a Bedrock API key companion, under its own name and never AWS\'s ambient one', () => {
  const dual = { ...SIGV4, bearerTokenReference: 'FIXTURE_BEDROCK_API_KEY' };
  assert.deepEqual(AuthProfileDefinitionSchema.parse(dual), dual);
  for (const bearerTokenReference of ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'TOKEDEX_API_KEY', 'lower', SIGV4.accessKeyIdReference, SIGV4.sessionTokenReference]) {
    assert.equal(AuthProfileDefinitionSchema.safeParse({ ...SIGV4, bearerTokenReference }).success, false, bearerTokenReference);
  }
});

const SNOWFLAKE = Object.freeze({
  type: 'snowflake-keypair-jwt', header: 'authorization', credentialFormat: 'pkcs8-pem.v1', userReference: 'FIXTURE_SNOWFLAKE_USER', tokenLifetimeSeconds: 3600, refreshSkewSeconds: 300,
});

test('a Snowflake key-pair profile names its user companion and a bounded token lifetime', () => {
  assert.deepEqual(AuthProfileDefinitionSchema.parse(SNOWFLAKE), SNOWFLAKE);
  for (const change of [
    { header: 'x-snowflake-authorization' }, { credentialFormat: 'pkcs1-pem.v1' }, { userReference: 'lower' }, { userReference: 'TOKEDEX_USER' },
    { userReference: 'AWS_ACCESS_KEY_ID' }, { tokenLifetimeSeconds: 59 }, { tokenLifetimeSeconds: 3601 }, { tokenLifetimeSeconds: 1.5 },
    { refreshSkewSeconds: -1 }, { refreshSkewSeconds: 3600 }, { service: 'fixture' },
  ]) assert.equal(AuthProfileDefinitionSchema.safeParse({ ...SNOWFLAKE, ...change }).success, false, JSON.stringify(change));
  for (const field of Object.keys(SNOWFLAKE).filter((name) => name !== 'type')) {
    const { [field]: _omitted, ...missing } = SNOWFLAKE as Record<string, unknown>;
    assert.equal(AuthProfileDefinitionSchema.safeParse(missing).success, false, `missing ${field}`);
  }
});
