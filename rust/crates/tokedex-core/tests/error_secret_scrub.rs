//! No sent value survives in a provider error or in the upstream's own diagnostics on decoded output.
use serde_json::{Value, json};
use tokedex_core::errors::{
    ProviderErrorSubkind, RouterError, redact_error_detail, redact_router_error,
};

const KEY: &str = "sk-tokedex-sentinel-000000000000";

fn provider_error(raw: Value) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,
        invalid_response: false,
        subkind: ProviderErrorSubkind::Authentication,
        provider: "fixture".into(),
        model: "fixture-model".into(),
        status_code: Some(401),
        message: "provider request failed with HTTP 401".into(),
        provider_code: Some("invalid_api_key".into()),
        provider_type: Some(format!("type-{KEY}")),
        retry_after_ms: None,
        request_id: Some(KEY.into()),
        raw: Some(Box::new(raw)),
    }
}

#[test]
fn a_sent_value_as_a_nested_raw_key_is_scrubbed_and_an_ordinary_code_kept() {
    let error = redact_router_error(
        provider_error(json!({"error": {"details": {KEY: "echoed", "list": [{KEY: 1}]}}})),
        &[KEY.to_owned()],
    );
    let data = serde_json::to_string(&error.to_data()).unwrap();
    assert!(!data.contains(KEY), "a sent value survived: {data}");
    assert!(!format!("{error:?}").contains(KEY));
    let RouterError::Provider { provider_code, .. } = &error else {
        panic!("expected a provider error");
    };
    assert_eq!(provider_code.as_deref(), Some("invalid_api_key"));
}

#[test]
fn a_numeric_credential_echoed_as_a_raw_number_or_key_is_redacted_and_the_rest_kept() {
    const NUMERIC: &str = "123456789012";
    let error = redact_router_error(
        provider_error(json!({"error": {"details": {
            "echo": 123456789012_u64,
            NUMERIC: "keyed",
            "note": "ordinary detail",
        }}})),
        &[NUMERIC.to_owned()],
    );
    let data = serde_json::to_value(error.to_data()).unwrap();
    assert!(
        !data.to_string().contains(NUMERIC),
        "a sent value survived: {data}"
    );
    // Only the echoed value is replaced; the rest of the raw capture stays readable.
    let details = &data["raw"]["error"]["details"];
    assert_eq!(details["echo"], "[redacted]", "{data}");
    assert_eq!(details["[redacted]"], "keyed", "{data}");
    assert_eq!(details["note"], "ordinary detail", "{data}");
    assert_eq!(data["providerCode"], "invalid_api_key");
}

#[test]
fn a_number_carrying_a_long_credential_inside_it_is_still_withheld() {
    let error = redact_router_error(
        provider_error(json!({"echo": 91234567890129_u64})),
        &["123456789012".to_owned()],
    );
    let data = serde_json::to_value(error.to_data()).unwrap();
    assert!(!data.to_string().contains("123456789012"), "{data}");
    assert_eq!(data["providerCode"], "invalid_api_key");
}

#[test]
fn every_upstream_diagnostic_on_decoded_output_is_scrubbed() {
    let response = json!({
        "id": "resp_local", "providerResponseId": KEY, "status": "incomplete",
        "error": {"code": "server_error", "message": format!("echo {KEY}")},
        "incompleteDetails": {"reason": KEY},
        "termination": {"reason": "length", "nativeReason": KEY},
        "extensions": {"fixture": {KEY: KEY}},
        "output": [{"type": "message", "content": [{"type": "output_text", "text": "model text stays"}]}],
    });
    let mut values = vec![
        response.clone(),
        json!({"invocation": {"id": "inv_local", "providerInvocationId": KEY}, "responses": [response.clone()]}),
        json!({"type": "response.incomplete", "response": response.clone()}),
        json!({"responseIndex": 0, "event": {"type": "error", "error": {"code": KEY, "message": KEY}}}),
        json!({"event": {"type": "opaque", "dialect": "fixture", "nativeType": KEY, "data": {KEY: KEY}}}),
        json!({"event": {"type": "invocation.completed", "result": {"invocation": {"providerInvocationId": KEY}, "responses": [response]}}}),
    ];
    for value in &mut values {
        redact_error_detail(value, &[KEY.to_owned()]);
        let text = value.to_string();
        assert!(!text.contains(KEY), "a sent value survived: {text}");
    }
    assert_eq!(
        values[0]["output"][0]["content"][0]["text"], "model text stays",
        "model output is not rewritten"
    );
    assert_eq!(values[0]["error"]["code"], "server_error");
}

#[test]
fn a_credential_equal_to_an_envelope_key_scrubs_raw_keys_without_breaking_the_error() {
    // The scrub ignores values under 8 UTF-16 units; these are real envelope keys at or above it.
    for credential in ["provider", "providerCode", "statusCode", "requestId"] {
        let error = redact_router_error(
            provider_error(json!({"details": {credential: "echoed"}})),
            &[credential.to_owned()],
        );
        let RouterError::Provider {
            subkind,
            status_code,
            raw,
            ..
        } = &error
        else {
            panic!("{credential}: the error class changed: {error:?}");
        };
        assert_eq!(
            *subkind,
            ProviderErrorSubkind::Authentication,
            "{credential}"
        );
        assert_eq!(*status_code, Some(401), "{credential}");
        let data = error.to_data();
        assert_eq!(serde_json::to_value(&data).unwrap()["kind"], "Provider");
        let raw = serde_json::to_string(raw.as_deref().expect("raw kept")).unwrap();
        assert!(
            !raw.contains(&format!("\"{credential}\"")),
            "{credential}: the raw key survived: {raw}"
        );
    }
}

#[test]
fn a_number_is_matched_in_its_canonical_json_spelling() {
    let raw: Value =
        serde_json::from_str(r#"{"float": 42.0, "exponent": 4.2e1, "large": 1e21, "other": 142}"#)
            .unwrap();
    for (credential, field) in [("42", "float"), ("42", "exponent"), ("1e+21", "large")] {
        let error = redact_router_error(provider_error(raw.clone()), &[credential.to_owned()]);
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(
            data["raw"][field], "[redacted]",
            "{credential} as {field}: {data}"
        );
        // A number that only contains the credential's digits is a different number.
        assert_eq!(data["raw"]["other"], 142, "{credential}: {data}");
        assert_eq!(data["providerCode"], "invalid_api_key");
    }
}

#[test]
fn a_credential_spelled_like_a_typed_field_name_keeps_the_typed_shape() {
    let secrets = ["message", "code", "nativeReason"].map(str::to_owned);
    let mut response = json!({
        "id": "resp_local", "object": "response", "provider": "fixture", "model": "fixture-model",
        "createdAt": 1.0, "status": "failed", "output": [],
        "error": {"code": "server_error", "message": "message", "param": "code",
            "extensions": {"fixture": {"code": "nativeReason"}}},
        "termination": {"reason": "error", "nativeReason": "nativeReason"},
        "incompleteDetails": {"message": "kept"},
    });
    redact_error_detail(&mut response, &secrets);
    assert_eq!(response["error"]["code"], "server_error", "{response}");
    assert_eq!(response["error"]["message"], "[redacted]", "{response}");
    assert_eq!(response["error"]["param"], "[redacted]", "{response}");
    assert_eq!(response["termination"]["reason"], "error", "{response}");
    assert_eq!(
        response["termination"]["nativeReason"], "[redacted]",
        "{response}"
    );
    // Dynamic JSON has its keys scrubbed; an extension keeps its dialect key.
    assert_eq!(
        response["error"]["extensions"]["fixture"]["[redacted]"], "[redacted]",
        "{response}"
    );
    assert_eq!(
        response["incompleteDetails"]["[redacted]"], "kept",
        "{response}"
    );
    tokedex_core::ir::CanonicalResponse::from_value(response.clone())
        .unwrap_or_else(|error| panic!("the typed shape broke: {error:?} {response}"));
}
