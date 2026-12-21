//! Provider-owned Messages signatures keep their origin through public SDK replay.
use futures::StreamExt;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_catalogue::Catalogue;

const SIGNATURE: &str = "tokedex.minimax-thinking.v1:opaque-λ-\"-\\-signature";

#[test]
fn messages_thinking_state_is_a_typed_canonical_replay_variant() {
    let state = json!({"type":"minimax.thinking","signature":SIGNATURE});
    let typed: tokedex_core::ir::ProviderReplayState =
        serde_json::from_value(state.clone()).unwrap();
    assert_eq!(serde_json::to_value(typed).unwrap(), state);
    CanonicalResponseRequest::from_value(json!({"model":"fixture-origin-model","input":[{
        "type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","content":[],"summary":[],"providerState":[state]
    }]})).unwrap();
}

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
        let events = [
            json!({"type":"message_start","message":{"id":"native-origin","type":"message","role":"assistant","model":body["model"],"content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"native thought"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":SIGNATURE}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ready"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
            json!({"type":"message_stop"}),
        ];
        let response = if body["stream"] == true {
            events
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect::<String>()
        } else {
            json!({"id":"native-origin","type":"message","role":"assistant","model":body["model"],"content":[{"type":"thinking","thinking":"native thought","signature":SIGNATURE},{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}).to_string()
        };
        Ok(HttpResponse::bytes(200, response))
    }
}

struct OriginCase {
    authority: Value,
    credential: String,
    own: &'static str,
    foreign: &'static str,
    may_drop: bool,
}

fn cases(require_signed_replay: bool) -> Vec<OriginCase> {
    let catalogue = Catalogue::bundled().unwrap();
    catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| {
            matches!(
                deployment["trustedImplementationId"].as_str(),
                Some("anthropic.direct" | "minimax.messages")
            )
        })
        .filter_map(|deployment| {
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == "anthropic.messages"
                        && (!require_signed_replay
                            || group["capabilities"]
                                .as_array()
                                .is_some_and(|capabilities| {
                                    capabilities
                                        .iter()
                                        .any(|capability| capability == "reasoning.signed-state")
                                }))
                        && group["deploymentIds"].as_array().is_some_and(|ids| {
                            ids.len() == 1 && ids[0] == deployment["deploymentId"]
                        })
                })?;
            let (own, foreign) = if deployment["trustedImplementationId"] == "minimax.messages" {
                ("minimax.thinking", "anthropic.thinking")
            } else {
                ("anthropic.thinking", "minimax.thinking")
            };
            let may_drop = group
                .pointer("/operations/0/fidelityAdmission/degradationDecisions")
                .and_then(Value::as_array)
                .is_some_and(|rows| {
                    rows.iter()
                        .any(|row| row["degradationId"] == "drop-foreign-reasoning-replay")
                });
            let mut authority = catalogue.compiled().clone();
            authority["deploymentGroups"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|row| row["groupId"] == group["groupId"])
                .unwrap()["publicModelId"] = json!("fixture-origin-messages");
            common::narrow_authority(&mut authority, &["fixture-origin-messages"]);
            Some(OriginCase {
                authority,
                credential: deployment["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
                own,
                foreign,
                may_drop,
            })
        })
        .collect()
}

fn configuration(authority: Value, credential: String, recorded: Arc<Recorded>) -> RouterOptions {
    RouterOptions {
        authority: Some(authority),
        transport: Some(recorded),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    }
}
fn router(authority: Value, credential: String, recorded: Arc<Recorded>) -> Router {
    Router::new(configuration(authority, credential, recorded)).unwrap()
}

#[tokio::test]
async fn compiled_messages_signed_origin_survives_buffered_streamed_and_stored_replay() {
    let cases = cases(true);
    assert!(
        !cases.is_empty(),
        "installed provider-owned Messages implementations must be exercised"
    );
    for OriginCase {
        authority,
        credential,
        own,
        ..
    } in cases
    {
        for stream in [false, true] {
            let recorded = Arc::new(Recorded(Mutex::new(vec![])));
            let router = router(authority.clone(), credential.clone(), recorded.clone());
            let request = CanonicalResponseRequest::from_value(json!({"model":"fixture-origin-messages","input":"question","maxOutputTokens":4096,"store":true})).unwrap();
            let response = if stream {
                let mut events = router.stream(request);
                let mut response = None;
                while let Some(event) = events.next().await {
                    let event = serde_json::to_value(event.unwrap()).unwrap();
                    if event["type"] == "response.provider_replay_state.added" {
                        assert_eq!(event["state"], json!({"type":own,"signature":SIGNATURE}));
                    }
                    if event["type"] == "response.completed" {
                        response = Some(event["response"].clone());
                    }
                }
                response.unwrap()
            } else {
                serde_json::to_value(router.respond(request).await.unwrap()).unwrap()
            };
            let reasoning = response["output"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["type"] == "reasoning")
                .unwrap();
            assert_eq!(
                reasoning["providerState"],
                json!([{"type":own,"signature":SIGNATURE}])
            );
            let followup = CanonicalResponseRequest::from_value(json!({"model":"fixture-origin-messages","input":"continue","previousResponseId":response["id"],"store":false,"maxOutputTokens":4096})).unwrap();
            router.respond(followup).await.unwrap();
            let requests = recorded.0.lock().unwrap();
            assert_eq!(requests.len(), 2);
            let replay = requests[1]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|message| message["content"].as_array().into_iter().flatten())
                .find(|block| block["type"] == "thinking")
                .unwrap();
            assert_eq!(replay["signature"], SIGNATURE);
            assert_eq!(replay["thinking"], "native thought");
        }
    }
}

#[tokio::test]
async fn compiled_messages_refuses_foreign_signed_origin_before_dispatch() {
    let cases = cases(false);
    assert!(!cases.is_empty());
    for OriginCase {
        authority,
        credential,
        foreign,
        ..
    } in cases
    {
        for stream in [false, true] {
            let recorded = Arc::new(Recorded(Mutex::new(vec![])));
            let router = router(authority.clone(), credential.clone(), recorded.clone());
            let request = CanonicalResponseRequest::from_value(json!({"model":"fixture-origin-messages","maxOutputTokens":4096,"fidelity":"strict","input":[
                {"type":"reasoning","id":"reasoning-fixture","idSource":"router","assistantMessageId":"turn-fixture","status":"completed","content":[{"type":"reasoning_text","text":"foreign thought"}],"summary":[],"providerState":[{"type":foreign,"signature":SIGNATURE}]},
                {"type":"message","role":"user","content":"continue"}
            ]})).unwrap();
            let failed = if stream {
                let mut events = router.stream(request);
                let mut failed = false;
                while let Some(event) = events.next().await {
                    failed |= event.is_err();
                }
                failed
            } else {
                router.respond(request).await.is_err()
            };
            assert!(failed, "foreign signed thinking must be refused");
            assert!(recorded.0.lock().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn compiled_messages_flat_chat_preserves_raw_signature_and_authoritative_replay_origin() {
    let cases = cases(true);
    assert!(!cases.is_empty());
    for OriginCase {
        authority,
        credential,
        own,
        foreign: foreign_origin,
        may_drop,
    } in cases
    {
        for stream in [false, true] {
            let recorded = Arc::new(Recorded(Mutex::new(vec![])));
            let router = router(authority.clone(), credential.clone(), recorded.clone());
            let request: ChatRequest = serde_json::from_value(json!({"model":"fixture-origin-messages","messages":[{"role":"user","content":"question"}],"maxOutputTokens":4096})).unwrap();
            let (signature, assistant) = if stream {
                let mut events = router.chat_stream(request);
                let mut signature = None;
                let mut assistant = None;
                while let Some(event) = events.next().await {
                    let delta = event.unwrap();
                    if let Some(value) = delta.reasoning_signature {
                        assert_eq!(value, SIGNATURE);
                        signature = Some(value);
                    }
                    if let Some(value) = delta.assistant {
                        assistant = Some(value);
                    }
                }
                (signature.unwrap(), assistant.unwrap())
            } else {
                let response = router.chat_create(request).await.unwrap();
                (
                    response.reasoning_signature.unwrap(),
                    response.assistant.unwrap(),
                )
            };
            assert_eq!(signature, SIGNATURE);
            let mut assistant = serde_json::to_value(assistant).unwrap();
            assert_eq!(assistant["reasoningSignature"], SIGNATURE);
            let state = assistant["replay"]["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["type"] == "reasoning")
                .unwrap()["providerState"][0]
                .clone();
            assert_eq!(state, json!({"type":own,"signature":SIGNATURE}));
            let replay: ChatRequest = serde_json::from_value(json!({"model":"fixture-origin-messages","messages":[assistant,{"role":"user","content":"continue"}],"maxOutputTokens":4096})).unwrap();
            router.chat_create(replay).await.unwrap();
            {
                let requests = recorded.0.lock().unwrap();
                assert_eq!(requests.len(), 2);
                let thinking = requests[1]["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .flat_map(|message| message["content"].as_array().into_iter().flatten())
                    .find(|block| block["type"] == "thinking")
                    .unwrap();
                assert_eq!(thinking["signature"], SIGNATURE);
                assert_eq!(thinking["thinking"], "native thought");
            }
            for item in assistant["replay"]["items"].as_array_mut().unwrap() {
                if item["type"] == "reasoning" {
                    item["providerState"][0]["type"] = json!(foreign_origin);
                }
            }
            let foreign: ChatRequest = serde_json::from_value(json!({"model":"fixture-origin-messages","messages":[assistant,{"role":"user","content":"continue"}],"maxOutputTokens":4096})).unwrap();
            for policy in [None, Some("strict"), Some("best_effort")] {
                let before = recorded.0.lock().unwrap().len();
                let result = router
                    .with_options(RequestOptions {
                        fidelity: policy
                            .map(|policy| serde_json::from_value(json!(policy)).unwrap()),
                        ..Default::default()
                    })
                    .chat_create(foreign.clone())
                    .await;
                // The member's omission is not default-eligible, so a request
                // naming no mode keeps the item as strict does, as a Group without
                // the omission would: the Group refuses the capability it lacks, or
                // the codec the state it cannot carry.
                if policy != Some("best_effort") || !may_drop {
                    match result.unwrap_err() {
                        Error::Router(error) => {
                            let RouterError::FidelityError(error) = *error else {
                                panic!("fidelity refusal")
                            };
                            assert_eq!(
                                json!(error.issues),
                                json!([{"path":"$.input[0].providerState","feature":"foreign signed reasoning state","fidelity":"unsupported"}]),
                                "{policy:?}"
                            );
                        }
                        error => assert!(
                            error.to_string().ends_with(
                                "does not admit requested behavior reasoning.signed-state"
                            ),
                            "{policy:?}: {error}"
                        ),
                    }
                    assert_eq!(recorded.0.lock().unwrap().len(), before);
                } else {
                    let decision = result.unwrap().fidelity.unwrap();
                    assert_eq!(json!(decision.fidelity), "lossy_transform");
                    assert_eq!(
                        json!(decision.degradations),
                        json!([{
                            "code":"provider.degradation.anthropic.foreign_reasoning_state_dropped",
                            "path":"$.input","feature":"foreign signed reasoning item","action":"omit",
                            "source":"reasoning.signed-state","target":"provider_history_without_reasoning",
                            "reason":"The item carries another provider's signed reasoning state, which this target cannot read or replay."
                        }])
                    );
                    let requests = recorded.0.lock().unwrap();
                    let assistant = requests[before]["messages"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|message| message["role"] == "assistant")
                        .unwrap();
                    assert_eq!(
                        assistant["content"],
                        json!([{"type":"text","text":"ready"}])
                    );
                }
                for body in &recorded.0.lock().unwrap()[before..] {
                    assert!(!body.to_string().contains(&json!(SIGNATURE).to_string()));
                    assert!(!body.to_string().contains("native thought"));
                    assert!(
                        body["messages"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .flat_map(|message| message["content"].as_array().into_iter().flatten())
                            .all(|part| part["type"] != "thinking"
                                && part.get("signature").is_none())
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn compiled_messages_chat_and_run_stream_attach_opening_usage_to_first_visible_delta() {
    let cases = cases(false);
    assert!(!cases.is_empty());
    let mut observations = Vec::new();
    for OriginCase {
        authority,
        credential,
        ..
    } in cases
    {
        for run in [false, true] {
            let recorded = Arc::new(Recorded(Mutex::new(vec![])));
            let router = router(authority.clone(), credential.clone(), recorded.clone());
            let mut deltas = Vec::new();
            if run {
                let sdk = tokedex::Router::new(configuration(
                    authority.clone(),
                    credential.clone(),
                    recorded.clone(),
                ))
                .unwrap();
                let mut events = tokedex::stream_tools(
                    &sdk,
                    tokedex::RunRequest::new("fixture-origin-messages", "question").options(
                        tokedex_core::run::RunOptions {
                            max_output_tokens: Some(4096),
                            ..Default::default()
                        },
                    ),
                );
                while let Some(event) = events.next().await {
                    match event {
                        tokedex_core::run_stream::RunEvent::ModelDelta { delta, .. } => {
                            deltas.push(serde_json::to_value(delta).unwrap());
                        }
                        tokedex_core::run_stream::RunEvent::RunFailed { error } => {
                            panic!("{error:?}")
                        }
                        _ => {}
                    }
                }
            } else {
                let request: ChatRequest = serde_json::from_value(json!({"model":"fixture-origin-messages","messages":[{"role":"user","content":"question"}],"maxOutputTokens":4096})).unwrap();
                let mut events = router.chat_stream(request);
                while let Some(event) = events.next().await {
                    deltas.push(serde_json::to_value(event.unwrap()).unwrap());
                }
            }
            assert_eq!(recorded.0.lock().unwrap().len(), 1);
            let first = deltas.first().expect("first visible delta");
            assert_eq!(first["reasoning"], "native thought");
            let terminal = deltas.last().expect("terminal delta");
            assert_eq!(terminal["usage"]["inputTokens"], 1);
            assert_eq!(terminal["usage"]["outputTokens"], 1);
            assert_eq!(terminal["usage"]["totalTokens"], 2);
            observations.push(json!({"run":run,"opening":first["usage"]}));
        }
    }
    assert!(
        observations
            .iter()
            .all(|row| row["opening"]["inputTokens"] == 1
                && row["opening"]["outputTokens"] == 0
                && row["opening"]["totalTokens"] == 1),
        "opening usage must accompany the first visible delta: {observations:?}"
    );
}

#[tokio::test]
async fn messages_signed_replay_uses_summary_text_when_content_is_empty() {
    let catalogue = Catalogue::bundled().unwrap();
    let model = catalogue.facts()["anthropic"]["ceilings"]
        .as_array()
        .unwrap()[0][0]
        .as_str()
        .unwrap();
    for stream in [false, true] {
        let recorded = Arc::new(Recorded(Mutex::new(vec![])));
        let mut options = AnthropicOptions::new("obvious-fixture-key");
        options.transport = Some(recorded.clone());
        let provider = anthropic::anthropic(options).unwrap();
        let request = CanonicalResponseRequest::from_value(json!({"model":model,"maxOutputTokens":4096,"input":[
            {"type":"reasoning","id":"reasoning-fixture","idSource":"router","assistantMessageId":"turn-fixture","status":"completed","content":[],"summary":[{"type":"summary_text","text":"summary-only thought"}],"providerState":[{"type":"anthropic.thinking","signature":SIGNATURE}]},
            {"type":"message","role":"user","content":"continue"}
        ]})).unwrap();
        if stream {
            let mut events = provider.stream_events(request, Default::default());
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            provider.invoke(request, Default::default()).await.unwrap();
        }
        let requests = recorded.0.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let thinking = requests[0]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|message| message["content"].as_array().into_iter().flatten())
            .find(|block| block["type"] == "thinking")
            .unwrap();
        assert_eq!(thinking["thinking"], "summary-only thought");
        assert_eq!(thinking["signature"], SIGNATURE);
    }
}
