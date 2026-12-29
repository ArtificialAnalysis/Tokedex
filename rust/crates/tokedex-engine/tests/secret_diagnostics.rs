//! Request-local secrets are sent once and remain absent from HTTP/body diagnostics.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokedex_catalogue::Catalogue;
use tokedex_core::{
    errors::{NetworkErrorSubkind, RouterError},
    ir::{CanonicalResponseRequest, InvocationSecretRegistry},
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_engine::{CallOptions, CompiledEngine, EngineError, EngineOptions};
struct Echo {
    body_failure: bool,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Echo {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert_eq!(request.body["fixture_private"], "obvious-body-secret");
        self.requests.lock().unwrap().push(request.clone());
        if self.body_failure {
            return Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: Box::pin(futures::stream::once(async move {
                    Err(RouterError::Network {
                        admitted_fidelity: None,

                        subkind: NetworkErrorSubkind::Other,
                        provider: request.provider,
                        model: request.model,
                        message: "bystander obvious-body-secret obvious-provider-key".into(),
                        source: None,
                    })
                })),
            });
        }
        Ok(HttpResponse::bytes(400,json!({"error":{"message":"bystander obvious-body-secret obvious-provider-key","code":"bystander obvious-body-secret","type":"bystander"},"request_id":"obvious-body-secret"}).to_string()))
    }
}
/// A model on one Chat host that takes raw options.
fn public_model() -> String {
    let catalogue = Catalogue::bundled().unwrap();
    let definitions = &catalogue.compiled()["deployments"];
    catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["clientDialectId"] == "openai.chat-completions"
                && group["enabled"] == true
                && group["totalNativeAttemptCeiling"] == 1
                && group["publicModelId"].is_string()
                && group["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    definitions.as_array().unwrap().iter().any(|deployment| {
                        deployment["deploymentId"] == *id
                            && deployment["operations"][0]["providerDialectId"]
                                == "openai.chat-completions"
                            && tokedex_codecs::canonical::chat_wire_host(
                                deployment["providerId"].as_str().unwrap(),
                            )
                            .unwrap()
                            .is_none()
                    })
                })
        })
        .unwrap()["publicModelId"]
        .as_str()
        .unwrap()
        .into()
}
#[tokio::test]
async fn buffered_and_streamed_attempt_diagnostics_scrub_only_their_resolved_secrets() {
    for (streamed, body_failure) in [(false, false), (true, false), (true, true)] {
        let transport = Arc::new(Echo {
            body_failure,
            requests: Mutex::new(vec![]),
        });
        let engine = CompiledEngine::new(EngineOptions {
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-provider-key".into())
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let secrets = Arc::new(InvocationSecretRegistry::new());
        let reference = secrets.store("obvious-body-secret");
        let request=CanonicalResponseRequest::from_value(json!({"model":public_model(),"input":"hello","providerOptions":{"other":{"openai":{"fixture_private":reference}}}})).unwrap();
        let options = CallOptions {
            secrets: Some(secrets),
            sensitive_references: vec![reference],
            ..Default::default()
        };
        let error = if streamed {
            engine
                .stream(request, options, false)
                .filter_map(|event| futures::future::ready(event.err()))
                .next()
                .await
                .expect("stream must fail")
        } else {
            engine.respond(request, options, false).await.unwrap_err()
        };
        let EngineError::Router(error) = error else {
            panic!("expected classified provider or transport error")
        };
        let visible = serde_json::to_string(&error.to_data()).unwrap();
        assert!(
            visible.contains("bystander"),
            "{streamed}/{body_failure}: {visible}"
        );
        assert!(!visible.contains("obvious-body-secret"));
        assert!(!visible.contains("obvious-provider-key"));
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}
