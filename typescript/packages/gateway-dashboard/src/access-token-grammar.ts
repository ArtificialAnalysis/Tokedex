// The access-token v2 grammar: the one definition of what a `tokedex_` token looks
// like, shared by the gateway (which mints and verifies tokens) and the
// dashboard (which checks a pasted token offline and discards its secret).
//
// PURE AND SELF-CONTAINED: no imports at all, no DOM, no `node:*`. The gateway
// re-exports this module from `auth/access-token.ts`, the dashboard bundles it
// into the browser, and another implementation can be written from this file
// and `conformance/vectors/access-token/token-v2.json` alone.
//
//     tokedex_<type>_<keyId>_<secret><checksum>             exactly 87 ASCII characters
//
//   type      `ik` inference key and `mk` management key: bearer credentials.
//             `ss` session, `iv` invite and `rs` reset: secrets that share the
//             format so scanners catch them, but never authenticate a request.
//   keyId     26-character Crockford ULID. PUBLIC: the key's handle.
//   secret    43 base62 characters, 43 × log2(62) ≈ 256 bits.
//   checksum  6 base62 characters: CRC-32 of everything before it.
//
// The checksum is public and proves nothing about possession. It lets a scanner
// or a paste field reject a typo or a random look-alike without a round trip,
// and lets the gateway drop noise before it spends an HMAC.

export const ACCESS_TOKEN_TYPES = ['ik', 'mk', 'ss', 'iv', 'rs'] as const;

export type AccessTokenType = (typeof ACCESS_TOKEN_TYPES)[number];

/**
 * The types a bearer header may carry. A session, invite or reset secret parses
 * only where its caller asks for that type, so none of them can stand in for a
 * key on `/v1` or the control plane.
 */
export const BEARER_TOKEN_TYPES = ['ik', 'mk'] as const satisfies readonly AccessTokenType[];

export type BearerTokenType = (typeof BEARER_TOKEN_TYPES)[number];

export const ACCESS_TOKEN_LENGTH = 87;
export const ACCESS_TOKEN_SECRET_LENGTH = 43;
export const ACCESS_TOKEN_CHECKSUM_LENGTH = 6;

/** Digit values 0..61 in exactly this order: the checksum encoding depends on it. */
export const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** The legacy virtual-key prefix. Unchecksummed, and routed by prefix like the rest. */
export const LEGACY_VIRTUAL_KEY_PREFIX = 'tokedex_vk_';

const TYPE_ALTERNATION = ACCESS_TOKEN_TYPES.join('|');
/** A keyId's pattern source: a ULID in Crockford base32, uppercase, so no I, L, O or U. */
export const ACCESS_TOKEN_KEY_ID = '[0-9A-HJKMNP-TV-Z]{26}';
const KEY_ID_PATTERN = new RegExp(`^${ACCESS_TOKEN_KEY_ID}$`);
const SECRET_PATTERN = new RegExp(`^[0-9A-Za-z]{${ACCESS_TOKEN_SECRET_LENGTH}}$`);
const ACCESS_TOKEN_PATTERN = new RegExp(
  `^tokedex_(${TYPE_ALTERNATION})_(${ACCESS_TOKEN_KEY_ID})_([0-9A-Za-z]{${ACCESS_TOKEN_SECRET_LENGTH}})([0-9A-Za-z]{${ACCESS_TOKEN_CHECKSUM_LENGTH}})$`,
);

/**
 * The secret-scanner rule shipped in `.gitleaks.toml` and documented for
 * TruffleHog. RE2 and ECMAScript read it identically. The token is capture
 * group 1.
 *
 * The leading boundary consumes one character instead of using `\b`, because
 * `\b` never fires between `_` and `t` (`X_tokedex_ik_…` would be missed). There is
 * no trailing boundary: RE2 has no lookahead, and a consuming one would swallow
 * the newline or comma the next token's leading boundary needs, so a list of
 * tokens would report every other one. An over-long run still matching is a
 * false positive on a string no key produces, which is the safe side.
 */
export const ACCESS_TOKEN_SCANNER_PATTERN = `(?:^|[^0-9A-Za-z])(tokedex_(?:${TYPE_ALTERNATION})_${ACCESS_TOKEN_KEY_ID}_[0-9A-Za-z]{${ACCESS_TOKEN_SECRET_LENGTH + ACCESS_TOKEN_CHECKSUM_LENGTH}})`;

/**
 * Test tokens are minted at time 0, so their keyId starts with ten zeros; a
 * real key's never does. The scanner allowlists exactly that form, which keeps
 * the rule live in test paths.
 */
export const ACCESS_TOKEN_TEST_ALLOWLIST_PATTERN = `^tokedex_(?:${TYPE_ALTERNATION})_0000000000`;

export interface ParsedAccessToken {
  readonly type: AccessTokenType;
  readonly keyId: string;
  readonly secret: string;
}

// ── Checksum ─────────────────────────────────────────────────────────────────

// CRC-32/ISO-HDLC: reflected polynomial 0xEDB88320, init and xorout 0xFFFFFFFF.
// The same function as zlib's `crc32`, Python's `binascii.crc32` and Rust's
// `crc32fast`, so every port can check the vectors with its standard library.
const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let byte = 0; byte < 256; byte += 1) {
    let crc = byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[byte] = crc >>> 0;
  }
  return table;
})();

/**
 * CRC-32 of an ASCII string. Each UTF-16 code unit is read as one byte, which is
 * the standard CRC of the string's bytes only for ASCII; every caller passes
 * text the grammar has already confined to ASCII.
 */
export function crc32(ascii: string): number {
  let crc = 0xffffffff;
  for (let index = 0; index < ascii.length; index += 1) {
    crc = (CRC_TABLE[(crc ^ ascii.charCodeAt(index)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Base62, big-endian, left-padded with `0`. 62^6 > 2^32, so six digits hold any CRC. */
function encodeBase62(value: number, width: number): string {
  let digits = '';
  let remaining = value;
  for (let index = 0; index < width; index += 1) {
    digits = BASE62_ALPHABET.charAt(remaining % 62) + digits;
    remaining = Math.floor(remaining / 62);
  }
  return digits;
}

/** The six checksum characters for `tokedex_<type>_<keyId>_<secret>`. */
export function accessTokenChecksum(body: string): string {
  return encodeBase62(crc32(body), ACCESS_TOKEN_CHECKSUM_LENGTH);
}

// ── Building, parsing and display ────────────────────────────────────────────

export function isAccessTokenType(value: string): value is AccessTokenType {
  return (ACCESS_TOKEN_TYPES as readonly string[]).includes(value);
}

/**
 * Assemble a token from its parts and append the checksum. Minting draws the
 * parts (`mintAccessToken` in the gateway); vectors and fixtures pass fixed
 * ones. Throws on parts outside the grammar: that is a caller bug, never input.
 */
export function formatAccessToken(type: AccessTokenType, keyId: string, secret: string): string {
  if (!isAccessTokenType(type) || !KEY_ID_PATTERN.test(keyId) || !SECRET_PATTERN.test(secret)) {
    throw new RangeError('an access token needs a registered type, a 26-character ULID and 43 base62 characters');
  }
  const body = `tokedex_${type}_${keyId}_${secret}`;
  return body + accessTokenChecksum(body);
}

/**
 * Split a token into its parts, or `null`. Every malformation (length, charset,
 * separator, a type outside `accept`, checksum) is the same `null` and nothing
 * throws, because the caller must answer "malformed" exactly as it answers
 * "unknown key".
 *
 * `accept` is required so every call site states which types it takes: `/v1`
 * takes only `ik`, the control plane only `mk`, and the session, invite and
 * reset handlers only their own type.
 */
export function parseAccessToken(token: string, accept: readonly AccessTokenType[]): ParsedAccessToken | null {
  if (typeof token !== 'string' || token.length !== ACCESS_TOKEN_LENGTH) return null;
  const match = ACCESS_TOKEN_PATTERN.exec(token);
  if (match === null) return null;
  const [, type, keyId, secret, checksum] = match;
  if (type === undefined || keyId === undefined || secret === undefined || checksum === undefined) return null;
  if (!isAccessTokenType(type) || !accept.includes(type)) return null;
  // Plain comparison: the checksum is public, so there is no timing to protect.
  if (accessTokenChecksum(token.slice(0, ACCESS_TOKEN_LENGTH - ACCESS_TOKEN_CHECKSUM_LENGTH)) !== checksum) return null;
  return { type, keyId, secret };
}

/** Well-formed as any registered type, checksum included. For scanners, docs and paste fields. */
export function isWellFormedAccessToken(token: string): boolean {
  return parseAccessToken(token, ACCESS_TOKEN_TYPES) !== null;
}

export type AccessTokenFamily = AccessTokenType | 'vk' | 'other';

/**
 * Prefix-only routing: which check a presented credential belongs to. It
 * verifies nothing, not even the checksum, so the answer only picks a path;
 * `parseAccessToken` and the verifier still decide.
 */
export function classifyAccessToken(token: string): AccessTokenFamily {
  if (typeof token !== 'string' || token.length < 11 || !token.startsWith('tokedex_') || token.charAt(10) !== '_') return 'other';
  const type = token.slice(8, 10);
  if (isAccessTokenType(type)) return type;
  if (token.startsWith(LEGACY_VIRTUAL_KEY_PREFIX)) return 'vk';
  return 'other';
}

/**
 * `tokedex_ik_<keyId>_…`: identifies the key exactly and discloses nothing. No
 * leading secret characters, which would narrow a search and are the usual
 * mistake in masked renderings.
 */
export function accessTokenPreview(type: AccessTokenType, keyId: string): string {
  return `tokedex_${type}_${keyId}_…`;
}
