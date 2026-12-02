//! The KMS port. Port of `credential-envelope/src/key-wrapper.ts`.
//!
//! This is the ONLY seam between the envelope core and whatever holds the KEK —
//! a local `0600` file, an OS keychain, or a real KMS. Nothing above this line
//! knows which one it is talking to.
//!
//! ONE DELIBERATE SHAPE DIFFERENCE FROM TYPESCRIPT: these methods are
//! SYNCHRONOUS. TS must be async because WebCrypto is; Rust's AES-GCM and HKDF
//! are not. The observable behaviour — what is bound, what is refused, what is
//! returned — is identical, and a future network-backed wrapper can block or
//! carry its own runtime without changing this trait's contract.

use zeroize::Zeroizing;

use crate::aad::EncryptionContext;
use crate::errors::EnvelopeError;

/// A freshly minted DEK, in plaintext (for immediate use) and wrapped.
pub struct GeneratedDataKey {
    /// The 256-bit DEK. Zeroized when dropped; it must never be logged,
    /// stored, or serialized.
    pub plaintext_key: Zeroizing<Vec<u8>>,
    /// `Encrypt_KEK(DEK)` — safe to store beside the record.
    pub wrapped_key: Vec<u8>,
    /// Which key wrapped it.
    pub kek_id: String,
    /// Which rotation generation of that key — drives the lazy re-wrap walk.
    pub kek_version: u64,
}

/// The result of moving a wrapped DEK onto the current KEK generation.
pub struct RewrappedDataKey {
    pub wrapped_key: Vec<u8>,
    pub kek_id: String,
    pub kek_version: u64,
}

pub trait KeyWrapper {
    /// Mint a fresh 256-bit DEK and return it both in plaintext and wrapped
    /// under the KEK.
    ///
    /// The implementation MUST bind its own kekId/kekVersion into the context
    /// it actually wraps under — [`EncryptionContext::with_kek_identity`] — and
    /// report the same values back, so that an envelope cannot later lie about
    /// which key wrapped it.
    ///
    /// # Errors
    /// Implementation-defined; [`EnvelopeError::KeyWrapper`] for transport.
    fn generate_data_key(
        &self,
        encryption_context: &EncryptionContext,
    ) -> Result<GeneratedDataKey, EnvelopeError>;

    /// Unwrap a stored DEK. The context arrives fully formed (AAD fields PLUS
    /// the KEK identity the envelope CLAIMS) and MUST be used verbatim: any
    /// difference from the wrap-time context — a swapped row, a forged version
    /// — has to fail.
    ///
    /// # Errors
    /// [`EnvelopeError::DataKeyNotAuthentic`] when the blob is not authentic
    /// under this context; [`EnvelopeError::KeyWrapper`] for transport.
    fn unwrap_data_key(
        &self,
        wrapped: &[u8],
        encryption_context: &EncryptionContext,
    ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError>;

    /// Whether this wrapper can rotate. TypeScript expresses "cannot" by
    /// omitting the method; a Rust trait cannot, so the capability is a
    /// predicate and `rewrap_envelope` checks it BEFORE calling — which is what
    /// keeps "this wrapper does not rotate" from being reported as a wrapper
    /// transport failure.
    fn supports_rewrap(&self) -> bool {
        false
    }

    /// Move an already-wrapped DEK onto the CURRENT KEK generation — the
    /// rotation walk's primitive.
    ///
    /// `source_context` is the context the DEK was wrapped under (AAD fields +
    /// the KEK identity the envelope claims). `base_context` is the AAD-derived
    /// context WITHOUT any KEK identity; the implementation stamps its own
    /// current identity onto it and reports back what it used.
    ///
    /// # Errors
    /// [`EnvelopeError::RewrapUnsupported`] by default.
    fn rewrap_data_key(
        &self,
        _wrapped: &[u8],
        _source_context: &EncryptionContext,
        _base_context: &EncryptionContext,
    ) -> Result<RewrappedDataKey, EnvelopeError> {
        Err(EnvelopeError::RewrapUnsupported)
    }
}
