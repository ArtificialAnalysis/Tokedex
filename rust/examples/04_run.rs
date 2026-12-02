//! `run_tools` — bounded tool-calling orchestration.
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::RunOptions;
use tokedex::{Router, RunRequest, tool};

#[derive(Deserialize, JsonSchema)]
struct CityArgs {
    city: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let get_weather = tool::<CityArgs, _, _, _, std::io::Error>(
        "get_weather",
        "Get the current weather for a city.",
        |args: CityArgs| async move { Ok(format!("It is 72°F and sunny in {}.", args.city)) },
    );
    let result = tokedex::run_tools(
        &router,
        RunRequest::new(
            "openai/gpt-6-luna",
            "What is the weather in Tokyo? Answer in one sentence.",
        )
        .options(RunOptions {
            tools: vec![get_weather],
            ..Default::default()
        }),
    )
    .await?;
    println!("{}", result.final_response.text);
    Ok(())
}
