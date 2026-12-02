use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::router::create_router;
use tokedex_openai as openai;
use tokedex_openai::OpenAiOptions;
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        let response = json!({"id":"native-fixture","model":"fixture-model","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}});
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
#[tokio::test]
async fn caller_routed_responses_omit_null_and_preserve_explicit_store() {
    for stream in [false, true] {
        for store in [
            None,
            Some(Value::Null),
            Some(json!(false)),
            Some(json!(true)),
        ] {
            let http = Arc::new(Recorded(Mutex::new(vec![])));
            let mut options = OpenAiOptions::new("obvious-fixture-key");
            options.transport = Some(http.clone());
            let router = create_router(RouterConfig {
                routes: vec![Route {
                    deployment_id: None,
                    provider: Arc::new(openai::openai(options).unwrap()),
                    model: "fixture-model".into(),
                    tags: None,
                }],
                ..Default::default()
            })
            .unwrap();
            let mut request = json!({"model":"public-fixture","input":"ordinary"});
            if let Some(store) = &store {
                request["store"] = store.clone();
            }
            let request = CanonicalResponseRequest::from_value(request).unwrap();
            if stream {
                let mut events = stream_response(&router, request, ResponseCallOptions::default());
                while let Some(event) = events.next().await {
                    event.unwrap();
                }
            } else {
                respond(&router, request, ResponseCallOptions::default())
                    .await
                    .unwrap();
            }
            let calls = http.0.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(
                calls[0].get("store"),
                store.as_ref().filter(|value| !value.is_null()),
                "stream={stream}"
            );
        }
    }
}
