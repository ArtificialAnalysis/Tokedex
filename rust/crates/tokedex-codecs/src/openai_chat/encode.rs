//! Server-direction (4): canonical IR → OpenAI Chat Completions wire output.
//!
//! Port of `codecs/src/openai-chat/encode.ts` (moved from the gateway's
//! `egress/chat-completions.ts`). [`encode_response`] builds the non-streaming
//! `chat.completion` body; [`encode_stream_frames`] builds the
//! `chat.completion.chunk` SSE frame sequence (leading role chunk → per-delta
//! content/tool-call chunks → finish chunk → optional trailing usage chunk →
//! `[DONE]`).
//!
//! This is the BASE (plain OpenAI) transformation. The Chat metadata
//! overlay (`provider` / per-choice `native_finish_reason` / usage
//! `cost`/`cost_details`/`is_byok`) is a route concept layered atop this
//! route-blind codec gateway-side.

use serde::Serialize;
use serde_json::{Value, json};
use tokedex_core::codec::EncodeMeta;
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::types::{ChatDelta, ChatResponse, ToolCall, Usage};

use crate::shared::sse::{DONE_FRAME, frame_value};
use crate::shared::tool_call_signature::{ToolCallSignatureExtra, tool_call_signature_extra_value};

// Wire shapes (OpenAI Chat Completions egress)

/// A wire tool call.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WireToolCall {
    pub id: String,
    /// Always `"function"`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub function: WireFunction,
    /// Wire home of the provider-neutral `ToolCall.signature` — spelling, shape
    /// rationale, and the generalization tripwire live in
    /// [`crate::shared::tool_call_signature`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_content: Option<ToolCallSignatureExtra>,
}

/// The `function` payload of a wire tool call.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WireFunction {
    pub name: String,
    /// String-encoded arguments.
    pub arguments: String,
}

/// The assistant message in a non-streaming wire response.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WireMessage {
    /// Always `"assistant"`.
    pub role: &'static str,
    /// Text content, or `null` for a pure tool-call turn.
    pub content: Option<String>,
    /// Reasoning text, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
    /// Tool calls, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<WireToolCall>>,
}

/// Wire usage accounting.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WireUsage {
    /// Prompt tokens.
    pub prompt_tokens: u64,
    /// Completion tokens.
    pub completion_tokens: u64,
    /// Total tokens.
    pub total_tokens: u64,
    /// Cached-prompt detail.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_tokens_details: Option<CachedTokens>,
    /// Reasoning-token detail.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_tokens_details: Option<ReasoningTokens>,
}

/// Cached-prompt-token detail.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CachedTokens {
    /// Tokens served from cache.
    pub cached_tokens: u64,
}

/// Reasoning-token detail.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReasoningTokens {
    /// Reasoning tokens.
    pub reasoning_tokens: u64,
}

/// A wire choice in a non-streaming response.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WireChoice {
    pub index: u32,
    pub message: WireMessage,
    /// Why generation stopped.
    pub finish_reason: String,
    /// Verbatim passthrough of the upstream per-choice logprobs, or `null` (the
    /// OpenAI wire default) when the IR carries none. The key stays ALWAYS
    /// present on every choice — no `skip_serializing_if` — preserving the prior
    /// always-`null` hardcode byte-for-byte when absent.
    pub logprobs: Option<Value>,
}

/// The full non-streaming `chat.completion` wire body.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ChatCompletionWire {
    /// Response id (passes through the upstream id).
    pub id: String,
    /// Always `"chat.completion"`.
    pub object: &'static str,
    /// Unix-seconds creation timestamp.
    pub created: i64,
    pub model: String,
    pub choices: Vec<WireChoice>,
    /// Token usage.
    pub usage: WireUsage,
}

/// The engine's `error` finish reason has no OpenAI equivalent; map it to `stop`
/// defensively so the wire field is always a valid OpenAI value.
fn map_finish_reason(reason: FinishReason) -> String {
    match reason {
        FinishReason::Error => "stop".to_owned(),
        other => other.as_str().to_owned(),
    }
}

fn serialize_tool_calls(tool_calls: &[ToolCall]) -> Vec<WireToolCall> {
    tool_calls
        .iter()
        .map(|tc| WireToolCall {
            id: tc.id.clone(),
            kind: "function",
            function: WireFunction {
                name: tc.name.clone(),
                arguments: match &tc.arguments {
                    Value::String(s) => s.clone(),
                    other => serde_json::to_string(other).unwrap_or_else(|_| "{}".into()),
                },
            },
            extra_content: ToolCallSignatureExtra::from_signature(tc.signature.as_deref()),
        })
        .collect()
}

fn serialize_usage(usage: &Usage) -> WireUsage {
    WireUsage {
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        prompt_tokens_details: usage
            .cached_input_tokens
            .map(|cached_tokens| CachedTokens { cached_tokens }),
        completion_tokens_details: usage
            .reasoning_output_tokens
            .map(|reasoning_tokens| ReasoningTokens { reasoning_tokens }),
    }
}

/// Encode a canonical [`ChatResponse`] into the non-streaming wire body.
///
/// `meta.model` is the public alias (gateway aliasing stays invisible);
/// `meta.created` is the unix-seconds timestamp; the wire `id` passes through
/// the response id.
#[must_use]
pub fn encode_response(response: &ChatResponse, meta: &EncodeMeta) -> ChatCompletionWire {
    let has_tool_calls = !response.tool_calls.is_empty();
    let message = WireMessage {
        role: "assistant",
        // OpenAI sends `content: null` (not "") when the turn is purely tool calls.
        content: if response.text.is_empty() && has_tool_calls {
            None
        } else {
            Some(response.text.clone())
        },
        reasoning_content: response.reasoning.clone(),
        tool_calls: if has_tool_calls {
            Some(serialize_tool_calls(&response.tool_calls))
        } else {
            None
        },
    };
    ChatCompletionWire {
        id: response.id.clone(),
        object: "chat.completion",
        created: meta.created,
        model: meta.model.clone(),
        choices: vec![WireChoice {
            index: 0,
            message,
            finish_reason: map_finish_reason(response.finish_reason),
            // Emit the carried logprobs verbatim; fall back to the wire's `null`
            // default when the IR has none (absent-stays-null).
            logprobs: response.logprobs.clone(),
        }],
        usage: serialize_usage(&response.usage),
    }
}

/// Build the streaming `delta` object for one [`ChatDelta`], or `None` when the
/// delta carries no content/reasoning/tool-call increment (e.g. a finish-only or
/// usage-only delta).
fn content_delta(delta: &ChatDelta) -> Option<Value> {
    let mut out = serde_json::Map::new();
    if let Some(text) = &delta.text {
        out.insert("content".into(), Value::String(text.clone()));
    }
    if let Some(reasoning) = &delta.reasoning {
        out.insert("reasoning_content".into(), Value::String(reasoning.clone()));
    }
    if let Some(tcd) = &delta.tool_call_delta {
        let mut function = serde_json::Map::new();
        if let Some(name) = &tcd.name {
            function.insert("name".into(), Value::String(name.clone()));
        }
        if let Some(args) = &tcd.arguments_chunk {
            function.insert("arguments".into(), Value::String(args.clone()));
        }
        let mut call = serde_json::Map::new();
        call.insert("index".into(), json!(tcd.index));
        if let Some(id) = &tcd.id {
            call.insert("id".into(), Value::String(id.clone()));
            call.insert("type".into(), Value::String("function".into()));
        }
        call.insert("function".into(), Value::Object(function));
        // Tool-call signature passback on the streaming identity frame — same
        // `extra_content` wire home as the non-stream tool call.
        if let Some(extra) = tool_call_signature_extra_value(tcd.signature.as_deref()) {
            call.insert("extra_content".into(), extra);
        }
        out.insert("tool_calls".into(), Value::Array(vec![Value::Object(call)]));
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

fn chunk(meta: &EncodeMeta, delta: Value, finish_reason: Option<String>) -> Value {
    json!({
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [{ "index": 0, "delta": delta, "finish_reason": finish_reason }],
    })
}

// ── Streaming building blocks (one chunk-building source, reused by the sync
//    `encode_stream_frames` and the async `Codec::encode_stream` impl). ──

/// The leading `delta: { role: "assistant" }` frame.
#[must_use]
pub fn stream_role_frame(meta: &EncodeMeta) -> String {
    frame_value(&chunk(meta, json!({ "role": "assistant" }), None))
}

/// The content/reasoning/tool-call frame for a delta, or `None` if it carries no
/// such increment.
#[must_use]
pub fn stream_content_frame(delta: &ChatDelta, meta: &EncodeMeta) -> Option<String> {
    content_delta(delta).map(|content| frame_value(&chunk(meta, content, None)))
}

/// The finish frame carrying `finish_reason` (and an empty `delta`).
#[must_use]
pub fn stream_finish_frame(reason: FinishReason, meta: &EncodeMeta) -> String {
    frame_value(&chunk(meta, json!({}), Some(map_finish_reason(reason))))
}

/// The per-chunk logprobs frame: the logprobs fragment rides at the CHOICE level
/// (a sibling of `delta`, NOT inside it) with an empty `delta`, passed through
/// verbatim. Its own dedicated chunk — other chunks omit the `logprobs` key
/// entirely (they never carried it before this change).
#[must_use]
pub fn stream_logprobs_frame(logprobs: &Value, meta: &EncodeMeta) -> String {
    frame_value(&json!({
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [{ "index": 0, "delta": {}, "logprobs": logprobs, "finish_reason": null }],
    }))
}

/// The trailing usage frame (empty `choices`, populated `usage`).
#[must_use]
pub fn stream_usage_frame(usage: &Usage, meta: &EncodeMeta) -> String {
    frame_value(&json!({
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [],
        "usage": serialize_usage(usage),
    }))
}

/// Build the full SSE frame sequence for a delta stream. The synchronous core of
/// the trait's streaming encode (the gateway wraps these frames in a `Stream`).
///
/// Emits: a leading role chunk, per-delta content/tool-call chunks, a finish
/// chunk carrying `finish_reason`, an optional trailing usage chunk (empty
/// `choices`), and the `[DONE]` terminator.
pub fn encode_stream_frames<I>(deltas: I, meta: &EncodeMeta) -> Vec<String>
where
    I: IntoIterator<Item = ChatDelta>,
{
    let mut frames = vec![stream_role_frame(meta)];
    let mut final_usage: Option<Usage> = None;
    let mut saw_finish = false;
    for delta in deltas {
        if let Some(content) = stream_content_frame(&delta, meta) {
            frames.push(content);
        }
        // Per-chunk logprobs fragment: its own chunk, logprobs at the choice
        // level (empty delta), passed through verbatim.
        if let Some(logprobs) = &delta.logprobs {
            frames.push(stream_logprobs_frame(logprobs, meta));
        }
        if let Some(finish) = delta.finish_reason {
            frames.push(stream_finish_frame(finish, meta));
            saw_finish = true;
        }
        if let Some(usage) = delta.usage {
            final_usage = Some(usage);
        }
    }
    if let Some(usage) = final_usage {
        frames.push(stream_usage_frame(&usage, meta));
    }
    // `[DONE]` only when finish_reason was seen; incomplete streams omit it.
    if saw_finish {
        frames.push(DONE_FRAME.to_owned());
    }
    frames
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::types::{ToolCallDelta, Usage};

    fn meta() -> EncodeMeta {
        EncodeMeta {
            id: "chatcmpl-1".into(),
            model: "gpt-4o-mini".into(),
            created: 1_700_000_000,
            include_reasoning_signature: None,
            include_reasoning_summary: None,
        }
    }

    fn usage(input: u64, output: u64, total: u64) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            total_tokens: total,
            reasoning_output_tokens: None,
            cached_input_tokens: None,
            cache_creation_input_tokens: None,
            image_input_tokens: None,
            audio_input_tokens: None,
        }
    }

    fn text_response() -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "chatcmpl-1".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini-2024-07-18".into(),
            text: "Hello!".into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: usage(4, 1, 5),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }

    #[test]
    fn pure_tool_call_turn_has_null_content() {
        let mut resp = text_response();
        resp.text = String::new();
        resp.finish_reason = FinishReason::ToolCalls;
        resp.tool_calls = vec![ToolCall {
            id: "c1".into(),
            name: "get_weather".into(),
            arguments: json!({ "city": "SF" }),
            signature: None,
        }];
        let wire = encode_response(&resp, &meta());
        let v = serde_json::to_value(&wire).unwrap();
        assert_eq!(v["choices"][0]["message"]["content"], Value::Null);
        assert_eq!(
            v["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
            json!("get_weather")
        );
        assert_eq!(
            v["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"],
            json!("{\"city\":\"SF\"}")
        );
    }

    #[test]
    fn serializes_usage_detail_lanes() {
        let mut resp = text_response();
        resp.usage = Usage {
            cached_input_tokens: Some(2),
            reasoning_output_tokens: Some(7),
            ..usage(4, 10, 14)
        };
        let v = serde_json::to_value(encode_response(&resp, &meta())).unwrap();
        assert_eq!(
            v["usage"]["prompt_tokens_details"]["cached_tokens"],
            json!(2)
        );
        assert_eq!(
            v["usage"]["completion_tokens_details"]["reasoning_tokens"],
            json!(7)
        );
    }

    fn sample_logprobs() -> Value {
        json!({
            "content": [{
                "token": "Hello", "logprob": -0.3172, "bytes": [72, 101, 108, 108, 111],
                "top_logprobs": [{ "token": "Hi", "logprob": -1.51, "bytes": [72, 105] }]
            }],
            "refusal": null
        })
    }

    #[test]
    fn absent_logprobs_stays_null_and_key_present() {
        // absent-stays-null: the key is ALWAYS present on the choice, null when
        // the IR carries none (byte-compatible with the prior hardcode).
        let wire = encode_response(&text_response(), &meta());
        assert_eq!(wire.choices[0].logprobs, None);
        let v = serde_json::to_value(&wire).unwrap();
        let choice = v["choices"][0].as_object().unwrap();
        assert!(
            choice.contains_key("logprobs"),
            "logprobs key stays present"
        );
        assert_eq!(v["choices"][0]["logprobs"], Value::Null);
    }

    // ── streaming ────────────────────────────────────────────────────────────

    fn delta_text(text: &str) -> ChatDelta {
        ChatDelta {
            refusal: None,
            fidelity: None,
            text: Some(text.into()),
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: None,
            usage: None,
            provider_metadata: None,
            logprobs: None,
            assistant: None,
        }
    }

    #[test]
    fn stream_frames_lead_with_role_and_end_with_done() {
        let deltas = vec![
            delta_text("Hello"),
            delta_text("!"),
            ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: None,
                finish_reason: Some(FinishReason::Stop),
                usage: Some(usage(4, 2, 6)),
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
        ];
        let frames = encode_stream_frames(deltas, &meta());

        // First frame is the role chunk.
        assert!(frames[0].starts_with("data: {"));
        let first: Value =
            serde_json::from_str(frames[0].trim_start_matches("data: ").trim_end()).unwrap();
        assert_eq!(first["choices"][0]["delta"], json!({ "role": "assistant" }));
        assert_eq!(first["object"], json!("chat.completion.chunk"));

        // Last frame is the terminator.
        assert_eq!(frames.last().unwrap(), "data: [DONE]\n\n");

        // The content frames carry the text increments.
        let joined: String = frames.join("");
        assert!(joined.contains("\"content\":\"Hello\""));
        assert!(joined.contains("\"content\":\"!\""));
        // A finish chunk and a trailing usage chunk are present.
        assert!(joined.contains("\"finish_reason\":\"stop\""));
        assert!(joined.contains("\"usage\":{"));
        assert!(joined.contains("\"total_tokens\":6"));
    }

    #[test]
    fn stream_frames_emit_tool_call_deltas() {
        let deltas = vec![
            ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("call_a1".into()),
                    name: Some("get_weather".into()),
                    arguments_chunk: None,
                    signature: None,
                }),
                finish_reason: None,
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
            ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: Some("{\"city\":\"Tokyo\"}".into()),
                    signature: None,
                }),
                finish_reason: Some(FinishReason::ToolCalls),
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
        ];
        let frames = encode_stream_frames(deltas, &meta());
        let joined: String = frames.join("");
        assert!(joined.contains("\"id\":\"call_a1\""));
        assert!(joined.contains("\"name\":\"get_weather\""));
        assert!(joined.contains("\"arguments\":\"{\\\"city\\\":\\\"Tokyo\\\"}\""));
        assert!(joined.contains("\"finish_reason\":\"tool_calls\""));
        assert_eq!(frames.last().unwrap(), "data: [DONE]\n\n");
    }

    #[test]
    fn incomplete_stream_without_finish_reason_omits_done() {
        let frames = encode_stream_frames(vec![delta_text("partial")], &meta());
        // role + content only — no [DONE].
        assert_eq!(frames.len(), 2);
        assert!(!frames.join("").contains("[DONE]"));
    }

    /// Parse the `data:` JSON payloads out of framed SSE chunks (drops `[DONE]`).
    fn parse_frames(frames: &[String]) -> Vec<Value> {
        frames
            .iter()
            .filter_map(|f| f.strip_prefix("data: "))
            .map(str::trim)
            .filter(|p| !p.is_empty() && *p != "[DONE]")
            .map(|p| serde_json::from_str(p).unwrap())
            .collect()
    }

    #[test]
    fn stream_re_emits_logprobs_at_choice_level_verbatim() {
        let deltas = vec![
            delta_text("Hello"),
            ChatDelta {
                logprobs: Some(sample_logprobs()),
                ..Default::default()
            },
            ChatDelta {
                finish_reason: Some(FinishReason::Stop),
                ..Default::default()
            },
        ];
        let payloads = parse_frames(&encode_stream_frames(deltas, &meta()));
        let lp_chunk = payloads
            .iter()
            .find(|p| p["choices"][0].get("logprobs").is_some())
            .expect("a chunk carries the logprobs fragment");
        let choice = &lp_chunk["choices"][0];
        // Passed through verbatim, at the choice level, riding an empty delta.
        assert_eq!(choice["logprobs"], sample_logprobs());
        assert_eq!(choice["delta"], json!({}));
    }

    #[test]
    fn stream_without_logprobs_emits_no_logprobs_key() {
        let deltas = vec![
            delta_text("Hello"),
            ChatDelta {
                finish_reason: Some(FinishReason::Stop),
                ..Default::default()
            },
        ];
        for p in parse_frames(&encode_stream_frames(deltas, &meta())) {
            if let Some(choice) = p["choices"].get(0).and_then(Value::as_object) {
                assert!(
                    !choice.contains_key("logprobs"),
                    "no chunk should carry a logprobs key: {choice:?}"
                );
            }
        }
    }

    // ── Google thought-signature interop through the OpenAI-Chat dialect ─────────
    // Egress puts the opaque `ToolCall.signature` on the wire at the SAME path
    // Gemini's own OpenAI-compat layer uses — `tool_call.extra_content.google
    // .thought_signature` — so clients that echo tool_calls verbatim round-trip it.

    fn tool_response(signature: Option<&str>) -> ChatResponse {
        ChatResponse {
            fidelity: None,
            tool_calls: vec![ToolCall {
                id: "call_0".into(),
                name: "record_result".into(),
                arguments: json!({ "v": 1 }),
                signature: signature.map(str::to_owned),
            }],
            finish_reason: FinishReason::ToolCalls,
            ..text_response()
        }
    }

    #[test]
    fn emits_extra_content_thought_signature_on_a_signed_tool_call() {
        let wire = encode_response(&tool_response(Some("SIG==")), &meta());
        let v = serde_json::to_value(&wire).unwrap();
        assert_eq!(
            v["choices"][0]["message"]["tool_calls"][0]["extra_content"],
            json!({ "google": { "thought_signature": "SIG==" } })
        );
    }

    #[test]
    fn empty_signature_omits_extra_content_on_egress() {
        let wire = encode_response(&tool_response(Some("")), &meta());
        let v = serde_json::to_value(&wire).unwrap();
        assert!(
            v["choices"][0]["message"]["tool_calls"][0]
                .get("extra_content")
                .is_none(),
            "an empty signature counts as absent"
        );
    }

    #[test]
    fn stream_identity_frame_carries_extra_content_thought_signature() {
        let delta = ChatDelta {
            tool_call_delta: Some(ToolCallDelta {
                index: 0,
                id: Some("call_0".into()),
                name: Some("record_result".into()),
                arguments_chunk: None,
                signature: Some("STREAM_SIG==".into()),
            }),
            ..Default::default()
        };
        let frame = stream_content_frame(&delta, &meta()).expect("a content frame");
        let parsed: Value =
            serde_json::from_str(frame.trim_start_matches("data: ").trim()).unwrap();
        assert_eq!(
            parsed["choices"][0]["delta"]["tool_calls"][0]["extra_content"],
            json!({ "google": { "thought_signature": "STREAM_SIG==" } })
        );
    }

    #[test]
    fn round_trip_egress_signature_through_client_echo_to_ingress() {
        // egress → a verbatim-echoing client replays the assistant message → ingress
        // reads the signature back off `extra_content`.
        let wire = encode_response(&tool_response(Some("ROUNDTRIP==")), &meta());
        let wire_json = serde_json::to_value(&wire).unwrap();
        let decoded = crate::openai_chat::decode_request::decode_request(json!({
            "model": "m",
            "messages": [{
                "role": "assistant",
                "content": null,
                "tool_calls": wire_json["choices"][0]["message"]["tool_calls"],
            }],
        }))
        .expect("decodes");
        let msg = &decoded.request.messages[0];
        let signature = match msg {
            tokedex_core::types::Message::Assistant { tool_calls, .. } => tool_calls
                .as_ref()
                .and_then(|c| c.first())
                .and_then(|c| c.signature.clone()),
            _ => None,
        };
        assert_eq!(signature.as_deref(), Some("ROUNDTRIP=="));
    }
}
