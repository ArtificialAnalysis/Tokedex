use serde_json::{Value, json};
use tokedex_codecs::canonical::chat::{self, ChatProjection};
use tokedex_codecs::canonical::{
    NativePolicy, NativeStreamDecoder, chat_wire_host, decode_response,
};
use tokedex_core::{
    ir::{
        CanonicalResponse, CanonicalStreamEvent, Fidelity, FidelityDecision, FidelityPolicy,
        StreamEvent,
    },
    types::{ChatRequest, FinishReason, Message},
};

fn decision() -> FidelityDecision {
    FidelityDecision {
        policy: FidelityPolicy::Strict,
        provider_profile_id: "fixture-profile".into(),
        issues: None,
        fidelity: Fidelity::Native,
        degradations: vec![],
    }
}

fn response() -> CanonicalResponse {
    serde_json::from_value(json!({
        "id":"response-fixture", "providerResponseId":"upstream-fixture", "object":"response",
        "provider":"fixture", "model":"fixture-model", "createdAt":1, "status":"completed",
        "termination":{"reason":"stop"},
        "output":[
            {"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture", "status":"completed", "content":[],
             "summary":[{"type":"summary_text","text":"brief reasoning"}],
             "providerState":[{"type":"anthropic.thinking","signature":"opaque-test-signature"}]},
            {"type":"message","id":"message-fixture","assistantMessageId":"turn-fixture","role":"assistant","status":"completed",
             "content":[{"type":"output_text","text":"answer","annotations":[],"logprobs":[],
                          "extensions":{"openai.chat":{"logprobs":{"content":[]},"retained":true}}},
                        {"type":"refusal","refusal":"caveat"}]}
        ],
        "usage":{"inputTokens":5_000_000_000_u64,"outputTokens":7,"totalTokens":5_000_000_007_u64,
                 "inputTokensDetails":{"cachedTokens":4_000_000_000_u64,"cacheWriteTokens":2},
                 "outputTokensDetails":{"reasoningTokens":3}}
    })).unwrap()
}

fn event(kind: &str, fields: Value) -> CanonicalStreamEvent {
    let mut value = json!({"type":kind,"sequenceNumber":0,"responseId":"response-fixture"});
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    serde_json::from_value(value).unwrap()
}

#[test]
fn typed_response_preserves_usage_identity_and_replay_without_sampling_evidence() {
    let response = chat::response(&response(), Some(decision())).unwrap();
    assert_eq!(response.id, "upstream-fixture");
    assert_eq!(response.text, "answer");
    assert_eq!(response.refusal.as_deref(), Some("caveat"));
    assert_eq!(response.reasoning.as_deref(), Some("brief reasoning"));
    assert_eq!(
        response.reasoning_signature.as_deref(),
        Some("opaque-test-signature")
    );
    assert_eq!(response.usage.input_tokens, 5_000_000_000);
    assert_eq!(response.usage.cached_input_tokens, Some(4_000_000_000));
    assert_eq!(response.usage.cache_creation_input_tokens, Some(2));
    assert_eq!(response.usage.reasoning_output_tokens, Some(3));
    assert_eq!(response.logprobs, Some(json!({"content":[]})));
    assert_eq!(response.fidelity, Some(decision()));
    let assistant = response.assistant.unwrap();
    let replay = assistant.replay.clone().unwrap();
    assert_eq!(replay["assistantMessageId"], "turn-fixture");
    assert!(replay["items"][1]["content"][0].get("logprobs").is_none());
    assert!(
        replay["items"][1]["content"][0]["extensions"]["openai.chat"]
            .get("logprobs")
            .is_none()
    );
    assert_eq!(
        replay["items"][1]["content"][0]["extensions"]["openai.chat"]["retained"],
        true
    );
    let request = ChatRequest::builder()
        .model("fixture-model")
        .messages(vec![Message::from(assistant)])
        .build();
    let canonical = serde_json::to_value(chat::request(&request).unwrap()).unwrap();
    assert_eq!(canonical["input"], replay["items"]);
}

#[test]
fn shared_stream_projection_delivers_fidelity_once_and_retains_final_completion() {
    let mut projector = ChatProjection::default();
    let mut initial = response();
    initial.output.clear();
    initial.status = tokedex_core::ir::ResponseStatus::InProgress;
    let created = event("response.created", json!({"response":initial}));
    assert!(projector.push(&created, decision()).unwrap().is_none());
    let text = event(
        "response.output_text.delta",
        json!({
            "itemId":"message-fixture","outputIndex":0,"contentIndex":0,"delta":"answer",
            "extensions":{"openai.chat":{"logprobs":{"content":[]}}}
        }),
    );
    let delta = projector.push(&text, decision()).unwrap().unwrap();
    assert_eq!(delta.text.as_deref(), Some("answer"));
    assert_eq!(delta.fidelity, Some(decision()));
    assert_eq!(delta.usage.unwrap().input_tokens, 5_000_000_000);
    assert_eq!(delta.logprobs, Some(json!({"content":[]})));
    assert!(
        projector
            .push(&text, decision())
            .unwrap()
            .unwrap()
            .fidelity
            .is_none()
    );
    assert!(projector.take_completion().is_none());
    let completed = event("response.completed", json!({"response":response()}));
    let delta = projector.push(&completed, decision()).unwrap().unwrap();
    assert_eq!(delta.finish_reason, Some(FinishReason::Stop));
    assert!(delta.assistant.is_some());
    let complete = projector.take_completion().unwrap();
    assert_eq!(complete.text, "answer");
    assert_eq!(complete.fidelity, Some(decision()));
    assert_eq!(complete.assistant, delta.assistant);
    assert!(projector.take_completion().is_none());
}

#[test]
fn typed_tool_deltas_preserve_identity_signatures_and_argument_fragments() {
    let added = event(
        "response.output_item.added",
        json!({"outputIndex":3,"item":{
            "type":"function_call","id":"item-fixture","assistantMessageId":"turn-fixture",
            "callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"",
            "providerState":[{"type":"google.thought_signature","signature":"opaque-test-signature","encoding":"base64"}]
        }}),
    );
    let delta = chat::delta(&added)
        .unwrap()
        .unwrap()
        .tool_call_delta
        .unwrap();
    assert_eq!(delta.index, 3);
    assert_eq!(delta.id.as_deref(), Some("call-fixture"));
    assert_eq!(delta.name.as_deref(), Some("lookup"));
    assert_eq!(delta.signature.as_deref(), Some("opaque-test-signature"));
    assert_eq!(delta.arguments_chunk.as_deref(), Some(""));
    let arguments = event(
        "response.function_call_arguments.delta",
        json!({
            "itemId":"item-fixture","outputIndex":3,"delta":"{\"key\":"
        }),
    );
    let delta = chat::delta(&arguments)
        .unwrap()
        .unwrap()
        .tool_call_delta
        .unwrap();
    assert_eq!(delta.arguments_chunk.as_deref(), Some("{\"key\":"));
    assert!(delta.id.is_none());
}

#[test]
fn chat_projects_initial_arguments_replays_and_done_only_values_once_per_call() {
    let mut public = tokedex_codecs::public_wire::ChatProjector::new("fixture");
    let mut portable = ChatProjection::default();
    let mut initial = response();
    initial.output.clear();
    initial.status = tokedex_core::ir::ResponseStatus::InProgress;
    let opened = event("response.created", json!({"response":initial}));
    public.project(&opened).unwrap();
    portable.push(&opened, decision()).unwrap();
    let item = |index: u64, arguments: &str| {
        json!({"outputIndex":index,"item":{
            "type":"function_call","id":format!("item-{index}"),"assistantMessageId":"turn",
            "callId":format!("call-{index}"),"callIdSource":"provider","name":"lookup","arguments":arguments
        }})
    };
    let added = |index, args| event("response.output_item.added", item(index, args));
    let delta = |index: u64, text: &str| {
        event(
            "response.function_call_arguments.delta",
            json!({"itemId":format!("item-{index}"),"outputIndex":index,"delta":text}),
        )
    };
    let done = |index: u64, text: &str| {
        event(
            "response.function_call_arguments.done",
            json!({"itemId":format!("item-{index}"),"outputIndex":index,"name":"lookup","value":text}),
        )
    };
    for (packet, expected) in [
        (added(0, "{\"x\":"), Some((0, "{\"x\":"))),
        (added(1, ""), Some((1, ""))),
        (delta(0, ""), Some((0, ""))),
        (delta(0, "{\"x\":"), None),
        (done(1, "{}"), Some((1, "{}"))),
        (delta(0, "{\"x\":"), Some((0, "{\"x\":"))),
        (delta(0, "1}}"), Some((0, "1}}"))),
        (done(0, "{\"x\":{\"x\":1}}"), None),
        (added(2, ""), Some((2, ""))),
        (
            event("response.output_item.done", item(2, "{}")),
            Some((2, "{}")),
        ),
        (added(3, r#"{"x":1}"#), Some((3, r#"{"x":1}"#))),
        (added(4, r#"{"x":"#), Some((4, r#"{"x":"#))),
        (delta(3, r#"{"x":"#), None),
        (delta(4, "{"), Some((4, "{"))),
        (delta(3, ""), Some((3, ""))),
        (delta(3, "1"), None),
        (delta(4, r#""y":1}}"#), Some((4, r#""y":1}}"#))),
        (delta(3, "}"), None),
        (done(3, r#"{"x":1}"#), None),
        (done(4, r#"{"x":{"y":1}}"#), None),
    ] {
        let chunks = public.project(&packet).unwrap();
        let calls: Vec<_> = chunks
            .iter()
            .flat_map(|c| &c.choices)
            .flat_map(|c| c.delta.tool_calls.iter().flatten())
            .map(|c| {
                (
                    c.index as u32,
                    c.function.as_ref().unwrap().arguments.as_deref().unwrap(),
                )
            })
            .collect();
        assert_eq!(calls, expected.as_slice());
        let fragment = portable
            .push(&packet, decision())
            .unwrap()
            .and_then(|d| d.tool_call_delta);
        assert_eq!(
            fragment
                .as_ref()
                .map(|c| (c.index, c.arguments_chunk.as_deref().unwrap())),
            expected
        );
    }

    let signature = event(
        "response.provider_replay_state.added",
        json!({"itemId":"item-0","outputIndex":0,
            "state":{"type":"google.thought_signature","signature":"opaque-test-signature","encoding":"base64"}}),
    );
    let chunks = public.project(&signature).unwrap();
    let delta = json!(chunks[0].choices[0].delta);
    assert_eq!(delta["tool_calls"][0]["function"], json!({}));
}

#[test]
fn incomplete_turns_and_stream_errors_cannot_claim_appendable_assistants() {
    let mut response = response();
    response.status = tokedex_core::ir::ResponseStatus::Incomplete;
    assert!(chat::response(&response, None).unwrap().assistant.is_none());
    let terminal = event("response.incomplete", json!({"response":response}));
    assert!(matches!(terminal.event, StreamEvent::ResponseIncomplete(_)));
    let mut projector = ChatProjection::default();
    assert!(
        projector
            .push(&terminal, decision())
            .unwrap()
            .unwrap()
            .assistant
            .is_none()
    );
    assert!(projector.take_completion().is_some());
    let error = event(
        "error",
        json!({"error":{"code":"fixture-error","message":"fixture failure"}}),
    );
    assert!(chat::delta(&error).is_err());
}

#[test]
fn mistral_thinking_and_native_termination_survive_typed_chat_projection() {
    let policy = NativePolicy {
        provider: "mistral".into(),
        dialect: "openai.chat-completions".into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: chat_wire_host("mistral").unwrap(),
    };
    for (closed, native_finish, finish, appendable) in [
        (true, "stop", FinishReason::Stop, true),
        (false, "stop", FinishReason::Stop, false),
        (true, "model_length", FinishReason::Length, false),
    ] {
        let content = json!([
            {"type":"thinking","thinking":[{"type":"text","text":"Consider carefully."}],"closed":closed},
            {"type":"text","text":"Answer."}
        ]);
        let usage = json!({"prompt_tokens":2,"completion_tokens":3,"total_tokens":5});
        let raw = json!({"id":"fixture-response","model":"fixture-model","choices":[{
            "index":0,"message":{"role":"assistant","content":content},"finish_reason":native_finish
        }],"usage":usage});
        let canonical = CanonicalResponse::from_value(
            decode_response(&raw, &policy, "fixture-public").unwrap(),
        )
        .unwrap();
        let buffered = chat::response(&canonical, None).unwrap();
        assert_eq!(buffered.text, "Answer.");
        assert_eq!(buffered.reasoning.as_deref(), Some("Consider carefully."));
        assert_eq!(buffered.finish_reason, finish);
        assert_eq!(buffered.assistant.is_some(), appendable);
        if let Some(assistant) = &buffered.assistant {
            assert_eq!(
                assistant.replay.as_ref().unwrap()["items"],
                serde_json::to_value(&canonical.output).unwrap()
            );
        }

        let mut decoder = NativeStreamDecoder::new(policy.clone(), "fixture-public".into());
        let mut events = decoder
            .push(&json!({"id":"fixture-response","choices":[{
                "index":0,"delta":{"role":"assistant","content":content},"finish_reason":native_finish
            }],"usage":usage}))
            .unwrap();
        events.extend(decoder.finish().unwrap().0);
        let mut projection = ChatProjection::default();
        let deltas = events
            .into_iter()
            .filter_map(|event| {
                projection
                    .push(
                        &CanonicalStreamEvent::from_value(event).unwrap(),
                        decision(),
                    )
                    .unwrap()
            })
            .collect::<Vec<_>>();
        let terminal = deltas.last().unwrap();
        assert_eq!(terminal.finish_reason, Some(finish));
        assert_eq!(terminal.assistant.is_some(), appendable);
        let completion = projection.take_completion().unwrap();
        assert_eq!(completion.text, buffered.text);
        assert_eq!(completion.reasoning, buffered.reasoning);
        assert_eq!(completion.usage, buffered.usage);
        assert_eq!(completion.assistant.is_some(), appendable);
    }
    // Mistral's failed turn is an upstream error, never a typed Chat completion.
    let raw = json!({"id":"fixture-response","model":"fixture-model","choices":[{
        "index":0,"message":{"role":"assistant","content":"partial"},"finish_reason":"error"
    }]});
    assert!(decode_response(&raw, &policy, "fixture-public").is_err());
}
