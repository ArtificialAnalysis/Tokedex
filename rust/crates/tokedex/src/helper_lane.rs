//! Private core helper lane; native generation resources remain the only public generation API.
use crate::{ClientDialect, Router, router::Host};
use futures::StreamExt;
use tokedex_codecs::canonical::chat as projection;
use tokedex_core::{
    chat_lane::ChatStreamWithCompletion,
    errors::RouterError,
    ir::{CanonicalResponseRequest, FidelityDecision},
    schema_failure,
    transport::RequestDeadline,
    types::{ChatRequest, ChatResponse},
};
use tokedex_engine::{EngineError, RequestedOutput};

fn failure_report(
    wire: &serde_json::Value,
    policy: Option<tokedex_core::ir::FidelityPolicy>,
) -> Option<FidelityDecision> {
    let candidate = &wire["candidates"][0];
    (wire["stop_reason"] == "schema_enforcement_failed"
        || (candidate["finishReason"] == "MAX_TOKENS"
            && candidate["finishMessage"] == schema_failure::FINISH_MESSAGE))
        .then(|| schema_failure::report(policy.unwrap_or_default()))
}

impl Router {
    pub(crate) async fn helper_chat(
        &self,
        input: ChatRequest,
        dialect: Option<ClientDialect>,
    ) -> Result<ChatResponse, EngineError> {
        let (request, mut options, deadline) =
            prepare_chat(&input, self.options.engine_options()?)?;
        options.client_dialect = dialect.map(|d| d.id().to_owned());
        let context = options.context.clone();
        let engine = match &self.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                let (policy, url, dialect, body) = self
                    .prepare_remote(http, &request, false, dialect)
                    .await
                    .map_err(crate::error::into_router)?;
                let call = crate::RequestOptions {
                    timeout: deadline.context(&context).timeout,
                    ..self.options.clone()
                };
                let response = http
                    .send(
                        url,
                        dialect,
                        tokedex_core::transport::HttpMethod::Post,
                        body,
                        Some(&request.model),
                        &call,
                    )
                    .await?;
                let native: serde_json::Value = http.read(response).await?;
                let canonical = tokedex_core::ir::CanonicalResponse::from_value(
                    tokedex_codecs::canonical::decode_response(&native, &policy, &input.model)?,
                )?;
                let report = native
                    .get("x-tokedex-fidelity-v1")
                    .map(|value| serde_json::from_value(value.clone()))
                    .transpose()
                    .map_err(|_| crate::gateway::invalid("invalid gateway fidelity decision"))?;
                let output = projection::response(
                    &canonical,
                    report.or_else(|| failure_report(&native, call.fidelity)),
                )?;
                deadline.check(&context, "tokedex", &input.model)?;
                return Ok(output);
            }
        };
        let asked = RequestedOutput::observe(&request, &mut options);
        let (response, fidelity) = engine.respond_with_fidelity(request, options, true).await?;
        let response = projection::response(&response, Some(fidelity))
            .map_err(|error| asked.encoding_error(error, &response.output))?;
        deadline.check(&context, "router", &input.model)?;
        Ok(response)
    }

    pub(crate) fn helper_stream(
        &self,
        request: ChatRequest,
        dialect: Option<ClientDialect>,
    ) -> ChatStreamWithCompletion {
        let router = self.clone();
        let call = self.options.engine_options();
        let (sender, completion) = tokio::sync::oneshot::channel();
        let stream = Box::pin(async_stream::try_stream! {
            let (canonical, mut call, deadline) = prepare_chat(&request, call?)?;
            call.client_dialect = dialect.map(|d| d.id().to_owned());
            let context = call.context.clone();
            let engine = match &router.host {
                Host::Embedded(host) => &host.engine,
                Host::Gateway(http) => {
                    let (policy, url, dialect, body) = router.prepare_remote(http, &canonical, true, dialect)
                        .await.map_err(crate::error::into_router)?;
                    let options = crate::RequestOptions {
                        timeout: deadline.context(&context).timeout,
                        ..router.options.clone()
                    };
                    let mut frames = http.stream::<serde_json::Value>(Ok(url), dialect, Ok(body), Some(canonical.model.clone()), options);
                    let mut decoder = tokedex_codecs::canonical::NativeStreamDecoder::new(policy, request.model.clone());
                    let mut fidelity = None;
                    let mut projector = projection::ChatProjection::default();
                    let mut saw_call = false;
                    let mut project_delta = |value, fidelity: Option<&FidelityDecision>| {
                        let event = tokedex_core::ir::CanonicalStreamEvent::from_value(value)?;
                        saw_call |= matches!(&event.event, tokedex_core::ir::StreamEvent::OutputItemAdded(item) if schema_failure::caller_runs(&item.item));
                        match fidelity {
                            Some(decision) => projector.push(&event, decision.clone()),
                            None => projector.delta(&event),
                        }
                    };
                    while let Some(frame) = frames.next().await {
                        let mut frame = frame.map_err(crate::error::into_router)?;
                        if matches!(dialect, "openai.responses" | "openai.chat-completions")
                            && let Some(value) = frame.as_object_mut().and_then(|fields| fields.remove("x-tokedex-fidelity-v1")) {
                            fidelity = Some(serde_json::from_value(value)
                                .map_err(|_| crate::gateway::invalid("invalid gateway fidelity decision"))?);
                        }
                        if fidelity.is_none() { fidelity = failure_report(&frame, router.options.fidelity); }
                        for value in decoder.push(&frame)? {
                            if let Some(delta) = project_delta(value, fidelity.as_ref())? { yield delta; }
                        }
                    }
                    decoder.done();
                    let (events, completed) = decoder.finish()?;
                    for value in events {
                        if let Some(delta) = project_delta(value, fidelity.as_ref())? { yield delta; }
                    }
                    let completed = tokedex_core::ir::CanonicalResponse::from_value(completed)?;
                    if saw_call && schema_failure::ended(&completed) { Err(schema_failure::error())?; }
                    if schema_failure::ended(&completed) { fidelity = Some(schema_failure::report(router.options.fidelity.unwrap_or_default())); }
                    let _ = sender.send(projection::response(&completed, fidelity)?);
                    return;
                }
            };
            let asked = RequestedOutput::observe(&canonical, &mut call);
            let mut events = engine.stream_with_fidelity(canonical, call, true);
            let mut projection = projection::ChatProjection::default();
            let mut refused = None;
            while let Some(served) = events.next().await {
                let projected = (|| -> Result<_, RouterError> {
                    let served = served.map_err(EngineError::into_router)?;
                    let delta = projection.push(&served.event, served.fidelity)
                        .map_err(|error| asked.event_error(error, &served.event))?;
                    deadline.check(&context, "router", &request.model)?;
                    Ok(delta)
                })();
                match projected {
                    Ok(Some(delta)) => yield delta,
                    Ok(None) => {},
                    // The turn finished: the engine records its usage once the stream ends.
                    Err(error) if schema_failure::is_error(&error) => refused = Some(error),
                    Err(error) => {
                        drop(events);
                        Err::<(), _>(error)?;
                        return;
                    }
                }
            }
            if let Some(error) = refused {
                Err::<(), _>(error)?;
            }
            if let Some(response) = projection.take_completion() { let _ = sender.send(response); }
        });
        ChatStreamWithCompletion { stream, completion }
    }
}

// Charge normalization to the same budget as provider dispatch and body consumption.
// For a stream this runs on first poll, so an unpolled stream owns no active deadline.
fn prepare_chat(
    input: &ChatRequest,
    mut options: tokedex_engine::CallOptions,
) -> Result<
    (
        CanonicalResponseRequest,
        tokedex_engine::CallOptions,
        RequestDeadline,
    ),
    RouterError,
> {
    let deadline = RequestDeadline::new(&options.context);
    let request = projection::request(input)?;
    deadline.check(&options.context, "router", &input.model)?;
    options.context = deadline.context(&options.context);
    Ok((request, options, deadline))
}

impl Router {
    async fn prepare_remote(
        &self,
        http: &crate::gateway::Gateway,
        request: &CanonicalResponseRequest,
        stream: bool,
        explicit: Option<ClientDialect>,
    ) -> Result<
        (
            tokedex_codecs::canonical::NativePolicy,
            reqwest::Url,
            &'static str,
            serde_json::Value,
        ),
        crate::Error,
    > {
        const CHAT: &str = "openai.chat-completions";
        let dialect = if let Some(explicit) = explicit {
            explicit.id()
        } else {
            let rows = self.models().list().await?;
            [
                CHAT,
                "openai.responses",
                "anthropic.messages",
                "google.generate-content",
            ]
            .into_iter()
            .find(|dialect| {
                rows.iter()
                    .any(|r| r.id == request.model && r.client_dialect_id == *dialect)
            })
            .unwrap_or(CHAT)
        };
        let url = match dialect {
            "openai.responses" => http.url("v1/responses"),
            "anthropic.messages" => http.url("v1/messages"),
            "google.generate-content" => http.gemini_url(&request.model, stream)?,
            _ => http.url("v1/chat/completions"),
        };
        let policy = tokedex_codecs::canonical::NativePolicy {
            provider: "tokedex".into(),
            dialect: dialect.into(),
            model: request.model.clone(),
            catalogue_model: None,
            max_output_tokens: None,
            messages_wire: None,
            caller_cache_placement: false,
            messages_thinking_origin: Default::default(),
            request_contract_id: None,
            reviewed_chat: true,
            exact_reasoning_aliases: false,
            chat_media: None,
            responses_cache: None,
            chat_wire: None,
        };
        let canonical = serde_json::json!(request);
        let mut body = tokedex_codecs::canonical::encode_gateway_request(&canonical, &policy)?;
        if dialect != "google.generate-content" {
            body["stream"] = stream.into();
        }
        if dialect == CHAT && stream {
            body["stream_options"] = serde_json::json!({"include_usage":true});
        }
        Ok((policy, url, dialect, body))
    }
}
