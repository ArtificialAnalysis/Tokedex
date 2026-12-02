//! Vendor-agnostic codec + orchestration **types** (no behaviour).
//!
//! Port of `core/src/codec.ts`. These name the seam between a wire DIALECT (a
//! protocol's server-direction wire⇄IR transformation) and the gateway policy
//! that drives a `decode → run → encode` round-trip. They are keyed by PROTOCOL,
//! never provider — core stays the low-level engine: `tokedex-codecs`
//! implements [`Codec`] and the gateway composer consumes these types. Core
//! gains no executable orchestration.

use std::pin::Pin;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::Stream;
use serde_json::{Map, Value};

use crate::errors::RouterError;
use crate::router::TokedexRouter;
use crate::types::{ChatDelta, ChatRequest, ChatResponse};

/// A non-`Result` stream of canonical deltas fed to [`Codec::encode_stream`].
pub type DeltaStream = Pin<Box<dyn Stream<Item = ChatDelta> + Send>>;
/// A stream of encoded wire frames (SSE lines) produced by [`Codec::encode_stream`].
pub type WireStream = Pin<Box<dyn Stream<Item = String> + Send>>;

/// Shared slot holding a committed-stream (post-first-byte) terminal error.
/// The composer→encoder terminal-error channel's payload.
///
/// This carries an ALREADY-CLASSIFIED, CLIENT-SAFE string, not a
/// `RouterError`. The encoder frames whatever it finds here directly into a
/// client-facing `response.failed`, which never passes through the gateway's
/// error envelope — so if the channel carried the raw error, the encoder would
/// republish the upstream's freeform prose (and the credential it quotes).
/// Making the payload a string moves classification to the ONE place that owns
/// it (the composer) and turns the channel's contract — "client-safe text only"
/// — into something a test can assert.
pub type TerminalErrorSlot = Arc<Mutex<Option<String>>>;

tokio::task_local! {
    /// Composer→encoder channel for the committed-stream terminal error.
    ///
    /// A [`Codec::encode_stream`] consumes an INFALLIBLE [`DeltaStream`], so a
    /// post-first-byte upstream error can never originate inside the codec — the
    /// gateway composer stashes it out of band. Some dialects (OpenAI Responses)
    /// own a STATEFUL terminal event (`response.failed`) that must carry the real
    /// upstream error message. The composer scopes this task-local around the
    /// wire-frame pump so a stateful encoder can read the stashed error while
    /// framing its terminal. Unset (encoder used outside the composer) ⇒ the
    /// encoder falls back to a generic message. Dialects whose terminal lives in
    /// the composer's out-of-band framer (chat-completions, Anthropic) ignore it.
    pub static TERMINAL_ERROR: TerminalErrorSlot;
}

/// Gateway-minted response identity/timestamps a codec stamps onto wire output.
/// Opaque to core. `model` is the PUBLIC alias (never the upstream id).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EncodeMeta {
    /// The minted response id.
    pub id: String,
    /// The public model alias.
    pub model: String,
    /// Unix seconds.
    pub created: i64,
    /// Permission to surface opaque reasoning continuity bytes; defaults closed.
    pub include_reasoning_signature: Option<bool>,
    /// Permission to surface model reasoning as a summary; defaults closed.
    pub include_reasoning_summary: Option<bool>,
}

/// The lossless decode envelope. `request` is the canonical IR; the other fields
/// are pass-through lanes the policy layer interprets. `Extra` carries the
/// per-dialect side-band so core never names a dialect-specific field.
#[derive(Clone, Debug, PartialEq)]
pub struct Decoded<Extra> {
    /// The canonical-format IR request.
    pub request: ChatRequest,
    /// The verbatim inbound body (`source` lane).
    pub raw_request: Value,
    /// The `provider_params` lane — COLLECTED, not merged.
    pub provider_params: Option<Map<String, Value>>,
    /// The dialect side-band (e.g. `{ previous_response_id?, store? }`).
    pub extra: Extra,
}

/// A protocol's SERVER-direction wire⇄IR transformation — the codec surface the
/// gateway composer consumes. Client directions (encode-request / decode-response
/// / chunk-extractor) stay free functions in `tokedex-codecs` for provider
/// clients. Keyed by PROTOCOL, never provider; route-blind.
///
/// All methods are synchronous (decode/encode are pure transforms; streaming
/// returns a lazy [`WireStream`]) — so this trait is **not** `#[async_trait]` and
/// impls need no macro annotation. Only [`ResolvePlan`] is async.
pub trait Codec: Send + Sync {
    /// The dialect side-band carried on [`Decoded`].
    type Extra;
    /// The encoded non-streaming wire type.
    type Wire;

    /// Decode an inbound wire body into the canonical IR (+ lanes).
    fn decode_request(&self, raw: Value) -> Result<Decoded<Self::Extra>, RouterError>;

    /// Encode a canonical response into the dialect's wire shape (non-stream).
    fn encode_response(&self, response: ChatResponse, meta: EncodeMeta) -> Self::Wire;

    /// Encode a canonical delta stream into the dialect's SSE frames.
    fn encode_stream(&self, deltas: DeltaStream, meta: EncodeMeta) -> WireStream;
}

/// The execution target produced by policy: provider chosen, IR finalized, ids
/// minted. (`RunPlan` in the TS.)
#[derive(Clone)]
pub struct RunPlan {
    /// Authenticated caller namespace retained across route and model fallback.
    pub prompt_cache_scope: Option<String>,
    /// The router the gateway built (any provider — symmetry).
    pub router: TokedexRouter,
    /// The final IR after policy (provider_params merged, history materialized).
    pub request: ChatRequest,
    /// Gateway-minted response identity.
    pub meta: EncodeMeta,
}

/// THE policy hook. Runs AFTER decode, BEFORE run. Returning `Err` here
/// (admit→4xx, provider_param conflict→400, unresolved previous_response_id→404)
/// guarantees NO upstream call. Returns the plan to execute. (`ResolvePlan<Extra>`
/// in the TS — a function; here a trait so it's dyn-storable.)
#[async_trait]
pub trait ResolvePlan<Extra>: Send + Sync {
    /// Resolve a decoded request into an execution plan.
    async fn resolve(&self, decoded: Decoded<Extra>) -> Result<RunPlan, RouterError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoded_envelope_carries_dialect_side_band() {
        let decoded = Decoded::<Option<String>> {
            request: ChatRequest::builder().model("m").messages(vec![]).build(),
            raw_request: serde_json::json!({ "model": "m" }),
            provider_params: None,
            extra: Some("prev_resp_1".to_string()),
        };
        assert_eq!(decoded.extra.as_deref(), Some("prev_resp_1"));
        assert_eq!(decoded.request.model, "m");
    }

    #[test]
    fn encode_meta_is_opaque_identity() {
        let meta = EncodeMeta {
            id: "resp_1".into(),
            model: "gpt-4o".into(),
            created: 1_700_000_000,
            include_reasoning_signature: Some(false),
            include_reasoning_summary: Some(false),
        };
        assert_eq!(meta.model, "gpt-4o");
    }
}
