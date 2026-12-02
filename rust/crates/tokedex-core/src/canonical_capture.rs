//! Raw capture is observational and becomes visible only for the served attempt.
use super::*;
use std::sync::Mutex;

#[derive(Default)]
struct CaptureState {
    body: Option<Value>,
    events: Vec<Value>,
    bytes: usize,
    committed: bool,
    truncated: bool,
    reported: bool,
}
#[derive(Clone)]
pub(super) struct AttemptCapture {
    state: Arc<Mutex<CaptureState>>,
    body: Option<RawCapture>,
    event: Option<RawCapture>,
    on_truncated: Option<Arc<dyn Fn() + Send + Sync>>,
    limit: usize,
}
impl AttemptCapture {
    pub(super) fn new(options: &ResponseCallOptions) -> Self {
        Self {
            state: Arc::new(Mutex::new(CaptureState::default())),
            body: options.capture_raw.clone(),
            event: options.capture_raw_event.clone(),
            on_truncated: options.on_raw_events_truncated.clone(),
            limit: options.raw_event_budget_bytes.unwrap_or(16 * 1024 * 1024),
        }
    }
    pub(super) fn options(&self, options: &ResponseCallOptions) -> ResponseCallOptions {
        let mut options = options.clone();
        if self.body.is_some() {
            let capture = self.clone();
            options.capture_raw = Some(Arc::new(move |raw| {
                capture.state.lock().expect("raw capture").body = Some(raw.clone())
            }));
        }
        if self.event.is_some() {
            let capture = self.clone();
            options.capture_raw_event = Some(Arc::new(move |raw| {
                {
                    let mut state = capture.state.lock().expect("raw capture");
                    if state.truncated {
                        return;
                    }
                    let bytes = serde_json::to_vec(raw).map_or(usize::MAX, |value| value.len());
                    state.bytes = state.bytes.saturating_add(bytes);
                    if state.bytes > capture.limit {
                        state.truncated = true;
                    } else {
                        state.events.push(raw.clone());
                    }
                }
                capture.flush(false);
            }));
        }
        options
    }
    fn flush(&self, commit: bool) {
        let (events, truncated) = {
            let mut state = self.state.lock().expect("raw capture");
            state.committed |= commit;
            if !state.committed {
                return;
            }
            let truncated = state.truncated && !state.reported;
            state.reported |= truncated;
            (std::mem::take(&mut state.events), truncated)
        };
        if let Some(capture) = &self.event {
            for event in events {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| capture(&event)));
            }
        }
        if truncated && let Some(notify) = &self.on_truncated {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| notify()));
        }
    }
    pub(super) fn commit_stream(&self) {
        self.flush(true);
    }
    pub(super) fn commit_body(&self) {
        let body = self.state.lock().expect("raw capture").body.take();
        if let (Some(body), Some(capture)) = (body, &self.body) {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| capture(&body)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[test]
    fn failed_attempts_emit_nothing_and_served_capture_has_one_absolute_budget() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let copied = events.clone();
        let truncated = Arc::new(AtomicUsize::new(0));
        let reported = truncated.clone();
        let options = ResponseCallOptions {
            capture_raw_event: Some(Arc::new(move |event| {
                copied.lock().unwrap().push(event.clone())
            })),
            raw_event_budget_bytes: Some(20),
            on_raw_events_truncated: Some(Arc::new(move || {
                reported.fetch_add(1, Ordering::SeqCst);
            })),
            ..Default::default()
        };
        let failed = AttemptCapture::new(&options);
        failed.options(&options).capture_raw_event.unwrap()(&json!({"failed":true}));
        drop(failed);
        assert!(events.lock().unwrap().is_empty());
        let served = AttemptCapture::new(&options);
        let callback = served.options(&options).capture_raw_event.unwrap();
        callback(&json!({"one":1}));
        served.commit_stream();
        callback(&json!({"two":2}));
        callback(&json!({"three":3}));
        callback(&json!({"four":4}));
        served.commit_stream();
        assert_eq!(events.lock().unwrap().len(), 2);
        assert_eq!(truncated.load(Ordering::SeqCst), 1);
    }
}
