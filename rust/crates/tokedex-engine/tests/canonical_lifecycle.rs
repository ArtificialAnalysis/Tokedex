use async_trait::async_trait;
use futures::StreamExt;
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::canonical_execution::ModelResponseStream;
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::capabilities::CapabilitySet;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::ModelInvocationResult;
use tokedex_core::ir::ModelStreamEvent;
use tokedex_core::observers::LifecycleEvent;
use tokedex_core::observers::LifecycleStage;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;

struct Model {
    caps: CapabilitySet,
    events: Vec<ModelStreamEvent>,
    calls: Arc<AtomicUsize>,
    fail_after: bool,
}
#[async_trait]
impl Provider for Model {
    fn name(&self) -> &str {
        "fixture"
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }
    async fn chat(
        &self,
        _: tokedex_core::types::ChatRequest,
        _: RequestContext,
    ) -> Result<tokedex_core::types::ChatResponse, RouterError> {
        unreachable!("canonical calls must not project into Chat")
    }
    async fn invoke(
        &self,
        _: CanonicalResponseRequest,
        _: tokedex_core::canonical_execution::CanonicalRequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        tokedex_core::ir::accumulate_model_invocation_stream(
            self.events
                .iter()
                .map(|event| serde_json::to_value(event).unwrap()),
        )
    }
    fn stream_events(
        &self,
        _: CanonicalResponseRequest,
        _: tokedex_core::canonical_execution::CanonicalRequestContext,
    ) -> ModelResponseStream {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut events = self.events.clone().into_iter().map(Ok).collect::<Vec<_>>();
        if self.fail_after {
            events.push(Err(tokedex_core::transport::network_error(
                "fixture",
                "fixture-model",
                "truncated fixture",
            )));
        }
        Box::pin(futures::stream::iter(events))
    }
}
fn events() -> Vec<ModelStreamEvent> {
    (0..2).flat_map(|index| {
        let response = json!({"id":format!("response-{index}"),"object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":"in_progress","output":[]});
        let created = json!({"responseIndex":index,"inputIndex":0,"candidateIndex":index,"invocation":{"id":"fixture-invocation"},"event":{"type":"response.created","responseId":response["id"],"sequenceNumber":0,"response":response}});
        let mut completed = response.clone();
        completed["status"] = json!("completed");
        completed["output"] = json!([{"type":"message","id":format!("message-{index}"),"assistantMessageId":format!("assistant-{index}"),"role":"assistant","content":[{"type":"output_text","text":format!("candidate {index}"),"annotations":[]}]}]);
        let mut terminal = json!({"responseIndex":index,"inputIndex":0,"candidateIndex":index,"event":{"type":"response.completed","responseId":response["id"],"sequenceNumber":1,"response":completed}});
        if index == 0 { terminal["invocation"] = json!({"id":"fixture-invocation","usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}}); }
        [created, terminal].map(|event|serde_json::from_value(event).unwrap())
    }).collect()
}

#[tokio::test]
async fn canonical_observers_receive_all_candidates_and_aggregate_usage_without_chat_projection() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let captured = seen.clone();
    let observer = Arc::new(move |event: &LifecycleEvent| {
        if let LifecycleEvent::Canonical { base, event } = event {
            captured.lock().unwrap().push((
                event.stage,
                base.request_id.clone(),
                event.route_index,
                event.event.clone(),
                event.result.clone(),
            ));
        }
    });
    let calls = Arc::new(AtomicUsize::new(0));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Model {
                caps: CapabilitySet::new(),
                events: events(),
                calls: calls.clone(),
                fail_after: false,
            }),
            model: "fixture-model".into(),
            tags: None,
        }],
        observers: vec![
            Arc::new(|_: &LifecycleEvent| panic!("fixture observer")),
            observer,
        ],
        ..Default::default()
    })
    .unwrap();
    let request = CanonicalResponseRequest::from_value(
        json!({"model":"public","input":"hello","candidateCount":2}),
    )
    .unwrap();
    let result = respond(&router, request.clone(), ResponseCallOptions::default())
        .await
        .unwrap();
    assert_eq!(result.responses.len(), 2);
    assert!(
        result
            .responses
            .iter()
            .all(|response| matches!(response.usage, tokedex_core::ir::Presence::Absent))
    );
    assert_eq!(
        result.invocation.as_ref().unwrap()["usage"]["totalTokens"],
        5
    );
    seen.lock().unwrap().clear();
    let output = stream_response(&router, request, ResponseCallOptions::default())
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let reconstructed = tokedex_core::ir::accumulate_model_invocation_stream(
        output
            .iter()
            .map(|event| serde_json::to_value(event).unwrap()),
    )
    .unwrap();
    assert_eq!(reconstructed.coordinates, result.coordinates);
    assert_eq!(
        reconstructed.invocation.as_ref().unwrap()["usage"]["totalTokens"],
        5
    );
    let observed = seen.lock().unwrap();
    assert_eq!(
        observed.iter().map(|event| event.0).collect::<Vec<_>>(),
        vec![
            LifecycleStage::RouteSelect,
            LifecycleStage::PreSubmit,
            LifecycleStage::StreamStart,
            LifecycleStage::Chunk,
            LifecycleStage::Chunk,
            LifecycleStage::Chunk,
            LifecycleStage::Chunk,
            LifecycleStage::StreamEnd,
            LifecycleStage::Completion
        ]
    );
    assert!(
        observed
            .iter()
            .all(|event| event.1 == observed[0].1 && event.2 == 0)
    );
    assert_eq!(
        observed
            .iter()
            .filter_map(|event| event.3.as_ref())
            .map(|event| serde_json::to_value(event).unwrap())
            .collect::<Vec<_>>(),
        output
            .iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        observed.last().unwrap().4.as_ref().unwrap().responses.len(),
        2
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn dropping_a_committed_canonical_stream_closes_observers_once_without_retry() {
    let stages = Arc::new(Mutex::new(Vec::new()));
    let captured = stages.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Model {
                caps: CapabilitySet::new(),
                events: events(),
                calls: calls.clone(),
                fail_after: false,
            }),
            model: "fixture-model".into(),
            tags: None,
        }],
        observers: vec![Arc::new(move |event: &LifecycleEvent| {
            captured.lock().unwrap().push(event.stage())
        })],
        retries: Some(RetryPolicy {
            max_attempts: 3,
            ..RetryPolicy::default()
        }),
        ..Default::default()
    })
    .unwrap();
    let mut stream = stream_response(
        &router,
        CanonicalResponseRequest::new("public", "hello"),
        ResponseCallOptions::default(),
    );
    assert!(stream.next().await.unwrap().is_ok());
    drop(stream);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        stages
            .lock()
            .unwrap()
            .iter()
            .filter(|stage| **stage == LifecycleStage::Error)
            .count(),
        1
    );
    assert!(!stages.lock().unwrap().contains(&LifecycleStage::Completion));
}

#[tokio::test]
async fn tool_affinity_is_staged_before_publication_and_prevents_retry_after_body_failure() {
    use tokedex_core::canonical_continuation::ResponseContinuationOptions;
    use tokedex_core::canonical_continuation::UnleasedToolCalls;
    use tokedex_core::ir::ContinuationLeaseLookup;
    use tokedex_core::ir::ContinuationLookupKey;
    let response = json!({"id":"tool-response","object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":"in_progress","output":[]});
    let item = json!({"type":"function_call","id":"tool-item","assistantMessageId":"tool-turn","callId":"fixture-call","callIdSource":"provider","name":"lookup","arguments":"{}"});
    let events = [
        json!({"type":"response.created","responseId":"tool-response","sequenceNumber":0,"response":response}),
        json!({"type":"response.output_item.added","responseId":"tool-response","sequenceNumber":1,"outputIndex":0,"item":item}),
        json!({"type":"response.output_item.done","responseId":"tool-response","sequenceNumber":2,"outputIndex":0,"item":item}),
    ].map(|event|serde_json::from_value(json!({"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":event})).unwrap()).to_vec();
    let calls = Arc::new(AtomicUsize::new(0));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Model {
                caps: CapabilitySet::new(),
                events,
                calls: calls.clone(),
                fail_after: true,
            }),
            model: "fixture-model".into(),
            tags: None,
        }],
        retries: Some(RetryPolicy {
            max_attempts: 3,
            ..RetryPolicy::default()
        }),
        ..Default::default()
    })
    .unwrap();
    let store = tokedex_core::continuation::create_in_memory_continuation_lease_store();
    let persisted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed = persisted.clone();
    let options = ResponseCallOptions {
        continuation: Some(ResponseContinuationOptions {
            store: store.clone(),
            owner_key: "fixture-owner".into(),
            public_model_group: "fixture-group".into(),
            lookup_references: None,
            lease_ttl_ms: None,
            now: None,
            random_uuid: None,
            unleased_tool_calls: UnleasedToolCalls::Refuse,
            on_unleased_tool_calls_served: None,
            tool_call_loss_point: false,
        }),
        commits_public_output: Some(Arc::new(move |_, state| {
            observed.fetch_or(state.continuation_persisted, Ordering::SeqCst);
            false
        })),
        ..Default::default()
    };
    let events = stream_response(
        &router,
        CanonicalResponseRequest::new("public", "lookup"),
        options,
    )
    .collect::<Vec<_>>()
    .await;
    assert!(events.last().unwrap().is_err());
    assert_eq!(events.iter().filter(|event| event.is_ok()).count(), 3);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(persisted.load(Ordering::SeqCst));
    let leases = store
        .resolve(ContinuationLeaseLookup {
            owner_key: "fixture-owner".into(),
            public_model_group: "fixture-group".into(),
            keys: vec![ContinuationLookupKey::ToolCall {
                call_id: "fixture-call".into(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
}
