#![cfg(feature = "provider-http")]

use async_trait::async_trait;
use futures::TryStreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::{
    canonical_execution::{
        CanonicalRequestContext, ModelResponseStream, ResponseCallOptions, respond, stream_response,
    },
    capabilities::CapabilitySet,
    errors::RouterError,
    ir::{
        CanonicalResponseRequest, FidelityReport, ModelInvocationResult, ModelStreamEvent,
        fidelity_report,
    },
    provider::{Provider, RequestContext},
    router::{Route, RouterConfig, create_router},
    sinks::LoggingSink,
    types::{ChatRequest, ChatResponse},
};

#[derive(Clone, Copy)]
enum Metadata {
    Missing,
    Null,
    Large,
    MultiAggregate,
    MultiUnreported,
    InvocationOnly,
}

struct Fixture {
    metadata: Metadata,
    caps: CapabilitySet,
}
impl Fixture {
    fn result(&self) -> ModelInvocationResult {
        if matches!(self.metadata, Metadata::InvocationOnly) {
            return serde_json::from_value(json!({
                "invocation":{"id":"invocation_fixture","model":"upstream",
                    "usage":{"inputTokens":7,"outputTokens":5,"totalTokens":12}},
                "responses":[],"coordinates":[],
                "extensions":{"fixture":{"reason":"no response candidates"}}
            }))
            .unwrap();
        }
        let mut response = json!({
            "id":"response_fixture","object":"response","provider":"fixture",
            "model":"upstream","createdAt":1,"status":"completed","output":[],
        });
        match self.metadata {
            Metadata::Missing => {}
            Metadata::Null => {
                response["usage"] = Value::Null;
                response["termination"] =
                    json!({"reason":"unknown","nativeReason":"vendor_finished"});
            }
            Metadata::Large => {
                response["usage"] = json!({"inputTokens":4_294_967_312u64,"outputTokens":2,"totalTokens":4_294_967_314u64,
                    "inputTokensDetails":{"cachedTokens":4_294_967_300u64},"outputTokensDetails":{"reasoningTokens":1}});
                response["termination"] = json!({"reason":"stop"});
            }
            Metadata::MultiAggregate | Metadata::MultiUnreported => {
                response["termination"] = json!({"reason":"stop"});
                let mut other = response.clone();
                other["id"] = json!("response_other");
                let mut invocation = json!({"id":"invocation_fixture","model":"upstream"});
                if matches!(self.metadata, Metadata::MultiAggregate) {
                    invocation["usage"] =
                        json!({"inputTokens":7,"outputTokens":5,"totalTokens":12});
                } else {
                    other["termination"] = json!({"reason":"length"});
                }
                return serde_json::from_value(json!({
                    "invocation":invocation,"responses":[response,other],
                    "coordinates":[
                        {"responseIndex":0,"inputIndex":0,"candidateIndex":0},
                        {"responseIndex":1,"inputIndex":0,"candidateIndex":1}
                    ]
                }))
                .unwrap();
            }
            Metadata::InvocationOnly => unreachable!(),
        }
        serde_json::from_value(json!({"responses":[response],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]})).unwrap()
    }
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
        Ok(self.result())
    }
    fn stream_events(
        &self,
        _: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> ModelResponseStream {
        let result = self.result();
        let events = if result.responses.is_empty() {
            vec![
                serde_json::from_value::<ModelStreamEvent>(json!({"event":{
                    "type":"invocation.completed","sequenceNumber":0,"result":result
                }}))
                .unwrap(),
            ]
        } else {
            result
                .responses
                .iter()
                .enumerate()
                .map(|(index, response)| {
                    let mut event = json!({
                        "responseIndex":index,"inputIndex":0,"candidateIndex":index,
                        "event":{"type":"response.completed","responseId":response.id,
                            "sequenceNumber":0,"response":response}
                    });
                    if index == 0
                        && let Some(invocation) = &result.invocation
                    {
                        event["invocation"] = json!(invocation);
                    }
                    serde_json::from_value::<ModelStreamEvent>(event).unwrap()
                })
                .collect()
        };
        Box::pin(futures::stream::iter(events.into_iter().map(Ok)))
    }
}

async fn captured_response(metadata: Metadata, streaming: bool) -> Value {
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorded = lines.clone();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(Fixture {
                metadata,
                caps: CapabilitySet::new(),
            }),
            model: "upstream".into(),
            tags: None,
        }],
        sinks: vec![Arc::new(LoggingSink::with_logger(Arc::new(move |line| {
            recorded.lock().unwrap().push(line)
        })))],
        ..RouterConfig::default()
    })
    .unwrap();
    let request = CanonicalResponseRequest::new("public", "private prompt must stay out of sinks");
    if streaming {
        stream_response(&router, request, ResponseCallOptions::default())
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
    } else {
        respond(&router, request, ResponseCallOptions::default())
            .await
            .unwrap();
    }
    let lines = lines.lock().unwrap();
    assert!(!lines.iter().any(|line| line.contains("private prompt")));
    let responses: Vec<_> = lines
        .iter()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|event| event["event"] == "response")
        .collect();
    assert_eq!(
        responses.len(),
        1,
        "one terminal event per request: {responses:?}"
    );
    let response = responses.into_iter().next().unwrap();
    let request_start: Value = serde_json::from_str(&lines[0]).unwrap();
    assert_eq!(response["requestId"], request_start["requestId"]);
    response
}

#[tokio::test]
async fn canonical_logging_sink_keeps_absent_usage_and_termination_unknown() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::Missing, streaming).await;
        assert!(
            event.get("usage").is_none(),
            "unreported usage must be absent: {event}"
        );
        assert_eq!(event["finishReason"], "unknown");
    }
}

#[tokio::test]
async fn canonical_logging_sink_keeps_explicit_null_usage_unreported() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::Null, streaming).await;
        assert!(
            event.get("usage").is_none(),
            "null upstream usage is unreported: {event}"
        );
        assert_eq!(event["finishReason"], "unknown");
    }
}

#[tokio::test]
async fn canonical_logging_sink_preserves_u64_usage_counters() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::Large, streaming).await;
        assert_eq!(event["usage"]["inputTokens"], 4_294_967_312u64);
        assert_eq!(event["usage"]["totalTokens"], 4_294_967_314u64);
        assert_eq!(event["usage"]["cachedInputTokens"], 4_294_967_300u64);
        assert_eq!(event["usage"]["reasoningOutputTokens"], 1);
        assert_eq!(event["finishReason"], "stop");
    }
}

#[tokio::test]
async fn canonical_logging_sink_keeps_multi_candidate_invocation_usage_once() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::MultiAggregate, streaming).await;
        assert_eq!(
            event["usage"],
            json!({"inputTokens":7,"outputTokens":5,"totalTokens":12})
        );
        assert_eq!(event["finishReason"], "stop");
    }
}

#[tokio::test]
async fn canonical_logging_sink_keeps_multi_candidate_unknown_totals_and_disagreement() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::MultiUnreported, streaming).await;
        assert!(event.get("usage").is_none());
        assert_eq!(event["finishReason"], "unknown");
    }
}

#[tokio::test]
async fn canonical_logging_sink_completes_metadata_only_invocations() {
    for streaming in [false, true] {
        let event = captured_response(Metadata::InvocationOnly, streaming).await;
        assert_eq!(
            event["usage"],
            json!({"inputTokens":7,"outputTokens":5,"totalTokens":12})
        );
        assert_eq!(event["finishReason"], "unknown");
        assert_eq!(event["model"], "upstream");
    }
}
