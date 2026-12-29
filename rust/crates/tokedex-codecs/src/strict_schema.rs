//! `strict: true` asks the provider to hold a tool's arguments, or the answer, to its schema
//! exactly.
use serde_json::{Value, json};
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

pub(crate) const FEATURE: &str = "tools.strict_schema";
/// The compiled lane reports the loss at this path too.
const PATH: &str = "$.strictTools";
const NAME: &str = "strict tool schema";
/// The code and the reason of one API's loss of strict tools.
type Omitted = (&'static str, &'static str);
pub(crate) const GOOGLE_OMITTED: Omitted = (
    "provider.degradation.google.strict_tool_schema_omitted",
    "Gemini does not promise that a tool call matches its schema, so check the arguments before use.",
);

/// The mark on a tool only the `tool()` helper made strict, because its schema fits a strict
/// mode. No caller asked for it, so a target without one loses nothing.
pub(crate) fn by_schema() -> Value {
    json!({"tokedex.sdk": {"strictBySchema": true}})
}

fn is_by_schema(tool: &Value) -> bool {
    tool.pointer("/extensions/tokedex.sdk/strictBySchema") == Some(&Value::Bool(true))
}

fn strict(tool: &Value) -> bool {
    tool["type"] == "function" && tool["strict"] == true
}

/// Whether a tool holds nothing beside its declaration but the `tool()` helper's own mark.
pub fn extends_tool(tool: &Value) -> bool {
    tool.get("extensions")
        .is_some_and(|extensions| *extensions != by_schema())
}

/// The issue for tools the caller made strict, on a target that promises no tool call matches its
/// schema.
pub(crate) fn omitted_issue(request: &Value, (code, reason): Omitted) -> Option<FidelityIssue> {
    let paths: Vec<String> = request["tools"]
        .as_array()?
        .iter()
        .enumerate()
        .filter(|(_, tool)| strict(tool) && !is_by_schema(tool))
        .map(|(index, _)| format!("$.tools[{index}].strict"))
        .collect();
    (!paths.is_empty()).then(|| FidelityIssue {
        code: Some(code.into()),
        related_paths: Some(paths),
        ..unsupported(PATH, NAME, Some(reason))
    })
}

/// The note where only the `tool()` helper marked tools strict: nothing the caller asked for is
/// lost.
pub(crate) fn helper_note(request: &Value, omitted: Omitted) -> Option<FidelityIssue> {
    let marked = request["tools"].as_array()?.iter().any(strict);
    (marked && omitted_issue(request, omitted).is_none()).then(|| {
        note(
            PATH,
            NAME,
            "request.legacy_chat_shape".into(),
            omitted.1.into(),
        )
    })
}

pub(crate) fn degradation((code, reason): Omitted) -> Value {
    json!({
        "code": code,
        "when": {"all": [FEATURE]},
        "path": PATH,
        "feature": NAME,
        "action": "omit",
        "semantic": "operational",
        "source": FEATURE,
        "target": "provider_default",
        "reason": reason
    })
}

fn note(path: &str, feature: &str, code: String, reason: String) -> FidelityIssue {
    FidelityIssue {
        code: Some(code),
        fidelity: Fidelity::Native,
        ..unsupported(path, feature, Some(&reason))
    }
}

/// The note for a strict JSON format on an API with no field for `strict`, where sending a
/// schema already asks for it. Nothing is lost, so strict routing serves it too.
pub(crate) fn implied_json_note(
    request: &Value,
    family: &str,
    target: &str,
) -> Option<FidelityIssue> {
    let format = &request["text"]["format"];
    (format["type"] == "json_schema" && format["strict"] == true).then(|| {
        note(
            "$.text.format.strict",
            "strict JSON schema",
            format!("provider.{family}.json_schema_strict_implied"),
            format!("{target} has no strict field on a JSON schema: sending the schema already asks for an answer that matches it."),
        )
    })
}

/// The note for a request for encrypted reasoning on a target that returns its reasoning state
/// either way.
pub(crate) fn signed_reasoning_note(
    request: &Value,
    family: &str,
    target: &str,
) -> Option<FidelityIssue> {
    request["include"]
        .as_array()
        .is_some_and(|include| {
            include
                .iter()
                .any(|entry| entry == "reasoning.encrypted_content")
        })
        .then(|| {
            note(
                "$.include",
                "encrypted reasoning request",
                format!("provider.{family}.reasoning_state_in_signatures"),
                format!("{target} returns no encrypted reasoning item; the signature on its reasoning comes back as the encrypted content."),
            )
        })
}
