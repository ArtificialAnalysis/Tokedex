//! Tool calls assembled from the public Chat delta stream.

use crate::types::ToolCall;
use serde_json::{Map, Value};

/// A tool call being assembled across streamed fragments. The first fragment
/// usually carries `id` + `name`; subsequent fragments carry argument chunks.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccumulatingToolCall {
    /// The call id (usually only on the first fragment).
    pub id: Option<String>,
    /// The tool name (usually only on the first fragment).
    pub name: Option<String>,
    /// The accumulated, still-string-encoded arguments.
    pub arguments_buffer: String,
    /// The opaque tool-call signature (see [`ToolCall::signature`]). Providers
    /// that stream a complete tool call in one frame (Google) carry it on the
    /// identity delta.
    pub signature: Option<String>,
}

/// A fresh, empty [`AccumulatingToolCall`]. Mirrors TS `newAccumulatingToolCall`.
#[must_use]
pub fn new_accumulating_tool_call() -> AccumulatingToolCall {
    AccumulatingToolCall::default()
}

/// Materialize an accumulating tool-call into a canonical [`ToolCall`], or `None`
/// if the call never received an `id` **or** a `name` (incomplete fragment).
///
/// Direct port of TS `materializeToolCall`: tries to `JSON.parse` the arguments
/// buffer, treating an empty buffer as `{}`, and falls back to the raw string
/// (as a JSON string value) if it isn't valid JSON. Protocol codecs own any provider-specific argument interpretation.
#[must_use]
pub fn materialize_tool_call(acc: &AccumulatingToolCall) -> Option<ToolCall> {
    let (id, name) = match (&acc.id, &acc.name) {
        (Some(id), Some(name)) => (id.clone(), name.clone()),
        _ => return None,
    };
    let arguments = if acc.arguments_buffer.is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(&acc.arguments_buffer)
            .unwrap_or_else(|_| Value::String(acc.arguments_buffer.clone()))
    };
    Some(ToolCall {
        id,
        name,
        arguments,
        signature: acc.signature.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_fragments_do_not_materialize() {
        // Missing id.
        assert_eq!(
            materialize_tool_call(&AccumulatingToolCall {
                id: None,
                name: Some("f".into()),
                arguments_buffer: "{}".into(),
                signature: None,
            }),
            None
        );
        // Missing name.
        assert_eq!(
            materialize_tool_call(&AccumulatingToolCall {
                id: Some("c1".into()),
                name: None,
                arguments_buffer: String::new(),
                signature: None,
            }),
            None
        );
    }

    #[test]
    fn invalid_json_buffer_falls_back_to_raw_string() {
        let tc = materialize_tool_call(&AccumulatingToolCall {
            id: Some("c1".into()),
            name: Some("f".into()),
            arguments_buffer: "not json".into(),
            signature: None,
        })
        .unwrap();
        assert_eq!(tc.arguments, Value::String("not json".into()));
    }

    // A signature accumulated on the fragment materializes onto the ToolCall;
    // absent signature stays `None`.
    #[test]
    fn signature_round_trips_through_materialize() {
        let signed = materialize_tool_call(&AccumulatingToolCall {
            id: Some("c1".into()),
            name: Some("f".into()),
            arguments_buffer: "{}".into(),
            signature: Some("SIG==".into()),
        })
        .unwrap();
        assert_eq!(signed.signature.as_deref(), Some("SIG=="));

        let unsigned = materialize_tool_call(&AccumulatingToolCall {
            id: Some("c1".into()),
            name: Some("f".into()),
            arguments_buffer: "{}".into(),
            signature: None,
        })
        .unwrap();
        assert_eq!(unsigned.signature, None);
    }
}
