//! Amazon Bedrock's Converse host row: one request shape for every Bedrock
//! model at `/model/{model}/converse` and `/converse-stream`, signed with
//! SigV4 for the `bedrock` service on the same key pair and region slot as
//! InvokeModel, its stream framed as AWS event-stream messages.
//!
//! Rust's copy of TypeScript's provider-configuration `bedrock-hosts.ts` and
//! the `bedrock-converse` native block. A Converse deployment is served only
//! within this row: its reviewed origin template and region slot, its own
//! account and credential, the reviewed paths, SigV4 for `bedrock`, and a
//! valid reviewed wire record. Anything else is refused before a credential
//! is read, so a signed request never reaches a host the row doesn't name.
use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;
use tokedex_codecs::bedrock_converse::{BEDROCK_CONVERSE, ConverseWire};

pub(crate) const IMPLEMENTATION: &str = "amazon-bedrock.converse";
pub(crate) const CREDENTIAL: &str = "AWS_BEDROCK_SECRET_ACCESS_KEY";

/// A failed Converse body is classification evidence only: TypeScript reads at most 8 KiB of
/// it, for at most 250 ms, and keeps its preview only when that is the whole body.
pub(crate) const ERROR_BODY_BOUND: tokedex_core::transport::ErrorBodyBound =
    tokedex_core::transport::ErrorBodyBound {
        maximum_bytes: 8 * 1024,
        deadline: std::time::Duration::from_millis(250),
    };

pub(crate) fn auth_profile() -> Value {
    json!({
        "type": "aws-sigv4",
        "service": "bedrock",
        "accessKeyIdReference": "AWS_BEDROCK_ACCESS_KEY_ID",
        "sessionTokenReference": "AWS_BEDROCK_SESSION_TOKEN",
        "bearerTokenReference": "AWS_BEDROCK_API_KEY",
    })
}

pub(crate) fn row() -> Value {
    json!({
        "implementationId": IMPLEMENTATION,
        "providerId": "amazon-bedrock",
        "providerApiId": "amazon-bedrock-converse",
        "origin": "https://bedrock-runtime.{region}.amazonaws.com",
        "providerTenantId": "amazon-bedrock-default",
        "credential": CREDENTIAL,
        "slots": {"region": {"kind": "host-label", "pattern": "^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$"}},
        "slotResolverRefs": {"region": {"kind": "environment", "reference": "AWS_BEDROCK_REGION"}},
        "nativeTransport": {
            "basePath": "",
            "requestPath": "/model/{model}/converse",
            "streamPath": "/model/{model}/converse-stream",
        },
    })
}

fn serves_converse(deployment: &Value) -> bool {
    deployment["trustedImplementationId"] == IMPLEMENTATION
        || deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|operation| operation["providerDialectId"] == BEDROCK_CONVERSE)
}

fn support(value: &Value) -> Option<bool> {
    match value.as_str() {
        Some("accepted") => Some(true),
        Some("absent") => Some(false),
        _ => None,
    }
}

/// A deployment's reviewed Converse wire record, strictly read: the native
/// block names the Converse adapter and holds exactly the two wire facts.
pub(crate) fn wire(deployment: &Value) -> Result<ConverseWire, &'static str> {
    let native = &deployment["native"];
    if native["adapterId"] != IMPLEMENTATION {
        return Err("Bedrock Converse deployment has no reviewed Converse wire record");
    }
    let invalid = "Bedrock Converse deployment has an invalid Converse native block";
    let fields = native.as_object().ok_or(invalid)?;
    let record = native["converseWire"].as_object().ok_or(invalid)?;
    if fields.len() != 2 || record.len() != 2 {
        return Err(invalid);
    }
    Ok(ConverseWire {
        named_tool_choice: support(&record.get("namedToolChoice").cloned().unwrap_or_default())
            .ok_or(invalid)?,
        tool_result_status: support(&record.get("toolResultStatus").cloned().unwrap_or_default())
            .ok_or(invalid)?,
    })
}

/// The reviewed wire of a deployment served within the Converse row, given
/// each of its operations' resolved auth profile; or why it is refused.
pub(crate) fn route(deployment: &Value, profiles: &[&Value]) -> Result<ConverseWire, &'static str> {
    let row = row();
    if deployment["trustedImplementationId"] != IMPLEMENTATION {
        return Err("Bedrock Converse is served only by its reviewed implementation");
    }
    // A host row with its own template is its own pin: another origin or slot
    // grammar is outside the row, however it was reviewed.
    if deployment["providerApiOrigin"] != row["origin"]
        || deployment.get("slots") != Some(&row["slots"])
        || deployment.get("slotResolverRefs") != Some(&row["slotResolverRefs"])
    {
        return Err("Bedrock Converse deployment is outside its reviewed origin template");
    }
    if deployment["providerId"] != row["providerId"]
        || deployment["providerTenantId"] != row["providerTenantId"]
        || deployment["credentialResolverRef"]
            != json!({"kind": "environment", "reference": CREDENTIAL})
    {
        return Err("Bedrock Converse deployment is outside its reviewed account");
    }
    // The paths are the row's; a deployment may only restate them.
    if deployment.get("nativeTransport") != Some(&row["nativeTransport"]) {
        return Err("Bedrock Converse deployment has an unreviewed transport");
    }
    let profile = auth_profile();
    if deployment["operations"]
        .as_array()
        .is_none_or(|operations| {
            operations.is_empty()
                || operations
                    .iter()
                    .any(|operation| operation["providerDialectId"] != BEDROCK_CONVERSE)
        })
        || profiles.is_empty()
        || profiles.iter().any(|resolved| **resolved != profile)
    {
        return Err("Bedrock Converse deployment is not signed with SigV4 for bedrock");
    }
    wire(deployment)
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

/// The resolved auth profile of each of a deployment's operations.
pub(crate) fn profiles<'a>(facts: &'a Value, deployment: &'a Value) -> Vec<&'a Value> {
    deployment["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|operation| resolved_profile(facts, operation))
        .collect()
}

/// Refuses an installed deployment that serves Converse outside its row.
pub(crate) fn assert_converse_bindings(catalogue: &Catalogue) -> Result<(), &'static str> {
    let facts = catalogue.facts();
    for deployment in catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|deployment| serves_converse(deployment))
    {
        route(deployment, &profiles(facts, deployment))?;
    }
    Ok(())
}

/// A ConverseStream body as one SSE-shaped record per event, its data the
/// `{eventType: payload}` packet the stream decoder reads. An exception or
/// protocol error frame ends the stream with its classified error; a
/// malformed frame, or a body that ends inside one, with an invalid response.
pub(crate) fn sse(
    body: tokedex_core::transport::HttpBody,
    provider: String,
    model: String,
) -> impl futures::Stream<Item = Result<tokedex_core::sse::SseEvent, tokedex_core::errors::RouterError>>
{
    use futures::StreamExt as _;
    use tokedex_codecs::bedrock_converse::{malformed_stream, stream_event};
    async_stream::stream! {
        let mut body = body;
        let mut decoder =
            tokedex_core::provider_utils::aws_event_stream::AwsEventStreamDecoder::default();
        while let Some(chunk) = body.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let Ok(messages) = decoder.push(&chunk) else {
                yield Err(malformed_stream(&provider, &model));
                return;
            };
            for message in &messages {
                match stream_event(message, &provider, &model) {
                    Ok((kind, payload)) => {
                        yield Ok(tokedex_core::sse::SseEvent {
                            data: json!({ kind.clone(): payload }).to_string(),
                            event: Some(kind),
                        });
                    }
                    Err(error) => {
                        yield Err(error);
                        return;
                    }
                }
            }
        }
        if decoder.end().is_err() {
            yield Err(malformed_stream(&provider, &model));
        }
    }
}
