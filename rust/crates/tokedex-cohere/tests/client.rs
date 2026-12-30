//! The Cohere client over core's canonical execution, against a mock server.
use futures::StreamExt;
use serde_json::{Value, json};
use tokedex_cohere::{ApiKey, CohereOptions, cohere};
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::types::InputModality;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const MODEL: &str = "invented-cohere-model";
const KEY: &str = "invented-cohere-key";

fn options(server: &MockServer) -> CohereOptions {
    CohereOptions {
        api_key: Some(ApiKey::Static(KEY.into())),
        base_url: Some(server.uri()),
        headers: Some(vec![(
            "x-invented-tenant".into(),
            "tenant-header-value".into(),
        )]),
        ..CohereOptions::default()
    }
}

fn request(fields: Value) -> CanonicalResponseRequest {
    let mut request = json!({"model": MODEL, "input": "Hi"});
    for (key, value) in fields.as_object().expect("fields") {
        request[key] = value.clone();
    }
    CanonicalResponseRequest::from_value(request).expect("canonical request")
}

fn reply(text: &str, citations: Value, finish: &str) -> Value {
    json!({"id": "cohere-response-1", "finish_reason": finish,
        "message": {"role": "assistant", "content": [{"type": "text", "text": text}], "citations": citations},
        "usage": {"tokens": {"input_tokens": 5, "output_tokens": 2}}})
}

async fn respond(
    server: &MockServer,
    body: ResponseTemplate,
    fields: Value,
) -> Result<Value, RouterError> {
    Mock::given(method("POST"))
        .and(path("/v2/chat"))
        .respond_with(body)
        .mount(server)
        .await;
    let provider = cohere(options(server)).unwrap();
    let client = provider.canonical_client().unwrap();
    client
        .respond(request(fields), RequestContext::new())
        .await
        .map(|result| serde_json::to_value(&result.responses[0]).unwrap())
}

#[tokio::test]
async fn posts_v2_chat_with_a_bearer_and_decodes() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v2/chat"))
        .and(header("authorization", format!("Bearer {KEY}").as_str()))
        .respond_with(ResponseTemplate::new(200).set_body_json(reply(
            "Hello",
            json!([]),
            "COMPLETE",
        )))
        .expect(1)
        .mount(&server)
        .await;
    let provider = cohere(options(&server)).unwrap();
    let result = provider
        .canonical_client()
        .unwrap()
        .respond(request(json!({})), RequestContext::new())
        .await
        .unwrap();
    let response = serde_json::to_value(&result.responses[0]).unwrap();
    assert_eq!(response["output"][0]["content"][0]["text"], "Hello");
    assert_eq!(response["status"], "completed");
    assert!(response["id"].as_str().unwrap().starts_with("resp_"));
    let sent: Value =
        serde_json::from_slice(&server.received_requests().await.unwrap()[0].body).unwrap();
    assert!(sent.get("stream").is_none());
    assert!(sent.get("stream_options").is_none());
}

#[tokio::test]
async fn scrubs_sent_values_from_citations_and_the_finish_reason() {
    let server = MockServer::start().await;
    let citation =
        json!({"start": 0, "end": 2, "text": format!("{KEY} tenant-header-value"), "sources": []});
    let response = respond(
        &server,
        ResponseTemplate::new(200).set_body_json(reply("Hi", json!([citation]), "COMPLETE")),
        json!({}),
    )
    .await
    .unwrap();
    let text = response["extensions"].to_string();
    assert!(
        !text.contains(KEY) && !text.contains("tenant-header-value"),
        "{text}"
    );
}

#[tokio::test]
async fn scrubs_a_streamed_error_and_citation() {
    let server = MockServer::start().await;
    let sse = [
        json!({"type": "message-start", "id": "s1"}),
        json!({"type": "citation-start", "delta": {"message": {"citations": {"text": KEY, "sources": []}}}}),
        json!({"type": "message-end", "delta": {"finish_reason": "ERROR", "error": format!("bad key {KEY}")}}),
    ]
    .iter()
    .map(|packet| format!("event: {}\ndata: {packet}\n\n", packet["type"].as_str().unwrap()))
    .collect::<String>();
    Mock::given(method("POST"))
        .and(path("/v2/chat"))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(sse.into_bytes(), "text/event-stream"),
        )
        .mount(&server)
        .await;
    let provider = cohere(options(&server)).unwrap();
    let mut events = provider
        .canonical_client()
        .unwrap()
        .stream(request(json!({})), RequestContext::new());
    let mut last = Value::Null;
    while let Some(event) = events.next().await {
        last = serde_json::to_value(event.expect("stream event")).unwrap();
    }
    assert_eq!(last["type"], "response.failed");
    assert!(!last.to_string().contains(KEY), "{last}");
}

#[tokio::test]
async fn maps_cohere_statuses() {
    for (status, kind, credential) in [
        (401, ProviderErrorSubkind::Authentication, true),
        (498, ProviderErrorSubkind::Authentication, true),
        (402, ProviderErrorSubkind::PermissionDenied, false),
        (429, ProviderErrorSubkind::RateLimit, false),
        (503, ProviderErrorSubkind::ServiceUnavailable, false),
        (500, ProviderErrorSubkind::ServerError, false),
        (307, ProviderErrorSubkind::ServerError, false),
    ] {
        let server = MockServer::start().await;
        let body =
            ResponseTemplate::new(status).set_body_json(json!({"message": "invented failure"}));
        match respond(&server, body, json!({})).await {
            Err(RouterError::Provider {
                subkind,
                credential_fault,
                ..
            }) => {
                assert_eq!(
                    (subkind, credential_fault),
                    (kind, credential),
                    "status {status}"
                );
            }
            other => panic!("status {status}: {other:?}"),
        }
    }
    let server = MockServer::start().await;
    let body = ResponseTemplate::new(400)
        .set_body_json(json!({"message": "too many tokens in the prompt"}));
    assert!(matches!(
        respond(&server, body, json!({})).await,
        Err(RouterError::Provider {
            subkind: ProviderErrorSubkind::ContextWindowExceeded,
            ..
        })
    ));
}

#[tokio::test]
async fn refuses_a_named_effort_before_sending() {
    let server = MockServer::start().await;
    let result = respond(
        &server,
        ResponseTemplate::new(200).set_body_json(reply("x", json!([]), "COMPLETE")),
        json!({"reasoning": {"effort": "high"}}),
    )
    .await;
    assert!(
        matches!(result, Err(RouterError::FidelityError(_))),
        "{result:?}"
    );
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[test]
fn the_ambient_key_goes_to_cohere_only() {
    let error = cohere(CohereOptions {
        base_url: Some("https://proxy.invalid".into()),
        ..CohereOptions::default()
    })
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("COHERE_API_KEY is sent to https://api.cohere.com only"),
        "{error}"
    );
    assert!(cohere(CohereOptions::default()).is_ok());
    assert!(
        cohere(CohereOptions {
            base_url: Some("https://proxy.invalid".into()),
            api_key: Some(ApiKey::Static("k".into())),
            ..CohereOptions::default()
        })
        .is_ok()
    );
    assert!(
        cohere(CohereOptions {
            api_key: Some(ApiKey::Static(" ".into())),
            ..CohereOptions::default()
        })
        .is_err()
    );
}

/// The shape of Cohere's live stream: named events, then an unnamed `data: [DONE]`.
fn live_stream(events: usize, tail: &str) -> String {
    let packets = [
        json!({"type": "message-start", "id": "r5", "delta": {"message": {"role": "assistant", "content": [], "tool_plan": "", "tool_calls": [], "citations": []}}}),
        json!({"type": "content-start", "index": 0, "delta": {"message": {"content": {"type": "text", "text": ""}}}}),
        json!({"type": "content-delta", "index": 0, "delta": {"message": {"content": {"text": "Hi"}}}}),
        json!({"type": "content-end", "index": 0}),
        json!({"type": "message-end", "delta": {"finish_reason": "COMPLETE", "usage": {"billed_units": {"input_tokens": 4, "output_tokens": 2}, "tokens": {"input_tokens": 9, "output_tokens": 3}, "cached_tokens": 4}}}),
    ];
    packets[..events]
        .iter()
        .map(|packet| {
            format!(
                "event: {}\ndata: {packet}\n\n",
                packet["type"].as_str().unwrap()
            )
        })
        .collect::<String>()
        + tail
}

async fn streamed(body: String) -> Result<Vec<Value>, RouterError> {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v2/chat"))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(body.into_bytes(), "text/event-stream"),
        )
        .mount(&server)
        .await;
    let provider = cohere(options(&server)).unwrap();
    let mut stream = provider
        .canonical_client()
        .unwrap()
        .stream(request(json!({})), RequestContext::new());
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(serde_json::to_value(event?).unwrap());
    }
    Ok(events)
}

#[tokio::test]
async fn refuses_a_done_record_before_message_end_and_any_record_after_done() {
    let late = "event: content-end\ndata: {\"type\":\"content-end\",\"index\":0}\n\n";
    for body in [
        live_stream(4, "data: [DONE]\n\n"),
        live_stream(5, &format!("data: [DONE]\n\n{late}")),
        live_stream(5, "data: [DONE]\n\ndata: [DONE]\n\n"),
    ] {
        assert!(matches!(
            streamed(body).await,
            Err(RouterError::Provider { .. })
        ));
    }
}

/// A transport whose body sends the stream and then never ends, and does not
/// itself watch for cancellation, so only the stream loop can stop it.
struct HeldOpen(String);

#[async_trait::async_trait]
impl tokedex_core::transport::HttpTransport for HeldOpen {
    async fn send(
        &self,
        _: tokedex_core::transport::HttpRequest,
        _: RequestContext,
    ) -> Result<tokedex_core::transport::HttpResponse, RouterError> {
        let first = futures::stream::iter([Ok(bytes::Bytes::from(self.0.clone()))]);
        Ok(tokedex_core::transport::HttpResponse {
            status: 200,
            headers: [("content-type".to_owned(), "text/event-stream".to_owned())].into(),
            body: Box::pin(first.chain(futures::stream::pending())),
        })
    }
}

#[tokio::test]
async fn cancels_a_stream_held_open_after_done() {
    let provider = cohere(CohereOptions {
        api_key: Some(ApiKey::Static(KEY.into())),
        transport: Some(std::sync::Arc::new(HeldOpen(live_stream(
            5,
            "data: [DONE]\n\n",
        )))),
        ..CohereOptions::default()
    })
    .unwrap();
    let context = RequestContext::new();
    let cancel = context.cancel.clone();
    let mut stream = provider
        .canonical_client()
        .unwrap()
        .stream(request(json!({})), context);
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        cancel.cancel();
    });
    let last = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut last = None;
        while let Some(event) = stream.next().await {
            last = Some(event);
        }
        last
    })
    .await
    .expect("cancellation ends a stream held open after [DONE]");
    assert!(
        matches!(
            last,
            Some(Err(RouterError::Network {
                subkind: tokedex_core::errors::NetworkErrorSubkind::Abort,
                ..
            }))
        ),
        "{last:?}"
    );
}

#[tokio::test]
async fn an_http_error_echoing_the_sent_values_carries_none_of_them() {
    let server = MockServer::start().await;
    let echoed = format!("{KEY} tenant-header-value");
    let body = json!({"message": echoed, "id": KEY, "code": KEY, "type": "tenant-header-value"});
    let error = respond(
        &server,
        ResponseTemplate::new(401)
            .set_body_json(body)
            .insert_header("x-request-id", KEY)
            .insert_header("x-invented-tenant", "tenant-header-value"),
        json!({}),
    )
    .await
    .expect_err("HTTP 401");
    let text = format!(
        "{error:?} {error} {}",
        serde_json::to_string(&error.to_data()).unwrap()
    );
    for sent in [KEY, "tenant-header-value"] {
        assert!(!text.contains(sent), "a sent value survived: {text}");
    }
}

fn image_request(model: &str) -> CanonicalResponseRequest {
    request(
        json!({"model": model, "input": [{"type": "message", "role": "user", "content": [
        {"type": "input_text", "text": "Look."},
        {"type": "input_image", "source": {"type": "base64", "mediaType": "image/png", "data": "iVBORw0KGgo="}}]}]}),
    )
}

#[tokio::test]
async fn an_image_the_model_does_not_take_is_refused_before_cohere_is_asked() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(reply("Hi", json!([]), "COMPLETE")))
        .expect(0)
        .mount(&server)
        .await;
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let reviewed = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| deployment["providerId"] == "cohere")
        .expect("a reviewed Cohere model");
    let text_only = reviewed["upstreamModelId"].as_str().unwrap();
    let from_catalogue = format!(
        "the catalogue does not admit image input for {text_only} on {}",
        reviewed["providerApiId"].as_str().unwrap()
    );
    for (model, declared, reason) in [
        (text_only, None, from_catalogue.clone()),
        // What the caller declares never overrides what the catalogue reviewed.
        (text_only, Some(vec![InputModality::Image]), from_catalogue),
        (
            MODEL,
            None,
            format!(
                "{MODEL} has no reviewed input authority; declare input_modalities on the client to send it image input"
            ),
        ),
        (
            MODEL,
            Some(vec![]),
            format!(
                "{MODEL} has no reviewed input authority, and this client's input_modalities do not declare image input"
            ),
        ),
    ] {
        let provider = cohere(CohereOptions {
            input_modalities: declared,
            ..options(&server)
        })
        .unwrap();
        let client = provider.canonical_client().unwrap();
        let expected = json!([{"code": "provider.image_input.unsupported", "path": "$.input[0].content[1]",
            "feature": "image input", "fidelity": "unsupported", "reason": reason}]);
        let analysis = (client.analyze.as_ref().unwrap())(
            &serde_json::to_value(image_request(model)).unwrap(),
        )
        .unwrap();
        assert_eq!(serde_json::to_value(&analysis.issues).unwrap(), expected);
        let answered = client
            .respond(image_request(model), RequestContext::new())
            .await
            .map(|_| ());
        let streamed = client
            .stream(image_request(model), RequestContext::new())
            .next()
            .await
            .expect("the refusal")
            .map(|_| ());
        for refused in [answered, streamed] {
            let Err(RouterError::FidelityError(error)) = refused else {
                panic!("{model}: {refused:?}");
            };
            assert_eq!(serde_json::to_value(&error.issues).unwrap(), expected);
        }
    }
}

#[tokio::test]
async fn an_image_reaches_a_model_its_caller_declares_takes_one() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v2/chat"))
        .respond_with(ResponseTemplate::new(200).set_body_json(reply("Hi", json!([]), "COMPLETE")))
        .expect(1)
        .mount(&server)
        .await;
    let provider = cohere(CohereOptions {
        input_modalities: Some(vec![InputModality::Image]),
        ..options(&server)
    })
    .unwrap();
    provider
        .canonical_client()
        .unwrap()
        .respond(image_request(MODEL), RequestContext::new())
        .await
        .unwrap();
    let sent = &server.received_requests().await.unwrap()[0];
    let body: Value = serde_json::from_slice(&sent.body).unwrap();
    assert_eq!(body["messages"][0]["content"][1]["type"], "image_url");
}
