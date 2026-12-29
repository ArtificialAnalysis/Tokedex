//! The `run()` call surface — bounded, buffered multi-step orchestration.
//!
//!
//! A run may make several ordinary [`crate::chat::chat`] calls and execute
//! user-supplied tools. Each step therefore retains the ordinary router's
//! routing, retry/failover, hooks, sinks, and observer behavior. Tool calls are
//! executed sequentially in model-emitted order. Reaching `max_steps` is a
//! successful termination state, not an error, and the final permitted tool
//! calls are executed before the result is returned.
//!
//! A prompt or replayable messages supply the input; [`RunOptions`] owns all
//! tools and generation controls. No request-level settings are discarded.

use std::sync::Arc;

use futures::future::BoxFuture;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::chat::ChatCallOptions;
use crate::chat_lane::ChatLane;
use crate::errors::{
    BoxError, ConfigurationErrorSubkind, RouterError, StructuredOutputErrorSubkind,
};
#[cfg(test)]
use crate::router::TokedexRouter;
use crate::tools::{ToolDef, output_validator, schema_for};
use crate::types::{
    ChatInput, ChatRequest, ChatResponse, ChatStreamOptions, Message, MessageContent, MetadataBag,
    ReasoningConfig, ResponseFormat, ToolCall,
};

const DEFAULT_MAX_STEPS: u32 = 10;
const OUTPUT_INSTRUCTION: &str = "Return the final answer as JSON matching the requested schema.";

/// A per-step observation callback: `(step) -> future`. Errors are logged, never
/// fatal. Mirrors the TS `onStep`.
pub type OnStepFn = Arc<dyn Fn(RunStep) -> BoxFuture<'static, Result<(), BoxError>> + Send + Sync>;

/// One executed tool call and its raw JSON-compatible callback result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedToolCall {
    /// The tool call the model emitted.
    pub tool_call: ToolCall,
    /// The tool's result, as a JSON value.
    pub result: Value,
}

/// One completed model-call step.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStep {
    /// Zero-based step index.
    pub step_number: u32,
    /// The response for this step.
    pub response: ChatResponse,
    /// The tool calls executed this step (empty on the terminal step).
    pub tool_calls_executed: Vec<ExecutedToolCall>,
}

/// Why a run stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunTerminationReason {
    /// The model returned a non-tool-call finish reason.
    Completed,
    /// The caller-selected model-call budget was exhausted.
    MaxSteps,
    /// The provider discarded the turn before it could produce a valid answer.
    Incomplete,
}

/// The complete replayable result of a [`run`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    /// The last model response, including a final `tool_calls` response when the
    /// run reaches its step budget.
    pub final_response: ChatResponse,
    /// Every completed model step in call order.
    pub steps: Vec<RunStep>,
    /// Initial messages plus assistant/tool messages produced by the run.
    pub messages: Vec<Message>,
    /// Provider-reported usage summed across all model calls.
    pub usage: crate::types::Usage,
    /// Whether the model completed or the step budget stopped the run.
    pub termination_reason: RunTerminationReason,
}

/// A completed typed-output run. This is the Rust-native spelling of a logical
/// `run` call with `outputSchema`; it is not a separate orchestration algorithm.
/// The enclosing [`OutputRunResult::Completed`] variant supplies the wire
/// `terminationReason`; this payload has no independently mutable termination state.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "T: Deserialize<'de>"))]
pub struct CompletedOutputRunResult<T> {
    /// The raw dedicated finalization response.
    pub final_response: ChatResponse,
    /// Every agent and output-finalization model step in call order.
    pub steps: Vec<RunStep>,
    /// The replayable transcript, including the run-owned output instruction.
    pub messages: Vec<Message>,
    /// Provider-reported usage summed across every model call.
    pub usage: crate::types::Usage,
    /// The decoded and native-schema-validated terminal value.
    #[serde(deserialize_with = "deserialize_required_output")]
    pub output: T,
}

// Keep a missing field distinct from explicit null, including for Option<T>.
fn deserialize_required_output<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<T, D::Error> {
    T::deserialize(deserializer)
}

/// A typed-output run that stopped before finalization.
/// The enclosing [`OutputRunResult`] variant supplies the wire
/// `terminationReason`; this payload has neither an output nor a mutable reason.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaxStepsOutputRunResult {
    /// The last candidate or tool-call response.
    pub final_response: ChatResponse,
    /// Every completed model step in call order.
    pub steps: Vec<RunStep>,
    /// The replayable transcript when the run stopped.
    pub messages: Vec<Message>,
    /// Provider-reported usage summed across every model call.
    pub usage: crate::types::Usage,
}

impl<'de> Deserialize<'de> for MaxStepsOutputRunResult {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fields {
            final_response: ChatResponse,
            steps: Vec<RunStep>,
            messages: Vec<Message>,
            usage: crate::types::Usage,
            // Other future fields remain ignorable; output is reserved for Completed.
            #[serde(default, rename = "output", deserialize_with = "reject_output")]
            _output: (),
        }
        fn reject_output<'de, D: serde::Deserializer<'de>>(_: D) -> Result<(), D::Error> {
            Err(serde::de::Error::custom(
                "a max_steps result must not contain output",
            ))
        }
        let fields = Fields::deserialize(deserializer)?;
        Ok(Self {
            final_response: fields.final_response,
            steps: fields.steps,
            messages: fields.messages,
            usage: fields.usage,
        })
    }
}

/// Result of [`run_with_output`]. Matching the enum narrows `output` correctly:
/// it is required for `Completed` and absent for `MaxSteps`.
/// The variant owns the serialized `terminationReason` discriminator.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "terminationReason", rename_all = "snake_case")]
pub enum OutputRunResult<T> {
    /// Dedicated finalization completed and validated.
    Completed(CompletedOutputRunResult<T>),
    /// The candidate response consumed the final permitted model-call slot.
    MaxSteps(MaxStepsOutputRunResult),
    /// No output was validated, and the failed turn is absent from history.
    Incomplete(MaxStepsOutputRunResult),
}

impl<T> OutputRunResult<T> {
    /// The termination reason encoded by this result's variant.
    #[must_use]
    pub const fn termination_reason(&self) -> RunTerminationReason {
        match self {
            Self::Completed(_) => RunTerminationReason::Completed,
            Self::MaxSteps(_) => RunTerminationReason::MaxSteps,
            Self::Incomplete(_) => RunTerminationReason::Incomplete,
        }
    }
}

/// Provider-facing metadata for the typed terminal schema used by
/// [`run_with_output`]. The native Rust type `T` supplies the actual schema.
#[derive(Clone, Default)]
pub struct RunOutputOptions {
    /// Forwarded into `responseFormat.name`.
    pub schema_name: Option<String>,
    /// Forwarded into `responseFormat.description`.
    pub description: Option<String>,
}

/// Per-call options for [`run`]. The prompt/messages come from the input slot,
/// while the route remains authoritative for the model.
#[derive(Clone, Default)]
pub struct RunOptions {
    /// The tools available to the model.
    pub tools: Vec<ToolDef>,
    /// Max loop steps (default 10).
    pub max_steps: Option<u32>,
    /// Per-step observation callback.
    pub on_step: Option<OnStepFn>,
    /// Sampling temperature passthrough.
    pub temperature: Option<f64>,
    /// Nucleus-sampling probability passthrough.
    pub top_p: Option<f64>,
    /// Max-output-tokens passthrough.
    pub max_output_tokens: Option<u32>,
    /// Stop-sequence passthrough.
    pub stop_sequences: Option<Vec<String>>,
    /// Chat-compatible streamed usage-frame control, forwarded on every model step.
    pub stream_options: Option<ChatStreamOptions>,
    /// Reasoning config passthrough.
    pub reasoning: Option<ReasoningConfig>,
    /// Portable RNG seed passthrough.
    pub seed: Option<i64>,
    /// Token log-probability passthrough.
    pub logprobs: Option<bool>,
    /// Number of log-probability alternatives per token.
    pub top_logprobs: Option<u32>,
    /// Whether the provider may emit several tool calls in one response.
    pub parallel_tool_calls: Option<bool>,
    /// Provider-options lane passthrough.
    pub provider_options: Option<MetadataBag>,
    /// Extra lane passthrough.
    pub extra: Option<MetadataBag>,
    /// Per-call tags.
    pub tags: Option<Vec<String>>,
}

/// Run bounded, buffered multi-step orchestration.
///
/// The input is a prompt string or replayable messages. Tools, step limits, and
/// generation controls belong to [`RunOptions`]. A typed `u32` step limit makes
/// fractional values unrepresentable; raw conformance ingress rejects them.
///
/// # Errors
/// `Configuration` (`InvalidConfig`) for `max_steps == 0` or no routes;
/// `ToolExecution` for tool lookup / no-execute / arg-validation / execute
/// failures; or any error propagated from the underlying [`chat`](crate::chat::chat) call.
pub async fn run(
    router: &dyn ChatLane,
    input: impl Into<ChatInput>,
    opts: RunOptions,
    call_opts: ChatCallOptions,
) -> Result<RunResult, RouterError> {
    let max_steps = validate_max_steps(&opts, "run")?;
    execute_run(router, input.into(), opts, call_opts, max_steps, None).await
}

/// Run bounded orchestration with a dedicated typed terminal-output phase.
///
/// This is Rust's native spelling of logical `outputSchema` on `run`: the
/// agent/tool loop is identical to [`run`], while `T` supplies the
/// serde/schemars boundary. The first non-tool response is always recorded as
/// a candidate. If budget remains, one tool-free finalization call requests
/// strict JSON, then the response is decoded once and validated once as `T`.
/// There is no repair or automatic retry.
///
/// # Errors
/// `Configuration/InvalidConfig` for an invalid step budget or non-object
/// schema; ordinary chat/tool errors from the loop; or
/// `StructuredOutput/{InvalidJson,SchemaValidationFailed}` after the dedicated
/// finalization step has completed.
pub async fn run_with_output<T>(
    router: &dyn ChatLane,
    input: impl Into<ChatInput>,
    opts: RunOptions,
    output_opts: RunOutputOptions,
    call_opts: ChatCallOptions,
) -> Result<OutputRunResult<T>, RouterError>
where
    T: JsonSchema + DeserializeOwned,
{
    let max_steps = validate_max_steps(&opts, "run")?;
    let prepared = prepare_run_output::<T>(output_opts)?;
    let validator = prepared.validator.clone();
    let result = execute_run(
        router,
        input.into(),
        opts,
        call_opts,
        max_steps,
        Some(prepared),
    )
    .await?;

    complete_output_result(result, &validator)
}

pub(crate) fn complete_output_result<T>(
    result: RunResult,
    validator: &jsonschema::Validator,
) -> Result<OutputRunResult<T>, RouterError>
where
    T: DeserializeOwned,
{
    if result.termination_reason != RunTerminationReason::Completed {
        let outcome = if result.termination_reason == RunTerminationReason::Incomplete {
            OutputRunResult::Incomplete
        } else {
            OutputRunResult::MaxSteps
        };
        return Ok(outcome(MaxStepsOutputRunResult {
            final_response: result.final_response,
            steps: result.steps,
            messages: result.messages,
            usage: result.usage,
        }));
    }

    let decoded: Value = serde_json::from_str(&result.final_response.text).map_err(|cause| {
        RouterError::StructuredOutput {
            subkind: StructuredOutputErrorSubkind::InvalidJson,
            message: format!("run: terminal output was not valid JSON: {cause}"),
            source: Some(Box::new(cause)),
        }
    })?;
    validator
        .validate(&decoded)
        .map_err(|cause| RouterError::StructuredOutput {
            subkind: StructuredOutputErrorSubkind::SchemaValidationFailed,
            message: format!("run: terminal output did not match outputSchema: {cause}"),
            source: Some(Box::new(cause.to_owned())),
        })?;
    let output: T =
        serde_json::from_value(decoded).map_err(|cause| RouterError::StructuredOutput {
            subkind: StructuredOutputErrorSubkind::SchemaValidationFailed,
            message: format!("run: terminal output did not match outputSchema: {cause}"),
            source: Some(Box::new(cause)),
        })?;

    Ok(OutputRunResult::Completed(CompletedOutputRunResult {
        final_response: result.final_response,
        steps: result.steps,
        messages: result.messages,
        usage: result.usage,
        output,
    }))
}

#[derive(Clone)]
pub(crate) struct PreparedRunOutput {
    pub(crate) response_format: ResponseFormat,
    pub(crate) validator: Arc<jsonschema::Validator>,
}

pub(crate) fn validate_max_steps(opts: &RunOptions, surface: &str) -> Result<u32, RouterError> {
    let max_steps = opts.max_steps.unwrap_or(DEFAULT_MAX_STEPS);
    if max_steps < 1 {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!("{surface}: maxSteps must be a positive integer, got {max_steps}"),
            source: None,
        });
    }
    Ok(max_steps)
}

pub(crate) fn prepare_run_output<T>(
    opts: RunOutputOptions,
) -> Result<PreparedRunOutput, RouterError>
where
    T: JsonSchema,
{
    let generated = schema_for::<T>();
    if generated.json_schema.get("type").and_then(Value::as_str) != Some("object") {
        let observed = generated
            .json_schema
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!(
                "run() outputSchema requires an object schema; got \"{observed}\". \
                 Use an object schema with a named field for the value."
            ),
            source: None,
        });
    }

    Ok(PreparedRunOutput {
        validator: Arc::new(output_validator::<T>()?),
        response_format: ResponseFormat::JsonSchema {
            json_schema: generated.json_schema,
            name: opts.schema_name,
            description: opts.description,
            strict: crate::ir::Presence::Value(generated.strict_compatible),
        },
    })
}

async fn execute_run(
    router: &dyn ChatLane,
    input: ChatInput,
    opts: RunOptions,
    call_opts: ChatCallOptions,
    max_steps: u32,
    prepared_output: Option<PreparedRunOutput>,
) -> Result<RunResult, RouterError> {
    use futures::StreamExt;

    let mut events = crate::internal::run_loop::execute(
        router.clone_lane(),
        input,
        opts,
        crate::internal::run_loop::ModelCalls::Buffered(call_opts),
        max_steps,
        prepared_output,
        Arc::new(Ok),
    );
    while let Some(event) = events.next().await {
        if let crate::run_stream::RunEvent::RunCompleted { result } = event? {
            return Ok(result);
        }
    }
    Err(RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::Other,
        message: "run: invariant violation — run exited without recording a response".into(),
        source: None,
    })
}

pub(crate) fn build_run_request(
    model: String,
    messages: Vec<Message>,
    tools: Option<Vec<ToolDef>>,
    response_format: Option<ResponseFormat>,
    opts: &RunOptions,
) -> ChatRequest {
    ChatRequest::builder()
        .model(model)
        .messages(messages)
        .maybe_tools(tools)
        .maybe_temperature(opts.temperature)
        .maybe_top_p(opts.top_p)
        .maybe_max_output_tokens(opts.max_output_tokens)
        .maybe_stop_sequences(opts.stop_sequences.clone())
        .maybe_stream_options(opts.stream_options.clone())
        .maybe_reasoning(opts.reasoning.clone())
        .maybe_response_format(response_format)
        .maybe_seed(opts.seed)
        .maybe_logprobs(opts.logprobs)
        .maybe_top_logprobs(opts.top_logprobs)
        .maybe_parallel_tool_calls(opts.parallel_tool_calls)
        .maybe_provider_options(opts.provider_options.clone())
        .maybe_extra(opts.extra.clone())
        .maybe_tags(opts.tags.clone())
        .build()
}

pub(crate) fn output_instruction_message() -> Message {
    Message::User {
        content: MessageContent::Text(OUTPUT_INSTRUCTION.to_string()),
    }
}

pub(crate) fn assistant_message(response: &ChatResponse) -> Message {
    // A turn the provider did not complete (truncation, a safety stop, a
    // provider failure) has no replay ledger, but its partial content still
    // belongs in the caller's history.
    if let Some(assistant) = &response.assistant {
        return assistant.clone().into();
    }
    Message::Assistant {
        refusal: response.refusal.clone(),
        content: MessageContent::Text(response.text.clone()),
        tool_calls: (!response.tool_calls.is_empty()).then(|| response.tool_calls.clone()),
        reasoning: response.reasoning.clone(),
        reasoning_signature: response.reasoning_signature.clone(),
        replay: None,
    }
}

pub(crate) fn empty_usage() -> crate::types::Usage {
    crate::types::Usage {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        reasoning_output_tokens: None,
        cached_input_tokens: None,
        cache_creation_input_tokens: None,
        image_input_tokens: None,
        audio_input_tokens: None,
    }
}

pub(crate) fn add_usage(total: &mut crate::types::Usage, next: crate::types::Usage) {
    total.input_tokens += next.input_tokens;
    total.output_tokens += next.output_tokens;
    total.total_tokens += next.total_tokens;
    add_optional_usage(
        &mut total.reasoning_output_tokens,
        next.reasoning_output_tokens,
    );
    add_optional_usage(&mut total.cached_input_tokens, next.cached_input_tokens);
    add_optional_usage(
        &mut total.cache_creation_input_tokens,
        next.cache_creation_input_tokens,
    );
    add_optional_usage(&mut total.image_input_tokens, next.image_input_tokens);
    add_optional_usage(&mut total.audio_input_tokens, next.audio_input_tokens);
}

fn add_optional_usage(total: &mut Option<u64>, next: Option<u64>) {
    if total.is_some() || next.is_some() {
        *total = Some(total.unwrap_or(0) + next.unwrap_or(0));
    }
}

pub(crate) async fn emit_step(on_step: Option<&OnStepFn>, step: RunStep) {
    if let Some(cb) = on_step
        && let Err(e) = cb(step).await
    {
        tracing::warn!(target: "tokedex", "[tokedex] run onStep callback threw — suppressed: {e}");
    }
}

#[cfg(test)]
mod tests {
    // Tool-arg fixtures derive `JsonSchema`; some fields feed the schema but are
    // never read directly (the execute closures ignore them).
    #![allow(dead_code)]
    use super::*;
    use crate::capabilities::CapabilitySet;
    use crate::errors::ToolExecutionErrorSubkind;
    use crate::provider::{Provider, RequestContext};
    use crate::router::{Route, RouterConfig, create_router};
    use crate::tools::{tool, tool_without_execute};
    use crate::types::{FinishReason, ReasoningEffort, Usage};
    use async_trait::async_trait;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(serde::Deserialize, schemars::JsonSchema)]
    struct CityArgs {
        city: String,
    }
    #[derive(serde::Deserialize, schemars::JsonSchema)]
    struct ValueArgs {
        value: String,
    }
    #[derive(serde::Deserialize, schemars::JsonSchema)]
    struct XArgs {
        x: String,
    }
    #[derive(Debug, PartialEq, serde::Deserialize, serde::Serialize, schemars::JsonSchema)]
    #[serde(deny_unknown_fields)]
    struct AnswerOutput {
        answer: String,
    }

    /// A provider that replays a fixed script of responses and records the
    /// messages it was handed each call.
    struct ScriptedProvider {
        caps: CapabilitySet,
        script: Vec<ChatResponse>,
        call_count: Arc<AtomicUsize>,
        captured: Arc<Mutex<Vec<Vec<Message>>>>,
        captured_requests: Arc<Mutex<Vec<ChatRequest>>>,
    }
    #[async_trait]
    impl Provider for ScriptedProvider {
        fn name(&self) -> &str {
            "fake"
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        async fn chat(
            &self,
            req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            self.captured.lock().unwrap().push(req.messages.clone());
            self.captured_requests.lock().unwrap().push(req);
            self.script
                .get(idx)
                .cloned()
                .ok_or_else(|| RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::Other,
                    message: format!("script exhausted at call {}", idx + 1),
                    source: None,
                })
        }
    }

    struct Scripted {
        router: TokedexRouter,
        call_count: Arc<AtomicUsize>,
        captured: Arc<Mutex<Vec<Vec<Message>>>>,
        captured_requests: Arc<Mutex<Vec<ChatRequest>>>,
    }

    fn scripted(script: Vec<ChatResponse>) -> Scripted {
        let call_count = Arc::new(AtomicUsize::new(0));
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_requests = Arc::new(Mutex::new(Vec::new()));
        let provider: Arc<dyn Provider> = Arc::new(ScriptedProvider {
            caps: CapabilitySet::new(),
            script,
            call_count: Arc::clone(&call_count),
            captured: Arc::clone(&captured),
            captured_requests: Arc::clone(&captured_requests),
        });
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "m1".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        Scripted {
            router,
            call_count,
            captured,
            captured_requests,
        }
    }

    fn usage() -> Usage {
        Usage {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            reasoning_output_tokens: None,
            cached_input_tokens: None,
            cache_creation_input_tokens: None,
            image_input_tokens: None,
            audio_input_tokens: None,
        }
    }
    fn tool_call(name: &str, args: Value, id: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: args,
            signature: None,
        }
    }
    fn tool_call_response(calls: Vec<ToolCall>) -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "r".into(),
            provider: "fake".into(),
            model: "m1".into(),
            text: String::new(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: calls,
            finish_reason: FinishReason::ToolCalls,
            usage: usage(),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }
    fn final_response(text: &str) -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "r-final".into(),
            provider: "fake".into(),
            model: "m1".into(),
            text: text.into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: usage(),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }

    fn weather_tool() -> ToolDef {
        tool::<CityArgs, _, _, _, std::io::Error>(
            "get_weather",
            "get weather",
            |args: CityArgs| async move { Ok(format!("sunny in {}", args.city)) },
        )
    }
    fn opts(tools: Vec<ToolDef>) -> RunOptions {
        RunOptions {
            tools,
            ..Default::default()
        }
    }
    fn msgs(prompt: &str) -> Vec<Message> {
        vec![Message::User {
            content: MessageContent::Text(prompt.into()),
        }]
    }

    #[tokio::test]
    async fn fires_on_step_per_step() {
        let echo =
            tool::<ValueArgs, _, _, _, std::io::Error>("echo", "echo", |a: ValueArgs| async move {
                Ok(a.value)
            });
        let s = scripted(vec![
            tool_call_response(vec![tool_call(
                "echo",
                serde_json::json!({"value":"hi"}),
                "c1",
            )]),
            final_response("done"),
        ]);
        let steps = Arc::new(Mutex::new(Vec::new()));
        let steps2 = Arc::clone(&steps);
        let on_step: OnStepFn = Arc::new(move |step: RunStep| {
            let steps = Arc::clone(&steps2);
            Box::pin(async move {
                steps.lock().unwrap().push(step.step_number);
                Ok(())
            })
        });
        run(
            &s.router,
            msgs("go"),
            RunOptions {
                tools: vec![echo],
                on_step: Some(on_step),
                ..Default::default()
            },
            ChatCallOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(*steps.lock().unwrap(), vec![0, 1]);
    }

    #[tokio::test]
    async fn tool_not_found() {
        let s = scripted(vec![tool_call_response(vec![tool_call(
            "ghost_tool",
            serde_json::json!({"x":"y"}),
            "c1",
        )])]);
        let err = run(
            &s.router,
            msgs("go"),
            opts(vec![]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        match err {
            RouterError::ToolExecution {
                subkind, tool_name, ..
            } => {
                assert_eq!(subkind, ToolExecutionErrorSubkind::ToolNotFound);
                assert_eq!(tool_name, "ghost_tool");
            }
            other => panic!("expected ToolExecution, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn no_execute_callback() {
        let noop = tool_without_execute::<XArgs>("noop", "no execute");
        let s = scripted(vec![tool_call_response(vec![tool_call(
            "noop",
            serde_json::json!({"x":"y"}),
            "c1",
        )])]);
        let err = run(
            &s.router,
            msgs("go"),
            opts(vec![noop]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            RouterError::ToolExecution {
                subkind: ToolExecutionErrorSubkind::NoExecuteCallback,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn execute_failure_is_execute_failed() {
        let broken = tool::<XArgs, _, _, String, std::io::Error>(
            "broken",
            "broken",
            |_: XArgs| async move { Err(std::io::Error::other("tool internals exploded")) },
        );
        let s = scripted(vec![tool_call_response(vec![tool_call(
            "broken",
            serde_json::json!({"x":"y"}),
            "c1",
        )])]);
        let err = run(
            &s.router,
            msgs("go"),
            opts(vec![broken]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        match err {
            RouterError::ToolExecution {
                subkind,
                message,
                source,
                ..
            } => {
                assert_eq!(subkind, ToolExecutionErrorSubkind::ExecuteFailed);
                assert!(
                    message.contains("tool internals exploded"),
                    "msg: {message}"
                );
                assert!(source.is_some());
            }
            other => panic!("expected ToolExecution, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn arg_validation_failure() {
        let weather = weather_tool();
        // Model hallucinates the wrong field (`temp` instead of `city`).
        let s = scripted(vec![tool_call_response(vec![tool_call(
            "get_weather",
            serde_json::json!({"temp":99}),
            "c1",
        )])]);
        let err = run(
            &s.router,
            msgs("go"),
            opts(vec![weather]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        match err {
            RouterError::ToolExecution {
                subkind, source, ..
            } => {
                assert_eq!(subkind, ToolExecutionErrorSubkind::ArgValidationFailed);
                assert!(source.is_some());
            }
            other => panic!("expected ToolExecution, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn default_max_steps_is_ten() {
        let noop = tool::<XArgs, _, _, _, std::io::Error>("noop", "noop", |_: XArgs| async move {
            Ok("ok".to_string())
        });
        let script: Vec<ChatResponse> = (0..10)
            .map(|i| {
                tool_call_response(vec![tool_call(
                    "noop",
                    serde_json::json!({"x": i.to_string()}),
                    &format!("c{i}"),
                )])
            })
            .collect();
        let s = scripted(script);
        run(
            &s.router,
            msgs("go"),
            opts(vec![noop]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(s.call_count.load(Ordering::SeqCst), 10);
    }

    #[tokio::test]
    async fn prompt_string_shortcut() {
        let s = scripted(vec![final_response("all done")]);
        let result = run(
            &s.router,
            "What is the weather in Tokyo?",
            opts(vec![weather_tool()]),
            ChatCallOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(result.final_response.text, "all done");
        let captured = s.captured.lock().unwrap();
        assert_eq!(captured[0].len(), 1);
        assert!(
            matches!(&captured[0][0], Message::User { content: MessageContent::Text(t) } if t == "What is the weather in Tokyo?")
        );
    }

    #[tokio::test]
    async fn forwards_the_complete_portable_generation_option_set() {
        let s = scripted(vec![final_response("done")]);
        let mut provider_namespace = serde_json::Map::new();
        provider_namespace.insert("mode".into(), serde_json::json!("fast"));
        let provider_options = MetadataBag::from([("fake".into(), provider_namespace)]);
        let mut extra_namespace = serde_json::Map::new();
        extra_namespace.insert("flag".into(), serde_json::json!(true));
        let extra = MetadataBag::from([("fake".into(), extra_namespace)]);

        run(
            &s.router,
            msgs("go"),
            RunOptions {
                tools: vec![],
                temperature: Some(0.2),
                top_p: Some(0.9),
                max_output_tokens: Some(123),
                stop_sequences: Some(vec!["STOP".into()]),
                reasoning: Some(ReasoningConfig {
                    effort: Some(ReasoningEffort::High),
                    budget_tokens: Some(512),
                    ..Default::default()
                }),
                seed: Some(42),
                logprobs: Some(true),
                top_logprobs: Some(3),
                parallel_tool_calls: Some(false),
                provider_options: Some(provider_options.clone()),
                extra: Some(extra.clone()),
                tags: Some(vec!["run-test".into()]),
                ..Default::default()
            },
            ChatCallOptions::default(),
        )
        .await
        .unwrap();

        let requests = s.captured_requests.lock().unwrap();
        let request = &requests[0];
        assert_eq!(request.model, "m1");
        assert_eq!(request.temperature, Some(0.2));
        assert_eq!(request.top_p, Some(0.9));
        assert_eq!(request.max_output_tokens, Some(123.into()));
        assert_eq!(
            request.stop_sequences.as_deref(),
            Some(&["STOP".into()][..])
        );
        assert_eq!(
            request.reasoning,
            Some(ReasoningConfig {
                effort: Some(ReasoningEffort::High),
                budget_tokens: Some(512),
                ..Default::default()
            })
        );
        assert_eq!(request.seed, Some(42.into()));
        assert_eq!(request.logprobs, Some(true));
        assert_eq!(request.top_logprobs, Some(3.into()));
        assert_eq!(request.parallel_tool_calls, Some(false));
        assert_eq!(request.provider_options, Some(provider_options));
        assert_eq!(request.extra, Some(extra));
        assert_eq!(request.tags.as_deref(), Some(&["run-test".into()][..]));
        assert!(request.tool_choice.is_none());
        assert!(request.stream.is_none());
        assert!(request.response_format.is_none());
    }

    #[tokio::test]
    async fn typed_output_uses_a_separate_tool_free_finalization_step() {
        let s = scripted(vec![
            tool_call_response(vec![tool_call(
                "get_weather",
                serde_json::json!({"city":"Tokyo"}),
                "c1",
            )]),
            final_response("Tokyo is sunny."),
            final_response(r#"{"answer":"Tokyo is sunny."}"#),
        ]);

        let result = run_with_output::<AnswerOutput>(
            &s.router,
            msgs("weather in Tokyo?"),
            opts(vec![weather_tool()]),
            RunOutputOptions {
                schema_name: Some("weather_answer".into()),
                description: Some("A concise weather answer.".into()),
            },
            ChatCallOptions::default(),
        )
        .await
        .unwrap();

        let OutputRunResult::Completed(result) = result else {
            panic!("expected completed typed-output result");
        };
        assert_eq!(result.output.answer, "Tokyo is sunny.");
        assert_eq!(
            result.final_response.text,
            r#"{"answer":"Tokyo is sunny."}"#
        );
        assert_eq!(result.steps.len(), 3);
        assert_eq!(result.steps[2].step_number, 2);
        assert_eq!(result.usage.input_tokens, 3);
        assert_eq!(result.usage.output_tokens, 3);
        assert_eq!(result.usage.total_tokens, 6);
        assert!(matches!(
            &result.messages[result.messages.len() - 2],
            Message::User { content: MessageContent::Text(text) } if text == OUTPUT_INSTRUCTION
        ));

        let requests = s.captured_requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].response_format.is_none());
        assert!(requests[1].response_format.is_none());
        assert_eq!(requests[0].tools.as_ref().map(Vec::len), Some(1));
        assert_eq!(requests[1].tools.as_ref().map(Vec::len), Some(1));
        assert!(requests[2].tools.is_none());
        match requests[2].response_format.as_ref() {
            Some(ResponseFormat::JsonSchema {
                name,
                description,
                strict,
                ..
            }) => {
                assert_eq!(name.as_deref(), Some("weather_answer"));
                assert_eq!(description.as_deref(), Some("A concise weather answer."));
                assert_eq!(*strict, crate::ir::Presence::Value(true));
            }
            other => panic!("expected finalization JSON schema, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn typed_output_candidate_in_last_slot_returns_max_steps_without_output_call() {
        let s = scripted(vec![final_response("candidate")]);
        let result = run_with_output::<AnswerOutput>(
            &s.router,
            msgs("answer"),
            RunOptions {
                max_steps: Some(1),
                ..Default::default()
            },
            RunOutputOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap();

        assert_eq!(result.termination_reason(), RunTerminationReason::MaxSteps);
        let OutputRunResult::MaxSteps(result) = result else {
            panic!("expected max-steps typed-output result");
        };
        assert_eq!(result.final_response.text, "candidate");
        assert_eq!(result.steps.len(), 1);
        assert_eq!(s.call_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn typed_output_invalid_json_is_classified_after_recording_finalization_step() {
        let s = scripted(vec![
            final_response("candidate"),
            final_response("not json"),
        ]);
        let observed_steps = Arc::new(AtomicUsize::new(0));
        let observed_steps_for_callback = Arc::clone(&observed_steps);
        let on_step: OnStepFn = Arc::new(move |_step| {
            let observed_steps = Arc::clone(&observed_steps_for_callback);
            Box::pin(async move {
                observed_steps.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        });

        let error = run_with_output::<AnswerOutput>(
            &s.router,
            msgs("answer"),
            RunOptions {
                on_step: Some(on_step),
                ..Default::default()
            },
            RunOutputOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();

        assert!(matches!(
            error,
            RouterError::StructuredOutput {
                subkind: StructuredOutputErrorSubkind::InvalidJson,
                ..
            }
        ));
        assert_eq!(s.call_count.load(Ordering::SeqCst), 2);
        assert_eq!(observed_steps.load(Ordering::SeqCst), 2);
        let requests = s.captured_requests.lock().unwrap();
        assert_eq!(requests[1].messages.len(), 3);
    }

    #[tokio::test]
    async fn typed_output_schema_validation_failure_has_distinct_subkind_and_no_repair() {
        let s = scripted(vec![
            final_response("candidate"),
            final_response(r#"{"answer":42}"#),
        ]);
        let error = run_with_output::<AnswerOutput>(
            &s.router,
            msgs("answer"),
            RunOptions::default(),
            RunOutputOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();

        assert!(matches!(
            error,
            RouterError::StructuredOutput {
                subkind: StructuredOutputErrorSubkind::SchemaValidationFailed,
                ..
            }
        ));
        assert_eq!(s.call_count.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn typed_output_rejects_non_object_schema_before_provider_call() {
        let s = scripted(vec![]);
        let error = run_with_output::<Vec<String>>(
            &s.router,
            msgs("answer"),
            RunOptions::default(),
            RunOutputOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();

        match error {
            RouterError::Configuration {
                subkind, message, ..
            } => {
                assert_eq!(subkind, ConfigurationErrorSubkind::InvalidConfig);
                assert_eq!(
                    message,
                    "run() outputSchema requires an object schema; got \"array\". \
                     Use an object schema with a named field for the value."
                );
            }
            other => panic!("expected Configuration, got {other:?}"),
        }
        assert_eq!(s.call_count.load(Ordering::SeqCst), 0);
    }
}
