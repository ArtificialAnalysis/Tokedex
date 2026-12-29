//! What xAI's Responses API refuses, is not sent, or takes and ignores. The TypeScript reference
//! is `codecs/src/responses/xai.ts`.
use super::{located_input_parts, names_caller, xai_foreign_reasoning_state};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

const EXTENSION: &str = "/extensions/openai.responses";
/// Raw extension keys xAI takes only as typed fields, where its differences are applied.
const TYPED_ONLY: [(&str, &[&str]); 3] = [
    (
        "",
        &[
            "background",
            "prompt",
            "conversation",
            "previous_response_id",
            "modalities",
            "audio",
            "include",
            "input",
            "tools",
            "tool_choice",
            "reasoning",
            "text",
            "stream_options",
            "prompt_cache_key",
            "service_tier",
        ],
    ),
    (
        "/reasoning",
        &["summary", "context", "mode", "effort", "budget_tokens"],
    ),
    ("/text", &["format"]),
];

fn asked(values: &Value) -> impl Iterator<Item = &str> {
    values
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn extension<'a>(request: &'a Value, carrier: &str, key: &str) -> Option<&'a Value> {
    request.pointer(&format!("{carrier}{EXTENSION}"))?.get(key)
}

/// The controls, tools and history xAI refuses. Only a grammar and a plain web search depend on
/// the policy.
pub(super) fn refusals(request: &Value) -> Vec<FidelityIssue> {
    let mut issues = Vec::new();
    let mut refuse = |path: &str, feature: &str, reason: &str| {
        issues.push(FidelityIssue {
            code: Some("provider.fidelity.xai.unsupported".into()),
            ..unsupported(path, feature, Some(reason))
        });
    };
    if request["background"] == true {
        refuse(
            "$.background",
            "background response",
            "xAI Responses refuses background responses.",
        );
    }
    for (field, feature, reason) in [
        (
            "prompt",
            "stored prompt template",
            "xAI Responses has no stored prompt templates.",
        ),
        (
            "conversation",
            "stored conversation",
            "xAI Responses has no stored conversations.",
        ),
        (
            "previousResponseId",
            "previous response chaining",
            "The router keeps xAI conversations stateless; history is replayed in full.",
        ),
    ] {
        if !request[field].is_null() {
            refuse(&format!("$.{field}"), feature, reason);
        }
    }
    let text_only = "xAI Responses returns text only.";
    if asked(&request["modalities"]).any(|modality| modality != "text") {
        refuse("$.modalities", "audio output", text_only);
    }
    if !request["audio"].is_null() {
        refuse("$.audio", "audio output", text_only);
    }
    let reasoning = &request["reasoning"];
    if !reasoning["context"].is_null() {
        refuse(
            "$.reasoning.context",
            "reasoning context control",
            "xAI Responses has no reasoning context control.",
        );
    }
    if let Some(mode) = reasoning["mode"]
        .as_str()
        .filter(|mode| *mode != "standard")
    {
        refuse(
            "$.reasoning.mode",
            &format!("reasoning mode {mode}"),
            "xAI Responses has no reasoning modes.",
        );
    }
    for (index, value) in asked(&request["include"]).enumerate() {
        if !matches!(
            value,
            "reasoning.encrypted_content" | "message.output_text.logprobs"
        ) {
            refuse(
                &format!("$.include[{index}]"),
                &format!("include {value}"),
                "xAI Responses has no hosted tool results to include.",
            );
        }
    }
    let best_effort = request["fidelity"] == "best_effort";
    let choice = &request["toolChoice"];
    let tools = || {
        request["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
    };
    let mut names = BTreeSet::new();
    for (index, tool) in tools() {
        let kind = tool["type"].as_str().unwrap_or("");
        if matches!(kind, "function" | "custom") {
            // A custom tool's calls come back as function calls, told apart by name.
            if !names.insert(tool["name"].as_str()) {
                refuse(
                    &format!("$.tools[{index}].name"),
                    "tool name declared twice",
                    "xAI tells a custom tool's calls from a function's by name alone.",
                );
            }
            let raw = tool.pointer(EXTENSION).and_then(Value::as_object);
            for (field, _) in raw
                .filter(|_| kind == "custom")
                .into_iter()
                .flatten()
                .filter(|(_, value)| !value.is_null())
            {
                refuse(
                    &format!("$.tools[{index}].extensions.openai.responses.{field}"),
                    &format!("raw Responses field {field}"),
                    "xAI is sent a custom tool as a function, which has no place for this field.",
                );
            }
        } else if !(best_effort
            && *tool == json!({"type": "web_search"})
            && (choice.is_null() || choice == "auto"))
        {
            refuse(
                &format!("$.tools[{index}]"),
                &format!("{kind} tool"),
                "xAI Responses here serves functions, translated custom tools and automatic web search at best effort.",
            );
        }
    }
    if let Some(kind) = choice["type"]
        .as_str()
        .filter(|kind| !matches!(*kind, "function" | "custom"))
    {
        refuse(
            "$.toolChoice",
            &format!("{kind} tool choice"),
            "xAI Responses accepts auto, none, required or one named function.",
        );
    }
    for (index, item) in request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let kind = item["type"].as_str().unwrap_or("");
        if !matches!(
            kind,
            "message"
                | "reasoning"
                | "function_call"
                | "function_call_output"
                | "custom_tool_call"
                | "custom_tool_call_output"
                | "compaction"
                | "context_compaction"
        ) {
            refuse(
                &format!("$.input[{index}]"),
                &format!("{kind} item"),
                "xAI Responses here replays messages, reasoning and function calls only.",
            );
        } else if names_caller(item) {
            refuse(
                &format!("$.input[{index}].caller"),
                "tool caller",
                "xAI Responses has no field for what made a tool call.",
            );
        }
    }
    for (carrier, keys) in TYPED_ONLY {
        for key in keys {
            if extension(request, carrier, key).is_some() {
                refuse(
                    &format!(
                        "${}.extensions.openai.responses.{key}",
                        carrier.replace('/', ".")
                    ),
                    &format!("raw {key} extension"),
                    "xAI Responses takes this control only as a typed field, where its xAI differences are applied.",
                );
            }
        }
    }
    // Best effort tells the model a grammar the string function can't enforce; strict refuses it.
    for (index, tool) in tools().filter(|_| !best_effort) {
        if tool["type"] == "custom" && tool["format"]["type"] == "grammar" {
            refuse(
                &format!("$.tools[{index}].format"),
                "custom tool grammar",
                "A function taking one string cannot enforce a custom tool grammar.",
            );
        }
    }
    issues
}

/// A control xAI takes and ignores: its code, path, feature and reason.
type Note<'a> = (&'a str, &'a str, &'a str, &'a str);

const MAX_OUTPUT_TOKENS: Note = (
    "max_output_tokens_not_enforced",
    "$.maxOutputTokens",
    "maximum output tokens",
    "xAI accepts max_output_tokens but does not hold a response to it as a hard cap.",
);
const VERBOSITY: Note = (
    "text_verbosity_ignored",
    "$.text.verbosity",
    "text verbosity",
    "xAI Responses accepts text.verbosity but ignores it.",
);
const TRUNCATION: Note = (
    "truncation_ignored",
    "$.truncation",
    "automatic truncation",
    "xAI Responses accepts truncation but never truncates.",
);
const SAFETY_IDENTIFIER: Note = (
    "safety_identifier_ignored",
    "$.providerOptions.openai.safetyIdentifier",
    "safety identifier",
    "xAI Responses accepts safety_identifier but ignores it.",
);
const MAX_TOOL_CALLS: Note = (
    "max_tool_calls_ignored",
    "$.maxToolCalls",
    "maximum tool calls",
    "xAI Responses accepts max_tool_calls but ignores it.",
);
const LOGPROBS: Note = (
    "logprobs_ignored",
    "$.logprobs",
    "token log probabilities",
    "xAI Responses accepts logprob requests but returns no log probabilities.",
);
const SERVICE_TIER: Note = (
    "service_tier_ignored",
    "$.serviceTier",
    "flex or auto service tier",
    "xAI accepts the flex and auto tiers and serves both on its default tier.",
);
const STORE: Note = (
    "store_sent_false",
    "$.store",
    "response storage",
    "The router keeps xAI responses stateless and sends store false; xAI also answers store true with store false on a zero-retention account.",
);
const DOCUMENT_TOOL: &str = "xAI may read an attached file with a document tool of its own and returns that call in its output. The call is xAI's, never one for the caller to answer, so the router leaves it out of the output and reports it in the response's xai.responses metadata.";
const OBFUSCATION: Note = (
    "stream_obfuscation_ignored",
    "$.streamOptions.includeObfuscation",
    "stream obfuscation",
    "xAI Responses accepts stream_options.include_obfuscation but never adds obfuscation to its stream events.",
);
const REASONING_STATE: Note = (
    "reasoning_state_withheld",
    "$.include",
    "encrypted reasoning",
    "xAI returns encrypted reasoning whether or not it is asked for; the router passes it on only to a request whose include names reasoning.encrypted_content, so without it the model does not see its earlier reasoning on the next turn.",
);

struct Losses<'a> {
    profile: &'a Value,
    features: BTreeSet<String>,
    issues: Vec<FidelityIssue>,
}

impl Losses<'_> {
    /// A control xAI is not sent, which the profile's rule for `feature` approves at best effort.
    fn omit(&mut self, asked: bool, feature: &str) {
        let mut rules = self.profile["degradations"]
            .as_array()
            .into_iter()
            .flatten();
        let Some(rule) = rules.find(|rule| asked && rule["source"] == feature) else {
            return;
        };
        if self.features.insert(feature.to_owned()) {
            self.issues.push(FidelityIssue {
                code: rule["code"].as_str().map(str::to_owned),
                ..unsupported(
                    rule["path"].as_str().unwrap_or("$"),
                    rule["feature"].as_str().unwrap_or(feature),
                    rule["reason"].as_str(),
                )
            });
        }
    }

    /// A control xAI takes and ignores, told once however it was asked for.
    fn note(&mut self, asked: bool, (code, path, feature, reason): Note) {
        let code = Some(format!("provider.xai.{code}"));
        if asked && !self.issues.iter().any(|issue| issue.code == code) {
            self.issues.push(FidelityIssue {
                code,
                fidelity: Fidelity::Native,
                provider_profile_id: self.profile["id"].as_str().map(str::to_owned),
                ..unsupported(path, feature, Some(reason))
            });
        }
    }
}

/// What xAI is not sent, each with the profile rule's feature that approves it at best effort, and
/// what it takes and ignores, in TypeScript's order.
pub(super) fn losses(request: &Value, profile: &Value) -> (BTreeSet<String>, Vec<FidelityIssue>) {
    let given = |field: &str| !request[field].is_null();
    let cache = &request["promptCache"];
    let summary = request["reasoning"].get("summary");
    let document = located_input_parts(request).find_map(|(part, path, _)| {
        let image = part["source"]["mediaType"]
            .as_str()
            .is_some_and(|media| media.trim().to_ascii_lowercase().starts_with("image/"));
        (part["type"] == "input_file" && !image).then_some(path)
    });
    let mut found = Losses {
        profile,
        features: BTreeSet::new(),
        issues: Vec::new(),
    };
    found.omit(
        request["input"]
            .as_array()
            .is_some_and(|items| items.iter().any(xai_foreign_reasoning_state)),
        "xai.foreign_reasoning_state",
    );
    found.omit(given("metadata"), "xai.metadata");
    found.note(given("maxOutputTokens"), MAX_OUTPUT_TOKENS);
    found.note(!request["text"]["verbosity"].is_null(), VERBOSITY);
    found.omit(
        summary.is_some_and(|summary| summary.is_null() || summary == "concise"),
        "xai.reasoning_summary",
    );
    found.note(request["truncation"] == "auto", TRUNCATION);
    found.note(
        !request["providerOptions"]["openai"]["safetyIdentifier"].is_null(),
        SAFETY_IDENTIFIER,
    );
    found.note(given("maxToolCalls"), MAX_TOOL_CALLS);
    found.note(
        request["logprobs"]["enabled"] == true
            || asked(&request["include"]).any(|value| value == "message.output_text.logprobs"),
        LOGPROBS,
    );
    found.note(
        matches!(request["serviceTier"].as_str(), Some("flex" | "auto")),
        SERVICE_TIER,
    );
    found.omit(
        ["retention", "mode", "ttl"]
            .iter()
            .any(|field| !cache[*field].is_null())
            || cache["extensions"]["openai.responses"]
                .as_object()
                .is_some_and(|fields| fields.values().any(|value| !value.is_null())),
        "xai.prompt_cache_options",
    );
    found.note(request["store"] == true, STORE);
    found.note(
        document.is_some(),
        (
            "document_tool_calls_reported",
            document.as_deref().unwrap_or("$.input"),
            "xAI's own document tool",
            DOCUMENT_TOOL,
        ),
    );
    // The same controls, asked for in the raw extension.
    let raw = request.pointer(EXTENSION).and_then(Value::as_object);
    for key in raw.into_iter().flat_map(Map::keys) {
        match key.as_str() {
            "metadata" => found.omit(true, "xai.metadata"),
            "prompt_cache_retention" | "prompt_cache_options" => {
                found.omit(true, "xai.prompt_cache_options");
            }
            "max_output_tokens" => found.note(true, MAX_OUTPUT_TOKENS),
            "truncation" => found.note(true, TRUNCATION),
            "safety_identifier" => found.note(true, SAFETY_IDENTIFIER),
            "max_tool_calls" => found.note(true, MAX_TOOL_CALLS),
            "top_logprobs" => found.note(true, LOGPROBS),
            "store" => found.note(true, STORE),
            _ => {}
        }
    }
    found.note(
        extension(request, "/text", "verbosity").is_some(),
        VERBOSITY,
    );
    found.note(
        request["streamOptions"]["includeObfuscation"] == true,
        OBFUSCATION,
    );
    found.note(
        !asked(&request["include"]).any(|value| value == "reasoning.encrypted_content"),
        REASONING_STATE,
    );
    (found.features, found.issues)
}

/// The request without the controls xAI is not sent, in typed fields or the raw extension.
pub(super) fn sent(request: &Value) -> Value {
    let mut request = request.clone();
    let fields = request.as_object_mut().expect("request");
    fields.remove("metadata");
    if fields.get("background") == Some(&json!(false)) {
        fields.remove("background");
    }
    match fields.remove("promptCache") {
        Some(cache) if !cache["key"].is_null() => {
            fields.insert("promptCache".into(), json!({"key": cache["key"]}));
        }
        _ => {}
    }
    // xAI refuses an auto choice and the parallel switch when no tools are declared, whether the
    // list is empty or absent. Neither asks for anything there, so both are left out unreported.
    // Codex's compaction request has this shape. Any other choice is forwarded for xAI to judge.
    if fields
        .get("tools")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty)
    {
        fields.remove("parallelToolCalls");
        if fields.get("toolChoice") == Some(&json!("auto")) {
            fields.remove("toolChoice");
        }
    }
    if let Some(raw) = request
        .pointer_mut(EXTENSION)
        .and_then(Value::as_object_mut)
    {
        for key in [
            "metadata",
            "prompt_cache_retention",
            "prompt_cache_options",
            "store",
        ] {
            raw.remove(key);
        }
    }
    request
}
