//! Follow-up turns and the in-place retry that keeps a provider's prompt cache.
//!
//! A follow-up turn carries history a provider may hold in its prompt cache, so
//! after a failed native call it retries the same deployment before it moves on
//! (`spec/failover.md`, "Follow-up turns: retrying in place"). The rules are pure
//! so every engine reads the same table: `conformance/vectors/provider-routing/`.
use serde::Deserialize;
use serde_json::Value;
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};

/// No request makes more native calls than this, counting first calls, in-place
/// retries and key moves.
pub const MAX_NATIVE_CALLS_PER_REQUEST: u32 = 16;

/// The failure classes a follow-up turn retries in place.
const RETRIED_CLASSES: [&str; 4] = [
    "provider-unavailable",
    "rate-limited",
    "timeout",
    "transport-error",
];

/// Whether a canonical request is a follow-up turn, read from the request as
/// decoded from the public request, before any stored history is loaded.
///
/// It is one when it continues a stored response or a conversation, or when its
/// input holds anything but non-assistant messages, non-assistant
/// `additional_tools` items and compaction triggers. A request resuming
/// engine-held state (a serving receipt, a continuation lease or restored tool
/// custody) is a follow-up too; the engine adds that itself.
pub fn is_follow_up_turn(request: &Value) -> bool {
    !request["previousResponseId"].is_null()
        || !request["conversation"].is_null()
        || request["input"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| !first_turn_item(item)))
}

fn first_turn_item(item: &Value) -> bool {
    match item["type"].as_str() {
        Some("message" | "additional_tools") => item["role"] != "assistant",
        Some("compaction_trigger") => true,
        _ => false,
    }
}

/// A routing strategy's in-place retry policy for follow-up turns.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpRetry {
    /// The most native calls one visit to a deployment makes.
    pub attempts_per_deployment: u32,
    /// The wait before each retry, one fewer than `attempts_per_deployment`.
    pub backoff_ms: Vec<u64>,
    /// The longest provider `Retry-After` a retry waits for.
    pub max_retry_after_ms: u64,
}

impl FollowUpRetry {
    /// The policy of a compiled Group's routing strategy, if it has one.
    pub fn of_group(group: &Value) -> Option<Self> {
        let policy = &group["routingStrategy"]["followUpRetry"];
        if policy.is_null() {
            return None;
        }
        serde_json::from_value(policy.clone()).ok()
    }
}

/// The operation whose native call failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryOperation {
    /// A buffered generation.
    Create,
    /// A streamed generation.
    Stream,
    /// Messages token counting.
    CountTokens,
    /// A Batch submission.
    BatchCreate,
}

/// Where a request stands after one failed native call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RetryAttempt {
    /// The operation.
    pub operation: RetryOperation,
    /// Whether the request is a follow-up turn.
    pub follow_up: bool,
    /// The native calls this visit made on the deployment, the failed one included.
    pub tries_on_deployment: u32,
    /// The native calls the request made in all, the failed one included.
    pub native_calls: u32,
    /// Whether a stream had sent public output.
    pub committed: bool,
    /// The time left before the request's deadline, if it has one.
    pub remaining_ms: Option<u64>,
}

/// The parts of a failure the retry decision reads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RetryFailure {
    /// The engine's failure class, if the failure has one.
    pub class: Option<String>,
    /// The provider's HTTP status.
    pub status_code: Option<u16>,
    /// The provider error's subkind.
    pub subkind: Option<ProviderErrorSubkind>,
    /// The provider client marked the failure as a credential fault.
    pub credential_fault: bool,
    /// The provider refused state another host signed.
    pub signed_state_rejected: bool,
    /// The provider's `Retry-After`.
    pub retry_after_ms: Option<u64>,
}

impl RetryFailure {
    /// Read a failed call's error with the class the engine gave it.
    pub fn of_error(error: &RouterError, class: Option<&str>) -> Self {
        let mut failure = Self {
            class: class.map(str::to_owned),
            ..Self::default()
        };
        if let RouterError::Provider {
            subkind,
            status_code,
            credential_fault,
            signed_state_rejected,
            retry_after_ms,
            ..
        } = error
        {
            failure.subkind = Some(*subkind);
            failure.credential_fault = *credential_fault;
            failure.status_code = *status_code;
            failure.signed_state_rejected = *signed_state_rejected;
            failure.retry_after_ms = *retry_after_ms;
        }
        failure
    }
}

/// After one failed native call, how long to wait before calling the same
/// deployment again, or `None` to move on to the failover rules that apply
/// without retries. The first rule of `spec/failover.md` that applies decides.
pub fn follow_up_retry_wait(
    attempt: &RetryAttempt,
    policy: Option<&FollowUpRetry>,
    failure: &RetryFailure,
) -> Option<u64> {
    if !matches!(
        attempt.operation,
        RetryOperation::Create | RetryOperation::Stream
    ) || !attempt.follow_up
        || attempt.committed
    {
        return None;
    }
    let policy = policy?;
    // Another try gets the same refusal.
    let refused = failure.credential_fault
        || matches!(failure.status_code, Some(401 | 402 | 403 | 404 | 412))
        || matches!(
            failure.subkind,
            Some(ProviderErrorSubkind::Authentication | ProviderErrorSubkind::PermissionDenied)
        );
    if refused
        || failure.signed_state_rejected
        || !failure
            .class
            .as_deref()
            .is_some_and(|class| RETRIED_CLASSES.contains(&class))
        || attempt.tries_on_deployment >= policy.attempts_per_deployment
        || attempt.native_calls >= MAX_NATIVE_CALLS_PER_REQUEST
    {
        return None;
    }
    let wait = match failure.retry_after_ms {
        Some(retry_after) if retry_after > policy.max_retry_after_ms => return None,
        Some(retry_after) => retry_after,
        None => *policy
            .backoff_ms
            .get(attempt.tries_on_deployment.checked_sub(1)? as usize)?,
    };
    if attempt
        .remaining_ms
        .is_some_and(|remaining| wait > remaining)
    {
        return None;
    }
    Some(wait)
}
