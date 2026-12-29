//! Contract-focused tests for authority, errors, and continuation storage.
use crate::catalogue::validate_catalogue_with_bundled;
use crate::config::EngineOptions;
use crate::continuation::{
    ContinuationStoreError, InMemoryResponseContinuationStore,
    MAX_RESPONSE_CONTINUATION_RECORD_BYTES, ResponseContinuationStore, StoreLimits, StoredResponse,
    stored_bytes,
};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind, failure_class};
use crate::routing::custom_origin;
use serde_json::{Value, json};
use std::sync::Arc;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};

/// The bundled catalogue with other reserved credentials, its provider facts resealed.
fn bundled_with_reserved_credentials(reserved: Option<Value>) -> Catalogue {
    let bundled = Catalogue::bundled().unwrap();
    let runtime = bundled.runtime().clone();
    let mut facts = bundled.facts().clone();
    if let Some(reserved) = reserved {
        facts["reservedCredentials"] = reserved;
    } else {
        facts.as_object_mut().unwrap().remove("reservedCredentials");
    }
    facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-catalogue-runtime.v1",
        &runtime
    ));
    facts["revisionInputs"]["reservedCredentialsDigest"] =
        json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts/reserved-credentials.v1",
            &facts["reservedCredentials"]
        ));
    facts["revision"] = json!(tokedex_catalogue::content_digest(
        "sdk-provider-facts.v1/revision",
        &facts["revisionInputs"]
    ));
    facts.as_object_mut().unwrap().remove("contentDigest");
    facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "sdk-provider-facts.v1/content",
        &facts
    ));
    Catalogue::parse(runtime, facts).expect("facts have valid seals and a matching runtime link")
}

#[test]
fn bundled_reserved_credentials_must_be_a_nonempty_array() {
    let bundled = Catalogue::bundled().unwrap();
    assert!(validate_catalogue_with_bundled(None, bundled).is_ok());
    let mut admitted = Vec::new();
    for (label, value) in [
        ("missing", None),
        ("null", Some(Value::Null)),
        ("empty", Some(json!([]))),
        ("object", Some(json!({}))),
        ("string", Some(json!("fixture"))),
        ("boolean", Some(json!(false))),
        ("number", Some(json!(1))),
    ] {
        let fixture = bundled_with_reserved_credentials(value);
        for supplied in [false, true] {
            let authority = supplied.then(|| bundled.compiled().clone());
            let result = validate_catalogue_with_bundled(authority, &fixture);
            if !matches!(result, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::Configuration
                && e.message == "bundled provider facts lack reserved credentials")
            {
                admitted.push(format!("{label}, supplied={supplied}"));
            }
        }
    }
    assert!(
        admitted.is_empty(),
        "invalid bundled reservations admitted: {admitted:?}"
    );
}

#[test]
fn bundled_catalogue_passes_the_validation_that_serving_it_skips() {
    let bundled = Catalogue::bundled().unwrap();
    let validated = validate_catalogue_with_bundled(None, bundled)
        .expect("the bundled catalogue is valid installed authority");
    let served = crate::catalogue_cache::admit(None).unwrap();
    assert!(
        served.runtime() == validated.runtime()
            && served.facts() == validated.facts()
            && served.model_groups() == validated.model_groups(),
        "an engine must serve exactly the catalogue that validation admits"
    );
}

#[test]
fn a_resealed_bundled_catalogue_is_refused_only_by_the_validation_that_serving_it_skips() {
    // Its seals and links hold, so `Catalogue::bundled` would load it and an engine
    // would serve it. Only `bundled_catalogue_passes_the_validation_that_serving_it_skips`
    // refuses a catalogue like it.
    let resealed = bundled_with_reserved_credentials(Some(json!([])));
    assert!(
        matches!(validate_catalogue_with_bundled(None, &resealed), Err(EngineError::Gateway(e))
            if e.kind == GatewayErrorKind::Configuration
                && e.message == "bundled provider facts lack reserved credentials")
    );
}

#[test]
fn supplied_authority_that_differs_from_the_bundled_catalogue_is_still_validated() {
    let bundled = Catalogue::bundled().unwrap();
    crate::catalogue_cache::admit(Some(bundled.compiled().clone()))
        .expect("the bundled authority passes validation when it is supplied");
    let mut changed = bundled.compiled().clone();
    changed["deployments"][0]["limits"]["maxOutputTokens"] = json!(1);
    changed["revision"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/revision",
        &changed["revisionInputs"]
    ));
    changed.as_object_mut().unwrap().remove("contentDigest");
    changed["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &changed
    ));
    let refused = crate::catalogue_cache::admit(Some(changed));
    assert!(
        matches!(&refused, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::Configuration
            && e.message == "compiled deployment changes installed native capability facts"),
        "a sealed authority that changes an installed fact was admitted: {:?}",
        refused.err()
    );
}

fn provider_failure(
    subkind: ProviderErrorSubkind,
    status_code: Option<u16>,
    credential_fault: bool,
    invalid_response: bool,
) -> RouterError {
    RouterError::Provider {
        subkind,
        provider: "fixture".into(),
        model: "fixture".into(),
        status_code,
        invalid_response,
        credential_fault,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,
        admitted_fidelity: None,
        message: "refused".into(),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}

#[test]
fn a_refused_credential_or_account_can_fall_back() {
    use ProviderErrorSubkind::{Authentication, BadRequest, PermissionDenied};
    for error in [
        provider_failure(Authentication, Some(401), false, false),
        provider_failure(PermissionDenied, Some(403), false, false),
        provider_failure(BadRequest, Some(400), true, false),
        provider_failure(BadRequest, Some(402), false, false),
        provider_failure(BadRequest, Some(412), false, false),
    ] {
        assert_eq!(
            failure_class(&error, &Value::Null, false),
            Some("provider-unavailable")
        );
    }
    assert_eq!(
        failure_class(
            &provider_failure(BadRequest, Some(400), false, false),
            &Value::Null,
            false
        ),
        None
    );
    assert_eq!(
        failure_class(
            &provider_failure(Authentication, Some(401), false, true),
            &Value::Null,
            false
        ),
        None
    );
}

#[test]
fn overflow_fallback_requires_the_trusted_implementations_own_http_evidence() {
    use crate::error::model_group_failure;
    use tokedex_core::errors::{ProviderErrorSubkind::ContextWindowExceeded, UpstreamErrorBody};

    let classify = |implementation: &str, status, body: Value, truncated, invalid| {
        let mut error = provider_failure(ContextWindowExceeded, Some(status), false, invalid);
        if let RouterError::Provider {
            provider_type,
            upstream,
            ..
        } = &mut error
        {
            *provider_type = body["error"]["type"]
                .as_str()
                .or(body["error"]["status"].as_str())
                .map(str::to_owned);
            *upstream = Some(Box::new(UpstreamErrorBody {
                not_found: None,
                status,
                message: body["error"]["message"].as_str().map(str::to_owned),
                body: body.to_string(),
                truncated,
            }));
        }
        model_group_failure(&error, Some(implementation), &Value::Null, false)
    };
    let contexts = [
        (
            "openai.direct",
            json!({"error":{"code":"context_length_exceeded"}}),
        ),
        (
            "anthropic.direct",
            json!({"error":{"type":"invalid_request_error","message":"prompt is too long: 5 > 4"}}),
        ),
        (
            "google.direct",
            json!({"error":{"status":"INVALID_ARGUMENT","message":"The input token count (5) exceeds the maximum number of tokens allowed (4)."}}),
        ),
    ];
    for (implementation, body) in contexts {
        assert_eq!(
            classify(implementation, 400, body.clone(), false, false),
            Some("context-length-exceeded")
        );
        assert_eq!(
            classify("fixture.compatible", 400, body.clone(), false, false),
            None
        );
        assert_eq!(
            classify(implementation, 422, body.clone(), false, false),
            None
        );
        assert_eq!(
            classify(implementation, 400, body.clone(), false, true),
            None
        );
    }
    assert_eq!(
        classify(
            "openai.direct",
            400,
            json!({"error":{"code":"context_length_exceeded"}}),
            true,
            false
        ),
        None
    );
    assert_eq!(
        classify(
            "anthropic.direct",
            400,
            json!({"error":{"type":"invalid_request_error","message":"max_tokens must be a positive integer"}}),
            false,
            false
        ),
        None
    );
    assert_eq!(
        model_group_failure(
            &provider_failure(ContextWindowExceeded, Some(400), false, false),
            Some("anthropic.direct"),
            &Value::Null,
            false
        ),
        None
    );
}

#[test]
fn context_fit_counts_utf16_instructions_and_tool_schemas_and_keeps_ties() {
    use crate::routing::{Target, prefer_context_fits};
    let body = json!({"model":"fixture","input":"😀","instructions":"😀abc","maxOutputTokens":3,"tools":[{"type":"function","name":"f","parameters":{"type":"object","properties":{"z":{"type":"string"}}}}]});
    let request = tokedex_core::ir::CanonicalResponseRequest::from_value(body.clone()).unwrap();
    // The canonical text and schema keys occupy 65 UTF-16 units, or 17 estimated tokens.
    assert_eq!(
        tokedex_core::canonical_execution::estimate_canonical_input_tokens(&request),
        17
    );
    let initial =
        [("one", 19), ("two", 20), ("three", 10), ("four", 21)].map(|(id, window)| Target {
            deployment: json!({"deploymentId":id,"limits":{"contextWindowTokens":window}}),
            group: json!({"groupId":"fixture-group"}),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        });
    let order = |targets: &[Target]| {
        targets
            .iter()
            .map(|t| t.deployment["deploymentId"].clone())
            .collect::<Vec<_>>()
    };
    let mut targets = initial.to_vec();
    prefer_context_fits(&mut targets, &body, &request);
    assert_eq!(order(&targets), ["two", "four"]);
    for extra in [
        json!({"previousResponseId":"opaque"}),
        json!({"conversation":{"id":"opaque"}}),
        json!({"prompt":{}}),
        json!({"contextManagement":[]}),
        json!({"providerOptions":{}}),
        json!({"extensions":{}}),
        json!({"input":[{"type":"function_call_output"}]}),
        json!({"instructions":[{"type":"message","content":"text","providerState":[]}]}),
        json!({"input":[{"type":"message","content":[{"type":"input_text","extensions":{}}]}]}),
        json!({"tools":[{"type":"function","extensions":{}}]}),
        json!({"tools":[{"type":"custom"}]}),
    ] {
        let mut opaque = body.clone();
        opaque
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let mut targets = initial.to_vec();
        prefer_context_fits(&mut targets, &opaque, &request);
        assert_eq!(order(&targets), order(&initial));
    }
    let mut unknown = initial.to_vec();
    unknown[0].deployment["limits"] = json!({});
    prefer_context_fits(&mut unknown, &body, &request);
    assert_eq!(order(&unknown), order(&initial));
}

/// A request whose last turn answers a `lookup` call, after `content` and `more`.
fn tool_history(content: Value, more: &[Value]) -> Value {
    let mut input = vec![json!({"type":"message","role":"user","content":content})];
    input.extend_from_slice(more);
    input.push(json!({"type":"function_call","callId":"call_fit","callIdSource":"provider","name":"lookup","arguments":"{\"key\":\"fit\"}","assistantMessageId":"msg_fit"}));
    input.push(
        json!({"type":"function_call_output","callId":"call_fit","output":"Distinct tool output."}),
    );
    json!({"model":"fixture","maxOutputTokens":7,"input":input,
        "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"key":{"type":"string"}}}}]})
}

#[test]
fn context_fit_reads_text_tool_call_and_reasoning_history_never_media_or_state() {
    use crate::routing::{Target, prefer_context_fits};
    let question = json!("Distinct text input 0123456789. ".repeat(20));
    let image = json!({"type":"input_image","source":{"type":"url","url":"https://fixture.invalid/fit.png"}});
    let reasoning = json!({"type":"reasoning","assistantMessageId":"msg_fit",
        "content":[{"type":"reasoning_text","text":"Look it up."}],"summary":[{"type":"summary_text","text":"Lookup."}]});
    let estimate = |body: &Value| {
        tokedex_core::canonical_execution::estimate_canonical_input_tokens(
            &tokedex_core::ir::CanonicalResponseRequest::from_value(body.clone()).unwrap(),
        )
    };
    let required = estimate(&tool_history(question.clone(), &[])) + 7;
    // The second window fits any of these requests; the first fits none of them.
    let fitted = |body: Value| {
        let mut targets = [required - 1, required + 10_000]
            .into_iter()
            .enumerate()
            .map(|(index, window)| Target {
                deployment: json!({"deploymentId":format!("fixture-{index}"),"limits":{"contextWindowTokens":window}}),
                group: json!({"groupId":"fixture-group"}),
                custom: None,
                fallback_path: Vec::new(),
                ranked_effort: Default::default(),
            })
            .collect::<Vec<_>>();
        let request = tokedex_core::ir::CanonicalResponseRequest::from_value(body.clone()).unwrap();
        prefer_context_fits(&mut targets, &body, &request);
        targets
            .iter()
            .map(|target| target.deployment["deploymentId"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(fitted(tool_history(question.clone(), &[])), ["fixture-1"]);
    assert_eq!(
        fitted(tool_history(
            question.clone(),
            std::slice::from_ref(&reasoning)
        )),
        ["fixture-1"]
    );
    let mut encrypted = reasoning.clone();
    encrypted["encryptedContent"] = json!("opaque");
    let mut signed = reasoning.clone();
    signed["content"][0]["providerState"] =
        json!([{"type":"google.thought_signature","signature":"b3BhcXVl","encoding":"base64"}]);
    for opaque in [
        tool_history(
            json!([{"type":"input_text","text":question}, image.clone()]),
            &[],
        ),
        tool_history(question.clone(), &[encrypted]),
        tool_history(question.clone(), &[signed]),
        tool_history(
            question.clone(),
            &[
                json!({"type":"function_call_output","callId":"call_earlier","output":[image.clone()]}),
            ],
        ),
    ] {
        assert_eq!(fitted(opaque), ["fixture-0", "fixture-1"]);
    }
}

/// The generic authority installed as the catalogue, its two members' windows set.
fn generic_with_windows(windows: [u64; 2]) -> Catalogue {
    fn seal(domain: &str, value: &mut Value) {
        value["revision"] = json!(tokedex_catalogue::content_digest(
            &format!("{domain}/revision"),
            &value["revisionInputs"]
        ));
        value.as_object_mut().unwrap().remove("contentDigest");
        value["contentDigest"] = json!(tokedex_catalogue::content_digest(
            &format!("{domain}/content"),
            value
        ));
    }
    let bundled = Catalogue::bundled().unwrap();
    let mut runtime = bundled.runtime().clone();
    let mut compiled: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/generic-authority.v1.json"
    ))
    .unwrap();
    for (deployment, window) in compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip(windows)
    {
        deployment["limits"]["contextWindowTokens"] = json!(window);
    }
    for field in [
        "adapterRegistryDigest",
        "behaviorContractRegistry",
        "projectionContractRegistryDigest",
        "routingStrategyRegistryDigest",
        "modelGroupStrategyRegistryDigest",
    ] {
        compiled["revisionInputs"][field] = bundled.compiled()["revisionInputs"][field].clone();
    }
    seal("compiled-provider-configuration.v1", &mut compiled);
    runtime["compiled"] = compiled;
    let mut facts = bundled.facts().clone();
    facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-catalogue-runtime.v1",
        &runtime
    ));
    seal("sdk-provider-facts.v1", &mut facts);
    Catalogue::parse(runtime, facts).unwrap()
}

#[tokio::test]
async fn context_fit_counts_unleased_tool_call_history_as_text_but_not_an_image_beside_it() {
    use tokedex_core::provider::RequestContext;
    use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
    #[derive(Default)]
    struct Served(std::sync::Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl HttpTransport for Served {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            self.0.lock().unwrap().push(request.body["model"].clone());
            let answer = json!({"id":"fixture-native","object":"chat.completion","created":1700000000,"model":request.body["model"],
                "choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
            Ok(HttpResponse::bytes(200, answer.to_string()))
        }
    }
    let question = json!("Distinct text input 0123456789. ".repeat(20));
    let required = tokedex_core::canonical_execution::estimate_canonical_input_tokens(
        &tokedex_core::ir::CanonicalResponseRequest::from_value(tool_history(
            question.clone(),
            &[],
        ))
        .unwrap(),
    ) + 7;
    // Only the second member fits once the output reserve is counted; with an
    // image the size is unknown, so authored order stands.
    let catalogue = generic_with_windows([required - 1, required + 10_000]);
    let compiled = catalogue.compiled();
    let group = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["deploymentIds"]
                == json!([
                    compiled["deployments"][0]["deploymentId"],
                    compiled["deployments"][1]["deploymentId"]
                ])
        })
        .expect("a Group of both members, in order");
    let image = json!([{"type":"input_text","text":question},
        {"type":"input_image","source":{"type":"url","url":"https://fixture.invalid/fit.png"}}]);
    for (content, served) in [(question.clone(), 1), (image, 0)] {
        let transport = Arc::new(Served::default());
        let mut engine = CompiledEngine::new(EngineOptions {
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(catalogue.clone());
        let mut body = tool_history(content, &[]);
        body["model"] = group["publicModelId"].clone();
        // Served as a Chat request, as a coding agent sends it; no lease holds the call.
        engine
            .respond_with_fidelity(
                tokedex_core::ir::CanonicalResponseRequest::from_value(body).unwrap(),
                Default::default(),
                true,
            )
            .await
            .unwrap();
        assert_eq!(
            *transport.0.lock().unwrap(),
            [compiled["deployments"][served]["upstreamModelId"].clone()]
        );
    }
}
fn stored(owner: &str, bytes: usize) -> StoredResponse {
    StoredResponse {
        owner_key: owner.into(),
        model: "fixture".into(),
        deployment_id: "fixture".into(),
        history: Vec::new(),
        response: json!("x".repeat(bytes)),
        expires_at: u64::MAX,
        authority_digest: String::new(),
        account_digest: String::new(),
        continuation_policy: "canonical-history".into(),
        compiled_authority: None,
    }
}

fn limited(limits: StoreLimits) -> InMemoryResponseContinuationStore {
    InMemoryResponseContinuationStore {
        limits,
        ..Default::default()
    }
}
const UNLIMITED: StoreLimits = StoreLimits {
    records: usize::MAX,
    records_per_owner: usize::MAX,
    bytes: usize::MAX,
    bytes_per_owner: usize::MAX,
};

#[tokio::test]
async fn the_default_store_drops_the_oldest_turn_past_its_limits() {
    let by_count = limited(StoreLimits {
        records: 3,
        records_per_owner: 2,
        ..UNLIMITED
    });
    by_count.put("a1", stored("a", 1), 0).await.unwrap();
    by_count.put("a2", stored("a", 1), 0).await.unwrap();
    by_count.put("a3", stored("a", 1), 0).await.unwrap();
    assert!(by_count.get("a1", 0).await.is_none(), "per-owner count");
    assert!(by_count.get("a3", 0).await.is_some());
    by_count.put("b1", stored("b", 1), 0).await.unwrap();
    by_count.put("b2", stored("b", 1), 0).await.unwrap();
    assert!(
        by_count.get("a2", 0).await.is_some(),
        "another owner's turns survive"
    );
    assert!(
        by_count.get("b1", 0).await.is_none(),
        "the submitting owner frees its own space"
    );
    assert!(by_count.get("b2", 0).await.is_some());

    let by_bytes = limited(StoreLimits {
        bytes_per_owner: 2 * stored_bytes("a1", &stored("a", 60)),
        ..UNLIMITED
    });
    by_bytes.put("a1", stored("a", 60), 0).await.unwrap();
    by_bytes.put("a2", stored("a", 60), 0).await.unwrap();
    assert!(by_bytes.get("a1", 0).await.is_some(), "both fit");
    by_bytes.put("a3", stored("a", 60), 0).await.unwrap();
    assert!(by_bytes.get("a1", 0).await.is_none(), "per-owner bytes");
    assert!(by_bytes.get("a3", 0).await.is_some());
}

#[tokio::test]
async fn a_turn_that_can_never_fit_costs_no_older_turn_its_place() {
    for limits in [
        StoreLimits {
            bytes_per_owner: stored_bytes("small", &stored("a", 1)),
            ..UNLIMITED
        },
        StoreLimits {
            bytes: stored_bytes("small", &stored("a", 1)),
            ..UNLIMITED
        },
    ] {
        let store = limited(limits);
        store.put("small", stored("a", 1), 0).await.unwrap();
        assert!(matches!(
            store.put("huge", stored("a", 1_000), 0).await,
            Err(ContinuationStoreError::Capacity)
        ));
        assert!(store.get("huge", 0).await.is_none());
        assert!(store.get("small", 0).await.is_some());
    }
}

#[tokio::test]
async fn reservations_evict_only_the_submitters_earliest_expiring_record() {
    let store = limited(StoreLimits {
        records: 3,
        ..UNLIMITED
    });
    let mut early = stored("a", 1);
    early.expires_at = 20;
    early.continuation_policy = crate::tool_custody::POLICY.into();
    store.put("a-late", stored("a", 1), 0).await.unwrap();
    store.put("b", stored("b", 1), 0).await.unwrap();
    store.put("a-soon", early, 0).await.unwrap();
    assert!(!store.reserve_new("c", "token", "c", 20, 0).await);
    assert!(
        store.get("a-soon", 0).await.is_some(),
        "a refused reservation evicts nothing"
    );
    assert!(store.reserve_new("pending", "token", "a", 20, 0).await);
    assert!(
        store.get("a-soon", 0).await.is_none(),
        "earliest expiry wins, including committed custody"
    );
    assert!(store.get("a-late", 0).await.is_some());
    assert!(store.get("b", 0).await.is_some());
    assert!(
        store.put("c", stored("c", 1), 0).await.is_err(),
        "live reservations count"
    );
    store.release("pending", "token").await;
    store.put("c", stored("c", 1), 0).await.unwrap();
}

#[tokio::test]
async fn every_retained_string_counts_toward_the_limits() {
    let owner = "o".repeat(60);
    let store = limited(StoreLimits {
        bytes_per_owner: 2 * stored_bytes("second", &stored(&owner, 1)),
        ..UNLIMITED
    });
    store.put("first", stored(&owner, 1), 0).await.unwrap();
    store.put("second", stored(&owner, 1), 0).await.unwrap();
    store.put("third", stored(&owner, 1), 0).await.unwrap();
    assert!(
        store.get("first", 0).await.is_none(),
        "a long owner key is part of what each turn costs"
    );
    let mut response = stored("a", 1);
    response.model = "m".repeat(1_000);
    assert_eq!(
        stored_bytes("id", &response),
        stored_bytes("id", &stored("a", 1)) + 1_000 - "fixture".len()
    );
}

#[tokio::test]
async fn rewriting_expiring_and_evicting_keep_the_totals_exact() {
    let store = limited(StoreLimits {
        records_per_owner: 2,
        ..UNLIMITED
    });
    store.put("one", stored("a", 10), 0).await.unwrap();
    store.put("one", stored("a", 20), 0).await.unwrap();
    let mut expiring = stored("b", 10);
    expiring.expires_at = 5;
    store.put("two", expiring, 0).await.unwrap();
    store.put("three", stored("a", 10), 0).await.unwrap();
    store.put("four", stored("a", 10), 0).await.unwrap();
    assert!(store.get("one", 0).await.is_none());
    assert!(store.get("two", 5).await.is_none());
    let held = store.records.lock().unwrap();
    let expected: usize = held.records.values().map(|turn| turn.bytes).sum();
    assert_eq!(held.bytes, expected);
    assert_eq!(held.records.len(), 2);
    assert_eq!(held.by_expiry.len(), 2);
    assert_eq!(held.owners.len(), 1);
    assert_eq!(held.owners["a"].bytes, expected);
}

#[tokio::test]
async fn continuation_records_use_an_inclusive_utf8_byte_bound() {
    let store = InMemoryResponseContinuationStore::default();
    let mut record = stored("owner", 0);
    let overhead = serde_json::to_vec(&json!({"responseId":"record", "record":record}))
        .unwrap()
        .len();
    record.response = json!("x".repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES - overhead));
    assert_eq!(
        serde_json::to_vec(&json!({"responseId":"record", "record":record}))
            .unwrap()
            .len(),
        MAX_RESPONSE_CONTINUATION_RECORD_BYTES
    );
    store.put("record", record.clone(), 0).await.unwrap();
    assert!(store.get("record", 0).await.is_some());
    record.response = json!(record.response.as_str().unwrap().to_owned() + "é");
    assert!(matches!(
        store.put("record", record, 0).await,
        Err(ContinuationStoreError::TooLarge)
    ));
    assert!(
        store.get("record", 0).await.is_some(),
        "a refused replacement retains the original"
    );
}

#[test]
fn a_custom_origin_strips_only_a_v1_path() {
    for (base_url, origin) in [
        ("http://localhost:9", "http://localhost:9"),
        ("http://localhost:9/", "http://localhost:9"),
        ("http://localhost:9/v1", "http://localhost:9"),
        ("http://localhost:9/v1/", "http://localhost:9"),
        ("http://localhost:9/api/v1", "http://localhost:9/api"),
        ("http://localhost:9/v2", "http://localhost:9/v2"),
        ("http://v1", "http://v1"),
        ("http://v1/", "http://v1"),
        ("http://v1/v1", "http://v1"),
    ] {
        assert_eq!(custom_origin(base_url), origin, "{base_url}");
    }
}

#[test]
fn a_templated_origin_has_no_credential_even_without_slots() {
    let engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        ..Default::default()
    })
    .unwrap();
    let fixed = serde_json::json!({
        "providerApiOrigin": "https://fixed.example",
        "credentialResolverRef": {"reference": "FIXTURE_KEY"},
    });
    assert!(engine.credential_ready(&fixed));
    let mut templated = fixed.clone();
    templated["providerApiOrigin"] = serde_json::json!("https://{tenant}.templated.example");
    assert!(!engine.credential_ready(&templated));
    templated["slots"] = serde_json::json!({});
    assert!(!engine.credential_ready(&templated));
}

fn not_found(detail: Value) -> RouterError {
    use tokedex_core::errors::UpstreamErrorBody;
    let mut error = provider_failure(ProviderErrorSubkind::BadRequest, Some(404), false, false);
    if let RouterError::Provider { upstream, .. } = &mut error {
        *upstream = Some(Box::new(UpstreamErrorBody {
            not_found: None,
            status: 404,
            message: None,
            body: json!({"error":detail}).to_string(),
            truncated: false,
        }));
    }
    error
}

#[test]
fn custom_server_404_needs_a_structured_model_signal() {
    let request = json!({"model":"fixture","input":"hi"});
    for detail in [
        json!({}),
        json!({"message":"model not found"}),
        json!({"code":"ENDPOINT_NOT_FOUND"}),
    ] {
        let error = not_found(detail);
        assert_eq!(failure_class(&error, &request, true), None);
        assert_eq!(
            failure_class(&error, &request, false),
            Some("provider-unavailable")
        );
    }
    assert_eq!(
        failure_class(
            &not_found(json!({"code":"model_not_found"})),
            &request,
            true
        ),
        Some("provider-unavailable")
    );
}

#[test]
fn model_404_ignores_free_text() {
    for message in [
        r#"Model ID "other-2" not found"#,
        "Model not found: double-check the model name",
        "Model not found: other-2",
    ] {
        let error = not_found(json!({"message":message}));
        assert_eq!(
            failure_class(&error, &json!({"model":"fixture","input":"hi"}), false),
            Some("provider-unavailable"),
            "{message}"
        );
    }
}

#[test]
fn model_404_ignores_caller_fields_in_schemas_and_metadata() {
    let fields = json!({"prompt":"text","batch":"text","file_id":"text","conversation":"text"});
    let schema = json!({"type":"object","properties":fields.as_object().unwrap().keys()
        .map(|name| (name.clone(),json!({"type":"string"}))).collect::<serde_json::Map<_,_>>()});
    for request in [
        json!({"tools":[{"type":"function","name":"run","parameters":schema}]}),
        json!({"metadata":fields}),
        json!({"text":{"format":{"type":"json_schema","name":"result","schema":schema}}}),
    ] {
        assert_eq!(
            failure_class(&not_found(json!({})), &request, false),
            Some("provider-unavailable"),
            "{request}"
        );
    }
}

#[test]
fn model_404_with_a_provider_resource_ends_the_call() {
    let errors = [
        not_found(json!({"code":"model_not_found","message":"Model not found: fixture"})),
        not_found(json!({})),
        not_found(json!({"type":"not_found_error","message":"File `file_fixture` not found."})),
        not_found(
            json!({"status":"NOT_FOUND","message":"Not found: cached content metadata for 1."}),
        ),
    ];
    let mut seen = Vec::new();
    for mut request in [
        json!({"model":"ft:fixture:owner:id"}),
        json!({"previousResponseId":"resp_fixture"}),
        json!({"input":[{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"file_id","fileId":"file_fixture"}}]}]}),
        json!({"input":[{"type":"item_reference","id":"item_fixture"}]}),
        json!({"conversation":"conv_fixture"}),
        json!({"prompt":{"id":"pmpt_fixture"}}),
        json!({"tools":[{"type":"file_search","vectorStoreIds":["vs_fixture"]}]}),
        json!({"tools":[{"type":"code_interpreter","container":"cntr_fixture"}]}),
        json!({"batchId":"batch_fixture"}),
        json!({"providerOptions":{"anthropic":{"container":{"id":"cntr_fixture"}}}}),
        json!({"tools":[{"type":"image_generation","extensions":{"openai.responses":{"input_image_mask":{"file_id":"file_fixture"}}}}]}),
        json!({"tools":[{"type":"function_shell","config":{"environment":{"type":"container_auto","file_ids":["file_fixture"]}}}]}),
        json!({"extensions":{"anthropic.messages":{"container":"cntr_fixture"}}}),
        json!({"providerOptions":{"other":{"anthropic":{"container":"cntr_fixture"}}}}),
        json!({"providerOptions":{"google":{"cachedContent":"cachedContents/fixture"}}}),
        json!({"providerOptions":{"other":{"google":{"cachedContent":"cachedContents/fixture"}}}}),
        json!({"extensions":{"google.gemini":{"cachedContent":"cachedContents/fixture"}}}),
        json!({"providerOptions":{"anthropic":{"container":{"skills":[{"type":"custom","skill_id":"skill_fixture"}]}}}}),
        json!({"instructions":[{"type":"additional_tools","tools":[{"type":"namespace","config":{"tools":[{"type":"file_search","vector_store_ids":["vs_fixture"]}]}}]}]}),
        json!({"input":[{"type":"code_interpreter_call","containerId":"cntr_fixture"}]}),
        json!({"tools":[{"type":"code_interpreter","container":{"type":"auto","fileIds":["file_fixture"]}}]}),
    ] {
        for stream in [false, true] {
            request["stream"] = json!(stream);
            if errors
                .iter()
                .any(|error| failure_class(error, &request, false).is_some())
            {
                seen.push(request.clone());
            }
        }
    }
    assert!(seen.is_empty(), "{seen:?}");
}
