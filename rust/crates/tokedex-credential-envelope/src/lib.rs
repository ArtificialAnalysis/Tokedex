//! `tokedex-credential-envelope` — envelope encryption for BYOK credentials.
//!
//! Port of the TypeScript packages `@tokedex/credential-envelope` and
//! `@tokedex/credential-envelope-file`. TypeScript is conformance canon: this
//! crate matches its observable behaviour, and the AAD/encryption-context bytes
//! are pinned against the SHARED vector at
//! `conformance/vectors/credential-envelope/aad-canonicalization.json`
//! (`tests/aad_vector.rs`), not against a Rust-local table.
//!
//!   Store path:   `seal_envelope(secret, aad, wrapper)`  → store `serialize_envelope(..)`
//!   Lease path:   `open_envelope(envelope, aad, wrapper)` → plaintext, in RAM, briefly
//!   Rotation:     `rewrap_envelope(envelope, wrapper)`    → same ciphertext, new KEK
//!
//! ── TWO STRUCTURAL DIFFERENCES FROM TYPESCRIPT, BOTH DELIBERATE ─────────────
//!
//! 1. ONE CRATE, NOT TWO PACKAGES. TS splits the file-KEK wrapper into
//!    `credential-envelope-file` so the core can run in a Cloudflare Worker
//!    without importing `node:fs`. Rust has no such runtime boundary, and
//!    keeping them together means the local DEK-wrapping scheme — which TS must
//!    maintain in two places, byte-for-byte identical, by hand — exists here
//!    exactly once (`wrap.rs`). Nothing about the stored bytes changes.
//!
//! 2. SYNCHRONOUS. TS is async because WebCrypto is. AES-GCM and HKDF are not
//!    async in Rust, and the gateway's controller build path is synchronous.
//!
//! Neither changes what is bound, what is refused, or what lands on disk.

pub mod aad;
pub mod durable_publish;
pub mod envelope;
pub mod errors;
pub mod file;
pub mod in_memory;
pub mod key_wrapper;
mod time;
mod wrap;

pub use aad::{
    AAD_FIELDS, EncryptionContext, EnvelopeAad, KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY,
    MAX_SAFE_INTEGER, assert_aad_equals, canonicalize_aad, encryption_context_from_aad,
};
pub use durable_publish::{
    ExclusiveFileLock, PublishMode, durable_publish, fsync_dir, restrict_secret_path,
    with_exclusive_file_lock,
};
pub use envelope::{
    DEK_BYTES, ENVELOPE_ALGORITHM, ENVELOPE_SCHEMA_VERSION, Envelope, NONCE_BYTES, StoredEnvelope,
    deserialize_envelope, open_envelope, rewrap_envelope, seal_envelope, serialize_envelope,
};
pub use errors::EnvelopeError;
pub use file::{
    FileKekError, FileKeyWrapper, FileKeyWrapperOptions, KEK_FILE_FORMAT, KEK_FILE_NAME,
};
pub use in_memory::{InMemoryKeyWrapper, InMemoryKeyWrapperOptions};
pub use key_wrapper::{GeneratedDataKey, KeyWrapper, RewrappedDataKey};
