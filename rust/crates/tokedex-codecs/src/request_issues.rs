//! What a request asks for that its target's API has no field for, whichever client API it came
//! from, and the order an analysis reports it in. The TypeScript reference is each codec's
//! `analyze-request.ts`.
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use tokedex_core::canonical_execution::image_details;
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

pub(crate) const CHAT: &str = "openai.chat-completions";
pub(crate) const RESPONSES: &str = "openai.responses";
pub(crate) const MESSAGES: &str = "anthropic.messages";
pub(crate) const GOOGLE: &str = "google.generate-content";

/// Where TypeScript's analysis reports a refusal or a loss, by how its feature starts, or its
/// code, or its path if it has no code. One that no mark names comes before these.
fn report_order(dialect: &str) -> &'static [&'static [&'static str]] {
    match dialect {
        CHAT => &[
            &["$.input[", "$.instructions["],
            &["original image detail"],
            &["PDF detail"],
            &["raw Responses field", "unknown field"],
            &["$.toolChoice", "$.tools"],
            &["$.text"],
            &["$.reasoning", "provider.degradation.openai.reasoning_"],
            &["$.streamOptions"],
            // A closed schema refuses the fields of a raw option bag one by one.
            &["$.providerOptions.openai", "$.providerOptions.other."],
            &["$.providerOptions.anthropic"],
            &["provider.degradation.openai.public_beta_omitted"],
            &["provider.degradation.openai.cache_control_omitted"],
            &["provider.degradation.openai.message_name_omitted"],
            &["provider.openai.tool_result_name_implied"],
            &["provider.degradation.openai.non_leading_instruction_hoisted"],
            &["$.providerOptions.google"],
            &["$.providerOptions.other"],
        ],
        // xAI's own refusals and losses come first, ahead of what it shares with OpenAI.
        RESPONSES => &[
            &["original image detail"],
            &["PDF detail"],
            &["custom tool grammar"],
            &["$.providerOptions.openai.prediction"],
            &["$.providerOptions.anthropic"],
            &["provider.degradation.openai.public_beta_omitted"],
            &["provider.degradation.openai.cache_control_omitted"],
            &["provider.degradation.openai.message_name_omitted"],
            &["provider.openai.tool_result_name_implied"],
            &["$.providerOptions.google"],
            &["$.providerOptions.other"],
            &["provider.degradation.openai.context_compaction_marker_omitted"],
            &["unknown field"],
            &["raw stream field"],
            &["$.input["],
            &["provider.degradation.openai.context_management_noop"],
            &["provider.degradation.openai.request_metadata_omitted"],
        ],
        MESSAGES => &[
            &["$.providerOptions.openai"],
            &["$.providerOptions.google"],
            &["$.providerOptions.other"],
            &["$.input["],
            &["$.tools"],
            &["tool name declared twice"],
            &["$.toolChoice"],
            &["$.metadata"],
            &["original image detail"],
            &["provider.degradation.anthropic.image_detail_omitted"],
            &["provider.degradation.anthropic.message_name_omitted"],
            &["provider.anthropic.tool_result_name_implied"],
            &["PDF detail"],
            &["raw Responses field", "unknown field"],
            &["a forced tool choice"],
            // The controls a host takes and ignores.
            &[
                "provider.degradation.output.",
                "provider.degradation.reasoning.",
                "provider.degradation.tools.",
                "$.headers.anthropic-beta",
            ],
        ],
        GOOGLE => &[
            &["provider.degradation.google.non_leading_instruction_hoisted"],
            &["$.providerOptions"],
            &["provider.degradation.google.public_beta_omitted"],
            &["provider.degradation.google.cache_control_omitted"],
            &["$.input[", "provider.fidelity.google."],
            &["$.tools"],
            &["tool name declared twice"],
            &["$.toolChoice"],
            &["provider.degradation.google.message_name_omitted"],
            &["provider.google.tool_result_name_implied"],
            &["provider.degradation.google.strict_tool_schema_omitted"],
            &["provider.google.generation_control_refused"],
            &["original image detail"],
            &["provider.degradation.google.image_detail_omitted"],
            &["PDF detail"],
            &["raw Responses field", "unknown field"],
            &["provider.degradation.google.document_citations_omitted"],
        ],
        _ => &[],
    }
}

const NAME_NOTE: &str = ".tool_result_name_implied";

/// What every protocol reports last.
const REPORTED_LAST: [&str; 2] = ["provider.reasoning_effort.", "provider.tool_schema."];

/// Puts a request's issues in the order TypeScript reports them, whichever check found each.
/// The notes on what is sent in another form come after the refusals and losses, but for Chat,
/// which puts them first, xAI's own, which come with its losses, and the one on a tool result's
/// name, which follows the names that are lost.
pub(crate) fn in_report_order(issues: &mut [FidelityIssue], dialect: &str) {
    let marks = report_order(dialect);
    issues.sort_by_key(|issue| {
        let subject = issue.code.as_deref().unwrap_or(&issue.path);
        if REPORTED_LAST.iter().any(|mark| subject.starts_with(mark)) {
            return marks.len() + 2;
        }
        if issue.fidelity != Fidelity::Unsupported && !subject.ends_with(NAME_NOTE) {
            return if dialect == CHAT || subject.starts_with("provider.xai.") {
                0
            } else {
                marks.len() + 1
            };
        }
        [issue.feature.as_str(), subject]
            .iter()
            .find_map(|text| {
                marks
                    .iter()
                    .position(|mark| mark.iter().any(|start| text.starts_with(start)))
            })
            .map_or(0, |position| position + 1)
    });
}

/// The typed or raw options a request carries for another provider. `provider` names the
/// target's own raw option bag.
pub(crate) fn foreign_option_issues(
    request: &Value,
    dialect: &str,
    provider: &str,
) -> Vec<FidelityIssue> {
    let options = &request["providerOptions"];
    let given = |name: &str| !options[name].is_null();
    let other = || options["other"].as_object().into_iter().flat_map(Map::keys);
    let unmatched = |own: &str| {
        let keys: Vec<&str> = other()
            .map(String::as_str)
            .filter(|key| *key != provider && *key != own)
            .collect();
        (!keys.is_empty()).then(|| keys.join(", "))
    };
    // A reviewed rule drops Anthropic betas.
    let anthropic = options["anthropic"]
        .as_object()
        .is_some_and(|fields| fields.keys().any(|key| key != "betas"));
    let mut issues = Vec::new();
    let mut refuse = |field: &str, feature: &str| {
        issues.push(unsupported(
            &format!("$.providerOptions{field}"),
            feature,
            None,
        ));
    };
    match dialect {
        CHAT | RESPONSES => {
            let target = if dialect == CHAT {
                "Chat-compatible"
            } else {
                "OpenAI Responses"
            };
            if dialect == RESPONSES && !options["openai"]["prediction"].is_null() {
                refuse(".openai.prediction", "Chat prediction control");
            }
            if anthropic {
                refuse(
                    ".anthropic",
                    &format!("Anthropic options on {target} target"),
                );
            }
            if given("google") {
                refuse(".google", &format!("Google options on {target} target"));
            }
            if dialect == RESPONSES {
                // Responses reads no raw option bag, its own provider's included.
                if other().next().is_some() {
                    refuse(".other", "provider options for another dialect");
                }
            } else if let Some(keys) = unmatched("openai") {
                refuse(".other", &format!("unmatched provider options: {keys}"));
            }
        }
        MESSAGES => {
            if given("openai") {
                refuse(".openai", "OpenAI options on Anthropic target");
            }
            if given("google") {
                refuse(".google", "Google options on Anthropic target");
            }
            // Every Messages host reads the protocol's bag alone.
            let keys: Vec<&str> = other()
                .map(String::as_str)
                .filter(|key| *key != "anthropic")
                .collect();
            if !keys.is_empty() {
                refuse(
                    ".other",
                    &format!("provider options for another dialect: {}", keys.join(", ")),
                );
            }
        }
        GOOGLE if given("openai") || anthropic || unmatched("google").is_some() => {
            refuse("", "provider options for another dialect");
        }
        _ => {}
    }
    issues
}

/// The custom tools a request declares, by name.
pub(crate) fn custom_names(request: &Value) -> BTreeSet<&str> {
    request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| tool["type"] == "custom")
        .filter_map(|tool| tool["name"].as_str())
        .collect()
}

/// The functions and custom tools whose name is taken. A custom tool sent as a function has its
/// calls come back as function calls, told apart by name.
pub fn shared_tool_name_issues(request: &Value) -> Vec<FidelityIssue> {
    taken_name_issues(request, |_| true)
}

/// [`shared_tool_name_issues`] for an API that accepts two functions with one name: only the
/// names a custom tool has.
pub fn shared_custom_tool_name_issues(request: &Value) -> Vec<FidelityIssue> {
    let customs = custom_names(request);
    taken_name_issues(request, |name| customs.contains(name))
}

fn taken_name_issues(request: &Value, among: impl Fn(&str) -> bool) -> Vec<FidelityIssue> {
    let mut taken = BTreeSet::new();
    let tools = request["tools"].as_array().into_iter().flatten();
    tools
        .enumerate()
        .filter(|(_, tool)| matches!(tool["type"].as_str(), Some("function" | "custom")))
        .filter_map(|(index, tool)| Some((index, tool["name"].as_str()?)))
        .filter(|(_, name)| among(name) && !taken.insert(*name))
        .map(|(index, _)| {
            let path = format!("$.tools[{index}].name");
            unsupported(&path, "tool name declared twice", None)
        })
        .collect()
}

fn thought_inclusion(api: &str) -> FidelityIssue {
    unsupported(
        "$.reasoning.includeThoughts",
        "Google thought-summary inclusion",
        Some(&format!(
            "{api} has no caller-controlled thought-summary request field."
        )),
    )
}

/// The raw fields of a prompt cache hint, which becomes a plain cache marker on Messages.
pub(crate) fn cache_field_notes(request: &Value) -> Vec<FidelityIssue> {
    let raw = request["promptCache"]["extensions"][MESSAGES].as_object();
    raw.into_iter()
        .flatten()
        .filter(|(_, value)| !value.is_null())
        .map(|(field, _)| FidelityIssue {
            code: Some("provider.anthropic.cache_field_omitted".into()),
            fidelity: tokedex_core::ir::Fidelity::Native,
            ..unsupported(
                &format!("$.promptCache.extensions.{MESSAGES}.{field}"),
                "raw prompt cache field",
                Some("The prompt cache hint becomes a plain cache marker, so it is sent without this field."),
            )
        })
        .collect()
}

/// Signed text, tool calls and reasoning sent to Responses without the signature another provider
/// put on them. Strict refuses such a call or reasoning item instead.
pub(crate) fn signature_notes(request: &Value, items_sent: bool) -> Vec<FidelityIssue> {
    let signed = |node: &Value| {
        node["providerState"]
            .as_array()
            .is_some_and(|states| !states.is_empty())
    };
    let (mut text, mut calls, mut reasoning) = (Vec::new(), Vec::new(), Vec::new());
    for (item, path) in crate::pathed_items::pathed_items(request) {
        if item["type"] == "message" && item["role"] == "assistant" {
            for (index, part) in item["content"].as_array().into_iter().flatten().enumerate() {
                if signed(part) {
                    text.push(format!("{path}.content[{index}].providerState"));
                }
            }
        } else if items_sent && item["type"] == "function_call" && signed(item) {
            calls.push(format!("{path}.providerState"));
        } else if items_sent && drops_reasoning_signature(item) {
            reasoning.push(format!("{path}.providerState"));
        }
    }
    let omitted = |paths: &[String], kind: &str, feature: &str, noun: &str| {
        let sent = match paths.len() {
            1 => format!("one signed {noun} is"),
            count => format!("{count} signed {noun}s are"),
        };
        let mut issue = tokedex_core::ir::lossless_transform(paths.first()?, feature, None);
        issue.code = Some(format!("provider.openai.{kind}_signature_omitted"));
        issue.reason = Some(format!(
            "The Responses API has no field for another provider's signature, so {sent} sent without it."
        ));
        Some(issue)
    };
    omitted(&text, "text", "signed text", "content part")
        .into_iter()
        .chain(omitted(
            &calls,
            "tool_call",
            "signed tool call",
            "tool call",
        ))
        .chain(omitted(
            &reasoning,
            "reasoning",
            "signed reasoning",
            "reasoning item",
        ))
        .collect()
}

/// Whether reasoning goes to the Responses API as its text alone, without the signature another
/// provider put on it. What OpenAI made goes whole, and the rest is refused where it is written.
pub(crate) fn drops_reasoning_signature(item: &Value) -> bool {
    item["type"] == "reasoning"
        && item["providerState"][0]["type"]
            .as_str()
            .is_some_and(|state| {
                !matches!(
                    state,
                    "openai.reasoning"
                        | "xai.reasoning"
                        | "minimax.thinking"
                        | "bedrock.reasoning"
                        | "bedrock.redacted_reasoning"
                )
            })
}

/// Failed tool results, for a protocol whose tool results have no error flag.
pub(crate) fn inlined_error_note(request: &Value, no_flag: &str) -> Option<FidelityIssue> {
    let failed: Vec<String> = ["instructions", "input"]
        .iter()
        .flat_map(|field| {
            request[*field]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .filter(|(_, item)| {
                    item["type"] == "function_call_output" && item["isError"] == true
                })
                .map(move |(index, _)| format!("$.{field}[{index}].isError"))
        })
        .collect();
    let sent = match failed.len() {
        1 => "one failed tool result is".to_owned(),
        count => format!("{count} failed tool results are"),
    };
    let mut issue =
        tokedex_core::ir::lossless_transform(failed.first()?, "tool-result error flag", None);
    issue.code = Some("provider.openai.tool_error_flag_inlined".into());
    issue.reason = Some(format!(
        "{no_flag} no error flag, so {sent} sent with \"Error: \" before the result."
    ));
    Some(issue)
}

/// The stored state and reasoning controls a client used on its own has no field for.
pub(crate) fn standalone_control_issues(request: &Value, dialect: &str) -> Vec<FidelityIssue> {
    let mut issues = Vec::new();
    if !matches!(dialect, CHAT | MESSAGES | GOOGLE) {
        return issues;
    }
    if !request["previousResponseId"].is_null() {
        issues.push(unsupported(
            "$.previousResponseId",
            "previousResponseId",
            None,
        ));
    }
    if request["store"] == true {
        issues.push(unsupported("$.store", "store", None));
    }
    if dialect == MESSAGES {
        issues.extend(crate::canonical::messages_search::issues(request));
    }
    let reasoning = &request["reasoning"];
    let mode = reasoning["mode"].as_str();
    let budget = !reasoning["budgetTokens"].is_null();
    let context = !reasoning["context"].is_null();
    let thoughts = !reasoning["includeThoughts"].is_null();
    // A reviewed rule leaves a lone adaptive mode or an automatic summary out.
    let unapproved_mode = mode.is_some_and(|mode| mode != "adaptive" || budget);
    let unapproved_summary = reasoning["summary"]
        .as_str()
        .is_some_and(|summary| summary != "auto");
    if dialect == CHAT {
        let mut manual = |code: &str, field: &str, related: &str, feature: &str, carried: &str| {
            issues.push(FidelityIssue {
                code: Some(format!("provider.fidelity.openai.{code}")),
                related_paths: Some(vec![format!("$.reasoning.{related}")]),
                ..unsupported(
                    &format!("$.reasoning.{field}"),
                    feature,
                    Some(&format!("OpenAI Chat has no exact carrier for {carried}.")),
                )
            });
        };
        if budget {
            manual(
                "manual_thinking_budget",
                "budgetTokens",
                "mode",
                "manual thinking token budget",
                "an Anthropic manual token budget",
            );
        }
        if unapproved_mode {
            manual(
                "manual_thinking_mode",
                "mode",
                "budgetTokens",
                "manual thinking mode",
                "an Anthropic reasoning mode",
            );
        }
        if context || !reasoning["summary"].is_null() {
            issues.push(unsupported(
                "$.reasoning",
                "non-effort reasoning controls",
                None,
            ));
        }
        if thoughts {
            issues.push(thought_inclusion("OpenAI Chat"));
        }
        return issues;
    }
    if unapproved_summary {
        issues.push(unsupported(
            "$.reasoning.summary",
            "reasoning summary",
            None,
        ));
    }
    if context {
        issues.push(unsupported(
            "$.reasoning.context",
            "reasoning context",
            None,
        ));
    }
    if dialect == MESSAGES && thoughts {
        issues.push(thought_inclusion("Anthropic Messages"));
    }
    if dialect == GOOGLE && unapproved_mode {
        issues.push(FidelityIssue {
            code: Some("provider.fidelity.google.reasoning_mode".into()),
            ..unsupported(
                "$.reasoning.mode",
                "Anthropic reasoning mode",
                Some("Gemini has no exact carrier for Anthropic manual/adaptive mode."),
            )
        });
    } else if dialect == MESSAGES
        && let Some(mode) = mode.filter(|mode| !matches!(*mode, "manual" | "adaptive"))
    {
        issues.push(unsupported("$.reasoning.mode", mode, None));
    }
    issues
}

/// The names a forced choice among tools limits Gemini's `ANY` mode to.
pub(crate) fn google_allowed_functions(choice: &Value) -> Option<Vec<Value>> {
    if choice["type"] != "allowed_tools" || choice["mode"] != "required" {
        return None;
    }
    choice["tools"]
        .as_array()
        .filter(|tools| !tools.is_empty())?
        .iter()
        .map(|tool| {
            matches!(tool["type"].as_str(), Some("function" | "custom"))
                .then(|| tool["name"].clone())
        })
        .collect()
}

/// A choice among tools that is no forced call to functions, or one with no function to call.
/// Gemini takes a choice only beside function declarations, so without one it would be lost.
/// `custom_tools` tells whether the operation sends a custom tool as a function.
pub(crate) fn google_tool_choice_issues(request: &Value, custom_tools: bool) -> Vec<FidelityIssue> {
    let choice = &request["toolChoice"];
    let kind = choice["type"].as_str().or(choice.as_str());
    let mut issues = Vec::new();
    if kind == Some("allowed_tools") && google_allowed_functions(choice).is_none() {
        issues.push(unsupported(
            "$.toolChoice",
            "allowed tools other than required functions",
            Some("Gemini limits only a forced (ANY) call to a list of functions"),
        ));
    }
    let function =
        |kind: Option<&str>| kind == Some("function") || custom_tools && kind == Some("custom");
    if (matches!(kind, Some("required" | "allowed_tools")) || function(kind))
        && !request["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| function(tool["type"].as_str()))
    {
        issues.push(unsupported(
            "$.toolChoice",
            "tool choice without a function declaration",
            None,
        ));
    }
    issues
}

/// The images asking for full resolution, refused by a target not reviewed for it.
pub(crate) fn original_image_detail_issues(request: &Value, target: &str) -> Vec<FidelityIssue> {
    let reason = format!("{target} is not reviewed for image detail \"original\"");
    image_details(request)
        .into_iter()
        .filter(|(_, detail)| *detail == "original")
        .map(|(path, _)| unsupported(&path, "original image detail", Some(&reason)))
        .collect()
}

/// Whether a call or result names anything but the model as what made it. OpenAI marks the
/// model's own calls `direct`, which asks nothing of a provider that has no field for it.
pub fn names_caller(item: &Value) -> bool {
    let caller = &item["caller"];
    !caller.is_null() && *caller != json!({"type": "direct"})
}

/// A replayed call or result that names its caller or namespace, which only Responses has a
/// field for.
pub(crate) fn call_metadata_issue(
    item: &Value,
    path: &str,
    dialect: &str,
) -> Option<FidelityIssue> {
    if !names_caller(item) && item["namespace"].is_null() {
        return None;
    }
    let feature = match (item["type"].as_str()?, dialect) {
        ("function_call", GOOGLE) => "function call namespace/caller",
        ("function_call", _) => "function call metadata/replay state",
        ("function_call_output", GOOGLE | MESSAGES) => "function result metadata",
        ("function_call_output", _) => "tool result metadata",
        ("custom_tool_call", _) => "custom tool call metadata",
        ("custom_tool_call_output", _) => "custom tool result metadata",
        _ => return None,
    };
    Some(unsupported(path, feature, None))
}
