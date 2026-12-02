//! Provider capability registry.
//!
//! Port of `core/src/provider-utils/capabilities.ts`. TypeScript encodes a
//! type-level map (`CapabilityRequirements`) that links each capability to the
//! strategy method it requires, enforcing "declared ⇒ method present" at compile
//! time. Rust can't replicate that map cheaply, so the capability set is a plain
//! `enum`; the "declared-but-missing-method" invariant moves to a runtime
//! backstop in `create_router` (see ARCHITECTURE §4) covered by a contract test.
//!
//! Wire form is `camelCase`, exactly matching the TypeScript
//! `ProviderCapability` union keys (`streaming`, `cacheControlHints`, …).

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

/// A capability a provider may declare. `#[non_exhaustive]` so adding a
/// capability in a later release is not a breaking change for downstream
/// `match`es.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderCapability {
    // ── method-bearing capabilities ─────────────────────────────────────
    /// `stream()` — incremental delta streaming.
    Streaming,
    /// `apply_cache_breakpoints()` — inject provider cache hints.
    CacheControlHints,
    /// `recover_from_context_overflow()` — retry after trimming context.
    ContextRecovery,
    /// `estimate_input_tokens()` — local token estimation.
    TokenEstimation,
    /// `patch_empty_content()` — repair empty-content messages.
    EmptyContentPatching,
    /// `map_reasoning_effort()` — translate the canonical effort knob.
    ReasoningEffortMap,

    // ── declarative-only capabilities (just a flag) ─────────────────────
    /// Function/tool calling.
    ToolCalling,
    /// JSON-schema-constrained structured output.
    StructuredOutput,
    /// Image inputs.
    Vision,
    /// Audio inputs.
    AudioInput,
    /// Token log-probabilities.
    Logprobs,
    /// Reasoning / thinking output.
    Reasoning,
    /// Multiple tool calls in a single turn.
    ParallelToolCalls,
    /// More than one system message.
    MultipleSystemMessages,
}

impl ProviderCapability {
    /// `true` if declaring this capability requires the provider to implement a
    /// corresponding strategy method (the set checked by the `create_router`
    /// backstop). Mirrors `MethodBearingCapability` in the TypeScript.
    #[must_use]
    pub const fn is_method_bearing(self) -> bool {
        matches!(
            self,
            ProviderCapability::Streaming
                | ProviderCapability::CacheControlHints
                | ProviderCapability::ContextRecovery
                | ProviderCapability::TokenEstimation
                | ProviderCapability::EmptyContentPatching
                | ProviderCapability::ReasoningEffortMap
        )
    }

    /// The camelCase wire key (`streaming`, `toolCalling`, …) — same vocabulary
    /// as serde's `rename_all = "camelCase"` for this enum.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            ProviderCapability::Streaming => "streaming",
            ProviderCapability::CacheControlHints => "cacheControlHints",
            ProviderCapability::ContextRecovery => "contextRecovery",
            ProviderCapability::TokenEstimation => "tokenEstimation",
            ProviderCapability::EmptyContentPatching => "emptyContentPatching",
            ProviderCapability::ReasoningEffortMap => "reasoningEffortMap",
            ProviderCapability::ToolCalling => "toolCalling",
            ProviderCapability::StructuredOutput => "structuredOutput",
            ProviderCapability::Vision => "vision",
            ProviderCapability::AudioInput => "audioInput",
            ProviderCapability::Logprobs => "logprobs",
            ProviderCapability::Reasoning => "reasoning",
            ProviderCapability::ParallelToolCalls => "parallelToolCalls",
            ProviderCapability::MultipleSystemMessages => "multipleSystemMessages",
        }
    }
}

impl std::fmt::Display for ProviderCapability {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The set of capabilities a provider declares.
pub type CapabilitySet = HashSet<ProviderCapability>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_to_camel_case_wire_keys() {
        assert_eq!(
            serde_json::to_value(ProviderCapability::Streaming).unwrap(),
            json!("streaming")
        );
        assert_eq!(
            serde_json::to_value(ProviderCapability::CacheControlHints).unwrap(),
            json!("cacheControlHints")
        );
        assert_eq!(
            serde_json::to_value(ProviderCapability::MultipleSystemMessages).unwrap(),
            json!("multipleSystemMessages")
        );
        assert_eq!(
            serde_json::to_value(ProviderCapability::ReasoningEffortMap).unwrap(),
            json!("reasoningEffortMap")
        );
    }

    #[test]
    fn as_str_matches_serde_wire_keys() {
        for cap in [
            ProviderCapability::Streaming,
            ProviderCapability::CacheControlHints,
            ProviderCapability::ContextRecovery,
            ProviderCapability::TokenEstimation,
            ProviderCapability::EmptyContentPatching,
            ProviderCapability::ReasoningEffortMap,
            ProviderCapability::ToolCalling,
            ProviderCapability::StructuredOutput,
            ProviderCapability::Vision,
            ProviderCapability::AudioInput,
            ProviderCapability::Logprobs,
            ProviderCapability::Reasoning,
            ProviderCapability::ParallelToolCalls,
            ProviderCapability::MultipleSystemMessages,
        ] {
            let wire = serde_json::to_value(cap).unwrap();
            assert_eq!(wire.as_str().unwrap(), cap.as_str(), "{cap:?}");
            assert_eq!(cap.to_string(), cap.as_str());
        }
    }

    #[test]
    fn method_bearing_set_matches_typescript() {
        // The six method-bearing caps from `CapabilityRequirements`.
        for cap in [
            ProviderCapability::Streaming,
            ProviderCapability::CacheControlHints,
            ProviderCapability::ContextRecovery,
            ProviderCapability::TokenEstimation,
            ProviderCapability::EmptyContentPatching,
            ProviderCapability::ReasoningEffortMap,
        ] {
            assert!(cap.is_method_bearing(), "{cap:?} should be method-bearing");
        }
        // Declarative-only caps are not method-bearing.
        for cap in [
            ProviderCapability::ToolCalling,
            ProviderCapability::StructuredOutput,
            ProviderCapability::Vision,
            ProviderCapability::AudioInput,
            ProviderCapability::Logprobs,
            ProviderCapability::Reasoning,
            ProviderCapability::ParallelToolCalls,
            ProviderCapability::MultipleSystemMessages,
        ] {
            assert!(
                !cap.is_method_bearing(),
                "{cap:?} should be declarative-only"
            );
        }
    }
}
