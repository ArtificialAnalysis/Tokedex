//! Request policy shared by the client resources.
use indexmap::IndexMap;
use std::time::Duration;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::{FidelityAdmission, FidelityObserver, RequestContext};
pub use tokio_util::sync::CancellationToken;

/// Request-local cancellation, deadline, and fidelity policy.
///
/// Apply with [`crate::Router::with_options`]. Each operation starts a fresh deadline.
/// Native tool credentials are scoped privately to each operation, never installed on a client.
#[derive(Clone, Default)]
pub struct RequestOptions {
    /// Public client-dialect headers, such as `anthropic-version` and `anthropic-beta`.
    /// They are validated by native ingress and never forwarded wholesale to a provider.
    /// They keep the order they were set in. Names that differ only in case are one
    /// header, as repeated HTTP header lines are: the `x-tokedex-provider` and
    /// `x-tokedex-provider-order` values join in that order with `", "`.
    pub headers: IndexMap<String, String>,
    /// Caller-owned cancellation. Cancellation never propagates from a request to its caller.
    pub cancel: Option<CancellationToken>,
    /// Total time across dispatch, failover, response consumption, and tool-run steps.
    pub timeout: Option<Duration>,
    /// Strict admission wins over a request's best-effort policy.
    pub fidelity: Option<FidelityPolicy>,
    /// Accept, strengthen, or veto a candidate's fidelity decision.
    pub admit_fidelity: Option<FidelityAdmission>,
    /// Observe each candidate's decision before dispatch.
    pub on_fidelity_decision: Option<FidelityObserver>,
    /// In embedded mode, receives the final report when a buffered reply lost
    /// something or the provider's answer was unusual. It can hold only a note,
    /// so check `degradations` before you treat it as a loss. A stream carries
    /// the report on its final event or error. Only a Gemini stream has no field
    /// for it, so its report comes here too.
    pub on_response_projection_report: Option<FidelityObserver>,
    /// The providers allowed to serve the call, such as `["fireworks"]`. This
    /// replaces the Router's default list. Catalogue routes keep their own
    /// ordering, and unlisted models in embedded mode use this list's order.
    /// Through a gateway it is the `x-tokedex-provider` header; with that header also
    /// set, the call allows only the providers both name.
    pub providers: Option<Vec<String>>,
    /// The providers the call prefers, most preferred first, such as
    /// `["fireworks", "deepinfra"]`. Each Group the call reaches tries their
    /// deployments first, in this order, then the rest in the model's own order; a
    /// named provider that cannot serve is passed over. It replaces the Router's
    /// order for the model and never widens what `providers` allows. Through a
    /// gateway it is the `x-tokedex-provider-order` header; with that header also
    /// set, both must name the same order.
    pub provider_order: Option<Vec<String>>,
    /// Hears which provider served the call, once, before its result or first event.
    pub on_served: Option<crate::ServedObserver>,
}
impl RequestOptions {
    /// Set public dialect headers; provider authentication still comes from Router credentials.
    #[must_use]
    pub fn headers(mut self, headers: impl IntoIterator<Item = (String, String)>) -> Self {
        self.headers = headers.into_iter().collect();
        self
    }
    /// Set a total operation timeout.
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }
    /// Attach a caller-owned cancellation token.
    #[must_use]
    pub fn cancel(mut self, cancel: CancellationToken) -> Self {
        self.cancel = Some(cancel);
        self
    }
    /// Name the providers allowed to serve the call; see [`RequestOptions::providers`].
    #[must_use]
    pub fn providers<I, S>(mut self, providers: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.providers = Some(providers.into_iter().map(Into::into).collect());
        self
    }
    /// Name the providers the call prefers, most preferred first; see
    /// [`RequestOptions::provider_order`].
    #[must_use]
    pub fn provider_order<I, S>(mut self, providers: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.provider_order = Some(providers.into_iter().map(Into::into).collect());
        self
    }
    /// Hear which provider served the call, once, before its result or first event.
    #[must_use]
    pub fn on_served(mut self, observer: impl Fn(&crate::Served) + Send + Sync + 'static) -> Self {
        self.on_served = Some(std::sync::Arc::new(observer));
        self
    }
    /// Choose the fidelity admission policy.
    #[must_use]
    pub fn fidelity(mut self, fidelity: FidelityPolicy) -> Self {
        self.fidelity = Some(fidelity);
        self
    }
    pub(crate) fn context(&self) -> RequestContext {
        RequestContext {
            // Compiled Router affinity belongs to its continuation owner, not a call option.
            prompt_cache_scope: None,
            cancel: self.cancel.clone().unwrap_or_default(),
            timeout: self.timeout,
            fidelity: self.fidelity,
            admit_fidelity: self.admit_fidelity.clone(),
            on_fidelity_decision: self.on_fidelity_decision.clone(),
        }
    }
    pub(crate) fn engine_options(
        &self,
    ) -> Result<tokedex_engine::CallOptions, tokedex_core::errors::RouterError> {
        let fidelity = requested_fidelity(&self.headers, self.fidelity)?;
        Ok(tokedex_engine::CallOptions {
            context: RequestContext {
                fidelity,
                ..self.context()
            },
            fidelity,
            admit_fidelity: self.admit_fidelity.clone(),
            on_fidelity_decision: self.on_fidelity_decision.clone(),
            providers: self.provider_pin()?,
            provider_order: self.call_provider_order()?,
            on_served: self.on_served.clone(),
            ..Default::default()
        })
    }
}
impl std::fmt::Debug for RequestOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RequestOptions")
            .field("cancel", &self.cancel)
            .field("timeout", &self.timeout)
            .field("fidelity", &self.fidelity)
            .field("admit_fidelity", &self.admit_fidelity.is_some())
            .field("on_fidelity_decision", &self.on_fidelity_decision.is_some())
            .field(
                "on_response_projection_report",
                &self.on_response_projection_report.is_some(),
            )
            .field("providers", &self.providers)
            .field("provider_order", &self.provider_order)
            .field("on_served", &self.on_served.is_some())
            .finish()
    }
}
impl From<RequestContext> for RequestOptions {
    fn from(context: RequestContext) -> Self {
        Self {
            headers: Default::default(),
            cancel: Some(context.cancel),
            timeout: context.timeout,
            fidelity: context.fidelity,
            admit_fidelity: context.admit_fidelity,
            on_fidelity_decision: context.on_fidelity_decision,
            on_response_projection_report: None,
            providers: None,
            provider_order: None,
            on_served: None,
        }
    }
}

impl RequestOptions {
    /// The pin the call carries: its `providers`, its `x-tokedex-provider` header, or
    /// their intersection. A malformed option, or one sharing no provider with the
    /// header, is refused before anything is sent.
    pub(crate) fn provider_pin(
        &self,
    ) -> Result<Option<Vec<String>>, tokedex_core::errors::RouterError> {
        call_provider_pin(
            self.providers.as_deref(),
            joined_header(&self.headers, tokedex_engine::PROVIDER_PIN_HEADER).as_deref(),
        )
    }
}

/// A call's pin from its typed `providers` and its `x-tokedex-provider` header
/// value, as [`RequestOptions::provider_pin`] describes.
pub(crate) fn call_provider_pin(
    typed: Option<&[String]>,
    header: Option<&str>,
) -> Result<Option<Vec<String>>, tokedex_core::errors::RouterError> {
    let named = header
        .map(tokedex_engine::provider_pin_from_header)
        .transpose()
        .map_err(tokedex_engine::EngineError::into_router)?;
    let Some(typed) = typed else {
        return Ok(named);
    };
    let typed = tokedex_engine::provider_pin(typed.iter().cloned())
        .map_err(tokedex_engine::EngineError::into_router)?;
    let pin =
        tokedex_engine::intersect_provider_pins(Some(&typed), named.as_deref()).unwrap_or_default();
    if pin.is_empty() {
        return Err(crate::gateway::invalid(&format!(
            "providers and {} name no provider in common",
            tokedex_engine::PROVIDER_PIN_HEADER
        )));
    }
    Ok(Some(pin))
}

/// The value of the header `name`, read as HTTP reads repeated header lines: the
/// values of every entry whose name matches it case-insensitively, joined in
/// order with `", "`. `None` when no entry names it.
pub(crate) fn joined_header<'a>(
    headers: impl IntoIterator<Item = (&'a String, &'a String)>,
    name: &str,
) -> Option<String> {
    let values: Vec<&str> = headers
        .into_iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
        .collect();
    (!values.is_empty()).then(|| values.join(", "))
}

impl RequestOptions {
    /// The order the call carries: its `provider_order`, its
    /// `x-tokedex-provider-order` header, or both when they name the same order.
    /// Nothing is sent when it is refused. A header alone is read as a gateway
    /// reads it, as the pin header is: a malformed one is the `invalid_request`
    /// refusal naming the header. A malformed option, a malformed header beside
    /// it, or two that differ is an invalid configuration. Unlike a pin, an
    /// order cannot be intersected.
    pub(crate) fn call_provider_order(
        &self,
    ) -> Result<Option<Vec<String>>, tokedex_core::errors::RouterError> {
        let header = joined_header(&self.headers, tokedex_engine::PROVIDER_ORDER_HEADER);
        let header = header.as_deref();
        let Some(typed) = &self.provider_order else {
            return header
                .map(tokedex_engine::provider_order_from_header)
                .transpose()
                .map_err(tokedex_engine::EngineError::into_router);
        };
        let typed = typed_provider_order(typed)?;
        let Some(header) = header else {
            return Ok(Some(typed));
        };
        let header =
            tokedex_engine::provider_order_from_header(header).map_err(invalid_provider_order)?;
        if header != typed {
            return Err(crate::gateway::invalid(&format!(
                "provider_order and {} name different orders",
                tokedex_engine::PROVIDER_ORDER_HEADER
            )));
        }
        Ok(Some(typed))
    }
}

/// A typed `provider_order` option, refused locally as an invalid configuration
/// when it is not a list of provider ids.
pub(crate) fn typed_provider_order(
    ids: &[String],
) -> Result<Vec<String>, tokedex_core::errors::RouterError> {
    tokedex_engine::provider_order(ids.iter().cloned()).map_err(invalid_provider_order)
}

fn invalid_provider_order(error: tokedex_engine::EngineError) -> tokedex_core::errors::RouterError {
    match error {
        tokedex_engine::EngineError::Gateway(error) => crate::gateway::invalid(&error.message),
        other => other.into_router(),
    }
}

pub(crate) fn requested_fidelity<'a>(
    headers: impl IntoIterator<Item = (&'a String, &'a String)>,
    policy: Option<FidelityPolicy>,
) -> Result<Option<FidelityPolicy>, tokedex_core::errors::RouterError> {
    let mut policy = policy;
    for (_, value) in headers
        .into_iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("x-tokedex-fidelity-policy"))
    {
        let requested = match value.trim() {
            "" => continue,
            "strict" => FidelityPolicy::Strict,
            "best_effort" => FidelityPolicy::BestEffort,
            _ => {
                return Err(crate::gateway::invalid(
                    "x-tokedex-fidelity-policy must be strict or best_effort",
                ));
            }
        };
        if policy != Some(FidelityPolicy::Strict) {
            policy = Some(requested);
        }
    }
    Ok(policy)
}
