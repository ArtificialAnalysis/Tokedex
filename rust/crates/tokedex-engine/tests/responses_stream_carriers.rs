//! Native Responses argument events inherit identity only from their own added call.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::ModelStreamEvent;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;

struct Replay {
    events: Vec<Value>,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            self.events
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect::<String>(),
        ))
    }
}
fn call(index: usize, complete: bool) -> Value {
    json!({"type":"function_call","id":format!("function-{index}"),"call_id":format!("call-{index}"),"name":if index==0 {"lookup"} else {"other"},"arguments":if complete {"{ \"key\" : \"ready\" }"} else {""},"status":if complete {"completed"} else {"in_progress"}})
}
fn fixture(named_done: bool) -> Vec<Value> {
    let mut events = vec![
        json!({"type":"response.created","response":{"id":"native-response","model":"fixture-upstream","status":"in_progress","output":[]}}),
        json!({"type":"response.output_item.added","output_index":0,"item":call(0,false)}),
        json!({"type":"response.output_item.added","output_index":1,"item":call(1,false)}),
    ];
    for index in 0..2 {
        events.push(json!({"type":"response.function_call_arguments.delta","output_index":index,"item_id":format!("function-{index}"),"delta":"{ \"key\" : \"ready\" }"}));
        let mut done = json!({"type":"response.function_call_arguments.done","output_index":index,"item_id":format!("function-{index}"),"arguments":"{ \"key\" : \"ready\" }"});
        if named_done {
            done["name"] = call(index, true)["name"].clone();
        }
        events.push(done);
        events.push(json!({"type":"response.output_item.done","output_index":index,"item":call(index,true)}));
    }
    events.push(json!({"type":"response.completed","response":{"id":"native-response","model":"fixture-upstream","status":"completed","output":[call(0,true),call(1,true)],"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}));
    events
}
async fn decode(events: Vec<Value>) -> (Vec<Result<ModelStreamEvent, RouterError>>, Arc<Replay>) {
    let replay = Arc::new(Replay {
        events,
        requests: Mutex::new(vec![]),
    });
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(replay.clone());
    let provider = openai::openai(options).unwrap();
    let request = CanonicalResponseRequest::from_value(json!({"model":"fixture-upstream","input":"Look up the value.","tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}},{"type":"function","name":"other","parameters":{"type":"object","properties":{}}}]})).unwrap();
    (
        provider
            .stream_events(request, Default::default())
            .collect()
            .await,
        replay,
    )
}
#[tokio::test]
async fn public_responses_done_restores_the_name_of_its_own_added_function() {
    for named in [false, true] {
        let (events, replay) = decode(fixture(named)).await;
        let events = events.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
        let values = events
            .iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect::<Vec<_>>();
        let done = values
            .iter()
            .map(|value| &value["event"])
            .filter(|event| event["type"] == "response.function_call_arguments.done")
            .collect::<Vec<_>>();
        assert_eq!(done.len(), 2);
        for (index, event) in done.into_iter().enumerate() {
            assert_eq!(
                event["name"],
                call(index, true)["name"],
                "the public canonical done event requires its own carrier's name"
            );
            assert_eq!(event["value"], "{ \"key\" : \"ready\" }");
            assert_eq!(event["itemId"], format!("function-{index}"));
        }
        let result = tokedex_core::ir::accumulate_model_invocation_stream(values).unwrap();
        let result = serde_json::to_value(result).unwrap();
        assert_eq!(result["responses"][0]["output"][0]["name"], "lookup");
        assert_eq!(result["responses"][0]["output"][1]["name"], "other");
        assert_eq!(
            result["responses"][0]["output"][0]["arguments"],
            "{ \"key\" : \"ready\" }"
        );
        assert_eq!(
            result["responses"][0]["output"][1]["arguments"],
            "{ \"key\" : \"ready\" }"
        );
        assert_eq!(replay.requests.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn public_responses_argument_events_reject_contradictory_or_unknown_carriers() {
    for kind in [
        "response.function_call_arguments.delta",
        "response.function_call_arguments.done",
    ] {
        for (field, value) in [
            ("name", json!("foreign")),
            ("call_id", json!("foreign")),
            ("item_id", json!("foreign")),
            ("output_index", json!(1)),
        ] {
            let mut events = fixture(false);
            let event = events
                .iter_mut()
                .find(|event| event["type"] == kind)
                .unwrap();
            event[field] = value;
            let (observed, replay) = decode(events).await;
            assert!(
                observed.iter().any(|event| matches!(
                    event,
                    Err(RouterError::Provider {
                        invalid_response: true,
                        ..
                    })
                )),
                "{kind} must reject crossed {field}"
            );
            assert!(
                !observed
                    .iter()
                    .filter_map(|event| event.as_ref().ok())
                    .any(
                        |event| serde_json::to_value(event).unwrap()["event"]["type"]
                            == "response.completed"
                    )
            );
            assert_eq!(replay.requests.lock().unwrap().len(), 1);
        }
    }
    let mut missing = fixture(false);
    missing.retain(|event| event["type"] != "response.output_item.added");
    let (observed, _) = decode(missing).await;
    assert!(observed.iter().any(|event| matches!(
        event,
        Err(RouterError::Provider {
            invalid_response: true,
            ..
        })
    )));
}

#[tokio::test]
async fn public_responses_keep_valid_native_identity_metadata_out_of_argument_deltas() {
    let mut events = fixture(true);
    for event in &mut events {
        if matches!(
            event["type"].as_str(),
            Some(
                "response.function_call_arguments.delta" | "response.function_call_arguments.done"
            )
        ) {
            let index = event["output_index"].as_u64().unwrap() as usize;
            event["call_id"] = call(index, true)["call_id"].clone();
            event["name"] = call(index, true)["name"].clone();
        }
    }
    let (observed, replay) = decode(events).await;
    let observed = observed.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    for value in observed
        .iter()
        .map(|event| serde_json::to_value(event).unwrap())
    {
        let event = &value["event"];
        if matches!(
            event["type"].as_str(),
            Some(
                "response.function_call_arguments.delta" | "response.function_call_arguments.done"
            )
        ) {
            assert!(
                event.get("callId").is_none(),
                "native identity metadata is checked before canonical projection"
            );
            if event["type"] == "response.function_call_arguments.delta" {
                assert!(event.get("name").is_none());
            }
        }
    }
    assert_eq!(replay.requests.lock().unwrap().len(), 1);
}
