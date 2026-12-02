//! The `Provider` trait + request context.
//!
//! Port of `core/src/provider.ts`. TypeScript uses a `ProviderClient` object
//! with optional, capability-keyed strategy methods, plus a type-level
//! `defineProvider` that enforces "declared capability ⇒ method present" at the
//! definition site. Rust can't replicate that type-level linkage, so providers
//! implement a single dyn-compatible [`Provider`] trait (held as
//! `Arc<dyn Provider>`) whose method-bearing-capability methods have
//! default "not supported" impls (ARCHITECTURE §4/§6). The "declared-but-missing"
//! invariant moves to the runtime backstop in [`crate::router::create_router`].
//!
//! Because Rust can't introspect whether a trait method was overridden,
//! [`Provider::implements_method_capability`] is the explicit replacement for
//! the TS `typeof p.method === 'function'` check: a provider advertises which
//! method-bearing capabilities it actually supplies, and the backstop
//! cross-checks that against [`Provider::capabilities`]. (A future
//! `define_provider` builder will wire both from one declaration; the per-provider
//! contract test is the real guarantee, exactly as the TS ships.)

use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures::Stream;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::capabilities::{CapabilitySet, ProviderCapability};
use crate::errors::{ConfigurationErrorSubkind, RouterError};
use crate::types::{ChatDelta, ChatRequest, ChatResponse, Message, ReasoningEffort};

pub type FidelityAdmission = Arc<
    dyn Fn(
            crate::ir::FidelityDecision,
        ) -> futures::future::BoxFuture<
            'static,
            Result<Option<crate::ir::FidelityDecision>, RouterError>,
        > + Send
        + Sync,
>;
pub type FidelityObserver = Arc<dyn Fn(crate::ir::FidelityDecision) + Send + Sync>;

/// Per-request ambient context — the Rust analog of the TS
/// `{ signal, timeoutMs }`. Cancellation uses a [`CancellationToken`] (cleaner
/// than threading an `AbortSignal`); providers also pass it to the HTTP client
/// via `select`/`timeout`.
///
/// Provider factories install a shared `HttpTransport`; request context carries
/// cancellation and deadline policy independently of that transport.
#[derive(Clone, Default)]
pub struct RequestContext {
    /// Explicit caller namespace for provider prompt-cache affinity. No fallback is inferred.
    pub prompt_cache_scope: Option<String>,
    /// Fidelity policy for flat Chat projection; defaults to best effort.
    pub fidelity: Option<crate::ir::FidelityPolicy>,
    pub admit_fidelity: Option<FidelityAdmission>,
    pub on_fidelity_decision: Option<FidelityObserver>,
    /// Cooperative cancellation token for this request.
    pub cancel: CancellationToken,
    /// Optional overall timeout.
    pub timeout: Option<Duration>,
}

impl std::fmt::Debug for RequestContext {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RequestContext")
            .field("fidelity", &self.fidelity)
            .field("admit_fidelity", &self.admit_fidelity.is_some())
            .field("on_fidelity_decision", &self.on_fidelity_decision.is_some())
            .field("cancel", &self.cancel)
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl RequestContext {
    /// A fresh context with a new cancellation token and no timeout.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

/// The stream of deltas a provider (or the runner) yields — "delta-or-throw"
/// maps to `Result<ChatDelta, RouterError>` items; a stream error is a terminal
/// `Err`.
pub type ChatStream = Pin<Box<dyn Stream<Item = Result<ChatDelta, RouterError>> + Send>>;

/// A provider client. Dyn-compatible via `async-trait`; routes hold
/// `Arc<dyn Provider>`.
///
/// Only [`name`](Provider::name), [`capabilities`](Provider::capabilities) and
/// [`chat`](Provider::chat) are required. The method-bearing-capability methods
/// default to "not supported"; a provider that declares the matching capability
/// must override both the method **and**
/// [`implements_method_capability`](Provider::implements_method_capability).
#[async_trait]
pub trait Provider: Send + Sync {
    /// Canonical execution supplied by native provider packages.
    #[cfg(feature = "provider-http")]
    fn canonical_client(&self) -> Option<&crate::canonical_execution::CanonicalClient> {
        None
    }

    #[cfg(feature = "provider-http")]
    fn with_defaults(
        &self,
        request: crate::ir::CanonicalResponseRequest,
    ) -> Result<crate::ir::CanonicalResponseRequest, RouterError> {
        match self
            .canonical_client()
            .and_then(|client| client.with_defaults.as_ref())
        {
            Some(prepare) => {
                let value =
                    serde_json::to_value(&request).map_err(|_| RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: "invalid canonical request".into(),
                        source: None,
                    })?;
                let mut effective =
                    crate::ir::CanonicalResponseRequest::from_value(prepare(&value)?)?;
                if let Some(capability) =
                    crate::ir::native_request_preservation_capability(&request)
                {
                    crate::ir::carry_native_request_preservation(&mut effective, &capability);
                }
                Ok(effective)
            }
            None => Ok(request),
        }
    }

    #[cfg(feature = "provider-http")]
    fn provider_profile(
        &self,
        request: &crate::ir::CanonicalResponseRequest,
    ) -> Result<Value, RouterError> {
        let value = serde_json::to_value(request).map_err(|_| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "invalid canonical request".into(),
            source: None,
        })?;
        match self.canonical_client() {
            Some(client) => (client.profile)(&value),
            None => Ok(serde_json::json!({"id":self.name(),"capabilities":{}})),
        }
    }

    #[cfg(feature = "provider-http")]
    fn analyze_request(
        &self,
        request: &crate::ir::CanonicalResponseRequest,
    ) -> Result<crate::ir::FidelityReport, RouterError> {
        let effective = self.with_defaults(request.clone())?;
        let request = &effective;
        let profile = self.provider_profile(request)?;
        let mut report = None;
        if let Some(client) = self.canonical_client() {
            let value = serde_json::to_value(request).map_err(|_| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: "invalid request".into(),
                source: None,
            })?;
            if let Some(analyze) = &client.analyze {
                report = Some(analyze(&value)?);
            }
            let value = if client.document_fetch.is_some() {
                crate::documents::with_fetched_document_placeholders(&value)
            } else {
                value
            };
            if let Err(error) = (client.encode)(&value) {
                match error {
                    RouterError::FidelityError(error) => {
                        let report = report.get_or_insert_with(|| {
                            crate::ir::fidelity_report(
                                vec![],
                                request.fidelity.unwrap_or_default(),
                                vec![],
                            )
                        });
                        for issue in error.issues {
                            if !report.issues.contains(&issue) {
                                report.issues.push(issue);
                            }
                        }
                    }
                    error => return Err(error),
                }
            }
        }
        match report {
            Some(report) => Ok(crate::ir::fidelity_report(
                report.issues,
                report.policy,
                report.degradations,
            )),
            None => crate::canonical_execution::analyze_canonical_request(&profile, request),
        }
    }

    #[cfg(feature = "provider-http")]
    async fn count_input_tokens(
        &self,
        request: crate::ir::CanonicalResponseRequest,
        context: crate::canonical_execution::CanonicalRequestContext,
    ) -> Result<Option<u64>, RouterError> {
        match self.canonical_client() {
            Some(client) => {
                context
                    .authorize(client)
                    .count_input_tokens(request, context.request)
                    .await
            }
            None => Ok(None),
        }
    }

    #[cfg(feature = "provider-http")]
    async fn invoke(
        &self,
        request: crate::ir::CanonicalResponseRequest,
        context: crate::canonical_execution::CanonicalRequestContext,
    ) -> Result<crate::ir::ModelInvocationResult, RouterError> {
        let mut request = self.with_defaults(request)?;
        if request.fidelity.is_none() {
            request.fidelity = context.fidelity.as_ref().map(|decision| decision.policy);
        }
        let decision = match context.fidelity.clone() {
            Some(decision) => decision,
            None => crate::ir::fidelity_decision(
                &self.provider_profile(&request)?,
                self.analyze_request(&request)?,
                request.fidelity,
            )?,
        };
        let client = self
            .canonical_client()
            .ok_or_else(|| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::UnsupportedRequest,
                message: "provider does not implement canonical execution".into(),
                source: None,
            })?;
        let client = context.authorize(client);
        let mut result = client.respond(request, context.request).await?;
        let invocation_id = result
            .responses
            .first()
            .map(|response| response.id.clone())
            .unwrap_or_else(|| crate::ir::create_canonical_id("invocation"));
        result
            .invocation
            .get_or_insert_with(|| {
                crate::ir::JsonObject::from_iter([("id".into(), serde_json::json!(invocation_id))])
            })
            .insert(
                "fidelity".into(),
                serde_json::to_value(decision).expect("fidelity"),
            );
        Ok(result)
    }
    #[cfg(feature = "provider-http")]
    fn stream_events(
        &self,
        request: crate::ir::CanonicalResponseRequest,
        context: crate::canonical_execution::CanonicalRequestContext,
    ) -> crate::canonical_execution::ModelResponseStream {
        let mut request = match self.with_defaults(request) {
            Ok(request) => request,
            Err(error) => return Box::pin(futures::stream::once(async { Err(error) })),
        };
        request.stream = crate::ir::Presence::Value(true);
        if request.fidelity.is_none() {
            request.fidelity = context.fidelity.as_ref().map(|decision| decision.policy);
        }
        let decision = match context.fidelity.clone() {
            Some(decision) => Ok(decision),
            None => self.provider_profile(&request).and_then(|profile| {
                crate::ir::fidelity_decision(
                    &profile,
                    self.analyze_request(&request)?,
                    request.fidelity,
                )
            }),
        };
        match (self.canonical_client(), decision) {
            (Some(client), Ok(decision)) if client.model_decoder.is_some() => context
                .authorize(client)
                .stream_model(request, context.request, decision),
            (Some(client), Ok(decision)) => crate::canonical_execution::wrap_model_stream(
                context.authorize(client).stream(request, context.request),
                std::sync::Arc::new(std::sync::Mutex::new(Some(decision))),
            ),
            (_, Err(error)) => Box::pin(futures::stream::once(async { Err(error) })),
            _ => Box::pin(futures::stream::once(async {
                Err(RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::UnsupportedRequest,
                    message: "provider does not implement canonical streaming".into(),
                    source: None,
                })
            })),
        }
    }
    /// The provider's name (e.g. `"openai"`).
    fn name(&self) -> &str;

    /// The capability set this provider declares.
    fn capabilities(&self) -> &CapabilitySet;

    /// Non-streaming completion. The one mandatory call path.
    async fn chat(
        &self,
        req: ChatRequest,
        ctx: RequestContext,
    ) -> Result<ChatResponse, RouterError>;

    /// Report whether this provider actually implements a given method-bearing
    /// capability's method. Default: `false` for every capability (the blanket
    /// defaults below implement none). Providers override to advertise what they
    /// supply; [`crate::router::create_router`] cross-checks this against
    /// [`capabilities`](Provider::capabilities). Declarative-only capabilities
    /// are never queried here.
    fn implements_method_capability(&self, _cap: ProviderCapability) -> bool {
        false
    }

    /// Streaming completion (capability `streaming`). Default yields a single
    /// terminal error — providers that declare `streaming` must override.
    fn stream(&self, _req: ChatRequest, _ctx: RequestContext) -> ChatStream {
        let name = self.name().to_string();
        Box::pin(async_stream::stream! {
            yield Err(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
                message: format!("provider '{name}' does not implement streaming"),
                source: None,
            });
        })
    }

    /// Inject provider cache breakpoints (capability `cacheControlHints`).
    /// Default: identity.
    fn apply_cache_breakpoints(&self, req: ChatRequest) -> ChatRequest {
        req
    }

    /// Attempt to recover from a context-overflow error by returning a trimmed
    /// request (capability `contextRecovery`). Default: `None`.
    async fn recover_from_context_overflow(
        &self,
        _error: &RouterError,
        _req: &ChatRequest,
    ) -> Option<ChatRequest> {
        None
    }

    /// Locally estimate input tokens (capability `tokenEstimation`). Default: `None`.
    fn estimate_input_tokens(&self, _messages: &[Message]) -> Option<usize> {
        None
    }

    /// Map the canonical reasoning-effort knob to a provider value (capability
    /// `reasoningEffortMap`). Default: `None`.
    fn map_reasoning_effort(&self, _effort: ReasoningEffort) -> Option<Value> {
        None
    }

    /// Repair empty-content messages (capability `emptyContentPatching`).
    /// Default: identity.
    fn patch_empty_content(&self, messages: Vec<Message>) -> Vec<Message> {
        messages
    }

    /// Release any held resources. Default: no-op.
    async fn close(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::ProviderCapability;
    use futures::StreamExt;

    struct BareProvider {
        caps: CapabilitySet,
    }

    #[async_trait]
    impl Provider for BareProvider {
        fn name(&self) -> &str {
            "bare"
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        async fn chat(
            &self,
            _req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("not exercised")
        }
    }

    #[test]
    fn defaults_report_no_method_capabilities() {
        let p = BareProvider {
            caps: CapabilitySet::new(),
        };
        for cap in [
            ProviderCapability::Streaming,
            ProviderCapability::CacheControlHints,
            ProviderCapability::ContextRecovery,
            ProviderCapability::TokenEstimation,
            ProviderCapability::EmptyContentPatching,
            ProviderCapability::ReasoningEffortMap,
        ] {
            assert!(!p.implements_method_capability(cap));
        }
        assert!(p.estimate_input_tokens(&[]).is_none());
        assert!(p.map_reasoning_effort(ReasoningEffort::Low).is_none());
    }

    #[tokio::test]
    async fn default_stream_yields_a_single_provider_author_bug_error() {
        let p = BareProvider {
            caps: CapabilitySet::new(),
        };
        let mut s = p.stream(
            ChatRequest::builder().model("m").messages(vec![]).build(),
            RequestContext::new(),
        );
        let first = s.next().await.expect("one item");
        match first {
            Err(RouterError::Configuration {
                subkind, message, ..
            }) => {
                assert_eq!(subkind, ConfigurationErrorSubkind::ProviderAuthorBug);
                assert!(message.contains("streaming"));
            }
            other => panic!("expected a terminal Configuration error, got {other:?}"),
        }
        assert!(
            s.next().await.is_none(),
            "stream should terminate after the error"
        );
    }
}
