use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::InputModality;

use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::router::create_router;
use tokedex_google as google;
use tokedex_google::GoogleOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;

struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = request.body;
        let raw = if body.get("contents").is_some() {
            json!({"responseId":"native","modelVersion":"invented","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}})
        } else if body.get("max_tokens").is_some() {
            json!({"id":"native","model":"invented","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else if body.get("messages").is_some() {
            json!({"id":"native","model":"invented","created":1,"choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        } else {
            json!({"id":"native","model":"invented","status":"completed","output":[{"type":"message","id":"message-native","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
        };
        self.0.lock().unwrap().push(body);
        Ok(HttpResponse::bytes(200, serde_json::to_vec(&raw).unwrap()))
    }
}

#[tokio::test]
async fn public_strict_file_requests_disclose_only_labels_the_native_wire_omits() {
    for family in ["responses", "chat", "anthropic", "google"] {
        let recorded = Arc::new(Recorded(Mutex::new(vec![])));
        let modalities = Some(vec![InputModality::Image, InputModality::File]);
        let provider: Arc<dyn Provider> = match family {
            "anthropic" => {
                let mut options = AnthropicOptions::new("fixture");
                options.input_modalities = modalities;
                options.max_output_tokens = Some(128);
                options.transport = Some(recorded.clone());
                Arc::new(anthropic::anthropic(options).unwrap())
            }
            "google" => {
                let mut options = GoogleOptions::new("fixture");
                options.input_modalities = modalities;
                options.transport = Some(recorded.clone());
                Arc::new(google::google(options).unwrap())
            }
            _ => {
                let mut options = OpenAiOptions::new("fixture");
                options.input_modalities = modalities;
                options.transport = Some(recorded.clone());
                options.api = if family == "chat" {
                    OpenAiApi::ChatCompletions
                } else {
                    OpenAiApi::Responses
                };
                Arc::new(openai::openai(options).unwrap())
            }
        };
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "invented".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        let mut parts = vec![
            json!({"type":"input_file","filename":"omitted.png","source":{"type":"base64","mediaType":"image/png","data":"AQID"}}),
            json!({"type":"input_file","filename":"kept.pdf","source":{"type":"base64","mediaType":"application/pdf","data":"AQID"}}),
        ];
        if family == "chat" {
            parts.push(json!({"type":"input_file","filename":"note.txt","source":{"type":"base64","mediaType":"text/plain","data":"aGVsbG8="}}));
        }
        if family == "responses" {
            parts.push(json!({"type":"input_file","filename":"remote.pdf","source":{"type":"url","mediaType":"application/pdf","url":"https://files.example/fixture.pdf"}}));
        }
        let result = respond(&router, CanonicalResponseRequest::from_value(json!({"model":"public","input":[{"type":"message","role":"user","content":parts}]})).unwrap(),ResponseCallOptions::default()).await.unwrap_or_else(|error|panic!("{family}: {error:?}"));
        let decision = result.fidelity.unwrap();
        let code = format!(
            "provider.{}.file_name_omitted",
            if matches!(family, "anthropic" | "google") {
                family
            } else {
                "openai"
            }
        );
        let issues: Vec<_> = decision
            .issues
            .as_deref()
            .unwrap_or_default()
            .iter()
            .filter(|issue| issue.code.as_deref() == Some(&code))
            .collect();
        assert_eq!(issues.len(), 1, "{family}");
        assert_eq!(issues[0].fidelity, tokedex_core::ir::Fidelity::Native);
        assert_eq!(issues[0].path, "$.input[0].content[0].filename");
        assert_eq!(issues[0].feature, "file name");
        let reason = match family {
            "responses" => {
                "The Responses API takes a file name only beside inline bytes, and sends an image file as an image"
            }
            "chat" => {
                "Chat Completions takes a file name only beside inline document bytes, and sends an image, audio or video file in that medium's own part"
            }
            "anthropic" => "Anthropic sends an image file as an image block, which has no title",
            _ => "Gemini file parts have no name field",
        };
        let sent = if matches!(family, "google" | "responses") {
            "2 files are sent without their names"
        } else {
            "one file is sent without its name"
        };
        assert_eq!(
            issues[0].reason.as_deref(),
            Some(format!("{reason}, so {sent}.").as_str())
        );
        assert!(decision.degradations.is_empty());
        let requests = recorded.0.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let wire = requests[0].to_string();
        if family == "chat" {
            assert!(wire.contains("hello") && wire.contains("note.txt"));
            let inline = decision
                .issues
                .as_ref()
                .unwrap()
                .iter()
                .find(|i| i.code.as_deref() == Some("provider.openai.text_file_inlined"))
                .unwrap();
            assert_eq!(inline.path, "$.input[0].content[2]");
            assert_eq!(
                inline.fidelity,
                tokedex_core::ir::Fidelity::LosslessTransform
            );
        }
        assert!(!wire.contains("omitted.png"));
        assert!(!wire.contains("remote.pdf"));
        assert_eq!(wire.contains("kept.pdf"), family != "google", "{family}");
    }
}
