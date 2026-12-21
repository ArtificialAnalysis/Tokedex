//! Scoped engine fixture for routing and canonical execution integration tests.
#![allow(dead_code)]
use futures::StreamExt;
use tokedex_core::{
    ir::{CanonicalResponse, CanonicalResponseRequest},
    types::{ChatRequest, ChatResponse},
};
use tokedex_engine::{CallOptions, CanonicalStream, CompiledEngine, EngineError, EngineOptions};

/// Adapt reviewed catalogue facts to caller-owned fixture groups, never reserved aliases.
pub fn model_group_fixture(catalogue: &tokedex_catalogue::Catalogue) -> serde_json::Value {
    use serde_json::json;
    use tokedex_catalogue::content_digest;
    let mut compiled = catalogue.compiled().clone();
    let registry = &catalogue.registries()["modelGroupStrategy"];
    let mut groups = catalogue.model_groups().to_vec();
    for group in &mut groups {
        let id = group["publicModelId"].as_str().unwrap();
        if let Some(suffix) = id.strip_prefix("aa/") {
            group["publicModelId"] = json!(format!("fixture/{suffix}"));
            if !registry["strategies"].as_array().unwrap().iter().any(|s| {
                s["id"] == group["modelGroupStrategy"]["modelGroupStrategyId"]
                    && s["version"] == group["modelGroupStrategy"]["modelGroupStrategyVersion"]
            }) {
                let facts = &group["modelGroupStrategy"]["facts"];
                let fact = if facts.get("intelligence").is_some() {
                    Some("intelligence")
                } else if facts.get("cost-per-task").is_some() {
                    Some("price")
                } else {
                    None
                };
                adopt_installed_strategy(group, |strategy| match fact {
                    Some(fact) => strategy["facts"].get(fact).is_some(),
                    None => strategy["strategy"]["pipeline"]
                        .as_array()
                        .is_some_and(Vec::is_empty),
                });
            }
        }
    }
    compiled["modelGroups"] = json!(groups);
    compiled["modelGroupStrategies"] = json!(
        groups
            .iter()
            .map(|g| &g["modelGroupStrategy"])
            .collect::<Vec<_>>()
    );
    compiled["revisionInputs"]["modelGroupStrategyRegistryDigest"] =
        registry["contentDigest"].clone();
    let domain = "compiled-provider-configuration.v1";
    compiled["revision"] = json!(content_digest(
        &format!("{domain}/revision"),
        &compiled["revisionInputs"]
    ));
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(content_digest(&format!("{domain}/content"), &compiled));
    compiled
}

/// Collects the ids that members named in `keys` hold anywhere under `value`,
/// each as one string or as a list of strings.
pub fn collect_ids(
    value: &serde_json::Value,
    keys: &[&str],
    ids: &mut std::collections::BTreeSet<String>,
) {
    use serde_json::Value;
    match value {
        Value::Array(values) => values
            .iter()
            .for_each(|value| collect_ids(value, keys, ids)),
        Value::Object(members) => {
            for (name, value) in members {
                if keys.contains(&name.as_str()) {
                    ids.extend(value.as_str().map(str::to_owned));
                    ids.extend(
                        value
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .map(str::to_owned),
                    );
                }
                collect_ids(value, keys, ids);
            }
        }
        _ => {}
    }
}

/// Narrows `authority` to the dependency closure of the Groups and ModelGroups
/// that serve `public_model_ids`, and reseals it: those rows, every Group
/// their members, fallback rules and capability routes name, those Groups'
/// deployments, and the definitions the retained rows reference. Each retained
/// row is unchanged, so the named models route as they do in `authority`.
///
/// A test needs the whole authority when its claim reaches a row outside that
/// closure: discovery or validation of the whole catalogue, a deployment's
/// installed siblings, the providers a pin or order may name, the catalogue
/// deployments a custom model is hosted on, or the targets of a
/// provider-managed fallback, which the engine finds among every Group.
pub fn narrow_authority(authority: &mut serde_json::Value, public_model_ids: &[&str]) {
    use serde_json::{Value, json};
    use std::collections::BTreeSet;
    fn retain(authority: &mut Value, field: &str, keep: impl Fn(&Value) -> bool) {
        // Indexing would add a member the authority lacks, as null.
        if let Some(rows) = authority.get_mut(field).and_then(Value::as_array_mut) {
            rows.retain(keep);
        }
    }
    let serves = |row: &Value| {
        row["publicModelId"]
            .as_str()
            .is_some_and(|id| public_model_ids.contains(&id))
    };
    retain(authority, "modelGroups", serves);
    let mut group_ids = BTreeSet::new();
    collect_ids(&authority["modelGroups"], &["groupId"], &mut group_ids);
    let groups = authority["deploymentGroups"].as_array().unwrap();
    for id in public_model_ids {
        assert!(
            groups
                .iter()
                .chain(authority["modelGroups"].as_array().into_iter().flatten())
                .any(|row| row["publicModelId"] == *id),
            "no Group or ModelGroup serves {id}"
        );
    }
    group_ids.extend(
        groups
            .iter()
            .filter(|group| serves(group))
            .map(|group| group["groupId"].as_str().unwrap().to_owned()),
    );
    loop {
        let before = group_ids.len();
        for group in groups {
            if group_ids.contains(group["groupId"].as_str().unwrap()) {
                collect_ids(
                    &group["routing"],
                    &["groupId", "fallbackGroupIds"],
                    &mut group_ids,
                );
            }
        }
        if group_ids.len() == before {
            break;
        }
    }
    retain(authority, "deploymentGroups", |group| {
        group_ids.contains(group["groupId"].as_str().unwrap())
    });
    let mut deployment_ids = BTreeSet::new();
    collect_ids(
        &authority["deploymentGroups"],
        &["deploymentIds"],
        &mut deployment_ids,
    );
    retain(authority, "deployments", |deployment| {
        deployment_ids.contains(deployment["deploymentId"].as_str().unwrap())
    });
    for (field, owners, nested, identity) in [
        (
            "projectionContracts",
            "deploymentGroups",
            "projectionContract",
            ["projectionContractId", "projectionContractVersion"],
        ),
        (
            "routingStrategies",
            "deploymentGroups",
            "routingStrategy",
            ["routingStrategyId", "routingStrategyVersion"],
        ),
        (
            "modelGroupStrategies",
            "modelGroups",
            "modelGroupStrategy",
            ["modelGroupStrategyId", "modelGroupStrategyVersion"],
        ),
    ] {
        let owners = authority[owners].clone();
        retain(authority, field, |row| {
            owners
                .as_array()
                .into_iter()
                .flatten()
                .any(|owner| identity.iter().all(|key| owner[nested][key] == row[key]))
        });
    }
    let mut contract_ids = BTreeSet::new();
    let mut domain_ids = BTreeSet::new();
    for field in [
        "deployments",
        "deploymentGroups",
        "projectionContracts",
        "routingStrategies",
    ] {
        collect_ids(
            &authority[field],
            &["behaviorContractId"],
            &mut contract_ids,
        );
        collect_ids(&authority[field], &["parameterDomainId"], &mut domain_ids);
    }
    // A retained behavior definition brings the definitions it requires.
    loop {
        let before = contract_ids.len();
        for definition in authority["behaviorContractDefinitions"].as_array().unwrap() {
            if contract_ids.contains(definition["behaviorContractId"].as_str().unwrap()) {
                collect_ids(
                    definition,
                    &["requiredBehaviorContractIds"],
                    &mut contract_ids,
                );
            }
        }
        if contract_ids.len() == before {
            break;
        }
    }
    retain(authority, "behaviorContractDefinitions", |definition| {
        contract_ids.contains(definition["behaviorContractId"].as_str().unwrap())
    });
    retain(authority, "parameterDomainDefinitions", |definition| {
        domain_ids.contains(definition["parameterDomainId"].as_str().unwrap())
    });
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        authority
    ));
}

#[derive(Clone)]
pub struct FixtureEngine {
    engine: CompiledEngine,
    options: CallOptions,
}
impl FixtureEngine {
    pub fn new(options: EngineOptions) -> Result<Self, EngineError> {
        Ok(Self {
            engine: CompiledEngine::new(options)?,
            options: CallOptions::default(),
        })
    }
    pub fn models(&self) -> Vec<String> {
        self.engine.models()
    }
    pub fn with_options(&self, options: CallOptions) -> Self {
        Self {
            engine: self.engine.clone(),
            options,
        }
    }
    pub async fn respond(
        &self,
        request: CanonicalResponseRequest,
    ) -> Result<CanonicalResponse, EngineError> {
        self.engine
            .respond(request, self.options.clone(), false)
            .await
    }
    pub fn stream(&self, request: CanonicalResponseRequest) -> CanonicalStream {
        self.engine.stream(request, self.options.clone(), false)
    }
    pub async fn chat_create(&self, request: ChatRequest) -> Result<ChatResponse, EngineError> {
        let request = tokedex_codecs::canonical::chat::request(&request)?;
        let (response, fidelity) = self
            .engine
            .respond_with_fidelity(request, self.options.clone(), true)
            .await?;
        Ok(tokedex_codecs::canonical::chat::response(
            &response,
            Some(fidelity),
        )?)
    }
    pub fn chat_stream(
        &self,
        request: ChatRequest,
    ) -> std::pin::Pin<
        Box<dyn futures::Stream<Item = Result<tokedex_core::types::ChatDelta, EngineError>> + Send>,
    > {
        let engine = self.engine.clone();
        let options = self.options.clone();
        Box::pin(async_stream::try_stream! {
            let request = tokedex_codecs::canonical::chat::request(&request)?;
            let mut events = engine.stream_with_fidelity(request, options, true);
            let mut projection = tokedex_codecs::canonical::chat::ChatProjection::default();
            while let Some(event) = events.next().await { let event = event?; if let Some(delta) = projection.push(&event.event, event.fidelity)? { yield delta; } }
        })
    }
    pub fn chat_text(
        &self,
        request: ChatRequest,
    ) -> std::pin::Pin<Box<dyn futures::Stream<Item = Result<String, EngineError>> + Send>> {
        let engine = self.engine.clone();
        let options = self.options.clone();
        Box::pin(async_stream::try_stream! {
            let request = tokedex_codecs::canonical::chat::request(&request)?;
            let mut events = engine.stream_text_with_fidelity(request, options);
            while let Some(event) = events.next().await { if let Some(text) = tokedex_codecs::canonical::chat::delta(&event?.event)?.and_then(|delta| delta.text).filter(|s| !s.is_empty()) { yield text; } }
        })
    }
}

/// Rebinds a compiled ModelGroup to the installed reviewed strategy that `matches`
/// selects, in the shape the catalogue resolves a strategy reference into.
pub fn adopt_installed_strategy(
    model_group: &mut serde_json::Value,
    matches: impl Fn(&serde_json::Value) -> bool,
) {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let mut strategy = catalogue.registries()["modelGroupStrategy"]["strategies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|strategy| matches(strategy))
        .expect("an installed reviewed ModelGroup strategy")
        .clone();
    let fields = strategy.as_object_mut().unwrap();
    let id = fields.remove("id").unwrap();
    let version = fields.remove("version").unwrap();
    let digest = tokedex_catalogue::content_digest("strategy-tree.v1", &strategy);
    let fields = strategy.as_object_mut().unwrap();
    fields.insert("modelGroupStrategyId".into(), id);
    fields.insert("modelGroupStrategyVersion".into(), version);
    fields.insert("strategyDigest".into(), serde_json::Value::String(digest));
    model_group["modelGroupStrategy"] = strategy;
}

/// Routes files from an installed Chat Group to a hidden one on Responses.
pub fn author_file_route(
    authority: &mut serde_json::Value,
    model: &str,
    fits: impl Fn(&serde_json::Value) -> bool,
) -> (serde_json::Value, serde_json::Value) {
    use serde_json::{Value, json};
    let admits = |group: &Value, capability: &str| {
        group["capabilities"]
            .as_array()
            .is_some_and(|capabilities| capabilities.iter().any(|held| held == capability))
    };
    let groups = authority["deploymentGroups"].as_array().unwrap();
    let helper = groups
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && admits(group, "input.file")
                && admits(group, "streaming.lifecycle")
                && fits(group)
        })
        .expect("an installed Chat Group on Responses that reads files")["groupId"]
        .clone();
    let projection = groups
        .iter()
        .find(|group| group["groupId"] == helper)
        .unwrap()["projectionContract"]
        .clone();
    let source = groups
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["projectionContract"] == projection
                && admits(group, "streaming.lifecycle")
                && admits(group, "input.image")
                && !admits(group, "input.file")
        })
        .expect("an installed Chat Group that reads images but no files")
        .clone();
    let mut authored = (Value::Null, Value::Null);
    for group in authority["deploymentGroups"].as_array_mut().unwrap() {
        if group["groupId"] == source["groupId"] {
            group["publicModelId"] = json!(model);
            group["routing"]["capabilityRoutes"] =
                json!([{"capabilityId":"input.file","groupId":helper}]);
            authored.0 = group.clone();
        } else if group["groupId"] == helper {
            group["publicModelId"] = json!(model);
            group["canonicalModelId"] = source["canonicalModelId"].clone();
            group["addressable"] = json!(false);
            authored.1 = group.clone();
        }
    }
    authored
}

/// A Group's fidelity as the compiler derives it, an independent oracle for
/// tests: each member narrowed to the projection's ceiling, then the union,
/// with decisions merged at their (degradation, dialect, carrier) identity.
pub fn group_fidelity(
    members: &[&serde_json::Value],
    projection: &serde_json::Value,
    exact: &std::collections::BTreeSet<String>,
) -> (serde_json::Value, serde_json::Value) {
    use serde_json::{Value, json};
    let rows = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let ceiling = &projection["fidelityCeiling"];
    let allowed = |decision: &Value| {
        rows(&ceiling["allowedDegradationIds"]).contains(&decision["degradationId"])
            && rows(&ceiling["reportCarriers"]).iter().any(|carrier| {
                carrier["clientDialectId"] == decision["clientDialectId"]
                    && carrier["reportCarrierId"] == decision["reportCarrierId"]
            })
    };
    let promised = |d: &Value| {
        d["when"]["semanticFeatureId"]
            .as_str()
            .is_some_and(|feature| exact.contains(feature))
    };
    let key = |d: &Value| {
        ["degradationId", "clientDialectId", "reportCarrierId"]
            .map(|k| d[k].as_str().unwrap_or("").to_owned())
    };
    let merge = |into: &mut Vec<Value>, from: Vec<Value>| {
        for decision in from {
            match into.iter_mut().find(|e| key(e) == key(&decision)) {
                None => into.push(decision),
                Some(existing) if decision["defaultEligible"] != false => *existing = decision,
                Some(_) => {}
            }
        }
        into.sort_by_key(key);
    };
    let (mut strict, mut best, mut default_best) = (false, false, false);
    let mut decisions = Vec::new();
    for member in members {
        let admission = &member["fidelityAdmission"];
        let modes: Vec<_> = rows(&admission["requestModes"])
            .into_iter()
            .filter(|mode| rows(&ceiling["allowedRequestModes"]).contains(mode))
            .collect();
        let own: Vec<_> = if modes.contains(&json!("best_effort")) {
            rows(&admission["degradationDecisions"])
                .into_iter()
                .filter(|d| allowed(d) && !promised(d))
                .collect()
        } else {
            vec![]
        };
        strict |= modes.contains(&json!("strict"));
        best |= !own.is_empty();
        default_best |= admission["defaultMode"] == "best_effort"
            && own.iter().any(|d| d["defaultEligible"] != false);
        merge(&mut decisions, own);
    }
    let modes: Vec<_> = [("strict", strict), ("best_effort", best)]
        .into_iter()
        .filter(|(_, on)| *on)
        .map(|(mode, _)| json!(mode))
        .collect();
    let mut approvals = Vec::new();
    merge(
        &mut approvals,
        members
            .iter()
            .flat_map(|m| rows(&m["reviewedDegradationApprovals"]))
            .filter(|d| {
                d["clientDialectId"] == projection["clientDialectId"] && allowed(d) && !promised(d)
            })
            .collect(),
    );
    (
        json!({"defaultMode": if default_best {"best_effort"} else {"strict"}, "requestModes": modes, "degradationDecisions": decisions}),
        if approvals.is_empty() {
            Value::Null
        } else {
            json!(approvals)
        },
    )
}

/// The bundled authority with every Group's fidelity derived as the union of
/// its members', resealed, as a regenerated catalogue would carry it.
pub fn union_authority(catalogue: &tokedex_catalogue::Catalogue) -> serde_json::Value {
    let mut authority = catalogue.compiled().clone();
    rederive(catalogue, &mut authority);
    authority
}

/// Re-derive every Group's fidelity in `authority` from its members, and reseal.
pub fn rederive(catalogue: &tokedex_catalogue::Catalogue, authority: &mut serde_json::Value) {
    use serde_json::json;
    let deployments = authority["deployments"].clone();
    for group in authority["deploymentGroups"].as_array_mut().unwrap() {
        let members: Vec<_> = group["deploymentIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| {
                deployments
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|d| d["deploymentId"] == *id)
                    .unwrap()["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|o| o["operationId"] == group["operations"][0]["operationId"])
                    .unwrap()
            })
            .collect();
        let exact = exact_features(
            catalogue,
            &group["operations"][0]["effectiveBehaviorBindings"],
        );
        let (admission, approvals) = group_fidelity(&members, &group["projectionContract"], &exact);
        group["operations"][0]["fidelityAdmission"] = admission;
        let operation = group["operations"][0].as_object_mut().unwrap();
        if approvals.is_null() {
            operation.remove("reviewedDegradationApprovals");
        } else {
            operation.insert("reviewedDegradationApprovals".into(), approvals);
        }
    }
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        authority
    ));
}

/// The request features a Group's Chat controls bind to the EXACT domain alone.
pub fn exact_features(
    catalogue: &tokedex_catalogue::Catalogue,
    bindings: &serde_json::Value,
) -> std::collections::BTreeSet<String> {
    let registry = &catalogue.registries()["behaviorContract"];
    let features = [
        (
            "tools.named-function-choice",
            "operational.named-tool-choice",
        ),
        ("tools.required-choice", "operational.required-tool-choice"),
        (
            "tools.parallel-calls-disabled",
            "operational.parallel-tool-calls-false",
        ),
        ("output.json-object", "operational.json-object-format"),
        ("output.json-schema", "operational.json-schema-format"),
    ];
    let mut exact = std::collections::BTreeSet::new();
    for binding in bindings.as_array().into_iter().flatten() {
        let capability = registry["behaviorContracts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["behaviorContractId"] == binding["behaviorContractId"])
            .map(|d| d["capabilityId"].clone());
        let Some((_, feature)) = features
            .iter()
            .find(|(cap, _)| capability.as_ref().is_some_and(|c| c == cap))
        else {
            continue;
        };
        let parameters = binding["parameterBindings"].as_array();
        if parameters.is_some_and(|p| p.len() == 1)
            && registry["parameterDomains"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| {
                    d["parameterDomainId"] == binding["parameterBindings"][0]["parameterDomainId"]
                        && d["domain"]["kind"] == "enum"
                        && d["domain"]["values"] == serde_json::json!(["EXACT"])
                })
        {
            exact.insert((*feature).to_owned());
        }
    }
    exact
}
