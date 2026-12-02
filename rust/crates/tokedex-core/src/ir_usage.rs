//! Provider usage semantics shared by buffered and streaming decoding.
use super::*;
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawProviderUsageSnapshot {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub answer_tokens: Option<u64>,
    pub accepted_prediction_tokens: Option<u64>,
    pub rejected_prediction_tokens: Option<u64>,
    pub tool_use_tokens: Option<u64>,
    pub extensions: Option<WireExtensions>,
}
/// Where usage records a provider count that normalization corrected.
pub const USAGE_DISCLOSURE_EXTENSION: &str = "tokedex.usage";
pub fn normalize_provider_usage(
    raw: &RawProviderUsageSnapshot,
    profile: &Value,
) -> Result<Usage, RouterError> {
    let add = |a: u64, b: u64| {
        a.checked_add(b)
            .ok_or_else(|| invalid("$.usage", "token count overflow"))
    };
    let cached = raw.cached_tokens.unwrap_or(0);
    let write = raw.cache_write_tokens.unwrap_or(0);
    let mut reasoning = raw.reasoning_tokens.unwrap_or(0);
    let input = if profile["usage"]["inputTokens"] == "cache_exclusive" {
        add(add(raw.input_tokens.unwrap_or(0), cached)?, write)?
    } else {
        raw.input_tokens.unwrap_or(0)
    };
    let reported = raw.output_tokens.unwrap_or(0);
    let output = match profile["usage"]["outputTokens"].as_str() {
        Some("reasoning_inclusive") => reported,
        Some("reasoning_exclusive") => add(reported, reasoning)?,
        Some("infer_from_total") => {
            let bundled = add(input, reported)?;
            let additive = add(bundled, reasoning)?;
            match raw.total_tokens {
                Some(total) if total == bundled => reported,
                Some(total) if total == additive => add(reported, reasoning)?,
                None if reasoning == 0 => reported,
                _ => {
                    return Err(invalid(
                        "$.usage.totalTokens",
                        "inconsistent or missing reasoning total",
                    ));
                }
            }
        }
        _ => {
            return Err(invalid(
                "$.profile.usage",
                "unrecognized output token semantics",
            ));
        }
    };
    let total = add(input, output)?;
    if raw.total_tokens.is_some_and(|reported| reported != total) {
        return Err(invalid(
            "$.usage.totalTokens",
            "inconsistent reported total",
        ));
    }
    // A host that cuts generation off at the cap can count a few more reasoning tokens than it
    // generated. With no answer count to contradict it, reasoning is clamped to the output it is
    // part of, and the provider's figure is kept as a disclosure; every other count stays as sent.
    let overcounted =
        raw.answer_tokens.is_none() && raw.reasoning_tokens.is_some() && reasoning > output;
    if overcounted {
        reasoning = output;
    }
    let answer =
        if let Some(answer) = raw.answer_tokens {
            Some(answer)
        } else if raw.reasoning_tokens.is_some() {
            Some(output.checked_sub(reasoning).ok_or_else(|| {
                invalid("$.usage.outputTokensDetails", "reasoning exceeds output")
            })?)
        } else {
            None
        };
    if add(cached, write)? > input
        || raw.tool_use_tokens.unwrap_or(0) > input
        || add(reasoning, answer.unwrap_or(0))? > output
        || add(
            raw.accepted_prediction_tokens.unwrap_or(0),
            raw.rejected_prediction_tokens.unwrap_or(0),
        )? > output
    {
        return Err(invalid("$.usage", "token details exceed normalized totals"));
    }
    let mut value =
        serde_json::json!({"inputTokens":input,"outputTokens":output,"totalTokens":total});
    let mut input_details = JsonObject::new();
    let mut output_details = JsonObject::new();
    for (key, count) in [
        ("cachedTokens", raw.cached_tokens),
        ("cacheWriteTokens", raw.cache_write_tokens),
        ("toolUseTokens", raw.tool_use_tokens),
    ] {
        if let Some(count) = count {
            input_details.insert(key.into(), count.into());
        }
    }
    for (key, count) in [
        ("reasoningTokens", raw.reasoning_tokens.map(|_| reasoning)),
        ("answerTokens", answer),
        ("acceptedPredictionTokens", raw.accepted_prediction_tokens),
        ("rejectedPredictionTokens", raw.rejected_prediction_tokens),
    ] {
        if let Some(count) = count {
            output_details.insert(key.into(), count.into());
        }
    }
    if !input_details.is_empty() {
        value["inputTokensDetails"] = Value::Object(input_details);
    }
    if !output_details.is_empty() {
        value["outputTokensDetails"] = Value::Object(output_details);
    }
    if let Some(extensions) = &raw.extensions {
        value["extensions"] = serde_json::to_value(extensions)
            .map_err(|_| invalid("$.usage.extensions", "invalid extensions"))?;
    }
    if overcounted {
        if !value["extensions"].is_object() {
            value["extensions"] = serde_json::json!({});
        }
        value["extensions"][USAGE_DISCLOSURE_EXTENSION] =
            serde_json::json!({"reportedReasoningTokens": raw.reasoning_tokens});
    }
    let usage: Usage =
        serde_json::from_value(value).map_err(|_| invalid("$.usage", "invalid usage"))?;
    validate_usage(&usage)?;
    Ok(usage)
}
pub struct ProviderUsageAccumulator {
    profile: Value,
    raw: RawProviderUsageSnapshot,
}
impl ProviderUsageAccumulator {
    pub fn new(profile: Value) -> Self {
        Self {
            profile,
            raw: RawProviderUsageSnapshot::default(),
        }
    }
    pub fn apply(&mut self, next: RawProviderUsageSnapshot) -> Result<Usage, RouterError> {
        let delta = self.profile["usage"]["streaming"] == "delta";
        let has_input = next.input_tokens.is_some() || next.output_tokens.is_some();
        let has_total = next.total_tokens.is_some();
        let mut current =
            serde_json::to_value(&self.raw).map_err(|_| invalid("$.usage", "invalid snapshot"))?;
        let incoming =
            serde_json::to_value(&next).map_err(|_| invalid("$.usage", "invalid snapshot"))?;
        for (key, value) in incoming.as_object().into_iter().flatten() {
            if value.is_null() {
                continue;
            }
            let value = if delta && key != "extensions" {
                Value::from(
                    current[key]
                        .as_u64()
                        .unwrap_or(0)
                        .checked_add(
                            value
                                .as_u64()
                                .ok_or_else(|| invalid("$.usage", "invalid count"))?,
                        )
                        .ok_or_else(|| invalid("$.usage", "count overflow"))?,
                )
            } else {
                value.clone()
            };
            current[key] = value;
        }
        if !delta && !has_total && has_input {
            current["totalTokens"] = Value::Null;
        }
        let raw =
            serde_json::from_value(current).map_err(|_| invalid("$.usage", "invalid snapshot"))?;
        let usage = normalize_provider_usage(&raw, &self.profile)?;
        self.raw = raw;
        Ok(usage)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cache_and_reasoning_are_counted_once() {
        let profile = json!({"usage":{"inputTokens":"cache_exclusive","outputTokens":"reasoning_exclusive","streaming":"cumulative"}});
        let mut state = ProviderUsageAccumulator::new(profile);
        let usage = state
            .apply(RawProviderUsageSnapshot {
                input_tokens: Some(3),
                cached_tokens: Some(2),
                output_tokens: Some(4),
                reasoning_tokens: Some(1),
                total_tokens: Some(10),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(usage.input_tokens, 5);
        assert_eq!(usage.output_tokens, 5);
        let later = state
            .apply(RawProviderUsageSnapshot {
                output_tokens: Some(6),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(later.total_tokens, 12);
    }
    #[test]
    fn infer_total_rejects_ambiguous_reasoning() {
        let profile =
            json!({"usage":{"inputTokens":"cache_inclusive","outputTokens":"infer_from_total"}});
        assert!(
            normalize_provider_usage(
                &RawProviderUsageSnapshot {
                    reasoning_tokens: Some(1),
                    ..Default::default()
                },
                &profile
            )
            .is_err()
        );
    }
}
