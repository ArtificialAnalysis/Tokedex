//! The Snowflake key-pair port reproduces the shared vector and keeps the TypeScript refusals.
use super::*;

fn conformance(path: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance")
        .join(path)
}

fn vector() -> Value {
    let path = conformance("vectors/snowflake-keypair-jwt/claims.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    serde_json::from_str(&text).expect("vector json")
}

fn pem(der: &[u8]) -> String {
    let body = STANDARD.encode(der);
    let lines: Vec<&str> = body
        .as_bytes()
        .chunks(64)
        .map(|chunk| std::str::from_utf8(chunk).expect("base64"))
        .collect();
    let dashes = "-".repeat(5);
    format!(
        "{dashes}BEGIN PRIVATE KEY{dashes}\n{}\n{dashes}END PRIVATE KEY{dashes}\n",
        lines.join("\n")
    )
}

fn fixture_der(vector: &Value) -> Vec<u8> {
    std::fs::read(conformance(vector["key"].as_str().expect("key path"))).expect("fixture key")
}

fn scope() -> [String; 4] {
    [
        "production",
        "snowflake-default",
        "SNOWFLAKE_PRIVATE_KEY",
        "fixture",
    ]
    .map(str::to_owned)
}

#[derive(Default, Debug, PartialEq)]
struct Reads {
    user: u32,
    key: u32,
}

/// The order a host reads in: the request is checked, then the user, then the key.
fn sign(
    case: &Value,
    key: &str,
    reads: &mut Reads,
    profile: &Value,
) -> Result<BTreeMap<String, String>, Refusal> {
    let method = case["method"].as_str().expect("method");
    let url = case["url"].as_str().expect("url");
    chat_account(method, url)?;
    reads.user += 1;
    let user = checked_user(case["user"].as_str())?;
    reads.key += 1;
    let pending = PendingJwt {
        profile: profile.clone(),
        scope: scope(),
        user,
        material: Zeroizing::new(key.to_owned()),
    };
    let mut headers = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]);
    Jwts::default().sign(
        &pending,
        method,
        url,
        &mut headers,
        case["nowMs"].as_u64().expect("nowMs"),
    )?;
    Ok(headers)
}

fn refusal(name: &str) -> Refusal {
    match name {
        "request" => Refusal::Request,
        "user" => Refusal::User,
        "keyFormat" => Refusal::KeyFormat,
        other => panic!("unknown refusal {other}"),
    }
}

#[test]
fn snowflake_keypair_vector() {
    let vector = vector();
    let der = fixture_der(&vector);
    let profile = &vector["profile"];
    for case in vector["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().unwrap_or("");
        let key = match case["keyAppendHex"].as_str() {
            Some(hex) => {
                let mut bytes = der.clone();
                bytes.extend(
                    (0..hex.len())
                        .step_by(2)
                        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).expect("hex")),
                );
                pem(&bytes)
            }
            None => pem(&der),
        };
        let mut reads = Reads::default();
        let expected = &case["expected"];
        if let Some(refused) = expected["refused"].as_str() {
            let outcome = sign(case, &key, &mut reads, profile);
            assert_eq!(outcome.err(), Some(refusal(refused)), "{name}");
            let want = match refused {
                "request" => Reads { user: 0, key: 0 },
                "user" => Reads { user: 1, key: 0 },
                _ => Reads { user: 1, key: 1 },
            };
            assert_eq!(reads, want, "{name}");
            continue;
        }
        let headers = sign(case, &key, &mut reads, profile)
            .unwrap_or_else(|refused| panic!("{name}: {refused:?}"));
        let token = format!(
            "{}.{}.{}",
            URL_SAFE_NO_PAD.encode(expected["header"].to_string()),
            URL_SAFE_NO_PAD.encode(expected["claims"].to_string()),
            expected["signature"].as_str().expect("signature")
        );
        assert_eq!(
            headers,
            BTreeMap::from([
                ("content-type".to_owned(), "application/json".to_owned()),
                ("authorization".to_owned(), format!("Bearer {token}")),
                (
                    TOKEN_TYPE_HEADER.to_owned(),
                    expected["tokenType"]
                        .as_str()
                        .expect("tokenType")
                        .to_owned()
                ),
            ]),
            "{name}"
        );
        assert!(
            expected["claims"]["iss"]
                .as_str()
                .expect("iss")
                .ends_with(vector["fingerprint"].as_str().expect("fingerprint"))
        );
    }
}

#[test]
fn a_snowflake_jwt_is_reused_until_its_skew_and_never_crosses_a_key_or_user() {
    let vector = vector();
    let profile = &vector["profile"];
    let key = pem(&fixture_der(&vector));
    let jwts = Jwts::default();
    let at = 1_700_000_000_000;
    let first = jwts
        .jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &key,
            at,
        )
        .expect("signed");
    let reuse = at + (3600 - 300 - 1) * 1000;
    assert_eq!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &key,
            reuse
        )
        .expect("cached"),
        first
    );
    assert_ne!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "OTHER_USER",
            &key,
            reuse
        )
        .expect("other user"),
        first
    );
    let rotated = format!("{key}\n");
    assert_ne!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &rotated,
            reuse
        )
        .expect("rotated"),
        first,
        "another key digest"
    );
    assert_ne!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &key,
            reuse + 1000
        )
        .expect("resigned"),
        first
    );
}

#[test]
fn each_snowflake_key_refusal_has_its_own_message() {
    let vector = vector();
    let profile = &vector["profile"];
    let key = pem(&fixture_der(&vector));
    let curve = ring::signature::EcdsaKeyPair::generate_pkcs8(
        &ring::signature::ECDSA_P256_SHA256_ASN1_SIGNING,
        &SystemRandom::new(),
    )
    .expect("ec key");
    for (material, want) in [
        (String::new(), Refusal::KeyUnavailable),
        (
            key.replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY"),
            Refusal::KeyEncrypted,
        ),
        (
            key.replace("PRIVATE KEY", "RSA PRIVATE KEY"),
            Refusal::KeyFormat,
        ),
        (pem(curve.as_ref()), Refusal::KeyFormat),
        (
            format!("{key}{}", " ".repeat(16 * 1024)),
            Refusal::KeyFormat,
        ),
    ] {
        let outcome = Jwts::default().jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &material,
            1_700_000_000_000,
        );
        assert_eq!(outcome.err(), Some(want), "{want:?}");
    }
    assert_eq!(
        Refusal::KeySize.message(),
        "Snowflake private key must be a 2048-, 3072- or 4096-bit RSA key"
    );
    assert_eq!(
        Refusal::KeyExponent.message(),
        "Snowflake private key must use the RSA public exponent 65537"
    );
}

#[test]
fn a_snowflake_profile_outside_its_reviewed_shape_is_refused() {
    let vector = vector();
    let profile = vector["profile"].clone();
    assert!(valid_profile(&profile));
    assert_eq!(
        companion_references(&profile),
        vec!["SNOWFLAKE_USER".to_owned()]
    );
    for (field, value) in [
        ("type", json!("bearer")),
        ("header", json!("x-api-key")),
        ("credentialFormat", json!("pkcs1-pem.v1")),
        ("userReference", json!("lower")),
        ("userReference", json!("TOKEDEX_USER")),
        ("tokenLifetimeSeconds", json!(59)),
        ("tokenLifetimeSeconds", json!(3601)),
        ("refreshSkewSeconds", json!(3600)),
        ("extra", json!(true)),
    ] {
        let mut changed = profile.clone();
        changed[field] = value;
        assert!(!valid_profile(&changed), "{field}");
    }
}

#[test]
fn an_invalid_snowflake_clock_is_refused_on_signing_and_on_a_cache_hit() {
    let vector = vector();
    let profile = &vector["profile"];
    let key = pem(&fixture_der(&vector));
    let jwts = Jwts::default();
    let late = MAX_CLOCK_MS + 1;
    assert_eq!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &key,
            late
        )
        .err(),
        Some(Refusal::Clock)
    );
    jwts.jwt(
        profile,
        &scope(),
        "FIXTURE-ACCOUNT",
        "FIXTURE_USER",
        &key,
        1_700_000_000_000,
    )
    .expect("signed");
    assert_eq!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &key,
            late
        )
        .err(),
        Some(Refusal::Clock)
    );
}

#[test]
fn a_snowflake_signature_refuses_any_other_final_request() {
    let vector = vector();
    let url = vector["cases"][0]["url"].as_str().expect("url");
    let pending = PendingJwt {
        profile: vector["profile"].clone(),
        scope: scope(),
        user: "FIXTURE_USER".into(),
        material: Zeroizing::new(pem(&fixture_der(&vector))),
    };
    for (method, url) in [
        ("GET", url.to_owned()),
        ("POST", format!("{url}?")),
        ("POST", url.replace("/chat/completions", "/responses")),
    ] {
        let outcome = Jwts::default().sign(
            &pending,
            method,
            &url,
            &mut BTreeMap::new(),
            1_700_000_000_000,
        );
        assert_eq!(outcome.err(), Some(Refusal::Request), "{method} {url}");
    }
}

#[test]
fn pkcs1_der_under_pkcs8_armor_and_non_ascii_material_are_refused() {
    let vector = vector();
    let profile = &vector["profile"];
    let der = fixture_der(&vector);
    // The fixture's PKCS#8 layout: SEQUENCE, version, AlgorithmIdentifier, then
    // OCTET STRING (long form, two length bytes) holding the PKCS#1 key.
    assert_eq!(&der[22..24], &[0x04, 0x82]);
    let pkcs1 = &der[26..];
    let jwts = Jwts::default();
    let at = 1_700_000_000_000;
    assert_eq!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &pem(pkcs1),
            at
        )
        .err(),
        Some(Refusal::KeyFormat)
    );
    let marked = format!("{}fixture-marker-\u{e9}", pem(&der));
    assert_eq!(
        jwts.jwt(
            profile,
            &scope(),
            "FIXTURE-ACCOUNT",
            "FIXTURE_USER",
            &marked,
            at
        )
        .err(),
        Some(Refusal::KeyFormat)
    );
}

/// The v1 key contract: each disposable key signs the first case's request, or is refused by its own check.
#[test]
fn snowflake_keypair_key_contract() {
    let vector = vector();
    let profile = &vector["profile"];
    let case = &vector["cases"][0];
    for entry in vector["keys"].as_array().expect("keys") {
        let name = entry["name"].as_str().unwrap_or("");
        let der =
            std::fs::read(conformance(entry["key"].as_str().expect("key"))).expect("fixture key");
        let mut reads = Reads::default();
        let expected = &entry["expected"];
        let outcome = sign(case, &pem(&der), &mut reads, profile);
        assert_eq!(reads, Reads { user: 1, key: 1 }, "{name}");
        match expected["refused"].as_str() {
            Some(refused) => {
                let want = match refused {
                    "keyFormat" => Refusal::KeyFormat,
                    "keySize" => Refusal::KeySize,
                    "keyExponent" => Refusal::KeyExponent,
                    other => panic!("unknown refusal {other}"),
                };
                assert_eq!(outcome.err(), Some(want), "{name}");
            }
            None => {
                let headers = outcome.unwrap_or_else(|refused| panic!("{name}: {refused:?}"));
                let token = format!(
                    "{}.{}.{}",
                    URL_SAFE_NO_PAD.encode(expected["header"].to_string()),
                    URL_SAFE_NO_PAD.encode(expected["claims"].to_string()),
                    expected["signature"].as_str().expect("signature")
                );
                assert_eq!(
                    headers["authorization"],
                    format!("Bearer {token}"),
                    "{name}"
                );
            }
        }
    }
}
