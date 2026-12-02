//! Router configuration + `create_router`.
//!
//! Port of `core/src/router.ts`. [`TokedexRouter`] is plain readonly config — no
//! class, no state — so it is `Clone + Send + Sync` and can be shipped across
//! task boundaries. [`create_router`] validates ≥1 route and runs the capability
//! backstop (`internal::validate_provider`) per route, then folds the optional
//! hook/sink/observer lists and retry policy into the immutable router.

use std::sync::Arc;

use crate::errors::RouterError;
use crate::hooks::Hook;
use crate::internal::validate_provider::validate_provider_capabilities;
use crate::observers::Observer;
use crate::provider::Provider;
use crate::retry::RetryPolicy;
use crate::sinks::Sink;

/// A route: a provider client + the model alias to use + optional tags. Mirrors
/// the TS `Route` (`provider` is a live [`Provider`], not a string identity).
#[derive(Clone)]
pub struct Route {
    /// Stable caller-owned deployment identity for continuation affinity.
    pub deployment_id: Option<String>,
    /// The provider client handling this route.
    pub provider: Arc<dyn Provider>,
    /// The model id to use on this route.
    pub model: String,
    /// Route-level tags propagated to hooks/observers/sinks.
    pub tags: Option<Vec<String>>,
}

impl std::fmt::Debug for Route {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Route")
            .field("provider", &self.provider.name())
            .field("model", &self.model)
            .field("deployment_id", &self.deployment_id)
            .field("tags", &self.tags)
            .finish()
    }
}

/// Input to [`create_router`]. Optional lanes default to empty.
#[derive(Default)]
pub struct RouterConfig {
    /// The routes to try, in order. Must be non-empty.
    pub routes: Vec<Route>,
    /// Lifecycle hooks (transforming + short-circuiting), run in order.
    pub hooks: Vec<Arc<dyn Hook>>,
    /// Privacy-bounded observability sinks.
    pub sinks: Vec<Arc<dyn Sink>>,
    /// In-process lifecycle observers.
    pub observers: Vec<Arc<dyn Observer>>,
    /// Retry policy override; `None` uses [`RetryPolicy::DEFAULT`].
    pub retries: Option<RetryPolicy>,
}

/// The immutable router. Plain readonly config — `Clone + Send + Sync`; serialize
/// it conceptually, ship it across worker boundaries. Mirrors the TS `TokedexRouter`.
#[derive(Clone)]
pub struct TokedexRouter {
    /// The routes, in order.
    pub routes: Vec<Route>,
    /// Lifecycle hooks.
    pub hooks: Vec<Arc<dyn Hook>>,
    /// Observability sinks.
    pub sinks: Vec<Arc<dyn Sink>>,
    /// Lifecycle observers.
    pub observers: Vec<Arc<dyn Observer>>,
    /// The effective retry policy.
    pub retries: RetryPolicy,
}

impl std::fmt::Debug for TokedexRouter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokedexRouter")
            .field("routes", &self.routes)
            .field("hooks", &self.hooks.len())
            .field("sinks", &self.sinks.len())
            .field("observers", &self.observers.len())
            .field("retries", &self.retries)
            .finish()
    }
}

/// Validate config and build the immutable router. Port of `createRouter`.
///
/// # Errors
/// Returns [`RouterError::Configuration`] (`InvalidConfig`) if `routes` is empty,
/// or if any route's provider declares a method-bearing capability it doesn't
/// implement (the capability backstop).
pub fn create_router(config: RouterConfig) -> Result<TokedexRouter, RouterError> {
    if config.routes.is_empty() {
        return Err(RouterError::Configuration {
            subkind: crate::errors::ConfigurationErrorSubkind::InvalidConfig,
            message: "createRouter: routes must contain at least one Route".to_string(),
            source: None,
        });
    }
    let mut deployment_ids = std::collections::BTreeSet::new();
    for route in &config.routes {
        if let Some(id) = &route.deployment_id {
            if id.trim().is_empty() {
                return Err(RouterError::Configuration {
                    subkind: crate::errors::ConfigurationErrorSubkind::InvalidConfig,
                    message: "createRouter: route deploymentId must be non-empty when provided"
                        .into(),
                    source: None,
                });
            }
            if !deployment_ids.insert(id) {
                return Err(RouterError::Configuration {
                    subkind: crate::errors::ConfigurationErrorSubkind::InvalidConfig,
                    message: format!("createRouter: duplicate route deploymentId \"{id}\""),
                    source: None,
                });
            }
        }
        validate_provider_capabilities(route.provider.as_ref())?;
    }
    Ok(TokedexRouter {
        routes: config.routes,
        hooks: config.hooks,
        sinks: config.sinks,
        observers: config.observers,
        retries: config.retries.unwrap_or(RetryPolicy::DEFAULT),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::{CapabilitySet, ProviderCapability};
    use crate::errors::{ConfigurationErrorSubkind, RouterError};
    use crate::provider::{Provider, RequestContext};
    use crate::types::{ChatRequest, ChatResponse};
    use async_trait::async_trait;

    /// A mock provider whose declared capability set and "implemented method"
    /// set are configured independently — letting us model both honest providers
    /// and ones that lie about their capabilities (the backstop target).
    struct MockProvider {
        name: String,
        caps: CapabilitySet,
        implemented: CapabilitySet,
    }

    impl MockProvider {
        fn arc(
            name: &str,
            caps: &[ProviderCapability],
            implemented: &[ProviderCapability],
        ) -> Arc<dyn Provider> {
            Arc::new(MockProvider {
                name: name.to_string(),
                caps: caps.iter().copied().collect(),
                implemented: implemented.iter().copied().collect(),
            })
        }
    }

    #[async_trait]
    impl Provider for MockProvider {
        fn name(&self) -> &str {
            &self.name
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
            self.implemented.contains(&cap)
        }
        async fn chat(
            &self,
            _req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("test-only chat — never called")
        }
    }

    fn route(provider: Arc<dyn Provider>, model: &str) -> Route {
        Route {
            deployment_id: None,
            provider,
            model: model.to_string(),
            tags: None,
        }
    }

    // Port of router.test.ts: accepts a provider that declares a capability AND
    // implements its method.
    // Port of router.test.ts: rejects a provider that declares a capability but
    // is missing its method — error mentions the cap, the method, and the name.
    #[test]
    fn rejects_provider_missing_declared_method() {
        let provider = MockProvider::arc("broken", &[ProviderCapability::Streaming], &[]);
        let err = create_router(RouterConfig {
            routes: vec![route(provider, "m")],
            ..Default::default()
        })
        .expect_err("should fail the backstop");
        match &err {
            RouterError::Configuration {
                subkind, message, ..
            } => {
                assert_eq!(*subkind, ConfigurationErrorSubkind::InvalidConfig);
                assert!(message.contains("streaming"), "msg: {message}");
                assert!(message.contains("stream"), "msg: {message}");
                assert!(message.contains("broken"), "msg: {message}");
            }
            other => panic!("expected Configuration error, got {other:?}"),
        }
    }

    // Declarative-only capabilities have no method to validate.
    // Validates every route, not just the first.
    #[test]
    fn validates_every_route() {
        let good = MockProvider::arc("good", &[ProviderCapability::ToolCalling], &[]);
        let bad = MockProvider::arc("bad", &[ProviderCapability::CacheControlHints], &[]);
        let err = create_router(RouterConfig {
            routes: vec![route(good, "m1"), route(bad, "m2")],
            ..Default::default()
        })
        .expect_err("the second route must be validated");
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
    }

    // Empty routes is rejected with ConfigurationError(InvalidConfig).
    #[test]
    fn rejects_empty_routes() {
        let err = create_router(RouterConfig::default()).expect_err("empty routes must fail");
        match err {
            RouterError::Configuration {
                subkind, message, ..
            } => {
                assert_eq!(subkind, ConfigurationErrorSubkind::InvalidConfig);
                assert!(message.contains("at least one Route"));
            }
            other => panic!("expected Configuration error, got {other:?}"),
        }
    }

    // TokedexRouter is Clone + Send + Sync (shippable across task boundaries).
}
