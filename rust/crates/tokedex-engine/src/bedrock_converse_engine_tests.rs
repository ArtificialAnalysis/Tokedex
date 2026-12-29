//! Bedrock Converse through the compiled engine: a shipped Responses Group
//! rebound to the reviewed Converse row in an invented region, with an
//! invented key pair, SigV4 for `bedrock`, and AWS event-stream bodies encoded
//! here. Every response is synthetic and nothing leaves the process.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const ORIGIN: &str = "https://bedrock-runtime.us-east-1.amazonaws.com";
const MODEL: &str = "fixture.converse-model-v1:0";
const ENCODED_MODEL: &str = "fixture.converse-model-v1%3A0";
const SECRET: &str = "fixture-secret-access-value";

type Reply = Box<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>;
type Edit = Box<dyn FnOnce(&mut Value)>;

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

/// The reviewed row's deployment shape, for the given wire facts.
fn rebind(deployment: &mut Value, named_tool_choice: &str) {
    let row = crate::bedrock_converse::row();
    deployment["providerId"] = row["providerId"].clone();
    deployment["providerApiId"] = row["providerApiId"].clone();
    deployment["providerTenantId"] = row["providerTenantId"].clone();
    deployment["trustedImplementationId"] = json!(crate::bedrock_converse::IMPLEMENTATION);
    deployment["providerApiOrigin"] = row["origin"].clone();
    deployment["slots"] = row["slots"].clone();
    deployment["slotResolverRefs"] = row["slotResolverRefs"].clone();
    deployment["credentialResolverRef"] =
        json!({"kind": "environment", "reference": crate::bedrock_converse::CREDENTIAL});
    deployment["nativeTransport"] = row["nativeTransport"].clone();
    deployment["upstreamModelId"] = json!(MODEL);
    deployment.as_object_mut().unwrap().remove("wireModelId");
    deployment
        .as_object_mut()
        .unwrap()
        .remove("modelPathSegments");
    deployment["native"] = json!({"adapterId": crate::bedrock_converse::IMPLEMENTATION, "converseWire": {"namedToolChoice": named_tool_choice, "toolResultStatus": "accepted"}});
    let operation = &mut deployment["operations"][0];
    operation["providerDialectId"] = json!("bedrock.converse");
    operation["continuationDomainId"] = json!("bedrock.converse.conversation");
    operation["authProfileId"] = json!("amazon-bedrock.converse.aws-sigv4");
    operation["authProfile"] = crate::bedrock_converse::auth_profile();
}

/// An engine serving one Responses Group from a Converse deployment; `edit`
/// changes the deployment after it is rebound to the row.
fn engine_with(edit: impl FnOnce(&mut Value), reply: Reply) -> (CompiledEngine, Arc<Recorded>) {
    engine_with_credentials(
        &[
            ("AWS_BEDROCK_SECRET_ACCESS_KEY", SECRET),
            ("AWS_BEDROCK_ACCESS_KEY_ID", "AKIDEXAMPLE"),
            ("AWS_BEDROCK_REGION", "us-east-1"),
        ],
        edit,
        reply,
    )
}

/// As `engine_with`, reading only the given invented credentials.
fn engine_with_credentials(
    values: &[(&str, &str)],
    edit: impl FnOnce(&mut Value),
    reply: Reply,
) -> (CompiledEngine, Arc<Recorded>) {
    // A Responses Group that already admits signed and redacted reasoning on
    // canonical history, as Converse's does.
    let signed = ["reasoning.signed-state", "reasoning.redacted-state"];
    engine_for("openai.responses", &signed, values, edit, reply)
}

/// As `engine_with_credentials`, for a cross-dialect Group on `client` with these capabilities.
fn engine_for(
    client: &str,
    capabilities: &[&str],
    values: &[(&str, &str)],
    edit: impl FnOnce(&mut Value),
    reply: Reply,
) -> (CompiledEngine, Arc<Recorded>) {
    let recorded = Arc::new(Recorded {
        sent: Mutex::new(Vec::new()),
        reply,
    });
    let values: std::collections::BTreeMap<String, String> = values
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| values.get(name).cloned())),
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
                && group["clientDialectId"] == client
                && group["operations"][0]["providerDialectId"] != client
                && group["continuationPolicyId"] == "canonical-history"
                && capabilities.iter().all(|capability| {
                    group["capabilities"]
                        .as_array()
                        .unwrap()
                        .contains(&json!(capability))
                })
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| deployment.get("slots").is_none())
        })
        .unwrap();
    group["publicModelId"] = json!("fixture-converse");
    group["operations"][0]["providerDialectId"] = json!("bedrock.converse");
    group["operations"][0]["continuationDomainId"] = json!("bedrock.converse.conversation");
    let id = group["deploymentIds"][0].clone();
    let deployment = compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap();
    rebind(deployment, "absent");
    edit(deployment);
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let fixture = catalogue.with_compiled(compiled).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    (engine, recorded)
}

fn engine(reply: Reply) -> (CompiledEngine, Arc<Recorded>) {
    engine_with(|_| {}, reply)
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

fn event(kind: &str, payload: &Value) -> Vec<u8> {
    frame(
        &[(":event-type", kind), (":message-type", "event")],
        payload.to_string().as_bytes(),
    )
}

fn native() -> Value {
    json!({
        "output": {"message": {"role": "assistant", "content": [
            {"reasoningContent": {"reasoningText": {"text": "Think.", "signature": "fixture-signature"}}},
            {"text": "ready"}
        ]}},
        "stopReason": "end_turn",
        "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
        "metrics": {"latencyMs": 1}
    })
}

fn events() -> Vec<Vec<u8>> {
    vec![
        event("messageStart", &json!({"role": "assistant"})),
        event(
            "contentBlockDelta",
            &json!({"contentBlockIndex": 0, "delta": {"text": "rea"}}),
        ),
        event(
            "contentBlockDelta",
            &json!({"contentBlockIndex": 0, "delta": {"text": "dy"}}),
        ),
        event("contentBlockStop", &json!({"contentBlockIndex": 0})),
        event("messageStop", &json!({"stopReason": "end_turn"})),
        event(
            "metadata",
            &json!({"usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5}, "metrics": {"latencyMs": 1}}),
        ),
    ]
}

fn reply(stream: Vec<Vec<u8>>) -> Reply {
    Box::new(move |request| {
        if request.url.ends_with("/converse-stream") {
            HttpResponse::bytes(200, stream.concat())
        } else {
            HttpResponse::bytes(200, native().to_string())
        }
    })
}

fn request() -> CanonicalResponseRequest {
    let mut request = CanonicalResponseRequest::new("fixture-converse", "hello");
    request.max_output_tokens = tokedex_core::ir::Presence::Value(2048.into());
    request
}

fn canonical(value: Value) -> CanonicalResponseRequest {
    let mut value = value;
    value["model"] = json!("fixture-converse");
    CanonicalResponseRequest::from_value(value).unwrap()
}

async fn streamed(engine: &CompiledEngine) -> (String, Option<RouterError>) {
    let mut stream = engine.stream(request(), CallOptions::default(), false);
    let mut text = String::new();
    while let Some(event) = stream.next().await {
        match event {
            Ok(event) => text.push_str(&format!("{event:?}")),
            Err(error) => return (text, Some(error.into_router())),
        }
    }
    (text, None)
}

#[tokio::test]
async fn converse_puts_the_model_in_the_path_and_signs_for_bedrock() {
    let (engine, recorded) = engine(reply(events()));
    let response = engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let response = serde_json::to_value(response).unwrap();
    assert_eq!(response["output"][1]["content"][0]["text"], "ready");
    assert_eq!(
        response["output"][0]["providerState"],
        json!([{"type": "bedrock.reasoning", "signature": "fixture-signature"}])
    );
    let (text, error) = streamed(&engine).await;
    assert!(error.is_none(), "{error:?}");
    assert!(text.contains("rea") && text.contains("dy"), "{text}");
    let sent = recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(
        sent[0].url,
        format!("{ORIGIN}/model/{ENCODED_MODEL}/converse")
    );
    assert_eq!(
        sent[1].url,
        format!("{ORIGIN}/model/{ENCODED_MODEL}/converse-stream")
    );
    for request in sent.iter() {
        assert_eq!(
            request.body["messages"],
            json!([{"role": "user", "content": [{"text": "hello"}]}])
        );
        assert_eq!(request.body["inferenceConfig"]["maxTokens"], 2048);
        assert!(request.body.get("model").is_none() && request.body.get("stream").is_none());
        assert!(!request.headers.contains_key("x-api-key"));
        assert!(
            request.headers["authorization"].starts_with(
                "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20231114/us-east-1/bedrock/aws4_request, "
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
    assert_eq!(sent[0].headers["accept"], "application/json");
    assert_eq!(
        sent[1].headers["accept"],
        "application/vnd.amazon.eventstream"
    );
}

#[tokio::test]
async fn a_bedrock_api_key_is_sent_as_a_bearer_token_without_the_key_pair_and_neither_sends_nothing()
 {
    // Invented values; AWS's own variable is set too, and is never read.
    let (engine, recorded) = engine_with_credentials(
        &[
            ("AWS_BEDROCK_API_KEY", "fixture-bedrock-api-key"),
            ("AWS_BEARER_TOKEN_BEDROCK", "ambient-bedrock-api-key"),
            ("AWS_BEDROCK_REGION", "us-east-1"),
        ],
        |_| {},
        reply(events()),
    );
    engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let (_, error) = streamed(&engine).await;
    assert!(error.is_none(), "{error:?}");
    for request in recorded.sent.lock().unwrap().iter() {
        assert_eq!(
            request.headers["authorization"],
            "Bearer fixture-bedrock-api-key"
        );
        assert!(
            request
                .headers
                .keys()
                .all(|name| !name.starts_with("x-amz-"))
        );
    }
    // Both set: the key pair signs.
    let (engine, recorded) = engine_with_credentials(
        &[
            ("AWS_BEDROCK_SECRET_ACCESS_KEY", SECRET),
            ("AWS_BEDROCK_ACCESS_KEY_ID", "AKIDEXAMPLE"),
            ("AWS_BEDROCK_API_KEY", "fixture-bedrock-api-key"),
            ("AWS_BEDROCK_REGION", "us-east-1"),
        ],
        |_| {},
        reply(events()),
    );
    engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    assert!(
        recorded.sent.lock().unwrap()[0].headers["authorization"]
            .starts_with("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    );
    // Neither: refused, and nothing is sent.
    let (engine, recorded) = engine_with_credentials(
        &[
            ("AWS_BEARER_TOKEN_BEDROCK", "ambient-bedrock-api-key"),
            ("AWS_BEDROCK_REGION", "us-east-1"),
        ],
        |_| {},
        reply(events()),
    );
    assert!(
        engine
            .respond(request(), CallOptions::default(), false)
            .await
            .is_err()
    );
    assert!(recorded.sent.lock().unwrap().is_empty());
    // A key id without its secret is an incomplete pair: the API key is sent.
    let (engine, recorded) = engine_with_credentials(
        &[
            ("AWS_BEDROCK_ACCESS_KEY_ID", "AKIDEXAMPLE"),
            ("AWS_BEDROCK_API_KEY", "fixture-bedrock-api-key"),
            ("AWS_BEDROCK_REGION", "us-east-1"),
        ],
        |_| {},
        reply(events()),
    );
    engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].headers["authorization"],
        "Bearer fixture-bedrock-api-key"
    );
}

#[tokio::test]
async fn signed_reasoning_replays_on_its_own_route_and_foreign_reasoning_is_refused_before_sending()
{
    let (engine, recorded) = engine(reply(events()));
    let replay = canonical(json!({"input": [
        {"type": "message", "role": "user", "content": "hello"},
        {"type": "reasoning", "id": "rs_fixture", "assistantMessageId": "turn", "content": [{"type": "reasoning_text", "text": "Think."}], "summary": [], "providerState": [{"type": "bedrock.reasoning", "signature": "fixture-signature"}]},
        {"type": "message", "role": "assistant", "assistantMessageId": "turn", "content": [{"type": "output_text", "text": "ready", "annotations": []}]},
        {"type": "message", "role": "user", "content": "again"}
    ]}));
    engine
        .respond(replay, CallOptions::default(), false)
        .await
        .unwrap();
    {
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(
            sent[0].body["messages"][1],
            json!({"role": "assistant", "content": [
                {"reasoningContent": {"reasoningText": {"text": "Think.", "signature": "fixture-signature"}}},
                {"text": "ready"}
            ]})
        );
    }
    for state in [
        json!({"type": "anthropic.thinking", "signature": "foreign"}),
        json!({"type": "anthropic.redacted_thinking", "data": "foreign"}),
        json!({"type": "openai.reasoning", "itemId": "rs_foreign", "encryptedContent": "foreign"}),
    ] {
        let foreign = canonical(json!({"fidelity": "strict", "input": [
            {"type": "message", "role": "user", "content": "hello"},
            {"type": "reasoning", "id": "rs_foreign", "assistantMessageId": "turn", "content": [], "summary": [], "providerState": [state]},
            {"type": "message", "role": "assistant", "assistantMessageId": "turn", "content": [{"type": "output_text", "text": "ready", "annotations": []}]},
            {"type": "message", "role": "user", "content": "again"}
        ]}));
        let error = engine
            .respond(foreign, CallOptions::default(), false)
            .await
            .unwrap_err();
        assert!(
            format!("{error:?}").contains(tokedex_codecs::bedrock_converse::FOREIGN_REASONING_CODE),
            "{state}: {error:?}"
        );
    }
    assert_eq!(recorded.sent.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_named_tool_choice_and_an_unsupported_control_follow_the_reviewed_wire() {
    let tools = json!([{"type": "function", "name": "lookup", "parameters": {"type": "object", "properties": {}}}]);
    let named = || {
        canonical(
            json!({"input": "hi", "tools": tools, "toolChoice": {"type": "function", "name": "lookup"}}),
        )
    };
    let (engine, recorded) = engine(reply(events()));
    assert!(
        engine
            .respond(named(), CallOptions::default(), false)
            .await
            .is_err()
    );
    let seeded = canonical(json!({"input": "hi", "seed": 7}));
    let error = engine
        .respond(seeded, CallOptions::default(), false)
        .await
        .unwrap_err();
    assert!(format!("{error:?}").contains("$.seed"), "{error:?}");
    assert!(recorded.sent.lock().unwrap().is_empty());
    let (engine, recorded) = engine_with(
        |deployment| {
            deployment["native"]["converseWire"]["namedToolChoice"] = json!("accepted");
        },
        reply(events()),
    );
    engine
        .respond(named(), CallOptions::default(), false)
        .await
        .unwrap();
    assert_eq!(
        recorded.sent.lock().unwrap()[0].body["toolConfig"]["toolChoice"],
        json!({"tool": {"name": "lookup"}})
    );
}

fn subkind(error: &RouterError) -> Option<ProviderErrorSubkind> {
    match error {
        RouterError::Provider { subkind, .. } => Some(*subkind),
        _ => None,
    }
}

#[tokio::test]
async fn a_stream_exception_fails_the_stream_with_its_classified_error() {
    for (kind, expected) in [
        ("throttlingException", ProviderErrorSubkind::RateLimit),
        (
            "serviceUnavailableException",
            ProviderErrorSubkind::ServiceUnavailable,
        ),
        ("validationException", ProviderErrorSubkind::BadRequest),
        (
            "fixtureUnlistedException",
            ProviderErrorSubkind::ServerError,
        ),
    ] {
        let exception = frame(
            &[(":exception-type", kind), (":message-type", "exception")],
            br#"{"message":"fixture exception text"}"#,
        );
        let (engine, _) = engine(reply(vec![events()[0].clone(), exception]));
        let (_, error) = streamed(&engine).await;
        let error = error.expect(kind);
        assert_eq!(subkind(&error), Some(expected), "{kind}: {error:?}");
        assert!(!format!("{error:?}").contains("fixture exception text"));
    }
}

#[tokio::test]
async fn a_malformed_or_unfinished_event_stream_is_an_invalid_response() {
    let frames = events();
    let mut corrupt = frames.clone();
    let last = corrupt[1].len() - 1;
    corrupt[1][last] ^= 1;
    let cases = [
        ("corrupt", corrupt),
        (
            "truncated",
            vec![frames.concat()[..frames.concat().len() - 3].to_vec()],
        ),
        ("no metadata", frames[..frames.len() - 1].to_vec()),
        (
            "not json",
            vec![
                frames[0].clone(),
                frame(
                    &[(":event-type", "messageStop"), (":message-type", "event")],
                    b"not json",
                ),
            ],
        ),
        (
            "no message type",
            vec![frames[0].clone(), frame(&[], b"{}")],
        ),
    ];
    for (name, stream) in cases {
        let (engine, _) = engine(reply(stream));
        let (_, error) = streamed(&engine).await;
        let error = error.unwrap_or_else(|| panic!("{name} was accepted"));
        assert!(
            format!("{error:?}").contains("invalid_response: true")
                || matches!(error, RouterError::Network { .. }),
            "{name}: {error:?}"
        );
    }
    // A well-formed unknown event is skipped.
    let mut unknown = frames.clone();
    unknown.insert(1, event("fixtureFutureEvent", &json!({})));
    let (engine, _) = engine(reply(unknown));
    assert!(streamed(&engine).await.1.is_none());
}

#[tokio::test]
async fn http_errors_classify_as_restjson1_with_context_overflow_and_credential_faults() {
    for (status, kind, message, expected, fault) in [
        (
            400,
            "ValidationException",
            "Input is too long for requested model.",
            ProviderErrorSubkind::ContextWindowExceeded,
            false,
        ),
        (
            400,
            "com.amazonaws.bedrockruntime#ValidationException:http://internal",
            "prompt is too long",
            ProviderErrorSubkind::ContextWindowExceeded,
            false,
        ),
        (
            400,
            "ValidationException",
            "The provided model identifier is invalid.",
            ProviderErrorSubkind::BadRequest,
            false,
        ),
        (
            401,
            "UnrecognizedClientException",
            "invalid token",
            ProviderErrorSubkind::Authentication,
            true,
        ),
        (
            403,
            "AccessDeniedException",
            "denied",
            ProviderErrorSubkind::PermissionDenied,
            false,
        ),
        (
            429,
            "ThrottlingException",
            "slow down",
            ProviderErrorSubkind::RateLimit,
            false,
        ),
        (
            503,
            "ServiceUnavailableException",
            "unavailable",
            ProviderErrorSubkind::ServiceUnavailable,
            false,
        ),
        (307, "", "moved", ProviderErrorSubkind::ServerError, false),
    ] {
        let (engine, _) = engine(Box::new(move |_| {
            let mut response = HttpResponse::bytes(status, json!({"message": message}).to_string());
            if !kind.is_empty() {
                response
                    .headers
                    .insert("x-amzn-errortype".into(), kind.into());
            }
            response.headers.insert("retry-after".into(), "2".into());
            response
        }));
        let error = engine
            .respond(request(), CallOptions::default(), false)
            .await
            .unwrap_err()
            .into_router();
        let RouterError::Provider {
            subkind,
            credential_fault,
            ..
        } = &error
        else {
            panic!("{status}: {error:?}");
        };
        assert_eq!(
            (*subkind, *credential_fault),
            (expected, fault),
            "{status} {kind}"
        );
    }
}

#[tokio::test]
async fn a_converse_deployment_outside_its_reviewed_row_is_never_served() {
    let edits: Vec<(&str, Edit)> = vec![
        (
            "another origin",
            Box::new(|d| {
                d["providerApiOrigin"] = json!("https://bedrock-runtime.{region}.example.com")
            }),
        ),
        (
            "a wider slot grammar",
            Box::new(|d| d["slots"]["region"]["pattern"] = json!("^.*$")),
        ),
        (
            "another transport",
            Box::new(|d| d["nativeTransport"]["requestPath"] = json!("/model/{model}/invoke")),
        ),
        (
            "no wire record",
            Box::new(|d| {
                d.as_object_mut().unwrap().remove("native");
            }),
        ),
        (
            "an invalid wire record",
            Box::new(|d| d["native"]["converseWire"]["namedToolChoice"] = json!(true)),
        ),
        (
            "an extra wire fact",
            Box::new(|d| d["native"]["converseWire"]["extra"] = json!("accepted")),
        ),
        (
            "an api key",
            Box::new(|d| {
                d["operations"][0]["authProfile"] =
                    json!({"type": "api-key", "header": "x-api-key"})
            }),
        ),
        (
            "another signing service",
            Box::new(|d| d["operations"][0]["authProfile"]["service"] = json!("bedrock-mantle")),
        ),
        (
            "another credential",
            Box::new(|d| d["credentialResolverRef"]["reference"] = json!("FIXTURE_OTHER_SECRET")),
        ),
        (
            "another implementation",
            Box::new(|d| d["trustedImplementationId"] = json!("anthropic.bedrock")),
        ),
    ];
    for (name, edit) in edits {
        let (engine, recorded) = engine_with(edit, reply(events()));
        assert!(
            engine
                .respond(request(), CallOptions::default(), false)
                .await
                .is_err(),
            "{name}"
        );
        assert!(recorded.sent.lock().unwrap().is_empty(), "{name}");
    }
}

#[test]
fn installed_catalogue_validation_pins_the_row_and_the_responses_lane() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    assert!(crate::bedrock_converse::assert_converse_bindings(catalogue).is_ok());
    let mut compiled = catalogue.compiled().clone();
    let deployment = compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment.get("slots").is_none())
        .unwrap();
    rebind(deployment, "absent");
    deployment["providerApiOrigin"] = json!("https://bedrock-runtime.{region}.example.com");
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let outside = catalogue.with_compiled(compiled).unwrap();
    assert!(crate::bedrock_converse::assert_converse_bindings(&outside).is_err());
    let lane = |client: &str, provider: &str, capabilities: Value| {
        crate::catalogue::signed_state_lane(Some(client), Some(provider), &capabilities)
    };
    let unsigned = json!(["conversation.history", "tools.function-roundtrip"]);
    for signed in [
        "reasoning.signed-state",
        "reasoning.redacted-state",
        "continuation.signed-tool-state",
    ] {
        assert!(lane(
            "openai.responses",
            "bedrock.converse",
            json!([signed])
        ));
        for client in ["openai.chat-completions", "anthropic.messages"] {
            assert!(
                !lane(client, "bedrock.converse", json!([signed])),
                "{client} {signed}"
            );
        }
    }
    for client in [
        "openai.responses",
        "openai.chat-completions",
        "anthropic.messages",
    ] {
        assert!(
            lane(client, "bedrock.converse", unsigned.clone()),
            "{client}"
        );
        // A Group that says nothing about what it admits is read as signed.
        assert_eq!(
            lane(client, "bedrock.converse", Value::Null),
            client == "openai.responses",
            "{client}"
        );
    }
    assert!(!lane(
        "google.generate-content",
        "bedrock.converse",
        unsigned
    ));
    assert!(lane(
        "anthropic.messages",
        "anthropic.messages",
        json!(["reasoning.signed-state"])
    ));
}

/// A failed Converse body that counts the bytes pulled from it and can stall after them.
fn failed_body(
    status: u16,
    chunks: usize,
    stall: bool,
    pulled: Arc<std::sync::atomic::AtomicUsize>,
) -> Reply {
    Box::new(move |_| {
        let pulled = pulled.clone();
        let head = futures::stream::once(async {
            Ok(bytes::Bytes::from_static(
                b"{\"message\":\"ValidationException: ",
            ))
        });
        let middle = futures::stream::iter(0..chunks).map(move |_| {
            pulled.fetch_add(1024, std::sync::atomic::Ordering::SeqCst);
            Ok(bytes::Bytes::from(vec![b'x'; 1024]))
        });
        let tail: tokedex_core::transport::HttpBody = if stall {
            Box::pin(futures::stream::pending())
        } else {
            Box::pin(futures::stream::once(async {
                Ok(bytes::Bytes::from_static(b"\"}"))
            }))
        };
        HttpResponse {
            status,
            headers: Default::default(),
            body: Box::pin(head.chain(middle).chain(tail)),
        }
    })
}

fn upstream(error: &RouterError) -> bool {
    matches!(
        error,
        RouterError::Provider {
            upstream: Some(_),
            ..
        }
    )
}

#[tokio::test]
async fn a_failed_body_is_read_only_to_its_preview_limit_and_loses_its_preview() {
    for stream in [false, true] {
        let pulled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (engine, _) = engine(failed_body(400, 64, false, pulled.clone()));
        let error = if stream {
            streamed(&engine).await.1.unwrap()
        } else {
            engine
                .respond(request(), CallOptions::default(), false)
                .await
                .unwrap_err()
                .into_router()
        };
        assert_eq!(
            subkind(&error),
            Some(ProviderErrorSubkind::BadRequest),
            "{stream}"
        );
        assert!(!upstream(&error), "stream={stream}: {error:?}");
        assert!(
            pulled.load(std::sync::atomic::Ordering::SeqCst) <= 8 * 1024 + 1024,
            "stream={stream}"
        );
    }
}

#[tokio::test]
async fn a_stalled_failed_body_is_classified_at_its_read_deadline() {
    for stream in [false, true] {
        let pulled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (engine, _) = engine(failed_body(503, 1, true, pulled));
        let error = if stream {
            streamed(&engine).await.1.unwrap()
        } else {
            engine
                .respond(request(), CallOptions::default(), false)
                .await
                .unwrap_err()
                .into_router()
        };
        assert_eq!(
            subkind(&error),
            Some(ProviderErrorSubkind::ServiceUnavailable)
        );
        assert!(!upstream(&error), "stream={stream}: {error:?}");
    }
}

#[tokio::test]
async fn a_whole_small_failed_body_keeps_its_scrubbed_preview() {
    let (engine, _) = engine(Box::new(|_| {
        HttpResponse::bytes(400, r#"{"message":"fixture validation text"}"#)
    }));
    let error = engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap_err()
        .into_router();
    assert!(upstream(&error), "{error:?}");
}

#[tokio::test]
async fn a_buffered_chat_reply_keeps_text_after_a_converse_tool_call_and_reports_the_move() {
    let credentials = [
        ("AWS_BEDROCK_SECRET_ACCESS_KEY", SECRET),
        ("AWS_BEDROCK_ACCESS_KEY_ID", "AKIDEXAMPLE"),
        ("AWS_BEDROCK_REGION", "us-east-1"),
    ];
    let mut body = native();
    body["output"]["message"]["content"] = json!([
        {"text": "Looking it up. "},
        {"toolUse": {"toolUseId": "call_fixture", "name": "lookup", "input": {}}},
        {"text": "One moment."}
    ]);
    body["stopReason"] = json!("tool_use");
    let (engine, _) = engine_for(
        "openai.chat-completions",
        &["tools.function-roundtrip"],
        &credentials,
        |_| {},
        Box::new(move |_| HttpResponse::bytes(200, body.to_string())),
    );
    for fidelity in ["best_effort", "strict"] {
        let request = canonical(json!({
            "input": "Use lookup", "maxOutputTokens": 64, "fidelity": fidelity,
            "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object", "properties": {}}}]
        }));
        let options = CallOptions {
            client_dialect: Some("openai.chat-completions".into()),
            ..Default::default()
        };
        let (response, report) = engine
            .respond_with_fidelity(request, options, false)
            .await
            .unwrap();
        let reply = tokedex_codecs::public_wire::encode_chat_response(&response, MODEL);
        let moved = report
            .degradations
            .iter()
            .any(|loss| loss.code == "provider.degradation.chat.block_order_changed");
        assert_eq!(moved, fidelity == "best_effort");
        if moved {
            let choice = &json!(reply.unwrap())["choices"][0];
            assert_eq!(choice["message"]["content"], "Looking it up. One moment.");
            assert_eq!(choice["message"]["tool_calls"][0]["id"], "call_fixture");
            assert_eq!(choice["finish_reason"], "tool_calls");
        } else {
            assert!(matches!(reply, Err(RouterError::FidelityError(_))));
        }
    }
}
