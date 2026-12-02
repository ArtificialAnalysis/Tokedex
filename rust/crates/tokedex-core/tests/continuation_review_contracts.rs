#![cfg(feature = "provider-http")]

use async_trait::async_trait;
use futures::TryStreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::{
    canonical_continuation::{
        ResponseContinuationAttempt, ResponseContinuationOptions, ResponseContinuationSession,
        UnleasedToolCalls,
    },
    canonical_execution::{
        CanonicalRequestContext, ModelResponseStream, ResponseCallOptions, respond, stream_response,
    },
    capabilities::CapabilitySet,
    errors::{ConfigurationErrorSubkind, NetworkErrorSubkind, RouterError},
    ir::*,
    provider::{Provider, RequestContext},
    retry::RetryPolicy,
    router::{Route, RouterConfig, TokedexRouter, create_router},
    types::{ChatRequest, ChatResponse},
};

type Events = Arc<Mutex<Vec<String>>>;

fn refused(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::UnsupportedRequest,
        message: message.into(),
        source: None,
    }
}

fn transient() -> RouterError {
    RouterError::Network {
        admitted_fidelity: None,

        subkind: NetworkErrorSubkind::Other,
        provider: "first".into(),
        model: "upstream".into(),
        message: "fixture connection closed".into(),
        source: None,
    }
}

fn tool() -> Value {
    json!({
        "type":"function_call","id":"item_fixture","idSource":"router",
        "assistantMessageId":"assistant_fixture","status":"completed",
        "callId":"call_fixture","callIdSource":"provider","name":"lookup","arguments":"{}",
        "providerState":[{"type":"google.thought_signature","signature":"c2lnLW93bmVk","encoding":"base64"}]
    })
}

fn response(provider: &str, status: &str) -> CanonicalResponse {
    let mut value = json!({
        "id":format!("response_{provider}"),"object":"response","provider":provider,
        "model":"upstream","createdAt":1,"status":status,
        "output":if matches!(status,"completed"|"incomplete"){vec![tool()]}else{vec![]},
        "termination":{"reason":match status{"incomplete"=>"length","failed"=>"error","cancelled"=>"cancelled",_=>"tool_calls"}}
    });
    if status == "failed" {
        value["error"] = json!({"code":"fixture_failure","message":"fixture failure"});
    }
    CanonicalResponse::from_value(value).expect("valid terminal fixture")
}

fn result(provider: &str, status: &str) -> ModelInvocationResult {
    ModelInvocationResult {
        responses: vec![response(provider, status)],
        coordinates: vec![ResponseCoordinate {
            response_index: 0,
            input_index: 0,
            candidate_index: 0,
        }],
        invocation: None,
        fidelity: None,
        extensions: None,
    }
}

fn event(provider: &str, sequence: u64, fields: Value) -> ModelStreamEvent {
    let mut fields = fields;
    fields["sequenceNumber"] = json!(sequence);
    fields["responseId"] = json!(format!("response_{provider}"));
    ModelStreamEvent::Response(ModelResponseEvent {
        response_index: 0,
        input_index: 0,
        candidate_index: 0,
        event: CanonicalStreamEvent::from_value(fields).expect("valid event fixture"),
        invocation: None,
        fidelity: None,
    })
}

struct FixtureProvider {
    name: &'static str,
    status: &'static str,
    fail_after_tool: bool,
    termination: Option<&'static str>,
    metadata_only: bool,
    caps: CapabilitySet,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl FixtureProvider {
    fn invocation_result(&self) -> ModelInvocationResult {
        if self.metadata_only {
            return serde_json::from_value(json!({
                "invocation":{"id":"invocation_fixture"},"responses":[],"coordinates":[],
                "extensions":{"fixture":{"reason":"no response candidates"}}
            }))
            .unwrap();
        }
        let mut result = result(self.name, self.status);
        if let Some(reason) = self.termination {
            result.responses[0]
                .controls
                .insert("termination".into(), json!({"reason":reason}));
        }
        result
    }
}

#[async_trait]
impl Provider for FixtureProvider {
    fn name(&self) -> &str {
        self.name
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }
    async fn chat(&self, _: ChatRequest, _: RequestContext) -> Result<ChatResponse, RouterError> {
        panic!("canonical calls must not use Chat")
    }
    fn provider_profile(&self, _: &CanonicalResponseRequest) -> Result<Value, RouterError> {
        Ok(json!({"id":self.name,"provider":self.name,"capabilities":{}}))
    }
    fn analyze_request(
        &self,
        request: &CanonicalResponseRequest,
    ) -> Result<FidelityReport, RouterError> {
        Ok(fidelity_report(
            vec![],
            request.fidelity.unwrap_or_default(),
            vec![],
        ))
    }
    async fn invoke(
        &self,
        request: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::to_value(request).unwrap());
        Ok(self.invocation_result())
    }
    fn stream_events(
        &self,
        request: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> ModelResponseStream {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::to_value(request).unwrap());
        let result = self.invocation_result();
        if self.metadata_only {
            return Box::pin(futures::stream::iter(vec![Ok(
                ModelStreamEvent::Completed(ModelInvocationCompleted {
                    event: InvocationCompletedEvent {
                        kind: InvocationCompletedType::Completed,
                        sequence_number: 0,
                        result,
                    },
                    fidelity: None,
                }),
            )]));
        }
        let terminal = result.responses[0].clone();
        let mut opening = serde_json::to_value(&terminal).unwrap();
        opening["status"] = json!("in_progress");
        opening["output"] = json!([]);
        opening.as_object_mut().unwrap().remove("termination");
        opening.as_object_mut().unwrap().remove("error");
        let mut events = vec![Ok(event(
            self.name,
            0,
            json!({"type":"response.created","response":opening}),
        ))];
        if !terminal.output.is_empty() {
            events.push(Ok(event(
                self.name,
                1,
                json!({"type":"response.output_item.added","outputIndex":0,"item":tool()}),
            )));
            events.push(Ok(event(
                self.name,
                2,
                json!({"type":"response.output_item.done","outputIndex":0,"item":tool()}),
            )));
        }
        if self.fail_after_tool {
            events.push(Err(transient()));
        } else {
            events.push(Ok(event(
                self.name,
                3,
                json!({"type":format!("response.{}",self.status),"response":terminal}),
            )));
        }
        Box::pin(futures::stream::iter(events))
    }
}

fn provider(
    name: &'static str,
    status: &'static str,
    fail_after_tool: bool,
) -> Arc<FixtureProvider> {
    Arc::new(FixtureProvider {
        name,
        status,
        fail_after_tool,
        termination: None,
        metadata_only: false,
        caps: CapabilitySet::default(),
        requests: Arc::default(),
    })
}
fn router(providers: Vec<Arc<FixtureProvider>>) -> TokedexRouter {
    create_router(RouterConfig {
        routes: providers
            .into_iter()
            .map(|provider| Route {
                deployment_id: None,
                provider,
                model: "upstream".into(),
                tags: None,
            })
            .collect(),
        retries: Some(RetryPolicy {
            max_attempts: 1,
            ..RetryPolicy::default()
        }),
        ..RouterConfig::default()
    })
    .unwrap()
}

struct Session {
    events: Events,
    fail_complete: bool,
}
struct SessionAttempt {
    provider: String,
    events: Events,
    fail_complete: bool,
}
#[async_trait]
impl ResponseContinuationSession for Session {
    fn begin_attempt(
        &self,
        target: ProviderContinuationTarget,
    ) -> Result<Arc<dyn ResponseContinuationAttempt>, RouterError> {
        self.events
            .lock()
            .unwrap()
            .push(format!("begin:{}", target.provider));
        Ok(Arc::new(SessionAttempt {
            provider: target.provider,
            events: self.events.clone(),
            fail_complete: self.fail_complete,
        }))
    }
}
#[async_trait]
impl ResponseContinuationAttempt for SessionAttempt {
    fn validate_result(&self, _: &ModelInvocationResult) -> Result<(), RouterError> {
        Ok(())
    }
    fn validate_event(&self, _: &CanonicalStreamEvent) -> Result<(), RouterError> {
        Ok(())
    }
    async fn stage(&self, _: OpenContinuation, _: &str, _: Value) -> Result<(), RouterError> {
        self.events
            .lock()
            .unwrap()
            .push(format!("stage:{}", self.provider));
        Ok(())
    }
    async fn complete(&self, _: &ModelInvocationResult) -> Result<(), RouterError> {
        self.events
            .lock()
            .unwrap()
            .push(format!("complete:{}", self.provider));
        if self.fail_complete {
            Err(refused("fixture session commit refused"))
        } else {
            Ok(())
        }
    }
    fn discard(&self) {
        self.events
            .lock()
            .unwrap()
            .push(format!("discard:{}", self.provider));
    }
}
fn session(events: Events, fail_complete: bool) -> ResponseCallOptions {
    ResponseCallOptions {
        continuation_session: Some(Arc::new(Session {
            events,
            fail_complete,
        })),
        ..ResponseCallOptions::default()
    }
}
fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::new("public", "hello")
}

#[tokio::test]
async fn buffered_sessions_discard_non_ready_results_and_complete_success_once() {
    for status in ["incomplete", "failed", "cancelled", "completed"] {
        let events = Events::default();
        let result = respond(
            &router(vec![provider("first", status, false)]),
            request(),
            session(events.clone(), false),
        )
        .await
        .unwrap();
        assert_eq!(result.responses[0].status, response("first", status).status);
        let events = events.lock().unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| e.as_str() == "discard:first")
                .count(),
            usize::from(status != "completed"),
            "{status}: {events:?}"
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| e.as_str() == "complete:first")
                .count(),
            usize::from(status == "completed"),
            "{status}: {events:?}"
        );
    }
}

#[tokio::test]
async fn streamed_sessions_discard_non_ready_results_and_complete_success_once() {
    for status in ["incomplete", "failed", "completed"] {
        let events = Events::default();
        let streamed: Vec<_> = stream_response(
            &router(vec![provider("first", status, false)]),
            request(),
            session(events.clone(), false),
        )
        .try_collect()
        .await
        .unwrap();
        assert!(!streamed.is_empty());
        let events = events.lock().unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| e.as_str() == "discard:first")
                .count(),
            usize::from(status != "completed"),
            "{status}: {events:?}"
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| e.as_str() == "complete:first")
                .count(),
            usize::from(status == "completed"),
            "{status}: {events:?}"
        );
    }
}

#[tokio::test]
async fn session_completion_failure_discards_exactly_once() {
    for streaming in [false, true] {
        let events = Events::default();
        let router = router(vec![provider("first", "completed", false)]);
        let options = session(events.clone(), true);
        let error = if streaming {
            stream_response(&router, request(), options)
                .try_collect::<Vec<_>>()
                .await
                .unwrap_err()
        } else {
            respond(&router, request(), options).await.unwrap_err()
        };
        assert!(error.to_string().contains("session commit refused"));
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e.as_str() == "discard:first")
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn session_readiness_excludes_error_termination_and_metadata_only_results() {
    for streaming in [false, true] {
        for reason in [Some("error"), Some("cancelled"), None] {
            let events = Events::default();
            let mut provider = provider("first", "completed", false);
            let fixture = Arc::get_mut(&mut provider).unwrap();
            fixture.termination = reason;
            fixture.metadata_only = reason.is_none();
            let router = router(vec![provider]);
            if streaming {
                stream_response(&router, request(), session(events.clone(), false))
                    .try_collect::<Vec<_>>()
                    .await
                    .unwrap();
            } else {
                respond(&router, request(), session(events.clone(), false))
                    .await
                    .unwrap();
            }
            let events = events.lock().unwrap();
            assert_eq!(
                events
                    .iter()
                    .filter(|event| event.as_str() == "discard:first")
                    .count(),
                1,
                "stream={streaming}, reason={reason:?}: {events:?}"
            );
            assert!(!events.contains(&"complete:first".into()));
        }
    }
}

#[tokio::test]
async fn staged_session_tools_allow_uncommitted_failover_without_releasing_first_frames() {
    let events = Events::default();
    let first = provider("first", "completed", true);
    let second = provider("second", "completed", false);
    let observed = Arc::new(Mutex::new(Vec::new()));
    let mut options = session(events.clone(), false);
    let recorded = observed.clone();
    options.commits_public_output = Some(Arc::new(move |_, state| {
        recorded.lock().unwrap().push(state.continuation_persisted);
        false
    }));
    let streamed: Vec<_> = stream_response(
        &router(vec![first.clone(), second.clone()]),
        request(),
        options,
    )
    .try_collect()
    .await
    .unwrap();
    assert_eq!(first.requests.lock().unwrap().len(), 1);
    assert_eq!(second.requests.lock().unwrap().len(), 1);
    assert!(streamed.iter().all(
        |event| serde_json::to_value(event).unwrap()["event"]["responseId"] == "response_second"
    ));
    assert!(observed.lock().unwrap().iter().all(|persisted| !*persisted));
    let events = events.lock().unwrap();
    assert!(events.contains(&"stage:first".into()));
    assert_eq!(
        events
            .iter()
            .filter(|e| e.as_str() == "discard:first")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e.as_str() == "complete:second")
            .count(),
        1
    );
}

fn continuation(store: Arc<dyn ContinuationLeaseStore>) -> ResponseCallOptions {
    ResponseCallOptions {
        continuation: Some(ResponseContinuationOptions {
            store,
            owner_key: "fixture-owner".into(),
            public_model_group: "public".into(),
            lookup_references: None,
            lease_ttl_ms: Some(1000),
            now: Some(Arc::new(|| 1000)),
            random_uuid: None,
            unleased_tool_calls: UnleasedToolCalls::Refuse,
            on_unleased_tool_calls_served: None,
            tool_call_loss_point: false,
        }),
        ..ResponseCallOptions::default()
    }
}

#[tokio::test]
async fn durable_tool_leases_still_prevent_failover_when_public_projection_buffers() {
    let first = provider("first", "completed", true);
    let second = provider("second", "completed", false);
    let store = Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(|| 1000)));
    let mut options = continuation(store.clone());
    options.commits_public_output = Some(Arc::new(|_, _| false));
    let error = stream_response(&router(vec![first, second.clone()]), request(), options)
        .try_collect::<Vec<_>>()
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        RouterError::Network {
            subkind: NetworkErrorSubkind::Other,
            ..
        }
    ));
    assert!(second.requests.lock().unwrap().is_empty());
    let leases = store
        .resolve(ContinuationLeaseLookup {
            owner_key: "fixture-owner".into(),
            public_model_group: "public".into(),
            keys: vec![ContinuationLookupKey::ToolCall {
                call_id: "call_fixture".into(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
}

#[tokio::test]
async fn signed_replay_refuses_conflicting_client_state_and_restores_only_absent_state() {
    for supplied in [None, Some("c2lnLW93bmVk"), Some("c2lnLWNvbmZsaWN0")] {
        let provider = provider("first", "completed", false);
        let router = router(vec![provider.clone()]);
        let store = Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(|| 1000)));
        respond(&router, request(), continuation(store.clone()))
            .await
            .unwrap();
        let mut call = tool();
        if let Some(signature) = supplied {
            call["providerState"][0]["signature"] = json!(signature);
        } else {
            call.as_object_mut().unwrap().remove("providerState");
        }
        let replay=CanonicalResponseRequest::from_value(json!({"model":"public","input":[call,{"type":"function_call_output","callId":"call_fixture","output":"result"}]})).unwrap();
        let result = respond(&router, replay, continuation(store)).await;
        if supplied == Some("c2lnLWNvbmZsaWN0") {
            assert!(
                result.is_err(),
                "conflicting signed replay must fail before dispatch"
            );
            assert_eq!(provider.requests.lock().unwrap().len(), 1);
        } else {
            result.unwrap();
            let requests = provider.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(
                requests[1]["input"][0]["providerState"],
                tool()["providerState"]
            );
        }
    }
}
