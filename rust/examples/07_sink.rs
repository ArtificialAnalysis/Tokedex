//! `LoggingSink` — structured lifecycle events (metadata only).

use std::sync::Arc;

use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::sinks::LoggingSink;
use tokedex_openai::{OpenAiOptions, openai};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // LoggingSink emits one JSON line per lifecycle event:
    //   {"event":"request_start", ...}  →  {"event":"response", ...}
    // Default `LoggingSink::new()` goes through `tracing`; use a custom logger
    // so the demo prints to stdout without configuring RUST_LOG.
    let sink = LoggingSink::with_logger(Arc::new(|line| println!("{line}")));

    let provider = Arc::new(openai(OpenAiOptions::new(std::env::var(
        "OPENAI_API_KEY",
    )?))?);
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "gpt-6-luna".into(),
            tags: None,
        }],
        sinks: vec![Arc::new(sink)],
        ..Default::default()
    })?;

    chat(
        &router,
        r#"Reply with exactly the word "hello"."#,
        ChatCallOptions::default(),
    )
    .await?;
    Ok(())
}
