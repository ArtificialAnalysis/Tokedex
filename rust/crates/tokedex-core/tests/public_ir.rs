use serde_json::{Value, json};
use tokedex_core::ir::analyze_function_input_schemas;
use tokedex_core::ir::analyze_reasoning_effort;
use tokedex_core::ir::assert_supported;
use tokedex_core::ir::canonical_stringify;
use tokedex_core::ir::evaluate_provider_constraints;
use tokedex_core::ir::evaluate_provider_degradations;
use tokedex_core::ir::fidelity_decision;
use tokedex_core::ir::fidelity_report;
use tokedex_core::ir::lossless_transform;
use tokedex_core::ir::merge_fidelity_reports;
use tokedex_core::ir::unsupported;
use tokedex_core::ir::validate_provider_profile;
use tokedex_core::ir::*;
use tokedex_core::ir::{echoes_tool_call, tool_arguments_key};

#[test]
fn only_a_length_turn_that_kept_to_its_schema_can_be_continued() {
    let ended = |native: &str| {
        CanonicalResponse::from_value(json!({
            "id":"response-fixture","object":"response","provider":"fixture","model":"fixture-model",
            "status":"incomplete","createdAt":1,"termination":{"reason":"length","nativeReason":native},
            "output":[{"type":"function_call","id":"function-fixture","assistantMessageId":"turn-fixture",
                "callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}"}]
        }))
        .unwrap()
    };
    let result = |response: &CanonicalResponse| ModelInvocationResult {
        responses: vec![response.clone()],
        coordinates: Vec::new(),
        fidelity: None,
        extensions: None,
        invocation: None,
    };
    let cut_short = ended("max_tokens");
    assert!(continuable_terminal_response(&cut_short));
    assert!(open_continuation_from_result(&result(&cut_short), "fixture").is_some());
    let failed = ended("schema_enforcement_failed");
    assert!(!continuable_terminal_response(&failed));
    assert!(open_continuation_from_result(&result(&failed), "fixture").is_none());
}

#[test]
fn public_ir_preserves_signed_tool_turn_across_stream_and_continuation() {
    let response = json!({
        "id":"response-fixture","object":"response","provider":"fixture","model":"fixture-model",
        "status":"completed","createdAt":1,
        "output":[
            {"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture",
             "content":[{"type":"reasoning_text","text":"private reasoning"}],
             "summary":[{"type":"summary_text","text":"Need a lookup."}],
             "providerState":[{"type":"anthropic.thinking","signature":"signed-fixture"}]},
            {"type":"function_call","id":"function-fixture","assistantMessageId":"turn-fixture",
             "callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{\"key\":\"λ\"}",
             "providerState":[{"type":"google.thought_signature","signature":"c2lnbmVk","encoding":"base64"}]},
            {"type":"message","id":"message-fixture","assistantMessageId":"turn-fixture","role":"assistant",
             "content":[{"type":"output_text","text":"Checking.","annotations":[]},{"type":"refusal","refusal":"A refused subrequest."}]}
        ],"usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}
    });
    let parsed = CanonicalResponse::from_value(response.clone()).unwrap();
    assert_eq!(output_text(&parsed), "Checking.");
    assert_eq!(reasoning_text(&parsed), "private reasoning");
    assert_eq!(reasoning_summary_text(&parsed), "Need a lookup.");
    assert_eq!(refusal_text(&parsed), "A refused subrequest.");
    assert_eq!(function_calls(&parsed)[0].arguments, "{\"key\":\"λ\"}");

    let event = json!({"type":"response.completed","responseId":"response-fixture","sequenceNumber":0,"response":response});
    let wrapped = json!({"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event});
    let invocation = accumulate_model_invocation_stream([wrapped.clone()]).unwrap();
    assert_eq!(
        accumulate_canonical_stream([wrapped]).unwrap(),
        invocation.responses
    );
    assert!(continuable_terminal_response(&parsed));
    assert!(continuable_terminal_result(&invocation));
    let open = open_continuation_from_result(&invocation, "fixture").unwrap();
    assert_eq!(open.keys.len(), 1);
    assert_eq!(open.replay_items.len(), 1);
    assert_eq!(open.replay_items[0].call_id, "call-fixture");
    assert_eq!(
        open_continuation_from_response(&parsed, "fixture")
            .unwrap()
            .keys,
        open.keys
    );
    assert!(open_continuation_from_output_item(&parsed.output[0]).is_none());
    assert_eq!(
        open_continuation_from_output_item(&parsed.output[1])
            .unwrap()
            .keys,
        open.keys
    );

    let mut input = response["output"].as_array().unwrap().clone();
    input.push(json!({"type":"function_call_output","callId":"call-fixture","output":"answer"}));
    let request =
        CanonicalResponseRequest::from_value(json!({"model":"fixture-model","input":input}))
            .unwrap();
    let references = continuation_lookup_references(&request);
    assert_eq!(references.len(), 1);
    assert_eq!(
        continuation_lookup("owner", "group", &references).keys,
        open.keys
    );
    assert!(continuation_history_references(&request).is_empty());
    let replay: Value = serde_json::from_str(&canonical_stringify(&request).unwrap()).unwrap();
    assert_eq!(
        replay["input"][0]["providerState"],
        response["output"][0]["providerState"]
    );
    assert_eq!(replay["input"][1]["arguments"], "{\"key\":\"λ\"}");
    assert_eq!(
        tool_arguments_key("{\"b\":2,\"a\":1}"),
        tool_arguments_key("{\"a\":1,\"b\":2}")
    );
}

#[test]
fn public_schema_validation_rejects_controls_before_dispatch_and_keeps_loss_findings() {
    let request = json!({"model":"fixture-model","input":"hello"});
    validate_canonical_value("CanonicalResponseRequestSchema", &request).unwrap();
    validate_canonical_value("CanonicalInputSchema", &request["input"]).unwrap();
    validate_canonical_value("JsonValueSchema", &request).unwrap();
    validate_canonical_value("JsonObjectSchema", &request).unwrap();
    assert!(validate_canonical_value("JsonObjectSchema", &json!(["wrong shape"])).is_err());
    assert!(validate_canonical_value("CanonicalResponseRequestSchema", &json!({"model":"fixture-model","input":"hello","previousResponseId":"prior","conversation":"conversation"})).is_err());
    let lossless = fidelity_report(
        vec![lossless_transform("$.input", "input mapping", None)],
        FidelityPolicy::Strict,
        vec![],
    );
    let refusal = fidelity_report(
        vec![unsupported("$.tools", "tool meaning", Some("unsupported"))],
        FidelityPolicy::Strict,
        vec![],
    );
    let merged = merge_fidelity_reports(&[lossless.clone(), refusal]);
    assert_eq!(merged.issues.len(), 2);
    assert!(assert_supported(&merged).is_err());
    let decision = fidelity_decision(&json!({"id":"fixture:profile"}), lossless, None).unwrap();
    assert_eq!(decision.fidelity, Fidelity::LosslessTransform);
    validate_canonical_value(
        "fidelityDecisionSchema",
        &serde_json::to_value(decision).unwrap(),
    )
    .unwrap();
}

#[test]
fn public_profile_admission_keeps_constraint_paths_and_request_phase_custody() {
    use std::collections::BTreeSet;
    use tokedex_core::errors::FidelityError;
    use tokedex_core::errors::FidelityPhase;
    use tokedex_core::errors::RouterError;
    use tokedex_core::errors::encoding_provider_request;
    use tokedex_core::errors::is_candidate_local_refusal;
    use tokedex_core::errors::mark_candidate_local_refusal;
    let profile = json!({
        "id":"fixture:profile", "capabilities":{"function_tools":"native"},
        "functionInputSchema":{"presence":"required","nullability":"non_null","topLevel":"object"},
        "reasoningEffort":{"named":["low"]},
        "constraints":[{"code":"provider.constraint.fixture","when":{"all":["thinking","forced-tool"]},"fidelity":"unsupported","diagnostic":{"path":"$.toolChoice","feature":"incompatible controls","reason":"reviewed constraint"}}],
        "degradations":[{"code":"provider.degradation.fixture","when":{"all":["reasoning.summary"]},"path":"$.reasoning.summary","semantic":"advisory","action":"omit","feature":"summary","source":"reviewed","reason":"unavailable"}]
    });
    validate_provider_profile(&profile).unwrap();
    let features = BTreeSet::from([
        "thinking".into(),
        "forced-tool".into(),
        "reasoning.summary".into(),
    ]);
    let report = evaluate_provider_constraints(&profile, &features).unwrap();
    assert_eq!(report.issues[0].path, "$.toolChoice");
    assert!(assert_supported(&report).is_err());
    assert!(
        evaluate_provider_degradations(&profile, &features, FidelityPolicy::Strict)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        evaluate_provider_degradations(&profile, &features, FidelityPolicy::BestEffort)
            .unwrap()
            .len(),
        1
    );
    let request = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-model","input":"hello","reasoning":{"effort":"high"}}),
    )
    .unwrap();
    assert_eq!(
        analyze_reasoning_effort(&request, &profile).fidelity,
        Fidelity::Unsupported
    );
    let tool = json!({"type":"function","name":"lookup","parameters":null});
    let schema_report = analyze_function_input_schemas(
        &profile,
        &[FunctionInputSchemaTarget {
            tool: &tool,
            path: "$.tools[0].parameters",
            related_paths: None,
        }],
    )
    .unwrap();
    assert_eq!(
        schema_report.issues[0].code.as_deref(),
        Some("provider.tool_schema.input_schema_non_null_required")
    );
    let marked =
        mark_candidate_local_refusal(FidelityError::new(report.issues, FidelityPhase::Response));
    let encoded = encoding_provider_request::<()>(|| Err(marked.into())).unwrap_err();
    assert!(is_candidate_local_refusal(&encoded));
    let RouterError::FidelityError(error) = encoded else {
        panic!("expected typed fidelity failure")
    };
    assert_eq!(error.phase, FidelityPhase::Request);
    let replayed: FidelityError =
        serde_json::from_value(serde_json::to_value(error).unwrap()).unwrap();
    assert!(!is_candidate_local_refusal(&RouterError::FidelityError(
        replayed
    )));
}

#[tokio::test]
async fn public_witness_store_prunes_consumed_keys_and_preserves_owner_and_expiry() {
    use std::sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    };
    let now = Arc::new(AtomicU64::new(10));
    let clock = now.clone();
    let store = InMemoryContinuationLeaseStore::new(Arc::new(move || clock.load(Ordering::SeqCst)));
    let target = json!({"originDeploymentId":"fixture-deployment","providerProfileId":"fixture:profile","provider":"fixture","continuationDomain":"fixture-domain","model":"fixture-model"});
    let first_digest = format!("sha256:{}", "a".repeat(64));
    let second_digest = format!("sha256:{}", "b".repeat(64));
    let first_handle = format!("native-witness:{first_digest}");
    let second_handle = format!("native-witness:{second_digest}");
    let mut lease: ProviderContinuationLease = serde_json::from_value(json!({
        "schemaVersion":1,"leaseId":"fixture-lease","ownerKey":"fixture-owner","publicModelGroup":"fixture-group",
        "target":target,"reason":"provider_continuation_handle","createdAt":10,"expiresAt":20,
        "keys":[{"type":"provider_handle","provider":"fixture","handle":first_handle},{"type":"provider_handle","provider":"fixture","handle":second_handle}],
        "nativeWitness":{"version":1,"dispatchTarget":target,"authorityDigest":first_digest,"accountDigest":second_digest,"blocks":[
            {"lookupHandle":first_handle,"segmentTarget":target,"blockDigest":first_digest,"echoPrefixDigest":first_digest},
            {"lookupHandle":second_handle,"segmentTarget":target,"blockDigest":second_digest,"echoPrefixDigest":second_digest}
        ]}
    })).unwrap();
    assert_continuation_native_witness_lease(&lease).unwrap();
    let original = clone_provider_continuation_lease(&lease).unwrap();
    let first_key = lease.keys.remove(0);
    assert!(assert_continuation_native_witness_lease(&lease).is_err());
    let pruned = prune_continuation_native_witness(lease).unwrap();
    assert_eq!(pruned.native_witness.unwrap().blocks.len(), 1);
    assert_eq!(original.native_witness.as_ref().unwrap().blocks.len(), 2);
    store.put(original.clone()).await.unwrap();
    let lookup = |owner: &str, keys: Vec<ContinuationLookupKey>| ContinuationLeaseLookup {
        owner_key: owner.into(),
        public_model_group: "fixture-group".into(),
        keys,
    };
    assert!(
        store
            .resolve(lookup("other-owner", original.keys.clone()))
            .await
            .unwrap()
            .is_empty()
    );
    store
        .consume(lookup("fixture-owner", vec![first_key]))
        .await
        .unwrap();
    let remaining = store
        .resolve(lookup("fixture-owner", original.keys.clone()))
        .await
        .unwrap();
    assert_eq!(remaining[0].keys.len(), 1);
    assert_eq!(
        remaining[0].native_witness.as_ref().unwrap().blocks.len(),
        1
    );
    now.store(20, Ordering::SeqCst);
    assert!(
        store
            .resolve(lookup("fixture-owner", original.keys))
            .await
            .unwrap()
            .is_empty()
    );
}

#[test]
fn public_error_roundtrip_preserves_classification_without_disclosing_provider_prose() {
    use tokedex_core::errors::ClientSafeErrorMessageOptions;
    use tokedex_core::errors::DocumentInputError;
    use tokedex_core::errors::DocumentInputReason;
    use tokedex_core::errors::RouterErrorData;
    use tokedex_core::errors::client_safe_error_message;
    use tokedex_core::errors::document_input_public_message;
    use tokedex_core::errors::extract_router_error_data;
    use tokedex_core::errors::is_credential_fault;
    use tokedex_core::errors::materialize_router_error;
    let data: RouterErrorData = serde_json::from_value(json!({"kind":"Provider","subkind":"Authentication","provider":"fixture","model":"fixture-model","statusCode":401,"message":"synthetic credential detail","raw":{"error":{"message":"synthetic credential detail"}}})).unwrap();
    let error = materialize_router_error(data.clone());
    assert!(is_credential_fault(&error));
    assert_eq!(extract_router_error_data(&error).unwrap(), data);
    let invalid: RouterErrorData = serde_json::from_value(json!({"kind":"Provider","subkind":"ServerError","provider":"fixture","model":"fixture-model","invalidResponse":true,"message":"invalid provider response"})).unwrap();
    let invalid_error = materialize_router_error(invalid.clone());
    assert!(!tokedex_core::errors::is_retryable(&invalid_error));
    assert_eq!(extract_router_error_data(&invalid_error).unwrap(), invalid);
    assert_eq!(
        serde_json::to_value(invalid).unwrap()["invalidResponse"],
        true
    );
    assert!(
        !client_safe_error_message(
            &error,
            ClientSafeErrorMessageOptions {
                upstream_message: true
            }
        )
        .contains("synthetic credential detail")
    );
    let document = DocumentInputError {
        attachment: None,
        subkind: Default::default(),
        reason: DocumentInputReason::Unreachable,
        message: "sensitive URL and upstream details".into(),
        path: Some("$.input[0]".into()),
        status_code: Some(404),
        request_limit: None,
    };
    assert_eq!(
        document_input_public_message(&document),
        "the document at $.input[0] could not be fetched from its URL (HTTP 404)"
    );
    assert!(
        !client_safe_error_message(&document, ClientSafeErrorMessageOptions::default())
            .contains("sensitive")
    );
}

#[test]
fn a_call_with_declared_defaults_filled_in_is_the_signed_call() {
    let tools = json!([
        {"type": "custom", "name": "lookup"},
        {"type": "function", "name": "lookup", "parameters": {
            "type": "object",
            "properties": {"key": {"type": "string"}, "all": {"type": "boolean", "default": false}},
            "required": ["key"],
        }},
    ]);
    let echoed = |arguments: &str, name: &str, tools: &Value| {
        echoes_tool_call(
            &json!({"name": name, "arguments": arguments}),
            "lookup",
            r#"{"key":"a"}"#,
            tools,
        )
    };
    assert!(echoed(r#"{"all":false,"key":"a"}"#, "lookup", &tools));
    assert!(echoed(r#"{ "key": "a" }"#, "lookup", &Value::Null));
    // Another value, another key's default, another name, and a default nobody declares.
    assert!(!echoed(r#"{"all":true,"key":"a"}"#, "lookup", &tools));
    assert!(!echoed(r#"{"key":false}"#, "lookup", &tools));
    assert!(!echoed(r#"{"key":"a"}"#, "other", &tools));
    assert!(!echoed(
        r#"{"all":false,"key":"a"}"#,
        "lookup",
        &Value::Null
    ));
}
