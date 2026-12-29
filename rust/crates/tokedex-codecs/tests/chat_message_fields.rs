//! The Chat message fields the flat request has no place for: names, cache marks and instruction
//! parts that are not text. The TypeScript reference is the last describe of
//! `codecs/src/openai-chat/decode-request.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::public_wire::decode_chat_request;

fn canonical(messages: Value) -> Result<Vec<Value>, String> {
    let request = decode_chat_request(&json!({"model": "m", "messages": messages}))
        .map_err(|error| error.to_string())?;
    let request = serde_json::to_value(request).unwrap();
    Ok(request["input"].as_array().unwrap().clone())
}

fn call(id: &str) -> Value {
    json!({"id": id, "type": "function", "function": {"name": "lookup", "arguments": "{}"}})
}

#[test]
fn every_message_keeps_its_name_a_tool_call_with_no_text_included() {
    let input = canonical(json!([
        {"role": "system", "name": "lead", "content": "Be brief."},
        {"role": "user", "name": "ana", "content": "Look it up."},
        {"role": "assistant", "content": ""},
        {"role": "assistant", "name": "helper", "content": null,
            "reasoning_content": "Use the tool.", "tool_calls": [call("call_1")]},
        {"role": "tool", "tool_call_id": "call_1", "content": "done"},
        {"role": "assistant", "name": "helper", "content": "Found it."},
        {"role": "user", "content": "Thanks."},
    ]))
    .unwrap();
    let seen: Vec<Value> = input
        .iter()
        .map(|item| match item["type"].as_str() {
            Some("message") => json!([item["role"], item["name"]]),
            _ => item["type"].clone(),
        })
        .collect();
    assert_eq!(
        json!(seen),
        json!([
            ["system", "lead"],
            ["user", "ana"],
            "reasoning",
            ["assistant", "helper"],
            "function_call",
            "function_call_output",
            ["assistant", "helper"],
            ["user", null],
        ])
    );
    // The message that only holds the name belongs to the turn whose name it is.
    assert_eq!(
        input[3]["assistantMessageId"],
        input[4]["assistantMessageId"]
    );
    assert_eq!(input[3]["content"], json!([]));
}

#[test]
fn a_cache_mark_stays_on_the_text_image_or_tool_result_that_carries_it() {
    let mark = json!({"type": "ephemeral", "ttl": "1h"});
    let input = canonical(json!([
        {"role": "system", "content": [
            {"type": "text", "text": "Stable. "},
            {"type": "text", "text": "Also stable.", "cache_control": mark},
        ]},
        {"role": "user", "content": [
            {"type": "text", "text": "Hi", "cache_control": {"type": "ephemeral"}},
            {"type": "image_url", "image_url": {"url": "https://fixture.invalid/a.png"}, "cache_control": mark},
        ]},
        {"role": "assistant", "content": null, "tool_calls": [call("call_1"),
            {"id": "call_2", "type": "custom", "custom": {"name": "patch", "input": "x"}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": [
            {"type": "text", "text": "done", "cache_control": mark}]},
        {"role": "tool", "tool_call_id": "call_2", "content": [
            {"type": "text", "text": "patched", "cache_control": mark}]},
    ]))
    .unwrap();
    let marks: Vec<Value> = input
        .iter()
        .filter_map(|item| item["content"].as_array().or(item["output"].as_array()))
        .map(|parts| {
            parts
                .iter()
                .map(|part| json!([part["text"], part["promptCacheBreakpoint"]]))
                .collect()
        })
        .collect();
    let hour = json!({"type": "prompt_cache_breakpoint", "ttl": "1h"});
    assert_eq!(
        json!(marks),
        json!([
            [["Stable. ", null], ["Also stable.", hour]],
            [["Hi", {"type": "prompt_cache_breakpoint"}], [null, hour]],
            [["done", hour]],
            [["patched", hour]],
        ])
    );
}

#[test]
fn an_instruction_part_that_is_not_text_is_refused_not_left_out() {
    for role in ["system", "developer"] {
        for part in [
            json!({"type": "image_url", "image_url": {"url": "https://fixture.invalid/a.png"}}),
            json!({"text": "no type"}),
            json!({"type": "text"}),
        ] {
            let error = canonical(json!([
                {"role": role, "content": [{"type": "text", "text": "Be brief."}, part]},
                {"role": "user", "content": "Hi"},
            ]))
            .unwrap_err();
            assert!(
                error.contains("takes only text content parts"),
                "{part}: {error}"
            );
        }
    }
}

#[test]
fn a_name_or_cache_mark_that_cannot_be_read_is_refused() {
    let error = canonical(json!([{"role": "user", "name": 4, "content": "Hi"}])).unwrap_err();
    assert!(error.contains("$.messages[0].name"), "{error}");
    let marked = |part: Value, control: Value| {
        let mut part = part;
        part["cache_control"] = control;
        canonical(json!([{"role": "user", "content": [part]}]))
    };
    let text = json!({"type": "text", "text": "Hi"});
    for control in [
        json!({"type": "persistent"}),
        json!({"type": "ephemeral", "ttl": 60}),
        json!({"type": "ephemeral", "scope": "global"}),
        json!("ephemeral"),
    ] {
        let error = marked(text.clone(), control.clone()).unwrap_err();
        assert!(error.contains("cache_control"), "{control}: {error}");
    }
    let audio = json!({"type": "input_audio", "input_audio": {"data": "YWJj", "format": "wav"}});
    let error = marked(audio, json!({"type": "ephemeral"})).unwrap_err();
    assert!(error.contains("audio or video"), "{error}");
    assert!(marked(text, Value::Null).is_ok());
    assert!(canonical(json!([{"role": "user", "name": null, "content": "Hi"}])).is_ok());
}

#[test]
fn a_tool_result_and_an_assistant_that_said_nothing_keep_their_names() {
    let mut result = json!({"role": "tool", "tool_call_id": "call_1", "content": "done"});
    result["name"] = json!("lookup");
    let input = canonical(json!([
        {"role": "assistant", "content": null, "tool_calls": [call("call_1")]},
        result,
        {"role": "assistant", "name": "helper", "content": ""},
        {"role": "user", "content": "Go on."},
    ]))
    .unwrap();
    let seen: Vec<Value> = input
        .iter()
        .map(|item| json!([item["type"], item["name"]]))
        .collect();
    assert_eq!(
        json!(seen),
        json!([
            ["function_call", "lookup"],
            ["function_call_output", "lookup"],
            ["message", "helper"],
            ["message", null],
        ])
    );
    assert_eq!(input[2]["content"], json!([]));
    assert!(input[2]["assistantMessageId"].is_string());
}

#[test]
fn a_message_s_cache_mark_goes_after_its_last_part_tool_call_or_text() {
    let mark = json!({"type": "ephemeral", "ttl": "1h"});
    let input = canonical(json!([
        {"role": "system", "content": "Be brief.", "cache_control": mark},
        {"role": "user", "content": [{"type": "text", "text": "Look "}, {"type": "text", "text": "it up."}],
            "cache_control": mark},
        {"role": "assistant", "content": [
            {"type": "text", "text": "One ", "cache_control": mark}, {"type": "text", "text": "moment."}],
            "tool_calls": [call("call_1")], "cache_control": mark},
        {"role": "tool", "tool_call_id": "call_1", "content": "done", "cache_control": mark},
        {"role": "assistant", "content": "Found it.", "cache_control": mark},
        {"role": "user", "content": "Thanks."},
    ]))
    .unwrap();
    let marks: Vec<Value> = input
        .iter()
        .map(|item| match item["content"].as_array() {
            Some(parts) => parts
                .iter()
                .map(|part| json!([part["text"], part["promptCacheBreakpoint"]["ttl"]]))
                .collect(),
            None => json!([item["type"], item["promptCacheBreakpoint"]["ttl"]]),
        })
        .collect();
    assert_eq!(
        json!(marks),
        json!([
            [["Be brief.", "1h"]],
            [["Look ", null], ["it up.", "1h"]],
            [["One ", "1h"], ["moment.", null]],
            ["function_call", "1h"],
            ["function_call_output", "1h"],
            [["Found it.", "1h"]],
            ["message", null],
        ])
    );
}

#[test]
fn a_cache_mark_stays_on_the_tool_or_on_the_function_inside_it() {
    let mark = json!({"type": "ephemeral", "ttl": "1h"});
    let request = decode_chat_request(&json!({"model": "m",
    "messages": [{"role": "user", "content": "Hi"}], "tools": [
        {"type": "function", "function": {"name": "one", "parameters": {}}, "cache_control": mark},
        {"type": "function", "function": {"name": "two", "parameters": {}, "cache_control": mark}},
        {"type": "custom", "custom": {"name": "three"}, "cache_control": {"type": "ephemeral"}},
        {"type": "function", "function": {"name": "four", "parameters": {}}},
    ]}))
    .unwrap();
    let tools = serde_json::to_value(request).unwrap()["tools"].take();
    let marks: Vec<Value> = tools
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| json!([tool["name"], tool["promptCacheBreakpoint"]]))
        .collect();
    let hour = json!({"type": "prompt_cache_breakpoint", "ttl": "1h"});
    assert_eq!(
        json!(marks),
        json!([
            ["one", hour],
            ["two", hour],
            ["three", {"type": "prompt_cache_breakpoint"}],
            ["four", null],
        ])
    );
}

#[test]
fn a_cache_mark_with_nothing_to_follow_or_two_that_disagree_is_refused() {
    let hour = json!({"type": "ephemeral", "ttl": "1h"});
    let short =
        json!({"type": "text", "text": "Hi", "cache_control": {"type": "ephemeral", "ttl": "5m"}});
    for (message, reason) in [
        (
            json!({"role": "user", "content": [], "cache_control": hour}),
            "no content to follow",
        ),
        (
            json!({"role": "assistant", "content": null, "cache_control": hour}),
            "no text or tool call to follow",
        ),
        (
            json!({"role": "assistant", "content": [{"type": "text", "text": "", "cache_control": hour}]}),
            "no text to follow",
        ),
        (
            json!({"role": "user", "content": [short], "cache_control": hour}),
            "different \"ttl\"",
        ),
        (
            json!({"role": "assistant", "content": [short], "cache_control": hour}),
            "different \"ttl\"",
        ),
    ] {
        let error = canonical(json!([message, {"role": "user", "content": "Go on."}])).unwrap_err();
        assert!(error.contains(reason), "{message}: {error}");
    }
}
