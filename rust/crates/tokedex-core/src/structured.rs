//! The `structured()` call surface — typed structured output.
//!
//! Port of `core/src/structured.ts`. Generates `T`'s JSON Schema via `schemars`
//! (the schema-gen half lives in [`crate::tools::structured_schema`]), sends it
//! as `responseFormat.jsonSchema`, runs the call through [`crate::chat::chat`],
//! and parses the response text into `T`.
//!
//! The input is a prompt or replayable messages. Generation controls have one
//! authoritative home in [`StructuredOptions`], so no request fields are ignored.

use schemars::JsonSchema;
use serde::de::DeserializeOwned;

use crate::chat::ChatCallOptions;
use crate::chat_lane::ChatLane;
use crate::errors::{ConfigurationErrorSubkind, RouterError};
#[cfg(test)]
use crate::router::TokedexRouter;
use crate::tools::{output_validator, structured_schema};
use crate::types::{ChatInput, ChatRequest, ChatResponse, MetadataBag, ResponseFormat};

/// Per-call options for [`structured`]. The schema is the type parameter `T`;
/// `messages`/prompt come from the input slot — so neither appears here.
#[derive(Clone, Default)]
pub struct StructuredOptions {
    /// Forwarded into `responseFormat.name` (a shape hint for the model).
    pub schema_name: Option<String>,
    /// Forwarded into `responseFormat.description`.
    pub description: Option<String>,
    /// Sampling temperature passthrough.
    pub temperature: Option<f64>,
    /// Max-output-tokens passthrough.
    pub max_output_tokens: Option<u32>,
    /// Provider-options lane passthrough.
    pub provider_options: Option<MetadataBag>,
    /// Extra lane passthrough.
    pub extra: Option<MetadataBag>,
    /// Per-call tags.
    pub tags: Option<Vec<String>>,
}

/// The result of a [`structured`] call: the typed value plus the raw response.
#[derive(Clone, Debug)]
pub struct StructuredResponse<T> {
    /// The parsed, typed value.
    pub parsed: T,
    /// The underlying raw [`ChatResponse`].
    pub raw: ChatResponse,
}

/// Error from [`structured`]: either the underlying call failed, or the model's
/// output didn't parse into `T`. The split mirrors the TS distinction
/// (a `RouterError` from the call vs. a `ZodError` from `.parse()`).
#[derive(Debug, thiserror::Error)]
pub enum StructuredError {
    /// The router call (or schema validation) failed.
    #[error(transparent)]
    Router(Box<RouterError>),
    /// The model's output JSON did not conform to `T`'s schema.
    #[error("structured: model output did not conform to the schema: {0}")]
    Parse(#[source] serde_json::Error),
}

impl From<RouterError> for StructuredError {
    fn from(error: RouterError) -> Self {
        Self::Router(Box::new(error))
    }
}

/// Run a typed structured-output call. `T` supplies the schema (via `schemars`)
/// and the parse target. `input` is a prompt string or replayable messages;
/// generation controls belong to [`StructuredOptions`].
///
/// # Errors
/// [`StructuredError::Router`] if the schema isn't a top-level object, the router
/// has no routes, or the call fails; [`StructuredError::Parse`] if the model's
/// output text doesn't deserialize into `T`.
pub async fn structured<T>(
    router: &dyn ChatLane,
    input: impl Into<ChatInput>,
    opts: StructuredOptions,
    call_opts: ChatCallOptions,
) -> Result<StructuredResponse<T>, StructuredError>
where
    T: JsonSchema + DeserializeOwned,
{
    let generated = structured_schema::<T>()?;
    let parse = output_parser::<T>()?;

    let model = router
        .identity()
        .ok_or_else(|| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "router has no model".into(),
            source: None,
        })?
        .1;

    let request = ChatRequest::builder()
        .model(model)
        .messages(input.into().into_messages())
        .response_format(ResponseFormat::JsonSchema {
            json_schema: generated.json_schema,
            name: opts.schema_name,
            description: opts.description,
            strict: crate::ir::Presence::Value(generated.strict_compatible),
        })
        .maybe_temperature(opts.temperature)
        .maybe_max_output_tokens(opts.max_output_tokens)
        .maybe_provider_options(opts.provider_options)
        .maybe_extra(opts.extra)
        .maybe_tags(opts.tags)
        .build();

    let raw = router.chat(request, call_opts).await?;
    let parsed = parse(&raw.text).map_err(StructuredError::Parse)?;
    Ok(StructuredResponse { parsed, raw })
}

/// Prepare a parser that enforces the caller's schema and deserializes the JSON result.
pub fn output_parser<T: JsonSchema + DeserializeOwned>()
-> Result<impl FnOnce(&str) -> serde_json::Result<T>, RouterError> {
    let validator = output_validator::<T>()?;
    Ok(move |text: &str| {
        let value: serde_json::Value = serde_json::from_str(text)?;
        if !validator.is_valid(&value) {
            return Err(<serde_json::Error as serde::de::Error>::custom(
                "structured output does not satisfy the declared schema",
            ));
        }
        serde_json::from_value(value)
    })
}

#[cfg(test)]
mod tests {
    // Test fixtures derive `JsonSchema` — some fields feed the generated schema
    // but are never read directly; expected for schema-only structs.
    #![allow(dead_code)]
    use super::*;
    use crate::capabilities::CapabilitySet;
    use crate::provider::{Provider, RequestContext};
    use crate::router::{Route, RouterConfig, create_router};
    use crate::types::{FinishReason, Message, MessageContent, Usage};
    use async_trait::async_trait;

    use std::sync::{Arc, Mutex};

    #[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
    struct CityTemp {
        city: String,
        temp: f64,
    }
    #[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
    struct CityOnly {
        city: String,
    }
    #[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
    struct OneField {
        x: String,
    }

    struct CaptureProvider {
        caps: CapabilitySet,
        text: String,
        last: Arc<Mutex<Option<ChatRequest>>>,
    }
    #[async_trait]
    impl Provider for CaptureProvider {
        fn name(&self) -> &str {
            "fake"
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        async fn chat(
            &self,
            req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            *self.last.lock().unwrap() = Some(req.clone());
            Ok(ChatResponse {
                refusal: None,
                fidelity: None,
                id: "fake-1".into(),
                provider: "fake".into(),
                model: req.model,
                text: self.text.clone(),
                assistant: None,
                reasoning: None,
                reasoning_signature: None,
                tool_calls: vec![],
                finish_reason: FinishReason::Stop,
                usage: Usage {
                    input_tokens: 1,
                    output_tokens: 1,
                    total_tokens: 2,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                },
                raw: None,
                provider_metadata: None,
                logprobs: None,
            })
        }
    }

    fn router_for(text: &str) -> (TokedexRouter, Arc<Mutex<Option<ChatRequest>>>) {
        let last = Arc::new(Mutex::new(None));
        let provider: Arc<dyn Provider> = Arc::new(CaptureProvider {
            caps: CapabilitySet::new(),
            text: text.to_string(),
            last: Arc::clone(&last),
        });
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "m1".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        (router, last)
    }

    fn req(messages: &str) -> Vec<Message> {
        vec![Message::User {
            content: MessageContent::Text(messages.into()),
        }]
    }

    #[tokio::test]
    async fn returns_typed_parsed_value() {
        let (router, _) = router_for(r#"{"city":"Tokyo","temp":22}"#);
        let out: StructuredResponse<CityTemp> = structured(
            &router,
            req("weather in Tokyo?"),
            StructuredOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(out.parsed.city, "Tokyo");
        assert!((out.parsed.temp - 22.0).abs() < f64::EPSILON);
        assert_eq!(out.raw.text, r#"{"city":"Tokyo","temp":22}"#);
    }

    #[tokio::test]
    async fn non_conforming_json_is_parse_error() {
        let (router, _) = router_for(r#"{"city":"Tokyo","temp":"not a number"}"#);
        let err = structured::<CityTemp>(
            &router,
            req("weather?"),
            StructuredOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, StructuredError::Parse(_)), "got {err:?}");
    }

    #[tokio::test]
    async fn non_object_schema_is_configuration_error() {
        let (router, _) = router_for(r#""hello""#);
        let err = structured::<String>(
            &router,
            req("go"),
            StructuredOptions::default(),
            ChatCallOptions::default(),
        )
        .await
        .unwrap_err();
        match err {
            StructuredError::Router(error) => {
                let RouterError::Configuration {
                    subkind, message, ..
                } = *error
                else {
                    panic!("expected Router(Configuration), got {error:?}")
                };
                assert_eq!(subkind, ConfigurationErrorSubkind::InvalidConfig);
                assert!(message.contains("object schema"), "msg: {message}");
            }
            other @ StructuredError::Parse(_) => {
                panic!("expected Router(Configuration), got {other:?}")
            }
        }
    }

    #[tokio::test]
    async fn structured_output_enforces_the_numeric_schema_sent_to_the_provider() {
        #[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
        struct Rated {
            #[schemars(range(min = 1, max = 5))]
            rating: i32,
        }
        for rating in [0, 1, 5, 6] {
            let (router,last)=router_for(&serde_json::json!({"rating":rating,"ignored":"original schema allows extra fields"}).to_string());
            let result = structured::<Rated>(
                &router,
                "Rate the fixture.",
                StructuredOptions::default(),
                ChatCallOptions::default(),
            )
            .await;
            if (1..=5).contains(&rating) {
                assert_eq!(result.unwrap().parsed.rating, rating);
            } else {
                assert!(matches!(result, Err(StructuredError::Parse(_))));
            }
            let last = serde_json::to_value(last.lock().unwrap().as_ref().unwrap()).unwrap();
            assert_eq!(
                last["responseFormat"]["jsonSchema"]["properties"]["rating"]["minimum"].as_f64(),
                Some(1.0)
            );
            assert_eq!(
                last["responseFormat"]["jsonSchema"]["properties"]["rating"]["maximum"].as_f64(),
                Some(5.0)
            );
        }
    }
}
