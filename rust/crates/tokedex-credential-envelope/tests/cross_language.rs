//! CUSTODY parity across languages: a KEK FILE that TypeScript's
//! `FileKeyWrapper` wrote — its format tag, its generation map, its hex encoding
//! — is read by this port, and the DEK wrapped under it unwraps.
//!
//! ── THE ENVELOPE CASES MOVED TO THE SHARED VECTOR ─────────────
//!
//! This file used to ALSO carry a hand-copied TypeScript-sealed envelope and
//! open it. That is the case-set drift hole one level down: a case set copied per
//! language silently loses coverage, and this copy had already fallen behind —
//! one sealed case with a pure-ASCII AAD, against a shared vector carrying the
//! rewrapped case, three pinned tampering cases, and a deliberately awkward
//! (non-ASCII, astral) AAD. Those cases now run from
//! `conformance/vectors/credential-envelope/sealed-envelope.json` in
//! `cross_language_vector.rs`, the same file the Python suite reads.
//!
//! WHAT STAYS HERE is the part the shared vector does not cover: the on-disk KEK
//! FILE. The vector seals under the seeded in-memory wrapper (a fixed ciphertext
//! needs a reproducible key), so nothing in it exercises the file tier's own
//! format. This is the case an operator hits by running a TS gateway and a Rust
//! gateway over one config directory, and the one where a mismatch would look
//! like "your credentials are corrupt".
//!
//! Produced by `new FileKeyWrapper({ dir, kekId: 'urn:tokedex:file-kek:xlang' })`
//! + `sealEnvelope(utf8("sk-file-tier-cross-language"), AAD, wrapper)`.
//!
//! The KEK below is a TEST key that has never protected anything.

use tokedex_credential_envelope::{
    EnvelopeAad, StoredEnvelope, deserialize_envelope, open_envelope,
};

const TYPESCRIPT_KEK_FILE: &str = r#"{
  "format": "tokedex/credential-envelope/file-kek/v1",
  "kekId": "urn:tokedex:file-kek:xlang",
  "currentVersion": 1,
  "generations": {
    "1": "90947b4bda8762294efc6292396e8e85ffa6efaef56692b27f408c6322a57ac7"
  }
}
"#;

const TYPESCRIPT_FILE_SEALED: &str = r#"{"schemaVersion":1,"ciphertext":"e7CkBo7vmSN4eIfQjT/AkMF7F9dtBAm8hWSUkhBGY7RI9NPEG44amodp5w==","nonce":"YXxEqZU8lpQw8PCU","algorithm":"AES-256-GCM","wrappedDek":"IIfO6cOLEtkc5Gb9lN24/vwSB3ZNkvtiqcc5Ov7XTgx9HsWpbm0G7ZlOba2SnyqH6HOSfy4Ub6cj8j3S","kekId":"urn:tokedex:file-kek:xlang","kekVersion":1,"aad":{"tenantId":"oss-single-tenant","credentialBindingId":"OPENAI_API_KEY","providerSlot":"gateway/env-binding","credentialVersion":1,"schemaVersion":1},"createdAt":"2026-11-15T01:55:27.618Z","rewrappedAt":null}"#;

#[test]
fn rust_opens_a_credential_sealed_under_a_typescript_written_kek_file() {
    use tokedex_credential_envelope::{FileKeyWrapper, FileKeyWrapperOptions, KEK_FILE_NAME};

    let dir = std::env::temp_dir().join(format!("aa-xlang-kek-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    std::fs::write(dir.join(KEK_FILE_NAME), TYPESCRIPT_KEK_FILE).expect("seed TS custody");

    let wrapper = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.clone()))
        .expect("a TypeScript-written KEK file must establish custody here");
    assert_eq!(wrapper.kek_id(), "urn:tokedex:file-kek:xlang");
    assert_eq!(wrapper.kek_versions(), vec![1]);

    let stored: StoredEnvelope = serde_json::from_str(TYPESCRIPT_FILE_SEALED).expect("parses");
    let aad = EnvelopeAad {
        tenant_id: "oss-single-tenant".to_owned(),
        credential_binding_id: "OPENAI_API_KEY".to_owned(),
        provider_slot: "gateway/env-binding".to_owned(),
        credential_version: 1,
        schema_version: 1,
    };
    let opened = open_envelope(
        &deserialize_envelope(&stored).expect("deserializes"),
        &aad,
        &wrapper,
    )
    .expect("the DEK wrapped under the TS file-KEK must unwrap here");
    assert_eq!(opened.as_slice(), b"sk-file-tier-cross-language");

    // Paired negative over the same custody: another binding still refuses.
    let mut moved = aad;
    moved.credential_binding_id = "ANTHROPIC_API_KEY".to_owned();
    assert!(
        open_envelope(
            &deserialize_envelope(&stored).expect("deserializes"),
            &moved,
            &wrapper
        )
        .is_err(),
        "custody parity must not cost the binding check"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
