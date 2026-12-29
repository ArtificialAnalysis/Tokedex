//! Chat wire selection and replay custody across compiled implementations.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

#[derive(Default)]
struct Replay(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string(),
        ))
    }
}

#[tokio::test]
async fn bedrock_chat_uses_the_selected_apis_instruction_role_and_reasoning_replay_field() {
    let replay = Arc::new(Replay::default());
    let engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name| match name {
            "AWS_BEDROCK_REGION" => Some("us-east-1".into()),
            "AWS_BEDROCK_ACCESS_KEY_ID" => Some("FIXTUREACCESS".into()),
            "AWS_BEDROCK_SECRET_ACCESS_KEY" => Some("fixture-secret".into()),
            _ => None,
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    for (implementation, role, field, origin) in [
        (
            "amazon-bedrock-runtime.chat-completions",
            "developer",
            "reasoning_content",
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai",
        ),
        (
            "amazon-bedrock.openai-compatible",
            "system",
            "reasoning",
            "https://bedrock-mantle.us-east-1.api.aws",
        ),
    ] {
        for (client, fidelity) in [
            ("openai.responses", "strict"),
            ("anthropic.messages", "best_effort"),
            ("openai.chat-completions", "best_effort"),
        ] {
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["clientDialectId"] == client
                        && group["enabled"] == true
                        && group["capabilities"]
                            .as_array()
                            .unwrap()
                            .contains(&json!("tools.function-roundtrip"))
                        && group["deploymentIds"].as_array().unwrap().iter().any(|id| {
                            catalogue.deployment(id.as_str().unwrap()).is_some_and(|d| {
                                d["enabled"] == true
                                    && d["trustedImplementationId"] == implementation
                            })
                        })
                })
                .unwrap_or_else(|| panic!("no {implementation} serving {client}"));
            let mut request = json!({
                "model": group["publicModelId"], "instructions": "Be brief.", "fidelity": fidelity,
                "input":[
                    {"type":"message","role":"user","content":"Look it up."},
                    {"type":"reasoning","assistantMessageId":"a","content":[{"type":"reasoning_text","text":"thought"}],"summary":[]},
                    {"type":"function_call","assistantMessageId":"a","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}"},
                    {"type":"function_call_output","callId":"call-fixture","output":"found"}
                ],
                "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]
            });
            let options = CallOptions {
                client_dialect: Some(client.into()),
                providers: Some(vec!["amazon-bedrock".into()]),
                ..Default::default()
            };
            engine
                .respond(
                    CanonicalResponseRequest::from_value(request.clone()).unwrap(),
                    options.clone(),
                    false,
                )
                .await
                .unwrap();
            let requests = std::mem::take(&mut *replay.0.lock().unwrap());
            assert_eq!(requests.len(), 1);
            let sent = &requests[0];
            assert_eq!(sent.url, format!("{origin}/v1/chat/completions"));
            let messages = &sent.body["messages"];
            assert_eq!(messages[0]["role"], role, "{implementation} on {client}");
            assert_eq!(
                messages[2][field], "thought",
                "{implementation} on {client}"
            );
            for other in ["reasoning", "reasoning_content"] {
                if other != field {
                    assert!(
                        messages[2].get(other).is_none(),
                        "{implementation} on {client}"
                    );
                }
            }
            assert_eq!(messages[2]["tool_calls"][0]["id"], "call-fixture");
            if client == "openai.responses" {
                // Only the compatible binding can replay a plain-reasoning envelope.
                request["include"] = json!(["reasoning.encrypted_content"]);
                request["input"][1]["encryptedContent"] =
                    json!("tokedex.plain-reasoning.v1:dGhvdWdodA==");
                let result = engine
                    .respond(
                        CanonicalResponseRequest::from_value(request).unwrap(),
                        options,
                        false,
                    )
                    .await;
                let requests = std::mem::take(&mut *replay.0.lock().unwrap());
                if implementation == "amazon-bedrock.openai-compatible" {
                    result.unwrap();
                    assert_eq!(requests.len(), 1);
                    assert_eq!(requests[0].body["messages"][2][field], "thought");
                } else {
                    let Err(EngineError::Router(error)) = result else {
                        panic!("Runtime must refuse the compatible host's replay envelope");
                    };
                    let RouterError::FidelityError(error) = *error else {
                        panic!("expected fidelity diagnostics")
                    };
                    assert_eq!(error.issues[0].path, "$.input[1]");
                    assert!(requests.is_empty());
                }
            }
        }
    }
}

fn no_host_engine(implementation: &str, replay: Arc<Replay>) -> (CompiledEngine, String) {
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(replay),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let reviewed = |deployment: &Value| {
        hosts.iter().any(|host| {
            deployment["trustedImplementationId"]
                == format!("{}.openai-compatible", host["providerId"].as_str().unwrap())
        })
    };
    // Installed reviewed bindings all have a host row, so public sample calls
    // cannot distinguish the implementation convention from host fallback.
    assert!(
        catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|deployment| reviewed(deployment))
            .all(|deployment| hosts
                .iter()
                .any(|host| host["providerId"] == deployment["providerId"]))
    );
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("conversation.history"))
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(reviewed)
        })
        .unwrap();
    let group_id = group["groupId"].clone();
    let deployment_id = group["deploymentIds"][0].clone();
    let mut authority = catalogue.compiled().clone();
    let deployment = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == deployment_id)
        .unwrap();
    deployment["providerId"] = json!("fixture-no-host");
    assert!(
        !hosts
            .iter()
            .any(|host| host["providerId"] == deployment["providerId"])
    );
    match implementation {
        "reviewed" => {}
        "suffix-only" => deployment["trustedImplementationId"] = json!("fixture.openai-compatible"),
        "absent" => {
            deployment
                .as_object_mut()
                .unwrap()
                .remove("trustedImplementationId");
        }
        _ => unreachable!(),
    }
    let model = "fixture-no-host-replay";
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["groupId"] == group_id)
        .unwrap()["publicModelId"] = json!(model);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &authority,
    ));
    // This fixture is deliberately not valid public serving authority. First
    // prove construction still rejects it, then replace only this test's Arc.
    let refused = CompiledEngine::new(EngineOptions {
        authority: Some(authority.clone()),
        ..Default::default()
    });
    assert!(
        matches!(refused, Err(error) if error.to_string().contains("installed upstream authority"))
    );
    let fixture = catalogue.with_compiled(authority).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    (engine, model.into())
}

#[tokio::test]
async fn compiled_no_host_reviewed_replay_uses_analysis_and_encoder() {
    for implementation in ["reviewed", "suffix-only", "absent"] {
        let replay = Arc::new(Replay::default());
        let (engine, model) = no_host_engine(implementation, replay.clone());
        for policy in ["strict", "best_effort"] {
            for mismatch in [false, true] {
                let decisions = Arc::new(Mutex::new(Vec::new()));
                let observed = decisions.clone();
                let before = replay.0.lock().unwrap().len();
                let result = engine.respond_with_fidelity(
                    CanonicalResponseRequest::from_value(json!({
                        "model":model,"fidelity":policy,"include":["reasoning.encrypted_content"],
                        "input":[
                            {"type":"message","role":"user","content":"Continue."},
                            {"type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant",
                             "content":[{"type":"reasoning_text","text":if mismatch { "different" } else { "thought" }}],
                             "summary":[],"encryptedContent":"tokedex.plain-reasoning.v1:dGhvdWdodA==",
                             "providerState":[{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":"tokedex.plain-reasoning.v1:dGhvdWdodA=="}]}
                        ]
                    })).unwrap(),
                    CallOptions {
                        on_fidelity_decision: Some(Arc::new(move |decision| observed.lock().unwrap().push(decision))),
                        ..Default::default()
                    },
                    false,
                ).await;
                if implementation == "reviewed" && !mismatch {
                    let (_, decision) = result.unwrap_or_else(|error| panic!("{implementation}/{policy}: reviewed no-host replay must pass analysis and encode: {error}"));
                    assert_eq!(decision.fidelity, Fidelity::Native);
                    assert!(decision.degradations.is_empty());
                    assert_eq!(decisions.lock().unwrap().len(), 1);
                    let requests = replay.0.lock().unwrap();
                    assert_eq!(requests.len(), before + 1);
                    let sent = requests.last().unwrap();
                    assert_eq!(sent.provider, "fixture-no-host");
                    assert_eq!(sent.body["messages"][1]["reasoning_content"], "thought");
                    assert!(!sent.body.to_string().contains("tokedex.plain-reasoning"));
                    assert!(!sent.body.to_string().contains("providerState"));
                } else {
                    let Err(EngineError::Router(error)) = result else {
                        panic!("{implementation}/{policy}/{mismatch}: expected a fidelity refusal")
                    };
                    let RouterError::FidelityError(error) = *error else {
                        panic!("expected fidelity diagnostics")
                    };
                    let path = if implementation == "reviewed" {
                        "$.input[1].encryptedContent"
                    } else {
                        "$.input[1]"
                    };
                    assert_eq!(error.issues[0].path, path);
                    assert_eq!(
                        error.issues[0].feature,
                        if implementation == "reviewed" {
                            "reasoning encrypted content mismatch"
                        } else {
                            "reasoning summary/encrypted content"
                        }
                    );
                    assert!(decisions.lock().unwrap().is_empty());
                    assert_eq!(replay.0.lock().unwrap().len(), before);
                }
            }
        }
    }
}
