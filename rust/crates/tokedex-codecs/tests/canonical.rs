use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    NativeModelStreamDecoder, NativePolicy, NativeStreamDecoder, chat_response, chat_wire_host,
    decode_invocation, decode_response, encode_gateway_request, encode_request,
};
use tokedex_core::ir::{CanonicalStreamAccumulator, CanonicalStreamEvent};

#[test]
fn flat_chat_normalizes_controls_options_and_multimodal_tool_history() {
    let request = serde_json::from_value(json!({
        "model":"invented-upstream",
        "messages":[
            {"role":"assistant","content":"", "toolCalls":[{"id":"call-fixture","name":"lookup","arguments":{"key":"fixture"}}]},
            {"role":"tool","toolCallId":"call-fixture","content":[{"type":"image","source":{"type":"base64","mediaType":"image/png","data":"AQID"}}]}
        ],
        "logprobs":true,"topLogprobs":2,"stream":true,
        "providerOptions":{"openai":{"debug":"base","prompt_cache_key":"fixture-cache","safety_identifier":"fixture-safety"}},
        "extra":{"openai":{"debug":"call"}},
        "tags":["fixture-tag"]
    })).unwrap();
    let canonical = tokedex_codecs::canonical::chat_request(&request).unwrap();
    tokedex_core::ir::validate_canonical_value("CanonicalResponseRequestSchema", &canonical)
        .unwrap();
    assert_eq!(
        canonical["logprobs"],
        json!({"enabled":true,"topLogprobs":2})
    );
    assert_eq!(canonical["stream"], true);
    assert_eq!(canonical["input"][0]["arguments"], "{\"key\":\"fixture\"}");
    assert!(canonical["input"][0]["assistantMessageId"].is_string());
    assert_eq!(canonical["input"][1]["output"][0]["type"], "input_image");
    assert_eq!(canonical["promptCache"]["key"], "fixture-cache");
    assert_eq!(
        canonical["providerOptions"]["openai"],
        json!({"safetyIdentifier":"fixture-safety"})
    );
    assert_eq!(
        canonical["providerOptions"]["other"]["openai"],
        json!({"debug":"call"})
    );
    assert_eq!(
        canonical["extensions"]["tokedex.sdk"]["tags"],
        json!(["fixture-tag"])
    );
    assert!(canonical.get("extra").is_none());
}

fn policy(dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: "fixture".into(),
        dialect: dialect.into(),
        model: "upstream".into(),
        catalogue_model: None,
        max_output_tokens: Some(100),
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
fn chat_user_text_preserves_string_and_part_array_carriers() {
    for (content, expected) in [
        (json!("hi"), json!("hi")),
        (
            json!([{"type":"input_text","text":"hi"}]),
            json!([{"type":"text","text":"hi"}]),
        ),
        (
            json!([{"type":"input_text","text":"hi"},{"type":"input_text","text":"again"}]),
            json!([{"type":"text","text":"hi"},{"type":"text","text":"again"}]),
        ),
    ] {
        let request = json!({"model":"invented", "input":[{"type":"message","role":"user","content":content}]});
        tokedex_core::ir::CanonicalResponseRequest::from_value(request.clone()).unwrap();
        let body = encode_request(&request, &policy("openai.chat-completions")).unwrap();
        assert_eq!(body["messages"][0]["content"], expected);
    }
    let assistant = json!({"model":"invented", "input":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi","annotations":[]}]}]});
    assert_eq!(
        encode_request(&assistant, &policy("openai.chat-completions")).unwrap()["messages"][0]["content"],
        "hi"
    );
}

#[test]
fn every_chat_lane_discloses_only_the_exact_encrypted_reasoning_include() {
    use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let providers = ["openai", "fixture"].into_iter().chain(
        catalogue.facts()["openAiCompatibleHosts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|host| host["providerId"].as_str().unwrap()),
    );
    for provider in providers {
        let mut target = policy("openai.chat-completions");
        target.provider = provider.into();
        for fidelity in ["strict", "best_effort"] {
            for include in [None, Some(json!(["reasoning.encrypted_content"]))] {
                let mut value = json!({"model":"invented", "input":"hi", "fidelity":fidelity});
                if let Some(include) = &include {
                    value["include"] = include.clone();
                }
                let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
                let report = tokedex_codecs::canonical::analyze_native_request(
                    provider,
                    &target.dialect,
                    &request,
                )
                .unwrap();
                assert_eq!(
                    report.fidelity,
                    Fidelity::Native,
                    "{provider} {fidelity}: {report:?}"
                );
                assert!(report.degradations.is_empty());
                let notices: Vec<_> = report
                    .issues
                    .iter()
                    .filter(|issue| {
                        issue.code.as_deref()
                            == Some("provider.openai_compatible.reasoning_not_encrypted")
                    })
                    .collect();
                assert_eq!(notices.len(), usize::from(include.is_some()));
                if let Some(notice) = notices.first() {
                    assert_eq!(notice.path, "$.include");
                    assert_eq!(notice.fidelity, Fidelity::Native);
                    assert_eq!(
                        notice.reason.as_deref(),
                        Some("This route returns no encrypted reasoning item.")
                    );
                }
                assert!(
                    encode_request(&value, &target)
                        .unwrap()
                        .get("include")
                        .is_none()
                );
            }
            for include in [
                json!(["unknown"]),
                json!(["reasoning.encrypted_content", "reasoning.encrypted_content"]),
                json!(["reasoning.encrypted_content", "unknown"]),
            ] {
                let value = json!({"model":"invented", "input":"hi", "fidelity":fidelity, "include":include});
                let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
                let report = tokedex_codecs::canonical::analyze_native_request(
                    provider,
                    &target.dialect,
                    &request,
                )
                .unwrap();
                assert_eq!(
                    report.fidelity,
                    Fidelity::Unsupported,
                    "{provider}: {include}"
                );
                assert!(encode_request(&value, &target).is_err());
            }
            let value = json!({"model":"invented", "fidelity":fidelity, "include":["reasoning.encrypted_content"], "input":[{"type":"reasoning", "assistantMessageId":"assistant", "content":[], "summary":[], "encryptedContent":"opaque-fixture"}]});
            let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
            let report = tokedex_codecs::canonical::analyze_native_request(
                provider,
                &target.dialect,
                &request,
            )
            .unwrap();
            assert_eq!(report.fidelity, Fidelity::Unsupported);
            assert!(encode_request(&value, &target).is_err());
        }
    }
}

#[test]
fn reviewed_host_wire_conventions_and_protocol_notices_survive_chat_projection() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let host = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|host| host["separateReasoningField"] == "separate_reasoning")
        .unwrap();
    let mut target = policy("openai.chat-completions");
    target.provider = host["providerId"].as_str().unwrap().into();
    let wire = encode_request(&json!({"model":"invented", "input":"hello"}), &target).unwrap();
    assert_eq!(wire["separate_reasoning"], true);
    assert!(wire.get("reasoning_split").is_none());

    let request = tokedex_core::ir::CanonicalResponseRequest::from_value(
        json!({"model":"invented", "input":"hello"}),
    )
    .unwrap();
    let report =
        tokedex_codecs::canonical::analyze_native_request("xai", "openai.responses", &request)
            .unwrap();
    let notice = report
        .issues
        .iter()
        .find(|issue| issue.code.as_deref() == Some("provider.xai.reasoning_state_withheld"))
        .unwrap();
    assert_eq!(notice.provider_profile_id.as_deref(), Some("xai-responses"));
    assert_eq!(notice.fidelity, tokedex_core::ir::Fidelity::Native);
    let included = tokedex_core::ir::CanonicalResponseRequest::from_value(
        json!({"model":"invented", "input":"hello", "include":["reasoning.encrypted_content"]}),
    )
    .unwrap();
    let report =
        tokedex_codecs::canonical::analyze_native_request("xai", "openai.responses", &included)
            .unwrap();
    assert!(
        !report
            .issues
            .iter()
            .any(|issue| issue.code.as_deref() == Some("provider.xai.reasoning_state_withheld"))
    );
}

#[test]
fn a_host_that_refuses_stop_or_a_none_tool_choice_is_refused_before_encoding() {
    use tokedex_core::errors::RouterError;
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let ruled: Vec<&str> = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|host| host["stopRefused"] == true && host["noneToolChoiceRefused"] == true)
        .map(|host| host["providerId"].as_str().unwrap())
        .collect();
    assert!(!ruled.is_empty());
    let tools = json!([{"type":"function","name":"fixture_a","parameters":{"type":"object","properties":{}}}]);
    let refused = [
        (
            json!({"model":"invented", "input":"hi", "stop":["SYNTHETIC_MARKER"]}),
            "provider.constraint.openai_compatible.stop_refused",
            "$.stop",
        ),
        (
            json!({"model":"invented", "input":"hi", "tools":tools, "toolChoice":"none"}),
            "provider.constraint.openai_compatible.none_tool_choice_refused",
            "$.toolChoice",
        ),
    ];
    for provider in ruled {
        let mut target = policy("openai.chat-completions");
        target.provider = provider.into();
        for (value, code, path) in &refused {
            let Err(RouterError::FidelityError(error)) = encode_request(value, &target) else {
                panic!("{provider} {value}: expected a refusal");
            };
            let issue = &error.issues[0];
            assert_eq!(
                (issue.code.as_deref(), issue.path.as_str()),
                (Some(*code), *path)
            );
        }
        // The host's own provider options, and the OpenAI bag the encoder falls back to.
        for namespace in [provider, "openai"] {
            for (field, bag) in [
                ("stop", json!({"stop":["SYNTHETIC_MARKER"]})),
                ("tool_choice", json!({"tool_choice":"none"})),
            ] {
                let value = json!({"model":"invented", "input":"hi", "tools":tools,
                    "providerOptions":{"other":{namespace:bag}}});
                let Err(RouterError::FidelityError(error)) = encode_request(&value, &target) else {
                    panic!("{provider} {namespace}.{field}: expected a refusal");
                };
                let path = format!("$.providerOptions.other.{namespace}.{field}");
                assert!(
                    error.issues.iter().any(|issue| issue.path == path),
                    "{path}"
                );
            }
        }
        // Without the refused field the same request is encoded.
        let body = encode_request(
            &json!({"model":"invented", "input":"hi", "tools":tools, "toolChoice":"auto"}),
            &target,
        )
        .unwrap();
        assert_eq!(body["tool_choice"], "auto");
        assert!(body.get("stop").is_none());
    }
}

#[test]
fn forced_tool_choice_while_thinking_is_refused_before_encoding_unless_effort_is_none() {
    use tokedex_core::errors::RouterError;
    let code = "provider.constraint.openai_compatible.required_tool_choice_while_thinking";
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let ruled: Vec<&str> = hosts
        .iter()
        .filter(|host| host["requiredToolChoiceRequiresReasoningOff"] == true)
        .map(|host| host["providerId"].as_str().unwrap())
        .collect();
    assert!(!ruled.is_empty());
    let plain = hosts
        .iter()
        .find(|host| {
            host.get("requiredToolChoiceRequiresReasoningOff").is_none()
                && host.get("namedToolChoiceAsRequired").is_none()
        })
        .unwrap()["providerId"]
        .as_str()
        .unwrap();
    let request = |choice: Value, effort: Option<&str>| {
        let mut value = json!({"model":"invented", "input":"hi", "toolChoice":choice, "tools":[
            {"type":"function","name":"fixture_a","parameters":{"type":"object","properties":{}}},
            {"type":"function","name":"fixture_b","parameters":{"type":"object","properties":{}}}]});
        if let Some(effort) = effort {
            value["reasoning"] = json!({"effort":effort});
        }
        value
    };
    let named = json!({"type":"function","name":"fixture_b"});
    for provider in ruled {
        let mut target = policy("openai.chat-completions");
        target.provider = provider.into();
        for choice in [json!("required")] {
            for effort in [None, Some("low"), Some("xhigh")] {
                let value = request(choice.clone(), effort);
                let Err(RouterError::FidelityError(error)) = encode_request(&value, &target) else {
                    panic!("{provider} {choice} {effort:?}: expected a refusal");
                };
                let issue = &error.issues[0];
                assert_eq!(
                    (issue.code.as_deref(), issue.path.as_str()),
                    (Some(code), "$.toolChoice")
                );
                assert!(
                    issue
                        .reason
                        .as_deref()
                        .unwrap()
                        .contains("reasoning effort \"none\"")
                );
                let parsed = tokedex_core::ir::CanonicalResponseRequest::from_value(value).unwrap();
                let report = tokedex_codecs::canonical::analyze_native_request(
                    provider,
                    &target.dialect,
                    &parsed,
                )
                .unwrap();
                assert!(
                    report
                        .issues
                        .iter()
                        .any(|issue| issue.code.as_deref() == Some(code)),
                    "{report:?}"
                );
            }
        }
        // The host honours a named choice while it thinks, so it is sent as asked.
        for effort in [None, Some("xhigh")] {
            let body = encode_request(&request(named.clone(), effort), &target).unwrap();
            assert_eq!(
                body["tool_choice"],
                json!({"type":"function","function":{"name":"fixture_b"}})
            );
        }
        for (choice, wire) in [
            (json!("required"), json!("required")),
            (
                named.clone(),
                json!({"type":"function","function":{"name":"fixture_b"}}),
            ),
        ] {
            let body = encode_request(&request(choice, Some("none")), &target).unwrap();
            assert_eq!(body["tool_choice"], wire);
            assert_eq!(body["reasoning_effort"], "none");
            assert_eq!(body["tools"].as_array().unwrap().len(), 2);
        }
        for choice in ["auto", "none"] {
            let body = encode_request(&request(json!(choice), Some("xhigh")), &target).unwrap();
            assert_eq!(body["tool_choice"], choice);
            assert_eq!(body["reasoning_effort"], "xhigh");
        }
    }
    let mut other = policy("openai.chat-completions");
    other.provider = plain.into();
    let body = encode_request(&request(json!("required"), None), &other).unwrap();
    assert_eq!(body["tool_choice"], "required");
    assert!(body.get("reasoning_effort").is_none());
}

#[test]
fn max_tokens_passthrough_is_refused_where_it_does_not_bound_reasoning() {
    use tokedex_core::errors::RouterError;
    let code = "provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning";
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let ruled: Vec<&str> = hosts
        .iter()
        .filter(|host| host["maxTokensDoesNotBoundReasoning"] == true)
        .map(|host| host["providerId"].as_str().unwrap())
        .collect();
    assert!(!ruled.is_empty());
    let plain = hosts
        .iter()
        .find(|host| host.get("maxTokensDoesNotBoundReasoning").is_none())
        .unwrap()["providerId"]
        .as_str()
        .unwrap();
    for provider in ruled {
        let mut target = policy("openai.chat-completions");
        target.provider = provider.into();
        for stream in [false, true] {
            let capped =
                json!({"model":"invented", "input":"hi", "maxOutputTokens":16, "stream":stream});
            let body = encode_request(&capped, &target).unwrap();
            assert_eq!(body["max_completion_tokens"], 16, "stream={stream}");
            assert!(body.get("max_tokens").is_none(), "stream={stream}");
            assert!(body.get("reasoning_effort").is_none(), "stream={stream}");
            for cap in [None, Some(16)] {
                let mut value = json!({"model":"invented", "input":"hi", "stream":stream,
                    "providerOptions":{"other":{provider:{"max_tokens":16}}}});
                if let Some(cap) = cap {
                    value["maxOutputTokens"] = json!(cap);
                }
                let Err(RouterError::FidelityError(error)) = encode_request(&value, &target) else {
                    panic!("{provider} stream={stream} cap={cap:?}: expected a refusal");
                };
                let issue = &error.issues[0];
                assert_eq!(
                    (issue.code.as_deref(), issue.path.as_str()),
                    (
                        Some(code),
                        format!("$.providerOptions.other.{provider}.max_tokens").as_str()
                    )
                );
                assert!(
                    issue
                        .reason
                        .as_deref()
                        .unwrap()
                        .contains("max_completion_tokens")
                );
            }
        }
        let other = json!({"model":"invented", "input":"hi", "maxOutputTokens":16,
            "providerOptions":{"other":{provider:{"fixture_option":1}}}});
        let body = encode_request(&other, &target).unwrap();
        assert_eq!(body["fixture_option"], 1);
        assert_eq!(body["max_completion_tokens"], 16);
    }
    // A host without the rule is sent the caller's own cap.
    let mut target = policy("openai.chat-completions");
    target.provider = plain.into();
    let value = json!({"model":"invented", "input":"hi",
        "providerOptions":{"other":{plain:{"max_tokens":16}}}});
    assert_eq!(encode_request(&value, &target).unwrap()["max_tokens"], 16);
}

#[test]
fn xai_public_reasoning_state_requires_explicit_include_without_mutating_internal_history() {
    let internal = json!({"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"visible"}],"providerState":[{"type":"xai.reasoning","encryptedContent":"private"}]}]});
    let mut public = internal.clone();
    tokedex_codecs::canonical::redact_unrequested_response_state(
        &mut public,
        "xai",
        "openai.responses",
        &json!({"input":"hello"}),
    );
    assert!(public["output"][0].get("providerState").is_none());
    assert_eq!(
        public["output"][0]["summary"],
        internal["output"][0]["summary"]
    );
    assert_eq!(
        internal["output"][0]["providerState"][0]["encryptedContent"],
        "private"
    );
    let mut requested = internal.clone();
    tokedex_codecs::canonical::redact_unrequested_response_state(
        &mut requested,
        "xai",
        "openai.responses",
        &json!({"include":["reasoning.encrypted_content"]}),
    );
    assert_eq!(requested, internal);
}

#[test]
fn native_multi_candidates_keep_sparse_indexes_and_aggregate_usage_on_invocation() {
    for dialect in ["openai.chat-completions", "google.generate-content"] {
        let p = policy(dialect);
        let raw = if dialect == "openai.chat-completions" {
            json!({"id":"native","model":"invented","created":1,"choices":[{"index":2,"message":{"role":"assistant","content":"first"},"finish_reason":"stop"},{"index":0,"message":{"role":"assistant","content":"second"},"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        } else {
            json!({"responseId":"native","modelVersion":"invented","candidates":[{"index":2,"content":{"role":"model","parts":[{"text":"first"}]},"finishReason":"STOP"},{"index":0,"content":{"role":"model","parts":[{"text":"second"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}})
        };
        let result = decode_invocation(&raw, &p, "invented").unwrap();
        assert_eq!(result.coordinates[0].candidate_index, 2);
        assert_eq!(result.coordinates[1].candidate_index, 0);
        assert_ne!(result.responses[0].id, result.responses[1].id);
        let result = serde_json::to_value(result).unwrap();
        assert_eq!(result["invocation"]["usage"]["totalTokens"], 5);
        assert!(result["responses"][0].get("usage").is_none());
        let mut streamed = raw.clone();
        if dialect == "openai.chat-completions" {
            for choice in streamed["choices"].as_array_mut().unwrap() {
                choice["delta"] = json!({"content":choice["message"]["content"]});
            }
        }
        let mut decoder = NativeModelStreamDecoder::new(p.clone(), "invented".into());
        let mut events = decoder.push(&streamed).unwrap();
        events.extend(decoder.finish().unwrap());
        let reconstructed = tokedex_core::ir::accumulate_model_invocation_stream(
            events
                .iter()
                .map(|event| serde_json::to_value(event).unwrap()),
        )
        .unwrap();
        assert_eq!(
            tokedex_core::ir::output_text(&reconstructed.responses[0]),
            "first"
        );
        assert_eq!(
            tokedex_core::ir::output_text(&reconstructed.responses[1]),
            "second"
        );
        assert_eq!(
            serde_json::to_value(reconstructed).unwrap()["invocation"]["usage"]["totalTokens"],
            5
        );
        let wire = encode_request(&json!({"input":"hello","candidateCount":2}), &p).unwrap();
        assert_eq!(
            if dialect == "openai.chat-completions" {
                &wire["n"]
            } else {
                &wire["generationConfig"]["candidateCount"]
            },
            &json!(2)
        );
    }
}

#[test]
fn opaque_history_preserves_native_payload_keys_and_rejects_foreign_dialects() {
    let payload = json!({"type":"invented_provider_item","id":"native_opaque","provider_specific_key":{"camelCase":[null,{"nested_key":"value"}]}});
    let raw = json!({"id":"native","status":"completed","output":[payload]});
    let response = decode_response(&raw, &policy("openai.responses"), "public").unwrap();
    assert_eq!(response["output"][0]["type"], "opaque");
    assert_eq!(response["output"][0]["data"], payload);
    let request = json!({"model":"public","input":response["output"]});
    let mut encoded = encode_request(&request, &policy("openai.responses")).unwrap();
    assert_eq!(encoded["input"], json!([payload]));
    encoded["input"][0]["provider_specific_key"]["camelCase"]
        .as_array_mut()
        .unwrap()
        .push(json!("changed"));
    assert_eq!(request["input"][0]["data"], payload);
    let mut foreign = request.clone();
    foreign["input"][0]["dialect"] = json!("google.generate-content");
    assert!(encode_request(&foreign, &policy("openai.responses")).is_err());
    let mut anthropic = request;
    anthropic["input"][0]["dialect"] = json!("anthropic.messages");
    let encoded = encode_request(&anthropic, &policy("anthropic.messages")).unwrap();
    assert_eq!(encoded["messages"][0]["content"], json!([payload]));
}

#[test]
fn xai_takes_no_reasoning_summary_level_and_reports_a_level_it_cannot_honour() {
    let mut target = policy("openai.responses");
    target.provider = "xai".into();
    for summary in [json!("detailed"), json!("concise"), Value::Null] {
        let request = json!({"model":"invented","input":"hello","fidelity":"best_effort",
            "reasoning":{"effort":"low","summary":summary}});
        let wire = encode_request(&request, &target).unwrap();
        assert_eq!(wire["reasoning"], json!({"effort":"low"}));
        let request = tokedex_core::ir::CanonicalResponseRequest::from_value(request).unwrap();
        let report =
            tokedex_codecs::canonical::analyze_native_request("xai", "openai.responses", &request)
                .unwrap();
        let reported = report
            .degradations
            .iter()
            .any(|loss| loss.code == "provider.degradation.xai.reasoning_summary_detailed");
        // Null leaves the level to xAI.
        assert_eq!(reported, summary == "concise", "{summary}: {report:?}");
    }
}

#[test]
fn xai_reasoning_has_provider_custody_distinct_segments_and_stream_addresses() {
    let mut p = policy("openai.responses");
    p.provider = "xai".into();
    let reasoning = json!({"type":"reasoning","id":"native-reasoning","encrypted_content":"opaque-one","summary":[]});
    let raw = json!({"id":"native","status":"completed","output":[reasoning,reasoning]});
    let response = decode_response(&raw, &p, "public").unwrap();
    assert_eq!(response["output"][0]["id"], "rs_xai_native-reasoning");
    assert_eq!(response["output"][1]["id"], "rs_xai_native-reasoning_seg2");
    assert_eq!(
        response["output"][0]["providerState"],
        json!([{"type":"xai.reasoning","encryptedContent":"opaque-one"}])
    );
    assert!(response["output"][0].get("encryptedContent").is_none());
    let request = json!({"model":"public","input":response["output"]});
    let wire = encode_request(&request, &p).unwrap();
    assert_eq!(wire["input"][1]["id"], "native-reasoning");
    assert_eq!(wire["input"][1]["encrypted_content"], "opaque-one");
    assert!(encode_request(&request, &policy("openai.responses")).is_err());
    let mut decoder = NativeStreamDecoder::new(p, "public".into());
    decoder
        .push(&json!({"type":"response.output_item.added","output_index":0,"item":reasoning}))
        .unwrap();
    let events=decoder.push(&json!({"type":"response.reasoning_summary_text.delta","output_index":0,"item_id":"native-reasoning","summary_index":0,"delta":"thought"})).unwrap();
    assert_eq!(events[0]["itemId"], "rs_xai_native-reasoning");
    assert_eq!(events[0]["contentIndex"], 0);
}

#[test]
fn responses_wire_preserves_string_content_and_removes_router_identity() {
    let p = policy("openai.responses");
    assert_eq!(
        encode_request(&json!({"model":"public","input":"hi"}), &p).unwrap(),
        json!({"model":"upstream","input":"hi"})
    );
    let body = encode_request(&json!({"model":"public","input":[{"type":"message","role":"user","id":"msg_fixture","idSource":"router","content":"hi"}]}), &p).unwrap();
    assert_eq!(
        body["input"],
        json!([{"type":"message","role":"user","content":"hi"}])
    );
}

#[test]
fn provider_output_preserves_identity_usage_metadata_and_replay() {
    let raw = json!({"responseId":"native","modelVersion":"upstream","candidates":[{"content":{"parts":[{"text":"ready"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"toolUsePromptTokenCount":1,"candidatesTokenCount":2,"thoughtsTokenCount":4,"totalTokenCount":10}});
    let first = decode_response(&raw, &policy("google.generate-content"), "public").unwrap();
    let second = decode_response(&raw, &policy("google.generate-content"), "public").unwrap();
    assert_eq!(first["model"], "upstream");
    assert_ne!(first["output"][0]["id"], second["output"][0]["id"]);
    assert_ne!(first["output"][0]["assistantMessageId"], first["id"]);
    assert!(first.get("error").is_none());
    assert!(first.get("incompleteDetails").is_none());
    assert_eq!(
        first["usage"],
        json!({"inputTokens":4,"outputTokens":6,"totalTokens":10,"inputTokensDetails":{"toolUseTokens":1},"outputTokensDetails":{"reasoningTokens":4,"answerTokens":2}})
    );
    assert_eq!(
        first["extensions"]["google.gemini"]["usageMetadata"],
        raw["usageMetadata"]
    );
    let chat = serde_json::to_value(chat_response(&first).unwrap()).unwrap();
    assert_eq!(chat["id"], "native");
    assert_eq!(chat["assistant"]["replay"]["schemaVersion"], 1);
    assert_eq!(
        chat["assistant"]["replay"]["assistantMessageId"],
        first["output"][0]["assistantMessageId"]
    );
    let responses = decode_response(&json!({"id":"native","model":"upstream","status":"completed","output":[{"type":"reasoning","id":"rs_native","summary":[],"encrypted_content":"opaque"}],"usage":null}), &policy("openai.responses"), "public").unwrap();
    assert_eq!(responses["output"][0]["encryptedContent"], "opaque");
    assert!(responses["output"][0].get("providerState").is_none());
    assert!(responses.get("usage").is_none());
}

#[test]
fn native_stream_lifecycle_reconstructs_terminal_canonical_response() {
    let mut decoder =
        NativeStreamDecoder::new(policy("openai.chat-completions"), "upstream".into());
    let mut events = decoder.push(&json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":null}]})).unwrap();
    events.extend(decoder.push(&json!({"id":"native","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})).unwrap());
    let (done, response) = decoder.finish().unwrap();
    events.extend(done);
    let mut accumulator = CanonicalStreamAccumulator::new();
    for event in &events {
        accumulator
            .apply(&CanonicalStreamEvent::from_value(event.clone()).unwrap())
            .unwrap();
    }
    let accumulated: Value = serde_json::to_value(accumulator.value().unwrap()).unwrap();
    assert_eq!(accumulated["output"], response["output"]);
    assert_eq!(accumulated["usage"], response["usage"]);
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "response.content_part.done")
    );
    assert_eq!(events.last().unwrap()["type"], "response.completed");
}

fn streamed_calls(deltas: Vec<Value>) -> Vec<Value> {
    let mut decoder =
        NativeStreamDecoder::new(policy("openai.chat-completions"), "upstream".into());
    for call in deltas.into_iter().chain([Value::Null]) {
        let (delta, finish) = if call.is_null() {
            (json!({}), json!("tool_calls"))
        } else {
            (json!({"content":null,"tool_calls":[call]}), Value::Null)
        };
        decoder.push(&json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":delta,"finish_reason":finish}]})).unwrap();
    }
    let (_, response) = decoder.finish().unwrap();
    response["output"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            json!([
                item["callId"],
                item["callIdSource"],
                item["name"],
                item["arguments"]
            ])
        })
        .collect()
}

// Public AI's include_usage chunk keeps one choice with an empty delta, where
// most hosts send `choices: []`.
#[test]
fn native_chat_stream_reads_usage_from_a_final_chunk_that_keeps_an_empty_choice() {
    let mut decoder =
        NativeStreamDecoder::new(policy("openai.chat-completions"), "upstream".into());
    for chunk in [
        json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":{"role":"assistant","content":"READY"}}]}),
        json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
        json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":{}}],"usage":{"prompt_tokens":66,"completion_tokens":3,"total_tokens":69}}),
    ] {
        decoder.push(&chunk).unwrap();
    }
    let (_, response) = decoder.finish().unwrap();
    assert_eq!(response["usage"]["inputTokens"], json!(66));
    assert_eq!(response["usage"]["outputTokens"], json!(3));
    assert_eq!(response["output"][0]["content"][0]["text"], json!("READY"));
}

fn tool_delta(index: u32, id: Value, name: Value, arguments: Value) -> Value {
    json!({"index":index,"id":id,"type":"function","function":{"name":name,"arguments":arguments}})
}

#[test]
fn native_chat_stream_keeps_a_call_id_name_and_arguments_that_later_deltas_empty_null_or_repeat() {
    assert_eq!(
        streamed_calls(vec![
            tool_delta(0, json!("call_a"), json!("f"), Value::Null),
            tool_delta(1, json!("call_b"), json!("g"), Value::Null),
            tool_delta(0, json!(""), Value::Null, json!("{\"a\":")),
            tool_delta(1, json!("call_b"), Value::Null, json!("{\"b\":")),
            tool_delta(0, Value::Null, Value::Null, json!("1}")),
            tool_delta(1, json!(""), Value::Null, json!("2}")),
            tool_delta(0, Value::Null, Value::Null, Value::Null),
            tool_delta(1, json!(""), json!(""), Value::Null),
        ]),
        [
            json!(["call_a", "provider", "f", "{\"a\":1}"]),
            json!(["call_b", "provider", "g", "{\"b\":2}"]),
        ]
    );
}

#[test]
fn native_chat_stream_starts_a_new_call_when_a_named_delta_reuses_an_index() {
    assert_eq!(
        streamed_calls(vec![
            tool_delta(0, json!("call_a"), json!("write"), json!("{\"a\":1}")),
            tool_delta(0, json!("call_b"), json!("bash"), json!("{\"b\":2}")),
        ]),
        [
            json!(["call_a", "provider", "write", "{\"a\":1}"]),
            json!(["call_b", "provider", "bash", "{\"b\":2}"]),
        ]
    );
}

#[test]
fn native_chat_stream_continues_the_latest_call_at_an_unused_index() {
    assert_eq!(
        streamed_calls(vec![
            tool_delta(0, json!("call_a"), json!("run"), json!("{\"command\":")),
            tool_delta(1, Value::Null, Value::Null, json!("\"ls\"}")),
        ]),
        [json!(["call_a", "provider", "run", "{\"command\":\"ls\"}"])]
    );
}

#[test]
fn native_chat_stream_keeps_text_whole_beside_empty_call_lists() {
    let mut decoder =
        NativeStreamDecoder::new(policy("openai.chat-completions"), "upstream".into());
    for (delta, finish) in [
        (json!({"content":"One ","tool_calls":[]}), Value::Null),
        (json!({"content":"answer.","tool_calls":[]}), Value::Null),
        (json!({}), json!("stop")),
    ] {
        decoder
            .push(&json!({"id":"native","model":"upstream","created":1,"choices":[{"index":0,"delta":delta,"finish_reason":finish}]}))
            .unwrap();
    }
    let (_, response) = decoder.finish().unwrap();
    let output = response["output"].as_array().unwrap();
    assert_eq!(output.len(), 1);
    assert_eq!(output[0]["content"][0]["text"], json!("One answer."));
}

#[test]
fn native_chat_stream_lets_the_last_non_empty_call_id_win() {
    assert_eq!(
        streamed_calls(vec![
            tool_delta(0, json!("call_first"), json!("f"), json!("{")),
            json!({"index":0,"id":"call_second","type":"function","function":{"arguments":"}"}}),
        ]),
        [json!(["call_second", "provider", "f", "{}"])]
    );
}

#[test]
fn flat_video_metadata_and_binary_media_reach_the_google_part() {
    let flat = serde_json::from_value(json!({"model":"invented","messages":[{"role":"user","content":[{"type":"video","source":{"type":"bytes","mediaType":"video/mp4","data":[0,1,2]},"videoMetadata":{"fps":2.5,"startOffset":"1s","endOffset":"4s"}},{"type":"audio","source":{"type":"base64","mediaType":"audio/wav","data":"AAEC"}}]}]})).unwrap();
    let canonical = tokedex_codecs::canonical::chat_request(&flat).unwrap();
    tokedex_core::ir::CanonicalResponseRequest::from_value(canonical.clone()).unwrap();
    let body = encode_request(&canonical, &policy("google.generate-content")).unwrap();
    assert_eq!(
        body["contents"][0]["parts"][0],
        json!({"inlineData":{"mimeType":"video/mp4","data":"AAEC"},"videoMetadata":{"fps":2.5,"startOffset":"1s","endOffset":"4s"}})
    );
    assert_eq!(
        body["contents"][0]["parts"][1],
        json!({"inlineData":{"mimeType":"audio/wav","data":"AAEC"}})
    );
    assert!(encode_request(&canonical, &policy("openai.chat-completions")).is_err());
}

#[test]
fn anthropic_manual_alias_uses_reviewed_tiers_and_adaptive_requires_disclosure() {
    use tokedex_core::ir::{CanonicalResponseRequest, FidelityPolicy};
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let row = catalogue.facts()["anthropic"]["messagesWire"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| {
            row[1]["thinkingBlock"] == "accepted"
                && row[1]["outputEffort"] != "accepted"
                && row[1]["adaptiveThinking"] != "accepted"
        })
        .unwrap();
    let model = catalogue.facts()["anthropic"]["aliases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|alias| alias[1] == row[0])
        .map(|alias| alias[0].as_str().unwrap())
        .unwrap_or_else(|| row[0].as_str().unwrap());
    assert!(
        !catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|deployment| deployment["providerId"] == "anthropic"
                && deployment["upstreamModelId"] == model)
    );
    let policy = NativePolicy {
        provider: "anthropic".into(),
        dialect: "anthropic.messages".into(),
        model: model.into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: Some(row[1].clone()),
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let named =
        json!({"model":model,"input":"hello","maxOutputTokens":6000,"reasoning":{"effort":"high"}});
    let tiers = catalogue.facts()["anthropic"]["manualEffortBudgetTokens"]
        .as_object()
        .unwrap();
    let expected = tiers
        .values()
        .filter_map(Value::as_u64)
        .filter(|tier| *tier < 6000)
        .max()
        .unwrap();
    let wire = encode_request(&named, &policy).unwrap();
    assert_eq!(
        wire["thinking"],
        json!({"type":"enabled","budget_tokens":expected})
    );
    assert!(wire.get("output_config").is_none());
    let report = tokedex_codecs::canonical::analyze_native_request(
        "anthropic",
        "anthropic.messages",
        &CanonicalResponseRequest::from_value(named).unwrap(),
    )
    .unwrap();
    assert!(
        !report
            .issues
            .iter()
            .any(|issue| issue.fidelity == tokedex_core::ir::Fidelity::Unsupported)
    );
    let unavailable =
        json!({"model":model,"input":"hello","maxOutputTokens":1024,"reasoning":{"effort":"high"}});
    assert!(encode_request(&unavailable, &policy).is_err());
    let mut adaptive = json!({"model":model,"input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"adaptive"}});
    assert!(encode_request(&adaptive, &policy).is_err());
    adaptive["fidelity"] = json!("best_effort");
    let report = tokedex_codecs::canonical::analyze_native_request(
        "anthropic",
        "anthropic.messages",
        &CanonicalResponseRequest::from_value(adaptive.clone()).unwrap(),
    )
    .unwrap();
    assert_eq!(report.policy, FidelityPolicy::BestEffort);
    let mut losses = report.degradations;
    tokedex_codecs::canonical::report_reasoning_changes(&mut losses, &adaptive, &adaptive, &policy)
        .unwrap();
    assert_eq!(
        json!(losses[0].reasoning),
        json!({
            "requested": {"mode": "adaptive"},
            "effective": {"mode": "manual", "budgetTokens": expected}
        })
    );
    assert_eq!(
        encode_request(&adaptive, &policy).unwrap()["thinking"]["budget_tokens"],
        expected
    );
    let mut paired = json!({"model":model,"input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"adaptive","effort":"high","extensions":{"anthropic.messages":{"budget_tokens":2000,"display":"summarized"}}}});
    assert!(encode_request(&paired, &policy).is_err());
    paired["fidelity"] = json!("best_effort");
    let report = tokedex_codecs::canonical::analyze_native_request(
        "anthropic",
        "anthropic.messages",
        &CanonicalResponseRequest::from_value(paired.clone()).unwrap(),
    )
    .unwrap();
    assert!(
        report
            .degradations
            .iter()
            .any(|degradation| degradation.code
                == "provider.degradation.anthropic.output_effort_omitted")
    );
    let wire = encode_request(&paired, &policy).unwrap();
    assert_eq!(
        wire["thinking"],
        json!({"type":"enabled","budget_tokens":2000,"display":"summarized"})
    );
    assert!(wire.get("output_config").is_none());

    let adaptive_model = catalogue.facts()["anthropic"]["messagesWire"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| {
            row[1]["outputEffort"] == "accepted" && row[1]["adaptiveThinking"] == "accepted"
        })
        .unwrap();
    let policy = NativePolicy {
        model: adaptive_model[0].as_str().unwrap().into(),
        messages_wire: Some(adaptive_model[1].clone()),
        ..policy
    };
    let bare=encode_request(&json!({"model":policy.model,"input":"hello","maxOutputTokens":6000,"reasoning":{"effort":"high"}}),&policy).unwrap();
    assert_eq!(bare["output_config"]["effort"], "high");
    assert!(
        bare.get("thinking").is_none(),
        "bare output effort must not imply an adaptive mode"
    );
}

#[test]
fn adaptive_thinking_above_the_budget_ladder_must_keep_the_output_effort() {
    let mut policy = NativePolicy {
        messages_wire: Some(json!({
            "thinkingBlock": "accepted", "adaptiveThinking": "absent", "outputEffort": "accepted"
        })),
        ..policy("anthropic.messages")
    };
    for effort in ["xhigh", "max"] {
        let mut request = json!({
            "model": "fixture-model", "input": "ordinary", "fidelity": "strict",
            "maxOutputTokens": 4096, "reasoning": {"mode": "adaptive", "effort": effort}
        });
        assert!(encode_request(&request, &policy).is_err());
        request["fidelity"] = json!("best_effort");
        for (limit, budget) in [(4096, 1024), (6000, 4096), (32768, 16384)] {
            request["maxOutputTokens"] = json!(limit);
            let body = encode_request(&request, &policy).unwrap();
            assert_eq!(body["output_config"]["effort"], effort);
            assert_eq!(
                body["thinking"],
                json!({"type":"enabled","budget_tokens":budget})
            );
        }
        request["maxOutputTokens"] = json!(1024);
        assert!(encode_request(&request, &policy).is_err());
        request["maxOutputTokens"] = json!(4096);
        policy.messages_wire.as_mut().unwrap()["outputEffort"] = json!("absent");
        assert!(encode_request(&request, &policy).is_err());
        policy.messages_wire.as_mut().unwrap()["outputEffort"] = json!("accepted");
    }
}

#[test]
fn a_host_can_require_a_larger_budget_only_without_an_effort() {
    let mut target = NativePolicy {
        messages_wire: Some(json!({
            "thinkingBlock": "accepted", "outputEffort": "accepted",
            "minimumThinkingBudgetWithoutEffort": 2048,
        })),
        ..policy("anthropic.messages")
    };
    let mut request = json!({
        "model":"fixture-model", "input":"hello", "maxOutputTokens":4096,
        "fidelity":"best_effort", "reasoning":{"mode":"manual","budgetTokens":2047}
    });
    let Err(tokedex_core::errors::RouterError::FidelityError(error)) =
        encode_request(&request, &target)
    else {
        panic!("a smaller standalone budget must be refused");
    };
    assert_eq!(error.issues[0].path, "$.reasoning.budgetTokens");
    request["reasoning"]["budgetTokens"] = json!(2048);
    let body = encode_request(&request, &target).unwrap();
    assert_eq!(body["thinking"]["budget_tokens"], 2048);
    assert!(body.get("output_config").is_none());
    request["reasoning"]["budgetTokens"] = json!(1024);
    let mut canonical = request.clone();
    canonical["reasoning"]["effort"] = json!("high");
    let mut native = request.clone();
    native["providerOptions"] = json!({"anthropic":{"outputConfig":{"effort":"high"}}});
    for pair in [canonical, native] {
        let body = encode_request(&pair, &target).unwrap();
        assert_eq!(body["thinking"]["budget_tokens"], 1024);
        assert_eq!(body["output_config"]["effort"], "high");
    }
    target.messages_wire = Some(json!({"thinkingBlock": "accepted"}));
    let body = encode_request(&request, &target).unwrap();
    assert_eq!(body["thinking"]["budget_tokens"], 1024);
}

#[test]
fn a_host_can_refuse_an_effort_only_with_thinking() {
    let target = NativePolicy {
        messages_wire: Some(json!({
            "thinkingBlock": "accepted", "outputEffort": "accepted",
            "adaptiveThinking": "accepted", "refusedEffortWithThinking": "medium",
        })),
        ..policy("anthropic.messages")
    };
    let request = json!({
        "model":"fixture-model", "input":"hello", "maxOutputTokens":4096,
        "fidelity":"best_effort", "reasoning":{"effort":"medium"}
    });
    let body = encode_request(&request, &target).unwrap();
    assert_eq!(body["output_config"]["effort"], "medium");
    assert!(body.get("thinking").is_none());
    let mut adaptive = request.clone();
    adaptive["reasoning"]["mode"] = json!("adaptive");
    let mut manual = request;
    manual["reasoning"] = json!({"mode":"manual","budgetTokens":2048});
    manual["providerOptions"] = json!({"anthropic":{"outputConfig":{"effort":"medium"}}});
    for pair in [adaptive, manual] {
        let Err(tokedex_core::errors::RouterError::FidelityError(error)) =
            encode_request(&pair, &target)
        else {
            panic!("an effort refused with thinking must not be sent");
        };
        assert_eq!(error.issues[0].path, "$.reasoning.effort");
    }
}

#[test]
fn a_budget_beside_an_effort_goes_out_as_adaptive_thinking_where_the_host_refuses_the_pair() {
    use tokedex_core::ir::CanonicalResponseRequest;
    let takes_pair = json!({"midConversationSystem":"accepted","thinkingBlock":"accepted","adaptiveThinking":"accepted","outputEffort":"accepted","disabledThinking":"accepted"});
    let mut refuses_pair = takes_pair.clone();
    refuses_pair["budgetWithEffort"] = json!("refused");
    let with_wire = |wire: &Value| NativePolicy {
        model: "fixture-model".into(),
        messages_wire: Some(wire.clone()),
        ..policy("anthropic.messages")
    };
    let analyze = |request: &Value, wire: &Value| {
        tokedex_codecs::canonical::analyze_native_request_with_policy(
            "anthropic",
            "anthropic.messages",
            &CanonicalResponseRequest::from_value(request.clone()).unwrap(),
            None,
            Some(wire),
            None,
            None,
        )
        .unwrap()
    };
    // A canonical manual budget with an effort, Messages ingress's paired form,
    // and the native decoder's budget with an output effort option.
    for mut pair in [
        json!({"model":"fixture-model","input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"manual","budgetTokens":2048,"effort":"low"}}),
        json!({"model":"fixture-model","input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"adaptive","effort":"low","extensions":{"anthropic.messages":{"budget_tokens":2048}}}}),
        json!({"model":"fixture-model","input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"manual","budgetTokens":2048},"providerOptions":{"anthropic":{"outputConfig":{"effort":"low"}}}}),
    ] {
        assert!(
            encode_request(&pair, &with_wire(&refuses_pair)).is_err(),
            "{pair}"
        );
        pair["fidelity"] = json!("best_effort");
        let mut report = analyze(&pair, &refuses_pair);
        tokedex_codecs::canonical::report_reasoning_changes(
            &mut report.degradations,
            &pair,
            &pair,
            &with_wire(&refuses_pair),
        )
        .unwrap();
        let codes: Vec<_> = report
            .degradations
            .iter()
            .map(|degradation| degradation.code.clone())
            .collect();
        assert_eq!(
            codes,
            ["provider.degradation.anthropic.thinking_budget_omitted"],
            "{pair}"
        );
        let loss = &report.degradations[0];
        assert_eq!(
            json!(loss.reasoning),
            json!({
                "requested": {"mode":"manual","effort":"low","budgetTokens":2048},
                "effective": {"mode":"adaptive","effort":"low"}
            })
        );
        assert!(loss.reason.ends_with(" Requested mode=manual, effort=low, budgetTokens=2048. Effective mode=adaptive, effort=low."));
        let wire = encode_request(&pair, &with_wire(&refuses_pair)).unwrap();
        assert_eq!(wire["thinking"], json!({"type":"adaptive"}), "{pair}");
        assert_eq!(wire["output_config"], json!({"effort":"low"}), "{pair}");
    }
    // A host without the fact gets a manual budget and its effort as sent.
    let manual = json!({"model":"fixture-model","input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"manual","budgetTokens":2048,"effort":"low"}});
    let wire = encode_request(&manual, &with_wire(&takes_pair)).unwrap();
    assert_eq!(
        wire["thinking"],
        json!({"type":"enabled","budget_tokens":2048})
    );
    assert_eq!(wire["output_config"], json!({"effort":"low"}));
    assert!(analyze(&manual, &takes_pair).degradations.is_empty());
    // A budget alone stays a manual budget, unreported.
    let budget = json!({"model":"fixture-model","input":"hello","maxOutputTokens":6000,"reasoning":{"mode":"manual","budgetTokens":2048}});
    let wire = encode_request(&budget, &with_wire(&refuses_pair)).unwrap();
    assert_eq!(
        wire["thinking"],
        json!({"type":"enabled","budget_tokens":2048})
    );
    assert!(wire.get("output_config").is_none());
    assert!(analyze(&budget, &refuses_pair).degradations.is_empty());
}

#[test]
fn a_raw_anthropic_output_config_is_sent_as_the_caller_wrote_it() {
    let policy = policy("anthropic.messages");
    let request = |config: &Value| {
        json!({"model":"invented","input":"hi","maxOutputTokens":64,
            "providerOptions":{"anthropic":{"outputConfig":config}}})
    };
    for config in [
        json!({"format":{"type":"json_schema","schema":{"type":"object"}},"effort":"high"}),
        json!({"effort":"high"}),
    ] {
        let body = encode_request(&request(&config), &policy).unwrap();
        assert_eq!(body["output_config"], config);
    }
    assert!(encode_request(&request(&json!("high")), &policy).is_err());
}

#[test]
fn computer_screenshot_uses_the_responses_wire_source_carriers() {
    for (source, expected) in [
        (
            json!({"type":"url","url":"https://example.invalid/screenshot.png"}),
            json!({"type":"computer_screenshot","image_url":"https://example.invalid/screenshot.png"}),
        ),
        (
            json!({"type":"file_id","fileId":"fixture-upload"}),
            json!({"type":"computer_screenshot","file_id":"fixture-upload"}),
        ),
        (
            json!({"type":"base64","mediaType":"image/png","data":"AQID"}),
            json!({"type":"computer_screenshot","image_url":"data:image/png;base64,AQID"}),
        ),
    ] {
        let request = json!({"model":"invented","input":[{"type":"computer_call_output","callId":"fixture-call","output":{"source":source}}]});
        let request = tokedex_core::ir::CanonicalResponseRequest::from_value(request).unwrap();
        let wire = encode_request(
            &serde_json::to_value(request).unwrap(),
            &policy("openai.responses"),
        )
        .unwrap();
        assert_eq!(wire["input"][0]["output"], expected);
        assert_eq!(wire["input"][0]["call_id"], "fixture-call");
    }
}

#[test]
fn responses_sampling_uses_native_logprob_and_stream_control_carriers() {
    let request=tokedex_core::ir::CanonicalResponseRequest::from_value(json!({"model":"invented","input":"hello","candidateCount":1,"logprobs":{"enabled":true,"topLogprobs":3},"include":["reasoning.encrypted_content"],"streamOptions":{"includeObfuscation":false}})).unwrap();
    let wire = encode_request(
        &serde_json::to_value(request).unwrap(),
        &policy("openai.responses"),
    )
    .unwrap();
    assert_eq!(wire["top_logprobs"], 3);
    assert_eq!(
        wire["include"],
        json!([
            "reasoning.encrypted_content",
            "message.output_text.logprobs"
        ])
    );
    assert_eq!(wire["stream_options"], json!({"include_obfuscation":false}));
    for absent in [
        "candidate_count",
        "candidateCount",
        "logprobs",
        "streamOptions",
    ] {
        assert!(wire.get(absent).is_none());
    }
    for invalid in [
        json!({"candidateCount":2}),
        json!({"logprobs":{"enabled":false},"include":["message.output_text.logprobs"]}),
    ] {
        let mut request = json!({"model":"invented","input":"hello"});
        request
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        assert!(encode_request(&request, &policy("openai.responses")).is_err());
    }
}

#[test]
fn responses_configured_tools_flatten_config_and_keep_schema_and_header_keys() {
    let request = tokedex_core::ir::CanonicalResponseRequest::from_value(json!({
        "model":"invented", "input":"hello", "tools":[
            {"type":"namespace","config":{"name":"fixture_tools","tools":[
                {"type":"function","name":"lookup","parameters":{"type":"object","properties":{"camelKey":{"type":"string"}}}}
            ]}},
            {"type":"mcp","serverLabel":"fixture_mcp","serverUrl":"https://example.invalid/mcp"}
        ]
    })).unwrap();
    let mut request = serde_json::to_value(request).unwrap();
    // The egress encoder sees resolved credentials; public admission separately enforces custody.
    request["tools"][1]["headers"] = json!({"X-Original-Case":"obvious-fixture-key"});
    let wire = encode_request(&request, &policy("openai.responses")).unwrap();
    assert_eq!(wire["tools"][0]["name"], "fixture_tools");
    assert!(wire["tools"][0].get("config").is_none());
    assert_eq!(
        wire["tools"][0]["tools"][0]["parameters"]["properties"]["camelKey"]["type"],
        "string"
    );
    assert_eq!(
        wire["tools"][1]["headers"],
        json!({"X-Original-Case":"obvious-fixture-key"})
    );
    assert_eq!(
        wire["tools"][1]["server_url"],
        "https://example.invalid/mcp"
    );
    request["tools"][0]["config"]["type"] = json!("function");
    assert!(encode_request(&request, &policy("openai.responses")).is_err());
}

#[test]
fn gateway_responses_replays_public_ids_and_envelopes_without_synthetic_ids() {
    let summary = json!([{"type":"summary_text","text":"tool plan"}]);
    let reference = json!({"type":"item_reference","id":"rs_xai_fixture"});
    let request = json!({"model":"fixture","input":[
        {"type":"reasoning","id":"rs_xai_fixture","idSource":"provider","content":[],"summary":summary},
        {"type":"reasoning","id":"local-id","idSource":"router","content":[],"summary":[],
         "providerState":[{"type":"xai.reasoning","encryptedContent":"fixture"}]},
        reference
    ]});
    let body = encode_gateway_request(&request, &policy("openai.responses")).unwrap();
    assert_eq!(
        body["input"],
        json!([
            {"type":"reasoning","id":"rs_xai_fixture","content":[],"summary":summary},
            {"type":"reasoning","content":[],"summary":[],"encrypted_content":"tokedex.xai-reasoning.v1:fixture"},
            reference
        ])
    );
}

#[test]
fn responses_controls_preserve_opaque_json_and_refuse_foreign_reasoning() {
    let request = tokedex_core::ir::CanonicalResponseRequest::from_value(json!({
        "model":"invented","input":"hello","conversation":{"id":"fixture-conversation"},
        "prompt":{"id":"fixture-prompt","variables":{"camelKey":{"maxOutputTokens":3}}},
        "contextManagement":[{"type":"compaction","customKey":{"maxOutputTokens":4}}],
        "maxToolCalls":2,"modalities":["text","audio"],"audio":{"voice":"alloy","format":"wav"},
        "reasoning":{"mode":"standard","effort":"high","context":"current_turn"}
    }))
    .unwrap();
    let request = serde_json::to_value(request).unwrap();
    let wire = encode_request(&request, &policy("openai.responses")).unwrap();
    assert_eq!(wire["prompt"]["variables"], request["prompt"]["variables"]);
    assert_eq!(wire["context_management"], request["contextManagement"]);
    assert_eq!(wire["conversation"], request["conversation"]);
    assert_eq!(wire["max_tool_calls"], 2);
    assert_eq!(wire["modalities"], request["modalities"]);
    assert_eq!(wire["audio"], request["audio"]);
    assert_eq!(wire["reasoning"], request["reasoning"]);
    for reasoning in [
        json!({"budgetTokens":1000}),
        json!({"includeThoughts":true}),
        json!({"mode":"manual"}),
    ] {
        let mut request = request.clone();
        request["reasoning"] = reasoning;
        assert!(encode_request(&request, &policy("openai.responses")).is_err());
    }
    let mut request = request;
    request["reasoning"] = json!({"effort":"high","display":"omitted"});
    assert_eq!(
        encode_request(&request, &policy("openai.responses")).unwrap()["reasoning"],
        json!({"effort":"high"})
    );
}

#[test]
fn google_thinking_case_and_thought_inclusion_follow_the_operation_contract() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let row = catalogue.facts()["google"]["thinkingLevels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row[1].as_array().is_some_and(|levels| !levels.is_empty()))
        .unwrap();
    let model = row[0].as_str().unwrap();
    let effort = row[1][0].clone();
    let mut policy = policy("google.generate-content");
    policy.model = model.into();
    let request = json!({"model":model,"input":"hello","reasoning":{"effort":effort,"includeThoughts":false}});
    let v1 = encode_request(&request, &policy).unwrap();
    assert_eq!(
        v1["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        json!(effort.as_str().unwrap().to_ascii_uppercase())
    );
    assert_eq!(
        v1["generationConfig"]["thinkingConfig"]["includeThoughts"],
        false
    );
    policy.request_contract_id = Some("google.generate-content.request.v2".into());
    let v2 = encode_request(&request, &policy).unwrap();
    assert_eq!(
        v2["generationConfig"]["thinkingConfig"],
        json!({"thinkingLevel":effort,"includeThoughts":false})
    );
    let disabled = encode_request(
        &json!({"model":model,"input":"hello","reasoning":{"effort":"none"}}),
        &policy,
    )
    .unwrap();
    assert_eq!(
        disabled["generationConfig"]["thinkingConfig"],
        json!({"thinkingLevel":effort,"includeThoughts":false})
    );
    let disabled = tokedex_core::ir::CanonicalResponseRequest::from_value(
        json!({"model":model,"input":"hello","reasoning":{"effort":"none"}}),
    )
    .unwrap();
    let report = tokedex_codecs::canonical::analyze_native_request(
        "google",
        "google.generate-content",
        &disabled,
    )
    .unwrap();
    assert_eq!(report.fidelity, tokedex_core::ir::Fidelity::LossyTransform);
    assert!(report.issues.iter().any(|issue| issue.code.as_deref()
        == Some("provider.fidelity.google.reasoning_effort_none_approximated")));
    let client = tokedex_codecs::canonical::native_client(
        "google",
        "google",
        "google.generate-content",
        "https://example.invalid",
        None,
        None,
    )
    .unwrap();
    let report = client.analyze.unwrap()(&request).unwrap();
    assert_eq!(report.fidelity, tokedex_core::ir::Fidelity::Native);
}

#[test]
fn xai_stateless_reasoning_replays_summary_without_an_unresolvable_native_id() {
    let mut policy = policy("openai.responses");
    policy.provider = "xai".into();
    for state in [
        None,
        Some(json!([{"type":"openai.reasoning","itemId":"rs_xai_fixture"}])),
    ] {
        let mut item = json!({"type":"reasoning","id":"rs_xai_fixture","idSource":"provider","assistantMessageId":"am_fixture","summary":[{"type":"summary_text","text":"Summary retained."}],"content":[]});
        if let Some(state) = state {
            item["providerState"] = state;
        }
        let request = tokedex_core::ir::CanonicalResponseRequest::from_value(
            json!({"model":"invented","input":[item]}),
        )
        .unwrap();
        let wire = encode_request(&serde_json::to_value(request).unwrap(), &policy).unwrap();
        assert_eq!(
            wire["input"][0],
            json!({"type":"reasoning","summary":[{"type":"summary_text","text":"Summary retained."}]})
        );
    }
}

#[test]
fn messages_tool_strictness_reaches_the_native_declaration_without_a_default() {
    for strict in [None, Some(false), Some(true)] {
        let mut tool = json!({"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}});
        if let Some(strict) = strict {
            tool["strict"] = json!(strict);
        }
        let wire = encode_request(
            &json!({"model":"invented","input":"hello","tools":[tool]}),
            &policy("anthropic.messages"),
        )
        .unwrap();
        assert_eq!(
            wire["tools"][0].get("strict").and_then(Value::as_bool),
            strict
        );
    }
}

// Mistral's Chat Completions sends reasoning as `thinking` chunks in the
// assistant content and refuses fields its schema does not name.
fn mistral() -> NativePolicy {
    NativePolicy {
        provider: "mistral".into(),
        model: "host-model".into(),
        max_output_tokens: None,
        chat_wire: chat_wire_host("mistral").unwrap(),
        ..policy("openai.chat-completions")
    }
}

fn think(texts: &[&str]) -> Value {
    json!({"type":"thinking","thinking":texts.iter().map(|text| json!({"type":"text","text":text})).collect::<Vec<_>>()})
}

fn text(value: &str) -> Value {
    json!({"type":"text","text":value})
}

fn call(arguments: Value) -> Value {
    json!({"id":"call_1","type":"function","function":{"name":"lookup","arguments":arguments}})
}

fn completion(message: Value, policy: &NativePolicy, finish: &str) -> Result<Value, String> {
    let mut message = message;
    message["role"] = json!("assistant");
    decode_response(
        &json!({"id":"cmpl-1","model":"host-model","choices":[{"index":0,"message":message,"finish_reason":finish}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}),
        policy,
        "public",
    )
    .map_err(|error| error.to_string())
}

fn streamed(deltas: &[Value], finish: &str) -> Result<Value, String> {
    let mut decoder = NativeStreamDecoder::new(mistral(), "public".into());
    for (index, delta) in deltas.iter().enumerate() {
        let reason = if index == deltas.len() - 1 {
            json!(finish)
        } else {
            Value::Null
        };
        decoder
            .push(&json!({"id":"cmpl-1","choices":[{"index":0,"delta":delta,"finish_reason":reason}]}))
            .map_err(|error| error.to_string())?;
    }
    let (_, response) = decoder.finish().map_err(|error| error.to_string())?;
    Ok(response)
}

fn lanes(response: &Value) -> Vec<Vec<String>> {
    response["output"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let mut lane = vec![item["type"].as_str().unwrap().to_owned()];
            if matches!(item["type"].as_str(), Some("reasoning" | "message")) {
                lane.extend(
                    item["content"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|part| part["text"].as_str().unwrap().to_owned()),
                );
            }
            lane
        })
        .collect()
}

fn mistral_body(request: Value) -> Result<Value, String> {
    let mut request = request;
    request["model"] = json!("public");
    if request.get("input").is_none() {
        request["input"] = json!("Hi");
    }
    encode_request(&request, &mistral()).map_err(|error| error.to_string())
}

#[test]
fn mistral_chunk_lists_decode_to_one_item_per_lane_run_in_order() {
    let decoded = |content: Value| {
        lanes(&completion(json!({"content":content}), &mistral(), "stop").unwrap())
    };
    assert_eq!(
        decoded(json!([
            think(&["Weigh ", "both."]),
            text("First."),
            think(&["Then"]),
            text("Sec"),
            text("ond.")
        ])),
        [
            vec!["reasoning", "Weigh both."],
            vec!["message", "First."],
            vec!["reasoning", "Then"],
            vec!["message", "Second."]
        ]
    );
    assert_eq!(
        decoded(json!([text("Lead."), think(&["After"])])),
        [vec!["message", "Lead."], vec!["reasoning", "After"]]
    );
    assert_eq!(
        decoded(json!([think(&["a"]), think(&["b"]), text("c")])),
        [vec!["reasoning", "ab"], vec!["message", "c"]]
    );
    assert_eq!(
        decoded(json!([text("a"), {"type":"thinking","thinking":[],"closed":true}, text("b")])),
        [vec!["message", "ab"]]
    );
    assert_eq!(
        decoded(json!([think(&[""]), text("b")])),
        [vec!["message", "b"]]
    );
    assert_eq!(decoded(json!("Plain.")), [vec!["message", "Plain."]]);
    assert_eq!(decoded(json!("")), [vec!["message", ""]]);
    let response = completion(
        json!({"content":[think(&["t"]), text("a")]}),
        &mistral(),
        "stop",
    )
    .unwrap();
    assert_eq!(response["usage"]["inputTokens"], 2);
    assert_eq!(response["usage"]["outputTokens"], 3);
}

#[test]
fn mistral_chunk_list_reads_the_same_buffered_and_streamed() {
    for content in [
        json!([think(&["a"]), think(&["b"]), text("c")]),
        json!([text("a"), {"type":"thinking","thinking":[]}, text("b")]),
        json!([think(&[""]), text("b")]),
        json!([
            think(&["x", ""]),
            text(""),
            think(&["y"]),
            text("p"),
            think(&[""]),
            text("q"),
            think(&["z"])
        ]),
        json!([text("lead"), think(&["mid", "dle"]), text("tail")]),
    ] {
        let buffered = lanes(&completion(json!({"content":content}), &mistral(), "stop").unwrap());
        let parts = content.as_array().unwrap();
        for deltas in [
            vec![json!({"content":content})],
            parts.iter().map(|part| json!({"content":[part]})).collect(),
        ] {
            assert_eq!(
                lanes(&streamed(&deltas, "stop").unwrap()),
                buffered,
                "{deltas:?}"
            );
        }
    }
}

#[test]
fn mistral_stream_splits_reasoning_from_text_across_the_list_to_string_switch() {
    let response = streamed(
        &[
            json!({"role":"assistant","content":[{"type":"thinking","thinking":[{"type":"text","text":"Weigh "}],"closed":false}]}),
            json!({"content":[think(&["bo", "th."])]}),
            json!({"content":[{"type":"thinking","thinking":[],"closed":true}, text("Ans")]}),
            json!({"content":"wer."}),
            json!({"content":""}),
        ],
        "stop",
    )
    .unwrap();
    assert_eq!(
        lanes(&response),
        [vec!["reasoning", "Weigh both."], vec!["message", "Answer."]]
    );
    assert_eq!(response["status"], "completed");
}

#[test]
fn mistral_tool_turn_keeps_its_content_and_reads_object_arguments_as_json() {
    for (content, expected) in [
        (None, vec![vec!["function_call"]]),
        (Some(Value::Null), vec![vec!["function_call"]]),
        (Some(json!([])), vec![vec!["function_call"]]),
        (
            Some(json!([think(&["Need lookup"])])),
            vec![vec!["reasoning", "Need lookup"], vec!["function_call"]],
        ),
    ] {
        let mut message = json!({"tool_calls":[call(json!({"key":"value","n":2}))]});
        if let Some(content) = content {
            message["content"] = content;
        }
        let response = completion(message, &mistral(), "tool_calls").unwrap();
        assert_eq!(lanes(&response), expected);
        assert_eq!(
            response["output"].as_array().unwrap().last().unwrap()["arguments"],
            "{\"key\":\"value\",\"n\":2}"
        );
    }
    let as_string = completion(
        json!({"content":null,"tool_calls":[call(json!("{\"key\":\"value\"}"))]}),
        &mistral(),
        "tool_calls",
    )
    .unwrap();
    assert_eq!(as_string["output"][0]["arguments"], "{\"key\":\"value\"}");
    let mut opened = call(json!({"key":"value"}));
    opened["index"] = json!(0);
    let response = streamed(
        &[
            json!({"role":"assistant","content":[think(&["Need lookup"])]}),
            json!({"content":null,"tool_calls":[opened]}),
        ],
        "tool_calls",
    )
    .unwrap();
    assert_eq!(
        lanes(&response),
        [vec!["reasoning", "Need lookup"], vec!["function_call"]]
    );
    assert_eq!(response["output"][1]["arguments"], "{\"key\":\"value\"}");
}

#[test]
fn mistral_refuses_unknown_malformed_built_in_tool_and_signed_chunks() {
    for (content, pattern) in [
        (
            json!([{"type":"image_url","image_url":"https://example.test/a.png"}]),
            "unsupported Mistral content chunk \"image_url\"",
        ),
        (
            json!([{"type":"future_chunk","text":"lost"}]),
            "unsupported Mistral content chunk \"future_chunk\"",
        ),
        (
            json!([{"text":"untyped"}]),
            "unsupported Mistral content chunk undefined",
        ),
        (json!(["bare string"]), "[0]: expected object"),
        (json!([{"type":"text"}]), ".text: expected string"),
        (json!([{"type":"text","text":7}]), ".text: expected string"),
        (
            json!([{"type":"thinking","thinking":"flat"}]),
            ".thinking: expected a chunk list",
        ),
        (
            json!([{"type":"thinking"}]),
            ".thinking: expected a chunk list",
        ),
        (
            json!([{"type":"thinking","thinking":[],"closed":"yes"}]),
            ".closed: expected a boolean",
        ),
        (
            json!([think(&["ok"]), {"type":"thinking","thinking":[{"type":"reference","reference_ids":[1]}]}]),
            "[1].thinking[0].type: a reference chunk comes from a Mistral built-in tool",
        ),
        (
            json!([{"type":"thinking","thinking":[{"type":"tool_reference","tool":"web_search"}]}]),
            "a tool_reference chunk comes from a Mistral built-in tool",
        ),
        (
            json!([{"type":"thinking","thinking":[{"type":"image_url"}]}]),
            "unsupported Mistral thinking chunk \"image_url\"",
        ),
        (
            json!([{"type":"thinking","thinking":[{"type":"text","text":"t"}],"signature":"sig-abc"}, text("a")]),
            "[0].signature: a signed Mistral thinking chunk cannot be replayed",
        ),
    ] {
        let buffered = completion(json!({"content":content}), &mistral(), "stop").unwrap_err();
        assert!(buffered.contains(pattern), "{buffered} lacks {pattern}");
        let stream = streamed(&[json!({"content":content})], "stop").unwrap_err();
        assert!(stream.contains(pattern), "{stream} lacks {pattern}");
    }
}

#[test]
fn mistral_notes_a_chunk_member_nobody_has_named() {
    for (chunk, path) in [
        (json!({"type":"text","text":"ok","extra":true}), "extra"),
        (json!({"type":"thinking","thinking":[],"extra":1}), "extra"),
        (
            json!({"type":"thinking","thinking":[{"type":"text","text":"a","extra":1}]}),
            "thinking[*].extra",
        ),
    ] {
        for response in [
            completion(json!({"content":[chunk]}), &mistral(), "stop").unwrap(),
            streamed(&[json!({"content":[chunk]})], "stop").unwrap(),
        ] {
            assert_eq!(
                response["extensions"]["tokedex.answer"],
                json!({"unknown_members":[format!("$.choices[*].message.content[*].{path}")]})
            );
        }
    }
}

#[test]
fn mistral_reads_a_null_or_empty_signature_as_none() {
    for signature in [Value::Null, json!("")] {
        let content = json!([{"type":"thinking","thinking":[{"type":"text","text":"t"}],"signature":signature,"closed":true}, text("a")]);
        assert_eq!(
            lanes(&completion(json!({"content":content}), &mistral(), "stop").unwrap()),
            [vec!["reasoning", "t"], vec!["message", "a"]]
        );
    }
}

#[test]
fn mistral_refuses_logprobs_refusals_and_malformed_arguments() {
    let logprobs = json!({"content":[{"token":"a","logprob":-0.1,"bytes":[97]}]});
    let raw = |message: Value, logprobs: Value| {
        decode_response(
            &json!({"id":"cmpl-1","choices":[{"index":0,"message":message,"logprobs":logprobs,"finish_reason":"stop"}]}),
            &mistral(),
            "public",
        )
        .map_err(|error| error.to_string())
    };
    assert!(
        raw(
            json!({"content":[think(&["t"]), text("a")]}),
            logprobs.clone()
        )
        .unwrap_err()
        .contains("logprobs beside Mistral content chunks")
    );
    assert!(
        raw(json!({"content":[text("a")],"refusal":"no"}), Value::Null)
            .unwrap_err()
            .contains("Mistral content chunks carry no refusal")
    );
    assert!(
        streamed(
            &[json!({"content":[think(&["t"]), text("a")],"refusal":"no"})],
            "stop"
        )
        .unwrap_err()
        .contains("delta.refusal: Mistral content chunks carry no refusal")
    );
    for deltas in [
        [
            json!({"content":[think(&["t"]), text("a")]}),
            json!({"refusal":"no"}),
        ],
        [
            json!({"refusal":"no"}),
            json!({"content":[think(&["t"]), text("a")]}),
        ],
    ] {
        assert!(
            streamed(&deltas, "stop")
                .unwrap_err()
                .contains("delta.refusal: Mistral content chunks carry no refusal")
        );
    }
    assert_eq!(
        streamed(&[json!({"refusal":"no"}), json!({"content":"a"})], "stop").unwrap()["status"],
        "completed"
    );
    assert_eq!(
        streamed(
            &[json!({"content":[think(&["t"]), text("a")],"refusal":null})],
            "stop"
        )
        .unwrap()["status"],
        "completed"
    );
    assert_eq!(
        raw(json!({"content":"a"}), logprobs).unwrap()["output"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for arguments in [json!(["a"]), json!(3), json!(true), Value::Null] {
        let buffered = completion(
            json!({"content":null,"tool_calls":[call(arguments.clone())]}),
            &mistral(),
            "tool_calls",
        )
        .unwrap_err();
        assert!(
            buffered.contains("tool_calls[0].function.arguments: expected a string or an object"),
            "{buffered}"
        );
        let mut delta = call(arguments);
        delta["index"] = json!(0);
        let stream = streamed(
            &[json!({"content":null,"tool_calls":[delta]})],
            "tool_calls",
        )
        .unwrap_err();
        assert!(
            stream.contains("function.arguments: expected a string or an object"),
            "{stream}"
        );
    }
}

#[test]
fn mistral_streams_object_arguments_only_as_a_calls_whole_arguments() {
    let fragment =
        |arguments: Value| json!({"tool_calls":[{"index":0,"function":{"arguments":arguments}}]});
    let opened = json!({"content":null,"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup"}}]});
    for later in [
        [
            fragment(json!("{\"key\":")),
            fragment(json!({"key":"value"})),
        ],
        [fragment(json!({"key":"value"})), fragment(json!("}"))],
        [fragment(json!({"key":"value"})), fragment(json!({"n":2}))],
    ] {
        let error = streamed(
            &[opened.clone(), later[0].clone(), later[1].clone()],
            "tool_calls",
        )
        .unwrap_err();
        assert!(
            error.contains("object arguments must carry the whole call in one delta"),
            "{error}"
        );
    }
    let response = streamed(
        &[
            opened,
            fragment(json!("")),
            fragment(json!({"key":"value"})),
        ],
        "tool_calls",
    )
    .unwrap();
    assert_eq!(response["output"][0]["arguments"], "{\"key\":\"value\"}");
}

#[test]
fn mistral_ends_model_length_and_error_turns_on_mistral_only() {
    let cut = completion(json!({"content":"cut"}), &mistral(), "model_length").unwrap();
    assert_eq!(
        (&cut["termination"], &cut["status"]),
        (
            &json!({"reason":"length","nativeReason":"model_length"}),
            &json!("incomplete")
        )
    );
    // A failed turn is an upstream error a Group may retry, not a response.
    let failed = completion(json!({"content":"partial"}), &mistral(), "error").unwrap_err();
    assert!(
        failed.contains("upstream ended the turn with an error"),
        "{failed}"
    );
    let generic = completion(
        json!({"content":"partial"}),
        &policy("openai.chat-completions"),
        "error",
    )
    .unwrap();
    assert_eq!(generic["status"], "completed");
    assert_ne!(generic["termination"]["reason"], "error");
    let streamed_error = streamed(&[json!({"content":"partial"})], "error").unwrap_err();
    assert!(
        streamed_error.contains("upstream ended the turn with an error"),
        "{streamed_error}"
    );
    let streamed_cut = streamed(&[json!({"content":"cut"})], "model_length").unwrap();
    assert_eq!(
        (
            &streamed_cut["termination"]["reason"],
            &streamed_cut["status"]
        ),
        (&json!("length"), &json!("incomplete"))
    );
}

#[test]
fn mistral_conventions_stay_off_other_hosts() {
    let other = policy("openai.chat-completions");
    let response = completion(
        json!({"content":null,"tool_calls":[call(json!({"key":"value"}))]}),
        &other,
        "tool_calls",
    )
    .unwrap();
    assert_eq!(response["output"][0]["arguments"], json!({"key":"value"}));
    // A policy merely named mistral, without its reviewed host's flag, reads the generic wire.
    let named = NativePolicy {
        provider: "mistral".into(),
        ..other.clone()
    };
    // The generic Chat decoder reads no Mistral lanes from a chunk list.
    let generic = completion(
        json!({"content":[think(&["t"]), text("a")]}),
        &named,
        "stop",
    );
    assert!(!generic.is_ok_and(|response| {
        response["output"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "reasoning")
    }));
    for provider in ["siliconflow", "mistral"] {
        let body = encode_request(
            &json!({"model":"public","instructions":"Be brief.","input":"Hi","seed":7,"stream":true,"streamOptions":{"includeUsage":true}}),
            &NativePolicy { provider: provider.into(), ..other.clone() },
        )
        .unwrap();
        assert_eq!(body["messages"][0]["role"], "developer");
        assert_eq!(body["seed"], 7);
        assert_eq!(body["stream_options"], json!({"include_usage":true}));
    }
}

#[test]
fn a_generic_client_merely_named_mistral_gets_the_generic_wire() {
    let client = |name: &str, host: &str| {
        tokedex_codecs::canonical::native_client(
            name,
            host,
            "openai.chat-completions",
            "https://compatible.test/v1",
            None,
            None,
        )
        .unwrap()
    };
    let request = json!({"model":"host-model","instructions":"Be brief.","input":"Hi","seed":1});
    let named = client("mistral", "openai-compatible");
    let other = client("compatible-fixture", "openai-compatible");
    let body = (named.encode)(&request).unwrap();
    assert_eq!(body, (other.encode)(&request).unwrap());
    assert_eq!(body["messages"][0]["role"], "developer");
    assert_eq!(body["seed"], 1);
    assert!(body.get("random_seed").is_none());
    assert!(named.stream_usage_option);
    let chunks = json!({"id":"c","model":"m","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":[think(&["t"]), text("a")]}}]});
    assert!(
        !(named.decode)(&chunks, "host-model").is_ok_and(|response| response["output"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "reasoning"))
    );
    // The reviewed host row, under any client name, is what selects Mistral's wire.
    let reviewed = client("own-mistral", "mistral");
    assert!(!reviewed.stream_usage_option);
    assert_eq!((reviewed.encode)(&request).unwrap()["random_seed"], 1);
    assert_eq!(
        (reviewed.decode)(&chunks, "host-model").unwrap()["output"][0]["type"],
        "reasoning"
    );
}

#[test]
fn mistral_writes_system_messages_random_seed_max_tokens_and_no_stream_options() {
    assert_eq!(
        mistral_body(json!({"instructions":"Be brief."})).unwrap()["messages"],
        json!([{"role":"system","content":"Be brief."},{"role":"user","content":"Hi"}])
    );
    assert_eq!(
        mistral_body(json!({"input":[
            {"type":"message","role":"developer","content":"Rule one."},
            {"type":"message","role":"system","content":[{"type":"input_text","text":"Rule two."}]},
            {"type":"message","role":"user","content":"Hi"}
        ]}))
        .unwrap()["messages"],
        json!([{"role":"system","content":"Rule one."},{"role":"system","content":[{"type":"text","text":"Rule two."}]},{"role":"user","content":"Hi"}])
    );
    let body = mistral_body(json!({"seed":7,"maxOutputTokens":20,"stream":true,"streamOptions":{"includeUsage":true},"reasoning":{"effort":"high"}})).unwrap();
    assert_eq!(body["max_tokens"], 20);
    assert_eq!(body["random_seed"], 7);
    assert_eq!(body["reasoning_effort"], "high");
    for absent in ["seed", "stream_options", "max_completion_tokens"] {
        assert!(body.get(absent).is_none(), "{absent} in {body}");
    }
}

#[test]
fn mistral_replays_reasoning_as_a_thinking_chunk_ahead_of_the_text() {
    let messages = mistral_body(json!({"input":[
        {"type":"message","role":"user","content":"Look up the value"},
        {"type":"reasoning","assistantMessageId":"a1","content":[{"type":"reasoning_text","text":"Need "},{"type":"reasoning_text","text":"lookup"}],"summary":[]},
        {"type":"function_call","assistantMessageId":"a1","callId":"call_1","callIdSource":"provider","name":"lookup","arguments":"{\"key\":\"value\"}"},
        {"type":"function_call_output","callId":"call_1","output":"found"},
        {"type":"reasoning","assistantMessageId":"a2","content":[{"type":"reasoning_text","text":"Got it"}],"summary":[]},
        {"type":"message","role":"assistant","assistantMessageId":"a2","content":[{"type":"output_text","text":"It is ","annotations":[]},{"type":"output_text","text":"found.","annotations":[]}]},
        {"type":"message","role":"assistant","assistantMessageId":"a3","content":[{"type":"output_text","text":"Plain turn.","annotations":[]}]},
        {"type":"message","role":"user","content":"Again"}
    ]}))
    .unwrap()["messages"]
        .clone();
    assert_eq!(
        messages,
        json!([
            {"role":"user","content":"Look up the value"},
            {"role":"assistant","content":[{"type":"thinking","thinking":[{"type":"text","text":"Need lookup"}]}],"tool_calls":[{"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"value\"}"}}]},
            {"role":"tool","tool_call_id":"call_1","content":"found"},
            {"role":"assistant","content":[{"type":"thinking","thinking":[{"type":"text","text":"Got it"}]},{"type":"text","text":"It is found."}]},
            {"role":"assistant","content":"Plain turn."},
            {"role":"user","content":"Again"}
        ])
    );
    assert!(!messages.to_string().contains("reasoning"));
}

#[test]
fn mistral_keeps_an_empty_assistant_text_and_an_absent_one_as_null() {
    let user = json!({"type":"message","role":"user","content":"Hi"});
    let fn_call = json!({"type":"function_call","assistantMessageId":"a1","callId":"call_1","callIdSource":"provider","name":"lookup","arguments":"{}"});
    let empty = json!({"type":"message","role":"assistant","assistantMessageId":"a1","content":[{"type":"output_text","text":"","annotations":[]}]});
    assert_eq!(
        mistral_body(json!({"input":[user, empty, fn_call]})).unwrap()["messages"][1]["content"],
        ""
    );
    assert!(
        mistral_body(json!({"input":[user, fn_call]})).unwrap()["messages"][1]["content"].is_null()
    );
}

#[test]
fn mistral_refuses_what_its_request_schema_has_no_field_for() {
    for (request, expected) in [
        (json!({"user":"end-user-1"}), "$.user: end-user identifier"),
        (json!({"logitBias":{"42":5}}), "$.logitBias: logit bias"),
        (
            json!({"providerOptions":{"other":{"mistral":{"safe_prompt":true,"store_hint":1}}}}),
            "$.providerOptions.other.mistral.store_hint: request field store_hint",
        ),
        (
            json!({"input":[{"type":"message","role":"assistant","assistantMessageId":"a1","content":[{"type":"refusal","refusal":"No."}]}]}),
            "$.input[0].content: assistant refusal",
        ),
        (
            json!({"input":[{"type":"function_call","assistantMessageId":"a1","callId":"call_1","callIdSource":"provider","name":"lookup","arguments":"{}","providerState":[{"type":"google.thought_signature","signature":"c2ln","encoding":"base64"}]}]}),
            "$.input[0]: function call metadata/replay state",
        ),
        (
            json!({"providerOptions":{"openai":{"verbosity":"low"}}}),
            "$: request field verbosity",
        ),
    ] {
        let error = mistral_body(request).unwrap_err();
        assert!(error.contains(expected), "{error} lacks {expected}");
    }
    assert_eq!(
        mistral_body(json!({"providerOptions":{"other":{"mistral":{"safe_prompt":true}}}}))
            .unwrap()["safe_prompt"],
        true
    );
}

#[test]
fn mistral_ends_reasoning_incomplete_when_its_latest_thinking_chunk_was_left_open() {
    let open = |text: &str| json!({"type":"thinking","thinking":[{"type":"text","text":text}],"closed":false});
    let closing = |closed: bool| json!({"type":"thinking","thinking":[],"closed":closed});
    let statuses = |response: &Value| {
        response["output"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                format!(
                    "{}:{}",
                    item["type"].as_str().unwrap(),
                    item["status"].as_str().unwrap()
                )
            })
            .collect::<Vec<_>>()
    };
    let closed_d = json!({"type":"thinking","thinking":[{"type":"text","text":"d"}],"closed":true});
    for (content, expected) in [
        (
            vec![think(&["a"]), open("b"), text("c"), closed_d],
            vec![
                "reasoning:incomplete",
                "message:completed",
                "reasoning:completed",
            ],
        ),
        // An empty closing chunk closes the reasoning before it; an empty open one reopens nothing.
        (
            vec![open("a"), closing(true), text("c")],
            vec!["reasoning:completed", "message:completed"],
        ),
        (
            vec![think(&["a"]), closing(false)],
            vec!["reasoning:incomplete"],
        ),
        (
            vec![text("a"), closing(false), text("b")],
            vec!["message:completed"],
        ),
        (vec![open("a")], vec!["reasoning:incomplete"]),
    ] {
        let buffered = completion(json!({"content":content}), &mistral(), "stop").unwrap();
        assert_eq!(statuses(&buffered), expected, "{content:?}");
        let deltas: Vec<Value> = content
            .iter()
            .map(|part| json!({"content":[part]}))
            .collect();
        assert_eq!(
            statuses(&streamed(&deltas, "stop").unwrap()),
            expected,
            "{content:?}"
        );
    }
    // Open chunks stay one reasoning run; a closing chunk beside the first text ends it.
    let switched = streamed(
        &[
            json!({"content":[open("a")]}),
            json!({"content":[open("b")]}),
            json!({"content":[closing(true), text("c")]}),
            json!({"content":"d"}),
        ],
        "stop",
    )
    .unwrap();
    assert_eq!(
        statuses(&switched),
        ["reasoning:completed", "message:completed"]
    );
    // A stream that ends while thinking is still open leaves the reasoning unfinished.
    let ended = streamed(
        &[
            json!({"content":[open("a")]}),
            json!({"content":[open("b")]}),
        ],
        "stop",
    )
    .unwrap();
    assert_eq!(statuses(&ended), ["reasoning:incomplete"]);
}

#[test]
fn mistral_replays_no_thinking_chunk_for_empty_reasoning() {
    let messages = mistral_body(json!({"input":[
        {"type":"message","role":"user","content":"Hi"},
        {"type":"reasoning","assistantMessageId":"a1","content":[{"type":"reasoning_text","text":" \n"}],"summary":[]},
        {"type":"message","role":"assistant","assistantMessageId":"a1","content":[{"type":"output_text","text":"Hello.","annotations":[]}]},
        {"type":"reasoning","assistantMessageId":"a2","content":[],"summary":[]},
        {"type":"function_call","assistantMessageId":"a2","callId":"call_1","callIdSource":"provider","name":"lookup","arguments":"{}"}
    ]}))
    .unwrap()["messages"]
        .clone();
    assert_eq!(
        messages,
        json!([
            {"role":"user","content":"Hi"},
            {"role":"assistant","content":"Hello."},
            {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{}"}}]}
        ])
    );
}

#[test]
fn mistral_refuses_leaving_usage_out_of_the_stream() {
    let error =
        mistral_body(json!({"stream":true,"streamOptions":{"includeUsage":false}})).unwrap_err();
    assert!(error.contains("$.streamOptions.includeUsage"), "{error}");
    assert!(mistral_body(json!({"stream":true,"streamOptions":{"includeUsage":true}})).is_ok());
    let request = tokedex_core::ir::CanonicalResponseRequest::from_value(
        json!({"model":"public","input":"Hi","stream":true,"streamOptions":{"includeUsage":false}}),
    )
    .unwrap();
    let report = tokedex_codecs::canonical::analyze_native_request(
        "mistral",
        "openai.chat-completions",
        &request,
    )
    .unwrap();
    let reasons: Vec<_> = report
        .issues
        .iter()
        .filter(|issue| issue.path == "$.streamOptions.includeUsage")
        .map(|issue| issue.reason.as_deref())
        .collect();
    assert_eq!(
        reasons,
        [Some(
            "usage on the stream without stream_options is unverified"
        )]
    );
}

/// Each Mistral behaviour on a policy, or the refusal it raises.
fn host_behaviours(policy: &NativePolicy) -> Value {
    let outcome = |result: Result<Value, String>| result.unwrap_or_else(|_| json!("refused"));
    let body = |request: Value| {
        let mut request = request;
        request["model"] = json!("public");
        if request.get("input").is_none() {
            request["input"] = json!("Hi");
        }
        encode_request(&request, policy).map_err(|error| error.to_string())
    };
    let replay = json!({"input":[
        {"type":"message","role":"user","content":"Hi"},
        {"type":"reasoning","assistantMessageId":"a1","content":[{"type":"reasoning_text","text":"thought"}],"summary":[]},
        {"type":"message","role":"assistant","assistantMessageId":"a1","content":"answer"}
    ]});
    let refusal_reasons = |request: Value| match encode_request(&request, policy) {
        Err(tokedex_core::errors::RouterError::FidelityError(error)) => json!(
            error
                .issues
                .iter()
                .map(|issue| issue.reason.clone())
                .collect::<Vec<_>>()
        ),
        Err(_) => json!("refused"),
        Ok(_) => json!([]),
    };
    let reasons = refusal_reasons(json!({"model":"public","input":"Hi","user":"end-user-1"}));
    let message =
        |parts: Value| json!({"input":[{"type":"message","role":"user","content":parts}]});
    let stream = |delta: Value, finish: &str| {
        let mut decoder = NativeStreamDecoder::new(policy.clone(), "public".into());
        decoder
            .push(&json!({"id":"cmpl-1","choices":[{"index":0,"delta":delta,"finish_reason":finish}]}))
            .map_err(|error| error.to_string())?;
        decoder
            .finish()
            .map(|(_, response)| response)
            .map_err(|error| error.to_string())
    };
    let types = |response: Value| {
        json!(
            response["output"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["type"].clone())
                .collect::<Vec<_>>()
        )
    };
    let ending = |response: Value| json!([response["status"], response["termination"]]);
    let arguments = |response: Value| {
        json!(
            response["output"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["arguments"].clone())
                .collect::<Vec<_>>()
        )
    };
    let mut streamed_call = call(json!({"key":"value"}));
    streamed_call["index"] = json!(0);
    // The decode capabilities are probed buffered and streamed: [buffered, streamed].
    json!({
        "reasoningReplayField": outcome(body(replay).map(|body| body["messages"][1].clone())),
        "instructionsRole": outcome(body(json!({"instructions":"Be brief."})).map(|body| body["messages"][0]["role"].clone())),
        "seedField": outcome(body(json!({"seed":7})).map(|body| json!(body.as_object().unwrap().keys().filter(|key| key.ends_with("seed")).collect::<Vec<_>>()))),
        "omitStreamOptions": outcome(body(json!({"stream":true,"streamOptions":{"includeUsage":true}})).map(|body| body["stream_options"].clone())),
        "stringMessageContent": [
            outcome(body(message(json!([{"type":"input_text","text":"a"},{"type":"input_text","text":"b"}]))).map(|body| body["messages"][0]["content"].clone())),
            refusal_reasons({
                let mut request = message(json!([{"type":"input_image","source":{"type":"url","url":"https://host.test/a.png"}}]));
                request["model"] = json!("public");
                request
            }),
        ],
        "thinkingChunks": [
            outcome(completion(json!({"content":[think(&["t"]), text("a")]}), policy, "stop").map(types)),
            outcome(stream(json!({"content":[think(&["t"]), text("a")]}), "stop").map(types)),
        ],
        "nativeFinishReasons": [
            outcome(completion(json!({"content":"cut"}), policy, "model_length").map(ending)),
            outcome(stream(json!({"content":"cut"}), "model_length").map(ending)),
        ],
        "objectCallArguments": [
            outcome(completion(json!({"content":null,"tool_calls":[call(json!({"key":"value"}))]}), policy, "tool_calls").map(arguments)),
            outcome(stream(json!({"content":null,"tool_calls":[streamed_call]}), "tool_calls").map(arguments)),
        ],
        "requestFields": reasons,
        "kimiToolCallIds": outcome(body(kimi_code_history()).map(|body| sent_call_ids(&body))),
    })
}

// Kimi Code sends the model's own `functions.Write:0` back as `functions_Write_0`.
fn kimi_code_history() -> Value {
    json!({"input":[
        {"type":"message","role":"user","content":"Write it, then run it."},
        {"type":"function_call","assistantMessageId":"a1","callId":"functions_Write_0","callIdSource":"provider","name":"Write","arguments":"{}"},
        {"type":"function_call","assistantMessageId":"a1","callId":"functions_Bash_1","callIdSource":"provider","name":"Bash","arguments":"{}"},
        {"type":"function_call_output","callId":"functions_Bash_1","output":"ran"},
        {"type":"function_call_output","callId":"functions_Write_0","output":"written"},
        {"type":"function_call_output","callId":"toolu_unmatched","output":"late"}
    ]})
}

fn sent_call_ids(body: &Value) -> Value {
    let mut ids = Vec::new();
    for message in body["messages"].as_array().into_iter().flatten() {
        if message["role"] == "tool" {
            ids.push(format!(
                "tool {}",
                message["tool_call_id"].as_str().unwrap_or("")
            ));
        }
        for call in message["tool_calls"].as_array().into_iter().flatten() {
            ids.push(format!("call {}", call["id"].as_str().unwrap_or("")));
        }
    }
    json!(ids)
}

#[test]
fn kimi_tool_call_ids_follow_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let sent = |bindings: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        let mut request = kimi_code_history();
        request["model"] = json!("public");
        sent_call_ids(&encode_request(&request, &policy).unwrap())
    };
    let bound = json!([{"behaviorContractId":"behavior.chat.kimi-tool-call-ids.v1","parameterBindings":[]}]);
    assert_eq!(
        sent(bound),
        json!([
            "call functions.Write:0",
            "call functions.Bash:1",
            "tool functions.Bash:1",
            "tool functions.Write:0",
            "tool toolu_unmatched"
        ])
    );
    assert_eq!(
        sent(json!([])),
        json!([
            "call functions_Write_0",
            "call functions_Bash_1",
            "tool functions_Bash_1",
            "tool functions_Write_0",
            "tool toolu_unmatched"
        ])
    );
}

#[test]
fn tool_call_format_instruction_follows_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let system = |bindings: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        let request = json!({"model":"public","instructions":"Be brief.",
            "input":[{"type":"message","role":"user","content":"Write it"}],
            "tools":[{"type":"function","name":"Write","parameters":{"type":"object"}}]});
        let body = encode_request(&request, &policy).unwrap();
        body["messages"][0]["content"].as_str().unwrap().to_owned()
    };
    let bound = json!([{"behaviorContractId":"behavior.chat.tool-call-format-instruction.v1","parameterBindings":[]}]);
    let ordinary = system(bound.clone());
    assert!(ordinary.starts_with("Be brief.\n\nTo call a function, "));
    assert!(!ordinary.contains("Markdown code fences"));
    let mut unfenced = bound;
    unfenced.as_array_mut().unwrap().push(json!({
        "behaviorContractId": "behavior.chat.unfenced-tool-calls.v1", "parameterBindings": []
    }));
    assert!(system(unfenced).contains("Markdown code fences"));
    assert_eq!(system(json!([])), "Be brief.");
}

#[test]
fn tool_only_assistant_content_follows_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let call = json!({"type":"function_call","assistantMessageId":"reply","callId":"one","callIdSource":"provider","name":"lookup","arguments":"{}"});
    let sent = |input: Value, bindings: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        encode_request(&json!({"model":"public","input":input}), &policy).unwrap()["messages"][0]
            .clone()
    };
    let mut ordinary = sent(json!([call]), json!([]));
    assert_eq!(ordinary["content"], Value::Null);
    let bound =
        json!([{"behaviorContractId":"behavior.chat.tool-message-text.v1","parameterBindings":[]}]);
    ordinary["content"] = json!("");
    assert_eq!(sent(json!([call]), bound.clone()), ordinary);
    let text = json!({"type":"message","role":"assistant","assistantMessageId":"reply","content":[{"type":"output_text","text":"Looking.","annotations":[]}]});
    assert_eq!(sent(json!([text, call]), bound)["content"], "Looking.");
}

#[test]
fn multipart_tool_prompt_follows_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let bindings =
        json!([{"behaviorContractId":"behavior.chat.tool-message-text.v1","parameterBindings":[]}]);
    let policy = NativePolicy {
        chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
        ..policy("openai.chat-completions")
    };
    let mut request = json!({"model":"public","input":[{"type":"message","role":"user","content":[
        {"type":"input_text","text":"First."},{"type":"input_text","text":"Second."}]}]});
    let content = |r: &Value| encode_request(r, &policy).unwrap()["messages"][0]["content"].clone();
    assert_eq!(
        content(&request),
        json!([{"type":"text","text":"First."},{"type":"text","text":"Second."}])
    );
    request["tools"] = json!([{"type":"function","name":"lookup","parameters":{"type":"object"}}]);
    assert_eq!(content(&request), "First.\n\nSecond.");
}

#[test]
fn the_json_tool_call_format_follows_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let bound = json!([{"behaviorContractId":"behavior.chat.json-tool-call-format-instruction.v1","parameterBindings":[]}]);
    let sent = |content: Value, bindings: &Value, overrides: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        let mut request = json!({"model":"public","instructions":"Be brief.",
            "input":[{"type":"message","role":"user","content":content},{"type":"message","role":"user","content":"Now"}],
            "tools":[{"type":"function","name":"Write","parameters":{"type":"object"}}]});
        for (key, value) in overrides.as_object().unwrap() {
            request[key] = value.clone();
        }
        let body = encode_request(&request, &policy).unwrap();
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["content"].clone())
            .collect::<Vec<_>>()
    };
    let sentence = r#"To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user."#;
    let unchanged = [json!("Be brief."), json!("Write it"), json!("Now")];
    assert_eq!(
        sent(json!("Write it"), &bound, json!({})),
        [
            json!("Be brief."),
            json!(format!("{sentence}\n\nWrite it")),
            json!("Now")
        ]
    );
    assert_eq!(
        sent(
            json!([{"type":"input_text","text":"Write it"}]),
            &bound,
            json!({})
        )[1],
        json!([{"type":"text","text":sentence},{"type":"text","text":"Write it"}])
    );
    assert_eq!(
        sent(json!("Write it"), &bound, json!({"tools":[]})),
        unchanged
    );
    assert_eq!(
        sent(json!("Write it"), &bound, json!({"toolChoice":"none"})),
        unchanged
    );
    assert_eq!(sent(json!("Write it"), &json!([]), json!({})), unchanged);
}

#[test]
fn one_leading_system_message_follows_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let sent = |bindings: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        let request = json!({"model":"public","instructions":"Be brief.","input":[
            {"type":"message","role":"user","content":"Hi"},
            {"type":"message","role":"system","content":"Use the tools."},
        ]});
        encode_request(&request, &policy).unwrap()["messages"].clone()
    };
    assert_eq!(
        sent(
            json!([{"behaviorContractId":"behavior.chat.leading-system-message.v1","parameterBindings":[]}])
        ),
        json!([{"role":"system","content":"Be brief."},{"role":"user","content":"Hi\n\nUse the tools."}])
    );
    assert_eq!(
        sent(json!([])),
        json!([{"role":"developer","content":"Be brief."},{"role":"user","content":"Hi"},{"role":"system","content":"Use the tools."}])
    );
}

#[test]
fn disabled_reasoning_uses_the_switch_only_on_bound_deployments() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let mut policy = policy("openai.chat-completions");
    let off = json!({"model":"public","input":"hello","reasoning":{"effort":"none"}});
    let ordinary = encode_request(&off, &policy).unwrap();
    assert_eq!(ordinary["reasoning_effort"], "none");
    assert!(ordinary.get("enable_thinking").is_none());
    policy.chat_wire = compiled_chat_wire(
        None,
        &json!({"effectiveBehaviorBindings":[
            {"behaviorContractId":"behavior.chat.disable-thinking-switch.v1","parameterBindings":[]}
        ]}),
    );
    let switched = encode_request(&off, &policy).unwrap();
    assert_eq!(switched["enable_thinking"], false);
    assert!(switched.get("reasoning_effort").is_none());
    let omitted = encode_request(&json!({"model":"public","input":"hello"}), &policy).unwrap();
    assert!(omitted.get("enable_thinking").is_none());
}

#[test]
fn single_call_turns_follow_the_operation_binding() {
    use tokedex_codecs::canonical::compiled_chat_wire;
    let sent = |bindings: Value| {
        let policy = NativePolicy {
            chat_wire: compiled_chat_wire(None, &json!({"effectiveBehaviorBindings":bindings})),
            ..policy("openai.chat-completions")
        };
        let call = |id: &str| json!({"type":"function_call","assistantMessageId":"a1","callId":id,"callIdSource":"provider","name":"lookup","arguments":"{}"});
        let output = |id: &str| json!({"type":"function_call_output","callId":id,"output":id});
        let request = json!({"model":"public","input":[
            {"type":"message","role":"user","content":"Hi"},
            {"type":"message","role":"assistant","assistantMessageId":"a1","content":[{"type":"output_text","text":"Looking.","annotations":[]}]},
            call("one"), call("two"), output("two"), output("one"),
            {"type":"message","role":"user","content":"Thanks"},
        ]});
        encode_request(&request, &policy).unwrap()["messages"].clone()
    };
    let call =
        |id: &str| json!({"id":id,"type":"function","function":{"name":"lookup","arguments":"{}"}});
    let result = |id: &str| json!({"role":"tool","tool_call_id":id,"content":id});
    let bound =
        json!([{"behaviorContractId":"behavior.chat.single-call-turns.v1","parameterBindings":[]}]);
    assert_eq!(
        sent(bound),
        json!([
            {"role":"user","content":"Hi"},
            {"role":"assistant","content":"Looking.","tool_calls":[call("one")]}, result("one"),
            {"role":"assistant","content":null,"tool_calls":[call("two")]}, result("two"),
            {"role":"user","content":"Thanks"},
        ])
    );
    assert_eq!(
        sent(json!([])),
        json!([
            {"role":"user","content":"Hi"},
            {"role":"assistant","content":"Looking.","tool_calls":[call("one"), call("two")]}, result("two"), result("one"),
            {"role":"user","content":"Thanks"},
        ])
    );
}

// Each capability is a row field of its own: alone, it takes effect and every
// other behaviour stays as on a host without it.
#[test]
fn each_capability_applies_alone_on_a_synthetic_host() {
    let row = json!({"providerId":"fixture-host","displayName":"Fixture Host"});
    let on = |capability: Option<(&str, Value)>| {
        let mut host = row.clone();
        if let Some((key, value)) = capability {
            host[key] = value;
        }
        NativePolicy {
            provider: "fixture-host".into(),
            max_output_tokens: None,
            chat_wire: Some(host),
            ..policy("openai.chat-completions")
        }
    };
    let generic = host_behaviours(&on(None));
    assert_eq!(
        generic.as_object().unwrap().keys().collect::<Vec<_>>(),
        [
            "reasoningReplayField",
            "instructionsRole",
            "seedField",
            "omitStreamOptions",
            "stringMessageContent",
            "thinkingChunks",
            "nativeFinishReasons",
            "objectCallArguments",
            "requestFields",
            "kimiToolCallIds"
        ]
    );
    for (capability, value, expected) in [
        (
            "reasoningReplayField",
            json!("thinking-chunk"),
            json!({"role":"assistant","content":[think(&["thought"]), text("answer")]}),
        ),
        ("instructionsRole", json!("system"), json!("system")),
        ("seedField", json!("random_seed"), json!(["random_seed"])),
        ("omitStreamOptions", json!(true), Value::Null),
        (
            "stringMessageContent",
            json!(true),
            json!(["ab", ["this host takes message content as a string only"]]),
        ),
        (
            "thinkingChunks",
            json!(true),
            json!([["reasoning", "message"], ["reasoning", "message"]]),
        ),
        (
            "nativeFinishReasons",
            json!({"model_length":"length"}),
            json!([
                ["incomplete", {"reason":"length","nativeReason":"model_length"}],
                ["incomplete", {"reason":"length","nativeReason":"model_length"}]
            ]),
        ),
        (
            "objectCallArguments",
            json!(true),
            json!([["{\"key\":\"value\"}"], ["{\"key\":\"value\"}"]]),
        ),
        (
            "requestFields",
            json!(["model", "messages", "stream", "stream_options", "seed"]),
            json!([
                "Fixture Host's Chat Completions has no field for this and refuses unknown ones"
            ]),
        ),
        (
            "kimiToolCallIds",
            json!(true),
            json!([
                "call functions.Write:0",
                "call functions.Bash:1",
                "tool functions.Bash:1",
                "tool functions.Write:0",
                "tool toolu_unmatched"
            ]),
        ),
    ] {
        assert_ne!(generic[capability], expected, "{capability}");
        if matches!(
            capability,
            "thinkingChunks" | "nativeFinishReasons" | "objectCallArguments"
        ) {
            for index in [0, 1] {
                assert_ne!(
                    generic[capability][index], expected[index],
                    "{capability}[{index}]"
                );
            }
        }
        let mut alone = generic.clone();
        alone[capability] = expected;
        assert_eq!(
            host_behaviours(&on(Some((capability, value)))),
            alone,
            "{capability}"
        );
    }
}

#[test]
fn google_serving_stream_keeps_native_part_boundaries_for_continuation() {
    let policy = policy("google.generate-content");
    let parts = json!([
        {"text":"α", "thoughtSignature":"YQ=="}, {"text":"β"},
        {"text":"", "thoughtSignature":"Yg=="}, {"text":"γ"}
    ]);
    let mut decoder =
        NativeStreamDecoder::new(policy.clone(), "fixture".into()).for_google_serving(true);
    decoder
        .push(&json!({"candidates":[{"content":{"parts":parts},"finishReason":"STOP"}]}))
        .unwrap();
    let (events, history) = decoder.finish().unwrap();
    let visible = &events.last().unwrap()["response"]["output"];
    assert_eq!(visible.as_array().unwrap().len(), 1);
    assert_eq!(visible[0]["content"][0]["text"], "αβγ");
    let request = encode_request(
        &json!({"model":"fixture","input":history["output"]}),
        &policy,
    )
    .unwrap();
    assert_eq!(request["contents"][0]["parts"], parts);
}

#[test]
fn google_provider_parts_and_usage_obey_the_native_gateway_contract() {
    let policy = policy("google.generate-content");
    let mut packet = json!({
        "candidates":[{"index":0,"finishReason":"STOP","content":{"parts":[
            {"text":"adja"},{"text":"cent"},{"functionCall":{"name":"lookup","args":{}},"thoughtSignature":"YQ=="},
            {"text":"","thoughtSignature":"Yg=="}
        ]}}],
        "usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5,"promptTokensDetails":[]}
    });
    let mut invocation =
        tokedex_codecs::canonical::decode_invocation(&packet, &policy, "fixture").unwrap();
    tokedex_codecs::canonical::project_google_content(&mut invocation.responses[0], true);
    let public = tokedex_codecs::public_wire::encode_gemini_invocation(&invocation).unwrap();
    assert_eq!(
        public["candidates"][0]["content"]["parts"],
        json!([
            {"text":"adjacent"},
            {"functionCall":{"name":"lookup","args":{}},"thoughtSignature":"YQ=="}
        ])
    );
    for invalid in [
        json!({"promptTokensDetails":"invalid"}),
        json!({"serviceTier":""}),
        json!({"totalTokenCount":1,"thoughtsTokenCount":2}),
        json!("invalid"),
        json!([]),
    ] {
        packet["usageMetadata"] = invalid;
        assert!(decode_response(&packet, &policy, "fixture").is_err());
    }
    // Counts nobody has named are left out, and no counts at all are unknown.
    for uncounted in [json!({"extra":1}), Value::Null] {
        packet["usageMetadata"] = uncounted;
        let response = decode_response(&packet, &policy, "fixture").unwrap();
        assert!(response.get("usage").is_none_or(Value::is_null));
        assert!(!response.to_string().contains("extra"));
    }
    packet["usageMetadata"] = json!({});
    for invalid in [
        json!({"unexpected":true}),
        json!({"functionCall":{"id":"","name":"lookup"}}),
        json!({"text":"ok","functionCall":{"name":"lookup"}}),
    ] {
        packet["candidates"][0]["content"]["parts"][1] = invalid;
        assert!(decode_response(&packet, &policy, "fixture").is_err());
    }
    // A member nobody has named beside text that is served is noted.
    packet["candidates"][0]["content"]["parts"][1] = json!({"text":"ok","unexpected":true});
    let response = decode_response(&packet, &policy, "fixture").unwrap();
    assert_eq!(
        response["extensions"]["tokedex.answer"],
        json!({"unknown_members":["$.candidates[*].content.parts[*].unexpected"]})
    );
}

#[test]
fn gemini_models_reviewed_as_refusing_penalties_or_logprobs_are_refused_before_dispatch() {
    use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
    let analyze = |request: Value| {
        tokedex_codecs::canonical::analyze_native_request(
            "google",
            "google.generate-content",
            &CanonicalResponseRequest::from_value(request).unwrap(),
        )
        .unwrap()
    };
    let refused_paths = |request: Value| {
        let report = analyze(request);
        report
            .issues
            .iter()
            .filter(|issue| {
                issue.code.as_deref() == Some("provider.google.generation_control_refused")
            })
            .map(|issue| {
                assert_eq!(report.fidelity, Fidelity::Unsupported);
                issue.path.clone()
            })
            .collect::<Vec<_>>()
    };
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let reviewed = catalogue.facts()["google"]["refusedControls"]
        .as_array()
        .unwrap();
    assert!(!reviewed.is_empty());
    for row in reviewed {
        let model = row[0].as_str().unwrap();
        let controls = catalogue.google_refused_controls(model);
        let penalties = controls.contains(&"penalties");
        let logprobs = controls.contains(&"logprobs");
        assert_eq!(
            refused_paths(
                json!({"model":model,"input":"hi","presencePenalty":0.5,"frequencyPenalty":0.5})
            ),
            if penalties {
                vec!["$.presencePenalty", "$.frequencyPenalty"]
            } else {
                vec![]
            },
            "{model}"
        );
        // A penalty of zero asks for nothing, so the request goes without it.
        let none = json!({"model":model,"input":"hi","presencePenalty":0,"frequencyPenalty":0.0});
        assert!(refused_paths(none.clone()).is_empty());
        let google = NativePolicy {
            model: model.into(),
            ..policy("google.generate-content")
        };
        assert_eq!(
            encode_request(&none, &google).unwrap(),
            encode_request(&json!({"model":model,"input":"hi"}), &google).unwrap()
        );
        assert_eq!(
            refused_paths(
                json!({"model":model,"input":"hi","logprobs":{"enabled":true,"topLogprobs":2}})
            ),
            if logprobs { vec!["$.logprobs"] } else { vec![] },
            "{model}"
        );
        // Turning logprobs off asks for nothing the model refuses.
        assert!(
            refused_paths(json!({"model":model,"input":"hi","logprobs":{"enabled":false}}))
                .is_empty()
        );
    }
    // A model the catalogue does not review as refusing them keeps both.
    assert!(
        refused_paths(json!({"model":"invented","input":"hi","presencePenalty":0.5,"logprobs":{"enabled":true}}))
            .is_empty()
    );
}

#[test]
fn chat_reasoning_aliases_refuse_a_conflict_only_on_the_compiled_compatible_lane() {
    let message = json!({"role":"assistant","reasoning":"Think first.","reasoning_content":"Think twice.","content":"answer"});
    let raw = json!({"id":"chatcmpl_fixture","created":1,"model":"upstream","choices":[{"index":0,"message":message,"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}});
    let delta = json!({"id":"chatcmpl_fixture","created":1,"model":"upstream","choices":[{"index":0,"delta":{"role":"assistant","reasoning":"Think first.","reasoning_content":"Think twice."},"finish_reason":null}]});
    let native = policy("openai.chat-completions");
    let compatible = NativePolicy {
        exact_reasoning_aliases: true,
        ..native.clone()
    };
    // Native Chat takes reasoning over the reasoning_content that disagrees with it.
    let response = decode_response(&raw, &native, "public").unwrap();
    assert_eq!(response["output"][0]["type"], "reasoning");
    assert_eq!(response["output"][0]["content"][0]["text"], "Think first.");
    let streamed = NativeStreamDecoder::new(native, "public".into())
        .push(&delta)
        .unwrap();
    assert!(
        streamed
            .iter()
            .any(|event| event["delta"] == "Think first.")
    );
    assert!(
        !streamed
            .to_vec()
            .iter()
            .any(|event| event.to_string().contains("Think twice."))
    );
    // The compiled OpenAI-compatible lane refuses the same pair, naming no provider text.
    let refused = decode_response(&raw, &compatible, "public").unwrap_err();
    assert!(!format!("{refused:?}").contains("Think"));
    let refused = NativeStreamDecoder::new(compatible.clone(), "public".into())
        .push(&delta)
        .unwrap_err();
    assert!(!format!("{refused:?}").contains("Think"));
    // Equal aliases are one copy on that lane.
    let mut equal = raw.clone();
    equal["choices"][0]["message"]["reasoning_content"] = json!("Think first.");
    let response = decode_response(&equal, &compatible, "public").unwrap();
    assert_eq!(response["output"][0]["content"][0]["text"], "Think first.");
    assert_eq!(response["output"][1]["type"], "message");
}

#[test]
fn a_messages_wire_refusing_forced_tool_choice_refuses_required_and_named_before_dispatch() {
    // The TypeScript reference: codecs/src/anthropic/ignored-wire-controls.test.ts.
    let mut policy = NativePolicy {
        provider: "anthropic".into(),
        dialect: "anthropic.messages".into(),
        model: "fixture-refusing-model".into(),
        catalogue_model: None,
        max_output_tokens: Some(4096),
        messages_wire: Some(json!({
            "midConversationSystem":"accepted","thinkingBlock":"absent","adaptiveThinking":"accepted",
            "outputEffort":"accepted","disabledThinking":"refused"
        })),
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let request = |choice: Value| {
        json!({
            "model":"fixture-refusing-model","input":"Look it up.","maxOutputTokens":256,
            "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}],
            "toolChoice":choice
        })
    };
    for support in ["ignored", "refused", "unsupported"] {
        policy.messages_wire.as_mut().unwrap()["toolChoice"] = json!(support);
        for choice in [
            json!("required"),
            json!({"type":"function","name":"lookup"}),
        ] {
            let error = encode_request(&request(choice.clone()), &policy).unwrap_err();
            let error = format!("{error:?}");
            assert!(error.contains("$.toolChoice"), "{choice}: {error}");
            if support == "unsupported" {
                assert!(error.contains("outside the reviewed Messages contract"));
            }
            if support == "ignored" {
                assert!(error.contains("which this model does not honour"));
            }
        }
        for choice in ["auto", "none"] {
            let wire = encode_request(&request(json!(choice)), &policy).unwrap();
            assert_eq!(wire["tool_choice"], json!({"type":choice}));
        }
    }
}

#[test]
fn a_forced_messages_choice_is_refused_in_analysis_and_from_a_native_carrier() {
    // The TypeScript reference: codecs/src/anthropic/ignored-wire-controls.test.ts.
    use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
    let tool =
        json!([{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]);
    let request = |extra: Value| {
        let mut value = json!({"model":"fixture-ignoring-model","input":"Look it up.","maxOutputTokens":256,"tools":tool});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        value
    };
    let forced = [
        json!({"toolChoice":"required"}),
        json!({"toolChoice":{"type":"function","name":"lookup"}}),
        json!({"extensions":{"anthropic.messages":{"tool_choice":{"type":"any"}}}}),
        json!({"extensions":{"anthropic.messages":{"toolChoice":{"type":"tool","name":"lookup"}}}}),
        json!({"providerOptions":{"other":{"anthropic":{"tool_choice":{"type":"any"}}}}}),
    ];
    for support in ["ignored", "refused", "unsupported"] {
        let wire = json!({
            "midConversationSystem":"accepted","thinkingBlock":"absent","adaptiveThinking":"accepted",
            "outputEffort":"accepted","disabledThinking":"accepted","toolChoice":support
        });
        let policy = NativePolicy {
            provider: "anthropic".into(),
            model: "fixture-ignoring-model".into(),
            max_output_tokens: Some(4096),
            messages_wire: Some(wire.clone()),
            ..policy("anthropic.messages")
        };
        let analyze = |request: &Value| {
            tokedex_codecs::canonical::analyze_native_request_with_policy(
                "anthropic",
                "anthropic.messages",
                &CanonicalResponseRequest::from_value(request.clone()).unwrap(),
                None,
                Some(&wire),
                None,
                None,
            )
            .unwrap()
        };
        for extra in &forced {
            let request = request(extra.clone());
            let report = analyze(&request);
            assert_eq!(report.fidelity, Fidelity::Unsupported, "{support} {extra}");
            assert!(
                report
                    .issues
                    .iter()
                    .any(|issue| issue.path == "$.toolChoice"),
                "{support} {extra}"
            );
            let error = format!("{:?}", encode_request(&request, &policy).unwrap_err());
            assert!(error.contains("$.toolChoice"), "{support} {extra}: {error}");
        }
        let auto =
            request(json!({"extensions":{"anthropic.messages":{"tool_choice":{"type":"auto"}}}}));
        assert_ne!(analyze(&auto).fidelity, Fidelity::Unsupported, "{support}");
        assert_eq!(
            encode_request(&auto, &policy).unwrap()["tool_choice"],
            json!({"type":"auto"})
        );
    }
}

#[test]
fn reasoning_disclosures_use_closed_values_and_the_effective_group_controls() {
    use tokedex_codecs::canonical::report_reasoning_changes;
    use tokedex_core::ir::FidelityDegradation;
    let mut changes: Vec<FidelityDegradation> =
        ["$.reasoning.budgetTokens", "$.reasoning.display", "$.stop"]
            .map(|path| {
                serde_json::from_value(json!({
                    "path":path, "action":"omit", "code":"provider.degradation.fixture.drop",
                    "feature":"test", "source":"fixture", "reason":"Dropped."
                }))
                .unwrap()
            })
            .into();
    let requested = json!({
        "input":"private",
        "reasoning":{"mode":"private-mode","effort":2,"budgetTokens":3000,"display":"omitted",
            "extensions":{"fixture":{"secret":"private"}}}
    });
    let mut effective = json!({"reasoning":{"effort":"high","display":"omitted"}});
    let policy = policy("google.generate-content");
    report_reasoning_changes(&mut changes, &requested, &effective, &policy).unwrap();
    for change in &changes[..2] {
        assert_eq!(
            json!(change.reasoning),
            json!({
                "requested":{"effort":2, "budgetTokens":3000,"display":"omitted"},
                "effective":{"effort":"high"}
            })
        );
        assert_eq!(
            change.reason,
            "Dropped. Requested effort=2, budgetTokens=3000, display=omitted. Effective effort=high."
        );
    }
    assert_eq!(changes[2].reason, "Dropped.");
    assert!(changes[2].reasoning.is_none());
    assert!(!json!(changes).to_string().contains("private"));
    let dropped = &mut changes[2];
    dropped.path = "$.reasoning.effort".into();
    effective["reasoning"] = json!({});
    report_reasoning_changes(
        std::slice::from_mut(dropped),
        &requested,
        &effective,
        &policy,
    )
    .unwrap();
    assert!(dropped.reason.ends_with("Effective provider default."));
}

#[test]
fn responses_provider_fields_do_not_enter_tool_history() {
    let private = json!({"turn_id":"provider-only"});
    let raw = json!({"id":"native","model":"upstream","status":"completed","created_at":1,"output":[
        {"type":"message","id":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"reading","annotations":[]}],"metadata":private,"internal_chat_message_metadata_passthrough":private},
        {"type":"function_call","name":"read","id":"item","call_id":"call","arguments":"{}","metadata":private,"internal_chat_message_metadata_passthrough":private}
    ]});
    let result = decode_response(&raw, &policy("openai.responses"), "upstream").unwrap();
    assert_eq!(result["output"][0]["phase"], "commentary");
    assert_eq!(result["output"][1]["callId"], "call");
    assert!(!result["output"].to_string().contains("provider-only"));
}

#[test]
fn responses_provider_fields_on_custom_input_keep_the_item_identity() {
    let mut decoder = NativeStreamDecoder::new(policy("openai.responses"), "upstream".into());
    decoder.push(&json!({"type":"response.created","response":{"id":"native","created_at":1,"model":"upstream","status":"in_progress","output":[]}})).unwrap();
    for (kind, field, key) in [("delta", "delta", "delta"), ("done", "input", "value")] {
        let raw = json!({"type":format!("response.custom_tool_call_input.{kind}"),"item_id":"item","call_id":"call","output_index":0,field:"a\nb"});
        let events = decoder.push(&raw).unwrap();
        let event = events.last().unwrap();
        assert_eq!(event["itemId"], "item");
        assert_eq!(event[key], "a\nb");
        assert!(event.get("callId").is_none());
        CanonicalStreamEvent::from_value(event.clone()).unwrap();
    }
}

#[test]
fn responses_provider_fields_null_optional_identity_and_explicit_completion() {
    let mut raw = json!({"id":"native","model":"upstream","created_at":1,"status":"completed","output":[],"user":null,"previous_response_id":null,"incomplete_details":null});
    let decode =
        |value: &Value| decode_response(value, &policy("openai.responses"), "upstream").unwrap();
    let record = decode(&raw);
    assert!(record.get("user").is_none());
    assert!(record.get("previousResponseId").is_none());
    assert_eq!(record.get("incompleteDetails"), Some(&Value::Null));
    raw["previous_response_id"] = json!("prior");
    raw["user"] = json!("user-fixture");
    let record = decode(&raw);
    assert_eq!(record["previousResponseId"], "prior");
    assert_eq!(record["user"], "user-fixture");
}

#[test]
fn reject_unencodable_state_and_formats_before_fidelity_admission() {
    use tokedex_codecs::canonical::analyze_native_request;
    use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
    for policy in ["strict", "best_effort"] {
        let compact = CanonicalResponseRequest::from_value(json!({
            "model":"invented", "input":[{"type":"compaction","assistantMessageId":"assistant","encryptedContent":"opaque"}],
            "fidelity":policy,
        }))
        .unwrap();
        for (provider, dialect) in [
            ("openai", "openai.chat-completions"),
            ("anthropic", "anthropic.messages"),
            ("google", "google.generate-content"),
        ] {
            let report = analyze_native_request(provider, dialect, &compact).unwrap();
            assert_eq!(report.fidelity, Fidelity::Unsupported, "{dialect} {policy}");
            assert!(report.issues.iter().any(|issue|issue.path=="$.input[0]" && issue.feature.contains("compaction")));
        }
        let object=CanonicalResponseRequest::from_value(json!({
            "model":"invented","input":"fixture","fidelity":policy,"text":{"format":{"type":"json_object"}},
        })).unwrap();
        let report = analyze_native_request("anthropic", "anthropic.messages", &object).unwrap();
        assert_eq!(report.fidelity, Fidelity::Unsupported);
        assert!(
            report
                .issues
                .iter()
                .any(|issue| issue.path == "$.text.format")
        );
    }
}

#[test]
fn xai_owns_its_document_calls_and_leaves_caller_tools_addressable() {
    let mut p = policy("openai.responses");
    p.provider = "xai".into();
    let raw = json!({"id":"native","status":"completed","output":[
        {"type":"custom_tool_call","id":"ctc_pdf","call_id":"page","name":"pdf_browse","input":"1","status":"completed"},
        {"type":"reasoning","id":"tco_pdf","summary":[],"content":[{"type":"reasoning_text","text":"page text"}]},
        {"type":"reasoning","id":"tco_other","summary":[]},
        {"type":"function_call","name":"read","id":"item","call_id":"call","arguments":"{}"}
    ]});
    let response = decode_response(&raw, &p, "public").unwrap();
    assert_eq!(response["output"].as_array().unwrap().len(), 2);
    assert_eq!(response["output"][0]["id"], "rs_xai_tco_other");
    assert_eq!(response["output"][1]["callId"], "call");
    assert_eq!(
        response["extensions"],
        json!({"xai.responses":{"serverSideToolCalls":[{"id":"ctc_pdf","callId":"page","name":"pdf_browse","input":"1","status":"completed","output":"page text"}]}})
    );
    let mut decoder = NativeStreamDecoder::new(p, "public".into());
    for (index, item) in raw["output"].as_array().unwrap().iter().enumerate() {
        for kind in ["response.output_item.added", "response.output_item.done"] {
            let events = decoder
                .push(&json!({"type":kind,"item":item,"output_index":index}))
                .unwrap();
            if index < 2 {
                assert!(events.is_empty());
            } else {
                assert_eq!(events[0]["outputIndex"], index - 2);
            }
        }
    }
    assert!(decoder.push(&json!({"type":"response.custom_tool_call_input.done","item_id":"ctc_pdf","output_index":0,"input":"1"})).unwrap().is_empty());
    let terminal = decoder
        .push(&json!({"type":"response.completed","response":raw}))
        .unwrap();
    assert_eq!(
        terminal[0]["response"]["output"][0]["id"],
        "rs_xai_tco_other"
    );
    assert_eq!(
        terminal[0]["response"]["extensions"],
        response["extensions"]
    );
}
