//! A tool may not take a custom tool's name where the custom tool is sent as a function: the
//! provider's answer names a function either way, so the name is all that tells the two apart.
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{EngineError, EngineOptions as RouterOptions};

const CHAT: &str = "openai.chat-completions";
const GEMINI: &str = "google.generate-content";

/// Answers as Gemini, with a call of the function `a` and one of the tool `note`.
#[derive(Default)]
struct Gemini(Mutex<usize>);

#[async_trait]
impl HttpTransport for Gemini {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        *self.0.lock().unwrap() += 1;
        let answer = json!({
            "responseId": "response", "modelVersion": "fixture",
            "candidates": [{"index": 0, "finishReason": "STOP", "content": {"role": "model", "parts": [
                {"functionCall": {"id": "call_a", "name": "a", "args": {"city": "Paris"}}},
                {"functionCall": {"id": "call_note", "name": "note", "args": {"input": "Paris"}}},
            ]}}],
            "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
        });
        let body = if request.url.contains("streamGenerateContent") {
            format!("data: {answer}\n\n")
        } else {
            answer.to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}

/// For each API that is sent a custom tool as a function, a Responses model only it serves.
fn models() -> BTreeMap<String, String> {
    let installed = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    let mut models = BTreeMap::new();
    for group in installed.catalogue().compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
    {
        let operations = group["operations"].as_array().unwrap();
        let has = |list: &Value, entry: &str| list.as_array().unwrap().iter().any(|v| v == entry);
        if group["enabled"] == true
            && group["clientDialectId"] == "openai.responses"
            && group["deploymentIds"].as_array().unwrap().len() == 1
            && operations.len() == 1
            && has(&group["capabilities"], "tools.custom-roundtrip")
            && operations[0]["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|rule| rule["when"]["semanticFeatureId"] == "operational.custom-tool")
        {
            let text = |value: &Value| value.as_str().unwrap().to_owned();
            models
                .entry(text(&operations[0]["providerDialectId"]))
                .or_insert_with(|| text(&group["publicModelId"]));
        }
    }
    models
}

fn router(sent: &Arc<Gemini>) -> Router {
    Router::new(RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| {
                let region = name.ends_with("_REGION");
                if region {
                    "eu-west-3"
                } else {
                    "obvious-fixture-key"
                }
                .into()
            })
        })),
        transport: Some(sent.clone()),
        ..Default::default()
    })
    .unwrap()
}

/// The type and name of each call that comes back, or the path and feature of each refusal.
async fn send(
    router: &Router,
    model: &str,
    tools: &Value,
    streamed: bool,
) -> Vec<(String, String)> {
    let request = CanonicalResponseRequest::from_value(json!({
        "model": model, "input": "Hi", "fidelity": "best_effort", "store": false, "tools": tools,
    }))
    .unwrap();
    let sent = if streamed {
        let events = router.stream(request).collect::<Vec<_>>().await;
        events
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .map(|events| {
                let events = events
                    .into_iter()
                    .map(|event| serde_json::to_value(event).unwrap());
                events
                    .filter(|event| event["type"] == "response.output_item.done")
                    .map(|event| event["item"].clone())
                    .collect::<Vec<_>>()
            })
    } else {
        router.respond(request).await.map(|response| {
            let response = serde_json::to_value(response).unwrap();
            response["output"].as_array().unwrap().clone()
        })
    };
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    match sent {
        Ok(items) => items
            .iter()
            .map(|item| (text(&item["type"]), text(&item["name"])))
            .collect(),
        Err(EngineError::Router(error)) => match *error {
            RouterError::FidelityError(error) => error
                .issues
                .into_iter()
                .map(|issue| (issue.path, issue.feature))
                .collect(),
            error => panic!("{model}: {error}"),
        },
        Err(error) => panic!("{model}: {error}"),
    }
}

fn function(name: &str) -> Value {
    json!({"type": "function", "name": name, "parameters": {"type": "object"}})
}

fn custom(name: &str) -> Value {
    json!({"type": "custom", "name": name})
}

fn refused(taken: &[usize]) -> Vec<(String, String)> {
    let paths = taken.iter().map(|index| format!("$.tools[{index}].name"));
    paths
        .map(|path| (path, "tool name declared twice".to_owned()))
        .collect()
}

#[tokio::test]
async fn each_tool_that_repeats_a_custom_tools_name_is_refused_before_a_provider_is_called() {
    let models = models();
    for api in [CHAT, GEMINI, "anthropic.messages"] {
        assert!(models.contains_key(api), "{models:?}");
    }
    let sent = Arc::new(Gemini::default());
    let router = router(&sent);
    for (tools, taken) in [
        (json!([function("a"), custom("a")]), vec![1]),
        (json!([custom("a"), function("a")]), vec![1]),
        (
            json!([custom("a"), custom("a"), function("b"), function("a")]),
            vec![1, 3],
        ),
    ] {
        for (api, model) in &models {
            for streamed in [false, true] {
                let found = send(&router, model, &tools, streamed).await;
                assert_eq!(found, refused(&taken), "{api}: {tools}");
            }
        }
    }
    // Beside a custom tool, Chat refuses functions that share a name too.
    let functions = json!([function("a"), function("a"), custom("note")]);
    for streamed in [false, true] {
        let found = send(&router, &models[CHAT], &functions, streamed).await;
        assert_eq!(found, refused(&[1]));
    }
    assert_eq!(*sent.0.lock().unwrap(), 0);
}

#[tokio::test]
async fn gemini_calls_come_back_by_the_tool_they_name() {
    let model = &models()[GEMINI];
    let sent = Arc::new(Gemini::default());
    let router = router(&sent);
    let expected = [("function_call", "a"), ("custom_tool_call", "note")]
        .map(|(kind, name)| (kind.to_owned(), name.to_owned()));
    for tools in [
        json!([function("a"), custom("note")]),
        json!([function("a"), function("a"), custom("note")]),
    ] {
        for streamed in [false, true] {
            assert_eq!(send(&router, model, &tools, streamed).await, expected);
        }
    }
    assert_eq!(*sent.0.lock().unwrap(), 4);
}
