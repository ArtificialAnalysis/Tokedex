//! The properties the envelope core exists to hold, exercised through the
//! in-memory wrapper. Port of the battery in
//! `credential-envelope/src/envelope.test.ts` + `in-memory-key-wrapper.test.ts`.
//!
//! THE TRANSPLANT BATTERY IS THE POINT. Encryption at rest is only worth the
//! name if a ciphertext moved to another row, another tenant, or another KEK
//! generation FAILS — an envelope that opens wherever it is pasted has bought
//! nothing over plaintext. Every negative below is paired with the positive over
//! the same subject, so "it failed" can never mean "nothing was tested".

use tokedex_credential_envelope::{
    EncryptionContext, EnvelopeAad, EnvelopeError, GeneratedDataKey, InMemoryKeyWrapper,
    InMemoryKeyWrapperOptions, KeyWrapper, deserialize_envelope, open_envelope, rewrap_envelope,
    seal_envelope, serialize_envelope,
};
use zeroize::Zeroizing;

const SECRET: &[u8] = b"sk-live-provider-credential-abc123";

fn aad(binding: &str) -> EnvelopeAad {
    EnvelopeAad {
        tenant_id: "acme".to_owned(),
        credential_binding_id: binding.to_owned(),
        provider_slot: "openai/api-key".to_owned(),
        credential_version: 1,
        schema_version: 1,
    }
}

#[test]
fn seals_and_opens_a_credential() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let opened = open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper).expect("opens");
    assert_eq!(opened.as_slice(), SECRET);
}

/// The absence assertion and its paired presence: the raw credential is nowhere
/// in what gets stored, and IS what comes back out of `open`.
#[test]
fn the_stored_form_carries_no_plaintext_but_still_opens() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let stored = serialize_envelope(&envelope).expect("serializes");
    let json = serde_json::to_string(&stored).expect("serializes to JSON");
    let secret = std::str::from_utf8(SECRET).expect("utf-8");

    assert!(
        !json.contains(secret),
        "the stored envelope must not carry the raw credential"
    );
    assert!(
        !envelope
            .ciphertext
            .windows(SECRET.len())
            .any(|window| window == SECRET),
        "the ciphertext must not contain the plaintext"
    );
    // PAIRED PRESENCE: the same bytes still yield the credential through the
    // wrapper, so the absence above is not "we lost it".
    let reopened = open_envelope(
        &deserialize_envelope(&stored).expect("deserializes"),
        &aad("OPENAI_API_KEY"),
        &wrapper,
    )
    .expect("opens");
    assert_eq!(reopened.as_slice(), SECRET);
}

#[test]
fn one_fresh_dek_per_record() {
    let wrapper = InMemoryKeyWrapper::new();
    let first = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let second = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    assert_ne!(first.wrapped_dek, second.wrapped_dek, "a DEK per record");
    assert_ne!(first.nonce, second.nonce, "a nonce per record");
    assert_ne!(
        first.ciphertext, second.ciphertext,
        "the same secret must not encrypt to the same bytes twice"
    );
}

// ── Transplants ─────────────────────────────────────────────────────────────

#[test]
fn an_envelope_will_not_open_under_another_binding() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let error = open_envelope(&envelope, &aad("ANTHROPIC_API_KEY"), &wrapper)
        .expect_err("a moved row must not open");
    assert!(
        matches!(error, EnvelopeError::AadMismatch { ref field, .. } if field == "credentialBindingId"),
        "expected an AAD mismatch naming the binding, got {error}"
    );
}

/// The sharper transplant: the attacker also rewrites the envelope's `aad` block
/// so it AGREES with the row it was moved to. The identity check now passes, and
/// the DEK wrap — bound to the original context — is what refuses.
#[test]
fn rewriting_the_aad_block_to_match_does_not_help() {
    let wrapper = InMemoryKeyWrapper::new();
    let mut envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    envelope.aad = aad("ANTHROPIC_API_KEY");
    let error = open_envelope(&envelope, &aad("ANTHROPIC_API_KEY"), &wrapper)
        .expect_err("a forged identity must not open");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "expected a tamper alarm, got {error}"
    );
}

#[test]
fn a_forged_kek_version_does_not_open() {
    let wrapper = InMemoryKeyWrapper::new();
    wrapper.rotate_kek();
    let mut envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    assert_eq!(envelope.kek_version, 2);
    envelope.kek_version = 1;
    let error =
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper).expect_err("must not open");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "expected a tamper alarm, got {error}"
    );
}

#[test]
fn another_installs_kek_does_not_open_this_envelope() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let stranger = InMemoryKeyWrapper::new();
    let error = open_envelope(&envelope, &aad("OPENAI_API_KEY"), &stranger)
        .expect_err("another KEK must not open it");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "expected a tamper alarm, got {error}"
    );
}

#[test]
fn a_flipped_ciphertext_byte_fails_authentication() {
    let wrapper = InMemoryKeyWrapper::new();
    let mut envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    envelope.ciphertext[0] ^= 0x01;
    let error =
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper).expect_err("must not open");
    assert!(
        matches!(error, EnvelopeError::Decryption(_)),
        "expected a decryption failure, got {error}"
    );
}

// ── Rotation ────────────────────────────────────────────────────────────────

#[test]
fn rotation_retains_old_generations_and_rewrap_keeps_the_ciphertext() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    assert_eq!(envelope.kek_version, 1);

    assert_eq!(wrapper.rotate_kek(), 2);
    // A not-yet-rewrapped row keeps opening during the walk — the property the
    // retention exists for.
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper)
            .expect("still opens")
            .as_slice(),
        SECRET
    );

    let rewrapped = rewrap_envelope(&envelope, &wrapper).expect("rewraps");
    assert_eq!(rewrapped.kek_version, 2);
    assert_eq!(
        rewrapped.ciphertext, envelope.ciphertext,
        "a rotation is a metadata update, never a re-encrypt"
    );
    assert_eq!(rewrapped.nonce, envelope.nonce);
    assert_ne!(rewrapped.wrapped_dek, envelope.wrapped_dek);
    assert!(rewrapped.rewrapped_at.is_some());
    assert_eq!(
        open_envelope(&rewrapped, &aad("OPENAI_API_KEY"), &wrapper)
            .expect("opens after rotation")
            .as_slice(),
        SECRET
    );
}

/// A wrapper that cannot rotate says so, and says it as "unsupported" rather
/// than as a wrapper transport failure.
#[test]
fn rewrap_on_a_non_rotating_wrapper_is_unsupported() {
    struct NoRotation(InMemoryKeyWrapper);
    impl KeyWrapper for NoRotation {
        fn generate_data_key(
            &self,
            context: &EncryptionContext,
        ) -> Result<GeneratedDataKey, EnvelopeError> {
            self.0.generate_data_key(context)
        }
        fn unwrap_data_key(
            &self,
            wrapped: &[u8],
            context: &EncryptionContext,
        ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
            self.0.unwrap_data_key(wrapped, context)
        }
    }

    let wrapper = NoRotation(InMemoryKeyWrapper::new());
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    assert!(matches!(
        rewrap_envelope(&envelope, &wrapper),
        Err(EnvelopeError::RewrapUnsupported)
    ));
    // Paired presence: the same wrapper still seals and opens.
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper)
            .expect("opens")
            .as_slice(),
        SECRET
    );
}

// ── Fail-closed ─────────────────────────────────────────────────────────────

/// A wrapper that cannot mint means NO envelope, not a plaintext one. There is
/// no third outcome to test for, which is the design.
#[test]
fn a_wrapper_that_cannot_mint_produces_no_envelope() {
    struct Broken;
    impl KeyWrapper for Broken {
        fn generate_data_key(
            &self,
            _context: &EncryptionContext,
        ) -> Result<GeneratedDataKey, EnvelopeError> {
            Err(EnvelopeError::schema("the KEK file is unreadable"))
        }
        fn unwrap_data_key(
            &self,
            _wrapped: &[u8],
            _context: &EncryptionContext,
        ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
            Err(EnvelopeError::schema("the KEK file is unreadable"))
        }
    }

    let error = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &Broken).expect_err("fails closed");
    assert!(
        matches!(error, EnvelopeError::KeyWrapper { .. }),
        "expected a wrapper failure, got {error}"
    );
    // The cause travels with it, so an operator can see WHICH custody failed.
    assert!(
        error.to_string().contains("the KEK file is unreadable"),
        "the cause must survive the wrap: {error}"
    );
}

/// A tamper alarm must NOT be reclassified as a retryable wrapper outage — they
/// have opposite operational responses.
#[test]
fn an_inauthentic_dek_is_not_reported_as_a_wrapper_outage() {
    struct NotAuthentic;
    impl KeyWrapper for NotAuthentic {
        fn generate_data_key(
            &self,
            _context: &EncryptionContext,
        ) -> Result<GeneratedDataKey, EnvelopeError> {
            unreachable!("this test only unwraps")
        }
        fn unwrap_data_key(
            &self,
            _wrapped: &[u8],
            _context: &EncryptionContext,
        ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
            Err(EnvelopeError::not_authentic("this row was rewritten"))
        }
    }

    let sealed =
        seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &InMemoryKeyWrapper::new()).expect("seals");
    let error =
        open_envelope(&sealed, &aad("OPENAI_API_KEY"), &NotAuthentic).expect_err("must not open");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "the alarm must pass through unchanged, got {error}"
    );
}

// ── Restart survival at the in-memory tier ──────────────────────────────────

/// The seeded dev mode is the only way an `InMemoryKeyWrapper` survives a
/// restart. Sealed by one instance, opened by a DIFFERENT instance built from
/// the same seed — the same shape the file tier proves with a real KEK file.
#[test]
fn a_seeded_wrapper_opens_what_a_previous_instance_sealed() {
    let options = || InMemoryKeyWrapperOptions {
        kek_id: Some("urn:tokedex:in-memory-kek:test".to_owned()),
        dev_seed: Some(b"a fixed development seed".to_vec()),
    };
    let first = InMemoryKeyWrapper::with_options(options());
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &first).expect("seals");
    drop(first);

    let restarted = InMemoryKeyWrapper::with_options(options());
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &restarted)
            .expect("opens after restart")
            .as_slice(),
        SECRET
    );

    // Paired negative: a DIFFERENT seed is a different KEK, and must not open it.
    let other = InMemoryKeyWrapper::with_options(InMemoryKeyWrapperOptions {
        kek_id: Some("urn:tokedex:in-memory-kek:test".to_owned()),
        dev_seed: Some(b"another seed".to_vec()),
    });
    assert!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &other).is_err(),
        "a different seed must not open it"
    );
}

// ── The storage boundary ────────────────────────────────────────────────────

#[test]
fn the_stored_form_round_trips_and_refuses_what_it_should() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let stored = serialize_envelope(&envelope).expect("serializes");
    assert_eq!(
        deserialize_envelope(&stored).expect("round trips"),
        envelope
    );

    let mut wrong_algorithm = stored.clone();
    wrong_algorithm.algorithm = "AES-128-GCM".to_owned();
    assert!(deserialize_envelope(&wrong_algorithm).is_err());

    let mut wrong_schema = stored.clone();
    wrong_schema.schema_version = 2;
    assert!(deserialize_envelope(&wrong_schema).is_err());

    let mut bad_base64 = stored.clone();
    bad_base64.ciphertext = "not base64!!".to_owned();
    assert!(deserialize_envelope(&bad_base64).is_err());

    let mut short_nonce = stored.clone();
    short_nonce.nonce = base64_of(&[0_u8; 8]);
    assert!(deserialize_envelope(&short_nonce).is_err());

    // An envelope whose AAD disagrees with its own schemaVersion is refused.
    let mut disagreeing = stored;
    disagreeing.aad.schema_version = 2;
    assert!(deserialize_envelope(&disagreeing).is_err());
}

/// The stored JSON is camelCase — the SAME shape the TypeScript gateway writes,
/// because both may read the same `config.json`.
#[test]
fn the_stored_json_uses_the_typescript_field_names() {
    let wrapper = InMemoryKeyWrapper::new();
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let value =
        serde_json::to_value(serialize_envelope(&envelope).expect("serializes")).expect("json");
    for field in [
        "schemaVersion",
        "ciphertext",
        "nonce",
        "algorithm",
        "wrappedDek",
        "kekId",
        "kekVersion",
        "aad",
        "createdAt",
    ] {
        assert!(value.get(field).is_some(), "stored envelope needs {field}");
    }
    // TS writes `rewrappedAt: null` rather than omitting it, and both languages
    // may write the same store file — so the key is always present.
    assert_eq!(
        value.get("rewrappedAt"),
        Some(&serde_json::Value::Null),
        "an un-rewrapped envelope carries an explicit null, as TypeScript writes it"
    );
    for field in [
        "tenantId",
        "credentialBindingId",
        "providerSlot",
        "credentialVersion",
        "schemaVersion",
    ] {
        assert!(value["aad"].get(field).is_some(), "aad needs {field}");
    }
    // A TypeScript-written envelope parses here, field for field.
    let from_typescript: tokedex_credential_envelope::StoredEnvelope =
        serde_json::from_value(value).expect("parses back");
    assert_eq!(from_typescript.algorithm, "AES-256-GCM");
}

fn base64_of(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
