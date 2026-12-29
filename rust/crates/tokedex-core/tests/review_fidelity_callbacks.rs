#![cfg(feature = "provider-http")]

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::StreamExt;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::json;
use tokedex_core::{
    canonical_execution::{
        CanonicalRequestContext, ModelResponseStream, ResponseCallOptions, respond, stream_response,
    },
    capabilities::{CapabilitySet, ProviderCapability},
    errors::{NetworkErrorSubkind, RouterError},
    ir::{
        CanonicalResponseRequest, FidelityDecision, FidelityPolicy, FidelityReport,
        ModelInvocationResult, ModelStreamEvent, fidelity_report,
    },
    provider::{Provider, RequestContext},
    router::{Route, RouterConfig, create_router},
    types::{ChatDelta, ChatRequest, ChatResponse, Message, ToolCallDelta},
};
use tokedex_core::{
    chat::{ChatCallOptions, chat},
    provider::{FidelityAdmission, FidelityObserver},
    run::{RunOptions, run},
    run_stream::run_stream,
    stream::{StreamCallOptions, stream},
    structured::{StructuredOptions, structured},
};

struct RecordingProvider {
    caps: CapabilitySet,
    policies: Arc<Mutex<Vec<FidelityPolicy>>>,
}

fn result() -> ModelInvocationResult {
    serde_json::from_value(json!({"responses":[{
        "id":"response-fixture","object":"response","provider":"fixture","model":"routed-model",
        "createdAt":1,"status":"completed","output":[{"type":"message","id":"message-fixture",
        "assistantMessageId":"turn-fixture","role":"assistant","content":[{"type":"output_text","text":"ready","annotations":[]}]}],
        "usage":{"inputTokens":1,"outputTokens":1,"totalTokens":2},"termination":{"reason":"stop"}
    }],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]})).unwrap()
}

#[async_trait]
impl Provider for RecordingProvider {
    fn name(&self) -> &str {
        "fixture"
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }
    async fn chat(
        &self,
        request: ChatRequest,
        context: RequestContext,
    ) -> Result<ChatResponse, RouterError> {
        let decision = flat_admit(&context).await?;
        self.policies.lock().unwrap().push(decision.policy);
        Ok(flat_response(&request, decision))
    }
    fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
        cap == ProviderCapability::Streaming
    }
    fn stream(
        &self,
        request: ChatRequest,
        context: RequestContext,
    ) -> tokedex_core::provider::ChatStream {
        let policies = self.policies.clone();
        Box::pin(async_stream::try_stream! {
            let decision = flat_admit(&context).await?;
            policies.lock().unwrap().push(decision.policy);
            let response = flat_response(&request, decision.clone());
            for call in response.tool_calls {
                yield ChatDelta { tool_call_delta: Some(ToolCallDelta { index: 0, id: Some(call.id), name: Some(call.name), arguments_chunk: Some(serde_json::to_string(&call.arguments).unwrap()), signature: None }), ..Default::default() };
            }
            yield ChatDelta { text: Some(response.text), finish_reason: Some(response.finish_reason), usage: Some(response.usage), fidelity: Some(decision), ..Default::default() };
        })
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
        context: CanonicalRequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        self.policies
            .lock()
            .unwrap()
            .push(context.fidelity.as_ref().expect("admitted fidelity").policy);
        Ok(result())
    }
    fn stream_events(
        &self,
        _: CanonicalResponseRequest,
        context: CanonicalRequestContext,
    ) -> ModelResponseStream {
        self.policies
            .lock()
            .unwrap()
            .push(context.fidelity.as_ref().expect("admitted fidelity").policy);
        Box::pin(async_stream::try_stream! {
            let response = serde_json::to_value(&result().responses[0]).unwrap();
            for (sequence, kind) in ["response.created", "response.completed"].into_iter().enumerate() {
                yield serde_json::from_value::<ModelStreamEvent>(json!({"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":{
                    "type":kind,"responseId":"response-fixture","sequenceNumber":sequence,"response":response
                }})).unwrap();
            }
        })
    }
}

fn router() -> (
    tokedex_core::router::TokedexRouter,
    Arc<Mutex<Vec<FidelityPolicy>>>,
) {
    let policies = Arc::new(Mutex::new(vec![]));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(RecordingProvider {
                caps: [ProviderCapability::Streaming].into_iter().collect(),
                policies: policies.clone(),
            }),
            model: "routed-model".into(),
            tags: None,
        }],
        ..RouterConfig::default()
    })
    .unwrap();
    (router, policies)
}
fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({"model":"public-model","input":"ready"})).unwrap()
}

#[tokio::test]
async fn canonical_admission_is_a_trusted_replacement_for_buffered_and_streamed_calls() {
    for streaming in [false, true] {
        let (router, policies) = router();
        let options = ResponseCallOptions {
            admit_fidelity: Some(Arc::new(|mut decision| {
                decision.policy = FidelityPolicy::BestEffort;
                Box::pin(async move { Ok(decision.into()) })
            })),
            ..ResponseCallOptions::default()
        };
        if streaming {
            let events: Vec<_> = stream_response(&router, request(), options).collect().await;
            assert!(
                events.iter().all(Result::is_ok),
                "trusted callback replacement must reach the selected provider: {events:?}"
            );
            assert_eq!(events.len(), 2);
        } else {
            let output = respond(&router, request(), options)
                .await
                .expect("trusted callback replacement must reach the selected provider");
            assert_eq!(output.fidelity.unwrap().policy, FidelityPolicy::BestEffort);
        }
        assert_eq!(*policies.lock().unwrap(), vec![FidelityPolicy::BestEffort]);
    }
}

#[tokio::test]
async fn canonical_stream_opening_binds_invocation_identity_and_admitted_fidelity() {
    let (router, _) = router();
    let events = stream_response(&router, request(), ResponseCallOptions::default())
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let opening = serde_json::to_value(&events[0]).unwrap();
    assert_eq!(opening["invocation"]["id"], "response-fixture");
    assert_eq!(opening["invocation"]["fidelity"], opening["fidelity"]);
    let terminal = serde_json::to_value(&events[1]).unwrap();
    assert!(terminal.get("invocation").is_none());
    assert!(terminal.get("fidelity").is_none());
}

#[tokio::test]
async fn single_candidate_stream_wrapper_reuses_the_canonical_response_identity() {
    use tokedex_core::canonical_execution::{CanonicalResponseStream, wrap_model_stream};
    use tokedex_core::ir::CanonicalStreamEvent;

    let response = serde_json::to_value(&result().responses[0]).unwrap();
    let events = ["response.created", "response.completed"]
        .into_iter()
        .enumerate()
        .map(|(sequence, kind)| {
            CanonicalStreamEvent::from_value(json!({
                "type":kind,"responseId":"response-fixture","sequenceNumber":sequence,
                "response":response
            }))
        })
        .collect::<Vec<_>>();
    let stream: CanonicalResponseStream = Box::pin(futures::stream::iter(events));
    let wrapped = wrap_model_stream(stream, Arc::new(Mutex::new(None)))
        .collect::<Vec<_>>()
        .await;
    let first = serde_json::to_value(wrapped[0].as_ref().unwrap()).unwrap();
    assert_eq!(first["invocation"]["id"], "response-fixture");
}

async fn flat_admit(context: &RequestContext) -> Result<FidelityDecision, RouterError> {
    let selected = FidelityDecision {
        policy: context.fidelity.unwrap_or(FidelityPolicy::BestEffort),
        provider_profile_id: "fixture".into(),
        fidelity: Default::default(),
        degradations: vec![],
        issues: None,
    };
    let decision = match &context.admit_fidelity {
        Some(admit) => admit(selected.clone())
            .await
            .map_err(RouterError::fidelity_admission_veto)?
            .unwrap_or(selected),
        None => selected,
    };
    if let Some(observe) = &context.on_fidelity_decision {
        observe(decision.clone());
    }
    Ok(decision)
}
fn flat_response(request: &ChatRequest, decision: FidelityDecision) -> ChatResponse {
    let calling = request
        .tools
        .as_ref()
        .is_some_and(|tools| !tools.is_empty())
        && !request
            .messages
            .iter()
            .any(|message| matches!(message, Message::Tool { .. }));
    serde_json::from_value(json!({"id":"flat-fixture","provider":"fixture","model":request.model,
        "text":if request.response_format.is_some() { "{\"ready\":true}" } else if calling { "" } else { "ready" },
        "toolCalls":if calling { json!([{"id":"call-fixture","name":"lookup","arguments":{"key":"ready"}}]) } else { json!([]) },
        "finishReason":if calling { "tool_calls" } else { "stop" }, "usage":{"inputTokens":1,"outputTokens":1,"totalTokens":2},"fidelity":decision
    })).unwrap()
}

#[tokio::test]
async fn canonical_admission_accepts_no_replacement_and_keeps_its_selected_decision() {
    for streaming in [false, true] {
        let (router, policies) = router();
        let options = ResponseCallOptions {
            admit_fidelity: Some(Arc::new(|_| Box::pin(async { Ok(None) }))),
            ..Default::default()
        };
        if streaming {
            let events: Vec<_> = stream_response(&router, request(), options).collect().await;
            assert!(events.iter().all(Result::is_ok));
        } else {
            respond(&router, request(), options).await.unwrap();
        }
        assert_eq!(*policies.lock().unwrap(), vec![FidelityPolicy::BestEffort]);
    }
}

#[derive(Deserialize, JsonSchema)]
struct Ready {
    ready: bool,
}
#[derive(Deserialize, JsonSchema)]
struct Lookup {
    key: String,
}

#[tokio::test]
async fn public_chat_helpers_forward_admission_and_decision_observation_on_every_model_step() {
    for operation in ["chat", "stream", "structured", "run", "run_stream"] {
        let (router, policies) = router();
        let offered = Arc::new(Mutex::new(vec![]));
        let observed = Arc::new(Mutex::new(vec![]));
        let offers = offered.clone();
        let observations = observed.clone();
        let admit: FidelityAdmission = Arc::new(move |decision| {
            offers.lock().unwrap().push(decision.policy);
            Box::pin(async { Ok(None) })
        });
        let observer: FidelityObserver = Arc::new(move |decision| {
            observations.lock().unwrap().push(decision.policy);
        });
        let options = ChatCallOptions {
            fidelity: Some(FidelityPolicy::Strict),
            admit_fidelity: Some(admit.clone()),
            on_fidelity_decision: Some(observer.clone()),
            ..Default::default()
        };
        let stream_options = StreamCallOptions {
            fidelity: Some(FidelityPolicy::Strict),
            admit_fidelity: Some(admit),
            on_fidelity_decision: Some(observer),
            ..Default::default()
        };
        let tool = tokedex_core::tools::tool::<Lookup, _, _, _, std::io::Error>(
            "lookup",
            "Look up the key",
            |input| async move { Ok(input.key) },
        );
        let run_options = RunOptions {
            tools: vec![tool],
            max_steps: Some(3),
            ..Default::default()
        };
        match operation {
            "chat" => {
                chat(&router, "ready", options).await.unwrap();
            }
            "stream" => {
                assert!(
                    stream(&router, "ready", stream_options)
                        .collect::<Vec<_>>()
                        .await
                        .iter()
                        .all(Result::is_ok)
                );
            }
            "structured" => {
                assert!(
                    structured::<Ready>(&router, "ready", StructuredOptions::default(), options)
                        .await
                        .unwrap()
                        .parsed
                        .ready
                );
            }
            "run" => {
                run(&router, "ready", run_options, options).await.unwrap();
            }
            _ => {
                let events = run_stream(&router, "ready", run_options, stream_options)
                    .collect::<Vec<_>>()
                    .await;
                assert!(matches!(
                    events.last(),
                    Some(tokedex_core::run_stream::RunEvent::RunCompleted { .. })
                ));
            }
        }
        let expected = if operation.starts_with("run") { 2 } else { 1 };
        assert_eq!(
            *policies.lock().unwrap(),
            vec![FidelityPolicy::Strict; expected],
            "{operation}"
        );
        assert_eq!(
            *offered.lock().unwrap(),
            vec![FidelityPolicy::Strict; expected],
            "{operation}"
        );
        assert_eq!(
            *observed.lock().unwrap(),
            vec![FidelityPolicy::Strict; expected],
            "{operation}"
        );
    }
}

#[tokio::test]
async fn retryable_caller_veto_is_terminal_and_preserves_the_original_error() {
    for streaming in [false, true] {
        let (mut router, policies) = router();
        router.routes.push(router.routes[0].clone());
        let offered = Arc::new(Mutex::new(0));
        let calls = offered.clone();
        let admit: FidelityAdmission = Arc::new(move |_| {
            *calls.lock().unwrap() += 1;
            Box::pin(async {
                Err(RouterError::Network {
                    admitted_fidelity: None,

                    subkind: NetworkErrorSubkind::Timeout,
                    provider: "caller".into(),
                    model: "caller-model".into(),
                    message: "caller veto".into(),
                    source: None,
                })
            })
        });
        let error = if streaming {
            let events = stream(
                &router,
                "ready",
                StreamCallOptions {
                    admit_fidelity: Some(admit),
                    ..Default::default()
                },
            )
            .collect::<Vec<_>>()
            .await;
            assert_eq!(events.len(), 1);
            events.into_iter().next().unwrap().unwrap_err()
        } else {
            chat(
                &router,
                "ready",
                ChatCallOptions {
                    admit_fidelity: Some(admit),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err()
        };
        assert!(matches!(
            error,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                ..
            }
        ));
        assert_eq!(
            *offered.lock().unwrap(),
            1,
            "a caller veto must not visit the second route"
        );
        assert!(
            policies.lock().unwrap().is_empty(),
            "no model dispatch follows a veto"
        );
    }
}

struct NativeFixture {
    client: tokedex_core::canonical_execution::CanonicalClient,
    caps: CapabilitySet,
}
#[async_trait]
impl Provider for NativeFixture {
    fn name(&self) -> &str {
        "fixture"
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }
    fn canonical_client(&self) -> Option<&tokedex_core::canonical_execution::CanonicalClient> {
        Some(&self.client)
    }
    async fn chat(&self, _: ChatRequest, _: RequestContext) -> Result<ChatResponse, RouterError> {
        unreachable!()
    }
}
struct FixtureTransport;
#[async_trait]
impl tokedex_core::transport::HttpTransport for FixtureTransport {
    async fn send(
        &self,
        _: tokedex_core::transport::HttpRequest,
        _: RequestContext,
    ) -> Result<tokedex_core::transport::HttpResponse, RouterError> {
        Ok(tokedex_core::transport::HttpResponse::bytes(200, "{}"))
    }
}
struct UnusedDecoder;
impl tokedex_core::canonical_execution::CanonicalDecoder for UnusedDecoder {
    fn push(&mut self, _: &serde_json::Value) -> Result<Vec<serde_json::Value>, RouterError> {
        unreachable!()
    }
    fn done(&mut self) {
        unreachable!()
    }
    fn finish(&mut self) -> Result<(Vec<serde_json::Value>, serde_json::Value), RouterError> {
        unreachable!()
    }
}
#[tokio::test]
async fn native_provider_default_keeps_the_trusted_invocation_decision() {
    use tokedex_core::canonical_execution::CanonicalClient;
    let provider = NativeFixture {
        caps: CapabilitySet::new(),
        client: CanonicalClient {
            provider: "fixture".into(),
            prepare_body: None,
            trusted_base_url: "https://fixture.invalid".into(),
            request_authorizer: None,
            api_key: None,
            missing_key_message: None,
            auth_header: None,
            bearer: false,
            headers: Default::default(),
            request_headers: None,
            classify_http_error: |_, _, _, _, _| unreachable!("fixture has no HTTP failures"),
            transport: Arc::new(FixtureTransport),
            url: Arc::new(|_, _| "https://fixture.invalid/responses".into()),
            encode: Arc::new(|value| Ok(value.clone())),
            decode: Arc::new(|_, _| Ok(serde_json::to_value(&result().responses[0]).unwrap())),
            decoder: Arc::new(|_| Box::new(UnusedDecoder)),
            decode_invocation: None,
            model_decoder: None,
            profile: Arc::new(|_| Ok(json!({"id":"fixture","capabilities":{}}))),
            analyze: None,
            with_defaults: None,
            chat_projection: None,
            project_public: None,
            count_tokens: None,
            document_fetch: None,
            capture_raw: None,
            capture_raw_event: None,
            capture_secrets: Default::default(),
            stream_usage_option: true,
            redact_decoded: None,
        },
    };
    let mut request = request();
    request.fidelity = Some(FidelityPolicy::Strict);
    let selected = FidelityDecision {
        policy: FidelityPolicy::BestEffort,
        provider_profile_id: "fixture".into(),
        fidelity: Default::default(),
        degradations: vec![],
        issues: None,
    };
    let output = provider
        .invoke(
            request,
            CanonicalRequestContext {
                fidelity: Some(selected.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        output.invocation.unwrap()["fidelity"],
        serde_json::to_value(selected).unwrap()
    );
}
