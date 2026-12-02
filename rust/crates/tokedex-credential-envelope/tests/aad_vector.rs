//! The AAD / encryption-context canonicalization is part of the on-disk format:
//! if these bytes ever move, every stored envelope becomes unopenable — and a
//! byte this port gets wrong means a TypeScript-sealed envelope cannot be
//! opened here at all.
//!
//! ── THE BYTES ARE NOT PINNED HERE ───────────────────────────────────────────
//!
//! They live in `conformance/vectors/credential-envelope/aad-canonicalization.json`,
//! read by this file and by the TypeScript suite from the same path. That is the
//! shared case-set rule: a CASE SET copied per language silently loses coverage — a case
//! missing from one copy asserts nothing, nothing goes red, and all suites stay
//! green while the guarantee evaporates.
//!
//! So: add a case to the JSON, not to this file. What stays here is the prose,
//! the structural decode, and the required-case-names guard.
//!
//! TWO CASES THIS PORT CANNOT EXPRESS, AND WHAT IS ASSERTED INSTEAD. The vector
//! itself grants Rust one exemption (`aad.orderIndependence.unsupported`) and
//! the type system forces a second (`context_non_string_value`): a fixed struct
//! has no caller-visible field order, and an `EncryptionContext` holds
//! `String` values, so neither mistake is representable. Both are asserted
//! NEGATIVELY below — the exemption must still be declared in the vector, and
//! the case must still be present in the shape that made it inexpressible — so
//! that a change to the vector cannot silently drop the coverage on this side.

use std::collections::BTreeSet;
use std::path::PathBuf;

use libtest_mimic::{Arguments, Trial};
use serde_json::Value;
use tokedex_credential_envelope::aad::{
    AAD_FIELDS, EncryptionContext, EnvelopeAad, canonicalize_aad,
};

fn vector() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/vectors/credential-envelope/aad-canonicalization.json");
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

/// A tagged value from the vector: `{string: [..]}`, `{uint: n}`, or `{json: x}`
/// (the last pins a WRONG type, so it is passed through verbatim).
fn build_value(tagged: &Value) -> Value {
    if let Some(parts) = tagged.get("string") {
        return Value::String(build_string(parts));
    }
    if let Some(uint) = tagged.get("uint") {
        return uint.clone();
    }
    tagged.get("json").cloned().unwrap_or(Value::Null)
}

/// The AAD a case describes, as the JSON an untrusted store would hand us. A
/// field absent from the case is absent from the object.
fn build_aad(case: &Value) -> Value {
    let Some(fields) = case.get("aad") else {
        return case.get("aadJson").cloned().unwrap_or(Value::Null);
    };
    let mut built = serde_json::Map::new();
    for (name, tagged) in fields.as_object().expect("aad must be an object") {
        built.insert(name.clone(), build_value(tagged));
    }
    Value::Object(built)
}

/// Context entries as an ORDERED LIST of pairs — the shape that can hold a
/// duplicate key, which a map cannot.
fn build_context_pairs(case: &Value) -> Vec<(String, String)> {
    case.get("entries")
        .and_then(Value::as_array)
        .expect("entries must be an array")
        .iter()
        .map(|entry| {
            let key = build_string(entry.get("key").expect("entry has a key"));
            let value = entry.get("value").map_or_else(
                || {
                    panic!(
                        "entry {key} has a non-string valueJson, which Rust cannot express — see \
                         the module header"
                    )
                },
                build_string,
            );
            (key, value)
        })
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn cases<'a>(vector: &'a Value, section: &str, kind: &str) -> &'a Vec<Value> {
    vector[section][kind]
        .as_array()
        .unwrap_or_else(|| panic!("vector has {section}.{kind}"))
}

fn case_by_name<'a>(list: &'a [Value], name: &str) -> &'a Value {
    list.iter()
        .find(|case| case["name"] == Value::String(name.to_owned()))
        .unwrap_or_else(|| panic!("vector lost the case \"{name}\""))
}

// ── AAD ─────────────────────────────────────────────────────────────────────

fn aad_positive_reproduces_the_pinned_bytes(case: &Value) {
    let name = case["name"].as_str().expect("case name");
    let aad = EnvelopeAad::from_json(&build_aad(case))
        .unwrap_or_else(|error| panic!("{name} should validate: {error}"));
    let bytes = canonicalize_aad(&aad).unwrap_or_else(|error| panic!("{name}: {error}"));
    assert_eq!(
        hex(&bytes),
        case["expectedHex"].as_str().expect("expectedHex"),
        "{name} — {}",
        case["description"]
    );
}

fn aad_negatives_are_present() {
    let vector = vector();
    assert!(
        !cases(&vector, "aad", "negative").is_empty(),
        "the vector must carry negatives"
    );
}

fn aad_negative_is_rejected(case: &Value) {
    let name = case["name"].as_str().expect("case name");
    let built = build_aad(case);
    assert!(
        EnvelopeAad::from_json(&built).is_err(),
        "{name} must be REJECTED, not normalised — {}",
        case["description"]
    );
}

/// The paired presence assertion for the negatives above: the same reader, over
/// the same subject, ACCEPTS the baseline. Without this, a `from_json` that
/// rejected everything would pass the negative battery.
fn the_same_reader_accepts_the_baseline_it_rejects_the_negatives_against() {
    let vector = vector();
    let baseline = case_by_name(cases(&vector, "aad", "positive"), "aad_baseline_ascii");
    let aad = EnvelopeAad::from_json(&build_aad(baseline)).expect("the baseline AAD is valid");
    assert_eq!(aad.tenant_id, "acme");
    assert_eq!(aad.credential_version, 7);
}

fn aad_must_differ_pairs_are_present() {
    let vector = vector();
    let pairs = vector["aad"]["mustDifferPairs"]
        .as_array()
        .expect("mustDifferPairs");
    assert!(!pairs.is_empty(), "the vector must carry mustDifferPairs");
}

fn aad_must_differ_pair_differs(positives: &[Value], pair: &Value) {
    let left_name = pair["pair"][0].as_str().expect("pair name");
    let right_name = pair["pair"][1].as_str().expect("pair name");
    // Recomputed, not compared as recorded hex: this port must be the one
    // that disagrees, not the vector file agreeing with itself.
    let left = canonicalize_aad(
        &EnvelopeAad::from_json(&build_aad(case_by_name(positives, left_name))).expect(left_name),
    )
    .expect(left_name);
    let right = canonicalize_aad(
        &EnvelopeAad::from_json(&build_aad(case_by_name(positives, right_name))).expect(right_name),
    )
    .expect(right_name);
    assert_ne!(
        hex(&left),
        hex(&right),
        "{left_name} vs {right_name} — {}",
        pair["why"]
    );
}

/// Rust cannot express "the same five fields in a different property order":
/// [`EnvelopeAad`] is a fixed struct. The vector says so itself. This asserts
/// the EXEMPTION IS STILL DECLARED — if the vector stops exempting Rust, this
/// port owes it a real test and this fails until someone writes one.
fn the_order_independence_exemption_is_still_declared() {
    let vector = vector();
    let unsupported = vector["aad"]["orderIndependence"]["unsupported"]
        .as_array()
        .expect("orderIndependence.unsupported");
    assert!(
        unsupported.contains(&Value::String("rust".to_owned())),
        "the vector no longer exempts rust from orderIndependence — implement the case"
    );
}

// ── Encryption context ──────────────────────────────────────────────────────

fn context_positive_reproduces_the_pinned_bytes(case: &Value) {
    let name = case["name"].as_str().expect("case name");
    let context = EncryptionContext::from_pairs(build_context_pairs(case))
        .unwrap_or_else(|error| panic!("{name} should build: {error}"));
    let bytes = context
        .canonicalize()
        .unwrap_or_else(|error| panic!("{name}: {error}"));
    assert_eq!(
        hex(&bytes),
        case["expectedHex"].as_str().expect("expectedHex"),
        "{name} — {}",
        case["description"]
    );
}

fn context_negative_is_rejected(case: &Value) {
    let name = case["name"].as_str().expect("case name");
    let entries = case["entries"].as_array().expect("entries");
    // `context_non_string_value` pins a WRONG-TYPED value. An
    // `EncryptionContext` is `String`-valued, so the mistake is
    // unrepresentable in this port — assert it is still the SHAPE that made
    // it unrepresentable, so a vector change that turns it into a
    // representable case cannot pass silently here.
    if entries.iter().any(|entry| entry.get("valueJson").is_some()) {
        assert!(
            entries
                .iter()
                .any(|entry| entry.get("valueJson").is_some_and(|v| !v.is_string())),
            "{name} no longer pins a non-string value; this port must test it directly"
        );
        return;
    }
    let pairs: Vec<(String, String)> = entries
        .iter()
        .map(|entry| (build_string(&entry["key"]), build_string(&entry["value"])))
        .collect();
    assert!(
        EncryptionContext::from_pairs(pairs).is_err(),
        "{name} must be REJECTED — {}",
        case["description"]
    );
}

/// Paired presence for the context negatives: the same constructor accepts the
/// baseline list it rejects duplicates and empty keys from.
fn the_same_constructor_accepts_the_baseline_context() {
    let vector = vector();
    let baseline = case_by_name(cases(&vector, "context", "positive"), "context_baseline");
    let context =
        EncryptionContext::from_pairs(build_context_pairs(baseline)).expect("baseline builds");
    assert_eq!(context.get("tenantId"), Some("acme"));
    assert_eq!(context.len(), 7);
}

fn context_canonical_hex(positives: &[Value], name: &str) -> String {
    hex(
        &EncryptionContext::from_pairs(build_context_pairs(case_by_name(positives, name)))
            .expect(name)
            .canonicalize()
            .expect(name),
    )
}

fn context_pair_names(pair: &Value) -> (&str, &str) {
    (
        pair["pair"][0].as_str().expect("name"),
        pair["pair"][1].as_str().expect("name"),
    )
}

fn context_must_equal_pair_is_equal(positives: &[Value], pair: &Value) {
    let (left, right) = context_pair_names(pair);
    assert_eq!(
        context_canonical_hex(positives, left),
        context_canonical_hex(positives, right),
        "{left} vs {right} — {}",
        pair["why"]
    );
}

fn context_must_differ_pair_differs(positives: &[Value], pair: &Value) {
    let (left, right) = context_pair_names(pair);
    assert_ne!(
        context_canonical_hex(positives, left),
        context_canonical_hex(positives, right),
        "{left} vs {right} — {}",
        pair["why"]
    );
}

// ── The vector still pins what it was written to pin ────────────────────────
//
// `conformance/VECTORS.md`: any case that pins a documented DECISION must
// appear in its port's required-case-names list. No counts and no floors.

const REQUIRED_AAD_POSITIVES: [&str; 9] = [
    "aad_baseline_ascii",
    "aad_non_ascii_nfc",
    "aad_non_ascii_nfd",          // Unicode normalisation: none
    "aad_astral_tenant",          // lengths count bytes, not UTF-16 code units
    "aad_embedded_control_bytes", // no escaping policy
    "aad_delimiter_smuggling",
    "aad_delimiter_smuggling_control",
    "aad_zero_versions",             // empty vs missing is not representable
    "aad_max_safe_integer_versions", // the pinned integer range, top end
];

const REQUIRED_AAD_NEGATIVES: [&str; 8] = [
    "aad_omitted_tenant_id",
    "aad_empty_tenant_id",
    "aad_unknown_field", // rejection, not dropping
    "aad_version_as_string",
    "aad_tenant_as_number",
    "aad_version_negative",
    "aad_version_fractional",
    "aad_version_above_max_safe_integer", // the pinned integer range, past the top
];

const REQUIRED_CONTEXT_POSITIVES: [&str; 6] = [
    "context_baseline",
    "context_baseline_scrambled_input_order",
    "context_astral_key_ordering", // UTF-8 byte order, never the language's sort
    "context_empty_value",
    "context_key_absent",
    "context_empty_map",
];

const REQUIRED_CONTEXT_NEGATIVES: [&str; 3] = [
    "context_duplicate_key",
    "context_empty_key",
    "context_non_string_value",
];

fn the_vector_carries_every_decision_pinning_case() {
    let vector = vector();
    let names = |section: &str, kind: &str| -> BTreeSet<String> {
        cases(&vector, section, kind)
            .iter()
            .filter_map(|case| case["name"].as_str().map(str::to_owned))
            .collect()
    };
    for (required, present, label) in [
        (
            REQUIRED_AAD_POSITIVES.as_slice(),
            names("aad", "positive"),
            "aad.positive",
        ),
        (
            REQUIRED_AAD_NEGATIVES.as_slice(),
            names("aad", "negative"),
            "aad.negative",
        ),
        (
            REQUIRED_CONTEXT_POSITIVES.as_slice(),
            names("context", "positive"),
            "context.positive",
        ),
        (
            REQUIRED_CONTEXT_NEGATIVES.as_slice(),
            names("context", "negative"),
            "context.negative",
        ),
    ] {
        for name in required {
            assert!(
                present.contains(*name),
                "{label} lost the decision-pinning case \"{name}\""
            );
        }
    }
}

fn this_port_encodes_the_field_set_the_vector_names() {
    let vector = vector();
    let fields: Vec<&str> = vector["aadFields"]
        .as_array()
        .expect("aadFields")
        .iter()
        .map(|field| field.as_str().expect("field name"))
        .collect();
    assert_eq!(
        AAD_FIELDS.as_slice(),
        fields.as_slice(),
        "the field set/order is on the wire; a port may not reorder it"
    );
}

fn the_domain_labels_separate_the_two_frames() {
    let vector = vector();
    let aad_domain = vector["aadDomain"].as_str().expect("aadDomain");
    let context_domain = vector["contextDomain"].as_str().expect("contextDomain");
    let aad = canonicalize_aad(&baseline_aad()).expect("baseline canonicalizes");
    assert!(
        aad.starts_with(aad_domain.as_bytes()),
        "the AAD frame opens with its domain label"
    );
    assert!(
        aad_domain.ends_with('\n'),
        "the label ends in a newline so it can never prefix-collide with a longer label"
    );
    let context = EncryptionContext::from_pairs([("tenantId", "acme")])
        .expect("context builds")
        .canonicalize()
        .expect("context canonicalizes");
    assert!(context.starts_with(context_domain.as_bytes()));
    assert_ne!(
        aad_domain, context_domain,
        "the two frames must not share a domain label"
    );
}

fn baseline_aad() -> EnvelopeAad {
    EnvelopeAad {
        tenant_id: "acme".to_owned(),
        credential_binding_id: "b-123".to_owned(),
        provider_slot: "openai/api-key".to_owned(),
        credential_version: 7,
        schema_version: 1,
    }
}

// ── The frame is the documented frame ───────────────────────────────────────
//
// Everything above compares this port against expectations it can also produce.
// That is the right guard for an on-disk format — it makes the bytes immovable —
// but on its own it would be satisfied by ANY self-consistent encoder. This
// walks the baseline bytes field by field FROM THE SPEC, so the port is anchored
// to the written rules and not only to the recorded hex.

fn the_baseline_aad_decodes_field_by_field_from_the_spec() {
    let vector = vector();
    let bytes = canonicalize_aad(&baseline_aad()).expect("baseline canonicalizes");
    let domain = vector["aadDomain"].as_str().expect("aadDomain");
    let mut offset = domain.len();

    let read_u64 = |offset: &mut usize| -> u64 {
        let slice: [u8; 8] = bytes[*offset..*offset + 8].try_into().expect("8 bytes");
        *offset += 8;
        u64::from_be_bytes(slice)
    };
    let read_str = |offset: &mut usize| -> String {
        let length = usize::try_from(read_u64(offset)).expect("length fits");
        let text = std::str::from_utf8(&bytes[*offset..*offset + length])
            .expect("UTF-8, no escaping")
            .to_owned();
        *offset += length;
        text
    };

    assert_eq!(read_u64(&mut offset), 5, "field count is always 5");
    let mut seen = Vec::new();
    for _ in 0..5 {
        let name = read_str(&mut offset);
        let tag = bytes[offset];
        offset += 1;
        match tag {
            0x01 => {
                let value = read_str(&mut offset);
                match name.as_str() {
                    "credentialBindingId" => assert_eq!(value, "b-123"),
                    "providerSlot" => assert_eq!(value, "openai/api-key"),
                    "tenantId" => assert_eq!(value, "acme"),
                    other => panic!("string tag on {other}"),
                }
            }
            0x02 => {
                let value = read_u64(&mut offset);
                match name.as_str() {
                    "credentialVersion" => assert_eq!(value, 7),
                    "schemaVersion" => assert_eq!(value, 1),
                    other => panic!("uint tag on {other}"),
                }
            }
            other => panic!("unknown type tag {other:#04x}"),
        }
        seen.push(name);
    }
    assert_eq!(
        seen,
        AAD_FIELDS.map(str::to_owned).to_vec(),
        "fields are emitted in the pinned order, names on the wire"
    );
    assert_eq!(offset, bytes.len(), "no trailing bytes, no delimiters");
}

// ── One test per vector case ────────────────────────────────────────────────

/// Each positive, negative and pair in the vector is its own test, named
/// `<section>::<kind>::<case>` (pairs join their two case names with `::`).
fn main() {
    let arguments = Arguments::from_args();
    let vector = vector();
    let mut trials: Vec<Trial> = [
        (
            "the_same_reader_accepts_the_baseline_it_rejects_the_negatives_against",
            the_same_reader_accepts_the_baseline_it_rejects_the_negatives_against as fn(),
        ),
        ("aad_negatives_are_present", aad_negatives_are_present),
        (
            "aad_must_differ_pairs_are_present",
            aad_must_differ_pairs_are_present,
        ),
        (
            "the_order_independence_exemption_is_still_declared",
            the_order_independence_exemption_is_still_declared,
        ),
        (
            "the_same_constructor_accepts_the_baseline_context",
            the_same_constructor_accepts_the_baseline_context,
        ),
        (
            "the_vector_carries_every_decision_pinning_case",
            the_vector_carries_every_decision_pinning_case,
        ),
        (
            "this_port_encodes_the_field_set_the_vector_names",
            this_port_encodes_the_field_set_the_vector_names,
        ),
        (
            "the_domain_labels_separate_the_two_frames",
            the_domain_labels_separate_the_two_frames,
        ),
        (
            "the_baseline_aad_decodes_field_by_field_from_the_spec",
            the_baseline_aad_decodes_field_by_field_from_the_spec,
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

    let per_case = |section: &str, kind: &str, test: fn(&Value)| -> Vec<Trial> {
        cases(&vector, section, kind)
            .iter()
            .map(|case| {
                let name = case["name"].as_str().expect("case name");
                let case = case.clone();
                Trial::test(format!("{section}::{kind}::{name}"), move || {
                    test(&case);
                    Ok(())
                })
            })
            .collect()
    };
    trials.extend(per_case(
        "aad",
        "positive",
        aad_positive_reproduces_the_pinned_bytes,
    ));
    trials.extend(per_case("aad", "negative", aad_negative_is_rejected));
    trials.extend(per_case(
        "context",
        "positive",
        context_positive_reproduces_the_pinned_bytes,
    ));
    trials.extend(per_case(
        "context",
        "negative",
        context_negative_is_rejected,
    ));

    let per_pair = |section: &str, kind: &str, test: fn(&[Value], &Value)| -> Vec<Trial> {
        let positives = cases(&vector, section, "positive").clone();
        vector[section][kind]
            .as_array()
            .unwrap_or_else(|| panic!("vector has {section}.{kind}"))
            .iter()
            .map(|pair| {
                let label = format!(
                    "{section}::{kind}::{}::{}",
                    pair["pair"][0].as_str().expect("pair name"),
                    pair["pair"][1].as_str().expect("pair name")
                );
                let (positives, pair) = (positives.clone(), pair.clone());
                Trial::test(label, move || {
                    test(&positives, &pair);
                    Ok(())
                })
            })
            .collect()
    };
    trials.extend(per_pair(
        "aad",
        "mustDifferPairs",
        aad_must_differ_pair_differs,
    ));
    trials.extend(per_pair(
        "context",
        "mustEqualPairs",
        context_must_equal_pair_is_equal,
    ));
    trials.extend(per_pair(
        "context",
        "mustDifferPairs",
        context_must_differ_pair_differs,
    ));
    libtest_mimic::run(&arguments, trials).exit();
}
