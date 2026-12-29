//! Native public resources retain their wire grammar over canonical execution.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex::Router;
use tokedex::RouterCustomModel;
use tokedex::RouterCustomProtocol;
use tokedex::RouterOptions;
use tokedex::wire;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

struct Fixture {
    bytes: String,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Fixture {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, self.bytes.clone()))
    }
}
fn router(protocol: &str, stream: bool) -> (Router, Arc<Fixture>) {
    router_for_owner(protocol, stream, None)
}
fn router_for_owner(protocol: &str, stream: bool, owner: Option<&str>) -> (Router, Arc<Fixture>) {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/custom-endpoints.v1.json"
    ))
    .unwrap();
    let fixture = &vectors["responses"][protocol][if stream { "streamed" } else { "buffered" }];
    let transport = Arc::new(Fixture {
        bytes: fixture["text"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| fixture["json"].to_string()),
        requests: Mutex::new(vec![]),
    });
    let mut model = RouterCustomModel::new("fixture-public", "https://fixture.invalid/v1");
    model.upstream_model = Some("fixture-native".into());
    model.protocol = Some(match protocol {
        "openai.responses" => RouterCustomProtocol::Responses,
        "anthropic.messages" => RouterCustomProtocol::Messages {
            api_version: "2023-06-01".into(),
            max_output_tokens: 127,
        },
        _ => RouterCustomProtocol::ChatCompletions,
    });
    let router = Router::new(RouterOptions {
        custom_models: vec![model],
        continuation: tokedex::RouterContinuationOptions {
            owner_key: owner.map(str::to_owned),
            ..Default::default()
        },
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    (router, transport)
}

#[tokio::test]
async fn unsupported_hosted_search_stops_before_transport() {
    let (router, transport) = router("openai.responses", false);
    let messages = json!([{"role":"user","content":"hi"}]);
    let chat = json!({"model":"fixture-public","messages":messages,"web_search_options":{}});
    let hosted = json!({"model":"fixture-public","messages":messages,"max_tokens":32,
        "tools":[{"type":"web_search_20250305","name":"web_search"}]});
    let responses = json!({"model":"fixture-public","input":"hi","tool_choice":"none",
        "tools":[{"type":"web_search","external_web_access":false}]});
    let api = router.chat().completions();
    for error in [
        api.create(chat.clone()).await.unwrap_err(),
        api.stream(chat).next().await.unwrap().unwrap_err(),
        router.messages().create(hosted.clone()).await.unwrap_err(),
        router
            .messages()
            .stream(hosted)
            .next()
            .await
            .unwrap()
            .unwrap_err(),
        router
            .responses()
            .create(responses.clone())
            .await
            .unwrap_err(),
        router
            .responses()
            .stream(responses)
            .next()
            .await
            .unwrap()
            .unwrap_err(),
    ] {
        assert!(
            error.to_string().contains("Choose a compatible model"),
            "{error}"
        );
    }
    assert!(transport.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn embedded_batch_preflights_hosted_search_in_every_item_before_upload() {
    use tokedex::{BatchClientError, BatchItem, BatchOperation, BatchSubmission};
    let (router, transport) = router("openai.responses", false);
    let search = json!([{"type":"web_search","external_web_access":false}]);
    let nested = json!({"type":"namespace","name":"research","tools":search,"config":{"tools":[]}});
    for body in [
        json!({"input":"hi","tools":search,"tool_choice":"none"}),
        json!({"input":"hi","tools":[{"type":"namespace","tools":search}]}),
        json!({"input":"hi","tools":[{"type":"namespace","config":{"tools":search}}]}),
        json!({"input":"hi","tools":[nested]}),
        json!({"input":"hi","tools":[{"type":"namespace","tools":[],"config":{"tools":search}}]}),
        json!({"input":"hi","tools":[{"type":"tool_search","config":{"tools":search}}]}),
        json!({"input":"hi","tools":[{"type":"deferred","tools":search}]}),
        json!({"input":"hi","tool_choice":{"type":"allowed_tools","tools":search,"config":{"tools":[]}}}),
        json!({"input":"hi","tool_choice":{"type":"allowed_tools","tools":[],"config":{"tools":search}}}),
        json!({"input":[{"type":"additional_tools","tools":[nested]}]}),
        json!({"input":"hi","instructions":[{"type":"tool_search_output","tools":[nested]}]}),
    ] {
        let submission = BatchSubmission {
            model: "fixture-public".into(),
            operation: BatchOperation::Responses,
            client_dialect_id: None,
            items: vec![
                BatchItem {
                    custom_id: "first".into(),
                    body: json!({"input":"hi"}),
                },
                BatchItem {
                    custom_id: "last".into(),
                    body,
                },
            ],
        };
        let error = router
            .batches()
            .create(&submission, Default::default())
            .await
            .unwrap_err();
        assert!(
            matches!(&error, BatchClientError::Response { status:422, code:Some(code), message }
            if code=="unsupported" && message.contains("Choose a compatible model")),
            "unexpected error for {}: {error}",
            submission.items[1].body
        );
    }
    assert!(transport.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn native_messages_server_preserves_effort_with_disabled_thinking() {
    for streaming in [false, true] {
        let (router, transport) = router("anthropic.messages", streaming);
        let request: wire::MessagesRequest = serde_json::from_value(json!({
            "model":"fixture-public", "messages":[{"role":"user","content":"hi"}],
            "thinking":{"type":"disabled"}, "output_config":{"effort":"high"},
        }))
        .unwrap();
        let messages = router.messages();
        if streaming {
            let mut events = messages.stream(request);
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            messages.create(request).await.unwrap();
        }
        let sent = transport.requests.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].body["thinking"], json!({"type":"disabled"}));
        assert_eq!(sent[0].body["output_config"], json!({"effort":"high"}));
    }
}

#[tokio::test]
async fn embedded_gemini_resolves_exact_namespaced_models_and_preserves_native_wire_ids() {
    use tokedex_catalogue::{Catalogue, content_digest};

    for model in ["maker/model.v1.2", "custom-atom"] {
        for streaming in [false, true] {
            let mut authority = Catalogue::bundled().unwrap().compiled().clone();
            let groups = authority["deploymentGroups"].as_array().unwrap();
            let index = groups
                .iter()
                .position(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == "google.generate-content"
                        && group["operations"][0]["providerDialectId"] == "google.generate-content"
                        && group["deploymentIds"].as_array().unwrap().len() == 1
                })
                .unwrap();
            let deployment_id = groups[index]["deploymentIds"][0].clone();
            let native = authority["deployments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|deployment| deployment["deploymentId"] == deployment_id)
                .unwrap()["upstreamModelId"]
                .as_str()
                .unwrap()
                .to_owned();
            authority["deploymentGroups"][index]["publicModelId"] = json!(model);
            authority.as_object_mut().unwrap().remove("contentDigest");
            authority["contentDigest"] = json!(content_digest(
                "compiled-provider-configuration.v1/content",
                &authority
            ));
            let reply = json!({"responseId":"fixture-response","modelVersion":"native-wire-model","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}});
            let transport = Arc::new(Fixture {
                bytes: if streaming {
                    format!("data: {reply}\n\n")
                } else {
                    reply.to_string()
                },
                requests: Mutex::new(vec![]),
            });
            let router = Router::builder()
                .authority(authority)
                .credentials(Arc::new(|_| Some("synthetic-gemini-key".into())))
                .transport(transport.clone())
                .build()
                .unwrap();
            let input = || {
                serde_json::from_value::<wire::GeminiRequest>(
                    json!({"contents":[{"role":"user","parts":[{"text":"hello"}]}]}),
                )
                .unwrap()
            };
            if streaming {
                let chunks = router
                    .generate_content()
                    .stream(model, input())
                    .collect::<Vec<_>>()
                    .await;
                assert!(!chunks.is_empty());
                for chunk in chunks {
                    chunk.unwrap();
                }
            } else {
                router
                    .generate_content()
                    .create(model, input())
                    .await
                    .unwrap();
            }
            for invalid in [
                "model.v1.2",
                "maker%2Fmodel.v1.2",
                "maker/model.v1.2/extra",
                "maker/.",
                "maker/..",
                ".",
                "..",
                "",
                "other/model.v1.2",
            ] {
                assert!(
                    router
                        .generate_content()
                        .create(invalid, input())
                        .await
                        .is_err(),
                    "{invalid}"
                );
                let chunks = router
                    .generate_content()
                    .stream(invalid, input())
                    .collect::<Vec<_>>()
                    .await;
                assert_eq!(chunks.len(), 1, "{invalid}");
                assert!(chunks[0].is_err(), "{invalid}");
            }
            let requests = transport.requests.lock().unwrap();
            assert_eq!(
                requests.len(),
                1,
                "invalid and retired selectors never dispatch"
            );
            let request = &requests[0];
            let url = reqwest::Url::parse(&request.url).unwrap();
            let suffix = if streaming {
                ":streamGenerateContent"
            } else {
                ":generateContent"
            };
            let encoded =
                reqwest::Url::parse(&format!("https://fixture.invalid/models/{native}{suffix}"))
                    .unwrap();
            assert!(url.path().ends_with(encoded.path()), "{}", request.url);
            assert!(request.body.get("model").is_none());
            assert!(request.body.get("contents").is_some());
        }
    }
}

#[tokio::test]
async fn router_cache_scope_is_local_unless_explicit() {
    for streaming in [false, true] {
        let mut affinities = Vec::new();
        for owner in [None, None, Some("fixture-owner"), Some("fixture-owner")] {
            let (router, transport) = router_for_owner("openai.responses", streaming, owner);
            for _ in 0..2 {
                let mut request = wire::ResponsesRequest::new("fixture-public", "hello");
                request.prompt_cache_key =
                    tokedex_core::ir::Presence::Value("fixture-cache".into());
                if streaming {
                    let mut events = router.responses().stream(request);
                    while let Some(event) = events.next().await {
                        event.unwrap();
                    }
                } else {
                    router.responses().create(request).await.unwrap();
                }
            }
            let requests = transport.requests.lock().unwrap();
            let first = requests[0].body["prompt_cache_key"].as_str().unwrap();
            assert_eq!(first.len(), 64);
            assert_eq!(first, requests[1].body["prompt_cache_key"]);
            affinities.push(first.to_owned());
        }
        assert_ne!(affinities[0], affinities[1]);
        assert_eq!(affinities[2], affinities[3]);
    }
}
#[tokio::test]
async fn native_buffered_resources_return_their_public_wire_shapes() {
    let (router, transport) = router("openai.responses", false);
    let response = router
        .responses()
        .create(wire::ResponsesRequest::new("fixture-public", "hello"))
        .await
        .unwrap();
    assert!(!response.output_text().is_empty());
    assert_eq!(response.object, "response");
    assert_eq!(response.model, "fixture-public");
    assert!(
        transport.requests.lock().unwrap()[0]
            .url
            .ends_with("/responses")
    );
    let (router, _) = self::router("anthropic.messages", false);
    let response = router
        .messages()
        .create(wire::MessagesRequest::new(
            "fixture-public",
            vec![wire::Message::user("hello")],
        ))
        .await
        .unwrap();
    assert_eq!(response.kind, "message");
    assert!(matches!(
        response.content[0],
        wire::ContentBlock::Text { .. }
    ));
    assert_eq!(response.stop_reason.as_deref(), Some("end_turn"));
    let (router, _) = self::router("openai.chat-completions", false);
    let response = router
        .chat()
        .completions()
        .create(wire::ChatCompletionsRequest::new(
            "fixture-public",
            vec![wire::Message::user("hello")],
        ))
        .await
        .unwrap();
    assert_eq!(response.object, "chat.completion");
    assert_eq!(response.choices[0].message.role, "assistant");
}
#[tokio::test]
async fn native_streams_return_dialect_events_and_successful_terminal_usage() {
    let (router, _) = router("openai.responses", true);
    let events: Vec<_> = router
        .responses()
        .stream(wire::ResponsesRequest::new("fixture-public", "hello"))
        .collect()
        .await;
    let events = events.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(events.last().unwrap().kind, "response.completed");
    let (router, _) = self::router("anthropic.messages", true);
    let events: Vec<_> = router
        .messages()
        .stream(wire::MessagesRequest::new(
            "fixture-public",
            vec![wire::Message::user("hello")],
        ))
        .collect()
        .await;
    let events = events.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(events.first().unwrap().kind, "message_start");
    assert_eq!(events.last().unwrap().kind, "message_stop");
    let (router, _) = self::router("openai.chat-completions", true);
    let mut request =
        wire::ChatCompletionsRequest::new("fixture-public", vec![wire::Message::user("hello")]);
    request
        .fields
        .insert("stream_options".into(), json!({"include_usage":true}));
    let events: Vec<_> = router.chat().completions().stream(request).collect().await;
    let events = events.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(
        events[0].choices[0].delta.role,
        Some(tokedex::wire::AssistantRole::Assistant)
    );
    assert!(events.last().unwrap().choices.is_empty());
}

#[tokio::test]
async fn native_messages_refuses_null_tool_discriminators_before_dispatch() {
    for streaming in [false, true] {
        let (router, transport) = router("anthropic.messages", streaming);
        let mut body = json!({"model":"fixture-public","messages":[{"role":"user","content":"hello"}],"tools":[{"type":null,"name":"lookup","input_schema":{"type":"object"}}]});
        assert!(serde_json::from_value::<wire::MessagesRequest>(body.clone()).is_err());
        body["tools"][0].as_object_mut().unwrap().remove("type");
        let mut input: wire::MessagesRequest = serde_json::from_value(body).unwrap();
        let wire::Tool::Messages(tool) = &mut input.tools.as_mut().unwrap()[0] else {
            panic!("expected a Messages function tool");
        };
        tool.fields.insert("type".into(), Value::Null);
        if streaming {
            assert!(
                router
                    .messages()
                    .stream(input)
                    .collect::<Vec<_>>()
                    .await
                    .into_iter()
                    .collect::<Result<Vec<_>, _>>()
                    .is_err()
            );
        } else {
            assert!(router.messages().create(input).await.is_err());
        }
        assert!(transport.requests.lock().unwrap().is_empty());
        let mut valid =
            wire::MessagesRequest::new("fixture-public", vec![wire::Message::user("hello")]);
        valid.tools = Some(vec![
            serde_json::from_value(json!({"name":"lookup","input_schema":{"type":"object"}}))
                .unwrap(),
        ]);
        if streaming {
            router
                .messages()
                .stream(valid)
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
        } else {
            router.messages().create(valid).await.unwrap();
        }
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn native_resource_refuses_a_custom_model_installed_on_another_dialect() {
    let (router, transport) = router("openai.chat-completions", false);
    assert!(
        router
            .responses()
            .create(wire::ResponsesRequest::new("fixture-public", "hello"))
            .await
            .is_err()
    );
    assert!(transport.requests.lock().unwrap().is_empty());
    assert!(
        router
            .chat()
            .completions()
            .create(wire::ChatCompletionsRequest::new(
                "fixture-public",
                vec![wire::Message::user("hello")]
            ))
            .await
            .is_ok()
    );
}
#[tokio::test]
async fn native_responses_keeps_local_continuation_and_replays_native_items() {
    let (router, transport) = router("openai.responses", false);
    let first = router
        .responses()
        .create(wire::ResponsesRequest::new("fixture-public", "hello"))
        .await
        .unwrap();
    let mut followup = wire::ResponsesRequest::new("fixture-public", "again");
    followup.previous_response_id = tokedex_core::ir::Presence::Value(first.id);
    router.responses().create(followup).await.unwrap();
    let requests = transport.requests.lock().unwrap();
    assert!(requests[1].body["input"].as_array().unwrap().len() > 1);
    assert!(requests[1].body.get("previous_response_id").is_none());
    assert_eq!(requests[1].body["store"], false);
}

#[tokio::test]
async fn native_messages_headers_are_admitted_before_transport_and_never_replace_authentication() {
    let (router, transport) = router("anthropic.messages", false);
    let invalid = router.with_options(
        tokedex::RequestOptions::default()
            .headers([("Anthropic-Version".into(), "unsupported-fixture".into())]),
    );
    assert!(
        invalid
            .messages()
            .create(wire::MessagesRequest::new(
                "fixture-public",
                vec![wire::Message::user("hello")]
            ))
            .await
            .is_err()
    );
    assert!(transport.requests.lock().unwrap().is_empty());
    let valid = router.with_options(tokedex::RequestOptions::default().headers([
        ("anthropic-version".into(), "2023-06-01".into()),
        ("authorization".into(), "must-not-be-forwarded".into()),
    ]));
    valid
        .messages()
        .create(
            wire::MessagesRequest::new("fixture-public", vec![wire::Message::user("hello")])
                .max_tokens(32),
        )
        .await
        .unwrap();
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests[0].headers["anthropic-version"], "2023-06-01");
    assert!(!requests[0].headers.contains_key("authorization"));
}

#[tokio::test]
async fn null_reasoning_controls_are_served_as_if_left_out() {
    let mut sent = Vec::new();
    for reasoning in [
        None,
        Some(Value::Null),
        Some(json!({})),
        Some(json!({"effort": null})),
        Some(json!({"summary": null})),
    ] {
        for streaming in [false, true] {
            let (router, transport) = router("openai.responses", streaming);
            let mut body = json!({"model":"fixture-public","input":"hello","store":false});
            if let Some(reasoning) = &reasoning {
                body["reasoning"] = reasoning.clone();
            }
            let request: wire::ResponsesRequest = serde_json::from_value(body).unwrap();
            if streaming {
                let mut stream = router.responses().stream(request);
                while let Some(event) = stream.next().await {
                    event.unwrap();
                }
            } else {
                router.responses().create(request).await.unwrap();
            }
            let requests = transport.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            sent.push(requests[0].body.clone());
        }
    }
    for pair in sent.chunks(2) {
        assert_eq!(pair, &sent[..2]);
    }
}

fn gemini_search_fixture() -> Value {
    json!({"responseId":"fixture-response","modelVersion":"fixture-model","candidates":[{
        "index":0,"content":{"role":"model","parts":[
            {"toolCall":{"toolType":"GOOGLE_SEARCH_WEB","id":"search","args":{"queries":["RFC 9110","HTTP"]}},"thoughtSignature":"c2ln"},
            {"toolResponse":{"toolType":"GOOGLE_SEARCH_WEB","id":"search","response":{"search_suggestions":"<div>HTML</div>"}},"thoughtSignature":"c2ln"},
            {"text":"🧭 HTTP Semantics"}
        ]},"finishReason":"STOP",
        "groundingMetadata":{
            "groundingChunks":[{"web":{"uri":"https://example.org/rfc","title":"RFC"}},{"web":{"uri":"javascript:unsafe"}}],
            "groundingSupports":[{"segment":{"startIndex":5,"endIndex":19,"text":"HTTP Semantics"},"groundingChunkIndices":[0,1]}]
        }
    }],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}})
}

fn gemini_search_router(bytes: String) -> (Router, Arc<Fixture>, Value) {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let required = ["translate-cached-web-search", "translate-hosted-web-search"];
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            let operation = &group["operations"][0];
            let rules = &operation["fidelityAdmission"]["degradationDecisions"];
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && operation["providerDialectId"] == "google.generate-content"
                && rules.as_array().is_some_and(|rules| {
                    required
                        .iter()
                        .all(|id| rules.iter().any(|rule| rule["degradationId"] == *id))
                })
                && group["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    let deployment = catalogue.deployment(id.as_str().unwrap()).unwrap();
                    deployment["operations"][0]["authProfileId"] == "google.api-key"
                })
        })
        .expect("a reviewed Gemini search translation");
    let transport = Arc::new(Fixture {
        bytes,
        requests: Mutex::new(vec![]),
    });
    let router = Router::builder()
        .credentials(Arc::new(|_| Some("synthetic-gemini-key".into())))
        .transport(transport.clone())
        .build()
        .unwrap();
    (router, transport, group["publicModelId"].clone())
}

fn assert_grounded_response(response: &Value) {
    assert_eq!(response["output"][0]["type"], "web_search_call");
    assert_eq!(response["output"][0]["status"], "completed");
    assert_eq!(
        response["output"][0]["action"],
        json!({"type":"search","query":"RFC 9110","queries":["RFC 9110","HTTP"],"sources":[{"type":"url","url":"https://example.org/rfc"}]})
    );
    assert_eq!(
        response["output"][1]["content"][0]["annotations"],
        json!([{"type":"url_citation","url":"https://example.org/rfc","title":"RFC","start_index":3,"end_index":17}])
    );
    for private in ["c2ln", "search_suggestions", "javascript:unsafe"] {
        assert!(!response.to_string().contains(private));
    }
}

#[tokio::test]
async fn embedded_responses_translate_reviewed_gemini_search() {
    let (router, transport, model) = gemini_search_router(gemini_search_fixture().to_string());
    let best = router.with_options(
        tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort),
    );
    let strict = router
        .with_options(tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    for (tool, code) in [
        (
            json!({"type":"web_search","external_web_access":false}),
            "provider.degradation.responses.cached_search_as_live_search",
        ),
        (
            json!({"type":"web_search"}),
            "provider.degradation.hosted_web_search_translated",
        ),
        (
            json!({"type":"web_search","external_web_access":true}),
            "provider.degradation.hosted_web_search_translated",
        ),
        (
            json!({"type":"web_search_preview"}),
            "provider.degradation.hosted_web_search_translated",
        ),
    ] {
        let request: wire::ResponsesRequest = serde_json::from_value(
            json!({"model":model,"input":"Use web search to check RFC 9110.","tools":[tool]}),
        )
        .unwrap();
        let rejection = strict
            .responses()
            .create(request.clone())
            .await
            .unwrap_err();
        assert!(
            rejection.to_string().contains("Choose a compatible model"),
            "{rejection}"
        );
        let response =
            serde_json::to_value(best.responses().create(request).await.unwrap()).unwrap();
        let loss = &response["x-tokedex-fidelity-v1"]["degradations"][0];
        assert_eq!(loss["code"], code);
        assert_eq!(loss["path"], "$.tools");
        if tool["external_web_access"] == false {
            assert_eq!(loss["target"], "live_search");
            let reason = loss["reason"].as_str().unwrap();
            assert!(reason.contains("public web") && reason.contains("fees"));
        }
        assert_grounded_response(&response);
    }
    let calls = transport.requests.lock().unwrap();
    assert_eq!(calls.len(), 4);
    for call in &*calls {
        assert_eq!(call.body["tools"], json!([{"googleSearch":{}}]));
        assert_eq!(
            call.body["toolConfig"],
            json!({"includeServerSideToolInvocations":true})
        );
    }
}

#[tokio::test]
async fn embedded_gemini_search_stream_waits_for_grounding_and_keeps_functions() {
    let mut response = gemini_search_fixture();
    let parts = response["candidates"][0]["content"]["parts"].take();
    let mut bytes = String::new();
    for part in [
        &parts[0],
        &parts[1],
        &json!({"text":"🧭 HTTP"}),
        &json!({"text":" Semantics"}),
    ] {
        let packet = json!({"candidates":[{"index":0,"content":{"role":"model","parts":[part]}}]});
        bytes.push_str(&format!("data: {packet}\n\n"));
    }
    response["candidates"][0]["content"]["parts"] = json!([]);
    bytes.push_str(&format!("data: {response}\n\n"));
    let (router, transport, model) = gemini_search_router(bytes);
    let request = json!({"model":model,"input":"Search.","tool_choice":"auto","include":["web_search_call.action.sources"],"tools":[
        {"type":"web_search","external_web_access":false},{"type":"function","name":"lookup","parameters":{"type":"object"}}
    ]});
    let mut events = router.responses().stream(request);
    let mut records = vec![];
    while let Some(event) = events.next().await {
        records.push(serde_json::to_value(event.unwrap()).unwrap());
    }
    assert_eq!(
        records[0]["x-tokedex-fidelity-v1"]["degradations"][0]["target"],
        "live_search"
    );
    assert!(
        records
            .iter()
            .any(|e| e["type"] == "response.output_text.annotation.added"
                && e["annotation"]["start_index"] == 3)
    );
    assert!(
        records
            .iter()
            .any(|e| e["type"] == "response.output_item.done"
                && e["item"]["action"]["sources"][0]["url"] == "https://example.org/rfc")
    );
    assert_grounded_response(&records.last().unwrap()["response"]);
    let calls = transport.requests.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].body["tools"],
        json!([
            {"functionDeclarations":[{"name":"lookup","parametersJsonSchema":{"type":"object"}}]},
            {"googleSearch":{}}
        ])
    );
    assert_eq!(
        calls[0].body["toolConfig"],
        json!({"includeServerSideToolInvocations":true,"functionCallingConfig":{"mode":"AUTO"}})
    );
}

#[tokio::test]
async fn embedded_gemini_search_refuses_unrepresentable_controls_before_dispatch() {
    let (router, transport, model) = gemini_search_router(gemini_search_fixture().to_string());
    let router = router.with_options(
        tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort),
    );
    let search = json!({"type":"web_search"});
    for mut request in [
        json!({"tools":[search],"tool_choice":"none"}),
        json!({"tools":[search],"tool_choice":{"type":"web_search"}}),
        json!({"tools":[search],"max_tool_calls":1}),
        json!({"tools":[search,search]}),
        json!({"tools":[search,{"type":"function","name":"web_search","parameters":{"type":"object"}}]}),
        json!({"tools":[{"type":"web_search","external_web_access":true,"search_context_size":"high"}]}),
        json!({"tools":[{"type":"web_search","external_web_access":false,"filters":{"allowed_domains":["example.org"]}}]}),
    ] {
        request["model"] = model.clone();
        request["input"] = json!("Search.");
        router
            .responses()
            .create(request.clone())
            .await
            .unwrap_err();
        router
            .responses()
            .stream(request)
            .next()
            .await
            .unwrap()
            .unwrap_err();
    }
    assert!(transport.requests.lock().unwrap().is_empty());
}

fn signed_search_reply() -> Value {
    json!({"type":"message","id":"msg_fixture","role":"assistant","model":"fixture","stop_reason":"end_turn","stop_sequence":null,"content":[
        {"type":"thinking","thinking":"Check.","signature":"signed-before"},
        {"type":"server_tool_use","name":"web_search","id":"srvtoolu_check","input":{"query":"reference"}},
        {"type":"web_search_tool_result","tool_use_id":"srvtoolu_check","content":[{"type":"web_search_result","url":"https://example.org","title":"Reference","page_age":null,"encrypted_content":"private-result"}]},
        {"type":"thinking","thinking":"Found.","signature":"signed-after"},
        {"type":"text","text":"Reference."}
    ],"usage":{"input_tokens":4,"output_tokens":20}})
}

fn signed_search_router(bytes: String) -> (Router, Arc<Fixture>, Value) {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            let op = &g["operations"][0];
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && op["providerDialectId"] == "anthropic.messages"
                && op["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .is_some_and(|rows| {
                        rows.iter().any(|r| {
                            r["degradationId"]
                                .as_str()
                                .is_some_and(|id| id.starts_with("translate-hosted-web-search"))
                        })
                    })
                && g["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    catalogue.deployment(id.as_str().unwrap()).unwrap()["providerId"] == "anthropic"
                })
        })
        .expect("a reviewed Messages search translation");
    let transport = Arc::new(Fixture {
        bytes,
        requests: Mutex::new(vec![]),
    });
    let router = Router::builder()
        .credentials(Arc::new(|name| {
            (name == "ANTHROPIC_API_KEY").then(|| "synthetic-search-key".into())
        }))
        .transport(transport.clone())
        .build()
        .unwrap()
        .with_options(
            tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort),
        );
    (router, transport, group["publicModelId"].clone())
}

fn private_search_id(response: &Value) {
    let text = response.to_string();
    assert!(text.contains("srvtoolu_tokedex_v1_"));
    assert!(!text.contains("srvtoolu_check"));
    assert!(!text.contains("private-result"));
}

#[tokio::test]
async fn signed_search_keeps_the_original_messages_prefix_across_both_client_apis() {
    let raw = signed_search_reply();
    let (router, transport, model) = signed_search_router(raw.to_string());
    let user = json!({"role":"user","content":"Find."});
    let next = json!({"role":"user","content":"Again."});
    let tools = json!([{"type":"web_search_20250305","name":"web_search"}]);
    let first = json!(
        router
            .messages()
            .create(json!({"model":model,"messages":[user],"tools":tools,"max_tokens":1024}))
            .await
            .unwrap()
    );
    private_search_id(&first);
    let follow = json!({"model":model,"messages":[user,{"role":"assistant","content":first["content"]},next],"tools":tools,"max_tokens":1024});
    router.messages().create(follow.clone()).await.unwrap();
    assert_eq!(
        transport.requests.lock().unwrap()[1].body["messages"][1]["content"],
        raw["content"]
    );
    let mut changed = follow.clone();
    changed["tools"][0]["max_uses"] = json!(2);
    router.messages().create(changed).await.unwrap_err();
    let (other, other_transport, _) = signed_search_router(raw.to_string());
    other.messages().create(follow).await.unwrap_err();
    assert!(other_transport.requests.lock().unwrap().is_empty());
    let tools = json!([{"type":"web_search"}]);
    let first = json!(
        router
            .responses()
            .create(json!({"model":model,"input":"Find.","tools":tools,"store":true}))
            .await
            .unwrap()
    );
    private_search_id(&first);
    let mut history = vec![user];
    history.extend(first["output"].as_array().unwrap().iter().cloned());
    history.push(next);
    router
        .responses()
        .create(json!({"model":model,"input":history,"tools":tools}))
        .await
        .unwrap();
    router.responses().create(json!({"model":model,"input":"Again.","previous_response_id":first["id"],"tools":tools})).await.unwrap();
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 5);
    for request in &requests[3..] {
        assert_eq!(request.body["messages"][1]["content"], raw["content"]);
    }
}

#[tokio::test]
async fn signed_search_accepts_complete_native_history_from_one_issuer_only() {
    let mut raw = signed_search_reply();
    raw["content"][4]["citations"] = json!([{"type":"web_search_result_location","url":"https://example.org","title":"Reference","cited_text":"Reference","encrypted_index":"private-index"}]);
    let (router, transport, model) = signed_search_router(raw.to_string());
    let mut follow = json!({"model":model,"messages":[{"role":"user","content":"Find."},{"role":"assistant","content":raw["content"]},{"role":"user","content":"Again."}],"tools":[{"type":"web_search_20250305","name":"web_search"}],"max_tokens":1024});
    let answer = json!(router.messages().create(follow.clone()).await.unwrap());
    private_search_id(&answer);
    assert!(!answer.to_string().contains("private-index"));
    assert_eq!(
        transport.requests.lock().unwrap()[0].body["messages"][1]["content"],
        raw["content"]
    );
    // A second Messages host is a possible issuer even when only one
    // host's credentials are currently configured.
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let shared = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "anthropic.messages"
                && g["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|id| {
                        let deployment = catalogue.deployment(id.as_str().unwrap()).unwrap();
                        deployment["enabled"] == true
                            && matches!(
                                deployment["providerId"].as_str(),
                                Some("anthropic" | "azure")
                            )
                            && deployment["operations"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|op| {
                                    op["providerDialectId"] == "anthropic.messages"
                                        && op["fidelityAdmission"]["degradationDecisions"]
                                            .as_array()
                                            .unwrap()
                                            .iter()
                                            .any(|rule| {
                                                rule["clientDialectId"] == "anthropic.messages"
                                                    && rule["degradationId"]
                                                        .as_str()
                                                        .unwrap()
                                                        .starts_with("translate-hosted-web-search")
                                            })
                                })
                    })
                    .count()
                    > 1
        })
        .expect("a Messages address with two search hosts");
    let mut ambiguous = follow.clone();
    ambiguous["model"] = shared["publicModelId"].clone();
    let err = router.messages().create(ambiguous).await.unwrap_err();
    assert!(err.to_string().contains("issuing deployment"), "{err}");
    follow["messages"][1]["content"][2]["content"][0]["encrypted_content"] = json!("");
    router.messages().create(follow).await.unwrap_err();
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn signed_search_stream_keeps_one_handle_from_start_to_completion() {
    let raw = signed_search_reply();
    let mut start = raw.clone();
    start["content"] = json!([]);
    start["stop_reason"] = Value::Null;
    start["usage"]["output_tokens"] = json!(0);
    let mut frames = vec![json!({"type":"message_start","message":start})];
    for (index, block) in raw["content"].as_array().unwrap().iter().enumerate() {
        let mut start = block.clone();
        let mut deltas = vec![];
        if block["type"] == "thinking" {
            start["thinking"] = json!("");
            start["signature"] = json!("");
            deltas.push(json!({"type":"thinking_delta","thinking":block["thinking"]}));
            deltas.push(json!({"type":"signature_delta","signature":block["signature"]}));
        } else if block["type"] == "server_tool_use" {
            start["input"] = json!({});
            deltas
                .push(json!({"type":"input_json_delta","partial_json":block["input"].to_string()}));
        } else if block["type"] == "text" {
            start["text"] = json!("");
            deltas.push(json!({"type":"text_delta","text":block["text"]}));
        }
        frames.push(json!({"type":"content_block_start","index":index,"content_block":start}));
        for delta in deltas {
            frames.push(json!({"type":"content_block_delta","index":index,"delta":delta}));
        }
        frames.push(json!({"type":"content_block_stop","index":index}));
    }
    frames.push(json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":20}}));
    frames.push(json!({"type":"message_stop"}));
    let bytes = frames
        .iter()
        .map(|frame| {
            format!(
                "event: {}\ndata: {frame}\n\n",
                frame["type"].as_str().unwrap()
            )
        })
        .collect();
    let (router, transport, model) = signed_search_router(bytes);
    let request = json!({"model":model,"input":"Find.","tools":[{"type":"web_search_preview"}]});
    let mut stream = router.responses().stream(request);
    let mut events = vec![];
    while let Some(event) = stream.next().await {
        events.push(json!(event.unwrap()));
    }
    private_search_id(&json!(events));
    let response = &events.last().unwrap()["response"];
    let id = &response["output"][1]["id"];
    assert!(id.as_str().unwrap().starts_with("srvtoolu_tokedex_v1_"));
    for frame in ["response.output_item.added", "response.output_item.done"] {
        assert!(
            events
                .iter()
                .any(|e| e["type"] == frame && e["item"]["id"] == *id)
        );
    }
    let mut history = vec![json!({"role":"user","content":"Find."})];
    history.extend(response["output"].as_array().unwrap().iter().cloned());
    history.push(json!({"role":"user","content":"Again."}));
    let mut stream = router
        .responses()
        .stream(json!({"model":model,"input":history,"tools":[{"type":"web_search_preview"}]}));
    while let Some(event) = stream.next().await {
        event.unwrap();
    }
    assert_eq!(
        transport.requests.lock().unwrap()[1].body["messages"][1]["content"],
        raw["content"]
    );
}
