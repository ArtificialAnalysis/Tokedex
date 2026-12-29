//! The report on an answer that is complete but said something nobody has named, held content no
//! client can be sent, or left its usage out.
//!
//! It was served and billed, so strict reports it as best effort does. A client of the provider's
//! own API reads the stop reason as the provider sent it, so it isn't told of that. Unknown members
//! and events are noted: content is never one of them, because an unknown kind of content is
//! refused.
use serde_json::{Value, json};
use tokedex_codecs::shared::{termination::named_reason, unknown_members::EXTENSION};
use tokedex_core::ir::{
    Fidelity, FidelityDecision, FidelityDegradation, FidelityDegradationAction, FidelityIssue,
    ModelResponseEvent, ModelStreamEvent, StreamEvent,
};
use tokedex_core::schema_failure;

const STOP_REASON: &str = "provider.degradation.answer.stop_reason_replaced";
const CONTENT: &str = "provider.degradation.answer.content_omitted";
const USAGE: &str = "provider.degradation.answer.usage_unknown";
const MEMBERS: &str = "provider.answer.unknown_members";
const EVENTS: &str = "provider.answer.unknown_events";
const NAMES_LISTED: usize = 8;

/// What the client reads differently from what the provider said, and what it is told of but loses
/// nothing by.
#[derive(Default)]
pub(super) struct AnswerReport {
    losses: Vec<FidelityDegradation>,
    notes: Vec<FidelityIssue>,
}

/// The answer a report is about.
pub(super) struct Answer<'a> {
    /// The dialect of the API the caller reads.
    pub client: &'a str,
    /// The dialect the provider speaks.
    pub provider: &'a str,
    /// Whether the provider said what the call used, on the answer or on the call as a whole.
    pub usage_reported: bool,
    /// The types of the stream events nobody has named, as the provider wrote them.
    pub unknown_events: &'a [String],
}

impl AnswerReport {
    /// Add these losses and notes to the decision. A note leaves the fidelity as it was.
    pub(super) fn add_to(&self, decision: &mut FidelityDecision) {
        if !self.losses.is_empty() {
            decision.fidelity = Fidelity::LossyTransform;
        }
        for loss in &self.losses {
            if !decision
                .degradations
                .iter()
                .any(|known| known.code == loss.code && known.path == loss.path)
            {
                decision.degradations.push(loss.clone());
            }
        }
        if !self.notes.is_empty() {
            decision
                .issues
                .get_or_insert_default()
                .extend(self.notes.iter().cloned());
        }
    }
}

fn unique(names: &[String]) -> Vec<&str> {
    let mut seen = Vec::new();
    for name in names {
        if !seen.contains(&name.as_str()) {
            seen.push(name.as_str());
        }
    }
    seen
}
/// A provider chose these names, and they leave in a response header of limited size.
fn listed(names: &[String]) -> Vec<String> {
    unique(names)
        .into_iter()
        .take(NAMES_LISTED)
        .map(|name| {
            let plain: String = name
                .chars()
                .map(|c| if matches!(c, ' '..='~') { c } else { '?' })
                .collect();
            if plain.len() > 96 {
                format!("{}...", &plain[..93])
            } else {
                plain
            }
        })
        .collect()
}
/// How the reason ends when there are more names than the report lists.
fn unlisted(names: &[String]) -> String {
    match unique(names).len().saturating_sub(NAMES_LISTED) {
        0 => String::new(),
        1 => " 1 more is not listed.".into(),
        more => format!(" {more} more are not listed."),
    }
}
fn paths(responses: &[Value], kind: &str) -> Vec<String> {
    responses
        .iter()
        .filter_map(|response| response["extensions"][EXTENSION][kind].as_array())
        .flatten()
        .filter_map(|path| path.as_str().map(str::to_owned))
        .collect()
}
fn note(code: &str, path: &str, feature: &str, reason: String) -> FidelityIssue {
    FidelityIssue {
        code: Some(code.into()),
        path: path.into(),
        related_paths: None,
        feature: feature.into(),
        fidelity: Fidelity::Native,
        reason: Some(reason),
        provider_profile_id: None,
    }
}
fn stop_reason(responses: &[Value], same_api: bool) -> Option<FidelityDegradation> {
    let stated = |response: &Value| {
        response["termination"]["reason"]
            .as_str()
            .map(str::to_owned)
    };
    let replaced: Vec<&Value> = responses
        .iter()
        .filter(|response| {
            let reason = stated(response);
            reason.as_deref() != named_reason(response)
                && !(same_api && reason.as_deref() == Some("unknown"))
        })
        .collect();
    if replaced.is_empty() {
        return None;
    }
    let raw: Vec<String> = replaced
        .iter()
        .map(|response| match &response["termination"]["nativeReason"] {
            Value::String(reason) => reason.clone(),
            _ => "not stated".into(),
        })
        .collect();
    let target: Vec<String> = replaced
        .iter()
        .filter_map(|response| named_reason(response).map(str::to_owned))
        .collect();
    let reason = if replaced
        .iter()
        .all(|response| response["termination"]["reason"] == "tool_calls")
    {
        "The provider ended the answer to call a tool, but the answer holds no call, so it reads as one that ended normally."
    } else if target.iter().any(|reason| reason == "length") {
        "The provider ended the answer early for a reason this API has no value for, so it reads as one that reached its length limit."
    } else {
        "The provider ended the answer for a reason this API has no value for, so it reads as one that ended normally. All of it is returned."
    };
    Some(FidelityDegradation {
        reasoning: None,
        code: STOP_REASON.into(),
        path: "$.termination".into(),
        related_paths: None,
        feature: "stop reason".into(),
        action: FidelityDegradationAction::Approximate,
        source: listed(&raw).join(", "),
        target: Some(unique(&target).join(", ")),
        reason: reason.into(),
        provider_profile_id: None,
    })
}
fn unknown_usage(zero: bool) -> FidelityDegradation {
    let (action, target, reason) = if zero {
        (
            FidelityDegradationAction::Approximate,
            Some("0".to_owned()),
            "The provider reported no token usage. Messages requires counts, so they read 0 and do not say what the answer used.",
        )
    } else {
        (
            FidelityDegradationAction::Omit,
            None,
            "The provider reported no token usage, so none is returned.",
        )
    };
    FidelityDegradation {
        reasoning: None,
        code: USAGE.into(),
        path: "$.usage".into(),
        related_paths: None,
        feature: "token usage".into(),
        action,
        source: "not reported".into(),
        target,
        reason: reason.into(),
        provider_profile_id: None,
    }
}

/// Reports on canonical `responses`, which still name the provider's own stop reason.
pub(super) fn answer_report(answer: &Answer<'_>, responses: &[Value]) -> AnswerReport {
    let mut report = AnswerReport::default();
    let same_api = answer.client == answer.provider;
    report.losses.extend(stop_reason(responses, same_api));
    let undelivered = paths(responses, "undelivered_content");
    if !undelivered.is_empty() {
        report.losses.push(FidelityDegradation {
            reasoning: None,
            code: CONTENT.into(),
            path: "$.output".into(),
            related_paths: Some(listed(&undelivered)),
            feature: "answer content".into(),
            action: FidelityDegradationAction::Omit,
            source: listed(&undelivered).join(", "),
            target: None,
            reason: format!(
                "The provider sent content that this answer has no place for, at the related paths of its answer. It is left out.{}",
                unlisted(&undelivered)
            ),
            provider_profile_id: None,
        });
    }
    let members = paths(responses, "unknown_members");
    if !members.is_empty() {
        report.notes.push(FidelityIssue {
            related_paths: Some(listed(&members)),
            ..note(
                MEMBERS,
                "$.output",
                "provider members without a documented meaning",
                format!(
                    "The provider sent members that Tokedex does not know, at the related paths of its answer. They are left out.{}",
                    unlisted(&members)
                ),
            )
        });
    }
    // A Responses client reads an unknown Responses event as the provider sent it.
    if !(answer.unknown_events.is_empty() || same_api && answer.client == "openai.responses") {
        report.notes.push(note(
            EVENTS,
            "$.stream",
            "provider stream events without a documented meaning",
            format!(
                "The provider sent stream events that Tokedex does not know: {}. They are left out.{}",
                listed(answer.unknown_events).join(", "),
                unlisted(answer.unknown_events)
            ),
        ));
    }
    // A Gemini client reads the counts Gemini gave, even too few of them to add up.
    let partly_counted = same_api
        && responses
            .iter()
            .any(|response| !response["extensions"]["google.gemini"]["usageMetadata"].is_null());
    if !answer.usage_reported && !partly_counted {
        report
            .losses
            .push(unknown_usage(answer.client == "anthropic.messages"));
    }
    report
}

/// Whether the report covers the answer itself, which a caller is told in every mode.
#[must_use]
pub fn reports_answer(report: &FidelityDecision) -> bool {
    schema_failure::reported(report)
        || report
            .degradations
            .iter()
            .any(|loss| loss.code.starts_with("provider.degradation.answer."))
        || report.issues.iter().flatten().any(|note| {
            note.code
                .as_deref()
                .is_some_and(|code| code.starts_with("provider.answer."))
        })
}

/// Put the report on the last event of a candidate of a streamed Gemini call.
pub(super) fn report_candidate(
    event: &mut ModelResponseEvent,
    answer: &Answer<'_>,
    admitted: &FidelityDecision,
) {
    let (StreamEvent::ResponseCompleted(terminal) | StreamEvent::ResponseIncomplete(terminal)) =
        &event.event.event
    else {
        return;
    };
    let mut decision = admitted.clone();
    if schema_failure::ended(&terminal.response) {
        schema_failure::disclose(&mut decision);
    }
    let response = json!(terminal.response);
    // The first candidate's ending carries the usage of the whole call.
    let usage_reported = event.response_index > 0
        || response["usage"].is_object()
        || event
            .invocation
            .as_ref()
            .and_then(|invocation| invocation.get("usage"))
            .is_some_and(Value::is_object);
    let answer = Answer {
        usage_reported,
        ..*answer
    };
    answer_report(&answer, &[response]).add_to(&mut decision);
    if reports_answer(&decision) {
        event.fidelity = Some(decision);
    }
}

/// The type of an event nobody has named, as the provider wrote it.
pub(super) fn unknown_event(event: &ModelStreamEvent) -> Option<String> {
    let ModelStreamEvent::Response(event) = event else {
        return None;
    };
    let event = json!(event.event);
    (event["type"] == "opaque")
        .then(|| event["nativeType"].as_str().map(str::to_owned))
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHAT: &str = "openai.chat-completions";
    const MESSAGES: &str = "anthropic.messages";
    const RESPONSES: &str = "openai.responses";

    fn admitted() -> FidelityDecision {
        serde_json::from_value(json!({
            "policy":"strict","providerProfileId":"fixture","fidelity":"native","degradations":[]
        }))
        .unwrap()
    }

    fn told(client: &str, provider: &str, response: Value, events: &[&str]) -> FidelityDecision {
        let unknown_events: Vec<String> = events.iter().map(|&name| name.into()).collect();
        let answer = Answer {
            client,
            provider,
            usage_reported: response["usage"].is_object(),
            unknown_events: &unknown_events,
        };
        let mut decision = admitted();
        answer_report(&answer, &[response]).add_to(&mut decision);
        decision
    }

    fn codes(decision: &FidelityDecision) -> Vec<String> {
        let losses = decision.degradations.iter().map(|loss| loss.code.clone());
        let notes = decision.issues.iter().flatten();
        losses
            .chain(notes.filter_map(|note| note.code.clone()))
            .collect()
    }

    fn response(change: Value) -> Value {
        let mut value = json!({"status":"completed","output":[],"termination":{"reason":"stop"},
            "usage":{"inputTokens":3,"outputTokens":2}});
        for (name, member) in change.as_object().unwrap() {
            value[name] = member.clone();
        }
        value
    }

    #[test]
    fn only_a_client_of_another_api_is_told_of_a_stop_reason() {
        let ended = |status: &str| {
            response(json!({"status":status,
                "termination":{"reason":"unknown","nativeReason":"fixture_reason"}}))
        };
        assert!(codes(&told(MESSAGES, MESSAGES, ended("completed"), &[])).is_empty());
        for (status, read_as) in [("completed", "stop"), ("incomplete", "length")] {
            let decision = told(CHAT, MESSAGES, ended(status), &[]);
            assert_eq!(codes(&decision), [STOP_REASON]);
            assert_eq!(decision.fidelity, Fidelity::LossyTransform);
            assert_eq!(decision.degradations[0].source, "fixture_reason");
            assert_eq!(decision.degradations[0].target.as_deref(), Some(read_as));
        }
    }

    #[test]
    fn a_client_is_told_of_a_tool_call_it_is_not_given() {
        for item in [json!([]), json!([{"type":"message"}])] {
            let named = response(json!({"output":item,
                "termination":{"reason":"tool_calls","nativeReason":"function_call"}}));
            for client in [CHAT, MESSAGES] {
                let decision = told(client, CHAT, named.clone(), &[]);
                assert_eq!(codes(&decision), [STOP_REASON]);
                assert_eq!(decision.degradations[0].source, "function_call");
                assert_eq!(decision.degradations[0].target.as_deref(), Some("stop"));
            }
        }
        for kind in ["function_call", "custom_tool_call"] {
            let called = response(json!({"output":[{"type":kind}],
                "termination":{"reason":"tool_calls"}}));
            assert!(codes(&told(MESSAGES, CHAT, called, &[])).is_empty());
        }
    }

    #[test]
    fn every_client_is_told_of_usage_nobody_reported() {
        for (client, reads) in [(CHAT, None), (RESPONSES, None), (MESSAGES, Some("0"))] {
            let decision = told(client, MESSAGES, response(json!({"usage":null})), &[]);
            assert_eq!(codes(&decision), [USAGE]);
            assert_eq!(decision.degradations[0].target.as_deref(), reads);
        }
    }

    #[test]
    fn a_note_leaves_the_fidelity_as_it_was_and_lost_content_does_not() {
        let held =
            |kind: &str| response(json!({"extensions":{EXTENSION:{kind:["$.content[*].x"]}}}));
        let noted = told(MESSAGES, MESSAGES, held("unknown_members"), &[]);
        assert_eq!(codes(&noted), [MEMBERS]);
        assert_eq!(noted.fidelity, Fidelity::Native);
        let lost = told(MESSAGES, MESSAGES, held("undelivered_content"), &[]);
        assert_eq!(codes(&lost), [CONTENT]);
        assert_eq!(lost.fidelity, Fidelity::LossyTransform);
        assert!(reports_answer(&noted) && reports_answer(&lost) && !reports_answer(&admitted()));
    }

    #[test]
    fn only_a_responses_client_of_a_responses_provider_is_not_told_of_an_unknown_event() {
        let events = ["response.fixture"];
        assert!(codes(&told(RESPONSES, RESPONSES, response(json!({})), &events)).is_empty());
        for (client, provider) in [(CHAT, RESPONSES), (RESPONSES, MESSAGES), (CHAT, CHAT)] {
            let decision = told(client, provider, response(json!({})), &events);
            assert_eq!(codes(&decision), [EVENTS]);
        }
    }

    #[test]
    fn a_provider_cannot_grow_the_report_without_limit() {
        let names: Vec<String> = (0..12)
            .map(|index| format!("fixture.{index}\n{}", "é".repeat(200)))
            .collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let decision = told(CHAT, MESSAGES, response(json!({})), &names);
        let reason = decision.issues.unwrap()[0].reason.clone().unwrap();
        assert!(reason.is_ascii() && !reason.contains('\n') && reason.len() < 1000);
        assert!(reason.ends_with(" 4 more are not listed."));
    }
}
