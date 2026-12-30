use async_trait::async_trait;
use futures::TryStreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_codecs::{canonical::native_client, canonical_chat};
use tokedex_core::{
    canonical_execution::CanonicalClient,
    errors::RouterError,
    finish_reason::FinishReason,
    ir::{
        CanonicalResponseRequest, Fidelity, FidelityDecision, FidelityPolicy,
        ModelInvocationResult, ModelStreamEvent, accumulate_model_invocation_stream,
    },
    provider::RequestContext,
    provider_http::ApiKey,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};

struct Wire {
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
        self.requests.lock().unwrap().push(request.body);
        let body = if request.url.contains("streamGenerateContent") {
            self.packets
                .iter()
                .map(|packet| format!("data: {packet}\n\n"))
                .collect::<String>()
        } else {
            self.packets.last().unwrap().to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}

fn client(packets: Vec<Value>) -> (CanonicalClient, Arc<Mutex<Vec<Value>>>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let mut client = native_client(
        "google",
        "google",
        "google.generate-content",
        "https://google-fixture.invalid",
        Some(ApiKey::from("placeholder")),
        None,
    )
    .unwrap();
    client.transport = Arc::new(Wire {
        packets,
        requests: requests.clone(),
    });
    (client, requests)
}

fn packet(parts: Value) -> Value {
    json!({
        "responseId":"native-fixture","modelVersion":"fixture-model",
        "candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":"STOP"}],
        "usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}
    })
}

fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::new("fixture-model", "fixture input")
}

async fn streamed(
    client: &CanonicalClient,
) -> Result<(Vec<Value>, ModelInvocationResult), RouterError> {
    let events: Vec<ModelStreamEvent> = client
        .stream_model(
            request(),
            RequestContext::default(),
            FidelityDecision {
                policy: FidelityPolicy::Strict,
                provider_profile_id: "google-fixture".into(),
                fidelity: Fidelity::Native,
                degradations: Vec::new(),
                issues: None,
            },
        )
        .try_collect()
        .await?;
    let events = events
        .into_iter()
        .map(|event| serde_json::to_value(event).unwrap())
        .collect::<Vec<_>>();
    let result = accumulate_model_invocation_stream(events.clone())?;
    Ok((events, result))
}

#[tokio::test]
async fn streamed_function_call_keeps_tool_termination_in_canonical_and_chat() {
    let (client, requests) = client(vec![packet(json!([{
        "functionCall":{"id":"call-fixture","name":"lookup","args":{"key":"value"}},
        "thoughtSignature":"c2ln"
    }]))]);
    let (_, result) = streamed(&client).await.unwrap();
    assert_eq!(
        result.responses[0].controls["termination"]["reason"],
        "tool_calls"
    );
    let chat = tokedex_codecs::canonical::chat_response(
        &serde_json::to_value(&result.responses[0]).unwrap(),
    )
    .unwrap();
    assert_eq!(chat.finish_reason, FinishReason::ToolCalls);

    let chat_request = serde_json::from_value(json!({
        "model":"fixture-model","messages":[{"role":"user","content":"lookup"}],
        "tools":[{"name":"lookup","description":"fixture lookup","parameters":{"type":"object"},"strictCompatible":false}]
    }))
    .unwrap();
    let deltas: Vec<_> =
        canonical_chat::stream(client, chat_request, RequestContext::default(), None)
            .try_collect()
            .await
            .unwrap();
    assert_eq!(
        deltas.last().unwrap().finish_reason,
        Some(FinishReason::ToolCalls)
    );
    assert_eq!(requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn canonical_tool_choices_reach_google_function_calling_config() {
    let (client, requests) = client(vec![packet(json!([{"text":"done"}]))]);
    for (choice, expected) in [
        (json!("auto"), json!({"mode":"AUTO"})),
        (json!("none"), json!({"mode":"NONE"})),
        (json!("required"), json!({"mode":"ANY"})),
        (
            json!({"type":"function","name":"lookup"}),
            json!({"mode":"ANY","allowedFunctionNames":["lookup"]}),
        ),
    ] {
        let request = CanonicalResponseRequest::from_value(json!({
            "model":"fixture-model","input":"fixture input","toolChoice":choice,
            "tools":[{"type":"function","name":"lookup","description":"fixture lookup","parameters":{"type":"object"}}]
        }))
        .unwrap();
        client
            .respond(request, RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            requests.lock().unwrap().last().unwrap()["toolConfig"]["functionCallingConfig"],
            expected
        );
    }
}

fn ordered_parts(response: &tokedex_core::ir::CanonicalResponse) -> Value {
    let value = serde_json::to_value(response).unwrap();
    Value::Array(value["output"].as_array().unwrap().iter().map(|item| {
        if item["type"] == "function_call" {
            json!({"type":"function_call","name":item["name"],"arguments":item["arguments"]})
        } else {
            json!({"type":item["type"],"content":item["content"]})
        }
    }).collect())
}

#[tokio::test]
async fn streaming_keeps_text_tool_text_and_thought_tool_thought_in_wire_order() {
    let mut opening = packet(json!([{"text":"first "}]));
    opening["candidates"][0]
        .as_object_mut()
        .unwrap()
        .remove("finishReason");
    let (fragmented, _) = client(vec![opening, packet(json!([{"text":"second"}]))]);
    let (_, result) = streamed(&fragmented).await.unwrap();
    let output = serde_json::to_value(&result.responses[0]).unwrap()["output"].clone();
    assert_eq!(output.as_array().unwrap().len(), 1);
    assert_eq!(output[0]["content"][0]["text"], "first second");

    for thought in [false, true] {
        let wire = packet(json!([
            {"text":"before","thought":thought},
            {"functionCall":{"id":"call-fixture","name":"lookup","args":{}},"thoughtSignature":"c2ln"},
            {"text":"after","thought":thought}
        ]));
        let (client, _) = client(vec![wire]);
        let buffered = client
            .respond(request(), RequestContext::default())
            .await
            .unwrap();
        let (_, result) = streamed(&client).await.unwrap();
        assert_eq!(
            ordered_parts(&result.responses[0]),
            ordered_parts(&buffered.responses[0])
        );
        assert_eq!(result.responses[0].output.len(), 3);
    }
}

#[tokio::test]
async fn streaming_media_finishes_with_valid_media_lifecycle() {
    for part in [
        json!({"inlineData":{"mimeType":"image/png","data":"AQID"}}),
        json!({"inlineData":{"mimeType":"audio/wav","data":"AQID"}}),
        json!({"fileData":{"mimeType":"video/mp4","fileUri":"https://media-fixture.invalid/clip.mp4"}}),
    ] {
        let (client, _) = client(vec![packet(json!([part]))]);
        let (events, result) = streamed(&client).await.unwrap();
        assert!(
            !events
                .iter()
                .any(|event| event["event"]["type"] == "response.output_text.done")
        );
        assert!(
            events
                .iter()
                .any(|event| event["event"]["type"] == "response.content_part.done")
        );
        assert!(
            events
                .iter()
                .any(|event| event["event"]["type"] == "response.output_item.done")
        );
        let response = serde_json::to_value(&result.responses[0]).unwrap();
        assert_eq!(response["output"][0]["content"][0]["type"], "output_media");
        assert_eq!(response["status"], "completed");
    }
}

#[tokio::test]
async fn streamed_signed_text_and_thought_keep_distinct_replay_carriers() {
    let parts = json!([
        {"text":"first","thoughtSignature":"c2lnMQ=="},
        {"text":"second","thoughtSignature":"c2lnMg=="},
        {"text":"first thought","thought":true,"thoughtSignature":"c2lnMw=="},
        {"text":"second thought","thought":true,"thoughtSignature":"c2lnNA=="}
    ]);
    let (client, requests) = client(vec![packet(parts.clone())]);
    let buffered = client
        .respond(request(), RequestContext::default())
        .await
        .unwrap();
    let (events, result) = streamed(&client).await.unwrap();
    assert_eq!(
        ordered_parts(&result.responses[0]),
        ordered_parts(&buffered.responses[0])
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event["event"]["type"] == "response.provider_replay_state.added")
            .count(),
        4
    );
    let output = serde_json::to_value(&result.responses[0]).unwrap()["output"].clone();
    for fidelity in ["strict", "best_effort"] {
        let replay = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-model","input":output,"fidelity":fidelity}),
        )
        .unwrap();
        client
            .respond(replay, RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            requests.lock().unwrap().last().unwrap()["contents"],
            json!([{"role":"model","parts":parts}])
        );
    }
}

#[tokio::test]
async fn signed_google_parts_do_not_absorb_following_unsigned_parts() {
    for thought in [false, true] {
        let mut parts = json!([
            {"text":"signed","thoughtSignature":"c2ln"},
            {"text":"unsigned"}
        ]);
        if thought {
            for part in parts.as_array_mut().unwrap() {
                part["thought"] = json!(true);
            }
        }
        let (client, requests) = client(vec![packet(parts.clone())]);
        let buffered = client
            .respond(request(), RequestContext::default())
            .await
            .unwrap();
        let (_, result) = streamed(&client).await.unwrap();
        assert_eq!(
            ordered_parts(&result.responses[0]),
            ordered_parts(&buffered.responses[0])
        );
        let output = serde_json::to_value(&result.responses[0]).unwrap()["output"].clone();
        let replay =
            CanonicalResponseRequest::from_value(json!({"model":"fixture-model","input":output}))
                .unwrap();
        client
            .respond(replay, RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            requests.lock().unwrap().last().unwrap()["contents"],
            json!([{"role":"model","parts":parts}])
        );
    }
}

#[tokio::test]
async fn empty_text_signature_carriers_keep_their_own_replay_part() {
    let parts = json!([{"text":"answer"},{"text":"","thoughtSignature":"c2ln"}]);
    let (client, requests) = client(vec![packet(parts.clone())]);
    let buffered = client
        .respond(request(), RequestContext::default())
        .await
        .unwrap();
    let mut public = buffered.clone();
    tokedex_codecs::canonical::project_google_content(&mut public.responses[0], true);
    let public = tokedex_codecs::public_wire::encode_gemini_invocation(&public).unwrap();
    assert_eq!(
        public["candidates"][0]["content"]["parts"],
        json!([{"text":"answer"}])
    );
    let (events, result) = streamed(&client).await.unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| event["event"]["type"] == "response.provider_replay_state.added")
            .count(),
        1
    );
    let output = serde_json::to_value(&result.responses[0]).unwrap()["output"].clone();
    assert_eq!(output.as_array().unwrap().len(), 2);
    assert_eq!(output[1]["content"][0]["text"], "");
    assert_eq!(
        output[1]["content"][0]["providerState"][0]["signature"],
        "c2ln"
    );
    for output in [
        output,
        serde_json::to_value(&buffered.responses[0]).unwrap()["output"].clone(),
    ] {
        let replay =
            CanonicalResponseRequest::from_value(json!({"model":"fixture-model","input":output}))
                .unwrap();
        client
            .respond(replay, RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            requests.lock().unwrap().last().unwrap()["contents"],
            json!([{"role":"model","parts":parts}])
        );
    }
}

/// What Gemini's own tools add, and the media it makes, whole and streamed: a Gemini caller gets
/// the Parts as they came, and a tool's Parts go back in the next turn.
#[tokio::test]
async fn geminis_own_tool_parts_and_media_reach_a_gemini_caller_and_tool_parts_go_back() {
    let tools = [
        json!([
            {"executableCode":{"language":"PYTHON","code":"print(1)"},"thoughtSignature":"c2ln"},
            {"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1"}},
            {"text":"It printed 1."},
        ]),
        json!([
            {"toolCall":{"toolType":"URL_CONTEXT","id":"tool_1","args":{"urls":["https://example.com"]}}},
            {"toolResponse":{"toolType":"URL_CONTEXT","id":"tool_1","response":{"status":"ok"}}},
            {"text":"It says hello."},
        ]),
    ];
    let media = json!([
        {"text":"Here."},
        {"inlineData":{"mimeType":"image/png","data":"AQID"}},
    ]);
    for (parts, back) in tools
        .into_iter()
        .map(|parts| (parts, true))
        .chain([(media, false)])
    {
        let (client, requests) = client(vec![packet(parts.clone())]);
        let buffered = client
            .respond(request(), RequestContext::default())
            .await
            .unwrap();
        let public = tokedex_codecs::public_wire::encode_gemini_invocation(&buffered).unwrap();
        assert_eq!(public["candidates"][0]["content"]["parts"], parts);

        let (events, result) = streamed(&client).await.unwrap();
        let mut projector = tokedex_codecs::public_wire::GeminiInvocationProjector::default();
        let mut sent = Vec::new();
        for event in events {
            let event: ModelStreamEvent = serde_json::from_value(event).unwrap();
            for chunk in projector.project(&event).unwrap() {
                let parts = &chunk["candidates"][0]["content"]["parts"];
                sent.extend(parts.as_array().cloned().unwrap_or_default());
            }
        }
        sent.retain(|part| part["text"] != "");
        assert_eq!(json!(sent), parts);

        if !back {
            continue;
        }
        for responses in [&buffered.responses, &result.responses] {
            let output = serde_json::to_value(&responses[0]).unwrap()["output"].clone();
            let replay = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-model","input":output,"fidelity":"strict"}),
            )
            .unwrap();
            client
                .respond(replay, RequestContext::default())
                .await
                .unwrap();
            assert_eq!(
                requests.lock().unwrap().last().unwrap()["contents"],
                json!([{"role":"model","parts":parts}])
            );
        }
        // The same Parts a Gemini caller sends back itself.
        let body = json!({"contents":[{"role":"user","parts":[{"text":"Go."}]},{"role":"model","parts":parts}]});
        let decoded = tokedex_codecs::public_wire::decode_gemini_request(
            &body,
            "fixture-model",
            false,
            "google.generate-content.request.v2",
        )
        .unwrap();
        client
            .respond(decoded, RequestContext::default())
            .await
            .unwrap();
        assert_eq!(
            requests.lock().unwrap().last().unwrap()["contents"],
            body["contents"]
        );
    }
}
