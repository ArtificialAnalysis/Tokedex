//! Explicit, bounded tool execution through a Router in either mode.
use crate::{Error, RequestOptions, Router};
use async_trait::async_trait;
use futures::StreamExt;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use std::sync::Arc;
use tokedex_core::types::ChatInput;
use tokedex_core::{
    chat::ChatCallOptions,
    chat_lane::{ChatLane, ChatStreamWithCompletion},
    errors::RouterError,
    run::{OutputRunResult, RunOptions, RunOutputOptions, RunResult},
    run_stream::{RunEventStream, run_stream, run_stream_with_output},
    stream::StreamCallOptions,
    transport::RequestDeadline,
    types::{ChatRequest, ChatResponse},
};

/// Return a buffered tool-run result.
pub async fn run_tools(router: &Router, request: RunRequest) -> Result<RunResult, Error> {
    let call = chat_call_options(&router.options);
    let lane = SdkChatLane::new(router, request.model, request.client_dialect_id);
    let result = tokedex_core::run::run(&lane, request.input, request.options, call).await?;
    lane.check_budget()?;
    Ok(result)
}
/// Run tools and validate the final output as `T`.
pub async fn run_tools_with_output<T: JsonSchema + DeserializeOwned>(
    router: &Router,
    request: RunRequest,
    output: RunOutputOptions,
) -> Result<OutputRunResult<T>, Error> {
    let call = chat_call_options(&router.options);
    let lane = SdkChatLane::new(router, request.model, request.client_dialect_id);
    let result =
        tokedex_core::run::run_with_output(&lane, request.input, request.options, output, call)
            .await?;
    lane.check_budget()?;
    Ok(result)
}
/// Stream tool-run lifecycle events, including a typed terminal result or failure.
/// The operation and its timeout begin when the stream is first polled.
pub fn stream_tools(router: &Router, request: RunRequest) -> RunEventStream<RunResult> {
    let router = router.clone();
    Box::pin(async_stream::stream! {
        let call = stream_call_options(&router.options);
        let lane = SdkChatLane::new(&router, request.model, request.client_dialect_id);
        let mut events = run_stream(&lane, request.input, request.options, call);
        while let Some(event) = events.next().await {
            yield event;
        }
    })
}
/// Stream a tool run ending with validated output of type `T`.
/// Schema preparation and the operation timeout begin on the first poll.
pub fn stream_tools_with_output<T: JsonSchema + DeserializeOwned + Send + 'static>(
    router: &Router,
    request: RunRequest,
    output: RunOutputOptions,
) -> RunEventStream<OutputRunResult<T>> {
    let router = router.clone();
    Box::pin(async_stream::stream! {
        let call = stream_call_options(&router.options);
        let lane = SdkChatLane::new(&router, request.model, request.client_dialect_id);
        let mut events = run_stream_with_output(&lane, request.input, request.options, output, call);
        while let Some(event) = events.next().await {
            yield event;
        }
    })
}

/// Native client dialect used to address a model when running a helper.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize)]
pub enum ClientDialect {
    /// OpenAI Chat Completions.
    #[serde(rename = "openai.chat-completions")]
    ChatCompletions,
    /// OpenAI Responses.
    #[serde(rename = "openai.responses")]
    Responses,
    /// Anthropic Messages.
    #[serde(rename = "anthropic.messages")]
    Messages,
    /// Google GenerateContent.
    #[serde(rename = "google.generate-content")]
    Gemini,
}

impl ClientDialect {
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::ChatCompletions => "openai.chat-completions",
            Self::Responses => "openai.responses",
            Self::Messages => "anthropic.messages",
            Self::Gemini => "google.generate-content",
        }
    }
}

/// One request type for buffered, streamed, and typed-output tool runs.
#[derive(Clone)]
pub struct RunRequest {
    /// The public model ID.
    pub model: String,
    /// The explicit dialect for this model. Omit to select from its published addresses.
    pub client_dialect_id: Option<ClientDialect>,
    /// The prompt or replayable messages.
    pub input: ChatInput,
    /// Tools, loop limits, callbacks, and generation controls.
    pub options: RunOptions,
}
impl RunRequest {
    /// Start a request with default controls and no tools.
    pub fn new(model: impl Into<String>, input: impl Into<ChatInput>) -> Self {
        Self {
            model: model.into(),
            client_dialect_id: None,
            input: input.into(),
            options: RunOptions::default(),
        }
    }
    /// Address a model through a specific native dialect, including unlisted gateway models.
    #[must_use]
    pub fn client_dialect_id(mut self, dialect: ClientDialect) -> Self {
        self.client_dialect_id = Some(dialect);
        self
    }

    /// Set tools, loop limits, callbacks, and generation controls.
    #[must_use]
    pub fn options(mut self, options: RunOptions) -> Self {
        self.options = options;
        self
    }
}

fn chat_call_options(options: &RequestOptions) -> ChatCallOptions {
    ChatCallOptions {
        cancel: options.cancel.clone(),
        timeout: options.timeout,
        fidelity: options.fidelity,
        admit_fidelity: options.admit_fidelity.clone(),
        on_fidelity_decision: options.on_fidelity_decision.clone(),
        ..Default::default()
    }
}
fn stream_call_options(options: &RequestOptions) -> StreamCallOptions {
    StreamCallOptions {
        cancel: options.cancel.clone(),
        timeout: options.timeout,
        fidelity: options.fidelity,
        admit_fidelity: options.admit_fidelity.clone(),
        on_fidelity_decision: options.on_fidelity_decision.clone(),
        ..Default::default()
    }
}

#[derive(Clone)]
struct SdkChatLane {
    router: Router,
    model: String,
    dialect: Option<ClientDialect>,
    /// Every model call a helper makes shares the budget of the call that started it.
    deadline: RequestDeadline,
}
impl SdkChatLane {
    fn new(router: &Router, model: String, dialect: Option<ClientDialect>) -> Self {
        Self {
            router: router.clone(),
            model,
            dialect,
            deadline: RequestDeadline::new(&router.options.context()),
        }
    }
}
#[async_trait]
impl ChatLane for SdkChatLane {
    fn identity(&self) -> Option<(String, String)> {
        Some(("tokedex".into(), self.model.clone()))
    }
    fn clone_lane(&self) -> Arc<dyn ChatLane> {
        Arc::new(self.clone())
    }
    fn check_budget(&self) -> Result<(), RouterError> {
        self.deadline
            .check(&self.router.options.context(), "router", &self.model)
    }
    async fn chat(
        &self,
        mut request: ChatRequest,
        options: ChatCallOptions,
    ) -> Result<ChatResponse, RouterError> {
        request.model = self.model.clone();
        let mut call = self.router.options.clone();
        if let Some(cancel) = options.cancel {
            call.cancel = Some(cancel);
        }
        call.timeout = self.deadline.context(&call.context()).timeout;
        self.router
            .with_options(call)
            .helper_chat(request, self.dialect)
            .await
            .map_err(tokedex_engine::EngineError::into_router)
    }
    fn stream_with_completion(
        &self,
        mut request: ChatRequest,
        options: StreamCallOptions,
    ) -> ChatStreamWithCompletion {
        request.model = self.model.clone();
        let router = self.router.clone();
        let mut call = self.router.options.clone();
        if let Some(cancel) = options.cancel {
            call.cancel = Some(cancel);
        }
        call.timeout = self.deadline.context(&call.context()).timeout;
        router
            .with_options(call)
            .helper_stream(request, self.dialect)
    }
}
