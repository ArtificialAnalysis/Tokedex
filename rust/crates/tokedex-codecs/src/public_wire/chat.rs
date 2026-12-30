use super::*;
use crate::canonical::{chat::FunctionArguments, names_caller};
#[cfg(feature = "openai-chat")]
use crate::openai_chat::decode_request::only_fields;
use crate::shared::{termination::named_reason, unknown_event::leave_out_event};
use serde_json::json;
use std::collections::BTreeMap;
#[cfg(feature = "openai-chat")]
use std::collections::BTreeSet;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};
/// Decode the native Chat grammar through its reviewed Chat ingress and canonical normalization.
#[cfg(feature = "openai-chat")]
pub fn decode_chat_request(original: &Value) -> Result<CanonicalResponseRequest, RouterError> {
    super::web_search::validate_search(original, "openai.chat-completions")?;
    let mut value = original.clone();
    object(&value, "$")?;
    let search = value.as_object_mut().unwrap().remove("web_search_options");
    let stream_options = value.as_object_mut().unwrap().remove("stream_options");
    let effort = value.as_object_mut().unwrap().remove("reasoning_effort");
    let custom_ids = bridge_custom_tools(&mut value)?;
    let decoded = crate::openai_chat::decode_request::decode_request(value)
        .map_err(|error| bad("$", &error.to_string()))?;
    if decoded
        .provider_params
        .as_ref()
        .is_some_and(|params| !params.is_empty())
    {
        return Err(bad(
            "$",
            "Chat provider parameters are not installed on this surface",
        ));
    }
    let mut request = crate::canonical::chat_request(&decoded.request)?;
    restore_message_fields(
        &mut request,
        &decoded.request.messages,
        &original["messages"],
    )?;
    restore_custom_history(&mut request, &custom_ids)?;
    if search.is_some_and(|s| !s.is_null()) {
        if request["tools"].is_null() {
            request["tools"] = json!([]);
        }
        request["tools"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"web_search"}));
    }
    if original["tool_choice"]["type"] == "custom" {
        request["toolChoice"] =
            json!({"type":"custom","name":original["tool_choice"]["custom"]["name"]});
    }
    if let Some(ingress) = chat_history::ingress(&original["messages"]) {
        request["extensions"][chat_history::INGRESS] = ingress;
        for item in request["input"].as_array_mut().into_iter().flatten() {
            if item["type"] == "reasoning" && item["extensions"].get(chat_history::ORIGIN).is_none()
            {
                item["extensions"][chat_history::INGRESS] = json!({"reasoningContentEcho": true});
            }
        }
    }
    let unknown = chat_history::unknown_fields(&original["messages"]);
    if !unknown.is_empty() {
        request["extensions"][crate::unknown_fields::LISTED] = json!({"paths": unknown});
    }
    if let (Some(tools), Some(authored)) = (
        request["tools"].as_array_mut(),
        original["tools"].as_array(),
    ) {
        for (index, (tool, raw)) in tools.iter_mut().zip(authored).enumerate() {
            // Some clients mark the function rather than the tool that holds it.
            let path = format!("$.tools[{index}]");
            let mut held = json!({});
            put_mark(
                &mut held,
                cache_mark(&raw["function"], &format!("{path}.function"))?,
                &path,
            )?;
            put_mark(&mut held, cache_mark(raw, &path)?, &path)?;
            let mark = held.get("promptCacheBreakpoint").cloned();
            if raw["type"] == "custom" {
                *tool = raw["custom"].clone();
                if let Some(fields) = tool.as_object_mut() {
                    fields.retain(|_, value| !value.is_null());
                }
                tool["type"] = json!("custom");
                // Chat nests the grammar one level deeper than Responses.
                if let Some(format) = tool.get_mut("format").and_then(Value::as_object_mut)
                    && format.get("type").and_then(Value::as_str) == Some("grammar")
                    && let Some(grammar) = format.remove("grammar")
                {
                    let Value::Object(mut grammar) = grammar else {
                        return Err(bad("$.tools.custom.format.grammar", "expected an object"));
                    };
                    grammar.append(format);
                    *format = grammar;
                }
                put_mark(tool, mark, &path)?;
                continue;
            }
            put_mark(tool, mark, &path)?;
            if let Some(strict) = raw["function"]["strict"].as_bool() {
                tool["strict"] = json!(strict);
            }
            match raw["function"].get("parameters") {
                None => {
                    tool.as_object_mut()
                        .expect("function tool")
                        .remove("parameters");
                }
                Some(Value::Null) => tool["parameters"] = Value::Null,
                _ => {}
            }
        }
    }
    request["store"] = json!(false);
    if let Some(effort) = effort.filter(|value| !value.is_null()) {
        request["reasoning"] = json!({"effort":effort});
    }
    if let Some(options) = stream_options {
        if object(&options, "$.stream_options")?
            .keys()
            .any(|key| key != "include_usage")
        {
            return Err(bad("$.stream_options", "unsupported stream option"));
        }
        if let Some(include) = options.get("include_usage") {
            request["streamOptions"] = json!({"includeUsage":include});
        }
    }
    typed_request(request)
}

/// The `cache_control` on a content part, a message or a tool, as the canonical mark a Messages
/// caller's becomes.
#[cfg(feature = "openai-chat")]
fn cache_mark(part: &Value, path: &str) -> Result<Option<Value>, RouterError> {
    let Some(control) = part.get("cache_control").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let readable = control["type"] == "ephemeral"
        && control.as_object().is_some_and(|fields| {
            fields
                .iter()
                .all(|(key, value)| key == "type" || (key == "ttl" && value.is_string()))
        });
    if !readable {
        return Err(bad(
            &format!("{path}.cache_control"),
            r#"must be an object with type "ephemeral" and an optional string "ttl""#,
        ));
    }
    let mut mark = json!({"type":"prompt_cache_breakpoint"});
    if let Some(ttl) = control.get("ttl") {
        mark["ttl"] = ttl.clone();
    }
    Ok(Some(mark))
}

/// Puts `mark` on `carrier`, which must agree with one already at that place.
#[cfg(feature = "openai-chat")]
fn put_mark(carrier: &mut Value, mark: Option<Value>, path: &str) -> Result<(), RouterError> {
    let Some(mark) = mark else { return Ok(()) };
    if carrier
        .get("promptCacheBreakpoint")
        .is_some_and(|held| held["ttl"] != mark["ttl"])
    {
        return Err(bad(
            &format!("{path}.cache_control"),
            r#"marks the same place as the one inside it with a different "ttl""#,
        ));
    }
    carrier["promptCacheBreakpoint"] = mark;
    Ok(())
}

/// Puts the marks its wire parts carry on `content`, and the message's own after the last. Text
/// the decoder joined comes back as its parts, which hold them.
#[cfg(feature = "openai-chat")]
fn restore_cache_marks(
    content: &mut Value,
    wire: &Value,
    path: &str,
    last: Option<Value>,
) -> Result<(), RouterError> {
    let whole = [json!({"text":wire})];
    let wire = wire.as_array().map_or(&whole[..], Vec::as_slice);
    let marks = wire
        .iter()
        .enumerate()
        .map(|(index, part)| cache_mark(part, &format!("{path}.content[{index}]")))
        .collect::<Result<Vec<_>, _>>()?;
    if last.is_none() && marks.iter().all(Option::is_none) {
        return Ok(());
    }
    if content.is_string() {
        *content = wire
            .iter()
            .map(|part| json!({"type":"input_text","text":part["text"]}))
            .collect();
    }
    let Some(parts) = content.as_array_mut().filter(|parts| !parts.is_empty()) else {
        return Err(bad(
            &format!("{path}.cache_control"),
            "has no content to follow",
        ));
    };
    let end = parts.len() - 1;
    for (index, (part, own)) in parts.iter_mut().zip(marks).enumerate() {
        let message = last.clone().filter(|_| index == end);
        if own.is_none() && message.is_none() {
            continue;
        }
        if matches!(part["type"].as_str(), Some("input_audio" | "input_video")) {
            let at = if own.is_some() {
                format!("{path}.content[{index}].cache_control")
            } else {
                format!("{path}.cache_control")
            };
            return Err(bad(&at, "is not supported on an audio or video part"));
        }
        put_mark(part, own, path)?;
        put_mark(part, message, path)?;
    }
    Ok(())
}

/// Puts the marks an assistant's text parts carry on its text, and the message's own after its
/// last tool call or text.
#[cfg(feature = "openai-chat")]
fn restore_assistant_marks(own: &mut [Value], raw: &Value, path: &str) -> Result<(), RouterError> {
    let mut texts = Vec::new();
    for (index, part) in raw["content"].as_array().into_iter().flatten().enumerate() {
        let at = format!("{path}.content[{index}]");
        let mark = cache_mark(part, &at)?;
        let text = part["text"].as_str().unwrap_or_default();
        if text.is_empty() {
            if mark.is_some() {
                return Err(bad(&format!("{at}.cache_control"), "has no text to follow"));
            }
            continue;
        }
        let mut row = json!({"type":"output_text","text":text,"annotations":[]});
        put_mark(&mut row, mark, &at)?;
        texts.push(row);
    }
    if texts
        .iter()
        .any(|part| part.get("promptCacheBreakpoint").is_some())
    {
        for item in own.iter_mut().filter(|item| item["type"] == "message") {
            let others: Vec<Value> = item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|part| part["type"] != "output_text")
                .cloned()
                .collect();
            item["content"] = texts.iter().cloned().chain(others).collect();
        }
    }
    let Some(last) = cache_mark(raw, path)? else {
        return Ok(());
    };
    let place = match own.last_mut() {
        Some(call) if call["type"] == "function_call" => Some(call),
        Some(message) if message["type"] == "message" => {
            message["content"].as_array_mut().and_then(|parts| {
                parts
                    .iter_mut()
                    .rev()
                    .find(|part| part["type"] == "output_text")
            })
        }
        _ => None,
    };
    let place = place.ok_or_else(|| {
        bad(
            &format!("{path}.cache_control"),
            "has no text or tool call to follow",
        )
    })?;
    put_mark(place, Some(last), path)
}

/// What the flat Chat messages have no field for: a message's `name`, the cache marks on it and
/// its content parts, and the reasoning state the router gave an answer. An assistant's name with no text beside it rides an empty message.
#[cfg(feature = "openai-chat")]
fn restore_message_fields(
    request: &mut Value,
    decoded: &[tokedex_core::types::Message],
    wire: &Value,
) -> Result<(), RouterError> {
    let wire = wire.as_array().map_or(&[][..], Vec::as_slice);
    let carries = |message: &Value| {
        !message["name"].is_null()
            || !message["cache_control"].is_null()
            || message["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|part| !part["cache_control"].is_null()))
            || chat_history::router_details(message).is_some()
    };
    if !wire.iter().any(carries) {
        return Ok(());
    }
    let Some(items) = request["input"].as_array_mut() else {
        return Ok(());
    };
    let mut items = std::mem::take(items).into_iter();
    let mut input = Vec::new();
    for (index, (message, raw)) in decoded.iter().zip(wire).enumerate() {
        // A message's share is the count the decoder itself makes of it alone, so one that
        // decoded to nothing takes no other message's items.
        let alone = tokedex_core::types::ChatRequest::builder()
            .model(String::new())
            .messages(vec![message.clone()])
            .build();
        let count = crate::canonical::chat_request(&alone)?["input"]
            .as_array()
            .map_or(0, Vec::len);
        let mut own: Vec<Value> = items.by_ref().take(count).collect();
        let path = format!("$.messages[{index}]");
        let name = match &raw["name"] {
            Value::Null => None,
            Value::String(_) => Some(raw["name"].clone()),
            _ => return Err(bad(&format!("{path}.name"), "must be a string")),
        };
        if raw["role"] == "tool" {
            for item in &mut own {
                restore_cache_marks(&mut item["output"], &raw["content"], &path, None)?;
                // The result as a whole has a place of its own for the message's mark.
                put_mark(item, cache_mark(raw, &path)?, &path)?;
                if let Some(name) = &name {
                    item["name"] = name.clone();
                }
            }
            input.append(&mut own);
            continue;
        }
        let assistant = raw["role"] == "assistant";
        if let Some(details) = chat_history::router_details(raw) {
            let turn = own.first().map_or_else(
                || json!(tokedex_core::ir::create_canonical_id("msg")),
                |first| first["assistantMessageId"].clone(),
            );
            let at = format!("{path}.reasoning_details");
            own.retain(|item| item["type"] != "reasoning");
            own.splice(0..0, chat_history::reasoning_items(details, &at, &turn)?);
        }
        if assistant {
            restore_assistant_marks(&mut own, raw, &path)?;
        } else {
            for item in &mut own {
                let last = cache_mark(raw, &path)?;
                restore_cache_marks(&mut item["content"], &raw["content"], &path, last)?;
            }
        }
        if let Some(name) = name {
            if assistant && own.iter().all(|item| item["type"] != "message") {
                let turn = own.first().map_or_else(
                    || json!(tokedex_core::ir::create_canonical_id("msg")),
                    |first| first["assistantMessageId"].clone(),
                );
                let holder = json!({"type":"message","role":"assistant","assistantMessageId":turn,"content":[]});
                let answer = own
                    .iter()
                    .position(|item| item["type"] != "reasoning")
                    .unwrap_or(own.len());
                own.insert(answer, holder);
            }
            for item in own.iter_mut().filter(|item| item["type"] == "message") {
                item["name"] = name.clone();
            }
        }
        input.append(&mut own);
    }
    request["input"] = Value::Array(input);
    Ok(())
}

// The shared Chat decoder has only a function carrier. Keep the caller's
// family on the public wire until canonical admission can decide fidelity.
#[cfg(feature = "openai-chat")]
fn bridge_custom_tools(value: &mut Value) -> Result<BTreeSet<String>, RouterError> {
    let only_fields = |setting: &Value, known: &[&str], path: &str| {
        only_fields(setting, known, path).map_err(|error| bad("$", &error.to_string()))
    };
    for (index, tool) in value
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if tool["type"] == "custom" {
            let path = format!("tools[{index}]");
            only_fields(tool, &["type", "custom", "cache_control"], &path)?;
            only_fields(
                &tool["custom"],
                &["name", "description", "format"],
                &format!("{path}.custom"),
            )?;
            *tool = json!({"type":"function","function":{"name":tool["custom"]["name"]}});
        }
    }
    if value["tool_choice"]["type"] == "custom" {
        let choice = &value["tool_choice"];
        only_fields(choice, &["type", "custom"], "tool_choice")?;
        only_fields(&choice["custom"], &["name"], "tool_choice.custom")?;
        value["tool_choice"] =
            json!({"type":"function","function":{"name":value["tool_choice"]["custom"]["name"]}});
    }
    let mut seen = BTreeSet::new();
    let mut custom = BTreeSet::new();
    for message in value
        .get_mut("messages")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter(|m| m["role"] == "assistant")
    {
        for call in message
            .get_mut("tool_calls")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let Some(id) = call["id"].as_str() else {
                continue;
            };
            let is_custom = call["type"] == "custom";
            if !seen.insert(id.to_owned()) && (is_custom || custom.contains(id)) {
                return Err(bad(
                    "$.messages",
                    "ambiguous custom assistant tool call identity",
                ));
            }
            if is_custom {
                let data = object(&call["custom"], "$.messages.tool_calls.custom")?;
                if !call["custom"]["name"].is_string() || !call["custom"]["input"].is_string() {
                    return Err(bad(
                        "$.messages",
                        r#"custom tool_call requires a "custom" object with string "name" and "input""#,
                    ));
                }
                if !call["extra_content"].is_null() {
                    return Err(bad(
                        "$.messages",
                        r#"custom tool_call takes no "extra_content": only a function call carries a signature"#,
                    ));
                }
                custom.insert(id.to_owned());
                *call = json!({"type":"function","id":id,"function":{"name":data["name"],"arguments":data["input"]}});
            }
        }
    }
    Ok(custom)
}

#[cfg(feature = "openai-chat")]
fn restore_custom_history(request: &mut Value, ids: &BTreeSet<String>) -> Result<(), RouterError> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut pending = ids.clone();
    for item in request["input"].as_array_mut().into_iter().flatten() {
        let Some(id) = item["callId"].as_str().filter(|id| ids.contains(*id)) else {
            continue;
        };
        match item["type"].as_str() {
            Some("function_call") => {
                pending.remove(id);
                item["type"] = json!("custom_tool_call");
                let fields = item.as_object_mut().expect("canonical function call");
                let input = fields.remove("arguments").expect("function arguments");
                fields.insert("input".into(), input);
            }
            Some("function_call_output") => {
                if pending.contains(id) {
                    return Err(bad(
                        "$.messages",
                        "custom tool result precedes its assistant call",
                    ));
                }
                item["type"] = json!("custom_tool_call_output");
            }
            _ => {}
        }
    }
    Ok(())
}

fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

const CHAT_REASONING_STATES: &[&str] = &["anthropic.thinking", "minimax.thinking"];

fn validate_state(item: &Value, allowed: &[&str]) -> Result<(), RouterError> {
    if let Some(states) = item.get("providerState").and_then(Value::as_array)
        && (states.len() != 1 || !allowed.contains(&states[0]["type"].as_str().unwrap_or("")))
    {
        return Err(projection_error(
            "$.providerState",
            "replay state has no Chat carrier",
        ));
    }
    Ok(())
}

/// `streamed`: the chunks were already sent in the order they arrived, so text after a tool call
/// and plain reasoning after text kept their place.
fn validate_projection(response: &Value, streamed: bool) -> Result<(), RouterError> {
    if response.get("error").is_some_and(|value| !value.is_null()) {
        return Err(projection_error(
            "$.error",
            "response error has no Chat carrier",
        ));
    }
    let mut lane = 0;
    let mut signatures = 0;
    for item in response["output"].as_array().into_iter().flatten() {
        if item["extensions"]
            .as_object()
            .is_some_and(|value| !value.is_empty())
        {
            return Err(projection_error(
                "$.output.extensions",
                "item extensions have no Chat carrier",
            ));
        }
        let allowed: &[&str] =
            match item["type"].as_str() {
                Some("reasoning") => {
                    let plain = item.get("providerState").is_none()
                        && item.get("encryptedContent").is_none()
                        && item["summary"].as_array().is_none_or(Vec::is_empty);
                    if lane > 0 && !(streamed && plain) {
                        return Err(projection_error(
                            "$.output",
                            "interleaved reasoning has no Chat carrier",
                        ));
                    }
                    if item.get("encryptedContent").is_some() {
                        return Err(projection_error(
                            "$.encryptedContent",
                            "encrypted reasoning has no Chat carrier",
                        ));
                    }
                    let text =
                        |key: &str| {
                            item[key].as_array().into_iter().flatten().any(|part| {
                                part["text"].as_str().is_some_and(|text| !text.is_empty())
                            })
                        };
                    if text("content") && text("summary") {
                        return Err(projection_error(
                            "$.summary",
                            "simultaneous reasoning content and summary",
                        ));
                    }
                    if item.get("providerState").is_some() {
                        signatures += 1;
                    }
                    CHAT_REASONING_STATES
                }
                Some("message") if item["role"] == "assistant" => {
                    if lane > 1 && !streamed || item.get("name").is_some() {
                        return Err(projection_error(
                            "$.output",
                            "message order or name has no Chat carrier",
                        ));
                    }
                    lane = 1;
                    let mut text = false;
                    let mut refusal = false;
                    for part in item["content"].as_array().into_iter().flatten() {
                        text |= part["type"] == "output_text";
                        refusal |= part["type"] == "refusal";
                        if part["annotations"]
                            .as_array()
                            .is_some_and(|annotations| !annotations.is_empty())
                        {
                            return Err(projection_error(
                                "$.annotations",
                                "annotations have no Chat carrier",
                            ));
                        }
                        if part["extensions"].as_object().is_some_and(|extensions| {
                            extensions.keys().any(|key| key != "openai.chat")
                        }) {
                            return Err(projection_error(
                                "$.extensions",
                                "foreign content extensions have no Chat carrier",
                            ));
                        }
                        if part["logprobs"].as_array().is_some_and(|tokens| {
                            !tokens.is_empty()
                                && crate::canonical::chat_logprobs_from_tokens(tokens).is_none()
                        }) && part.pointer("/extensions/openai.chat/logprobs").is_none()
                        {
                            return Err(projection_error(
                                "$.logprobs",
                                "token probabilities lack the native Chat carrier",
                            ));
                        }
                    }
                    if text && refusal {
                        return Err(projection_error(
                            "$.content",
                            "interleaved text and refusal have no Chat carrier",
                        ));
                    }
                    &[]
                }
                Some("function_call") => {
                    lane = 2;
                    &["google.thought_signature"]
                }
                Some("custom_tool_call") => {
                    lane = 2;
                    &[]
                }
                _ => return Err(projection_error("$.output", "item has no Chat carrier")),
            };
        validate_state(item, allowed)?;
    }
    if signatures > 1 {
        return Err(projection_error(
            "$.output",
            "multiple reasoning signatures have no Chat carrier",
        ));
    }
    Ok(())
}
fn usage(value: &Value) -> Value {
    let mut usage = json!({"prompt_tokens":value["inputTokens"].as_u64().unwrap_or(0),"completion_tokens":value["outputTokens"].as_u64().unwrap_or(0),"total_tokens":value["totalTokens"].as_u64().unwrap_or(0)});
    if let Some(cached) = value["inputTokensDetails"].get("cachedTokens") {
        usage["prompt_tokens_details"] = json!({"cached_tokens":cached});
    }
    if let Some(written) = value["inputTokensDetails"].get("cacheWriteTokens") {
        usage["prompt_tokens_details"]["cache_write_tokens"] = written.clone();
    }
    if let Some(reasoning) = value["outputTokensDetails"].get("reasoningTokens") {
        usage["completion_tokens_details"] = json!({"reasoning_tokens":reasoning});
    }
    usage
}
fn finish(response: &Value) -> &str {
    let termination = &response["termination"];
    // A native reason is still here only when the client uses the provider's API.
    if termination["reason"] == "unknown"
        && let Some(native) = termination["nativeReason"].as_str()
    {
        return native;
    }
    match named_reason(response) {
        Some("length") => "length",
        Some("content_filter") => "content_filter",
        Some("tool_calls") => "tool_calls",
        Some("error" | "cancelled") => "stop",
        _ if response["output"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| {
                matches!(
                    item["type"].as_str(),
                    Some("function_call" | "custom_tool_call")
                )
            }) =>
        {
            "tool_calls"
        }
        _ => "stop",
    }
}
/// A buffered call's arguments as the gateway's Chat encoder writes them: parsed
/// and written back compactly (empty as `{}`), or kept as sent when not JSON.
fn call_arguments(arguments: &Value) -> Value {
    let Some(text) = arguments.as_str() else {
        return arguments.clone();
    };
    let parsed = if text.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_str::<Value>(text)
    };
    match parsed {
        Ok(Value::String(inner)) => Value::String(inner),
        Ok(parsed) => Value::String(crate::shared::json::js_json_stringify(&parsed)),
        Err(_) => arguments.clone(),
    }
}
fn call(item: &Value, streamed: bool) -> Result<Value, RouterError> {
    let mut call = match item["type"].as_str() {
        Some("function_call") => {
            // A stream opens with a fragment, including the empty string.
            let arguments = if streamed {
                item["arguments"].clone()
            } else {
                call_arguments(&item["arguments"])
            };
            json!({"id":item["callId"],"type":"function","function":{"name":item["name"],"arguments":arguments}})
        }
        Some("custom_tool_call") => {
            json!({"id":item["callId"],"type":"custom","custom":{"name":item["name"],"input":item["input"]}})
        }
        _ => return Err(projection_error("$.output", "not a Chat tool call")),
    };
    for state in item["providerState"].as_array().into_iter().flatten() {
        if state["type"] != "google.thought_signature" {
            return Err(projection_error(
                "$.providerState",
                "foreign Chat tool replay state",
            ));
        }
        call["extra_content"] = json!({"google":{"thought_signature":state["signature"]}});
    }
    if item.get("namespace").is_some() || names_caller(item) {
        return Err(projection_error(
            "$.output",
            "tool metadata has no Chat carrier",
        ));
    }
    Ok(call)
}
/// Encode native Chat without discarding custom calls or reordering canonical items.
pub fn encode_chat_response(
    response: &CanonicalResponse,
    model: &str,
) -> Result<ChatCompletion, RouterError> {
    let mut value = serial(response)?;
    let (annotations, appendix) = crate::search_results::chat_projection(
        value["output"]
            .as_array_mut()
            .ok_or_else(|| projection_error("$.output", "invalid output"))?,
    )?;
    validate_projection(&value, false)?;
    let mut refusal = String::new();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut calls = Vec::new();
    let mut group = None;
    let mut logprobs = Value::Null;
    let mut tokens = Vec::new();
    for item in value["output"].as_array().into_iter().flatten() {
        if let Some(id) = item["assistantMessageId"].as_str() {
            if group.is_some_and(|g| g != id) {
                return Err(projection_error(
                    "$.output",
                    "multiple assistant turns have no Chat carrier",
                ));
            }
            group = Some(id);
        }
        match item["type"].as_str() {
            Some("message") => {
                if let Some(content) = item["content"].as_str() {
                    text.push_str(content);
                } else {
                    for part in item["content"].as_array().into_iter().flatten() {
                        match part["type"].as_str() {
                            Some("output_text") => {
                                text.push_str(part["text"].as_str().unwrap_or(""));
                                if let Some(probs) =
                                    part.pointer("/extensions/openai.chat/logprobs")
                                    && logprobs.is_null()
                                {
                                    logprobs = probs.clone();
                                }
                                tokens.extend(
                                    part["logprobs"].as_array().into_iter().flatten().cloned(),
                                );
                            }
                            Some("refusal") => {
                                refusal.push_str(part["refusal"].as_str().unwrap_or(""))
                            }
                            _ => {
                                return Err(projection_error(
                                    "$.content",
                                    "part has no Chat carrier",
                                ));
                            }
                        }
                    }
                }
            }
            Some("reasoning") => {
                let parts = if item["content"].as_array().is_some_and(|p| {
                    p.iter()
                        .any(|p| p["text"].as_str().is_some_and(|s| !s.is_empty()))
                }) {
                    &item["content"]
                } else {
                    &item["summary"]
                };
                reasoning.extend(
                    parts
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|p| p["text"].as_str()),
                );
            }
            Some("function_call" | "custom_tool_call") => calls.push(call(item, false)?),
            _ => return Err(projection_error("$.output", "item has no Chat carrier")),
        }
    }
    // Chat's one choice carries every text part's tokens, in order.
    if logprobs.is_null()
        && let Some(mapped) =
            crate::canonical::chat_logprobs_from_tokens(&tokens).filter(|_| !tokens.is_empty())
    {
        logprobs = mapped;
    }
    text.push_str(&appendix);
    let mut message = json!({"role":"assistant","content":if text.is_empty()&&(!calls.is_empty()||!refusal.is_empty()){Value::Null}else{json!(text)}});
    if !annotations.is_empty() {
        message["annotations"] = json!(annotations);
    }
    if !refusal.is_empty() {
        message["refusal"] = json!(refusal);
    }
    if !reasoning.is_empty() {
        message["reasoning_content"] = json!(reasoning);
    }
    let reason = finish(&value);
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls);
    }
    let mut completion = json!({"id":value.get("providerResponseId").filter(|value| !value.is_null()).unwrap_or(&value["id"]),"object":"chat.completion","created":now_seconds(),"model":model,"choices":[{"index":0,"message":message,"finish_reason":reason,"logprobs":logprobs}]});
    if matches!(response.usage, tokedex_core::ir::Presence::Value(_)) {
        completion["usage"] = usage(&value["usage"]);
    }
    decode(completion)
}
/// Stateful native Chat stream projection.
pub struct ChatProjector {
    model: String,
    id: Option<String>,
    created: u64,
    terminal: bool,
    opening_usage: Option<Value>,
    calls: BTreeMap<String, (u64, bool)>,
    arguments: FunctionArguments,
    /// Text parts, by item and content index, whose token logprobs have been sent.
    logprobs: std::collections::BTreeSet<(String, u64)>,
    // Full reasoning items may arrive without deltas or repeat them.
    reasoning_parts: std::collections::BTreeSet<(String, bool, u64)>,
}
impl ChatProjector {
    /// Create a projector for one public Chat operation.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            id: None,
            created: now_seconds(),
            terminal: false,
            opening_usage: None,
            calls: BTreeMap::new(),
            arguments: FunctionArguments::default(),
            logprobs: std::collections::BTreeSet::new(),
            reasoning_parts: Default::default(),
        }
    }
    /// A text event's logprobs as Chat's: verbatim from Chat, else mapped per token.
    fn part_logprobs(
        &mut self,
        event: &Value,
        verbatim: Option<&Value>,
    ) -> Result<Option<Value>, RouterError> {
        let tokens = event["logprobs"]
            .as_array()
            .filter(|tokens| !tokens.is_empty());
        let logprobs = verbatim.cloned().or_else(|| {
            tokens.and_then(|tokens| crate::canonical::chat_logprobs_from_tokens(tokens))
        });
        if logprobs.is_none() && tokens.is_some() {
            return Err(tokedex_core::errors::FidelityError::new(
                vec![tokedex_core::ir::unsupported(
                    "$.stream.logprobs",
                    "logprobs",
                    Some("These logprobs have no exact Chat carrier"),
                )],
                tokedex_core::errors::FidelityPhase::Response,
            )
            .into());
        }
        if logprobs.is_some() {
            self.logprobs.insert((
                event["itemId"].as_str().unwrap_or("").to_owned(),
                event["contentIndex"].as_u64().unwrap_or(0),
            ));
        }
        Ok(logprobs)
    }
    fn chunk(&self, delta: Value, reason: Option<&str>) -> Result<ChatChunk, RouterError> {
        decode(
            json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":reason}]}),
        )
    }
    /// Project one ordered canonical event into native Chat chunks.
    pub fn project(&mut self, event: &CanonicalStreamEvent) -> Result<Vec<ChatChunk>, RouterError> {
        let value = serial(event)?;
        let kind = value["type"].as_str().unwrap_or("");
        let mut out = Vec::new();
        if self.terminal {
            return Err(projection_error("$.stream", "event after terminal"));
        }
        if kind == "response.created" {
            if self.id.is_some() {
                return Err(projection_error("$.stream", "duplicate response.created"));
            }
            self.id = value["responseId"].as_str().map(str::to_owned);
            if value["response"]["usage"]["inputTokens"]
                .as_u64()
                .is_some_and(|tokens| tokens > 0)
            {
                self.opening_usage = Some(usage(&value["response"]["usage"]));
            }

            out.push(self.chunk(json!({"role":"assistant"}), None)?);
            return Ok(out);
        }
        if self.id.as_deref() != value["responseId"].as_str() {
            return Err(projection_error("$.stream", "unexpected response identity"));
        }
        if crate::search_results::pending_search_event(&value) {
            return Ok(vec![]);
        }
        let continuation = self.arguments.continuation(&event.event);
        match kind {
            "response.output_text.delta" => {
                out.push(self.chunk(json!({"content":value["delta"]}), None)?);
                let verbatim = value
                    .pointer("/extensions/openai.chat/logprobs")
                    .filter(|probs| probs.is_object());
                if let Some(logprobs) = self.part_logprobs(&value, verbatim)? {
                    let mut chunk = self.chunk(json!({}), None)?;
                    chunk.choices[0].logprobs = Some(logprobs);
                    out.push(chunk);
                }
            }
            // Done repeats its deltas' tokens; send them only if no delta did.
            "response.output_text.done" => {
                let key = (
                    value["itemId"].as_str().unwrap_or("").to_owned(),
                    value["contentIndex"].as_u64().unwrap_or(0),
                );
                if !self.logprobs.contains(&key)
                    && let Some(logprobs) = self.part_logprobs(&value, None)?
                {
                    let mut chunk = self.chunk(json!({}), None)?;
                    chunk.choices[0].logprobs = Some(logprobs);
                    out.push(chunk);
                }
            }
            "response.refusal.delta" => {
                out.push(self.chunk(json!({"refusal":value["delta"]}), None)?)
            }
            "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
                let summary = kind == "response.reasoning_summary_text.delta";
                self.reasoning_parts.insert((
                    value["itemId"].as_str().unwrap_or_default().into(),
                    summary,
                    value[if summary {
                        "summaryIndex"
                    } else {
                        "contentIndex"
                    }]
                    .as_u64()
                    .unwrap_or_default(),
                ));
                out.push(self.chunk(json!({"reasoning_content":value["delta"]}), None)?)
            }
            "response.output_item.added" | "response.output_item.done"
                if value["item"]["type"] == "reasoning" =>
            {
                let item = &value["item"];
                // A disconnect after this event must not mask a known refusal.
                validate_state(item, CHAT_REASONING_STATES)?;
                let id = item["id"].as_str().unwrap_or_default();
                for (summary, field) in [(false, "content"), (true, "summary")] {
                    for (index, part) in item[field].as_array().into_iter().flatten().enumerate() {
                        if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty())
                            && self
                                .reasoning_parts
                                .insert((id.into(), summary, index as u64))
                        {
                            out.push(self.chunk(json!({"reasoning_content":text}), None)?);
                        }
                    }
                }
            }
            "response.output_item.added" => {
                let item = &value["item"];
                match item["type"].as_str() {
                    Some("function_call" | "custom_tool_call") => {
                        let index = self.calls.len() as u64;
                        let custom = item["type"] == "custom_tool_call";
                        self.calls
                            .insert(item["id"].as_str().unwrap_or("").into(), (index, custom));
                        let mut call = call(item, true)?;
                        if custom {
                            call["custom"]["input"] = json!("");
                        }
                        call["index"] = json!(index);
                        out.push(self.chunk(json!({"tool_calls":[call]}), None)?);
                    }
                    Some("message" | "reasoning" | "web_search_call") => {}
                    _ => {
                        return Err(projection_error(
                            "$.stream.item",
                            "item has no Chat carrier",
                        ));
                    }
                }
            }
            "response.function_call_arguments.delta"
            | "response.function_call_arguments.done"
            | "response.output_item.done"
            | "response.custom_tool_call_input.delta" => {
                let (id, fragment) = if kind == "response.custom_tool_call_input.delta" {
                    (
                        value["itemId"].as_str().unwrap_or(""),
                        value["delta"].as_str(),
                    )
                } else if let Some((id, _, text)) = continuation {
                    (id, Some(text))
                } else {
                    return Ok(out);
                };
                let (index, custom) = self
                    .calls
                    .get(id)
                    .ok_or_else(|| projection_error("$.stream", "delta for unknown tool call"))?;
                let nested = if *custom { "custom" } else { "function" };
                let field = if *custom { "input" } else { "arguments" };
                out.push(self.chunk(
                    json!({"tool_calls":[{"index":index,nested:{field:fragment}}]}),
                    None,
                )?);
            }
            "response.provider_replay_state.added" => {
                let state = &value["state"];
                if state["type"] == "google.thought_signature" {
                    if value.get("contentIndex").is_some() {
                        return Ok(out);
                    }
                    let (index, _) = self
                        .calls
                        .get(value["itemId"].as_str().unwrap_or(""))
                        .ok_or_else(|| {
                            projection_error("$.stream", "signature for unknown call")
                        })?;
                    out.push(self.chunk(json!({"tool_calls":[{"index":index,"function":{},"extra_content":{"google":{"thought_signature":state["signature"]}}}]}),None)?);
                } else if !matches!(
                    state["type"].as_str(),
                    Some("anthropic.thinking" | "minimax.thinking")
                ) {
                    return Err(projection_error(
                        "$.stream.state",
                        "state has no Chat carrier",
                    ));
                }
            }
            "response.completed" | "response.incomplete" => {
                let response = &value["response"];
                if ended_unsuccessfully(kind, response) {
                    self.terminal = true;
                    return Err(projection_error("$.stream", "unsuccessful Chat response"));
                }
                let mut projected = response.clone();
                let (annotations, appendix) = crate::search_results::chat_projection(
                    projected["output"]
                        .as_array_mut()
                        .ok_or_else(|| projection_error("$.output", "invalid output"))?,
                )?;
                validate_projection(&projected, true)?;
                if !appendix.is_empty() {
                    out.push(self.chunk(json!({"content":appendix}), None)?)
                }
                if !annotations.is_empty() {
                    out.push(self.chunk(json!({"annotations":annotations}), None)?)
                }
                let reason = finish(response);
                out.push(self.chunk(json!({}), Some(reason))?);
                if response.get("usage").is_some_and(|usage| !usage.is_null()) {
                    out.push(decode(json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[],"usage":usage(&response["usage"])}))?);
                }
                self.terminal = true;
            }
            "error" | "response.failed" => {
                self.terminal = true;
                return Err(projection_error("$.stream", "unsuccessful Chat response"));
            }
            "response.in_progress"
            | "response.output_text.annotation.added"
            | "response.reasoning_text.done"
            | "response.reasoning_summary_text.done"
            | "response.reasoning_summary_part.added"
            | "response.reasoning_summary_part.done"
            | "response.refusal.done"
            | "response.custom_tool_call_input.done" => {}
            "response.content_part.added" | "response.content_part.done" => {
                refuse_media(&value["part"])?;
            }
            "opaque" => leave_out_event(&value)?,
            _ => return Err(projection_error("$.stream", "event has no Chat carrier")),
        }
        if !out.is_empty()
            && !self.terminal
            && let Some(usage) = self.opening_usage.take()
        {
            out.insert(1, decode(json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[],"usage":usage}))?);
        }
        Ok(out)
    }
}
