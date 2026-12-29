//! Reviewed catalogue data shared by native providers and compiled execution.
//! This crate has no dependency on a provider, engine, SDK or gateway.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

mod model_metadata;
mod resolved_routers;
pub use model_metadata::validate_model_metadata;

use serde_json::Value;
use sha2::{Digest, Sha256};

const RUNTIME: &str = include_str!(concat!(env!("OUT_DIR"), "/runtime.v1.json"));
const PROVIDER_FACTS: &str = include_str!(concat!(env!("OUT_DIR"), "/provider-facts.v1.json"));
const CANONICAL_IR: &str = include_str!(concat!(env!("OUT_DIR"), "/canonical-ir.v1.json"));
// Empty when the catalogue ships no resolved router sidecar.
const RESOLVED_ROUTERS: &str = include_str!(concat!(env!("OUT_DIR"), "/resolved-routers.v1.json"));

static BUNDLED: OnceLock<Result<Catalogue, String>> = OnceLock::new();

#[derive(Debug, thiserror::Error)]
#[error("invalid compiled catalogue: {0}")]
pub struct CatalogueError(pub String);

#[derive(Clone, Debug)]
pub struct Catalogue {
    runtime: Value,
    facts: Value,
    model_groups: Vec<Value>,
    // The sealed arrays keep their authored order. These positions belong to
    // this authority alone, including when with_compiled replaces it.
    deployments: BTreeMap<String, usize>,
    groups: BTreeMap<String, usize>,
    groups_by_model: BTreeMap<String, Vec<usize>>,
    domains_by_id: BTreeMap<String, Vec<usize>>,
}

fn fail(message: impl Into<String>) -> CatalogueError {
    CatalogueError(message.into())
}

/// Canonical semantic JSON bytes used by the reviewed artifact hashes.
pub fn canonical_json(value: &Value) -> String {
    let mut bytes = Vec::new();
    write_canonical_json(value, &mut bytes);
    String::from_utf8(bytes).expect("canonical JSON is UTF-8")
}

// Writes into one buffer: catalogue seals digest documents of several megabytes.
fn write_canonical_json(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_canonical_json(item, out);
            }
            out.push(b']');
        }
        Value::Object(members) => write_canonical_object(members.iter(), out),
        Value::Number(number) => {
            let number = number.as_f64().expect("finite JSON number");
            if number == 0.0 {
                out.push(b'0');
                return;
            }
            let encoded = serde_json::to_string(&number).expect("finite JSON number");
            out.extend_from_slice(canonical_number(&encoded).as_bytes());
        }
        _ => serde_json::to_writer(out, value).expect("JSON scalar"),
    }
}

fn write_canonical_object<'a>(
    members: impl Iterator<Item = (&'a String, &'a Value)>,
    out: &mut Vec<u8>,
) {
    let mut entries: Vec<_> = members.collect();
    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    out.push(b'{');
    for (index, (key, member)) in entries.into_iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        serde_json::to_writer(&mut *out, key).expect("JSON key");
        out.push(b':');
        write_canonical_json(member, out);
    }
    out.push(b'}');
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
    let mut canonical = Vec::new();
    write_canonical_json(value, &mut canonical);
    digest(domain, &canonical)
}

fn digest(domain: &str, canonical: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(b"aa-router-provider-configuration\0");
    hash.update(domain.as_bytes());
    hash.update(b"\0");
    hash.update(canonical);
    format!("sha256:{:x}", hash.finalize())
}

pub fn validate_artifact(domain: &str, artifact: &Value) -> Result<(), CatalogueError> {
    let members = artifact
        .as_object()
        .ok_or_else(|| fail(format!("{domain} is not an object")))?;
    let expected = members
        .get("contentDigest")
        .ok_or_else(|| fail(format!("{domain} lacks contentDigest")))?;
    if artifact["revision"]
        != content_digest(&format!("{domain}/revision"), &artifact["revisionInputs"])
    {
        return Err(fail(format!("{domain} revision mismatch")));
    }
    let mut content = Vec::new();
    write_canonical_object(
        members.iter().filter(|(key, _)| *key != "contentDigest"),
        &mut content,
    );
    if *expected != digest(&format!("{domain}/content"), &content) {
        return Err(fail(format!("{domain} content digest mismatch")));
    }
    Ok(())
}

impl Catalogue {
    pub fn canonical_ir() -> Result<&'static Value, CatalogueError> {
        static SCHEMA: OnceLock<Result<Value, String>> = OnceLock::new();
        SCHEMA
            .get_or_init(|| {
                let schema: Value =
                    serde_json::from_str(CANONICAL_IR).map_err(|e| e.to_string())?;
                validate_artifact("canonical-ir.v1", &schema).map_err(|e| e.to_string())?;
                // A loaded bundled catalogue has already checked that its provider
                // facts name the digest of this same runtime, so the runtime is
                // parsed and digested again only when none is loaded yet.
                let runtime_digest = match BUNDLED.get() {
                    Some(Ok(bundled)) => bundled.facts["revisionInputs"]["runtimeDigest"].clone(),
                    _ => {
                        let runtime: Value =
                            serde_json::from_str(RUNTIME).map_err(|e| e.to_string())?;
                        content_digest("compiled-catalogue-runtime.v1", &runtime).into()
                    }
                };
                if schema["revisionInputs"]["runtimeDigest"] != runtime_digest {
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
        // The installed compiled section is replaced, so only the other members are copied.
        let installed = self.runtime.as_object().into_iter().flatten();
        let position = installed
            .clone()
            .take_while(|(key, _)| *key != "compiled")
            .count();
        let mut runtime: serde_json::Map<_, _> = installed
            .filter(|(key, _)| *key != "compiled")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        // `runtime()` exposes member order, so the replacement takes the section's place.
        runtime.shift_insert(position, "compiled".into(), compiled);
        let parsed = Self::parse_runtime(runtime.into(), self.facts.clone())?;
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
        // A section without a closure is already hydrated; hydrating it would only copy it.
        if runtime["compiled"].get("closure").is_some() {
            runtime["compiled"] = hydrate_compiled(&runtime["compiled"], &runtime["registries"])?;
        }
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
        let mut deployments = BTreeMap::new();
        for (index, deployment) in list(compiled, "deployments")?.iter().enumerate() {
            let id = string(deployment, "deploymentId")?;
            if deployments.insert(id.to_owned(), index).is_some() {
                return Err(fail("duplicate deployment id"));
            }
            string(deployment, "providerApiOrigin")?;
            string(deployment, "upstreamModelId")?;
        }
        let mut groups_by_model = BTreeMap::<String, Vec<usize>>::new();
        let mut groups = BTreeMap::new();
        for (index, group) in list(compiled, "deploymentGroups")?.iter().enumerate() {
            let id = string(group, "groupId")?;
            if let Some(model) = group["publicModelId"].as_str() {
                groups_by_model
                    .entry(model.to_owned())
                    .or_default()
                    .push(index);
            }
            if groups.insert(id.to_owned(), index).is_some() {
                return Err(fail("duplicate group id"));
            }
            let members = list(group, "deploymentIds")?;
            if members.is_empty() {
                return Err(fail("group without members"));
            }
            let mut seen = BTreeSet::new();
            for id in members {
                if !seen.insert(id.as_str()) {
                    return Err(fail("duplicate group member"));
                }
                if !id.as_str().is_some_and(|id| deployments.contains_key(id)) {
                    return Err(fail("group references missing deployment"));
                }
            }
        }
        if facts["schemaVersion"] != "sdk-provider-facts.v1" {
            return Err(fail("unsupported provider facts schema"));
        }
        validate_artifact("sdk-provider-facts.v1", &facts)?;
        let mut domains_by_id = BTreeMap::<String, Vec<usize>>::new();
        if let Some(domains) =
            runtime["registries"]["behaviorContract"]["parameterDomains"].as_array()
        {
            for (index, domain) in domains.iter().enumerate() {
                if let Some(id) = domain["parameterDomainId"].as_str() {
                    domains_by_id.entry(id.to_owned()).or_default().push(index);
                }
            }
        }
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
            deployments,
            groups,
            groups_by_model,
            domains_by_id,
        })
    }

    pub fn bundled() -> Result<&'static Self, CatalogueError> {
        BUNDLED
            .get_or_init(|| Self::load(RUNTIME, PROVIDER_FACTS, RESOLVED_ROUTERS))
            .as_ref()
            .map_err(|e| fail(e.clone()))
    }
    /// Checks every seal and link of the bundled runtime, provider facts and
    /// resolved routers, and admits the routers. `canonical_ir` checks the
    /// canonical IR schema's seal and runtime link on its first read.
    fn load(runtime: &str, facts: &str, routers: &str) -> Result<Self, String> {
        let runtime = serde_json::from_str(runtime).map_err(|e| e.to_string())?;
        let facts = serde_json::from_str(facts).map_err(|e| e.to_string())?;
        let mut catalogue = Self::parse(runtime, facts).map_err(|e| e.to_string())?;
        let sidecar = if routers.is_empty() {
            None
        } else {
            Some(serde_json::from_str(routers).map_err(|e| e.to_string())?)
        };
        catalogue.model_groups.extend(
            resolved_routers::admit(&catalogue, sidecar.as_ref()).map_err(|e| e.to_string())?,
        );
        Ok(catalogue)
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
        self.compiled()["deployments"].get(*self.deployments.get(id)?)
    }
    /// The authored group. Eligibility, provider scope and readiness are
    /// evaluated for the current request by the engine.
    pub fn deployment_group(&self, id: &str) -> Option<&Value> {
        self.compiled()["deploymentGroups"].get(*self.groups.get(id)?)
    }
    /// Return every group in authored order, without applying readiness or dialect filters.
    pub fn groups_for_model(&self, model: &str) -> impl Iterator<Item = &Value> {
        self.groups_by_model
            .get(model)
            .into_iter()
            .flatten()
            .map(|index| &self.compiled()["deploymentGroups"][*index])
    }
    /// The caller must still match the parameter and domain kind on the binding.
    pub fn parameter_domains(&self, id: &str) -> impl Iterator<Item = &Value> {
        self.domains_by_id
            .get(id)
            .into_iter()
            .flatten()
            .map(|index| &self.registries()["behaviorContract"]["parameterDomains"][*index])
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

/// A wire slice's decisions and approvals are the union of its members', so
/// each reference resolves against the members that declare it. Where they
/// differ only in default eligibility, the eligible one is the slice's, as
/// the compiler merges them.
fn hydrate_group_operation(
    operation: &Value,
    group_members: &[&Value],
    registries: &Value,
) -> Result<Value, CatalogueError> {
    let operation_id = string(operation, "operationId")?;
    let served: Vec<(&Value, &Value)> = group_members
        .iter()
        .filter_map(|deployment| {
            let member = list(deployment, "operations").ok()?.iter().find(|member| {
                member["operationId"] == operation["operationId"]
                    && member["providerDialectId"] == operation["providerDialectId"]
            })?;
            Some((*deployment, member))
        })
        .collect();
    let first = served
        .first()
        .map(|(deployment, _)| *deployment)
        .ok_or_else(|| fail("wire slice serves no member"))?;
    let members: Vec<&Value> = served.into_iter().map(|(_, member)| member).collect();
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
            let member_ids = list(group, "deploymentIds")?;
            let members = member_ids
                .iter()
                .filter_map(|id| deployments.iter().find(|d| d["deploymentId"] == *id))
                .collect::<Vec<_>>();
            hydrated["operations"] = Value::Array(
                list(group, "operations")?
                    .iter()
                    .map(|slice| {
                        if slice.get("deploymentIds").is_some() {
                            return Err(fail("expected a wire slice without deploymentIds"));
                        }
                        hydrate_group_operation(slice, &members, registries)
                    })
                    .collect::<Result<_, _>>()?,
            );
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
        serde_json::from_str(RUNTIME).unwrap()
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
    fn canonical_json_orders_keys_by_utf16_code_unit() {
        // U+10000 is a surrogate pair, below U+E000 as UTF-16 and above it as UTF-8.
        assert_eq!(
            canonical_json(
                &json!({"\u{e000}": 1.0, "\u{10000}": -0.0, "small": 0.000001, "large": 1e21})
            ),
            "{\"large\":1e+21,\"small\":0.000001,\"\u{10000}\":0,\"\u{e000}\":1}"
        );
        assert_eq!(
            canonical_json(&json!({"b": 1, "a": 2, "_": 3, "B": 4, "9": 5, "10": 6, "": 7})),
            r#"{"":7,"10":6,"9":5,"B":4,"_":3,"a":2,"b":1}"#
        );
    }

    #[test]
    fn replacement_looks_up_each_deployment_and_group_at_its_new_position() {
        let original = Catalogue::bundled().unwrap();
        let mut compiled = original.compiled().clone();
        for key in ["deployments", "deploymentGroups"] {
            compiled[key].as_array_mut().unwrap().reverse();
        }
        reseal_compiled(&mut compiled);
        let replacement = original.with_compiled(compiled).unwrap();
        for catalogue in [&replacement, original] {
            for row in catalogue.compiled()["deployments"].as_array().unwrap() {
                let found = catalogue
                    .deployment(row["deploymentId"].as_str().unwrap())
                    .unwrap();
                assert!(std::ptr::eq(row, found));
            }
            for group in catalogue.compiled()["deploymentGroups"].as_array().unwrap() {
                let found = catalogue
                    .deployment_group(group["groupId"].as_str().unwrap())
                    .unwrap();
                assert!(std::ptr::eq(group, found));
            }
            assert!(catalogue.deployment("").is_none());
            assert!(catalogue.deployment_group("").is_none());
            let groups = catalogue.compiled()["deploymentGroups"].as_array().unwrap();
            let models: std::collections::BTreeSet<_> = groups
                .iter()
                .filter_map(|group| group["publicModelId"].as_str())
                .collect();
            for model in models {
                assert!(
                    catalogue
                        .groups_for_model(model)
                        .eq(groups.iter().filter(|g| g["publicModelId"] == model))
                );
            }
            let domains = catalogue.registries()["behaviorContract"]["parameterDomains"]
                .as_array()
                .unwrap();
            for domain in domains {
                let id = domain["parameterDomainId"].as_str().unwrap();
                assert!(
                    catalogue
                        .parameter_domains(id)
                        .eq(domains.iter().filter(|d| d["parameterDomainId"] == id))
                );
            }
            assert_eq!(catalogue.groups_for_model("").count(), 0);
            assert_eq!(catalogue.parameter_domains("").count(), 0);
        }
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

    #[test]
    fn bundled_assets_edited_without_resealing_are_refused_when_loaded() {
        fn edited(asset: &str, pointer: &str) -> String {
            let mut value: Value = serde_json::from_str(asset).unwrap();
            *value.pointer_mut(pointer).expect(pointer) = json!("edited");
            value.to_string()
        }
        Catalogue::load(RUNTIME, PROVIDER_FACTS, RESOLVED_ROUTERS)
            .expect("the bundled assets load as they were built");
        assert_eq!(
            Catalogue::load(
                &edited(RUNTIME, "/compiled/deployments/0/upstreamModelId"),
                PROVIDER_FACTS,
                RESOLVED_ROUTERS
            )
            .unwrap_err(),
            "invalid compiled catalogue: provider facts runtime link mismatch"
        );
        assert_eq!(
            Catalogue::load(
                RUNTIME,
                &edited(PROVIDER_FACTS, "/reservedCredentials"),
                RESOLVED_ROUTERS
            )
            .unwrap_err(),
            "invalid compiled catalogue: sdk-provider-facts.v1 content digest mismatch"
        );
        assert!(!RESOLVED_ROUTERS.is_empty(), "the catalogue ships routers");
        assert_eq!(
            Catalogue::load(
                RUNTIME,
                PROVIDER_FACTS,
                &edited(RESOLVED_ROUTERS, "/routers/0/routerDefinitionVersion")
            )
            .unwrap_err(),
            "invalid compiled catalogue: resolved-router-sidecar.v1 content digest mismatch"
        );
    }
}
