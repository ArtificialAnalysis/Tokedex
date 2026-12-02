use async_trait::async_trait;
use futures::StreamExt;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::run::RunOptions;
use tokedex_core::run_stream::RunEvent;
use tokedex_core::run_stream::run_stream;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::{
    errors::RouterError,
    ir::{self, CanonicalResponseRequest},
    tools::tool,
    types::*,
};
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let mut calls = self.0.lock().unwrap();
        let first = calls.is_empty();
        calls.push(request.body);
        let delta = if first {
            json!({"tool_calls":[{"index":0,"id":"call-fixture","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"fixture\"}"}}]})
        } else {
            json!({"role":"assistant","content":"ready"})
        };
        let chunk = json!({"id":"native-fixture","model":"invented-model","choices":[{"index":0,"delta":delta,"finish_reason":if first{"tool_calls"}else{"stop"}}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}});
        Ok(HttpResponse::bytes(
            200,
            format!("data: {chunk}\n\ndata: [DONE]\n\n"),
        ))
    }
}
#[derive(Deserialize, JsonSchema)]
struct Args {
    key: String,
}

#[tokio::test]
async fn public_stream_usage_option_reaches_every_tool_run_step_and_refuses_buffered_use() {
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let mut options = OpenAiCompatibleOptions::new("https://provider.example.test");
    options.transport = Some(recorded.clone());
    let provider = Arc::new(openai_compatible::openai_compatible(options).unwrap());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: provider.clone(),
            model: "invented-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let executed = Arc::new(AtomicUsize::new(0));
    let count = executed.clone();
    let lookup =
        tool::<Args, _, _, _, std::io::Error>("lookup", "Look up a fixture key.", move |args| {
            count.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(args.key, "fixture");
                Ok("fixture answer")
            }
        });
    let mut events = run_stream(
        &router,
        "Look up then answer.",
        RunOptions {
            tools: vec![lookup],
            max_steps: Some(2),
            stream_options: Some(ChatStreamOptions {
                include_usage: Some(false),
            }),
            ..Default::default()
        },
        Default::default(),
    );
    let mut completed = false;
    while let Some(event) = events.next().await {
        match event {
            RunEvent::RunCompleted { result } => {
                assert_eq!(result.final_response.text, "ready");
                completed = true;
            }
            RunEvent::RunFailed { error } => panic!("{error:?}"),
            _ => {}
        }
    }
    assert!(completed);
    assert_eq!(executed.load(Ordering::SeqCst), 1);
    {
        let calls = recorded.0.lock().unwrap();
        assert_eq!(calls.len(), 2);
        for body in calls.iter() {
            assert_eq!(body["stream_options"], json!({"include_usage":false}));
        }
        assert_eq!(calls[1]["messages"][2]["role"], "tool");
    }
    let mut canonical = stream_response(
        &router,
        CanonicalResponseRequest::from_value(json!({
            "model":"public-fixture", "input":"ordinary",
            "streamOptions":{"includeUsage":false}
        }))
        .unwrap(),
        ResponseCallOptions::default(),
    );
    let mut canonical_completed = false;
    while let Some(event) = canonical.next().await {
        if let ir::ModelStreamEvent::Response(event) = event.unwrap() {
            canonical_completed |= event.event.kind() == "response.completed";
        }
    }
    assert!(canonical_completed);
    assert_eq!(
        recorded.0.lock().unwrap()[2]["stream_options"],
        json!({"include_usage":false})
    );
    let request = ChatRequest::builder()
        .model("invented-model")
        .messages(vec![Message::User {
            content: MessageContent::Text("ordinary".into()),
        }])
        .stream_options(ChatStreamOptions {
            include_usage: Some(false),
        })
        .build();
    assert!(provider.chat(request, Default::default()).await.is_err());
    assert_eq!(
        recorded.0.lock().unwrap().len(),
        3,
        "a stream-only control must refuse before buffered HTTP"
    );
}
