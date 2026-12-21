//! The three reviewed Vertex AI host rows, and their credential reservation.
//!
//! Rust's copy of TypeScript's provider-configuration `vertex-hosts.ts`, held
//! equal to it by `conformance/vectors/vertex/host-rows.json`. A catalogue's
//! deployment naming a Vertex implementation is checked against the row
//! itself, not just against the installed deployment, so a mistaken
//! projection is refused too. Checked when the catalogue is validated, before
//! any credential is read.

use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;

pub(crate) const REGIONAL_ORIGIN: &str =
    "https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}";
pub(crate) const GLOBAL_ORIGIN: &str =
    "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global";
pub(crate) const SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";
pub(crate) const RESERVED_CREDENTIAL: &str = "VERTEX_SERVICE_ACCOUNT_JSON";
/// The profile id the shared vector names; admission compares the resolved profile, not its id.
#[cfg(test)]
pub(crate) const AUTH_PROFILE_ID: &str = "vertex.service-account";

pub(crate) fn auth_profile() -> Value {
    json!({
        "type": "oauth2-jwt-bearer",
        "header": "authorization",
        "credentialFormat": "service-account-json.v1",
        "tokenEndpoint": "https://oauth2.googleapis.com/token",
        "scope": SCOPE,
        "assertionLifetimeSeconds": 3600,
        "refreshSkewSeconds": 300,
        "exchangeTimeoutSeconds": 30,
    })
}

pub(crate) fn rows() -> Vec<Value> {
    let project = json!({"kind": "path-segment", "pattern": "^[a-z][a-z0-9-]{4,28}[a-z0-9]$"});
    let location = json!({"kind": "host-label", "pattern": "^[a-z]+-[a-z]+[0-9]+$"});
    let account = |implementation: &str, dialect: &str, transport: Value| {
        json!({
            "providerId": "vertex",
            "providerTenantId": "vertex-default",
            "credential": RESERVED_CREDENTIAL,
            "slotResolverRefs": {
                "location": {"kind": "environment", "reference": "VERTEX_LOCATION"},
                "project": {"kind": "environment", "reference": "VERTEX_PROJECT"},
            },
            "templates": [
                {
                    "origin": REGIONAL_ORIGIN,
                    "slots": {"location": location, "project": project},
                },
                {
                    "origin": GLOBAL_ORIGIN,
                    "slots": {"project": project},
                },
            ],
            "implementationId": implementation,
            "providerDialectId": dialect,
            "nativeTransport": transport,
        })
    };
    vec![
        account(
            "google.vertex",
            "google.generate-content",
            json!({
                "basePath": "",
                "requestPath": "/publishers/google/models/{model}:generateContent",
                "streamPath": "/publishers/google/models/{model}:streamGenerateContent?alt=sse",
            }),
        ),
        account(
            "anthropic.vertex",
            "anthropic.messages",
            json!({
                "basePath": "",
                "requestPath": "/publishers/anthropic/models/{model}:rawPredict",
                "streamPath": "/publishers/anthropic/models/{model}:streamRawPredict",
                "messagesEnvelope": {"model": "path", "anthropicVersion": "vertex-2023-10-16"},
            }),
        ),
        // Partner models on Vertex's OpenAI endpoint: the model in the body, one path.
        account(
            CHAT_IMPLEMENTATION,
            "openai.chat-completions",
            json!({
                "basePath": "",
                "requestPath": "/endpoints/openapi/chat/completions",
            }),
        ),
    ]
}

/// Vertex's Chat row, served through the reviewed OpenAI-compatible Chat lane
/// as TypeScript's trusted adapters install it.
pub(crate) const CHAT_IMPLEMENTATION: &str = "openai-compatible.vertex";

// Provider dialects whose Groups may serve members from more than one
// continuation domain. Gemini on Google AI Studio and on Vertex sign with the
// same state type but refuse each other's signatures, each with a 400 the
// Google classifier marks `signed_state_rejected`. OpenAI and Azure OpenAI
// encrypt Responses reasoning under different keys and refuse each other's
// items with a 400 `invalid_encrypted_content`, which the Responses classifier
// marks the same way. The engine retries such a refusal on another member, so
// the conversation reaches the host that signed it. A dialect whose refusal no
// classifier marks stays single-domain.
const MULTI_DOMAIN_DIALECTS: [&str; 2] = ["google.generate-content", "openai.responses"];

/// Whether a Group on this provider dialect may serve members from more than one continuation domain.
pub(crate) fn mixes_continuation_domains(provider_dialect: &str) -> bool {
    MULTI_DOMAIN_DIALECTS.contains(&provider_dialect)
}

/// Whether a Group's members span continuation domains (Gemini on Google AI
/// Studio beside Vertex). Each host refuses the other's signature, and such a
/// Group retries that refusal on another member. Every compiled member counts,
/// not only those a request's routing kept.
pub(crate) fn members_span_continuation_domains(catalogue: &Catalogue, group: &Value) -> bool {
    let Ok(operation) = crate::catalogue::single_wire_operation(group) else {
        return false;
    };
    if !operation["providerDialectId"]
        .as_str()
        .is_some_and(mixes_continuation_domains)
    {
        return false;
    }
    let compiled = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|compiled| compiled["groupId"] == group["groupId"])
        .unwrap_or(group);
    let domains: std::collections::BTreeSet<Option<&str>> = compiled["deploymentIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| catalogue.deployment(id.as_str()?))
        .map(|deployment| {
            deployment["operations"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|member| member["operationId"] == operation["operationId"])
                .and_then(|member| member["continuationDomainId"].as_str())
        })
        .collect();
    domains.len() > 1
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
    let Some(template) = row["templates"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|template| {
            template["origin"] == deployment["providerApiOrigin"]
                && deployment.get("slots") == Some(&template["slots"])
        })
    else {
        return false;
    };
    let expected_refs: serde_json::Map<String, Value> = template["slots"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, _)| (name.clone(), row["slotResolverRefs"][name].clone()))
        .collect();
    let profile = auth_profile();
    deployment["providerId"] == row["providerId"]
        && deployment["providerTenantId"] == row["providerTenantId"]
        && deployment["credentialResolverRef"]
            == json!({"kind": "environment", "reference": row["credential"]})
        && deployment.get("slotResolverRefs") == Some(&Value::Object(expected_refs))
        && deployment.get("nativeTransport") == Some(&row["nativeTransport"])
        && deployment["operations"]
            .as_array()
            .is_some_and(|operations| {
                operations
                    .iter()
                    .all(|operation| operation["providerDialectId"] == row["providerDialectId"])
            })
        && profiles.iter().all(|resolved| **resolved == profile)
}

fn names_reserved(deployment: &Value, profiles: &[&Value]) -> bool {
    deployment["credentialResolverRef"]["reference"] == RESERVED_CREDENTIAL
        || profiles.iter().any(|profile| {
            let (required, optional) = crate::aws_sigv4::companion_references(profile);
            required
                .iter()
                .chain(&optional)
                .any(|name| name == RESERVED_CREDENTIAL)
        })
        || deployment["slotResolverRefs"]
            .as_object()
            .into_iter()
            .flatten()
            .any(|(_, reference)| reference["reference"] == RESERVED_CREDENTIAL)
}

/// Whether a Vertex deployment keeps its installed row's reviewed account:
/// its ProviderTenant, credential and slot references. Other rows may choose
/// their own account for an installed template; a Vertex row may not.
pub(crate) fn vertex_account_unchanged(installed: &Value, deployment: &Value) -> bool {
    !rows()
        .iter()
        .any(|row| row["implementationId"] == deployment["trustedImplementationId"])
        || [
            "providerTenantId",
            "credentialResolverRef",
            "slotResolverRefs",
        ]
        .iter()
        .all(|key| installed.get(key) == deployment.get(key))
}

/// Refuses a Vertex deployment outside its reviewed row, and any other
/// deployment that names the reserved key as its credential, a companion or a slot.
pub(crate) fn assert_vertex_bindings(catalogue: &Catalogue) -> Result<(), &'static str> {
    let rows = rows();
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
        match rows
            .iter()
            .find(|row| row["implementationId"] == deployment["trustedImplementationId"])
        {
            Some(row) if !within_row(deployment, row, &profiles) => {
                return Err("compiled deployment is outside its reviewed Vertex row");
            }
            None if names_reserved(deployment, &profiles) => {
                return Err("compiled deployment reads a credential reserved to Vertex");
            }
            _ => {}
        }
    }
    Ok(())
}
