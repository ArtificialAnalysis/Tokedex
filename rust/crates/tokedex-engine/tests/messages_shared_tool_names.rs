//! Two tools with one name never reach a Messages provider, through the Router or through a
//! client of its own.
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic::{AnthropicOptions, anthropic};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{EngineError, EngineOptions as RouterOptions};

#[derive(Default)]
struct Messages(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Messages {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        let mut message = json!({
            "id": "msg_1", "type": "message", "role": "assistant", "model": request.body["model"],
            "content": [], "stop_reason": "end_turn", "stop_sequence": null,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        });
        self.0.lock().unwrap().push(request.body);
        if !stream {
            return Ok(HttpResponse::bytes(200, message.to_string()));
        }
        message["stop_reason"] = Value::Null;
        let events = [
            json!({"type": "message_start", "message": message}),
            json!({"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": 1}}),
            json!({"type": "message_stop"}),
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
        Ok(HttpResponse::bytes(200, body))
    }
}

/// A Responses model only Messages providers serve, with functions and custom tools.
fn messages_model() -> String {
    let installed = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    installed.catalogue().compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            let operations = group["operations"].as_array().unwrap();
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && operations.iter().all(|operation| {
                    operation["providerDialectId"] == "anthropic.messages"
                        && operation["fidelityAdmission"]["degradationDecisions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|rule| rule["degradationId"] == "custom-tool-as-string-function")
                })
        })
        .unwrap()["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn request(model: &str, fidelity: &str, tools: Value) -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(
        json!({"model": model, "input": "Hi", "fidelity": fidelity, "tools": tools}),
    )
    .unwrap()
}

fn function(name: &str) -> Value {
    json!({"type": "function", "name": name, "parameters": {"type": "object"}})
}

/// The path and feature of each reason for a refusal.
fn reasons(error: RouterError) -> Vec<(String, String)> {
    let RouterError::FidelityError(error) = error else {
        panic!("{error}")
    };
    let issues = error.issues.into_iter();
    issues.map(|issue| (issue.path, issue.feature)).collect()
}

fn names(sent: &Messages) -> Vec<Vec<Value>> {
    let sent = sent.0.lock().unwrap();
    sent.iter()
        .map(|body| {
            let tools = body["tools"].as_array().unwrap().iter();
            tools.map(|tool| tool["name"].clone()).collect()
        })
        .collect()
}

fn second_name() -> [(String, String); 1] {
    [("$.tools[1].name".into(), "tool name declared twice".into())]
}

#[tokio::test]
async fn the_router_refuses_a_shared_name_at_the_second_tool() {
    let model = messages_model();
    let sent = Arc::new(Messages::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
        })),
        transport: Some(sent.clone()),
        ..Default::default()
    })
    .unwrap();
    let call = async |fidelity: &str, tools: Value, streamed: bool| {
        let request = request(&model, fidelity, tools);
        let error = if streamed {
            let events = router.stream(request).collect::<Vec<_>>().await;
            events.into_iter().find_map(Result::err)
        } else {
            router.respond(request).await.err()
        };
        error.map(|error| {
            let EngineError::Router(error) = error else {
                panic!("{error}")
            };
            reasons(*error)
        })
    };
    let custom = json!({"type": "custom", "name": "a"});
    for streamed in [false, true] {
        for (fidelity, first, second) in [
            ("strict", function("a"), function("a")),
            ("best_effort", function("a"), function("a")),
            ("best_effort", function("a"), custom.clone()),
            ("best_effort", custom.clone(), function("a")),
            ("best_effort", custom.clone(), custom.clone()),
        ] {
            let tools = json!([first, second]);
            let refused = call(fidelity, tools.clone(), streamed).await;
            assert_eq!(refused.unwrap(), second_name(), "{tools}");
        }
    }
    assert!(names(&sent).is_empty());
    for streamed in [false, true] {
        let tools = json!([custom, function("b")]);
        assert_eq!(call("best_effort", tools, streamed).await, None);
    }
    assert_eq!(names(&sent), [["a", "b"], ["a", "b"]]);
}

#[tokio::test]
async fn a_client_of_its_own_refuses_a_shared_name_at_the_second_tool() {
    let sent = Arc::new(Messages::default());
    let mut options = AnthropicOptions::new("obvious-fixture-key");
    options.max_output_tokens = Some(64);
    options.transport = Some(sent.clone());
    let client = anthropic(options).unwrap();
    let call = async |fidelity: &str, tools: Value, streamed: bool| {
        let request = request("claude-3-5-haiku-latest", fidelity, tools);
        let context = RequestContext::default();
        if streamed {
            let events = client.stream_events(request, context.into());
            let events = events.collect::<Vec<_>>().await;
            events.into_iter().find_map(Result::err)
        } else {
            client.invoke(request, context.into()).await.err()
        }
        .map(reasons)
    };
    for fidelity in ["strict", "best_effort"] {
        for streamed in [false, true] {
            let shared = json!([function("a"), function("a")]);
            let refused = call(fidelity, shared, streamed).await;
            assert_eq!(refused.unwrap(), second_name());
        }
    }
    assert!(names(&sent).is_empty());
    for streamed in [false, true] {
        let tools = json!([function("a"), function("b")]);
        assert_eq!(call("strict", tools, streamed).await, None);
    }
    assert_eq!(names(&sent), [["a", "b"], ["a", "b"]]);
}
