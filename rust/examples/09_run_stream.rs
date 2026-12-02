//! `stream_tools_with_output()` — tool-loop events plus typed terminal output.

use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{Router, RunRequest, StreamExt};
use tokedex_core::run::{OutputRunResult, RunOptions, RunOutputOptions};
use tokedex_core::run_stream::{RunEvent, RunModelPhase};
use tokedex_core::tools::tool;

#[derive(Deserialize, JsonSchema)]
struct CityArgs {
    city: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct WeatherSummary {
    city: String,
    summary: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let get_weather = tool::<CityArgs, _, _, _, std::io::Error>(
        "get_weather",
        "Get the current weather for a city.",
        |args: CityArgs| async move { Ok(format!("It is 72°F and sunny in {}.", args.city)) },
    );

    let mut events = tokedex::stream_tools_with_output::<WeatherSummary>(
        &router,
        RunRequest::new("openai/gpt-6-luna", "What is the weather in Tokyo?").options(RunOptions {
            tools: vec![get_weather],
            ..Default::default()
        }),
        RunOutputOptions {
            schema_name: Some("weather_summary".into()),
            description: Some("A concise weather answer.".into()),
        },
    );

    while let Some(event) = events.next().await {
        match event {
            RunEvent::ModelDelta {
                phase: RunModelPhase::Agent,
                delta,
                ..
            } => {
                if let Some(text) = delta.text {
                    print!("{text}");
                }
            }
            RunEvent::ToolCompleted {
                tool_call, result, ..
            } => println!("\n{} -> {result}", tool_call.name),
            RunEvent::RunCompleted {
                result: OutputRunResult::Completed(result),
            } => println!(
                "\nValidated output for {}: {}",
                result.output.city, result.output.summary
            ),
            RunEvent::RunCompleted {
                result: OutputRunResult::MaxSteps(_),
            } => println!("\nThe run exhausted its model-call budget before finalization."),
            RunEvent::RunFailed { error } | RunEvent::RunCancelled { error } => {
                return Err(std::io::Error::other(format!("{error:?}")).into());
            }
            _ => {}
        }
    }

    Ok(())
}
