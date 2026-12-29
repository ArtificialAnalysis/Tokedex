//! Compiled Messages analysis uses the selected deployment's reviewed wire contract.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_catalogue::Catalogue;

struct Recorded(Mutex<Vec<Value>>);

fn caller_messages_cases() -> Vec<(Value, String, String)> {
    let catalogue = Catalogue::bundled().unwrap();
    catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| {
            deployment.pointer("/native/messagesWire/omittedReasoning") == Some(&json!("adaptive"))
                || (deployment["trustedImplementationId"] == "anthropic.direct"
                    && deployment.pointer("/native/messagesWire/adaptiveThinking")
                        == Some(&json!("accepted"))
                    && deployment.pointer("/native/messagesWire/disabledThinking")
                        == Some(&json!("accepted")))
        })
        .filter_map(|deployment| {
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == "anthropic.messages"
                        && group["deploymentIds"].as_array().is_some_and(|ids| {
                            ids.len() == 1 && ids[0] == deployment["deploymentId"]
                        })
                })?;
            let mut authority = catalogue.compiled().clone();
            authority["deploymentGroups"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|row| row["groupId"] == group["groupId"])
                .unwrap()["publicModelId"] = json!("fixture-caller-messages");
            common::narrow_authority(&mut authority, &["fixture-caller-messages"]);
            Some((
                authority,
                deployment["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
                deployment["deploymentId"].as_str().unwrap().to_owned(),
            ))
        })
        .collect()
}

async fn caller_messages_request(
    authority: Value,
    credential: String,
    stream: bool,
    reasoning: Option<Value>,
) -> Value {
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let mut request = json!({"model":"fixture-caller-messages","input":"ordinary","instructions":"stable instructions","maxOutputTokens":4096,"store":false,
        "tools":[{"type":"function","name":"lookup","description":"Look up one fixture key.","parameters":{"type":"object","properties":{},"additionalProperties":false}}]});
    if let Some(reasoning) = reasoning {
        request["reasoning"] = reasoning;
    }
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    let original = serde_json::to_value(&request).unwrap();
    if stream {
        let mut events = router.stream(request.clone());
        let mut completed = false;
        while let Some(event) = events.next().await {
            completed |=
                serde_json::to_value(event.unwrap()).unwrap()["type"] == "response.completed";
        }
        assert!(completed);
    } else {
        router.respond(request.clone()).await.unwrap();
    }
    assert_eq!(serde_json::to_value(request).unwrap(), original);
    let requests = recorded.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    requests[0].clone()
}

#[tokio::test]
async fn compiled_messages_uses_reviewed_omitted_reasoning_without_enabling_disabled_thinking() {
    let cases = caller_messages_cases();
    assert!(
        !cases.is_empty(),
        "installed omitted-reasoning contracts must be exercised"
    );
    for (authority, credential, deployment) in cases {
        let selected = authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["deploymentId"] == deployment)
            .unwrap();
        let default = selected
            .pointer("/native/messagesWire/omittedReasoning")
            .map(|mode| json!({"type": mode}));
        for stream in [false, true] {
            let body =
                caller_messages_request(authority.clone(), credential.clone(), stream, None).await;
            assert_eq!(
                body.get("thinking"),
                default.as_ref(),
                "{deployment} stream={stream}"
            );
            let body = caller_messages_request(
                authority.clone(),
                credential.clone(),
                stream,
                Some(json!({"effort":"none"})),
            )
            .await;
            assert_eq!(
                body["thinking"],
                json!({"type":"disabled"}),
                "{deployment} stream={stream}"
            );
        }
    }
}

#[tokio::test]
async fn compiled_messages_caller_placement_does_not_invent_tool_or_system_cache_markers() {
    let cases = caller_messages_cases();
    assert!(
        !cases.is_empty(),
        "installed caller Messages projections must be exercised"
    );
    for (authority, credential, deployment) in cases {
        for stream in [false, true] {
            let body =
                caller_messages_request(authority.clone(), credential.clone(), stream, None).await;
            assert!(
                body["tools"][0].get("cache_control").is_none(),
                "{deployment} stream={stream}"
            );
            assert!(
                body["system"][0].get("cache_control").is_none(),
                "{deployment} stream={stream}"
            );
        }
    }
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = request.body;
        self.0.lock().unwrap().push(body.clone());
        let response = json!({"id":"message-fixture","type":"message","role":"assistant","model":body["model"],"content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}});
        Ok(HttpResponse::bytes(
            200,
            if body["stream"] == true {
                [
                json!({"type":"message_start","message":{"id":"message-fixture","type":"message","role":"assistant","model":body["model"],"content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ].iter().map(|event| format!("data: {event}\n\n")).collect::<String>()
            } else {
                response.to_string()
            },
        ))
    }
}

#[tokio::test]
async fn compiled_compatible_messages_reasoning_uses_the_selected_wire_before_dispatch() {
    let catalogue = Catalogue::bundled().unwrap();
    let domains = catalogue.registries()["behaviorContract"]["parameterDomains"]
        .as_array()
        .unwrap();
    let mut covered = vec![];
    for deployment in catalogue.compiled()["deployments"].as_array().unwrap() {
        let Some(wire) = deployment.pointer("/native/messagesWire") else {
            continue;
        };
        if wire["adaptiveThinking"] != "accepted"
            || wire["outputEffort"] != "accepted"
            || !matches!(
                deployment["trustedImplementationId"].as_str(),
                Some("azure.messages" | "minimax.messages")
            )
        {
            continue;
        }
        let operation = &deployment["operations"][0];
        let values = |parameter: &str| -> Vec<String> {
            operation["effectiveBehaviorBindings"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|binding| {
                    binding["parameterBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .filter(|binding| binding["parameterId"] == parameter)
                .flat_map(|binding| {
                    domains.iter().filter(move |domain| {
                        domain["parameterDomainId"] == binding["parameterDomainId"]
                    })
                })
                .flat_map(|domain| domain["domain"]["values"].as_array().into_iter().flatten())
                .filter_map(|value| value.as_str().map(str::to_owned))
                .collect()
        };
        if !values("reasoning.mode")
            .iter()
            .any(|value| value == "adaptive")
        {
            continue;
        }
        let Some(effort) = values("reasoning.effort")
            .into_iter()
            .find(|value| value != "none")
        else {
            continue;
        };
        let Some(group) = catalogue.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                group["enabled"] == true
                    && group["addressable"] != false
                    && group["clientDialectId"] == "anthropic.messages"
                    && group["deploymentIds"]
                        .as_array()
                        .is_some_and(|ids| ids.contains(&deployment["deploymentId"]))
            })
        else {
            continue;
        };
        let mut authority = catalogue.compiled().clone();
        authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|row| row["groupId"] == group["groupId"])
            .unwrap()["publicModelId"] = json!("fixture-compatible-messages");
        common::narrow_authority(&mut authority, &["fixture-compatible-messages"]);
        let credential = deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .to_owned();
        for reasoning in [
            json!({"effort":effort}),
            json!({"mode":"adaptive","effort":effort}),
        ] {
            for stream in [false, true] {
                let recorded = Arc::new(Recorded(Mutex::new(vec![])));
                let credential = credential.clone();
                let router = Router::new(RouterOptions {
                    authority: Some(authority.clone()),
                    transport: Some(recorded.clone()),
                    credentials: Some(Arc::new(move |name| {
                        if name == credential {
                            Some("obvious-fixture-key".into())
                        } else if name == "AZURE_RESOURCE_NAME" {
                            Some("fixture-account".into())
                        } else {
                            None
                        }
                    })),
                    ..Default::default()
                })
                .unwrap();
                let request = CanonicalResponseRequest::from_value(json!({"model":"fixture-compatible-messages","input":"ordinary","maxOutputTokens":4096,"reasoning":reasoning,"fidelity":"strict"})).unwrap();
                let original = serde_json::to_value(&request).unwrap();
                if stream {
                    let mut events = router.stream(request.clone());
                    let mut completed = false;
                    while let Some(event) = events.next().await {
                        let event =
                            serde_json::to_value(event.expect(
                                "reviewed compatible Messages reasoning stream must dispatch",
                            ))
                            .unwrap();
                        completed |= event["type"] == "response.completed";
                    }
                    assert!(completed);
                } else {
                    router
                        .respond(request.clone())
                        .await
                        .expect("reviewed compatible Messages reasoning must dispatch");
                }
                let requests = recorded.0.lock().unwrap();
                assert_eq!(
                    requests.len(),
                    1,
                    "{} stream={stream}",
                    deployment["deploymentId"]
                );
                assert_eq!(requests[0]["model"], deployment["upstreamModelId"]);
                if reasoning["mode"] == "adaptive" || wire["omittedReasoning"] == "adaptive" {
                    assert_eq!(requests[0]["thinking"], json!({"type":"adaptive"}));
                } else {
                    assert!(requests[0].get("thinking").is_none());
                }
                assert_eq!(requests[0]["output_config"]["effort"], effort);
                assert_eq!(serde_json::to_value(request).unwrap(), original);
            }
        }
        covered.push(deployment["deploymentId"].clone());
    }
    assert!(
        !covered.is_empty(),
        "reviewed compatible Messages inventory must be exercised"
    );
}

#[tokio::test]
async fn public_messages_chat_preserves_scoping_findings_in_admission_and_results() {
    use tokedex_core::provider::Provider;
    let catalogue = Catalogue::bundled().unwrap();
    let model = catalogue.facts()["anthropic"]["messagesWire"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| {
            row[1]["thinkingBlock"] == "accepted"
                && row[1]["adaptiveThinking"] == "absent"
                && row[1]["outputEffort"] == "absent"
        })
        .expect("installed manual-only Messages contract")[0]
        .as_str()
        .unwrap();
    for stream in [false, true] {
        for manual in [false, true] {
            for foreign in [false, true] {
                let recorded = Arc::new(Recorded(Mutex::new(vec![])));
                let mut options = AnthropicOptions::new("obvious-fixture-key");
                options.transport = Some(recorded.clone());
                let provider = anthropic::anthropic(options).unwrap();
                let mut value = json!({"model":model,"messages":[{"role":"user","content":"Reply ready."}],"maxOutputTokens":4096});
                if manual {
                    value["reasoning"] = json!({"mode":"adaptive","effort":"low"});
                }
                if foreign {
                    value["providerOptions"] =
                        json!({"google":{"cachedContent":"fixture-cached-content"}});
                    value["reasoning"]["includeThoughts"] = json!(true);
                }
                let request: ChatRequest = serde_json::from_value(value).unwrap();
                let original = serde_json::to_value(&request).unwrap();
                let offered = Arc::new(Mutex::new(Vec::new()));
                let observed = offered.clone();
                let context = RequestContext {
                    fidelity: Some(if manual {
                        FidelityPolicy::BestEffort
                    } else {
                        FidelityPolicy::Strict
                    }),
                    admit_fidelity: Some(Arc::new(move |decision| {
                        observed.lock().unwrap().push(decision);
                        Box::pin(async { Ok(None) })
                    })),
                    ..Default::default()
                };
                let decision = if stream {
                    let mut events = provider.stream(request.clone(), context);
                    let mut fidelity = None;
                    let mut text = String::new();
                    while let Some(event) = events.next().await {
                        let event = event.unwrap();
                        text.push_str(event.text.as_deref().unwrap_or(""));
                        if event.fidelity.is_some() {
                            fidelity = event.fidelity;
                        }
                    }
                    assert_eq!(text, "ready");
                    fidelity.expect("public stream admission fidelity")
                } else {
                    let response = provider.chat(request.clone(), context).await.unwrap();
                    assert_eq!(response.text, "ready");
                    response.fidelity.expect("public Chat admission fidelity")
                };
                assert_eq!(serde_json::to_value(request).unwrap(), original);
                let offered = offered.lock().unwrap();
                assert_eq!(offered.len(), 1);
                for decision in [&offered[0], &decision] {
                    let issues = decision.issues.clone().unwrap_or_default();
                    let expected = if foreign {
                        json!([
                            {"code":"request.addressed_elsewhere","path":"$.providerOptions.google","feature":"google options","fidelity":"native","reason":"addressed to google, not anthropic"},
                            {"code":"request.addressed_elsewhere","path":"$.reasoning.includeThoughts","feature":"reasoning includeThoughts","fidelity":"native","reason":"a reasoning control anthropic has no field for"}
                        ])
                    } else {
                        json!([])
                    };
                    assert_eq!(
                        serde_json::to_value(issues).unwrap(),
                        expected,
                        "stream={stream} manual={manual} foreign={foreign}"
                    );
                    assert_eq!(
                        decision.degradations.iter().any(|loss| loss.code
                            == "provider.degradation.anthropic.adaptive_thinking_manual_budget"),
                        manual
                    );
                }
                let requests = recorded.0.lock().unwrap();
                assert_eq!(requests.len(), 1);
                assert!(requests[0].get("cachedContent").is_none());
                assert!(requests[0]["thinking"].get("includeThoughts").is_none());
                if manual {
                    assert_eq!(
                        requests[0]["thinking"],
                        json!({"type":"enabled","budget_tokens":1024})
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn public_messages_chat_admits_effective_native_tool_choice_before_manual_thinking() {
    use tokedex_core::provider::Provider;
    let catalogue = Catalogue::bundled().unwrap();
    let model = catalogue.facts()["anthropic"]["messagesWire"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| {
            row[1]["thinkingBlock"] == "accepted"
                && row[1]["adaptiveThinking"] == "absent"
                && row[1]["outputEffort"] == "absent"
        })
        .unwrap()[0]
        .as_str()
        .unwrap();
    for streamed in [false, true] {
        for placement in ["default", "provider", "extra"] {
            for choice in [
                json!({"type":"auto","disable_parallel_tool_use":true}),
                json!({"type":"none"}),
                json!({"type":"any"}),
                json!({"type":"tool","name":"lookup"}),
            ] {
                let allowed = matches!(choice["type"].as_str(), Some("auto" | "none"));
                let recorded = Arc::new(Recorded(Mutex::new(vec![])));
                let mut options = AnthropicOptions::new("obvious-fixture-key");
                options.transport = Some(recorded.clone());
                options.default_args = Some(serde_json::from_value(json!({"tool_choice":if placement=="default" {choice.clone()} else {json!({"type":"any"})}})).unwrap());
                let provider = anthropic::anthropic(options).unwrap();
                let mut value = json!({"model":model,"messages":[{"role":"user","content":"Reply ready."}],"maxOutputTokens":4096,"reasoning":{"mode":"adaptive","effort":"low"}});
                if placement != "default" {
                    value["toolChoice"] = json!("required");
                    value["providerOptions"] = json!({"anthropic":{"tool_choice":if placement=="provider" {choice.clone()} else {json!({"type":"any"})}}});
                }
                if placement == "extra" {
                    value["extra"] = json!({"anthropic":{"tool_choice":choice}});
                }
                let mut request: ChatRequest = serde_json::from_value(value).unwrap();
                request.tools = Some(vec![tokedex_core::tools::ToolDef::passthrough(
                    "lookup",
                    "fixture tool",
                    json!({"type":"object","properties":{}}),
                )]);
                let original = serde_json::to_value(&request).unwrap();
                let context = RequestContext {
                    fidelity: Some(FidelityPolicy::BestEffort),
                    ..Default::default()
                };
                let result = if streamed {
                    let mut events = provider.stream(request.clone(), context);
                    let mut result = Ok(());
                    while let Some(event) = events.next().await {
                        if let Err(error) = event {
                            result = Err(error);
                            break;
                        }
                    }
                    result
                } else {
                    provider.chat(request.clone(), context).await.map(|_| ())
                };
                assert_eq!(serde_json::to_value(request).unwrap(), original);
                if allowed {
                    result.unwrap_or_else(|error| {
                        panic!("stream={streamed} placement={placement}: {error}")
                    });
                    let requests = recorded.0.lock().unwrap();
                    assert_eq!(requests.len(), 1);
                    assert_eq!(requests[0]["tool_choice"], choice);
                    assert_eq!(
                        requests[0]["thinking"],
                        json!({"type":"enabled","budget_tokens":1024})
                    );
                } else {
                    let error =
                        result.expect_err("forced tool choice must be refused before transport");
                    assert!(recorded.0.lock().unwrap().is_empty());
                    let RouterError::Configuration {
                        subkind: tokedex_core::errors::ConfigurationErrorSubkind::UnsupportedRequest,
                        source: Some(source),
                        ..
                    } = error
                    else {
                        panic!("expected typed Chat policy refusal")
                    };
                    let Some(RouterError::FidelityError(error)) =
                        source.downcast_ref::<RouterError>()
                    else {
                        panic!("expected original fidelity cause")
                    };
                    assert!(error.issues.iter().any(|issue|issue.path=="$.toolChoice" && issue.code.as_deref()==Some("provider.constraint.anthropic.manual_thinking_forced_tool_choice")),"{error:?}");
                }
            }
        }
    }
}

#[tokio::test]
async fn manual_thinking_discloses_the_group_approximation_once() {
    use tokedex_engine::{CallOptions, CompiledEngine};
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let deployment = compiled["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["trustedImplementationId"] == "anthropic.direct"
                && d["native"]["messagesWire"]["thinkingBlock"] == "accepted"
                && d["native"]["messagesWire"]["adaptiveThinking"] == "absent"
        })
        .unwrap();
    let credential = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let model = &compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "anthropic.messages"
                && g["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .contains(&deployment["deploymentId"])
        })
        .unwrap()["publicModelId"];
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let engine = CompiledEngine::new(RouterOptions {
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let mut request = CanonicalResponseRequest::from_value(json!({
        "model":model,"input":"ordinary","maxOutputTokens":4096,"store":false,
        "reasoning":{"mode":"adaptive","effort":"medium"}
    }))
    .unwrap();
    request.fidelity = Some(FidelityPolicy::BestEffort);
    let (_, decision) = engine
        .respond_with_fidelity(
            request,
            CallOptions {
                client_dialect: Some("anthropic.messages".into()),
                ..Default::default()
            },
            false,
        )
        .await
        .unwrap();
    let sent = recorded.0.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0]["thinking"],
        json!({"type":"enabled","budget_tokens":1024})
    );
    assert_eq!(decision.degradations.len(), 2);
    assert_eq!(
        decision.degradations[1].code,
        "provider.degradation.anthropic.reasoning_effort_manual_budget"
    );
    assert_eq!(decision.degradations[1].path, "$.reasoning.effort");
    assert_eq!(decision.degradations[0].path, "$.reasoning.mode");
    let loss = &decision.degradations[0];
    assert_eq!(
        loss.code,
        "provider.degradation.anthropic.adaptive_thinking_manual_budget"
    );
    assert_eq!(
        serde_json::to_value(loss).unwrap()["reasoning"],
        json!({
            "requested":{"mode":"adaptive","effort":"medium"},
            "effective":{"mode":"manual","budgetTokens":1024}
        })
    );
}
