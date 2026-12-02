//! Nongenerating native Messages counts expose estimator provenance.
use async_trait::async_trait;
use std::sync::Arc;
use tokedex::{Router, RouterCustomModel, RouterCustomProtocol, wire};
use tokedex_core::{
    errors::RouterError,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};

struct NoHttp;
#[async_trait]
impl HttpTransport for NoHttp {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        panic!("custom token counting must not invent an upstream tokenizer endpoint")
    }
}

fn router() -> Router {
    Router::builder()
        .transport(Arc::new(NoHttp))
        .custom_model(
            RouterCustomModel::new("fixture", "http://localhost:1").with_protocol(
                RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 127,
                },
            ),
        )
        .build()
        .unwrap()
}

#[tokio::test]
async fn custom_count_is_an_explicit_estimate_and_checks_generation_controls() {
    let router = router();
    let request = wire::MessagesRequest::new("fixture", vec![wire::Message::user("hello")]);
    let result = router
        .messages()
        .count_tokens(request.clone())
        .await
        .unwrap();
    assert!(result.estimated);
    assert!(result.input_tokens > 0);
    for field in ["fallbacks", "fallback_credit_token"] {
        let mut request = request.clone();
        request.fields.insert(field.into(), serde_json::json!([]));
        assert!(router.messages().count_tokens(request).await.is_err());
    }
    let mut request = request;
    request.max_tokens = Some(128.into());
    assert!(
        router.messages().count_tokens(request).await.is_err(),
        "counting retains ordinary request admission"
    );
}

#[tokio::test]
async fn cancellation_prevents_even_estimated_counts() {
    let token = tokedex::CancellationToken::new();
    token.cancel();
    let router = router().with_options(tokedex::RequestOptions::default().cancel(token));
    let error = router
        .messages()
        .count_tokens(wire::MessagesRequest::new(
            "fixture",
            vec![wire::Message::user("hello")],
        ))
        .await
        .unwrap_err();
    assert!(
        matches!(error, tokedex::Error::Router(error) if matches!(*error, RouterError::Network {subkind: tokedex_core::errors::NetworkErrorSubkind::Abort, ..}))
    );
}
