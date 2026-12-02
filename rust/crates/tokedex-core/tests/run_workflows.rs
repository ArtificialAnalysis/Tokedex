//! Buffered and streamed runs share tool ordering and finalization semantics.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::StreamExt;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokedex_core::chat::ChatCallOptions;
use tokedex_core::chat_lane::{ChatLane, ChatStreamWithCompletion};
use tokedex_core::errors::{NetworkErrorSubkind, RouterError};
use tokedex_core::run::{RunOptions, RunOutputOptions, run, run_with_output};
use tokedex_core::run_stream::{RunEvent, run_stream, run_stream_with_output};
use tokedex_core::stream::StreamCallOptions;
use tokedex_core::tools::{ToolDef, tool};
use tokedex_core::types::{ChatDelta, ChatRequest, ChatResponse, ToolCallDelta};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct ScriptedLane {
    responses: Arc<Mutex<VecDeque<ChatResponse>>>,
    requests: Arc<Mutex<Vec<ChatRequest>>>,
}

impl ScriptedLane {
    fn new(responses: Vec<ChatResponse>) -> Self {
        Self {
            responses: Arc::new(Mutex::new(responses.into())),
            requests: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn next(&self, request: ChatRequest) -> ChatResponse {
        self.requests.lock().unwrap().push(request);
        self.responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("script exhausted")
    }
}

#[async_trait]
impl ChatLane for ScriptedLane {
    fn identity(&self) -> Option<(String, String)> {
        Some(("scripted".into(), "test-model".into()))
    }

    fn clone_lane(&self) -> Arc<dyn ChatLane> {
        Arc::new(self.clone())
    }

    async fn chat(
        &self,
        request: ChatRequest,
        _: ChatCallOptions,
    ) -> Result<ChatResponse, RouterError> {
        Ok(self.next(request))
    }

    fn stream_with_completion(
        &self,
        request: ChatRequest,
        _: StreamCallOptions,
    ) -> ChatStreamWithCompletion {
        let response = self.next(request);
        let mut deltas = response
            .tool_calls
            .iter()
            .enumerate()
            .map(|(index, call)| ChatDelta {
                tool_call_delta: Some(ToolCallDelta {
                    index: index as u32,
                    id: Some(call.id.clone()),
                    name: Some(call.name.clone()),
                    arguments_chunk: Some(call.arguments.to_string()),
                    signature: call.signature.clone(),
                }),
                ..Default::default()
            })
            .collect::<Vec<_>>();
        deltas.push(ChatDelta {
            text: Some(response.text.clone()),
            usage: Some(response.usage),
            finish_reason: Some(response.finish_reason),
            ..Default::default()
        });
        let (sender, completion) = tokio::sync::oneshot::channel();
        sender.send(response).unwrap();
        ChatStreamWithCompletion {
            stream: Box::pin(futures::stream::iter(deltas.into_iter().map(Ok))),
            completion,
        }
    }
}

fn response(text: &str, tools: &[&str]) -> ChatResponse {
    serde_json::from_value(json!({
        "id": "response",
        "provider": "scripted",
        "model": "test-model",
        "text": text,
        "toolCalls": tools.iter().enumerate().map(|(index, name)| json!({
            "id": format!("call-{index}"), "name": name, "arguments": {"value": "hello"}
        })).collect::<Vec<_>>(),
        "finishReason": if tools.is_empty() { "stop" } else { "tool_calls" },
        "usage": {"inputTokens": 2, "outputTokens": 3, "totalTokens": 5}
    }))
    .unwrap()
}

#[derive(Deserialize, JsonSchema)]
struct Arguments {
    value: String,
}

fn echo_tool() -> ToolDef {
    tool::<Arguments, _, _, _, std::io::Error>("echo", "Return the value", |args| async move {
        Ok(args.value)
    })
}

#[tokio::test]
async fn buffered_cancellation_during_a_tool_prevents_later_tools_even_on_the_last_step() {
    for max_steps in [1, 3] {
        let lane = ScriptedLane::new(vec![response("", &["cancel", "later"])]);
        let cancel = CancellationToken::new();
        let cancel_from_tool = cancel.clone();
        let completed = Arc::new(AtomicUsize::new(0));
        let completed_in_tool = completed.clone();
        let later_started = Arc::new(AtomicUsize::new(0));
        let later_in_tool = later_started.clone();
        let cancel_tool =
            tool::<Arguments, _, _, _, std::io::Error>("cancel", "Cancel this run", move |_| {
                let cancel = cancel_from_tool.clone();
                let completed = completed_in_tool.clone();
                async move {
                    cancel.cancel();
                    tokio::task::yield_now().await;
                    completed.fetch_add(1, Ordering::SeqCst);
                    Ok("finished its side effect")
                }
            });
        let later_tool =
            tool::<Arguments, _, _, _, std::io::Error>("later", "Must not start", move |_| {
                let started = later_in_tool.clone();
                async move {
                    started.fetch_add(1, Ordering::SeqCst);
                    Ok("unexpected")
                }
            });
        let result = run(
            &lane,
            "go",
            RunOptions {
                tools: vec![cancel_tool, later_tool],
                max_steps: Some(max_steps),
                ..Default::default()
            },
            ChatCallOptions {
                cancel: Some(cancel),
                ..Default::default()
            },
        )
        .await;
        assert!(matches!(
            result,
            Err(RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                ..
            })
        ));
        assert_eq!(completed.load(Ordering::SeqCst), 1);
        assert_eq!(later_started.load(Ordering::SeqCst), 0);
        assert_eq!(lane.requests.lock().unwrap().len(), 1);
    }
}

#[derive(Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
struct Answer {
    answer: String,
}

#[tokio::test]
async fn both_modes_produce_the_same_replay_usage_and_typed_finalization() {
    let script = vec![
        response("", &["echo"]),
        response("candidate", &[]),
        response(r#"{"answer":"final"}"#, &[]),
    ];
    let buffered = ScriptedLane::new(script.clone());
    let streamed = ScriptedLane::new(script);
    let options = RunOptions {
        tools: vec![echo_tool()],
        max_steps: Some(3),
        ..Default::default()
    };
    let result = run_with_output::<Answer>(
        &buffered,
        "go",
        options.clone(),
        RunOutputOptions::default(),
        ChatCallOptions::default(),
    )
    .await
    .unwrap();
    let events = run_stream_with_output::<Answer>(
        &streamed,
        "go",
        options,
        RunOutputOptions::default(),
        StreamCallOptions::default(),
    )
    .collect::<Vec<_>>()
    .await;
    let Some(RunEvent::RunCompleted {
        result: streamed_result,
    }) = events.last()
    else {
        panic!("expected completed stream: {events:?}");
    };
    assert_eq!(&result, streamed_result);
    assert_eq!(
        *buffered.requests.lock().unwrap(),
        *streamed.requests.lock().unwrap()
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, RunEvent::ToolStarted { .. }))
            .count(),
        1
    );
    let requests = buffered.requests.lock().unwrap();
    assert!(requests[2].tools.is_none());
    assert!(requests[2].response_format.is_some());
}

#[tokio::test]
async fn cancellation_from_on_step_prevents_success_in_both_modes_and_termination_paths() {
    for streamed in [false, true] {
        for tools in [vec![], vec!["echo"]] {
            let lane = ScriptedLane::new(vec![response("candidate", &tools)]);
            let cancel = CancellationToken::new();
            let from_step = cancel.clone();
            let options = RunOptions {
                tools: vec![echo_tool()],
                max_steps: Some(1),
                on_step: Some(Arc::new(move |_| {
                    from_step.cancel();
                    Box::pin(async { Ok(()) })
                })),
                ..Default::default()
            };
            if streamed {
                let events = run_stream(
                    &lane,
                    "go",
                    options,
                    StreamCallOptions {
                        cancel: Some(cancel),
                        ..Default::default()
                    },
                )
                .collect::<Vec<_>>()
                .await;
                assert!(matches!(events.last(), Some(RunEvent::RunCancelled { .. })));
                assert!(!events.iter().any(|event| matches!(
                    event,
                    RunEvent::StepCompleted { .. } | RunEvent::RunCompleted { .. }
                )));
            } else {
                let error = run(
                    &lane,
                    "go",
                    options,
                    ChatCallOptions {
                        cancel: Some(cancel),
                        ..Default::default()
                    },
                )
                .await
                .unwrap_err();
                assert!(matches!(
                    error,
                    RouterError::Network {
                        subkind: NetworkErrorSubkind::Abort,
                        ..
                    }
                ));
            }
            assert_eq!(lane.requests.lock().unwrap().len(), 1);
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema)]
struct Rated {
    #[schemars(range(min = 1, max = 5))]
    rating: i32,
}

#[tokio::test]
async fn both_run_modes_validate_native_schema_constraints_after_finalization() {
    for streamed in [false, true] {
        for rating in [0, 1, 5, 6] {
            let lane = ScriptedLane::new(vec![
                response("candidate", &[]),
                response(
                    &json!({"rating": rating, "extra": "native schema permits extras"}).to_string(),
                    &[],
                ),
            ]);
            let options = RunOptions {
                max_steps: Some(2),
                ..Default::default()
            };
            if streamed {
                let events = run_stream_with_output::<Rated>(
                    &lane,
                    "go",
                    options,
                    RunOutputOptions::default(),
                    StreamCallOptions::default(),
                )
                .collect::<Vec<_>>()
                .await;
                if (1..=5).contains(&rating) {
                    let Some(RunEvent::RunCompleted {
                        result: tokedex_core::run::OutputRunResult::Completed(result),
                    }) = events.last()
                    else {
                        panic!("expected validated result: {events:?}");
                    };
                    assert_eq!(result.output.rating, rating);
                } else {
                    let Some(RunEvent::RunFailed { error }) = events.last() else {
                        panic!("expected schema refusal: {events:?}");
                    };
                    assert_eq!(
                        serde_json::to_value(error).unwrap()["subkind"],
                        "SchemaValidationFailed"
                    );
                    assert_eq!(
                        events
                            .iter()
                            .filter(|event| matches!(event, RunEvent::StepCompleted { .. }))
                            .count(),
                        2
                    );
                }
            } else {
                let result = run_with_output::<Rated>(
                    &lane,
                    "go",
                    options,
                    RunOutputOptions::default(),
                    ChatCallOptions::default(),
                )
                .await;
                if (1..=5).contains(&rating) {
                    let tokedex_core::run::OutputRunResult::Completed(result) = result.unwrap()
                    else {
                        panic!("expected completion");
                    };
                    assert_eq!(result.output.rating, rating);
                } else {
                    assert!(matches!(result, Err(RouterError::StructuredOutput {
                        subkind: tokedex_core::errors::StructuredOutputErrorSubkind::SchemaValidationFailed,
                        source: Some(_), ..
                    })));
                }
            }
            assert_eq!(
                lane.requests.lock().unwrap().len(),
                2,
                "validation does not retry"
            );
        }
    }
}
