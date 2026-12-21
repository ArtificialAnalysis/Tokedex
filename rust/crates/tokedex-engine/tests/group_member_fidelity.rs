//! A Group keeps the promise of its exact control bindings over a member that
//! honours a control only lossily.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{FidelityDecision, FidelityPolicy};
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, CompiledEngine, EngineOptions};
mod common;
use common::FixtureEngine;

/// Answers each request, failing the first `failures` with a 503, and records
/// which member each dispatch reached.
#[derive(Default)]
struct Replay {
    calls: Mutex<usize>,
    submitted: Mutex<Vec<String>>,
    credentials: Mutex<Vec<String>>,
    decisions: Mutex<Vec<FidelityDecision>>,
    failures: usize,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        let attempt = {
            let mut calls = self.calls.lock().unwrap();
            *calls += 1;
            *calls
        };
        if attempt <= self.failures {
            return Ok(HttpResponse::bytes(503, "{}"));
        }
        let value = json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
        Ok(HttpResponse::bytes(200, value.to_string()))
    }
}

fn fixture_engine(authority: Value, failures: usize) -> (FixtureEngine, Arc<Replay>) {
    let transport = Arc::new(Replay {
        failures,
        ..Default::default()
    });
    let seen = transport.clone();
    let read = transport.clone();
    let engine = FixtureEngine::new(EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            read.credentials.lock().unwrap().push(name.to_owned());
            Some("fixture-key".into())
        })),
        transport: Some(transport.clone()),
        observer: Some(Arc::new(move |event: &LifecycleEvent| {
            if let LifecycleEvent::Canonical { event, .. } = event
                && event.stage == LifecycleStage::PreSubmit
            {
                seen.submitted
                    .lock()
                    .unwrap()
                    .push(event.deployment_id.clone().unwrap_or_default());
            }
        })),
        ..Default::default()
    })
    .unwrap();
    (engine, transport)
}

fn submitted(transport: &Replay) -> Vec<String> {
    transport.submitted.lock().unwrap().clone()
}

const PARALLEL: &str = "operational.parallel-tool-calls-false";
const EXACT_MODEL: &str = "fixture-exact-control";

/// An installed Chat Group binding `parallel_tool_calls: false` EXACT, cut to
/// one member that honours it only lossily, ordered first, and three that
/// honour it exactly. Returns the authority and the lossy member's id.
fn exact_fixture() -> (Value, String) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = common::union_authority(catalogue);
    let operation = |id: &Value, group: &Value| {
        catalogue.deployment(id.as_str().unwrap()).unwrap()["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["operationId"] == group["operations"][0]["operationId"])
            .unwrap()
            .clone()
    };
    let exact = |id: &Value, group: &Value| {
        common::exact_features(
            catalogue,
            &operation(id, group)["effectiveBehaviorBindings"],
        )
        .contains(PARALLEL)
    };
    let (index, lossy, honouring) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, group)| {
            if group["enabled"] != true
                || group["clientDialectId"] != "openai.chat-completions"
                || !common::exact_features(
                    catalogue,
                    &group["operations"][0]["effectiveBehaviorBindings"],
                )
                .contains(PARALLEL)
            {
                return None;
            }
            let ids = group["deploymentIds"].as_array()?;
            // Lossy: binds the control, only not exactly. A member that binds
            // no tools at all is no witness of a lossy honouring.
            let binds = |id: &Value| {
                operation(id, group)["effectiveBehaviorBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|binding| {
                        binding["behaviorContractId"] == "chat.tools.parallel-calls-disabled"
                    })
            };
            let lossy: Vec<_> = ids
                .iter()
                .filter(|id| binds(id) && !exact(id, group))
                .cloned()
                .collect();
            let honouring: Vec<_> = ids.iter().filter(|id| exact(id, group)).cloned().collect();
            (!lossy.is_empty() && honouring.len() >= 3)
                .then(|| (index, lossy[0].clone(), honouring[..3].to_vec()))
        })
        .expect("an installed Chat Group binding the control EXACT over one lossy member");
    let row = &mut authority["deploymentGroups"][index];
    row["publicModelId"] = json!(EXACT_MODEL);
    let mut ids = vec![lossy.clone()];
    ids.extend(honouring);
    row["deploymentIds"] = json!(ids);
    row["routing"]["withinGroupRetryableFailureClasses"] = json!([]);
    row["routing"]["maxTotalNativeAttempts"] = json!(1);
    row["routing"]["maxRequestNativeAttempts"] = json!(1);
    row["totalNativeAttemptCeiling"] = json!(1);
    common::rederive(catalogue, &mut authority);
    (authority, lossy.as_str().unwrap().to_owned())
}

async fn chat(
    engine: &FixtureEngine,
    transport: &Arc<Replay>,
    parallel_off: bool,
    with_tools: bool,
) -> Result<(), tokedex_engine::EngineError> {
    let mut value = json!({"model":EXACT_MODEL,"maxOutputTokens":128,"messages":[{"role":"user","content":"ready?"}]});
    if with_tools {
        value["tools"] = json!([{"name":"lookup","description":"Look up a key.","strictCompatible":true,"parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false}}]);
    }
    if parallel_off {
        value["parallelToolCalls"] = json!(false);
    }
    let decisions = transport.clone();
    engine
        .with_options(CallOptions {
            fidelity: Some(FidelityPolicy::BestEffort),
            on_fidelity_decision: Some(Arc::new(move |decision| {
                decisions.decisions.lock().unwrap().push(decision)
            })),
            ..Default::default()
        })
        .chat_create(serde_json::from_value::<tokedex_core::types::ChatRequest>(value).unwrap())
        .await
        .map(|_| ())
}

#[tokio::test]
async fn an_exact_chat_control_binding_keeps_its_promise_over_a_lossy_member() {
    let (authority, lossy) = exact_fixture();
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["publicModelId"] == EXACT_MODEL)
        .unwrap()
        .clone();
    // The Group's derivation leaves the lossy member's loss out.
    let carries = |rows: &Value| {
        rows.as_array()
            .into_iter()
            .flatten()
            .any(|rule| rule["when"]["semanticFeatureId"] == PARALLEL)
    };
    assert!(!carries(
        &group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
    ));
    assert!(!carries(
        &group["operations"][0]["reviewedDegradationApprovals"]
    ));
    let catalogue = Catalogue::bundled().unwrap();
    let member = catalogue.deployment(&lossy).unwrap()["operations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["operationId"] == group["operations"][0]["operationId"])
        .unwrap()
        .clone();
    let loss: Vec<_> = member["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|rule| rule["when"]["semanticFeatureId"] == PARALLEL)
        .cloned()
        .collect();
    if !loss.is_empty() {
        // Carrying the loss into the Group is refused at load.
        let mut forged = authority.clone();
        let row = forged["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|g| g["groupId"] == group["groupId"])
            .unwrap();
        let decisions = row["operations"][0]["fidelityAdmission"]["degradationDecisions"]
            .as_array_mut()
            .unwrap();
        decisions.extend(loss);
        decisions.sort_by_key(|d| {
            ["degradationId", "clientDialectId", "reportCarrierId"]
                .map(|k| d[k].as_str().unwrap_or("").to_owned())
        });
        forged.as_object_mut().unwrap().remove("contentDigest");
        forged["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &forged
        ));
        assert!(
            CompiledEngine::new(EngineOptions {
                authority: Some(forged),
                ..Default::default()
            })
            .is_err()
        );
    }
    // A request using the control never reaches the lossy member, ordered
    // first, and reports no loss.
    let (engine, transport) = fixture_engine(authority.clone(), 0);
    chat(&engine, &transport, true, true).await.unwrap();
    let served = submitted(&transport);
    assert_eq!(served.len(), 1);
    assert_ne!(served[0], lossy);
    assert!(
        transport.decisions.lock().unwrap()[0]
            .degradations
            .is_empty()
    );
    // A request without it is served by the lossy member, and so is one that
    // disables parallel calls but offers no tools, which asks nothing of it.
    for (parallel_off, with_tools) in [(false, true), (true, false)] {
        let (engine, transport) = fixture_engine(authority.clone(), 0);
        chat(&engine, &transport, parallel_off, with_tools)
            .await
            .unwrap();
        assert_eq!(submitted(&transport), std::slice::from_ref(&lossy));
    }
}
