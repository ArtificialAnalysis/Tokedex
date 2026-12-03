//! Reviewed catalogue data shared by native providers and compiled execution.
//! This crate has no dependency on a provider, engine, SDK or gateway.

use std::collections::BTreeSet;
use std::sync::OnceLock;

mod model_metadata;
mod resolved_routers;
pub use model_metadata::validate_model_metadata;

use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error)]
#[error("invalid compiled catalogue: {0}")]
pub struct CatalogueError(pub String);

#[derive(Clone, Debug)]
pub struct Catalogue {
    runtime: Value,
    facts: Value,
    model_groups: Vec<Value>,
}

fn fail(message: impl Into<String>) -> CatalogueError {
    CatalogueError(message.into())
}

/// Canonical semantic JSON bytes used by the reviewed artifact hashes.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(members) => {
            let mut keys: Vec<_> = members.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|key| format!(
                        "{}:{}",
                        serde_json::to_string(key).expect("JSON key"),
                        canonical_json(&members[key])
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        Value::Number(number) => {
            let number = number.as_f64().expect("finite JSON number");
            if number == 0.0 {
                return "0".into();
            }
            let encoded = serde_json::to_string(&number).expect("finite JSON number");
            canonical_number(&encoded)
        }
        _ => value.to_string(),
    }
}

fn canonical_number(encoded: &str) -> String {
    let (mantissa, exponent) = encoded
        .split_once(['e', 'E'])
        .map_or((encoded, 0), |(a, b)| {
            (a, b.parse::<i32>().expect("JSON exponent"))
        });
    let negative = mantissa.starts_with('-');
    let mantissa = mantissa.trim_start_matches('-');
    let decimal = mantissa.find('.').unwrap_or(mantissa.len()) as i32 + exponent;
    let mut digits = mantissa.replace('.', "");
    while digits.ends_with('0') && digits.len() > 1 {
        digits.pop();
    }
    let leading = digits.bytes().take_while(|byte| *byte == b'0').count();
    digits.drain(..leading);
    let decimal = decimal - leading as i32;
    let sign = if negative { "-" } else { "" };
    if decimal > 0 && decimal <= 21 {
        let split = decimal as usize;
        if split >= digits.len() {
            format!("{sign}{digits}{}", "0".repeat(split - digits.len()))
        } else {
            format!("{sign}{}.{}", &digits[..split], &digits[split..])
        }
    } else if decimal <= 0 && decimal > -6 {
        format!("{sign}0.{}{digits}", "0".repeat((-decimal) as usize))
    } else {
        let exponent = decimal - 1;
        let suffix = if digits.len() > 1 {
            format!(".{}", &digits[1..])
        } else {
            String::new()
        };
        format!(
            "{sign}{}{suffix}e{}{exponent}",
            &digits[..1],
            if exponent >= 0 { "+" } else { "" }
        )
    }
}

pub fn content_digest(domain: &str, value: &Value) -> String {
    let mut hash = Sha256::new();
    hash.update(b"aa-router-provider-configuration\0");
    hash.update(domain.as_bytes());
    hash.update(b"\0");
    hash.update(canonical_json(value).as_bytes());
    format!("sha256:{:x}", hash.finalize())
}

pub fn validate_artifact(domain: &str, artifact: &Value) -> Result<(), CatalogueError> {
    let mut members = artifact
        .as_object()
        .ok_or_else(|| fail(format!("{domain} is not an object")))?
        .clone();
    let expected = members
        .remove("contentDigest")
        .ok_or_else(|| fail(format!("{domain} lacks contentDigest")))?;
    if artifact["revision"]
        != content_digest(&format!("{domain}/revision"), &artifact["revisionInputs"])
    {
        return Err(fail(format!("{domain} revision mismatch")));
    }
    if expected != content_digest(&format!("{domain}/content"), &Value::Object(members)) {
        return Err(fail(format!("{domain} content digest mismatch")));
    }
    Ok(())
}

impl Catalogue {
    pub fn canonical_ir() -> Result<&'static Value, CatalogueError> {
        static SCHEMA: OnceLock<Result<Value, String>> = OnceLock::new();
        SCHEMA
            .get_or_init(|| {
                let schema: Value = serde_json::from_str(include_str!(concat!(
                    env!("OUT_DIR"),
                    "/canonical-ir.v1.json"
                )))
                .map_err(|e| e.to_string())?;
                validate_artifact("canonical-ir.v1", &schema).map_err(|e| e.to_string())?;
                let runtime: Value = serde_json::from_str(include_str!(concat!(
                    env!("OUT_DIR"),
                    "/runtime.v1.json"
                )))
                .map_err(|e| e.to_string())?;
                if schema["revisionInputs"]["runtimeDigest"]
                    != content_digest("compiled-catalogue-runtime.v1", &runtime)
                {
                    return Err("canonical schema runtime link mismatch".into());
                }
                Ok(schema)
            })
            .as_ref()
            .map_err(|error| fail(error.clone()))
    }
    pub fn parse(runtime: Value, facts: Value) -> Result<Self, CatalogueError> {
        if facts["revisionInputs"]["runtimeDigest"]
            != content_digest("compiled-catalogue-runtime.v1", &runtime)
        {
            return Err(fail("provider facts runtime link mismatch"));
        }
        Self::parse_runtime(runtime, facts)
    }
    pub fn with_compiled(&self, compiled: Value) -> Result<Self, CatalogueError> {
        let mut runtime = self.runtime.clone();
        runtime["compiled"] = compiled;
        let parsed = Self::parse_runtime(runtime, self.facts.clone())?;
        if list(parsed.compiled(), "deploymentGroups")?
            .iter()
            .chain(
                parsed.compiled()["modelGroups"]
                    .as_array()
                    .into_iter()
                    .flatten(),
            )
            .any(|row| resolved_routers::reserved_address(&row["publicModelId"]))
        {
            return Err(fail(
                "explicit authority cannot serve a reserved router address",
            ));
        }
        Ok(parsed)
    }
    fn parse_runtime(mut runtime: Value, facts: Value) -> Result<Self, CatalogueError> {
        if runtime["schemaVersion"] != "compiled-catalogue-runtime.v1" {
            return Err(fail("unsupported runtime schema"));
        }
        runtime["compiled"] = hydrate_compiled(&runtime["compiled"], &runtime["registries"])?;
        let compiled = &runtime["compiled"];
        if compiled["schemaVersion"] != "compiled-provider-configuration.v1" {
            return Err(fail("unsupported compiled schema"));
        }
        validate_artifact("compiled-provider-configuration.v1", compiled)?;
        let has_model_groups = compiled.get("modelGroups").is_some();
        // A compiler that is given a registry pins it even when no inline ModelGroup uses it.
        let pins_model_group_registry = compiled["revisionInputs"]
            .get("modelGroupStrategyRegistryDigest")
            .is_some();
        if has_model_groups != compiled.get("modelGroupStrategies").is_some()
            || (has_model_groups && !pins_model_group_registry)
        {
            return Err(fail(
                "compiled ModelGroups, strategies and registry digest must appear together",
            ));
        }
        if let Some(metadata) = runtime.get("modelMetadata") {
            validate_artifact("model-metadata.v3", metadata)?;
            validate_model_metadata(metadata)?;
            if string(&metadata["revisionInputs"], "projectionDigest")?
                != string(&compiled["revisionInputs"], "selectorDigest")?
            {
                return Err(fail("model metadata projection digest mismatch"));
            }
        }
        for (name, domain, reference) in [
            (
                "adapter",
                "adapter-registry-snapshot.v1",
                "adapterRegistryDigest",
            ),
            (
                "behaviorContract",
                "behavior-contract-registry-snapshot.v1",
                "behaviorContractRegistry",
            ),
            (
                "projectionContract",
                "projection-contract-registry-snapshot.v1",
                "projectionContractRegistryDigest",
            ),
            (
                "routingStrategy",
                "routing-strategy-registry-snapshot.v1",
                "routingStrategyRegistryDigest",
            ),
            (
                "modelGroupStrategy",
                "model-group-strategy-registry-snapshot.v1",
                "modelGroupStrategyRegistryDigest",
            ),
        ] {
            if name == "modelGroupStrategy" && !pins_model_group_registry {
                if let Some(registry) = runtime["registries"].get(name) {
                    validate_artifact(domain, registry)?;
                }
                continue;
            }
            let registry = &runtime["registries"][name];
            validate_artifact(domain, registry)?;
            let linked = if name == "behaviorContract" {
                &compiled["revisionInputs"][reference]["contentDigest"]
            } else {
                &compiled["revisionInputs"][reference]
            };
            if linked != &registry["contentDigest"] {
                return Err(fail(format!("{name} registry link mismatch")));
            }
        }
        let mut ids = BTreeSet::new();
        for deployment in list(compiled, "deployments")? {
            let id = string(deployment, "deploymentId")?;
            if !ids.insert(id) {
                return Err(fail("duplicate deployment id"));
            }
            string(deployment, "providerApiOrigin")?;
            string(deployment, "upstreamModelId")?;
        }
        let mut groups = BTreeSet::new();
        for group in list(compiled, "deploymentGroups")? {
            if !groups.insert(string(group, "groupId")?) {
                return Err(fail("duplicate group id"));
            }
            for id in list(group, "deploymentIds")? {
                if !id.as_str().is_some_and(|id| ids.contains(id)) {
                    return Err(fail("group references missing deployment"));
                }
            }
        }
        if facts["schemaVersion"] != "sdk-provider-facts.v1" {
            return Err(fail("unsupported provider facts schema"));
        }
        validate_artifact("sdk-provider-facts.v1", &facts)?;
        let model_groups = compiled["modelGroups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| !resolved_routers::reserved_address(&row["publicModelId"]))
            .cloned()
            .collect();
        Ok(Self {
            runtime,
            facts,
            model_groups,
        })
    }

    pub fn bundled() -> Result<&'static Self, CatalogueError> {
        static CATALOGUE: OnceLock<Result<Catalogue, String>> = OnceLock::new();
        CATALOGUE
            .get_or_init(|| {
                let runtime = serde_json::from_str(include_str!(concat!(
                    env!("OUT_DIR"),
                    "/runtime.v1.json"
                )))
                .map_err(|e| e.to_string())?;
                let facts = serde_json::from_str(include_str!(concat!(
                    env!("OUT_DIR"),
                    "/provider-facts.v1.json"
                )))
                .map_err(|e| e.to_string())?;
                let mut catalogue = Self::parse(runtime, facts).map_err(|e| e.to_string())?;
                let bytes = include_str!(concat!(env!("OUT_DIR"), "/resolved-routers.v1.json"));
                let sidecar = if bytes.is_empty() {
                    None
                } else {
                    Some(serde_json::from_str(bytes).map_err(|e| e.to_string())?)
                };
                catalogue.model_groups.extend(
                    resolved_routers::admit(&catalogue, sidecar.as_ref())
                        .map_err(|e| e.to_string())?,
                );
                Ok(catalogue)
            })
            .as_ref()
            .map_err(|e| fail(e.clone()))
    }

    pub fn runtime(&self) -> &Value {
        &self.runtime
    }
    pub fn compiled(&self) -> &Value {
        &self.runtime["compiled"]
    }
    pub fn model_groups(&self) -> &[Value] {
        &self.model_groups
    }
    pub fn registries(&self) -> &Value {
        &self.runtime["registries"]
    }
    pub fn facts(&self) -> &Value {
        &self.facts
    }
    pub fn deployment(&self, id: &str) -> Option<&Value> {
        self.compiled()["deployments"]
            .as_array()?
            .iter()
            .find(|d| d["deploymentId"] == id)
    }
    pub fn model_fact<'a>(&'a self, provider: &str, key: &str, model: &str) -> Option<&'a Value> {
        self.facts[provider][key]
            .as_array()?
            .iter()
            .find(|row| row[0] == model)
            .map(|row| &row[1])
    }
    pub fn anthropic_model<'a>(&'a self, model: &'a str) -> &'a str {
        self.model_fact("anthropic", "aliases", model)
            .and_then(Value::as_str)
            .unwrap_or(model)
    }
    pub fn anthropic_max_output_tokens(&self, model: &str) -> Option<u64> {
        self.model_fact("anthropic", "ceilings", self.anthropic_model(model))
            .and_then(Value::as_u64)
    }
    pub fn anthropic_messages_wire(&self, model: &str) -> Option<&Value> {
        self.model_fact("anthropic", "messagesWire", self.anthropic_model(model))
    }
    pub fn google_thinking_levels(&self, model: &str) -> Option<&Vec<Value>> {
        self.model_fact("google", "thinkingLevels", model)
            .and_then(Value::as_array)
    }
    /// The generation controls the catalogue reviews a Gemini model as refusing.
    pub fn google_refused_controls(&self, model: &str) -> Vec<&str> {
        self.model_fact("google", "refusedControls", model)
            .and_then(Value::as_array)
            .map(|controls| controls.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    }
}

fn registry_entry<'a>(
    entries: &'a Value,
    id: &str,
    version: Option<&str>,
    id_key: &str,
    version_key: &str,
) -> Result<&'a Value, CatalogueError> {
    let rows = entries
        .as_array()
        .ok_or_else(|| fail("registry list missing"))?;
    let matching: Vec<_> = rows
        .iter()
        .filter(|row| row[id_key] == id && version.is_none_or(|v| row[version_key] == v))
        .collect();
    if matching.len() != 1 {
        return Err(fail(format!(
            "missing or ambiguous registry reference {id}"
        )));
    }
    Ok(matching[0])
}

fn resolve_approval(
    registries: &Value,
    deployment: &Value,
    operation_id: &str,
    reference: &Value,
) -> Result<Value, CatalogueError> {
    let reference = reference
        .as_array()
        .filter(|v| v.len() == 3)
        .ok_or_else(|| fail("invalid approval reference"))?;
    let manifest = registry_entry(
        &registries["adapter"]["manifests"],
        string(&deployment["adapterManifestRef"], "adapterId")?,
        Some(string(&deployment["adapterManifestRef"], "adapterVersion")?),
        "adapterId",
        "adapterVersion",
    )?;
    if manifest["trustedImplementationId"] != deployment["trustedImplementationId"] {
        return Err(fail("approval implementation mismatch"));
    }
    let operation = registry_entry(
        &manifest["operations"],
        operation_id,
        None,
        "operationId",
        "",
    )?;
    if !list(operation, "reportCarriers")?.iter().any(|carrier| {
        carrier["clientDialectId"] == reference[1] && carrier["reportCarrierId"] == reference[2]
    }) {
        return Err(fail("unknown approval report carrier"));
    }
    let mut rule = registry_entry(
        &operation["degradationRules"],
        reference[0]
            .as_str()
            .ok_or_else(|| fail("invalid degradation id"))?,
        None,
        "degradationId",
        "",
    )?
    .clone();
    rule["clientDialectId"] = reference[1].clone();
    rule["reportCarrierId"] = reference[2].clone();
    Ok(rule)
}

fn hydrate_operation(
    operation: &Value,
    deployment: &Value,
    registries: &Value,
) -> Result<Value, CatalogueError> {
    let mut hydrated = operation.clone();
    let operation_id = string(operation, "operationId")?;
    if let Some(references) = operation.get("reviewedDegradationApprovalRefs") {
        let approvals = references
            .as_array()
            .ok_or_else(|| fail("invalid approval references"))?
            .iter()
            .map(|reference| resolve_approval(registries, deployment, operation_id, reference))
            .collect::<Result<Vec<_>, _>>()?;
        hydrated
            .as_object_mut()
            .expect("operation")
            .remove("reviewedDegradationApprovalRefs");
        hydrated["reviewedDegradationApprovals"] = Value::Array(approvals);
    }
    let decisions = list(&operation["fidelityAdmission"], "degradationDecisions")?
        .iter()
        .map(|reference| resolve_approval(registries, deployment, operation_id, reference))
        .collect::<Result<Vec<_>, _>>()?;
    hydrated["fidelityAdmission"]["degradationDecisions"] = Value::Array(decisions);
    Ok(hydrated)
}

/// A Group's decisions and approvals are the union of its members', so each
/// reference resolves against the members that declare it. Where they differ
/// only in default eligibility, the eligible one is the Group's, as the
/// compiler merges them.
fn hydrate_group_operation(
    operation: &Value,
    group: &Value,
    first: &Value,
    deployments: &[Value],
    registries: &Value,
) -> Result<Value, CatalogueError> {
    let operation_id = string(operation, "operationId")?;
    let members: Vec<&Value> = list(group, "deploymentIds")?
        .iter()
        .filter_map(|id| deployments.iter().find(|d| d["deploymentId"] == *id))
        .filter_map(|deployment| {
            list(deployment, "operations")
                .ok()?
                .iter()
                .find(|member| member["operationId"] == operation["operationId"])
        })
        .collect();
    let resolve = |reference: &Value, rows: fn(&Value) -> &Value| {
        let declaring: Vec<&Value> = members
            .iter()
            .filter_map(|member| {
                rows(member).as_array()?.iter().find(|decision| {
                    reference.as_array().is_some_and(|key| {
                        key.len() == 3
                            && decision["degradationId"] == key[0]
                            && decision["clientDialectId"] == key[1]
                            && decision["reportCarrierId"] == key[2]
                    })
                })
            })
            .collect();
        match declaring
            .iter()
            .find(|decision| decision["defaultEligible"] != false)
            .or(declaring.first())
        {
            Some(decision) => Ok((*decision).clone()),
            None => resolve_approval(registries, first, operation_id, reference),
        }
    };
    let mut hydrated = operation.clone();
    if let Some(references) = operation.get("reviewedDegradationApprovalRefs") {
        let approvals = references
            .as_array()
            .ok_or_else(|| fail("invalid approval references"))?
            .iter()
            .map(|reference| resolve(reference, |member| &member["reviewedDegradationApprovals"]))
            .collect::<Result<Vec<_>, _>>()?;
        hydrated
            .as_object_mut()
            .expect("operation")
            .remove("reviewedDegradationApprovalRefs");
        hydrated["reviewedDegradationApprovals"] = Value::Array(approvals);
    }
    let decisions = list(&operation["fidelityAdmission"], "degradationDecisions")?
        .iter()
        .map(|reference| {
            resolve(
                reference,
                |member| &member["fidelityAdmission"]["degradationDecisions"],
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    hydrated["fidelityAdmission"]["degradationDecisions"] = Value::Array(decisions);
    Ok(hydrated)
}

fn resolve_strategy(reference: &Value, registries: &Value) -> Result<Value, CatalogueError> {
    if reference.get("language").is_some() {
        return Ok(reference.clone());
    }
    let source = registry_entry(
        &registries["modelGroupStrategy"]["strategies"],
        string(reference, "modelGroupStrategyId")?,
        Some(string(reference, "modelGroupStrategyVersion")?),
        "id",
        "version",
    )?;
    let mut strategy = source.clone();
    let members = strategy
        .as_object_mut()
        .ok_or_else(|| fail("invalid strategy"))?;
    let id = members
        .remove("id")
        .ok_or_else(|| fail("strategy lacks id"))?;
    let version = members
        .remove("version")
        .ok_or_else(|| fail("strategy lacks version"))?;
    members.insert("modelGroupStrategyId".into(), id);
    members.insert("modelGroupStrategyVersion".into(), version);
    members.insert("strategyDigest".into(), reference["strategyDigest"].clone());
    Ok(strategy)
}

/// Restores the compiler document whose digest the encoded runtime carries.
pub fn hydrate_compiled(encoded: &Value, registries: &Value) -> Result<Value, CatalogueError> {
    if encoded.get("closure").is_none() {
        return Ok(encoded.clone());
    }
    let mut compiled = encoded.clone();
    let closure = &encoded["closure"];
    compiled
        .as_object_mut()
        .ok_or_else(|| fail("invalid compiled section"))?
        .remove("closure");
    for (source, output, registry, rows, id_key, version_key) in [
        (
            "behaviorContractIds",
            "behaviorContractDefinitions",
            "behaviorContract",
            "behaviorContracts",
            "behaviorContractId",
            "",
        ),
        (
            "parameterDomainIds",
            "parameterDomainDefinitions",
            "behaviorContract",
            "parameterDomains",
            "parameterDomainId",
            "",
        ),
        (
            "projectionContracts",
            "projectionContracts",
            "projectionContract",
            "contracts",
            "projectionContractId",
            "projectionContractVersion",
        ),
        (
            "routingStrategies",
            "routingStrategies",
            "routingStrategy",
            "strategies",
            "routingStrategyId",
            "routingStrategyVersion",
        ),
    ] {
        compiled[output] = Value::Array(
            list(closure, source)?
                .iter()
                .map(|reference| {
                    let id = if version_key.is_empty() {
                        reference
                            .as_str()
                            .ok_or_else(|| fail("invalid closure id"))?
                    } else {
                        string(reference, id_key)?
                    };
                    registry_entry(
                        &registries[registry][rows],
                        id,
                        if version_key.is_empty() {
                            None
                        } else {
                            Some(string(reference, version_key)?)
                        },
                        id_key,
                        version_key,
                    )
                    .cloned()
                })
                .collect::<Result<_, _>>()?,
        );
    }
    if let Some(strategies) = closure
        .get("modelGroupStrategies")
        .and_then(Value::as_array)
    {
        compiled["modelGroupStrategies"] = Value::Array(
            strategies
                .iter()
                .map(|reference| resolve_strategy(reference, registries))
                .collect::<Result<_, _>>()?,
        );
    }
    let deployments = list(encoded, "deployments")?
        .iter()
        .map(|deployment| {
            let mut hydrated = deployment.clone();
            hydrated["operations"] = Value::Array(
                list(deployment, "operations")?
                    .iter()
                    .map(|operation| hydrate_operation(operation, deployment, registries))
                    .collect::<Result<_, _>>()?,
            );
            Ok(hydrated)
        })
        .collect::<Result<Vec<_>, CatalogueError>>()?;
    let groups = list(encoded, "deploymentGroups")?
        .iter()
        .map(|group| {
            let mut hydrated = group.clone();
            let deployment_id = list(group, "deploymentIds")?
                .first()
                .and_then(Value::as_str)
                .ok_or_else(|| fail("empty group"))?;
            let deployment = deployments
                .iter()
                .find(|d| d["deploymentId"] == deployment_id)
                .ok_or_else(|| fail("unknown group member"))?;
            hydrated["operation"] = hydrate_group_operation(
                &group["operation"],
                group,
                deployment,
                &deployments,
                registries,
            )?;
            for (reference_key, output, registry, rows, id_key, version_key) in [
                (
                    "projectionContractRef",
                    "projectionContract",
                    "projectionContract",
                    "contracts",
                    "projectionContractId",
                    "projectionContractVersion",
                ),
                (
                    "routingStrategyRef",
                    "routingStrategy",
                    "routingStrategy",
                    "strategies",
                    "routingStrategyId",
                    "routingStrategyVersion",
                ),
            ] {
                let reference = &group[reference_key];
                hydrated[output] = registry_entry(
                    &registries[registry][rows],
                    string(reference, id_key)?,
                    Some(string(reference, version_key)?),
                    id_key,
                    version_key,
                )?
                .clone();
                hydrated
                    .as_object_mut()
                    .expect("group")
                    .remove(reference_key);
            }
            Ok(hydrated)
        })
        .collect::<Result<Vec<_>, CatalogueError>>()?;
    compiled["deployments"] = Value::Array(deployments);
    compiled["deploymentGroups"] = Value::Array(groups);
    if let Some(groups) = encoded.get("modelGroups").and_then(Value::as_array) {
        compiled["modelGroups"] = Value::Array(
            groups
                .iter()
                .map(|group| {
                    let mut group = group.clone();
                    if let Some(reference) = group
                        .as_object_mut()
                        .ok_or_else(|| fail("invalid model group"))?
                        .remove("modelGroupStrategyRef")
                    {
                        group["modelGroupStrategy"] = resolve_strategy(&reference, registries)?;
                    }
                    Ok(group)
                })
                .collect::<Result<_, CatalogueError>>()?,
        );
    }
    Ok(compiled)
}

fn list<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>, CatalogueError> {
    value[key]
        .as_array()
        .ok_or_else(|| fail(format!("missing {key} list")))
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, CatalogueError> {
    value[key]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| fail(format!("missing {key}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn raw_runtime() -> Value {
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/runtime.v1.json"))).unwrap()
    }

    fn reseal(domain: &str, artifact: &mut Value) {
        artifact["revision"] = json!(content_digest(
            &format!("{domain}/revision"),
            &artifact["revisionInputs"]
        ));
        artifact.as_object_mut().unwrap().remove("contentDigest");
        artifact["contentDigest"] = json!(content_digest(&format!("{domain}/content"), artifact));
    }

    fn facts_for(runtime: &Value) -> Value {
        let mut facts = Catalogue::bundled().unwrap().facts().clone();
        facts["revisionInputs"]["runtimeDigest"] =
            json!(content_digest("compiled-catalogue-runtime.v1", runtime));
        reseal("sdk-provider-facts.v1", &mut facts);
        facts
    }

    fn reseal_compiled(compiled: &mut Value) {
        let mut hydrated = hydrate_compiled(compiled, &raw_runtime()["registries"]).unwrap();
        reseal("compiled-provider-configuration.v1", &mut hydrated);
        for key in ["revision", "contentDigest"] {
            compiled[key] = hydrated[key].clone();
        }
    }

    fn without_model_groups() -> Value {
        let mut compiled = raw_runtime()["compiled"].clone();
        let object = compiled.as_object_mut().unwrap();
        object.remove("modelGroups");
        object["closure"]
            .as_object_mut()
            .unwrap()
            .remove("modelGroupStrategies");
        object["revisionInputs"]
            .as_object_mut()
            .unwrap()
            .remove("modelGroupStrategyRegistryDigest");
        reseal_compiled(&mut compiled);
        compiled
    }

    fn with_model_groups() -> Value {
        let bundled = Catalogue::bundled().unwrap();
        let mut compiled = bundled.compiled().clone();
        let rows = bundled.model_groups();
        compiled["modelGroupStrategies"] = json!(
            rows.iter()
                .map(|g| &g["modelGroupStrategy"])
                .collect::<Vec<_>>()
        );
        compiled["modelGroups"] = json!(rows);
        compiled["revisionInputs"]["modelGroupStrategyRegistryDigest"] =
            bundled.registries()["modelGroupStrategy"]["contentDigest"].clone();
        reseal_compiled(&mut compiled);
        compiled
    }

    #[test]
    fn replacing_compiled_authority_rechecks_metadata_projection() {
        let bundled = Catalogue::bundled().unwrap();
        bundled
            .with_compiled(bundled.compiled().clone())
            .expect("unchanged authority is valid");
        let mut compiled = bundled.compiled().clone();
        compiled["revisionInputs"]["selectorDigest"] = json!(format!("sha256:{}", "0".repeat(64)));
        reseal_compiled(&mut compiled);
        validate_artifact("compiled-provider-configuration.v1", &compiled).unwrap();
        assert!(
            bundled.with_compiled(compiled).is_err(),
            "with_compiled must preserve the sibling metadata selector link"
        );
    }

    #[test]
    fn model_group_registry_is_optional_without_model_groups_but_its_seal_is_not() {
        let compiled = without_model_groups();
        for include_registry in [true, false] {
            let mut runtime = raw_runtime();
            runtime["compiled"] = compiled.clone();
            if !include_registry {
                runtime["registries"]
                    .as_object_mut()
                    .unwrap()
                    .remove("modelGroupStrategy");
            }
            Catalogue::parse(runtime.clone(), facts_for(&runtime))
                .expect("a groupless compiled configuration needs no ModelGroup registry digest");
        }
        let mut runtime = raw_runtime();
        runtime["compiled"] = compiled;
        runtime["registries"]["modelGroupStrategy"]["contentDigest"] = json!("tampered");
        assert!(
            Catalogue::parse(runtime.clone(), facts_for(&runtime)).is_err(),
            "an optional supplied registry must still have a valid seal"
        );
    }

    #[test]
    fn installed_registry_pin_without_inline_model_groups_is_checked() {
        let runtime = raw_runtime();
        let compiled = &runtime["compiled"];
        assert!(compiled.get("modelGroups").is_none());
        assert_eq!(
            compiled["revisionInputs"]["modelGroupStrategyRegistryDigest"],
            runtime["registries"]["modelGroupStrategy"]["contentDigest"],
            "the installed authority pins its sibling registry without inline ModelGroups"
        );
        Catalogue::parse(runtime.clone(), facts_for(&runtime))
            .expect("the installed pinned authority is valid");

        let mut wrong = runtime.clone();
        wrong["compiled"]["revisionInputs"]["modelGroupStrategyRegistryDigest"] =
            json!(format!("sha256:{}", "0".repeat(64)));
        reseal_compiled(&mut wrong["compiled"]);
        assert_eq!(
            Catalogue::parse(wrong.clone(), facts_for(&wrong))
                .unwrap_err()
                .0,
            "modelGroupStrategy registry link mismatch"
        );

        let mut unregistered = runtime;
        unregistered["registries"]
            .as_object_mut()
            .unwrap()
            .remove("modelGroupStrategy");
        assert!(
            Catalogue::parse(unregistered.clone(), facts_for(&unregistered)).is_err(),
            "a pin needs the registry it names"
        );
    }

    #[test]
    fn model_group_sections_and_registry_digest_must_be_present_together() {
        let bundled = Catalogue::bundled().unwrap();
        for missing in [
            "modelGroups",
            "modelGroupStrategies",
            "modelGroupStrategyRegistryDigest",
        ] {
            let mut compiled = with_model_groups();
            if missing == "modelGroupStrategyRegistryDigest" {
                compiled["revisionInputs"]
                    .as_object_mut()
                    .unwrap()
                    .remove(missing);
            } else {
                compiled.as_object_mut().unwrap().remove(missing);
            }
            reseal_compiled(&mut compiled);
            assert!(
                bundled.with_compiled(compiled).is_err(),
                "missing {missing} must refuse"
            );
        }
        let mut compiled = without_model_groups();
        compiled["modelGroups"] = json!([]);
        reseal_compiled(&mut compiled);
        assert!(
            bundled.with_compiled(compiled).is_err(),
            "present empty groups still require the other sections"
        );
    }

    #[test]
    fn malformed_model_group_entries_return_errors_from_both_public_boundaries() {
        let bundled = Catalogue::bundled().unwrap();
        for bad in [
            Value::Null,
            json!(true),
            json!(17),
            json!("group"),
            json!([]),
        ] {
            let mut compiled = raw_runtime()["compiled"].clone();
            compiled["modelGroups"] = json!([{}]);
            compiled["modelGroups"][0] = bad;
            let hydrated =
                std::panic::catch_unwind(|| hydrate_compiled(&compiled, bundled.registries()));
            assert!(
                hydrated
                    .expect("hydrate_compiled must return CatalogueError, not panic")
                    .is_err()
            );
            let replaced = std::panic::catch_unwind(|| bundled.with_compiled(compiled));
            assert!(
                replaced
                    .expect("with_compiled must return CatalogueError, not panic")
                    .is_err()
            );
        }
    }

    #[test]
    fn installed_router_custody_is_not_inherited_by_explicit_authority() {
        let bundled = Catalogue::bundled().unwrap();
        let mut compiled = with_model_groups();
        assert!(bundled.with_compiled(compiled.clone()).is_err());
        let rows = compiled["modelGroups"].as_array_mut().unwrap();
        for (index, row) in rows.iter_mut().enumerate() {
            row["publicModelId"] = json!(format!("fixture-router-{index}"));
        }
        let expected = rows.clone();
        reseal_compiled(&mut compiled);
        let explicit = bundled.with_compiled(compiled).unwrap();
        assert_eq!(explicit.model_groups(), expected);
        let mut spoof = bundled.compiled().clone();
        spoof["deploymentGroups"][0]["publicModelId"] = json!("aa/fixture");
        reseal_compiled(&mut spoof);
        assert!(bundled.with_compiled(spoof).is_err());
    }

    #[test]
    fn installed_router_binding_rejects_missing_resealed_stale_and_wrong_variants() {
        let bundled = Catalogue::bundled().unwrap();
        let d = content_digest("test", &Value::Null);
        let sidecar_key = "resolvedRoutersDigest";
        let mut sidecar = json!({"schemaVersion":"resolved-router-sidecar.v1","revisionInputs":{
            "catalogueRevision":d, "configurationRevision":bundled.compiled()["revision"],
            "configurationContentDigest":bundled.compiled()["contentDigest"],
            "modelMetadataContentDigest":bundled.runtime()["modelMetadata"]["contentDigest"],
            "selectionFactsDigest":d, "routerStrategyRegistryDigest":d,
            "resolverVersion":"catalogue-own-groups.v1"}, "routers":bundled.model_groups().iter()
            .filter(|r| resolved_routers::reserved_address(&r["publicModelId"]))
            .map(|r| json!({"id":r["modelGroupId"], "publicModelId":r["publicModelId"],
                "routerDefinitionVersion":d,"state":"resolved","row":r})).collect::<Vec<_>>()});
        reseal("resolved-router-sidecar.v1", &mut sidecar);
        let mut local = bundled.with_compiled(bundled.compiled().clone()).unwrap();
        local.facts["revisionInputs"]["catalogueRevision"] = json!(d);
        local.facts["revisionInputs"][sidecar_key] = sidecar["contentDigest"].clone();
        let routers = sidecar["routers"].as_array().unwrap().len();
        assert_eq!(
            resolved_routers::admit(&local, Some(&sidecar))
                .unwrap()
                .len(),
            routers
        );
        assert!(resolved_routers::admit(&local, None).is_err());
        let mut unavailable = sidecar.clone();
        let row = unavailable["routers"][0].as_object_mut().unwrap();
        row.remove("row");
        row.insert("state".into(), json!("unavailable"));
        row.insert("code".into(), json!("ranking"));
        reseal("resolved-router-sidecar.v1", &mut unavailable);
        assert!(resolved_routers::admit(&local, Some(&unavailable)).is_err());
        local.facts["revisionInputs"][sidecar_key] = unavailable["contentDigest"].clone();
        assert_eq!(
            resolved_routers::admit(&local, Some(&unavailable))
                .unwrap()
                .len(),
            routers - 1
        );
        // Every router ranks per effort, so a pinned member is refused, and so is a
        // member bound on a client dialect its row does not project.
        let mut unprojected = sidecar.clone();
        unprojected["routers"][0]["row"]["clientDialects"]
            .as_array_mut()
            .unwrap()
            .pop();
        reseal("resolved-router-sidecar.v1", &mut unprojected);
        local.facts["revisionInputs"][sidecar_key] = unprojected["contentDigest"].clone();
        assert!(resolved_routers::admit(&local, Some(&unprojected)).is_err());
        for pointer in [
            "/revisionInputs/configurationRevision",
            "/revisionInputs/modelMetadataContentDigest",
            "/routers/0/row/models/0/rankingVariantId",
            "/routers/0/row/modelGroupStrategy/strategyDigest",
        ] {
            let mut altered = sidecar.clone();
            match altered.pointer_mut(pointer) {
                Some(value) => *value = json!(d),
                None => {
                    altered["routers"][0]["row"]["models"][0]["rankingVariantId"] = json!(d);
                }
            }
            reseal("resolved-router-sidecar.v1", &mut altered);
            local.facts["revisionInputs"][sidecar_key] = altered["contentDigest"].clone();
            assert!(
                resolved_routers::admit(&local, Some(&altered)).is_err(),
                "accepted {pointer}"
            );
        }
    }

    #[test]
    fn bundled_authority_is_admitted_and_tampering_is_rejected() {
        let bundled = Catalogue::bundled().expect("bundled catalogue");
        Catalogue::parse(raw_runtime(), bundled.facts().clone())
            .expect("unmodified raw assets are valid");
        bundled
            .with_compiled(bundled.compiled().clone())
            .expect("unmodified hydrated authority is valid");
        let mut compiled = bundled.compiled().clone();
        compiled["deployments"][0]["upstreamModelId"] = json!("tampered");
        let error = bundled.with_compiled(compiled).unwrap_err();
        assert_eq!(
            error.0,
            "compiled-provider-configuration.v1 content digest mismatch"
        );
    }
}
