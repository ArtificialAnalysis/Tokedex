//! The calling inference key's gateway-enforced budgets and rate limits.
use crate::{Error, Router, router::Host};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokedex_engine::{GatewayError, GatewayErrorKind};

/// The gateway's live limits view for the calling inference key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    /// Gateway limits discriminator.
    pub object: String,
    /// ID of the calling key.
    pub key_id: String,
    /// Budgets applying to the key.
    pub budgets: Vec<Budget>,
    /// Rate limits applying to the key.
    pub rate_limits: Vec<RateLimit>,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// One applicable budget and its disclosed monetary amounts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Budget {
    /// Scope that owns the budget.
    pub scope: String,
    /// Model named by a model-scoped budget.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Accounting window.
    pub window: String,
    /// How this budget applies to the key.
    pub applies_via: String,
    /// Time of the next reset, or none for a total budget.
    pub resets_at: Option<String>,
    /// Whether this budget is exhausted.
    pub exhausted: bool,
    /// Budget limit, when disclosed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_usd: Option<String>,
    /// Spend to date, when disclosed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spent_usd: Option<String>,
    /// Remaining amount, when disclosed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_usd: Option<String>,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// Current request allowance for one rate-limit scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateLimit {
    /// Scope that owns the limit.
    pub scope: String,
    /// Allowed requests per minute.
    pub requests_per_minute: u64,
    /// Remaining requests in the current window.
    pub remaining: u64,
    /// Milliseconds until reset.
    pub reset_ms: u64,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// Read inference-key limits on a user-managed gateway.
pub struct LimitsResource<'a>(pub(crate) &'a Router);
impl LimitsResource<'_> {
    /// Retrieve the caller's current budgets and rate limits.
    pub async fn retrieve(&self) -> Result<Limits, Error> {
        match &self.0.host {
            Host::Gateway(http) => http.get("v1/limits", &self.0.options).await,
            Host::Embedded(_) => Err(Error::Routing(GatewayError {
                kind: GatewayErrorKind::NotFound,
                message: "Inference-key limits require a gateway with user management enabled"
                    .into(),
                code: None,
            })),
        }
    }
}
