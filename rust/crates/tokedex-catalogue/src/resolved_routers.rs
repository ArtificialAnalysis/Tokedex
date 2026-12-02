use super::{Catalogue, CatalogueError, content_digest, fail, list, string, validate_artifact};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const DOMAIN: &str = "resolved-router-sidecar.v1";

pub(super) fn reserved_address(value: &Value) -> bool {
    value.as_str().is_some_and(|id| id.starts_with("aa/"))
}

fn digest(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .is_some_and(|hex| {
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}

fn exact_fields(value: &Value, fields: &[&str]) -> bool {
    value.as_object().is_some_and(|map| {
        map.len() == fields.len() && fields.iter().all(|field| map.contains_key(*field))
    })
}

pub(super) fn admit(
    catalogue: &Catalogue,
    sidecar: Option<&Value>,
) -> Result<Vec<Value>, CatalogueError> {
    let facts = &catalogue.facts()["revisionInputs"];
    let compiled = catalogue.compiled();
    let sidecar = match (
        facts.get("resolvedRoutersDigest"),
        facts.get("catalogueRevision"),
        sidecar,
    ) {
        (None, None, None) => {
            return Ok(compiled["modelGroups"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| reserved_address(&row["publicModelId"]))
                .cloned()
                .collect());
        }
        (Some(seal), Some(revision), Some(sidecar))
            if digest(seal)
                && digest(revision)
                && seal == &sidecar["contentDigest"]
                && revision == &sidecar["revisionInputs"]["catalogueRevision"] =>
        {
            sidecar
        }
        _ => {
            return Err(fail(
                "missing or mismatched installed resolved router binding",
            ));
        }
    };

    if sidecar["schemaVersion"] != DOMAIN
        || !exact_fields(
            sidecar,
            &[
                "schemaVersion",
                "revisionInputs",
                "revision",
                "contentDigest",
                "routers",
            ],
        )
    {
        return Err(fail("invalid resolved router sidecar schema"));
    }
    validate_artifact(DOMAIN, sidecar)?;
    let inputs = &sidecar["revisionInputs"];
    let links = [
        "catalogueRevision",
        "configurationRevision",
        "configurationContentDigest",
        "modelMetadataContentDigest",
        "selectionFactsDigest",
        "routerStrategyRegistryDigest",
    ];
    if !inputs
        .as_object()
        .is_some_and(|m| m.len() == links.len() + 1)
        || !links.iter().all(|key| digest(&inputs[*key]))
        || inputs["resolverVersion"] != "catalogue-own-groups.v1"
        || inputs["configurationRevision"] != compiled["revision"]
        || inputs["configurationContentDigest"] != compiled["contentDigest"]
        || inputs["modelMetadataContentDigest"]
            != catalogue.runtime()["modelMetadata"]["contentDigest"]
    {
        return Err(fail(
            "resolved router authority does not match the installed runtime",
        ));
    }

    let groups = list(compiled, "deploymentGroups")?
        .iter()
        .map(|g| Ok((string(g, "groupId")?, g)))
        .collect::<Result<BTreeMap<_, _>, CatalogueError>>()?;
    let mut ids: BTreeSet<_> = groups.keys().copied().collect();
    let mut addresses: BTreeSet<_> = groups
        .values()
        .filter_map(|g| g["publicModelId"].as_str())
        .collect();
    for row in catalogue.model_groups() {
        ids.insert(string(row, "modelGroupId")?);
        addresses.insert(string(row, "publicModelId")?);
    }
    let routers = list(sidecar, "routers")?;
    if routers.is_empty() {
        return Err(fail(
            "installed resolved router sidecar contains no definitions",
        ));
    }
    let mut rows = Vec::new();
    for router in routers {
        let id = string(router, "id")?;
        let address = string(router, "publicModelId")?;
        if !ids.insert(id)
            || !addresses.insert(address)
            || !reserved_address(&router["publicModelId"])
            || address == "aa/"
            || !digest(&router["routerDefinitionVersion"])
        {
            return Err(fail("invalid or conflicting installed router identity"));
        }
        match router["state"].as_str() {
            Some("resolved")
                if exact_fields(
                    router,
                    &[
                        "id",
                        "publicModelId",
                        "routerDefinitionVersion",
                        "state",
                        "row",
                    ],
                ) =>
            {
                let row = &router["row"];
                if row["modelGroupId"] != id || row["publicModelId"] != address {
                    return Err(fail("resolved router row identity differs from definition"));
                }
                validate_row(catalogue, row, &groups)?;
                rows.push(row.clone());
            }
            Some("unavailable")
                if exact_fields(
                    router,
                    &[
                        "id",
                        "publicModelId",
                        "routerDefinitionVersion",
                        "state",
                        "code",
                    ],
                ) && matches!(
                    router["code"].as_str(),
                    Some(
                        "selection-facts"
                            | "strategy"
                            | "no-candidates"
                            | "incompatible-groups"
                            | "policy"
                            | "ranking"
                    )
                ) => {}
            _ => return Err(fail("invalid installed router resolution")),
        }
    }
    Ok(rows)
}

fn validate_row(
    catalogue: &Catalogue,
    row: &Value,
    groups: &BTreeMap<&str, &Value>,
) -> Result<(), CatalogueError> {
    let invalid = || fail("invalid installed resolved router row");
    if row["strategySource"] != "reviewed"
        || !row["enabled"].is_boolean()
        || !exact_fields(&row["discovery"], &["listed"])
        || !row["discovery"]["listed"].is_boolean()
        || (row["enabled"] == false && row["discovery"]["listed"] == true)
    {
        return Err(invalid());
    }
    let strategy = &row["modelGroupStrategy"];
    string(strategy, "modelGroupStrategyId")?;
    string(strategy, "modelGroupStrategyVersion")?;
    let mut tree = strategy.clone();
    let fields = tree.as_object_mut().ok_or_else(invalid)?;
    for field in [
        "modelGroupStrategyId",
        "modelGroupStrategyVersion",
        "strategyDigest",
    ] {
        fields.remove(field);
    }
    if tree["language"] != "strategy-tree.v1"
        || !tree["strategy"]["pipeline"].is_array()
        || strategy["strategyDigest"] != content_digest("strategy-tree.v1", &tree)
    {
        return Err(fail("installed router changes a reviewed strategy"));
    }
    let cap = row["maxRequestNativeAttempts"]
        .as_u64()
        .filter(|n| (1..=16).contains(n))
        .ok_or_else(invalid)?;
    let fallback = list(row, "fallbackEligibleFailureClasses")?;
    let mut seen = BTreeSet::new();
    if cap
        > strategy["maximumNativeAttempts"]
            .as_u64()
            .ok_or_else(invalid)?
        || fallback.iter().any(|class| {
            !class.as_str().is_some_and(|c| seen.insert(c))
                || !strategy["fallbackEligibleFailureClasses"]
                    .as_array()
                    .is_some_and(|allowed| allowed.contains(class))
        })
    {
        return Err(invalid());
    }

    let mut model_ids = BTreeSet::new();
    let mut group_ids = BTreeSet::new();
    let mut members = BTreeMap::<&str, Vec<(&str, &str)>>::new();
    let metadata = list(&catalogue.runtime()["modelMetadata"], "models")?;
    for model in list(row, "models")? {
        let id = string(model, "modelId")?;
        // A per-effort member is unpinned; a pinned one must name a known variant.
        let variant = model
            .get("rankingVariantId")
            .map(|_| string(model, "rankingVariantId"))
            .transpose()?;
        if !metadata.iter().any(|entry| {
            entry["modelId"] == id
                && entry["variants"].as_array().is_some_and(|variants| {
                    variant.is_none_or(|variant| variants.iter().any(|v| v["variantId"] == variant))
                })
        }) {
            return Err(fail("installed router names an unknown ranking variant"));
        }
        let mut dialects = BTreeSet::new();
        let bindings = list(model, "deploymentGroups")?;
        if bindings.is_empty() || !model_ids.insert(id) {
            return Err(invalid());
        }
        for binding in bindings {
            let dialect = string(binding, "clientDialectId")?;
            let group_id = string(binding, "groupId")?;
            let group = groups.get(group_id).ok_or_else(invalid)?;
            if !dialects.insert(dialect)
                || !group_ids.insert(group_id)
                || group["enabled"] != true
                || group["addressable"] == false
                || reserved_address(&group["publicModelId"])
                || group["clientDialectId"] != dialect
                || group["canonicalModelId"] != id
            {
                return Err(invalid());
            }
            members.entry(dialect).or_default().push((id, group_id));
        }
    }
    if members.is_empty() {
        return Err(invalid());
    }
    for cell in list(row, "clientDialects")? {
        let expected = members
            .remove(string(cell, "clientDialectId")?)
            .ok_or_else(invalid)?;
        let actual = list(cell, "candidates")?
            .iter()
            .map(|entry| Ok((string(entry, "modelId")?, string(entry, "groupId")?)))
            .collect::<Result<Vec<_>, CatalogueError>>()?;
        if expected != actual || actual.len() != model_ids.len() {
            return Err(invalid());
        }
        let mut candidates = actual.iter().map(|(_, id)| groups[id]);
        let first = candidates.next().ok_or_else(invalid)?;
        if candidates.any(|g| g["projectionContract"] != first["projectionContract"]) {
            return Err(invalid());
        }
        let capabilities: Vec<_> = list(first, "capabilities")?
            .iter()
            .filter(|capability| {
                actual.iter().all(|(_, id)| {
                    groups[id]["capabilities"]
                        .as_array()
                        .is_some_and(|caps| caps.contains(capability))
                })
            })
            .collect();
        let mut total = 0u64;
        let mut window = Some(
            row["advertisedContextWindowCeilingTokens"]
                .as_u64()
                .unwrap_or(u64::MAX),
        );
        for (_, id) in actual {
            let group = groups[id];
            total = total
                .checked_add(
                    group["totalNativeAttemptCeiling"]
                        .as_u64()
                        .ok_or_else(invalid)?,
                )
                .ok_or_else(invalid)?;
            for deployment in list(group, "deploymentIds")? {
                let deployment = catalogue
                    .deployment(deployment.as_str().ok_or_else(invalid)?)
                    .ok_or_else(invalid)?;
                window = window
                    .zip(deployment["limits"]["contextWindowTokens"].as_u64())
                    .map(|(a, b)| a.min(b));
            }
        }
        if cell["capabilities"] != serde_json::json!(capabilities)
            || cell["totalNativeAttemptCeiling"].as_u64() != Some(total)
            || cap > total
            || cell.get("contextWindowTokens") != window.map(Value::from).as_ref()
        {
            return Err(invalid());
        }
    }
    if !members.is_empty() {
        return Err(invalid());
    }
    Ok(())
}
