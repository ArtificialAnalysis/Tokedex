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
use tokedex_engine::EngineError;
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
async fn a_client_of_its_own_sends_no_tool_or_choice_xai_does_not_serve() {
    let replay = Arc::new(Replay(Mutex::new(vec![]), false));
    let provider = xai(XaiOptions {
        api: XaiApi::Responses,
        api_key: Some("obvious-fixture-key".into()),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let function = json!({"type":"function","name":"patch","parameters":{"type":"object"}});
    let custom = json!({"type":"custom","name":"patch"});
    for fidelity in ["strict", "best_effort"] {
        for (tools, choice, path) in [
            (json!([{"type":"local_shell"}]), json!("auto"), "$.tools[0]"),
            (json!([function, custom]), json!("auto"), "$.tools[1].name"),
            (
                json!([function]),
                json!({"type":"allowed_tools","mode":"auto","tools":[{"type":"function","name":"patch"}]}),
                "$.toolChoice",
            ),
        ] {
            let request = json!({"model":"invented","input":"Edit.","fidelity":fidelity,"tools":tools,"toolChoice":choice});
            let asked = || CanonicalResponseRequest::from_value(request.clone()).unwrap();
            let buffered = provider.invoke(asked(), Default::default()).await.err();
            let events = provider
                .stream_events(asked(), Default::default())
                .collect::<Vec<_>>()
                .await;
            let streamed = events.into_iter().find_map(Result::err);
            for error in [buffered, streamed] {
                let Some(RouterError::FidelityError(error)) = error else {
                    panic!("{path} was sent: {error:?}")
                };
                let paths: Vec<_> = error.issues.iter().map(|issue| &issue.path).collect();
                assert_eq!(paths, [path]);
            }
        }
    }
    assert!(replay.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_client_of_its_own_sends_no_auto_choice_or_parallel_switch_without_tools() {
    for fidelity in ["strict", "best_effort"] {
        for declared in [Value::Null, json!([])] {
            let replay = Arc::new(Replay(Mutex::new(vec![]), false));
            let provider = xai(XaiOptions {
                api: XaiApi::Responses,
                api_key: Some("obvious-fixture-key".into()),
                transport: Some(replay.clone()),
                ..Default::default()
            })
            .unwrap();
            let mut request = json!({"model":"invented","input":"Summarise.","fidelity":fidelity,"toolChoice":"auto","parallelToolCalls":false});
            if !declared.is_null() {
                request["tools"] = declared.clone();
            }
            let asked = || CanonicalResponseRequest::from_value(request.clone()).unwrap();
            provider.invoke(asked(), Default::default()).await.unwrap();
            let events = provider
                .stream_events(asked(), Default::default())
                .collect::<Vec<_>>()
                .await;
            assert!(events.iter().all(Result::is_ok));
            let sent = replay.0.lock().unwrap();
            assert_eq!(sent.len(), 2);
            for request in sent.iter() {
                assert_eq!(request.body["tools"], declared);
                assert!(request.body.get("tool_choice").is_none());
                assert!(request.body.get("parallel_tool_calls").is_none());
            }
        }
    }
}

/// An installed Responses model that xAI serves and that admits a custom tool.
fn xai_model() -> String {
    let installed = tokedex_engine::CompiledEngine::new(Default::default()).unwrap();
    let deployments = installed.catalogue().compiled()["deployments"]
        .as_array()
        .unwrap();
    installed.catalogue().compiled()["deploymentGroups"]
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
        .to_owned()
}

/// What a Router sends xAI for `fields`, and the path and feature of each reason it refuses.
async fn routed(
    fidelity: &str,
    streamed: bool,
    fields: Value,
) -> (Vec<Value>, Vec<(String, String)>) {
    let replay = Arc::new(Replay(Mutex::new(vec![]), false));
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut request =
        json!({"model": xai_model(), "input": "Edit the fixture.", "fidelity": fidelity});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    let error = if streamed {
        let events = router.stream(request).collect::<Vec<_>>().await;
        events.into_iter().find_map(Result::err)
    } else {
        router.respond(request).await.err()
    };
    let refused = error.map_or_else(Vec::new, |error| {
        let EngineError::Router(error) = error else {
            panic!("{error}")
        };
        let RouterError::FidelityError(error) = *error else {
            panic!("{error}")
        };
        let issues = error.issues.into_iter();
        issues.map(|issue| (issue.path, issue.feature)).collect()
    });
    let sent = replay.0.lock().unwrap();
    (
        sent.iter().map(|request| request.body.clone()).collect(),
        refused,
    )
}

#[tokio::test]
async fn the_router_sends_xai_no_choice_among_allowed_tools_and_no_shared_name() {
    let function =
        |name: &str| json!({"type":"function","name":name,"parameters":{"type":"object"}});
    let custom = json!({"type":"custom","name":"patch"});
    let choice =
        json!({"type":"allowed_tools","mode":"auto","tools":[{"type":"function","name":"patch"}]});
    let allowed = json!({"tools":[function("patch"), function("other")],"toolChoice":choice});
    let refused_choice = ("$.toolChoice", "allowed_tools tool choice");
    let refused_name = ("$.tools[1].name", "tool name declared twice");
    let pair = |first: &Value, second: &Value| json!({"tools":[first, second]});
    let patch = function("patch");
    for (fidelity, fields, (path, feature)) in [
        ("strict", allowed.clone(), refused_choice),
        ("best_effort", allowed, refused_choice),
        ("strict", pair(&patch, &patch), refused_name),
        ("best_effort", pair(&patch, &patch), refused_name),
        ("best_effort", pair(&patch, &custom), refused_name),
        ("best_effort", pair(&custom, &patch), refused_name),
        ("best_effort", pair(&custom, &custom), refused_name),
    ] {
        for streamed in [false, true] {
            let (sent, refused) = routed(fidelity, streamed, fields.clone()).await;
            assert_eq!(refused, [(path.to_owned(), feature.to_owned())], "{fields}");
            assert!(sent.is_empty());
        }
    }
    for streamed in [false, true] {
        let named = json!({"tools":[custom, function("other")],"toolChoice":custom});
        let (sent, refused) = routed("best_effort", streamed, named).await;
        assert!(refused.is_empty(), "{refused:?}");
        assert_eq!(
            sent[0]["tool_choice"],
            json!({"type":"function","name":"patch"})
        );
    }
}

#[tokio::test]
async fn compiled_responses_stream_preserves_custom_only_output_without_a_chat_projection() {
    let model = xai_model();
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

#[tokio::test]
async fn raw_fields_xai_is_not_sent_stay_out_of_the_http_body() {
    let replay = Arc::new(Replay(Mutex::new(vec![]), false));
    let provider = xai(XaiOptions {
        api: XaiApi::Responses,
        api_key: Some("obvious-fixture-key".into()),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for (field, value, sent) in [
        ("metadata", json!({"ticket": "a"}), None),
        ("prompt_cache_retention", json!("24h"), None),
        ("prompt_cache_options", json!({"mode": "explicit"}), None),
        ("store", json!(true), Some(json!(false))),
    ] {
        let mut asked = serde_json::to_value(request()).unwrap();
        asked["fidelity"] = json!("best_effort");
        asked["extensions"] = json!({"openai.responses": {field: value}});
        let asked = CanonicalResponseRequest::from_value(asked).unwrap();
        provider
            .invoke(asked.clone(), Default::default())
            .await
            .unwrap();
        let events = provider
            .stream_events(asked, Default::default())
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().all(Result::is_ok), "{field}");
        let calls = std::mem::take(&mut *replay.0.lock().unwrap());
        let streamed: Vec<_> = calls.iter().map(|call| &call.body["stream"]).collect();
        assert_eq!(streamed, [false, true], "{field}");
        for call in &calls {
            assert_eq!(call.body.get(field), sent.as_ref(), "{field}");
        }
    }
}

#[tokio::test]
async fn the_router_sends_xai_an_auto_choice_and_the_parallel_switch_only_beside_a_tool() {
    let function = json!({"type":"function","name":"patch","parameters":{"type":"object"}});
    for fidelity in ["strict", "best_effort"] {
        for streamed in [false, true] {
            for tools in [Value::Null, json!([]), json!([function])] {
                let mut fields = json!({"toolChoice":"auto","parallelToolCalls":true});
                if !tools.is_null() {
                    fields["tools"] = tools.clone();
                }
                let (sent, refused) = routed(fidelity, streamed, fields).await;
                assert!(refused.is_empty(), "{refused:?}");
                let body = &sent[0];
                if tools.as_array().is_some_and(|tools| !tools.is_empty()) {
                    assert_eq!(body["tools"][0]["name"], "patch");
                    assert_eq!(body["tool_choice"], "auto");
                    assert_eq!(body["parallel_tool_calls"], true);
                } else {
                    assert_eq!(body["tools"], tools);
                    assert!(body.get("tool_choice").is_none());
                    assert!(body.get("parallel_tool_calls").is_none());
                }
            }
        }
    }
}
