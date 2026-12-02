use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::ResponseStreamOptions;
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
use tokedex_google as google;
use tokedex_google::GoogleOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;

struct NativeCandidates {
    google: bool,
    bodies: Mutex<Vec<Value>>,
}

impl NativeCandidates {
    fn response(&self, stream: bool) -> Value {
        if self.google {
            json!({"responseId":"native","modelVersion":"invented","candidates":[{"index":2,"content":{"role":"model","parts":[{"text":"first"}]},"finishReason":"STOP"},{"index":0,"content":{"role":"model","parts":[{"text":"second"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}})
        } else {
            let mut response = json!({"id":"native","model":"invented","created":1,"choices":[{"index":2,"message":{"role":"assistant","content":"first"},"finish_reason":"stop"},{"index":0,"message":{"role":"assistant","content":"second"},"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}});
            if stream {
                for choice in response["choices"].as_array_mut().unwrap() {
                    choice["delta"] = choice["message"].clone();
                    choice.as_object_mut().unwrap().remove("message");
                }
            }
            response
        }
    }
}

#[async_trait]
impl HttpTransport for NativeCandidates {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let streamed =
            request.body["stream"] == true || request.url.contains(":streamGenerateContent");
        self.bodies.lock().unwrap().push(request.body);
        let response = self.response(streamed);
        let bytes = if streamed {
            format!(
                "data: {response}\n\n{}",
                if self.google { "" } else { "data: [DONE]\n\n" }
            )
            .into_bytes()
        } else {
            serde_json::to_vec(&response).unwrap()
        };
        Ok(HttpResponse::bytes(200, bytes))
    }
}

#[tokio::test]
async fn public_native_factories_preserve_multi_candidate_invocations_and_stream_coordinates() {
    for (google, defaults) in [(false, false), (true, false), (false, true), (true, true)] {
        let transport = Arc::new(NativeCandidates {
            google,
            bodies: Mutex::new(vec![]),
        });
        let provider: Arc<dyn tokedex_core::provider::Provider> = if google {
            let mut options = GoogleOptions::new("obvious-fixture-key");
            options.transport = Some(transport.clone());
            if defaults {
                options.default_args = Some(
                    json!({"generationConfig":{"candidateCount":2}})
                        .as_object()
                        .unwrap()
                        .clone(),
                );
            }
            Arc::new(google::google(options).unwrap())
        } else {
            let mut options = OpenAiOptions::new("obvious-fixture-key");
            options.api = OpenAiApi::ChatCompletions;
            options.transport = Some(transport.clone());
            if defaults {
                options.default_args = Some(json!({"n":2}).as_object().unwrap().clone());
            }
            Arc::new(openai::openai(options).unwrap())
        };
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "invented".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        let mut request = json!({"model":"public","input":"hello"});
        if !defaults {
            request["candidateCount"] = json!(2);
        }
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        let result = respond(&router, request.clone(), ResponseCallOptions::default())
            .await
            .unwrap();
        assert_eq!(result.responses.len(), 2);
        assert_eq!(
            result
                .coordinates
                .iter()
                .map(|value| value.candidate_index)
                .collect::<Vec<_>>(),
            vec![2, 0]
        );
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["invocation"]["usage"]["totalTokens"], 5);
        assert!(value["responses"][0].get("usage").is_none());
        let events = stream_response(&router, request, ResponseStreamOptions::default())
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let reconstructed = tokedex_core::ir::accumulate_model_invocation_stream(
            events
                .iter()
                .map(|event| serde_json::to_value(event).unwrap()),
        )
        .unwrap();
        assert_eq!(
            tokedex_core::ir::output_text(&reconstructed.responses[0]),
            "first"
        );
        assert_eq!(
            tokedex_core::ir::output_text(&reconstructed.responses[1]),
            "second"
        );
        assert_eq!(reconstructed.coordinates, result.coordinates);
        assert_eq!(
            serde_json::to_value(reconstructed).unwrap()["invocation"]["usage"]["totalTokens"],
            5
        );
        let sent = transport.bodies.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert!(sent.iter().all(|body| if google {
            body["generationConfig"]["candidateCount"] == 2
        } else {
            body["n"] == 2
        }));
    }
}
