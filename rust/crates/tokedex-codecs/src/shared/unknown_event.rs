//! Stream events nobody has named, which no client of another API is sent.

use serde_json::Value;
use tokedex_core::errors::{FidelityError, FidelityPhase, RouterError};

/// Whether an event nobody has named carries part of the answer, by its name. One that does is
/// refused, never left out.
pub(crate) fn carries_content(dialect: &str, kind: &str) -> bool {
    match dialect {
        "anthropic.messages" => kind.starts_with("content_block"),
        crate::bedrock_converse::BEDROCK_CONVERSE => kind.starts_with("contentBlock"),
        crate::cohere::COHERE => kind.starts_with("content-") || kind.starts_with("tool-"),
        "openai.chat-completions" | "openai.responses" => kind.ends_with(".delta"),
        _ => false,
    }
}

/// Leave an `opaque` event out of a client's stream, because it may say what the operator pays.
/// The fidelity report names it.
pub(crate) fn leave_out_event(event: &Value) -> Result<(), RouterError> {
    let kind = event["nativeType"].as_str().unwrap_or_default();
    if carries_content(event["dialect"].as_str().unwrap_or_default(), kind) {
        return Err(FidelityError::new(
            vec![tokedex_core::ir::unsupported(
                "$.stream",
                &format!("provider stream event {kind}"),
                None,
            )],
            FidelityPhase::Response,
        )
        .into());
    }
    Ok(())
}
