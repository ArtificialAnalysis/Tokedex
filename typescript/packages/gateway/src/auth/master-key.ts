// The MASTER KEY, stored as a verifier.
//
// WHY A VERIFIER AND NOT AN ENVELOPE. The two credential classes in this
// gateway are not the same shape and must not get the same treatment:
//
//   - REUSE credentials (provider API keys) have to be handed back to an
//     upstream verbatim, so the only option is a reversible envelope with the
//     KEK held elsewhere (`control-plane/credential-custody.ts`).
//   - CHECK-ONLY credentials are never handed to anyone. Nothing in this
//     process needs the master key's plaintext back: every use is "is the token
//     the caller presented equal to it?". A one-way keyed verifier answers that
//     exactly, and — unlike an envelope — a compromise of the store yields
//     NOTHING that can be replayed, because there is nothing to decrypt.
//
// Storing a check-only credential reversibly is a strictly worse trade: it buys
// a capability nothing uses and pays for it with a recoverable secret at rest.
// So the master key uses the SAME machinery the virtual keys already use
// (`credential-verifier.ts`) — same `hmac1:v1:<hex>` stored form, same
// install-local verifier root, same constant-time check. One construction, one
// root, one thing to reason about.
//
// WHAT THIS COSTS, stated plainly: the master key becomes unrecoverable. An
// operator who loses it cannot read it back out of `config.json`, because it is
// not in `config.json`. That is the point — it is the same bargain the virtual
// keys took under D1, and the bootstrap notice
// (`formatBootstrapMasterKeyNotice`) is the one and only time the value is
// shown. Recovery is re-issue, not retrieval.

import { GatewayError } from '@tokedex/engine';
import { ACCESS_TOKEN_TYPES, LEGACY_VIRTUAL_KEY_PREFIX, classifyAccessToken } from './access-token.js';
import { computeVerifier, isVerifier, verifyStored } from './credential-verifier.js';
import type { Env } from './verifier-root.js';

/**
 * The stored form for a master key. `hmac1:v1:<hex>`, under the install's
 * verifier root — the caller keeps the plaintext only long enough to show it.
 */
export function computeMasterKeyVerifier(masterKey: string, env: Env): string {
  return computeVerifier(masterKey, env);
}

/**
 * Constant-time check of a presented token against the stored master verifier.
 *
 * Returns false for EVERY failure — absent verifier, malformed record, unknown
 * scheme, wrong token — so a caller cannot distinguish "no master key
 * configured" from "wrong master key". `undefined` is accepted (rather than
 * being a type error at each call site) because the observability and control
 * planes both hold an optional handle to it.
 */
export function verifyMasterKey(token: string, storedVerifier: string | undefined, env: Env): boolean {
  if (storedVerifier === undefined || storedVerifier === '') return false;
  return verifyStored(token, storedVerifier, env);
}

/** True if `value` is a stored verifier rather than a legacy plaintext master key. */
export function isMasterKeyVerifier(value: string): boolean {
  return isVerifier(value);
}

const RESERVED_PREFIXES = [...ACCESS_TOKEN_TYPES.map((type) => `tokedex_${type}_`), LEGACY_VIRTUAL_KEY_PREFIX];

/**
 * Refuse a master key spelled like an access token. The store-mode composition
 * roots call it at boot whenever the plaintext is at hand (a supplied or
 * rotated key); `undefined` means only the verifier is stored and there is
 * nothing to check.
 *
 * In store mode a bearer is routed by its `tokedex_<type>_` prefix before any
 * verifier runs, so a master key starting `tokedex_ik_`, `tokedex_mk_`, `tokedex_vk_` or a
 * reserved secret type would be sent to key verification and never reach the
 * master-key comparison. Refusing it at boot turns a silent lockout, or a
 * credential judged as the wrong kind, into an error that names the fix. The
 * message never echoes the key.
 */
export function assertMasterKeyShapeAllowed(masterKeyToken?: string): void {
  if (masterKeyToken === undefined || classifyAccessToken(masterKeyToken) === 'other') return;
  throw new GatewayError(
    'Configuration',
    `the master key must not start with ${RESERVED_PREFIXES.join(', ')}: ` +
      'those prefixes route a bearer to access-key verification, so the master key would never be checked. ' +
      'Choose a master key without one of these prefixes.',
  );
}

/** The output of `openssl rand -hex 16`, the shortest random key an operator would generate. */
export const MASTER_KEY_MIN_LENGTH = 32;

/**
 * Refuse a supplied master key short enough to guess. Loopback publishing does
 * not protect a guessable key: a web page that rebinds its own name to 127.0.0.1
 * can send it, and the control plane holds no Host check for a bearer, because a
 * bearer is assumed unknown to a hostile page. Called only where a key is about
 * to be set or served with, so a process that merely holds the variable is not
 * stopped by it. The message never echoes the key.
 */
export function assertMasterKeyLength(masterKey: string): void {
  if (masterKey.length >= MASTER_KEY_MIN_LENGTH) return;
  throw new GatewayError(
    'Configuration',
    `the master key must be at least ${String(MASTER_KEY_MIN_LENGTH)} characters. Generate one with \`openssl rand -hex 32\`.`,
  );
}
