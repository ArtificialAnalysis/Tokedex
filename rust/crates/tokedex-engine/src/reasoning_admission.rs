//! Closed canonical reasoning controls use the Group and selected member's shared authority.
use crate::error::{EngineError, config};
use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;
use tokedex_codecs::canonical::unsupported;
use tokedex_core::errors::{
    FidelityError, FidelityPhase, RouterError, mark_candidate_local_refusal,
};
use tokedex_core::ir::{FidelityDegradation, FidelityDegradationAction};

const OUTSIDE_AUTHORITY: &str = "reasoning control is outside the selected deployment authority";
const OUTSIDE_DOMAIN: &str = "reasoning control is outside the selected deployment domain";

/// Only an absent binding or an unaccepted value widens an effort ranking.
/// An approximation refusal still tells the caller to select best effort.
pub(super) fn effort_slot_refusal(error: &EngineError) -> bool {
    matches!(error, EngineError::Router(error)
        if matches!(error.as_ref(), tokedex_core::errors::RouterError::FidelityError(error)
            if !error.issues.is_empty() && error.issues.iter().all(|issue|
                issue.path == "$.reasoning.effort"
                    && (matches!(issue.feature.as_str(), OUTSIDE_AUTHORITY | OUTSIDE_DOMAIN)
                        || issue.code.as_deref() == Some("reasoning-effort-value-unadmitted")))))
}

const CONTROLS: [(&str, &str); 6] = [
    ("reasoning.mode", "mode"),
    ("reasoning.effort", "effort"),
    ("reasoning.summary", "summary"),
    ("reasoning.context", "context"),
    ("reasoning.thinking-budget-tokens", "budgetTokens"),
    ("reasoning.include-thoughts", "includeThoughts"),
];
fn contains(value: &Value, domain: &Value) -> bool {
    if domain["kind"] == "enum" {
        return domain["values"]
            .as_array()
            .is_some_and(|values| values.contains(value));
    }
    let integer = |value: &Value| {
        value
            .as_i64()
            .map(i128::from)
            .or_else(|| value.as_u64().map(i128::from))
    };
    match (
        integer(value),
        integer(&domain["minimum"]),
        integer(&domain["maximum"]),
        integer(&domain["step"]),
    ) {
        (Some(value), Some(min), Some(max), Some(step)) if step > 0 => {
            value >= min && value <= max && (value - min) % step == 0
        }
        _ => false,
    }
}
const BUDGET_AS_LEVEL: &str = "approximate-thinking-budget-as-level";

/// The level whose budget is nearest; a tie goes to the lower level, as a
/// budget is a ceiling on thinking.
fn nearest_thinking_level(levels: &[Value], budget: i128) -> Option<&str> {
    let budget_of = |level: &Value| level["budgetTokens"].as_i64().map(i128::from);
    let mut nearest = levels.first()?;
    for level in &levels[1..] {
        if (budget_of(level)? - budget).abs() < (budget_of(nearest)? - budget).abs() {
            nearest = level;
        }
    }
    nearest["effort"].as_str()
}

/// A budget a member that takes only named levels serves at best effort as
/// the nearest one. The request is rewritten in place; the loss is returned.
fn budget_as_level(
    request: &mut Value,
    slice: &Value,
    operation: &Value,
) -> Result<Option<FidelityDegradation>, EngineError> {
    let Some(levels) = operation["thinkingBudgetLevels"].as_array() else {
        return Ok(None);
    };
    let Some(budget) = request
        .pointer("/reasoning/budgetTokens")
        .and_then(|value| {
            value
                .as_i64()
                .map(i128::from)
                .or_else(|| value.as_u64().map(i128::from))
        })
    else {
        return Ok(None);
    };
    let decision = slice["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|rule| rule["degradationId"] == BUDGET_AS_LEVEL && rule["action"] == "approximate");
    let binds_budget = paired(slice, operation).iter().any(|binding| {
        binding["parameterBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|parameter| parameter["parameterId"] == "reasoning.thinking-budget-tokens")
    });
    let Some(decision) = decision.filter(|_| {
        request["fidelity"] == "best_effort"
            && request
                .pointer("/reasoning/effort")
                .is_none_or(Value::is_null)
            && !binds_budget
    }) else {
        return Ok(None);
    };
    let effort = nearest_thinking_level(levels, budget)
        .ok_or_else(|| config("invalid compiled thinking budget levels"))?
        .to_owned();
    let reasoning = request["reasoning"]
        .as_object_mut()
        .expect("a budget implies reasoning");
    reasoning.remove("budgetTokens");
    if reasoning.get("mode") == Some(&json!("manual")) {
        reasoning.remove("mode");
    }
    reasoning.insert("effort".into(), json!(effort));
    Ok(Some(FidelityDegradation {
        reasoning: None,
        code: decision["resultContract"]["reportCode"]
            .as_str()
            .ok_or_else(|| config("compiled degradation lacks report code"))?
            .into(),
        path: decision["when"]["canonicalPath"]
            .as_str()
            .ok_or_else(|| config("compiled degradation lacks its canonical path"))?
            .into(),
        related_paths: None,
        feature: "thinking budget as level".into(),
        action: FidelityDegradationAction::Approximate,
        source: budget.to_string(),
        target: Some(effort),
        reason: "This model takes named thinking levels here but no token budget, so the budget is sent as the level it is nearest.".into(),
        provider_profile_id: None,
    }))
}

fn paired(slice: &Value, operation: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    let ceiling = slice["effectiveBehaviorBindings"].as_array();
    for binding in operation["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let Some(restriction) = ceiling
            .into_iter()
            .flatten()
            .find(|candidate| candidate["behaviorContractId"] == binding["behaviorContractId"])
        else {
            continue;
        };
        let member = binding["parameterBindings"].as_array();
        let allowed = restriction["parameterBindings"].as_array();
        let mut parameters = Vec::new();
        for parameter in member
            .into_iter()
            .flatten()
            .chain(allowed.into_iter().flatten())
        {
            if member
                .into_iter()
                .flatten()
                .any(|entry| entry["parameterId"] == parameter["parameterId"])
                && allowed
                    .into_iter()
                    .flatten()
                    .any(|entry| entry["parameterId"] == parameter["parameterId"])
                && !parameters.contains(parameter)
            {
                parameters.push(parameter.clone());
            }
        }
        result.push(json!({"behaviorContractId":binding["behaviorContractId"],"parameterBindings":parameters}));
    }
    result
}

pub(super) fn effort_domain<'a>(catalogue: &'a Catalogue, bindings: &[Value]) -> Vec<&'a str> {
    let mut sets = bindings
        .iter()
        .flat_map(|binding| {
            binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
        .map(|parameter| {
            parameter["parameterDomainId"]
                .as_str()
                .into_iter()
                .flat_map(|id| catalogue.parameter_domains(id))
                .find(|domain| {
                    domain["parameterId"] == parameter["parameterId"]
                        && domain["domain"]["kind"] == "enum"
                })
                .and_then(|domain| domain["domain"]["values"].as_array())
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
        });
    let mut common = sets.next().unwrap_or_default();
    for set in sets {
        common.retain(|value| set.contains(value));
    }
    common
}

fn hosted_effort_refusal(available: &[&str]) -> EngineError {
    let available = available
        .iter()
        .map(|value| format!("\"{value}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let mut issue = tokedex_core::ir::unsupported(
        "$.reasoning.effort",
        &format!("this route can forward only {available}; send one of those or omit it"),
        None,
    );
    issue.code = Some("reasoning-effort-value-unadmitted".into());
    RouterError::FidelityError(mark_candidate_local_refusal(FidelityError::new(
        vec![issue],
        FidelityPhase::Request,
    )))
    .into()
}

pub(super) fn accepts_disabled_thinking(deployment: &Value) -> bool {
    deployment["native"]["messagesWire"]["disabledThinking"] == "accepted"
}

/// Whether best effort sends this effort unchanged to a Messages model that ignores it.
fn forwards_ignored_effort(
    deployment: &Value,
    slice: &Value,
    request: &Value,
    effort: &Value,
) -> bool {
    request["fidelity"] == "best_effort"
        && effort.as_str().is_some_and(|effort| effort != "none")
        && deployment["native"]["messagesWire"]["reasoningEffort"] == "ignored"
        && slice["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|decision| {
                decision["when"]["canonicalPath"] == "$.reasoning.effort"
                    && decision["action"] == "forward_unhonoured"
            })
}

// Leading instructions may arrive separately or as part of the input.
fn fresh_user_turn(request: &Value) -> bool {
    let instruction = |item: &Value| {
        item["type"] == "message" && matches!(item["role"].as_str(), Some("system" | "developer"))
    };
    match &request["instructions"] {
        Value::Null | Value::String(_) => {}
        Value::Array(items) if items.iter().all(instruction) => {}
        _ => return false,
    }
    match &request["input"] {
        Value::String(_) => true,
        Value::Array(items) => items.split_last().is_some_and(|(user, prefix)| {
            user["type"] == "message" && user["role"] == "user" && prefix.iter().all(instruction)
        }),
        _ => false,
    }
}

// Compatible hosts can merge both raw namespaces before encoding.
fn has_chat_overrides(request: &Value, deployment: &Value) -> bool {
    let other = &request["providerOptions"]["other"];
    let filled = |bag: &Value| bag.as_object().is_some_and(|fields| !fields.is_empty());
    // A Chat target is also sent the raw Chat fields beside the canonical ones.
    filled(&request["extensions"]["openai.chat"])
        || filled(&other["openai"])
        || deployment["providerId"]
            .as_str()
            .is_some_and(|provider| filled(&other[provider]))
}

/// Whether raw fields beside `reasoning` set how a model reasons. Any other raw field there is its
/// codec's to send or refuse.
fn sets_reasoning(raw: &Value) -> bool {
    raw.as_object().into_iter().flatten().any(|(_, bag)| {
        ["effort", "mode", "summary", "context", "budget_tokens"]
            .iter()
            .any(|field| bag.get(field).is_some())
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn prepare(
    catalogue: &Catalogue,
    request: &mut Value,
    group: &Value,
    slice: &Value,
    (deployment, operation): (&Value, &Value),
    preserved: bool,
    pinned: bool,
    hosted: bool,
) -> Result<Vec<FidelityDegradation>, EngineError> {
    let registry = &catalogue.registries()["behaviorContract"];
    let definitions = registry["behaviorContracts"]
        .as_array()
        .ok_or_else(|| config("missing behavior definitions"))?;
    let domains = registry["parameterDomains"]
        .as_array()
        .ok_or_else(|| config("missing behavior domains"))?;
    // Absent controls have no parameter domains to intersect. A native
    // Messages output effort is a control even without a reasoning object.
    if request.get("reasoning").is_none()
        && request
            .pointer("/providerOptions/anthropic/outputConfig/effort")
            .is_none()
    {
        return Ok(Vec::new());
    }
    let levelled = budget_as_level(request, slice, operation)?;
    let original = request.clone();
    // A null control asks for nothing.
    let mut reasoning = original["reasoning"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    reasoning.retain(|_, value| !value.is_null());
    let mut bindings = paired(slice, operation);
    if hosted {
        let mut available = effort_domain(catalogue, &bindings);
        if group["clientDialectId"] == "anthropic.messages" {
            // The Messages ingress expresses `none` with disabled thinking and
            // every other named level except `minimal` with output_config.effort.
            available.retain(|effort| *effort != "minimal");
        }
        let effort = reasoning.get("effort").filter(|value| !value.is_null());
        if let Some(effort) = effort
            && !available.is_empty()
            && !effort
                .as_str()
                .is_some_and(|effort| available.contains(&effort))
        {
            return Err(hosted_effort_refusal(&available));
        }
        if available.is_empty() {
            for binding in &mut bindings {
                if let Some(parameters) = binding["parameterBindings"].as_array_mut() {
                    parameters.retain(|parameter| parameter["parameterId"] != "reasoning.effort");
                }
            }
        }
    }
    if slice["requestContractId"] == "google.generate-content.request.v2"
        && reasoning.contains_key("effort")
        && reasoning.contains_key("budgetTokens")
    {
        return Err(unsupported(
            "$.reasoning",
            "simultaneous Google thinking level and token budget are not admitted",
        )
        .into());
    }
    if let Some(effort) = original.pointer("/providerOptions/anthropic/outputConfig/effort") {
        let selected = bindings
            .iter()
            .filter(|binding| {
                definitions.iter().any(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                        && definition["capabilityId"] == "reasoning.control"
                })
            })
            .flat_map(|binding| {
                binding["parameterBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
            })
            .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
            .collect::<Vec<_>>();
        if group["clientDialectId"] != slice["providerDialectId"]
            || !forwards_ignored_effort(deployment, slice, &original, effort)
                && (selected.is_empty()
                    || selected.iter().any(|parameter| {
                        domains
                            .iter()
                            .find(|domain| {
                                domain["parameterDomainId"] == parameter["parameterDomainId"]
                            })
                            .is_none_or(|domain| !contains(effort, &domain["domain"]))
                    }))
        {
            return Err(unsupported(
                "$.providerOptions.anthropic.outputConfig.effort",
                "output effort is outside the same-protocol deployment authority",
            )
            .into());
        }
    }
    let decisions = slice["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut losses = levelled.into_iter().collect::<Vec<_>>();
    let mut skip_domain = std::collections::BTreeSet::new();
    for (capability, requested) in [
        (
            "reasoning.control",
            reasoning.iter().any(|(key, value)| match key.as_str() {
                "display" | "includeThoughts" => false,
                "extensions" => sets_reasoning(value),
                _ => true,
            }),
        ),
        (
            "reasoning.include-thoughts",
            reasoning.contains_key("includeThoughts"),
        ),
    ] {
        if !requested {
            continue;
        }
        let selected = bindings
            .iter()
            .filter(|binding| {
                definitions.iter().any(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                        && definition["capabilityId"] == capability
                })
            })
            .collect::<Vec<_>>();
        let manual = reasoning.get("mode") == Some(&json!("manual"))
            && reasoning
                .get("budgetTokens")
                .is_some_and(|value| !value.is_null());
        let requested = CONTROLS
            .iter()
            .filter(|(id, field)| {
                if capability == "reasoning.include-thoughts" {
                    *field == "includeThoughts" && reasoning.contains_key(*field)
                } else {
                    *field != "includeThoughts"
                        && (!manual || *id != "reasoning.mode")
                        && reasoning.get(*field).is_some_and(|value| !value.is_null())
                }
            })
            .copied()
            .collect::<Vec<_>>();
        if selected.is_empty() && requested.is_empty() {
            return Err(unsupported(
                "$.reasoning",
                "selected deployment has no reviewed reasoning authority",
            )
            .into());
        }
        let mut stated = vec![];
        for (id, field) in &requested {
            let parameters = selected
                .iter()
                .flat_map(|binding| {
                    binding["parameterBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .filter(|parameter| parameter["parameterId"] == *id)
                .collect::<Vec<_>>();
            if *field == "effort" && reasoning[*field] == "none" {
                if operation["effectiveBehaviorBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|binding| {
                        binding["behaviorContractId"] == "behavior.chat.reasoning-off-by-default.v1"
                    })
                    && (original["tools"]
                        .as_array()
                        .is_some_and(|items| !items.is_empty())
                        || !original["previousResponseId"].is_null()
                        || !original["providerOptions"]["openai"].is_null()
                        || has_chat_overrides(&original, deployment)
                        || !fresh_user_turn(&original))
                {
                    return Err(unsupported(
                        "$.reasoning.effort",
                        "cannot guarantee reasoning off for this turn",
                    )
                    .into());
                }
                if !selected.is_empty() && accepts_disabled_thinking(deployment) {
                    // Disabled thinking exercises the Messages switch, not an effort level.
                    skip_domain.insert(*id);
                    continue;
                }
                if parameters.is_empty() || operation["providerDialectId"] == "anthropic.messages" {
                    return Err(unsupported("$.reasoning.effort", OUTSIDE_AUTHORITY).into());
                }
            }
            if *field == "effort"
                && forwards_ignored_effort(deployment, slice, &original, &reasoning[*field])
            {
                stated.push((*id, *field));
                skip_domain.insert(*id);
                continue;
            }
            let switch_only = *field == "effort"
                && reasoning[*field] != "none"
                && original["fidelity"] == "best_effort"
                && (accepts_disabled_thinking(deployment)
                    || operation["effectiveBehaviorBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|binding| {
                            matches!(
                                binding["behaviorContractId"].as_str(),
                                Some(
                                    "behavior.chat.disable-thinking-switch.v1"
                                        | "behavior.chat.reasoning-off-by-default.v1"
                                )
                            )
                        }))
                && effort_domain(catalogue, &bindings) == ["none"];
            if !parameters.is_empty() && !switch_only {
                stated.push((*id, *field));
                continue;
            }
            let path = format!("$.reasoning.{field}");
            let decision = decisions.iter().find(|decision| {
                decision["when"]["canonicalPath"] == path
                    && decision["action"] != "approximate"
                    && decision["action"] != "forward_unhonoured"
            });
            let Some(decision) = decision.filter(|_| original["fidelity"] == "best_effort") else {
                return Err(unsupported(&path, OUTSIDE_AUTHORITY).into());
            };
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "reasoning transformation cannot preserve the native request",
                )
                .into());
            }
            let manual_mode = *field == "budgetTokens" && manual;
            losses.push(FidelityDegradation{
                reasoning: None,
                code:decision["resultContract"]["reportCode"].as_str().ok_or_else(||config("compiled degradation lacks report code"))?.into(),path,
                related_paths:manual_mode.then(||vec!["$.reasoning.mode".into()]),
                feature:format!("unbound reasoning control {id}"),
                action:serde_json::from_value(decision["action"].clone()).map_err(|_|config("invalid compiled degradation action"))?,
                source:(*id).into(),target:Some("provider_default".into()),
                reason:"This Group selects no reviewed authority for the control, so the target decides for itself.".into(),provider_profile_id:None,
            });
            skip_domain.insert(*id);
            request["reasoning"]
                .as_object_mut()
                .expect("reasoning")
                .remove(*field);
            if manual_mode {
                request["reasoning"]
                    .as_object_mut()
                    .expect("reasoning")
                    .remove("mode");
            }
        }
        if !requested.is_empty() && stated.is_empty() {
            continue;
        }
        let exercised = selected
            .iter()
            .copied()
            .filter(|binding| {
                binding["parameterBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|parameter| stated.iter().any(|(id, _)| parameter["parameterId"] == *id))
            })
            .collect::<Vec<_>>();
        for binding in if exercised.is_empty() {
            selected
        } else {
            exercised
        } {
            let definition = definitions
                .iter()
                .find(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                })
                .ok_or_else(|| config("missing behavior definition"))?;
            for parameter in binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let Some((id, field)) = CONTROLS
                    .iter()
                    .find(|(id, _)| parameter["parameterId"] == *id)
                else {
                    continue;
                };
                if skip_domain.contains(id) {
                    continue;
                }
                let domain = domains
                    .iter()
                    .find(|domain| {
                        domain["parameterDomainId"] == parameter["parameterDomainId"]
                            && domain["parameterId"] == *id
                    })
                    .ok_or_else(|| config("unknown behavior parameter domain"))?;
                let path = format!("$.reasoning.{field}");
                let value = reasoning.get(*field).filter(|value| !value.is_null());
                let required = definition["parameterRequirements"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|requirement| {
                        requirement["parameterId"] == *id && requirement["required"] == true
                    });
                if value.is_none() && !required {
                    continue;
                }
                if value.is_none_or(|value| !contains(value, &domain["domain"])) {
                    return Err(unsupported(&path, OUTSIDE_DOMAIN).into());
                }
            }
        }
        for (id, field) in stated {
            if pinned && field == "effort" {
                continue;
            }
            let path = format!("$.reasoning.{field}");
            let Some(decision) = decisions.iter().find(|decision| {
                decision["when"]["canonicalPath"] == path && decision["action"] == "approximate"
            }) else {
                continue;
            };
            if original["fidelity"] != "best_effort" {
                return Err(unsupported(
                    &path,
                    "reviewed reasoning approximation requires best effort",
                )
                .into());
            }
            losses.push(FidelityDegradation {
                reasoning: None,
                code: decision["resultContract"]["reportCode"]
                    .as_str()
                    .ok_or_else(|| config("compiled degradation lacks report code"))?
                    .into(),
                path,
                related_paths: None,
                feature: format!("reasoning control {id}"),
                action: FidelityDegradationAction::Approximate,
                source: id.into(),
                target: None,
                reason: "This Group serves the control only approximately on its target.".into(),
                provider_profile_id: None,
            });
        }
    }
    if !original["reasoning"]
        .as_object()
        .is_some_and(|v| v.is_empty())
        && request["reasoning"]
            .as_object()
            .is_some_and(|value| value.is_empty())
    {
        request
            .as_object_mut()
            .expect("request")
            .remove("reasoning");
    }
    // Google represents a manual budget directly, without a mode carrier.
    if operation["providerDialectId"] == "google.generate-content"
        && request["reasoning"]["mode"] == "manual"
        && request["reasoning"]["budgetTokens"].is_number()
    {
        request["reasoning"]
            .as_object_mut()
            .expect("reasoning")
            .remove("mode");
    }
    Ok(losses)
}

#[cfg(test)]
mod tests {
    use super::*;

    // An invented authority: the Group binds a level and a budget through one
    // contract, the member the level alone, with the budget each level stands
    // for and the reviewed budget-as-level approximation. The TypeScript
    // reference is the engine's compiled-groups.test.ts case of the same name.
    fn authority() -> (Value, Value) {
        let effort = json!({"parameterId": "reasoning.effort", "parameterDomainId": "domain.fixture.effort"});
        let budget = json!({"parameterId": "reasoning.thinking-budget-tokens", "parameterDomainId": "domain.fixture.budget"});
        let approximation = json!({
            "degradationId": BUDGET_AS_LEVEL, "operationId": "chat.completions", "defaultEligible": false,
            "when": {"semanticFeatureId": "advisory.reasoning-budget", "canonicalPath": "$.reasoning.budgetTokens"},
            "action": "approximate", "semanticClass": "advisory",
            "resultContract": {"kind": "reported-degradation", "reportCode": "provider.degradation.fixture.thinking_budget_as_level"},
            "clientDialectId": "fixture.chat", "reportCarrierId": "fidelity-report-header",
        });
        let group = json!({"operations": [{
            "effectiveBehaviorBindings": [{"behaviorContractId": "behavior.fixture.reasoning.v1", "parameterBindings": [effort, budget]}],
            "fidelityAdmission": {"degradationDecisions": [approximation]},
        }]});
        let operation = json!({
            "effectiveBehaviorBindings": [{"behaviorContractId": "behavior.fixture.reasoning.v1", "parameterBindings": [effort]}],
            "thinkingBudgetLevels": [{"effort": "low", "budgetTokens": 1024}, {"effort": "high", "budgetTokens": 4096}],
        });
        (group, operation)
    }

    #[test]
    fn native_output_effort_is_checked_even_without_a_reasoning_object() {
        let catalogue = Catalogue::bundled().unwrap();
        let (group, operation) = authority();
        let run = |request: &mut Value| {
            prepare(
                catalogue,
                request,
                &group,
                &group["operations"][0],
                (&Value::Null, &operation),
                false,
                false,
                false,
            )
        };
        let mut plain = json!({"fidelity": "strict"});
        assert!(run(&mut plain).unwrap().is_empty());
        assert_eq!(plain, json!({"fidelity": "strict"}));

        let mut controlled = json!({
            "fidelity": "strict", "providerOptions": {"anthropic": {"outputConfig": {"effort": "high"}}}
        });
        assert!(
            matches!(run(&mut controlled), Err(EngineError::Router(error))
            if matches!(error.as_ref(), RouterError::FidelityError(error)
                if error.issues.iter().any(|issue| issue.path == "$.providerOptions.anthropic.outputConfig.effort")))
        );
    }

    #[test]
    fn a_budget_on_a_levels_only_member_is_sent_as_the_nearest_level_at_best_effort() {
        let (group, operation) = authority();
        let mut request = json!({"fidelity": "best_effort", "reasoning": {"mode": "manual", "budgetTokens": 3000}});
        let loss = budget_as_level(&mut request, &group["operations"][0], &operation)
            .unwrap()
            .expect("best effort approximates the budget");
        // 3000 is nearer 4096 than 1024.
        assert_eq!(request["reasoning"], json!({"effort": "high"}));
        assert_eq!(
            (
                loss.code.as_str(),
                loss.path.as_str(),
                loss.source.as_str(),
                loss.target.as_deref()
            ),
            (
                "provider.degradation.fixture.thinking_budget_as_level",
                "$.reasoning.budgetTokens",
                "3000",
                Some("high")
            )
        );
        assert!(matches!(
            loss.action,
            FidelityDegradationAction::Approximate
        ));
        // Strict keeps the budget, which the member then refuses.
        let mut strict =
            json!({"fidelity": "strict", "reasoning": {"mode": "manual", "budgetTokens": 3000}});
        assert!(
            budget_as_level(&mut strict, &group["operations"][0], &operation)
                .unwrap()
                .is_none()
        );
        assert_eq!(strict["reasoning"]["budgetTokens"], 3000);
    }
}
