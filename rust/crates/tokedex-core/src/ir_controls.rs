//! Closed canonical generation controls, retaining open native payloads where declared.
use super::*;

/// Reasoning effort as a named level or an exact JSON number.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReasoningEffort {
    /// One of the shared named effort levels.
    Named(crate::types::ReasoningEffort),
    /// Provider-native numeric effort, without conversion through floating point.
    Number(serde_json::Number),
}
impl From<crate::types::ReasoningEffort> for ReasoningEffort {
    fn from(value: crate::types::ReasoningEffort) -> Self {
        Self::Named(value)
    }
}
impl From<serde_json::Number> for ReasoningEffort {
    fn from(value: serde_json::Number) -> Self {
        Self::Number(value)
    }
}
impl From<u64> for ReasoningEffort {
    fn from(value: u64) -> Self {
        Self::Number(value.into())
    }
}
impl From<i64> for ReasoningEffort {
    fn from(value: i64) -> Self {
        Self::Number(value.into())
    }
}
impl TryFrom<f64> for ReasoningEffort {
    type Error = &'static str;
    fn try_from(value: f64) -> Result<Self, Self::Error> {
        serde_json::Number::from_f64(value)
            .map(Self::Number)
            .ok_or("reasoning effort must be finite")
    }
}

/// How much reasoning the provider should summarize.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningSummary {
    /// Let the provider choose.
    Auto,
    /// A concise reasoning summary.
    Concise,
    /// A detailed reasoning summary.
    Detailed,
}

/// Which conversation turns contribute reasoning context.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningContext {
    /// Let the provider choose.
    Auto,
    /// Use only the current turn.
    CurrentTurn,
    /// Use all turns.
    AllTurns,
}

/// How the provider displays reasoning content.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningDisplay {
    /// Return summarized reasoning.
    Summarized,
    /// Omit reasoning display.
    Omitted,
}

/// Requested output length.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextVerbosity {
    /// Short output.
    Low,
    /// Moderate output.
    Medium,
    /// Detailed output.
    High,
}

/// Grammar language used to constrain output.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrammarSyntax {
    /// Lark grammar syntax.
    Lark,
    /// Regular-expression syntax.
    Regex,
}

/// Typed output formatting controls. JSON schema contents remain unrestricted JSON objects.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum TextFormat {
    /// Unconstrained text.
    Text,
    /// JSON object output.
    JsonObject,
    /// JSON constrained by a caller-supplied schema.
    JsonSchema {
        /// Name of the schema.
        name: String,
        /// Optional description; explicit null is not part of this wire field.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_non_null"
        )]
        description: Option<String>,
        /// An opaque object-form JSON Schema.
        schema: JsonObject,
        /// Exact schema enforcement, preserving omitted and explicitly null settings.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        strict: Presence<bool>,
    },
    /// Output constrained by a grammar.
    Grammar {
        /// Optional grammar name.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_non_null"
        )]
        name: Option<String>,
        /// Grammar language.
        syntax: GrammarSyntax,
        /// Grammar source.
        definition: String,
    },
    /// Python output.
    Python,
}

fn optional_non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}
