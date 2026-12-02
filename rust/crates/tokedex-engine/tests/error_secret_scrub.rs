//! A provider that echoes the credential or a sent header value back in any
//! error field never hands those bytes to the caller: not in the message, the
//! upstream body, the provider code, type or request id, nor in a stream's
//! in-band error. Codes that carry no secret are kept as sent.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tokedex_core::canonical_execution::CanonicalClient;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
mod common;

const KEY: &str = "sk-tokedex-sentinel-000000000000";
const HEADER_VALUE: &str = "tenant-sentinel-111111111111";
const MODEL: &str = "invented-model";

struct Echo {
    status: u16,
    body: String,
    headers: BTreeMap<String, String>,
}
#[async_trait]
impl HttpTransport for Echo {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        let mut response = HttpResponse::bytes(self.status, self.body.clone());
        response.headers.extend(self.headers.clone());
        Ok(response)
    }
}

fn echo(status: u16, body: String) -> Arc<dyn HttpTransport> {
    let headers = [
        ("x-request-id", KEY),
        ("request-id", KEY),
        ("content-type", "application/json"),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value.to_owned()))
    .collect();
    Arc::new(Echo {
        status,
        body,
        headers,
    })
}

fn static_headers() -> Option<Vec<(String, String)>> {
    Some(vec![("x-invented-tenant".into(), HEADER_VALUE.into())])
}

fn assert_no_secret(label: &str, error: &RouterError, raw: &Mutex<Vec<Value>>) {
    let data = serde_json::to_string(&error.to_data()).unwrap();
    for (form, text) in [
        ("data", data),
        ("debug", format!("{error:?}")),
        ("display", error.to_string()),
        ("raw", serde_json::to_string(&*raw.lock().unwrap()).unwrap()),
    ] {
        for secret in [KEY, HEADER_VALUE] {
            assert!(
                !text.contains(secret),
                "{label}: {form} carries a sent value: {text}"
            );
        }
    }
}

type Build = fn(Arc<dyn HttpTransport>) -> Box<dyn Provider>;

fn openai_responses(transport: Arc<dyn HttpTransport>) -> Box<dyn Provider> {
    let mut options = tokedex_openai::OpenAiOptions::new(KEY);
    options.transport = Some(transport);
    options.headers = static_headers();
    Box::new(tokedex_openai::openai(options).unwrap())
}
fn openai_chat(transport: Arc<dyn HttpTransport>) -> Box<dyn Provider> {
    let mut options = tokedex_openai::OpenAiOptions::new(KEY);
    options.api = tokedex_openai::OpenAiApi::ChatCompletions;
    options.transport = Some(transport);
    options.headers = static_headers();
    Box::new(tokedex_openai::openai(options).unwrap())
}
fn compatible(transport: Arc<dyn HttpTransport>) -> Box<dyn Provider> {
    let mut options =
        tokedex_openai_compatible::OpenAiCompatibleOptions::new("https://compatible.invalid");
    options.api_key = Some(KEY.into());
    options.transport = Some(transport);
    options.headers = static_headers();
    Box::new(tokedex_openai_compatible::openai_compatible(options).unwrap())
}
fn anthropic(transport: Arc<dyn HttpTransport>) -> Box<dyn Provider> {
    let mut options = tokedex_anthropic::AnthropicOptions::new(KEY);
    options.transport = Some(transport);
    options.headers = static_headers();
    Box::new(tokedex_anthropic::anthropic(options).unwrap())
}
fn google(transport: Arc<dyn HttpTransport>) -> Box<dyn Provider> {
    let mut options = tokedex_google::GoogleOptions::new(KEY);
    options.transport = Some(transport);
    options.headers = static_headers();
    Box::new(tokedex_google::google(options).unwrap())
}

fn openai_error_body(code: &str) -> String {
    json!({"error":{"message":format!("bad key {KEY} {HEADER_VALUE}"),"type":KEY,"code":code,"param":HEADER_VALUE}}).to_string()
}

/// Each client's HTTP error body, echoing the sent values in every field.
fn http_cases() -> Vec<(&'static str, Build, String)> {
    let anthropic_body = json!({"type":"error","error":{"type":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}")}}).to_string();
    let google_body = json!({"error":{"code":401,"status":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}"),"details":[{"reason":KEY}]}}).to_string();
    vec![
        (
            "openai responses",
            openai_responses as Build,
            openai_error_body(KEY),
        ),
        ("openai chat", openai_chat, openai_error_body(KEY)),
        ("openai-compatible", compatible, openai_error_body(KEY)),
        ("anthropic", anthropic, anthropic_body),
        ("google", google, google_body),
    ]
}

/// Each client's in-band stream error, echoing the sent values.
fn stream_cases() -> Vec<(&'static str, Build, String)> {
    let chat = format!("data: {}\n\n", openai_error_body(KEY));
    let responses = format!(
        "event: error\ndata: {}\n\n",
        json!({"type":"error","code":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}"),"param":HEADER_VALUE})
    );
    let failed = format!(
        "event: response.created\ndata: {}\n\nevent: response.failed\ndata: {}\n\n",
        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_fixture","object":"response","created_at":1,"status":"in_progress","model":MODEL,"output":[]}}),
        json!({"type":"response.failed","sequence_number":1,"response":{"id":"resp_fixture","object":"response","created_at":1,"status":"failed","model":MODEL,"output":[],"error":{"code":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}")}}})
    );
    let anthropic_event = format!(
        "event: error\ndata: {}\n\n",
        json!({"type":"error","error":{"type":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}")}})
    );
    let google_event = format!(
        "data: {}\n\n",
        json!({"error":{"code":500,"status":KEY,"message":format!("bad key {KEY} {HEADER_VALUE}")}})
    );
    vec![
        (
            "openai responses error event",
            openai_responses as Build,
            responses,
        ),
        ("openai responses failed event", openai_responses, failed),
        ("openai chat", openai_chat, chat.clone()),
        ("openai-compatible", compatible, chat),
        ("anthropic", anthropic, anthropic_event),
        ("google", google, google_event),
    ]
}

fn client(provider: &dyn Provider) -> CanonicalClient {
    let mut client = provider
        .canonical_client()
        .expect("canonical client")
        .clone();
    client.capture_raw = None;
    client.capture_raw_event = None;
    client
}

fn capturing(client: &mut CanonicalClient) -> Arc<Mutex<Vec<Value>>> {
    let captured = Arc::new(Mutex::new(Vec::new()));
    for slot in [&mut client.capture_raw, &mut client.capture_raw_event] {
        let sink = captured.clone();
        *slot = Some(Arc::new(move |value: &Value| {
            sink.lock().unwrap().push(value.clone());
        }));
    }
    captured
}

async fn stream_error(client: &CanonicalClient) -> (Option<RouterError>, Vec<String>) {
    let mut stream = client.stream(
        CanonicalResponseRequest::new(MODEL, "hello"),
        RequestContext::new(),
    );
    let mut events = Vec::new();
    while let Some(item) = stream.next().await {
        match item {
            Ok(event) => events.push(serde_json::to_string(&event).unwrap()),
            Err(error) => return (Some(error), events),
        }
    }
    (None, events)
}

/// The model-event stream the router reads its in-band errors from.
async fn model_stream_error(client: &CanonicalClient) -> (Option<RouterError>, Vec<String>) {
    let decision = serde_json::from_value(json!({"policy":"best_effort","providerProfileId":"fixture:profile","fidelity":"native","degradations":[]})).unwrap();
    let mut stream = client.stream_model(
        CanonicalResponseRequest::new(MODEL, "hello"),
        RequestContext::new(),
        decision,
    );
    let mut events = Vec::new();
    while let Some(item) = stream.next().await {
        match item {
            Ok(event) => events.push(serde_json::to_string(&event).unwrap()),
            Err(error) => return (Some(error), events),
        }
    }
    (None, events)
}

fn assert_events_clean(label: &str, events: &[String]) {
    for event in events {
        for secret in [KEY, HEADER_VALUE] {
            assert!(
                !event.contains(secret),
                "{label}: event carries a sent value: {event}"
            );
        }
    }
}

#[tokio::test]
async fn http_errors_never_carry_a_sent_value_in_any_field() {
    for (label, build, body) in http_cases() {
        for stream in [false, true] {
            let mut client = client(build(echo(401, body.clone())).as_ref());
            let raw = capturing(&mut client);
            let error = if stream {
                stream_error(&client).await.0.expect("HTTP 401")
            } else {
                client
                    .respond(
                        CanonicalResponseRequest::new(MODEL, "hello"),
                        RequestContext::new(),
                    )
                    .await
                    .expect_err("HTTP 401")
            };
            assert_no_secret(&format!("{label} stream={stream}"), &error, &raw);
        }
    }
}

#[tokio::test]
async fn in_band_stream_errors_never_carry_a_sent_value_in_any_field() {
    for (label, build, body) in stream_cases() {
        for model_events in [false, true] {
            let label = format!("{label} model_events={model_events}");
            let mut client = client(build(echo(200, body.clone())).as_ref());
            let raw = capturing(&mut client);
            let (error, events) = if model_events {
                model_stream_error(&client).await
            } else {
                stream_error(&client).await
            };
            if let Some(error) = &error {
                assert_no_secret(&label, error, &raw);
            }
            assert_events_clean(&label, &events);
            assert!(
                error.is_some() || events.iter().any(|event| event.contains("failed")),
                "{label}: the stream neither failed nor reported a failure"
            );
        }
    }
}

#[tokio::test]
async fn a_code_that_carries_no_secret_is_kept_as_sent() {
    let mut client = client(compatible(echo(401, openai_error_body("invalid_api_key"))).as_ref());
    let raw = capturing(&mut client);
    let error = client
        .respond(
            CanonicalResponseRequest::new(MODEL, "hello"),
            RequestContext::new(),
        )
        .await
        .expect_err("HTTP 401");
    assert_no_secret("compatible control", &error, &raw);
    let RouterError::Provider { provider_code, .. } = &error else {
        panic!("expected a provider error, got {error:?}");
    };
    assert_eq!(provider_code.as_deref(), Some("invalid_api_key"));
}

fn custom_router(
    protocol: tokedex_engine::CustomProtocol,
    transport: Arc<dyn HttpTransport>,
) -> common::FixtureEngine {
    let mut model = tokedex_engine::CustomModel::new("fixture-custom", "https://custom.invalid")
        .with_protocol(protocol);
    model.api_key = Some(KEY.into());
    common::FixtureEngine::new(tokedex_engine::EngineOptions {
        custom_models: vec![model],
        credentials: Some(Arc::new(|_| None)),
        transport: Some(transport),
        ..Default::default()
    })
    .unwrap()
}

#[tokio::test]
async fn the_engine_never_serves_a_sent_value_in_an_error_or_a_failed_event() {
    let anthropic_body =
        json!({"type":"error","error":{"type":KEY,"message":format!("bad key {KEY}")}}).to_string();
    let messages = || tokedex_engine::CustomProtocol::Messages {
        api_version: "2023-06-01".into(),
        max_output_tokens: 64,
    };
    let anthropic_event = format!(
        "event: error\ndata: {}\n\n",
        json!({"type":"error","error":{"type":KEY,"message":format!("bad key {KEY}")}})
    );
    let failed = format!(
        "event: response.created\ndata: {}\n\nevent: response.failed\ndata: {}\n\n",
        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_fixture","object":"response","created_at":1,"status":"in_progress","model":MODEL,"output":[]}}),
        json!({"type":"response.failed","sequence_number":1,"response":{"id":"resp_fixture","object":"response","created_at":1,"status":"failed","model":MODEL,"output":[],"error":{"code":KEY,"message":format!("bad key {KEY}")}}})
    );
    let cases: Vec<(&str, tokedex_engine::CustomProtocol, u16, String)> = vec![
        ("chat http", tokedex_engine::CustomProtocol::ChatCompletions, 401, openai_error_body(KEY)),
        ("responses http", tokedex_engine::CustomProtocol::Responses, 401, openai_error_body(KEY)),
        ("messages http", messages(), 401, anthropic_body),
        ("chat in-band", tokedex_engine::CustomProtocol::ChatCompletions, 200, format!("data: {}\n\n", openai_error_body(KEY))),
        ("responses failed", tokedex_engine::CustomProtocol::Responses, 200, failed),
        ("messages in-band", messages(), 200, anthropic_event),
        ("responses buffered failed", tokedex_engine::CustomProtocol::Responses, 200, json!({"id":"resp_fixture","object":"response","created_at":1,"status":"failed","model":MODEL,"output":[],"error":{"code":KEY,"message":format!("bad key {KEY}")}}).to_string()),
    ];
    for (label, protocol, status, body) in cases {
        for streaming in [false, true] {
            let buffered = label.contains("buffered");
            if status == 200 && streaming != !buffered {
                continue;
            }
            let label = format!("{label} streaming={streaming}");
            let router = custom_router(protocol.clone(), echo(status, body.clone()));
            let request = CanonicalResponseRequest::new("fixture-custom", "hello");
            let mut served = Vec::new();
            let mut failure = None;
            if streaming {
                let mut stream = router.stream(request);
                while let Some(item) = stream.next().await {
                    match item {
                        Ok(event) => served.push(serde_json::to_string(&event).unwrap()),
                        Err(error) => failure = Some(format!("{error:?} {error}")),
                    }
                }
            } else {
                match router.respond(request).await {
                    Ok(result) => served.push(serde_json::to_string(&result).unwrap()),
                    Err(error) => failure = Some(format!("{error:?} {error}")),
                }
            }
            assert!(
                failure.is_some() || served.iter().any(|event| event.contains("failed")),
                "{label}: nothing failed"
            );
            for text in served.iter().chain(failure.iter()) {
                assert!(!text.contains(KEY), "{label}: served a sent value: {text}");
            }
        }
    }
}

fn incomplete_reply() -> String {
    json!({"id":KEY,"object":"response","created_at":1,"status":"incomplete","model":MODEL,
        "output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"partial","annotations":[]}]}],
        "incomplete_details":{"reason":KEY},
        "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
    .to_string()
}

#[tokio::test]
async fn an_incomplete_reply_echoing_the_key_returns_none_of_it() {
    let mut client = client(openai_responses(echo(200, incomplete_reply())).as_ref());
    let raw = capturing(&mut client);
    let result = client
        .respond(
            CanonicalResponseRequest::new(MODEL, "hello"),
            RequestContext::new(),
        )
        .await
        .expect("an incomplete reply is a result");
    let text = serde_json::to_string(&result).unwrap();
    assert!(text.contains("partial"), "model output is kept: {text}");
    assert!(
        !text.contains(KEY),
        "provider client returned a sent value: {text}"
    );
    assert!(
        !serde_json::to_string(&*raw.lock().unwrap())
            .unwrap()
            .contains(KEY)
    );

    let router = custom_router(
        tokedex_engine::CustomProtocol::Responses,
        echo(200, incomplete_reply()),
    );
    let result = router
        .respond(CanonicalResponseRequest::new("fixture-custom", "hello"))
        .await
        .expect("an incomplete reply is a result");
    let text = serde_json::to_string(&result).unwrap();
    assert!(text.contains("partial"), "model output is kept: {text}");
    assert!(!text.contains(KEY), "engine returned a sent value: {text}");
}

const SHORT_KEY: &str = "abc123";

fn short_key_compatible(transport: Arc<dyn HttpTransport>) -> CanonicalClient {
    let mut options =
        tokedex_openai_compatible::OpenAiCompatibleOptions::new("https://compatible.invalid");
    options.api_key = Some(SHORT_KEY.into());
    options.transport = Some(transport);
    client(&tokedex_openai_compatible::openai_compatible(options).unwrap())
}

fn short_key_router(transport: Arc<dyn HttpTransport>) -> common::FixtureEngine {
    let mut model = tokedex_engine::CustomModel::new("fixture-custom", "https://custom.invalid");
    model.api_key = Some(SHORT_KEY.into());
    common::FixtureEngine::new(tokedex_engine::EngineOptions {
        custom_models: vec![model],
        credentials: Some(Arc::new(|_| None)),
        transport: Some(transport),
        ..Default::default()
    })
    .unwrap()
}

/// An HTTP 401 that echoes `echo` as `error.code`, `error.type` and the request id.
fn short_echo(code: &str) -> Arc<dyn HttpTransport> {
    let body =
        json!({"error":{"message":"invalid credential","type":code,"code":code}}).to_string();
    let headers = [("x-request-id", code), ("content-type", "application/json")]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    Arc::new(Echo {
        status: 401,
        body,
        headers,
    })
}

/// The error through the openai-compatible client and through the engine, as text and as a typed value.
async fn short_key_errors(code: &str) -> Vec<(String, RouterError)> {
    let mut client = short_key_compatible(short_echo(code));
    let raw = capturing(&mut client);
    let direct = client
        .respond(
            CanonicalResponseRequest::new(MODEL, "hello"),
            RequestContext::new(),
        )
        .await
        .expect_err("HTTP 401");
    assert!(
        raw.lock().unwrap().is_empty()
            || !serde_json::to_string(&*raw.lock().unwrap())
                .unwrap()
                .contains(SHORT_KEY)
    );
    let mut errors = vec![("openai-compatible".to_owned(), direct)];
    for streaming in [false, true] {
        let router = short_key_router(short_echo(code));
        let request = CanonicalResponseRequest::new("fixture-custom", "hello");
        let error = if streaming {
            let mut stream = router.stream(request);
            let mut failure = None;
            while let Some(item) = stream.next().await {
                if let Err(error) = item {
                    failure = Some(error);
                }
            }
            failure.expect("HTTP 401")
        } else {
            router.respond(request).await.expect_err("HTTP 401")
        }
        .into_router();
        let RouterError::Provider { .. } = &error else {
            panic!("expected a provider error, got {error:?}");
        };
        errors.push((format!("engine streaming={streaming}"), error));
    }
    errors
}

fn error_text(error: &RouterError) -> String {
    format!(
        "{error:?} {error} {}",
        serde_json::to_string(&error.to_data()).unwrap()
    )
}

#[tokio::test]
async fn a_short_credential_echoed_whole_as_code_type_and_request_id_never_survives() {
    for (label, error) in short_key_errors(SHORT_KEY).await {
        let text = error_text(&error);
        assert!(
            !text.contains(SHORT_KEY),
            "{label}: the short key survived: {text}"
        );
    }
}

#[tokio::test]
async fn a_code_holding_a_short_credential_only_inside_it_is_kept_as_sent() {
    for code in ["xabc123y", "invalid_api_key"] {
        for (label, error) in short_key_errors(code).await {
            let RouterError::Provider {
                provider_code,
                provider_type,
                ..
            } = &error
            else {
                panic!("{label}: expected a provider error");
            };
            assert_eq!(
                provider_code.as_deref(),
                Some(code),
                "{label}: {}",
                error_text(&error)
            );
            assert_eq!(provider_type.as_deref(), Some(code), "{label}");
        }
    }
}
