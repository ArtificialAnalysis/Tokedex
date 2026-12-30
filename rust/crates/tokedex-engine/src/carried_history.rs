//! What a past turn holds that a member of a Group can't be sent back: a call to a tool the member
//! doesn't take, a cache mark, reasoning only its own provider reads. Best effort sends the
//! conversation without it and says so. The TypeScript reference is
//! `engine/src/admission/slice-view.ts`, `carried-history.ts` and `replay-state.ts`.
use crate::continuation::replay_state_kinds;
use crate::engine::CompiledEngine;
use crate::error::{EngineError, config};
use crate::routing::Target;
use serde_json::Value;
use std::collections::BTreeSet;
use tokedex_codecs::canonical::{
    chat_reasoning_replay, encrypted_reasoning_requested, remove_cache_breakpoints,
};
use tokedex_codecs::conversation_details::{self, conversation_as_text, namespaced_calls};
use tokedex_core::ir::{FidelityDegradation, FidelityDegradationAction};

/// The Group's reviewed permission for a loss of its history.
fn permission<'a>(slice: &'a Value, request: &Value, feature: &str) -> Option<&'a Value> {
    if request["fidelity"] != "best_effort" {
        return None;
    }
    slice["fidelityAdmission"]["degradationDecisions"]
        .as_array()?
        .iter()
        .find(|decision| decision["when"]["semanticFeatureId"] == feature)
}

fn loss(
    decision: &Value,
    related_paths: Option<Vec<String>>,
    (feature, source): (&str, &str),
    reason: &str,
) -> Result<FidelityDegradation, EngineError> {
    let field = |value: &Value| {
        value
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| config("compiled degradation is incomplete"))
    };
    let action = serde_json::from_value::<FidelityDegradationAction>(decision["action"].clone())
        .map_err(|_| config("compiled degradation has no known action"))?;
    Ok(FidelityDegradation {
        reasoning: None,
        code: field(&decision["resultContract"]["reportCode"])?,
        path: field(&decision["when"]["canonicalPath"])?,
        related_paths,
        feature: feature.into(),
        action,
        source: source.into(),
        target: Some("provider_default".into()),
        reason: reason.into(),
        provider_profile_id: None,
    })
}

fn cache_controls(request: &Value) -> bool {
    let cache = &request["promptCache"];
    !cache["mode"].is_null() || !cache["ttl"].is_null()
}

const CACHE_MARK: &str = "advisory.prompt-cache-breakpoint";

/// Whether the codec can be left to place a conversation's cache marks: Messages has the same
/// mark, and best effort may leave one out.
pub(super) fn codec_takes_cache_marks(slice: &Value, decisions: &[Value], request: &Value) -> bool {
    let approved = || {
        request["fidelity"] == "best_effort"
            && decisions
                .iter()
                .any(|decision| decision["when"]["semanticFeatureId"] == CACHE_MARK)
    };
    !cache_controls(request) && (slice["providerDialectId"] == "anthropic.messages" || approved())
}

/// The history a request can't keep, and the report of each kind of it.
#[derive(Default)]
pub(super) struct TakenAsText {
    related_paths: Vec<String>,
}

impl TakenAsText {
    pub(super) fn is_empty(&self) -> bool {
        self.related_paths.is_empty()
    }

    fn add(&mut self, paths: Vec<String>) {
        for path in paths {
            if !self.related_paths.contains(&path) {
                self.related_paths.push(path);
            }
        }
    }

    pub(super) fn loss(self, slice: &Value) -> Result<Option<FidelityDegradation>, EngineError> {
        if self.is_empty() {
            return Ok(None);
        }
        let decision = slice["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|decision| {
                decision["when"]["semanticFeatureId"] == conversation_details::SEMANTIC_FEATURE
            })
            .ok_or_else(|| config("the Group approves no conversation detail loss"))?;
        loss(
            decision,
            Some(self.related_paths),
            (conversation_details::NAME, conversation_details::FEATURE),
            "This model takes no such tool, so its earlier calls and results are sent as ordinary text.",
        )
        .map(Some)
    }
}

fn declares(request: &Value, kinds: &[&str]) -> bool {
    request["tools"].as_array().is_some_and(|tools| {
        tools.iter().any(|tool| {
            tool["type"]
                .as_str()
                .is_some_and(|kind| kinds.contains(&kind))
        })
    })
}

impl CompiledEngine {
    /// Every capability the member's own bindings name, whatever the Group's other members take.
    fn member_capabilities(&self, target: &Target, slice: &Value) -> BTreeSet<&str> {
        let bindings = |operation: &'_ Value| -> BTreeSet<String> {
            operation["effectiveBehaviorBindings"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|binding| Some(binding["behaviorContractId"].as_str()?.to_owned()))
                .collect()
        };
        let mut bound = bindings(slice);
        if target.custom.is_none() {
            let own = target.deployment["operations"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|operation| operation["operationId"] == slice["operationId"])
                .map(bindings)
                .unwrap_or_default();
            bound.retain(|contract| own.contains(contract));
        }
        let mut admitted: BTreeSet<_> =
            self.inner.catalogue.registries()["behaviorContract"]["behaviorContracts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|definition| {
                    definition["behaviorContractId"]
                        .as_str()
                        .is_some_and(|contract| bound.contains(contract))
                })
                .filter_map(|definition| definition["capabilityId"].as_str())
                .collect();
        // A custom model's Group lists what it takes without a binding for each.
        if target.custom.is_some() {
            admitted.insert("tools.function-roundtrip");
            if target.group["capabilities"]
                .as_array()
                .is_some_and(|listed| listed.iter().any(|id| id == "tools.custom-roundtrip"))
            {
                admitted.insert("tools.custom-roundtrip");
            }
        }
        admitted
    }

    /// Takes a past search as text where the member can't replay one and this turn declares none.
    pub(super) fn searches_as_text(
        &self,
        request: &mut Value,
        target: &Target,
        slice: &Value,
        taken: &mut TakenAsText,
    ) {
        if permission(slice, request, conversation_details::SEMANTIC_FEATURE).is_none()
            || declares(request, &["web_search", "web_search_preview"])
            || !request["input"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["type"] == "web_search_call"))
        {
            return;
        }
        let admitted = self.member_capabilities(target, slice);
        if admitted.contains("tools.web-search")
            || admitted.contains("tools.cached-web-search")
                && target.group["clientDialectId"] == slice["providerDialectId"]
        {
            return;
        }
        taken.add(conversation_as_text(request, |item| {
            item["type"] == "web_search_call"
        }));
    }

    /// Takes a past tool call as text where the member admits no such tool and this turn declares
    /// none. A tool the caller still offers is never left out, so a request that declares one
    /// keeps its calls and is refused.
    pub(super) fn calls_as_text(
        &self,
        request: &mut Value,
        target: &Target,
        slice: &Value,
        unapproved_custom: bool,
        taken: &mut TakenAsText,
    ) {
        if permission(slice, request, conversation_details::SEMANTIC_FEATURE).is_none()
            || !["instructions", "input"].iter().any(|field| {
                request[*field]
                    .as_array()
                    .is_some_and(|items| items.iter().any(conversation_details::is_tool_item))
            })
        {
            return;
        }
        let admitted = self.member_capabilities(target, slice);
        let functions =
            !admitted.contains("tools.function-roundtrip") && !declares(request, &["function"]);
        let custom = !declares(request, &["custom"])
            && (unapproved_custom || !admitted.contains("tools.custom-roundtrip"));
        let namespaced = if declares(request, &["namespace"]) {
            BTreeSet::new()
        } else {
            namespaced_calls(request)
        };
        taken.add(conversation_as_text(request, |item| {
            if !conversation_details::is_tool_item(item) {
                return false;
            }
            let is_custom = item["type"]
                .as_str()
                .is_some_and(|kind| kind.starts_with("custom_"));
            let namespace = if is_custom {
                "tools.namespaced-custom-roundtrip"
            } else {
                "tools.namespace"
            };
            item["callId"]
                .as_str()
                .is_some_and(|id| namespaced.contains(id))
                && !admitted.contains(namespace)
                || if is_custom { custom } else { functions }
        }));
    }

    /// Takes out the cache marks and controls of the Responses API for a model that has neither.
    pub(super) fn take_unread_cache_controls(
        &self,
        request: &mut Value,
        target: &Target,
        slice: &Value,
    ) -> Result<Option<FidelityDegradation>, EngineError> {
        let Some(decision) = permission(slice, request, CACHE_MARK) else {
            return Ok(None);
        };
        if !cache_controls(request)
            || self
                .member_capabilities(target, slice)
                .contains("conversation.explicit-cache-breakpoints")
        {
            return Ok(None);
        }
        remove_cache_breakpoints(request);
        let cache = request["promptCache"]
            .as_object_mut()
            .expect("cache controls");
        cache.remove("mode");
        cache.remove("ttl");
        if cache.is_empty() {
            request
                .as_object_mut()
                .expect("canonical request")
                .remove("promptCache");
        }
        loss(
            decision,
            None,
            ("prompt-cache breakpoint", "prompt_cache.breakpoint"),
            "This model takes no cache breakpoint, so every breakpoint is dropped and the provider caches as it would without one.",
        )
        .map(Some)
    }

    /// The positions of the reasoning items whose state no binding of this member admits back,
    /// whoever signed them.
    pub(super) fn unread_reasoning(
        &self,
        request: &Value,
        target: &Target,
        slice: &Value,
    ) -> BTreeSet<usize> {
        let items = request["input"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if !items.iter().any(|item| item["type"] == "reasoning") {
            return BTreeSet::new();
        }
        let admitted = self.member_capabilities(target, slice);
        let dialect = slice["providerDialectId"].as_str().unwrap_or_default();
        let include_requested = encrypted_reasoning_requested(request);
        // The projection already omits a Chat caller's own echo, and says so.
        let echoed = request["extensions"]["tokedex.chat-public"]["unsignedReasoningEcho"] == true;
        // A signature is replayed for the calls it precedes as well as for itself.
        let calls = items.iter().any(|item| item["type"] == "function_call");
        let unread = |item: &Value| {
            if item["type"] != "reasoning" {
                return false;
            }
            let kinds = replay_state_kinds(item);
            if dialect == "bedrock.converse" && kinds.is_empty() {
                return !echoed;
            }
            let encrypted = item["encryptedContent"]
                .as_str()
                .is_some_and(|value| !value.is_empty());
            let summary = item["summary"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|part| part["text"].as_str().is_some_and(|text| !text.is_empty()))
            });
            // Only these two take a summary with nothing beside it.
            if summary
                && item["content"].as_array().is_none_or(Vec::is_empty)
                && item["encryptedContent"].is_null()
                && kinds.is_empty()
                && !matches!(dialect, "openai.responses" | "cohere.chat")
            {
                return true;
            }
            // A custom model's codec answers for the state it was sent.
            if target.custom.is_some() {
                return false;
            }
            let states = item["providerState"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            let holds = |kinds: &[&str], field: &str| {
                states.iter().any(|state| {
                    state["type"]
                        .as_str()
                        .is_some_and(|kind| kinds.contains(&kind))
                        && state[field].is_string()
                })
            };
            let signed = holds(
                &[
                    "anthropic.thinking",
                    "minimax.thinking",
                    "bedrock.reasoning",
                ],
                "signature",
            );
            let provider = if dialect == "openai.chat-completions" {
                encrypted && chat_reasoning_replay(item, include_requested).is_none()
            } else {
                encrypted || states.iter().any(|state| state["type"] == "xai.reasoning")
            };
            [
                ("reasoning.signed-state", signed),
                (
                    "reasoning.redacted-state",
                    holds(
                        &["anthropic.redacted_thinking", "bedrock.redacted_reasoning"],
                        "data",
                    ),
                ),
                ("continuation.signed-tool-state", signed && calls),
                ("continuation.provider-state", provider),
            ]
            .iter()
            .any(|(capability, needed)| *needed && !admitted.contains(capability))
        };
        items
            .iter()
            .enumerate()
            .filter(|(_, item)| unread(item))
            .map(|(index, _)| index)
            .collect()
    }

    /// Whether the member takes back a call signed by Google.
    pub(super) fn reads_call_signatures(&self, target: &Target, slice: &Value) -> bool {
        target.custom.is_some()
            || self
                .member_capabilities(target, slice)
                .contains("continuation.signed-tool-state")
    }
}
