//! Google native terminal reasons remain authoritative even when a call was returned.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_google as google;
use tokedex_google::GoogleOptions;

struct Recorded {
    response: Value,
    requests: Mutex<Vec<HttpRequest>>,
}

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.url.contains(":streamGenerateContent");
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            if stream {
                format!("data: {}\n\n", self.response)
            } else {
                self.response.to_string()
            },
        ))
    }
}

fn provider(reason: &str, has_calls: bool) -> (google::GoogleProvider, Arc<Recorded>) {
    provider_with_call_id(reason, has_calls, Some("native-call"))
}

fn provider_with_call_id(
    reason: &str,
    has_calls: bool,
    call_id: Option<&str>,
) -> (google::GoogleProvider, Arc<Recorded>) {
    let part = if has_calls {
        let mut part = json!({"functionCall":{"name":"lookup","args":{"key":"ready"}}});
        if let Some(call_id) = call_id {
            part["functionCall"]["id"] = json!(call_id);
        }
        part
    } else {
        json!({"text":"ready"})
    };
    let recorded = Arc::new(Recorded {
        response: json!({
            "responseId":"native-terminal-fixture","modelVersion":"fixture-upstream",
            "candidates":[{
                "index":0,"content":{"role":"model","parts":[part]},"finishReason":reason
            }],
            "usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}
        }),
        requests: Mutex::new(Vec::new()),
    });
    let mut options = GoogleOptions::new("obvious-fixture-key");
    options.transport = Some(recorded.clone());
    (google::google(options).unwrap(), recorded)
}

fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({
        "model":"fixture-upstream","input":"Look up the fixture key.",
        "tools":[{"type":"function","name":"lookup","parameters":{
            "type":"object","properties":{"key":{"type":"string"}}
        }}]
    }))
    .unwrap()
}

fn chat_request() -> ChatRequest {
    serde_json::from_value(json!({
        "model":"fixture-upstream","messages":[{"role":"user","content":"Look up the fixture key."}],
        "tools":[{"name":"lookup","description":"Look up one fixture key.","jsonSchema":{
            "type":"object","properties":{"key":{"type":"string"}}
        }}]
    }))
    .unwrap()
}

fn assert_response(response: &Value, native: &str, status: &str, reason: &str, has_calls: bool) {
    assert_eq!(response["status"], status, "{native}");
    assert_eq!(
        response["termination"],
        json!({"reason":reason,"nativeReason":native})
    );
    assert_eq!(response["providerResponseId"], "native-terminal-fixture");
    assert_eq!(response["model"], "fixture-upstream");
    assert_eq!(response["output"].as_array().unwrap().len(), 1);
    if has_calls {
        assert_eq!(response["output"][0]["type"], "function_call");
        assert_eq!(response["output"][0]["callId"], "native-call");
        assert_eq!(response["output"][0]["name"], "lookup");
        assert_eq!(
            serde_json::from_str::<Value>(response["output"][0]["arguments"].as_str().unwrap())
                .unwrap(),
            json!({"key":"ready"})
        );
    } else {
        assert_eq!(response["output"][0]["type"], "message");
        assert_eq!(response["output"][0]["content"][0]["text"], "ready");
    }
    assert_eq!(response["usage"]["inputTokens"], 2);
    assert_eq!(response["usage"]["outputTokens"], 1);
}

async fn assert_optional_tool_description(streamed: bool) {
    let mut descriptions = Vec::new();
    for description in [
        None,
        Some(Value::Null),
        Some(json!("Look up one fixture key.")),
    ] {
        let (provider, recorded) = provider("STOP", true);
        let mut request = serde_json::to_value(request()).unwrap();
        if let Some(description) = description {
            request["tools"][0]["description"] = description;
        }
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        if streamed {
            let events = provider
                .stream_events(request, Default::default())
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert!(events.iter().any(|event| {
                serde_json::to_value(event).unwrap()["event"]["type"] == "response.completed"
            }));
        } else {
            assert_eq!(
                provider
                    .invoke(request, Default::default())
                    .await
                    .unwrap()
                    .responses
                    .len(),
                1
            );
        }
        let requests = recorded.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let declaration = &requests[0].body["tools"][0]["functionDeclarations"][0];
        assert_eq!(declaration["name"], "lookup");
        descriptions.push(declaration.get("description").cloned());
    }
    assert_eq!(
        descriptions,
        vec![None, None, Some(json!("Look up one fixture key."))],
        "absent or null descriptions must be omitted while supplied text is retained"
    );
}

async fn assert_optional_call_id(streamed: bool) {
    for native_id in [Some("native-call"), None] {
        let (provider, recorded) = provider_with_call_id("STOP", true, native_id);
        let response = if streamed {
            let events = provider
                .stream_events(request(), Default::default())
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .map(|event| serde_json::to_value(event.unwrap()).unwrap())
                .collect::<Vec<_>>();
            serde_json::to_value(
                &tokedex_core::ir::accumulate_model_invocation_stream(events)
                    .unwrap()
                    .responses[0],
            )
            .unwrap()
        } else {
            serde_json::to_value(
                &provider
                    .invoke(request(), Default::default())
                    .await
                    .unwrap()
                    .responses[0],
            )
            .unwrap()
        };
        let source = if native_id.is_some() {
            "provider"
        } else {
            "router"
        };
        let item = &response["output"][0];
        assert_eq!(item["callIdSource"], source, "native id {native_id:?}");
        assert!(item["callId"].as_str().is_some_and(|id| !id.is_empty()));
        if let Some(native_id) = native_id {
            assert_eq!(item["callId"], native_id);
        }
        let assistant = if streamed {
            let deltas = provider
                .stream(chat_request(), RequestContext::default())
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            deltas
                .into_iter()
                .find_map(|delta| delta.assistant)
                .unwrap()
        } else {
            provider
                .chat(chat_request(), RequestContext::default())
                .await
                .unwrap()
                .assistant
                .unwrap()
        };
        let assistant = serde_json::to_value(assistant).unwrap();
        let replay = &assistant["replay"]["items"][0];
        assert_eq!(replay["callIdSource"], source);
        assert_eq!(assistant["toolCalls"][0]["id"], replay["callId"]);
        let mut resumed = serde_json::to_value(chat_request()).unwrap();
        resumed["messages"].as_array_mut().unwrap().extend([
            assistant.clone(),
            json!({"role":"tool","toolCallId":replay["callId"],"content":"fixture result"}),
        ]);
        provider
            .chat(
                serde_json::from_value(resumed).unwrap(),
                RequestContext::default(),
            )
            .await
            .unwrap();
        let requests = recorded.requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        let replayed = &requests[2].body["contents"][1]["parts"][0]["functionCall"];
        assert_eq!(replayed["name"], "lookup");
        assert_eq!(replayed["args"], json!({"key":"ready"}));
        assert_eq!(replayed.get("id"), native_id.map(Value::from).as_ref());
        assert_eq!(
            recorded.response["candidates"][0]["content"]["parts"][0]["functionCall"].get("id"),
            native_id.map(Value::from).as_ref()
        );
    }
}

#[tokio::test]
async fn public_google_buffered_malformed_function_call_remains_a_failed_response() {
    assert_optional_call_id(false).await;
    assert_optional_tool_description(false).await;
    for (native, status, reason, flat_reason, has_calls) in [
        ("STOP", "completed", "tool_calls", "tool_calls", true),
        ("MALFORMED_FUNCTION_CALL", "failed", "error", "error", true),
        (
            "SAFETY",
            "incomplete",
            "content_filter",
            "content_filter",
            true,
        ),
        ("MAX_TOKENS", "incomplete", "length", "length", true),
        (
            "UNRECOGNIZED_FIXTURE_REASON",
            "completed",
            "unknown",
            "tool_calls",
            true,
        ),
        (
            "UNRECOGNIZED_FIXTURE_REASON",
            "completed",
            "unknown",
            "stop",
            false,
        ),
    ] {
        let (provider, recorded) = provider(native, has_calls);
        let result = provider
            .invoke(request(), Default::default())
            .await
            .unwrap();
        let response = serde_json::to_value(&result.responses[0]).unwrap();
        let chat = provider
            .chat(chat_request(), RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            json!([
                response["status"],
                response["termination"],
                chat.finish_reason
            ]),
            json!([status, {"reason":reason,"nativeReason":native}, flat_reason]),
            "both canonical and flat buffered results must retain {native}"
        );
        assert_response(&response, native, status, reason, has_calls);
        assert_eq!(chat.assistant.is_some(), reason == "tool_calls");
        assert_eq!(chat.tool_calls.len(), usize::from(has_calls));
        if has_calls {
            assert_eq!(chat.tool_calls[0].name, "lookup");
        } else {
            assert_eq!(chat.text, "ready");
        }
        assert_eq!(recorded.requests.lock().unwrap().len(), 2);
    }
}

#[tokio::test]
async fn public_google_streamed_malformed_function_call_emits_only_a_failed_terminal() {
    assert_optional_call_id(true).await;
    assert_optional_tool_description(true).await;
    for (native, status, reason, flat_reason, has_calls) in [
        ("STOP", "completed", "tool_calls", "tool_calls", true),
        ("MALFORMED_FUNCTION_CALL", "failed", "error", "error", true),
        (
            "SAFETY",
            "incomplete",
            "content_filter",
            "content_filter",
            true,
        ),
        ("MAX_TOKENS", "incomplete", "length", "length", true),
        (
            "UNRECOGNIZED_FIXTURE_REASON",
            "completed",
            "unknown",
            "tool_calls",
            true,
        ),
        (
            "UNRECOGNIZED_FIXTURE_REASON",
            "completed",
            "unknown",
            "stop",
            false,
        ),
    ] {
        let (provider, recorded) = provider(native, has_calls);
        let events = provider
            .stream_events(request(), Default::default())
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .map(|event| serde_json::to_value(event.unwrap()).unwrap())
            .collect::<Vec<_>>();
        let terminals = events
            .iter()
            .map(|event| &event["event"])
            .filter(|event| {
                matches!(
                    event["type"].as_str(),
                    Some("response.completed" | "response.incomplete" | "response.failed")
                )
            })
            .collect::<Vec<_>>();
        let deltas = provider
            .stream(chat_request(), RequestContext::default())
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let finishes = deltas
            .iter()
            .filter_map(|delta| delta.finish_reason)
            .collect::<Vec<_>>();
        assert_eq!(terminals.len(), 1, "{native}");
        assert_eq!(
            json!([terminals[0]["type"], finishes]),
            json!([format!("response.{status}"), [flat_reason]]),
            "both canonical and flat streamed terminals must retain {native}"
        );
        assert_response(&terminals[0]["response"], native, status, reason, has_calls);
        assert_eq!(
            deltas.iter().any(|delta| delta.assistant.is_some()),
            reason == "tool_calls"
        );
        let accumulated = tokedex_core::ir::accumulate_model_invocation_stream(events).unwrap();
        assert_response(
            &serde_json::to_value(&accumulated.responses[0]).unwrap(),
            native,
            status,
            reason,
            has_calls,
        );
        assert_eq!(recorded.requests.lock().unwrap().len(), 2);
    }
}
