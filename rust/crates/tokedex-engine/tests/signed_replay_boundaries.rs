//! Public compiled replay preserves native custody and refuses before admission.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
mod common;
use common::FixtureEngine as Router;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = if request.url.ends_with("/messages") {
            json!({"id":"fixture","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else if request.url.contains(":generateContent") {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}]})
        } else if request.url.ends_with("/responses") {
            json!({"id":"fixture","status":"completed","output":[]})
        } else {
            json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

#[tokio::test]
async fn public_instruction_state_admission() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut mismatches = Vec::new();
    for policy in ["strict", "best_effort"] {
        for (dialect, state, capability) in [
            (
                "openai.chat-completions",
                json!({"type":"function_call","assistantMessageId":"a","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}","providerState":[{"type":"google.thought_signature","signature":"U0lHLUZJWFRVUkU=","encoding":"base64"}]}),
                "continuation.signed-tool-state",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"SIG-FIXTURE"}]}),
                "reasoning.signed-state",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[{"type":"reasoning_text","text":"t"}],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"SIG-FIXTURE"}]}),
                "reasoning.signed-state",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":"REDACTED-FIXTURE"}]}),
                "reasoning.redacted-state",
            ),
            (
                "openai.chat-completions",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[],"encryptedContent":"OPAQUE-FIXTURE"}),
                "continuation.provider-state",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[],"encryptedContent":"OPAQUE-FIXTURE","providerState":[{"type":"anthropic.thinking","signature":"SIG-FIXTURE"}]}),
                "incoherent provider continuation metadata",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[],"encryptedContent":"OPAQUE-FIXTURE","providerState":[{"type":"anthropic.redacted_thinking","data":"REDACTED-FIXTURE"}]}),
                "incoherent provider continuation metadata",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[{"type":"summary_text","text":"summary"}],"encryptedContent":"OPAQUE-FIXTURE","providerState":[{"type":"anthropic.thinking","signature":"SIG-FIXTURE"}]}),
                "incoherent provider continuation metadata",
            ),
            (
                "google.generate-content",
                json!({"type":"reasoning","assistantMessageId":"a","content":[],"summary":[{"type":"summary_text","text":"summary"}],"encryptedContent":"OPAQUE-FIXTURE","providerState":[{"type":"anthropic.redacted_thinking","data":"REDACTED-FIXTURE"}]}),
                "incoherent provider continuation metadata",
            ),
        ] {
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == "openai.responses"
                        && group["operations"][0]["providerDialectId"] == dialect
                        && group["deploymentIds"].as_array().unwrap().len() == 1
                        // Every case continues a tool call, so the route must
                        // admit the round trip: only the state under test refuses.
                        && ["conversation.history", "tools.function-roundtrip"].iter().all(
                            |capability| {
                                group["capabilities"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .any(|entry| entry == capability)
                            },
                        )
                        && group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|rule| rule["degradationId"] == "drop-foreign-reasoning-replay")
                })
                .unwrap();
            let sent = Arc::new(Recorded::default());
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let observed = decisions.clone();
            let router = Router::new(RouterOptions {
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                })),
                transport: Some(sent.clone()),
                ..Default::default()
            })
            .unwrap();
            let call = json!({"type":"function_call","assistantMessageId":"a","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}"});
            let encrypted_chat =
                dialect == "openai.chat-completions" && state["encryptedContent"].is_string();
            let incoherent = capability == "incoherent provider continuation metadata";
            let mut instructions = vec![
                json!({"type":"message","role":"user","content":"Continue."}),
                state,
            ];
            if dialect == "google.generate-content" && !incoherent {
                instructions.push(call);
            }
            if !incoherent && !encrypted_chat {
                instructions.push(
                    json!({"type":"function_call_output","callId":"call-fixture","output":"ok"}),
                );
            }
            let mut request = json!({"model":group["publicModelId"],"fidelity":policy,"instructions":instructions,"input":[{"type":"message","role":"user","content":"Again."}]});
            if !incoherent && !encrypted_chat {
                request["tools"] = json!([{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]);
            }
            let output = router
                .with_options(RequestOptions {
                    on_fidelity_decision: Some(Arc::new(move |decision| {
                        observed.lock().unwrap().push(decision)
                    })),
                    ..Default::default()
                })
                .respond(CanonicalResponseRequest::from_value(request).unwrap())
                .await;
            eprintln!(
                "{}",
                json!({"dialect":dialect,"policy":policy,"capability":capability,"instructions":instructions,"error":output.as_ref().err().map(ToString::to_string),"sent":*sent.0.lock().unwrap(),"decisions":*decisions.lock().unwrap()})
            );
            // At best effort the call keeps its name and output, without the
            // signature another provider made.
            if capability == "continuation.signed-tool-state" && policy == "best_effort" {
                assert!(output.is_ok(), "{output:?}");
                let wire = json!(*sent.0.lock().unwrap()).to_string();
                assert!(!wire.contains("U0lHLUZJWFRVUkU=") && wire.contains("call-fixture"));
                let features: Vec<_> = decisions
                    .lock()
                    .unwrap()
                    .iter()
                    .flat_map(|decision| {
                        decision
                            .degradations
                            .iter()
                            .map(|loss| loss.feature.clone())
                    })
                    .collect();
                assert_eq!(features, ["foreign signed tool call"]);
                continue;
            }
            let Some(error) = output.err() else {
                mismatches.push(format!("{dialect}/{policy}/{capability}: dispatched"));
                continue;
            };
            if incoherent {
                assert_eq!(
                    error.to_string(),
                    "compiled public group: Group request has incoherent provider continuation metadata"
                );
                assert!(
                    matches!(error, Error::Gateway(ref error) if error.kind == GatewayErrorKind::UnsupportedRequest && error.code.is_none())
                );
                assert!(sent.0.lock().unwrap().is_empty());
                assert!(decisions.lock().unwrap().is_empty());
                continue;
            }
            if encrypted_chat {
                let Error::Router(error) = error else {
                    panic!("expected indexed encrypted history refusal");
                };
                let RouterError::FidelityError(error) = *error else {
                    panic!("expected fidelity refusal");
                };
                assert_eq!(json!(error.phase), "request");
                assert_eq!(
                    json!(error.issues),
                    json!([{
                        "path":"$.instructions[1].encryptedContent",
                        "feature":"encrypted reasoning history", "fidelity":"unsupported",
                        "reason":"This route cannot replay encrypted reasoning history."
                    }])
                );
                assert!(sent.0.lock().unwrap().is_empty());
                assert!(decisions.lock().unwrap().is_empty());
                continue;
            }
            if !matches!(error, Error::Gateway(ref error) if error.kind == GatewayErrorKind::UnsupportedRequest && error.code.is_none())
            {
                mismatches.push(format!("{dialect}/{policy}/{capability}: {error}"));
                continue;
            }
            assert_eq!(
                error.to_string(),
                format!(
                    "compiled public group: Group {} does not admit requested behavior {capability}",
                    group["groupId"].as_str().unwrap()
                )
            );
            assert!(
                matches!(error, Error::Gateway(ref error) if error.kind == GatewayErrorKind::UnsupportedRequest && error.code.is_none())
            );
            assert!(sent.0.lock().unwrap().is_empty());
            assert!(decisions.lock().unwrap().is_empty());
        }
    }
    assert!(mismatches.is_empty(), "{mismatches:?}");
}

fn anthropic_replay_group(group: &serde_json::Value) -> bool {
    group["operations"][0]["continuationDomainId"] == "anthropic.messages.conversation"
        && group["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("reasoning.redacted-state"))
}

fn strict_responses_group(catalogue: &Catalogue, group: &serde_json::Value) -> bool {
    // The signed-call refusal needs a strict-only Group reachable with the fixture key alone.
    group["operations"][0]["fidelityAdmission"]["requestModes"] == json!(["strict"])
        && group["deploymentIds"][0]
            .as_str()
            .and_then(|id| catalogue.deployment(id))
            .is_some_and(|deployment| deployment["slotResolverRefs"].is_null())
}

#[tokio::test]
async fn public_signed_replay_boundaries() {
    let catalogue = Catalogue::bundled().unwrap();
    for policy in ["strict", "best_effort"] {
        for case in [
            "foreign",
            "foreign-part",
            "foreign-openai",
            "openai-foreign",
            "two-parts",
            "redacted-content",
            "groups-distinct",
            "groups-same",
            "include",
            "result-first",
            "result-named",
            "signed-call-chat",
            "signed-call-responses",
            "signed-call-messages",
            "xai-top",
            "xai-compaction",
            "xai-own",
            "xai-bare-chat",
            "xai-reference-google",
        ] {
            let dialect = match case {
                "include" | "result-first" | "result-named" | "xai-reference-google" => {
                    "google.generate-content"
                }
                "signed-call-chat" | "xai-bare-chat" => "openai.chat-completions",
                "signed-call-responses" | "xai-top" | "xai-compaction" | "xai-own" => {
                    "openai.responses"
                }
                _ => "anthropic.messages",
            };
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|group| {
                    group["enabled"] == true
                        && group["addressable"] != false
                        && group["clientDialectId"] == "openai.responses"
                        && group["operations"][0]["providerDialectId"] == dialect
                        // The Messages examples replay Anthropic-owned signed and redacted state.
                        && (dialect != "anthropic.messages" || anthropic_replay_group(group))
                        && group["deploymentIds"].as_array().unwrap().len() == 1
                        && group["capabilities"]
                            .as_array()
                            .unwrap()
                            .contains(&json!("conversation.history"))
                        // A signed call continues a tool turn, so only the
                        // signature may refuse.
                        && (!case.starts_with("signed-call")
                            || group["capabilities"]
                                .as_array()
                                .unwrap()
                                .contains(&json!("tools.function-roundtrip")))
                        && (case != "signed-call-responses"
                            || strict_responses_group(catalogue, group))
                        // An xAI Responses case replays xAI's own encrypted
                        // reasoning, so the target must both speak xAI's
                        // continuation domain and admit provider-state
                        // continuation. Without the second clause the first
                        // matching Group drifts to whichever xAI Responses
                        // Group the catalogue lists first, and a Group that
                        // does not admit continuation.provider-state refuses
                        // the request before the fidelity decision these cases
                        // are about.
                        && (!case.starts_with("xai-")
                            || dialect != "openai.responses"
                            || (group["operations"][0]["continuationDomainId"]
                                == "xai.responses.conversation"
                                && group["capabilities"]
                                    .as_array()
                                    .unwrap()
                                    .contains(&json!("continuation.provider-state"))))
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
            let mut own = json!({"type":"reasoning","id":"rs_own","assistantMessageId":"assistant-own","content":[{"type":"reasoning_text","text":"thought"}],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"signature-fixture"}]});
            let mut foreign = own.clone();
            foreign["providerState"][0]["type"] = json!("minimax.thinking");
            let other = json!({"type":"reasoning","assistantMessageId":"assistant-other","content":[],"summary":[],"providerState":[{"type":"openai.reasoning","itemId":"rs_other"}]});
            let call = json!({"type":"function_call","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}","assistantMessageId":"assistant-call","providerState":[{"type":"google.thought_signature","signature":"c2ln","encoding":"base64"}]});
            let mut result =
                json!({"type":"function_call_output","callId":"call-fixture","output":"ok"});
            let mut expected = None;
            let items = match case {
                "foreign" | "foreign-part" | "foreign-openai" | "openai-foreign" => {
                    if case == "foreign-part" {
                        foreign["content"][0]["providerState"] = call["providerState"].clone();
                    }
                    // An explicit best effort takes the Group's permission-only drop.
                    expected = (policy == "strict").then(|| if case == "openai-foreign" {
                        json!([{"code":"provider.fidelity.anthropic.encrypted_reasoning_replay","path":"$.input[1].providerState","relatedPaths":["$.input[1].id"],"feature":"OpenAI encrypted reasoning or compaction replay state","fidelity":"unsupported","reason":"Anthropic cannot interpret or replay OpenAI encrypted reasoning or compaction state."}])
                    } else {
                        json!([{"path":"$.input[1].providerState","feature":"foreign signed reasoning state","fidelity":"unsupported"}])
                    });
                    match case {
                        "foreign-openai" => vec![foreign, other],
                        "openai-foreign" => vec![other, foreign],
                        _ => vec![foreign],
                    }
                }
                "two-parts" => {
                    own["content"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"type":"reasoning_text","text":"second"}));
                    expected = Some(
                        json!([{"path":"$.input[1].content","feature":"signed Anthropic thinking block shape","fidelity":"unsupported"}]),
                    );
                    vec![own]
                }
                "redacted-content" => {
                    own["providerState"] =
                        json!([{"type":"anthropic.redacted_thinking","data":"redacted-fixture"}]);
                    expected = Some(
                        json!([{"path":"$.input[1].content","feature":"redacted Anthropic thinking with ordinary content","fidelity":"unsupported"}]),
                    );
                    vec![own]
                }
                "groups-distinct" | "groups-same" => vec![
                    own,
                    json!({"type":"reasoning","assistantMessageId":if case == "groups-same" {"assistant-own"} else {"assistant-redacted"},"content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":"redacted-fixture"}]}),
                ],
                "signed-call-chat" | "signed-call-responses" | "signed-call-messages" => {
                    vec![call, result]
                }
                "result-first" | "result-named" => {
                    if case == "result-named" {
                        result["name"] = json!("explicit-name");
                    } else {
                        expected = Some(
                            json!([{"path":"$.input[1]","feature":"unresolved function result name","fidelity":"unsupported"}]),
                        );
                    }
                    vec![result, call]
                }
                "xai-top" | "xai-compaction" | "xai-own" => {
                    if case != "xai-own" && policy == "strict" {
                        expected = Some(
                            json!([{"code":"provider.degradation.openai.foreign_reasoning_state_dropped","path":"$.input","feature":"another provider's encrypted reasoning or compaction state","fidelity":"unsupported","reason":"xAI can read only its own encrypted reasoning, so best-effort routing omits another provider's state."}]),
                        );
                    }
                    vec![match case {
                        "xai-compaction" => {
                            json!({"type":"compaction","assistantMessageId":"assistant-compaction","encryptedContent":"opaque-fixture"})
                        }
                        "xai-own" => {
                            json!({"type":"reasoning","assistantMessageId":"assistant-xai","content":[],"summary":[],"providerState":[{"type":"xai.reasoning","encryptedContent":"native-cipher"}]})
                        }
                        _ => {
                            json!({"type":"reasoning","assistantMessageId":"assistant-xai","content":[],"summary":[],"encryptedContent":"opaque-fixture"})
                        }
                    }]
                }
                "xai-bare-chat" | "xai-reference-google" => {
                    // Strict keeps the item, so the codec names what the target cannot read.
                    if policy == "strict" {
                        expected = Some(if case == "xai-bare-chat" {
                            json!([{"path":"$.input[1]","feature":"item_reference","fidelity":"unsupported","reason":"Chat has no exact item representation"}])
                        } else {
                            json!([{"code":"provider.fidelity.google.encrypted_reasoning_replay","path":"$.input[1].providerState","relatedPaths":["$.input[1].id"],"feature":"OpenAI encrypted reasoning or compaction replay state","fidelity":"unsupported","reason":"Gemini cannot interpret or replay OpenAI encrypted reasoning or compaction state."}])
                        });
                    }
                    vec![if case == "xai-bare-chat" {
                        json!({"type":"item_reference","id":"rs_xai_fixture"})
                    } else {
                        json!({"type":"reasoning","assistantMessageId":"assistant-xai","content":[{"type":"reasoning_text","text":"foreign thought"}],"summary":[],"providerState":[{"type":"openai.reasoning","itemId":"rs_xai_fixture"}]})
                    }]
                }
                _ => vec![],
            };
            let mut input = vec![json!({"type":"message","role":"user","content":"Continue."})];
            input.extend(items);
            let mut request =
                json!({"model":group["publicModelId"],"fidelity":policy,"input":input});
            if case == "include" {
                request["include"] = json!(["reasoning.encrypted_content"]);
            }
            if case.starts_with("signed-call") || case.starts_with("result-") {
                request["tools"] = json!([{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]);
            }
            let sent = Arc::new(Recorded::default());
            let router = Router::new(RouterOptions {
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                })),
                transport: Some(sent.clone()),
                ..Default::default()
            })
            .unwrap();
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
            if let Some(expected) = expected {
                let error = output.unwrap_err();
                let description = expected
                    .as_array()
                    .unwrap()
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
                assert_eq!(json!(error.issues), expected, "{case}/{policy}");
                assert!(sent.0.lock().unwrap().is_empty());
                // The Chat codec reports its analysis before encoding refuses an
                // item reference, so that one refusal follows a reported decision.
                if case != "xai-bare-chat" {
                    assert!(decisions.lock().unwrap().is_empty(), "{case}/{policy}");
                }
            } else if case.starts_with("signed-call")
                && policy == "best_effort"
                && dialect != "openai.responses"
            {
                // A target outside Google's domains drops the signature when the
                // caller permits it; an OpenAI Responses Group serves strict only.
                output.unwrap();
                let wire = json!(*sent.0.lock().unwrap()).to_string();
                assert!(
                    !wire.contains("c2ln") && wire.contains("call-fixture"),
                    "{case}"
                );
                let features: Vec<_> = decisions
                    .lock()
                    .unwrap()
                    .iter()
                    .flat_map(|decision| {
                        decision
                            .degradations
                            .iter()
                            .map(|loss| loss.feature.clone())
                    })
                    .collect();
                assert_eq!(features, ["foreign signed tool call"], "{case}");
            } else if case.starts_with("signed-call") {
                let error = output.unwrap_err();
                assert_eq!(
                    error.to_string(),
                    format!(
                        "compiled public group: Group {} does not admit requested behavior continuation.signed-tool-state",
                        group["groupId"].as_str().unwrap()
                    )
                );
                let Error::Gateway(error) = error else {
                    panic!("expected behavior refusal")
                };
                assert_eq!(error.kind, GatewayErrorKind::UnsupportedRequest);
                assert_eq!(error.code, None);
                assert!(sent.0.lock().unwrap().is_empty());
                assert!(decisions.lock().unwrap().is_empty());
            } else {
                output.unwrap();
                let sent = sent.0.lock().unwrap();
                let decisions = decisions.lock().unwrap();
                assert_eq!(sent.len(), 1, "{case}/{policy}");
                assert_eq!(decisions.len(), 1, "{case}/{policy}");
                let decision = json!(decisions[0]);
                match case {
                    "groups-distinct" | "groups-same" => {
                        let blocks = [
                            json!({"type":"thinking","thinking":"thought","signature":"signature-fixture"}),
                            json!({"type":"redacted_thinking","data":"redacted-fixture"}),
                        ];
                        let messages = if case == "groups-same" {
                            vec![json!({"role":"assistant","content":blocks})]
                        } else {
                            blocks
                                .into_iter()
                                .map(|block| json!({"role":"assistant","content":[block]}))
                                .collect()
                        };
                        assert_eq!(&sent[0]["messages"].as_array().unwrap()[1..], &messages);
                    }
                    "include" => {
                        assert_eq!(decision["fidelity"], "native");
                        assert_eq!(
                            decision["issues"],
                            json!([{"code":"provider.google.reasoning_state_in_thought_signatures","path":"$.include","feature":"encrypted reasoning request","fidelity":"native","reason":"Gemini returns no encrypted reasoning item; its reasoning state travels as thought signatures, which the response and the continuation ledger keep. A thought with no state of its own carries the empty no-replay-state marker, so a stateless client can pass it back."}])
                        );
                    }
                    "result-named" => assert_eq!(
                        sent[0]["contents"][0]["parts"][1]["functionResponse"]["name"],
                        "explicit-name"
                    ),
                    "foreign" | "foreign-part" | "foreign-openai" | "openai-foreign" => {
                        assert_eq!(
                            decision["degradations"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|loss| loss["code"].clone())
                                .collect::<Vec<_>>(),
                            vec![json!(
                                "provider.degradation.anthropic.foreign_reasoning_state_dropped"
                            )]
                        );
                        assert!(!json!(*sent).to_string().contains("signature-fixture"));
                    }
                    "xai-own" => {
                        assert_eq!(sent[0]["input"][1]["encrypted_content"], "native-cipher");
                        assert_eq!(decision["fidelity"], "native");
                    }
                    _ => {
                        assert_eq!(decision["fidelity"], "lossy_transform");
                        assert_eq!(decision["degradations"].as_array().unwrap().len(), 1);
                        assert_eq!(decision["degradations"][0]["path"], "$.input");
                        assert!(
                            decision["degradations"][0]["code"]
                                .as_str()
                                .unwrap()
                                .ends_with("foreign_reasoning_state_dropped")
                        );
                        for token in ["opaque-fixture", "rs_xai_fixture", "foreign thought"] {
                            assert!(!json!(*sent).to_string().contains(token));
                        }
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn public_messages_groups_span_instructions_and_input() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && anthropic_replay_group(group)
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("conversation.history"))
        })
        .unwrap();
    let a = json!({"type":"reasoning","id":"rs_instruction_a","assistantMessageId":"assistant-a","content":[{"type":"reasoning_text","text":"own A"}],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"SIG-A"}]});
    let b = json!({"type":"reasoning","id":"rs_redacted_b","assistantMessageId":"assistant-b","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":"REDACTED-B"}]});
    let mut tail = a.clone();
    tail["id"] = json!("rs_input_a");
    tail["content"] = json!([{"type":"reasoning_text","text":"own A tail"}]);
    tail["providerState"] = json!([{"type":"anthropic.thinking","signature":"SIG-A-TAIL"}]);
    let user = json!({"type":"message","role":"user","content":"Continue."});
    for policy in ["strict", "best_effort"] {
        for case in [
            "reopen",
            "adjacent",
            "distinct",
            "closed-user",
            "prefix-pair",
            "closed-prefix",
        ] {
            let (instructions, input) = match case {
                "reopen" => (json!([a]), json!([user, b, tail])),
                "adjacent" => (json!([a]), json!([tail])),
                "distinct" => (json!([a]), json!([user, b])),
                "closed-user" => (json!([a]), json!([user, tail])),
                "prefix-pair" => (json!([a, tail]), json!([user, b])),
                _ => (json!([a, b]), json!([user, tail])),
            };
            let sent = Arc::new(Recorded::default());
            let router = Router::new(RouterOptions {
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                })),
                transport: Some(sent.clone()),
                ..Default::default()
            })
            .unwrap();
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let observed = decisions.clone();
            let output = router.with_options(RequestOptions { on_fidelity_decision: Some(Arc::new(move |decision| observed.lock().unwrap().push(decision))), ..Default::default() }).respond(CanonicalResponseRequest::from_value(json!({"model":group["publicModelId"],"fidelity":policy,"instructions":instructions,"input":input})).unwrap()).await;
            if matches!(case, "reopen" | "closed-user" | "closed-prefix") {
                let error = output.unwrap_err();
                assert_eq!(
                    error.to_string(),
                    "Canonical mapping is unsupported ($.input: split assistantMessageId group)",
                    "{case}/{policy}"
                );
                let Error::Router(error) = error else {
                    panic!("expected router refusal")
                };
                let RouterError::FidelityError(error) = *error else {
                    panic!("expected fidelity refusal")
                };
                assert_eq!(json!(error.phase), "request");
                assert_eq!(
                    json!(error.issues),
                    json!([{"path":"$.input","feature":"split assistantMessageId group","fidelity":"unsupported"}])
                );
                assert!(sent.0.lock().unwrap().is_empty());
                assert!(decisions.lock().unwrap().is_empty());
            } else {
                output.unwrap();
                let sent = sent.0.lock().unwrap();
                let decisions = decisions.lock().unwrap();
                assert_eq!(sent.len(), 1);
                assert_eq!(decisions.len(), 1);
                assert_eq!(json!(decisions[0])["fidelity"], "native");
                let first = json!({"type":"thinking","thinking":"own A","signature":"SIG-A"});
                let last =
                    json!({"type":"thinking","thinking":"own A tail","signature":"SIG-A-TAIL"});
                let mut expected = vec![json!({"role":"assistant","content":[first]})];
                if matches!(case, "adjacent" | "prefix-pair") {
                    expected[0]["content"].as_array_mut().unwrap().push(last);
                }
                if case != "adjacent" {
                    expected.extend([json!({"role":"user","content":[{"type":"text","text":"Continue."}]}), json!({"role":"assistant","content":[{"type":"redacted_thinking","data":"REDACTED-B"}]})]);
                }
                assert_eq!(sent[0]["messages"], json!(expected));
            }
        }
    }
}
