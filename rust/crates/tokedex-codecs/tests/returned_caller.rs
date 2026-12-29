//! What made a tool call, from OpenAI's answer to the client and back.
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, NativeStreamDecoder, decode_response, encode_request,
};
use tokedex_codecs::public_wire::{
    ChatProjector, MessagesProjector, decode_responses_request, encode_chat_response,
    encode_messages_response, encode_responses_event, encode_responses_response,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};

const MODEL: &str = "fixture-model";

fn callers() -> [Value; 2] {
    [
        json!({"type": "direct"}),
        json!({"type": "program", "caller_id": "prog_1"}),
    ]
}

fn openai() -> NativePolicy {
    NativePolicy {
        provider: "openai".into(),
        dialect: "openai.responses".into(),
        model: MODEL.into(),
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

/// Both kinds of call a client answers, each marked with `caller` when there is one.
fn calls(caller: Option<&Value>) -> Vec<Value> {
    let mut calls = vec![
        json!({"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "lookup", "arguments": "{\"key\":\"a\"}", "status": "completed"}),
        json!({"type": "custom_tool_call", "id": "ctc_1", "call_id": "call_2", "name": "patch", "input": "one", "status": "completed"}),
    ];
    if let Some(caller) = caller {
        for call in &mut calls {
            call["caller"] = caller.clone();
        }
    }
    calls
}

fn answer(output: &[Value], status: &str) -> Value {
    let mut answer = json!({"id": "resp_native", "object": "response", "model": MODEL, "created_at": 1, "status": status, "output": output});
    if status == "completed" {
        answer["usage"] = json!({"input_tokens": 4, "output_tokens": 9, "total_tokens": 13});
    }
    answer
}

fn buffered(output: &[Value]) -> CanonicalResponse {
    let decoded = decode_response(&answer(output, "completed"), &openai(), MODEL).unwrap();
    CanonicalResponse::from_value(decoded).unwrap()
}

fn streamed(output: &[Value]) -> Vec<CanonicalStreamEvent> {
    let mut frames =
        vec![json!({"type": "response.created", "response": answer(&[], "in_progress")})];
    for (index, item) in output.iter().enumerate() {
        let mut opened = item.clone();
        opened["status"] = json!("in_progress");
        frames.push(
            json!({"type": "response.output_item.added", "output_index": index, "item": opened}),
        );
        frames.push(
            json!({"type": "response.output_item.done", "output_index": index, "item": item}),
        );
    }
    frames.push(json!({"type": "response.completed", "response": answer(output, "completed")}));
    let mut decoder = NativeStreamDecoder::new(openai(), MODEL.into());
    let mut events = Vec::new();
    for (sequence, mut frame) in frames.into_iter().enumerate() {
        frame["sequence_number"] = json!(sequence);
        events.extend(decoder.push(&frame).unwrap());
    }
    events.extend(decoder.finish().unwrap().0);
    events
        .into_iter()
        .map(|event| serde_json::from_value(event).unwrap())
        .collect()
}

/// The items a Responses client gets: buffered, and at each stream event that holds them.
fn received(output: &[Value]) -> BTreeMap<String, Vec<Value>> {
    let whole = json!(encode_responses_response(&buffered(output), MODEL).unwrap());
    let mut received = BTreeMap::from([(
        "buffered".to_owned(),
        whole["output"].as_array().unwrap().clone(),
    )]);
    for event in streamed(output) {
        for wire in encode_responses_event(&event, MODEL).unwrap() {
            let mut wire = json!(wire);
            let kind = wire["type"].as_str().unwrap().to_owned();
            if let Some(items) = wire["response"]["output"]
                .as_array()
                .filter(|items| !items.is_empty())
            {
                received.insert(kind, items.clone());
            } else if wire["item"].is_object() {
                wire["item"]["status"] = json!("completed");
                received.entry(kind).or_default().push(wire["item"].take());
            }
        }
    }
    received
}

/// What OpenAI is sent when a client replays these items.
fn replayed(items: &[Value]) -> Vec<Value> {
    let mut input = vec![json!({"role": "user", "content": "Hi"})];
    input.extend_from_slice(items);
    let request = decode_responses_request(&json!({"model": MODEL, "input": input})).unwrap();
    let body = encode_request(&json!(request), &openai()).unwrap();
    body["input"].as_array().unwrap()[1..].to_vec()
}

fn results(caller: &Value) -> [Value; 2] {
    [
        json!({"type": "function_call_output", "call_id": "call_1", "output": "found", "caller": caller}),
        json!({"type": "custom_tool_call_output", "call_id": "call_2", "output": "done", "caller": caller}),
    ]
}

#[test]
fn a_calls_caller_reaches_a_responses_client_as_openai_spells_it() {
    for caller in callers() {
        let output = calls(Some(&caller));
        let received = received(&output);
        assert_eq!(
            received.keys().map(String::as_str).collect::<Vec<_>>(),
            [
                "buffered",
                "response.completed",
                "response.output_item.added",
                "response.output_item.done"
            ]
        );
        for (place, items) in received {
            assert_eq!(items, output, "{place}");
        }
    }
}

#[test]
fn a_calls_caller_goes_back_to_openai_unchanged_with_each_result() {
    for caller in callers() {
        for (place, mut items) in received(&calls(Some(&caller))) {
            items.extend(results(&caller));
            let sent = replayed(&items);
            assert_eq!(sent.len(), 4);
            for item in sent {
                assert_eq!(item["caller"], caller, "{place}");
            }
        }
    }
}

#[test]
fn no_caller_is_left_out_and_a_client_may_send_null_back() {
    assert_eq!(received(&calls(Some(&Value::Null))), received(&calls(None)));
    let mut items = calls(Some(&Value::Null));
    items.extend(results(&Value::Null));
    for item in replayed(&items) {
        assert!(item.get("caller").is_none(), "{item}");
    }
}

#[test]
fn who_made_a_result_is_taken_back_and_not_sent() {
    let replay = |results: [Value; 2]| {
        let mut items = calls(None);
        items.extend(results);
        replayed(&items)
    };
    let plain = replay(results(&Value::Null));
    for maker in [json!("user_1"), Value::Null] {
        let made = results(&Value::Null).map(|mut result| {
            result["created_by"] = maker.clone();
            result
        });
        assert_eq!(replay(made), plain, "{maker}");
    }
}

type Writer = fn(&Value) -> Result<Vec<Value>, RouterError>;

fn chat(call: &Value) -> Result<Vec<Value>, RouterError> {
    Ok(vec![json!(encode_chat_response(
        &buffered(std::slice::from_ref(call)),
        MODEL
    )?)])
}

fn chat_stream(call: &Value) -> Result<Vec<Value>, RouterError> {
    let mut projector = ChatProjector::new(MODEL);
    let mut out = Vec::new();
    for event in streamed(std::slice::from_ref(call)) {
        out.extend(
            projector
                .project(&event)?
                .into_iter()
                .map(|chunk| json!(chunk)),
        );
    }
    Ok(out)
}

fn messages(call: &Value) -> Result<Vec<Value>, RouterError> {
    Ok(vec![json!(encode_messages_response(
        &buffered(std::slice::from_ref(call)),
        MODEL
    )?)])
}

fn messages_stream(call: &Value) -> Result<Vec<Value>, RouterError> {
    let mut projector = MessagesProjector::new(MODEL);
    let mut out = Vec::new();
    for event in streamed(std::slice::from_ref(call)) {
        out.extend(
            projector
                .project(&event)?
                .into_iter()
                .map(|event| json!(event)),
        );
    }
    Ok(out)
}

/// The content each client reads, without the answer's own identity.
fn content(frames: Vec<Value>) -> Vec<Value> {
    frames
        .into_iter()
        .map(|mut frame| {
            for owner in ["", "/message"] {
                if let Some(fields) = frame.pointer_mut(owner).and_then(Value::as_object_mut) {
                    fields.remove("id");
                    fields.remove("created");
                }
            }
            frame
        })
        .collect()
}

#[test]
fn a_client_api_without_the_field_serves_the_models_own_call_and_refuses_a_programs() {
    let [direct, program] = callers();
    let writers: [(&str, Writer); 4] = [
        ("chat", chat),
        ("chat stream", chat_stream),
        ("messages", messages),
        ("messages stream", messages_stream),
    ];
    for (client, write) in writers {
        let plain = content(write(&calls(None)[0]).unwrap());
        assert_eq!(
            content(write(&calls(Some(&direct))[0]).unwrap()),
            plain,
            "{client}"
        );
        let refusal = write(&calls(Some(&program))[0]);
        assert!(
            matches!(refusal, Err(RouterError::FidelityError(_))),
            "{client}: {refusal:?}"
        );
    }
}
