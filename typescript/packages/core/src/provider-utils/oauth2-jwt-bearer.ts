import { ConfigurationError } from '../errors.js';
import { whileActive } from '../internal/cancellation.js';
import type { RequestAuthorizer } from './request-authorization.js';
import type { CredentialCandidate, CredentialScope } from './request-authorizers.js';

/** An OAuth 2.0 JWT-bearer grant (RFC 7523) that exchanges a service-account key for a short-lived bearer token. */
export interface OAuth2JwtBearerAuthProfile {
  /** The auth profile kind. */
  readonly type: 'oauth2-jwt-bearer';
  /** The access token is always sent as `Authorization: Bearer <token>`. */
  readonly header: 'authorization';
  /** The only credential format read: a Google-style service-account key in JSON. */
  readonly credentialFormat: 'service-account-json.v1';
  /** The reviewed token endpoint. It is the assertion's audience; the key's own `token_uri` is never used. */
  readonly tokenEndpoint: string;
  /** The OAuth scope requested. */
  readonly scope: string;
  /** How long the signed assertion is valid, at most an hour; also the longest a token is used. */
  readonly assertionLifetimeSeconds: number;
  /** How long before the end of its lifetime a cached access token stops being served. */
  readonly refreshSkewSeconds: number;
  /** The deadline for one exchange, request and response body together. */
  readonly exchangeTimeoutSeconds: number;
}

/** What an exchanger is built with. */
export interface OAuth2JwtBearerExchangerOptions {
  /** The only transport the exchange uses. */
  readonly fetch: typeof fetch;
  /** Milliseconds since the epoch, for assertion claims and token expiry. */
  readonly now: () => number;
}

/** Builds request authorizers that share one token cache. */
export interface OAuth2JwtBearerExchanger {
  /** An authorizer for one scope and candidate; the profile and scope are checked here, before any credential read. */
  authorizer(profile: OAuth2JwtBearerAuthProfile, scope: CredentialScope, candidate: CredentialCandidate): RequestAuthorizer;
}

/** Why an exchange with the token endpoint failed. */
export type CredentialExchangeFailure = 'http-status' | 'network' | 'timeout' | 'redirect' | 'malformed-response' | 'source-unavailable' | 'identity-token-spent';

/**
 * What a refused answer's own documented error said, where its exchange reads one.
 * `temporarily-unavailable`: an OAuth `error` of `temporarily_unavailable` (RFC 6749 section 5.2).
 */
export type CredentialExchangeCode = 'temporarily-unavailable' | 'throttled';

const CODE_MESSAGES: Readonly<Record<CredentialExchangeCode, string>> = { throttled: 'throttled', 'temporarily-unavailable': 'temporarily unavailable' };

const FAILURE_MESSAGES: Readonly<Record<Exclude<CredentialExchangeFailure, 'http-status'>, string>> = {
  network: 'network',
  timeout: 'timeout',
  redirect: 'redirect',
  'malformed-response': 'malformed response',
  'source-unavailable': 'identity source unavailable',
  'identity-token-spent': 'identity token already exchanged',
};

/** The one message invalid service-account material is refused with, as a configuration error. */
export const INVALID_SERVICE_ACCOUNT_MATERIAL = 'credential exchange failed: invalid service-account material';
const UNAVAILABLE_SERVICE_ACCOUNT_MATERIAL = 'credential exchange failed: service-account material is unavailable';

const EXCHANGE_ERRORS = new WeakSet<object>();

/**
 * A failed exchange with the token endpoint. Its message is one of a closed
 * set, and the HTTP status and a closed code are the only upstream values it may carry.
 */
export class CredentialExchangeError extends Error {
  /** Why the exchange failed. */
  readonly reason: CredentialExchangeFailure;
  /** The token endpoint's HTTP status, for an `http-status` failure. */
  readonly status: number | undefined;
  /** The refused answer's documented error, for an `http-status` failure whose exchange reads one. */
  readonly code: CredentialExchangeCode | undefined;
  constructor(reason: 'http-status', status: number, code?: CredentialExchangeCode);
  constructor(reason: Exclude<CredentialExchangeFailure, 'http-status'>);
  constructor(reason: CredentialExchangeFailure, status?: number, code?: CredentialExchangeCode) {
    const httpStatus = reason === 'http-status' && Number.isSafeInteger(status) ? status : undefined;
    const known = reason === 'http-status' && code !== undefined && Object.hasOwn(CODE_MESSAGES, code) ? code : undefined;
    super(reason === 'http-status'
      ? `credential exchange failed: http status ${httpStatus ?? 'unknown'}${known === undefined ? '' : ` (${CODE_MESSAGES[known]})`}`
      : `credential exchange failed: ${FAILURE_MESSAGES[reason]}`);
    this.name = 'CredentialExchangeError';
    this.reason = reason;
    this.status = httpStatus;
    this.code = known;
    EXCHANGE_ERRORS.add(this);
  }
}

/** Only an error this module constructed passes; a look-alike object does not. */
export function isCredentialExchangeError(value: unknown): value is CredentialExchangeError {
  return typeof value === 'object' && value !== null && EXCHANGE_ERRORS.has(value);
}

const MAX_ENTRIES = 256;
const MAX_MATERIAL_BYTES = 64 * 1024;
const MAX_PRIVATE_KEY_LENGTH = 16 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_EMPTY_CHUNKS = 1024;
// Only this much of a refused answer is read, for its documented error.
const MAX_ERROR_BODY_BYTES = 4 * 1024;
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const PEM_BEGIN = '-----BEGIN PRIVATE KEY-----';
const PEM_END = '-----END PRIVATE KEY-----';

function configuration(message: string): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

function invalidMaterial(): never {
  configuration(INVALID_SERVICE_ACCOUNT_MATERIAL);
}

function boundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function checkedProfile(profile: OAuth2JwtBearerAuthProfile): OAuth2JwtBearerAuthProfile {
  let endpoint: URL | undefined;
  try { endpoint = new URL(profile.tokenEndpoint); } catch { endpoint = undefined; }
  if (
    profile.type !== 'oauth2-jwt-bearer' || profile.header !== 'authorization' || profile.credentialFormat !== 'service-account-json.v1'
    || endpoint === undefined || endpoint.protocol !== 'https:' || endpoint.href !== profile.tokenEndpoint
    || endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== ''
    || typeof profile.scope !== 'string' || profile.scope.length > 1024 || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/u.test(profile.scope)
    || !boundedInteger(profile.assertionLifetimeSeconds, 60, 3600)
    || !boundedInteger(profile.refreshSkewSeconds, 0, profile.assertionLifetimeSeconds - 1)
    || !boundedInteger(profile.exchangeTimeoutSeconds, 1, 120)
  ) configuration('OAuth 2.0 JWT-bearer profile is invalid');
  // Field order is fixed, so equal profiles share one cache key.
  return Object.freeze({
    type: profile.type, header: profile.header, credentialFormat: profile.credentialFormat, tokenEndpoint: profile.tokenEndpoint,
    scope: profile.scope, assertionLifetimeSeconds: profile.assertionLifetimeSeconds,
    refreshSkewSeconds: profile.refreshSkewSeconds, exchangeTimeoutSeconds: profile.exchangeTimeoutSeconds,
  });
}

interface ServiceAccount {
  readonly clientEmail: string;
  readonly privateKeyId: string;
  readonly privateKey: Uint8Array<ArrayBuffer>;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

// Every step is linear in the input: no pattern here can backtrack.
function pkcs8Der(pem: string): Uint8Array<ArrayBuffer> {
  if (pem.length > MAX_PRIVATE_KEY_LENGTH) invalidMaterial();
  const armored = pem.trim();
  if (armored.length < PEM_BEGIN.length + PEM_END.length || !armored.startsWith(PEM_BEGIN) || !armored.endsWith(PEM_END)) invalidMaterial();
  const body = armored.slice(PEM_BEGIN.length, armored.length - PEM_END.length).replace(/\s/gu, '');
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(body)) invalidMaterial();
  try { return Uint8Array.from(atob(body), (char) => char.charCodeAt(0)); } catch { invalidMaterial(); }
}

// Only `type`, `client_email`, `private_key_id` and `private_key` are read;
// `token_uri`, `universe_domain` and every other field are ignored.
function serviceAccount(material: string): ServiceAccount {
  let parsed: unknown;
  try { parsed = JSON.parse(material); } catch { invalidMaterial(); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) invalidMaterial();
  const key = parsed as Record<string, unknown>;
  const clientEmail = key['client_email'];
  const privateKeyId = key['private_key_id'];
  const privateKey = key['private_key'];
  if (key['type'] !== 'service_account' || !nonEmpty(clientEmail) || !nonEmpty(privateKeyId) || typeof privateKey !== 'string') invalidMaterial();
  return { clientEmail, privateKeyId, privateKey: pkcs8Der(privateKey) };
}

async function importSigningKey(account: ServiceAccount): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey('pkcs8', account.privateKey, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch { invalidMaterial(); } finally { account.privateKey.fill(0); }
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

const encoder = new TextEncoder();

async function signedAssertion(profile: OAuth2JwtBearerAuthProfile, account: ServiceAccount, signingKey: CryptoKey, issuedAt: number): Promise<string> {
  const header = base64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: account.privateKeyId })));
  const claims = base64Url(encoder.encode(JSON.stringify({
    iss: account.clientEmail, scope: profile.scope, aud: profile.tokenEndpoint, iat: issuedAt, exp: issuedAt + profile.assertionLifetimeSeconds,
  })));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, encoder.encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
}

interface IssuedToken {
  readonly accessToken: string;
  readonly usableUntilMs: number;
}

function issuedToken(text: string, profile: OAuth2JwtBearerAuthProfile, issuedAtMs: number): IssuedToken {
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new CredentialExchangeError('malformed-response'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new CredentialExchangeError('malformed-response');
  const { access_token: accessToken, expires_in: expiresIn, token_type: tokenType } = body as Record<string, unknown>;
  if (typeof accessToken !== 'string' || accessToken.length > 8192 || !/^[\x21-\x7e]+$/u.test(accessToken)
    || typeof expiresIn !== 'number' || !Number.isSafeInteger(expiresIn) || expiresIn <= profile.refreshSkewSeconds
    || (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'))) {
    throw new CredentialExchangeError('malformed-response');
  }
  // The assertion lifetime caps how long this host uses a token; it does not
  // bound the token the endpoint issued. Time counts from before the request.
  const lifetimeSeconds = Math.min(expiresIn, profile.assertionLifetimeSeconds) - profile.refreshSkewSeconds;
  return { accessToken, usableUntilMs: issuedAtMs + lifetimeSeconds * 1000 };
}

// A failed read is a transport failure; only a body that arrives whole is
// judged as a response.
async function tokenBody(reader: ReadableStreamDefaultReader<Uint8Array>, deadlineAt: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let empty = 0;
  for (;;) {
    // A stream of already-resolved empty reads can starve the deadline timer.
    if (Date.now() >= deadlineAt) throw new CredentialExchangeError('timeout');
    let next: ReadableStreamReadResult<Uint8Array>;
    try { next = await reader.read(); } catch { throw new CredentialExchangeError('network'); }
    if (next.done) break;
    if (next.value.byteLength === 0) {
      if (++empty > MAX_EMPTY_CHUNKS) throw new CredentialExchangeError('malformed-response');
      continue;
    }
    empty = 0;
    size += next.value.byteLength;
    if (size > MAX_TOKEN_RESPONSE_BYTES) throw new CredentialExchangeError('malformed-response');
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new CredentialExchangeError('malformed-response'); }
}

// A refused answer's body, or undefined when it does not arrive whole, small and UTF-8 before the deadline.
async function errorBody(reader: ReadableStreamDefaultReader<Uint8Array>, deadlineAt: number): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let reads = 0; reads <= MAX_EMPTY_CHUNKS; reads++) {
      if (Date.now() >= deadlineAt) return undefined;
      const next = await reader.read();
      if (next.done) {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      }
      size += next.value.byteLength;
      if (size > MAX_ERROR_BODY_BYTES) return undefined;
      chunks.push(next.value);
    }
  } catch { /* unreadable: classed by its status alone */ }
  return undefined;
}

/** Reads a refused answer's documented error; only a 400, 401 or 403 answer is read. */
export type CredentialExchangeErrorReader = (status: number, body: string) => CredentialExchangeCode | undefined;

/** An OAuth error answer's `temporarily_unavailable` (RFC 6749 section 5.2); no other field or value is read. */
export const oauthErrorCode: CredentialExchangeErrorReader = (_status, body) => {
  try {
    const value = JSON.parse(body) as unknown;
    if (typeof value === 'object' && value !== null && (value as { error?: unknown }).error === 'temporarily_unavailable') return 'temporarily-unavailable';
  } catch { /* not JSON */ }
  return undefined;
};

/**
 * Posts one token request and returns the whole response body text. Redirects,
 * a non-2xx status, an oversized or non-UTF-8 body and the deadline each fail
 * with a closed CredentialExchangeError. The body of a failed response is read
 * only with `readError`, only for a 400, 401 or 403, bounded, and only for its closed code.
 */
export async function postTokenRequest(fetchImpl: typeof fetch, url: string, init: { readonly headers: Readonly<Record<string, string>>; readonly body: string }, timeoutMs: number, readError?: CredentialExchangeErrorReader): Promise<string> {
  const deadlineAt = Date.now() + timeoutMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline settles the exchange whether or not the fetch honours its signal.
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new CredentialExchangeError('timeout'));
      controller.abort();
    }, timeoutMs);
  });
  expired.catch(() => undefined);
  const bounded = <T>(work: Promise<T>): Promise<T> => Promise.race([work, expired]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    let response: Response;
    try {
      response = await bounded(Promise.resolve().then(() => fetchImpl(url, {
        method: 'POST', headers: { ...init.headers }, body: init.body, redirect: 'manual', signal: controller.signal,
      })));
    } catch (error) {
      if (isCredentialExchangeError(error)) throw error;
      throw controller.signal.aborted ? new CredentialExchangeError('timeout') : new CredentialExchangeError('network');
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => undefined);
      throw new CredentialExchangeError('redirect');
    }
    if (response.status < 200 || response.status >= 300) {
      if (readError === undefined || ![400, 401, 403].includes(response.status) || response.body === null) {
        void response.body?.cancel().catch(() => undefined);
        throw new CredentialExchangeError('http-status', response.status);
      }
      try { reader = response.body.getReader(); } catch { throw new CredentialExchangeError('http-status', response.status); }
      const body = await bounded(errorBody(reader, deadlineAt)).catch(() => undefined);
      throw new CredentialExchangeError('http-status', response.status, body === undefined ? undefined : readError(response.status, body));
    }
    if (response.body === null) throw new CredentialExchangeError('malformed-response');
    try { reader = response.body.getReader(); } catch { throw new CredentialExchangeError('network'); }
    return await bounded(tokenBody(reader, deadlineAt));
  } finally {
    clearTimeout(timer);
    if (reader !== undefined) void reader.cancel().catch(() => undefined);
  }
}

async function exchange(options: OAuth2JwtBearerExchangerOptions, profile: OAuth2JwtBearerAuthProfile, account: ServiceAccount, signingKey: CryptoKey): Promise<IssuedToken> {
  const issuedAt = Math.floor(options.now() / 1000);
  const assertion = await signedAssertion(profile, account, signingKey, issuedAt);
  const text = await postTokenRequest(options.fetch, profile.tokenEndpoint, {
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: GRANT_TYPE, assertion }).toString(),
  }, profile.exchangeTimeoutSeconds * 1000);
  const issued = issuedToken(text, profile, issuedAt * 1000);
  // A token whose cut-off passed while it was being issued is never served.
  if (options.now() >= issued.usableUntilMs) throw new CredentialExchangeError('malformed-response');
  return issued;
}

async function materialDigest(material: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(material)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Keyed by the material's digest; the material itself is never kept.
interface CacheEntry {
  signingKey?: CryptoKey;
  token?: IssuedToken;
  pending?: Promise<IssuedToken>;
}

/**
 * Exchanges service-account keys for access tokens with one in-memory cache.
 * Entries are keyed by scope, candidate, profile and a digest of the key read
 * for the request, so a rotated key or another tenant never reuses a token.
 * A token is served until its lifetime less the skew has passed; after that,
 * requests wait on one shared exchange, and a failed exchange fails them and
 * is never cached.
 */
export function createOAuth2JwtBearerExchanger(options: OAuth2JwtBearerExchangerOptions): OAuth2JwtBearerExchanger {
  if (typeof options.fetch !== 'function' || typeof options.now !== 'function') configuration('OAuth 2.0 JWT-bearer exchange requires a fetch and a clock');
  const cache = new Map<string, CacheEntry>();

  const admit = (cacheKey: string, entry: CacheEntry, now: number) => {
    if (cache.size >= MAX_ENTRIES) {
      for (const [key, existing] of cache) {
        if (existing.pending === undefined && (existing.token === undefined || existing.token.usableUntilMs <= now)) cache.delete(key);
      }
    }
    if (cache.size >= MAX_ENTRIES) {
      const oldest = [...cache].find(([, existing]) => existing.pending === undefined) ?? [...cache][0];
      if (oldest !== undefined) cache.delete(oldest[0]);
    }
    cache.set(cacheKey, entry);
  };

  const refresh = (profile: OAuth2JwtBearerAuthProfile, cacheKey: string, entry: CacheEntry, material: string): Promise<IssuedToken> => {
    const pending: Promise<IssuedToken> = (async () => {
      const account = serviceAccount(material);
      if (entry.signingKey === undefined) entry.signingKey = await importSigningKey(account);
      else account.privateKey.fill(0);
      return exchange(options, profile, account, entry.signingKey);
    })().then((issued) => {
      if (entry.pending === pending) delete entry.pending;
      entry.token = issued;
      return issued;
    }, (error: unknown) => {
      if (entry.pending === pending) delete entry.pending;
      // An evicted entry's failure must not remove a newer entry for the same identity.
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
      throw error;
    });
    pending.catch(() => undefined);
    entry.pending = pending;
    return pending;
  };

  const token = (profile: OAuth2JwtBearerAuthProfile, cacheKey: string, material: string): Promise<IssuedToken> => {
    const now = options.now();
    const existing = cache.get(cacheKey);
    if (existing?.token !== undefined && now < existing.token.usableUntilMs) return Promise.resolve(existing.token);
    if (existing?.pending !== undefined) return existing.pending;
    if (existing !== undefined) return refresh(profile, cacheKey, existing, material);
    const entry: CacheEntry = {};
    const pending = refresh(profile, cacheKey, entry, material);
    admit(cacheKey, entry, now);
    return pending;
  };

  return {
    authorizer(rawProfile, scope, candidate) {
      const profile = checkedProfile(rawProfile);
      if (!nonEmpty(scope.tenantId) || !nonEmpty(scope.providerTenantId) || !nonEmpty(scope.reference) || !nonEmpty(candidate.candidateId) || typeof candidate.read !== 'function') {
        configuration('OAuth 2.0 JWT-bearer credential scope is invalid');
      }
      const identity = [scope.tenantId, scope.providerTenantId, scope.reference, candidate.candidateId, JSON.stringify(profile)];
      return async (request, context) => {
        context.signal.throwIfAborted();
        let material: unknown;
        try { material = await candidate.read(); } catch { configuration(UNAVAILABLE_SERVICE_ACCOUNT_MATERIAL); }
        if (typeof material !== 'string' || material.trim() === '' || encoder.encode(material).byteLength > MAX_MATERIAL_BYTES) invalidMaterial();
        // A JSON array keeps every field's boundaries, whatever characters the fields hold.
        const cacheKey = JSON.stringify([...identity, await materialDigest(material)]);
        const issued = await whileActive(context.signal, () => token(profile, cacheKey, material));
        context.registerSensitiveValues(issued.accessToken);
        const headers = { ...request.headers };
        for (const name of Object.keys(headers)) if (name.toLowerCase() === 'authorization') delete headers[name];
        headers['authorization'] = `Bearer ${issued.accessToken}`;
        return headers;
      };
    },
  };
}
