// The virtual-key token format.
//
//     tokedex_vk_<keyId>_<secret>
//
// Two halves with opposite handling rules, which is the whole point of the
// format:
//
//   keyId   PUBLIC. A ULID. Safe in dashboards, logs, audit events, and URLs.
//           It is what a revoke call names and what a stored record is found
//           by, so none of those surfaces ever needs the secret.
//   secret  ≥256 random bits, shown EXACTLY ONCE at mint, never stored, never
//           logged. The store keeps only a keyed verifier over the whole token.
//
// A bare UUID must never BE the secret (122 bits, and UUIDs get logged as
// identifiers by convention). The split exists so that the identifier can be
// treated casually and the secret cannot.

import { randomBytes } from 'node:crypto';
import { ULID_PATTERN, generateKeyId } from './key-id.js';

export const TOKEN_PREFIX = 'tokedex_vk_';
/** 32 bytes = 256 bits, the floor D1 pins. */
export const SECRET_BYTES = 32;

export interface MintedToken {
  /** Public identifier. Safe to log, display, and put in a URL. */
  readonly keyId: string;
  /**
   * The full bearer token. SHOWN ONCE — the caller must surface it to the
   * operator and then drop it. Nothing in this codebase may persist it.
   */
  readonly token: string;
}

/** Mint a fresh token. The secret half exists only in the returned string. */
export function mintToken(now?: number): MintedToken {
  const keyId = generateKeyId(now);
  // base64url: no padding, no `_` ambiguity with our separator... except that
  // base64url DOES use `_`. That is exactly why `parseToken` splits on the
  // first two separators only and treats the remainder as the secret.
  const secret = randomBytes(SECRET_BYTES).toString('base64url');
  return { keyId, token: `${TOKEN_PREFIX}${keyId}_${secret}` };
}

export interface ParsedToken {
  readonly keyId: string;
  readonly secret: string;
}

/**
 * Split a presented token into its public and secret halves, or `null` if it is
 * not one of ours.
 *
 * Returning `null` rather than throwing is deliberate: an unparseable token is
 * an ordinary authentication failure, not an exceptional condition, and the
 * caller must produce the SAME rejection for "malformed" as for "unknown" —
 * anything else tells a prober which of their guesses was structurally right.
 */
export function parseToken(token: string): ParsedToken | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const rest = token.slice(TOKEN_PREFIX.length);
  const separator = rest.indexOf('_');
  if (separator <= 0) return null;
  const keyId = rest.slice(0, separator);
  const secret = rest.slice(separator + 1);
  // The secret half may itself contain `_` (base64url), so only the FIRST
  // separator after the keyId is structural.
  if (!ULID_PATTERN.test(keyId) || secret === '') return null;
  return { keyId, secret };
}

/**
 * A display form for a token that must never be shown in full again:
 * `tokedex_vk_<keyId>_…`. The keyId is public, so this identifies the key precisely
 * while disclosing nothing — no leading secret characters, which would narrow a
 * brute force and are the usual mistake in "masked" renderings.
 */
export function tokenPreview(keyId: string): string {
  return `${TOKEN_PREFIX}${keyId}_…`;
}
