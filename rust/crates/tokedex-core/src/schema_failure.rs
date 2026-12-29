//! A turn Anthropic ended with `schema_enforcement_failed`: its output never matched a
//! strict tool or a JSON schema. The caller must discard all of it, finished tool calls
//! included. A Messages caller reads that in the stop reason; other APIs disclose a call-free turn.
use crate::errors::{FidelityError, FidelityPhase, RouterError};
use crate::ir::{
    CanonicalResponse, Fidelity, FidelityDecision, FidelityDegradation, FidelityDegradationAction,
    OutputItem, OutputItemKind, unsupported,
};
use serde_json::Value;

const NATIVE_REASON: &str = "schema_enforcement_failed";
const FEATURE: &str = "Anthropic schema_enforcement_failed";

/// Whether a canonical `termination` names this ending.
#[must_use]
pub fn is_schema_failure(termination: &Value) -> bool {
    termination["nativeReason"] == NATIVE_REASON
}

/// Whether the response ended this way.
#[must_use]
pub fn ended(response: &CanonicalResponse) -> bool {
    response
        .controls
        .get("termination")
        .is_some_and(is_schema_failure)
}

/// Whether Anthropic can end a turn for this reason with its last tool block still open.
#[must_use]
pub fn can_leave_call_open(native_reason: &str) -> bool {
    matches!(native_reason, NATIVE_REASON | "max_tokens")
}

/// The failure that stands in for the turn where the stop reason cannot reach the caller.
#[must_use]
pub fn error() -> RouterError {
    FidelityError::new(
        vec![unsupported(
            "$.termination",
            FEATURE,
            Some(
                "The output never matched the request's schema, so the whole turn must be discarded, including any tool call in it. The turn was billed.",
            ),
        )],
        FidelityPhase::Response,
    )
    .into()
}

/// Whether `error` is [`error`]. The turn was billed and can fail the same way again, so
/// nothing retries it.
#[must_use]
pub fn is_error(error: &RouterError) -> bool {
    matches!(error, RouterError::FidelityError(error)
        if error.issues.iter().any(|issue| issue.feature == FEATURE))
}

const LOSS: &str = "provider.degradation.anthropic.schema_enforcement_failed_as_length";

#[must_use]
pub fn caller_runs(item: &OutputItem) -> bool {
    matches!(
        item.item,
        OutputItemKind::FunctionCall(_) | OutputItemKind::CustomToolCall(_)
    )
}

#[must_use]
pub fn reported(report: &FidelityDecision) -> bool {
    report.degradations.iter().any(|d| d.code == LOSS)
}

pub fn disclose(report: &mut FidelityDecision) {
    if reported(report) {
        return;
    }
    report.fidelity = Fidelity::LossyTransform;
    report.degradations.push(FidelityDegradation {
        reasoning: None,
        code: LOSS.into(),
        path: "$.termination".into(),
        related_paths: None,
        feature: FEATURE.into(),
        action: FidelityDegradationAction::Approximate,
        source: NATIVE_REASON.into(),
        target: Some("length".into()),
        reason: "The output never matched the request's schema. Discard this reply and leave it out of the conversation: it is not an answer that was cut short.".into(),
        provider_profile_id: None,
    });
}

pub const FINISH_MESSAGE: &str = "schema_enforcement_failed: the output never matched the request's schema. Discard this reply and leave it out of the conversation.";

#[must_use]
pub fn report(policy: crate::ir::FidelityPolicy) -> FidelityDecision {
    let mut decision = FidelityDecision {
        policy,
        provider_profile_id: "anthropic.messages".into(),
        fidelity: Fidelity::Native,
        degradations: Vec::new(),
        issues: None,
    };
    disclose(&mut decision);
    decision
}
