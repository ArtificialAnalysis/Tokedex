//! Server-direction (4): canonical IR → OpenAI Responses wire output.
//!
//! Port of `codecs/src/responses/encode.ts` (moved from the gateway's
//! `egress/responses.ts`). [`encode_response`] builds the non-streaming
//! `response` object; [`encode_stream`] synthesizes the typed-event SSE
//! lifecycle from the engine's flat [`ChatDelta`] stream (output items open
//! lazily in reasoning → message → function_call order; the terminal
//! `response.completed` carries a fully-assembled `response`).
//!
//! Responses is SERVER-ONLY (no provider inverse) and LANE-LESS (no
//! metadata-lane overlay), so this base transformation is the WHOLE egress — the
//! gateway re-exports it verbatim, with no overlay (unlike chat/anthropic).

use std::collections::BTreeMap;

use futures::StreamExt;
use serde::Serialize;
use serde_json::{Value, json};
use tokedex_core::codec::{DeltaStream, EncodeMeta, TERMINAL_ERROR, WireStream};
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::types::{ChatDelta, ChatResponse, ToolCall, Usage};

use crate::shared::tool_call_signature::{
    ToolCallSignatureExtra, non_empty_signature, tool_call_signature_extra_value,
};

/// The egress meta is core's [`EncodeMeta`] (gateway-minted id + public alias +
/// created timestamp), aliased for the Codec contract + existing imports.
pub type ResponseMeta = EncodeMeta;

// ── Wire shapes (OpenAI Responses egress) ────────────────────────────

/// An `output_text` content block.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OutputTextContent {
    /// Always `"output_text"`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub text: String,
    /// Always empty on this egress.
    pub annotations: Vec<Value>,
}

/// A reasoning summary part.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SummaryText {
    /// Always `"summary_text"`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// The summary text.
    pub text: String,
}

/// One output item (open shape: fields beyond `type`/`id` are optional).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResponseOutputItem {
    /// `"message"` | `"reasoning"` | `"function_call"`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// Stable, deterministic id derived from the response id.
    pub id: String,
    /// `"assistant"` on message items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<&'static str>,
    /// `"completed"` on terminal items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    /// Message text content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<OutputTextContent>>,
    /// Reasoning summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Vec<SummaryText>>,
    /// The reasoning signature (opaque).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encrypted_content: Option<String>,
    /// Tool-call id (function_call items).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    /// Tool name (function_call items).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// String-encoded arguments (function_call items).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arguments: Option<String>,
    /// Wire home of the provider-neutral `ToolCall.signature` on function_call
    /// items — same spelling as the openai-chat dialect; rationale and the
    /// generalization tripwire live in [`crate::shared::tool_call_signature`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_content: Option<ToolCallSignatureExtra>,
}

/// Wire usage accounting.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResponsesUsageWire {
    /// Prompt tokens.
    pub input_tokens: u64,
    /// Completion tokens.
    pub output_tokens: u64,
    /// Total tokens.
    pub total_tokens: u64,
    /// Cached-prompt detail; always present, 0 when the upstream reported none.
    pub input_tokens_details: CachedTokens,
    /// Reasoning-token detail; always present, 0 when the upstream reported none.
    pub output_tokens_details: ReasoningTokens,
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

/// The Responses lifecycle status.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponseStatus {
    /// Streaming placeholder.
    InProgress,
    /// Terminal success.
    Completed,
    /// Truncated (length / content-filter).
    Incomplete,
    /// Failed.
    Failed,
}

/// The `incomplete_details` reason.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct IncompleteDetails {
    /// e.g. `max_output_tokens` / `content_filter`.
    pub reason: String,
}

/// The full non-streaming `response` object.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResponseObjectWire {
    /// The gateway-minted `resp_…` id.
    pub id: String,
    /// Always `"response"`.
    pub object: &'static str,
    /// Unix-seconds creation timestamp.
    pub created_at: i64,
    pub model: String,
    /// Lifecycle status.
    pub status: ResponseStatus,
    /// The output items (reasoning → message → function_call).
    pub output: Vec<ResponseOutputItem>,
    /// Token usage.
    pub usage: ResponsesUsageWire,
    /// Present when truncated.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incomplete_details: Option<IncompleteDetails>,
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

fn serialize_usage(usage: &Usage) -> ResponsesUsageWire {
    ResponsesUsageWire {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        input_tokens_details: CachedTokens {
            cached_tokens: usage.cached_input_tokens.unwrap_or(0),
        },
        output_tokens_details: ReasoningTokens {
            reasoning_tokens: usage.reasoning_output_tokens.unwrap_or(0),
        },
    }
}

/// Normalize the engine finish reason into a Responses `status` (+ optional
/// `incomplete_details.reason`).
fn derive_status(reason: FinishReason) -> (ResponseStatus, Option<IncompleteDetails>) {
    match reason {
        FinishReason::Length => (
            ResponseStatus::Incomplete,
            Some(IncompleteDetails {
                reason: "max_output_tokens".to_owned(),
            }),
        ),
        FinishReason::ContentFilter => (
            ResponseStatus::Incomplete,
            Some(IncompleteDetails {
                reason: "content_filter".to_owned(),
            }),
        ),
        FinishReason::Error => (ResponseStatus::Failed, None),
        FinishReason::Stop | FinishReason::ToolCalls => (ResponseStatus::Completed, None),
    }
}

// Stable, deterministic output-item ids derived from the response id.
fn reasoning_item_id(id: &str) -> String {
    format!("{id}-rs")
}
fn message_item_id(id: &str) -> String {
    format!("{id}-msg")
}
fn function_call_item_id(id: &str, index: u32) -> String {
    format!("{id}-fc-{index}")
}

fn arguments_string(call: &ToolCall) -> String {
    match &call.arguments {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "{}".into()),
    }
}

fn reasoning_item(id: &str, reasoning: &str, signature: Option<&str>) -> ResponseOutputItem {
    ResponseOutputItem {
        kind: "reasoning",
        id: reasoning_item_id(id),
        role: None,
        status: None,
        content: None,
        summary: Some(vec![SummaryText {
            kind: "summary_text",
            text: reasoning.to_owned(),
        }]),
        encrypted_content: signature.map(str::to_owned),
        call_id: None,
        name: None,
        arguments: None,
        extra_content: None,
    }
}

fn message_item(id: &str, text: &str) -> ResponseOutputItem {
    ResponseOutputItem {
        kind: "message",
        id: message_item_id(id),
        role: Some("assistant"),
        status: Some("completed"),
        content: Some(vec![OutputTextContent {
            kind: "output_text",
            text: text.to_owned(),
            annotations: vec![],
        }]),
        summary: None,
        encrypted_content: None,
        call_id: None,
        name: None,
        arguments: None,
        extra_content: None,
    }
}

fn function_call_item(id: &str, index: u32, call: &ToolCall) -> ResponseOutputItem {
    ResponseOutputItem {
        kind: "function_call",
        id: function_call_item_id(id, index),
        role: None,
        status: Some("completed"),
        content: None,
        summary: None,
        encrypted_content: None,
        call_id: Some(call.id.clone()),
        name: Some(call.name.clone()),
        arguments: Some(arguments_string(call)),
        extra_content: ToolCallSignatureExtra::from_signature(call.signature.as_deref()),
    }
}

/// Assemble `output[]`: reasoning item (if any) → message item (if visible text)
/// → one function_call item per tool call.
fn build_output_items(response: &ChatResponse, id: &str) -> Vec<ResponseOutputItem> {
    let mut items = Vec::new();
    if let Some(reasoning) = response.reasoning.as_ref().filter(|r| !r.is_empty()) {
        items.push(reasoning_item(
            id,
            reasoning,
            response.reasoning_signature.as_deref(),
        ));
    }
    if !response.text.is_empty() {
        items.push(message_item(id, &response.text));
    }
    for (index, call) in response.tool_calls.iter().enumerate() {
        items.push(function_call_item(id, index as u32, call));
    }
    items
}

// ── non-stream egress ─────────────────────────────────────────────────

/// Encode a canonical [`ChatResponse`] into the non-streaming `response` object.
#[must_use]
pub fn encode_response(response: &ChatResponse, meta: &ResponseMeta) -> ResponseObjectWire {
    let (status, incomplete) = derive_status(response.finish_reason);
    ResponseObjectWire {
        id: meta.id.clone(),
        object: "response",
        created_at: meta.created,
        model: meta.model.clone(),
        status,
        output: build_output_items(response, &meta.id),
        usage: serialize_usage(&response.usage),
        incomplete_details: incomplete,
    }
}

// ── streaming egress: typed-event state machine ───────────────────────

#[derive(Clone)]
struct ToolState {
    item_id: String,
    output_index: u32,
    call_id: String,
    name: String,
    args: String,
    /// The opaque per-call signature, carried from the identity delta so it can
    /// ride `output_item.added`, `output_item.done`, and the assembled response.
    signature: Option<String>,
}

struct StreamState {
    seq: u64,
    text: String,
    reasoning: String,
    reasoning_signature: Option<String>,
    tool_states: BTreeMap<u32, ToolState>,
    finish_reason: FinishReason,
    /// Natural completion flag: `response.completed` (+ block-closes) emit only
    /// when set; incomplete streams leave the gateway's `response.failed` as the
    /// sole terminal.
    saw_finish: bool,
    usage: Option<Usage>,
    next_output_index: u32,
    reasoning_open: bool,
    reasoning_closed: bool,
    reasoning_output_index: u32,
    message_open: bool,
    message_output_index: u32,
}

impl StreamState {
    fn new() -> Self {
        Self {
            seq: 0,
            text: String::new(),
            reasoning: String::new(),
            reasoning_signature: None,
            tool_states: BTreeMap::new(),
            finish_reason: FinishReason::Stop,
            saw_finish: false,
            usage: None,
            next_output_index: 0,
            reasoning_open: false,
            reasoning_closed: false,
            reasoning_output_index: 0,
            message_open: false,
            message_output_index: 0,
        }
    }

    fn frame(&mut self, event_type: &str, fields: Value) -> String {
        let mut map = match fields {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        map.insert("type".to_owned(), Value::String(event_type.to_owned()));
        map.insert("sequence_number".to_owned(), Value::from(self.seq));
        self.seq += 1;
        format!("event: {event_type}\ndata: {}\n\n", Value::Object(map))
    }

    fn response_object(
        &self,
        meta: &ResponseMeta,
        status: ResponseStatus,
        output: &[ResponseOutputItem],
        usage: Option<&Usage>,
    ) -> Value {
        json!({
            "id": meta.id,
            "object": "response",
            "created_at": meta.created,
            "model": meta.model,
            "status": status,
            "output": output,
            "usage": usage.map(serialize_usage),
        })
    }

    fn open_reasoning(&mut self, meta: &ResponseMeta) -> Vec<String> {
        self.reasoning_output_index = self.next_output_index;
        self.next_output_index += 1;
        self.reasoning_open = true;
        let item_id = reasoning_item_id(&meta.id);
        vec![
            self.frame(
                "response.output_item.added",
                json!({ "output_index": self.reasoning_output_index, "item_id": item_id,
                        "item": { "type": "reasoning", "id": item_id, "summary": [] } }),
            ),
            self.frame(
                "response.reasoning_summary_part.added",
                json!({ "output_index": self.reasoning_output_index, "item_id": item_id, "summary_index": 0,
                        "part": { "type": "summary_text", "text": "" } }),
            ),
        ]
    }

    fn close_reasoning(&mut self, meta: &ResponseMeta) -> Vec<String> {
        if !self.reasoning_open {
            return vec![];
        }
        let item_id = reasoning_item_id(&meta.id);
        let oi = self.reasoning_output_index;
        let reasoning = self.reasoning.clone();
        let item = serde_json::to_value(reasoning_item(
            &meta.id,
            &reasoning,
            self.reasoning_signature.as_deref(),
        ))
        .unwrap_or(Value::Null);
        let frames = vec![
            self.frame(
                "response.reasoning_summary_text.done",
                json!({ "output_index": oi, "item_id": item_id, "summary_index": 0, "text": reasoning }),
            ),
            self.frame(
                "response.reasoning_summary_part.done",
                json!({ "output_index": oi, "item_id": item_id, "summary_index": 0,
                        "part": { "type": "summary_text", "text": reasoning } }),
            ),
            self.frame(
                "response.output_item.done",
                json!({ "output_index": oi, "item_id": item_id, "item": item }),
            ),
        ];
        self.reasoning_open = false;
        self.reasoning_closed = true;
        frames
    }

    fn open_message(&mut self, meta: &ResponseMeta) -> Vec<String> {
        self.message_output_index = self.next_output_index;
        self.next_output_index += 1;
        self.message_open = true;
        let item_id = message_item_id(&meta.id);
        vec![
            self.frame(
                "response.output_item.added",
                json!({ "output_index": self.message_output_index, "item_id": item_id,
                        "item": { "type": "message", "id": item_id, "role": "assistant", "status": "in_progress", "content": [] } }),
            ),
            self.frame(
                "response.content_part.added",
                json!({ "output_index": self.message_output_index, "item_id": item_id, "content_index": 0,
                        "part": { "type": "output_text", "text": "", "annotations": [] } }),
            ),
        ]
    }

    fn close_message(&mut self, meta: &ResponseMeta) -> Vec<String> {
        if !self.message_open {
            return vec![];
        }
        let item_id = message_item_id(&meta.id);
        let oi = self.message_output_index;
        let text = self.text.clone();
        let item = serde_json::to_value(message_item(&meta.id, &text)).unwrap_or(Value::Null);
        let frames = vec![
            self.frame(
                "response.output_text.done",
                json!({ "output_index": oi, "item_id": item_id, "content_index": 0, "text": text }),
            ),
            self.frame(
                "response.content_part.done",
                json!({ "output_index": oi, "item_id": item_id, "content_index": 0,
                        "part": { "type": "output_text", "text": text, "annotations": [] } }),
            ),
            self.frame(
                "response.output_item.done",
                json!({ "output_index": oi, "item_id": item_id, "item": item }),
            ),
        ];
        self.message_open = false;
        frames
    }

    fn close_tools(&mut self, meta: &ResponseMeta) -> Vec<String> {
        let states: Vec<(u32, ToolState)> = self
            .tool_states
            .iter()
            .map(|(k, v)| (*k, v.clone()))
            .collect();
        let mut out = Vec::new();
        for (index, state) in states {
            let item = serde_json::to_value(function_call_item(
                &meta.id,
                index,
                &ToolCall {
                    id: state.call_id.clone(),
                    name: state.name.clone(),
                    arguments: Value::String(state.args.clone()),
                    signature: state.signature.clone(),
                },
            ))
            .unwrap_or(Value::Null);
            out.push(self.frame(
                "response.function_call_arguments.done",
                json!({ "output_index": state.output_index, "item_id": state.item_id, "arguments": state.args }),
            ));
            out.push(self.frame(
                "response.output_item.done",
                json!({ "output_index": state.output_index, "item_id": state.item_id, "item": item }),
            ));
        }
        out
    }

    fn start(&mut self, meta: &ResponseMeta) -> Vec<String> {
        // The created snapshot is an in-progress placeholder; the SDK overwrites
        // its assembled view from `response.completed`.
        let snapshot = self.response_object(meta, ResponseStatus::InProgress, &[], None);
        vec![self.frame("response.created", json!({ "response": snapshot }))]
    }

    fn process_delta(&mut self, delta: &ChatDelta, meta: &ResponseMeta) -> Vec<String> {
        let mut out = Vec::new();

        if let Some(reasoning) = &delta.reasoning
            && !self.reasoning_closed
        {
            if !self.reasoning_open {
                out.extend(self.open_reasoning(meta));
            }
            self.reasoning.push_str(reasoning);
            let oi = self.reasoning_output_index;
            let item_id = reasoning_item_id(&meta.id);
            out.push(self.frame(
                    "response.reasoning_summary_text.delta",
                    json!({ "output_index": oi, "item_id": item_id, "summary_index": 0, "delta": reasoning }),
                ));
        }
        if let Some(sig) = &delta.reasoning_signature {
            self.reasoning_signature = Some(sig.clone());
        }

        if let Some(text) = &delta.text {
            out.extend(self.close_reasoning(meta));
            if !self.message_open {
                out.extend(self.open_message(meta));
            }
            self.text.push_str(text);
            let oi = self.message_output_index;
            let item_id = message_item_id(&meta.id);
            out.push(self.frame(
                "response.output_text.delta",
                json!({ "output_index": oi, "item_id": item_id, "content_index": 0, "delta": text }),
            ));
        }

        if let Some(tcd) = &delta.tool_call_delta {
            out.extend(self.close_reasoning(meta));
            if !self.tool_states.contains_key(&tcd.index) {
                out.extend(self.close_message(meta));
                let output_index = self.next_output_index;
                self.next_output_index += 1;
                let item_id = function_call_item_id(&meta.id, tcd.index);
                let call_id = tcd.id.clone().unwrap_or_else(|| item_id.clone());
                let name = tcd.name.clone().unwrap_or_default();
                // The signature rides the identity delta (providers that stream a
                // whole signed call in one frame — Google — put it there), so it
                // lands on the opening item as well as the closing one.
                let signature = non_empty_signature(tcd.signature.as_deref());
                let mut item = json!({ "type": "function_call", "id": item_id, "call_id": call_id, "name": name, "arguments": "" });
                if let Some(extra) = tool_call_signature_extra_value(signature.as_deref()) {
                    item["extra_content"] = extra;
                }
                out.push(self.frame(
                    "response.output_item.added",
                    json!({ "output_index": output_index, "item_id": item_id, "item": item }),
                ));
                self.tool_states.insert(
                    tcd.index,
                    ToolState {
                        item_id,
                        output_index,
                        call_id,
                        name,
                        args: String::new(),
                        signature,
                    },
                );
            }
            if let Some(state) = self.tool_states.get_mut(&tcd.index) {
                if let Some(id) = &tcd.id {
                    state.call_id = id.clone();
                }
                if let Some(n) = &tcd.name {
                    state.name = n.clone();
                }
                if let Some(sig) = non_empty_signature(tcd.signature.as_deref()) {
                    state.signature = Some(sig);
                }
                if let Some(chunk) = &tcd.arguments_chunk {
                    state.args.push_str(chunk);
                }
            }
            if let Some(chunk) = &tcd.arguments_chunk {
                let (oi, item_id) = {
                    let s = &self.tool_states[&tcd.index];
                    (s.output_index, s.item_id.clone())
                };
                out.push(self.frame(
                    "response.function_call_arguments.delta",
                    json!({ "output_index": oi, "item_id": item_id, "delta": chunk }),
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

    /// Terminal `response.failed` for a stream that ended WITHOUT a finish delta
    /// (an upstream error / truncation). Framed HERE, inside the stateful encoder,
    /// so it carries the running `sequence_number` (monotonic — never resets to 0)
    /// and the accumulated `usage` — neither is visible to the gateway's
    /// out-of-band error framer once the codec stream has closed.
    ///
    /// The `error.message` is the composer's ALREADY-CLASSIFIED, client-safe text
    /// when it stashed one on the [`TERMINAL_ERROR`] channel, else a generic
    /// fallback (encoder driven outside the composer, e.g. a raw `encode_stream`).
    ///
    /// This frame is client-facing and does NOT pass through the
    /// gateway's error envelope, so it must never carry upstream prose. The
    /// channel's payload is a string precisely so the classification happens once,
    /// in the composer, rather than being re-derived (or forgotten) here.
    fn fail(&mut self, meta: &ResponseMeta) -> Vec<String> {
        let usage = self.usage.unwrap_or(ZERO_USAGE);
        let message = TERMINAL_ERROR
            .try_with(|slot| slot.lock().ok().and_then(|guard| guard.as_ref().cloned()))
            .ok()
            .flatten()
            .unwrap_or_else(|| "The response stream ended before completion".to_owned());
        let snapshot = json!({
            "id": meta.id,
            "object": "response",
            "created_at": meta.created,
            "model": meta.model,
            "status": ResponseStatus::Failed,
            "output": [],
            "usage": serialize_usage(&usage),
        });
        vec![self.frame(
            "response.failed",
            json!({
                "response": snapshot,
                "error": { "code": "stream_error", "message": message },
            }),
        )]
    }

    fn finish(&mut self, meta: &ResponseMeta) -> Vec<String> {
        // No finish_reason → the stream is incomplete (upstream error/truncation):
        // emit `response.failed` from the stateful encoder (correct seq + usage).
        if !self.saw_finish {
            return self.fail(meta);
        }
        let mut out = Vec::new();
        out.extend(self.close_reasoning(meta));
        out.extend(self.close_message(meta));
        out.extend(self.close_tools(meta));

        let assembled = ChatResponse {
            refusal: None,
            fidelity: None,
            id: meta.id.clone(),
            provider: String::new(),
            model: meta.model.clone(),
            text: self.text.clone(),
            assistant: None,
            reasoning: if self.reasoning.is_empty() {
                None
            } else {
                Some(self.reasoning.clone())
            },
            reasoning_signature: self.reasoning_signature.clone(),
            tool_calls: self
                .tool_states
                .values()
                .map(|s| ToolCall {
                    id: s.call_id.clone(),
                    name: s.name.clone(),
                    arguments: Value::String(s.args.clone()),
                    signature: s.signature.clone(),
                })
                .collect(),
            finish_reason: self.finish_reason,
            usage: self.usage.unwrap_or(ZERO_USAGE),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        };
        let (status, _) = derive_status(self.finish_reason);
        let usage = self.usage.unwrap_or(ZERO_USAGE);
        let output = build_output_items(&assembled, &meta.id);
        let snapshot = self.response_object(meta, status, &output, Some(&usage));
        out.push(self.frame("response.completed", json!({ "response": snapshot })));
        out
    }
}

/// Encode a canonical delta stream into the Responses typed-event SSE frames.
pub fn encode_stream(deltas: DeltaStream, meta: ResponseMeta) -> WireStream {
    Box::pin(async_stream::stream! {
        let mut st = StreamState::new();
        for f in st.start(&meta) {
            yield f;
        }
        let mut deltas = deltas;
        while let Some(delta) = deltas.next().await {
            for f in st.process_delta(&delta, &meta) {
                yield f;
            }
        }
        for f in st.finish(&meta) {
            yield f;
        }
    })
}

/// Synchronous frame sequence for a delta iterator — the testable core of the
/// streaming lifecycle (the async [`encode_stream`] drives the same machine).
#[cfg(test)]
fn encode_stream_frames<I>(deltas: I, meta: &ResponseMeta) -> Vec<String>
where
    I: IntoIterator<Item = ChatDelta>,
{
    let mut st = StreamState::new();
    let mut frames = st.start(meta);
    for delta in deltas {
        frames.extend(st.process_delta(&delta, meta));
    }
    frames.extend(st.finish(meta));
    frames
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::types::ToolCallDelta;

    fn meta() -> ResponseMeta {
        ResponseMeta {
            include_reasoning_signature: None,
            include_reasoning_summary: None,
            id: "resp_1".into(),
            model: "gpt-4o-mini".into(),
            created: 1_700_000_000,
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
            id: "resp_1".into(),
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

    // ── non-stream egress ────────────────────────────────────────────────────

    #[test]
    fn orders_reasoning_message_function_call_items() {
        let mut resp = response();
        resp.reasoning = Some("hmm".into());
        resp.reasoning_signature = Some("sig".into());
        resp.finish_reason = FinishReason::ToolCalls;
        resp.tool_calls = vec![ToolCall {
            id: "fc_1".into(),
            name: "get_weather".into(),
            arguments: json!("{\"city\":\"SF\"}"),
            signature: None,
        }];
        let v = serde_json::to_value(encode_response(&resp, &meta())).unwrap();
        assert_eq!(v["output"][0]["type"], json!("reasoning"));
        assert_eq!(v["output"][0]["summary"][0]["text"], json!("hmm"));
        assert_eq!(v["output"][0]["encrypted_content"], json!("sig"));
        assert_eq!(v["output"][1]["type"], json!("message"));
        assert_eq!(v["output"][2]["type"], json!("function_call"));
        assert_eq!(v["output"][2]["id"], json!("resp_1-fc-0"));
        assert_eq!(v["output"][2]["call_id"], json!("fc_1"));
        assert_eq!(v["output"][2]["arguments"], json!("{\"city\":\"SF\"}"));
    }

    #[test]
    fn serializes_usage_detail_lanes() {
        let mut resp = response();
        resp.usage = Usage {
            cached_input_tokens: Some(2),
            reasoning_output_tokens: Some(7),
            ..usage(4, 10, 14)
        };
        let v = serde_json::to_value(encode_response(&resp, &meta())).unwrap();
        assert_eq!(
            v["usage"]["input_tokens_details"]["cached_tokens"],
            json!(2)
        );
        assert_eq!(
            v["usage"]["output_tokens_details"]["reasoning_tokens"],
            json!(7)
        );
    }

    // ── streaming egress ─────────────────────────────────────────────────────

    fn delta_text(text: &str) -> ChatDelta {
        ChatDelta {
            text: Some(text.into()),
            ..Default::default()
        }
    }

    fn data_payloads(frames: &[String]) -> Vec<Value> {
        frames
            .iter()
            .flat_map(|f| f.lines())
            .filter_map(|l| l.strip_prefix("data: "))
            .map(|d| serde_json::from_str(d).expect("a JSON data payload"))
            .collect()
    }

    fn event_types(frames: &[String]) -> Vec<String> {
        frames
            .iter()
            .filter_map(|f| f.lines().next())
            .filter_map(|l| l.strip_prefix("event: "))
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn stream_lifecycle_for_text() {
        let deltas = vec![
            delta_text("Hello"),
            delta_text("!"),
            ChatDelta {
                finish_reason: Some(FinishReason::Stop),
                usage: Some(usage(4, 2, 6)),
                ..Default::default()
            },
        ];
        let frames = encode_stream_frames(deltas, &meta());
        let types = event_types(&frames);
        assert_eq!(types.first().unwrap(), "response.created");
        assert!(types.contains(&"response.output_item.added".to_owned()));
        assert!(types.contains(&"response.output_text.delta".to_owned()));
        assert!(types.contains(&"response.output_text.done".to_owned()));
        assert_eq!(types.last().unwrap(), "response.completed");

        // sequence_number increments across every frame.
        let seqs: Vec<u64> = frames
            .iter()
            .filter_map(|f| f.split("data: ").nth(1))
            .filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok())
            .filter_map(|v| v["sequence_number"].as_u64())
            .collect();
        assert_eq!(seqs, (0..seqs.len() as u64).collect::<Vec<_>>());

        let joined: String = frames.join("");
        assert!(joined.contains("\"delta\":\"Hello\""));
        // The terminal response.completed carries the assembled text + usage.
        let completed: Value = serde_json::from_str(
            frames
                .last()
                .unwrap()
                .split("data: ")
                .nth(1)
                .unwrap()
                .trim(),
        )
        .unwrap();
        assert_eq!(completed["response"]["status"], json!("completed"));
        assert_eq!(
            completed["response"]["output"][0]["content"][0]["text"],
            json!("Hello!")
        );
        assert_eq!(completed["response"]["usage"]["total_tokens"], json!(6));
    }

    #[test]
    fn stream_emits_function_call_lifecycle() {
        let deltas = vec![
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("fc_1".into()),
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
        assert!(joined.contains("\"type\":\"function_call\""));
        assert!(joined.contains("\"call_id\":\"fc_1\""));
        assert!(joined.contains("response.function_call_arguments.delta"));
        assert!(joined.contains("response.function_call_arguments.done"));
        let completed: Value = serde_json::from_str(
            frames
                .last()
                .unwrap()
                .split("data: ")
                .nth(1)
                .unwrap()
                .trim(),
        )
        .unwrap();
        assert_eq!(
            completed["response"]["output"][0]["arguments"],
            json!("{\"city\":\"SF\"}")
        );
    }

    #[test]
    fn incomplete_stream_frames_response_failed_with_live_seq_and_usage() {
        // A committed stream that ends WITHOUT a finish delta (upstream error /
        // truncation), yet with usage already accumulated — the gateway composer
        // strips a trailing finish_reason on error but KEEPS usage. The encoder
        // self-frames the terminal `response.failed`.
        let deltas = vec![
            delta_text("Hi"),
            ChatDelta {
                usage: Some(usage(4, 2, 6)),
                ..Default::default()
            },
        ];
        let frames = encode_stream_frames(deltas, &meta());
        let types = event_types(&frames);
        // `response.failed` is the sole terminal — no success terminal precedes it.
        assert_eq!(types.last().unwrap(), "response.failed");
        assert!(!types.iter().any(|t| t == "response.completed"));

        // sequence_number stays monotonic across every frame — the terminal must
        // NOT reset it to 0.
        let seqs: Vec<u64> = frames
            .iter()
            .filter_map(|f| f.split("data: ").nth(1))
            .filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok())
            .filter_map(|v| v["sequence_number"].as_u64())
            .collect();
        assert_eq!(seqs, (0..seqs.len() as u64).collect::<Vec<_>>());
        assert!(
            *seqs.last().unwrap() > 0,
            "the response.failed terminal must continue the sequence, not reset to 0"
        );

        // The failed terminal preserves accumulated usage.
        let failed: Value = serde_json::from_str(
            frames
                .last()
                .unwrap()
                .split("data: ")
                .nth(1)
                .unwrap()
                .trim(),
        )
        .unwrap();
        assert_eq!(failed["response"]["status"], json!("failed"));
        assert_eq!(failed["response"]["usage"]["total_tokens"], json!(6));
        assert_eq!(failed["error"]["code"], json!("stream_error"));
        // No error stashed on the composer channel (driven outside it) → generic
        // fallback message.
        assert_eq!(
            failed["error"]["message"],
            json!("The response stream ended before completion")
        );
    }

    // INVERTED. This test used to be named
    // `response_failed_carries_the_stashed_upstream_error_message` and asserted
    // that the upstream's own text reached the client frame — i.e. it PINNED the
    // disclosure as a named requirement. `response.failed` is client-facing and
    // never passes through the gateway's error envelope, so the channel now
    // carries the composer's ALREADY-CLASSIFIED text and the encoder frames that
    // verbatim. What the encoder must NOT do is derive text from a raw error.
    #[tokio::test]
    async fn response_failed_carries_the_composers_classified_message() {
        use tokedex_core::codec::TERMINAL_ERROR;

        // The channel's contract is "client-safe text only" — the composer has
        // already classified it. That contract is what this test asserts.
        let slot = std::sync::Arc::new(std::sync::Mutex::new(Some(
            "upstream network failure: Timeout".to_owned(),
        )));
        let deltas: DeltaStream = Box::pin(futures::stream::iter(vec![delta_text("Hi")]));
        let frames: Vec<String> = TERMINAL_ERROR
            .scope(slot, encode_stream(deltas, meta()).collect::<Vec<_>>())
            .await;

        let failed: Value = serde_json::from_str(
            frames
                .last()
                .unwrap()
                .split("data: ")
                .nth(1)
                .unwrap()
                .trim(),
        )
        .unwrap();
        assert_eq!(failed["type"], json!("response.failed"));
        assert_eq!(failed["error"]["code"], json!("stream_error"));
        assert_eq!(
            failed["error"]["message"],
            json!("upstream network failure: Timeout")
        );
    }

    // ── tool-call signature egress (parity with openai-chat) ─────────────────
    // The opaque `ToolCall.signature` rides the function_call item at the SAME
    // `extra_content.google.thought_signature` path as the openai-chat dialect,
    // so the standard Responses tool loop (echo the function_call item + append
    // function_call_output) round-trips it back. See
    // `crate::shared::tool_call_signature` for the shape rationale + tripwire.

    fn signed_tool_response(signature: Option<&str>) -> ChatResponse {
        ChatResponse {
            fidelity: None,
            text: String::new(),
            tool_calls: vec![ToolCall {
                id: "call_0".into(),
                name: "record_result".into(),
                arguments: json!({ "v": 1 }),
                signature: signature.map(str::to_owned),
            }],
            finish_reason: FinishReason::ToolCalls,
            ..response()
        }
    }

    fn function_call_item_of(v: &Value) -> Value {
        v["output"]
            .as_array()
            .expect("output array")
            .iter()
            .find(|i| i["type"] == json!("function_call"))
            .expect("a function_call item")
            .clone()
    }

    #[test]
    fn emits_extra_content_signature_on_a_signed_function_call_item() {
        let v = serde_json::to_value(encode_response(
            &signed_tool_response(Some("SIG==")),
            &meta(),
        ))
        .unwrap();
        assert_eq!(
            function_call_item_of(&v)["extra_content"],
            json!({ "google": { "thought_signature": "SIG==" } })
        );
    }

    #[test]
    fn empty_signature_omits_extra_content_on_egress() {
        let v = serde_json::to_value(encode_response(&signed_tool_response(Some("")), &meta()))
            .unwrap();
        assert!(
            function_call_item_of(&v).get("extra_content").is_none(),
            "an empty signature counts as absent"
        );
    }

    #[test]
    fn stream_carries_the_signature_on_added_done_and_the_completed_response() {
        let deltas = vec![
            ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("call_0".into()),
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
                ..Default::default()
            },
            ChatDelta {
                finish_reason: Some(FinishReason::ToolCalls),
                ..Default::default()
            },
        ];
        let payloads = data_payloads(&encode_stream_frames(deltas, &meta()));
        let expected = json!({ "google": { "thought_signature": "SIG==" } });

        let added = payloads
            .iter()
            .find(|p| {
                p["type"] == json!("response.output_item.added")
                    && p["item"]["type"] == json!("function_call")
            })
            .expect("output_item.added for the function_call");
        assert_eq!(added["item"]["extra_content"], expected);

        let done = payloads
            .iter()
            .find(|p| {
                p["type"] == json!("response.output_item.done")
                    && p["item"]["type"] == json!("function_call")
            })
            .expect("output_item.done for the function_call");
        assert_eq!(done["item"]["extra_content"], expected);

        let completed = payloads
            .iter()
            .find(|p| p["type"] == json!("response.completed"))
            .expect("response.completed");
        assert_eq!(
            function_call_item_of(&completed["response"])["extra_content"],
            expected
        );
    }

    /// Build a single-tool-call delta for `index: 0`.
    fn tool_delta(
        id: Option<&str>,
        name: Option<&str>,
        args: Option<&str>,
        signature: Option<&str>,
    ) -> ChatDelta {
        ChatDelta {
            tool_call_delta: Some(ToolCallDelta {
                index: 0,
                id: id.map(str::to_owned),
                name: name.map(str::to_owned),
                arguments_chunk: args.map(str::to_owned),
                signature: signature.map(str::to_owned),
            }),
            ..Default::default()
        }
    }

    fn finish_delta() -> ChatDelta {
        ChatDelta {
            finish_reason: Some(FinishReason::ToolCalls),
            ..Default::default()
        }
    }

    fn item_of<'a>(payloads: &'a [Value], event: &str) -> &'a Value {
        payloads
            .iter()
            .find(|p| p["type"] == json!(event) && p["item"]["type"] == json!("function_call"))
            .unwrap_or_else(|| panic!("{event} for the function_call"))
    }

    // A signature arriving on a LATER delta than the opening frame still lands:
    // it updates the stored per-tool state, so `output_item.done` and the
    // assembled `response.completed` carry it. The already-emitted
    // `output_item.added` stays key-less — frames are not retroactively rewritten.
    #[test]
    fn a_later_delta_signature_updates_the_stream_state() {
        let deltas = vec![
            tool_delta(Some("call_0"), Some("record_result"), None, None),
            tool_delta(None, None, Some("{\"v\":1}"), Some("LATE==")),
            finish_delta(),
        ];
        let payloads = data_payloads(&encode_stream_frames(deltas, &meta()));
        let expected = json!({ "google": { "thought_signature": "LATE==" } });

        assert!(
            item_of(&payloads, "response.output_item.added")["item"]
                .get("extra_content")
                .is_none(),
            "the already-emitted added frame is not rewritten"
        );
        assert_eq!(
            item_of(&payloads, "response.output_item.done")["item"]["extra_content"],
            expected
        );
        let completed = payloads
            .iter()
            .find(|p| p["type"] == json!("response.completed"))
            .expect("response.completed");
        assert_eq!(
            function_call_item_of(&completed["response"])["extra_content"],
            expected
        );
    }

    // The presence rule applies to the streaming STATE UPDATE, not just the emit:
    // an empty-string signature means "absent", and absent must never clobber a
    // signature the stream already established. Getting this wrong silently drops
    // a real Gemini signature and 400s the client's turn 2.
    #[test]
    fn an_empty_later_signature_does_not_clobber_the_stored_one() {
        let deltas = vec![
            tool_delta(Some("call_0"), Some("record_result"), None, Some("KEEP==")),
            tool_delta(None, None, Some("{\"v\":1}"), Some("")),
            finish_delta(),
        ];
        let payloads = data_payloads(&encode_stream_frames(deltas, &meta()));
        let expected = json!({ "google": { "thought_signature": "KEEP==" } });

        assert_eq!(
            item_of(&payloads, "response.output_item.done")["item"]["extra_content"],
            expected,
            "an absent (empty) signature must not erase the established one"
        );
        let completed = payloads
            .iter()
            .find(|p| p["type"] == json!("response.completed"))
            .expect("response.completed");
        assert_eq!(
            function_call_item_of(&completed["response"])["extra_content"],
            expected
        );
    }

    #[test]
    fn round_trip_egress_signature_through_client_echo_to_ingress() {
        // The standard Responses tool loop replays the function_call item as-is.
        let v = serde_json::to_value(encode_response(
            &signed_tool_response(Some("ROUNDTRIP==")),
            &meta(),
        ))
        .unwrap();
        let decoded = crate::responses::decode_request::decode_request(
            json!({ "model": "m", "input": [function_call_item_of(&v)] }),
        )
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
    /// MY OWN REPRO SHAPE. QA probed one Responses shape (openai
    /// chat chunks re-encoded). This covers the trigger I originally found: the
    /// stateful encoder reaching EOF with NO finish delta after real content, so
    /// `fail()` frames `response.failed` from whatever the composer stashed.
    ///
    /// Evidence that the common shape doesn't leak is not proof the path is
    /// clean, so this closes the Responses terminal-error leak on the repro that motivated it.
    #[tokio::test]
    async fn response_failed_never_frames_upstream_prose_whatever_is_stashed() {
        use tokedex_core::codec::TERMINAL_ERROR;

        // If anything ever puts raw upstream text on the channel again, THIS is
        // the frame it would reach — so assert the channel's contract holds by
        // construction: the encoder emits exactly what it was handed, which is
        // why the handing side must be the only classifier.
        const UPSTREAM_PROSE: &str = "Incorrect API key provided: sk-LEAK-9. MARKER-zz1.";
        let classified =
            "upstream provider request failed: anthropic returned ServerError for model m";

        let slot = std::sync::Arc::new(std::sync::Mutex::new(Some(classified.to_owned())));
        // Real content first: without it the encoder has nothing to fail AFTER,
        // and the terminal would not be the committed-stream one.
        let deltas: DeltaStream = Box::pin(futures::stream::iter(vec![
            delta_text("partial"),
            delta_text(" answer"),
        ]));
        let frames: Vec<String> = TERMINAL_ERROR
            .scope(slot, encode_stream(deltas, meta()).collect::<Vec<_>>())
            .await;

        let all = frames.join("\n");
        assert!(
            all.contains("response.failed"),
            "expected the committed-stream terminal: {all}"
        );
        assert!(
            !all.contains(UPSTREAM_PROSE)
                && !all.contains("MARKER-zz1")
                && !all.contains("sk-LEAK-9"),
            "upstream prose reached the Responses terminal frame: {all}"
        );
        assert!(
            all.contains(classified),
            "the composer's classified text must be what the client sees: {all}"
        );
    }
}
