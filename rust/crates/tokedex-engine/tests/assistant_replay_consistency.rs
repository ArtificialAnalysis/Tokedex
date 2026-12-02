//! Flat assistant views must agree with their authoritative ordered replay.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_catalogue::{Catalogue, content_digest};

const MODEL: &str = "fixture-replay-consistency";
const SIGNATURE: &str = "tokedex.minimax-thinking.v1:opaque-λ-signature";

struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = request.body;
        self.0.lock().unwrap().push(body.clone());
        let response = json!({"id":"native-fixture","type":"message","role":"assistant","model":body["model"],"content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}});
        let response = if body["stream"] == true {
            [
                json!({"type":"message_start","message":{"id":"native-fixture","type":"message","role":"assistant","model":body["model"],"content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ].iter().map(|event| format!("data: {event}\n\n")).collect::<String>()
        } else {
            response.to_string()
        };
        Ok(HttpResponse::bytes(200, response))
    }
}

fn fixture() -> (Value, String) {
    fixture_for("minimax.messages", "anthropic.messages")
}

fn fixture_for(implementation: &str, dialect: &str) -> (Value, String) {
    let catalogue = Catalogue::bundled().unwrap();
    let (deployment, group) = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| deployment["trustedImplementationId"] == implementation)
        .find_map(|deployment| {
            catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == dialect
                        && group["operation"]["providerDialectId"] == dialect
                        && group["deploymentIds"].as_array().is_some_and(|ids| {
                            ids.len() == 1 && ids[0] == deployment["deploymentId"]
                        })
                })
                .map(|group| (deployment, group))
        })
        .expect("a reviewed provider-owned Messages replay route must be exercised");
    let mut authority = catalogue.compiled().clone();
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == group["groupId"])
        .unwrap()["publicModelId"] = json!(MODEL);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (
        authority,
        deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .to_owned(),
    )
}

struct ResponsesView;

#[async_trait]
impl HttpTransport for ResponsesView {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        Ok(HttpResponse::bytes(200, json!({"id":"native-views","object":"response","created_at":1,"status":"completed","model":request.body["model"],"output":[
            {"type":"reasoning","id":"reasoning-fixture","status":"completed","content":[{"type":"reasoning_text","text":"full thought"}],"summary":[{"type":"summary_text","text":"short summary"}]},
            {"type":"message","id":"message-fixture","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}
        ],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}).to_string()))
    }
}

#[tokio::test]
async fn public_chat_reasoning_view_selects_content_before_summary() {
    let (authority, credential) = fixture_for("openai.direct", "openai.responses");
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        transport: Some(Arc::new(ResponsesView)),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let request = ChatRequest::builder()
        .model(MODEL)
        .messages(vec![Message::User {
            content: "question".into(),
        }])
        .build();
    let response = router.chat_create(request).await.unwrap();
    assert_eq!(response.reasoning.as_deref(), Some("full thought"));
    let assistant = response.assistant.unwrap();
    assert_eq!(
        serde_json::to_value(&assistant).unwrap()["reasoning"],
        "full thought"
    );
    let request = ChatRequest::builder()
        .model(MODEL)
        .messages(vec![assistant.into()])
        .build();
    tokedex_codecs::canonical::chat_request(&request)
        .expect("the emitted assistant must agree with its own replay");
}

#[tokio::test]
async fn public_chat_omits_ambiguous_signature_view_and_keeps_ordered_replay() {
    struct TwoThinking(Mutex<Vec<Value>>);
    #[async_trait]
    impl HttpTransport for TwoThinking {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            let body = request.body;
            self.0.lock().unwrap().push(body.clone());
            Ok(HttpResponse::bytes(200, json!({"id":"native-fixture","type":"message","role":"assistant","model":body["model"],"content":[
                {"type":"thinking","thinking":"first thought","signature":"first-opaque-signature"},
                {"type":"thinking","thinking":"second thought","signature":"second-opaque-signature"},
                {"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}).to_string()))
        }
    }
    let (authority, credential) = fixture();
    let recorded = Arc::new(TwoThinking(Mutex::new(vec![])));
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let request = ChatRequest::builder()
        .model(MODEL)
        .messages(vec![Message::User {
            content: "question".into(),
        }])
        .build();
    let response = router.chat_create(request).await.unwrap();
    assert_eq!(
        response.reasoning_signature, None,
        "two signatures have no single convenience view"
    );
    let assistant = response.assistant.unwrap();
    assert!(
        serde_json::to_value(&assistant)
            .unwrap()
            .get("reasoningSignature")
            .is_none()
    );
    let request = ChatRequest::builder()
        .model(MODEL)
        .messages(vec![
            assistant.into(),
            Message::User {
                content: "continue".into(),
            },
        ])
        .build();
    router.chat_create(request).await.unwrap();
    let requests = recorded.0.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[1]["messages"][0]["content"][0]["signature"],
        "first-opaque-signature"
    );
    assert_eq!(
        requests[1]["messages"][0]["content"][1]["signature"],
        "second-opaque-signature"
    );
}

#[test]
fn typed_replay_tool_views_preserve_raw_strings_and_structural_json() {
    for (arguments, view) in [
        ("{", json!("{")),
        ("\"opaque\"", json!("opaque")),
        (
            " { \"array\": [1, \"1\", true, null], \"n\": 1 } ",
            json!({"n":1.0,"array":[1,"1",true,null]}),
        ),
    ] {
        let mut message = assistant();
        message["replay"]["items"][2]["arguments"] = json!(arguments);
        message["toolCalls"][0]["arguments"] = view;
        let request: ChatRequest =
            serde_json::from_value(json!({"model":MODEL,"messages":[message.clone()]})).unwrap();
        let canonical = tokedex_codecs::canonical::chat_request(&request).unwrap();
        assert_eq!(
            canonical["input"][2]["arguments"], arguments,
            "authoritative argument bytes remain unchanged"
        );
        message["toolCalls"][0]["arguments"] = json!(["changed"]);
        let request: ChatRequest =
            serde_json::from_value(json!({"model":MODEL,"messages":[message]})).unwrap();
        assert!(tokedex_codecs::canonical::chat_request(&request).is_err());
    }
}

#[tokio::test]
async fn public_google_chat_replay_accepts_only_matching_reasoning_part_signature() {
    struct GoogleRecorded(Mutex<Vec<Value>>);
    #[async_trait]
    impl HttpTransport for GoogleRecorded {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            self.0.lock().unwrap().push(request.body);
            let body = json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}});
            Ok(HttpResponse::bytes(
                200,
                if request.url.contains("streamGenerateContent") {
                    format!("data: {body}\n\n")
                } else {
                    body.to_string()
                },
            ))
        }
    }
    let (authority, credential) = fixture_for("google.direct", "google.generate-content");
    for stream in [false, true] {
        for signature in [None, Some("Zml4dHVyZQ=="), Some("changed"), Some("")] {
            let mut message = assistant();
            message["replay"]["items"].as_array_mut().unwrap().pop();
            message["replay"]["items"][0]
                .as_object_mut()
                .unwrap()
                .remove("providerState");
            message["replay"]["items"][0]["content"][0]["providerState"] = json!([{"type":"google.thought_signature","signature":"Zml4dHVyZQ==","encoding":"base64"}]);
            message.as_object_mut().unwrap().remove("toolCalls");
            message
                .as_object_mut()
                .unwrap()
                .remove("reasoningSignature");
            if let Some(signature) = signature {
                message["reasoningSignature"] = json!(signature);
            }
            let recorded = Arc::new(GoogleRecorded(Mutex::new(vec![])));
            let credential = credential.clone();
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                transport: Some(recorded.clone()),
                credentials: Some(Arc::new(move |name| {
                    (name == credential).then(|| "obvious-fixture-key".into())
                })),
                ..Default::default()
            })
            .unwrap();
            let request: ChatRequest = serde_json::from_value(
                json!({"model":MODEL,"messages":[message,{"role":"user","content":"Continue"}]}),
            )
            .unwrap();
            let result = if stream {
                let mut events = router.chat_stream(request);
                let mut result = Ok(());
                while let Some(event) = events.next().await {
                    if let Err(error) = event {
                        result = Err(error);
                        break;
                    }
                }
                result
            } else {
                router.chat_create(request).await.map(|_| ())
            };
            let requests = recorded.0.lock().unwrap();
            if matches!(signature, Some("changed" | "")) {
                assert_refusal(result, &requests, "reasoningSignature");
            } else {
                assert!(
                    result.is_ok(),
                    "signature={signature:?} stream={stream}: {result:?}"
                );
                assert_eq!(requests.len(), 1);
                assert_eq!(
                    requests[0]["contents"][0]["parts"][0],
                    json!({"thought":true,"text":"native thought","thoughtSignature":"Zml4dHVyZQ=="})
                );
            }
        }
    }
}

fn assistant() -> Value {
    json!({"role":"assistant","content":"history","reasoning":"native thought","reasoningSignature":SIGNATURE,
    "toolCalls":[{"id":"call-fixture","name":"lookup","arguments":{"key":"original","nested":{"left":1,"right":2}}}],
    "replay":{"schemaVersion":1,"assistantMessageId":"turn-fixture","items":[
        {"type":"reasoning","id":"reasoning-fixture","idSource":"router","assistantMessageId":"turn-fixture","status":"completed","content":[{"type":"reasoning_text","text":"native thought"}],"summary":[],"providerState":[{"type":"minimax.thinking","signature":SIGNATURE}]},
        {"type":"message","id":"message-fixture","idSource":"router","assistantMessageId":"turn-fixture","role":"assistant","status":"completed","content":[{"type":"output_text","text":"history","annotations":[]}]},
        {"type":"function_call","id":"function-fixture","idSource":"router","assistantMessageId":"turn-fixture","status":"completed","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{\"key\":\"original\",\"nested\":{\"left\":1,\"right\":2}}"}
    ]}})
}

async fn execute(
    authority: &Value,
    credential: &str,
    assistant: Value,
    stream: bool,
) -> (Result<(), Error>, Vec<Value>) {
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let credential = credential.to_owned();
    let router = Router::new(RouterOptions {
        authority: Some(authority.clone()),
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let has_call = assistant["replay"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["type"] == "function_call");
    let mut messages = vec![json!({"role":"user","content":"Prior question"}), assistant];
    if has_call {
        messages
            .push(json!({"role":"tool","toolCallId":"call-fixture","content":"fixture result"}));
    }
    messages.push(json!({"role":"user","content":"Continue"}));
    let request: ChatRequest =
        serde_json::from_value(json!({"model":MODEL,"messages":messages,"maxOutputTokens":4096}))
            .unwrap();
    let original = serde_json::to_value(&request).unwrap();
    let options = RequestOptions {
        fidelity: Some(FidelityPolicy::Strict),
        ..Default::default()
    };
    let result = if stream {
        let mut events = router.with_options(options).chat_stream(request.clone());
        let mut result = Ok(());
        while let Some(event) = events.next().await {
            if let Err(error) = event {
                result = Err(error);
                break;
            }
        }
        result
    } else {
        router
            .with_options(options)
            .chat_create(request.clone())
            .await
            .map(|_| ())
    };
    assert_eq!(
        serde_json::to_value(request).unwrap(),
        original,
        "caller history is immutable"
    );
    let requests = recorded.0.lock().unwrap().clone();
    (result, requests)
}

fn assert_refusal(
    result: Result<(), Error>,
    requests: &[Value],
    field: &str,
) -> tokedex_core::errors::FidelityError {
    let error = result.expect_err("contradictory replay must be refused");
    let Error::Router(error) = error else {
        panic!("expected router refusal, got {error:?}")
    };
    let RouterError::FidelityError(error) = *error else {
        panic!("expected fidelity refusal, got {error:?}")
    };
    assert_eq!(serde_json::to_value(&error).unwrap()["phase"], "request");
    assert!(
        error
            .issues
            .iter()
            .any(|issue| issue.path == format!("$.messages[].{field}")),
        "{error:?}"
    );
    assert!(
        requests.is_empty(),
        "replay admission must precede provider dispatch"
    );
    let issue = error
        .issues
        .iter()
        .find(|issue| issue.path == format!("$.messages[].{field}"))
        .unwrap();
    if field == "replay" {
        assert_eq!(issue.feature, "assistant replay");
        assert_eq!(issue.reason.as_deref(), Some("invalid replay envelope"));
    } else if field != "replay.items" {
        assert_eq!(issue.feature, "assistant replay convenience view");
        let verb = if field == "toolCalls" {
            "contradict"
        } else {
            "contradicts"
        };
        assert_eq!(
            issue.reason.as_deref(),
            Some(format!("{field} {verb} replay").as_str())
        );
    }
    error
}

#[tokio::test]
async fn public_chat_rejects_contradictory_replay_views_before_dispatch() {
    let (authority, credential) = fixture();
    let mut outcomes = Vec::new();
    for stream in [false, true] {
        for (field, value) in [
            ("content", json!("changed")),
            ("content", json!("")),
            ("reasoning", json!("changed")),
            ("reasoning", json!("")),
            ("reasoningSignature", json!("changed")),
            ("reasoningSignature", json!("")),
            ("toolCalls", json!([])),
            (
                "toolCalls",
                json!([{"id":"call-fixture","name":"lookup","arguments":{"key":"changed"}}]),
            ),
        ] {
            let mut message = assistant();
            message[field] = value;
            let (result, requests) = execute(&authority, &credential, message, stream).await;
            outcomes.push((field, stream, result.is_err(), requests.len()));
            if result.is_err() {
                assert_refusal(result, &requests, field);
            }
        }
        let mut message = assistant();
        message["replay"]["items"][2]["arguments"] = json!("{\"n\":9007199254740992}");
        message["toolCalls"][0]["arguments"] = json!({"n":9_007_199_254_740_993_u64});
        let (result, requests) = execute(&authority, &credential, message, stream).await;
        outcomes.push(("large-integer", stream, result.is_err(), requests.len()));
        if result.is_err() {
            assert_refusal(result, &requests, "toolCalls");
        }
    }
    assert!(
        outcomes.iter().all(|row| row.2 && row.3 == 0),
        "{outcomes:?}"
    );
}

#[tokio::test]
async fn public_chat_preserves_matching_replay_views_and_presence() {
    let (authority, credential) = fixture();
    for stream in [false, true] {
        for variant in [
            "whole",
            "omitted",
            "summary",
            "content-parts",
            "object-order",
            "large-integer",
            "empty",
        ] {
            let mut message = assistant();
            match variant {
                "omitted" => {
                    for field in ["reasoning", "reasoningSignature", "toolCalls"] {
                        message.as_object_mut().unwrap().remove(field);
                    }
                }
                "summary" => {
                    message["replay"]["items"][0]["content"] = json!([]);
                    message["replay"]["items"][0]["summary"] =
                        json!([{"type":"summary_text","text":"native thought"}]);
                }
                "content-parts" => {
                    message["content"] =
                        json!([{"type":"text","text":"his"},{"type":"text","text":"tory"}])
                }
                "object-order" => {
                    message["toolCalls"][0]["arguments"] = serde_json::from_str(
                        "{\"nested\":{\"right\":2,\"left\":1},\"key\":\"original\"}",
                    )
                    .unwrap()
                }
                "large-integer" => {
                    message["replay"]["items"][2]["arguments"] = json!("{\"n\":9007199254740993}");
                    message["toolCalls"][0]["arguments"] = json!({"n":9_007_199_254_740_993_u64});
                }
                "empty" => {
                    message["replay"]["items"] = json!([message["replay"]["items"][1].clone()]);
                    message["reasoning"] = json!("");
                    message["toolCalls"] = json!([]);
                    message
                        .as_object_mut()
                        .unwrap()
                        .remove("reasoningSignature");
                }
                _ => {}
            }
            let (result, requests) = execute(&authority, &credential, message, stream).await;
            assert!(result.is_ok(), "{variant} stream={stream}: {result:?}");
            assert_eq!(requests.len(), 1);
            let blocks = requests[0]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|message| message["role"] == "assistant")
                .unwrap()["content"]
                .as_array()
                .unwrap();
            if variant != "empty" {
                assert_eq!(
                    blocks[0],
                    json!({"type":"thinking","thinking":"native thought","signature":SIGNATURE})
                );
            }
            if variant == "large-integer" {
                assert_eq!(blocks[2]["input"]["n"], json!(9_007_199_254_740_993_u64));
            }
        }
    }
}

#[tokio::test]
async fn public_chat_rejects_invalid_replay_envelopes_before_dispatch() {
    let (authority, credential) = fixture();
    let mut outcomes = Vec::new();
    for stream in [false, true] {
        for variant in ["version", "group", "status", "duplicate"] {
            let mut message = assistant();
            match variant {
                "version" => message["replay"]["schemaVersion"] = json!(2),
                "group" => message["replay"]["assistantMessageId"] = json!("other-turn"),
                "status" => message["replay"]["items"][0]["status"] = json!("in_progress"),
                "duplicate" => message["replay"]["items"][1]["id"] = json!("reasoning-fixture"),
                _ => unreachable!(),
            }
            let (result, requests) = execute(&authority, &credential, message, stream).await;
            outcomes.push((variant, stream, result.is_err(), requests.len()));
            if result.is_err() {
                let error = assert_refusal(
                    result,
                    &requests,
                    if variant == "version" {
                        "replay"
                    } else {
                        "replay.items"
                    },
                );
                if variant != "version" {
                    assert_eq!(error.issues[0].reason, None);
                    assert_eq!(
                        error.issues[0].feature,
                        match variant {
                            "group" => "assistant replay grouping",
                            "status" => "incomplete assistant replay",
                            "duplicate" => "duplicate replay identity",
                            _ => unreachable!(),
                        }
                    );
                }
            }
        }
    }
    assert!(
        outcomes.iter().all(|row| row.2 && row.3 == 0),
        "{outcomes:?}"
    );
}
