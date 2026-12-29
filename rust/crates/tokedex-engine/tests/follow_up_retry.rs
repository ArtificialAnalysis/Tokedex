//! A follow-up turn retries the same deployment before it fails over, so the
//! provider's prompt cache for the conversation is not lost (`spec/failover.md`).
//!
//! The authority is the parity corpus's invented routing catalogue, with its
//! ordered fixture Group given two visits so a retried deployment can fail over.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_codecs::public_wire::MessagesRequestSnapshot;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, CompiledEngine, CredentialLookup, EngineError, EngineOptions};

/// An ordered Group of four providers that retries follow-ups in place.
const ORDERED: &str = "fixture/one-attempt";
/// A Group under the single strategy, which has no follow-up retry.
const SINGLE: &str = "fixture/first";

fn corpus(path: &str) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/parity");
    serde_json::from_str(&std::fs::read_to_string(root.join(path)).unwrap()).unwrap()
}

fn expand(node: &Value, shared: &Value) -> Value {
    match node {
        Value::Object(members) if members.len() == 1 && members.contains_key("$shared") => {
            expand(&shared[members["$shared"].as_str().unwrap()], shared)
        }
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, value)| (key.clone(), expand(value, shared)))
                .collect(),
        ),
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| expand(item, shared)).collect())
        }
        other => other.clone(),
    }
}

/// The routing catalogue, its ordered Group allowed two visits.
fn authority() -> Value {
    let packed = corpus("authorities.v1.json");
    let mut authority = expand(
        &packed["authorities"]["differential-routing"],
        &packed["shared"],
    );
    let group = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["publicModelId"] == ORDERED)
        .unwrap();
    assert!(!group["routingStrategy"]["followUpRetry"].is_null());
    group["routing"]["maxTotalNativeAttempts"] = json!(2);
    group["totalNativeAttemptCeiling"] = json!(2);
    sealed(authority)
}

fn sealed(mut authority: Value) -> Value {
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    authority
}

/// An ordered Messages Group whose first member runs a provider-managed
/// fallback chain, served as [`PROVIDER_FALLBACK`].
struct ProviderFallback {
    authority: Value,
    /// The provider of the member running the chain.
    provider: String,
    /// A model the chain may fall back to, on that member's own account.
    target: String,
}

/// The public model id of [`ProviderFallback`]'s Group.
const PROVIDER_FALLBACK: &str = "fixture/provider-fallback";

impl ProviderFallback {
    /// The Group and its fallback target are found in the installed catalogue
    /// by what they offer, not by name.
    fn installed() -> Self {
        let mut authority = Catalogue::bundled().unwrap().compiled().clone();
        let named = authority["behaviorContractDefinitions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["capabilityId"] == "routing.provider-managed-fallback.named")
            .unwrap()["behaviorContractId"]
            .clone();
        let deployment = |id: &Value| {
            authority["deployments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|deployment| deployment["deploymentId"] == *id)
                .unwrap()
                .clone()
        };
        let (mut group, primary, binding) = authority["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|group| {
                group["enabled"] == true
                    && group["clientDialectId"] == "anthropic.messages"
                    && group["operations"][0]["providerDialectId"] == "anthropic.messages"
                    && !group["routingStrategy"]["followUpRetry"].is_null()
                    && group["deploymentIds"].as_array().unwrap().len() > 1
            })
            .find_map(|group| {
                let primary = deployment(&group["deploymentIds"][0]);
                let binding = primary["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|operation| {
                        operation["operationId"] == group["operations"][0]["operationId"]
                    })
                    .flat_map(|operation| {
                        operation["effectiveBehaviorBindings"].as_array().unwrap()
                    })
                    .find(|binding| binding["behaviorContractId"] == named)?
                    .clone();
                Some((group.clone(), primary, binding))
            })
            .expect("an ordered Messages Group whose first member runs a named fallback chain");
        let domain = &binding["parameterBindings"][0]["parameterDomainId"];
        let allowed = authority["parameterDomainDefinitions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|definition| &definition["parameterDomainId"] == domain)
            .unwrap()["domain"]["values"]
            .clone();
        let target = authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| {
                deployment["enabled"] == true
                    && allowed.as_array().unwrap().contains(&deployment["modelId"])
                    && deployment["providerTenantId"] == primary["providerTenantId"]
                    && deployment["credentialResolverRef"] == primary["credentialResolverRef"]
            })
            .unwrap()["upstreamModelId"]
            .as_str()
            .unwrap()
            .to_owned();
        group["groupId"] = json!(PROVIDER_FALLBACK);
        group["publicModelId"] = json!(PROVIDER_FALLBACK);
        authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .push(group);
        Self {
            authority: sealed(authority),
            provider: primary["providerId"].as_str().unwrap().to_owned(),
            target,
        }
    }
}

type Reply = Box<dyn Fn(&HttpRequest, usize) -> HttpResponse + Send + Sync>;

/// Answers each provider's nth call as a script says, recording every call.
struct Upstream {
    calls: Mutex<Vec<String>>,
    reply: Reply,
}

#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let nth = {
            let mut calls = self.calls.lock().unwrap();
            let nth = calls
                .iter()
                .filter(|provider| **provider == request.provider)
                .count();
            calls.push(request.provider.clone());
            nth
        };
        Ok((self.reply)(&request, nth))
    }
}

fn completion(request: &HttpRequest) -> HttpResponse {
    let streamed = request.body["stream"] == true;
    let mut response = if streamed {
        HttpResponse::bytes(
            200,
            format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
            ),
        )
    } else {
        HttpResponse::bytes(
            200,
            json!({"id":"fixture","object":"chat.completion","created":1,"model":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string(),
        )
    };
    response.headers.insert(
        "content-type".into(),
        if streamed {
            "text/event-stream"
        } else {
            "application/json"
        }
        .into(),
    );
    response
}

fn failure(status: u16, retry_after: Option<&str>) -> HttpResponse {
    let mut response = HttpResponse::bytes(
        status,
        json!({"error":{"message":"fixture failure"}}).to_string(),
    );
    response
        .headers
        .insert("content-type".into(), "application/json".into());
    if let Some(seconds) = retry_after {
        response
            .headers
            .insert("retry-after".into(), seconds.into());
    }
    response
}

struct Fixture {
    engine: CompiledEngine,
    upstream: Arc<Upstream>,
    waits: Arc<Mutex<Vec<u64>>>,
    backoffs: Arc<Mutex<Vec<Option<u64>>>>,
    failed: Arc<Mutex<Vec<Option<String>>>>,
}

impl Fixture {
    fn new(reply: impl Fn(&HttpRequest, usize) -> HttpResponse + Send + Sync + 'static) -> Self {
        Self::with_sleep(reply, None)
    }

    fn with_sleep(
        reply: impl Fn(&HttpRequest, usize) -> HttpResponse + Send + Sync + 'static,
        sleep: Option<tokedex_engine::Sleep>,
    ) -> Self {
        Self::build(authority(), Box::new(reply), sleep, every_key())
    }

    fn build(
        authority: Value,
        reply: Reply,
        sleep: Option<tokedex_engine::Sleep>,
        credentials: CredentialLookup,
    ) -> Self {
        let upstream = Arc::new(Upstream {
            calls: Mutex::default(),
            reply,
        });
        let waits = Arc::new(Mutex::new(Vec::new()));
        let recorded = waits.clone();
        let backoffs = Arc::new(Mutex::new(Vec::new()));
        let heard = backoffs.clone();
        let failed = Arc::new(Mutex::new(Vec::new()));
        let failures = failed.clone();
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            credentials: Some(credentials),
            transport: Some(upstream.clone()),
            sleep: Some(sleep.unwrap_or_else(|| {
                Arc::new(move |ms| {
                    recorded.lock().unwrap().push(ms);
                    Box::pin(async {})
                })
            })),
            observer: Some(Arc::new(move |event: &LifecycleEvent| {
                if let LifecycleEvent::Canonical { event, .. } = event {
                    match event.stage {
                        LifecycleStage::RetryAttempt => {
                            heard.lock().unwrap().push(event.backoff_ms);
                        }
                        LifecycleStage::Error => {
                            failures.lock().unwrap().push(event.deployment_id.clone());
                        }
                        _ => {}
                    }
                }
            })),
            ..Default::default()
        })
        .unwrap();
        Self {
            engine,
            upstream,
            waits,
            backoffs,
            failed,
        }
    }

    fn calls(&self) -> Vec<String> {
        self.upstream.calls.lock().unwrap().clone()
    }

    fn waits(&self) -> Vec<u64> {
        self.waits.lock().unwrap().clone()
    }

    async fn respond(&self, request: Value) -> Result<(), EngineError> {
        self.respond_with(request, CallOptions::default()).await
    }

    async fn respond_with(&self, request: Value, options: CallOptions) -> Result<(), EngineError> {
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        self.engine
            .respond(request, options, false)
            .await
            .map(|_| ())
    }

    async fn stream(&self, request: Value) -> Result<(), EngineError> {
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        self.stream_canonical(request, CallOptions::default()).await
    }

    async fn stream_canonical(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
    ) -> Result<(), EngineError> {
        let events = self
            .engine
            .stream(request, options, false)
            .collect::<Vec<_>>()
            .await;
        events
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .map(|_| ())
    }

    /// Serve a native Messages request, as the SDK's Messages resource does.
    async fn messages(&self, mut body: Value, stream: bool) -> Result<(), EngineError> {
        if stream {
            body["stream"] = json!(true);
        }
        let snapshot = Arc::new(MessagesRequestSnapshot::decode(&body).unwrap());
        let request = snapshot.request().clone();
        let options = CallOptions {
            messages_request: Some(snapshot),
            client_dialect: Some("anthropic.messages".into()),
            ..Default::default()
        };
        if stream {
            self.stream_canonical(request, options).await
        } else {
            self.engine
                .respond(request, options, false)
                .await
                .map(|_| ())
        }
    }
}

fn every_key() -> CredentialLookup {
    Arc::new(|name: &str| {
        (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-offline-fixture-key".into())
    })
}

fn first_turn(model: &str) -> Value {
    json!({"model": model, "input": "What is the answer?", "store": false})
}

fn follow_up(model: &str) -> Value {
    json!({"model": model, "store": false, "input": [
        {"type":"message","role":"user","content":"What is the answer?"},
        {"type":"message","role":"assistant","assistantMessageId":"msg_fixture","content":[{"type":"output_text","text":"Let me check.","annotations":[]}]},
        {"type":"message","role":"user","content":"And then?"}
    ]})
}

/// The first provider fails every call; the next one answers.
fn first_provider_fails(status: u16, retry_after: Option<&'static str>) -> Fixture {
    Fixture::new(move |request, _| {
        if request.provider == "deepinfra" {
            failure(status, retry_after)
        } else {
            completion(request)
        }
    })
}

#[tokio::test]
async fn a_first_turn_moves_to_the_next_provider_after_one_failed_attempt() {
    let fixture = first_provider_fails(503, None);
    fixture.respond(first_turn(ORDERED)).await.unwrap();
    assert_eq!(fixture.calls(), ["deepinfra", "baseten"]);
    assert!(fixture.waits().is_empty());
}

#[tokio::test]
async fn a_follow_up_turn_retries_the_same_provider_before_moving_to_the_next() {
    for stream in [false, true] {
        let fixture = first_provider_fails(503, None);
        if stream {
            fixture.stream(follow_up(ORDERED)).await.unwrap();
        } else {
            fixture.respond(follow_up(ORDERED)).await.unwrap();
        }
        assert_eq!(
            fixture.calls(),
            ["deepinfra", "deepinfra", "deepinfra", "baseten"],
            "stream: {stream}"
        );
    }
}

#[tokio::test]
async fn a_follow_up_turn_waits_the_backoff_between_tries() {
    let fixture = Fixture::new(|request, nth| {
        if request.provider == "deepinfra" && nth < 2 {
            failure(503, None)
        } else {
            completion(request)
        }
    });
    fixture.respond(follow_up(ORDERED)).await.unwrap();
    assert_eq!(fixture.calls(), ["deepinfra", "deepinfra", "deepinfra"]);
    assert_eq!(fixture.waits(), [500, 1000]);
    // Each retry reports the wait it took.
    assert_eq!(*fixture.backoffs.lock().unwrap(), [Some(500), Some(1000)]);
}

#[tokio::test]
async fn a_credential_or_account_refusal_moves_a_follow_up_turn_to_the_next_provider_at_once() {
    for status in [401, 402, 403, 412] {
        let fixture = first_provider_fails(status, None);
        fixture.respond(follow_up(ORDERED)).await.unwrap();
        assert_eq!(fixture.calls(), ["deepinfra", "baseten"], "status {status}");
        assert!(fixture.waits().is_empty());
    }
}

/// An error body, given the model the provider was sent.
type Body = fn(&str) -> Value;

/// The first provider answers every call with this status and body.
fn first_provider_answers(status: u16, body: Body) -> Fixture {
    Fixture::new(move |request, _| {
        if request.provider == "deepinfra" {
            let model = request.body["model"].as_str().unwrap();
            HttpResponse::bytes(status, body(model).to_string())
        } else {
            completion(request)
        }
    })
}

#[tokio::test]
async fn a_model_the_provider_does_not_serve_moves_to_the_next_provider_at_once() {
    let bodies: [Body; 18] = [
        |_| json!({"message":"no Route matched with those values","request_id":"fixture"}),
        |_| json!({"error_code":"ENDPOINT_NOT_FOUND"}),
        |model| json!({"error":{"message":"x".repeat(4096),"model_id":model}}),
        |_| json!({"error":{"type":"not_found_error","message":"File `file_fixture` not found."}}),
        |_| json!({"error":{"type":"not_found_error","message":"Invalid URL (POST /v1/messages)"}}),
        |_| json!({"error":{"status":"NOT_FOUND","message":"Not found: cached content metadata for 1."}}),
        |_| json!({"error":"please check the model you provided"}),
        |_| json!({}),
        |model| json!({"error":{"code":"model_not_found","message":format!("Model not found: {model}")}}),
        |_| json!({"error":{"type":"error","code":"NOT_FOUND","param":"model","message":"Model not found, inaccessible, and/or not deployed"}}),
        |_| json!({"code":404,"reason":"MODEL_NOT_FOUND","message":"model not found"}),
        |_| json!({"type":"error","error":{"type":"not_found_error","message":"Model not available."}}),
        |model| json!({"type":"error","error":{"type":"not_found_error","message":format!("model: {model}")}}),
        |model| json!({"error":{"type":"not_found_error","message":format!("The model `{model}` does not exist")}}),
        |model| json!({"error":{"type":"resource_not_found_error","message":format!("Not found the model {model} or Permission denied")}}),
        |model| json!({"error":{"code":"not-found","message":format!("The model {model} does not exist or your team")}}),
        |model| json!({"error":{"code":404,"status":"NOT_FOUND","message":format!("models/{model} is not found for API version v1beta")}}),
        |model| {
            let (publisher, name) = model.split_once('/').unwrap_or(("fixture", model));
            json!([{"error":{"code":404,"status":"NOT_FOUND","message":format!("Publisher model `projects/fixture/locations/global/publishers/{publisher}/models/{name}` was not found")}}])
        },
    ];
    for body in bodies {
        for stream in [false, true] {
            let fixture = first_provider_answers(404, body);
            if stream {
                fixture.stream(follow_up(ORDERED)).await.unwrap();
            } else {
                fixture.respond(follow_up(ORDERED)).await.unwrap();
            }
            let case = body("MODEL");
            assert_eq!(fixture.calls(), ["deepinfra", "baseten"], "{stream} {case}");
            assert!(fixture.waits().is_empty());
            let failed = fixture.failed.lock().unwrap();
            assert!(
                matches!(failed.as_slice(), [Some(id)] if id.starts_with("deepinfra")),
                "the failed attempt stays in the trace: {failed:?}"
            );
        }
    }
}

#[tokio::test]
async fn unreadable_404_stops_before_the_second_provider() {
    let failed = Fixture::new(|_, _| HttpResponse {
        status: 404,
        headers: Default::default(),
        body: Box::pin(futures::stream::once(async {
            Err(tokedex_core::transport::network_error(
                "fixture",
                "fixture",
                "read failed",
            ))
        })),
    });
    assert!(failed.respond(follow_up(ORDERED)).await.is_err());
    assert_eq!(failed.calls(), ["deepinfra"]);
    for text in [
        r#"{"error":"#.to_owned(),
        r#"{"error":"missing","model_id":"other"}"#.to_owned(),
        json!({"error":"missing","padding":"é".repeat(32768)}).to_string(),
    ] {
        let fixture = Fixture::new(move |_, _| HttpResponse::bytes(404, text.clone()));
        assert!(fixture.respond(follow_up(ORDERED)).await.is_err());
        assert_eq!(fixture.calls(), ["deepinfra"]);
    }
}

#[tokio::test]
async fn another_model_or_parameter_or_status_ends_the_call() {
    let answers: [(u16, Body); 7] = [
        (404, |_| json!({"error":{"code":"route_not_found"}})),
        (404, |_| json!({"path":"/wrong"})),
        (
            404,
            |_| json!({"error":{"message":"x".repeat(4096),"model_id":"other"}}),
        ),
        (
            404,
            |_| json!({"error":{"param":"file","message":"x".repeat(4096)}}),
        ),
        (
            404,
            |_| json!({"error":{"type":"not_found_error","model_id":"another-model"}}),
        ),
        (
            404,
            |_| json!({"error":{"code":"previous_response_not_found","param":"previous_response_id"}}),
        ),
        (
            400,
            |_| json!({"error":{"code":"model_not_found","message":"fixture"}}),
        ),
    ];
    for (status, body) in answers {
        for stream in [false, true] {
            let fixture = first_provider_answers(status, body);
            let result = if stream {
                fixture.stream(follow_up(ORDERED)).await
            } else {
                fixture.respond(follow_up(ORDERED)).await
            };
            assert!(result.is_err());
            assert_eq!(fixture.calls(), ["deepinfra"], "{stream} {}", body("MODEL"));
        }
    }
}

#[tokio::test]
async fn a_retry_after_within_the_cap_is_waited_out_on_the_same_provider() {
    let fixture = Fixture::new(|request, nth| {
        if request.provider == "deepinfra" && nth == 0 {
            failure(429, Some("2"))
        } else {
            completion(request)
        }
    });
    fixture.respond(follow_up(ORDERED)).await.unwrap();
    assert_eq!(fixture.calls(), ["deepinfra", "deepinfra"]);
    assert_eq!(fixture.waits(), [2000]);
    // A Retry-After of zero retries at once, without waiting.
    let fixture = Fixture::new(|request, nth| {
        if request.provider == "deepinfra" && nth == 0 {
            failure(429, Some("0"))
        } else {
            completion(request)
        }
    });
    fixture.respond(follow_up(ORDERED)).await.unwrap();
    assert_eq!(fixture.calls(), ["deepinfra", "deepinfra"]);
    assert!(fixture.waits().is_empty());
}

#[tokio::test]
async fn a_retry_after_above_the_cap_moves_a_follow_up_turn_to_the_next_provider() {
    let fixture = first_provider_fails(429, Some("11"));
    fixture.respond(follow_up(ORDERED)).await.unwrap();
    assert_eq!(fixture.calls(), ["deepinfra", "baseten"]);
    assert!(fixture.waits().is_empty());
}

#[tokio::test]
async fn an_aborted_wait_ends_a_follow_up_turn_without_another_attempt() {
    let cancel = tokio_util::sync::CancellationToken::new();
    let fired = cancel.clone();
    let fixture = Fixture::with_sleep(
        |request, _| {
            if request.provider == "deepinfra" {
                failure(503, None)
            } else {
                completion(request)
            }
        },
        Some(Arc::new(move |_| {
            fired.cancel();
            Box::pin(futures::future::pending())
        })),
    );
    let options = CallOptions {
        context: RequestContext {
            cancel,
            ..Default::default()
        },
        ..Default::default()
    };
    let error = fixture
        .respond_with(follow_up(ORDERED), options)
        .await
        .unwrap_err();
    assert!(
        matches!(error.into_router(), RouterError::Network { .. }),
        "the call ends as cancelled"
    );
    assert_eq!(fixture.calls(), ["deepinfra"]);
}

#[tokio::test]
async fn a_continuation_pinned_to_a_deployment_retries_in_place_and_never_fails_over() {
    let fixture = Fixture::new(|request, nth| {
        if request.provider == "deepinfra" && nth > 0 {
            failure(503, None)
        } else {
            completion(request)
        }
    });
    let stored = fixture
        .engine
        .respond(
            CanonicalResponseRequest::from_value(
                json!({"model": ORDERED, "input": "Hello", "store": true}),
            )
            .unwrap(),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let continued = json!({"model": ORDERED, "input": "And then?", "store": false, "previousResponseId": stored.id});
    let error = fixture.respond(continued).await.unwrap_err();
    assert!(matches!(
        error.into_router(),
        RouterError::Provider {
            status_code: Some(503),
            ..
        }
    ));
    assert_eq!(
        fixture.calls(),
        ["deepinfra", "deepinfra", "deepinfra", "deepinfra"]
    );
    assert_eq!(fixture.waits(), [500, 1000]);
}

#[tokio::test]
async fn a_follow_up_turn_on_a_single_strategy_group_is_tried_once() {
    let fixture = first_provider_fails(503, None);
    // The Group's own fallback rules may still move the call on, but its
    // deployment is called once.
    let _ = fixture.respond(follow_up(SINGLE)).await;
    let calls = fixture.calls();
    assert_eq!(calls.first().map(String::as_str), Some("deepinfra"));
    assert_eq!(calls.iter().filter(|call| *call == "deepinfra").count(), 1);
    assert!(fixture.waits().is_empty());
}

#[tokio::test]
async fn a_committed_stream_is_not_retried() {
    let fixture = Fixture::new(|request, _| {
        let mut response = HttpResponse::bytes(
            200,
            format!(
                "data: {}\n\ndata: not json\n\n",
                json!({"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]})
            ),
        );
        let _ = request;
        response
            .headers
            .insert("content-type".into(), "text/event-stream".into());
        response
    });
    assert!(fixture.stream(follow_up(ORDERED)).await.is_err());
    assert_eq!(fixture.calls(), ["deepinfra"]);
}

#[tokio::test]
async fn a_provider_managed_fallback_chain_is_not_retried_in_place() {
    let messages = ProviderFallback::installed();
    for stream in [false, true] {
        let fixture = Fixture::build(
            messages.authority.clone(),
            Box::new(|_, _| {
                let mut response = HttpResponse::bytes(
                    503,
                    json!({"type":"error","error":{"type":"overloaded_error","message":"fixture failure"}})
                        .to_string(),
                );
                response
                    .headers
                    .insert("content-type".into(), "application/json".into());
                response
            }),
            None,
            every_key(),
        );
        let follow_up = json!({
            "model": PROVIDER_FALLBACK,
            "max_tokens": 128,
            "fallbacks": [{"model": messages.target}],
            "messages": [
                {"role":"user","content":"What is the answer?"},
                {"role":"assistant","content":"Let me check."},
                {"role":"user","content":"And then?"}
            ]
        });
        let error = fixture.messages(follow_up, stream).await.unwrap_err();
        // The chain's failure ends the visit at once: one native call, no wait.
        assert!(
            matches!(
                error.into_router(),
                RouterError::Provider {
                    status_code: Some(503),
                    ..
                }
            ),
            "stream: {stream}"
        );
        assert_eq!(
            fixture.calls(),
            [messages.provider.as_str()],
            "stream: {stream}"
        );
        assert!(fixture.waits().is_empty(), "stream: {stream}");
    }
}

#[tokio::test]
async fn a_follow_up_retry_that_cannot_be_prepared_ends_the_visit_on_its_provider_failure() {
    // A Group that does not move a provider-unavailable failure to another of
    // its members.
    let mut confined = authority();
    let group = confined["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["publicModelId"] == ORDERED)
        .unwrap();
    group["routing"]["withinGroupRetryableFailureClasses"]
        .as_array_mut()
        .unwrap()
        .retain(|class| class != "provider-unavailable");
    let members = group["deploymentIds"].clone();
    let confined = sealed(confined);
    let first_key: String = confined["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| {
            deployment["providerId"] == "deepinfra"
                && members
                    .as_array()
                    .unwrap()
                    .contains(&deployment["deploymentId"])
        })
        .unwrap()["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .into();
    for stream in [false, true] {
        // The first provider fails, and its key is gone before the retry; the
        // other providers keep theirs.
        let revoked = Arc::new(AtomicBool::new(false));
        let revoke = revoked.clone();
        let first_key = first_key.clone();
        let fixture = Fixture::build(
            confined.clone(),
            Box::new(move |request, _| {
                if request.provider == "deepinfra" {
                    revoke.store(true, Ordering::SeqCst);
                    failure(503, None)
                } else {
                    completion(request)
                }
            }),
            None,
            Arc::new(move |reference| {
                (reference != first_key || !revoked.load(Ordering::SeqCst))
                    .then(|| "obvious-offline-fixture-key".into())
            }),
        );
        let error = if stream {
            fixture.stream(follow_up(ORDERED)).await
        } else {
            fixture.respond(follow_up(ORDERED)).await
        }
        .unwrap_err();
        // The provider's failure, not the missing key, decides what follows and
        // ends the call.
        assert!(
            matches!(
                error.into_router(),
                RouterError::Provider {
                    status_code: Some(503),
                    ..
                }
            ),
            "stream: {stream}"
        );
        assert_eq!(fixture.calls(), ["deepinfra"], "stream: {stream}");
    }
}
