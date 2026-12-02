use super::*;
use crate::observers::{
    CanonicalLifecycleEvent, LifecycleEvent, LifecycleEventBase, LifecycleStage,
};

pub(super) struct InvocationObservation {
    router: crate::router::TokedexRouter,
    options: ResponseCallOptions,
    pub(super) request_id: String,
    deadline: RequestDeadline,
}
impl InvocationObservation {
    pub(super) fn new(
        router: &crate::router::TokedexRouter,
        options: &ResponseCallOptions,
        deadline: RequestDeadline,
    ) -> Arc<Self> {
        Arc::new(Self {
            deadline,
            router: router.clone(),
            options: options.clone(),
            request_id: options
                .request_id
                .clone()
                .unwrap_or_else(|| format!("req_{}", uuid::Uuid::new_v4())),
        })
    }
    pub(super) fn attempt(
        self: &Arc<Self>,
        route: &crate::router::Route,
        _request: &CanonicalResponseRequest,
        attempt: u32,
    ) -> AttemptObservation {
        let route_index = self
            .router
            .routes
            .iter()
            .position(|candidate| {
                Arc::ptr_eq(&candidate.provider, &route.provider)
                    && candidate.model == route.model
                    && candidate.deployment_id == route.deployment_id
                    && candidate.tags == route.tags
            })
            .expect("registered route");
        AttemptObservation {
            invocation: self.clone(),
            route: route.clone(),
            route_index,
            base: LifecycleEventBase {
                provider_name: route.provider.name().into(),
                model: route.model.clone(),
                attempt,
                request_id: self.request_id.clone(),
                at: crate::observers::lifecycle_timestamp(),
                route_tags: route.tags.clone(),
                tags: self.options.tags.clone(),
            },
            started: std::time::Instant::now(),
            closed: false,
        }
    }
}
pub(super) struct AttemptObservation {
    invocation: Arc<InvocationObservation>,
    route: crate::router::Route,
    route_index: usize,
    base: LifecycleEventBase,
    started: std::time::Instant,
    closed: bool,
}
impl AttemptObservation {
    fn notify(&self, stage: LifecycleStage, payload: Value) -> LifecycleEvent {
        let mut base = self.base.clone();
        base.at = crate::observers::lifecycle_timestamp();
        let stage_name = match stage {
            LifecycleStage::RouteSelect => "route-select",
            LifecycleStage::CacheLookup => "cache-lookup",
            LifecycleStage::PreSubmit => "pre-submit",
            LifecycleStage::StreamStart => "stream-start",
            LifecycleStage::Chunk => "chunk",
            LifecycleStage::StreamEnd => "stream-end",
            LifecycleStage::Completion => "completion",
            LifecycleStage::Error => "error",
            LifecycleStage::RetryAttempt => "retry-attempt",
        };
        let mut value = json!({"protocol":"responses","stage":stage_name,"providerName":base.provider_name,"model":base.model,"attempt":base.attempt,"routeIndex":self.route_index,"requestId":base.request_id,"at":base.at});
        if let Some(id) = &self.route.deployment_id {
            value["deploymentId"] = json!(id);
        }
        if let Some(tags) = &base.route_tags {
            value["routeTags"] = json!(tags);
        }
        if let Some(tags) = &base.tags {
            value["tags"] = json!(tags);
        }
        value.as_object_mut().expect("event object").extend(
            payload
                .as_object()
                .into_iter()
                .flatten()
                .map(|(key, value)| (key.clone(), value.clone())),
        );
        for observer in &self.invocation.options.observers {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| observer(&value)));
        }
        let event = CanonicalLifecycleEvent {
            stage,
            route_index: self.route_index,
            deployment_id: self.route.deployment_id.clone(),
            route: if stage == LifecycleStage::RouteSelect {
                Some(self.route.clone())
            } else {
                None
            },
            request: payload
                .get("request")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            result: payload
                .get("result")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            event: payload
                .get("event")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            error: payload
                .get("error")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok()),
            duration_ms: payload["durationMs"].as_u64(),
            backoff_ms: payload["backoffMs"].as_u64(),
        };
        let event = LifecycleEvent::Canonical {
            base,
            event: Box::new(event),
        };
        crate::observers::fanout_observers(&self.invocation.router.observers, &event);
        event
    }
    pub(super) async fn emit(&self, stage: LifecycleStage, payload: Value) {
        let event = self.notify(stage, payload);
        crate::internal::runner_shared::emit_sink_for(
            &self.invocation.router,
            &event,
            crate::internal::runner_shared::SinkProjectionCtx {
                route: &self.route,
                request_model: &self.route.model,
            },
        )
        .await;
    }
    pub(super) async fn failure(&mut self, error: &RouterError) {
        self.closed = true;
        self.emit(
            LifecycleStage::Error,
            json!({"error":error.to_data(),"durationMs":self.started.elapsed().as_millis() as u64}),
        )
        .await;
    }
    pub(super) async fn complete(&mut self, result: &ModelInvocationResult) {
        self.closed = true;
        self.emit(
            LifecycleStage::Completion,
            json!({"result":result,"durationMs":self.started.elapsed().as_millis() as u64}),
        )
        .await;
    }
    pub(super) async fn retry(
        &self,
        router: &crate::router::TokedexRouter,
        attempt: u32,
        error: &RouterError,
    ) {
        self.emit(LifecycleStage::RetryAttempt, json!({"error":error.to_data(),"backoffMs":crate::retry::backoff_for_attempt(&router.retries,attempt,error,||0.5)})).await;
    }
}
impl Drop for AttemptObservation {
    fn drop(&mut self) {
        if !self.closed {
            let error = if !self.invocation.options.context.cancel.is_cancelled()
                && self.invocation.deadline.expired()
            {
                RequestDeadline::error(self.route.provider.name(), &self.route.model)
            } else {
                crate::transport::abort_error(self.route.provider.name(), &self.route.model)
            };
            self.closed = true;
            let event = self.notify(LifecycleStage::Error, json!({"error":error.to_data(),"durationMs":self.started.elapsed().as_millis() as u64}));
            // Async drop is unavailable; use the same best-effort runtime finalizer as Chat.
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let router = self.invocation.router.clone();
                let route = self.route.clone();
                runtime.spawn(async move {
                    crate::internal::runner_shared::emit_sink_for(
                        &router,
                        &event,
                        crate::internal::runner_shared::SinkProjectionCtx {
                            route: &route,
                            request_model: &route.model,
                        },
                    )
                    .await;
                });
            }
        }
    }
}
