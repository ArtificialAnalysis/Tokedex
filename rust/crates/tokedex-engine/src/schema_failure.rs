//! Keeping completed calls back while a Messages turn can still end with
//! `schema_enforcement_failed`.
use serde::Serialize;
use serde_json::Value;
use tokedex_codecs::canonical::unsupported;
use tokedex_core::errors::RouterError;

pub(super) const MESSAGES: &str = "anthropic.messages";
const RESPONSES: &str = "openai.responses";
const GOOGLE: &str = "google.generate-content";

/// Whether a completed call could reach the caller before this attempt disowns its turn.
/// Responses and Google send a call as final and cannot take it back. `wire` is the
/// serving member's own: no other wire ends a turn this way, and agents start tools as
/// soon as a call arrives.
pub(super) fn holds_completed_calls(client_dialect: &str, wire: &str, request: &Value) -> bool {
    fn strict(tool: &Value) -> bool {
        match tool["type"].as_str() {
            Some("function") => tool["strict"] == true,
            // A Messages member receives a namespace's functions as ordinary tools.
            Some("namespace") => tool["config"]["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(strict)),
            _ => false,
        }
    }
    wire == MESSAGES
        && matches!(client_dialect, RESPONSES | GOOGLE)
        && (request["text"]["format"]["type"] == "json_schema"
            || request["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(strict)))
}

/// One attempt's events from its first completed call on, kept until the turn's ending
/// is known. Dropping it drops them.
pub(super) struct HeldCalls<T> {
    holds: bool,
    events: Option<Vec<T>>,
    bytes: usize,
}

impl<T: Serialize> HeldCalls<T> {
    pub(super) fn new(holds: bool) -> Self {
        Self {
            holds,
            events: None,
            bytes: 0,
        }
    }

    /// The event, if it can go out now.
    pub(super) fn pass(&mut self, kind: &str, event: T) -> Result<Option<T>, RouterError> {
        if matches!(kind, "error" | "response.failed") {
            self.events = None;
            return Ok(Some(event));
        }
        if self.events.is_none()
            && !(self.holds
                && matches!(
                    kind,
                    "response.function_call_arguments.done"
                        | "response.custom_tool_call_input.done"
                ))
        {
            return Ok(Some(event));
        }
        self.bytes += serde_json::to_vec(&event)
            .map_err(|_| unsupported("$.stream", "invalid held event"))?
            .len();
        if self.bytes > crate::tool_custody::MAX_STREAM_BYTES {
            return Err(unsupported(
                "$.stream",
                "held stream exceeds its bounded event capacity",
            ));
        }
        self.events.get_or_insert_default().push(event);
        Ok(None)
    }

    pub(super) fn release(self) -> Vec<T> {
        self.events.unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DONE: &str = "response.function_call_arguments.done";

    #[test]
    fn only_a_schema_bound_request_from_a_final_call_api_on_a_messages_member_is_held() {
        let function = |strict: bool| json!({"type":"function","name":"lookup","strict":strict});
        let nested =
            json!({"type":"namespace","config":{"name":"places","tools":[function(true)]}});
        let strict = json!({"tools":[function(false), function(true)]});
        for request in [
            strict.clone(),
            json!({"tools":[nested]}),
            json!({"text":{"format":{"type":"json_schema"}}}),
        ] {
            for client in [RESPONSES, GOOGLE] {
                assert!(
                    holds_completed_calls(client, MESSAGES, &request),
                    "{client} {request}"
                );
                for wire in [
                    "openai.chat-completions",
                    RESPONSES,
                    GOOGLE,
                    "bedrock.converse",
                ] {
                    assert!(
                        !holds_completed_calls(client, wire, &request),
                        "{client} {wire}"
                    );
                }
            }
        }
        for client in ["openai.chat-completions", MESSAGES] {
            assert!(
                !holds_completed_calls(client, MESSAGES, &strict),
                "{client}"
            );
        }
        for request in [
            json!({}),
            json!({"tools":[function(false)]}),
            json!({"text":{"format":{"type":"json_object"}}}),
        ] {
            assert!(
                !holds_completed_calls(RESPONSES, MESSAGES, &request),
                "{request}"
            );
        }
    }

    #[test]
    fn a_hold_starts_at_the_first_completed_call_and_an_error_drops_it() {
        let mut held = HeldCalls::new(true);
        assert_eq!(held.pass("response.output_text.delta", 0).unwrap(), Some(0));
        assert_eq!(held.pass(DONE, 1).unwrap(), None);
        assert_eq!(held.pass("response.output_text.delta", 2).unwrap(), None);
        assert_eq!(held.release(), [1, 2]);

        let mut broken = HeldCalls::new(true);
        assert_eq!(
            broken
                .pass("response.custom_tool_call_input.done", 1)
                .unwrap(),
            None
        );
        assert_eq!(broken.pass("error", 2).unwrap(), Some(2));
        assert!(broken.release().is_empty());

        let mut live = HeldCalls::new(false);
        assert_eq!(live.pass(DONE, 1).unwrap(), Some(1));
    }

    #[test]
    fn a_hold_stays_within_the_buffered_stream_limit() {
        let mut held = HeldCalls::new(true);
        let half = "x".repeat(crate::tool_custody::MAX_STREAM_BYTES / 2);
        assert!(held.pass(DONE, half.clone()).unwrap().is_none());
        assert!(held.pass(DONE, half).is_err());
    }
}
