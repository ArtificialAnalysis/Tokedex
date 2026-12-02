use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_codecs::canonical::{
    NativePolicy, NativeStreamDecoder, analyze_native_request, chat_request, chat_response,
    decode_response, encode_request, native_client,
};
use tokedex_core::{
    errors::RouterError,
    ir::{CanonicalResponseRequest, CanonicalStreamAccumulator, CanonicalStreamEvent, Fidelity},
    provider::RequestContext,
    provider_http::ApiKey,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};

fn policy(provider: &str, dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: "invented".into(),
        catalogue_model: None,
        max_output_tokens: Some(128),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

#[test]
fn google_history_controls_precede_unsigned_replay() {
    for fidelity in ["strict", "best_effort"] {
        for case in [
            "empty-signature",
            "malformed",
            "non-object",
            "named-user",
            "named-assistant",
        ] {
            let mut message = json!({"type":"message","role":"user","content":"Continue."});
            let mut call = json!({"type":"function_call","id":"fc_fixture","assistantMessageId":"assistant","callId":"fixture-call","callIdSource":"router","name":"lookup","arguments":"{}"});
            let (path, feature) = match case {
                "empty-signature" => {
                    call["providerState"] = json!([{"type":"google.thought_signature","signature":"","encoding":"base64"}]);
                    (
                        "$.input[1].providerState",
                        "Google thought-signature replay",
                    )
                }
                "malformed" | "non-object" => {
                    call["arguments"] = json!(if case == "malformed" { "{" } else { "[]" });
                    (
                        "$.input[1].arguments",
                        if case == "malformed" {
                            "malformed/non-finite function arguments"
                        } else {
                            "non-object function arguments"
                        },
                    )
                }
                _ => {
                    message["role"] = json!(case.strip_prefix("named-").unwrap());
                    message["name"] = json!("fixture-name");
                    if case == "named-assistant" {
                        message["assistantMessageId"] = json!("assistant-named");
                    }
                    (
                        "$.input[0]",
                        if case == "named-user" {
                            "named user message"
                        } else {
                            "named assistant message"
                        },
                    )
                }
            };
            let request = json!({"model":"invented","fidelity":fidelity,"input":[message,call]});
            let error = encode_request(
                &request,
                &policy("fixture-provider", "google.generate-content"),
            )
            .unwrap_err();
            let RouterError::FidelityError(error) = error else {
                panic!("expected codec fidelity error")
            };
            assert_eq!(error.issues[0].path, path, "{case}/{fidelity}");
            assert_eq!(error.issues[0].feature, feature, "{case}/{fidelity}");
            if case == "empty-signature" {
                assert_eq!(
                    error.issues[0].code.as_deref(),
                    Some("provider.fidelity.google.thought_signature_replay")
                );
                assert_eq!(
                    error.issues[0].reason.as_deref(),
                    Some("the replay state is not a valid Google thoughtSignature carrier")
                );
            }
        }
    }
}

#[derive(Default)]
struct GoogleReasoningReplay(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for GoogleReasoningReplay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            json!({"candidates":[{
                "content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"
            }]})
            .to_string(),
        ))
    }
}

#[tokio::test]
async fn google_reasoning_signature_shared_vectors() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../conformance/vectors/canonical/google-reasoning-signature.json"
    ))
    .unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    let mut dispatched_invalid = Vec::new();
    for case in cases {
        let replay = Arc::new(GoogleReasoningReplay::default());
        let mut client = native_client(
            "google",
            "google",
            "google.generate-content",
            "https://fixture.invalid",
            None,
            None,
        )
        .unwrap();
        client.transport = replay.clone();
        let result = client
            .respond(
                CanonicalResponseRequest::from_value(case["request"].clone()).unwrap(),
                RequestContext::default(),
            )
            .await;
        let bodies = replay.0.lock().unwrap();
        if let Some(expected) = case["expected"].get("error") {
            if let Err(RouterError::FidelityError(error)) = result {
                assert_eq!(expected["name"], "FidelityError");
                assert_eq!(
                    serde_json::to_value(error.issues).unwrap(),
                    expected["issues"],
                    "{}",
                    case["name"]
                );
                assert!(bodies.is_empty(), "{}", case["name"]);
            } else {
                dispatched_invalid.push(format!(
                    "{}: result={result:?}, dispatched={bodies:?}",
                    case["name"]
                ));
            }
        } else {
            result.unwrap();
            assert_eq!(
                *bodies,
                vec![case["expected"]["body"].clone()],
                "{}",
                case["name"]
            );
        }
    }
    assert!(dispatched_invalid.is_empty(), "{dispatched_invalid:#?}");
}

#[derive(Default)]
struct OperatorReplay(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for OperatorReplay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"fixture","choices":[{
                "index":0,"message":{"role":"assistant","content":"done"},"finish_reason":"stop"
            }]})
            .to_string(),
        ))
    }
}

#[tokio::test]
async fn operator_chat_plain_replay_requires_reviewed_execution() {
    for reviewed in [false, true] {
        for mismatch in [false, true] {
            let mut policy = policy("fixture-operator", "openai.chat-completions");
            policy.reviewed_chat = reviewed;
            let request = json!({"model":"fixture","include":["reasoning.encrypted_content"],"input":[{
                "type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant",
                "content":[{"type":"reasoning_text","text":if mismatch {"different"} else {"thought"}}],
                "summary":[],"encryptedContent":"tokedex.plain-reasoning.v1:dGhvdWdodA=="
            }]});
            let replay = Arc::new(OperatorReplay::default());
            let mut client = native_client(
                "fixture-operator",
                "fixture-operator",
                "openai.chat-completions",
                "https://fixture.invalid",
                None,
                None,
            )
            .unwrap();
            // The public client accepts the same encoder binding as compiled
            // engine composition; this does not invent an installed authority.
            client.encode = Arc::new(move |request| encode_request(request, &policy));
            client.transport = replay.clone();
            let result = client
                .respond(
                    CanonicalResponseRequest::from_value(request).unwrap(),
                    RequestContext::default(),
                )
                .await;
            if reviewed && !mismatch {
                result.unwrap();
                let bodies = replay.0.lock().unwrap();
                assert_eq!(bodies.len(), 1);
                assert_eq!(bodies[0]["messages"][0]["reasoning_content"], "thought");
                assert!(!bodies[0].to_string().contains("tokedex.plain-reasoning"));
            } else {
                let RouterError::FidelityError(error) = result.unwrap_err() else {
                    panic!("expected fidelity refusal");
                };
                assert_eq!(
                    error.issues[0].path,
                    if reviewed {
                        "$.input[0].encryptedContent"
                    } else {
                        "$.input[0]"
                    }
                );
                assert!(replay.0.lock().unwrap().is_empty());
            }
        }
    }
}

#[test]
fn chat_image_detail_survives_canonical_and_flat_projection() {
    for detail in ["low", "high", "auto", "original"] {
        let canonical = json!({"model":"invented","input":[{"type":"message","role":"user","content":[{"type":"input_image","source":{"type":"url","url":"https://fixture.invalid/image.png"},"detail":detail}]}]});
        let wire =
            encode_request(&canonical, &policy("openai", "openai.chat-completions")).unwrap();
        assert_eq!(
            wire["messages"][0]["content"][0]["image_url"]["detail"],
            detail
        );
        let flat = serde_json::from_value(json!({"model":"invented","messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://fixture.invalid/image.png"},"detail":detail}]}]})).unwrap();
        let wire = encode_request(
            &chat_request(&flat).unwrap(),
            &policy("openai", "openai.chat-completions"),
        )
        .unwrap();
        assert_eq!(
            wire["messages"][0]["content"][0]["image_url"]["detail"],
            detail
        );
    }
    let wire = encode_request(&json!({"input":[{"type":"message","role":"user","content":[{"type":"input_image","source":{"type":"url","url":"https://fixture.invalid/image.png"},"detail":null}]}]}), &policy("openai", "openai.chat-completions")).unwrap();
    assert!(
        wire["messages"][0]["content"][0]["image_url"]
            .get("detail")
            .is_none()
    );
}

#[test]
fn flat_cache_markers_preserve_each_typed_location_and_native_control() {
    let marker = json!({"type":"prompt_cache_breakpoint","ttl":"1h","extensions":{"anthropic.messages":{"scope":"fixture"}}});
    let request: tokedex_core::types::ChatRequest = serde_json::from_value(json!({
        "model":"invented","messages":[
            {"role":"system","content":"rules","promptCacheBreakpoint":marker},
            {"role":"user","content":[
                {"type":"text","text":"hello","promptCacheBreakpoint":marker},
                {"type":"image","source":{"type":"base64","mediaType":"image/png","data":"AQID"},"promptCacheBreakpoint":marker},
                {"type":"file","source":{"type":"base64","mediaType":"application/pdf","data":"AQID"},"promptCacheBreakpoint":marker}
            ]},
            {"role":"assistant","content":"","toolCalls":[{"id":"call-fixture","name":"lookup","arguments":{}}]},
            {"role":"tool","toolCallId":"call-fixture","content":"result","promptCacheBreakpoint":marker}
        ],
        "tools":[{"name":"lookup","description":"fixture","parameters":{"type":"object","properties":{}},"strictCompatible":true,"promptCacheBreakpoint":marker}]
    })).unwrap();
    let typed = serde_json::to_value(&request).unwrap();
    for path in [
        "/messages/0/promptCacheBreakpoint",
        "/messages/1/content/0/promptCacheBreakpoint",
        "/messages/1/content/1/promptCacheBreakpoint",
        "/messages/1/content/2/promptCacheBreakpoint",
        "/messages/3/promptCacheBreakpoint",
        "/tools/0/promptCacheBreakpoint",
    ] {
        assert_eq!(typed.pointer(path), Some(&marker), "{path}");
    }
    let canonical = chat_request(&request).unwrap();
    let wire = encode_request(&canonical, &policy("anthropic", "anthropic.messages")).unwrap();
    let control = json!({"type":"ephemeral","ttl":"1h","scope":"fixture"});
    for path in [
        "/system/0/cache_control",
        "/messages/0/content/0/cache_control",
        "/messages/0/content/1/cache_control",
        "/messages/0/content/2/cache_control",
        "/messages/2/content/0/cache_control",
        "/tools/0/cache_control",
    ] {
        assert_eq!(wire.pointer(path), Some(&control), "{path}");
    }
}

#[test]
fn flat_response_format_preserves_omitted_null_false_and_true_strictness() {
    for strict in [
        None,
        Some(json!(null)),
        Some(json!(false)),
        Some(json!(true)),
    ] {
        let mut format =
            json!({"jsonSchema":{"type":"object","properties":{}},"description":"fixture schema"});
        if let Some(value) = &strict {
            format["strict"] = value.clone();
        }
        let request = serde_json::from_value(json!({"model":"invented","messages":[{"role":"user","content":"ready"}],"responseFormat":format})).unwrap();
        let canonical = chat_request(&request).unwrap();
        assert_eq!(canonical["text"]["format"].get("strict"), strict.as_ref());
        let wire =
            encode_request(&canonical, &policy("openai", "openai.chat-completions")).unwrap();
        assert_eq!(
            wire["response_format"]["json_schema"].get("strict"),
            strict.as_ref()
        );
        assert_eq!(
            wire["response_format"]["json_schema"]["description"],
            "fixture schema"
        );
    }
}

#[test]
fn public_chat_projection_preserves_large_reported_usage_counts() {
    let response = json!({"id":"response-fixture","object":"response","provider":"fixture","model":"invented","createdAt":1,"status":"completed","output":[],"termination":{"reason":"stop"},"usage":{"inputTokens":5_000_000_000_u64,"outputTokens":7,"totalTokens":5_000_000_007_u64,"inputTokensDetails":{"cachedTokens":4_500_000_000_u64}}});
    let projected = chat_response(&response)
        .expect("valid usage remains representable on the public Chat projection");
    let value = serde_json::to_value(projected).unwrap();
    assert_eq!(value["usage"]["inputTokens"], 5_000_000_000_u64);
    assert_eq!(value["usage"]["cachedInputTokens"], 4_500_000_000_u64);
}

#[test]
fn partial_or_filtered_chat_answers_do_not_claim_appendable_assistants() {
    for (native_reason, appendable) in
        [("length", false), ("content_filter", false), ("stop", true)]
    {
        let raw = json!({"id":"native","model":"invented","created":1,"choices":[{"index":0,"message":{"role":"assistant","content":"partial answer"},"finish_reason":native_reason}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}});
        let response = decode_response(
            &raw,
            &policy("openai", "openai.chat-completions"),
            "invented",
        )
        .unwrap();
        let flat = chat_response(&response).unwrap();
        assert_eq!(flat.text, "partial answer");
        assert_eq!(flat.assistant.is_some(), appendable, "{native_reason}");
    }
}

#[test]
fn chat_refusal_and_text_roundtrip_through_returned_assistant() {
    let raw = json!({"id":"native","model":"invented","created":1,"choices":[{"index":0,"message":{"role":"assistant","content":"explanation","refusal":"cannot comply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}});
    let response = decode_response(
        &raw,
        &policy("openai", "openai.chat-completions"),
        "invented",
    )
    .unwrap();
    let flat = chat_response(&response).unwrap();
    let request = serde_json::from_value(json!({"model":"invented","messages":[flat.assistant.unwrap(),{"role":"user","content":"another question"}]})).unwrap();
    let wire = encode_request(
        &chat_request(&request).unwrap(),
        &policy("openai", "openai.chat-completions"),
    )
    .expect("returned refusal is valid history");
    assert_eq!(wire["messages"][0]["refusal"], "cannot comply");
    assert_eq!(wire["messages"][0]["content"], json!("explanation"));
    assert_eq!(wire["messages"][1]["content"], json!("another question"));
}

#[tokio::test]
async fn custom_grammar_requires_a_native_enforced_carrier() {
    let value = json!({"model":"invented","input":"hello","tools":[{"type":"custom","name":"lookup","format":{"type":"grammar","syntax":"regex","definition":"[a-z]+"}}]});
    let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
    let report = analyze_native_request("xai", "openai.responses", &request).unwrap();
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue.path == "$.tools[0].format"
                && issue.fidelity == Fidelity::Unsupported),
        "{report:?}"
    );
    for fidelity in ["strict", "best_effort"] {
        let mut request = value.clone();
        request["fidelity"] = json!(fidelity);
        assert!(matches!(
            encode_request(&request, &policy("xai", "openai.responses")),
            Err(RouterError::FidelityError(_))
        ));
        let resolutions = Arc::new(AtomicUsize::new(0));
        let count = resolutions.clone();
        let client = native_client(
            "xai",
            "xai",
            "openai.responses",
            "https://fixture.invalid",
            Some(ApiKey::resolver(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async { "fixture-key".into() }
            })),
            None,
        )
        .unwrap();
        assert!(matches!(
            client
                .request(
                    &CanonicalResponseRequest::from_value(request).unwrap(),
                    false,
                    &RequestContext::default()
                )
                .await,
            Err(RouterError::FidelityError(_))
        ));
        assert_eq!(resolutions.load(Ordering::SeqCst), 0);
    }
    let wire = encode_request(&value, &policy("openai", "openai.responses")).unwrap();
    assert_eq!(wire["tools"][0]["format"], value["tools"][0]["format"]);
    let mut unconstrained = value;
    unconstrained["tools"][0]
        .as_object_mut()
        .unwrap()
        .remove("format");
    assert!(encode_request(&unconstrained, &policy("xai", "openai.responses")).is_ok());
}

#[test]
fn responses_hosted_progress_and_unknown_events_remain_valid_canonical_streams() {
    let mut decoder =
        NativeStreamDecoder::new(policy("openai", "openai.responses"), "invented".into());
    let progress = json!({"type":"response.web_search_call.in_progress","sequence_number":2,"item_id":"search-fixture","output_index":0,"provider_payload":{"Mixed_Key":"keep"}});
    let unknown = json!({"type":"response.future_event","sequence_number":3,"item_id":"future-fixture","delta_payload":{"Mixed_Key":"keep"}});
    let searching = json!({"id":"search-fixture","type":"web_search_call","status":"in_progress","action":{"type":"search","query":"fixture"}});
    let mut completed = searching.clone();
    completed["status"] = json!("completed");
    let mut events = Vec::new();
    for packet in [
        json!({"type":"response.created","sequence_number":0,"response":{"id":"native","created_at":1,"model":"invented","status":"in_progress","output":[]}}),
        json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":searching}),
        progress.clone(),
        unknown.clone(),
        json!({"type":"response.output_item.done","sequence_number":4,"output_index":0,"item":completed}),
        json!({"type":"response.completed","sequence_number":5,"response":{"id":"native","created_at":1,"model":"invented","status":"completed","output":[completed],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}),
    ] {
        events.extend(decoder.push(&packet).unwrap());
    }
    let mut accumulator = CanonicalStreamAccumulator::default();
    for event in &events {
        accumulator
            .apply(
                &CanonicalStreamEvent::from_value(event.clone())
                    .unwrap_or_else(|error| panic!("{}: {error:?}", event["type"])),
            )
            .unwrap();
    }
    let hosted = events
        .iter()
        .find(|event| event["type"] == "response.hosted_tool.progress")
        .unwrap();
    assert_eq!(hosted["family"], "web_search_call");
    assert_eq!(hosted["nativeEventType"], progress["type"]);
    assert_eq!(hosted["status"], "in_progress");
    assert_eq!(hosted["payload"], progress);
    let opaque = events
        .iter()
        .find(|event| event["type"] == "opaque")
        .unwrap();
    assert_eq!(opaque["dialect"], "openai.responses");
    assert_eq!(opaque["nativeType"], unknown["type"]);
    assert_eq!(opaque["data"], unknown);
    assert!(
        events
            .windows(2)
            .all(|pair| pair[1]["sequenceNumber"].as_u64().unwrap()
                == pair[0]["sequenceNumber"].as_u64().unwrap() + 1)
    );
}

#[test]
fn file_scheme_match_is_anchored_and_ascii_case_insensitive() {
    use tokedex_catalogue::Catalogue;
    use tokedex_codecs::file_reference::provider_file_url_owner;

    let facts = Catalogue::bundled().unwrap().facts();
    let schemes = facts["providerFileUrlSchemes"].as_object().unwrap();
    assert!(!schemes.is_empty());
    for (scheme, owner) in schemes {
        assert_eq!(
            provider_file_url_owner(&format!("{}://fixture", scheme.to_ascii_uppercase())),
            owner.as_str()
        );
        for url in [
            format!("{scheme}x://fixture"),
            format!("{scheme}:/fixture"),
            format!("https://host/{scheme}://fixture"),
            format!(" {scheme}://fixture"),
        ] {
            assert_eq!(provider_file_url_owner(&url), None, "{url}");
        }
    }
}

#[test]
fn file_origin_match_covers_every_path_and_no_lookalike() {
    use tokedex_catalogue::Catalogue;
    use tokedex_codecs::file_reference::{
        FileReference, carries_file_reference, provider_file_url_owner,
    };

    let facts = Catalogue::bundled().unwrap().facts();
    let origins = facts["providerFileUrlOrigins"].as_object().unwrap();
    assert!(!origins.is_empty());
    for (origin, owner) in origins {
        let owner = owner.as_str().unwrap();
        let host = origin.trim_start_matches("https://");
        for url in [
            format!("{origin}/v1beta/files/fixture"),
            format!("{origin}/v1/files/fixture"),
            format!("https://{}/anything", host.to_ascii_uppercase()),
            format!("https://user@{host}/v1beta/files/fixture"),
            format!("https://{host}:443/v1beta/files/fixture"),
        ] {
            assert_eq!(provider_file_url_owner(&url), Some(owner), "{url}");
        }
        for url in [
            format!("http://{host}/v1beta/files/fixture"),
            format!("https://{host}.lookalike.test/v1beta/files/fixture"),
            format!("https://{host}:8443/v1beta/files/fixture"),
            format!("https://{host}@lookalike.test/fixture"),
            format!("https://lookalike.test/{host}/fixture"),
        ] {
            assert_eq!(provider_file_url_owner(&url), None, "{url}");
        }
        let reference = FileReference {
            path: "$.input[0].content[0].source".into(),
            part: "input_video".into(),
            kind: "video".into(),
            carrier: "url",
            provider: Some(owner.into()),
        };
        assert!(carries_file_reference(
            owner,
            "google.generate-content",
            &reference
        ));
        assert!(!carries_file_reference(
            owner,
            "openai.responses",
            &reference
        ));
        assert!(!carries_file_reference(
            "fixture-host",
            "google.generate-content",
            &reference
        ));
    }
}
