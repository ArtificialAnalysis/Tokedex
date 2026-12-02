//! A Group admits the union of its members' fidelity, and each member serves
//! only what it admits itself.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::{FidelityDecision, FidelityPolicy};
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, CompiledEngine, EngineOptions};
mod common;
use common::FixtureEngine;

/// The loss both members review; only one defaults to best effort.
const LOSS: &str = "drop-reasoning-summary";
const MODEL: &str = "fixture-member-fidelity";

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

fn makes_loss(operation: &Value) -> bool {
    operation["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .is_some_and(|rules| {
            rules.iter().any(|rule| {
                rule["degradationId"] == LOSS
                    && rule["clientDialectId"] == "openai.responses"
                    && rule["defaultEligible"] != false
            })
        })
}

fn defaults_best_effort(operation: &Value) -> bool {
    operation["fidelityAdmission"]["defaultMode"] == "best_effort"
}

/// An installed Responses Group of two members that both review dropping a
/// reasoning summary, only one of which defaults to best effort, with its
/// fidelity derived as the regenerated catalogue derives it. Returns the
/// authority with the best-effort member first or second, and the member
/// ids, best-effort first.
fn fixture(lossy_first: bool) -> (Value, [String; 2]) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = common::union_authority(catalogue);
    let operation = |id: &Value, group: &Value| {
        catalogue.deployment(id.as_str().unwrap()).unwrap()["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["operationId"] == group["operation"]["operationId"])
            .unwrap()
            .clone()
    };
    let (index, members) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, group)| {
            let ids = group["deploymentIds"].as_array()?;
            if group["enabled"] != true
                || group["clientDialectId"] != "openai.responses"
                || ids.len() != 2
                || !ids.iter().all(|id| makes_loss(&operation(id, group)))
            {
                return None;
            }
            match [
                defaults_best_effort(&operation(&ids[0], group)),
                defaults_best_effort(&operation(&ids[1], group)),
            ] {
                [true, false] => Some((index, [ids[0].clone(), ids[1].clone()])),
                [false, true] => Some((index, [ids[1].clone(), ids[0].clone()])),
                _ => None,
            }
        })
        .expect(
            "an installed two-member Responses Group whose members differ only in default mode",
        );
    let row = &mut authority["deploymentGroups"][index];
    assert!(row["routingStrategy"]["maximumNativeAttempts"].as_u64() >= Some(2));
    row["publicModelId"] = json!(MODEL);
    row["deploymentIds"] = if lossy_first {
        json!([members[0], members[1]])
    } else {
        json!([members[1], members[0]])
    };
    row["routing"]["withinGroupRetryableFailureClasses"] = json!(["provider-unavailable"]);
    row["routing"]["maxTotalNativeAttempts"] = json!(2);
    row["routing"]["maxRequestNativeAttempts"] = json!(2);
    row["totalNativeAttemptCeiling"] = json!(2);
    common::rederive(catalogue, &mut authority);
    (authority, members.map(|id| id.as_str().unwrap().to_owned()))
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

/// A request, with `lossy` asking for a reasoning summary the members' Chat
/// wire drops.
fn request(lossy: bool) -> CanonicalResponseRequest {
    let mut value = json!({"model":MODEL,"maxOutputTokens":128,"store":false,"input":"ready?"});
    if lossy {
        value["reasoning"] = json!({"summary":"auto"});
    }
    CanonicalResponseRequest::from_value(value).unwrap()
}

async fn call(
    engine: &FixtureEngine,
    lossy: bool,
    fidelity: Option<FidelityPolicy>,
) -> Result<(), tokedex_engine::EngineError> {
    engine
        .with_options(CallOptions {
            fidelity,
            ..Default::default()
        })
        .respond(request(lossy))
        .await
        .map(|_| ())
}

/// A call whose fidelity decisions the transport records.
async fn observed(
    engine: &FixtureEngine,
    transport: &Arc<Replay>,
    lossy: bool,
) -> Result<(), tokedex_engine::EngineError> {
    let decisions = transport.clone();
    engine
        .with_options(CallOptions {
            on_fidelity_decision: Some(Arc::new(move |decision| {
                decisions.decisions.lock().unwrap().push(decision)
            })),
            ..Default::default()
        })
        .respond(request(lossy))
        .await
        .map(|_| ())
}

fn submitted(transport: &Replay) -> Vec<String> {
    transport.submitted.lock().unwrap().clone()
}

#[test]
fn a_group_admits_the_union_of_its_members_fidelity_and_rejects_their_meet() {
    for lossy_first in [true, false] {
        let (authority, _) = fixture(lossy_first);
        let group = authority["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["publicModelId"] == MODEL)
            .unwrap()
            .clone();
        assert!(
            makes_loss(&group["operation"]),
            "the union keeps one member's decision"
        );
        CompiledEngine::new(EngineOptions {
            authority: Some(authority.clone()),
            ..Default::default()
        })
        .unwrap();
        // The meet of the members, as the engine derived it before.
        let mut forged = authority;
        let row = forged["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|g| g["groupId"] == group["groupId"])
            .unwrap();
        row["operation"]["fidelityAdmission"]["degradationDecisions"]
            .as_array_mut()
            .unwrap()
            .retain(|rule| rule["degradationId"] != LOSS);
        forged.as_object_mut().unwrap().remove("contentDigest");
        forged["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &forged
        ));
        let error = CompiledEngine::new(EngineOptions {
            authority: Some(forged),
            ..Default::default()
        })
        .err()
        .expect("accepted the members' meet");
        assert!(
            error
                .to_string()
                .contains("operation tuple is not derived from its members"),
            "{error}"
        );
    }
}

#[tokio::test]
async fn a_strict_member_beside_a_best_effort_member_serves_only_what_it_admits_itself_and_a_retry_never_moves_a_loss_onto_it()
 {
    // With no mode named, the Group defaults to best effort, but the loss
    // reaches only the member that defaults to it, even ordered second.
    let (authority, [best, strict]) = fixture(false);
    let (engine, transport) = fixture_engine(authority, 0);
    call(&engine, true, None).await.unwrap();
    // A request needing no loss reaches the first member.
    call(&engine, false, None).await.unwrap();
    // Named best effort: both members admit the loss, so the first serves.
    call(&engine, true, Some(FidelityPolicy::BestEffort))
        .await
        .unwrap();
    assert_eq!(
        submitted(&transport),
        [best.clone(), strict.clone(), strict.clone()]
    );
    // Strict: no member serves it, and the refusal is the loss's own.
    let refused = call(&engine, true, Some(FidelityPolicy::Strict)).await;
    assert!(
        matches!(&refused, Err(tokedex_engine::EngineError::Router(error))
            if matches!(error.as_ref(), RouterError::FidelityError(fidelity)
                if fidelity.issues.iter().any(|issue| issue.path == "$.reasoning.summary"))),
        "{refused:?}"
    );
    assert_eq!(submitted(&transport).len(), 3);
    // The best-effort member fails first; its no-mode retry may not land on
    // the member that would not admit the loss.
    let (authority, [best, _]) = fixture(true);
    let (engine, transport) = fixture_engine(authority, 1);
    let _ = call(&engine, true, None).await;
    assert_eq!(submitted(&transport), [best]);
    // A request needing no loss retries on the other member.
    let (authority, [best, strict]) = fixture(true);
    let (engine, transport) = fixture_engine(authority, 1);
    call(&engine, false, None).await.unwrap();
    assert_eq!(submitted(&transport), [best, strict]);
}

#[tokio::test]
async fn a_strict_default_member_serving_a_no_mode_request_keeps_the_groups_best_effort_policy() {
    // The strict-default member, ordered first, serves a lossless request
    // with no mode named; the Group's best-effort default stays the policy.
    let (authority, [_, strict]) = fixture(false);
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["publicModelId"] == MODEL)
        .unwrap();
    assert_eq!(
        group["operation"]["fidelityAdmission"]["defaultMode"],
        "best_effort"
    );
    let (engine, transport) = fixture_engine(authority, 0);
    observed(&engine, &transport, false).await.unwrap();
    assert_eq!(submitted(&transport), [strict]);
    let decisions = transport.decisions.lock().unwrap();
    assert_eq!(decisions.len(), 1);
    assert_eq!(decisions[0].policy, FidelityPolicy::BestEffort);
    assert!(decisions[0].degradations.is_empty());
}

#[tokio::test]
async fn a_retry_candidate_that_would_report_other_degradations_is_never_shown_to_hooks() {
    // The best-effort member serves the loss first and fails; the other
    // member would not report it, so it gets no request, no decision and no
    // credential read.
    let (authority, [best, strict]) = fixture(true);
    let strict_reference = authority["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["deploymentId"] == strict.as_str())
        .unwrap()["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let best_reference = authority["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["deploymentId"] == best.as_str())
        .unwrap()["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(
        strict_reference, best_reference,
        "the members hold their own credentials"
    );
    let (engine, transport) = fixture_engine(authority, 1);
    assert!(observed(&engine, &transport, true).await.is_err());
    assert_eq!(submitted(&transport), [best]);
    assert_eq!(transport.decisions.lock().unwrap().len(), 1);
    assert!(
        !transport
            .credentials
            .lock()
            .unwrap()
            .contains(&strict_reference)
    );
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
            .find(|o| o["operationId"] == group["operation"]["operationId"])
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
                    &group["operation"]["effectiveBehaviorBindings"],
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
        &group["operation"]["fidelityAdmission"]["degradationDecisions"]
    ));
    assert!(!carries(
        &group["operation"]["reviewedDegradationApprovals"]
    ));
    let catalogue = Catalogue::bundled().unwrap();
    let member = catalogue.deployment(&lossy).unwrap()["operations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["operationId"] == group["operation"]["operationId"])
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
        let decisions = row["operation"]["fidelityAdmission"]["degradationDecisions"]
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
