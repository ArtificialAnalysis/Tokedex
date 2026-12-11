//! Tool control admission follows the sealed projection of the reviewed family registry.
use serde_json::Value;
use std::collections::BTreeSet;
use tokedex_codecs::canonical::unsupported;
use tokedex_core::errors::RouterError;

fn contains(value: &Value, entry: &str) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item == entry))
}

fn exact(value: &Value, fields: &[&str], path: &str) -> Result<(), RouterError> {
    let object = value
        .as_object()
        .ok_or_else(|| unsupported(path, "invalid native namespaced declaration"))?;
    if let Some(key) = object.keys().find(|key| !fields.contains(&key.as_str())) {
        return Err(unsupported(
            &format!("{path}.{key}"),
            "unpreserved native namespaced declaration field",
        ));
    }
    Ok(())
}
fn namespace_declaration(tool: &Value, path: &str, depth: usize) -> Result<(), RouterError> {
    if depth >= 8 {
        return Err(unsupported(
            path,
            "nested declaration exceeds the native codec depth limit",
        ));
    }
    match tool["type"].as_str() {
        Some("function") => exact(
            tool,
            &[
                "type",
                "name",
                "description",
                "parameters",
                "strict",
                "outputSchema",
                "allowedCallers",
                "deferLoading",
            ],
            path,
        ),
        Some("custom") => exact(tool, &["type", "name", "description", "format"], path),
        Some("namespace") => {
            exact(tool, &["type", "config"], path)?;
            let config = &tool["config"];
            exact(
                config,
                &["name", "description", "tools"],
                &format!("{path}.config"),
            )?;
            if config["name"].as_str().is_none_or(str::is_empty)
                || !config["description"].is_string()
                || !config["tools"].is_array()
            {
                return Err(unsupported(path, "invalid native namespace declaration"));
            }
            let mut names = BTreeSet::new();
            for (index, child) in config["tools"].as_array().into_iter().flatten().enumerate() {
                let child_path = format!("{path}.config.tools[{index}]");
                let name = if child["type"] == "namespace" {
                    &child["config"]["name"]
                } else {
                    &child["name"]
                };
                if name.as_str().is_none_or(|name| !names.insert(name)) {
                    return Err(unsupported(
                        &child_path,
                        "ambiguous native nested tool identity",
                    ));
                }
                namespace_declaration(child, &child_path, depth + 1)?;
            }
            Ok(())
        }
        _ => Err(unsupported(path, "unqualified native nested tool family")),
    }
}
pub(super) fn additional_declarations(
    request: &Value,
    same_native: bool,
) -> Result<(), RouterError> {
    let mut ids = BTreeSet::new();
    for (index, item) in request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if item["type"] != "additional_tools" {
            continue;
        }
        let path = format!("$.input[{index}]");
        if !same_native {
            return Err(unsupported(
                &path,
                "cross-native namespaced tool declaration",
            ));
        }
        exact(item, &["type", "id", "idSource", "role", "tools"], &path)?;
        if item["role"] != "developer" || !item["tools"].is_array() {
            return Err(unsupported(
                &path,
                "invalid native additional tools declaration",
            ));
        }
        let id = item["id"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("additional_tools_{index}"));
        if !ids.insert(id) {
            return Err(unsupported(
                &format!("{path}.id"),
                "ambiguous native additional tools identity",
            ));
        }
        for (index, tool) in item["tools"].as_array().into_iter().flatten().enumerate() {
            let path = format!("{path}.tools[{index}]");
            if tool["type"] != "namespace" {
                return Err(unsupported(
                    &path,
                    "unqualified native additional tool family",
                ));
            }
            // OpenAI accepts a namespace declared more than once, in one item or across
            // items: Codex declares its namespaces again when its tool set changes.
            namespace_declaration(tool, &path, 0)?;
        }
    }
    Ok(())
}

pub(super) fn admit(
    request: &Value,
    families: &Value,
    native_responses: bool,
    supports: impl Fn(&str) -> bool,
) -> Result<(), RouterError> {
    additional_declarations(request, native_responses)?;
    let lookup = |kind: &str, keys: &[&str]| {
        families
            .as_array()
            .into_iter()
            .flatten()
            .find(|family| keys.iter().any(|key| contains(&family[*key], kind)))
    };
    let mut required = BTreeSet::new();
    let mut control = |family: Option<&Value>, kind: &str, path: &str| -> Result<(), RouterError> {
        let Some(family) = family else {
            return Err(unsupported(path, "unadmitted tool family"));
        };
        let allowed = (kind != "input" || family["replay"] == "stateless")
            && (family["admission"] == "roundtrip"
                || native_responses
                    && family["admission"] == "native-responses"
                    && contains(&family["nativeControls"], kind));
        if !allowed {
            return Err(unsupported(
                path,
                "unadmitted tool control or replay family",
            ));
        }
        if (family["admission"] == "roundtrip" || contains(&family["bindingControls"], kind))
            && let Some(capability) = family["capabilityId"].as_str()
        {
            required.insert(capability.to_owned());
        }
        Ok(())
    };
    let mut declarations: Vec<(&Value, String)> = request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, tool)| (tool, format!("$.tools[{index}]")))
        .collect();
    for field in ["input", "instructions"] {
        for (index, item) in request[field].as_array().into_iter().flatten().enumerate() {
            let path = format!("$.{field}[{index}]");
            let kind = item["type"].as_str().unwrap_or("");
            let types = if kind == "opaque" && item["dialect"] == "openai.responses" {
                [item["nativeType"].as_str(), item["data"]["type"].as_str()]
            } else {
                [Some(kind), None]
            };
            for native_type in types.into_iter().flatten() {
                if kind == "opaque"
                    && (matches!(
                        native_type,
                        "message"
                            | "tool_search_output"
                            | "additional_tools"
                            | "function_call"
                            | "function_call_output"
                            | "custom_tool_call"
                            | "computer_call_output"
                            | "custom_tool_call_output"
                    ) || item["data"]["type"].is_null() && item["data"].get("role").is_some())
                {
                    return Err(unsupported(
                        &path,
                        "opaque item hides typed content or tool declarations",
                    ));
                }
                if let Some(family) = lookup(native_type, &["callItemTypes", "outputItemTypes"]) {
                    if family["replay"] == "provider-state" {
                        return Err(unsupported(
                            &path,
                            family["replayRefusal"]["message"]
                                .as_str()
                                .unwrap_or("provider tool state cannot be replayed"),
                        ));
                    }
                    control(Some(family), "input", &path)?;
                }
            }
            if field == "input" && matches!(kind, "additional_tools" | "tool_search_output") {
                declarations.extend(
                    item["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .enumerate()
                        .map(|(index, tool)| (tool, format!("{path}.tools[{index}]"))),
                );
            }
        }
    }
    let mut index = 0;
    while index < declarations.len() {
        let (tool, path) = &declarations[index];
        if tool["type"] == "namespace" {
            let nested = tool.pointer("/config/tools").and_then(Value::as_array);
            let children: Vec<_> = nested
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(index, child)| {
                    if !matches!(
                        child["type"].as_str(),
                        Some("function" | "custom" | "namespace")
                    ) {
                        return Err(unsupported(
                            path,
                            "a namespace can contain only function, custom or namespace tools",
                        ));
                    }
                    Ok((child, format!("{path}.tools[{index}]")))
                })
                .collect::<Result<_, _>>()?;
            declarations.extend(children);
        }
        index += 1;
    }
    for (tool, path) in &declarations {
        control(
            lookup(tool["type"].as_str().unwrap_or(""), &["declarationTypes"]),
            "declaration",
            path,
        )?;
    }
    let choice = &request["toolChoice"];
    if choice.is_object() {
        let targets = if choice["type"] == "allowed_tools" {
            choice["tools"].as_array().map(Vec::as_slice).unwrap_or(&[])
        } else {
            std::slice::from_ref(choice)
        };
        for target in targets {
            control(
                lookup(
                    target["type"].as_str().unwrap_or(""),
                    &["toolChoiceTargets"],
                ),
                "choice",
                "$.toolChoice",
            )?;
        }
    }
    if !choice.is_null()
        && choice != "auto"
        && request["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| {
                lookup(tool["type"].as_str().unwrap_or(""), &["declarationTypes"])
                    .is_some_and(|family| family["executor"] == "provider")
            })
    {
        required.insert("tools.hosted-tool-choice".into());
    }
    if request["parallelToolCalls"] == true
        || !request["maxToolCalls"].is_null()
        || !request["previousResponseId"].is_null()
        || !request["conversation"].is_null()
        || choice == "required"
            && (declarations.is_empty()
                || declarations
                    .iter()
                    .any(|(tool, _)| tool["type"] == "function"))
    {
        required.insert("tools.function-roundtrip".into());
    }
    if declarations.iter().any(|(tool, _)| {
        tool["type"] == "namespace"
            && tool
                .pointer("/config/tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == "custom"))
    }) {
        required.insert("tools.namespaced-custom-roundtrip".into());
    }
    for item in ["input", "instructions"]
        .into_iter()
        .flat_map(|field| request[field].as_array().into_iter().flatten())
    {
        if item["type"] == "additional_tools"
            || item["type"] == "custom_tool_call" && item["namespace"].is_string()
        {
            required.insert("tools.namespaced-custom-roundtrip".into());
        }
        if matches!(
            item["type"].as_str(),
            Some("function_call" | "function_call_output")
        ) && item["namespace"].is_string()
        {
            required.insert("tools.namespace".into());
        }
    }
    for capability in required {
        if !supports(&capability) {
            return Err(unsupported(
                "$.tools",
                "selected deployment does not bind the requested tool capability",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::additional_declarations;
    use serde_json::json;

    #[test]
    fn admits_additional_tools_whose_id_the_router_minted() {
        // The Responses decoder marks a router-minted id, so OpenAI is not sent it.
        let request = json!({"input": [{
            "type": "additional_tools", "id": "item_0123456789abcdef0123456789abcdef",
            "idSource": "router", "role": "developer",
            "tools": [{"type": "namespace", "config": {"name": "fixture", "description": "Fixture namespace.",
                "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]}}],
        }]});
        additional_declarations(&request, true).unwrap();
    }

    fn declaration(id: &str, namespaces: &[&str]) -> serde_json::Value {
        let tools: Vec<_> = namespaces
            .iter()
            .map(|name| {
                json!({"type": "namespace", "config": {"name": name, "description": "Fixture namespace.",
                    "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]}})
            })
            .collect();
        json!({"type": "additional_tools", "id": id, "role": "developer", "tools": tools})
    }

    #[test]
    fn admits_a_namespace_that_a_later_declaration_repeats() {
        // Codex sends a second declaration when its tool set changes mid-conversation.
        let request = json!({"input": [
            declaration("tools_first", &["functions", "clock"]),
            declaration("tools_second", &["functions"]),
        ]});
        additional_declarations(&request, true).unwrap();
    }

    #[test]
    fn admits_a_namespace_repeated_within_one_declaration() {
        let request = json!({"input": [declaration("tools_first", &["functions", "functions"])]});
        additional_declarations(&request, true).unwrap();
    }

    #[test]
    fn refuses_a_namespace_without_a_name() {
        let mut item = declaration("tools_first", &["functions"]);
        item["tools"][0]["config"]["name"] = json!(7);
        additional_declarations(&json!({"input": [item]}), true).unwrap_err();
    }
}
