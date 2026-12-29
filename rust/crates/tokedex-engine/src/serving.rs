//! Buffered and streamed provider execution and response projection.
use crate::answer_report::{
    Answer, AnswerReport, answer_report, report_candidate, reports_answer, unknown_event,
};
use crate::config::{CallOptions, CanonicalStream, ServedEvent, ServedStream};
use crate::continuation::{account_digest_native, missing_response_handle, stores_response};
use crate::engine::CompiledEngine;
use crate::error::{
    EngineError, GatewayErrorKind, canonical_decode_error, gateway, invalid_response,
    model_group_failure, redact_attempt_error,
};
use crate::follow_up::{
    FollowUpRetry, MAX_NATIVE_CALLS_PER_REQUEST, RetryAttempt, RetryFailure, RetryOperation,
    follow_up_retry_wait,
};
use crate::native_request::reviewed_chat_implementation;
use crate::preparation::Prepared;
use crate::response_projection::ResponseProjection;
use crate::routing::Target;
use crate::schema_failure::{HeldCalls, MESSAGES, holds_completed_calls};
use crate::stream_failure::{
    failed_response_error, failed_without_answer, hides_failed_response, provider_failure, reported,
};
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use tokedex_codecs::canonical::{
    NativeModelStreamDecoder, NativeStreamDecoder, decode_invocation, decode_with_search_handle,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    CanonicalResponse, CanonicalResponseRequest, CanonicalStreamEvent, FidelityDecision,
    ModelInvocationResult, ModelResponseEvent, ModelStreamEvent, ResponseCoordinate, StreamEvent,
};
use tokedex_core::schema_failure::{self, is_schema_failure};
use tokedex_core::transport::{
    HttpErrorClassifier, HttpRequest, HttpResponse, RequestDeadline, checked_bounded_response,
    checked_response,
};

type InvocationStream =
    std::pin::Pin<Box<dyn futures::Stream<Item = Result<ModelStreamEvent, EngineError>> + Send>>;

fn call_item(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    )
}

fn history_response(
    response: &CanonicalResponse,
    failed: bool,
) -> std::borrow::Cow<'_, CanonicalResponse> {
    let mut history = std::borrow::Cow::Borrowed(response);
    if failed {
        history.to_mut().output.clear();
    }
    history
}

fn is_public_gemini_event(event: &ModelStreamEvent) -> bool {
    match event {
        ModelStreamEvent::Completed(_) => true,
        ModelStreamEvent::Response(e) => matches!(
            e.event.kind(),
            "response.output_text.delta"
                | "response.reasoning_text.delta"
                | "response.function_call_arguments.done"
                | "response.completed"
                | "response.incomplete"
                | "response.failed"
        ),
    }
}
fn invocation_summary(events: &[ModelStreamEvent], fidelity: &FidelityDecision) -> Value {
    let mut responses = Vec::new();
    let mut coordinates = Vec::new();
    for event in events {
        match event {
            ModelStreamEvent::Completed(e) => {
                let mut result = json!(e.event.result);
                result["invocation"]["fidelity"] = json!(fidelity);
                return result;
            }
            ModelStreamEvent::Response(e)
                if matches!(
                    e.event.kind(),
                    "response.completed" | "response.incomplete" | "response.failed"
                ) =>
            {
                responses.push(e.event.response());
                coordinates.push(ResponseCoordinate {
                    response_index: e.response_index,
                    input_index: e.input_index,
                    candidate_index: e.candidate_index,
                });
            }
            ModelStreamEvent::Response(_) => {}
        }
    }
    json!({"invocation":{"fidelity":fidelity},"responses":responses,"coordinates":coordinates})
}
/// The API the caller reads: the one it named, else the one its Group answers on.
fn client_dialect<'a>(options: &'a CallOptions, target: &'a Target) -> &'a str {
    options
        .client_dialect
        .as_deref()
        .or_else(|| target.group["clientDialectId"].as_str())
        .unwrap_or_default()
}
/// Another API's caller reads the common reason: Google would repeat this one verbatim.
fn hide_native_reason(response: &mut CanonicalResponse) {
    if let Some(termination) = response
        .controls
        .get_mut("termination")
        .and_then(Value::as_object_mut)
    {
        termination.remove("nativeReason");
    }
}
fn single_response(response: CanonicalResponse) -> ModelInvocationResult {
    ModelInvocationResult {
        responses: vec![response],
        coordinates: vec![ResponseCoordinate {
            response_index: 0,
            input_index: 0,
            candidate_index: 0,
        }],
        fidelity: None,
        extensions: None,
        invocation: None,
    }
}
fn single_events(events: InvocationStream) -> ServedStream {
    Box::pin(events.map(|event| match event? {
        ModelStreamEvent::Response(event) => Ok(ServedEvent {
            event: event.event,
            fidelity: event.fidelity.expect("single-response engine decision"),
        }),
        ModelStreamEvent::Completed(_) => Err(crate::error::config(
            "expected single-response stream event",
        )),
    }))
}
impl From<ServedEvent> for ModelStreamEvent {
    fn from(event: ServedEvent) -> Self {
        Self::Response(ModelResponseEvent {
            response_index: 0,
            input_index: 0,
            candidate_index: 0,
            event: event.event,
            invocation: None,
            fidelity: Some(event.fidelity),
        })
    }
}

impl CompiledEngine {
    pub async fn respond(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
    ) -> Result<CanonicalResponse, EngineError> {
        self.respond_with_fidelity(request, options, chat)
            .await
            .map(|(response, _)| response)
    }
    pub async fn respond_with_fidelity(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
    ) -> Result<(CanonicalResponse, tokedex_core::ir::FidelityDecision), EngineError> {
        let (mut result, fidelity) = self.serve_buffered(request, options, chat, false).await?;
        Ok((
            result.responses.pop().expect("single-response execution"),
            fidelity,
        ))
    }
    /// Execute a public Gemini invocation including every candidate and prompt-level refusals.
    pub async fn respond_invocation(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
    ) -> Result<ModelInvocationResult, EngineError> {
        let (mut result, report) = self.serve_buffered(request, options, true, true).await?;
        if reports_answer(&report) {
            result.fidelity = Some(report);
        }
        Ok(result)
    }
    async fn serve_buffered(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
        invocation: bool,
    ) -> Result<(ModelInvocationResult, FidelityDecision), EngineError> {
        let deadline = RequestDeadline::new(&options.context);
        let context = options.context.clone();
        let model = request.model.clone();
        deadline
            .wait(&context, "router", &model, async {
                let prepared = self.prepare(&request, &options, chat, invocation).await?;
                let result = self
                    .respond_prepared(&prepared, &options, deadline, invocation)
                    .await;
                prepared.close_reservation().await;
                result.map_err(|error| match error {
                    EngineError::Router(error) => error.into_fidelity_admission_error().into(),
                    other => other,
                })
            })
            .await
    }
    async fn respond_prepared(
        &self,
        prepared: &Prepared,
        options: &CallOptions,
        deadline: RequestDeadline,
        invocation: bool,
    ) -> Result<(ModelInvocationResult, FidelityDecision), EngineError> {
        let options = prepared.options(options);
        let options = &options;
        let mut last = None;
        let mut earlier: Vec<EarlierFailure> = Vec::new();
        let mut failed_route = None;
        let mut attempts = HashMap::new();
        let mut budget = AttemptBudget::new(prepared.max_attempts);
        let mut resume_at = 0;
        for (index, target) in prepared.targets.iter().enumerate() {
            let in_place = prepared.in_place[index];
            if in_place {
                // An in-place retry runs only when the retry rules chose it.
                if index != resume_at {
                    continue;
                }
            } else {
                if budget.request_left == 0 {
                    break;
                }
                if index < resume_at
                    || !budget.available(target)
                    || !reachable_after_failure(prepared, failed_route, target)
                {
                    continue;
                }
            }
            prepared.check_reservation()?;
            let (native, policy, sensitive_values, fidelity, mut messages_policy) = match self
                .native_request(
                    target,
                    &prepared.request,
                    false,
                    options,
                    prepared.native_preservation.as_ref(),
                )
                .await
            {
                Ok(native) => native,
                Err(error) => {
                    if matches!(&error, EngineError::Router(error) if (matches!(error.as_ref(),RouterError::DocumentInput(_)) || error.is_fidelity_admission_veto()))
                    {
                        return Err(error);
                    }
                    // An in-place retry that cannot be prepared ends its visit;
                    // the provider failure it would have retried stays the last.
                    if !in_place {
                        last = Some(error);
                    }
                    continue;
                }
            };
            let mut tool_custody = crate::tool_custody::ToolCustody::new(
                self,
                &options.context,
                prepared,
                target,
                options.client_dialect.as_deref(),
            )
            .await?;
            crate::tool_custody::ToolCustody::check_account(
                prepared,
                &account_digest_native(&native),
            )?;
            prepared.check_reservation()?;
            if options.context.cancel.is_cancelled() {
                return Err(
                    tokedex_core::transport::abort_error(&native.provider, &native.model).into(),
                );
            }
            budget.charge(target, in_place);
            let mut observer = self.attempt(
                prepared,
                target,
                index,
                &mut attempts,
                deadline,
                &options.context,
            );
            let stops = target
                .emulates_stops()
                .then(|| crate::stop_emulation::stop_sequences(&prepared.request))
                .filter(|stops| !stops.is_empty());
            let translated = prepared.chat || client_dialect(options, target) != MESSAGES;
            let mut failed = false;
            let mut refused = false;
            let mut unusual = AnswerReport::default();
            let result: Result<ModelInvocationResult, EngineError> = async {
                let response = checked_protocol_response(
                    deadline
                        .wait(
                            &options.context,
                            &native.provider,
                            &native.model,
                            self.inner
                                .transport
                                .send(native.clone(), deadline.context(&options.context)),
                        )
                        .await?,
                    &native,
                    http_error_classifier(target, &policy.dialect)?,
                    &sensitive_values,
                    &policy.dialect,
                )
                .await?;
                let bytes = response.collect(&native.provider, &native.model).await?;
                let raw: Value = serde_json::from_slice(&bytes).map_err(|_| {
                    invalid_response(
                        &native.provider,
                        &native.model,
                        "provider returned invalid JSON",
                    )
                })?;
                if let Some(plan) = &mut messages_policy {
                    plan.observe(&raw, false)?;
                }
                if invocation {
                    let mut result = decode_invocation(&raw, &policy, &policy.model)
                        .map_err(|e| canonical_decode_error(e, &native.provider, &native.model))?;
                    let answered: Vec<Value> = result
                        .responses
                        .iter()
                        .map(|response| json!(response))
                        .collect();
                    unusual = answer_report(
                        &Answer {
                            client: client_dialect(options, target),
                            provider: &policy.dialect,
                            usage_reported: json!(result)["invocation"]["usage"].is_object()
                                || answered
                                    .iter()
                                    .any(|response| response["usage"].is_object()),
                            unknown_events: &[],
                        },
                        &answered,
                    );
                    let single = result.responses.len() == 1;
                    for response in &mut result.responses {
                        let schema_failed =
                            policy.dialect == MESSAGES && schema_failure::ended(response);
                        failed |= schema_failed;
                        refused |= schema_failed
                            && response.output.iter().any(schema_failure::caller_runs);
                        if !schema_failed && policy.dialect != "google.generate-content" {
                            hide_native_reason(response);
                        }
                        let mut value = json!(response);
                        if let Some(stopped) = stops.as_deref().and_then(|stops| {
                            crate::stop_emulation::stopped_response(&value, stops)
                        }) {
                            value = stopped;
                        }
                        tokedex_core::errors::redact_error_detail(&mut value, &sensitive_values);
                        tokedex_codecs::canonical::project_admitted_response(
                            &mut value,
                            &policy,
                            &prepared.request,
                            &fidelity,
                        )?;
                        *response = CanonicalResponse::from_value(value)?;
                        if !refused {
                            self.store(
                                prepared,
                                target,
                                &history_response(response, schema_failed),
                                account_digest_native(&native),
                            )
                            .await?;
                        }
                        if policy.dialect == "google.generate-content" {
                            tokedex_codecs::canonical::project_google_content(response, single);
                        }
                    }
                    return Ok(result);
                }
                let mut response = decode_with_search_handle(
                    &raw,
                    &policy,
                    &policy.model,
                    &fidelity,
                    crate::search_replay::handle(self, target, &prepared.request, &policy.dialect)
                        .as_ref(),
                )
                .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                failed = translated
                    && policy.dialect == MESSAGES
                    && is_schema_failure(&response["termination"]);
                refused = failed
                    && response["output"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(call_item));
                if let Some(stopped) = stops
                    .as_deref()
                    .and_then(|stops| crate::stop_emulation::stopped_response(&response, stops))
                {
                    response = stopped;
                }
                // The public view below drops the native reason this reads. Claude's own fallback
                // checks its answer whole, so nothing in it is unknown.
                if messages_policy.is_none() {
                    unusual = answer_report(
                        &Answer {
                            client: client_dialect(options, target),
                            provider: &policy.dialect,
                            usage_reported: response["usage"].is_object(),
                            unknown_events: &[],
                        },
                        std::slice::from_ref(&response),
                    );
                }
                if target.group["clientDialectId"] != policy.dialect
                    && let Some(termination) = response["termination"].as_object_mut()
                {
                    termination.remove("nativeReason");
                }
                let response = CanonicalResponse::from_value(response).map_err(|error| {
                    canonical_decode_error(error, &native.provider, &native.model)
                })?;
                let mut response = serde_json::to_value(response).map_err(|_| {
                    invalid_response(&native.provider, &native.model, "invalid response")
                })?;
                tokedex_core::errors::redact_error_detail(&mut response, &sensitive_values);
                tokedex_codecs::canonical::project_admitted_response(
                    &mut response,
                    &policy,
                    &prepared.request,
                    &fidelity,
                )
                .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                let mut response = CanonicalResponse::from_value(response).map_err(|error| {
                    canonical_decode_error(error, &native.provider, &native.model)
                })?;
                deadline.check(&options.context, &native.provider, &native.model)?;
                if hides_failed_response(client_dialect(options, target))
                    && failed_without_answer(&response)
                {
                    return Err(provider_failure(&policy, failed_response_error(&response)).into());
                }
                if let Some(plan) = &mut messages_policy {
                    plan.commit(self, &response).await?;
                }
                if !refused
                    && messages_policy
                        .as_ref()
                        .is_none_or(|plan| !plan.owns_history())
                {
                    self.store(
                        prepared,
                        target,
                        &history_response(&response, failed),
                        account_digest_native(&native),
                    )
                    .await?;
                }
                let response = if let Some(custody) = &mut tool_custody {
                    custody
                        .commit(
                            self,
                            prepared,
                            target,
                            &response,
                            account_digest_native(&native),
                        )
                        .await?
                } else {
                    if !prepared.chat
                        && prepared.native_client
                        && policy.dialect == "google.generate-content"
                    {
                        tokedex_codecs::canonical::project_google_content(&mut response, true);
                    }
                    response
                };
                deadline.check(&options.context, &native.provider, &native.model)?;
                Ok(single_response(response))
            }
            .await
            .map_err(|error| redact_attempt_error(error, &sensitive_values))
            .map_err(|error| match error {
                EngineError::Router(error) => error.with_admitted_fidelity(Some(&fidelity)).into(),
                other => other,
            });
            prepared.check_reservation()?;
            match result {
                Ok(mut result) => {
                    let mut summary = json!(result);
                    if let Some(first) = result.responses.first() {
                        summary["invocation"]["id"] = json!(first.id);
                    }
                    summary["invocation"]["fidelity"] = json!(fidelity);
                    observer.finish("completion", json!({"result":summary}));
                    if refused {
                        return Err(schema_failure::error().into());
                    }
                    let mut projection = ResponseProjection::new(
                        self,
                        target,
                        prepared.native_client && !prepared.chat,
                        &prepared.request,
                        fidelity.policy,
                    );
                    for response in &mut result.responses {
                        projection.response(response);
                    }
                    projection.add_answer(unusual);
                    let mut report = projection.decision(fidelity);
                    if failed {
                        schema_failure::disclose(&mut report);
                    }
                    return Ok((result, report));
                }
                Err(error) => {
                    let error = error.into_router();
                    observer.finish("error", json!({"error":error.to_data()}));
                    let next = self.retry_target(
                        prepared,
                        index,
                        &error,
                        (&mut failed_route, &budget),
                        Retry {
                            operation: RetryOperation::Create,
                            committed: false,
                            deadline,
                            context: &options.context,
                        },
                    );
                    let Some((next, wait)) = next.filter(|_| {
                        !tool_custody
                            .as_ref()
                            .is_some_and(|custody| custody.commit_started)
                            && !messages_policy
                                .as_ref()
                                .is_some_and(|plan| plan.commit_started)
                            && !deadline.expired()
                    }) else {
                        return Err(ending(prepared, index, error, &earlier).into());
                    };
                    resume_at = next;
                    if prepared.targets[resume_at].deployment["deploymentId"]
                        == target.deployment["deploymentId"]
                    {
                        observer.emit(
                            "retry-attempt",
                            json!({"error":error.to_data(),"backoffMs":wait}),
                        );
                    }
                    self.wait_to_retry(wait, &options.context, &native.provider, &native.model)
                        .await?;
                    earlier.push(EarlierFailure::of(target, &error, &prepared.request));
                    last = Some(error.into());
                }
            }
        }
        Err(last.unwrap_or_else(|| gateway(GatewayErrorKind::NotFound, "no compatible deployment")))
    }

    pub fn stream(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
    ) -> CanonicalStream {
        Box::pin(
            self.stream_with_fidelity(request, options, chat)
                .map(|result| result.map(|served| served.event)),
        )
    }
    pub fn stream_with_fidelity(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
    ) -> ServedStream {
        single_events(self.stream_projected(request, options, chat, false, false))
    }
    /// Commit only when the text projection emits a nonempty string.
    pub fn stream_text_with_fidelity(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
    ) -> ServedStream {
        single_events(self.stream_projected(request, options, true, true, false))
    }
    /// Stream every coordinate of a native Gemini invocation, including prompt feedback.
    pub fn stream_invocation(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
    ) -> InvocationStream {
        self.stream_projected(request, options, true, false, true)
    }
    fn stream_projected(
        &self,
        mut request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
        text_only: bool,
        invocation: bool,
    ) -> InvocationStream {
        request.stream = tokedex_core::ir::Presence::Value(true);
        let engine = self.clone();
        RequestDeadline::stream(
            options.context.clone(),
            "router".into(),
            request.model.clone(),
            move |deadline| {
                Self::stream_projected_with_deadline(
                    engine, request, options, chat, text_only, invocation, deadline,
                )
            },
        )
    }
    fn stream_projected_with_deadline(
        engine: Self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        chat: bool,
        text_only: bool,
        invocation: bool,
        deadline: RequestDeadline,
    ) -> InvocationStream {
        Box::pin(async_stream::try_stream! {
            let prepared = engine.prepare(&request, &options, chat, invocation).await?;
            let options = prepared.options(&options);
            let mut last = None;
            let mut earlier: Vec<EarlierFailure> = Vec::new();
            let mut failed_route = None;
            let mut attempts = HashMap::new();
            let mut budget = AttemptBudget::new(prepared.max_attempts);
            let mut resume_at = 0;
            for (index, target) in prepared.targets.iter().enumerate() {
                let in_place = prepared.in_place[index];
                if in_place {
                    // An in-place retry runs only when the retry rules chose it.
                    if index != resume_at {
                        continue;
                    }
                } else {
                    if budget.request_left == 0 {
                        break;
                    }
                    if index < resume_at || !budget.available(target) || !reachable_after_failure(&prepared, failed_route, target)
                    {
                        continue;
                    }
                }
                prepared.check_reservation()?;
                let (native, policy, sensitive_values, fidelity, mut messages_policy) = match engine
                    .native_request(
                        target,
                        &prepared.request,
                        true,
                        &options,
                        prepared.native_preservation.as_ref(),
                    )
                    .await
                {
                    Ok(value) => value,
                    Err(error) => {
                        if matches!(
                            &error,
                            EngineError::Router(error)
                                if (matches!(error.as_ref(), RouterError::DocumentInput(_))
                                    || error.is_fidelity_admission_veto())
                        )
                        {
                            let error = match error {
                                EngineError::Router(error) => {
                                    EngineError::from(error.into_fidelity_admission_error())
                                }
                                other => other,
                            };
                            Err(error)?;
                            unreachable!();
                        }
                        // An in-place retry that cannot be prepared ends its visit;
                        // the provider failure it would have retried stays the last.
                        if !in_place {
                            last = Some(error);
                        }
                        continue;
                    }
                };
                let mut tool_custody = crate::tool_custody::ToolCustody::new(&engine, &options.context, &prepared, target, options.client_dialect.as_deref()).await?;
                crate::tool_custody::ToolCustody::check_account(&prepared, &account_digest_native(&native))?;
                prepared.check_reservation()?;
                if options.context.cancel.is_cancelled() {
                    Err(tokedex_core::transport::abort_error(
                        &native.provider,
                        &native.model,
                    ))?;
                }
                budget.charge(target, in_place);
                let mut observer = engine.attempt(
                    &prepared, target, index, &mut attempts, deadline, &options.context,
                );
                observer.emit("stream-start", json!({}));
                let result = deadline
                    .wait(
                        &options.context,
                        &native.provider,
                        &native.model,
                        engine
                            .inner
                            .transport
                            .send(native.clone(), deadline.context(&options.context)),
                    )
                    .await;
                let response = match result {
                    Ok(response) => {
                        checked_protocol_response(
                            response,
                            &native,
                            http_error_classifier(target, &policy.dialect)?,
                            &sensitive_values,
                            &policy.dialect,
                        )
                        .await
                    }
                    Err(error) => Err(error),
                }
                .map_err(|error| {
                    tokedex_core::errors::redact_router_error(error, &sensitive_values)
                        .with_admitted_fidelity(Some(&fidelity))
                });
                let response = match response {
                    Ok(response) => response,
                    Err(error) => {
                        observer.finish("error", json!({"error":error.to_data()}));
                        let retry = Retry { operation: RetryOperation::Stream, committed: false, deadline, context: &options.context };
                        let next = engine.retry_target(&prepared, index, &error, (&mut failed_route, &budget), retry);
                        let Some((next, wait)) = next.filter(|_| !deadline.expired()) else {
                            Err(EngineError::from(ending(&prepared, index, error, &earlier)))?;
                            unreachable!();
                        };
                        resume_at = next;
                        if prepared.targets[next].deployment["deploymentId"] == target.deployment["deploymentId"] {
                            observer.emit("retry-attempt", json!({"error":error.to_data(),"backoffMs":wait}));
                        }
                        engine.wait_to_retry(wait, &options.context, &native.provider, &native.model).await?;
                        earlier.push(EarlierFailure::of(target, &error, &prepared.request));
                        last = Some(error.into());
                        continue;
                    }
                };
                let mut decoder = NativeStreamDecoder::new(policy.clone(), policy.model.clone())
                    .with_search_handle(crate::search_replay::handle(&engine, target, &prepared.request, &policy.dialect))
                    .with_admitted_request(&prepared.request, &fidelity)
                    .for_google_serving(!chat && options.client_dialect.is_some());
                let mut model_decoder = invocation.then(|| NativeModelStreamDecoder::new(policy.clone(), policy.model.clone()).for_google_serving());
                let mut projection = ResponseProjection::new(&engine, target, prepared.native_client && !prepared.chat, &prepared.request, fidelity.policy);
                let mut pending_invocation = Vec::new();
                let api = client_dialect(&options, target);
                let failed_is_failure = hides_failed_response(api);
                // A tool loop reads this stream as Chat, whose calls are final only at its end.
                let holds = (!chat || invocation) && holds_completed_calls(api, &policy.dialect, &prepared.request);
                let mut held = HeldCalls::new(holds);
                let mut saw_call = false;
                let mut unknown_events: Vec<String> = Vec::new();
                let mut held_invocation = HeldCalls::new(holds);
                // Bedrock InvokeModel streams AWS event-stream chunks, each one Messages event.
                let frames: futures::stream::BoxStream<'static, Result<tokedex_core::sse::SseEvent, RouterError>> =
                    if policy.dialect == tokedex_codecs::bedrock_converse::BEDROCK_CONVERSE {
                        futures::StreamExt::boxed(crate::bedrock_converse::sse(
                            response.body,
                            native.provider.clone(),
                            native.model.clone(),
                        ))
                    } else if crate::native_request::messages_envelope(&target.deployment)
                        .is_some_and(|envelope| envelope["streamFraming"] == "aws-event-stream")
                    {
                        let (provider, model) = (native.provider.clone(), native.model.clone());
                        futures::StreamExt::boxed(tokedex_core::provider_utils::aws_event_stream::bedrock_messages_sse(
                            response.body,
                            move |_| invalid_response(&provider, &model, "provider returned a malformed event stream"),
                        ))
                    } else {
                        futures::StreamExt::boxed(tokedex_core::sse::frame_sse(response.body))
                    };
                futures::pin_mut!(frames);
                let mut stop = target.emulates_stops()
                    .then(|| crate::stop_emulation::stop_sequences(&prepared.request))
                    .filter(|stops| !stops.is_empty())
                    .map(crate::stop_emulation::StoppedStream::new);
                let mut pending = Vec::new();
                let mut terminal_events = Vec::new();
                let mut committed = false;
                let mut failure = None;
                let mut in_band_error = None;
                let mut saw_done = false;
                let mut native_handle_eligible = !(stores_response(&prepared.request, chat, target)
                    && crate::catalogue::deployment_operation(&target.deployment).is_ok_and(
                        |operation| operation["continuationPolicyId"] == "preserve-provider-state",
                    ));
                'frames: loop {
                    let frame = tokio::select! {
                        _ = options.context.cancel.cancelled() => {
                            failure = Some(tokedex_core::transport::abort_error(
                                &native.provider,
                                &native.model,
                            ));
                            break;
                        },
                        frame = deadline.wait(
                            &options.context,
                            &native.provider,
                            &native.model,
                            async { frames.next().await.transpose() },
                        ) => match frame {
                            Ok(frame) => frame.map(Ok),
                            Err(error) => Some(Err(error)),
                        }
                    };
                    let Some(frame) = frame else { break };
                    let frame = match frame {
                        Ok(frame) => frame,
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    };
                    if saw_done {
                        failure = Some(invalid_response(
                            &native.provider,
                            &native.model,
                            "provider sent data after [DONE]",
                        ));
                        break;
                    }
                    if frame.data == "[DONE]" {
                        if let Some(model_decoder) = &mut model_decoder { model_decoder.done(); }
                        // Cohere accepts [DONE] after message-end only, with nothing after it.
                        match decoder.accept_done() {
                            Ok(true) => {
                                saw_done = true;
                                continue;
                            }
                            Ok(false) => break,
                            Err(error) => {
                                failure = Some(canonical_decode_error(error, &native.provider, &native.model));
                                break;
                            }
                        }
                    }
                    let packet: Value = match serde_json::from_str(&frame.data) {
                        Ok(packet) => packet,
                        Err(_) => {
                            failure = Some(invalid_response(
                                &native.provider,
                                &native.model,
                                "provider returned invalid SSE JSON",
                            ));
                            break;
                        }
                    };
                    if let Some(plan) = &mut messages_policy
                        && let Err(error) = plan.observe(&packet, true) {
                        failure = Some(error.into_router());
                        break;
                    }
                    if let Some(model_decoder) = &mut model_decoder {
                        let events = match model_decoder.push(&packet) {
                            Ok(events) => events,
                            Err(error) => {
                                failure = Some(canonical_decode_error(error, &native.provider, &native.model));
                                break;
                            }
                        };
                        for event in events {
                            unknown_events.extend(unknown_event(&event));
                            let kind = match &event {
                                ModelStreamEvent::Completed(_) => "invocation.completed",
                                ModelStreamEvent::Response(event) => {
                                    saw_call |= matches!(&event.event.event, StreamEvent::OutputItemAdded(item) if schema_failure::caller_runs(&item.item));
                                    event.event.kind()
                                },
                            };
                            let event = match held_invocation.pass(kind, event) {
                                Ok(Some(event)) => event,
                                Ok(None) => continue,
                                Err(error) => {
                                    failure = Some(error);
                                    break 'frames;
                                }
                            };
                            committed |= is_public_gemini_event(&event);
                            pending_invocation.push(event);
                            if committed {
                                for event in pending_invocation.drain(..) {
                                    observer.emit("chunk", json!({"event":event}));
                                    yield event;
                                }
                            }
                        }
                        continue;
                    }
                    let events = match decoder
                        .push(&packet)
                        .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))
                    {
                        Ok(events) => events,
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    };
                    saw_call |= events.iter().any(|event| event["type"] == "response.output_item.added" && call_item(&event["item"]));
                    unknown_events.extend(events.iter().filter(|event| event["type"] == "opaque").filter_map(|event| event["nativeType"].as_str().map(str::to_owned)));
                    let events: Vec<Value> = match &mut stop {
                        Some(stop) => events.into_iter().flat_map(|event| stop.push(event)).collect(),
                        None => events,
                    };
                    if let Some(plan) = &mut messages_policy {
                        let id = events.iter().find_map(|event| event["response"]["id"].as_str());
                        plan.publish_events(id);
                    }
                    for mut event in events {
                        tokedex_codecs::canonical::redact_unrequested_response_state(
                            &mut event,
                            &policy.provider,
                            &policy.dialect,
                            &prepared.request,
                        );

                        tokedex_core::errors::redact_error_detail(&mut event, &sensitive_values);
                        // A failure is raised as the provider's error below, never projected.
                        let public = if !chat
                            || event["type"] == "error"
                            || (failed_is_failure && event["type"] == "response.failed")
                        {
                            true
                        } else {
                            let delta = match tokedex_codecs::canonical::chat_delta(&event) {
                                Ok(delta) => delta,
                                Err(error) => {
                                    observer.finish("error", json!({"error":error.to_data()}));
                                    Err(error)?;
                                    unreachable!()
                                }
                            };
                            if text_only {
                                delta
                                    .and_then(|delta| delta.text)
                                    .is_some_and(|text| !text.is_empty())
                            } else {
                                delta.is_some()
                            }
                        };
                        if options.client_dialect.as_deref().is_some_and(|dialect|dialect != policy.dialect) && let Some(termination) = event.get_mut("response").and_then(|response|response.get_mut("termination")).and_then(Value::as_object_mut) { termination.remove("nativeReason"); }
                        let event = CanonicalStreamEvent::from_value(event).map_err(|error| {
                            canonical_decode_error(error, &native.provider, &native.model)
                        })?;
                        if let Some(detail) = reported(&event, failed_is_failure) {
                            // Retry and failover apply to it while nothing has reached the caller.
                            in_band_error = Some(provider_failure(&policy, detail));
                            if committed {
                                observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                            }
                            break 'frames;
                        }
                        if !native_handle_eligible {
                            if event
                                .response()
                                .and_then(|response| response.provider_response_id.as_ref())
                                .is_some_and(|id| !id.is_empty())
                            {
                                native_handle_eligible = true;
                            } else if public {
                                let error = missing_response_handle().into_router();
                                observer.finish("error", json!({"error":error.to_data()}));
                                Err(EngineError::from(error))?;
                            }
                        }
                        if let Some(custody) = &mut tool_custody { custody.buffer(event)?; continue; }
                        // A native terminal is public only after its continuation commit succeeds.
                        if matches!(event.kind(), "response.completed" | "response.incomplete") {
                            terminal_events.push(event);
                            continue;
                        }
                        let event = match held.pass(event.kind(), event) {
                            Ok(Some(event)) => event,
                            Ok(None) => continue,
                            Err(error) => {
                                failure = Some(error);
                                break 'frames;
                            }
                        };
                        if !committed && public {
                            committed = true;
                            for event in pending.drain(..) {
                                prepared.check_reservation()?;
                                deadline.check(&options.context, &native.provider, &native.model)?;
                                observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                                if let Some(served) = projection.served(event, &fidelity) { yield served; }
                            }
                        }
                        if committed {
                            prepared.check_reservation()?;
                            deadline.check(&options.context, &native.provider, &native.model)?;
                            observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                            if let Some(served) = projection.served(event, &fidelity) { yield served; }
                        } else {
                            pending.push(event);
                        }
                    }
                }
                prepared.check_reservation()?;
                if let Some(mut model_decoder) = model_decoder && failure.is_none() {
                    match model_decoder.finish() {
                        Ok(mut events) => {
                            let mut refused = false;
                            unknown_events.extend(events.iter().filter_map(unknown_event));
                            let answer = Answer { client: api, provider: &policy.dialect, usage_reported: false, unknown_events: &unknown_events };
                            for event in &mut events {
                                if let ModelStreamEvent::Response(event) = event {
                                    report_candidate(event, &answer, &fidelity);
                                }
                                if policy.dialect != "google.generate-content"
                                    && let ModelStreamEvent::Response(event) = event
                                    && let StreamEvent::ResponseCompleted(terminal)
                                        | StreamEvent::ResponseIncomplete(terminal)
                                        | StreamEvent::ResponseFailed(terminal) = &mut event.event.event
                                {
                                    if policy.dialect == MESSAGES && schema_failure::ended(&terminal.response) {
                                        refused |= saw_call || terminal.response.output.iter().any(schema_failure::caller_runs);
                                    } else {
                                        hide_native_reason(&mut terminal.response);
                                    }
                                }
                            }
                            if refused {
                                // The provider's turn finished and was billed, so it is observed as served.
                                let summary = invocation_summary(&events, &fidelity);
                                prepared.close_reservation().await;
                                observer.emit("stream-end", json!({}));
                                observer.finish("completion", json!({"result":summary}));
                                Err(EngineError::from(schema_failure::error()))?;
                            }
                            for event in &events {
                                if let ModelStreamEvent::Response(event) = event
                                    && let StreamEvent::ResponseCompleted(terminal)
                                        | StreamEvent::ResponseIncomplete(terminal) = &event.event.event
                                {
                                    let failed = policy.dialect == MESSAGES && schema_failure::ended(&terminal.response);
                                    if let Err(error) = engine.store(&prepared, target, &history_response(&terminal.response, failed), account_digest_native(&native)).await {
                                        let error = error.into_router();
                                        observer.finish("error", json!({"error":error.to_data()}));
                                        Err(EngineError::from(error))?;
                                    }
                                }
                            }
                            pending_invocation.extend(held_invocation.release());
                            pending_invocation.extend(events);
                            let summary = invocation_summary(&pending_invocation, &fidelity);
                            for event in pending_invocation {
                                observer.emit("chunk", json!({"event":event}));
                                yield event;
                            }
                            prepared.close_reservation().await;
                            observer.emit("stream-end", json!({}));
                            observer.finish("completion", json!({"result":summary}));
                            return;
                        }
                        Err(error) => failure = Some(canonical_decode_error(error, &native.provider, &native.model)),
                    }
                }
                let finished = if let Some(error) = failure.or(in_band_error) {
                    Err(error)
                } else {
                    decoder
                        .finish()
                        .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))
                        .and_then(|(events, response)| {
                            // Gemini says how a turn ended only once its stream has.
                            if failed_is_failure && response["status"] == "failed" {
                                let failed = CanonicalResponse::from_value(response)
                                    .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                                return Err(provider_failure(&policy, failed_response_error(&failed)));
                            }
                            Ok((events, response))
                        })
                };
                let finished = finished.map_err(|error| {
                    let error = tokedex_core::errors::redact_router_error(error, &sensitive_values)
                        .with_admitted_fidelity(Some(&fidelity));
                    projection.error(error, &fidelity)
                });
                let (events, response) = match finished {
                    Ok(result) => result,
                    Err(error) => {
                        observer.finish("error", json!({"error":error.to_data()}));
                        let retry = Retry { operation: RetryOperation::Stream, committed, deadline, context: &options.context };
                        let next = engine.retry_target(&prepared, index, &error, (&mut failed_route, &budget), retry);
                        // A stream that sent public output is never replayed.
                        let Some((next, wait)) = next.filter(|_| !committed && !deadline.expired()) else {
                            Err(EngineError::from(ending(&prepared, index, error, &earlier)))?;
                            unreachable!();
                        };
                        resume_at = next;
                        if prepared.targets[next].deployment["deploymentId"] == target.deployment["deploymentId"] {
                            observer.emit("retry-attempt", json!({"error":error.to_data(),"backoffMs":wait}));
                        }
                        engine.wait_to_retry(wait, &options.context, &native.provider, &native.model).await?;
                        earlier.push(EarlierFailure::of(target, &error, &prepared.request));
                        last = Some(error.into());
                        continue;
                    }
                };
                let failed = (chat || api != MESSAGES) && policy.dialect == MESSAGES && is_schema_failure(&response["termination"]);
                let refused = failed && (saw_call || response["output"].as_array().is_some_and(|items| items.iter().any(call_item)));
                let mut fidelity = fidelity;
                if failed && !refused { schema_failure::disclose(&mut fidelity); }
                unknown_events.extend(events.iter().filter(|event| event["type"] == "opaque").filter_map(|event| event["nativeType"].as_str().map(str::to_owned)));
                // The public view below drops the native reason this reads. Claude's own fallback
                // checks its answer whole, so nothing in it is unknown.
                if !refused && messages_policy.is_none() {
                    let answer = Answer { client: api, provider: &policy.dialect, usage_reported: response["usage"].is_object(), unknown_events: &unknown_events };
                    projection.add_answer(answer_report(&answer, std::slice::from_ref(&response)));
                }
                let response = match stop.as_ref().and_then(|stop| stop.finish(&response)) {
                    Some(mut stopped) => {
                        tokedex_codecs::canonical::project_admitted_response(&mut stopped, &policy, &prepared.request, &fidelity)
                            .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                        stopped
                    }
                    None => response,
                };
                let response = CanonicalResponse::from_value(response)
                    .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                let mut response = serde_json::to_value(response)
                    .map_err(|_| invalid_response(&native.provider, &native.model, "invalid response"))?;
                tokedex_codecs::canonical::redact_unrequested_response_state(
                    &mut response,
                    &policy.provider,
                    &policy.dialect,
                    &prepared.request,
                );

                tokedex_core::errors::redact_error_detail(&mut response, &sensitive_values);
                if options.client_dialect.as_deref().is_some_and(|dialect|dialect != policy.dialect) && let Some(termination) = response["termination"].as_object_mut() { termination.remove("nativeReason"); }
                let response = CanonicalResponse::from_value(response)
                    .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                deadline.check(&options.context, &native.provider, &native.model)?;
                if refused {
                    // The provider's turn finished and was billed, so it is observed as served.
                    prepared.close_reservation().await;
                    observer.emit("stream-end", json!({}));
                    observer.finish("completion",json!({"result":{"invocation":{"id":response.id,"fidelity":fidelity},"responses":[response],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]}}));
                    Err(EngineError::from(schema_failure::error()))?;
                }
                let stored = async {
                    if let Some(plan) = &mut messages_policy { plan.commit(&engine, &response).await?; }
                    if messages_policy.as_ref().is_none_or(|plan| !plan.owns_history()) {
                        engine.store(&prepared, target, &history_response(&response, failed), account_digest_native(&native)).await?;
                    }
                    Ok::<_, EngineError>(())
                }.await;
                if let Err(error) = stored {
                    let error = error.into_router();
                    observer.finish("error", json!({"error":error.to_data()}));
                    Err(EngineError::from(error))?;
                }
                if let Some(custody) = &mut tool_custody {
                    for mut event in events {
                        tokedex_codecs::canonical::redact_unrequested_response_state(&mut event, &policy.provider, &policy.dialect, &prepared.request);

                        tokedex_core::errors::redact_error_detail(&mut event, &sensitive_values);
                        if let Some(termination) = event.get_mut("response").and_then(|response|response.get_mut("termination")).and_then(Value::as_object_mut) { termination.remove("nativeReason"); }
                        custody.buffer(CanonicalStreamEvent::from_value(event)?)?;
                    }
                    let projected = custody.commit(&engine, &prepared, target, &response, account_digest_native(&native)).await?;
                    for event in custody.events()? {
                        prepared.check_reservation()?;
                        deadline.check(&options.context, &native.provider, &native.model)?;
                        observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                        if let Some(served) = projection.served(event, &fidelity) { yield served; }
                    }
                    prepared.close_reservation().await;
                    observer.emit("stream-end", json!({}));
                    observer.finish("completion",json!({"result":{"invocation":{"id":projected.id,"fidelity":fidelity},"responses":[projected],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]}}));
                    return;
                }
                pending.extend(held.release());
                pending.extend(terminal_events);
                for event in pending {
                    prepared.check_reservation()?;
                    deadline.check(&options.context, &native.provider, &native.model)?;
                    observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                    if let Some(served) = projection.served(event, &fidelity) { yield served; }
                }
                for mut event in events {
                    prepared.check_reservation()?;
                    tokedex_codecs::canonical::redact_unrequested_response_state(
                        &mut event,
                        &policy.provider,
                        &policy.dialect,
                        &prepared.request,
                    );

                    tokedex_core::errors::redact_error_detail(&mut event, &sensitive_values);
                    if options.client_dialect.as_deref().is_some_and(|dialect|dialect != policy.dialect) && let Some(termination) = event.get_mut("response").and_then(|response|response.get_mut("termination")).and_then(Value::as_object_mut) { termination.remove("nativeReason"); }
                    let event = CanonicalStreamEvent::from_value(event)
                        .map_err(|error| canonical_decode_error(error, &native.provider, &native.model))?;
                    observer.emit("chunk",json!({"event":{"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event}}));
                    if let Some(served) = projection.served(event, &fidelity) { yield served; }
                }
                prepared.close_reservation().await;
                deadline.check(&options.context, &native.provider, &native.model)?;
                observer.emit("stream-end", json!({}));
                observer.finish("completion",json!({"result":{"invocation":{"id":response.id,"fidelity":fidelity},"responses":[response],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]}}));
                return;
            }
            Err(last.unwrap_or_else(|| {
                gateway(
                    GatewayErrorKind::NotFound,
                    "no compatible streaming deployment",
                )
            }))?;
        })
    }
}
/// A failed response, classified the way its protocol reads failures: Converse and Cohere
/// and all 404s from a bounded read, every other failure from the whole body.
pub(super) async fn checked_protocol_response(
    response: HttpResponse,
    request: &HttpRequest,
    classify: HttpErrorClassifier,
    sensitive_values: &[String],
    dialect: &str,
) -> Result<HttpResponse, RouterError> {
    let bound = match dialect {
        // The shared transport bounds every 404, including direct provider calls.
        _ if response.status == 404 => None,
        "bedrock.converse" => Some(crate::bedrock_converse::ERROR_BODY_BOUND),
        tokedex_codecs::cohere::COHERE => Some(crate::cohere_direct::ERROR_BODY_BOUND),
        _ => None,
    };
    if let Some(bound) = bound {
        checked_bounded_response(response, request, classify, sensitive_values, bound).await
    } else {
        checked_response(response, request, classify, sensitive_values).await
    }
}

pub(super) fn http_error_classifier(
    target: &Target,
    dialect: &str,
) -> Result<tokedex_core::transport::HttpErrorClassifier, RouterError> {
    if target.deployment["trustedImplementationId"] == "xai.responses" {
        Ok(tokedex_codecs::shared::errors::xai_http_error)
    } else {
        tokedex_codecs::shared::errors::native_http_error_classifier(
            dialect,
            compatible_http_errors(target),
        )
    }
}

fn compatible_http_errors(target: &Target) -> bool {
    target.custom.is_some()
        || reviewed_chat_implementation(&target.deployment)
        || target.deployment["trustedImplementationId"] == "xai.responses"
}

/// A candidate owns the whole same-model fallback walk. A group visit owns its
/// member attempts. Only entry into the native transport spends either budget,
/// and a follow-up turn's in-place retry spends neither: budgets count visits.
/// Every native call counts toward the request's absolute cap.
struct AttemptBudget<'a> {
    request_left: usize,
    candidate_left: usize,
    group_left: usize,
    native_calls: u32,
    last: Option<&'a Target>,
}

impl<'a> AttemptBudget<'a> {
    fn new(request_limit: usize) -> Self {
        Self {
            request_left: request_limit,
            candidate_left: 0,
            group_left: 0,
            native_calls: 0,
            last: None,
        }
    }

    fn remaining_for(&self, target: &Target) -> (usize, usize) {
        let candidate_left = if self
            .last
            .is_some_and(|last| last.candidate_id() == target.candidate_id())
        {
            self.candidate_left
        } else {
            target.group["routing"]["maxRequestNativeAttempts"]
                .as_u64()
                .map_or_else(|| target.group_attempt_limit(), |limit| limit as usize)
        };
        let group_left = if self.last.is_some_and(|last| {
            last.group["groupId"] == target.group["groupId"]
                && last.fallback_path == target.fallback_path
        }) {
            self.group_left
        } else {
            target.group_attempt_limit()
        };
        (candidate_left, group_left)
    }

    fn available(&self, target: &Target) -> bool {
        let (candidate, group) = self.remaining_for(target);
        self.request_left > 0
            && candidate > 0
            && group > 0
            && self.native_calls < MAX_NATIVE_CALLS_PER_REQUEST
    }

    /// Spend a native call: a visit's first, or with `in_place` a retry of it.
    fn charge(&mut self, target: &'a Target, in_place: bool) {
        self.native_calls += 1;
        if in_place {
            return;
        }
        let (candidate, group) = self.remaining_for(target);
        self.candidate_left = candidate - 1;
        self.group_left = group - 1;
        self.request_left -= 1;
        self.last = Some(target);
    }
}

/// What the in-place retry rules read about the call besides its failure.
struct Retry<'a> {
    operation: RetryOperation,
    committed: bool,
    deadline: RequestDeadline,
    context: &'a tokedex_core::provider::RequestContext,
}

/// An earlier ModelGroup member's failure, kept beside the failure that ends the walk.
struct EarlierFailure {
    group: Value,
    model: String,
    message: String,
    class: Option<&'static str>,
}

impl EarlierFailure {
    fn of(target: &Target, error: &RouterError, request: &Value) -> Self {
        Self {
            group: target.group["groupId"].clone(),
            model: target.group["publicModelId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            message: error.to_string(),
            class: model_group_failure(
                error,
                target.deployment["trustedImplementationId"].as_str(),
                request,
                crate::routing::custom_server(target),
            ),
        }
    }
}

/// The failure that ends a ModelGroup walk. A later member's own failure, such
/// as a provider 400, still decides the answer; the earlier member's failure is
/// reported beside it, not hidden. One of the same kind adds nothing, and a
/// walk that tried every candidate on failures that move it on ends on none.
fn ending(
    prepared: &Prepared,
    index: usize,
    mut error: RouterError,
    earlier: &[EarlierFailure],
) -> RouterError {
    let target = &prepared.targets[index];
    if let Some(custom) = &target.custom
        && custom.provider.is_some()
        && !target.group["groupId"]
            .as_str()
            .is_some_and(|id| id.starts_with("sdk-unlisted:"))
        && (crate::error::matches_missing_model(&error, &prepared.request, false)
            || matches!(&error, RouterError::Provider { provider_code: Some(code), .. } if code == "model_not_found"))
        && let RouterError::Provider { message, .. } = &mut error
    {
        *message = format!(
            "The provider refused this model on {}. Set with_protocol on the custom model to choose another API.",
            custom.native_protocol().dialect()
        );
    }
    // The earlier candidate's failure: a retry within the Group that ended the
    // walk is that Group's own, as the answer already says.
    let earlier = earlier
        .iter()
        .rev()
        .find(|failure| failure.group != target.group["groupId"]);
    let (Some(earlier), Some(classes)) = (earlier, &prepared.fallback_classes) else {
        return error;
    };
    let class = model_group_failure(
        &error,
        target.deployment["trustedImplementationId"].as_str(),
        &prepared.request,
        crate::routing::custom_server(target),
    );
    let remaining = (index + 1..prepared.targets.len()).any(|cursor| !prepared.in_place[cursor]);
    let moves_on = class.is_some_and(|class| classes.iter().any(|entry| entry == class));
    if (!remaining && moves_on) || earlier.class == class {
        return error;
    }
    if let RouterError::Provider { message, .. } | RouterError::Network { message, .. } = &mut error
    {
        *message = format!(
            "{message}; an earlier model, {}, failed first: {}",
            earlier.model, earlier.message
        );
    }
    error
}

/// The within-Group class of a refused signature in a Group whose members span
/// continuation domains. It is no catalogue failure class, so it reaches only
/// the rest of the same Group visit, never a fallback.
const SIGNED_STATE_REJECTED: &str = "signed-state-rejected";

fn reachable_after_failure(
    prepared: &Prepared,
    failure: Option<(&Target, &str)>,
    next: &Target,
) -> bool {
    let Some((target, class)) = failure else {
        return next.fallback_path.is_empty();
    };
    if class == "context-length-exceeded"
        && (next.group["canonicalModelId"] == target.group["canonicalModelId"]
            || !next.fallback_path.is_empty())
    {
        return false;
    }
    if next.group["groupId"] == target.group["groupId"]
        && next.fallback_path == target.fallback_path
    {
        if class == SIGNED_STATE_REJECTED {
            // The host that refused the signature would refuse it again.
            return next.deployment["deploymentId"] != target.deployment["deploymentId"];
        }
        return target.group["routing"]["withinGroupRetryableFailureClasses"]
            .as_array()
            .is_some_and(|classes| classes.iter().any(|entry| entry == class));
    }
    if let Some(((parent, trigger), prefix)) = next.fallback_path.split_last() {
        // Enter a child, or resume an ancestor's siblings only if the failure
        // returned by its subtree still matches the rule that started the walk.
        return target.candidate_id() == next.candidate_id()
            && trigger == class
            && ((parent.as_str() == target.group["groupId"] && prefix == target.fallback_path)
                || target.fallback_path.starts_with(&next.fallback_path));
    }
    prepared
        .fallback_classes
        .as_ref()
        .is_some_and(|classes| classes.iter().any(|entry| entry == class))
}

impl CompiledEngine {
    /// The target to try after a failed native call, and how long to wait first.
    ///
    /// A follow-up turn's in-place retry of the same deployment comes first,
    /// when the retry rules allow it; otherwise the failover rules choose the
    /// next deployment, passing over the failed visit's remaining retries.
    fn retry_target<'a>(
        &self,
        prepared: &'a Prepared,
        position: usize,
        error: &RouterError,
        (failed_route, budget): (&mut Option<(&'a Target, &'static str)>, &AttemptBudget<'_>),
        retry: Retry<'_>,
    ) -> Option<(usize, u64)> {
        let target = &prepared.targets[position];
        let implementation = target.deployment["trustedImplementationId"].as_str();
        let class = model_group_failure(
            error,
            implementation,
            &prepared.request,
            crate::routing::custom_server(target),
        );
        // Another domain's member may be the host that signed the refused state.
        let route_class = if matches!(
            error,
            RouterError::Provider {
                signed_state_rejected: true,
                ..
            }
        ) && crate::vertex_hosts::members_span_continuation_domains(
            &self.inner.catalogue,
            &target.group,
        ) {
            Some(SIGNED_STATE_REJECTED)
        } else {
            class
        };
        // This failure decides what follows the visit, even when an in-place
        // retry of it fails before reaching the provider.
        if let Some(route_class) = route_class {
            *failed_route = Some((target, route_class));
        }
        if prepared.in_place.get(position + 1) == Some(&true) {
            let start = (0..=position)
                .rev()
                .find(|&index| !prepared.in_place[index])
                .unwrap_or(0);
            let attempt = RetryAttempt {
                operation: retry.operation,
                follow_up: prepared.follow_up,
                tries_on_deployment: (position - start + 1) as u32,
                native_calls: budget.native_calls,
                committed: retry.committed,
                remaining_ms: retry
                    .deadline
                    .context(retry.context)
                    .timeout
                    .map(|left| left.as_millis() as u64),
            };
            let failure = RetryFailure::of_error(error, class);
            if let Some(wait) = follow_up_retry_wait(
                &attempt,
                FollowUpRetry::of_group(&target.group).as_ref(),
                &failure,
            ) {
                return Some((position + 1, wait));
            }
        }
        route_class?;
        (position + 1..prepared.targets.len())
            .find(|&cursor| {
                let next = &prepared.targets[cursor];
                !prepared.in_place[cursor]
                    && reachable_after_failure(prepared, *failed_route, next)
                    && budget.available(next)
            })
            .map(|cursor| (cursor, 0))
    }

    /// Wait out a retry's backoff; a cancelled call ends as cancelled instead.
    async fn wait_to_retry(
        &self,
        wait: u64,
        context: &tokedex_core::provider::RequestContext,
        provider: &str,
        model: &str,
    ) -> Result<(), RouterError> {
        if wait == 0 {
            return Ok(());
        }
        tokio::select! {
            () = (self.inner.sleep)(wait) => Ok(()),
            () = context.cancel.cancelled() => {
                Err(tokedex_core::transport::abort_error(provider, model))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_candidate_spends_its_own_request_budget_across_group_visits() {
        let root = Target {
            deployment: json!({}),
            group: json!({"groupId":"first","routing":{"maxTotalNativeAttempts":1,"maxRequestNativeAttempts":2}}),
            fallback_path: vec![],
            custom: None,
            ranked_effort: Default::default(),
        };
        let helper = |id, class: &str| Target {
            group: json!({"groupId":id,"routing":{"maxTotalNativeAttempts":1}}),
            fallback_path: vec![("first".into(), class.to_owned())],
            ..root.clone()
        };
        let timeout = helper("timeout-helper", "timeout");
        let unavailable = helper("unavailable-helper", "provider-unavailable");
        let next = Target {
            group: json!({"groupId":"second","routing":{"maxTotalNativeAttempts":1}}),
            ..root.clone()
        };
        let mut budget = AttemptBudget::new(3);
        budget.charge(&root, false);
        assert!(!budget.available(&root));
        assert!(budget.available(&timeout) && budget.available(&unavailable));
        budget.charge(&unavailable, false);
        assert!(!budget.available(&timeout));
        assert!(budget.available(&next));
        budget.charge(&next, false);
        assert_eq!(budget.request_left, 0);
    }

    #[test]
    fn a_follow_up_retry_spends_no_visit_and_every_native_call_counts_toward_the_cap() {
        let target = Target {
            deployment: json!({}),
            group: json!({"groupId":"group","routing":{"maxTotalNativeAttempts":2}}),
            fallback_path: vec![],
            custom: None,
            ranked_effort: Default::default(),
        };
        let mut budget = AttemptBudget::new(2);
        budget.charge(&target, false);
        budget.charge(&target, true);
        budget.charge(&target, true);
        assert_eq!((budget.request_left, budget.group_left), (1, 1));
        assert!(budget.available(&target));
        let mut budget = AttemptBudget::new(64);
        for _ in 0..MAX_NATIVE_CALLS_PER_REQUEST {
            budget.charge(&target, true);
        }
        assert_eq!(budget.native_calls, MAX_NATIVE_CALLS_PER_REQUEST);
        assert!(!budget.available(&target));
    }
}
