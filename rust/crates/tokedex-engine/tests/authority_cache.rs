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
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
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
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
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
                && g["operations"][0]["nativeOperationId"] == "openai.chat-completions.create"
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
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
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
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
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

fn is_standalone_chat_group(group: &Value) -> bool {
    group["enabled"] == true
        && group["addressable"] != false
        && group["clientDialectId"] == "openai.chat-completions"
        && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
        && group["deploymentIds"].as_array().unwrap().len() == 1
        && group["routing"]["fallbackRules"]
            .as_array()
            .unwrap()
            .is_empty()
        && group["routing"]["capabilityRoutes"]
            .as_array()
            .is_none_or(Vec::is_empty)
}

fn selected_authority() -> (Value, Value) {
    let mut source = common::model_group_fixture(Catalogue::bundled().unwrap());
    let selected = source["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| is_standalone_chat_group(group))
        .expect("installed standalone Chat Group");
    selected["publicModelId"] = json!("fixture-subset-authority");

    // Keep one complete authored ModelGroup for each installed strategy so all
    // registry identities remain present.
    let mut models = vec!["fixture-subset-authority"];
    models.extend(
        source["modelGroupStrategies"]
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
                        common::collect_ids(&group["models"], &["groupId"], &mut ids);
                        (ids.len(), group["modelGroupId"].as_str().unwrap())
                    })
                    .expect("authored Group for every installed strategy")["publicModelId"]
                    .as_str()
                    .unwrap()
            }),
    );
    let mut subset = source.clone();
    common::narrow_authority(&mut subset, &models);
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

// The installed authority carries no ModelGroups, so narrowing it must add
// none. One standalone Chat Group is authored to fall back to another.
fn fallback_authority() -> (Value, Value) {
    let mut source = Catalogue::bundled().unwrap().compiled().clone();
    let mut standalone = source["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .filter(|group| is_standalone_chat_group(group));
    let root = standalone.next().expect("installed standalone Chat Group");
    let fallback = standalone.next().expect("a second standalone Chat Group");
    let group_ids = [&*root, &*fallback].map(|group| group["groupId"].as_str().unwrap().to_owned());
    root["publicModelId"] = json!("fixture-fallback-authority");
    root["routing"]["fallbackRules"] = json!([
        {"failureClassId":"provider-unavailable","fallbackGroupIds":[fallback["groupId"]]}
    ]);
    root["routing"]["maxRequestNativeAttempts"] = json!(2);
    let mut subset = source.clone();
    common::narrow_authority(&mut subset, &["fixture-fallback-authority"]);
    let members = |authority: &Value| -> BTreeSet<String> {
        authority.as_object().unwrap().keys().cloned().collect()
    };
    assert_eq!(
        members(&subset),
        members(&source),
        "narrowing leaves a member the authority lacks absent"
    );
    let retained: BTreeSet<_> = subset["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| group["groupId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(retained, BTreeSet::from(group_ids));
    (seal(source), subset)
}

#[derive(Default)]
struct Recorded {
    requests: Mutex<Vec<Value>>,
    unavailable_attempts: usize,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let streaming = request.body["stream"] == true;
        let mut requests = self.requests.lock().unwrap();
        requests.push(request.body);
        if requests.len() <= self.unavailable_attempts {
            return Ok(HttpResponse::bytes(503, "{}"));
        }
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

/// The wire requests one answered Chat call to `model` sends under `authority`,
/// when the provider is unavailable for the first `unavailable_attempts`.
async fn chat_wire_requests(
    authority: &Value,
    model: &str,
    stream: bool,
    unavailable_attempts: usize,
) -> Vec<Value> {
    let recorded = Arc::new(Recorded {
        unavailable_attempts,
        ..Default::default()
    });
    let router = Router::new(RouterOptions {
        authority: Some(authority.clone()),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(recorded.clone()),
        ..Default::default()
    })
    .expect("a sealed installed dependency subset is valid public authority");
    let request = ChatRequest::builder()
        .model(model)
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
    recorded.requests.lock().unwrap().clone()
}

#[tokio::test]
async fn sealed_compiled_subsets_preserve_public_buffered_and_streamed_execution() {
    let (full, subset) = selected_authority();
    for stream in [false, true] {
        let whole = chat_wire_requests(&full, "fixture-subset-authority", stream, 0).await;
        let narrowed = chat_wire_requests(&subset, "fixture-subset-authority", stream, 0).await;
        assert_eq!(whole.len(), 1);
        assert_eq!(
            whole, narrowed,
            "narrowing authority changes no wire behavior"
        );
    }
}

#[tokio::test]
async fn narrowed_authority_keeps_the_groups_a_fallback_rule_names() {
    let (full, subset) = fallback_authority();
    for stream in [false, true] {
        let whole = chat_wire_requests(&full, "fixture-fallback-authority", stream, 1).await;
        let narrowed = chat_wire_requests(&subset, "fixture-fallback-authority", stream, 1).await;
        assert_eq!(whole.len(), 2, "the fallback Group answers");
        assert_eq!(
            whole, narrowed,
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
