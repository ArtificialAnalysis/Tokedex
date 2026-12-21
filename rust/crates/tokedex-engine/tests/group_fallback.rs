//! Authored Group fallback walks preserve failure guards and file-account authority.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::EngineError as Error;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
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
    authority_with_source(|_| true)
}
fn authority_with_source(accepts: impl Fn(&Value) -> bool) -> (Value, String) {
    let c = Catalogue::bundled().unwrap();
    let mut authority = c.compiled().clone();
    let groups = authority["deploymentGroups"].as_array_mut().unwrap();
    let source =
        groups
            .iter()
            .position(|g| {
                g["enabled"] == true
                    && g["addressable"] != false
                    && accepts(g)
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
    common::narrow_authority(&mut authority, &[&model]);
    (authority, model)
}

fn search_router(required: &[&str], failures: Vec<u16>) -> (Router, Arc<Replay>, String) {
    let (authority, model) = authority_with_source(|group| {
        let capabilities = group["capabilities"].as_array().unwrap();
        required
            .iter()
            .all(|capability| capabilities.iter().any(|cap| cap == *capability))
    });
    let transport = Arc::new(Replay {
        calls: Mutex::new(vec![]),
        failures,
    });
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    (router, transport, model)
}

#[tokio::test]
async fn native_web_search_preserves_the_tool_alongside_none() {
    let (router, transport, model) =
        search_router(&["tools.web-search", "tools.hosted-tool-choice"], vec![]);
    for access in [false, true] {
        let request = CanonicalResponseRequest::from_value(json!({
            "model":model,"input":"hello","toolChoice":"none",
            "tools":[{"type":"web_search","extensions":{"openai.responses":{"external_web_access":access}}}]
        })).unwrap();
        router.respond(request).await.unwrap();
    }
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    for (call, access) in calls.iter().zip([false, true]) {
        assert_eq!(
            call.body["tools"],
            json!([{"type":"web_search","external_web_access":access}])
        );
        assert_eq!(call.body["tool_choice"], "none");
    }
}

#[tokio::test]
async fn hosted_search_must_not_be_hidden_inside_tool_lookup() {
    for capability in ["tools.cached-web-search", "tools.web-search"] {
        let (router, transport, model) = search_router(&[capability, "tools.tool-search"], vec![]);
        for fidelity in ["strict", "best_effort"] {
            let request = CanonicalResponseRequest::from_value(json!({
                "model":model,"input":"hello","store":false,"fidelity":fidelity,
                "tools":[{"type":"tool_search","config":{"tools":[{"type":"web_search"}]}}]
            }))
            .unwrap();
            let refusal = router.respond(request).await.unwrap_err();
            assert!(
                refusal.to_string().contains("Choose a compatible model"),
                "{refusal}"
            );
        }
        assert!(transport.calls.lock().unwrap().is_empty());
        let request = CanonicalResponseRequest::from_value(json!({
            "model":model,"input":"hello","store":false,
            "tools":[{"type":"tool_search","config":{}},
                {"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}}]
        })).unwrap();
        router.respond(request).await.unwrap();
        let calls = transport.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].body["tools"],
            json!([{"type":"tool_search"},{"type":"web_search","external_web_access":false}])
        );
    }
}

#[tokio::test]
async fn cached_search_cannot_fall_back_or_be_lost_on_a_follow_up() {
    for fidelity in ["strict", "best_effort"] {
        let (router, transport, model) = search_router(&["tools.cached-web-search"], vec![503]);
        let mut request = json!({
            "model":model,"input":"hello","fidelity":fidelity,"toolChoice":"auto",
            "tools":[{"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}}]
        });
        let create = |body: &Value| {
            router.respond(CanonicalResponseRequest::from_value(body.clone()).unwrap())
        };
        // The primary's 503 must not reach an incompatible fallback.
        let failure = create(&request).await.unwrap_err();
        assert!(
            matches!(&failure, Error::Router(error) if matches!(error.as_ref(),
                RouterError::Provider { status_code: Some(503), .. }
            )),
            "{failure}"
        );
        assert_eq!(transport.calls.lock().unwrap().len(), 1);
        let first = create(&request).await.unwrap();
        request["input"] = json!("next");
        request["previousResponseId"] = json!(first.id);
        request["toolChoice"] = json!("none");
        let refusal = create(&request).await.unwrap_err();
        assert!(
            refusal.to_string().contains("Choose a compatible model"),
            "{refusal}"
        );
        assert_eq!(transport.calls.lock().unwrap().len(), 2);
        request["toolChoice"] = json!("auto");
        create(&request).await.unwrap();
        let sent = transport.calls.lock().unwrap();
        assert_eq!(sent.len(), 3);
        for call in &*sent {
            assert_eq!(
                call.body["tools"],
                json!([{"type":"web_search","external_web_access":false}])
            );
            assert_eq!(call.body["tool_choice"], "auto");
        }
        assert_eq!(sent[2].body["previous_response_id"], "native");
    }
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
    let (authority, model) = authority();
    for stream in [false, true] {
        for (status, success) in [(503, true), (429, false)] {
            let transport = Arc::new(Replay {
                calls: Mutex::new(vec![]),
                failures: vec![status],
            });
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                })),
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
                && g["operations"][0]["providerDialectId"] == "openai.responses"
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
    common::narrow_authority(&mut compiled, &["fixture-branch-a"]);
    for stream in [false, true] {
        let replay = Arc::new(Replay {
            calls: Mutex::default(),
            failures: vec![503, 429],
        });
        let engine = Router::new(RouterOptions {
            authority: Some(compiled.clone()),
            transport: Some(replay.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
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
