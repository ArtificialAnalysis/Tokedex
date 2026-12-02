//! Rust consumption of the shared streamed-run event vectors.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::StreamExt;
use libtest_mimic::{Arguments, Trial};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use tokedex_core::capabilities::{CapabilitySet, ProviderCapability};
use tokedex_core::errors::{NetworkErrorSubkind, RouterError};
use tokedex_core::provider::{ChatStream, Provider, RequestContext};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::run::{RunOptions, RunOutputOptions};
use tokedex_core::run_stream::{run_stream, run_stream_with_output};
use tokedex_core::stream::StreamCallOptions;
use tokedex_core::tools::{ToolDef, tool, tool_without_execute};
use tokedex_core::types::{ChatRequest, ChatResponse};
use tokedex_test_suite::vectors::{
    RunStreamScript, RunStreamVectorCase, RunToolOutcome, RunVectorTool, load_run_stream_events,
};
use tokio_util::sync::CancellationToken;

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

struct ScriptedStreamProvider {
    capabilities: CapabilitySet,
    streams: Vec<RunStreamScript>,
    call_count: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<ChatRequest>>>,
}

#[async_trait]
impl Provider for ScriptedStreamProvider {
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
        unreachable!("streamed run vectors never use chat()")
    }

    fn stream(&self, request: ChatRequest, _context: RequestContext) -> ChatStream {
        self.requests.lock().unwrap().push(request.clone());
        let index = self.call_count.fetch_add(1, Ordering::SeqCst);
        let scripted = self.streams.get(index).cloned();
        Box::pin(async_stream::stream! {
                    let Some(scripted) = scripted else {
                        yield Err(RouterError::Configuration {
                            subkind: tokedex_core::errors::ConfigurationErrorSubkind::Other,
                            message: format!("run stream vector exhausted at call {}", index + 1),
                            source: None,
                        });
                        return;
                    };
                    for delta in scripted.deltas {
                        yield Ok(delta);
                    }
                    if scripted.error_after_deltas.as_deref() == Some("abort") {
                        yield Err(RouterError::Network {
        admitted_fidelity: None,

                            subkind: NetworkErrorSubkind::Abort,
                            provider: "scripted".to_string(),
                            model: request.model,
                            message: "scripted abort".to_string(),
                            source: None,
                        });
                    }
                })
    }
}

/// One test per shared vector, named `stream_events::<id>`, plus the count
/// check that keeps an emptied vector file from passing as an empty suite.
fn main() {
    let arguments = Arguments::from_args();
    let cases = load_run_stream_events().cases;
    let mut trials = vec![Trial::test("stream_events::case_count", {
        let count = cases.len();
        move || {
            assert_eq!(count, 12, "stream event case count drifted");
            Ok(())
        }
    })];
    trials.extend(cases.into_iter().map(|case| {
        Trial::test(format!("stream_events::{}", case.name), move || {
            let actual = block_on(evaluate(&case));
            assert_eq!(
                actual, case.expected,
                "stream event vector `{}` diverged",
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

async fn evaluate(case: &RunStreamVectorCase) -> Value {
    let call_count = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let execution_order = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut capabilities = CapabilitySet::new();
    capabilities.insert(ProviderCapability::Streaming);
    let provider: Arc<dyn Provider> = Arc::new(ScriptedStreamProvider {
        capabilities,
        streams: case.streams.clone(),
        call_count: Arc::clone(&call_count),
        requests: Arc::clone(&requests),
    });
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "model-1".to_string(),
            tags: None,
        }],
        ..Default::default()
    })
    .expect("scripted streamed-run router must be valid");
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
        max_steps: case.input.max_steps,
        ..Default::default()
    };
    let cancel = CancellationToken::new();
    if case.input.abort_before_start {
        cancel.cancel();
    }
    let call_options = StreamCallOptions {
        cancel: Some(cancel),
        ..Default::default()
    };

    let mut events = if let Some(output_schema) = case.input.output_schema.as_ref() {
        let stream = run_stream_with_output::<AnswerOutput>(
            &router,
            request.messages,
            options,
            RunOutputOptions {
                schema_name: output_schema.name.clone(),
                description: output_schema.description.clone(),
            },
            call_options,
        );
        stream
            .map(|event| serde_json::to_value(event).expect("run event serializes"))
            .collect::<Vec<_>>()
            .await
    } else {
        let stream = run_stream(&router, request.messages, options, call_options);
        stream
            .map(|event| serde_json::to_value(event).expect("run event serializes"))
            .collect::<Vec<_>>()
            .await
    };

    normalize_response_ids(&mut events);
    strip_error_messages(&mut events);
    json!({
        "events": events,
        "modelCallCount": call_count.load(Ordering::SeqCst),
        "toolExecutionOrder": execution_order.lock().unwrap().clone(),
        "requests": project_requests(&requests.lock().unwrap()),
    })
}

fn project_requests(requests: &[ChatRequest]) -> Vec<Value> {
    requests
        .iter()
        .map(|request| {
            let mut projected = serde_json::Map::new();
            projected.insert(
                "toolNames".to_string(),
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
                "lastMessage".to_string(),
                serde_json::to_value(request.messages.last().expect("request has messages"))
                    .expect("message serializes"),
            );
            if let Some(response_format) = request.response_format.as_ref() {
                projected.insert(
                    "responseFormat".to_string(),
                    serde_json::to_value(response_format).expect("response format serializes"),
                );
            }
            Value::Object(projected)
        })
        .collect()
}

fn normalize_response_ids(events: &mut [Value]) {
    let mut ids = HashMap::<String, String>::new();
    for event in events {
        normalize_response_ids_in(event, &mut ids);
    }
}

fn normalize_response_ids_in(value: &mut Value, ids: &mut HashMap<String, String>) {
    match value {
        Value::Object(object) => {
            let is_response = object.contains_key("provider")
                && object.contains_key("model")
                && object.contains_key("text")
                && object.contains_key("finishReason")
                && object.contains_key("usage");
            if is_response && let Some(Value::String(id)) = object.get_mut("id") {
                let next = ids.len() + 1;
                let normalized = ids
                    .entry(id.clone())
                    .or_insert_with(|| format!("response_{next}"))
                    .clone();
                *id = normalized;
            }
            for nested in object.values_mut() {
                normalize_response_ids_in(nested, ids);
            }
        }
        Value::Array(values) => {
            for nested in values {
                normalize_response_ids_in(nested, ids);
            }
        }
        _ => {}
    }
}

fn strip_error_messages(events: &mut [Value]) {
    for event in events {
        let Some(object) = event.as_object_mut() else {
            continue;
        };
        if let Some(Value::Object(error)) = object.get_mut("error") {
            error.remove("message");
            error.remove("cause");
        }
    }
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
