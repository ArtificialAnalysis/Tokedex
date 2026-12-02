use async_trait::async_trait;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::InvocationSecretRegistry;
use tokedex_core::ir::SensitiveReference;
use tokedex_core::ir::SensitiveValueResolver;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
struct PerCall {
    registry: Arc<InvocationSecretRegistry>,
    value: String,
}
impl SensitiveValueResolver for PerCall {
    fn resolve(&self, reference: &SensitiveReference) -> Result<String, RouterError> {
        assert_eq!(self.registry.resolve(reference)?, "registered-original");
        Ok(self.value.clone())
    }
}
struct Overlapping {
    barrier: tokio::sync::Barrier,
    sent: Mutex<Vec<String>>,
}
#[async_trait]
impl HttpTransport for Overlapping {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.sent
            .lock()
            .unwrap()
            .push(request.body["fixture_private"].as_str().unwrap().into());
        self.barrier.wait().await;
        let packet = json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
        if request.body["stream"] == true {
            Ok(HttpResponse::bytes(
                200,
                format!(
                    "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                    json!({"id":"native","choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":null}]}),
                    json!({"id":"native","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})
                ),
            ))
        } else {
            Ok(HttpResponse::bytes(200, packet.to_string()))
        }
    }
}
#[tokio::test]
async fn overlapping_canonical_calls_resolve_one_capability_only_through_their_own_resolver() {
    let registry = Arc::new(InvocationSecretRegistry::new());
    let reference = registry.store("registered-original");
    for streaming in [false, true] {
        let transport = Arc::new(Overlapping {
            barrier: tokio::sync::Barrier::new(2),
            sent: Mutex::new(vec![]),
        });
        let router = Router::new(RouterOptions {
            custom_models: vec![RouterCustomModel::new(
                "fixture-local",
                "http://localhost:1",
            )],
            credentials: Some(Arc::new(|_| None)),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let call = |value: &str| {
            let request=CanonicalResponseRequest::from_value(json!({"model":"fixture-local","input":"go","providerOptions":{"other":{"openai-compatible":{"fixture_private":reference}}}})).unwrap();
            let options = tokedex_engine::CallOptions {
                secrets: Some(Arc::new(PerCall {
                    registry: registry.clone(),
                    value: value.into(),
                })),
                sensitive_references: vec![reference.clone()],
                ..Default::default()
            };
            let router = &router;
            async move {
                if streaming {
                    let events = router
                        .with_options(options)
                        .stream(request)
                        .collect::<Vec<_>>()
                        .await;
                    assert!(events.into_iter().all(|event| event.is_ok()));
                } else {
                    router.with_options(options).respond(request).await.unwrap();
                }
            }
        };
        tokio::join!(call("call-a-value"), call("call-b-value"));
        let mut actual = transport.sent.lock().unwrap().clone();
        actual.sort();
        assert_eq!(actual, ["call-a-value", "call-b-value"]);
        assert_eq!(
            registry.resolve(&reference).unwrap(),
            "registered-original",
            "the caller still owns the registry after both calls"
        );
    }
}
