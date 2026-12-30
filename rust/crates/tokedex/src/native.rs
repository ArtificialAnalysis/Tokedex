//! Familiar public client dialects over the in-process compiled engine.
use crate::{Error, RequestOptions, Router, router::Host};
use futures::{Stream, StreamExt};
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::pin::Pin;
use tokedex_codecs::public_wire as codecs;
use tokedex_core::ir::{
    CanonicalResponseRequest, CanonicalStreamEvent, FidelityDecision, ModelStreamEvent,
};
use tokedex_engine::RequestedOutput;

/// Tell the caller what the answer they read leaves out or reads differently.
fn report_projection(options: &RequestOptions, report: &FidelityDecision) {
    if (tokedex_engine::has_output_omission(report) || tokedex_engine::reports_answer(report))
        && let Some(observer) = &options.on_response_projection_report
    {
        observer(report.clone());
    }
}

/// Native Responses request, response, and event types.
pub mod wire {
    use serde_json::Value;
    pub use tokedex_codecs::public_wire::request_types::*;
    pub use tokedex_codecs::public_wire::{
        ChatChoice, ChatChunk, ChatChunkChoice, ChatCompletion, Content, EventViewError,
        ExtensionBlock, ExtensionTool, Extra, Message, MessagesCreditMode, MessagesCreditToken,
        MessagesDeltaRef, MessagesEvent, MessagesEventKind, MessagesEventView, MessagesFallbacks,
        MessagesMessageRef, MessagesResponse, NamedToolChoice, Presence, ReasoningDisplay,
        ReasoningEffort, ReasoningSummary, Response, ResponseEvent, ResponseEventKind,
        ResponseEventView, ResponseItem, ResponsesInput, Tool, ToolChoice, ToolChoiceMode, Usage,
    };

    /// A native request body: the typed request, or JSON as the caller wrote it.
    ///
    /// The native `create`, `stream` and `count_tokens` methods take either through
    /// `Into`. A gateway client sends JSON unchanged, so the gateway admits or refuses
    /// it exactly as it would curl's body; an embedded router reads it as the typed
    /// request and refuses JSON that is not one.
    #[derive(Clone, Debug, PartialEq)]
    pub enum RequestBody<T> {
        /// A typed request, sent as its native JSON.
        Typed(T),
        /// A native JSON body, sent as written.
        Json(Value),
    }
    impl<T> From<Value> for RequestBody<T> {
        fn from(body: Value) -> Self {
            Self::Json(body)
        }
    }
    macro_rules! typed_body {
        ($($request:ty),*) => {$(
            impl From<$request> for RequestBody<$request> {
                fn from(request: $request) -> Self {
                    Self::Typed(request)
                }
            }
        )*};
    }
    typed_body!(
        ResponsesRequest,
        MessagesRequest,
        ChatCompletionsRequest,
        GeminiRequest
    );
}
/// An owned stream of native Responses events. Dropping it releases the operation.
pub type NativeResponseStream =
    Pin<Box<dyn Stream<Item = Result<wire::ResponseEvent, Error>> + Send>>;
/// An owned stream of native Messages events.
pub type MessagesStream = Pin<Box<dyn Stream<Item = Result<wire::MessagesEvent, Error>> + Send>>;
/// An owned stream of native Chat completion chunks.
pub type ChatCompletionsStream = Pin<Box<dyn Stream<Item = Result<wire::ChatChunk, Error>> + Send>>;

impl Router {
    /// Native OpenAI Responses requests and results.
    pub fn responses(&self) -> ResponsesResource<'_> {
        ResponsesResource { router: self }
    }
    /// Native Anthropic Messages requests and results.
    pub fn messages(&self) -> MessagesResource<'_> {
        MessagesResource { router: self }
    }
}
/// Native OpenAI Responses operations.
pub struct ResponsesResource<'a> {
    pub(crate) router: &'a Router,
}
/// A native Responses result and its locally validated JSON output, when present.
#[derive(Clone, Debug)]
pub struct ParsedResponse<T> {
    /// The complete native response, including refusals, tool calls and usage.
    pub response: wire::Response,
    /// The validated assistant output. Refusals, incomplete responses and tool-only turns have none.
    pub output_parsed: Option<T>,
}

fn completed_output_text(response: &wire::Response) -> Option<String> {
    if response.status != "completed" {
        return None;
    }
    let mut text = None::<String>;
    for item in &response.output {
        if item.kind != "message"
            || item.role.as_deref() != Some("assistant")
            || item.fields.get("phase").and_then(Value::as_str) == Some("commentary")
            || item.fields.get("status").and_then(Value::as_str) != Some("completed")
        {
            continue;
        }
        if let Some(wire::Content::Blocks(parts)) = &item.content {
            for part in parts {
                match part {
                    wire::ContentBlock::Refusal { .. } => return None,
                    wire::ContentBlock::OutputText { text: value, .. } => {
                        text.get_or_insert_with(String::new).push_str(value);
                    }
                    _ => {}
                }
            }
        }
    }
    text
}

/// Native Anthropic Messages operations.
pub struct MessagesResource<'a> {
    pub(crate) router: &'a Router,
}
/// Native OpenAI Chat Completions operations.
pub struct ChatCompletionsResource<'a> {
    pub(crate) router: &'a Router,
}

impl<T: serde::Serialize + DeserializeOwned> wire::RequestBody<T> {
    /// The typed request an embedded router reads.
    fn typed(self) -> Result<T, Error> {
        match self {
            Self::Typed(request) => Ok(request),
            Self::Json(body) => serde_json::from_value(body).map_err(|error| {
                tokedex_codecs::canonical::unsupported(
                    "$",
                    &format!("invalid native request: {error}"),
                )
                .into()
            }),
        }
    }
    /// Check raw declarations before typed decoding can reject or discard them.
    /// Typed requests go through the same check in the native codec.
    fn checked_native(self, dialect: &str) -> Result<T, Error> {
        if let Self::Json(body) = &self {
            codecs::web_search::validate_search(body, dialect)?;
        }
        self.typed()
    }
    /// The body a gateway receives: JSON as written, or the typed request's native JSON.
    fn native(self) -> Result<Value, Error> {
        match self {
            Self::Typed(request) => Ok(codecs::request_value(&request)?),
            Self::Json(body) => Ok(body),
        }
    }
    /// A gateway request body. The gateway admits or refuses every member;
    /// only the delivery the method selects is stated here.
    fn gateway_body(self, stream: bool) -> Result<Value, Error> {
        let mut body = self.native()?;
        if body.get("stream") == Some(&Value::Bool(!stream)) {
            return Err(tokedex_codecs::canonical::unsupported(
                "$.stream",
                "streaming is selected by the resource method",
            )
            .into());
        }
        if stream && let Some(members) = body.as_object_mut() {
            members.insert("stream".into(), Value::Bool(true));
        }
        Ok(body)
    }
}

fn provider_body<T: serde::Serialize>(input: &T) -> Result<Value, Error> {
    let mut body = codecs::request_value(input)?;
    if let Some(task) = body
        .as_object_mut()
        .and_then(|body| body.remove("task_type"))
        && task != "general"
    {
        let (code, message) = if task.is_string() {
            (
                "UnsupportedTaskType",
                "compiled router task_type is unsupported",
            )
        } else {
            (
                "InvalidTaskType",
                "compiled router task_type must be a string",
            )
        };
        return Err(
            tokedex_engine::EngineError::Gateway(tokedex_engine::GatewayError {
                kind: tokedex_engine::GatewayErrorKind::BadRequest,
                message: message.into(),
                code: Some(code.into()),
            })
            .into(),
        );
    }
    Ok(body)
}

fn request_body<T: serde::Serialize>(input: &T, stream: bool) -> Result<Value, Error> {
    let mut body = provider_body(input)?;
    if body
        .get("stream")
        .is_some_and(|value| value != &Value::Bool(stream))
    {
        return Err(tokedex_codecs::canonical::unsupported(
            "$.stream",
            "streaming is selected by the resource method",
        )
        .into());
    }
    if stream {
        body["stream"] = Value::Bool(true);
    }
    Ok(body)
}
fn request<T: serde::Serialize>(
    input: &T,
    stream: bool,
    decode: fn(&Value) -> Result<CanonicalResponseRequest, tokedex_core::errors::RouterError>,
) -> Result<CanonicalResponseRequest, Error> {
    Ok(decode(&request_body(input, stream)?)?)
}
fn options(router: &Router, dialect: &str) -> Result<tokedex_engine::CallOptions, Error> {
    let mut options = router.options.engine_options()?;
    options.client_dialect = Some(dialect.into());
    Ok(options)
}
fn failed<T: Send + 'static>(error: Error) -> Pin<Box<dyn Stream<Item = Result<T, Error>> + Send>> {
    Box::pin(futures::stream::once(async { Err(error) }))
}
fn stream<T: Send + 'static>(
    engine: &tokedex_engine::CompiledEngine,
    input: Result<CanonicalResponseRequest, Error>,
    mut options: tokedex_engine::CallOptions,
    mut project: impl FnMut(
        &CanonicalStreamEvent,
        &tokedex_core::ir::FidelityDecision,
    ) -> Result<Vec<T>, tokedex_core::errors::RouterError>
    + Send
    + 'static,
) -> Pin<Box<dyn Stream<Item = Result<T, Error>> + Send>> {
    let engine = engine.clone();
    Box::pin(async_stream::try_stream! {
        let input = input?;
        let asked = RequestedOutput::observe(&input, &mut options);
        let mut events = engine.stream_with_fidelity(input, options, false);
        while let Some(event) = events.next().await {
            let projected = event.map_err(Error::from).and_then(|mut event| {
                // Strict v1 stream readers accept the explanation but not the
                // structured settings. Only narrow the event's owned decision.
                for change in &mut event.fidelity.degradations {
                    change.reasoning = None;
                }
                project(&event.event, &event.fidelity)
                    .map_err(|error| asked.event_error(error, &event.event).into())
            });
            match projected {
                Ok(values) => for value in values { yield value; },
                Err(error) => {
                    drop(events);
                    Err::<(), _>(error)?;
                    return;
                }
            }
        }
    })
}
/// The request facts the Responses egress depends on.
fn responses_egress(input: &wire::ResponsesRequest) -> codecs::ResponsesEgressOptions {
    codecs::ResponsesEgressOptions {
        encrypted_reasoning_requested: input.include.as_ref().is_some_and(|include| {
            include
                .iter()
                .any(|entry| entry == "reasoning.encrypted_content")
        }),
    }
}
impl ResponsesResource<'_> {
    /// Create a native Responses result, with Router-owned continuation IDs.
    pub async fn create(
        &self,
        input: impl Into<wire::RequestBody<wire::ResponsesRequest>>,
    ) -> Result<wire::Response, Error> {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http
                    .post(
                        http.url("v1/responses"),
                        "openai.responses",
                        input.gateway_body(false)?,
                        None,
                        &self.router.options,
                    )
                    .await;
            }
        };
        let input = input.typed()?;
        let model = input.model.clone();
        let egress = responses_egress(&input);
        let mut call = options(self.router, "openai.responses")?;
        let request = crate::secrets::bind(request_body(&input, false)?, &mut call)?;
        let asked = RequestedOutput::observe(&request, &mut call);
        let (response, fidelity) = engine.respond_with_fidelity(request, call, false).await?;
        let mut response = codecs::encode_responses_response_with(&response, &model, egress)
            .map_err(|error| asked.encoding_error(error, &response.output))?;
        report_projection(&self.router.options, &fidelity);
        if fidelity.policy == tokedex_core::ir::FidelityPolicy::BestEffort
            || tokedex_engine::reports_answer(&fidelity)
        {
            response.fields.insert(
                "x-tokedex-fidelity-v1".into(),
                serde_json::to_value(fidelity).expect("fidelity is JSON"),
            );
        }
        Ok(response)
    }
    /// Generate a native Responses result and deserialize its completed output as `T`.
    /// This sets `text.format` from the schema and preserves all other request controls.
    pub async fn parse<T: JsonSchema + DeserializeOwned>(
        &self,
        mut input: wire::ResponsesRequest,
    ) -> Result<ParsedResponse<T>, Error> {
        let context = self.router.options.context();
        let model = input.model.clone();
        let deadline = tokedex_core::transport::RequestDeadline::new(&context);
        deadline
            .wait(&context, "tokedex", &model, async {
                let mut text = match input.text {
                    wire::Presence::Value(text) => text,
                    wire::Presence::Absent | wire::Presence::Null => Default::default(),
                };
                if text.format.is_some()
                    || text.fields.contains_key("format")
                    || input.fields.contains_key("text")
                {
                    return Err(
                        crate::gateway::invalid("responses.parse supplies text.format").into(),
                    );
                }
                let schema = tokedex_core::tools::schema_for::<T>();
                if !schema.strict_compatible || schema.json_schema["type"] != "object" {
                    return Err(crate::gateway::invalid(
                        "responses.parse requires a strict-compatible object schema",
                    )
                    .into());
                }
                let parse = tokedex_core::structured::output_parser::<T>()?;
                text.format = Some(serde_json::json!({
                    "type": "json_schema",
                    "name": "response",
                    "strict": true,
                    "schema": schema.json_schema,
                }));
                input.text = wire::Presence::Value(text);
                let response = self.create(input).await?;
                let output_parsed = completed_output_text(&response)
                    .as_deref()
                    .map(parse)
                    .transpose()
                    .map_err(Error::StructuredOutput)?;
                Ok(ParsedResponse {
                    response,
                    output_parsed,
                })
            })
            .await
    }
    /// Stream native Responses lifecycle and content events.
    pub fn stream(
        &self,
        input: impl Into<wire::RequestBody<wire::ResponsesRequest>>,
    ) -> NativeResponseStream {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http.stream(
                    Ok(http.url("v1/responses")),
                    "openai.responses",
                    input.gateway_body(true),
                    None,
                    self.router.options.clone(),
                );
            }
        };
        let input = match input.typed() {
            Ok(input) => input,
            Err(error) => return failed(error),
        };
        let model = input.model.clone();
        let egress = responses_egress(&input);
        let mut decision_attached = false;
        let mut call = match options(self.router, "openai.responses") {
            Ok(call) => call,
            Err(err) => return failed(err),
        };
        let input = request_body(&input, true)
            .and_then(|request| crate::secrets::bind(request, &mut call).map_err(Error::from));
        stream(engine, input, call, move |event, fidelity| {
            let mut events = codecs::encode_responses_event_with(event, &model, egress)?;
            if (fidelity.policy == tokedex_core::ir::FidelityPolicy::BestEffort
                && !decision_attached
                || matches!(event.kind(), "response.completed" | "response.incomplete")
                    && tokedex_engine::reports_answer(fidelity))
                && !events.is_empty()
            {
                decision_attached = true;
                for event in &mut events {
                    event.fields.insert(
                        "x-tokedex-fidelity-v1".into(),
                        serde_json::to_value(fidelity).expect("fidelity is JSON"),
                    );
                }
            }
            Ok(events)
        })
    }
}
impl MessagesResource<'_> {
    fn prepare(
        &self,
        input: &wire::MessagesRequest,
        streaming: bool,
    ) -> Result<(CanonicalResponseRequest, tokedex_engine::CallOptions), Error> {
        let body = request_body(input, streaming)?;
        let mut options = options(self.router, "anthropic.messages")?;
        let snapshot = std::sync::Arc::new(crate::secrets::messages(
            body,
            &mut options,
            &self.router.options.headers,
        )?);
        let request = snapshot.request().clone();
        options.messages_request = Some(snapshot);
        Ok((request, options))
    }
    /// Count admitted input tokens without generating output or storing a conversation.
    /// The result marks local estimates and carries any disclosed fidelity decision.
    /// Embedded counts report explicit best effort, transformations and notices.
    /// Gateway counts return the gateway's report when present. An absent report
    /// does not guarantee that all controls were preserved.
    pub async fn count_tokens(
        &self,
        input: impl Into<wire::RequestBody<wire::MessagesRequest>>,
    ) -> Result<crate::InputTokenCount, Error> {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                let response = http
                    .send(
                        http.url("v1/messages/count_tokens"),
                        "anthropic.messages",
                        tokedex_core::transport::HttpMethod::Post,
                        input.gateway_body(false)?,
                        None,
                        &self.router.options,
                    )
                    .await?;
                let estimated = response.headers.iter().any(|(k, v)| {
                    k.eq_ignore_ascii_case("x-tokedex-token-count") && v == "estimated"
                });
                let fidelity = response
                    .headers
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case("x-tokedex-fidelity-v1"))
                    .map(|(_, header)| {
                        let invalid = || crate::gateway::invalid("invalid gateway fidelity report");
                        let report: Value = serde_json::from_str(header).map_err(|_| invalid())?;
                        tokedex_core::ir::validate_canonical_value(
                            "fidelityDecisionSchema",
                            &report,
                        )
                        .map_err(|_| invalid())?;
                        serde_json::from_value(report).map_err(|_| invalid())
                    })
                    .transpose()?;
                #[derive(serde::Deserialize)]
                struct Count {
                    input_tokens: u64,
                }
                return Ok(crate::InputTokenCount {
                    fidelity,
                    input_tokens: http.read::<Count>(response).await?.input_tokens,
                    estimated,
                });
            }
        };
        let input = input.checked_native("anthropic.messages")?;
        for key in ["fallbacks", "fallback_credit_token"] {
            if input.fields.get(key).is_some_and(|value| !value.is_null())
                || (key == "fallbacks" && input.fallbacks.as_ref().is_some())
                || (key == "fallback_credit_token"
                    && input.fallback_credit_token.as_ref().is_some())
            {
                return Err(tokedex_codecs::canonical::unsupported(
                    &format!("$.{key}"),
                    "generation-only control on token counting",
                )
                .into());
            }
        }
        let (request, options) = self.prepare(&input, false)?;
        Ok(engine.count_tokens(request, options).await?)
    }
    /// Create a native Messages result while retaining ordered thinking and tool blocks.
    pub async fn create(
        &self,
        input: impl Into<wire::RequestBody<wire::MessagesRequest>>,
    ) -> Result<wire::MessagesResponse, Error> {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http
                    .post(
                        http.url("v1/messages"),
                        "anthropic.messages",
                        input.gateway_body(false)?,
                        None,
                        &self.router.options,
                    )
                    .await;
            }
        };
        let input = input.checked_native("anthropic.messages")?;
        let model = input.model.clone();
        let (request, mut options) = self.prepare(&input, false)?;
        let snapshot = options
            .messages_request
            .clone()
            .expect("Messages preparation retains syntax");
        let asked = RequestedOutput::observe(&request, &mut options);
        let (response, report) = engine
            .respond_with_fidelity(request, options, false)
            .await?;
        let reply = match snapshot.take_native_response()? {
            Some(native) => native,
            None => codecs::encode_messages_response(&response, &model)
                .map_err(|error| asked.encoding_error(error, &response.output))?,
        };
        report_projection(&self.router.options, &report);
        Ok(reply)
    }
    /// Stream native Messages lifecycle, block, and usage events.
    pub fn stream(
        &self,
        input: impl Into<wire::RequestBody<wire::MessagesRequest>>,
    ) -> MessagesStream {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http.stream(
                    Ok(http.url("v1/messages")),
                    "anthropic.messages",
                    input.gateway_body(true),
                    None,
                    self.router.options.clone(),
                );
            }
        };
        let input = match input.checked_native("anthropic.messages") {
            Ok(input) => input,
            Err(error) => return failed(error),
        };
        let mut projector = codecs::MessagesProjector::new(input.model.clone());
        let (request, options) = match self.prepare(&input, true) {
            Ok((request, options)) => (Ok(request), options),
            Err(error) => return failed(error),
        };
        let snapshot = options.messages_request.clone();
        stream(engine, request, options, move |event, fidelity| {
            if let Some(snapshot) = &snapshot
                && let Some(events) = snapshot.take_native_events()?
            {
                return Ok(events);
            }
            let mut events = projector.project(event)?;
            if tokedex_engine::has_output_omission(fidelity)
                || tokedex_engine::reports_answer(fidelity)
            {
                for event in &mut events {
                    if matches!(event.kind.as_str(), "message_delta" | "error") {
                        event.fidelity = Some(fidelity.clone());
                    }
                }
            }
            Ok(events)
        })
    }
}
impl ChatCompletionsResource<'_> {
    /// Create a native Chat completion with choices and an assistant message.
    pub async fn create(
        &self,
        input: impl Into<wire::RequestBody<wire::ChatCompletionsRequest>>,
    ) -> Result<wire::ChatCompletion, Error> {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http
                    .post(
                        http.url("v1/chat/completions"),
                        "openai.chat-completions",
                        input.gateway_body(false)?,
                        None,
                        &self.router.options,
                    )
                    .await;
            }
        };
        let input = input.checked_native("openai.chat-completions")?;
        let model = input.model.clone();
        let request = request(&input, false, codecs::decode_chat_request)?;
        let mut call = options(self.router, "openai.chat-completions")?;
        let asked = RequestedOutput::observe(&request, &mut call);
        let (response, fidelity) = engine.respond_with_fidelity(request, call, false).await?;
        let mut wire = codecs::encode_chat_response(&response, &model)
            .map_err(|error| asked.encoding_error(error, &response.output))?;
        if tokedex_core::schema_failure::reported(&fidelity) {
            wire.fields
                .insert("x-tokedex-fidelity-v1".into(), serde_json::json!(fidelity));
        }
        report_projection(&self.router.options, &fidelity);
        Ok(wire)
    }
    /// Stream native Chat completion chunks. Transport-only `[DONE]` is not an SDK item.
    pub fn stream(
        &self,
        input: impl Into<wire::RequestBody<wire::ChatCompletionsRequest>>,
    ) -> ChatCompletionsStream {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http.stream(
                    Ok(http.url("v1/chat/completions")),
                    "openai.chat-completions",
                    input.gateway_body(true),
                    None,
                    self.router.options.clone(),
                );
            }
        };
        let input = match input.checked_native("openai.chat-completions") {
            Ok(input) => input,
            Err(error) => return failed(error),
        };
        let mut projector = codecs::ChatProjector::new(input.model.clone());
        stream(
            engine,
            request(&input, true, codecs::decode_chat_request),
            match options(self.router, "openai.chat-completions") {
                Ok(call) => call,
                Err(err) => return failed(err),
            },
            move |event, fidelity| {
                let mut chunks = projector.project(event)?;
                if matches!(event.kind(), "response.completed" | "response.incomplete")
                    && (tokedex_engine::has_output_omission(fidelity)
                        || tokedex_engine::reports_answer(fidelity))
                    && let Some(last) = chunks.last()
                {
                    chunks.push(wire::ChatChunk {
                        id: last.id.clone(),
                        object: last.object.clone(),
                        created: last.created,
                        model: last.model.clone(),
                        choices: Vec::new(),
                        usage: Default::default(),
                        fidelity: Some(fidelity.clone()),
                    });
                }
                Ok(chunks)
            },
        )
    }
}

/// Gemini generateContent operations.
pub struct GenerateContentResource<'a> {
    router: &'a Router,
}
/// Native Gemini streaming chunks.
pub type GenerateContentStream =
    Pin<Box<dyn Stream<Item = Result<wire::GeminiResponse, Error>> + Send>>;
impl Router {
    /// Native Gemini requests, results, and streaming chunks.
    pub fn generate_content(&self) -> GenerateContentResource<'_> {
        GenerateContentResource { router: self }
    }
}
impl GenerateContentResource<'_> {
    /// Generate content using a public model and Gemini request body.
    pub async fn create(
        &self,
        model: &str,
        input: impl Into<wire::RequestBody<wire::GeminiRequest>>,
    ) -> Result<wire::GeminiResponse, Error> {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http
                    .post(
                        http.gemini_url(model, false)?,
                        "google.generate-content",
                        input.native()?,
                        Some(model),
                        &self.router.options,
                    )
                    .await;
            }
        };
        let body = provider_body(&input.checked_native("google.generate-content")?)?;
        let contract = engine.gemini_contract(model)?;
        let request = codecs::decode_gemini_request(&body, model, false, &contract)?;
        let mut call = options(self.router, "google.generate-content")?;
        let asked = RequestedOutput::observe(&request, &mut call);
        let response = engine.respond_invocation(request, call).await?;
        if let Some(report) = &response.fidelity {
            report_projection(&self.router.options, report);
        }
        let output = || response.responses.iter().flat_map(|each| &each.output);
        let body = codecs::encode_gemini_invocation(&response)
            .map_err(|error| asked.encoding_error(error, output()))?;
        serde_json::from_value(body)
            .map_err(|_| crate::gateway::invalid("invalid projected Gemini response").into())
    }
    /// Stream content using Gemini's streamGenerateContent response grammar.
    pub fn stream(
        &self,
        model: &str,
        input: impl Into<wire::RequestBody<wire::GeminiRequest>>,
    ) -> GenerateContentStream {
        let input = input.into();
        let engine = match &self.router.host {
            Host::Embedded(host) => &host.engine,
            Host::Gateway(http) => {
                return http.stream(
                    http.gemini_url(model, true),
                    "google.generate-content",
                    input.native(),
                    Some(model.to_owned()),
                    self.router.options.clone(),
                );
            }
        };
        let body = input
            .checked_native("google.generate-content")
            .and_then(|input| provider_body(&input));
        let request = body.and_then(|body| {
            let contract = engine.gemini_contract(model)?;
            Ok(codecs::decode_gemini_request(
                &body, model, true, &contract,
            )?)
        });
        let engine = engine.clone();
        let options = options(self.router, "google.generate-content");
        let observed = self.router.options.clone();
        Box::pin(async_stream::try_stream! {
            let mut projector=codecs::GeminiInvocationProjector::default();
            let (request, mut options) = (request?, options?);
            let asked = RequestedOutput::observe(&request, &mut options);
            let mut events=engine.stream_invocation(request,options);
            while let Some(event)=events.next().await{
                let event = event?;
                if let ModelStreamEvent::Response(event) = &event
                    && let Some(report) = &event.fidelity
                {
                    report_projection(&observed, report);
                }
                let chunks = projector.project(&event).map_err(|error| match &event {
                    ModelStreamEvent::Response(event) => asked.event_error(error, &event.event),
                    ModelStreamEvent::Completed(_) => error,
                })?;
                for chunk in chunks{
                    yield serde_json::from_value(chunk).map_err(|_|crate::gateway::invalid("invalid projected Gemini chunk"))?;
                }
            }
        })
    }
}
