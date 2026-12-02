//! Server-direction (3): OpenAI Responses wire request → canonical IR.
//!
//! Port of `codecs/src/responses/decode-request.ts` (moved from the gateway's
//! `ingress/responses.ts`). Produces a [`Decoded`] envelope: the canonical
//! [`ChatRequest`], the verbatim `raw_request`, the collect-all
//! `provider_params` lane, and the Responses stateful side-band
//! ([`ResponsesExtra`]: `store` / `previous_response_id` / `target_provider`).
//!
//! Responses is SERVER-ONLY — no provider speaks the Responses API upstream, so
//! this module has NO client inverse. The only behavioural difference from the
//! gateway code is the error type — [`WireParseError`] (codec-owned), re-mapped
//! to the 400 envelope gateway-side with the same message string.

use serde_json::{Map, Value};
use tokedex_core::codec::Decoded;
use tokedex_core::tools::ToolDef;
use tokedex_core::types::{
    BinarySource, ChatRequest, ContentPart, ImageDetail, Message, MessageContent, NamedToolChoice,
    NamedToolKind, ReasoningConfig, ReasoningEffort, ResponseFormat, ResponseFormatMode, ToolCall,
    ToolChoice, ToolChoiceMode,
};

use crate::shared::errors::WireParseError;
use crate::shared::json::is_finite_number;
use crate::shared::tool_call_signature::extract_tool_call_signature;

/// The Responses stateful decode side-band the gateway interprets: the ephemeral
/// `store` (persistence) + `previous_response_id` (history materialization) +
/// `target_provider` (parsed for parity; the responses handler does not consume
/// it today). These ride `Decoded::extra`; `provider_params` + `raw_request` ride
/// the top-level [`Decoded`] fields.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResponsesExtra {
    /// Whether to persist the response (`body.store === true`).
    pub store: bool,
    /// The prior response to materialize history from.
    pub previous_response_id: Option<String>,
    /// The cross-dialect provider pin (parsed for parity).
    pub target_provider: Option<String>,
}

/// The Responses [`Decoded`] envelope.
pub type ResponsesDecoded = Decoded<ResponsesExtra>;

#[inline]
fn bad(message: &str) -> WireParseError {
    WireParseError::new(message)
}

/// Decode an OpenAI Responses wire body into the canonical IR (+ lanes + extra).
///
/// # Errors
/// [`WireParseError`] on a malformed body (non-object, missing `model`,
/// unsupported roles / content blocks, a present-but-non-string
/// `target_provider`, etc.).
pub fn decode_request(body: Value) -> Result<ResponsesDecoded, WireParseError> {
    let obj = body
        .as_object()
        .ok_or_else(|| bad("request body must be a JSON object"))?;

    let model = match obj.get("model") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(bad("\"model\" is required and must be a non-empty string")),
    };

    let mut messages: Vec<Message> = Vec::new();
    if let Some(instructions) = obj.get("instructions").and_then(Value::as_str)
        && !instructions.is_empty()
    {
        messages.push(Message::System {
            prompt_cache_breakpoint: None,
            content: instructions.to_owned(),
        });
    }
    for msg in parse_input(obj.get("input"))? {
        messages.push(msg);
    }

    let temperature = obj
        .get("temperature")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_f64);
    let top_p = obj
        .get("top_p")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_f64);
    let max_output_tokens = obj
        .get("max_output_tokens")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let stream = matches!(obj.get("stream"), Some(Value::Bool(true)));
    let tools = parse_tools(obj.get("tools"))?;
    let tool_choice = parse_tool_choice(obj.get("tool_choice"))?;
    let response_format = parse_text_format(obj.get("text"))?;
    let parallel_tool_calls = obj.get("parallel_tool_calls").and_then(Value::as_bool);
    let reasoning = parse_reasoning_effort(obj.get("reasoning")).map(|effort| ReasoningConfig {
        effort: Some(effort),
        budget_tokens: None,
        ..Default::default()
    });
    // Responses ingress sources NEITHER logprobs field: `logprobs` rides
    // `include: ["...logprobs"]` (not parsed), and a top-level `top_logprobs`
    // would be an orphan count without the enable — so both stay unset.

    let request = ChatRequest {
        model,
        messages,
        tools,
        tool_choice,
        temperature,
        top_p,
        max_output_tokens: max_output_tokens.map(Into::into),
        stream: if stream { Some(true) } else { None },
        stream_options: None,
        stop_sequences: None,
        reasoning,
        response_format,
        seed: None,
        logprobs: None,
        top_logprobs: None,
        parallel_tool_calls,
        provider_options: match obj.get("prompt_cache_key") {
            Some(Value::String(key)) => Some(std::collections::BTreeMap::from([(
                "openai".into(),
                Map::from_iter([("prompt_cache_key".into(), Value::String(key.clone()))]),
            )])),
            _ => None,
        },
        extra: None,
        tags: None,
    };

    let provider_params = obj
        .get("provider_params")
        .and_then(Value::as_object)
        .cloned();

    // A PRESENT-but-non-string `target_provider` is invalid input → reject at the
    // ingress edge (absent → omitted; a present string is carried, and the gateway
    // resolve guard decides agree/disagree). A present `null` is non-string → bad.
    let target_provider = match obj.get("target_provider") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(bad("\"target_provider\" must be a string")),
    };
    let previous_response_id = obj
        .get("previous_response_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let store = matches!(obj.get("store"), Some(Value::Bool(true)));

    Ok(Decoded {
        request,
        raw_request: body.clone(),
        provider_params,
        extra: ResponsesExtra {
            store,
            previous_response_id,
            target_provider,
        },
    })
}

/// `input` is a plain string (→ one user text message) or an ordered array of
/// message items / typed items (function calls + their outputs).
fn parse_input(input: Option<&Value>) -> Result<Vec<Message>, WireParseError> {
    match input {
        None => Ok(Vec::new()),
        Some(Value::String(s)) => Ok(vec![Message::User {
            content: MessageContent::Text(s.clone()),
        }]),
        Some(Value::Array(arr)) => arr.iter().map(parse_input_item).collect(),
        _ => Err(bad("\"input\" must be a string or an array of input items")),
    }
}

fn parse_input_item(raw: &Value) -> Result<Message, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each input item must be an object"))?;
    match obj.get("type").and_then(Value::as_str) {
        Some("function_call") => {
            let call_id = obj
                .get("call_id")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("function_call item requires a string \"call_id\""))?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("function_call item requires a string \"name\""))?;
            let arguments = match obj.get("arguments") {
                Some(Value::String(s)) => Value::String(s.clone()),
                Some(other) if !other.is_null() => {
                    Value::String(serde_json::to_string(other).unwrap_or_else(|_| "{}".into()))
                }
                _ => Value::String("{}".to_owned()),
            };
            // Read back the opaque tool-call signature a client echoed verbatim
            // off the shared `extra_content` wire home (see
            // `crate::shared::tool_call_signature`), so a replayed tool call
            // round-trips it to the signing provider's translator.
            let signature = extract_tool_call_signature(obj.get("extra_content"));
            Ok(Message::Assistant {
                refusal: None,
                content: MessageContent::Text(String::new()),
                tool_calls: Some(vec![ToolCall {
                    id: call_id.to_owned(),
                    name: name.to_owned(),
                    arguments,
                    signature,
                }]),
                reasoning: None,
                reasoning_signature: None,
                replay: None,
            })
        }
        Some("function_call_output") => {
            let call_id = obj
                .get("call_id")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("function_call_output item requires a string \"call_id\""))?;
            Ok(Message::Tool {
                prompt_cache_breakpoint: None,
                tool_call_id: call_id.to_owned(),
                content: output_to_string(obj.get("output")).into(),
            })
        }
        // Otherwise it is a message item (`type:'message'` or a bare {role, content}).
        _ => parse_message_item(obj),
    }
}

fn parse_message_item(raw: &Map<String, Value>) -> Result<Message, WireParseError> {
    match raw.get("role").and_then(Value::as_str) {
        Some("system" | "developer") => Ok(Message::System {
            prompt_cache_breakpoint: None,
            content: content_to_string(raw.get("content"))?,
        }),
        Some("assistant") => Ok(Message::Assistant {
            refusal: None,
            content: MessageContent::Text(content_to_string(raw.get("content"))?),
            tool_calls: None,
            reasoning: None,
            reasoning_signature: None,
            replay: None,
        }),
        Some("user") => Ok(Message::User {
            content: parse_user_content(raw.get("content"))?,
        }),
        other => Err(bad(&format!(
            "unsupported input message role \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

/// Join `input_text`/`output_text`/`text` blocks into a flat string.
fn join_text_parts(arr: &[Value]) -> String {
    arr.iter()
        .map(|p| {
            p.as_object()
                .and_then(|o| o.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("")
        })
        .collect()
}

fn content_to_string(content: Option<&Value>) -> Result<String, WireParseError> {
    match content {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(Value::Array(arr)) => Ok(join_text_parts(arr)),
        _ => Err(bad(
            "message content must be a string or an array of content blocks",
        )),
    }
}

fn output_to_string(output: Option<&Value>) -> String {
    match output {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => join_text_parts(arr),
        Some(Value::Object(o)) => match o.get("text").and_then(Value::as_str) {
            Some(t) => t.to_owned(),
            None => serde_json::to_string(&Value::Object(o.clone())).unwrap_or_default(),
        },
        Some(v) => serde_json::to_string(v).unwrap_or_default(),
        // `JSON.stringify(output ?? '')` with output absent → the JSON string `""`.
        None => "\"\"".to_owned(),
    }
}

fn parse_user_content(content: Option<&Value>) -> Result<MessageContent, WireParseError> {
    match content {
        Some(Value::String(s)) => Ok(MessageContent::Text(s.clone())),
        Some(Value::Array(arr)) => Ok(MessageContent::Parts(
            arr.iter().map(parse_user_part).collect::<Result<_, _>>()?,
        )),
        _ => Err(bad(
            "user message content must be a string or an array of content blocks",
        )),
    }
}

fn parse_user_part(raw: &Value) -> Result<ContentPart, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each content block must be an object"))?;
    match obj.get("type").and_then(Value::as_str) {
        Some(t @ ("input_text" | "text")) => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| bad(&format!("{t} block requires a string \"text\"")))?;
            Ok(ContentPart::Text {
                prompt_cache_breakpoint: None,
                text: text.to_owned(),
            })
        }
        Some("input_image") => {
            let url = obj
                .get("image_url")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("input_image block requires a string \"image_url\""))?;
            let detail = match obj.get("detail").and_then(Value::as_str) {
                Some("low") => Some(ImageDetail::Low),
                Some("high") => Some(ImageDetail::High),
                Some("auto") => Some(ImageDetail::Auto),
                _ => None,
            };
            Ok(ContentPart::Image {
                prompt_cache_breakpoint: None,
                source: BinarySource::Url {
                    url: url.to_owned(),
                    media_type: None,
                },
                detail,
            })
        }
        other => Err(bad(&format!(
            "unsupported content block type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

/// Responses function tools are FLAT: `{ type:'function', name, description?, parameters }`.
fn parse_tools(value: Option<&Value>) -> Result<Option<Vec<ToolDef>>, WireParseError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) if arr.is_empty() => Ok(None),
        Some(Value::Array(arr)) => Ok(Some(arr.iter().map(parse_tool).collect::<Result<_, _>>()?)),
        _ => Err(bad("\"tools\" must be an array")),
    }
}

fn parse_tool(raw: &Value) -> Result<ToolDef, WireParseError> {
    let obj = raw.as_object();
    if obj.and_then(|o| o.get("type")).and_then(Value::as_str) != Some("function") {
        return Err(bad("each tool must be an object with type \"function\""));
    }
    let name = obj
        .and_then(|o| o.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| bad("function tool requires a string \"name\""))?;
    let description = obj
        .and_then(|o| o.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let parameters = obj
        .and_then(|o| o.get("parameters"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    Ok(ToolDef::passthrough(name, &description, parameters))
}

fn parse_tool_choice(value: Option<&Value>) -> Result<Option<ToolChoice>, WireParseError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => match s.as_str() {
            "auto" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Auto))),
            "none" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::None))),
            "required" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Required))),
            _ => Err(tool_choice_error()),
        },
        // Responses forced-function tool_choice is FLAT: { type:'function', name }.
        Some(Value::Object(o)) if o.get("type").and_then(Value::as_str) == Some("function") => {
            match o.get("name").and_then(Value::as_str) {
                Some(name) => Ok(Some(ToolChoice::Named(NamedToolChoice {
                    kind: NamedToolKind::Tool,
                    name: name.to_owned(),
                }))),
                None => Err(tool_choice_error()),
            }
        }
        _ => Err(tool_choice_error()),
    }
}

fn tool_choice_error() -> WireParseError {
    bad("\"tool_choice\" must be \"auto\" | \"none\" | \"required\" | { type: \"function\", name }")
}

/// `text.format` carries structured-output config; the Responses `json_schema`
/// shape is FLAT (name/strict/schema as siblings of `type`).
fn parse_text_format(text: Option<&Value>) -> Result<Option<ResponseFormat>, WireParseError> {
    let Some(text) = text else {
        return Ok(None);
    };
    let text = text
        .as_object()
        .ok_or_else(|| bad("\"text\" must be an object"))?;
    let Some(format) = text.get("format") else {
        return Ok(None);
    };
    let format = format
        .as_object()
        .ok_or_else(|| bad("\"text.format\" must be an object"))?;
    match format.get("type").and_then(Value::as_str) {
        Some("text") => Ok(Some(ResponseFormat::Mode(ResponseFormatMode::Text))),
        Some("json_object") => Ok(Some(ResponseFormat::Mode(ResponseFormatMode::Json))),
        Some("json_schema") => {
            let schema = format
                .get("schema")
                .filter(|v| v.is_object())
                .ok_or_else(|| bad("json_schema format requires a \"schema\" object"))?;
            Ok(Some(ResponseFormat::JsonSchema {
                json_schema: schema.clone(),
                name: format
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                description: format
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                strict: match format.get("strict") {
                    None => Default::default(),
                    Some(Value::Null) => tokedex_core::ir::Presence::Null,
                    Some(Value::Bool(value)) => tokedex_core::ir::Presence::Value(*value),
                    Some(_) => return Err(bad("json_schema strict must be a boolean or null")),
                },
            }))
        }
        other => Err(bad(&format!(
            "unsupported text.format type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

fn parse_reasoning_effort(reasoning: Option<&Value>) -> Option<ReasoningEffort> {
    match reasoning?
        .as_object()?
        .get("effort")
        .and_then(Value::as_str)
    {
        Some("low") => Some(ReasoningEffort::Low),
        Some("medium") => Some(ReasoningEffort::Medium),
        Some("high") => Some(ReasoningEffort::High),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn decode(body: Value) -> ResponsesDecoded {
        decode_request(body).expect("decode ok")
    }

    // ── logprobs NOT sourced ─────────────────────────────────────────────────

    // ── parallel_tool_calls IS a native top-level field ──────────────────────

    // ── validation + simple input ────────────────────────────────────────────

    #[test]
    fn rejects_non_object_and_missing_model() {
        assert!(
            decode_request(Value::Null)
                .unwrap_err()
                .to_string()
                .contains("must be a JSON object")
        );
        assert!(
            decode_request(json!({ "input": "hi" }))
                .unwrap_err()
                .to_string()
                .contains("\"model\" is required")
        );
        assert!(
            decode_request(json!({ "model": "", "input": "hi" }))
                .unwrap_err()
                .to_string()
                .contains("\"model\" is required")
        );
    }

    #[test]
    fn rejects_non_string_non_array_input() {
        assert!(
            decode_request(json!({ "model": "m", "input": 42 }))
                .unwrap_err()
                .to_string()
                .contains("\"input\" must be a string or an array")
        );
    }

    // ── input content blocks ─────────────────────────────────────────────────

    #[test]
    fn translates_input_text_and_input_image() {
        let d = decode(json!({
            "model": "m",
            "input": [{ "type": "message", "role": "user", "content": [
                { "type": "input_text", "text": "describe" },
                { "type": "input_image", "image_url": "https://x/y.png", "detail": "low" }
            ] }]
        }));
        let Message::User {
            content: MessageContent::Parts(parts),
        } = &d.request.messages[0]
        else {
            panic!("expected user parts");
        };
        assert!(matches!(&parts[0], ContentPart::Text { text, .. } if text == "describe"));
        assert!(matches!(
            &parts[1],
            ContentPart::Image { prompt_cache_breakpoint: None, source: BinarySource::Url { url, .. }, detail: Some(ImageDetail::Low) } if url == "https://x/y.png"
        ));
    }

    #[test]
    fn maps_assistant_item_and_rejects_unknown_role_and_bad_part() {
        let d = decode(
            json!({ "model": "m", "input": [{ "role": "assistant", "content": [{ "type": "output_text", "text": "prior" }] }] }),
        );
        assert!(
            matches!(&d.request.messages[0], Message::Assistant { content: MessageContent::Text(t), .. } if t == "prior")
        );
        assert!(matches!(
            decode(json!({ "model": "m", "input": [{ "role": "developer", "content": "dev" }] }))
                .request
                .messages[0],
            Message::System { .. }
        ));
        assert!(
            decode_request(
                json!({ "model": "m", "input": [{ "role": "wizard", "content": "x" }] })
            )
            .unwrap_err()
            .to_string()
            .contains("unsupported input message role")
        );
        assert!(
            decode_request(json!({ "model": "m", "input": [{ "role": "user", "content": [{ "type": "input_audio" }] }] }))
                .unwrap_err().to_string().contains("unsupported content block type")
        );
    }

    // ── prior tool-call history items ────────────────────────────────────────

    #[test]
    fn rejects_function_items_missing_call_id_or_name() {
        assert!(
            decode_request(json!({ "model": "m", "input": [{ "type": "function_call", "name": "f", "arguments": "{}" }] }))
                .unwrap_err().to_string().contains("call_id")
        );
        assert!(
            decode_request(json!({ "model": "m", "input": [{ "type": "function_call", "call_id": "c", "arguments": "{}" }] }))
                .unwrap_err().to_string().contains("\"name\"")
        );
        assert!(
            decode_request(json!({ "model": "m", "input": [{ "type": "function_call_output", "output": "x" }] }))
                .unwrap_err().to_string().contains("call_id")
        );
    }

    // ── tools / tool_choice (flat) / text.format ─────────────────────────────

    #[test]
    fn maps_flat_function_tool_and_rejects_non_function() {
        let d = decode(json!({
            "model": "m", "input": "hi",
            "tools": [{ "type": "function", "name": "f", "description": "d", "parameters": { "type": "object" } }]
        }));
        let t = &d.request.tools.unwrap()[0];
        assert_eq!(t.name, "f");
        assert_eq!(t.parameters.as_ref(), Some(&json!({ "type": "object" })));
        assert_eq!(t.strict_compatible, Some(false));
        assert!(
            decode_request(json!({ "model": "m", "input": "hi", "tools": [{ "name": "f" }] }))
                .unwrap_err()
                .to_string()
                .contains("type \"function\"")
        );
    }

    // ── stateful side-band (extra) + rawRequest ──────────────────────────────

    #[test]
    fn extracts_store_previous_response_id_and_provider_params() {
        let d = decode(json!({
            "model": "m", "input": "hi", "store": true,
            "previous_response_id": "resp_42", "provider_params": { "foo": "bar" }
        }));
        assert!(d.extra.store);
        assert_eq!(d.extra.previous_response_id.as_deref(), Some("resp_42"));
        assert_eq!(d.provider_params.unwrap().get("foo"), Some(&json!("bar")));
    }

    #[test]
    fn carries_string_target_provider_and_rejects_non_string() {
        assert_eq!(
            decode(json!({ "model": "m", "input": "hi", "target_provider": "fixture-provider" }))
                .extra
                .target_provider
                .as_deref(),
            Some("fixture-provider")
        );
        assert!(
            decode_request(json!({ "model": "m", "input": "hi", "target_provider": 7 }))
                .unwrap_err()
                .to_string()
                .contains("\"target_provider\" must be a string")
        );
    }

    #[test]
    fn preserves_raw_request_verbatim() {
        let body = json!({ "model": "m", "input": "hi", "store": true });
        assert_eq!(decode(body.clone()).raw_request, body);
    }

    // ── tool-call signature ingress ──────────────────────────────────────────

    fn first_tool_call_signature(d: &ResponsesDecoded) -> Option<String> {
        match &d.request.messages[0] {
            Message::Assistant { tool_calls, .. } => tool_calls
                .as_ref()
                .and_then(|c| c.first())
                .and_then(|c| c.signature.clone()),
            _ => None,
        }
    }

    #[test]
    fn reads_extra_content_signature_onto_tool_call_signature() {
        let d = decode(json!({
            "model": "m",
            "input": [
                { "type": "function_call", "call_id": "call_0", "name": "record_result",
                  "arguments": "{\"v\":1}",
                  "extra_content": { "google": { "thought_signature": "SIG==" } } },
                { "type": "function_call_output", "call_id": "call_0", "output": "ok" }
            ]
        }));
        assert_eq!(first_tool_call_signature(&d).as_deref(), Some("SIG=="));
    }

    #[test]
    fn function_call_without_extra_content_decodes_with_no_signature() {
        let d = decode(json!({
            "model": "m",
            "input": [{ "type": "function_call", "call_id": "call_0", "name": "f", "arguments": "{}" }]
        }));
        assert_eq!(first_tool_call_signature(&d), None);
    }

    #[test]
    fn empty_extra_content_signature_reads_as_absent() {
        let d = decode(json!({
            "model": "m",
            "input": [{ "type": "function_call", "call_id": "call_0", "name": "f", "arguments": "{}",
                        "extra_content": { "google": { "thought_signature": "" } } }]
        }));
        assert_eq!(first_tool_call_signature(&d), None);
    }
}
