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
                !group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            })
            .unwrap();
        let operation = &mut group["operations"][0];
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

/// The engine's refusal of the bundled authority, resealed after an edit to
/// its first Group of several members.
fn refusal_of_edited_group(edit: impl FnOnce(&mut Value)) -> String {
    let mut authority = Catalogue::bundled().unwrap().compiled().clone();
    let group = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["deploymentIds"].as_array().unwrap().len() > 1)
        .unwrap();
    edit(group);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    match CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        ..Default::default()
    }) {
        Ok(_) => panic!("accepted the edited Group"),
        Err(error) => error.to_string(),
    }
}

#[test]
fn a_group_requires_members_and_a_wire_slice() {
    let error = refusal_of_edited_group(|group| group["deploymentIds"] = json!([]));
    assert!(error.contains("group without members"), "{error}");
    let error = refusal_of_edited_group(|group| group["deploymentIds"] = json!(["?"]));
    assert!(
        error.contains("group references missing deployment"),
        "{error}"
    );
    let error = refusal_of_edited_group(|group| group["operations"] = json!([]));
    assert!(
        error.contains("compiled Group has no wire slice"),
        "{error}"
    );
    let error = refusal_of_edited_group(|group| {
        let mut members = group["deploymentIds"].clone();
        members.as_array_mut().unwrap().reverse();
        group["operations"][0]["deploymentIds"] = members;
    });
    assert!(
        error.contains("wire slice without deploymentIds"),
        "{error}"
    );
}

#[test]
fn a_group_with_two_slices_on_one_dialect_is_refused() {
    let error = refusal_of_edited_group(|group| {
        let slices = group["operations"].as_array_mut().unwrap();
        slices.push(slices[0].clone());
    });
    assert!(
        error.contains("operation tuple is not derived from its members"),
        "{error}"
    );
}

#[test]
fn a_slice_that_omits_a_member_is_refused() {
    let error = refusal_of_edited_group(|group| {
        let mut members = group["deploymentIds"].clone();
        members.as_array_mut().unwrap().pop();
        group["operations"][0]["deploymentIds"] = members;
    });
    assert!(
        error.contains("wire slice without deploymentIds"),
        "{error}"
    );
}

#[test]
fn a_slice_that_repeats_a_member_is_refused() {
    let error = refusal_of_edited_group(|group| {
        let served = group["deploymentIds"].as_array_mut().unwrap();
        let last = served.len() - 1;
        served[last] = served[0].clone();
    });
    assert!(error.contains("duplicate group member"), "{error}");
}

#[test]
fn a_slice_that_names_a_deployment_outside_its_group_is_refused() {
    let catalogue = Catalogue::bundled().unwrap();
    let error = refusal_of_edited_group(|group| {
        let outsider = catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|deployment| &deployment["deploymentId"])
            .find(|id| !group["deploymentIds"].as_array().unwrap().contains(id))
            .unwrap()
            .clone();
        group["operations"][0]["deploymentIds"] = json!([outsider]);
    });
    assert!(
        error.contains("wire slice without deploymentIds"),
        "{error}"
    );
}

#[test]
fn a_groups_wire_slices_serve_exactly_its_members() {
    let catalogue = Catalogue::bundled().unwrap();
    let groups = catalogue.compiled()["deploymentGroups"].as_array().unwrap();
    assert!(!groups.is_empty());
    for group in groups {
        let slices = group["operations"].as_array().unwrap();
        assert!(
            slices
                .iter()
                .all(|slice| slice.get("deploymentIds").is_none())
        );
        let wire = |operation: &Value| {
            ["providerDialectId", "operationId"]
                .map(|key| operation[key].as_str().unwrap().to_owned())
        };
        let members = group["deploymentIds"].as_array().unwrap();
        let mut served: Vec<_> = members
            .iter()
            .map(|id| wire(&catalogue.deployment(id.as_str().unwrap()).unwrap()["operations"][0]))
            .collect();
        served.sort();
        served.dedup();
        let mut named: Vec<_> = slices.iter().map(wire).collect();
        named.sort();
        assert_eq!(named, served, "{}", group["groupId"]);
    }
}

#[test]
fn a_deployment_with_two_operations_is_refused() {
    let mut authority = Catalogue::bundled().unwrap().compiled().clone();
    let operations = authority["deployments"][0]["operations"]
        .as_array_mut()
        .unwrap();
    let mut second = operations[0].clone();
    second["operationId"] = json!("responses");
    operations.push(second);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let Err(error) = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        ..Default::default()
    }) else {
        panic!("accepted a deployment with two operations");
    };
    assert!(
        error
            .to_string()
            .contains("has 2 operations; it serves exactly one"),
        "{error}"
    );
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
                .find(|operation| operation["operationId"] == group["operations"][0]["operationId"])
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
            .find(|operation| operation["operationId"] == group["operations"][0]["operationId"])
            .unwrap()
    });
    let exact = common::exact_features(
        catalogue,
        &group["operations"][0]["effectiveBehaviorBindings"],
    );
    let (admission, approvals) =
        common::group_fidelity(&members, &group["projectionContract"], &exact);
    selected["operations"][0]["fidelityAdmission"] = admission;
    let operation = selected["operations"][0].as_object_mut().unwrap();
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
