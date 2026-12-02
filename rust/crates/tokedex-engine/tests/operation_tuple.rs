use serde_json::{Value, json};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_engine::{CompiledEngine, EngineOptions};
mod common;

#[test]
fn resealed_operation_tuple_is_rejected() {
    for field in [
        "replayRetentionMs",
        "fidelityAdmission",
        "reviewedDegradationApprovals",
    ] {
        let mut authority = Catalogue::bundled().unwrap().compiled().clone();
        let group = authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|group| {
                !group["operation"]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            })
            .unwrap();
        let operation = &mut group["operation"];
        match field {
            "replayRetentionMs" => {
                operation[field] = json!(operation[field].as_u64().unwrap_or(0) + 1)
            }
            "fidelityAdmission" => {
                operation[field]["defaultMode"] =
                    json!(if operation[field]["defaultMode"] == "best_effort" {
                        "strict"
                    } else {
                        "best_effort"
                    })
            }
            _ => {
                assert!(!operation[field].as_array().unwrap().is_empty());
                operation.as_object_mut().unwrap().remove(field);
            }
        }
        authority.as_object_mut().unwrap().remove("contentDigest");
        authority["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &authority
        ));
        let result = CompiledEngine::new(EngineOptions {
            authority: Some(authority),
            ..Default::default()
        });
        let error = match result {
            Ok(_) => panic!("accepted forged {field}"),
            Err(error) => error,
        };
        assert!(
            error
                .to_string()
                .contains("operation tuple is not derived from its members"),
            "{field}: {error}"
        );
    }
}

#[test]
fn resealed_group_rejects_later_incompatible_execution_member() {
    let catalogue = Catalogue::bundled().unwrap();
    let groups = catalogue.compiled()["deploymentGroups"].as_array().unwrap();
    assert!(groups.iter().any(|group| {
        let ids = group["deploymentIds"].as_array().unwrap();
        ids.len() > 1
            && ids.iter().skip(1).any(|id| {
                catalogue.deployment(id.as_str().unwrap()).unwrap()["providerId"]
                    != catalogue.deployment(ids[0].as_str().unwrap()).unwrap()["providerId"]
            })
    }));
    // Valid multi-provider groups must remain admitted, not all mixed groups banned.
    CompiledEngine::new(EngineOptions::default()).unwrap();
    let (group, peer) = groups
        .iter()
        .filter(|group| group["deploymentIds"].as_array().unwrap().len() == 1)
        .find_map(|group| {
            let first = catalogue
                .deployment(group["deploymentIds"][0].as_str().unwrap())
                .unwrap();
            let operation = first["operations"]
                .as_array().unwrap().iter()
                .find(|operation| operation["operationId"] == group["operation"]["operationId"])
                .unwrap();
            let ceiling = &group["projectionContract"]["fidelityCeiling"];
            let allowed = |decision: &Value| {
                ceiling["allowedDegradationIds"].as_array().unwrap().contains(&decision["degradationId"])
                    && ceiling["reportCarriers"].as_array().unwrap().iter().any(|carrier| {
                        carrier["clientDialectId"] == decision["clientDialectId"]
                            && carrier["reportCarrierId"] == decision["reportCarrierId"]
                    })
            };
            catalogue.compiled()["deployments"].as_array().unwrap().iter().find_map(|peer| {
                if peer["enabled"] != true || peer["modelId"] != first["modelId"] {
                    return None;
                }
                let other = peer["operations"].as_array().unwrap().iter()
                    .find(|other| other["operationId"] == operation["operationId"])?;
                if other["providerDialectId"] == operation["providerDialectId"]
                    || other["continuationDomainId"] == operation["continuationDomainId"] {
                    return None;
                }
                let shared_decisions = operation["fidelityAdmission"]["degradationDecisions"]
                    .as_array().unwrap().iter().any(|decision| allowed(decision)
                        && other["fidelityAdmission"]["degradationDecisions"].as_array().unwrap().contains(decision));
                let shared_approvals = operation["reviewedDegradationApprovals"].as_array().into_iter().flatten()
                    .any(|decision| decision["clientDialectId"] == group["clientDialectId"]
                        && allowed(decision)
                        && other["reviewedDegradationApprovals"].as_array().is_some_and(|rows| rows.contains(decision)));
                if shared_decisions || shared_approvals {
                    return None;
                }
                for member in [operation, other] {
                    assert!(member["fidelityAdmission"]["requestModes"].as_array().unwrap().contains(&json!("strict")));
                }
                assert!(ceiling["allowedRequestModes"].as_array().unwrap().contains(&json!("strict")));
                Some((group, peer))
            })
        })
        .expect("installed same-model operations with incompatible execution and no shared projected degradation");
    let mut authority = catalogue.compiled().clone();
    let selected = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|selected| selected["groupId"] == group["groupId"])
        .unwrap();
    selected["deploymentIds"]
        .as_array_mut()
        .unwrap()
        .push(peer["deploymentId"].clone());
    // The Group's fidelity is the members' union, so only the incompatible
    // execution contract can refuse it.
    let members = [group, peer].map(|deployment| {
        let deployment = if deployment["deploymentIds"].is_array() {
            catalogue
                .deployment(deployment["deploymentIds"][0].as_str().unwrap())
                .unwrap()
        } else {
            deployment
        };
        deployment["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|operation| operation["operationId"] == group["operation"]["operationId"])
            .unwrap()
    });
    let exact = common::exact_features(catalogue, &group["operation"]["effectiveBehaviorBindings"]);
    let (admission, approvals) =
        common::group_fidelity(&members, &group["projectionContract"], &exact);
    selected["operation"]["fidelityAdmission"] = admission;
    let operation = selected["operation"].as_object_mut().unwrap();
    if approvals.is_null() {
        operation.remove("reviewedDegradationApprovals");
    } else {
        operation.insert("reviewedDegradationApprovals".into(), approvals);
    }
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let error = match CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        ..Default::default()
    }) {
        Ok(_) => panic!("accepted a later member with incompatible execution contracts"),
        Err(error) => error,
    };
    assert!(
        error
            .to_string()
            .contains("operation tuple is not derived from its members"),
        "{error}"
    );
}
