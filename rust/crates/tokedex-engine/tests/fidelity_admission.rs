//! Compiled admission is a caller veto, with immutable reviewed losses.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::types::ChatRequest;
use tokedex_engine::CallOptions as RequestOptions;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
#[derive(Default)]
struct Replay(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request);
        let value = json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
        Ok(HttpResponse::bytes(
            200,
            if stream {
                format!("data: {value}\n\ndata: [DONE]\n\n")
            } else {
                value.to_string()
            },
        ))
    }
}
fn cell() -> (Value, String, String) {
    let c = Catalogue::bundled().unwrap();
    let g = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.chat-completions"
                && g["operation"]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .is_some_and(|rules| {
                        rules.iter().any(|rule| {
                            rule["degradationId"] == "pin-reasoning-effort-none-with-tools"
                        })
                    })
        })
        .unwrap();
    let deployment = g["deploymentIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|id| c.deployment(id.as_str().unwrap()))
        .find(|d| {
            d["operations"].as_array().unwrap().iter().any(|o| {
                o["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .is_some_and(|rules| {
                        rules.iter().any(|rule| {
                            rule["degradationId"] == "pin-reasoning-effort-none-with-tools"
                        })
                    })
            })
        })
        .unwrap();
    let mut authority = c.compiled().clone();
    let group = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == g["groupId"])
        .unwrap();
    group["publicModelId"] = json!("fixture-admission");
    group["deploymentIds"] = json!([deployment["deploymentId"]]);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (
        authority,
        "fixture-admission".into(),
        deployment["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .into(),
    )
}
fn request(model: &str, tools: bool) -> ChatRequest {
    serde_json::from_value(json!({"model":model,"maxOutputTokens":128,"messages":[{"role":"user","content":"ready?"}],"tools":if tools{json!([{"name":"lookup","description":"Look up a key.","strictCompatible":true,"parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false}}])}else{json!([])}})).unwrap()
}
async fn call(
    router: &Router,
    model: &str,
    tools: bool,
    options: RequestOptions,
    stream: bool,
) -> Result<(), tokedex_engine::EngineError> {
    if stream {
        let mut events = router
            .with_options(options)
            .chat_stream(request(model, tools));
        while let Some(event) = events.next().await {
            event?;
        }
    } else {
        router
            .with_options(options)
            .chat_create(request(model, tools))
            .await?;
    }
    Ok(())
}
#[tokio::test]
async fn compiled_callback_awaits_and_rejects_changed_losses_or_retryable_veto() {
    for stream in [false, true] {
        for mode in [
            "void", "restated", "mutate", "erase", "profile", "weaken", "raise", "veto",
        ] {
            let (authority, model, reference) = cell();
            let transport = Arc::new(Replay::default());
            let router = Router::new(RouterOptions {
                authority: Some(authority),
                credentials: Some(Arc::new(move |name| {
                    (name == reference).then(|| "fixture-key".into())
                })),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let admissions = Arc::new(AtomicUsize::new(0));
            let observations = Arc::new(Mutex::new(vec![]));
            let seen = observations.clone();
            let entered = admissions.clone();
            let options = RequestOptions {
                fidelity: Some(if mode == "weaken" {
                    FidelityPolicy::Strict
                } else {
                    FidelityPolicy::BestEffort
                }),
                on_fidelity_decision: Some(Arc::new(move |decision| {
                    seen.lock().unwrap().push(decision)
                })),
                admit_fidelity: Some(Arc::new(move |mut decision| {
                    let entered = entered.clone();
                    Box::pin(async move {
                        tokio::task::yield_now().await;
                        entered.fetch_add(1, Ordering::SeqCst);
                        match mode {
                            "void" => Ok(None),
                            "mutate" => {
                                decision.degradations.clear();
                                decision.provider_profile_id = "mutated".into();
                                assert_eq!(decision.provider_profile_id, "mutated");
                                Ok(None)
                            }
                            "erase" => {
                                decision.degradations.clear();
                                Ok(Some(decision))
                            }
                            "profile" => {
                                decision.provider_profile_id = "mutated".into();
                                Ok(Some(decision))
                            }
                            "weaken" => {
                                decision.policy = FidelityPolicy::BestEffort;
                                Ok(Some(decision))
                            }
                            "raise" => {
                                decision.policy = FidelityPolicy::Strict;
                                Ok(Some(decision))
                            }
                            "veto" => Err(RouterError::Network {
                                admitted_fidelity: None,

                                subkind: tokedex_core::errors::NetworkErrorSubkind::Timeout,
                                provider: "fixture-veto".into(),
                                model: "fixture".into(),
                                message: "caller veto".into(),
                                source: None,
                            }),
                            _ => Ok(Some(serde_json::from_value(json!(decision)).unwrap())),
                        }
                    })
                })),
                ..Default::default()
            };
            let tools = mode != "weaken";
            let result = call(&router, &model, tools, options, stream).await;
            let accepted = matches!(mode, "void" | "restated" | "mutate");
            assert_eq!(result.is_ok(), accepted, "{mode}/{stream}: {result:?}");
            assert_eq!(admissions.load(Ordering::SeqCst), 1);
            assert_eq!(transport.0.lock().unwrap().len(), usize::from(accepted));
            let observations = observations.lock().unwrap();
            assert_eq!(observations.len(), usize::from(accepted));
            if accepted {
                assert!(!observations[0].degradations.is_empty());
                assert_ne!(observations[0].provider_profile_id, "mutated");
            }
            if mode == "veto" {
                assert!(
                    matches!(result,Err(tokedex_engine::EngineError::Router(ref error)) if matches!(error.as_ref(),RouterError::Network{message,..}if message=="caller veto")),
                    "{result:?}"
                );
            }
        }
    }
}
#[tokio::test]
async fn call_strict_wins_over_request_best_effort_before_callback() {
    let (authority, model, reference) = cell();
    let transport = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(move |name| {
            (name == reference).then(|| "fixture-key".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut value = tokedex_codecs::canonical::chat_request(&request(&model, true)).unwrap();
    value["fidelity"] = json!("best_effort");
    let request = CanonicalResponseRequest::from_value(value).unwrap();
    let observed = Arc::new(AtomicUsize::new(0));
    let calls = observed.clone();
    let result = router
        .with_options(RequestOptions {
            fidelity: Some(FidelityPolicy::Strict),
            admit_fidelity: Some(Arc::new(move |_| {
                calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(None) })
            })),
            ..Default::default()
        })
        .respond(request)
        .await;
    assert!(result.is_err());
    assert_eq!(observed.load(Ordering::SeqCst), 0);
    assert!(transport.0.lock().unwrap().is_empty());
}
