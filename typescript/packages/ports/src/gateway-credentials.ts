/**
 * Shared public-gateway credential grammar.
 *
 * This is deliberately a gateway boundary contract, not an Engine or provider
 * concern. It accepts opaque credentials only; each gateway variant still owns which
 * routes, carriers, verifiers, scopes, and error envelopes it supports.
 */
export const MAX_CREDENTIAL_TOKEN_LENGTH = 512;

// This includes the scheme and delimiter. It is deliberately larger than a
// maximum token plus one space, so valid credentials retain ordinary multiple
// ASCII-space delimiter tolerance while an unbounded delimiter run is rejected
// before regex matching.
export const MAX_BEARER_AUTHORIZATION_LENGTH = 1024;

const CREDENTIAL_TOKEN = /^[\x21-\x2b\x2d-\x7e]{1,512}$/;
const BEARER_AUTHORIZATION = /^Bearer +([\x21-\x2b\x2d-\x7e]{1,512})$/i;

/**
 * Validates an opaque credential before a verifier, KV lookup, or provider
 * credential path. ASCII comma is excluded because HTTP combines repeated
 * fields with commas and no supported carrier is a credential list.
 */
export function isGatewayCredentialToken(value: string): boolean {
  return (
    value.length <= MAX_CREDENTIAL_TOKEN_LENGTH && CREDENTIAL_TOKEN.test(value)
  );
}

/** Throws a token-free configuration error for credential creation paths. */
export function assertGatewayCredentialToken(value: string): void {
  if (!isGatewayCredentialToken(value)) {
    throw new RangeError(
      "credential must be 1..512 visible ASCII characters, excluding comma",
    );
  }
}

/**
 * Extracts the one supported Authorization carrier. The scheme is
 * case-insensitive; only ASCII spaces delimit it from the token. `undefined`
 * is intentionally one result for missing and malformed values so callers can
 * retain their existing non-oracular authentication errors.
 */
export function parseGatewayBearerAuthorization(
  value: string | undefined,
): string | undefined {
  if (value === undefined || value.length > MAX_BEARER_AUTHORIZATION_LENGTH)
    return undefined;
  return BEARER_AUTHORIZATION.exec(value)?.[1];
}
