//! Inventory typed retention markers without traversing caller schemas or opaque JSON.
use serde_json::{Map, Value, json};
/// Where the Messages ingress keeps the `cache_control` of a block whose canonical item has no
/// breakpoint field: an assistant text or tool call.
pub const BLOCK_MARKER: &str = "/extensions/anthropic.messages/cache_control";
fn marker(value: &Value) -> bool {
    value.get("promptCacheBreakpoint").is_some() || value.pointer(BLOCK_MARKER).is_some()
}
fn parts(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|parts| parts.iter().any(marker))
}
fn tools(value: &Value) -> bool {
    value.as_array().is_some_and(|tools| {
        tools.iter().any(|tool| {
            (matches!(
                tool["type"].as_str(),
                Some("function" | "custom" | "web_search")
            ) && marker(tool))
                || tool["type"] == "namespace" && self::tools(&tool["config"]["tools"])
        })
    })
}
fn item(item: &Value, include_parts: bool) -> bool {
    match item["type"].as_str() {
        // A tool call or its result carries one itself, and an assistant's text one no target
        // but Messages has a place for.
        Some(
            "message"
            | "function_call"
            | "custom_tool_call"
            | "function_call_output"
            | "custom_tool_call_output",
        ) if marker(item) => true,
        Some("message") if include_parts || item["role"] == "assistant" => parts(&item["content"]),
        Some("function_call_output" | "custom_tool_call_output") if include_parts => {
            parts(&item["output"])
        }
        Some("additional_tools" | "tool_search_output") => tools(&item["tools"]),
        _ => false,
    }
}
/// Whether the request carries a breakpoint. Without `include_parts`, for a target that carries
/// those on input parts itself, only those on an assistant's turn, a tool result and a tool.
pub fn present(request: &Value, include_parts: bool) -> bool {
    tools(&request["tools"])
        || ["instructions", "input"].iter().any(|field| {
            request[*field]
                .as_array()
                .is_some_and(|items| items.iter().any(|row| item(row, include_parts)))
        })
}

fn unmark(fields: &mut Map<String, Value>) {
    fields.remove("promptCacheBreakpoint");
    let Some(extensions) = fields.get_mut("extensions").and_then(Value::as_object_mut) else {
        return;
    };
    let emptied = extensions
        .get_mut("anthropic.messages")
        .and_then(Value::as_object_mut)
        .is_some_and(|native| native.remove("cache_control").is_some() && native.is_empty());
    if emptied {
        extensions.remove("anthropic.messages");
        if extensions.is_empty() {
            fields.remove("extensions");
        }
    }
}

/// Takes out the breakpoints a target has no carrier for, leaving a caller's own schemas and
/// arguments as they are.
pub fn remove_breakpoints(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(remove_breakpoints),
        Value::Object(fields) => {
            unmark(fields);
            for (key, value) in fields {
                if !matches!(key.as_str(), "parameters" | "arguments") {
                    remove_breakpoints(value);
                }
            }
        }
        _ => {}
    }
}

/// The request a Messages caller's target without breakpoints is sent: the same as if the caller
/// had placed none. A tool result's text is one string then, while a message's stays the blocks
/// the caller wrote.
pub fn remove_request_breakpoints(request: &mut Value) {
    for item in request["input"].as_array_mut().into_iter().flatten() {
        if item["type"] == "function_call_output" {
            item["output"] = without_breakpoint_parts(&item["output"]);
        }
    }
    remove_breakpoints(request);
}

/// Text that is an array only so a breakpoint could ride one of its parts, back as the string it
/// would otherwise have been, for a target that drops the breakpoint.
pub fn without_breakpoint_parts(content: &Value) -> Value {
    match content.as_array() {
        Some(parts)
            if parts.iter().any(marker)
                && parts.iter().all(|part| part["type"] == "input_text") =>
        {
            parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<String>()
                .into()
        }
        _ => content.clone(),
    }
}

/// The items as they would be had the caller placed no breakpoint, with text that was split only
/// to hold one in one piece again.
pub fn items_without_breakpoints(items: &[Value]) -> Vec<Value> {
    items
        .iter()
        .map(|marked| {
            let mut plain = marked.clone();
            if !item(marked, true) {
                return plain;
            }
            remove_breakpoints(&mut plain);
            if plain["type"] != "message" {
                if plain.get("output").is_some() {
                    plain["output"] = joined(&marked["output"], &plain["output"]);
                }
            } else if plain["role"] == "assistant" {
                if parts(&marked["content"]) {
                    let (texts, others): (Vec<_>, Vec<_>) = plain["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .cloned()
                        .partition(|part| part["type"] == "output_text");
                    let text: String = texts
                        .iter()
                        .filter_map(|part| part["text"].as_str())
                        .collect();
                    let text = (!text.is_empty())
                        .then(|| json!({"type":"output_text","text":text,"annotations":[]}));
                    plain["content"] = text.into_iter().chain(others).collect();
                }
            } else if plain["role"] != "user" {
                plain["content"] = joined(&marked["content"], &plain["content"]);
            }
            plain
        })
        .collect()
}

fn joined(marked: &Value, plain: &Value) -> Value {
    match without_breakpoint_parts(marked) {
        Value::String(text) => text.into(),
        _ => plain.clone(),
    }
}
