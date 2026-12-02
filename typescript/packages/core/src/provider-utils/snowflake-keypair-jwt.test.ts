import assert from 'node:assert/strict';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, vi } from 'vitest';
import { ConfigurationError } from '../errors.js';
import { companionReferences } from './aws-sigv4-auth.js';
import { requestAuthorization } from './request-authorization.js';
import { createRequestAuthorizerRegistry, type CredentialCandidate, type SnowflakeKeyPairJwtAuthProfile } from './request-authorizers.js';
import { SNOWFLAKE_KEYPAIR_MESSAGES as MESSAGES } from './snowflake-keypair-jwt.js';

// The shared vector: a disposable fixed key, its fingerprint and the exact
// signature computed with openssl, independently of this implementation.
const CONFORMANCE = new URL('../../../../../conformance/', import.meta.url);
const VECTOR = JSON.parse(readFileSync(new URL('vectors/snowflake-keypair-jwt/claims.json', CONFORMANCE), 'utf8')) as {
  readonly key: string;
  readonly fingerprint: string;
  readonly profile: SnowflakeKeyPairJwtAuthProfile;
  readonly cases: readonly {
    readonly name: string; readonly method: string; readonly url: string; readonly user: string; readonly nowMs: number; readonly keyAppendHex?: string;
    readonly expected: { readonly header: object; readonly claims: { iss: string; sub: string; iat: number; exp: number }; readonly signature: string; readonly tokenType: string } | { readonly refused: 'request' | 'user' | 'keyFormat' };
  }[];
  readonly keys: readonly {
    readonly name: string; readonly key: string;
    readonly expected: { readonly header: object; readonly claims: object; readonly signature: string; readonly tokenType: string } | { readonly refused: 'keyFormat' | 'keySize' | 'keyExponent' };
  }[];
};
// Armored from labels, so no literal key block appears in source.
const armor = (label: string) => `${'-'.repeat(5)}${label}${'-'.repeat(5)}`;
const pem = (der: Buffer) => `${armor('BEGIN PRIVATE KEY')}\n${der.toString('base64').match(/.{1,64}/gu)!.join('\n')}\n${armor('END PRIVATE KEY')}\n`;
const FIXED_DER = readFileSync(new URL(VECTOR.key, CONFORMANCE));
const FIXED_KEY = pem(FIXED_DER);
const PROFILE = VECTOR.profile;
const URL_OK = 'https://fixture-org-account.snowflakecomputing.com/api/v2/cortex/v1/chat/completions';
const SCOPE = { tenantId: 'fixture-tenant', providerTenantId: 'snowflake-default', reference: 'SNOWFLAKE_PRIVATE_KEY' };

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface Reads { key: number; user: number }

function candidate(key: string, user: string | undefined, reads: Reads, candidateId = 'fixture-candidate'): CredentialCandidate {
  return {
    candidateId,
    read: () => { reads.key += 1; return key; },
    readCompanion: (reference) => { reads.user += 1; return reference === PROFILE.userReference ? user : undefined; },
  };
}

function setup(now: { ms: number }) {
  return createRequestAuthorizerRegistry({ kinds: ['snowflake-keypair-jwt'], now: () => now.ms });
}

async function authorize(authorizer: ReturnType<ReturnType<typeof setup>['authorizer']>, method = 'POST', url = URL_OK) {
  const sensitive: string[] = [];
  const headers = await authorizer({ method, url, headers: { 'content-type': 'application/json', Authorization: 'Bearer stale', 'X-Snowflake-Authorization-Token-Type': 'OAUTH' }, body: '{}' },
    { signal: new AbortController().signal, registerSensitiveValues: (...values) => sensitive.push(...values) });
  return { headers, sensitive };
}

for (const entry of VECTOR.cases) {
  test(`the shared Snowflake key-pair vector: ${entry.name}`, async () => {
    const reads = { key: 0, user: 0 };
    const key = entry.keyAppendHex === undefined ? FIXED_KEY : pem(Buffer.concat([FIXED_DER, Buffer.from(entry.keyAppendHex, 'hex')]));
    const authorizer = setup({ ms: entry.nowMs }).authorizer(PROFILE, SCOPE, candidate(key, entry.user, reads));
    const expected = entry.expected;
    if ('refused' in expected) {
      const refused = expected.refused;
      await assert.rejects(authorize(authorizer, entry.method, entry.url), (error: unknown) => error instanceof ConfigurationError
        && error.message === MESSAGES[refused]);
      // A refused request reads nothing; a refused user reads only the user; a refused key signs nothing.
      assert.deepEqual(reads, { request: { key: 0, user: 0 }, user: { key: 0, user: 1 }, keyFormat: { key: 1, user: 1 } }[refused]);
      return;
    }
    const { headers, sensitive } = await authorize(authorizer, entry.method, entry.url);
    const token = `${b64url(expected.header)}.${b64url(expected.claims)}.${expected.signature}`;
    assert.deepEqual(headers, { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-snowflake-authorization-token-type': expected.tokenType });
    assert.equal(expected.claims.iss, `${expected.claims.sub}.${VECTOR.fingerprint}`);
    assert.deepEqual(sensitive, [token]);
    // Independently: the fingerprint from node's own SPKI export, and the signature under the public key.
    const spki = createPublicKey(FIXED_KEY).export({ type: 'spki', format: 'der' });
    assert.equal(`SHA256:${(await import('node:crypto')).createHash('sha256').update(spki).digest('base64')}`, VECTOR.fingerprint);
    const [header, claims, signature] = token.split('.');
    assert.equal(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(createPublicKey(FIXED_KEY), Buffer.from(signature!, 'base64url')), true);
  });
}

// The v1 key contract: each disposable key signs the first case's request, or is refused by its own check.
for (const entry of VECTOR.keys) {
  test(`the shared Snowflake key-pair key contract: ${entry.name}`, async () => {
    const [request] = VECTOR.cases;
    const reads = { key: 0, user: 0 };
    const key = pem(readFileSync(new URL(entry.key, CONFORMANCE)));
    const authorizer = setup({ ms: request!.nowMs }).authorizer(PROFILE, SCOPE, candidate(key, request!.user, reads));
    const expected = entry.expected;
    if ('refused' in expected) {
      await assert.rejects(authorize(authorizer), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES[expected.refused]);
      assert.deepEqual(reads, { key: 1, user: 1 });
      return;
    }
    const { headers } = await authorize(authorizer);
    assert.equal(headers['authorization'], `Bearer ${b64url(expected.header)}.${b64url(expected.claims)}.${expected.signature}`);
    assert.equal(headers['x-snowflake-authorization-token-type'], expected.tokenType);
  });
}

test('a Snowflake key-pair JWT is cached per account, user and key, and re-signed after its lifetime less the skew', async () => {
  const now = { ms: 1_700_000_000_000 };
  const registry = setup(now);
  const reads = { key: 0, user: 0 };
  const authorizer = registry.authorizer(PROFILE, SCOPE, candidate(FIXED_KEY, 'fixture_user', reads));
  const first = (await authorize(authorizer)).headers['authorization'];
  now.ms += (PROFILE.tokenLifetimeSeconds - PROFILE.refreshSkewSeconds - 1) * 1000;
  assert.equal((await authorize(authorizer)).headers['authorization'], first, 'served from the cache before the skew');
  now.ms += 1000;
  const renewed = (await authorize(authorizer)).headers['authorization'];
  assert.notEqual(renewed, first, 're-signed once the skew is reached');
  // Every request reads the key and user afresh, so a rotation applies at once.
  const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const other = registry.authorizer(PROFILE, SCOPE, candidate(rotated, 'fixture_user', { key: 0, user: 0 }));
  assert.notEqual((await authorize(other)).headers['authorization'], renewed, 'another key is never served the cached JWT');
  const otherUser = registry.authorizer(PROFILE, SCOPE, candidate(FIXED_KEY, 'other_user', { key: 0, user: 0 }));
  assert.match((await authorize(otherUser)).headers['authorization']!, /^Bearer /u);
  assert.notEqual((await authorize(otherUser)).headers['authorization'], renewed, 'another user is never served the cached JWT');
  assert.deepEqual(reads, { key: 3, user: 3 });
});

test('a Snowflake key-pair key that is encrypted, not PKCS#8, not RSA or under 2048 bits is refused with a clear message', async () => {
  const pkcs1 = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const encrypted = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'fixture-passphrase' }).toString();
  const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  for (const [label, key, message] of [
    ['encrypted', encrypted, MESSAGES.keyEncrypted],
    ['PKCS#1', pkcs1, MESSAGES.keyFormat],
    ['EC', ec, MESSAGES.keyFormat],
    ['1024-bit', small, MESSAGES.keySize],
    ['empty', '', MESSAGES.keyUnavailable],
  ] as const) {
    const authorizer = setup({ ms: 1_700_000_000_000 }).authorizer(PROFILE, SCOPE, candidate(key, 'fixture_user', { key: 0, user: 0 }));
    const error = await authorize(authorizer).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof ConfigurationError && error.message === message, `${label}: ${String(error)}`);
    // The message never carries key material.
    if (key !== '') assert.equal(String(error).includes(key.slice(40, 80)), false, label);
  }
});

test('a Snowflake key-pair profile or scope outside the reviewed shape is refused before any read', () => {
  const registry = setup({ ms: 1_700_000_000_000 });
  for (const profile of [
    { ...PROFILE, tokenLifetimeSeconds: 3601 },
    { ...PROFILE, refreshSkewSeconds: PROFILE.tokenLifetimeSeconds },
    { ...PROFILE, header: 'x-api-key' },
    { ...PROFILE, credentialFormat: 'pkcs1-pem.v1' },
    { ...PROFILE, userReference: 'lowercase_name' },
  ]) {
    const reads = { key: 0, user: 0 };
    assert.throws(() => registry.authorizer(profile as SnowflakeKeyPairJwtAuthProfile, SCOPE, candidate(FIXED_KEY, 'fixture_user', reads)), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES.profile);
    assert.deepEqual(reads, { key: 0, user: 0 });
  }
  const { readCompanion: _readCompanion, ...withoutCompanion } = candidate(FIXED_KEY, 'fixture_user', { key: 0, user: 0 });
  assert.throws(() => registry.authorizer(PROFILE, SCOPE, withoutCompanion), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES.scope);
});

test('the Snowflake user is a required companion, so reservation and readiness see it', () => {
  assert.deepEqual(companionReferences(PROFILE), { required: ['SNOWFLAKE_USER'], optional: [] });
  assert.equal(createRequestAuthorizerRegistry({ kinds: ['static-header'] }).supports(PROFILE), false);
  assert.equal(setup({ ms: 0 }).supports(PROFILE), true);
});

test('the bare Snowflake JWT is registered as sensitive, so a provider echo of it is redacted', async () => {
  const scope = requestAuthorization(setup({ ms: 1_700_000_000_000 }).authorizer(PROFILE, SCOPE, candidate(FIXED_KEY, 'fixture_user', { key: 0, user: 0 })), 'https://fixture-org-account.snowflakecomputing.com/api/v2/cortex/v1');
  const headers = await scope.headers({ method: 'POST', url: URL_OK, headers: {}, body: '{}' }, new AbortController().signal);
  const jwt = headers['authorization']!.slice('Bearer '.length);
  assert.ok(scope.secrets.includes(jwt), 'the bare JWT, not only the header value');
});

test('a Snowflake key-pair key over the size bound, or an invalid clock, is refused before signing', async () => {
  const oversized = setup({ ms: 1_700_000_000_000 }).authorizer(PROFILE, SCOPE, candidate(`${FIXED_KEY}${' '.repeat(16 * 1024)}`, 'fixture_user', { key: 0, user: 0 }));
  // Refused before it is hashed: no digest is taken of the oversized material.
  const digest = vi.spyOn(crypto.subtle, 'digest');
  try {
    await assert.rejects(authorize(oversized), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES.keyFormat);
    assert.equal(digest.mock.calls.length, 0);
  } finally {
    digest.mockRestore();
  }
  for (const ms of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 253_402_300_800_000]) {
    const authorizer = setup({ ms }).authorizer(PROFILE, SCOPE, candidate(FIXED_KEY, 'fixture_user', { key: 0, user: 0 }));
    await assert.rejects(authorize(authorizer), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES.clock, String(ms));
  }
});

test('a warm Snowflake key-pair JWT is not served once the clock turns invalid', async () => {
  const now = { ms: 1_700_000_000_000 };
  const authorizer = setup(now).authorizer(PROFILE, SCOPE, candidate(FIXED_KEY, 'fixture_user', { key: 0, user: 0 }));
  await authorize(authorizer);
  for (const ms of [-1, Number.NaN]) {
    now.ms = ms;
    await assert.rejects(authorize(authorizer), (error: unknown) => error instanceof ConfigurationError && error.message === MESSAGES.clock, String(ms));
  }
});
