//! THE RELEASE-GATING PROPERTY: an envelope sealed by TypeScript opens in Rust.
//!
//! `aad_vector.rs` pins the bytes that go INTO the AEAD tag. This pins the whole
//! stack built on top of them — AES-256-GCM, the DEK wrap, HKDF-SHA256 over the
//! canonical encryption context, the base64 storage shape, the camelCase stored
//! keys, and the rewrap path. A port that reproduces every AAD hex but derives
//! its wrapping key differently passes that vector and FAILS this one.
//!
//! ── THE CASES ARE NOT PINNED HERE ──────────────
//!
//! They live in `conformance/vectors/credential-envelope/sealed-envelope.json`,
//! read from that one path by this file and by the Python suite. This test used
//! to carry its OWN hand-copied TypeScript ciphertext, which is the drift hole
//! the shared case-set rule names: a case set copied per language silently loses coverage — a case
//! added to the vector and not to the copy asserts nothing, nothing goes red,
//! and every suite stays green while the guarantee evaporates. The Rust copy had
//! already fallen behind: it carried ONE sealed case with a pure-ASCII AAD,
//! while the shared vector carries the rewrapped case, three pinned tampering
//! cases, and an AAD chosen to be awkward (non-ASCII and astral).
//!
//! So: add a case to the JSON, not to this file. What stays here is the prose,
//! the structural decode, and the required-case-names guard.
//!
//! The envelopes are COMMITTED rather than generated at test time, so this needs
//! no Node toolchain and cannot silently start testing Rust against Rust: the
//! ciphertext was produced by the TypeScript canon and nothing here can
//! regenerate it. DO NOT REGENERATE a case to make a failure go away — a
//! mismatch means this port can no longer open what a TypeScript gateway wrote,
//! which is a data-loss bug, not a stale fixture.

use std::path::PathBuf;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use libtest_mimic::{Arguments, Trial};
use serde_json::Value;
use tokedex_credential_envelope::{
    EnvelopeAad, EnvelopeError, InMemoryKeyWrapper, InMemoryKeyWrapperOptions, StoredEnvelope,
    deserialize_envelope, open_envelope,
};

fn vector() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/vectors/credential-envelope/sealed-envelope.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    serde_json::from_str(&raw)
        .unwrap_or_else(|error| panic!("conformance: cannot parse {}: {error}", path.display()))
}

/// Rebuild a string from the vector's PARTS shape: a literal printable-ASCII
/// chunk, or an integer codepoint. Exotic characters are never literals in the
/// JSON (see the file's `stringParts` note), so they are never at the mercy of
/// an editor, a diff, or a JSON library on the way to disk.
fn build_string(parts: &Value) -> String {
    parts
        .as_array()
        .expect("string parts must be an array")
        .iter()
        .map(|part| match part {
            Value::String(text) => text.clone(),
            Value::Number(number) => {
                let codepoint = u32::try_from(number.as_u64().expect("codepoint is a uint"))
                    .expect("codepoint fits in u32");
                char::from_u32(codepoint)
                    .expect("codepoint is a scalar value")
                    .to_string()
            }
            other => panic!("unsupported string part {other}"),
        })
        .collect()
}

fn aad_from(spec: &Value) -> EnvelopeAad {
    let text = |name: &str| build_string(&spec[name]["string"]);
    let uint = |name: &str| spec[name]["uint"].as_u64().expect("uint");
    EnvelopeAad {
        tenant_id: text("tenantId"),
        credential_binding_id: text("credentialBindingId"),
        provider_slot: text("providerSlot"),
        credential_version: uint("credentialVersion"),
        schema_version: uint("schemaVersion"),
    }
}

/// The wrapper the vector was sealed under, rebuilt from the vector's OWN
/// fields. The dev seed is PUBLIC and this is never a production custody mode —
/// see the vector's `wrapper.note`. It exists so a fixed ciphertext can be
/// reopened.
fn wrapper(spec: &Value) -> InMemoryKeyWrapper {
    let hex = spec["devSeedHex"].as_str().expect("devSeedHex");
    let seed: Vec<u8> = (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).expect("hex seed"))
        .collect();
    InMemoryKeyWrapper::with_options(InMemoryKeyWrapperOptions {
        kek_id: Some(spec["kekId"].as_str().expect("kekId").to_owned()),
        dev_seed: Some(seed),
    })
}

fn case(vector: &Value, name: &str) -> Value {
    vector["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("the vector lost the case {name:?}"))
        .clone()
}

fn stored_of(case: &Value) -> StoredEnvelope {
    serde_json::from_value(case["stored"].clone()).expect("the TS stored shape parses here")
}

/// The property the OSS release is gated on, for one case of the vector.
fn a_typescript_sealed_envelope_opens_in_rust(vector: &Value, case: &Value) {
    let aad = aad_from(&vector["aad"]);
    let expected = build_string(&vector["expectedPlaintext"]["string"]);
    let keys = wrapper(&vector["wrapper"]);
    let kek_version = case["kekVersion"].as_u64().expect("kekVersion");
    if kek_version > 1 {
        // The rewrapped case names generation 2, so the wrapper has to have
        // been rotated to know that generation exists. Seeded mode derives
        // it.
        keys.rotate_kek();
    }
    let name = case["name"].as_str().unwrap_or("?");
    let stored = stored_of(case);
    let envelope = deserialize_envelope(&stored)
        .unwrap_or_else(|error| panic!("case {name}: deserialize failed: {error}"));
    assert_eq!(envelope.kek_version, kek_version, "case {name}");
    assert_eq!(
        envelope.aad, aad,
        "case {name}: the stored aad block round-trips through the wire names"
    );
    let opened = open_envelope(&envelope, &aad, &keys).unwrap_or_else(|error| {
        panic!(
            "case {name}: {} — {error}",
            case["description"].as_str().unwrap_or("")
        )
    });
    assert_eq!(opened.as_slice(), expected.as_bytes(), "case {name}");
}

/// The rotation walk is a metadata update, not a re-encrypt — across languages
/// too.
fn the_rewrap_left_the_customer_ciphertext_byte_identical() {
    let vector = vector();
    let first = case(&vector, "sealed_v1")["stored"].clone();
    let second = case(&vector, "rewrapped_v2")["stored"].clone();
    assert_eq!(first["ciphertext"], second["ciphertext"]);
    assert_eq!(first["nonce"], second["nonce"]);
    assert_ne!(
        first["wrappedDek"], second["wrappedDek"],
        "…but the wrap did move"
    );
    assert_eq!(first["createdAt"], second["createdAt"]);
    assert!(first["rewrappedAt"].is_null());
    assert!(!second["rewrappedAt"].is_null());
}

/// Presence is asserted above; this is the paired ABSENCE over the same subject.
fn the_committed_ciphertext_does_not_contain_the_plaintext() {
    let vector = vector();
    let expected = build_string(&vector["expectedPlaintext"]["string"]);
    let stored = case(&vector, "sealed_v1")["stored"].clone();
    let blob = serde_json::to_string(&stored).expect("json");
    assert!(!blob.contains(&expected));
    assert!(!blob.contains(&BASE64.encode(expected.as_bytes())));
    let hex: String = expected
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(!blob.contains(&hex));
    // And the ciphertext really is the plaintext length plus a GCM tag, so the
    // case is not accidentally sealing something else.
    let ciphertext = BASE64
        .decode(stored["ciphertext"].as_str().expect("ciphertext"))
        .expect("base64");
    assert_eq!(ciphertext.len(), expected.len() + 16);
}

/// Apply a `mustReject` mutation, returning the tampered envelope and the AAD
/// the caller is expected to present with it.
fn apply(vector: &Value, mutation: &Value) -> (StoredEnvelope, EnvelopeAad) {
    let mut stored = case(vector, mutation["from"].as_str().expect("from"))["stored"].clone();
    let mut expected = aad_from(&vector["aad"]);
    let field = mutation["field"].as_str().expect("field");
    if field == "ciphertext" {
        let mut raw = BASE64
            .decode(stored["ciphertext"].as_str().expect("ciphertext"))
            .expect("base64");
        let index = usize::try_from(mutation["flipByteAtIndex"].as_u64().expect("index"))
            .expect("index fits");
        raw[index] ^= 0x01;
        stored["ciphertext"] = Value::String(BASE64.encode(&raw));
    } else if field == "kekVersion" {
        stored["kekVersion"] = mutation["setTo"].clone();
    } else if let Some(name) = field.strip_prefix("aad.") {
        let value = build_string(&mutation["setTo"]["string"]);
        // Rewritten in the stored block AND in the caller's expectation, so the
        // equality check passes and only the crypto can catch it.
        stored["aad"][name] = Value::String(value);
        expected = serde_json::from_value(stored["aad"].clone()).expect("aad");
    } else {
        panic!("unhandled mutation field {field:?}");
    }
    (
        serde_json::from_value(stored).expect("the mutated stored shape still parses"),
        expected,
    )
}

/// And with the RIGHT error: the two types drive opposite operational responses.
///
/// A decryption failure is a tamper alarm on the stored BLOB; a not-authentic
/// wrapped DEK is a tamper alarm on the WRAP (a row moved between tenants, a
/// forged `kekVersion`). A port that collapses them into one type would pass a
/// looser test and lose the signal.
fn the_pinned_tampering_case_is_rejected_with_the_named_error(vector: &Value, reject: &Value) {
    let name = reject["name"].as_str().unwrap_or("?");
    let keys = wrapper(&vector["wrapper"]);
    // Generation 2 exists, so the forged version is a plausible lie.
    keys.rotate_kek();
    let (stored, expected_aad) = apply(vector, &reject["mutate"]);
    let envelope = deserialize_envelope(&stored)
        .unwrap_or_else(|error| panic!("case {name}: deserialize failed: {error}"));
    let error = open_envelope(&envelope, &expected_aad, &keys)
        .expect_err(&format!("case {name} must be REJECTED"));
    let matched = match reject["expect"].as_str().expect("expect") {
        "EnvelopeDecryptionError" => matches!(error, EnvelopeError::Decryption(_)),
        "DataKeyNotAuthenticError" => matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        other => panic!("unhandled expected error {other:?}"),
    };
    assert!(
        matched,
        "case {name}: {} — got {error:?}",
        reject["description"].as_str().unwrap_or("")
    );
}

/// The guard the shared case-set rule needs: the vector cannot quietly stop pinning what it
/// was written to pin.
fn the_vector_still_pins_what_it_was_written_to_pin() {
    let vector = vector();
    let names = |key: &str| -> std::collections::BTreeSet<String> {
        vector[key]
            .as_array()
            .expect("array")
            .iter()
            .map(|case| case["name"].as_str().expect("name").to_owned())
            .collect()
    };
    for required in ["sealed_v1", "rewrapped_v2"] {
        assert!(names("cases").contains(required), "missing case {required}");
    }
    for required in [
        "corrupted_ciphertext",
        "forged_kek_version",
        "rewritten_aad_tenant",
    ] {
        assert!(
            names("mustReject").contains(required),
            "missing mustReject case {required}"
        );
    }
    // The AAD is deliberately awkward — non-ASCII and astral — so the cases
    // exercise the length-prefixed encoding rather than pure ASCII.
    let aad = aad_from(&vector["aad"]);
    assert!(aad.tenant_id.chars().any(|c| c as u32 > 0x7f));
    assert!(aad.credential_binding_id.chars().any(|c| c as u32 > 0xffff));
}

/// Otherwise every assertion above would be satisfied by a wrapper that ignored
/// its key.
fn a_wrong_seed_cannot_open_the_committed_envelope() {
    let vector = vector();
    let mut spec = vector["wrapper"].clone();
    spec["devSeedHex"] = Value::String("00".repeat(32));
    let stored = stored_of(&case(&vector, "sealed_v1"));
    let error = open_envelope(
        &deserialize_envelope(&stored).expect("deserializes"),
        &aad_from(&vector["aad"]),
        &wrapper(&spec),
    )
    .expect_err("a different KEK must not open the committed envelope");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "expected a tamper alarm on the wrap, got {error:?}"
    );
}

/// Each sealed case and each tampering case is its own test, named
/// `opens_in_rust::<case>` and `rejects_tampering::<case>`.
fn main() {
    let arguments = Arguments::from_args();
    let vector = Arc::new(vector());
    let mut trials: Vec<Trial> = [
        (
            "the_rewrap_left_the_customer_ciphertext_byte_identical",
            the_rewrap_left_the_customer_ciphertext_byte_identical as fn(),
        ),
        (
            "the_committed_ciphertext_does_not_contain_the_plaintext",
            the_committed_ciphertext_does_not_contain_the_plaintext,
        ),
        (
            "the_vector_still_pins_what_it_was_written_to_pin",
            the_vector_still_pins_what_it_was_written_to_pin,
        ),
        (
            "a_wrong_seed_cannot_open_the_committed_envelope",
            a_wrong_seed_cannot_open_the_committed_envelope,
        ),
    ]
    .into_iter()
    .map(|(name, test)| {
        Trial::test(name, move || {
            test();
            Ok(())
        })
    })
    .collect();
    for (key, prefix, test) in [
        (
            "cases",
            "opens_in_rust",
            a_typescript_sealed_envelope_opens_in_rust as fn(&Value, &Value),
        ),
        (
            "mustReject",
            "rejects_tampering",
            the_pinned_tampering_case_is_rejected_with_the_named_error,
        ),
    ] {
        for case in vector[key].as_array().unwrap_or_else(|| panic!("{key}")) {
            let name = case["name"].as_str().expect("case name");
            let (vector, case) = (Arc::clone(&vector), case.clone());
            trials.push(Trial::test(format!("{prefix}::{name}"), move || {
                test(&vector, &case);
                Ok(())
            }));
        }
    }
    libtest_mimic::run(&arguments, trials).exit();
}
