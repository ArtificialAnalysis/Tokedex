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

fn router(body: String) -> Router {
    let mut model =
        RouterCustomModel::new("fixture-public", "https://resource.example.invalid/openai");
    model.upstream_model = Some("fixture-model".into());
    Router::new(RouterOptions {
        custom_models: vec![model],
        transport: Some(Arc::new(Fixture(body))),
        ..Default::default()
    })
    .unwrap()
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
    let router = router(body);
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

#[tokio::test]
async fn parallel_chat_calls_start_with_arguments_and_assemble_once() {
    let calls = |items: Value| {
        chunk(json!([{"index":0,"delta":{"tool_calls":items},"finish_reason":null}]))
    };
    let body = [
        calls(json!([
            {"index":0,"id":"first","type":"function","function":{"name":"lookup","arguments":""}},
            {"index":1,"id":"second","type":"function","function":{"name":"lookup","arguments":"{\"city\":"}}
        ])),
        calls(json!([{"index":0,"function":{"arguments":"{\"city\":"}}])),
        calls(json!([{"index":1,"function":{"arguments":"\"Rome\"}"}}])),
        calls(json!([{"index":0,"function":{"arguments":"\"Paris\"}"}}])),
        chunk(json!([{"index":0,"delta":{},"finish_reason":"tool_calls"}])),
        "data: [DONE]\n\n".into(),
    ]
    .concat();
    let router = router(body);
    let mut stream = router.chat().completions().stream(json!({
        "model":"fixture-public","messages":[{"role":"user","content":"Weather?"}],
        "tools":[{"type":"function","function":{"name":"lookup","parameters":{
            "type":"object","properties":{"city":{"type":"string"}}
        }}}]
    }));
    let mut arguments: [Option<String>; 2] = [None, None];
    while let Some(chunk) = stream.next().await {
        for choice in chunk.unwrap().choices {
            for call in choice.delta.tool_calls.into_iter().flatten() {
                let index = call.index as usize;
                if let Some(text) = &mut arguments[index] {
                    text.push_str(&call.function.unwrap().arguments.unwrap());
                } else {
                    let id = ["first", "second"][index];
                    assert_eq!(
                        json!(call),
                        json!({"index":index,"id":id,"type":"function",
                            "function":{"name":"lookup","arguments":""}})
                    );
                    arguments[index] = call.function.unwrap().arguments;
                }
            }
        }
    }
    assert_eq!(arguments[0].as_deref(), Some(r#"{"city":"Paris"}"#));
    assert_eq!(arguments[1].as_deref(), Some(r#"{"city":"Rome"}"#));
}
