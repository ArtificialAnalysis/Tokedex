//! Envelope encryption — the credential store path and lease path, minus the I/O.
//! Port of `credential-envelope/src/envelope.ts`.
//!
//! One fresh 256-bit DEK per record ("one leaked DEK exposes one credential,
//! not the table"), AES-256-GCM with a fresh 12-byte nonce, the five AAD fields
//! welded into the ciphertext, the same five plus the KEK identity welded into
//! the DEK wrap. Nothing here touches a database, a network, or a file: seal in,
//! envelope out — so "no partial writes on failure" is structural rather than
//! something callers have to remember.

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::aad::{EnvelopeAad, assert_aad_equals, canonicalize_aad, encryption_context_from_aad};
use crate::errors::EnvelopeError;
use crate::key_wrapper::KeyWrapper;
use crate::time::now_iso8601;

/// The envelope payload version — bound into the AAD like any other field, and
/// independent of the AAD encoding's own domain-label version.
pub const ENVELOPE_SCHEMA_VERSION: u64 = 1;
/// The one algorithm this build understands.
pub const ENVELOPE_ALGORITHM: &str = "AES-256-GCM";
/// 256-bit DEK.
pub const DEK_BYTES: usize = 32;
/// GCM's nominal IV size — never reused; per-record DEKs make reuse moot.
pub const NONCE_BYTES: usize = 12;

/// The in-memory envelope. Mirrors the stored JSON exactly, except that the
/// three opaque blobs are bytes rather than base64 — base64 belongs to the
/// storage boundary ([`serialize_envelope`]), not to the value you hold in RAM.
///
/// Deliberately absent: the plaintext credential, the raw DEK, and any
/// operational field. Deliberately NOT given a `Display`: nothing on this type
/// is secret, but adding stringification to crypto types is how secret-adjacent
/// values end up in logs, so the crate declines the habit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    pub schema_version: u64,
    pub ciphertext: Vec<u8>,
    pub nonce: Vec<u8>,
    pub algorithm: String,
    pub wrapped_dek: Vec<u8>,
    pub kek_id: String,
    pub kek_version: u64,
    pub aad: EnvelopeAad,
    pub created_at: String,
    /// Set by [`rewrap_envelope`] when a KEK rotation re-wraps the DEK.
    pub rewrapped_at: Option<String>,
}

/// The storage form: base64 for the blobs, safe for a JSON column or the
/// gateway's `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEnvelope {
    pub schema_version: u64,
    pub ciphertext: String,
    pub nonce: String,
    pub algorithm: String,
    pub wrapped_dek: String,
    pub kek_id: String,
    pub kek_version: u64,
    pub aad: EnvelopeAad,
    pub created_at: String,
    /// Absent and `null` both mean "never re-wrapped" on the way IN (TS reads
    /// `stored.rewrappedAt ?? null`). On the way OUT it is always written, as
    /// `null` when unset — TS's `serializeEnvelope` emits the key
    /// unconditionally, and the two languages may write the same store file.
    #[serde(default)]
    pub rewrapped_at: Option<String>,
}

/// Encrypt one credential.
///
/// `secret` is the caller's plaintext (a provider API key). It is read once and
/// never retained. On ANY failure — wrapper unreachable, denied, bad input —
/// this returns `Err` and no envelope exists, so there is nothing half-written
/// to clean up.
///
/// # Errors
/// [`EnvelopeError::Schema`] for a bad AAD or a wrapper that returned a
/// malformed DEK; [`EnvelopeError::KeyWrapper`] when the wrapper failed.
pub fn seal_envelope(
    secret: &[u8],
    aad: &EnvelopeAad,
    wrapper: &dyn KeyWrapper,
) -> Result<Envelope, EnvelopeError> {
    aad.validate()?;
    assert_schema_version(aad.schema_version)?;

    let context = encryption_context_from_aad(aad)?;
    let generated = call_wrapper(wrapper.generate_data_key(&context), "mint a data key")?;
    non_empty_field(&generated.kek_id, "kekId")?;
    assert_version(generated.kek_version, "kekVersion")?;
    if generated.plaintext_key.len() != DEK_BYTES {
        return Err(EnvelopeError::schema(format!(
            "Data key must be {DEK_BYTES} bytes (AES-256), got {}.",
            generated.plaintext_key.len()
        )));
    }

    let mut nonce = vec![0_u8; NONCE_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let aad_bytes = canonicalize_aad(aad)?;
    let cipher = aes_256_gcm(&generated.plaintext_key)?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: secret,
                aad: &aad_bytes,
            },
        )
        .map_err(|_| EnvelopeError::schema("AES-256-GCM encryption failed."))?;

    Ok(Envelope {
        schema_version: ENVELOPE_SCHEMA_VERSION,
        ciphertext,
        nonce,
        algorithm: ENVELOPE_ALGORITHM.to_owned(),
        wrapped_dek: generated.wrapped_key,
        kek_id: generated.kek_id,
        kek_version: generated.kek_version,
        aad: aad.clone(),
        created_at: now_iso8601(),
        rewrapped_at: None,
    })
}

/// Decrypt one credential.
///
/// `expected_aad` is the identity the CALLER believes this row has
/// (reconstructed from its own columns) — not the identity the envelope
/// asserts. The two are compared before any crypto runs, and the same bytes then
/// have to satisfy AES-GCM, so a rewritten `aad` block fails just as hard as a
/// swapped ciphertext.
///
/// # Errors
/// [`EnvelopeError::AadMismatch`] when the envelope's identity is not the
/// expected one; [`EnvelopeError::DataKeyNotAuthentic`] when the wrapped DEK is
/// not authentic; [`EnvelopeError::Decryption`] when the ciphertext is not
/// authentic under its key and AAD.
pub fn open_envelope(
    envelope: &Envelope,
    expected_aad: &EnvelopeAad,
    wrapper: &dyn KeyWrapper,
) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    expected_aad.validate()?;
    assert_envelope_shape(envelope)?;
    // ORDER IS LOAD-BEARING: shape and AAD are checked BEFORE the wrapper is
    // touched, so a mismatch costs ZERO KMS calls. Two consequences worth
    // keeping: the KMS cannot be used as a tampering oracle, and a probe costs
    // the operator nothing in spend or rate limit. Do not "optimise" this by
    // unwrapping first — a failed decrypt would be the same answer at a price.
    assert_aad_equals(&envelope.aad, expected_aad)?;

    // The context is built from what the envelope CLAIMS its wrapping key is, so
    // a forged kekId/kekVersion asks for an unwrap under a context the wrap was
    // never made under.
    let context = encryption_context_from_aad(expected_aad)?
        .with_kek_identity(&envelope.kek_id, envelope.kek_version)?;
    let dek = call_wrapper(
        wrapper.unwrap_data_key(&envelope.wrapped_dek, &context),
        "unwrap the data key",
    )?;
    let aad_bytes = canonicalize_aad(expected_aad)?;
    let cipher = aes_256_gcm(&dek)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&envelope.nonce),
            Payload {
                msg: &envelope.ciphertext,
                aad: &aad_bytes,
            },
        )
        .map_err(|_| EnvelopeError::decryption())?;
    Ok(Zeroizing::new(plaintext))
}

/// KEK rotation, the cheap way: move the wrapped DEK from the key the envelope
/// names onto the wrapper's CURRENT key, then update two fields plus
/// `rewrapped_at`. The credential ciphertext and nonce are carried across
/// byte-identically — that is what makes the rotation walk a metadata update
/// instead of a re-encrypt of every customer credential.
///
/// # Errors
/// [`EnvelopeError::RewrapUnsupported`] when the wrapper cannot rotate;
/// otherwise as [`open_envelope`].
pub fn rewrap_envelope(
    envelope: &Envelope,
    wrapper: &dyn KeyWrapper,
) -> Result<Envelope, EnvelopeError> {
    assert_envelope_shape(envelope)?;
    envelope.aad.validate()?;
    if !wrapper.supports_rewrap() {
        return Err(EnvelopeError::RewrapUnsupported);
    }
    let base_context = encryption_context_from_aad(&envelope.aad)?;
    let source_context = base_context.with_kek_identity(&envelope.kek_id, envelope.kek_version)?;
    let rewrapped = call_wrapper(
        wrapper.rewrap_data_key(&envelope.wrapped_dek, &source_context, &base_context),
        "re-wrap the data key onto the current KEK",
    )?;
    non_empty_field(&rewrapped.kek_id, "kekId")?;
    assert_version(rewrapped.kek_version, "kekVersion")?;
    let next = Envelope {
        wrapped_dek: rewrapped.wrapped_key,
        kek_id: rewrapped.kek_id,
        kek_version: rewrapped.kek_version,
        rewrapped_at: Some(now_iso8601()),
        ..envelope.clone()
    };
    // A re-wrap that altered the credential ciphertext would mean the rotation
    // walk is quietly re-encrypting data — a correctness and cost bug, and a
    // sign the wrapper is doing something other than what it claims.
    if next.ciphertext != envelope.ciphertext || next.nonce != envelope.nonce {
        return Err(EnvelopeError::schema(
            "Re-wrap must not alter the credential ciphertext or nonce.",
        ));
    }
    Ok(next)
}

// --- storage boundary --------------------------------------------------------

/// The base64 storage form.
///
/// # Errors
/// [`EnvelopeError::Schema`] when the envelope does not validate.
pub fn serialize_envelope(envelope: &Envelope) -> Result<StoredEnvelope, EnvelopeError> {
    assert_envelope_shape(envelope)?;
    Ok(StoredEnvelope {
        schema_version: envelope.schema_version,
        ciphertext: BASE64.encode(&envelope.ciphertext),
        nonce: BASE64.encode(&envelope.nonce),
        algorithm: envelope.algorithm.clone(),
        wrapped_dek: BASE64.encode(&envelope.wrapped_dek),
        kek_id: envelope.kek_id.clone(),
        kek_version: envelope.kek_version,
        aad: envelope.aad.clone(),
        created_at: envelope.created_at.clone(),
        rewrapped_at: envelope.rewrapped_at.clone(),
    })
}

/// Read a stored envelope back.
///
/// # Errors
/// [`EnvelopeError::Schema`] for bad base64, an unsupported algorithm or schema
/// version, a wrong-length nonce, or an AAD that does not validate.
pub fn deserialize_envelope(stored: &StoredEnvelope) -> Result<Envelope, EnvelopeError> {
    if stored.algorithm != ENVELOPE_ALGORITHM {
        return Err(EnvelopeError::schema(format!(
            "Unsupported envelope algorithm \"{}\"; expected {ENVELOPE_ALGORITHM}.",
            stored.algorithm
        )));
    }
    let envelope = Envelope {
        schema_version: stored.schema_version,
        ciphertext: decode_base64(&stored.ciphertext, "ciphertext")?,
        nonce: decode_base64(&stored.nonce, "nonce")?,
        algorithm: ENVELOPE_ALGORITHM.to_owned(),
        wrapped_dek: decode_base64(&stored.wrapped_dek, "wrappedDek")?,
        kek_id: stored.kek_id.clone(),
        kek_version: stored.kek_version,
        aad: stored.aad.clone(),
        created_at: stored.created_at.clone(),
        rewrapped_at: stored.rewrapped_at.clone(),
    };
    assert_envelope_shape(&envelope)?;
    Ok(envelope)
}

// --- internals ---------------------------------------------------------------

fn aes_256_gcm(dek: &[u8]) -> Result<Aes256Gcm, EnvelopeError> {
    Aes256Gcm::new_from_slice(dek).map_err(|_| {
        EnvelopeError::schema(format!(
            "Data key must be {DEK_BYTES} bytes (AES-256), got {}.",
            dek.len()
        ))
    })
}

fn assert_envelope_shape(envelope: &Envelope) -> Result<(), EnvelopeError> {
    assert_schema_version(envelope.schema_version)?;
    if envelope.algorithm != ENVELOPE_ALGORITHM {
        return Err(EnvelopeError::schema(format!(
            "Unsupported envelope algorithm \"{}\"; expected {ENVELOPE_ALGORITHM}.",
            envelope.algorithm
        )));
    }
    non_empty_bytes(&envelope.ciphertext, "ciphertext")?;
    non_empty_bytes(&envelope.nonce, "nonce")?;
    non_empty_bytes(&envelope.wrapped_dek, "wrappedDek")?;
    if envelope.nonce.len() != NONCE_BYTES {
        return Err(EnvelopeError::schema(format!(
            "Envelope nonce must be {NONCE_BYTES} bytes, got {}.",
            envelope.nonce.len()
        )));
    }
    non_empty_field(&envelope.kek_id, "kekId")?;
    assert_version(envelope.kek_version, "kekVersion")?;
    if envelope.created_at.is_empty() {
        return Err(EnvelopeError::schema(
            "Envelope createdAt must be a non-empty ISO-8601 string.",
        ));
    }
    envelope.aad.validate()?;
    if envelope.aad.schema_version != envelope.schema_version {
        return Err(EnvelopeError::schema(format!(
            "Envelope schemaVersion {} disagrees with its AAD schemaVersion {}.",
            envelope.schema_version, envelope.aad.schema_version
        )));
    }
    Ok(())
}

fn assert_schema_version(version: u64) -> Result<(), EnvelopeError> {
    if version == ENVELOPE_SCHEMA_VERSION {
        Ok(())
    } else {
        Err(EnvelopeError::schema(format!(
            "Unsupported envelope schemaVersion {version}; this build understands {ENVELOPE_SCHEMA_VERSION}."
        )))
    }
}

fn non_empty_bytes(value: &[u8], field: &str) -> Result<(), EnvelopeError> {
    if value.is_empty() {
        return Err(EnvelopeError::schema(format!(
            "Envelope {field} must be a non-empty byte string."
        )));
    }
    Ok(())
}

fn non_empty_field(value: &str, field: &str) -> Result<(), EnvelopeError> {
    if value.is_empty() {
        return Err(EnvelopeError::schema(format!(
            "Envelope {field} must be a non-empty string."
        )));
    }
    Ok(())
}

fn assert_version(value: u64, field: &str) -> Result<(), EnvelopeError> {
    if value > crate::aad::MAX_SAFE_INTEGER {
        return Err(EnvelopeError::schema(format!(
            "Envelope {field} must be a non-negative safe integer."
        )));
    }
    Ok(())
}

fn decode_base64(text: &str, field: &str) -> Result<Vec<u8>, EnvelopeError> {
    BASE64
        .decode(text)
        .map_err(|_| EnvelopeError::schema(format!("{field} is not valid base64.")))
}

/// Every call into the port is funnelled through here so the caller can tell the
/// two failure stories apart: "the KMS is down" ([`EnvelopeError::KeyWrapper`] —
/// retry, fail closed) and "this wrapped DEK is not authentic under its claimed
/// identity" ([`EnvelopeError::DataKeyNotAuthentic`] — never retry, raise an
/// alarm). The latter is passed through unchanged; anything else is transport.
fn call_wrapper<T>(
    result: Result<T, EnvelopeError>,
    description: &str,
) -> Result<T, EnvelopeError> {
    result.map_err(|error| {
        if error.is_data_key_not_authentic() {
            error
        } else {
            EnvelopeError::KeyWrapper {
                operation: description.to_owned(),
                cause: Box::new(error),
            }
        }
    })
}
