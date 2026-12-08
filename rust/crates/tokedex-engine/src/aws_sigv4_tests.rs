//! The SigV4 port reproduces the shared vectors and keeps the TypeScript refusals.
use super::*;
use serde_json::json;

fn suite() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/vectors/aws-sigv4/aws-suite.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    serde_json::from_str(&text).expect("suite json")
}

fn epoch_ms(iso: &str) -> u64 {
    // `YYYY-MM-DDTHH:MM:SSZ` only, as the suite writes it.
    let digits: Vec<i64> = iso
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().expect("digits"))
        .collect();
    let (year, month, day) = (digits[0], digits[1], digits[2]);
    let (y, m) = if month <= 2 {
        (year - 1, month + 9)
    } else {
        (year, month - 3)
    };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    ((days * 86_400 + digits[3] * 3600 + digits[4] * 60 + digits[5]) * 1000) as u64
}

fn sign_case(suite: &Value, case: &Value) -> (BTreeMap<String, String>, String) {
    let credentials = AwsCredentials {
        access_key_id: suite["credentials"]["accessKeyId"].as_str().unwrap().into(),
        secret_access_key: suite["credentials"]["secretAccessKey"]
            .as_str()
            .unwrap()
            .into(),
        session_token: case["sessionToken"].as_str().map(str::to_owned),
    };
    let headers: BTreeMap<String, String> = case["headers"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, value)| (name.clone(), value.as_str().unwrap().to_owned()))
        .collect();
    sign_aws_request(
        &credentials,
        case["region"].as_str().unwrap(),
        case["service"].as_str().unwrap(),
        case["method"].as_str().unwrap(),
        case["url"].as_str().unwrap(),
        &headers,
        case["body"].as_str().unwrap().as_bytes(),
        epoch_ms(case["signingTime"].as_str().unwrap()),
    )
    .expect("signed")
}

#[test]
fn reproduces_every_shared_vector() {
    let suite = suite();
    let cases = suite["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 12);
    for case in cases {
        let (headers, _) = sign_case(&suite, case);
        assert_eq!(
            headers["authorization"],
            case["authorization"].as_str().unwrap(),
            "{}",
            case["name"]
        );
        assert_eq!(
            headers.get("x-amz-security-token").map(String::as_str),
            case["sessionToken"].as_str(),
            "{}",
            case["name"]
        );
        assert!(!headers.contains_key("host"));
    }
}

#[test]
fn amz_date_formats_epoch_milliseconds_in_utc() {
    assert_eq!(
        amz_date(epoch_ms("2015-08-30T12:36:00Z")),
        "20150830T123600Z"
    );
    assert_eq!(
        amz_date(epoch_ms("2024-02-29T23:59:59Z")),
        "20240229T235959Z"
    );
    assert_eq!(amz_date(0), "19700101T000000Z");
}

const PROFILE: &str = r#"{"type":"aws-sigv4","service":"bedrock-mantle","accessKeyIdReference":"FIXTURE_AWS_KEY_ID","sessionTokenReference":"FIXTURE_AWS_TOKEN"}"#;
const ORIGIN: &str = "https://bedrock-mantle.us-west-2.api.aws";

fn profile() -> Value {
    serde_json::from_str(PROFILE).unwrap()
}

#[test]
fn an_invalid_profile_or_an_ambient_name_is_refused_before_any_read() {
    assert!(precheck(&profile(), ORIGIN, "FIXTURE_AWS_SECRET"));
    let mut changes = vec![
        json!({"service": "Bedrock"}),
        json!({"accessKeyIdReference": "lowercase"}),
        json!({"accessKeyIdReference": "TOKEDEX_KEY_ID"}),
        json!({"sessionTokenReference": "FIXTURE_AWS_KEY_ID"}),
        json!({"header": "authorization"}),
    ];
    for name in AMBIENT_AWS_CREDENTIAL_NAMES {
        changes.push(json!({"accessKeyIdReference": name}));
        changes.push(json!({"sessionTokenReference": name}));
    }
    for change in changes {
        let mut changed = profile();
        for (key, value) in change.as_object().unwrap() {
            changed[key] = value.clone();
        }
        assert!(
            !precheck(&changed, ORIGIN, "FIXTURE_AWS_SECRET"),
            "{change}"
        );
    }
    for reference in AMBIENT_AWS_CREDENTIAL_NAMES.into_iter().chain([
        "TOKEDEX_AWS_SECRET",
        "lower",
        "FIXTURE_AWS_KEY_ID",
        "FIXTURE_AWS_TOKEN",
    ]) {
        assert!(!precheck(&profile(), ORIGIN, reference), "{reference}");
    }
    for origin in [
        "https://bedrock-mantle.api.aws",
        "https://example.invalid",
        "https://bedrock-mantle.notaregion.api.aws",
    ] {
        assert!(
            !precheck(&profile(), origin, "FIXTURE_AWS_SECRET"),
            "{origin}"
        );
    }
}

#[test]
fn a_missing_or_malformed_credential_is_refused() {
    let secret = || "fixture-secret".to_owned();
    assert!(credentials(secret(), Some("AKIDEXAMPLE".into()), None).is_some());
    assert!(
        credentials(secret(), Some("AKIDEXAMPLE".into()), Some(String::new()))
            .is_some_and(|key| key.session_token.is_none())
    );
    assert!(credentials(secret(), None, None).is_none());
    assert!(credentials(secret(), Some(String::new()), None).is_none());
    assert!(credentials(secret(), Some("akid-lowercase".into()), None).is_none());
    assert!(
        credentials(
            secret(),
            Some("AKIDEXAMPLE".into()),
            Some("line\nbreak".into())
        )
        .is_none()
    );
    assert!(credentials(" ".into(), Some("AKIDEXAMPLE".into()), None).is_none());
}

#[test]
fn companion_references_list_what_a_profile_reads() {
    assert_eq!(
        companion_references(&profile()),
        (
            vec!["FIXTURE_AWS_KEY_ID".to_owned()],
            vec!["FIXTURE_AWS_TOKEN".to_owned()]
        )
    );
    assert_eq!(
        companion_references(&json!({"type": "bearer"})),
        (vec![], vec![])
    );
}

#[test]
fn a_bedrock_api_key_reference_follows_the_companion_rule() {
    let mut dual = profile();
    dual["bearerTokenReference"] = json!("FIXTURE_BEDROCK_API_KEY");
    assert!(precheck(&dual, ORIGIN, "FIXTURE_AWS_SECRET"));
    assert_eq!(bearer_reference(&dual), Some("FIXTURE_BEDROCK_API_KEY"));
    assert_eq!(bearer_reference(&profile()), None);
    assert_eq!(
        companion_references(&dual).1,
        vec![
            "FIXTURE_AWS_TOKEN".to_owned(),
            "FIXTURE_BEDROCK_API_KEY".to_owned()
        ]
    );
    assert!(!precheck(&dual, ORIGIN, "FIXTURE_BEDROCK_API_KEY"));
    for name in AMBIENT_AWS_CREDENTIAL_NAMES.into_iter().chain([
        "AWS_BEARER_TOKEN_BEDROCK",
        "FIXTURE_AWS_KEY_ID",
        "FIXTURE_AWS_TOKEN",
        "lower",
    ]) {
        let mut changed = dual.clone();
        changed["bearerTokenReference"] = json!(name);
        assert!(!precheck(&changed, ORIGIN, "FIXTURE_AWS_SECRET"), "{name}");
    }
    assert_eq!(
        bearer_token(Some("fixture-bedrock-api-key".into())).as_deref(),
        Some("fixture-bedrock-api-key")
    );
    for refused in ["", " ", "two words", "line\nbreak", "{\"source\":\"pod\"}"] {
        assert!(bearer_token(Some(refused.into())).is_none(), "{refused:?}");
    }
    assert!(bearer_token(None).is_none());
}
