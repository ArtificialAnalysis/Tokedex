//! Reviewed ModelGroups select and disclose the effort their score measured.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::NativeRequestAssociation;
use tokedex_core::ir::issue_native_request_preservation_marker;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_engine::CallOptions as RequestOptions;

use tokedex_catalogue::Catalogue;

struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body.clone());
        let body = if request.body.get("max_tokens").is_some() {
            json!({"id":"fixture-native","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}})
        } else if request.body.get("messages").is_some() {
            json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        } else {
            json!({"id":"fixture-native","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
        };
        let wire = if request.body["stream"] == true {
            format!(
                "data: {}\n\n",
                json!({"type":"response.completed","response":body})
            )
        } else {
            body.to_string()
        };
        Ok(HttpResponse::bytes(200, wire))
    }
}

// Authority can narrow reviewed policy, but cannot invent scores. The pure
// strategy tests use invented scores; this integration test derives its witness
// from installed measured metadata and domains without hard-coded model IDs.
fn witness() -> (Value, String, String, String, String) {
    let (mut authority, model, best, lower, contract) = unnarrowed_witness();
    common::narrow_authority(&mut authority, &[&model]);
    (authority, model, best, lower, contract)
}

/// As `witness`, with every other installed Group and ModelGroup retained and
/// no seal: a test that restores the witness's other members narrows it itself.
fn unnarrowed_witness() -> (Value, String, String, String, String) {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = common::model_group_fixture(catalogue);
    let model_group = compiled["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["strategySource"] == "reviewed"
                && group
                    .pointer("/modelGroupStrategy/facts/intelligence/metric")
                    .is_some()
        })
        .unwrap();
    let candidates = model_group["clientDialects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|dialect| dialect["clientDialectId"] == "openai.responses")
        .unwrap()["candidates"]
        .as_array()
        .unwrap();
    let domains = catalogue.registries()["behaviorContract"]["parameterDomains"]
        .as_array()
        .unwrap();
    let (candidate, group, best, lower) = candidates
        .iter()
        .find_map(|candidate| {
            let group = compiled["deploymentGroups"]
                .as_array()?
                .iter()
                .find(|group| group["groupId"] == candidate["groupId"])?;
            if group["operations"][0]["providerDialectId"] != "openai.responses" {
                return None;
            }
            let domain = group["operations"][0]["effectiveBehaviorBindings"]
                .as_array()?
                .iter()
                .flat_map(|binding| {
                    binding["parameterBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .find(|binding| binding["parameterId"] == "reasoning.effort")?;
            let accepted = domains
                .iter()
                .find(|entry| entry["parameterDomainId"] == domain["parameterDomainId"])?["domain"]
                ["values"]
                .as_array()?;
            let variants = catalogue.runtime()["modelMetadata"]["models"]
                .as_array()?
                .iter()
                .find(|model| model["modelId"] == candidate["modelId"])?["variants"]
                .as_array()?;
            let mut measured: Vec<_> = variants
                .iter()
                .filter(|variant| {
                    variant["reasoning"] == true
                        && variant["intelligenceIndex"]["estimated"] == false
                        && accepted.contains(&variant["effort"])
                        && variant["effort"].is_string()
                })
                .collect();
            measured.sort_by(|a, b| {
                b["intelligenceIndex"]["value"]
                    .as_f64()
                    .unwrap()
                    .total_cmp(&a["intelligenceIndex"]["value"].as_f64().unwrap())
            });
            let best = *measured.first()?;
            let lower = *measured.iter().find(|variant| {
                variant["intelligenceIndex"]["value"] != best["intelligenceIndex"]["value"]
            })?;
            Some((candidate, group, best, lower))
        })
        .expect("reviewed Responses candidate measured at distinct accepted efforts");
    let mut authority = compiled.clone();
    let selected = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["modelGroupId"] == model_group["modelGroupId"])
        .unwrap();
    selected["models"]
        .as_array_mut()
        .unwrap()
        .retain(|member| member["modelId"] == candidate["modelId"]);
    // A pinned ranking variant scores that variant without selecting request effort.
    selected["models"][0]
        .as_object_mut()
        .unwrap()
        .remove("rankingVariantId");
    selected["maxRequestNativeAttempts"] = json!(1);
    for dialect in selected["clientDialects"].as_array_mut().unwrap() {
        dialect["candidates"]
            .as_array_mut()
            .unwrap()
            .retain(|entry| entry["modelId"] == candidate["modelId"]);
    }
    let model = selected["publicModelId"].as_str().unwrap().to_owned();
    (
        authority,
        model,
        best["effort"].as_str().unwrap().into(),
        lower["effort"].as_str().unwrap().into(),
        group["operations"][0]["requestContractId"]
            .as_str()
            .unwrap()
            .into(),
    )
}
fn router(authority: Value, http: Arc<dyn HttpTransport>) -> Router {
    Router::new(tokedex_engine::EngineOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
        })),
        transport: Some(http),
        ..Default::default()
    })
    .unwrap()
}

#[tokio::test]
async fn responses_selects_measured_effort_and_preserves_explicit_effort_in_both_modes() {
    let (authority, model, best, lower, _) = witness();
    for stream in [false, true] {
        let http = Arc::new(Recorded(Mutex::new(vec![])));
        let client = router(authority.clone(), http.clone());
        let decisions = Arc::new(Mutex::new(Vec::new()));
        let captured = decisions.clone();
        let client = client.with_options(RequestOptions {
            on_fidelity_decision: Some(Arc::new(move |decision| {
                captured.lock().unwrap().push(decision)
            })),
            ..Default::default()
        });
        for effort in [None, Some(lower.as_str())] {
            let request = CanonicalResponseRequest::from_value(json!({"model":model,"input":"ordinary prompt","store":false,"fidelity":"strict","reasoning":effort.map(|effort|json!({"effort":effort}))})).unwrap();
            if stream {
                let mut events = client.stream(request);
                while let Some(event) = events.next().await {
                    event.unwrap();
                }
            } else {
                client.respond(request).await.unwrap();
            }
        }
        let calls = http.0.lock().unwrap();
        assert_eq!(calls[0]["reasoning"]["effort"], best);
        assert_eq!(calls[1]["reasoning"]["effort"], lower);
        let decisions = decisions.lock().unwrap();
        assert!(
            decisions[0]
                .issues
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|issue| issue.code.as_deref() == Some("router.reasoning_effort.selected"))
        );
        assert!(
            !decisions[1]
                .issues
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|issue| issue.code.as_deref() == Some("router.reasoning_effort.selected"))
        );
        assert!(
            decisions
                .iter()
                .all(|decision| decision.degradations.is_empty())
        );
    }
}

#[tokio::test]
async fn same_model_fallback_sends_and_discloses_the_original_ranked_effort() {
    struct FailFirst(Arc<Recorded>);
    #[async_trait]
    impl HttpTransport for FailFirst {
        async fn send(
            &self,
            request: HttpRequest,
            context: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            {
                let mut calls = self.0.0.lock().unwrap();
                if calls.is_empty() {
                    calls.push(request.body);
                    return Ok(HttpResponse::bytes(
                        503,
                        r#"{"error":{"message":"fixture unavailable"}}"#,
                    ));
                }
            }
            self.0.send(request, context).await
        }
    }

    let (mut authority, model, best, _, _) = unnarrowed_witness();
    let mg = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|g| g["publicModelId"] == model)
        .unwrap();
    let root_id = mg["clientDialects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap()["candidates"][0]["groupId"]
        .clone();
    let selected = mg["models"][0]["modelId"].clone();
    *mg = common::model_group_fixture(Catalogue::bundled().unwrap())["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["publicModelId"] == model)
        .unwrap()
        .clone();
    mg["maxRequestNativeAttempts"] = json!(2);
    for member in mg["models"].as_array_mut().unwrap() {
        if member["modelId"] != selected {
            member["providers"] = json!([]);
        } else {
            member.as_object_mut().unwrap().remove("rankingVariantId");
        }
    }
    let groups = authority["deploymentGroups"].as_array_mut().unwrap();
    let root = groups.iter_mut().find(|g| g["groupId"] == root_id).unwrap();
    root["routing"]["maxTotalNativeAttempts"] = json!(1);
    root["totalNativeAttemptCeiling"] = json!(1);
    let mut fallback = root.clone();
    fallback["groupId"] = json!("fixture-ranked-fallback");
    fallback["addressable"] = json!(false);
    fallback["discovery"]["listed"] = json!(false);
    root["routing"]["maxRequestNativeAttempts"] = json!(2);
    root["routing"]["fallbackRules"] =
        json!([{"failureClassId":"provider-unavailable","fallbackGroupIds":[fallback["groupId"]]}]);
    groups.push(fallback);
    common::narrow_authority(&mut authority, &[&model]);
    for stream in [false, true] {
        let calls = Arc::new(Recorded(Mutex::new(vec![])));
        let decisions = Arc::new(Mutex::new(Vec::new()));
        let captured = decisions.clone();
        let client = router(authority.clone(), Arc::new(FailFirst(calls.clone()))).with_options(
            RequestOptions {
                on_fidelity_decision: Some(Arc::new(move |decision| {
                    captured.lock().unwrap().push(decision)
                })),
                ..Default::default()
            },
        );
        let request = CanonicalResponseRequest::new(&model, "ordinary prompt");
        if stream {
            let mut events = client.stream(request);
            while let Some(event) = events.next().await {
                event.unwrap();
            }
        } else {
            client.respond(request).await.unwrap();
        }
        let calls = calls.0.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|body| body["reasoning"]["effort"] == best));
        let decisions = decisions.lock().unwrap();
        assert_eq!(decisions.len(), 2);
        assert!(decisions.iter().all(|decision| {
            decision
                .issues
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|issue| issue.code.as_deref() == Some("router.reasoning_effort.selected"))
        }));
    }
}

#[tokio::test]
async fn unscored_effort_refuses_with_offered_values_before_dispatch() {
    let (authority, model, best, _, _) = witness();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let client = router(authority, http.clone());
    let error = client
        .respond(
            CanonicalResponseRequest::from_value(
                json!({"model":model,"input":"ordinary prompt","reasoning":{"effort":"minimal"}}),
            )
            .unwrap(),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("offered efforts"));
    assert!(error.to_string().contains(&best));
    assert!(http.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn generic_native_marker_never_invents_a_codec_default_or_mutates_preserved_controls() {
    let (authority, model, _, _, contract) = witness();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let client = router(authority, http.clone());
    let mut request = CanonicalResponseRequest::new(model.clone(), "ordinary prompt");
    issue_native_request_preservation_marker(
        &mut request,
        NativeRequestAssociation {
            client_dialect_id: "openai.responses".into(),
            request_contract_id: contract,
        },
        model,
    );
    let error = client.respond(request).await.unwrap_err();
    assert!(error.to_string().contains("preserv"));
    assert!(http.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn continued_turn_keeps_its_pin_and_uses_the_turns_explicit_effort() {
    let (authority, model, best, lower, _) = witness();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let client = router(authority, http.clone());
    let first = client
        .respond(CanonicalResponseRequest::new(model.clone(), "first"))
        .await
        .unwrap();
    let followup = CanonicalResponseRequest::from_value(json!({"model":model,"input":"next","previousResponseId":first.id,"reasoning":{"effort":lower}})).unwrap();
    client.respond(followup).await.unwrap();
    assert_eq!(http.0.lock().unwrap()[0]["reasoning"]["effort"], best);
    assert_eq!(http.0.lock().unwrap()[1]["reasoning"]["effort"], lower);
    let missing = CanonicalResponseRequest::from_value(json!({"model":model,"input":"next","previousResponseId":"missing-fixture","reasoning":{"effort":"minimal"}})).unwrap();
    let error = client.respond(missing).await.unwrap_err();
    assert!(error.to_string().contains("previous response"));
    assert_eq!(http.0.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn other_reasoning_controls_do_not_synthesize_an_effort_without_a_default_score() {
    let (authority, model, _, _, _) = witness();
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let client = router(authority, http.clone());
    let error = client.respond(CanonicalResponseRequest::from_value(json!({"model":model,"input":"prompt","store":false,"fidelity":"strict","reasoning":{"mode":"manual","budgetTokens":1024}})).unwrap()).await.unwrap_err();
    assert!(error.to_string().contains("offered efforts"));
    assert!(http.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn discovery_includes_a_model_group_callable_on_another_ready_dialect() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = common::model_group_fixture(catalogue);
    let model_group = authority["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["strategySource"] == "reviewed"
                && group
                    .pointer("/modelGroupStrategy/facts/intelligence/metric")
                    .is_some()
        })
        .unwrap();
    let candidate = |client: &str, provider: &str| {
        model_group["clientDialects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|dialect| dialect["clientDialectId"] == client)
            .unwrap()["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|candidate| {
                let group = authority["deploymentGroups"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|group| {
                        group["groupId"] == candidate["groupId"]
                            && group["operations"][0]["providerDialectId"] == provider
                    })?;
                let deployment =
                    catalogue.deployment(group["deploymentIds"][0].as_str().unwrap())?;
                Some((
                    candidate["modelId"].clone(),
                    deployment["credentialResolverRef"]["reference"]
                        .as_str()
                        .unwrap()
                        .to_owned(),
                ))
            })
            .expect("independent reviewed dialect witness")
    };
    let (ready_model, ready_credential) =
        candidate("openai.chat-completions", "anthropic.messages");
    let (unready_model, unready_credential) = candidate("openai.responses", "openai.responses");
    assert_ne!(ready_credential, unready_credential);
    let id = model_group["modelGroupId"].clone();
    let model_group = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["modelGroupId"] == id)
        .unwrap();
    model_group["publicModelId"] = json!("fixture/dialect-discovery");
    model_group["maxRequestNativeAttempts"] = json!(1);
    for dialect in model_group["clientDialects"].as_array_mut().unwrap() {
        let model = if dialect["clientDialectId"] == "openai.responses" {
            &unready_model
        } else {
            &ready_model
        };
        dialect["candidates"]
            .as_array_mut()
            .unwrap()
            .retain(|candidate| candidate["modelId"] == *model);
    }
    common::narrow_authority(&mut authority, &["fixture/dialect-discovery"]);
    let http = Arc::new(Recorded(Mutex::new(vec![])));
    let client = Router::new(tokedex_engine::EngineOptions {
        authority: Some(authority),
        transport: Some(http.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == ready_credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    assert!(
        client
            .models()
            .iter()
            .any(|model| model == "fixture/dialect-discovery")
    );
    let response = client
        .chat_create(
            ChatRequest::builder()
                .model("fixture/dialect-discovery")
                .messages(vec![Message::User {
                    content: MessageContent::Text("ordinary prompt".into()),
                }])
                .build(),
        )
        .await
        .unwrap();
    assert_eq!(response.text, "ok");
    assert_eq!(http.0.lock().unwrap().len(), 1);
    let error = client
        .respond(CanonicalResponseRequest::new(
            "fixture/dialect-discovery",
            "ordinary prompt",
        ))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("credentials"));
    assert_eq!(http.0.lock().unwrap().len(), 1);
}
