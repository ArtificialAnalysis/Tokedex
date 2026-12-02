//! The `run_stream()` call surface — bounded orchestration as typed events.
//!
//! Each model step uses the ordinary streaming runner, so routing, hooks,
//! failover, cache lookup, cancellation, sinks, and completion assembly remain
//! shared with [`crate::stream::stream`]. Tool calls execute sequentially after
//! their complete indexed fragments have arrived. Expected failures are
//! terminal events and the stream then closes normally.

use std::pin::Pin;
use std::sync::Arc;

use async_stream::stream;
use futures::{Stream, StreamExt};
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::chat_lane::ChatLane;
use crate::errors::{NetworkErrorSubkind, RouterError, RouterErrorData};
use crate::internal::run_loop::{ModelCalls, cancellation_error, execute};
#[cfg(test)]
use crate::router::TokedexRouter;
use crate::run::{
    OutputRunResult, PreparedRunOutput, RunOptions, RunOutputOptions, RunResult, RunStep,
    complete_output_result, prepare_run_output, validate_max_steps,
};
use crate::stream::StreamCallOptions;
use crate::types::{ChatDelta, ChatInput, ToolCall};

/// Whether a streamed model call belongs to the agent loop or the dedicated
/// typed-output finalizer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunModelPhase {
    /// The ordinary agent/tool loop.
    Agent,
    /// The dedicated, tool-free structured-output call.
    Output,
}

/// One event from a streamed run.
///
/// `R` is the terminal result type: [`RunResult`] for schema-less runs and
/// [`OutputRunResult<T>`] for runs with typed output. No partial delta carries
/// `T`; typed output exists only in `run.completed`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum RunEvent<R> {
    /// A model step is about to open its stream.
    #[serde(rename = "model.started")]
    ModelStarted {
        /// Zero-based model-call index.
        step_number: u32,
        /// Agent or output-finalization phase.
        phase: RunModelPhase,
    },
    /// A visible, post-hook model delta.
    #[serde(rename = "model.delta")]
    ModelDelta {
        /// Zero-based model-call index.
        step_number: u32,
        /// Agent or output-finalization phase.
        phase: RunModelPhase,
        /// The ordinary canonical chat delta.
        delta: ChatDelta,
    },
    /// Tool arguments validated and callback execution is about to begin.
    #[serde(rename = "tool.started")]
    ToolStarted {
        /// The model step that emitted the call.
        step_number: u32,
        /// Fully assembled canonical tool call.
        tool_call: ToolCall,
    },
    /// A tool callback completed successfully.
    #[serde(rename = "tool.completed")]
    ToolCompleted {
        /// The model step that emitted the call.
        step_number: u32,
        /// Fully assembled canonical tool call.
        tool_call: ToolCall,
        /// JSON-compatible callback result.
        result: Value,
    },
    /// Tool lookup, validation, or execution failed.
    #[serde(rename = "tool.failed")]
    ToolFailed {
        /// The model step that emitted the call.
        step_number: u32,
        /// Fully assembled canonical tool call.
        tool_call: ToolCall,
        /// Portable error projection.
        error: RouterErrorData,
    },
    /// A replayable model step is complete.
    #[serde(rename = "step.completed")]
    StepCompleted {
        /// The completed response and executed calls.
        step: RunStep,
    },
    /// The single successful terminal event, including `max_steps`.
    #[serde(rename = "run.completed")]
    RunCompleted {
        /// Buffered terminal result accumulated while streaming.
        result: R,
    },
    /// The single non-cancellation failure terminal event.
    #[serde(rename = "run.failed")]
    RunFailed {
        /// Portable error projection.
        error: RouterErrorData,
    },
    /// The single cancellation terminal event.
    #[serde(rename = "run.cancelled")]
    RunCancelled {
        /// Always a `Network/Abort` projection.
        error: RouterErrorData,
    },
}

/// A run event stream. Classified runtime errors are represented by terminal
/// events, after which the stream closes normally.
pub type RunEventStream<R> = Pin<Box<dyn Stream<Item = RunEvent<R>> + Send>>;

/// Stream bounded multi-step orchestration without a typed terminal schema.
pub fn run_stream(
    router: &dyn ChatLane,
    input: impl Into<ChatInput>,
    opts: RunOptions,
    call_opts: StreamCallOptions,
) -> RunEventStream<RunResult> {
    run_stream_inner(
        router,
        input.into(),
        opts,
        call_opts,
        Ok((None, Arc::new(Ok))),
    )
}

/// Stream bounded orchestration with a dedicated typed terminal-output phase.
///
/// Raw JSON remains visible as ordinary `model.delta` events in the `output`
/// phase. It is decoded and validated only after that step completes, and `T`
/// appears only in the terminal `run.completed` result.
pub fn run_stream_with_output<T>(
    router: &dyn ChatLane,
    input: impl Into<ChatInput>,
    opts: RunOptions,
    output_opts: RunOutputOptions,
    call_opts: StreamCallOptions,
) -> RunEventStream<OutputRunResult<T>>
where
    T: JsonSchema + DeserializeOwned + Send + 'static,
{
    let prepared = prepare_run_output::<T>(output_opts).map(|prepared| {
        let validator = prepared.validator.clone();
        let complete: CompleteResult<OutputRunResult<T>> =
            Arc::new(move |result| complete_output_result::<T>(result, &validator));
        (Some(prepared), complete)
    });
    run_stream_inner(router, input.into(), opts, call_opts, prepared)
}

type CompleteResult<R> = Arc<dyn Fn(RunResult) -> Result<R, RouterError> + Send + Sync>;

fn run_stream_inner<R>(
    router: &dyn ChatLane,
    input: ChatInput,
    opts: RunOptions,
    call_opts: StreamCallOptions,
    preparation: Result<(Option<PreparedRunOutput>, CompleteResult<R>), RouterError>,
) -> RunEventStream<R>
where
    R: Send + 'static,
{
    let router = router.clone_lane();
    Box::pin(stream! {
        if is_cancelled(call_opts.cancel.as_ref()) {
            yield RunEvent::RunCancelled {
                error: cancellation_error(router.as_ref(), "runStream").to_data(),
            };
            return;
        }
        let max_steps = match validate_max_steps(&opts, "runStream") {
            Ok(max_steps) => max_steps,
            Err(error) => {
                yield RunEvent::RunFailed { error: error.to_data() };
                return;
            }
        };
        let (prepared_output, complete_result) = match preparation {
            Ok(prepared) => prepared,
            Err(error) => {
                yield RunEvent::RunFailed { error: error.to_data() };
                return;
            }
        };
        let mut events = execute(
            router.clone(), input, opts, ModelCalls::Streamed(call_opts.clone()),
            max_steps, prepared_output, complete_result,
        );
        while let Some(event) = events.next().await {
            match event {
                Ok(event) => yield event,
                Err(error) => {
                    // Release upstream state before exposing the terminal event,
                    // even if the caller retains the finished stream.
                    drop(events);
                    yield terminal_error_event(router.as_ref(), &call_opts, error);
                    return;
                }
            }
        }
    })
}

fn is_cancelled(cancel: Option<&CancellationToken>) -> bool {
    cancel.is_some_and(CancellationToken::is_cancelled)
}

fn terminal_error_event<R>(
    router: &dyn ChatLane,
    call_opts: &StreamCallOptions,
    error: RouterError,
) -> RunEvent<R> {
    if is_cancelled(call_opts.cancel.as_ref())
        || matches!(
            error,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                ..
            }
        )
    {
        let error = if is_cancelled(call_opts.cancel.as_ref()) {
            cancellation_error(router, "runStream").to_data()
        } else {
            error.to_data()
        };
        RunEvent::RunCancelled { error }
    } else {
        RunEvent::RunFailed {
            error: error.to_data(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::{CapabilitySet, ProviderCapability};
    use crate::hooks::{Hook, HookCtx};
    use crate::provider::{ChatStream, Provider, RequestContext};
    use crate::router::{Route, RouterConfig, create_router};
    use crate::tools::tool;
    use crate::types::{ChatRequest, ChatResponse, FinishReason, ToolCallDelta, Usage};
    use async_trait::async_trait;

    struct DeltaProvider {
        capabilities: CapabilitySet,
        deltas: Vec<ChatDelta>,
    }

    #[async_trait]
    impl Provider for DeltaProvider {
        fn name(&self) -> &str {
            "scripted"
        }

        fn capabilities(&self) -> &CapabilitySet {
            &self.capabilities
        }

        fn implements_method_capability(&self, capability: ProviderCapability) -> bool {
            capability == ProviderCapability::Streaming
        }

        async fn chat(
            &self,
            _request: ChatRequest,
            _context: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("run_stream tests only use stream()")
        }

        fn stream(&self, _request: ChatRequest, _context: RequestContext) -> ChatStream {
            Box::pin(futures::stream::iter(
                self.deltas.clone().into_iter().map(Ok),
            ))
        }
    }

    fn router_with(deltas: Vec<ChatDelta>, hooks: Vec<Arc<dyn Hook>>) -> TokedexRouter {
        let mut capabilities = CapabilitySet::new();
        capabilities.insert(ProviderCapability::Streaming);
        create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(DeltaProvider {
                    capabilities,
                    deltas,
                }),
                model: "model-1".to_string(),
                tags: None,
            }],
            hooks,
            ..Default::default()
        })
        .expect("test router is valid")
    }

    fn terminal_delta(reason: FinishReason) -> ChatDelta {
        ChatDelta {
            finish_reason: Some(reason),
            usage: Some(Usage {
                input_tokens: 1,
                output_tokens: 1,
                total_tokens: 2,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            }),
            ..Default::default()
        }
    }

    struct RewriteCompletion;

    #[async_trait]
    impl Hook for RewriteCompletion {
        async fn on_completion(
            &self,
            mut response: ChatResponse,
            _context: &HookCtx,
        ) -> Result<ChatResponse, RouterError> {
            response.text = "post-hook".to_string();
            Ok(response)
        }
    }

    #[tokio::test]
    async fn completed_step_uses_the_post_completion_hook_response() {
        let router = router_with(
            vec![
                ChatDelta {
                    text: Some("visible".to_string()),
                    ..Default::default()
                },
                terminal_delta(FinishReason::Stop),
            ],
            vec![Arc::new(RewriteCompletion)],
        );

        let events = run_stream(
            &router,
            "go",
            RunOptions::default(),
            StreamCallOptions::default(),
        )
        .collect::<Vec<_>>()
        .await;

        assert!(events.iter().any(|event| matches!(
            event,
            RunEvent::ModelDelta { delta, .. }
                if delta.text.as_deref() == Some("visible")
        )));
        let Some(RunEvent::RunCompleted { result }) = events.last() else {
            panic!("expected one completed terminal event");
        };
        assert_eq!(result.final_response.text, "post-hook");
        assert_eq!(result.steps[0].response.text, "post-hook");
    }

    #[derive(Deserialize, JsonSchema)]
    struct ValueArgs {
        #[allow(dead_code)]
        value: String,
    }

    #[tokio::test]
    async fn cancellation_during_tool_callback_prevents_completion_and_advancement() {
        let router = router_with(
            vec![
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: Some("call_1".to_string()),
                        name: Some("cancel".to_string()),
                        arguments_chunk: Some(r#"{"value":"now"}"#.to_string()),
                        signature: None,
                    }),
                    ..Default::default()
                },
                terminal_delta(FinishReason::ToolCalls),
            ],
            Vec::new(),
        );
        let cancel = CancellationToken::new();
        let cancel_from_tool = cancel.clone();
        let cancel_tool = tool::<ValueArgs, _, _, _, std::io::Error>(
            "cancel",
            "Cancel this run.",
            move |_arguments: ValueArgs| {
                let cancel = cancel_from_tool.clone();
                async move {
                    cancel.cancel();
                    Ok("done")
                }
            },
        );

        let events = run_stream(
            &router,
            "go",
            RunOptions {
                tools: vec![cancel_tool],
                ..Default::default()
            },
            StreamCallOptions {
                cancel: Some(cancel),
                ..Default::default()
            },
        )
        .collect::<Vec<_>>()
        .await;

        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, RunEvent::ToolStarted { .. }))
                .count(),
            1
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, RunEvent::ToolCompleted { .. }))
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, RunEvent::StepCompleted { .. }))
        );
        assert!(matches!(events.last(), Some(RunEvent::RunCancelled { .. })));
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    RunEvent::RunCompleted { .. }
                        | RunEvent::RunFailed { .. }
                        | RunEvent::RunCancelled { .. }
                ))
                .count(),
            1
        );
    }
}
