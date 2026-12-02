//! Multi-route `create_router()` — failover on auth failure.

use std::sync::Arc;

use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_openai::{OpenAiOptions, openai};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Route A's bad key returns 401 (Authentication) — non-retryable, so the
    // runner fails over to route B immediately. Deterministic by construction.
    let bad = Arc::new(openai(OpenAiOptions::new("sk-deliberately-invalid"))?);
    let good = Arc::new(openai(OpenAiOptions::new(std::env::var(
        "OPENAI_API_KEY",
    )?))?);

    let router = create_router(RouterConfig {
        routes: vec![
            Route {
                deployment_id: None,
                provider: bad,
                model: "gpt-6-luna".into(),
                tags: None,
            },
            Route {
                deployment_id: None,
                provider: good,
                model: "gpt-6-luna".into(),
                tags: None,
            },
        ],
        ..Default::default()
    })?;

    let response = chat(
        &router,
        r#"Reply with exactly the word "hello"."#,
        ChatCallOptions::default(),
    )
    .await?;

    println!("text:     {}", response.text);
    println!("provider: {}", response.provider);
    Ok(())
}
