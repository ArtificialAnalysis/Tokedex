//! A replayed reasoning summary on the way to Gemini.
//!
//! The TypeScript reference is `codecs/src/google/canonical.test.ts` ("a replayed reasoning
//! summary"). Grok Build sends a Gemini reasoning item back with its text copied into the
//! summary; that summary adds nothing and is dropped. Any other replayed summary is refused.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, encode_request},
    public_wire::decode_responses_request,
};
use tokedex_core::errors::RouterError;

fn recorded() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/fixtures/grok_build_gemini_second_turn_request.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    let mut body: Value = serde_json::from_str(&text).expect("recorded request json");
    // The bare codec has no Group whose effort domain admits the recorded effort.
    body.as_object_mut().unwrap().remove("reasoning");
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
        provider: "google".into(),
        dialect: "google.generate-content".into(),
        model: "fixture-gemini".into(),
        catalogue_model: None,
        max_output_tokens: Some(1024),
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

fn encode(body: &Value, fidelity: &str) -> Result<Value, Vec<Value>> {
    let mut request = serde_json::to_value(decode_responses_request(body).unwrap()).unwrap();
    request["fidelity"] = json!(fidelity);
    encode_request(&request, &policy()).map_err(|error| match error {
        RouterError::FidelityError(error) => serde_json::to_value(error.issues)
            .unwrap()
            .as_array()
            .unwrap()
            .clone(),
        other => panic!("expected a fidelity error: {other:?}"),
    })
}

#[test]
fn a_summary_that_repeats_its_reasoning_text_is_dropped() {
    let body = recorded();
    let index = reasoning_index(&body);
    let thought = body["input"][index]["content"][0]["text"].clone();
    // Strict refuses only what the bare codec cannot admit: nothing on the reasoning item.
    if let Err(issues) = encode(&body, "strict") {
        let on_reasoning = format!("$.input[{index}]");
        assert!(
            !issues
                .iter()
                .any(|issue| issue["path"].as_str().unwrap().starts_with(&on_reasoning)),
            "{issues:?}"
        );
    }
    // The bare codec has no Group admission for the recorded unsigned call: best effort.
    let sent = encode(&body, "best_effort").unwrap();
    let contents = sent["contents"].as_array().unwrap();
    let model = contents
        .iter()
        .find(|content| content["role"] == "model")
        .unwrap();
    assert_eq!(model["parts"][0], json!({"text": thought, "thought": true}));
    assert_eq!(
        sent["contents"]
            .to_string()
            .matches(&thought.to_string())
            .count(),
        1,
        "the thought is sent once"
    );
}

#[test]
fn a_summary_that_says_something_else_is_still_refused() {
    let mut body = recorded();
    let index = reasoning_index(&body);
    body["input"][index]["summary"] =
        json!([{"type": "summary_text", "text": "A summary of other work."}]);
    for fidelity in ["strict", "best_effort"] {
        let issues = encode(&body, fidelity).unwrap_err();
        let refused: Vec<_> = issues
            .iter()
            .map(|issue| (issue["code"].clone(), issue["path"].clone()))
            .collect();
        assert_eq!(
            refused,
            vec![(
                json!("provider.fidelity.google.reasoning_summary_replay"),
                json!(format!("$.input[{index}].summary"))
            )],
            "{fidelity}"
        );
    }
}
