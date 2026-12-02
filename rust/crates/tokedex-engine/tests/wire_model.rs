use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::{
    errors::RouterError,
    ir::CanonicalResponseRequest,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_engine::{CallOptions, CompiledEngine, EngineOptions};

#[derive(Default)]
struct Replay(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = if request.body.get("contents").is_some() {
            json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"done"}]},"finishReason":"STOP"}]})
        } else {
            json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}]})
        };
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

#[tokio::test]
async fn wire_model_drives_codec_transport_and_unsigned_replay() {
    for dialect in ["openai.chat-completions", "google.generate-content"] {
        let mut authority = Catalogue::bundled().unwrap().compiled().clone();
        let group = authority["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                group["enabled"] == true
                    && group["addressable"] != false
                    && group["clientDialectId"] == "openai.responses"
                    && group["operation"]["providerDialectId"] == dialect
                    && group["deploymentIds"].as_array().unwrap().len() == 1
            })
            .unwrap()
            .clone();
        let deployment = authority["deployments"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|deployment| deployment["deploymentId"] == group["deploymentIds"][0])
            .unwrap();
        let upstream = deployment["upstreamModelId"].as_str().unwrap().to_owned();
        let wire = "tenant/fixture wire";
        assert_ne!(upstream, wire);
        deployment["wireModelId"] = json!(wire);
        authority.as_object_mut().unwrap().remove("contentDigest");
        authority["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &authority
        ));
        let replay = Arc::new(Replay::default());
        let engine = CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            transport: Some(replay.clone()),
            credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
            ..Default::default()
        })
        .unwrap();
        for marker in [wire.to_owned(), format!("{wire}-123"), upstream] {
            for policy in ["strict", "best_effort"] {
                let mut input = vec![json!({"type":"message","role":"user","content":"Continue."})];
                if dialect == "google.generate-content" {
                    input.push(json!({"type":"function_call","assistantMessageId":"assistant","callId":"fixture-call","callIdSource":"router","name":"lookup","arguments":"{}","extensions":{"google.gemini":{"returnedUnsigned":marker}}}));
                }
                let before = replay.0.lock().unwrap().len();
                let result = engine
                    .respond_with_fidelity(
                        CanonicalResponseRequest::from_value(
                            json!({"model":group["publicModelId"],"fidelity":policy,"input":input}),
                        )
                        .unwrap(),
                        CallOptions::default(),
                        false,
                    )
                    .await;
                if dialect == "google.generate-content"
                    && !marker.starts_with(wire)
                    && policy == "strict"
                {
                    assert!(
                        result
                            .unwrap_err()
                            .to_string()
                            .contains("thought-signature replay")
                    );
                    assert_eq!(replay.0.lock().unwrap().len(), before);
                    continue;
                }
                let (_, decision) = result.unwrap();
                let requests = replay.0.lock().unwrap();
                let sent = requests.last().unwrap();
                assert_eq!(requests.len(), before + 1);
                assert_eq!(sent.model, wire);
                if dialect == "google.generate-content" {
                    assert!(sent.url.contains("/models/tenant%2Ffixture%20wire:"));
                    let substituted = !marker.starts_with(wire);
                    assert_eq!(
                        sent.body["contents"][1]["parts"][0]
                            .get("thoughtSignature")
                            .is_some(),
                        substituted
                    );
                    assert_eq!(
                        json!(decision.fidelity),
                        if substituted {
                            "lossy_transform"
                        } else {
                            "native"
                        }
                    );
                } else {
                    assert_eq!(sent.body["model"], wire);
                }
            }
        }
    }
}

fn google_wire_authority() -> (Value, Value) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operation"]["providerDialectId"] == "google.generate-content"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .and_then(|deployment| {
                        catalogue
                            .google_thinking_levels(deployment["upstreamModelId"].as_str().unwrap())
                    })
                    .is_some_and(|levels| {
                        ["low", "medium", "high"]
                            .iter()
                            .all(|effort| levels.contains(&json!(effort)))
                    })
        })
        .expect("installed Google model with all three named effort levels")
        .clone();
    let deployment = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == group["deploymentIds"][0])
        .unwrap();
    deployment["wireModelId"] = json!("fixture-wire-model");
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (authority, group)
}

#[tokio::test]
async fn wire_model_keeps_google_effort_catalogue_identity() {
    let (authority, group) = google_wire_authority();
    let replay = Arc::new(Replay::default());
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        transport: Some(replay.clone()),
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        ..Default::default()
    })
    .unwrap();
    for effort in ["low", "medium", "high"] {
        for policy in ["strict", "best_effort"] {
            let (_, decision) = engine
                .respond_with_fidelity(
                    CanonicalResponseRequest::from_value(json!({
                        "model":group["publicModelId"], "input":"Continue.", "fidelity":policy,
                        "reasoning":{"effort":effort}
                    }))
                    .unwrap(),
                    CallOptions::default(),
                    false,
                )
                .await
                .unwrap_or_else(|error| panic!("{effort}/{policy}: {error}"));
            assert_eq!(json!(decision.fidelity), "native");
            assert!(decision.degradations.is_empty());
            let requests = replay.0.lock().unwrap();
            let sent = requests.last().unwrap();
            assert_eq!(sent.model, "fixture-wire-model");
            assert!(sent.url.contains("/models/fixture-wire-model:"));
            let level = if group["operation"]["requestContractId"]
                == "google.generate-content.request.v2"
            {
                effort.to_owned()
            } else {
                effort.to_ascii_uppercase()
            };
            assert_eq!(
                sent.body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                level
            );
        }
    }
    assert_eq!(replay.0.lock().unwrap().len(), 6);
}

#[tokio::test]
async fn wire_model_lifecycle_reports_wire_identity() {
    use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
    let (authority, group) = google_wire_authority();
    let events = Arc::new(Mutex::new(Vec::<LifecycleEvent>::new()));
    let heard = events.clone();
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        transport: Some(Arc::new(Replay::default())),
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        observer: Some(Arc::new(move |event: &LifecycleEvent| {
            heard.lock().unwrap().push(event.clone())
        })),
        ..Default::default()
    })
    .unwrap();
    engine
        .respond(
            CanonicalResponseRequest::new(group["publicModelId"].as_str().unwrap(), "Continue."),
            CallOptions::default(),
            false,
        )
        .await
        .unwrap();
    let events = events.lock().unwrap();
    assert_eq!(
        events.iter().map(LifecycleEvent::stage).collect::<Vec<_>>(),
        [
            LifecycleStage::RouteSelect,
            LifecycleStage::PreSubmit,
            LifecycleStage::Completion
        ]
    );
    for event in events.iter() {
        assert_eq!(event.base().model, "fixture-wire-model");
        if let LifecycleEvent::Canonical { event, .. } = event
            && let Some(request) = &event.request
        {
            assert_eq!(request.model, "fixture-wire-model");
        }
    }
}

#[test]
fn wire_spelling_does_not_authorize_transport_overrides() {
    for (field, value) in [
        (
            "nativeTransport",
            json!({"basePath":"/v1","requestPath":"/fixture/{model}"}),
        ),
        ("modelPathSegments", json!(["unreviewed-fixture"])),
    ] {
        let (mut authority, group) = google_wire_authority();
        let deployment = authority["deployments"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|deployment| deployment["deploymentId"] == group["deploymentIds"][0])
            .unwrap();
        deployment[field] = value;
        authority.as_object_mut().unwrap().remove("contentDigest");
        authority["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &authority
        ));
        assert!(
            matches!(
                CompiledEngine::new(EngineOptions {
                    authority: Some(authority),
                    ..Default::default()
                }),
                Err(error) if error.to_string().contains("installed native capability facts")
            ),
            "{field}"
        );
    }
}

#[tokio::test]
async fn compiled_chat_cache_header_scopes_the_key_to_the_wire_model_and_owner() {
    let catalogue = Catalogue::bundled().unwrap();
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let (group, deployment, header) = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|group| {
            if group["enabled"] != true
                || group["addressable"] == false
                || group["clientDialectId"] != "openai.responses"
                || group["operation"]["providerDialectId"] != "openai.chat-completions"
                || group["deploymentIds"].as_array()?.len() != 1
            {
                return None;
            }
            let deployment = catalogue.deployment(group["deploymentIds"][0].as_str()?)?;
            let host = hosts
                .iter()
                .find(|h| h["providerId"] == deployment["providerId"])?;
            Some((group, deployment, host["promptCacheKeyHeader"].as_str()?))
        })
        .unwrap();
    assert_eq!(
        tokedex_codecs::canonical::prompt_cache_affinity(
            "fixture-provider",
            "model🦦",
            "owner",
            "🔑"
        ),
        "ad8e7cb17e3fe17634af0610a0e3d4ec585fea522065379368d61d8767a5047f"
    );
    for owner in ["one", "two"] {
        let replay = Arc::new(Replay::default());
        let engine = CompiledEngine::new(EngineOptions {
            credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
            transport: Some(replay.clone()),
            continuation: tokedex_engine::ContinuationOptions {
                owner_key: Some(owner.into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        let request = CanonicalResponseRequest::from_value(json!({"model":group["publicModelId"],"input":"ready","store":false,"promptCache":{"key":"🔑"}})).unwrap();
        engine
            .respond(request, CallOptions::default(), false)
            .await
            .unwrap();
        let requests = replay.0.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].headers[header],
            tokedex_codecs::canonical::prompt_cache_affinity(
                deployment["providerId"].as_str().unwrap(),
                &requests[0].model,
                owner,
                "🔑"
            )
        );
        assert!(requests[0].body.get("prompt_cache_key").is_none());
    }
}
