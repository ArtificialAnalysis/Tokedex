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

/// Leave only declarations decoded by a native ingress for later admission.
/// Typed deserialization must not discard a caller's unsupported restrictions.
pub fn validate_search(body: &Value, dialect: &str) -> Result<(), RouterError> {
    if hosted_search_path(body).is_none() {
        return Ok(());
    }
    let mut residual = body.clone();
    if dialect == "openai.chat-completions"
        && residual["web_search_options"] == serde_json::json!({})
    {
        residual
            .as_object_mut()
            .unwrap()
            .remove("web_search_options");
    }
    if let Some(tools) = residual.get_mut("tools").and_then(Value::as_array_mut) {
        tools.retain(|tool| match dialect {
            "google.generate-content" => tool != &serde_json::json!({"googleSearch":{}}),
            "anthropic.messages" => {
                !matches!(
                    tool["type"].as_str(),
                    Some("web_search_20250305" | "web_search_20260209" | "web_search_20260318")
                ) || tool["name"] != "web_search"
                    || tool.as_object().is_none_or(|o| {
                        o.keys().any(|k| {
                            !matches!(
                                k.as_str(),
                                "type"
                                    | "name"
                                    | "max_uses"
                                    | "allowed_domains"
                                    | "blocked_domains"
                                    | "cache_control"
                            )
                        })
                    })
            }
            _ => true,
        });
    }
    if dialect == "anthropic.messages" {
        for message in residual
            .get_mut("messages")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if message["role"] == "assistant"
                && message["content"].as_array().is_some_and(|blocks| {
                    blocks.iter().any(|b| b["type"] == "web_search_tool_result")
                })
            {
                message["content"] = serde_json::json!([]);
            }
        }
    }
    refuse_hosted_search(&residual)
}

/// Refuse hosted search on paths without an admitted native binding or translation.
pub fn refuse_hosted_search(body: &Value) -> Result<(), RouterError> {
    if let Some(path) = hosted_search_path(body) {
        return Err(crate::canonical::unsupported(&path, UNSUPPORTED_SEARCH));
    }
    Ok(())
}

/// The cache marker on the Messages blocks a past search was replayed as.
pub fn history_marker(item: &Value) -> Option<&Value> {
    let pair = &item["extensions"]["anthropic.messages"];
    ["result", "call"]
        .iter()
        .find_map(|block| super::messages::cache_marker(&pair[*block]))
}

/// Whether both Messages blocks of a past search are marked. The one text it becomes keeps one
/// marker, so the other has nowhere to go.
pub fn history_marked_twice(item: &Value) -> bool {
    let pair = &item["extensions"]["anthropic.messages"];
    ["call", "result"]
        .iter()
        .all(|block| super::messages::cache_marker(&pair[*block]).is_some())
}

/// Preserve completed actions as visible text, without a resumable provider identifier.
pub fn visible_history(item: &mut Value) -> Result<(), RouterError> {
    use crate::search_results::public_url;
    use serde_json::json;
    if item["type"] == "web_search_call" {
        let status = item["status"]
            .as_str()
            .filter(|s| matches!(*s, "completed" | "failed"))
            .ok_or_else(|| crate::canonical::unsupported("$.input", UNSUPPORTED_SEARCH))?;
        let action = &item["action"];
        let mut fields = vec![];
        for key in ["type", "query"] {
            if action[key].is_string() {
                fields.push(format!(r#""{key}":{}"#, action[key]));
            }
        }
        if let Some(values) = action["queries"].as_array() {
            let queries = values.iter().filter_map(Value::as_str).collect::<Vec<_>>();
            fields.push(format!(r#""queries":{}"#, json!(queries)));
        }
        if public_url(&action["url"]).is_some() {
            fields.push(format!(r#""url":{}"#, action["url"]));
        }
        let urls = action["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| public_url(&s["url"]))
            .collect::<Vec<_>>();
        fields.push(format!(r#""urls":{}"#, json!(urls)));
        let mut visible = json!({"type":"message","role":"assistant","content":format!("Web search ({status}): {{{}}}",fields.join(","))});
        if let Some(group) = item.get("assistantMessageId") {
            visible["assistantMessageId"] = group.clone();
        }
        // The text stands where both blocks did, so it takes the later one's cache marker.
        if let Some(marker) = history_marker(item) {
            visible["extensions"]["anthropic.messages"]["cache_control"] = marker.clone();
        }
        *item = visible;
    } else if item["role"] == "assistant" && item["type"] == "message" {
        for part in item
            .get_mut("content")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if part["type"] != "output_text" {
                continue;
            }
            let mut text = part["text"].as_str().unwrap_or("").to_owned();
            if let Some(entries) = part.get_mut("annotations").and_then(Value::as_array_mut) {
                entries.retain(|a| {
                    if a["type"] != "url_citation" {
                        return true;
                    }
                    if let Some(url) = public_url(&a["url"])
                        && !text.contains(url)
                    {
                        text.push('\n');
                        text.push_str(url);
                    }
                    false
                });
            }
            part["text"] = json!(text);
        }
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
