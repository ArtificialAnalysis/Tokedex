//! Claude's own web search tool, and the search Anthropic's client runs without an engine. The
//! TypeScript reference is `codecs/src/anthropic/web-search.ts`.
use super::{
    MESSAGES_SEARCH_TOOL, NativePolicy, SearchHandle, apply_messages_parallel_control,
    encode_request, encode_request_for,
};
use crate::request_issues::MESSAGES;
use serde_json::{Value, json};
use tokedex_core::errors::{FidelityError, FidelityPhase, RouterError};
use tokedex_core::ir::{FidelityIssue, unsupported};

const CONTROLS: [&str; 3] = ["max_uses", "allowed_domains", "blocked_domains"];

/// How a search the provider ran is read from its answer.
#[derive(Clone, Copy)]
pub(super) enum SearchReading<'a> {
    /// No search was asked for.
    Unread,
    /// As a public search. The handle gives the engine custody of Claude's own call and result.
    Translated(Option<&'a SearchHandle>),
    /// With Claude's own call, result and citations beside it, for the next turn to send back.
    Kept,
}

/// The tool Claude is sent for a search whose controls it has.
pub(super) fn tool(search: &Value) -> Value {
    let mut tool = json!({"type":MESSAGES_SEARCH_TOOL,"name":"web_search"});
    for control in CONTROLS {
        if let Some(value) = search["extensions"][MESSAGES].get(control) {
            tool[control] = value.clone();
        }
    }
    if let Some(control) = search.pointer(crate::foreign_cache::BLOCK_MARKER) {
        tool["cache_control"] = control.clone();
    }
    if !search["userLocation"].is_null() {
        tool["user_location"] = search["userLocation"].clone();
    }
    tool
}

/// Whether Claude has every control in the search's `extensions`, with a value it takes. The check
/// of every request field refuses the canonical ones it has no name for.
fn takes_controls(search: &Value) -> bool {
    let Some(extensions) = search.get("extensions") else {
        return true;
    };
    let Some(own) = extensions[MESSAGES]
        .as_object()
        .filter(|own| !own.is_empty() && extensions.as_object().is_some_and(|all| all.len() == 1))
    else {
        return false;
    };
    let domains = |value: &Value| {
        value.as_array().is_some_and(|domains| {
            !domains.is_empty()
                && domains.iter().all(|domain| {
                    domain.as_str().is_some_and(|domain| {
                        !domain.is_empty() && !domain.contains(char::is_whitespace)
                    })
                })
        })
    };
    !(own.contains_key("allowed_domains") && own.contains_key("blocked_domains"))
        && own.iter().all(|(control, value)| match control.as_str() {
            "max_uses" => value.as_u64().is_some_and(|limit| limit > 0),
            "allowed_domains" | "blocked_domains" => domains(value),
            control => control == "cache_control",
        })
}

fn searches(request: &Value) -> impl Iterator<Item = (usize, &Value)> {
    let tools = request["tools"].as_array().into_iter().flatten();
    tools
        .enumerate()
        .filter(|(_, tool)| tool["type"] == "web_search")
}

/// What Anthropic's client refuses about a search. As in TypeScript, strict takes neither a stream
/// nor a forced search.
pub(crate) fn issues(request: &Value) -> Vec<FidelityIssue> {
    let best_effort = request["fidelity"] != "strict"
        && searches(request).count() == 1
        && searches(request).all(|(_, search)| takes_controls(search));
    let mut issues = Vec::new();
    for (index, search) in searches(request) {
        let path = format!("$.tools[{index}]");
        if request["stream"] == true && !best_effort {
            issues.push(unsupported(
                &path,
                "streamed Anthropic server tools",
                Some(
                    "Streaming server tools require a best-effort web search translation with supported controls.",
                ),
            ));
        }
        if !takes_controls(search) {
            issues.push(unsupported(&path, "unsupported web search controls", None));
        }
    }
    if request["toolChoice"]["type"] == "web_search" && !best_effort {
        issues.push(unsupported("$.toolChoice", "web_search", None));
    }
    issues
}

/// Encode a request to Anthropic's own client, which has no engine to admit its searches.
pub(super) fn encode_client_request(
    request: &Value,
    policy: &NativePolicy,
) -> Result<Value, RouterError> {
    if policy.dialect != MESSAGES || searches(request).next().is_none() {
        return encode_request(request, policy);
    }
    let mut refused = issues(request);
    refused.extend(crate::request_fields::unsent_field_issues(
        request, MESSAGES,
    ));
    if !refused.is_empty() {
        return Err(FidelityError::new(refused, FidelityPhase::Request).into());
    }
    let mut rest = request.clone();
    let tools = rest["tools"].as_array_mut().expect("declared searches");
    tools.retain(|tool| tool["type"] != "web_search");
    let alone = tools.is_empty();
    if alone {
        rest.as_object_mut().expect("request").remove("tools");
    }
    if rest["toolChoice"]["type"] == "web_search" {
        rest["toolChoice"] = json!({"type":"function","name":"web_search"});
    }
    let mut body = encode_request_for(&rest, policy, false, request)?;
    if alone {
        body["tools"] = json!([]);
    }
    let sent = body["tools"].as_array_mut().expect("encoded tools");
    for (index, search) in searches(request) {
        sent.insert(index, tool(search));
    }
    if alone {
        // The ordinary encoder saw no tools while the searches were set aside.
        apply_messages_parallel_control(&mut body, request);
    }
    Ok(body)
}
