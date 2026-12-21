//! Observer route identities survive local skips without spending native attempts.

use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::observers::LifecycleEvent;
use tokedex_core::observers::LifecycleStage;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_engine::EngineOptions as RouterOptions;

struct Replay {
    calls: Mutex<Vec<HttpRequest>>,
    fail_first: bool,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        let (response, packets) = if request.headers.contains_key("anthropic-version") {
            let response = json!({"id":"fixture-native","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}});
            let packets = vec![
                json!({"type":"message_start","message":{"id":"fixture-native","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ];
            (response, packets)
        } else if request.body.get("input").is_some() {
            let response = json!({"id":"fixture-native","status":"completed","output":[{"type":"message","id":"fixture-message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]});
            let packets = vec![json!({"type":"response.completed","response":response})];
            (response, packets)
        } else {
            let response = json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
            let packets = vec![
                json!({"id":"fixture-native","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}),
            ];
            (response, packets)
        };
        let mut calls = self.calls.lock().unwrap();
        calls.push(request);
        if self.fail_first && calls.len() == 1 {
            return Ok(HttpResponse::bytes(
                503,
                r#"{"error":{"message":"fixture unavailable"}}"#,
            ));
        }
        Ok(HttpResponse::bytes(
            200,
            if stream {
                packets
                    .iter()
                    .map(|packet| format!("data: {packet}\n\n"))
                    .collect::<String>()
                    + "data: [DONE]\n\n"
            } else {
                response.to_string()
            },
        ))
    }
}

struct Fixture {
    authority: Value,
    model: String,
    first_key: String,
    deployments: [String; 2],
    providers: [String; 2],
}
fn fixture(budget: usize) -> Fixture {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = common::model_group_fixture(catalogue);
    let groups = compiled["deploymentGroups"].as_array().unwrap();
    let deployments = compiled["deployments"].as_array().unwrap();
    let recorded = |candidate: &Value| {
        let member = groups
            .iter()
            .find(|g| g["groupId"] == candidate["groupId"])?;
        if member["deploymentIds"].as_array()?.len() != 1
            || !member["routing"]["fallbackRules"].as_array()?.is_empty()
            || !matches!(
                member["operations"][0]["providerDialectId"].as_str(),
                Some("openai.chat-completions" | "openai.responses" | "anthropic.messages")
            )
        {
            return None;
        }
        // Both endpoints must be ready with the fixture key alone.
        deployments.iter().find(|d| {
            d["deploymentId"] == member["deploymentIds"][0] && d["slotResolverRefs"].is_null()
        })
    };
    // Installed public groups rank their members, so the witness rebinds one to the
    // installed ordered strategy and leads with two independently credentialed candidates.
    let (index, lead, members) = compiled["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .filter(|(_, group)| group["enabled"] == true)
        .find_map(|(index, group)| {
            let cell = group["clientDialects"]
                .as_array()?
                .iter()
                .find(|cell| cell["clientDialectId"] == "openai.responses")?;
            let candidates: Vec<_> = cell["candidates"]
                .as_array()?
                .iter()
                .filter_map(|candidate| Some((candidate, recorded(candidate)?)))
                .collect();
            let (first, first_deployment) = candidates.first()?;
            let (second, second_deployment) = candidates.iter().find(|(_, deployment)| {
                deployment["credentialResolverRef"] != first_deployment["credentialResolverRef"]
            })?;
            Some((
                index,
                [(*first).clone(), (*second).clone()],
                [*first_deployment, *second_deployment],
            ))
        })
        .expect("an installed fallback with independent credentials and recorded wire dialects");
    let mut authority = compiled.clone();
    let group = &mut authority["modelGroups"][index];
    common::adopt_installed_strategy(group, |strategy| {
        strategy["strategy"]["pipeline"] == json!([])
    });
    let cell = group["clientDialects"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap();
    let candidates = cell["candidates"].as_array_mut().unwrap();
    candidates.retain(|candidate| !lead.contains(candidate));
    candidates.splice(0..0, lead);
    group["maxRequestNativeAttempts"] = json!(budget);
    let model = group["publicModelId"].as_str().unwrap().to_owned();
    let first_key = members[0]["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let deployment_ids =
        std::array::from_fn(|i| members[i]["deploymentId"].as_str().unwrap().to_owned());
    let providers = std::array::from_fn(|i| members[i]["providerId"].as_str().unwrap().to_owned());
    common::narrow_authority(&mut authority, &[&model]);
    Fixture {
        authority,
        model,
        first_key,
        deployments: deployment_ids,
        providers,
    }
}

#[derive(Debug)]
struct Observation {
    stage: LifecycleStage,
    route: usize,
    attempt: u32,
    deployment: Option<String>,
    provider: String,
}
fn client(
    fixture: &Fixture,
    skip_first: bool,
    fail_first: bool,
) -> (Router, Arc<Replay>, Arc<Mutex<Vec<Observation>>>) {
    let first_key = fixture.first_key.clone();
    let available = Arc::new(AtomicBool::new(true));
    let read = available.clone();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let capture = seen.clone();
    let replay = Arc::new(Replay {
        calls: Mutex::new(Vec::new()),
        fail_first,
    });
    let router = Router::new(RouterOptions {
        authority: Some(fixture.authority.clone()),
        credentials: Some(Arc::new(move |key| {
            (!key.ends_with("_WORKLOAD_IDENTITY")
                && (key != first_key || read.load(Ordering::SeqCst)))
            .then(|| "obvious-fixture-key".into())
        })),
        transport: Some(replay.clone()),
        observer: Some(Arc::new(move |event: &LifecycleEvent| {
            if let LifecycleEvent::Canonical { base, event } = event {
                capture.lock().unwrap().push(Observation {
                    stage: event.stage,
                    route: event.route_index,
                    attempt: base.attempt,
                    deployment: event.deployment_id.clone(),
                    provider: base.provider_name.clone(),
                });
            }
        })),
        ..Default::default()
    })
    .unwrap()
    .with_options(RequestOptions {
        on_fidelity_decision: Some(Arc::new(move |_| {
            if skip_first {
                available.store(false, Ordering::SeqCst);
            }
        })),
        ..Default::default()
    });
    (router, replay, seen)
}
async fn execute(router: &Router, model: &str, stream: bool) -> Result<(), Error> {
    let request =
        CanonicalResponseRequest::from_value(json!({"model":model,"input":"hello","store":false}))
            .unwrap();
    if stream {
        let mut events = router.stream(request);
        while let Some(event) = events.next().await {
            event?;
        }
    } else {
        router.respond(request).await?;
    }
    Ok(())
}
fn assert_identity(event: &Observation, fixture: &Fixture, route: usize) {
    assert_eq!(event.route, route, "{event:?}");
    assert_eq!(event.attempt, 0, "{event:?}");
    assert_eq!(
        event.deployment.as_deref(),
        Some(fixture.deployments[route].as_str())
    );
    assert_eq!(event.provider, fixture.providers[route]);
}

#[tokio::test]
async fn skipped_preparation_keeps_route_identity_without_spending_a_native_attempt() {
    let fixture = fixture(1);
    for stream in [false, true] {
        let (router, replay, observed) = client(&fixture, true, false);
        execute(&router, &fixture.model, stream).await.unwrap();
        assert_eq!(replay.calls.lock().unwrap().len(), 1);
        let observed = observed.lock().unwrap();
        assert_eq!(observed.first().unwrap().stage, LifecycleStage::RouteSelect);
        assert_eq!(observed.last().unwrap().stage, LifecycleStage::Completion);
        for event in observed.iter() {
            assert_identity(event, &fixture, 1);
        }
    }
}

#[tokio::test]
async fn native_failure_and_fallback_keep_each_routes_observer_identity() {
    let fixture = fixture(2);
    for stream in [false, true] {
        let (router, replay, observed) = client(&fixture, false, true);
        execute(&router, &fixture.model, stream).await.unwrap();
        assert_eq!(replay.calls.lock().unwrap().len(), 2);
        let observed = observed.lock().unwrap();
        let routes = observed
            .iter()
            .filter(|event| event.stage == LifecycleStage::RouteSelect)
            .map(|event| event.route)
            .collect::<Vec<_>>();
        assert_eq!(routes, [0, 1]);
        assert!(
            observed
                .iter()
                .any(|event| event.stage == LifecycleStage::Error && event.route == 0)
        );
        assert_eq!(observed.last().unwrap().stage, LifecycleStage::Completion);
        for event in observed.iter() {
            assert_identity(event, &fixture, event.route);
        }
    }
}

#[tokio::test]
async fn observer_accounting_does_not_expand_the_native_attempt_budget() {
    let fixture = fixture(1);
    for stream in [false, true] {
        let (router, replay, observed) = client(&fixture, false, true);
        assert!(execute(&router, &fixture.model, stream).await.is_err());
        assert_eq!(replay.calls.lock().unwrap().len(), 1);
        let observed = observed.lock().unwrap();
        assert_eq!(observed.last().unwrap().stage, LifecycleStage::Error);
        for event in observed.iter() {
            assert_identity(event, &fixture, 0);
        }
    }
}
