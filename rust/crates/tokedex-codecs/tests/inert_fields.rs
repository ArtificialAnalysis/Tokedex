//! A request field whose value asks for what leaving it out gives is read as if it were left out,
//! on each client API. The TypeScript reference is `codecs/src/shared/inert-fields.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::public_wire::{
    MessagesRequestSnapshot, decode_chat_request, decode_messages_request, decode_responses_request,
};
use tokedex_core::errors::RouterError;

/// What another provider is asked for, as canonical JSON.
type Read = fn(&Value) -> Result<Value, RouterError>;

fn chat(body: &Value) -> Result<Value, RouterError> {
    decode_chat_request(body).map(|request| json!(request))
}

fn responses(body: &Value) -> Result<Value, RouterError> {
    decode_responses_request(body).map(|request| json!(request))
}

fn messages(body: &Value) -> Result<Value, RouterError> {
    let snapshot = MessagesRequestSnapshot::decode(body)?;
    snapshot.assert_cross_dialect_controls()?;
    let mut request = json!(snapshot.request());
    // The router mints these for each request.
    for item in request["input"].as_array_mut().unwrap() {
        let item = item.as_object_mut().unwrap();
        item.remove("id");
        item.remove("assistantMessageId");
    }
    Ok(request)
}

fn base() -> Value {
    json!({"model": "m", "max_tokens": 64, "messages": [{"role": "user", "content": "Hi"}]})
}

fn with(mut body: Value, fields: &Value) -> Value {
    for (name, value) in fields.as_object().unwrap() {
        body[name] = value.clone();
    }
    body
}

fn asks_for_nothing(read: Read, base: &Value, inert: Value) {
    let without = read(base).unwrap();
    for fields in inert.as_array().unwrap() {
        let asked = read(&with(base.clone(), fields));
        assert_eq!(
            asked.unwrap_or_else(|error| panic!("{fields}: {error}")),
            without,
            "{fields}"
        );
    }
}

fn is_refused(read: Read, base: &Value, asks: Value) {
    for fields in asks.as_array().unwrap() {
        assert!(read(&with(base.clone(), fields)).is_err(), "{fields}");
    }
}

#[test]
fn chat_defaults_are_read_as_left_out_and_other_values_are_refused() {
    asks_for_nothing(
        chat,
        &base(),
        json!([
            {"audio": null}, {"frequency_penalty": 0}, {"frequency_penalty": 0.0},
            {"logit_bias": {}}, {"metadata": {}}, {"modalities": ["text"]}, {"n": 1}, {"n": 1.0},
            {"n": null}, {"prediction": null}, {"presence_penalty": null}, {"presence_penalty": 0},
            {"safety_identifier": null}, {"service_tier": "auto"}, {"stop": null},
            {"store": false}, {"user": null}, {"verbosity": null},
        ]),
    );
    is_refused(
        chat,
        &base(),
        json!([
            {"n": 2}, {"frequency_penalty": 0.5}, {"presence_penalty": -0.5},
            {"logit_bias": {"50256": -100}}, {"store": true}, {"service_tier": "flex"},
            {"modalities": ["text", "audio"]}, {"metadata": {"tag": "a"}}, {"unknown": null},
        ]),
    );
}

#[test]
fn responses_defaults_are_read_as_left_out_and_other_values_are_kept() {
    let base = json!({"model": "m", "input": "Hi"});
    asks_for_nothing(
        responses,
        &base,
        json!([
            {"background": false}, {"background": null}, {"context_management": []},
            {"include": []}, {"include": null}, {"metadata": {}}, {"modalities": ["text"]},
            {"moderation": null}, {"prompt_cache_key": null}, {"prompt_cache_retention": null},
            {"reasoning": null}, {"reasoning": {}}, {"reasoning": {"effort": null, "summary": null}},
            {"safety_identifier": null}, {"service_tier": "auto"},
        ]),
    );
    for (fields, path, kept) in [
        (json!({"background": true}), "/background", json!(true)),
        // OpenAI stores a response unless told not to.
        (json!({"store": false}), "/store", json!(false)),
        (json!({"store": true}), "/store", json!(true)),
        (
            json!({"metadata": {"tag": "a"}}),
            "/metadata",
            json!({"tag": "a"}),
        ),
        (
            json!({"service_tier": "flex"}),
            "/serviceTier",
            json!("flex"),
        ),
        (
            json!({"prompt_cache_key": "stable"}),
            "/promptCache/key",
            json!("stable"),
        ),
        (
            json!({"reasoning": {"effort": "low"}}),
            "/reasoning",
            json!({"effort": "low"}),
        ),
        (
            json!({"reasoning": {"effort": "low", "summary": null}}),
            "/reasoning",
            json!({"effort": "low"}),
        ),
    ] {
        let asked = responses(&with(base.clone(), &fields)).unwrap();
        assert_eq!(asked.pointer(path), Some(&kept), "{fields}");
    }
}

#[test]
fn messages_defaults_are_read_as_left_out_and_other_values_are_refused_elsewhere() {
    let inert = json!([
        {"cache_control": null}, {"container": null}, {"context_management": null},
        {"context_management": {"edits": []}}, {"fallback_credit_token": null}, {"fallbacks": []},
        {"fallbacks": null}, {"inference_geo": null}, {"mcp_servers": []}, {"metadata": {}},
        {"metadata": null}, {"service_tier": "auto"}, {"speed": "standard"}, {"top_k": null},
    ]);
    asks_for_nothing(messages, &base(), inert.clone());
    asks_for_nothing(
        |body| decode_messages_request(body).map(|request| json!(request)),
        &base(),
        inert,
    );
    is_refused(
        messages,
        &base(),
        json!([
            {"cache_control": {"type": "ephemeral"}}, {"container": "c"}, {"fallbacks": "default"},
            {"service_tier": "standard_only"}, {"speed": "fast"}, {"top_k": 5},
        ]),
    );
    let edits = json!([{"type": "clear_tool_uses_20250919"}]);
    let asked = with(base(), &json!({"context_management": {"edits": edits}}));
    assert_eq!(messages(&asked).unwrap()["contextManagement"], edits);
}

#[test]
fn a_null_cache_marker_and_eager_streaming_turned_off_ask_for_nothing() {
    let body = |block: Value, tool: Value| {
        let text = with(json!({"type": "text", "text": "Hi"}), &block);
        let result = with(
            json!({"type": "tool_result", "tool_use_id": "t1", "content": [text]}),
            &block,
        );
        let call = with(
            json!({"type": "tool_use", "id": "t1", "name": "lookup", "input": {}}),
            &block,
        );
        json!({
            "model": "m", "system": [text],
            "messages": [
                {"role": "user", "content": [text]},
                {"role": "assistant", "content": [call]},
                {"role": "user", "content": [result]},
            ],
            "tools": [
                with(json!({"name": "lookup", "input_schema": {"type": "object"}}), &tool),
                with(json!({"type": "web_search_20250305", "name": "web_search"}), &block),
            ],
        })
    };
    let nothing = json!({});
    let without = messages(&body(nothing.clone(), nothing.clone())).unwrap();
    let null = json!({"cache_control": null});
    let off = json!({"cache_control": null, "eager_input_streaming": false});
    assert_eq!(messages(&body(null, off)).unwrap(), without);

    let error = messages(&body(
        nothing.clone(),
        json!({"eager_input_streaming": true}),
    ))
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("$.tools[0].eager_input_streaming"),
        "{error}"
    );
    let unread = body(nothing.clone(), json!({"eager_input_streaming": "yes"}));
    assert!(MessagesRequestSnapshot::decode(&unread).is_err());
}

#[test]
fn a_named_fallback_reads_defaults_as_left_out() {
    let asked = |fields: &Value| {
        let body = with(base(), &json!({"fallbacks": [{"model": "other"}]}));
        MessagesRequestSnapshot::decode(&with(body, fields))
            .unwrap()
            .fallback_request(0, &64.into())
    };
    let cached = |marker: Value| {
        json!({"messages": [{"role": "user", "content": [
            {"type": "text", "text": "Hi", "cache_control": marker}
        ]}]})
    };
    let without = asked(&json!({})).unwrap();
    for fields in [
        json!({"service_tier": "auto", "speed": "standard", "top_k": null, "mcp_servers": []}),
        json!({"container": null, "metadata": {}, "context_management": {"edits": []}}),
    ] {
        assert_eq!(asked(&fields).unwrap(), without, "{fields}");
    }
    assert!(asked(&cached(Value::Null)).is_ok());
    for fields in [
        json!({"service_tier": "standard_only"}),
        json!({"speed": "fast"}),
        json!({"top_k": 5}),
        cached(json!({"type": "ephemeral"})),
    ] {
        assert!(asked(&fields).is_err(), "{fields}");
    }
}
