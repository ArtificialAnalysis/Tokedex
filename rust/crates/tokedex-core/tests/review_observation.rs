#![cfg(feature = "provider-http")]

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::{
    canonical_execution::{
        CanonicalRequestContext, ModelResponseStream, ResponseCallOptions, respond, stream_response,
    },
    capabilities::CapabilitySet,
    errors::{BoxError, ProviderErrorSubkind, RouterError},
    ir::{
        CanonicalResponseRequest, FidelityReport, ModelInvocationResult, ModelStreamEvent,
        fidelity_report,
    },
    observers::LifecycleEvent,
    provider::{Provider, RequestContext},
    retry::RetryPolicy,
    router::{Route, RouterConfig, create_router},
    sinks::{ErrorEvent, RequestStartEvent, ResponseEvent, RetryAttemptSinkEvent, Sink},
    types::{ChatRequest, ChatResponse},
};

struct Fixture {
    calls: AtomicUsize,
    retry: bool,
    caps: CapabilitySet,
}

fn result() -> ModelInvocationResult {
    serde_json::from_value(json!({"responses":[{
        "id":"response-fixture","object":"response","provider":"fixture","model":"routed-model",
        "createdAt":1,"status":"completed","output":[{"type":"message","id":"message-fixture",
        "assistantMessageId":"turn-fixture","role":"assistant","content":[{"type":"output_text",
        "text":"private-answer","annotations":[]}]}],"usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5,
        "outputTokensDetails":{"reasoningTokens":1},"inputTokensDetails":{"cachedTokens":1}},
        "termination":{"reason":"stop"}}],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]})).unwrap()
}

#[async_trait]
impl Provider for Fixture {
    fn name(&self) -> &str {
        "fixture"
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }
    async fn chat(&self, _: ChatRequest, _: RequestContext) -> Result<ChatResponse, RouterError> {
        unreachable!()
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
        _: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 && self.retry {
            return Err(RouterError::Provider {
                admitted_fidelity: None,
                credential_fault: false,
                signed_state_rejected: false,
                client_safe_detail: None,
                upstream: None,

                subkind: ProviderErrorSubkind::ServerError,
                provider: "fixture".into(),
                model: "routed-model".into(),
                status_code: Some(503),
                invalid_response: false,
                message: "temporary".into(),
                provider_code: Some("busy".into()),
                provider_type: None,
                retry_after_ms: None,
                request_id: None,
                raw: None,
            });
        }
        Ok(result())
    }
    fn stream_events(
        &self,
        request: CanonicalResponseRequest,
        context: CanonicalRequestContext,
    ) -> ModelResponseStream {
        let failure = self.calls.fetch_add(1, Ordering::SeqCst) == 0 && self.retry;
        let _ = (request, context);
        Box::pin(async_stream::try_stream! {
                    if failure { Err(RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,
         subkind:ProviderErrorSubkind::ServerError,provider:"fixture".into(),model:"routed-model".into(),status_code:Some(503),invalid_response:false,message:"temporary".into(),provider_code:Some("busy".into()),provider_type:None,retry_after_ms:None,request_id:None,raw:None })?; }
                    let response = serde_json::to_value(&result().responses[0]).unwrap();
                    for (sequence, kind) in ["response.created", "response.completed"].into_iter().enumerate() {
                        yield serde_json::from_value::<ModelStreamEvent>(json!({"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":{"type":kind,"responseId":"response-fixture","sequenceNumber":sequence,"response":response}})).unwrap();
                    }
                })
    }
}

struct RecordingSink {
    records: Arc<Mutex<Vec<Value>>>,
    fail: bool,
}
impl RecordingSink {
    fn record(&self, value: Value) -> Result<(), BoxError> {
        self.records.lock().unwrap().push(value);
        if self.fail {
            Err(std::io::Error::other("sink failure").into())
        } else {
            Ok(())
        }
    }
}
#[async_trait]
impl Sink for RecordingSink {
    async fn on_request_start(&self, event: &RequestStartEvent) -> Result<(), BoxError> {
        self.record(json!({"type":"request_start","requestId":event.request_id,"provider":event.provider,"model":event.model,"summary":event.request_summary,"tags":event.route_tags}))
    }
    async fn on_response(&self, event: &ResponseEvent) -> Result<(), BoxError> {
        self.record(json!({"type":"response","requestId":event.request_id,"model":event.model,"usage":event.usage,"finishReason":event.finish_reason}))
    }
    async fn on_error(&self, event: &ErrorEvent) -> Result<(), BoxError> {
        self.record(json!({"type":"error","requestId":event.request_id,"data":event.data}))
    }
    async fn on_retry_attempt(&self, event: &RetryAttemptSinkEvent) -> Result<(), BoxError> {
        self.record(json!({"type":"retry","requestId":event.request_id,"attempt":event.attempt,"model":event.route.model}))
    }
}

async fn exercise(streaming: bool, fail_sink: bool) {
    let records = Arc::new(Mutex::new(Vec::<Value>::new()));
    let observer_records = records.clone();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Fixture {
                calls: AtomicUsize::new(0),
                retry: true,
                caps: CapabilitySet::new(),
            }),
            model: "routed-model".into(),
            tags: Some(vec!["route-tag".into()]),
        }],
        sinks: vec![Arc::new(RecordingSink {
            records: records.clone(),
            fail: fail_sink,
        })],
        observers: vec![Arc::new(move |event: &LifecycleEvent| {
            observer_records
                .lock()
                .unwrap()
                .push(json!({"observer":format!("{:?}",event.stage())}));
        })],
        retries: Some(RetryPolicy {
            max_attempts: 2,
            initial_backoff_ms: 0,
            ..RetryPolicy::default()
        }),
        ..RouterConfig::default()
    })
    .unwrap();
    let request=CanonicalResponseRequest::from_value(json!({"model":"public-model","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"private-prompt"},{"type":"input_image","source":{"type":"url","url":"https://image.invalid/private"}}]}],"tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}],"reasoning":{"effort":"low"}})).unwrap();
    let options = ResponseCallOptions {
        request_id: Some("request-fixture".into()),
        ..ResponseCallOptions::default()
    };
    if streaming {
        let events: Vec<_> = stream_response(&router, request, options).collect().await;
        assert!(events.iter().all(Result::is_ok));
        assert_eq!(events.len(), 2);
    } else {
        respond(&router, request, options).await.unwrap();
    }
    let records = records.lock().unwrap();
    let events: Vec<_> = records
        .iter()
        .filter(|event| event.get("type").is_some())
        .collect();
    assert_eq!(
        events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "request_start",
            "error",
            "retry",
            "request_start",
            "response"
        ]
    );
    assert!(
        events
            .iter()
            .all(|event| event["requestId"] == "request-fixture")
    );
    assert_eq!(
        events[0]["summary"],
        json!({"messageCount":1,"hasTools":true,"hasImages":true,"hasReasoning":true,"toolCount":1})
    );
    assert_eq!(events[0]["tags"], json!(["route-tag"]));
    assert_eq!(events[4]["usage"]["totalTokens"], 5);
    assert_eq!(events[4]["usage"]["reasoningOutputTokens"], 1);
    assert_eq!(events[4]["usage"]["cachedInputTokens"], 1);
    assert_eq!(events[4]["finishReason"], "stop");
    let serialized = serde_json::to_string(&events).unwrap();
    assert!(
        !serialized.contains("private-prompt")
            && !serialized.contains("private-answer")
            && !serialized.contains("image.invalid")
    );
    for (index, event) in records
        .iter()
        .enumerate()
        .filter(|(_, event)| event["type"] == "request_start")
    {
        let _ = event;
        assert_eq!(records[index - 1]["observer"], "PreSubmit");
    }
}

#[tokio::test]
async fn buffered_canonical_calls_deliver_bounded_sink_lifecycle() {
    exercise(false, false).await;
}
#[tokio::test]
async fn streamed_canonical_calls_deliver_bounded_sink_lifecycle() {
    exercise(true, false).await;
}
#[tokio::test]
async fn sink_failure_does_not_change_canonical_retry_or_output() {
    exercise(true, true).await;
}

#[tokio::test]
async fn dropping_a_canonical_stream_delivers_one_abort_to_sinks() {
    let records = Arc::new(Mutex::new(Vec::new()));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Fixture {
                calls: AtomicUsize::new(0),
                retry: false,
                caps: CapabilitySet::new(),
            }),
            model: "routed-model".into(),
            tags: None,
        }],
        sinks: vec![Arc::new(RecordingSink {
            records: records.clone(),
            fail: false,
        })],
        ..RouterConfig::default()
    })
    .unwrap();
    let request =
        CanonicalResponseRequest::from_value(json!({"model":"public-model","input":"hello"}))
            .unwrap();
    let mut stream = stream_response(&router, request, ResponseCallOptions::default());
    stream.next().await.unwrap().unwrap();
    drop(stream);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if records
                .lock()
                .unwrap()
                .iter()
                .any(|event| event["type"] == "error")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let records = records.lock().unwrap();
    assert_eq!(
        records
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["request_start", "error"]
    );
    assert_eq!(records[1]["data"]["kind"], "Network");
    assert_eq!(records[1]["data"]["subkind"], "Abort");
}
