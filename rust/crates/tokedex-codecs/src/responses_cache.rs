//! The native Responses cache carrier exists only under a compiled operation grant.
use crate::canonical::unsupported;
use serde_json::{Value, json};
use std::borrow::Cow;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
const CONTRACT: &str = "behavior.openai.responses.explicit-cache-breakpoints.v1";
const RAW_KEYS: [&str; 4] = [
    "prompt_cache_breakpoint",
    "prompt_cache_key",
    "prompt_cache_retention",
    "prompt_cache_options",
];

pub fn compiled_policy(
    catalogue: &Catalogue,
    operation: &Value,
) -> Result<Option<Value>, RouterError> {
    let Some(binding) = operation["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|binding| binding["behaviorContractId"] == CONTRACT)
    else {
        return Ok(None);
    };
    if operation["providerDialectId"] != "openai.responses"
        || operation["nativeOperationId"] != "openai.responses.create"
        || operation["requestContractId"] != "openai.responses.request.v1"
    {
        return Err(unsupported(
            "$.promptCache",
            "uninstalled native Responses cache operation",
        ));
    }
    let domain = |parameter: &str| -> Result<&Value, RouterError> {
        let id = binding["parameterBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|cell| cell["parameterId"] == parameter)
            .ok_or_else(|| unsupported("$.promptCache", "cache grant has no parameter binding"))?;
        catalogue.registries()["behaviorContract"]["parameterDomains"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|cell| {
                cell["parameterDomainId"] == id["parameterDomainId"]
                    && cell["parameterId"] == parameter
            })
            .map(|cell| &cell["domain"])
            .ok_or_else(|| {
                unsupported(
                    "$.promptCache",
                    "cache grant has no installed parameter domain",
                )
            })
    };
    let mode = domain("prompt-cache.mode")?;
    let ttl = domain("prompt-cache.ttl")?;
    let placements = domain("prompt-cache.breakpoint-placement")?;
    let count = domain("prompt-cache.breakpoint-count")?;
    if mode["kind"] != "enum"
        || mode["values"] != json!(["explicit"])
        || ttl["kind"] != "enum"
        || ttl["values"] != json!(["30m"])
        || placements["kind"] != "enum"
        || count["kind"] != "integer-range"
        || count["maximum"].as_u64().is_none()
    {
        return Err(unsupported(
            "$.promptCache",
            "cache grant has unsupported parameter domains",
        ));
    }
    Ok(Some(
        json!({"mode":mode["values"][0],"ttl":ttl["values"][0],"placements":placements["values"],"maxBreakpoints":count["maximum"]}),
    ))
}
fn raw(value: &Value, path: &str) -> Result<(), RouterError> {
    if let Some(fields) = value.as_object() {
        for key in RAW_KEYS {
            if fields.contains_key(key) {
                return Err(unsupported(
                    &format!("{path}.{key}"),
                    "raw Responses cache extension",
                ));
            }
        }
    }
    Ok(())
}
fn extensions(value: &Value, path: &str) -> Result<(), RouterError> {
    raw(
        &value["extensions"]["openai.responses"],
        &format!("{path}.extensions.openai.responses"),
    )
}
fn tools(value: &Value, path: &str, depth: usize) -> Result<(), RouterError> {
    if let Some(tools) = value.as_array() {
        if depth >= 8 {
            return Err(unsupported(
                path,
                "nested Responses tool declaration exceeds the codec depth limit",
            ));
        }
        for (index, tool) in tools.iter().enumerate() {
            let path = format!("{path}[{index}]");
            extensions(tool, &path)?;
            if tool["type"] == "namespace" {
                self::tools(
                    &tool["config"]["tools"],
                    &format!("{path}.config.tools"),
                    depth + 1,
                )?;
            }
        }
    }
    Ok(())
}
fn part(
    value: &Value,
    path: &str,
    placement: &str,
    policy: &Value,
    count: &mut u64,
) -> Result<(), RouterError> {
    extensions(value, path)?;
    let Some(marker) = value.get("promptCacheBreakpoint") else {
        return Ok(());
    };
    let fields = marker.as_object().ok_or_else(|| {
        unsupported(
            &format!("{path}.promptCacheBreakpoint"),
            "malformed Responses cache breakpoint",
        )
    })?;
    if marker["type"] != "prompt_cache_breakpoint"
        || fields.keys().any(|key| key != "type" && key != "ttl")
    {
        return Err(unsupported(
            &format!("{path}.promptCacheBreakpoint"),
            "malformed Responses cache breakpoint",
        ));
    }
    let kind = if value["type"] == "input_file"
        && value["source"]["mediaType"]
            .as_str()
            .is_some_and(|mime| mime.trim().to_ascii_lowercase().starts_with("image/"))
    {
        "input_image"
    } else {
        value["type"].as_str().unwrap_or("")
    };
    if !matches!(kind, "input_text" | "input_image")
        || placement == "unsupported"
        || !policy["placements"]
            .as_array()
            .is_some_and(|values| values.iter().any(|value| value == placement))
        || (kind == "input_image") != (placement == "message.input_image")
    {
        return Err(unsupported(
            &format!("{path}.promptCacheBreakpoint"),
            "unadmitted Responses cache breakpoint placement",
        ));
    }
    if fields.contains_key("ttl") {
        return Err(unsupported(
            &format!("{path}.promptCacheBreakpoint.ttl"),
            "per-part Responses cache TTL",
        ));
    }
    *count += 1;
    Ok(())
}
fn validate(request: &Value, policy: &Value) -> Result<(), RouterError> {
    extensions(request, "$")?;
    tools(&request["tools"], "$.tools", 0)?;
    let mut count = 0;
    for (item, path) in crate::pathed_items::pathed_items(request) {
        extensions(item, &path)?;
        if item["type"] == "additional_tools" || item["type"] == "tool_search_output" {
            tools(&item["tools"], &format!("{path}.tools"), 0)?;
        }
        let field = if item["type"] == "message" {
            "content"
        } else {
            "output"
        };
        for (part_index, value) in item[field].as_array().into_iter().flatten().enumerate() {
            let image = value["type"] == "input_image"
                || value["type"] == "input_file"
                    && value["source"]["mediaType"]
                        .as_str()
                        .is_some_and(|mime| mime.trim().to_ascii_lowercase().starts_with("image/"));
            let placement = if item["type"] == "message" && item["role"] != "assistant" {
                if image {
                    "message.input_image"
                } else {
                    "message.input_text"
                }
            } else if item["type"] == "function_call_output" {
                "function_call_output.input_text"
            } else {
                "unsupported"
            };
            part(
                value,
                &format!("{path}.{field}[{part_index}]"),
                placement,
                policy,
                &mut count,
            )?;
        }
    }
    if count > policy["maxBreakpoints"].as_u64().unwrap_or(0) {
        return Err(unsupported(
            "$.input",
            "too many Responses cache breakpoints",
        ));
    }
    let cache = &request["promptCache"];
    let controls = !cache["mode"].is_null() || !cache["ttl"].is_null();
    if (count > 0 || controls) && (cache["mode"] != policy["mode"] || cache["ttl"] != policy["ttl"])
    {
        return Err(unsupported(
            "$.promptCache",
            "unadmitted Responses cache controls",
        ));
    }
    Ok(())
}

/// The request as a compiled Responses route takes its cache controls. A mark only asks for
/// caching, so best effort sends a request whose marks this route refuses without any of them.
/// The second value is then true, for the report.
pub fn sent<'a>(
    request: &'a Value,
    policy: Option<&Value>,
    fidelity: FidelityPolicy,
) -> Result<(Cow<'a, Value>, bool), RouterError> {
    let Some(policy) = policy else {
        return Ok((Cow::Borrowed(request), false));
    };
    match validate(request, policy) {
        Ok(()) => return Ok((Cow::Borrowed(request), false)),
        Err(error) if fidelity != FidelityPolicy::BestEffort => return Err(error),
        Err(_) => {}
    }
    let mut unmarked = request.clone();
    crate::foreign_cache::remove_breakpoints(&mut unmarked);
    if let Some(cache) = unmarked
        .get_mut("promptCache")
        .and_then(Value::as_object_mut)
    {
        cache.remove("mode");
        cache.remove("ttl");
    }
    // An answer's text has no typed mark, so a caller's mark on one arrives as a raw field.
    let input = unmarked["input"].as_array_mut().into_iter().flatten();
    for part in input
        .filter(|item| item["type"] == "message" && item["role"] == "assistant")
        .flat_map(|item| item["content"].as_array_mut().into_iter().flatten())
    {
        if let Some(raw) = part
            .pointer_mut("/extensions/openai.responses")
            .and_then(Value::as_object_mut)
        {
            raw.remove("prompt_cache_breakpoint");
        }
    }
    // Whatever is still refused was no mark.
    validate(&unmarked, policy)?;
    Ok((Cow::Owned(unmarked), true))
}

pub fn attach(part: &Value, output: &mut Value, policy: Option<&Value>) {
    if part.get("promptCacheBreakpoint").is_some()
        && let Some(policy) = policy
    {
        output["prompt_cache_breakpoint"] = json!({"mode":policy["mode"]});
    }
}
