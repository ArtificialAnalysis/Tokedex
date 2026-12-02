//! Per-delta stream accumulator — port of
//! `core/src/provider-utils/stream-accumulator.ts`.
//!
//! Folds [`ChatDelta`] values into a `ChatResponse`-shaped accumulated state.
//! The runner calls [`StreamAccumulator::accumulate`] for each delta the
//! consumer sees (POST-`on_chunk`) so the snapshot reflects what was visible,
//! not the raw upstream. On natural close the runner calls
//! [`StreamAccumulator::snapshot`] + [`snapshot_to_chat_response`] to synthesize
//! a [`ChatResponse`] for the `on_completion` hook + the response sink event.
//!
//! State is held on the struct so the caller can inspect it at any point (e.g.
//! to include partial state in an `on_error` event when the stream errors
//! mid-flight).

use std::collections::BTreeMap;

use crate::provider_utils::tool_call_accumulator::{
    AccumulatingToolCall, materialize_tool_call, new_accumulating_tool_call,
};
use crate::types::{
    AssistantMessage, ChatDelta, ChatResponse, FinishReason, MetadataBag, ToolCall, Usage,
};

/// Accumulates streamed [`ChatDelta`]s into a [`ChatResponse`]-shaped snapshot.
#[derive(Debug, Default)]
pub struct StreamAccumulator {
    text: String,
    refusal: String,
    fidelity: Option<crate::ir::FidelityDecision>,
    reasoning: String,
    reasoning_signature: Option<String>,
    finish_reason: Option<FinishReason>,
    usage: Option<Usage>,
    provider_metadata: Option<MetadataBag>,
    assistant: Option<AssistantMessage>,
    /// Tool-call fragments keyed by stream index. `BTreeMap` so `snapshot` walks
    /// indices in ascending order (the TS sort-by-numeric-index).
    tool_call_accs: BTreeMap<u32, AccumulatingToolCall>,
}

/// A snapshot of what has been accumulated so far. Mirrors TS `AccumulatedState`.
#[derive(Clone, Debug, PartialEq)]
pub struct AccumulatedState {
    /// The concatenated text output.
    pub text: String,
    pub refusal: Option<String>,
    pub fidelity: Option<crate::ir::FidelityDecision>,
    /// The concatenated reasoning, or `None` if no reasoning was streamed.
    pub reasoning: Option<String>,
    /// The last-seen reasoning signature.
    pub reasoning_signature: Option<String>,
    /// The materialized tool calls (ascending index order; incomplete dropped).
    pub tool_calls: Vec<ToolCall>,
    /// The last-seen finish reason.
    pub finish_reason: Option<FinishReason>,
    /// The last-seen usage.
    pub usage: Option<Usage>,
    /// The accumulated provider-metadata lane.
    pub provider_metadata: Option<MetadataBag>,
    /// The completed assistant turn. Only a provider/canonical projector may
    /// attest one.
    pub assistant: Option<AssistantMessage>,
}

impl StreamAccumulator {
    /// A fresh accumulator.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold one delta into the accumulating state. Direct port of TS `accumulate`.
    pub fn accumulate(&mut self, delta: &ChatDelta) {
        if let Some(text) = &delta.text {
            self.text.push_str(text);
        }
        if let Some(refusal) = &delta.refusal {
            self.refusal.push_str(refusal);
        }
        if let Some(fidelity) = &delta.fidelity {
            self.fidelity = Some(fidelity.clone());
        }
        if let Some(reasoning) = &delta.reasoning {
            self.reasoning.push_str(reasoning);
        }
        if let Some(sig) = &delta.reasoning_signature {
            self.reasoning_signature = Some(sig.clone());
        }
        if let Some(reason) = delta.finish_reason {
            self.finish_reason = Some(reason);
        }
        if let Some(usage) = delta.usage {
            self.usage = Some(usage);
        }
        if let Some(metadata) = &delta.provider_metadata {
            // Shallow per-namespace merge, last-write-wins per inner key (mirrors
            // the `usage` accumulation — values are complete, so inner
            // arrays/objects replace whole rather than deep-patch). Distinct
            // namespaces accumulate.
            let target = self.provider_metadata.get_or_insert_with(BTreeMap::new);
            for (namespace, bag) in metadata {
                let entry = target.entry(namespace.clone()).or_default();
                for (key, value) in bag {
                    entry.insert(key.clone(), value.clone());
                }
            }
        }
        if let Some(assistant) = &delta.assistant {
            self.assistant = Some(assistant.clone());
        }
        if let Some(td) = &delta.tool_call_delta {
            let acc = self
                .tool_call_accs
                .entry(td.index)
                .or_insert_with(new_accumulating_tool_call);
            if let Some(id) = &td.id {
                acc.id = Some(id.clone());
            }
            if let Some(name) = &td.name {
                acc.name = Some(name.clone());
            }
            if let Some(chunk) = &td.arguments_chunk {
                acc.arguments_buffer.push_str(chunk);
            }
            if let Some(sig) = &td.signature {
                acc.signature = Some(sig.clone());
            }
        }
    }

    /// Snapshot of what has been accumulated so far. Direct port of TS `snapshot`.
    #[must_use]
    pub fn snapshot(&self) -> AccumulatedState {
        // BTreeMap iterates keys in ascending order — the stable numeric order.
        let tool_calls = self
            .tool_call_accs
            .values()
            .filter_map(materialize_tool_call)
            .collect();
        AccumulatedState {
            text: self.text.clone(),
            refusal: (!self.refusal.is_empty()).then(|| self.refusal.clone()),
            fidelity: self.fidelity.clone(),
            reasoning: if self.reasoning.is_empty() && self.reasoning_signature.is_none() {
                None
            } else {
                Some(self.reasoning.clone())
            },
            reasoning_signature: self.reasoning_signature.clone(),
            tool_calls,
            finish_reason: self.finish_reason,
            usage: self.usage,
            provider_metadata: self.provider_metadata.clone(),
            assistant: self.assistant.clone(),
        }
    }
}

/// Identity metadata for [`snapshot_to_chat_response`].
#[derive(Clone, Debug)]
pub struct SnapshotMeta {
    /// Response id.
    pub id: String,
    /// Effective provider identity.
    pub provider: String,
    /// Model that served the request.
    pub model: String,
}

/// Synthesize a [`ChatResponse`] from an accumulated stream snapshot. Direct port
/// of TS `snapshotToChatResponse`.
///
/// Used by the runner to feed `on_completion` hooks + emit the response sink
/// event with real usage / finish reason instead of zeros. The synthesized
/// response carries **no** `.raw` (the stream-raw deferral): metadata flows as
/// structured deltas, while `raw` is never reconstructed from the upstream body.
#[must_use]
pub fn snapshot_to_chat_response(snapshot: AccumulatedState, meta: SnapshotMeta) -> ChatResponse {
    // A transport close is not an authoritative replay boundary. Only a
    // validated terminal emitted by a provider/canonical projector may attach it.
    let assistant = snapshot.finish_reason.and(snapshot.assistant);
    ChatResponse {
        refusal: snapshot.refusal,
        fidelity: snapshot.fidelity,
        id: meta.id,
        provider: meta.provider,
        model: meta.model,
        text: snapshot.text,
        assistant,
        reasoning: snapshot.reasoning,
        reasoning_signature: snapshot.reasoning_signature,
        tool_calls: snapshot.tool_calls,
        finish_reason: snapshot.finish_reason.unwrap_or(FinishReason::Stop),
        usage: snapshot.usage.unwrap_or(Usage {
            input_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            reasoning_output_tokens: None,
            cached_input_tokens: None,
            cache_creation_input_tokens: None,
            image_input_tokens: None,
            audio_input_tokens: None,
        }),
        raw: None,
        provider_metadata: snapshot.provider_metadata,
        // The accumulator does not fold streamed logprobs into the snapshot
        // (they ride the egress stream as their own passthrough delta), so the
        // synthesized non-stream response carries none.
        logprobs: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ToolCallDelta;
    use serde_json::{Map, Value, json};

    fn meta() -> SnapshotMeta {
        SnapshotMeta {
            id: "gen-1".into(),
            provider: "openai-compatible".into(),
            model: "or-auto".into(),
        }
    }

    /// Build a one-namespace metadata bag from `(namespace, [(key, value)])`.
    fn bag(namespace: &str, entries: &[(&str, Value)]) -> MetadataBag {
        let mut inner = Map::new();
        for (k, v) in entries {
            inner.insert((*k).to_string(), v.clone());
        }
        let mut bag = MetadataBag::new();
        bag.insert(namespace.to_string(), inner);
        bag
    }

    fn delta_meta(b: MetadataBag) -> ChatDelta {
        ChatDelta {
            refusal: None,
            fidelity: None,
            text: None,
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: None,
            usage: None,
            provider_metadata: Some(b),
            logprobs: None,
            assistant: None,
        }
    }

    // ── providerMetadata merge (port of stream-accumulator.test.ts) ─────────

    // ── snapshot_to_chat_response (port of stream-accumulator.test.ts) ──────

    #[test]
    fn spreads_provider_metadata_onto_synthesized_response() {
        let mut acc = StreamAccumulator::new();
        acc.accumulate(&ChatDelta {
            refusal: None,
            fidelity: None,
            text: Some("action items".into()),
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: None,
            usage: None,
            provider_metadata: None,
            logprobs: None,
            assistant: None,
        });
        acc.accumulate(&ChatDelta {
            refusal: None,
            fidelity: None,
            text: None,
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: Some(FinishReason::Stop),
            usage: Some(Usage {
                input_tokens: 11,
                output_tokens: 4,
                total_tokens: 15,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            }),
            provider_metadata: None,
            logprobs: None,
            assistant: None,
        });
        acc.accumulate(&delta_meta(bag(
            "fixture-provider",
            &[
                ("provider", json!("Anthropic")),
                ("native_finish_reason", json!("end_turn")),
                ("cost", json!(0.00021)),
            ],
        )));

        let response = snapshot_to_chat_response(acc.snapshot(), meta());
        let expected = bag(
            "fixture-provider",
            &[
                ("provider", json!("Anthropic")),
                ("native_finish_reason", json!("end_turn")),
                ("cost", json!(0.00021)),
            ],
        );
        assert_eq!(response.provider_metadata, Some(expected));
        assert_eq!(response.text, "action items");
        assert_eq!(response.finish_reason, FinishReason::Stop);
        assert_eq!(response.usage.total_tokens, 15);
    }

    // ── completed assistant turn ─────────────────────────────────────────────

    fn completed_turn(text: &str) -> AssistantMessage {
        AssistantMessage {
            refusal: None,
            content: text.into(),
            tool_calls: Some(vec![]),
            reasoning: None,
            reasoning_signature: None,
            replay: Some(json!({ "schemaVersion": 1, "assistantMessageId": "a", "items": [] })),
        }
    }

    #[test]
    fn does_not_make_an_unterminated_stream_appendable() {
        let mut acc = StreamAccumulator::new();
        acc.accumulate(&ChatDelta {
            text: Some("partial".into()),
            assistant: Some(completed_turn("partial")),
            ..ChatDelta::default()
        });
        let response = snapshot_to_chat_response(acc.snapshot(), meta());
        assert_eq!(response.assistant, None);
    }

    // ── defaults + text / reasoning / tool-call accumulation ────────────────

    #[test]
    fn defaults_finish_reason_stop_and_zero_usage() {
        let acc = StreamAccumulator::new();
        let response = snapshot_to_chat_response(acc.snapshot(), meta());
        assert_eq!(response.finish_reason, FinishReason::Stop);
        assert_eq!(response.usage.input_tokens, 0);
        assert_eq!(response.usage.output_tokens, 0);
        assert_eq!(response.usage.total_tokens, 0);
        assert_eq!(response.text, "");
        assert!(response.tool_calls.is_empty());
    }

    #[test]
    fn concatenates_text_and_reasoning() {
        let mut acc = StreamAccumulator::new();
        for (t, r) in [("He", "th"), ("llo", "ink")] {
            acc.accumulate(&ChatDelta {
                refusal: None,
                fidelity: None,
                text: Some(t.into()),
                reasoning: Some(r.into()),
                reasoning_signature: None,
                tool_call_delta: None,
                finish_reason: None,
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            });
        }
        let snap = acc.snapshot();
        assert_eq!(snap.text, "Hello");
        assert_eq!(snap.reasoning.as_deref(), Some("think"));
    }

    #[test]
    fn preserves_empty_reasoning_when_a_signature_arrives_without_text() {
        let mut acc = StreamAccumulator::new();
        acc.accumulate(&ChatDelta {
            reasoning_signature: Some("THOUGHT_SIG==".into()),
            ..ChatDelta::default()
        });
        let snap = acc.snapshot();
        assert_eq!(snap.reasoning.as_deref(), Some(""));
        assert_eq!(snap.reasoning_signature.as_deref(), Some("THOUGHT_SIG=="));
    }

    #[test]
    fn assembles_fragmented_tool_calls_in_index_order() {
        let mut acc = StreamAccumulator::new();
        // Two interleaved tool calls fragmented across deltas; the second appears
        // at a lower index than the first to prove ascending-index ordering.
        let frags = [
            ToolCallDelta {
                index: 1,
                id: Some("c1".into()),
                name: Some("alpha".into()),
                arguments_chunk: Some("{\"a\":".into()),
                signature: None,
            },
            ToolCallDelta {
                index: 0,
                id: Some("c0".into()),
                name: Some("beta".into()),
                arguments_chunk: Some("{\"b\":".into()),
                signature: None,
            },
            ToolCallDelta {
                index: 1,
                id: None,
                name: None,
                arguments_chunk: Some("1}".into()),
                signature: None,
            },
            ToolCallDelta {
                index: 0,
                id: None,
                name: None,
                arguments_chunk: Some("2}".into()),
                signature: None,
            },
        ];
        for f in frags {
            acc.accumulate(&ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: Some(f),
                finish_reason: None,
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            });
        }
        let snap = acc.snapshot();
        assert_eq!(snap.tool_calls.len(), 2);
        // index 0 first (ascending), then index 1.
        assert_eq!(snap.tool_calls[0].id, "c0");
        assert_eq!(snap.tool_calls[0].name, "beta");
        assert_eq!(snap.tool_calls[0].arguments, json!({ "b": 2 }));
        assert_eq!(snap.tool_calls[1].id, "c1");
        assert_eq!(snap.tool_calls[1].arguments, json!({ "a": 1 }));
    }

    // A signature on the (single-frame) identity delta folds onto the materialized
    // tool call — the Google streaming path, where the whole call arrives at once.
    #[test]
    fn folds_tool_call_signature_from_the_identity_delta() {
        let mut acc = StreamAccumulator::new();
        acc.accumulate(&ChatDelta {
            tool_call_delta: Some(ToolCallDelta {
                index: 0,
                id: Some("call_0".into()),
                name: Some("record_result".into()),
                arguments_chunk: None,
                signature: Some("STREAM_SIG==".into()),
            }),
            ..Default::default()
        });
        acc.accumulate(&ChatDelta {
            tool_call_delta: Some(ToolCallDelta {
                index: 0,
                id: None,
                name: None,
                arguments_chunk: Some("{\"v\":1}".into()),
                signature: None,
            }),
            ..Default::default()
        });
        let snap = acc.snapshot();
        assert_eq!(snap.tool_calls.len(), 1);
        assert_eq!(
            snap.tool_calls[0].signature.as_deref(),
            Some("STREAM_SIG==")
        );
        assert_eq!(snap.tool_calls[0].arguments, json!({ "v": 1 }));
    }

    #[test]
    fn last_write_wins_for_finish_reason_and_usage() {
        let mut acc = StreamAccumulator::new();
        acc.accumulate(&ChatDelta {
            refusal: None,
            fidelity: None,
            text: None,
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: Some(FinishReason::ToolCalls),
            usage: None,
            provider_metadata: None,
            logprobs: None,
            assistant: None,
        });
        acc.accumulate(&ChatDelta {
            refusal: None,
            fidelity: None,
            text: None,
            reasoning: None,
            reasoning_signature: None,
            tool_call_delta: None,
            finish_reason: Some(FinishReason::Stop),
            usage: None,
            provider_metadata: None,
            logprobs: None,
            assistant: None,
        });
        assert_eq!(acc.snapshot().finish_reason, Some(FinishReason::Stop));
    }
}
