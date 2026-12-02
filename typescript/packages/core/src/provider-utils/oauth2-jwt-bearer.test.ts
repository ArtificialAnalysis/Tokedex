import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { ConfigurationError } from '../errors.js';
import {
  CredentialExchangeError,
  INVALID_SERVICE_ACCOUNT_MATERIAL,
  createOAuth2JwtBearerExchanger,
  isCredentialExchangeError,
  type OAuth2JwtBearerAuthProfile,
} from './oauth2-jwt-bearer.js';
import type { CredentialCandidate, CredentialScope } from './request-authorizers.js';
import type { FinalProviderRequest, RequestAuthorizationContext } from './request-authorization.js';

const TOKEN_ENDPOINT = 'https://oauth2.fixture.invalid/token';
const PROFILE: OAuth2JwtBearerAuthProfile = Object.freeze({
  type: 'oauth2-jwt-bearer', header: 'authorization', credentialFormat: 'service-account-json.v1', tokenEndpoint: TOKEN_ENDPOINT,
  scope: 'https://scope.fixture.invalid/auth/fixture', assertionLifetimeSeconds: 3600, refreshSkewSeconds: 300, exchangeTimeoutSeconds: 30,
});
const SCOPE: CredentialScope = Object.freeze({ tenantId: 'fixture-tenant', providerTenantId: 'fixture-account', reference: 'FIXTURE_SERVICE_ACCOUNT_JSON' });
const REQUEST: FinalProviderRequest = Object.freeze({
  method: 'POST', url: 'https://provider.fixture.invalid/v1/invoke', body: '{}',
  headers: Object.freeze({ 'content-type': 'application/json', Authorization: 'caller-owned-value' }),
});
const START_MS = Date.UTC(2026, 10, 15, 0, 0, 0);
const PEM_BEGIN = '-----BEGIN PRIVATE KEY-----';
const PEM_END = '-----END PRIVATE KEY-----';
const encoder = new TextEncoder();

async function generatedKey() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const body = Buffer.from(der).toString('base64');
  return { publicKey: pair.publicKey, body, pem: `${PEM_BEGIN}\n${body.replace(/.{64}/gu, '$&\n')}\n${PEM_END}\n` };
}

const KEY = await generatedKey();
const ROTATED_KEY = await generatedKey();

async function sha256Hex(value: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(value))).toString('hex');
}

function material(overrides: Record<string, unknown> = {}, pem = KEY.pem): string {
  return JSON.stringify({
    type: 'service_account', project_id: 'fixture-project', private_key_id: 'fixture-key-id', private_key: pem,
    client_email: 'robot@fixture-project.iam.fixture.invalid', client_id: '1234567890',
    token_uri: 'https://elsewhere.fixture.invalid/token', universe_domain: 'elsewhere.fixture.invalid', ...overrides,
  });
}

function candidate(value: string | (() => string | Promise<string>), candidateId = 'fixture-candidate'): CredentialCandidate & { reads: number } {
  const entry = { candidateId, reads: 0, read: () => { entry.reads++; return typeof value === 'function' ? value() : value; } };
  return entry;
}

// Node's base64url decoder accepts `+`, `/` and padding, so check the alphabet
// and the canonical spelling before decoding.
function strictBase64Url(segment: string): Buffer {
  assert.match(segment, /^[A-Za-z0-9_-]+$/u);
  const bytes = Buffer.from(segment, 'base64url');
  assert.equal(bytes.toString('base64url'), segment, 'canonical base64url');
  return bytes;
}

function jwt(assertion: string) {
  const segments = assertion.split('.');
  assert.equal(segments.length, 3);
  const [header, claims, signature] = segments as [string, string, string];
  return {
    header: JSON.parse(strictBase64Url(header).toString('utf8')) as Record<string, unknown>,
    claims: JSON.parse(strictBase64Url(claims).toString('utf8')) as Record<string, unknown>,
    signature: new Uint8Array(strictBase64Url(signature)),
    signed: encoder.encode(`${header}.${claims}`),
  };
}

interface RecordedExchange {
  readonly url: string;
  readonly init: RequestInit;
  readonly form: URLSearchParams;
}

type Responder = (call: RecordedExchange, index: number) => Response | Promise<Response>;

function tokenEndpoint(respond: Responder = (_call, index) => tokenResponse(`synthetic-access-token-${index}`)) {
  const calls: RecordedExchange[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init!, form: new URLSearchParams(String(init!.body)) };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof fetch;
  return { calls, fetchImpl, assertion: (index: number) => jwt(calls[index]!.form.get('assertion')!) };
}

function tokenResponse(accessToken: string, expiresIn = 3600, extra: Record<string, unknown> = {}): Response {
  return Response.json({ access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer', ...extra });
}

function clock(startMs = START_MS) {
  const state = { nowMs: startMs };
  return { state, now: () => state.nowMs };
}

function context(signal = new AbortController().signal): RequestAuthorizationContext & { registered: string[] } {
  const registered: string[] = [];
  return { registered, signal, registerSensitiveValues: (...values) => { registered.push(...values); } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function until(done: () => boolean, label: string): Promise<void> {
  const giveUpAt = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > giveUpAt) assert.fail(`timed out waiting: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Lets a settled exchange run its remaining callbacks.
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

test('signs an RS256 assertion for the catalogue token endpoint and sends the issued bearer token', async () => {
  const endpoint = tokenEndpoint();
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  const ctx = context();
  const headers = await exchanger.authorizer(PROFILE, SCOPE, candidate(material()))(REQUEST, ctx);

  assert.deepEqual(headers, { 'content-type': 'application/json', authorization: 'Bearer synthetic-access-token-0' });
  assert.deepEqual(ctx.registered, ['synthetic-access-token-0'], 'only the token is registered; the material digest never leaves the cache');
  assert.equal(endpoint.calls.length, 1);
  const [call] = endpoint.calls;
  assert.equal(call!.url, TOKEN_ENDPOINT);
  assert.equal(call!.init.method, 'POST');
  assert.equal(call!.init.redirect, 'manual');
  assert.ok(call!.init.signal instanceof AbortSignal);
  assert.equal(new Headers(call!.init.headers).get('content-type'), 'application/x-www-form-urlencoded');
  assert.deepEqual([...call!.form.keys()].sort(), ['assertion', 'grant_type']);
  assert.equal(call!.form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');

  const token = endpoint.assertion(0);
  assert.deepEqual(token.header, { alg: 'RS256', typ: 'JWT', kid: 'fixture-key-id' });
  const iat = Math.floor(START_MS / 1000);
  assert.deepEqual(token.claims, { iss: 'robot@fixture-project.iam.fixture.invalid', scope: PROFILE.scope, aud: TOKEN_ENDPOINT, iat, exp: iat + 3600 });
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', KEY.publicKey, token.signature, token.signed), true);
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', ROTATED_KEY.publicKey, token.signature, token.signed), false);
});

test('a key with CRLF lines and no trailing newline is accepted', async () => {
  const endpoint = tokenEndpoint();
  const pem = `${PEM_BEGIN}\r\n${KEY.body.replace(/.{64}/gu, '$&\r\n')}\r\n${PEM_END}`;
  await createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(material({}, pem)))(REQUEST, context());
  const token = endpoint.assertion(0);
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', KEY.publicKey, token.signature, token.signed), true);
});

test('a shorter assertion lifetime bounds the claims', async () => {
  const endpoint = tokenEndpoint();
  await createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer({ ...PROFILE, assertionLifetimeSeconds: 600 }, SCOPE, candidate(material()))(REQUEST, context());
  const { claims } = endpoint.assertion(0);
  assert.equal((claims['exp'] as number) - (claims['iat'] as number), 600);
});

test('never reads the key token_uri, ambient credentials, the environment or the global fetch', async () => {
  const endpoint = tokenEndpoint();
  const previousAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const previousFetch = globalThis.fetch;
  const globalCalls: string[] = [];
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '/nonexistent/fixture-application-default-credentials.json';
  globalThis.fetch = (async (input: RequestInfo | URL) => { globalCalls.push(String(input)); throw new Error('global fetch is not the exchange transport'); }) as typeof fetch;
  try {
    const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
    const headers = await exchanger.authorizer(PROFILE, SCOPE, candidate(material()))(REQUEST, context());
    assert.equal(headers['authorization'], 'Bearer synthetic-access-token-0');
  } finally {
    if (previousAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = previousAdc;
    globalThis.fetch = previousFetch;
  }
  assert.deepEqual(endpoint.calls.map((call) => call.url), [TOKEN_ENDPOINT]);
  assert.deepEqual(globalCalls, []);
  assert.equal(endpoint.assertion(0).claims['aud'], TOKEN_ENDPOINT);

  const source = readFileSync(new URL('./oauth2-jwt-bearer.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from 'node:|\bprocess\b|globalThis\.fetch|GOOGLE_APPLICATION_CREDENTIALS|metadata\.google|169\.254\.169\.254|token_uri'\]/u);
});

test('the cache never crosses tenant, account, reference, candidate, profile or key material, and a rotated key never reuses a token', async () => {
  const endpoint = tokenEndpoint();
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  let current = material();
  const rotating = candidate(() => current);
  const variants: readonly [CredentialScope, CredentialCandidate, OAuth2JwtBearerAuthProfile][] = [
    [SCOPE, rotating, PROFILE],
    [{ ...SCOPE, tenantId: 'other-tenant' }, rotating, PROFILE],
    [{ ...SCOPE, providerTenantId: 'other-account' }, rotating, PROFILE],
    [{ ...SCOPE, reference: 'OTHER_SERVICE_ACCOUNT_JSON' }, rotating, PROFILE],
    [SCOPE, candidate(() => current, 'other-candidate'), PROFILE],
    [SCOPE, candidate(() => current, 'pool-entry:7f3a/x'), PROFILE],
    [SCOPE, rotating, { ...PROFILE, scope: 'https://scope.fixture.invalid/auth/other' }],
  ];
  const tokens: string[] = [];
  for (const [scope, entry, profile] of variants) tokens.push((await exchanger.authorizer(profile, scope, entry)(REQUEST, context()))['authorization']!);
  assert.equal(new Set(tokens).size, variants.length);
  assert.equal(endpoint.calls.length, variants.length);

  for (const [index, [scope, entry, profile]] of variants.entries()) {
    assert.equal((await exchanger.authorizer(profile, scope, entry)(REQUEST, context()))['authorization'], tokens[index]);
  }
  assert.equal(endpoint.calls.length, variants.length, 'every variant is served from its own entry');

  current = material({ private_key_id: 'rotated-key-id' }, ROTATED_KEY.pem);
  const rotated = await exchanger.authorizer(PROFILE, SCOPE, rotating)(REQUEST, context());
  assert.equal(endpoint.calls.length, variants.length + 1, 'a rotated key exchanges again');
  assert.ok(!tokens.includes(rotated['authorization']!), 'no earlier token is reused');
  const token = endpoint.assertion(variants.length);
  assert.equal(token.header['kid'], 'rotated-key-id');
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', ROTATED_KEY.publicKey, token.signature, token.signed), true);
});

test('scope fields keep their boundaries in the cache key', async () => {
  const endpoint = tokenEndpoint();
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  const pairs: readonly [CredentialScope, string][][] = [
    [[{ ...SCOPE, tenantId: 'a|b', providerTenantId: 'c' }, 'fixture-candidate'], [{ ...SCOPE, tenantId: 'a', providerTenantId: 'b|c' }, 'fixture-candidate']],
    [[{ ...SCOPE, reference: 'REF|X' }, 'y'], [{ ...SCOPE, reference: 'REF' }, 'X|y']],
  ];
  for (const pair of pairs) {
    const before = endpoint.calls.length;
    const tokens = [];
    for (const [scope, candidateId] of pair) tokens.push((await exchanger.authorizer(PROFILE, scope, candidate(material(), candidateId))(REQUEST, context()))['authorization']);
    assert.equal(endpoint.calls.length - before, 2, JSON.stringify(pair));
    assert.notEqual(tokens[0], tokens[1]);
  }
});

async function cutOff(expiresIn: number, assertionLifetimeSeconds: number, exchangeTakesMs = 0) {
  const time = clock();
  const endpoint = tokenEndpoint((_call, index) => {
    time.state.nowMs += exchangeTakesMs;
    return tokenResponse(`lifetime-token-${index}`, expiresIn);
  });
  const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: time.now })
    .authorizer({ ...PROFILE, assertionLifetimeSeconds }, SCOPE, candidate(material()));
  const at = async (offsetMs: number) => {
    time.state.nowMs = START_MS + offsetMs;
    return (await authorize(REQUEST, context()))['authorization'];
  };
  return { endpoint, at };
}

test('a token shorter than the assertion lifetime is used until its own expiry less the skew', async () => {
  const { endpoint, at } = await cutOff(600, 3600);
  assert.equal(await at(0), 'Bearer lifetime-token-0');
  assert.equal(await at(299_999), 'Bearer lifetime-token-0');
  assert.equal(endpoint.calls.length, 1);
  assert.equal(await at(300_000), 'Bearer lifetime-token-1', 'the request waits on a new exchange');
  assert.equal(endpoint.calls.length, 2);
});

test('the assertion lifetime caps how long a longer-lived token is used', async () => {
  const { endpoint, at } = await cutOff(7200, 3600);
  assert.equal(await at(0), 'Bearer lifetime-token-0');
  assert.equal(await at(3_299_999), 'Bearer lifetime-token-0');
  assert.equal(endpoint.calls.length, 1);
  assert.equal(await at(3_300_000), 'Bearer lifetime-token-1');
  assert.equal(endpoint.calls.length, 2);
});

test('the lifetime counts from before the exchange was sent, however long it took', async () => {
  const { endpoint, at } = await cutOff(3600, 3600, 30_000);
  assert.equal(await at(0), 'Bearer lifetime-token-0');
  assert.equal(await at(3_299_999), 'Bearer lifetime-token-0');
  assert.equal(await at(3_300_000), 'Bearer lifetime-token-1');
  assert.equal(endpoint.calls.length, 2);
});

test('an expires_in that is not a positive whole number of seconds beyond the skew is refused and not cached', async () => {
  const invalid: readonly [string, Record<string, unknown>][] = [
    ['missing', { expires_in: undefined }],
    ['a string', { expires_in: '3600' }],
    ['zero', { expires_in: 0 }],
    ['negative', { expires_in: -60 }],
    ['fractional', { expires_in: 3599.5 }],
    ['not a safe integer', { expires_in: 2 ** 53 }],
    ['equal to the skew', { expires_in: PROFILE.refreshSkewSeconds }],
    ['less than the skew', { expires_in: 120 }],
  ];
  for (const [label, extra] of invalid) {
    const endpoint = tokenEndpoint((_call, index) => (index === 0 ? tokenResponse('refused-token', 3600, extra) : tokenResponse('accepted-token')));
    const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(material()));
    const ctx = context();
    await assert.rejects(authorize(REQUEST, ctx), (error: unknown) => isCredentialExchangeError(error) && error.reason === 'malformed-response', label);
    assert.deepEqual(ctx.registered, [], label);
    assert.equal((await authorize(REQUEST, context()))['authorization'], 'Bearer accepted-token', `${label}: the next request exchanges again`);
    assert.equal(endpoint.calls.length, 2, label);
  }
});

test('a token whose cut-off passed during its own exchange is refused and not cached', async () => {
  const cases: readonly [string, OAuth2JwtBearerAuthProfile, number][] = [
    ['assertion lifetime 60 less skew 59', { ...PROFILE, assertionLifetimeSeconds: 60, refreshSkewSeconds: 59 }, 3600],
    ['expires_in one second beyond the skew', PROFILE, PROFILE.refreshSkewSeconds + 1],
  ];
  for (const [label, profile, expiresIn] of cases) {
    const time = clock();
    const endpoint = tokenEndpoint((_call, index) => {
      if (index === 0) time.state.nowMs += 30_000;
      return tokenResponse(`late-token-${index}`, expiresIn);
    });
    const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: time.now }).authorizer(profile, SCOPE, candidate(material()));
    const ctx = context();
    await assert.rejects(authorize(REQUEST, ctx), (error: unknown) => isCredentialExchangeError(error) && error.reason === 'malformed-response', label);
    assert.deepEqual(ctx.registered, [], label);
    assert.equal((await authorize(REQUEST, context()))['authorization'], 'Bearer late-token-1', `${label}: a prompt exchange is served`);
    assert.equal(endpoint.calls.length, 2, `${label}: the late token was not cached`);
  }
});

test('requests past the cut-off share one exchange, and an outage fails them instead of serving the old token', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let healthy = true;
    // The outage's first answer is held until every request has joined the
    // exchange: each reads and hashes its key first, and on a busy machine a
    // prompt 503 can settle the exchange before the last one arrives, which
    // then rightly starts its own.
    let held: Promise<Response> | undefined;
    const endpoint = tokenEndpoint((_call, index) => (healthy ? tokenResponse(`token-${index}`) : held ?? new Response('{}', { status: 503 })));
    const time = clock();
    const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: time.now }).authorizer(PROFILE, SCOPE, candidate(material()));
    assert.equal((await authorize(REQUEST, context()))['authorization'], 'Bearer token-0');
    time.state.nowMs = START_MS + 3_299_999;
    const cachedContext = context();
    assert.equal((await authorize(REQUEST, cachedContext))['authorization'], 'Bearer token-0');
    assert.deepEqual(cachedContext.registered, ['token-0'], 'the token is registered on every request');
    await settle();
    assert.equal(endpoint.calls.length, 1, 'nothing refreshes before the cut-off');

    healthy = false;
    const outage = deferred<Response>();
    held = outage.promise;
    time.state.nowMs = START_MS + 3_300_000;
    const failing = Promise.allSettled([authorize(REQUEST, context()), authorize(REQUEST, context()), authorize(REQUEST, context())]);
    await until(() => endpoint.calls.length === 2, 'the exchange past the cut-off');
    await settle();
    held = undefined;
    outage.resolve(new Response('{}', { status: 503 }));
    const failed = await failing;
    assert.ok(failed.every((outcome) => outcome.status === 'rejected' && isCredentialExchangeError(outcome.reason) && outcome.reason.status === 503));
    assert.equal(endpoint.calls.length, 2, 'one shared exchange');
    await assert.rejects(authorize(REQUEST, context()), (error: unknown) => isCredentialExchangeError(error) && error.status === 503);
    assert.equal(endpoint.calls.length, 3, 'the failure was not cached');

    healthy = true;
    const recovered = await Promise.all([authorize(REQUEST, context()), authorize(REQUEST, context())]);
    assert.deepEqual(recovered.map((headers) => headers['authorization']), ['Bearer token-3', 'Bearer token-3']);
    assert.equal(endpoint.calls.length, 4);
    await settle();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('concurrent requests share one exchange, and a failed exchange is not cached', async () => {
  const pending = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
  const endpoint = tokenEndpoint((_call, index) => pending[index]!.promise);
  const reads = candidate(material());
  const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, reads);

  const failing = [authorize(REQUEST, context()), authorize(REQUEST, context()), authorize(REQUEST, context())];
  await until(() => endpoint.calls.length === 1, 'first exchange');
  await settle();
  assert.equal(endpoint.calls.length, 1);
  pending[0]!.resolve(new Response('{}', { status: 503 }));
  for (const outcome of await Promise.allSettled(failing)) {
    assert.equal(outcome.status, 'rejected');
    assert.ok(isCredentialExchangeError((outcome as PromiseRejectedResult).reason));
    assert.equal(((outcome as PromiseRejectedResult).reason as CredentialExchangeError).reason, 'http-status');
  }

  const succeeding = [authorize(REQUEST, context()), authorize(REQUEST, context())];
  await until(() => endpoint.calls.length === 2, 'the failure left no entry behind');
  pending[1]!.resolve(tokenResponse('shared-token'));
  assert.deepEqual((await Promise.all(succeeding)).map((headers) => headers['authorization']), ['Bearer shared-token', 'Bearer shared-token']);
  await authorize(REQUEST, context());
  assert.equal(endpoint.calls.length, 2);
  assert.equal(reads.reads, 6, 'the credential is read per request so a rotation is seen');
});

test('a waiter that aborts stops waiting without cancelling the shared exchange', async () => {
  const pending = deferred<Response>();
  const endpoint = tokenEndpoint(() => pending.promise);
  const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(material()));
  const abandoning = new AbortController();
  const abandoned = authorize(REQUEST, context(abandoning.signal));
  const waiting = authorize(REQUEST, context());
  await until(() => endpoint.calls.length === 1, 'shared exchange');
  abandoning.abort();
  await assert.rejects(abandoned, (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
  assert.equal(endpoint.calls[0]!.init.signal!.aborted, false);
  pending.resolve(tokenResponse('survivor-token'));
  assert.equal((await waiting)['authorization'], 'Bearer survivor-token');
  assert.equal(endpoint.calls.length, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  const unread = candidate(material(), 'pre-aborted');
  await assert.rejects(createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, unread)(REQUEST, context(preAborted.signal)));
  assert.equal(unread.reads, 0);
  assert.equal(endpoint.calls.length, 1);
});

test('an evicted exchange that fails later leaves the newer entry for its identity alone', async () => {
  const responses = new Map<number, ReturnType<typeof deferred<Response>>>();
  const response = (index: number) => {
    if (!responses.has(index)) responses.set(index, deferred<Response>());
    return responses.get(index)!;
  };
  const endpoint = tokenEndpoint((_call, index) => response(index).promise);
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  const key = material();
  const target = exchanger.authorizer(PROFILE, SCOPE, candidate(key, 'target'));

  const evicted = target(REQUEST, context());
  await until(() => endpoint.calls.length === 1, 'the first exchange for the target');
  // 256 other identities, all still pending, push the oldest pending entry out.
  const others = Array.from({ length: 256 }, (_, index) => exchanger.authorizer(PROFILE, SCOPE, candidate(key, `other-${index}`))(REQUEST, context()));
  await until(() => endpoint.calls.length === 257, 'the other exchanges');
  const newer = target(REQUEST, context());
  await until(() => endpoint.calls.length === 258, 'a new exchange for the evicted target');

  response(0).reject(new TypeError('fixture network failure'));
  await assert.rejects(evicted, (error: unknown) => isCredentialExchangeError(error) && error.reason === 'network');
  response(257).resolve(tokenResponse('newer-token'));
  assert.equal((await newer)['authorization'], 'Bearer newer-token');
  assert.equal((await target(REQUEST, context()))['authorization'], 'Bearer newer-token');
  assert.equal(endpoint.calls.length, 258, 'the newer token stayed cached');

  for (let index = 1; index <= 256; index++) response(index).resolve(tokenResponse(`other-token-${index}`));
  await Promise.all(others);
});

test('every exchange failure is one branded error from a closed set of messages', async () => {
  const BODY = 'synthetic-upstream-body-sentinel';
  const TOKEN = 'synthetic-leaked-token-sentinel';
  const midBodyFailure = () => {
    let pulls = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(encoder.encode(`{"access_token":"${TOKEN}",`));
        else controller.error(new Error(BODY));
      },
    }), { status: 200 });
  };
  const cases: readonly [string, Responder, CredentialExchangeError['reason'], number | undefined][] = [
    ['bad request', () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: BODY }), { status: 400 }), 'http-status', 400],
    ['unauthorized', () => new Response(BODY, { status: 401 }), 'http-status', 401],
    ['forbidden', () => new Response(BODY, { status: 403 }), 'http-status', 403],
    ['rate limited', () => new Response(BODY, { status: 429 }), 'http-status', 429],
    ['server error', () => new Response(BODY, { status: 500 }), 'http-status', 500],
    ['transport failure', () => { throw new TypeError(`fetch failed ${BODY}`); }, 'network', undefined],
    ['stream error mid-body', midBodyFailure, 'network', undefined],
    ['found redirect', () => new Response(BODY, { status: 302, headers: { location: 'https://elsewhere.fixture.invalid/token' } }), 'redirect', undefined],
    ['temporary redirect', () => new Response(tokenResponse(TOKEN).body, { status: 307, headers: { location: 'https://elsewhere.fixture.invalid/token' } }), 'redirect', undefined],
    ['not JSON', () => new Response(`<html>${BODY}</html>`, { status: 200 }), 'malformed-response', undefined],
    ['not UTF-8', () => new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }), 'malformed-response', undefined],
    ['JSON array', () => Response.json([BODY]), 'malformed-response', undefined],
    ['no access token', () => Response.json({ expires_in: 3600, note: BODY }), 'malformed-response', undefined],
    ['header-unsafe token', () => tokenResponse(`${TOKEN}\r\nbreak`), 'malformed-response', undefined],
    ['non-bearer token type', () => tokenResponse(TOKEN, 3600, { token_type: 'mac' }), 'malformed-response', undefined],
    ['no lifetime', () => tokenResponse(TOKEN, 0), 'malformed-response', undefined],
    ['oversized body', () => new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3600, padding: 'x'.repeat(70_000) }), { status: 200 }), 'malformed-response', undefined],
  ];
  const messages = new Set<string>();
  const digest = await sha256Hex(material());
  for (const [label, respond, reason, status] of cases) {
    const endpoint = tokenEndpoint(respond);
    const ctx = context();
    let caught: unknown;
    try { await createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(material()))(REQUEST, ctx); }
    catch (error) { caught = error; }
    assert.ok(isCredentialExchangeError(caught), label);
    assert.ok(caught instanceof CredentialExchangeError, label);
    assert.equal(caught.reason, reason, label);
    assert.equal(caught.status, status, label);
    assert.equal(caught.message, reason === 'http-status' ? `credential exchange failed: http status ${status}` : `credential exchange failed: ${reason.replace('-', ' ')}`, label);
    messages.add(caught.message.replace(/\d+$/u, 'N'));
    assert.deepEqual(endpoint.calls.map((call) => call.url), [TOKEN_ENDPOINT], `${label}: no redirect is followed and nothing retries`);
    const assertion = endpoint.calls[0]!.form.get('assertion')!;
    const visible = `${caught.message}\n${caught.stack ?? ''}\n${JSON.stringify(caught)}\n${String(caught.cause ?? '')}`;
    for (const secret of [BODY, TOKEN, assertion, assertion.split('.')[2]!, KEY.pem, KEY.body.slice(0, 64), 'invalid_grant', 'robot@fixture-project', 'fixture-key-id', digest, digest.slice(0, 8)]) {
      assert.ok(!visible.includes(secret), `${label} leaks ${secret.slice(0, 16)}`);
    }
    assert.deepEqual(ctx.registered, [], `${label}: no token was registered`);
  }
  assert.deepEqual([...messages].sort(), [
    'credential exchange failed: http status N', 'credential exchange failed: malformed response',
    'credential exchange failed: network', 'credential exchange failed: redirect',
  ]);
});

test('the exchange deadline holds whether or not the fetch or the body honours abort', async () => {
  const profile = { ...PROFILE, exchangeTimeoutSeconds: 1 };
  const timedOut = (error: unknown) => isCredentialExchangeError(error) && error.reason === 'timeout' && error.message === 'credential exchange failed: timeout';
  const honouring = async () => {
    const endpoint = tokenEndpoint((call) => new Promise<Response>((_resolve, reject) => {
      call.init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }));
    await assert.rejects(createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(profile, SCOPE, candidate(material()))(REQUEST, context()), timedOut);
  };
  const ignoring = async () => {
    const endpoint = tokenEndpoint((_call, index) => (index === 0 ? new Promise<Response>(() => undefined) : tokenResponse('after-timeout')));
    const authorize = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(profile, SCOPE, candidate(material()));
    const waiters = await Promise.allSettled([authorize(REQUEST, context()), authorize(REQUEST, context()), authorize(REQUEST, context())]);
    assert.ok(waiters.every((outcome) => outcome.status === 'rejected' && timedOut(outcome.reason)));
    assert.equal(endpoint.calls.length, 1);
    assert.equal((await authorize(REQUEST, context()))['authorization'], 'Bearer after-timeout', 'a later request does not hang on the settled entry');
  };
  const silentBody = async () => {
    const endpoint = tokenEndpoint(() => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }), { status: 200 }));
    await assert.rejects(createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(profile, SCOPE, candidate(material()))(REQUEST, context()), timedOut);
  };
  await Promise.all([honouring(), ignoring(), silentBody()]);
});

test('only errors this module built carry the exchange brand', () => {
  assert.equal(isCredentialExchangeError(new CredentialExchangeError('http-status', 401)), true);
  assert.equal(isCredentialExchangeError({ name: 'CredentialExchangeError', reason: 'http-status', message: 'credential exchange failed' }), false);
  assert.equal(isCredentialExchangeError(Object.create(CredentialExchangeError.prototype)), false);
  assert.equal(isCredentialExchangeError(new Error('credential exchange failed')), false);
  assert.equal(new CredentialExchangeError('http-status', 503).message, 'credential exchange failed: http status 503');
  assert.equal(new CredentialExchangeError('timeout').message, 'credential exchange failed: timeout');
});

test('malformed service-account material is a configuration error and never reaches the token endpoint', async () => {
  const notAKey = `${PEM_BEGIN}\n${Buffer.from('not a key').toString('base64')}\n${PEM_END}\n`;
  const cases: readonly [string, () => string | Promise<string>][] = [
    ['empty', () => ''],
    ['not JSON', () => 'not json'],
    ['JSON array', () => '[]'],
    ['user credential', () => material({ type: 'authorized_user' })],
    ['external account', () => material({ type: 'external_account' })],
    ['no client email', () => material({ client_email: undefined })],
    ['no key id', () => material({ private_key_id: '' })],
    ['no private key', () => material({ private_key: undefined })],
    ['RSA PEM label', () => material({ private_key: KEY.pem.replaceAll('PRIVATE KEY', 'RSA PRIVATE KEY') })],
    ['no END line', () => material({ private_key: `${PEM_BEGIN}\n${KEY.body}\n` })],
    ['escaped newlines', () => material({ private_key: KEY.pem.replaceAll('\n', '\\n') })],
    ['padding inside the body', () => material({ private_key: `${PEM_BEGIN}\nAA==AAAA\n${PEM_END}` })],
    ['not a PKCS8 key', () => material({}, notAKey)],
    ['oversized', () => material({ padding: 'x'.repeat(70_000) })],
    ['unreadable', () => { throw new Error(`resolver failure ${KEY.pem}`); }],
  ];
  for (const [label, read] of cases) {
    const endpoint = tokenEndpoint();
    let caught: unknown;
    try { await createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(read))(REQUEST, context()); }
    catch (error) { caught = error; }
    assert.ok(caught instanceof ConfigurationError, label);
    assert.equal(isCredentialExchangeError(caught), false, label);
    assert.equal(caught.message, label === 'unreadable' ? 'credential exchange failed: service-account material is unavailable' : INVALID_SERVICE_ACCOUNT_MATERIAL, label);
    const visible = `${caught.message}\n${caught.stack ?? ''}\n${JSON.stringify(caught)}`;
    const digest = label === 'unreadable' ? KEY.body.slice(0, 64) : await sha256Hex(await read());
    for (const secret of [KEY.body.slice(0, 64), 'robot@fixture-project', 'fixture-key-id', digest, digest.slice(0, 8)]) assert.ok(!visible.includes(secret), `${label} leaks ${secret.slice(0, 16)}`);
    assert.equal(endpoint.calls.length, 0, label);
  }
});

test('hostile whitespace in the private key is refused in linear time', async () => {
  const cases: readonly [string, string][] = [
    ['a 60k whitespace run and no END line', `${PEM_BEGIN}${' '.repeat(60_000)}`],
    ['a whitespace run just under the length cap and no END line', `${PEM_BEGIN}${' \n\t'.repeat(5_300)}`],
    ['whitespace runs around a stray padding character', `${PEM_BEGIN}${' '.repeat(7_000)}=${' '.repeat(7_000)}A${PEM_END}`],
  ];
  for (const [label, privateKey] of cases) {
    const endpoint = tokenEndpoint();
    await assert.rejects(
      createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now }).authorizer(PROFILE, SCOPE, candidate(material({ private_key: privateKey })))(REQUEST, context()),
      (error: unknown) => error instanceof ConfigurationError && error.message === INVALID_SERVICE_ACCOUNT_MATERIAL,
      label,
    );
    assert.equal(endpoint.calls.length, 0, label);
  }
});

test('a well-formed key padded past the private-key cap is refused, though the material is under its own cap', async () => {
  const PRIVATE_KEY_CAP = 16 * 1024;
  const padded = (length: number) => {
    const bare = `${PEM_BEGIN}\n${KEY.body}\n${PEM_END}\n`;
    return `${PEM_BEGIN}\n${KEY.body}${' '.repeat(length - bare.length)}\n${PEM_END}\n`;
  };
  const over = material({ private_key: padded(PRIVATE_KEY_CAP + 1) });
  assert.ok(encoder.encode(over).byteLength < 64 * 1024, 'the material stays under the 64 KiB material cap');
  const endpoint = tokenEndpoint();
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  await assert.rejects(exchanger.authorizer(PROFILE, SCOPE, candidate(over))(REQUEST, context()),
    (error: unknown) => error instanceof ConfigurationError && error.message === INVALID_SERVICE_ACCOUNT_MATERIAL);
  assert.equal(endpoint.calls.length, 0);
  const headers = await exchanger.authorizer(PROFILE, SCOPE, candidate(material({ private_key: padded(PRIVATE_KEY_CAP) })))(REQUEST, context());
  assert.equal(new Headers(headers).get('authorization'), 'Bearer synthetic-access-token-0', 'the same key at the cap is accepted');
  assert.equal(endpoint.calls.length, 1);
});

test('an invalid profile or scope is refused before any credential read', () => {
  const endpoint = tokenEndpoint();
  const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: clock().now });
  const reads = candidate(material());
  const profiles: readonly Partial<Record<keyof OAuth2JwtBearerAuthProfile, unknown>>[] = [
    { tokenEndpoint: 'http://oauth2.fixture.invalid/token' },
    { tokenEndpoint: 'https://oauth2.fixture.invalid/token?next=elsewhere' },
    { tokenEndpoint: 'https://user:pass@oauth2.fixture.invalid/token' },
    { tokenEndpoint: 'https://oauth2.fixture.invalid/./token' },
    { scope: '' },
    { scope: 'line\nbreak' },
    { header: 'x-api-key' },
    { credentialFormat: 'other' },
    { assertionLifetimeSeconds: 7200 },
    { assertionLifetimeSeconds: 1.5 },
    { refreshSkewSeconds: 3600 },
    { refreshSkewSeconds: -1 },
    { exchangeTimeoutSeconds: 0 },
  ];
  for (const change of profiles) {
    assert.throws(() => exchanger.authorizer({ ...PROFILE, ...change } as OAuth2JwtBearerAuthProfile, SCOPE, reads), ConfigurationError, JSON.stringify(change));
  }
  for (const scope of [{ ...SCOPE, tenantId: '' }, { ...SCOPE, reference: 'line\nbreak' }]) assert.throws(() => exchanger.authorizer(PROFILE, scope, reads), ConfigurationError);
  assert.throws(() => exchanger.authorizer(PROFILE, SCOPE, { ...reads, candidateId: '' }), ConfigurationError);
  assert.throws(() => createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl } as never), ConfigurationError);
  assert.equal(reads.reads, 0);
  assert.equal(endpoint.calls.length, 0);
});

test('the cache holds at most 256 entries, sweeping expired ones before evicting the oldest', async () => {
  const run = async (expiresIn: (index: number) => number, advanceMs: number) => {
    const endpoint = tokenEndpoint((_call, index) => tokenResponse(`bounded-token-${index}`, expiresIn(index)));
    const time = clock();
    const exchanger = createOAuth2JwtBearerExchanger({ fetch: endpoint.fetchImpl, now: time.now });
    const profile = { ...PROFILE, refreshSkewSeconds: 0 };
    const authorize = (index: number) => exchanger.authorizer(profile, SCOPE, candidate(material(), `candidate-${index}`))(REQUEST, context());
    for (let index = 0; index < 256; index++) await authorize(index);
    time.state.nowMs += advanceMs;
    await authorize(256);
    const before = endpoint.calls.length;
    await authorize(0);
    return endpoint.calls.length - before;
  };
  assert.equal(await run(() => 3600, 0), 1, 'with nothing expired, the oldest entry is evicted');
  assert.equal(await run((index) => (index === 255 ? 60 : 3600), 61_000), 0, 'an expired entry is swept instead');
});
