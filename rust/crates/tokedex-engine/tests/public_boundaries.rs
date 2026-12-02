use serde_json::{Value, json};
use tokedex_core::errors::UPSTREAM_ERROR_BODY_MAX_CHARS;
use tokedex_core::errors::UPSTREAM_ERROR_MESSAGE_MAX_CHARS;
use tokedex_core::errors::upstream_error_body;
use tokedex_core::ir::REQUEST_CONTROL_MAX_ITEMS;
use tokedex_core::ir::REQUEST_LIST_TOTAL_MAX_ITEMS;
use tokedex_core::ir::REQUEST_MAX_DEPTH;
use tokedex_core::ir::REQUEST_OBJECT_MAX_KEYS;
use tokedex_core::ir::REQUEST_TOKEN_IDS_MAX_LENGTH;
use tokedex_core::ir::assert_canonical_request_bounds;
use tokedex_core::ir::assert_json_structure_bounds;
use tokedex_core::ir::canonical_item_id_kind;
use tokedex_core::ir::declared_tool_argument_defaults;
use tokedex_core::ir::fidelity_decision;
use tokedex_core::ir::fidelity_report;
use tokedex_core::ir::is_tool_argument_defaults;
use tokedex_core::ir::provider_egress_context;
use tokedex_core::ir::request_bounds_message;
use tokedex_core::ir::*;
use tokedex_core::types::REASONING_EFFORTS;
use tokedex_telemetry::validate_event_batch;

#[test]
fn public_admission_bounds_precede_shape_validation_and_leave_schema_payloads_opaque() {
    let request = json!({"model":"invented","input":"hello"});
    assert!(
        assert_canonical_request_bounds(
            &json!({"include":vec![json!("x");REQUEST_CONTROL_MAX_ITEMS+1]})
        )
        .is_err()
    );
    assert!(
        assert_canonical_request_bounds(
            &json!({"input":vec![Value::Null;REQUEST_LIST_TOTAL_MAX_ITEMS+1]})
        )
        .is_err()
    );
    assert!(assert_canonical_request_bounds(&json!({"input":{"type":"token_ids","tokenIds":vec![json!(0);REQUEST_TOKEN_IDS_MAX_LENGTH+1]}})).is_err());
    let mut deep = Value::Null;
    for _ in 0..REQUEST_MAX_DEPTH + 2 {
        deep = json!({"nested":deep});
    }
    assert!(assert_json_structure_bounds(&deep).is_err());
    let wide: serde_json::Map<String, Value> = (0..REQUEST_OBJECT_MAX_KEYS + 1)
        .map(|index| (index.to_string(), Value::Null))
        .collect();
    assert!(assert_json_structure_bounds(&Value::Object(wide)).is_err());
    let schema = json!({"model":"invented","input":"hello","tools":[{"type":"function","name":"lookup","parameters":{"enum":vec![Value::Null;REQUEST_CONTROL_MAX_ITEMS+1]}}]});
    validate_canonical_value("CanonicalResponseRequestSchema", &schema).unwrap();
    for effort in REASONING_EFFORTS {
        let mut value = request.clone();
        value["reasoning"] = json!({"effort":effort});
        validate_canonical_value("CanonicalResponseRequestSchema", &value).unwrap();
    }
    assert_eq!(
        request_bounds_message(RequestBoundsReason::Depth, REQUEST_MAX_DEPTH),
        format!("nesting is deeper than {REQUEST_MAX_DEPTH} levels")
    );
    assert_eq!(canonical_item_id_kind("function_call"), "call");
    validate_canonical_value("DialectSchema", &json!("invented.protocol")).unwrap();
    assert!(validate_canonical_value("DialectSchema", &json!(1)).is_err());
    let handle = json!({"type":"router_response","responseId":"response_fixture","ownerKey":"owner_fixture"});
    validate_canonical_value("StateHandleSchema", &handle).unwrap();
    assert!(
        validate_canonical_value(
            "StateHandleSchema",
            &json!({"type":"router_response","responseId":"response_fixture"})
        )
        .is_err()
    );
    let defaults = declared_tool_argument_defaults(
        &json!({"type":"object","properties":{"optional":{"default":1}}}),
    )
    .unwrap();
    assert!(is_tool_argument_defaults(
        &serde_json::to_value(defaults).unwrap()
    ));
    assert!(!is_tool_argument_defaults(&json!({"/bad~3escape":1})));
}

#[test]
fn public_egress_and_telemetry_boundaries_reject_credentials_and_request_content() {
    let profile = json!({"id":"fixture:profile"});
    let decision = fidelity_decision(
        &profile,
        fidelity_report(vec![], FidelityPolicy::Strict, vec![]),
        None,
    )
    .unwrap();
    let egress = provider_egress_context(
        &profile,
        "https://example.invalid:443/v1?x=1",
        None,
        &decision,
        None,
    )
    .unwrap();
    assert_eq!(egress.target.origin, "https://example.invalid");
    assert_eq!(egress.target.endpoint, "/v1?x=1");
    assert!(
        provider_egress_context(
            &profile,
            "https://credential@example.invalid/v1",
            None,
            &decision,
            None
        )
        .is_err()
    );
    assert!(
        provider_egress_context(
            &json!({"id":"other"}),
            "https://example.invalid/v1",
            None,
            &decision,
            None
        )
        .is_err()
    );
    let mut batch = json!({"sdk":{"name":"native-fixture","version":"0.0.0"},"schemaVersion":1,"sentAt":"2026-01-01T00:00:00Z","events":[{"type":"error","requestId":"fixture","provider":"fixture","model":"invented","error":{"kind":"Provider"}}]});
    validate_event_batch(&batch).unwrap();
    batch["events"][0]["prompt"] = json!("request content must stay local");
    assert!(validate_event_batch(&batch).is_err());
    let captured = upstream_error_body(500, &"x".repeat(UPSTREAM_ERROR_BODY_MAX_CHARS + 1), &[]);
    assert_eq!(captured.body.len(), UPSTREAM_ERROR_BODY_MAX_CHARS);
    let message = "x".repeat(UPSTREAM_ERROR_MESSAGE_MAX_CHARS + 1);
    let captured = upstream_error_body(500, &json!({"error":{"message":message}}).to_string(), &[]);
    assert_eq!(
        captured.message.unwrap().len(),
        UPSTREAM_ERROR_MESSAGE_MAX_CHARS
    );
}
