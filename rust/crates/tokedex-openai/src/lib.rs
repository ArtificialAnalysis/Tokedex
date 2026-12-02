//! `tokedex-openai` — OpenAI Chat Completions provider client.
//! See `rust/ARCHITECTURE.md` §1.

pub mod client;

pub use client::{ApiKey, OpenAiApi, OpenAiOptions, OpenAiProvider, openai};
