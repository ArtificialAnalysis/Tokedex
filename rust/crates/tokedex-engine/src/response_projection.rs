//! Public wire omissions disclosed by the serving attempt, separate from request admission.
use crate::answer_report::AnswerReport;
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

pub(super) const ECHO: &str = "provider.degradation.chat.reasoning_echo_omitted";
pub(super) const ECHO_FEATURE: &str = "unsigned assistant reasoning echo";
pub(super) const ECHO_REASON: &str = "The Chat history carries plain reasoning text without the state needed to replay it on this target; the assistant answer is retained and its unsigned reasoning echo is omitted.";
const CIPHERTEXT: &str = "provider.degradation.response.encrypted_reasoning_omitted";
const SIGNATURE: &str = "provider.degradation.anthropic.thinking_signature_omitted";
const REDACTED: &str = "provider.degradation.anthropic.redacted_thinking_omitted";
const BLOCK_ORDER: &str = "provider.degradation.chat.block_order_changed";

/// The order a buffered Chat message implies. A hosted search has no place of its own.
fn chat_place(item: &OutputItem) -> Option<u8> {
    match &item.item {
        OutputItemKind::WebSearchCall(_) | OutputItemKind::Reasoning(_) => Some(0),
        OutputItemKind::Message(_) => Some(1),
        OutputItemKind::FunctionCall(_) | OutputItemKind::CustomToolCall(_) => Some(2),
        _ => None,
    }
}

/// Whether a buffered reply's items need moving into the order a Chat message implies, and can be.
/// Reasoning that still holds state must return to the provider where it was, so it is left for the
/// Chat encoder to refuse.
fn needs_chat_order(output: &[OutputItem]) -> bool {
    let mut latest = 0;
    let mut moved = false;
    for item in output {
        let Some(place) = chat_place(item) else {
            return false;
        };
        if place < latest && !matches!(item.item, OutputItemKind::WebSearchCall(_)) {
            if let OutputItemKind::Reasoning(reasoning) = &item.item
                && (reasoning.provider_state.is_some() || !reasoning.encrypted_content.is_absent())
            {
                return false;
            }
            moved = true;
        }
        latest = latest.max(place);
    }
    moved
}

pub(super) fn reviews_echo_omission(group: &Value) -> bool {
    group["projectionContract"]["requestInputOmissions"]
        .as_array()
        .is_some_and(|values| {
            values
                .iter()
                .any(|value| value == "chat.unsigned-reasoning-echo")
        })
}

/// A Chat host's own encoder decides what becomes of a `reasoning_content` echo, and the xAI
/// domain replays one. Either is given a replayable echo, and any echo its projection cannot omit.
pub(super) fn replays_reasoning_echo(group: &Value, slice: &Value, replayable: bool) -> bool {
    (slice["providerDialectId"] == "openai.chat-completions"
        || slice["continuationDomainId"] == "xai.responses.conversation")
        && (replayable || !reviews_echo_omission(group))
}

/// A Chat member sends echoed `reasoning_content` back to its host; a member on another API can only leave it out.
pub(super) fn chat_member_keeps_echo(group: &Value, request: &Value) -> bool {
    let Some(ingress) = request.pointer("/extensions/tokedex.chat-public") else {
        return false;
    };
    ingress["unsignedReasoningEcho"] == true
        && ingress["replayable"] == true
        && group["operations"].as_array().is_some_and(|slices| {
            slices
                .iter()
                .any(|slice| slice["providerDialectId"] == "openai.chat-completions")
        })
}

pub(super) fn omits_reasoning_echo(group: &Value, slice: &Value, request: &Value) -> bool {
    let ingress = request.pointer("/extensions/tokedex.chat-public");
    group["clientDialectId"] == "openai.chat-completions"
        && ingress.and_then(|ingress| ingress.get("unsignedReasoningEcho"))
            == Some(&Value::Bool(true))
        && reviews_echo_omission(group)
        && !replays_reasoning_echo(
            group,
            slice,
            ingress.and_then(|ingress| ingress.get("replayable")) == Some(&Value::Bool(true)),
        )
}

impl CompiledEngine {
    /// [`omits_reasoning_echo`] for the request as its caller wrote it, whose carried reasoning
    /// can leave as an echo too.
    fn omits_reasoning_echo(&self, target: &Target, request: &Value) -> bool {
        let Ok(slice) = target.slice() else {
            return false;
        };
        let carried = request["input"].as_array().is_some_and(|input| {
            input
                .iter()
                .any(|item| item["extensions"]["tokedex.reasoning-origin"].is_object())
        });
        if !carried {
            return omits_reasoning_echo(&target.group, slice, request);
        }
        let mut history = json!({
            "extensions": request["extensions"], "input": request["input"],
        });
        let operation = target.deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|operation| operation["operationId"] == slice["operationId"])
            .unwrap_or(&Value::Null);
        self.gate_carried_reasoning(&mut history, target, slice, operation);
        omits_reasoning_echo(&target.group, slice, &history)
    }
}

impl Target {
    pub(super) fn messages_origin(&self) -> Option<Value> {
        let slice = self.slice().ok()?;
        if self.group["clientDialectId"] != "anthropic.messages"
            || slice["providerDialectId"] != "anthropic.messages"
        {
            return None;
        }
        let domain = &slice["continuationDomainId"];
        let custom = self.custom.is_some();
        if !custom
            && (domain == "anthropic.messages.conversation"
                || domain == "minimax.messages.conversation")
        {
            return None;
        }
        Some(
            json!({"provider":self.deployment["providerId"],"continuationDomain":if custom{json!("custom.messages")}else{domain.clone()},"model":if custom{&self.deployment["upstreamModelId"]}else{&self.group["canonicalModelId"]}}),
        )
    }
}

pub(super) struct ResponseProjection {
    messages_origin: Option<Value>,
    ciphertext: bool,
    signature: bool,
    redacted: bool,
    block_order: bool,
    losses: Vec<FidelityDegradation>,
    /// What was unusual about the answer itself.
    answer: AnswerReport,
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
            messages_origin: native_public.then(|| target.messages_origin()).flatten(),
            ciphertext: applies("encrypted-reasoning"),
            signature: applies("anthropic-thinking-signature"),
            // Best effort only: under strict the state stays and the Chat encoder refuses it.
            redacted: policy == FidelityPolicy::BestEffort
                && applies("anthropic-redacted-thinking"),
            block_order: policy == FidelityPolicy::BestEffort && applies("chat-block-order"),
            losses: Vec::new(),
            answer: AnswerReport::default(),
        };
        if native_public && engine.omits_reasoning_echo(target, request) {
            view.record(
                ECHO,
                "$.messages",
                ECHO_FEATURE,
                "chat.unsigned-reasoning-echo",
                None,
                ECHO_REASON,
            );
        }
        view
    }
    fn projects_output(&self) -> bool {
        self.messages_origin.is_some()
            || self.ciphertext
            || self.signature
            || self.redacted
            || self.block_order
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
    fn observe_minimax_signature(&mut self, signature: &str) {
        if !signature.is_empty() {
            self.record(SIGNATURE, "$.reasoning", "MiniMax thinking signature", "minimax.thinking", None,
                "Chat has no carrier for the signature on MiniMax thinking; visible thinking and summaries are preserved without signed replay state.");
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
        if let Some(Value::Object(origin)) = &self.messages_origin {
            reasoning
                .extensions
                .get_or_insert_with(Default::default)
                .insert("tokedex.reasoning-origin".into(), origin.clone());
        }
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
        if self.signature
            && let Some([ProviderReplayState::MiniMaxThinking { signature }]) =
                &reasoning.provider_state
        {
            // The state stays: the Chat encoder leaves it out, but refuses a reply whose order would move it.
            self.observe_minimax_signature(signature);
        }
        if self.redacted
            && let Some([ProviderReplayState::AnthropicRedactedThinking { data }]) =
                &reasoning.provider_state
        {
            self.observe_redacted(data);
            reasoning.provider_state = None;
        }
    }
    fn snapshot(&mut self, response: &mut CanonicalResponse) {
        for item in &mut response.output {
            self.item(item);
        }
    }
    /// A buffered reply. A stream's chunks keep the order they arrived in, so only this one can
    /// need its items moved.
    pub(super) fn response(&mut self, response: &mut CanonicalResponse) {
        if !self.projects_output() {
            return;
        }
        self.snapshot(response);
        if self.block_order && needs_chat_order(&response.output) {
            response.output.sort_by_key(chat_place);
            self.losses.push(FidelityDegradation {
                reasoning: None,
                code: BLOCK_ORDER.into(),
                path: "$.output".into(),
                feature: "interleaved assistant output".into(),
                source: "interleaved_output".into(),
                action: FidelityDegradationAction::Approximate,
                target: Some("reasoning_then_text_then_tool_calls".into()),
                reason: concat!("A buffered Chat Completions message has one place each for reasoning, text and tool calls, ",
                    "so it cannot show that some text or reasoning came later. All of it is returned, in order within each place.").into(),
                related_paths: None,
                provider_profile_id: None,
            });
        }
    }
    pub(super) fn add_answer(&mut self, answer: AnswerReport) {
        self.answer = answer;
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
                | StreamEvent::ResponseIncomplete(e) => self.snapshot(&mut e.response),
                StreamEvent::ProviderReplayStateAdded(e) => match &e.state {
                    ProviderReplayState::AnthropicThinking { signature } if self.signature => {
                        self.observe_signature(signature);
                        return false;
                    }
                    ProviderReplayState::MiniMaxThinking { signature } if self.signature => {
                        self.observe_minimax_signature(signature);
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
        self.answer.add_to(&mut report);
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
                | (BLOCK_ORDER, "$.output")
                | (ECHO, "$.messages")
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projected(block_order: bool, signature: bool, items: Value) -> (Vec<String>, Vec<String>) {
        let mut view = ResponseProjection {
            messages_origin: None,
            ciphertext: false,
            signature,
            redacted: false,
            block_order,
            losses: Vec::new(),
            answer: AnswerReport::default(),
        };
        let mut response: CanonicalResponse = serde_json::from_value(json!({
            "id":"response","object":"response","status":"completed","provider":"fixture",
            "model":"fixture","createdAt":1,"output":items
        }))
        .expect("canonical response");
        view.response(&mut response);
        let output = json!(response.output);
        let ids = output.as_array().into_iter().flatten();
        (
            ids.map(|item| item["id"].as_str().unwrap_or("").to_owned())
                .collect(),
            view.losses.into_iter().map(|loss| loss.code).collect(),
        )
    }
    fn text(id: &str) -> Value {
        json!({"type":"message","id":id,"assistantMessageId":"turn","role":"assistant","status":"completed",
            "content":[{"type":"output_text","text":id,"annotations":[]}]})
    }
    fn call(id: &str) -> Value {
        json!({"type":"function_call","id":id,"assistantMessageId":"turn","callId":id,"callIdSource":"provider","name":"lookup",
            "arguments":"{}","status":"completed"})
    }
    fn thought(id: &str, state: Value) -> Value {
        let mut item = json!({"type":"reasoning","id":id,"assistantMessageId":"turn","summary":[],
            "content":[{"type":"reasoning_text","text":id}]});
        if !state.is_null() {
            item["providerState"] = json!([state]);
        }
        item
    }

    #[test]
    fn a_buffered_reply_is_grouped_into_chats_places_and_reported() {
        let signed = json!({"type":"anthropic.thinking","signature":"synthetic-signature"});
        for (items, expected, codes) in [
            (
                json!([call("call"), text("text")]),
                vec!["text", "call"],
                vec![BLOCK_ORDER],
            ),
            (
                json!([text("a"), call("call"), text("b")]),
                vec!["a", "b", "call"],
                vec![BLOCK_ORDER],
            ),
            (
                json!([
                    thought("t", Value::Null),
                    call("one"),
                    thought("u", Value::Null),
                    call("two")
                ]),
                vec!["t", "u", "one", "two"],
                vec![BLOCK_ORDER],
            ),
            (
                json!([text("text"), thought("late", signed), call("call")]),
                vec!["late", "text", "call"],
                vec![SIGNATURE, BLOCK_ORDER],
            ),
        ] {
            let (ids, losses) = projected(true, true, items);
            assert_eq!(ids, expected);
            assert_eq!(losses, codes);
        }
    }

    #[test]
    fn strict_order_ordered_replies_and_kept_state_are_left_alone() {
        let state = json!({"type":"minimax.thinking","signature":"synthetic-signature"});
        for (block_order, items, expected) in [
            (false, json!([call("call"), text("text")]), ["call", "text"]),
            (true, json!([text("text"), call("call")]), ["text", "call"]),
            (
                true,
                json!([text("text"), thought("late", state)]),
                ["text", "late"],
            ),
        ] {
            let (ids, losses) = projected(block_order, false, items);
            assert_eq!(ids, expected);
            assert!(losses.is_empty());
        }
    }
}
