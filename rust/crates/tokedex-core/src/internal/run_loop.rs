//! One orchestration loop for buffered and streamed model calls.
//!
//! Model transport is the only mode-specific part. Transcript assembly, tool
//! execution, cancellation boundaries, usage, and output finalization are shared.

use std::collections::{BTreeMap, HashMap};
use std::pin::Pin;
use std::sync::Arc;

use async_stream::{stream, try_stream};
use futures::future::BoxFuture;
use futures::{Stream, StreamExt};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::chat::ChatCallOptions;
use crate::chat_lane::{ChatLane, ChatStreamWithCompletion};
use crate::errors::{
    BoxError, ConfigurationErrorSubkind, NetworkErrorSubkind, RouterError,
    ToolExecutionErrorSubkind,
};
use crate::run::{
    ExecutedToolCall, PreparedRunOutput, RunOptions, RunResult, RunStep, RunTerminationReason,
    add_usage, assistant_message, build_run_request, emit_step, empty_usage,
    output_instruction_message,
};
use crate::run_stream::{RunEvent, RunModelPhase};
use crate::stream::StreamCallOptions;
use crate::tools::ToolDef;
use crate::types::{
    ChatDelta, ChatInput, ChatRequest, ChatResponse, FinishReason, Message, ToolCall,
};

pub(crate) enum ModelCalls {
    Buffered(ChatCallOptions),
    Streamed(StreamCallOptions),
}

impl ModelCalls {
    fn cancel(&self) -> Option<&CancellationToken> {
        match self {
            Self::Buffered(options) => options.cancel.as_ref(),
            Self::Streamed(options) => options.cancel.as_ref(),
        }
    }

    fn check(&self, router: &dyn ChatLane) -> Result<(), RouterError> {
        if self.cancel().is_some_and(CancellationToken::is_cancelled) {
            let label = match self {
                Self::Buffered(_) => "run",
                Self::Streamed(_) => "runStream",
            };
            return Err(cancellation_error(router, label));
        }
        router.check_budget()
    }

    fn start(&self, router: Arc<dyn ChatLane>, request: ChatRequest) -> ModelStepStream {
        match self {
            Self::Buffered(options) => {
                let options = options.clone();
                Box::pin(stream! {
                    let result = router.chat(request, options).await.map(|response| StreamedModelStep {
                        response,
                        malformed_tool_calls: Vec::new(),
                    });
                    yield ModelStepItem::Completed(result);
                })
            }
            Self::Streamed(options) => stream_model_step(router, request, options.clone()),
        }
    }
}

pub(crate) type ExecutionStream<R> =
    Pin<Box<dyn Stream<Item = Result<RunEvent<R>, RouterError>> + Send>>;

pub(crate) fn execute<R: Send + 'static>(
    router: Arc<dyn ChatLane>,
    input: ChatInput,
    options: RunOptions,
    calls: ModelCalls,
    max_steps: u32,
    output: Option<PreparedRunOutput>,
    complete_result: Arc<dyn Fn(RunResult) -> Result<R, RouterError> + Send + Sync>,
) -> ExecutionStream<R> {
    Box::pin(try_stream! {
        calls.check(router.as_ref())?;
        let model = router.identity().ok_or_else(|| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "router has no model".into(),
            source: None,
        })?.1;
        let tools = options.tools.iter()
            .map(|tool| (tool.name.as_str(), tool))
            .collect::<HashMap<_, _>>();
        let mut messages = input.into_messages();
        let mut usage = empty_usage();
        let mut steps = Vec::new();
        let mut phase = RunModelPhase::Agent;

        for step_number in 0..max_steps {
            calls.check(router.as_ref())?;
            let request = build_run_request(
                model.clone(),
                messages.clone(),
                (phase == RunModelPhase::Agent).then(|| options.tools.clone()),
                if phase == RunModelPhase::Output {
                    output.as_ref().map(|prepared| prepared.response_format.clone())
                } else {
                    None
                },
                &options,
            );
            yield RunEvent::ModelStarted { step_number, phase };
            calls.check(router.as_ref())?;
            let mut model_stream = calls.start(router.clone(), request);
            let response = loop {
                match model_stream.next().await {
                    Some(ModelStepItem::Delta(delta)) => {
                        yield RunEvent::ModelDelta { step_number, phase, delta };
                    }
                    Some(ModelStepItem::Completed(result)) => {
                        let completed = result?;
                        if let Some(malformed) = completed.malformed_tool_calls.first() {
                            Err(malformed_tool_error(malformed))?;
                        }
                        break completed.response;
                    }
                    None => {
                        Err(RouterError::Configuration {
                            subkind: ConfigurationErrorSubkind::Other,
                            message: "run: model call ended without a completion result".into(),
                            source: None,
                        })?;
                    }
                }
            };
            drop(model_stream);
            add_usage(&mut usage, response.usage);

            let is_tool_step = phase == RunModelPhase::Agent
                && response.finish_reason == FinishReason::ToolCalls;
            let mut executed = Vec::new();
            if is_tool_step {
                for tool_call in &response.tool_calls {
                    calls.check(router.as_ref())?;
                    let prepared = prepare_tool(&tools, tool_call);
                    if let Err(error) = &prepared {
                        yield RunEvent::ToolFailed {
                            step_number,
                            tool_call: tool_call.clone(),
                            error: error.to_data(),
                        };
                    }
                    let prepared = prepared?;
                    calls.check(router.as_ref())?;
                    yield RunEvent::ToolStarted {
                        step_number,
                        tool_call: tool_call.clone(),
                    };
                    calls.check(router.as_ref())?;
                    // Once started, let a tool finish its side effects. Cancellation
                    // prevents later tools and completion after the callback returns.
                    let result = prepared.await.map_err(|source| RouterError::ToolExecution {
                        subkind: ToolExecutionErrorSubkind::ExecuteFailed,
                        tool_name: tool_call.name.clone(),
                        tool_call_id: tool_call.id.clone(),
                        message: format!("run: tool \"{}\" threw: {source}", tool_call.name),
                        source: Some(source),
                    });
                    if let Err(error) = &result {
                        yield RunEvent::ToolFailed {
                            step_number,
                            tool_call: tool_call.clone(),
                            error: error.to_data(),
                        };
                    }
                    let result = result?;
                    calls.check(router.as_ref())?;
                    executed.push(ExecutedToolCall {
                        tool_call: tool_call.clone(), result: result.clone(),
                    });
                    yield RunEvent::ToolCompleted {
                        step_number, tool_call: tool_call.clone(), result,
                    };
                }
            }
            let failed = response.fidelity.as_ref().is_some_and(crate::schema_failure::reported);
            if !failed { messages.push(assistant_message(&response)); }
            messages.extend(executed.iter().map(tool_result_message));
            let step = RunStep {
                step_number, response: response.clone(), tool_calls_executed: executed,
            };
            steps.push(step.clone());
            emit_step(options.on_step.as_ref(), step.clone()).await;
            calls.check(router.as_ref())?;
            yield RunEvent::StepCompleted { step };
            calls.check(router.as_ref())?;

            let needs_output = phase == RunModelPhase::Agent && output.is_some();
            if failed || (!is_tool_step && !needs_output) {
                let result = complete_result(RunResult {
                    final_response: response, steps, messages, usage,
                    termination_reason: if failed { RunTerminationReason::Incomplete } else { RunTerminationReason::Completed },
                })?;
                calls.check(router.as_ref())?;
                yield RunEvent::RunCompleted { result };
                return;
            }
            if step_number + 1 == max_steps {
                let result = complete_result(RunResult {
                    final_response: response, steps, messages, usage,
                    termination_reason: RunTerminationReason::MaxSteps,
                })?;
                calls.check(router.as_ref())?;
                yield RunEvent::RunCompleted { result };
                return;
            }
            if !is_tool_step {
                phase = RunModelPhase::Output;
                messages.push(output_instruction_message());
            }
        }
    })
}

fn prepare_tool(
    tools: &HashMap<&str, &ToolDef>,
    call: &ToolCall,
) -> Result<BoxFuture<'static, Result<Value, BoxError>>, RouterError> {
    let error = |subkind, message, source| RouterError::ToolExecution {
        subkind,
        tool_name: call.name.clone(),
        tool_call_id: call.id.clone(),
        message,
        source,
    };
    let tool = tools.get(call.name.as_str()).ok_or_else(|| {
        error(
            ToolExecutionErrorSubkind::ToolNotFound,
            format!(
                "run: model called tool \"{}\" but it was not provided in tools",
                call.name
            ),
            None,
        )
    })?;
    let prepared = tool.prepare_execution(call.arguments.clone()).ok_or_else(|| error(
        ToolExecutionErrorSubkind::NoExecuteCallback,
        format!("run: tool \"{}\" has no execute() callback; cannot execute the run automatically", call.name),
        None,
    ))?;
    prepared.map_err(|source| {
        error(
            ToolExecutionErrorSubkind::ArgValidationFailed,
            format!(
                "run: tool \"{}\" rejected model arguments: {source}",
                call.name
            ),
            Some(source),
        )
    })
}

pub(crate) fn cancellation_error(router: &dyn ChatLane, label: &str) -> RouterError {
    let (provider, model) = router
        .identity()
        .unwrap_or_else(|| ("unknown".into(), "unknown".into()));
    RouterError::Network {
        admitted_fidelity: None,
        subkind: NetworkErrorSubkind::Abort,
        provider,
        model,
        message: format!("{label}: cancelled"),
        source: None,
    }
}

#[derive(Debug)]
enum ModelStepItem {
    Delta(ChatDelta),
    Completed(Result<StreamedModelStep, RouterError>),
}

type ModelStepStream = Pin<Box<dyn Stream<Item = ModelStepItem> + Send>>;

#[derive(Debug)]
struct StreamedModelStep {
    response: ChatResponse,
    malformed_tool_calls: Vec<MalformedToolCall>,
}

fn stream_model_step(
    router: Arc<dyn ChatLane>,
    request: ChatRequest,
    call_opts: StreamCallOptions,
) -> ModelStepStream {
    Box::pin(stream! {
        let ChatStreamWithCompletion {
            mut stream,
            completion,
        } = router.stream_with_completion(request, call_opts);
        let mut fragments = BTreeMap::new();

        while let Some(item) = stream.next().await {
            match item {
                Ok(delta) => {
                    accumulate_tool_fragment(&mut fragments, &delta);
                    yield ModelStepItem::Delta(delta);
                }
                Err(error) => {
                    yield ModelStepItem::Completed(Err(error));
                    return;
                }
            }
        }

        let response = match completion.await {
            Ok(response) => response,
            Err(source) => {
                yield ModelStepItem::Completed(Err(RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::Other,
                    message: format!(
                        "runStream: core stream closed without its completed response: {source}"
                    ),
                    source: Some(Box::new(source)),
                }));
                return;
            }
        };
        let mut malformed_tool_calls = malformed_tool_calls_from(&fragments);
        if response.finish_reason == FinishReason::ToolCalls
            && fragments.is_empty()
            && response.tool_calls.is_empty()
        {
            malformed_tool_calls.push(MalformedToolCall {
                reason: "finishReason was tool_calls but no complete indexed tool call was emitted"
                    .to_string(),
            });
        }
        yield ModelStepItem::Completed(Ok(StreamedModelStep {
            response,
            malformed_tool_calls,
        }));
    })
}

#[derive(Debug, Default)]
struct ToolFragments {
    id: Option<String>,
    name: Option<String>,
    arguments_buffer: String,
}

#[derive(Debug)]
struct MalformedToolCall {
    reason: String,
}

fn accumulate_tool_fragment(target: &mut BTreeMap<u32, ToolFragments>, delta: &ChatDelta) {
    let Some(fragment) = delta.tool_call_delta.as_ref() else {
        return;
    };
    let current = target.entry(fragment.index).or_default();
    if let Some(id) = fragment.id.as_ref() {
        current.id = Some(id.clone());
    }
    if let Some(name) = fragment.name.as_ref() {
        current.name = Some(name.clone());
    }
    if let Some(chunk) = fragment.arguments_chunk.as_ref() {
        current.arguments_buffer.push_str(chunk);
    }
}

fn malformed_tool_calls_from(fragments: &BTreeMap<u32, ToolFragments>) -> Vec<MalformedToolCall> {
    let mut malformed = Vec::new();
    for (index, fragment) in fragments {
        let arguments_valid = fragment.arguments_buffer.is_empty()
            || serde_json::from_str::<Value>(&fragment.arguments_buffer).is_ok();
        let mut missing = Vec::new();
        if fragment.id.is_none() {
            missing.push("id");
        }
        if fragment.name.is_none() {
            missing.push("name");
        }
        if !arguments_valid {
            missing.push("valid JSON arguments");
        }
        if !missing.is_empty() {
            malformed.push(MalformedToolCall {
                reason: format!(
                    "indexed tool call {index} is missing {}",
                    missing.join(", ")
                ),
            });
        }
    }
    malformed
}

fn malformed_tool_error(malformed: &MalformedToolCall) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
        message: format!(
            "runStream: provider stream ended without a complete canonical tool call: {}",
            malformed.reason
        ),
        source: None,
    }
}

fn tool_result_message(executed: &ExecutedToolCall) -> Message {
    let content = match &executed.result {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    Message::Tool {
        prompt_cache_breakpoint: None,
        tool_call_id: executed.tool_call.id.clone(),
        content: content.into(),
    }
}
