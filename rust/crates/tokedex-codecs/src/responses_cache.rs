//! The native Responses cache carrier exists only under a compiled operation grant.
use crate::canonical::unsupported;
use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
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
    policy: Option<&Value>,
    count: &mut u64,
) -> Result<(), RouterError> {
    extensions(value, path)?;
    let Some(marker) = value.get("promptCacheBreakpoint") else {
        return Ok(());
    };
    let Some(policy) = policy else {
        // A public codec has no native carrier; profile fidelity owns its omission.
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
pub fn validate(request: &Value, policy: Option<&Value>) -> Result<(), RouterError> {
    extensions(request, "$")?;
    tools(&request["tools"], "$.tools", 0)?;
    let mut count = 0;
    for (index, item) in request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let path = format!("$.input[{index}]");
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
    if let Some(policy) = policy
        && count > policy["maxBreakpoints"].as_u64().unwrap_or(0)
    {
        return Err(unsupported(
            "$.input",
            "too many Responses cache breakpoints",
        ));
    }
    let cache = &request["promptCache"];
    let controls = cache
        .as_object()
        .is_some_and(|values| values.contains_key("mode") || values.contains_key("ttl"));
    if (count > 0 || controls)
        && policy
            .is_none_or(|policy| cache["mode"] != policy["mode"] || cache["ttl"] != policy["ttl"])
    {
        return Err(unsupported(
            "$.promptCache",
            "unadmitted Responses cache controls",
        ));
    }
    Ok(())
}
pub fn attach(part: &Value, output: &mut Value, policy: Option<&Value>) {
    if part.get("promptCacheBreakpoint").is_some()
        && let Some(policy) = policy
    {
        output["prompt_cache_breakpoint"] = json!({"mode":policy["mode"]});
    }
}
