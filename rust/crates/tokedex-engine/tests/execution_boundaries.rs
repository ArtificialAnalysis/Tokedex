use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::{
    errors::{NetworkErrorSubkind, RouterError},
    ir::CanonicalResponseRequest,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_engine::{CallOptions, CompiledEngine, EngineOptions};
mod common;

// Select installed facts, and narrow only the caller-owned routing policy.
fn bounded_authority() -> (Value, String) {
    let mut compiled = common::model_group_fixture(Catalogue::bundled().unwrap());
    let group = compiled["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["clientDialects"]
                .as_array()
                .unwrap()
                .iter()
                .any(|cell| {
                    cell["clientDialectId"] == "openai.chat-completions"
                        && cell["candidates"].as_array().unwrap().len() >= 2
                })
        })
        .expect("installed authority has a fallback model group");
    let model = group["publicModelId"].as_str().unwrap().to_owned();
    group["maxRequestNativeAttempts"] = json!(2);
    common::narrow_authority(&mut compiled, &[&model]);
    (compiled, model)
}

fn responses_delta(kind: &str, text: &str) -> String {
    let event = json!({
        "type": kind,
        "item_id": "fixture-item",
        "output_index": 0,
        "content_index": 0,
        "delta": text,
    });
    format!("data: {event}\n\n")
}

struct Recorded {
    calls: Mutex<Vec<HttpRequest>>,
    stream: bool,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let payload = if request.body.get("input").is_some() {
            responses_delta("response.output_text.delta", "committed")
        } else if request.body.get("contents").is_some() {
            "data: {\"candidates\":[{\"index\":0,\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"committed\"}]}}]}\n\n"
                .to_owned()
        } else if request.body.get("max_tokens").is_some() {
            "data: {\"type\":\"message_start\",\"message\":{\"id\":\"fixture-native\",\"content\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":0}}}\n\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"committed\"}}\n\n"
                .to_owned()
        } else {
            "data: {\"id\":\"fixture-native\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"committed\"},\"finish_reason\":null}]}\n\n"
                .to_owned()
        };
        let mut calls = self.calls.lock().unwrap();
        calls.push(request);
        if !self.stream || calls.len() == 1 {
            return Ok(HttpResponse::bytes(
                503,
                br#"{"error":{"type":"server_error"}}"#.to_vec(),
            ));
        }
        let failure = RouterError::Network {
            admitted_fidelity: None,

            subkind: NetworkErrorSubkind::Other,
            provider: "fixture".into(),
            model: "fixture".into(),
            message: "recorded connection interrupted".into(),
            source: None,
        };
        Ok(HttpResponse {
            status: 200,
            headers: Default::default(),
            body: Box::pin(futures::stream::iter(vec![
                Ok(bytes::Bytes::from(payload)),
                Err(failure),
            ])),
        })
    }
}
fn engine(authority: Value, transport: Arc<Recorded>) -> CompiledEngine {
    CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-only-key".into())
        })),
        transport: Some(transport),
        ..Default::default()
    })
    .unwrap()
}
#[tokio::test]
async fn compiled_fallback_obeys_the_request_attempt_budget() {
    let (authority, model) = bounded_authority();
    let transport = Arc::new(Recorded {
        calls: Mutex::new(Vec::new()),
        stream: false,
    });
    let error = engine(authority, transport.clone())
        .respond(
            CanonicalResponseRequest::new(model, "hello"),
            CallOptions::default(),
            true,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        tokedex_engine::EngineError::Router(error) if matches!(error.as_ref(),RouterError::Provider {
            subkind: tokedex_core::errors::ProviderErrorSubkind::ServiceUnavailable,
            ..
        })
    ));
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    // Two hosts can serve one upstream model id, so a candidate is its destination and model.
    assert_ne!(
        (&calls[0].url, &calls[0].model),
        (&calls[1].url, &calls[1].model),
        "the second call uses a different compiled candidate"
    );
}
#[tokio::test]
async fn stream_fails_over_before_output_and_stops_after_public_commitment() {
    let (authority, model) = bounded_authority();
    let transport = Arc::new(Recorded {
        calls: Mutex::new(Vec::new()),
        stream: true,
    });
    let engine = engine(authority, transport.clone());
    let mut stream = engine.stream(
        CanonicalResponseRequest::new(model, "hello"),
        CallOptions::default(),
        true,
    );
    let mut text = String::new();
    let mut failed = false;
    while let Some(event) = stream.next().await {
        match event {
            Ok(event) => {
                let value = serde_json::to_value(event).unwrap();
                if value["type"] == "response.output_text.delta" {
                    text.push_str(value["delta"].as_str().unwrap());
                }
            }
            Err(_) => {
                failed = true;
                break;
            }
        }
    }
    assert_eq!(text, "committed");
    assert!(failed);
    assert_eq!(transport.calls.lock().unwrap().len(), 2);
}

struct Controlled {
    refused: std::sync::atomic::AtomicBool,
    calls: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Controlled {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = if request.body.get("contents").is_some() {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}]})
        } else if request.body.get("max_tokens").is_some() {
            json!({"id":"fixture-native","type":"message","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else if request.body.get("input").is_some() {
            json!({"id":"fixture-native","status":"completed","output":[{"type":"message","id":"fixture-message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        } else {
            json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        self.calls.lock().unwrap().push(request);
        let (status, body) = if self.refused.load(std::sync::atomic::Ordering::SeqCst) {
            (401, json!({"error":{"type":"invalid_api_key"}}))
        } else {
            (200, body)
        };
        Ok(HttpResponse::bytes(status, body.to_string().into_bytes()))
    }
}
#[tokio::test]
async fn typed_preservation_survives_compiled_dispatch_and_rejects_mutation_and_foreign_association()
 {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["clientDialectId"] == "openai.responses"
                && group["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    let deployment = catalogue.deployment(id.as_str().unwrap()).unwrap();
                    // The fixture credential fills no endpoint slot, so every member needs none.
                    deployment["operations"][0]["providerDialectId"] == "openai.responses"
                        && deployment["slotResolverRefs"].is_null()
                })
        })
        .unwrap();
    let model = group["publicModelId"].as_str().unwrap();
    let association = tokedex_core::ir::NativeRequestAssociation {
        client_dialect_id: group["clientDialectId"].as_str().unwrap().into(),
        request_contract_id: group["projectionContract"]["requestContractId"]
            .as_str()
            .unwrap()
            .into(),
    };
    let transport = Arc::new(Controlled {
        refused: std::sync::atomic::AtomicBool::new(false),
        calls: Mutex::new(Vec::new()),
    });
    let engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-only-key".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut request = CanonicalResponseRequest::new(model, "preserve exactly");
    tokedex_core::ir::issue_native_request_preservation_marker(&mut request, association, model);
    engine
        .respond(request.clone(), CallOptions::default(), false)
        .await
        .unwrap();
    let mut changed = request.clone();
    changed.input = tokedex_core::ir::CanonicalInput::Text("tampered".into());
    assert!(
        engine
            .respond(changed, CallOptions::default(), false)
            .await
            .is_err()
    );
    let mut foreign = CanonicalResponseRequest::new(model, "preserve exactly");
    tokedex_core::ir::issue_native_request_preservation_marker(
        &mut foreign,
        tokedex_core::ir::NativeRequestAssociation {
            client_dialect_id: "anthropic.messages".into(),
            request_contract_id: "foreign".into(),
        },
        model,
    );
    assert!(
        engine
            .respond(foreign, CallOptions::default(), false)
            .await
            .is_err()
    );
    assert_eq!(transport.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn lifecycle_has_standard_attempt_fields_and_drop_balances_the_stream() {
    let (authority, model) = bounded_authority();
    let transport = Arc::new(Recorded {
        calls: Mutex::new(Vec::new()),
        stream: true,
    });
    let events = Arc::new(Mutex::new(
        Vec::<tokedex_core::observers::LifecycleEvent>::new(),
    ));
    let heard = events.clone();
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-only-key".into())
        })),
        transport: Some(transport),
        observer: Some(Arc::new(
            move |event: &tokedex_core::observers::LifecycleEvent| {
                heard.lock().unwrap().push(event.clone())
            },
        )),
        ..Default::default()
    })
    .unwrap();
    let mut stream = engine.stream(
        CanonicalResponseRequest::new(model, "hello"),
        CallOptions::default(),
        true,
    );
    while let Some(event) = stream.next().await {
        if serde_json::to_value(event.unwrap()).unwrap()["type"] == "response.output_text.delta" {
            break;
        }
    }
    drop(stream);
    let events = events.lock().unwrap();
    use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
    let stages: Vec<_> = events.iter().map(LifecycleEvent::stage).collect();
    assert_eq!(
        &stages[..4],
        &[
            LifecycleStage::RouteSelect,
            LifecycleStage::PreSubmit,
            LifecycleStage::StreamStart,
            LifecycleStage::Error
        ]
    );
    let LifecycleEvent::Canonical { event, .. } = events.last().unwrap() else {
        panic!("canonical lifecycle required")
    };
    assert_eq!(event.stage, LifecycleStage::Error);
    assert!(matches!(
        event.error,
        Some(tokedex_core::errors::RouterErrorData::Network {
            subkind: NetworkErrorSubkind::Abort,
            ..
        })
    ));
    let id = &events[0].base().request_id;
    for event in &*events {
        assert_eq!(&event.base().request_id, id);
        assert!(!event.base().provider_name.is_empty());
        assert!(!event.base().at.is_empty());
    }
    assert!(!format!("{events:?}").contains("fixture-only-key"));
}

#[test]
fn self_seals_cannot_change_routing_attempt_authority() {
    let mut authority = common::model_group_fixture(Catalogue::bundled().unwrap());
    let group = &mut authority["deploymentGroups"][0];
    group["routing"]["maxTotalNativeAttempts"] = json!(
        group["routingStrategy"]["maximumNativeAttempts"]
            .as_u64()
            .unwrap()
            + 1
    );
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    assert!(
        CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            ..Default::default()
        })
        .is_err()
    );
}

#[tokio::test]
async fn text_projection_can_fall_back_after_hidden_reasoning_but_typed_chat_commits_it() {
    struct ReasoningThenFailure(Mutex<usize>);
    #[async_trait]
    impl HttpTransport for ReasoningThenFailure {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            let mut count = self.0.lock().unwrap();
            *count += 1;
            let reasoning = *count == 1;
            let payload = if request.body.get("input").is_some() {
                if reasoning {
                    responses_delta("response.reasoning_text.delta", "hidden")
                } else {
                    responses_delta("response.output_text.delta", "visible")
                }
            } else if request.body.get("contents").is_some() {
                format!(
                    "data: {}\n\n",
                    json!({"candidates":[{"index":0,"content":{"role":"model","parts":[if reasoning{json!({"thought":true,"text":"hidden"})}else{json!({"text":"visible"})}]}}]})
                )
            } else if request.body.get("max_tokens").is_some() {
                [json!({"type":"message_start","message":{"id":"native","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),json!({"type":"content_block_start","index":0,"content_block":if reasoning{json!({"type":"thinking","thinking":""})}else{json!({"type":"text","text":""})}}),json!({"type":"content_block_delta","index":0,"delta":if reasoning{json!({"type":"thinking_delta","thinking":"hidden"})}else{json!({"type":"text_delta","text":"visible"})}})].into_iter().map(|value|format!("data: {value}\n\n")).collect()
            } else {
                format!(
                    "data: {}\n\n",
                    json!({"id":"native","choices":[{"index":0,"delta":if reasoning{json!({"reasoning_content":"hidden"})}else{json!({"content":"visible"})},"finish_reason":null}]})
                )
            };
            Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: Box::pin(futures::stream::iter(vec![
                    Ok(bytes::Bytes::from(payload)),
                    Err(RouterError::Network {
                        admitted_fidelity: None,

                        subkind: NetworkErrorSubkind::Other,
                        provider: request.provider,
                        model: request.model,
                        message: "fixture disconnect".into(),
                        source: None,
                    }),
                ])),
            })
        }
    }
    for text_only in [true, false] {
        let (authority, model) = bounded_authority();
        let transport = Arc::new(ReasoningThenFailure(Mutex::new(0)));
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        let request = CanonicalResponseRequest::new(model, "hello");
        let mut stream = if text_only {
            engine.stream_text_with_fidelity(request, CallOptions::default())
        } else {
            engine.stream_with_fidelity(request, CallOptions::default(), true)
        };
        let mut text = String::new();
        let mut reasoning = String::new();
        let mut failures = 0;
        while let Some(event) = stream.next().await {
            match event {
                Ok(event) => {
                    let value = serde_json::to_value(event.event).unwrap();
                    if value["type"] == "response.output_text.delta" {
                        text.push_str(value["delta"].as_str().unwrap());
                    }
                    if value["type"] == "response.reasoning_text.delta" {
                        reasoning.push_str(value["delta"].as_str().unwrap());
                    }
                }
                Err(_) => failures += 1,
            }
        }
        assert_eq!(failures, 1);
        if text_only {
            assert_eq!(text, "visible");
            assert!(reasoning.is_empty());
            assert_eq!(*transport.0.lock().unwrap(), 2);
        } else {
            assert_eq!(reasoning, "hidden");
            assert!(text.is_empty());
            assert_eq!(*transport.0.lock().unwrap(), 1);
        }
    }
}

struct UnavailableThenRefused {
    calls: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for UnavailableThenRefused {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let mut calls = self.calls.lock().unwrap();
        calls.push(request);
        Ok(if calls.len() == 1 {
            HttpResponse::bytes(
                503,
                br#"{"error":{"type":"server_error","message":"overloaded"}}"#.to_vec(),
            )
        } else {
            HttpResponse::bytes(
                400,
                br#"{"error":{"type":"invalid_request_error","message":"bad request"}}"#.to_vec(),
            )
        })
    }
}
#[tokio::test]
async fn a_later_models_refusal_ends_the_walk_and_reports_the_earlier_models_failure_beside_it() {
    let (mut authority, model) = bounded_authority();
    // Only single-host candidates, so the overloaded attempt ends its model
    // and the walk moves on to the next one rather than to a sibling host.
    let hosts: std::collections::BTreeMap<String, usize> = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| {
            (
                group["groupId"].as_str().unwrap().to_owned(),
                group["deploymentIds"].as_array().unwrap().len(),
            )
        })
        .collect();
    for cell in authority["modelGroups"][0]["clientDialects"]
        .as_array_mut()
        .unwrap()
    {
        if cell["clientDialectId"] == "openai.chat-completions" {
            let candidates = cell["candidates"].as_array_mut().unwrap();
            candidates.retain(|candidate| hosts[candidate["groupId"].as_str().unwrap()] == 1);
            assert!(candidates.len() >= 2, "two single-host candidates");
        }
    }
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    for stream in [false, true] {
        let transport = Arc::new(UnavailableThenRefused {
            calls: Mutex::new(Vec::new()),
        });
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(authority.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-only-key".into())
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let request = CanonicalResponseRequest::new(model.clone(), "hello");
        let error = if stream {
            let mut events = engine.stream(request, CallOptions::default(), true);
            loop {
                match events.next().await {
                    Some(Err(error)) => break error,
                    Some(Ok(_)) => {}
                    None => panic!("served"),
                }
            }
        } else {
            engine
                .respond(request, CallOptions::default(), true)
                .await
                .unwrap_err()
        };
        assert_eq!(transport.calls.lock().unwrap().len(), 2);
        let tokedex_engine::EngineError::Router(error) = error else {
            panic!("{error:?}")
        };
        // The later refusal still decides the answer.
        assert!(
            matches!(
                error.as_ref(),
                RouterError::Provider {
                    status_code: Some(400),
                    ..
                }
            ),
            "{error:?}"
        );
        let message = error.to_string();
        assert!(
            message.starts_with("provider request failed with HTTP 400; an earlier model, "),
            "{message}"
        );
        assert!(
            message.ends_with(", failed first: provider request failed with HTTP 503"),
            "{message}"
        );
    }
}
#[tokio::test]
async fn a_retry_within_the_group_ending_the_walk_adds_nothing() {
    let mut compiled = common::model_group_fixture(Catalogue::bundled().unwrap());
    // A ModelGroup candidate that retries an unavailable host on its next one, made the only candidate.
    let retries = |group: &Value| {
        group["deploymentIds"].as_array().unwrap().len() >= 2
            && group["routing"]["maxTotalNativeAttempts"].as_u64() >= Some(2)
            && group["routing"]["withinGroupRetryableFailureClasses"]
                .as_array()
                .is_some_and(|classes| classes.iter().any(|class| class == "provider-unavailable"))
    };
    let groups = compiled["deploymentGroups"].as_array().unwrap().clone();
    let (index, group) = compiled["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, entry)| {
            let cell = entry["clientDialects"]
                .as_array()?
                .iter()
                .find(|cell| cell["clientDialectId"] == "openai.chat-completions")?;
            cell["candidates"].as_array()?.iter().find_map(|candidate| {
                groups
                    .iter()
                    .find(|group| group["groupId"] == candidate["groupId"] && retries(group))
                    .map(|group| (index, group.clone()))
            })
        })
        .expect("an installed ModelGroup has a multi-host candidate");
    let model_group = &mut compiled["modelGroups"][index];
    model_group["maxRequestNativeAttempts"] = json!(2);
    for cell in model_group["clientDialects"].as_array_mut().unwrap() {
        if cell["clientDialectId"] == "openai.chat-completions" {
            cell["candidates"] = json!([{"groupId": group["groupId"]}]);
        }
    }
    let model = model_group["publicModelId"].as_str().unwrap().to_owned();
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let transport = Arc::new(UnavailableThenRefused {
        calls: Mutex::new(Vec::new()),
    });
    let error = CompiledEngine::new(EngineOptions {
        authority: Some(compiled),
        credentials: Some(Arc::new(|name: &str| match name {
            // A region and a key id of AWS's shape, so a Bedrock host in the
            // chosen Group serves like any other.
            "AWS_BEDROCK_REGION" => Some("us-east-1".into()),
            "AWS_BEDROCK_ACCESS_KEY_ID" => Some("FIXTUREONLYKEYID".into()),
            _ => (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-only-key".into()),
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap()
    .respond(
        CanonicalResponseRequest::new(model, "hello"),
        CallOptions::default(),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(transport.calls.lock().unwrap().len(), 2);
    assert_eq!(error.to_string(), "provider request failed with HTTP 400");
}
#[tokio::test]
async fn a_model_group_answers_with_its_keyed_candidates_refusal_not_an_unavailable_model() {
    let mut compiled = common::model_group_fixture(Catalogue::bundled().unwrap());
    let groups: std::collections::BTreeMap<String, Value> = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| (group["groupId"].as_str().unwrap().to_owned(), group.clone()))
        .collect();
    let deployments: std::collections::BTreeMap<String, Value> = compiled["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            (
                row["deploymentId"].as_str().unwrap().to_owned(),
                row.clone(),
            )
        })
        .collect();
    let references = |group_id: &str| -> std::collections::BTreeSet<String> {
        groups[group_id]["deploymentIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|id| {
                deployments[id.as_str().unwrap()]["credentialResolverRef"]["reference"].as_str()
            })
            .map(str::to_owned)
            .collect()
    };
    let reads_images = |group_id: &str| {
        groups[group_id]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|capability| capability == "input.image")
    };
    // A Chat ModelGroup with a candidate that cannot read images and one that
    // can, on credentials of their own.
    let (index, refusing, admitting) = compiled["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, model_group)| {
            let cell = model_group["clientDialects"]
                .as_array()?
                .iter()
                .find(|cell| cell["clientDialectId"] == "openai.chat-completions")?;
            let ids: Vec<&str> = cell["candidates"]
                .as_array()?
                .iter()
                .filter_map(|candidate| candidate["groupId"].as_str())
                .collect();
            ids.iter().find_map(|refusing| {
                (!reads_images(refusing)).then_some(())?;
                let admitting = ids.iter().find(|admitting| {
                    reads_images(admitting) && references(refusing).is_disjoint(&references(admitting))
                })?;
                Some((index, refusing.to_string(), admitting.to_string()))
            })
        })
        .expect("a Chat ModelGroup with a text-only candidate beside an image reader on another credential");
    let model = compiled["modelGroups"][index]["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned();
    for cell in compiled["modelGroups"][index]["clientDialects"]
        .as_array_mut()
        .unwrap()
    {
        if cell["clientDialectId"] == "openai.chat-completions" {
            cell["candidates"]
                .as_array_mut()
                .unwrap()
                .retain(|candidate| {
                    candidate["groupId"] == refusing.as_str()
                        || candidate["groupId"] == admitting.as_str()
                });
        }
    }
    common::narrow_authority(&mut compiled, &[&model]);
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let request = || {
        CanonicalResponseRequest::from_value(json!({"model": model, "input": [{"type": "message", "role": "user",
            "content": [{"type": "input_image", "source": {"type": "url", "url": "https://example.invalid/image.png"}}]}]}))
        .unwrap()
    };
    let keyed = references(&refusing);
    for (ready, unavailable) in [(keyed, false), (Default::default(), true)] {
        let transport = Arc::new(Recorded {
            calls: Mutex::new(Vec::new()),
            stream: false,
        });
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(compiled.clone()),
            credentials: Some(Arc::new(move |name: &str| {
                ready.contains(name).then(|| "fixture-only-key".into())
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let error = engine
            .respond(request(), CallOptions::default(), true)
            .await
            .unwrap_err();
        let not_found = matches!(&error, tokedex_engine::EngineError::Gateway(error)
            if error.kind == tokedex_engine::GatewayErrorKind::NotFound);
        assert_eq!(not_found, unavailable, "{error:?}");
        assert!(transport.calls.lock().unwrap().is_empty());
    }
}
