//! Responses output_text logprobs answered to a Chat client.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{NativePolicy, NativeStreamDecoder, decode_response};
use tokedex_codecs::public_wire::{ChatProjector, encode_chat_response};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};

const MODEL: &str = "fixture-public-model";

fn policy() -> NativePolicy {
    NativePolicy {
        provider: "openai".into(),
        dialect: "openai.responses".into(),
        model: "provider-private-model".into(),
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
        chat_wire: None,
    }
}

fn hel() -> Value {
    json!({"token":"Hel","logprob":-0.25,"bytes":[72,101,108],"top_logprobs":[
        {"token":"Hel","logprob":-0.25,"bytes":[72,101,108]},{"token":"Hi","logprob":-1.5,"bytes":[72,105]}
    ]})
}

fn lo() -> Value {
    json!({"token":"lo","logprob":-0.5,"bytes":[108,111],"top_logprobs":[{"token":"lo","logprob":-0.5,"bytes":[108,111]}]})
}

fn bang() -> Value {
    json!({"token":"!","logprob":-0.75,"bytes":null,"top_logprobs":[]})
}

fn chat_logprobs(entries: &[Value]) -> Value {
    json!({"content":entries,"refusal":null})
}

fn response_body(content: Value) -> Value {
    json!({"id":"resp_native","object":"response","model":"provider-private-model","created_at":1,"status":"completed",
        "output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":content}],
        "usage":{"input_tokens":4,"output_tokens":3,"total_tokens":7}})
}

fn buffered(content: Value) -> Result<Value, RouterError> {
    let response = decode_response(&response_body(content), &policy(), MODEL)?;
    let response = CanonicalResponse::from_value(response)?;
    Ok(serde_json::to_value(encode_chat_response(&response, MODEL)?).unwrap())
}

#[test]
fn buffered_every_text_parts_tokens_become_the_choices_logprobs_content_in_order() {
    let wire = buffered(json!([
        {"type":"output_text","text":"Hello","annotations":[],"logprobs":[hel(),lo()]},
        {"type":"output_text","text":"!","annotations":[],"logprobs":[bang()]}
    ]))
    .unwrap();
    assert_eq!(wire["choices"][0]["message"]["content"], "Hello!");
    assert_eq!(
        wire["choices"][0]["logprobs"],
        chat_logprobs(&[hel(), lo(), bang()])
    );
}

#[test]
fn buffered_the_empty_list_openai_sends_when_none_were_asked_for_stays_null() {
    let wire =
        buffered(json!([{"type":"output_text","text":"Hello","annotations":[],"logprobs":[]}]))
            .unwrap();
    assert_eq!(wire["choices"][0]["logprobs"], Value::Null);
}

#[test]
fn buffered_a_token_whose_alternatives_have_alternatives_has_no_chat_carrier() {
    let mut nested = hel();
    nested["top_logprobs"][0]["top_logprobs"] = json!([{"token":"H","logprob":-3.0}]);
    let error =
        buffered(json!([{"type":"output_text","text":"Hel","annotations":[],"logprobs":[nested]}]))
            .expect_err("nested alternatives have no Chat carrier");
    assert!(error.to_string().contains("logprobs"), "{error:?}");
}

fn stream_events(deltas: &[(&str, Vec<Value>)], done_logprobs: Vec<Value>) -> Vec<Value> {
    let common = json!({"output_index":0,"item_id":"msg_1","content_index":0});
    let with = |fields: Value| {
        let mut event = common.clone();
        event
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        event
    };
    let text: String = deltas.iter().map(|(delta, _)| *delta).collect();
    let part = json!({"type":"output_text","text":text,"annotations":[],"logprobs":done_logprobs});
    let item = json!({"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[part]});
    let n = deltas.len();
    let mut events = vec![
        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_native","object":"response","model":"provider-private-model","created_at":1,"status":"in_progress","output":[]}}),
        json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[]}}),
        with(
            json!({"type":"response.content_part.added","sequence_number":2,"part":{"type":"output_text","text":"","annotations":[]}}),
        ),
    ];
    for (index, (delta, logprobs)) in deltas.iter().enumerate() {
        events.push(with(json!({"type":"response.output_text.delta","sequence_number":3 + index,"delta":delta,"logprobs":logprobs})));
    }
    events.extend([
        with(json!({"type":"response.output_text.done","sequence_number":3 + n,"text":text,"logprobs":done_logprobs})),
        with(json!({"type":"response.content_part.done","sequence_number":4 + n,"part":part})),
        json!({"type":"response.output_item.done","sequence_number":5 + n,"output_index":0,"item":item}),
        json!({"type":"response.completed","sequence_number":6 + n,"response":response_body(json!([part]))}),
    ]);
    events
}

fn project(events: Vec<Value>) -> Result<Vec<Value>, RouterError> {
    let policy = policy();
    let mut decoder = NativeStreamDecoder::new(policy.clone(), policy.model.clone());
    let mut projector = ChatProjector::new(MODEL);
    let mut chunks = Vec::new();
    for raw in events {
        for event in decoder.push(&raw)? {
            let event = CanonicalStreamEvent::from_value(event)?;
            for chunk in projector.project(&event)? {
                chunks.push(serde_json::to_value(chunk).unwrap());
            }
        }
    }
    Ok(chunks)
}

#[test]
fn streamed_each_deltas_tokens_ride_its_chunk_and_the_finished_text_does_not_repeat_them() {
    let chunks = project(stream_events(
        &[("Hel", vec![hel()]), ("lo!", vec![lo(), bang()])],
        vec![hel(), lo(), bang()],
    ))
    .unwrap();
    let text: String = chunks
        .iter()
        .filter_map(|chunk| chunk["choices"][0]["delta"]["content"].as_str())
        .collect();
    assert_eq!(text, "Hello!");
    let logprobs: Vec<&Value> = chunks
        .iter()
        .filter_map(|chunk| chunk["choices"][0].get("logprobs"))
        .collect();
    assert_eq!(
        logprobs,
        [&chat_logprobs(&[hel()]), &chat_logprobs(&[lo(), bang()])]
    );
}

#[test]
fn streamed_the_finished_text_carries_the_tokens_no_delta_sent() {
    let chunks = project(stream_events(&[("Hello", Vec::new())], vec![hel(), lo()])).unwrap();
    let logprobs: Vec<&Value> = chunks
        .iter()
        .filter_map(|chunk| chunk["choices"][0].get("logprobs"))
        .collect();
    assert_eq!(logprobs, [&chat_logprobs(&[hel(), lo()])]);
}

#[test]
fn streamed_no_chunk_carries_logprobs_when_none_were_asked_for() {
    let chunks = project(stream_events(&[("Hello", Vec::new())], Vec::new())).unwrap();
    assert!(
        chunks
            .iter()
            .all(|chunk| chunk["choices"][0].get("logprobs").is_none())
    );
}

#[test]
fn streamed_a_token_whose_alternatives_have_alternatives_has_no_chat_carrier() {
    let mut nested = hel();
    nested["top_logprobs"] = json!([{"token":"Hel","logprob":-0.25,"bytes":[72,101,108],"top_logprobs":[{"token":"H","logprob":-3.0}]}]);
    let error = project(stream_events(
        &[("Hel", vec![nested.clone()])],
        vec![nested],
    ))
    .expect_err("nested alternatives have no Chat carrier");
    assert!(matches!(error, RouterError::FidelityError(_)), "{error:?}");
}
