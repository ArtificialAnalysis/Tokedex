//! Telemetry config + transport seam — port of
//! `typescript/packages/telemetry/internal/config.ts`.
//!
//! A declarative, plain value (no state), mirroring how `create_router` returns
//! plain config. [`telemetry_config`] requires an endpoint, applies defaults and
//! injects the two IO seams the TS uses (`fetch`, `now`) so the driver and
//! reducer stay deterministic + testable. The TS `fetch` seam becomes a [`TelemetryTransport`]
//! trait (the idiomatic Rust test seam — a recording transport in tests, the
//! `reqwest` default in production); `now` is an injectable clock closure.

use std::sync::Arc;

use async_trait::async_trait;
use tokedex_core::errors::{BoxError, ConfigurationErrorSubkind, RouterError};

/// Default size-based flush threshold.
pub const DEFAULT_MAX_BATCH: usize = 50;
/// Default sample rate (report everything).
pub const DEFAULT_SAMPLE_RATE: f64 = 1.0;

/// The single network IO the telemetry driver performs: deliver one serialized
/// batch. **Fire-and-forget** — the driver swallows any returned error so
/// telemetry never affects the caller (matching the core sink contract). The TS
/// `config.fetch` seam.
#[async_trait]
pub trait TelemetryTransport: Send + Sync {
    /// POST one serialized batch `body` to `endpoint`, with `collector_token` as
    /// `Authorization: Bearer <token>` when it is `Some` and no `Authorization`
    /// header when it is `None`.
    async fn send(
        &self,
        endpoint: &str,
        collector_token: Option<&str>,
        body: String,
    ) -> Result<(), BoxError>;
}

/// An HTTP client for telemetry egress, which refuses redirects. Following one
/// would resend credentials and telemetry to a host nobody configured: on a
/// cross-origin hop reqwest strips only standard credential headers, so a
/// vendor's custom key header would go with the request.
#[expect(clippy::disallowed_methods, reason = "this client refuses redirects")]
pub(crate) fn telemetry_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("valid telemetry HTTP client")
}

/// The production transport: a `reqwest` POST, carrying `Authorization: Bearer`
/// only when a collector token is configured. Errors are returned (and
/// swallowed by the driver).
pub struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    /// A transport backed by a fresh `reqwest::Client` that refuses redirects.
    #[must_use]
    pub fn new() -> Self {
        Self {
            client: telemetry_http_client(),
        }
    }
}

impl Default for ReqwestTransport {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl TelemetryTransport for ReqwestTransport {
    async fn send(
        &self,
        endpoint: &str,
        collector_token: Option<&str>,
        body: String,
    ) -> Result<(), BoxError> {
        let mut request = self
            .client
            .post(endpoint)
            .header("Content-Type", "application/json");
        if let Some(token) = collector_token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        request
            .body(body)
            .send()
            .await
            .map_err(|e| Box::new(e) as BoxError)?;
        Ok(())
    }
}

/// An injectable clock yielding an ISO-8601 timestamp string for batch `sentAt`.
pub type NowFn = Arc<dyn Fn() -> String + Send + Sync>;

/// Options for [`crate::tokedex_telemetry`]. Built fluently:
///
/// ```
/// use tokedex_telemetry::TokedexTelemetryOptions;
///
/// let options = TokedexTelemetryOptions::new()
///     .collector_token("synthetic-collector-token")
///     .endpoint("https://collector.invalid/v1/events")
///     .max_batch(100);
/// let literal = TokedexTelemetryOptions {
///     collector_token: Some("synthetic-collector-token".into()),
///     ..TokedexTelemetryOptions::new()
/// };
/// # let _ = (options, literal);
/// ```
///
/// The removed `api_key` option does not compile, as a constructor argument or
/// as a field:
///
/// ```compile_fail
/// use tokedex_telemetry::TokedexTelemetryOptions;
///
/// let options = TokedexTelemetryOptions::new("synthetic-old-key");
/// ```
///
/// ```compile_fail
/// use tokedex_telemetry::TokedexTelemetryOptions;
///
/// let literal = TokedexTelemetryOptions {
///     api_key: Default::default(),
///     ..TokedexTelemetryOptions::new()
/// };
/// ```
#[derive(Default)]
pub struct TokedexTelemetryOptions {
    /// Optional token for your collector, sent as `Authorization: Bearer <token>`
    /// to `endpoint` only. `None` sends no `Authorization` header.
    pub collector_token: Option<String>,
    /// Collector URL that receives event batches. Required: there is no default
    /// receiver, so point it at a collector you run that accepts the published
    /// [`crate::EventBatch`] schema. [`telemetry_config`] rejects `None` or blank.
    pub endpoint: Option<String>,
    /// Size-based flush threshold. Default 50.
    pub max_batch: Option<usize>,
    /// Fraction of requests to report, keyed deterministically by requestId. Default 1.
    pub sample_rate: Option<f64>,
    /// Override transport (tests, custom runtimes). Defaults to `reqwest`.
    pub transport: Option<Arc<dyn TelemetryTransport>>,
    /// Clock for batch `sentAt`. Defaults to UTC now (ISO-8601).
    pub now: Option<NowFn>,
}

impl TokedexTelemetryOptions {
    /// Empty options. Set [`Self::endpoint()`] before building.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the token sent to the collector as `Authorization: Bearer <token>`.
    #[must_use]
    pub fn collector_token(mut self, collector_token: impl Into<String>) -> Self {
        self.collector_token = Some(collector_token.into());
        self
    }

    /// Set the collector endpoint (required).
    #[must_use]
    pub fn endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.endpoint = Some(endpoint.into());
        self
    }

    /// Override the size-based flush threshold.
    #[must_use]
    pub fn max_batch(mut self, max_batch: usize) -> Self {
        self.max_batch = Some(max_batch);
        self
    }

    /// Override the sample rate (`0.0..=1.0`).
    #[must_use]
    pub fn sample_rate(mut self, sample_rate: f64) -> Self {
        self.sample_rate = Some(sample_rate);
        self
    }

    /// Override the transport (e.g. a recording transport in tests).
    #[must_use]
    pub fn transport(mut self, transport: Arc<dyn TelemetryTransport>) -> Self {
        self.transport = Some(transport);
        self
    }

    /// Override the clock (e.g. a fixed clock in tests).
    #[must_use]
    pub fn now(mut self, now: NowFn) -> Self {
        self.now = Some(now);
        self
    }
}

/// The resolved telemetry config — defaults applied, IO seams injected.
/// `Clone` (the seams are `Arc`s) so the sink and the handle share it cheaply.
#[derive(Clone)]
pub struct TelemetryConfig {
    /// Collector endpoint.
    pub endpoint: String,
    /// Optional collector token.
    pub collector_token: Option<String>,
    /// Size-based flush threshold.
    pub max_batch: usize,
    /// Sample rate.
    pub sample_rate: f64,
    /// Injected transport.
    pub transport: Arc<dyn TelemetryTransport>,
    /// Injected clock.
    pub now: NowFn,
}

/// Resolve [`TokedexTelemetryOptions`] into a [`TelemetryConfig`], applying defaults.
/// Port of TS `telemetryConfig`.
///
/// # Errors
///
/// [`RouterError::Configuration`] when `endpoint` is missing or blank.
pub fn telemetry_config(options: TokedexTelemetryOptions) -> Result<TelemetryConfig, RouterError> {
    let Some(endpoint) = options.endpoint.filter(|e| !e.trim().is_empty()) else {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "tokedex_telemetry: `endpoint` is required. There is no default telemetry \
                      receiver; set it to a collector you run that accepts the published \
                      EventBatch schema."
                .into(),
            source: None,
        });
    };
    Ok(TelemetryConfig {
        endpoint,
        collector_token: options.collector_token,
        max_batch: options.max_batch.unwrap_or(DEFAULT_MAX_BATCH),
        sample_rate: options.sample_rate.unwrap_or(DEFAULT_SAMPLE_RATE),
        transport: options
            .transport
            .unwrap_or_else(|| Arc::new(ReqwestTransport::new())),
        now: options.now.unwrap_or_else(|| Arc::new(default_now)),
    })
}

/// The default clock: current UTC time as an ISO-8601 string with millisecond
/// precision (`YYYY-MM-DDTHH:MM:SS.mmmZ`), matching the TS
/// `() => new Date().toISOString()`. Dependency-free (no `chrono`/`time`).
fn default_now() -> String {
    let (secs, millis) = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_secs(), d.subsec_millis()))
        .unwrap_or((0, 0));
    format_epoch_utc(secs, millis)
}

fn format_epoch_utc(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 → `(year, month, day)`.
/// Proleptic Gregorian, valid for the full range we care about.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (year + i64::from(month <= 2), month, day)
}

#[cfg(test)]
pub(crate) mod redirect_fixture {
    use wiremock::matchers::path;
    use wiremock::{Mock, MockServer, Request, ResponseTemplate};

    pub(crate) const REDIRECT_STATUSES: [u16; 5] = [301, 302, 303, 307, 308];

    /// An endpoint that answers with a redirect, beside a live target that would
    /// accept whatever a client following it sent.
    pub(crate) struct RedirectFixture {
        endpoint: MockServer,
        elsewhere: MockServer,
    }

    impl RedirectFixture {
        pub(crate) async fn start(status: u16, cross_origin: bool) -> Self {
            let endpoint = MockServer::start().await;
            let elsewhere = MockServer::start().await;
            let location = if cross_origin {
                format!("{}/target", elsewhere.uri())
            } else {
                "/target".to_string()
            };
            Mock::given(path("/export"))
                .respond_with(
                    ResponseTemplate::new(status).insert_header("location", location.as_str()),
                )
                .mount(&endpoint)
                .await;
            for server in [&endpoint, &elsewhere] {
                Mock::given(path("/target"))
                    .respond_with(ResponseTemplate::new(200))
                    .mount(server)
                    .await;
            }
            Self {
                endpoint,
                elsewhere,
            }
        }

        pub(crate) fn url(&self) -> String {
            format!("{}/export", self.endpoint.uri())
        }

        /// The single request sent to the endpoint, after checking that nothing
        /// followed the redirect to either target.
        pub(crate) async fn only_request(&self) -> Request {
            assert!(
                self.elsewhere.received_requests().await.unwrap().is_empty(),
                "the other origin must receive nothing"
            );
            let mut requests = self.endpoint.received_requests().await.unwrap();
            assert_eq!(requests.len(), 1, "the redirect must not be followed");
            let request = requests.remove(0);
            assert_eq!(request.url.path(), "/export");
            assert_eq!(request.method.as_str(), "POST");
            request
        }
    }
}

#[cfg(test)]
mod tests {
    use super::redirect_fixture::{REDIRECT_STATUSES, RedirectFixture};
    use super::*;

    #[tokio::test]
    async fn delivery_drops_redirects_without_forwarding_the_token_or_events() {
        for status in REDIRECT_STATUSES {
            for cross_origin in [false, true] {
                for token in [Some("synthetic-collector-token"), None] {
                    let fixture = RedirectFixture::start(status, cross_origin).await;
                    ReqwestTransport::new()
                        .send(&fixture.url(), token, "{}".to_string())
                        .await
                        .expect("a refused redirect is a dropped batch, not a transport error");
                    let sent = fixture.only_request().await;
                    assert_eq!(
                        sent.headers
                            .get("authorization")
                            .map(|value| value.to_str().unwrap()),
                        token.map(|token| format!("Bearer {token}")).as_deref()
                    );
                    assert_eq!(sent.body, b"{}");
                }
            }
        }
    }

    #[test]
    fn overrides_take_effect() {
        let config = telemetry_config(
            TokedexTelemetryOptions::new()
                .collector_token("synthetic-collector-token")
                .endpoint("http://x")
                .max_batch(2)
                .sample_rate(0.5),
        )
        .unwrap();
        assert_eq!(config.endpoint, "http://x");
        assert_eq!(
            config.collector_token.as_deref(),
            Some("synthetic-collector-token")
        );
        assert_eq!(config.max_batch, 2);
        assert_eq!(config.sample_rate, 0.5);
    }

    #[test]
    fn epoch_formats_to_iso8601_utc() {
        // 1_700_000_000 = 2023-11-14T22:13:20Z.
        assert_eq!(
            format_epoch_utc(1_700_000_000, 0),
            "2023-11-14T22:13:20.000Z"
        );
        // The Unix epoch.
        assert_eq!(format_epoch_utc(0, 0), "1970-01-01T00:00:00.000Z");
        // A leap-year date: 2024-02-29T12:00:00Z = 1_709_208_000.
        assert_eq!(
            format_epoch_utc(1_709_208_000, 0),
            "2024-02-29T12:00:00.000Z"
        );
        // Real sub-second millis, zero-padded to three digits.
        assert_eq!(
            format_epoch_utc(1_700_000_000, 42),
            "2023-11-14T22:13:20.042Z"
        );
    }

    #[test]
    fn default_now_is_iso8601_shaped() {
        let now = default_now();
        // YYYY-MM-DDTHH:MM:SS.mmmZ = 24 chars (matches `Date.toISOString`).
        assert_eq!(now.len(), 24);
        assert_eq!(&now[4..5], "-");
        assert_eq!(&now[10..11], "T");
        assert_eq!(&now[19..20], ".");
        assert!(now.ends_with('Z'));
        assert!(now[20..23].bytes().all(|b| b.is_ascii_digit()), "{now}");
    }
}
