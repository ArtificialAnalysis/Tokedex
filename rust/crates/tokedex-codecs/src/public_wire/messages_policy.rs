//! Native-only controls retained by an invocation-local Messages snapshot.
use super::{
    MessagesRequestSnapshot, RouterError, bad,
    messages::{cache_marker, decode_native_messages},
    object, serial,
};
use crate::shared::inert_fields::without_inert_fields;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::LazyLock;

static INERT_FIELDS: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "cache_control": [null],
        "container": [null],
        "context_management": [null, {"edits": []}],
        "fallback_credit_token": [null],
        "fallbacks": [null, []],
        "inference_geo": [null],
        "mcp_servers": [[]],
        "metadata": [null, {}],
        "service_tier": [null, "auto"],
        "speed": [null, "standard"],
        "top_k": [null],
    })
});

/// What a Messages body asks for, for the checks and translations that refuse a field. A Messages
/// provider still gets the body as sent.
pub(super) fn asked(body: &Value) -> Cow<'_, Value> {
    without_inert_fields(Cow::Borrowed(body), &INERT_FIELDS)
}

pub(crate) fn validate_messages_fallback_block(block: &Value) -> Result<(), RouterError> {
    keys(
        block,
        &["type", "from", "to", "trigger"],
        "$.content.fallback",
    )?;
    for field in ["from", "to"] {
        keys(&block[field], &["model"], "$.content.fallback")?;
        if block[field]["model"]
            .as_str()
            .is_none_or(|model| model.is_empty())
        {
            return Err(bad(
                "$.content.fallback",
                "fallback model identity is required",
            ));
        }
    }
    keys(
        &block["trigger"],
        &["type", "category"],
        "$.content.fallback.trigger",
    )?;
    if block["trigger"]["type"] != "refusal" {
        return Err(bad(
            "$.content.fallback.trigger",
            "unsupported fallback trigger",
        ));
    }
    if block["trigger"].get("category").is_none() {
        return Err(bad(
            "$.content.fallback.trigger",
            "fallback category is required",
        ));
    }
    choice(
        &block["trigger"]["category"],
        &[
            "cyber",
            "cryptanalysis",
            "bio",
            "frontier_llm",
            "reasoning_extraction",
            "general_harms",
        ],
        "$.content.fallback.trigger.category",
    )
}

/// Validated provider-managed fallback intent. Credit token bytes stay in the snapshot.
#[derive(Clone, Copy, Debug)]
pub enum MessagesFallbackIntent<'a> {
    /// Explicit ordered provider model targets.
    Named(&'a [Value]),
    /// Delegation to the provider's reviewed default policy.
    Default,
    /// A provider-owned credited retry.
    Credit,
}

fn active(value: &Value, key: &str) -> bool {
    value.get(key).is_some_and(|value| !value.is_null())
}
pub(super) fn protected_controls(value: &Value) -> bool {
    let value = &*asked(value);
    active(value, "fallbacks")
        || active(value, "fallback_credit_token")
        || value["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|message| message.get("output_config").is_some())
}
pub(super) fn validate_tool_use_metadata(value: &Value, path: &str) -> Result<(), RouterError> {
    if let Some(caller) = value.get("caller") {
        let caller_path = format!("{path}.caller");
        if let Some(key) = object(caller, &caller_path)?
            .keys()
            .find(|key| *key != "type")
        {
            return Err(bad(
                &format!("{caller_path}.{key}"),
                "parameter is not installed on this gateway",
            ));
        }
        if caller["type"] != "direct" {
            return Err(bad(&caller_path, "expected direct caller metadata"));
        }
    }
    if !value["toolset_name"].is_null() {
        return Err(bad(
            &format!("{path}.toolset_name"),
            "only null toolset metadata is admitted",
        ));
    }
    Ok(())
}

pub(super) fn keys(value: &Value, allowed: &[&str], path: &str) -> Result<(), RouterError> {
    if object(value, path)?
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return Err(bad(path, "unsupported native policy field"));
    }
    Ok(())
}
fn choice(value: &Value, allowed: &[&str], path: &str) -> Result<(), RouterError> {
    if !value.is_null() && !value.as_str().is_some_and(|value| allowed.contains(&value)) {
        return Err(bad(path, "unsupported native policy value"));
    }
    Ok(())
}
fn number(value: &Value, minimum: f64, path: &str) -> Result<(), RouterError> {
    if !value.is_null()
        && !value
            .as_f64()
            .is_some_and(|value| value.is_finite() && value >= minimum)
    {
        return Err(bad(path, "expected a finite bounded number"));
    }
    Ok(())
}
pub(super) fn validate_message_effort(message: &Value) -> Result<(), RouterError> {
    if let Some(config) = message.get("output_config") {
        if message["role"] != "system" {
            return Err(bad(
                "$.messages.output_config",
                "only system messages carry per-message effort",
            ));
        }
        keys(config, &["effort"], "$.messages.output_config")?;
        if config["effort"].is_null() {
            return Err(bad("$.messages.output_config.effort", "effort is required"));
        }
        choice(
            &config["effort"],
            &["low", "medium", "high", "xhigh", "max"],
            "$.messages.output_config.effort",
        )?;
    }
    Ok(())
}
pub(super) fn validate_controls(body: &Value) -> Result<(), RouterError> {
    if active(body, "fallbacks") && body["fallbacks"] != "default" {
        let entries = body["fallbacks"]
            .as_array()
            .filter(|entries| entries.len() <= 3)
            .ok_or_else(|| {
                bad(
                    "$.fallbacks",
                    "expected default or at most three target entries",
                )
            })?;
        let mut seen = BTreeSet::new();
        for (index, entry) in entries.iter().enumerate() {
            let path = format!("$.fallbacks[{index}]");
            keys(
                entry,
                &["model", "max_tokens", "thinking", "output_config", "speed"],
                &path,
            )?;
            let model = entry["model"]
                .as_str()
                .filter(|model| !model.is_empty())
                .ok_or_else(|| bad(&path, "target requires a nonempty model"))?;
            if !seen.insert(model) {
                return Err(bad(&path, "duplicate fallback model"));
            }
            number(&entry["max_tokens"], 0.0, &format!("{path}.max_tokens"))?;
            choice(
                &entry["speed"],
                &["standard", "fast"],
                &format!("{path}.speed"),
            )?;
            if let Some(thinking) = entry.get("thinking").filter(|value| !value.is_null()) {
                let at = format!("{path}.thinking");
                keys(
                    thinking,
                    &["type", "budget_tokens", "display", "block_binding"],
                    &at,
                )?;
                choice(
                    &thinking["type"],
                    &["enabled", "adaptive", "disabled", "between_tools"],
                    &at,
                )?;
                if thinking["type"].is_null() {
                    return Err(bad(&at, "thinking type is required"));
                }
                if thinking["type"] == "enabled" {
                    if thinking["budget_tokens"].is_null() {
                        return Err(bad(&at, "enabled thinking requires a budget"));
                    }
                    number(&thinking["budget_tokens"], 1024.0, &at)?;
                } else if thinking.get("budget_tokens").is_some() {
                    return Err(bad(&at, "budget requires enabled thinking"));
                }
                if let Some(binding) = thinking.get("block_binding").filter(|v| !v.is_null()) {
                    keys(binding, &["prefix_mismatch_behavior"], &at)?;
                    choice(
                        &binding["prefix_mismatch_behavior"],
                        &["error", "drop_block"],
                        &at,
                    )?;
                }
                choice(
                    &thinking["display"],
                    &["summarized", "omitted", "updates"],
                    &at,
                )?;
            }
            if let Some(output) = entry.get("output_config").filter(|value| !value.is_null()) {
                let at = format!("{path}.output_config");
                keys(output, &["effort", "format", "task_budget"], &at)?;
                choice(
                    &output["effort"],
                    &["low", "medium", "high", "xhigh", "max"],
                    &at,
                )?;
                if let Some(format) = output.get("format").filter(|value| !value.is_null()) {
                    keys(format, &["type", "schema"], &at)?;
                    if format["type"] != "json_schema" {
                        return Err(bad(&at, "expected json_schema format"));
                    }
                    object(&format["schema"], &at)?;
                }
                if let Some(budget) = output.get("task_budget").filter(|value| !value.is_null()) {
                    keys(budget, &["type", "total", "remaining"], &at)?;
                    if budget["type"] != "tokens" {
                        return Err(bad(&at, "expected token task budget"));
                    }
                    if budget["total"].is_null() {
                        return Err(bad(&at, "task budget requires a total"));
                    }
                    number(&budget["total"], 1024.0, &at)?;
                    number(&budget["remaining"], 0.0, &at)?;
                }
            }
        }
    }
    if active(body, "fallback_credit_token") {
        if active(body, "fallbacks") {
            return Err(bad(
                "$.fallback_credit_token",
                "credit cannot combine with active fallbacks",
            ));
        }
        let credit = &body["fallback_credit_token"];
        if !credit.is_string() {
            keys(credit, &["token", "mode"], "$.fallback_credit_token")?;
            if !credit["token"]
                .as_str()
                .is_some_and(|token| !token.is_empty() && token.len() <= 2048)
            {
                return Err(bad(
                    "$.fallback_credit_token.token",
                    "expected a token of length 1..2048",
                ));
            }
            choice(
                &credit["mode"],
                &["strict", "best_effort"],
                "$.fallback_credit_token.mode",
            )?;
        }
    }
    Ok(())
}

impl MessagesRequestSnapshot {
    /// The native policy intent, after lexical validation.
    pub fn fallback_intent(&self) -> Option<MessagesFallbackIntent<'_>> {
        if self.body["fallbacks"] == "default" {
            Some(MessagesFallbackIntent::Default)
        } else if let Some(entries) = self.body["fallbacks"]
            .as_array()
            .filter(|entries| !entries.is_empty())
        {
            Some(MessagesFallbackIntent::Named(entries))
        } else if active(&self.body, "fallback_credit_token") {
            Some(MessagesFallbackIntent::Credit)
        } else {
            None
        }
    }
    /// The canonical declaration omits the search version. Compare the caller's
    /// wire tool with the version the Messages encoder emits.
    pub fn uses_basic_search(&self) -> bool {
        self.body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| tool["type"] == crate::canonical::MESSAGES_SEARCH_TOOL)
    }

    /// Whether the native history carries system-message effort overrides.
    pub fn has_message_effort(&self) -> bool {
        self.body["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|message| message.get("output_config").is_some())
    }
    /// Exact protected history, excluding the credit token and routing controls.
    pub fn witness_history(&self) -> (Value, Vec<Value>) {
        let mut prefix = json!({});
        for key in ["system", "tools"] {
            if let Some(value) = self.body.get(key) {
                prefix[key] = value.clone();
            }
        }
        (
            prefix,
            self.body["messages"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
        )
    }
    /// Credit values to redact from provider failures; never retain them in continuation leases.
    pub fn sensitive_policy_values(&self) -> Vec<String> {
        self.body["fallback_credit_token"]
            .as_str()
            .or_else(|| self.body["fallback_credit_token"]["token"].as_str())
            .map(str::to_owned)
            .into_iter()
            .collect()
    }
    pub(super) fn validate_policy_headers(&self) -> Result<(), RouterError> {
        let request = serial(&self.request)?;
        let betas = request["providerOptions"]["anthropic"]["betas"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        super::messages::require_thinking_display_beta(&self.body, &betas)?;
        if active(&self.body, "fallbacks") {
            if betas.iter().any(|beta| {
                beta.starts_with("server-side-fallback-")
                    && ![
                        "server-side-fallback-2026-06-01",
                        "server-side-fallback-2026-07-01",
                    ]
                    .contains(beta)
            }) {
                return Err(bad(
                    "$.headers.anthropic-beta",
                    "unsupported server-side fallback date",
                ));
            }
            if self.body["fallbacks"] == "default"
                && betas.contains(&"server-side-fallback-2026-06-01")
                && !betas.contains(&"server-side-fallback-2026-07-01")
            {
                return Err(bad(
                    "$.headers.anthropic-beta",
                    "default fallback requires July date",
                ));
            }
        }
        if self.body["fallback_credit_token"].is_object()
            && betas
                .iter()
                .any(|beta| beta.starts_with("fallback-credit-"))
            && !betas.contains(&"fallback-credit-2026-07-01")
        {
            return Err(bad(
                "$.headers.anthropic-beta",
                "object credit requires July date",
            ));
        }
        Ok(())
    }
    /// Required native beta tokens, preserving an explicitly selected supported date.
    pub fn policy_betas(&self, existing: &mut Vec<String>) -> Result<(), RouterError> {
        for (needed, prefix, value) in [
            (
                self.has_message_effort(),
                "mid-conversation-output-config-",
                "mid-conversation-output-config-2026-07-01",
            ),
            (
                active(&self.body, "fallbacks"),
                "server-side-fallback-",
                "server-side-fallback-2026-07-01",
            ),
            (
                active(&self.body, "fallback_credit_token"),
                "fallback-credit-",
                "fallback-credit-2026-07-01",
            ),
        ] {
            if needed
                && !existing.iter().any(|beta| {
                    if prefix == "mid-conversation-output-config-" {
                        beta == value
                    } else {
                        beta.starts_with(prefix)
                    }
                })
            {
                existing.push(value.into());
            }
        }
        if existing.len() > 16 {
            return Err(bad(
                "$.headers.anthropic-beta",
                "required betas exceed header capacity",
            ));
        }
        Ok(())
    }
    /// Analyze one target's effective controls, retaining the original transport bytes privately.
    pub fn fallback_request(
        &self,
        index: usize,
        primary_maximum: &serde_json::Number,
    ) -> Result<Value, RouterError> {
        let entry = self.body["fallbacks"]
            .as_array()
            .and_then(|entries| entries.get(index))
            .ok_or_else(|| bad("$.fallbacks", "missing selected fallback"))?;
        let path = format!("$.fallbacks[{index}]");
        keys(
            &asked(&self.body),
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
                "thinking",
                "output_config",
                "metadata",
                "context_management",
                "fallbacks",
            ],
            &path,
        )?;
        let mut effective = self.body.clone();
        for key in ["max_tokens", "thinking", "output_config", "speed"] {
            if let Some(value) = entry.get(key) {
                if value.is_null() {
                    return Err(bad(&path, "null override has no defined effective control"));
                }
                if matches!(key, "thinking" | "output_config")
                    && self.body[key]
                        .as_object()
                        .is_some_and(|old| old.keys().any(|key| value.get(key).is_none()))
                {
                    return Err(bad(
                        &path,
                        "partial override has ambiguous native precedence",
                    ));
                }
                effective[key] = value.clone();
            }
        }
        if active(&effective, "speed") && effective["speed"] != "standard" {
            return Err(bad(&path, "fast fallback speed is not installed"));
        }
        if effective["output_config"]
            .as_object()
            .is_some_and(|value| value.values().any(Value::is_null))
        {
            return Err(bad(
                &path,
                "null output control has no defined effective value",
            ));
        }
        if effective["thinking"]["type"] == "between_tools"
            || effective["thinking"]["display"] == "updates"
            || active(&effective["thinking"], "block_binding")
            || active(&effective["output_config"], "task_budget")
        {
            return Err(bad(
                &path,
                "effective fallback control lacks installed capability",
            ));
        }
        if effective["context_management"]["edits"]
            .as_array()
            .is_some_and(|edits| !edits.is_empty())
        {
            return Err(bad(&path, "fallback context edits are not installed"));
        }
        fn cache_block(value: &Value) -> bool {
            cache_marker(value).is_some()
                || value["type"] == "tool_result"
                    && value["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(cache_block)
        }
        let cache = ["tools", "system"].iter().any(|field| {
            effective[*field]
                .as_array()
                .into_iter()
                .flatten()
                .any(cache_block)
        }) || effective["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|message| {
                message["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(cache_block)
            });
        if cache {
            return Err(bad(&path, "fallback cache controls are not installed"));
        }
        effective["model"] = entry["model"].clone();
        if !active(&effective, "max_tokens") {
            effective["max_tokens"] = json!(primary_maximum);
        }
        effective.as_object_mut().unwrap().remove("fallbacks");
        effective
            .as_object_mut()
            .unwrap()
            .remove("fallback_credit_token");
        serial(&decode_native_messages(&effective)?)
    }
}
