//! Recognize provider-owned search before a native request can lose a declaration or history.
use serde_json::Value;
use tokedex_core::errors::RouterError;

pub const UNSUPPORTED_SEARCH: &str = "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.";

fn search_tool(tool: &Value) -> bool {
    // The name and parameter schema of a client function are application data.
    let kind = tool["type"].as_str().unwrap_or_default();
    matches!(kind, "web_search" | "googleSearch")
        || kind.starts_with("web_search_")
        || [
            "googleSearch",
            "google_search",
            "googleSearchRetrieval",
            "google_search_retrieval",
        ]
        .iter()
        .any(|key| tool.get(*key).is_some())
        || has_nested_search(tool)
}

/// Inspect both member lists. An empty config must not hide a direct declaration.
pub fn has_nested_search(tool: &Value) -> bool {
    matches!(
        tool["type"].as_str(),
        Some("namespace" | "tool_search" | "deferred" | "allowed_tools")
    ) && (search_tools(tool) || search_tools(&tool["config"]))
}

fn search_tools(item: &Value) -> bool {
    item["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(search_tool))
}

/// Inspect protocol-owned declarations, selectors and history only.
pub fn hosted_search_path(body: &Value) -> Option<String> {
    if !body["web_search_options"].is_null() {
        return Some("$.web_search_options".into());
    }
    if let Some(i) = body["tools"]
        .as_array()
        .and_then(|tools| tools.iter().position(search_tool))
    {
        return Some(format!("$.tools[{i}]"));
    }
    for field in ["tool_choice", "toolChoice"] {
        if search_tool(&body[field]) {
            return Some(format!("$.{field}"));
        }
    }
    for field in ["input", "instructions", "messages"] {
        for (i, item) in body[field].as_array().into_iter().flatten().enumerate() {
            match item["type"].as_str() {
                Some("web_search_call") => return Some(format!("$.{field}[{i}]")),
                Some("additional_tools" | "tool_search_output") if search_tools(item) => {
                    return Some(format!("$.{field}[{i}].tools"));
                }
                _ => {}
            }
            if field == "messages"
                && let Some(j) = item["content"].as_array().and_then(|blocks| {
                    blocks.iter().position(|block| {
                        block["type"] == "web_search_tool_result"
                            || block["type"] == "server_tool_use" && block["name"] == "web_search"
                    })
                })
            {
                return Some(format!("$.messages[{i}].content[{j}]"));
            }
        }
    }
    None
}

/// Refuse hosted search on paths without an admitted native binding or translation.
pub fn refuse_hosted_search(body: &Value) -> Result<(), RouterError> {
    if let Some(path) = hosted_search_path(body) {
        return Err(crate::canonical::unsupported(&path, UNSUPPORTED_SEARCH));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::hosted_search_path;
    use serde_json::json;

    #[test]
    fn only_protocol_owned_search_is_hosted() {
        for request in [
            json!({"tools":[{"googleSearch":{}}]}),
            json!({"tool_choice":{"type":"allowed_tools","tools":[{"type":"web_search_preview"}]}}),
            json!({"input":[{"type":"web_search_call"}]}),
            json!({"input":[{"type":"tool_search_output","tools":[{"type":"web_search"}]}]}),
            json!({"messages":[{"content":[{"type":"server_tool_use","name":"web_search"}]}]}),
            json!({"messages":[{"content":[{"type":"web_search_tool_result"}]}]}),
        ] {
            assert!(hosted_search_path(&request).is_some(), "{request}");
        }
        let client = json!({
            "tools":[{"type":"function","name":"web_search","parameters":{"properties":{"googleSearch":{}}}}],
            "tool_choice":"none","messages":[{"content":[{"type":"tool_use","name":"web_search"}]}]
        });
        assert_eq!(hosted_search_path(&client), None);
        let local = json!({"type":"function","name":"web_search","parameters":{
            "examples":[{"type":"web_search"}]
        }});
        let namespace = json!({"tools":[{"type":"tool_search"},{"type":"namespace",
            "tools":[local],"config":{"name":"local","tools":[local]}}]});
        assert_eq!(hosted_search_path(&namespace), None);
    }
}
