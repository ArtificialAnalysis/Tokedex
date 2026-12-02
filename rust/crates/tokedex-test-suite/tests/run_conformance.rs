//! Rust consumption of the shared buffered-run vectors.
//!
//! The provider and tools are scripted from data, while every valid typed case
//! is driven through the real `tokedex_core::run::run` implementation. Rust's
//! public `max_steps: Option<u32>` makes a fractional limit unrepresentable, so
//! the raw-vector adapter rejects that one dynamic-language case with the same
//! classified error before adapting to the typed surface.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use libtest_mimic::{Arguments, Trial};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use tokedex_core::capabilities::CapabilitySet;
use tokedex_core::chat::ChatCallOptions;
use tokedex_core::errors::{
    ConfigurationErrorSubkind, RouterError, StructuredOutputErrorSubkind, ToolExecutionErrorSubkind,
};
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::run::{RunOptions, RunOutputOptions, run, run_with_output};
use tokedex_core::tools::{ToolDef, tool, tool_without_execute};
use tokedex_core::types::{ChatRequest, ChatResponse};
use tokedex_test_suite::vectors::{
    RunToolOutcome, RunVectorCase, RunVectorTool, load_run_behavior, load_run_index,
    load_run_terminal_output,
};

#[derive(Deserialize, JsonSchema)]
struct CityArgs {
    #[allow(dead_code)]
    city: String,
}

#[derive(Deserialize, JsonSchema)]
struct ValueArgs {
    #[allow(dead_code)]
    value: String,
}

#[derive(Debug, Deserialize, serde::Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AnswerOutput {
    answer: String,
}

struct ScriptedProvider {
    capabilities: CapabilitySet,
    responses: Vec<ChatResponse>,
    call_count: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<ChatRequest>>>,
}

#[async_trait]
impl Provider for ScriptedProvider {
    fn name(&self) -> &str {
        "scripted"
    }

    fn capabilities(&self) -> &CapabilitySet {
        &self.capabilities
    }

    async fn chat(
        &self,
        request: ChatRequest,
        _context: RequestContext,
    ) -> Result<ChatResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        let index = self.call_count.fetch_add(1, Ordering::SeqCst);
        self.responses
            .get(index)
            .cloned()
            .ok_or_else(|| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: format!("run vector script exhausted at call {}", index + 1),
                source: None,
            })
    }
}

/// One test per shared vector, named `behavior::<id>` and
/// `terminal_output::<id>`, plus the inventory checks that keep a renamed or
/// emptied vector file from passing as an empty suite.
fn main() {
    let arguments = Arguments::from_args();
    let behavior = load_run_behavior().cases;
    let terminal_output = load_run_terminal_output().cases;

    let mut trials = vec![
        Trial::test("index_lists_every_run_vector_file", || {
            let index = load_run_index();
            assert_eq!(index.suite, "run");
            assert_eq!(
                index.files,
                [
                    "behavior.json",
                    "terminal-output.json",
                    "stream-events.json"
                ]
            );
            Ok(())
        }),
        Trial::test("behavior::case_count", {
            let count = behavior.len();
            move || {
                assert_eq!(count, 10, "run case count drifted");
                Ok(())
            }
        }),
        Trial::test("terminal_output::case_count", {
            let count = terminal_output.len();
            move || {
                assert_eq!(count, 5, "terminal-output case count drifted");
                Ok(())
            }
        }),
    ];
    trials.extend(behavior.into_iter().map(|case| {
        Trial::test(format!("behavior::{}", case.name), move || {
            let actual = block_on(evaluate(&case));
            assert_eq!(actual, case.expected, "run vector `{}` diverged", case.name);
            Ok(())
        })
    }));
    trials.extend(terminal_output.into_iter().map(|case| {
        Trial::test(format!("terminal_output::{}", case.name), move || {
            let actual = block_on(evaluate_terminal_output(&case));
            assert_eq!(
                actual, case.expected,
                "terminal-output vector `{}` diverged",
                case.name
            );
            Ok(())
        })
    }));
    libtest_mimic::run(&arguments, trials).exit();
}

/// The runtime `#[tokio::test]` gives each test.
fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime builds")
        .block_on(future)
}

async fn evaluate(case: &RunVectorCase) -> Value {
    let call_count = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let execution_order = Arc::new(Mutex::new(Vec::<String>::new()));
    let provider: Arc<dyn Provider> = Arc::new(ScriptedProvider {
        capabilities: CapabilitySet::new(),
        responses: case.responses.clone(),
        call_count: Arc::clone(&call_count),
        requests,
    });
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "model-1".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .expect("scripted vector router must be valid");

    let result = match adapt_max_steps(case.input.max_steps.as_ref()) {
        Ok(max_steps) => {
            let tools = case
                .input
                .tools
                .iter()
                .map(|spec| vector_tool(spec, Arc::clone(&execution_order)))
                .collect();
            let request = ChatRequest::builder()
                .model("model-1")
                .messages(case.input.messages.clone())
                .build();
            run(
                &router,
                request.messages,
                RunOptions {
                    tools,
                    max_steps,
                    ..Default::default()
                },
                ChatCallOptions::default(),
            )
            .await
        }
        Err(error) => Err(error),
    };

    let model_call_count = call_count.load(Ordering::SeqCst);
    let tool_execution_order = execution_order.lock().unwrap().clone();
    match result {
        Ok(result) => json!({
            "ok": true,
            "result": result,
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
        }),
        Err(error) => json!({
            "ok": false,
            "error": classify_error(error),
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
        }),
    }
}

async fn evaluate_terminal_output(case: &RunVectorCase) -> Value {
    let call_count = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let execution_order = Arc::new(Mutex::new(Vec::<String>::new()));
    let provider: Arc<dyn Provider> = Arc::new(ScriptedProvider {
        capabilities: CapabilitySet::new(),
        responses: case.responses.clone(),
        call_count: Arc::clone(&call_count),
        requests: Arc::clone(&requests),
    });
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "model-1".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .expect("scripted terminal-output router must be valid");

    let tools = case
        .input
        .tools
        .iter()
        .map(|spec| vector_tool(spec, Arc::clone(&execution_order)))
        .collect();
    let request = ChatRequest::builder()
        .model("model-1")
        .messages(case.input.messages.clone())
        .build();
    let options = RunOptions {
        tools,
        max_steps: adapt_max_steps(case.input.max_steps.as_ref())
            .expect("terminal vectors use typed maxSteps values"),
        ..Default::default()
    };
    let output_schema = case
        .input
        .output_schema
        .as_ref()
        .expect("terminal-output vector must carry outputSchema");
    let output_options = RunOutputOptions {
        schema_name: output_schema.name.clone(),
        description: output_schema.description.clone(),
    };

    let result = match output_schema
        .json_schema
        .get("type")
        .and_then(Value::as_str)
    {
        Some("object") => run_with_output::<AnswerOutput>(
            &router,
            request.messages,
            options,
            output_options,
            ChatCallOptions::default(),
        )
        .await
        .and_then(|result| {
            serde_json::to_value(result).map_err(|error| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: format!("could not serialize terminal-output result: {error}"),
                source: Some(Box::new(error)),
            })
        }),
        Some("array") => run_with_output::<Vec<String>>(
            &router,
            request.messages,
            options,
            output_options,
            ChatCallOptions::default(),
        )
        .await
        .and_then(|result| {
            serde_json::to_value(result).map_err(|error| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: format!("could not serialize terminal-output result: {error}"),
                source: Some(Box::new(error)),
            })
        }),
        other => panic!(
            "terminal-output vector `{}` has unsupported schema type {other:?}",
            case.name
        ),
    };

    let model_call_count = call_count.load(Ordering::SeqCst);
    let tool_execution_order = execution_order.lock().unwrap().clone();
    let request_projection = project_requests(&requests.lock().unwrap());
    match result {
        Ok(result) => json!({
            "ok": true,
            "result": result,
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
            "requests": request_projection,
        }),
        Err(error) => json!({
            "ok": false,
            "error": classify_error(error),
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
            "requests": request_projection,
        }),
    }
}

fn project_requests(requests: &[ChatRequest]) -> Vec<Value> {
    requests
        .iter()
        .map(|request| {
            let mut projected = serde_json::Map::new();
            projected.insert(
                "toolNames".into(),
                json!(
                    request
                        .tools
                        .as_deref()
                        .unwrap_or_default()
                        .iter()
                        .map(|tool| tool.name.as_str())
                        .collect::<Vec<_>>()
                ),
            );
            projected.insert(
                "lastMessage".into(),
                serde_json::to_value(request.messages.last().expect("request has messages"))
                    .expect("message serializes"),
            );
            if let Some(response_format) = &request.response_format {
                projected.insert(
                    "responseFormat".into(),
                    serde_json::to_value(response_format).expect("response format serializes"),
                );
            }
            Value::Object(projected)
        })
        .collect()
}

fn adapt_max_steps(raw: Option<&Value>) -> Result<Option<u32>, RouterError> {
    let Some(raw) = raw else {
        return Ok(None);
    };

    if let Some(value) = raw.as_u64().and_then(|value| u32::try_from(value).ok()) {
        // Zero intentionally reaches the real typed implementation so its
        // normal validation path is covered by the shared vector.
        return Ok(Some(value));
    }

    Err(RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: format!("run: maxSteps must be a positive integer, got {raw}"),
        source: None,
    })
}

fn vector_tool(spec: &RunVectorTool, order: Arc<Mutex<Vec<String>>>) -> ToolDef {
    match (spec.string_parameters.as_slice(), spec.outcomes.clone()) {
        ([parameter], None) if parameter == "city" => {
            tool_without_execute::<CityArgs>(&spec.name, &spec.description)
        }
        ([parameter], None) if parameter == "value" => {
            tool_without_execute::<ValueArgs>(&spec.name, &spec.description)
        }
        ([parameter], Some(outcomes)) if parameter == "city" => {
            executable_tool::<CityArgs>(spec, outcomes, order)
        }
        ([parameter], Some(outcomes)) if parameter == "value" => {
            executable_tool::<ValueArgs>(spec, outcomes, order)
        }
        (parameters, _) => panic!(
            "run vector `{}` has unsupported string parameters {parameters:?}",
            spec.name
        ),
    }
}

fn executable_tool<T>(
    spec: &RunVectorTool,
    outcomes: Vec<RunToolOutcome>,
    order: Arc<Mutex<Vec<String>>>,
) -> ToolDef
where
    T: JsonSchema + serde::de::DeserializeOwned + Send + 'static,
{
    let outcomes = Arc::new(outcomes);
    let invocation = Arc::new(AtomicUsize::new(0));
    let tool_name = spec.name.clone();
    tool::<T, _, _, Value, std::io::Error>(&spec.name, &spec.description, move |_arguments: T| {
        let outcomes = Arc::clone(&outcomes);
        let invocation = Arc::clone(&invocation);
        let order = Arc::clone(&order);
        let tool_name = tool_name.clone();
        async move {
            order.lock().unwrap().push(tool_name.clone());
            let index = invocation.fetch_add(1, Ordering::SeqCst);
            match outcomes.get(index) {
                Some(RunToolOutcome::Result { result }) => Ok(result.clone()),
                Some(RunToolOutcome::Error { error }) => Err(std::io::Error::other(error.clone())),
                None => Err(std::io::Error::other(format!(
                    "no scripted outcome for {tool_name} invocation {}",
                    index + 1
                ))),
            }
        }
    })
}

fn classify_error(error: RouterError) -> Value {
    match error {
        RouterError::ToolExecution {
            subkind,
            tool_name,
            tool_call_id,
            ..
        } => json!({
            "kind": "ToolExecution",
            "subkind": tool_subkind(subkind),
            "toolName": tool_name,
            "toolCallId": tool_call_id,
        }),
        RouterError::Configuration {
            subkind, message, ..
        } => json!({
            "kind": "Configuration",
            "subkind": configuration_subkind(subkind),
            "message": message,
        }),
        RouterError::FidelityError(error) => {
            json!({"kind":"FidelityError","phase":error.phase,"issues":error.issues})
        }
        RouterError::DocumentInput(error) => {
            json!({"kind":"DocumentInput","message":tokedex_core::errors::document_input_public_message(&error)})
        }
        RouterError::StructuredOutput { subkind, .. } => json!({
            "kind": "StructuredOutput",
            "subkind": structured_output_subkind(subkind),
        }),
        other => panic!("unexpected run-vector error: {other:?}"),
    }
}

fn structured_output_subkind(subkind: StructuredOutputErrorSubkind) -> &'static str {
    match subkind {
        StructuredOutputErrorSubkind::InvalidJson => "InvalidJson",
        StructuredOutputErrorSubkind::SchemaValidationFailed => "SchemaValidationFailed",
    }
}

fn tool_subkind(subkind: ToolExecutionErrorSubkind) -> &'static str {
    match subkind {
        ToolExecutionErrorSubkind::ToolNotFound => "ToolNotFound",
        ToolExecutionErrorSubkind::NoExecuteCallback => "NoExecuteCallback",
        ToolExecutionErrorSubkind::ArgValidationFailed => "ArgValidationFailed",
        ToolExecutionErrorSubkind::ExecuteFailed => "ExecuteFailed",
        ToolExecutionErrorSubkind::Other => "Other",
    }
}

fn configuration_subkind(subkind: ConfigurationErrorSubkind) -> &'static str {
    match subkind {
        ConfigurationErrorSubkind::UnsupportedRequest => "UnsupportedRequest",
        ConfigurationErrorSubkind::ProviderAuthorBug => "ProviderAuthorBug",
        ConfigurationErrorSubkind::InvalidConfig => "InvalidConfig",
        ConfigurationErrorSubkind::Other => "Other",
    }
}
