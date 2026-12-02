//! Caller-owned continuation policy for the composable canonical execution lane.
use crate::{
    errors::{ConfigurationErrorSubkind, RouterError},
    ir::*,
    router::{Route, TokedexRouter},
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Clone)]
pub struct ResponseContinuationOptions {
    pub store: Arc<dyn ContinuationLeaseStore>,
    pub owner_key: String,
    pub public_model_group: String,
    pub lookup_references: Option<Vec<ContinuationLookupReference>>,
    pub lease_ttl_ms: Option<u64>,
    pub now: Option<Arc<dyn Fn() -> u64 + Send + Sync>>,
    pub random_uuid: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    pub unleased_tool_calls: UnleasedToolCalls,
    pub on_unleased_tool_calls_served: Option<Arc<dyn Fn() + Send + Sync>>,
    pub tool_call_loss_point: bool,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UnleasedToolCalls {
    #[default]
    Refuse,
    Unpinned,
}
#[async_trait]
pub trait ResponseContinuationSession: Send + Sync {
    async fn resolve_dispatch_target(
        &self,
        _: &CanonicalResponseRequest,
    ) -> Result<Option<ProviderContinuationTarget>, RouterError> {
        Ok(None)
    }
    fn begin_attempt(
        &self,
        target: ProviderContinuationTarget,
    ) -> Result<Arc<dyn ResponseContinuationAttempt>, RouterError>;
}
#[async_trait]
pub trait ResponseContinuationAttempt: Send + Sync {
    fn validate_result(&self, result: &ModelInvocationResult) -> Result<(), RouterError>;
    fn validate_event(&self, event: &CanonicalStreamEvent) -> Result<(), RouterError>;
    async fn stage(
        &self,
        open: OpenContinuation,
        path: &str,
        original: Value,
    ) -> Result<(), RouterError>;
    async fn complete(&self, result: &ModelInvocationResult) -> Result<(), RouterError>;
    fn discard(&self);
}
pub(crate) struct Attempt {
    pub inner: Option<Arc<dyn ResponseContinuationAttempt>>,
    completed: bool,
}
impl Attempt {
    pub fn new(inner: Option<Arc<dyn ResponseContinuationAttempt>>) -> Self {
        Self {
            inner,
            completed: false,
        }
    }
    pub fn complete(&mut self) {
        self.completed = true;
    }
}
impl Drop for Attempt {
    fn drop(&mut self) {
        if !self.completed
            && let Some(attempt) = &self.inner
        {
            attempt.discard();
        }
    }
}
pub(crate) struct Resolution {
    pub routes: Vec<Route>,
    pub request: CanonicalResponseRequest,
    pub lookup: Option<ContinuationLeaseLookup>,
    pub unleased: bool,
}
fn invalid(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::UnsupportedRequest,
        message: message.into(),
        source: None,
    }
}
pub(crate) fn target(route: &Route) -> ProviderContinuationTarget {
    let profile = route
        .provider
        .provider_profile(&CanonicalResponseRequest::new(&route.model, ""))
        .unwrap_or(json!({}));
    let id = route.deployment_id.clone().unwrap_or_else(|| {
        format!(
            "route:{}",
            json!([
                profile["provider"]
                    .as_str()
                    .unwrap_or(route.provider.name()),
                profile["id"].as_str().unwrap_or(route.provider.name()),
                route.model,
            ])
        )
    });
    ProviderContinuationTarget {
        origin_deployment_id: id.clone(),
        provider_profile_id: profile["id"]
            .as_str()
            .unwrap_or(route.provider.name())
            .into(),
        provider: profile["provider"]
            .as_str()
            .unwrap_or(route.provider.name())
            .into(),
        continuation_domain: profile["continuationDomain"].as_str().unwrap_or(&id).into(),
        model: route.model.clone(),
    }
}
pub(crate) async fn resolve(
    router: &TokedexRouter,
    request: &CanonicalResponseRequest,
    options: &super::canonical_execution::ResponseCallOptions,
) -> Result<Resolution, RouterError> {
    if options.continuation.is_some() && options.continuation_session.is_some() {
        return Err(invalid(
            "continuation session and ordinary lease writer cannot be combined",
        ));
    }
    let mut selected = router.routes.clone();
    let mut request = request.clone();
    let mut lookup = None;
    let mut unleased = false;
    let mut affinity = if let Some(session) = &options.continuation_session {
        session.resolve_dispatch_target(&request).await?
    } else {
        None
    };
    if let Some(config) = &options.continuation {
        if config.lease_ttl_ms == Some(0) {
            return Err(invalid("continuation lease duration must be positive"));
        }
        if config.owner_key.trim().is_empty() || config.public_model_group.trim().is_empty() {
            return Err(invalid(
                "continuation requires owner and public model group",
            ));
        }
        let references = config
            .lookup_references
            .clone()
            .unwrap_or_else(|| continuation_lookup_references(&request));
        let query = continuation_lookup(&config.owner_key, &config.public_model_group, &references);
        let leases = config.store.resolve(query.clone()).await?;
        let found = leases
            .iter()
            .flat_map(|lease| lease.keys.iter())
            .collect::<std::collections::BTreeSet<_>>();
        if !query.keys.is_empty() && leases.is_empty() {
            if config.unleased_tool_calls == UnleasedToolCalls::Refuse {
                return Err(invalid("tool continuation has no owned lease"));
            }
            unleased = true;
        }
        if !config.tool_call_loss_point
            && query.keys.iter().any(|key| !found.contains(key))
            && !leases.is_empty()
        {
            return Err(invalid("tool continuation contains an unleased reference"));
        }
        let mut value =
            serde_json::to_value(&request).map_err(|_| invalid("invalid continuation request"))?;
        for lease in leases {
            if affinity
                .as_ref()
                .is_some_and(|target| target != &lease.target)
            {
                return Err(invalid("continuation leases disagree on dispatch target"));
            }
            affinity = Some(lease.target);
            for replay in lease.replay_items.into_iter().flatten() {
                for item in value["input"].as_array_mut().into_iter().flatten() {
                    if item["type"] == "function_call" && item["callId"] == replay.call_id {
                        if item["name"] != replay.name
                            || !item["arguments"].as_str().is_some_and(|arguments| {
                                same_tool_arguments(arguments, &replay.arguments)
                            })
                        {
                            return Err(invalid(
                                "continuation replay identity or arguments changed",
                            ));
                        }
                        let expected = serde_json::to_value(&replay.provider_state)
                            .map_err(|_| invalid("invalid replay state"))?;
                        if let Some(state) = item.get("providerState") {
                            if state != &expected {
                                return Err(invalid(
                                    "client-supplied provider replay state conflicts with its lease",
                                ));
                            }
                        } else {
                            item["providerState"] = expected;
                        }
                    }
                }
            }
        }
        request = CanonicalResponseRequest::from_value(value)?;
        lookup = Some(query);
    }
    if let Some(affinity) = affinity {
        selected.retain(|route| target(route) == affinity);
        if selected.len() != 1 {
            return Err(invalid(
                "continuation dispatch target must match exactly one registered route",
            ));
        }
    }
    Ok(Resolution {
        routes: selected,
        request,
        lookup,
        unleased,
    })
}
pub(crate) fn begin(
    route: &Route,
    options: &super::canonical_execution::ResponseCallOptions,
) -> Result<Attempt, RouterError> {
    Ok(Attempt::new(
        options
            .continuation_session
            .as_ref()
            .map(|session| session.begin_attempt(target(route)))
            .transpose()?,
    ))
}
pub(crate) async fn finish(
    route: &Route,
    result: &ModelInvocationResult,
    resolution: &Resolution,
    attempt: &mut Attempt,
    options: &super::canonical_execution::ResponseCallOptions,
) -> Result<(), RouterError> {
    if let Some(session) = &attempt.inner {
        session.validate_result(result)?;
        if let Some(open) = open_continuation_from_result(result, route.provider.name()) {
            session
                .stage(
                    open,
                    "$.responses",
                    serde_json::to_value(result)
                        .map_err(|_| invalid("invalid invocation result"))?,
                )
                .await?;
        }
        if !result.responses.is_empty()
            && result.responses.iter().all(|response| {
                response.status == ResponseStatus::Completed
                    && !response
                        .controls
                        .get("termination")
                        .is_some_and(|termination| {
                            matches!(termination["reason"].as_str(), Some("error" | "cancelled"))
                        })
            })
        {
            session.complete(result).await?;
            attempt.complete();
        }
        return Ok(());
    }
    if !continuable_terminal_result(result) {
        return Ok(());
    }
    if let Some(config) = &options.continuation {
        if let Some(lookup) = &resolution.lookup {
            config.store.consume(lookup.clone()).await?;
        }
        if let Some(open) = open_continuation_from_result(result, route.provider.name()) {
            let now = config.now.as_ref().map_or_else(
                || {
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64
                },
                |now| now(),
            );
            config
                .store
                .put(ProviderContinuationLease {
                    schema_version: 1,
                    lease_id: config
                        .random_uuid
                        .as_ref()
                        .map_or_else(|| uuid::Uuid::new_v4().to_string(), |generate| generate()),
                    owner_key: config.owner_key.clone(),
                    public_model_group: config.public_model_group.clone(),
                    target: target(route),
                    reason: open.reason,
                    keys: open.keys,
                    replay_items: if open.replay_items.is_empty() {
                        None
                    } else {
                        Some(open.replay_items)
                    },
                    native_witness: None,
                    created_at: now,
                    expires_at: now.saturating_add(config.lease_ttl_ms.unwrap_or(5 * 60 * 1000)),
                })
                .await?;
        }
        if resolution.unleased
            && let Some(observe) = &config.on_unleased_tool_calls_served
        {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| observe()));
        }
    }
    attempt.complete();
    Ok(())
}

/// Commit an executable tool carrier before publishing that carrier. Once a
/// lease exists, a stream cannot move to another provider even if its caller
/// chooses to buffer the public frames.
pub(crate) async fn stage_event(
    route: &Route,
    event: &CanonicalStreamEvent,
    attempt: &Attempt,
    options: &super::canonical_execution::ResponseCallOptions,
) -> Result<bool, RouterError> {
    let open = match &event.event {
        crate::ir::StreamEvent::OutputItemDone(payload) => {
            crate::ir::open_continuation_from_output_item(&payload.item)
        }
        crate::ir::StreamEvent::ResponseCompleted(payload)
        | crate::ir::StreamEvent::ResponseIncomplete(payload)
            if crate::ir::continuable_terminal_response(&payload.response) =>
        {
            crate::ir::open_continuation_from_response(&payload.response, route.provider.name())
        }
        _ => None,
    };
    let Some(open) = open else { return Ok(false) };
    if let Some(session) = &attempt.inner {
        session
            .stage(
                open,
                "$.event",
                serde_json::to_value(event).map_err(|_| invalid("invalid continuation event"))?,
            )
            .await?;
        return Ok(false);
    }
    let Some(config) = &options.continuation else {
        return Ok(false);
    };
    let now = config.now.as_ref().map_or_else(
        || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        },
        |now| now(),
    );
    config
        .store
        .put(ProviderContinuationLease {
            schema_version: 1,
            lease_id: config
                .random_uuid
                .as_ref()
                .map_or_else(|| uuid::Uuid::new_v4().to_string(), |generate| generate()),
            owner_key: config.owner_key.clone(),
            public_model_group: config.public_model_group.clone(),
            target: target(route),
            reason: open.reason,
            keys: open.keys,
            replay_items: if open.replay_items.is_empty() {
                None
            } else {
                Some(open.replay_items)
            },
            native_witness: None,
            created_at: now,
            expires_at: now.saturating_add(config.lease_ttl_ms.unwrap_or(5 * 60 * 1000)),
        })
        .await?;
    Ok(true)
}
