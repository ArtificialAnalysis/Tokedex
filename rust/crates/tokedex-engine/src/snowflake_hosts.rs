//! The reviewed Snowflake Cortex Chat row, and its credential reservation.
//!
//! Rust's copy of the TypeScript OpenAI-compatible `snowflake` row, held equal
//! to it by `conformance/vectors/snowflake/host-row.json`. A catalogue's
//! deployment naming the Snowflake implementation is checked against the row
//! itself, so a mistaken projection is refused too. Checked when the catalogue
//! is validated, before any credential is read.

use serde_json::{Value, json};
use std::sync::LazyLock;
use tokedex_catalogue::Catalogue;

pub(crate) const AUTH_PROFILE_ID: &str = "snowflake.snowflake-keypair-jwt";
pub(crate) const PATH_PREFIX: &str = "/v1";
const IMPLEMENTATION_ID: &str = "snowflake.openai-compatible";
const RESERVED: [&str; 2] = ["SNOWFLAKE_PRIVATE_KEY", "SNOWFLAKE_USER"];

/// The reviewed key-pair profile, resolved for its id whether or not delivered facts carry the row.
pub(crate) static AUTH_PROFILE: LazyLock<Value> = LazyLock::new(|| {
    json!({
        "type": "snowflake-keypair-jwt",
        "header": "authorization",
        "credentialFormat": "pkcs8-pem.v1",
        "userReference": "SNOWFLAKE_USER",
        "tokenLifetimeSeconds": 3600,
        "refreshSkewSeconds": 300,
    })
});

pub(crate) fn row() -> Value {
    json!({
        "implementationId": IMPLEMENTATION_ID,
        "providerId": "snowflake",
        "providerTenantId": "snowflake-default",
        "credential": RESERVED[0],
        "reservedCredentials": RESERVED,
        "origin": "https://{account}.snowflakecomputing.com/api/v2/cortex",
        "pathPrefix": PATH_PREFIX,
        "slots": {"account": {"kind": "host-label", "pattern": "^[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$"}},
        "slotResolverRefs": {"account": {"kind": "environment", "reference": "SNOWFLAKE_ACCOUNT"}},
        "providerDialectId": "openai.chat-completions",
        "maxTokensField": "max_completion_tokens",
        "authProfileId": AUTH_PROFILE_ID,
        "authProfile": AUTH_PROFILE.clone(),
    })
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

fn within_row(deployment: &Value, row: &Value, profiles: &[&Value]) -> bool {
    deployment["providerId"] == row["providerId"]
        && deployment["providerTenantId"] == row["providerTenantId"]
        && deployment["credentialResolverRef"]
            == json!({"kind": "environment", "reference": row["credential"]})
        && deployment["providerApiOrigin"] == row["origin"]
        && deployment.get("slots") == Some(&row["slots"])
        && deployment.get("slotResolverRefs") == Some(&row["slotResolverRefs"])
        && deployment.get("nativeTransport").is_none_or(Value::is_null)
        && deployment["operations"]
            .as_array()
            .is_some_and(|operations| {
                operations
                    .iter()
                    .all(|operation| operation["providerDialectId"] == row["providerDialectId"])
            })
        && profiles.iter().all(|resolved| **resolved == *AUTH_PROFILE)
}

fn reads_reserved(deployment: &Value, profiles: &[&Value]) -> bool {
    deployment["credentialResolverRef"]["reference"]
        .as_str()
        .is_some_and(|name| RESERVED.contains(&name))
        || profiles.iter().any(|profile| {
            let (required, optional) = crate::aws_sigv4::companion_references(profile);
            required
                .iter()
                .chain(&optional)
                .chain(&crate::snowflake_keypair::companion_references(profile))
                .any(|name| RESERVED.contains(&name.as_str()))
        })
}

fn slot_reserved(deployment: &Value) -> bool {
    deployment["slotResolverRefs"]
        .as_object()
        .into_iter()
        .flatten()
        .any(|(_, reference)| {
            reference["reference"]
                .as_str()
                .is_some_and(|name| RESERVED.contains(&name))
        })
}

/// Refuses a Snowflake deployment outside its reviewed row, any other deployment
/// that reads a reserved name, and any slot that names one.
pub(crate) fn assert_snowflake_bindings(catalogue: &Catalogue) -> Result<(), &'static str> {
    let row = row();
    let facts = catalogue.facts();
    for deployment in catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let profiles: Vec<&Value> = deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|operation| resolved_profile(facts, operation))
            .collect();
        if slot_reserved(deployment) {
            return Err("compiled deployment reads a name reserved to Snowflake as a slot");
        }
        if deployment["trustedImplementationId"] == IMPLEMENTATION_ID {
            if !within_row(deployment, &row, &profiles) {
                return Err("compiled deployment is outside its reviewed Snowflake row");
            }
        } else if reads_reserved(deployment, &profiles) {
            return Err("compiled deployment reads a credential reserved to Snowflake");
        }
    }
    Ok(())
}
