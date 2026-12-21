//! Claude on Bedrock InvokeModel: a shipped Messages deployment rebound to an
//! invented region, model ARN and key pair, with the reviewed envelope, SigV4
//! for `bedrock`, and AWS event-stream bodies encoded here. Every response is
//! synthetic and nothing leaves the process.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use async_trait::async_trait;
use base64::Engine as _;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::{FidelityPhase, RouterError};
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const ORIGIN: &str = "https://bedrock-runtime.eu-west-3.amazonaws.com";
const ARN: &str = "arn:aws:bedrock:eu-west-3:000000000000:inference-profile/eu.fixture-model-v1:0";
const ENCODED_ARN: &str =
    "arn%3Aaws%3Abedrock%3Aeu-west-3%3A000000000000%3Ainference-profile%2Feu.fixture-model-v1%3A0";
const SECRET: &str = "fixture-secret-access-value";

type Reply = Box<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>;

struct Recorded {
    sent: Mutex<Vec<HttpRequest>>,
    reply: Reply,
}

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = (self.reply)(&request);
        self.sent.lock().unwrap().push(request);
        Ok(response)
    }
}

fn transport() -> Value {
    json!({
        "basePath": "",
        "requestPath": "/model/{model}/invoke",
        "streamPath": "/model/{model}/invoke-with-response-stream",
        "messagesEnvelope": {"model": "path", "anthropicVersion": "bedrock-2023-05-31", "stream": "path", "betas": "body", "streamFraming": "aws-event-stream"},
    })
}

fn sigv4(service: &str) -> Value {
    json!({"type": "aws-sigv4", "service": service, "accessKeyIdReference": "FIXTURE_AWS_KEY_ID"})
}

/// An engine serving one Messages deployment as an InvokeModel host, signed
/// with `profile`; with `chat_row`, the provider also has a signing Chat row
/// (Mantle's shape, service `bedrock-mantle`).
fn engine(profile: Value, chat_row: bool, reply: Reply) -> (CompiledEngine, Arc<Recorded>) {
    refusing_engine(&[], profile, chat_row, reply)
}

/// As `engine`, with the deployment's Messages envelope listing `refused` as
/// the betas its host answers with a 400.
fn refusing_engine(
    refused: &[&str],
    profile: Value,
    chat_row: bool,
    reply: Reply,
) -> (CompiledEngine, Arc<Recorded>) {
    let recorded = Arc::new(Recorded {
        sent: Mutex::new(Vec::new()),
        reply,
    });
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| match name {
            "FIXTURE_AWS_SECRET" => Some(SECRET.into()),
            "FIXTURE_AWS_KEY_ID" => Some("AKIDEXAMPLE".into()),
            _ => None,
        })),
        transport: Some(recorded.clone()),
        now: Some(Arc::new(|| 1_700_000_000_000)),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let mut compiled = catalogue.compiled().clone();
    let group = compiled["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "anthropic.messages"
                && group["operations"][0]["providerDialectId"] == "anthropic.messages"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| deployment.get("slots").is_none())
        })
        .unwrap();
    group["publicModelId"] = json!("fixture-invoke");
    let id = group["deploymentIds"][0].clone();
    let deployment = compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap();
    deployment["providerApiOrigin"] = json!(ORIGIN);
    deployment["nativeTransport"] = transport();
    if !refused.is_empty() {
        deployment["nativeTransport"]["messagesEnvelope"]["refusedBetas"] = json!(refused);
    }
    deployment["modelPathSegments"] = json!([ARN]);
    deployment["credentialResolverRef"]["reference"] = json!("FIXTURE_AWS_SECRET");
    deployment["operations"][0]["authProfile"] = profile;
    let provider = deployment["providerId"].clone();
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let mut fixture = catalogue.with_compiled(compiled).unwrap();
    if chat_row {
        let runtime = fixture.runtime().clone();
        let mut facts = fixture.facts().clone();
        let hosts = facts["openAiCompatibleHosts"].as_array_mut().unwrap();
        let mut row = hosts[0].clone();
        row["providerId"] = provider;
        row["authProfile"] = sigv4("bedrock-mantle");
        hosts.retain(|host| host["providerId"] != row["providerId"]);
        hosts.push(row);
        facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-catalogue-runtime.v1",
            &runtime
        ));
        facts["revision"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/revision",
            &facts["revisionInputs"]
        ));
        facts.as_object_mut().unwrap().remove("contentDigest");
        facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/content",
            &facts
        ));
        fixture = tokedex_catalogue::Catalogue::parse(runtime, facts).unwrap();
    }
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    (engine, recorded)
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                0xedb8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
        }
    }
    crc ^ 0xffff_ffff
}

fn frame(headers: &[(&str, &str)], payload: &[u8]) -> Vec<u8> {
    let mut encoded = Vec::new();
    for (name, value) in headers {
        encoded.push(u8::try_from(name.len()).unwrap());
        encoded.extend_from_slice(name.as_bytes());
        encoded.push(7);
        encoded.extend_from_slice(&u16::try_from(value.len()).unwrap().to_be_bytes());
        encoded.extend_from_slice(value.as_bytes());
    }
    let total = u32::try_from(12 + encoded.len() + payload.len() + 4).unwrap();
    let mut out = Vec::new();
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(&u32::try_from(encoded.len()).unwrap().to_be_bytes());
    let prelude = crc32(&out);
    out.extend_from_slice(&prelude.to_be_bytes());
    out.extend_from_slice(&encoded);
    out.extend_from_slice(payload);
    let message = crc32(&out);
    out.extend_from_slice(&message.to_be_bytes());
    out
}

fn chunk_bytes(encoded: &str) -> Vec<u8> {
    frame(
        &[(":event-type", "chunk"), (":message-type", "event")],
        json!({"bytes": encoded}).to_string().as_bytes(),
    )
}

fn chunk(event: &Value) -> Vec<u8> {
    chunk_bytes(&base64::engine::general_purpose::STANDARD.encode(event.to_string()))
}

fn native() -> Value {
    json!({"id":"msg_fixture","type":"message","role":"assistant","model":"fixture-upstream",
        "content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
}

fn events() -> Vec<Value> {
    let mut start = native();
    start["content"] = json!([]);
    start["stop_reason"] = Value::Null;
    vec![
        json!({"type":"message_start","message":start}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
        json!({"type":"message_stop"}),
    ]
}

fn reply(stream: Vec<Vec<u8>>) -> Reply {
    Box::new(move |request| {
        if request.url.ends_with("/invoke-with-response-stream") {
            HttpResponse::bytes(200, stream.concat())
        } else {
            HttpResponse::bytes(200, native().to_string())
        }
    })
}

fn request() -> CanonicalResponseRequest {
    let mut request = CanonicalResponseRequest::new("fixture-invoke", "hello");
    request.max_output_tokens = tokedex_core::ir::Presence::Value(2048.into());
    request
}

async fn streamed(engine: &CompiledEngine) -> (String, Option<String>) {
    let mut stream = engine.stream(request(), CallOptions::default(), false);
    let mut text = String::new();
    while let Some(event) = stream.next().await {
        match event {
            Ok(event) => text.push_str(&format!("{event:?}")),
            Err(error) => return (text, Some(format!("{error:?}"))),
        }
    }
    (text, None)
}

#[tokio::test]
async fn invoke_puts_the_model_in_the_path_the_version_in_the_body_and_signs_for_bedrock() {
    let (engine, recorded) = engine(
        sigv4("bedrock"),
        false,
        reply(events().iter().map(chunk).collect()),
    );
    engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let (text, error) = streamed(&engine).await;
    assert_eq!(error, None);
    assert!(text.contains("ready"), "{text}");
    let sent = recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].url, format!("{ORIGIN}/model/{ENCODED_ARN}/invoke"));
    assert_eq!(
        sent[1].url,
        format!("{ORIGIN}/model/{ENCODED_ARN}/invoke-with-response-stream")
    );
    for request in sent.iter() {
        assert_eq!(request.body["anthropic_version"], "bedrock-2023-05-31");
        assert!(request.body.get("model").is_none() && request.body.get("stream").is_none());
        for header in ["anthropic-version", "anthropic-beta", "x-api-key"] {
            assert!(!request.headers.contains_key(header), "{header}");
        }
        assert!(
            request.headers["authorization"].starts_with(
                "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20231114/eu-west-3/bedrock/aws4_request, "
            ),
            "{}",
            request.headers["authorization"]
        );
        assert!(
            request
                .headers
                .values()
                .all(|value| !value.contains(SECRET))
        );
    }
    assert!(!sent[0].headers.contains_key("accept"));
    assert_eq!(
        sent[1].headers["accept"],
        "application/vnd.amazon.eventstream"
    );
}

#[tokio::test]
async fn a_beta_the_host_refuses_is_reported_unsupported_and_never_sent_the_others_still_are() {
    let refused = "fixture-refused-beta-2099-01-01";
    let other = "fixture-beta-2099-01-01";
    let (engine, recorded) =
        refusing_engine(&[refused], sigv4("bedrock"), false, reply(Vec::new()));
    let compiled = engine.inner.catalogue.compiled();
    let row = |rows: &str, field: &str, value: &str| {
        compiled[rows]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row[field] == value)
            .unwrap()
            .clone()
    };
    let target = crate::routing::Target {
        deployment: row("deployments", "providerApiOrigin", ORIGIN),
        group: row("deploymentGroups", "publicModelId", "fixture-invoke"),
        custom: None,
        fallback_path: Vec::new(),
        ranked_effort: Default::default(),
    };
    let carrying = |betas: &[&str]| {
        let mut request = request();
        request.provider_options =
            Some(serde_json::from_value(json!({"anthropic": {"betas": betas}})).unwrap());
        request
    };
    let analyzed = |betas: &[&str]| {
        engine.fidelity(
            &serde_json::to_value(carrying(betas)).unwrap(),
            &target,
            crate::catalogue::single_wire_operation(&target.group).unwrap(),
            false,
        )
    };
    let header_issues = |error: &RouterError| match error {
        RouterError::FidelityError(error) if error.phase == FidelityPhase::Request => error
            .issues
            .iter()
            .filter(|issue| issue.path == "$.headers.anthropic-beta")
            .map(|issue| (issue.fidelity, issue.feature.clone()))
            .collect::<Vec<_>>(),
        error => panic!("{error:?}"),
    };
    let expected = vec![(
        Fidelity::Unsupported,
        format!(
            "anthropic-beta {refused} on {}",
            target.deployment["providerId"].as_str().unwrap()
        ),
    )];
    // The analysis that passes a candidate over reports it.
    let Err(EngineError::Router(error)) = analyzed(&[refused, other]) else {
        panic!("the refused beta was admitted");
    };
    assert_eq!(header_issues(&error), expected);
    let Err(EngineError::Router(error)) = engine
        .respond(carrying(&[refused, other]), CallOptions::default(), false)
        .await
    else {
        panic!("a refused beta was served");
    };
    assert_eq!(header_issues(&error), expected);
    // The send path refuses it too, should one ever reach it.
    let betas = [refused.to_owned(), other.to_owned()];
    let error =
        crate::native_request::refuse_refused_betas(&target.deployment, &betas).unwrap_err();
    assert_eq!(header_issues(&error), expected);
    assert!(recorded.sent.lock().unwrap().is_empty(), "nothing was sent");
    let decision = analyzed(&[other]).unwrap();
    assert!(
        decision
            .issues
            .iter()
            .flatten()
            .all(|issue| issue.path != "$.headers.anthropic-beta")
    );
    engine
        .respond(carrying(&[other]), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].body["anthropic_beta"], json!([other]));
}

#[tokio::test]
async fn a_stream_exception_fails_the_stream_with_its_anthropic_error() {
    let start = chunk(&events()[0]);
    for (kind, code) in [
        ("throttlingException", "rate_limit_error"),
        ("serviceUnavailableException", "overloaded_error"),
        ("validationException", "invalid_request_error"),
        ("fixtureUnlistedException", "api_error"),
    ] {
        let exception = frame(
            &[(":exception-type", kind), (":message-type", "exception")],
            br#"{"message":"fixture exception text"}"#,
        );
        let (engine, _) = engine(
            sigv4("bedrock"),
            false,
            reply(vec![start.clone(), exception]),
        );
        let (_, error) = streamed(&engine).await;
        let error = error.expect(kind);
        assert!(error.contains(code), "{kind}: {error}");
    }
}

#[tokio::test]
async fn a_malformed_event_stream_is_an_invalid_response() {
    let frames: Vec<Vec<u8>> = events().iter().map(chunk).collect();
    let mut corrupt = frames.clone();
    let last = corrupt[1].len() - 1;
    corrupt[1][last] ^= 1;
    let ping = base64::engine::general_purpose::STANDARD.encode(r#"{"type":"ping"} "#);
    let inserted = |part: Vec<u8>| {
        let mut out = frames.clone();
        out.insert(1, part);
        out
    };
    let cases = [
        ("corrupt", corrupt),
        (
            "truncated",
            vec![frames.concat()[..frames.concat().len() - 3].to_vec()],
        ),
        ("not-base64", inserted(chunk_bytes("***"))),
        ("not-utf8", inserted(chunk_bytes("wyg="))),
        (
            "loose-base64",
            inserted(chunk_bytes(&format!("{}B==", &ping[..ping.len() - 3]))),
        ),
        (
            "nan",
            inserted(chunk_bytes(
                &base64::engine::general_purpose::STANDARD.encode(r#"{"type":"ping","n":NaN}"#),
            )),
        ),
        (
            "no-event-type",
            inserted(frame(
                &[(":message-type", "event")],
                json!({"bytes": ping}).to_string().as_bytes(),
            )),
        ),
        (
            "no-exception-type",
            inserted(frame(&[(":message-type", "exception")], b"{}")),
        ),
        (
            "no-error-code",
            inserted(frame(
                &[(":message-type", "error"), (":error-message", "x")],
                b"",
            )),
        ),
        ("no-message-type", inserted(frame(&[], b"{}"))),
    ];
    for (name, stream) in cases {
        let (engine, _) = engine(sigv4("bedrock"), false, reply(stream));
        let (_, error) = streamed(&engine).await;
        let error = error.unwrap_or_else(|| panic!("{name} was accepted"));
        assert!(error.contains("invalid_response: true"), "{name}: {error}");
    }
    // A well-formed unknown event is skipped.
    let unknown = frame(
        &[
            (":event-type", "fixtureFutureEvent"),
            (":message-type", "event"),
        ],
        b"{}",
    );
    let (engine, _) = engine(sigv4("bedrock"), false, reply(inserted(unknown)));
    assert_eq!(streamed(&engine).await.1, None);
}

#[tokio::test]
async fn a_signing_chat_row_of_the_same_provider_does_not_pin_the_invoke_deployment() {
    let (engine, recorded) = engine(sigv4("bedrock"), true, reply(Vec::new()));
    engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = recorded.sent.lock().unwrap();
    assert!(sent[0].headers["authorization"].contains("/eu-west-3/bedrock/aws4_request"));
}

#[tokio::test]
async fn an_event_stream_host_bound_to_an_api_key_is_never_served() {
    let (engine, recorded) = engine(
        json!({"type": "api-key", "header": "x-api-key"}),
        false,
        reply(Vec::new()),
    );
    assert!(
        engine
            .respond(request(), CallOptions::default(), false)
            .await
            .is_err()
    );
    assert!(recorded.sent.lock().unwrap().is_empty());
}
