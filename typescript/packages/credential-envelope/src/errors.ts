// Every failure mode is its own type, and every one of them is a HARD failure.
// There is no "close enough" path through this package: a mismatch anywhere —
// AAD, encryption context, KEK identity, algorithm, schema — must surface as a
// rejection, never as a partially-trusted plaintext.
//
// Error messages carry IDENTIFIERS only (tenant, binding, slot, versions). They
// never carry plaintext secrets, DEK bytes, or ciphertext, because these strings
// end up in logs and error responses.

export class EnvelopeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EnvelopeError';
  }
}

/** The envelope's own `aad` block disagrees with the AAD the caller expected. */
export class EnvelopeAadMismatchError extends EnvelopeError {
  constructor(field: string, expected: string, actual: string) {
    super(`Envelope AAD mismatch on "${field}": expected ${expected}, envelope carries ${actual}.`);
    this.name = 'EnvelopeAadMismatchError';
  }
}

/** Malformed input: bad field types, unsupported schema/algorithm, wrong sizes. */
export class EnvelopeSchemaError extends EnvelopeError {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeSchemaError';
  }
}

/**
 * AES-GCM authentication failed. This is the transplant/tamper alarm: a swapped
 * ciphertext, a swapped DEK, a rewritten AAD, or a flipped byte all land here.
 */
export class EnvelopeDecryptionError extends EnvelopeError {
  constructor(message = 'Envelope decryption failed: the ciphertext is not authentic under this key and AAD.', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EnvelopeDecryptionError';
  }
}

/** `rewrapEnvelope` was called on a wrapper with no `rewrapDataKey` (no rotation support). */
export class RewrapUnsupportedError extends EnvelopeError {
  constructor() {
    super('This KeyWrapper cannot re-wrap a data key: it does not implement rewrapDataKey().');
    this.name = 'RewrapUnsupportedError';
  }
}

/**
 * The wrapped DEK is not authentic under the encryption context it was
 * presented with: a swapped `wrappedDek` column, a row moved between tenants, a
 * forged `kekVersion`, a corrupted blob.
 *
 * SEPARATE FROM `KeyWrapperError` ON PURPOSE. Both fail closed, but they are
 * opposite operational stories and must not share a retry policy or an alarm.
 * An unavailable KMS is transient — retry behind a warm lease. An inauthentic
 * DEK means a stored row was rewritten: retrying is pointless and treating it
 * as an outage buries the one signal that matters. Wrappers throw this when the
 * KMS reports a context/ciphertext mismatch (AWS KMS `InvalidCiphertextException`,
 * or `AccessDenied` from an encryption-context IAM condition) rather than a
 * transport failure.
 */
export class DataKeyNotAuthenticError extends EnvelopeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DataKeyNotAuthenticError';
  }
}

/**
 * Recognize an authenticity failure WITHOUT relying on `instanceof`.
 *
 * Why this is not paranoia: `instanceof` compares class identity, and a bundler
 * or an npm tree that ends up with two copies of this package gives you two
 * distinct `DataKeyNotAuthenticError` classes. The check then silently returns
 * false and a tamper alarm is reclassified as a retryable outage — the exact
 * failure this error type was introduced to prevent, reintroduced by a
 * packaging accident that no test of either copy would catch. (Observed for
 * real in the BYOK Worker spike, which imported the core through two paths.)
 *
 * The `name` fallback costs nothing and makes the classification robust across
 * copies, realms, and structured-clone boundaries.
 */
export function isDataKeyNotAuthenticError(error: unknown): error is DataKeyNotAuthenticError {
  return (
    error instanceof DataKeyNotAuthenticError ||
    (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'DataKeyNotAuthenticError')
  );
}

/**
 * The KeyWrapper (KMS) could not mint or unwrap a DEK — unreachable, denied,
 * throttled. Callers MUST treat this as fail-closed: no envelope was produced,
 * nothing was stored.
 */
export class KeyWrapperError extends EnvelopeError {
  constructor(operation: string, options?: { cause?: unknown }) {
    super(`Key wrapper failed to ${operation}.`, options);
    this.name = 'KeyWrapperError';
  }
}
