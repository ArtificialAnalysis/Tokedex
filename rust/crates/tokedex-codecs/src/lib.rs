//! `tokedex-codecs` — protocol (not provider) wire⇄IR codecs.
//!
//! Features `openai-chat` / `anthropic` / `responses` (all on by default) gate
//! the dialect modules for selective compilation; `shared` is always present.
//! See `rust/ARCHITECTURE.md` §1/§4.

pub mod bedrock_converse;
pub mod canonical;
pub mod canonical_chat;
mod chat_scope;
/// Cohere's v2 Chat dialect (`cohere.chat`).
pub mod cohere;
pub mod conversation_details;
pub mod file_reference;
mod foreign_cache;
pub mod gemini_server_tools;
pub mod inline_data;
pub mod input_admission;
mod instruction_items;
mod item_status;
mod message_name;
mod pathed_items;
mod request_fields;
mod request_issues;
mod responses_cache;
mod responses_items;
mod search_results;
pub mod shared;
mod strict_schema;
mod unknown_fields;

#[cfg(feature = "openai-chat")]
pub mod openai_chat;

#[cfg(feature = "anthropic")]
pub mod anthropic;

#[cfg(feature = "responses")]
pub mod responses;

/// Native public client dialects over canonical execution.
pub mod public_wire;
