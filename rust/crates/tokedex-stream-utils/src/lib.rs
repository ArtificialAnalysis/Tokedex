//! `tokedex-stream-utils` — `stream_text()` / `collect_text()` helpers over
//! the delta stream. See `rust/ARCHITECTURE.md` §1.
//!
//! Thin, string-oriented conveniences over the core `ChatDelta` stream:
//! [`stream_text()`] yields plain text fragments (a string-filtered `stream()`),
//! and [`collect_text()`] drains a delta stream to the full concatenated text.

pub mod collect_text;
pub mod stream_text;

pub use collect_text::collect_text;
pub use stream_text::stream_text;
