//! Compiled foreign-state omission is disclosed and never dispatches opaque history.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
mod common;
use common::FixtureEngine as Router;
use tokedex_catalogue::Catalogue;
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

#[derive(Default)]
struct Replay(Mutex<Vec<Value>>);

#[tokio::test]
async fn generic_chat_preflight_never_claims_reviewed_host_replay_custody() {
    let replay = Arc::new(Replay::default());
    let mut provider = OpenAiCompatibleOptions::new("https://fixture.invalid");
    provider.capabilities = Some(serde_json::from_value(json!(["reasoning"])).unwrap());
    provider.transport = Some(replay.clone());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(tokedex_openai_compatible::openai_compatible(provider).unwrap()),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for mismatch in [false, true] {
            for nested in [false, true] {
                for instructions in [false, true] {
                    let plain = "tokedex.plain-reasoning.v1:dGhvdWdodA==";
                    let mut item = json!({"type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant","content":[{"type":"reasoning_text","text":if mismatch {"different thought"} else {"thought"}}],"summary":[],"encryptedContent":plain});
                    if nested {
                        item["providerState"] = json!([{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":plain}]);
                    }
                    let mut request = json!({"model":"fixture-alias","fidelity":policy,"include":["reasoning.encrypted_content"],"input":[{"type":"message","role":"user","content":"Continue."}]});
                    let path = if instructions {
                        request["instructions"] = json!([item]);
                        "$.instructions[0]"
                    } else {
                        request["input"].as_array_mut().unwrap().push(item);
                        "$.input[1]"
                    };
                    let decisions = Arc::new(Mutex::new(Vec::new()));
                    let observed = decisions.clone();
                    let error = respond(
                        &router,
                        CanonicalResponseRequest::from_value(request).unwrap(),
                        ResponseCallOptions {
                            on_fidelity_decision: Some(Arc::new(move |decision| {
                                observed.lock().unwrap().push(decision)
                            })),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap_err();
                    assert_eq!(
                        error.to_string(),
                        format!(
                            "Canonical mapping is unsupported ({path}: reasoning summary/encrypted content)"
                        )
                    );
                    let RouterError::FidelityError(error) = error else {
                        panic!("expected fidelity refusal")
                    };
                    assert_eq!(json!(error.phase), "request");
                    assert_eq!(
                        json!(error.issues),
                        json!([{"path":path,"feature":"reasoning summary/encrypted content","fidelity":"unsupported"}])
                    );
                    assert!(decisions.lock().unwrap().is_empty());
                    assert!(replay.0.lock().unwrap().is_empty());
                }
            }
        }
    }
}

#[tokio::test]
async fn native_responses_accumulates_independent_reference_issues() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["continuationDomainId"] == "openai.responses.conversation"
                && group["deploymentIds"].as_array().unwrap().len() == 1
        })
        .unwrap();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for instructions in ["absent", "string", "array"] {
            for reverse in [false, true] {
                let mut references = ["one", "two"].map(|name| json!({"type":"reasoning","assistantMessageId":format!("assistant-{name}"),"content":[{"type":"reasoning_text","text":"thought"}],"summary":[],"providerState":[{"type":"openai.reasoning","itemId":format!("rs_xai_{name}")}]}));
                if reverse {
                    references.reverse();
                }
                let mut request = json!({"model":group["publicModelId"],"fidelity":policy,"include":["reasoning.encrypted_content"],"input":[{"type":"message","role":"user","content":"Continue."},references[0],references[1]]});
                let mut expected = Vec::new();
                if instructions == "array" {
                    request["instructions"] =
                        json!([{"type":"message","role":"developer","content":"Be concise."}]);
                } else if instructions == "string" {
                    request["instructions"] = json!("Be concise.");
                }
                for index in [1, 2] {
                    expected.push(json!({"code":"provider.fidelity.openai.foreign_reasoning_state","path":format!("$.input[{index}]"),"feature":"xAI reasoning reference","fidelity":"unsupported","reason":"The item refers to reasoning xAI returned; OpenAI Responses is never sent its id."}));
                }
                let decisions = Arc::new(Mutex::new(Vec::new()));
                let observed = decisions.clone();
                let output = router
                    .with_options(RequestOptions {
                        on_fidelity_decision: Some(Arc::new(move |decision| {
                            observed.lock().unwrap().push(decision)
                        })),
                        ..Default::default()
                    })
                    .respond(CanonicalResponseRequest::from_value(request).unwrap())
                    .await;
                if policy == "best_effort" {
                    output.unwrap();
                    let sent = std::mem::take(&mut *replay.0.lock().unwrap());
                    assert!(!json!(sent).to_string().contains("rs_xai_"));
                    assert_drops_foreign_state(&decisions.lock().unwrap());
                    continue;
                }
                let error = output.unwrap_err();
                let description = expected
                    .iter()
                    .map(|issue| {
                        format!(
                            "{}: {}",
                            issue["path"].as_str().unwrap(),
                            issue["feature"].as_str().unwrap()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                assert_eq!(
                    error.to_string(),
                    format!("Canonical mapping is unsupported ({description})")
                );
                let Error::Router(error) = error else {
                    panic!("expected router refusal")
                };
                let RouterError::FidelityError(error) = *error else {
                    panic!("expected fidelity refusal")
                };
                assert_eq!(json!(error.phase), "request");
                assert_eq!(json!(error.issues), json!(expected));
                assert!(decisions.lock().unwrap().is_empty());
                assert!(replay.0.lock().unwrap().is_empty());
            }
        }
    }
}

fn assert_drops_foreign_state(decisions: &[tokedex_core::ir::FidelityDecision]) {
    let codes: Vec<_> = decisions
        .iter()
        .flat_map(|decision| &decision.degradations)
        .map(|loss| json!(loss.code))
        .collect();
    assert_eq!(
        codes,
        [json!(
            "provider.degradation.openai.foreign_reasoning_state_dropped"
        )]
    );
}

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = if request.url.ends_with("/responses") {
            json!({"id":"fixture-native","status":"completed","output":[]})
        } else if request.url.ends_with("/messages") {
            json!({"id":"fixture-native","type":"message","role":"assistant","model":"fixture","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else {
            json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

#[tokio::test]
async fn native_xai_reference_identity_precedes_public_state_kind() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && group["operations"][0]["continuationDomainId"] == "xai.responses.conversation"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("conversation.history"))
        })
        .unwrap();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for identity in ["public", "nested", "both"] {
            for history in ["visible", "empty", "summary"] {
                let mut item = json!({"type":"reasoning","id":if identity == "nested" {"rs_fixture"} else {"rs_xai_fixture"},"assistantMessageId":"assistant","content":[],"summary":[]});
                if identity != "public" {
                    item["providerState"] =
                        json!([{"type":"openai.reasoning","itemId":"rs_xai_fixture"}]);
                }
                if history == "visible" {
                    item["content"] = json!([{"type":"reasoning_text","text":"thought"}]);
                } else if history == "summary" {
                    item["summary"] = json!([{"type":"summary_text","text":"summary"}]);
                }
                let decisions = Arc::new(Mutex::new(Vec::new()));
                let observed = decisions.clone();
                let before = replay.0.lock().unwrap().len();
                router.with_options(RequestOptions {
                    on_fidelity_decision: Some(Arc::new(move |decision| observed.lock().unwrap().push(decision))),
                    ..Default::default()
                }).respond(CanonicalResponseRequest::from_value(json!({"model":group["publicModelId"],"fidelity":policy,"include":["reasoning.encrypted_content"],"input":[{"type":"message","role":"user","content":"Continue."},item]})).unwrap()).await.unwrap();
                let decisions = decisions.lock().unwrap();
                assert_eq!(decisions.len(), 1);
                assert_eq!(decisions[0].fidelity, tokedex_core::ir::Fidelity::Native);
                assert!(decisions[0].degradations.is_empty());
                assert!(decisions[0].issues.as_ref().is_none_or(Vec::is_empty));
                let requests = replay.0.lock().unwrap();
                assert_eq!(requests.len(), before + 1);
                let mut expected =
                    vec![json!({"type":"message","role":"user","content":"Continue."})];
                if history != "empty" {
                    let mut reasoning = json!({"type":"reasoning","summary":item["summary"]});
                    if history == "visible" {
                        reasoning["content"] = item["content"].clone();
                    }
                    expected.push(reasoning);
                }
                assert_eq!(requests.last().unwrap()["input"], json!(expected));
                assert!(
                    !requests
                        .last()
                        .unwrap()
                        .to_string()
                        .contains("rs_xai_fixture")
                );
                assert!(
                    !requests
                        .last()
                        .unwrap()
                        .to_string()
                        .contains("providerState")
                );
            }
        }
    }
}

#[tokio::test]
async fn chat_refuses_an_envelope_that_contradicts_its_text_and_leaves_out_one_it_cannot_read() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["degradationId"] == "drop-foreign-reasoning-replay")
        })
        .unwrap();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for carrier in ["pair", "mismatch-summary", "bom-top", "bom-state"] {
            let bom = carrier.starts_with("bom");
            let encrypted = if bom {
                "tokedex.plain-reasoning.v1:77u/dGhvdWdodA=="
            } else {
                "tokedex.plain-reasoning.v1:dGhvdWdodA=="
            };
            let mut item = json!({"type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant","content":[{"type":"reasoning_text","text":if bom {"thought"} else {"different thought"}}],"summary":[],"encryptedContent":encrypted,"providerState":[{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":encrypted}]});
            if carrier == "bom-top" {
                item.as_object_mut().unwrap().remove("providerState");
            }
            let mut input = vec![
                json!({"type":"message","role":"user","content":"Continue."}),
                item.clone(),
            ];
            if !bom {
                item["id"] = json!("rs_second");
                item["assistantMessageId"] = json!("assistant-second");
                item["providerState"][0]["itemId"] = json!("rs_second");
                if carrier == "mismatch-summary" {
                    item.as_object_mut().unwrap().remove("encryptedContent");
                    item.as_object_mut().unwrap().remove("providerState");
                    item["content"] = json!([]);
                    item["summary"] = json!([{"type":"summary_text","text":"summary"}]);
                }
                input.push(item);
            }
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let observed = decisions.clone();
            let before = replay.0.lock().unwrap().len();
            let result = router.with_options(RequestOptions {
                on_fidelity_decision: Some(Arc::new(move |decision| observed.lock().unwrap().push(decision))),
                ..Default::default()
            }).respond(CanonicalResponseRequest::from_value(json!({"model":group["publicModelId"],"fidelity":policy,"include":["reasoning.encrypted_content"],"input":input})).unwrap()).await;
            if bom && policy == "best_effort" {
                result.unwrap();
                assert_eq!(replay.0.lock().unwrap().len(), before + 1);
                assert_eq!(
                    replay.0.lock().unwrap().last().unwrap()["messages"],
                    json!([{"role":"user","content":"Continue."}])
                );
                let decisions = decisions.lock().unwrap();
                assert_eq!(decisions.len(), 1);
                assert_eq!(
                    json!(decisions[0].degradations[0])["code"],
                    "provider.degradation.openai.foreign_reasoning_state_dropped"
                );
            } else {
                let error = result.unwrap_err();
                // Strict keeps a foreign item, so the codec refuses its encrypted
                // history as it refuses a top-level carrier's.
                let path = "$.input[1].encryptedContent";
                let feature = if bom {
                    "encrypted reasoning history"
                } else {
                    "reasoning encrypted content mismatch"
                };
                assert_eq!(
                    error.to_string(),
                    format!("Canonical mapping is unsupported ({path}: {feature})")
                );
                let Error::Router(error) = error else {
                    panic!("expected router error")
                };
                let RouterError::FidelityError(error) = *error else {
                    panic!("expected fidelity error")
                };
                let mut issue = json!({"path":path,"feature":feature,"fidelity":"unsupported"});
                if bom {
                    issue["reason"] =
                        json!("This route cannot replay encrypted reasoning history.");
                }
                assert_eq!(json!(error.issues), json!([issue]));
                assert!(decisions.lock().unwrap().is_empty());
                assert_eq!(replay.0.lock().unwrap().len(), before);
            }
        }
    }
}

#[tokio::test]
async fn native_responses_signed_state_admission_precedes_fidelity_observation() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["continuationDomainId"] == "openai.responses.conversation"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && !group["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("reasoning.signed-state"))
        })
        .expect("installed native Responses without signed reasoning admission");
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for include in [
            None,
            Some(json!(["reasoning.encrypted_content"])),
            Some(json!(["reasoning.encrypted_content", "unknown"])),
        ] {
            let mut request = json!({"model":group["publicModelId"],"fidelity":policy,"input":[
                {"type":"message","role":"user","content":"Continue."},
                {"type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant","content":[{"type":"reasoning_text","text":"thought"}],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"signature-fixture"}]}
            ]});
            if let Some(include) = include {
                request["include"] = include;
            }
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let observed = decisions.clone();
            let output = router
                .with_options(RequestOptions {
                    on_fidelity_decision: Some(Arc::new(move |decision| {
                        observed.lock().unwrap().push(decision)
                    })),
                    ..Default::default()
                })
                .respond(CanonicalResponseRequest::from_value(request).unwrap())
                .await;
            if policy == "best_effort" {
                output.unwrap();
                let sent = std::mem::take(&mut *replay.0.lock().unwrap());
                assert_eq!(sent.len(), 1);
                assert_eq!(
                    json!(sent[0])["input"],
                    json!([{"type":"message","role":"user","content":"Continue."}])
                );
                assert_drops_foreign_state(&decisions.lock().unwrap());
                continue;
            }
            let error = output.unwrap_err();
            assert_eq!(
                error.to_string(),
                format!(
                    "compiled public group: Group {} does not admit requested behavior reasoning.signed-state",
                    group["groupId"].as_str().unwrap()
                )
            );
            let Error::Gateway(error) = error else {
                panic!("expected compiled admission error")
            };
            assert_eq!(
                error.kind,
                tokedex_engine::GatewayErrorKind::UnsupportedRequest
            );
            assert!(decisions.lock().unwrap().is_empty());
            assert!(replay.0.lock().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn compiled_chat_reasoning_history_matches_declared_omission_and_public_diagnostics() {
    let catalogue = Catalogue::bundled().unwrap();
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
                && group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| {
                        rule["action"] == "omit"
                            && rule["when"]["canonicalPath"] == "$.input"
                            && rule["when"]["semanticFeatureId"]
                                == "operational.foreign-reasoning-replay"
                    })
        })
        .expect("installed Responses-to-Chat foreign replay omission");
    let rule = group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|rule| rule["degradationId"] == "drop-foreign-reasoning-replay")
        .unwrap();
    let deployment = catalogue
        .deployment(group["deploymentIds"][0].as_str().unwrap())
        .unwrap();
    let credential = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "fixture-key".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    let reason = "The item carries another provider's signed reasoning state, which this target cannot read or replay.";
    let loss = json!({"code":rule["resultContract"]["reportCode"],"path":"$.input","feature":"foreign signed reasoning item","action":"omit","source":"reasoning.signed-state","target":"provider_history_without_reasoning","reason":reason});
    let mut unsigned_loss = loss.clone();
    unsigned_loss["feature"] = json!("unsigned reasoning");
    unsigned_loss["source"] = json!("reasoning");
    unsigned_loss["reason"] = json!("This target takes back only reasoning it signed.");
    for carrier in [
        "top", "xai", "openai", "signed", "none", "dual", "visible", "plain", "mismatch",
    ] {
        for policy in ["strict", "best_effort"] {
            for include in [false, true] {
                if carrier == "signed" && include {
                    continue;
                }
                let mut request = json!({"model":group["publicModelId"],"fidelity":policy,"input":[{"type":"message","role":"user","content":"hi"}]});
                if carrier != "none" {
                    let mut item = json!({"type":"reasoning","assistantMessageId":"assistant-fixture","content":[],"summary":[]});
                    match carrier {
                        "top" => item["encryptedContent"] = json!("opaque-fixture"),
                        "xai" => {
                            item["providerState"] = json!([{"type":"xai.reasoning","encryptedContent":"opaque-fixture"}])
                        }
                        "openai" => {
                            item["providerState"] = json!([{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":"opaque-fixture"}])
                        }
                        "signed" => {
                            item["providerState"] = json!([{"type":"anthropic.thinking","signature":"signature-fixture"}])
                        }
                        "dual" | "visible" | "plain" | "mismatch" => {
                            item["id"] = json!("rs_fixture");
                            item["providerState"] =
                                json!([{"type":"openai.reasoning","itemId":"rs_fixture"}]);
                            item["content"] = json!([{"type":"reasoning_text","text":if carrier == "mismatch" { "different thought" } else { "thought" }}]);
                            if carrier != "visible" {
                                let value = if carrier == "dual" {
                                    "opaque-fixture"
                                } else {
                                    "tokedex.plain-reasoning.v1:dGhvdWdodA=="
                                };
                                item["encryptedContent"] = json!(value);
                                item["providerState"][0]["encryptedContent"] = json!(value);
                            }
                        }
                        _ => unreachable!(),
                    }
                    request["input"].as_array_mut().unwrap().push(item);
                }
                if include {
                    request["include"] = json!(["reasoning.encrypted_content"]);
                }
                let decisions = Arc::new(Mutex::new(Vec::new()));
                let observed = decisions.clone();
                let before = replay.0.lock().unwrap().len();
                let result = router
                    .with_options(RequestOptions {
                        on_fidelity_decision: Some(Arc::new(move |decision| {
                            observed.lock().unwrap().push(decision)
                        })),
                        ..Default::default()
                    })
                    .respond(CanonicalResponseRequest::from_value(request).unwrap())
                    .await;
                // Best effort leaves out whatever this route could not send back.
                let unread = policy == "best_effort" && carrier == "top";
                let foreign = unread
                    || matches!(carrier, "xai" | "openai" | "signed" | "dual")
                    || matches!(carrier, "plain" | "mismatch") && !include;
                let mismatch = carrier == "mismatch" && include;
                if foreign && policy == "strict" {
                    // Strict keeps the foreign item, as a Group without the omission
                    // does: the Group refuses signed state it does not bind, and the
                    // codec refuses the state it cannot carry.
                    let error = result.unwrap_err();
                    if carrier == "signed" {
                        assert!(
                            error.to_string().ends_with(
                                "does not admit requested behavior reasoning.signed-state"
                            ),
                            "{error}"
                        );
                    } else {
                        let Error::Router(error) = error else {
                            panic!("expected router error")
                        };
                        let RouterError::FidelityError(error) = *error else {
                            panic!("expected fidelity error")
                        };
                        assert_eq!(
                            json!(error.issues),
                            if matches!(carrier, "xai" | "openai") {
                                json!([{"path":"$.input[1].providerState","feature":"signed reasoning state","fidelity":"unsupported"}])
                            } else {
                                json!([{"path":"$.input[1].encryptedContent","feature":"encrypted reasoning history","fidelity":"unsupported","reason":"This route cannot replay encrypted reasoning history."}])
                            },
                            "{carrier}"
                        );
                    }
                    assert_eq!(replay.0.lock().unwrap().len(), before);
                    assert!(decisions.lock().unwrap().is_empty());
                } else if carrier == "top" && !unread || mismatch {
                    let error = result.unwrap_err();
                    let (path, feature, reason) = if carrier == "top" {
                        (
                            "$.input[1].encryptedContent",
                            "encrypted reasoning history",
                            "This route cannot replay encrypted reasoning history.",
                        )
                    } else if mismatch {
                        (
                            "$.input[1].encryptedContent",
                            "reasoning encrypted content mismatch",
                            "",
                        )
                    } else {
                        unreachable!("only a top-level carrier or a mismatch reaches here")
                    };
                    assert_eq!(
                        error.to_string(),
                        format!("Canonical mapping is unsupported ({path}: {feature})")
                    );
                    eprintln!(
                        "public-diagnostic {}",
                        json!({"carrier":carrier,"policy":policy,"include":include,"display":error.to_string()})
                    );
                    let Error::Router(error) = error else {
                        panic!("expected router error")
                    };
                    let RouterError::FidelityError(error) = *error else {
                        panic!("expected fidelity error")
                    };
                    let mut issue = json!({"path":path,"feature":feature,"fidelity":"unsupported","reason":reason});
                    if mismatch {
                        issue.as_object_mut().unwrap().remove("reason");
                    }
                    assert_eq!(json!(error.phase), "request");
                    assert_eq!(json!(error.issues), json!([issue]));
                    assert_eq!(replay.0.lock().unwrap().len(), before);
                    assert!(decisions.lock().unwrap().is_empty());
                } else {
                    result.unwrap();
                    let decisions = decisions.lock().unwrap();
                    assert_eq!(decisions.len(), 1);
                    let decision = json!(decisions[0]);
                    assert_eq!(decision["policy"], policy);
                    assert_eq!(
                        decision["fidelity"],
                        if foreign { "lossy_transform" } else { "native" }
                    );
                    assert_eq!(
                        decision["degradations"],
                        if unread {
                            json!([unsigned_loss])
                        } else if foreign {
                            json!([loss])
                        } else {
                            json!([])
                        }
                    );
                    let issues = decision.get("issues").cloned().unwrap_or(json!([]));
                    assert_eq!(
                        issues,
                        if include {
                            json!([{"code":"provider.openai_compatible.reasoning_not_encrypted","path":"$.include","feature":"encrypted reasoning request","fidelity":"native","reason":"This route returns no encrypted reasoning item."}])
                        } else {
                            json!([])
                        }
                    );
                    let requests = replay.0.lock().unwrap();
                    assert_eq!(requests.len(), before + 1);
                    assert_eq!(
                        requests.last().unwrap()["messages"],
                        if carrier == "visible" || carrier == "plain" && include {
                            json!([{"role":"user","content":"hi"},{"role":"assistant","content":null,"reasoning_content":"thought"}])
                        } else {
                            json!([{"role":"user","content":"hi"}])
                        }
                    );
                    assert!(
                        !requests
                            .last()
                            .unwrap()
                            .to_string()
                            .contains("opaque-fixture")
                    );
                    assert!(
                        !requests
                            .last()
                            .unwrap()
                            .to_string()
                            .contains("signature-fixture")
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn compiled_replay_diagnostics_preserve_projection_and_analysis_phase_order() {
    let catalogue = Catalogue::bundled().unwrap();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    for policy in ["strict", "best_effort"] {
        for case in [
            "filtered-forward",
            "filtered-reverse",
            "metadata-forward",
            "metadata-reverse",
            "input-string",
            "input-message-array",
            "instruction-array",
            "independent-obfuscation",
            "independent-combined",
            "messages-input-string",
            "messages-instruction-array",
            "messages-independent",
            "background",
        ] {
            let metadata = case.starts_with("metadata");
            let messages = case.starts_with("messages");
            let dialect = if metadata {
                "openai.responses"
            } else if messages {
                "anthropic.messages"
            } else {
                "openai.chat-completions"
            };
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["clientDialectId"] == "openai.responses"
                        && group["operations"][0]["providerDialectId"] == dialect
                        && group["deploymentIds"].as_array().unwrap().len() == 1
                        // An Azure address needs the caller's own resource name.
                        && !group["deploymentIds"][0].as_str().unwrap().starts_with("azure-")
                        && (!metadata
                            || group["operations"][0]["continuationDomainId"]
                                == "xai.responses.conversation")
                        && (dialect != "openai.chat-completions"
                            || group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|rule| {
                                    rule["degradationId"] == "drop-foreign-reasoning-replay"
                                }))
                })
                .unwrap();
            let plain = "tokedex.plain-reasoning.v1:dGhvdWdodA==";
            let mut item = json!({"type":"reasoning","id":"rs_fixture","assistantMessageId":"assistant","content":[{"type":"reasoning_text","text":"different thought"}],"summary":[],"encryptedContent":plain,"providerState":[{"type":"openai.reasoning","itemId":"rs_fixture","encryptedContent":plain}]});
            let mut issue = json!({"path":"$.input[1].encryptedContent","feature":"reasoning encrypted content mismatch","fidelity":"unsupported"});
            if metadata || case.starts_with("filtered") {
                item["content"] = json!([]);
                item["encryptedContent"] = json!("opaque-fixture");
                item.as_object_mut().unwrap().remove("providerState");
                if metadata {
                    item["id"] = json!("rs_xai_fixture");
                    item["providerState"] =
                        json!([{"type":"xai.reasoning","encryptedContent":"opaque-fixture"}]);
                } else {
                    issue["feature"] = json!("encrypted reasoning history");
                    issue["reason"] =
                        json!("This route cannot replay encrypted reasoning history.");
                }
            } else if messages {
                item.as_object_mut().unwrap().remove("encryptedContent");
                item.as_object_mut().unwrap().remove("providerState");
                item["content"] = json!([]);
                item["summary"] = json!([{"type":"summary_text","text":"summary"}]);
                issue = json!({"code":"provider.fidelity.anthropic.reasoning_summary_replay","path":"$.input[1].summary","relatedPaths":["$.input[1].id"],"feature":"OpenAI reasoning-summary replay","fidelity":"unsupported","reason":"Anthropic cannot replay an OpenAI Responses reasoning-summary item as native history."});
            }
            let mut request = json!({"model":group["publicModelId"],"fidelity":policy,"input":[{"type":"message","role":"user","content":"Continue."},item],"include":["reasoning.encrypted_content"]});
            if metadata || case.starts_with("filtered") {
                let foreign = json!({"type":"reasoning","id":"rs_foreign","assistantMessageId":"assistant-foreign","content":[],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"signature-fixture"}]});
                request["input"] = json!([
                    request["input"][0],
                    if case.ends_with("forward") {
                        &foreign
                    } else {
                        &item
                    },
                    if case.ends_with("forward") {
                        &item
                    } else {
                        &foreign
                    }
                ]);
            }
            if case == "background" {
                request["background"] = json!(true);
            }
            if case.ends_with("input-string") {
                request["instructions"] = json!("Be concise.");
                if messages {
                    issue["path"] = json!("$.input[2].summary");
                    issue["relatedPaths"] = json!(["$.input[2].id"]);
                }
            } else if case == "input-message-array" {
                request["instructions"] =
                    json!([{"type":"message","role":"developer","content":"Be concise."}]);
            } else if case.ends_with("instruction-array") {
                request["instructions"] =
                    json!([request["input"].as_array_mut().unwrap().pop().unwrap()]);
                let base = if messages {
                    "$.input[0]"
                } else {
                    "$.instructions[0]"
                };
                issue["path"] = json!(issue["path"].as_str().unwrap().replace("$.input[1]", base));
                if issue.get("relatedPaths").is_some() {
                    issue["relatedPaths"] = json!([format!("{base}.id")]);
                }
            }
            let mut expected = vec![issue];
            if case.starts_with("independent") || case == "messages-independent" {
                request["streamOptions"] = json!({"includeObfuscation":true});
                let stream_issue = json!({"path":"$.streamOptions.includeObfuscation","feature":"stream obfuscation","fidelity":"unsupported"});
                if messages {
                    expected.insert(0, stream_issue);
                } else {
                    expected.push(stream_issue);
                }
                if case.ends_with("combined") {
                    request["streamOptions"]["includeUsage"] = json!(false);
                    expected.push(json!({"path":"$.streamOptions.includeUsage","feature":"usage stream option on non-stream request","fidelity":"unsupported"}));
                }
            }
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let observed = decisions.clone();
            let before = replay.0.lock().unwrap().len();
            let result = router
                .with_options(RequestOptions {
                    on_fidelity_decision: Some(Arc::new(move |decision| {
                        observed.lock().unwrap().push(decision)
                    })),
                    ..Default::default()
                })
                .respond(CanonicalResponseRequest::from_value(request).unwrap())
                .await;
            if policy == "best_effort" && !metadata && case != "background" {
                // Reasoning the target cannot read is left out, so only the settings beside it
                // are left to refuse. An envelope that contradicts its text is still refused, and so
                // is reasoning a caller put in the instructions.
                expected.retain(|issue| {
                    case.ends_with("instruction-array")
                        || issue["feature"] != "encrypted reasoning history"
                            && issue["feature"] != "OpenAI reasoning-summary replay"
                });
                if expected.is_empty() {
                    result.unwrap_or_else(|error| panic!("{case}: {error}"));
                    assert_eq!(decisions.lock().unwrap().len(), 1, "{case}");
                    let sent = replay.0.lock().unwrap().last().unwrap().to_string();
                    for left_out in ["thought", "summary", "fixture\""] {
                        assert!(!sent.contains(left_out), "{case}: {sent}");
                    }
                    continue;
                }
            }
            let error = result.unwrap_err();
            if case == "background" {
                assert_eq!(
                    error.to_string(),
                    "background execution is not implemented by this release"
                );
                let Error::Gateway(error) = error else {
                    panic!("expected background refusal")
                };
                assert_eq!(error.kind, tokedex_engine::GatewayErrorKind::BadRequest);
                assert_eq!(error.code.as_deref(), Some("BadRequest"));
            } else if case.starts_with("filtered") && policy == "strict" {
                // Strict keeps the foreign item a filtered case puts first or last, so
                // the Group refuses the capability it lacks before the codec runs.
                assert!(
                    error
                        .to_string()
                        .ends_with("does not admit requested behavior reasoning.signed-state"),
                    "{case}/{policy}: {error}"
                );
                let Error::Gateway(error) = error else {
                    panic!("expected compiled admission refusal")
                };
                assert_eq!(
                    error.kind,
                    tokedex_engine::GatewayErrorKind::UnsupportedRequest
                );
            } else if metadata {
                assert_eq!(
                    error.to_string(),
                    "compiled public group: Group request has incoherent provider continuation metadata"
                );
                let Error::Gateway(error) = error else {
                    panic!("expected compiled admission refusal")
                };
                assert_eq!(
                    error.kind,
                    tokedex_engine::GatewayErrorKind::UnsupportedRequest
                );
                assert!(error.code.is_none());
            } else {
                let description = expected
                    .iter()
                    .map(|issue| {
                        format!(
                            "{}: {}",
                            issue["path"].as_str().unwrap(),
                            issue["feature"].as_str().unwrap()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                assert_eq!(
                    error.to_string(),
                    format!("Canonical mapping is unsupported ({description})"),
                    "{case}/{policy}"
                );
                let Error::Router(error) = error else {
                    panic!("expected router refusal")
                };
                let RouterError::FidelityError(error) = *error else {
                    panic!("expected fidelity refusal")
                };
                assert_eq!(json!(error.phase), "request");
                assert_eq!(json!(error.issues), json!(expected), "{case}/{policy}");
            }
            assert!(decisions.lock().unwrap().is_empty());
            assert_eq!(replay.0.lock().unwrap().len(), before);
        }
    }
}
