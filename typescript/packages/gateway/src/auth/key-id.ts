import { randomInt } from 'node:crypto';

const ULID_LENGTH = 26;

// Crockford base32: no I, L, O or U — the characters that invite transcription
// errors and the one that forms unintended words.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_PATTERN = new RegExp(`^[${CROCKFORD}]{${ULID_LENGTH}}$`);

/**
 * A ULID: 48 bits of millisecond timestamp then 80 bits of randomness, encoded
 * Crockford base32.
 *
 * Chosen over a UUID because it sorts by creation time — an operator listing
 * keys sees them in mint order without a separate timestamp column — while
 * still being opaque. Hand-rolled rather than taking a dependency: it is a
 * dozen lines, and this package pulls no runtime dependencies for the same
 * supply-chain reason the KMS signer is hand-rolled.
 */
export function generateKeyId(now: number = Date.now()): string {
  const time = keyIdTimePrefix(now);
  let random = '';
  for (let index = 0; index < 16; index += 1) {
    // randomInt, not Math.random: a predictable suffix would let an attacker
    // enumerate plausible keyIds, which is a lookup oracle even though the
    // keyId is public.
    random += CROCKFORD[randomInt(32)];
  }
  return time + random;
}

/**
 * The first 10 characters of every key id minted at `ms` (its timestamp): an
 * id minted at that millisecond or later sorts after it, one minted earlier
 * before it, so a store that lists ids in order can start at a time.
 */
export function keyIdTimePrefix(ms: number): string {
  let time = '';
  let remaining = Math.max(0, Math.floor(ms));
  for (let index = 0; index < 10; index += 1) {
    time = CROCKFORD[remaining % 32] + time;
    remaining = Math.floor(remaining / 32);
  }
  return time;
}
