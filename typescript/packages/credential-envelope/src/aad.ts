// The binding layer: what every envelope is welded to.
//
// spec/credential-envelopes.md pins the authenticated identity and exact encoding.
// The same five fields do double duty:
//
//   - canonicalized to bytes, they are the AES-GCM AAD over the credential
//     ciphertext (so a transplanted ciphertext fails to authenticate); and
//   - flattened to a string map, they are the KMS ENCRYPTION CONTEXT for the DEK
//     wrap/unwrap (so a transplanted wrapped DEK fails to unwrap, and CloudTrail
//     names the tenant on every unwrap).
//
// Both layers are welded to the same identity, which is the property the
// transplant tests exercise.

import { EnvelopeSchemaError } from './errors.js';
import { concatBytes, utf8 } from './webcrypto.js';

export interface EnvelopeAad {
  readonly tenantId: string;
  readonly credentialBindingId: string;
  readonly providerSlot: string;
  readonly credentialVersion: number;
  readonly schemaVersion: number;
}

// Field names in the ONE canonical order (lexicographic by field name). Changing
// this array changes every AAD byte string, which would make every stored
// envelope unopenable — it is part of the on-disk format, not a style choice.
const AAD_FIELDS = ['credentialBindingId', 'credentialVersion', 'providerSlot', 'schemaVersion', 'tenantId'] as const;

// Domain separation. Prefixing the canonical bytes with a label + version means
// these bytes can never be confused with some other canonicalized structure, and
// gives us a clean way to introduce a v3 canonicalization later.
//
// v1 was sorted-key `JSON.stringify`. It is GONE, and the label moved with it —
// see the CANONICALIZATION block below. A label that names a version must never
// name two different encodings, even one that never reached a stored envelope.
const AAD_DOMAIN = 'tokedex/credential-envelope/aad/v2\n';
const CONTEXT_DOMAIN = 'tokedex/credential-envelope/encryption-context/v2\n';

// Reserved encryption-context keys. The KEK identity rides in the context (see
// `withKekIdentity`), so an AAD field may never collide with these names.
export const KEK_ID_CONTEXT_KEY = 'kekId';
export const KEK_VERSION_CONTEXT_KEY = 'kekVersion';

// ── CANONICALIZATION (normative) ────────────────────────────────────────────
//
// WHY THIS IS NOT JSON ANY MORE. Until now both canonicalizations
// were `JSON.stringify` of a sorted map. Under AWS that was survivable because
// KMS canonicalizes `EncryptionContext` itself; under GCP the AAD is one opaque
// byte string, so OUR encoding IS the cryptographic protocol — and the protocol
// was "whatever this runtime's JSON encoder does". Measured, one context:
//
//   JS   JSON.stringify : {"providerSlot":"équipe/api",...}
//   PY   json.dumps     : {"providerSlot": "équipe/api", ...}
//
// Two independent causes: Python inserts a space after `,` and `:` (diverges on
// EVERY context, not just exotic ones), and `ensure_ascii=True` escapes
// non-ASCII. serde_json agrees with neither. Same context, three AADs, and the
// row does not decrypt on another runtime.
//
// The rule: a
// cryptographic input must not be normalised by a runtime-defined character
// class — nor SERIALISED by a runtime-defined encoder.
//
// THE ENCODING. Everything is length-prefixed binary. There are no delimiters
// and no escaping, so there is nothing to disagree about: no whitespace, no
// escape policy, no number formatting, no key-order primitive.
//
//   u64        8 bytes, BIG-ENDIAN, unsigned.
//   str(s)     u64(byte length of UTF-8(s)) || UTF-8(s)
//
//   AAD     := AAD_DOMAIN                       (UTF-8, ends in \n)
//              u64(5)                           field count, always 5
//              for each field in AAD_FIELDS order:
//                str(field name)
//                u8 type tag                    0x01 string, 0x02 uint
//                str(value)   if string
//                u64(value)   if uint
//
//   CONTEXT := CONTEXT_DOMAIN                   (UTF-8, ends in \n)
//              u64(entry count)
//              for each entry, sorted by the UTF-8 BYTES of the key:
//                str(key) str(value)
//
// EVERY QUESTION A PORT COULD ANSWER DIFFERENTLY, PINNED:
//
//   Field set / order   Fixed. Exactly the five names in `AAD_FIELDS`, in that
//                       order, always all five. Not data-dependent, so a port
//                       cannot sort them with its own primitive. Field names
//                       are ON THE WIRE even though the order is fixed: it
//                       costs nothing and turns a port's field-order mistake
//                       into a byte mismatch at a nameable offset.
//   Text                UTF-8, no BOM. Never UTF-16, never escaped — the
//                       length prefix counts BYTES, not code units, so a port
//                       measuring `.length` on a UTF-16 string diverges loudly
//                       on the first astral codepoint instead of silently.
//   Integers            u64 big-endian, fixed 8 bytes. Never decimal text, so
//                       `7`, `7.0`, `"7"` and `007` cannot collide. Accepted
//                       range is [0, 2^53-1] (`Number.MAX_SAFE_INTEGER`) so all
//                       three languages can represent every legal value; a port
//                       with real u64 MUST reject above it rather than encode a
//                       value TypeScript could not have produced.
//   Delimiters          None. Length prefixes ARE the framing, so no tenant id
//                       or provider slot can smuggle a field boundary. This is
//                       strictly stronger than the JSON-escaping argument the
//                       old comment made, because it does not depend on an
//                       escaping policy being identical in three languages.
//   Empty vs missing    AAD: all five fields REQUIRED and strings must be
//                       non-empty, so neither is representable. Context: a
//                       present key with an empty value encodes as a real entry
//                       with length 0 and is therefore distinguishable from an
//                       absent key (which changes the entry count).
//   Unicode norm.       NONE. Bytes are taken exactly as given. NFC "é" and NFD
//                       "e"+U+0301 are DIFFERENT AADs and the vector pins both.
//                       Stated because "none" is a decision: normalising would
//                       mean shipping an identical Unicode database in three
//                       runtimes forever, and the standard already forbids
//                       runtime-defined normalisation of cryptographic input.
//   Unknown fields      REJECTED, never dropped and never carried. Dropping
//                       looks safe — the extra field is not encoded, so nothing
//                       rides along unauthenticated — but it is the wrong
//                       failure: a caller who adds `region` believing they have
//                       bound it gets a silent under-binding. Hard error.
//   Key ordering        Context entries sort by the UTF-8 BYTES of the key, via
//                       `compareUtf8` — NOT `Array.prototype.sort`. Measured:
//                       for keys U+FFFD and U+10000, JS `.sort()` (UTF-16 code
//                       units, surrogates D800+ < FFFD) orders them the OPPOSITE
//                       way from Python `sorted()` and Rust `str` Ord (both
//                       codepoint/UTF-8 order). That is a second, independent
//                       cross-language divergence that was sitting in this same
//                       function, and it is exactly the "runtime-defined
//                       primitive" defect again. UTF-8 byte order is the one
//                       all three can implement without a shared library.
//   Duplicate keys      Rejected. Unrepresentable in a JS object, but a port
//                       building a context from a list can hold two, and which
//                       one wins is a runtime-defined answer.
//   Schema version      TWO INDEPENDENT VERSIONS, deliberately. The domain label
//                       versions the ENCODING (these rules); the `schemaVersion`
//                       FIELD versions the envelope payload and is bound into
//                       the AAD like any other field. Changing either changes
//                       every byte. An envelope cannot lie about its
//                       `schemaVersion` (it fails to authenticate), and bytes
//                       produced under a future encoding cannot be mistaken for
//                       these (different domain label).
//
// THE PINNED BYTES LIVE IN conformance/vectors/credential-envelope/aad-canonicalization.json
// — one file, read by every language. Do not restate them per port.

/** Canonical AAD bytes: the domain label, then the length-prefixed frame above. */
export function canonicalizeAad(aad: EnvelopeAad): Uint8Array {
  const validated = validateAad(aad);
  const chunks: Uint8Array[] = [utf8(AAD_DOMAIN), u64be(AAD_FIELDS.length)];
  for (const field of AAD_FIELDS) {
    chunks.push(lengthPrefixed(field));
    const value = validated[field];
    if (typeof value === 'string') {
      chunks.push(Uint8Array.of(TAG_STRING), lengthPrefixed(value));
    } else {
      chunks.push(Uint8Array.of(TAG_UINT), u64be(value));
    }
  }
  return concatAll(chunks);
}

/**
 * The AAD as a KMS encryption context. AWS KMS contexts are string→string, so
 * the two integers become decimal strings; `validateAad` has already rejected
 * anything that could stringify ambiguously.
 */
export function encryptionContextFromAad(aad: EnvelopeAad): Record<string, string> {
  const validated = validateAad(aad);
  return {
    credentialBindingId: validated.credentialBindingId,
    credentialVersion: String(validated.credentialVersion),
    providerSlot: validated.providerSlot,
    schemaVersion: String(validated.schemaVersion),
    tenantId: validated.tenantId,
  };
}

/**
 * Add the wrapping key's identity to an encryption context.
 *
 * WHY THE KEK IDENTITY IS IN THE CONTEXT AND NOT IN THE AES-GCM AAD: the
 * envelope must survive KEK rotation as a two-field update with the customer
 * ciphertext untouched (spec/credential-envelopes.md, "Opening, wrappers and rotation"). Binding
 * kekId/kekVersion into the credential ciphertext would force a re-encrypt on
 * every rotation. Binding them into the DEK-wrap layer instead gets the same
 * guarantee — "an envelope lying about its wrapping key" fails to unwrap —
 * while leaving the ciphertext alone.
 *
 * CONTRACT FOR KeyWrapper IMPLEMENTORS (both halves are required, or the lie
 * check does not hold):
 *   - `generateDataKey` MUST call this with its OWN current kekId/kekVersion and
 *     wrap under the resulting context, then report those same values back.
 *   - `unwrapDataKey` MUST use the context it is handed VERBATIM — the core
 *     builds it from the identity the envelope CLAIMS, so a forged kekVersion
 *     produces a context the wrap was never made under.
 */
export function withKekIdentity(context: Record<string, string>, kekId: string, kekVersion: number): Record<string, string> {
  if (kekId.trim() === '') throw new EnvelopeSchemaError('kekId must be a non-empty string.');
  assertSafeInteger(kekVersion, 'kekVersion');
  if (KEK_ID_CONTEXT_KEY in context || KEK_VERSION_CONTEXT_KEY in context) {
    throw new EnvelopeSchemaError(`Encryption context already carries a "${KEK_ID_CONTEXT_KEY}"/"${KEK_VERSION_CONTEXT_KEY}" entry.`);
  }
  return { ...context, [KEK_ID_CONTEXT_KEY]: kekId, [KEK_VERSION_CONTEXT_KEY]: String(kekVersion) };
}

/**
 * Canonical bytes for an encryption context — the wrapper-side equivalent of
 * `canonicalizeAad`, exported because every KeyWrapper implementation needs the
 * SAME bytes for the same map regardless of key insertion order (AWS KMS sorts
 * internally; local implementations must too).
 */
export function canonicalizeEncryptionContext(context: Record<string, string>): Uint8Array {
  if (typeof context !== 'object' || context === null) throw new EnvelopeSchemaError('Encryption context must be an object.');
  // Sorted by UTF-8 BYTES, never by `.sort()` — see "Key ordering" above.
  const keys = Object.keys(context).sort(compareUtf8);
  const chunks: Uint8Array[] = [utf8(CONTEXT_DOMAIN), u64be(keys.length)];
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as string;
    if (key === '') throw new EnvelopeSchemaError('Encryption context keys must be non-empty.');
    // Unrepresentable in a JS object, but a port building the map from a list
    // can hold two — and the sort has put them adjacent, so this is the check
    // every port runs at the same point.
    if (index > 0 && keys[index - 1] === key) throw new EnvelopeSchemaError(`Encryption context has a duplicate key "${key}".`);
    const value = context[key];
    if (typeof value !== 'string') throw new EnvelopeSchemaError(`Encryption context entry "${key}" must be a string.`);
    chunks.push(lengthPrefixed(key), lengthPrefixed(value));
  }
  return concatAll(chunks);
}

// ── Encoding primitives ─────────────────────────────────────────────────────

const TAG_STRING = 0x01;
const TAG_UINT = 0x02;

/**
 * Unsigned 64-bit big-endian. Written as two 32-bit halves rather than via
 * `BigInt` so the hot path allocates nothing exotic and the code reads the same
 * as the Rust/Python ports will. The range check is not defensive dressing: it
 * is the pinned [0, 2^53-1] contract, enforced where the bytes are made.
 */
function u64be(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new EnvelopeSchemaError(`Cannot encode ${String(value)} as a canonical unsigned integer.`);
  }
  const bytes = new Uint8Array(8);
  const high = Math.floor(value / 0x1_0000_0000);
  const low = value >>> 0;
  bytes[0] = (high >>> 24) & 0xff;
  bytes[1] = (high >>> 16) & 0xff;
  bytes[2] = (high >>> 8) & 0xff;
  bytes[3] = high & 0xff;
  bytes[4] = (low >>> 24) & 0xff;
  bytes[5] = (low >>> 16) & 0xff;
  bytes[6] = (low >>> 8) & 0xff;
  bytes[7] = low & 0xff;
  return bytes;
}

/** `u64(byte length) || UTF-8 bytes`. The length counts BYTES, never code units. */
function lengthPrefixed(text: string): Uint8Array {
  const bytes = utf8(text);
  return concatBytes(u64be(bytes.length), bytes);
}

/**
 * Byte-lexicographic comparison of two strings' UTF-8 encodings.
 *
 * This exists because `Array.prototype.sort()` compares UTF-16 code units,
 * which disagrees with UTF-8 byte order (and with codepoint order) for every
 * astral character: a surrogate pair starts at 0xD800, so JS sorts U+10000
 * BEFORE U+FFFD while Rust's `str` Ord and Python's `sorted` put it after.
 * Comparing the encoded bytes is what all three can agree on.
 */
function compareUtf8(left: string, right: string): number {
  const a = utf8(left);
  const b = utf8(right);
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = (a[index] as number) - (b[index] as number);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function concatAll(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Structural validation. Anything surprising is a hard error, never a coercion.
 *
 * UNKNOWN FIELDS ARE REJECTED. This used to DROP them, on the reasoning that an
 * unencoded field cannot ride along unauthenticated — true, and the wrong
 * failure mode. A caller who adds `region` to the AAD has stated an intent to
 * bind it; dropping honours the letter (nothing unauthenticated is carried) and
 * inverts the meaning (the thing they meant to authenticate silently is not).
 * The whole point of an AAD is that its field set is exact, so a field outside
 * the set is a caller error, not an input to normalise away.
 */
export function validateAad(aad: EnvelopeAad): EnvelopeAad {
  if (typeof aad !== 'object' || aad === null) throw new EnvelopeSchemaError('AAD must be an object.');
  for (const key of Object.keys(aad)) {
    if (!(AAD_FIELDS as ReadonlyArray<string>).includes(key)) {
      throw new EnvelopeSchemaError(`AAD carries unknown field "${key}"; the field set is exactly ${AAD_FIELDS.join(', ')}.`);
    }
  }
  const tenantId = assertNonEmptyString(aad.tenantId, 'tenantId');
  const credentialBindingId = assertNonEmptyString(aad.credentialBindingId, 'credentialBindingId');
  const providerSlot = assertNonEmptyString(aad.providerSlot, 'providerSlot');
  assertSafeInteger(aad.credentialVersion, 'credentialVersion');
  assertSafeInteger(aad.schemaVersion, 'schemaVersion');
  return {
    tenantId,
    credentialBindingId,
    providerSlot,
    credentialVersion: aad.credentialVersion,
    schemaVersion: aad.schemaVersion,
  };
}

/** Field-by-field comparison; the differing field is named in the error. */
export function assertAadEquals(actual: EnvelopeAad, expected: EnvelopeAad, onMismatch: (field: string, expected: string, actual: string) => Error): void {
  for (const field of AAD_FIELDS) {
    if (actual[field] !== expected[field]) throw onMismatch(field, JSON.stringify(expected[field]), JSON.stringify(actual[field]));
  }
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new EnvelopeSchemaError(`AAD field "${field}" must be a non-empty string.`);
  return value;
}

function assertSafeInteger(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new EnvelopeSchemaError(`AAD field "${field}" must be a non-negative safe integer.`);
  }
}
