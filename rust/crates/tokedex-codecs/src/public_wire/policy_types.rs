//! Typed builders for provider-owned Messages routing controls.
use super::{MessagesFallbackTarget, MessagesRequest, Presence, present};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

impl MessagesFallbackTarget {
    /// Select a native model while inheriting the primary's controls.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            ..Self::default()
        }
    }
}
/// Explicit ordered fallback targets or the provider's reviewed default policy.
#[derive(Clone, Debug, PartialEq)]
pub enum MessagesFallbacks {
    /// At most three distinct native model targets, in fallback order.
    Named(Vec<MessagesFallbackTarget>),
    /// Delegate to the installed provider-default policy.
    ProviderDefault,
}
impl Serialize for MessagesFallbacks {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Named(targets) => targets.serialize(serializer),
            Self::ProviderDefault => serializer.serialize_str("default"),
        }
    }
}
impl<'de> Deserialize<'de> for MessagesFallbacks {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Named(Vec<MessagesFallbackTarget>),
            Default(String),
        }
        match Wire::deserialize(deserializer)? {
            Wire::Named(targets) => Ok(Self::Named(targets)),
            Wire::Default(value) if value == "default" => Ok(Self::ProviderDefault),
            Wire::Default(_) => Err(serde::de::Error::custom(
                "expected fallback targets or default",
            )),
        }
    }
}
/// Native fallback-credit matching policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessagesCreditMode {
    /// Require the provider's exact credit matching contract.
    Strict,
    /// Allow the provider's documented best-effort credit matching contract.
    BestEffort,
}
/// Provider-issued credit token, optionally selecting the matching policy.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MessagesCreditToken {
    /// Native string token.
    Token(String),
    /// Native object token and an optional explicit matching mode.
    Options {
        /// Provider-issued token. Never used as routing authority.
        token: String,
        /// Optional provider matching policy.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        mode: Option<MessagesCreditMode>,
    },
}
impl std::fmt::Debug for MessagesCreditToken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("MessagesCreditToken([REDACTED])")
    }
}
impl MessagesRequest {
    /// Select an installed provider-managed fallback policy; the engine validates every target.
    #[must_use]
    pub fn fallbacks(mut self, policy: MessagesFallbacks) -> Self {
        self.fallbacks = Presence::Value(policy);
        self
    }
    /// Attach a provider-issued credit token. It cannot be combined with active fallbacks.
    #[must_use]
    pub fn fallback_credit_token(mut self, token: MessagesCreditToken) -> Self {
        self.fallback_credit_token = Presence::Value(token);
        self
    }
}
