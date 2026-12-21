//! Compiled member policy governs tool reasoning before public SDK submission.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::types::ChatRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;

const PIN: &str = "pin-reasoning-effort-none-with-tools";

#[derive(Clone)]
struct Cell {
    group_id: String,
    public_model: String,
    upstream_model: String,
    credential: String,
    decision: Value,
    authority: Option<Value>,
}

fn cell(group: &Value, deployment: &Value, decision: Value) -> Cell {
    Cell {
        group_id: group["groupId"].as_str().unwrap().into(),
        public_model: group["publicModelId"].as_str().unwrap().into(),
        upstream_model: deployment["upstreamModelId"].as_str().unwrap().into(),
        credential: deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .into(),
        decision,
        authority: None,
    }
}

/// An installed best-effort Chat Group over Responses that drops a seed and reports it.
fn seed_cell() -> Cell {
    let catalogue = Catalogue::bundled().unwrap();
    catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|group| {
            let admission = &group["operations"][0]["fidelityAdmission"];
            let decision = admission["degradationDecisions"]
                .as_array()?
                .iter()
                .find(|rule| rule["degradationId"] == "drop-unsupported-seed")?;
            let deployment = catalogue.deployment(group["deploymentIds"][0].as_str()?)?;
            (group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && admission["defaultMode"] == "best_effort"
                && group["deploymentIds"].as_array()?.len() == 1
                && deployment["slots"].is_null())
            .then(|| cell(group, deployment, decision.clone()))
        })
        .expect("an installed best-effort Chat Group over Responses that drops a seed")
}

/// A Responses event stream that completes with the one output `item`.
fn responses_stream(item: Value) -> String {
    let body = json!({"id":"resp_fixture","object":"response","model":"fixture-upstream","created_at":1,"status":"completed",
        "output":[item],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}});
    let id = item["id"].clone();
    let mut started = item.clone();
    started["status"] = json!("in_progress");
    let mut events = vec![
        json!({"type":"response.created","response":{"id":"resp_fixture","object":"response","model":"fixture-upstream","created_at":1,"status":"in_progress","output":[]}}),
    ];
    if item["type"] == "message" {
        started["content"] = json!([]);
        let part = item["content"][0].clone();
        let text = part["text"].clone();
        events.extend([
            json!({"type":"response.output_item.added","output_index":0,"item":started}),
            json!({"type":"response.content_part.added","output_index":0,"item_id":id,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
            json!({"type":"response.output_text.delta","output_index":0,"item_id":id,"content_index":0,"delta":text,"logprobs":[]}),
            json!({"type":"response.output_text.done","output_index":0,"item_id":id,"content_index":0,"text":text,"logprobs":[]}),
            json!({"type":"response.content_part.done","output_index":0,"item_id":id,"content_index":0,"part":part}),
        ]);
    } else {
        started["arguments"] = json!("");
        let arguments = item["arguments"].clone();
        events.extend([
            json!({"type":"response.output_item.added","output_index":0,"item":started}),
            json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":id,"delta":arguments}),
            json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":id,"arguments":arguments}),
        ]);
    }
    events.extend([
        json!({"type":"response.output_item.done","output_index":0,"item":item}),
        json!({"type":"response.completed","response":body}),
    ]);
    events
        .iter()
        .enumerate()
        .map(|(sequence, event)| {
            let mut event = event.clone();
            event["sequence_number"] = json!(sequence);
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect()
}

fn responses_text(text: &str) -> Value {
    json!({"type":"message","id":"msg_fixture","role":"assistant","status":"completed",
        "content":[{"type":"output_text","text":text,"annotations":[]}]})
}

#[derive(Default)]
struct Replay(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = request.body;
        self.0.lock().unwrap().push(body.clone());
        let response = if body.get("input").is_some() {
            if body["stream"] == true {
                responses_stream(responses_text("ready"))
            } else {
                json!({"id":"resp_fixture","object":"response","model":"fixture-upstream","created_at":1,"status":"completed",
                    "output":[responses_text("ready")],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}).to_string()
            }
        } else if body["stream"] == true {
            let packets = [
                json!({"id":"fixture-native","object":"chat.completion.chunk","model":body["model"],"choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":null}]}),
                json!({"id":"fixture-native","object":"chat.completion.chunk","model":body["model"],"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                json!({"id":"fixture-native","object":"chat.completion.chunk","model":body["model"],"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}),
            ];
            packets
                .iter()
                .map(|packet| format!("data: {packet}\n\n"))
                .collect::<String>()
                + "data: [DONE]\n\n"
        } else {
            json!({"id":"fixture-native","object":"chat.completion","created":1700000000,"model":body["model"],"choices":[{"index":0,"message":{"role":"assistant","content":if body.get("response_format").is_some(){"{\"ready\":true}"}else{"ready"}},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()
        };
        Ok(HttpResponse::bytes(200, response))
    }
}

async fn observe(
    cell: &Cell,
    stream: bool,
    policy: Option<FidelityPolicy>,
    effort: Option<&str>,
    tools: bool,
) -> Value {
    let replay = Arc::new(Replay::default());
    let key = cell.credential.clone();
    let router = Router::new(RouterOptions {
        authority: cell.authority.clone(),
        credentials: Some(Arc::new(move |requested| {
            (requested == key).then(|| "fixture-placeholder".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut input = json!({"model":cell.public_model,"messages":[{"role":"user","content":"Look up one fixture key."}],"maxOutputTokens":128});
    if tools {
        input["tools"] = json!([{"name":"lookup","description":"Look up one fixture key.","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false},"strictCompatible":true}]);
    }
    if let Some(effort) = effort {
        input["reasoning"] = json!({"effort":effort});
    }
    let request: ChatRequest = serde_json::from_value(input).unwrap();
    let options = RequestOptions {
        fidelity: policy,
        ..Default::default()
    };
    let result: Result<Value, Error> = if stream {
        let mut deltas = router.with_options(options).chat_stream(request);
        let mut text = String::new();
        let mut decisions = Vec::new();
        let mut failure = None;
        while let Some(delta) = deltas.next().await {
            match delta {
                Ok(delta) => {
                    if let Some(part) = delta.text {
                        text.push_str(&part);
                    }
                    if let Some(decision) = delta.fidelity {
                        decisions.push(decision);
                    }
                }
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        match failure {
            Some(error) => Err(error),
            None => Ok(json!({"text":text,"decisions":decisions})),
        }
    } else {
        router.with_options(options).chat_create(request).await.map(|response| {
            json!({"text":response.text,"decisions":response.fidelity.into_iter().collect::<Vec<_>>()})
        })
    };
    let requests = replay.0.lock().unwrap().clone();
    let mut row = json!({"groupId":cell.group_id,"publicModel":cell.public_model,"upstreamModel":cell.upstream_model,"stream":stream,"policy":policy,"effort":effort,"tools":tools,"requests":requests});
    match result {
        Ok(result) => {
            row["ok"] = json!(true);
            row["result"] = result;
        }
        Err(Error::Router(error)) => {
            row["ok"] = json!(false);
            row["error"] = serde_json::to_value(error.to_data()).unwrap();
        }
        Err(Error::Gateway(error)) => {
            row["ok"] = json!(false);
            row["error"] = json!({"kind":format!("{:?}",error.kind),"message":error.message});
        }
        Err(other) => panic!("unexpected error from Chat: {other:?}"),
    }
    row
}

#[tokio::test]
async fn an_effort_domain_without_the_member_claim_does_not_pin_tools() {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let mut control = None;
    for group in compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
        })
    {
        for deployment_id in group["deploymentIds"].as_array().unwrap() {
            let deployment = catalogue
                .deployment(deployment_id.as_str().unwrap())
                .unwrap();
            let operation = &deployment["operations"][0];
            let claimed = operation["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|rule| rule["degradationId"] == PIN);
            let none_only = operation["effectiveBehaviorBindings"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|binding| binding["parameterBindings"].as_array().unwrap())
                .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
                .any(|parameter| {
                    catalogue.registries()["behaviorContract"]["parameterDomains"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|domain| {
                            domain["parameterDomainId"] == parameter["parameterDomainId"]
                                && domain["domain"]["values"] == json!(["none"])
                        })
                });
            // The Rust SDK serves no templated host, so a slotted member is not a control.
            if !claimed && none_only && deployment["slots"].is_null() {
                control = Some(cell(group, deployment, Value::Null));
                break;
            }
        }
        if control.is_some() {
            break;
        }
    }
    let cell = control.expect("installed none-only member without a tools claim");
    for stream in [false, true] {
        for policy in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
            let row = observe(&cell, stream, Some(policy), None, true).await;
            assert_eq!(row["ok"], true, "{row}");
            assert_eq!(row["requests"].as_array().unwrap().len(), 1, "{row}");
            assert!(
                row["requests"][0].get("reasoning_effort").is_none(),
                "{row}"
            );
            assert_eq!(
                row["result"]["decisions"][0]["degradations"],
                json!([]),
                "{row}"
            );
        }
    }
}

#[tokio::test]
async fn streamed_tool_runs_retain_each_steps_reviewed_fidelity() {
    use tokedex::{RequestOptions, Router};

    use tokedex_core::run::RunOptions;
    use tokedex_core::run_stream::RunEvent;
    #[derive(schemars::JsonSchema, serde::Deserialize)]
    struct Lookup {
        key: String,
    }
    #[derive(Default)]
    struct ToolReplay(Mutex<Vec<Value>>, Mutex<Vec<RequestContext>>);
    #[async_trait]
    impl HttpTransport for ToolReplay {
        async fn send(
            &self,
            request: HttpRequest,
            context: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            self.1.lock().unwrap().push(context);
            let mut requests = self.0.lock().unwrap();
            let first = requests.is_empty();
            assert!(
                requests.len() < 2,
                "a two-step tool run cannot dispatch again"
            );
            assert_eq!(request.body["stream"], true);
            requests.push(request.body.clone());
            let item = if first {
                json!({"type":"function_call","id":"fc_fixture","call_id":"call_fixture","name":"lookup",
                    "arguments":"{\"key\":\"fixture\"}","status":"completed"})
            } else {
                responses_text("fixture answer")
            };
            Ok(HttpResponse::bytes(200, responses_stream(item)))
        }
    }
    {
        let cell = seed_cell();
        let replay = Arc::new(ToolReplay::default());
        let executions = Arc::new(Mutex::new(Vec::new()));
        let executed = executions.clone();
        let lookup =
            tokedex_core::tools::tool("lookup", "Look up one fixture key.", move |args: Lookup| {
                executed.lock().unwrap().push(args.key);
                async { Ok::<_, std::io::Error>("fixture answer") }
            });
        let credential = cell.credential.clone();
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(move |key| {
                (key == credential).then(|| "fixture-placeholder".into())
            })),
            transport: Some(replay.clone()),
            ..Default::default()
        })
        .unwrap();
        let events = tokedex::stream_tools(
            &router.with_options(RequestOptions {
                fidelity: Some(FidelityPolicy::BestEffort),
                ..RequestOptions::from(RequestContext {
                    fidelity: Some(FidelityPolicy::BestEffort),
                    timeout: Some(std::time::Duration::from_secs(12)),
                    ..Default::default()
                })
            }),
            tokedex::RunRequest::new(
                cell.public_model.clone(),
                "Look up a fixture key, then answer.",
            )
            .options(RunOptions {
                tools: vec![lookup],
                max_steps: Some(3),
                max_output_tokens: Some(128),
                seed: Some(7),
                ..Default::default()
            }),
        )
        .collect::<Vec<_>>()
        .await;
        let Some(RunEvent::RunCompleted { result }) = events.last() else {
            panic!("{events:#?}");
        };
        assert_eq!(result.final_response.text, "fixture answer");
        assert_eq!(result.steps.len(), 2);
        assert_eq!(result.usage.total_tokens, 4);
        assert_eq!(*executions.lock().unwrap(), vec!["fixture"]);
        let requests = replay.0.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let contexts = replay.1.lock().unwrap();
        assert_eq!(contexts.len(), 2);
        assert!(
            contexts.iter().all(|context| {
                context.timeout.is_some_and(|remaining| {
                    !remaining.is_zero() && remaining <= std::time::Duration::from_secs(12)
                }) && context.fidelity == Some(FidelityPolicy::BestEffort)
                    && !context.cancel.is_cancelled()
            }),
            "each model request retains fidelity and cancellation with its remaining timeout budget"
        );
        assert!(requests.iter().all(|request| request.get("seed").is_none()));
        let input = requests[1]["input"].as_array().unwrap();
        assert!(
            input
                .iter()
                .any(|item| item["type"] == "function_call" && item["call_id"] == "call_fixture")
        );
        assert!(input.iter().any(|item| {
            item["type"] == "function_call_output"
                && item["call_id"] == "call_fixture"
                && item["output"] == "fixture answer"
        }));
        let expected_code = &cell.decision["resultContract"]["reportCode"];
        for step in &result.steps {
            let decision = step
                .response
                .fidelity
                .as_ref()
                .expect("each streamed step retains its admitted fidelity");
            assert_eq!(
                serde_json::to_value(&decision.degradations[0].code).unwrap(),
                *expected_code
            );
        }
        assert_eq!(
            result.final_response.fidelity,
            result.steps.last().unwrap().response.fidelity
        );
        let decisions = events
            .iter()
            .filter_map(|event| match event {
                RunEvent::ModelDelta { delta, .. } => delta.fidelity.as_ref(),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            decisions.len(),
            2,
            "one admission disclosure per streamed model step"
        );
        assert!(decisions.iter().all(|decision| {
            serde_json::to_value(&decision.degradations[0].code).unwrap() == *expected_code
        }));
    }
}

#[tokio::test]
async fn tool_runs_honor_explicit_router_call_fidelity() {
    use tokedex::{Error, RequestOptions, Router};

    use tokedex_core::run::RunOptions;
    use tokedex_core::run::RunTerminationReason;
    use tokedex_core::run_stream::RunEvent;
    #[derive(schemars::JsonSchema, serde::Deserialize)]
    struct Lookup {
        key: String,
    }
    {
        let cell = seed_cell();
        for policy in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
            for operation in ["run", "run-stream"] {
                let replay = Arc::new(Replay::default());
                let key = cell.credential.clone();
                let router = Router::new(RouterOptions {
                    credentials: Some(Arc::new(move |requested| {
                        (requested == key).then(|| "fixture-placeholder".into())
                    })),
                    transport: Some(replay.clone()),
                    ..Default::default()
                })
                .unwrap();
                let call = RequestOptions {
                    fidelity: Some(policy),
                    ..Default::default()
                };
                let tool = tokedex_core::tools::tool(
                    "lookup",
                    "Look up one fixture key.",
                    |args: Lookup| async move {
                        Err::<String, _>(std::io::Error::other(format!(
                            "unexpected tool execution: {}",
                            args.key
                        )))
                    },
                );
                let options = RunOptions {
                    tools: vec![tool],
                    max_steps: Some(1),
                    max_output_tokens: Some(128),
                    seed: Some(7),
                    ..Default::default()
                };
                let result = if operation == "run" {
                    tokedex::run_tools(
                        &router.with_options(call),
                        tokedex::RunRequest::new(cell.public_model.clone(), "Answer when ready.")
                            .options(options),
                    )
                    .await
                    .map(|result| {
                        assert_eq!(result.termination_reason, RunTerminationReason::Completed);
                        assert_eq!(result.final_response.text, "ready");
                        result.final_response.fidelity
                    })
                    .map_err(|error| match error {
                        Error::Router(error) => *error,
                        other => panic!("{other:?}"),
                    })
                } else {
                    let events = tokedex::stream_tools(
                        &router.with_options(call),
                        tokedex::RunRequest::new(cell.public_model.clone(), "Answer when ready.")
                            .options(options),
                    )
                    .collect::<Vec<_>>()
                    .await;
                    match events.last().expect("a run always terminates") {
                        RunEvent::RunCompleted { result } => {
                            assert_eq!(result.final_response.text, "ready");
                            Ok(result.final_response.fidelity.clone())
                        }
                        RunEvent::RunFailed { error } => Err(
                            tokedex_core::errors::materialize_router_error(error.clone()),
                        ),
                        other => panic!("unexpected terminal: {other:?}"),
                    }
                };
                if policy == FidelityPolicy::Strict {
                    let error =
                        result.expect_err("helper call strict must refuse the reviewed loss");
                    let value = serde_json::to_value(error.to_data()).unwrap();
                    assert_eq!(value["kind"], "FidelityError");
                    assert!(
                        value["issues"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|issue| issue["path"] == cell.decision["when"]["canonicalPath"])
                    );
                    assert!(
                        replay.0.lock().unwrap().is_empty(),
                        "strict helper rejection precedes dispatch"
                    );
                } else {
                    let decision = result
                        .unwrap_or_else(|error| panic!("{} {operation}: {error:?}", cell.group_id))
                        .expect("the helper exposes served fidelity");
                    assert_eq!(decision.policy, FidelityPolicy::BestEffort);
                    assert_eq!(
                        serde_json::to_value(&decision.degradations[0].code).unwrap(),
                        cell.decision["resultContract"]["reportCode"]
                    );
                    assert_eq!(decision.degradations[0].path, "$.seed");
                    let requests = replay.0.lock().unwrap();
                    assert_eq!(requests.len(), 1);
                    assert!(requests[0].get("seed").is_none());
                }
            }
        }
    }
}

#[tokio::test]
async fn all_sdk_helpers_preserve_call_cancellation_before_dispatch() {
    use tokedex::{Error, RequestOptions, Router};

    use tokedex_core::run_stream::RunEvent;

    #[derive(schemars::JsonSchema, serde::Deserialize)]
    struct Answer {
        _ready: bool,
    }
    // Cancellation precedes dispatch, so any installed Chat Group serves.
    let catalogue = Catalogue::bundled().unwrap();
    let cell = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|group| {
            let deployment = catalogue.deployment(group["deploymentIds"][0].as_str()?)?;
            (group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["publicModelId"].is_string()
                && deployment["slots"].is_null())
            .then(|| cell(group, deployment, Value::Null))
        })
        .expect("an installed Chat Group");
    let replay = Arc::new(Replay::default());
    let key = cell.credential.clone();
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(move |requested| {
            (requested == key).then(|| "fixture-placeholder".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let cancelled = || {
        let call = RequestOptions {
            cancel: Some(tokedex::CancellationToken::new()),
            fidelity: Some(FidelityPolicy::BestEffort),
            ..Default::default()
        };
        call.cancel.as_ref().unwrap().cancel();
        call
    };
    let error = router
        .with_options(cancelled())
        .responses()
        .parse::<Answer>(tokedex::wire::ResponsesRequest::new(
            cell.public_model.clone(),
            "Return a ready object.",
        ))
        .await
        .err()
        .expect("cancelled structured call must fail");
    assert!(
        matches!(error, Error::Router(error) if matches!(*error, RouterError::Network { subkind: tokedex_core::errors::NetworkErrorSubkind::Abort, .. }))
    );
    let error = tokedex::run_tools(
        &router.with_options(cancelled()),
        tokedex::RunRequest::new(cell.public_model.clone(), "Ready?").options(Default::default()),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error,
        Error::Router(error) if matches!(*error, RouterError::Network {
            subkind: tokedex_core::errors::NetworkErrorSubkind::Abort,
            ..
        })
    ));
    let error = tokedex::run_tools_with_output::<Answer>(
        &router.with_options(cancelled()),
        tokedex::RunRequest::new(cell.public_model.clone(), "Return a ready object.")
            .options(Default::default()),
        Default::default(),
    )
    .await
    .err()
    .expect("cancelled typed run must fail");
    assert!(matches!(
        error,
        Error::Router(error) if matches!(*error, RouterError::Network {
            subkind: tokedex_core::errors::NetworkErrorSubkind::Abort,
            ..
        })
    ));
    let events = tokedex::stream_tools(
        &router.with_options(cancelled()),
        tokedex::RunRequest::new(cell.public_model.clone(), "Ready?").options(Default::default()),
    )
    .collect::<Vec<_>>()
    .await;
    assert!(matches!(events.last(), Some(RunEvent::RunCancelled { .. })));
    let events = tokedex::stream_tools_with_output::<Answer>(
        &router.with_options(cancelled()),
        tokedex::RunRequest::new(cell.public_model, "Return a ready object.")
            .options(Default::default()),
        Default::default(),
    )
    .collect::<Vec<_>>()
    .await;
    assert!(matches!(events.last(), Some(RunEvent::RunCancelled { .. })));
    assert!(replay.0.lock().unwrap().is_empty());
}
