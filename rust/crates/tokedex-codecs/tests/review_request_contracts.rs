use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_codecs::canonical::{
    NativePolicy, NativeStreamDecoder, analyze_native_request, chat_request, chat_response,
    decode_response, encode_request, native_client, project_admitted_response,
    project_native_response,
};
use tokedex_core::{
    errors::RouterError,
    ir::{
        CanonicalResponseRequest, CanonicalStreamAccumulator, CanonicalStreamEvent, Fidelity,
        FidelityDecision, FidelityPolicy,
    },
    provider::RequestContext,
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
        for case in ["empty-signature", "malformed", "non-object"] {
            let message = json!({"type":"message","role":"user","content":"Continue."});
            let mut call = json!({"type":"function_call","id":"fc_fixture","assistantMessageId":"assistant","callId":"fixture-call","callIdSource":"router","name":"lookup","arguments":"{}"});
            let (path, feature) = match case {
                "empty-signature" => {
                    call["providerState"] = json!([{"type":"google.thought_signature","signature":"","encoding":"base64"}]);
                    (
                        "$.input[1].providerState",
                        "Google thought-signature replay",
                    )
                }
                _ => {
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

#[test]
fn gemini_is_told_to_make_one_call_at_a_time() {
    let policy = policy("google", "google.generate-content");
    let mut request = json!({
        "model":"invented","input":"Go.","instructions":"Be brief.","fidelity":"best_effort",
        "tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}]
    });
    let said = |request: &Value| {
        encode_request(request, &policy).unwrap()["systemInstruction"]["parts"].clone()
    };
    assert_eq!(said(&request), json!([{"text": "Be brief."}]));
    request["parallelToolCalls"] = json!(false);
    let once = json!({"text": "Call at most one function before receiving its result."});
    assert_eq!(said(&request), json!([{"text": "Be brief."}, once]));
    request.as_object_mut().unwrap().remove("instructions");
    assert_eq!(said(&request), json!([once]));
}

#[test]
fn google_custom_tools_require_v2_best_effort_and_free_form_input() {
    let mut policy = policy("vertex", "google.generate-content");
    let request = json!({
        "model":"invented","input":"Edit.","fidelity":"best_effort",
        "tools":[{"type":"custom","name":"patch"}]
    });
    for contract in [None, Some("google.generate-content.request.v1")] {
        policy.request_contract_id = contract.map(str::to_owned);
        assert!(matches!(
            encode_request(&request, &policy),
            Err(RouterError::FidelityError(_))
        ));
    }
    policy.request_contract_id = Some("google.generate-content.request.v2".into());
    let body = encode_request(&request, &policy).unwrap();
    assert_eq!(
        body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"],
        json!({"type":"object","properties":{"input":{"type":"string"}},"required":["input"]})
    );
    let mut strict = request.clone();
    strict["fidelity"] = json!("strict");
    for kind in ["function", "custom"] {
        let mut ambiguous = request.clone();
        ambiguous["tools"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":kind,"name":"patch"}));
        assert!(matches!(
            encode_request(&ambiguous, &policy),
            Err(RouterError::FidelityError(_))
        ));
    }
    let RouterError::FidelityError(error) = encode_request(&strict, &policy).unwrap_err() else {
        panic!("expected custom tool refusal")
    };
    assert_eq!(error.issues[0].path, "$.tools[0]");
}

fn string_function_decision() -> FidelityDecision {
    FidelityDecision {
        policy: FidelityPolicy::BestEffort,
        fidelity: Fidelity::LossyTransform,
        provider_profile_id: "fixture".into(),
        degradations: vec![serde_json::from_value(json!({
            "code":"fixture.custom","path":"$.tools","feature":"custom tool",
            "action":"approximate","source":"custom tool","target":"string_input_function_tool","reason":"fixture"
        })).unwrap()],
        issues: None,
    }
}

fn same_named_tools() -> Value {
    json!({"tools":[
        {"type":"custom","name":"save"},
        {"type":"namespace","config":{"name":"files","description":"File operations","tools":[
            {"type":"function","name":"save","parameters":{"type":"object"}}
        ]}}
    ]})
}

#[test]
fn buffered_responses_restore_only_the_unnamespaced_custom_tool() {
    // An ordinary function can accept the exact same argument shape.
    let arguments = json!({"input":"data"}).to_string();
    let ordinary =
        json!({"type":"function_call","namespace":"files","name":"save","arguments":arguments});
    let mut response =
        json!({"output":[ordinary,{"type":"function_call","name":"save","arguments":arguments}]});
    project_admitted_response(
        &mut response,
        &policy("fixture-provider", "openai.responses"),
        &same_named_tools(),
        &string_function_decision(),
    )
    .unwrap();
    assert_eq!(response["output"][0], ordinary);
    assert_eq!(
        response["output"][1],
        json!({"type":"custom_tool_call","name":"save","input":"data"})
    );
}

#[test]
fn streamed_responses_preserve_namespaced_function_arguments_beside_a_custom_tool() {
    let mut decoder = NativeStreamDecoder::new(
        policy("fixture-provider", "openai.responses"),
        "invented".into(),
    )
    .with_admitted_request(&same_named_tools(), &string_function_decision());
    let arguments = json!({"path":"note.txt"}).to_string();
    let mut call = json!({"type":"function_call","id":"item","call_id":"call","namespace":"files","name":"save","arguments":"","status":"in_progress"});
    let added = decoder
        .push(&json!({"type":"response.output_item.added","output_index":0,"item":call}))
        .unwrap();
    assert_eq!(added[0]["item"]["type"], "function_call");
    assert_eq!(added[0]["item"]["namespace"], "files");
    let delta = decoder.push(&json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"item","delta":arguments})).unwrap();
    assert_eq!(delta[0]["type"], "response.function_call_arguments.delta");
    assert_eq!(delta[0]["delta"], arguments);
    let done = decoder.push(&json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":"item","arguments":arguments})).unwrap();
    assert_eq!(done[0]["type"], "response.function_call_arguments.done");
    assert_eq!(done[0]["value"], arguments);
    call["arguments"] = json!(arguments);
    call["status"] = json!("completed");
    let item = decoder
        .push(&json!({"type":"response.output_item.done","output_index":0,"item":call}))
        .unwrap();
    let completed = decoder.push(&json!({"type":"response.completed","response":{"id":"answer","model":"invented","status":"completed","output":[call]}})).unwrap();
    let (_, stored) = decoder.finish().unwrap();
    assert_eq!(item[0]["item"], stored["output"][0]);
    assert_eq!(completed[0]["response"]["output"], stored["output"]);
    assert_eq!(stored["output"][0]["type"], "function_call");
    assert_eq!(stored["output"][0]["namespace"], "files");
    assert_eq!(stored["output"][0]["arguments"], arguments);
}

#[test]
fn only_admitted_string_functions_are_restored_in_buffered_and_streamed_calls() {
    let policy = policy("fixture-provider", "openai.chat-completions");
    let request =
        json!({"tools":[{"type":"custom","name":"patch"},{"type":"function","name":"lookup"}]});
    let decision = string_function_decision();
    let unapproved = FidelityDecision {
        fidelity: Fidelity::Native,
        degradations: Vec::new(),
        ..decision.clone()
    };
    let text = "first line\n\"edit\" λ";
    let arguments = json!({"input":text}).to_string();
    let ordinary = json!({"type":"function_call","name":"lookup","arguments":"{}"});
    let mut response =
        json!({"output":[{"type":"function_call","name":"patch","arguments":arguments},ordinary]});
    let native = response.clone();
    project_admitted_response(&mut response, &policy, &request, &unapproved).unwrap();
    assert_eq!(response, native);
    project_admitted_response(&mut response, &policy, &request, &decision).unwrap();
    assert_eq!(
        response["output"][0],
        json!({"type":"custom_tool_call","name":"patch","input":text})
    );
    assert_eq!(response["output"][1], ordinary);

    let mut decoder = NativeStreamDecoder::new(policy, "invented".into())
        .with_admitted_request(&request, &decision);
    let mut events = Vec::new();
    for (index, fragment) in [&arguments[..5], &arguments[5..]].into_iter().enumerate() {
        let mut call = json!({"index":0,"function":{"arguments":fragment}});
        if index == 0 {
            call["id"] = json!("fixture-call");
            call["type"] = json!("function");
            call["function"]["name"] = json!("patch");
        }
        events.extend(decoder.push(&json!({
            "id":"answer","model":"invented","choices":[{"index":0,"delta":{"tool_calls":[call]},"finish_reason":(index == 1).then_some("tool_calls")}]
        })).unwrap());
    }
    let (tail, stored) = decoder.finish().unwrap();
    events.extend(tail);
    let kinds: Vec<_> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "response.created",
            "response.output_item.added",
            "response.custom_tool_call_input.delta",
            "response.custom_tool_call_input.done",
            "response.output_item.done",
            "response.completed"
        ]
    );
    assert_eq!(events[1]["item"]["type"], "custom_tool_call");
    assert_eq!(events[2]["delta"], text);
    assert_eq!(events[3]["value"], text);
    assert_eq!(events[4]["item"], stored["output"][0]);
    assert_eq!(events[5]["response"]["output"], stored["output"]);
    assert_eq!(stored["output"][0]["input"], text);
    assert_eq!(stored["output"][0]["callId"], "fixture-call");
    for (index, event) in events.iter().enumerate() {
        assert_eq!(event["sequenceNumber"], index);
    }
}

#[test]
fn streamed_string_functions_cannot_switch_tool_kinds_after_the_first_delta() {
    let request =
        json!({"tools":[{"type":"custom","name":"patch"},{"type":"function","name":"lookup"}]});
    let frame = |name: &str| {
        json!({"id":"answer","model":"invented","choices":[{"index":0,"delta":{
            "tool_calls":[{"index":0,"id":"call","type":"function","function":{"name":name,"arguments":""}}]
        }}]})
    };
    for (first, second) in [("patch", "lookup"), ("lookup", "patch")] {
        let mut decoder = NativeStreamDecoder::new(
            policy("fixture-provider", "openai.chat-completions"),
            "invented".into(),
        )
        .with_admitted_request(&request, &string_function_decision());
        decoder.push(&frame(first)).unwrap();
        assert!(decoder.push(&frame(second)).is_err());
    }
}

#[test]
fn google_rejects_a_programs_custom_tool_calls_and_results() {
    let mut policy = policy("vertex", "google.generate-content");
    policy.request_contract_id = Some("google.generate-content.request.v2".into());
    let request = json!({
        "model":"invented","fidelity":"best_effort",
        "tools":[{"type":"custom","name":"patch"}],
        "input":[
            {"type":"custom_tool_call","assistantMessageId":"assistant","callId":"call","callIdSource":"provider","name":"patch","input":"edit"},
            {"type":"custom_tool_call_output","callId":"call","output":"done"}
        ]
    });
    encode_request(&request, &policy).expect("plain custom tool history can be replayed");
    for index in [0, 1] {
        let mut replay = request.clone();
        replay["input"][index]["caller"] = json!({"type":"direct"});
        encode_request(&replay, &policy).expect("the model's own call asks nothing of Gemini");
        replay["input"][index]["caller"] = json!({"type":"program","callerId":"prog_1"});
        let RouterError::FidelityError(error) = encode_request(&replay, &policy).unwrap_err()
        else {
            panic!("expected a refusal to discard custom tool caller metadata")
        };
        assert_eq!(error.issues[0].path, format!("$.input[{index}]"));
        assert_eq!(error.issues[0].fidelity, Fidelity::Unsupported);
    }
}

#[test]
fn gemini_rejects_ambiguous_call_ids_within_one_turn() {
    let policy = policy("vertex", "google.generate-content");
    let patch = json!({"functionCall":{"id":"a","name":"patch","args":{"input":"edit"}}});
    let lookup = json!({"functionCall":{"id":"a","name":"lookup","args":{"key":"x"}}});
    let packet = |parts: Value| json!({"candidates":[{"content":{"role":"model","parts":parts}}]});
    let both = packet(json!([patch, lookup]));
    assert!(
        decode_response(&both, &policy, "invented")
            .unwrap_err()
            .to_string()
            .contains("duplicate Gemini call ID")
    );
    let mut decoder = NativeStreamDecoder::new(policy, "invented".into());
    decoder.push(&packet(json!([patch]))).unwrap();
    assert!(
        decoder
            .push(&packet(json!([lookup])))
            .unwrap_err()
            .to_string()
            .contains("duplicate Gemini call ID")
    );
}

#[test]
fn google_projects_only_declared_custom_calls_and_requires_one_string() {
    let policy = policy("vertex", "google.generate-content");
    let request = json!({"fidelity":"best_effort","tools":[
        {"type":"custom","name":"patch"},{"type":"function","name":"lookup"}
    ]});
    let project = |args: Value| -> Result<Value, RouterError> {
        let packet = json!({"candidates":[{"content":{"role":"model","parts":[
            {"functionCall":{"name":"patch","args":args},"thoughtSignature":"c2ln"},
            {"functionCall":{"name":"lookup","args":{"key":"value"}},"thoughtSignature":"c2ln"}
        ]},"finishReason":"STOP"}]});
        let mut response = decode_response(&packet, &policy, "invented").unwrap();
        let ordinary = response["output"][1].clone();
        project_native_response(&mut response, &policy.provider, &policy.dialect, &request)?;
        assert_eq!(response["output"][1], ordinary);
        assert_eq!(ordinary["providerState"][0]["signature"], "c2ln");
        Ok(response["output"][0].clone())
    };
    let call = project(json!({"input":"edit"})).unwrap();
    assert_eq!(call["type"], "custom_tool_call");
    assert_eq!(call["input"], "edit");
    assert!(call.get("arguments").is_none());
    assert!(call.get("providerState").is_none());
    for args in [
        json!({}),
        json!({"input":3}),
        json!({"input":"edit","extra":true}),
    ] {
        let RouterError::FidelityError(error) = project(args).unwrap_err() else {
            panic!("expected custom call argument refusal")
        };
        assert_eq!(error.issues[0].path, "$.output.arguments");
    }
}

#[test]
fn custom_grammar_is_native_on_openai_and_told_to_the_model_on_xai_at_best_effort() {
    let value = json!({"model":"invented","input":"hello","tools":[{"type":"custom","name":"lookup","format":{"type":"grammar","syntax":"regex","definition":"[a-z]+"}}]});
    let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
    let report = analyze_native_request("xai", "openai.responses", &request).unwrap();
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue.path == "$.tools[0].format"
                && issue.fidelity == Fidelity::Unsupported),
        "strict refuses a grammar it can't enforce: {report:?}"
    );
    let mut strict = value.clone();
    strict["fidelity"] = json!("strict");
    assert!(matches!(
        encode_request(&strict, &policy("xai", "openai.responses")),
        Err(RouterError::FidelityError(_))
    ));
    // As on Chat, xAI's string function carries the grammar in its description.
    let mut best_effort = value.clone();
    best_effort["fidelity"] = json!("best_effort");
    let request = CanonicalResponseRequest::from_value(best_effort.clone()).unwrap();
    let report = analyze_native_request("xai", "openai.responses", &request).unwrap();
    assert!(
        !report
            .issues
            .iter()
            .any(|issue| issue.path == "$.tools[0].format"),
        "{report:?}"
    );
    let wire = encode_request(&best_effort, &policy("xai", "openai.responses")).unwrap();
    assert_eq!(wire["tools"][0]["type"], "function");
    assert_eq!(
        wire["tools"][0]["parameters"]["properties"]["input"],
        json!({"type":"string","description":"Input constrained by the caller's custom format: {\"type\":\"grammar\",\"syntax\":\"regex\",\"definition\":\"[a-z]+\"}"})
    );
    let wire = encode_request(&value, &policy("openai", "openai.responses")).unwrap();
    assert_eq!(wire["tools"][0]["format"], value["tools"][0]["format"]);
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
