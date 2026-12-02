//! Authored Group fallback walks preserve failure guards and file-account authority.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::EngineError as Error;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
struct Replay {
    calls: Mutex<Vec<HttpRequest>>,
    failures: Vec<u16>,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let attempt = self.calls.lock().unwrap().len();
        let stream = request.body["stream"] == true;
        let anthropic = request.provider == "anthropic";
        self.calls.lock().unwrap().push(request);
        if let Some(status) = self.failures.get(attempt) {
            return Ok(HttpResponse::bytes(*status, "{}"));
        }
        let response = if anthropic {
            json!({"id":"native","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else {
            json!({"id":"native","status":"completed","output":[{"type":"message","id":"m","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        };
        let packets = if anthropic {
            vec![
                json!({"type":"message_start","message":{"id":"native","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ]
        } else {
            vec![json!({"type":"response.completed","response":response})]
        };
        Ok(HttpResponse::bytes(
            200,
            if stream {
                packets
                    .iter()
                    .map(|p| format!("data: {p}\n\n"))
                    .collect::<String>()
            } else {
                response.to_string()
            },
        ))
    }
}
fn authority() -> (Value, String) {
    let c = Catalogue::bundled().unwrap();
    let mut authority = c.compiled().clone();
    let groups = authority["deploymentGroups"].as_array_mut().unwrap();
    let source =
        groups
            .iter()
            .position(|g| {
                g["enabled"] == true
                    && g["addressable"] != false
                    && g["clientDialectId"] == "openai.responses"
                    && g["deploymentIds"].as_array().unwrap().iter().all(|id| {
                        c.deployment(id.as_str().unwrap()).unwrap()["providerId"] == "openai"
                    })
            })
            .unwrap();
    let fallback = groups
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    c.deployment(id.as_str().unwrap()).unwrap()["providerId"] == "anthropic"
                })
        })
        .unwrap()["groupId"]
        .clone();
    let model = groups[source]["publicModelId"].as_str().unwrap().to_owned();
    groups[source]["routing"]["fallbackRules"] =
        json!([{"failureClassId":"provider-unavailable","fallbackGroupIds":[fallback]}]);
    groups[source]["routing"]["maxRequestNativeAttempts"] = json!(2);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (authority, model)
}
async fn execute(router: &Router, model: &str, stream: bool, file: bool) -> Result<(), Error> {
    let request=CanonicalResponseRequest::from_value(json!({"model":model,"store":false,"maxOutputTokens":128,"input":if file{json!([{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"file_id","fileId":"fixture-file"}}]}])}else{json!("ready?")}})).unwrap();
    if stream {
        let mut events = router.stream(request);
        while let Some(event) = events.next().await {
            event?;
        }
    } else {
        router.respond(request).await?;
    }
    Ok(())
}
#[tokio::test]
async fn group_fallback_dispatches_only_for_its_declared_failure() {
    for stream in [false, true] {
        for (status, success) in [(503, true), (429, false)] {
            let (authority, model) = authority();
            let transport = Arc::new(Replay {
                calls: Mutex::new(vec![]),
                failures: vec![status],
            });
            let router = Router::new(RouterOptions {
                authority: Some(authority),
                credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let result = execute(&router, &model, stream, false).await;
            assert_eq!(result.is_ok(), success, "{result:?}");
            let calls = transport.calls.lock().unwrap();
            assert_eq!(calls.len(), if success { 2 } else { 1 });
            if success {
                assert_eq!(calls[1].provider, "anthropic");
            }
        }
    }
}
#[tokio::test]
async fn file_account_binding_includes_unready_fallbacks() {
    let (authority, model) = authority();
    let c = Catalogue::bundled().unwrap();
    let reference = c.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["providerId"] == "openai")
        .unwrap()["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let transport = Arc::new(Replay {
        calls: Mutex::new(vec![]),
        failures: vec![503],
    });
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            (name == reference).then(|| "fixture-key".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let error = execute(&router, &model, false, true).await.unwrap_err();
    assert!(
        matches!(error,Error::Router(ref e) if serde_json::to_string(&e.to_data()).unwrap().contains("router.file_reference.ambiguous_owner")),
        "{error:?}"
    );
    assert!(transport.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn changed_failure_class_stops_the_sibling_walk_before_a_third_dispatch() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut compiled = catalogue.compiled().clone();
    let groups = compiled["deploymentGroups"].as_array_mut().unwrap();
    let mut root = groups
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["totalNativeAttemptCeiling"] == 1
                && g["operation"]["providerDialectId"] == "openai.responses"
                && g["deploymentIds"]
                    .as_array()
                    .is_some_and(|ids| ids.len() == 1)
                // The fixture credential fills no endpoint slot, so every member needs none.
                && g["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    catalogue.deployment(id.as_str().unwrap()).unwrap()["slotResolverRefs"].is_null()
                })
        })
        .unwrap()
        .clone();
    for id in ["fixture-branch-b", "fixture-branch-c"] {
        let mut helper = root.clone();
        helper["groupId"] = json!(id);
        helper["publicModelId"] = json!(id);
        groups.push(helper);
    }
    root["groupId"] = json!("fixture-branch-a");
    root["publicModelId"] = root["groupId"].clone();
    root["routing"]["fallbackRules"] = json!([{"failureClassId":"provider-unavailable","fallbackGroupIds":["fixture-branch-b","fixture-branch-c"]}]);
    root["routing"]["maxRequestNativeAttempts"] = json!(3);
    groups.push(root);
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    for stream in [false, true] {
        let replay = Arc::new(Replay {
            calls: Mutex::default(),
            failures: vec![503, 429],
        });
        let engine = Router::new(RouterOptions {
            authority: Some(compiled.clone()),
            transport: Some(replay.clone()),
            credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
            ..Default::default()
        })
        .unwrap();
        let error = execute(&engine, "fixture-branch-a", stream, false)
            .await
            .unwrap_err();
        assert!(
            matches!(error, Error::Router(error) if matches!(*error, RouterError::Provider { status_code: Some(429), .. }))
        );
        assert_eq!(replay.calls.lock().unwrap().len(), 2);
    }
}
