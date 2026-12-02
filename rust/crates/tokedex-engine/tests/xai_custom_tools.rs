//! xAI custom tools retain their public string carrier across HTTP and SSE.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_openai_compatible::XaiApi;
use tokedex_openai_compatible::XaiOptions;
use tokedex_openai_compatible::xai;

struct Replay(Mutex<Vec<HttpRequest>>, bool);
fn raw_call() -> Value {
    json!({"id":"fc_fixture","type":"function_call","call_id":"call_fixture","name":"patch","arguments":"{\"input\":\"edit λ\"}","status":"completed"})
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request);
        let mut call = raw_call();
        if self.1 {
            call["arguments"] = json!("{\"input\":12}");
        }
        let response =
            json!({"id":"resp_fixture","model":"invented","status":"completed","output":[call]});
        let body = if !stream {
            response.to_string()
        } else {
            let mut start = raw_call();
            start["arguments"] = json!("");
            start["status"] = json!("in_progress");
            let events = [
                json!({"type":"response.created","response":{"id":"resp_fixture","model":"invented","status":"in_progress","output":[]}}),
                json!({"type":"response.output_item.added","output_index":0,"item":start}),
                json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_fixture","delta":"{\"input\":\"edit λ\"}"}),
                json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":"fc_fixture","name":"patch","arguments":"{\"input\":\"edit λ\"}"}),
                json!({"type":"response.output_item.done","output_index":0,"item":raw_call()}),
                json!({"type":"response.completed","response":response}),
            ];
            events
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}
fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({"model":"invented","input":[{"type":"custom_tool_call","assistantMessageId":"am_fixture","callId":"call_previous","callIdSource":"provider","name":"patch","input":"old λ"},{"type":"custom_tool_call_output","callId":"call_previous","output":"done"}],"tools":[{"type":"custom","name":"patch","description":"Edit files."}],"toolChoice":{"type":"custom","name":"patch"}})).unwrap()
}
#[tokio::test]
async fn factory_restores_custom_strings_and_suppresses_function_argument_streams() {
    let replay = Arc::new(Replay(Mutex::new(vec![]), false));
    let provider = xai(XaiOptions {
        api: XaiApi::Responses,
        api_key: Some("obvious-fixture-key".into()),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let result = provider
        .invoke(request(), Default::default())
        .await
        .unwrap();
    let value = serde_json::to_value(result).unwrap();
    assert_eq!(
        value["responses"][0]["output"][0]["type"],
        "custom_tool_call"
    );
    assert_eq!(value["responses"][0]["output"][0]["input"], "edit λ");
    let events = provider
        .stream_events(request(), Default::default())
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let mut sequence = 0;
    let mut seen_input = false;
    for event in events {
        let value = serde_json::to_value(event).unwrap();
        let event = &value["event"];
        let kind = event["type"].as_str().unwrap();
        assert!(!kind.contains("function_call_arguments"));
        if event.get("sequenceNumber").is_some() {
            assert_eq!(event["sequenceNumber"], sequence);
            sequence += 1;
        }
        if kind == "response.custom_tool_call_input.done" {
            assert_eq!(event["value"], "edit λ");
            seen_input = true;
        }
    }
    assert!(seen_input);
    for request in replay.0.lock().unwrap().iter() {
        assert_eq!(request.body["tools"][0]["type"], "function");
        assert_eq!(request.body["tool_choice"]["type"], "function");
        assert_eq!(request.body["input"][0]["type"], "function_call");
        assert_eq!(
            request.body["input"][0]["arguments"],
            "{\"input\":\"old λ\"}"
        );
        assert_eq!(request.body["input"][1]["type"], "function_call_output");
    }
}
#[tokio::test]
async fn malformed_custom_wrapper_is_a_terminal_invalid_provider_response() {
    let replay = Arc::new(Replay(Mutex::new(vec![]), true));
    let provider = xai(XaiOptions {
        api: XaiApi::Responses,
        api_key: Some("obvious-fixture-key".into()),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let error = provider
        .invoke(request(), Default::default())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        RouterError::Provider {
            invalid_response: true,
            ..
        }
    ));
    assert_eq!(replay.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn compiled_responses_stream_preserves_custom_only_output_without_a_chat_projection() {
    let installed = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    let deployments = installed.catalogue().compiled()["deployments"]
        .as_array()
        .unwrap();
    let model = installed.catalogue().compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["discovery"]["listed"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                // The case sends a custom tool, so the Group it picks has to
                // admit one. Without this the first match drifts to whichever
                // xAI Responses Group the catalogue lists first, and a Group
                // that binds no custom tool refuses the request on $.tools.
                && group["capabilities"]
                    .as_array()
                    .is_some_and(|capabilities| capabilities.contains(&json!("tools.custom-roundtrip")))
                && group["deploymentIds"].as_array().is_some_and(|ids| {
                    !ids.is_empty()
                        && ids.iter().all(|id| {
                            deployments.iter().any(|deployment| {
                                deployment["deploymentId"] == *id
                                    && deployment["providerId"] == "xai"
                                    && deployment["operations"].as_array().unwrap().iter().any(
                                        |operation| {
                                            operation["providerDialectId"] == "openai.responses"
                                        },
                                    )
                            })
                        })
                })
        })
        .expect("installed xAI Responses projection")["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned();
    let replay = Arc::new(Replay(Mutex::new(vec![]), false));
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let request=CanonicalResponseRequest::from_value(json!({"model":model,"input":"Edit the fixture.","tools":[{"type":"custom","name":"patch","description":"Edit files."}],"toolChoice":{"type":"custom","name":"patch"},"store":false})).unwrap();
    let events = router
        .stream(request)
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .expect("canonical custom output requires no Chat projection");
    let mut accumulator = tokedex_core::ir::CanonicalStreamAccumulator::new();
    let mut kinds = Vec::new();
    for (sequence, event) in events.iter().enumerate() {
        accumulator.apply(event).unwrap();
        let value = serde_json::to_value(event).unwrap();
        kinds.push(value["type"].as_str().unwrap().to_owned());
        assert_eq!(value["sequenceNumber"], sequence);
        if value["type"] == "response.custom_tool_call_input.done" {
            assert_eq!(value["value"], "edit λ");
        }
    }
    assert_eq!(
        kinds,
        [
            "response.created",
            "response.output_item.added",
            "response.custom_tool_call_input.delta",
            "response.custom_tool_call_input.done",
            "response.output_item.done",
            "response.completed"
        ]
    );
    let response = serde_json::to_value(accumulator.value().unwrap()).unwrap();
    assert_eq!(response["output"][0]["type"], "custom_tool_call");
    assert_eq!(response["output"][0]["name"], "patch");
    assert_eq!(response["output"][0]["input"], "edit λ");
    let requests = replay.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body["tools"][0]["type"], "function");
    assert_eq!(
        requests[0].body["tool_choice"],
        json!({"type":"function","name":"patch"})
    );
}
