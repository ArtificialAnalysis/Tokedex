//! Hooks — `empty_response_patch()` + `impl Hook` for `on_pre_submit`.

use std::sync::Arc;

use async_trait::async_trait;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::errors::RouterError;
use tokedex_core::factories::empty_response_patch::{
    EmptyResponsePatchOptions, empty_response_patch,
};
use tokedex_core::hooks::{Hook, HookCtx};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::types::ChatRequest;
use tokedex_openai::{OpenAiOptions, openai};

/// The TS inline `onPreSubmit` closure becomes an `impl Hook`.
struct LogPreSubmit;

#[async_trait]
impl Hook for LogPreSubmit {
    async fn on_pre_submit(
        &self,
        req: ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<ChatRequest, RouterError> {
        println!(
            "[hook] submitting model={}, messages={}",
            req.model,
            req.messages.len()
        );
        Ok(req)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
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
        // Hooks run in order: the built-in patch first, then the logger.
        hooks: vec![
            Arc::new(empty_response_patch(EmptyResponsePatchOptions::default())),
            Arc::new(LogPreSubmit),
        ],
        ..Default::default()
    })?;

    let response = chat(
        &router,
        r#"Reply with exactly the word "hello"."#,
        ChatCallOptions::default(),
    )
    .await?;
    println!("{}", response.text);
    Ok(())
}
