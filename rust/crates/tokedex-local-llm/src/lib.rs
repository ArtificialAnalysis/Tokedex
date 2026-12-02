//! `tokedex-local-llm` — thin `lm_studio()` / `ollama()` presets over
//! `tokedex-openai-compatible`. See `rust/ARCHITECTURE.md` §1.
//!
//! Each preset wires the right local defaults (base URL, no-auth-by-default)
//! onto the generic [`tokedex_openai_compatible::openai_compatible()`] factory,
//! which is also re-exported here for convenience.

pub mod lm_studio;
pub mod ollama;

pub use lm_studio::{LM_STUDIO_DEFAULT_BASE_URL, LmStudioOptions, lm_studio};
pub use ollama::{OLLAMA_DEFAULT_BASE_URL, OllamaOptions, ollama};

// Re-export the underlying factory + types (parity with the TS package surface).
pub use tokedex_openai_compatible::{
    ApiKey, OpenAiCompatibleOptions, OpenAiCompatibleProvider, openai_compatible,
};
