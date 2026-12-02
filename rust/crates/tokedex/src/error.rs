//! Errors from native SDK operations and helpers.
use tokedex_core::errors::RouterError;

/// A failure from any in-process client operation.
///
/// Routing refusals remain directly matchable, including when a structured call or
/// tool run encounters one. Provider errors retain their full typed source chain.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A provider, transport, tool, or canonical request failure.
    #[error(transparent)]
    Router(Box<RouterError>),
    /// A routing or continuation refusal.
    #[error(transparent)]
    Routing(tokedex_engine::GatewayError),
    /// The response could not be safely stored for continuation.
    #[error(transparent)]
    Continuation(tokedex_engine::ContinuationStoreError),
    /// The response did not validate or deserialize as the requested Rust type.
    #[error("structured output did not conform to the schema: {0}")]
    StructuredOutput(#[source] serde_json::Error),
    /// The call's own provider pin left no provider that can serve it; nothing was sent.
    /// The same in embedded and gateway mode.
    #[error(transparent)]
    ProviderNotServed(tokedex_engine::ProviderNotServed),
}
impl From<tokedex_engine::EngineError> for Error {
    fn from(error: tokedex_engine::EngineError) -> Self {
        match error {
            tokedex_engine::EngineError::Router(error) => Self::Router(error),
            tokedex_engine::EngineError::Gateway(error) => Self::Routing(error),
            tokedex_engine::EngineError::Continuation(error) => Self::Continuation(error),
            tokedex_engine::EngineError::ProviderNotServed(error) => Self::ProviderNotServed(error),
        }
    }
}
impl From<RouterError> for Error {
    fn from(error: RouterError) -> Self {
        tokedex_engine::EngineError::from(error).into()
    }
}
pub(crate) fn into_router(error: Error) -> RouterError {
    match error {
        Error::Router(e) => *e,
        Error::Routing(e) => tokedex_engine::EngineError::Gateway(e).into_router(),
        Error::Continuation(e) => tokedex_engine::EngineError::Continuation(e).into_router(),
        Error::StructuredOutput(_) => crate::gateway::invalid("invalid structured response"),
        Error::ProviderNotServed(e) => {
            tokedex_engine::EngineError::ProviderNotServed(e).into_router()
        }
    }
}
