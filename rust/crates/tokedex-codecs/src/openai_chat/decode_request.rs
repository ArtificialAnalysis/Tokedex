//! Server-direction (3): OpenAI Chat Completions wire request → canonical IR.
//!
//! Port of `codecs/src/openai-chat/decode-request.ts` (itself moved verbatim from
//! the gateway's `ingress/chat-completions.ts`). Produces a [`Decoded`] envelope:
//! the canonical [`ChatRequest`], the verbatim `raw_request`, and the collect-all
//! `provider_params` lane (every non-canonical body key, gated gateway-side). The
//! only behavioural difference from the gateway code is the error type —
//! [`WireParseError`] (codec-owned), which the gateway re-maps to its 400 envelope
//! with the same message.

use std::borrow::Cow;
use std::sync::LazyLock;

use serde_json::{Map, Value, json};
use tokedex_core::codec::Decoded;
use tokedex_core::tools::ToolDef;
use tokedex_core::types::{
    BinarySource, ChatRequest, ContentPart, ImageDetail, Message, MessageContent, NamedToolChoice,
    NamedToolKind, ReasoningConfig, ReasoningEffort, ResponseFormat, ToolCall, ToolChoice,
    ToolChoiceMode,
};

use crate::shared::errors::WireParseError;
use crate::shared::inert_fields::without_inert_fields;
use crate::shared::json::is_finite_number;
use crate::shared::tool_call_signature::extract_tool_call_signature;

/// OpenAI-Chat carries no decode side-band (no `previous_response_id` / `store`),
/// so the dialect's `Extra` is the unit type.
pub type OpenAiChatExtra = ();

/// The OpenAI-Chat [`Decoded`] envelope.
pub type OpenAiChatDecoded = Decoded<OpenAiChatExtra>;

/// Keys this codec CONSUMES into the canonical engine request. Everything else on
/// the body is a provider-native knob with no engine home → collected route-blind
/// into the `provider_params` lane (collect-all) and gated gateway-side. Canonical
/// keys are EXCLUDED from the lane (they already have an engine home).
const CANONICAL_KEYS: &[&str] = &[
    "model",
    "messages",
    "temperature",
    "top_p",
    "max_completion_tokens",
    "max_tokens",
    "stop",
    "stream",
    "tools",
    "tool_choice",
    "response_format",
    "reasoning_effort",
    "prompt_cache_key",
    "seed",
    "logprobs",
    "top_logprobs",
    "parallel_tool_calls",
    // Recognized cross-dialect field, INERT on chat (a Responses-dialect concept).
    // Excluded so a stray `target_provider` here is silently ignored rather than
    // collected-then-rejected as unknown — preserves "other dialects unaffected".
    "target_provider",
];

/// Chat's own defaults, which many clients send with every request.
static INERT_FIELDS: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "audio": [null],
        "frequency_penalty": [null, 0],
        "logit_bias": [null, {}],
        "metadata": [null, {}],
        "modalities": [null, ["text"]],
        "n": [null, 1],
        "prediction": [null],
        "presence_penalty": [null, 0],
        "safety_identifier": [null],
        "service_tier": [null, "auto"],
        "stop": [null],
        "store": [null, false],
        "user": [null],
        "verbosity": [null],
    })
});

#[inline]
fn bad(message: &str) -> WireParseError {
    WireParseError::new(message)
}

/// Decode an OpenAI Chat Completions wire body into the canonical IR (+ lanes).
pub fn decode_request(sent: Value) -> Result<OpenAiChatDecoded, WireParseError> {
    let body = without_inert_fields(Cow::Borrowed(&sent), &INERT_FIELDS);
    let obj = body
        .as_object()
        .ok_or_else(|| bad("request body must be a JSON object"))?;

    let model = match obj.get("model") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(bad("\"model\" is required and must be a non-empty string")),
    };

    let raw_messages = match obj.get("messages") {
        Some(Value::Array(arr)) if !arr.is_empty() => arr,
        _ => {
            return Err(bad(
                "\"messages\" is required and must be a non-empty array",
            ));
        }
    };
    let messages = raw_messages
        .iter()
        .map(parse_message)
        .collect::<Result<Vec<_>, _>>()?;

    let temperature = obj
        .get("temperature")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_f64);
    let top_p = obj
        .get("top_p")
        .filter(|v| is_finite_number(v))
        .and_then(Value::as_f64);
    // The newer `max_completion_tokens` wins over legacy `max_tokens` (nullish).
    let max_output_tokens = obj
        .get("max_completion_tokens")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("max_tokens"))
        .and_then(Value::as_number)
        .cloned();
    let stop_sequences = parse_stop(obj.get("stop"))?;
    let stream = matches!(obj.get("stream"), Some(Value::Bool(true)));
    let tools = parse_tools(obj.get("tools"))?;
    let tool_choice = parse_tool_choice(obj.get("tool_choice"))?;
    let response_format = parse_response_format(obj.get("response_format"))?;
    let reasoning = match obj.get("reasoning_effort").and_then(Value::as_str) {
        Some("low") => Some(ReasoningEffort::Low),
        Some("medium") => Some(ReasoningEffort::Medium),
        Some("high") => Some(ReasoningEffort::High),
        _ => None,
    }
    .map(|effort| ReasoningConfig {
        effort: Some(effort),
        budget_tokens: None,
        ..Default::default()
    });
    let seed = obj.get("seed").and_then(Value::as_number).cloned();
    let logprobs = obj.get("logprobs").and_then(Value::as_bool);
    let top_logprobs = obj.get("top_logprobs").and_then(Value::as_number).cloned();
    let parallel_tool_calls = obj.get("parallel_tool_calls").and_then(Value::as_bool);

    let request = ChatRequest {
        model,
        messages,
        tools,
        tool_choice,
        temperature,
        top_p,
        max_output_tokens,
        stream: if stream { Some(true) } else { None },
        stream_options: None,
        stop_sequences,
        reasoning,
        response_format,
        seed,
        logprobs,
        top_logprobs,
        parallel_tool_calls,
        provider_options: match obj.get("prompt_cache_key") {
            Some(Value::String(key)) => Some(std::collections::BTreeMap::from([(
                "openai".into(),
                Map::from_iter([("prompt_cache_key".into(), Value::String(key.clone()))]),
            )])),
            Some(value) if !value.is_null() => {
                return Err(bad(r#""prompt_cache_key" must be a string"#));
            }
            _ => None,
        },
        extra: None,
        tags: None,
    };

    let provider_params = collect_provider_params(obj);

    Ok(Decoded {
        request,
        raw_request: sent.clone(),
        provider_params,
        extra: (),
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

fn parse_stop(value: Option<&Value>) -> Result<Option<Vec<String>>, WireParseError> {
    match value {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(vec![s.clone()])),
        Some(Value::Array(arr)) if arr.iter().all(Value::is_string) => Ok(Some(
            arr.iter()
                .map(|v| v.as_str().unwrap_or_default().to_owned())
                .collect(),
        )),
        _ => Err(bad("\"stop\" must be a string or array of strings")),
    }
}

fn parse_message(raw: &Value) -> Result<Message, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each message must be an object"))?;
    match obj.get("role").and_then(Value::as_str) {
        // OpenAI's `developer` role is the o-series rename of `system`.
        Some("system" | "developer") => Ok(Message::System {
            prompt_cache_breakpoint: None,
            content: content_to_string(obj.get("content"))?,
        }),
        Some("user") => Ok(Message::User {
            content: parse_user_content(obj.get("content"))?,
        }),
        Some("assistant") => parse_assistant_message(obj),
        Some("tool") => {
            let tool_call_id = obj
                .get("tool_call_id")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("tool message requires a string \"tool_call_id\""))?;
            Ok(Message::Tool {
                prompt_cache_breakpoint: None,
                tool_call_id: tool_call_id.to_owned(),
                content: parse_tool_content(obj.get("content"))?,
            })
        }
        other => Err(bad(&format!(
            "unsupported message role \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

fn content_to_string(content: Option<&Value>) -> Result<String, WireParseError> {
    match content {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        // Array-of-text-parts (system/tool can arrive this way) → joined text.
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|part| {
                part["text"]
                    .as_str()
                    .filter(|_| part["type"] == "text")
                    .ok_or_else(|| {
                        bad("a system, developer or tool message takes only text content parts, each with a string \"text\"")
                    })
            })
            .collect(),
        _ => Err(bad(
            "message content must be a string or array of content parts",
        )),
    }
}

/// Tool-message content is a DELIBERATE superset of the OpenAI Chat Completions
/// wire: stock OpenAI has no way to express an image in a `role:"tool"` message,
/// but the gateway accepts an array of `text` + `image_url` parts (the same
/// shape user messages already accept) so multimodal tool output can round-trip.
/// A string or a text-only array flattens byte-identically (as before); an array
/// carrying a non-text part is parsed with [`parse_user_part`] — REUSED, never
/// forked, so tool-image and user-image parsing can't drift.
fn parse_tool_content(content: Option<&Value>) -> Result<MessageContent, WireParseError> {
    let Some(Value::Array(arr)) = content else {
        return Ok(MessageContent::Text(content_to_string(content)?));
    };
    let has_non_text = arr.iter().any(|part| {
        part.as_object()
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            != Some("text")
    });
    if !has_non_text {
        return Ok(MessageContent::Text(content_to_string(content)?));
    }
    // User ingress supports these OpenAI wire parts, but canonical audio/video
    // is not supported in tool results. Keep that boundary loud and stable
    // rather than accidentally accepting them through the shared part parser.
    Ok(MessageContent::Parts(
        arr.iter()
            .map(|part| {
                if let Some(kind @ ("file" | "input_audio")) = part
                    .as_object()
                    .and_then(|o| o.get("type"))
                    .and_then(Value::as_str)
                {
                    return Err(bad(&format!(
                        "unsupported tool content part type \"{kind}\""
                    )));
                }
                parse_user_part(part)
            })
            .collect::<Result<_, _>>()?,
    ))
}

fn parse_user_content(content: Option<&Value>) -> Result<MessageContent, WireParseError> {
    match content {
        Some(Value::String(s)) => Ok(MessageContent::Text(s.clone())),
        Some(Value::Array(arr)) => Ok(MessageContent::Parts(
            arr.iter().map(parse_user_part).collect::<Result<_, _>>()?,
        )),
        _ => Err(bad(
            "user message content must be a string or array of content parts",
        )),
    }
}

fn parse_user_part(raw: &Value) -> Result<ContentPart, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each user content part must be an object"))?;
    match obj.get("type").and_then(Value::as_str) {
        Some("text") => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("text content part requires a string \"text\""))?;
            Ok(ContentPart::Text {
                prompt_cache_breakpoint: None,
                text: text.to_owned(),
            })
        }
        Some("image_url") => {
            let image_url = obj.get("image_url").and_then(Value::as_object);
            let url = image_url
                .and_then(|iu| iu.get("url"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    bad("image_url content part requires an \"image_url\" object with a string \"url\"")
                })?;
            // A base64 data URL is inline bytes, not a reference: Anthropic and
            // Gemini refuse a `data:` URI in their URL image slots, so split it
            // here. The OpenAI translator re-joins it byte for byte.
            let detail = match image_url.and_then(|image| image.get("detail")) {
                None | Some(Value::Null) => None,
                Some(Value::String(detail)) => Some(match detail.as_str() {
                    "low" => ImageDetail::Low,
                    "high" => ImageDetail::High,
                    "auto" => ImageDetail::Auto,
                    "original" => ImageDetail::Original,
                    _ => return Err(bad("image_url.detail must be auto, low, high, or original")),
                }),
                _ => return Err(bad("image_url.detail must be auto, low, high, or original")),
            };
            let source = match parse_base64_data_url(url) {
                Some((media_type, data)) => BinarySource::Base64 {
                    media_type: media_type.to_owned(),
                    data: data.to_owned(),
                },
                None => BinarySource::Url {
                    url: url.to_owned(),
                    media_type: None,
                },
            };
            Ok(ContentPart::Image {
                source,
                detail,
                prompt_cache_breakpoint: None,
            })
        }
        Some("file") => {
            let file = obj
                .get("file")
                .and_then(Value::as_object)
                .ok_or_else(|| bad("file content part requires a file object"))?;
            let filename = file
                .get("filename")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let source = if let Some(id) = file.get("file_id") {
                if file.contains_key("file_data") {
                    return Err(bad(
                        "file content part takes either file_data or file_id, not both",
                    ));
                }
                let id = id
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| bad("file_id must be a non-empty string"))?;
                BinarySource::FileId {
                    file_id: id.into(),
                    provider: Some("openai".into()),
                    media_type: None,
                }
            } else {
                let data = file
                    .get("file_data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| bad("file content part requires file_data or file_id"))?;
                if let Ok(url) = url::Url::parse(data)
                    && matches!(url.scheme(), "http" | "https")
                {
                    let pdf = url.path().to_ascii_lowercase().ends_with(".pdf")
                        || filename
                            .as_deref()
                            .is_some_and(|name| name.trim().to_ascii_lowercase().ends_with(".pdf"));
                    BinarySource::Url {
                        url: data.into(),
                        media_type: pdf.then(|| "application/pdf".into()),
                    }
                } else {
                    let (media_type, data) = parse_base64_data_url(data).ok_or_else(|| {
                        bad("file file_data must be a base64 data URL or an http(s) URL")
                    })?;
                    let lower = media_type.to_ascii_lowercase();
                    if lower.starts_with("audio/") {
                        return Err(bad(&format!(
                            "unsupported file content MIME type \"{media_type}\""
                        )));
                    }
                    if lower.starts_with("video/") {
                        return Ok(ContentPart::Video {
                            source: BinarySource::Base64 {
                                media_type: lower,
                                data: data.into(),
                            },
                            video_metadata: None,
                        });
                    }
                    BinarySource::Base64 {
                        media_type: media_type.into(),
                        data: data.into(),
                    }
                }
            };
            Ok(ContentPart::File {
                source,
                filename,
                prompt_cache_breakpoint: None,
            })
        }
        Some("input_audio") => {
            let input_audio = obj.get("input_audio").and_then(Value::as_object);
            let (Some(data), Some(format)) = (
                input_audio
                    .and_then(|audio| audio.get("data"))
                    .and_then(Value::as_str),
                input_audio
                    .and_then(|audio| audio.get("format"))
                    .and_then(Value::as_str),
            ) else {
                return Err(bad(
                    "input_audio content part requires an \"input_audio\" object with string \"data\" and \"format\"",
                ));
            };
            let media_type = match format {
                "wav" => "audio/wav",
                "mp3" => "audio/mpeg",
                _ => return Err(bad(&format!("unsupported input_audio format \"{format}\""))),
            };
            Ok(ContentPart::Audio {
                source: BinarySource::Base64 {
                    media_type: media_type.to_owned(),
                    data: data.to_owned(),
                },
            })
        }
        other => Err(bad(&format!(
            "unsupported user content part type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

/// Parse a base64 data URL, as sent in `file.file_data` and `image_url.url`.
/// Parameters and non-base64 data URLs deliberately do not match.
fn parse_base64_data_url(value: &str) -> Option<(&str, &str)> {
    let rest = value.strip_prefix("data:")?;
    let (header, data) = rest.split_once(',')?;
    let media_type = header.strip_suffix(";base64")?;
    if media_type.is_empty() || media_type.contains(';') {
        return None;
    }
    Some((media_type, data))
}

fn parse_assistant_message(obj: &Map<String, Value>) -> Result<Message, WireParseError> {
    let mut refusal = String::new();
    let content = if let Some(parts) = obj.get("content").and_then(Value::as_array) {
        let mut text = String::new();
        for part in parts {
            match part["type"].as_str() {
                Some("text") => text.push_str(
                    part["text"]
                        .as_str()
                        .ok_or_else(|| bad("invalid assistant text part"))?,
                ),
                Some("refusal") => refusal.push_str(
                    part["refusal"]
                        .as_str()
                        .ok_or_else(|| bad("invalid assistant refusal part"))?,
                ),
                _ => return Err(bad("unsupported assistant content part")),
            }
        }
        text
    } else {
        content_to_string(obj.get("content"))?
    };
    let refusal = match obj.get("refusal") {
        Some(Value::String(refusal)) => Some(refusal.clone()),
        None | Some(Value::Null) => (!refusal.is_empty()).then_some(refusal),
        _ => return Err(bad("assistant refusal must be a string or null")),
    };
    let tool_calls = match obj.get("tool_calls") {
        None | Some(Value::Null) => None,
        Some(Value::Array(calls)) => Some(
            calls
                .iter()
                .map(parse_wire_tool_call)
                .collect::<Result<_, _>>()?,
        ),
        _ => return Err(bad("assistant tool_calls must be an array")),
    };
    Ok(Message::Assistant {
        refusal,
        content: MessageContent::Text(content),
        tool_calls,
        reasoning: obj
            .get("reasoning_content")
            .and_then(Value::as_str)
            .map(str::to_owned),
        reasoning_signature: None,
        replay: None,
    })
}

fn parse_wire_tool_call(raw: &Value) -> Result<ToolCall, WireParseError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("each tool_call must be an object"))?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("tool_call requires a string \"id\""))?;
    let function = obj.get("function").and_then(Value::as_object);
    let name = function
        .and_then(|f| f.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| bad("tool_call requires a \"function\" with a string \"name\""))?;
    // Keep the raw JSON-string arguments as-is — the provider translator passes
    // string arguments through untouched, so the round-trip stays lossless. A
    // non-string `arguments` is re-stringified (TS `JSON.stringify(args ?? {})`).
    let args = function.and_then(|f| f.get("arguments"));
    let arguments = match args {
        Some(Value::String(s)) => Value::String(s.clone()),
        Some(other) => Value::String(serde_json::to_string(other).unwrap_or_else(|_| "{}".into())),
        None => Value::String("{}".to_owned()),
    };
    // Read back the opaque tool-call signature a client echoed verbatim off the
    // shared `extra_content` wire home (see `crate::shared::tool_call_signature`),
    // so a replayed tool call round-trips its signature to the signing provider's
    // translator. Goes through the shared reader, like every other touchpoint —
    // a local copy of the presence rule is exactly what the module's tripwire
    // comment forbids.
    let signature = extract_tool_call_signature(obj.get("extra_content"));
    Ok(ToolCall {
        id: id.to_owned(),
        name: name.to_owned(),
        arguments,
        signature,
    })
}

const MAX_ECHOED_NAME: usize = 64;

/// Refuses a setting's field that Chat Completions has no name for, or takes in another form: it
/// may ask for a capability, so it is never left out. One set to null asks for nothing.
pub(crate) fn only_fields(
    setting: &Value,
    known: &[&str],
    path: &str,
) -> Result<(), WireParseError> {
    for (name, value) in setting.as_object().into_iter().flatten() {
        if value.is_null() {
            continue;
        }
        if !known.contains(&name.as_str()) {
            let name: String = name.chars().take(MAX_ECHOED_NAME).collect();
            return Err(bad(&format!(
                "\"{path}.{name}\" is not a field of the Chat Completions API"
            )));
        }
        let (kind, holds) = match name.as_str() {
            "type" | "name" | "description" => ("a string", value.is_string()),
            "strict" => ("a boolean", value.is_boolean()),
            _ => ("an object", value.is_object()),
        };
        if !holds {
            return Err(bad(&format!("\"{path}.{name}\" must be {kind} or null")));
        }
    }
    Ok(())
}

fn parse_tools(value: Option<&Value>) -> Result<Option<Vec<ToolDef>>, WireParseError> {
    match value {
        None => Ok(None),
        Some(Value::Array(arr)) if arr.is_empty() => Ok(None),
        Some(Value::Array(arr)) => Ok(Some(
            arr.iter()
                .enumerate()
                .map(|(index, tool)| parse_tool(tool, index))
                .collect::<Result<_, _>>()?,
        )),
        _ => Err(bad("\"tools\" must be an array")),
    }
}

fn parse_tool(raw: &Value, index: usize) -> Result<ToolDef, WireParseError> {
    let obj = raw.as_object();
    let is_function = obj.and_then(|o| o.get("type")).and_then(Value::as_str) == Some("function");
    if !is_function {
        return Err(bad("each tool must be an object with type \"function\""));
    }
    let function = obj
        .and_then(|o| o.get("function"))
        .and_then(Value::as_object);
    let name = function
        .and_then(|f| f.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| bad("tool.function requires a string \"name\""))?;
    let path = format!("tools[{index}]");
    only_fields(raw, &["type", "function", "cache_control"], &path)?;
    only_fields(
        &raw["function"],
        &[
            "name",
            "description",
            "parameters",
            "strict",
            "cache_control",
        ],
        &format!("{path}.function"),
    )?;
    let description = function
        .and_then(|f| f.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    // Proxy passthrough: forward the already-built JSON Schema verbatim.
    // `ToolDef::passthrough` sets `strict_compatible: false` UNCONDITIONALLY —
    // an inbound wire `strict: true` is deliberately NOT honored here ("never
    // force strict mode on a passthrough schema we didn't author", the TS
    // policy). The responseFormat lane's `strict` is preserved separately.
    let parameters = function
        .and_then(|f| f.get("parameters"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    Ok(ToolDef::passthrough(name, &description, parameters))
}

fn parse_tool_choice(value: Option<&Value>) -> Result<Option<ToolChoice>, WireParseError> {
    match value {
        None => Ok(None),
        Some(Value::String(s)) => match s.as_str() {
            "auto" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Auto))),
            "none" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::None))),
            "required" => Ok(Some(ToolChoice::Mode(ToolChoiceMode::Required))),
            _ => Err(tool_choice_error()),
        },
        Some(choice @ Value::Object(o))
            if o.get("type").and_then(Value::as_str) == Some("function") =>
        {
            let name = o
                .get("function")
                .and_then(Value::as_object)
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str);
            match name {
                Some(name) => {
                    only_fields(choice, &["type", "function"], "tool_choice")?;
                    only_fields(&choice["function"], &["name"], "tool_choice.function")?;
                    Ok(Some(ToolChoice::Named(NamedToolChoice {
                        kind: NamedToolKind::Tool,
                        name: name.to_owned(),
                    })))
                }
                None => Err(tool_choice_error()),
            }
        }
        _ => Err(tool_choice_error()),
    }
}

fn tool_choice_error() -> WireParseError {
    bad(
        "\"tool_choice\" must be \"auto\" | \"none\" | \"required\" | { type: \"function\", function: { name } }",
    )
}

fn parse_response_format(value: Option<&Value>) -> Result<Option<ResponseFormat>, WireParseError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let obj = value
        .as_object()
        .ok_or_else(|| bad("\"response_format\" must be an object"))?;
    let kind = obj.get("type").and_then(Value::as_str);
    if matches!(kind, Some("text" | "json_object" | "json_schema")) {
        let known: &[&str] = if kind == Some("json_schema") {
            &["type", "json_schema"]
        } else {
            &["type"]
        };
        only_fields(value, known, "response_format")?;
    }
    match kind {
        Some("text") => Ok(Some(ResponseFormat::Mode(
            tokedex_core::types::ResponseFormatMode::Text,
        ))),
        Some("json_object") => Ok(Some(ResponseFormat::Mode(
            tokedex_core::types::ResponseFormatMode::Json,
        ))),
        Some("json_schema") => {
            let js = obj.get("json_schema").and_then(Value::as_object);
            let schema = js.and_then(|j| j.get("schema")).filter(|v| v.is_object());
            let Some(schema) = schema else {
                return Err(bad(
                    "json_schema response_format requires a \"json_schema\" object with a \"schema\"",
                ));
            };
            only_fields(
                &value["json_schema"],
                &["name", "description", "schema", "strict"],
                "response_format.json_schema",
            )?;
            Ok(Some(ResponseFormat::JsonSchema {
                json_schema: schema.clone(),
                name: js
                    .and_then(|j| j.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                description: js
                    .and_then(|j| j.get("description"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                strict: match js.and_then(|j| j.get("strict")) {
                    Some(Value::Null) => tokedex_core::ir::Presence::Null,
                    Some(Value::Bool(value)) => tokedex_core::ir::Presence::Value(*value),
                    _ => Default::default(),
                },
            }))
        }
        other => Err(bad(&format!(
            "unsupported response_format type \"{}\"",
            other.unwrap_or("undefined")
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_test_suite::vectors;

    fn decode(body: Value) -> OpenAiChatDecoded {
        decode_request(body).expect("decode ok")
    }

    fn user(content: Value) -> Value {
        json!({ "role": "user", "content": content })
    }

    fn assistant_tool_call_signature(d: &OpenAiChatDecoded) -> Option<String> {
        match &d.request.messages[0] {
            Message::Assistant { tool_calls, .. } => tool_calls
                .as_ref()
                .and_then(|c| c.first())
                .and_then(|c| c.signature.clone()),
            _ => None,
        }
    }

    // ── Google thought-signature ingress (extra_content.google.thought_signature) ─

    #[test]
    fn reads_extra_content_thought_signature_onto_tool_call_signature() {
        let d = decode(json!({
            "model": "m",
            "messages": [{
                "role": "assistant",
                "content": null,
                "tool_calls": [{
                    "id": "call_0",
                    "type": "function",
                    "function": { "name": "record_result", "arguments": "{\"v\":1}" },
                    "extra_content": { "google": { "thought_signature": "SIG==" } }
                }]
            }]
        }));
        assert_eq!(assistant_tool_call_signature(&d).as_deref(), Some("SIG=="));
    }

    #[test]
    fn tool_call_without_extra_content_decodes_with_no_signature() {
        let d = decode(json!({
            "model": "m",
            "messages": [{
                "role": "assistant",
                "content": null,
                "tool_calls": [{ "id": "call_0", "type": "function", "function": { "name": "f", "arguments": "{}" } }]
            }]
        }));
        assert_eq!(assistant_tool_call_signature(&d), None);
    }

    // Exhaustive presence-rule pin at this dialect's ingress: empty string,
    // non-string, and every malformed carrier shape all read as absent. This
    // site used to carry a local copy of the rule; it now goes through the
    // shared `crate::shared::tool_call_signature` reader like every other
    // touchpoint, and this test is what keeps the two from silently re-forking
    // if anyone reintroduces a local one.
    // (Parity: TS `shared/tool-call-signature.test.ts` "openai-chat dialect:
    // empty signature is absent"; Python `test_decode_treats_an_empty_signature_as_absent`.)
    #[test]
    fn malformed_or_empty_extra_content_signatures_all_read_as_absent() {
        let decode_with = |extra: Value| {
            decode(json!({
                "model": "m",
                "messages": [{
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [{
                        "id": "call_0",
                        "type": "function",
                        "function": { "name": "f", "arguments": "{}" },
                        "extra_content": extra
                    }]
                }]
            }))
        };
        for extra in [
            json!({ "google": { "thought_signature": "" } }), // empty ⇒ absent
            json!({ "google": { "thought_signature": 5 } }),  // non-string ⇒ absent
            json!({ "google": { "thought_signature": true } }),
            json!({ "google": { "thought_signature": {} } }),
            json!({ "google": { "thought_signature": null } }),
            json!({ "google": {} }),     // missing key
            json!({ "google": "nope" }), // google not an object
            json!({ "google": [{ "thought_signature": "SIG==" }] }),
            json!({}),
            json!("nope"), // extra_content not an object
            json!([{ "google": { "thought_signature": "SIG==" } }]),
            json!(null),
        ] {
            assert_eq!(
                assistant_tool_call_signature(&decode_with(extra.clone())),
                None,
                "must read as absent: {extra}"
            );
        }
        // The one shape that DOES carry a signature, as a control.
        assert_eq!(
            assistant_tool_call_signature(&decode_with(
                json!({ "google": { "thought_signature": "SIG==" } })
            ))
            .as_deref(),
            Some("SIG==")
        );
    }

    // CANON (TS `openai-chat/thought-signature.test.ts`): `extra_content` is the
    // ONE ingress carrier. `provider_specific_fields` — LiteLLM's prior art, and
    // this design's own earlier draft — is NOT a second accept lane; a signature
    // spelled there is invisible, exactly like any other unknown key. Widening
    // this in one language means the same request body produces a DIFFERENT
    // provider egress depending on which runtime serves it.
    #[test]
    fn ignores_a_signature_under_provider_specific_fields() {
        let d = decode(json!({
            "model": "m",
            "messages": [{
                "role": "assistant",
                "content": null,
                "tool_calls": [{
                    "id": "call_0",
                    "type": "function",
                    "function": { "name": "f", "arguments": "{}" },
                    "provider_specific_fields": { "google": { "thought_signature": "PSF==" } }
                }]
            }]
        }));
        assert_eq!(assistant_tool_call_signature(&d), None);
    }

    #[test]
    fn decodes_chat_cache_key_as_canonical_affinity() {
        let mut body =
            json!({"model":"fixture","messages":[user(json!("hi"))],"prompt_cache_key":"session"});
        let decoded = decode(body.clone());
        assert!(decoded.provider_params.is_none());
        assert_eq!(
            crate::canonical::chat_request(&decoded.request).unwrap()["promptCache"],
            json!({"key":"session"})
        );
        body["prompt_cache_key"] = Value::Null;
        assert!(decode(body.clone()).request.provider_options.is_none());
        body["prompt_cache_key"] = json!(4);
        assert!(decode_request(body).is_err());
    }

    // ── seed / logprobs / parallel_tool_calls → canonical core fields ────────

    // ── validation + required fields ─────────────────────────────────────────

    #[test]
    fn rejects_non_object_and_missing_required() {
        assert!(
            decode_request(Value::Null)
                .unwrap_err()
                .to_string()
                .contains("must be a JSON object")
        );
        assert!(
            decode_request(json!("nope"))
                .unwrap_err()
                .to_string()
                .contains("must be a JSON object")
        );
        assert!(
            decode_request(json!({ "messages": [user(json!("hi"))] }))
                .unwrap_err()
                .to_string()
                .contains("\"model\" is required")
        );
        assert!(
            decode_request(json!({ "model": "", "messages": [user(json!("hi"))] }))
                .unwrap_err()
                .to_string()
                .contains("\"model\" is required")
        );
        assert!(
            decode_request(json!({ "model": "m" }))
                .unwrap_err()
                .to_string()
                .contains("\"messages\" is required")
        );
        assert!(
            decode_request(json!({ "model": "m", "messages": [] }))
                .unwrap_err()
                .to_string()
                .contains("\"messages\" is required")
        );
    }

    // ── message roles ───────────────────────────────────────────────────────

    #[test]
    fn maps_all_roles_including_developer() {
        let d = decode(json!({
            "model": "m",
            "messages": [
                { "role": "system", "content": "sys" },
                { "role": "developer", "content": "dev" },
                { "role": "user", "content": "hi" },
                { "role": "assistant", "content": "yo" },
                { "role": "tool", "tool_call_id": "call_1", "content": "{\"ok\":true}" }
            ]
        }));
        let m = &d.request.messages;
        assert!(matches!(m[0], Message::System { .. }));
        assert!(matches!(&m[1], Message::System { content, .. } if content == "dev"));
        assert!(matches!(m[2], Message::User { .. }));
        assert!(matches!(m[3], Message::Assistant { .. }));
        assert!(matches!(&m[4], Message::Tool { tool_call_id, .. } if tool_call_id == "call_1"));
    }

    #[test]
    fn rejects_unsupported_role_and_tool_without_id() {
        assert!(
            decode_request(
                json!({ "model": "m", "messages": [{ "role": "spooky", "content": "x" }] })
            )
            .unwrap_err()
            .to_string()
            .contains("unsupported message role")
        );
        assert!(
            decode_request(
                json!({ "model": "m", "messages": [{ "role": "tool", "content": "x" }] })
            )
            .unwrap_err()
            .to_string()
            .contains("tool_call_id")
        );
    }

    // ── multimodal user content ──────────────────────────────────────────────

    #[test]
    fn rejects_bad_image_url_and_unknown_part() {
        assert!(decode_request(json!({ "model": "m", "messages": [user(json!([{ "type": "image_url", "image_url": {} }]))] }))
            .unwrap_err().to_string().contains("image_url"));
        assert!(decode_request(json!({ "model": "m", "messages": [user(json!([{ "type": "video", "url": "x" }]))] }))
            .unwrap_err().to_string().contains("unsupported user content part type"));
    }

    #[test]
    fn image_detail_preserves_original_and_refuses_invalid_values() {
        let decoded = decode(
            json!({"model":"m","messages":[user(json!([{"type":"image_url","image_url":{"url":"https://example.test/image.png","detail":"original"}}]))]}),
        );
        let Message::User {
            content: MessageContent::Parts(parts),
        } = &decoded.request.messages[0]
        else {
            panic!("expected parts")
        };
        assert!(matches!(
            &parts[0],
            ContentPart::Image {
                detail: Some(ImageDetail::Original),
                ..
            }
        ));
        for invalid in [json!("invalid"), json!(1), json!({})] {
            assert!(decode_request(json!({"model":"m","messages":[user(json!([{"type":"image_url","image_url":{"url":"https://example.test/image.png","detail":invalid}}]))]})).is_err());
        }
    }

    #[test]
    fn decodes_document_files_and_preserves_uploaded_file_ownership() {
        for (file, expected) in [
            (
                json!({"file_data":"data:application/pdf;base64,JVBERg==","filename":"report.pdf"}),
                json!({"type":"file","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERg=="},"filename":"report.pdf"}),
            ),
            (
                json!({"file_id":"file-fixture"}),
                json!({"type":"file","source":{"type":"file_id","fileId":"file-fixture","provider":"openai"}}),
            ),
            (
                json!({"file_data":"https://example.test/report.PDF"}),
                json!({"type":"file","source":{"type":"url","url":"https://example.test/report.PDF","mediaType":"application/pdf"}}),
            ),
        ] {
            let decoded = decode(
                json!({"model":"m","messages":[user(json!([{"type":"file","file":file}]))]}),
            );
            let Message::User {
                content: MessageContent::Parts(parts),
            } = &decoded.request.messages[0]
            else {
                panic!("expected user parts")
            };
            assert_eq!(serde_json::to_value(&parts[0]).unwrap(), expected);
        }
        for file in [
            json!({"file_data":"data:audio/wav;base64,AAEC"}),
            json!({"file_data":"not a data URL"}),
            json!({"file_id":""}),
            json!({"file_id":"file-fixture","file_data":"data:application/pdf;base64,JVBERg=="}),
        ] {
            assert!(
                decode_request(
                    json!({"model":"m","messages":[user(json!([{"type":"file","file":file}]))]})
                )
                .is_err()
            );
        }
    }

    // ── tool-message content: OpenAI-superset (array with image_url) ─────────

    #[test]
    fn tool_array_with_image_url_becomes_image_part() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "tool", "tool_call_id": "call_1", "content": [
                { "type": "text", "text": "36 rows" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,SGk=" } }
            ] }]
        }));
        let Message::Tool {
            prompt_cache_breakpoint: None,
            content: MessageContent::Parts(parts),
            ..
        } = &d.request.messages[0]
        else {
            panic!("expected tool parts");
        };
        assert!(matches!(&parts[0], ContentPart::Text { text, .. } if text == "36 rows"));
        assert!(matches!(
            &parts[1],
            ContentPart::Image { prompt_cache_breakpoint: None, source: BinarySource::Base64 { media_type, data }, .. }
                if media_type == "image/png" && data == "SGk="
        ));
    }

    #[test]
    fn tool_array_with_audio_and_video_wire_parts_is_rejected_stably() {
        for (part, expected) in [
            (
                json!({ "type": "input_audio", "input_audio": { "data": "x", "format": "wav" } }),
                "unsupported tool content part type \"input_audio\"",
            ),
            (
                json!({ "type": "file", "file": { "file_data": "data:video/mp4;base64,x" } }),
                "unsupported tool content part type \"file\"",
            ),
        ] {
            let err = decode_request(json!({
                "model": "m",
                "messages": [{ "role": "tool", "tool_call_id": "c1", "content": [
                    part
                ] }]
            }))
            .unwrap_err();
            assert_eq!(err.to_string(), expected);
        }
    }

    // ── assistant tool_calls (string args preserved) ─────────────────────────

    #[test]
    fn keeps_tool_call_arguments_as_raw_string() {
        let d = decode(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": "", "tool_calls": [
                { "id": "c1", "type": "function", "function": { "name": "get_weather", "arguments": "{\"city\":\"SF\"}" } }
            ] }]
        }));
        let Message::Assistant {
            tool_calls: Some(calls),
            ..
        } = &d.request.messages[0]
        else {
            panic!("expected assistant tool calls");
        };
        assert_eq!(calls[0].id, "c1");
        assert_eq!(calls[0].name, "get_weather");
        // STRING, not parsed (decode side keeps it lossless).
        assert_eq!(calls[0].arguments, json!("{\"city\":\"SF\"}"));
    }

    #[test]
    fn rejects_malformed_tool_calls() {
        assert!(decode_request(json!({ "model": "m", "messages": [{ "role": "assistant", "content": "", "tool_calls": {} }] }))
            .unwrap_err().to_string().contains("must be an array"));
        assert!(decode_request(json!({ "model": "m", "messages": [{ "role": "assistant", "content": "", "tool_calls": [{ "function": { "name": "f", "arguments": "{}" } }] }] }))
            .unwrap_err().to_string().contains("string \"id\""));
        assert!(decode_request(json!({ "model": "m", "messages": [{ "role": "assistant", "content": "", "tool_calls": [{ "id": "c1", "function": {} }] }] }))
            .unwrap_err().to_string().contains("string \"name\""));
    }

    // ── tools / tool_choice / response_format / stop ─────────────────────────

    // The TS policy pin (decode-request.ts: "never force strict mode on a
    // passthrough schema we didn't author"): an inbound wire `strict: true` on
    // a tool is deliberately IGNORED — strict_compatible is false
    // unconditionally. (The responseFormat lane's `strict` is preserved
    // separately and is unaffected.)
    #[test]
    fn inbound_tool_strict_true_does_not_set_strict_compatible() {
        let d = decode(json!({
            "model": "m", "messages": [user(json!("hi"))],
            "tools": [{ "type": "function", "function": {
                "name": "f", "description": "d", "strict": true,
                "parameters": { "type": "object", "properties": {}, "additionalProperties": false }
            } }]
        }));
        let t = &d.request.tools.unwrap()[0];
        assert!(
            t.strict_compatible == Some(false),
            "inbound wire strict:true must NOT be honored on a passthrough tool"
        );
    }

    #[test]
    fn maps_response_format_variants() {
        use tokedex_core::types::ResponseFormatMode;
        assert_eq!(
            decode(json!({ "model": "m", "messages": [user(json!("hi"))], "response_format": { "type": "text" } })).request.response_format,
            Some(ResponseFormat::Mode(ResponseFormatMode::Text))
        );
        assert_eq!(
            decode(json!({ "model": "m", "messages": [user(json!("hi"))], "response_format": { "type": "json_object" } })).request.response_format,
            Some(ResponseFormat::Mode(ResponseFormatMode::Json))
        );
        let rf = decode(json!({
            "model": "m", "messages": [user(json!("hi"))],
            "response_format": { "type": "json_schema", "json_schema": { "name": "p", "schema": { "type": "object" }, "strict": true } }
        })).request.response_format;
        assert_eq!(
            rf,
            Some(ResponseFormat::JsonSchema {
                json_schema: json!({ "type": "object" }),
                name: Some("p".into()),
                description: None,
                strict: tokedex_core::ir::Presence::Value(true),
            })
        );
        assert!(decode_request(json!({ "model": "m", "messages": [user(json!("hi"))], "response_format": { "type": "xml" } }))
            .unwrap_err().to_string().contains("unsupported response_format"));
    }

    // ── max-token spellings + provider_params collect-all ────────────────────

    // ── VECTOR-DRIVEN: the canonical `request` round-trips through decode ─────

    #[test]
    fn vector_requests_decode_to_canonical_ir() {
        // Re-encode each recorded request through the canonical provider codec,
        // then decode it back — the model + message count must
        // survive the wire round-trip (decode is the gateway-ingress inverse).
        for suite in ["base", "structured", "multiple-system", "reasoning"] {
            let raw = vectors::load_suite_raw("openai", suite);
            let canonical = raw.get("request").expect("request present");
            let req: ChatRequest = serde_json::from_value(canonical.clone()).unwrap();
            let canonical = crate::canonical::chat_request(&req).unwrap();
            let wire = crate::canonical::encode_request(
                &canonical,
                &crate::canonical::NativePolicy {
                    provider: "openai".into(),
                    dialect: "openai.chat-completions".into(),
                    model: req.model.clone(),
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
                },
            )
            .unwrap();
            let decoded = decode_request(wire).unwrap_or_else(|e| panic!("suite {suite}: {e}"));
            assert_eq!(decoded.request.model, req.model, "suite {suite}: model");
            assert_eq!(
                decoded.request.messages.len(),
                req.messages.len(),
                "suite {suite}: message count"
            );
        }
    }

    #[test]
    fn shared_content_part_conformance_vectors() {
        let vectors: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../conformance/vectors/openai-chat/content-parts.json"
        )))
        .expect("content-parts vector JSON");

        for case in vectors["successCases"].as_array().expect("successCases") {
            let name = case["name"].as_str().expect("case name");
            let decoded = decode_request(json!({
                "model": "m",
                "messages": [{ "role": "user", "content": [case["wirePart"].clone()] }]
            }))
            .unwrap_or_else(|error| panic!("{name}: {error}"));
            let Message::User {
                content: MessageContent::Parts(parts),
            } = &decoded.request.messages[0]
            else {
                panic!("{name}: expected user parts");
            };
            assert_eq!(
                serde_json::to_value(&parts[0]).expect("serialize canonical part"),
                case["canonicalPart"],
                "{name}"
            );
        }

        for case in vectors["errorCases"].as_array().expect("errorCases") {
            let name = case["name"].as_str().expect("case name");
            let role = case.get("role").and_then(Value::as_str).unwrap_or("user");
            let message = if role == "tool" {
                json!({
                    "role": "tool", "tool_call_id": "call_1",
                    "content": [case["wirePart"].clone()]
                })
            } else {
                json!({ "role": "user", "content": [case["wirePart"].clone()] })
            };
            let error =
                decode_request(json!({ "model": "m", "messages": [message] })).expect_err(name);
            assert_eq!(error.to_string(), case["error"].as_str().unwrap(), "{name}");
        }
    }
}
