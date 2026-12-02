// Credential verifier storage and checking.
//
// STORED FORM
//
//     hmac1:v1:<hex>          hex = HMAC-SHA-256(verifier root, full token)
//     └────┘ └┘
//     scheme  scheme version
//
// Two segments, not one, and D2 is explicit about why: a bare version number
// says "this is the format we use, slightly newer", while a SCHEME name says
// "this is which construction produced it". If we ever move to a password-style
// KDF or an HSM-backed check, the stored records must be able to say which one
// they came from — and prefixing that after the fact is exactly the migration
// nobody wants.
//
// WHAT THIS IS DELIBERATELY NOT: a multi-scheme registry with concurrent
// verification. D2 rules that out as over-building for a swap we have not
// chosen. `verifyStored` dispatches on the discriminator and knows one scheme;
// an unknown one is a hard rejection, not a fallback. Adding a second scheme
// later is a small, obvious edit here — which is the point of the discriminator
// existing now rather than the machinery existing now.
//
// WHY HMAC AND NOT A PASSWORD KDF: these are 256-bit server-minted random
// secrets, not human passwords. There is nothing to brute-force, so an
// expensive KDF would buy nothing and cost a per-request stall on the hot path.
// (The SEC roadmap says this directly: "do not use fast bearer verification for
// passwords or an expensive password KDF for random API tokens.") What the key
// buys is that a stolen store is not offline-checkable — the property an
// unsalted digest fails.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';
import { verifierRoot, type Env } from './verifier-root.js';

export const VERIFIER_SCHEME = 'hmac1';
export const VERIFIER_SCHEME_VERSION = 'v1';
const PREFIX = `${VERIFIER_SCHEME}:${VERIFIER_SCHEME_VERSION}:`;

/**
 * The verification seam D2 asks for. One implementation today; the interface
 * exists so a second one is a swap rather than a rewrite of every call site.
 */
export interface VerifierScheme {
  /** Discriminator written into the stored form. */
  readonly scheme: string;
  /** Compute the stored verifier for a freshly minted token. */
  computeVerifier(token: string, env: Env): string;
  /** Constant-time check of a presented token against a stored verifier. */
  verify(token: string, stored: string, env: Env): boolean;
}

export const hmac1: VerifierScheme = {
  scheme: VERIFIER_SCHEME,

  computeVerifier(token: string, env: Env): string {
    return `${PREFIX}${digest(token, env)}`;
  },

  verify(token: string, stored: string, env: Env): boolean {
    if (!stored.startsWith(PREFIX)) return false;
    return constantTimeEquals(stored, `${PREFIX}${digest(token, env)}`);
  },
};

/**
 * Verify a presented token against a stored verifier.
 *
 * Returns false for every failure — wrong secret, malformed record, unknown
 * scheme — because the caller must not be able to tell those apart. An error
 * type per failure mode would be a probing oracle in a function whose only
 * legitimate answers are yes and no.
 */
export function verifyStored(token: string, stored: string, env: Env): boolean {
  const separator = stored.indexOf(':');
  if (separator <= 0) return false;
  const scheme = stored.slice(0, separator);
  // Single known scheme, by design (D2). Unknown → reject, never fall back to
  // a plaintext comparison, which is how "support the old format too" becomes
  // an accidental bypass.
  if (scheme !== VERIFIER_SCHEME) return false;
  return hmac1.verify(token, stored, env);
}

/** The stored form for a freshly minted token. The token itself is never kept. */
export function computeVerifier(token: string, env: Env): string {
  assertGatewayCredentialToken(token);
  return hmac1.computeVerifier(token, env);
}

/** True if `value` looks like a stored verifier rather than a legacy plaintext key. */
export function isVerifier(value: string): boolean {
  return value.startsWith(`${VERIFIER_SCHEME}:`);
}

// KNOWN-ANSWER VECTORS DERIVED FROM THIS FUNCTION ARE REGENERATED FROM HERE, and
// only from here. A port's hard-coded expected digest pins that port against its
// OWN recorded history, not against this one: if the derivation changes and
// someone regenerates the value by running the port, its test stays green while
// cross-language parity silently disappears. Whenever this derivation changes,
// regenerate every port's vector from TypeScript.
function digest(token: string, env: Env): string {
  // `env` reaches the ROOT, not merely the feature flag. It once
  // called `verifierRoot()` bare while `authenticate` threaded `env` only to the
  // flag check — so a caller supplying an env got the flag from their dict and
  // the root from the process. It looked like injection and was not.
  return createHmac('sha256', verifierRoot(env)).update(token).digest('hex');
}

/**
 * Constant-time comparison of two same-length strings.
 *
 * VERIFIED GAP, recorded rather than left implicit. On 2026-08-04 both
 * comparison sites in this package were swapped for `left === right` and the
 * ENTIRE workspace suite was re-run: 2576 passing, 0 failing. Nothing we have
 * detects the substitution — not the auth suite, not the sentinel canary.
 *
 * That is expected, and it is why there is no test here. A timing assertion on
 * a shared CI runner is either flaky or so loose it passes for anything, and a
 * timing test that cannot fail would be a check that reads as coverage without
 * being it — the failure this repo spent a wave cataloguing. Declining to write
 * it is the deliberate choice; the mutation run is what turns "we think nothing
 * catches this" into "we measured that nothing catches this".
 *
 * So the property rests on `timingSafeEqual` being correct and on this call
 * site continuing to use it. The durable guard is a lint rule banning `===` on
 * credential-shaped values, which is filed with the linter recommendation.
 *
 * The length check leaks length, exactly as Node's own `timingSafeEqual`
 * contract does — it throws on a length mismatch, so callers must branch first.
 *
 * Exported for `matchVerifiers` (`access-token.ts`), which compares one digest
 * against several stored generations and must use this same comparison.
 */
export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
