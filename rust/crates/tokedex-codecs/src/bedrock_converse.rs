//! Amazon Bedrock's Converse API (`POST /model/{modelId}/converse` and
//! `/converse-stream`) as a provider dialect.
//!
//! The TypeScript codec (`@tokedex/codecs/bedrock-converse`) is the reference;
//! this port follows its rules:
//! - Converse is one request shape for every Bedrock model: `system` beside
//!   alternating `user` and `assistant` messages of typed content blocks. The
//!   model id rides the path, so the body has none.
//! - v1 carries text, inline images, function tools and reasoning. Best effort
//!   drops a prompt-cache hint or breakpoint, an Anthropic beta, a message
//!   name, request metadata and a context-management edit, and moves a later instruction into
//!   the user turn beside it; each is reported. The rest is refused under every
//!   fidelity policy.
//! - Reasoning comes back as `reasoningContent` blocks, signed text or opaque
//!   redacted bytes, carried in `bedrock.reasoning` and
//!   `bedrock.redacted_reasoning` and replayed unmodified. AWS binds a
//!   signature to the messages before it, so a turn with signed reasoning
//!   keeps its message and block boundaries.
//! - A named tool choice and a tool result's `status` are per-model reviewed
//!   wire facts ([`ConverseWire`]); without them a request that needs either
//!   is refused.
use crate::conversation_details::{Places, analyzed, carried};
use crate::message_name::Omits;
use crate::request_fields::{asks_nothing, unsent_field_issues};
use crate::request_issues::{names_caller, original_image_detail_issues};
use crate::shared::unknown_event::carries_content;
use crate::shared::unknown_members::{CONVERSE, UnknownMembers};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokedex_core::canonical_execution::image_details;
use tokedex_core::errors::{FidelityError, FidelityPhase, RouterError};
use tokedex_core::ir::{
    Fidelity, FidelityIssue, FidelityPolicy, FidelityReport, RawProviderUsageSnapshot,
    apply_provider_degradations, canonical_item_id_kind, create_canonical_id,
    normalize_provider_usage, unsupported, validate_canonical_value,
};

pub const BEDROCK_CONVERSE: &str = "bedrock.converse";
pub const PROVIDER: &str = "amazon-bedrock";
const TARGET: &str = "Converse";
const STRICT_TOOLS_OMITTED: (&str, &str) = (
    "provider.degradation.bedrock.strict_tool_schema_omitted",
    "Converse strict tool schemas are not carried in v1, so a call may not match the schema.",
);
const UNKNOWN_FIELD_OMITTED: &str = "provider.degradation.bedrock.unknown_field_omitted";
const IMAGE_DETAIL_OMITTED: &str = "provider.degradation.bedrock.image_detail_omitted";
const IMAGE_DETAIL_REASON: &str =
    "Converse has no image detail level, so the provider chooses the resolution.";
pub const PROMPT_CACHE_HINT_OMITTED: &str =
    "provider.degradation.bedrock.prompt_cache_hint_omitted";
pub const PUBLIC_BETA_OMITTED: &str = "provider.degradation.bedrock.public_beta_omitted";
pub const CACHE_CONTROL_OMITTED: &str = "provider.degradation.bedrock.cache_control_omitted";
pub const MESSAGE_NAME_OMITTED: &str = "provider.degradation.bedrock.message_name_omitted";
pub const REQUEST_METADATA_OMITTED: &str = "provider.degradation.bedrock.request_metadata_omitted";
pub const CONTEXT_MANAGEMENT_NOOP: &str = "provider.degradation.bedrock.context_management_noop";
pub const INSTRUCTION_HOISTED: &str =
    "provider.degradation.bedrock.non_leading_instruction_hoisted";
/// What best effort drops or rewrites; `analyze` refuses each under strict.
const DEGRADED: &[&str] = &[
    PROMPT_CACHE_HINT_OMITTED,
    PUBLIC_BETA_OMITTED,
    CACHE_CONTROL_OMITTED,
    MESSAGE_NAME_OMITTED,
    STRICT_TOOLS_OMITTED.0,
    UNKNOWN_FIELD_OMITTED,
    IMAGE_DETAIL_OMITTED,
    REQUEST_METADATA_OMITTED,
    CONTEXT_MANAGEMENT_NOOP,
    INSTRUCTION_HOISTED,
];
const PROMPT_CACHE_FEATURE: &str = "prompt_cache.transport_hint";
const PUBLIC_BETA_FEATURE: &str = "request.anthropic_beta";
const CACHE_CONTROL_FEATURE: &str = "prompt_cache.breakpoint";
const REQUEST_METADATA_FEATURE: &str = "request.metadata";
const CONTEXT_MANAGEMENT_FEATURE: &str = "request.context_management";
const INSTRUCTION_HOIST_FEATURE: &str = "responses.non_leading_instruction";
const IMAGE_DETAIL_FEATURE: &str = "image.detail";
pub const PROFILE_ID: &str = "amazon-bedrock-converse-default";

/// Reviewed per-model Converse facts. Each is off unless a deployment's
/// reviewed wire record turns it on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ConverseWire {
    /// The model takes `toolChoice: {tool: {name}}`.
    pub named_tool_choice: bool,
    /// The model takes a tool result's `status`, so an error result can say so.
    pub tool_result_status: bool,
}

pub fn profile() -> Value {
    json!({
        "id": PROFILE_ID,
        "provider": PROVIDER,
        "dialect": BEDROCK_CONVERSE,
        "capabilities": {
            "text": "native", "multimodal": "native", "reasoning": "lossless_transform",
            "function_tools": "native", "structured_output": "unsupported", "streaming": "native"
        },
        "usage": {"inputTokens": "cache_exclusive", "outputTokens": "infer_from_total", "streaming": "cumulative"},
        "functionInputSchema": {"presence": "optional", "nullability": "non_null", "topLevel": "object"},
        "degradations": [{
            "code": PROMPT_CACHE_HINT_OMITTED,
            "when": {"all": [PROMPT_CACHE_FEATURE]},
            "path": "$.promptCache",
            "feature": "prompt cache transport hint",
            "action": "omit",
            "semantic": "advisory",
            "source": PROMPT_CACHE_FEATURE,
            "target": "provider_default",
            "reason": "Converse takes no prompt-cache hint, so the hint is dropped and the request is sent without it."
        }, {
            "code": PUBLIC_BETA_OMITTED,
            "when": {"all": [PUBLIC_BETA_FEATURE]},
            "path": "$.providerOptions.anthropic.betas",
            "feature": "Anthropic beta header",
            "action": "omit",
            "semantic": "advisory",
            "source": PUBLIC_BETA_FEATURE,
            "target": "provider_default",
            "reason": "Converse has no carrier for any anthropic-beta value, so every requested value is dropped."
        }, {
            "code": CACHE_CONTROL_OMITTED,
            "when": {"all": [CACHE_CONTROL_FEATURE]},
            "path": "$.promptCacheBreakpoint",
            "feature": "prompt-cache breakpoint",
            "action": "omit",
            "semantic": "advisory",
            "source": CACHE_CONTROL_FEATURE,
            "target": "provider_default",
            "reason": "Converse has no carrier for a caller-placed prompt-cache breakpoint, so every breakpoint is dropped and the provider caches as it would without one."
        }, {
            "code": IMAGE_DETAIL_OMITTED,
            "when": {"all": [IMAGE_DETAIL_FEATURE]},
            "path": "$.input",
            "feature": "image detail",
            "action": "omit",
            "semantic": "operational",
            "source": IMAGE_DETAIL_FEATURE,
            "target": "provider_default",
            "reason": IMAGE_DETAIL_REASON
        }, crate::message_name::degradation(MESSAGE_NAME_OMITTED, TARGET),
            crate::strict_schema::degradation(STRICT_TOOLS_OMITTED),
            crate::unknown_fields::degradation(UNKNOWN_FIELD_OMITTED, TARGET),
            crate::conversation_details::degradation("bedrock", TARGET), {
            "code": REQUEST_METADATA_OMITTED,
            "when": {"all": [REQUEST_METADATA_FEATURE]},
            "path": "$.metadata",
            "feature": "request metadata",
            "action": "omit",
            "semantic": "advisory",
            "source": REQUEST_METADATA_FEATURE,
            "target": "provider_default",
            "reason": "Converse request metadata is not carried, so the label is dropped rather than forwarded."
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
        }, {
            "code": INSTRUCTION_HOISTED,
            "when": {"all": [INSTRUCTION_HOIST_FEATURE]},
            "path": "$.input",
            "feature": "non-leading system or developer instruction",
            "action": "approximate",
            "semantic": "operational",
            "source": INSTRUCTION_HOIST_FEATURE,
            "target": "bedrock.user_turn",
            "reason": "Converse takes system content before the conversation only, so a later instruction is sent as text in the adjacent user turn."
        }]
    })
}

// ── Request ─────────────────────────────────────────────────────────────

// Canonical request fields Converse has no carrier for. Each is refused when
// set, except for the values that ask for nothing.
const UNCARRIED: &[&str] = &[
    "background",
    "conversation",
    "previousResponseId",
    "prompt",
    "store",
    "truncation",
    "serviceTier",
    "modalities",
    "audio",
    "bestOf",
    "echo",
    "suffix",
    "maxToolCalls",
    "logitBias",
    "user",
    "seed",
    "frequencyPenalty",
    "presencePenalty",
    "topK",
    "logprobs",
];
// Fields the encoder reads, or that ask the router for nothing.
const HANDLED: &[&str] = &[
    "model",
    "input",
    "instructions",
    "stream",
    "streamOptions",
    "tools",
    "toolChoice",
    "parallelToolCalls",
    "temperature",
    "topP",
    "maxOutputTokens",
    "text",
    "reasoning",
    "promptCache",
    "metadata",
    "contextManagement",
    "include",
    "candidateCount",
    "stop",
    "providerOptions",
    "fidelity",
    "extensions",
];
const PROMPT_CACHE: &str = "Converse prompt caching (cachePoint) is not carried in v1.";
pub const FOREIGN_REASONING_CODE: &str = "provider.fidelity.bedrock.foreign_reasoning_replay";
pub const SIGNED_TURN_CODE: &str = "provider.fidelity.bedrock.signed_turn_boundary";
pub const REASONING_CONTROL_CODE: &str = "provider.fidelity.bedrock.reasoning_control";
pub const TOOL_CHOICE_NONE_CODE: &str = "provider.fidelity.bedrock.tool_choice_none";
pub const NAMED_TOOL_CHOICE_CODE: &str = "provider.fidelity.bedrock.named_tool_choice";
pub const NULL_TOOL_SCHEMA_CODE: &str = "provider.tool_schema.input_schema_non_null_required";

fn reason_for(key: &str) -> Option<&'static str> {
    Some(match key {
        "seed" => "Converse has no seed.",
        "frequencyPenalty" => "Converse has no frequency penalty.",
        "presencePenalty" => "Converse has no presence penalty.",
        "topK" => "Converse has no portable top-k; it is a model-specific field.",
        "logprobs" => "Converse returns no token logprobs.",
        "logitBias" => "Converse has no logit bias.",
        "serviceTier" => "Converse service tiers are not carried in v1.",
        _ => return None,
    })
}

fn image_format(media_type: &str) -> Option<&'static str> {
    match media_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpeg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

#[derive(Default)]
struct Issues(Vec<FidelityIssue>);

impl Issues {
    fn add(&mut self, path: &str, feature: &str, reason: &str) {
        self.push(path, feature, reason, None);
    }
    fn coded(&mut self, path: &str, feature: &str, reason: &str, code: &str) {
        self.push(path, feature, reason, Some(code));
    }
    fn push(&mut self, path: &str, feature: &str, reason: &str, code: Option<&str>) {
        self.0.push(FidelityIssue {
            code: code.map(str::to_owned),
            path: path.into(),
            related_paths: None,
            feature: feature.into(),
            fidelity: Fidelity::Unsupported,
            reason: Some(reason.into()),
            provider_profile_id: None,
        });
    }
}

// Present: `undefined` in the reference is an absent member.
fn present(value: &Value, key: &str) -> bool {
    value.get(key).is_some()
}

// Set: neither absent nor null.
fn set(value: &Value, key: &str) -> bool {
    value.get(key).is_some_and(|value| !value.is_null())
}

fn arr(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn kind(value: &Value) -> &str {
    value["type"].as_str().unwrap_or("")
}

fn text_of(parts: &[Value]) -> String {
    parts
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn image(part: &Value, path: &str, issues: &mut Issues) -> Option<Value> {
    let source = &part["source"];
    if kind(source) != "base64" {
        issues.add(
            &format!("{path}.source"),
            &format!("{} image source", kind(source)),
            "Converse takes inline image bytes only in v1.",
        );
        return None;
    }
    let media_type = source["mediaType"].as_str().unwrap_or("");
    let Some(format) = image_format(media_type) else {
        issues.add(
            &format!("{path}.source.mediaType"),
            &format!("{media_type} image"),
            "Converse takes png, jpeg, gif and webp images.",
        );
        return None;
    };
    Some(json!({"image": {"format": format, "source": {"bytes": source["data"]}}}))
}

fn user_blocks(content: &Value, path: &str, issues: &mut Issues, images: bool) -> Vec<Value> {
    if let Some(text) = content.as_str() {
        return vec![json!({"text": text})];
    }
    let mut blocks = Vec::new();
    for (index, part) in arr(content).iter().enumerate() {
        let at = format!("{path}[{index}]");
        match kind(part) {
            "input_text" => blocks.push(json!({"text": part["text"]})),
            "input_image" if images => blocks.extend(image(part, &at, issues)),
            other => issues.add(
                &at,
                &format!("{other} content"),
                if images {
                    "Converse v1 takes text and inline images."
                } else {
                    "Converse takes text only here."
                },
            ),
        }
    }
    blocks
}

// The reasoning block a replayed reasoning item becomes: only Bedrock's own
// signed or redacted reasoning has a Converse form.
fn reasoning_block(item: &Value, path: &str, issues: &mut Issues) -> Option<Value> {
    let state = item["providerState"].get(0);
    if set(item, "encryptedContent") {
        issues.add(
            &format!("{path}.encryptedContent"),
            "encrypted reasoning",
            "Converse cannot read another provider's encrypted reasoning.",
        );
    }
    if !arr(&item["summary"]).is_empty() {
        issues.add(
            &format!("{path}.summary"),
            "reasoning summary",
            "Converse has no reasoning summary carrier.",
        );
    }
    let content = arr(&item["content"]);
    if content.iter().any(|part| present(part, "providerState")) {
        issues.add(
            &format!("{path}.content"),
            "content-level reasoning state",
            "Converse reasoning state is per block.",
        );
    }
    match state.map(kind) {
        Some("bedrock.reasoning") => {
            return Some(json!({"reasoningContent": {"reasoningText": {
                "text": text_of(content), "signature": state.expect("state")["signature"]
            }}}));
        }
        Some("bedrock.redacted_reasoning") => {
            if !content.is_empty() {
                issues.add(
                    &format!("{path}.content"),
                    "redacted reasoning with visible text",
                    "Redacted reasoning carries opaque bytes only.",
                );
            }
            return Some(
                json!({"reasoningContent": {"redactedContent": state.expect("state")["data"]}}),
            );
        }
        _ => {}
    }
    match state {
        None => issues.coded(
            path,
            "unsigned reasoning replay",
            "Converse replays only reasoning it signed; unsigned reasoning text has no Converse form.",
            FOREIGN_REASONING_CODE,
        ),
        Some(state) => issues.coded(
            &format!("{path}.providerState"),
            &format!("{} reasoning state", kind(state)),
            "Converse cannot replay another provider's signed reasoning.",
            FOREIGN_REASONING_CODE,
        ),
    }
    None
}

fn tool_result(item: &Value, path: &str, issues: &mut Issues, wire: ConverseWire) -> Value {
    for (field, uncarried) in [
        ("namespace", present(item, "namespace")),
        ("caller", names_caller(item)),
    ] {
        if uncarried {
            issues.add(
                &format!("{path}.{field}"),
                &format!("tool result {field}"),
                "Converse tool results carry an id, content and status only.",
            );
        }
    }
    let error = item["isError"] == true;
    if error && !wire.tool_result_status {
        issues.add(
            &format!("{path}.isError"),
            "tool result error status",
            "This model's reviewed Converse wire record does not take a tool result status, so the error flag cannot be sent; it is refused rather than dropped.",
        );
    }
    // Tool-result images are model-gated on Converse; v1 sends text only.
    let content = match &item["output"] {
        Value::String(text) => vec![json!({"text": text})],
        output => user_blocks(output, &format!("{path}.output"), issues, false),
    };
    let mut result = json!({"toolUseId": item["callId"], "content": content});
    if error {
        result["status"] = json!("error");
    }
    json!({"toolResult": result})
}

fn tool_use(item: &Value, path: &str, issues: &mut Issues) -> Option<Value> {
    if names_caller(item) || present(item, "namespace") || present(item, "providerState") {
        issues.add(
            path,
            "function call metadata or replay state",
            "Converse tool calls carry an id, name and input only.",
        );
    }
    let arguments = item["arguments"].as_str().unwrap_or("");
    let input = if arguments.is_empty() {
        Some(json!({}))
    } else {
        serde_json::from_str::<Value>(arguments).ok()
    };
    let Some(input) = input.filter(Value::is_object) else {
        issues.add(
            &format!("{path}.arguments"),
            "tool call arguments that are not a JSON object",
            "Converse tool input is a JSON object.",
        );
        return None;
    };
    Some(json!({"toolUse": {"toolUseId": item["callId"], "name": item["name"], "input": input}}))
}

fn has_signed(item: &Value) -> bool {
    kind(item) == "reasoning"
        && matches!(
            item["providerState"][0]["type"].as_str(),
            Some("bedrock.reasoning" | "bedrock.redacted_reasoning")
        )
}

// One Converse message under construction. `turn` is the canonical assistant
// message id its assistant blocks came from; `signed` marks signed reasoning.
struct Message {
    role: &'static str,
    content: Vec<Value>,
    turn: Option<String>,
    signed: bool,
}

struct Built {
    body: Value,
    features: BTreeSet<&'static str>,
}

struct Builder {
    issues: Issues,
    system: Vec<Value>,
    messages: Vec<Message>,
    conversation_started: bool,
    // Instructions met inside the conversation. Each becomes text in the user
    // turn beside it: the next one, after its tool results, or the one an
    // assistant turn is about to follow.
    later_instructions: Vec<Value>,
    hoisted: bool,
}

impl Builder {
    fn place_instructions(&mut self, at: &str) {
        for block in std::mem::take(&mut self.later_instructions) {
            self.push("user", block, at, None, false);
        }
    }

    fn ends_with_user(&self) -> bool {
        self.messages.last().is_some_and(|last| last.role == "user")
    }

    fn push(
        &mut self,
        role: &'static str,
        block: Value,
        at: &str,
        turn: Option<&str>,
        signed: bool,
    ) {
        if role == "assistant" && self.ends_with_user() {
            self.place_instructions(at);
        }
        if let Some(last) = self.messages.last_mut()
            && last.role == role
        {
            // A signed turn keeps its boundaries: two assistant turns are
            // merged only when neither carries signed reasoning.
            if role == "assistant" && last.turn.as_deref() != turn && (last.signed || signed) {
                self.issues.coded(
                    at,
                    "adjacent assistant turns with signed reasoning",
                    "Converse needs alternating roles, and merging these turns would change the history a reasoning signature is bound to.",
                    SIGNED_TURN_CODE,
                );
            }
            last.content.push(block);
            last.signed |= signed;
            return;
        }
        self.messages.push(Message {
            role,
            content: vec![block],
            turn: turn.map(str::to_owned),
            signed,
        });
    }

    fn system_text(&mut self, content: &Value, at: &str) {
        let blocks = user_blocks(content, &format!("{at}.content"), &mut self.issues, false);
        if !self.conversation_started {
            self.system.extend(blocks);
            return;
        }
        self.hoisted = true;
        self.later_instructions
            .extend(blocks.into_iter().filter(|block| {
                block["text"]
                    .as_str()
                    .is_some_and(|text| !text.trim().is_empty())
            }));
    }
}

fn build(request: &Value, wire: ConverseWire) -> (Built, Issues) {
    let mut features = BTreeSet::new();
    let mut issues = Issues::default();
    let empty = Map::new();
    let fields = request.as_object().unwrap_or(&empty);
    for (key, value) in fields {
        if value.is_null() {
            continue;
        }
        if UNCARRIED.contains(&key.as_str()) {
            if !asks_nothing(key, value) {
                let fallback = format!("Converse has no carrier for {key}.");
                issues.add(
                    &format!("$.{key}"),
                    key,
                    reason_for(key).unwrap_or(&fallback),
                );
            }
        } else if !HANDLED.contains(&key.as_str()) {
            issues.add(
                &format!("$.{key}"),
                key,
                &format!("Converse has no carrier for {key}."),
            );
        }
    }
    issues
        .0
        .extend(unsent_field_issues(request, BEDROCK_CONVERSE));
    let foreign = |node: &Value| {
        node["extensions"].as_object().is_some_and(|extensions| {
            extensions.keys().any(|dialect| {
                dialect != "openai.responses" && dialect != crate::unknown_fields::LISTED
            })
        })
    };
    if foreign(request) {
        issues.add(
            "$.extensions",
            "request extensions",
            "Converse has no carrier for wire extensions.",
        );
    }
    issues
        .0
        .extend(crate::unknown_fields::setting_issues(request, TARGET));
    if let Some(unknown) = crate::unknown_fields::conversation_issue(
        request,
        UNKNOWN_FIELD_OMITTED,
        TARGET,
        BEDROCK_CONVERSE,
    ) {
        features.insert(crate::unknown_fields::FEATURE);
        issues.0.push(unknown);
    }
    issues.0.extend(crate::item_status::omitted_notes(
        request,
        "bedrock",
        TARGET,
        |_| true,
    ));
    let anthropic = &request["providerOptions"]["anthropic"];
    // Anthropic betas alone are dropped, below.
    let betas_only = anthropic
        .as_object()
        .is_none_or(|options| options.keys().all(|key| key == "betas"));
    for key in request["providerOptions"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, options)| {
            !(*key == "anthropic" && betas_only)
                && options
                    .as_object()
                    .is_none_or(|options| !options.is_empty())
        })
        .map(|(key, _)| key)
    {
        issues.add(
            &format!("$.providerOptions.{key}"),
            &format!("{key} provider options"),
            "Converse v1 takes no native provider options.",
        );
    }
    if request["streamOptions"]["includeUsage"] == false {
        issues.add(
            "$.streamOptions.includeUsage",
            "usage left out of the stream",
            "Converse always ends a stream with its usage.",
        );
    }
    if request["streamOptions"]["includeObfuscation"] == true {
        issues.add(
            "$.streamOptions.includeObfuscation",
            "stream obfuscation",
            "Converse has no stream obfuscation.",
        );
    }
    if !asks_nothing("candidateCount", &request["candidateCount"]) {
        issues.add(
            "$.candidateCount",
            "several candidates",
            "Converse returns one candidate.",
        );
    }
    if request["parallelToolCalls"] == false {
        issues.add(
            "$.parallelToolCalls",
            "serial tool calls",
            "Converse has no control over parallel tool calls.",
        );
    }
    if !request["promptCache"].is_null() {
        features.insert(PROMPT_CACHE_FEATURE);
        issues.coded(
            "$.promptCache",
            "promptCache",
            PROMPT_CACHE,
            PROMPT_CACHE_HINT_OMITTED,
        );
    }
    if !arr(&anthropic["betas"]).is_empty() {
        features.insert(PUBLIC_BETA_FEATURE);
        issues.coded(
            "$.providerOptions.anthropic.betas",
            "Anthropic beta header",
            "Converse has no carrier for an anthropic-beta value.",
            PUBLIC_BETA_OMITTED,
        );
    }
    if crate::foreign_cache::present(request, true) {
        features.insert(CACHE_CONTROL_FEATURE);
        issues.coded(
            "$.promptCacheBreakpoint",
            "prompt-cache breakpoint",
            "Converse has no carrier for a caller-placed prompt-cache breakpoint.",
            CACHE_CONTROL_OMITTED,
        );
    }
    issues
        .0
        .extend(original_image_detail_issues(request, TARGET));
    let details: Vec<_> = image_details(request)
        .into_iter()
        .filter(|(_, detail)| matches!(*detail, "low" | "high"))
        .map(|(path, _)| path)
        .collect();
    if !details.is_empty() {
        features.insert(IMAGE_DETAIL_FEATURE);
        issues.0.push(FidelityIssue {
            code: Some(IMAGE_DETAIL_OMITTED.into()),
            related_paths: Some(details),
            ..unsupported("$.input", "image detail", Some(IMAGE_DETAIL_REASON))
        });
    }
    if let Some(names) =
        crate::message_name::issue(request, MESSAGE_NAME_OMITTED, TARGET, Omits::All)
    {
        features.insert(crate::message_name::FEATURE);
        issues.0.push(names);
    }
    issues
        .0
        .extend(crate::message_name::implied_note(request, "bedrock"));
    if set(request, "metadata") {
        features.insert(REQUEST_METADATA_FEATURE);
        issues.coded(
            "$.metadata",
            "metadata",
            "Converse request metadata is not carried in v1.",
            REQUEST_METADATA_OMITTED,
        );
    }
    if !asks_nothing("contextManagement", &request["contextManagement"]) {
        features.insert(CONTEXT_MANAGEMENT_FEATURE);
        issues.coded(
            "$.contextManagement",
            "contextManagement",
            "Converse has no context-management edits.",
            CONTEXT_MANAGEMENT_NOOP,
        );
    }
    if !request["reasoning"].is_null() {
        issues.coded(
            "$.reasoning",
            "reasoning control",
            "Converse has no portable reasoning control; each model takes its own fields.",
            REASONING_CONTROL_CODE,
        );
    }
    issues.0.extend(crate::strict_schema::signed_reasoning_note(
        request, "bedrock", TARGET,
    ));
    if arr(&request["include"])
        .iter()
        .any(|entry| entry != "reasoning.encrypted_content")
    {
        issues.add(
            "$.include",
            "response include",
            "Converse returns no optional response parts.",
        );
    }
    let format = &request["text"]["format"];
    if !format.is_null() && kind(format) != "text" {
        issues.add(
            "$.text.format",
            "structured output",
            "Converse structured output is not carried in v1.",
        );
    }
    if !request["text"]["verbosity"].is_null() {
        issues.add(
            "$.text.verbosity",
            "text verbosity",
            "Converse has no verbosity control.",
        );
    }

    let mut builder = Builder {
        issues,
        system: Vec::new(),
        messages: Vec::new(),
        conversation_started: false,
        later_instructions: Vec::new(),
        hoisted: false,
    };
    let mut tool_history = false;
    if let Value::String(text) = &request["instructions"] {
        builder.system.push(json!({"text": text}));
    }
    let question = request["input"]
        .as_str()
        .map(|text| json!({"type": "message", "role": "user", "content": text}));
    let history = crate::pathed_items::pathed_items(request)
        .chain(question.iter().map(|item| (item, "$.input".to_owned())));
    for (item, at) in history {
        let turn = item["assistantMessageId"].as_str();
        match kind(item) {
            "message" => {
                let role = item["role"].as_str().unwrap_or("");
                if role == "system" || role == "developer" {
                    builder.system_text(&item["content"], &at);
                    continue;
                }
                builder.conversation_started = true;
                if role == "user" {
                    builder.place_instructions(&at);
                    for block in user_blocks(
                        &item["content"],
                        &format!("{at}.content"),
                        &mut builder.issues,
                        true,
                    ) {
                        builder.push("user", block, &at, None, false);
                    }
                    continue;
                }
                let turn = if role == "assistant" { turn } else { None };
                let parts = match &item["content"] {
                    Value::String(text) => {
                        vec![json!({"type": "output_text", "text": text, "annotations": []})]
                    }
                    content => arr(content).to_vec(),
                };
                for (part_index, part) in parts.iter().enumerate() {
                    let part_at = format!("{at}.content[{part_index}]");
                    if kind(part) == "output_text" && present(part, "providerState") {
                        let state = part["providerState"][0]["type"]
                            .as_str()
                            .unwrap_or("unknown");
                        builder.issues.coded(
                            &format!("{part_at}.providerState"),
                            &format!("{state} text replay state"),
                            "Converse text blocks carry no replay state, and another provider's cannot be dropped silently.",
                            FOREIGN_REASONING_CODE,
                        );
                    } else if kind(part) == "output_text"
                        && arr(&part["annotations"]).is_empty()
                        && !present(part, "logprobs")
                    {
                        // Converse refuses blank text, which an agent sends beside a tool call.
                        if part["text"]
                            .as_str()
                            .is_some_and(|text| !text.trim().is_empty())
                        {
                            builder.push(
                                "assistant",
                                json!({"text": part["text"]}),
                                &at,
                                turn,
                                false,
                            );
                        }
                    } else {
                        builder.issues.add(
                            &part_at,
                            &format!("assistant {} content", kind(part)),
                            "Converse replays assistant text without annotations.",
                        );
                    }
                }
            }
            "reasoning" => {
                builder.conversation_started = true;
                if let Some(block) = reasoning_block(item, &at, &mut builder.issues) {
                    builder.push("assistant", block, &at, turn, has_signed(item));
                }
            }
            "function_call" => {
                builder.conversation_started = true;
                tool_history = true;
                if let Some(block) = tool_use(item, &at, &mut builder.issues) {
                    builder.push("assistant", block, &at, turn, false);
                }
            }
            "function_call_output" => {
                builder.conversation_started = true;
                tool_history = true;
                let block = tool_result(item, &at, &mut builder.issues, wire);
                builder.push("user", block, &at, None, false);
            }
            other => {
                builder.conversation_started = true;
                builder.issues.add(
                    &at,
                    &format!("{other} item"),
                    "Converse v1 carries messages, reasoning, function calls and their results.",
                );
            }
        }
    }

    // A trailing assistant turn is a prefill, which a user turn would end, so
    // an instruction after it goes with the system text.
    if builder.ends_with_user() {
        builder.place_instructions("$.input");
    }
    let Builder {
        mut issues,
        mut system,
        messages,
        later_instructions,
        hoisted,
        ..
    } = builder;
    system.extend(later_instructions);
    if hoisted {
        features.insert(INSTRUCTION_HOIST_FEATURE);
        issues.coded(
            "$.input",
            "non-leading system or developer instruction",
            "Converse takes system content before the conversation only, so a later instruction is sent as text in the adjacent user turn.",
            INSTRUCTION_HOISTED,
        );
    }
    let mut body = json!({
        "messages": messages
            .into_iter()
            .map(|message| json!({"role": message.role, "content": message.content}))
            .collect::<Vec<_>>(),
    });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    let mut inference = Map::new();
    if set(request, "maxOutputTokens") {
        let maximum = &request["maxOutputTokens"];
        if maximum
            .as_f64()
            .is_none_or(|value| value.fract() != 0.0 || value < 1.0)
        {
            issues.add(
                "$.maxOutputTokens",
                "output token limit",
                "Converse takes a positive integer maxTokens.",
            );
        }
        inference.insert("maxTokens".into(), maximum.clone());
    }
    if set(request, "temperature") {
        inference.insert("temperature".into(), request["temperature"].clone());
    }
    if set(request, "topP") {
        inference.insert("topP".into(), request["topP"].clone());
    }
    if set(request, "stop") {
        let stop = match &request["stop"] {
            Value::String(text) => vec![json!(text)],
            stop => arr(stop).to_vec(),
        };
        if !stop.is_empty() {
            inference.insert("stopSequences".into(), json!(stop));
        }
    }
    if !inference.is_empty() {
        body["inferenceConfig"] = Value::Object(inference);
    }

    let tools = arr(&request["tools"]);
    let mut functions = Vec::new();
    for (index, tool) in tools.iter().enumerate() {
        let at = format!("$.tools[{index}]");
        if kind(tool) != "function" {
            issues.add(
                &at,
                &format!("{} tool", kind(tool)),
                "Converse v1 takes function tools only.",
            );
            continue;
        }
        if crate::strict_schema::extends_tool(tool) && foreign(tool) {
            issues.add(
                &format!("{at}.extensions"),
                "tool extensions",
                "Converse has no carrier for wire extensions.",
            );
        }
        // Converse's ToolInputSchema is a JSON schema whose top level is an
        // object. An omitted schema gets the empty object schema; an explicit
        // null is a schema Converse has no form for.
        match tool.get("parameters") {
            Some(Value::Null) => issues.coded(
                &format!("{at}.parameters"),
                "null tool input schema",
                "Converse tool input schemas are JSON objects; omit the schema instead of sending null.",
                NULL_TOOL_SCHEMA_CODE,
            ),
            Some(parameters) if parameters["type"] != "object" => issues.add(
                &format!("{at}.parameters"),
                "tool input schema that is not an object schema",
                "Converse tool input schemas must have a top-level \"type\": \"object\".",
            ),
            _ => {}
        }
        let schema = match tool.get("parameters") {
            Some(parameters) if !parameters.is_null() => parameters.clone(),
            _ => json!({"type": "object", "properties": {}}),
        };
        let mut spec = json!({"name": tool["name"], "inputSchema": {"json": schema}});
        if set(tool, "description") {
            spec["description"] = tool["description"].clone();
        }
        functions.push(json!({"toolSpec": spec}));
    }
    if let Some(strict) = crate::strict_schema::omitted_issue(request, STRICT_TOOLS_OMITTED) {
        features.insert(crate::strict_schema::FEATURE);
        issues.0.push(strict);
    }
    issues.0.extend(crate::strict_schema::helper_note(
        request,
        STRICT_TOOLS_OMITTED,
    ));
    let choice = &request["toolChoice"];
    if choice == "none" {
        features.insert("tool_choice.none");
        issues.coded(
            "$.toolChoice",
            "tool choice none",
            "Converse has no tool choice \"none\", and omitting the tools would change what the model may do; it is refused under every policy.",
            TOOL_CHOICE_NONE_CODE,
        );
    }
    if !functions.is_empty() || !tools.is_empty() {
        let mut tool_choice = None;
        if choice.is_null() || choice == "auto" {
            features.insert("tool_choice.auto");
        } else if choice == "required" {
            features.insert("tool_choice.required");
            tool_choice = Some(json!({"any": {}}));
        } else if choice.is_object() && kind(choice) == "function" {
            features.insert("tool_choice.named");
            if !wire.named_tool_choice {
                issues.coded(
                    "$.toolChoice",
                    "named tool choice",
                    "This model's reviewed Converse wire record does not take a named tool choice.",
                    NAMED_TOOL_CHOICE_CODE,
                );
            }
            tool_choice = Some(json!({"tool": {"name": choice["name"]}}));
        } else if choice != "none" {
            issues.add(
                "$.toolChoice",
                "tool choice",
                "Converse takes auto, any (required) or a named function tool.",
            );
        }
        let mut config = json!({"tools": functions});
        if let Some(tool_choice) = tool_choice {
            config["toolChoice"] = tool_choice;
        }
        body["toolConfig"] = config;
    } else {
        if !choice.is_null() && choice != "auto" && choice != "none" {
            issues.add(
                "$.toolChoice",
                "tool choice without tools",
                "There are no tools to choose from.",
            );
        }
        if tool_history {
            issues.add(
                "$.tools",
                "tool history without tools",
                "Converse requires the tool definitions whenever the history holds tool calls or results.",
            );
        }
    }
    (Built { body, features }, issues)
}

/// Converse refuses a past call or result in a request that declares no tools.
const PLACES: Places = Places {
    text_tool_results: true,
    tool_history_needs_tools: true,
    ..Places::none(BEDROCK_CONVERSE)
};

/// What a request needs from Converse: its fidelity report under `policy`, and
/// the request features it uses.
pub fn analyze(
    request: &Value,
    policy: FidelityPolicy,
    wire: ConverseWire,
) -> (FidelityReport, BTreeSet<&'static str>) {
    let mut used = BTreeSet::new();
    let report = analyzed(
        request,
        &PLACES,
        policy,
        || Ok(profile()),
        |carried| {
            let (built, issues) = build(carried, wire);
            let issues = issues
                .0
                .into_iter()
                .map(|mut issue| {
                    issue.provider_profile_id = Some(PROFILE_ID.into());
                    issue
                })
                .collect();
            let features = built.features.iter().map(|name| (*name).into()).collect();
            used = built.features;
            apply_provider_degradations(&profile(), &features, issues, policy)
        },
    )
    .expect("Converse's own profile is valid");
    (report, used)
}

/// The Converse body for a request; the model id and stream choice ride the path.
/// What best effort drops is never sent: `analyze` refuses it or reports it dropped.
pub fn encode(request: &Value, wire: ConverseWire) -> Result<Value, RouterError> {
    let (built, issues) = build(&carried(request, &PLACES), wire);
    let refused: Vec<_> = issues
        .0
        .into_iter()
        .filter(|issue| {
            issue.fidelity == Fidelity::Unsupported
                && !issue
                    .code
                    .as_deref()
                    .is_some_and(|code| DEGRADED.contains(&code))
        })
        .collect();
    if !refused.is_empty() {
        return Err(FidelityError::new(refused, FidelityPhase::Request).into());
    }
    Ok(built.body)
}

// ── Response ────────────────────────────────────────────────────────────

fn malformed(message: String) -> RouterError {
    crate::canonical::unsupported("$", &message)
}

fn object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, RouterError> {
    value
        .as_object()
        .ok_or_else(|| malformed(format!("{path}: expected object")))
}

fn string<'a>(value: &'a Value, path: &str) -> Result<&'a str, RouterError> {
    value
        .as_str()
        .ok_or_else(|| malformed(format!("{path}: expected string")))
}

fn termination(native: &Value, path: &str) -> Result<Value, RouterError> {
    let native = string(native, path)?;
    let reason = match native {
        "end_turn" | "stop_sequence" => "stop",
        "tool_use" => "tool_calls",
        "max_tokens" | "model_context_window_exceeded" => "length",
        "guardrail_intervened" | "content_filtered" => "content_filter",
        // Converse's own report that what the model wrote is not a valid response.
        "malformed_model_output" | "malformed_tool_use" => {
            return Err(malformed(format!("{path}: Converse reported {native}")));
        }
        _ => "unknown",
    };
    Ok(json!({"reason": reason, "nativeReason": native}))
}

fn status(termination: &Value) -> &'static str {
    match termination["reason"].as_str() {
        Some("error" | "cancelled") => "failed",
        Some("length" | "content_filter") => "incomplete",
        _ => "completed",
    }
}

fn non_negative_integer(value: &Value) -> Option<u64> {
    if let Some(count) = value.as_u64() {
        return Some(count);
    }
    value
        .as_f64()
        .filter(|count| count.is_finite() && count.fract() == 0.0 && *count >= 0.0)
        .map(|count| count as u64)
}

fn count(raw: &Value, path: &str, required: bool) -> Result<Option<u64>, RouterError> {
    if raw.is_null() {
        if required {
            return Err(malformed(format!("{path}: expected a token count")));
        }
        return Ok(None);
    }
    non_negative_integer(raw)
        .map(Some)
        .ok_or_else(|| malformed(format!("{path}: expected a non-negative integer")))
}

// Converse counts cache reads and writes apart from `inputTokens`, and its
// `totalTokens` includes both; normalization checks that total. `None` says
// that Converse reported no usage.
fn usage(value: &Value, path: &str) -> Result<Option<Value>, RouterError> {
    if value.is_null() {
        return Ok(None);
    }
    let raw = object(value, path)?;
    let field = |key: &str| raw.get(key).unwrap_or(&Value::Null);
    let snapshot = RawProviderUsageSnapshot {
        input_tokens: count(field("inputTokens"), &format!("{path}.inputTokens"), true)?,
        output_tokens: count(field("outputTokens"), &format!("{path}.outputTokens"), true)?,
        total_tokens: count(field("totalTokens"), &format!("{path}.totalTokens"), true)?,
        cached_tokens: count(
            field("cacheReadInputTokens"),
            &format!("{path}.cacheReadInputTokens"),
            false,
        )?,
        cache_write_tokens: count(
            field("cacheWriteInputTokens"),
            &format!("{path}.cacheWriteInputTokens"),
            false,
        )?,
        ..RawProviderUsageSnapshot::default()
    };
    let usage = normalize_provider_usage(&snapshot, &profile())
        .map_err(|_| malformed(format!("{path}: inconsistent usage")))?;
    serde_json::to_value(usage)
        .map(Some)
        .map_err(|_| malformed(format!("{path}: invalid usage")))
}

// A client tool use may name its type, and AWS's Claude models do; only
// `tool_use` is one. A server tool use or any other type is refused.
fn assert_client_tool_use(tool: &Map<String, Value>, at: &str) -> Result<(), RouterError> {
    match tool.get("type") {
        None => Ok(()),
        Some(kind) if kind == "tool_use" => Ok(()),
        Some(kind) => Err(malformed(format!(
            "{at}.type: unsupported Converse tool use {kind}"
        ))),
    }
}

fn replay_state(state: Value, path: &str) -> Result<Value, RouterError> {
    serde_json::from_value::<tokedex_core::ir::ProviderReplayState>(state.clone())
        .ok()
        .filter(|_| {
            let probe = json!({"type": "reasoning", "id": "rs_probe", "assistantMessageId": "msg_probe", "content": [], "summary": [], "providerState": [state]});
            validate_canonical_value("OutputItemSchema", &probe).is_ok()
        })
        .map(|_| state.clone())
        .ok_or_else(|| malformed(format!("{path}: invalid {} replay state", kind(&state))))
}

fn tool_input(raw: &Value, path: &str) -> Result<String, RouterError> {
    if !raw.is_object() {
        return Err(malformed(format!("{path}: expected a JSON object")));
    }
    Ok(raw.to_string())
}

fn id(kind: &str) -> String {
    create_canonical_id(canonical_item_id_kind(kind))
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

fn only<'a>(value: &'a Map<String, Value>, path: &str) -> Result<&'a str, RouterError> {
    let mut keys = value.keys();
    match (keys.next(), keys.next()) {
        (Some(key), None) => Ok(key),
        _ => Err(malformed(format!("{path}: expected exactly one member"))),
    }
}

/// Decodes a Converse response into a canonical response value.
pub fn decode_response(raw: &Value, model: &str) -> Result<Value, RouterError> {
    let response = object(raw, "$")?;
    let output = object(response.get("output").unwrap_or(&Value::Null), "$.output")?;
    let message = object(
        output.get("message").unwrap_or(&Value::Null),
        "$.output.message",
    )?;
    if message.get("role") != Some(&json!("assistant")) {
        return Err(malformed(
            "$.output.message.role: expected \"assistant\"".into(),
        ));
    }
    let content = message
        .get("content")
        .and_then(Value::as_array)
        .ok_or_else(|| malformed("$.output.message.content: expected a list".into()))?;
    let termination = termination(&raw["stopReason"], "$.stopReason")?;
    let usage = usage(&raw["usage"], "$.usage")?;
    let assistant = id("message");
    let mut call_ids = BTreeSet::new();
    // One canonical item per Converse block, so a replay rebuilds the blocks
    // a reasoning signature is bound to.
    let mut items = Vec::new();
    for (index, entry) in content.iter().enumerate() {
        let at = format!("$.output.message.content[{index}]");
        let block = object(entry, &at)?;
        let member = only(block, &at)
            .map_err(|_| malformed(format!("{at}: expected exactly one content block member")))?;
        let value = &block[member];
        let mut item = match member {
            "text" if value.is_string() => json!({
                "type": "message", "id": id("message"), "role": "assistant",
                "content": [{"type": "output_text", "text": value, "annotations": []}]
            }),
            "toolUse" => {
                let at = format!("{at}.toolUse");
                let tool = object(value, &at)?;
                assert_client_tool_use(tool, &at)?;
                let call_id = string(
                    tool.get("toolUseId").unwrap_or(&Value::Null),
                    &format!("{at}.toolUseId"),
                )?;
                if !call_ids.insert(call_id.to_owned()) {
                    return Err(malformed(format!("{at}.toolUseId repeats a tool use id")));
                }
                let name = string(
                    tool.get("name").unwrap_or(&Value::Null),
                    &format!("{at}.name"),
                )?;
                let arguments = tool_input(
                    tool.get("input").unwrap_or(&Value::Null),
                    &format!("{at}.input"),
                )?;
                json!({
                    "type": "function_call", "id": id("function_call"),
                    "callId": call_id, "callIdSource": "provider", "name": name, "arguments": arguments
                })
            }
            "reasoningContent" => {
                let at = format!("{at}.reasoningContent");
                let reasoning = object(value, &at)?;
                let kind = only(reasoning, &at)?;
                if kind == "redactedContent" {
                    let data = string(&reasoning[kind], &format!("{at}.redactedContent"))?;
                    let state = replay_state(
                        json!({"type": "bedrock.redacted_reasoning", "data": data}),
                        &at,
                    )?;
                    json!({"type": "reasoning", "id": id("reasoning"), "content": [], "summary": [], "providerState": [state]})
                } else {
                    let text = object(&reasoning[kind], &format!("{at}.reasoningText"))
                        .ok()
                        .filter(|_| kind == "reasoningText")
                        .ok_or_else(|| malformed(format!("{at}.reasoningText: expected object")))?;
                    let body = string(
                        text.get("text").unwrap_or(&Value::Null),
                        &format!("{at}.reasoningText.text"),
                    )?;
                    let mut item = json!({
                        "type": "reasoning", "id": id("reasoning"),
                        "content": [{"type": "reasoning_text", "text": body}], "summary": []
                    });
                    match text.get("signature") {
                        None | Some(Value::Null) => {}
                        Some(signature) => {
                            let signature =
                                string(signature, &format!("{at}.reasoningText.signature"))?;
                            item["providerState"] = json!([replay_state(
                                json!({"type": "bedrock.reasoning", "signature": signature}),
                                &at,
                            )?]);
                        }
                    }
                    item
                }
            }
            other => {
                return Err(malformed(format!(
                    "{at}: unsupported Converse content block \"{other}\""
                )));
            }
        };
        item["idSource"] = json!("router");
        item["assistantMessageId"] = json!(assistant);
        item["status"] = json!("completed");
        items.push(item);
    }
    let mut response = json!({
        "object": "response",
        "id": create_canonical_id("response"),
        "provider": PROVIDER,
        "model": model,
        "createdAt": now(),
        "status": status(&termination),
        "output": items,
        "termination": termination,
    });
    if let Some(usage) = usage {
        response["usage"] = usage;
    }
    let mut unknown = UnknownMembers::default();
    unknown.note(raw, &CONVERSE);
    unknown.extend(&mut response);
    Ok(response)
}

// ── Stream ──────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockKind {
    Text,
    Reasoning,
    Redacted,
    Tool,
}

impl BlockKind {
    fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Reasoning => "reasoning",
            Self::Redacted => "redacted",
            Self::Tool => "tool",
        }
    }
}

struct Block {
    kind: BlockKind,
    output_index: usize,
    item: Value,
    text: String,
    signature: Option<String>,
}

const KNOWN_EVENTS: &[&str] = &[
    "messageStart",
    "contentBlockStart",
    "contentBlockDelta",
    "contentBlockStop",
    "messageStop",
    "metadata",
];

fn block_index(event: &Map<String, Value>, path: &str) -> Result<u64, RouterError> {
    event
        .get("contentBlockIndex")
        .and_then(non_negative_integer)
        .ok_or_else(|| {
            malformed(format!(
                "{path}.contentBlockIndex: expected a non-negative integer"
            ))
        })
}

/// Decodes ConverseStream events (`:event-type` and parsed JSON payload) into
/// canonical stream event values.
pub struct ConverseStream {
    model: String,
    response_id: String,
    assistant_id: String,
    created_at: u64,
    sequence: u64,
    output: Vec<Value>,
    open: BTreeMap<u64, Block>,
    closed: BTreeSet<u64>,
    call_ids: BTreeSet<String>,
    next_block_index: u64,
    started: bool,
    termination: Option<Value>,
    final_usage: Option<Value>,
    saw_metadata: bool,
    unknown: UnknownMembers,
    /// Events nobody has named that came before messageStart.
    early: Vec<(String, Value)>,
}

impl ConverseStream {
    pub fn new(model: &str) -> Self {
        Self {
            model: model.into(),
            response_id: create_canonical_id("response"),
            assistant_id: id("message"),
            created_at: now(),
            sequence: 0,
            output: Vec::new(),
            open: BTreeMap::new(),
            closed: BTreeSet::new(),
            call_ids: BTreeSet::new(),
            next_block_index: 0,
            started: false,
            termination: None,
            final_usage: None,
            saw_metadata: false,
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

    fn unknown_event(&mut self, kind: &str, payload: &Value) -> Result<Value, RouterError> {
        object(payload, "$")?;
        Ok(self.event(json!({"type": "opaque", "dialect": BEDROCK_CONVERSE, "nativeType": kind, "data": payload})))
    }

    fn base_response(&self, status: &str) -> Value {
        json!({
            "object": "response",
            "id": self.response_id,
            "provider": PROVIDER,
            "model": self.model,
            "createdAt": self.created_at,
            "status": status,
            "output": self.output,
        })
    }

    // Converse numbers blocks from 0 in message order. A block must open at
    // the next index, so canonical order is the provider's block order.
    fn fresh(&mut self, index: u64) -> Result<(), RouterError> {
        if self.open.contains_key(&index) || self.closed.contains(&index) {
            return Err(malformed(format!(
                "$.contentBlockIndex: block {index} already started"
            )));
        }
        if index != self.next_block_index {
            return Err(malformed(format!(
                "$.contentBlockIndex: block {index} opened before block {}",
                self.next_block_index
            )));
        }
        self.next_block_index += 1;
        Ok(())
    }

    fn start(&mut self, index: u64, kind: BlockKind, item: Value, out: &mut Vec<Value>) {
        let output_index = self.output.len();
        self.output.push(item.clone());
        let item_id = item["id"].clone();
        let event = self.event(json!({"type": "response.output_item.added", "outputIndex": output_index, "item": item}));
        out.push(event);
        let part = match kind {
            BlockKind::Text => Some(json!({"type": "output_text", "text": "", "annotations": []})),
            BlockKind::Reasoning => Some(json!({"type": "reasoning_text", "text": ""})),
            _ => None,
        };
        if let Some(part) = part {
            let event = self.event(json!({"type": "response.content_part.added", "itemId": item_id, "outputIndex": output_index, "contentIndex": 0, "part": part}));
            out.push(event);
        }
        self.open.insert(
            index,
            Block {
                kind,
                output_index,
                item,
                text: String::new(),
                signature: None,
            },
        );
    }

    fn open_text(&mut self, index: u64, kind: BlockKind, out: &mut Vec<Value>) {
        let item = if kind == BlockKind::Text {
            json!({"type": "message", "id": id("message"), "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress", "role": "assistant", "content": [{"type": "output_text", "text": "", "annotations": []}]})
        } else {
            json!({"type": "reasoning", "id": id("reasoning"), "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress", "content": [{"type": "reasoning_text", "text": ""}], "summary": []})
        };
        self.start(index, kind, item, out);
    }

    fn done(&mut self, index: usize, item: Value, out: &mut Vec<Value>) {
        self.output[index] = item.clone();
        let event = self.event(
            json!({"type": "response.output_item.done", "outputIndex": index, "item": item}),
        );
        out.push(event);
    }

    fn close(&mut self, index: u64, out: &mut Vec<Value>) -> Result<(), RouterError> {
        let block = self
            .open
            .remove(&index)
            .ok_or_else(|| malformed(format!("$.contentBlockIndex: block {index} is not open")))?;
        self.closed.insert(index);
        let at = block.output_index;
        let item_id = block.item["id"].clone();
        let mut item = block.item;
        item["status"] = json!("completed");
        match block.kind {
            BlockKind::Text => {
                let part = json!({"type": "output_text", "text": block.text, "annotations": []});
                let event = self.event(json!({"type": "response.output_text.done", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "text": block.text}));
                out.push(event);
                let event = self.event(json!({"type": "response.content_part.done", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "part": part}));
                out.push(event);
                item["content"] = json!([part]);
            }
            BlockKind::Reasoning => {
                let part = json!({"type": "reasoning_text", "text": block.text});
                let event = self.event(json!({"type": "response.reasoning_text.done", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "text": block.text}));
                out.push(event);
                let event = self.event(json!({"type": "response.content_part.done", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "part": part}));
                out.push(event);
                item["content"] = json!([part]);
                if let Some(signature) = block.signature {
                    let state = replay_state(
                        json!({"type": "bedrock.reasoning", "signature": signature}),
                        "$.delta.reasoningContent.signature",
                    )?;
                    let event = self.event(json!({"type": "response.provider_replay_state.added", "itemId": item_id, "outputIndex": at, "state": state}));
                    out.push(event);
                    item["providerState"] = json!([state]);
                }
            }
            BlockKind::Redacted => {}
            BlockKind::Tool => {
                let input = if block.text.is_empty() {
                    "{}"
                } else {
                    &block.text
                };
                let parsed = serde_json::from_str::<Value>(input).unwrap_or(Value::Null);
                let arguments = tool_input(&parsed, "$.delta.toolUse.input")?;
                let value = if block.text.is_empty() {
                    arguments
                } else {
                    block.text.clone()
                };
                let event = self.event(json!({"type": "response.function_call_arguments.done", "itemId": item_id, "outputIndex": at, "name": item["name"], "value": value}));
                out.push(event);
                item["arguments"] = json!(value);
            }
        }
        self.done(at, item, out);
        Ok(())
    }

    fn delta(
        &mut self,
        event: &Map<String, Value>,
        out: &mut Vec<Value>,
    ) -> Result<(), RouterError> {
        let index = block_index(event, "$")?;
        if self.closed.contains(&index) {
            return Err(malformed(format!(
                "$.contentBlockIndex: block {index} is already stopped"
            )));
        }
        let body = object(event.get("delta").unwrap_or(&Value::Null), "$.delta")?;
        let member = only(body, "$.delta")?;
        let redacted = member == "reasoningContent"
            && object(&body[member], "$.delta.reasoningContent")?.contains_key("redactedContent");
        if !self.open.contains_key(&index)
            && !redacted
            && (member == "text" || member == "reasoningContent")
        {
            self.fresh(index)?;
        }
        match member {
            "text" => {
                let text = string(&body["text"], "$.delta.text")?.to_owned();
                if !self.open.contains_key(&index) {
                    self.open_text(index, BlockKind::Text, out);
                }
                let block = self.open.get_mut(&index).expect("open block");
                if block.kind != BlockKind::Text {
                    return Err(malformed(format!(
                        "$.delta: text on a {} block",
                        block.kind.name()
                    )));
                }
                block.text.push_str(&text);
                let (item_id, at) = (block.item["id"].clone(), block.output_index);
                let event = self.event(json!({"type": "response.output_text.delta", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "delta": text}));
                out.push(event);
            }
            "toolUse" => {
                let Some(block) = self
                    .open
                    .get_mut(&index)
                    .filter(|block| block.kind == BlockKind::Tool)
                else {
                    return Err(malformed(
                        "$.delta.toolUse: input for no started tool use".into(),
                    ));
                };
                let input = string(
                    object(&body["toolUse"], "$.delta.toolUse")?
                        .get("input")
                        .unwrap_or(&Value::Null),
                    "$.delta.toolUse.input",
                )?
                .to_owned();
                block.text.push_str(&input);
                block.item["arguments"] = json!(block.text);
                let (item_id, at) = (block.item["id"].clone(), block.output_index);
                let event = self.event(json!({"type": "response.function_call_arguments.delta", "itemId": item_id, "outputIndex": at, "delta": input}));
                out.push(event);
            }
            "reasoningContent" => {
                let reasoning = object(&body[member], "$.delta.reasoningContent")?;
                let part = only(reasoning, "$.delta.reasoningContent")?;
                if part == "redactedContent" {
                    if self.open.contains_key(&index) {
                        return Err(malformed(
                            "$.delta.reasoningContent.redactedContent: redacted reasoning on an open block"
                                .into(),
                        ));
                    }
                    self.fresh(index)?;
                    let data =
                        string(&reasoning[part], "$.delta.reasoningContent.redactedContent")?;
                    let state = replay_state(
                        json!({"type": "bedrock.redacted_reasoning", "data": data}),
                        "$.delta.reasoningContent.redactedContent",
                    )?;
                    let item = json!({"type": "reasoning", "id": id("reasoning"), "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress", "content": [], "summary": [], "providerState": [state]});
                    self.start(index, BlockKind::Redacted, item, out);
                    return Ok(());
                }
                if !self.open.contains_key(&index) {
                    self.open_text(index, BlockKind::Reasoning, out);
                }
                let block = self.open.get_mut(&index).expect("open block");
                if block.kind != BlockKind::Reasoning {
                    return Err(malformed(format!(
                        "$.delta.reasoningContent: reasoning on a {} block",
                        block.kind.name()
                    )));
                }
                match part {
                    "text" => {
                        if block.signature.is_some() {
                            return Err(malformed(
                                "$.delta.reasoningContent.text: reasoning text after its signature"
                                    .into(),
                            ));
                        }
                        let text =
                            string(&reasoning[part], "$.delta.reasoningContent.text")?.to_owned();
                        block.text.push_str(&text);
                        let (item_id, at) = (block.item["id"].clone(), block.output_index);
                        let event = self.event(json!({"type": "response.reasoning_text.delta", "itemId": item_id, "outputIndex": at, "contentIndex": 0, "delta": text}));
                        out.push(event);
                    }
                    "signature" => {
                        if block.signature.is_some() {
                            return Err(malformed(
                                "$.delta.reasoningContent.signature: a second signature".into(),
                            ));
                        }
                        block.signature = Some(
                            string(&reasoning[part], "$.delta.reasoningContent.signature")?
                                .to_owned(),
                        );
                    }
                    other => {
                        return Err(malformed(format!(
                            "$.delta.reasoningContent: unsupported member \"{other}\""
                        )));
                    }
                }
            }
            other => {
                return Err(malformed(format!(
                    "$.delta: unsupported Converse delta \"{other}\""
                )));
            }
        }
        Ok(())
    }

    /// Decodes one ConverseStream event. One nobody has named is passed on as
    /// `opaque`, unless its name says that it carries content.
    pub fn decode(&mut self, event_type: &str, payload: &Value) -> Result<Vec<Value>, RouterError> {
        if !KNOWN_EVENTS.contains(&event_type) {
            if carries_content(BEDROCK_CONVERSE, event_type) {
                return Err(malformed(format!(
                    "$: unsupported Converse content event \"{event_type}\""
                )));
            }
            if self.started {
                return Ok(vec![self.unknown_event(event_type, payload)?]);
            }
            self.early.push((event_type.into(), payload.clone()));
            return Ok(Vec::new());
        }
        let event = object(payload, "$")?;
        if self.saw_metadata {
            return Err(malformed(format!("$: {event_type} after metadata")));
        }
        if event_type != "messageStart" && !self.started {
            return Err(malformed(format!("$: {event_type} before messageStart")));
        }
        if self.termination.is_some() && event_type != "metadata" {
            return Err(malformed(format!("$: {event_type} after messageStop")));
        }
        self.unknown.note(payload, &CONVERSE);
        let mut out = Vec::new();
        match event_type {
            "messageStart" => {
                if self.started {
                    return Err(malformed("$: a second messageStart".into()));
                }
                if event.get("role") != Some(&json!("assistant")) {
                    return Err(malformed("$.role: expected \"assistant\"".into()));
                }
                self.started = true;
                let response = self.base_response("in_progress");
                let event = self.event(json!({"type": "response.created", "response": response}));
                out.push(event);
                for (kind, payload) in std::mem::take(&mut self.early) {
                    out.push(self.unknown_event(&kind, &payload)?);
                }
            }
            "contentBlockStart" => {
                let index = block_index(event, "$")?;
                self.fresh(index)?;
                let start = object(event.get("start").unwrap_or(&Value::Null), "$.start")?;
                let member = only(start, "$.start")?;
                // Only a client tool use has a start event in v1; Converse's
                // other starts (image, toolResult, server tool use) are refused.
                if member != "toolUse" {
                    return Err(malformed(format!(
                        "$.start: unsupported Converse block start \"{member}\""
                    )));
                }
                let tool = object(&start[member], "$.start.toolUse")?;
                assert_client_tool_use(tool, "$.start.toolUse")?;
                let call_id = string(
                    tool.get("toolUseId").unwrap_or(&Value::Null),
                    "$.start.toolUse.toolUseId",
                )?;
                if !self.call_ids.insert(call_id.to_owned()) {
                    return Err(malformed(
                        "$.start.toolUse.toolUseId repeats a tool use id".into(),
                    ));
                }
                let name = string(
                    tool.get("name").unwrap_or(&Value::Null),
                    "$.start.toolUse.name",
                )?;
                let item = json!({"type": "function_call", "id": id("function_call"), "idSource": "router", "assistantMessageId": self.assistant_id, "status": "in_progress", "callId": call_id, "callIdSource": "provider", "name": name, "arguments": ""});
                self.start(index, BlockKind::Tool, item, &mut out);
            }
            "contentBlockDelta" => self.delta(event, &mut out)?,
            "contentBlockStop" => {
                let index = block_index(event, "$")?;
                self.close(index, &mut out)?;
            }
            "messageStop" => {
                if !self.open.is_empty() {
                    return Err(malformed(
                        "$: messageStop with a content block still open".into(),
                    ));
                }
                self.termination = Some(termination(
                    event.get("stopReason").unwrap_or(&Value::Null),
                    "$.stopReason",
                )?);
            }
            _ => {
                // metadata: the stream's last event, with the usage.
                if self.termination.is_none() {
                    return Err(malformed("$: metadata before messageStop".into()));
                }
                let metrics = object(event.get("metrics").unwrap_or(&Value::Null), "$.metrics")?;
                if metrics
                    .get("latencyMs")
                    .and_then(non_negative_integer)
                    .is_none()
                {
                    return Err(malformed(
                        "$.metrics.latencyMs: expected a non-negative integer".into(),
                    ));
                }
                self.final_usage = usage(event.get("usage").unwrap_or(&Value::Null), "$.usage")?;
                self.saw_metadata = true;
            }
        }
        Ok(out)
    }

    /// Ends the stream once the body is cleanly exhausted. Success needs the
    /// whole lifecycle: a stream that ends before its metadata, even at a
    /// clean frame boundary, is a failed response.
    pub fn finish(&mut self) -> Result<Vec<Value>, RouterError> {
        if !self.started {
            return Err(malformed(
                "Converse stream ended before messageStart".into(),
            ));
        }
        let Some(termination) = self.termination.clone() else {
            return Err(malformed("Converse stream ended before messageStop".into()));
        };
        if !self.saw_metadata {
            return Err(malformed(
                "Converse stream ended before its metadata".into(),
            ));
        }
        let status = status(&termination);
        let mut response = self.base_response(status);
        response["completedAt"] = json!(now());
        if let Some(usage) = self.final_usage.clone() {
            response["usage"] = usage;
        }
        response["termination"] = termination;
        self.unknown.extend(&mut response);
        let kind = match status {
            "failed" => "response.failed",
            "incomplete" => "response.incomplete",
            _ => "response.completed",
        };
        Ok(vec![
            self.event(json!({"type": kind, "response": response})),
        ])
    }
}

// ── Event stream frames ─────────────────────────────────────────────────

fn provider_error(
    subkind: tokedex_core::errors::ProviderErrorSubkind,
    provider: &str,
    model: &str,
    invalid_response: bool,
    provider_type: Option<&str>,
    detail: &str,
    message: &str,
) -> RouterError {
    RouterError::Provider {
        subkind,
        provider: provider.into(),
        model: model.into(),
        status_code: None,
        invalid_response,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: Some(detail.into()),
        upstream: None,
        admitted_fidelity: None,
        message: message.into(),
        provider_code: None,
        provider_type: provider_type.map(str::to_owned),
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}

/// A ConverseStream frame that is not a well-formed event.
pub fn malformed_stream(provider: &str, model: &str) -> RouterError {
    provider_error(
        tokedex_core::errors::ProviderErrorSubkind::ServerError,
        provider,
        model,
        true,
        None,
        "malformed provider stream event",
        "bedrock converse stream: upstream sent a malformed event",
    )
}

// ConverseStream's documented exceptions, as the subkind that classifies each.
fn exception_subkind(exception: &str) -> Option<tokedex_core::errors::ProviderErrorSubkind> {
    use tokedex_core::errors::ProviderErrorSubkind as Kind;
    Some(match exception {
        "throttlingException" => Kind::RateLimit,
        "serviceUnavailableException" => Kind::ServiceUnavailable,
        "validationException" => Kind::BadRequest,
        "internalServerException" | "modelStreamErrorException" => Kind::ServerError,
        _ => return None,
    })
}

// A payload is JSON within serde_json's nesting limit (127 containers), the
// same depth the TypeScript client enforces.
fn payload_json(
    message: &tokedex_core::provider_utils::aws_event_stream::AwsEventStreamMessage,
    provider: &str,
    model: &str,
) -> Result<Value, RouterError> {
    std::str::from_utf8(&message.payload)
        .ok()
        .and_then(|source| serde_json::from_str(source).ok())
        .ok_or_else(|| malformed_stream(provider, model))
}

/// One ConverseStream frame as its event type and JSON payload, or the
/// classified error an exception or protocol error frame reports. An event
/// type Converse may add later is returned for the decoder to pass on.
pub fn stream_event(
    message: &tokedex_core::provider_utils::aws_event_stream::AwsEventStreamMessage,
    provider: &str,
    model: &str,
) -> Result<(String, Value), RouterError> {
    let required = |name: &str| {
        message
            .string(name)
            .map(str::to_owned)
            .ok_or_else(|| malformed_stream(provider, model))
    };
    match required(":message-type")?.as_str() {
        "exception" => {
            let exception = required(":exception-type")?;
            // A modeled exception's payload is a structure. It is checked, but
            // its prose is not carried: a stream exception arrives after a
            // 200, so it has no HTTP status to report it under.
            if !payload_json(message, provider, model)?.is_object() {
                return Err(malformed_stream(provider, model));
            }
            let known = exception_subkind(&exception);
            Err(provider_error(
                known.unwrap_or(tokedex_core::errors::ProviderErrorSubkind::ServerError),
                provider,
                model,
                false,
                known.map(|_| exception.as_str()),
                "provider reported a stream exception",
                "bedrock converse stream: provider reported an exception",
            ))
        }
        // A protocol-level error names itself in two string headers and has
        // no typed payload; one without both is malformed.
        "error" => {
            required(":error-code")?;
            required(":error-message")?;
            Err(provider_error(
                tokedex_core::errors::ProviderErrorSubkind::ServerError,
                provider,
                model,
                false,
                None,
                "provider reported a stream error",
                "bedrock converse stream: provider reported an error",
            ))
        }
        "event" => Ok((
            required(":event-type")?,
            payload_json(message, provider, model)?,
        )),
        _ => Err(malformed_stream(provider, model)),
    }
}
