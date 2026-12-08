//! Gemini marks an answer cut off at the output limit with an opaque continuation token.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{MessagesThinkingOrigin, NativePolicy, decode_response};

fn policy() -> NativePolicy {
    NativePolicy {
        provider: "google".into(),
        dialect: "google.generate-content".into(),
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
    }
}

fn cut_off(token: Value) -> Value {
    // Thinking spent a 64-token budget: one empty text part and an opaque resume token.
    json!({"responseId":"native-cut-off-response","modelVersion":"fixture-model","candidates":[
        {"index":0,"content":{"role":"model","parts":[{"text":""}]},"finishReason":"MAX_TOKENS","continuationToken":token}]})
}

#[test]
fn an_answer_cut_off_at_the_output_limit_is_read_without_its_continuation_token() {
    let response =
        decode_response(&cut_off(json!("b3BhcXVl")), &policy(), "fixture-model").unwrap();
    assert_eq!(response["status"], "incomplete");
    assert!(!response.to_string().contains("b3BhcXVl"));
    assert!(decode_response(&cut_off(json!(7)), &policy(), "fixture-model").is_err());
}
