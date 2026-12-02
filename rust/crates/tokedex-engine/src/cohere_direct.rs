//! Cohere's reviewed v2 Chat binding.
//!
//! Rust's copy of TypeScript's trusted `cohere.direct` binding
//! (`provider-runtime-assets/src/trusted-adapters.ts`). No catalogue row names
//! Cohere yet, and delivered provider facts carry its bearer profile and
//! reserved key but no binding, so the binding is reviewed here. A deployment
//! on Cohere is served only when it restates it exactly, and is refused when
//! the catalogue is validated and again before any credential read.

use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;

pub(crate) const IMPLEMENTATION_ID: &str = "cohere.direct";
pub(crate) const AUTH_PROFILE_ID: &str = "cohere.bearer";
/// The client appends this to the reviewed origin, buffered and streamed.
pub(crate) const CHAT_PATH: &str = "/v2/chat";
const PROVIDER: &str = "cohere";
const ORIGIN: &str = "https://api.cohere.com";
const TENANT: &str = "cohere-default";
const CREDENTIAL: &str = "COHERE_API_KEY";

pub(crate) fn binding() -> Value {
    json!({
        "providerId": PROVIDER,
        "trustedImplementationId": IMPLEMENTATION_ID,
        "origin": ORIGIN,
        "providerTenantId": TENANT,
        "credential": CREDENTIAL,
    })
}

fn bearer() -> Value {
    json!({"type": "bearer", "header": "authorization"})
}

/// A deployment that names Cohere, its implementation or its dialect.
pub(crate) fn is_cohere(deployment: &Value) -> bool {
    deployment["providerId"] == PROVIDER
        || deployment["trustedImplementationId"] == IMPLEMENTATION_ID
        || deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|operation| operation["providerDialectId"] == tokedex_codecs::cohere::COHERE)
}

/// The deployment restates the reviewed binding, and `profiles` (each
/// operation's resolved auth profile) are Cohere's bearer.
pub(crate) fn within_binding(deployment: &Value, profiles: &[&Value]) -> bool {
    let operations = deployment["operations"].as_array();
    deployment["providerId"] == PROVIDER
        && deployment["trustedImplementationId"] == IMPLEMENTATION_ID
        && deployment["providerTenantId"] == TENANT
        && deployment["providerApiOrigin"] == ORIGIN
        && deployment["credentialResolverRef"]
            == json!({"kind": "environment", "reference": CREDENTIAL})
        && deployment.get("slots").is_none_or(Value::is_null)
        && deployment.get("nativeTransport").is_none_or(Value::is_null)
        && operations.is_some_and(|operations| {
            !operations.is_empty()
                && operations.iter().all(|operation| {
                    operation["providerDialectId"] == tokedex_codecs::cohere::COHERE
                        && operation["authProfileId"] == AUTH_PROFILE_ID
                })
        })
        && !profiles.is_empty()
        && profiles.iter().all(|profile| **profile == bearer())
}

/// An operation's resolved auth profile, as `CompiledEngine::auth_profile` resolves it.
fn resolved_profile<'a>(facts: &'a Value, operation: &'a Value) -> &'a Value {
    let identifier = operation["authProfileId"].as_str().unwrap_or("");
    operation
        .get("authProfile")
        .filter(|profile| !profile.is_null())
        .or_else(|| {
            crate::engine::derived_auth_profile(&facts["openAiCompatibleHosts"], identifier)
        })
        .unwrap_or_else(|| &facts["staticAuthProfiles"][identifier])
}

/// Refuses a Cohere deployment outside its reviewed binding, and any other
/// deployment that reads Cohere's key.
pub(crate) fn assert_cohere_bindings(catalogue: &Catalogue) -> Result<(), &'static str> {
    let facts = catalogue.facts();
    for deployment in catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if is_cohere(deployment) {
            let profiles: Vec<&Value> = deployment["operations"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|operation| resolved_profile(facts, operation))
                .collect();
            if !within_binding(deployment, &profiles) {
                return Err("compiled deployment is outside its reviewed Cohere binding");
            }
        } else if deployment["credentialResolverRef"]["reference"] == CREDENTIAL {
            return Err("compiled deployment reads a credential reserved to Cohere");
        }
    }
    Ok(())
}

/// Cohere's TypeScript client reads at most 8 KiB of a failed body, for at most 250 ms. Unlike
/// it, a cut-off preview is never kept: scrubbing recognizes only whole sent values.
pub(crate) const ERROR_BODY_BOUND: tokedex_core::transport::ErrorBodyBound =
    tokedex_core::transport::ErrorBodyBound {
        maximum_bytes: 8 * 1024,
        deadline: std::time::Duration::from_millis(250),
    };
