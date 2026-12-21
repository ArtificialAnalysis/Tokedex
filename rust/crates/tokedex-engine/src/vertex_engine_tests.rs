//! Gemini, Claude and partner models on Vertex AI: a shipped Gemini
//! deployment, a shipped Messages deployment and a shipped Chat deployment
//! rebound to the three Vertex rows (the TypeScript
//! reference is provider-configuration `vertex-hosts.ts`), on an invented
//! project, with the disposable OAuth fixture key. The token endpoint and the
//! provider are local stubs; nothing leaves the process. Claude on Vertex
//! shares the Anthropic Messages continuation domain with the Anthropic API,
//! Bedrock and Azure, which accept each other's signed thinking, so its signed
//! state is sent as the client holds it. Gemini's signatures are
//! sent as the client holds them, and a Group serving Gemini on Vertex beside
//! the Gemini API retries a signature one host refuses on the other.
use crate::config::{CallOptions, CustomModel, CustomProtocol, EngineOptions};
use crate::engine::CompiledEngine;
use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const REGIONAL: &str =
    "https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}";
const BASE: &str = "https://north-east1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/north-east1";
const MODEL: &str = "fixture-vertex";

#[derive(Clone, Copy)]
enum Family {
    Gemini,
    Claude,
    /// A partner model on Vertex's OpenAI endpoint.
    Chat,
}

impl Family {
    fn dialect(self) -> &'static str {
        match self {
            Self::Gemini => "google.generate-content",
            Self::Claude => "anthropic.messages",
            Self::Chat => "openai.chat-completions",
        }
    }
    fn implementation(self) -> &'static str {
        match self {
            Self::Gemini => "google.vertex",
            Self::Claude => "anthropic.vertex",
            Self::Chat => "openai-compatible.vertex",
        }
    }
    /// The provider whose own Group the Claude row stands in for: a Messages
    /// host serving another maker's model binds none of Claude's signed state.
    fn maker(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("anthropic"),
            Self::Gemini | Self::Chat => None,
        }
    }
    fn upstream(self) -> &'static str {
        match self {
            Self::Gemini => "fixture-gemini",
            Self::Claude => "fixture-claude@20260101",
            Self::Chat => "fixture-publisher/fixture-partner-maas",
        }
    }
    fn transport(self) -> Value {
        match self {
            Self::Gemini => json!({
                "basePath": "",
                "requestPath": "/publishers/google/models/{model}:generateContent",
                "streamPath": "/publishers/google/models/{model}:streamGenerateContent?alt=sse",
            }),
            Self::Claude => json!({
                "basePath": "",
                "requestPath": "/publishers/anthropic/models/{model}:rawPredict",
                "streamPath": "/publishers/anthropic/models/{model}:streamRawPredict",
                "messagesEnvelope": {"model": "path", "anthropicVersion": "vertex-2023-10-16"},
            }),
            Self::Chat => json!({
                "basePath": "",
                "requestPath": "/endpoints/openapi/chat/completions",
            }),
        }
    }
    fn path(self) -> &'static str {
        match self {
            Self::Gemini => "/publishers/google/models/fixture-gemini:generateContent",
            Self::Claude => "/publishers/anthropic/models/fixture-claude%4020260101:rawPredict",
            Self::Chat => "/endpoints/openapi/chat/completions",
        }
    }
    fn reply(self) -> Value {
        match self {
            Self::Gemini => json!({
                "candidates": [{"content": {"role": "model", "parts": [{"text": "ready"}]}, "finishReason": "STOP", "index": 0}],
                "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
            }),
            Self::Claude => json!({
                "id": "msg_fixture", "type": "message", "role": "assistant", "model": "fixture-upstream",
                "content": [{"type": "text", "text": "ready"}], "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }),
            // As the probe found Vertex's OpenAI endpoint answering: reasoning in
            // reasoning_content, and no reasoning token count.
            Self::Chat => json!({
                "id": "chatcmpl-fixture", "object": "chat.completion", "created": 0, "model": "fixture-upstream",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ready", "reasoning_content": "Thinking it over."}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
            }),
        }
    }
}

#[derive(Default)]
struct Recorded {
    exchanges: Mutex<Vec<HttpRequest>>,
    sent: Mutex<Vec<HttpRequest>>,
    reply: Mutex<Value>,
    /// A host fragment answered with Google's HTTP 400 INVALID_ARGUMENT and this message.
    refusal: Mutex<Option<(&'static str, &'static str)>>,
}

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if request.url == TOKEN_ENDPOINT || request.url == "https://sts.googleapis.com/v1/token" {
            self.exchanges.lock().unwrap().push(request);
            return Ok(HttpResponse::bytes(
                200,
                json!({"access_token": "fixture-vertex-token", "expires_in": 3600, "token_type": "Bearer"})
                    .to_string(),
            ));
        }
        let refusal = self
            .refusal
            .lock()
            .unwrap()
            .filter(|(host, _)| request.url.contains(host));
        self.sent.lock().unwrap().push(request);
        if let Some((_, message)) = refusal {
            return Ok(HttpResponse::bytes(
                400,
                json!({"error": {"code": 400, "message": message, "status": "INVALID_ARGUMENT"}})
                    .to_string(),
            ));
        }
        Ok(HttpResponse::bytes(
            200,
            self.reply.lock().unwrap().to_string(),
        ))
    }
}

fn material() -> String {
    let der = include_bytes!("../tests/fixtures/oauth-test-key.der");
    json!({
        "type": "service_account",
        "client_email": "fixture@fixture-project.iam.example.invalid",
        "private_key_id": "fixture-key",
        "private_key": format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----",
            base64::engine::general_purpose::STANDARD.encode(der)
        ),
        "token_uri": "https://untrusted.example.invalid/token",
    })
    .to_string()
}

fn reseal(facts: &mut Value, runtime: &Value) {
    facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-catalogue-runtime.v1",
        runtime
    ));
    facts["revision"] = json!(tokedex_catalogue::content_digest(
        "sdk-provider-facts.v1/revision",
        &facts["revisionInputs"]
    ));
    facts.as_object_mut().unwrap().remove("contentDigest");
    facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "sdk-provider-facts.v1/content",
        facts
    ));
}

/// An engine whose one public model is a shipped deployment rebound to `family`'s Vertex row.
fn engine(family: Family) -> (CompiledEngine, Arc<Recorded>) {
    engine_with(family, &|_, _| {})
}

/// `change` edits the rebound compiled document (given the Vertex deployment's id) before it is sealed.
fn engine_with(
    family: Family,
    change: &dyn Fn(&mut Value, &str),
) -> (CompiledEngine, Arc<Recorded>) {
    engine_reading(family, change, None, Arc::default(), false)
}

/// As `engine_with`, with `unset` read as absent and every name read recorded in `reads`.
fn engine_reading(
    family: Family,
    change: &dyn Fn(&mut Value, &str),
    unset: Option<&'static str>,
    reads: Arc<Mutex<Vec<String>>>,
    federated: bool,
) -> (CompiledEngine, Arc<Recorded>) {
    let recorded = Arc::new(Recorded {
        reply: Mutex::new(family.reply()),
        ..Default::default()
    });
    let key = material();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| {
            reads.lock().unwrap().push(name.to_owned());
            if Some(name) == unset {
                return None;
            }
            match name {
                "VERTEX_WORKLOAD_IDENTITY" if federated => Some(json!({"source":"pod","projectNumber":"12345","poolId":"pool","providerId":"issuer"}).to_string()),
                "VERTEX_SERVICE_ACCOUNT_JSON" if federated => panic!("unexpected key read"),
                "VERTEX_SERVICE_ACCOUNT_JSON" => Some(key.clone()),
                "VERTEX_LOCATION" => Some("north-east1".into()),
                "VERTEX_PROJECT" => Some("fixture-project".into()),
                "GEMINI_API_KEY" => Some("fixture-gemini-api-key".into()),
                _ => None,
            }
        })),
        identity_sources: federated.then(|| std::collections::BTreeMap::from([("pod".into(), crate::config::IdentitySource {
            binding: "VERTEX_WORKLOAD_IDENTITY".into(),
            read: Arc::new(|| Box::pin(async { Some("fixture".to_owned()) })),
        })])),
        transport: Some(recorded.clone()),
        now: Some(Arc::new(|| 1_700_000_000_000)),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let mut runtime = catalogue.runtime().clone();
    let mut compiled = runtime["compiled"].take();
    let group = compiled["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == family.dialect()
                && group["operations"][0]["providerDialectId"] == family.dialect()
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| {
                        deployment.get("slots").is_none()
                            && family
                                .maker()
                                .is_none_or(|maker| deployment["providerId"] == maker)
                    })
        })
        .unwrap();
    group["publicModelId"] = json!(MODEL);
    let id = group["deploymentIds"][0].clone();
    let deployment = compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap();
    for (field, value) in [
        ("providerId", json!("vertex")),
        ("providerTenantId", json!("vertex-default")),
        (
            "providerApiId",
            json!(format!("vertex.{}", family.implementation())),
        ),
        ("trustedImplementationId", json!(family.implementation())),
        ("providerApiOrigin", json!(REGIONAL)),
        (
            "slots",
            json!({
                "location": {"kind": "host-label", "pattern": "^[a-z]+-[a-z]+[0-9]+$"},
                "project": {"kind": "path-segment", "pattern": "^[a-z][a-z0-9-]{4,28}[a-z0-9]$"},
            }),
        ),
        (
            "slotResolverRefs",
            json!({
                "location": {"kind": "environment", "reference": "VERTEX_LOCATION"},
                "project": {"kind": "environment", "reference": "VERTEX_PROJECT"},
            }),
        ),
        ("nativeTransport", family.transport()),
        ("upstreamModelId", json!(family.upstream())),
        ("modelPathSegments", json!([family.upstream()])),
        (
            "credentialResolverRef",
            json!({"kind": "environment", "reference": "VERTEX_SERVICE_ACCOUNT_JSON"}),
        ),
    ] {
        deployment[field] = value;
    }
    deployment.as_object_mut().unwrap().remove("wireModelId");
    for operation in deployment["operations"].as_array_mut().unwrap() {
        operation["authProfileId"] = json!("vertex.service-account");
        operation["authProfile"] = json!({
            "type": "oauth2-jwt-bearer", "header": "authorization",
            "credentialFormat": "service-account-json.v1", "tokenEndpoint": TOKEN_ENDPOINT,
            "scope": "https://www.googleapis.com/auth/cloud-platform",
            "assertionLifetimeSeconds": 3600, "refreshSkewSeconds": 300, "exchangeTimeoutSeconds": 30,
        });
    }
    change(&mut compiled, id.as_str().unwrap());
    let origin = deployment_mut(&mut compiled, id.as_str().unwrap())["providerApiOrigin"].clone();
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    runtime["compiled"] = compiled;
    let mut facts = catalogue.facts().clone();
    facts["providerBindings"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "providerId": "vertex", "trustedImplementationId": family.implementation(),
            "origin": origin, "providerTenantId": "vertex-default",
            "credential": "VERTEX_SERVICE_ACCOUNT_JSON",
        }));
    reseal(&mut facts, &runtime);
    let fixture = tokedex_catalogue::Catalogue::parse(runtime, facts).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    (engine, recorded)
}

fn request(history: &[Value]) -> CanonicalResponseRequest {
    let mut input = vec![json!({"type": "message", "role": "user", "content": "Find it."})];
    input.extend(history.iter().cloned());
    input.push(json!({"type": "message", "role": "user", "content": "Again."}));
    CanonicalResponseRequest::from_value(
        json!({"model": MODEL, "maxOutputTokens": 64, "input": input}),
    )
    .unwrap()
}

fn message(content: Value) -> Value {
    json!({"type": "message", "id": "message_fixture", "assistantMessageId": "assistant_fixture", "role": "assistant", "content": [content]})
}

fn reasoning(content: Value, state: Value) -> Value {
    let mut item = json!({"type": "reasoning", "id": "reasoning_fixture", "assistantMessageId": "assistant_fixture", "summary": [], "content": content});
    if state.as_array().is_some_and(|state| !state.is_empty()) {
        item["providerState"] = state;
    }
    item
}

#[tokio::test]
async fn vertex_identity_replaces_the_service_account_key() {
    for family in [Family::Gemini, Family::Claude, Family::Chat] {
        for regional in [true, false] {
            let reads = Arc::default();
            let (engine, recorded) = engine_reading(
                family,
                &|compiled, id| {
                    if !regional {
                        let deployment = deployment_mut(compiled, id);
                        deployment["providerApiOrigin"] = json!(
                            "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global"
                        );
                        for key in ["slots", "slotResolverRefs"] {
                            deployment[key].as_object_mut().unwrap().remove("location");
                        }
                    }
                },
                None,
                Arc::clone(&reads),
                true,
            );
            engine
                .respond(request(&[]), CallOptions::default(), false)
                .await
                .unwrap();
            assert!(
                !reads
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|name| name == "VERTEX_SERVICE_ACCOUNT_JSON")
            );
            let posts = recorded.exchanges.lock().unwrap();
            assert_eq!(posts.len(), 1);
            assert_eq!(posts[0].url, "https://sts.googleapis.com/v1/token");
            let sent = recorded.sent.lock().unwrap();
            let base = if regional {
                BASE
            } else {
                "https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global"
            };
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0].url, format!("{base}{}", family.path()));
            assert_eq!(
                sent[0].headers["authorization"],
                "Bearer fixture-vertex-token"
            );
        }
    }
}

#[tokio::test]
async fn a_vertex_row_exchanges_a_token_and_sends_the_reviewed_wire() {
    for family in [Family::Gemini, Family::Claude, Family::Chat] {
        let (engine, recorded) = engine(family);
        let response = engine
            .respond(request(&[]), CallOptions::default(), false)
            .await
            .unwrap();
        assert_eq!(recorded.exchanges.lock().unwrap().len(), 1);
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].url, format!("{BASE}{}", family.path()));
        assert_eq!(
            sent[0].headers["authorization"],
            "Bearer fixture-vertex-token"
        );
        if matches!(family, Family::Chat) {
            assert_eq!(sent[0].body["model"], family.upstream());
            let output = serde_json::to_string(&response).unwrap();
            assert!(output.contains("Thinking it over."), "{output}");
            continue;
        }
        assert!(sent[0].body.get("model").is_none());
        if matches!(family, Family::Claude) {
            assert_eq!(sent[0].body["anthropic_version"], "vertex-2023-10-16");
            assert!(!sent[0].headers.contains_key("anthropic-version"));
        }
    }
}

#[tokio::test]
async fn a_hosted_vertex_model_uses_the_reviewed_account_and_the_declared_model_path() {
    for (family, protocol, suffix) in [
        (
            Family::Gemini,
            CustomProtocol::GoogleGenerateContent,
            "/publishers/google/models/team%2Fmodel%3Arevision:generateContent",
        ),
        (
            Family::Chat,
            CustomProtocol::ChatCompletions,
            "/endpoints/openapi/chat/completions",
        ),
    ] {
        let material = material();
        let recorded = Arc::new(Recorded {
            reply: Mutex::new(family.reply()),
            ..Default::default()
        });
        let engine = CompiledEngine::new(EngineOptions {
            credentials: Some(Arc::new(move |name| match name {
                "VERTEX_PROJECT" => Some("fixture-project".into()),
                "VERTEX_SERVICE_ACCOUNT_JSON" => Some(material.clone()),
                _ => None,
            })),
            transport: Some(recorded.clone()),
            custom_models: vec![
                CustomModel::on_provider(MODEL, "vertex", "team/model:revision")
                    .with_protocol(protocol),
            ],
            ..Default::default()
        })
        .unwrap();

        engine
            .respond(request(&[]), CallOptions::default(), false)
            .await
            .unwrap();
        assert_eq!(recorded.exchanges.lock().unwrap().len(), 1);
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0].url,
            format!(
                "https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global{suffix}"
            )
        );
        assert_eq!(
            sent[0].headers["authorization"],
            "Bearer fixture-vertex-token"
        );
        match family {
            Family::Gemini => assert!(sent[0].body.get("model").is_none()),
            Family::Chat => assert_eq!(sent[0].body["model"], "team/model:revision"),
            Family::Claude => unreachable!(),
        }
    }
}

#[tokio::test]
async fn gemini_signed_state_to_a_vertex_row_is_sent_verbatim() {
    let signature = |value: &str| json!([{"type": "google.thought_signature", "signature": value, "encoding": "base64"}]);
    let cases = [
        (
            "output text",
            "Zml4dHVyZS10ZXh0LXNpZw==",
            message(
                json!({"type": "output_text", "text": "Here it is.", "annotations": [], "providerState": signature("Zml4dHVyZS10ZXh0LXNpZw==")}),
            ),
        ),
        (
            "a thought",
            "Zml4dHVyZS10aG91Z2h0LXNpZw==",
            reasoning(
                json!([{"type": "reasoning_text", "text": "Thinking it over.", "providerState": signature("Zml4dHVyZS10aG91Z2h0LXNpZw==")}]),
                json!([]),
            ),
        ),
    ];
    for (label, value, item) in cases {
        let (engine, recorded) = engine(Family::Gemini);
        engine
            .respond(request(&[item]), CallOptions::default(), false)
            .await
            .expect(label);
        assert_eq!(recorded.exchanges.lock().unwrap().len(), 1, "{label}");
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1, "{label}");
        let signatures: Vec<&str> = sent[0].body["contents"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|content| content["parts"].as_array().unwrap().iter())
            .filter_map(|part| part.get("thoughtSignature").and_then(Value::as_str))
            .collect();
        assert_eq!(signatures, [value], "{label}");
    }
}

#[tokio::test]
async fn claude_signed_state_to_a_vertex_row_is_sent_verbatim() {
    let cases = [
        (
            "a thinking block",
            reasoning(
                json!([{"type": "reasoning_text", "text": "Look it up."}]),
                json!([{"type": "anthropic.thinking", "signature": "fixture-vertex-signature"}]),
            ),
            json!({"type": "thinking", "signature": "fixture-vertex-signature"}),
        ),
        (
            "a redacted_thinking block",
            reasoning(
                json!([]),
                json!([{"type": "anthropic.redacted_thinking", "data": "Zml4dHVyZS1yZWRhY3RlZA=="}]),
            ),
            json!({"type": "redacted_thinking", "data": "Zml4dHVyZS1yZWRhY3RlZA=="}),
        ),
    ];
    for (label, item, expected) in cases {
        let (engine, recorded) = engine(Family::Claude);
        engine
            .respond(request(&[item]), CallOptions::default(), false)
            .await
            .expect(label);
        assert_eq!(recorded.exchanges.lock().unwrap().len(), 1, "{label}");
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1, "{label}");
        let blocks: Vec<Value> = sent[0].body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|message| message["content"].as_array())
            .flatten()
            .filter(|block| {
                matches!(
                    block["type"].as_str(),
                    Some("thinking" | "redacted_thinking")
                )
            })
            .map(|block| {
                let fields = expected.as_object().unwrap();
                Value::Object(
                    fields
                        .keys()
                        .map(|key| (key.clone(), block[key].clone()))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(blocks, std::slice::from_ref(&expected), "{label}");
    }
}

#[tokio::test]
async fn the_same_history_without_signed_state_is_sent() {
    for family in [Family::Gemini, Family::Claude] {
        let (engine, recorded) = engine(family);
        engine
            .respond(
                request(&[message(
                    json!({"type": "output_text", "text": "Here it is.", "annotations": []}),
                )]),
                CallOptions::default(),
                false,
            )
            .await
            .unwrap();
        let sent = recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        let body = sent[0].body.to_string();
        assert!(!body.contains("thoughtSignature") && !body.contains("\"thinking\""));
    }
}

#[test]
fn a_vertex_row_keeps_its_reviewed_account() {
    use crate::vertex_hosts::vertex_account_unchanged;
    for family in [Family::Gemini, Family::Claude, Family::Chat] {
        let (engine, _) = engine(family);
        let installed = engine.inner.catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| deployment["trustedImplementationId"] == family.implementation())
            .unwrap()
            .clone();
        assert!(vertex_account_unchanged(&installed, &installed));
        for (field, value) in [
            ("providerTenantId", json!("vertex-fixture-other")),
            (
                "credentialResolverRef",
                json!({"kind": "environment", "reference": "VERTEX_FIXTURE_OTHER_KEY_JSON"}),
            ),
            (
                "slotResolverRefs",
                json!({"location": {"kind": "environment", "reference": "VERTEX_LOCATION"}, "project": {"kind": "environment", "reference": "VERTEX_FIXTURE_OTHER_PROJECT"}}),
            ),
        ] {
            let mut moved = installed.clone();
            moved[field] = value.clone();
            assert!(!vertex_account_unchanged(&installed, &moved), "{field}");
            // Another implementation on an installed template may choose its own account.
            let mut other = installed.clone();
            other["trustedImplementationId"] = json!("fixture.templated");
            let mut other_moved = other.clone();
            other_moved[field] = value;
            assert!(vertex_account_unchanged(&other, &other_moved), "{field}");
        }
    }
}

#[test]
fn the_reviewed_rows_equal_the_typescript_rows() {
    let vector: Value = tokedex_test_suite::vectors::load_json("vertex/host-rows.json");
    assert_eq!(
        vector["reservedCredential"],
        crate::vertex_hosts::RESERVED_CREDENTIAL
    );
    assert_eq!(
        vector["authProfileId"],
        crate::vertex_hosts::AUTH_PROFILE_ID
    );
    assert_eq!(vector["authProfile"], crate::vertex_hosts::auth_profile());
    assert_eq!(vector["rows"], Value::Array(crate::vertex_hosts::rows()));
}

fn deployment_mut<'a>(compiled: &'a mut Value, id: &str) -> &'a mut Value {
    compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap()
}

/// Another installed deployment, of another provider, with a static profile.
fn other_mut<'a>(compiled: &'a mut Value, id: &str) -> &'a mut Value {
    compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| {
            deployment["deploymentId"] != id
                && deployment["providerId"] != "vertex"
                && deployment.get("slots").is_none()
                && deployment["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|operation| operation.get("authProfile").is_none_or(Value::is_null))
        })
        .unwrap()
}

fn set_profile(deployment: &mut Value, profile: &Value) {
    for operation in deployment["operations"].as_array_mut().unwrap() {
        operation["authProfile"] = profile.clone();
    }
}

#[test]
fn an_installed_deployment_outside_the_reviewed_row_is_refused_before_any_read() {
    let reviewed = crate::vertex_hosts::auth_profile();
    let with = |field: &str, value: Value| {
        let mut profile = reviewed.clone();
        profile[field] = value;
        profile
    };
    type Change = Box<dyn Fn(&mut Value, &str)>;
    let vertex = |edit: Box<dyn Fn(&mut Value)>| -> Change {
        Box::new(move |compiled, id| edit(deployment_mut(compiled, id)))
    };
    let other = |edit: Box<dyn Fn(&mut Value)>| -> Change {
        Box::new(move |compiled, id| edit(other_mut(compiled, id)))
    };
    let outside: Vec<(&str, Change)> = vec![
        (
            "another token endpoint",
            vertex(Box::new({
                let p = with(
                    "tokenEndpoint",
                    json!("https://oauth2.fixture.invalid/token"),
                );
                move |d| set_profile(d, &p)
            })),
        ),
        (
            "another scope",
            vertex(Box::new({
                let p = with("scope", json!("https://scope.fixture.invalid/all"));
                move |d| set_profile(d, &p)
            })),
        ),
        (
            "another assertion lifetime",
            vertex(Box::new({
                let p = with("assertionLifetimeSeconds", json!(1800));
                move |d| set_profile(d, &p)
            })),
        ),
        (
            "a static bearer profile",
            vertex(Box::new(|d| {
                set_profile(d, &json!({"type": "bearer", "header": "authorization"}))
            })),
        ),
        (
            "a static API-key profile",
            vertex(Box::new(|d| {
                set_profile(d, &json!({"type": "api-key", "header": "x-goog-api-key"}))
            })),
        ),
        (
            "another host",
            vertex(Box::new(|d| {
                d["providerApiOrigin"] =
                    json!(REGIONAL.replace("googleapis.com", "fixture.invalid"))
            })),
        ),
        (
            "another slot grammar",
            vertex(Box::new(|d| {
                d["slots"]["location"]["pattern"] = json!("^.*$")
            })),
        ),
        (
            "the global origin with regional slots",
            vertex(Box::new(|d| {
                d["providerApiOrigin"] = json!(
                    "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global"
                )
            })),
        ),
        (
            "another transport",
            vertex(Box::new(|d| {
                d["nativeTransport"]["requestPath"] =
                    json!("/publishers/fixture/models/{model}:predict")
            })),
        ),
        (
            "another ProviderTenant",
            vertex(Box::new(|d| {
                d["providerTenantId"] = json!("vertex-fixture-other")
            })),
        ),
        (
            "another credential",
            vertex(Box::new(|d| {
                d["credentialResolverRef"]["reference"] = json!("VERTEX_FIXTURE_OTHER_KEY_JSON")
            })),
        ),
        (
            "another slot reference",
            vertex(Box::new(|d| {
                d["slotResolverRefs"]["project"]["reference"] =
                    json!("VERTEX_FIXTURE_OTHER_PROJECT")
            })),
        ),
        (
            "another provider",
            vertex(Box::new(|d| {
                d["providerId"] = json!("vertex-fixture-other")
            })),
        ),
    ];
    let naming_the_reserved_key: Vec<(&str, Change)> = vec![
        (
            "another deployment's primary credential",
            other(Box::new(|d| {
                d["credentialResolverRef"]["reference"] = json!("VERTEX_SERVICE_ACCOUNT_JSON")
            })),
        ),
        (
            "a SigV4 access-key companion",
            other(Box::new(|d| {
                set_profile(
                    d,
                    &json!({"type": "aws-sigv4", "service": "bedrock", "accessKeyIdReference": "VERTEX_SERVICE_ACCOUNT_JSON"}),
                )
            })),
        ),
        (
            "a SigV4 session-token companion",
            other(Box::new(|d| {
                set_profile(
                    d,
                    &json!({"type": "aws-sigv4", "service": "bedrock", "accessKeyIdReference": "FIXTURE_AWS_KEY_ID", "sessionTokenReference": "VERTEX_SERVICE_ACCOUNT_JSON"}),
                )
            })),
        ),
        (
            "a slot reference",
            other(Box::new(
                |d| d["slotResolverRefs"] = json!({"resource": {"kind": "environment", "reference": "VERTEX_SERVICE_ACCOUNT_JSON"}}),
            )),
        ),
    ];
    // The bundled catalogue beside each supplied authority is within the reviewed rows,
    // so a refusal below can only come from reading the supplied deployments.
    assert_eq!(
        crate::vertex_hosts::assert_vertex_bindings(
            tokedex_catalogue::Catalogue::bundled().unwrap()
        ),
        Ok(())
    );
    let assert_refused = |family: Family, label: &str, change: &Change| {
        let (engine, recorded) = engine_with(family, change.as_ref());
        let catalogue = &engine.inner.catalogue;
        // An engine validates only a supplied authority, as `catalogue_cache::admit` does
        // for one it has not cached. It serves the bundled catalogue unvalidated, on the
        // proof of `bundled_catalogue_passes_the_validation_that_serving_it_skips`, which
        // covers these bindings only while validating a catalogue as the bundled one
        // refuses them too. Neither validation is given a credential source.
        for (validated_as, result) in [
            (
                "a supplied authority",
                crate::catalogue::validate_catalogue(catalogue.compiled().clone()),
            ),
            (
                "the bundled catalogue",
                crate::catalogue::validate_catalogue_with_bundled(None, catalogue),
            ),
        ] {
            let error = result
                .err()
                .unwrap_or_else(|| panic!("{label} admitted as {validated_as}"));
            let message = format!("{error:?}");
            assert!(
                message.contains("reviewed Vertex row") || message.contains("reserved to Vertex"),
                "{label} as {validated_as}: {message}"
            );
        }
        assert_eq!(
            recorded.exchanges.lock().unwrap().len() + recorded.sent.lock().unwrap().len(),
            0,
            "{label}"
        );
    };
    for family in [Family::Gemini, Family::Claude, Family::Chat] {
        let (engine, _) = engine(family);
        assert_eq!(
            crate::vertex_hosts::assert_vertex_bindings(&engine.inner.catalogue),
            Ok(())
        );
        for (label, change) in &outside {
            assert_refused(family, label, change);
        }
    }
    // A deployment of another provider is refused for the names it reads itself,
    // whichever Vertex row is installed beside it, so one family covers these.
    for (label, change) in &naming_the_reserved_key {
        assert_refused(Family::Gemini, label, change);
    }
}

/// Adds the installed deployment the Vertex row was rebound from back to its
/// Group, after the Vertex member, ordered with two attempts. The Vertex
/// member holds another continuation domain, so the members span two.
fn alongside_direct(family: Family) -> impl Fn(&mut Value, &str) {
    move |compiled, id| {
        let bundled = tokedex_catalogue::Catalogue::bundled().unwrap();
        let mut direct = bundled.deployment(id).unwrap().clone();
        let direct_id = format!("{id}--direct");
        direct["deploymentId"] = json!(direct_id);
        let domain = match family {
            Family::Gemini => "vertex.generate-content.conversation",
            Family::Claude => "fixture.messages.conversation",
            Family::Chat => "openai.chat-completions.conversation",
        };
        for operation in deployment_mut(compiled, id)["operations"]
            .as_array_mut()
            .unwrap()
        {
            operation["continuationDomainId"] = json!(domain);
        }
        compiled["deployments"].as_array_mut().unwrap().push(direct);
        let ordered = bundled.registries()["routingStrategy"]["strategies"]
            .as_array()
            .unwrap()
            .iter()
            .find(|strategy| strategy["routingStrategyId"] == "routing.ordered.v1")
            .unwrap()
            .clone();
        for group in compiled["deploymentGroups"].as_array_mut().unwrap() {
            if group["deploymentIds"] != json!([id]) {
                continue;
            }
            // Every Group the Vertex member serves takes its domain from it.
            group["operations"][0]["continuationDomainId"] = json!(domain);
            if group["publicModelId"] == MODEL {
                group["deploymentIds"] = json!([id, direct_id]);
                group["routingStrategy"] = ordered.clone();
                group["totalNativeAttemptCeiling"] = json!(2);
                group["routing"]["maxTotalNativeAttempts"] = json!(2);
            }
        }
    }
}

fn public_group(catalogue: &tokedex_catalogue::Catalogue) -> &Value {
    catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["publicModelId"] == MODEL)
        .unwrap()
}

#[test]
fn gemini_on_vertex_beside_the_gemini_api_loads_each_member_on_its_own_continuation_domain() {
    let (engine, _) = engine_with(Family::Gemini, &alongside_direct(Family::Gemini));
    let catalogue = &engine.inner.catalogue;
    let group = public_group(catalogue);
    let members: Vec<&Value> = group["deploymentIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| catalogue.deployment(id.as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(
        members
            .iter()
            .map(|member| member["trustedImplementationId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["google.vertex", "google.direct"]
    );
    let domains: std::collections::BTreeSet<&str> = members
        .iter()
        .map(|member| {
            member["operations"][0]["continuationDomainId"]
                .as_str()
                .unwrap()
        })
        .collect();
    assert_eq!(domains.len(), 2);
    assert!(crate::vertex_hosts::members_span_continuation_domains(
        catalogue, group
    ));
    // Each member's operation tuple is held to its Group's, as a catalogue is validated.
    for group in catalogue.compiled()["deploymentGroups"].as_array().unwrap() {
        crate::catalogue::validate_operation_tuple(group, catalogue).unwrap();
    }
    // Only Gemini's dialect has a refusal the engine retries on another member.
    let (engine, _) = engine_with(Family::Claude, &alongside_direct(Family::Claude));
    let catalogue = &engine.inner.catalogue;
    let error = crate::catalogue::validate_operation_tuple(public_group(catalogue), catalogue)
        .expect_err("a Messages Group spanning continuation domains is admitted");
    assert!(
        format!("{error:?}").contains("operation tuple is not derived from its members"),
        "{error:?}"
    );
}

const SIGNATURE: &str = "Zml4dHVyZS1kaXJlY3Qtc2lnbmF0dXJl";

/// A native Gemini request whose history carries a signed function call and its
/// response, with no lease: the state the client holds goes back as it is.
async fn signed_call_history(
    engine: &CompiledEngine,
) -> Result<tokedex_core::ir::ModelInvocationResult, crate::error::EngineError> {
    let body = json!({
        "contents": [
            {"role": "user", "parts": [{"text": "Find it."}]},
            {"role": "model", "parts": [{"functionCall": {"id": "call_fixture", "name": "lookup", "args": {"q": "x"}}, "thoughtSignature": SIGNATURE}]},
            {"role": "user", "parts": [{"functionResponse": {"id": "call_fixture", "name": "lookup", "response": {"result": "found"}}}]},
        ],
        "tools": [{"functionDeclarations": [{"name": "lookup", "description": "Find a fixture", "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}}]}],
    });
    let contract = engine.gemini_contract(MODEL)?;
    let request =
        tokedex_codecs::public_wire::decode_gemini_request(&body, MODEL, false, &contract)?;
    engine
        .respond_invocation(
            request,
            CallOptions {
                client_dialect: Some("google.generate-content".into()),
                ..Default::default()
            },
        )
        .await
}

fn hosts(recorded: &Recorded) -> Vec<String> {
    recorded
        .sent
        .lock()
        .unwrap()
        .iter()
        .map(|request| {
            reqwest::Url::parse(&request.url)
                .unwrap()
                .host_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[tokio::test]
async fn gemini_on_vertex_beside_the_gemini_api_retries_a_refused_thought_signature_on_the_other_host()
 {
    let (engine, recorded) = engine_with(Family::Gemini, &alongside_direct(Family::Gemini));
    *recorded.refusal.lock().unwrap() = Some(("aiplatform", "Invalid thought signature."));
    signed_call_history(&engine).await.unwrap();
    assert_eq!(
        hosts(&recorded),
        [
            "north-east1-aiplatform.googleapis.com",
            "generativelanguage.googleapis.com"
        ]
    );
    for request in recorded.sent.lock().unwrap().iter() {
        let signatures: Vec<&str> = request.body["contents"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|content| content["parts"].as_array().unwrap().iter())
            .filter_map(|part| part.get("thoughtSignature").and_then(Value::as_str))
            .collect();
        assert_eq!(signatures, [SIGNATURE], "{}", request.url);
    }
}

#[tokio::test]
async fn gemini_on_vertex_beside_the_gemini_api_does_not_retry_a_missing_signature() {
    let (engine, recorded) = engine_with(Family::Gemini, &alongside_direct(Family::Gemini));
    *recorded.refusal.lock().unwrap() = Some((
        "googleapis.com",
        "Function call is missing a thought_signature in functionCall parts.",
    ));
    let error = signed_call_history(&engine).await.unwrap_err();
    assert!(
        matches!(
            &error,
            crate::error::EngineError::Router(error) if matches!(
                error.as_ref(),
                RouterError::Provider { status_code: Some(400), signed_state_rejected: false, .. }
            )
        ),
        "{error:?}"
    );
    assert_eq!(recorded.sent.lock().unwrap().len(), 1);
}

#[test]
fn a_vertex_chat_row_with_an_unset_slot_is_not_ready_before_the_key_is_read() {
    let ready = |unset: Option<&'static str>| {
        let reads = Arc::new(Mutex::new(Vec::new()));
        let (engine, _) = engine_reading(Family::Chat, &|_, _| {}, unset, reads.clone(), false);
        let deployment = engine.inner.catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| {
                deployment["trustedImplementationId"] == Family::Chat.implementation()
            })
            .unwrap()
            .clone();
        reads.lock().unwrap().clear();
        let ready = engine.credential_ready(&deployment);
        let key_read = reads
            .lock()
            .unwrap()
            .iter()
            .any(|name| name == "VERTEX_SERVICE_ACCOUNT_JSON");
        (ready, key_read)
    };
    assert_eq!(ready(None), (true, true));
    for unset in ["VERTEX_LOCATION", "VERTEX_PROJECT"] {
        assert_eq!(ready(Some(unset)), (false, false), "{unset}");
    }
}

#[tokio::test]
async fn a_vertex_chat_error_echoing_the_token_does_not_disclose_it() {
    let (engine, recorded) = engine(Family::Chat);
    *recorded.refusal.lock().unwrap() = Some((
        "aiplatform.googleapis.com",
        "echo Bearer fixture-vertex-token",
    ));
    let error = engine
        .respond(request(&[]), CallOptions::default(), false)
        .await
        .unwrap_err();
    assert_eq!(recorded.sent.lock().unwrap().len(), 1);
    let text = format!("{error:?} {error}");
    assert!(!text.contains("fixture-vertex-token"), "{text}");
}
