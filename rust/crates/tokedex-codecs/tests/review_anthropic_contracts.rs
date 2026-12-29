use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_codecs::{
    anthropic::encode_stream,
    canonical::{chat_response, native_client},
    canonical_chat,
    public_wire::validate_messages_policy_response,
};
use tokedex_core::{
    canonical_execution::CanonicalClient,
    codec::EncodeMeta,
    errors::RouterError,
    ir::{CanonicalResponseRequest, CanonicalStreamAccumulator},
    provider::RequestContext,
    provider_http::ApiKey,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};

struct Wire {
    raw: Value,
    packets: Vec<Value>,
    requests: Arc<Mutex<Vec<Value>>>,
}
#[async_trait]
impl HttpTransport for Wire {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request.body.clone());
        let body = if request.body["stream"] == true {
            self.packets
                .iter()
                .map(|packet| {
                    format!(
                        "event: {}\ndata: {packet}\n\n",
                        packet["type"].as_str().unwrap()
                    )
                })
                .collect::<String>()
        } else {
            self.raw.to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}
fn buffered(content: Value, usage: Value) -> Value {
    json!({"id":"message-fixture","type":"message","role":"assistant","model":"fixture-model",
        "content":content,"stop_reason":"end_turn","usage":usage})
}
fn client(raw: Value, packets: Vec<Value>) -> (CanonicalClient, Arc<Mutex<Vec<Value>>>) {
    let requests = Arc::new(Mutex::new(vec![]));
    let mut client = native_client(
        "anthropic",
        "anthropic",
        "anthropic.messages",
        "https://anthropic-fixture.invalid",
        Some(ApiKey::from("placeholder")),
        None,
    )
    .unwrap();
    client.transport = Arc::new(Wire {
        raw,
        packets,
        requests: requests.clone(),
    });
    (client, requests)
}
fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(
        json!({"model":"fixture-model","input":"hello","maxOutputTokens":32}),
    )
    .unwrap()
}
fn start(usage: Value) -> Value {
    json!({"type":"message_start","message":{"id":"message-fixture","type":"message","role":"assistant","model":"fixture-model","content":[],"usage":usage}})
}
fn stop(usage: Value, tools: bool) -> Vec<Value> {
    vec![
        json!({"type":"message_delta","delta":{"stop_reason":if tools{"tool_use"}else{"end_turn"}},"usage":usage}),
        json!({"type":"message_stop"}),
    ]
}
fn text(index: u64) -> Vec<Value> {
    vec![
        json!({"type":"content_block_start","index":index,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":index,"delta":{"type":"text_delta","text":"answer"}}),
        json!({"type":"content_block_stop","index":index}),
    ]
}
async fn decoded(client: &CanonicalClient) -> (Vec<Value>, Value) {
    let events = client
        .clone()
        .stream(request(), RequestContext::default())
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    let mut accumulator = CanonicalStreamAccumulator::new();
    for event in &events {
        accumulator.apply(event).unwrap();
    }
    let response = serde_json::to_value(accumulator.value().unwrap()).unwrap();
    (
        events
            .iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .collect(),
        response,
    )
}

#[tokio::test]
async fn anthropic_absent_usage_is_not_fabricated_from_missing_null_or_empty_snapshots() {
    for usage in [None, Some(Value::Null), Some(json!({}))] {
        let mut initial = start(Value::Null);
        let mut terminal = stop(Value::Null, false);
        if let Some(usage) = usage {
            initial["message"]["usage"] = usage.clone();
            terminal[0]["usage"] = usage;
        } else {
            initial["message"].as_object_mut().unwrap().remove("usage");
            terminal[0].as_object_mut().unwrap().remove("usage");
        }
        let mut packets = vec![initial];
        packets.extend(text(0));
        packets.extend(terminal);
        let (client, requests) = client(Value::Null, packets);
        let (events, response) = decoded(&client).await;
        assert_eq!(requests.lock().unwrap().len(), 1);
        let created = events
            .iter()
            .find(|event| event["type"] == "response.created")
            .unwrap();
        assert!(created["response"].get("usage").is_none(), "{created}");
        assert!(response.get("usage").is_none(), "{response}");
    }
}

#[tokio::test]
async fn anthropic_empty_late_usage_snapshots_preserve_reported_cache_counters() {
    for usage in [None, Some(Value::Null), Some(json!({}))] {
        let mut packets = vec![start(json!({"input_tokens":10,"output_tokens":0,
            "cache_read_input_tokens":3,"cache_creation_input_tokens":2}))];
        packets.extend(text(0));
        packets.push(json!({"type":"message_delta","delta":{},"usage":{"output_tokens":8}}));
        let mut terminal = stop(Value::Null, false);
        if let Some(usage) = usage {
            terminal[0]["usage"] = usage;
        } else {
            terminal[0].as_object_mut().unwrap().remove("usage");
        }
        packets.extend(terminal);
        let (client, requests) = client(Value::Null, packets);
        let (_, response) = decoded(&client).await;
        assert_eq!(requests.lock().unwrap().len(), 1);
        assert_eq!(
            response["usage"],
            json!({"inputTokens":15,"outputTokens":8,
            "totalTokens":23,"inputTokensDetails":{"cachedTokens":3,"cacheWriteTokens":2}})
        );
    }
}

#[tokio::test]
async fn anthropic_output_updates_preserve_initial_cache_usage_in_canonical_and_chat() {
    let usage = json!({"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":3,"cache_creation_input_tokens":2});
    let mut packets = vec![start(usage)];
    packets.extend(text(0));
    packets.extend(stop(json!({"output_tokens":8}), false));
    let (client, requests) = client(Value::Null, packets);
    let (_, response) = decoded(&client).await;
    assert_eq!(requests.lock().unwrap().len(), 1);
    assert_eq!(
        response["usage"],
        json!({"inputTokens":15,"outputTokens":8,"totalTokens":23,"inputTokensDetails":{"cachedTokens":3,"cacheWriteTokens":2}})
    );
    let chat = chat_response(&response).unwrap();
    assert_eq!(chat.usage.cached_input_tokens, Some(3));
    assert_eq!(chat.usage.cache_creation_input_tokens, Some(2));
}

#[tokio::test]
async fn anthropic_cumulative_usage_replaces_present_counters_and_keeps_omitted_details() {
    let initial = json!({"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":3,"cache_creation_input_tokens":2});
    let final_usage = json!({"input_tokens":12,"output_tokens":8,"cache_read_input_tokens":5,"cache_creation_input_tokens":4,"output_tokens_details":{"thinking_tokens":3}});
    let mut packets = vec![start(initial)];
    packets.extend(text(0));
    packets.push(json!({"type":"message_delta","delta":{},"usage":final_usage}));
    packets.extend(stop(json!({"output_tokens":8}), false));
    let raw = buffered(json!([{"type":"text","text":"answer"}]), final_usage);
    let (client, requests) = client(raw, packets);
    let buffered = client
        .respond(request(), RequestContext::default())
        .await
        .unwrap();
    let (_, streamed) = decoded(&client).await;
    assert_eq!(requests.lock().unwrap().len(), 2);
    assert_eq!(
        streamed["usage"],
        serde_json::to_value(&buffered.responses[0]).unwrap()["usage"]
    );
    assert_eq!(streamed["usage"]["inputTokens"], 21);
    assert_eq!(
        streamed["usage"]["outputTokens"], 8,
        "cumulative output is not added twice"
    );
    assert_eq!(
        streamed["usage"]["outputTokensDetails"]["reasoningTokens"],
        3
    );
}

#[tokio::test]
async fn anthropic_redacted_thinking_streams_before_answer_and_replays_opaque_state() {
    let mut packets = vec![
        start(json!({"input_tokens":2,"output_tokens":0})),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"opaque-fixture-state"}}),
        json!({"type":"content_block_stop","index":0}),
    ];
    packets.extend(text(1));
    packets.extend(stop(json!({"output_tokens":2}), false));
    let (client, requests) = client(Value::Null, packets);
    let (_, response) = decoded(&client).await;
    assert_eq!(requests.lock().unwrap().len(), 1);
    assert_eq!(
        response["output"][0]["providerState"],
        json!([{"type":"anthropic.redacted_thinking","data":"opaque-fixture-state"}])
    );
    assert_eq!(response["output"][0]["content"], json!([]));
    assert_eq!(chat_response(&response).unwrap().text, "answer");
    let replay = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-model","input":response["output"],"maxOutputTokens":32}),
    )
    .unwrap();
    let body = client
        .request(&replay, false, &RequestContext::default())
        .await
        .unwrap()
        .body
        .clone();
    assert_eq!(
        body["messages"][0]["content"][0],
        json!({"type":"redacted_thinking","data":"opaque-fixture-state"})
    );
}

#[tokio::test]
async fn anthropic_signature_reaches_chat_and_gateway_before_text_or_tool_block() {
    for tools in [false, true] {
        let mut packets = vec![
            start(json!({"input_tokens":2,"output_tokens":0})),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"consider"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed-"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"fixture"}}),
            json!({"type":"content_block_stop","index":0}),
        ];
        if tools {
            packets.extend([
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call-fixture","name":"lookup","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
            json!({"type":"content_block_stop","index":1})]);
        } else {
            packets.extend(text(1));
        }
        packets.extend(stop(json!({"output_tokens":2}), tools));
        let (mut client, requests) = client(Value::Null, packets);
        // The inherited bundled-profile vocabulary gap blocks factory admission.
        // This explicit valid profile isolates the public Chat projection contract.
        client.chat_projection = None;
        client.analyze = None;
        client.profile = Arc::new(|_| Ok(json!({"id":"fixture-anthropic","capabilities":{}})));
        let request=serde_json::from_value(json!({"model":"fixture-model","messages":[{"role":"user","content":"hello"}],"maxOutputTokens":32})).unwrap();
        let deltas = canonical_chat::stream(client, request, RequestContext::default(), None)
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(requests.lock().unwrap().len(), 1);
        let signature = deltas
            .iter()
            .position(|delta| delta.reasoning_signature.as_deref() == Some("signed-fixture"))
            .expect("thinking signature is publicly projected");
        let following = deltas
            .iter()
            .position(|delta| delta.text.is_some() || delta.tool_call_delta.is_some())
            .unwrap();
        assert!(
            signature < following,
            "signature must arrive while gateway thinking block is open"
        );
        assert!(deltas.last().unwrap().reasoning_signature.is_none());
        assert_eq!(
            deltas
                .iter()
                .filter(|delta| delta.reasoning_signature.is_some())
                .count(),
            1
        );
        let frames = encode_stream(
            Box::pin(futures::stream::iter(deltas)),
            EncodeMeta {
                id: "gateway-fixture".into(),
                model: "public-fixture".into(),
                created: 1,
                include_reasoning_signature: None,
                include_reasoning_summary: None,
            },
        )
        .collect::<Vec<_>>()
        .await;
        let signature = frames
            .iter()
            .position(|frame| frame.contains("signature_delta") && frame.contains("signed-fixture"))
            .unwrap();
        let following = frames
            .iter()
            .position(|frame| {
                frame.contains("content_block_start")
                    && frame.contains(if tools { "\"tool_use\"" } else { "\"text\"" })
            })
            .unwrap();
        assert!(
            signature < following,
            "gateway wire preserves signature before closing thinking"
        );
    }
}

#[tokio::test]
async fn thinking_only_stream_sends_each_signature_once_through_gateway_projection() {
    for stop_reason in ["end_turn", "max_tokens"] {
        let mut packets = vec![
            start(json!({"input_tokens":2,"output_tokens":0})),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"consider"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed-fixture"}}),
            json!({"type":"content_block_stop","index":0}),
        ];
        let mut terminal = stop(json!({"output_tokens":2}), false);
        terminal[0]["delta"]["stop_reason"] = json!(stop_reason);
        packets.extend(terminal);
        let (mut client, requests) = client(Value::Null, packets);
        // Isolate Chat projection from the inherited bundled-profile validation gap.
        client.chat_projection = None;
        client.analyze = None;
        client.profile = Arc::new(|_| Ok(json!({"id":"fixture-anthropic","capabilities":{}})));
        let (events, _) = decoded(&client).await;
        let fallback = tokedex_codecs::canonical::chat_delta(events.last().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            fallback.reasoning_signature.as_deref(),
            Some("signed-fixture"),
            "a standalone terminal projection retains signature metadata"
        );
        let request = serde_json::from_value(json!({"model":"fixture-model",
            "messages":[{"role":"user","content":"hello"}],"maxOutputTokens":32}))
        .unwrap();
        let deltas = canonical_chat::stream(client, request, RequestContext::default(), None)
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(requests.lock().unwrap().len(), 2);
        let frames = encode_stream(
            Box::pin(futures::stream::iter(deltas)),
            EncodeMeta {
                id: "gateway-fixture".into(),
                model: "public-fixture".into(),
                created: 1,
                include_reasoning_signature: None,
                include_reasoning_summary: None,
            },
        )
        .collect::<Vec<_>>()
        .await;
        let signatures = frames
            .iter()
            .flat_map(|frame| frame.lines())
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str::<Value>(data).unwrap())
            .filter(|event| event["delta"]["type"] == "signature_delta")
            .map(|event| event["delta"]["signature"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(signatures, ["signed-fixture"], "{stop_reason}");
    }
}

#[tokio::test]
async fn anthropic_document_context_and_citation_controls_reach_native_request() {
    let raw = buffered(
        json!([{"type":"text","text":"answer"}]),
        json!({"input_tokens":2,"output_tokens":1}),
    );
    let (client, requests) = client(raw, vec![]);
    let request=CanonicalResponseRequest::from_value(json!({"model":"fixture-model","maxOutputTokens":32,"input":[{"type":"message","role":"user","content":[{"type":"input_file","filename":"fixture.pdf","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERi0xLjQKZml4dHVyZQ=="},"extensions":{"anthropic.messages":{"context":"document context fixture","citations":{"enabled":true}}}}]}]})).unwrap();
    client
        .respond(request, RequestContext::default())
        .await
        .unwrap();
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let document = &requests[0]["messages"][0]["content"][0];
    assert_eq!(document["title"], "fixture.pdf");
    assert_eq!(document["context"], "document context fixture");
    assert_eq!(document["citations"], json!({"enabled":true}));
}
fn citation() -> Value {
    json!({"type":"page_location","cited_text":"cited fixture","document_index":0,"document_title":"fixture.pdf","start_page_number":1,"end_page_number":2})
}
#[tokio::test]
async fn anthropic_buffered_citations_preserve_native_annotation_payload() {
    let raw = buffered(
        json!([{"type":"text","text":"answer","citations":[citation()]}]),
        json!({"input_tokens":2,"output_tokens":1}),
    );
    let (client, requests) = client(raw, vec![]);
    let result = client
        .respond(request(), RequestContext::default())
        .await
        .unwrap();
    assert_eq!(requests.lock().unwrap().len(), 1);
    let response = serde_json::to_value(&result.responses[0]).unwrap();
    assert_eq!(
        response["output"][0]["content"][0]["annotations"],
        json!([{"type":"provider_citation","dialect":"anthropic.messages","citation":citation()}])
    );
}
#[tokio::test]
async fn output_that_never_matched_the_schema_ends_as_length() {
    let mut reply = buffered(json!([]), json!({"input_tokens":2,"output_tokens":1}));
    reply["stop_reason"] = json!("schema_enforcement_failed");
    validate_messages_policy_response(&reply, false).unwrap();
    let mut packets = vec![start(json!({"input_tokens":2,"output_tokens":0}))];
    let mut terminal = stop(json!({"output_tokens":1}), false);
    terminal[0]["delta"]["stop_reason"] = json!("schema_enforcement_failed");
    packets.extend(terminal);
    let (client, _) = client(reply, packets);
    let result = client
        .respond(request(), RequestContext::default())
        .await
        .unwrap();
    let created = serde_json::to_value(&result.responses[0]).unwrap();
    let (_, streamed) = decoded(&client).await;
    for response in [created, streamed] {
        assert_eq!(response["termination"]["reason"], "length");
        assert_eq!(
            response["termination"]["nativeReason"],
            "schema_enforcement_failed"
        );
    }
}
fn open_call(index: u64) -> Vec<Value> {
    vec![
        json!({"type":"content_block_start","index":index,"content_block":{"type":"tool_use","id":format!("call-{index}"),"name":"lookup","input":{}}}),
        json!({"type":"content_block_delta","index":index,"delta":{"type":"input_json_delta","partial_json":"{"}}),
    ]
}
fn finished_call(index: u64) -> Vec<Value> {
    let mut call = open_call(index);
    call.push(json!({"type":"content_block_delta","index":index,"delta":{"type":"input_json_delta","partial_json":"}"}}));
    call.push(json!({"type":"content_block_stop","index":index}));
    call
}
fn ended(blocks: &[Vec<Value>], reason: &str) -> Vec<Value> {
    let mut packets = vec![start(json!({"input_tokens":2,"output_tokens":0}))];
    packets.extend(blocks.concat());
    let mut terminal = stop(json!({"output_tokens":1}), false);
    terminal[0]["delta"]["stop_reason"] = json!(reason);
    packets.extend(terminal);
    packets
}
#[tokio::test]
async fn an_interrupted_call_is_never_finished_and_stays_out_of_the_response() {
    for reason in ["schema_enforcement_failed", "max_tokens"] {
        let packets = ended(&[finished_call(0), open_call(1)], reason);
        let (client, _) = client(Value::Null, packets);
        let (events, response) = decoded(&client).await;
        let of = |kind: &str| -> Vec<&Value> {
            events
                .iter()
                .filter(|event| event["type"] == kind)
                .collect()
        };
        assert_eq!(of("response.output_item.added").len(), 2, "{reason}");
        let interrupted = &of("response.output_item.added")[1]["item"]["id"];
        let deltas = of("response.function_call_arguments.delta");
        assert_eq!(deltas.last().unwrap()["itemId"], *interrupted);
        assert_eq!(deltas.last().unwrap()["delta"], "{");
        for kind in [
            "response.function_call_arguments.done",
            "response.output_item.done",
        ] {
            assert_eq!(of(kind).len(), 1, "{reason}: {kind}");
        }
        assert_eq!(of("response.output_item.done")[0]["outputIndex"], 0);
        assert_eq!(response["status"], "incomplete");
        assert_eq!(
            response["termination"],
            json!({"reason":"length","nativeReason":reason})
        );
        let output = response["output"].as_array().unwrap();
        assert_eq!(output.len(), 1, "{reason}");
        assert_eq!(output[0]["callId"], "call-0");
        assert_eq!(output[0]["arguments"], "{}");
        assert_eq!(output[0]["status"], "completed");
    }
}
#[tokio::test]
async fn an_open_call_is_malformed_unless_it_is_last_and_the_ending_allows_it() {
    let late_stop = |reason: &str| {
        let mut packets = ended(&[open_call(0)], reason);
        packets.insert(
            packets.len() - 1,
            json!({"type":"content_block_stop","index":0}),
        );
        packets
    };
    for (case, packets) in [
        ("tool_use", ended(&[open_call(0)], "tool_use")),
        ("end_turn", ended(&[open_call(0)], "end_turn")),
        (
            "not last",
            ended(&[open_call(0), text(1)], "schema_enforcement_failed"),
        ),
        (
            "two open",
            ended(&[open_call(0), open_call(1)], "max_tokens"),
        ),
        ("stopped too late", late_stop("schema_enforcement_failed")),
    ] {
        let (client, _) = client(Value::Null, packets);
        let events = client
            .stream(request(), RequestContext::default())
            .collect::<Vec<_>>()
            .await;
        assert!(events.last().unwrap().is_err(), "{case}");
        assert!(
            !events.iter().flatten().any(|event| matches!(
                event.kind(),
                "response.function_call_arguments.done"
                    | "response.completed"
                    | "response.incomplete"
            )),
            "{case}"
        );
    }
}
#[test]
fn a_cryptanalysis_refusal_is_a_documented_category() {
    let mut reply = buffered(json!([]), json!({"input_tokens":2,"output_tokens":0}));
    reply["stop_reason"] = json!("refusal");
    reply["stop_details"] = json!({"type":"refusal","category":"cryptanalysis","explanation":null});
    validate_messages_policy_response(&reply, false).unwrap();
}
#[tokio::test]
async fn anthropic_streamed_citations_are_ordered_and_preserved_in_terminal_response() {
    let mut packets = vec![
        start(json!({"input_tokens":2,"output_tokens":0})),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"answer"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"citations_delta","citation":citation()}}),
        json!({"type":"content_block_stop","index":0}),
    ];
    packets.extend(stop(json!({"output_tokens":1}), false));
    let (client, requests) = client(Value::Null, packets);
    let (events, response) = decoded(&client).await;
    assert_eq!(requests.lock().unwrap().len(), 1);
    let annotation = events
        .iter()
        .position(|event| event["type"] == "response.output_text.annotation.added")
        .unwrap();
    assert!(annotation < events.len() - 1);
    assert_eq!(
        response["output"][0]["content"][0]["annotations"],
        json!([{"type":"provider_citation","dialect":"anthropic.messages","citation":citation()}])
    );
}
