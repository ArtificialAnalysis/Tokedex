//! Typed Chat projections over the canonical Responses representation.

use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokedex_core::{
    errors::RouterError,
    ir::{
        CanonicalResponse, CanonicalResponseRequest, CanonicalStreamEvent, ContentPart,
        FidelityDecision, FunctionCallItem, ItemStatus, OutputItemKind, Presence,
        ProviderReplayState, ResponseStatus, StreamEvent,
    },
    types::{
        AssistantMessage, ChatDelta, ChatRequest, ChatResponse, FinishReason, MessageContent,
        ToolCall, ToolCallDelta, Usage,
    },
};

use super::{names_caller, unsupported};
use crate::shared::{termination::name_reason, unknown_event::leave_out_event};

/// Normalize Chat input through the shared history and provider-option admission boundary.
pub fn request(request: &ChatRequest) -> Result<CanonicalResponseRequest, RouterError> {
    CanonicalResponseRequest::from_value(super::chat_request(request)?)
}

/// Project a canonical response without serializing and rebuilding its public fields.
pub fn response(
    response: &CanonicalResponse,
    fidelity: Option<FidelityDecision>,
) -> Result<ChatResponse, RouterError> {
    let mut fidelity = fidelity;
    if tokedex_core::schema_failure::ended(response) {
        if response
            .output
            .iter()
            .any(tokedex_core::schema_failure::caller_runs)
        {
            return Err(tokedex_core::schema_failure::error());
        }
        match &mut fidelity {
            Some(report) => tokedex_core::schema_failure::disclose(report),
            None => fidelity = Some(tokedex_core::schema_failure::report(Default::default())),
        }
    }
    let mut text = String::new();
    let mut refusal = String::new();
    let mut reasoning = String::new();
    let mut calls = Vec::new();
    let mut signatures = Vec::new();
    let mut logprobs = None;
    let mut tokens = Vec::new();
    let mut assistant_id = None;
    let mut complete_turn = !response.output.is_empty();
    for item in &response.output {
        let (item_assistant_id, status) = match &item.item {
            OutputItemKind::Message(item) => {
                if let tokedex_core::ir::MessageContent::Parts(parts) = &item.content {
                    for part in parts {
                        match part {
                            ContentPart::OutputText {
                                text: value,
                                extensions,
                                logprobs: part_tokens,
                                ..
                            } => {
                                text.push_str(value);
                                tokens
                                    .extend(part_tokens.iter().flatten().map(|token| json!(token)));
                                if logprobs.is_none() {
                                    logprobs = extensions
                                        .as_ref()
                                        .and_then(|extensions| extensions.get("openai.chat"))
                                        .and_then(|fields| fields.get("logprobs"))
                                        .cloned();
                                }
                            }
                            ContentPart::Refusal { refusal: value, .. } => refusal.push_str(value),
                            _ => {
                                return Err(unsupported(
                                    "$.output.content",
                                    "response has no Chat projection",
                                ));
                            }
                        }
                    }
                }
                (item.assistant_message_id.as_str(), item.status)
            }
            OutputItemKind::Reasoning(item) => {
                let parts = if item
                    .content
                    .iter()
                    .any(|part| part_text(part).is_some_and(|text| !text.is_empty()))
                {
                    &item.content
                } else {
                    &item.summary
                };
                for value in parts.iter().filter_map(part_text) {
                    reasoning.push_str(value);
                }
                if let Some(
                    [
                        ProviderReplayState::AnthropicThinking { signature }
                        | ProviderReplayState::MiniMaxThinking { signature },
                    ],
                ) = &item.provider_state
                {
                    signatures.push(signature.clone());
                }
                (item.assistant_message_id.as_str(), item.status)
            }
            OutputItemKind::FunctionCall(item) => {
                assert_call_metadata(item)?;
                let arguments: Value = serde_json::from_str(&item.arguments)
                    .map_err(|_| unsupported("$.arguments", "tool arguments are not JSON"))?;
                if !arguments.is_object() {
                    return Err(unsupported(
                        "$.arguments",
                        "tool arguments must be an object",
                    ));
                }
                calls.push(ToolCall {
                    id: item.call_id.clone(),
                    name: item.name.clone(),
                    arguments,
                    signature: match &item.provider_state {
                        Some([ProviderReplayState::GoogleThoughtSignature { signature, .. }]) => {
                            Some(signature.clone())
                        }
                        _ => None,
                    },
                });
                (item.assistant_message_id.as_str(), item.status)
            }
            _ => return Err(unsupported("$.output", "response has no Chat projection")),
        };
        complete_turn &= status.is_none_or(|status| status == ItemStatus::Completed)
            && assistant_id.is_none_or(|id| id == item_assistant_id);
        assistant_id.get_or_insert(item_assistant_id);
    }
    let reason = response
        .controls
        .get("termination")
        .and_then(|termination| termination.get("reason"))
        .and_then(Value::as_str);
    let named = name_reason(
        reason.unwrap_or("stop"),
        response.status == ResponseStatus::Incomplete,
        !calls.is_empty(),
    );
    let finish_reason = match named {
        "stop" => FinishReason::Stop,
        "length" => FinishReason::Length,
        "tool_calls" => FinishReason::ToolCalls,
        "content_filter" => FinishReason::ContentFilter,
        "error" => FinishReason::Error,
        _ => {
            return Err(unsupported(
                "$",
                "canonical response cannot be projected as Chat",
            ));
        }
    };
    let refusal = (!refusal.is_empty()).then_some(refusal);
    let reasoning = (!reasoning.is_empty()).then_some(reasoning);
    let reasoning_signature = match signatures.as_slice() {
        [signature] => Some(signature.clone()),
        _ => None,
    };
    let assistant = if response.status == ResponseStatus::Completed
        && matches!(reason, Some("stop" | "tool_calls"))
        && complete_turn
    {
        let mut items = serde_json::to_value(&response.output)
            .map_err(|_| unsupported("$.output", "invalid replay items"))?;
        prepare_replay(&mut items, &response.provider, &response.model);
        Some(AssistantMessage {
            content: MessageContent::Text(text.clone()),
            refusal: refusal.clone(),
            tool_calls: Some(calls.clone()),
            reasoning: reasoning.clone(),
            reasoning_signature: reasoning_signature.clone(),
            replay: Some(json!({
                "schemaVersion": 1,
                "assistantMessageId": assistant_id.expect("nonempty completed output"),
                "items": items,
            })),
        })
    } else {
        None
    };
    Ok(ChatResponse {
        fidelity,
        id: match &response.provider_response_id {
            Presence::Value(id) => id.clone(),
            Presence::Absent => response.id.clone(),
            Presence::Null => {
                return Err(unsupported(
                    "$",
                    "canonical response cannot be projected as Chat",
                ));
            }
        },
        provider: response.provider.clone(),
        model: response.model.clone(),
        text,
        refusal,
        assistant,
        reasoning,
        reasoning_signature,
        tool_calls: calls,
        finish_reason,
        usage: response.usage.as_ref().map(usage).unwrap_or(Usage {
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
        provider_metadata: None,
        // Chat's one choice carries every text part's tokens, in order.
        logprobs: logprobs.or_else(|| {
            (!tokens.is_empty())
                .then(|| super::chat_logprobs_from_tokens(&tokens))
                .flatten()
        }),
    })
}

/// Chat has no field for a call's namespace, or for a program as what made it.
fn assert_call_metadata(call: &FunctionCallItem) -> Result<(), RouterError> {
    if call.namespace.is_some() || names_caller(&json!({"caller": call.caller})) {
        return Err(unsupported("$.output", "function call metadata"));
    }
    Ok(())
}

fn part_text(part: &ContentPart) -> Option<&str> {
    match part {
        ContentPart::ReasoningText { text, .. }
        | ContentPart::SummaryText { text, .. }
        | ContentPart::OutputText { text, .. }
        | ContentPart::InputText { text, .. } => Some(text),
        _ => None,
    }
}

fn usage(usage: &tokedex_core::ir::Usage) -> Usage {
    Usage {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        reasoning_output_tokens: usage
            .output_tokens_details
            .as_ref()
            .and_then(|details| details.reasoning_tokens),
        cached_input_tokens: usage
            .input_tokens_details
            .as_ref()
            .and_then(|details| details.cached_tokens),
        cache_creation_input_tokens: usage
            .input_tokens_details
            .as_ref()
            .and_then(|details| details.cache_write_tokens),
        image_input_tokens: None,
        audio_input_tokens: None,
    }
}

fn prepare_replay(items: &mut Value, provider: &str, model: &str) {
    for item in items.as_array_mut().into_iter().flatten() {
        if provider == "google"
            && item["type"] == "function_call"
            && item["providerState"]
                .as_array()
                .is_none_or(|states| states.is_empty())
        {
            item["extensions"]["google.gemini"]["returnedUnsigned"] = json!(model);
        }
        // Sampling evidence describes this answer and must never become replay input.
        for part in item
            .get_mut("content")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if let Some(fields) = part.as_object_mut() {
                fields.remove("logprobs");
                if let Some(extensions) =
                    fields.get_mut("extensions").and_then(Value::as_object_mut)
                {
                    if let Some(chat) = extensions
                        .get_mut("openai.chat")
                        .and_then(Value::as_object_mut)
                    {
                        chat.remove("logprobs");
                        if chat.is_empty() {
                            extensions.remove("openai.chat");
                        }
                    }
                    if extensions.is_empty() {
                        fields.remove("extensions");
                    }
                }
            }
        }
    }
}

/// Project a canonical event into its portable Chat delta, if it has one.
pub fn delta(event: &CanonicalStreamEvent) -> Result<Option<ChatDelta>, RouterError> {
    ChatProjection::default().delta(event)
}

/// Providers may replay the opening arguments in deltas, or send them only at done.
#[derive(Default)]
pub(crate) struct FunctionArguments {
    opening: BTreeMap<String, (String, usize)>,
}

impl FunctionArguments {
    fn replayed(&mut self, id: &str, fragment: &str) -> bool {
        let Some((opening, offset)) = self.opening.get_mut(id) else {
            return false;
        };
        if fragment.is_empty() {
            return false;
        }
        let remaining = &opening[*offset..];
        let exact = remaining == fragment;
        // A prefix of a partial opening can be a real continuation, e.g.
        // a nested object. Check completeness only at the first split.
        if !exact
            && remaining.starts_with(fragment)
            && (*offset != 0
                || matches!(serde_json::from_str::<Value>(opening), Ok(Value::Object(_))))
        {
            *offset += fragment.len();
            return true;
        }
        self.opening.remove(id);
        exact
    }

    pub(crate) fn continuation<'a>(
        &mut self,
        event: &'a StreamEvent,
    ) -> Option<(&'a str, u64, &'a str)> {
        let (id, index, complete) = match event {
            StreamEvent::OutputItemAdded(added) => {
                if let OutputItemKind::FunctionCall(call) = &added.item.item {
                    self.opening
                        .insert(added.item.id.clone(), (call.arguments.clone(), 0));
                }
                return None;
            }
            StreamEvent::FunctionCallArgumentsDelta(args) => {
                let fragment = args.delta.as_deref()?;
                return (!self.replayed(&args.item_id, fragment)).then_some((
                    &args.item_id,
                    args.output_index,
                    fragment,
                ));
            }
            StreamEvent::FunctionCallArgumentsDone(args) => {
                (&args.item_id, args.output_index, args.value.as_deref()?)
            }
            StreamEvent::OutputItemDone(done) => {
                let OutputItemKind::FunctionCall(call) = &done.item.item else {
                    return None;
                };
                (&done.item.id, done.output_index, call.arguments.as_str())
            }
            _ => return None,
        };
        let (opening, _) = self.opening.remove(id)?;
        (opening.is_empty() && !complete.is_empty()).then_some((id, index, complete))
    }
}

/// State shared by buffered-completion and ordinary Chat stream consumers.
#[derive(Default)]
pub struct ChatProjection {
    arguments: FunctionArguments,
    decision_sent: bool,
    saw_call: bool,
    initial_usage: Option<Usage>,
    completion: Option<ChatResponse>,
}

impl ChatProjection {
    /// Project the next event when the upstream supplied no fidelity decision.
    pub fn delta(
        &mut self,
        event: &CanonicalStreamEvent,
    ) -> Result<Option<ChatDelta>, RouterError> {
        Ok(project(event, &mut self.arguments)?.0)
    }

    /// Accept an event, attaching the invocation fidelity decision to the first delta.
    pub fn push(
        &mut self,
        event: &CanonicalStreamEvent,
        fidelity: FidelityDecision,
    ) -> Result<Option<ChatDelta>, RouterError> {
        if let StreamEvent::ResponseCreated(created) = &event.event {
            self.initial_usage = created
                .response
                .usage
                .as_ref()
                .filter(|usage| usage.input_tokens > 0)
                .map(usage);
        }
        self.saw_call |= matches!(&event.event, StreamEvent::OutputItemAdded(item) if tokedex_core::schema_failure::caller_runs(&item.item));
        if self.saw_call
            && event
                .response()
                .is_some_and(tokedex_core::schema_failure::ended)
        {
            return Err(tokedex_core::schema_failure::error());
        }
        let (mut delta, completion) = project(event, &mut self.arguments)?;
        if let Some(mut response) = completion {
            let mut report = fidelity.clone();
            if response
                .fidelity
                .as_ref()
                .is_some_and(tokedex_core::schema_failure::reported)
            {
                tokedex_core::schema_failure::disclose(&mut report);
            }
            response.fidelity = Some(report);
            self.completion = Some(response);
        }
        if let Some(delta) = &mut delta
            && !self.decision_sent
        {
            self.decision_sent = true;
            delta.fidelity = Some(fidelity);
            delta.usage = delta.usage.or(self.initial_usage.take());
        }
        Ok(delta)
    }

    /// Take the final completed or incomplete response after the upstream stream has closed.
    pub fn take_completion(&mut self) -> Option<ChatResponse> {
        self.completion.take()
    }
}

fn project(
    event: &CanonicalStreamEvent,
    arguments: &mut FunctionArguments,
) -> Result<(Option<ChatDelta>, Option<ChatResponse>), RouterError> {
    let mut completion = None;
    let continuation = arguments.continuation(&event.event);
    let projected = match &event.event {
        StreamEvent::Error(_) => {
            return Err(tokedex_core::errors::FidelityError::new(
                vec![tokedex_core::ir::unsupported(
                    "$.stream",
                    "error",
                    Some("Chat has no lossless carrier for this semantic event"),
                )],
                tokedex_core::errors::FidelityPhase::Response,
            )
            .into());
        }
        StreamEvent::ProviderReplayStateAdded(added) => match &added.state {
            ProviderReplayState::AnthropicThinking { signature }
            | ProviderReplayState::MiniMaxThinking { signature } => Some(ChatDelta {
                reasoning_signature: Some(signature.clone()),
                ..Default::default()
            }),
            _ => None,
        },
        StreamEvent::RefusalDelta(refusal) => Some(ChatDelta {
            refusal: refusal.delta.clone(),
            ..Default::default()
        }),
        StreamEvent::TextDelta(text) => Some(ChatDelta {
            text: text.delta.clone(),
            logprobs: event
                .extensions
                .as_ref()
                .and_then(|extensions| extensions.get("openai.chat"))
                .and_then(|fields| fields.get("logprobs"))
                .cloned()
                .or_else(|| {
                    let tokens: Vec<Value> = text
                        .logprobs
                        .iter()
                        .flatten()
                        .map(|token| json!(token))
                        .collect();
                    (!tokens.is_empty())
                        .then(|| super::chat_logprobs_from_tokens(&tokens))
                        .flatten()
                }),
            ..Default::default()
        }),
        StreamEvent::ReasoningTextDelta(reasoning)
        | StreamEvent::ReasoningSummaryTextDelta(reasoning) => Some(ChatDelta {
            reasoning: reasoning.delta.clone(),
            ..Default::default()
        }),
        StreamEvent::OutputItemAdded(added) => match &added.item.item {
            OutputItemKind::FunctionCall(call) => {
                assert_call_metadata(call)?;
                Some(ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: added.output_index as u32,
                        id: Some(call.call_id.clone()),
                        name: Some(call.name.clone()),
                        arguments_chunk: Some(call.arguments.clone()),
                        signature: match &call.provider_state {
                            Some(
                                [
                                    ProviderReplayState::GoogleThoughtSignature {
                                        signature, ..
                                    },
                                ],
                            ) => Some(signature.clone()),
                            _ => None,
                        },
                    }),
                    ..Default::default()
                })
            }
            _ => None,
        },
        StreamEvent::FunctionCallArgumentsDelta(_)
        | StreamEvent::FunctionCallArgumentsDone(_)
        | StreamEvent::OutputItemDone(_) => continuation.map(|(_, index, fragment)| ChatDelta {
            tool_call_delta: Some(ToolCallDelta {
                index: index as u32,
                id: None,
                name: None,
                arguments_chunk: Some(fragment.to_owned()),
                signature: None,
            }),
            ..Default::default()
        }),
        StreamEvent::ResponseCompleted(terminal)
        | StreamEvent::ResponseIncomplete(terminal)
        | StreamEvent::ResponseFailed(terminal) => {
            let response = response(&terminal.response, None)?;
            let delta = ChatDelta {
                finish_reason: Some(response.finish_reason),
                usage: Some(response.usage),
                assistant: response.assistant.clone(),
                reasoning_signature: response.reasoning_signature.clone(),
                ..Default::default()
            };
            if matches!(
                terminal.response.status,
                ResponseStatus::Completed | ResponseStatus::Incomplete
            ) {
                completion = Some(response);
            }
            Some(delta)
        }
        StreamEvent::Opaque(_) => {
            leave_out_event(&json!(event))?;
            None
        }
        _ => None,
    };
    Ok((projected, completion))
}
