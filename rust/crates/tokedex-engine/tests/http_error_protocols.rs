//! HTTP classification belongs to the native protocol, independently of provider labels.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::errors::ProviderErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

struct Replay {
    first: Value,
    status: u16,
    headers: std::collections::BTreeMap<String, String>,
    requests: Mutex<Vec<HttpRequest>>,
}
impl Replay {
    fn unavailable() -> Self {
        Self {
            first: json!({"error":{"type":"invalid_request_error","code":"invalid_request_error","message":"obvious fixture unavailable"}}),
            status: 503,
            headers: Default::default(),
            requests: Mutex::new(vec![]),
        }
    }
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let streamed = request.body["stream"] == true;
        let mut requests = self.requests.lock().unwrap();
        requests.push(request);
        if requests.len() == 1 {
            let mut response = HttpResponse::bytes(self.status, self.first.to_string());
            response.headers.insert("retry-after".into(), "0".into());
            response
                .headers
                .insert("x-request-id".into(), "fixture-request".into());
            response.headers.extend(self.headers.clone());
            return Ok(response);
        }
        assert_eq!(requests.len(), 2, "one bounded retry");
        let body = if streamed {
            format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({"id":"fixture-native","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
            )
        } else {
            json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}

#[tokio::test]
async fn openai_wire_http_503_retries_once_through_public_factories_and_compiled_router() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let deployments = authority["deployments"].as_array().unwrap();
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["routing"]["maxTotalNativeAttempts"]
                    .as_u64()
                    .unwrap_or(0)
                    >= 2
                && group["routing"]["withinGroupRetryableFailureClasses"]
                    .as_array()
                    .is_some_and(|classes| {
                        classes.iter().any(|class| class == "provider-unavailable")
                    })
                && group["deploymentIds"].as_array().is_some_and(|ids| {
                    !ids.is_empty()
                        && ids.iter().all(|id| {
                            deployments
                                .iter()
                                .find(|deployment| deployment["deploymentId"] == *id)
                                .is_some_and(|deployment| {
                                    deployment["operations"][0]["providerDialectId"]
                                        == "openai.chat-completions"
                                        // A plain-key host: the fixture's one credential serves it, where a
                                        // templated or signing member would end the retry on the first 503.
                                        && deployment["slotResolverRefs"]
                                            .as_object()
                                            .is_none_or(|refs| refs.is_empty())
                                })
                        })
                })
        })
        .expect("installed Chat-native Group with a reviewed retry budget")
        .clone();
    let model = "fixture-http-retry-group";
    let selected = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == group["groupId"])
        .unwrap();
    selected["publicModelId"] = json!(model);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let mut failures = vec![];
    for compiled in [false, true] {
        for streamed in [false, true] {
            // Names that resemble another protocol must not change OpenAI wire semantics.
            for label in ["fixture-compatible", "anthropic", "google"] {
                let replay = Arc::new(Replay::unavailable());
                let result = if compiled {
                    let router = Router::new(RouterOptions {
                        authority: Some(authority.clone()),
                        credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
                        transport: Some(replay.clone()),
                        ..Default::default()
                    })
                    .unwrap();
                    let request = CanonicalResponseRequest::new(model, "hello");
                    if streamed {
                        router
                            .stream(request)
                            .collect::<Vec<_>>()
                            .await
                            .into_iter()
                            .collect::<Result<Vec<_>, _>>()
                            .map(|events| {
                                assert!(
                                    events
                                        .iter()
                                        .any(|event| serde_json::to_value(event).unwrap()["type"]
                                            == "response.completed")
                                )
                            })
                            .map_err(|error| format!("{error:?}"))
                    } else {
                        router
                            .respond(request)
                            .await
                            .map(|_| ())
                            .map_err(|error| format!("{error:?}"))
                    }
                } else {
                    let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
                    options.name = Some(label.into());
                    options.transport = Some(replay.clone());
                    let provider = openai_compatible::openai_compatible(options).unwrap();
                    let router = create_router(RouterConfig {
                        routes: vec![Route {
                            deployment_id: None,
                            provider: Arc::new(provider),
                            model: "fixture-model".into(),
                            tags: None,
                        }],
                        retries: Some(RetryPolicy {
                            max_attempts: 2,
                            initial_backoff_ms: 0,
                            ..Default::default()
                        }),
                        ..Default::default()
                    })
                    .unwrap();
                    let request = CanonicalResponseRequest::new("fixture-alias", "hello");
                    if streamed {
                        stream_response(&router, request, ResponseCallOptions::default())
                            .collect::<Vec<_>>()
                            .await
                            .into_iter()
                            .collect::<Result<Vec<_>, _>>()
                            .map(|events| assert!(!events.is_empty()))
                            .map_err(|error| format!("{error:?}"))
                    } else {
                        respond(&router, request, ResponseCallOptions::default())
                            .await
                            .map(|_| ())
                            .map_err(|error| format!("{error:?}"))
                    }
                };
                let count = replay.requests.lock().unwrap().len();
                if result.is_err() || count != 2 {
                    failures.push(json!({"compiled":compiled,"streamed":streamed,"label":label,"dispatches":count,"result":format!("{result:?}")}));
                }
                if compiled {
                    break;
                }
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[tokio::test]
async fn messages_and_google_body_priority_survives_custom_provider_labels() {
    let mut failures = vec![];
    for (protocol, body, expected, tag) in [
        (
            "messages",
            json!({"error":{"type":"authentication_error","message":"fixture failure"}}),
            ProviderErrorSubkind::Authentication,
            "authentication_error",
        ),
        (
            "messages",
            json!({"error":{"type":"invalid_request_error","message":"fixture failure"}}),
            ProviderErrorSubkind::BadRequest,
            "invalid_request_error",
        ),
        (
            "google",
            json!({"error":{"code":503,"status":"PERMISSION_DENIED","message":"fixture failure"}}),
            ProviderErrorSubkind::PermissionDenied,
            "PERMISSION_DENIED",
        ),
    ] {
        let replay = Arc::new(Replay {
            first: body,
            status: 503,
            headers: Default::default(),
            requests: Mutex::new(vec![]),
        });
        let provider: Arc<dyn Provider> = if protocol == "messages" {
            let mut options = tokedex_anthropic::AnthropicOptions::new("obvious-fixture-key");
            options.transport = Some(replay.clone());
            options.max_output_tokens = Some(128);
            Arc::new(tokedex_anthropic::anthropic(options).unwrap())
        } else {
            let mut options = tokedex_google::GoogleOptions::new("obvious-fixture-key");
            options.transport = Some(replay.clone());
            Arc::new(tokedex_google::google(options).unwrap())
        };
        let mut client = provider.canonical_client().unwrap().clone();
        client.provider = format!("fixture-{protocol}");
        let request = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-model","input":"hello","maxOutputTokens":128}),
        )
        .unwrap();
        let error = client
            .respond(request, RequestContext::new())
            .await
            .unwrap_err();
        let correct = matches!(&error, RouterError::Provider { subkind, status_code:Some(503), provider_type:Some(actual), request_id:None, retry_after_ms:Some(0), client_safe_detail:Some(detail), .. } if *subkind == expected && actual == tag && detail == "provider returned HTTP 503");
        if !correct {
            failures.push(format!("{protocol}: {error:?}"));
        }
        assert_eq!(replay.requests.lock().unwrap().len(), 1);
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[tokio::test]
async fn messages_millisecond_retry_hint_takes_precedence_only_for_messages() {
    for messages in [true, false] {
        let replay = Arc::new(Replay {
            first: json!({"error":{"type":"invalid_request_error","message":"fixture error"}}),
            status: 400,
            headers: std::collections::BTreeMap::from([
                ("retry-after".into(), "9".into()),
                ("retry-after-ms".into(), "7".into()),
            ]),
            requests: Mutex::new(vec![]),
        });
        let provider: Arc<dyn Provider> = if messages {
            let mut options = tokedex_anthropic::AnthropicOptions::new("obvious-fixture-key");
            options.transport = Some(replay.clone());
            options.max_output_tokens = Some(128);
            Arc::new(tokedex_anthropic::anthropic(options).unwrap())
        } else {
            let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
            options.name = Some("anthropic".into());
            options.transport = Some(replay.clone());
            Arc::new(openai_compatible::openai_compatible(options).unwrap())
        };
        let error = provider
            .invoke(
                CanonicalResponseRequest::from_value(
                    json!({"model":"fixture-model","input":"hello","maxOutputTokens":128}),
                )
                .unwrap(),
                Default::default(),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, RouterError::Provider { retry_after_ms:Some(delay), .. } if delay == if messages {7} else {9000}),
            "{error:?}"
        );
        assert_eq!(replay.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn public_factories_keep_http_body_precedence_scoped_to_the_native_protocol() {
    use ProviderErrorSubkind as Kind;
    for (protocol, status, error, expected) in [
        (
            "openai",
            503,
            json!({"type":"invalid_request_error"}),
            Kind::ServiceUnavailable,
        ),
        (
            "openai",
            503,
            json!({"status":"RESOURCE_EXHAUSTED"}),
            Kind::ServiceUnavailable,
        ),
        (
            "openai",
            400,
            json!({"message":"max_tokens must be an integer"}),
            Kind::BadRequest,
        ),
        (
            "openai",
            400,
            json!({"message":"maximum context exceeded"}),
            Kind::ContextWindowExceeded,
        ),
        (
            "openai",
            400,
            json!({"message":"safety policy blocked this request"}),
            Kind::ContentRisk,
        ),
        (
            "openai",
            429,
            json!({"type":"permission_error"}),
            Kind::RateLimit,
        ),
        (
            "openai",
            304,
            json!({"type":"authentication_error"}),
            Kind::ServerError,
        ),
        (
            "messages",
            503,
            json!({"type":"timeout_error"}),
            Kind::ServerError,
        ),
        (
            "messages",
            503,
            json!({"type":"unreviewed_fixture_error"}),
            Kind::ServiceUnavailable,
        ),
        (
            "messages",
            529,
            json!({"type":"unreviewed_fixture_error"}),
            Kind::ServiceUnavailable,
        ),
        (
            "messages",
            400,
            json!({"status":"RESOURCE_EXHAUSTED"}),
            Kind::BadRequest,
        ),
        (
            "messages",
            400,
            json!({"type":"invalid_request_error","message":"max_tokens is too large"}),
            Kind::ContextWindowExceeded,
        ),
        (
            "messages",
            302,
            json!({"type":"authentication_error"}),
            Kind::ServerError,
        ),
        (
            "google",
            503,
            json!({"status":"UNKNOWN"}),
            Kind::ServerError,
        ),
        (
            "google",
            503,
            json!({"status":"OUT_OF_RANGE"}),
            Kind::ServiceUnavailable,
        ),
        (
            "google",
            503,
            json!({"status":"NOT_FOUND"}),
            Kind::BadRequest,
        ),
        (
            "google",
            503,
            json!({"status":"INVALID_ARGUMENT","message":"input token count is too long"}),
            Kind::ContextWindowExceeded,
        ),
        (
            "google",
            400,
            json!({"type":"overloaded_error"}),
            Kind::BadRequest,
        ),
        (
            "google",
            399,
            json!({"status":"PERMISSION_DENIED"}),
            Kind::ServerError,
        ),
    ] {
        for streamed in [false, true] {
            let replay = Arc::new(Replay {
                first: json!({"error":error}),
                status,
                headers: Default::default(),
                requests: Mutex::new(vec![]),
            });
            let provider: Arc<dyn Provider> = match protocol {
                "messages" => {
                    let mut options =
                        tokedex_anthropic::AnthropicOptions::new("obvious-fixture-key");
                    options.transport = Some(replay.clone());
                    options.max_output_tokens = Some(128);
                    Arc::new(tokedex_anthropic::anthropic(options).unwrap())
                }
                "google" => {
                    let mut options = tokedex_google::GoogleOptions::new("obvious-fixture-key");
                    options.transport = Some(replay.clone());
                    Arc::new(tokedex_google::google(options).unwrap())
                }
                _ => {
                    let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
                    options.name = Some("google".into());
                    options.transport = Some(replay.clone());
                    Arc::new(openai_compatible::openai_compatible(options).unwrap())
                }
            };
            let request = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-model","input":"hello","maxOutputTokens":128}),
            )
            .unwrap();
            let actual = if streamed {
                let events = provider
                    .stream_events(request, Default::default())
                    .collect::<Vec<_>>()
                    .await;
                assert_eq!(events.len(), 1, "an HTTP error precedes public output");
                events.into_iter().next().unwrap().unwrap_err()
            } else {
                provider
                    .invoke(request, Default::default())
                    .await
                    .unwrap_err()
            };
            assert!(
                matches!(actual, RouterError::Provider { subkind, status_code:Some(code), raw:None, .. } if subkind==expected && code==status),
                "{protocol} HTTP{status} streamed={streamed}: {actual:?}"
            );
            assert_eq!(replay.requests.lock().unwrap().len(), 1);
        }
    }
}
