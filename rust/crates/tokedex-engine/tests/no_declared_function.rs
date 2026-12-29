//! A request that declares no function is refused where it still asks for a call, and only there.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
mod common;
use common::FixtureEngine as Router;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{EngineError, EngineOptions};
use tokedex_google::{GoogleOptions, google};

const CALLING: &str = "tools.function-roundtrip";
const NOTHING_TO_CALL: (&str, &str) =
    ("$.toolChoice", "tool choice without a function declaration");
const NOT_A_FORCED_LIST: (&str, &str) = (
    "$.toolChoice",
    "allowed tools other than required functions",
);

/// Records each request and answers it with text, in the shape of its API.
#[derive(Default)]
struct Replay(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let gemini = request.url.contains("enerateContent");
        let streamed =
            request.url.contains(":streamGenerateContent") || request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        let message = json!({"role": "assistant", "content": "Hi"});
        let (object, field) = if streamed {
            ("chat.completion.chunk", "delta")
        } else {
            ("chat.completion", "message")
        };
        let reply = if gemini {
            json!({"candidates": [{"index": 0, "content": {"role": "model", "parts": [{"text": "Hi"}]}, "finishReason": "STOP"}]})
        } else {
            json!({"id": "c1", "model": "fixture", "created": 1, "object": object, "choices": [{"index": 0, field: message, "finish_reason": "stop"}]})
        };
        Ok(HttpResponse::bytes(
            200,
            if streamed {
                format!("data: {reply}\n\n")
            } else {
                reply.to_string()
            },
        ))
    }
}

/// A model one deployment serves on `dialect` for an API key, with function calling or not.
fn model(dialect: &str, calls: bool) -> String {
    let installed = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    let compiled = installed.catalogue().compiled();
    let keyed = |id: &Value| {
        compiled["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| {
                row["deploymentId"] == *id
                    && row["operations"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|wire| wire["authProfile"].is_null())
            })
    };
    compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            let wires = group["operations"].as_array().unwrap();
            let members = group["deploymentIds"].as_array().unwrap();
            let capabilities = group["capabilities"].as_array().unwrap();
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && wires.len() == 1
                && wires[0]["providerDialectId"] == dialect
                && members.len() == 1
                && keyed(&members[0])
                && capabilities.contains(&json!(CALLING)) == calls
        })
        .expect("an installed Group for the case")["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// What the provider is sent, and the path and feature of each reason the request is refused.
/// The Router serves `model`. Without one, a Gemini client is asked on its own.
async fn ask(
    model: Option<&str>,
    fidelity: &str,
    streamed: bool,
    fields: &Value,
) -> (Vec<Value>, Vec<(String, String)>) {
    let replay = Arc::new(Replay::default());
    let mut request =
        json!({"model": model.unwrap_or("fixture"), "input": "Hi", "fidelity": fidelity});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    let error = if model.is_some() {
        let router = Router::new(EngineOptions {
            credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
            transport: Some(replay.clone()),
            ..Default::default()
        })
        .unwrap();
        let error = if streamed {
            let events = router.stream(request).collect::<Vec<_>>().await;
            events.into_iter().find_map(Result::err)
        } else {
            router.respond(request).await.err()
        };
        error.map(|error| match error {
            EngineError::Router(error) => *error,
            error => panic!("{error}"),
        })
    } else {
        let mut options = GoogleOptions::new("obvious-fixture-key");
        options.transport = Some(replay.clone());
        let client = google(options).unwrap();
        if streamed {
            let events = client
                .stream_events(request, Default::default())
                .collect::<Vec<_>>()
                .await;
            events.into_iter().find_map(Result::err)
        } else {
            client.invoke(request, Default::default()).await.err()
        }
    };
    let refused = match error {
        None => vec![],
        Some(RouterError::FidelityError(error)) => error
            .issues
            .into_iter()
            .map(|issue| (issue.path, issue.feature))
            .collect(),
        Some(error) => panic!("{error}"),
    };
    let sent = replay.0.lock().unwrap().clone();
    (sent, refused)
}

/// The requests that declare no function: no list, and an empty one.
fn undeclared(fields: Value) -> [Value; 2] {
    let mut empty = fields.clone();
    empty["tools"] = json!([]);
    [fields, empty]
}

const WAYS: [(&str, bool); 4] = [
    ("strict", false),
    ("strict", true),
    ("best_effort", false),
    ("best_effort", true),
];

#[tokio::test]
async fn gemini_is_sent_no_choice_with_nothing_to_call() {
    let served = model("google.generate-content", true);
    let list = |mode: &str| json!({"type": "allowed_tools", "mode": mode, "tools": []});
    let both = vec![NOT_A_FORCED_LIST, NOTHING_TO_CALL];
    for (choice, expected) in [
        (json!("required"), vec![NOTHING_TO_CALL]),
        (list("required"), both.clone()),
        (list("auto"), both),
    ] {
        for fields in undeclared(json!({"toolChoice": choice})) {
            for client in [Some(served.as_str()), None] {
                for (fidelity, streamed) in WAYS {
                    let (sent, refused) = ask(client, fidelity, streamed, &fields).await;
                    let refused: Vec<_> = refused
                        .iter()
                        .map(|(path, feature)| (path.as_str(), feature.as_str()))
                        .collect();
                    assert_eq!(refused, expected, "{client:?} {fidelity} {fields}");
                    assert!(sent.is_empty());
                }
            }
        }
    }
}

#[test]
fn a_choice_of_a_tool_that_is_not_declared_is_invalid() {
    for kind in ["function", "custom"] {
        for mut request in undeclared(json!({"toolChoice": {"type": kind, "name": "a"}})) {
            request["model"] = json!("fixture");
            request["input"] = json!("Hi");
            let error = CanonicalResponseRequest::from_value(request).unwrap_err();
            assert!(error.to_string().contains("must name a declared tool"));
        }
    }
}

#[tokio::test]
async fn gemini_needs_no_serial_calls_when_nothing_can_be_called() {
    let served = model("google.generate-content", true);
    for fields in undeclared(json!({"toolChoice": "auto", "parallelToolCalls": false})) {
        for client in [Some(served.as_str()), None] {
            for (fidelity, streamed) in WAYS {
                let (sent, refused) = ask(client, fidelity, streamed, &fields).await;
                assert!(refused.is_empty(), "{client:?} {fidelity} {refused:?}");
                assert_eq!(sent.len(), 1);
                assert_eq!(
                    sent[0]["contents"],
                    json!([{"role": "user", "parts": [{"text": "Hi"}]}])
                );
                for unasked in ["tools", "toolConfig", "systemInstruction"] {
                    assert!(sent[0].get(unasked).is_none(), "{unasked}");
                }
            }
        }
    }
}

#[tokio::test]
async fn gemini_cannot_be_held_to_serial_calls_of_a_declared_function() {
    let served = model("google.generate-content", true);
    let function = json!({"type": "function", "name": "a", "parameters": {"type": "object"}});
    let fields = json!({"tools": [function], "parallelToolCalls": false});
    for client in [Some(served.as_str()), None] {
        for streamed in [false, true] {
            let (sent, refused) = ask(client, "strict", streamed, &fields).await;
            let paths: Vec<_> = refused.iter().map(|(path, _)| path).collect();
            assert_eq!(paths, ["$.parallelToolCalls"], "{client:?}");
            assert!(sent.is_empty());
        }
    }
}

#[tokio::test]
async fn a_model_without_function_calling_is_asked_for_no_calls() {
    let served = model("openai.chat-completions", false);
    for asked in [
        json!({"parallelToolCalls": true}),
        json!({"maxToolCalls": 2}),
    ] {
        for fields in undeclared(asked) {
            for (fidelity, streamed) in WAYS {
                let (sent, refused) = ask(Some(&served), fidelity, streamed, &fields).await;
                assert!(
                    refused.iter().any(|(_, feature)| feature.contains(CALLING)),
                    "{fields} {refused:?}"
                );
                assert!(sent.is_empty());
            }
        }
    }
    for fields in undeclared(json!({"parallelToolCalls": false})) {
        for (fidelity, streamed) in WAYS {
            let (sent, refused) = ask(Some(&served), fidelity, streamed, &fields).await;
            assert!(refused.is_empty(), "{refused:?}");
            assert_eq!(sent.len(), 1);
        }
    }
}
