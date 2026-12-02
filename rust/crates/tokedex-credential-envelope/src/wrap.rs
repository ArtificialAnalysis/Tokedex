//! The local DEK-wrapping scheme, shared by [`crate::in_memory`] and
//! [`crate::file`].
//!
//! TypeScript implements this twice — once in `credential-envelope` and once in
//! `credential-envelope-file` — and its own comment says the two are
//! "byte-for-byte the scheme `InMemoryKeyWrapper` uses, and deliberately so".
//! Rust has no runtime reason to keep the two apart (the TS split exists so the
//! core can run in a Cloudflare Worker without touching `node:fs`), so the
//! scheme lives here ONCE and neither wrapper can drift from the other.
//!
//! THE FORMAT, which is on-disk state and therefore not free to change:
//!
//!   wrapped := nonce(12 bytes) || AES-256-GCM(key, nonce, aad = info, msg = DEK)
//!   key     := HKDF-SHA256(ikm = KEK generation, salt = empty, info = info)
//!   info    := the canonical encryption-context bytes (see `aad.rs`)
//!
//! One wrapping key per (KEK generation, encryption context). HKDF is the right
//! tool: the context is not secret and not uniformly random, so it belongs in
//! `info`, not in the key material. Empty salt is fine — the IKM is already 256
//! uniformly random bits — and it is what WebCrypto's `deriveKey` is given on
//! the TypeScript side, so the derived bytes match. (HMAC zero-pads a short key
//! to the block size, so an empty salt and HKDF's default all-zero salt are the
//! same extraction.)
//!
//! The context is bound TWICE — through HKDF `info` and as AES-GCM additional
//! data — so a mismatch is unambiguous rather than merely likely.

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use rand::RngCore as _;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::aad::EncryptionContext;
use crate::envelope::DEK_BYTES;
use crate::errors::EnvelopeError;

/// Nonce size for the DEK wrap. Not the envelope's nonce — a different layer.
pub(crate) const WRAP_NONCE_BYTES: usize = 12;

const WRAPPING_KEY_BYTES: usize = 32;

/// Wrap a DEK under one KEK generation and one encryption context.
pub(crate) fn wrap_dek(
    generation: &[u8],
    dek: &[u8],
    context: &EncryptionContext,
) -> Result<Vec<u8>, EnvelopeError> {
    let info = context.canonicalize()?;
    let wrapping_key = derive_wrapping_key(generation, &info)?;
    let cipher = Aes256Gcm::new_from_slice(&wrapping_key)
        .map_err(|_| EnvelopeError::schema("Derived wrapping key has the wrong length."))?;
    let mut nonce = vec![0_u8; WRAP_NONCE_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let body = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: dek,
                aad: &info,
            },
        )
        .map_err(|_| EnvelopeError::schema("Wrapping the data key failed."))?;
    let mut out = nonce;
    out.extend_from_slice(&body);
    Ok(out)
}

/// Unwrap a DEK. The context is used VERBATIM — the caller built it from what
/// the envelope CLAIMS, so a forged identity produces a context the wrap was
/// never made under.
pub(crate) fn unwrap_dek(
    generation: &[u8],
    wrapped: &[u8],
    context: &EncryptionContext,
) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    if wrapped.len() <= WRAP_NONCE_BYTES {
        return Err(EnvelopeError::not_authentic(
            "Wrapped data key is truncated.",
        ));
    }
    let info = context.canonicalize()?;
    let wrapping_key = derive_wrapping_key(generation, &info)?;
    let cipher = Aes256Gcm::new_from_slice(&wrapping_key)
        .map_err(|_| EnvelopeError::schema("Derived wrapping key has the wrong length."))?;
    let (nonce, body) = wrapped.split_at(WRAP_NONCE_BYTES);
    // Wrapped under a different context (another tenant, another binding,
    // another KEK generation) or simply corrupted — either way, not authentic.
    let dek = cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: body,
                aad: &info,
            },
        )
        .map_err(|_| {
            EnvelopeError::not_authentic(
                "Wrapped data key failed authentication under this encryption context.",
            )
        })?;
    let dek = Zeroizing::new(dek);
    if dek.len() != DEK_BYTES {
        return Err(EnvelopeError::not_authentic(
            "Unwrapped data key has the wrong length.",
        ));
    }
    Ok(dek)
}

fn derive_wrapping_key(
    generation: &[u8],
    info: &[u8],
) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    let hkdf = Hkdf::<Sha256>::new(Some(&[]), generation);
    let mut okm = Zeroizing::new(vec![0_u8; WRAPPING_KEY_BYTES]);
    hkdf.expand(info, &mut okm)
        .map_err(|_| EnvelopeError::schema("Could not derive a wrapping key."))?;
    Ok(okm)
}
