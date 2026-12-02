//! Metadata-only lifecycle logging; upstream prose and request bodies never enter a line.
use crate::errors::RouterErrorData;
use crate::observers::{LifecycleEvent, LifecycleStage, Observer};
use std::sync::Arc;
#[derive(Default)]
pub struct ConsoleObserverOptions {
    pub log: Option<Arc<dyn Fn(String) + Send + Sync>>,
    pub verbose: bool,
}
pub struct ConsoleObserver {
    log: Arc<dyn Fn(String) + Send + Sync>,
    verbose: bool,
}
pub fn console_observer(options: ConsoleObserverOptions) -> ConsoleObserver {
    ConsoleObserver {
        log: options
            .log
            .unwrap_or_else(|| Arc::new(|line| eprintln!("{line}"))),
        verbose: options.verbose,
    }
}
fn field(value: &str) -> String {
    let bounded: String = value.chars().take(64).collect();
    serde_json::to_string(&bounded).unwrap_or_default()
}
fn error_kind(error: &RouterErrorData) -> String {
    match error {
        RouterErrorData::FidelityError { .. } => "FidelityError".into(),
        RouterErrorData::DocumentInput { .. } => "DocumentInput/InvalidDocument".into(),
        RouterErrorData::Provider { subkind, .. } => format!("Provider/{subkind:?}"),
        RouterErrorData::Network { subkind, .. } => format!("Network/{subkind:?}"),
        RouterErrorData::Configuration { subkind, .. } => format!("Configuration/{subkind:?}"),
        RouterErrorData::AllRoutesFailed { .. } => "AllRoutesFailed".into(),
        RouterErrorData::ToolExecution { subkind, .. } => format!("ToolExecution/{subkind:?}"),
        RouterErrorData::StructuredOutput { subkind, .. } => {
            format!("StructuredOutput/{subkind:?}")
        }
    }
}
impl Observer for ConsoleObserver {
    fn on_event(&self, event: &LifecycleEvent) {
        if !self.verbose
            && matches!(
                event.stage(),
                LifecycleStage::PreSubmit
                    | LifecycleStage::StreamStart
                    | LifecycleStage::Chunk
                    | LifecycleStage::StreamEnd
            )
        {
            return;
        }
        let base = event.base();
        let stage = match event.stage() {
            LifecycleStage::RouteSelect => "route-select",
            LifecycleStage::CacheLookup => "cache-hit",
            LifecycleStage::PreSubmit => "pre-submit",
            LifecycleStage::StreamStart => "stream-start",
            LifecycleStage::Chunk => "chunk",
            LifecycleStage::StreamEnd => "stream-end",
            LifecycleStage::Completion => "completion",
            LifecycleStage::Error => "error",
            LifecycleStage::RetryAttempt => "retry",
        };
        let detail = match event {
            #[cfg(feature = "provider-http")]
            LifecycleEvent::Canonical { event, .. } => {
                if let Some(result) = &event.result {
                    let usage = result
                        .invocation
                        .as_ref()
                        .and_then(|value| value.get("usage"))
                        .and_then(|usage| {
                            Some((
                                usage["inputTokens"].as_u64()?,
                                usage["outputTokens"].as_u64()?,
                            ))
                        })
                        .or_else(|| {
                            if result.responses.len() != 1 {
                                return None;
                            }
                            match &result.responses[0].usage {
                                crate::ir::Presence::Value(usage) => {
                                    Some((usage.input_tokens, usage.output_tokens))
                                }
                                _ => None,
                            }
                        });
                    format!(
                        " {}ms responses={}{}",
                        event.duration_ms.unwrap_or(0),
                        result.responses.len(),
                        usage
                            .map(|(input, output)| format!(" tokens={input}/{output}"))
                            .unwrap_or_default()
                    )
                } else if let Some(error) = &event.error {
                    format!(
                        " {} {}ms",
                        error_kind(error),
                        event.duration_ms.unwrap_or(0)
                    )
                } else if let Some(backoff) = event.backoff_ms {
                    format!(" backoff={backoff}ms")
                } else {
                    String::new()
                }
            }
            LifecycleEvent::Completion {
                response,
                duration_ms,
                ..
            } => format!(
                " {duration_ms}ms tokens={}/{}",
                response.usage.input_tokens, response.usage.output_tokens
            ),
            LifecycleEvent::Error {
                error, duration_ms, ..
            } => format!(" {} {duration_ms}ms", error_kind(error)),
            LifecycleEvent::RetryAttempt {
                error, backoff_ms, ..
            } => format!(" backoff={backoff_ms}ms {}", error_kind(error)),
            _ => String::new(),
        };
        (self.log)(format!(
            "[tokedex] {stage} {}/{} attempt={} req={}{}",
            field(&base.provider_name),
            field(&base.model),
            base.attempt,
            field(&base.request_id),
            detail
        ));
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{errors::ConfigurationErrorSubkind, observers::LifecycleEventBase};
    use std::sync::Mutex;
    #[test]
    fn untrusted_error_prose_and_identifier_newlines_cannot_forge_log_lines() {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let captured = lines.clone();
        let observer = console_observer(ConsoleObserverOptions {
            log: Some(Arc::new(move |line| captured.lock().unwrap().push(line))),
            verbose: false,
        });
        observer.on_event(&LifecycleEvent::Error {
            base: LifecycleEventBase {
                provider_name: "fixture\nforged".into(),
                model: "fixture".into(),
                attempt: 0,
                request_id: "r".into(),
                at: "now".into(),
                route_tags: None,
                tags: None,
            },
            error: RouterErrorData::Configuration {
                subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
                message: "fixture-secret".into(),
            },
            duration_ms: 1,
        });
        let output = lines.lock().unwrap().join("");
        assert!(!output.contains("fixture-secret"));
        assert!(!output.contains('\n'));
        assert!(output.contains("fixture\\nforged"));
    }

    #[test]
    #[cfg(feature = "provider-http")]
    fn canonical_completion_reports_aggregate_usage_without_copying_response_content() {
        use crate::observers::{CanonicalLifecycleEvent, LifecycleStage};
        use serde_json::json;
        let lines = Arc::new(Mutex::new(vec![]));
        let captured = lines.clone();
        let observer = console_observer(ConsoleObserverOptions {
            log: Some(Arc::new(move |line| captured.lock().unwrap().push(line))),
            verbose: false,
        });
        let response = |id: &str| json!({"id":id,"object":"response","provider":"fixture","model":"invented","createdAt":0,"status":"completed","output":[{"type":"message","id":format!("{id}-message"),"assistantMessageId":"turn_fixture","role":"assistant","content":[{"type":"output_text","text":"private answer sentinel","annotations":[]}]}]});
        let result=serde_json::from_value(json!({"invocation":{"id":"response_a","usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}},"responses":[response("response_a"),response("response_b")],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0},{"responseIndex":1,"inputIndex":0,"candidateIndex":1}]})).unwrap();
        let mut event = CanonicalLifecycleEvent {
            stage: LifecycleStage::Completion,
            route_index: 0,
            deployment_id: None,
            route: None,
            request: None,
            result: Some(result),
            event: None,
            error: None,
            duration_ms: Some(1),
            backoff_ms: None,
        };
        let base = LifecycleEventBase {
            provider_name: "fixture".into(),
            model: "invented".into(),
            attempt: 0,
            request_id: "request".into(),
            at: "now".into(),
            route_tags: None,
            tags: None,
        };
        observer.on_event(&LifecycleEvent::Canonical {
            base: base.clone(),
            event: Box::new(event.clone()),
        });
        event
            .result
            .as_mut()
            .unwrap()
            .invocation
            .as_mut()
            .unwrap()
            .remove("usage");
        observer.on_event(&LifecycleEvent::Canonical {
            base,
            event: Box::new(event),
        });
        let lines = lines.lock().unwrap();
        assert!(lines[0].contains("responses=2 tokens=3/2"));
        assert!(lines[1].contains("responses=2"));
        assert!(!lines[1].contains("tokens="));
        assert!(
            lines
                .iter()
                .all(|line| !line.contains("private answer sentinel"))
        );
    }
}
