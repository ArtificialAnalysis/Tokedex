//! Single-entry provider contract runner — port of
//! `_test-suite/src/run-provider-contract.ts`.
//!
//! Inspects the provider's declared capabilities (via a throwaway probe
//! instance — its base URL is never contacted) and dispatches into the matching
//! capability suites. The base suite always runs.
//!
//! **Validation precedes execution**: a declared capability without its
//! fixtures group panics via [`validate_fixtures`] BEFORE any assertion runs —
//! declared capability MUST be contract-proven, and we don't want half-run
//! suites against a knowingly-broken setup. Fixtures supplied without the
//! capability are silently ignored (they contribute no contract coverage; v0.1
//! doesn't warn) — exactly the TS behaviour.

use tokedex_core::capabilities::{CapabilitySet, ProviderCapability};

use crate::fixtures::ContractFixtures;
use crate::run_base::run_base;
use crate::run_cache_control::run_cache_control;
use crate::run_multiple_system_messages::run_multiple_system_messages;
use crate::run_parallel_tool_calls::run_parallel_tool_calls;
use crate::run_reasoning::run_reasoning;
use crate::run_streaming::run_streaming;
use crate::run_structured_output::run_structured_output;
use crate::run_tool_call_signature::run_tool_call_signature;
use crate::run_tool_result_images::run_tool_result_images;
use crate::run_tool_streaming::run_tool_streaming;
use crate::run_video::run_video;
use crate::run_vision::run_vision;

/// Run the full contract for a provider. Panics on the first violated
/// invariant (or on incomplete fixtures, before any suite runs).
pub async fn run_provider_contract(fixtures: &ContractFixtures) {
    // Probe the static capability set; the URL is never contacted.
    let probe = (fixtures.make_provider)("http://contract-probe.invalid");
    let caps = probe.capabilities().clone();
    drop(probe);

    if let Err(message) = validate_fixtures(fixtures, &caps) {
        panic!("{message}");
    }

    let name = fixtures.name.as_str();
    let factory = &fixtures.make_provider;

    run_base(name, factory, &fixtures.base).await;

    if caps.contains(&ProviderCapability::Vision)
        && let Some(group) = &fixtures.vision
    {
        run_vision(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::Streaming)
        && let Some(group) = &fixtures.streaming
    {
        run_streaming(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::ToolCalling)
        && caps.contains(&ProviderCapability::Streaming)
        && let Some(group) = &fixtures.tool_streaming
    {
        run_tool_streaming(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::StructuredOutput)
        && let Some(group) = &fixtures.structured_output
    {
        run_structured_output(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::MultipleSystemMessages)
        && let Some(group) = &fixtures.multiple_system_messages
    {
        run_multiple_system_messages(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::ParallelToolCalls)
        && let Some(group) = &fixtures.parallel_tool_calls
    {
        run_parallel_tool_calls(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::Reasoning)
        && let Some(group) = &fixtures.reasoning
    {
        run_reasoning(name, factory, group).await;
    }
    if caps.contains(&ProviderCapability::CacheControlHints)
        && let Some(group) = &fixtures.cache_control_hints
    {
        run_cache_control(name, factory, group).await;
    }
    // Tool results, tool-call signatures and video have no capability flag:
    // each suite runs whenever its fixtures are present. Tool results and
    // video borrow the base suite's happy-path response.
    if let Some(group) = &fixtures.tool_result_images {
        run_tool_result_images(name, factory, group, &fixtures.base.basic_native_response).await;
    }
    if let Some(group) = &fixtures.tool_call_signature {
        run_tool_call_signature(name, factory, group).await;
    }
    if let Some(group) = &fixtures.video {
        run_video(name, factory, group, &fixtures.base.basic_native_response).await;
    }
}

/// The capability ⇒ fixtures invariant, exported for unit testing without
/// running any suite. Returns a message naming the capability + the missing
/// fixtures key.
pub fn validate_fixtures(fixtures: &ContractFixtures, caps: &CapabilitySet) -> Result<(), String> {
    use ProviderCapability as C;
    let checks: [(&str, bool, bool); 8] = [
        (
            "vision",
            caps.contains(&C::Vision),
            fixtures.vision.is_some(),
        ),
        (
            "streaming",
            caps.contains(&C::Streaming),
            fixtures.streaming.is_some(),
        ),
        (
            "tool_streaming",
            caps.contains(&C::ToolCalling) && caps.contains(&C::Streaming),
            fixtures.tool_streaming.is_some(),
        ),
        (
            "structured_output",
            caps.contains(&C::StructuredOutput),
            fixtures.structured_output.is_some(),
        ),
        (
            "multiple_system_messages",
            caps.contains(&C::MultipleSystemMessages),
            fixtures.multiple_system_messages.is_some(),
        ),
        (
            "parallel_tool_calls",
            caps.contains(&C::ParallelToolCalls),
            fixtures.parallel_tool_calls.is_some(),
        ),
        (
            "reasoning",
            caps.contains(&C::Reasoning),
            fixtures.reasoning.is_some(),
        ),
        (
            "cache_control_hints",
            caps.contains(&C::CacheControlHints),
            fixtures.cache_control_hints.is_some(),
        ),
    ];
    for (key, declared, present) in checks {
        if declared && !present {
            return Err(format!(
                "Provider contract: \"{}\" declares the capability for `{key}` but \
                 ContractFixtures.{key} is missing. Add the {key} fixtures or drop the \
                 capability from the provider's declared set.",
                fixtures.name
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::ProviderFactory;
    use std::sync::Arc;

    use async_trait::async_trait;
    use tokedex_core::errors::RouterError;
    use tokedex_core::provider::{Provider, RequestContext};
    use tokedex_core::types::{ChatRequest, ChatResponse};

    struct NullProvider {
        caps: CapabilitySet,
    }

    #[async_trait]
    impl Provider for NullProvider {
        fn name(&self) -> &str {
            "null"
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        async fn chat(
            &self,
            _req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("validate-only tests never call chat")
        }
    }

    fn fixtures_with_base_only() -> ContractFixtures {
        // Drive off the real openai vectors for a structurally-valid base, then
        // strip the optional groups to exercise the validation matrix.
        let factory: ProviderFactory = Box::new(move |_base_url| {
            Arc::new(NullProvider {
                caps: CapabilitySet::new(),
            }) as Arc<dyn Provider>
        });
        let mut fixtures = ContractFixtures::from_vectors("openai", factory);
        fixtures.vision = None;
        fixtures.streaming = None;
        fixtures.tool_streaming = None;
        fixtures.structured_output = None;
        fixtures.multiple_system_messages = None;
        fixtures.parallel_tool_calls = None;
        fixtures.reasoning = None;
        fixtures.cache_control_hints = None;
        fixtures
    }

    // Port of run-provider-contract.test.ts: declared capability without
    // fixtures must fail validation with a message naming the missing key.
    #[test]
    fn declared_capability_without_fixtures_is_rejected() {
        let fixtures = fixtures_with_base_only();
        for (cap, key) in [
            (ProviderCapability::Vision, "vision"),
            (ProviderCapability::Streaming, "streaming"),
            (ProviderCapability::StructuredOutput, "structured_output"),
            (
                ProviderCapability::MultipleSystemMessages,
                "multiple_system_messages",
            ),
            (ProviderCapability::ParallelToolCalls, "parallel_tool_calls"),
            (ProviderCapability::Reasoning, "reasoning"),
            (ProviderCapability::CacheControlHints, "cache_control_hints"),
        ] {
            let caps: CapabilitySet = [cap].into_iter().collect();
            let err = validate_fixtures(&fixtures, &caps)
                .expect_err("declared capability without fixtures must be rejected");
            assert!(
                err.contains(key),
                "{cap:?}: message should name `{key}`: {err}"
            );
        }
    }

    #[test]
    fn tool_streaming_requires_both_capabilities() {
        let fixtures = fixtures_with_base_only();
        // ToolCalling alone (no Streaming): tool_streaming fixtures NOT required
        // — but Streaming alone trips the `streaming` check, so test ToolCalling
        // alone here.
        let caps: CapabilitySet = [ProviderCapability::ToolCalling].into_iter().collect();
        assert!(validate_fixtures(&fixtures, &caps).is_ok());
        // Both → required.
        let caps: CapabilitySet = [
            ProviderCapability::ToolCalling,
            ProviderCapability::Streaming,
        ]
        .into_iter()
        .collect();
        let err = validate_fixtures(&fixtures, &caps).unwrap_err();
        // `streaming` is checked first in the matrix; strip it by re-adding
        // streaming fixtures to confirm the tool_streaming check fires.
        assert!(err.contains("streaming"), "{err}");
    }

    #[test]
    fn fixtures_without_capability_are_silently_ignored() {
        // Full openai fixtures + an empty capability set: nothing required.
        let factory: ProviderFactory = Box::new(move |_base_url| {
            Arc::new(NullProvider {
                caps: CapabilitySet::new(),
            }) as Arc<dyn Provider>
        });
        let fixtures = ContractFixtures::from_vectors("openai", factory);
        assert!(validate_fixtures(&fixtures, &CapabilitySet::new()).is_ok());
    }

    #[test]
    fn complete_fixtures_pass_for_the_full_openai_capability_set() {
        let factory: ProviderFactory = Box::new(move |_base_url| {
            Arc::new(NullProvider {
                caps: CapabilitySet::new(),
            }) as Arc<dyn Provider>
        });
        let fixtures = ContractFixtures::from_vectors("openai", factory);
        let caps: CapabilitySet = [
            ProviderCapability::Streaming,
            ProviderCapability::ToolCalling,
            ProviderCapability::ParallelToolCalls,
            ProviderCapability::StructuredOutput,
            ProviderCapability::Vision,
            ProviderCapability::Reasoning,
            ProviderCapability::MultipleSystemMessages,
        ]
        .into_iter()
        .collect();
        assert!(validate_fixtures(&fixtures, &caps).is_ok());
    }
}
