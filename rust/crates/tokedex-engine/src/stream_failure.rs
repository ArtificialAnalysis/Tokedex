//! A failure the provider reports in an answer it had accepted, as the call's error.
use crate::schema_failure::MESSAGES;
use tokedex_codecs::canonical::NativePolicy;
use tokedex_codecs::shared::errors::anthropic_stream_failure;
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::ir::{
    CanonicalResponse, CanonicalStreamEvent, Presence, ResponseError, ResponseStatus,
};

/// Whether the caller's API has no failed response of its own, so a provider's failed response is
/// the call's error. Responses returns one as it is, and Gemini ends the candidate with its
/// finish reason.
pub(super) fn hides_failed_response(client_dialect: &str) -> bool {
    matches!(client_dialect, "openai.chat-completions" | MESSAGES)
}

/// Whether a buffered failed response leaves the caller nothing: it names an error, or holds no
/// output. Gemini also ends a turn this way after text it did write, and that text is an answer.
pub(super) fn failed_without_answer(response: &CanonicalResponse) -> bool {
    response.status == ResponseStatus::Failed
        && (response.error.as_ref().is_some() || response.output.is_empty())
}

/// What a failed response says went wrong.
pub(super) fn failed_response_error(response: &CanonicalResponse) -> ResponseError {
    response.error.as_ref().cloned().unwrap_or(ResponseError {
        code: "provider_error".into(),
        message: "provider response failed".into(),
        param: Presence::Absent,
        extensions: None,
    })
}

/// The failure an event reports, if the call ends with it. The caller gets the call's one error
/// and never the event.
pub(super) fn reported(
    event: &CanonicalStreamEvent,
    failed_is_failure: bool,
) -> Option<ResponseError> {
    match event.kind() {
        "response.failed" if failed_is_failure => event.response().map(failed_response_error),
        _ => event.error().cloned(),
    }
}

/// A server error unless the protocol documents what its error type means, as Messages does.
pub(super) fn provider_failure(policy: &NativePolicy, error: ResponseError) -> RouterError {
    let classified = (policy.dialect == MESSAGES)
        .then(|| anthropic_stream_failure(&error.code))
        .flatten();
    RouterError::Provider {
        subkind: classified.map_or(ProviderErrorSubkind::ServerError, |(subkind, _)| subkind),
        provider: policy.provider.clone(),
        model: policy.model.clone(),
        message: error.message,
        status_code: classified.map(|(_, status)| status),
        invalid_response: false,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,
        admitted_fidelity: None,
        provider_type: classified.map(|_| error.code.clone()),
        provider_code: Some(error.code),
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}
