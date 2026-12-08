//! A member whose route refuses stop sequences never receives them, whatever
//! its own fidelity policy. A strict member is a private fixture: installed
//! deployments pin their operations, so this replaces only this test's Arc.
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
            json!({"id":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string(),
        ))
    }
}

const MODEL: &str = "fixture-refused-stop";

/// An installed Chat Group cut to one member whose route refuses stop
/// sequences, with that member's own fidelity policy made strict, so it holds
/// no reviewed omission.
fn strict_refusing_member(replay: Arc<Replay>) -> CompiledEngine {
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(replay),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let mut authority = catalogue.compiled().clone();
    let refuses = |id: &Value, group: &Value| {
        catalogue.deployment(id.as_str().unwrap()).unwrap()["operations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|operation| {
                operation["operationId"] == group["operation"]["operationId"]
                    && operation["stopSequencesRefused"] == true
            })
    };
    let (index, member) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, group)| {
            if group["enabled"] != true || group["clientDialectId"] != "openai.chat-completions" {
                return None;
            }
            let id = group["deploymentIds"]
                .as_array()?
                .iter()
                .find(|id| refuses(id, group))?;
            Some((index, id.clone()))
        })
        .expect("an installed Chat Group with a member whose route refuses stop sequences");
    let operation_id = authority["deploymentGroups"][index]["operation"]["operationId"].clone();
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

async fn chat(stop: bool, fidelity: FidelityPolicy) -> (Result<(), EngineError>, Vec<HttpRequest>) {
    let replay = Arc::new(Replay::default());
    let engine = strict_refusing_member(replay.clone());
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
        .map(|_| ());
    let sent = replay.0.lock().unwrap().drain(..).collect();
    (result, sent)
}

#[tokio::test]
async fn stop_sequences_never_reach_a_refusing_member_under_a_strict_policy() {
    let (result, sent) = chat(false, FidelityPolicy::Strict).await;
    result.expect("the member serves a request without stop sequences");
    assert_eq!(sent.len(), 1);

    for fidelity in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
        let (result, sent) = chat(true, fidelity).await;
        let error = result.expect_err("stop sequences are refused before egress");
        let EngineError::Router(error) = error else {
            panic!("expected a router refusal, got {error:?}")
        };
        let RouterError::FidelityError(error) = *error else {
            panic!("expected a fidelity refusal, got {error:?}")
        };
        assert!(
            error.issues.iter().any(|issue| issue.path == "$.stop"),
            "{error:?}"
        );
        assert!(
            sent.is_empty(),
            "{} requests reached the member",
            sent.len()
        );
    }
}
