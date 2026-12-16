//! Call language models from Rust with Tokedex, the open-source LLM router from Artificial Analysis.
//!
//! Use one async [`Router`] to call providers directly or through a Tokedex gateway.
//! OpenAI Responses, OpenAI Chat Completions, Anthropic Messages and Gemini GenerateContent
//! each keep their native request and response types.
//!
//! Clones of the router share transport and continuation state. Use [`run_tools`] to execute callbacks.
//! [`Router::batches`] manages jobs through the selected embedded or gateway connection.
//!
//! ```no_run
//! use tokedex::{Router, wire::ChatCompletionsRequest};
//! # async fn example() -> Result<(), Box<dyn std::error::Error>> {
//! let router = Router::builder().build()?;
//! let model = router.models().list().await?.into_iter().next().expect("configure a provider key").id;
//! let request = ChatCompletionsRequest::new(model, vec![tokedex::wire::Message::user("Hello")]);
//! let answer = router.chat().completions().create(request).await?;
//! println!("{:?}", answer.choices);
//! # Ok(()) }
//! ```

#![warn(missing_docs)]

pub mod batch;
mod batch_key;
mod embedded_batch;
mod error;
mod gateway;
mod limits;
mod models;
pub use gateway::{GatewayOptions, ResponseHeadersObserver};
pub use limits::{Budget, Limits, LimitsResource, RateLimit};
pub use models::{
    BatchCapability, BatchStatus, Model, ModelDetail, ModelDiscovery, ModelProfile, ModelProvider,
    ModelRouting, ModelsResource,
};
mod helper_lane;
mod native;
mod options;
pub mod router;
mod secrets;
mod tool_runs;
pub use tool_runs::{
    ClientDialect, RunRequest, run_tools, run_tools_with_output, stream_tools,
    stream_tools_with_output,
};

pub use batch::{
    BatchCallOptions, BatchClientError, BatchFile, BatchItem, BatchJob, BatchOperation,
    BatchResult, BatchResultOptions, BatchSubmission, BatchesResource,
};
pub use error::Error;
pub use futures::StreamExt;
pub use options::{CancellationToken, RequestOptions};
pub use router::{
    ChatInput, ChatResource, ContinuationStoreError, Router, RouterBuilder,
    RouterContinuationOptions, RouterCredentials, RouterCustomInput, RouterCustomModel,
    RouterCustomPrice, RouterCustomProtocol, RouterIdentitySource, RouterIdentityTokenRead,
    RouterLifecycleObserver, RouterOptions,
};
pub use tokedex_core::errors::{
    DocumentInputError, FidelityError, FidelityPhase, RouterError, RouterErrorData,
};
pub use tokedex_core::ir::{
    Fidelity, FidelityDecision, FidelityDegradation, FidelityPolicy, FidelityReasoningChange,
    FidelityReasoningMode, FidelityReasoningSettings, ReasoningDisplay, ReasoningEffort,
    ReasoningSummary,
};
pub use tokedex_core::messages::{image_base64, image_bytes, image_url, text};
pub use tokedex_core::provider::{FidelityAdmission, FidelityObserver};
pub use tokedex_core::run::{OutputRunResult, RunOptions, RunOutputOptions, RunResult};
pub use tokedex_core::run_stream::{RunEvent, RunEventStream};
pub use tokedex_core::tools::{nullable_schema, tool};
pub use tokedex_core::types::{
    AssistantMessage, BinarySource, ChatStreamOptions, ContentPart, InputModality, Message,
    MessageContent, PromptCacheBreakpoint, PromptCacheBreakpointKind,
    ReasoningEffort as NamedReasoningEffort, VideoMetadata,
};
pub use tokedex_engine::{
    GatewayError, GatewayErrorKind, InputTokenCount, PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER,
    ProviderNotServed, Served, ServedObserver,
};

/// Telemetry configuration, sinks, and wire validation.
pub use tokedex_telemetry as telemetry;

/// The facade's most common names, for a glob import.
pub mod prelude {
    pub use crate::{
        RequestOptions, Router, RouterOptions, StreamExt,
        wire::{ChatCompletionsRequest, MessagesRequest, ResponsesRequest},
    };
}

pub use native::{
    ChatCompletionsResource, ChatCompletionsStream, GenerateContentResource, GenerateContentStream,
    MessagesResource, MessagesStream, NativeResponseStream, ParsedResponse, ResponsesResource,
    wire,
};
