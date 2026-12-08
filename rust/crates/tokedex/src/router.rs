//! The SDK is an in-process host of the native compiled engine or a gateway client.
use crate::{Error, RequestOptions};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokedex_engine::CompiledEngine;

pub use tokedex_core::types::ChatInput;
pub use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
pub use tokedex_engine::{
    ContinuationStoreError, CredentialLookup as RouterCredentials,
    CustomInput as RouterCustomInput, CustomModel as RouterCustomModel,
    CustomModelPrice as RouterCustomPrice, CustomProtocol as RouterCustomProtocol,
    EngineOptions as RouterOptions, IdentitySource as RouterIdentitySource,
    IdentityTokenRead as RouterIdentityTokenRead, LifecycleObserver as RouterLifecycleObserver,
    MAX_RESPONSE_CONTINUATION_RECORD_BYTES, ResponseContinuationStore, StoredResponse,
    create_in_memory_response_continuation_store, gateway_error,
};
/// A client for in-process provider execution or a Tokedex gateway. Clones share transport and state.
#[derive(Clone)]
pub struct Router {
    pub(crate) host: Host,
    pub(crate) options: RequestOptions,
}
#[derive(Clone)]
pub(crate) enum Host {
    Embedded(Arc<EmbeddedHost>),
    Gateway(Arc<crate::gateway::Gateway>),
}
pub(crate) struct EmbeddedHost {
    pub(crate) engine: CompiledEngine,
    pub(crate) batches: crate::embedded_batch::BatchState,
    default_providers: Option<Vec<String>>,
}

impl TryFrom<crate::GatewayOptions> for Router {
    type Error = Error;

    fn try_from(options: crate::GatewayOptions) -> Result<Self, Error> {
        Ok(Self {
            host: Host::Gateway(Arc::new(crate::gateway::Gateway::new(options)?)),
            options: Default::default(),
        })
    }
}

impl TryFrom<RouterOptions> for Router {
    type Error = Error;

    fn try_from(options: RouterOptions) -> Result<Self, Error> {
        Self::with_custom_model_prices(options, BTreeMap::new())
    }
}

impl Router {
    /// Construct a client with embedded [`RouterOptions`] or remote [`crate::GatewayOptions`].
    pub fn new(options: impl TryInto<Self, Error = Error>) -> Result<Self, Error> {
        options.try_into()
    }

    /// Construct an embedded Router and price its hosted members for routing.
    /// Keys are (public model ID, provider ID). An omitted member is unpriced.
    pub fn with_custom_model_prices(
        mut options: RouterOptions,
        prices: BTreeMap<(String, String), RouterCustomPrice>,
    ) -> Result<Self, Error> {
        let secret = options
            .batch_receipt_secret
            .take()
            .or_else(|| std::env::var("TOKEDEX_BATCH_RECEIPT_SECRET").ok());
        let owner = options
            .batch_owner
            .take()
            .unwrap_or_else(|| "embedded".into());
        let default_providers = options
            .providers
            .take()
            .map(tokedex_engine::provider_pin)
            .transpose()?;
        let engine = CompiledEngine::with_custom_model_prices(options, prices)?;
        let batches = crate::embedded_batch::BatchState::new(engine.tenant_id(), secret, &owner)?;
        Ok(Self {
            host: Host::Embedded(Arc::new(EmbeddedHost {
                engine,
                batches,
                default_providers: default_providers.clone(),
            })),
            options: RequestOptions {
                providers: default_providers,
                ..Default::default()
            },
        })
    }

    /// Configure a catalogue client using typed builder methods.
    pub fn builder() -> RouterBuilder {
        RouterBuilder::default()
    }
    /// Clone this client with request-local policy. Shared transport and stores remain shared.
    /// A timeout starts separately for each operation; cancellation tokens are caller-owned.
    #[must_use]
    pub fn with_options(&self, mut options: RequestOptions) -> Self {
        if let Host::Embedded(host) = &self.host {
            options.providers = options.providers.or_else(|| host.default_providers.clone());
        }
        Self {
            host: self.host.clone(),
            options,
        }
    }
    /// Discover available public models and their dialects.
    pub fn models(&self) -> crate::ModelsResource<'_> {
        crate::ModelsResource(self)
    }
    /// Access the calling inference key's budgets and rate limits.
    pub fn limits(&self) -> crate::LimitsResource<'_> {
        crate::LimitsResource(self)
    }
    /// OpenAI Chat Completions operations.
    pub fn chat(&self) -> ChatResource<'_> {
        ChatResource { router: self }
    }
}

/// OpenAI Chat operations.
pub struct ChatResource<'a> {
    router: &'a Router,
}
impl<'a> ChatResource<'a> {
    /// Native OpenAI Chat Completions requests, choices, and chunks.
    pub fn completions(&self) -> crate::ChatCompletionsResource<'a> {
        crate::ChatCompletionsResource {
            router: self.router,
        }
    }
}

/// Builds a catalogue Router without exposing engine construction details.
#[derive(Default)]
pub struct RouterBuilder {
    options: RouterOptions,
    custom_model_prices: BTreeMap<(String, String), RouterCustomPrice>,
}
impl RouterBuilder {
    /// Resolve provider keys lazily by catalogue credential name.
    #[must_use]
    pub fn credentials(mut self, credentials: RouterCredentials) -> Self {
        self.options.credentials = Some(credentials);
        self
    }
    /// Declare an identity token source for workload identity federation. A
    /// principal set in the source's binding, such as `OPENAI_WORKLOAD_IDENTITY`,
    /// that names this source is exchanged for a short-lived provider token.
    #[must_use]
    pub fn identity_source(
        mut self,
        name: impl Into<String>,
        source: RouterIdentitySource,
    ) -> Self {
        self.options
            .identity_sources
            .get_or_insert_default()
            .insert(name.into(), source);
        self
    }
    /// Add an explicitly declared native endpoint alongside the catalogue.
    #[must_use]
    pub fn custom_model(mut self, model: RouterCustomModel) -> Self {
        self.options.custom_models.push(model);
        self
    }
    /// Add a provider-hosted model and declare the member's routing price.
    #[must_use]
    pub fn custom_model_with_price(
        mut self,
        model: RouterCustomModel,
        price: RouterCustomPrice,
    ) -> Self {
        let provider = model.provider.clone().unwrap_or_default();
        self.custom_model_prices
            .insert((model.model.clone(), provider), price);
        self.custom_model(model)
    }
    /// Configure shared continuation stores, owner, and retention.
    #[must_use]
    pub fn continuation(mut self, options: RouterContinuationOptions) -> Self {
        self.options.continuation = options;
        self
    }
    /// Observe request lifecycle events.
    #[must_use]
    pub fn observer(mut self, observer: RouterLifecycleObserver) -> Self {
        self.options.observer = Some(observer);
        self
    }
    /// Reuse a caller-supplied transport for provider inference requests.
    #[must_use]
    pub fn transport(mut self, transport: Arc<dyn tokedex_core::transport::HttpTransport>) -> Self {
        self.options.transport = Some(transport);
        self
    }
    /// Replace attachment GET transport independently of provider inference.
    /// The default pins each connection to checked public addresses. An injected
    /// transport must enforce its own network egress policy; URL and byte limits remain enforced.
    #[must_use]
    pub fn document_transport(
        mut self,
        transport: Arc<dyn tokedex_core::transport::HttpTransport>,
    ) -> Self {
        self.options.document_transport = Some(transport);
        self
    }
    /// Serve a sealed compiled authority instead of the bundled catalogue.
    #[must_use]
    pub fn authority(mut self, authority: serde_json::Value) -> Self {
        self.options.authority = Some(authority);
        self
    }
    /// Set default provider scope for the embedded Router. For models absent
    /// from the catalogue, the providers are tried in the order supplied.
    /// A call's [`RequestOptions::providers`] replaces these defaults.
    #[must_use]
    pub fn providers<I, S>(mut self, providers: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.options.providers = Some(providers.into_iter().map(Into::into).collect());
        self
    }
    /// The providers calls on `model` prefer, most preferred first, keyed by the
    /// exact public model id a call names (an `aa/*` router's own id included). A
    /// call's own [`RequestOptions::provider_order`] replaces it.
    #[must_use]
    pub fn provider_order<I, S>(mut self, model: impl Into<String>, providers: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.options.provider_order.insert(
            model.into(),
            providers.into_iter().map(Into::into).collect(),
        );
        self
    }
    /// Supply the retention and routing-health clock, in milliseconds.
    #[must_use]
    pub fn clock(mut self, now: tokedex_engine::Clock) -> Self {
        self.options.now = Some(now);
        self
    }
    /// Validate configuration and construct the async client.
    pub fn build(self) -> Result<Router, Error> {
        Router::with_custom_model_prices(self.options, self.custom_model_prices)
    }
}
