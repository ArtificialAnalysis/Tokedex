//! Public error data preserves diagnostics and admitted policy without trusting raw prose.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::errors::AttemptData;
use tokedex_core::errors::ClientSafeErrorMessageOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::errors::RouterErrorData;
use tokedex_core::errors::client_safe_error_message;
use tokedex_core::errors::extract_router_error_data;
use tokedex_core::errors::is_credential_fault;
use tokedex_core::errors::materialize_router_error;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

fn decision() -> Value {
    json!({"policy":"best_effort","providerProfileId":"fixture:profile","fidelity":"native","degradations":[]})
}
fn provider_data() -> Value {
    json!({"kind":"Provider","subkind":"BadRequest","provider":"fixture","model":"fixture-model","message":"private provider prose","statusCode":400})
}
#[test]
fn provider_and_network_error_data_preserve_the_complete_typed_surface() {
    let mut data = provider_data();
    data["credentialFault"] = json!(true);
    data["signedStateRejected"] = json!(true);
    data["clientSafeDetail"] = json!("fixture authored detail");
    data["upstream"] = json!({"status":400,"body":"fixture bounded body","message":"fixture upstream prose","truncated":true});
    data["admittedFidelity"] = decision();
    let mut network = json!({"kind":"Network","subkind":"Other","provider":"fixture","model":"fixture-model","message":"fixture transport"});
    network["admittedFidelity"] = decision();
    for value in [data, network] {
        let typed: RouterErrorData = serde_json::from_value(value.clone()).unwrap();
        let error = materialize_router_error(typed);
        assert_eq!(
            serde_json::to_value(extract_router_error_data(&error).unwrap()).unwrap(),
            value
        );
    }
}
#[test]
fn literal_true_error_flags_reject_false_null_and_other_external_values() {
    for field in ["credentialFault", "signedStateRejected", "invalidResponse"] {
        for invalid in [json!(false), Value::Null, json!(1), json!("true")] {
            let mut data = provider_data();
            data[field] = invalid;
            assert!(
                serde_json::from_value::<RouterErrorData>(data.clone()).is_err(),
                "{data}"
            );
        }
    }
}
#[test]
fn attempt_duration_preserves_finite_fractional_milliseconds() {
    let value = json!({"route":{"provider":"fixture","model":"fixture-model"},"error":provider_data(),"durationMs":0.5,"startedAt":"fixture-time"});
    let decoded = serde_json::from_value::<AttemptData>(value.clone());
    assert!(decoded.is_ok(), "{decoded:?}");
    assert_eq!(serde_json::to_value(decoded.unwrap()).unwrap(), value);
}
#[test]
fn client_safe_message_uses_authored_detail_and_only_opted_in_upstream() {
    let mut value = provider_data();
    value["clientSafeDetail"] = json!("fixture authored detail");
    value["upstream"] =
        json!({"status":400,"body":"fixture body","message":"fixture upstream prose"});
    value["raw"] = json!({"error":{"message":"private raw prose"}});
    let error = materialize_router_error(serde_json::from_value(value.clone()).unwrap());
    let safe = client_safe_error_message(&error, Default::default());
    assert!(safe.ends_with(" — fixture authored detail"), "{safe}");
    let opted = client_safe_error_message(
        &error,
        ClientSafeErrorMessageOptions {
            upstream_message: true,
        },
    );
    assert!(
        opted.ends_with(" — fixture authored detail: fixture upstream prose"),
        "{opted}"
    );
    assert!(!opted.contains("private raw prose"));
    value["credentialFault"] = json!(true);
    let credential = materialize_router_error(serde_json::from_value(value).unwrap());
    assert!(is_credential_fault(&credential));
    assert!(
        !client_safe_error_message(
            &credential,
            ClientSafeErrorMessageOptions {
                upstream_message: true
            }
        )
        .contains("fixture upstream prose")
    );
}

struct Failure {
    google: bool,
    network: bool,
    abort: bool,
    calls: Mutex<usize>,
}
#[async_trait]
impl HttpTransport for Failure {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        *self.calls.lock().unwrap() += 1;
        if self.network || self.abort {
            let error = if self.abort {
                tokedex_core::transport::abort_error(&request.provider, &request.model)
            } else {
                tokedex_core::transport::network_error(
                    &request.provider,
                    &request.model,
                    "fixture transport failure",
                )
            };
            let forged: tokedex_core::ir::FidelityDecision =
                serde_json::from_value(decision()).unwrap();
            return Err(error.with_admitted_fidelity(Some(&forged)));
        }
        Ok(HttpResponse::bytes(if self.google {400}else{503},if self.google {json!({"error":{"status":"INVALID_ARGUMENT","message":"obvious-fixture-key private provider prose","details":[{"reason":"API_KEY_INVALID"}]}})}else{json!({"error":{"type":"invalid_request_error","message":"fixture error"}})}.to_string()))
    }
}
#[tokio::test]
async fn public_google_bad_key_marker_keeps_bad_request_classification_and_redacts_capture() {
    let replay = Arc::new(Failure {
        google: true,
        network: false,
        abort: false,
        calls: Mutex::new(0),
    });
    let mut options = tokedex_google::GoogleOptions::new("obvious-fixture-key");
    options.transport = Some(replay.clone());
    let provider = tokedex_google::google(options).unwrap();
    let error = provider
        .invoke(
            CanonicalResponseRequest::new("fixture-model", "hello"),
            Default::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::to_value(error.to_data()).unwrap()["subkind"],
        "BadRequest"
    );
    assert!(is_credential_fault(&error), "{error:?}");
    let data = serde_json::to_value(error.to_data()).unwrap();
    assert_eq!(data["credentialFault"], true);
    assert!(
        data["upstream"]["body"].as_str().is_some_and(
            |body| body.contains("[redacted]") && !body.contains("obvious-fixture-key")
        ),
        "{data}"
    );
    assert!(
        !client_safe_error_message(
            &error,
            ClientSafeErrorMessageOptions {
                upstream_message: true
            }
        )
        .contains("private provider prose")
    );
    assert_eq!(*replay.calls.lock().unwrap(), 1);
}
#[tokio::test]
async fn public_core_dispatch_errors_carry_the_actual_admitted_decision() {
    for network in [false, true] {
        for streamed in [false, true] {
            let replay = Arc::new(Failure {
                google: false,
                network,
                abort: false,
                calls: Mutex::new(0),
            });
            let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
            options.transport = Some(replay.clone());
            let provider = tokedex_openai_compatible::openai_compatible(options).unwrap();
            let router = create_router(RouterConfig {
                routes: vec![Route {
                    deployment_id: None,
                    provider: Arc::new(provider),
                    model: "fixture-model".into(),
                    tags: None,
                }],
                retries: Some(RetryPolicy {
                    max_attempts: 1,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
            let offered = Arc::new(Mutex::new(None));
            let observed = offered.clone();
            let call = ResponseCallOptions {
                on_fidelity_decision: Some(Arc::new(move |value| {
                    *observed.lock().unwrap() = Some(serde_json::to_value(value).unwrap())
                })),
                ..Default::default()
            };
            let request = CanonicalResponseRequest::new("fixture-alias", "hello");
            let error = if streamed {
                stream_response(&router, request, call)
                    .collect::<Vec<_>>()
                    .await
                    .into_iter()
                    .last()
                    .unwrap()
                    .unwrap_err()
            } else {
                respond(&router, request, call).await.unwrap_err()
            };
            let expected = offered.lock().unwrap().clone().expect("admission observed");
            assert_eq!(
                serde_json::to_value(error.to_data()).unwrap()["admittedFidelity"],
                expected,
                "network={network} stream={streamed}"
            );
            assert_eq!(*replay.calls.lock().unwrap(), 1);
        }
    }
}

#[test]
fn malformed_admitted_decisions_are_omitted_without_losing_the_typed_error() {
    for invalid in [
        Value::Null,
        json!({}),
        json!({"policy":"invalid"}),
        json!({"policy":"strict","providerProfileId":"fixture:profile","fidelity":"native","degradations":[],"unrecognized":true}),
    ] {
        let mut value = provider_data();
        value["admittedFidelity"] = invalid;
        let data: RouterErrorData = serde_json::from_value(value).unwrap();
        let encoded = serde_json::to_value(data).unwrap();
        assert_eq!(encoded["kind"], "Provider");
        assert!(encoded.get("admittedFidelity").is_none(), "{encoded}");
    }
}
#[tokio::test]
async fn pre_dispatch_failures_and_cancellation_never_claim_admitted_custody() {
    for stage in ["prepare", "admission", "abort"] {
        for streamed in [false, true] {
            let replay = Arc::new(Failure {
                google: false,
                network: false,
                abort: stage == "abort",
                calls: Mutex::new(0),
            });
            let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
            options.transport = Some(replay.clone());
            let provider = tokedex_openai_compatible::openai_compatible(options).unwrap();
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
            let mut value = provider_data();
            value["admittedFidelity"] = decision();
            let call = if stage == "prepare" {
                ResponseCallOptions {
                    prepare_candidate_request: Some(Arc::new(move |_, _| {
                        Err(materialize_router_error(
                            serde_json::from_value(value.clone()).unwrap(),
                        ))
                    })),
                    ..Default::default()
                }
            } else if stage == "admission" {
                ResponseCallOptions {
                    admit_fidelity: Some(Arc::new(move |_| {
                        let value = value.clone();
                        Box::pin(async move {
                            Err(materialize_router_error(
                                serde_json::from_value(value).unwrap(),
                            ))
                        })
                    })),
                    ..Default::default()
                }
            } else {
                ResponseCallOptions::default()
            };
            let request = CanonicalResponseRequest::new("fixture-alias", "hello");
            let error = if streamed {
                stream_response(&router, request, call)
                    .collect::<Vec<_>>()
                    .await
                    .into_iter()
                    .last()
                    .unwrap()
                    .unwrap_err()
            } else {
                respond(&router, request, call).await.unwrap_err()
            };
            assert!(
                serde_json::to_value(error.to_data())
                    .unwrap()
                    .get("admittedFidelity")
                    .is_none(),
                "{stage} streamed={streamed}: {error:?}"
            );
            assert_eq!(*replay.calls.lock().unwrap(), usize::from(stage == "abort"));
        }
    }
}

#[test]
fn all_retained_redirects_are_nonretryable_even_with_server_classification() {
    for status in [300, 304, 399] {
        let mut data = provider_data();
        data["statusCode"] = json!(status);
        data["subkind"] = json!("ServerError");
        let error = materialize_router_error(serde_json::from_value(data).unwrap());
        assert!(!tokedex_core::errors::is_retryable(&error), "{error:?}");
    }
}
struct Counter {
    status: u16,
    body: Value,
    calls: Mutex<usize>,
}
#[async_trait]
impl HttpTransport for Counter {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert!(request.url.ends_with(":countTokens"), "{}", request.url);
        *self.calls.lock().unwrap() += 1;
        Ok(HttpResponse::bytes(self.status, self.body.to_string()))
    }
}
#[tokio::test]
async fn public_token_count_estimates_unavailable_counters_but_keeps_refusal_custody() {
    for (status, body, estimate) in [
        (503, json!({"error":{"status":"UNAVAILABLE"}}), true),
        (200, json!({"totalTokens":"malformed-fixture-count"}), true),
        (
            400,
            json!({"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_EXPIRED"}]}}),
            false,
        ),
    ] {
        let replay = Arc::new(Counter {
            status,
            body,
            calls: Mutex::new(0),
        });
        let mut options = tokedex_google::GoogleOptions::new("obvious-fixture-key");
        options.transport = Some(replay.clone());
        let provider = tokedex_google::google(options).unwrap();
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(provider),
                model: "fixture-model".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        let offered = Arc::new(Mutex::new(None));
        let observed = offered.clone();
        let request = CanonicalResponseRequest::new("fixture-alias", "hello");
        let expected_estimate =
            tokedex_core::canonical_execution::estimate_canonical_input_tokens(&request);
        let result = tokedex_core::canonical_execution::count_input_tokens(
            &router,
            request,
            ResponseCallOptions {
                on_fidelity_decision: Some(Arc::new(move |value| {
                    *observed.lock().unwrap() = Some(serde_json::to_value(value).unwrap())
                })),
                ..Default::default()
            },
        )
        .await;
        if estimate {
            let value = result.expect("unavailable count degrades to a local estimate");
            assert!(value.estimated);
            assert_eq!(value.input_tokens, expected_estimate);
        } else {
            let error = result.unwrap_err();
            assert!(is_credential_fault(&error));
            assert_eq!(
                serde_json::to_value(error.to_data()).unwrap()["admittedFidelity"],
                offered.lock().unwrap().clone().unwrap()
            );
        }
        assert_eq!(*replay.calls.lock().unwrap(), 1);
    }
}

struct DiagnosticBody(Value);
#[async_trait]
impl HttpTransport for DiagnosticBody {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        let mut response = HttpResponse::bytes(404, self.0.to_string());
        response
            .headers
            .insert("x-request-id".into(), "fixture-request".into());
        Ok(response)
    }
}
#[tokio::test]
async fn native_and_compatible_diagnostics_remain_factory_owned_including_xai() {
    const TEAM: &str = "11111111-2222-3333-4444-555555555555";
    for family in [
        "openai",
        "compatible",
        "xai-responses",
        "compatible-named-xai",
    ] {
        let flat = matches!(family, "xai-responses" | "compatible-named-xai");
        let body = if flat {
            json!({"code":"not-found","error":format!("fixture team {TEAM} obvious-fixture-key")})
        } else {
            json!({"error":{"code":"fixture-code","type":"fixture-type","message":"fixture obvious-fixture-key"}})
        };
        let transport = Arc::new(DiagnosticBody(body));
        let provider: Arc<dyn Provider> = match family {
            "openai" => {
                let mut opts = tokedex_openai::OpenAiOptions::new("obvious-fixture-key");
                opts.transport = Some(transport);
                Arc::new(tokedex_openai::openai(opts).unwrap())
            }
            "xai-responses" => Arc::new(
                tokedex_openai_compatible::xai(tokedex_openai_compatible::XaiOptions {
                    api: tokedex_openai_compatible::XaiApi::Responses,
                    api_key: Some(tokedex_openai_compatible::ApiKey::Static(
                        "obvious-fixture-key".into(),
                    )),
                    transport: Some(transport),
                    ..Default::default()
                })
                .unwrap(),
            ),
            _ => {
                let mut opts = OpenAiCompatibleOptions::new("https://fixture.invalid");
                opts.name = Some(if flat { "xai" } else { "openai" }.into());
                opts.api_key = Some(tokedex_openai_compatible::ApiKey::Static(
                    "obvious-fixture-key".into(),
                ));
                opts.transport = Some(transport);
                Arc::new(tokedex_openai_compatible::openai_compatible(opts).unwrap())
            }
        };
        let error = provider
            .invoke(
                CanonicalResponseRequest::new("fixture-model", "hello"),
                Default::default(),
            )
            .await
            .unwrap_err();
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(data["subkind"], "BadRequest");
        if family == "openai" {
            assert_eq!(data["clientSafeDetail"], "provider returned HTTP 404");
            assert!(data.get("providerCode").is_none());
            assert!(data.get("requestId").is_none());
        } else {
            assert!(data.get("clientSafeDetail").is_none());
            assert_eq!(data["requestId"], "fixture-request");
        }
        if family == "xai-responses" {
            assert_eq!(data["providerCode"], "not-found");
            assert!(data["upstream"]["body"].as_str().unwrap().contains("<id>"));
            assert!(!data.to_string().contains(TEAM));
        } else if family == "compatible-named-xai" {
            assert!(data["upstream"]["body"].as_str().unwrap().contains(TEAM));
            assert!(data.get("providerCode").is_none());
        } else if family == "compatible" {
            assert_eq!(data["providerCode"], "fixture-code");
            assert_eq!(data["providerType"], "fixture-type");
        }
        assert!(!data.to_string().contains("obvious-fixture-key"));
        assert!(
            data["upstream"]["body"]
                .as_str()
                .unwrap()
                .contains("[redacted]")
        );
    }
}

#[test]
fn optional_diagnostics_validate_presence_and_raw_remains_opaque() {
    for field in ["clientSafeDetail", "upstream", "providerCode", "requestId"] {
        let mut value = provider_data();
        value[field] = Value::Null;
        assert!(
            serde_json::from_value::<RouterErrorData>(value).is_err(),
            "{field}"
        );
    }
    let mut value = provider_data();
    value["upstream"] = json!({"status":400,"body":"fixture","truncated":false});
    assert!(serde_json::from_value::<RouterErrorData>(value).is_err());
    let mut value = provider_data();
    value["raw"] = Value::Null;
    let data: RouterErrorData = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(data).unwrap(), value);
    let mut leaf = provider_data();
    leaf["admittedFidelity"] = decision();
    let attempt = |error: Value| json!({"route":{"provider":"fixture","model":"fixture-model"},"durationMs":0.5,"startedAt":"fixture-time","error":error});
    let nested = json!({"kind":"AllRoutesFailed","message":"fixture routes exhausted","attempts":[attempt(json!({"kind":"AllRoutesFailed","message":"fixture nested routes","attempts":[attempt(leaf)]}))]});
    let error = materialize_router_error(serde_json::from_value(nested).unwrap())
        .fidelity_admission_veto()
        .into_fidelity_admission_error();
    let actual = serde_json::to_value(error.to_data()).unwrap();
    assert!(
        actual["attempts"][0]["error"]["attempts"][0]["error"]
            .get("admittedFidelity")
            .is_none()
    );
}

#[tokio::test]
async fn compatible_numeric_error_codes_use_ecmascript_number_spelling() {
    for (number, expected) in [
        (7.0, "7"),
        (1e21, "1e+21"),
        (1e-7, "1e-7"),
        (1e-6, "0.000001"),
    ] {
        let mut opts = OpenAiCompatibleOptions::new("https://fixture.invalid");
        opts.transport = Some(Arc::new(DiagnosticBody(
            json!({"error":{"code":number,"message":"fixture"}}),
        )));
        let provider = tokedex_openai_compatible::openai_compatible(opts).unwrap();
        let error = provider
            .invoke(
                CanonicalResponseRequest::new("fixture-model", "hello"),
                Default::default(),
            )
            .await
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(error.to_data()).unwrap()["providerCode"],
            expected
        );
    }
}
#[test]
fn public_extraction_rejects_nonfinite_attempt_durations() {
    for duration in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut error=materialize_router_error(serde_json::from_value(json!({"kind":"AllRoutesFailed","message":"fixture attempts","attempts":[{"route":{"provider":"fixture","model":"fixture-model"},"error":provider_data(),"durationMs":0.5,"startedAt":"fixture"}]})).unwrap());
        if let RouterError::AllRoutesFailed { attempts, .. } = &mut error {
            attempts[0].duration_ms = duration;
        }
        assert!(extract_router_error_data(&error).is_none());
    }
}
