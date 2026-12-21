//! Unsupported retention markers cannot silently disappear from nested tool declarations.
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiOptions;

struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"native-fixture","status":"completed","output":[]}).to_string(),
        ))
    }
}
#[tokio::test]
async fn nested_tool_cache_markers_refuse_strict_and_disclose_best_effort_drop() {
    let marker = json!({"type":"prompt_cache_breakpoint"});
    let nested = json!({"type":"function","name":"lookup","parameters":{"type":"object","properties":{}},"promptCacheBreakpoint":marker});
    for history in [false, true] {
        let http = Arc::new(Recorded(Mutex::new(vec![])));
        let mut options = OpenAiOptions::new("obvious-fixture-key");
        options.transport = Some(http.clone());
        let provider = openai::openai(options).unwrap();
        for policy in ["strict", "best_effort"] {
            let mut request = json!({"model":"fixture-model","input":"ordinary","fidelity":policy});
            if history {
                request["input"] =
                    json!([{"type":"additional_tools","role":"user","tools":[nested]}]);
            } else {
                request["tools"] =
                    json!([{"type":"namespace","config":{"name":"fixture","tools":[nested]}}]);
            }
            let result = provider
                .invoke(
                    CanonicalResponseRequest::from_value(request).unwrap(),
                    Default::default(),
                )
                .await;
            if policy == "strict" {
                assert!(result.is_err());
                assert!(http.0.lock().unwrap().is_empty());
            } else {
                let result = serde_json::to_value(result.unwrap()).unwrap();
                assert!(
                    result.to_string().contains("prompt-cache breakpoint"),
                    "{result}"
                );
                assert_eq!(http.0.lock().unwrap().len(), 1);
                assert!(
                    !http.0.lock().unwrap()[0]
                        .to_string()
                        .contains("promptCacheBreakpoint")
                );
            }
        }
    }
}

#[tokio::test]
async fn compiled_additional_tool_declarations_keep_their_narrow_native_contract() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && group["capabilities"].as_array().is_some_and(|values| {
                    values
                        .iter()
                        .any(|value| value == "tools.namespaced-custom-roundtrip")
                })
        })
        .expect("a native namespaced declaration Group");
    let deployment = catalogue
        .deployment(group["deploymentIds"][0].as_str().unwrap())
        .unwrap();
    let key = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let router = Router::new(RouterOptions {
        transport: Some(http.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == key).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let mut request = json!({"model":group["publicModelId"],"fidelity":"best_effort","input":[{"type":"additional_tools","role":"developer","tools":[{"type":"namespace","config":{"name":"fixture","description":"Fixture namespace.","tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]}}]}]});
    router
        .respond(CanonicalResponseRequest::from_value(request.clone()).unwrap())
        .await
        .unwrap();
    let mut nested = request.clone();
    let function = nested["input"][0]["tools"][0]["config"]["tools"][0].clone();
    nested["input"][0]["tools"][0]["config"]["tools"] = json!([{"type":"namespace","config":{"name":"inner","description":"Inner namespace.","tools":[function]}}]);
    router
        .respond(CanonicalResponseRequest::from_value(nested).unwrap())
        .await
        .unwrap();
    request["input"][0]["tools"][0]["config"]["tools"][0]["promptCacheBreakpoint"] =
        json!({"type":"prompt_cache_breakpoint"});
    for policy in ["strict", "best_effort"] {
        request["fidelity"] = json!(policy);
        assert!(
            router
                .respond(CanonicalResponseRequest::from_value(request.clone()).unwrap())
                .await
                .is_err(),
            "{policy}"
        );
        assert_eq!(http.0.lock().unwrap().len(), 2, "{policy}");
    }
}
