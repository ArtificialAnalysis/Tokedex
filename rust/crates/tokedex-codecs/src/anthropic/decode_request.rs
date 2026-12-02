//! Server-direction (3): Anthropic Messages wire request → canonical IR.
//!
//! Port of `codecs/src/anthropic/decode-request.ts` (moved verbatim from the
//! gateway's `ingress/anthropic.ts`). The INVERSE of the canonical provider encoder:
//! it turns an Anthropic-shaped request body into the canonical engine IR plus
//! the collect-all `provider_params` lane. Anthropic differs from OpenAI in
//! load-bearing ways:
//! * `system` is top-level (string OR text-block array) → engine system messages.
//! * `messages` carry only user/assistant turns; `tool_result` blocks inside a
//!   user turn become engine `tool` messages.
//! * assistant text + `tool_use` + `thinking` are content blocks, not fields.
//! * `thinking` maps to the engine's native `reasoning.budget_tokens` (lossless).
//! * parallel-tool-calls rides INVERTED + NESTED on
//!   `tool_choice.disable_parallel_tool_use` → `parallel_tool_calls =
//!   !disable_parallel_tool_use`.
//!
//! The only behavioural difference from the gateway code is the error type —
//! [`WireParseError`] (codec-owned), re-mapped to the 400 envelope gateway-side
//! with the same message string.

use serde_json::{Map, Value};
use tokedex_core::codec::Decoded;
use tokedex_core::tools::ToolDef;
use tokedex_core::types::{
    BinarySource, ChatRequest, ContentPart, Message, MessageContent, NamedToolChoice,
    NamedToolKind, ReasoningConfig, ToolCall, ToolChoice, ToolChoiceMode,
};

use crate::shared::errors::WireParseError;
use crate::shared::json::is_finite_number;
use crate::shared::tool_call_signature::non_empty_signature;

/// Anthropic carries no decode side-band (no `previous_response_id` / `store`),
/// so the dialect's `Extra` is the unit type.
pub type AnthropicExtra = ();

/// The Anthropic [`Decoded`] envelope.
pub type AnthropicDecoded = Decoded<AnthropicExtra>;

/// Keys this codec CONSUMES into the canonical engine request. Everything else is
/// an Anthropic-native knob with no portable engine home → collected route-blind
/// into the `provider_params` lane (gated gateway-side). Canonical keys are
/// EXCLUDED (they already have an engine home; `thinking` core-homes to
/// `reasoning.budget_tokens`, so it must NOT be swept into the lane).
const CANONICAL_KEYS: &[&str] = &[
    "model",
    "system",
    "messages",
    "temperature",
    "top_p",
    "max_tokens",
    "stream",
    "stop_sequences",
    "tools",
    "tool_choice",
    "thinking",
    // Recognized cross-dialect field, INERT on /v1/messages — excluded so a stray
    // `target_provider` is silently ignored, not collected-then-rejected.
    "target_provider",
];

#[inline]
fn bad(message: &str) -> WireParseError {
    WireParseError::new(message)
}

fn is_string(v: &Value) -> bool {
    v.is_string()
}

/// Decode an Anthropic Messages wire body into the canonical IR (+ lanes).
///
/// # Errors
/// [`WireParseError`] on a malformed body (non-object, missing `model` /
/// `messages`, unsupported roles / content blocks, etc.).
pub fn decode_request(body: Value) -> Result<AnthropicDecoded, WireParseError> {
    let obj = body
        .as_object()
        .ok_or_else(|| bad("request body must be a JSON object"))?;

    let model = match obj.get("model") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(bad("\"model\" is required and must be a non-empty string")),
    };

    let mut messages: Vec<Message> = parse_system(obj.get("system"))?;
    let raw_messages = match obj.get("messages") {
        Some(Value::Array(arr)) if !arr.is_empty() => arr,
        _ => {
            return Err(bad(
                "\"messages\" is required and must be a non-empty array",
            ));
        }
    };
    for m in raw_messages {
        messages.extend(parse_message(m)?);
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
        .get("max_tokens")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let stream = matches!(obj.get("stream"), Some(Value::Bool(true)));
    let stop_sequences = parse_stop_sequences(obj.get("stop_sequences"))?;
    let tools = parse_tools(obj.get("tools"))?;
    let tool_choice = parse_tool_choice(obj.get("tool_choice"))?;
    let reasoning = parse_thinking(obj.get("thinking"));
    // Anthropic carries parallel-tool-calls INVERTED + NESTED on tool_choice;
    // source it to the core field as its INVERSE so it round-trips back out.
    let parallel_tool_calls = parse_parallel_tool_calls(obj.get("tool_choice"));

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
        stop_sequences,
        reasoning,
        response_format: None,
        seed: None,
        logprobs: None,
        top_logprobs: None,
        parallel_tool_calls,
        provider_options: None,
        extra: None,
        tags: None,
    };

    let provider_params = collect_provider_params(obj);

    Ok(Decoded {
        request,
        raw_request: body.clone(),
        provider_params,
        extra: (),
    })
}

/// `system` is a plain string or an array of `{ type:'text', text }` blocks; each
/// block becomes its own engine system message so boundaries (and order relative
/// to cache hints) survive a round-trip.
fn parse_system(system: Option<&Value>) -> Result<Vec<Message>, WireParseError> {
    match system {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(s)) => Ok(if s.is_empty() {
            Vec::new()
        } else {
            vec![Message::System {
                prompt_cache_breakpoint: None,
                content: s.clone(),
            }]
        }),
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|block| {
                let text = block
                    .as_object()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                    .and_then(|b| b.get("text"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        bad("each system block must be a { type:\"text\", text } object")
                    })?;
                Ok(Message::System {
                    prompt_cache_breakpoint: None,
                    content: text.to_owned(),
                })
            })
            .collect(),
        _ => Err(bad(
            "\"system\" must be a string or an array of text blocks",
        )),
    }
}

fn parse_stop_sequences(value: Option<&Value>) -> Result<Option<Vec<String>>, WireParseError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) if arr.iter().all(is_string) => Ok(Some(
            arr.iter()
                .map(|v| v.as_str().unwrap_or_default().to_owned())
                .collect(),
        )),
        _ => Err(bad("\"stop_sequences\" must be an array of strings")),
    }
}

/// One Anthropic message can expand into several engine messages: a user turn
/// carrying `tool_result` blocks becomes engine tool messages (plus a user
/// message for any remaining text/image blocks, in source order).
fn parse_message(raw: &Value) -> Result<Vec<Message>, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each message must be an object"))?;
    match obj.get("role").and_then(Value::as_str) {
        Some("user") => parse_user_message(obj.get("content")),
        Some("assistant") => Ok(vec![parse_assistant_message(obj.get("content"))?]),
        other => Err(bad(&format!(
            "unsupported message role \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

fn parse_user_message(content: Option<&Value>) -> Result<Vec<Message>, WireParseError> {
    match content {
        Some(Value::String(s)) => Ok(vec![Message::User {
            content: MessageContent::Text(s.clone()),
        }]),
        Some(Value::Array(arr)) => {
            let mut out: Vec<Message> = Vec::new();
            let mut pending: Vec<ContentPart> = Vec::new();
            let flush = |pending: &mut Vec<ContentPart>, out: &mut Vec<Message>| {
                if !pending.is_empty() {
                    out.push(Message::User {
                        content: MessageContent::Parts(std::mem::take(pending)),
                    });
                }
            };
            for block in arr {
                let block_obj = block
                    .as_object()
                    .ok_or_else(|| bad("each content block must be an object"))?;
                if block_obj.get("type").and_then(Value::as_str) == Some("tool_result") {
                    flush(&mut pending, &mut out);
                    let tool_use_id = block_obj
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            bad("tool_result block requires a string \"tool_use_id\"")
                        })?;
                    out.push(Message::Tool {
                        prompt_cache_breakpoint: None,
                        tool_call_id: tool_use_id.to_owned(),
                        content: parse_tool_result_content(block_obj.get("content"))?,
                    });
                } else {
                    pending.push(parse_user_part(block_obj)?);
                }
            }
            flush(&mut pending, &mut out);
            Ok(out)
        }
        _ => Err(bad(
            "user message content must be a string or an array of content blocks",
        )),
    }
}

/// A real Anthropic client already puts `image` blocks in `tool_result`
/// content; we previously flattened them to text and discarded the images. Now
/// an all-text content (or a bare string) stays a string (byte-identical); any
/// `image` block promotes the content to `ContentPart[]`, REUSING
/// [`parse_user_part`] (which maps Anthropic image blocks to the IR `image`
/// part).
fn parse_tool_result_content(content: Option<&Value>) -> Result<MessageContent, WireParseError> {
    let Some(Value::Array(arr)) = content else {
        return Ok(MessageContent::Text(tool_result_content_to_string(
            content,
        )?));
    };
    let has_image = arr.iter().any(|b| {
        b.as_object()
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            == Some("image")
    });
    if !has_image {
        return Ok(MessageContent::Text(tool_result_content_to_string(
            content,
        )?));
    }
    let parts = arr
        .iter()
        .map(|b| {
            let obj = b
                .as_object()
                .ok_or_else(|| bad("each content block must be an object"))?;
            parse_user_part(obj)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(MessageContent::Parts(parts))
}

fn tool_result_content_to_string(content: Option<&Value>) -> Result<String, WireParseError> {
    match content {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        // Anthropic tool_result content can be an array of (usually text) blocks.
        Some(Value::Array(arr)) => Ok(arr
            .iter()
            .map(|b| {
                b.as_object()
                    .and_then(|o| o.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
            })
            .collect()),
        _ => Err(bad(
            "tool_result \"content\" must be a string or an array of content blocks",
        )),
    }
}

fn parse_user_part(block: &Map<String, Value>) -> Result<ContentPart, WireParseError> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => {
            let text = block
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("text block requires a string \"text\""))?;
            Ok(ContentPart::Text {
                prompt_cache_breakpoint: None,
                text: text.to_owned(),
            })
        }
        Some("image") => {
            let source = block
                .get("source")
                .and_then(Value::as_object)
                .ok_or_else(|| bad("image block requires a \"source\" object"))?;
            match source.get("type").and_then(Value::as_str) {
                Some("url") => {
                    let url = source.get("url").and_then(Value::as_str).ok_or_else(|| {
                        bad("image source must be { type:\"url\", url } or { type:\"base64\", media_type, data }")
                    })?;
                    Ok(ContentPart::Image {
                        prompt_cache_breakpoint: None,
                        source: BinarySource::Url {
                            url: url.to_owned(),
                            media_type: None,
                        },
                        detail: None,
                    })
                }
                Some("base64") => {
                    let media_type = source.get("media_type").and_then(Value::as_str);
                    let data = source.get("data").and_then(Value::as_str);
                    match (media_type, data) {
                        (Some(media_type), Some(data)) => Ok(ContentPart::Image {
                            prompt_cache_breakpoint: None,
                            source: BinarySource::Base64 {
                                media_type: media_type.to_owned(),
                                data: data.to_owned(),
                            },
                            detail: None,
                        }),
                        _ => Err(bad(
                            "image source must be { type:\"url\", url } or { type:\"base64\", media_type, data }",
                        )),
                    }
                }
                _ => Err(bad(
                    "image source must be { type:\"url\", url } or { type:\"base64\", media_type, data }",
                )),
            }
        }
        other => Err(bad(&format!(
            "unsupported content block type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

fn parse_assistant_message(content: Option<&Value>) -> Result<Message, WireParseError> {
    match content {
        Some(Value::String(s)) => Ok(Message::Assistant {
            refusal: None,
            content: MessageContent::Text(s.clone()),
            tool_calls: None,
            reasoning: None,
            reasoning_signature: None,
            replay: None,
        }),
        Some(Value::Array(arr)) => {
            let mut text = String::new();
            let mut reasoning: Option<String> = None;
            let mut reasoning_signature: Option<String> = None;
            let mut tool_calls: Vec<ToolCall> = Vec::new();
            for block in arr {
                let block_obj = block
                    .as_object()
                    .ok_or_else(|| bad("each content block must be an object"))?;
                match block_obj.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(t) = block_obj.get("text").and_then(Value::as_str) {
                            text.push_str(t);
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = block_obj.get("thinking").and_then(Value::as_str) {
                            let mut acc = reasoning.take().unwrap_or_default();
                            acc.push_str(t);
                            reasoning = Some(acc);
                        }
                        if let Some(sig) = block_obj.get("signature").and_then(Value::as_str) {
                            reasoning_signature = Some(sig.to_owned());
                        }
                    }
                    Some("tool_use") => {
                        let id = block_obj
                            .get("id")
                            .and_then(Value::as_str)
                            .ok_or_else(|| bad("tool_use block requires a string \"id\""))?;
                        let name = block_obj
                            .get("name")
                            .and_then(Value::as_str)
                            .ok_or_else(|| bad("tool_use block requires a string \"name\""))?;
                        // `input ?? {}` — a missing/null input becomes an empty object.
                        let arguments = block_obj
                            .get("input")
                            .filter(|v| !v.is_null())
                            .cloned()
                            .unwrap_or_else(|| Value::Object(Map::new()));
                        // Read back the opaque tool-call signature (this
                        // dialect's `signature` field on tool_use, mirroring
                        // thinking.signature — see
                        // `crate::shared::tool_call_signature`) so a replayed
                        // signed call round-trips it to the signing provider's
                        // translator. Distinct from the `thinking` block's
                        // signature read above, which is `reasoning_signature`.
                        let signature =
                            non_empty_signature(block_obj.get("signature").and_then(Value::as_str));
                        tool_calls.push(ToolCall {
                            id: id.to_owned(),
                            name: name.to_owned(),
                            arguments,
                            signature,
                        });
                    }
                    other => {
                        return Err(bad(&format!(
                            "unsupported assistant content block type \"{}\"",
                            other.unwrap_or("undefined")
                        )));
                    }
                }
            }
            Ok(Message::Assistant {
                refusal: None,
                content: MessageContent::Text(text),
                tool_calls: if tool_calls.is_empty() {
                    None
                } else {
                    Some(tool_calls)
                },
                reasoning,
                reasoning_signature,
                replay: None,
            })
        }
        _ => Err(bad(
            "assistant message content must be a string or an array of content blocks",
        )),
    }
}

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
    let name = obj
        .and_then(|o| o.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| bad("each tool requires a string \"name\""))?;
    let description = obj
        .and_then(|o| o.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    // Proxy passthrough: forward the wire `input_schema` verbatim;
    // `ToolDef::passthrough` sets `strict_compatible: false` unconditionally.
    let input_schema = obj
        .and_then(|o| o.get("input_schema"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    Ok(ToolDef::passthrough(name, &description, input_schema))
}

pub(crate) fn parse_tool_choice(
    value: Option<&Value>,
) -> Result<Option<ToolChoice>, WireParseError> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let obj = value
        .as_object()
        .ok_or_else(|| bad("\"tool_choice\" must be an object"))?;
    match obj.get("type").and_then(Value::as_str) {
        Some("auto") => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Auto))),
        Some("none") => Ok(Some(ToolChoice::Mode(ToolChoiceMode::None))),
        // Anthropic `any` (must call some tool) ≈ engine `required`.
        Some("any") => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Required))),
        Some("tool") => match obj.get("name").and_then(Value::as_str) {
            Some(name) => Ok(Some(ToolChoice::Named(NamedToolChoice {
                kind: NamedToolKind::Tool,
                name: name.to_owned(),
            }))),
            None => Err(bad(
                "tool_choice {type:\"tool\"} requires a string \"name\"",
            )),
        },
        other => Err(bad(&format!(
            "unsupported tool_choice type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

/// `parallel_tool_calls = !tool_choice.disable_parallel_tool_use`. A tool_choice
/// with no flag (or a non-object) leaves the core field unset.
pub(crate) fn parse_parallel_tool_calls(tool_choice: Option<&Value>) -> Option<bool> {
    tool_choice?
        .as_object()?
        .get("disable_parallel_tool_use")
        .and_then(Value::as_bool)
        .map(|disable| !disable)
}

/// `thinking: { type:'enabled', budget_tokens }` → engine `reasoning.budget_tokens`
/// (lossless 1:1; `to_native` reconstructs the exact Anthropic config on egress).
fn parse_thinking(value: Option<&Value>) -> Option<ReasoningConfig> {
    let obj = value?.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("enabled") {
        return None;
    }
    let budget_tokens = obj
        .get("budget_tokens")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    Some(ReasoningConfig {
        effort: None,
        budget_tokens,
        ..Default::default()
    })
}

fn collect_provider_params(body: &Map<String, Value>) -> Option<Map<String, Value>> {
    let mut params = Map::new();
    for (key, value) in body {
        if CANONICAL_KEYS.contains(&key.as_str()) {
            continue;
        }
        params.insert(key.clone(), value.clone());
    }
    if params.is_empty() {
        None
    } else {
        Some(params)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base(extra: Value) -> Value {
        let mut b = json!({
            "model": "claude-sonnet-4-5",
            "max_tokens": 100,
            "messages": [{ "role": "user", "content": "hi" }]
        });
        let obj = b.as_object_mut().unwrap();
        for (k, v) in extra.as_object().unwrap() {
            obj.insert(k.clone(), v.clone());
        }
        b
    }

    fn decode(body: Value) -> AnthropicDecoded {
        decode_request(body).expect("decode ok")
    }

    // ── disable_parallel_tool_use → parallelToolCalls (INVERTED) ─────────────

    // ── validation + core scalars ────────────────────────────────────────────

    #[test]
    fn rejects_non_object_and_empty_model() {
        assert!(
            decode_request(Value::Null)
                .unwrap_err()
                .to_string()
                .contains("must be a JSON object")
        );
        assert!(
            decode_request(json!({ "model": "", "max_tokens": 1, "messages": [{ "role": "user", "content": "hi" }] }))
                .unwrap_err()
                .to_string()
                .contains("\"model\" is required")
        );
    }

    #[test]
    fn rejects_missing_or_empty_messages() {
        assert!(
            decode_request(json!({ "model": "m", "max_tokens": 1 }))
                .unwrap_err()
                .to_string()
                .contains("\"messages\" is required")
        );
        assert!(
            decode_request(json!({ "model": "m", "max_tokens": 1, "messages": [] }))
                .unwrap_err()
                .to_string()
                .contains("\"messages\" is required")
        );
    }

    // ── system hoisting ──────────────────────────────────────────────────────

    #[test]
    fn rejects_bad_system() {
        assert!(
            decode_request(base(json!({ "system": 5 })))
                .unwrap_err()
                .to_string()
                .contains("\"system\" must be")
        );
        assert!(
            decode_request(base(json!({ "system": [{ "type": "image" }] })))
                .unwrap_err()
                .to_string()
                .contains("each system block must be")
        );
    }

    // ── message content blocks ───────────────────────────────────────────────

    #[test]
    fn rejects_tool_result_without_id_and_unknown_block() {
        assert!(
            decode_request(base(json!({ "messages": [{ "role": "user", "content": [{ "type": "tool_result", "content": "x" }] }] })))
                .unwrap_err().to_string().contains("tool_use_id")
        );
        assert!(
            decode_request(base(
                json!({ "messages": [{ "role": "user", "content": [{ "type": "video" }] }] })
            ))
            .unwrap_err()
            .to_string()
            .contains("unsupported content block type")
        );
    }

    #[test]
    fn maps_assistant_tool_use_and_thinking_blocks() {
        let d = decode(base(json!({
            "messages": [{ "role": "assistant", "content": [
                { "type": "thinking", "thinking": "analyzing", "signature": "sig_abc" },
                { "type": "text", "text": "answer" },
                { "type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": { "city": "Tokyo" } }
            ] }]
        })));
        let Message::Assistant {
            content: MessageContent::Text(text),
            tool_calls: Some(calls),
            reasoning,
            reasoning_signature,
            ..
        } = &d.request.messages[0]
        else {
            panic!("expected assistant");
        };
        assert_eq!(text, "answer");
        assert_eq!(reasoning.as_deref(), Some("analyzing"));
        assert_eq!(reasoning_signature.as_deref(), Some("sig_abc"));
        assert_eq!(calls[0].id, "toolu_1");
        assert_eq!(calls[0].name, "get_weather");
        assert_eq!(calls[0].arguments, json!({ "city": "Tokyo" }));
    }

    #[test]
    fn rejects_unsupported_role_and_assistant_block() {
        assert!(
            decode_request(base(
                json!({ "messages": [{ "role": "tool", "content": "x" }] })
            ))
            .unwrap_err()
            .to_string()
            .contains("unsupported message role")
        );
        assert!(
            decode_request(base(
                json!({ "messages": [{ "role": "assistant", "content": [{ "type": "image" }] }] })
            ))
            .unwrap_err()
            .to_string()
            .contains("unsupported assistant content block type")
        );
    }

    // ── tools / tool_choice / thinking / provider_params ─────────────────────

    #[test]
    fn maps_tool_choice_variants_and_rejects_unknown() {
        assert_eq!(
            decode(base(json!({ "tool_choice": { "type": "auto" } })))
                .request
                .tool_choice,
            Some(ToolChoice::Mode(ToolChoiceMode::Auto))
        );
        assert_eq!(
            decode(base(json!({ "tool_choice": { "type": "none" } })))
                .request
                .tool_choice,
            Some(ToolChoice::Mode(ToolChoiceMode::None))
        );
        assert_eq!(
            decode(base(json!({ "tool_choice": { "type": "any" } })))
                .request
                .tool_choice,
            Some(ToolChoice::Mode(ToolChoiceMode::Required))
        );
        assert_eq!(
            decode(base(
                json!({ "tool_choice": { "type": "tool", "name": "f" } })
            ))
            .request
            .tool_choice,
            Some(ToolChoice::Named(NamedToolChoice {
                kind: NamedToolKind::Tool,
                name: "f".into()
            }))
        );
        assert!(
            decode_request(base(json!({ "tool_choice": { "type": "wat" } })))
                .unwrap_err()
                .to_string()
                .contains("unsupported tool_choice type")
        );
    }

    #[test]
    fn maps_thinking_to_reasoning_budget() {
        let d = decode(base(
            json!({ "thinking": { "type": "enabled", "budget_tokens": 8192 } }),
        ));
        assert_eq!(
            d.request.reasoning,
            Some(ReasoningConfig {
                effort: None,
                budget_tokens: Some(8192),
                ..Default::default()
            })
        );
    }

    // ── tool-call signature ingress ──────────────────────────────────────────
    // `tool_use.signature` is the per-call signature; it is deliberately
    // distinct from the message-level `thinking.signature` →
    // `reasoning_signature` lane asserted elsewhere in this module.

    fn first_tool_call_signature(d: &AnthropicDecoded) -> Option<String> {
        match &d.request.messages[0] {
            Message::Assistant { tool_calls, .. } => tool_calls
                .as_ref()
                .and_then(|c| c.first())
                .and_then(|c| c.signature.clone()),
            _ => None,
        }
    }

    #[test]
    fn reads_tool_use_signature_onto_tool_call_signature() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": [
                { "type": "tool_use", "id": "toolu_0", "name": "record_result",
                  "input": { "v": 1 }, "signature": "SIG==" }
            ] }]
        }));
        assert_eq!(first_tool_call_signature(&d).as_deref(), Some("SIG=="));
    }

    #[test]
    fn tool_use_without_signature_decodes_with_no_signature() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": [
                { "type": "tool_use", "id": "toolu_0", "name": "f", "input": {} }
            ] }]
        }));
        assert_eq!(first_tool_call_signature(&d), None);
    }

    #[test]
    fn empty_tool_use_signature_reads_as_absent() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": [
                { "type": "tool_use", "id": "toolu_0", "name": "f", "input": {}, "signature": "" }
            ] }]
        }));
        assert_eq!(first_tool_call_signature(&d), None);
    }

    #[test]
    fn tool_use_signature_is_distinct_from_the_thinking_signature() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": [
                { "type": "thinking", "thinking": "hmm", "signature": "THINK_SIG" },
                { "type": "tool_use", "id": "toolu_0", "name": "f", "input": {}, "signature": "CALL_SIG" }
            ] }]
        }));
        let Message::Assistant {
            reasoning_signature,
            ..
        } = &d.request.messages[0]
        else {
            panic!("expected an assistant message");
        };
        assert_eq!(reasoning_signature.as_deref(), Some("THINK_SIG"));
        assert_eq!(first_tool_call_signature(&d).as_deref(), Some("CALL_SIG"));
    }
}
