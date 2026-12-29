//! Keep native Messages search state out of public actions and citations.
//! An embedded engine can recover it from the public ID even with storage off.
use crate::{engine::CompiledEngine, routing::Target};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::OnceLock};
use tokedex_codecs::canonical::{SearchHandle, unsupported};
use tokedex_core::errors::RouterError;

const PREFIX: &str = "srvtoolu_tokedex_v1_";

pub(super) fn refused() -> RouterError {
    unsupported(
        "$.input",
        "signed web search history requires the issuing deployment and the same tools",
    )
}

// Process-local custody, as in the embedded TypeScript engine. An owner
// may use several routers in the same process with the same tenant.
fn key() -> Result<&'static LessSafeKey, RouterError> {
    static KEY: OnceLock<Option<LessSafeKey>> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut material = zeroize::Zeroizing::new([0; 32]);
        SystemRandom::new().fill(material.as_mut()).ok()?;
        Some(LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, material.as_ref()).ok()?,
        ))
    })
    .as_ref()
    .ok_or_else(refused)
}

fn binding(scope: &Value, item: &Value) -> Aad<Vec<u8>> {
    let mut data = json!([scope, item["status"], item["action"]]);
    data.sort_all_objects();
    Aad::from(data.to_string().into_bytes())
}

fn protect(
    scope: &Value,
    item: &Value,
    call: &Value,
    result: &Value,
) -> Result<String, RouterError> {
    let mut nonce = [0; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| refused())?;
    let mut bytes = json!({"call":call,"result":result})
        .to_string()
        .into_bytes();
    key()?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            binding(scope, item),
            &mut bytes,
        )
        .map_err(|_| refused())?;
    Ok(format!(
        "{PREFIX}{}",
        URL_SAFE_NO_PAD.encode([nonce.as_slice(), &bytes].concat())
    ))
}

fn open(scope: &Value, item: &Value, id: &str) -> Result<Value, RouterError> {
    let mut bytes = URL_SAFE_NO_PAD
        .decode(id.strip_prefix(PREFIX).ok_or_else(refused)?)
        .map_err(|_| refused())?;
    let (iv, encrypted) = bytes.split_at_mut_checked(NONCE_LEN).ok_or_else(refused)?;
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| refused())?;
    let plain = key()?
        .open_in_place(nonce, binding(scope, item), encrypted)
        .map_err(|_| refused())?;
    serde_json::from_slice(plain).map_err(|_| refused())
}

fn scope(engine: &CompiledEngine, target: &Target, request: &Value) -> Value {
    json!([
        engine.tenant_id(),
        engine.inner.owner,
        target.deployment["deploymentId"],
        request["tools"]
    ])
}

pub(super) fn handle(
    engine: &CompiledEngine,
    target: &Target,
    request: &Value,
    dialect: &str,
) -> Option<SearchHandle> {
    if dialect != "anthropic.messages"
        || !request["tools"].as_array()?.iter().any(|t| {
            matches!(
                t["type"].as_str(),
                Some("web_search" | "web_search_preview")
            )
        })
    {
        return None;
    }
    let scope = scope(engine, target, request);
    Some(Box::new(move |item, call, result| {
        protect(&scope, item, call, result)
    }))
}

fn signed(items: &[Value]) -> bool {
    items.iter().any(|call| {
        call["type"] == "web_search_call"
            && items.iter().any(|item| {
                item["assistantMessageId"] == call["assistantMessageId"]
                    && item["type"] == "reasoning"
                    && matches!(
                        item["providerState"][0]["type"].as_str(),
                        Some(
                            "anthropic.thinking"
                                | "minimax.thinking"
                                | "anthropic.redacted_thinking"
                        )
                    )
            })
    })
}

pub(super) fn raw_signed(request: &Value) -> bool {
    request["input"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["type"] == "web_search_call"
                && item["id"]
                    .as_str()
                    .is_some_and(|id| !id.starts_with(PREFIX))
        }) && signed(items)
    })
}

pub(super) fn restore(
    engine: &CompiledEngine,
    target: &Target,
    request: &mut Value,
    dialect: &Value,
) -> Result<bool, RouterError> {
    if !request["input"]
        .as_array()
        .is_some_and(|items| signed(items))
    {
        return Ok(false);
    }
    if dialect != "anthropic.messages" {
        return Err(refused());
    }
    let scope = scope(engine, target, request);
    let mut ids = HashSet::new();
    for item in request["input"].as_array_mut().unwrap() {
        if item["type"] == "web_search_call" {
            let id = item["id"].as_str().ok_or_else(refused)?;
            if !ids.insert(id.to_owned()) {
                return Err(refused());
            }
            if !id.starts_with(PREFIX) {
                let result = &item["extensions"]["anthropic.messages"]["result"]["content"];
                if target.group["clientDialectId"] != "anthropic.messages"
                    || result.is_null()
                    || result.as_array().is_some_and(|rows| {
                        rows.iter()
                            .any(|row| row["encrypted_content"].as_str().is_none_or(str::is_empty))
                    })
                {
                    return Err(refused());
                }
                continue;
            }
            let pair = open(&scope, item, id)?;
            item["id"] = pair["call"]["id"].clone();
            item["extensions"] = json!({"anthropic.messages":pair});
        } else if item["type"] == "message" && item["role"] == "assistant" {
            // Public URL citations have no private Messages citation index.
            // Do not append links to the signed assistant text.
            for part in item["content"].as_array_mut().into_iter().flatten() {
                if let Some(annotations) = part.get_mut("annotations").and_then(Value::as_array_mut)
                {
                    annotations.retain(|a| a["type"] != "url_citation");
                }
            }
        }
    }
    Ok(true)
}
