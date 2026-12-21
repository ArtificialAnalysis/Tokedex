//! A member whose route refuses stop sequences never receives them, whatever
//! its own fidelity policy: the engine cuts the answer at them itself. So does a
//! reasoning member on Chat Completions, whose host would match them inside the
//! reasoning. The members are private fixtures: installed deployments pin their
//! operations, so this replaces only this test's Arc.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

// Replies recorded from reasoning hosts whose native stop also matches inside
// the reasoning, asked without a stop as an emulated request is sent.
const RECORDED: &str =
    include_str!("../../../../conformance/fixtures/stop_in_reasoning_replies.json");

struct Replay {
    sent: Mutex<Vec<HttpRequest>>,
    reply: Value,
}

impl Default for Replay {
    fn default() -> Self {
        Self {
            sent: Mutex::default(),
            reply: json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready END now"},"finish_reason":"stop"}]}),
        }
    }
}

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.sent.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, self.reply.to_string()))
    }
}

const MODEL: &str = "fixture-refused-stop";

/// An installed Chat Group cut to one strict member, which `change` changes.
fn strict_member(
    replay: Arc<Replay>,
    reasoning: bool,
    change: impl Fn(&mut Value),
) -> CompiledEngine {
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(replay),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let compiled = catalogue.compiled().clone();
    let mut authority = compiled.clone();
    let (index, member) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, group)| {
            (group["enabled"] == true
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions")
                .then(|| (index, group["deploymentIds"][0].clone()))
                .filter(|(_, member)| {
                    !reasoning || crate::stop_emulation::emulates(chat_operation(&compiled, member))
                })
        })
        .expect("an installed Chat Group on Chat Completions");
    let operation_id = authority["deploymentGroups"][index]["operations"][0]["operationId"].clone();
    let operation = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == member)
        .unwrap()["operations"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|operation| operation["operationId"] == operation_id)
        .unwrap();
    change(operation);
    operation["fidelityAdmission"] =
        json!({"defaultMode":"strict","requestModes":["strict"],"degradationDecisions":[]});
    let row = &mut authority["deploymentGroups"][index];
    row["publicModelId"] = json!(MODEL);
    row["deploymentIds"] = json!([member]);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &authority,
    ));
    let fixture = catalogue.with_compiled(authority).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    engine
}

/// A member's Chat Completions operation, as the installed Group selects it.
fn chat_operation<'a>(compiled: &'a Value, member: &Value) -> &'a Value {
    compiled["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| &deployment["deploymentId"] == member)
        .and_then(|deployment| {
            deployment["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|operation| operation["providerDialectId"] == "openai.chat-completions")
        })
        .unwrap_or(&Value::Null)
}

async fn chat(
    stop: bool,
    fidelity: FidelityPolicy,
) -> (Result<String, EngineError>, Vec<HttpRequest>) {
    let replay = Arc::new(Replay::default());
    let engine = strict_member(replay.clone(), false, |operation| {
        operation["stopSequencesRefused"] = json!(true);
    });
    let mut value = json!({"model":MODEL,"maxOutputTokens":128,"messages":[{"role":"user","content":"ready?"}]});
    if stop {
        value["stopSequences"] = json!(["END"]);
    }
    let request = tokedex_codecs::canonical::chat::request(
        &serde_json::from_value::<tokedex_core::types::ChatRequest>(value).unwrap(),
    )
    .unwrap();
    let result = engine
        .respond_with_fidelity(
            request,
            CallOptions {
                fidelity: Some(fidelity),
                ..Default::default()
            },
            true,
        )
        .await
        .map(|(response, _)| answer(&serde_json::to_value(response).unwrap()));
    let sent = replay.sent.lock().unwrap().drain(..).collect();
    (result, sent)
}

/// The answer text of a buffered canonical response.
fn answer(response: &Value) -> String {
    response["output"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "message")
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn sent_body(request: &HttpRequest) -> Value {
    request.body.clone()
}

#[tokio::test]
async fn stop_sequences_never_reach_a_refusing_member_under_a_strict_policy() {
    let (result, sent) = chat(false, FidelityPolicy::Strict).await;
    assert_eq!(
        result.expect("the member serves a request without stop sequences"),
        "ready END now"
    );
    assert_eq!(sent.len(), 1);

    for fidelity in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
        let (result, sent) = chat(true, fidelity).await;
        assert_eq!(
            result.expect("the engine applies the stop sequences"),
            "ready "
        );
        assert_eq!(sent.len(), 1);
        assert!(
            sent_body(&sent[0]).get("stop").is_none(),
            "the member never sees them"
        );
    }
}

#[tokio::test]
async fn a_reasoning_chat_member_answers_up_to_the_stop_its_recorded_reasoning_also_holds() {
    let recorded: Value = serde_json::from_str(RECORDED).unwrap();
    let replay = Arc::new(Replay {
        sent: Mutex::default(),
        reply: recorded["chat"]["buffered"].clone(),
    });
    let engine = strict_member(replay.clone(), true, |_| {});
    let request = tokedex_codecs::canonical::chat::request(
        &serde_json::from_value::<tokedex_core::types::ChatRequest>(json!({
            "model": MODEL,
            "maxOutputTokens": 512,
            "stopSequences": recorded["stop"],
            "messages": [{"role":"user","content":recorded["prompt"]}],
        }))
        .unwrap(),
    )
    .unwrap();
    let (response, _) = engine
        .respond_with_fidelity(request, CallOptions::default(), true)
        .await
        .expect("the member answers");
    let response = serde_json::to_value(response).unwrap();
    assert_eq!(answer(&response), "\none two ");
    assert_eq!(
        response["termination"],
        json!({"reason":"stop","stopSequence":"three"})
    );
    let sent = replay.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(
        sent_body(&sent[0]).get("stop").is_none(),
        "the host never sees them"
    );
}

/// A Chat `logprobs` object with one entry per token.
fn chat_logprobs(tokens: &[&str]) -> Value {
    json!({"content": tokens.iter().enumerate().map(|(index, token)| json!({"token":token,"logprob":-(index as f64),"bytes":null,"top_logprobs":[]})).collect::<Vec<_>>(),"refusal":null})
}

fn chat_tokens(node: &Value) -> Vec<String> {
    node.pointer("/extensions/openai.chat/logprobs/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["token"].as_str().map(str::to_owned))
        .collect()
}

#[tokio::test]
async fn a_reasoning_chat_member_keeps_only_the_logprobs_of_the_answer_before_the_stop() {
    let replay = Arc::new(Replay {
        sent: Mutex::default(),
        reply: json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"one END hidden"},"logprobs":chat_logprobs(&["one", " ", "END", " hidden"]),"finish_reason":"stop"}]}),
    });
    let engine = strict_member(replay.clone(), true, |_| {});
    let request = tokedex_codecs::canonical::chat::request(
        &serde_json::from_value::<tokedex_core::types::ChatRequest>(json!({
            "model": MODEL,
            "maxOutputTokens": 128,
            "stopSequences": ["END"],
            "messages": [{"role":"user","content":"Count"}],
        }))
        .unwrap(),
    )
    .unwrap();
    let (response, _) = engine
        .respond_with_fidelity(request, CallOptions::default(), true)
        .await
        .expect("the member answers");
    let response = serde_json::to_value(response).unwrap();
    assert_eq!(answer(&response), "one ");
    assert_eq!(
        chat_tokens(&response["output"][0]["content"][0]),
        ["one", " "],
        "a Chat caller reads these logprobs before the tokens"
    );
}
