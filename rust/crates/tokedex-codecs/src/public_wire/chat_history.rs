//! What the messages of a Chat request hold beside what the canonical request has a field for.
//!
//! A client sends earlier answers back with the reasoning they carried: the router's own
//! `reasoning_details` hold the state a provider needs to continue, and bare text holds none. Any
//! other state an answer came with has no place in the canonical request, so it is refused rather
//! than dropped. A field that is no state is listed by its path, for each target to report. The
//! TypeScript references are `openai-chat/decode-request.ts` and
//! `openai-chat/reasoning-details.ts`.
use super::*;
use crate::shared::tool_call_signature::{
    extract_tool_call_signature, tool_call_signature_extra_value,
};
use crate::unknown_fields::Paths;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::json;

/// The ingress fact, and the mark on each reasoning item that is a client's echo.
pub(crate) const INGRESS: &str = "tokedex.chat-public";
/// Who produced a reasoning item's state. The engine replays it only to the same.
pub(crate) const ORIGIN: &str = "tokedex.reasoning-origin";
/// A client sends back, as bare text, the reasoning a Chat response carried; Copilot also names
/// the field it came in.
const ECHO_FIELDS: &[&str] = &[
    "reasoning_text",
    "reasoning_content",
    "reasoning_wire_field",
];
const DETAILS: &str = "reasoning_details";
/// What a Chat host adds to its answer and a client sends back: reasoning, a signature over it, or
/// part of the answer itself. The next turn can depend on it, so it is never left out as an unknown
/// field is.
const STATE_FIELDS: &[&str] = &[
    "reasoning",
    "reasoning_content",
    "reasoning_text",
    "reasoning_wire_field",
    "reasoning_details",
    "reasoning_opaque",
    "thinking",
    "thinking_blocks",
    "signature",
    "thought_signature",
    "encrypted_content",
    "tool_plan",
    "extra_content",
    "provider_specific_fields",
    "annotations",
    "citations",
    "audio",
    "function_call",
];
const DETAIL_FIELDS: &[&str] = &[
    "type",
    "id",
    "format",
    "index",
    "data",
    "text",
    "signature",
    "summary",
    "tokedex",
];

/// SDKs write out a null or an empty list for everything an answer did not have.
fn holds_nothing(value: &Value) -> bool {
    value.is_null() || value.as_array().is_some_and(Vec::is_empty)
}

/// Whether `annotations` are the citations a Chat answer to a web search carries, over `text`.
fn citations(annotations: &Value, text: &Value) -> bool {
    let Some(length) = text.as_str().map(|text| text.encode_utf16().count() as u64) else {
        return false;
    };
    annotations.as_array().is_some_and(|rows| {
        rows.iter().all(|row| {
            let citation = &row["url_citation"];
            row["type"] == "url_citation"
                && row.as_object().is_some_and(|row| row.len() == 2)
                && citation.as_object().is_some_and(|fields| fields.len() == 4)
                && citation["title"].is_string()
                && crate::search_results::public_url(&citation["url"]).is_some()
                && matches!(
                    (citation["start_index"].as_u64(), citation["end_index"].as_u64()),
                    (Some(start), Some(end)) if start < end && end <= length
                )
        })
    })
}

/// Whether an object holds state in a field that is not one of `handled`.
fn holds_state(held: &Value, handled: &[&str]) -> bool {
    held.as_object().into_iter().flatten().any(|(key, value)| {
        let key = key.as_str();
        STATE_FIELDS.contains(&key) && !handled.contains(&key) && !holds_nothing(value)
    })
}

fn unrepresentable_call(call: &Value, position: usize) -> bool {
    let function = call["type"] == "function";
    let signed = call.get("extra_content").is_some_and(|signature| {
        if call["type"] == "custom" {
            return !holds_nothing(signature);
        }
        let read = extract_tool_call_signature(Some(signature));
        tool_call_signature_extra_value(read.as_deref()).as_ref() != Some(signature)
    });
    // A completed function call can echo the same index it had in the stream.
    let moved = call
        .get("index")
        .is_some_and(|index| !function || index.as_f64() != Some(position as f64));
    let state = holds_state(call, &["extra_content"])
        || holds_state(&call["function"], &[])
        || holds_state(&call["custom"], &[]);
    call.is_object() && (signed || moved || state)
}

/// Whether an assistant message holds state the canonical request has no place for, beside the
/// fields that are `handled`.
fn unrepresentable(message: &Value, handled: &[&str]) -> bool {
    let rows = |field: &str| message[field].as_array().into_iter().flatten();
    let annotations = &message["annotations"];
    holds_state(message, &[handled, &["annotations"]].concat())
        || !holds_nothing(annotations) && !citations(annotations, &message["content"])
        || rows("content").any(|part| !part.is_object() || holds_state(part, &[]))
        || rows("tool_calls")
            .enumerate()
            .any(|(position, call)| unrepresentable_call(call, position))
}

/// The path of each field in the conversation that Chat Completions has no name for.
pub(super) fn unknown_fields(messages: &Value) -> Vec<String> {
    let mut paths = Paths::default();
    for message in messages.as_array().into_iter().flatten() {
        let answered = message["role"] == "assistant";
        let mut list = |node: &Value, owner: &str, known: &[&str]| {
            for (key, value) in node.as_object().into_iter().flatten() {
                let name = key.as_str();
                let state = answered && STATE_FIELDS.contains(&name);
                if !known.contains(&name) && !state && !holds_nothing(value) {
                    paths.add(owner, name);
                }
            }
        };
        let own: &[&str] = match message["role"].as_str() {
            Some("assistant") => &["refusal", "tool_calls"],
            Some("tool") => &["tool_call_id"],
            _ => &[],
        };
        list(
            message,
            "$.messages[*]",
            &[&["role", "content", "name", "cache_control"], own].concat(),
        );
        for part in message["content"].as_array().into_iter().flatten() {
            let kind = part["type"].as_str().unwrap_or_default();
            let at = "$.messages[*].content[*]";
            list(part, at, &["type", "cache_control", kind]);
            let fields: &[&str] = match kind {
                "image_url" => &["url", "detail"],
                "input_audio" => &["data", "format"],
                "file" => &["file_data", "file_id", "filename"],
                _ => continue,
            };
            list(&part[kind], &format!("{at}.{kind}"), fields);
        }
        let calls = message["tool_calls"].as_array().filter(|_| answered);
        for call in calls.into_iter().flatten() {
            let (kind, fields) = if call["type"] == "custom" {
                ("custom", ["name", "input"])
            } else {
                ("function", ["name", "arguments"])
            };
            let at = "$.messages[*].tool_calls[*]";
            list(call, at, &["id", "type", "index", kind]);
            list(&call[kind], &format!("{at}.{kind}"), &fields);
        }
    }
    paths.found()
}

/// The router's own `reasoning_details` on an assistant message. Another gateway's have no tag.
pub(super) fn router_details(message: &Value) -> Option<&Vec<Value>> {
    message[DETAILS]
        .as_array()
        .filter(|details| details.iter().any(|entry| entry.get("tokedex").is_some()))
        .filter(|_| message["role"] == "assistant")
}

/// What the canonical request can't show of the assistant history a Chat caller sent. An echo is
/// replayable when it came only in `reasoning_content`, the one field the decoder carries.
pub(super) fn ingress(messages: &Value) -> Option<Value> {
    let mut echoed = false;
    let mut replayable = true;
    for message in messages.as_array().into_iter().flatten() {
        let Some(fields) = message
            .as_object()
            .filter(|fields| fields.get("role").is_some_and(|role| role == "assistant"))
        else {
            continue;
        };
        let carried = router_details(message).is_some();
        let echoes: Vec<&str> = ECHO_FIELDS
            .iter()
            .copied()
            .filter(|field| fields.get(*field).is_some_and(Value::is_string))
            .collect();
        let ignored = if carried {
            [&echoes[..], &[DETAILS]].concat()
        } else {
            echoes.clone()
        };
        if unrepresentable(message, &ignored) {
            return Some(json!({"unrepresentableAssistantFields": true}));
        }
        // The router's details take the place of any visible echo beside them.
        if !carried && !echoes.is_empty() {
            echoed = true;
            replayable &= echoes == ["reasoning_content"];
        }
    }
    echoed.then(|| json!({"unsignedReasoningEcho": true, "replayable": replayable}))
}

fn text<'a>(entry: &'a Value, key: &str, at: &str, filled: bool) -> Result<&'a str, RouterError> {
    entry[key]
        .as_str()
        .filter(|text| !filled || !text.is_empty())
        .ok_or_else(|| {
            let expected = if filled {
                "expected a non-empty string"
            } else {
                "expected a string"
            };
            bad(&format!("{at}.{key}"), expected)
        })
}

fn origin(tag: &Value, at: &str) -> Result<Value, RouterError> {
    let named = |key: &str| tag[key].as_str().filter(|value| !value.is_empty());
    match (
        named("provider"),
        named("continuation_domain"),
        named("model"),
    ) {
        (Some(provider), Some(domain), Some(model))
            if tag.as_object().is_some_and(|tag| tag.len() == 3) =>
        {
            Ok(json!({"provider": provider, "continuationDomain": domain, "model": model}))
        }
        _ => Err(bad(
            &format!("{at}.tokedex"),
            "invalid router reasoning origin",
        )),
    }
}

/// The reasoning items the router's `reasoning_details` hold, each with its origin for the engine
/// to check. The format follows the state's protocol, never a provider name.
pub(super) fn reasoning_items(
    details: &[Value],
    path: &str,
    turn: &Value,
) -> Result<Vec<Value>, RouterError> {
    let mut items = Vec::new();
    let mut from: Option<Value> = None;
    // An OpenAI item is spread over its summaries, its text and then its encrypted entry.
    let mut open: Option<(&str, Vec<Value>, Vec<Value>)> = None;
    let unfinished = |id: &str| bad(path, &format!("reasoning {id} has no encrypted entry"));
    for (index, entry) in details.iter().enumerate() {
        let at = format!("{path}[{index}]");
        if let Some(key) = object(entry, &at)?
            .keys()
            .find(|key| !DETAIL_FIELDS.contains(&key.as_str()))
        {
            return Err(bad(
                &format!("{at}.{key}"),
                "unsupported reasoning detail field",
            ));
        }
        let own = origin(&entry["tokedex"], &at)?;
        if from.get_or_insert_with(|| own.clone()) != &own {
            return Err(bad(
                &format!("{at}.tokedex"),
                "reasoning details name more than one origin",
            ));
        }
        if entry.get("index").is_some_and(|index| !index.is_u64()) {
            return Err(bad(
                &format!("{at}.index"),
                "expected a non-negative integer",
            ));
        }
        let unsupported_type = || {
            bad(
                &format!("{at}.type"),
                "unsupported reasoning detail type for its format",
            )
        };
        let format = entry["format"].as_str().unwrap_or_default();
        let kind = entry["type"].as_str().unwrap_or_default();
        let mut item = json!({
            "type": "reasoning", "assistantMessageId": turn, "content": [], "summary": [],
            "extensions": {ORIGIN: own},
        });
        if format == "openai-responses-v1" {
            let id = text(entry, "id", &at, true)?;
            if let Some((other, ..)) = open.as_ref().filter(|(other, ..)| *other != id) {
                return Err(unfinished(other));
            }
            let (_, summary, content) = open.get_or_insert_with(|| (id, Vec::new(), Vec::new()));
            match kind {
                "reasoning.summary" => summary.push(
                    json!({"type": "summary_text", "text": text(entry, "summary", &at, false)?}),
                ),
                "reasoning.text" if entry.get("signature").is_none() => content.push(
                    json!({"type": "reasoning_text", "text": text(entry, "text", &at, false)?}),
                ),
                "reasoning.encrypted" => {
                    let encrypted = text(entry, "data", &at, true)?;
                    item["id"] = json!(id);
                    item["content"] = Value::Array(std::mem::take(content));
                    item["summary"] = Value::Array(std::mem::take(summary));
                    item["encryptedContent"] = json!(encrypted);
                    item["providerState"] = json!([
                        {"type": "openai.reasoning", "itemId": id, "encryptedContent": encrypted}
                    ]);
                    items.push(item);
                    open = None;
                }
                _ => return Err(unsupported_type()),
            }
            continue;
        }
        if let Some((id, ..)) = &open {
            return Err(unfinished(id));
        }
        let (signed, redacted) = match format {
            "anthropic-claude-v1" => ("anthropic.thinking", "anthropic.redacted_thinking"),
            "bedrock-converse-v1" => ("bedrock.reasoning", "bedrock.redacted_reasoning"),
            _ => {
                return Err(bad(
                    &format!("{at}.format"),
                    "unsupported reasoning detail format",
                ));
            }
        };
        if entry.get("id").is_some() {
            return Err(bad(
                &format!("{at}.id"),
                "unsupported reasoning detail field",
            ));
        }
        match kind {
            "reasoning.text" => {
                let signature = text(entry, "signature", &at, true)?;
                item["content"] = json!([
                    {"type": "reasoning_text", "text": text(entry, "text", &at, false)?}
                ]);
                item["providerState"] = json!([{"type": signed, "signature": signature}]);
            }
            "reasoning.encrypted" => {
                let data = text(entry, "data", &at, true)?;
                // Bedrock's is base64; Anthropic's is opaque.
                if format == "bedrock-converse-v1" && STANDARD.decode(data).is_err() {
                    return Err(bad(
                        &format!("{at}.data"),
                        "invalid Bedrock redacted reasoning data",
                    ));
                }
                item["providerState"] = json!([{"type": redacted, "data": data}]);
            }
            _ => return Err(unsupported_type()),
        }
        items.push(item);
    }
    match open {
        Some((id, ..)) => Err(unfinished(id)),
        None => Ok(items),
    }
}
