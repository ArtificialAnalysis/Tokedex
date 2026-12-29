//! How the reason an answer ended reads to a client.

use serde_json::Value;

/// The canonical reason a client is told. A reason nobody has named reads as the ordinary end of
/// the answer, or as a cut where the provider says that the answer is incomplete. So does one that
/// names a tool call the answer doesn't hold: a client would wait for the call. The fidelity report
/// names the raw reason.
#[must_use]
pub fn name_reason(reason: &str, incomplete: bool, has_calls: bool) -> &str {
    match (reason, incomplete, has_calls) {
        ("unknown", true, _) | ("tool_calls", true, false) => "length",
        ("unknown", _, true) => "tool_calls",
        ("unknown" | "tool_calls", _, false) => "stop",
        _ => reason,
    }
}

/// [`name_reason`] for a canonical `response`.
#[must_use]
pub fn named_reason(response: &Value) -> Option<&str> {
    let reason = response["termination"]["reason"].as_str()?;
    let has_calls = response["output"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            matches!(
                item["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            )
        })
    });
    Some(name_reason(
        reason,
        response["status"] == "incomplete",
        has_calls,
    ))
}

/// Whether an incomplete `response` gives no reason the client can be told: it states none, or a
/// failure beside one nobody has named.
pub(crate) fn ended_unexplained(response: &Value) -> bool {
    match response["termination"]["reason"].as_str() {
        None => true,
        Some(reason) => reason == "unknown" && !response["error"].is_null(),
    }
}
