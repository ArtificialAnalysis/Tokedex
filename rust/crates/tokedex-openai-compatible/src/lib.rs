//! `tokedex-openai-compatible` — generic OpenAI-wire client for any
//! compatible host; carries the `metadata_namespace` outbound lane.
//! See `rust/ARCHITECTURE.md` §1.
//!
//! The generic [`openai_compatible()`] factory speaks the OpenAI Chat Completions
//! wire shape against any hosted or local endpoint (Fireworks,
//! Together, vLLM, LM Studio, Ollama, …), using the shared canonical codecs and provider execution. Local-model presets (`lm_studio`,
//! `ollama`) live in `tokedex-local-llm`.

pub mod openai_compatible;
pub mod xai;

pub use openai_compatible::{
    ApiKey, OpenAiCompatibleOptions, OpenAiCompatibleProvider, openai_compatible,
};
pub use xai::{XAI_BASE_URL, XaiApi, XaiOptions, xai};
