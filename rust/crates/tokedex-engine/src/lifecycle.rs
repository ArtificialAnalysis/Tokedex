//! Attempt observation.
use crate::engine::CompiledEngine;
use crate::preparation::Prepared;
use crate::routing::Target;
use serde_json::{Value, json};
use std::collections::HashMap;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::RequestDeadline;

pub(super) struct AttemptObservation {
    engine: CompiledEngine,
    base: Value,
    started: std::time::Instant,
    ended: bool,
    deadline: RequestDeadline,
    context: RequestContext,
    /// Told once, at the first committed event or the completion of the answer the call returns.
    served: Option<(
        crate::provider_pin::ServedObserver,
        crate::provider_pin::Served,
    )>,
    announced: std::sync::atomic::AtomicBool,
}
impl AttemptObservation {
    pub(super) fn emit(&self, stage: &str, fields: Value) {
        if matches!(stage, "chunk" | "completion")
            && let Some((observer, served)) = &self.served
            && !self
                .announced
                .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            observer(served);
        }
        let mut event = self.base.clone();
        event["stage"] = json!(stage);
        event["at"] = json!(tokedex_core::observers::lifecycle_timestamp());
        for (key, value) in fields.as_object().into_iter().flatten() {
            event[key] = value.clone();
        }
        self.engine.observe(event);
    }
    pub(super) fn finish(&mut self, stage: &str, mut fields: Value) {
        fields["durationMs"] = json!(self.started.elapsed().as_millis() as u64);
        self.emit(stage, fields);
        self.ended = true;
    }
}
impl Drop for AttemptObservation {
    fn drop(&mut self) {
        if !self.ended {
            let provider = self.base["providerName"].as_str().unwrap_or("router");
            let model = self.base["model"].as_str().unwrap_or("");
            let error = if !self.context.cancel.is_cancelled() && self.deadline.expired() {
                RequestDeadline::error(provider, model)
            } else {
                tokedex_core::transport::abort_error(provider, model)
            };
            self.finish("error", json!({"error":error.to_data()}));
        }
    }
}
fn attempt_position(
    targets: &[Target],
    target_index: usize,
    attempts: &mut HashMap<usize, usize>,
) -> (usize, usize) {
    let route_index = targets[..=target_index]
        .windows(2)
        .filter(|pair| pair[0].deployment["deploymentId"] != pair[1].deployment["deploymentId"])
        .count();
    // Planned targets identify routes; only native dispatches advance retries.
    let dispatched = attempts.entry(route_index).or_default();
    let attempt = *dispatched;
    *dispatched += 1;
    (route_index, attempt)
}

impl CompiledEngine {
    pub(super) fn observe(&self, event: Value) {
        use tokedex_core::observers::{
            CanonicalLifecycleEvent, LifecycleEvent, LifecycleEventBase, LifecycleStage,
        };
        let Some(observer) = &self.inner.observer else {
            return;
        };
        let stage = match event["stage"].as_str() {
            Some("route-select") => LifecycleStage::RouteSelect,
            Some("pre-submit") => LifecycleStage::PreSubmit,
            Some("stream-start") => LifecycleStage::StreamStart,
            Some("chunk") => LifecycleStage::Chunk,
            Some("stream-end") => LifecycleStage::StreamEnd,
            Some("completion") => LifecycleStage::Completion,
            Some("error") => LifecycleStage::Error,
            Some("retry-attempt") => LifecycleStage::RetryAttempt,
            _ => return,
        };
        let base = LifecycleEventBase {
            provider_name: event["providerName"].as_str().unwrap_or("").into(),
            model: event["model"].as_str().unwrap_or("").into(),
            attempt: event["attempt"].as_u64().unwrap_or(0) as u32,
            request_id: event["requestId"].as_str().unwrap_or("").into(),
            at: event["at"].as_str().unwrap_or("").into(),
            route_tags: None,
            tags: None,
        };
        let value = LifecycleEvent::Canonical {
            base,
            event: Box::new(CanonicalLifecycleEvent {
                stage,
                route_index: event["routeIndex"].as_u64().unwrap_or(0) as usize,
                route: None,
                deployment_id: event["deploymentId"].as_str().map(str::to_owned),
                request: event
                    .get("request")
                    .cloned()
                    .and_then(|value| serde_json::from_value(value).ok()),
                result: event
                    .get("result")
                    .cloned()
                    .and_then(|value| serde_json::from_value(value).ok()),
                event: event
                    .get("event")
                    .cloned()
                    .and_then(|value| serde_json::from_value(value).ok()),
                error: event
                    .get("error")
                    .cloned()
                    .and_then(|value| serde_json::from_value(value).ok()),
                duration_ms: event["durationMs"].as_u64(),
                backoff_ms: event["backoffMs"].as_u64(),
            }),
        };
        tokedex_core::observers::fanout_observers(std::slice::from_ref(observer), &value);
    }
    pub(super) fn attempt(
        &self,
        prepared: &Prepared,
        target: &Target,
        target_index: usize,
        attempts: &mut HashMap<usize, usize>,
        deadline: RequestDeadline,
        context: &RequestContext,
    ) -> AttemptObservation {
        let id = &target.deployment["deploymentId"];
        let (route_index, attempt) = attempt_position(&prepared.targets, target_index, attempts);
        let model = target
            .deployment
            .get("wireModelId")
            .unwrap_or(&target.deployment["upstreamModelId"]);
        let served = prepared.on_served.clone().map(|observer| {
            let strategy = self
                .model_group(&prepared.public_model)
                .and_then(|group| group["modelGroupStrategy"]["modelGroupStrategyId"].as_str())
                .or_else(|| target.group["routingStrategy"]["routingStrategyId"].as_str())
                .map(str::to_owned);
            (
                observer,
                crate::provider_pin::Served {
                    provider: target.deployment["providerId"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned(),
                    upstream_model: target.deployment["upstreamModelId"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned(),
                    deployment: id.as_str().map(str::to_owned),
                    strategy,
                    api_selection: target.deployment["apiSelection"]
                        .as_str()
                        .map(str::to_owned),
                },
            )
        });
        let observer = AttemptObservation {
            engine: self.clone(),
            base: json!({"protocol":"responses","providerName":target.deployment["providerId"],"model":model,"attempt":attempt,"routeIndex":route_index,"requestId":prepared.request_id,"deploymentId":id}),
            started: std::time::Instant::now(),
            ended: false,
            deadline,
            context: context.clone(),
            served,
            announced: std::sync::atomic::AtomicBool::new(false),
        };
        observer.emit(
            "route-select",
            json!({"route":{"provider":{"name":target.deployment["providerId"]},"model":model}}),
        );
        let mut request = prepared.request.clone();
        request["model"] = model.clone();
        observer.emit("pre-submit", json!({"request":request}));
        observer
    }
}

#[cfg(test)]
mod tests {
    use super::{Target, attempt_position};
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn skipped_planned_slots_do_not_renumber_routes_or_actual_retries() {
        let targets = [
            "first", "first", "first", "second", "second", "second", "first",
        ]
        .map(|id| Target {
            deployment: json!({"deploymentId": id}),
            group: json!({}),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        });
        let mut attempts = HashMap::new();
        let observed =
            [1, 2, 4, 5, 6].map(|index| attempt_position(&targets, index, &mut attempts));
        assert_eq!(observed, [(0, 0), (0, 1), (1, 0), (1, 1), (2, 0)]);
    }
}
