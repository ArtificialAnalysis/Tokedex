//! Inventory typed retention markers without traversing caller schemas or opaque JSON.
use serde_json::Value;
fn marker(value: &Value) -> bool {
    value.get("promptCacheBreakpoint").is_some()
}
fn parts(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|parts| parts.iter().any(marker))
}
fn tools(value: &Value) -> bool {
    value.as_array().is_some_and(|tools| {
        tools.iter().any(|tool| {
            (tool["type"] == "function" && marker(tool))
                || tool["type"] == "namespace" && self::tools(&tool["config"]["tools"])
        })
    })
}
pub fn present(request: &Value, include_parts: bool) -> bool {
    tools(&request["tools"])
        || ["instructions", "input"].iter().any(|field| {
            request[*field].as_array().is_some_and(|items| {
                items.iter().any(|item| match item["type"].as_str() {
                    Some("function_call_output") if marker(item) => true,
                    Some("message") if include_parts => parts(&item["content"]),
                    Some("function_call_output" | "custom_tool_call_output") if include_parts => {
                        parts(&item["output"])
                    }
                    Some("additional_tools" | "tool_search_output") => tools(&item["tools"]),
                    _ => false,
                })
            })
        })
}
