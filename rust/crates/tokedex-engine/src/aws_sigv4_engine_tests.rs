//! A SigV4 deployment signs the exact request it sends, and refuses before any
//! read or send when its profile, reference or companion is unusable.
use crate::aws_sigv4::{AwsCredentials, sign_aws_request};
use crate::config::{CallOptions, EngineOptions};
use crate::engine::{CompiledEngine, derived_auth_profile, signing_row_profile};
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const ORIGIN: &str = "https://bedrock-mantle.us-west-2.api.aws";
const NOW_MS: u64 = 1_700_000_000_000;

#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let message = json!({"id":"fixture", "type":"message", "role":"assistant", "model":request.model,
            "content":[{"type":"text","text":"ready"}], "stop_reason":"end_turn", "usage":{"input_tokens":2,"output_tokens":1}});
        let chat = json!({"id":"chatcmpl-fixture","object":"chat.completion","created":1,"model":request.model,
            "choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"ready"}}],
            "usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}});
        let body = if request.url.ends_with("/chat/completions") {
            chat.to_string()
        } else if request.body["stream"] == true {
            format!(
                "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {{\"type\":\"message_stop\"}}\n\n",
                json!({"type":"message_start","message":message})
            )
        } else {
            message.to_string()
        };
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, body))
    }
}

fn profile() -> Value {
    json!({"type":"aws-sigv4","service":"bedrock-mantle","accessKeyIdReference":"FIXTURE_AWS_KEY_ID","sessionTokenReference":"FIXTURE_AWS_TOKEN"})
}

/// An engine whose one fixture deployment is moved to a Mantle-shaped origin
/// and signed with `profile`, its secret read from `reference`.
fn engine(
    profile: Value,
    reference: &str,
    environment: BTreeMap<&'static str, &'static str>,
) -> (CompiledEngine, Arc<Recorded>, Arc<Mutex<Vec<String>>>) {
    engine_with(
        json!({ "authProfile": profile }),
        reference,
        environment,
        false,
    )
}

/// As `engine`, with `operation`'s keys set on the fixture operation (null
/// removes one) and, when `signing_row`, a resealed facts host row for the
/// fixture's provider that signs with `profile()`.
fn engine_with(
    operation: Value,
    reference: &str,
    environment: BTreeMap<&'static str, &'static str>,
    signing_row: bool,
) -> (CompiledEngine, Arc<Recorded>, Arc<Mutex<Vec<String>>>) {
    engine_on(
        "anthropic.messages",
        operation,
        reference,
        environment,
        signing_row,
    )
}

/// As `engine_with`, on a fixture deployment whose group and operation speak `dialect`.
fn engine_on(
    dialect: &str,
    operation: Value,
    reference: &str,
    environment: BTreeMap<&'static str, &'static str>,
    signing_row: bool,
) -> (CompiledEngine, Arc<Recorded>, Arc<Mutex<Vec<String>>>) {
    let recorded = Arc::new(Recorded::default());
    let reads = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = reads.clone();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| {
            seen.lock().unwrap().push(name.to_owned());
            environment.get(name).map(|value| (*value).to_owned())
        })),
        transport: Some(recorded.clone()),
        now: Some(Arc::new(|| NOW_MS)),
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
                && group["clientDialectId"] == dialect
                && group["operations"][0]["providerDialectId"] == dialect
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| deployment.get("slots").is_none())
        })
        .unwrap();
    group["publicModelId"] = json!("fixture-signed");
    let id = group["deploymentIds"][0].clone();
    let deployment = compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap();
    deployment["providerApiOrigin"] = json!(ORIGIN);
    deployment["credentialResolverRef"]["reference"] = json!(reference);
    let provider = deployment["providerId"].clone();
    for (key, value) in operation.as_object().unwrap() {
        let target = deployment["operations"][0].as_object_mut().unwrap();
        if value.is_null() {
            target.remove(key);
        } else if let Some(text) = value.as_str() {
            let named = text.replace("{provider}", provider.as_str().unwrap());
            target.insert(key.clone(), json!(named));
        } else {
            target.insert(key.clone(), value.clone());
        }
    }
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let mut fixture = catalogue.with_compiled(compiled).unwrap();
    if signing_row {
        let runtime = fixture.runtime().clone();
        let mut facts = fixture.facts().clone();
        let hosts = facts["openAiCompatibleHosts"].as_array_mut().unwrap();
        // The provider's own row signs if it has one; otherwise a copied row is added.
        // Either way the row is on the deployment's origin: a row pins only its own.
        if let Some(row) = hosts.iter_mut().find(|row| row["providerId"] == provider) {
            row["authProfile"] = profile();
            row["origin"] = json!(ORIGIN);
        } else {
            let mut row = hosts[0].clone();
            row["providerId"] = provider;
            row["authProfile"] = profile();
            row["origin"] = json!(ORIGIN);
            hosts.push(row);
        }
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
    (engine, recorded, reads)
}

async fn served(engine: &CompiledEngine) -> bool {
    let request = CanonicalResponseRequest::new("fixture-signed", "hello");
    engine
        .respond(request, CallOptions::default(), false)
        .await
        .is_ok()
}

#[tokio::test]
async fn a_signing_host_row_serves_its_deployment_only_with_its_own_profile() {
    let mut other_service = profile();
    other_service["service"] = json!("fixture-other-service");
    let derived = |kind: &str| json!({ "authProfile": null, "authProfileId": format!("{{provider}}.{kind}") });
    for (operation, signs) in [
        (json!({ "authProfile": profile() }), true),
        (derived("aws-sigv4"), true),
        (json!({ "authProfile": other_service }), false),
        (derived("bearer"), false),
        (
            json!({ "authProfile": {"type": "bearer", "header": "authorization"} }),
            false,
        ),
    ] {
        // The row is an OpenAI-compatible Chat row: it pins its own wire.
        let (engine, recorded, reads) = engine_on(
            "openai.chat-completions",
            operation.clone(),
            "FIXTURE_AWS_SECRET",
            complete(),
            true,
        );
        assert_eq!(served(&engine).await, signs, "{operation}");
        let requests = recorded.0.lock().unwrap();
        assert_eq!(requests.len(), usize::from(signs), "{operation}");
        for sent in requests.iter() {
            assert!(sent.headers["authorization"].starts_with("AWS4-HMAC-SHA256 "));
        }
        if !signs {
            assert!(
                !reads
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|read| read == "FIXTURE_AWS_SECRET"),
                "{operation} read the signing secret"
            );
        }
    }
}

#[tokio::test]
async fn a_signing_profile_id_without_delivered_metadata_is_never_served() {
    let (engine, recorded, reads) = engine_with(
        json!({ "authProfile": null, "authProfileId": "fixture-undelivered.aws-sigv4" }),
        "FIXTURE_AWS_SECRET",
        complete(),
        false,
    );
    assert!(!served(&engine).await);
    assert!(recorded.0.lock().unwrap().is_empty());
    assert!(
        !reads
            .lock()
            .unwrap()
            .iter()
            .any(|read| read == "FIXTURE_AWS_SECRET")
    );
}

fn complete() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("FIXTURE_AWS_SECRET", "fixture-secret-access-key"),
        ("FIXTURE_AWS_KEY_ID", "AKIDEXAMPLE"),
        ("FIXTURE_AWS_TOKEN", "fixture-session-token"),
    ])
}

#[tokio::test]
async fn signs_the_exact_buffered_and_streamed_request_with_companion_credentials() {
    let (engine, recorded, _) = engine(profile(), "FIXTURE_AWS_SECRET", complete());
    let request = CanonicalResponseRequest::new("fixture-signed", "hello");
    engine
        .respond(request.clone(), CallOptions::default(), false)
        .await
        .unwrap();
    let mut stream = engine.stream(request, CallOptions::default(), false);
    while let Some(event) = stream.next().await {
        event.unwrap();
    }
    let requests = recorded.0.lock().unwrap();
    assert_eq!(requests.len(), 2);
    for sent in requests.iter() {
        assert!(sent.url.starts_with(ORIGIN), "{}", sent.url);
        let authorization = &sent.headers["authorization"];
        assert!(
            authorization.starts_with(
                "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20231114/us-west-2/bedrock-mantle/aws4_request, "
            ),
            "{authorization}"
        );
        assert_eq!(sent.headers["x-amz-date"], "20231114T221320Z");
        assert_eq!(
            sent.headers["x-amz-security-token"],
            "fixture-session-token"
        );
        assert!(!sent.headers.contains_key("x-api-key"));
        assert!(
            sent.headers
                .values()
                .all(|value| !value.contains("fixture-secret-access-key"))
        );
        // Re-signing the bytes the transport sends reproduces the signature.
        let mut unsigned = sent.headers.clone();
        unsigned.remove("authorization");
        let (again, _) = sign_aws_request(
            &AwsCredentials {
                access_key_id: "AKIDEXAMPLE".into(),
                secret_access_key: "fixture-secret-access-key".into(),
                session_token: Some("fixture-session-token".into()),
            },
            "us-west-2",
            "bedrock-mantle",
            "POST",
            &sent.url,
            &unsigned,
            &serde_json::to_vec(&sent.body).unwrap(),
            NOW_MS,
        )
        .unwrap();
        assert_eq!(&again["authorization"], authorization);
    }
    assert_ne!(requests[0].body, requests[1].body);
}

#[tokio::test]
async fn an_unusable_profile_reference_or_companion_is_refused_before_any_send() {
    let mut without_id = complete();
    without_id.remove("FIXTURE_AWS_KEY_ID");
    let mut ambient_id = profile();
    ambient_id["accessKeyIdReference"] = json!("AWS_ACCESS_KEY_ID");
    for (profile, reference, environment, never_read) in [
        (profile(), "FIXTURE_AWS_SECRET", without_id, None),
        (
            ambient_id,
            "FIXTURE_AWS_SECRET",
            complete(),
            Some("AWS_ACCESS_KEY_ID"),
        ),
        (
            profile(),
            "AWS_SECRET_ACCESS_KEY",
            complete(),
            Some("AWS_SECRET_ACCESS_KEY"),
        ),
        (profile(), "FIXTURE_AWS_KEY_ID", complete(), None),
    ] {
        let (engine, recorded, reads) = engine(profile.clone(), reference, environment);
        let request = CanonicalResponseRequest::new("fixture-signed", "hello");
        assert!(
            engine
                .respond(request, CallOptions::default(), false)
                .await
                .is_err(),
            "{profile} {reference}"
        );
        assert!(
            recorded.0.lock().unwrap().is_empty(),
            "{profile} {reference}"
        );
        if let Some(name) = never_read {
            assert!(
                !reads.lock().unwrap().iter().any(|read| read == name),
                "{name} was read"
            );
        }
    }
}

#[test]
fn a_signing_host_row_derives_its_own_profile_and_never_installs_bearer() {
    let hosts = json!([
        {"providerId": "fixture-plain", "origin": "https://plain.example", "pathPrefix": "/v1"},
        {"providerId": "fixture-signing", "origin": "https://signing.example", "pathPrefix": "/v1", "authProfile": profile()},
    ]);
    assert_eq!(
        derived_auth_profile(&hosts, "fixture-signing.aws-sigv4"),
        Some(&profile())
    );
    assert_eq!(
        derived_auth_profile(&hosts, "fixture-signing.bearer").map(|p| &p["type"]),
        Some(&json!("uninstalled"))
    );
    assert_eq!(derived_auth_profile(&hosts, "fixture-plain.bearer"), None);
    let on =
        |provider: &str, origin: &str| json!({"providerId": provider, "providerApiOrigin": origin});
    assert_eq!(
        signing_row_profile(&hosts, &on("fixture-signing", "https://signing.example")),
        Some(&profile())
    );
    assert_eq!(
        signing_row_profile(&hosts, &on("fixture-plain", "https://plain.example")),
        None
    );
}

#[test]
fn a_signing_host_row_pins_only_deployments_on_its_own_origin() {
    // Bedrock's shape: Mantle's row signs for service bedrock-mantle, while Runtime's
    // OpenAI APIs share the provider and the wires but sign for service bedrock.
    let mantle = json!({"type": "aws-sigv4", "service": "bedrock-mantle"});
    let hosts = json!([{"providerId": "amazon-bedrock", "origin": "https://bedrock-mantle.{region}.api.aws", "pathPrefix": "/v1", "authProfile": mantle}]);
    let runtime = json!({"providerId": "amazon-bedrock", "providerApiOrigin": "https://bedrock-runtime.{region}.amazonaws.com/openai"});
    let on_mantle = json!({"providerId": "amazon-bedrock", "providerApiOrigin": "https://bedrock-mantle.{region}.api.aws"});
    // Runtime's deployment is not Mantle's row's to pin, so its own 'bedrock' profile installs.
    assert_eq!(signing_row_profile(&hosts, &runtime), None);
    // A Mantle-origin deployment is still pinned, so a 'bedrock' profile there is refused.
    let pinned = signing_row_profile(&hosts, &on_mantle).expect("Mantle's origin keeps its pin");
    assert_ne!(pinned, &json!({"type": "aws-sigv4", "service": "bedrock"}));
    assert_eq!(
        pinned,
        &json!({"type": "aws-sigv4", "service": "bedrock-mantle"})
    );
}

/// Answers every call with an error that quotes the request's bare signature.
struct Echo(Mutex<Option<String>>);

#[async_trait]
impl HttpTransport for Echo {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let signature = request.headers["authorization"]
            .rsplit("Signature=")
            .next()
            .unwrap()
            .to_owned();
        *self.0.lock().unwrap() = Some(signature.clone());
        Ok(HttpResponse::bytes(
            400,
            json!({"type":"error","error":{"type":"invalid_request_error","message":format!("signature {signature} does not match")}})
                .to_string(),
        ))
    }
}

#[tokio::test]
async fn an_upstream_echo_of_the_bare_signature_is_redacted() {
    let (mut engine, _, _) = engine(profile(), "FIXTURE_AWS_SECRET", complete());
    let echo = Arc::new(Echo(Mutex::new(None)));
    Arc::get_mut(&mut engine.inner).unwrap().transport = echo.clone();
    let request = CanonicalResponseRequest::new("fixture-signed", "hello");
    let error = engine
        .respond(request, CallOptions::default(), false)
        .await
        .unwrap_err();
    let signature = echo.0.lock().unwrap().clone().expect("sent");
    assert_eq!(signature.len(), 64);
    assert!(!format!("{error:?}").contains(&signature), "{error:?}");
    assert!(!format!("{error}").contains(&signature), "{error}");
}
