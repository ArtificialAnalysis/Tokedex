//! Kimi Code's replayed reasoning on the way to a Chat Completions host.
//!
//! The TypeScript reference is `codecs/src/openai-chat/provider-canonical.hosts.test.ts`
//! ("Kimi Code's replayed reasoning"). Kimi Code sends a reasoning item back whose only summary
//! part is empty; it has nothing to replay, and the tool turn goes through. A summary that says
//! something is still refused.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, encode_request},
    public_wire::decode_responses_request,
};
use tokedex_core::errors::RouterError;

fn recorded() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/fixtures/kimi_code_chat_second_turn_request.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    let mut body: Value = serde_json::from_str(&text).expect("recorded request json");
    // The bare codec has no Group admission for the prompt cache key, which hosts drop as a degradation.
    body.as_object_mut().unwrap().remove("prompt_cache_key");
    body
}

fn reasoning_index(body: &Value) -> usize {
    body["input"]
        .as_array()
        .unwrap()
        .iter()
        .position(|item| item["type"] == "reasoning")
        .unwrap()
}

fn policy() -> NativePolicy {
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
        chat_wire: None,
    }
}

fn messages(body: &Value) -> Result<Vec<Value>, Vec<Value>> {
    let request = serde_json::to_value(decode_responses_request(body).unwrap()).unwrap();
    encode_request(&request, &policy())
        .map(|sent| sent["messages"].as_array().unwrap().clone())
        .map_err(|error| match error {
            RouterError::FidelityError(error) => serde_json::to_value(error.issues)
                .unwrap()
                .as_array()
                .unwrap()
                .clone(),
            other => panic!("expected a fidelity error: {other:?}"),
        })
}

#[test]
fn an_empty_summary_replays_nothing_and_keeps_the_tool_turn() {
    let body = recorded();
    let index = reasoning_index(&body);
    assert_eq!(
        body["input"][index],
        json!({"type": "reasoning", "summary": [{"type": "summary_text", "text": ""}]})
    );
    let sent = messages(&body).unwrap();
    let roles: Vec<_> = sent.iter().map(|message| message["role"].clone()).collect();
    assert_eq!(
        roles,
        vec![
            json!("developer"),
            json!("user"),
            json!("assistant"),
            json!("tool")
        ]
    );
    assert_eq!(sent[2]["tool_calls"][0]["function"]["name"], "Write");
    assert_eq!(sent[2]["reasoning_content"], "");
    assert!(
        sent[3]["content"]
            .as_str()
            .unwrap()
            .starts_with("Wrote 20 bytes to /work/hello.py<system>"),
        "{}",
        sent[3]
    );
}

#[test]
fn a_summary_that_says_something_is_still_refused() {
    let mut body = recorded();
    let index = reasoning_index(&body);
    body["input"][index]["summary"] =
        json!([{"type": "summary_text", "text": "Writing the file."}]);
    let issues = messages(&body).unwrap_err();
    let refused: Vec<_> = issues
        .iter()
        .map(|issue| (issue["path"].clone(), issue["feature"].clone()))
        .collect();
    assert_eq!(
        refused,
        vec![(
            json!(format!("$.input[{index}]")),
            json!("reasoning summary/encrypted content")
        )]
    );
}

/// OpenCode sends the router's plain reasoning envelope back with its text as the summary.
#[test]
fn a_summary_repeating_the_router_envelope_replays_its_text() {
    use base64::Engine as _;
    use tokedex_codecs::canonical::{ChatReasoningReplay, chat_reasoning_replay};
    let text = "Simple task. Create hello.py, run it.";
    let envelope = format!(
        "tokedex.plain-reasoning.v1:{}",
        base64::engine::general_purpose::STANDARD.encode(text)
    );
    let item = |summary: &str, content: &[&str]| {
        json!({
            "type": "reasoning", "id": "rs_1", "assistantMessageId": "a1", "encryptedContent": envelope,
            "content": content.iter().map(|part| json!({"type": "reasoning_text", "text": part})).collect::<Vec<_>>(),
            "summary": [{"type": "summary_text", "text": summary}],
        })
    };
    assert!(matches!(
        chat_reasoning_replay(&item(text, &[]), true),
        Some(ChatReasoningReplay::Text(replayed)) if replayed == text
    ));
    assert!(chat_reasoning_replay(&item("Something else.", &[]), true).is_none());
    assert!(chat_reasoning_replay(&item(text, &[]), false).is_none());
    // Grok Build sends it back with its text as both the summary and the content.
    assert!(matches!(
        chat_reasoning_replay(&item(text, &[text]), true),
        Some(ChatReasoningReplay::Text(replayed)) if replayed == text
    ));
    assert!(matches!(
        chat_reasoning_replay(&item(text, &["Something else."]), true),
        Some(ChatReasoningReplay::Mismatch)
    ));
    assert!(chat_reasoning_replay(&item("Something else.", &[text]), true).is_none());
}
