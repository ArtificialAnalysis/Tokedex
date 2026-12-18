//! Workload identity federation: a first-party deployment's principal is
//! exchanged for a short-lived provider token, sent as `Authorization: Bearer`.
//!
//! Held to `conformance/vectors/workload-identity/minting.json`, whose note
//! states every rule. A token is served until its soft deadline; then the
//! source is read again and its token exchanged, behind the request while the
//! held token is still valid, even when the identity token is unchanged. Only a
//! single-use exchange keeps the held token while its identity token is
//! unchanged, since that identity token cannot be sent again. Without a valid token, every
//! attempt exchanges, no sooner than ten seconds after the last, and until
//! then the last attempt's failure answers again. Concurrent requests share
//! one exchange. An upstream refusal of a minted token never evicts it.
use crate::aws_sigv4::AwsCredentials;
use crate::config::{Clock, IdentitySource};
use crate::oauth::{Failure as ExchangeFailure, post_token_request};
use base64::Engine as _;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokedex_core::errors::{ConfigurationErrorSubkind, RouterError};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpTransport, abort_error};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

/// The reviewed exchanges a principal can name.
// Each variant is its exchange's wire name.
#[allow(clippy::enum_variant_names)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Exchange {
    OpenAiTokenExchange,
    AnthropicJwtBearer,
    EntraClientAssertion,
    AwsWebIdentity,
    GoogleSts,
}

impl Exchange {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::OpenAiTokenExchange => "openai-token-exchange",
            Self::AnthropicJwtBearer => "anthropic-jwt-bearer",
            Self::AwsWebIdentity => "aws-web-identity",
            Self::GoogleSts => "google-sts",
            Self::EntraClientAssertion => "entra-client-assertion",
        }
    }
    // Each id beside `source`, by its principal field name, and the token request field it is sent as.
    fn required(self) -> &'static [(&'static str, &'static str)] {
        match self {
            // https://developers.openai.com/api/reference/workload-identity-federation
            Self::OpenAiTokenExchange => &[
                ("identityProviderId", "identity_provider_id"),
                ("serviceAccountId", "service_account_id"),
            ],
            // https://platform.claude.com/docs/en/manage-claude/wif-reference
            Self::AnthropicJwtBearer => &[
                ("organizationId", "organization_id"),
                ("federationRuleId", "federation_rule_id"),
            ],
            Self::GoogleSts => &[
                ("projectNumber", "projectNumber"),
                ("poolId", "poolId"),
                ("providerId", "providerId"),
            ],
            // https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow; the tenant id goes in the token endpoint's path.
            Self::AwsWebIdentity => &[("roleArn", "RoleArn")],
            Self::EntraClientAssertion => &[("tenantId", "tenant"), ("clientId", "client_id")],
        }
    }
    fn optional(self) -> &'static [(&'static str, &'static str)] {
        match self {
            // openai-node sends client_id where the identity provider requires one.
            Self::OpenAiTokenExchange => &[("clientId", "client_id")],
            Self::AnthropicJwtBearer => &[
                ("serviceAccountId", "service_account_id"),
                ("workspaceId", "workspace_id"),
            ],
            Self::AwsWebIdentity => &[("roleSessionName", "RoleSessionName")],
            Self::GoogleSts => &[("serviceAccountEmail", "serviceAccountEmail")],
            Self::EntraClientAssertion => &[],
        }
    }
    // A field that goes into a URL has its own, narrower pattern.
    fn guid_field(self, name: &str) -> bool {
        matches!(self, Self::EntraClientAssertion) && matches!(name, "tenantId" | "clientId")
    }
    fn fields(self) -> impl Iterator<Item = &'static (&'static str, &'static str)> {
        self.required().iter().chain(self.optional())
    }
    // Refresh skew before the hard deadline, at most half the token's lifetime:
    // OpenAI's own SDK refreshes 1200 s early, and Entra takes the same. Anthropic refreshes at half its
    // token's life, so a failed refresh still meets the next rotation of a
    // single-use identity token.
    fn refresh_skew_ms(self) -> Option<i128> {
        match self {
            Self::OpenAiTokenExchange
            | Self::EntraClientAssertion
            | Self::AwsWebIdentity
            | Self::GoogleSts => Some(1_200_000),
            Self::AnthropicJwtBearer => None,
        }
    }
    // OpenAI documents at most an hour; Entra 60 to 90 minutes, so 24 h only bounds a bad answer.
    fn max_lifetime_ms(self) -> i128 {
        match self {
            Self::AwsWebIdentity | Self::GoogleSts => 12 * 3_600_000,
            Self::OpenAiTokenExchange => 3_600_000,
            Self::AnthropicJwtBearer | Self::EntraClientAssertion => 24 * 3_600_000,
        }
    }
    // Anthropic accepts an identity token carrying a `jti` once per issuer.
    fn single_use(self) -> bool {
        matches!(self, Self::AnthropicJwtBearer)
    }
}

/// A first-party provider's reviewed workload identity binding.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Binding {
    pub(crate) provider_id: &'static str,
    /// The reviewed origin. Google STS also admits the global Vertex template.
    pub(crate) origin: &'static str,
    pub(crate) token_endpoint: &'static str,
    /// The binding that holds the principal, a JSON object.
    pub(crate) reference: &'static str,
    pub(crate) federation: Federation,
}

/// The exchange a binding's token endpoint runs, with what only that exchange needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Federation {
    AwsWebIdentity,
    OpenAiTokenExchange,
    AnthropicJwtBearer {
        /// The `anthropic-beta` value Anthropic requires on API calls made with a minted token.
        anthropic_beta: &'static str,
    },
    GoogleSts {
        scope: &'static str,
        global_origin: &'static str,
    },
    /// The token endpoint holds `{tenantId}`, which the principal's tenant id fills.
    EntraClientAssertion {
        /// The scope the minted token is for. Deployments with one scope share a token.
        scope: &'static str,
    },
}

impl Federation {
    pub(crate) fn exchange(self) -> Exchange {
        match self {
            Self::AwsWebIdentity => Exchange::AwsWebIdentity,
            Self::OpenAiTokenExchange => Exchange::OpenAiTokenExchange,
            Self::AnthropicJwtBearer { .. } => Exchange::AnthropicJwtBearer,
            Self::GoogleSts { .. } => Exchange::GoogleSts,
            Self::EntraClientAssertion { .. } => Exchange::EntraClientAssertion,
        }
    }
    pub(crate) fn scope(self) -> Option<&'static str> {
        match self {
            Self::EntraClientAssertion { scope } | Self::GoogleSts { scope, .. } => Some(scope),
            Self::AwsWebIdentity | Self::OpenAiTokenExchange | Self::AnthropicJwtBearer { .. } => {
                None
            }
        }
    }
}

// Microsoft Entra: client credentials with a federated client assertion. The v1 API and Claude in Microsoft Foundry
// both take an Entra token for https://ai.azure.com/.default as a Bearer token:
// https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle,
// https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
const fn entra(origin: &'static str) -> Binding {
    Binding {
        provider_id: "azure",
        origin,
        token_endpoint: "https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token",
        reference: "AZURE_WORKLOAD_IDENTITY",
        federation: Federation::EntraClientAssertion {
            scope: "https://ai.azure.com/.default",
        },
    }
}

const fn bedrock(origin: &'static str) -> Binding {
    Binding {
        provider_id: "amazon-bedrock",
        origin,
        token_endpoint: "https://sts.{region}.amazonaws.com/",
        reference: "AWS_BEDROCK_WORKLOAD_IDENTITY",
        federation: Federation::AwsWebIdentity,
    }
}

const VERTEX: Binding = Binding {
    provider_id: "vertex",
    origin: crate::vertex_hosts::REGIONAL_ORIGIN,
    token_endpoint: "https://sts.googleapis.com/v1/token",
    reference: "VERTEX_WORKLOAD_IDENTITY",
    federation: Federation::GoogleSts {
        scope: crate::vertex_hosts::SCOPE,
        global_origin: crate::vertex_hosts::GLOBAL_ORIGIN,
    },
};

/// The reviewed bindings, by trusted implementation. Azure: one Entra token
/// serves the Foundry resource's Chat, Responses and Messages routes.
pub(crate) const BINDINGS: [(&str, Binding); 13] = [
    (
        "openai.direct",
        Binding {
            provider_id: "openai",
            origin: "https://api.openai.com",
            token_endpoint: "https://auth.openai.com/oauth/token",
            reference: "OPENAI_WORKLOAD_IDENTITY",
            federation: Federation::OpenAiTokenExchange,
        },
    ),
    (
        "anthropic.direct",
        Binding {
            provider_id: "anthropic",
            origin: "https://api.anthropic.com",
            token_endpoint: "https://api.anthropic.com/v1/oauth/token",
            reference: "ANTHROPIC_WORKLOAD_IDENTITY",
            federation: Federation::AnthropicJwtBearer {
                anthropic_beta: "oauth-2025-04-20",
            },
        },
    ),
    ("google.vertex", VERTEX),
    ("anthropic.vertex", VERTEX),
    (crate::vertex_hosts::CHAT_IMPLEMENTATION, VERTEX),
    (
        "azure.openai-compatible",
        entra("https://{resource}.services.ai.azure.com/openai"),
    ),
    (
        "azure.responses",
        entra("https://{resource}.services.ai.azure.com/openai"),
    ),
    (
        "azure.messages",
        entra("https://{resource}.services.ai.azure.com/anthropic"),
    ),
    (
        "amazon-bedrock.converse",
        bedrock("https://bedrock-runtime.{region}.amazonaws.com"),
    ),
    (
        "amazon-bedrock.messages",
        bedrock("https://bedrock-runtime.{region}.amazonaws.com"),
    ),
    (
        "amazon-bedrock-runtime.responses",
        bedrock("https://bedrock-runtime.{region}.amazonaws.com/openai"),
    ),
    (
        "amazon-bedrock-runtime.chat-completions",
        bedrock("https://bedrock-runtime.{region}.amazonaws.com/openai"),
    ),
    (
        "amazon-bedrock.openai-compatible",
        bedrock("https://bedrock-mantle.{region}.api.aws"),
    ),
];

/// The reviewed workload identity of a deployment: only a first-party trusted
/// implementation's own Provider at its reviewed origin has one.
pub(crate) fn binding_of(deployment: &Value) -> Option<&'static Binding> {
    BINDINGS
        .iter()
        .find(|(implementation, _)| deployment["trustedImplementationId"] == *implementation)
        .map(|(_, binding)| binding)
        .filter(|binding| {
            deployment["providerId"] == binding.provider_id
                && (deployment["providerApiOrigin"] == binding.origin
                    || matches!(binding.federation, Federation::GoogleSts { global_origin, .. } if deployment["providerApiOrigin"] == global_origin))
        })
}

/// A parsed principal: the ids its exchange reads, and its identity source.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Principal {
    region: Option<String>,
    pub(crate) exchange: Exchange,
    pub(crate) source: String,
    /// The ids by the principal's own field names, in schema order.
    pub(crate) ids: Vec<(&'static str, String)>,
}

fn valid_id(value: &str) -> bool {
    (1..=256).contains(&value.len()) && value.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn google_field(name: &str, value: &str) -> bool {
    // User-managed, Compute Engine default and App Engine default accounts.
    static EMAIL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam",
            r"|[0-9]{1,20}-compute@developer|[a-z][a-z0-9-]{4,28}[a-z0-9]@appspot)\.gserviceaccount\.com$"
        )).expect("service account email pattern")
    });
    match name {
        "projectNumber" => {
            (1..=20).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
        }
        "poolId" | "providerId" => {
            (4..=32).contains(&value.len())
                && !value.starts_with("gcp-")
                && value
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        }
        "serviceAccountEmail" => EMAIL.is_match(value),
        _ => false,
    }
}

fn valid_guid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, b)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn valid_source(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes.iter().enumerate().all(|(index, b)| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || (index > 0 && matches!(b, b'.' | b'_' | b'-'))
        })
}

/// Reads a principal, or says why it is refused. The reason names only the
/// schema's own fields, never a key or value the writer supplied.
pub(crate) fn parse_principal(exchange: Exchange, text: &str) -> Result<Principal, String> {
    let Ok(Value::Object(record)) = serde_json::from_str::<Value>(text) else {
        return Err("the workload identity principal is not one JSON object".to_owned());
    };
    let names: Vec<&'static str> = std::iter::once("source")
        .chain(exchange.fields().map(|(name, _)| *name))
        .collect();
    if record.keys().any(|key| !names.contains(&key.as_str())) {
        return Err(format!(
            "the workload identity principal has a field it does not read; it reads {}",
            names.join(", ")
        ));
    }
    for name in std::iter::once("source").chain(exchange.required().iter().map(|(name, _)| *name)) {
        if !record.contains_key(name) {
            return Err(format!("the workload identity principal needs {name}"));
        }
    }
    let mut source = String::new();
    let mut ids = Vec::new();
    for name in names {
        let Some(field) = record.get(name) else {
            continue;
        };
        let value = field
            .as_str()
            .filter(|value| {
                if name == "source" {
                    valid_source(value)
                } else if exchange == Exchange::AwsWebIdentity {
                    crate::aws_sts::valid_id(name, value)
                } else if exchange == Exchange::GoogleSts {
                    google_field(name, value)
                } else if exchange.guid_field(name) {
                    valid_guid(value)
                } else {
                    valid_id(value)
                }
            })
            .ok_or_else(|| format!("the workload identity principal's {name} is not valid"))?;
        if name == "source" {
            value.clone_into(&mut source);
        } else {
            ids.push((name, value.to_owned()));
        }
    }
    Ok(Principal {
        region: None,
        exchange,
        source,
        ids,
    })
}

// The whole mint, the source read and the exchange together.
const MINT_TIMEOUT_MS: u64 = 30_000;
// The hard deadline is this long before the provider's own expiry.
const EXPIRY_MARGIN_MS: i128 = 30_000;
// A failed exchange or source read is not tried again sooner than this, and a valid token's source is checked no more often.
const RETRY_INTERVAL_MS: u64 = 10_000;
// Unexpired identity tokens a single-use source may have exchanged; past this the source fails closed.
const MAX_SPENT_PER_SOURCE: usize = 64;
// A spent identity token is remembered this long past its `exp`, for the issuer's clock skew.
const SPENT_SKEW_MS: f64 = 300_000.0;
const MAX_ENTRIES: usize = 256;
const MAX_ASSERTION_BYTES: usize = 16 * 1024;
const MAX_SAFE_INTEGER: i128 = 9_007_199_254_740_991;

fn configuration(message: impl Into<String>) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: message.into(),
        source: None,
    }
}

#[derive(Clone)]
enum Failure {
    Configuration(String),
    Exchange(ExchangeFailure),
}

impl Failure {
    fn error(self) -> RouterError {
        match self {
            Self::Configuration(message) => configuration(message),
            Self::Exchange(failure) => failure.error(),
        }
    }
}

#[derive(Clone)]
enum Credential {
    Bearer(String),
    Aws(AwsCredentials),
}

#[derive(Clone)]
struct Minted {
    credential: Credential,
    soft_at: u64,
    hard_at: u64,
    // The digest of the identity token this one was minted from.
    from: String,
}

// A refresh's result, with the identity token it read so a request that waited on it can register it as sensitive.
#[derive(Clone)]
struct Outcome {
    result: Result<Minted, Failure>,
    assertion: Option<Arc<Zeroizing<String>>>,
    intermediate: Option<Arc<Zeroizing<String>>>,
}

type Pending = watch::Receiver<Option<Outcome>>;

#[derive(Default)]
struct Entry {
    token: Option<Minted>,
    pending: Option<Pending>,
    // While a valid token is held past its soft deadline: when its source is next checked.
    next_check_at: u64,
    // After a failure: when the next attempt may start, and the failure answered until then.
    retry_at: u64,
    failure: Option<Failure>,
}

#[derive(Default)]
struct State {
    entries: BTreeMap<String, Arc<Mutex<Entry>>>,
    // For a single-use exchange: each source's identity tokens (by digest) that were
    // accepted, or whose exchange had no answer, until they expire.
    spent: BTreeMap<String, BTreeMap<String, f64>>,
}

struct Inner {
    sources: BTreeMap<String, IdentitySource>,
    transport: Arc<dyn HttpTransport>,
    now: Clock,
    state: Mutex<State>,
    in_flight: Mutex<Vec<JoinHandle<()>>>,
}

/// Mints and caches provider tokens for principals. One per engine, so a
/// configuration change never mints again.
#[derive(Clone)]
pub(crate) struct Minter(Arc<Inner>);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

// How a refresh that ended without an outcome fails: as a `read` that throws does.
const UNSETTLED: ExchangeFailure = ExchangeFailure::SourceUnavailable;

// Settles the entry of a refresh task that ends without an outcome (a panic in
// the caller's `read`, or its runtime dropped while it ran), so the next attempt
// starts once the retry is due instead of waiting on it for good. A task dropped
// before its first poll never builds this; the request that finds its channel
// closed settles the entry instead.
struct Unsettled {
    minter: Minter,
    entry: Option<Arc<Mutex<Entry>>>,
    pending: Pending,
}

impl Drop for Unsettled {
    fn drop(&mut self) {
        if let Some(entry) = self.entry.take() {
            self.minter.settle_unsettled(&entry, &self.pending);
        }
    }
}

struct Refreshed {
    result: Result<Minted, Failure>,
    // When the exchange was sent, or would have been.
    sent_at: Option<u64>,
    assertion: Option<Arc<Zeroizing<String>>>,
    intermediate: Option<Arc<Zeroizing<String>>>,
}

impl Minter {
    pub(crate) fn new(
        sources: BTreeMap<String, IdentitySource>,
        transport: Arc<dyn HttpTransport>,
        now: Clock,
    ) -> Self {
        Self(Arc::new(Inner {
            sources,
            transport,
            now,
            state: Mutex::default(),
            in_flight: Mutex::default(),
        }))
    }

    fn now(&self) -> u64 {
        (self.0.now)()
    }

    fn bound(&self, source: &str, binding: &str) -> bool {
        self.0
            .sources
            .get(source)
            .is_some_and(|declared| declared.binding == binding)
    }

    /// Whether this principal parses and names a source bound to its binding. Reads no token.
    pub(crate) fn admits(&self, binding: &Binding, principal: &str) -> bool {
        parse_principal(binding.federation.exchange(), principal)
            .is_ok_and(|principal| self.bound(&principal.source, binding.reference))
    }

    /// Resolves once every refresh now in flight, including one running behind a request, has finished.
    #[cfg(test)]
    pub(crate) async fn settled(&self) {
        loop {
            let handles = std::mem::take(&mut *lock(&self.0.in_flight));
            if handles.is_empty() {
                return;
            }
            for handle in handles {
                let _ = handle.await;
            }
        }
    }

    /// A minted token for the principal, from the cache while it is fresh.
    /// `scope` is the tenant, provider tenant, credential reference and candidate.
    pub(crate) async fn token(
        &self,
        binding: &'static Binding,
        scope: [&str; 4],
        principal: &str,
        context: &RequestContext,
        sensitive: &mut Vec<String>,
    ) -> Result<String, RouterError> {
        match self
            .issue(binding, scope, principal, None, context, sensitive)
            .await?
        {
            Credential::Bearer(token) => {
                sensitive.push(token.clone());
                Ok(token)
            }
            Credential::Aws(_) => Err(configuration("invalid bearer credential")),
        }
    }

    pub(crate) async fn aws(
        &self,
        binding: &'static Binding,
        scope: [&str; 4],
        principal: &str,
        region: &str,
        context: &RequestContext,
        sensitive: &mut Vec<String>,
    ) -> Result<AwsCredentials, RouterError> {
        if !crate::aws_sts::public_region(region)
            || binding.federation != Federation::AwsWebIdentity
        {
            return Err(configuration("invalid STS endpoint"));
        }
        match self
            .issue(binding, scope, principal, Some(region), context, sensitive)
            .await?
        {
            Credential::Aws(session) => {
                sensitive.push(session.access_key_id.clone());
                sensitive.push(session.secret_access_key.clone());
                sensitive.extend(session.session_token.clone());
                Ok(session)
            }
            Credential::Bearer(_) => Err(configuration("invalid STS credential")),
        }
    }

    async fn issue(
        &self,
        binding: &'static Binding,
        scope: [&str; 4],
        principal: &str,
        region: Option<&str>,
        context: &RequestContext,
        sensitive: &mut Vec<String>,
    ) -> Result<Credential, RouterError> {
        if context.cancel.is_cancelled() {
            return Err(abort_error("request-authorization", ""));
        }
        let mut principal =
            parse_principal(binding.federation.exchange(), principal).map_err(configuration)?;
        if (binding.federation == Federation::AwsWebIdentity) != region.is_some() {
            return Err(configuration("invalid credential kind"));
        }
        principal.region = region.map(str::to_owned);
        if !self.bound(&principal.source, binding.reference) {
            return Err(configuration(format!(
                "workload identity source {} is not bound to {}",
                principal.source, binding.reference
            )));
        }
        // The parsed principal, so one principal written compact or formatted is one entry.
        let identity = json!([principal.exchange.name(), principal.source, principal.ids]);
        let key = json!([
            scope,
            binding.federation.exchange().name(),
            binding.token_endpoint,
            region,
            binding.federation.scope(),
            binding.reference,
            digest(&identity.to_string())
        ])
        .to_string();
        let entry = self.entry(key)?;
        let mut receive = {
            let mut state = lock(&entry);
            let at = self.now();
            let current = state.token.clone().filter(|token| at < token.hard_at);
            if let Some(token) = &current
                && at < token.soft_at
            {
                return Ok(token.credential.clone());
            }
            if let Some(pending) = state.pending.clone() {
                if let Some(token) = current {
                    return Ok(token.credential);
                }
                pending
            } else if let Some(token) = current {
                // The refresh runs behind this request; the held token answers it.
                if at >= state.next_check_at && at >= state.retry_at {
                    state.next_check_at = at + RETRY_INTERVAL_MS;
                    self.start(binding, principal, &entry, &mut state);
                }
                return Ok(token.credential);
            } else {
                // No valid token: the last failure answers until its retry is due, so a Group fails over on its class.
                if at < state.retry_at
                    && let Some(failure) = &state.failure
                {
                    return Err(failure.clone().error());
                }
                self.start(binding, principal, &entry, &mut state)
            }
        };
        loop {
            if let Some(outcome) = receive.borrow_and_update().clone() {
                if let Some(assertion) = &outcome.assertion {
                    sensitive.push(assertion.as_str().to_owned());
                }
                if let Some(intermediate) = &outcome.intermediate {
                    sensitive.push(intermediate.as_str().to_owned());
                }
                return outcome.result.map_err(Failure::error).and_then(|token| {
                    if token.hard_at > self.now() {
                        Ok(token.credential)
                    } else {
                        Err(ExchangeFailure::Malformed.error())
                    }
                });
            }
            tokio::select! {
                biased;
                () = context.cancel.cancelled() => return Err(abort_error("request-authorization", "")),
                changed = receive.changed() => if changed.is_err() {
                    self.settle_unsettled(&entry, &receive);
                    return Err(Failure::Exchange(UNSETTLED).error());
                },
            }
        }
    }

    // Fails a refresh that ended without an outcome, once, if it is still the entry's pending one.
    fn settle_unsettled(&self, entry: &Mutex<Entry>, pending: &Pending) {
        let mut state = lock(entry);
        if state
            .pending
            .as_ref()
            .is_some_and(|current| current.same_channel(pending))
        {
            state.pending = None;
            state.failure = Some(Failure::Exchange(UNSETTLED));
            state.retry_at = self.now() + RETRY_INTERVAL_MS;
        }
    }

    fn entry(&self, key: String) -> Result<Arc<Mutex<Entry>>, RouterError> {
        let mut state = lock(&self.0.state);
        if let Some(entry) = state.entries.get(&key) {
            return Ok(entry.clone());
        }
        if state.entries.len() >= MAX_ENTRIES {
            let at = self.now();
            // Only an expired, idle entry is ever evicted.
            state.entries.retain(|_, entry| {
                let entry = lock(entry);
                entry.pending.is_some() || entry.token.as_ref().is_some_and(|t| t.hard_at > at)
            });
            if state.entries.len() >= MAX_ENTRIES {
                return Err(configuration("workload identity token cache is full"));
            }
        }
        let entry = Arc::new(Mutex::new(Entry::default()));
        state.entries.insert(key, entry.clone());
        Ok(entry)
    }

    // Starts one refresh as its own task, so it finishes whether or not the request that started it waits.
    fn start(
        &self,
        binding: &'static Binding,
        principal: Principal,
        entry: &Arc<Mutex<Entry>>,
        state: &mut Entry,
    ) -> Pending {
        let (send, receive) = watch::channel(None);
        state.pending = Some(receive.clone());
        let minter = self.clone();
        let entry = entry.clone();
        let task = tokio::spawn(async move {
            let mut unsettled = Unsettled {
                minter: minter.clone(),
                entry: Some(entry.clone()),
                pending: send.subscribe(),
            };
            let refreshed = minter.refresh(binding, &principal, &entry).await;
            unsettled.entry = None;
            {
                let mut state = lock(&entry);
                state.pending = None;
                match &refreshed.result {
                    Ok(token) => {
                        state.failure = None;
                        state.retry_at = 0;
                        state.token = Some(token.clone());
                    }
                    Err(failure) => {
                        state.failure = Some(failure.clone());
                        state.retry_at =
                            refreshed.sent_at.unwrap_or_else(|| minter.now()) + RETRY_INTERVAL_MS;
                    }
                }
            }
            let _ = send.send(Some(Outcome {
                result: refreshed.result,
                assertion: refreshed.assertion,
                intermediate: refreshed.intermediate,
            }));
        });
        let mut in_flight = lock(&self.0.in_flight);
        in_flight.retain(|handle| !handle.is_finished());
        in_flight.push(task);
        receive
    }

    async fn refresh(
        &self,
        binding: &Binding,
        principal: &Principal,
        entry: &Mutex<Entry>,
    ) -> Refreshed {
        let deadline = self.now() + MINT_TIMEOUT_MS;
        let remaining = |at: u64| Duration::from_millis(deadline.saturating_sub(at));
        let failed = |failure: ExchangeFailure, sent_at, assertion| Refreshed {
            result: Err(Failure::Exchange(failure)),
            sent_at,
            assertion,
            intermediate: None,
        };
        let Some(source) = self.0.sources.get(&principal.source) else {
            return failed(ExchangeFailure::SourceUnavailable, None, None);
        };
        let read = match tokio::time::timeout(remaining(self.now()), (source.read)()).await {
            Err(_) => return failed(ExchangeFailure::Timeout, None, None),
            Ok(None) => return failed(ExchangeFailure::SourceUnavailable, None, None),
            Ok(Some(read)) => Zeroizing::new(read),
        };
        let trimmed = read.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if trimmed.is_empty()
            || trimmed.len() > MAX_ASSERTION_BYTES
            || trimmed
                .chars()
                .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '\u{feff}')
        {
            return failed(ExchangeFailure::SourceUnavailable, None, None);
        }
        let assertion = Arc::new(Zeroizing::new(trimmed.to_owned()));
        drop(read);
        let from = digest(&assertion);
        let single_use = binding.federation.exchange().single_use();
        // A single-use exchange cannot send this identity token again, so the token it minted is kept.
        if single_use
            && let Some(held) = lock(entry).token.clone()
            && held.from == from
            && self.now() < held.hard_at
        {
            return Refreshed {
                result: Ok(held),
                sent_at: None,
                assertion: Some(assertion),
                intermediate: None,
            };
        }
        let mut sent_at = self.now();
        if sent_at >= deadline {
            return failed(ExchangeFailure::Timeout, Some(sent_at), Some(assertion));
        }
        if single_use {
            let mut state = lock(&self.0.state);
            let at = self.now() as f64;
            let used = state.spent.entry(principal.source.clone()).or_default();
            used.retain(|_, until| *until > at);
            if used.contains_key(&from) {
                return failed(
                    ExchangeFailure::IdentityTokenSpent,
                    Some(sent_at),
                    Some(assertion),
                );
            }
            if used.len() >= MAX_SPENT_PER_SOURCE {
                return Refreshed {
                    result: Err(Failure::Configuration(format!(
                        "workload identity source {} has too many unexpired exchanged tokens",
                        principal.source
                    ))),
                    sent_at: Some(sent_at),
                    assertion: Some(assertion),
                    intermediate: None,
                };
            }
            // Reserved before it is sent, so no other principal on this source sends it meanwhile.
            used.insert(from.clone(), spent_until(&assertion));
        }
        let (url, headers, body) = request(binding, principal, &assertion);
        let mut result = match post_token_request(
            self.0.transport.clone(),
            &url,
            headers,
            body,
            remaining(sent_at),
            match binding.federation.exchange() {
                Exchange::EntraClientAssertion => Some(crate::oauth::oauth_error),
                Exchange::AwsWebIdentity => Some(crate::aws_sts::error),
                _ => None,
            },
        )
        .await
        {
            Ok(_) if self.now() >= deadline => Err(ExchangeFailure::Timeout),
            Ok(bytes) => minted(
                &bytes,
                binding.federation.exchange(),
                from.clone(),
                sent_at,
                self.now(),
                false,
            ),
            Err(failure) => Err(failure),
        };
        let mut intermediate = None;
        if let Federation::GoogleSts { scope, .. } = binding.federation
            && let Some((_, email)) = principal
                .ids
                .iter()
                .find(|(name, _)| *name == "serviceAccountEmail")
            && let Ok(token) = &mut result
        {
            // Only IAM sees the STS bearer. It never enters the token cache.
            let Credential::Bearer(access_token) = &mut token.credential else {
                return failed(ExchangeFailure::Malformed, Some(sent_at), Some(assertion));
            };
            let bearer = Arc::new(Zeroizing::new(std::mem::take(access_token)));
            let segment: String = url::form_urlencoded::byte_serialize(email.as_bytes()).collect();
            let url = format!(
                "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{segment}:generateAccessToken"
            );
            let headers = BTreeMap::from([
                ("content-type".to_owned(), "application/json".to_owned()),
                ("accept".to_owned(), "application/json".to_owned()),
                (
                    "authorization".to_owned(),
                    format!("Bearer {}", bearer.as_str()),
                ),
            ]);
            intermediate = Some(bearer);
            sent_at = self.now();
            result = if sent_at >= deadline {
                Err(ExchangeFailure::Timeout)
            } else {
                post_token_request(
                    self.0.transport.clone(),
                    &url,
                    headers,
                    json!({"scope": [scope]}),
                    remaining(sent_at),
                    None,
                )
                .await
                .and_then(|bytes| {
                    let now = self.now();
                    if now >= deadline {
                        return Err(ExchangeFailure::Timeout);
                    }
                    minted(
                        &bytes,
                        Exchange::GoogleSts,
                        from.clone(),
                        sent_at,
                        now,
                        true,
                    )
                })
            };
        }
        // Only an answer that refused it leaves the identity token unused; a lost or accepted exchange used it up.
        if single_use
            && matches!(
                result,
                Err(ExchangeFailure::Status(..) | ExchangeFailure::Redirect)
            )
            && let Some(used) = lock(&self.0.state).spent.get_mut(&principal.source)
        {
            used.remove(&from);
        }
        Refreshed {
            result: result.map_err(Failure::Exchange),
            sent_at: Some(sent_at),
            assertion: Some(assertion),
            intermediate,
        }
    }
}

// How long a spent identity token must be remembered: until its unverified `exp`, or for good when it has none.
fn spent_until(assertion: &str) -> f64 {
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    assertion
        .split('.')
        .nth(1)
        .and_then(|payload| {
            engine
                .decode(payload.replace('-', "+").replace('_', "/"))
                .ok()
        })
        .and_then(|bytes| serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)).ok())
        .and_then(|payload| payload.get("exp").and_then(Value::as_f64))
        .filter(|exp| exp.is_finite())
        .map_or(f64::INFINITY, |exp| exp * 1000.0 + SPENT_SKEW_MS)
}

// The betas Anthropic's SDK sends on the exchange.
const ANTHROPIC_OAUTH_BETA: &str = "oauth-2025-04-20";
const ANTHROPIC_FEDERATION_BETA: &str = "oidc-federation-2026-04-01";

fn request(
    binding: &Binding,
    principal: &Principal,
    assertion: &str,
) -> (String, BTreeMap<String, String>, Value) {
    let id = |name: &str| {
        principal
            .ids
            .iter()
            .find(|(field, _)| *field == name)
            .map_or("", |(_, id)| id.as_str())
    };
    let mut headers = BTreeMap::from([
        ("content-type".to_owned(), "application/json".to_owned()),
        ("accept".to_owned(), "application/json".to_owned()),
    ]);
    let mut body = match binding.federation {
        Federation::AwsWebIdentity => {
            headers.insert(
                "content-type".into(),
                "application/x-www-form-urlencoded".into(),
            );
            headers.insert("accept".into(), "application/xml".into());
            let session = match id("roleSessionName") {
                "" => "tokedex",
                name => name,
            };
            let form = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("Action", "AssumeRoleWithWebIdentity")
                .append_pair("Version", "2011-06-15")
                .append_pair("RoleArn", id("roleArn"))
                .append_pair("RoleSessionName", session)
                .append_pair("WebIdentityToken", assertion)
                .finish();
            let region = principal
                .region
                .as_deref()
                .expect("checked regional STS request");
            return (
                binding.token_endpoint.replace("{region}", region),
                headers,
                Value::String(form),
            );
        }
        Federation::GoogleSts { scope, .. } => {
            let audience = format!(
                "//iam.googleapis.com/projects/{}/locations/global/workloadIdentityPools/{}/providers/{}",
                id("projectNumber"),
                id("poolId"),
                id("providerId")
            );
            headers.insert(
                "content-type".into(),
                "application/x-www-form-urlencoded".into(),
            );
            let form = url::form_urlencoded::Serializer::new(String::new())
                .append_pair(
                    "grant_type",
                    "urn:ietf:params:oauth:grant-type:token-exchange",
                )
                .append_pair("audience", &audience)
                .append_pair("scope", scope)
                .append_pair(
                    "requested_token_type",
                    "urn:ietf:params:oauth:token-type:access_token",
                )
                .append_pair("subject_token", assertion)
                .append_pair("subject_token_type", "urn:ietf:params:oauth:token-type:jwt")
                .finish();
            return (
                binding.token_endpoint.to_owned(),
                headers,
                Value::String(form),
            );
        }
        Federation::EntraClientAssertion { scope } => {
            let tenant: String =
                url::form_urlencoded::byte_serialize(id("tenantId").as_bytes()).collect();
            headers.insert(
                "content-type".into(),
                "application/x-www-form-urlencoded".into(),
            );
            let form = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("client_id", id("clientId"))
                .append_pair("scope", scope)
                .append_pair("grant_type", "client_credentials")
                .append_pair(
                    "client_assertion_type",
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
                )
                .append_pair("client_assertion", assertion)
                .finish();
            return (
                binding.token_endpoint.replace("{tenantId}", &tenant),
                headers,
                Value::String(form),
            );
        }
        Federation::AnthropicJwtBearer { .. } => {
            headers.insert(
                "anthropic-beta".into(),
                [ANTHROPIC_OAUTH_BETA, ANTHROPIC_FEDERATION_BETA].join(","),
            );
            json!({"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion})
        }
        Federation::OpenAiTokenExchange => json!({
            "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
            "subject_token": assertion,
            "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
        }),
    };
    for (name, id) in &principal.ids {
        if let Some((_, wire)) = principal.exchange.fields().find(|(field, _)| field == name) {
            body[*wire] = Value::String(id.clone());
        }
    }
    (binding.token_endpoint.to_owned(), headers, body)
}

/// UTC RFC 3339 timestamps returned by identity services. Truncate fractions to milliseconds.
pub(crate) fn utc_expiry_ms(value: &str) -> Option<i128> {
    static UTC: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
        r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?Z$").unwrap()
    });
    let parts = UTC.captures(value)?;
    let number = |index: usize| parts[index].parse::<i128>().ok();
    let (year, month, day) = (number(1)?, number(2)?, number(3)?);
    let (hour, minute, second) = (number(4)?, number(5)?, number(6)?);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let lengths = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let m = usize::try_from(month - 1).ok()?;
    if year < 1 || day < 1 || day > *lengths.get(m)? || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let before = |y: i128| 365 * y + y / 4 - y / 100 + y / 400;
    let days = before(year - 1) - before(1969) + lengths[..m].iter().sum::<i128>() + day - 1;
    let fraction = parts.get(7).map_or("", |part| part.as_str());
    let ms = format!("{fraction:0<3}")[..3].parse::<i128>().ok()?;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + ms)
}

fn safe_integer(value: &Value) -> Option<i128> {
    let integer = match value.as_i64() {
        Some(integer) => i128::from(integer),
        None => {
            let float = value.as_f64()?;
            if float.fract() != 0.0 || float.abs() > MAX_SAFE_INTEGER as f64 {
                return None;
            }
            float as i128
        }
    };
    (integer.abs() <= MAX_SAFE_INTEGER).then_some(integer)
}

fn minted(
    bytes: &[u8],
    exchange: Exchange,
    from: String,
    sent_at: u64,
    now: u64,
    impersonated: bool,
) -> Result<Minted, ExchangeFailure> {
    let malformed = ExchangeFailure::Malformed;
    if exchange == Exchange::AwsWebIdentity {
        let (session, expiry) = crate::aws_sts::credentials(bytes).ok_or(malformed)?;
        return issued(
            Credential::Aws(session),
            expiry,
            exchange,
            from,
            i128::from(sent_at),
            now,
        );
    }
    let Ok(Value::Object(body)) = serde_json::from_slice::<Value>(bytes) else {
        return Err(malformed);
    };
    let sts = exchange == Exchange::GoogleSts && !impersonated;
    if sts
        && (!body.contains_key("token_type")
            || body.get("expires_in").and_then(safe_integer).is_none()
            || body
                .get("issued_token_type")
                .is_some_and(|value| value != "urn:ietf:params:oauth:token-type:access_token"))
    {
        return Err(malformed);
    }
    let access_token = body
        .get(if impersonated {
            "accessToken"
        } else {
            "access_token"
        })
        .and_then(Value::as_str)
        .filter(|token| {
            !token.is_empty()
                && token.len() <= if sts { 12 * 1024 } else { 8192 }
                && token.bytes().all(|b| (0x21..=0x7e).contains(&b))
        })
        .ok_or(malformed)?;
    if body.get("token_type").is_some_and(|kind| {
        !kind
            .as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
    }) {
        return Err(malformed);
    }
    let sent_at = i128::from(sent_at);
    let expiry = if impersonated {
        body.get("expireTime")
            .and_then(Value::as_str)
            .and_then(utc_expiry_ms)
    } else {
        expiry_of(&body, sent_at)
    }
    .ok_or(malformed)?;
    issued(
        Credential::Bearer(access_token.to_owned()),
        expiry,
        exchange,
        from,
        sent_at,
        now,
    )
}

fn issued(
    credential: Credential,
    expiry: i128,
    exchange: Exchange,
    from: String,
    sent_at: i128,
    now: u64,
) -> Result<Minted, ExchangeFailure> {
    let malformed = ExchangeFailure::Malformed;
    let hard_at = expiry.min(sent_at + exchange.max_lifetime_ms()) - EXPIRY_MARGIN_MS;
    // A token whose cut-off passed while it was being issued is never served.
    if hard_at <= i128::from(now) {
        return Err(malformed);
    }
    let half = (hard_at - sent_at) / 2;
    let soft_at = hard_at
        - exchange
            .refresh_skew_ms()
            .map_or(half, |skew| skew.min(half));
    Ok(Minted {
        credential,
        soft_at: u64::try_from(soft_at).map_err(|_| malformed)?,
        hard_at: u64::try_from(hard_at).map_err(|_| malformed)?,
        from,
    })
}

// The provider's expiry in milliseconds: the earlier of `expires_at` (seconds since the epoch) and `expires_in`.
fn expiry_of(body: &Map<String, Value>, sent_at: i128) -> Option<i128> {
    let absolute = body
        .get("expires_at")
        .and_then(safe_integer)
        .map(|at| at * 1000);
    let relative = body
        .get("expires_in")
        .and_then(safe_integer)
        .map(|within| sent_at + within * 1000);
    match (absolute, relative) {
        (Some(absolute), Some(relative)) => Some(absolute.min(relative)),
        (absolute, relative) => absolute.or(relative),
    }
}

/// What one request authorizes with: the binding, its scope and the principal read for it.
pub(crate) struct Authorization<'a> {
    pub(crate) binding: &'static Binding,
    /// The tenant, provider tenant, credential reference and candidate.
    pub(crate) scope: [&'a str; 4],
    pub(crate) principal: Option<String>,
    /// The static profile's key header, which a minted token replaces.
    pub(crate) profile_header: &'a str,
}

/// Which credential a Provider with a first-party workload identity authorizes with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WorkloadIdentityUse {
    /// The principal authorizes, and nothing else does. Otherwise the key does.
    pub(crate) principal: bool,
    /// A key is set but ignored, because a principal is set.
    pub(crate) key_ignored: bool,
}

/// Whether a principal is set: any non-empty value. A value of only whitespace
/// is set, and is refused as an invalid principal, so it never makes way for
/// the key.
pub(crate) fn principal_set(value: Option<&str>) -> bool {
    value.is_some_and(|value| !value.is_empty())
}

/// The one rule readiness and request authorization share: a principal that
/// is set ([`principal_set`]) is used, even where this host cannot mint for it,
/// and the key beside it is ignored, never a fallback. Without one, the key is used.
pub(crate) fn workload_identity_use(principal_set: bool, key_set: bool) -> WorkloadIdentityUse {
    WorkloadIdentityUse {
        principal: principal_set,
        key_ignored: principal_set && key_set,
    }
}

/// Authorizes a request with the binding's principal, when one is set: the
/// minted token is sent as `Authorization: Bearer` in place of the profile's
/// key header. Returns whether it did; without a principal the key is used.
/// A key set beside a principal is ignored: a principal that fails never falls
/// back to it. The principal, the identity token read for it and the minted
/// token are added to `sensitive`.
pub(crate) async fn authorize(
    minter: Option<&Minter>,
    authorization: Authorization<'_>,
    headers: &mut BTreeMap<String, String>,
    context: &RequestContext,
    sensitive: &mut Vec<String>,
) -> Result<bool, RouterError> {
    let Authorization {
        binding,
        scope,
        principal,
        profile_header,
    } = authorization;
    let Some(principal) = principal
        .filter(|principal| workload_identity_use(principal_set(Some(principal)), false).principal)
    else {
        return Ok(false);
    };
    let principal = Zeroizing::new(principal);
    let minter = minter.ok_or_else(|| {
        configuration("request authorization kind workload-identity is not installed on this host")
    })?;
    sensitive.push(principal.as_str().to_owned());
    let token = minter
        .token(binding, scope, &principal, context, sensitive)
        .await?;
    headers.retain(|name, _| {
        !name.eq_ignore_ascii_case("authorization") && !name.eq_ignore_ascii_case(profile_header)
    });
    headers.insert("authorization".into(), format!("Bearer {token}"));
    if let Federation::AnthropicJwtBearer { anthropic_beta } = binding.federation {
        merge_beta(headers, anthropic_beta);
    }
    Ok(true)
}

// Appends `beta` to the request's own `anthropic-beta` list, once.
fn merge_beta(headers: &mut BTreeMap<String, String>, beta: &str) {
    let name = headers
        .keys()
        .find(|name| name.eq_ignore_ascii_case("anthropic-beta"))
        .cloned();
    let mut betas: Vec<String> = name
        .and_then(|name| headers.remove(&name))
        .map(|list| {
            list.split(',')
                .map(str::trim)
                .filter(|existing| !existing.is_empty() && *existing != beta)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    betas.push(beta.to_owned());
    headers.insert("anthropic-beta".into(), betas.join(","));
}

#[cfg(test)]
#[path = "workload_identity_tests.rs"]
mod tests;
