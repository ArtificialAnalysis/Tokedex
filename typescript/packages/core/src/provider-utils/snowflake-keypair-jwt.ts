import { ConfigurationError } from '../errors.js';
import type { RequestAuthorizer } from './request-authorization.js';
import type { CredentialCandidate, CredentialScope } from './request-authorizers.js';

/**
 * Snowflake key-pair authentication: a JWT the host signs itself with the
 * user's RSA private key and sends as a bearer token. Nothing is exchanged.
 * https://docs.snowflake.com/en/developer-guide/sql-api/authenticating
 */
export interface SnowflakeKeyPairJwtAuthProfile {
  /** The auth profile kind. */
  readonly type: 'snowflake-keypair-jwt';
  /** The JWT is always sent as `Authorization: Bearer <jwt>`. */
  readonly header: 'authorization';
  /** The only credential format read: an unencrypted PKCS#8 PEM RSA private key. */
  readonly credentialFormat: 'pkcs8-pem.v1';
  /** The companion name the Snowflake user is read from. */
  readonly userReference: string;
  /** How long a signed JWT is valid, at most an hour (Snowflake's cap); also the longest one is used. */
  readonly tokenLifetimeSeconds: number;
  /** How long before its expiry a cached JWT stops being served. */
  readonly refreshSkewSeconds: number;
}

/** What a signer is built with. */
export interface SnowflakeKeyPairJwtSignerOptions {
  /** Milliseconds since the epoch, for the claims and expiry. */
  readonly now: () => number;
}

/** Builds request authorizers that share one JWT cache. */
export interface SnowflakeKeyPairJwtSigner {
  /** An authorizer for one scope and candidate; the profile and scope are checked here, before any credential read. */
  authorizer(profile: SnowflakeKeyPairJwtAuthProfile, scope: CredentialScope, candidate: CredentialCandidate): RequestAuthorizer;
}

// The one request this kind ever signs for: POST to Cortex's OpenAI Chat path on
// an org-account host (https://docs.snowflake.com/en/user-guide/admin-account-identifier;
// an account name's underscores are spelled as hyphens in the host).
const HOST_SUFFIX = '.snowflakecomputing.com';
const CHAT_PATH = '/api/v2/cortex/v1/chat/completions';
const ACCOUNT = /^[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const USER = /^[A-Za-z0-9_.@-]{1,255}$/u;
const TOKEN_TYPE_HEADER = 'x-snowflake-authorization-token-type';

const MAX_ENTRIES = 256;
const MAX_KEY_LENGTH = 16 * 1024;
// The v1 key contract, the same in every SDK: what Snowflake's key-pair setup generates.
// The standard RSA sizes, each with two balanced primes as every generator makes them.
const MODULUS_BITS: ReadonlySet<number> = new Set([2048, 3072, 4096]);
// 65537, as a JWK's base64url `e`.
const PUBLIC_EXPONENT = 'AQAB';
const MAX_CLOCK_MS = 253_402_300_799_000; // 9999-12-31T23:59:59Z
// Armor lines are built from their labels, so no literal key block appears in source.
const armor = (label: string) => `${'-'.repeat(5)}${label}${'-'.repeat(5)}`;
const PEM_BEGIN = armor('BEGIN PRIVATE KEY');
const PEM_END = armor('END PRIVATE KEY');
const PEM_ENCRYPTED = armor('BEGIN ENCRYPTED PRIVATE KEY');

/** The messages this kind refuses with, as configuration errors. None carries a value it read. */
export const SNOWFLAKE_KEYPAIR_MESSAGES = Object.freeze({
  profile: 'Snowflake key-pair profile is invalid',
  scope: 'Snowflake key-pair credential scope is invalid',
  request: 'Snowflake key-pair JWT is signed only for a POST to a Snowflake Cortex Chat Completions URL',
  keyUnavailable: 'Snowflake private key is unavailable',
  keyEncrypted: 'Snowflake private key is encrypted: provide an unencrypted PKCS#8 PEM key',
  keyFormat: 'Snowflake private key must be an unencrypted PKCS#8 PEM RSA key',
  keySize: 'Snowflake private key must be a 2048-, 3072- or 4096-bit RSA key',
  keyExponent: 'Snowflake private key must use the RSA public exponent 65537',
  user: 'Snowflake user is unavailable or invalid',
  clock: 'Snowflake key-pair signing clock is invalid',
});

function configuration(message: string): never {
  throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

function boundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function checkedProfile(profile: SnowflakeKeyPairJwtAuthProfile): SnowflakeKeyPairJwtAuthProfile {
  if (
    profile.type !== 'snowflake-keypair-jwt' || profile.header !== 'authorization' || profile.credentialFormat !== 'pkcs8-pem.v1'
    || !nonEmpty(profile.userReference) || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(profile.userReference)
    || !boundedInteger(profile.tokenLifetimeSeconds, 60, 3600)
    || !boundedInteger(profile.refreshSkewSeconds, 0, profile.tokenLifetimeSeconds - 1)
  ) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.profile);
  // Field order is fixed, so equal profiles share one cache key.
  return Object.freeze({
    type: profile.type, header: profile.header, credentialFormat: profile.credentialFormat, userReference: profile.userReference,
    tokenLifetimeSeconds: profile.tokenLifetimeSeconds, refreshSkewSeconds: profile.refreshSkewSeconds,
  });
}

/**
 * The account a request is signed for: the first label of its exact host,
 * uppercased as the claims require. Anything but a POST to the Chat path on
 * an org-account host, over HTTPS with no userinfo, port, query or fragment,
 * is refused, so no other request can carry this credential.
 */
export function snowflakeChatAccount(method: string, url: string): string {
  let parsed: URL | undefined;
  try { parsed = new URL(url); } catch { parsed = undefined; }
  const host = parsed?.hostname ?? '';
  const account = host.endsWith(HOST_SUFFIX) ? host.slice(0, -HOST_SUFFIX.length) : '';
  if (
    method !== 'POST' || parsed === undefined || parsed.protocol !== 'https:' || parsed.href !== url
    || parsed.username !== '' || parsed.password !== '' || parsed.port !== '' || parsed.search !== '' || parsed.hash !== ''
    || parsed.pathname !== CHAT_PATH || !ACCOUNT.test(account) || account.length > 63
    // The exact target, so even a bare trailing `?` or `#` (which reads as an empty search or hash) is refused.
    || url !== `https://${account}${HOST_SUFFIX}${CHAT_PATH}`
  ) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.request);
  return account.toUpperCase();
}

// Every step is linear in the input: no pattern here can backtrack.
function pkcs8Der(pem: string): Uint8Array<ArrayBuffer> {
  if (pem.length > MAX_KEY_LENGTH) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat);
  const armored = pem.trim();
  if (armored.startsWith(PEM_ENCRYPTED)) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyEncrypted);
  if (armored.length < PEM_BEGIN.length + PEM_END.length || !armored.startsWith(PEM_BEGIN) || !armored.endsWith(PEM_END)) {
    configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat);
  }
  const body = armored.slice(PEM_BEGIN.length, armored.length - PEM_END.length).replace(/\s/gu, '');
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(body)) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat);
  let der: Uint8Array<ArrayBuffer>;
  try { der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0)); } catch { configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat); }
  // The outer DER SEQUENCE must be the whole buffer: a WebCrypto that accepts
  // a valid prefix would otherwise sign with bytes another SDK refuses.
  if (!wholeDerSequence(der)) { der.fill(0); configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat); }
  return der;
}

function wholeDerSequence(der: Uint8Array): boolean {
  if (der.length < 2 || der[0] !== 0x30) return false;
  const first = der[1]!;
  if (first < 0x80) return 2 + first === der.length;
  const octets = first & 0x7f;
  if (octets < 1 || octets > 4 || der.length < 2 + octets || der[2] === 0) return false;
  let length = 0;
  for (let index = 0; index < octets; index += 1) length = length * 256 + der[2 + index]!;
  // Definite, minimal long form only.
  return length >= 0x80 && 2 + octets + length === der.length;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const encoder = new TextEncoder();
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

/** The signing key, and the public key's fingerprint: SHA-256 over its DER SubjectPublicKeyInfo. Neither keeps the PEM or a private JWK. */
interface SigningIdentity {
  readonly signingKey: CryptoKey;
  readonly fingerprint: string;
}

async function signingIdentity(material: string): Promise<SigningIdentity> {
  const der = pkcs8Der(material);
  try {
    let jwk: JsonWebKey;
    try {
      const extractable = await crypto.subtle.importKey('pkcs8', der, RSA, true, ['sign']);
      jwk = await crypto.subtle.exportKey('jwk', extractable);
    } catch { configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat); }
    if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat);
    // The modulus is base64url without padding: its decoded length, less any leading zero octet, gives the bits.
    const modulus = Uint8Array.from(atob(jwk.n.replace(/-/gu, '+').replace(/_/gu, '/')), (char) => char.charCodeAt(0));
    const leading = modulus.findIndex((byte) => byte !== 0);
    const bits = leading < 0 ? 0 : (modulus.length - leading) * 8 - Math.clz32(modulus[leading]!) + 24;
    if (!MODULUS_BITS.has(bits)) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keySize);
    if (jwk.e !== PUBLIC_EXPONENT) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyExponent);
    const publicKey = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, RSA, true, ['verify']);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', publicKey));
    const fingerprint = `SHA256:${base64(new Uint8Array(await crypto.subtle.digest('SHA-256', spki)))}`;
    // Only a non-extractable copy is kept for signing.
    const signingKey = await crypto.subtle.importKey('pkcs8', der, RSA, false, ['sign']);
    return { signingKey, fingerprint };
  } finally {
    der.fill(0);
  }
}

/** The JWT Snowflake verifies: `iss` and `sub` name the uppercased account and user, and `iss` adds the key's fingerprint. */
async function signSnowflakeJwt(identity: SigningIdentity, account: string, user: string, issuedAt: number, lifetimeSeconds: number): Promise<string> {
  const subject = `${account}.${user.toUpperCase()}`;
  const header = base64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64Url(encoder.encode(JSON.stringify({ iss: `${subject}.${identity.fingerprint}`, sub: subject, iat: issuedAt, exp: issuedAt + lifetimeSeconds })));
  const signature = await crypto.subtle.sign(RSA, identity.signingKey, encoder.encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
}

async function materialDigest(material: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(material)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface IssuedJwt {
  readonly jwt: string;
  readonly fingerprint: string;
  readonly usableUntilMs: number;
}

// Keyed by the key's digest; the key itself is never kept.
interface CacheEntry {
  identity?: Promise<SigningIdentity>;
  jwt?: IssuedJwt;
  pending?: Promise<IssuedJwt>;
}

/**
 * Signs Snowflake key-pair JWTs with one bounded in-memory cache. Entries are
 * keyed by scope, candidate, profile, the canonical account and user, and a
 * digest of the key read for the request, so a rotated key, another user or
 * another tenant never reuses a JWT. A JWT is served until its lifetime less
 * the skew has passed; a failed signing fails its requests and is never cached.
 */
export function createSnowflakeKeyPairJwtSigner(options: SnowflakeKeyPairJwtSignerOptions): SnowflakeKeyPairJwtSigner {
  if (typeof options.now !== 'function') configuration('Snowflake key-pair signing requires a clock');
  const cache = new Map<string, CacheEntry>();
  // Every read of the clock is checked, on a cache hit as well as before signing.
  const now = (): number => {
    const ms = options.now();
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_CLOCK_MS) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.clock);
    return ms;
  };

  const admit = (cacheKey: string, entry: CacheEntry, now: number) => {
    if (cache.size >= MAX_ENTRIES) {
      for (const [key, existing] of cache) {
        if (existing.pending === undefined && (existing.jwt === undefined || existing.jwt.usableUntilMs <= now)) cache.delete(key);
      }
    }
    if (cache.size >= MAX_ENTRIES) {
      const oldest = [...cache].find(([, existing]) => existing.pending === undefined) ?? [...cache][0];
      if (oldest !== undefined) cache.delete(oldest[0]);
    }
    cache.set(cacheKey, entry);
  };

  const sign = (profile: SnowflakeKeyPairJwtAuthProfile, cacheKey: string, entry: CacheEntry, material: string, account: string, user: string): Promise<IssuedJwt> => {
    const pending: Promise<IssuedJwt> = (async () => {
      entry.identity ??= signingIdentity(material);
      const identity = await entry.identity;
      const issuedAtMs = now();
      const issuedAt = Math.floor(issuedAtMs / 1000);
      const jwt = await signSnowflakeJwt(identity, account, user, issuedAt, profile.tokenLifetimeSeconds);
      return { jwt, fingerprint: identity.fingerprint, usableUntilMs: (issuedAt + profile.tokenLifetimeSeconds - profile.refreshSkewSeconds) * 1000 };
    })().then((issued) => {
      if (entry.pending === pending) delete entry.pending;
      entry.jwt = issued;
      return issued;
    }, (error: unknown) => {
      if (entry.pending === pending) delete entry.pending;
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
      throw error;
    });
    pending.catch(() => undefined);
    entry.pending = pending;
    return pending;
  };

  const jwtFor = (profile: SnowflakeKeyPairJwtAuthProfile, cacheKey: string, material: string, account: string, user: string): Promise<IssuedJwt> => {
    const at = now();
    const existing = cache.get(cacheKey);
    if (existing?.jwt !== undefined && at < existing.jwt.usableUntilMs) return Promise.resolve(existing.jwt);
    if (existing?.pending !== undefined) return existing.pending;
    if (existing !== undefined) return sign(profile, cacheKey, existing, material, account, user);
    const entry: CacheEntry = {};
    const pending = sign(profile, cacheKey, entry, material, account, user);
    admit(cacheKey, entry, at);
    return pending;
  };

  return {
    authorizer(rawProfile, scope, candidate) {
      const profile = checkedProfile(rawProfile);
      if (!nonEmpty(scope.tenantId) || !nonEmpty(scope.providerTenantId) || !nonEmpty(scope.reference) || !nonEmpty(candidate.candidateId)
        || typeof candidate.read !== 'function' || typeof candidate.readCompanion !== 'function') {
        configuration(SNOWFLAKE_KEYPAIR_MESSAGES.scope);
      }
      const identity = [scope.tenantId, scope.providerTenantId, scope.reference, candidate.candidateId, JSON.stringify(profile)];
      return async (request, context) => {
        context.signal.throwIfAborted();
        // The request is checked before the key or the user is read.
        const account = snowflakeChatAccount(request.method, request.url);
        let user: unknown;
        try { user = await candidate.readCompanion!(profile.userReference); } catch { configuration(SNOWFLAKE_KEYPAIR_MESSAGES.user); }
        if (typeof user !== 'string' || !USER.test(user)) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.user);
        let material: unknown;
        try { material = await candidate.read(); } catch { configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyUnavailable); }
        if (typeof material !== 'string' || material.trim() === '') configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyUnavailable);
        // Bounded before it is hashed or parsed.
        if (material.length > MAX_KEY_LENGTH) configuration(SNOWFLAKE_KEYPAIR_MESSAGES.keyFormat);
        const cacheKey = JSON.stringify([...identity, account, user.toUpperCase(), await materialDigest(material)]);
        const issued = await jwtFor(profile, cacheKey, material, account, user);
        context.signal.throwIfAborted();
        context.registerSensitiveValues(issued.jwt);
        const headers = { ...request.headers };
        for (const name of Object.keys(headers)) {
          const lower = name.toLowerCase();
          if (lower === 'authorization' || lower === TOKEN_TYPE_HEADER) delete headers[name];
        }
        headers['authorization'] = `Bearer ${issued.jwt}`;
        headers[TOKEN_TYPE_HEADER] = 'KEYPAIR_JWT';
        return headers;
      };
    },
  };
}
