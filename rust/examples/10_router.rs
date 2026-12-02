//! Router — serve the catalogue in process, with fidelity control and stored turns.
//!
//! Needs a provider key for the model. To use a local OpenAI-compatible server
//! (Ollama, LM Studio) instead of the catalogue, set `TOKEDEX_LOCAL_URL`, and set
//! `TOKEDEX_MODEL` to the name of a model that server has.

use std::sync::Arc;

use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{RequestOptions, Router, RouterCustomModel, RouterOptions, wire};
use tokedex_core::run::RunOptions;
use tokedex_core::tools::tool;

#[derive(Deserialize, JsonSchema)]
struct Greeting {
    greeting: String,
}

#[derive(Deserialize, JsonSchema)]
struct CityArgs {
    city: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let local_url = std::env::var("TOKEDEX_LOCAL_URL").ok();
    let mut options = RouterOptions::default();
    let model = if let Some(url) = &local_url {
        // "local" is the name this Router serves; upstream_model is the server's own name for it.
        let mut custom = RouterCustomModel::new("local", url);
        custom.upstream_model = std::env::var("TOKEDEX_MODEL").ok();
        options.custom_models.push(custom);
        "local".to_owned()
    } else {
        std::env::var("TOKEDEX_MODEL").unwrap_or_else(|_| "openai/gpt-6-luna".to_owned())
    };
    let router = Router::new(options)?;
    println!("models: {:?}", router.models().list().await?);

    let request =
        wire::ChatCompletionsRequest::new(model.as_str(), vec![wire::Message::user("Say hello.")]);
    let chat = router.chat().completions().create(request).await?;
    println!("chat: {:?}", chat.choices);

    // The local endpoint above serves Chat Completions. The catalogue model also serves Responses.
    if local_url.is_none() {
        // A Responses turn is stored unless the request says store: false.
        let first = router
            .with_options(RequestOptions {
                on_fidelity_decision: Some(Arc::new(|decision| {
                    println!("fidelity: {:?}", decision.fidelity);
                })),
                ..Default::default()
            })
            .responses()
            .create(wire::ResponsesRequest::new(
                model.as_str(),
                "My name is Ada.",
            ))
            .await?;
        let mut follow_up = wire::ResponsesRequest::new(model.as_str(), "What is my name?");
        follow_up.previous_response_id = wire::Presence::Value(first.id);
        let second = router.responses().create(follow_up).await?;
        println!("responses: {}", second.output_text());

        let result = router
            .responses()
            .parse::<Greeting>(wire::ResponsesRequest::new(
                model.as_str(),
                "Return a JSON greeting.",
            ))
            .await?;
        if let Some(answer) = result.output_parsed {
            println!("structured: {}", answer.greeting);
        }
    }

    let weather = tool::<CityArgs, _, _, _, std::io::Error>(
        "get_weather",
        "Get the weather for a city.",
        |args: CityArgs| async move { Ok(format!("It is sunny in {}.", args.city)) },
    );
    let run = tokedex::run_tools(
        &router,
        tokedex::RunRequest::new(model, "What is the weather in Tokyo?").options(RunOptions {
            tools: vec![weather],
            ..Default::default()
        }),
    )
    .await?;
    println!("run: {}", run.final_response.text);
    Ok(())
}
