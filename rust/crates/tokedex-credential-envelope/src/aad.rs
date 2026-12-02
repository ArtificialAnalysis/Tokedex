//! The binding layer: what every envelope is welded to. Port of
//! `credential-envelope/src/aad.ts`, which holds the normative prose.
//!
//! The same five fields do double duty:
//!
//!   - canonicalized to bytes, they are the AES-GCM AAD over the credential
//!     ciphertext (so a transplanted ciphertext fails to authenticate); and
//!   - flattened to a string map, they are the KMS ENCRYPTION CONTEXT for the
//!     DEK wrap/unwrap (so a transplanted wrapped DEK fails to unwrap).
//!
//! ── CANONICALIZATION (normative) ────────────────────────────────────────────
//!
//! THE ENCODING IS NOT JSON, AND NOTHING HERE MAY DELEGATE TO A SERIALIZER.
//! `serde_json` is used in this file for exactly one thing — reading an AAD that
//! arrives as untrusted JSON from the store — and NEVER for producing canonical
//! bytes. The whole reason this encoding exists is that
//! `JSON.stringify` / `json.dumps` / `serde_json` produce three different byte
//! strings for the same map, and the AAD is bound into the AEAD tag: a
//! divergence means a TypeScript-sealed envelope cannot be opened here.
//!
//! Everything is length-prefixed binary. There are no delimiters and no
//! escaping, so there is nothing to disagree about:
//!
//!   u64        8 bytes, BIG-ENDIAN, unsigned.
//!   str(s)     u64(byte length of UTF-8(s)) || UTF-8(s)
//!
//!   AAD     := AAD_DOMAIN                       (UTF-8, ends in \n)
//!              u64(5)                           field count, always 5
//!              for each field in AAD_FIELDS order:
//!                str(field name)
//!                u8 type tag                    0x01 string, 0x02 uint
//!                str(value)   if string
//!                u64(value)   if uint
//!
//!   CONTEXT := CONTEXT_DOMAIN                   (UTF-8, ends in \n)
//!              u64(entry count)
//!              for each entry, sorted by the UTF-8 BYTES of the key:
//!                str(key) str(value)
//!
//! THE PINNED BYTES LIVE IN
//! `conformance/vectors/credential-envelope/aad-canonicalization.json` — one
//! file, read by every language, and by `tests/aad_vector.rs` here. Do not
//! restate them in this port.
//!
//! THE RUST-SPECIFIC NOTES, because a port answers some questions by typing:
//!
//!   Field order      Fixed by [`AAD_FIELDS`], never by a map iteration order.
//!                    The field names are on the wire even though the order is
//!                    fixed, so a port's ordering mistake is a byte mismatch at
//!                    a nameable offset.
//!   Text             `String` is UTF-8 by construction and the length prefix
//!                    counts `len()`, i.e. BYTES. The astral vector case pins
//!                    it anyway, because the mistake it guards (a UTF-16 code
//!                    unit count) is what the other two runtimes can make.
//!   Integer range    [0, 2^53-1]. Rust has real `u64`, so it MUST refuse
//!                    anything above `MAX_SAFE_INTEGER` rather than encode a
//!                    value TypeScript could not have produced — a stored
//!                    envelope must mean the same thing in all three.
//!   Key ordering     [`EncryptionContext`] holds a `BTreeMap<String, String>`,
//!                    and Rust's `str` ordering IS UTF-8 byte order, which is
//!                    the pinned rule. (`context_astral_key_ordering` is the
//!                    case that proves it, and that JS's UTF-16 `.sort()` and
//!                    this disagree.)
//!   Duplicate keys   Unrepresentable in the map, so the check lives in
//!                    [`EncryptionContext::from_pairs`], which is the only way
//!                    to build one from a list.

use std::collections::BTreeMap;

use serde::ser::SerializeMap as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::errors::EnvelopeError;

/// Field names in the ONE canonical order (lexicographic by field name).
/// Changing this array changes every AAD byte string, which would make every
/// stored envelope unopenable — it is part of the on-disk format, not a style
/// choice.
pub const AAD_FIELDS: [&str; 5] = [
    "credentialBindingId",
    "credentialVersion",
    "providerSlot",
    "schemaVersion",
    "tenantId",
];

/// Domain separation for the AAD frame. A label that names a version must never
/// name two different encodings — v1 (sorted-key JSON) is gone and took its
/// label with it.
const AAD_DOMAIN: &str = "tokedex/credential-envelope/aad/v2\n";

/// Domain separation for the encryption-context frame.
const CONTEXT_DOMAIN: &str = "tokedex/credential-envelope/encryption-context/v2\n";

/// Reserved encryption-context key: which KEK wrapped the DEK.
pub const KEK_ID_CONTEXT_KEY: &str = "kekId";
/// Reserved encryption-context key: which generation of that KEK.
pub const KEK_VERSION_CONTEXT_KEY: &str = "kekVersion";

/// `Number.MAX_SAFE_INTEGER`. The top of the pinned integer range: every legal
/// value must be representable in all three languages.
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

const TAG_STRING: u8 = 0x01;
const TAG_UINT: u8 = 0x02;

/// The five fields every envelope is welded to.
///
/// A fixed struct, so "unknown field" and "field in a different order" are not
/// expressible in Rust code at all — but they ARE expressible in the JSON that
/// arrives from the store, which is why [`EnvelopeAad::from_json`] re-checks
/// both. (The shared vector grants Rust an explicit exemption from its
/// `orderIndependence` case for this reason.)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvelopeAad {
    pub tenant_id: String,
    pub credential_binding_id: String,
    pub provider_slot: String,
    pub credential_version: u64,
    pub schema_version: u64,
}

impl EnvelopeAad {
    /// Structural validation. Anything surprising is a hard error, never a
    /// coercion.
    ///
    /// # Errors
    /// [`EnvelopeError::Schema`] when a string field is empty or an integer
    /// field is above `MAX_SAFE_INTEGER`.
    pub fn validate(&self) -> Result<(), EnvelopeError> {
        non_empty(&self.tenant_id, "tenantId")?;
        non_empty(&self.credential_binding_id, "credentialBindingId")?;
        non_empty(&self.provider_slot, "providerSlot")?;
        safe_integer(self.credential_version, "credentialVersion")?;
        safe_integer(self.schema_version, "schemaVersion")?;
        Ok(())
    }

    /// Read an AAD out of untrusted JSON — the store path, and the path every
    /// negative case in the shared vector drives.
    ///
    /// UNKNOWN FIELDS ARE REJECTED, never dropped. Dropping honours the letter
    /// (nothing unauthenticated is carried) and inverts the meaning: a caller
    /// who added `region` has stated an intent to bind it, and silently not
    /// binding it is the wrong failure.
    ///
    /// ONE DELIBERATE, UNREACHABLE DIVERGENCE FROM TS: a JSON number written in
    /// a form `serde_json` parses as a float (`7.0`, `1e2`) is REFUSED here and
    /// accepted by `Number.isSafeInteger` there. No TypeScript-written envelope
    /// can contain one — `JSON.stringify(7)` is `7` — so no stored row is
    /// affected; refusing is the fail-closed side of the difference.
    ///
    /// # Errors
    /// [`EnvelopeError::Schema`] for a non-object, an unknown field, a missing
    /// field, a wrong-typed field, or an integer outside [0, 2^53-1].
    pub fn from_json(value: &serde_json::Value) -> Result<Self, EnvelopeError> {
        let object = value
            .as_object()
            .ok_or_else(|| EnvelopeError::schema("AAD must be an object."))?;
        for key in object.keys() {
            if !AAD_FIELDS.contains(&key.as_str()) {
                return Err(EnvelopeError::schema(format!(
                    "AAD carries unknown field \"{key}\"; the field set is exactly {}.",
                    AAD_FIELDS.join(", ")
                )));
            }
        }
        let aad = Self {
            tenant_id: json_string(object.get("tenantId"), "tenantId")?,
            credential_binding_id: json_string(
                object.get("credentialBindingId"),
                "credentialBindingId",
            )?,
            provider_slot: json_string(object.get("providerSlot"), "providerSlot")?,
            credential_version: json_uint(object.get("credentialVersion"), "credentialVersion")?,
            schema_version: json_uint(object.get("schemaVersion"), "schemaVersion")?,
        };
        aad.validate()?;
        Ok(aad)
    }

    /// The stored JSON form. Hand-written rather than derived so the field names
    /// are stated once, next to the reader that checks them.
    #[must_use]
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "tenantId": self.tenant_id,
            "credentialBindingId": self.credential_binding_id,
            "providerSlot": self.provider_slot,
            "credentialVersion": self.credential_version,
            "schemaVersion": self.schema_version,
        })
    }
}

impl Serialize for EnvelopeAad {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(5))?;
        map.serialize_entry("tenantId", &self.tenant_id)?;
        map.serialize_entry("credentialBindingId", &self.credential_binding_id)?;
        map.serialize_entry("providerSlot", &self.provider_slot)?;
        map.serialize_entry("credentialVersion", &self.credential_version)?;
        map.serialize_entry("schemaVersion", &self.schema_version)?;
        map.end()
    }
}

impl<'de> Deserialize<'de> for EnvelopeAad {
    /// Deserialization goes through [`EnvelopeAad::from_json`] so there is ONE
    /// validation path. A derived impl would accept an unknown field, a
    /// `credentialVersion` of 2^60, and an empty `tenantId`.
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Self::from_json(&value).map_err(serde::de::Error::custom)
    }
}

/// Canonical AAD bytes: the domain label, then the length-prefixed frame.
///
/// # Errors
/// [`EnvelopeError::Schema`] when the AAD does not validate.
pub fn canonicalize_aad(aad: &EnvelopeAad) -> Result<Vec<u8>, EnvelopeError> {
    aad.validate()?;
    let mut out = Vec::new();
    out.extend_from_slice(AAD_DOMAIN.as_bytes());
    push_u64(&mut out, AAD_FIELDS.len() as u64)?;
    for field in AAD_FIELDS {
        push_str(&mut out, field)?;
        // Matched on the pinned field name, so the value can never drift away
        // from the name that precedes it on the wire.
        match field {
            "credentialBindingId" => {
                out.push(TAG_STRING);
                push_str(&mut out, &aad.credential_binding_id)?;
            }
            "credentialVersion" => {
                out.push(TAG_UINT);
                push_u64(&mut out, aad.credential_version)?;
            }
            "providerSlot" => {
                out.push(TAG_STRING);
                push_str(&mut out, &aad.provider_slot)?;
            }
            "schemaVersion" => {
                out.push(TAG_UINT);
                push_u64(&mut out, aad.schema_version)?;
            }
            "tenantId" => {
                out.push(TAG_STRING);
                push_str(&mut out, &aad.tenant_id)?;
            }
            other => {
                return Err(EnvelopeError::schema(format!(
                    "AAD_FIELDS names \"{other}\", which the encoder cannot encode."
                )));
            }
        }
    }
    Ok(out)
}

/// Field-by-field comparison; the differing field is named in the error.
///
/// # Errors
/// [`EnvelopeError::AadMismatch`] on the first field that differs.
pub fn assert_aad_equals(
    actual: &EnvelopeAad,
    expected: &EnvelopeAad,
) -> Result<(), EnvelopeError> {
    for field in AAD_FIELDS {
        let (left, right) = match field {
            "credentialBindingId" => (
                json_text(&actual.credential_binding_id),
                json_text(&expected.credential_binding_id),
            ),
            "credentialVersion" => (
                actual.credential_version.to_string(),
                expected.credential_version.to_string(),
            ),
            "providerSlot" => (
                json_text(&actual.provider_slot),
                json_text(&expected.provider_slot),
            ),
            "schemaVersion" => (
                actual.schema_version.to_string(),
                expected.schema_version.to_string(),
            ),
            _ => (json_text(&actual.tenant_id), json_text(&expected.tenant_id)),
        };
        if left != right {
            return Err(EnvelopeError::AadMismatch {
                field: field.to_owned(),
                expected: right,
                actual: left,
            });
        }
    }
    Ok(())
}

/// A KMS encryption context: string→string, so the two integers become decimal
/// strings.
///
/// Ordering is BY THE UTF-8 BYTES OF THE KEY, which is what `BTreeMap<String,_>`
/// gives — Rust's `str` `Ord` compares byte slices. That is the pinned rule, and
/// the one a language's default sort can get wrong (JS `.sort()` compares UTF-16
/// code units and orders U+10000 before U+FFFD).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EncryptionContext {
    entries: BTreeMap<String, String>,
}

impl EncryptionContext {
    /// An empty context.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Build from a LIST of pairs — the shape a port can hold two of the same
    /// key in.
    ///
    /// # Errors
    /// [`EnvelopeError::Schema`] for an empty key or a duplicate key. A
    /// duplicate is refused rather than resolved: which one wins is exactly the
    /// runtime-defined answer this encoding exists to eliminate.
    pub fn from_pairs<I, K, V>(pairs: I) -> Result<Self, EnvelopeError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        let mut entries = BTreeMap::new();
        for (key, value) in pairs {
            let key = key.into();
            if key.is_empty() {
                return Err(EnvelopeError::schema(
                    "Encryption context keys must be non-empty.",
                ));
            }
            if entries.insert(key.clone(), value.into()).is_some() {
                return Err(EnvelopeError::schema(format!(
                    "Encryption context has a duplicate key \"{key}\"."
                )));
            }
        }
        Ok(Self { entries })
    }

    /// The value for `key`, if the context carries one.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&str> {
        self.entries.get(key).map(String::as_str)
    }

    /// How many entries the context carries.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether the context is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Canonical bytes — the wrapper-side equivalent of [`canonicalize_aad`].
    /// Every `KeyWrapper` implementation needs the SAME bytes for the same map
    /// regardless of insertion order.
    ///
    /// # Errors
    /// [`EnvelopeError::Schema`] when a key is empty. (Unreachable through
    /// [`EncryptionContext::from_pairs`]; kept because this is the function the
    /// bytes come out of, and the check belongs where the bytes are made.)
    pub fn canonicalize(&self) -> Result<Vec<u8>, EnvelopeError> {
        let mut out = Vec::new();
        out.extend_from_slice(CONTEXT_DOMAIN.as_bytes());
        push_u64(&mut out, self.entries.len() as u64)?;
        for (key, value) in &self.entries {
            if key.is_empty() {
                return Err(EnvelopeError::schema(
                    "Encryption context keys must be non-empty.",
                ));
            }
            push_str(&mut out, key)?;
            push_str(&mut out, value)?;
        }
        Ok(out)
    }

    /// Add the wrapping key's identity to a context.
    ///
    /// WHY THE KEK IDENTITY IS HERE AND NOT IN THE AES-GCM AAD: the envelope
    /// must survive KEK rotation as a two-field update with the customer
    /// ciphertext untouched. Binding kekId/kekVersion into the credential
    /// ciphertext would force a re-encrypt on every rotation; binding them into
    /// the DEK-wrap layer gets the same "an envelope lying about its wrapping
    /// key fails to unwrap" guarantee while leaving the ciphertext alone.
    ///
    /// # Errors
    /// [`EnvelopeError::Schema`] when `kek_id` is blank, `kek_version` is above
    /// `MAX_SAFE_INTEGER`, or the context already carries either reserved key.
    pub fn with_kek_identity(&self, kek_id: &str, kek_version: u64) -> Result<Self, EnvelopeError> {
        // A blankness PREDICATE, not a normalisation: the value stored is
        // `kek_id` verbatim either way, so no character class here can change
        // what bytes a context is made of.
        if kek_id.trim().is_empty() {
            return Err(EnvelopeError::schema("kekId must be a non-empty string."));
        }
        safe_integer(kek_version, "kekVersion")?;
        if self.entries.contains_key(KEK_ID_CONTEXT_KEY)
            || self.entries.contains_key(KEK_VERSION_CONTEXT_KEY)
        {
            return Err(EnvelopeError::schema(format!(
                "Encryption context already carries a \"{KEK_ID_CONTEXT_KEY}\"/\"{KEK_VERSION_CONTEXT_KEY}\" entry."
            )));
        }
        let mut entries = self.entries.clone();
        entries.insert(KEK_ID_CONTEXT_KEY.to_owned(), kek_id.to_owned());
        entries.insert(KEK_VERSION_CONTEXT_KEY.to_owned(), kek_version.to_string());
        Ok(Self { entries })
    }
}

/// The AAD as a KMS encryption context.
///
/// # Errors
/// [`EnvelopeError::Schema`] when the AAD does not validate.
pub fn encryption_context_from_aad(aad: &EnvelopeAad) -> Result<EncryptionContext, EnvelopeError> {
    aad.validate()?;
    EncryptionContext::from_pairs([
        (
            "credentialBindingId".to_owned(),
            aad.credential_binding_id.clone(),
        ),
        (
            "credentialVersion".to_owned(),
            aad.credential_version.to_string(),
        ),
        ("providerSlot".to_owned(), aad.provider_slot.clone()),
        ("schemaVersion".to_owned(), aad.schema_version.to_string()),
        ("tenantId".to_owned(), aad.tenant_id.clone()),
    ])
}

// ── Encoding primitives ─────────────────────────────────────────────────────

/// Unsigned 64-bit big-endian, fixed 8 bytes.
///
/// The range check is not defensive dressing: it is the pinned [0, 2^53-1]
/// contract, enforced where the bytes are made. Rust can represent 2^60; a
/// TypeScript reader could not, and a value only one of the three can hold is
/// not a legal value.
fn push_u64(out: &mut Vec<u8>, value: u64) -> Result<(), EnvelopeError> {
    if value > MAX_SAFE_INTEGER {
        return Err(EnvelopeError::schema(format!(
            "Cannot encode {value} as a canonical unsigned integer."
        )));
    }
    out.extend_from_slice(&value.to_be_bytes());
    Ok(())
}

/// `u64(byte length) || UTF-8 bytes`. The length counts BYTES.
fn push_str(out: &mut Vec<u8>, text: &str) -> Result<(), EnvelopeError> {
    push_u64(out, text.len() as u64)?;
    out.extend_from_slice(text.as_bytes());
    Ok(())
}

fn non_empty(value: &str, field: &str) -> Result<(), EnvelopeError> {
    if value.is_empty() {
        return Err(EnvelopeError::schema(format!(
            "AAD field \"{field}\" must be a non-empty string."
        )));
    }
    Ok(())
}

fn safe_integer(value: u64, field: &str) -> Result<(), EnvelopeError> {
    if value > MAX_SAFE_INTEGER {
        return Err(EnvelopeError::schema(format!(
            "AAD field \"{field}\" must be a non-negative safe integer."
        )));
    }
    Ok(())
}

fn json_string(value: Option<&serde_json::Value>, field: &str) -> Result<String, EnvelopeError> {
    match value.and_then(serde_json::Value::as_str) {
        Some(text) if !text.is_empty() => Ok(text.to_owned()),
        _ => Err(EnvelopeError::schema(format!(
            "AAD field \"{field}\" must be a non-empty string."
        ))),
    }
}

fn json_uint(value: Option<&serde_json::Value>, field: &str) -> Result<u64, EnvelopeError> {
    match value.and_then(serde_json::Value::as_u64) {
        Some(number) if number <= MAX_SAFE_INTEGER => Ok(number),
        _ => Err(EnvelopeError::schema(format!(
            "AAD field \"{field}\" must be a non-negative safe integer."
        ))),
    }
}

/// A string as JSON text, for error messages only — TS builds the same strings
/// with `JSON.stringify`, and a mismatch message that quotes its values is how
/// an operator sees a trailing space.
fn json_text(value: &str) -> String {
    serde_json::Value::String(value.to_owned()).to_string()
}
