use super::*;
use crate::canonical::{MessagesThinkingOrigin, names_caller};
use crate::shared::{termination::named_reason, unknown_event::leave_out_event};
use base64::Engine as _;
use serde_json::json;
use std::collections::BTreeMap;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};
const DIALECT: &str = "anthropic.messages";
const CANONICAL_REQUEST_KEYS: &[&str] = &[
    "model",
    "system",
    "messages",
    "temperature",
    "top_p",
    "max_tokens",
    "stream",
    "stop_sequences",
    "tools",
    "tool_choice",
    "thinking",
    "output_config",
    "metadata",
    "context_management",
];
const MINIMAX_THINKING_PREFIX: &str = "tokedex.minimax-thinking.v1:";
const ANTHROPIC_THINKING_PREFIX: &str = "tokedex.anthropic-thinking.v1:";
const MESSAGES_PREFIX: &str = "tokedex.messages-thinking.v1:";
const ORIGIN: &str = "tokedex.reasoning-origin";

fn carried_thinking(value: &Value, field: &str) -> Result<Option<(Value, Value)>, RouterError> {
    let Some(raw) = value
        .as_str()
        .filter(|s| s.starts_with("tokedex.messages-thinking."))
    else {
        return Ok(None);
    };
    let invalid = || {
        bad(
            "$.messages.content",
            "invalid Messages thinking origin envelope",
        )
    };
    let mut body: Value =
        serde_json::from_str(raw.strip_prefix(MESSAGES_PREFIX).ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    let allowed = if field == "data" {
        body["kind"] == "anthropic.redacted_thinking"
    } else {
        body["kind"] == "anthropic.thinking" || body["kind"] == "minimax.thinking"
    };
    if !allowed
        || !body.as_object().is_some_and(|o| o.len() == 5)
        || !["provider", "continuationDomain", "model", "bytes"]
            .iter()
            .all(|k| body[*k].as_str().is_some_and(|s| !s.is_empty()))
    {
        return Err(invalid());
    }
    let obj = body.as_object_mut().unwrap();
    let state = json!({"type":obj.remove("kind"),field:obj.remove("bytes")});
    Ok(Some((state, body)))
}

const REDACTED_ESCAPE: &str = "tokedex.anthropic-redacted-thinking.v1:";

fn redacted_data(data: &Value) -> Result<Value, RouterError> {
    if let Some(inner) = data.as_str().and_then(|s| s.strip_prefix(REDACTED_ESCAPE)) {
        let bytes = serde_json::from_str::<String>(inner)
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                bad(
                    "$.messages.content",
                    "invalid Messages redacted thinking escape",
                )
            })?;
        return Ok(json!(bytes));
    }
    Ok(data.clone())
}

fn labelled(origin: &Value, state: &Value, field: &str) -> Value {
    if origin.is_null() {
        if field == "data"
            && state[field].as_str().is_some_and(|s| {
                s.starts_with("tokedex.messages-thinking.")
                    || s.starts_with("tokedex.anthropic-redacted-thinking.")
                    || s.starts_with("tokedex.bedrock-redacted-reasoning.")
            })
        {
            return json!(format!("{REDACTED_ESCAPE}{}", state[field]));
        }
        return state[field].clone();
    }
    let mut value = origin.clone();
    value["kind"] = state["type"].clone();
    value["bytes"] = state[field].clone();
    json!(format!("{MESSAGES_PREFIX}{value}"))
}

fn thinking_state(signature: &str) -> Result<Option<Value>, RouterError> {
    if signature.is_empty() {
        return Ok(None);
    }
    if !signature.starts_with("tokedex.minimax-thinking.")
        && !signature.starts_with("tokedex.anthropic-thinking.")
    {
        return Ok(Some(
            json!({"type":"anthropic.thinking","signature":signature}),
        ));
    }
    let envelope = signature
        .strip_prefix(MINIMAX_THINKING_PREFIX)
        .map(|payload| ("minimax.thinking", payload))
        .or_else(|| {
            signature
                .strip_prefix(ANTHROPIC_THINKING_PREFIX)
                .map(|payload| ("anthropic.thinking", payload))
        });
    if let Some((origin, payload)) = envelope
        && let Ok(raw) = serde_json::from_str::<String>(payload)
        && !raw.is_empty()
    {
        return Ok(Some(json!({"type":origin,"signature":raw})));
    }
    Err(bad(
        "$.thinking.signature",
        "invalid Messages thinking origin envelope",
    ))
}
fn thinking_signature(state: &Value, origin: &Value) -> Result<String, RouterError> {
    let signature = state["signature"]
        .as_str()
        .ok_or_else(|| bad("$.providerState.signature", "expected a signature string"))?;
    if !origin.is_null() && !signature.is_empty() {
        return Ok(labelled(origin, state, "signature")
            .as_str()
            .unwrap()
            .to_owned());
    }
    if state["type"] == "minimax.thinking" {
        return Ok(format!(
            "{MINIMAX_THINKING_PREFIX}{}",
            serde_json::to_string(signature).expect("string serialization")
        ));
    }
    if state["type"] != "anthropic.thinking" {
        return Err(bad("$.providerState", "not a Messages thinking state"));
    }
    if signature.starts_with("tokedex.messages-thinking.")
        || signature.starts_with("tokedex.minimax-thinking.")
        || signature.starts_with("tokedex.anthropic-thinking.")
    {
        return Ok(format!(
            "{ANTHROPIC_THINKING_PREFIX}{}",
            serde_json::to_string(signature).expect("string serialization")
        ));
    }
    Ok(signature.to_owned())
}
fn restore_thinking_signatures(
    body: &mut Value,
    origin: MessagesThinkingOrigin,
) -> Result<(), RouterError> {
    for message in body["messages"].as_array_mut().into_iter().flatten() {
        if message["role"] != "assistant" {
            continue;
        }
        for block in message["content"].as_array_mut().into_iter().flatten() {
            if block["type"] == "thinking" || block["type"] == "redacted_thinking" {
                let field = if block["type"] == "thinking" {
                    "signature"
                } else {
                    "data"
                };
                if let Some((state, _)) = carried_thinking(&block[field], field)? {
                    if field == "signature" && state["type"] != origin.state_type()
                        || field == "data" && origin != MessagesThinkingOrigin::Anthropic
                    {
                        return Err(bad("$.input", "foreign Messages thinking state"));
                    }
                    block[field] = state[field].clone();
                    continue;
                }
            }
            if block["type"] == "redacted_thinking" && origin != MessagesThinkingOrigin::Anthropic {
                return Err(bad("$.input", "foreign redacted thinking state"));
            }
            if block["type"] == "redacted_thinking" {
                block["data"] = redacted_data(&block["data"])?;
            }
            if block["type"] == "thinking"
                && let Some(signature) = block["signature"].as_str()
                && let Some(state) = thinking_state(signature)?
            {
                if state["type"] != origin.state_type() {
                    return Err(bad("$.input", "foreign signed reasoning state"));
                }
                block["signature"] = state["signature"].clone();
            }
        }
    }
    Ok(())
}
fn only_keys(value: &Value, path: &str, keys: &[&str]) -> Result<(), RouterError> {
    if let Some(key) = object(value, path)?
        .keys()
        .find(|key| !keys.contains(&key.as_str()))
    {
        return Err(bad(path, &format!("unsupported native field: {key}")));
    }
    Ok(())
}
/// A block's or tool's cache marker. Null asks for no cache.
pub(super) fn cache_marker(block: &Value) -> Option<&Value> {
    block
        .get("cache_control")
        .filter(|marker| !marker.is_null())
}
/// Keep the breakpoint of a block or tool whose canonical form has no field for one.
fn block_cache(block: &Value, item: &mut Value) -> Result<(), RouterError> {
    if let Some(marker) = cache_marker(block) {
        cache(block, &mut json!({}))?;
        item["extensions"][DIALECT]["cache_control"] = marker.clone();
    }
    Ok(())
}
fn cache(block: &Value, part: &mut Value) -> Result<(), RouterError> {
    if let Some(marker) = cache_marker(block) {
        if marker["type"] != "ephemeral"
            || marker
                .as_object()
                .is_none_or(|m| m.keys().any(|k| k != "type" && k != "ttl"))
            || marker.get("ttl").is_some_and(|v| v != "5m" && v != "1h")
        {
            return Err(bad("$.cache_control", "unsupported cache control"));
        }
        part["promptCacheBreakpoint"] = json!({"type":"prompt_cache_breakpoint"});
        fields(
            marker,
            &mut part["promptCacheBreakpoint"],
            &[("ttl", "ttl")],
        );
    }
    Ok(())
}
fn source(value: &Value) -> Result<Value, RouterError> {
    Ok(match value["type"].as_str() {
        Some("base64") => {
            json!({"type":"base64","mediaType":value["media_type"],"data":value["data"]})
        }
        Some("url") => json!({"type":"url","url":value["url"]}),
        Some("file") => json!({"type":"file_id","fileId":value["file_id"],"provider":"anthropic"}),
        Some("text") => {
            only_keys(value, "$.source", &["type", "data", "media_type"])?;
            if value["media_type"] != "text/plain" {
                return Err(bad(
                    "$.source.media_type",
                    "text documents require text/plain",
                ));
            }
            let text = value["data"]
                .as_str()
                .ok_or_else(|| bad("$.source.data", "expected text"))?;
            json!({"type":"base64","mediaType":"text/plain","data":base64::engine::general_purpose::STANDARD.encode(text)})
        }
        _ => return Err(bad("$.source", "unsupported Messages media source")),
    })
}
fn user_part(block: &Value) -> Result<Value, RouterError> {
    let allowed: &[&str] = match block["type"].as_str() {
        Some("text") => &["type", "text", "cache_control"],
        Some("image") => &["type", "source", "cache_control"],
        Some("document") => &[
            "type",
            "source",
            "title",
            "context",
            "citations",
            "cache_control",
        ],
        _ => &[],
    };
    only_keys(block, "$.messages.content", allowed)?;
    let mut part = match block["type"].as_str() {
        Some("text") => json!({"type":"input_text","text":block["text"]}),
        Some("image") => json!({"type":"input_image","source":source(&block["source"])?}),
        Some("document") => {
            let mut source = source(&block["source"])?;
            if matches!(source["type"].as_str(), Some("url" | "file_id")) {
                source["mediaType"] = json!("application/pdf");
            }
            let mut part = json!({"type":"input_file","source":source});
            fields(block, &mut part, &[("title", "filename")]);
            for key in ["context", "citations"] {
                if let Some(v) = block.get(key) {
                    part["extensions"][DIALECT][key] = v.clone();
                }
            }
            part
        }
        _ => return Err(bad("$.messages.content", "unsupported user content block")),
    };
    cache(block, &mut part)?;
    Ok(part)
}
fn user_parts(block: &Value) -> Result<Vec<Value>, RouterError> {
    if block["type"] != "document" || block["source"]["type"] != "content" {
        return Ok(vec![user_part(block)?]);
    }
    only_keys(
        block,
        "$.document",
        &[
            "type",
            "source",
            "title",
            "context",
            "citations",
            "cache_control",
        ],
    )?;
    only_keys(&block["source"], "$.document.source", &["type", "content"])?;
    let content = &block["source"]["content"];
    let children = if content.is_string() {
        vec![json!({"type":"text","text":content})]
    } else {
        content
            .as_array()
            .filter(|parts| !parts.is_empty())
            .cloned()
            .ok_or_else(|| {
                bad(
                    "$.document.source.content",
                    "expected string or nonempty content blocks",
                )
            })?
    };
    let mut parts = Vec::new();
    for (index, child) in children.iter().enumerate() {
        let mut part = match child["type"].as_str() {
            Some("text") => {
                only_keys(child, "$.document.source.content", &["type", "text"])?;
                let text = child["text"]
                    .as_str()
                    .ok_or_else(|| bad("$.document.source.content", "expected text"))?;
                let mut part = json!({"type":"input_file","source":{"type":"base64","mediaType":"text/plain","data":base64::engine::general_purpose::STANDARD.encode(text)}});
                if let Some(title) = block.get("title").filter(|value| !value.is_null()) {
                    part["filename"] = title.clone();
                }
                part
            }
            Some("image") => {
                only_keys(child, "$.document.source.content", &["type", "source"])?;
                json!({"type":"input_image","source":source(&child["source"])?})
            }
            _ => {
                return Err(bad(
                    "$.document.source.content",
                    "expected text or image block",
                ));
            }
        };
        let mut extension = json!({"contentSource":{"block":index,"blocks":children.len()}});
        if content.is_string() {
            extension["contentSource"]["text"] = json!(true);
        }
        if index == 0 {
            for key in ["title", "context", "citations"] {
                if let Some(value) = block.get(key).filter(|value| !value.is_null()) {
                    extension[key] = value.clone();
                }
            }
        }
        part["extensions"][DIALECT] = extension;
        if index + 1 == children.len() {
            cache(block, &mut part)?;
        }
        parts.push(part);
    }
    Ok(parts)
}
fn content_parts(value: &Value) -> Result<Value, RouterError> {
    if value.is_null() {
        return Ok(json!(""));
    }
    if value.is_string() {
        return Ok(value.clone());
    }
    let parts = value
        .as_array()
        .ok_or_else(|| bad("$.content", "expected text or blocks"))?;
    if parts.iter().all(|part| part["type"] == "text") {
        let mut text = String::new();
        let mut kept = Vec::new();
        for part in parts {
            kept.push(user_part(part)?);
            text.push_str(
                part["text"]
                    .as_str()
                    .ok_or_else(|| bad("$.text", "expected string"))?,
            );
        }
        let marked = kept
            .iter()
            .any(|part| part.get("promptCacheBreakpoint").is_some());
        return Ok(if marked { json!(kept) } else { json!(text) });
    }
    Ok(Value::Array(
        parts
            .iter()
            .map(user_parts)
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .flatten()
            .collect(),
    ))
}
fn add_messages(
    input: &mut Vec<Value>,
    role: &str,
    content: &Value,
    path: &str,
    ids: &tokedex_core::ir::CanonicalIdGenerator,
) -> Result<(), RouterError> {
    if content.is_string() {
        if role != "system" || content != "" {
            let mut item = json!({"type":"message","role":role,"content":content});
            if role == "assistant" {
                item["assistantMessageId"] = json!(ids.next("message"));
                item["content"] = json!([{"type":"output_text","text":content,"annotations":[]}]);
            }
            input.push(item);
        }
        return Ok(());
    }
    let blocks = content
        .as_array()
        .ok_or_else(|| bad("$.messages.content", "expected text or block array"))?;
    if role == "system" {
        for block in blocks {
            only_keys(block, "$.system", &["type", "text", "cache_control"])?;
            if block["type"] != "text" || !block["text"].is_string() {
                return Err(bad("$.system", "expected a text block"));
            }
            let part = user_part(block)?;
            let content = if part.get("promptCacheBreakpoint").is_some() {
                json!([part])
            } else {
                part["text"].clone()
            };
            input.push(json!({"type":"message","role":"system","content":content}));
        }
        return Ok(());
    }
    let paired;
    let blocks = if role == "assistant" {
        paired = crate::search_results::message_history(blocks)?;
        &paired
    } else {
        blocks
    };
    let has_search = blocks
        .iter()
        .any(|block| block["type"] == "web_search_call");
    let group = (role == "assistant").then(|| ids.next("message"));
    let mut user = Vec::new();
    for (index, block) in blocks.iter().enumerate() {
        if role == "assistant" {
            if block["type"] == "web_search_call" {
                let mut item = block.clone();
                for native in ["call", "result"] {
                    cache(&item["extensions"][DIALECT][native], &mut json!({}))?;
                }
                item["assistantMessageId"] = json!(group);
                item["idSource"] = json!("provider");
                input.push(item);
                continue;
            }
            let allowed: &[&str] = match block["type"].as_str() {
                Some("text") => &["type", "text", "citations", "cache_control"],
                Some("thinking") => &["type", "thinking", "signature"],
                Some("redacted_thinking") => &["type", "data"],
                Some("tool_use") => &[
                    "type",
                    "id",
                    "name",
                    "input",
                    "signature",
                    "cache_control",
                    "caller",
                    "toolset_name",
                ],
                Some("fallback") => &["type", "from", "to", "trigger"],
                _ => &[],
            };
            only_keys(block, "$.messages.content", allowed)?;
            let mut item = match block["type"].as_str() {
                Some("text") => {
                    let annotations = block["citations"].as_array().into_iter().flatten().map(|citation| {
                        if has_search && citation["type"] == "web_search_result_location" && citation["encrypted_index"].as_str().is_none_or(str::is_empty) {
                            crate::search_results::message_annotation(citation, &block["text"])
                        } else {
                            Ok(json!({"type":"provider_citation","dialect":DIALECT,"citation":citation}))
                        }
                    }).collect::<Result<Vec<_>,_>>()?;
                    json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":block["text"],"annotations":annotations}]})
                }
                Some("thinking") => {
                    let mut item = json!({"type":"reasoning","content":[{"type":"reasoning_text","text":block["thinking"]}],"summary":[]});
                    if let Some(signature) = block["signature"].as_str()
                        && let Some(state) = thinking_state(signature)?
                    {
                        item["providerState"] = json!([state]);
                    }
                    item
                }
                Some("redacted_thinking") => {
                    json!({"type":"reasoning","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":redacted_data(&block["data"])?}]})
                }
                Some("tool_use") => {
                    super::messages_policy::validate_tool_use_metadata(
                        block,
                        &format!("{path}[{index}]"),
                    )?;
                    let mut item = json!({"type":"function_call","callId":block["id"],"callIdSource":"provider","name":block["name"],"arguments":serde_json::to_string(block.get("input").unwrap_or(&json!({}))).unwrap()});
                    if let Some(signature) = block["signature"].as_str().filter(|s| !s.is_empty()) {
                        item["providerState"] = json!([{"type":"google.thought_signature","signature":signature,"encoding":"base64"}]);
                    }
                    item
                }
                Some("fallback") => {
                    for key in ["from", "to"] {
                        only_keys(&block[key], "$.messages.content.fallback", &["model"])?;
                        if block[key]["model"].as_str().is_none_or(|v| v.is_empty()) {
                            return Err(bad(
                                "$.messages.content.fallback",
                                "model identity is required",
                            ));
                        }
                    }
                    if let Some(trigger) = block.get("trigger").filter(|v| !v.is_null()) {
                        object(trigger, "$.messages.content.fallback.trigger")?;
                    }
                    json!({"type":"opaque","dialect":DIALECT,"nativeType":"fallback","data":block})
                }
                _ => return Err(bad("$.messages.content", "unsupported assistant block")),
            };
            if item["type"] == "reasoning" {
                let field = if block["type"] == "thinking" {
                    "signature"
                } else {
                    "data"
                };
                if let Some((state, origin)) = carried_thinking(&block[field], field)? {
                    item["providerState"] = json!([state]);
                    item["extensions"][ORIGIN] = origin;
                }
            }
            block_cache(block, &mut item)?;
            item["id"] = json!(ids.next("item"));
            item["idSource"] = json!("router");
            item["assistantMessageId"] = json!(group);
            input.push(item);
        } else if role == "user" && block["type"] == "tool_result" {
            only_keys(
                block,
                "$.messages.content",
                &[
                    "type",
                    "tool_use_id",
                    "content",
                    "is_error",
                    "cache_control",
                ],
            )?;
            if !user.is_empty() {
                input.push(
                    json!({"type":"message","role":role,"content":std::mem::take(&mut user)}),
                );
            }
            let mut item = json!({"type":"function_call_output","callId":block["tool_use_id"],"output":content_parts(&block["content"])?});
            fields(block, &mut item, &[("is_error", "isError")]);
            cache(block, &mut item)?;
            input.push(item);
        } else {
            user.extend(user_parts(block)?);
        }
    }
    if !user.is_empty() {
        input.push(json!({"type":"message","role":role,"content":user}));
    }
    Ok(())
}
pub(super) fn require_thinking_display_beta(
    body: &Value,
    betas: &[&str],
) -> Result<(), RouterError> {
    if body["thinking"]["display"] == "updates"
        && !betas.contains(&"thinking-display-updates-2026-08-18")
    {
        return Err(bad(
            "$.thinking.display",
            "updates requires anthropic-beta: thinking-display-updates-2026-08-18",
        ));
    }
    Ok(())
}

/// Decode native Messages directly, retaining ordered thinking, text, and tool blocks.
pub fn decode_messages_request(value: &Value) -> Result<CanonicalResponseRequest, RouterError> {
    if super::messages_policy::protected_controls(value) {
        return Err(bad(
            "$",
            "native Messages policy requires a preserved request snapshot",
        ));
    }
    require_thinking_display_beta(value, &[])?;
    decode_native_messages(value)
}
pub(super) fn decode_native_messages(
    value: &Value,
) -> Result<CanonicalResponseRequest, RouterError> {
    decode_native_messages_with_references(value, &[])
}
fn decode_native_messages_with_references(
    value: &Value,
    references: &[tokedex_core::ir::SensitiveReference],
) -> Result<CanonicalResponseRequest, RouterError> {
    object(value, "$")?;
    super::web_search::validate_search(value, DIALECT)?;
    super::messages_policy::validate_controls(value)?;
    // The snapshot keeps the body as sent.
    let asked = super::messages_policy::asked(value);
    let value = asked.as_ref();
    let ids = tokedex_core::ir::create_canonical_id_generator();
    let mut input = Vec::new();
    if let Some(system) = value.get("system").filter(|s| !s.is_null()) {
        add_messages(&mut input, "system", system, "$.system", &ids)?;
    }
    let messages = value["messages"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| bad("$.messages", "expected a nonempty message array"))?;
    for (index, message) in messages.iter().enumerate() {
        only_keys(message, "$.messages", &["role", "content", "output_config"])?;
        super::messages_policy::validate_message_effort(message)?;
        let role = message["role"]
            .as_str()
            .filter(|v| matches!(*v, "user" | "assistant" | "system"))
            .ok_or_else(|| bad("$.messages.role", "unsupported role"))?;
        add_messages(
            &mut input,
            role,
            &message["content"],
            &format!("$.messages[{index}].content"),
            &ids,
        )?;
    }
    let mut request = json!({"model":value["model"],"input":input,"store":false});
    fields(
        value,
        &mut request,
        &[
            ("temperature", "temperature"),
            ("top_p", "topP"),
            ("max_tokens", "maxOutputTokens"),
            ("stop_sequences", "stop"),
            ("metadata", "metadata"),
            ("stream", "stream"),
        ],
    );
    if let Some(tools) = value.get("tools") {
        let tools = tools
            .as_array()
            .ok_or_else(|| bad("$.tools", "expected tool array"))?;
        let mut converted = Vec::new();
        for tool in tools {
            if tool["type"]
                .as_str()
                .is_some_and(|s| s.starts_with("web_search_"))
            {
                if tool.get("max_uses").is_some_and(|v| {
                    !v.as_u64()
                        .is_some_and(|n| (1..=9007199254740991).contains(&n))
                }) || tool.get("allowed_domains").is_some()
                    && tool.get("blocked_domains").is_some()
                    || ["allowed_domains", "blocked_domains"].iter().any(|key| {
                        tool.get(key).is_some_and(|a| {
                            a.as_array().is_none_or(|v| {
                                v.is_empty()
                                    || v.iter().any(|d| {
                                        d.as_str().is_none_or(|s| {
                                            s.is_empty() || s.contains(char::is_whitespace)
                                        })
                                    })
                            })
                        })
                    })
                {
                    return Err(bad("$.tools", "invalid search controls"));
                }
                let mut search = json!({"type":"web_search"});
                for k in ["max_uses", "allowed_domains", "blocked_domains"] {
                    if let Some(v) = tool.get(k) {
                        search["extensions"][DIALECT][k] = v.clone();
                    }
                }
                block_cache(tool, &mut search)?;
                converted.push(search);
                continue;
            }
            only_keys(
                tool,
                "$.tools",
                &[
                    "name",
                    "input_schema",
                    "description",
                    "strict",
                    "cache_control",
                    "eager_input_streaming",
                    "defer_loading",
                ],
            )?;
            for key in ["eager_input_streaming", "defer_loading"] {
                if tool.get(key).is_some_and(|value| !value.is_boolean()) {
                    return Err(bad(&format!("$.tools.{key}"), "expected a boolean"));
                }
            }
            if tool["input_schema"]["type"] != "object" {
                return Err(bad("$.tools.input_schema", "expected object schema"));
            }
            let mut mapped =
                json!({"type":"function","name":tool["name"],"parameters":tool["input_schema"]});
            fields(
                tool,
                &mut mapped,
                &[("description", "description"), ("strict", "strict")],
            );
            cache(tool, &mut mapped)?;
            if tool["eager_input_streaming"] == true {
                mapped["extensions"][DIALECT]["eager_input_streaming"] = json!(true);
            }
            if let Some(deferred) = tool.get("defer_loading") {
                mapped["extensions"][DIALECT]["defer_loading"] = deferred.clone();
            }
            converted.push(mapped);
        }
        if !converted.is_empty() {
            request["tools"] = json!(converted);
        }
    }
    if let Some(choice) = value.get("tool_choice") {
        only_keys(
            choice,
            "$.tool_choice",
            if choice["type"] == "tool" {
                &["type", "name", "disable_parallel_tool_use"]
            } else {
                &["type", "disable_parallel_tool_use"]
            },
        )?;
        request["toolChoice"] = match choice["type"].as_str() {
            Some("auto") => json!("auto"),
            Some("none") => json!("none"),
            Some("any") => json!("required"),
            Some("tool")
                if choice["name"] == "web_search"
                    && request["tools"].as_array().is_some_and(|tools| {
                        tools.iter().any(|tool| tool["type"] == "web_search")
                    }) =>
            {
                json!({"type":"web_search"})
            }
            Some("tool") => json!({"type":"function","name":choice["name"]}),
            _ => return Err(bad("$.tool_choice", "unsupported tool choice")),
        };
        if let Some(disable) = choice.get("disable_parallel_tool_use") {
            request["parallelToolCalls"] = json!(
                !disable
                    .as_bool()
                    .ok_or_else(|| bad("$.disable_parallel_tool_use", "expected boolean"))?
            );
        }
    }
    if let Some(config) = value.get("output_config") {
        if let Some(effort) = config.get("effort") {
            request["reasoning"]["effort"] = effort.clone();
        }
        if let Some(format) = config.get("format") {
            request["text"]["format"] =
                json!({"type":"json_schema","name":"response","schema":format["schema"]});
        }
        if object(config, "$.output_config")?
            .keys()
            .any(|k| k != "effort" && k != "format")
        {
            return Err(bad("$.output_config", "unsupported output configuration"));
        }
    }
    if let Some(thinking) = value.get("thinking") {
        if object(thinking, "$.thinking")?
            .keys()
            .any(|k| k != "type" && k != "budget_tokens" && k != "display")
        {
            return Err(bad("$.thinking", "unsupported thinking field"));
        }
        // Output effort governs text and tools whether or not the model thinks.
        if matches!(thinking["type"].as_str(), Some("disabled" | "enabled"))
            && let Some(effort) = request["reasoning"].get("effort").cloned()
        {
            request["providerOptions"]["anthropic"]["outputConfig"]["effort"] = effort;
        }
        match thinking["type"].as_str() {
            Some("disabled") => request["reasoning"] = json!({"effort":"none"}),
            Some("adaptive") => request["reasoning"]["mode"] = json!("adaptive"),
            Some("enabled") => {
                request["reasoning"] =
                    json!({"mode":"manual","budgetTokens":thinking["budget_tokens"]});
            }
            _ => return Err(bad("$.thinking.type", "unsupported thinking mode")),
        }
        if thinking["type"] != "enabled" && thinking.get("budget_tokens").is_some() {
            return Err(bad(
                "$.thinking.budget_tokens",
                "budget requires enabled thinking",
            ));
        }
        if thinking["display"] == "updates" {
            if thinking["type"] == "disabled" {
                return Err(bad(
                    "$.thinking.display",
                    "updates requires adaptive or enabled thinking",
                ));
            }
            // The native snapshot alone carries progress updates; the canonical
            // request keeps the caller's choice to hide reasoning text.
            request["reasoning"]["display"] = json!("omitted");
        } else {
            fields(
                thinking,
                &mut request["reasoning"],
                &[("display", "display")],
            );
        }
    }
    if let Some(context) = value.get("context_management") {
        request["contextManagement"] = context["edits"].clone();
    }
    if let Some(servers) = value.get("mcp_servers") {
        let servers = servers
            .as_array()
            .ok_or_else(|| bad("$.mcp_servers", "expected an array"))?;
        let mut canonical = Vec::new();
        for server in servers {
            only_keys(
                server,
                "$.mcp_servers",
                &[
                    "type",
                    "name",
                    "url",
                    "authorization_token",
                    "tool_configuration",
                ],
            )?;
            if server["type"] != "url" || !server["name"].is_string() || !server["url"].is_string()
            {
                return Err(bad(
                    "$.mcp_servers",
                    "expected URL server type, name and url",
                ));
            }
            let mut converted = json!({"type":"url", "name":server["name"], "url":server["url"]});
            if let Some(token) = server.get("authorization_token") {
                if !references
                    .iter()
                    .any(|reference| serde_json::to_value(reference).ok().as_ref() == Some(token))
                {
                    return Err(bad(
                        "$.mcp_servers.authorization_token",
                        "expected an invocation-scoped native string",
                    ));
                }
                converted["authorizationToken"] = token.clone();
            }
            if let Some(configuration) = server.get("tool_configuration") {
                if !configuration.is_null() && !configuration.is_object() {
                    return Err(bad(
                        "$.mcp_servers.tool_configuration",
                        "expected an object",
                    ));
                }
                converted["toolConfiguration"] = crate::canonical::camel(configuration);
            }
            canonical.push(converted);
        }
        if value["stream"] == true && !canonical.is_empty() {
            return Err(bad(
                "$.mcp_servers",
                "MCP connector streaming is unsupported",
            ));
        }
        request["providerOptions"]["anthropic"]["mcpServers"] = json!(canonical);
    }
    for (key, v) in object(value, "$")? {
        if !CANONICAL_REQUEST_KEYS.contains(&key.as_str())
            && !matches!(
                key.as_str(),
                "fallbacks" | "fallback_credit_token" | "mcp_servers"
            )
        {
            request["extensions"][DIALECT][key] = v.clone();
        }
    }
    typed_request(request)
}
fn usage(value: &Value, output: bool) -> Result<Value, RouterError> {
    let cached = value["inputTokensDetails"]["cachedTokens"]
        .as_u64()
        .unwrap_or(0);
    let written = value["inputTokensDetails"]["cacheWriteTokens"]
        .as_u64()
        .unwrap_or(0);
    let input = value["inputTokens"]
        .as_u64()
        .unwrap_or(0)
        .checked_sub(cached + written)
        .ok_or_else(|| bad("$.usage", "cache tokens exceed inclusive input"))?;
    let mut result = json!({"input_tokens":input,"output_tokens":if output{value["outputTokens"].as_u64().unwrap_or(0)}else{0}});
    fields(
        &value["inputTokensDetails"],
        &mut result,
        &[
            ("cachedTokens", "cache_read_input_tokens"),
            ("cacheWriteTokens", "cache_creation_input_tokens"),
        ],
    );
    if output && let Some(thinking) = value["outputTokensDetails"].get("reasoningTokens") {
        result["output_tokens_details"] = json!({"thinking_tokens":thinking});
    }
    Ok(result)
}
fn assert_call_metadata(item: &Value) -> Result<(), RouterError> {
    if item.get("namespace").is_some() || names_caller(item) {
        return Err(bad("$.output", "function metadata has no Messages carrier"));
    }
    Ok(())
}
/// Reconstruct native Anthropic blocks for checking selected-attempt projection and custody.
pub fn messages_native_blocks(response: &CanonicalResponse) -> Result<Vec<Value>, RouterError> {
    let value = serial(response)?;
    let content = blocks(&value["output"])?;
    let mut body = json!({"messages":[{"role":"assistant","content":content}]});
    restore_thinking_signatures(&mut body, MessagesThinkingOrigin::Anthropic)?;
    Ok(body["messages"][0]["content"]
        .as_array()
        .cloned()
        .unwrap_or_default())
}
fn response_usage(response: &Value, output: bool, stage: &str) -> Result<Value, RouterError> {
    let mut value = usage(&response["usage"], output)?;
    if let Some(beta) = response["extensions"][DIALECT]["usage"][stage].as_object() {
        value
            .as_object_mut()
            .unwrap()
            .extend(beta.iter().map(|(key, value)| (key.clone(), value.clone())));
    }
    Ok(value)
}
fn blocks(value: &Value) -> Result<Vec<Value>, RouterError> {
    let mut blocks = Vec::new();
    let mut group = None;
    for item in value.as_array().into_iter().flatten() {
        if let Some(id) = item["assistantMessageId"].as_str() {
            if group.is_some_and(|g| g != id) {
                return Err(bad(
                    "$.output",
                    "multiple assistant turns have no Messages carrier",
                ));
            }
            group = Some(id);
        }
        match item["type"].as_str() {
            Some("web_search_call") => blocks.extend(crate::search_results::blocks(item)?),
            Some("message") => {
                if let Some(text) = item["content"].as_str() {
                    blocks.push(json!({"type":"text","text":text}));
                } else {
                    for part in item["content"].as_array().into_iter().flatten() {
                        // Messages cannot ask for logprobs, so any the provider sent go unanswered.
                        if part["type"] != "output_text" {
                            return Err(bad("$.output.content", "non-native Messages content"));
                        }
                        let mut block = json!({"type":"text","text":part["text"]});
                        let mut citations = Vec::new();
                        for annotation in part["annotations"].as_array().into_iter().flatten() {
                            if annotation["type"] == "url_citation" {
                                citations.push(crate::search_results::location(annotation)?);
                                continue;
                            }
                            if annotation["type"] != "provider_citation"
                                || annotation["dialect"] != DIALECT
                            {
                                return Err(bad(
                                    "$.annotations",
                                    "foreign citation has no Messages carrier",
                                ));
                            }
                            citations.push(annotation["citation"].clone());
                        }
                        if !citations.is_empty() {
                            block["citations"] = json!(citations);
                        }
                        blocks.push(block);
                    }
                }
            }
            Some("reasoning") => {
                let state = &item["providerState"][0];
                if state["type"] == "anthropic.redacted_thinking" {
                    blocks.push(json!({"type":"redacted_thinking","data":labelled(&item["extensions"][ORIGIN],state,"data")}));
                    continue;
                }
                if !state.is_null()
                    && !matches!(
                        state["type"].as_str(),
                        Some("anthropic.thinking" | "minimax.thinking")
                    )
                {
                    return Err(bad(
                        "$.providerState",
                        "foreign reasoning state has no Messages carrier",
                    ));
                }
                let parts =
                    if item["content"].as_array().is_none_or(Vec::is_empty) && state.is_null() {
                        &item["summary"]
                    } else {
                        &item["content"]
                    };
                let text = parts
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<String>();
                if text.is_empty() && state.is_null() {
                    continue;
                }
                let mut block = json!({"type":"thinking","thinking":text});
                if state.get("signature").is_some() {
                    block["signature"] =
                        json!(thinking_signature(state, &item["extensions"][ORIGIN])?);
                }
                blocks.push(block);
            }
            Some("function_call") => {
                assert_call_metadata(item)?;
                let args = item["arguments"].as_str().unwrap_or("");
                let input = if args.is_empty() {
                    json!({})
                } else {
                    serde_json::from_str(args)
                        .map_err(|_| bad("$.arguments", "malformed function arguments"))?
                };
                object(&input, "$.arguments")?;
                let mut block = json!({"type":"tool_use","id":item["callId"],"name":item["name"],"input":input});
                for state in item["providerState"].as_array().into_iter().flatten() {
                    if state["type"] != "google.thought_signature" {
                        return Err(bad("$.providerState", "foreign function signature"));
                    }
                    block["signature"] = state["signature"].clone();
                }
                blocks.push(block);
            }
            Some("opaque")
                if item["dialect"] == "anthropic.messages" && item["nativeType"] == "fallback" =>
            {
                super::validate_messages_fallback_block(&item["data"])?;
                blocks.push(item["data"].clone());
            }
            _ => {
                return Err(bad(
                    "$.output",
                    "output item has no public Messages carrier",
                ));
            }
        }
    }
    Ok(blocks)
}
/// The details of a refusal, or those of a reason nobody has named as they were sent.
fn stop_details(value: &Value) -> Option<Value> {
    let termination = &value["termination"];
    let details = termination.get("details")?;
    if termination["nativeReason"] == "refusal" {
        Some(crate::canonical::snake(details))
    } else {
        // A native reason is still here only when the provider speaks Messages too.
        (termination["reason"] == "unknown" && termination["nativeReason"].is_string())
            .then(|| details.clone())
    }
}
fn terminal(value: &Value) -> Result<Value, RouterError> {
    let reason = named_reason(value);
    let native = value["termination"]["nativeReason"].as_str();
    let sequence = value["termination"]
        .get("stopSequence")
        .or_else(|| value.pointer("/extensions/anthropic.messages/stopSequence"))
        .filter(|v| !v.is_null());
    let stop = match native {
        Some(native) => Some(native),
        None => match reason {
            Some("stop") => Some("end_turn"),
            Some("length") => Some("max_tokens"),
            Some("tool_calls") => Some("tool_use"),
            Some("content_filter") => Some("refusal"),
            _ => None,
        },
    };
    if sequence.is_some() && value["termination"]["reason"] != "stop" {
        return Err(bad("$.termination", "incoherent stop sequence"));
    }
    if native == Some("stop_sequence") && sequence.is_none() {
        return Err(bad("$.termination", "stop_sequence requires its sequence"));
    }
    let mut terminal = json!({"stop_reason":if sequence.is_some(){Some("stop_sequence")}else{stop},"stop_sequence":sequence});
    if let Some(details) = stop_details(value) {
        terminal["stop_details"] = details;
    }
    Ok(terminal)
}
/// Encode an ordered canonical result in the native Messages response grammar.
pub fn encode_messages_response(
    response: &CanonicalResponse,
    model: &str,
) -> Result<MessagesResponse, RouterError> {
    let value = serial(response)?;
    let terminal = terminal(&value)?;
    let mut out = json!({"id":format!("msg_{}", uuid::Uuid::new_v4()),"type":"message","role":"assistant","model":model,"content":blocks(&value["output"] )?,"stop_reason":terminal["stop_reason"],"stop_sequence":terminal["stop_sequence"],"usage":response_usage(&value,true,"effective")?});
    if let Some(details) = stop_details(&value) {
        out["stop_details"] = details;
    }
    decode(out)
}

/// Stateful projection from ordered canonical events into native Messages events.
pub struct MessagesProjector {
    model: String,
    started: bool,
    terminal: bool,
    next: u64,
    blocks: BTreeMap<String, (u64, String, String)>,
    pending: BTreeMap<String, Value>,
    origins: BTreeMap<String, Value>,
}
impl MessagesProjector {
    /// Create a new projector for one operation.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            started: false,
            terminal: false,
            next: 0,
            blocks: BTreeMap::new(),
            pending: BTreeMap::new(),
            origins: BTreeMap::new(),
        }
    }
    fn open(&mut self, key: String, block: Value, out: &mut Vec<Value>) -> Result<(), RouterError> {
        if self.blocks.contains_key(&key) {
            return Err(bad("$.stream", "duplicate Messages content block"));
        }
        let index = self.next;
        self.next += 1;
        self.blocks.insert(
            key,
            (
                index,
                block["type"].as_str().unwrap_or("").into(),
                String::new(),
            ),
        );
        out.push(json!({"type":"content_block_start","index":index,"content_block":block}));
        Ok(())
    }
    fn close(&mut self, key: &str, out: &mut Vec<Value>) {
        if let Some((index, _, _)) = self.blocks.remove(key) {
            out.push(json!({"type":"content_block_stop","index":index}));
        }
    }
    /// Project one canonical event, retaining content order and native block coordinates.
    pub fn project(
        &mut self,
        event: &CanonicalStreamEvent,
    ) -> Result<Vec<MessagesEvent>, RouterError> {
        let value = serial(event)?;
        let kind = value["type"].as_str().unwrap_or("");
        let id = value["itemId"].as_str().unwrap_or("");
        let key = format!("item:{id}");
        let part_key = format!("part:{id}:{}", value["contentIndex"].as_u64().unwrap_or(0));
        let mut out = Vec::new();
        if self.terminal {
            return Err(bad("$.stream", "event after terminal"));
        }
        if kind == "response.created" {
            if self.started {
                return Err(bad("$.stream", "duplicate response.created"));
            }
            self.started = true;
            let response = &value["response"];
            out.push(json!({"type":"message_start","message":{"id":response["id"],"type":"message","role":"assistant","model":self.model,"content":[],"stop_reason":null,"stop_sequence":null,"usage":response_usage(response,false,"message_start")?}}));
        } else {
            if !self.started {
                return Err(bad("$.stream", "event before response.created"));
            }
            if crate::search_results::pending_search_event(&value) {
                return Ok(vec![]);
            }
            match kind {
                "response.output_item.added" => {
                    let item = &value["item"];
                    let key = format!("item:{}", item["id"].as_str().unwrap_or(""));
                    match item["type"].as_str() {
                        Some("function_call") => {
                            assert_call_metadata(item)?;
                            self.open(key, json!({"type":"tool_use","id":item["callId"],"name":item["name"],"input":{}}), &mut out)?;
                        }
                        Some("reasoning") => {
                            self.origins
                                .insert(key.clone(), item["extensions"][ORIGIN].clone());
                            if let Some(state) = item["providerState"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .find(|state| state["type"] == "anthropic.redacted_thinking")
                            {
                                self.open(key,json!({"type":"redacted_thinking","data":labelled(&item["extensions"][ORIGIN],state,"data")}),&mut out)?;
                            } else {
                                self.pending.insert(key, item.clone());
                            }
                        }
                        Some("message" | "web_search_call") => {}
                        Some("opaque")
                            if item["dialect"] == "anthropic.messages"
                                && item["nativeType"] == "fallback" =>
                        {
                            super::validate_messages_fallback_block(&item["data"])?;
                            self.open(key, item["data"].clone(), &mut out)?;
                        }
                        _ => {
                            return Err(bad(
                                "$.stream.item",
                                "item has no Messages stream carrier",
                            ));
                        }
                    }
                }
                "response.content_part.added" => {
                    refuse_media(&value["part"])?;
                    if value["part"]["type"] == "output_text" {
                        self.open(
                            part_key.clone(),
                            json!({"type":"text","text":"","citations":[]}),
                            &mut out,
                        )?;
                    }
                }
                "response.output_text.delta"
                | "response.reasoning_text.delta"
                | "response.reasoning_summary_text.delta"
                | "response.function_call_arguments.delta" => {
                    let reasoning = kind.contains("reasoning");
                    let block_key = if kind == "response.output_text.delta" {
                        &part_key
                    } else {
                        &key
                    };
                    if reasoning && self.pending.contains_key(block_key) {
                        // An empty delta carries nothing to open a thinking block for.
                        if value["delta"] == "" {
                            return Ok(Vec::new());
                        }
                        self.pending.remove(block_key);
                        self.open(
                            block_key.clone(),
                            json!({"type":"thinking","thinking":"","signature":""}),
                            &mut out,
                        )?;
                    }
                    let block = self
                        .blocks
                        .get_mut(block_key)
                        .ok_or_else(|| bad("$.stream", "delta for inactive Messages block"))?;
                    let delta = value["delta"]
                        .as_str()
                        .ok_or_else(|| bad("$.delta", "expected text"))?;
                    block.2.push_str(delta);
                    let (tag, field) = if reasoning {
                        ("thinking_delta", "thinking")
                    } else if kind.contains("function_call") {
                        ("input_json_delta", "partial_json")
                    } else {
                        ("text_delta", "text")
                    };
                    out.push(json!({"type":"content_block_delta","index":block.0,"delta":{"type":tag,field:delta}}));
                }
                "response.provider_replay_state.added" => {
                    let state = &value["state"];
                    if state["type"] == "google.thought_signature"
                        && value.get("contentIndex").is_some()
                    {
                        return Ok(Vec::new());
                    }
                    if state["type"] == "anthropic.redacted_thinking" {
                        self.pending.remove(&key);
                        self.open(
                            key.clone(),
                            json!({"type":"redacted_thinking","data":labelled(self.origins.get(&key).unwrap_or(&Value::Null),state,"data")}),
                            &mut out,
                        )?;
                    } else if matches!(
                        state["type"].as_str(),
                        Some(
                            "anthropic.thinking" | "minimax.thinking" | "google.thought_signature"
                        )
                    ) {
                        if self.pending.remove(&key).is_some() {
                            self.open(
                                key.clone(),
                                json!({"type":"thinking","thinking":"","signature":""}),
                                &mut out,
                            )?;
                        }
                        let block = self
                            .blocks
                            .get(&key)
                            .ok_or_else(|| bad("$.stream", "signature for inactive block"))?;
                        let signature = if state["type"] == "google.thought_signature" {
                            state["signature"].as_str().unwrap_or("").to_owned()
                        } else {
                            thinking_signature(
                                state,
                                self.origins.get(&key).unwrap_or(&Value::Null),
                            )?
                        };
                        out.push(json!({"type":"content_block_delta","index":block.0,"delta":{"type":"signature_delta","signature":signature}}));
                    } else {
                        return Err(bad("$.stream.state", "foreign replay state"));
                    }
                }
                "response.output_text.annotation.added" => {
                    let annotation = &value["annotation"];
                    let citation = if annotation["type"] == "url_citation" {
                        crate::search_results::location(annotation)?
                    } else if annotation["type"] == "provider_citation"
                        && annotation["dialect"] == DIALECT
                    {
                        annotation["citation"].clone()
                    } else {
                        return Err(bad("$.annotation", "foreign citation"));
                    };
                    let block = self
                        .blocks
                        .get(&part_key)
                        .ok_or_else(|| bad("$.stream", "citation for inactive block"))?;
                    out.push(json!({"type":"content_block_delta","index":block.0,"delta":{"type":"citations_delta","citation":citation}}));
                }
                "response.content_part.done" => {
                    refuse_media(&value["part"])?;
                    if value["part"]["type"] == "output_text" {
                        self.close(&part_key, &mut out);
                    }
                }
                "response.output_item.done" => {
                    let item = &value["item"];
                    let key = format!("item:{}", item["id"].as_str().unwrap_or(""));
                    if item["type"] == "web_search_call" {
                        for block in crate::search_results::blocks(item)? {
                            self.open(key.clone(), block, &mut out)?;
                            self.close(&key, &mut out);
                        }
                    }
                    self.pending.remove(&key);
                    self.close(&key, &mut out);
                }
                "response.completed" | "response.incomplete" => {
                    let response = &value["response"];
                    if ended_unsuccessfully(kind, response) {
                        self.terminal = true;
                        return Err(projection_error(
                            "$.stream",
                            "unsuccessful Messages response",
                        ));
                    }
                    let terminal = terminal(response)?;
                    // Anthropic sent an interrupted call without a stop, so the caller gets none.
                    let interrupted = self.blocks.len() == 1
                        && self.blocks.values().all(|(_, kind, _)| kind == "tool_use")
                        && response["termination"]["nativeReason"]
                            .as_str()
                            .is_some_and(tokedex_core::schema_failure::can_leave_call_open);
                    if !self.blocks.is_empty() && !interrupted {
                        return Err(bad("$.stream", "terminal with active content blocks"));
                    }
                    out.push(json!({"type":"message_delta","delta":terminal,"usage":response_usage(response,true,"message_delta")?}));
                    out.push(json!({"type":"message_stop"}));
                    self.terminal = true;
                }
                "response.failed" | "error" => {
                    self.terminal = true;
                    return Err(projection_error(
                        "$.stream",
                        "unsuccessful Messages response",
                    ));
                }
                "response.in_progress"
                | "response.output_text.done"
                | "response.reasoning_text.done"
                | "response.reasoning_summary_text.done"
                | "response.reasoning_summary_part.added"
                | "response.reasoning_summary_part.done"
                | "response.function_call_arguments.done" => {}
                "opaque" => leave_out_event(&value)?,
                _ => return Err(bad("$.stream", "event has no Messages carrier")),
            }
        }
        out.into_iter().map(decode).collect()
    }
}

/// Invocation-local, validated native Messages syntax retained beside its canonical meaning.
/// The private snapshot prevents an unrelated or mutated body from bypassing admission.
#[derive(Clone)]
pub struct MessagesRequestSnapshot {
    pub(super) body: Value,
    pub(super) request: CanonicalResponseRequest,
    output: std::sync::Arc<std::sync::Mutex<NativePolicyOutput>>,
}
#[derive(Default)]
struct NativePolicyOutput {
    active: bool,
    response: Option<Value>,
    frames: Vec<Value>,
}
impl std::fmt::Debug for MessagesRequestSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("MessagesRequestSnapshot")
            .field("request", &self.request)
            .finish_non_exhaustive()
    }
}
impl MessagesRequestSnapshot {
    /// Validate native syntax and retain its exact representation for same-dialect dispatch.
    pub fn decode(body: &Value) -> Result<Self, RouterError> {
        require_thinking_display_beta(body, &[])?;
        Ok(Self {
            body: body.clone(),
            request: decode_native_messages(body)?,
            output: Default::default(),
        })
    }
    /// Validate supported public Messages header controls without forwarding arbitrary headers.
    pub fn decode_with_headers(
        body: &Value,
        headers: &BTreeMap<String, String>,
    ) -> Result<Self, RouterError> {
        Self::decode_with_references(body, headers, &[])
    }
    /// Validate a native request with credentials replaced by operation-issued capabilities.
    pub fn decode_with_references(
        body: &Value,
        headers: &BTreeMap<String, String>,
        references: &[tokedex_core::ir::SensitiveReference],
    ) -> Result<Self, RouterError> {
        let mut snapshot = Self {
            body: body.clone(),
            request: decode_native_messages_with_references(body, references)?,
            output: Default::default(),
        };
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("anthropic-version") && value != "2023-06-01" {
                return Err(bad(
                    "$.headers.anthropic-version",
                    "unsupported anthropic-version",
                ));
            }
            if name.eq_ignore_ascii_case("anthropic-beta") {
                let betas = value.split(',').map(str::trim).collect::<Vec<_>>();
                if betas.len() > 16
                    || betas.iter().any(|beta| {
                        beta.is_empty()
                            || beta.len() > 64
                            || !beta.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
                            })
                    })
                {
                    return Err(bad(
                        "$.headers.anthropic-beta",
                        "expected bounded header tokens",
                    ));
                }
                let mut request = serial(&snapshot.request)?;
                request["providerOptions"]["anthropic"]["betas"] = json!(betas);
                snapshot.request = typed_request(request)?;
            }
        }
        snapshot.validate_policy_headers()?;
        Ok(snapshot)
    }
    /// Admit the top-level Messages fields that the gateway can translate across dialects.
    pub fn assert_cross_dialect_controls(&self) -> Result<(), RouterError> {
        only_keys(
            &super::messages_policy::asked(&self.body),
            "$",
            CANONICAL_REQUEST_KEYS,
        )?;
        let issues: Vec<_> = self.body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter(|(_, tool)| tool["eager_input_streaming"] == true)
            .map(|(index, _)| {
                tokedex_core::ir::unsupported(
                    &format!("$.tools[{index}].eager_input_streaming"),
                    "Anthropic eager input streaming on a cross-dialect Group",
                    None,
                )
            })
            .collect();
        if !issues.is_empty() {
            use tokedex_core::errors::{
                FidelityError, FidelityPhase, mark_candidate_local_refusal,
            };
            return Err(mark_candidate_local_refusal(FidelityError::new(
                issues,
                FidelityPhase::Request,
            ))
            .into());
        }
        Ok(())
    }

    /// Admit text and function content plus typed reasoning controls on an operator server.
    pub fn assert_text_tools(&self) -> Result<(), RouterError> {
        if self
            .request
            .provider_options
            .as_ref()
            .and_then(|options| options.get("anthropic"))
            .and_then(|options| options.get("betas"))
            .is_some()
        {
            return Err(bad(
                "$.headers.anthropic-beta",
                "custom Messages endpoints do not install beta headers",
            ));
        }
        only_keys(
            &self.body,
            "$",
            &[
                "model",
                "system",
                "messages",
                "temperature",
                "top_p",
                "max_tokens",
                "stream",
                "stop_sequences",
                "tools",
                "tool_choice",
                "metadata",
                "thinking",
                "output_config",
            ],
        )?;
        if let Some(output) = self.body.get("output_config") {
            only_keys(output, "$.output_config", &["effort"])?;
            if let Some(effort) = output.get("effort") {
                serde_json::from_value::<super::MessagesEffort>(effort.clone())
                    .map_err(|_| bad("$.output_config.effort", "expected a Messages effort"))?;
            }
        }
        fn content(value: &Value) -> Result<(), RouterError> {
            if value.is_string() || value.is_null() {
                return Ok(());
            }
            for block in value
                .as_array()
                .ok_or_else(|| bad("$.content", "expected text or text/function blocks"))?
            {
                match block["type"].as_str() {
                    Some("text") => only_keys(block, "$.content", &["type", "text"])?,
                    Some("tool_use") => {
                        only_keys(block, "$.content", &["type", "id", "name", "input"])?
                    }
                    Some("tool_result") => {
                        only_keys(
                            block,
                            "$.content",
                            &["type", "tool_use_id", "content", "is_error"],
                        )?;
                        content(&block["content"])?;
                    }
                    _ => return Err(bad("$.content", "only text/function blocks are installed")),
                }
            }
            Ok(())
        }
        content(&self.body["system"])?;
        for message in self.body["messages"].as_array().into_iter().flatten() {
            only_keys(message, "$.messages", &["role", "content"])?;
            content(&message["content"])?;
        }
        for tool in self.body["tools"].as_array().into_iter().flatten() {
            only_keys(
                tool,
                "$.tools",
                &["name", "input_schema", "description", "strict"],
            )?;
        }
        Ok(())
    }
    /// Begin one engine-admitted native policy attempt, discarding any failed attempt's frames.
    pub fn begin_native_output(&self) {
        *self
            .output
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = NativePolicyOutput {
            active: true,
            ..Default::default()
        };
    }
    /// Publish provider frames only after the selected engine attempt has decoded them successfully.
    pub fn publish_native_events(&self, frames: Vec<Value>) {
        self.output
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .frames
            .extend(frames);
    }
    /// Publish the checked native object only after successful continuation custody.
    pub fn publish_native_response(&self, response: Value) {
        self.output
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .response = Some(response);
    }
    /// Consume a checked request-scoped native object, if this invocation delegated provider policy.
    pub fn take_native_response(&self) -> Result<Option<MessagesResponse>, RouterError> {
        self.output
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .response
            .take()
            .map(|value| {
                serde_json::from_value(value)
                    .map_err(|_| bad("$.response", "invalid checked native Messages result"))
            })
            .transpose()
    }
    /// Consume checked native events; `None` selects the ordinary canonical public projector.
    pub fn take_native_events(&self) -> Result<Option<Vec<MessagesEvent>>, RouterError> {
        let mut output = self
            .output
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !output.active {
            return Ok(None);
        }
        std::mem::take(&mut output.frames)
            .into_iter()
            .map(|value| {
                serde_json::from_value(value)
                    .map_err(|_| bad("$.event", "invalid checked native Messages event"))
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some)
    }
    /// Canonical meaning admitted and routed by the engine.
    pub fn request(&self) -> &CanonicalResponseRequest {
        &self.request
    }
    /// The Group default effort admission gave a request that named no reasoning, if that is all.
    fn stated_default_effort(&self, expected: &Value, actual: &Value) -> Option<Value> {
        let effort = actual.pointer("/reasoning/effort")?;
        let mut unstated = actual.clone();
        unstated.as_object_mut()?.remove("reasoning");
        let asked = super::messages_policy::asked(&self.body);
        // Any other output control, such as a format, stays beside the stated effort.
        let plain = ["thinking", "fallbacks", "fallback_credit_token"]
            .iter()
            .all(|key| asked.get(*key).is_none_or(Value::is_null))
            && self.body.get("output_config").is_none_or(|config| {
                config.is_null()
                    || config
                        .as_object()
                        .is_some_and(|config| !config.contains_key("effort"))
            });
        (matches!(
            effort.as_str(),
            Some("low" | "medium" | "high" | "xhigh" | "max")
        ) && actual["reasoning"] == json!({ "effort": effort })
            && expected.get("reasoning").is_none_or(Value::is_null)
            && &unstated == expected
            && plain
            && !self.has_message_effort())
        .then(|| effort.clone())
    }
    /// Rebind the native snapshot after an approved foreign reasoning omission.
    /// Every retained block and every other control must still match admission.
    pub fn without_foreign_reasoning(
        &self,
        origin: MessagesThinkingOrigin,
    ) -> Result<Self, RouterError> {
        self.retain_reasoning(origin, None)
    }

    /// Rebind the original snapshot to exactly the reasoning items retained by admission.
    pub fn retain_reasoning(
        &self,
        origin: MessagesThinkingOrigin,
        admitted: Option<&Value>,
    ) -> Result<Self, RouterError> {
        use tokedex_core::ir::{CanonicalInput, InputItemKind, ProviderReplayState};
        if !self.body["fallback_credit_token"].is_null() {
            return Err(bad(
                "$.input",
                "reasoning omission changes a fallback-credit matched field",
            ));
        }
        let mut copy = self.clone();
        let invalid = || bad("$.input", "native reasoning rewrite integrity");
        let CanonicalInput::Items(items) = &mut copy.request.input else {
            return Err(invalid());
        };
        // Messages emits one reasoning item per signed block in native order.
        let mut slots = Vec::new();
        items.retain(|item| {
            let InputItemKind::Reasoning(value) = &item.item else {
                return true;
            };
            if let Some(request) = admitted {
                let keep = request["input"].as_array().is_some_and(|input| {
                    input
                        .iter()
                        .any(|i| i["type"] == "reasoning" && i["id"].as_str() == item.id.as_deref())
                });
                slots.push(keep);
                return keep;
            }
            let Some([state]) = &value.provider_state else {
                slots.push(true);
                return true;
            };
            let keep = matches!(
                (origin, state),
                (
                    MessagesThinkingOrigin::Anthropic,
                    ProviderReplayState::AnthropicThinking { .. }
                        | ProviderReplayState::AnthropicRedactedThinking { .. }
                ) | (
                    MessagesThinkingOrigin::MiniMax,
                    ProviderReplayState::MiniMaxThinking { .. }
                )
            );
            slots.push(keep);
            keep
        });
        let mut position = 0;
        let messages = copy.body["messages"].as_array_mut().ok_or_else(invalid)?;
        messages.retain_mut(|message| {
            if message["role"] != "assistant" {
                return true;
            }
            let Some(blocks) = message["content"]
                .as_array_mut()
                .filter(|items| !items.is_empty())
            else {
                return true;
            };
            blocks.retain(|block| {
                if block["type"] == "redacted_thinking" || block["type"] == "thinking" {
                    position += 1;
                    return slots.get(position - 1).copied().unwrap_or(false);
                }
                true
            });
            !blocks.is_empty()
        });
        if position != slots.len() {
            return Err(invalid());
        }
        Ok(copy)
    }

    /// The snapshot without the signature on each past tool call, the only one Messages has there:
    /// Gemini's, which no target of a Messages body reads.
    pub fn without_call_signatures(&self) -> Result<Self, RouterError> {
        use tokedex_core::ir::{CanonicalInput, InputItemKind};
        if !self.body["fallback_credit_token"].is_null() {
            return Err(bad(
                "$.input",
                "signature omission changes a fallback-credit matched field",
            ));
        }
        let mut copy = self.clone();
        if let CanonicalInput::Items(items) = &mut copy.request.input {
            for item in items {
                if let InputItemKind::FunctionCall(call) = &mut item.item {
                    call.provider_state = None;
                }
            }
        }
        for block in copy.body["messages"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .flat_map(|message| message["content"].as_array_mut().into_iter().flatten())
        {
            if block["type"] == "tool_use"
                && let Some(call) = block.as_object_mut()
            {
                call.remove("signature");
            }
        }
        Ok(copy)
    }

    /// Restore syntax only when admission retained this request's meaning.
    pub fn restore(
        &self,
        admitted: &Value,
        encoded: &Value,
        stream: bool,
        origin: MessagesThinkingOrigin,
        messages_wire: Option<&Value>,
        stop_emulated: bool,
    ) -> Result<Option<Value>, RouterError> {
        // Admission takes away stop sequences the engine applies itself, and
        // the restored body leaves them out.
        let semantic = |mut value: Value| {
            if let Some(object) = value.as_object_mut() {
                for key in ["model", "stream", "store", "fidelity"] {
                    object.remove(key);
                }
                if stop_emulated {
                    object.remove("stop");
                }
            }
            value
        };
        let mut expected = semantic(serial(&self.request)?);
        let actual = semantic(admitted.clone());
        if expected.get("maxOutputTokens").is_none()
            && let Some(maximum) = actual.get("maxOutputTokens")
        {
            expected["maxOutputTokens"] = maximum.clone();
        }
        // A Group default effort reaches a plain native request as its own output effort.
        let stated = self.stated_default_effort(&expected, &actual);
        if expected != actual && stated.is_none() {
            if self.fallback_intent().is_some()
                || self.has_message_effort()
                || self.body["thinking"]["display"] == "updates"
            {
                return Err(bad(
                    "$",
                    "native Messages policy requires unchanged admitted controls",
                ));
            }
            return Ok(None);
        }
        let mut body = self.body.clone();
        if stop_emulated && let Some(object) = body.as_object_mut() {
            object.remove("stop_sequences");
        }
        if let Some(effort) = stated {
            // Indexing a missing or null output_config makes it an object.
            body["output_config"]["effort"] = effort;
        }
        restore_thinking_signatures(&mut body, origin)?;
        body["model"] = encoded["model"].clone();
        if let Some(servers) = encoded.get("mcp_servers") {
            body["mcp_servers"] = servers.clone();
        }
        if let Some(wire) = messages_wire {
            if wire["midConversationSystem"] == "absent" {
                crate::anthropic::history::place_system_messages(&mut body);
            }
            // A host that refuses a thinking budget beside an effort gets adaptive thinking at the effort.
            if wire["budgetWithEffort"] == "refused"
                && body["thinking"]["type"] == "enabled"
                && body["output_config"]["effort"].is_string()
                && let Some(thinking) = body["thinking"].as_object_mut()
            {
                thinking.remove("budget_tokens");
                thinking.insert("type".into(), json!("adaptive"));
            }
            let manual = wire["thinkingBlock"] == "accepted"
                && ((body["thinking"]["type"] == "adaptive"
                    && wire["adaptiveThinking"] == "absent")
                    || (body.get("thinking").is_none()
                        && body["output_config"]["effort"].is_string()
                        && wire["outputEffort"] == "absent"));
            if manual {
                body["thinking"] = encoded["thinking"].clone();
                if self.body["thinking"]["display"] == "updates" {
                    body["thinking"]["display"] = json!("updates");
                }
                if wire["outputEffort"] == "absent"
                    && let Some(config) =
                        body.get_mut("output_config").and_then(Value::as_object_mut)
                {
                    config.remove("effort");
                    if config.is_empty() {
                        body.as_object_mut()
                            .expect("Messages body")
                            .remove("output_config");
                    }
                }
            }
        }
        for key in ["max_tokens", "thinking", "output_config"] {
            if body.get(key).is_none()
                && let Some(value) = encoded.get(key)
            {
                body[key] = value.clone();
            }
        }
        crate::canonical::set_thinking_budget_field(&mut body, messages_wire);
        if self
            .body
            .get("fallback_credit_token")
            .is_some_and(|value| !value.is_null())
        {
            for key in ["thinking", "output_config", "system", "messages"] {
                if self.body.get(key) != body.get(key) {
                    return Err(bad(
                        &format!("$.{key}"),
                        "native rewrite changes a fallback-credit matched field",
                    ));
                }
            }
        }
        if stream {
            body["stream"] = Value::Bool(true);
        }
        Ok(Some(body))
    }
}
