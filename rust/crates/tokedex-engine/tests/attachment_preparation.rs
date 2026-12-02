//! SDK attachments are prepared before inference on the selected native wire.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::transport::HttpMethod;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
#[derive(Default)]
struct Replay(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let get = request.method == HttpMethod::Get;
        let google = request.provider == "google";
        let responses = request.body.get("input").is_some();
        let stream =
            request.body["stream"] == true || request.url.contains("streamGenerateContent");
        self.0.lock().unwrap().push(request);
        if get {
            let pdf = self.0.lock().unwrap().last().unwrap().url.ends_with(".pdf");
            return Ok(HttpResponse::bytes(
                200,
                if pdf {
                    b"%PDF-fixture".to_vec()
                } else {
                    b"\x89PNG\r\n\x1a\nfixture".to_vec()
                },
            ));
        }
        let value = if responses {
            json!({"id":"native","status":"completed","output":[{"id":"message","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        } else if google {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}]})
        } else {
            json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        Ok(HttpResponse::bytes(
            200,
            if stream {
                let packet = if responses {
                    json!({"type":"response.completed","response":value})
                } else {
                    value
                };
                format!("data: {packet}\n\ndata: [DONE]\n\n")
            } else {
                value.to_string()
            },
        ))
    }
}
struct ProviderHeaders(Arc<Replay>);
#[async_trait]
impl HttpTransport for ProviderHeaders {
    async fn send(
        &self,
        mut request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        request.headers.insert(
            "x-provider-wrapper".into(),
            "obvious-provider-credential".into(),
        );
        self.0.send(request, context).await
    }
}

fn request(model: &Value, source: Value) -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({"model":model,"store":false,"maxOutputTokens":128,"input":[{"type":"message","role":"user","content":[{"type":"input_image","source":source}]}]})).unwrap()
}
async fn call(
    router: &Router,
    request: CanonicalResponseRequest,
    stream: bool,
) -> Result<(), Error> {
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
fn group_for(capability: &str) -> (Value, String) {
    let c = Catalogue::bundled().unwrap();
    let group = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"].as_array().unwrap().iter().any(|id| {
                    c.deployment(id.as_str().unwrap()).unwrap()["operations"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|op| {
                            op["effectiveBehaviorBindings"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|binding| {
                                    c.registries()["behaviorContract"]["behaviorContracts"]
                                        .as_array()
                                        .unwrap()
                                        .iter()
                                        .any(|definition| {
                                            definition["behaviorContractId"]
                                                == binding["behaviorContractId"]
                                                && definition["capabilityId"] == capability
                                        })
                                })
                        })
                })
        })
        .unwrap()
        .clone();
    let deployment = c
        .deployment(group["deploymentIds"][0].as_str().unwrap())
        .unwrap();
    (
        group,
        deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .into(),
    )
}
#[tokio::test]
async fn background_execution_is_refused_before_custom_transport() {
    for stream in [false, true] {
        for extension in [false, true] {
            let transport = Arc::new(Replay::default());
            let router = Router::new(RouterOptions {
                transport: Some(transport.clone()),
                custom_models: vec![RouterCustomModel::new(
                    "fixture-local",
                    "https://fixture.example.test",
                )],
                ..Default::default()
            })
            .unwrap();
            let mut value = json!({"model":"fixture-local","input":"hello"});
            if extension {
                value["extensions"] = json!({"openai.responses":{"background":true}});
            } else {
                value["background"] = json!(true);
            }
            let error = call(
                &router,
                CanonicalResponseRequest::from_value(value).unwrap(),
                stream,
            )
            .await
            .expect_err("this release cannot own background work");
            assert!(
                matches!(error,Error::Gateway(ref error) if error.kind==GatewayErrorKind::BadRequest&&error.message=="background execution is not implemented by this release"),
                "{error:?}"
            );
            assert!(transport.0.lock().unwrap().is_empty());
        }
    }
}
#[tokio::test]
async fn inline_only_images_are_fetched_without_provider_auth_and_sent_as_bytes() {
    let (group, credential) = group_for("input.image.inline-only");
    for stream in [false, true] {
        let transport = Arc::new(Replay::default());
        let documents = Arc::new(Replay::default());
        let reference = credential.clone();
        let router = Router::new(tokedex_engine::EngineOptions {
            transport: Some(Arc::new(ProviderHeaders(transport.clone()))),
            document_transport: Some(documents.clone()),
            credentials: Some(Arc::new(move |name| {
                (name == reference).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        call(
            &router,
            request(
                &group["publicModelId"],
                json!({"type":"url","url":"https://images.example.test/picture.png"}),
            ),
            stream,
        )
        .await
        .unwrap();
        let calls = transport.0.lock().unwrap();
        let reads = documents.0.lock().unwrap();
        assert_eq!(reads.len(), 1, "one bounded attachment GET");
        assert_eq!(reads[0].method, HttpMethod::Get);
        assert_eq!(reads[0].provider, "document");
        assert!(!reads[0].headers.contains_key("authorization"));
        assert!(!reads[0].headers.contains_key("x-provider-wrapper"));
        assert_eq!(calls.len(), 1, "only inference uses the provider wrapper");
        assert_eq!(calls[0].method, HttpMethod::Post);
        assert_eq!(
            calls[0].headers["x-provider-wrapper"],
            "obvious-provider-credential"
        );
        assert_eq!(
            calls[0].body["messages"][0]["content"][0]["image_url"]["url"],
            "data:image/png;base64,iVBORw0KGgpmaXh0dXJl"
        );
    }
}
#[tokio::test]
async fn canonical_data_url_is_inline_on_google_without_fetching() {
    let c = Catalogue::bundled().unwrap();
    let deployment = c.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["providerId"] == "google" && d["enabled"] == true)
        .unwrap();
    let group = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .contains(&deployment["deploymentId"])
        })
        .unwrap();
    let reference = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    for stream in [false, true] {
        let transport = Arc::new(Replay::default());
        let reference = reference.clone();
        let router = Router::new(RouterOptions {
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(move |name| {
                (name == reference).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        call(
            &router,
            request(
                &group["publicModelId"],
                json!({"type":"url","url":"data:image/png;charset=utf-8;base64,AQID"}),
            ),
            stream,
        )
        .await
        .unwrap();
        let calls = transport.0.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].body["contents"][0]["parts"][0],
            json!({"inlineData":{"mimeType":"image/png","data":"AQID"}})
        );
    }
}

#[tokio::test]
async fn inline_image_preparation_refuses_private_urls_and_preserves_provider_file_urls() {
    let (group, reference) = group_for("input.image.inline-only");
    for (url, accepted) in [
        ("https://127.0.0.1/private.png", false),
        ("ms://fixture-provider-file", true),
    ] {
        let transport = Arc::new(Replay::default());
        let reference = reference.clone();
        let router = Router::new(RouterOptions {
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(move |name| {
                (name == reference).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        let result = call(
            &router,
            request(&group["publicModelId"], json!({"type":"url","url":url})),
            false,
        )
        .await;
        assert_eq!(result.is_ok(), accepted, "{url}: {result:?}");
        let calls = transport.0.lock().unwrap();
        assert_eq!(calls.len(), usize::from(accepted));
        if accepted {
            assert_eq!(
                calls[0].body["messages"][0]["content"][0]["image_url"]["url"],
                url
            );
        }
    }
}

fn routed_authority() -> (Value, String) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let groups = authority["deploymentGroups"].as_array().unwrap();
    let admits = |group: &Value, capability: &str| {
        group["capabilities"]
            .as_array()
            .is_some_and(|capabilities| capabilities.iter().any(|held| held == capability))
    };
    // The Group this picks has to serve every carrier the case sends, on both
    // stream values, or the pick drifts onto a member that cannot. The
    // tool-pdf carrier sends a function_call and a function_call_output
    // carrying the PDF, so the helper the input.file route points at binds the
    // function roundtrip as well as the file input; both the addressable Group
    // and that helper stream, because every carrier runs twice. Requiring only
    // that an input.file route exists picks the first chat Group that routes
    // files at all, and a Group whose helper binds no tool capability serves
    // that route just as well. The helper is resolved inside the predicate for
    // that reason: its capabilities decide the pick, not just its existence.
    let routes_files_for_tools = |group: &Value| {
        group["routing"]["capabilityRoutes"]
            .as_array()
            .is_some_and(|routes| {
                routes.iter().any(|route| {
                    route["capabilityId"] == "input.file"
                        && groups.iter().any(|helper| {
                            helper["groupId"] == route["groupId"]
                                && admits(helper, "tools.function-roundtrip")
                                && admits(helper, "streaming.lifecycle")
                        })
                })
            })
    };
    let source = groups
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operation"]["providerDialectId"] == "openai.chat-completions"
                && admits(group, "streaming.lifecycle")
                && routes_files_for_tools(group)
        })
        .unwrap()
        .clone();
    let helper = source["routing"]["capabilityRoutes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|route| route["capabilityId"] == "input.file")
        .unwrap()["groupId"]
        .clone();
    let model = "fixture-routed-attachments".to_owned();
    for group in authority["deploymentGroups"].as_array_mut().unwrap() {
        if group["groupId"] == source["groupId"] || group["groupId"] == helper {
            group["publicModelId"] = json!(model);
        }
    }
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (authority, model)
}
#[tokio::test]
async fn capability_routes_read_tool_and_prompt_files_but_keep_images_and_text_on_chat() {
    for stream in [false, true] {
        for carrier in ["tool-pdf", "prompt-pdf", "image-file", "text-file"] {
            let (authority, model) = routed_authority();
            let transport = Arc::new(Replay::default());
            let router = Router::new(RouterOptions {
                authority: Some(authority),
                credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let pdf = json!({"type":"input_file","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERi0="}});
            let mut request = json!({"model":model,"store":false,"maxOutputTokens":128,"input":[]});
            if carrier == "tool-pdf" {
                request["input"] = json!([{"type":"function_call","callId":"call_fixture","callIdSource":"provider","name":"lookup","arguments":"{}","assistantMessageId":"assistant-fixture"},{"type":"function_call_output","callId":"call_fixture","output":[pdf]}]);
            } else if carrier == "prompt-pdf" {
                request["prompt"] = json!({"id":"pmpt_fixture","variables":{"document":{"type":"input_file","file_data":"data:application/pdf;base64,JVBERi0="}}});
            } else {
                let media = if carrier == "image-file" {
                    "image/png"
                } else {
                    "text/plain"
                };
                request["input"] = json!([{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"base64","mediaType":media,"data":"SGk="}}]}]);
            }
            call(
                &router,
                CanonicalResponseRequest::from_value(request).unwrap(),
                stream,
            )
            .await
            .unwrap_or_else(|error| panic!("{carrier}/{stream}: {error:?}"));
            let calls = transport.0.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(
                calls[0].body.get("input").is_some(),
                carrier.ends_with("pdf"),
                "{carrier}/{stream}"
            );
        }
    }
}

#[tokio::test]
async fn pdf_preparation_uses_the_isolated_document_transport_before_inference() {
    let catalogue = Catalogue::bundled().unwrap();
    let model = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operation"]["providerDialectId"] == "openai.chat-completions"
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|cap| cap == "input.file")
        })
        .expect("a reviewed Chat-native file Group")["publicModelId"]
        .clone();
    for streamed in [false, true] {
        let provider = Arc::new(Replay::default());
        let documents = Arc::new(Replay::default());
        let router = Router::new(RouterOptions {
            transport: Some(Arc::new(ProviderHeaders(provider.clone()))),
            document_transport: Some(documents.clone()),
            credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
            ..Default::default()
        })
        .unwrap();
        let request = CanonicalResponseRequest::from_value(json!({
            "model": model, "store": false, "maxOutputTokens":128,
            "input":[{"type":"message","role":"user","content":[{
                "type":"input_file","source":{"type":"url","url":"https://documents.example.test/brief.pdf","mediaType":"application/pdf"}
            }]}]
        })).unwrap();
        call(&router, request, streamed).await.unwrap();
        let reads = documents.0.lock().unwrap();
        assert_eq!(reads.len(), 1);
        assert_eq!(reads[0].method, HttpMethod::Get);
        assert!(!reads[0].headers.contains_key("authorization"));
        assert!(!reads[0].headers.contains_key("x-provider-wrapper"));
        let inference = provider.0.lock().unwrap();
        assert_eq!(inference.len(), 1);
        assert_eq!(inference[0].method, HttpMethod::Post);
        let body = inference[0].body.to_string();
        assert!(!body.contains("https://documents.example.test"));
        assert!(body.contains("data:application/pdf;base64,JVBERi1maXh0dXJl"));
    }
}

#[tokio::test]
async fn default_document_transport_refuses_private_urls_before_provider_dispatch() {
    let (group, _) = group_for("input.image.inline-only");
    for url in [
        "https://127.0.0.1/private.png",
        "https://[::1]/private.png",
        "https://host.local./private.png",
        "https://host.internal./private.png",
        "http://public.example.test/private.png",
        "https://name:password@public.example.test/private.png",
    ] {
        let provider = Arc::new(Replay::default());
        let router = Router::new(tokedex_engine::EngineOptions {
            transport: Some(Arc::new(ProviderHeaders(provider.clone()))),
            credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
            ..Default::default()
        })
        .unwrap();
        let error = call(
            &router,
            request(&group["publicModelId"], json!({"type":"url","url":url})),
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(error, Error::Router(error) if matches!(*error,
            RouterError::DocumentInput(ref document) if document.reason == tokedex_core::errors::DocumentInputReason::UrlRefused)));
        assert!(
            provider.0.lock().unwrap().is_empty(),
            "attachment URLs never reach the provider wrapper"
        );
    }
}
