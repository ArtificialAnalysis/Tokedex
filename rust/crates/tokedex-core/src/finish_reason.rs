//! Canonical `FinishReason` — why generation stopped.
//!
//! Port of the `FinishReason` union in `core/src/types.ts`. Lives in its own
//! module (per ARCHITECTURE §4/§8) and is re-exported from [`crate::types`].
//! Codec-side native⇄canonical maps live in `tokedex-codecs::shared`; this
//! module owns only the canonical enum and small helpers shared across codecs.

use serde::{Deserialize, Serialize};

/// Why the model stopped generating. Wire values are `snake_case`, matching the
/// TypeScript union `'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error'`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    /// Natural stop (end turn / stop sequence).
    Stop,
    /// Truncated by the max-output-tokens budget.
    Length,
    /// The model emitted tool calls and yielded for execution.
    ToolCalls,
    /// Output was blocked/filtered by a content policy.
    ContentFilter,
    /// A provider-side error terminated generation.
    Error,
}

impl FinishReason {
    /// The canonical wire string for this reason (`"tool_calls"`, …).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            FinishReason::Stop => "stop",
            FinishReason::Length => "length",
            FinishReason::ToolCalls => "tool_calls",
            FinishReason::ContentFilter => "content_filter",
            FinishReason::Error => "error",
        }
    }
}

impl std::fmt::Display for FinishReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_to_snake_case_wire_strings() {
        assert_eq!(
            serde_json::to_value(FinishReason::Stop).unwrap(),
            json!("stop")
        );
        assert_eq!(
            serde_json::to_value(FinishReason::ToolCalls).unwrap(),
            json!("tool_calls")
        );
        assert_eq!(
            serde_json::to_value(FinishReason::ContentFilter).unwrap(),
            json!("content_filter")
        );
    }

    #[test]
    fn round_trips_every_variant() {
        for reason in [
            FinishReason::Stop,
            FinishReason::Length,
            FinishReason::ToolCalls,
            FinishReason::ContentFilter,
            FinishReason::Error,
        ] {
            let wire = serde_json::to_string(&reason).unwrap();
            let back: FinishReason = serde_json::from_str(&wire).unwrap();
            assert_eq!(reason, back);
            assert_eq!(format!("\"{}\"", reason.as_str()), wire);
        }
    }
}
