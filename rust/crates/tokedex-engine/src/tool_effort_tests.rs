//! Compiled member policy governs tool reasoning before public submission.
//! No installed member claims the tools pin, so fixture-alpha's is authored.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, FidelityPolicy};
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_core::types::ChatRequest;

const PIN: &str = "pin-reasoning-effort-none-with-tools";
const MEMBER: &str = "fixture-alpha";
const EFFORT_DOMAIN: &str = "domain.fixture.chat-effort.v1";

fn effort_domain() -> Value {
    json!({"parameterDomainId":EFFORT_DOMAIN,"parameterId":"reasoning.effort",
        "bindingScope":{"kind":"ceiling-only"},"domain":{"kind":"enum","values":["none","low","medium","high"]}})
}

fn seal(domain: &str, value: &mut Value) {
    value["revision"] = json!(tokedex_catalogue::content_digest(
        &format!("{domain}/revision"),
        &value["revisionInputs"]
    ));
    value.as_object_mut().unwrap().remove("contentDigest");
    value["contentDigest"] = json!(tokedex_catalogue::content_digest(
        &format!("{domain}/content"),
        value
    ));
}

/// The generic authority with a member that takes tools only at effort none.
fn pinned_authority() -> Value {
    let mut authority: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/generic-authority.v1.json"
    ))
    .unwrap();
    authority["parameterDomainDefinitions"]
        .as_array_mut()
        .unwrap()
        .push(effort_domain());
    let effort = json!({"behaviorContractId":"behavior.openai.chat-completions.reasoning.v1",
        "parameterBindings":[{"parameterId":"reasoning.effort","parameterDomainId":EFFORT_DOMAIN}]});
    let carrier =
        authority["deploymentGroups"][0]["projectionContract"]["fidelityCeiling"]["reportCarriers"]
            [0]
        .clone();
    let rule = json!({"degradationId":PIN,"operationId":"chat.completions","action":"approximate","semanticClass":"advisory",
        "when":{"semanticFeatureId":"advisory.reasoning-effort","canonicalPath":"$.reasoning.effort"},
        "resultContract":{"kind":"reported-degradation","reportCode":"provider.degradation.openai.chat_tools_reasoning_effort_none"},
        "clientDialectId":carrier["clientDialectId"],"reportCarrierId":carrier["reportCarrierId"]});
    for deployment in authority["deployments"].as_array_mut().unwrap() {
        if deployment["deploymentId"] != MEMBER {
            continue;
        }
        let operation = &mut deployment["operations"][0];
        operation["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .push(effort.clone());
        let admission = &mut operation["fidelityAdmission"];
        admission["defaultMode"] = json!("best_effort");
        admission["requestModes"] = json!(["strict", "best_effort"]);
        for field in ["degradationDecisions", "reviewedDegradationApprovals"] {
            let rules = if field == "degradationDecisions" {
                &mut operation["fidelityAdmission"][field]
            } else {
                &mut operation[field]
            };
            rules.as_array_mut().unwrap().push(rule.clone());
        }
    }
    for group in authority["deploymentGroups"].as_array_mut().unwrap() {
        if !group["deploymentIds"]
            .as_array()
            .unwrap()
            .contains(&json!(MEMBER))
        {
            continue;
        }
        group["operations"][0]["fidelityAdmission"] = json!({"defaultMode":"best_effort",
            "requestModes":["strict","best_effort"],"degradationDecisions":[rule]});
        group["operations"][0]["reviewedDegradationApprovals"] = json!([rule]);
        if group["groupId"] == MEMBER {
            group["operations"][0]["effectiveBehaviorBindings"]
                .as_array_mut()
                .unwrap()
                .push(effort.clone());
            let capabilities = group["capabilities"].as_array_mut().unwrap();
            capabilities.push(json!("reasoning.control"));
            capabilities.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
        }
    }
    authority
}

/// The bundled runtime with the pinned authority, its domain in the registry admission reads.
fn pinned() -> Catalogue {
    installed(pinned_authority(), effort_domain())
}

/// The bundled runtime serving `authority`, whose invented `domain` joins the registry.
pub(super) fn installed(mut authority: Value, domain: Value) -> Catalogue {
    let bundled = Catalogue::bundled().unwrap();
    let mut runtime = bundled.runtime().clone();
    let registry = &mut runtime["registries"]["behaviorContract"];
    registry["parameterDomains"]
        .as_array_mut()
        .unwrap()
        .push(domain);
    seal("behavior-contract-registry-snapshot.v1", registry);
    for field in [
        "adapterRegistryDigest",
        "behaviorContractRegistry",
        "projectionContractRegistryDigest",
        "routingStrategyRegistryDigest",
        "modelGroupStrategyRegistryDigest",
    ] {
        authority["revisionInputs"][field] = bundled.compiled()["revisionInputs"][field].clone();
    }
    authority["revisionInputs"]["behaviorContractRegistry"]["contentDigest"] =
        registry["contentDigest"].clone();
    seal("compiled-provider-configuration.v1", &mut authority);
    runtime["compiled"] = authority;
    let mut facts = bundled.facts().clone();
    facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-catalogue-runtime.v1",
        &runtime
    ));
    seal("sdk-provider-facts.v1", &mut facts);
    Catalogue::parse(runtime, facts).unwrap()
}

#[derive(Clone)]
struct Cell {
    group_id: String,
    public_model: String,
    upstream_model: String,
    credential: String,
    default_policy: String,
    decision: Value,
}

fn cells() -> Vec<Cell> {
    let catalogue = pinned();
    let compiled = catalogue.compiled();
    let claims = |deployment: &Value, group: &Value| {
        deployment["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|operation| operation["operationId"] == group["operations"][0]["operationId"])
            .is_some_and(|operation| {
                operation["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["degradationId"] == PIN)
            })
    };
    let mut cells = Vec::new();
    for group in compiled["deploymentGroups"].as_array().unwrap() {
        let members: Vec<&Value> = group["deploymentIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| catalogue.deployment(id.as_str().unwrap()).unwrap())
            .collect();
        // A Group with a member that does not pin would serve tools there instead.
        if group["enabled"] != true
            || group["addressable"] == false
            || group["clientDialectId"] != "openai.chat-completions"
            || !group["publicModelId"].is_string()
            || !members.iter().all(|deployment| claims(deployment, group))
        {
            continue;
        }
        for deployment in members {
            let operation = &deployment["operations"][0];
            let decision = group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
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
            let domains = compiled["parameterDomainDefinitions"].as_array().unwrap();
            let efforts: Vec<&Value> = group["operations"][0]["effectiveBehaviorBindings"]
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
            cells.push(Cell {
                group_id: group["groupId"].as_str().unwrap().into(),
                public_model: group["publicModelId"].as_str().unwrap().into(),
                upstream_model: deployment["upstreamModelId"].as_str().unwrap().into(),
                credential: deployment["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap()
                    .into(),
                default_policy: group["operations"][0]["fidelityAdmission"]["defaultMode"]
                    .as_str()
                    .unwrap()
                    .into(),
                decision,
            });
        }
    }
    assert!(!cells.is_empty(), "the fixture exercises the policy");
    cells
}

#[derive(Default)]
pub(super) struct Replay(pub(super) Mutex<Vec<Value>>);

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
            json!({"id":"fixture-native","object":"chat.completion","created":1700000000,"model":body["model"],"choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()
        };
        Ok(HttpResponse::bytes(200, response))
    }
}

fn engine(
    cell: &Cell,
    transport: Arc<Replay>,
    observer: Option<crate::config::LifecycleObserver>,
) -> CompiledEngine {
    let key = cell.credential.clone();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |requested: &str| {
            (requested == key).then(|| "fixture-placeholder".into())
        })),
        transport: Some(transport),
        observer,
        ..Default::default()
    })
    .unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(pinned());
    engine
}

pub(super) async fn chat(
    engine: &CompiledEngine,
    request: ChatRequest,
    options: CallOptions,
    stream: bool,
) -> Result<Value, EngineError> {
    let request = tokedex_codecs::canonical::chat::request(&request)?;
    if !stream {
        let (response, fidelity) = engine.respond_with_fidelity(request, options, true).await?;
        let response = tokedex_codecs::canonical::chat::response(&response, Some(fidelity))?;
        return Ok(
            json!({"text":response.text,"decisions":response.fidelity.into_iter().collect::<Vec<_>>()}),
        );
    }
    let mut events = engine.stream_with_fidelity(request, options, true);
    let mut projection = tokedex_codecs::canonical::chat::ChatProjection::default();
    let mut text = String::new();
    let mut decisions = Vec::new();
    while let Some(event) = events.next().await {
        let event = event?;
        if let Some(delta) = projection.push(&event.event, event.fidelity)? {
            if let Some(part) = delta.text {
                text.push_str(&part);
            }
            if let Some(decision) = delta.fidelity {
                decisions.push(decision);
            }
        }
    }
    Ok(json!({"text":text,"decisions":decisions}))
}

async fn observe(
    cell: &Cell,
    stream: bool,
    policy: Option<FidelityPolicy>,
    effort: Option<&str>,
    tools: bool,
) -> Value {
    let replay = Arc::new(Replay::default());
    let engine = engine(cell, replay.clone(), None);
    let mut input = json!({"model":cell.public_model,"messages":[{"role":"user","content":"Look up one fixture key."}],"maxOutputTokens":128});
    if tools {
        input["tools"] = json!([{"name":"lookup","description":"Look up one fixture key.","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false},"strictCompatible":true}]);
    }
    if let Some(effort) = effort {
        input["reasoning"] = json!({"effort":effort});
    }
    let request: ChatRequest = serde_json::from_value(input).unwrap();
    let options = CallOptions {
        fidelity: policy,
        ..Default::default()
    };
    let result = chat(&engine, request, options, stream).await;
    let requests = replay.0.lock().unwrap().clone();
    let mut row = json!({"groupId":cell.group_id,"publicModel":cell.public_model,"upstreamModel":cell.upstream_model,"stream":stream,"policy":policy,"effort":effort,"tools":tools,"requests":requests});
    match result {
        Ok(result) => {
            row["ok"] = json!(true);
            row["result"] = result;
        }
        Err(EngineError::Router(error)) => {
            row["ok"] = json!(false);
            row["error"] = serde_json::to_value(error.to_data()).unwrap();
        }
        Err(EngineError::Gateway(error)) => {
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

#[test]
fn a_resealed_group_cannot_remove_derived_tool_reasoning_approval() {
    let pinned = pinned();
    for group in pinned.compiled()["deploymentGroups"].as_array().unwrap() {
        crate::catalogue::validate_operation_tuple(group, &pinned)
            .expect("the fixture's Groups derive from their members");
    }
    for cell in cells() {
        let mut group = pinned.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| group["groupId"] == cell.group_id)
            .unwrap()
            .clone();
        for field in ["degradationDecisions", "reviewedDegradationApprovals"] {
            let rules = if field == "degradationDecisions" {
                &mut group["operations"][0]["fidelityAdmission"][field]
            } else {
                &mut group["operations"][0][field]
            };
            if let Some(rules) = rules.as_array_mut() {
                rules.retain(|rule| rule["degradationId"] != PIN);
            }
        }
        let error = crate::catalogue::validate_operation_tuple(&group, &pinned)
            .expect_err("accepted a Group without its derived approval");
        assert!(
            error
                .to_string()
                .contains("operation tuple is not derived from its members")
        );
    }
}

#[tokio::test]
async fn canonical_effort_disclosures_use_ecmascript_scalar_strings() {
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
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let captured = recorded.clone();
        let replay = Arc::new(Replay::default());
        let engine = engine(
            &cell,
            replay.clone(),
            Some(Arc::new(move |event: &LifecycleEvent| {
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
        );
        for stream in [false, true] {
            for (effort, expected) in &values {
                recorded.lock().unwrap().clear();
                replay.0.lock().unwrap().clear();
                let request = CanonicalResponseRequest::from_value(json!({
                    "model":cell.public_model,"input":"Look up a fixture key.","store":false,
                    "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}}],
                    "reasoning":{"effort":effort}
                })).unwrap();
                let options = CallOptions {
                    fidelity: Some(FidelityPolicy::BestEffort),
                    ..Default::default()
                };
                if stream {
                    let events = engine
                        .stream(request, options, false)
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
                    engine.respond(request, options, false).await.unwrap();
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
