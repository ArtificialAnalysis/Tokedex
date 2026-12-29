//! Checked native projection for provider-managed Messages policies.
use super::{RouterError, bad, messages_policy::keys, object};
use serde_json::Value;

fn count(value: &Value, path: &str) -> Result<(), RouterError> {
    if value.as_u64().is_none() {
        return Err(bad(path, "expected a nonnegative integer"));
    }
    Ok(())
}
fn optional_string(value: &Value, path: &str) -> Result<(), RouterError> {
    if !value.is_null() && !value.is_string() {
        return Err(bad(path, "expected string or null"));
    }
    Ok(())
}
fn category(value: &Value, path: &str) -> Result<(), RouterError> {
    if !value.is_null()
        && !matches!(
            value.as_str(),
            Some(
                "cyber"
                    | "cryptanalysis"
                    | "bio"
                    | "frontier_llm"
                    | "reasoning_extraction"
                    | "general_harms"
            )
        )
    {
        return Err(bad(path, "unknown refusal category"));
    }
    Ok(())
}
/// Validate native refusal details before retaining the canonical or public representation.
pub fn validate_messages_refusal_details(value: &Value, reason: &Value) -> Result<(), RouterError> {
    if value.is_null() {
        return Ok(());
    }
    if reason != "refusal" || value["type"] != "refusal" {
        return Err(bad("$.stop_details", "details require a refusal"));
    }
    keys(
        value,
        &[
            "type",
            "category",
            "explanation",
            "fallback_credit_token",
            "fallback_has_prefill_claim",
            "recommended_model",
        ],
        "$.stop_details",
    )?;
    category(&value["category"], "$.stop_details.category")?;
    for key in ["explanation", "fallback_credit_token", "recommended_model"] {
        optional_string(&value[key], "$.stop_details")?;
    }
    let prefill = &value["fallback_has_prefill_claim"];
    if !prefill.is_null() && (!prefill.is_boolean() || !value["fallback_credit_token"].is_string())
    {
        return Err(bad(
            "$.stop_details",
            "prefill claim requires a credit token",
        ));
    }
    Ok(())
}
/// Validate the typed beta accounting envelope, whose attempts need not sum to total usage.
pub fn validate_messages_fallback_usage(value: &Value) -> Result<(), RouterError> {
    if let Some(iterations) = value.get("iterations").filter(|value| !value.is_null()) {
        for iteration in iterations
            .as_array()
            .ok_or_else(|| bad("$.usage.iterations", "expected array"))?
        {
            let kind = iteration["type"].as_str().unwrap_or("");
            if !matches!(
                kind,
                "message" | "compaction" | "advisor_message" | "fallback_message"
            ) {
                return Err(bad("$.usage.iterations", "unknown attempt kind"));
            }
            let mut allowed = vec![
                "type",
                "input_tokens",
                "output_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
                "cache_creation",
            ];
            if kind != "compaction" {
                allowed.push("model");
            }
            keys(iteration, &allowed, "$.usage.iterations")?;
            if kind != "compaction"
                && !(kind == "message" && iteration.get("model") == Some(&Value::Null))
                && iteration["model"].as_str().is_none_or(|s| s.is_empty())
            {
                return Err(bad("$.usage.iterations.model", "model is required"));
            }
            for key in [
                "input_tokens",
                "output_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
            ] {
                count(&iteration[key], "$.usage.iterations")?;
            }
            if let Some(cache) = iteration
                .get("cache_creation")
                .filter(|value| !value.is_null())
            {
                keys(
                    cache,
                    &["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"],
                    "$.usage.iterations.cache_creation",
                )?;
                for key in ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] {
                    count(&cache[key], "$.usage.iterations.cache_creation")?;
                }
            }
        }
    }
    if let Some(credit) = value
        .get("fallback_credit")
        .filter(|value| !value.is_null())
    {
        keys(credit, &["status"], "$.usage.fallback_credit")?;
        let status = &credit["status"];
        match status["type"].as_str() {
            Some("redeemed") => keys(status, &["type"], "$.usage.fallback_credit.status")?,
            Some("not_applied") => {
                keys(
                    status,
                    &["type", "reason", "remove_to_redeem"],
                    "$.usage.fallback_credit.status",
                )?;
                if !matches!(
                    status["reason"].as_str(),
                    Some(
                        "body_mismatch"
                            | "continuation_excluded"
                            | "continuation_only"
                            | "expired"
                            | "invalid_target_model"
                            | "not_enabled"
                            | "reprice_unavailable"
                            | "temporarily_unavailable"
                            | "variant_fields_present"
                            | "wrong_organization"
                            | "wrong_platform"
                            | "wrong_workspace"
                    )
                ) {
                    return Err(bad(
                        "$.usage.fallback_credit.status.reason",
                        "unknown credit status",
                    ));
                }
                if status["reason"] == "variant_fields_present" {
                    if !status["remove_to_redeem"].as_array().is_some_and(|values| {
                        !values.is_empty() && values.iter().all(Value::is_string)
                    }) {
                        return Err(bad(
                            "$.usage.fallback_credit.status.remove_to_redeem",
                            "expected nonempty field list",
                        ));
                    }
                } else if status.get("remove_to_redeem").is_some() {
                    return Err(bad(
                        "$.usage.fallback_credit.status",
                        "unexpected redemption fields",
                    ));
                }
            }
            _ => {
                return Err(bad(
                    "$.usage.fallback_credit.status",
                    "unknown credit status",
                ));
            }
        }
    }
    Ok(())
}
fn usage(value: &Value, complete: bool) -> Result<(), RouterError> {
    if value.as_object().is_some_and(serde_json::Map::is_empty) {
        return Err(bad("$.usage", "usage is missing"));
    }
    keys(
        value,
        &[
            "input_tokens",
            "output_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
            "output_tokens_details",
            "iterations",
            "fallback_credit",
            "cache_creation",
            "inference_geo",
            "server_tool_use",
            "service_tier",
            "speed",
        ],
        "$.usage",
    )?;
    for key in [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ] {
        if (complete && matches!(key, "input_tokens" | "output_tokens"))
            || value.get(key).is_some_and(|v| !v.is_null())
        {
            count(&value[key], "$.usage")?;
        }
    }
    for (key, fields) in [
        (
            "cache_creation",
            ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"],
        ),
        (
            "server_tool_use",
            ["web_fetch_requests", "web_search_requests"],
        ),
    ] {
        if let Some(nested) = value.get(key).filter(|v| !v.is_null()) {
            keys(nested, &fields, "$.usage")?;
            for field in fields {
                count(&nested[field], "$.usage")?;
            }
        }
    }
    if let Some(details) = value.get("output_tokens_details").filter(|v| !v.is_null()) {
        keys(
            details,
            &["thinking_tokens"],
            "$.usage.output_tokens_details",
        )?;
        count(&details["thinking_tokens"], "$.usage.output_tokens_details")?;
    }
    optional_string(&value["inference_geo"], "$.usage.inference_geo")?;
    if !value["service_tier"].is_null()
        && !matches!(
            value["service_tier"].as_str(),
            Some("standard" | "priority" | "batch")
        )
    {
        return Err(bad("$.usage.service_tier", "unknown service tier"));
    }
    if !value["speed"].is_null() && !matches!(value["speed"].as_str(), Some("standard" | "fast")) {
        return Err(bad("$.usage.speed", "unknown speed"));
    }
    validate_messages_fallback_usage(value)
}
fn metadata(value: &Value) -> Result<(), RouterError> {
    for key in ["container", "diagnostics", "input_transformations"] {
        if value.get(key).is_some_and(|v| !v.is_null()) {
            return Err(bad("$.response", "unsupported native policy metadata"));
        }
    }
    if let Some(context) = value.get("context_management").filter(|v| !v.is_null()) {
        keys(context, &["applied_edits"], "$.context_management")?;
        if !context["applied_edits"]
            .as_array()
            .is_some_and(Vec::is_empty)
        {
            return Err(bad(
                "$.context_management",
                "native edits are not installed",
            ));
        }
    }
    Ok(())
}
fn block(value: &Value, starting: bool) -> Result<(), RouterError> {
    let fields: &[&str] = match value["type"].as_str() {
        Some("text") => &["type", "text", "citations"],
        Some("thinking") => &["type", "thinking", "signature"],
        Some("redacted_thinking") => &["type", "data"],
        Some("tool_use") => &["type", "id", "name", "input", "caller", "toolset_name"],
        Some("fallback") => &["type", "from", "to", "trigger"],
        _ => return Err(bad("$.content", "unsupported native policy content")),
    };
    keys(value, fields, "$.content")?;
    match value["type"].as_str().unwrap_or("") {
        "text" => {
            if !value["text"].is_string() {
                return Err(bad("$.content.text", "expected string"));
            }
            if !value["citations"].is_null()
                && !value["citations"]
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_object))
            {
                return Err(bad("$.content.citations", "expected citations"));
            }
        }
        "thinking" => {
            if !value["thinking"].is_string()
                || (!starting && value["signature"].as_str().is_none_or(|s| s.is_empty()))
            {
                return Err(bad("$.content.thinking", "invalid signed thinking"));
            }
        }
        "redacted_thinking" => {
            if value["data"].as_str().is_none_or(|s| s.is_empty()) {
                return Err(bad("$.content.data", "missing redacted state"));
            }
        }
        "tool_use" => {
            for key in ["id", "name"] {
                if value[key].as_str().is_none_or(|s| s.is_empty()) {
                    return Err(bad("$.content.tool_use", "missing tool identity"));
                }
            }
            object(&value["input"], "$.content.input")?;
            super::messages_policy::validate_tool_use_metadata(value, "$.content")?;
        }
        "fallback" => super::messages_policy::validate_messages_fallback_block(value)?,
        _ => unreachable!(),
    }
    Ok(())
}
fn stop(value: &Value) -> Result<(), RouterError> {
    if !value["stop_reason"].is_null()
        && !matches!(
            value["stop_reason"].as_str(),
            Some(
                "end_turn"
                    | "max_tokens"
                    | "stop_sequence"
                    | "tool_use"
                    | "pause_turn"
                    | "refusal"
                    | "model_context_window_exceeded"
                    | "schema_enforcement_failed"
            )
        )
    {
        return Err(bad("$.stop_reason", "unknown stop reason"));
    }
    if value["stop_reason"] == "stop_sequence" {
        if value["stop_sequence"].as_str().is_none_or(|s| s.is_empty()) {
            return Err(bad("$.stop_sequence", "missing stop sequence"));
        }
    } else if !value["stop_sequence"].is_null() {
        return Err(bad("$.stop_sequence", "unexpected stop sequence"));
    }
    validate_messages_refusal_details(&value["stop_details"], &value["stop_reason"])
}
fn message(value: &Value, starting: bool) -> Result<(), RouterError> {
    keys(
        value,
        &[
            "id",
            "type",
            "role",
            "model",
            "stop_reason",
            "stop_sequence",
            "stop_details",
            "container",
            "content",
            "usage",
            "context_management",
            "diagnostics",
            "input_transformations",
        ],
        "$",
    )?;
    for field in ["id", "model"] {
        if value[field].as_str().is_none_or(|s| s.is_empty()) {
            return Err(bad("$.message", "missing message identity"));
        }
    }
    if value["role"] != "assistant" || value.get("type").is_some_and(|v| v != "message") {
        return Err(bad("$.message", "invalid message identity"));
    }
    for entry in value["content"]
        .as_array()
        .ok_or_else(|| bad("$.content", "expected array"))?
    {
        block(entry, starting)?;
    }
    usage(&value["usage"], true)?;
    stop(value)?;
    metadata(value)
}
/// Check all fields before an engine-owned native policy projection exposes provider bytes.
pub fn validate_messages_policy_response(raw: &Value, stream: bool) -> Result<(), RouterError> {
    if !stream {
        return message(raw, false);
    }
    match raw["type"].as_str() {
        Some("message_start") => {
            keys(raw, &["type", "message"], "$.event")?;
            message(&raw["message"], true)
        }
        Some("content_block_start") => {
            keys(raw, &["type", "index", "content_block"], "$.event")?;
            count(&raw["index"], "$.index")?;
            block(&raw["content_block"], true)
        }
        Some("content_block_delta") => {
            keys(raw, &["type", "index", "delta"], "$.event")?;
            count(&raw["index"], "$.index")?;
            let delta = &raw["delta"];
            let field = match delta["type"].as_str() {
                Some("text_delta") => "text",
                Some("thinking_delta") => "thinking",
                Some("signature_delta") => "signature",
                Some("input_json_delta") => "partial_json",
                Some("citations_delta") => "citation",
                _ => return Err(bad("$.delta", "unsupported native delta")),
            };
            keys(delta, &["type", field], "$.delta")?;
            if field == "citation" {
                object(&delta[field], "$.delta.citation")?;
            } else if !delta[field].is_string() {
                return Err(bad("$.delta", "expected string"));
            }
            Ok(())
        }
        Some("content_block_stop") => {
            keys(raw, &["type", "index"], "$.event")?;
            count(&raw["index"], "$.index")
        }
        Some("message_delta") => {
            keys(
                raw,
                &["type", "delta", "usage", "context_management"],
                "$.event",
            )?;
            keys(
                &raw["delta"],
                &["stop_reason", "stop_sequence", "stop_details", "container"],
                "$.delta",
            )?;
            stop(&raw["delta"])?;
            metadata(&raw["delta"])?;
            metadata(raw)?;
            usage(&raw["usage"], false)
        }
        Some("message_stop") => keys(raw, &["type"], "$.event"),
        Some("ping" | "error") => Ok(()),
        _ => Err(bad("$.event", "unsupported native event")),
    }
}
