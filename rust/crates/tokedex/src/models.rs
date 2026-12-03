//! Public model discovery in both Router modes.
use crate::{Error, Router, router::Host};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
/// A model published on one public client dialect.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct Model {
    /// Public model name, shared by all dialect rows for this model.
    pub id: String,
    /// Public client dialect for this address.
    pub client_dialect_id: String,
    /// OpenAI-compatible resource discriminator.
    pub object: String,
    /// Creation timestamp for a catalogue model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<u64>,
    /// Catalogue owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    /// Operator trust classification of a custom model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trust: Option<String>,
    /// Reviewed size of the context window in tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Maximum number of input tokens for this address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    /// Reviewed provider Batch support and readiness for this address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_batch: Option<Vec<BatchCapability>>,
    /// The providers this Router can route the model to on this API now: the values
    /// [`crate::RequestOptions::providers`] can name and be served. Absent for a custom model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_ids: Option<Vec<String>>,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// One model's row with the providers behind it, as `GET /v1/models/{id}` returns it.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelDetail {
    /// How the model picks a provider; absent for a router, whose members route themselves.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing: Option<ModelRouting>,
    /// Each provider this Router can route the model to, across its APIs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub providers: Option<Vec<ModelProvider>>,
    /// The model's discovery row.
    #[serde(flatten)]
    pub model: Model,
}

/// How a model picks among its providers.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelRouting {
    /// The routing strategy, such as `routing.ordered.v1`.
    pub strategy: String,
    /// `catalogue` or `operator`: who chose the strategy. An embedded SDK has
    /// no operator, so it always reports `catalogue`.
    pub set_by: String,
    /// The providers in member order, for `routing.ordered.v1`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<String>>,
}

/// One provider behind a model, with the catalogue facts it is listed by.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelProvider {
    /// The provider ID.
    pub id: String,
    /// The public client dialects it serves the model on.
    pub client_dialect_ids: Vec<String>,
    /// The provider's own model ID.
    pub upstream_model_id: String,
    /// Reviewed context window in tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Reviewed maximum output tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    /// The reasoning efforts it admits, from least to most.
    pub reasoning_efforts: Vec<String>,
    /// Whether a native Batch operation is reviewed as supported.
    pub native_batch: bool,
    /// The catalogue price, in USD per million tokens, when the host knows one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price: Option<Map<String, Value>>,
}
/// Complete model discovery, including reviewed profiles for client context management.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelDiscovery {
    /// List discriminator.
    pub object: String,
    /// Reviewed and custom model/dialect addresses.
    pub data: Vec<Model>,
    /// Reviewed model profiles available to the calling credential.
    pub models: Vec<ModelProfile>,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// Client metadata for a reviewed model on one dialect.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ModelProfile {
    /// Public model address.
    pub slug: String,
    /// Public display label.
    pub display_name: String,
    /// Description supplied by the gateway.
    pub description: String,
    /// Whether the model accepts API calls.
    pub supported_in_api: bool,
    /// Discovery visibility.
    pub visibility: String,
    /// Admitted public client dialect.
    pub client_dialect_id: String,
    /// Current readiness for this principal.
    pub available: bool,
    /// Reviewed native Batch support.
    pub native_batch: Vec<BatchCapability>,
    /// Reviewed context length.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Maximum context window in tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_context_window: Option<u64>,
    /// Token count at which a client should compact its context.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_compact_token_limit: Option<u64>,
    /// Additional fields published by the gateway.
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// Model discovery operations.
pub struct ModelsResource<'a>(pub(crate) &'a Router);
impl ModelsResource<'_> {
    /// List model/dialect rows available through this Router.
    pub async fn list(&self) -> Result<Vec<Model>, Error> {
        Ok(self.discover().await?.data)
    }

    /// Read the complete model discovery envelope.
    pub async fn discover(&self) -> Result<ModelDiscovery, Error> {
        match &self.0.host {
            Host::Embedded(embedded) => {
                let data: Vec<Model> = embedded
                    .engine
                    .model_rows()
                    .into_iter()
                    .map(serde_json::from_value)
                    .collect::<Result<_, _>>()
                    .map_err(|_| crate::gateway::invalid("invalid catalogue discovery row"))?;
                let models = data
                    .iter()
                    .filter(|row| row.trust.is_none())
                    .map(|row| ModelProfile {
                        slug: row.id.clone(),
                        display_name: row.id.clone(),
                        description: "Tokedex compiled model".into(),
                        supported_in_api: true,
                        visibility: "list".into(),
                        client_dialect_id: row.client_dialect_id.clone(),
                        available: true,
                        native_batch: row.native_batch.clone().unwrap_or_default(),
                        context_window: row.context_window,
                        max_context_window: row.context_window,
                        auto_compact_token_limit: row
                            .context_window
                            .map(|w| w / 100 * 55 + (w % 100) * 55 / 100),
                        fields: Map::new(),
                    })
                    .collect();
                Ok(ModelDiscovery {
                    object: "list".into(),
                    data,
                    models,
                    fields: Map::new(),
                })
            }
            Host::Gateway(http) => http.get("v1/models", &self.0.options).await,
        }
    }

    /// One model's row with the providers behind it and how it picks among them.
    pub async fn retrieve(&self, model: &str) -> Result<ModelDetail, Error> {
        self.retrieve_matching(model, None).await
    }

    /// Read a model and its routing for the specified `client_dialect_id` from discovery.
    pub async fn retrieve_for_dialect(
        &self,
        model: &str,
        client_dialect_id: &str,
    ) -> Result<ModelDetail, Error> {
        self.retrieve_matching(model, Some(client_dialect_id)).await
    }

    async fn retrieve_matching(
        &self,
        model: &str,
        client_dialect_id: Option<&str>,
    ) -> Result<ModelDetail, Error> {
        let embedded = match &self.0.host {
            Host::Embedded(embedded) => embedded,
            Host::Gateway(http) => {
                return http
                    .get_model(model, client_dialect_id, &self.0.options)
                    .await;
            }
        };
        let rows: Vec<Model> = self
            .list()
            .await?
            .into_iter()
            .filter(|row| row.id == model)
            .collect();
        // As a gateway answers a bearer client: the Chat row, else the Responses row.
        let in_dialect = |id| rows.iter().find(|row| row.client_dialect_id == id);
        let row = match client_dialect_id {
            Some(id) => in_dialect(id),
            None => in_dialect("openai.chat-completions")
                .or_else(|| in_dialect("openai.responses"))
                .or_else(|| rows.first()),
        }
        .cloned()
        .ok_or_else(|| {
            Error::Routing(tokedex_engine::GatewayError {
                kind: tokedex_engine::GatewayErrorKind::NotFound,
                message: "The requested model is unavailable.".into(),
                code: Some("model_not_found".into()),
            })
        })?;
        let routing = embedded.engine.model_routing(model, &row.client_dialect_id);
        let (Some(routing), None) = (routing, &row.trust) else {
            return Ok(ModelDetail {
                routing: None,
                providers: None,
                model: row,
            });
        };
        let found = embedded.engine.model_detail(model);
        Ok(ModelDetail {
            routing: Some(
                serde_json::from_value(routing)
                    .map_err(|_| crate::gateway::invalid("invalid catalogue model routing"))?,
            ),
            providers: Some(
                serde_json::from_value(found["providers"].clone())
                    .map_err(|_| crate::gateway::invalid("invalid catalogue model detail"))?,
            ),
            model: row,
        })
    }
}

/// Native Batch capability at a public model address.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchCapability {
    /// Provider-native operation.
    pub operation: crate::BatchOperation,
    /// Catalogue qualification status.
    pub status: BatchStatus,
    /// Whether the current client can submit this operation.
    pub available: bool,
    /// Reason that this operation cannot be submitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}
/// Reviewed Batch support in the provider catalogue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BatchStatus {
    /// Confirmed available upstream.
    Supported,
    /// Reviewed as unavailable.
    Unsupported,
    /// Awaiting qualification.
    Unverified,
}
