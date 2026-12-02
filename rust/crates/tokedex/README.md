# Tokedex SDK for Rust

Tokedex calls models from OpenAI, Anthropic, Google, xAI, and other providers
through one async `Router`. Each API keeps its native request and response types,
including OpenAI Responses and Chat Completions, Anthropic Messages, and Gemini
GenerateContent. Use provider keys directly or connect to a Tokedex gateway.

## Install

Tokedex requires Rust 1.88 or later. In your Cargo project, replace `VERSION`
with the version listed on [crates.io](https://crates.io/crates/tokedex). Include
the full prerelease suffix when installing a preview.

```bash
cargo add tokedex@VERSION
cargo add tokio --features macros,rt-multi-thread
```

## Make a request

Set `OPENAI_API_KEY` and set `TOKEDEX_MODEL` to an OpenAI model ID from the
[model catalogue](https://tokedex.artificialanalysis.ai/sdk/models). The router
reads the provider key from the environment. Save this example as `src/main.rs`
and run it with `cargo run` to call the Responses API.

```rust,no_run
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let model = std::env::var("TOKEDEX_MODEL")?;
    let request = wire::ResponsesRequest::new(model, "Say hello in one sentence.");
    let response = router.responses().create(request).await?;
    println!("{}", response.output_text());
    Ok(())
}
```

## Keep building

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text) through any supported API.
- [Stream responses](https://tokedex.artificialanalysis.ai/sdk/streaming) or return [typed structured output](https://tokedex.artificialanalysis.ai/sdk/structured-output).
- Run tool loops with `run_tools` or `stream_tools`, and submit [Batch jobs](https://tokedex.artificialanalysis.ai/sdk/batch).
- [Connect to a gateway](https://tokedex.artificialanalysis.ai/sdk/gateway) to use centrally managed credentials and routing.

See the [SDK quickstart](https://tokedex.artificialanalysis.ai/sdk/quickstart)
and [Rust API reference](https://docs.rs/crate/tokedex) for more examples and
the complete API.
