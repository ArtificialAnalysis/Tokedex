//! How a Group's members serve a JSON schema that one of them only forwards unhonoured.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use crate::tool_effort_tests::{Replay, chat, installed};
use serde_json::{Value, json};
use std::sync::Arc;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::types::ChatRequest;

const LOSS_DOMAIN: &str = "domain.fixture.schema-loss.v1";
const MEMBERS: [&str; 2] = ["fixture-alpha", "fixture-beta"];
const REPORT: &str = "provider.degradation.output.json_schema_unhonoured";

/// The first member forwards a JSON schema unhonoured, only with permission. The second honours
/// it, or forwards it by default.
fn authority(second_honours: bool) -> Value {
    let mut authority: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/generic-authority.v1.json"
    ))
    .unwrap();
    authority["parameterDomainDefinitions"]
        .as_array_mut()
        .unwrap()
        .push(loss_domain());
    let rule = |permission_only: bool| {
        let mut rule = json!({"degradationId":"forward-unhonoured-json-schema","operationId":"chat.completions",
            "when":{"semanticFeatureId":"operational.json-schema-format","canonicalPath":"$.text.format.type"},
            "action":"forward_unhonoured","semanticClass":"operational",
            "resultContract":{"kind":"reported-degradation","reportCode":REPORT},
            "clientDialectId":"openai.chat-completions","reportCarrierId":"fidelity-report-header"});
        if permission_only {
            rule["defaultEligible"] = json!(false);
        }
        rule
    };
    let lose = |operation: &mut Value, rule: Value, domain: &str| {
        for binding in operation["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
        {
            if binding["behaviorContractId"] == "chat.output.json-schema" {
                binding["parameterBindings"][0]["parameterDomainId"] = json!(domain);
            }
        }
        let admission = &mut operation["fidelityAdmission"];
        admission["defaultMode"] = json!("best_effort");
        admission["requestModes"] = json!(["strict", "best_effort"]);
        admission["degradationDecisions"] = json!([rule]);
        operation["reviewedDegradationApprovals"] = json!([rule]);
    };
    for deployment in authority["deployments"].as_array_mut().unwrap() {
        let first = deployment["deploymentId"] == MEMBERS[0];
        if first || !second_honours {
            lose(&mut deployment["operations"][0], rule(first), LOSS_DOMAIN);
        }
    }
    let groups = authority["deploymentGroups"].as_array_mut().unwrap();
    groups.retain(|group| group["deploymentIds"] == json!(MEMBERS));
    let shared = if second_honours {
        "domain.control.honoring.ceiling.v1"
    } else {
        LOSS_DOMAIN
    };
    lose(
        &mut groups[0]["operations"][0],
        rule(second_honours),
        shared,
    );
    authority
}

fn loss_domain() -> Value {
    json!({"parameterDomainId":LOSS_DOMAIN,"parameterId":"control.honoring",
        "bindingScope":{"kind":"ceiling-only"},"domain":{"kind":"enum","values":["LOSS_REQUIRED"]}})
}

async fn serve(
    second_honours: bool,
    fidelity: Option<FidelityPolicy>,
) -> Result<(Value, Value), EngineError> {
    let request: ChatRequest = serde_json::from_value(json!({"model":"fixture-fallback",
        "messages":[{"role":"user","content":"Name a city."}],
        "responseFormat":{"name":"city","jsonSchema":{"type":"object"}}}))
    .unwrap();
    let replay = Arc::new(Replay::default());
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (name == "OPENAI_API_KEY").then(|| "fixture-placeholder".into())
        })),
        transport: Some(replay.clone()),
        ..Default::default()
    })
    .unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue =
        Arc::new(installed(authority(second_honours), loss_domain()));
    let options = CallOptions {
        fidelity,
        ..Default::default()
    };
    let result = chat(&engine, request, options, false).await;
    let bodies = replay.0.lock().unwrap();
    if result.is_err() {
        assert!(bodies.is_empty());
    }
    let result = result?;
    assert_eq!(bodies.len(), 1);
    Ok((
        bodies[0]["model"].clone(),
        result["decisions"][0]["degradations"].clone(),
    ))
}

#[tokio::test]
async fn explicit_and_default_best_effort_use_the_same_reviewed_schema_loss() {
    for fidelity in [Some(FidelityPolicy::BestEffort), None] {
        let (served, losses) = serve(false, fidelity).await.unwrap();
        assert_eq!(served, MEMBERS[0]);
        assert_eq!(losses[0]["code"], REPORT);
    }
    let error = serve(false, Some(FidelityPolicy::Strict))
        .await
        .unwrap_err();
    let EngineError::Router(error) = error else {
        panic!("{error:?}")
    };
    let RouterError::FidelityError(refusal) = *error else {
        panic!("{error:?}")
    };
    assert_eq!(refusal.issues[0].path, "$.text.format.type");
}

#[tokio::test]
async fn best_effort_serves_a_schema_from_the_member_that_honours_it_before_a_lossy_first_member() {
    let (served, losses) = serve(true, Some(FidelityPolicy::BestEffort)).await.unwrap();
    assert_eq!(served, MEMBERS[1]);
    assert_eq!(losses, json!([]));
}
