//! The no-replay-state marker on the public Responses wire.
//!
//! The TypeScript reference is `codecs/src/responses/public-canonical.test.ts` ("the
//! no-replay-state marker"). A router-issued reasoning item with no replay state of its
//! own (a Gemini thought, a Cohere thinking block) carries this exact, empty marker to a
//! client that asked for encrypted reasoning; it is dropped on the way in and never
//! reaches a provider.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, encode_request},
    cohere,
    public_wire::*,
};
use tokedex_core::ir::CanonicalResponse;

const MARKER: &str = "tokedex.no-replay-state.v1:";
const THOUGHT: &str = "Plan: answer briefly.";

fn router_id() -> String {
    format!("rs_tokedex_{}", "a".repeat(32))
}

fn response(output: Value) -> CanonicalResponse {
    serde_json::from_value(json!({"id":"response-fixture","object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":"completed","termination":{"reason":"stop"},"output":output})).unwrap()
}

fn thought(id: &str) -> Value {
    json!({"type":"reasoning","id":id,"idSource":"router","assistantMessageId":"turn-fixture","status":"completed","content":[{"type":"reasoning_text","text":THOUGHT}],"summary":[]})
}

fn asked() -> ResponsesEgressOptions {
    ResponsesEgressOptions {
        encrypted_reasoning_requested: true,
    }
}

fn wire_item(item: Value, options: ResponsesEgressOptions) -> Value {
    serde_json::to_value(
        encode_responses_response_with(&response(json!([item])), "m", options).unwrap(),
    )
    .unwrap()["output"][0]
        .clone()
}

fn replay(item: &Value) -> Result<Value, String> {
    let body = json!({"model":"m","store":false,"include":["reasoning.encrypted_content"],"input":[
        {"type":"message","role":"user","content":"hi"},
        item,
        {"type":"message","role":"user","content":"again"}
    ]});
    decode_responses_request(&body)
        .map(|request| serde_json::to_value(request).unwrap())
        .map_err(|error| error.to_string())
}

fn policy(provider: &str, dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: "fixture-model".into(),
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

#[test]
fn a_stateless_router_thought_is_marked_only_when_encrypted_reasoning_was_asked() {
    let item = wire_item(thought(&router_id()), asked());
    assert_eq!(item["encrypted_content"], MARKER);
    assert_eq!(
        item["content"],
        json!([{"type":"reasoning_text","text":THOUGHT}])
    );
    assert!(
        wire_item(thought(&router_id()), ResponsesEgressOptions::default())
            .get("encrypted_content")
            .is_none()
    );
    assert!(
        wire_item(thought("rs_provider"), asked())
            .get("encrypted_content")
            .is_none()
    );
    let mut signed = thought(&router_id());
    signed["providerState"] = json!([{"type":"anthropic.thinking","signature":"sig"}]);
    assert_eq!(
        wire_item(signed, asked())["encrypted_content"],
        "tokedex.anthropic-thinking.v1:sig"
    );
}

#[test]
fn the_marker_is_dropped_on_the_way_back_and_a_malformed_or_foreign_one_is_refused() {
    let request = replay(&wire_item(thought(&router_id()), asked())).unwrap();
    let replayed = &request["input"][1];
    assert_eq!(replayed["type"], "reasoning");
    assert!(replayed.get("encryptedContent").is_none());
    assert!(replayed.get("providerState").is_none());
    for (id, carried, message) in [
        (
            router_id(),
            format!("{MARKER}payload"),
            "malformed no-replay-state marker",
        ),
        (
            router_id(),
            "tokedex.no-replay-state.v2:".into(),
            "malformed no-replay-state marker",
        ),
        (
            "rs_provider".into(),
            MARKER.into(),
            "the router did not issue",
        ),
    ] {
        let error =
            replay(&json!({"type":"reasoning","id":id,"summary":[],"encrypted_content":carried}))
                .unwrap_err();
        assert!(error.contains(message), "{error}");
    }
}

#[test]
fn a_gemini_thought_replays_without_the_marker() {
    let request = replay(&wire_item(thought(&router_id()), asked())).unwrap();
    let body = encode_request(&request, &policy("google", "google.generate-content")).unwrap();
    let sent = body.to_string();
    assert!(!sent.contains("no-replay-state"), "{sent}");
    assert!(sent.contains(THOUGHT), "{sent}");
}

#[test]
fn a_cohere_thought_replays_without_the_marker() {
    let decoded = cohere::decode_response(
        &json!({"id":"r","finish_reason":"COMPLETE","message":{"role":"assistant","content":[
            {"type":"thinking","thinking":THOUGHT},{"type":"text","text":"Hello."}
        ]}}),
        "fixture-reasoner",
    )
    .unwrap();
    let reasoning = decoded["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "reasoning")
        .unwrap()
        .clone();
    let item = wire_item(reasoning, asked());
    assert_eq!(item["encrypted_content"], MARKER);
    let request = replay(&item).unwrap();
    let sent = cohere::encode(&request, false).unwrap().to_string();
    assert!(!sent.contains("no-replay-state"), "{sent}");
    assert!(sent.contains(THOUGHT), "{sent}");
}

#[test]
fn provider_bytes_that_look_like_a_router_envelope_round_trip_exactly() {
    for id in ["rs_provider_fixture".to_owned(), router_id()] {
        for carried in [MARKER, "tokedex.bedrock-reasoning.v1:provider-bytes"] {
            let owned = json!({"type":"reasoning","id":id,"idSource":"provider","assistantMessageId":"turn-fixture","status":"completed","content":[],"summary":[],"encryptedContent":carried,"providerState":[{"type":"openai.reasoning","itemId":id,"encryptedContent":carried}]});
            let item = wire_item(owned, asked());
            assert_eq!(
                item["encrypted_content"],
                format!(
                    "tokedex.opaque-encrypted-content.v1:{}",
                    serde_json::to_string(carried).unwrap()
                ),
                "{id} {carried}"
            );
            let request = replay(&item).unwrap();
            let replayed = &request["input"][1];
            assert_eq!(replayed["id"], json!(id));
            assert_eq!(replayed["encryptedContent"], carried, "{id} {carried}");
            assert_eq!(
                replayed["providerState"],
                json!([{"type":"openai.reasoning","itemId":id,"encryptedContent":carried}]),
                "{id} {carried}"
            );
        }
    }
}

#[test]
fn a_malformed_opaque_escape_is_refused() {
    for carried in [
        "tokedex.opaque-encrypted-content.v1:",
        "tokedex.opaque-encrypted-content.v1:\"\"",
    ] {
        let error = replay(&json!({"type":"reasoning","id":"rs_provider","summary":[],"encrypted_content":carried})).unwrap_err();
        assert!(
            error.contains("invalid opaque encrypted content envelope"),
            "{error}"
        );
    }
}
