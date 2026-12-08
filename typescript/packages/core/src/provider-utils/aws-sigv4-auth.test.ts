import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { ConfigurationError } from '../errors.js';
import { AMBIENT_AWS_CREDENTIAL_NAMES, authorizationReady, companionReferences } from './aws-sigv4-auth.js';
import { requestAuthorization } from './request-authorization.js';
import { createRequestAuthorizerRegistry, type AuthProfile, type CredentialCandidate } from './request-authorizers.js';

// The botocore-signed Mantle case from the shared vectors, so this test proves
// the authorizer, not only the signer, produces AWS's bytes.
const SUITE = JSON.parse(readFileSync(new URL('../../../../../conformance/vectors/aws-sigv4/aws-suite.json', import.meta.url), 'utf8')) as {
  readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly cases: readonly { readonly service: string; readonly signingTime: string; readonly method: string; readonly url: string;
    readonly headers: Record<string, string>; readonly body: string; readonly sessionToken?: string; readonly authorization: string }[];
};
const MANTLE = SUITE.cases.find((entry) => entry.service === 'bedrock-mantle' && entry.sessionToken !== undefined)!;
const PROFILE: AuthProfile = Object.freeze({
  type: 'aws-sigv4', service: 'bedrock-mantle', accessKeyIdReference: 'FIXTURE_AWS_KEY_ID', sessionTokenReference: 'FIXTURE_AWS_TOKEN',
});
const SCOPE = Object.freeze({ tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_AWS_SECRET' });
const REQUEST = Object.freeze({ method: MANTLE.method, url: MANTLE.url, headers: Object.freeze({ ...MANTLE.headers }), body: MANTLE.body });

function candidate(values: Record<string, string | undefined>, reads: string[] = []): CredentialCandidate {
  return {
    candidateId: 'fixture-candidate',
    read: () => { reads.push('FIXTURE_AWS_SECRET'); return SUITE.credentials.secretAccessKey; },
    readCompanion: (name) => { reads.push(name); return values[name]; },
  };
}

const COMPANIONS = { FIXTURE_AWS_KEY_ID: SUITE.credentials.accessKeyId, FIXTURE_AWS_TOKEN: MANTLE.sessionToken };

function registry() {
  return createRequestAuthorizerRegistry({ kinds: ['aws-sigv4'], now: () => Date.parse(MANTLE.signingTime) });
}

test('signs the final request with the secret, the companion key id and the session token', async () => {
  const authorization = requestAuthorization(registry().authorizer(PROFILE, SCOPE, candidate(COMPANIONS)), 'https://bedrock-mantle.us-west-2.api.aws/openai');
  const headers = await authorization.headers(REQUEST, new AbortController().signal);
  assert.equal(headers['authorization'], MANTLE.authorization);
  assert.equal(headers['x-amz-security-token'], MANTLE.sessionToken);
  assert.equal(headers['content-type'], 'application/json');
  assert.ok(authorization.secrets.includes(SUITE.credentials.secretAccessKey));
  assert.ok(authorization.secrets.includes(MANTLE.sessionToken!));
  assert.ok(authorization.secrets.includes(MANTLE.authorization));
});


test('the region comes from the endpoint host, and a host without one is refused', async () => {
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  const authorize = registry().authorizer(PROFILE, SCOPE, candidate(COMPANIONS));
  const headers = await authorize({ ...REQUEST, url: 'https://bedrock-mantle.eu-west-3.api.aws/openai/v1/chat/completions' }, context);
  assert.match(headers['authorization']!, /\/eu-west-3\/bedrock-mantle\/aws4_request/u);
  for (const url of ['https://bedrock-mantle.api.aws/v1', 'https://example.invalid/v1', 'https://bedrock-mantle.notaregion.api.aws/v1']) {
    const reads: string[] = [];
    await assert.rejects(registry().authorizer(PROFILE, SCOPE, candidate(COMPANIONS, reads))({ ...REQUEST, url }, context), ConfigurationError, url);
    assert.deepEqual(reads, [], `${url}: no credential is read`);
  }
});

test('a missing, malformed or unreadable credential is a configuration refusal', async () => {
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  for (const values of [
    {},
    { FIXTURE_AWS_KEY_ID: '' },
    { FIXTURE_AWS_KEY_ID: 'akid-lowercase' },
    { FIXTURE_AWS_KEY_ID: SUITE.credentials.accessKeyId, FIXTURE_AWS_TOKEN: 'line\nbreak' },
  ]) {
    await assert.rejects(registry().authorizer(PROFILE, SCOPE, candidate(values))(REQUEST, context), ConfigurationError, JSON.stringify(values));
  }
  const throwing: CredentialCandidate = { candidateId: 'fixture', read: () => { throw new Error('store offline'); }, readCompanion: () => 'AKIDEXAMPLE' };
  await assert.rejects(registry().authorizer(PROFILE, SCOPE, throwing)(REQUEST, context), (error: unknown) =>
    error instanceof ConfigurationError && !error.message.includes('store offline'));
});

test('an invalid profile, an ambient AWS name or a host without companion reads is refused before any read', () => {
  const reads: string[] = [];
  for (const profile of [
    { ...PROFILE, service: 'Bedrock' },
    { ...PROFILE, accessKeyIdReference: 'lowercase' },
    { ...PROFILE, sessionTokenReference: 'FIXTURE_AWS_KEY_ID' },
    { ...PROFILE, accessKeyIdReference: 'TOKEDEX_AWS_KEY' },
    ...AMBIENT_AWS_CREDENTIAL_NAMES.map((name) => ({ ...PROFILE, accessKeyIdReference: name })),
    ...AMBIENT_AWS_CREDENTIAL_NAMES.map((name) => ({ ...PROFILE, sessionTokenReference: name })),
  ] as AuthProfile[]) {
    assert.throws(() => registry().authorizer(profile, SCOPE, candidate(COMPANIONS, reads)), ConfigurationError, JSON.stringify(profile));
  }
  assert.throws(() => registry().authorizer(PROFILE, SCOPE, { candidateId: 'fixture', read: () => 'secret' }), /companion/u);
  // The secret's own reference follows the same rule, and never doubles as a companion.
  for (const reference of [...AMBIENT_AWS_CREDENTIAL_NAMES, 'TOKEDEX_AWS_SECRET', 'lowercase', 'FIXTURE_AWS_KEY_ID', 'FIXTURE_AWS_TOKEN']) {
    assert.throws(() => registry().authorizer(PROFILE, { ...SCOPE, reference }, candidate(COMPANIONS, reads)), ConfigurationError, reference);
  }
  assert.deepEqual(reads, []);
});


test('companion references list what a profile reads beside its credential', () => {
  assert.deepEqual(companionReferences(PROFILE), { required: ['FIXTURE_AWS_KEY_ID'], optional: ['FIXTURE_AWS_TOKEN'] });
  assert.deepEqual(companionReferences({ type: 'bearer' }), { required: [], optional: [] });
  assert.deepEqual(AMBIENT_AWS_CREDENTIAL_NAMES, ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']);
});

// A profile that also names a Bedrock API key. The token is invented.
const DUAL: AuthProfile = Object.freeze({ ...PROFILE, bearerTokenReference: 'FIXTURE_BEDROCK_API_KEY' });
const BEARER_TOKEN = 'fixture-bedrock-api-key-value';

const CUSTODY_FAULT = Symbol('custody fault');

// A candidate as hosts report one: read throws when the secret is unset,
// readIfSet returns undefined then, and both throw on a custody fault.
function dualCandidate(values: Record<string, string | typeof CUSTODY_FAULT | undefined>, secret: string | typeof CUSTODY_FAULT | undefined, reads: string[] = []): CredentialCandidate {
  const value = (name: string, current: string | typeof CUSTODY_FAULT | undefined) => {
    reads.push(name);
    if (current === CUSTODY_FAULT) throw new Error('custody fault');
    return current;
  };
  return {
    candidateId: 'fixture-candidate',
    read: () => { const read = value('FIXTURE_AWS_SECRET', secret); if (read === undefined) throw new Error('credential FIXTURE_AWS_SECRET is not set'); return read; },
    readIfSet: () => value('FIXTURE_AWS_SECRET', secret),
    readCompanion: (name) => value(name, values[name]),
  };
}

test('a Bedrock API key is sent as a bearer token, with no signature, when the key pair is not set', async () => {
  for (const [values, secret] of [
    [{ FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, undefined],
    [{ FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN, FIXTURE_AWS_KEY_ID: ' ' }, undefined],
    [{ FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN, FIXTURE_AWS_TOKEN: 'fixture-session-token' }, SUITE.credentials.secretAccessKey],
    // The key id set and the secret not set: an incomplete pair, so the API key.
    [{ FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN, FIXTURE_AWS_KEY_ID: SUITE.credentials.accessKeyId }, undefined],
    // The key id unset: the secret is unused, so its custody fault is never met.
    [{ FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, CUSTODY_FAULT],
  ] as const) {
    const reads: string[] = [];
    const authorization = requestAuthorization(registry().authorizer(DUAL, SCOPE, dualCandidate(values, secret, reads)), 'https://bedrock-mantle.us-west-2.api.aws/openai');
    const headers = await authorization.headers({ ...REQUEST, headers: { ...REQUEST.headers, 'x-amz-date': '20260101T000000Z' } }, new AbortController().signal);
    assert.equal(headers['authorization'], `Bearer ${BEARER_TOKEN}`, JSON.stringify(values));
    assert.deepEqual(Object.keys(headers).filter((name) => name.toLowerCase().startsWith('x-amz-')), []);
    assert.equal(headers['content-type'], 'application/json');
    assert.ok(authorization.secrets.includes(BEARER_TOKEN));
    // The session token is never read, nor the secret without a key id.
    assert.equal(reads.includes('FIXTURE_AWS_TOKEN'), false);
    if (values.FIXTURE_AWS_KEY_ID?.trim() !== SUITE.credentials.accessKeyId) assert.equal(reads.includes('FIXTURE_AWS_SECRET'), false);
  }
});


test('neither the key pair nor a usable Bedrock API key is a configuration refusal', async () => {
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => undefined };
  for (const values of [{}, { FIXTURE_BEDROCK_API_KEY: '' }, { FIXTURE_BEDROCK_API_KEY: 'two words' }, { FIXTURE_BEDROCK_API_KEY: 'line\nbreak' }, { FIXTURE_BEDROCK_API_KEY: '{"identityProviderId":"idp","source":"pod"}' }]) {
    await assert.rejects(registry().authorizer(DUAL, SCOPE, dualCandidate(values, undefined))(REQUEST, context), ConfigurationError, JSON.stringify(values));
  }
  // A malformed key id beside a set secret is a broken key pair, not a reason to switch.
  await assert.rejects(registry().authorizer(DUAL, SCOPE, dualCandidate({ FIXTURE_AWS_KEY_ID: 'akid-lowercase', FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, SUITE.credentials.secretAccessKey))(REQUEST, context), ConfigurationError);
  // An incomplete pair with no API key refuses.
  await assert.rejects(registry().authorizer(DUAL, SCOPE, dualCandidate({ FIXTURE_AWS_KEY_ID: SUITE.credentials.accessKeyId }, undefined))(REQUEST, context), ConfigurationError);
});

test('a custody fault reading a set key pair refuses, and never falls back to the Bedrock API key', async () => {
  const sensitive: string[] = [];
  const context = { signal: new AbortController().signal, registerSensitiveValues: (...values: string[]) => { sensitive.push(...values); } };
  for (const [values, secret] of [
    [{ FIXTURE_AWS_KEY_ID: CUSTODY_FAULT, FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, SUITE.credentials.secretAccessKey],
    [{ ...COMPANIONS, FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, CUSTODY_FAULT],
    [{ ...COMPANIONS, FIXTURE_AWS_TOKEN: CUSTODY_FAULT, FIXTURE_BEDROCK_API_KEY: BEARER_TOKEN }, SUITE.credentials.secretAccessKey],
  ] as const) {
    const reads: string[] = [];
    await assert.rejects(registry().authorizer(DUAL, SCOPE, dualCandidate(values, secret, reads))(REQUEST, context), ConfigurationError);
    assert.equal(reads.includes('FIXTURE_BEDROCK_API_KEY'), false);
  }
  assert.deepEqual(sensitive, []);
});

test('a Bedrock API key reference follows the companion rule and never reuses another name', () => {
  for (const profile of [
    { ...DUAL, bearerTokenReference: 'AWS_BEARER_TOKEN_BEDROCK' },
    { ...DUAL, bearerTokenReference: 'FIXTURE_AWS_KEY_ID' },
    { ...DUAL, bearerTokenReference: 'FIXTURE_AWS_TOKEN' },
    { ...DUAL, bearerTokenReference: 'lowercase' },
    ...AMBIENT_AWS_CREDENTIAL_NAMES.map((name) => ({ ...DUAL, bearerTokenReference: name })),
  ] as AuthProfile[]) {
    assert.throws(() => registry().authorizer(profile, SCOPE, candidate(COMPANIONS)), ConfigurationError, JSON.stringify(profile));
  }
  assert.throws(() => registry().authorizer(DUAL, { ...SCOPE, reference: 'FIXTURE_BEDROCK_API_KEY' }, candidate(COMPANIONS)), ConfigurationError);
});

test('a profile is ready with its key pair, or with its Bedrock API key alone', () => {
  assert.deepEqual(companionReferences(DUAL), { required: ['FIXTURE_AWS_KEY_ID'], optional: ['FIXTURE_AWS_TOKEN', 'FIXTURE_BEDROCK_API_KEY'] });
  const set = (...names: string[]) => (name: string) => names.includes(name);
  assert.equal(authorizationReady(DUAL, true, set('FIXTURE_AWS_KEY_ID')), true);
  assert.equal(authorizationReady(DUAL, false, set('FIXTURE_BEDROCK_API_KEY')), true);
  assert.equal(authorizationReady(DUAL, true, set()), false);
  assert.equal(authorizationReady(DUAL, false, set('FIXTURE_AWS_KEY_ID')), false);
  // An incomplete pair is covered by the API key.
  assert.equal(authorizationReady(DUAL, false, set('FIXTURE_AWS_KEY_ID', 'FIXTURE_BEDROCK_API_KEY')), true);
  assert.equal(authorizationReady(PROFILE, false, set('FIXTURE_AWS_KEY_ID', 'FIXTURE_BEDROCK_API_KEY')), false);
  assert.equal(authorizationReady({ type: 'bearer' }, true, set()), true);
  assert.equal(authorizationReady({ type: 'bearer' }, false, set()), false);
});
