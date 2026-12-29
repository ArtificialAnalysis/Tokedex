//! Native client dialects preserve data and refuse unrepresentable public projections.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, NativeStreamDecoder},
    public_wire::*,
};
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};
#[test]
fn responses_compaction_stays_in_the_assistant_group() {
    let request = decode_responses_request(&json!({"model":"fixture","input":[
        {"type":"compaction","encrypted_content":"kept"},
        {"type":"message","role":"user","content":"next"}
    ]}))
    .unwrap();
    let items = serde_json::to_value(request).unwrap()["input"].clone();
    assert_eq!(items[0]["encryptedContent"], "kept");
    assert_eq!(items[0]["type"], "compaction");
    assert!(items[0]["assistantMessageId"].is_string());
    assert!(items[1].get("assistantMessageId").is_none());
}

fn response(output: Value) -> CanonicalResponse {
    serde_json::from_value(json!({"id":"response-fixture","providerResponseId":"upstream-fixture","object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":"completed","termination":{"reason":"stop"},"output":output,"usage":{"inputTokens":8,"outputTokens":3,"totalTokens":11,"inputTokensDetails":{"cachedTokens":2,"cacheWriteTokens":1},"outputTokensDetails":{"reasoningTokens":1}}})).unwrap()
}
fn message(part: Value) -> Value {
    json!([{"type":"message","id":"item-fixture","assistantMessageId":"turn-fixture","role":"assistant","content":[part]}])
}
fn event(kind: &str, fields: Value) -> CanonicalStreamEvent {
    let mut value = json!({"type":kind,"responseId":"response-fixture","sequenceNumber":0});
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    serde_json::from_value(value).unwrap()
}
#[test]
fn gemini_typed_numbers_survive_duplicate_field_validation() {
    let request = GeminiRequest {
        generation_config: Some(GeminiGenerationConfig {
            max_output_tokens: Some(512.0),
            temperature: Some(0.25),
            ..Default::default()
        }),
        ..Default::default()
    };
    let body = request_value(&request).unwrap();
    assert_eq!(
        body["generationConfig"]["maxOutputTokens"].as_f64(),
        Some(512.0)
    );
    assert_eq!(body["generationConfig"]["temperature"].as_f64(), Some(0.25));
}
#[test]
fn native_responses_web_search_and_its_answer_share_the_assistant_turn() {
    let request = decode_responses_request(&json!({"model":"fixture","input":[
        {"type":"web_search_call","id":"ws_fixture","status":"completed",
            "action":{"type":"search","query":"fixture"}},
        {"type":"message","role":"assistant","content":"Found it."}
    ]}))
    .unwrap();
    let input = &serde_json::to_value(request).unwrap()["input"];
    assert!(input[0]["assistantMessageId"].is_string());
    assert_eq!(
        input[0]["assistantMessageId"],
        input[1]["assistantMessageId"]
    );
}

#[test]
fn native_responses_logprob_controls_enable_the_canonical_request() {
    for controls in [
        json!({"top_logprobs":1}),
        json!({"include":["message.output_text.logprobs"]}),
    ] {
        let mut input = json!({"model":"fixture","input":"hello"});
        input
            .as_object_mut()
            .unwrap()
            .extend(controls.as_object().unwrap().clone());
        let request = serde_json::to_value(decode_responses_request(&input).unwrap()).unwrap();
        assert_eq!(request["logprobs"]["enabled"], true);
        if let Some(top) = controls.get("top_logprobs") {
            assert_eq!(&request["logprobs"]["topLogprobs"], top);
        }
    }
}

#[test]
fn native_responses_stream_options_reject_unknown_keys_and_nonobjects() {
    for options in [
        json!({"fixture_unknown":true}),
        json!("bad"),
        json!(4),
        json!([]),
    ] {
        assert!(
            decode_responses_request(
                &json!({"model":"fixture","input":"hello","stream_options":options})
            )
            .is_err()
        );
    }
    for options in [
        json!(null),
        json!({}),
        json!({"include_usage":true,"include_obfuscation":false}),
    ] {
        assert!(
            decode_responses_request(
                &json!({"model":"fixture","input":"hello","stream_options":options})
            )
            .is_ok()
        );
    }
}
#[test]
fn native_chat_retains_refusal_and_cache_write_usage() {
    let response = response(message(json!({"type":"refusal","refusal":"declined"})));
    let wire =
        serde_json::to_value(encode_chat_response(&response, "public-fixture").unwrap()).unwrap();
    assert!(wire["choices"][0]["message"]["content"].is_null());
    assert_eq!(wire["choices"][0]["message"]["refusal"], "declined");
    assert_eq!(
        wire["usage"]["prompt_tokens_details"]["cache_write_tokens"],
        1
    );
    let mut projector = ChatProjector::new("public-fixture");
    projector
        .project(&event("response.created", json!({"response":response})))
        .unwrap();
    let delta = projector
        .project(&event(
            "response.refusal.delta",
            json!({"itemId":"item-fixture","outputIndex":0,"contentIndex":0,"delta":"declined"}),
        ))
        .unwrap();
    assert_eq!(
        delta[0].choices[0].delta.refusal.as_deref(),
        Some("declined")
    );
    assert!(delta[0].choices[0].delta.content.is_absent());
    let terminal = projector
        .project(&event("response.completed", json!({"response":response})))
        .unwrap();
    assert!(terminal.last().unwrap().choices.is_empty());
}
#[test]
fn native_chat_refuses_foreign_reasoning_state_and_interleaving() {
    let reasoning = json!({"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[],"summary":[{"type":"summary_text","text":"summary"}],"providerState":[{"type":"xai.reasoning","encryptedContent":"fixture-cipher"}]});
    let blocked = response(json!([reasoning]));
    let mut stream = ChatProjector::new("public-fixture");
    stream
        .project(&event(
            "response.created",
            json!({"response":response(json!([]))}),
        ))
        .unwrap();
    for error in [
        encode_chat_response(&blocked, "public-fixture").unwrap_err(),
        stream
            .project(&event("response.completed", json!({"response":blocked})))
            .unwrap_err(),
    ] {
        let tokedex_core::errors::RouterError::FidelityError(error) = error else {
            panic!("unexpected {error}")
        };
        assert_eq!(error.phase, tokedex_core::errors::FidelityPhase::Response);
    }
    let mut output = message(json!({"type":"output_text","text":"hello","annotations":[]}));
    output.as_array_mut().unwrap().push(json!({"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[{"type":"reasoning_text","text":"later"}],"summary":[]}));
    assert!(encode_chat_response(&response(output), "public-fixture").is_err());
}
#[test]
fn native_messages_answers_text_without_the_token_logprobs_a_messages_request_cannot_ask_for() {
    for logprobs in [json!([]), json!([{"token":"hello","logprob":-0.5}])] {
        let scored = response(message(
            json!({"type":"output_text","text":"hello","annotations":[],"logprobs":logprobs}),
        ));
        let content = encode_messages_response(&scored, "public-fixture")
            .unwrap()
            .content;
        assert_eq!(content.len(), 1);
        assert!(
            matches!(&content[0], ContentBlock::Text { text, citations, .. } if text == "hello" && citations.is_none()),
            "{content:?}"
        );
    }
}
#[test]
fn native_messages_unknown_nested_controls_and_custom_profile_are_closed() {
    for body in [
        json!({"model":"fixture","messages":[{"role":"user","content":"hello","unreviewed":true}]}),
        json!({"model":"fixture","messages":[{"role":"user","content":[{"type":"text","text":"hello","unreviewed":true}]}]}),
        json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"tools":[{"name":"lookup","input_schema":{"type":"object"},"unreviewed":true}]}),
        json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"tool_choice":{"type":"auto","unreviewed":true}}),
    ] {
        assert!(decode_messages_request(&body).is_err(), "{body}");
    }
    let body = json!({"model":"fixture","messages":[{"role":"user","content":[{"type":"text","text":"hello","cache_control":{"type":"ephemeral"}}]}]});
    assert!(
        MessagesRequestSnapshot::decode(&body)
            .unwrap()
            .assert_text_tools()
            .is_err()
    );
    let body = json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"thinking":{"type":"disabled"}});
    assert!(
        MessagesRequestSnapshot::decode(&body)
            .unwrap()
            .assert_text_tools()
            .is_ok()
    );
}
#[test]
fn native_messages_carries_an_output_effort_beside_a_manual_thinking_budget_as_an_anthropic_option()
{
    let decoded = serde_json::to_value(
        decode_messages_request(&json!({
            "model":"fixture","messages":[{"role":"user","content":"hi"}],"max_tokens":64000,
            "thinking":{"type":"enabled","budget_tokens":63999},"output_config":{"effort":"medium"}
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        decoded["reasoning"],
        json!({"mode":"manual","budgetTokens":63999})
    );
    assert_eq!(
        decoded["providerOptions"]["anthropic"]["outputConfig"],
        json!({"effort":"medium"})
    );
}
#[test]
fn native_messages_snapshot_cannot_restore_a_different_admitted_request() {
    let body =
        json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"max_tokens":32});
    let snapshot = MessagesRequestSnapshot::decode(&body).unwrap();
    let mut admitted = serde_json::to_value(snapshot.request()).unwrap();
    let encoded = json!({"model":"upstream-fixture","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}],"max_tokens":32});
    let restored = snapshot
        .restore(
            &admitted,
            &encoded,
            false,
            MessagesThinkingOrigin::Anthropic,
            None,
            false,
        )
        .unwrap()
        .unwrap();
    assert_eq!(restored["messages"][0]["content"], "hello");
    assert!(restored.get("stream").is_none());
    admitted["temperature"] = json!(0.5);
    assert!(
        snapshot
            .restore(
                &admitted,
                &encoded,
                false,
                MessagesThinkingOrigin::Anthropic,
                None,
                false,
            )
            .unwrap()
            .is_none()
    );
}
#[test]
fn native_messages_snapshot_leaves_out_the_stop_sequences_the_engine_applies() {
    let body = json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"max_tokens":32,"stop_sequences":["three"]});
    let snapshot = MessagesRequestSnapshot::decode(&body).unwrap();
    let mut admitted = serde_json::to_value(snapshot.request()).unwrap();
    let encoded = json!({"model":"upstream-fixture"});
    let restore = |admitted: &serde_json::Value, stop_emulated: bool| {
        snapshot.restore(
            admitted,
            &encoded,
            false,
            MessagesThinkingOrigin::Anthropic,
            None,
            stop_emulated,
        )
    };
    let kept = restore(&admitted, false).unwrap().unwrap();
    assert_eq!(kept["stop_sequences"], json!(["three"]));
    // Admission takes them away when the engine applies them itself.
    admitted.as_object_mut().unwrap().remove("stop");
    let restored = restore(&admitted, true).unwrap().unwrap();
    assert!(restored.get("stop_sequences").is_none());
    assert_eq!(restored["messages"], body["messages"]);
    // A request that lost them otherwise is no longer the native one.
    assert!(restore(&admitted, false).unwrap().is_none());
}
#[test]
fn provider_responses_padding_is_not_a_canonical_semantic_field() {
    let policy = NativePolicy {
        provider: "openai".into(),
        dialect: "openai.responses".into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let mut decoder = NativeStreamDecoder::new(policy, "public-fixture".into());
    decoder.push(&json!({"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"item-fixture","role":"assistant","content":[],"status":"in_progress"}})).unwrap();
    decoder.push(&json!({"type":"response.content_part.added","item_id":"item-fixture","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}})).unwrap();
    let events=decoder.push(&json!({"type":"response.output_text.delta","item_id":"item-fixture","output_index":0,"content_index":0,"delta":"hello","obfuscation":"fixture-padding"})).unwrap();
    assert!(
        events
            .iter()
            .all(|event| event.get("obfuscation").is_none())
    );
    let semantic = event(
        "response.output_text.delta",
        json!({"itemId":"item-fixture","outputIndex":0,"contentIndex":0,"delta":"hello","obfuscation":"semantic-value"}),
    );
    assert!(encode_responses_event(&semantic, "public-fixture").is_err());
}

#[test]
fn native_extension_fields_cannot_replace_typed_fields_even_in_nested_blocks() {
    let mut request = ResponsesRequest::new("public-fixture", "hello");
    request
        .fields
        .insert("model".into(), json!("different-fixture"));
    assert!(request_value(&request).is_err());
    let mut block = ContentBlock::text("hello");
    let ContentBlock::Text { fields, .. } = &mut block else {
        unreachable!()
    };
    fields.insert("text".into(), json!("changed"));
    let request = MessagesRequest::new(
        "public-fixture",
        vec![Message::user(Content::Blocks(vec![block]))],
    );
    assert!(request_value(&request).is_err());
}

#[test]
fn native_messages_refuses_engine_policies_without_a_reviewed_native_port() {
    for control in [
        json!({"fallbacks":"default"}),
        json!({"fallback_credit_token":"fixture"}),
    ] {
        let mut body = json!({"model":"fixture","messages":[{"role":"user","content":"hello"}]});
        body.as_object_mut()
            .unwrap()
            .extend(control.as_object().unwrap().clone());
        assert!(decode_messages_request(&body).is_err());
    }
    assert!(decode_messages_request(&json!({"model":"fixture","messages":[{"role":"system","content":"hello","output_config":{"effort":"low"}}]})).is_err());
}

#[test]
fn messages_thinking_envelopes_round_trip_once_in_buffered_streamed_and_preserved_requests() {
    for (origin, state_type, signature) in [
        (
            MessagesThinkingOrigin::MiniMax,
            "minimax.thinking",
            "fixture-\"quoted\"-\\-λ",
        ),
        (
            MessagesThinkingOrigin::Anthropic,
            "anthropic.thinking",
            "tokedex.minimax-thinking.v1:opaque-native-bytes",
        ),
        (
            MessagesThinkingOrigin::Anthropic,
            "anthropic.thinking",
            "tokedex.anthropic-thinking.v2:opaque-native-bytes",
        ),
        (
            MessagesThinkingOrigin::Anthropic,
            "anthropic.thinking",
            "ordinary-fixture-signature",
        ),
    ] {
        let expected = if origin == MessagesThinkingOrigin::MiniMax {
            format!("tokedex.minimax-thinking.v1:{}", json!(signature))
        } else if signature.starts_with("tokedex.") {
            format!("tokedex.anthropic-thinking.v1:{}", json!(signature))
        } else {
            signature.to_owned()
        };
        let state = json!({"type":state_type,"signature":signature});
        let item = json!({"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[{"type":"reasoning_text","text":"thinking"}],"summary":[],"providerState":[state]});
        let completed = response(json!([item]));
        let result =
            serde_json::to_value(encode_messages_response(&completed, "public-fixture").unwrap())
                .unwrap();
        assert_eq!(result["content"][0]["signature"], expected);
        let body = json!({"model":"public-fixture","messages":[{"role":"assistant","content":result["content"]}]});
        let snapshot = MessagesRequestSnapshot::decode(&body).unwrap();
        let admitted = serde_json::to_value(snapshot.request()).unwrap();
        assert_eq!(admitted["input"][0]["providerState"][0], state);
        let restored = snapshot
            .restore(
                &admitted,
                &json!({"model":"upstream-fixture"}),
                false,
                origin,
                None,
                false,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            restored["messages"][0]["content"][0]["signature"],
            signature
        );
        let foreign = if origin == MessagesThinkingOrigin::Anthropic {
            MessagesThinkingOrigin::MiniMax
        } else {
            MessagesThinkingOrigin::Anthropic
        };
        assert!(
            snapshot
                .restore(
                    &admitted,
                    &json!({"model":"upstream-fixture"}),
                    false,
                    foreign,
                    None,
                    false,
                )
                .is_err()
        );
        let mut projector = MessagesProjector::new("public-fixture");
        projector
            .project(&event("response.created", json!({"response":completed})))
            .unwrap();
        projector.project(&event("response.output_item.added",json!({"outputIndex":0,"item":{"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[],"summary":[]}}))).unwrap();
        let events = projector
            .project(&event(
                "response.provider_replay_state.added",
                json!({"itemId":"reasoning-fixture","outputIndex":0,"state":state}),
            ))
            .unwrap();
        assert_eq!(
            events.last().unwrap().fields["delta"]["signature"],
            expected
        );
    }
}

#[test]
fn messages_claimed_thinking_envelopes_must_be_nonempty_json_strings() {
    for signature in [
        "tokedex.minimax-thinking.v1:raw",
        "tokedex.minimax-thinking.v1:\"\"",
        "tokedex.minimax-thinking.v1:123",
        "tokedex.minimax-thinking.v2:\"fixture\"",
        "tokedex.anthropic-thinking.v1:{}",
    ] {
        let body = json!({"model":"public-fixture","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"thought","signature":signature}]}]});
        assert!(decode_messages_request(&body).is_err(), "{signature}");
    }
}

#[test]
fn borrowed_native_event_views_keep_wire_fields_and_validate_known_payloads() {
    let raw = json!({"type":"response.output_text.delta","sequence_number":2,"item_id":"fixture-item","output_index":0,"content_index":0,"delta":"hello"});
    let event: ResponseEvent = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(serde_json::to_value(&event).unwrap(), raw);
    assert_eq!(
        event.event_kind(),
        Some(ResponseEventKind::ResponseOutputTextDelta)
    );
    assert!(matches!(
        event.view().unwrap(),
        ResponseEventView::Delta {
            delta: "hello",
            item_id: "fixture-item",
            ..
        }
    ));
    let mut invalid = event.clone();
    invalid.fields.remove("item_id");
    assert_eq!(invalid.view().unwrap_err().field, "item_id");
    let future: ResponseEvent = serde_json::from_value(
        json!({"type":"response.future","sequence_number":0,"future":{"retained":true}}),
    )
    .unwrap();
    assert!(matches!(
        future.view().unwrap(),
        ResponseEventView::Extension {
            kind: "response.future",
            ..
        }
    ));
    let event:MessagesEvent=serde_json::from_value(json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{"}})).unwrap();
    assert!(matches!(
        event.view().unwrap(),
        MessagesEventView::ContentBlockDelta {
            index: 2,
            delta: MessagesDeltaRef::InputJson("{")
        }
    ));
    let malformed:MessagesEvent=serde_json::from_value(json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":12}})).unwrap();
    assert_eq!(malformed.view().unwrap_err().field, "partial_json");
}
#[test]
fn responses_public_projection_ignores_foreign_observational_extensions() {
    let mut value = serde_json::to_value(response(message(
        json!({"type":"output_text","text":"hello","annotations":[]}),
    )))
    .unwrap();
    value["extensions"] =
        json!({"google.gemini":{"usageMetadata":{"promptTokenCount":8},"modelVersion":"fixture"}});
    let response = CanonicalResponse::from_value(value).unwrap();
    let result =
        serde_json::to_value(encode_responses_response(&response, "public-fixture").unwrap())
            .unwrap();
    assert!(result.get("extensions").is_none());
    assert!(result.get("usageMetadata").is_none());
    assert_eq!(result["output"][0]["content"][0]["text"], "hello");
}

#[test]
fn native_messages_files_keep_their_issuing_provider() {
    let request = decode_messages_request(&json!({
        "model":"fixture", "max_tokens":64,
        "messages":[{"role":"user","content":[{"type":"document","source":{"type":"file","file_id":"file-fixture"}}]}]
    })).unwrap();
    let request = serde_json::to_value(request).unwrap();
    assert_eq!(
        request["input"][0]["content"][0]["source"],
        json!({
            "type":"file_id", "fileId":"file-fixture", "provider":"anthropic", "mediaType":"application/pdf"
        })
    );
}

#[test]
fn typed_mcp_credentials_require_a_string_when_present() {
    for invalid in [
        Value::Null,
        json!(1),
        json!({"type":"sensitive_reference","id":"caller"}),
    ] {
        assert!(serde_json::from_value::<McpServer>(json!({
            "type":"url", "name":"fixture", "url":"https://mcp.example.test", "authorization_token":invalid
        })).is_err());
    }
    let server = McpServer::new("fixture", "https://mcp.example.test");
    assert!(
        serde_json::to_value(server)
            .unwrap()
            .get("authorization_token")
            .is_none()
    );
    let mut value = json!({"type":"url","name":"fixture","url":"https://mcp.example.test"});
    for configuration in [
        None,
        Some(Value::Null),
        Some(json!({"allowed_tools":["lookup"]})),
    ] {
        if let Some(configuration) = &configuration {
            value["tool_configuration"] = configuration.clone();
        } else {
            value.as_object_mut().unwrap().remove("tool_configuration");
        }
        let parsed: McpServer = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(request_value(&parsed).unwrap(), value);
        let request = json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"mcp_servers":[value]});
        assert!(decode_messages_request(&request).is_ok());
    }
    for invalid in [json!(false), json!(1), json!("bad"), json!([])] {
        value["tool_configuration"] = invalid;
        assert!(serde_json::from_value::<McpServer>(value.clone()).is_err());
    }
}

#[test]
fn generated_native_requests_distinguish_absent_nullable_and_nonnullable_fields() {
    let base = json!({"model":"fixture","messages":[{"role":"user","content":"hello"}]});
    for field in [
        "max_tokens",
        "temperature",
        "top_p",
        "tools",
        "thinking",
        "tool_choice",
        "output_config",
        "stop_sequences",
    ] {
        let mut body = base.clone();
        body[field] = Value::Null;
        assert!(
            serde_json::from_value::<MessagesRequest>(body).is_err(),
            "{field}"
        );
    }
    let absent: MessagesRequest = serde_json::from_value(base.clone()).unwrap();
    assert!(
        !request_value(&absent)
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("max_tokens")
    );
    for field in ["system", "metadata"] {
        let mut body = base.clone();
        body[field] = Value::Null;
        let parsed: MessagesRequest = serde_json::from_value(body).unwrap();
        assert_eq!(
            request_value(&parsed).unwrap().get(field),
            Some(&Value::Null)
        );
    }
    for fields in [
        json!({"tool_choice":{"type":"none","disable_parallel_tool_use":null}}),
        json!({"output_config":{"effort":null}}),
        json!({"output_config":{"format":null}}),
    ] {
        let mut body = base.clone();
        body.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert!(serde_json::from_value::<MessagesRequest>(body).is_err());
    }
    let mut body = base.clone();
    body["thinking"] = json!({"type":"enabled","budget_tokens":64,"display":null});
    let parsed: MessagesRequest = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(
        request_value(&parsed).unwrap()["thinking"],
        body["thinking"]
    );
    for field in ["tools", "tool_choice"] {
        let mut body = base.clone();
        body[field] = Value::Null;
        assert!(serde_json::from_value::<ChatCompletionsRequest>(body).is_err());
    }
    for field in ["effort", "summary"] {
        let body = json!({"model":"fixture","input":"hello","reasoning":{field:null}});
        let parsed: ResponsesRequest = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(
            request_value(&parsed).unwrap()["reasoning"],
            body["reasoning"]
        );
    }
}

#[test]
fn native_nested_carriers_retain_presence_until_dialect_admission() {
    for value in [Value::Null, json!(1), json!(false)] {
        for field in ["type", "name"] {
            let mut tool = json!({"name":"lookup","input_schema":{"type":"object"}});
            tool[field] = value.clone();
            assert!(
                serde_json::from_value::<Tool>(tool).is_err(),
                "{field}: {value}"
            );
        }
    }
    let tool = json!({"name":"lookup","input_schema":{"type":"object"},"fixture_extension":null});
    let parsed: Tool = serde_json::from_value(tool.clone()).unwrap();
    assert_eq!(request_value(&parsed).unwrap(), tool);
    for field in ["name", "function"] {
        assert!(
            serde_json::from_value::<NamedToolChoice>(json!({
                "type":"function", field: null
            }))
            .is_err(),
            "{field}"
        );
    }
    assert!(serde_json::from_value::<ContentBlock>(json!({"type":"text","text":null})).is_err());

    // The Responses boundary intentionally ignores nullable input IDs and
    // unrelated message fields on function calls, as the reference codec does.
    let item: ResponseItem = serde_json::from_value(json!({
        "type":"function_call", "id":null, "role":null, "content":null,
        "call_id":"fixture-call", "name":"lookup", "arguments":"{}",
        "fixture_extension":null
    }))
    .unwrap();
    assert_eq!(
        request_value(&item).unwrap(),
        json!({
            "type":"function_call", "call_id":"fixture-call", "name":"lookup",
            "arguments":"{}", "fixture_extension":null
        })
    );
}

#[test]
fn native_scalar_normalization_is_scoped_to_the_openai_ingress_fields() {
    for value in [
        Value::Null,
        json!(0),
        json!(1),
        json!("false"),
        json!([]),
        json!({}),
    ] {
        let responses: ResponsesRequest =
            serde_json::from_value(json!({"model":"fixture","input":"hello","stream":value}))
                .unwrap();
        let chat: ChatCompletionsRequest = serde_json::from_value(json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"stream":value})).unwrap();
        assert!(request_value(&responses).unwrap().get("stream").is_none());
        assert!(request_value(&chat).unwrap().get("stream").is_none());
        assert!(serde_json::from_value::<MessagesRequest>(json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"stream":value})).is_err());
    }
    for value in [false, true] {
        let request: ChatCompletionsRequest =
            serde_json::from_value(json!({"model":"fixture","messages":[],"stream":value}))
                .unwrap();
        assert_eq!(request.stream, Some(value));
    }
    let request: ChatCompletionsRequest =
        serde_json::from_value(json!({"model":"fixture","messages":[],"temperature":"0.5"}))
            .unwrap();
    assert!(request.temperature.is_absent());
    for value in [Value::Null, json!(0.5)] {
        let request: ChatCompletionsRequest =
            serde_json::from_value(json!({"model":"fixture","messages":[],"temperature":value}))
                .unwrap();
        assert_eq!(request_value(&request).unwrap()["temperature"], value);
    }
    assert!(
        serde_json::from_value::<ResponsesRequest>(
            json!({"model":"fixture","input":"hello","temperature":"0.5"})
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<MessagesRequest>(
            json!({"model":"fixture","messages":[],"temperature":"0.5"})
        )
        .is_err()
    );
}

#[test]
fn responses_message_content_defaults_match_native_ingress() {
    for role in ["user", "assistant"] {
        for content in [
            None,
            Some(Value::Null),
            Some(json!([])),
            Some(json!("hello")),
            Some(json!(false)),
            Some(json!(1)),
            Some(json!({})),
        ] {
            let mut item = json!({"type":"message","role":role});
            if let Some(content) = &content {
                item["content"] = content.clone();
            }
            let body = json!({"model":"fixture","input":[item],"store":false});
            let typed: ResponsesRequest = serde_json::from_value(body.clone()).unwrap();
            for input in [body, request_value(&typed).unwrap()] {
                let decoded =
                    serde_json::to_value(decode_responses_request(&input).unwrap()).unwrap();
                assert_eq!(
                    decoded["input"][0]["content"],
                    content
                        .clone()
                        .filter(|value| value.is_string() || value.is_array())
                        .unwrap_or(json!([]))
                );
            }
        }
    }
}
#[test]
fn generated_chat_delta_preserves_integer_citation_offsets() {
    let body = json!({"annotations": [{
        "type": "url_citation",
        "url_citation": {"url": "https://example.org/", "title": "Source", "start_index": 4, "end_index": 10}
    }]});
    let delta: ChatDelta = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(serde_json::to_value(delta).unwrap(), body);
}

#[test]
fn generated_chat_delta_exposes_typed_tool_fragments_without_changing_wire_presence() {
    let body = json!({"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"fixture-call","type":"function","function":{"name":"lookup","arguments":"{\"place\":"}}]});
    let delta: ChatDelta = serde_json::from_value(body.clone()).unwrap();
    assert!(matches!(delta.content, Presence::Null));
    let call = &delta.tool_calls.as_ref().unwrap()[0];
    assert_eq!(
        call.function.as_ref().unwrap().arguments.as_deref(),
        Some("{\"place\":")
    );
    assert_eq!(serde_json::to_value(delta).unwrap(), body);
}

#[test]
fn native_variants_expose_typed_fields_and_preserve_extension_payloads() {
    let value = json!({"type":"tool_use","id":"fixture-call","name":"lookup","input":{"place":"here"},"signature":"fixture-signature","extra_provider_field":null});
    let block: ContentBlock = serde_json::from_value(value.clone()).unwrap();
    assert!(
        matches!(&block, ContentBlock::ToolUse {id,name,input,signature:Some(signature),..} if id=="fixture-call" && name=="lookup" && input["place"]=="here" && signature=="fixture-signature")
    );
    assert_eq!(request_value(&block).unwrap(), value);
    let unknown = json!({"type":"fixture_extension","payload":{"anything":true}});
    let block: ContentBlock = serde_json::from_value(unknown.clone()).unwrap();
    assert!(matches!(block, ContentBlock::Other(_)));
    assert_eq!(request_value(&block).unwrap(), unknown);
    let definition =
        json!({"name":"lookup","input_schema":{"type":"object"},"fixture_extension":true});
    let tool: Tool = serde_json::from_value(definition.clone()).unwrap();
    assert!(
        matches!(&tool,Tool::Messages(tool) if tool.name=="lookup" && tool.input_schema["type"]=="object")
    );
    assert_eq!(request_value(&tool).unwrap(), definition);
    let mut typed = ResponsesFunctionTool {
        name: "lookup".into(),
        ..Default::default()
    };
    typed.fields.insert("name".into(), json!("replacement"));
    assert!(request_value(&Tool::Responses(typed)).is_err());
}

#[test]
fn native_chat_keeps_typed_seed_and_fractional_controls() {
    let mut request = ChatCompletionsRequest::new("fixture", vec![Message::user("hello")]);
    assert!(
        !request_value(&request)
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("seed")
    );
    request.seed = Presence::Null;
    assert_eq!(
        request_value(&request).unwrap().get("seed"),
        Some(&Value::Null)
    );
    request.logprobs = Presence::Value(true);
    for seed in [17.0, -17.0, 0.5] {
        request.seed = Presence::Value(seed);
        request.max_completion_tokens =
            Presence::Value(serde_json::Number::from_f64(32.0).unwrap());
        request.top_logprobs = Presence::Value(serde_json::Number::from_f64(2.0).unwrap());
        let body = request_value(&request).unwrap();
        let decoded = serde_json::to_value(decode_chat_request(&body).unwrap()).unwrap();
        assert_eq!(decoded["seed"].as_f64(), Some(seed));
        assert_eq!(decoded["seed"].is_i64(), seed.fract() == 0.0);
        assert_eq!(decoded["maxOutputTokens"].as_i64(), Some(32));
        assert_eq!(decoded["logprobs"]["topLogprobs"].as_i64(), Some(2));
    }
    request.top_logprobs = Presence::Value(serde_json::Number::from_f64(0.5).unwrap());
    let decoded = decode_chat_request(&request_value(&request).unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(decoded).unwrap()["logprobs"]["topLogprobs"],
        0.5
    );
}

#[test]
fn responses_null_top_logprobs_asks_for_no_logprobs() {
    let decode = |fields: Value| {
        let mut input = json!({"model":"fixture","input":"hi"});
        input
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        serde_json::to_value(decode_responses_request(&input).unwrap()).unwrap()["logprobs"].clone()
    };
    assert_eq!(decode(json!({"top_logprobs":null})), Value::Null);
    assert_eq!(
        decode(json!({"top_logprobs":2})),
        json!({"enabled":true,"topLogprobs":2})
    );
    assert_eq!(
        decode(json!({"top_logprobs":null,"include":["message.output_text.logprobs"]})),
        json!({"enabled":true})
    );
}

#[test]
fn responses_carry_bedrock_reasoning_in_named_envelopes_and_read_them_back() {
    for (state, encrypted) in [
        (
            json!({"type":"bedrock.reasoning","signature":"fixture-signature"}),
            "tokedex.bedrock-reasoning.v1:fixture-signature",
        ),
        (
            json!({"type":"bedrock.redacted_reasoning","data":"cmVkYWN0ZWQ="}),
            "tokedex.bedrock-redacted-reasoning.v1:cmVkYWN0ZWQ=",
        ),
    ] {
        let redacted = state["type"] == "bedrock.redacted_reasoning";
        let content = if redacted {
            json!([])
        } else {
            json!([{"type":"reasoning_text","text":"thinking"}])
        };
        let item = json!({"type":"reasoning","id":"rs_fixture","assistantMessageId":"turn-fixture","content":content,"summary":[],"providerState":[state.clone()]});
        let wire =
            serde_json::to_value(encode_responses_response(&response(json!([item])), "m").unwrap())
                .unwrap();
        let reasoning = &wire["output"][0];
        assert_eq!(reasoning["encrypted_content"], encrypted);
        // Unlike Messages thinking, Bedrock reasoning is not mirrored into the summary.
        assert_eq!(reasoning["summary"], json!([]));
        let replay = json!({"model":"m","input":[
            {"type":"message","role":"user","content":"hi"},
            {"type":"reasoning","id":"rs_fixture","content":reasoning["content"],"summary":[],"encrypted_content":encrypted}
        ]});
        let request = serde_json::to_value(decode_responses_request(&replay).unwrap()).unwrap();
        assert_eq!(request["input"][1]["providerState"], json!([state]));
        assert!(request["input"][1].get("encryptedContent").is_none());
        // The state event has no Responses carrier of its own: the item carries it.
        let added = event(
            "response.provider_replay_state.added",
            json!({"itemId":"rs_fixture","outputIndex":0,"state":state}),
        );
        assert!(encode_responses_event(&added, "m").unwrap().is_empty());
    }
    for empty in [
        "tokedex.bedrock-reasoning.v1:",
        "tokedex.bedrock-redacted-reasoning.v1:",
    ] {
        let replay = json!({"model":"m","input":[
            {"type":"message","role":"user","content":"hi"},
            {"type":"reasoning","id":"rs_fixture","content":[],"summary":[],"encrypted_content":empty}
        ]});
        assert!(decode_responses_request(&replay).is_err(), "{empty}");
    }
}

#[test]
fn chat_custom_tools_keep_their_choice_grammar_and_history_by_call_id() {
    let body = json!({
        "model":"fixture",
        "tools":[{"type":"custom","custom":{"name":"edit","format":{"type":"grammar","grammar":{"syntax":"lark","definition":"start: WORD"}}}}],
        "tool_choice":{"type":"custom","custom":{"name":"edit"}},
        "messages":[
            {"role":"assistant","content":null,"tool_calls":[
                {"id":"a","type":"custom","custom":{"name":"previous","input":"  one\nλ"}},
                {"id":"b","type":"function","function":{"name":"edit","arguments":"{}"}}
            ]},
            {"role":"tool","tool_call_id":"b","content":"second"},
            {"role":"tool","tool_call_id":"a","content":"first"}
        ]
    });
    let request = serde_json::to_value(decode_chat_request(&body).unwrap()).unwrap();
    assert_eq!(
        request["toolChoice"],
        json!({"type":"custom","name":"edit"})
    );
    assert_eq!(
        request["tools"][0],
        json!({"type":"custom","name":"edit","format":{"type":"grammar","syntax":"lark","definition":"start: WORD"}})
    );
    let input = &request["input"];
    assert_eq!(input[0]["type"], "custom_tool_call");
    assert_eq!(input[0]["name"], "previous");
    assert_eq!(input[0]["input"], "  one\nλ");
    assert_eq!(input[1]["type"], "function_call");
    assert_eq!(input[2]["type"], "function_call_output");
    assert_eq!(input[3]["type"], "custom_tool_call_output");
    assert_eq!(input[3]["callId"], "a");
}

#[test]
fn chat_refuses_malformed_custom_calls_and_ambiguous_or_reversed_results() {
    let call = json!({"role":"assistant","content":null,"tool_calls":[{"id":"a","type":"custom","custom":{"name":"edit","input":"hello"}}]});
    let result = json!({"role":"tool","tool_call_id":"a","content":"done"});
    let function = json!({"role":"assistant","content":null,"tool_calls":[{"id":"a","type":"function","function":{"name":"other","arguments":"{}"}}]});
    let mut malformed = call.clone();
    malformed["tool_calls"][0]["custom"]["input"] = json!({});
    for messages in [
        json!([call, function]),
        json!([function, call]),
        json!([result, call]),
        json!([malformed]),
    ] {
        assert!(decode_chat_request(&json!({"model":"fixture","messages":messages})).is_err());
    }
}

#[test]
fn generated_defaults_survive_search_schema_reordering() {
    use request_types::{
        ContentBlockInputFileDetail, ContentBlockInputImageDetail,
        GeminiGenerationConfigThinkingConfigThinkingLevel,
    };
    assert_eq!(
        json!([
            ContentBlockInputImageDetail::default(),
            ContentBlockInputFileDetail::default(),
            GeminiGenerationConfigThinkingConfigThinkingLevel::default()
        ]),
        json!(["auto", "auto", "minimal"])
    );
}

#[test]
fn chat_stream_emits_whole_reasoning_parts_exactly_once() {
    let mut stream = ChatProjector::new("public-fixture");
    stream
        .project(&event(
            "response.created",
            json!({"response":response(json!([]))}),
        ))
        .unwrap();
    let mut item = json!({"type":"reasoning","id":"r","assistantMessageId":"turn","content":[{"type":"reasoning_text","text":"visible"}],"summary":[]});
    let first = stream
        .project(&event(
            "response.output_item.added",
            json!({"outputIndex":0,"item":item}),
        ))
        .unwrap();
    assert_eq!(
        serde_json::to_value(first).unwrap()[0]["choices"][0]["delta"]["reasoning_content"],
        "visible"
    );
    assert!(
        stream
            .project(&event(
                "response.output_item.done",
                json!({"outputIndex":0,"item":item})
            ))
            .unwrap()
            .is_empty()
    );
    item["id"] = json!("s");
    for fragment in ["v", "isible"] {
        assert_eq!(
            stream
                .project(&event(
                    "response.reasoning_text.delta",
                    json!({"outputIndex":1,"itemId":"s","contentIndex":0,"delta":fragment})
                ))
                .unwrap()
                .len(),
            1
        );
    }
    assert!(
        stream
            .project(&event(
                "response.output_item.done",
                json!({"outputIndex":1,"item":item})
            ))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn messages_preserves_redacted_state_present_at_block_start() {
    let item = json!({"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":"opaque"}]});
    let mut projector = MessagesProjector::new("public");
    projector
        .project(&event(
            "response.created",
            json!({"response":response(json!([]))}),
        ))
        .unwrap();
    let mut frames = Vec::new();
    for kind in ["response.output_item.added", "response.output_item.done"] {
        frames.extend(
            projector
                .project(&event(kind, json!({"outputIndex":0,"item":item})))
                .unwrap(),
        );
    }
    assert_eq!(frames.len(), 2);
    assert_eq!(
        frames[0].fields["content_block"],
        json!({"type":"redacted_thinking","data":"opaque"})
    );
    assert_eq!(frames[1].kind, "content_block_stop");
    assert_eq!(frames[0].index, Some(0));
    assert_eq!(frames[0].index, frames[1].index);
}

#[test]
fn approved_history_omission_preserves_unrelated_native_messages() {
    let native = json!({"model":"fixture","messages":[
        {"role":"user","content":"start"},
        {"role":"assistant","content":[{"type":"thinking","thinking":"remove","signature":"foreign"},{"type":"text","text":"keep"}]},
        {"role":"user","content":"again"}
    ]});
    let snapshot = MessagesRequestSnapshot::decode(&native).unwrap();
    let mut admitted = serde_json::to_value(snapshot.request()).unwrap();
    admitted["input"]
        .as_array_mut()
        .unwrap()
        .retain(|item| item["type"] != "reasoning");
    let snapshot = snapshot
        .without_foreign_reasoning(MessagesThinkingOrigin::MiniMax)
        .unwrap();
    let restore = |value: &Value| {
        snapshot
            .restore(
                value,
                &json!({"model":"upstream"}),
                false,
                MessagesThinkingOrigin::MiniMax,
                None,
                false,
            )
            .unwrap()
    };
    let body = restore(&admitted).expect("admitted native syntax");
    assert_eq!(
        body["messages"],
        json!([native["messages"][0],{"role":"assistant","content":[{"type":"text","text":"keep"}]},native["messages"][2]])
    );
    assert_eq!(
        native["messages"][1]["content"].as_array().unwrap().len(),
        2
    );
    admitted["input"].as_array_mut().unwrap().pop();
    assert!(restore(&admitted).is_none());
}

#[test]
fn chat_refuses_redacted_state_before_a_terminal_event() {
    let mut stream = ChatProjector::new("fixture");
    stream
        .project(&event(
            "response.created",
            json!({"response":response(json!([]))}),
        ))
        .unwrap();
    let item = json!({"type":"reasoning","id":"opaque","assistantMessageId":"turn","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":"secret-state"}]});
    let error = stream
        .project(&event(
            "response.output_item.added",
            json!({"outputIndex":0,"item":item}),
        ))
        .unwrap_err();
    let tokedex_core::errors::RouterError::FidelityError(error) = error else {
        panic!("expected fidelity refusal")
    };
    assert_eq!(error.phase, tokedex_core::errors::FidelityPhase::Response);
}

#[test]
fn chat_and_messages_end_a_stream_unless_it_failed_or_was_cut_short_without_a_reason() {
    fn ending<T: serde::Serialize, E>(
        mut project: impl FnMut(&CanonicalStreamEvent) -> Result<Vec<T>, E>,
        kind: &str,
        terminal: &CanonicalResponse,
    ) -> Result<String, E> {
        project(&event(
            "response.created",
            json!({"response":response(json!([]))}),
        ))
        .ok()
        .expect("a stream starts");
        project(&event(kind, json!({"response":terminal}))).map(|parts| json!(parts).to_string())
    }
    for (kind, reason, ends) in [
        ("response.completed", Some("unknown"), true),
        ("response.completed", None, true),
        ("response.incomplete", Some("unknown"), true),
        ("response.incomplete", None, false),
        ("response.incomplete", Some("length"), true),
        ("response.completed", Some("cancelled"), false),
    ] {
        let mut terminal = json!(response(json!([])));
        terminal["status"] = json!(kind.strip_prefix("response.").unwrap());
        terminal.as_object_mut().unwrap().remove("termination");
        if let Some(reason) = reason {
            terminal["termination"] = json!({"reason":reason});
        }
        let terminal: CanonicalResponse = serde_json::from_value(terminal).unwrap();
        let mut chat = ChatProjector::new("public-fixture");
        let mut messages = MessagesProjector::new("public-fixture");
        let chat = ending(|event| chat.project(event), kind, &terminal);
        let messages = ending(|event| messages.project(event), kind, &terminal);
        let stopped = match (kind, reason) {
            ("response.incomplete", _) => [
                r#""finish_reason":"length""#,
                r#""stop_reason":"max_tokens""#,
            ],
            (_, Some("unknown")) => [r#""finish_reason":"stop""#, r#""stop_reason":"end_turn""#],
            _ => [r#""finish_reason":"stop""#, r#""stop_reason":null"#],
        };
        for (projected, stopped) in [chat, messages].into_iter().zip(stopped) {
            match projected {
                Ok(parts) => assert!(
                    ends && parts.contains(stopped),
                    "{kind} {reason:?}: {parts}"
                ),
                Err(error) => assert!(!ends, "{kind} {reason:?}: {error}"),
            }
        }
    }
}

#[test]
fn chat_and_messages_refuse_media_they_have_no_part_for() {
    for modality in ["image", "file"] {
        let media = json!({"type":"output_media","modality":modality,"source":{"type":"base64","mediaType":"image/png","data":"AQID"}});
        let answer = response(message(media.clone()));
        assert!(encode_chat_response(&answer, "public-fixture").is_err());
        assert!(encode_messages_response(&answer, "public-fixture").is_err());
        let created = event("response.created", json!({"response":response(json!([]))}));
        let part = event(
            "response.content_part.added",
            json!({"itemId":"item-fixture","outputIndex":0,"contentIndex":0,"part":media}),
        );
        let mut chat = ChatProjector::new("public-fixture");
        let mut messages = MessagesProjector::new("public-fixture");
        chat.project(&created).unwrap();
        messages.project(&created).unwrap();
        for refused in [
            chat.project(&part).unwrap_err(),
            messages.project(&part).unwrap_err(),
        ] {
            assert!(refused.to_string().contains("output_media"), "{refused}");
        }
    }
}

#[test]
fn responses_refuses_media_it_has_no_part_for() {
    for modality in ["image", "file"] {
        let media = json!({"type":"output_media","modality":modality,"source":{"type":"base64","mediaType":"image/png","data":"AQID"}});
        let output = message(media.clone());
        let buffered =
            encode_responses_response(&response(output.clone()), "public-fixture").map(|_| ());
        let events = [
            event(
                "response.output_item.done",
                json!({"outputIndex":0,"item":output[0]}),
            ),
            event(
                "response.content_part.done",
                json!({"itemId":"item-fixture","outputIndex":0,"contentIndex":0,"part":media}),
            ),
        ];
        let streamed = events
            .iter()
            .map(|event| encode_responses_event(event, "public-fixture").map(|_| ()));
        for error in std::iter::once(buffered).chain(streamed) {
            let Err(tokedex_core::errors::RouterError::FidelityError(error)) = error else {
                panic!("{modality}: {error:?}")
            };
            assert_eq!(error.phase, tokedex_core::errors::FidelityPhase::Response);
            assert_eq!(error.issues[0].feature, "output_media");
        }
    }
}
