//! Responses item ids across a model switch.
//!
//! The TypeScript reference is `codecs/src/responses/public-canonical.test.ts` ("Responses
//! item ids across a model switch"). A client that switches model echoes the ids the router
//! minted for the previous provider; OpenAI receives only the ids it issued.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, encode_request},
    public_wire::decode_responses_request,
};

const ROUTER_CALL: &str = "call_d06a420b280b4993883a0b13ec783f16";
const ROUTER_MESSAGE: &str = "msg_35aaf2e30a1b4601a9cee810e2bc85c0";
const OPENAI_CALL: &str = "fc_0412c0d6e3b41f3a00693a1f2c66c88190a0a7b1d1a9f0b2c1";

fn openai_policy() -> NativePolicy {
    NativePolicy {
        provider: "openai".into(),
        dialect: "openai.responses".into(),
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
fn sends_openai_the_ids_it_issued_and_none_the_router_minted_for_another_provider() {
    let request = decode_responses_request(&json!({"model":"fixture-model","input":[
        {"type":"message","role":"user","content":"Weather in Canberra?"},
        {"type":"function_call","id":ROUTER_CALL,"call_id":"toolu_fixture","name":"get_weather","arguments":"{}"},
        {"type":"function_call_output","call_id":"toolu_fixture","output":"22C"},
        {"type":"message","id":ROUTER_MESSAGE,"role":"assistant","content":[{"type":"output_text","text":"Sunny.","annotations":[]}]},
        {"type":"function_call","id":OPENAI_CALL,"call_id":"call_fixture","name":"get_weather","arguments":"{}"},
        {"type":"function_call_output","call_id":"call_fixture","output":"23C"}
    ]}))
    .unwrap();
    let body = encode_request(&serde_json::to_value(request).unwrap(), &openai_policy()).unwrap();
    let ids: Vec<Value> = body["input"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.get("id").cloned().unwrap_or(Value::Null))
        .collect();
    assert_eq!(
        ids,
        vec![
            Value::Null,
            Value::Null,
            Value::Null,
            Value::Null,
            json!(OPENAI_CALL),
            Value::Null
        ]
    );
}
