//! Provider-owned file references stay on the account whose store can read them.
use async_trait::async_trait;
use serde_json::json;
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

#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        let response = if request.body.get("messages").is_some() {
            json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        } else {
            json!({"id":"native","status":"completed","output":[{"type":"message","id":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        };
        self.0.lock().unwrap().push(request);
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
fn issue_code(error: &Error) -> Vec<String> {
    let value = match error {
        Error::Router(error) => serde_json::to_value(error.to_data()).unwrap(),
        other => panic!("expected fidelity refusal: {other:?}"),
    };
    value["issues"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|issue| issue["code"].as_str().map(str::to_owned))
        .collect()
}
fn file(model: &str, owner: Option<&str>) -> CanonicalResponseRequest {
    let mut source = json!({"type":"file_id","fileId":"fixture-file"});
    if let Some(owner) = owner {
        source["provider"] = json!(owner);
    }
    CanonicalResponseRequest::from_value(json!({"model":model,"store":false,"maxOutputTokens":128,"input":[{"type":"message","role":"user","content":[{"type":"input_file","source":source}]}]})).expect("the public canonical source supports its provider owner")
}
fn cross_provider_model() -> String {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    catalogue
        .model_groups()
        .iter()
        .find(|model| {
            model["enabled"] == true
                && model["clientDialects"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|cell| {
                        if cell["clientDialectId"] != "openai.responses" {
                            return false;
                        }
                        let providers = cell["candidates"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .filter_map(|candidate| {
                                let group = compiled["deploymentGroups"]
                                    .as_array()?
                                    .iter()
                                    .find(|group| group["groupId"] == candidate["groupId"])?;
                                let deployment = compiled["deployments"].as_array()?.iter().find(
                                    |deployment| {
                                        deployment["deploymentId"] == group["deploymentIds"][0]
                                    },
                                )?;
                                deployment["providerId"].as_str()
                            })
                            .collect::<std::collections::BTreeSet<_>>();
                        providers.contains("openai") && providers.contains("anthropic")
                    })
        })
        .expect("installed cross-provider ModelGroup")["publicModelId"]
        .as_str()
        .unwrap()
        .into()
}
#[tokio::test]
async fn names_the_unsupported_input_before_dispatch() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["publicModelId"].is_string()
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"]
                    .as_array()
                    .is_some_and(|ids| ids.len() == 1)
                && g["capabilities"].as_array().is_some_and(|caps| {
                    !caps
                        .iter()
                        .any(|cap| cap == "input.image" || cap == "input.file")
                })
        })
        .expect("a text-only address");
    let model = group["publicModelId"].as_str().unwrap();
    let recorded = Arc::new(Recorded::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_: &str| Some("fixture-key".into()))),
        transport: Some(recorded.clone()),
        ..Default::default()
    })
    .unwrap();
    let image = CanonicalResponseRequest::from_value(json!({"model":model,"store":false,"input":[{"type":"message","role":"user","content":[{"type":"input_image","source":{"type":"url","url":"https://example.invalid/image.png"}}]}]})).unwrap();
    for (request, expected) in [
        (image, "input.image"),
        (file(model, None), "file reference"),
    ] {
        let error = router.respond(request).await.unwrap_err();
        let Error::Router(error) = error else {
            panic!("expected an input refusal")
        };
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert!(
            data["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|issue| issue["feature"]
                    .as_str()
                    .is_some_and(|f| f.contains(expected))),
            "{data}"
        );
        assert!(!data.to_string().contains("fixture-file"));
    }
    assert!(recorded.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn unowned_file_reference_refuses_an_ambiguous_model_before_dispatch() {
    for stream in [false, true] {
        let recorded = Arc::new(Recorded::default());
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            transport: Some(recorded.clone()),
            ..Default::default()
        })
        .unwrap();
        let request = file(&cross_provider_model(), None);
        let error = if stream {
            let mut events = router.stream(request);
            let mut failure = None;
            while let Some(event) = events.next().await {
                if let Err(error) = event {
                    failure = Some(error);
                    break;
                }
            }
            failure.expect("an unowned file cannot choose among accounts")
        } else {
            router
                .respond(request)
                .await
                .expect_err("an unowned file cannot choose among accounts")
        };
        assert!(
            issue_code(&error)
                .iter()
                .any(|code| code == "router.file_reference.ambiguous_owner"),
            "{error:?}"
        );
        assert!(recorded.0.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn a_provider_pin_leaves_only_its_accounts_to_own_an_unowned_file() {
    for stream in [false, true] {
        let recorded = Arc::new(Recorded::default());
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            transport: Some(recorded.clone()),
            ..Default::default()
        })
        .unwrap()
        .with_options(tokedex_engine::CallOptions {
            providers: Some(vec!["openai".into()]),
            ..Default::default()
        });
        let request = file(&cross_provider_model(), None);
        if stream {
            let mut events = router.stream(request);
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            router.respond(request).await.unwrap();
        }
        let calls = recorded.0.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].provider, "openai");
    }
}
#[test]
fn canonical_and_flat_sources_retain_provider_ownership() {
    let request = file("fixture", Some("openai"));
    assert_eq!(
        serde_json::to_value(request).unwrap()["input"][0]["content"][0]["source"]["provider"],
        "openai"
    );
    let request: tokedex_core::types::ChatRequest=serde_json::from_value(json!({"model":"fixture","messages":[{"role":"user","content":[{"type":"file","source":{"type":"file_id","fileId":"fixture-file","provider":"anthropic"}}]}]})).expect("the typed Chat API carries an owned file ID");
    assert_eq!(
        serde_json::to_value(request).unwrap()["messages"][0]["content"][0]["source"]["provider"],
        "anthropic"
    );
}

#[tokio::test]
async fn unavailable_file_owner_cannot_be_replaced_by_a_ready_sibling() {
    let recorded = Arc::new(Recorded::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (name == "ANTHROPIC_API_KEY").then(|| "fixture-key".into())
        })),
        transport: Some(recorded.clone()),
        ..Default::default()
    })
    .unwrap();
    let error = router
        .respond(file(&cross_provider_model(), Some("openai")))
        .await
        .unwrap_err();
    assert!(
        issue_code(&error)
            .iter()
            .any(|code| code == "router.file_reference.incompatible_route"),
        "{error}"
    );
    assert!(recorded.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn explicit_file_owner_selects_only_that_provider_without_changing_input() {
    for stream in [false, true] {
        let transport = Arc::new(Recorded::default());
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let request = file(&cross_provider_model(), Some("openai"));
        let original = serde_json::to_value(&request).unwrap();
        if stream {
            let mut events = router.stream(request.clone());
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            router.respond(request.clone()).await.unwrap();
        }
        assert_eq!(serde_json::to_value(request).unwrap(), original);
        let calls = transport.0.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].provider, "openai");
        assert_eq!(
            calls[0].body["input"][0]["content"][0],
            json!({"type":"input_file","file_id":"fixture-file"})
        );
    }
}
struct AnthropicRecorded(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for AnthropicRecorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let count = request.url.ends_with("count_tokens");
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200,if count{json!({"input_tokens":13})}else{json!({"id":"native","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})}.to_string()))
    }
}
#[tokio::test]
async fn anthropic_file_ids_use_native_files_beta_in_invoke_and_count() {
    use tokedex_core::provider::Provider;
    let model = Catalogue::bundled().unwrap().facts()["anthropic"]["ceilings"]
        .as_array()
        .unwrap()[0][0]
        .as_str()
        .unwrap()
        .to_owned();
    let transport = Arc::new(AnthropicRecorded(Mutex::new(vec![])));
    let mut options = tokedex_anthropic::AnthropicOptions::new("fixture-key");
    options.transport = Some(transport.clone());
    options.max_output_tokens = Some(128);
    options.anthropic_beta = Some(vec!["fixture-static-beta".into()]);
    let provider = tokedex_anthropic::anthropic(options).unwrap();
    let mut request = file(&model, Some("anthropic"));
    request.provider_options = serde_json::from_value(
        json!({"anthropic":{"betas":["fixture-request-beta","files-api-2025-04-14"]}}),
    )
    .unwrap();
    provider
        .invoke(request.clone(), Default::default())
        .await
        .unwrap();
    assert_eq!(
        provider
            .count_input_tokens(request, Default::default())
            .await
            .unwrap(),
        Some(13)
    );
    let calls = transport.0.lock().unwrap();
    assert_eq!(calls.len(), 2);
    for call in calls.iter() {
        assert_eq!(
            call.headers
                .keys()
                .filter(|name| name.eq_ignore_ascii_case("anthropic-beta"))
                .count(),
            1
        );
        assert_eq!(
            call.body["messages"][0]["content"][0],
            json!({"type":"document","source":{"type":"file","file_id":"fixture-file"}})
        );
        assert_eq!(
            call.headers["anthropic-beta"],
            "fixture-static-beta,fixture-request-beta,files-api-2025-04-14"
        );
    }
}

struct ContinuationRecorded {
    calls: Mutex<Vec<HttpRequest>>,
    tool: bool,
}
#[async_trait]
impl HttpTransport for ContinuationRecorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.calls.lock().unwrap().push(request);
        let output = if self.tool {
            json!([{"type":"function_call","id":"native-call","call_id":"call_fixture","name":"lookup","arguments":"{}","status":"completed"}])
        } else {
            json!([{"type":"message","id":"native-message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}])
        };
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"native-response","status":"completed","output":output}).to_string(),
        ))
    }
}
#[tokio::test]
async fn file_owner_cannot_move_stored_or_tool_lease_continuations_to_another_account() {
    for stored in [false, true] {
        let transport = Arc::new(ContinuationRecorded {
            calls: Mutex::new(vec![]),
            tool: !stored,
        });
        let router = Router::new(RouterOptions {
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        let model = cross_provider_model();
        let mut first = serde_json::to_value(file(&model, Some("openai"))).unwrap();
        first["store"] = json!(stored);
        let first = router
            .respond(CanonicalResponseRequest::from_value(first).unwrap())
            .await
            .unwrap();
        let mut next = serde_json::to_value(file(&model, Some("anthropic"))).unwrap();
        if stored {
            next["previousResponseId"] = json!(first.id);
        } else {
            let mut input = serde_json::to_value(first.output)
                .unwrap()
                .as_array()
                .unwrap()
                .clone();
            input.push(
                json!({"type":"function_call_output","callId":"call_fixture","output":"done"}),
            );
            input.extend(next["input"].as_array().unwrap().clone());
            next["input"] = json!(input);
        }
        let error = router
            .respond(CanonicalResponseRequest::from_value(next).unwrap())
            .await
            .unwrap_err();
        assert!(
            issue_code(&error)
                .iter()
                .any(|code| code == "router.file_reference.affinity_conflict"),
            "stored={stored}: {error:?}"
        );
        let calls = transport.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].provider, "openai");
    }
}

#[tokio::test]
async fn anthropic_protocol_headers_are_owned_by_typed_options_case_insensitively() {
    use tokedex_core::provider::Provider;
    let model = Catalogue::bundled().unwrap().facts()["anthropic"]["ceilings"]
        .as_array()
        .unwrap()[0][0]
        .as_str()
        .unwrap()
        .to_owned();
    let recorded = Arc::new(AnthropicRecorded(Mutex::new(vec![])));
    let mut options = tokedex_anthropic::AnthropicOptions::new("obvious-fixture-key");
    options.transport = Some(recorded.clone());
    options.max_output_tokens = Some(128);
    options.anthropic_beta = Some(vec!["fixture-static-beta".into()]);
    options.anthropic_version = Some("fixture-owned-version".into());
    options.headers = Some(vec![
        ("Anthropic-Beta".into(), "ignored-beta".into()),
        ("Anthropic-Version".into(), "ignored-version".into()),
        ("X-Api-Key".into(), "ignored-key".into()),
        ("Content-Type".into(), "ignored-content-type".into()),
    ]);
    let provider = tokedex_anthropic::anthropic(options).unwrap();
    let mut request = file(&model, Some("anthropic"));
    request.provider_options =
        serde_json::from_value(json!({"anthropic":{"betas":["fixture-request-beta"]}})).unwrap();
    provider.invoke(request, Default::default()).await.unwrap();
    let calls = recorded.0.lock().unwrap();
    let headers = &calls[0].headers;
    assert_eq!(
        headers["anthropic-beta"],
        "fixture-static-beta,fixture-request-beta,files-api-2025-04-14"
    );
    assert_eq!(headers["anthropic-version"], "fixture-owned-version");
    assert_eq!(headers["x-api-key"], "obvious-fixture-key");
    assert_eq!(headers["content-type"], "application/json");
    assert!(!serde_json::to_string(headers).unwrap().contains("ignored-"));
}

#[tokio::test]
async fn an_unadmitted_model_group_names_the_request_control_before_file_affinity() {
    let transport = Arc::new(Recorded::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut value = serde_json::to_value(file(&cross_provider_model(), Some("anthropic"))).unwrap();
    value["maxOutputTokens"] = json!(2_147_483_647);
    value["fidelity"] = json!("strict");
    let request = CanonicalResponseRequest::from_value(value).unwrap();
    let mut stream = router.stream(request.clone());
    let streamed = stream.next().await.expect("request refusal").unwrap_err();
    assert!(stream.next().await.is_none());
    let buffered = router.respond(request).await.unwrap_err();
    for error in [streamed, buffered] {
        let Error::Router(error) = error else {
            panic!("expected request refusal: {error:?}")
        };
        let detail = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(detail["issues"][0]["path"], "$.maxOutputTokens", "{detail}");
    }
    assert!(transport.0.lock().unwrap().is_empty());
}
