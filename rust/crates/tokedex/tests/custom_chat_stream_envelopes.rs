//! A custom Chat stream keeps its lifecycle valid across envelope chunks a server adds.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::Arc;
use tokedex::{Router, RouterCustomModel, RouterOptions, wire};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

struct Fixture(String);
#[async_trait]
impl HttpTransport for Fixture {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        Ok(HttpResponse::bytes(200, self.0.clone()))
    }
}

fn chunk(choices: Value) -> String {
    format!(
        "data: {}\n\n",
        json!({"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model-snapshot","choices":choices})
    )
}

#[tokio::test]
async fn a_leading_chunk_with_an_empty_model_does_not_invalidate_the_stream() {
    // A content-filter preamble, as Azure sends first: no choices and blank identity fields.
    let preamble = json!({"choices":[],"created":0,"id":"","model":"","object":"","prompt_filter_results":[{"prompt_index":0,"content_filter_results":{"hate":{"filtered":false,"severity":"safe"}}}]});
    let body = format!(
        "data: {preamble}\n\n{}{}{}data: [DONE]\n\n",
        chunk(json!([{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}])),
        chunk(json!([{"index":0,"delta":{"content":"Hello"},"finish_reason":null}])),
        chunk(json!([{"index":0,"delta":{},"finish_reason":"stop"}])),
    );
    let mut model =
        RouterCustomModel::new("fixture-public", "https://resource.example.invalid/openai");
    model.upstream_model = Some("fixture-model".into());
    let router = Router::new(RouterOptions {
        custom_models: vec![model],
        transport: Some(Arc::new(Fixture(body))),
        ..Default::default()
    })
    .unwrap();
    let request =
        wire::ChatCompletionsRequest::new("fixture-public", vec![wire::Message::user("hello")]);
    let events: Vec<_> = router.chat().completions().stream(request).collect().await;
    let events = events.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    let text: String = events
        .iter()
        .flat_map(|event| event.choices.iter())
        .filter_map(|choice| choice.delta.content.as_ref().map(String::as_str))
        .collect();
    assert_eq!(text, "Hello");
}
