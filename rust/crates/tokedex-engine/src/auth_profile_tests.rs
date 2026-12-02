//! Synthetic profile custody fixture; public installed-profile admission stays pinned.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind};
use async_trait::async_trait;
use base64::Engine as _;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if request.provider == "request-authorization" {
            self.0.lock().unwrap().push(request);
            return Ok(HttpResponse::bytes(200,json!({"access_token":"fixture-issued-token","expires_in":3600,"token_type":"Bearer"}).to_string()));
        }
        let message = json!({"id":"fixture", "type":"message", "role":"assistant", "model":request.model,
            "content":[{"type":"text","text":"ready"}], "stop_reason":"end_turn", "usage":{"input_tokens":2,"output_tokens":1}});
        let body = if request.body["stream"] == true {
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

#[tokio::test]
async fn inline_auth_profiles_override_static_profiles_in_buffered_and_streamed_requests() {
    for profile in [
        Some(json!({"type":"api-key","header":"x-fixture-key"})),
        Some(json!({"type":"bearer","header":"authorization"})),
        Some(
            json!({"type":"oauth2-jwt-bearer","header":"authorization","credentialFormat":"service-account-json.v1","tokenEndpoint":"https://oauth.fixture.invalid/token","scope":"https://scope.fixture.invalid/read","assertionLifetimeSeconds":3600,"refreshSkewSeconds":300,"exchangeTimeoutSeconds":1}),
        ),
        None,
    ] {
        let recorded = Arc::new(Recorded::default());
        let credential = if profile
            .as_ref()
            .is_some_and(|value| value["type"] == "oauth2-jwt-bearer")
        {
            let key = base64::engine::general_purpose::STANDARD
                .encode(include_bytes!("../tests/fixtures/oauth-test-key.der"));
            json!({"type":"service_account","client_email":"robot@fixture.invalid","private_key_id":"fixture-key","private_key":format!("-----BEGIN PRIVATE KEY-----\n{key}\n-----END PRIVATE KEY-----")}).to_string()
        } else {
            "fixture-native-key".into()
        };
        let mut engine = CompiledEngine::new(EngineOptions {
            credentials: Some(Arc::new(move |_| Some(credential.clone()))),
            transport: Some(recorded.clone()),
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
                    && group["operation"]["providerDialectId"] == "anthropic.messages"
                    && group["deploymentIds"].as_array().unwrap().len() == 1
                    && catalogue
                        .deployment(group["deploymentIds"][0].as_str().unwrap())
                        .is_some_and(|deployment| deployment.get("slots").is_none())
            })
            .unwrap();
        group["publicModelId"] = json!("fixture-auth-profile");
        let id = group["deploymentIds"][0].clone();
        let deployment = compiled["deployments"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|deployment| deployment["deploymentId"] == id)
            .unwrap();
        let operation = &mut deployment["operations"][0];
        let fallback =
            &catalogue.facts()["staticAuthProfiles"][operation["authProfileId"].as_str().unwrap()];
        assert_eq!(fallback, &json!({"type":"api-key","header":"x-api-key"}));
        if let Some(profile) = &profile {
            assert_ne!(
                profile, fallback,
                "the fixture must discriminate inline selection"
            );
            operation["authProfile"] = profile.clone();
        } else {
            operation.as_object_mut().unwrap().remove("authProfile");
        }
        compiled.as_object_mut().unwrap().remove("contentDigest");
        compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-provider-configuration.v1/content",
            &compiled
        ));
        if profile.is_some() {
            assert!(matches!(CompiledEngine::new(EngineOptions {
                authority: Some(compiled.clone()), ..Default::default()
            }), Err(EngineError::Gateway(error)) if error.kind == GatewayErrorKind::Configuration));
        }
        // The installed profiles agree today. As with the reviewed-chat fixture,
        // install a sealed synthetic catalogue only inside this private test.
        let fixture = catalogue.with_compiled(compiled).unwrap();
        Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
        let request = CanonicalResponseRequest::new("fixture-auth-profile", "hello");
        engine
            .respond(request.clone(), CallOptions::default(), false)
            .await
            .unwrap();
        let mut stream = engine.stream(request, CallOptions::default(), false);
        while let Some(event) = stream.next().await {
            event.unwrap();
        }
        let requests = recorded.0.lock().unwrap();
        let oauth = profile
            .as_ref()
            .is_some_and(|value| value["type"] == "oauth2-jwt-bearer");
        assert_eq!(requests.len(), if oauth { 3 } else { 2 });
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.provider == "request-authorization")
                .count(),
            usize::from(oauth)
        );
        let (header, value) = match &profile {
            Some(profile) if profile["type"] == "oauth2-jwt-bearer" => {
                ("authorization", "Bearer fixture-issued-token")
            }
            Some(profile) if profile["type"] == "bearer" => {
                ("authorization", "Bearer fixture-native-key")
            }
            Some(_) => ("x-fixture-key", "fixture-native-key"),
            None => ("x-api-key", "fixture-native-key"),
        };
        for request in requests
            .iter()
            .filter(|request| request.provider != "request-authorization")
        {
            assert_eq!(request.headers.get(header).map(String::as_str), Some(value));
            for other in ["authorization", "x-fixture-key", "x-api-key"] {
                if other != header {
                    assert!(!request.headers.contains_key(other));
                }
            }
        }
    }
}

#[tokio::test]
async fn an_uninstalled_auth_kind_is_not_ready_and_never_reads_or_sends_its_credential() {
    for profile in [
        json!({"type":"request-signing","header":"authorization"}),
        json!({"header":"authorization"}),
        json!({"type":7,"header":"authorization"}),
    ] {
        let recorded = Arc::new(Recorded::default());
        let reads = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = reads.clone();
        let mut engine = CompiledEngine::new(EngineOptions {
            credentials: Some(Arc::new(move |name: &str| {
                seen.lock().unwrap().push(name.to_owned());
                Some("{\"type\":\"service_account\"}".into())
            })),
            transport: Some(recorded.clone()),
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
                    && group["deploymentIds"].as_array().unwrap().len() == 1
                    && catalogue
                        .deployment(group["deploymentIds"][0].as_str().unwrap())
                        .is_some_and(|deployment| deployment.get("slots").is_none())
            })
            .unwrap();
        group["publicModelId"] = json!("fixture-uninstalled-auth");
        let id = group["deploymentIds"][0].clone();
        let deployment = compiled["deployments"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|deployment| deployment["deploymentId"] == id)
            .unwrap();
        for operation in deployment["operations"].as_array_mut().unwrap() {
            operation["authProfile"] = profile.clone();
        }
        // Every other deployment is disabled, so any read of this credential
        // name could only be for the deployment under test.
        for other in compiled["deployments"].as_array_mut().unwrap() {
            if other["deploymentId"] != id {
                other["enabled"] = json!(false);
            }
        }
        compiled.as_object_mut().unwrap().remove("contentDigest");
        compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-provider-configuration.v1/content",
            &compiled
        ));
        let fixture = catalogue.with_compiled(compiled).unwrap();
        Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
        reads.lock().unwrap().clear();
        assert!(
            !engine
                .models()
                .iter()
                .any(|model| model == "fixture-uninstalled-auth")
        );
        let deployment = engine
            .inner
            .catalogue
            .deployment(id.as_str().unwrap())
            .unwrap()
            .clone();
        assert!(engine.credential(&deployment).is_none());
        let request = CanonicalResponseRequest::new("fixture-uninstalled-auth", "hello");
        assert!(
            engine
                .respond(request, CallOptions::default(), false)
                .await
                .is_err()
        );
        let credential = deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap();
        assert!(!reads.lock().unwrap().iter().any(|name| name == credential));
        assert!(recorded.0.lock().unwrap().is_empty());
    }
}

#[test]
fn every_committed_deployment_keeps_its_readiness() {
    let engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|_| Some("fixture-credential".into()))),
        ..Default::default()
    })
    .unwrap();
    let deployments = engine.inner.catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .clone();
    let ready = |check: &dyn Fn(&Value) -> bool| {
        deployments
            .iter()
            .filter(|deployment| check(deployment))
            .map(|deployment| deployment["deploymentId"].clone())
            .collect::<Vec<_>>()
    };
    let now = ready(&|deployment| engine.credential(deployment).is_some());
    let without_kind_check = ready(&|deployment| engine.endpoint(deployment).is_some());
    assert!(!now.is_empty());
    assert_eq!(now, without_kind_check);
}
