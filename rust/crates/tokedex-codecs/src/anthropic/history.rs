//! Place Messages instructions on deployments with only leading system blocks.
use serde_json::{Value, json};

fn blocks(content: Value) -> Vec<Value> {
    match content {
        Value::Array(blocks) => blocks,
        Value::String(text) => vec![json!({"type":"text","text":text})],
        _ => vec![],
    }
}

fn user_blocks(message: &mut Value) -> &mut Vec<Value> {
    let content = &mut message["content"];
    if !content.is_array() {
        *content = Value::Array(blocks(content.take()));
    }
    content.as_array_mut().expect("user blocks")
}

/// Fold later instructions into adjacent user turns, after leading tool results.
pub(crate) fn place_system_messages(body: &mut Value) {
    let Some(messages) = body["messages"].as_array_mut() else {
        return;
    };
    if !messages.iter().any(|message| message["role"] == "system") {
        return;
    }
    let mut output: Vec<Value> = Vec::with_capacity(messages.len());
    let mut pending = Vec::new();
    let mut leading: Option<Vec<Value>> = None;
    for mut message in std::mem::take(messages) {
        match message["role"].as_str() {
            Some("system") => {
                let parts = if message["content"] == "" {
                    vec![]
                } else {
                    blocks(message["content"].take())
                };
                if output.is_empty() {
                    leading.get_or_insert_with(Vec::new).extend(parts);
                } else {
                    pending.extend(parts.into_iter().filter(|part| {
                        !(part["type"] == "text"
                            && part["text"].as_str().is_some_and(|s| s.trim().is_empty()))
                    }));
                }
            }
            Some("assistant") => {
                if !pending.is_empty()
                    && let Some(previous) = output.last_mut().filter(|m| m["role"] == "user")
                {
                    user_blocks(previous).append(&mut pending);
                }
                output.push(message);
            }
            Some("user")
                if !pending.is_empty() || output.last().is_some_and(|m| m["role"] == "user") =>
            {
                if output.last().is_none_or(|m| m["role"] != "user") {
                    output.push(json!({"role":"user","content":[]}));
                }
                let target = user_blocks(output.last_mut().expect("user turn"));
                for block in blocks(message["content"].take()) {
                    if block["type"] != "tool_result" {
                        target.append(&mut pending);
                    }
                    target.push(block);
                }
            }
            _ => output.push(message),
        }
    }
    if !pending.is_empty() {
        if let Some(previous) = output.last_mut().filter(|m| m["role"] == "user") {
            user_blocks(previous).append(&mut pending);
        } else {
            leading.get_or_insert_with(Vec::new).append(&mut pending);
        }
    }
    *messages = output;
    if let Some(instructions) = leading {
        let mut system = if body["system"] == "" {
            vec![]
        } else {
            blocks(body["system"].take())
        };
        system.extend(instructions);
        body["system"] = Value::Array(system);
    }
}
