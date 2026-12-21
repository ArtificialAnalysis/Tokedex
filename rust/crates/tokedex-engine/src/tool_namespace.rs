//! A target with no tool namespace receives one only where its Group reviews
//! flattening it: each nested function tool keeps its identity in the name
//! `<namespace>__<tool>`, and namespaced history takes the same names. The
//! provider's calls keep those names on the way back to the client.
use crate::error::{EngineError, config};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tokedex_codecs::canonical::unsupported;
use tokedex_core::errors::{
    FidelityError, FidelityPhase, RouterError, mark_candidate_local_refusal,
};
use tokedex_core::ir::{FidelityDegradation, FidelityDegradationAction, FidelityIssue};

const TOOLS: &str = "$.tools";
const FEATURE: &str = "operational.tool-namespace";
const SEPARATOR: &str = "__";

/// What flattening changed in one request.
#[derive(Default)]
pub(super) struct Flattening {
    pub(super) degradations: Vec<FidelityDegradation>,
    /// The first caller tool reshaped, which a strict caller is told about.
    reshaped: Option<(usize, &'static str)>,
    /// The caller's index of each projected tool, none for a flattened one.
    origins: Option<Vec<Option<usize>>>,
}

impl Flattening {
    /// A refusal of a projected tool names the caller's tool, or no tool
    /// when the projection made it.
    pub(super) fn caller_position(&self, mut error: EngineError) -> EngineError {
        if let (Some(origins), EngineError::Router(router)) = (&self.origins, &mut error)
            && let RouterError::FidelityError(refusal) = router.as_mut()
        {
            for issue in &mut refusal.issues {
                if let Some((index, rest)) = indexed(&issue.path, "$.tools[") {
                    issue.path = match origins.get(index) {
                        Some(Some(caller)) => format!("$.tools[{caller}]{rest}"),
                        _ => TOOLS.into(),
                    };
                }
            }
        }
        error
    }

    /// Strict keeps the caller's tools, so a reshaped tool is refused naming
    /// it; best effort admits only what the selected member reviewed itself.
    pub(super) fn refusal(
        &self,
        best_effort: bool,
        decisions: &[Value],
        group: &Value,
    ) -> Option<EngineError> {
        if !best_effort && let Some((index, feature)) = self.reshaped {
            let reason = format!(
                "Group {} reshapes tool {index} only at best effort",
                group["groupId"].as_str().unwrap_or("")
            );
            let mut issue =
                tokedex_core::ir::unsupported(&format!("$.tools[{index}]"), feature, Some(&reason));
            issue.code = Some("tool-requires-best-effort".into());
            return Some(local_refusal(vec![issue]));
        }
        let issues: Vec<_> = self
            .degradations
            .iter()
            .filter(|loss| !best_effort || !admitted(decisions, loss))
            .map(|loss| FidelityIssue {
                code: Some(loss.code.clone()),
                ..tokedex_core::ir::unsupported(&loss.path, &loss.feature, Some(&loss.reason))
            })
            .collect();
        (!issues.is_empty()).then(|| local_refusal(issues))
    }
}

fn local_refusal(issues: Vec<FidelityIssue>) -> EngineError {
    RouterError::FidelityError(mark_candidate_local_refusal(FidelityError::new(
        issues,
        FidelityPhase::Request,
    )))
    .into()
}

fn admitted(decisions: &[Value], loss: &FidelityDegradation) -> bool {
    decisions.iter().any(|rule| {
        let path = &rule["when"]["canonicalPath"];
        rule["resultContract"]["reportCode"] == loss.code
            && rule["action"] == json!(loss.action)
            && (path == &loss.path || loss.related_paths.iter().flatten().any(|p| path == p))
    })
}

/// The index after `prefix` and the path that follows it.
fn indexed<'a>(path: &'a str, prefix: &str) -> Option<(usize, &'a str)> {
    let (index, rest) = path.strip_prefix(prefix)?.split_once(']')?;
    Some((index.parse().ok()?, rest))
}

fn degradation(
    decision: &Value,
    path: &str,
    feature: &str,
    target: &str,
    reason: &str,
) -> Result<FidelityDegradation, EngineError> {
    let code = decision["resultContract"]["reportCode"]
        .as_str()
        .ok_or_else(|| config("compiled degradation lacks its report code"))?;
    let action = serde_json::from_value::<FidelityDegradationAction>(decision["action"].clone())
        .map_err(|_| config("compiled degradation has no known action"))?;
    Ok(FidelityDegradation {
        reasoning: None,
        code: code.into(),
        path: path.into(),
        related_paths: (path != TOOLS).then(|| vec![TOOLS.into()]),
        feature: feature.into(),
        action,
        source: feature.into(),
        target: Some(target.into()),
        reason: reason.into(),
        provider_profile_id: None,
    })
}

/// The target has only a current tool list. Never promote a previous turn's tools into it.
fn replayed_declarations(input: &[Value]) -> Vec<usize> {
    let user = input
        .iter()
        .rposition(|item| item["type"] == "message" && item["role"] == "user")
        .unwrap_or(0);
    let Some(previous_turn) = input[..user].iter().rposition(|item| {
        matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        ) || item["type"] == "message" && item["role"] == "assistant"
    }) else {
        return Vec::new();
    };
    (0..previous_turn)
        .filter(|index| {
            let item = &input[*index];
            item["type"] == "additional_tools"
                && item["role"] == "developer"
                && item["tools"].as_array().is_some_and(|tools| {
                    !tools.is_empty() && tools.iter().all(|tool| tool["type"] == "namespace")
                })
        })
        .collect()
}

/// A client may echo a call in the flattened name it was given or in the
/// namespace and name it declared; both name the same target tool.
fn flatten_item(item: &mut Value) {
    if !matches!(
        item["type"].as_str(),
        Some("function_call" | "function_call_output" | "custom_tool_call")
    ) {
        return;
    }
    let Some(fields) = item.as_object_mut() else {
        return;
    };
    let Some(namespace) = fields
        .get("namespace")
        .and_then(Value::as_str)
        .filter(|namespace| !namespace.is_empty())
        .map(|namespace| format!("{namespace}{SEPARATOR}"))
    else {
        return;
    };
    fields.remove("namespace");
    if let Some(name) = fields.get("name").and_then(Value::as_str)
        && !name.starts_with(&namespace)
    {
        let name = format!("{namespace}{name}");
        fields.insert("name".into(), json!(name));
    }
}

/// Flattens the caller's namespace tools and the history that names them, as
/// the Group reviews it. A target speaking the client's protocol keeps the
/// caller's tools unless its Group declares a tool reshaping.
pub(super) fn flatten(
    request: &mut Value,
    group: &Value,
    slice: &Value,
    families: &Value,
) -> Result<Flattening, EngineError> {
    let decisions = slice["fidelityAdmission"]["degradationDecisions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let same_protocol = slice["providerDialectId"] == group["clientDialectId"];
    if same_protocol
        && !decisions
            .iter()
            .any(|rule| rule["when"]["canonicalPath"] == TOOLS)
    {
        return Ok(Flattening::default());
    }
    let decision = decisions.iter().find(|rule| {
        rule["when"]["canonicalPath"] == TOOLS && rule["when"]["semanticFeatureId"] == FEATURE
    });
    let feature_for = |kind: &Value| {
        families.as_array()?.iter().find(|family| {
            family["declarationTypes"]
                .as_array()
                .is_some_and(|types| types.contains(kind))
        })?["crossDialect"]["semanticFeatureId"]
            .as_str()
    };
    let mut flattening = Flattening::default();
    let mut tools = Vec::new();
    let mut origins = Vec::new();
    let mut flattened = BTreeSet::new();
    for (index, tool) in request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let feature = feature_for(&tool["type"]);
        if same_protocol
            && feature.is_some_and(|id| {
                !decisions.iter().any(|rule| {
                    rule["when"]["canonicalPath"] == TOOLS
                        && rule["when"]["semanticFeatureId"] == id
                })
            })
        {
            tools.push(tool.clone());
            origins.push(Some(index));
            continue;
        }
        if feature != Some(FEATURE) {
            tools.push(tool.clone());
            origins.push(Some(index));
            continue;
        }
        let path = format!("$.tools[{index}]");
        flattening.reshaped.get_or_insert((index, "tool namespace"));
        let Some(decision) = decision else {
            return Err(unsupported(&path, "unadmitted tool family").into());
        };
        if !flattening
            .degradations
            .iter()
            .any(|loss| loss.feature == "tool namespace")
        {
            flattening.degradations.push(degradation(
                decision,
                TOOLS,
                "tool namespace",
                "name_prefixed_function_tools",
                "The target declares no tool namespace, so each nested tool keeps its identity in a prefixed name.",
            )?);
        }
        let config = &tool["config"];
        let (Some(namespace), Some(nested)) = (
            config["name"].as_str().filter(|name| !name.is_empty()),
            config["tools"].as_array(),
        ) else {
            return Err(unsupported(&path, "incomplete tool namespace").into());
        };
        for entry in nested {
            let Some(name) = entry["name"]
                .as_str()
                .filter(|_| entry["type"] == "function")
            else {
                return Err(unsupported(&path, "unadmitted nested tool family").into());
            };
            let name = format!("{namespace}{SEPARATOR}{name}");
            let mut entry = entry.clone();
            entry["name"] = json!(name);
            flattened.insert(name);
            tools.push(entry);
            origins.push(None);
        }
    }
    let mut replayed = false;
    if let Some(decision) = decision
        && !same_protocol
        && request["fidelity"] == "best_effort"
        && let Some(input) = request["input"].as_array_mut()
    {
        let indices = replayed_declarations(input);
        if let Some(first) = indices.first() {
            let declarations =
                json!({"input": indices.iter().map(|index| &input[*index]).collect::<Vec<_>>()});
            crate::tool_admission::additional_declarations(&declarations, true).map_err(
                |error| match error {
                    RouterError::FidelityError(mut refusal) => {
                        for issue in &mut refusal.issues {
                            if let Some((index, rest)) = indexed(&issue.path, "$.input[")
                                && let Some(caller) = indices.get(index)
                            {
                                issue.path = format!("$.input[{caller}]{rest}");
                            }
                        }
                        RouterError::FidelityError(refusal)
                    }
                    error => error,
                },
            )?;
            flattening.degradations.push(degradation(
                decision,
                &format!("$.input[{first}].tools"),
                "replayed tool namespaces",
                "name_prefixed_tool_history",
                "The target has no declaration carrier in replayed turns, so historical calls keep prefixed names and only current tools can be called.",
            )?);
            let mut index = 0;
            input.retain(|_| {
                index += 1;
                !indices.contains(&(index - 1))
            });
            replayed = true;
        }
    }
    if flattening.degradations.is_empty() {
        return Ok(Flattening::default());
    }
    // Two tools of one name reach the target as one ambiguous declaration.
    let names: Vec<_> = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    if names.iter().enumerate().any(|(index, name)| {
        flattened.contains(*name) && names.iter().position(|other| other == name) != Some(index)
    }) {
        return Err(unsupported(TOOLS, "a flattened tool namespace repeats a tool name").into());
    }
    if (!flattened.is_empty() || replayed)
        && let Some(input) = request["input"].as_array_mut()
    {
        input.iter_mut().for_each(flatten_item);
    }
    if request.get("tools").is_some_and(|tools| !tools.is_null()) {
        request["tools"] = json!(tools);
        flattening.origins = Some(origins);
    }
    Ok(flattening)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_rules_preserve_native_namespaces_and_search() {
        let search = "operational.hosted-tool-access";
        let families = json!([
            {"declarationTypes":["namespace"],"crossDialect":{"semanticFeatureId":FEATURE}},
            {"declarationTypes":["web_search"],"crossDialect":{"semanticFeatureId":search}}
        ]);
        let group = json!({"clientDialectId":"openai.responses","operations":[{
            "providerDialectId":"openai.responses",
            "fidelityAdmission":{"degradationDecisions":[{
                "when":{"canonicalPath":TOOLS,"semanticFeatureId":search},
                "action":"approximate","resultContract":{"reportCode":"fixture.search_translated"}
            }]}
        }]});
        let namespace = json!({"type":"namespace","config":{"name":"helpers","tools":[{"type":"function","name":"read"}]}});
        let mut request = json!({"tools":[namespace,{"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}}]});
        let original = request.clone();
        let slice = &group["operations"][0];
        let result = flatten(&mut request, &group, slice, &families).unwrap();
        assert_eq!(request, original);
        assert!(result.degradations.is_empty());
    }

    #[test]
    fn replayed_declarations_stop_before_the_previous_turn() {
        let declared =
            json!({"type":"additional_tools","role":"developer","tools":[{"type":"namespace"}]});
        let user = json!({"type":"message","role":"user","content":"Continue."});
        let call = json!({"type":"function_call","name":"wait"});
        let input = [
            user.clone(),
            declared.clone(),
            call,
            user.clone(),
            declared,
            user,
        ];
        assert_eq!(replayed_declarations(&input), vec![1]);
        assert!(replayed_declarations(&input[..2]).is_empty());
    }

    #[test]
    fn history_keeps_a_name_already_flattened() {
        for (name, expected) in [
            ("lookup", "fixture__lookup"),
            ("fixture__lookup", "fixture__lookup"),
        ] {
            let mut item = json!({"type":"function_call","namespace":"fixture","name":name});
            flatten_item(&mut item);
            assert_eq!(item, json!({"type":"function_call","name":expected}));
        }
        let mut output =
            json!({"type":"function_call_output","namespace":"fixture","output":"done"});
        flatten_item(&mut output);
        assert_eq!(
            output,
            json!({"type":"function_call_output","output":"done"})
        );
    }
}
