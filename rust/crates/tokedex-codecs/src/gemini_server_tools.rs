//! The Parts Gemini's own tools add to a turn: the code it ran and what it printed, and each
//! server-side tool call and its response.
//!
//! None has a canonical form, so each travels as an opaque `google.gemini` item that holds the
//! whole Part. A Gemini caller gets it back as it came, and Gemini gets it back in the next turn.
use serde_json::{Value, json};
use tokedex_core::ir::create_canonical_id;

const DIALECT: &str = "google.gemini";

struct Kind {
    name: &'static str,
    /// Each text member, and whether the Part must have it.
    texts: &'static [(&'static str, bool)],
    object: Option<&'static str>,
}

const KINDS: [Kind; 4] = [
    Kind {
        name: "executableCode",
        texts: &[("language", true), ("code", true), ("id", false)],
        object: None,
    },
    Kind {
        name: "codeExecutionResult",
        texts: &[("outcome", true), ("output", false), ("id", false)],
        object: None,
    },
    Kind {
        name: "toolCall",
        texts: &[("toolType", true), ("id", false)],
        object: Some("args"),
    },
    Kind {
        name: "toolResponse",
        texts: &[("toolType", true), ("id", false)],
        object: Some("response"),
    },
];

/// Whether a Part is one of these, well formed or not.
pub(crate) fn is_part(part: &Value) -> bool {
    KINDS.iter().any(|kind| part.get(kind.name).is_some())
}

/// The item that keeps a Part, or nothing when the Part is malformed.
pub(crate) fn item(part: &Value) -> Option<Value> {
    let fields = part.as_object()?;
    let kind = KINDS.iter().find(|kind| fields.contains_key(kind.name))?;
    let signed = fields
        .get("thoughtSignature")
        .is_none_or(|signature| signature.as_str().is_some_and(|text| !text.is_empty()));
    let body = part[kind.name].as_object()?;
    let valid = signed
        && fields
            .keys()
            .all(|name| name == kind.name || name == "thoughtSignature")
        && body.iter().all(|(name, value)| {
            if kind.object == Some(name) {
                return value.is_object();
            }
            // Text a tool produced may be empty. A name or an id may not.
            kind.texts.iter().any(|(text, _)| text == name)
                && value.as_str().is_some_and(|text| {
                    !text.is_empty() || matches!(name.as_str(), "code" | "output")
                })
        })
        && kind
            .texts
            .iter()
            .all(|(name, required)| !required || body.contains_key(*name));
    valid.then(|| {
        json!({"type": "opaque", "id": create_canonical_id("item"), "idSource": "router",
            "dialect": DIALECT, "nativeType": kind.name, "data": part})
    })
}

/// Whether an item is a Part kept by `item`.
pub fn is_item(item: &Value) -> bool {
    item["type"] == "opaque"
        && item["dialect"] == DIALECT
        && KINDS.iter().any(|kind| item["nativeType"] == kind.name)
}

/// The request's tool a kept Part belongs to, by Gemini's name for the tool. Nothing for a type
/// of tool nobody has named.
pub fn tool_of(item: &Value) -> Option<&'static str> {
    let kind = item["nativeType"].as_str()?;
    if matches!(kind, "executableCode" | "codeExecutionResult") {
        return Some("codeExecution");
    }
    match item["data"][kind]["toolType"].as_str()? {
        "GOOGLE_SEARCH_WEB" => Some("googleSearch"),
        "URL_CONTEXT" => Some("urlContext"),
        "GOOGLE_MAPS" => Some("googleMaps"),
        _ => None,
    }
}
