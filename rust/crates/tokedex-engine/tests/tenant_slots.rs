use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::{
    continuation::InMemoryContinuationLeaseStore,
    errors::RouterError,
    ir::CanonicalResponseRequest,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_engine::{
    CallOptions, CompiledEngine, ContinuationOptions, EngineError, EngineOptions, GatewayErrorKind,
    InMemoryResponseContinuationStore,
};

mod common;

struct Recorded {
    requests: Mutex<Vec<HttpRequest>>,
    status: u16,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request.clone());
        let body = if self.status != 200 {
            json!({"error":{"type":"invalid_request_error","message":format!("fixture failure synthetic-resource {}", request.url)}}).to_string()
        } else if request.body["stream"] == true {
            [
                json!({"type":"message_start","message":{"id":"fixture","type":"message","role":"assistant","model":request.model,"content":[],"usage":{"input_tokens":2,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ].iter().map(|event| format!("event: {}\ndata: {event}\n\n", event["type"].as_str().unwrap())).collect()
        } else {
            json!({"id":"fixture","type":"message","role":"assistant","model":request.model,"content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"output_tokens":1}}).to_string()
        };
        Ok(HttpResponse::bytes(self.status, body))
    }
}

// An authored singleton exposes an installed templated Deployment. Its upstream
// origin, operations and capability facts remain exactly the installed authority.
// The tests send a static `x-api-key` credential and the slot value
// `synthetic-resource`, so the example is a templated host that takes both.
fn authority() -> (Value, Value) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut compiled = common::model_group_fixture(catalogue);
    let deployment = compiled["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            let static_key = d["operations"].as_array().unwrap().iter().all(|operation| {
                operation["authProfile"]["type"] == "api-key"
                    && operation["authProfile"]["header"] == "x-api-key"
            });
            let admits_fixture_slot = d["slots"].as_object().is_some_and(|slots| {
                !slots.is_empty()
                    && slots.values().all(|slot| {
                        regex::Regex::new(slot["pattern"].as_str().unwrap())
                            .unwrap()
                            .is_match("synthetic-resource")
                    })
            });
            d["enabled"] == true && static_key && admits_fixture_slot
        })
        .expect("installed templated authority with a static key")
        .clone();
    let native = &deployment["operations"][0];
    let mut group = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["clientDialectId"] == native["providerDialectId"]
                && g["operation"]["providerDialectId"] == native["providerDialectId"]
        })
        .unwrap()
        .clone();
    group["groupId"] = json!("fixture-templated-group");
    group["publicModelId"] = json!("fixture-templated");
    group["enabled"] = json!(true);
    group["discovery"] = json!({"listed":true});
    group["deploymentIds"] = json!([deployment["deploymentId"]]);
    group["canonicalModelId"] = deployment["modelId"].clone();
    group["routing"] = json!({"maxTotalNativeAttempts":1,"withinGroupRetryableFailureClasses":[],"fallbackRules":[]});
    group["totalNativeAttemptCeiling"] = json!(1);
    group["routingStrategy"] = catalogue.registries()["routingStrategy"]["strategies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["routingStrategyId"] == "routing.single.v1")
        .unwrap()
        .clone();
    for field in [
        "operationId",
        "providerDialectId",
        "nativeOperationId",
        "requestContractId",
        "responseContractId",
        "streamContractId",
        "replayContractId",
        "errorContractId",
        "continuationDomainId",
        "continuationPolicyId",
        "effectiveBehaviorBindings",
    ] {
        group["operation"][field] = native[field].clone();
    }
    group["operation"]["fidelityAdmission"] =
        json!({"defaultMode":"strict","requestModes":["strict"],"degradationDecisions":[]});
    group["operation"]
        .as_object_mut()
        .unwrap()
        .remove("reviewedDegradationApprovals");
    compiled["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .push(group);
    reseal(&mut compiled);
    (compiled, deployment)
}

fn reseal(compiled: &mut Value) {
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        compiled
    ));
}

fn rejects_before_lookup(mut authority: Value) -> bool {
    reseal(&mut authority);
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let result = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|_| panic!("admission must precede all lookups"))),
        transport: Some(transport.clone()),
        ..Default::default()
    });
    assert!(transport.requests.lock().unwrap().is_empty());
    matches!(result, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::Configuration)
}

// Keep the singleton and an exact installed ModelGroup/strategy witness, closing
// every fallback/member reference rather than leaving dangling retained groups.
fn narrowed_authority() -> (Value, Value) {
    let (mut compiled, deployment) = authority();
    let witness = compiled["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .min_by_key(|group| {
            group["models"]
                .as_array()
                .unwrap()
                .iter()
                .map(|member| member["deploymentGroups"].as_array().unwrap().len())
                .sum::<usize>()
        })
        .unwrap()
        .clone();
    let mut group_ids = BTreeSet::from(["fixture-templated-group".to_owned()]);
    for member in witness["models"].as_array().unwrap() {
        for reference in member["deploymentGroups"].as_array().unwrap() {
            group_ids.insert(reference["groupId"].as_str().unwrap().to_owned());
        }
    }
    loop {
        let before = group_ids.len();
        for group in compiled["deploymentGroups"].as_array().unwrap() {
            if !group_ids.contains(group["groupId"].as_str().unwrap()) {
                continue;
            }
            for rule in group["routing"]["fallbackRules"]
                .as_array()
                .into_iter()
                .flatten()
            {
                for id in rule["fallbackGroupIds"].as_array().into_iter().flatten() {
                    group_ids.insert(id.as_str().unwrap().to_owned());
                }
            }
            for route in group["routing"]["capabilityRoutes"]
                .as_array()
                .into_iter()
                .flatten()
            {
                group_ids.insert(route["groupId"].as_str().unwrap().to_owned());
            }
        }
        if group_ids.len() == before {
            break;
        }
    }
    compiled["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .retain(|group| group_ids.contains(group["groupId"].as_str().unwrap()));
    let deployment_ids: BTreeSet<_> = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|group| group["deploymentIds"].as_array().unwrap())
        .map(|id| id.as_str().unwrap().to_owned())
        .collect();
    compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .retain(|candidate| deployment_ids.contains(candidate["deploymentId"].as_str().unwrap()));
    let groups = compiled["deploymentGroups"].clone();
    for (field, reference, id) in [
        (
            "projectionContracts",
            "projectionContract",
            "projectionContractId",
        ),
        ("routingStrategies", "routingStrategy", "routingStrategyId"),
    ] {
        compiled[field]
            .as_array_mut()
            .unwrap()
            .retain(|definition| {
                groups
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|group| group[reference][id] == definition[id])
            });
    }
    compiled["modelGroupStrategies"]
        .as_array_mut()
        .unwrap()
        .retain(|strategy| {
            strategy["modelGroupStrategyId"]
                == witness["modelGroupStrategy"]["modelGroupStrategyId"]
                && strategy["modelGroupStrategyVersion"]
                    == witness["modelGroupStrategy"]["modelGroupStrategyVersion"]
        });
    compiled["modelGroups"] = json!([witness]);
    fn references(value: &Value, contracts: &mut BTreeSet<String>, domains: &mut BTreeSet<String>) {
        match value {
            Value::Array(values) => {
                for value in values {
                    references(value, contracts, domains);
                }
            }
            Value::Object(fields) => {
                for (key, value) in fields {
                    if key == "behaviorContractId" {
                        contracts.insert(value.as_str().unwrap().to_owned());
                    }
                    if key == "parameterDomainId" {
                        domains.insert(value.as_str().unwrap().to_owned());
                    }
                    references(value, contracts, domains);
                }
            }
            _ => {}
        }
    }
    let mut contracts = BTreeSet::new();
    let mut domains = BTreeSet::new();
    for field in [
        "deployments",
        "deploymentGroups",
        "projectionContracts",
        "routingStrategies",
    ] {
        references(&compiled[field], &mut contracts, &mut domains);
    }
    compiled["behaviorContractDefinitions"]
        .as_array_mut()
        .unwrap()
        .retain(|row| contracts.contains(row["behaviorContractId"].as_str().unwrap()));
    compiled["parameterDomainDefinitions"]
        .as_array_mut()
        .unwrap()
        .retain(|row| domains.contains(row["parameterDomainId"].as_str().unwrap()));
    // Only the authored singleton is listed; discovery must not resolve unrelated
    // retained dependency witnesses when this test calls models().
    for group in compiled["deploymentGroups"].as_array_mut().unwrap() {
        group["discovery"]["listed"] = json!(group["groupId"] == "fixture-templated-group");
    }
    for group in compiled["modelGroups"].as_array_mut().unwrap() {
        group["discovery"]["listed"] = json!(false);
    }
    reseal(&mut compiled);
    (compiled, deployment)
}

fn engine(
    authority: Value,
    deployment: &Value,
    value: Option<&str>,
    status: u16,
) -> (CompiledEngine, Arc<Recorded>, Arc<Mutex<usize>>) {
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status,
    });
    let reads = Arc::new(Mutex::new(0));
    let count = reads.clone();
    let reference = deployment["slotResolverRefs"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let credential = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let value = value.map(str::to_owned);
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            if name == credential {
                *count.lock().unwrap() += 1;
                return Some("fixture-key".into());
            }
            if name == reference {
                return value.clone();
            }
            None
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    (engine, transport, reads)
}

#[tokio::test]
async fn a_deployment_on_a_tenant_templated_host_serves_buffered_and_streamed() {
    let (authority, deployment) = authority();
    let (engine, transport, reads) =
        engine(authority, &deployment, Some("synthetic-resource"), 200);
    assert!(engine.models().contains(&"fixture-templated".to_owned()));
    let request = CanonicalResponseRequest::new("fixture-templated", "hello");
    let response = engine
        .respond(request.clone(), CallOptions::default(), false)
        .await
        .unwrap();
    assert!(serde_json::to_string(&response).unwrap().contains("ready"));
    let mut stream = engine.stream(request, CallOptions::default(), false);
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(event.unwrap());
    }
    assert!(serde_json::to_string(&events).unwrap().contains("ready"));
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    for request in requests.iter() {
        let template = deployment["providerApiOrigin"].as_str().unwrap();
        let name = deployment["slots"]
            .as_object()
            .unwrap()
            .keys()
            .next()
            .unwrap();
        assert_eq!(
            request.url,
            format!(
                "{}/v1/messages",
                template.replace(&format!("{{{name}}}"), "synthetic-resource")
            )
        );
        assert_eq!(request.headers["x-api-key"], "fixture-key");
        assert_eq!(request.body["model"], deployment["upstreamModelId"]);
    }
    assert!(*reads.lock().unwrap() > 0);
}

#[tokio::test]
async fn readiness_and_dispatch_use_distinct_slots_and_only_dispatch_is_scrubbed() {
    let (authority, deployment) = authority();
    let reference = deployment["slotResolverRefs"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    for streamed in [false, true] {
        for later in [Some("synthetic-resource"), None, Some("bad.example")] {
            let reads = Arc::new(Mutex::new(0));
            let lookup = reads.clone();
            let reference = reference.clone();
            let transport = Arc::new(Recorded {
                requests: Mutex::default(),
                status: 400,
            });
            let engine = CompiledEngine::new(EngineOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(move |name| {
                    if name == reference {
                        let mut reads = lookup.lock().unwrap();
                        *reads += 1;
                        // This singleton has readiness A, dispatch B; any subsequent
                        // read changes or loses the value rather than hiding a reread.
                        match *reads {
                            1 => Some("synthetic-resource".into()),
                            2 => Some("fixture-tenant".into()),
                            _ => later.map(str::to_owned),
                        }
                    } else {
                        Some("fixture-key".into())
                    }
                })),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            assert_eq!(*reads.lock().unwrap(), 0, "construction performs no lookup");
            let request = CanonicalResponseRequest::from_value(json!({
                "model": "fixture-templated", "input": "hello", "store": false
            }))
            .unwrap();
            let error = if streamed {
                let mut stream = engine.stream(request, CallOptions::default(), false);
                let error = stream.next().await.unwrap().unwrap_err();
                assert!(stream.next().await.is_none());
                error
            } else {
                engine
                    .respond(request, CallOptions::default(), false)
                    .await
                    .unwrap_err()
            };
            let requests = transport.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests[0].url.contains("fixture-tenant"));
            assert!(!requests[0].url.contains("synthetic-resource"));
            let diagnostic = format!("{error} {error:?}");
            assert!(diagnostic.contains("fixture failure synthetic-resource"));
            assert!(!diagnostic.contains("fixture-tenant"));
        }
    }
}

#[tokio::test]
async fn continuation_pins_the_deployment_not_resolved_slot_or_credential_values() {
    let (authority, deployment) = authority();
    let reference = deployment["slotResolverRefs"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let value = Arc::new(Mutex::new((
        "synthetic-resource".to_owned(),
        "fixture-first-key".to_owned(),
    )));
    let lookup = value.clone();
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            Some(if name == reference {
                lookup.lock().unwrap().0.clone()
            } else {
                lookup.lock().unwrap().1.clone()
            })
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let first = engine
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let next = |id: &str| {
        CanonicalResponseRequest::from_value(
            json!({"model":"fixture-templated","input":"continue","previousResponseId":id}),
        )
        .unwrap()
    };
    value.lock().unwrap().1 = "fixture-second-key".into();
    let second = engine
        .respond(next(&first.id), CallOptions::default(), false)
        .await
        .unwrap();
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
    value.lock().unwrap().0 = "fixture-tenant".into();
    let response = engine
        .respond(next(&second.id), CallOptions::default(), false)
        .await
        .unwrap();
    assert!(serde_json::to_string(&response).unwrap().contains("ready"));
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert!(requests[1].url.contains("synthetic-resource"));
    assert!(requests[2].url.contains("fixture-tenant"));
    assert_eq!(requests[1].headers["x-api-key"], "fixture-second-key");
    assert_eq!(requests[2].headers["x-api-key"], "fixture-second-key");
    for request in &requests[1..] {
        let history = request.body.to_string();
        assert!(history.contains("hello"));
        assert!(history.contains("ready"));
        assert!(history.contains("continue"));
    }
}

struct ToolRecorded(Arc<Recorded>);
#[async_trait]
impl HttpTransport for ToolRecorded {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if self.0.requests.lock().unwrap().is_empty() {
            self.0.requests.lock().unwrap().push(request.clone());
            return Ok(HttpResponse::bytes(200, json!({
                "id":"fixture-tool-response", "type":"message", "role":"assistant", "model":request.model,
                "content":[{"type":"tool_use","id":"fixture-call","name":"lookup","input":{"key":"fixture"}}],
                "stop_reason":"tool_use", "usage":{"input_tokens":2,"output_tokens":1}
            }).to_string()));
        }
        self.0.send(request, context).await
    }
}

#[tokio::test]
async fn tool_leases_pin_the_deployment_not_resolved_slot_or_credential_values() {
    let (authority, deployment) = authority();
    let reference = deployment["slotResolverRefs"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let value = Arc::new(Mutex::new(("synthetic-resource", "fixture-first-key")));
    let lookup = value.clone();
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            let value = lookup.lock().unwrap();
            Some(if name == reference { value.0 } else { value.1 }.into())
        })),
        transport: Some(Arc::new(ToolRecorded(transport.clone()))),
        ..Default::default()
    })
    .unwrap();
    let tools = json!([{"type":"function", "name":"lookup", "parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}}]);
    let first = engine
        .respond(
            CanonicalResponseRequest::from_value(json!({
                "model":"fixture-templated", "input":"hello", "tools":tools, "store":false
            }))
            .unwrap(),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let first = serde_json::to_value(first).unwrap();
    let call = first["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    *value.lock().unwrap() = ("fixture-tenant", "fixture-second-key");
    let mut stream = engine.stream(CanonicalResponseRequest::from_value(json!({
        "model":"fixture-templated", "input":[call, {"type":"function_call_output","callId":call["callId"],"output":"fixture answer"}], "tools":tools, "store":false
    })).unwrap(), CallOptions::default(), false);
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(event.unwrap());
    }
    assert!(serde_json::to_string(&events).unwrap().contains("ready"));
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].url.contains("synthetic-resource"));
    assert!(requests[1].url.contains("fixture-tenant"));
    assert_eq!(requests[1].headers["x-api-key"], "fixture-second-key");
    assert!(requests[1].body.to_string().contains("fixture answer"));
}

#[tokio::test]
async fn a_resealed_slot_reference_remap_refuses_the_old_authority_record() {
    let (authority, deployment) = authority();
    let original_reference = deployment["slotResolverRefs"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let store = Arc::new(InMemoryResponseContinuationStore::default());
    let leases = Arc::new(InMemoryContinuationLeaseStore::default());
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let build = |authority| {
        let original_reference = original_reference.clone();
        CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            credentials: Some(Arc::new(move |name| {
                Some(
                    if name == "FIXTURE_REMAPPED_RESOURCE" {
                        "fixture-tenant"
                    } else if name == original_reference {
                        "synthetic-resource"
                    } else {
                        "fixture-key"
                    }
                    .into(),
                )
            })),
            continuation: ContinuationOptions {
                store: Some(store.clone()),
                lease_store: Some(leases.clone()),
                owner_key: Some("fixture-owner".into()),
                ..Default::default()
            },
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap()
    };
    let first = build(authority.clone())
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let mut remapped = authority;
    for candidate in remapped["deployments"].as_array_mut().unwrap() {
        if candidate["providerTenantId"] == deployment["providerTenantId"] {
            for reference in candidate["slotResolverRefs"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                reference["reference"] = json!("FIXTURE_REMAPPED_RESOURCE");
            }
        }
    }
    reseal(&mut remapped);
    let remapped = build(remapped);
    let error = remapped
        .respond(
            CanonicalResponseRequest::from_value(json!({
                "model":"fixture-templated", "input":"continue", "previousResponseId":first.id
            }))
            .unwrap(),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(error, EngineError::Gateway(e) if e.kind == GatewayErrorKind::PreviousResponseNotFound)
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
    remapped
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "fresh request"),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].url.contains("fixture-tenant"));
}

#[tokio::test]
async fn missing_or_invalid_slots_are_unready_before_credentials_or_dispatch() {
    let (authority, deployment) = authority();
    for value in [
        None,
        Some(""),
        Some("bad.example"),
        Some("bad/path"),
        Some("bad@host"),
        Some("bad:443"),
        Some("upper\u{212a}ase"),
        Some("-bad"),
        Some("bad-"),
        Some("a"),
        Some("synthetic-resource\n"),
    ] {
        let (engine, transport, reads) = engine(authority.clone(), &deployment, value, 200);
        assert!(
            !engine.models().contains(&"fixture-templated".to_owned()),
            "{value:?}"
        );
        let error = engine
            .respond(
                CanonicalResponseRequest::new("fixture-templated", "hello"),
                CallOptions::default(),
                false,
            )
            .await
            .unwrap_err();
        assert!(
            matches!(&error, EngineError::Gateway(e) if e.kind == GatewayErrorKind::NotFound),
            "{value:?}: {error:?}"
        );
        assert_eq!(*reads.lock().unwrap(), 0, "{value:?}");
        assert!(transport.requests.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn compiled_authority_cannot_add_slots_to_a_literal_origin() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let mut group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "anthropic.messages"
                && group["operation"]["providerDialectId"] == "anthropic.messages"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| deployment.get("slots").is_none())
        })
        .expect("installed literal-origin singleton")
        .clone();
    group["groupId"] = json!("fixture-private-note-group");
    group["publicModelId"] = json!("fixture-private-note");
    let deployment_id = group["deploymentIds"][0].clone();
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .push(group);
    let deployment = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == deployment_id)
        .unwrap();
    deployment["slots"] = json!({
        "private-note": {
            "kind": "header",
            "headerName": "x-fixture-private-note",
            "pattern": "^.*$"
        }
    });
    deployment["slotResolverRefs"] = json!({
        "private-note": {"kind": "environment", "reference": "FIXTURE_PRIVATE_NOTE"}
    });
    reseal(&mut authority);
    let reads = Arc::new(Mutex::new(Vec::new()));
    let lookup = reads.clone();
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let result = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |reference| {
            lookup.lock().unwrap().push(reference.to_owned());
            Some(
                if reference == "FIXTURE_PRIVATE_NOTE" {
                    "synthetic-resource"
                } else {
                    "fixture-key"
                }
                .into(),
            )
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    });
    let error = match result {
        Err(error) => error,
        Ok(engine) => {
            let response = engine
                .respond(
                    CanonicalResponseRequest::new("fixture-private-note", "hello"),
                    CallOptions::default(),
                    false,
                )
                .await;
            let requests = transport.requests.lock().unwrap();
            assert_eq!(
                requests.len(),
                1,
                "unauthorized binding was admitted: {response:?}"
            );
            assert_eq!(
                requests[0].headers["x-fixture-private-note"],
                "synthetic-resource"
            );
            panic!("unreviewed environment-to-header authority was admitted and dispatched");
        }
    };
    assert!(matches!(error, EngineError::Gateway(e) if e.kind == GatewayErrorKind::Configuration));
    assert!(
        reads.lock().unwrap().is_empty(),
        "admission must precede all lookups"
    );
    assert!(transport.requests.lock().unwrap().is_empty());

    let (mut templated, installed) = crate::authority();
    let mut edited = 0;
    for candidate in templated["deployments"].as_array_mut().unwrap() {
        if candidate["providerApiId"] == installed["providerApiId"] {
            candidate["slots"]["private-note"] = json!({
                "kind":"header", "headerName":"x-fixture-private-note", "pattern":"^.*$"
            });
            candidate["slotResolverRefs"]["private-note"] =
                json!({"kind":"environment", "reference":"FIXTURE_PRIVATE_NOTE"});
            edited += 1;
        }
    }
    assert!(
        edited > 1,
        "the pin must be tested without a sibling disagreement"
    );
    assert!(
        rejects_before_lookup(templated),
        "all-sibling added header slot was admitted"
    );
}

#[test]
fn changed_installed_slot_definitions_are_rejected_before_lookup() {
    let (authority, deployment) = authority();
    let slot = deployment["slots"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap();
    let mut admitted = Vec::new();
    for all_siblings in [false, true] {
        for pattern in [
            "^fixture-tenant$",
            "^.*$",
            "^[invalid$",
            r"^\Afixture-tenant\z$",
            "^(?i:FIXTURE-TENANT)$",
        ] {
            let mut edited = authority.clone();
            for candidate in edited["deployments"].as_array_mut().unwrap() {
                if candidate["deploymentId"] == deployment["deploymentId"]
                    || (all_siblings && candidate["providerApiId"] == deployment["providerApiId"])
                {
                    candidate["slots"][slot]["pattern"] = json!(pattern);
                }
            }
            if !rejects_before_lookup(edited) {
                admitted.push(format!("all_siblings={all_siblings}, pattern={pattern}"));
            }
        }
    }
    let mut edited = authority;
    for candidate in edited["deployments"].as_array_mut().unwrap() {
        if candidate["providerApiId"] == deployment["providerApiId"] {
            candidate["slots"][slot] = json!({
                "kind":"header", "headerName":"x-fixture-resource", "pattern":"^.*$"
            });
        }
    }
    if !rejects_before_lookup(edited) {
        admitted.push("all-sibling slot altered to a header".to_owned());
    }
    assert!(
        admitted.is_empty(),
        "unreviewed slot definitions admitted: {admitted:?}"
    );
}

#[test]
fn removing_installed_slot_definitions_is_rejected_before_lookup() {
    let (authority, deployment) = authority();
    for all_siblings in [false, true] {
        let mut edited = authority.clone();
        for candidate in edited["deployments"].as_array_mut().unwrap() {
            if candidate["deploymentId"] == deployment["deploymentId"]
                || (all_siblings && candidate["providerApiId"] == deployment["providerApiId"])
            {
                candidate.as_object_mut().unwrap().remove("slots");
                candidate
                    .as_object_mut()
                    .unwrap()
                    .remove("slotResolverRefs");
            }
        }
        assert!(
            rejects_before_lookup(edited),
            "removed slot declarations admitted: all_siblings={all_siblings}"
        );
    }
}

#[tokio::test]
async fn reviewed_slot_definitions_keep_environment_reference_flexibility() {
    let (mut authority, mut deployment) = authority();
    for candidate in authority["deployments"].as_array_mut().unwrap() {
        if candidate["providerTenantId"] == deployment["providerTenantId"] {
            for reference in candidate["slotResolverRefs"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                reference["reference"] = json!("FIXTURE_TENANT_NAME");
            }
        }
    }
    for reference in deployment["slotResolverRefs"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        reference["reference"] = json!("FIXTURE_TENANT_NAME");
    }
    reseal(&mut authority);
    let (engine, transport, _) = engine(authority, &deployment, Some("synthetic-resource"), 200);
    let response = engine
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    assert!(serde_json::to_string(&response).unwrap().contains("ready"));
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn omitted_installed_credentials_are_unready_before_slot_or_provider_lookups() {
    let bundled = Catalogue::bundled().unwrap();
    let (compiled, deployment) = narrowed_authority();
    let names = |authority: &Value| {
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| {
                d["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<BTreeSet<_>>()
    };
    let retained = names(&compiled);
    let installed = names(bundled.compiled());
    assert!(
        retained.len() < installed.len(),
        "the fixture must omit installed credentials"
    );
    let omitted = installed.difference(&retained).next().unwrap().clone();
    let binding_credentials: BTreeSet<_> = bundled.facts()["providerBindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|binding| binding["credential"].as_str().unwrap())
        .collect();
    let host_only = bundled.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        // A plain-key row: a signing row's key and user are reserved, and refused as a slot.
        .filter(|host| host.get("authProfile").is_none())
        .map(|host| host["credential"].as_str().unwrap())
        .find(|name| !installed.contains(*name) && !binding_credentials.contains(*name))
        .expect("trusted plain-key host outside both deployment/binding inventories")
        .to_owned();
    assert!(!retained.contains(&host_only));
    let mut failures = Vec::new();
    for reference in [omitted, host_only, "FIXTURE_NONRESERVED_RESOURCE".into()] {
        let reserved = reference != "FIXTURE_NONRESERVED_RESOURCE";
        let mut authority = compiled.clone();
        for candidate in authority["deployments"].as_array_mut().unwrap() {
            if candidate["providerTenantId"] == deployment["providerTenantId"] {
                for slot in candidate["slotResolverRefs"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                {
                    slot["reference"] = json!(reference);
                }
            }
        }
        reseal(&mut authority);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let lookups = calls.clone();
        let slot_reference = reference.clone();
        let transport = Arc::new(Recorded {
            requests: Mutex::default(),
            status: 200,
        });
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            credentials: Some(Arc::new(move |name| {
                lookups.lock().unwrap().push(name.to_owned());
                Some(
                    if name == slot_reference {
                        "fixture-tenant"
                    } else {
                        "fixture-key"
                    }
                    .into(),
                )
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .expect("an unbound reserved reference is admitted but must resolve unready");
        assert!(
            calls.lock().unwrap().is_empty(),
            "admission performs no lookup"
        );
        let listed = engine.models().contains(&"fixture-templated".to_owned());
        let response = engine
            .respond(
                CanonicalResponseRequest::new("fixture-templated", "hello"),
                CallOptions::default(),
                false,
            )
            .await;
        let refused = matches!(&response, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::NotFound);
        let mut stream = engine.stream(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        );
        let first = stream.next().await.unwrap();
        let stream_refused =
            matches!(&first, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::NotFound);
        if reserved {
            if stream_refused {
                assert!(stream.next().await.is_none());
            } else {
                while let Some(event) = stream.next().await {
                    event.unwrap();
                }
            }
            let reads = calls.lock().unwrap();
            let requests = transport.requests.lock().unwrap();
            if listed || !refused || !stream_refused || !reads.is_empty() || !requests.is_empty() {
                failures.push(format!("{reference}: listed={listed}, response_refused={refused}, stream_refused={stream_refused}, callback_reads={}, requests={}", reads.len(), requests.len()));
            }
        } else {
            assert!(listed && response.is_ok() && first.is_ok());
            while let Some(event) = stream.next().await {
                event.unwrap();
            }
            assert_eq!(transport.requests.lock().unwrap().len(), 2);
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn installed_templates_admit_operator_owned_credential_and_tenant_references() {
    let (mut authority, mut deployment) = authority();
    let tenant = deployment["providerTenantId"].clone();
    for candidate in authority["deployments"].as_array_mut().unwrap() {
        if candidate["providerTenantId"] == tenant {
            candidate["providerTenantId"] = json!("fixture-tenant-account");
            candidate["credentialResolverRef"]["reference"] = json!("FIXTURE_NATIVE_KEY");
        }
    }
    deployment["providerTenantId"] = json!("fixture-tenant-account");
    deployment["credentialResolverRef"]["reference"] = json!("FIXTURE_NATIVE_KEY");
    reseal(&mut authority);
    let (engine, transport, reads) =
        engine(authority, &deployment, Some("synthetic-resource"), 200);
    engine
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].headers["x-api-key"], "fixture-key");
    assert!(*reads.lock().unwrap() > 0);
}

#[test]
fn trusted_host_only_credentials_cannot_be_remapped_to_another_provider() {
    let bundled = Catalogue::bundled().unwrap();
    let (mut authority, deployment) = authority();
    let installed_credentials: BTreeSet<_> = bundled.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|candidate| {
            candidate["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap()
        })
        .chain(
            bundled.facts()["providerBindings"]
                .as_array()
                .unwrap()
                .iter()
                .map(|binding| binding["credential"].as_str().unwrap()),
        )
        .collect();
    let host = bundled.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|host| {
            host["catalogueAdmission"] == false
                && host["providerId"] != deployment["providerId"]
                && !installed_credentials.contains(host["credential"].as_str().unwrap())
        })
        .expect("trusted host outside both deployment and provider-binding inventories");
    for candidate in authority["deployments"].as_array_mut().unwrap() {
        if candidate["providerTenantId"] == deployment["providerTenantId"] {
            candidate["credentialResolverRef"]["reference"] = host["credential"].clone();
        }
    }
    reseal(&mut authority);
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let result = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|_| panic!("admission must not read credentials"))),
        transport: Some(transport.clone()),
        ..Default::default()
    });
    assert!(
        matches!(result, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::Configuration),
        "a trusted host-only credential must not become another provider's auth reference"
    );
    assert!(transport.requests.lock().unwrap().is_empty());
}

#[test]
fn alias_credential_reference_is_rejected_before_lookup() {
    let (authority, deployment) = authority();
    let mut admitted = Vec::new();
    for reference in [
        json!({"kind":"environment", "reference":"GOOGLE_AI_API_KEY"}),
        json!({"kind":"environment", "reference":"TOKEDEX_FIXTURE"}),
        json!({"kind":"environment", "reference":"lowercase_key"}),
        json!({"kind":"environment", "reference":"AB"}),
        json!({"kind":"custom", "reference":"FIXTURE_NATIVE_KEY"}),
    ] {
        let mut edited = authority.clone();
        for candidate in edited["deployments"].as_array_mut().unwrap() {
            if candidate["providerTenantId"] == deployment["providerTenantId"] {
                candidate["credentialResolverRef"] = reference.clone();
            }
        }
        if !rejects_before_lookup(edited) {
            admitted.push(reference);
        }
    }
    assert!(
        admitted.is_empty(),
        "invalid credential references admitted: {admitted:?}"
    );
}

#[test]
fn a_literal_api_cannot_borrow_a_template_api_identity_to_remap_credentials() {
    let catalogue = Catalogue::bundled().unwrap();
    let deployments = catalogue.compiled()["deployments"].as_array().unwrap();
    // The borrowed identity stays installed beside the literal API that claims it.
    let template_api = deployments
        .iter()
        .find(|d| d.get("slots").is_some())
        .expect("installed templated Deployment")["providerApiId"]
        .clone();
    let literal_api = deployments.iter().find(|candidate| {
        candidate.get("slots").is_none()
            && deployments.iter().filter(|other| other["providerTenantId"] == candidate["providerTenantId"])
                .all(|other| other["providerApiId"] == candidate["providerApiId"])
            && deployments.iter().filter(|other| other["providerApiId"] == candidate["providerApiId"]).count() > 1
    }).expect("literal API with multiple siblings and exclusive account ownership")["providerApiId"].clone();
    let mut authority = catalogue.compiled().clone();
    reseal(&mut authority);
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    CompiledEngine::new(EngineOptions {
        authority: Some(authority.clone()),
        credentials: Some(Arc::new(|_| {
            panic!("closure admission must not read credentials")
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .expect("the installed authority is a valid dependency closure");
    assert!(transport.requests.lock().unwrap().is_empty());
    for candidate in authority["deployments"].as_array_mut().unwrap() {
        if candidate["providerApiId"] == literal_api {
            candidate["providerApiId"] = template_api.clone();
            candidate["credentialResolverRef"]["reference"] = json!("FIXTURE_NATIVE_KEY");
        }
    }
    assert!(
        rejects_before_lookup(authority),
        "a literal API borrowed an installed template identity and bypassed its credential pin"
    );
}

#[test]
fn a_single_sibling_cannot_remap_its_account_credential() {
    let (mut authority, deployment) = authority();
    assert!(
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|d| d["providerTenantId"] == deployment["providerTenantId"])
            .count()
            > 1
    );
    let target = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|d| d["deploymentId"] == deployment["deploymentId"])
        .unwrap();
    target["credentialResolverRef"]["reference"] = json!("FIXTURE_NATIVE_KEY");
    assert!(
        rejects_before_lookup(authority),
        "one sibling changed shared credential ownership"
    );
}

#[tokio::test]
async fn alias_slot_reference_is_unready_before_lookup_or_dispatch() {
    let (mut authority, deployment) = narrowed_authority();
    for candidate in authority["deployments"].as_array_mut().unwrap() {
        if candidate["providerTenantId"] == deployment["providerTenantId"] {
            for slot in candidate["slotResolverRefs"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                slot["reference"] = json!("GOOGLE_AI_API_KEY");
            }
        }
    }
    reseal(&mut authority);
    let reads = Arc::new(Mutex::new(Vec::new()));
    let lookup = reads.clone();
    let transport = Arc::new(Recorded {
        requests: Mutex::default(),
        status: 200,
    });
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |reference| {
            lookup.lock().unwrap().push(reference.to_owned());
            Some("fixture-tenant".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .expect("an unbound reserved reference is admitted but resolves unready");
    let listed = engine.models().contains(&"fixture-templated".to_owned());
    let response = engine
        .respond(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        )
        .await;
    let mut stream = engine.stream(
        CanonicalResponseRequest::new("fixture-templated", "hello"),
        CallOptions::default(),
        false,
    );
    let first = stream.next().await.unwrap();
    while let Some(event) = stream.next().await {
        event.unwrap();
    }
    assert!(
        !listed
            && matches!(response, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::NotFound)
            && matches!(first, Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::NotFound)
            && reads.lock().unwrap().is_empty()
            && transport.requests.lock().unwrap().is_empty(),
        "reserved alias: listed={listed}, reads={}, requests={}",
        reads.lock().unwrap().len(),
        transport.requests.lock().unwrap().len()
    );
}

#[tokio::test]
async fn resolved_slot_values_are_scrubbed_from_public_upstream_errors() {
    let (authority, deployment) = authority();
    for status in [400, 401, 403, 404, 429, 503] {
        let (engine, transport, _) = engine(
            authority.clone(),
            &deployment,
            Some("synthetic-resource"),
            status,
        );
        let error = engine
            .respond(
                CanonicalResponseRequest::new("fixture-templated", "hello"),
                CallOptions::default(),
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(
            transport.requests.lock().unwrap().len(),
            1,
            "status {status}: {error:?}"
        );
        let diagnostic = format!("{error} {error:?}");
        assert!(
            diagnostic.contains("fixture failure"),
            "status {status}: {diagnostic}"
        );
        assert!(
            !diagnostic.contains("synthetic-resource"),
            "status {status}: {diagnostic}"
        );
        let mut stream = engine.stream(
            CanonicalResponseRequest::new("fixture-templated", "hello"),
            CallOptions::default(),
            false,
        );
        let error = stream.next().await.unwrap().unwrap_err();
        assert!(stream.next().await.is_none());
        let diagnostic = format!("{error} {error:?}");
        assert!(
            diagnostic.contains("fixture failure"),
            "status {status}: {diagnostic}"
        );
        assert!(
            !diagnostic.contains("synthetic-resource"),
            "status {status}: {diagnostic}"
        );
        assert_eq!(transport.requests.lock().unwrap().len(), 2);
    }
}
