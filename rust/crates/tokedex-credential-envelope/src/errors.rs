//! Every failure mode is its own variant, and every one of them is a HARD
//! failure. Port of `credential-envelope/src/errors.ts`; TypeScript is
//! conformance canon and this matches its observable behaviour.
//!
//! There is no "close enough" path through this crate: a mismatch anywhere —
//! AAD, encryption context, KEK identity, algorithm, schema — surfaces as an
//! `Err`, never as a partially-trusted plaintext.
//!
//! Error messages carry IDENTIFIERS only (tenant, binding, slot, versions).
//! They never carry plaintext secrets, DEK bytes, or ciphertext, because these
//! strings end up in logs and error responses.

use thiserror::Error;

/// The one error type this crate returns.
///
/// WHY ONE ENUM AND NOT SIX STRUCTS. TypeScript needs six classes because
/// `instanceof` is how a caller tells "the KMS is down" from "this row was
/// rewritten". Rust gets the same discrimination from one enum, exhaustively —
/// a caller that adds an arm cannot forget one, which is the property the TS
/// side has to buy with `isDataKeyNotAuthenticError`'s name fallback.
#[derive(Debug, Error)]
pub enum EnvelopeError {
    /// Malformed input: bad field types, unsupported schema/algorithm, wrong
    /// sizes. (TS `EnvelopeSchemaError`.)
    #[error("{0}")]
    Schema(String),

    /// The envelope's own `aad` block disagrees with the AAD the caller
    /// expected. (TS `EnvelopeAadMismatchError`.)
    #[error(
        "Envelope AAD mismatch on \"{field}\": expected {expected}, envelope carries {actual}."
    )]
    AadMismatch {
        field: String,
        expected: String,
        actual: String,
    },

    /// AES-GCM authentication failed. This is the transplant/tamper alarm: a
    /// swapped ciphertext, a swapped DEK, a rewritten AAD, or a flipped byte
    /// all land here. (TS `EnvelopeDecryptionError`.)
    #[error("{0}")]
    Decryption(String),

    /// `rewrap_envelope` was called on a wrapper with no rotation support.
    /// (TS `RewrapUnsupportedError`.)
    #[error("This KeyWrapper cannot re-wrap a data key: it does not implement rewrap_data_key().")]
    RewrapUnsupported,

    /// The wrapped DEK is not authentic under the encryption context it was
    /// presented with: a swapped `wrappedDek` column, a row moved between
    /// tenants, a forged `kekVersion`, a corrupted blob.
    ///
    /// SEPARATE FROM [`EnvelopeError::KeyWrapper`] ON PURPOSE. Both fail
    /// closed, but they are opposite operational stories and must not share a
    /// retry policy or an alarm. An unavailable KMS is transient — retry behind
    /// a warm lease. An inauthentic DEK means a stored row was rewritten:
    /// retrying is pointless and treating it as an outage buries the one signal
    /// that matters. (TS `DataKeyNotAuthenticError`.)
    #[error("{0}")]
    DataKeyNotAuthentic(String),

    /// The key wrapper (KMS, KEK file) could not mint or unwrap a DEK —
    /// unreachable, denied, throttled. Callers MUST treat this as fail-closed:
    /// no envelope was produced, nothing was stored. (TS `KeyWrapperError`.)
    ///
    /// The cause travels with it — TS attaches it as `{ cause }`, and the
    /// gateway's custody guard prints it. A wrapped error that drops its cause
    /// turns "the KEK directory is unwritable" into "something failed".
    #[error("Key wrapper failed to {operation}: {cause}")]
    KeyWrapper {
        operation: String,
        #[source]
        cause: Box<dyn std::error::Error + Send + Sync>,
    },
}

impl EnvelopeError {
    /// Malformed input.
    #[must_use]
    pub fn schema(message: impl Into<String>) -> Self {
        Self::Schema(message.into())
    }

    /// The default AES-GCM authentication failure, worded as TS words it.
    #[must_use]
    pub fn decryption() -> Self {
        Self::Decryption(
            "Envelope decryption failed: the ciphertext is not authentic under this key and AAD."
                .to_owned(),
        )
    }

    /// The wrapped DEK is not authentic under its claimed identity.
    #[must_use]
    pub fn not_authentic(message: impl Into<String>) -> Self {
        Self::DataKeyNotAuthentic(message.into())
    }

    /// Tamper alarm or transport failure? Never retry the former.
    #[must_use]
    pub const fn is_data_key_not_authentic(&self) -> bool {
        matches!(self, Self::DataKeyNotAuthentic(_))
    }
}
