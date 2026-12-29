//! Profile-owned fidelity decisions, supplied by compiled catalogue authority.
use super::*;
use std::collections::BTreeSet;

pub fn unsupported(path: &str, feature: &str, reason: Option<&str>) -> FidelityIssue {
    FidelityIssue {
        code: None,
        path: path.into(),
        related_paths: None,
        feature: feature.into(),
        fidelity: Fidelity::Unsupported,
        reason: reason.map(str::to_owned),
        provider_profile_id: None,
    }
}
pub fn lossless_transform(path: &str, feature: &str, reason: Option<&str>) -> FidelityIssue {
    FidelityIssue {
        fidelity: Fidelity::LosslessTransform,
        ..unsupported(path, feature, reason)
    }
}
/// Raises each issue no request may be sent with: what the target cannot do, and a loss that no
/// reviewed degradation approved, which would be among the report's degradations instead.
pub fn assert_supported(report: &FidelityReport) -> Result<(), RouterError> {
    let issues = report
        .issues
        .iter()
        .filter(|issue| issue.fidelity >= Fidelity::LossyTransform)
        .cloned()
        .collect::<Vec<_>>();
    if !issues.is_empty() {
        return Err(crate::errors::FidelityError::new(
            issues,
            crate::errors::FidelityPhase::Request,
        )
        .into());
    }
    Ok(())
}
pub fn fidelity_decision(
    profile: &Value,
    report: FidelityReport,
    policy: Option<FidelityPolicy>,
) -> Result<FidelityDecision, RouterError> {
    assert_supported(&report)?;
    let id = profile["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| invalid("$.profile.id", "profile identity is required"))?;
    Ok(FidelityDecision {
        policy: policy.unwrap_or(report.policy),
        provider_profile_id: id.into(),
        fidelity: report.fidelity,
        degradations: report.degradations,
        issues: if report.issues.is_empty() {
            None
        } else {
            Some(report.issues)
        },
    })
}
fn predicate_valid(predicate: &Value) -> bool {
    let mut count = 0;
    for key in ["all", "any", "none"] {
        if let Some(clause) = predicate.get(key) {
            count += 1;
            if !clause
                .as_array()
                .is_some_and(|items| !items.is_empty() && items.iter().all(Value::is_string))
            {
                return false;
            }
        }
    }
    count > 0
}
fn matches(predicate: &Value, features: &BTreeSet<String>) -> bool {
    let clause = |key: &str| predicate[key].as_array();
    clause("all").is_none_or(|items| {
        items
            .iter()
            .all(|v| v.as_str().is_some_and(|v| features.contains(v)))
    }) && clause("any").is_none_or(|items| {
        items
            .iter()
            .any(|v| v.as_str().is_some_and(|v| features.contains(v)))
    }) && clause("none").is_none_or(|items| {
        items
            .iter()
            .all(|v| !v.as_str().is_some_and(|v| features.contains(v)))
    })
}
fn path_segments(path: &str) -> Result<Vec<String>, RouterError> {
    let chars: Vec<char> = path.chars().collect();
    if chars.first() != Some(&'$') {
        return Err(invalid("$.profile.path", "path must start with $"));
    }
    let mut at = 1;
    let mut out = Vec::new();
    while at < chars.len() {
        if chars[at] == '.' {
            at += 1;
            let start = at;
            if at == chars.len()
                || !(chars[at].is_ascii_alphabetic() || matches!(chars[at], '_' | '$'))
            {
                return Err(invalid("$.profile.path", "invalid dotted path"));
            }
            at += 1;
            while at < chars.len()
                && (chars[at].is_ascii_alphanumeric() || matches!(chars[at], '_' | '$'))
            {
                at += 1;
            }
            out.push(chars[start..at].iter().collect());
        } else if chars[at] == '[' {
            at += 1;
            if at == chars.len() {
                return Err(invalid("$.profile.path", "truncated path"));
            }
            if matches!(chars[at], '\'' | '"') {
                let quote = chars[at];
                at += 1;
                let mut literal = String::from("\"");
                let mut escaped = false;
                let mut closed = false;
                while at < chars.len() {
                    let c = chars[at];
                    at += 1;
                    if !escaped && c == quote {
                        closed = true;
                        break;
                    }
                    if c == '"' && quote == '\'' && !escaped {
                        literal.push('\\');
                    }
                    literal.push(c);
                    escaped = c == '\\' && !escaped;
                }
                literal.push('"');
                let segment: String = serde_json::from_str(&literal)
                    .map_err(|_| invalid("$.profile.path", "invalid quoted path"))?;
                if !closed || segment.is_empty() {
                    return Err(invalid("$.profile.path", "invalid quoted path"));
                }
                out.push(segment);
            } else {
                let start = at;
                while at < chars.len() && chars[at].is_ascii_digit() {
                    at += 1;
                }
                if at == start || (at - start > 1 && chars[start] == '0') {
                    return Err(invalid("$.profile.path", "invalid index"));
                }
                out.push(chars[start..at].iter().collect());
            }
            if chars.get(at) != Some(&']') {
                return Err(invalid("$.profile.path", "unterminated bracket"));
            }
            at += 1;
        } else {
            return Err(invalid("$.profile.path", "invalid path syntax"));
        }
    }
    Ok(out)
}
pub fn validate_provider_degradations(profile: &Value) -> Result<(), RouterError> {
    let forbidden = [
        "id",
        "itemId",
        "callId",
        "assistantMessageId",
        "providerState",
        "encryptedContent",
        "arguments",
        "output",
        "toolChoice",
        "tools",
        "name",
        "reasoning",
        "summary",
        "refusal",
        "annotation",
        "annotations",
        "phase",
        "hosted",
        "continuation",
        "stream",
        "usage",
        "secrets",
        "responseIndex",
        "inputIndex",
        "candidateIndex",
        "outputIndex",
        "contentIndex",
        "sequenceNumber",
    ];
    let mut codes = BTreeSet::new();
    for rule in profile["degradations"].as_array().into_iter().flatten() {
        let code = rule["code"].as_str().unwrap_or("");
        if !code.starts_with("provider.degradation.")
            || !codes.insert(code)
            || !predicate_valid(&rule["when"])
            || !matches!(rule["semantic"].as_str(), Some("advisory" | "operational"))
            || ["feature", "source", "reason"]
                .iter()
                .any(|key| rule[key].as_str().is_none_or(|v| v.is_empty()))
        {
            return Err(invalid(
                "$.profile.degradations",
                "invalid degradation rule",
            ));
        }
        if rule["action"] == "forward_unhonoured" {
            // Forwarding is limited to these operational controls; replay carriers remain mandatory.
            // A forced tool choice is never one: a text answer cannot stand in for the required call.
            let allowed = matches!(
                (code, rule["path"].as_str()),
                (
                    "provider.degradation.tools.parallel_false_unhonoured",
                    Some("$.parallelToolCalls")
                ) | (
                    "provider.degradation.output.stop_sequences_unhonoured",
                    Some("$.stop")
                ) | (
                    "provider.degradation.reasoning.thinking_budget_unhonoured",
                    Some("$.reasoning.budgetTokens")
                ) | (
                    "provider.degradation.reasoning.effort_unhonoured",
                    Some("$.reasoning.effort")
                )
            );
            if !allowed || rule["semantic"] != "operational" || rule.get("relatedPaths").is_some() {
                return Err(invalid(
                    "$.profile.degradations",
                    "forwarded control is outside the closed list",
                ));
            }
            continue;
        }
        if !matches!(
            rule["action"].as_str(),
            Some("omit" | "approximate" | "provider_default" | "serialize")
        ) {
            return Err(invalid(
                "$.profile.degradations",
                "invalid degradation action",
            ));
        }
        let mut paths = vec![rule["path"].as_str().unwrap_or("")];
        paths.extend(
            rule["relatedPaths"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        );
        for path in paths {
            let segments = path_segments(path)?;
            let advisory = rule["semantic"] == "advisory"
                && segments.len() == 2
                && segments[0] == "reasoning"
                && matches!(segments[1].as_str(), "summary" | "mode" | "display");
            if !advisory && segments.iter().any(|s| forbidden.contains(&s.as_str())) {
                return Err(invalid(
                    "$.profile.degradations",
                    "degradation targets mandatory semantics",
                ));
            }
        }
    }
    Ok(())
}
pub fn validate_provider_profile(profile: &Value) -> Result<(), RouterError> {
    if profile
        .get("continuationDomain")
        .is_some_and(|v| v.as_str().is_none_or(|v| v.trim().is_empty()))
    {
        return Err(invalid(
            "$.profile.continuationDomain",
            "empty continuation domain",
        ));
    }
    if profile["capabilities"]
        .get("function_tools")
        .is_some_and(|v| v != "unsupported")
        && profile.get("functionInputSchema").is_none()
    {
        return Err(invalid(
            "$.profile.functionInputSchema",
            "function tool support requires schema semantics",
        ));
    }
    for rule in profile["constraints"].as_array().into_iter().flatten() {
        if rule["fidelity"] != "unsupported" || !predicate_valid(&rule["when"]) {
            return Err(invalid(
                "$.profile.constraints",
                "invalid provider constraint",
            ));
        }
    }
    validate_provider_degradations(profile)
}
pub fn evaluate_provider_constraints(
    profile: &Value,
    features: &BTreeSet<String>,
) -> Result<FidelityReport, RouterError> {
    validate_provider_profile(profile)?;
    let mut issues = Vec::new();
    for rule in profile["constraints"].as_array().into_iter().flatten() {
        if matches(&rule["when"], features) {
            let d = &rule["diagnostic"];
            issues.push(serde_json::from_value(serde_json::json!({"code":rule["code"],"path":d["path"],"relatedPaths":d.get("relatedPaths"),"feature":d["feature"],"fidelity":"unsupported","reason":d["reason"],"providerProfileId":profile["id"]})).map_err(|_|invalid("$.profile.constraints","invalid constraint diagnostic"))?);
        }
    }
    Ok(fidelity_report(issues, FidelityPolicy::Strict, vec![]))
}
pub fn evaluate_provider_degradations(
    profile: &Value,
    features: &BTreeSet<String>,
    policy: FidelityPolicy,
) -> Result<Vec<FidelityDegradation>, RouterError> {
    validate_provider_degradations(profile)?;
    if policy == FidelityPolicy::Strict {
        return Ok(vec![]);
    }
    let mut output = Vec::new();
    for rule in profile["degradations"].as_array().into_iter().flatten() {
        if matches(&rule["when"], features) {
            let mut value = rule.clone();
            let object = value
                .as_object_mut()
                .ok_or_else(|| invalid("$.profile", "invalid degradation"))?;
            object.remove("when");
            object.remove("semantic");
            object.remove("namesRelatedPaths");
            object.insert("providerProfileId".into(), profile["id"].clone());
            output.push(serde_json::from_value(value).map_err(|_| {
                invalid("$.profile.degradations", "invalid degradation descriptor")
            })?);
        }
    }
    Ok(output)
}
pub fn apply_provider_degradations(
    profile: &Value,
    features: &BTreeSet<String>,
    issues: Vec<FidelityIssue>,
    policy: FidelityPolicy,
) -> Result<FidelityReport, RouterError> {
    // What some rules give up is known only from the request, so the report names those paths.
    let names_paths = |code: &str| {
        profile["degradations"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|rule| rule["code"] == code && rule["namesRelatedPaths"] == true)
    };
    let approved = evaluate_provider_degradations(profile, features, policy)?
        .into_iter()
        .filter_map(|mut rule| {
            let issue = issues.iter().find(|issue| {
                issue.fidelity == Fidelity::Unsupported
                    && issue.code.as_ref() == Some(&rule.code)
                    && (issue.path == rule.path
                        || rule
                            .related_paths
                            .as_ref()
                            .is_some_and(|paths| paths.contains(&issue.path)))
            })?;
            if issue.related_paths.is_some() && names_paths(&rule.code) {
                rule.related_paths.clone_from(&issue.related_paths);
            }
            Some(rule)
        })
        .collect::<Vec<_>>();
    let remaining = issues
        .into_iter()
        .filter(|issue| {
            !approved.iter().any(|rule| {
                issue.code.as_ref() == Some(&rule.code)
                    && (issue.path == rule.path
                        || rule
                            .related_paths
                            .as_ref()
                            .is_some_and(|paths| paths.contains(&issue.path)))
            })
        })
        .collect();
    Ok(fidelity_report(remaining, policy, approved))
}
pub fn analyze_reasoning_effort(
    request: &CanonicalResponseRequest,
    profile: &Value,
) -> FidelityReport {
    let value = serde_json::to_value(request).unwrap_or(Value::Null);
    let effort = &value["reasoning"]["effort"];
    if effort.is_null() {
        return fidelity_report(vec![], FidelityPolicy::Strict, vec![]);
    }
    let semantics = &profile["reasoningEffort"];
    let supported = if let Some(number) = effort.as_f64() {
        let numeric = &semantics["numeric"];
        numeric["minimum"].as_f64().is_some_and(|min| number >= min)
            && numeric["maximum"].as_f64().is_some_and(|max| number <= max)
            && (numeric["integer"] != true || number.fract() == 0.0)
    } else {
        semantics["named"]
            .as_array()
            .is_some_and(|named| named.contains(effort))
    };
    let issues = if supported {
        vec![]
    } else {
        vec![FidelityIssue {
            code: Some("provider.reasoning_effort.unsupported".into()),
            provider_profile_id: profile["id"].as_str().map(str::to_owned),
            ..unsupported(
                "$.reasoning.effort",
                "reasoning effort",
                Some(
                    "the selected provider profile does not declare an exact mapping for this effort",
                ),
            )
        }]
    };
    fidelity_report(issues, FidelityPolicy::Strict, vec![])
}
pub struct FunctionInputSchemaTarget<'a> {
    pub tool: &'a Value,
    pub path: &'a str,
    pub related_paths: Option<Vec<String>>,
}
pub fn analyze_function_input_schemas(
    profile: &Value,
    targets: &[FunctionInputSchemaTarget<'_>],
) -> Result<FidelityReport, RouterError> {
    validate_provider_profile(profile)?;
    let semantics = &profile["functionInputSchema"];
    let mut issues = Vec::new();
    if semantics.is_null() {
        return Ok(fidelity_report(issues, FidelityPolicy::Strict, vec![]));
    }
    for target in targets {
        let parameters = target.tool.get("parameters");
        let problem = if parameters.is_none() && semantics["presence"] == "required" {
            Some(("input_schema_required", "function input schema"))
        } else if parameters == Some(&Value::Null) && semantics["nullability"] == "non_null" {
            Some((
                "input_schema_non_null_required",
                "function input schema nullability",
            ))
        } else if parameters.is_some_and(|v| !v.is_null() && v["type"] != "object")
            && semantics["topLevel"] == "object"
        {
            Some((
                "top_level_object_required",
                "function input schema top-level type",
            ))
        } else {
            None
        };
        if let Some((code, feature)) = problem {
            issues.push(FidelityIssue {
                code: Some(format!("provider.tool_schema.{code}")),
                related_paths: target.related_paths.clone(),
                provider_profile_id: profile["id"].as_str().map(str::to_owned),
                ..unsupported(
                    target.path,
                    feature,
                    Some("function input schema does not satisfy the selected provider profile"),
                )
            });
        }
    }
    Ok(fidelity_report(issues, FidelityPolicy::Strict, vec![]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn best_effort_cannot_drop_tool_arguments_even_with_bracket_path() {
        let profile = json!({"id":"fixture","degradations":[{"code":"provider.degradation.fixture","when":{"all":["input"]},"path":"$['input'][0]['arguments']","semantic":"operational","action":"omit","feature":"argument","source":"review","reason":"fixture"}]});
        assert!(validate_provider_degradations(&profile).is_err());
    }
    #[test]
    fn approved_advisory_degradation_is_explicit() {
        let profile = json!({"id":"fixture","degradations":[{"code":"provider.degradation.fixture","when":{"all":["reasoning.summary"]},"path":"$.reasoning.summary","semantic":"advisory","action":"omit","feature":"summary","source":"review","reason":"unavailable"}]});
        let features = BTreeSet::from(["reasoning.summary".into()]);
        let issue = FidelityIssue {
            code: Some("provider.degradation.fixture".into()),
            ..unsupported("$.reasoning.summary", "summary", None)
        };
        let report = apply_provider_degradations(
            &profile,
            &features,
            vec![issue],
            FidelityPolicy::BestEffort,
        )
        .unwrap();
        assert_eq!(report.fidelity, Fidelity::LossyTransform);
        assert_eq!(report.degradations.len(), 1);
        assert!(report.issues.is_empty());
    }
}
