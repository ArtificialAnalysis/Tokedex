use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::canonical_execution::CanonicalRequestContext;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

use tokedex_catalogue::Catalogue;

struct Echo {
    status: u16,
    mode: &'static str,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Echo {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let echo = request
            .headers
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .join(" ");
        self.requests.lock().unwrap().push(request);
        let body = if self.status == 400 {
            json!({"error":{"code":"fixture-private-version","type":"fixture-private-beta","message":echo}}).to_string()
        } else if self.mode == "count" {
            json!({"input_tokens":13,"echo":echo}).to_string()
        } else if self.mode == "stream" {
            let frames = [
                json!({"type":"message_start","message":{"id":"native-fixture","role":"assistant","model":"fixture-model","content":[],"usage":{"input_tokens":1,"output_tokens":0}},"echo":echo}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ];
            frames
                .iter()
                .map(|value| format!("data: {value}\n\n"))
                .collect()
        } else {
            json!({"id":"native-fixture","model":"fixture-model","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1},"echo":echo}).to_string()
        };
        Ok(HttpResponse::bytes(self.status, body))
    }
}
#[tokio::test]
async fn sent_static_protocol_headers_are_redacted_from_invoke_stream_and_count() {
    let model = Catalogue::bundled().unwrap().facts()["anthropic"]["ceilings"]
        .as_array()
        .unwrap()[0][0]
        .as_str()
        .unwrap()
        .to_owned();
    for mode in ["invoke", "stream", "count"] {
        for status in [200, 400] {
            let http = Arc::new(Echo {
                status,
                mode,
                requests: Mutex::new(vec![]),
            });
            let mut options = AnthropicOptions::new("obvious-fixture-key");
            options.transport = Some(http.clone());
            options.max_output_tokens = Some(128);
            options.anthropic_beta = Some(vec!["fixture-private-beta".into()]);
            options.anthropic_version = Some("fixture-private-version".into());
            options.headers = Some(vec![(
                "X-Fixture".into(),
                "  fixture-private-custom \t".into(),
            )]);
            let provider = anthropic::anthropic(options.clone()).unwrap();
            options.headers.as_mut().unwrap()[0].1 = "mutated-after-construction".into();
            let captures = Arc::new(Mutex::new(Vec::<Value>::new()));
            let sink = captures.clone();
            let events = captures.clone();
            let context = CanonicalRequestContext {
                capture_raw: Some(Arc::new(move |raw| sink.lock().unwrap().push(raw.clone()))),
                capture_raw_event: Some(Arc::new(move |raw| {
                    events.lock().unwrap().push(raw.clone())
                })),
                ..Default::default()
            };
            let request = CanonicalResponseRequest::new(&model, "ordinary");
            let error = if mode == "invoke" {
                provider.invoke(request, context).await.err()
            } else if mode == "count" {
                match provider.count_input_tokens(request, context).await {
                    Ok(value) => {
                        assert_eq!(value, Some(13));
                        None
                    }
                    Err(error) => Some(error),
                }
            } else {
                let mut stream = provider.stream_events(request, context);
                let mut error = None;
                let mut count = 0;
                while let Some(next) = stream.next().await {
                    match next {
                        Ok(_) => count += 1,
                        Err(next) => {
                            error = Some(next);
                            break;
                        }
                    }
                }
                if status == 200 {
                    assert!(count > 0);
                }
                error
            };
            assert_eq!(error.is_some(), status == 400, "{mode}");
            let observed = if let Some(error) = error {
                serde_json::to_string(&error.to_data()).unwrap()
            } else {
                if mode == "count" {
                    assert!(captures.lock().unwrap().is_empty());
                } else {
                    assert!(!captures.lock().unwrap().is_empty(), "{mode}");
                }
                serde_json::to_string(&*captures.lock().unwrap()).unwrap()
            };
            for private in [
                "fixture-private-beta",
                "fixture-private-version",
                "fixture-private-custom",
                "obvious-fixture-key",
            ] {
                assert!(!observed.contains(private), "{mode}/{status}: {observed}");
            }
            let requests = http.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            assert_eq!(requests[0].headers["x-fixture"], "fixture-private-custom");
        }
    }
}
#[test]
fn malformed_static_and_typed_protocol_headers_refuse_at_factory_construction() {
    for value in ["bad\r\nvalue", "bad\0value", "bad\u{100}"] {
        let mut options = AnthropicOptions::new("fixture-key");
        options.headers = Some(vec![("Anthropic-Beta".into(), value.into())]);
        assert!(anthropic::anthropic(options).is_err());
    }
    for value in ["", "bad token", "bad,token", "bad\nvalue"] {
        let mut options = AnthropicOptions::new("fixture-key");
        options.anthropic_beta = Some(vec![value.into()]);
        assert!(
            anthropic::anthropic(options).is_err(),
            "invalid beta must refuse eagerly"
        );
    }
    for value in ["", " \t", "bad\r\nvalue", "bad\u{100}"] {
        let mut options = AnthropicOptions::new("fixture-key");
        options.anthropic_version = Some(value.into());
        assert!(
            anthropic::anthropic(options).is_err(),
            "invalid version must refuse eagerly"
        );
    }
}
#[tokio::test]
async fn compatible_static_content_type_is_snapshotted_and_retained() {
    let http = Arc::new(Echo {
        status: 400,
        mode: "invoke",
        requests: Mutex::new(vec![]),
    });
    let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
    options.transport = Some(http.clone());
    options.headers = Some(vec![
        ("Content-Type".into(), " application/fixture+json ".into()),
        ("X-Fixture".into(), " first ".into()),
        ("x-fixture".into(), "second".into()),
    ]);
    let provider = openai_compatible::openai_compatible(options.clone()).unwrap();
    options.headers.as_mut().unwrap()[0].1 = "mutated".into();
    let request = ChatRequest::builder()
        .model("fixture-model")
        .messages(vec![Message::User {
            content: MessageContent::Text("ordinary".into()),
        }])
        .build();
    let _ = provider
        .chat(request, Default::default())
        .await
        .unwrap_err();
    let requests = http.requests.lock().unwrap();
    assert_eq!(
        requests[0].headers["content-type"],
        "application/fixture+json"
    );
    assert_eq!(requests[0].headers["x-fixture"], "first, second");
}
