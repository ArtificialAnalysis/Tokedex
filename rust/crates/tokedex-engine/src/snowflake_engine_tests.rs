//! Snowflake Cortex Chat on the reviewed row: a shipped Chat deployment rebound
//! to the Snowflake row (the TypeScript reference is the OpenAI-compatible
//! `snowflake` row), on an invented account and user, signed with the
//! disposable fixture key (byte-identical to the shared conformance fixture).
//! The provider is a local stub; nothing leaves the process.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::signature::{KeyPair as _, RSA_PKCS1_2048_8192_SHA256, RsaKeyPair, UnparsedPublicKey};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const MODEL: &str = "fixture-snowflake";
const UPSTREAM: &str = "fixture-upstream-model";
const CHAT_URL: &str =
    "https://fixture-account.snowflakecomputing.com/api/v2/cortex/v1/chat/completions";
const DER: &[u8] = include_bytes!("../tests/fixtures/oauth-test-key.der");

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

fn completion(_: &HttpRequest) -> HttpResponse {
    HttpResponse::bytes(
        200,
        json!({
            "id": "chatcmpl-fixture", "object": "chat.completion", "created": 1, "model": UPSTREAM,
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ready"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        })
        .to_string(),
    )
}

fn key() -> String {
    let body = STANDARD.encode(DER);
    let lines: Vec<&str> = body
        .as_bytes()
        .chunks(64)
        .map(|chunk| std::str::from_utf8(chunk).unwrap())
        .collect();
    let dashes = "-".repeat(5);
    format!(
        "{dashes}BEGIN PRIVATE KEY{dashes}\n{}\n{dashes}END PRIVATE KEY{dashes}\n",
        lines.join("\n")
    )
}

fn environment() -> BTreeMap<&'static str, String> {
    BTreeMap::from([
        ("SNOWFLAKE_PRIVATE_KEY", key()),
        ("SNOWFLAKE_USER", "fixture_user".to_owned()),
        ("SNOWFLAKE_ACCOUNT", "fixture-account".to_owned()),
    ])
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

struct Fixture {
    engine: CompiledEngine,
    recorded: Arc<Recorded>,
    reads: Arc<Mutex<Vec<String>>>,
}

/// `change` edits the rebound compiled document (given the Snowflake deployment's id) before it is sealed.
fn engine_with(
    environment: BTreeMap<&'static str, String>,
    reply: Reply,
    change: &dyn Fn(&mut Value, &str),
) -> Fixture {
    let recorded = Arc::new(Recorded {
        sent: Mutex::new(Vec::new()),
        reply,
    });
    let reads = Arc::new(Mutex::new(Vec::new()));
    let log = reads.clone();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| {
            log.lock().unwrap().push(name.to_owned());
            environment.get(name).cloned()
        })),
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
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| {
                        deployment.get("slots").is_none()
                            && deployment.get("nativeTransport").is_none_or(Value::is_null)
                    })
        })
        .unwrap();
    group["publicModelId"] = json!(MODEL);
    let id = group["deploymentIds"][0].clone();
    let row = crate::snowflake_hosts::row();
    let deployment = deployment_mut(&mut compiled, id.as_str().unwrap());
    for field in [
        "providerId",
        "providerTenantId",
        "slots",
        "slotResolverRefs",
    ] {
        deployment[field] = row[field].clone();
    }
    deployment["trustedImplementationId"] = row["implementationId"].clone();
    deployment["providerApiOrigin"] = row["origin"].clone();
    deployment["upstreamModelId"] = json!(UPSTREAM);
    deployment["credentialResolverRef"] =
        json!({"kind": "environment", "reference": row["credential"]});
    for field in ["wireModelId", "modelPathSegments", "nativeTransport"] {
        deployment.as_object_mut().unwrap().remove(field);
    }
    for operation in deployment["operations"].as_array_mut().unwrap() {
        operation["authProfileId"] = row["authProfileId"].clone();
        operation["authProfile"] = row["authProfile"].clone();
    }
    change(&mut compiled, id.as_str().unwrap());
    let moved = deployment_mut(&mut compiled, id.as_str().unwrap()).clone();
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    runtime["compiled"] = compiled;
    let mut facts = catalogue.facts().clone();
    // The provider-facts row follows the deployment, as a delivery would.
    facts["providerBindings"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "providerId": moved["providerId"], "trustedImplementationId": row["implementationId"],
            "origin": moved["providerApiOrigin"], "providerTenantId": moved["providerTenantId"],
            "credential": moved["credentialResolverRef"]["reference"],
        }));
    reseal(&mut facts, &runtime);
    let fixture = tokedex_catalogue::Catalogue::parse(runtime, facts).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    reads.lock().unwrap().clear();
    Fixture {
        engine,
        recorded,
        reads,
    }
}

fn engine() -> Fixture {
    engine_with(environment(), Box::new(completion), &|_, _| {})
}

fn deployment_mut<'a>(compiled: &'a mut Value, id: &str) -> &'a mut Value {
    compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap()
}

fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(
        json!({"model": MODEL, "maxOutputTokens": 64, "input": "Hi"}),
    )
    .unwrap()
}

fn segment(value: &str) -> Value {
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).unwrap()).unwrap()
}

/// The JWT a request was signed with, after checking its claims and signature.
fn verified(request: &HttpRequest) -> String {
    assert_eq!(
        request.headers["x-snowflake-authorization-token-type"],
        "KEYPAIR_JWT"
    );
    let token = request.headers["authorization"]
        .strip_prefix("Bearer ")
        .unwrap()
        .to_owned();
    let parts: Vec<&str> = token.split('.').collect();
    assert_eq!(segment(parts[0]), json!({"alg": "RS256", "typ": "JWT"}));
    let claims = segment(parts[1]);
    assert_eq!(claims["sub"], "FIXTURE-ACCOUNT.FIXTURE_USER");
    // The disposable key is the shared fixture's, so its fingerprint is the vector's.
    let vector: Value = tokedex_test_suite::vectors::load_json("snowflake-keypair-jwt/claims.json");
    assert_eq!(
        claims["iss"],
        format!(
            "FIXTURE-ACCOUNT.FIXTURE_USER.{}",
            vector["fingerprint"].as_str().unwrap()
        )
    );
    assert_eq!(
        claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap(),
        3600
    );
    let pair = RsaKeyPair::from_pkcs8(DER).unwrap();
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, pair.public_key().as_ref())
        .verify(
            format!("{}.{}", parts[0], parts[1]).as_bytes(),
            &URL_SAFE_NO_PAD.decode(parts[2]).unwrap(),
        )
        .unwrap();
    token
}

#[test]
fn the_reviewed_snowflake_row_equals_the_typescript_row() {
    let mut vector: Value = tokedex_test_suite::vectors::load_json("snowflake/host-row.json");
    vector.as_object_mut().unwrap().remove("note");
    assert_eq!(vector, crate::snowflake_hosts::row());
}

#[tokio::test]
async fn a_snowflake_chat_request_is_signed_with_its_key_pair_jwt_at_the_chat_url() {
    let fixture = engine();
    fixture
        .engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = fixture.recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].url, CHAT_URL);
    verified(&sent[0]);
    assert_eq!(sent[0].body["model"], UPSTREAM);
    assert_eq!(sent[0].body["max_completion_tokens"], 64);
    assert!(sent[0].body.get("max_tokens").is_none());
}

/// The account as Snowflake prints it: hostnames are case-insensitive.
#[tokio::test]
async fn an_uppercase_snowflake_account_reaches_its_lowercase_host_with_uppercase_claims() {
    let mut environment = environment();
    environment.insert("SNOWFLAKE_ACCOUNT", "FIXTURE-ACCOUNT".to_owned());
    let fixture = engine_with(environment, Box::new(completion), &|_, _| {});
    fixture
        .engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = fixture.recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].url, CHAT_URL);
    verified(&sent[0]);
}

#[tokio::test]
async fn a_derived_snowflake_profile_id_alone_is_served_as_the_inline_profile() {
    let fixture = engine_with(environment(), Box::new(completion), &|compiled, id| {
        for operation in deployment_mut(compiled, id)["operations"]
            .as_array_mut()
            .unwrap()
        {
            operation.as_object_mut().unwrap().remove("authProfile");
        }
    });
    fixture
        .engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let sent = fixture.recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    verified(&sent[0]);
}

#[tokio::test]
async fn an_unusable_snowflake_user_or_key_sends_nothing_and_the_user_is_read_first() {
    let encrypted = key().replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY");
    for (label, name, value) in [
        ("no user", "SNOWFLAKE_USER", None),
        (
            "an invalid user",
            "SNOWFLAKE_USER",
            Some("fixture user".to_owned()),
        ),
        ("no key", "SNOWFLAKE_PRIVATE_KEY", None),
        (
            "an encrypted key",
            "SNOWFLAKE_PRIVATE_KEY",
            Some(encrypted.clone()),
        ),
    ] {
        let mut environment = environment();
        match value {
            Some(value) => environment.insert(name, value),
            None => environment.remove(name),
        };
        let fixture = engine_with(environment, Box::new(completion), &|_, _| {});
        let error = fixture
            .engine
            .respond(request(), CallOptions::default(), false)
            .await
            .err()
            .unwrap_or_else(|| panic!("{label} admitted"));
        assert_eq!(fixture.recorded.sent.lock().unwrap().len(), 0, "{label}");
        let text = format!("{error:?}{error}");
        assert!(!text.contains("PRIVATE KEY"), "{label}");
        if name == "SNOWFLAKE_USER" {
            let reads = fixture.reads.lock().unwrap();
            assert!(
                !reads.iter().any(|read| read == "SNOWFLAKE_PRIVATE_KEY"),
                "{label}: {reads:?}"
            );
        }
    }
}

#[tokio::test]
async fn a_snowflake_error_or_redirect_carries_no_jwt_and_is_not_followed() {
    for status in [401, 307] {
        let fixture = engine_with(
            environment(),
            Box::new(move |request: &HttpRequest| {
                let authorization = request.headers["authorization"].clone();
                let jwt = authorization.trim_start_matches("Bearer ").to_owned();
                let mut response = HttpResponse::bytes(
                    status,
                    json!({"error": {"message": format!("JWT token is invalid: {authorization}"), "code": format!("bad_jwt:{jwt}"), "type": format!("auth:{jwt}")}})
                        .to_string(),
                );
                response
                    .headers
                    .insert("x-request-id".into(), format!("req-{jwt}"));
                response.headers.insert(
                    "location".into(),
                    "https://elsewhere.example.invalid/".into(),
                );
                response
            }),
            &|_, _| {},
        );
        let error = fixture
            .engine
            .respond(request(), CallOptions::default(), false)
            .await
            .err()
            .unwrap_or_else(|| panic!("{status} admitted"));
        let sent = fixture.recorded.sent.lock().unwrap();
        assert_eq!(sent.len(), 1, "one send, no redirect followed");
        let jwt = verified(&sent[0]);
        let text = format!("{error:?}{error}");
        for secret in [jwt.as_str(), jwt.rsplit('.').next().unwrap()] {
            assert!(!text.contains(secret), "{status} leaks: {text}");
        }
    }
}

#[test]
fn a_deployment_outside_the_snowflake_row_is_refused_before_any_read() {
    type Change = Box<dyn Fn(&mut Value, &str)>;
    let profile = crate::snowflake_hosts::AUTH_PROFILE.clone();
    let with = move |field: &str, value: Value| {
        let mut changed = profile.clone();
        changed[field] = value;
        changed
    };
    let own = |edit: Box<dyn Fn(&mut Value)>| -> Change {
        Box::new(move |compiled, id| edit(deployment_mut(compiled, id)))
    };
    let set_profile = |profile: Value| -> Box<dyn Fn(&mut Value)> {
        Box::new(move |deployment: &mut Value| {
            for operation in deployment["operations"].as_array_mut().unwrap() {
                operation["authProfile"] = profile.clone();
            }
        })
    };
    let other = |edit: Box<dyn Fn(&mut Value)>| -> Change {
        Box::new(move |compiled, id| {
            let target =
                compiled["deployments"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|deployment| {
                        deployment["deploymentId"] != id
                            && deployment["providerId"] != "snowflake"
                            && deployment.get("slots").is_none()
                            && deployment["operations"].as_array().unwrap().iter().all(
                                |operation| operation.get("authProfile").is_none_or(Value::is_null),
                            )
                    })
                    .unwrap();
            edit(target);
        })
    };
    let mut cases: Vec<(String, Change)> = vec![
        (
            "a static bearer profile".into(),
            own(set_profile(
                json!({"type": "bearer", "header": "authorization"}),
            )),
        ),
        (
            "another user companion".into(),
            own(set_profile(with(
                "userReference",
                json!("SNOWFLAKE_FIXTURE_OTHER_USER"),
            ))),
        ),
        (
            "another token lifetime".into(),
            own(set_profile(with("tokenLifetimeSeconds", json!(600)))),
        ),
        (
            "another host".into(),
            own(Box::new(|d| {
                d["providerApiOrigin"] =
                    json!("https://{account}.snowflakecomputing.example/api/v2/cortex")
            })),
        ),
        (
            "another slot grammar".into(),
            own(Box::new(|d| {
                d["slots"]["account"]["pattern"] = json!("^[a-z0-9-]+$")
            })),
        ),
        (
            "a native transport".into(),
            own(Box::new(
                |d| {
                    d["nativeTransport"] =
                        json!({"basePath": "", "requestPath": "/v1/chat/completions"})
                },
            )),
        ),
        (
            "another ProviderTenant".into(),
            own(Box::new(|d| {
                d["providerTenantId"] = json!("snowflake-fixture-other")
            })),
        ),
        (
            "another credential".into(),
            own(Box::new(|d| {
                d["credentialResolverRef"]["reference"] = json!("SNOWFLAKE_FIXTURE_OTHER_KEY")
            })),
        ),
        (
            "another slot reference".into(),
            own(Box::new(|d| {
                d["slotResolverRefs"]["account"]["reference"] =
                    json!("SNOWFLAKE_FIXTURE_OTHER_ACCOUNT")
            })),
        ),
        (
            "the user as the credential".into(),
            own(Box::new(|d| {
                d["credentialResolverRef"]["reference"] = json!("SNOWFLAKE_USER")
            })),
        ),
        (
            "the key as the account slot".into(),
            own(Box::new(|d| {
                d["slotResolverRefs"]["account"]["reference"] = json!("SNOWFLAKE_PRIVATE_KEY")
            })),
        ),
    ];
    for name in ["SNOWFLAKE_PRIVATE_KEY", "SNOWFLAKE_USER"] {
        cases.push((
            format!("another deployment reading {name} as its credential"),
            other(Box::new(move |d| {
                d["credentialResolverRef"]["reference"] = json!(name)
            })),
        ));
        cases.push((
            format!("another deployment reading {name} as a SigV4 companion"),
            other(set_profile(
                json!({"type": "aws-sigv4", "service": "bedrock", "accessKeyIdReference": name}),
            )),
        ));
        cases.push((
            format!("another deployment reading {name} as a slot"),
            other(Box::new(
                move |d| {
                    d["slotResolverRefs"] =
                        json!({"resource": {"kind": "environment", "reference": name}})
                },
            )),
        ));
    }
    let fixture = engine();
    assert_eq!(
        crate::snowflake_hosts::assert_snowflake_bindings(&fixture.engine.inner.catalogue),
        Ok(())
    );
    // The bundled catalogue beside each supplied authority is within the reviewed row,
    // so a refusal below can only come from reading the supplied deployments.
    assert_eq!(
        crate::snowflake_hosts::assert_snowflake_bindings(
            tokedex_catalogue::Catalogue::bundled().unwrap()
        ),
        Ok(())
    );
    for (label, change) in &cases {
        let fixture = engine_with(environment(), Box::new(completion), change.as_ref());
        let catalogue = &fixture.engine.inner.catalogue;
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
                message.contains("Snowflake"),
                "{label} as {validated_as}: {message}"
            );
        }
        assert!(fixture.reads.lock().unwrap().is_empty(), "{label}");
        assert_eq!(fixture.recorded.sent.lock().unwrap().len(), 0, "{label}");
    }
}
