use futures::StreamExt;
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

use tokedex_catalogue::Catalogue;
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        let response = json!({"id":"native-fixture","status":"completed","output":[]});
        Ok(HttpResponse::bytes(
            200,
            if stream {
                format!(
                    "data: {}\n\n",
                    json!({"type":"response.completed","response":response})
                )
            } else {
                response.to_string()
            },
        ))
    }
}
fn selected() -> (String, String, String) {
    let c = Catalogue::bundled().unwrap();
    for group in c.compiled()["deploymentGroups"].as_array().unwrap() {
        if group["enabled"] != true
            || group["addressable"] == false
            || group["clientDialectId"] != "openai.responses"
        {
            continue;
        }
        for id in group["deploymentIds"].as_array().unwrap() {
            let d = c.deployment(id.as_str().unwrap()).unwrap();
            if d["operations"].as_array().unwrap().iter().any(|op| {
                op["effectiveBehaviorBindings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|binding| {
                        binding["behaviorContractId"]
                            == "behavior.openai.responses.explicit-cache-breakpoints.v1"
                    })
            }) {
                return (
                    group["publicModelId"].as_str().unwrap().into(),
                    d["upstreamModelId"].as_str().unwrap().into(),
                    d["credentialResolverRef"]["reference"]
                        .as_str()
                        .unwrap()
                        .into(),
                );
            }
        }
    }
    panic!("no admitted Responses cache operation")
}
fn request(model: &str) -> Value {
    json!({"model":model,"store":false,"fidelity":"strict","promptCache":{"mode":"explicit","ttl":"30m"},"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"reusable","promptCacheBreakpoint":{"type":"prompt_cache_breakpoint"}},{"type":"input_image","source":{"type":"base64","mediaType":"image/png","data":"AQID"},"promptCacheBreakpoint":{"type":"prompt_cache_breakpoint"}}]}]})
}
#[tokio::test]
async fn compiled_cache_claim_controls_native_markers_and_refuses_unreviewed_placements() {
    let (model, _, reference) = selected();
    for stream in [false, true] {
        let http = Arc::new(Recorded(Mutex::new(vec![])));
        let reference = reference.clone();
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(move |name| {
                if name == reference {
                    Some("obvious-fixture-key".into())
                } else {
                    None
                }
            })),
            transport: Some(http.clone()),
            ..Default::default()
        })
        .unwrap();
        let original = request(&model);
        let input = CanonicalResponseRequest::from_value(original.clone()).unwrap();
        if stream {
            let mut events = router.stream(input);
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            router.respond(input).await.unwrap();
        }
        assert_eq!(
            http.0.lock().unwrap()[0]["input"][0]["content"][0]["prompt_cache_breakpoint"],
            json!({"mode":"explicit"})
        );
        assert_eq!(
            http.0.lock().unwrap()[0]["input"][0]["content"][1]["prompt_cache_breakpoint"],
            json!({"mode":"explicit"})
        );
        for case in ["count", "part-ttl", "request-ttl", "raw"] {
            let mut invalid = original.clone();
            match case {
                "count" => {
                    invalid["input"][0]["content"] =
                        json!(vec![original["input"][0]["content"][0].clone(); 5])
                }
                "part-ttl" => {
                    invalid["input"][0]["content"][0]["promptCacheBreakpoint"]["ttl"] = json!("5m")
                }
                "request-ttl" => invalid["promptCache"]["ttl"] = json!("5m"),
                _ => {
                    invalid["extensions"] =
                        json!({"openai.responses":{"prompt_cache_breakpoint":{"mode":"explicit"}}})
                }
            }
            let input = CanonicalResponseRequest::from_value(invalid).unwrap();
            let refused = if stream {
                let mut events = router.stream(input);
                let mut error = false;
                while let Some(event) = events.next().await {
                    if event.is_err() {
                        error = true;
                        break;
                    }
                }
                error
            } else {
                router.respond(input).await.is_err()
            };
            assert!(refused, "{case}");
            assert_eq!(http.0.lock().unwrap().len(), 1, "{case}");
        }
    }
}
#[tokio::test]
async fn ordinary_factory_cannot_issue_compiled_cache_breakpoints() {
    let (_, model, _) = selected();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.transport = Some(http.clone());
    let provider = openai::openai(options).unwrap();
    assert!(
        provider
            .invoke(
                CanonicalResponseRequest::from_value(request(&model)).unwrap(),
                Default::default()
            )
            .await
            .is_err()
    );
    assert!(http.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_raw_extension_is_sent_to_openai_as_it_came() {
    let (model, _, reference) = selected();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(move |name| {
            (name == reference).then(|| "obvious-fixture-key".into())
        })),
        transport: Some(http.clone()),
        ..Default::default()
    })
    .unwrap();
    for raw in [
        json!({"store": true}),
        json!({"store": false, "fixture_field": 1}),
    ] {
        let request = json!({"model": model, "input": "Hi", "fidelity": "strict",
            "extensions": {"openai.responses": raw}});
        router
            .respond(CanonicalResponseRequest::from_value(request).unwrap())
            .await
            .unwrap();
        let sent = http.0.lock().unwrap().pop().unwrap();
        assert_eq!(sent.get("store"), raw.get("store"));
        assert_eq!(sent.get("fixture_field"), raw.get("fixture_field"));
    }
    // An omitted store stays omitted.
    let request = json!({"model": model, "input": "Hi"});
    router
        .respond(CanonicalResponseRequest::from_value(request).unwrap())
        .await
        .unwrap();
    assert!(http.0.lock().unwrap()[0].get("store").is_none());
}
