//! `ResponsesResource::parse` — schemars/serde-typed JSON output.
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{Router, wire::ResponsesRequest};

#[derive(Debug, Deserialize, JsonSchema)]
struct Country {
    capital: String,
    population: u64,
    country_code: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let result = router.responses().parse::<Country>(ResponsesRequest::new(
        "openai/gpt-6-luna",
        "What is the capital of France? Include population and ISO 3166-1 alpha-2 country code.",
    )).await?;
    let country = result
        .output_parsed
        .ok_or("no completed structured answer")?;
    println!(
        "{} ({}) has population {}",
        country.capital, country.country_code, country.population
    );
    Ok(())
}
