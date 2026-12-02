use std::sync::Arc;

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::json;
use tokedex_core::{
    capabilities::{CapabilitySet, ProviderCapability},
    chat::ChatCallOptions,
    errors::RouterError,
    factories::empty_response_patch::{EmptyResponsePatchOptions, empty_response_patch},
    hooks::{Hook, HookCtx},
    provider::{ChatStream, Provider, RequestContext},
    router::{Route, RouterConfig, create_router},
    run::{RunOptions, run},
    run_stream::{RunEvent, run_stream},
    stream::StreamCallOptions,
    types::{ChatDelta, ChatRequest, ChatResponse, FinishReason, Message, Usage},
};

const REFUSAL: &str = "I cannot help with that request.";

fn assert_refusal(message: &Message) {
    assert!(
        matches!(message, Message::Assistant { refusal: Some(value), .. } if value == REFUSAL),
        "{message:?}"
    );
}

#[tokio::test]
async fn empty_content_hook_preserves_refusal_and_other_assistant_fields() {
    let message: Message = serde_json::from_value(json!({
        "role":"assistant", "content":" ", "refusal":REFUSAL,
        "reasoning":"reason", "reasoningSignature":"signature"
    }))
    .unwrap();
    let request = ChatRequest::builder()
        .model("fixture-model")
        .messages(vec![message])
        .build();
    let provider: Arc<dyn Provider> = Arc::new(RefusalProvider(CapabilitySet::new()));
    let context = HookCtx {
        provider: Arc::clone(&provider),
        cancel: Default::default(),
        attempt: 0,
        route: Route {
            deployment_id: None,
            provider,
            model: "fixture-model".into(),
            tags: None,
        },
        route_index: Some(0),
        route_tags: None,
        tags: None,
        request_id: "fixture-request".into(),
    };
    let patched = empty_response_patch(EmptyResponsePatchOptions::default())
        .on_pre_submit(request, &context)
        .await
        .unwrap();
    assert_refusal(&patched.messages[0]);
    let value = serde_json::to_value(&patched.messages[0]).unwrap();
    assert_eq!(value["content"], "(no text)");
    assert_eq!(value["reasoning"], "reason");
    assert_eq!(value["reasoningSignature"], "signature");
}

struct RefusalProvider(CapabilitySet);

#[async_trait]
impl Provider for RefusalProvider {
    fn name(&self) -> &str {
        "refusal-fixture"
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.0
    }
    fn implements_method_capability(&self, capability: ProviderCapability) -> bool {
        capability == ProviderCapability::Streaming
    }
    async fn chat(&self, _: ChatRequest, _: RequestContext) -> Result<ChatResponse, RouterError> {
        Ok(serde_json::from_value(json!({
            "id":"fixture-response", "provider":"refusal-fixture", "model":"fixture-model",
            "text":"partial", "refusal":REFUSAL, "toolCalls":[], "finishReason":"content_filter",
            "usage":{"inputTokens":1,"outputTokens":2,"totalTokens":3}
        }))
        .unwrap())
    }
    fn stream(&self, _: ChatRequest, _: RequestContext) -> ChatStream {
        Box::pin(futures::stream::iter([
            Ok(ChatDelta {
                text: Some("partial".into()),
                refusal: Some(REFUSAL.into()),
                ..Default::default()
            }),
            Ok(ChatDelta {
                finish_reason: Some(FinishReason::ContentFilter),
                usage: Some(Usage {
                    input_tokens: 1,
                    output_tokens: 2,
                    total_tokens: 3,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }),
                ..Default::default()
            }),
        ]))
    }
}

fn router() -> tokedex_core::router::TokedexRouter {
    create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(RefusalProvider(
                [ProviderCapability::Streaming].into_iter().collect(),
            )),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap()
}

#[tokio::test]
async fn buffered_run_keeps_refusal_when_provider_has_no_appendable_assistant() {
    let result = run(
        &router(),
        "request",
        RunOptions::default(),
        ChatCallOptions::default(),
    )
    .await
    .unwrap();
    assert!(result.final_response.assistant.is_none());
    assert_refusal(result.messages.last().unwrap());
}

#[tokio::test]
async fn streamed_run_keeps_refusal_when_provider_has_no_appendable_assistant() {
    let events = run_stream(
        &router(),
        "request",
        RunOptions::default(),
        StreamCallOptions::default(),
    )
    .collect::<Vec<_>>()
    .await;
    let Some(RunEvent::RunCompleted { result }) = events.last() else {
        panic!("{events:?}")
    };
    assert!(result.final_response.assistant.is_none());
    assert_refusal(result.messages.last().unwrap());
}
