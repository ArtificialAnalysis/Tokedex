//! Gemini provider composition over shared ordered canonical codecs and transport.
pub mod client;
pub use client::{ApiKey, GoogleOptions, GoogleProvider, google};
