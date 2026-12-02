// Access-token v2 on the gateway side: minting, and verification against a
// key's stored secret generations.
//
// The grammar itself (parse, classify, preview, checksum) lives in
// `@tokedex/gateway-dashboard/access-token-grammar` and is re-exported here,
// so a pasted token is judged by the same code in the browser as on the request
// path. It sits in the dashboard package because the dependency already runs
// gateway -> dashboard; the reverse would be a cycle.
//
// Verification is the existing `hmac1:v1` verifier over the FULL token, so the
// type, keyId and checksum are all bound into the digest.

import { randomInt } from 'node:crypto';
import { isGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';
import {
  ACCESS_TOKEN_SECRET_LENGTH,
  BASE62_ALPHABET,
  classifyAccessToken,
  formatAccessToken,
  parseAccessToken,
  type AccessTokenType,
} from '@tokedex/gateway-dashboard/access-token-grammar';
import type { KeyType, SnapshotKey, SnapshotSecret } from './access-types.js';
import { generateKeyId } from './key-id.js';
import { computeVerifier, constantTimeEquals } from './credential-verifier.js';
import type { Env } from './verifier-root.js';

export * from '@tokedex/gateway-dashboard/access-token-grammar';

export interface MintedAccessToken {
  readonly type: AccessTokenType;
  /** Public. Safe to log, display and put in a URL. */
  readonly keyId: string;
  /** SHOWN ONCE. The caller surfaces it and stores only `computeVerifier(token, env)`. */
  readonly token: string;
}

/**
 * Mint a fresh token of any registered type. `now` feeds the keyId's time half:
 * fixtures pass 0, which the secret scanner's test allowlist recognises.
 */
export function mintAccessToken(type: AccessTokenType, now?: number): MintedAccessToken {
  return mintAccessTokenFor(type, generateKeyId(now));
}

/**
 * A fresh secret for a key that already has its id: a rotation, a transfer or
 * a pickup keeps the key id, so usage, continuations and audit stay joined.
 */
export function mintAccessTokenFor(type: AccessTokenType, keyId: string): MintedAccessToken {
  let secret = '';
  // randomInt rejection-samples, so every base62 digit is uniform; a byte
  // modulo 62 would favour the first eight digits.
  for (let index = 0; index < ACCESS_TOKEN_SECRET_LENGTH; index += 1) secret += BASE62_ALPHABET.charAt(randomInt(62));
  return { type, keyId, token: formatAccessToken(type, keyId, secret) };
}

/**
 * The index of the stored verifier the presented token matches, or -1.
 *
 * One HMAC however many generations are live (at most two during a rotation's
 * grace), then a constant-time comparison against every verifier with no early
 * exit, so which generation matched is not visible in the timing. A verifier of
 * another scheme simply never matches, and a token outside the carrier grammar
 * is -1 like any other miss, without reading the root. A misconfigured or
 * unavailable verifier root still throws, exactly as `computeVerifier` does:
 * that is a custody failure to surface, not an answer about this token.
 */
export function matchVerifiers(token: string, verifiers: readonly string[], env: Env): number {
  if (verifiers.length === 0 || !isGatewayCredentialToken(token)) return -1;
  const presented = computeVerifier(token, env);
  let matched = -1;
  verifiers.forEach((stored, index) => {
    if (constantTimeEquals(presented, stored) && matched === -1) matched = index;
  });
  return matched;
}

/** The access-token families that name a snapshot key. */
export type KeyTokenFamily = 'ik' | 'mk';

const FAMILY_KEY_TYPE: Readonly<Record<KeyTokenFamily, KeyType>> = { ik: 'inference', mk: 'management' };

export interface MatchedKeySecret {
  readonly family: KeyTokenFamily;
  readonly key: SnapshotKey;
  readonly secret: SnapshotSecret;
}

/**
 * The snapshot key a presented token is a live secret of: routed by prefix to
 * one of `families`, looked up by the id it names, then ONE HMAC against the
 * key's live generations, and a superseded secret only within its grace.
 * Undefined for every failure, so an unknown or mistyped id, a wrong secret
 * and an ended grace window look alike; the key's state is not judged here
 * (`keyDecision`).
 */
export function matchKeySecret(
  token: string,
  keys: ReadonlyMap<string, SnapshotKey>,
  families: readonly KeyTokenFamily[],
  env: Env,
  nowMs: number,
): MatchedKeySecret | undefined {
  const family = classifyAccessToken(token);
  if (family !== 'ik' && family !== 'mk') return undefined;
  if (!families.includes(family)) return undefined;
  const keyId = parseAccessToken(token, [family])?.keyId;
  const key = keyId === undefined ? undefined : keys.get(keyId);
  if (key === undefined || key.type !== FAMILY_KEY_TYPE[family]) return undefined;
  const matched = matchVerifiers(token, key.secrets.map((secret) => secret.verifier), env);
  const secret = matched < 0 ? undefined : key.secrets[matched];
  if (secret === undefined || (secret.notAfterMs !== null && nowMs >= secret.notAfterMs)) return undefined;
  return { family, key, secret };
}
