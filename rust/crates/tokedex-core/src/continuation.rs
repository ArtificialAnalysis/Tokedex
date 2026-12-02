//! Owner-scoped provider affinity leases. Storage adapters implement this port.
use crate::{
    errors::{ConfigurationErrorSubkind, RouterError},
    ir::ProviderReplayState,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderContinuationTarget {
    pub origin_deployment_id: String,
    pub provider_profile_id: String,
    pub provider: String,
    pub continuation_domain: String,
    pub model: String,
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ContinuationLookupKey {
    ToolCall { call_id: String },
    ProviderHandle { provider: String, handle: String },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinuationReason {
    ClientToolCalls,
    ProviderPause,
    ProviderContinuationHandle,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContinuationToolCallReplay {
    #[serde(rename = "type")]
    pub kind: String,
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    pub provider_state: Vec<ProviderReplayState>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContinuationNativeWitnessBlock {
    pub lookup_handle: String,
    pub segment_target: ProviderContinuationTarget,
    pub block_digest: String,
    pub echo_prefix_digest: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContinuationNativeWitness {
    pub version: u8,
    pub dispatch_target: ProviderContinuationTarget,
    pub authority_digest: String,
    pub account_digest: String,
    pub blocks: Vec<ContinuationNativeWitnessBlock>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderContinuationLease {
    pub schema_version: u8,
    pub lease_id: String,
    pub owner_key: String,
    pub public_model_group: String,
    pub target: ProviderContinuationTarget,
    pub reason: ContinuationReason,
    pub keys: Vec<ContinuationLookupKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_items: Option<Vec<ContinuationToolCallReplay>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_witness: Option<ContinuationNativeWitness>,
    pub created_at: u64,
    pub expires_at: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContinuationLeaseLookup {
    pub owner_key: String,
    pub public_model_group: String,
    pub keys: Vec<ContinuationLookupKey>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ContinuationLookupReference {
    pub key: ContinuationLookupKey,
    pub path: String,
}

#[async_trait]
pub trait ContinuationLeaseStore: Send + Sync {
    async fn put(&self, lease: ProviderContinuationLease) -> Result<(), RouterError>;
    async fn resolve(
        &self,
        lookup: ContinuationLeaseLookup,
    ) -> Result<Vec<ProviderContinuationLease>, RouterError>;
    async fn consume(&self, lookup: ContinuationLeaseLookup) -> Result<(), RouterError>;
}
#[derive(Default)]
struct LeaseState {
    leases: BTreeMap<String, ProviderContinuationLease>,
    keys: BTreeMap<(String, String, ContinuationLookupKey), String>,
}
pub struct InMemoryContinuationLeaseStore {
    state: Mutex<LeaseState>,
    now: Arc<dyn Fn() -> u64 + Send + Sync>,
}
impl Default for InMemoryContinuationLeaseStore {
    fn default() -> Self {
        Self::new(Arc::new(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        }))
    }
}
impl InMemoryContinuationLeaseStore {
    pub fn new(now: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self {
            state: Mutex::new(LeaseState::default()),
            now,
        }
    }
}
fn invalid(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: message.into(),
        source: None,
    }
}
fn validate(lease: &ProviderContinuationLease) -> Result<(), RouterError> {
    crate::ir::assert_continuation_native_witness_lease(lease)?;
    if lease.schema_version != 1
        || lease.lease_id.trim().is_empty()
        || lease.owner_key.trim().is_empty()
        || lease.public_model_group.trim().is_empty()
        || lease.keys.is_empty()
        || lease.expires_at <= lease.created_at
    {
        return Err(invalid("invalid continuation lease identity or expiry"));
    }
    for value in [
        &lease.target.origin_deployment_id,
        &lease.target.provider_profile_id,
        &lease.target.provider,
        &lease.target.continuation_domain,
        &lease.target.model,
    ] {
        if value.trim().is_empty() {
            return Err(invalid("continuation target requires nonempty identities"));
        }
    }
    for key in &lease.keys {
        match key {
            ContinuationLookupKey::ToolCall { call_id } if call_id.trim().is_empty() => {
                return Err(invalid("empty continuation call id"));
            }
            ContinuationLookupKey::ProviderHandle { provider, handle }
                if provider.trim().is_empty() || handle.trim().is_empty() =>
            {
                return Err(invalid("empty continuation provider handle"));
            }
            _ => {}
        }
    }
    let mut calls = BTreeSet::new();
    for replay in lease.replay_items.iter().flatten() {
        if replay.kind != "function_call"
            || replay.name.trim().is_empty()
            || !calls.insert(&replay.call_id)
            || !lease.keys.contains(&ContinuationLookupKey::ToolCall {
                call_id: replay.call_id.clone(),
            })
            || replay.provider_state.len() != 1
            || !matches!(
                replay.provider_state[0],
                ProviderReplayState::GoogleThoughtSignature { .. }
            )
        {
            return Err(invalid("invalid continuation replay item"));
        }
    }
    Ok(())
}
fn remove(state: &mut LeaseState, id: &str) {
    if let Some(lease) = state.leases.remove(id) {
        for key in lease.keys {
            let key = (
                lease.owner_key.clone(),
                lease.public_model_group.clone(),
                key,
            );
            if state.keys.get(&key).is_some_and(|held| held == id) {
                state.keys.remove(&key);
            }
        }
    }
}
#[async_trait]
impl ContinuationLeaseStore for InMemoryContinuationLeaseStore {
    async fn put(&self, lease: ProviderContinuationLease) -> Result<(), RouterError> {
        validate(&lease)?;
        let mut state = self.state.lock().expect("leases");
        remove(&mut state, &lease.lease_id);
        for key in &lease.keys {
            let key = (
                lease.owner_key.clone(),
                lease.public_model_group.clone(),
                key.clone(),
            );
            if let Some(replaced) = state.keys.get(&key).cloned() {
                remove(&mut state, &replaced);
            }
            state.keys.insert(key, lease.lease_id.clone());
        }
        state.leases.insert(lease.lease_id.clone(), lease);
        Ok(())
    }
    async fn resolve(
        &self,
        lookup: ContinuationLeaseLookup,
    ) -> Result<Vec<ProviderContinuationLease>, RouterError> {
        let mut state = self.state.lock().expect("leases");
        let mut found = BTreeMap::new();
        for key in lookup.keys {
            let owned = (
                lookup.owner_key.clone(),
                lookup.public_model_group.clone(),
                key,
            );
            if let Some(id) = state.keys.get(&owned).cloned()
                && let Some(lease) = state.leases.get(&id).cloned()
            {
                if lease.expires_at <= (self.now)() {
                    remove(&mut state, &id);
                } else {
                    found.insert(id, lease);
                }
            }
        }
        Ok(found.into_values().collect())
    }
    async fn consume(&self, lookup: ContinuationLeaseLookup) -> Result<(), RouterError> {
        let mut state = self.state.lock().expect("leases");
        let mut consumed: BTreeMap<String, BTreeSet<ContinuationLookupKey>> = BTreeMap::new();
        for key in lookup.keys {
            if let Some(id) = state.keys.remove(&(
                lookup.owner_key.clone(),
                lookup.public_model_group.clone(),
                key.clone(),
            )) {
                consumed.entry(id).or_default().insert(key);
            }
        }
        for (id, keys) in consumed {
            let mut empty = false;
            if let Some(lease) = state.leases.get_mut(&id) {
                lease.keys.retain(|key| !keys.contains(key));
                if let Some(replay) = &mut lease.replay_items {
                    replay.retain(|item| {
                        lease.keys.contains(&ContinuationLookupKey::ToolCall {
                            call_id: item.call_id.clone(),
                        })
                    });
                }
                empty = lease.keys.is_empty();
                *lease = crate::ir::prune_continuation_native_witness(lease.clone())?;
            }
            if empty {
                remove(&mut state, &id);
            }
        }
        Ok(())
    }
}
pub fn create_in_memory_continuation_lease_store() -> Arc<dyn ContinuationLeaseStore> {
    Arc::new(InMemoryContinuationLeaseStore::default())
}
pub fn continuation_key_id(key: &ContinuationLookupKey) -> String {
    match key {
        ContinuationLookupKey::ToolCall { call_id } => format!("tool_call\0{call_id}"),
        ContinuationLookupKey::ProviderHandle { provider, handle } => {
            format!("provider_handle\0{provider}\0{handle}")
        }
    }
}
