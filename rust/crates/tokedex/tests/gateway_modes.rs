use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex::{
    BatchClientError, BatchItem, BatchOperation, BatchSubmission, GatewayOptions, Router,
    RouterError, RouterOptions, RunRequest,
};
use tokedex_core::{
    provider::RequestContext,
    transport::{HttpMethod, HttpRequest, HttpResponse, HttpTransport},
};

struct MockHttp {
    requests: Mutex<Vec<HttpRequest>>,
    reply: fn(&HttpRequest) -> HttpResponse,
}
#[async_trait]
impl HttpTransport for MockHttp {
    async fn send(
        &self,
        request: HttpRequest,
        _ctx: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = (self.reply)(&request);
        self.requests.lock().unwrap().push(request);
        Ok(response)
    }
}
fn mock(reply: fn(&HttpRequest) -> HttpResponse) -> Arc<MockHttp> {
    Arc::new(MockHttp {
        requests: Default::default(),
        reply,
    })
}
fn json_response(status: u16, value: Value) -> HttpResponse {
    HttpResponse::bytes(status, value.to_string())
}

#[tokio::test]
async fn gateway_model_detail_requests_the_selected_client_api() {
    let transport = mock(|request| {
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.url,
            "https://gateway.example/proxy/v1/models/invented-maker%2Ffixture-model?client_dialect_id=openai.responses"
        );
        json_response(
            200,
            json!({"id":"invented-maker/fixture-model","object":"model","client_dialect_id":"openai.responses"}),
        )
    });
    let mut options = GatewayOptions::new("https://gateway.example/proxy", "gateway-fixture-key");
    options.transport = Some(transport.clone());
    let router = Router::new(options).unwrap();
    let row = router
        .models()
        .retrieve_for_dialect("invented-maker/fixture-model", "openai.responses")
        .await
        .unwrap();
    assert_eq!(row.model.client_dialect_id, "openai.responses");
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn gateway_helpers_discover_messages_and_generate_without_provider_credentials() {
    let http = mock(|request| {
        assert_eq!(
            request.headers["authorization"],
            "Bearer gateway-fixture-key"
        );
        match reqwest::Url::parse(&request.url).unwrap().path() {
            "/proxy/v1/models" => json_response(
                200,
                json!({"object":"list","models":[],"data":[{"object":"model","id":"local-model","client_dialect_id":"anthropic.messages"}]}),
            ),
            "/proxy/v1/messages" => {
                assert_eq!(request.body["model"], "local-model");
                assert!(request.body["messages"].is_array());
                assert!(request.body.get("max_tokens").is_none());
                json_response(
                    200,
                    json!({"type":"message","id":"msg_fixture","role":"assistant","model":"model-served","content":[{"type":"text","text":"hello"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"output_tokens":1}}),
                )
            }
            "/proxy/v1/responses" => json_response(
                403,
                json!({"error":{"message":"rejected gateway-fixture-key"}}),
            ),
            path => panic!("unexpected route {path}"),
        }
    });
    let router = Router::new(GatewayOptions {
        provider_order: Default::default(),
        headers: Default::default(),
        on_response_headers: None,
        base_url: "https://gateway.example/proxy".into(),
        api_key: "gateway-fixture-key".into(),
        transport: Some(http.clone()),
    })
    .unwrap();
    let run = tokedex::run_tools(&router, RunRequest::new("local-model", "hello"))
        .await
        .unwrap();
    assert_eq!(run.final_response.text, "hello");
    let failure = router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new("local-model", "hello"))
        .await
        .unwrap_err();
    assert!(!format!("{failure:?}").contains("gateway-fixture-key"));
    assert!(
        matches!(failure,tokedex::Error::Router(err) if matches!(*err,RouterError::Provider{status_code:Some(403),..}))
    );
    assert_eq!(http.requests.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn gateway_tool_runs_end_on_a_messages_turn_that_never_matched_its_schema() {
    use tokedex::{ClientDialect, RunEvent, StreamExt};
    let http = mock(|request| {
        let usage = json!({"input_tokens":2,"output_tokens":1});
        if request.body["stream"] != true {
            return json_response(
                200,
                json!({"type":"message","id":"msg_fixture","role":"assistant","model":"model-served","content":[{"type":"text","text":"partial"}],"stop_reason":"schema_enforcement_failed","usage":usage}),
            );
        }
        let events = [
            json!({"type":"message_start","message":{"type":"message","id":"msg_fixture","role":"assistant","model":"model-served","content":[],"usage":usage}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-fixture","name":"lookup","input":{}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{"}}),
            json!({"type":"message_delta","delta":{"stop_reason":"schema_enforcement_failed"},"usage":usage}),
            json!({"type":"message_stop"}),
        ];
        let body: String = events
            .iter()
            .map(|event| {
                format!(
                    "event: {}\ndata: {event}\n\n",
                    event["type"].as_str().unwrap()
                )
            })
            .collect();
        let mut response = HttpResponse::bytes(200, body);
        response
            .headers
            .insert("content-type".into(), "text/event-stream".into());
        response
    });
    let mut options = GatewayOptions::new("https://gateway.invalid", "fixture-key");
    options.transport = Some(http.clone());
    let router = Router::new(options).unwrap();
    let request =
        || RunRequest::new("local-model", "hello").client_dialect_id(ClientDialect::Messages);
    let result = tokedex::run_tools(&router, request()).await.unwrap();
    assert!(
        json!(result.final_response)
            .to_string()
            .contains("schema_enforcement_failed")
    );
    let events: Vec<_> = tokedex::stream_tools(&router, request()).collect().await;
    let Some(RunEvent::RunFailed { error }) = events.last() else {
        panic!("{:?}", events.last());
    };
    assert_eq!(json!(error)["issues"][0]["path"], "$.termination");
    assert_eq!(http.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn gateway_refusals_keep_the_wire_code_message_and_parameter() {
    use tokedex::{StreamExt, wire::ResponsesRequest};
    let http = mock(|request| {
        let detail = json!({"code":"unsupported","message":"Invalid message","param":"input[0]"});
        if request.body["stream"] == true {
            let mut event = detail;
            event["type"] = json!("error");
            let mut response = HttpResponse::bytes(200, format!("event: error\ndata: {event}\n\n"));
            response
                .headers
                .insert("content-type".into(), "text/event-stream".into());
            response
        } else {
            let mut detail = detail;
            detail["type"] = json!("invalid_request_error");
            json_response(422, json!({"error":detail}))
        }
    });
    let mut options = GatewayOptions::new("https://gateway.invalid", "fixture-key");
    options.transport = Some(http);
    let router = Router::new(options).unwrap();
    for streaming in [false, true] {
        let request = ResponsesRequest::new("fixture", "hello");
        let failure = if streaming {
            router
                .responses()
                .stream(request)
                .next()
                .await
                .unwrap()
                .unwrap_err()
        } else {
            router.responses().create(request).await.unwrap_err()
        };
        let tokedex::Error::Router(error) = failure else {
            panic!("expected an HTTP error")
        };
        let RouterError::Provider {
            status_code,
            message,
            provider_code,
            provider_type,
            raw: Some(raw),
            ..
        } = *error
        else {
            panic!("expected a structured refusal")
        };
        assert_eq!(status_code, Some(if streaming { 200 } else { 422 }));
        assert_eq!(message, "Invalid message");
        assert_eq!(provider_code.as_deref(), Some("unsupported"));
        assert_eq!(
            provider_type.as_deref(),
            Some(if streaming {
                "error"
            } else {
                "invalid_request_error"
            })
        );
        let detail = raw.get("error").unwrap_or(&raw);
        assert_eq!(detail["param"], "input[0]");
    }
}

#[tokio::test]
async fn responses_parse_preserves_wire_response_and_validates_only_completed_answers() {
    use tokedex::wire::{Presence, ResponsesRequest, ResponsesRequestText, TextVerbosity};

    #[derive(Debug, schemars::JsonSchema, serde::Deserialize, PartialEq)]
    struct Answer {
        #[schemars(range(min = 1, max = 5))]
        rating: i32,
    }
    fn reply(input: &str) -> Value {
        let message = |content: Value| json!({"type":"message", "status":"completed", "role":"assistant", "content":[content], "x-item-field":"example"});
        let answer =
            message(json!({"type":"output_text", "text":"{\"rating\":3}", "x-block-field":false}));
        let mut status = "completed";
        let output = match input {
            "answer" => vec![
                json!({"type":"message","status":"completed","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]}),
                answer,
            ],
            "refusal" => vec![
                answer,
                message(json!({"type":"refusal","refusal":"unavailable"})),
            ],
            "incomplete" => {
                status = "incomplete";
                vec![answer]
            }
            "call" => vec![
                json!({"type":"function_call","name":"lookup","arguments":"{}","call_id":"call-fixture"}),
            ],
            "invalid" => vec![message(
                json!({"type":"output_text","text":"{\"rating\":8}"}),
            )],
            input => panic!("unexpected input {input}"),
        };
        json!({"object":"response","id":"resp-fixture","model":"hidden","created_at":1,"status":status,"output":output,"metadata":{"fixture":true}, "x-provider-field":{"opaque":[null,7]}})
    }

    let http = mock(|request| {
        assert!(request.url.ends_with("/v1/responses"));
        let text = &request.body["text"];
        assert_eq!(text["verbosity"], "low");
        assert_eq!(text["format"]["type"], "json_schema");
        assert_eq!(text["format"]["name"], "response");
        assert_eq!(text["format"]["strict"], true);
        assert_eq!(
            text["format"]["schema"]["properties"]["rating"]["maximum"].as_f64(),
            Some(5.)
        );
        json_response(200, reply(request.body["input"].as_str().unwrap()))
    });
    let router = Router::new(GatewayOptions {
        transport: Some(http.clone()),
        ..GatewayOptions::new("https://fixture.example", "fixture-key")
    })
    .unwrap();
    let scoped = router
        .with_options(tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    let request = |prompt: &str| {
        let mut request = ResponsesRequest::new("hidden", prompt);
        request.text = Presence::Value(ResponsesRequestText {
            verbosity: Presence::Value(TextVerbosity::Low),
            ..Default::default()
        });
        request
    };
    for client in [&router, &scoped] {
        for input in ["answer", "refusal", "incomplete", "call"] {
            let parsed = client
                .responses()
                .parse::<Answer>(request(input))
                .await
                .unwrap();
            assert_eq!(
                parsed.output_parsed,
                (input == "answer").then_some(Answer { rating: 3 })
            );
            assert_eq!(serde_json::to_value(parsed.response).unwrap(), reply(input));
        }
    }
    assert!(matches!(
        router.responses().parse::<Answer>(request("invalid")).await,
        Err(tokedex::Error::StructuredOutput(_))
    ));
    let mut conflict = request("conflict");
    conflict.text = Presence::Value(ResponsesRequestText {
        format: Some(json!({"type":"json_object"})),
        ..Default::default()
    });
    assert!(router.responses().parse::<Answer>(conflict).await.is_err());
    let requests = http.requests.lock().unwrap();
    assert_eq!(requests.len(), 9);
    assert!(
        !requests[0]
            .headers
            .contains_key("x-tokedex-fidelity-policy")
    );
    assert_eq!(requests[4].headers["x-tokedex-fidelity-policy"], "strict");
}

#[tokio::test]
async fn responses_parse_sends_a_required_nullable_field_and_parses_null() {
    #[derive(Debug, schemars::JsonSchema, serde::Deserialize, PartialEq)]
    struct Answer {
        #[schemars(schema_with = "tokedex::nullable_schema::<String>")]
        comment: Option<String>,
    }

    let http = mock(|request| {
        assert!(request.url.ends_with("/v1/responses"));
        assert_eq!(
            request.body["text"]["format"]["schema"],
            json!({
                "type": "object",
                "properties": { "comment": { "anyOf": [{ "type": "string" }, { "type": "null" }] } },
                "required": ["comment"],
                "additionalProperties": false,
            }),
        );
        json_response(
            200,
            json!({
                "object":"response", "id":"resp-fixture", "model":"fixture", "created_at":1,
                "status":"completed", "output":[{
                    "type":"message", "status":"completed", "role":"assistant",
                    "content":[{"type":"output_text", "text":"{\"comment\":null}"}],
                }],
            }),
        )
    });
    let router = Router::new(GatewayOptions {
        transport: Some(http),
        ..GatewayOptions::new("https://fixture.example", "fixture-key")
    })
    .unwrap();

    let parsed = router
        .responses()
        .parse::<Answer>(tokedex::wire::ResponsesRequest::new(
            "fixture",
            "Return an empty comment.",
        ))
        .await
        .unwrap();
    assert_eq!(parsed.output_parsed, Some(Answer { comment: None }));
}

#[tokio::test]
async fn embedded_file_batch_cleans_up_only_definitive_rejections() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let group = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"].as_array().is_some_and(|ids| {
                    ids.iter().all(|id| {
                        let d = catalogue.deployment(id.as_str().unwrap()).unwrap();
                        d["enabled"] == true
                            && d["providerId"] == "openai"
                            && d["nativeBatch"]["status"] == "supported"
                            && d["operations"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|op| op["nativeOperationId"] == "openai.responses.create")
                    })
                })
        })
        .expect("reviewed file Batch route");
    let submission = BatchSubmission {
        model: group["publicModelId"].as_str().unwrap().into(),
        operation: BatchOperation::Responses,
        items: vec![BatchItem {
            custom_id: "row".into(),
            body: json!({"input":"hello","model":"caller-supplied"}),
        }],
        client_dialect_id: None,
    };
    let create = |transport: Arc<MockHttp>| {
        Router::new(RouterOptions {
            batch_receipt_secret: Some("test-receipt-secret".into()),
            transport: Some(transport),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-provider-key".into())
            })),
            ..Default::default()
        })
        .unwrap()
    };
    fn reply(request: &HttpRequest, status: u16) -> HttpResponse {
        if request.url.ends_with("/v1/files") {
            assert!(request.headers["content-type"].starts_with("multipart/form-data; boundary="));
            let body = request.body.as_str().unwrap();
            assert!(body.contains("application/jsonl") && body.contains("\"custom_id\":\"row\""));
            assert!(!body.contains("caller-supplied"));
            json_response(200, json!({"id":"fixture-file"}))
        } else if request.url.ends_with("/v1/batches") {
            assert_eq!(request.body["input_file_id"], "fixture-file");
            json_response(status, json!({"error":{"message":"job submission failed"}}))
        } else {
            assert!(request.url.ends_with("/v1/files/fixture-file"));
            assert_eq!(request.method, HttpMethod::Delete);
            json_response(200, json!({"deleted":true}))
        }
    }
    for (transport, requests) in [(mock(|r| reply(r, 422)), 3), (mock(|r| reply(r, 503)), 2)] {
        let router = create(transport.clone());
        let result = router
            .batches()
            .create(&submission, Default::default())
            .await;
        assert!(
            matches!(result, Err(BatchClientError::Response { status: 502, code: Some(code), message })
                if code == "batch_provider_error" && message == "The Batch request could not be completed.")
        );
        assert_eq!(transport.requests.lock().unwrap().len(), requests);
    }
}

#[tokio::test]
async fn embedded_google_batch_pending_inline_results_are_a_conflict() {
    let router = Router::new(RouterOptions {
        batch_receipt_secret: Some("obvious-receipt-fixture".into()),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-provider-key".into())
        })),
        transport: Some(mock(|request| {
            if request.method == HttpMethod::Post {
                assert!(request.url.ends_with(":batchGenerateContent"));
            } else {
                assert!(request.url.ends_with("/v1beta/batches/one"));
            }
            json_response(200, json!({"name":"batches/one","done":false}))
        })),
        ..Default::default()
    })
    .unwrap();
    let model = router
        .models()
        .list()
        .await
        .unwrap()
        .into_iter()
        .find(|row| {
            row.client_dialect_id == "google.generate-content"
                && row.native_batch.as_deref().is_some_and(|capabilities| {
                    capabilities.iter().any(|capability| {
                        capability.available
                            && capability.operation == BatchOperation::GenerateContent
                    })
                })
        })
        .expect("reviewed GenerateContent Batch route");
    let batches = router.batches();
    let job = batches
        .create(
            &BatchSubmission {
                model: model.id,
                operation: BatchOperation::GenerateContent,
                client_dialect_id: None,
                items: vec![BatchItem {
                    custom_id: "one".into(),
                    body: json!({"contents":[]}),
                }],
            },
            Default::default(),
        )
        .await
        .unwrap();
    let result = batches.results(&job.id, Default::default()).await;
    assert!(
        matches!(result, Err(BatchClientError::Response { status: 409, code: Some(code), message })
            if code == "batch_results_unavailable" && message == "Batch results are unavailable.")
    );
}

#[tokio::test]
async fn gateway_native_calls_forward_the_strictest_explicit_fidelity_policy() {
    use tokedex::{
        FidelityPolicy::{BestEffort, Strict},
        RequestOptions, StreamExt, wire,
    };

    let transport = mock(|_| json_response(422, json!({"error":{"message":"fixture refusal"}})));
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        ..GatewayOptions::new("https://gateway.invalid", "fixture-key")
    })
    .unwrap();

    // Omission delegates the default to the gateway. Neither per-call control can relax strict.
    for (typed, raw, expected) in [
        (None, None, None),
        (Some(Strict), None, Some("strict")),
        (Some(BestEffort), None, Some("best_effort")),
        (None, Some("strict"), Some("strict")),
        (None, Some("best_effort"), Some("best_effort")),
        (Some(Strict), Some("best_effort"), Some("strict")),
        (Some(BestEffort), Some("strict"), Some("strict")),
    ] {
        let mut options = RequestOptions::default();
        if let Some(policy) = typed {
            options = options.fidelity(policy);
        }
        if let Some(header) = raw {
            options = options.headers([("X-Tokedex-Fidelity-Policy".into(), header.into())]);
        }
        let client = router.with_options(options);
        let responses = client.responses();
        let chat = client.chat().completions();
        let messages = client.messages();
        let input = || wire::ResponsesRequest::new("fixture", "check");
        let user = || vec![wire::Message::user("check")];
        let prompt = || wire::ChatCompletionsRequest::new("fixture", user());
        let turn = || wire::MessagesRequest::new("fixture", user());
        assert!(responses.create(input()).await.is_err());
        assert!(responses.stream(input()).next().await.unwrap().is_err());
        assert!(chat.create(prompt()).await.is_err());
        assert!(chat.stream(prompt()).next().await.unwrap().is_err());
        assert!(messages.create(turn()).await.is_err());
        assert!(messages.stream(turn()).next().await.unwrap().is_err());

        let sent = std::mem::take(&mut *transport.requests.lock().unwrap());
        let policies: Vec<_> = sent
            .iter()
            .map(|request| {
                request
                    .headers
                    .get("x-tokedex-fidelity-policy")
                    .map(String::as_str)
            })
            .collect();
        assert_eq!(policies, [expected; 6], "typed={typed:?} raw={raw:?}");
    }
}

#[tokio::test]
async fn native_gateway_headers_preserve_trace_controls_fidelity_and_error_disclosures() {
    let transport = mock(|request| {
        assert_eq!(request.headers["authorization"], "Bearer fixture-key");
        assert_eq!(request.headers["x-tokedex-project-id"], "example");
        assert_eq!(request.headers["x-opencode-session"], "ses_fixture");
        assert_eq!(request.headers["x-grok-session-id"], "grok_fixture");
        assert_eq!(request.headers["x-vibe-session-id"], "vibe_fixture");
        assert_eq!(request.headers["x-mirror-session-id"], "mirror_fixture");
        assert_eq!(request.headers["x-tokedex-trace"], "false");
        assert_eq!(request.headers["x-tokedex-fidelity-policy"], "strict");
        assert!(!request.headers.contains_key("x-provider-private"));
        let mut response = json_response(403, json!({"error":{"message":"denied"}}));
        response.headers.extend([
            ("X-Tokedex-Request-Id".into(), "req-test".into()),
            ("x-should-retry".into(), "false".into()),
            ("Set-Cookie".into(), "private".into()),
            ("x-tokedex-model".into(), "served".into()),
        ]);
        response
    });
    let observed = Arc::new(Mutex::new(Vec::new()));
    let copies = observed.clone();
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        headers: [
            ("X-Tokedex-Trace".into(), "true".into()),
            ("x-tokedex-project-id".into(), "example".into()),
        ]
        .into(),
        on_response_headers: Some(Arc::new(move |headers| {
            copies.lock().unwrap().push(headers.clone())
        })),
        ..GatewayOptions::new("https://example.test", "fixture-key")
    })
    .unwrap();
    let controls = tokedex::RequestOptions::default()
        .fidelity(tokedex::FidelityPolicy::BestEffort)
        .headers([
            ("X-Tokedex-Fidelity-Policy".into(), " strict ".into()),
            ("X-Tokedex-Trace".into(), "false".into()),
            ("X-OpenCode-Session".into(), "ses_fixture".into()),
            ("X-Grok-Session-Id".into(), "grok_fixture".into()),
            ("X-Vibe-Session-Id".into(), "vibe_fixture".into()),
            ("X-Mirror-Session-Id".into(), "mirror_fixture".into()),
            ("authorization".into(), "external".into()),
            ("x-provider-private".into(), "value".into()),
        ]);
    let request = || tokedex::wire::ResponsesRequest::new("fixture", "hello");
    assert!(
        router
            .with_options(controls)
            .responses()
            .create(request())
            .await
            .is_err()
    );
    assert_eq!(
        *observed.lock().unwrap(),
        vec![
            [
                ("x-tokedex-request-id".into(), "req-test".into()),
                ("x-should-retry".into(), "false".into()),
                ("x-tokedex-model".into(), "served".into())
            ]
            .into()
        ]
    );
    let embedded = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    for client in [&router, &embedded] {
        let controls = tokedex::RequestOptions::default()
            .fidelity(tokedex::FidelityPolicy::Strict)
            .headers([("x-tokedex-fidelity-policy".into(), "unknown".into())]);
        let err = client
            .with_options(controls)
            .responses()
            .create(request())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("x-tokedex-fidelity-policy"));
    }
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn gateway_batch_policy_overrides_defaults_and_reports_public_headers() {
    let transport = mock(|request| {
        assert_eq!(request.headers["x-tokedex-fidelity-policy"], "best_effort");
        assert_eq!(request.headers["x-tokedex-trace"], "false");
        let mut response = json_response(200, json!({"id":"receipt","native":{}}));
        response
            .headers
            .insert("retry-after-ms".into(), "10".into());
        response
    });
    let base = GatewayOptions::new("https://example.test", "fixture-key");
    assert!(
        Router::new(GatewayOptions {
            headers: [("x-tokedex-fidelity-policy".into(), "invalid".into())].into(),
            ..base.clone()
        })
        .is_err()
    );
    let observed = Arc::new(Mutex::new(Vec::new()));
    let copies = observed.clone();
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        headers: [
            ("x-tokedex-fidelity-policy".into(), "strict".into()),
            ("x-tokedex-trace".into(), "false".into()),
        ]
        .into(),
        on_response_headers: Some(Arc::new(move |headers| {
            copies.lock().unwrap().push(headers.clone())
        })),
        ..base
    })
    .unwrap();
    for controls in [
        tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort),
        tokedex::RequestOptions::default()
            .headers([("x-tokedex-fidelity-policy".into(), "best_effort".into())]),
    ] {
        router
            .with_options(controls)
            .batches()
            .retrieve("receipt", Default::default())
            .await
            .unwrap();
    }
    let seen = observed.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(seen.iter().all(|headers| headers["retry-after-ms"] == "10"));
}

#[tokio::test]
async fn gateway_receives_hosted_search_unchanged() {
    use tokedex::StreamExt;
    let transport = mock(|_| {
        json_response(
            422,
            json!({"error":{"message":"refused by gateway","code":"unsupported"}}),
        )
    });
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        ..GatewayOptions::new("https://gateway.example/proxy", "gateway-fixture-key")
    })
    .unwrap();
    let messages = json!([{"role":"user","content":"hello"}]);
    let chat = json!({"model":"fixture-model","messages":messages,"web_search_options":{}});
    let hosted = json!({"model":"fixture-model","messages":messages,"max_tokens":32,"stream":true,
        "tools":[{"type":"web_search_20250305","name":"web_search"}]});
    let cached = json!({"model":"fixture-model","input":"hi","tool_choice":"none",
        "tools":[{"type":"web_search","external_web_access":false}]});
    router
        .chat()
        .completions()
        .create(chat.clone())
        .await
        .unwrap_err();
    router
        .messages()
        .stream(hosted.clone())
        .next()
        .await
        .unwrap()
        .unwrap_err();
    router.responses().create(cached.clone()).await.unwrap_err();
    let sent = transport.requests.lock().unwrap();
    assert_eq!(sent.len(), 3);
    for (request, expected) in sent.iter().zip([chat, hosted, cached]) {
        assert_eq!(request.body.to_string(), expected.to_string());
    }
}

#[tokio::test]
async fn gateway_clients_send_native_bodies_as_written() {
    use tokedex::{StreamExt, wire};
    let transport = mock(|_| {
        json_response(
            422,
            json!({"error":{"message":"request is not supported","code":"unsupported"}}),
        )
    });
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        ..GatewayOptions::new("https://gateway.example/proxy", "gateway-fixture-key")
    })
    .unwrap();
    // Router metadata, a non-boolean stream member, a mistyped control and an
    // untyped input item are the gateway's to admit or refuse.
    let responses = json!({"model":"fixture-model","task_type":"general","input":[{"role":"user","content":"hello"}],"stream":0,"temperature":"warm"});
    assert!(router.responses().create(responses.clone()).await.is_err());
    // A body no typed request can hold still reaches the gateway.
    let chat = json!({"model":"fixture-model","messages":5});
    assert!(
        router
            .chat()
            .completions()
            .create(chat.clone())
            .await
            .is_err()
    );
    let messages = json!({"model":"fixture-model","messages":[{"role":"user","content":"hello"}]});
    assert!(
        router
            .messages()
            .stream(messages.clone())
            .collect::<Vec<_>>()
            .await[0]
            .is_err()
    );
    let gemini = json!({"task_type":"general","contents":[{"parts":[{"text":"hello"}]}]});
    assert!(
        router
            .generate_content()
            .create("fixture-model", gemini.clone())
            .await
            .is_err()
    );
    // A typed request is sent as its native JSON, router metadata included.
    let mut typed = wire::ResponsesRequest::new("fixture-model", "hello");
    typed.task_type = Some(wire::TaskType::General);
    assert!(router.responses().create(typed).await.is_err());
    // Only a stream member that contradicts the method is the SDK's to refuse.
    let contradicting = json!({"model":"fixture-model","input":"hello","stream":true});
    assert!(router.responses().create(contradicting).await.is_err());
    let mut streamed = messages.clone();
    streamed["stream"] = json!(true);
    let sent: Vec<String> = transport
        .requests
        .lock()
        .unwrap()
        .iter()
        .map(|request| request.body.to_string())
        .collect();
    assert_eq!(
        sent,
        [
            responses.to_string(),
            chat.to_string(),
            streamed.to_string(),
            gemini.to_string(),
            json!({"task_type":"general","model":"fixture-model","input":"hello"}).to_string(),
        ]
    );
}

#[tokio::test]
async fn gateway_gemini_encodes_a_namespaced_public_model_once_for_generate_and_stream() {
    use tokedex::StreamExt;
    let transport = mock(|request| {
        assert_eq!(request.headers["x-goog-api-key"], "gateway-fixture-key");
        assert!(!request.headers.contains_key("authorization"));
        assert!(request.body.get("model").is_none());
        assert!(request.body.get("stream").is_none());
        assert!(request.body["contents"].is_array());
        let reply = json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP"}],"modelVersion":"native-wire-model"});
        if request.url.contains(":streamGenerateContent") {
            let mut response = HttpResponse::bytes(200, format!("data: {reply}\n\n"));
            response
                .headers
                .insert("content-type".into(), "text/event-stream".into());
            response
        } else {
            json_response(200, reply)
        }
    });
    let router = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        ..GatewayOptions::new("https://gateway.example/proxy", "gateway-fixture-key")
    })
    .unwrap();
    let input: tokedex::wire::GeminiRequest =
        serde_json::from_value(json!({"contents":[{"role":"user","parts":[{"text":"hello"}]}]}))
            .unwrap();
    let generated = router
        .generate_content()
        .create("maker/model.v1.2", input)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(generated).unwrap()["modelVersion"],
        "native-wire-model"
    );
    let input: tokedex::wire::GeminiRequest =
        serde_json::from_value(json!({"contents":[{"role":"user","parts":[{"text":"hello"}]}]}))
            .unwrap();
    let chunks = router
        .generate_content()
        .stream("maker/model.v1.2", input)
        .collect::<Vec<_>>()
        .await;
    assert_eq!(chunks.len(), 1);
    assert_eq!(
        serde_json::to_value(chunks.into_iter().next().unwrap().unwrap()).unwrap()["modelVersion"],
        "native-wire-model"
    );
    let seen = transport.requests.lock().unwrap();
    assert_eq!(
        seen.iter()
            .map(|request| request.url.as_str())
            .collect::<Vec<_>>(),
        [
            "https://gateway.example/proxy/v1/models/maker%2Fmodel.v1.2:generateContent",
            "https://gateway.example/proxy/v1/models/maker%2Fmodel.v1.2:streamGenerateContent?alt=sse",
        ]
    );
}

#[tokio::test]
async fn gemini_eof_requires_terminal_metadata_for_each_observed_candidate_or_a_prompt_block() {
    use tokedex::StreamExt;
    let transport = mock(|request| {
        let partial = json!({"candidates":[{"index":1,"content":{"parts":[{"text":"one"}]}},{"index":0,"finishReason":"STOP"}]});
        let frames = if request.url.contains("complete:") {
            vec![
                partial,
                json!({"candidates":[{"index":1,"finishReason":"STOP"}]}),
            ]
        } else if request.url.contains("partial:") {
            vec![partial]
        } else if request.url.contains("blocked:") {
            vec![json!({"promptFeedback":{"blockReason":"SAFETY"}})]
        } else {
            vec![json!({"promptFeedback":{}})]
        };
        let mut response = HttpResponse::bytes(
            200,
            frames
                .iter()
                .map(|frame| format!("data: {frame}\n\n"))
                .collect::<String>(),
        );
        response
            .headers
            .insert("content-type".into(), "text/event-stream".into());
        response
    });
    let router = Router::new(GatewayOptions {
        transport: Some(transport),
        ..GatewayOptions::new("https://example.test", "fixture-key")
    })
    .unwrap();
    for (model, complete) in [
        ("complete", true),
        ("partial", false),
        ("blocked", true),
        ("empty", false),
    ] {
        let input: tokedex::wire::GeminiRequest = serde_json::from_value(
            json!({"contents":[{"role":"user","parts":[{"text":"hello"}]}]}),
        )
        .unwrap();
        let results = router
            .generate_content()
            .stream(model, input)
            .collect::<Vec<_>>()
            .await;
        assert_eq!(
            results.last().unwrap().is_ok(),
            complete,
            "{model}: {results:?}"
        );
    }
}

#[tokio::test]
async fn batch_cancellation_from_either_scope_stops_dispatch_and_file_reads() {
    use tokedex::{
        BatchCallOptions, BatchResult, BatchResultOptions, CancellationToken, RequestOptions,
        StreamExt,
    };
    let transport = mock(|_| {
        let mut response = HttpResponse::bytes(200, "{}\n");
        response
            .headers
            .insert("content-type".into(), "application/x-ndjson".into());
        response
    });
    let gateway = Router::new(GatewayOptions {
        transport: Some(transport.clone()),
        ..GatewayOptions::new("https://example.test", "fixture-key")
    })
    .unwrap();
    let embedded = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    for router in [&gateway, &embedded] {
        for cancel_scoped in [false, true] {
            let scope = CancellationToken::new();
            let call = CancellationToken::new();
            if cancel_scoped {
                scope.cancel()
            } else {
                call.cancel()
            }
            let result = router
                .with_options(RequestOptions::default().cancel(scope.clone()))
                .batches()
                .retrieve(
                    "receipt",
                    BatchCallOptions {
                        cancel: Some(call.clone()),
                        timeout: None,
                        providers: None,
                        provider_order: None,
                    },
                )
                .await;
            assert!(
                matches!(result, Err(BatchClientError::Transport(e)) if matches!(*e, RouterError::Network { .. }))
            );
            assert_eq!(scope.is_cancelled(), cancel_scoped);
            assert_eq!(call.is_cancelled(), !cancel_scoped);
        }
    }
    assert!(transport.requests.lock().unwrap().is_empty());
    for cancel_scoped in [false, true] {
        let scope = CancellationToken::new();
        let call = CancellationToken::new();
        let result = gateway
            .with_options(RequestOptions::default().cancel(scope.clone()))
            .batches()
            .results(
                "receipt",
                BatchResultOptions {
                    context: BatchCallOptions {
                        cancel: Some(call.clone()),
                        timeout: None,
                        providers: None,
                        provider_order: None,
                    },
                    file: None,
                },
            )
            .await
            .unwrap();
        let BatchResult::File { mut response } = result else {
            panic!("expected JSONL");
        };
        if cancel_scoped {
            scope.cancel()
        } else {
            call.cancel()
        }
        assert!(response.body.next().await.unwrap().is_err());
    }
}

#[tokio::test]
async fn gateway_count_preserves_disclosed_changes_and_rejects_invalid_headers() {
    let http = mock(|request| {
        let mut response = json_response(200, json!({"input_tokens":17}));
        let mut decision = json!({
            "policy":"best_effort","providerProfileId":"fixture","fidelity":"lossy_transform",
            "degradations":[{
                "code":"provider.degradation.anthropic.thinking_budget_omitted",
                "path":"$.reasoning.mode","feature":"thinking budget",
                "source":"reasoning","action":"omit","reason":"budget removed",
                "reasoning":{
                    "requested":{"mode":"manual","effort":"high","budgetTokens":1024},
                    "effective":{"mode":"adaptive","effort":"high"}
                }
            }]
        });
        let header = match request.body["model"].as_str().unwrap() {
            "absent" => return response,
            "malformed" => "{".into(),
            "invalid" => {
                decision["degradations"][0]["reasoning"]["effective"]["mode"] = json!("unknown");
                decision.to_string()
            }
            "unsupported" => {
                decision["fidelity"] = json!("unsupported");
                decision.to_string()
            }
            _ => decision.to_string(),
        };
        response
            .headers
            .insert("X-Tokedex-Fidelity-V1".into(), header);
        response
            .headers
            .insert("x-tokedex-token-count".into(), "estimated".into());
        response
    });
    let mut options = GatewayOptions::new("https://gateway.example", "gateway-fixture-key");
    options.transport = Some(http);
    let router = Router::new(options).unwrap();
    let input = |model: &str| {
        tokedex::wire::MessagesRequest::new(model, vec![tokedex::wire::Message::user("hello")])
    };
    let result = router
        .messages()
        .count_tokens(input("valid"))
        .await
        .unwrap();
    assert_eq!(result.input_tokens, 17);
    assert!(result.estimated);
    let report = result.fidelity.unwrap();
    let values = report.degradations[0].reasoning.as_ref().unwrap();
    assert_eq!(values.requested.budget_tokens, Some(1024.into()));
    assert_eq!(
        values.effective.mode,
        Some(tokedex::FidelityReasoningMode::Adaptive)
    );
    assert_eq!(values.effective.budget_tokens, None);
    assert!(
        router
            .messages()
            .count_tokens(input("absent"))
            .await
            .unwrap()
            .fidelity
            .is_none()
    );
    for model in ["malformed", "invalid", "unsupported"] {
        let error = router
            .messages()
            .count_tokens(input(model))
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("invalid gateway fidelity report"),
            "{error:?}"
        );
    }
}
