//! Public wire omissions disclosed by the serving attempt, separate from request admission.
use crate::config::ServedEvent;
use crate::engine::CompiledEngine;
use crate::routing::Target;
use serde_json::{Value, json};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    CanonicalResponse, CanonicalStreamEvent, Fidelity, FidelityDecision, FidelityDegradation,
    FidelityDegradationAction, FidelityPolicy, ModelStreamEvent, OutputItem, OutputItemKind,
    Presence, ProviderReplayState, StreamEvent,
};

const ECHO: &str = "provider.degradation.chat.reasoning_echo_omitted";
const CIPHERTEXT: &str = "provider.degradation.response.encrypted_reasoning_omitted";
const SIGNATURE: &str = "provider.degradation.anthropic.thinking_signature_omitted";
const REDACTED: &str = "provider.degradation.anthropic.redacted_thinking_omitted";

pub(super) fn reviews_echo_omission(group: &Value) -> bool {
    group["projectionContract"]["requestInputOmissions"]
        .as_array()
        .is_some_and(|values| {
            values
                .iter()
                .any(|value| value == "chat.unsigned-reasoning-echo")
        })
}

/// The xAI domain replays a replayable echo, and any echo its projection cannot omit.
pub(super) fn replays_reasoning_echo(group: &Value, slice: &Value, replayable: bool) -> bool {
    slice["continuationDomainId"] == "xai.responses.conversation"
        && (replayable || !reviews_echo_omission(group))
}

pub(super) fn omits_reasoning_echo(group: &Value, slice: &Value, request: &Value) -> bool {
    let ingress = request.pointer("/extensions/tokedex.chat-public");
    group["clientDialectId"] == "openai.chat-completions"
        && slice["providerDialectId"] != "openai.chat-completions"
        && ingress.and_then(|ingress| ingress.get("unsignedReasoningEcho"))
            == Some(&Value::Bool(true))
        && reviews_echo_omission(group)
        && !replays_reasoning_echo(
            group,
            slice,
            ingress.and_then(|ingress| ingress.get("replayable")) == Some(&Value::Bool(true)),
        )
}

pub(super) struct ResponseProjection {
    ciphertext: bool,
    signature: bool,
    redacted: bool,
    losses: Vec<FidelityDegradation>,
}

impl ResponseProjection {
    pub(super) fn new(
        engine: &CompiledEngine,
        target: &Target,
        native_public: bool,
        request: &Value,
        policy: FidelityPolicy,
    ) -> Self {
        let root = match target.fallback_path.first() {
            None => Some(&target.group),
            Some((id, _)) => engine.inner.catalogue.compiled()["deploymentGroups"]
                .as_array()
                .and_then(|groups| groups.iter().find(|group| group["groupId"] == *id)),
        };
        let applies = |kind: &str| {
            native_public
                && root
                    .and_then(|group| {
                        group["projectionContract"]["responseOutputOmissions"].as_array()
                    })
                    .is_some_and(|rules| {
                        rules.iter().any(|rule| {
                            rule["kind"] == kind
                                && target.slice().is_ok_and(|slice| {
                                    rule["providerDialectId"] == slice["providerDialectId"]
                                })
                        })
                    })
        };
        let mut view = Self {
            ciphertext: applies("encrypted-reasoning"),
            signature: applies("anthropic-thinking-signature"),
            // Best effort only: under strict the state stays and the Chat encoder refuses it.
            redacted: policy == FidelityPolicy::BestEffort
                && applies("anthropic-redacted-thinking"),
            losses: Vec::new(),
        };
        if native_public
            && target
                .slice()
                .is_ok_and(|slice| omits_reasoning_echo(&target.group, slice, request))
        {
            view.record(ECHO, "$.messages", "unsigned assistant reasoning echo", "chat.unsigned-reasoning-echo", None,
                "The Chat history carries plain reasoning text without the state needed to replay it on this target; the assistant answer is retained and its unsigned reasoning echo is omitted.");
        }
        view
    }
    pub(super) fn projects_output(&self) -> bool {
        self.ciphertext || self.signature || self.redacted
    }
    fn record(
        &mut self,
        code: &str,
        path: &str,
        feature: &str,
        source: &str,
        target: Option<&str>,
        reason: &str,
    ) {
        if !self.losses.iter().any(|loss| loss.code == code) {
            self.losses.push(FidelityDegradation {
                reasoning: None,
                code: code.into(),
                path: path.into(),
                feature: feature.into(),
                source: source.into(),
                action: FidelityDegradationAction::Omit,
                target: target.map(str::to_owned),
                reason: reason.into(),
                related_paths: None,
                provider_profile_id: None,
            });
        }
    }
    fn observe_signature(&mut self, signature: &str) {
        if !signature.is_empty() {
            self.record(SIGNATURE, "$.reasoning", "Anthropic thinking signature", "anthropic.thinking", None,
                "Chat has no carrier for the signature on Anthropic thinking; visible thinking and summaries are preserved without signed replay state.");
        }
    }
    fn observe_redacted(&mut self, data: &str) {
        if !data.is_empty() {
            self.record(REDACTED, "$.reasoning", "Anthropic redacted thinking", "anthropic.redacted_thinking", None,
                "Chat has no carrier for redacted Anthropic thinking; the answer is returned without it and without its replay state.");
        }
    }
    fn item(&mut self, item: &mut OutputItem) {
        let OutputItemKind::Reasoning(reasoning) = &mut item.item else {
            return;
        };
        if self.ciphertext
            && matches!(std::mem::take(&mut reasoning.encrypted_content), Presence::Value(ciphertext) if !ciphertext.is_empty())
        {
            self.record(CIPHERTEXT, "$.output[*].encryptedContent", "encrypted Responses reasoning", "reasoning.encryptedContent",
                Some("public_response_without_encrypted_reasoning"), concat!("The public Chat or Messages response omits encrypted Responses reasoning; ",
                "visible reasoning and summaries are preserved. No lossless replay custody is provided."));
        }
        if self.signature
            && let Some([ProviderReplayState::AnthropicThinking { signature }]) =
                &reasoning.provider_state
        {
            self.observe_signature(signature);
            reasoning.provider_state = None;
        }
        if self.redacted
            && let Some([ProviderReplayState::AnthropicRedactedThinking { data }]) =
                &reasoning.provider_state
        {
            self.observe_redacted(data);
            reasoning.provider_state = None;
        }
    }
    pub(super) fn response(&mut self, response: &mut CanonicalResponse) {
        if self.projects_output() {
            for item in &mut response.output {
                self.item(item);
            }
        }
    }
    /// False for a replay-state event whose entire payload the public projection omits.
    pub(super) fn event(&mut self, event: &mut CanonicalStreamEvent) -> bool {
        if self.projects_output() {
            match &mut event.event {
                StreamEvent::OutputItemAdded(e) | StreamEvent::OutputItemDone(e) => {
                    self.item(&mut e.item)
                }
                StreamEvent::ResponseCreated(e)
                | StreamEvent::ResponseQueued(e)
                | StreamEvent::ResponseInProgress(e)
                | StreamEvent::ResponseCompleted(e)
                | StreamEvent::ResponseFailed(e)
                | StreamEvent::ResponseIncomplete(e) => self.response(&mut e.response),
                StreamEvent::ProviderReplayStateAdded(e) => match &e.state {
                    ProviderReplayState::AnthropicThinking { signature } if self.signature => {
                        self.observe_signature(signature);
                        return false;
                    }
                    ProviderReplayState::AnthropicRedactedThinking { data } if self.redacted => {
                        self.observe_redacted(data);
                        return false;
                    }
                    _ => {}
                },
                _ => {}
            }
        }
        true
    }
    pub(super) fn served(
        &mut self,
        mut event: CanonicalStreamEvent,
        admitted: &FidelityDecision,
    ) -> Option<ModelStreamEvent> {
        self.event(&mut event).then(|| {
            ServedEvent {
                event,
                fidelity: self.decision(admitted.clone()),
            }
            .into()
        })
    }
    pub(super) fn decision(&self, mut report: FidelityDecision) -> FidelityDecision {
        if !self.losses.is_empty() {
            report.fidelity = Fidelity::LossyTransform;
            for loss in &self.losses {
                if !report
                    .degradations
                    .iter()
                    .any(|existing| existing.code == loss.code && existing.path == loss.path)
                {
                    report.degradations.push(loss.clone());
                }
            }
        }
        report
    }
    pub(super) fn error(&self, mut error: RouterError, admitted: &FidelityDecision) -> RouterError {
        if !self.losses.is_empty()
            && let RouterError::Provider { raw, .. } = &mut error
        {
            let body = raw.get_or_insert_with(|| Box::new(json!({})));
            if let Some(body) = body.as_object_mut() {
                body.insert(
                    "x-tokedex-fidelity-v1".into(),
                    json!(self.decision(admitted.clone())),
                );
            }
        }
        error
    }
}

/// Whether the public projection reports omitting caller-echoed or provider-returned state.
pub fn has_output_omission(report: &FidelityDecision) -> bool {
    report.degradations.iter().any(|loss| {
        matches!(
            (loss.code.as_str(), loss.path.as_str()),
            (CIPHERTEXT, "$.output[*].encryptedContent")
                | (SIGNATURE, "$.reasoning")
                | (REDACTED, "$.reasoning")
                | (ECHO, "$.messages")
        )
    })
}
