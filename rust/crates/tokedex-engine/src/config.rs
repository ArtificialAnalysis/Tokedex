//! Public engine configuration and request/stream types.
use crate::continuation::ResponseContinuationStore;
use crate::error::EngineError;
use futures::Stream;
use serde_json::Value;
use std::pin::Pin;
use std::sync::Arc;
use tokedex_core::continuation::ContinuationLeaseStore;
use tokedex_core::ir::{CanonicalStreamEvent, SensitiveReference, SensitiveValueResolver};
use tokedex_core::provider::RequestContext;
use tokedex_core::provider_http::ApiKey;
use tokedex_core::transport::HttpTransport;

pub type CanonicalStream =
    Pin<Box<dyn Stream<Item = Result<CanonicalStreamEvent, EngineError>> + Send>>;
pub struct ServedEvent {
    pub event: CanonicalStreamEvent,
    pub fidelity: tokedex_core::ir::FidelityDecision,
}
pub type ServedStream = Pin<Box<dyn Stream<Item = Result<ServedEvent, EngineError>> + Send>>;
pub type CredentialLookup = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type LifecycleObserver = Arc<dyn tokedex_core::observers::Observer>;
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
/// The native protocol declared by an operator-owned text-and-tools endpoint.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum CustomProtocol {
    /// OpenAI Chat Completions, the default of [`CustomModel::new`].
    #[default]
    ChatCompletions,
    /// OpenAI Responses with explicit history and upstream storage disabled.
    Responses,
    /// Conservative Anthropic Messages, without model-derived thinking or cache authority.
    Messages {
        /// The installed Messages version, currently `2023-06-01`.
        api_version: String,
        /// Output token ceiling and omitted-call default; between 1 and 1,000,000.
        max_output_tokens: u32,
    },
    /// Gemini GenerateContent through a reviewed Google or Vertex provider.
    GoogleGenerateContent,
    /// Bedrock Converse through its reviewed Responses projection.
    BedrockConverse,
}

impl CustomProtocol {
    pub(super) fn dialect(&self) -> &'static str {
        match self {
            Self::ChatCompletions => "openai.chat-completions",
            Self::Responses => "openai.responses",
            Self::Messages { .. } => "anthropic.messages",
            Self::GoogleGenerateContent => "google.generate-content",
            Self::BedrockConverse => "bedrock.converse",
        }
    }

    pub(super) fn hosted_only(&self) -> bool {
        matches!(self, Self::GoogleGenerateContent | Self::BedrockConverse)
    }
}

/// An input beyond text a provider-hosted custom model accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CustomInput {
    Image,
    File,
}

impl CustomInput {
    pub(crate) fn capability(self) -> &'static str {
        match self {
            Self::Image => "input.image",
            Self::File => "input.file",
        }
    }
}

/// A model served beside the catalogue: on your own server, or on a catalogue provider.
///
/// [`CustomModel::new`] names a native server. [`CustomModel::on_provider`] names a
/// catalogue provider that serves a model the catalogue does not list: the model is
/// served through that provider's reviewed API using the account settings and
/// credentials the Router supplies to the catalogue provider.
#[derive(Clone, Debug)]
pub struct CustomModel {
    /// The ID calls name. Not blank, not `aa/…`, and not a catalogue model.
    pub model: String,
    /// The server's URL, with or without a trailing `/v1`. Empty for a provider-hosted model.
    pub base_url: String,
    /// The catalogue provider that serves it, in place of a server URL.
    pub provider: Option<String>,
    /// Inputs beyond text a provider-hosted model accepts.
    pub inputs: Vec<CustomInput>,
    /// The endpoint's native protocol. Unset, a model on a server speaks Chat
    /// Completions, and one on a provider speaks the provider's only API; a provider
    /// with several needs one set.
    pub protocol: Option<CustomProtocol>,
    /// The model name to send upstream. Defaults to `model`.
    pub upstream_model: Option<String>,
    /// The server's key. Messages uses `x-api-key`; other protocols use bearer auth.
    /// Without a key, no authentication header is sent.
    pub api_key: Option<ApiKey>,
    /// Whether `models()` lists it. It stays callable either way.
    pub listed: bool,
}
impl CustomModel {
    pub fn new(model: impl Into<String>, base_url: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            base_url: base_url.into(),
            provider: None,
            inputs: Vec::new(),
            protocol: None,
            upstream_model: None,
            api_key: None,
            listed: true,
        }
    }

    /// A model `provider` serves as `upstream_model` that the catalogue does not list.
    /// It is called on the provider's only API; for a provider with several,
    /// [`with_protocol`](Self::with_protocol) names one. On a Messages API it needs
    /// `with_protocol(CustomProtocol::Messages { .. })` for its output maximum.
    pub fn on_provider(
        model: impl Into<String>,
        provider: impl Into<String>,
        upstream_model: impl Into<String>,
    ) -> Self {
        Self {
            provider: Some(provider.into()),
            upstream_model: Some(upstream_model.into()),
            ..Self::new(model, String::new())
        }
    }

    /// Accept these inputs beyond text; only a provider-hosted model declares any.
    #[must_use]
    pub fn with_inputs(mut self, inputs: impl IntoIterator<Item = CustomInput>) -> Self {
        self.inputs = inputs.into_iter().collect();
        self
    }

    /// Select the endpoint's native protocol without changing its public model ID.
    #[must_use]
    pub fn with_protocol(mut self, protocol: CustomProtocol) -> Self {
        self.protocol = Some(protocol);
        self
    }

    /// The protocol it is served on: as set, else Chat Completions. The engine sets a
    /// provider-hosted model's to its provider's API when it admits it.
    pub(crate) fn native_protocol(&self) -> &CustomProtocol {
        static CHAT_COMPLETIONS: CustomProtocol = CustomProtocol::ChatCompletions;
        self.protocol.as_ref().unwrap_or(&CHAT_COMPLETIONS)
    }
}

/// A provider-hosted member's declared USD price per million tokens, used to order providers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CustomModelPrice {
    /// Explicitly free, ahead of paid and unpriced members.
    Free,
    /// Non-negative decimals with up to seven whole digits and six decimal places.
    Tokens { input: String, output: String },
}

impl CustomModelPrice {
    /// Declare the input and output rates as decimal strings.
    pub fn tokens(input: impl Into<String>, output: impl Into<String>) -> Self {
        Self::Tokens {
            input: input.into(),
            output: output.into(),
        }
    }
}

/// Shared continuation state. Supply both stores together, with an owner.
#[derive(Default)]
pub struct ContinuationOptions {
    /// Stored turns. Defaults to a bounded in-process store.
    pub store: Option<Arc<dyn ResponseContinuationStore>>,
    /// Provider-affinity leases for tool calls. Defaults to an in-process store.
    pub lease_store: Option<Arc<dyn ContinuationLeaseStore>>,
    /// Whose stored turns this Router reads and writes. Defaults to a random owner.
    pub owner_key: Option<String>,
    /// How long a stored turn stays resumable. Defaults to 24 hours.
    pub ttl_ms: Option<u64>,
}

/// Construction options for the engine and the SDK `Router`.
#[derive(Default)]
pub struct EngineOptions {
    /// Secret for durable authenticated Batch receipts. Defaults to TOKEDEX_BATCH_RECEIPT_SECRET.
    pub batch_receipt_secret: Option<String>,
    /// Stable owner of embedded Batch receipts. Defaults to "embedded".
    pub batch_owner: Option<String>,
    /// Fireworks account used for native Batch datasets.
    pub fireworks_account_id: Option<String>,
    /// Reviewed Xiaomi regional Batch service origin.
    pub xiaomi_batch_origin: Option<String>,
    /// Provider keys by catalogue name. Defaults to the process environment.
    pub credentials: Option<CredentialLookup>,
    /// Custom models to serve beside the catalogue. Provider-hosted declarations
    /// may share a model ID when their providers differ and their visibility agrees.
    pub custom_models: Vec<CustomModel>,
    /// Shared stores, an owner and retention for stored turns.
    pub continuation: ContinuationOptions,
    /// Hears lifecycle events.
    pub observer: Option<LifecycleObserver>,
    /// Provider inference transport. Defaults to [`tokedex_core::transport::ReqwestTransport`].
    pub transport: Option<Arc<dyn HttpTransport>>,
    /// Isolated attachment GET transport. Defaults to a separate address-pinned
    /// [`tokedex_core::transport::ReqwestTransport`]; provider transport wrappers never receive attachment URLs.
    pub document_transport: Option<Arc<dyn HttpTransport>>,
    /// A sealed compiled authority to serve in place of the bundled catalogue.
    pub authority: Option<Value>,
    /// The clock, in milliseconds, for retention and routing health.
    pub now: Option<Clock>,
    /// Default provider pin for the embedded SDK. A call's typed pin replaces it.
    pub providers: Option<Vec<String>>,
    /// The providers each model's calls prefer, most preferred first, keyed by the
    /// exact public model id a call names (an `aa/*` router's own id included). A
    /// call's own order replaces its model's. Refused at construction when an
    /// entry is empty or not provider ids; an id that is no provider here is
    /// refused when a call is served.
    pub provider_order: std::collections::BTreeMap<String, Vec<String>>,
    /// Waits out an in-place retry's backoff, in milliseconds. Defaults to a
    /// timer; a cancelled call stops waiting whatever this does.
    pub sleep: Option<Sleep>,
    /// Identity tokens for workload identity federation, by source name. Each
    /// source is bound to the one credential binding whose principal may name
    /// it, such as `OPENAI_WORKLOAD_IDENTITY`. A principal set in that binding
    /// is then exchanged for a short-lived provider token. Without this, a
    /// deployment whose principal is set is never ready.
    pub identity_sources: Option<std::collections::BTreeMap<String, IdentitySource>>,
}

/// Returns an identity source's current identity token, or `None` when it has none.
pub type IdentityTokenRead =
    Arc<dyn Fn() -> futures::future::BoxFuture<'static, Option<String>> + Send + Sync>;

/// One identity token source for [`EngineOptions::identity_sources`].
#[derive(Clone)]
pub struct IdentitySource {
    /// The credential binding whose principal may name this source.
    pub binding: String,
    /// Returns the current identity token (a projected Kubernetes token, a CI OIDC token).
    pub read: IdentityTokenRead,
}

/// Waits a number of milliseconds: the backoff before an in-place retry.
pub type Sleep = Arc<dyn Fn(u64) -> futures::future::BoxFuture<'static, ()> + Send + Sync>;

/// Options for one call: cancellation, fidelity and secrets.
#[derive(Clone, Default)]
pub struct CallOptions {
    /// Validated native Messages syntax; used only by a matching public-dialect operation.
    pub messages_request: Option<Arc<tokedex_codecs::public_wire::MessagesRequestSnapshot>>,
    /// Exact installed public dialect. Omitted for provider-neutral SDK calls.
    pub client_dialect: Option<String>,
    /// Cancellation, and a timeout across every attempt.
    pub context: RequestContext,
    /// The fidelity policy. Strict from this or the request wins.
    pub fidelity: Option<tokedex_core::ir::FidelityPolicy>,
    /// Accepts a candidate's decision, raises it to strict, or vetoes the call.
    pub admit_fidelity: Option<tokedex_core::provider::FidelityAdmission>,
    /// Hears each candidate's admitted decision before it is dispatched.
    pub on_fidelity_decision: Option<tokedex_core::provider::FidelityObserver>,
    /// Resolves the sensitive references in a canonical request.
    pub secrets: Option<Arc<dyn SensitiveValueResolver>>,
    /// The references `secrets` may resolve for this call.
    pub sensitive_references: Vec<SensitiveReference>,
    /// The providers allowed to serve this call, already parsed. On a catalogue
    /// model they narrow the normal routing order. For an unlisted model they
    /// also supply the provider candidates in order.
    pub providers: Option<Vec<String>>,
    /// The providers this call prefers, most preferred first, already parsed. It
    /// ranks each Group's members and replaces the Router's order for the model;
    /// it never widens what `providers` allows.
    pub provider_order: Option<Vec<String>>,
    /// Hears which provider served the call, once, before its result or first event.
    pub on_served: Option<crate::provider_pin::ServedObserver>,
}
