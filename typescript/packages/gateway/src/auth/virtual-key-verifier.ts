// Virtual-key record minting and checking.

import { computeVerifier, verifyStored } from './credential-verifier.js';
import { mintToken, parseToken } from './virtual-key-token.js';
import type { Env } from './verifier-root.js';

export interface MintedVirtualKey {
  /**
   * The bearer token, in the caller's hands and NOWHERE ELSE. Show it to the
   * operator once and drop it; there is no path that can produce it again.
   */
  readonly token: string;
  /**
   * What goes in the store. Contains the public id and the verifier — no part
   * of the token — so persisting this is not a disclosure.
   */
  readonly entry: { readonly keyId: string; readonly verifier: string };
}

/**
 * Mint a virtual key: a token to show once, and the record to persist.
 *
 * Returning the two SEPARATELY is the show-once contract expressed in types.
 * A single object carrying both would be persisted whole by the first caller in
 * a hurry, which is precisely how a "show once" credential quietly becomes a
 * stored one. The caller must destructure, surface `token`, and store `entry`.
 */
export function mintVirtualKey(now: number | undefined, env: Env): MintedVirtualKey {
  const { keyId, token } = mintToken(now);
  // MINT AND VERIFY MUST RESOLVE THE SAME ROOT. `env` is threaded here as well as
  // through the verify path because a mint signing under one root while verify
  // checks against another is worse than the unthreaded behaviour it replaced —
  // it would write verifiers that nothing can ever check.
  return { token, entry: { keyId, verifier: computeVerifier(token, env) } };
}

export interface VerifiableKeyRecord {
  /** Public ULID. The lookup key. */
  readonly keyId: string;
  /** `hmac1:v1:<hex>`. */
  readonly verifier: string;
}

/**
 * Find the record a token claims to be, then check it.
 *
 * LOOKUP BY keyId, THEN COMPARE — the order matters twice over. It keeps
 * verification O(1) rather than HMAC-ing the token once per stored key, and it
 * means the expensive-ish path is only ever walked for a token that at least
 * names something real.
 *
 * The unavoidable side effect is that a wrong keyId is cheaper to reject than a
 * wrong secret, which is an enumeration signal for keyIds. That is acceptable
 * BECAUSE THE keyId IS PUBLIC BY CONSTRUCTION (D1) — it appears in dashboards,
 * logs and audit events already. The secret comparison, the one that must not
 * leak, is constant-time.
 */
export function verifyAgainstRecords<T extends VerifiableKeyRecord>(
  token: string,
  records: ReadonlyArray<T>,
  env: Env
): T | undefined {
  const parsed = parseToken(token);
  if (parsed === null) return undefined;
  const record = records.find((candidate) => candidate.keyId === parsed.keyId);
  if (record === undefined) return undefined;
  // The FULL token is verified, not just its secret half: that binds the keyId
  // into the digest, so a record cannot be matched by a token claiming a
  // different id whose secret happens to collide.
  return verifyStored(token, record.verifier, env) ? record : undefined;
}
