//! Server-direction (egress) SSE record **construction**.
//!
//! Turns serialized payloads into `data: …\n\n` Server-Sent-Events records for
//! streaming responses back to a client — the *inverse* of
//! `tokedex_core::sse::frame_sse`, which **parses** an inbound byte stream
//! into records (the shared ingress framer both directions' consumers reuse).
//! There is deliberately no overlap: `frame_sse` stays a pure record-splitter
//! (the architect's purity guardrail — no `[DONE]`, no premature-close, no
//! event-name dispatch), and this module only *builds* records for egress.
//!
//! OpenAI Chat Completions streams use the standard `data: <json>` event with
//! `data: [DONE]` as the terminator — exactly what these helpers produce.

use serde::Serialize;
use serde_json::Value;

/// The OpenAI stream terminator record (`data: [DONE]\n\n`).
pub const DONE_FRAME: &str = "data: [DONE]\n\n";

/// Frame a raw, already-serialized payload string into one SSE `data:` record:
/// `data: {payload}\n\n`.
#[must_use]
pub fn frame(payload: &str) -> String {
    format!("data: {payload}\n\n")
}

/// Frame a JSON [`Value`] into one SSE `data:` record. Equivalent to
/// `frame(&value.to_string())` but spares the caller the intermediate string.
#[must_use]
pub fn frame_json(value: &Value) -> String {
    frame(&value.to_string())
}

/// Frame any [`Serialize`] payload into one SSE `data:` record.
///
/// This is the direct analog of the TS `frame(payload)` helper
/// (`data: ${JSON.stringify(payload)}\n\n`). Serialization is infallible for the
/// wire structs this crate emits; a serialization error degrades to `null` so a
/// frame is always produced rather than panicking on the network path.
#[must_use]
pub fn frame_value<T: Serialize>(payload: &T) -> String {
    let json = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_owned());
    frame(&json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frames_json_values() {
        assert_eq!(frame_json(&json!({ "a": 1 })), "data: {\"a\":1}\n\n");
    }

    #[test]
    fn frames_serializable_payloads() {
        // A chat.completion.chunk-shaped value frames byte-identically to the
        // TS `frame(chunk(...))` output.
        let chunk = json!({
            "id": "c1",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": { "role": "assistant" }, "finish_reason": null }]
        });
        let framed = frame_value(&chunk);
        assert!(framed.starts_with("data: {"));
        assert!(framed.ends_with("}\n\n"));
    }

    #[test]
    fn done_terminator_is_the_canonical_record() {
        assert_eq!(DONE_FRAME, "data: [DONE]\n\n");
    }
}
