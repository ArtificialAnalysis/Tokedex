//! The status of an item sent back. The TypeScript reference is `codecs/src/shared/item-status.ts`.
use crate::pathed_items::pathed_items;
use crate::request_issues::{CHAT, MESSAGES, RESPONSES};
use serde_json::Value;
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

/// The name a dialect's messages give its API, and the family its codes name.
pub(crate) fn target(dialect: &str) -> (&'static str, &'static str) {
    match dialect {
        CHAT => ("Chat Completions", "openai"),
        RESPONSES => ("This host's Responses API", "openai"),
        MESSAGES => ("Anthropic Messages", "anthropic"),
        _ => ("Gemini", "google"),
    }
}

/// The note for each replayed item that says it is unfinished, for a target with no field for
/// that. The model still reads all the item holds. An item is taken as finished unless it says
/// otherwise, so `completed` needs no note.
pub(crate) fn omitted_notes(
    request: &Value,
    family: &str,
    target: &str,
    omits: impl Fn(&Value) -> bool,
) -> Vec<FidelityIssue> {
    pathed_items(request)
        .filter(|(item, _)| {
            matches!(
                item["type"].as_str(),
                Some(
                    "message"
                        | "reasoning"
                        | "function_call"
                        | "function_call_output"
                        | "custom_tool_call"
                        | "custom_tool_call_output"
                )
            ) && omits(item)
        })
        .filter(|(item, _)| {
            let status = item
                .get("status")
                .or_else(|| item.pointer("/extensions/openai.responses/status"));
            status.is_some_and(|status| !status.is_null() && status != "completed")
        })
        .map(|(_, path)| FidelityIssue {
            code: Some(format!("provider.{family}.item_status_omitted")),
            fidelity: Fidelity::Native,
            ..unsupported(
                &format!("{path}.status"),
                "item status",
                Some(&format!(
                    "{target} has no field for the status of a replayed item, so the item is sent without it."
                )),
            )
        })
        .collect()
}
