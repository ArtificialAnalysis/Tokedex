//! A Group takes back the provider state a client held whenever one credential
//! at most would be sent it, and serves whatever one of its members serves.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, FidelityDecision};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, EngineError, EngineOptions};
mod common;
use common::FixtureEngine;

const GOOGLE_SIGNATURE: &str = "U0lHLUZJWFRVUkU=";
const THINKING_SIGNATURE: &str = "SIG-THINKING-FIXTURE";
const ENCRYPTED: &str = "OPAQUE-REASONING-FIXTURE";
const SPANS: &str = "unleased provider replay state spans more than one credential account";

/// Answers every native API with a short text and keeps what each was sent.
#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = if request.url.ends_with("/messages") || request.url.contains("rawPredict") {
            json!({"id":"fixture","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else if request.url.contains(":generateContent") {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}]})
        } else if request.url.ends_with("/responses") {
            json!({"id":"fixture","status":"completed","output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        } else if request.url.ends_with("/v2/chat") {
            json!({"id":"fixture","finish_reason":"COMPLETE","message":{"role":"assistant","content":[{"type":"text","text":"ready"}]}})
        } else {
            json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

fn engine() -> (FixtureEngine, Arc<Recorded>) {
    engine_with(|_| true)
}

fn engine_with(
    ready: impl Fn(&str) -> bool + Send + Sync + 'static,
) -> (FixtureEngine, Arc<Recorded>) {
    let sent = Arc::new(Recorded::default());
    let engine = FixtureEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY") && ready(name)).then(|| "fixture-key".into())
        })),
        transport: Some(sent.clone()),
        ..Default::default()
    })
    .unwrap();
    (engine, sent)
}

/// The Groups a client can address, with their members' deployments.
fn groups(client: &str) -> Vec<(&'static Value, Vec<&'static Value>)> {
    let catalogue = Catalogue::bundled().unwrap();
    catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == client
        })
        .map(|group| {
            let members = group["deploymentIds"].as_array().unwrap().iter();
            let members = members
                .filter_map(|id| catalogue.deployment(id.as_str().unwrap()))
                .filter(|deployment| deployment["enabled"] == true)
                .collect();
            (group, members)
        })
        .collect()
}

fn credentials<'a>(members: &[&'a Value]) -> BTreeSet<&'a str> {
    members
        .iter()
        .map(|member| {
            member["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap()
        })
        .collect()
}

fn tool_groups() -> impl Iterator<Item = (&'static Value, Vec<&'static Value>)> {
    groups("openai.responses").into_iter().filter(|(group, _)| {
        group["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("tools.function-roundtrip"))
    })
}

/// Whether a member takes back the thinking its domain's hosts sign.
fn replays_thinking(member: &Value) -> bool {
    let contracts = &Catalogue::bundled().unwrap().registries()["behaviorContract"];
    let bound = member["operations"][0]["effectiveBehaviorBindings"]
        .as_array()
        .unwrap();
    contracts["behaviorContracts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|contract| contract["capabilityId"] == "reasoning.signed-state")
        .any(|contract| {
            bound
                .iter()
                .any(|binding| binding["behaviorContractId"] == contract["behaviorContractId"])
        })
}

/// A Responses Group with tools whose every member is in `domain`.
fn group_in(domain: &str, several_credentials: bool) -> (&'static Value, Vec<&'static Value>) {
    tool_groups()
        .find(|(_, members)| {
            (credentials(members).len() > 1) == several_credentials
                && members
                    .iter()
                    .all(|member| member["operations"][0]["continuationDomainId"] == domain)
        })
        .unwrap_or_else(|| panic!("no Responses Group is served only in {domain}"))
}

/// A Group with one MiniMax Messages member among Chat members on other credentials.
fn mixed_group() -> (&'static Value, &'static Value) {
    groups("openai.responses")
        .into_iter()
        .find_map(|(group, members)| {
            let minimax: Vec<_> = members
                .iter()
                .filter(|member| {
                    member["operations"][0]["continuationDomainId"]
                        == "minimax.messages.conversation"
                })
                .collect();
            (credentials(&members).len() > 1 && minimax.len() == 1).then(|| (group, *minimax[0]))
        })
        .expect("a Group with one MiniMax Messages member among others")
}

fn thinking() -> Value {
    json!({"type":"reasoning","assistantMessageId":"a","content":[{"type":"reasoning_text","text":"thought"}],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":THINKING_SIGNATURE}]})
}

fn encrypted_reasoning() -> Value {
    json!({"type":"reasoning","id":"rs_fixture","assistantMessageId":"a","content":[],"summary":[],"encryptedContent":ENCRYPTED,"providerState":[{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":ENCRYPTED}]})
}

fn call() -> Value {
    json!({"type":"function_call","assistantMessageId":"a","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}"})
}

fn signed_call() -> Value {
    let mut call = call();
    call["providerState"] = json!([{"type":"google.thought_signature","signature":GOOGLE_SIGNATURE,"encoding":"base64"}]);
    call
}

/// A tool turn sent back with its result, holding `state`.
fn tool_turn(group: &Value, state: &[Value]) -> Value {
    let mut input = vec![json!({"type":"message","role":"user","content":"Look it up."})];
    input.extend(state.iter().cloned());
    if !state.iter().any(|item| item["type"] == "function_call") {
        input.push(call());
    }
    input.push(json!({"type":"function_call_output","callId":"call-fixture","output":"found"}));
    json!({
        "model": group["publicModelId"], "maxOutputTokens": 4096, "fidelity": "best_effort", "input": input,
        "tools": [{"type":"function","name":"lookup","description":"Look up a key.","parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false}}],
    })
}

/// Sends the request, and returns what the serving member lost.
async fn respond(
    engine: &FixtureEngine,
    client: &str,
    request: &Value,
    provider: Option<&str>,
) -> Result<FidelityDecision, EngineError> {
    let request: CanonicalResponseRequest = serde_json::from_value(request.clone()).unwrap();
    let decisions = Arc::new(Mutex::new(Vec::new()));
    let seen = decisions.clone();
    engine
        .with_options(CallOptions {
            client_dialect: Some(client.into()),
            providers: provider.map(|id| vec![id.to_owned()]),
            on_fidelity_decision: Some(Arc::new(move |decision| {
                seen.lock().unwrap().push(decision)
            })),
            ..Default::default()
        })
        .respond(request)
        .await?;
    let decision = decisions.lock().unwrap().pop();
    Ok(decision.unwrap())
}

fn last_sent(sent: &Recorded) -> String {
    sent.0.lock().unwrap().last().unwrap().to_string()
}

#[tokio::test]
async fn state_no_member_can_read_does_not_hold_a_tool_result_to_one_credential() {
    let (engine, sent) = engine();
    for (domain, several, foreign) in [
        (
            "openai.chat-completions.conversation",
            true,
            vec![signed_call(), encrypted_reasoning(), thinking()],
        ),
        (
            "anthropic.messages.conversation",
            true,
            vec![signed_call(), encrypted_reasoning()],
        ),
        (
            "zai.messages.conversation",
            true,
            vec![signed_call(), encrypted_reasoning()],
        ),
        // Cohere reads no replay state.
        (
            "cohere.chat.conversation",
            false,
            vec![signed_call(), encrypted_reasoning(), thinking()],
        ),
    ] {
        let (group, _) = group_in(domain, several);
        for state in foreign {
            let decision = respond(
                &engine,
                "openai.responses",
                &tool_turn(group, std::slice::from_ref(&state)),
                None,
            )
            .await
            .unwrap_or_else(|error| panic!("{domain} {state}: {error}"));
            let body = last_sent(&sent);
            for secret in [GOOGLE_SIGNATURE, THINKING_SIGNATURE, ENCRYPTED] {
                assert!(!body.contains(secret), "{domain} was sent {secret}");
            }
            assert!(body.contains("lookup"), "{domain} lost the tool call");
            assert!(
                decision
                    .degradations
                    .iter()
                    .any(|loss| loss.path == "$.input"
                        && loss.code.ends_with(".foreign_reasoning_state_dropped")),
                "{domain}: {:?}",
                decision.degradations
            );
        }
    }
}

#[tokio::test]
async fn thinking_a_host_takes_under_any_key_is_sent_to_any_of_them() {
    for domain in ["zai.messages.conversation", "alibaba.messages.conversation"] {
        // A mixed Group can also serve Chat, which cannot replay Messages
        // signatures, and a host in the domain may not replay them itself. Leave
        // several credentials ready for those that do.
        let (group, keys) = tool_groups()
            .find_map(|(group, mut members)| {
                members.retain(|member| {
                    member["operations"][0]["continuationDomainId"] == domain
                        && replays_thinking(member)
                });
                let keys = credentials(&members);
                (keys.len() > 1).then_some((group, keys))
            })
            .unwrap_or_else(|| panic!("no Responses Group has several credentials in {domain}"));
        let (engine, sent) = engine_with(move |name| keys.contains(name));
        respond(
            &engine,
            "openai.responses",
            &tool_turn(group, &[thinking()]),
            None,
        )
        .await
        .unwrap_or_else(|error| panic!("{domain}: {error}"));
        assert_eq!(sent.0.lock().unwrap().len(), 1, "{domain}");
        assert!(last_sent(&sent).contains(THINKING_SIGNATURE), "{domain}");
    }
}

#[tokio::test]
async fn state_only_one_member_reads_reaches_a_group_on_several_credentials() {
    let (engine, _) = engine();
    let (group, _) = mixed_group();
    let mut state = thinking();
    state["providerState"][0]["type"] = json!("minimax.thinking");
    respond(
        &engine,
        "openai.responses",
        &tool_turn(group, &[state]),
        None,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn state_two_credentials_would_be_sent_is_refused_before_any_call() {
    let (engine, sent) = engine();
    let (group, members) = group_in("anthropic.messages.conversation", true);
    let encrypted = json!({"type":"compaction","id":"cmp_fixture","assistantMessageId":"a","encryptedContent":ENCRYPTED});
    for state in [thinking(), encrypted] {
        let turn = tool_turn(group, std::slice::from_ref(&state));
        let mut instructed = tool_turn(group, &[]);
        instructed["instructions"] = json!([state]);
        for request in [turn, instructed] {
            let error = respond(&engine, "openai.responses", &request, None)
                .await
                .unwrap_err();
            assert!(error.to_string().contains(SPANS), "{state}: {error}");
        }
    }
    assert!(sent.0.lock().unwrap().is_empty());
    // Pinned to the provider that signed it, the state reaches one credential.
    let provider = members[0]["providerId"].as_str();
    respond(
        &engine,
        "openai.responses",
        &tool_turn(group, &[thinking()]),
        provider,
    )
    .await
    .unwrap();
    assert!(last_sent(&sent).contains(THINKING_SIGNATURE));
}

#[tokio::test]
async fn a_member_that_may_not_lose_a_field_is_passed_over_for_one_that_takes_it() {
    let (group, taker) = mixed_group();
    let key = taker["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap();
    for (field, value) in [
        ("metadata", json!({})),
        (
            "contextManagement",
            json!([{"type":"compaction","compact_threshold":100000}]),
        ),
    ] {
        let mut request = json!({"model":group["publicModelId"],"maxOutputTokens":4096,"fidelity":"best_effort","input":"hello"});
        request[field] = value;
        let (engine, sent) = engine();
        respond(&engine, "openai.responses", &request, None)
            .await
            .unwrap_or_else(|error| panic!("{field}: {error}"));
        assert_eq!(sent.0.lock().unwrap().len(), 1);
        assert_eq!(sent.0.lock().unwrap()[0]["model"], taker["upstreamModelId"]);
        // The other members alone refuse, as they did before.
        let (engine, sent) = engine_with(move |name| name != key);
        let error = respond(&engine, "openai.responses", &request, None)
            .await
            .unwrap_err();
        assert!(error.to_string().contains(&format!("$.{field}")), "{error}");
        assert!(sent.0.lock().unwrap().is_empty());
    }
}
