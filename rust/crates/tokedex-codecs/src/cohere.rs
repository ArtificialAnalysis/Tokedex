//! Cohere's v2 Chat API (`POST /v2/chat`) as a provider dialect.
//!
//! The TypeScript codec (`@tokedex/codecs/cohere`) is the reference; this port
//! follows its rules:
//! - `thinking` content blocks are a reasoning item's `content`, and
//!   `tool_plan` its `summary`. Both replay on the assistant turn they came
//!   from and stay apart; a caller's own summary replays as `tool_plan`. A
//!   model without a thinking mode refuses `thinking` in its history, and a
//!   public wire hands both carriers back as plain reasoning text, so a
//!   deployment that binds no reasoning replays every one as `tool_plan`.
//! - Thinking is set by a token budget only: `reasoning.budgetTokens` is sent
//!   as `thinking.token_budget`, and effort `none` turns thinking off. A named
//!   effort level has no carrier and is refused under every fidelity policy.
//!   Cohere refuses a budget above `max_tokens`, so one above
//!   `maxOutputTokens` is refused before sending.
//! - Citations ride the response's `cohere.chat` extension verbatim, buffered
//!   and streamed, and are never replayed.
//! - Only `providerOptions.other.cohere` is read, and only its checked native
//!   fields; every other provider's options are refused.
//! - Cohere takes no prompt-cache hint or breakpoint, Anthropic beta, message
//!   name, request metadata or context-management edit: best effort drops each,
//!   reported, and strict refuses it.
use crate::conversation_details::{Citations, Places, analyzed, carried};
use crate::message_name::Omits;
use crate::request_fields::{asks_nothing, unsent_field_issues};
use crate::request_issues::{CHAT, call_metadata_issue, original_image_detail_issues};
use crate::shared::unknown_event::carries_content;
use crate::shared::unknown_members::{COHERE as COHERE_PLACES, UnknownMembers};
use serde_json::{Map, Value, json};
use tokedex_core::errors::{FidelityError, FidelityPhase, RouterError};
use tokedex_core::ir::RawProviderUsageSnapshot;
use tokedex_core::ir::{
    Fidelity, FidelityIssue, FidelityPolicy, FidelityReport, apply_provider_degradations,
    canonical_item_id_kind, create_canonical_id, normalize_provider_usage,
};

pub const COHERE: &str = "cohere.chat";
pub const COHERE_CHAT_EXTENSION: &str = "cohere.chat";
/// The contract a deployment of a Cohere reasoning model binds.
pub const REASONING_CONTRACT: &str = "behavior.cohere.chat.reasoning.v1";
pub const PROVIDER: &str = "cohere";
const TARGET: &str = "Cohere's Chat API";
pub const EFFORT_CODE: &str = "provider.fidelity.cohere.reasoning_effort";
pub const REPLAYED_CITATIONS_CODE: &str = "provider.cohere.replayed_citations_omitted";
pub const PROMPT_CACHE_HINT_OMITTED: &str = "provider.degradation.cohere.prompt_cache_hint_omitted";
pub const PUBLIC_BETA_OMITTED: &str = "provider.degradation.cohere.public_beta_omitted";
pub const CACHE_CONTROL_OMITTED: &str = "provider.degradation.cohere.cache_control_omitted";
pub const MESSAGE_NAME_OMITTED: &str = "provider.degradation.cohere.message_name_omitted";
pub const UNKNOWN_FIELD_OMITTED: &str = "provider.degradation.cohere.unknown_field_omitted";
pub const REQUEST_METADATA_OMITTED: &str = "provider.degradation.cohere.request_metadata_omitted";
pub const CONTEXT_MANAGEMENT_NOOP: &str = "provider.degradation.cohere.context_management_noop";
const PROMPT_CACHE_FEATURE: &str = "prompt_cache.transport_hint";
const PUBLIC_BETA_FEATURE: &str = "request.anthropic_beta";
const CACHE_CONTROL_FEATURE: &str = "prompt_cache.breakpoint";
const REQUEST_METADATA_FEATURE: &str = "request.metadata";
const CONTEXT_MANAGEMENT_FEATURE: &str = "request.context_management";
const EFFORT_REASON: &str = "Cohere sets thinking by a token budget only, so a reasoning effort level is refused under every fidelity policy: set reasoning.budgetTokens, or effort \"none\" to turn thinking off.";
const STOP_SEQUENCE_LIMIT: usize = 5;
const TOP_K_MAX: i64 = 500;

/// The request fields this codec reads; any other field that is set is refused.
/// The first three are never sent: `analyze` reports them to be dropped.
const READ: &[&str] = &[
    "promptCache",
    "metadata",
    "contextManagement",
    "model",
    "input",
    "instructions",
    "stream",
    "streamOptions",
    "temperature",
    "topP",
    "topK",
    "maxOutputTokens",
    "stop",
    "seed",
    "frequencyPenalty",
    "presencePenalty",
    "tools",
    "toolChoice",
    "text",
    "reasoning",
    "parallelToolCalls",
    "candidateCount",
    "providerOptions",
    // A raw Responses field there is refused by name. Another API's asks Cohere for nothing.
    "extensions",
    "fidelity",
];

pub fn profile() -> Value {
    json!({
        "id": "cohere-chat-default",
        "provider": PROVIDER,
        "dialect": COHERE,
        "capabilities": {
            "text": "native", "multimodal": "native", "reasoning": "lossless_transform",
            "function_tools": "native", "structured_output": "native", "streaming": "native"
        },
        "usage": {"inputTokens": "cache_inclusive", "outputTokens": "infer_from_total", "streaming": "cumulative"},
        "functionInputSchema": {"presence": "optional", "nullability": "non_null", "topLevel": "general_json_schema"},
        "reasoningEffort": {"named": ["none"]},
        "degradations": [{
            "code": PROMPT_CACHE_HINT_OMITTED,
            "when": {"all": [PROMPT_CACHE_FEATURE]},
            "path": "$.promptCache",
            "feature": "prompt cache transport hint",
            "action": "omit",
            "semantic": "advisory",
            "source": PROMPT_CACHE_FEATURE,
            "target": "provider_default",
            "reason": "Cohere's Chat API takes no prompt-cache hint, so the hint is dropped and the request is sent without it."
        }, {
            "code": PUBLIC_BETA_OMITTED,
            "when": {"all": [PUBLIC_BETA_FEATURE]},
            "path": "$.providerOptions.anthropic.betas",
            "feature": "Anthropic beta header",
            "action": "omit",
            "semantic": "advisory",
            "source": PUBLIC_BETA_FEATURE,
            "target": "provider_default",
            "reason": "Cohere's Chat API has no carrier for any anthropic-beta value, so every requested value is dropped."
        }, {
            "code": CACHE_CONTROL_OMITTED,
            "when": {"all": [CACHE_CONTROL_FEATURE]},
            "path": "$.promptCacheBreakpoint",
            "feature": "prompt-cache breakpoint",
            "action": "omit",
            "semantic": "advisory",
            "source": CACHE_CONTROL_FEATURE,
            "target": "provider_default",
            "reason": "Cohere's Chat API has no carrier for a caller-placed prompt-cache breakpoint, so every breakpoint is dropped and the provider caches as it would without one."
        }, crate::message_name::degradation(MESSAGE_NAME_OMITTED, TARGET),
            crate::unknown_fields::degradation(UNKNOWN_FIELD_OMITTED, TARGET),
            crate::conversation_details::degradation(PROVIDER, TARGET), {
            "code": REQUEST_METADATA_OMITTED,
            "when": {"all": [REQUEST_METADATA_FEATURE]},
            "path": "$.metadata",
            "feature": "request metadata",
            "action": "omit",
            "semantic": "advisory",
            "source": REQUEST_METADATA_FEATURE,
            "target": "provider_default",
            "reason": "Cohere's Chat API has no request-metadata carrier, so the label is dropped rather than forwarded."
        }, {
            "code": CONTEXT_MANAGEMENT_NOOP,
            "when": {"all": [CONTEXT_MANAGEMENT_FEATURE]},
            "path": "$.contextManagement",
            "feature": "context management edits",
            "action": "omit",
            "semantic": "operational",
            "source": CONTEXT_MANAGEMENT_FEATURE,
            "target": "provider_default",
            "reason": "Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear."
        }]
    })
}

/// What the request carries that Cohere never sends: each drop's feature, with
/// the issue strict refuses it by.
fn omissions(request: &Value) -> Vec<(&'static str, FidelityIssue)> {
    let drop = |present: bool, feature, code: &str, path, label| {
        present.then(|| {
            let mut dropped = issue(path, label, None);
            dropped.code = Some(code.into());
            (feature, dropped)
        })
    };
    [
        drop(
            !request["promptCache"].is_null(),
            PROMPT_CACHE_FEATURE,
            PROMPT_CACHE_HINT_OMITTED,
            "$.promptCache",
            "promptCache",
        ),
        drop(
            !arr(&request["providerOptions"]["anthropic"]["betas"]).is_empty(),
            PUBLIC_BETA_FEATURE,
            PUBLIC_BETA_OMITTED,
            "$.providerOptions.anthropic.betas",
            "Anthropic beta header",
        ),
        drop(
            crate::foreign_cache::present(request, true),
            CACHE_CONTROL_FEATURE,
            CACHE_CONTROL_OMITTED,
            "$.promptCacheBreakpoint",
            "prompt-cache breakpoint",
        ),
        crate::message_name::issue(request, MESSAGE_NAME_OMITTED, TARGET, Omits::All)
            .map(|dropped| (crate::message_name::FEATURE, dropped)),
        drop(
            !request["metadata"].is_null(),
            REQUEST_METADATA_FEATURE,
            REQUEST_METADATA_OMITTED,
            "$.metadata",
            "metadata",
        ),
        drop(
            !asks_nothing("contextManagement", &request["contextManagement"]),
            CONTEXT_MANAGEMENT_FEATURE,
            CONTEXT_MANAGEMENT_NOOP,
            "$.contextManagement",
            "contextManagement",
        ),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// TypeScript finds these fields as it reads the request through its Chat codec, so the message
/// names that API.
fn unknown_field_issue(request: &Value) -> Option<FidelityIssue> {
    let chat = crate::item_status::target(CHAT).0;
    crate::unknown_fields::conversation_issue(request, UNKNOWN_FIELD_OMITTED, chat, COHERE)
}

fn issue(path: &str, feature: &str, reason: Option<&str>) -> FidelityIssue {
    FidelityIssue {
        code: None,
        path: path.into(),
        related_paths: None,
        feature: feature.into(),
        fidelity: Fidelity::Unsupported,
        reason: reason.map(str::to_owned),
        provider_profile_id: None,
    }
}

fn related(mut value: FidelityIssue, paths: &[&str]) -> FidelityIssue {
    value.related_paths = Some(paths.iter().map(|path| (*path).to_owned()).collect());
    value
}

fn refuse(path: &str, feature: &str, reason: Option<&str>) -> RouterError {
    FidelityError::new(vec![issue(path, feature, reason)], FidelityPhase::Request).into()
}

fn obj(value: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    value
        .as_object()
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

fn arr(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn int_in(value: &Value, low: i64, high: i64) -> bool {
    value.as_i64().is_some_and(|n| (low..=high).contains(&n)) && !value.is_f64()
}

fn native_option_ok(key: &str, value: &Value) -> Option<bool> {
    match key {
        "safety_mode" => Some(matches!(
            value.as_str(),
            Some("CONTEXTUAL" | "STRICT" | "OFF")
        )),
        "priority" => Some(int_in(value, 0, 999)),
        _ => None,
    }
}

fn replay_issues(request: &Value) -> Vec<FidelityIssue> {
    let mut issues = Vec::new();
    let mut cited = Vec::new();
    for root in ["instructions", "input"] {
        for (index, item) in arr(&request[root]).iter().enumerate() {
            let kind = item["type"].as_str().unwrap_or("message");
            if kind != "message" || item["role"] != "assistant" {
                continue;
            }
            for (part_index, part) in arr(&item["content"]).iter().enumerate() {
                if part["type"] != "output_text" {
                    continue;
                }
                let path = format!("$.{root}[{index}].content[{part_index}]");
                let annotations = arr(&part["annotations"]);
                let anthropic = annotations.iter().all(|annotation| {
                    annotation["type"] == "provider_citation"
                        && annotation["dialect"] == "anthropic.messages"
                });
                if !anthropic || !part["logprobs"].is_null() {
                    issues.push(issue(&path, "annotations/logprobs in replay", None));
                } else if !annotations.is_empty() {
                    cited.push(format!("{path}.annotations"));
                }
            }
        }
    }
    if let Some(first) = cited.first() {
        let replayed = if cited.len() == 1 {
            "one cited text is".to_owned()
        } else {
            format!("{} cited texts are", cited.len())
        };
        issues.push(FidelityIssue {
            code: Some(REPLAYED_CITATIONS_CODE.into()),
            path: first.clone(),
            related_paths: None,
            feature: "replayed citations".into(),
            fidelity: Fidelity::LosslessTransform,
            reason: Some(format!(
                "Cohere takes no citations in history, so {replayed} replayed without them."
            )),
            provider_profile_id: None,
        });
    }
    issues
}

/// Every refusal Cohere's carriers imply.
pub fn analyze(request: &Value) -> Vec<FidelityIssue> {
    // TypeScript shapes the request with the Chat encoder, which names these first.
    let mut issues: Vec<_> = ["instructions", "input"]
        .iter()
        .flat_map(|root| {
            arr(&request[*root])
                .iter()
                .enumerate()
                .filter_map(move |(index, item)| {
                    call_metadata_issue(item, &format!("$.{root}[{index}]"), COHERE)
                })
        })
        .take(1)
        .collect();
    issues.extend(original_image_detail_issues(
        request,
        "This Chat Completions host",
    ));
    let (chat, family) = crate::item_status::target(CHAT);
    issues.extend(crate::item_status::omitted_notes(
        request,
        family,
        chat,
        |_| true,
    ));
    issues.extend(crate::unknown_fields::setting_issues(request, chat));
    issues.extend(unknown_field_issue(request));
    let unencrypted = crate::canonical::encrypted_reasoning_requested(request);
    if unencrypted {
        let mut note = issue(
            "$.include",
            "encrypted reasoning request",
            Some("This route returns no encrypted reasoning item."),
        );
        note.code = Some("provider.openai_compatible.reasoning_not_encrypted".into());
        note.fidelity = Fidelity::Native;
        issues.push(note);
    }
    for (key, value) in obj(request) {
        if key == "include" && unencrypted {
            continue;
        }
        if !READ.contains(&key.as_str()) && !asks_nothing(key, value) {
            issues.push(issue(
                &format!("$.{key}"),
                &format!("request field {key}"),
                Some("Cohere's Chat API has no carrier for it."),
            ));
        }
    }
    issues.extend(unsent_field_issues(request, COHERE));
    // Raw fields for another API are not for this one.
    for (field, value) in obj(&request["extensions"][COHERE]) {
        if !value.is_null() {
            issues.push(issue(
                &format!("$.extensions.{COHERE}.{field}"),
                &format!("raw field {field}"),
                Some("Cohere is sent only the native fields in providerOptions.other.cohere."),
            ));
        }
    }
    if request["input"].is_object() {
        issues.push(issue(
            "$.input",
            "token IDs or prompt batches",
            Some("Cohere takes messages."),
        ));
    }
    for (parent, carried) in [("text", "format"), ("streamOptions", "includeUsage")] {
        for (key, value) in obj(&request[parent]) {
            if key != carried && !value.is_null() {
                issues.push(issue(
                    &format!("$.{parent}.{key}"),
                    &format!("{parent} {key}"),
                    None,
                ));
            }
        }
    }
    issues.extend(replay_issues(request));
    let options = obj(&request["providerOptions"]);
    // Anthropic betas alone are dropped, among the omissions.
    let betas_only = options
        .get("anthropic")
        .is_some_and(|value| obj(value).keys().all(|key| key == "betas"));
    for key in options
        .keys()
        .filter(|key| *key != "other" && !(*key == "anthropic" && betas_only))
    {
        issues.push(issue(
            &format!("$.providerOptions.{key}"),
            &format!("{key} provider options on Cohere"),
            None,
        ));
    }
    let other = obj(&request["providerOptions"]["other"]);
    for key in other.keys().filter(|key| *key != PROVIDER) {
        issues.push(issue(
            &format!("$.providerOptions.other.{key}"),
            &format!("{key} provider options on Cohere"),
            None,
        ));
    }
    if let Some(native) = other.get(PROVIDER) {
        match native.as_object() {
            None => issues.push(issue(
                "$.providerOptions.other.cohere",
                "native Cohere options",
                None,
            )),
            Some(native) => {
                for (key, value) in native {
                    let path = format!("$.providerOptions.other.cohere.{key}");
                    match native_option_ok(key, value) {
                        None => issues.push(issue(&path, &format!("native field {key}"), Some("Only safety_mode and priority may be set natively; the rest are written from canonical fields."))),
                        Some(false) => issues.push(issue(&path, &format!("native field {key}"), Some("The value is not one Cohere documents."))),
                        Some(true) if key == "safety_mode" && !arr(&request["tools"]).is_empty() => issues.push(related(issue(&path, "safety mode beside tools", Some("Cohere does not take safety_mode together with tools.")), &["$.tools"])),
                        Some(true) => {}
                    }
                }
            }
        }
    }
    let reasoning = &request["reasoning"];
    if reasoning.is_object() {
        let budget = &reasoning["budgetTokens"];
        let effort = &reasoning["effort"];
        let named = !effort.is_null() && effort != "none";
        if !budget.is_null() && !int_in(budget, 1, i64::MAX) {
            issues.push(issue(
                "$.reasoning.budgetTokens",
                "thinking token budget",
                Some("Cohere takes a positive integer thinking budget."),
            ));
        }
        let max_tokens = &request["maxOutputTokens"];
        if int_in(budget, 1, i64::MAX)
            && int_in(max_tokens, 1, i64::MAX)
            && budget.as_i64() > max_tokens.as_i64()
        {
            issues.push(related(
                issue(
                    "$.reasoning.budgetTokens",
                    "thinking budget above the output limit",
                    Some("Cohere refuses a thinking budget above max_tokens; set reasoning.budgetTokens at or below maxOutputTokens."),
                ),
                &["$.maxOutputTokens"],
            ));
        }
        if named && budget.is_null() {
            let mut refused = issue(
                "$.reasoning.effort",
                "reasoning effort level",
                Some(EFFORT_REASON),
            );
            refused.code = Some(EFFORT_CODE.into());
            issues.push(refused);
        }
        if effort == "none" && !budget.is_null() {
            issues.push(related(
                issue(
                    "$.reasoning.budgetTokens",
                    "thinking budget with thinking off",
                    None,
                ),
                &["$.reasoning.effort"],
            ));
        }
        if named && !budget.is_null() {
            issues.push(related(
                issue(
                    "$.reasoning.effort",
                    "reasoning effort beside a token budget",
                    Some("Cohere takes the budget alone; send one or the other."),
                ),
                &["$.reasoning.budgetTokens"],
            ));
        }
        let mode = &reasoning["mode"];
        if !mode.is_null() && !(mode == "manual" && !budget.is_null()) {
            issues.push(issue(
                "$.reasoning.mode",
                "reasoning mode",
                Some(
                    "Cohere has no reasoning mode; a manual budget is sent as thinking.token_budget.",
                ),
            ));
        }
        for field in ["summary", "context", "display", "includeThoughts"] {
            if !reasoning[field].is_null() {
                issues.push(issue(
                    &format!("$.reasoning.{field}"),
                    &format!("reasoning {field}"),
                    None,
                ));
            }
        }
    }
    if !request["topK"].is_null() && !int_in(&request["topK"], 0, TOP_K_MAX) {
        issues.push(issue(
            "$.topK",
            "top-k sampling",
            Some("Cohere's k is an integer from 0 to 500."),
        ));
    }
    if arr(&request["stop"]).len() > STOP_SEQUENCE_LIMIT {
        issues.push(issue("$.stop", "more than five stop sequences", None));
    }
    if request["toolChoice"].is_object() {
        issues.push(issue(
            "$.toolChoice",
            "named tool choice",
            Some("Cohere takes tool_choice REQUIRED or NONE only."),
        ));
    }
    let format = &request["text"]["format"];
    if format.is_object() && format["type"] != "text" && !arr(&request["tools"]).is_empty() {
        issues.push(related(
            issue(
                "$.text.format",
                "structured output beside tools",
                Some("Cohere refuses response_format together with tools."),
            ),
            &["$.tools"],
        ));
    }
    if request["parallelToolCalls"] == false {
        issues.push(issue("$.parallelToolCalls", "serial tool calls", None));
    }
    if !asks_nothing("candidateCount", &request["candidateCount"]) {
        issues.push(issue("$.candidateCount", "several candidates", None));
    }
    if request["streamOptions"]["includeUsage"] == false {
        issues.push(issue(
            "$.streamOptions.includeUsage",
            "usage left out of the stream",
            Some("Cohere always ends a stream with its usage."),
        ));
    }
    let tools = arr(&request["tools"]);
    for (index, tool) in tools.iter().enumerate() {
        if tool["type"] != "function" {
            issues.push(issue(
                &format!("$.tools[{index}]"),
                &format!("{} tool", tool["type"].as_str().unwrap_or("unknown")),
                Some("Cohere takes function tools only."),
            ));
        }
    }
    let strict = tools.iter().map(|tool| tool["strict"] == true);
    if strict.clone().any(|value| value) && strict.clone().any(|value| !value) {
        issues.push(issue(
            "$.tools",
            "strict and non-strict tools together",
            Some("Cohere's strict_tools applies to every tool in the request."),
        ));
    }
    let best_effort = request["fidelity"] == "best_effort";
    if !issues.iter().any(|issue| {
        let served = best_effort && issue.code.as_deref() == Some(UNKNOWN_FIELD_OMITTED);
        issue.fidelity == Fidelity::Unsupported && !served
    }) && let Err(RouterError::FidelityError(error)) = encode(request, false)
    {
        issues.extend(error.issues);
    }
    issues.extend(omissions(request).into_iter().map(|(_, issue)| issue));
    issues.extend(crate::strict_schema::implied_json_note(
        request, PROVIDER, TARGET,
    ));
    issues.extend(crate::request_issues::inlined_error_note(
        request,
        "Chat Completions tool messages have",
    ));
    issues.extend(crate::message_name::implied_note(request, PROVIDER));
    issues
}

const PLACES: Places = Places {
    citations: Citations::Claude,
    ..Places::none(COHERE)
};

/// `analyze` under `policy`: best effort turns each loss the profile reviews
/// into a reported degradation, and strict keeps it a refusal.
pub fn analyze_report(
    request: &Value,
    policy: FidelityPolicy,
) -> Result<FidelityReport, RouterError> {
    analyzed(
        request,
        &PLACES,
        policy,
        || Ok(profile()),
        |carried| analyze_carried(carried, policy),
    )
}

fn analyze_carried(request: &Value, policy: FidelityPolicy) -> Result<FidelityReport, RouterError> {
    let features = omissions(request)
        .into_iter()
        .map(|(feature, _)| feature)
        .chain(unknown_field_issue(request).map(|_| crate::unknown_fields::FEATURE))
        .map(str::to_owned)
        .collect();
    let mut report = apply_provider_degradations(&profile(), &features, analyze(request), policy)?;
    // TypeScript reports first what its Chat codec finds.
    report
        .degradations
        .sort_by_key(|loss| loss.code != UNKNOWN_FIELD_OMITTED);
    Ok(report)
}

fn text_blocks(content: &Value, path: &str, images: bool) -> Result<Value, RouterError> {
    if content.is_string() {
        return Ok(content.clone());
    }
    let Some(parts) = content.as_array() else {
        return Err(refuse(path, "message content", None));
    };
    let mut blocks = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        let kind = part["type"].as_str().unwrap_or_default();
        match kind {
            "input_text" | "output_text" | "text" => {
                blocks.push(
                    json!({"type": "text", "text": part["text"].as_str().unwrap_or_default()}),
                );
            }
            "input_image" if images => {
                let source = &part["source"];
                let url = match source["type"].as_str() {
                    Some("url") => source["url"].as_str().unwrap_or_default().to_owned(),
                    Some("base64") => format!(
                        "data:{};base64,{}",
                        source["mediaType"].as_str().unwrap_or_default(),
                        source["data"].as_str().unwrap_or_default()
                    ),
                    _ => return Err(refuse(&format!("{path}[{index}]"), "image source", None)),
                };
                let mut image = json!({"url": url});
                if !part["detail"].is_null() {
                    image["detail"] = part["detail"].clone();
                }
                blocks.push(json!({"type": "image_url", "image_url": image}));
            }
            _ => {
                return Err(refuse(
                    &format!("{path}[{index}]"),
                    &format!("{kind} content"),
                    Some(if images {
                        "Cohere takes text and images in a user turn."
                    } else {
                        "Cohere takes text only here."
                    }),
                ));
            }
        }
    }
    Ok(Value::Array(blocks))
}

#[derive(Default)]
struct Assistant {
    group: Value,
    content: Vec<Value>,
    plan: Vec<String>,
    calls: Vec<Value>,
}

impl Assistant {
    fn message(self) -> Value {
        let mut message = json!({"role": "assistant"});
        if !self.content.is_empty() {
            message["content"] = Value::Array(self.content);
        }
        if !self.plan.is_empty() {
            message["tool_plan"] = json!(self.plan.join("\n\n"));
        }
        if !self.calls.is_empty() {
            message["tool_calls"] = Value::Array(self.calls);
        }
        message
    }
}

/// Reasoning text moved to the summary, which Cohere takes as `tool_plan`. Text
/// with replay state stays, to be refused.
pub fn with_reasoning_as_tool_plan(request: &Value) -> Value {
    let mut moved = request.clone();
    for field in ["input", "instructions"] {
        for item in moved
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let content = arr(&item["content"]);
            if item["type"] != "reasoning"
                || content.is_empty()
                || content.iter().any(|part| !part["providerState"].is_null())
            {
                continue;
            }
            let text: String = content
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect();
            let mut summary = vec![json!({"type": "summary_text", "text": text})];
            summary.extend(arr(&item["summary"]).iter().cloned());
            item["content"] = json!([]);
            item["summary"] = json!(summary);
        }
    }
    moved
}

fn messages(request: &Value) -> Result<Vec<Value>, RouterError> {
    let mut out = Vec::new();
    let mut sequence: Vec<(Value, String)> = Vec::new();
    match &request["instructions"] {
        Value::String(text) if !text.is_empty() => {
            out.push(json!({"role": "system", "content": text}));
        }
        Value::Array(items) => sequence.extend(
            items
                .iter()
                .enumerate()
                .map(|(index, item)| (item.clone(), format!("$.instructions[{index}]"))),
        ),
        _ => {}
    }
    match &request["input"] {
        Value::String(text) => sequence.push((
            json!({"type": "message", "role": "user", "content": text}),
            "$.input".into(),
        )),
        Value::Array(items) => sequence.extend(
            items
                .iter()
                .enumerate()
                .map(|(index, item)| (item.clone(), format!("$.input[{index}]"))),
        ),
        _ => {}
    }
    let mut assistant: Option<Assistant> = None;
    fn flush(out: &mut Vec<Value>, assistant: &mut Option<Assistant>) {
        if let Some(turn) = assistant.take() {
            out.push(turn.message());
        }
    }
    fn turn<'a>(
        out: &mut Vec<Value>,
        assistant: &'a mut Option<Assistant>,
        group: &Value,
    ) -> &'a mut Assistant {
        if assistant
            .as_ref()
            .is_none_or(|turn| !group.is_null() && &turn.group != group)
        {
            flush(out, assistant);
            *assistant = Some(Assistant {
                group: group.clone(),
                ..Assistant::default()
            });
        }
        assistant.as_mut().expect("assistant turn")
    }
    for (item, path) in &sequence {
        let group = &item["assistantMessageId"];
        match item["type"].as_str().unwrap_or("message") {
            "message" => match item["role"].as_str() {
                Some("assistant") => {
                    let parts = match &item["content"] {
                        Value::Array(parts) => parts.clone(),
                        content => {
                            vec![
                                json!({"type": "output_text", "text": content.as_str().unwrap_or_default()}),
                            ]
                        }
                    };
                    for (index, part) in parts.iter().enumerate() {
                        if !matches!(
                            part["type"].as_str(),
                            Some("output_text" | "input_text" | "text")
                        ) {
                            if !part["providerState"].is_null() {
                                return Err(refuse(
                                    &format!("{path}.content[{index}].providerState"),
                                    "signed content part",
                                    None,
                                ));
                            }
                            return Err(refuse(
                                &format!("{path}.content[{index}]"),
                                "assistant content",
                                None,
                            ));
                        }
                        if let Some(text) = part["text"].as_str().filter(|text| !text.is_empty()) {
                            turn(&mut out, &mut assistant, group)
                                .content
                                .push(json!({"type": "text", "text": text}));
                        }
                    }
                }
                Some(role @ ("system" | "developer" | "user")) => {
                    flush(&mut out, &mut assistant);
                    let user = role == "user";
                    out.push(json!({
                        "role": if user { "user" } else { "system" },
                        "content": text_blocks(&item["content"], &format!("{path}.content"), user)?,
                    }));
                }
                role => {
                    return Err(refuse(
                        &format!("{path}.role"),
                        &format!("{} role", role.unwrap_or("unknown")),
                        None,
                    ));
                }
            },
            "reasoning" => {
                if !item["encryptedContent"].is_null()
                    || !item["providerState"].is_null()
                    || arr(&item["content"])
                        .iter()
                        .any(|part| !part["providerState"].is_null())
                {
                    return Err(refuse(
                        path,
                        "reasoning carrying another provider's replay state",
                        None,
                    ));
                }
                let content: String = arr(&item["content"])
                    .iter()
                    .filter_map(|part| part["text"].as_str())
                    .collect();
                let summary = arr(&item["summary"])
                    .iter()
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                let target = turn(&mut out, &mut assistant, group);
                if !content.is_empty() {
                    target
                        .content
                        .push(json!({"type": "thinking", "thinking": content}));
                }
                if !summary.is_empty() {
                    target.plan.push(summary);
                }
            }
            "function_call" => {
                if !item["providerState"].is_null() {
                    return Err(refuse(
                        &format!("{path}.providerState"),
                        "tool call replay state",
                        Some("Cohere's tool calls carry no provider replay state."),
                    ));
                }
                turn(&mut out, &mut assistant, group).calls.push(json!({
                    "id": item["callId"],
                    "type": "function",
                    "function": {"name": item["name"], "arguments": item["arguments"].as_str().unwrap_or_default()},
                }));
            }
            "function_call_output" => {
                flush(&mut out, &mut assistant);
                let content = text_blocks(&item["output"], &format!("{path}.output"), false)?;
                // A result goes as text blocks: Cohere reads a bare string as a JSON object.
                let mut content = match content {
                    Value::String(text) => json!([{"type": "text", "text": text}]),
                    blocks => blocks,
                };
                if item["isError"] == true {
                    // Cohere has no error flag, so a failed result says so as it does on Chat.
                    let text = arr(&content)
                        .iter()
                        .filter_map(|block| block["text"].as_str())
                        .collect();
                    content = json!([{"type": "text", "text": crate::canonical::error_text(text)}]);
                }
                out.push(
                    json!({"role": "tool", "tool_call_id": item["callId"], "content": content}),
                );
            }
            kind => return Err(refuse(path, &format!("{kind} input item"), None)),
        }
    }
    flush(&mut out, &mut assistant);
    Ok(out)
}

/// The body a request is sent as: every refusal `analyze_report` finds under
/// the request's own policy is raised here too, so a request reaching
/// execution without admission is still refused.
pub fn prepare(request: &Value) -> Result<Value, RouterError> {
    let policy = crate::canonical::fidelity_policy(request);
    let refused: Vec<_> = analyze_report(request, policy)?
        .issues
        .into_iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .collect();
    if !refused.is_empty() {
        return Err(FidelityError::new(refused, FidelityPhase::Request).into());
    }
    encode(request, false)
}

/// The Cohere body for an admitted request; anything without a carrier is refused.
pub fn encode(request: &Value, stream: bool) -> Result<Value, RouterError> {
    let request = &*carried(request, &PLACES);
    let mut body = json!({"model": request["model"], "messages": messages(request)?});
    for (field, wire) in [
        ("temperature", "temperature"),
        ("topP", "p"),
        ("topK", "k"),
        ("maxOutputTokens", "max_tokens"),
        ("seed", "seed"),
        ("frequencyPenalty", "frequency_penalty"),
        ("presencePenalty", "presence_penalty"),
    ] {
        if !request[field].is_null() {
            body[wire] = request[field].clone();
        }
    }
    match &request["stop"] {
        Value::Null => {}
        Value::String(stop) => body["stop_sequences"] = json!([stop]),
        stop => body["stop_sequences"] = stop.clone(),
    }
    let tools = arr(&request["tools"]);
    if !tools.is_empty() {
        body["tools"] = tools
            .iter()
            .map(|tool| {
                let mut function = json!({"name": tool["name"]});
                if !tool["description"].is_null() {
                    function["description"] = tool["description"].clone();
                }
                function["parameters"] = if tool["parameters"].is_null() {
                    json!({"type": "object", "properties": {}})
                } else {
                    tool["parameters"].clone()
                };
                json!({"type": "function", "function": function})
            })
            .collect();
        if tools.iter().any(|tool| tool["strict"] == true) {
            body["strict_tools"] = json!(true);
        }
    }
    match &request["toolChoice"] {
        Value::Null => {}
        choice if choice == "auto" => {}
        choice if choice == "required" => body["tool_choice"] = json!("REQUIRED"),
        choice if choice == "none" => body["tool_choice"] = json!("NONE"),
        _ => {
            return Err(refuse(
                "$.toolChoice",
                "named tool choice",
                Some("Cohere takes tool_choice REQUIRED or NONE only."),
            ));
        }
    }
    let format = &request["text"]["format"];
    if format.is_object() {
        body["response_format"] = match format["type"].as_str() {
            Some(kind @ ("text" | "json_object")) => json!({"type": kind}),
            Some("json_schema") => json!({"type": "json_object", "json_schema": format["schema"]}),
            kind => {
                return Err(refuse(
                    "$.text.format",
                    &format!("{} response format", kind.unwrap_or("unknown")),
                    None,
                ));
            }
        };
    }
    let reasoning = &request["reasoning"];
    if !reasoning["budgetTokens"].is_null() {
        body["thinking"] = json!({"type": "enabled", "token_budget": reasoning["budgetTokens"]});
    } else if reasoning["effort"] == "none" {
        body["thinking"] = json!({"type": "disabled"});
    }
    for (key, value) in obj(&request["providerOptions"]["other"][PROVIDER]) {
        if native_option_ok(key, value).is_none() {
            return Err(refuse(
                &format!("$.providerOptions.other.cohere.{key}"),
                &format!("native field {key}"),
                None,
            ));
        }
        body[key] = value.clone();
    }
    if stream {
        body["stream"] = json!(true);
    }
    Ok(body)
}

// ── Response ────────────────────────────────────────────────────────────

fn invalid(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
        message: message.into(),
        source: None,
    }
}

fn termination(native: &Value) -> Result<Value, RouterError> {
    let native = native
        .as_str()
        .ok_or_else(|| invalid("$.finish_reason: expected a string"))?;
    let reason = match native {
        "COMPLETE" | "STOP_SEQUENCE" => "stop",
        "MAX_TOKENS" => "length",
        "TOOL_CALL" => "tool_calls",
        "ERROR" | "TIMEOUT" => "error",
        _ => "unknown",
    };
    Ok(json!({"reason": reason, "nativeReason": native}))
}

fn status(termination: &Value) -> &'static str {
    match termination["reason"].as_str() {
        Some("error") => "failed",
        Some("length" | "content_filter") => "incomplete",
        _ => "completed",
    }
}

fn count(value: &Value, path: &str) -> Result<Option<u64>, RouterError> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_u64()
        .filter(|_| !value.is_f64())
        .map(Some)
        .ok_or_else(|| invalid(&format!("{path}: expected a non-negative integer")))
}

/// Cohere's `tokens` are what the model read and wrote; `billed_units` is billing.
pub fn usage(raw: &Value) -> Result<Option<Value>, RouterError> {
    if raw.is_null() {
        return Ok(None);
    }
    if !raw.is_object() || !(raw["tokens"].is_null() || raw["tokens"].is_object()) {
        return Err(invalid("$.usage: expected an object"));
    }
    let input = count(
        &raw["tokens"]["input_tokens"],
        "$.usage.tokens.input_tokens",
    )?;
    let output = count(
        &raw["tokens"]["output_tokens"],
        "$.usage.tokens.output_tokens",
    )?;
    let cached = count(&raw["cached_tokens"], "$.usage.cached_tokens")?;
    let (Some(input), Some(output)) = (input, output) else {
        return Ok(None);
    };
    let usage = normalize_provider_usage(
        &RawProviderUsageSnapshot {
            input_tokens: Some(input),
            output_tokens: Some(output),
            cached_tokens: cached,
            ..RawProviderUsageSnapshot::default()
        },
        &profile(),
    )?;
    serde_json::to_value(usage)
        .map(Some)
        .map_err(|_| invalid("invalid usage"))
}

fn citations(values: &[Value]) -> Option<Value> {
    (!values.is_empty()).then(|| json!({COHERE_CHAT_EXTENSION: {"citations": values}}))
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

fn id(kind: &str) -> String {
    create_canonical_id(canonical_item_id_kind(kind))
}

/// Decodes Cohere's buffered response into a canonical response value.
pub fn decode_response(raw: &Value, model: &str) -> Result<Value, RouterError> {
    let provider_id = raw["id"]
        .as_str()
        .ok_or_else(|| invalid("$.id: expected a string"))?;
    let message = &raw["message"];
    if !message.is_object() {
        return Err(invalid("$.message: expected an object"));
    }
    if !(message["role"].is_null() || message["role"] == "assistant") {
        return Err(invalid("$.message.role: expected \"assistant\""));
    }
    let assistant_id = id("message");
    let mut output: Vec<Value> = Vec::new();
    // Consecutive blocks of one kind are one item, as the stream reads them.
    let mut runs: Vec<(String, String)> = Vec::new();
    match &message["content"] {
        Value::Null => {}
        Value::String(text) => runs.push(("text".into(), text.clone())),
        Value::Array(blocks) => {
            for (index, block) in blocks.iter().enumerate() {
                let field = match block["type"].as_str() {
                    Some("text") => "text",
                    Some("thinking") => "thinking",
                    _ => {
                        return Err(invalid(&format!(
                            "$.message.content[{index}]: unsupported Cohere content block"
                        )));
                    }
                };
                let text = block[field].as_str().ok_or_else(|| {
                    invalid(&format!(
                        "$.message.content[{index}]: unsupported Cohere content block"
                    ))
                })?;
                if text.is_empty() {
                    continue;
                }
                match runs.last_mut() {
                    Some((kind, run)) if kind == field => run.push_str(text),
                    _ => runs.push((field.into(), text.into())),
                }
            }
        }
        _ => {
            return Err(invalid("$.message.content: expected a content block list"));
        }
    }
    for (kind, text) in runs.into_iter().filter(|(_, text)| !text.is_empty()) {
        output.push(if kind == "text" {
            json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text, "annotations": []}]})
        } else {
            json!({"type": "reasoning", "content": [{"type": "reasoning_text", "text": text}], "summary": []})
        });
    }
    match &message["tool_plan"] {
        Value::Null => {}
        Value::String(plan) if plan.is_empty() => {}
        Value::String(plan) => output.push(json!({"type": "reasoning", "content": [], "summary": [{"type": "summary_text", "text": plan}]})),
        _ => return Err(invalid("$.message.tool_plan: expected a string")),
    }
    match &message["tool_calls"] {
        Value::Null => {}
        Value::Array(calls) => {
            let mut seen = std::collections::BTreeSet::new();
            for (index, call) in calls.iter().enumerate() {
                let at = format!("$.message.tool_calls[{index}]");
                if !(call["type"].is_null() || call["type"] == "function") {
                    return Err(invalid(&format!("{at}: expected a function call")));
                }
                let (Some(call_id), Some(name)) =
                    (call["id"].as_str(), call["function"]["name"].as_str())
                else {
                    return Err(invalid(&format!(
                        "{at}: expected an id and a function name"
                    )));
                };
                if !seen.insert(call_id.to_owned()) {
                    return Err(invalid(&format!("{at}.id repeats a tool call id")));
                }
                let arguments = match &call["function"]["arguments"] {
                    Value::Null => "",
                    Value::String(arguments) => arguments,
                    _ => {
                        return Err(invalid(&format!(
                            "{at}.function.arguments: expected a string"
                        )));
                    }
                };
                output.push(json!({"type": "function_call", "callId": call_id, "callIdSource": "provider", "name": name, "arguments": arguments}));
            }
        }
        _ => return Err(invalid("$.message.tool_calls: expected a list")),
    }
    for item in &mut output {
        let kind = item["type"].as_str().unwrap_or_default().to_owned();
        item["id"] = json!(id(&kind));
        item["idSource"] = json!("router");
        item["assistantMessageId"] = json!(assistant_id);
        item["status"] = json!("completed");
    }
    if !(message["citations"].is_null() || message["citations"].is_array()) {
        return Err(invalid("$.message.citations: expected a list"));
    }
    let termination = termination(&raw["finish_reason"])?;
    let mut response = json!({
        "object": "response",
        "id": create_canonical_id("response"),
        "providerResponseId": provider_id,
        "provider": PROVIDER,
        "model": model,
        "createdAt": now(),
        "status": status(&termination),
        "output": output,
        "termination": termination,
    });
    if let Some(usage) = usage(&raw["usage"])? {
        response["usage"] = usage;
    }
    if let Some(extensions) = citations(arr(&message["citations"])) {
        response["extensions"] = extensions;
    }
    let mut unknown = UnknownMembers::default();
    unknown.note(raw, &COHERE_PLACES);
    unknown.extend(&mut response);
    Ok(response)
}

/// Scrubs what Cohere's own text can quote (citations, a stream's error and
/// the native finish reason) from a decoded response or stream event.
pub fn redact_decoded(value: &mut Value, secrets: &[Option<&str>]) {
    let target = if value.get("response").is_some_and(Value::is_object) {
        &mut value["response"]
    } else {
        value
    };
    for key in ["extensions", "error", "termination"] {
        if let Some(field) = target.get_mut(key) {
            *field = tokedex_core::errors::redact_secrets_in_value(field, secrets);
        }
    }
}

// ── Stream ──────────────────────────────────────────────────────────────

struct Active {
    kind: &'static str,
    index: Option<u64>,
    output_index: usize,
    text: String,
}

struct Tool {
    output_index: usize,
    ended: bool,
}

const KNOWN_EVENTS: &[&str] = &[
    "message-start",
    "content-start",
    "content-delta",
    "content-end",
    "tool-plan-delta",
    "tool-call-start",
    "tool-call-delta",
    "tool-call-end",
    "citation-start",
    "citation-end",
    "debug",
    "message-end",
];

/// Decodes Cohere's named SSE events into canonical stream event values.
pub struct CohereStream {
    model: String,
    response_id: String,
    assistant_id: String,
    created_at: u64,
    provider_response_id: Option<String>,
    sequence: u64,
    output: Vec<Value>,
    active: Option<Active>,
    tools: std::collections::BTreeMap<u64, Tool>,
    call_ids: std::collections::BTreeSet<String>,
    citations: Vec<Value>,
    termination: Option<Value>,
    final_usage: Option<Value>,
    error: Option<String>,
    unknown: UnknownMembers,
    /// Events nobody has named that came before message-start.
    early: Vec<Value>,
}

impl CohereStream {
    pub fn new(model: &str) -> Self {
        Self {
            model: model.into(),
            response_id: create_canonical_id("response"),
            assistant_id: id("message"),
            created_at: now(),
            provider_response_id: None,
            sequence: 0,
            output: Vec::new(),
            active: None,
            tools: Default::default(),
            call_ids: Default::default(),
            citations: Vec::new(),
            termination: None,
            final_usage: None,
            error: None,
            unknown: UnknownMembers::default(),
            early: Vec::new(),
        }
    }

    fn event(&mut self, mut value: Value) -> Value {
        value["sequenceNumber"] = json!(self.sequence);
        value["responseId"] = json!(self.response_id);
        self.sequence += 1;
        value
    }

    fn unknown_event(&mut self, packet: &Value) -> Value {
        self.event(json!({"type": "opaque", "dialect": COHERE, "nativeType": packet["type"], "data": packet}))
    }

    fn base_response(&self, status: &str) -> Value {
        json!({
            "object": "response",
            "id": self.response_id,
            "providerResponseId": self.provider_response_id,
            "provider": PROVIDER,
            "model": self.model,
            "createdAt": self.created_at,
            "status": status,
            "output": self.output,
        })
    }

    fn close(&mut self, out: &mut Vec<Value>) {
        let Some(part) = self.active.take() else {
            return;
        };
        let index = part.output_index;
        let item_id = self.output[index]["id"].clone();
        let done = if part.kind == "plan" {
            let summary = json!({"type": "summary_text", "text": part.text});
            let event = self.event(json!({"type": "response.reasoning_summary_text.done", "itemId": item_id, "outputIndex": index, "contentIndex": 0, "summaryIndex": 0, "text": part.text}));
            out.push(event);
            let event = self.event(json!({"type": "response.reasoning_summary_part.done", "itemId": item_id, "outputIndex": index, "summaryIndex": 0, "part": summary}));
            out.push(event);
            let mut done = self.output[index].clone();
            done["status"] = json!("completed");
            done["summary"] = json!([summary]);
            done
        } else {
            let text_part = if part.kind == "text" {
                json!({"type": "output_text", "text": part.text, "annotations": []})
            } else {
                json!({"type": "reasoning_text", "text": part.text})
            };
            let kind = if part.kind == "text" {
                "response.output_text.done"
            } else {
                "response.reasoning_text.done"
            };
            let event = self.event(json!({"type": kind, "itemId": item_id, "outputIndex": index, "contentIndex": 0, "text": part.text}));
            out.push(event);
            let event = self.event(json!({"type": "response.content_part.done", "itemId": item_id, "outputIndex": index, "contentIndex": 0, "part": text_part}));
            out.push(event);
            let mut done = self.output[index].clone();
            done["status"] = json!("completed");
            done["content"] = json!([text_part]);
            done
        };
        self.output[index] = done.clone();
        let event = self.event(
            json!({"type": "response.output_item.done", "outputIndex": index, "item": done}),
        );
        out.push(event);
    }

    fn open(&mut self, kind: &'static str, index: Option<u64>, out: &mut Vec<Value>) {
        self.close(out);
        let output_index = self.output.len();
        let empty = if kind == "text" {
            json!({"type": "output_text", "text": "", "annotations": []})
        } else {
            json!({"type": "reasoning_text", "text": ""})
        };
        // A text or thinking item opens holding its empty part, as TypeScript's decoder emits it.
        let content = if kind == "plan" {
            json!([])
        } else {
            json!([empty.clone()])
        };
        let item = if kind == "text" {
            json!({"type": "message", "id": id("message"), "role": "assistant", "content": content, "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress"})
        } else {
            json!({"type": "reasoning", "id": id("reasoning"), "content": content, "summary": [], "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress"})
        };
        let item_id = item["id"].clone();
        self.output.push(item.clone());
        self.active = Some(Active {
            kind,
            index,
            output_index,
            text: String::new(),
        });
        let event = self.event(
            json!({"type": "response.output_item.added", "outputIndex": output_index, "item": item}),
        );
        out.push(event);
        let event = if kind == "plan" {
            json!({"type": "response.reasoning_summary_part.added", "itemId": item_id, "outputIndex": output_index, "summaryIndex": 0, "part": {"type": "summary_text", "text": ""}})
        } else {
            json!({"type": "response.content_part.added", "itemId": item_id, "outputIndex": output_index, "contentIndex": 0, "part": empty})
        };
        let event = self.event(event);
        out.push(event);
    }

    fn append(&mut self, kind: &'static str, index: Option<u64>, text: &str, out: &mut Vec<Value>) {
        let reopen = self
            .active
            .as_ref()
            .is_none_or(|active| active.kind != kind || (kind != "plan" && active.index != index));
        if reopen {
            self.open(kind, index, out);
        }
        let part = self.active.as_mut().expect("active part");
        part.text.push_str(text);
        let output_index = part.output_index;
        let item_id = self.output[output_index]["id"].clone();
        let event = if kind == "plan" {
            json!({"type": "response.reasoning_summary_text.delta", "itemId": item_id, "outputIndex": output_index, "contentIndex": 0, "summaryIndex": 0, "delta": text})
        } else {
            let kind = if kind == "text" {
                "response.output_text.delta"
            } else {
                "response.reasoning_text.delta"
            };
            json!({"type": kind, "itemId": item_id, "outputIndex": output_index, "contentIndex": 0, "delta": text})
        };
        let event = self.event(event);
        out.push(event);
    }

    fn index(packet: &Value) -> Result<u64, RouterError> {
        packet["index"]
            .as_u64()
            .ok_or_else(|| invalid("$.index: expected a non-negative integer"))
    }

    fn message(packet: &Value) -> Result<&Value, RouterError> {
        let delta = &packet["delta"];
        if !(delta.is_null() || delta.is_object()) {
            return Err(invalid("$.delta: expected an object"));
        }
        let message = &delta["message"];
        if !(message.is_null() || message.is_object()) {
            return Err(invalid("$.delta.message: expected an object"));
        }
        Ok(message)
    }

    fn arguments(
        &mut self,
        index: u64,
        arguments: &Value,
        out: &mut Vec<Value>,
    ) -> Result<(), RouterError> {
        let tool = self
            .tools
            .get(&index)
            .filter(|tool| !tool.ended)
            .ok_or_else(|| invalid("$.index: tool-call-delta for no open tool call"))?;
        let output_index = tool.output_index;
        let arguments = match arguments {
            Value::Null => return Ok(()),
            Value::String(arguments) if arguments.is_empty() => return Ok(()),
            Value::String(arguments) => arguments.clone(),
            _ => {
                return Err(invalid(
                    "$.delta.message.tool_calls.function.arguments: expected a string",
                ));
            }
        };
        let item = &mut self.output[output_index];
        let joined = format!(
            "{}{arguments}",
            item["arguments"].as_str().unwrap_or_default()
        );
        item["arguments"] = json!(joined);
        let item_id = item["id"].clone();
        let event = self.event(json!({"type": "response.function_call_arguments.delta", "itemId": item_id, "outputIndex": output_index, "delta": arguments}));
        out.push(event);
        Ok(())
    }

    pub fn push(&mut self, packet: &Value) -> Result<Vec<Value>, RouterError> {
        let kind = packet["type"]
            .as_str()
            .ok_or_else(|| invalid("$.type: expected a string"))?;
        if self.termination.is_some() {
            return Err(invalid(&format!("$.type: {kind} after message-end")));
        }
        if !KNOWN_EVENTS.contains(&kind) {
            if carries_content(COHERE, kind) {
                return Err(invalid(&format!(
                    "$.type: unsupported Cohere content event {kind:?}"
                )));
            }
            if self.provider_response_id.is_some() {
                return Ok(vec![self.unknown_event(packet)]);
            }
            self.early.push(packet.clone());
            return Ok(Vec::new());
        }
        if kind != "message-start" && kind != "debug" && self.provider_response_id.is_none() {
            return Err(invalid(&format!("$.type: {kind} before message-start")));
        }
        self.unknown.note(packet, &COHERE_PLACES);
        let mut out = Vec::new();
        match kind {
            "message-start" => {
                // One stream is one response: a second start would split it across two ids.
                if self.provider_response_id.is_some() {
                    return Err(invalid("$.type: a second message-start"));
                }
                let provider_id = packet["id"]
                    .as_str()
                    .ok_or_else(|| invalid("$.id: expected a string"))?;
                self.provider_response_id = Some(provider_id.into());
                let response = self.base_response("in_progress");
                let event = self.event(json!({"type": "response.created", "response": response}));
                out.push(event);
                for early in std::mem::take(&mut self.early) {
                    out.push(self.unknown_event(&early));
                }
            }
            "content-start" | "content-delta" => {
                let content = &Self::message(packet)?["content"];
                if !content.is_object() {
                    return Err(invalid("$.delta.message.content: expected an object"));
                }
                let index = Self::index(packet)?;
                if kind == "content-start" {
                    let block: &'static str = match content["type"].as_str() {
                        None | Some("text") => "text",
                        Some("thinking") => "thinking",
                        Some(_) => {
                            return Err(invalid(
                                "$.delta.message.content.type: unsupported Cohere content",
                            ));
                        }
                    };
                    self.open(block, Some(index), &mut out);
                    if let Some(initial) = content[block].as_str().filter(|text| !text.is_empty()) {
                        self.append(block, Some(index), initial, &mut out);
                    }
                } else {
                    for block in ["thinking", "text"] {
                        if let Some(text) = content[block].as_str().filter(|text| !text.is_empty())
                        {
                            self.append(block, Some(index), text, &mut out);
                        }
                    }
                }
            }
            "content-end" => {
                let index = Self::index(packet)?;
                if self
                    .active
                    .as_ref()
                    .is_some_and(|active| active.kind != "plan" && active.index == Some(index))
                {
                    self.close(&mut out);
                }
            }
            "tool-plan-delta" => {
                if let Some(plan) = Self::message(packet)?["tool_plan"]
                    .as_str()
                    .filter(|plan| !plan.is_empty())
                {
                    let plan = plan.to_owned();
                    self.append("plan", None, &plan, &mut out);
                }
            }
            "tool-call-start" => {
                self.close(&mut out);
                let index = Self::index(packet)?;
                if self.tools.contains_key(&index) {
                    return Err(invalid(&format!(
                        "$.index: tool call {index} started twice"
                    )));
                }
                let call = Self::message(packet)?["tool_calls"].clone();
                if !(call["type"].is_null() || call["type"] == "function") {
                    return Err(invalid(
                        "$.delta.message.tool_calls: expected a function call",
                    ));
                }
                let (Some(call_id), Some(name)) =
                    (call["id"].as_str(), call["function"]["name"].as_str())
                else {
                    return Err(invalid(
                        "$.delta.message.tool_calls: expected an id and a function name",
                    ));
                };
                // Calls are correlated by their provider id, so a repeat is refused before emitting.
                if !self.call_ids.insert(call_id.to_owned()) {
                    return Err(invalid(
                        "$.delta.message.tool_calls.id repeats a tool call id",
                    ));
                }
                let item = json!({"type": "function_call", "id": id("function_call"), "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress", "callId": call_id, "callIdSource": "provider", "name": name, "arguments": ""});
                let output_index = self.output.len();
                self.output.push(item.clone());
                self.tools.insert(
                    index,
                    Tool {
                        output_index,
                        ended: false,
                    },
                );
                let event = self.event(
                    json!({"type": "response.output_item.added", "outputIndex": output_index, "item": item}),
                );
                out.push(event);
                self.arguments(index, &call["function"]["arguments"], &mut out)?;
            }
            "tool-call-delta" => {
                let index = Self::index(packet)?;
                let function = Self::message(packet)?["tool_calls"]["function"].clone();
                if !function.is_object() {
                    return Err(invalid(
                        "$.delta.message.tool_calls.function: expected an object",
                    ));
                }
                self.arguments(index, &function["arguments"], &mut out)?;
            }
            "tool-call-end" => {
                let index = Self::index(packet)?;
                let tool = self
                    .tools
                    .get_mut(&index)
                    .filter(|tool| !tool.ended)
                    .ok_or_else(|| invalid("$.index: tool-call-end for no open tool call"))?;
                tool.ended = true;
                let output_index = tool.output_index;
                self.output[output_index]["status"] = json!("completed");
                let item = self.output[output_index].clone();
                let event = self.event(json!({"type": "response.function_call_arguments.done", "itemId": item["id"], "outputIndex": output_index, "name": item["name"], "value": item["arguments"]}));
                out.push(event);
                let event = self.event(
                    json!({"type": "response.output_item.done", "outputIndex": output_index, "item": item}),
                );
                out.push(event);
            }
            "citation-start" => {
                let citation = &Self::message(packet)?["citations"];
                if !citation.is_null() {
                    if !citation.is_object() {
                        return Err(invalid("$.delta.message.citations: expected an object"));
                    }
                    self.citations.push(citation.clone());
                }
            }
            "citation-end" | "debug" => {}
            // message-end
            _ => {
                let delta = &packet["delta"];
                if !(delta.is_null() || delta.is_object()) {
                    return Err(invalid("$.delta: expected an object"));
                }
                if let Some(error) = delta["error"].as_str().filter(|error| !error.is_empty()) {
                    self.error = Some(error.into());
                }
                // A reported error ends the response as failed, whatever finish reason rides beside it.
                self.termination = Some(if self.error.is_some() {
                    let mut value = json!({"reason": "error"});
                    if let Some(native) = delta["finish_reason"].as_str() {
                        value["nativeReason"] = json!(native);
                    }
                    value
                } else {
                    termination(&delta["finish_reason"])?
                });
                self.final_usage = usage(&delta["usage"])?;
            }
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        if self.provider_response_id.is_none() {
            return Err(invalid("Cohere stream ended before message-start"));
        }
        let Some(termination) = self.termination.clone() else {
            return Err(invalid("Cohere stream ended before message-end"));
        };
        let mut out = Vec::new();
        self.close(&mut out);
        if self.tools.values().any(|tool| !tool.ended) {
            return Err(invalid("Cohere stream ended with a tool call still open"));
        }
        let status = status(&termination);
        let mut response = self.base_response(status);
        response["completedAt"] = json!(now());
        response["termination"] = termination;
        if let Some(usage) = self.final_usage.clone() {
            response["usage"] = usage;
        }
        if let Some(extensions) = citations(&self.citations) {
            response["extensions"] = extensions;
        }
        self.unknown.extend(&mut response);
        if let Some(error) = &self.error {
            response["error"] = json!({"code": "provider_error", "message": error});
        }
        let kind = match status {
            "failed" => "response.failed",
            "incomplete" => "response.incomplete",
            _ => "response.completed",
        };
        let event = self.event(json!({"type": kind, "response": response.clone()}));
        out.push(event);
        Ok((out, response))
    }
}

impl tokedex_core::canonical_execution::CanonicalDecoder for CohereStream {
    fn push(&mut self, packet: &Value) -> Result<Vec<Value>, RouterError> {
        CohereStream::push(self, packet)
    }
    fn done(&mut self) {}
    /// Cohere's live stream may close with `data: [DONE]`, accepted after
    /// message-end only, with nothing after it.
    fn accept_done(&mut self) -> Result<bool, RouterError> {
        if self.termination.is_none() {
            return Err(invalid("$.data: [DONE] before message-end"));
        }
        Ok(true)
    }
    fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        CohereStream::finish(self)
    }
}

// ── HTTP errors ─────────────────────────────────────────────────────────

static CONTEXT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"(?i)too many tokens|context length|context window|exceeds the maximum|size limit exceeded")
        .expect("context pattern")
});

/// Classifies a failed Cohere response by its documented statuses: 498 is a
/// deny-listed token, 402 a billing limit, 499 a request the client closed.
/// Provider prose rides on `upstream`, scrubbed of every value sent.
pub fn http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    use tokedex_core::errors::ProviderErrorSubkind as Kind;
    let redirected = (300..400).contains(&status);
    let message = crate::shared::errors::parse_error_message(body, text);
    let subkind = match status {
        _ if redirected => Kind::ServerError,
        401 | 498 => Kind::Authentication,
        402 | 403 => Kind::PermissionDenied,
        429 => Kind::RateLimit,
        400 | 422 if CONTEXT.is_match(&message) => Kind::ContextWindowExceeded,
        503 => Kind::ServiceUnavailable,
        499.. => Kind::ServerError,
        _ => Kind::BadRequest,
    };
    tokedex_core::transport::HttpErrorClassification {
        subkind,
        provider_code: None,
        provider_type: None,
        retry_after_ms: tokedex_core::retry::parse_retry_after_ms(
            headers.get("retry-after").map(String::as_str),
        ),
        credential_fault: !redirected && matches!(status, 401 | 498),
        signed_state_rejected: false,
        client_safe_detail: Some(format!("provider returned HTTP {status}")),
        upstream: Some(Box::new(tokedex_core::errors::upstream_error_body(
            status, text, secrets,
        ))),
        request_id: None,
    }
}
