// @tokedex/credential-envelope — envelope encryption for BYOK credentials.
//
// Store path:  sealEnvelope(secret, aad, wrapper)  → store serializeEnvelope(...)
// Lease path:  openEnvelope(envelope, aad, wrapper) → plaintext, in RAM, briefly
// Rotation:    rewrapEnvelope(envelope, wrapper)    → same ciphertext, new KEK
//
// WebCrypto only, no dependencies: the same build runs in a Cloudflare Worker
// and under Node 20+.

export {
  assertAadEquals,
  canonicalizeAad,
  canonicalizeEncryptionContext,
  encryptionContextFromAad,
  validateAad,
  withKekIdentity,
  KEK_ID_CONTEXT_KEY,
  KEK_VERSION_CONTEXT_KEY,
  type EnvelopeAad,
} from './aad.js';
export { base64ToBytes, bytesToBase64, Base64DecodeError } from './base64.js';
export {
  deserializeEnvelope,
  openEnvelope,
  rewrapEnvelope,
  sealEnvelope,
  serializeEnvelope,
  DEK_BYTES,
  ENVELOPE_ALGORITHM,
  ENVELOPE_SCHEMA_VERSION,
  NONCE_BYTES,
  type Envelope,
  type StoredEnvelope,
} from './envelope.js';
export {
  DataKeyNotAuthenticError,
  isDataKeyNotAuthenticError,
  EnvelopeAadMismatchError,
  EnvelopeDecryptionError,
  EnvelopeError,
  EnvelopeSchemaError,
  KeyWrapperError,
  RewrapUnsupportedError,
} from './errors.js';
export { InMemoryKeyWrapper, type InMemoryKeyWrapperOptions } from './in-memory-key-wrapper.js';
export type { EncryptionContextFor, GeneratedDataKey, KeyWrapper, RewrappedDataKey } from './key-wrapper.js';
export { WebCryptoUnavailableError } from './webcrypto.js';
