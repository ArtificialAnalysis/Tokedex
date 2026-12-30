//! Bounded continuation storage, reservations, and committed turn state.
use crate::catalogue::deployment_operation;
use crate::config::{Clock, CustomModel};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind, config, gateway};
use crate::preparation::Prepared;
use crate::routing::Target;
use async_trait::async_trait;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokedex_codecs::canonical::{chat_reasoning_replay, xai_reasoning_origin};
use tokedex_core::continuation::{
    ContinuationLookupKey, ContinuationNativeWitness, ContinuationReason,
    ContinuationToolCallReplay, ProviderContinuationLease, ProviderContinuationTarget,
};
use tokedex_core::ir::CanonicalResponse;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;

pub const DEFAULT_CONTINUATION_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Maximum encoded size of one stored response continuation.
pub const MAX_RESPONSE_CONTINUATION_RECORD_BYTES: usize = 1_500_000;
/// A response continuation could not be safely retained.
#[derive(Debug, thiserror::Error)]
pub enum ContinuationStoreError {
    /// Input alone exceeds the record bound, before any provider dispatch.
    #[error("Response continuation is too large.")]
    InputTooLarge,
    /// The completed record exceeds the shared per-record byte bound.
    #[error("Response continuation is too large.")]
    TooLarge,
    /// The store cannot retain this record within its aggregate limits.
    #[error("Response continuation store capacity is exhausted.")]
    Capacity,
    /// The backing store failed; its source is retained but never printed publicly.
    #[error("response continuation storage is unavailable")]
    Unavailable(#[source] tokedex_core::errors::BoxError),
}
impl ContinuationStoreError {
    /// The shared SDK classification for this storage failure.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::InputTooLarge => "ResponseContinuationInputTooLargeError",
            Self::TooLarge => "ResponseContinuationBoundsError",
            Self::Capacity => "ResponseContinuationCapacityError",
            Self::Unavailable(_) => "ServiceUnavailable",
        }
    }
}

/// The compiled routing authority attached to a stored public Responses turn.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredContinuationAuthority {
    pub tenant_id: String,
    pub configuration_revision: String,
    pub group_id: String,
    pub serving_group_id: String,
    pub model_group_id: Option<String>,
    pub continuation_domain_id: String,
    pub created_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredResponse {
    pub owner_key: String,
    pub model: String,
    pub deployment_id: String,
    pub history: Vec<Value>,
    pub response: Value,
    pub expires_at: u64,
    pub authority_digest: String,
    pub account_digest: String,
    pub continuation_policy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled_authority: Option<StoredContinuationAuthority>,
}

/// Atomic reservations prevent two concurrent branches consuming one stored turn.
#[async_trait]
pub trait ResponseContinuationStore: Send + Sync {
    async fn get(&self, id: &str, now: u64) -> Option<StoredResponse>;
    async fn reserve(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool;
    /// Reserve a new immutable tool turn before dispatch. Stores should account for its maximum size.
    async fn reserve_new(
        &self,
        id: &str,
        token: &str,
        owner: &str,
        expires_at: u64,
        now: u64,
    ) -> bool {
        let _ = owner;
        self.get(id, now).await.is_none() && self.reserve(id, token, expires_at, now).await
    }
    /// Extend only the unexpired reservation owned by this exact token.
    async fn renew(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool;
    async fn release(&self, id: &str, token: &str);
    /// Commit a stored turn or return a failure; success requires retaining the turn.
    /// Later expiry or bounded-store eviction may remove an admitted turn.
    async fn put(
        &self,
        id: &str,
        response: StoredResponse,
        now: u64,
    ) -> Result<(), ContinuationStoreError>;
}
/// How much of a process's memory stored turns may hold before the oldest go.
#[derive(Clone, Copy)]
pub(super) struct StoreLimits {
    pub(super) records: usize,
    pub(super) records_per_owner: usize,
    pub(super) bytes: usize,
    pub(super) bytes_per_owner: usize,
}
impl Default for StoreLimits {
    fn default() -> Self {
        Self {
            records: 65_536,
            records_per_owner: 4_096,
            bytes: 1024 * 1024 * 1024,
            bytes_per_owner: 64 * 1024 * 1024,
        }
    }
}
pub(super) struct HeldResponse {
    response: StoredResponse,
    pub(super) bytes: usize,
    written: u64,
}
#[derive(Default)]
pub(super) struct OwnerTurns {
    pub(super) bytes: usize,
    by_expiry: BTreeMap<(u64, u64), String>,
}
#[derive(Default)]
pub(super) struct HeldResponses {
    pub(super) records: HashMap<String, HeldResponse>,
    writes: u64,
    pub(super) bytes: usize,
    pub(super) by_expiry: BTreeMap<(u64, u64), String>,
    pub(super) owners: HashMap<String, OwnerTurns>,
}
impl HeldResponses {
    fn insert(&mut self, id: &str, response: StoredResponse, bytes: usize) {
        self.remove(id);
        self.writes += 1;
        let written = self.writes;
        self.bytes += bytes;
        self.by_expiry
            .insert((response.expires_at, written), id.into());
        let owner = self.owners.entry(response.owner_key.clone()).or_default();
        owner.bytes += bytes;
        owner
            .by_expiry
            .insert((response.expires_at, written), id.into());
        self.records.insert(
            id.into(),
            HeldResponse {
                response,
                bytes,
                written,
            },
        );
    }
    fn remove(&mut self, id: &str) {
        let Some(held) = self.records.remove(id) else {
            return;
        };
        self.bytes -= held.bytes;
        self.by_expiry
            .remove(&(held.response.expires_at, held.written));
        if let Some(owner) = self.owners.get_mut(&held.response.owner_key) {
            owner.bytes -= held.bytes;
            owner
                .by_expiry
                .remove(&(held.response.expires_at, held.written));
            if owner.by_expiry.is_empty() {
                self.owners.remove(&held.response.owner_key);
            }
        }
    }
    fn expire(&mut self, now: u64) {
        while let Some((&(expires_at, _), id)) = self.by_expiry.first_key_value() {
            if expires_at > now {
                return;
            }
            let id = id.clone();
            self.remove(&id);
        }
    }
    /// Claim only the writer's own committed turns, in expiry then insertion order.
    /// Reserve and write share this calculation so failed claims leave existing data intact.
    fn claim_capacity(
        &mut self,
        owner: &str,
        bytes: usize,
        replacing: Option<&str>,
        limits: StoreLimits,
        reservations: &HashMap<String, HeldReservation>,
    ) -> bool {
        let mut pending = 0;
        let mut own_pending = 0;
        for (id, reservation) in reservations {
            if let Some(holder) = &reservation.owner
                && Some(id.as_str()) != replacing
                && !self.records.contains_key(id)
            {
                pending += 1;
                own_pending += usize::from(holder == owner);
            }
        }
        let own = self.owners.get(owner);
        let previous = replacing.and_then(|key| self.records.get(key));
        let added = usize::from(previous.is_none());
        let previous_bytes = previous.map_or(0, |held| held.bytes);
        let count_to_free = (self.records.len() + pending + added)
            .saturating_sub(limits.records)
            .max(
                (own.map_or(0, |o| o.by_expiry.len()) + own_pending + added)
                    .saturating_sub(limits.records_per_owner),
            );
        let mut bytes_to_free = (self.bytes - previous_bytes
            + bytes
            + pending * MAX_RESPONSE_CONTINUATION_RECORD_BYTES)
            .saturating_sub(limits.bytes)
            .max(
                (own.map_or(0, |o| o.bytes) - previous_bytes
                    + bytes
                    + own_pending * MAX_RESPONSE_CONTINUATION_RECORD_BYTES)
                    .saturating_sub(limits.bytes_per_owner),
            );
        if count_to_free == 0 && bytes_to_free == 0 {
            return true;
        }
        let mut evictions = Vec::new();
        for id in own
            .into_iter()
            .flat_map(|o| o.by_expiry.values())
            .filter(|id| Some(id.as_str()) != replacing)
        {
            bytes_to_free = bytes_to_free.saturating_sub(self.records[id].bytes);
            evictions.push(id.clone());
            if evictions.len() >= count_to_free && bytes_to_free == 0 {
                for id in evictions {
                    self.remove(&id);
                }
                return true;
            }
        }
        false
    }
}
/// Size the public record using the gateway's continuation wire representation.
pub(super) fn stored_bytes(id: &str, response: &StoredResponse) -> usize {
    let Some(scope) = &response.compiled_authority else {
        // Custody records have a separate schema and must include their private replay state.
        return json!({"responseId":id,"record":response}).to_string().len();
    };
    let mut authority = json!({
        "tenantId": scope.tenant_id,
        "configurationRevision":scope.configuration_revision,
        "configurationContentDigest":response.authority_digest,
        "groupId":scope.group_id, "servingGroupId":scope.serving_group_id,
        "deploymentId":response.deployment_id,
    });
    if let Some(group) = &scope.model_group_id {
        authority["modelGroupId"] = json!(group);
    }
    let mut record = json!({
        "schemaVersion":1, "responseId":id, "ownerKey":response.owner_key,
        "publicModelGroup":scope.model_group_id.as_ref().unwrap_or(&scope.group_id),
        "originDeploymentId":response.deployment_id,
        "createdAt":scope.created_at, "expiresAt":response.expires_at,
    });
    if response.continuation_policy == "preserve-provider-state" {
        authority["nativeResponseId"] = response.response["providerResponseId"].clone();
        record["compiledNativeHandle"] = authority;
        record["history"] = json!([]);
    } else {
        authority["continuationPolicyId"] = json!("canonical-history");
        authority["continuationDomainId"] = json!(scope.continuation_domain_id);
        record["compiledCanonicalHistory"] = authority;
        record["history"] = Value::Array(
            response
                .history
                .iter()
                .chain(response.response["output"].as_array().into_iter().flatten())
                .cloned()
                .collect(),
        );
    }
    record.to_string().len()
}
pub(super) fn validate_stored_response_size(
    id: &str,
    response: &StoredResponse,
) -> Result<usize, ContinuationStoreError> {
    let bytes = stored_bytes(id, response);
    if bytes > MAX_RESPONSE_CONTINUATION_RECORD_BYTES {
        return Err(ContinuationStoreError::TooLarge);
    }
    Ok(bytes)
}

pub(super) fn stores_response(request: &Value, chat: bool, target: &Target) -> bool {
    request["store"] != false && (!chat || target.group["clientDialectId"] == "openai.responses")
}

pub(super) fn missing_response_handle() -> EngineError {
    gateway(
        GatewayErrorKind::ProviderInvalidResponse,
        "the provider returned no response handle to continue from",
    )
}

/// The default stored-turn store: in process, bounded, and dropping its oldest turn when full.
pub(super) struct HeldReservation {
    token: String,
    expires_at: u64,
    owner: Option<String>,
}
#[derive(Default)]
pub struct InMemoryResponseContinuationStore {
    pub(super) records: Mutex<HeldResponses>,
    pub(super) limits: StoreLimits,
    pub(super) reservations: Mutex<HashMap<String, HeldReservation>>,
}
#[async_trait]
impl ResponseContinuationStore for InMemoryResponseContinuationStore {
    async fn get(&self, id: &str, now: u64) -> Option<StoredResponse> {
        let mut held = self.records.lock().expect("response store");
        held.expire(now);
        held.records.get(id).map(|held| held.response.clone())
    }
    async fn reserve(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool {
        let mut reservations = self.reservations.lock().expect("reservations");
        reservations.retain(|_, held| held.expires_at > now);
        if reservations
            .get(id)
            .is_some_and(|held| held.expires_at > now)
        {
            return false;
        }
        reservations.insert(
            id.into(),
            HeldReservation {
                token: token.into(),
                expires_at,
                owner: None,
            },
        );
        true
    }
    async fn reserve_new(
        &self,
        id: &str,
        token: &str,
        owner: &str,
        expires_at: u64,
        now: u64,
    ) -> bool {
        let mut reservations = self.reservations.lock().expect("reservations");
        reservations.retain(|_, held| held.expires_at > now);
        let mut records = self.records.lock().expect("response store");
        records.expire(now);
        if expires_at <= now
            || reservations.contains_key(id)
            || records.records.contains_key(id)
            || !records.claim_capacity(
                owner,
                MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
                None,
                self.limits,
                &reservations,
            )
        {
            return false;
        }
        reservations.insert(
            id.into(),
            HeldReservation {
                token: token.into(),
                expires_at,
                owner: Some(owner.into()),
            },
        );
        true
    }
    async fn renew(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool {
        let mut reservations = self.reservations.lock().expect("reservations");
        if let Some(held) = reservations.get_mut(id)
            && held.token == token
            && held.expires_at > now
        {
            held.expires_at = expires_at;
            true
        } else {
            false
        }
    }
    async fn release(&self, id: &str, token: &str) {
        let mut reservations = self.reservations.lock().expect("reservations");
        if reservations.get(id).is_some_and(|held| held.token == token) {
            reservations.remove(id);
        }
    }
    async fn put(
        &self,
        id: &str,
        response: StoredResponse,
        now: u64,
    ) -> Result<(), ContinuationStoreError> {
        let bytes = validate_stored_response_size(id, &response)?;
        let mut reservations = self.reservations.lock().expect("reservations");
        reservations.retain(|_, held| held.expires_at > now);
        let mut held = self.records.lock().expect("response store");
        held.expire(now);
        if response.expires_at <= now {
            return Ok(());
        }
        if held.records.get(id).is_some_and(|record| {
            record.response.owner_key != response.owner_key
                || record.response.continuation_policy == crate::tool_custody::POLICY
        }) || reservations
            .get(id)
            .and_then(|r| r.owner.as_ref())
            .is_some_and(|owner| {
                *owner != response.owner_key
                    || response.continuation_policy != crate::tool_custody::POLICY
            })
            || !held.claim_capacity(
                &response.owner_key,
                bytes,
                Some(id),
                self.limits,
                &reservations,
            )
        {
            return Err(ContinuationStoreError::Capacity);
        }
        held.insert(id, response, bytes);
        Ok(())
    }
}
pub fn create_in_memory_response_continuation_store() -> Arc<dyn ResponseContinuationStore> {
    Arc::new(InMemoryResponseContinuationStore::default())
}

// Protocol families mirror TypeScript's NATIVE_REPLAY_STATE_TYPES, not model facts.
pub(super) fn native_replay_state_types(domain: &str) -> Option<&'static [&'static str]> {
    match domain {
        "anthropic.messages.conversation" => {
            Some(&["anthropic.thinking", "anthropic.redacted_thinking"])
        }
        "minimax.messages.conversation" => Some(&["minimax.thinking"]),
        // xAI on the Messages wire: Anthropic-shaped thinking signed by xAI, in its
        // own domain, because neither host can read the other's signature.
        "xai.messages.conversation" => Some(&["anthropic.thinking", "anthropic.redacted_thinking"]),
        // Meta serves Muse on the Messages wire under its own signature custody.
        "meta.messages.conversation" => {
            Some(&["anthropic.thinking", "anthropic.redacted_thinking"])
        }
        // Z.ai's GLM thinking blocks are interchangeable with those of the other GLM
        // Messages hosts (Baseten, Verda, FriendliAI, GMI Cloud), which share this
        // domain: each accepts the others' blocks, and none checks a signature.
        "zai.messages.conversation" => Some(&["anthropic.thinking", "anthropic.redacted_thinking"]),
        // Alibaba serves Qwen on the Messages wire; its thinking returns unsigned.
        "alibaba.messages.conversation" => {
            Some(&["anthropic.thinking", "anthropic.redacted_thinking"])
        }
        "google.generate-content.conversation" => Some(&["google.thought_signature"]),
        // Gemini on Vertex holds its own domain; Claude on Vertex shares Anthropic's.
        "vertex.generate-content.conversation" => Some(&["google.thought_signature"]),
        // Azure OpenAI reads OpenAI's state types but refuses OpenAI's encrypted
        // items (and OpenAI Azure's); a Group serving both retries on the other host.
        "openai.responses.conversation" | "azure.responses.conversation" => {
            Some(&["openai.reasoning", "openai.audio"])
        }
        "xai.responses.conversation" => Some(&["xai.reasoning"]),
        // Bedrock Runtime's OpenAI-compatible Responses API reads OpenAI's reasoning state
        // but refuses another host's encrypted items, so it holds its own domain. The
        // surface serves no audio: an audio item stays foreign here.
        "amazon-bedrock-runtime.responses.conversation" => Some(&["openai.reasoning"]),
        // Nebius's Responses API, under its own custody of OpenAI-shaped reasoning.
        "nebius.responses.conversation" => Some(&["openai.reasoning"]),
        "upstage.responses.conversation" => Some(&["openai.reasoning"]),
        "wafer.responses.conversation" => Some(&["openai.reasoning"]),
        "bedrock.converse.conversation" => {
            Some(&["bedrock.reasoning", "bedrock.redacted_reasoning"])
        }
        "cohere.chat.conversation" | "openai.chat-completions.conversation" => Some(&[]),
        _ => None,
    }
}

fn slice_replay_state_types(slice: &Value) -> Option<&'static [&'static str]> {
    native_replay_state_types(slice["continuationDomainId"].as_str()?)
}

// A public reasoning id decodes as an OpenAI reference whoever produced it;
// the router's id prefix is what names xAI's, on any carrier.
pub(super) fn replay_state_kinds(item: &Value) -> Vec<&str> {
    if xai_reasoning_origin(item) {
        return vec!["xai.reasoning"];
    }
    if item["type"] != "reasoning" {
        return Vec::new();
    }
    item["providerState"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|state| state["type"].as_str())
        .collect()
}

/// A reasoning item signed by a provider this slice's targets cannot read.
pub(super) fn foreign_signed_reasoning_item(
    slice: &Value,
    item: &Value,
    include_requested: bool,
) -> bool {
    let Some(own) = slice_replay_state_types(slice) else {
        return false;
    };
    // A Chat target's own replay is the router's plain envelope or the item's
    // visible text; its codec replays that, or refuses a mismatched echo.
    if slice["providerDialectId"] == "openai.chat-completions"
        && chat_reasoning_replay(item, include_requested).is_some()
    {
        return false;
    }
    replay_state_kinds(item)
        .iter()
        .any(|kind| !own.contains(kind))
}

/// A call signed by Google, on a target that reads no Google signature. It is
/// a function call's only replay state.
pub(super) fn foreign_signed_tool_call(slice: &Value, item: &Value) -> bool {
    item["type"] == "function_call"
        && item["providerState"][0]["type"] == "google.thought_signature"
        && slice_replay_state_types(slice)
            .is_some_and(|own| !own.contains(&"google.thought_signature"))
}

/// Whether an item carries state a provider issued.
pub(super) fn holds_provider_state(item: &Value) -> bool {
    item.get("providerState").is_some()
        || matches!(
            item["type"].as_str(),
            Some("reasoning" | "compaction" | "context_compaction")
        ) && item["encryptedContent"]
            .as_str()
            .is_some_and(|encrypted| !encrypted.is_empty())
        || ["content", "summary"].iter().any(|field| {
            item[*field]
                .as_array()
                .into_iter()
                .flatten()
                .any(|part| part.get("providerState").is_some())
        })
}

/// Whether this slice's targets are sent the replay state an item holds and may
/// take it only under the key it was issued to. State another provider signed
/// is dropped from the target's request or refuses it; state of no known
/// provider counts as sent.
pub(super) fn sent_keyed_replay_state(
    slice: &Value,
    item: &Value,
    include_requested: bool,
    keyless_domains: &Value,
) -> bool {
    if foreign_signed_tool_call(slice, item)
        || foreign_signed_reasoning_item(slice, item, include_requested)
    {
        return false;
    }
    let keyless = keyless_domains
        .as_array()
        .is_some_and(|domains| domains.contains(&slice["continuationDomainId"]));
    !keyless || replay_state_kinds(item).is_empty()
}

pub(super) struct ResponseReservation {
    store: Arc<dyn ResponseContinuationStore>,
    id: String,
    token: String,
    model: String,
    now: Clock,
    expires_at: Arc<AtomicU64>,
    lost: Arc<AtomicBool>,
    closed: AtomicBool,
    pub(super) context: RequestContext,
    stop: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}
impl ResponseReservation {
    pub(super) fn start(
        store: Arc<dyn ResponseContinuationStore>,
        (id, token): (String, String),
        model: String,
        now: Clock,
        initial_expiry: u64,
        lease_ms: u64,
        context: &RequestContext,
    ) -> Self {
        let expires_at = Arc::new(AtomicU64::new(initial_expiry));
        let lost = Arc::new(AtomicBool::new(false));
        let mut context = context.clone();
        context.cancel = context.cancel.child_token();
        let (stop, mut stopped) = tokio::sync::oneshot::channel();
        let task_store = store.clone();
        let task_id = id.clone();
        let task_token = token.clone();
        let task_clock = now.clone();
        let task_lost = lost.clone();
        let task_expiry = expires_at.clone();
        let cancel = context.cancel.clone();
        let period = std::time::Duration::from_millis((lease_ms / 3).max(1));
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stopped => break,
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(period) => {}
                }
                let at = task_clock();
                let next = at.saturating_add(lease_ms);
                let renewed = tokio::select! {
                    _ = &mut stopped => break,
                    _ = cancel.cancelled() => break,
                    result = tokio::time::timeout(period, task_store.renew(&task_id, &task_token, next, at)) => result.unwrap_or(false)
                };
                if !renewed {
                    task_lost.store(true, Ordering::SeqCst);
                    cancel.cancel();
                    break;
                }
                task_expiry.store(next, Ordering::SeqCst);
            }
            task_store.release(&task_id, &task_token).await;
        });
        Self {
            store,
            id,
            token,
            model,
            now,
            expires_at,
            lost,
            closed: AtomicBool::new(false),
            context,
            stop: Mutex::new(Some(stop)),
            task: Mutex::new(Some(task)),
        }
    }
    pub(super) fn check(&self) -> Result<(), EngineError> {
        if !self.closed.load(Ordering::SeqCst)
            && (self.now)() >= self.expires_at.load(Ordering::SeqCst)
        {
            self.lost.store(true, Ordering::SeqCst);
            self.context.cancel.cancel();
        }
        if self.lost.load(Ordering::SeqCst) {
            return Err(gateway(
                GatewayErrorKind::Conflict,
                "continuation reservation ownership was lost",
            ));
        }
        if self.context.cancel.is_cancelled() {
            return Err(tokedex_core::transport::abort_error("tokedex", &self.model).into());
        }
        Ok(())
    }
    pub(super) async fn close(&self) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        if let Some(stop) = self.stop.lock().expect("reservation stop").take() {
            let _ = stop.send(());
        }
        let task = self.task.lock().expect("reservation task").take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
        self.store.release(&self.id, &self.token).await;
        self.closed.store(true, Ordering::SeqCst);
    }
}
impl Drop for ResponseReservation {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.context.cancel.cancel();
        if let Some(stop) = self.stop.lock().expect("reservation stop").take() {
            let _ = stop.send(());
        }
        let task = self.task.lock().expect("reservation task").take();
        if let Some(task) = &task {
            task.abort();
        }
        let store = self.store.clone();
        let id = self.id.clone();
        let token = self.token.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                if let Some(task) = task {
                    let _ = task.await;
                }
                store.release(&id, &token).await;
            });
        }
    }
}

impl CompiledEngine {
    pub(super) async fn custom_account_digest(custom: &CustomModel) -> String {
        let key = match &custom.api_key {
            Some(key) => key.resolve().await,
            None => String::new(),
        };
        let origin = reqwest::Url::parse(&custom.base_url)
            .ok()
            .map(|url| url.origin().ascii_serialization())
            .unwrap_or_default();
        tokedex_catalogue::content_digest(
            "sdk-continuation-account.v1",
            &json!({"origin":origin,"credential":key}),
        )
    }
    pub(super) fn continuation_target(&self, target: &Target) -> ProviderContinuationTarget {
        let operation = deployment_operation(&target.deployment).ok();
        ProviderContinuationTarget {
            origin_deployment_id: target.deployment["deploymentId"]
                .as_str()
                .unwrap_or("")
                .into(),
            provider_profile_id: target.deployment["adapterManifestRef"]["adapterId"]
                .as_str()
                .unwrap_or("operator.openai-chat")
                .into(),
            provider: target.deployment["providerId"]
                .as_str()
                .unwrap_or("openai-compatible")
                .into(),
            continuation_domain: operation
                .and_then(|operation| operation["continuationDomainId"].as_str())
                .unwrap_or("operator.chat.history")
                .into(),
            model: target.deployment["upstreamModelId"]
                .as_str()
                .unwrap_or("")
                .into(),
        }
    }

    pub(super) async fn store(
        &self,
        prepared: &Prepared,
        target: &Target,
        response: &CanonicalResponse,
        account_digest: String,
    ) -> Result<(), EngineError> {
        prepared.check_reservation()?;
        if !tokedex_core::ir::continuable_terminal_response(response) {
            return Ok(());
        }
        let response = serde_json::to_value(response)
            .map_err(|_| config("cannot store canonical response"))?;
        if !(prepared.native_client
            && crate::tool_custody::supports(&target.group)
            && crate::tool_custody::requires(&prepared.request))
        {
            self.inner
                .lease_store
                .consume(prepared.lease_lookup.clone())
                .await?;
        }
        prepared.check_reservation()?;
        let target_identity = self.continuation_target(target);
        let mut keys = Vec::new();
        let mut replay_items = Vec::new();
        for item in response["output"].as_array().into_iter().flatten() {
            if matches!(
                item["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            ) && let Some(call) = item["callId"].as_str()
            {
                keys.push(ContinuationLookupKey::ToolCall {
                    call_id: call.into(),
                });
                if item["type"] == "function_call" && item.get("providerState").is_some() {
                    replay_items.push(serde_json::from_value::<ContinuationToolCallReplay>(json!({"type":"function_call","callId":call,"name":item["name"],"arguments":item["arguments"],"providerState":item["providerState"]})).map_err(|_|config("invalid continuation replay state"))?);
                }
            }
        }
        let now = (self.inner.now)();
        let authority_digest = self.inner.catalogue.compiled()["contentDigest"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        if !keys.is_empty() {
            self.inner
                .lease_store
                .put(ProviderContinuationLease {
                    schema_version: 1,
                    lease_id: uuid::Uuid::new_v4().to_string(),
                    owner_key: self.inner.owner.clone(),
                    public_model_group: prepared.public_model.clone(),
                    target: target_identity.clone(),
                    reason: ContinuationReason::ClientToolCalls,
                    keys,
                    replay_items: if replay_items.is_empty() {
                        None
                    } else {
                        Some(replay_items)
                    },
                    native_witness: Some(ContinuationNativeWitness {
                        version: 1,
                        dispatch_target: target_identity,
                        authority_digest: authority_digest.clone(),
                        account_digest: account_digest.clone(),
                        blocks: Vec::new(),
                    }),
                    created_at: now,
                    expires_at: now.saturating_add(target.replay_ttl(self.inner.ttl)),
                })
                .await?;
            prepared.check_reservation()?;
        }
        // Storage is the Responses default. A Chat call has no storage control, so
        // it keeps a turn only when the model serves it through the Responses dialect.
        if !stores_response(&prepared.request, prepared.chat, target) {
            return Ok(());
        }
        let policy = deployment_operation(&target.deployment)?["continuationPolicyId"]
            .as_str()
            .unwrap_or("canonical-history");
        if policy == "preserve-provider-state"
            && response["providerResponseId"]
                .as_str()
                .is_none_or(str::is_empty)
        {
            return Err(missing_response_handle());
        }
        let id = response["id"]
            .as_str()
            .ok_or_else(missing_response_handle)?;
        let stored = StoredResponse {
            owner_key: self.inner.owner.clone(),
            model: prepared.public_model.clone(),
            deployment_id: target.deployment["deploymentId"]
                .as_str()
                .unwrap_or("")
                .into(),
            history: if policy == "preserve-provider-state" {
                Vec::new()
            } else {
                prepared.history.clone()
            },
            response: if policy == "preserve-provider-state" {
                json!({"providerResponseId":response["providerResponseId"],"groupId":target.group["groupId"]})
            } else {
                json!({"output":response["output"],"groupId":target.group["groupId"]})
            },
            expires_at: now.saturating_add(self.inner.ttl),
            authority_digest,
            account_digest,
            continuation_policy: policy.into(),
            compiled_authority: Some(StoredContinuationAuthority {
                tenant_id: self.tenant_id().into(),
                configuration_revision: self.inner.catalogue.compiled()["revision"]
                    .as_str()
                    .unwrap_or_default()
                    .into(),
                group_id: target.candidate_id().into(),
                serving_group_id: target.group["groupId"].as_str().unwrap_or_default().into(),
                model_group_id: self
                    .model_group(&prepared.public_model)
                    .and_then(|group| group["modelGroupId"].as_str())
                    .map(str::to_owned),
                continuation_domain_id: self
                    .inner
                    .catalogue
                    .deployment_group(target.candidate_id())
                    .unwrap_or(&target.group)["operations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|slice| slice["continuationDomainId"].as_str())
                    .collect::<Vec<_>>()
                    .join("+"),
                created_at: now,
            }),
        };
        // Enforce the record bound before every store, including caller-supplied ones.
        validate_stored_response_size(id, &stored)?;
        self.inner.store.put(id, stored, (self.inner.now)()).await?;
        prepared.check_reservation()?;
        Ok(())
    }
}
pub(super) fn account_digest_native(native: &HttpRequest) -> String {
    let key = native
        .headers
        .iter()
        .find(|(name, _)| {
            matches!(
                name.as_str(),
                "authorization" | "x-api-key" | "x-goog-api-key"
            )
        })
        .map(|(_, value)| value.strip_prefix("Bearer ").unwrap_or(value))
        .unwrap_or("");
    let origin = reqwest::Url::parse(&native.url)
        .ok()
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_default();
    tokedex_catalogue::content_digest(
        "sdk-continuation-account.v1",
        &json!({"origin":origin,"credential":key}),
    )
}
