//! The canonical fields each provider API sends, or answers for in a check of its own.
//!
//! A field missing here is refused by name. A field added to the canonical request is refused
//! until a codec sends it, so no codec can leave it out unnoticed. The same goes for a raw field
//! beside the canonical ones, in the `extensions` of the API's own name: one on a setting is
//! refused here, and one in the conversation is reported with its unknown fields.
use crate::request_issues::{CHAT, GOOGLE, MESSAGES, RESPONSES};
use serde_json::{Map, Value};
use std::borrow::Cow;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{FidelityIssue, unsupported};

/// Where an item came from. None of it asks the provider for anything.
const PROVENANCE: [&str; 9] = [
    "type",
    "id",
    "idSource",
    "status",
    "phase",
    "assistantMessageId",
    "callIdSource",
    "argumentsMalformed",
    "createdBy",
];
const REQUEST: [&str; 24] = [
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
    "stop",
    "text",
    "reasoning",
    "promptCache",
    "metadata",
    "contextManagement",
    "candidateCount",
    "providerOptions",
    "fidelity",
    "extensions",
    // The engine keeps responses and chains them; each codec has its own word on `include`.
    "store",
    "previousResponseId",
    "include",
];
const SAMPLING: [&str; 4] = ["frequencyPenalty", "presencePenalty", "seed", "logprobs"];
/// What only Responses sends, or refuses in a check of its own.
const RESPONSES_REQUEST: [&str; 14] = [
    "audio",
    "background",
    "bestOf",
    "conversation",
    "echo",
    "logitBias",
    "maxToolCalls",
    "modalities",
    "prompt",
    "serviceTier",
    "suffix",
    "topK",
    "truncation",
    "user",
];
const CONTROLS: [&str; 5] = [
    "reasoning",
    "text",
    "promptCache",
    "logprobs",
    "streamOptions",
];
const CALL: [&str; 5] = [
    "callId",
    "name",
    "namespace",
    "caller",
    "promptCacheBreakpoint",
];

/// What a Messages tool says that a canonical one has no field for.
pub(crate) const MESSAGES_TOOL_FIELDS: [&str; 2] = ["defer_loading", "eager_input_streaming"];

/// A part of the request that has fields of its own.
struct Node<'a> {
    place: &'static str,
    kind: &'a str,
    value: &'a Value,
    path: String,
    /// Whether it is part of the conversation, where a raw field is reported with the unknown ones.
    conversation: bool,
}

fn control_fields(field: &str) -> &'static [&'static str] {
    match field {
        "reasoning" => &[
            "mode",
            "effort",
            "summary",
            "context",
            "budgetTokens",
            "display",
            "includeThoughts",
        ],
        "text" => &["format", "verbosity"],
        "promptCache" => &["key", "retention", "mode", "ttl"],
        "logprobs" => &["enabled", "topLogprobs"],
        "streamOptions" => &["includeUsage", "includeObfuscation"],
        _ => &[],
    }
}

fn item_fields(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "message" => &["role", "content", "name"],
        "reasoning" => &["content", "summary", "encryptedContent", "providerState"],
        "function_call" => &["arguments", "providerState"],
        "function_call_output" => &["output", "isError"],
        "custom_tool_call" => &["input"],
        "custom_tool_call_output" => &["output"],
        _ => return None,
    })
}

/// The items and parts only Responses takes back, where its codec writes each field by name.
fn responses_fields(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "computer_call_output" => &["callId", "output", "acknowledgedSafetyChecks"],
        "additional_tools" => &["role", "tools"],
        "item_reference" => &[],
        "compaction" | "context_compaction" => &["encryptedContent"],
        "compaction_trigger" => &["payload"],
        "output_audio" => &["data", "transcript", "expiresAt", "format", "providerState"],
        _ => return None,
    })
}

fn part_fields(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "input_text" => &["text", "promptCacheBreakpoint"],
        "input_image" => &["source", "detail", "promptCacheBreakpoint"],
        "input_file" => &["source", "filename", "detail", "promptCacheBreakpoint"],
        "input_audio" => &["source", "format"],
        "input_video" => &["source"],
        "output_text" => &["text", "annotations", "logprobs", "promptCacheBreakpoint"],
        "refusal" => &["refusal"],
        "reasoning_text" => &["text", "providerState"],
        "summary_text" => &["text"],
        _ => return None,
    })
}

/// Whether the API gets a field of this part of the request. `None` where the codec sends every
/// field it is given or refuses the part whole.
fn sends(dialect: &str, place: &str, kind: &str, field: &str) -> Option<bool> {
    let is_search = matches!(kind, "web_search" | "web_search_preview");
    let lists: &[&[&str]] = match place {
        "request" => match dialect {
            CHAT => &[&REQUEST, &SAMPLING, &["logitBias", "user"]],
            MESSAGES => &[&REQUEST, &["topK", "serviceTier", "user"]],
            GOOGLE => &[&REQUEST, &SAMPLING, &["topK"]],
            RESPONSES => &[&REQUEST, &SAMPLING, &RESPONSES_REQUEST],
            _ => return None,
        },
        "control" => &[control_fields(kind)],
        "item" | "part" if dialect == RESPONSES && responses_fields(kind).is_some() => {
            &[responses_fields(kind)?]
        }
        "part" if matches!(dialect, GOOGLE | RESPONSES) && kind == "output_text" => {
            // Gemini signs text. The signature means nothing to a Responses host.
            &[part_fields(kind)?, &["providerState"]]
        }
        "part" => &[part_fields(kind)?],
        "tool" if dialect == RESPONSES => return None,
        "tool" if kind == "function" => &[&[
            "name",
            "description",
            "parameters",
            "strict",
            "promptCacheBreakpoint",
        ]],
        // Where a function that takes one string stands in for it.
        "tool" if kind == "custom" => {
            &[&["name", "description", "format", "promptCacheBreakpoint"]]
        }
        "tool" if is_search && dialect == MESSAGES => &[&["userLocation"]],
        "item" if kind.ends_with("_call") || kind.ends_with("_call_output") => {
            &[item_fields(kind)?, &CALL]
        }
        "item" => &[item_fields(kind)?],
        _ => return None,
    };
    Some(lists.iter().any(|list| list.contains(&field)))
}

/// The name an API's raw fields go by in `extensions`.
pub(crate) fn raw_namespace(dialect: &str) -> &str {
    match dialect {
        CHAT => "openai.chat",
        GOOGLE => "google.gemini",
        _ => dialect,
    }
}

/// Whether the codec sends a raw field from below the top of the request, or answers for it there. The
/// top of the request has a merge of its own.
fn sends_raw(dialect: &str, place: &str, kind: &str, field: &str) -> bool {
    match (dialect, place, kind) {
        // Where a cache hint is left out whole, so are its raw fields, and a codec that sends the
        // hint says what it leaves out.
        (_, "control", "promptCache") => true,
        (CHAT, "part", "output_text") => field == "logprobs",
        (RESPONSES, "control", "reasoning" | "text")
        | (RESPONSES, "item" | "part", _)
        | (MESSAGES, "control", "reasoning")
        | (MESSAGES, "tool", "web_search" | "web_search_preview") => true,
        (MESSAGES, "tool", "function") => MESSAGES_TOOL_FIELDS.contains(&field),
        // Where the Messages decoder keeps it for an item with no breakpoint field.
        (MESSAGES, "item", _) => field == "cache_control",
        (MESSAGES, "part", "input_image" | "input_file") => {
            matches!(field, "context" | "citations" | "contentSource" | "title")
        }
        (GOOGLE, "tool", "function") => field == "functionParametersField",
        (GOOGLE, "item", "message" | "reasoning" | "function_call" | "custom_tool_call") => {
            field == "returnedUnsigned"
        }
        (GOOGLE, "item", "function_call_output" | "custom_tool_call_output") => {
            matches!(field, "functionResponse" | "functionResponseIdPresent")
        }
        // Gemini's own check of an attachment says which of them it takes.
        (GOOGLE, "part", "input_image" | "input_file" | "input_audio" | "input_video") => true,
        _ => false,
    }
}

/// The raw fields in the API's own name that it is not sent from a part of the request. One set to
/// null asks for nothing.
pub(crate) fn unsent_raw_fields<'a>(
    dialect: &str,
    place: &str,
    node: &'a Value,
    kind: &str,
) -> impl Iterator<Item = &'a String> {
    node["extensions"][raw_namespace(dialect)]
        .as_object()
        .into_iter()
        .flatten()
        .filter(move |(field, value)| !value.is_null() && !sends_raw(dialect, place, kind, field))
        .map(|(field, _)| field)
}

/// Whether a refusal of the raw fields here would only repeat one the codec raises for the whole
/// tool, item or part.
fn refused_whole(dialect: &str, node: &Node<'_>) -> bool {
    match node.place {
        "item" => item_fields(node.kind).is_none(),
        "part" => part_fields(node.kind).is_none(),
        "tool" => sends(dialect, node.place, node.kind, "").is_none(),
        _ => false,
    }
}

/// Whether the value asks for nothing beyond what an API does without it, so one with no field for
/// the setting loses nothing.
pub(crate) fn asks_nothing(field: &str, value: &Value) -> bool {
    let empty = || {
        value.as_array().is_some_and(Vec::is_empty) || value.as_object().is_some_and(Map::is_empty)
    };
    value.is_null()
        || match field {
            "background" | "store" => value == false,
            "candidateCount" => value == 1,
            "contextManagement" | "include" | "logitBias" => empty(),
            "logprobs" => value["enabled"] == false,
            "modalities" => value
                .as_array()
                .is_some_and(|modalities| modalities.iter().all(|modality| modality == "text")),
            "serviceTier" => value == "auto",
            "truncation" => value == "disabled",
            _ => false,
        }
}

const SETTINGS: [&str; 6] = [
    "reasoning",
    "text",
    "promptCache",
    "logprobs",
    "streamOptions",
    "providerOptions",
];
const OPTIONS: [&str; 3] = ["openai", "anthropic", "google"];

/// Takes the null members out of the setting `name`, and the setting too if it held nothing else.
fn settle(settings: &mut Map<String, Value>, name: &str) {
    let Some(setting) = settings.get_mut(name).and_then(Value::as_object_mut) else {
        return;
    };
    setting.retain(|_, value| !value.is_null());
    if setting.is_empty() {
        settings.remove(name);
    }
}

/// The request without the settings it leaves to the provider, which no API needs a field for.
/// Null leaves a setting to the provider, as leaving it out does.
pub(crate) fn without_null_settings(request: &Value) -> Cow<'_, Value> {
    let unset = |setting: &Value| {
        setting
            .as_object()
            .is_some_and(|setting| setting.is_empty() || setting.values().any(Value::is_null))
    };
    let options = &request["providerOptions"];
    if !SETTINGS.iter().any(|name| unset(&request[*name]))
        && !OPTIONS.iter().any(|name| unset(&options[*name]))
    {
        return Cow::Borrowed(request);
    }
    let mut request = request.clone();
    if let Some(fields) = request.as_object_mut() {
        if let Some(options) = fields
            .get_mut("providerOptions")
            .and_then(Value::as_object_mut)
        {
            for name in OPTIONS {
                settle(options, name);
            }
        }
        for name in SETTINGS {
            settle(fields, name);
        }
    }
    Cow::Owned(request)
}

fn nodes<'a>(request: &'a Value) -> Vec<Node<'a>> {
    let mut nodes = vec![Node {
        place: "request",
        kind: "",
        value: request,
        path: "$".into(),
        conversation: false,
    }];
    for kind in CONTROLS.iter().filter(|field| request[**field].is_object()) {
        nodes.push(Node {
            place: "control",
            kind,
            value: &request[*kind],
            path: format!("$.{kind}"),
            conversation: false,
        });
    }
    let mut add = |place, value: &'a Value, path: String, conversation| {
        if let Some(kind) = value["type"].as_str() {
            nodes.push(Node {
                place,
                kind,
                value,
                path,
                conversation,
            });
        }
    };
    let entries = |value: &'a Value| value.as_array().into_iter().flatten().enumerate();
    for (index, tool) in entries(&request["tools"]) {
        add("tool", tool, format!("$.tools[{index}]"), false);
    }
    for field in ["instructions", "input"] {
        for (index, item) in entries(&request[field]) {
            let path = format!("$.{field}[{index}]");
            let conversation = item["type"]
                .as_str()
                .is_some_and(|kind| item_fields(kind).is_some());
            add("item", item, path.clone(), conversation);
            for content in ["content", "summary", "output"] {
                for (position, part) in entries(&item[content]) {
                    add(
                        "part",
                        part,
                        format!("{path}.{content}[{position}]"),
                        conversation,
                    );
                }
            }
        }
    }
    nodes
}

/// Every field the caller set that the provider API neither gets nor has a check for.
pub(crate) fn unsent_field_issues(request: &Value, dialect: &str) -> Vec<FidelityIssue> {
    let namespace = raw_namespace(dialect);
    let mut issues = Vec::new();
    for node in nodes(request) {
        let path = &node.path;
        if node.place != "request" && !node.conversation && !refused_whole(dialect, &node) {
            for field in unsent_raw_fields(dialect, node.place, node.value, node.kind) {
                issues.push(unsupported(
                    &format!("{path}.extensions.{namespace}.{field}"),
                    field,
                    Some("The provider API has no reviewed place for this raw field here."),
                ));
            }
        }
        for (field, value) in node.value.as_object().into_iter().flatten() {
            if sends(dialect, node.place, node.kind, field) == Some(false)
                && field != "extensions"
                && !PROVENANCE.contains(&field.as_str())
                && !asks_nothing(field, value)
            {
                issues.push(unsupported(&format!("{path}.{field}"), field, None));
            }
        }
    }
    issues
}

/// Drops the refusal of a tool's unsent field where the whole tool is refused.
pub(crate) fn drop_repeated(issues: &mut Vec<FidelityIssue>) {
    let whole: Vec<String> = issues
        .iter()
        .filter(|issue| issue.path.starts_with("$.tools[") && issue.path.ends_with(']'))
        .map(|issue| format!("{}.", issue.path))
        .collect();
    issues.retain(|issue| {
        // Only an unsent field is named by itself.
        !(issue.path.ends_with(&format!(".{}", issue.feature))
            && whole.iter().any(|tool| issue.path.starts_with(tool)))
    });
}

/// Refuse what a custom tool, or a call of one, loses when it is sent as a function.
pub fn refuse_unsent_custom_fields(node: &Value, path: &str) -> Result<(), RouterError> {
    let own: &[&str] = match node["type"].as_str() {
        Some("custom") => &["name", "description", "format", "promptCacheBreakpoint"],
        Some(kind) => item_fields(kind).unwrap_or(&[]),
        None => &[],
    };
    let lost = node
        .as_object()
        .into_iter()
        .flatten()
        .find(|(field, value)| {
            let field = field.as_str();
            !value.is_null()
                && field != "extensions"
                && !own.contains(&field)
                && !PROVENANCE.contains(&field)
                && (node["type"] == "custom" || !CALL.contains(&field))
        });
    match lost {
        Some((field, _)) => Err(tokedex_core::errors::FidelityError::new(
            vec![unsupported(
                &format!("{path}.{field}"),
                "unqualified custom tool control",
                None,
            )],
            tokedex_core::errors::FidelityPhase::Request,
        )
        .into()),
        None => Ok(()),
    }
}
