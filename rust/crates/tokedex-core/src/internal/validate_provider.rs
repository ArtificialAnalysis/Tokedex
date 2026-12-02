//! Capability backstop — port of `core/src/internal/validate-provider.ts`.
//!
//! Runtime safety net for providers that declare a method-bearing capability but
//! don't actually supply its method. In TS this is `typeof p.method === 'function'`;
//! Rust can't introspect trait-method overrides, so it cross-checks the
//! provider's self-reported [`Provider::implements_method_capability`] against
//! its [`Provider::capabilities`] (see `provider.rs` for the rationale).
//! Declarative-only capabilities have no method and are skipped.

use crate::capabilities::ProviderCapability;
use crate::errors::{ConfigurationErrorSubkind, RouterError};
use crate::provider::Provider;

/// The wire capability name + the strategy method name a method-bearing
/// capability requires (the TS `METHOD_CHECKS` table). Method names use the TS
/// spelling so error messages read identically (e.g. `"applyCacheBreakpoints"`).
fn method_check(cap: ProviderCapability) -> Option<(&'static str, &'static str)> {
    match cap {
        ProviderCapability::Streaming => Some(("streaming", "stream")),
        ProviderCapability::CacheControlHints => {
            Some(("cacheControlHints", "applyCacheBreakpoints"))
        }
        ProviderCapability::ContextRecovery => {
            Some(("contextRecovery", "recoverFromContextOverflow"))
        }
        ProviderCapability::TokenEstimation => Some(("tokenEstimation", "estimateInputTokens")),
        ProviderCapability::EmptyContentPatching => {
            Some(("emptyContentPatching", "patchEmptyContent"))
        }
        ProviderCapability::ReasoningEffortMap => {
            Some(("reasoningEffortMap", "mapReasoningEffort"))
        }
        _ => None,
    }
}

/// Assert that every method-bearing capability the provider declares is actually
/// implemented. Returns a [`RouterError::Configuration`] (`InvalidConfig`) for
/// the first violation, mirroring the TS message exactly:
/// `Provider "<name>" declares capability "<cap>" but is missing method "<method>"`.
pub fn validate_provider_capabilities(provider: &dyn Provider) -> Result<(), RouterError> {
    for cap in provider.capabilities() {
        let Some((cap_name, method_name)) = method_check(*cap) else {
            continue; // declarative-only — nothing to check
        };
        if provider.implements_method_capability(*cap) {
            continue;
        }
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!(
                "Provider \"{}\" declares capability \"{cap_name}\" but is missing method \"{method_name}\"",
                provider.name()
            ),
            source: None,
        });
    }
    Ok(())
}
