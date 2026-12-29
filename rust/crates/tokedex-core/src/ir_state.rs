//! Continuation discovery and storage-proof validation over ordered item IR.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug)]
pub struct OpenContinuation {
    pub reason: ContinuationReason,
    pub keys: Vec<ContinuationLookupKey>,
    pub replay_items: Vec<ContinuationToolCallReplay>,
}
const CALLS: [&str; 8] = [
    "function_call",
    "custom_tool_call",
    "computer_call",
    "local_shell_call",
    "shell_call",
    "apply_patch_call",
    "tool_search_call",
    "program",
];
const RESULTS: [&str; 8] = [
    "function_call_output",
    "custom_tool_call_output",
    "computer_call_output",
    "local_shell_call_output",
    "shell_call_output",
    "apply_patch_call_output",
    "tool_search_output",
    "program_output",
];
pub fn continuation_lookup_references(
    request: &CanonicalResponseRequest,
) -> Vec<ContinuationLookupReference> {
    references(request, false)
}
pub fn continuation_history_references(
    request: &CanonicalResponseRequest,
) -> Vec<ContinuationLookupReference> {
    references(request, true)
}
fn references(
    request: &CanonicalResponseRequest,
    history: bool,
) -> Vec<ContinuationLookupReference> {
    let value = serde_json::to_value(request).unwrap_or(Value::Null);
    let Some(items) = value["input"].as_array() else {
        return vec![];
    };
    let mut output = Vec::new();
    for (index, item) in items.iter().enumerate().rev() {
        if !history && item.get("assistantMessageId").is_some() {
            break;
        }
        let selected = if history {
            item["type"] == "function_call" && item.get("providerState").is_none()
        } else {
            RESULTS.contains(&item["type"].as_str().unwrap_or(""))
        };
        if selected && let Some(id) = item["callId"].as_str().filter(|id| !id.is_empty()) {
            output.push(ContinuationLookupReference {
                key: ContinuationLookupKey::ToolCall { call_id: id.into() },
                path: format!("$.input[{index}]"),
            });
        }
    }
    output.reverse();
    output
}
pub fn continuation_lookup(
    owner_key: impl Into<String>,
    public_model_group: impl Into<String>,
    references: &[ContinuationLookupReference],
) -> ContinuationLeaseLookup {
    ContinuationLeaseLookup {
        owner_key: owner_key.into(),
        public_model_group: public_model_group.into(),
        keys: references
            .iter()
            .map(|reference| reference.key.clone())
            .collect(),
    }
}
pub fn open_continuation_from_output_item(item: &OutputItem) -> Option<OpenContinuation> {
    let value = serde_json::to_value(item).ok()?;
    if !CALLS.contains(&value["type"].as_str()?) {
        return None;
    }
    let call_id = value["callId"]
        .as_str()
        .filter(|id| !id.is_empty())?
        .to_owned();
    let replay_items = if value["type"] == "function_call" && value.get("providerState").is_some() {
        vec![serde_json::from_value(serde_json::json!({"type":"function_call","callId":call_id,"name":value["name"],"arguments":value["arguments"],"providerState":value["providerState"]})).ok()?]
    } else {
        vec![]
    };
    Some(OpenContinuation {
        reason: ContinuationReason::ClientToolCalls,
        keys: vec![ContinuationLookupKey::ToolCall { call_id }],
        replay_items,
    })
}
pub fn open_continuation_from_response(
    response: &CanonicalResponse,
    provider: &str,
) -> Option<OpenContinuation> {
    let mut keys = Vec::new();
    let mut replay_items = Vec::new();
    for item in &response.output {
        if let Some(open) = open_continuation_from_output_item(item) {
            keys.extend(open.keys);
            replay_items.extend(open.replay_items);
        }
    }
    if !keys.is_empty() {
        return Some(OpenContinuation {
            reason: ContinuationReason::ClientToolCalls,
            keys,
            replay_items,
        });
    }
    if response
        .controls
        .get("termination")
        .is_some_and(|v| v["reason"] == "pause")
        && let Some(handle) = response
            .provider_response_id
            .as_ref()
            .filter(|handle| !handle.is_empty())
    {
        return Some(OpenContinuation {
            reason: ContinuationReason::ProviderPause,
            keys: vec![ContinuationLookupKey::ProviderHandle {
                provider: provider.into(),
                handle: handle.clone(),
            }],
            replay_items,
        });
    }
    None
}
pub fn continuable_terminal_response(response: &CanonicalResponse) -> bool {
    response.status == ResponseStatus::Completed
        || (response.status == ResponseStatus::Incomplete
            && response.controls.get("termination").is_some_and(|v| {
                v["reason"] == "length" && !crate::schema_failure::is_schema_failure(v)
            }))
}
pub fn continuable_terminal_result(result: &ModelInvocationResult) -> bool {
    !result.responses.is_empty() && result.responses.iter().all(continuable_terminal_response)
}
pub fn open_continuation_from_result(
    result: &ModelInvocationResult,
    provider: &str,
) -> Option<OpenContinuation> {
    let mut keys = BTreeMap::new();
    let mut replay = BTreeMap::new();
    let mut reason = None;
    for response in result
        .responses
        .iter()
        .filter(|r| continuable_terminal_response(r))
    {
        if let Some(open) = open_continuation_from_response(response, provider) {
            if reason.is_none() || open.reason == ContinuationReason::ClientToolCalls {
                reason = Some(open.reason);
            }
            for key in open.keys {
                keys.insert(continuation_key_id(&key), key);
            }
            for item in open.replay_items {
                replay.insert(item.call_id.clone(), item);
            }
        }
    }
    Some(OpenContinuation {
        reason: reason?,
        keys: keys.into_values().collect(),
        replay_items: replay.into_values().collect(),
    })
}
fn is_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}
pub fn parse_continuation_native_witness(
    value: Value,
) -> Result<ContinuationNativeWitness, RouterError> {
    assert_json_structure_bounds(&value)?;
    let witness: ContinuationNativeWitness = serde_json::from_value(value)
        .map_err(|_| invalid("$.nativeWitness", "malformed witness"))?;
    let target_valid = |target: &ProviderContinuationTarget| {
        [
            &target.origin_deployment_id,
            &target.provider_profile_id,
            &target.provider,
            &target.continuation_domain,
            &target.model,
        ]
        .into_iter()
        .all(|value| !value.trim().is_empty() && value.len() <= 8 * 1024)
    };
    if witness.version != 1
        || witness.blocks.len() > 64
        || !target_valid(&witness.dispatch_target)
        || !is_digest(&witness.authority_digest)
        || !is_digest(&witness.account_digest)
    {
        return Err(invalid(
            "$.nativeWitness",
            "invalid witness identity, version or digest",
        ));
    }
    let mut handles = BTreeSet::new();
    for block in &witness.blocks {
        if !block
            .lookup_handle
            .strip_prefix("native-witness:")
            .is_some_and(is_digest)
            || !handles.insert(&block.lookup_handle)
            || !target_valid(&block.segment_target)
            || !is_digest(&block.block_digest)
            || !is_digest(&block.echo_prefix_digest)
        {
            return Err(invalid(
                "$.nativeWitness.blocks",
                "invalid or duplicate witness block",
            ));
        }
    }
    Ok(witness)
}
pub fn assert_continuation_native_witness_lease(
    lease: &ProviderContinuationLease,
) -> Result<(), RouterError> {
    let Some(witness) = &lease.native_witness else {
        return Ok(());
    };
    let witness = parse_continuation_native_witness(
        serde_json::to_value(witness).map_err(|_| invalid("$.nativeWitness", "invalid witness"))?,
    )?;
    if lease.keys.is_empty() || lease.keys.len() > 64 {
        return Err(invalid("$.nativeWitness.keys", "invalid lookup key count"));
    }
    for block in witness.blocks {
        if !lease.keys.contains(&ContinuationLookupKey::ProviderHandle {
            provider: block.segment_target.provider,
            handle: block.lookup_handle,
        }) {
            return Err(invalid(
                "$.nativeWitness",
                "witness has no owned lookup key",
            ));
        }
    }
    let mut bytes = serde_json::to_vec(lease)
        .map_err(|_| invalid("$.nativeWitness", "invalid lease"))?
        .len()
        + lease.lease_id.len();
    for key in &lease.keys {
        let id = continuation_key_id(key);
        let json = serde_json::to_string(key)
            .map_err(|_| invalid("$.nativeWitness", "invalid lookup key"))?;
        if id.len() > 8 * 1024 || json.len() > 8 * 1024 {
            return Err(invalid("$.nativeWitness.keys", "lookup key too large"));
        }
        bytes += id.len();
    }
    if bytes > 64 * 1024 {
        return Err(invalid("$.nativeWitness", "lease exceeds storage budget"));
    }
    Ok(())
}
pub fn prune_continuation_native_witness(
    mut lease: ProviderContinuationLease,
) -> Result<ProviderContinuationLease, RouterError> {
    if let Some(witness) = lease.native_witness.take() {
        let mut witness = parse_continuation_native_witness(
            serde_json::to_value(witness)
                .map_err(|_| invalid("$.nativeWitness", "invalid witness"))?,
        )?;
        witness.blocks.retain(|block| {
            lease.keys.contains(&ContinuationLookupKey::ProviderHandle {
                provider: block.segment_target.provider.clone(),
                handle: block.lookup_handle.clone(),
            })
        });
        lease.native_witness = Some(witness);
    }
    Ok(lease)
}
pub fn clone_provider_continuation_lease(
    lease: &ProviderContinuationLease,
) -> Result<ProviderContinuationLease, RouterError> {
    if let Some(witness) = &lease.native_witness {
        parse_continuation_native_witness(
            serde_json::to_value(witness)
                .map_err(|_| invalid("$.nativeWitness", "invalid witness"))?,
        )?;
    }
    Ok(lease.clone())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn trailing_tool_results_stop_at_latest_assistant_boundary() {
        let request=CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[{"type":"function_call_output","callId":"old","output":"old"},{"type":"message","role":"assistant","id":"m","assistantMessageId":"a","content":[{"type":"output_text","text":"x","annotations":[]}]},{"type":"function_call_output","callId":"new","output":"new"}]})).unwrap();
        let references = continuation_lookup_references(&request);
        assert_eq!(references.len(), 1);
        assert_eq!(
            references[0].key,
            ContinuationLookupKey::ToolCall {
                call_id: "new".into()
            }
        );
    }
    #[test]
    fn witness_rejects_duplicate_handles() {
        let target = json!({"originDeploymentId":"d","providerProfileId":"p","provider":"p","continuationDomain":"c","model":"m"});
        let digest = format!("sha256:{}", "a".repeat(64));
        let block = json!({"lookupHandle":format!("native-witness:{digest}"),"segmentTarget":target,"blockDigest":digest,"echoPrefixDigest":digest});
        assert!(parse_continuation_native_witness(json!({"version":1,"dispatchTarget":target,"authorityDigest":digest,"accountDigest":digest,"blocks":[block,block]})).is_err());
    }
}
