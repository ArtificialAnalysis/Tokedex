//! Chat Completions names the participant a message is from. No other API has a field for it,
//! and some Chat hosts refuse it: best effort sends the message without its name and reports
//! that, and strict refuses the target.
//!
//! Chat clients also name a tool result after the function that returned it. OpenAI documents no
//! such field, and Gemini's own must repeat the call's name. The call already carries that name,
//! so leaving it out loses nothing; any other name is lost.
use crate::pathed_items::pathed_items;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

pub(crate) const FEATURE: &str = "input.message_name";
/// The one path a compiled degradation decision can name.
const PATH: &str = "$.input";

fn named(item: &Value) -> bool {
    item["type"] == "message" && item.get("name").is_some_and(|name| !name.is_null())
}

fn instruction(item: &Value) -> bool {
    matches!(item["role"].as_str(), Some("system" | "developer"))
}

/// An assistant message Chat ingress adds only to hold the name of a turn with no text.
pub(crate) fn holds_only_a_name(item: &Value) -> bool {
    named(item)
        && item["role"] == "assistant"
        && item["content"].as_array().is_some_and(Vec::is_empty)
}

/// The items as they would be had the caller named no message.
pub fn items_without_names(items: Vec<Value>) -> Vec<Value> {
    items
        .into_iter()
        .filter(|item| !holds_only_a_name(item))
        .map(|mut item| {
            if named(&item) {
                item.as_object_mut().expect("message").remove("name");
            }
            item
        })
        .collect()
}

/// Each named tool result's path, with whether the call it answers has that name: `None` when the
/// request leaves the call out. A result in a namespace is sent with its name or refused for its
/// namespace.
fn result_names(request: &Value) -> Vec<(&Value, String, Option<bool>)> {
    let mut called = BTreeMap::new();
    let mut names = Vec::new();
    for (item, path) in pathed_items(request) {
        match item["type"].as_str() {
            Some("function_call" | "custom_tool_call") => {
                called.insert(item["callId"].as_str(), &item["name"]);
            }
            Some("function_call_output" | "custom_tool_call_output")
                if item["name"].is_string() && item.get("namespace").is_none() =>
            {
                let same = called
                    .get(&item["callId"].as_str())
                    .map(|name| *name == &item["name"]);
                names.push((item, format!("{path}.name"), same));
            }
            _ => {}
        }
    }
    names
}

/// Which names a target is not sent, besides a tool result's that its call does not carry.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Omits {
    /// A gateway takes every name, a tool result's included.
    Nothing,
    /// A Chat host takes a name on any message.
    Results,
    /// A name on an instruction merged into the leading system message has nowhere to go.
    Instructions,
    All,
    /// Gemini also names a tool result, so it is sent the name of one whose call was left out.
    Google,
}

impl Omits {
    /// A Chat host with a closed schema has no name field. A gateway takes every name, for its
    /// own target to be judged by.
    pub(crate) fn of(dialect: &str, closed: bool, leading_only: bool, gateway: bool) -> Self {
        match dialect {
            "openai.chat-completions" if closed => Self::All,
            "openai.chat-completions" if leading_only => Self::Instructions,
            "openai.chat-completions" => Self::Results,
            "openai.responses" if gateway => Self::Nothing,
            "google.generate-content" => Self::Google,
            _ => Self::All,
        }
    }

    fn name_of(self, item: &Value) -> bool {
        named(item)
            && match self {
                Self::Nothing | Self::Results => false,
                Self::Instructions => instruction(item),
                Self::All | Self::Google => true,
            }
    }

    fn result(self, same: Option<bool>) -> bool {
        match self {
            Self::Nothing => false,
            Self::Google => same == Some(false),
            _ => same != Some(true),
        }
    }
}

/// The issue for the names this target is not sent.
pub(crate) fn issue(
    request: &Value,
    code: &str,
    target: &str,
    omits: Omits,
) -> Option<FidelityIssue> {
    let mut paths: Vec<String> = pathed_items(request)
        .filter(|(item, _)| omits.name_of(item))
        .map(|(_, path)| format!("{path}.name"))
        .collect();
    paths.extend(
        result_names(request)
            .into_iter()
            .filter(|(_, _, same)| omits.result(*same))
            .map(|(_, path, _)| path),
    );
    (!paths.is_empty()).then(|| FidelityIssue {
        code: Some(code.into()),
        related_paths: Some(paths),
        ..unsupported(
            PATH,
            "message name",
            Some(&format!("{target} takes no name on a message.")),
        )
    })
}

/// The note for tool results named after the function they answer, which their calls carry.
/// Nothing is lost, so strict routing serves them too.
pub(crate) fn implied_note(request: &Value, family: &str) -> Option<FidelityIssue> {
    let paths: Vec<String> = result_names(request)
        .into_iter()
        // Gemini's own callers must name every result, so theirs is not worth a note.
        .filter(|(item, _, same)| {
            *same == Some(true) && item.pointer("/extensions/google.gemini").is_none()
        })
        .map(|(_, path, _)| path)
        .collect();
    (!paths.is_empty()).then(|| FidelityIssue {
        code: Some(format!("provider.{family}.tool_result_name_implied")),
        related_paths: Some(paths),
        fidelity: Fidelity::Native,
        ..unsupported(
            PATH,
            "tool result name",
            Some(
                "The call each tool result answers already names the function, so the name on the result adds nothing.",
            ),
        )
    })
}

/// The names a dialect's codes and messages give it.
fn target(dialect: &str) -> (&'static str, &'static str) {
    match dialect {
        "openai.chat-completions" => ("openai", "This Chat Completions host"),
        "openai.responses" => ("openai", "OpenAI Responses"),
        "anthropic.messages" => ("anthropic", "Anthropic Messages"),
        _ => ("google", "Gemini"),
    }
}

/// [`implied_note`] for a dialect whose profile the catalogue carries.
pub(crate) fn dialect_note(request: &Value, dialect: &str) -> Option<FidelityIssue> {
    implied_note(request, target(dialect).0)
}

/// [`issue`] for a dialect whose profile the catalogue carries.
pub(crate) fn dialect_issue(request: &Value, dialect: &str, omits: Omits) -> Option<FidelityIssue> {
    let (family, target) = target(dialect);
    let code = format!("provider.degradation.{family}.message_name_omitted");
    issue(request, &code, target, omits)
}

pub(crate) fn degradation(code: &str, target: &str) -> Value {
    json!({
        "code": code,
        "when": {"all": [FEATURE]},
        "path": PATH,
        "feature": "message name",
        "action": "omit",
        "semantic": "operational",
        "source": FEATURE,
        "target": "provider_default",
        "reason": format!("{target} takes no name on a message, so the message is sent without it.")
    })
}

/// Takes out the names the target is not sent, and with `holders` the empty assistant message
/// Chat ingress adds only to hold the name of a turn with no text.
pub(crate) fn remove(request: &mut Value, omits: Omits, holders: bool) {
    let results: Vec<String> = result_names(request)
        .into_iter()
        .filter(|(_, _, same)| omits.result(*same))
        .map(|(_, path, _)| path)
        .collect();
    for root in ["instructions", "input"] {
        let Some(items) = request.get_mut(root).and_then(Value::as_array_mut) else {
            continue;
        };
        for (index, item) in items.iter_mut().enumerate() {
            if results.contains(&format!("$.{root}[{index}].name")) {
                item.as_object_mut().expect("tool result").remove("name");
            }
        }
        items.retain(|item| !(holders && omits.name_of(item) && holds_only_a_name(item)));
        for item in items
            .iter_mut()
            .filter(|item| omits.name_of(item) && !holds_only_a_name(item))
        {
            item.as_object_mut().expect("message").remove("name");
        }
    }
}
