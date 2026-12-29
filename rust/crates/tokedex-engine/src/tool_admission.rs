//! Tool control admission follows the sealed projection of the reviewed family registry.
use crate::routing::Target;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tokedex_codecs::canonical::{
    names_caller, pathed_items, refuse_unsent_custom_fields, shared_custom_tool_name_issues,
    shared_tool_name_issues, unsupported,
};
use tokedex_codecs::public_wire::web_search::{
    UNSUPPORTED_SEARCH, has_nested_search, history_marked_twice, hosted_search_path,
    visible_history,
};
use tokedex_core::errors::{
    FidelityError, FidelityPhase, RouterError, mark_candidate_local_refusal,
};
use tokedex_core::ir::{FidelityDegradation, FidelityDegradationAction};

fn contains(value: &Value, entry: &str) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item == entry))
}

/// Refuses what a custom tool, or a replayed call or result of one, loses when it is sent as a
/// function: a field a function has no place for.
pub(super) fn refuse_custom_losses(request: &Value) -> Result<(), RouterError> {
    for (index, tool) in request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if tool["type"] == "custom" {
            refuse_unsent_custom_fields(tool, &format!("$.tools[{index}]"))?;
        }
    }
    for (item, path) in pathed_items(request) {
        if matches!(
            item["type"].as_str(),
            Some("custom_tool_call" | "custom_tool_call_output")
        ) {
            refuse_unsent_custom_fields(item, &path)?;
        }
    }
    Ok(())
}

/// Refuses a replayed custom call or result that holds more than the reviewed custom tool contract
/// does: a raw field, on it or on a part of its output, or the program that made it on an API with
/// no field for that. Each Responses host is judged by whether it takes the caller.
pub(super) fn refuse_custom_controls(request: &Value, dialect: &str) -> Result<(), RouterError> {
    for (item, path) in pathed_items(request).filter(|(item, _)| {
        matches!(
            item["type"].as_str(),
            Some("custom_tool_call" | "custom_tool_call_output")
        )
    }) {
        let extended = |node: &Value| node["extensions"].is_object();
        let control = if extended(item) {
            "extensions".into()
        } else if dialect != "openai.responses" && names_caller(item) {
            "caller".into()
        } else if let Some(index) = item["output"]
            .as_array()
            .and_then(|parts| parts.iter().position(extended))
        {
            format!("output[{index}].extensions")
        } else {
            continue;
        };
        return Err(unsupported(
            &format!("{path}.{control}"),
            "unqualified custom tool control",
        ));
    }
    Ok(())
}

/// Refuses each tool that takes a custom tool's name: a custom tool's calls come
/// back as function calls, told apart by name. Beside a custom tool, Chat refuses
/// functions that share a name too.
pub(super) fn refuse_shared_names(request: &Value, dialect: &str) -> Result<(), RouterError> {
    let issues = if dialect == "openai.chat-completions" {
        shared_tool_name_issues(request)
    } else {
        shared_custom_tool_name_issues(request)
    };
    if issues.is_empty() {
        return Ok(());
    }
    Err(mark_candidate_local_refusal(FidelityError::new(issues, FidelityPhase::Request)).into())
}

/// Lower only the selected member's copy, after admitting the original custom
/// tools. The caller's request keeps the names needed to restore the response.
/// A member that `describes_format` tells the model a custom tool's format;
/// any other refuses a grammar, which a function of one string can't carry.
pub(super) fn string_functions(
    request: &mut Value,
    dialect: &str,
    describes_format: bool,
) -> Result<(), RouterError> {
    let mut names = BTreeSet::new();
    let mut functions = BTreeSet::new();
    for (index, tool) in request
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if matches!(tool["type"].as_str(), Some("custom" | "function")) {
            names.insert(tool["name"].as_str().unwrap_or_default().to_owned());
        }
        if tool["type"] == "function" {
            functions.insert(tool["name"].as_str().unwrap_or_default().to_owned());
        }
        if tool["type"] == "custom" {
            let format = tool
                .as_object_mut()
                .expect("custom tool")
                .remove("format")
                .filter(|format| !format.is_null());
            if format
                .as_ref()
                .is_some_and(|format| format["type"] != "text" && !describes_format)
            {
                return Err(unsupported(
                    &format!("$.tools[{index}].format"),
                    "custom tool grammar",
                ));
            }
            let mut input = json!({"type":"string"});
            if let Some(format) = format {
                input["description"] = json!(format!(
                    "Input constrained by the caller's custom format: {format}"
                ));
            }
            tool["type"] = json!("function");
            tool["parameters"] = json!({
                "type":"object","properties":{"input":input},
                "required":["input"],"additionalProperties":false
            });
        }
    }
    if let Some(choice) = request.get_mut("toolChoice") {
        if choice["type"] == "custom" {
            choice["type"] = json!("function");
        } else if choice["type"] == "allowed_tools"
            && let Some(tools) = choice["tools"].as_array_mut()
        {
            for tool in tools {
                if tool["type"] == "custom" {
                    tool["type"] = json!("function");
                }
            }
        }
    }
    if dialect == "openai.chat-completions" {
        let mut customs: BTreeSet<_> = names.difference(&functions).cloned().collect();
        for item in ["input", "instructions"]
            .into_iter()
            .flat_map(|field| request[field].as_array().into_iter().flatten())
        {
            let name = item["name"].as_str().unwrap_or_default().to_owned();
            match item["type"].as_str() {
                Some("custom_tool_call") => customs.insert(name),
                Some("function_call") => functions.insert(name),
                _ => continue,
            };
        }
        if !customs.is_disjoint(&functions) {
            return Err(unsupported(
                "$.input",
                "custom and function tool names collide",
            ));
        }
    }
    for field in ["input", "instructions"] {
        for (index, item) in request
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .enumerate()
        {
            if !matches!(
                item["type"].as_str(),
                Some("custom_tool_call" | "custom_tool_call_output")
            ) {
                continue;
            }
            if !item["namespace"].is_null() {
                return Err(unsupported(
                    &format!("$.{field}[{index}]"),
                    "custom tool replay metadata",
                ));
            }
            // Messages counts custom results separately when placing cache
            // markers, then encodes the call and result itself.
            if dialect == "anthropic.messages" {
                continue;
            }
            if item["type"] == "custom_tool_call" {
                item["type"] = json!("function_call");
                item["arguments"] = json!(json!({"input":item["input"]}).to_string());
                item.as_object_mut().expect("custom call").remove("input");
            } else {
                item["type"] = json!("function_call_output");
            }
        }
    }
    Ok(())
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

/// Admit visible history and any current declaration on the selected member.
/// Keep declarations visible to tool limits, fidelity admission and dispatch.
pub(super) fn translate_search(
    request: &mut Value,
    target: &Target,
    slice: &Value,
    operation: &Value,
    decisions: &[Value],
    signed_search: bool,
) -> Result<Option<FidelityDegradation>, RouterError> {
    let responses = target.group["clientDialectId"] == "openai.responses";
    let client = target.group["clientDialectId"].as_str().unwrap_or_default();
    let dialect = operation["providerDialectId"].as_str().unwrap_or_default();
    if responses
        && dialect == "openai.responses"
        && !decisions.iter().any(|d| {
            d["clientDialectId"] == client
                && d["degradationId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("translate-hosted-web-search"))
        })
    {
        return Ok(None);
    }
    let Some(path) = hosted_search_path(request) else {
        return Ok(None);
    };
    let refuse = || unsupported(&path, UNSUPPORTED_SEARCH);
    if target.custom.is_none()
        && client == dialect
        && dialect == "google.generate-content"
        && request["tools"]
            .as_array()
            .is_some_and(|t| t.iter().filter(|v| native_google(v)).count() == 1)
    {
        let mut residual = request.clone();
        residual["tools"]
            .as_array_mut()
            .unwrap()
            .retain(|t| !native_google(t));
        return if hosted_search_path(&residual).is_none() {
            Ok(None)
        } else {
            Err(refuse())
        };
    }
    let named_search = client == "anthropic.messages"
        && client == dialect
        && request["toolChoice"] == json!({"type":"web_search"})
        && target.deployment["native"]["messagesWire"]["toolChoice"].is_null();
    if crate::routing::custom_server(target)
        || !matches!(
            dialect,
            "openai.responses"
                | "openai.chat-completions"
                | "anthropic.messages"
                | "google.generate-content"
        )
        || dialect == "google.generate-content"
            && operation["requestContractId"] != "google.generate-content.request.v2"
        || request["fidelity"] != "best_effort"
        || !request["toolChoice"].is_null() && request["toolChoice"] != "auto" && !named_search
        || !request["maxToolCalls"].is_null()
    {
        return Err(refuse());
    }
    let tools = request["tools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut searches = tools.iter().enumerate().filter(|(_, tool)| {
        matches!(
            tool["type"].as_str(),
            Some("web_search" | "web_search_preview")
        )
    });
    let declaration = searches.next();
    // A cache breakpoint says nothing about the search, so the forms below are matched without it.
    let mut tool = declaration.map_or(Value::Null, |(_, tool)| tool.clone());
    let breakpoint = tool
        .pointer("/extensions/anthropic.messages/cache_control")
        .cloned();
    tokedex_codecs::canonical::remove_cache_breakpoints(&mut tool);
    let tool = &tool;
    let cached = responses
        && tool
            == &json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}});
    let explicit_live = responses
        && tool
            == &json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":true}}});
    let messages = client == "anthropic.messages"
        && dialect == client
        && tool["type"] == "web_search"
        && tool.as_object().is_some_and(|obj| obj.len() == 2)
        && tool["extensions"]
            .as_object()
            .is_some_and(|obj| obj.len() == 1)
        && tool["extensions"][client].as_object().is_some_and(|obj| {
            obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "max_uses" | "allowed_domains" | "blocked_domains"
                )
            })
        });
    if searches.next().is_some()
        || declaration.is_some()
            && !cached
            && !explicit_live
            && !messages
            && tool.as_object().is_none_or(|fields| fields.len() != 1)
        || declaration.is_some()
            && tools
                .iter()
                .any(|tool| matches!(tool["name"].as_str(), Some("web_search" | "web_fetch")))
    {
        return Err(refuse());
    }
    let (code, source, target_name, reason) = if cached {
        (
            "provider.degradation.responses.cached_search_as_live_search",
            "cached_search",
            "live_search",
            "The provider may query the public web instead of a cache and incur fees. Only available queries and sources can be returned.",
        )
    } else {
        (
            "provider.degradation.hosted_web_search_translated",
            client,
            "provider_web_search",
            "The provider runs its own web search. Dynamic filtering, rankings, citations and available source details may differ.",
        )
    };
    let approved = decisions.iter().any(|rule| {
        slice["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .is_some_and(|group| group.contains(rule))
            && rule["clientDialectId"] == client
            && rule["operationId"] == operation["operationId"]
            && rule["action"] == "approximate"
            && rule["when"]["semanticFeatureId"] == "operational.hosted-tool-access"
            && rule["when"]["canonicalPath"] == "$.tools"
            && rule["resultContract"]["reportCode"] == code
            && if cached {
                rule["degradationId"] == "translate-cached-web-search"
            } else {
                rule["degradationId"] == "translate-hosted-web-search"
                    || rule["degradationId"] == "translate-hosted-web-search-explicit"
                        && rule["defaultEligible"] == false
            }
    });
    if !approved {
        return Err(refuse());
    }
    let has_history = request["input"]
        .as_array()
        .is_some_and(|items| items.iter().any(|v| v["type"] == "web_search_call"));
    if declaration.is_none() && (!has_history || signed_search) {
        return Err(refuse());
    }
    let index = declaration.map(|(index, _)| index);
    if let Some(index) = index
        && messages
        && let Some(limit) = tool["extensions"][client]["max_uses"].as_u64()
    {
        let used = request["input"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .take_while(|i| i["type"] != "message" || i["role"] != "user")
            .filter(|i| i["type"] == "web_search_call")
            .count() as u64;
        if used >= limit {
            return Err(unsupported(
                &format!("$.tools[{index}].max_uses"),
                "web search limit exhausted on this turn",
            ));
        }
        // A restored signed prefix includes the prior calls, so the provider
        // counts them itself. Only visible history needs a reduced limit.
        if !signed_search {
            request["tools"][index]["extensions"][client]["max_uses"] = json!(limit - used);
        }
    }
    if !signed_search
        && has_history
        && let Some(items) = request.get_mut("input").and_then(Value::as_array_mut)
    {
        for (index, item) in items.iter_mut().enumerate() {
            if dialect == "anthropic.messages" && history_marked_twice(item) {
                return Err(unsupported(
                    &format!("$.input[{index}].cache_control"),
                    "Anthropic prompt-cache breakpoint on a cross-dialect Group",
                ));
            }
            visible_history(item)?;
        }
    }
    let mut residual = request.clone();
    if signed_search {
        residual["input"]
            .as_array_mut()
            .unwrap()
            .retain(|item| item["type"] != "web_search_call");
    }
    if let Some(index) = index {
        residual["tools"].as_array_mut().unwrap().remove(index);
        if named_search {
            residual.as_object_mut().unwrap().remove("toolChoice");
        }
    }
    if hosted_search_path(&residual).is_some() {
        return Err(refuse());
    }
    if let Some(index) = index
        && !messages
    {
        request["tools"][index] = json!({"type":"web_search"});
        // It stays for the member's codec to send or to report.
        if let Some(breakpoint) = breakpoint {
            request["tools"][index]["extensions"]["anthropic.messages"]["cache_control"] =
                breakpoint;
        }
    }
    // Grounding sources already travel on the projected search action.
    if let Some(include) = request.get_mut("include").and_then(Value::as_array_mut)
        && include
            .iter()
            .any(|item| item == "web_search_call.action.sources")
    {
        include.retain(|item| item != "web_search_call.action.sources");
        if include.is_empty() {
            request.as_object_mut().expect("request").remove("include");
        }
    }
    Ok(Some(FidelityDegradation {
        reasoning: None,
        code: code.into(),
        path: "$.tools".into(),
        feature: "hosted web search".into(),
        action: FidelityDegradationAction::Approximate,
        source: source.into(),
        target: Some(target_name.into()),
        reason: reason.into(),
        related_paths: None,
        provider_profile_id: None,
    }))
}

fn native_google(tool: &Value) -> bool {
    tool == &json!({"type":"web_search","extensions":{"google.generate-content":{"googleSearch":{}}}})
}

pub(super) fn admit(
    request: &Value,
    families: &Value,
    native_responses: bool,
    translated_search: bool,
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
            if family["capabilityId"] == "tools.web-search" {
                return Err(unsupported(path, UNSUPPORTED_SEARCH));
            }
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
        .filter(|(_, tool)| {
            !(translated_search && tool["type"] == "web_search"
                || native_google(tool) && supports("tools.web-search"))
        })
        .map(|(index, tool)| (tool, format!("$.tools[{index}]")))
        .collect();
    for field in ["input", "instructions"] {
        for (index, item) in request[field].as_array().into_iter().flatten().enumerate() {
            let path = format!("$.{field}[{index}]");
            let kind = item["type"].as_str().unwrap_or("");
            if translated_search
                && kind == "web_search_call"
                && field == "input"
                && item["extensions"]["anthropic.messages"]["result"]["type"]
                    == "web_search_tool_result"
            {
                continue;
            }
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
        // A search binding covers standalone declarations, never a configured tool's members.
        if has_nested_search(tool) {
            return Err(unsupported(path, UNSUPPORTED_SEARCH));
        }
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
    let named_search = translated_search && choice["type"] == "web_search";
    if choice.is_object() && !named_search {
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
            .filter(|tool| !(named_search && tool["type"] == "web_search"))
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
        if supports(&capability) {
            continue;
        }
        // Stateless calls can replay without a declaration. Every current or
        // replayed search declaration must explicitly keep public access off.
        if capability == "tools.web-search"
            && native_responses
            && supports("tools.cached-web-search")
            && (choice.is_null() || choice == "auto")
            && declarations
                .iter()
                .all(|(tool, _)| match tool["type"].as_str() {
                    Some("web_search") => {
                        tool.pointer("/extensions/openai.responses/external_web_access")
                            == Some(&Value::Bool(false))
                    }
                    Some("web_search_preview") => false,
                    _ => true,
                })
        {
            continue;
        }
        if capability == "tools.web-search"
            || capability == "tools.hosted-tool-choice"
                && declarations.iter().any(|(tool, _)| {
                    matches!(
                        tool["type"].as_str(),
                        Some("web_search" | "web_search_preview")
                    )
                })
        {
            return Err(unsupported("$.tools", UNSUPPORTED_SEARCH));
        }
        let position = declarations.iter().find(|(tool, _)| {
            lookup(tool["type"].as_str().unwrap_or(""), &["declarationTypes"])
                .is_some_and(|family| family["capabilityId"] == capability)
                || capability == "tools.namespaced-custom-roundtrip" && tool["type"] == "namespace"
        });
        return Err(unsupported(
            position.map_or("$.tools", |(_, path)| path),
            &format!("selected deployment does not bind {capability}"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{additional_declarations, admit, string_functions};
    use serde_json::json;
    use tokedex_catalogue::Catalogue;

    #[test]
    fn unsupported_tool_identifies_the_callers_declaration() {
        let families = &Catalogue::bundled().unwrap().facts()["toolFamilies"];
        for family in [
            "code_interpreter",
            "image_generation",
            "tool_search",
            "custom",
        ] {
            let request =
                json!({"tools":[{"type":"function","name":"read"},{"type":family,"name":"patch"}]});
            let error = admit(&request, families, true, false, |c| {
                c == "tools.function-roundtrip"
            })
            .unwrap_err();
            assert!(
                error.to_string().contains("$.tools[1]"),
                "{family}: {error}"
            );
        }
    }

    #[test]
    fn gemini_search_requires_both_the_member_and_group_to_approve_the_same_translation() {
        let cached = json!({
            "operationId":"fixture","degradationId":"translate-cached-web-search",
            "action":"approximate","clientDialectId":"openai.responses",
            "when":{"canonicalPath":"$.tools","semanticFeatureId":"operational.hosted-tool-access"},
            "resultContract":{"reportCode":"provider.degradation.responses.cached_search_as_live_search"}
        });
        let mut target = super::Target {
            deployment: json!({}),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
            group: json!({"clientDialectId":"openai.responses","operations":[{"fidelityAdmission":{"degradationDecisions":[cached]}}]}),
        };
        let operation = json!({"operationId":"fixture","providerDialectId":"google.generate-content","requestContractId":"google.generate-content.request.v2"});
        let request = json!({"fidelity":"best_effort","tools":[{"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}}]});
        let members = std::slice::from_ref(&cached);
        assert!(
            super::translate_search(
                &mut request.clone(),
                &target,
                &target.group["operations"][0],
                &operation,
                &[],
                false
            )
            .is_err()
        );
        let mut live = request.clone();
        live["tools"] = json!([{"type":"web_search"}]);
        assert!(
            super::translate_search(
                &mut live,
                &target,
                &target.group["operations"][0],
                &operation,
                members,
                false
            )
            .is_err()
        );
        let mut projected = request.clone();
        super::translate_search(
            &mut projected,
            &target,
            &target.group["operations"][0],
            &operation,
            members,
            false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(projected["tools"], live["tools"]);
        target.group["operations"][0]["fidelityAdmission"]["degradationDecisions"] = json!([]);
        assert!(
            super::translate_search(
                &mut request.clone(),
                &target,
                &target.group["operations"][0],
                &operation,
                members,
                false
            )
            .is_err()
        );
    }

    #[test]
    fn cached_search_requires_every_declaration_to_keep_web_access_off() {
        let families = &Catalogue::bundled().unwrap().facts()["toolFamilies"];
        let cached = json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}});
        let call = json!({"type":"web_search_call","action":{"type":"search","query":"fixture"}});
        let supports = |capability: &str| {
            matches!(
                capability,
                "tools.cached-web-search"
                    | "tools.function-roundtrip"
                    | "tools.tool-search"
                    | "tools.hosted-tool-choice"
            )
        };
        let request =
            json!({"tools":[{"type":"function","name":"lookup"},cached],"toolChoice":"auto"});
        let cached_only =
            |request: &serde_json::Value| admit(request, families, true, false, supports);
        cached_only(&request).unwrap();
        cached_only(&json!({"tools":[cached],"toolChoice":null})).unwrap();
        admit(&request, families, false, false, supports).unwrap_err();
        admit(&request, families, true, false, |cap| {
            cap != "tools.cached-web-search" && cap != "tools.web-search"
        })
        .unwrap_err();
        cached_only(&json!({"input":[call]})).unwrap();
        cached_only(&json!({"input":[call],"tools":[cached]})).unwrap();
        let output = |tool: &serde_json::Value| json!({"type":"tool_search_output","tools":[tool]});
        cached_only(&json!({"input":[output(&cached)]})).unwrap();
        for other in [
            json!({"type":"web_search"}),
            json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":true}}}),
            json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":null}}}),
            json!({"type":"web_search_preview","extensions":{"openai.responses":{"external_web_access":false}}}),
        ] {
            let mixed = json!({"tools":[other,cached]});
            cached_only(&mixed).unwrap_err();
            admit(&mixed, families, true, false, |cap| {
                cap == "tools.web-search"
            })
            .unwrap();
            cached_only(&json!({"input":[output(&other)],"tools":[cached]})).unwrap_err();
        }
        for choice in [
            json!("none"),
            json!("required"),
            json!({"type":"web_search"}),
            json!({"type":"allowed_tools","mode":"auto","tools":[{"type":"web_search"}]}),
        ] {
            let request = json!({"tools":[cached],"toolChoice":choice});
            let error = cached_only(&request).unwrap_err();
            assert!(error.to_string().contains("Choose a compatible model"));
            admit(&request, families, true, false, |cap| {
                matches!(cap, "tools.web-search" | "tools.hosted-tool-choice")
            })
            .unwrap();
            cached_only(&json!({"input":[call],"toolChoice":choice})).unwrap_err();
        }
    }

    #[test]
    fn custom_string_functions_preserve_tool_choice_and_replay_identity() {
        let text = "first line\n\"edit\" λ";
        let mut request = json!({
            "tools":[
                {"type":"custom","name":"patch","description":"Edit.","format":{"type":"text"}},
                {"type":"function","name":"lookup","parameters":{"type":"object"}}
            ],
            "toolChoice":{"type":"custom","name":"patch"},
            "input":[
                {"type":"custom_tool_call","assistantMessageId":"turn","callId":"id","callIdSource":"provider","name":"patch","input":text},
                {"type":"custom_tool_call_output","callId":"id","output":"done"}
            ]
        });
        let ordinary = request["tools"][1].clone();
        let mut messages = request.clone();
        string_functions(&mut messages, "anthropic.messages", true).unwrap();
        assert_eq!(messages["input"], request["input"]);
        string_functions(&mut request, "openai.chat-completions", true).unwrap();
        assert_eq!(messages["tools"], request["tools"]);
        assert_eq!(messages["toolChoice"], request["toolChoice"]);
        assert_eq!(request["tools"][1], ordinary);
        assert_eq!(
            request["tools"][0],
            json!({
                "type":"function","name":"patch","description":"Edit.",
                "parameters":{"type":"object","properties":{"input":{"type":"string","description":"Input constrained by the caller's custom format: {\"type\":\"text\"}"}},"required":["input"],"additionalProperties":false}
            })
        );
        assert_eq!(
            request["toolChoice"],
            json!({"type":"function","name":"patch"})
        );
        assert_eq!(
            request["input"],
            json!([
                {"type":"function_call","assistantMessageId":"turn","callId":"id","callIdSource":"provider","name":"patch","arguments":json!({"input":text}).to_string()},
                {"type":"function_call_output","callId":"id","output":"done"}
            ])
        );
    }

    #[test]
    fn custom_string_functions_refuse_grammar_ambiguous_names_and_unrepresentable_replay() {
        let shared =
            json!({"tools":[{"type":"custom","name":"patch"},{"type":"function","name":"patch"}]});
        for dialect in ["openai.chat-completions", "cohere.chat"] {
            assert!(super::refuse_shared_names(&shared, dialect).is_err());
        }
        let functions = json!({"tools":[{"type":"function","name":"run"},{"type":"function","name":"run"},{"type":"custom","name":"patch"}]});
        assert!(super::refuse_shared_names(&functions, "openai.chat-completions").is_err());
        assert!(super::refuse_shared_names(&functions, "cohere.chat").is_ok());
        for mut request in [
            json!({"tools":[{"type":"custom","name":"patch","format":{"type":"grammar","syntax":"regex","definition":"a+"}}]}),
            json!({"input":[{"type":"custom_tool_call","name":"patch","namespace":"nested","input":"edit"}]}),
        ] {
            // A member that can't describe the grammar refuses it.
            assert!(string_functions(&mut request.clone(), "anthropic.messages", false).is_err());
            assert!(string_functions(&mut request, "openai.chat-completions", false).is_err());
        }
    }

    #[test]
    fn a_replayed_custom_call_or_result_cannot_name_a_program_where_only_responses_has_the_field() {
        let call = json!({"type":"custom_tool_call","callId":"id","name":"patch","input":"edit"});
        let result = json!({"type":"custom_tool_call_output","callId":"id","output":"done"});
        let chat = "openai.chat-completions";
        assert!(super::refuse_custom_controls(&json!({"input":[call, result]}), chat).is_ok());
        for (field, item) in [("input", call), ("instructions", result)] {
            let mut item = item;
            item["caller"] = json!({"type":"direct"});
            let own = json!({ field: [{"type":"message"}, item] });
            assert!(super::refuse_custom_controls(&own, chat).is_ok());
            item["caller"] = json!({"type":"program","callerId":"prog_1"});
            let programs = json!({ field: [{"type":"message"}, item] });
            assert!(super::refuse_custom_controls(&programs, "openai.responses").is_ok());
            let refusal = super::refuse_custom_controls(&programs, chat)
                .unwrap_err()
                .to_string();
            assert!(
                refusal.contains(&format!("$.{field}[1].caller")),
                "{refusal}"
            );
        }
    }

    #[test]
    fn a_replayed_custom_call_or_result_holds_no_raw_field_on_any_api() {
        let raw = json!({"openai.responses":{"fixture_field":"kept"}});
        let call = json!({"type":"custom_tool_call","callId":"id","name":"patch","input":"edit","extensions":raw});
        let result = |output: serde_json::Value| json!({"type":"custom_tool_call_output","callId":"id","output":output});
        let parts = result(
            json!([{"type":"input_text","text":"a"},{"type":"input_text","text":"b","extensions":raw}]),
        );
        for field in ["input", "instructions"] {
            for (item, control) in [(&call, "extensions"), (&parts, "output[1].extensions")] {
                let request = json!({ field: [{"type":"message"}, item] });
                for dialect in ["openai.chat-completions", "openai.responses"] {
                    let refusal = super::refuse_custom_controls(&request, dialect).unwrap_err();
                    let expected = format!("$.{field}[1].{control}");
                    assert!(refusal.to_string().contains(&expected), "{refusal}");
                }
            }
        }
        let plain = json!({"input":[result(json!([{"type":"input_text","text":"a"}]))]});
        assert!(super::refuse_custom_controls(&plain, "openai.responses").is_ok());
    }

    #[test]
    fn a_past_search_keeps_one_cache_mark_on_a_translated_messages_search() {
        let approved = json!({
            "operationId":"fixture","degradationId":"translate-hosted-web-search",
            "action":"approximate","clientDialectId":"anthropic.messages",
            "when":{"canonicalPath":"$.tools","semanticFeatureId":"operational.hosted-tool-access"},
            "resultContract":{"reportCode":"provider.degradation.hosted_web_search_translated"}
        });
        let decisions = [approved];
        let target = super::Target {
            deployment: json!({}),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
            group: json!({"clientDialectId":"anthropic.messages","operations":[
                {"fidelityAdmission":{"degradationDecisions":decisions}}
            ]}),
        };
        let translated = |marked: &[&str], dialect: &str| {
            let mut body = json!({"model":"fixture","max_tokens":64,"messages":[
                {"role":"user","content":"Search."},
                {"role":"assistant","content":[
                    {"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{"query":"ready"}},
                    {"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[]},
                    {"type":"text","text":"Done."}
                ]},
                {"role":"user","content":"Go on."}
            ]});
            for block in body["messages"][1]["content"].as_array_mut().unwrap() {
                if marked.contains(&block["type"].as_str().unwrap()) {
                    block["cache_control"] = json!({"type":"ephemeral"});
                }
            }
            let request = tokedex_codecs::public_wire::decode_messages_request(&body).unwrap();
            let mut request = serde_json::to_value(request).unwrap();
            request["fidelity"] = json!("best_effort");
            super::translate_search(
                &mut request,
                &target,
                &target.group["operations"][0],
                &json!({"operationId":"fixture","providerDialectId":dialect,
                    "requestContractId":"google.generate-content.request.v2"}),
                &decisions,
                false,
            )
            .map(|_| request["input"][1].to_string().contains("ephemeral"))
        };
        let (call, result) = ("server_tool_use", "web_search_tool_result");
        for one in [call, result] {
            assert!(translated(&[one], "anthropic.messages").unwrap(), "{one}");
        }
        assert!(!translated(&[], "anthropic.messages").unwrap());
        let refusal = translated(&[call, result], "anthropic.messages").unwrap_err();
        assert!(
            refusal.to_string().contains("$.input[1].cache_control"),
            "{refusal}"
        );
        // An API that takes neither mark reports the loss instead.
        assert!(translated(&[call, result], "google.generate-content").is_ok());
    }

    #[test]
    fn custom_string_functions_describe_a_grammar_or_refuse_it_at_its_format() {
        let grammar = json!({"type":"grammar","syntax":"regex","definition":"a+"});
        let request = json!({"tools":[
            {"type":"function","name":"lookup","parameters":{"type":"object"}},
            {"type":"custom","name":"patch","format":grammar}
        ]});
        for dialect in [
            "anthropic.messages",
            "openai.chat-completions",
            "openai.responses",
        ] {
            let error = string_functions(&mut request.clone(), dialect, false).unwrap_err();
            assert!(error.to_string().contains("$.tools[1].format"), "{error}");
            let mut described = request.clone();
            string_functions(&mut described, dialect, true).unwrap();
            assert_eq!(
                described["tools"][1]["parameters"]["properties"]["input"]["description"],
                json!(format!(
                    "Input constrained by the caller's custom format: {grammar}"
                ))
            );
        }
    }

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
