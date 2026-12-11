//! Flat native Chat admission follows the exact raw fields that its encoder sends.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::FidelityError;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpMethod;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::InputModality;
use tokedex_google as google;
use tokedex_google::GoogleOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

#[derive(Default)]
struct Recorded {
    sent: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let google = request.url.contains("generate") || request.url.contains("Generate");
        let stream =
            request.body["stream"] == true || request.url.contains("streamGenerateContent");
        let get = request.method == HttpMethod::Get;
        self.sent.lock().unwrap().push(request);
        if get {
            return Ok(HttpResponse::bytes(200, "%PDF-fixture"));
        }
        let raw = if google {
            json!({"responseId":"native","modelVersion":"fixture","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}})
        } else {
            json!({"id":"native","model":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        };
        let body = if stream {
            let mut raw = raw;
            if !google {
                let message = raw["choices"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("message")
                    .unwrap();
                raw["choices"][0]["delta"] = message;
            }
            format!("data: {raw}\n\ndata: [DONE]\n\n")
        } else {
            raw.to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}
fn request(value: Value) -> ChatRequest {
    serde_json::from_value(value).unwrap()
}
fn strict() -> RequestContext {
    RequestContext {
        fidelity: Some(FidelityPolicy::Strict),
        ..Default::default()
    }
}
async fn call(
    provider: &dyn Provider,
    request: ChatRequest,
    streaming: bool,
) -> Result<String, RouterError> {
    if streaming {
        let mut stream = provider.stream(request, strict());
        let mut text = String::new();
        while let Some(delta) = stream.next().await {
            text.push_str(delta?.text.as_deref().unwrap_or(""));
        }
        Ok(text)
    } else {
        Ok(provider.chat(request, strict()).await?.text)
    }
}
fn report(error: &RouterError) -> &FidelityError {
    match error {
        RouterError::FidelityError(error) => error,
        RouterError::Configuration {
            source: Some(source),
            ..
        } => report(
            source
                .downcast_ref::<RouterError>()
                .expect("fidelity cause"),
        ),
        other => panic!("expected fidelity refusal, got {other:?}"),
    }
}
#[tokio::test]
async fn winning_raw_chat_replacement_precedes_fetch_admission_and_encoding() {
    let text = json!([{"role":"user","content":"plain text"}]);
    let audio = json!([{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"AQID","format":"wav"}}]}]);
    let typed = json!([{"role":"user","content":[{"type":"file","filename":"brief.pdf","source":{"type":"url","url":"https://files.example/brief.pdf","mediaType":"application/pdf"}},{"type":"audio","source":{"type":"base64","mediaType":"audio/wav","data":"AQID"}}]}]);
    for streaming in [false, true] {
        for (case, (defaults, override_messages, expected)) in [
            (&audio, Some(text.clone()), true),
            (&text, None, true),
            (&audio, None, false),
        ]
        .into_iter()
        .enumerate()
        {
            let recorded = Arc::new(Recorded::default());
            let mut options = OpenAiOptions::new("obvious-fixture-key");
            options.transport = Some(recorded.clone());
            options.fetch_document = Some(tokedex_core::documents::DocumentFetchOptions::default());
            options.default_args = Some(serde_json::Map::from_iter([(
                "messages".into(),
                defaults.clone(),
            )]));
            let provider = openai::openai(options).unwrap();
            let mut value = json!({"model":"fixture-unreviewed","messages":typed});
            if let Some(messages) = override_messages {
                value["providerOptions"] = json!({"openai":{"messages":messages}});
            }
            let result = call(&provider, request(value), streaming).await;
            if expected {
                assert_eq!(
                    result.unwrap_or_else(|error| panic!(
                        "streaming={streaming}, case={case}: {error:?}"
                    )),
                    "ready"
                );
                let sent = recorded.sent.lock().unwrap();
                assert_eq!(sent.len(), 1);
                assert_eq!(sent[0].method, HttpMethod::Post);
                assert_eq!(sent[0].body["messages"], text);
            } else {
                assert!(result.is_err());
                assert!(recorded.sent.lock().unwrap().is_empty());
            }
        }
    }
}
#[tokio::test]
async fn google_admits_only_winning_contents_and_keeps_independent_system_carriers() {
    let text = json!([{"role":"user","parts":[{"text":"replacement"}]}]);
    let audio =
        json!([{"role":"user","parts":[{"inlineData":{"mimeType":"audio/wav","data":"AQID"}}]}]);
    let recorded = Arc::new(Recorded::default());
    let mut options = GoogleOptions::new("obvious-fixture-key");
    options.transport = Some(recorded.clone());
    options.input_modalities = Some(vec![]);
    options.default_args = Some(serde_json::Map::from_iter([(
        "contents".into(),
        audio.clone(),
    )]));
    let provider = google::google(options).unwrap();
    let mut value = json!({"model":"fixture-unreviewed","messages":[{"role":"user","content":[{"type":"image","detail":"original","source":{"type":"base64","mediaType":"image/png","data":"AQID"}}]}],"providerOptions":{"google":{"contents":text}}});
    assert_eq!(
        call(&provider, request(value.clone()), false)
            .await
            .unwrap(),
        "ready"
    );
    assert_eq!(recorded.sent.lock().unwrap()[0].body["contents"], text);
    value["providerOptions"]["google"]["systemInstruction"] = json!({"parts":audio[0]["parts"]});
    assert!(
        call(&provider, request(value.clone()), false)
            .await
            .unwrap_err()
            .to_string()
            .contains("audio")
    );
    assert_eq!(recorded.sent.lock().unwrap().len(), 1);
    // The extension is the final writer for each key, independent of the residual bag.
    value["providerOptions"]["google"] = json!({"contents":audio});
    value["extra"] = json!({"google":{"contents":text}});
    assert_eq!(
        call(&provider, request(value), false).await.unwrap(),
        "ready"
    );
    assert_eq!(recorded.sent.lock().unwrap()[1].body["contents"], text);
}
#[tokio::test]
async fn openai_raw_image_urls_refuse_documents_with_the_exact_carrier_path() {
    for image_url in [
        json!("data:application/pdf;base64,AQID"),
        json!(" DATA:Application/PDF;invalid"),
        json!({"url":"data:application/pdf;base64,AQID"}),
    ] {
        let recorded = Arc::new(Recorded::default());
        let mut options = OpenAiOptions::new("obvious-fixture-key");
        options.transport = Some(recorded.clone());
        options.input_modalities = Some(vec![InputModality::Image, InputModality::File]);
        let provider = openai::openai(options).unwrap();
        let mut value = json!({"model":"fixture-unreviewed","messages":[{"role":"user","content":"read"}],"providerOptions":{"openai":{"messages":[{"role":"user","content":[{"type":"image_url","image_url":image_url}]}]}}});
        let error = call(&provider, request(value.clone()), false)
            .await
            .unwrap_err();
        let issue = report(&error)
            .issues
            .iter()
            .find(|issue| issue.code.as_deref() == Some("provider.document_input.in_image_url"))
            .expect("specific misplaced document refusal");
        assert_eq!(
            issue.path,
            "$.providerOptions.other[\"openai\"][\"messages\"][0].content[0].image_url"
        );
        assert!(recorded.sent.lock().unwrap().is_empty());
        value["providerOptions"]["openai"]["messages"] = json!([{"role":"user","content":[{"type":"file","file":{"filename":"fixture.pdf","file_data":"data:application/pdf;base64,AQID"}},{"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}}]}]);
        assert_eq!(
            call(&provider, request(value), false).await.unwrap(),
            "ready"
        );
        assert_eq!(recorded.sent.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn canonical_apis_refuse_raw_conversation_collisions_before_dispatch() {
    for family in ["openai", "google"] {
        let recorded = Arc::new(Recorded::default());
        let provider: Arc<dyn Provider> = if family == "openai" {
            let mut options = OpenAiOptions::new("obvious-fixture-key");
            options.api = OpenAiApi::ChatCompletions;
            options.transport = Some(recorded.clone());
            Arc::new(openai::openai(options).unwrap())
        } else {
            let mut options = GoogleOptions::new("obvious-fixture-key");
            options.transport = Some(recorded.clone());
            Arc::new(google::google(options).unwrap())
        };
        let key = if family == "openai" {
            "messages"
        } else {
            "contents"
        };
        let request=CanonicalResponseRequest::from_value(json!({"model":"fixture-unreviewed","input":"typed","providerOptions":{"other":{family:{key:[]}}}})).unwrap();
        assert!(provider.invoke(request, strict().into()).await.is_err());
        assert!(recorded.sent.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn raw_chat_model_uses_the_catalogue_authority_of_the_effective_wire_model() {
    let engine = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    let catalogue = engine.catalogue();
    let definitions = catalogue.registries()["behaviorContract"]["behaviorContracts"]
        .as_array()
        .unwrap();
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let (host, model) = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|deployment| {
            let host = hosts.iter().find(|host| {
                host["providerId"] == deployment["providerId"]
                    && !tokedex_codecs::canonical::own_chat_wire(host)
            })?;
            let reads_images =
                deployment["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|operation| {
                        operation["providerDialectId"] == "openai.chat-completions"
                            && operation["effectiveBehaviorBindings"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|binding| {
                                    definitions.iter().any(|definition| {
                                        definition["behaviorContractId"]
                                            == binding["behaviorContractId"]
                                            && definition["capabilityId"] == "input.image"
                                    })
                                })
                    });
            reads_images.then(|| (host, deployment["upstreamModelId"].as_str().unwrap()))
        })
        .expect("a reviewed Chat host with an installed model that reads images");
    let recorded = Arc::new(Recorded::default());
    let mut options = OpenAiCompatibleOptions::new(host["origin"].as_str().unwrap());
    options.reviewed_host = Some(host["providerId"].as_str().unwrap().into());
    options.transport = Some(recorded.clone());
    let provider = openai_compatible::openai_compatible(options).unwrap();
    let image = json!([{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}}]}]);
    let mut value = json!({"model":"fixture-unreviewed","messages":[{"role":"user","content":"read"}],"providerOptions":{"openai":{"model":model,"messages":image}}});
    assert_eq!(
        call(&provider, request(value.clone()), false)
            .await
            .unwrap(),
        "ready"
    );
    assert_eq!(recorded.sent.lock().unwrap()[0].body["model"], model);
    value["model"] = json!(model);
    value["providerOptions"]["openai"]["model"] = json!("fixture-unreviewed");
    assert!(
        call(&provider, request(value), false)
            .await
            .unwrap_err()
            .to_string()
            .contains("image")
    );
    assert_eq!(recorded.sent.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn compatible_empty_host_bag_suppresses_the_openai_fallback_bag() {
    let recorded = Arc::new(Recorded::default());
    let mut options = OpenAiCompatibleOptions::new("https://fixture.example");
    options.name = Some("fixture-host".into());
    options.input_modalities = Some(vec![]);
    options.transport = Some(recorded.clone());
    let provider = openai_compatible::openai_compatible(options).unwrap();
    let value = json!({"model":"fixture-unreviewed","messages":[{"role":"user","content":"typed text"}],"providerOptions":{"fixture-host":{},"openai":{"messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"AQID","format":"wav"}}]}]}}});
    assert_eq!(
        call(&provider, request(value), false).await.unwrap(),
        "ready"
    );
    assert_eq!(
        recorded.sent.lock().unwrap()[0].body["messages"],
        json!([{"role":"user","content":"typed text"}])
    );
}

#[tokio::test]
async fn canonical_google_admits_unclaimed_system_carriers_and_refuses_collisions() {
    let image = json!({"parts":[{"inlineData":{"mimeType":"image/png","data":"AQID"}}]});
    for declared in [None, Some(vec![InputModality::Image])] {
        let recorded = Arc::new(Recorded::default());
        let mut options = GoogleOptions::new("obvious-fixture-key");
        options.transport = Some(recorded.clone());
        options.input_modalities = declared.clone();
        let provider = google::google(options).unwrap();
        let mut value = json!({"model":"fixture-unreviewed","input":"hi","providerOptions":{"other":{"google":{"systemInstruction":image}}}});
        let result = provider
            .invoke(
                CanonicalResponseRequest::from_value(value.clone()).unwrap(),
                strict().into(),
            )
            .await;
        if declared.is_some() {
            result.unwrap();
            assert_eq!(
                recorded.sent.lock().unwrap()[0].body["systemInstruction"],
                image
            );
            value["instructions"] = json!("canonical system");
            assert!(
                provider
                    .invoke(
                        CanonicalResponseRequest::from_value(value).unwrap(),
                        strict().into()
                    )
                    .await
                    .is_err()
            );
            assert_eq!(
                recorded.sent.lock().unwrap().len(),
                1,
                "a claimed canonical system field cannot be replaced"
            );
        } else {
            assert!(result.is_err());
            assert!(recorded.sent.lock().unwrap().is_empty());
            // Canonical encoding protects even a field supplied by an earlier raw bag.
            value["extensions"] =
                json!({"google.gemini":{"systemInstruction":{"parts":[{"text":"winning text"}]}}});
            assert!(
                provider
                    .invoke(
                        CanonicalResponseRequest::from_value(value.clone()).unwrap(),
                        strict().into()
                    )
                    .await
                    .is_err()
            );
            assert!(recorded.sent.lock().unwrap().is_empty());
            value.as_object_mut().unwrap().remove("providerOptions");
            provider
                .invoke(
                    CanonicalResponseRequest::from_value(value).unwrap(),
                    strict().into(),
                )
                .await
                .unwrap();
            assert_eq!(
                recorded.sent.lock().unwrap()[0].body["systemInstruction"],
                json!({"parts":[{"text":"winning text"}]})
            );
        }
    }
}
