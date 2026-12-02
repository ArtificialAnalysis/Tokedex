use futures::StreamExt;
use serde_json::{Value, json};
use tokedex::BatchClientError;
use tokedex::BatchFile;
use tokedex::BatchItem;
use tokedex::BatchOperation;
use tokedex::BatchResult;
use tokedex::BatchResultOptions;
use tokedex::BatchSubmission;
use tokedex::Router;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_json, body_string, header, method, path, query_param, query_param_is_missing},
};

const KEY: &str = "fixture-router-key";
const ID: &str = "fixture-job";

fn submission() -> BatchSubmission {
    BatchSubmission {
        model: "fixture-model".into(),
        operation: BatchOperation::Responses,
        items: vec![BatchItem {
            custom_id: "question".into(),
            body: json!({"input": "Say hello"}),
        }],
        client_dialect_id: Some("openai.responses".into()),
    }
}

fn job(status: &str) -> Value {
    json!({"id": ID, "native": {"status": status}})
}

#[tokio::test]
async fn submits_polls_streams_results_and_cancels_over_http() {
    let server = MockServer::start().await;
    let router = Router::new(tokedex::GatewayOptions::new(
        format!("{}/proxy///?#", server.uri()),
        KEY,
    ))
    .unwrap();
    let client = router.batches();
    let auth = || header("authorization", format!("Bearer {KEY}"));
    let collection = "/proxy/v1/batches";
    let status_path = format!("{collection}/{ID}");
    Mock::given(method("POST"))
        .and(path(collection))
        .and(auth())
        .and(body_json(json!({
            "model": "fixture-model",
            "operation": "responses",
            "items": [{"customId": "question", "body": {"input": "Say hello"}}],
            "clientDialectId": "openai.responses"
        })))
        .respond_with(ResponseTemplate::new(201).set_body_json(job("validating")))
        .expect(1)
        .mount(&server)
        .await;
    for (priority, status) in [(1, "in_progress"), (2, "completed")] {
        Mock::given(method("GET"))
            .and(path(&status_path))
            .and(auth())
            .respond_with(ResponseTemplate::new(200).set_body_json(job(status)))
            .with_priority(priority)
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
    }
    let line = "{\"custom_id\":\"question\",\"error\":{\"code\":\"invalid_request\"}}\n";
    Mock::given(method("GET"))
        .and(path(format!("{status_path}/results")))
        .and(query_param("file", "errors"))
        .and(auth())
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(line, "application/x-ndjson; charset=utf-8"),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("{status_path}/cancel")))
        .and(auth())
        .and(body_string(""))
        .respond_with(ResponseTemplate::new(200).set_body_json(job("cancelling")))
        .expect(1)
        .mount(&server)
        .await;

    let created = client
        .create(&submission(), Default::default())
        .await
        .unwrap();
    assert_eq!(created.id, ID);
    assert_eq!(created.native["status"], "validating");
    for status in ["in_progress", "completed"] {
        assert_eq!(
            client
                .retrieve(&created.id, Default::default())
                .await
                .unwrap()
                .native["status"],
            status,
        );
    }
    let BatchResult::File { response } = client
        .results(
            &created.id,
            BatchResultOptions {
                file: Some(BatchFile::Errors),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected a streamed JSONL result");
    };
    let mut chunks = response.body;
    let mut output = Vec::new();
    while let Some(chunk) = chunks.next().await {
        output.extend_from_slice(&chunk.unwrap());
    }
    assert_eq!(output, line.as_bytes());
    assert_eq!(
        client
            .cancel(&created.id, Default::default())
            .await
            .unwrap()
            .native["status"],
        "cancelling",
    );
}

#[tokio::test]
async fn returns_inline_results_and_signed_download_urls() {
    let server = MockServer::start().await;
    let router = Router::new(tokedex::GatewayOptions::new(server.uri(), KEY)).unwrap();
    let client = router.batches();
    let signed_url = format!("{}/signed?signature=fixture", server.uri());
    #[cfg(feature = "arbitrary-precision")]
    let exact = "18446744073709551617";
    #[cfg(not(feature = "arbitrary-precision"))]
    let exact = "18446744073709551615";
    let data = json!([{"customId": "question", "result": {"text": "Hello", "id": exact.parse::<serde_json::Number>().unwrap()}}]);
    for (id, body) in [
        ("inline", json!({"kind": "inline", "data": data})),
        (
            "downloads",
            json!({"kind": "downloads", "urls": {"output.jsonl": signed_url}}),
        ),
    ] {
        Mock::given(method("GET"))
            .and(path(format!("/v1/batches/{id}/results")))
            .and(query_param_is_missing("file"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .expect(1)
            .mount(&server)
            .await;
    }
    let BatchResult::Inline { data: actual } =
        client.results("inline", Default::default()).await.unwrap()
    else {
        panic!("expected inline results");
    };
    assert_eq!(actual[0]["result"]["id"].to_string(), exact);
    assert_eq!(actual, data);
    let BatchResult::Downloads { urls } = client
        .results("downloads", Default::default())
        .await
        .unwrap()
    else {
        panic!("expected provider-signed URLs");
    };
    assert_eq!(urls["output.jsonl"], signed_url);
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
}

#[tokio::test]
async fn surfaces_http_errors_without_following_redirects_or_invalid_ids() {
    let server = MockServer::start().await;
    let router = Router::new(tokedex::GatewayOptions::new(server.uri(), KEY)).unwrap();
    let client = router.batches();
    Mock::given(method("POST"))
        .and(path("/v1/batches"))
        .respond_with(ResponseTemplate::new(307).insert_header("location", "/untrusted"))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/batches/missing"))
        .respond_with(ResponseTemplate::new(404).set_body_json(
            json!({"error": {"code": "batch_job_unavailable", "message": "Job unavailable"}}),
        ))
        .expect(1)
        .mount(&server)
        .await;

    assert!(matches!(
        client.create(&submission(), Default::default()).await,
        Err(BatchClientError::Response { status: 307, .. }),
    ));
    let error = client
        .retrieve("missing", Default::default())
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "Job unavailable");
    assert!(matches!(
        error,
        BatchClientError::Response { status: 404, code: Some(code), .. } if code == "batch_job_unavailable",
    ));
    assert!(matches!(
        client.retrieve("..", Default::default()).await,
        Err(BatchClientError::InvalidJobId),
    ));
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
}

#[tokio::test]
async fn injected_transport_keeps_call_context_and_cancelled_calls_never_dispatch() {
    use async_trait::async_trait;
    use std::sync::{Arc, Mutex};
    use tokedex::BatchResultOptions;
    use tokedex::GatewayOptions;
    use tokedex_core::errors::RouterError;
    use tokedex_core::provider::RequestContext;
    use tokedex_core::transport::HttpRequest;
    use tokedex_core::transport::HttpResponse;
    use tokedex_core::transport::HttpTransport;
    #[derive(Default)]
    struct Recording(Mutex<Vec<HttpRequest>>);
    #[async_trait]
    impl HttpTransport for Recording {
        async fn send(
            &self,
            request: HttpRequest,
            context: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            assert_eq!(context.timeout, Some(std::time::Duration::from_secs(2)));
            self.0.lock().unwrap().push(request);
            let mut response = HttpResponse::bytes(200, "{\"line\":true}\n");
            response
                .headers
                .insert("content-type".into(), "application/x-ndjson".into());
            Ok(response)
        }
    }
    let transport = Arc::new(Recording::default());
    let router = Router::new(GatewayOptions {
        provider_order: Default::default(),
        headers: Default::default(),
        on_response_headers: None,
        base_url: "https://router.example.test/proxy".into(),
        api_key: KEY.into(),
        transport: Some(transport.clone()),
    })
    .unwrap();
    let client = router.batches();
    let token = tokedex::CancellationToken::new();
    token.cancel();
    let cancelled = router.with_options(tokedex::RequestOptions::default().cancel(token));
    assert!(
        cancelled
            .batches()
            .retrieve(ID, Default::default())
            .await
            .is_err()
    );
    assert!(transport.0.lock().unwrap().is_empty());
    let context = tokedex::BatchCallOptions {
        timeout: Some(std::time::Duration::from_secs(2)),
        ..Default::default()
    };
    let BatchResult::File { response } = client
        .results(
            "job?with#reserved%characters",
            BatchResultOptions {
                context,
                ..Default::default()
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected stream")
    };
    assert_eq!(
        response.collect("fixture", "batch").await.unwrap(),
        "{\"line\":true}\n"
    );
    let calls = transport.0.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].url,
        "https://router.example.test/proxy/v1/batches/job%3Fwith%23reserved%25characters/results"
    );
    assert_eq!(calls[0].headers["authorization"], format!("Bearer {KEY}"));
    assert!(calls[0].body.is_null());
}
