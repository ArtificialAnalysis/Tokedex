//! Compiled member policy governs tool reasoning before public SDK submission.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::types::ChatRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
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
    default_policy: String,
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
        default_policy: group["operation"]["fidelityAdmission"]["defaultMode"]
            .as_str()
            .unwrap()
            .into(),
        decision,
        authority: None,
    }
}

fn cells() -> Vec<Cell> {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let mut cells = Vec::new();
    for group in compiled["deploymentGroups"].as_array().unwrap() {
        if group["enabled"] != true
            || group["addressable"] == false
            || group["clientDialectId"] != "openai.chat-completions"
            || !group["publicModelId"].is_string()
        {
            continue;
        }
        for deployment_id in group["deploymentIds"].as_array().unwrap() {
            let deployment = compiled["deployments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|deployment| deployment["deploymentId"] == *deployment_id)
                .unwrap();
            let Some(operation) = deployment["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|operation| operation["operationId"] == group["operation"]["operationId"])
            else {
                continue;
            };
            let claimed = operation["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|rule| rule["degradationId"] == PIN);
            if !claimed {
                continue;
            }
            let decision = group["operation"]["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|rule| rule["degradationId"] == PIN)
                .expect("the public Group retains this member's reviewed pin")
                .clone();
            assert_eq!(decision["action"], "approximate");
            assert_eq!(decision["when"]["canonicalPath"], "$.reasoning.effort");
            assert!(
                operation["reviewedDegradationApprovals"]
                    .as_array()
                    .unwrap()
                    .contains(&decision)
            );
            let domains = catalogue.registries()["behaviorContract"]["parameterDomains"]
                .as_array()
                .unwrap();
            let efforts: Vec<&Value> = group["operation"]["effectiveBehaviorBindings"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|binding| binding["parameterBindings"].as_array().unwrap())
                .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
                .map(|parameter| {
                    &domains
                        .iter()
                        .find(|domain| {
                            domain["parameterDomainId"] == parameter["parameterDomainId"]
                        })
                        .unwrap()["domain"]["values"]
                })
                .collect();
            assert!(
                !efforts.is_empty()
                    && efforts
                        .iter()
                        .all(|values| !values.as_array().unwrap().contains(&json!(OUTSIDE_DOMAIN))),
                "{OUTSIDE_DOMAIN} must stay outside the pinning Group's effort domain"
            );
            cells.push(cell(group, deployment, decision));
        }
    }
    assert!(
        !cells.is_empty(),
        "the installed catalogue exercises the policy"
    );
    cells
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
        let response = if body["stream"] == true {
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

fn assert_pinned(row: &Value, cell: &Cell, source: &str, failures: &mut Vec<String>) {
    let requests = row["requests"].as_array().unwrap();
    let decisions = row["result"]["decisions"].as_array();
    let losses = decisions.and_then(|d| (d.len() == 1).then(|| &d[0]["degradations"]));
    let expected_loss = losses.and_then(Value::as_array).is_some_and(|losses| {
        losses.len() == 1
            && losses[0]["code"] == cell.decision["resultContract"]["reportCode"]
            && losses[0]["path"] == cell.decision["when"]["canonicalPath"]
            && losses[0]["action"] == cell.decision["action"]
            && losses[0]["source"] == source
            && losses[0]["target"] == "none"
    });
    if row["ok"] != true
        || row["result"]["text"] != "ready"
        || requests.len() != 1
        || requests[0]["model"] != cell.upstream_model
        || requests[0]["reasoning_effort"] != "none"
        || !expected_loss
    {
        failures.push(row.to_string());
    }
}

fn assert_refused(row: &Value, cell: &Cell, failures: &mut Vec<String>) {
    let issues = row["error"]["issues"].as_array();
    let exact = issues.is_some_and(|issues| {
        issues.iter().any(|issue| {
            issue["code"] == cell.decision["resultContract"]["reportCode"]
                && issue["path"] == cell.decision["when"]["canonicalPath"]
        })
    });
    if row["ok"] != false
        || !row["requests"].as_array().unwrap().is_empty()
        || row["error"]["kind"] != "FidelityError"
        || row["error"]["phase"] != "request"
        || !exact
    {
        failures.push(row.to_string());
    }
}

/// An effort outside every pinning Group's Chat domain, so the pin, not domain
/// admission, decides the request; `cells` asserts it stays outside.
const OUTSIDE_DOMAIN: &str = "max";

#[tokio::test]
async fn compiled_group_default_applies_the_reviewed_tool_effort_policy() {
    let mut failures = Vec::new();
    for cell in cells() {
        for stream in [false, true] {
            let row = observe(&cell, stream, None, None, true).await;
            if cell.default_policy == "best_effort" {
                assert_pinned(&row, &cell, "provider_default", &mut failures);
            } else {
                assert_refused(&row, &cell, &mut failures);
            }
        }
    }
    assert!(
        failures.is_empty(),
        "default compiled policy violations: {failures:#?}"
    );
}

#[tokio::test]
async fn strict_tool_effort_refusals_happen_before_public_submission() {
    let mut failures = Vec::new();
    for cell in cells() {
        for stream in [false, true] {
            for effort in [None, Some(OUTSIDE_DOMAIN)] {
                let row = observe(&cell, stream, Some(FidelityPolicy::Strict), effort, true).await;
                assert_refused(&row, &cell, &mut failures);
            }
        }
    }
    assert!(
        failures.is_empty(),
        "strict compiled policy violations: {failures:#?}"
    );
}

#[tokio::test]
async fn best_effort_pins_before_reasoning_domain_admission_and_discloses_the_loss() {
    let mut failures = Vec::new();
    for cell in cells() {
        for stream in [false, true] {
            for effort in [None, Some(OUTSIDE_DOMAIN)] {
                let row = observe(
                    &cell,
                    stream,
                    Some(FidelityPolicy::BestEffort),
                    effort,
                    true,
                )
                .await;
                assert_pinned(
                    &row,
                    &cell,
                    effort.unwrap_or("provider_default"),
                    &mut failures,
                );
            }
        }
    }
    assert!(
        failures.is_empty(),
        "best-effort compiled policy violations: {failures:#?}"
    );
}

#[tokio::test]
async fn explicit_none_and_non_tool_turns_keep_their_original_semantics() {
    for cell in cells() {
        for stream in [false, true] {
            for policy in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
                let row = observe(&cell, stream, Some(policy), Some("none"), true).await;
                assert_eq!(row["ok"], true, "{row}");
                assert_eq!(row["result"]["text"], "ready", "{row}");
                let requests = row["requests"].as_array().unwrap();
                assert_eq!(requests.len(), 1, "{row}");
                assert_eq!(requests[0]["model"], cell.upstream_model, "{row}");
                assert_eq!(requests[0]["reasoning_effort"], "none", "{row}");
                assert_eq!(
                    row["result"]["decisions"][0]["degradations"],
                    json!([]),
                    "{row}"
                );
            }
            let row = observe(&cell, stream, None, None, false).await;
            assert_eq!(row["ok"], true, "{row}");
            assert_eq!(row["result"]["text"], "ready", "{row}");
            let requests = row["requests"].as_array().unwrap();
            assert_eq!(requests.len(), 1, "{row}");
            assert!(requests[0].get("reasoning_effort").is_none(), "{row}");
            assert_eq!(
                row["result"]["decisions"][0]["degradations"],
                json!([]),
                "{row}"
            );
        }
    }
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

#[test]
fn a_resealed_group_cannot_remove_derived_tool_reasoning_approval() {
    for cell in cells() {
        let mut authority = Catalogue::bundled().unwrap().compiled().clone();
        let group = authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|group| group["groupId"] == cell.group_id)
            .unwrap();
        for field in ["degradationDecisions", "reviewedDegradationApprovals"] {
            let rules = if field == "degradationDecisions" {
                &mut group["operation"]["fidelityAdmission"][field]
            } else {
                &mut group["operation"][field]
            };
            if let Some(rules) = rules.as_array_mut() {
                rules.retain(|rule| rule["degradationId"] != PIN);
            }
        }
        authority.as_object_mut().unwrap().remove("contentDigest");
        authority["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &authority
        ));
        let replay = Arc::new(Replay::default());
        let result = Router::new(RouterOptions {
            authority: Some(authority),
            transport: Some(replay.clone()),
            ..Default::default()
        });
        let error = match result {
            Ok(_) => panic!("accepted a Group without its derived approval"),
            Err(error) => error,
        };
        assert!(
            error
                .to_string()
                .contains("operation tuple is not derived from its members")
        );
        assert!(replay.0.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn canonical_effort_disclosures_use_ecmascript_scalar_strings() {
    use tokedex_core::observers::LifecycleEvent;
    use tokedex_core::observers::LifecycleStage;
    let mut failures = Vec::new();
    // Expected strings are the public JavaScript scalar contract, independent
    // of the native formatter used by the implementation.
    let values = [
        (json!(1.0), "1"),
        (json!(-0.0), "0"),
        (json!(1e21), "1e+21"),
        (json!(1e-7), "1e-7"),
        (Value::Null, "null"),
    ];
    for cell in cells() {
        let mut authority = Catalogue::bundled().unwrap().compiled().clone();
        // Select the Chat Group through the canonical resource while retaining
        // every Group referenced by the compiled routing graph.
        let model = "fixture/canonical-effort";
        let group = authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|group| group["groupId"] == cell.group_id)
            .unwrap();
        group["publicModelId"] = json!(model);
        authority.as_object_mut().unwrap().remove("contentDigest");
        authority["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &authority
        ));
        for stream in [false, true] {
            for (effort, expected) in &values {
                let recorded = Arc::new(Mutex::new(Vec::new()));
                let captured = recorded.clone();
                let replay = Arc::new(Replay::default());
                let credential = cell.credential.clone();
                let router = Router::new(RouterOptions {
                    authority: Some(authority.clone()),
                    credentials: Some(Arc::new(move |key| {
                        (key == credential).then(|| "fixture-placeholder".into())
                    })),
                    transport: Some(replay.clone()),
                    observer: Some(Arc::new(move |event: &LifecycleEvent| {
                        if let LifecycleEvent::Canonical { event, .. } = event
                            && event.stage == LifecycleStage::Completion
                            && let Some(result) = &event.result
                        {
                            captured
                                .lock()
                                .unwrap()
                                .push(serde_json::to_value(result).unwrap());
                        }
                    })),
                    ..Default::default()
                })
                .unwrap();
                let request = CanonicalResponseRequest::from_value(json!({
                    "model":model,"input":"Look up a fixture key.","store":false,
                    "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}}],
                    "reasoning":{"effort":effort}
                })).unwrap();
                let options = RequestOptions {
                    fidelity: Some(FidelityPolicy::BestEffort),
                    ..Default::default()
                };
                if stream {
                    let events = router
                        .with_options(options)
                        .stream(request)
                        .collect::<Vec<_>>()
                        .await
                        .into_iter()
                        .collect::<Result<Vec<_>, _>>()
                        .unwrap();
                    assert!(
                        events
                            .iter()
                            .any(|event| event.kind() == "response.completed")
                    );
                } else {
                    router.with_options(options).respond(request).await.unwrap();
                }
                let requests = replay.0.lock().unwrap();
                assert_eq!(requests.len(), 1);
                assert_eq!(requests[0]["reasoning_effort"], "none");
                let recorded = recorded.lock().unwrap();
                assert_eq!(recorded.len(), 1);
                let actual = &recorded[0]["invocation"]["fidelity"]["degradations"][0]["source"];
                if actual != expected {
                    failures.push(json!({"group":cell.group_id,"stream":stream,"effort":effort,"expected":expected,"actual":actual}));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "canonical effort source mismatches: {failures:#?}"
    );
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
            let delta = if first {
                json!({"tool_calls":[{"index":0,"id":"call_fixture","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"fixture\"}"}}]})
            } else {
                json!({"content":"fixture answer"})
            };
            let packets = [
                json!({"id":"fixture-native","model":request.model,"choices":[{"index":0,"delta":delta,"finish_reason":null}]}),
                json!({"id":"fixture-native","model":request.model,"choices":[{"index":0,"delta":{},"finish_reason":if first {"tool_calls"} else {"stop"}}]}),
                json!({"id":"fixture-native","model":request.model,"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}),
            ];
            Ok(HttpResponse::bytes(
                200,
                packets
                    .iter()
                    .map(|packet| format!("data: {packet}\n\n"))
                    .collect::<String>()
                    + "data: [DONE]\n\n",
            ))
        }
    }
    for cell in cells() {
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
        assert!(
            requests
                .iter()
                .all(|request| request["reasoning_effort"] == "none")
        );
        assert_eq!(
            requests[1]["messages"][1]["tool_calls"][0]["id"],
            "call_fixture"
        );
        assert_eq!(requests[1]["messages"][2]["tool_call_id"], "call_fixture");
        assert_eq!(requests[1]["messages"][2]["content"], "fixture answer");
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
    for cell in cells() {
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
                        result.expect_err("helper call strict must refuse the compiled pin");
                    let value = serde_json::to_value(error.to_data()).unwrap();
                    assert_eq!(value["kind"], "FidelityError");
                    assert!(value["issues"].as_array().unwrap().iter().any(
                        |issue| issue["code"] == cell.decision["resultContract"]["reportCode"]
                    ));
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
                    assert_eq!(decision.degradations[0].source, "provider_default");
                    let requests = replay.0.lock().unwrap();
                    assert_eq!(requests.len(), 1);
                    assert_eq!(requests[0]["reasoning_effort"], "none");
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
    let cell = cells().remove(0);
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
