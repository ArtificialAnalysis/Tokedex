use super::*;
use serde_json::json;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};

const DIALECT: &str = "openai.responses";
const KEYS: &[(&str, &str)] = &[
    ("call_id", "callId"),
    ("is_error", "isError"),
    ("server_label", "serverLabel"),
    ("container_id", "containerId"),
    ("approval_request_id", "approvalRequestId"),
    ("pending_safety_checks", "pendingSafetyChecks"),
    ("acknowledged_safety_checks", "acknowledgedSafetyChecks"),
    ("max_output_length", "maxOutputLength"),
    ("created_by", "createdBy"),
    ("vector_store_ids", "vectorStoreIds"),
    ("max_num_results", "maxNumResults"),
    ("ranking_options", "rankingOptions"),
    ("user_location", "userLocation"),
    ("search_context_size", "searchContextSize"),
    ("display_width", "displayWidth"),
    ("display_height", "displayHeight"),
    ("output_format", "outputFormat"),
    ("output_compression", "outputCompression"),
    ("input_fidelity", "inputFidelity"),
    ("server_url", "serverUrl"),
    ("connector_id", "connectorId"),
    ("file_ids", "fileIds"),
    ("encrypted_content", "encryptedContent"),
    ("allowed_tools", "allowedTools"),
    ("require_approval", "requireApproval"),
    ("defer_loading", "deferLoading"),
    ("expires_at", "expiresAt"),
    ("start_index", "startIndex"),
    ("end_index", "endIndex"),
    ("file_id", "fileId"),
    ("top_logprobs", "topLogprobs"),
    ("text_offset", "textOffset"),
];
const CONTROLS: &[(&str, &str)] = &[
    ("background", "background"),
    ("store", "store"),
    ("previous_response_id", "previousResponseId"),
    ("conversation", "conversation"),
    ("prompt", "prompt"),
    ("truncation", "truncation"),
    ("context_management", "contextManagement"),
    ("user", "user"),
    ("parallel_tool_calls", "parallelToolCalls"),
    ("max_tool_calls", "maxToolCalls"),
    ("temperature", "temperature"),
    ("top_p", "topP"),
    ("max_output_tokens", "maxOutputTokens"),
    ("include", "include"),
    ("metadata", "metadata"),
    ("service_tier", "serviceTier"),
    ("modalities", "modalities"),
    ("audio", "audio"),
    ("seed", "seed"),
];
fn rename(value: &Value, to_wire: bool) -> Result<Value, RouterError> {
    Ok(Value::Object(
        object(value, "$")?
            .iter()
            .map(|(key, value)| {
                let renamed = KEYS
                    .iter()
                    .find_map(|(wire, canonical)| {
                        if key == if to_wire { canonical } else { wire } {
                            Some(if to_wire { *wire } else { *canonical })
                        } else {
                            None
                        }
                    })
                    .unwrap_or(key);
                (renamed.into(), value.clone())
            })
            .collect(),
    ))
}
fn extension(value: &Value, result: &mut Value, known: &[&str]) -> Result<(), RouterError> {
    let rest: Map<_, _> = object(value, "$")?
        .iter()
        .filter(|(key, _)| !known.contains(&key.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if !rest.is_empty() {
        result["extensions"] = json!({DIALECT:rest});
    }
    Ok(())
}
fn source(value: &Value, family: &str) -> Result<Value, RouterError> {
    if let Some(url) = value.get(format!("{family}_url")).and_then(Value::as_str) {
        if let Some((prefix, data)) = url
            .strip_prefix("data:")
            .and_then(|url| url.split_once(";base64,"))
        {
            return Ok(json!({"type":"base64","mediaType":prefix,"data":data}));
        }
        let mut source = json!({"type":"url","url":url});
        if let Some(media) = value.get("media_type").filter(|v| v.is_string()) {
            source["mediaType"] = media.clone();
        }
        return Ok(source);
    }
    if let Some(id) = value.get("file_id").and_then(Value::as_str) {
        let mut source = json!({"type":"file_id","fileId":id});
        if let Some(media) = value.get("media_type").filter(|v| v.is_string()) {
            source["mediaType"] = media.clone();
        }
        return Ok(source);
    }
    if let Some(data) = value.get("file_data").and_then(Value::as_str) {
        let (media, data) = data
            .strip_prefix("data:")
            .and_then(|data| data.split_once(";base64,"))
            .unwrap_or((
                value["media_type"]
                    .as_str()
                    .unwrap_or("application/octet-stream"),
                data,
            ));
        return Ok(json!({"type":"base64","mediaType":media,"data":data}));
    }
    Err(bad(
        "$.input",
        "expected a native media URL, file ID, or base64 source",
    ))
}
fn input_part(value: &Value) -> Result<Value, RouterError> {
    let mut part = match value["type"].as_str() {
        Some("input_text") => json!({"type":"input_text","text":value["text"]}),
        Some("input_image") => json!({"type":"input_image","source":source(value,"image")?}),
        Some("input_file") => json!({"type":"input_file","source":source(value,"file")?}),
        Some("input_audio") => {
            let format = value["input_audio"]["format"]
                .as_str()
                .ok_or_else(|| bad("$.input_audio.format", "expected a format"))?;
            let media = if format.contains('/') {
                format.to_owned()
            } else {
                format!("audio/{format}")
            };
            json!({"type":"input_audio","source":{"type":"base64","mediaType":media,"data":value["input_audio"]["data"]},"format":format})
        }
        _ => return Err(bad("$.input.content", "unsupported Responses input part")),
    };
    fields(
        value,
        &mut part,
        &[("detail", "detail"), ("filename", "filename")],
    );
    if let Some(marker) = value.get("prompt_cache_breakpoint") {
        if marker != &json!({"mode":"explicit"}) {
            return Err(bad(
                "$.prompt_cache_breakpoint",
                "expected only mode: explicit",
            ));
        }
        part["promptCacheBreakpoint"] = json!({"type":"prompt_cache_breakpoint"});
    }
    extension(
        value,
        &mut part,
        &[
            "type",
            "text",
            "image_url",
            "file_url",
            "file_id",
            "file_data",
            "media_type",
            "detail",
            "filename",
            "input_audio",
            "prompt_cache_breakpoint",
        ],
    )?;
    Ok(part)
}
fn output_part(value: &Value) -> Result<Value, RouterError> {
    let mut part = rename(value, false)?;
    match value["type"].as_str() {
        Some("output_text") => {
            part["annotations"] = Value::Array(value["annotations"].as_array().into_iter().flatten().map(|annotation| {
                if matches!(annotation["type"].as_str(),Some("url_citation"|"file_citation"|"container_file_citation"|"file_path")) { rename(annotation,false) }
                else { Ok(json!({"type":"provider_citation","dialect":DIALECT,"citation":annotation})) }
            }).collect::<Result<_,_>>()?);
        }
        Some("output_audio") => {
            if let Some(id) = value.get("id") {
                part["providerState"] = json!([{"type":"openai.audio","audioId":id}]);
            }
        }
        Some("refusal" | "reasoning_text" | "summary_text") => {}
        _ => return Err(bad("$.content", "unsupported Responses output part")),
    }
    if let Some(tokens) = value.get("logprobs").and_then(Value::as_array) {
        part["logprobs"] = Value::Array(
            tokens
                .iter()
                .map(|v| rename(v, false))
                .collect::<Result<_, _>>()?,
        );
    }
    Ok(part)
}
fn tool(
    value: &Value,
    references: &[tokedex_core::ir::SensitiveReference],
) -> Result<Value, RouterError> {
    let credential = |value: &Value| {
        references
            .iter()
            .any(|reference| serde_json::to_value(reference).ok().as_ref() == Some(value))
    };
    if let Some(authorization) = value.get("authorization")
        && (value["type"] != "mcp" || !credential(authorization))
    {
        return Err(bad(
            "$.tools.authorization",
            "expected an MCP authorization string",
        ));
    }
    if let Some(headers) = value.get("headers")
        && (value["type"] != "mcp" || !object(headers, "$.tools.headers")?.values().all(credential))
    {
        return Err(bad("$.tools.headers", "expected MCP header strings"));
    }
    let mut tool = rename(value, false)?;
    if matches!(
        value["type"].as_str(),
        Some("namespace" | "tool_search" | "deferred")
    ) {
        let explicit = value.get("config");
        if explicit.is_some()
            && object(value, "$.tools[]")?
                .keys()
                .any(|key| key != "type" && key != "config")
        {
            return Err(bad(
                "$.tools[]",
                "cannot combine config with top-level configured-tool fields",
            ));
        }
        let raw = explicit.unwrap_or(value);
        let mut config = object(&rename(raw, false)?, "$.tools[].config")?.clone();
        config.remove("type");
        if let Some(tools) = raw.get("tools") {
            let tools = tools
                .as_array()
                .ok_or_else(|| bad("$.tools[].config.tools", "expected array"))?;
            config.insert(
                "tools".into(),
                Value::Array(
                    tools
                        .iter()
                        .map(|tool| self::tool(tool, references))
                        .collect::<Result<_, _>>()?,
                ),
            );
        }
        tool = json!({"type":value["type"],"config":config});
    }
    Ok(tool)
}
fn items(
    value: &Value,
    references: &[tokedex_core::ir::SensitiveReference],
) -> Result<Value, RouterError> {
    if value.is_string() {
        return Ok(value.clone());
    }
    let input = value
        .as_array()
        .ok_or_else(|| bad("$.input", "expected text or item array"))?;
    let mut assistant_group = String::new();
    let mut in_assistant = false;
    let mut output = Vec::new();
    for (index, item) in input.iter().enumerate() {
        let kind = item["type"].as_str().unwrap_or("message");
        let assistant = item["role"] == "assistant"
            || matches!(
                kind,
                "reasoning" | "function_call" | "custom_tool_call" | "context_compaction"
            );
        if assistant && !in_assistant {
            assistant_group = format!("msg_input_{index}");
        }
        in_assistant = assistant;
        let mut converted = rename(item, false)?;
        converted["type"] = json!(kind);
        if assistant {
            converted["assistantMessageId"] = json!(assistant_group);
        }
        match kind {
            "message" => {
                converted = json!({"type":"message","role":item["role"],"content":item["content"]});
                if assistant {
                    converted["assistantMessageId"] = json!(assistant_group);
                }
                if let Some(id) = item["id"].as_str() {
                    converted["id"] = json!(id);
                }
                if let Some(name) = item["name"].as_str() {
                    converted["name"] = json!(name);
                }
                if let Some(status) = item.get("status")
                    && !matches!(
                        status.as_str(),
                        Some("in_progress" | "completed" | "incomplete")
                    )
                {
                    return Err(bad("$.input.status", "invalid Responses message status"));
                }
                let mut known = vec!["type", "role", "content", "id", "name", "phase"];
                if assistant {
                    known.push("status");
                    fields(
                        item,
                        &mut converted,
                        &[("status", "status"), ("phase", "phase")],
                    );
                }
                if let Some(phase) = item.get("phase")
                    && (!assistant
                        || !(phase.is_null()
                            || matches!(phase.as_str(), Some("commentary" | "final_answer"))))
                {
                    return Err(bad("$.input.phase", "invalid Responses message phase"));
                }
                extension(item, &mut converted, &known)?;
                let content = &item["content"];
                if let Some(parts) = content.as_array() {
                    converted["content"] = Value::Array(
                        parts
                            .iter()
                            .map(if item["role"] == "assistant" {
                                output_part
                            } else {
                                input_part
                            })
                            .collect::<Result<_, _>>()?,
                    );
                } else if !content.is_string() {
                    converted["content"] = json!([]);
                }
            }
            "reasoning" => {
                converted["content"] = Value::Array(
                    item["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(output_part)
                        .collect::<Result<_, _>>()?,
                );
                converted["summary"] = item.get("summary").cloned().unwrap_or(json!([]));
                if let Some(encrypted) = item["encrypted_content"].as_str() {
                    let envelopes = [
                        (
                            "tokedex.anthropic-thinking.v1:",
                            "anthropic.thinking",
                            "signature",
                        ),
                        (
                            "tokedex.minimax-thinking.v1:",
                            "minimax.thinking",
                            "signature",
                        ),
                        (
                            "tokedex.anthropic-redacted-thinking.v1:",
                            "anthropic.redacted_thinking",
                            "data",
                        ),
                        (
                            "tokedex.xai-reasoning.v1:",
                            "xai.reasoning",
                            "encryptedContent",
                        ),
                        (
                            "tokedex.bedrock-reasoning.v1:",
                            "bedrock.reasoning",
                            "signature",
                        ),
                        (
                            "tokedex.bedrock-redacted-reasoning.v1:",
                            "bedrock.redacted_reasoning",
                            "data",
                        ),
                    ];
                    if let Some((_, kind, key)) = envelopes
                        .iter()
                        .find(|(prefix, _, _)| encrypted.starts_with(prefix))
                    {
                        let prefix = envelopes.iter().find(|(_, k, _)| k == kind).unwrap().0;
                        let carried = &encrypted[prefix.len()..];
                        if carried.is_empty() && kind.starts_with("bedrock.") {
                            return Err(bad(
                                "$.encrypted_content",
                                "empty Bedrock reasoning envelope",
                            ));
                        }
                        converted["providerState"] = json!([{"type":kind,*key:carried}]);
                        converted
                            .as_object_mut()
                            .unwrap()
                            .remove("encryptedContent");
                    }
                }
                if converted.get("providerState").is_none()
                    && let Some(id) = item["id"].as_str()
                {
                    let encrypted = item["encrypted_content"].as_str();
                    if !tokedex_core::ir::is_router_reasoning_id(id) || encrypted.is_some() {
                        let mut state = json!({"type":"openai.reasoning","itemId":id});
                        if let Some(ciphertext) = encrypted {
                            state["encryptedContent"] = json!(ciphertext);
                        }
                        converted["providerState"] = json!([state]);
                    }
                }
            }
            "function_call" | "custom_tool_call" => {
                converted["callIdSource"] = json!("provider");
                if let Some(extra) = converted.as_object_mut().unwrap().remove("extra_content") {
                    let signature = extra
                        .pointer("/google/thought_signature")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            bad("$.extra_content", "unsupported function replay carrier")
                        })?;
                    if extra != json!({"google":{"thought_signature":signature}}) {
                        return Err(bad(
                            "$.extra_content",
                            "unsupported function replay carrier",
                        ));
                    }
                    converted["providerState"] = json!([{"type":"google.thought_signature","signature":signature,"encoding":"base64"}]);
                }
            }
            "function_call_output" | "custom_tool_call_output" => {
                if let Some(parts) = item["output"].as_array() {
                    converted["output"] =
                        Value::Array(parts.iter().map(input_part).collect::<Result<_, _>>()?);
                }
            }
            "additional_tools" | "tool_search_output" => {
                if let Some(tools) = item["tools"].as_array() {
                    converted["tools"] = Value::Array(
                        tools
                            .iter()
                            .map(|value| tool(value, references))
                            .collect::<Result<_, _>>()?,
                    );
                }
            }
            "compaction_trigger" => {
                let mut payload = object(item, "$.input")?.clone();
                payload.remove("type");
                payload.remove("id");
                converted = json!({"type":kind,"payload":payload});
                fields(item, &mut converted, &[("id", "id")]);
            }
            "opaque" => return Err(bad("$.input.type", "opaque is canonical-only")),
            _ => {}
        }
        output.push(converted);
    }
    Ok(Value::Array(output))
}
/// Decode the public Responses grammar directly into ordered canonical items.
pub fn decode_responses_request(value: &Value) -> Result<CanonicalResponseRequest, RouterError> {
    decode_responses_request_with_references(value, &[])
}
/// Decode a request whose credential fields were privately replaced by issued capabilities.
/// Only capabilities supplied by the invocation owner are accepted; JSON cannot authorize them.
pub fn decode_responses_request_with_references(
    value: &Value,
    references: &[tokedex_core::ir::SensitiveReference],
) -> Result<CanonicalResponseRequest, RouterError> {
    object(value, "$")?;
    let mut request = json!({"model":value["model"],"input":items(value.get("input").unwrap_or(&json!([])), references)?});
    fields(value, &mut request, CONTROLS);
    for key in ["instructions", "text", "reasoning", "stream"] {
        if let Some(v) = value.get(key) {
            request[key] = if key == "instructions" && !v.is_null() {
                items(v, references)?
            } else if key == "text" && v.is_object() {
                let mut text = json!({});
                fields(
                    v,
                    &mut text,
                    &[("format", "format"), ("verbosity", "verbosity")],
                );
                extension(v, &mut text, &["format", "verbosity"])?;
                text
            } else if key == "reasoning" && v.is_object() {
                let mut reasoning = json!({});
                fields(
                    v,
                    &mut reasoning,
                    &[
                        ("mode", "mode"),
                        ("budget_tokens", "budgetTokens"),
                        ("effort", "effort"),
                        ("summary", "summary"),
                        ("context", "context"),
                    ],
                );
                if v.get("effort").is_some_and(Value::is_null) {
                    return Err(bad("$.reasoning.effort", "expected a reasoning effort"));
                }
                extension(
                    v,
                    &mut reasoning,
                    &["mode", "budget_tokens", "effort", "summary", "context"],
                )?;
                reasoning
            } else {
                v.clone()
            };
        }
    }
    if let Some(v) = value.get("tools") {
        request["tools"] = if v.is_null() {
            Value::Null
        } else {
            Value::Array(
                v.as_array()
                    .ok_or_else(|| bad("$.tools", "expected array"))?
                    .iter()
                    .map(|value| tool(value, references))
                    .collect::<Result<_, _>>()?,
            )
        };
    }
    if let Some(choice) = value.get("tool_choice") {
        request["toolChoice"] = if choice.is_object() {
            rename(choice, false)?
        } else {
            choice.clone()
        };
    }
    if let Some(options) = value.get("stream_options") {
        if !options.is_null()
            && object(options, "$.stream_options")?
                .keys()
                .any(|key| key != "include_obfuscation" && key != "include_usage")
        {
            return Err(bad("$.stream_options", "unsupported stream option"));
        }
        let mut mapped = json!({});
        fields(
            options,
            &mut mapped,
            &[
                ("include_obfuscation", "includeObfuscation"),
                ("include_usage", "includeUsage"),
            ],
        );
        request["streamOptions"] = if options.is_null() {
            Value::Null
        } else {
            mapped
        };
    }
    // A null top_logprobs is OpenAI's unset default: it asks for no logprobs.
    let top = value.get("top_logprobs").filter(|top| !top.is_null());
    let logprobs = top.is_some()
        || value["include"].as_array().is_some_and(|include| {
            include
                .iter()
                .any(|entry| entry == "message.output_text.logprobs")
        });
    if logprobs {
        request["logprobs"] = json!({"enabled":true});
        if let Some(top) = top {
            request["logprobs"]["topLogprobs"] = top.clone();
        }
    }
    for (wire, canonical) in [
        ("prompt_cache_key", "key"),
        ("prompt_cache_retention", "retention"),
    ] {
        if let Some(v) = value.get(wire) {
            request["promptCache"][canonical] = v.clone();
        }
    }
    if let Some(options) = value.get("prompt_cache_options") {
        for (key, v) in object(options, "$.prompt_cache_options")? {
            if matches!(key.as_str(), "mode" | "ttl") {
                request["promptCache"][key] = v.clone();
            } else {
                request["promptCache"]["extensions"][DIALECT][key] = v.clone();
            }
        }
    }
    for (wire, canonical) in [
        ("moderation", "moderation"),
        ("safety_identifier", "safetyIdentifier"),
    ] {
        if let Some(v) = value.get(wire) {
            request["providerOptions"]["openai"][canonical] = v.clone();
        }
    }
    let mut known = CONTROLS.iter().map(|(wire, _)| *wire).collect::<Vec<_>>();
    known.extend([
        "model",
        "input",
        "instructions",
        "text",
        "reasoning",
        "stream",
        "stream_options",
        "tools",
        "tool_choice",
        "top_logprobs",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
        "moderation",
        "safety_identifier",
    ]);
    extension(value, &mut request, &known)?;
    typed_request(request)
}
fn part_to_wire(part: &Value) -> Result<Value, RouterError> {
    let mut out = rename(part, true)?;
    out.as_object_mut().unwrap().remove("extensions");
    out.as_object_mut().unwrap().remove("providerState");
    if let Some(states) = part["providerState"].as_array().filter(|v| !v.is_empty())
        && !(part["type"] == "output_audio"
            && states.iter().all(|state| state["type"] == "openai.audio")
            || matches!(
                part["type"].as_str(),
                Some("output_text" | "reasoning_text")
            ) && states.len() == 1
                && states[0]["type"] == "google.thought_signature")
    {
        return Err(bad("$.part.providerState", "no public replay carrier"));
    }
    if let Some(annotations) = part["annotations"].as_array() {
        out["annotations"] = Value::Array(
            annotations
                .iter()
                .map(|annotation| {
                    if annotation["type"] == "provider_citation" {
                        if annotation["dialect"] != DIALECT {
                            return Err(bad(
                                "$.annotations",
                                "foreign citation has no Responses carrier",
                            ));
                        }
                        Ok(annotation["citation"].clone())
                    } else {
                        rename(annotation, true)
                    }
                })
                .collect::<Result<_, _>>()?,
        );
    }
    if let Some(tokens) = part["logprobs"].as_array() {
        out["logprobs"] = Value::Array(
            tokens
                .iter()
                .map(|token| rename(token, true))
                .collect::<Result<_, _>>()?,
        );
    }
    merge_extension(&mut out, part, DIALECT)?;
    Ok(out)
}
pub(crate) fn item_to_wire(item: &Value) -> Result<Value, RouterError> {
    if item["type"] == "opaque" {
        return if item["dialect"] == DIALECT {
            Ok(item["data"].clone())
        } else {
            Err(bad(
                "$.output",
                "foreign opaque item has no Responses carrier",
            ))
        };
    }
    let mut out = rename(item, true)?;
    for key in [
        "assistantMessageId",
        "idSource",
        "callIdSource",
        "providerState",
        "extensions",
    ] {
        out.as_object_mut().unwrap().remove(key);
    }
    if let Some(parts) = item["content"].as_array() {
        out["content"] = Value::Array(parts.iter().map(part_to_wire).collect::<Result<_, _>>()?);
    }
    if let Some(parts) = item["summary"].as_array() {
        out["summary"] = Value::Array(parts.iter().map(part_to_wire).collect::<Result<_, _>>()?);
    }
    for state in item["providerState"].as_array().into_iter().flatten() {
        match state["type"].as_str() {
            Some("openai.reasoning") => {}
            Some(
                kind @ ("anthropic.thinking"
                | "minimax.thinking"
                | "anthropic.redacted_thinking"
                | "xai.reasoning"
                | "bedrock.reasoning"
                | "bedrock.redacted_reasoning"),
            ) if item["type"] == "reasoning" => {
                let (prefix, key) = match kind {
                    "anthropic.thinking" => ("tokedex.anthropic-thinking.v1:", "signature"),
                    "minimax.thinking" => ("tokedex.minimax-thinking.v1:", "signature"),
                    "anthropic.redacted_thinking" => {
                        ("tokedex.anthropic-redacted-thinking.v1:", "data")
                    }
                    "bedrock.reasoning" => ("tokedex.bedrock-reasoning.v1:", "signature"),
                    "bedrock.redacted_reasoning" => {
                        ("tokedex.bedrock-redacted-reasoning.v1:", "data")
                    }
                    _ => ("tokedex.xai-reasoning.v1:", "encryptedContent"),
                };
                if matches!(kind, "anthropic.thinking" | "minimax.thinking")
                    && item["summary"].as_array().is_none_or(Vec::is_empty)
                {
                    out["summary"] = Value::Array(
                        item["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|part| json!({"type":"summary_text","text":part["text"]}))
                            .collect(),
                    );
                }
                if out.get("encrypted_content").is_some_and(|v| !v.is_null()) {
                    return Err(bad("$.output", "conflicting replay carriers"));
                }
                out["encrypted_content"] =
                    json!(format!("{prefix}{}", state[key].as_str().unwrap_or("")));
            }
            Some("google.thought_signature") if item["type"] == "function_call" => {
                out["extra_content"] = json!({"google":{"thought_signature":state["signature"]}})
            }
            _ => {
                return Err(bad(
                    "$.output.providerState",
                    "no public Responses replay carrier",
                ));
            }
        }
    }
    merge_extension(&mut out, item, DIALECT)?;
    Ok(out)
}
fn usage_to_wire(usage: &Value) -> Result<Value, RouterError> {
    if usage.is_null() {
        return Ok(Value::Null);
    }
    let mut out = json!({"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"output_tokens_details":{"reasoning_tokens":0}});
    fields(
        usage,
        &mut out,
        &[
            ("inputTokens", "input_tokens"),
            ("outputTokens", "output_tokens"),
            ("totalTokens", "total_tokens"),
        ],
    );
    for (name, supported) in [
        ("inputTokensDetails", ["cachedTokens", "cacheWriteTokens"]),
        ("outputTokensDetails", ["reasoningTokens", "answerTokens"]),
    ] {
        if let Some(details) = usage[name].as_object()
            && let Some((key, _)) = details.iter().find(|(key, value)| {
                !supported.contains(&key.as_str()) && value.as_u64() != Some(0)
            })
        {
            return Err(bad(
                &format!("$.usage.{name}.{key}"),
                "usage detail without a Responses wire carrier",
            ));
        }
    }
    let output_details = &usage["outputTokensDetails"];
    let reasoning = output_details["reasoningTokens"].as_u64().unwrap_or(0);
    if let Some(answer) = output_details["answerTokens"].as_u64()
        && usage["outputTokens"]
            .as_u64()
            .and_then(|n| n.checked_sub(reasoning))
            != Some(answer)
    {
        return Err(bad(
            "$.usage.outputTokensDetails.answerTokens",
            "answer token detail not recoverable from Responses output and reasoning totals",
        ));
    }
    fields(
        &usage["inputTokensDetails"],
        &mut out["input_tokens_details"],
        &[
            ("cachedTokens", "cached_tokens"),
            ("cacheWriteTokens", "cache_write_tokens"),
        ],
    );
    out["output_tokens_details"]["reasoning_tokens"] = json!(reasoning);
    merge_extension(&mut out, usage, DIALECT)?;
    Ok(out)
}
fn response_value(response: &Value, model: &str) -> Result<Value, RouterError> {
    let mut out = json!({"id":response["id"],"object":"response","created_at":response["createdAt"],"model":model,"status":response["status"],"output":Value::Array(response["output"].as_array().into_iter().flatten().map(item_to_wire).collect::<Result<_,_>>()?)});
    fields(
        response,
        &mut out,
        &[
            ("completedAt", "completed_at"),
            ("previousResponseId", "previous_response_id"),
            ("instructions", "instructions"),
            ("error", "error"),
        ],
    );
    for (wire, canonical) in CONTROLS {
        if let Some(value) = response.get(*canonical) {
            out[*wire] = value.clone();
        }
    }
    for key in ["text", "reasoning", "tools"] {
        if let Some(value) = response.get(key) {
            out[key] = value.clone();
        }
    }
    fields(response, &mut out, &[("toolChoice", "tool_choice")]);
    if let Some(usage) = response.get("usage") {
        out["usage"] = usage_to_wire(usage)?;
    }
    if response["status"] == "incomplete" {
        let reason = match response["termination"]["reason"].as_str() {
            Some("length") => "max_output_tokens",
            Some("content_filter") => "content_filter",
            _ => "max_output_tokens",
        };
        out["incomplete_details"] = json!({"reason":reason});
    }
    if let Some(details) = response.get("incompleteDetails") {
        out["incomplete_details"] = details.clone();
    }
    merge_extension(&mut out, response, DIALECT)?;
    Ok(out)
}
/// Encode a canonical response without flattening ordered items or replay state.
pub fn encode_responses_response(
    response: &CanonicalResponse,
    model: &str,
) -> Result<Response, RouterError> {
    decode(response_value(&serial(response)?, model)?)
}
/// Project a canonical event into the public Responses event grammar.
pub fn encode_responses_event(
    event: &CanonicalStreamEvent,
    model: &str,
) -> Result<Vec<ResponseEvent>, RouterError> {
    let value = serial(event)?;
    let kind = value["type"].as_str().unwrap_or("");
    let mut out = json!({"type":kind,"sequence_number":value["sequenceNumber"]});
    if let Some(response) = value.get("response") {
        out["response"] = response_value(response, model)?;
    } else if kind == "response.provider_replay_state.added" {
        return if value["state"]["type"] == "google.thought_signature"
            && value.get("contentIndex").is_some()
            || matches!(
                value["state"]["type"].as_str(),
                Some(
                    "anthropic.thinking"
                        | "minimax.thinking"
                        | "anthropic.redacted_thinking"
                        | "xai.reasoning"
                        | "bedrock.reasoning"
                        | "bedrock.redacted_reasoning"
                )
            ) {
            Ok(Vec::new())
        } else {
            Err(bad(
                "$.event.state",
                "detached replay state has no Responses carrier",
            ))
        };
    } else if kind == "response.hosted_tool.progress" {
        out = value.get("payload").cloned().unwrap_or(json!({}));
        out["type"] = value["nativeEventType"].clone();
        out["sequence_number"] = value["sequenceNumber"].clone();
    } else if kind == "opaque" {
        if value["dialect"] != DIALECT {
            return Err(bad("$.event", "foreign opaque event"));
        }
        out = value["data"].clone();
        out["type"] = value["nativeType"].clone();
        out["sequence_number"] = value["sequenceNumber"].clone();
    } else if kind == "error" {
        fields(
            &value["error"],
            &mut out,
            &[("code", "code"), ("message", "message")],
        );
        out["param"] = value["error"]["param"].clone();
    }
    fields(
        &value,
        &mut out,
        &[
            ("itemId", "item_id"),
            ("outputIndex", "output_index"),
            ("contentIndex", "content_index"),
            ("summaryIndex", "summary_index"),
            ("annotationIndex", "annotation_index"),
            ("delta", "delta"),
            ("text", "text"),
            ("refusal", "refusal"),
            ("name", "name"),
        ],
    );
    if let Some(item) = value.get("item") {
        out["item"] = item_to_wire(item)?;
    }
    if let Some(part) = value.get("part") {
        out["part"] = part_to_wire(part)?;
    }
    if let Some(annotation) = value.get("annotation") {
        out["annotation"] = if annotation["type"] == "provider_citation" {
            if annotation["dialect"] != DIALECT {
                return Err(bad("$.annotation", "foreign citation"));
            }
            annotation["citation"].clone()
        } else {
            rename(annotation, true)?
        };
    }
    if let Some(result) = value.get("value") {
        out[if kind.contains("function_call") || kind.contains("mcp_call") {
            "arguments"
        } else if kind.contains("custom_tool") {
            "input"
        } else {
            "code"
        }] = result.clone();
    }
    if kind.starts_with("response.output_text.")
        && (kind.ends_with(".delta") || kind.ends_with(".done"))
    {
        out["logprobs"] = Value::Array(
            value["logprobs"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|token| rename(token, true))
                .collect::<Result<_, _>>()?,
        );
    }
    if kind.contains("reasoning_summary_text") {
        out.as_object_mut().unwrap().remove("content_index");
        out["summary_index"] = value
            .get("summaryIndex")
            .or_else(|| value.get("contentIndex"))
            .cloned()
            .unwrap_or(json!(0));
    }
    if kind.starts_with("response.audio.") {
        out["response_id"] = value["responseId"].clone();
    }
    if value.get("obfuscation").is_some() {
        return Err(bad(
            "$.event.obfuscation",
            "unrepresentable Responses obfuscation",
        ));
    }
    Ok(vec![decode(out)?])
}
