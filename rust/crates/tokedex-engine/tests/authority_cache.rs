//! Reusing an authority never trusts its claimed digest or shares mutable host state.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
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
#[test]
fn admitted_authority_snapshot_cannot_mask_tampering_or_share_credentials() {
    let authority = Catalogue::bundled().unwrap().compiled().clone();
    let ready = Router::new(RouterOptions {
        authority: Some(authority.clone()),
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        ..Default::default()
    })
    .unwrap();
    assert!(!ready.models().is_empty());
    let unavailable = Router::new(RouterOptions {
        authority: Some(authority.clone()),
        credentials: Some(Arc::new(|_| None)),
        ..Default::default()
    })
    .unwrap();
    assert!(unavailable.models().is_empty());
    let mut tampered = authority.clone();
    tampered["deployments"][0]["limits"]["maxOutputTokens"] = json!(1);
    assert!(
        Router::new(RouterOptions {
            authority: Some(tampered),
            ..Default::default()
        })
        .is_err(),
        "an earlier cache hit cannot authorize edited content bearing the same seal"
    );
    let accepted = Router::new(RouterOptions {
        authority: Some(authority.clone()),
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(accepted.models(), ready.models());
    assert_eq!(authority, Catalogue::bundled().unwrap().compiled().clone());
}

fn seal(mut authority: Value) -> Value {
    authority["revision"] = json!(content_digest(
        "compiled-provider-configuration.v1/revision",
        &authority["revisionInputs"]
    ));
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    authority
}

#[test]
fn narrowed_batch_transport_changes_discovery_and_planning_without_rebinding_endpoints() {
    use tokedex_engine::{CompiledEngine, EngineError, GatewayErrorKind};
    let bundled = Catalogue::bundled().unwrap();
    let group = bundled.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["discovery"]["listed"] == true
                && g["deploymentIds"].as_array().unwrap().len() == 1
                && g["operation"]["nativeOperationId"] == "openai.chat-completions.create"
                && bundled
                    .deployment(g["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|d| {
                        d["nativeBatch"]["status"] == "supported"
                            && d["nativeBatchTransport"]["driverId"] == "openai-files"
                            && d["enabled"] == true
                            && d.get("wireModelId").is_none()
                    })
        })
        .expect("listed single-member Group with reviewed file Batch");
    let model = group["publicModelId"].as_str().unwrap();
    let dialect = group["clientDialectId"].as_str().unwrap();
    let engine = |transport: Option<Value>| {
        let mut authority = bundled.compiled().clone();
        let deployment = authority["deployments"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|d| d["deploymentId"] == group["deploymentIds"][0])
            .unwrap();
        if let Some(t) = transport {
            deployment["nativeBatchTransport"] = t;
        } else {
            deployment
                .as_object_mut()
                .unwrap()
                .remove("nativeBatchTransport");
        }
        CompiledEngine::new(RouterOptions {
            authority: Some(seal(authority)),
            credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
            ..Default::default()
        })
    };
    let installed = &bundled
        .deployment(group["deploymentIds"][0].as_str().unwrap())
        .unwrap()["nativeBatchTransport"];
    let admitted = engine(Some(installed.clone()))
        .unwrap()
        .batch_target(model, dialect, "chat.completions", None, None, None)
        .unwrap();
    assert_eq!(admitted.base_path, installed["basePath"]);
    assert_eq!(
        json!(admitted.file_request_path),
        installed["operations"][0]["fileRequestPath"]
    );
    let mut narrowed = installed.clone();
    narrowed["operations"] = json!([]);
    {
        let engine = engine(None).unwrap();
        assert!(
            matches!(engine.batch_target(model, dialect, "chat.completions", None, None, None),Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::UnsupportedRequest)
        );
        let rows = engine.model_rows();
        let row = rows
            .iter()
            .find(|row| row["id"] == model && row["client_dialect_id"] == dialect)
            .unwrap();
        assert!(row["native_batch"].as_array().unwrap().contains(&json!({"operation":"chat.completions","available":false,"status":"supported","unavailableReason":"batch-configuration-unavailable"})));
    }
    assert!(engine(Some(narrowed)).is_err());
    let mut changed = installed.clone();
    changed["operations"][0]["fileRequestPath"] = json!("/fixture-path");
    assert!(
        matches!(engine(Some(changed)),Err(EngineError::Gateway(e)) if e.kind == GatewayErrorKind::Configuration)
    );
}

#[test]
fn regional_batch_target_uses_only_the_installed_host_template() {
    use tokedex_engine::CompiledEngine;

    let catalogue = Catalogue::bundled().unwrap();
    let (group, deployment) = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| {
            g["enabled"] == true
                && g["discovery"]["listed"] == true
                && g["clientDialectId"] == "openai.chat-completions"
        })
        .find_map(|g| {
            g["deploymentIds"].as_array()?.iter().find_map(|id| {
                let d = catalogue.deployment(id.as_str()?)?;
                (d["nativeBatchTransport"]["originPolicy"].is_object()
                    && d["nativeBatch"]["status"] == "supported"
                    && d["enabled"] == true)
                    .then_some((g, d))
            })
        })
        .expect("listed regional file Batch deployment");
    let model = group["publicModelId"].as_str().unwrap();
    let dialect = group["clientDialectId"].as_str().unwrap();
    let id = deployment["deploymentId"].as_str().unwrap();
    let template = deployment["nativeBatchTransport"]["originPolicy"]["regionalHostTemplate"]
        .as_str()
        .unwrap();
    let regional = format!("https://{}", template.replace("{region}", "ap-12"));
    let engine = |origin: &str, authority: Option<Value>| {
        CompiledEngine::new(RouterOptions {
            authority,
            credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
            xiaomi_batch_origin: Some(origin.to_owned()),
            ..Default::default()
        })
    };
    let admitted = |origin: &str| {
        engine(origin, None)
            .unwrap()
            .batch_target(model, dialect, "chat.completions", Some(id), None, None)
            .is_ok()
    };
    assert!(admitted(&regional));
    for invalid in [
        format!("{regional}/"),
        format!("{regional}:443"),
        format!("{regional}.foreign.invalid"),
        format!("{regional}\n"),
        regional.replace("ap-12", ""),
        regional.replace("ap-12", "a.b"),
        regional.replace("ap-12", "CN"),
        regional.replace("https://", "https://user@"),
    ] {
        assert!(!admitted(&invalid), "{invalid:?}");
    }
    let mut authority = catalogue.compiled().clone();
    let target = authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["deploymentId"] == id)
        .unwrap();
    target["nativeBatchTransport"]["originPolicy"]["regionalHostTemplate"] =
        json!("jobs-{region}.foreign.invalid");
    assert!(
        engine(
            "https://jobs-fixture.foreign.invalid",
            Some(seal(authority))
        )
        .is_err()
    );
}

fn collect_ids(value: &Value, key: &str, ids: &mut BTreeSet<String>) {
    match value {
        Value::Array(values) => {
            for value in values {
                collect_ids(value, key, ids);
            }
        }
        Value::Object(members) => {
            for (name, value) in members {
                if name == key {
                    if let Some(id) = value.as_str() {
                        ids.insert(id.into());
                    } else if let Some(values) = value.as_array() {
                        ids.extend(values.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                }
                collect_ids(value, key, ids);
            }
        }
        _ => {}
    }
}

fn selected_authority() -> (Value, Value) {
    let mut source = common::model_group_fixture(Catalogue::bundled().unwrap());
    let selected = source["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operation"]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && group["routing"]["fallbackRules"]
                    .as_array()
                    .unwrap()
                    .is_empty()
                && group["routing"]["capabilityRoutes"]
                    .as_array()
                    .is_none_or(Vec::is_empty)
        })
        .expect("installed standalone Chat Group");
    selected["publicModelId"] = json!("fixture-subset-authority");
    let mut group_ids = BTreeSet::from([selected["groupId"].as_str().unwrap().to_owned()]);

    // Keep one complete authored ModelGroup for each installed strategy so all
    // registry identities remain present, then close its Group references.
    let model_groups = source["modelGroupStrategies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|strategy| {
            source["modelGroups"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|group| group["modelGroupStrategy"] == *strategy)
                .min_by_key(|group| {
                    let mut ids = BTreeSet::new();
                    collect_ids(&group["models"], "groupId", &mut ids);
                    (ids.len(), group["modelGroupId"].as_str().unwrap())
                })
                .expect("authored Group for every installed strategy")
                .clone()
        })
        .collect::<Vec<_>>();
    collect_ids(&json!(model_groups), "groupId", &mut group_ids);
    loop {
        let before = group_ids.len();
        for group in source["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|group| group_ids.contains(group["groupId"].as_str().unwrap()))
            .cloned()
            .collect::<Vec<_>>()
        {
            collect_ids(&group["routing"], "groupId", &mut group_ids);
            collect_ids(&group["routing"], "fallbackGroupIds", &mut group_ids);
        }
        if before == group_ids.len() {
            break;
        }
    }
    let groups = source["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|group| group_ids.contains(group["groupId"].as_str().unwrap()))
        .cloned()
        .collect::<Vec<_>>();
    let deployment_ids = groups
        .iter()
        .flat_map(|group| group["deploymentIds"].as_array().unwrap())
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    let deployments = source["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| deployment_ids.contains(deployment["deploymentId"].as_str().unwrap()))
        .cloned()
        .collect::<Vec<_>>();
    let mut subset = source.clone();
    subset["deploymentGroups"] = json!(groups);
    subset["deployments"] = json!(deployments);
    subset["modelGroups"] = json!(model_groups);
    for (field, nested) in [
        ("projectionContracts", "projectionContract"),
        ("routingStrategies", "routingStrategy"),
    ] {
        subset[field] = json!(
            source[field]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| groups.iter().any(|group| group[nested] == **row))
                .cloned()
                .collect::<Vec<_>>()
        );
    }
    let mut contracts = BTreeSet::new();
    let mut domains = BTreeSet::new();
    let bindings = json!([
        groups,
        deployments,
        subset["projectionContracts"],
        subset["routingStrategies"]
    ]);
    collect_ids(&bindings, "behaviorContractId", &mut contracts);
    collect_ids(&bindings, "parameterDomainId", &mut domains);
    for (field, id, selected) in [
        (
            "behaviorContractDefinitions",
            "behaviorContractId",
            contracts,
        ),
        ("parameterDomainDefinitions", "parameterDomainId", domains),
    ] {
        subset[field] = json!(
            source[field]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| selected.contains(row[id].as_str().unwrap()))
                .cloned()
                .collect::<Vec<_>>()
        );
    }
    assert_eq!(subset["revisionInputs"], source["revisionInputs"]);
    assert!(
        subset["parameterDomainDefinitions"]
            .as_array()
            .unwrap()
            .len()
            < source["parameterDomainDefinitions"]
                .as_array()
                .unwrap()
                .len(),
        "the fixture must exercise a strict dependency subset"
    );
    (seal(source), seal(subset))
}

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let streaming = request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            if streaming {
                format!(
                    "data: {}\n\ndata: [DONE]\n\n",
                    json!({"id":"fixture-response","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
                )
            } else {
                json!({"id":"fixture-response","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string()
            },
        ))
    }
}

#[tokio::test]
async fn sealed_compiled_subsets_preserve_public_buffered_and_streamed_execution() {
    let (full, subset) = selected_authority();
    for stream in [false, true] {
        let mut requests = vec![];
        for authority in [&full, &subset] {
            let recorded = Arc::new(Recorded::default());
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
                transport: Some(recorded.clone()),
                ..Default::default()
            })
            .expect("a sealed installed dependency subset is valid public authority");
            let request = ChatRequest::builder()
                .model("fixture-subset-authority")
                .messages(vec![Message::User {
                    content: MessageContent::Text("hello".into()),
                }])
                .build();
            if stream {
                let deltas = router
                    .chat_stream(request)
                    .collect::<Vec<_>>()
                    .await
                    .into_iter()
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap();
                assert_eq!(
                    deltas
                        .iter()
                        .filter_map(|delta| delta.text.as_deref())
                        .collect::<String>(),
                    "ready"
                );
            } else {
                assert_eq!(router.chat_create(request).await.unwrap().text, "ready");
            }
            let calls = recorded.0.lock().unwrap();
            assert_eq!(calls.len(), 1);
            requests.push(calls[0].clone());
        }
        assert_eq!(
            requests[0], requests[1],
            "narrowing authority changes no wire behavior"
        );
    }
}

#[test]
fn sealed_compiled_subsets_reject_changed_missing_and_duplicate_definition_rows() {
    let (_, subset) = selected_authority();
    for field in ["behaviorContractDefinitions", "parameterDomainDefinitions"] {
        for mutation in ["changed", "missing", "duplicate"] {
            let mut authority = subset.clone();
            let definitions = authority[field].as_array_mut().unwrap();
            match mutation {
                "changed" => {
                    let property = if field == "behaviorContractDefinitions" {
                        "capabilityId"
                    } else {
                        "parameterId"
                    };
                    definitions[0][property] = json!("fixture.untrusted");
                }
                "missing" => {
                    definitions.remove(0);
                }
                "duplicate" => {
                    definitions.push(definitions[0].clone());
                }
                _ => unreachable!(),
            }
            let error = Router::new(RouterOptions {
                authority: Some(seal(authority)),
                ..Default::default()
            }).err().expect("a fresh seal never authorizes changed, missing, or duplicate installed definitions");
            assert!(
                error.to_string().contains("definition"),
                "{field}/{mutation}: {error}"
            );
        }
    }
    let mut authority = subset;
    authority["revisionInputs"]["behaviorContractRegistry"]["contentDigest"] =
        json!("sha256:fixture-uninstalled-registry");
    assert!(
        Router::new(RouterOptions {
            authority: Some(seal(authority)),
            ..Default::default()
        })
        .is_err()
    );
}
