//! Message names and the instructions role on the way to a Chat Completions host.
//!
//! The TypeScript reference is `codecs/src/openai-chat/provider-canonical.hosts.test.ts`
//! ("Chat message names"). Each message keeps its name, instructions sent as `system` included,
//! and two names in one assistant group are refused.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{MessagesThinkingOrigin, NativePolicy, encode_request};
use tokedex_core::errors::RouterError;

fn policy(chat_wire: Option<Value>) -> NativePolicy {
    NativePolicy {
        provider: "fixture-host".into(),
        dialect: "openai.chat-completions".into(),
        model: "host-model".into(),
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
        chat_wire,
    }
}

fn named() -> Vec<Value> {
    vec![
        json!({"type": "message", "role": "developer", "name": "lead", "content": "Use the tools."}),
        json!({"type": "message", "role": "user", "name": "ana", "content": "Hi"}),
        json!({"type": "message", "role": "assistant", "assistantMessageId": "a1", "name": "helper",
            "content": [{"type": "output_text", "text": "Hel", "annotations": []}]}),
        json!({"type": "message", "role": "assistant", "assistantMessageId": "a1", "name": "helper",
            "content": [{"type": "output_text", "text": "lo", "annotations": []}]}),
    ]
}

fn messages(input: Vec<Value>, chat_wire: Option<Value>) -> Result<Value, RouterError> {
    let request = json!({"model": "host-model", "instructions": "Be brief.", "input": input});
    encode_request(&request, &policy(chat_wire)).map(|body| body["messages"].clone())
}

#[test]
fn each_message_keeps_its_name() {
    for (chat_wire, role) in [
        (None, "developer"),
        (
            Some(json!({"providerId": "fixture-host", "instructionsRole": "system"})),
            "system",
        ),
    ] {
        assert_eq!(
            messages(named(), chat_wire).unwrap(),
            json!([
                {"role": role, "content": "Be brief."},
                {"role": role, "content": "Use the tools.", "name": "lead"},
                {"role": "user", "content": "Hi", "name": "ana"},
                {"role": "assistant", "content": "Hello", "name": "helper"},
            ]),
            "{role}"
        );
    }
}

#[test]
fn two_names_in_one_assistant_group_are_refused() {
    let mut input = named();
    input[3]["name"] = json!("other");
    let Err(RouterError::FidelityError(error)) = messages(input, None) else {
        panic!("expected a fidelity error");
    };
    let issues = serde_json::to_value(error.issues).unwrap();
    assert_eq!(issues[0]["path"], "$.input[3].name");
    assert_eq!(
        issues[0]["feature"],
        "conflicting assistant names in one group"
    );
}
