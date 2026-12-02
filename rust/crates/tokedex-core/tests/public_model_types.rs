//! Public model types preserve wire spelling while restricting output-only state.

use serde_json::{Value, json};
use tokedex_core::{
    ir::{
        CanonicalStreamEvent, InputItem, InputItemKind, OutputItem, OutputItemKind,
        ProviderReplayState, StreamEvent,
    },
    types::{AssistantMessage, Message},
};

#[test]
fn completed_assistant_messages_reject_other_roles_and_append_without_changes() {
    let wire = json!({
        "role": "assistant", "content": "answer", "refusal": "reason",
        "toolCalls": [], "reasoning": "thinking", "reasoningSignature": "fixture-signature",
        "replay": {"schemaVersion": 1, "assistantMessageId": "turn", "items": []}
    });
    let assistant: AssistantMessage = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(assistant.content, "answer".into());
    assert_eq!(serde_json::to_value(&assistant).unwrap(), wire);
    let history: Message = assistant.into();
    assert_eq!(serde_json::to_value(history).unwrap(), wire);
    assert!(
        serde_json::from_value::<AssistantMessage>(json!({"role":"user","content":"hi"})).is_err()
    );
    assert!(
        AssistantMessage::try_from(Message::User {
            content: "hi".into()
        })
        .is_err()
    );
}

#[test]
fn output_items_require_ids_and_assistant_message_identity() {
    let wire = json!({
        "type":"message", "id":"message", "role":"assistant", "content":"answer",
        "assistantMessageId":"turn", "phase":null, "idSource":"provider"
    });
    let output: OutputItem = serde_json::from_value(wire.clone()).unwrap();
    let OutputItemKind::Message(message) = &output.item else {
        panic!("typed message")
    };
    assert_eq!(output.id, "message");
    assert_eq!(message.assistant_message_id, "turn");
    assert_eq!(serde_json::to_value(&output).unwrap(), wire);
    let history: InputItem = output.into();
    assert!(matches!(history.item, InputItemKind::Message(_)));
    assert_eq!(serde_json::to_value(history).unwrap(), wire);

    for field in ["id", "assistantMessageId"] {
        let mut missing = wire.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(
            serde_json::from_value::<OutputItem>(missing).is_err(),
            "{field}"
        );
    }
    let mut user = wire;
    user["role"] = json!("user");
    assert!(serde_json::from_value::<OutputItem>(user).is_err());
    assert!(
        serde_json::from_value::<OutputItem>(json!({"type":"item_reference","id":"prior"}))
            .is_err()
    );
}

#[test]
fn output_tool_calls_preserve_replay_state_when_used_as_input() {
    let wire = json!({
        "type":"function_call", "id":"item", "assistantMessageId":"turn",
        "callId":"call", "callIdSource":"provider", "name":"lookup", "arguments":"{}",
        "providerState":[{"type":"google.thought_signature","signature":"fixture-signature","encoding":"base64"}]
    });
    let output: OutputItem = serde_json::from_value(wire.clone()).unwrap();
    let OutputItemKind::FunctionCall(call) = &output.item else {
        panic!("typed call")
    };
    assert!(matches!(
        call.provider_state.as_ref().unwrap()[0],
        ProviderReplayState::GoogleThoughtSignature { .. }
    ));
    let input: InputItem = output.into();
    assert_eq!(serde_json::to_value(input).unwrap(), wire);
    let response = serde_json::from_value(json!({
        "id":"response", "object":"response", "provider":"fixture", "model":"fixture",
        "createdAt":1.0, "status":"completed", "output":[wire],
    }))
    .unwrap();
    let calls = tokedex_core::ir::function_calls(&response);
    assert_eq!(calls[0].id, "item");
    assert_eq!(calls[0].call_id, "call");
    assert_eq!(calls[0].arguments, "{}");
}

#[test]
fn stream_events_expose_typed_fields_without_changing_wire_values() {
    let examples = [
        json!({"type":"response.output_text.delta","sequenceNumber":4,"responseId":"response",
            "outputIndex":0,"itemId":"message","contentIndex":1,"delta":"hello",
            "obfuscation":"padding", "extensions":{"fixture":{"flag":true}}}),
        json!({"type":"response.function_call_arguments.done","sequenceNumber":5,"responseId":"response",
            "outputIndex":1,"itemId":"call","name":"lookup","value":"{}"}),
        json!({"type":"response.provider_replay_state.added","sequenceNumber":6,"responseId":"response",
            "outputIndex":0,"itemId":"message","contentIndex":1,
            "state":{"type":"google.thought_signature","signature":"fixture-signature","encoding":"base64"}}),
        json!({"type":"error","sequenceNumber":7,"responseId":"response",
            "error":{"code":"fixture_error","message":"failed","param":null}}),
        json!({"type":"opaque","sequenceNumber":8,"responseId":"response",
            "dialect":"fixture.native","nativeType":"future.event","data":{"opaque":[1,null,"x"]}}),
    ];
    for wire in examples {
        let event = CanonicalStreamEvent::from_value(wire.clone()).unwrap();
        assert_eq!(event.kind(), wire["type"].as_str().unwrap());
        assert_eq!(event.response_id, "response");
        match &event.event {
            StreamEvent::TextDelta(delta) => assert_eq!(delta.delta.as_deref(), Some("hello")),
            StreamEvent::FunctionCallArgumentsDone(done) => {
                assert_eq!(done.name.as_deref(), Some("lookup"))
            }
            StreamEvent::ProviderReplayStateAdded(state) => {
                assert_eq!(state.content_index, Some(1))
            }
            StreamEvent::Error(error) => {
                assert_eq!(error.error.param, tokedex_core::ir::Presence::Null)
            }
            StreamEvent::Opaque(opaque) => assert_eq!(opaque.data["opaque"][1], Value::Null),
            _ => panic!("unexpected fixture"),
        }
        assert_eq!(serde_json::to_value(event).unwrap(), wire);
    }
}

#[test]
fn typed_events_reject_unknown_and_malformed_payloads() {
    let wire = json!({"type":"response.output_text.delta","sequenceNumber":1,"responseId":"response",
        "outputIndex":0,"itemId":"message","contentIndex":0,"delta":"hello"});
    let mut unknown = wire.clone();
    unknown["unexpected"] = json!(true);
    assert!(CanonicalStreamEvent::from_value(unknown).is_err());
    let mut wrong_type = wire.clone();
    wrong_type["delta"] = json!(3);
    assert!(serde_json::from_value::<CanonicalStreamEvent>(wrong_type).is_err());
    let mut missing_identity = wire.clone();
    missing_identity["itemId"] = json!("");
    assert!(CanonicalStreamEvent::from_value(missing_identity).is_err());
    let mut unknown_event = wire;
    unknown_event["type"] = json!("response.future");
    assert!(serde_json::from_value::<CanonicalStreamEvent>(unknown_event).is_err());
}

#[test]
fn canonical_reasoning_controls_preserve_presence_and_numeric_effort() {
    use tokedex_core::ir::{Presence, ReasoningConfig, ReasoningEffort};
    for effort in [
        json!("none"),
        json!("minimal"),
        json!("max"),
        json!(17),
        json!(0.25),
        json!(9_007_199_254_740_993u64),
        Value::Null,
    ] {
        let wire = json!({"effort":effort,"mode":"provider-native-mode","summary":"concise",
            "context":"current_turn","display":"omitted","budgetTokens":null,"includeThoughts":false});
        let reasoning: ReasoningConfig = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(&reasoning).unwrap(), wire);
        assert!(matches!(reasoning.budget_tokens, Presence::Null));
        if effort.is_number() {
            assert!(matches!(
                reasoning.effort,
                Presence::Value(ReasoningEffort::Number(_))
            ));
        }
    }
    assert_eq!(
        serde_json::to_value(ReasoningConfig::default()).unwrap(),
        json!({})
    );
    assert!(ReasoningEffort::try_from(f64::NAN).is_err());
    for invalid in [
        json!({"effort":true}),
        json!({"effort":"unrecognized"}),
        json!({"summary":"unrecognized"}),
        json!({"context":"unrecognized"}),
        json!({"display":"unrecognized"}),
    ] {
        assert!(serde_json::from_value::<ReasoningConfig>(invalid).is_err());
    }
}
