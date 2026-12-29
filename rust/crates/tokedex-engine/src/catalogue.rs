//! Admission of sealed catalogue definitions and installed authority.
use crate::error::{EngineError, config};
use crate::tenant_slots;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokedex_catalogue::Catalogue;

/// The one wire slice of a Group that has only one. A Group with more is
/// refused here rather than read as its first slice: use `member_slice` once a
/// member is known.
pub(crate) fn single_wire_operation(group: &Value) -> Result<&Value, EngineError> {
    match group["operations"].as_array().map(Vec::as_slice) {
        Some([operation]) if operation.is_object() && operation.get("deploymentIds").is_none() => {
            Ok(operation)
        }
        Some([_]) => Err(config("expected a wire slice without deploymentIds")),
        slices => Err(config(&format!(
            "Deployment Group {} has {} wire slices; it is served from exactly one",
            group["groupId"].as_str().unwrap_or_default(),
            slices.map_or(0, <[Value]>::len),
        ))),
    }
}

/// The wire slice that serves one of the Group's members. A Group has at most
/// one slice per provider dialect, so the member's own dialect names it.
pub(crate) fn member_slice<'a>(
    group: &'a Value,
    deployment: &Value,
) -> Result<&'a Value, EngineError> {
    let group_id = group["groupId"].as_str().unwrap_or_default();
    let member = group["deploymentIds"]
        .as_array()
        .is_some_and(|members| members.contains(&deployment["deploymentId"]));
    if !member {
        return Err(config(&format!(
            "Deployment {} is not a member of Deployment Group {group_id}",
            deployment["deploymentId"].as_str().unwrap_or_default(),
        )));
    }
    let dialect = &deployment_operation(deployment)?["providerDialectId"];
    let slices: Vec<_> = group["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|slice| &slice["providerDialectId"] == dialect)
        .collect();
    let [slice] = slices.as_slice() else {
        return Err(config(&format!(
            "Deployment Group {group_id} has {} wire slices for {}; each member is served from exactly one",
            slices.len(),
            dialect.as_str().unwrap_or_default(),
        )));
    };
    Ok(slice)
}

/// A deployment's one operation. The compiler refuses a deployment with more.
pub(crate) fn deployment_operation(deployment: &Value) -> Result<&Value, EngineError> {
    match deployment["operations"].as_array().map(Vec::as_slice) {
        Some([operation]) if operation.is_object() => Ok(operation),
        Some([_]) => Err(config("expected a deployment operation")),
        operations => Err(config(&format!(
            "Deployment {} has {} operations; it serves exactly one",
            deployment["deploymentId"].as_str().unwrap_or_default(),
            operations.map_or(0, <[Value]>::len),
        ))),
    }
}

fn installed_definition_rows<'a>(
    compiled: &'a Value,
    installed: &Value,
    field: &str,
    registry: &str,
    identity: &str,
) -> Result<BTreeMap<&'a str, &'a Value>, EngineError> {
    let rows = compiled[field]
        .as_array()
        .ok_or_else(|| config("compiled authority lacks installed capability definitions"))?;
    let installed = installed[registry]
        .as_array()
        .ok_or_else(|| config("installed capability definitions are unavailable"))?
        .iter()
        .filter_map(|row| row[identity].as_str().map(|id| (id, row)))
        .collect::<BTreeMap<_, _>>();
    let mut selected = BTreeMap::new();
    for row in rows {
        let id = row[identity]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| config("compiled capability definition lacks an identity"))?;
        if selected.insert(id, row).is_some() {
            return Err(config("compiled authority repeats a capability definition"));
        }
        if installed.get(id).copied() != Some(row) {
            return Err(config(
                "compiled authority changes an installed capability definition",
            ));
        }
    }
    Ok(selected)
}

fn validate_compiled_definition_closure(
    compiled: &Value,
    installed: &Value,
) -> Result<(), EngineError> {
    let contracts = installed_definition_rows(
        compiled,
        installed,
        "behaviorContractDefinitions",
        "behaviorContracts",
        "behaviorContractId",
    )?;
    let domains = installed_definition_rows(
        compiled,
        installed,
        "parameterDomainDefinitions",
        "parameterDomains",
        "parameterDomainId",
    )?;
    for contract in contracts.values() {
        for dependency in contract["requiredBehaviorContractIds"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if !dependency
                .as_str()
                .is_some_and(|id| contracts.contains_key(id))
            {
                return Err(config(
                    "compiled authority omits a required behavior definition",
                ));
            }
        }
    }
    let validate_bindings = |bindings: &Value| -> Result<(), EngineError> {
        for binding in bindings
            .as_array()
            .ok_or_else(|| config("compiled authority lacks binding definitions"))?
        {
            if !binding["behaviorContractId"]
                .as_str()
                .is_some_and(|id| contracts.contains_key(id))
            {
                return Err(config(
                    "compiled binding references a missing behavior definition",
                ));
            }
            for parameter in binding["parameterBindings"]
                .as_array()
                .ok_or_else(|| config("compiled binding lacks parameter definitions"))?
            {
                let domain = parameter["parameterDomainId"]
                    .as_str()
                    .and_then(|id| domains.get(id))
                    .ok_or_else(|| {
                        config("compiled binding references a missing parameter definition")
                    })?;
                if domain["parameterId"] != parameter["parameterId"] {
                    return Err(config(
                        "compiled binding changes an installed parameter definition",
                    ));
                }
            }
        }
        Ok(())
    };
    for deployment in compiled["deployments"].as_array().into_iter().flatten() {
        let operations = deployment["operations"].as_array().map_or(0, Vec::len);
        if operations != 1 {
            return Err(config(&format!(
                "Deployment {} has {operations} operations; it serves exactly one",
                deployment["deploymentId"].as_str().unwrap_or_default(),
            )));
        }
        for operation in deployment["operations"].as_array().into_iter().flatten() {
            validate_bindings(&operation["effectiveBehaviorBindings"])?;
        }
    }
    for group in compiled["deploymentGroups"]
        .as_array()
        .into_iter()
        .flatten()
    {
        for slice in group["operations"]
            .as_array()
            .filter(|slices| !slices.is_empty())
            .ok_or_else(|| config("compiled Group has no wire slice"))?
        {
            if !slice.is_object() || slice.get("deploymentIds").is_some() {
                return Err(config("expected a wire slice without deploymentIds"));
            }
            validate_bindings(&slice["effectiveBehaviorBindings"])?;
        }
        validate_bindings(&group["projectionContract"]["behaviorCeiling"])?;
    }
    for projection in compiled["projectionContracts"]
        .as_array()
        .into_iter()
        .flatten()
    {
        validate_bindings(&projection["behaviorCeiling"])?;
    }
    Ok(())
}

/// The client lanes reviewed for a provider dialect that can sign its
/// reasoning. Bedrock Converse does, and a Group that replays signed state is
/// reviewed on Responses alone. One that admits none has nothing to lose, so
/// it may serve Chat and Messages too, as TypeScript's compiler allows.
pub(crate) fn signed_state_lane(
    client_dialect: Option<&str>,
    provider_dialect: Option<&str>,
    capabilities: &Value,
) -> bool {
    if provider_dialect != Some("bedrock.converse") {
        return true;
    }
    let signed = capabilities.as_array().is_none_or(|capabilities| {
        capabilities.iter().any(|capability| {
            matches!(
                capability.as_str(),
                Some(
                    "reasoning.signed-state"
                        | "reasoning.redacted-state"
                        | "continuation.signed-tool-state"
                )
            )
        })
    });
    match client_dialect {
        Some("openai.responses") => true,
        Some("openai.chat-completions" | "anthropic.messages") => !signed,
        _ => false,
    }
}

pub(crate) fn validate_operation_tuple(
    group: &Value,
    catalogue: &Catalogue,
) -> Result<(), EngineError> {
    let fail = || config("operation tuple is not derived from its members");
    let served = group["deploymentIds"]
        .as_array()
        .ok_or_else(fail)?
        .iter()
        .map(|id| {
            let deployment = catalogue
                .deployment(id.as_str().ok_or_else(fail)?)
                .ok_or_else(fail)?;
            Ok((
                deployment_operation(deployment)?,
                member_slice(group, deployment).map_err(|_| fail())?,
            ))
        })
        .collect::<Result<Vec<_>, EngineError>>()?;
    for slice in group["operations"].as_array().ok_or_else(fail)? {
        let members: Vec<_> = served
            .iter()
            .filter(|(_, own)| own["providerDialectId"] == slice["providerDialectId"])
            .map(|(operation, _)| *operation)
            .collect();
        validate_slice(group, slice, &members, catalogue)?;
    }
    if let Some(summary) = group.get("defaultReasoningSummary") {
        let summary = summary
            .as_str()
            .filter(|summary| ["auto", "concise", "detailed"].contains(summary))
            .ok_or_else(|| config("a Group's default reasoning summary is not a summary level"))?;
        if !served
            .iter()
            .any(|(member, _)| admits_default_summary(catalogue.compiled(), member, summary))
        {
            return Err(config(
                "a Group's default reasoning summary is admitted by no member",
            ));
        }
    }
    Ok(())
}

fn validate_slice(
    group: &Value,
    operation: &Value,
    members: &[&Value],
    catalogue: &Catalogue,
) -> Result<(), EngineError> {
    let fail = || config("operation tuple is not derived from its members");
    let projection = &group["projectionContract"];
    let first = members.first().ok_or_else(fail)?;
    if !signed_state_lane(
        group["clientDialectId"].as_str(),
        first["providerDialectId"].as_str(),
        &group["capabilities"],
    ) {
        return Err(config(
            "a Group serves Bedrock Converse on a lane that can't carry its signed reasoning state",
        ));
    }
    // Gemini on Google AI Studio and on Vertex hold separate continuation
    // domains, and one Group may serve both.
    let mixes_domains = operation["providerDialectId"]
        .as_str()
        .is_some_and(crate::vertex_hosts::mixes_continuation_domains);
    if (operation["operationId"] != projection["semanticOperationId"]
        && !projection["targetOperationIds"]
            .as_array()
            .is_some_and(|ids| ids.contains(&operation["operationId"])))
        || group["clientDialectId"] != projection["clientDialectId"]
        || [
            "providerDialectId",
            "nativeOperationId",
            "requestContractId",
            "responseContractId",
            "streamContractId",
            "replayContractId",
            "replayRetentionMs",
            "errorContractId",
            "continuationDomainId",
        ]
        .iter()
        .filter(|key| !(mixes_domains && **key == "continuationDomainId"))
        .any(|key| {
            members
                .iter()
                .any(|member| operation.get(key) != member.get(key))
        })
        || members
            .iter()
            .any(|member| group.get("continuationPolicyId") != member.get("continuationPolicyId"))
    {
        return Err(fail());
    }
    // A Chat control the Group binds EXACT excludes members that honour it
    // only lossily, for that control only: their loss never joins the Group.
    let exact = exact_chat_control_features(catalogue, &operation["effectiveBehaviorBindings"]);
    let (admission, approvals) = group_fidelity(members, projection, &exact).ok_or_else(fail)?;
    if operation["fidelityAdmission"] != admission
        || operation["reviewedDegradationApprovals"] != approvals
    {
        return Err(fail());
    }
    Ok(())
}

/// A Group's fidelity admission and its degradation approvals (null when it has
/// none), derived from its member operations under its projection, as the
/// compiler derives them. A Group admits what any member admits within its
/// projection: each member narrowed to the ceiling, then the union. A member
/// never narrows another; per request the engine skips a member that cannot
/// honour it. `exact` names the request features the Group's Chat controls
/// promise to honour exactly; a member's loss for one is left out. None when a
/// member admits no strict mode or members disagree on a decision.
pub(crate) fn group_fidelity(
    members: &[&Value],
    projection: &Value,
    exact: &BTreeSet<&str>,
) -> Option<(Value, Value)> {
    let ceiling = &projection["fidelityCeiling"];
    fn rows(value: &Value) -> &[Value] {
        value.as_array().map_or(&[], Vec::as_slice)
    }
    let allowed = |decision: &Value| {
        rows(&ceiling["allowedDegradationIds"]).contains(&decision["degradationId"])
            && rows(&ceiling["reportCarriers"]).iter().any(|carrier| {
                carrier["clientDialectId"] == decision["clientDialectId"]
                    && carrier["reportCarrierId"] == decision["reportCarrierId"]
            })
    };
    let promised_exact = |decision: &Value| {
        decision["when"]["semanticFeatureId"]
            .as_str()
            .is_some_and(|feature| exact.contains(feature))
    };
    let strict = json!("strict");
    let best_effort = json!("best_effort");
    let mut admitted_modes = BTreeSet::new();
    let mut best_effort_default = false;
    let mut decisions = Vec::new();
    for member in members {
        let admission = &member["fidelityAdmission"];
        let mut modes: Vec<_> = rows(&admission["requestModes"])
            .iter()
            .filter(|mode| rows(&ceiling["allowedRequestModes"]).contains(mode))
            .cloned()
            .collect();
        if !modes.contains(&strict) {
            return None;
        }
        let own: Vec<_> = if modes.contains(&best_effort) {
            rows(&admission["degradationDecisions"])
                .iter()
                .filter(|decision| allowed(decision) && !promised_exact(decision))
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        if modes.contains(&best_effort) && own.is_empty() {
            modes = vec![strict.clone()];
        }
        best_effort_default |= modes.contains(&best_effort);
        admitted_modes.extend(modes.iter().filter_map(Value::as_str).map(str::to_owned));
        merge_member_decisions(&mut decisions, own)?;
    }
    let modes: Vec<_> = ["strict", "best_effort"]
        .into_iter()
        .filter(|mode| admitted_modes.contains(*mode))
        .map(|mode| json!(mode))
        .collect();
    let default = if best_effort_default {
        best_effort
    } else {
        strict
    };
    let mut approvals = Vec::new();
    merge_member_decisions(
        &mut approvals,
        members
            .iter()
            .flat_map(|member| rows(&member["reviewedDegradationApprovals"]))
            .filter(|decision| {
                decision["clientDialectId"] == projection["clientDialectId"]
                    && allowed(decision)
                    && !promised_exact(decision)
            })
            .cloned(),
    )?;
    let approvals = if approvals.is_empty() {
        Value::Null
    } else {
        json!(approvals)
    };
    Some((
        json!({"defaultMode":default,"requestModes":modes,"degradationDecisions":decisions}),
        approvals,
    ))
}

/// The request feature each classified Chat control honours, by capability.
const CHAT_CONTROL_SEMANTIC_FEATURES: [(&str, &str); 5] = [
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

/// The classified Chat controls `bindings` bind to the EXACT domain alone, as
/// (capability, semantic feature) pairs.
pub(crate) fn exact_chat_controls(
    catalogue: &Catalogue,
    bindings: &Value,
) -> Vec<(&'static str, &'static str)> {
    let registry = &catalogue.registries()["behaviorContract"];
    let rows = |key: &str| registry[key].as_array().into_iter().flatten();
    // Each binding's contract is looked up once, not once per classified control.
    let exact_capabilities: Vec<&Value> = bindings
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|binding| {
            rows("behaviorContracts")
                .filter(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                })
                .map(move |definition| (&definition["capabilityId"], binding))
        })
        .filter(|(capability, binding)| {
            CHAT_CONTROL_SEMANTIC_FEATURES
                .iter()
                .any(|(control, _)| *capability == control)
                && binding["parameterBindings"]
                    .as_array()
                    .is_some_and(|parameters| parameters.len() == 1)
                && rows("parameterDomains").any(|domain| {
                    domain["parameterDomainId"]
                        == binding["parameterBindings"][0]["parameterDomainId"]
                        && domain["domain"]["kind"] == "enum"
                        && domain["domain"]["values"] == json!(["EXACT"])
                })
        })
        .map(|(capability, _)| capability)
        .collect();
    CHAT_CONTROL_SEMANTIC_FEATURES
        .into_iter()
        .filter(|(control, _)| {
            exact_capabilities
                .iter()
                .any(|capability| *capability == control)
        })
        .collect()
}

/// The classified controls on Responses, with the Chat controls' capabilities.
const CLASSIFIED_RESPONSES_CONTROLS: [&str; 5] = [
    "responses.tools.named-function-choice",
    "responses.tools.required-choice",
    "responses.tools.parallel-calls-disabled",
    "responses.output.json-object",
    "responses.output.json-schema",
];

/// Whether a route holds callers' classified controls to its own bindings, as
/// the installed adapters decide: every Chat Completions route, and a Responses
/// route only if it binds one. Any other route takes a control on its own wire.
pub(crate) fn holds_classified_controls(operation: &Value) -> bool {
    match operation["providerDialectId"].as_str() {
        Some("openai.chat-completions") => true,
        Some("openai.responses") => operation["effectiveBehaviorBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|binding| {
                CLASSIFIED_RESPONSES_CONTROLS
                    .iter()
                    .any(|control| binding["behaviorContractId"] == *control)
            }),
        _ => false,
    }
}

pub(crate) fn holds_classified_control(
    operation: &Value,
    capability: &str,
    catalogue_member: bool,
) -> bool {
    (catalogue_member && capability == "output.json-schema") || holds_classified_controls(operation)
}

/// Why a member cannot promise to honour a classified control exactly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ControlShortfall {
    /// The member, or its Group, binds no reviewed authority for the control.
    Missing,
    /// The member honours the control only with a reviewed loss.
    LossRequired,
}

/// Why a member's bindings of the classified control `capability`, paired
/// with its Group's (`ceiling`), cannot promise to honour it exactly; none
/// when they can. Each binding keeps only the parameters both sides bind.
pub(crate) fn control_shortfalls(
    catalogue: &Catalogue,
    capability: &str,
    ceiling: &[Value],
    member: &[Value],
) -> Result<Vec<ControlShortfall>, crate::error::EngineError> {
    let compiled = catalogue.compiled();
    let definitions = |key: &str| compiled[key].as_array().map_or(&[][..], Vec::as_slice);
    let controls = |binding: &&Value| {
        definitions("behaviorContractDefinitions")
            .iter()
            .any(|definition| {
                definition["behaviorContractId"] == binding["behaviorContractId"]
                    && definition["capabilityId"] == capability
            })
    };
    let parameters = |binding: &Value| -> Vec<Value> {
        binding["parameterBindings"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let selected: Vec<Vec<Value>> = member
        .iter()
        .filter_map(|binding| {
            let restriction = ceiling
                .iter()
                .filter(controls)
                .find(|entry| entry["behaviorContractId"] == binding["behaviorContractId"])?;
            let (own, theirs) = (parameters(binding), parameters(restriction));
            let shared = |parameter: &Value| {
                [&own, &theirs].iter().all(|side| {
                    side.iter()
                        .any(|entry| entry["parameterId"] == parameter["parameterId"])
                })
            };
            let mut paired: Vec<Value> = Vec::new();
            for parameter in own
                .iter()
                .chain(&theirs)
                .filter(|parameter| shared(parameter))
            {
                if !paired.iter().any(|entry| {
                    entry["parameterId"] == parameter["parameterId"]
                        && entry["parameterDomainId"] == parameter["parameterDomainId"]
                }) {
                    paired.push(parameter.clone());
                }
            }
            Some(paired)
        })
        .collect();
    if selected.is_empty() {
        return Ok(vec![ControlShortfall::Missing]);
    }
    let honoring = |parameters: &&Vec<Value>| {
        parameters
            .iter()
            .any(|parameter| parameter["parameterId"] == "control.honoring")
    };
    let exercised: Vec<&Vec<Value>> = selected.iter().filter(honoring).collect();
    let mut shortfalls = Vec::new();
    if exercised.is_empty() {
        shortfalls.push(ControlShortfall::Missing);
    }
    let checked = if exercised.is_empty() {
        selected.iter().collect()
    } else {
        exercised
    };
    for parameter in checked.into_iter().flatten() {
        let domain = definitions("parameterDomainDefinitions")
            .iter()
            .find(|domain| domain["parameterDomainId"] == parameter["parameterDomainId"])
            .filter(|domain| domain["parameterId"] == parameter["parameterId"])
            .ok_or_else(|| crate::error::config("Invalid classified control authority"))?;
        if parameter["parameterId"] == "control.honoring"
            && !(domain["domain"]["kind"] == "enum"
                && domain["domain"]["values"]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|value| value == "EXACT")))
            && !shortfalls.contains(&ControlShortfall::LossRequired)
        {
            shortfalls.push(ControlShortfall::LossRequired);
        }
    }
    Ok(shortfalls)
}

/// Whether a member operation's own Responses summary binding admits a Group's default summary.
pub(crate) fn admits_default_summary(compiled: &Value, operation: &Value, summary: &str) -> bool {
    let domains = &compiled["parameterDomainDefinitions"];
    operation["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|binding| {
            binding["behaviorContractId"] == "behavior.openai.responses.reasoning-summary.v1"
        })
        .flat_map(|binding| {
            binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .filter(|parameter| parameter["parameterId"] == "reasoning.summary")
        .any(|parameter| {
            domains
                .as_array()
                .into_iter()
                .flatten()
                .find(|domain| domain["parameterDomainId"] == parameter["parameterDomainId"])
                .is_some_and(|domain| {
                    domain["domain"]["kind"] == "enum"
                        && domain["domain"]["values"]
                            .as_array()
                            .is_some_and(|values| values.iter().any(|value| value == summary))
                })
        })
}

/// The request features a Group's Chat controls promise to honour exactly.
pub(crate) fn exact_chat_control_features(
    catalogue: &Catalogue,
    bindings: &Value,
) -> BTreeSet<&'static str> {
    exact_chat_controls(catalogue, bindings)
        .into_iter()
        .map(|(_, feature)| feature)
        .collect()
}

/// Members' decisions merged at their (degradation, dialect, carrier)
/// identity, which is all a catalogue reference carries. Members agreeing on
/// everything but default eligibility merge to the eligible one; any other
/// disagreement is refused. The result is sorted, so member order never
/// changes it.
fn merge_member_decisions(
    merged: &mut Vec<Value>,
    decisions: impl IntoIterator<Item = Value>,
) -> Option<()> {
    fn identity(decision: &Value) -> [&str; 3] {
        ["degradationId", "clientDialectId", "reportCarrierId"]
            .map(|key| decision[key].as_str().unwrap_or(""))
    }
    let rule = |decision: &Value| {
        let mut rule = decision.clone();
        rule.as_object_mut()?.remove("defaultEligible");
        Some(rule)
    };
    for decision in decisions {
        match merged
            .iter_mut()
            .find(|existing| identity(existing) == identity(&decision))
        {
            None => merged.push(decision),
            Some(existing) => {
                if rule(existing)? != rule(&decision)? {
                    return None;
                }
                if decision["defaultEligible"] != false {
                    *existing = decision;
                }
            }
        }
    }
    merged.sort_by(|a, b| identity(a).cmp(&identity(b)));
    Some(())
}

// Projected from TypeScript's trusted bindings, including descriptor aliases.
pub(super) fn trusted_native_bindings(catalogue: &Catalogue) -> impl Iterator<Item = &Value> {
    catalogue.facts()["reservedCredentials"]
        .as_array()
        .into_iter()
        .flatten()
}

/// The compiler adds one Group's capacity to the largest reachable fallback list.
fn validate_request_budgets(compiled: &Value, model_groups: &[Value]) -> Result<(), EngineError> {
    let invalid = || config("invalid compiled Group request attempt budget");
    let groups: BTreeMap<_, _> = compiled["deploymentGroups"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .filter_map(|group| Some((group["groupId"].as_str()?, group)))
        .collect();
    fn capacity<'a>(
        id: &'a str,
        groups: &BTreeMap<&str, &'a Value>,
        path: &mut Vec<&'a str>,
        checked: &mut BTreeMap<&'a str, u64>,
    ) -> Option<u64> {
        if path.len() >= 16 || path.contains(&id) {
            return None;
        }
        if let Some(verified) = checked.get(id) {
            return Some(*verified);
        }
        let group = groups.get(id)?;
        let own = group["totalNativeAttemptCeiling"].as_u64()?;
        path.push(id);
        let mut largest = 0;
        for rule in group["routing"]["fallbackRules"].as_array()? {
            let mut sum = 0;
            for target in rule["fallbackGroupIds"].as_array()? {
                let child = target.as_str()?;
                sum += capacity(child, groups, path, checked)?;
                if sum + own > 16 {
                    return None;
                }
            }
            largest = largest.max(sum);
        }
        path.pop();
        checked.insert(id, own + largest);
        Some(own + largest)
    }
    let mut checked = BTreeMap::new();
    for (&id, group) in &groups {
        let routing = &group["routing"];
        let budget = routing.get("maxRequestNativeAttempts");
        if budget.is_some_and(|v| v.as_u64().is_none_or(|n| !(1..=16).contains(&n))) {
            return Err(invalid());
        }
        if routing["fallbackRules"]
            .as_array()
            .is_some_and(|rules| !rules.is_empty())
        {
            let expected =
                capacity(id, &groups, &mut Vec::new(), &mut checked).ok_or_else(invalid)?;
            if budget.and_then(Value::as_u64) != Some(expected) {
                return Err(invalid());
            }
        }
    }
    for group in model_groups {
        let budget = group["maxRequestNativeAttempts"]
            .as_u64()
            .filter(|n| (1..=16).contains(n))
            .ok_or_else(invalid)?;
        for dialect in group["clientDialects"].as_array().ok_or_else(invalid)? {
            let mut available = 0;
            for candidate in dialect["candidates"].as_array().ok_or_else(invalid)? {
                let id = candidate["groupId"].as_str().ok_or_else(invalid)?;
                let member = groups.get(id).ok_or_else(invalid)?;
                available += member["totalNativeAttemptCeiling"]
                    .as_u64()
                    .ok_or_else(invalid)?;
            }
            if budget > available {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

pub(super) fn validate_catalogue(authority: Value) -> Result<Catalogue, EngineError> {
    let bundled = Catalogue::bundled().map_err(|e| config(&e.to_string()))?;
    validate_catalogue_with_bundled(Some(authority), bundled)
}

pub(super) fn validate_catalogue_with_bundled(
    authority: Option<Value>,
    bundled: &Catalogue,
) -> Result<Catalogue, EngineError> {
    if bundled.facts()["reservedCredentials"]
        .as_array()
        .is_none_or(Vec::is_empty)
    {
        return Err(config("bundled provider facts lack reserved credentials"));
    }
    let supplied = authority
        .map(|authority| {
            bundled
                .with_compiled(authority)
                .map_err(|e| config(&e.to_string()))
        })
        .transpose()?;
    let catalogue = supplied.as_ref().unwrap_or(bundled);
    // Before any credential is read: the reviewed Vertex rows and their reserved key.
    crate::vertex_hosts::assert_vertex_bindings(catalogue).map_err(config)?;
    // And Snowflake's reviewed row and its reserved key and user.
    crate::snowflake_hosts::assert_snowflake_bindings(catalogue).map_err(config)?;
    crate::bedrock_converse::assert_converse_bindings(catalogue).map_err(config)?;
    // And Cohere's reviewed binding and its reserved key.
    crate::cohere_direct::assert_cohere_bindings(catalogue).map_err(config)?;
    // A compiled document may retain only its dependency closure. Every retained
    // definition still belongs to the installed registry, and every reference
    // must resolve within that exact selection.
    validate_compiled_definition_closure(
        catalogue.compiled(),
        &bundled.registries()["behaviorContract"],
    )?;
    if catalogue.compiled().get("upstreamCapabilityDefinitions")
        != bundled.compiled().get("upstreamCapabilityDefinitions")
    {
        return Err(config(
            "compiled authority changes installed upstream capability definitions",
        ));
    }
    for group in catalogue.compiled()["deploymentGroups"]
        .as_array()
        .into_iter()
        .flatten()
    {
        validate_operation_tuple(group, catalogue)?;
        for (field, registry, rows, id, version) in [
            (
                "projectionContract",
                "projectionContract",
                "contracts",
                "projectionContractId",
                "projectionContractVersion",
            ),
            (
                "routingStrategy",
                "routingStrategy",
                "strategies",
                "routingStrategyId",
                "routingStrategyVersion",
            ),
        ] {
            let installed = bundled.registries()[registry][rows]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| {
                    entry[id] == group[field][id] && entry[version] == group[field][version]
                });
            if installed != Some(&group[field]) {
                return Err(config(
                    "compiled Group changes an installed projection or routing strategy",
                ));
            }
        }
        let own_limit = group["totalNativeAttemptCeiling"].as_u64();
        let capacity: u64 = group["deploymentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| catalogue.deployment(id.as_str()?))
            .filter_map(|deployment| deployment["limits"]["maxNativeAttempts"].as_u64())
            .fold(0, u64::saturating_add);
        if own_limit.is_none_or(|limit| {
            !(1..=16).contains(&limit)
                || Some(limit) != group["routing"]["maxTotalNativeAttempts"].as_u64()
                || limit > capacity
                || limit
                    > group["routingStrategy"]["maximumNativeAttempts"]
                        .as_u64()
                        .unwrap_or_default()
        }) {
            return Err(config(
                "compiled Group exceeds its installed attempt ceiling",
            ));
        }
        // A follow-up turn's in-place retries stay inside the strategy's
        // attempt maximum and are not combined with cross-group fallback.
        let follow_up_retry = &group["routingStrategy"]["followUpRetry"];
        if !follow_up_retry.is_null() {
            let tries = follow_up_retry["attemptsPerDeployment"].as_u64();
            let maximum = group["routingStrategy"]["maximumNativeAttempts"].as_u64();
            let has_fallback = group["routing"]["fallbackRules"]
                .as_array()
                .is_some_and(|rules| !rules.is_empty());
            let fits = match (own_limit, tries, maximum) {
                (Some(limit), Some(tries), Some(maximum)) => limit.saturating_mul(tries) <= maximum,
                _ => false,
            };
            if !fits || has_fallback {
                return Err(config(
                    "compiled Group's follow-up retries exceed its installed strategy",
                ));
            }
        }
    }
    validate_request_budgets(catalogue.compiled(), catalogue.model_groups())?;
    for group in catalogue.model_groups() {
        // A reserved row is only installed by Catalogue::bundled and its reviewed
        // program is sealed with it, independently of the ordinary Group registry.
        if catalogue.facts()["revisionInputs"]
            .get("resolvedRoutersDigest")
            .is_some()
            && group["publicModelId"]
                .as_str()
                .is_some_and(|id| id.starts_with("aa/"))
        {
            continue;
        }
        let strategy = &group["modelGroupStrategy"];
        let installed = bundled.registries()["modelGroupStrategy"]["strategies"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| {
                entry["id"] == strategy["modelGroupStrategyId"]
                    && entry["version"] == strategy["modelGroupStrategyVersion"]
            });
        if let Some(installed) = installed {
            let mut actual = strategy
                .as_object()
                .ok_or_else(|| config("invalid compiled ModelGroup strategy"))?
                .clone();
            let id = actual
                .remove("modelGroupStrategyId")
                .ok_or_else(|| config("missing strategy identity"))?;
            let version = actual
                .remove("modelGroupStrategyVersion")
                .ok_or_else(|| config("missing strategy version"))?;
            actual.remove("strategyDigest");
            actual.insert("id".into(), id);
            actual.insert("version".into(), version);
            if &Value::Object(actual) != installed {
                return Err(config(
                    "compiled ModelGroup changes an installed reviewed strategy",
                ));
            }
        } else if group["strategySource"] != "operator"
            || strategy["modelGroupStrategyId"]
                .as_str()
                .is_none_or(|id| id.starts_with("model-group."))
        {
            return Err(config(
                "compiled ModelGroup references an uninstalled reviewed strategy",
            ));
        }
        if group["maxRequestNativeAttempts"].as_u64().unwrap_or(0)
            > strategy["maximumNativeAttempts"].as_u64().unwrap_or(0)
        {
            return Err(config(
                "compiled ModelGroup exceeds its strategy attempt ceiling",
            ));
        }
    }
    if !tenant_slots::bindings_consistent(
        catalogue.compiled()["deployments"]
            .as_array()
            .ok_or_else(|| config("compiled authority lacks deployments"))?,
    ) {
        return Err(config("compiled tenant endpoint bindings disagree"));
    }
    for deployment in catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let installed_template = bundled.compiled()["deployments"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|candidate| {
                candidate["providerApiId"] == deployment["providerApiId"]
                    && candidate.get("slots").is_some()
            });
        let installed = bundled.compiled()["deployments"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|installed| {
                [
                    "providerId",
                    "providerApiId",
                    "upstreamModelId",
                    "trustedImplementationId",
                    "providerApiOrigin",
                    "slots",
                    "adapterManifestRef",
                ]
                .iter()
                .all(|key| installed.get(key) == deployment.get(key))
                    && (installed_template
                        || ["providerTenantId", "credentialResolverRef"]
                            .iter()
                            .all(|key| installed.get(key) == deployment.get(key)))
            })
            .ok_or_else(|| config("compiled deployment changes installed upstream authority"))?;
        // A Vertex row serves its own reviewed account: its ProviderTenant,
        // credential and slot references, as Python and TypeScript pin them.
        if !crate::vertex_hosts::vertex_account_unchanged(installed, deployment) {
            return Err(config(
                "compiled deployment changes a Vertex row's reviewed account",
            ));
        }
        if let Some(transport) = deployment.get("nativeBatchTransport") {
            let reviewed = &installed["nativeBatchTransport"];
            let mut seen = std::collections::BTreeSet::new();
            let narrowed = transport["operations"].as_array().is_some_and(|ops| {
                !ops.is_empty()
                    && ops.iter().all(|op| {
                        seen.insert(op["nativeOperationId"].as_str())
                            && reviewed["operations"]
                                .as_array()
                                .is_some_and(|rows| rows.contains(op))
                    })
            });
            if !narrowed
                || transport.as_object().is_none_or(|fields| fields.len() != 4)
                || ["driverId", "basePath", "originPolicy"]
                    .iter()
                    .any(|key| transport.get(key) != reviewed.get(key))
            {
                return Err(config(
                    "compiled deployment changes installed Batch transport",
                ));
            }
        }
        let mut limits = deployment["limits"].clone();
        if limits["maxNativeAttempts"]
            .as_u64()
            .is_none_or(|n| !(1..=16).contains(&n))
        {
            return Err(config("invalid deployment native-attempt ceiling"));
        }
        limits["maxNativeAttempts"] = installed["limits"]["maxNativeAttempts"].clone();
        if limits != installed["limits"] {
            return Err(config(
                "compiled deployment changes installed native capability facts",
            ));
        }
        // wireModelId is an operator-selected wire spelling, not upstream capability authority.
        for key in [
            "operations",
            "native",
            "nativeTransport",
            "modelPathSegments",
        ] {
            if installed.get(key) != deployment.get(key) {
                return Err(config(
                    "compiled deployment changes installed native capability facts",
                ));
            }
        }
        // Cohere's binding is reviewed in code until delivered facts carry it.
        let cohere = crate::cohere_direct::binding();
        if !catalogue.facts()["providerBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(std::iter::once(&cohere))
            .any(|binding| {
                binding["providerId"] == deployment["providerId"]
                    && binding["trustedImplementationId"] == deployment["trustedImplementationId"]
                    && binding["origin"] == deployment["providerApiOrigin"]
                    && (installed_template
                        || (binding["providerTenantId"] == deployment["providerTenantId"]
                            && binding["credential"]
                                == deployment["credentialResolverRef"]["reference"]))
            })
            || (installed_template
                && (!tenant_slots::valid_environment_reference(
                    &deployment["credentialResolverRef"],
                ) || trusted_native_bindings(catalogue).any(|binding| {
                    binding["providerId"] != deployment["providerId"]
                        && binding["credential"] == deployment["credentialResolverRef"]["reference"]
                })))
        {
            return Err(config(
                "compiled deployment is outside installed provider authority",
            ));
        }
        let manifest = catalogue.registries()["adapter"]["manifests"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|manifest| {
                manifest["adapterId"] == deployment["adapterManifestRef"]["adapterId"]
                    && manifest["adapterVersion"]
                        == deployment["adapterManifestRef"]["adapterVersion"]
                    && manifest["trustedImplementationId"] == deployment["trustedImplementationId"]
            })
            .ok_or_else(|| config("compiled adapter manifest is not installed"))?;
        for operation in deployment["operations"].as_array().into_iter().flatten() {
            let installed = manifest["operations"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|candidate| candidate["operationId"] == operation["operationId"])
                .ok_or_else(|| config("compiled operation is not installed"))?;
            if installed["authProfileId"] != operation["authProfileId"]
                || installed["providerDialectId"] != operation["providerDialectId"]
            {
                return Err(config(
                    "compiled operation changes installed transport authority",
                ));
            }
        }
    }
    // The installed catalogue is copied only once it has passed.
    Ok(supplied.unwrap_or_else(|| bundled.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_member_reads_its_slice_and_a_deployment_its_one_operation() {
        let slice = json!({"operationId":"chat","providerDialectId":"chat"});
        let other = json!({"operationId":"chat","providerDialectId":"messages"});
        let group = json!({"groupId":"g","deploymentIds":["a","b"],"operations":[other, slice]});
        let member = |id: &str, wire: &Value| json!({"deploymentId":id,"operations":[wire]});
        assert_eq!(member_slice(&group, &member("a", &other)).unwrap(), &other);
        assert_eq!(member_slice(&group, &member("b", &slice)).unwrap(), &slice);
        let deployment = |operations: Value| json!({"deploymentId":"a","operations":operations});
        assert_eq!(
            deployment_operation(&deployment(json!([slice]))).unwrap(),
            &slice
        );
        let message = |result: Result<&Value, EngineError>| result.unwrap_err().to_string();
        let slices = |operations: Value| json!({"groupId":"g","operations":operations});
        for (refused, expected) in [
            (
                message(member_slice(&group, &member("c", &slice))),
                "Deployment c is not a member of Deployment Group g",
            ),
            (
                message(member_slice(
                    &json!({"groupId":"g","deploymentIds":["b"],"operations":[other]}),
                    &member("b", &slice),
                )),
                "Deployment Group g has 0 wire slices for chat; each member is served from exactly one",
            ),
            (
                message(single_wire_operation(&slices(json!([slice, slice])))),
                "Deployment Group g has 2 wire slices; it is served from exactly one",
            ),
            (
                message(single_wire_operation(&slices(json!([null])))),
                "expected a wire slice without deploymentIds",
            ),
            (
                message(single_wire_operation(&slices(
                    json!([{"deploymentIds":["a"]}]),
                ))),
                "expected a wire slice without deploymentIds",
            ),
            (
                message(deployment_operation(&deployment(json!([])))),
                "Deployment a has 0 operations; it serves exactly one",
            ),
            (
                message(deployment_operation(&deployment(json!([slice, slice])))),
                "Deployment a has 2 operations; it serves exactly one",
            ),
            (
                message(deployment_operation(&deployment(json!([null])))),
                "expected a deployment operation",
            ),
        ] {
            assert_eq!(refused, expected);
        }
    }

    #[test]
    fn compiled_fallback_and_model_budgets_are_bounded_by_reachable_group_capacity() {
        let root = json!({"groupId":"a","totalNativeAttemptCeiling":1,"routing":{
            "maxRequestNativeAttempts":3,"fallbackRules":[
                {"failureClassId":"timeout","fallbackGroupIds":["b"]},
                {"failureClassId":"provider-unavailable","fallbackGroupIds":["b","c"]}]}});
        let leaf =
            |id| json!({"groupId":id,"totalNativeAttemptCeiling":1,"routing":{"fallbackRules":[]}});
        let mut compiled = json!({"deploymentGroups":[root,leaf("b"),leaf("c")],
            "modelGroups":[{"maxRequestNativeAttempts":2,"clientDialects":[{"candidates":[{"groupId":"a"},{"groupId":"c"}]}]}]});
        let validate = |compiled: &Value| {
            validate_request_budgets(compiled, compiled["modelGroups"].as_array().unwrap())
        };
        assert!(validate(&compiled).is_ok());
        compiled["modelGroups"][0]["maxRequestNativeAttempts"] = json!(3);
        assert!(validate(&compiled).is_err());
        compiled["modelGroups"][0]["maxRequestNativeAttempts"] = json!(1);
        compiled["deploymentGroups"][0]["routing"]["maxRequestNativeAttempts"] = json!(4);
        assert!(validate(&compiled).is_err());
    }
}
