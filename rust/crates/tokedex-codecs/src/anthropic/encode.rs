//! Server-direction (4): canonical IR → Anthropic Messages wire output.
//!
//! Port of `codecs/src/anthropic/encode.ts` (moved from the gateway's
//! `egress/anthropic.ts`). [`encode_response`] builds the non-streaming
//! `message` body; [`encode_stream`] synthesizes the Anthropic typed-event SSE
//! lifecycle from the engine's flat [`ChatDelta`] stream (`message_start` →
//! per-block `content_block_start`/`_delta`/`_stop` → `message_delta` →
//! `message_stop`).
//!
//! This is the BASE (route-blind) transformation: it emits the canonical mapping
//! (`stop_sequence: null`, `stop_reason` via the egress reason map) and reads
//! NOTHING under a `providerMetadata` namespace. The outbound metadata-lane
//! overlay (surfacing the real `stop_sequence` + raw `stop_reason`) is layered
//! GATEWAY-SIDE, keeping the codec provider-blind. Anthropic SSE uses `event:`
//! framing and CUMULATIVE usage (unlike the OpenAI dialects).

use std::collections::BTreeMap;

use futures::StreamExt;
use serde::Serialize;
use serde_json::{Value, json};
use tokedex_core::codec::{DeltaStream, EncodeMeta, WireStream};
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::types::{ChatDelta, ChatResponse, ToolCall, Usage};

use crate::shared::tool_call_signature::non_empty_signature;

// Wire shapes (Anthropic Messages egress)

/// A response content block on the wire.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicContentBlockWire {
    /// Visible text.
    Text { text: String },
    /// A tool call.
    ToolUse {
        /// Tool-call id.
        id: String,
        /// Tool name.
        name: String,
        /// Structured tool input.
        input: Value,
        /// This dialect's home for the provider-neutral `ToolCall.signature`
        /// (a signing provider — Google today — requires it back on replay).
        /// It reuses the dialect's own `thinking.signature` precedent rather
        /// than the OpenAI dialects' `extra_content` spelling; see
        /// [`crate::shared::tool_call_signature`] for the cross-dialect note +
        /// tripwire. Distinct from the `Thinking` block's `signature`, which is
        /// the message-level reasoning signature.
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    /// An Extended-Thinking block.
    Thinking {
        /// The thinking text.
        thinking: String,
        /// The opaque signature.
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
}

/// Wire usage accounting.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AnthropicUsageWire {
    /// Prompt tokens.
    pub input_tokens: u64,
    /// Completion tokens.
    pub output_tokens: u64,
    /// Cache-read tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<u64>,
    /// Cache-creation tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
}

/// The full non-streaming Anthropic `message` wire body.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AnthropicMessageWire {
    /// The gateway-minted `msg_…` id.
    pub id: String,
    /// Always `"message"`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// Always `"assistant"`.
    pub role: &'static str,
    pub model: String,
    /// The content blocks (thinking → text → tool_use order).
    pub content: Vec<AnthropicContentBlockWire>,
    /// The mapped stop reason (`null` for the engine `error` reason).
    pub stop_reason: Option<String>,
    /// Always `null` on this base egress (the gateway overlay refines it).
    pub stop_sequence: Option<String>,
    /// Token usage.
    pub usage: AnthropicUsageWire,
}

const ZERO_USAGE: Usage = Usage {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    reasoning_output_tokens: None,
    cached_input_tokens: None,
    cache_creation_input_tokens: None,
    image_input_tokens: None,
    audio_input_tokens: None,
};

/// engine [`FinishReason`] → Anthropic `stop_reason`. `error` has no clean
/// Anthropic equivalent, so it surfaces as `null` (a valid Anthropic value).
fn map_stop_reason(reason: FinishReason) -> Option<String> {
    match reason {
        FinishReason::Stop => Some("end_turn".to_owned()),
        FinishReason::Length => Some("max_tokens".to_owned()),
        FinishReason::ToolCalls => Some("tool_use".to_owned()),
        FinishReason::ContentFilter => Some("refusal".to_owned()),
        FinishReason::Error => None,
    }
}

fn safe_parse_json(s: &str) -> Value {
    if s.is_empty() {
        return Value::Object(serde_json::Map::new());
    }
    serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.to_owned()))
}

fn tool_use_block(call: &ToolCall) -> AnthropicContentBlockWire {
    // Anthropic `tool_use.input` is a structured object; the engine may carry
    // arguments as a JSON string (proxy passthrough) — parse back to an object.
    let input = match &call.arguments {
        Value::String(s) => safe_parse_json(s),
        other => other.clone(),
    };
    AnthropicContentBlockWire::ToolUse {
        id: call.id.clone(),
        name: call.name.clone(),
        input,
        signature: non_empty_signature(call.signature.as_deref()),
    }
}

fn serialize_usage(usage: &Usage) -> AnthropicUsageWire {
    AnthropicUsageWire {
        input_tokens: usage
            .input_tokens
            .saturating_sub(usage.cached_input_tokens.unwrap_or(0))
            .saturating_sub(usage.cache_creation_input_tokens.unwrap_or(0)),
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cached_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
    }
}

/// Block order mirrors a real Anthropic assistant turn: thinking → text → tool_use.
fn build_content(response: &ChatResponse) -> Vec<AnthropicContentBlockWire> {
    let mut blocks = Vec::new();
    if let Some(reasoning) = response.reasoning.as_ref().filter(|r| !r.is_empty()) {
        blocks.push(AnthropicContentBlockWire::Thinking {
            thinking: reasoning.clone(),
            signature: response.reasoning_signature.clone(),
        });
    }
    if !response.text.is_empty() {
        blocks.push(AnthropicContentBlockWire::Text {
            text: response.text.clone(),
        });
    }
    for call in &response.tool_calls {
        blocks.push(tool_use_block(call));
    }
    blocks
}

/// Encode a canonical [`ChatResponse`] into the non-streaming `message` body.
///
/// `meta.id` is the gateway-minted `msg_…` id; `meta.model` is the public alias;
/// `meta.created` is ignored (the Anthropic wire has no `created` field). The
/// base always emits `stop_sequence: null` + the canonical `stop_reason`.
#[must_use]
pub fn encode_response(response: &ChatResponse, meta: &EncodeMeta) -> AnthropicMessageWire {
    AnthropicMessageWire {
        id: meta.id.clone(),
        kind: "message",
        role: "assistant",
        model: meta.model.clone(),
        content: build_content(response),
        stop_reason: map_stop_reason(response.finish_reason),
        stop_sequence: None,
        usage: serialize_usage(&response.usage),
    }
}

/// Build one `event: {type}\ndata: {json}\n\n` record. `fields` must be a JSON
/// object; `type` is injected into the data payload.
fn frame(event_type: &str, fields: Value) -> String {
    let mut map = match fields {
        Value::Object(m) => m,
        _ => serde_json::Map::new(),
    };
    map.insert("type".to_owned(), Value::String(event_type.to_owned()));
    format!("event: {event_type}\ndata: {}\n\n", Value::Object(map))
}

/// The leading `message_start` frame (cumulative usage lands on `message_delta`).
fn message_start_frame(meta: &EncodeMeta) -> String {
    frame(
        "message_start",
        json!({
            "message": {
                "id": meta.id,
                "type": "message",
                "role": "assistant",
                "model": meta.model,
                "content": [],
                "stop_reason": null,
                "stop_sequence": null,
                "usage": { "input_tokens": 0, "output_tokens": 0 },
            }
        }),
    )
}

/// The lazy-open block lifecycle state machine. Blocks open in thinking → text →
/// tool_use order and close (in that order) before the terminal `message_delta`.
struct StreamState {
    next_index: u32,
    thinking_index: u32,
    thinking_open: bool,
    thinking_closed: bool,
    text_index: u32,
    text_open: bool,
    /// tool-call delta `index` → assigned content-block index.
    tool_states: BTreeMap<u32, u32>,
    finish_reason: FinishReason,
    /// Natural completion flag: terminal block-closes + `message_delta` +
    /// `message_stop` emit only when set; incomplete streams leave the gateway's
    /// in-band `error` event as the sole terminal.
    saw_finish: bool,
    usage: Option<Usage>,
}

impl Default for StreamState {
    fn default() -> Self {
        Self {
            next_index: 0,
            thinking_index: 0,
            thinking_open: false,
            thinking_closed: false,
            text_index: 0,
            text_open: false,
            tool_states: BTreeMap::new(),
            // Matches the TS default (`finishReason = 'stop'`).
            finish_reason: FinishReason::Stop,
            saw_finish: false,
            usage: None,
        }
    }
}

impl StreamState {
    fn close_thinking(&mut self) -> Vec<String> {
        if !self.thinking_open {
            return vec![];
        }
        self.thinking_open = false;
        self.thinking_closed = true;
        vec![frame(
            "content_block_stop",
            json!({ "index": self.thinking_index }),
        )]
    }

    fn close_text(&mut self) -> Vec<String> {
        if !self.text_open {
            return vec![];
        }
        self.text_open = false;
        vec![frame(
            "content_block_stop",
            json!({ "index": self.text_index }),
        )]
    }

    fn close_tools(&mut self) -> Vec<String> {
        let frames = self
            .tool_states
            .values()
            .map(|block_index| frame("content_block_stop", json!({ "index": block_index })))
            .collect();
        self.tool_states.clear();
        frames
    }

    fn process_delta(&mut self, delta: &ChatDelta) -> Vec<String> {
        let mut out = Vec::new();

        if let Some(reasoning) = &delta.reasoning
            && !self.thinking_closed
        {
            if !self.thinking_open {
                self.thinking_index = self.next_index;
                self.next_index += 1;
                self.thinking_open = true;
                out.push(frame(
                    "content_block_start",
                    json!({
                        "index": self.thinking_index,
                        "content_block": { "type": "thinking", "thinking": "", "signature": "" }
                    }),
                ));
            }
            out.push(frame(
                "content_block_delta",
                json!({
                    "index": self.thinking_index,
                    "delta": { "type": "thinking_delta", "thinking": reasoning }
                }),
            ));
        }
        if let Some(sig) = &delta.reasoning_signature
            && self.thinking_open
        {
            out.push(frame(
                "content_block_delta",
                json!({
                    "index": self.thinking_index,
                    "delta": { "type": "signature_delta", "signature": sig }
                }),
            ));
        }

        if let Some(text) = &delta.text {
            out.extend(self.close_thinking());
            if !self.text_open {
                self.text_index = self.next_index;
                self.next_index += 1;
                self.text_open = true;
                out.push(frame(
                    "content_block_start",
                    json!({ "index": self.text_index, "content_block": { "type": "text", "text": "" } }),
                ));
            }
            out.push(frame(
                "content_block_delta",
                json!({ "index": self.text_index, "delta": { "type": "text_delta", "text": text } }),
            ));
        }

        if let Some(tcd) = &delta.tool_call_delta {
            out.extend(self.close_thinking());
            out.extend(self.close_text());
            let block_index = match self.tool_states.get(&tcd.index) {
                Some(bi) => *bi,
                None => {
                    let bi = self.next_index;
                    self.next_index += 1;
                    self.tool_states.insert(tcd.index, bi);
                    // `tool_use.signature` is only representable on this
                    // opening frame; Anthropic defines no tool-signature delta.
                    // The IR streaming contract therefore requires a signature
                    // on the opening identity delta. A later signature is
                    // deliberately ignored so ordinary arguments stay
                    // incremental instead of buffering every tool call.
                    let mut content_block = json!({
                        "type": "tool_use",
                        "id": tcd.id.clone().unwrap_or_default(),
                        "name": tcd.name.clone().unwrap_or_default(),
                        "input": {}
                    });
                    if let Some(sig) = non_empty_signature(tcd.signature.as_deref()) {
                        content_block["signature"] = Value::String(sig);
                    }
                    out.push(frame(
                        "content_block_start",
                        json!({ "index": bi, "content_block": content_block }),
                    ));
                    bi
                }
            };
            if let Some(args) = &tcd.arguments_chunk {
                out.push(frame(
                    "content_block_delta",
                    json!({
                        "index": block_index,
                        "delta": { "type": "input_json_delta", "partial_json": args }
                    }),
                ));
            }
        }

        if let Some(fr) = delta.finish_reason {
            self.finish_reason = fr;
            self.saw_finish = true;
        }
        if let Some(u) = delta.usage {
            self.usage = Some(u);
        }
        out
    }

    /// Close any open blocks, then emit `message_delta` + `message_stop`.
    fn finish(&mut self) -> Vec<String> {
        // No finish_reason → no success terminal (gateway frames error).
        if !self.saw_finish {
            return Vec::new();
        }
        let mut out = Vec::new();
        out.extend(self.close_thinking());
        out.extend(self.close_text());
        out.extend(self.close_tools());
        out.push(frame(
            "message_delta",
            json!({
                "delta": { "stop_reason": map_stop_reason(self.finish_reason), "stop_sequence": null },
                "usage": serialize_usage(&self.usage.unwrap_or(ZERO_USAGE))
            }),
        ));
        out.push(frame("message_stop", json!({})));
        out
    }
}

/// Encode a canonical delta stream into the Anthropic typed-event SSE frames.
pub fn encode_stream(deltas: DeltaStream, meta: EncodeMeta) -> WireStream {
    Box::pin(async_stream::stream! {
        let mut st = StreamState::default();
        yield message_start_frame(&meta);
        let mut deltas = deltas;
        while let Some(delta) = deltas.next().await {
            for f in st.process_delta(&delta) {
                yield f;
            }
        }
        for f in st.finish() {
            yield f;
        }
    })
}

/// Synchronous frame sequence for a delta iterator — the testable core of the
/// streaming lifecycle (the async [`encode_stream`] drives the same machine).
#[cfg(test)]
fn encode_stream_frames<I>(deltas: I, meta: &EncodeMeta) -> Vec<String>
where
    I: IntoIterator<Item = ChatDelta>,
{
    let mut st = StreamState::default();
    let mut frames = vec![message_start_frame(meta)];
    for delta in deltas {
        frames.extend(st.process_delta(&delta));
    }
    frames.extend(st.finish());
    frames
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::types::{ToolCallDelta, Usage};

    fn meta() -> EncodeMeta {
        EncodeMeta {
            id: "msg_1".into(),
            model: "claude-sonnet-4-5".into(),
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
            ..ZERO_USAGE
        }
    }

    fn response() -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "msg_1".into(),
            provider: "anthropic".into(),
            model: "claude-sonnet-4-5-20250101".into(),
            text: "Hello!".into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: usage(8, 3, 11),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }

    // ── non-stream egress ────────────────────────────────────────────────────

    // ── streaming egress ─────────────────────────────────────────────────────

    fn delta_text(text: &str) -> ChatDelta {
        ChatDelta {
            text: Some(text.into()),
            ..Default::default()
        }
    }

    fn event_types(frames: &[String]) -> Vec<String> {
        frames
            .iter()
            .filter_map(|f| f.lines().next())
            .filter_map(|l| l.strip_prefix("event: "))
            .map(str::to_owned)
            .collect()
    }

    fn data_payloads(frames: &[String]) -> Vec<Value> {
        frames
            .iter()
            .flat_map(|frame| frame.lines())
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str(data).expect("a JSON data payload"))
            .collect()
    }

    #[test]
    fn stream_emits_thinking_then_text_then_tool_use_blocks() {
        let deltas = vec![
            ChatDelta {
                reasoning: Some("think".into()),
                ..Default::default()
            },
            ChatDelta {
                reasoning_signature: Some("sig".into()),
                ..Default::default()
            },
            delta_text("answer"),
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("toolu_1".into()),
                    name: Some("get_weather".into()),
                    arguments_chunk: None,
                    signature: None,
                }),
                ..Default::default()
            },
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: Some("{\"city\":\"SF\"}".into()),
                    signature: None,
                }),
                finish_reason: Some(FinishReason::ToolCalls),
                ..Default::default()
            },
        ];
        let frames = encode_stream_frames(deltas, &meta());
        let joined: String = frames.join("");
        assert!(joined.contains("\"type\":\"thinking_delta\""));
        assert!(joined.contains("\"type\":\"signature_delta\""));
        assert!(joined.contains("\"type\":\"text_delta\""));
        assert!(joined.contains("\"type\":\"input_json_delta\""));
        assert!(joined.contains("\"partial_json\":\"{\\\"city\\\":\\\"SF\\\"}\""));
        assert!(joined.contains("\"stop_reason\":\"tool_use\""));
        // The thinking block is bracketed before text opens, and the tool block
        // opens after text closes — 3 distinct content blocks total.
        let starts = event_types(&frames)
            .iter()
            .filter(|e| *e == "content_block_start")
            .count();
        assert_eq!(starts, 3);
        assert_eq!(event_types(&frames).last().unwrap(), "message_stop");
    }

    // ── tool-call signature egress ───────────────────────────────────────────
    // The opaque `ToolCall.signature` rides the tool_use block as `signature` —
    // this dialect's own `thinking.signature` precedent, NOT the OpenAI
    // dialects' `extra_content` spelling — so clients that echo content blocks
    // verbatim round-trip it back. See `crate::shared::tool_call_signature`.

    fn signed_tool_response(signature: Option<&str>) -> ChatResponse {
        ChatResponse {
            fidelity: None,
            text: String::new(),
            tool_calls: vec![ToolCall {
                id: "toolu_0".into(),
                name: "record_result".into(),
                arguments: json!({ "v": 1 }),
                signature: signature.map(str::to_owned),
            }],
            finish_reason: FinishReason::ToolCalls,
            ..response()
        }
    }

    #[test]
    fn emits_signature_on_a_signed_tool_use_block() {
        let v = serde_json::to_value(encode_response(
            &signed_tool_response(Some("SIG==")),
            &meta(),
        ))
        .unwrap();
        assert_eq!(v["content"][0]["type"], json!("tool_use"));
        assert_eq!(v["content"][0]["signature"], json!("SIG=="));
    }

    #[test]
    fn omits_signature_for_an_unsigned_tool_use_block() {
        let v =
            serde_json::to_value(encode_response(&signed_tool_response(None), &meta())).unwrap();
        assert_eq!(v["content"][0]["type"], json!("tool_use"));
        assert!(
            v["content"][0].get("signature").is_none(),
            "unsigned tool_use omits the signature key entirely"
        );
    }

    #[test]
    fn empty_signature_omits_the_key_on_egress() {
        let v = serde_json::to_value(encode_response(&signed_tool_response(Some("")), &meta()))
            .unwrap();
        assert!(
            v["content"][0].get("signature").is_none(),
            "an empty signature counts as absent"
        );
    }

    #[test]
    fn stream_opening_tool_use_content_block_start_carries_the_signature() {
        let deltas = vec![
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("toolu_0".into()),
                    name: Some("record_result".into()),
                    arguments_chunk: None,
                    signature: Some("SIG==".into()),
                }),
                ..Default::default()
            },
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: Some("{\"v\":1}".into()),
                    signature: None,
                }),
                finish_reason: Some(FinishReason::ToolCalls),
                ..Default::default()
            },
        ];
        let start = encode_stream_frames(deltas, &meta())
            .iter()
            .flat_map(|f| f.lines().map(str::to_owned).collect::<Vec<_>>())
            .filter_map(|l| l.strip_prefix("data: ").map(str::to_owned))
            .map(|d| serde_json::from_str::<Value>(&d).expect("a JSON data payload"))
            .find(|p| {
                p["type"] == json!("content_block_start")
                    && p["content_block"]["type"] == json!("tool_use")
            })
            .expect("a tool_use content_block_start");
        assert_eq!(start["content_block"]["signature"], json!("SIG=="));
    }

    #[test]
    fn stream_deliberately_ignores_a_signature_after_the_opening_delta() {
        let deltas = vec![
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("toolu_0".into()),
                    name: Some("record_result".into()),
                    arguments_chunk: None,
                    signature: None,
                }),
                ..Default::default()
            },
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: Some("{\"v\":".into()),
                    signature: None,
                }),
                ..Default::default()
            },
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: None,
                    signature: Some("LATE==".into()),
                }),
                ..Default::default()
            },
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: None,
                    name: None,
                    arguments_chunk: Some("1}".into()),
                    signature: None,
                }),
                finish_reason: Some(FinishReason::ToolCalls),
                ..Default::default()
            },
        ];
        let payloads = data_payloads(&encode_stream_frames(deltas, &meta()));
        let start = payloads
            .iter()
            .find(|payload| {
                payload["type"] == json!("content_block_start")
                    && payload["content_block"]["type"] == json!("tool_use")
            })
            .expect("a tool_use content_block_start");
        assert!(
            start["content_block"].get("signature").is_none(),
            "a later signature cannot be represented after content_block_start"
        );
        let argument_chunks: Vec<_> = payloads
            .iter()
            .filter(|payload| payload["type"] == json!("content_block_delta"))
            .map(|payload| payload["delta"]["partial_json"].clone())
            .collect();
        assert_eq!(argument_chunks, vec![json!("{\"v\":"), json!("1}")]);
    }

    #[test]
    fn stream_treats_an_empty_opening_signature_exactly_like_absent() {
        fn deltas(signature: Option<&str>) -> Vec<ChatDelta> {
            vec![
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: Some("toolu_0".into()),
                        name: Some("record_result".into()),
                        arguments_chunk: None,
                        signature: signature.map(str::to_owned),
                    }),
                    ..Default::default()
                },
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: None,
                        name: None,
                        arguments_chunk: Some("{\"v\":1}".into()),
                        signature: None,
                    }),
                    ..Default::default()
                },
                ChatDelta {
                    finish_reason: Some(FinishReason::ToolCalls),
                    ..Default::default()
                },
            ]
        }

        let absent = encode_stream_frames(deltas(None), &meta());
        let empty = encode_stream_frames(deltas(Some("")), &meta());
        assert_eq!(empty, absent);
    }

    #[test]
    fn round_trip_egress_signature_through_client_echo_to_ingress() {
        // A verbatim-echoing client replays the assistant content blocks as-is.
        let v = serde_json::to_value(encode_response(
            &signed_tool_response(Some("ROUNDTRIP==")),
            &meta(),
        ))
        .unwrap();
        let decoded = crate::anthropic::decode_request::decode_request(json!({
            "model": "m",
            "messages": [{ "role": "assistant", "content": v["content"] }],
        }))
        .expect("decodes");
        let tokedex_core::types::Message::Assistant {
            tool_calls: Some(calls),
            ..
        } = &decoded.request.messages[0]
        else {
            panic!("expected an assistant message");
        };
        assert_eq!(calls[0].signature.as_deref(), Some("ROUNDTRIP=="));
    }
}
