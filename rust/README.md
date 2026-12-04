# Tokedex (Rust)

The Tokedex Rust SDK routes requests to language models across providers.
Its Cargo workspace lives under [`crates/`](./crates). The `tokedex` crate is the
SDK: its `Router` object calls
models from OpenAI, Anthropic, Google, xAI and other providers, speaks OpenAI
Responses, OpenAI Chat Completions, Anthropic Messages and Gemini
GenerateContent, and runs Batch jobs. Its `run_tools` and `stream_tools`
functions run tool loops.

Requires Rust 1.88 or later. The full documentation is at
<https://tokedex.artificialanalysis.ai>.

## Install

```bash
cargo add tokedex
cargo add tokio --features macros,rt-multi-thread
```

From a checkout, build the workspace, run its tests with
[cargo-nextest](https://nexte.st) and run the doctests with Cargo:

```bash
cd rust
cargo build
cargo nextest run --workspace --all-features
cargo test --doc --workspace --all-features
```

## Call a model with the Router

Each method of the `Router` reaches one API and takes that API's own request,
built from the types in `tokedex::wire`: `router.responses()` takes OpenAI
Responses requests and `router.chat().completions()` takes OpenAI Chat
Completions requests. The `Router` reads provider keys, such as
`OPENAI_API_KEY`, from the environment.

```rust,no_run
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let prompt = r#"Reply with exactly the word "hello"."#;

    let response = router
        .responses()
        .create(wire::ResponsesRequest::new("openai/gpt-6-luna", prompt))
        .await?;
    println!("{}", response.output_text());

    let request = wire::ChatCompletionsRequest::new("openai/gpt-6-luna", vec![wire::Message::user(prompt)]);
    let completion = router.chat().completions().create(request).await?;
    if let Some(wire::Content::Text(text)) = &completion.choices[0].message.content {
        println!("{text}");
    }
    Ok(())
}
```

Save it as `src/main.rs` and run it. The call uses your OpenAI account and can
incur charges.

```bash
export OPENAI_API_KEY='<your-openai-api-key>'
cargo run
```

The program prints `hello` twice. Each reply has that API's own fields:
`output_text()` joins the text of a Responses reply, and a Chat Completions reply
keeps its text in `choices[0].message.content`. Clones of a `Router` share its
connections and stored conversations.

## Use the other APIs

The same object serves the other APIs. [Call models with the
Router](https://tokedex.artificialanalysis.ai/sdk/generate-text) shows each
call.

- **Anthropic Messages:** `router.messages().create(wire::MessagesRequest::new(model, messages))`.
  `router.messages().count_tokens(request)` returns `input_tokens`, with
  `estimated` set when the count is an estimate.
- **Gemini GenerateContent:** `router.generate_content().create(model, request)`
  takes a `wire::GeminiRequest` and Gemini models only, such as
  `google/gemini-3.5-flash-lite`.
- **Streaming:** `.stream(request)` on `responses()`, `chat().completions()` and
  `messages()`, and `router.generate_content().stream(model, request)`, return a
  stream of the API's own events; read it with `tokedex::StreamExt`. Dropping the
  stream closes the request. See [Stream
  responses](https://tokedex.artificialanalysis.ai/sdk/streaming).
- **Structured output:** `router.responses().parse::<T>(wire::ResponsesRequest::new(model, input))`
  returns the Responses reply in `response` and `T` in `output_parsed`, or
  `None` for a refusal or an incomplete answer, for any `T` that derives
  `Deserialize` and `JsonSchema`. See [Get structured
  output](https://tokedex.artificialanalysis.ai/sdk/structured-output).
- **Tool runs:** a request that declares tools returns the model's tool calls to
  your code. To run your tool functions automatically,
  `tokedex::run_tools(&router, RunRequest::new(model, prompt).options(RunOptions { tools, ..Default::default() }))`
  calls the model, runs the tools it asks for and calls it again until it
  answers; `stream_tools` yields each step as it happens. For typed final output,
  use `run_tools_with_output::<T>` or `stream_tools_with_output::<T>`.

## List the models you can call

`router.models().list()` returns one row for each model and API your provider
keys reach, with its context window and Batch support.

```rust,no_run
use tokedex::Router;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    for model in router.models().list().await? {
        println!("{} {} {:?}", model.id, model.client_dialect_id, model.context_window);
    }
    Ok(())
}
```

An ID that starts with `aa/`, such as `aa/cheapest`, is a router: it chooses a
model for each request and falls back to the next one when a call fails.

## Call a gateway with the same object

Build the `Router` from a gateway's address and an API key, and the same calls go
through the gateway. The gateway then holds the provider credentials, chooses the
routes and stores conversations.

```rust,no_run
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(
        std::env::var("TOKEDEX_URL")?,
        std::env::var("TOKEDEX_API_KEY")?,
    ))?;
    let response = router
        .responses()
        .create(wire::ResponsesRequest::new("openai/gpt-6-luna", "Hello"))
        .await?;
    println!("{}", response.output_text());
    Ok(())
}
```

`TOKEDEX_URL` is the gateway address without `/v1`, such as
`http://127.0.0.1:4000`. [Call a gateway with the
Router](https://tokedex.artificialanalysis.ai/sdk/gateway) covers
headers and response metadata.

## Run Batch jobs

`router.batches()` submits a provider Batch job, then checks it, reads its
results and cancels it. It works with provider keys alone and through a gateway.

```rust,no_run
use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchSubmission, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let batches = router.batches();
    let submission = BatchSubmission {
        model: "openai/gpt-6-luna".into(),
        operation: BatchOperation::Responses,
        items: vec![BatchItem {
            custom_id: "first".into(),
            body: json!({ "input": "Summarize this." }),
        }],
        client_dialect_id: None,
    };
    let job = batches.create(&submission, Default::default()).await?;
    println!("{}", job.id);
    Ok(())
}
```

Keep `job.id`: `retrieve`, `results` and `cancel` take it. Without a gateway, the
first Batch call creates a key file, `tokedex/batch-receipt.key` in your state
directory (`XDG_STATE_HOME`, `~/.local/state`, or `LOCALAPPDATA` on Windows).
Keep it to reopen jobs after a restart, or set `TOKEDEX_BATCH_RECEIPT_SECRET` to
share one secret across hosts. [Batch
jobs](https://tokedex.artificialanalysis.ai/sdk/batch) covers polling
and reading results.

## Set provider keys

The `Router` reads each provider's key from the environment when it sends a
request. Set `RouterOptions::credentials` to look keys up some other way, by the
same names.

| Provider    | Environment variable  |
|-------------|-----------------------|
| OpenAI      | `OPENAI_API_KEY`      |
| Anthropic   | `ANTHROPIC_API_KEY`   |
| Google      | `GEMINI_API_KEY`      |
| xAI         | `XAI_API_KEY`         |

[Provider keys](https://tokedex.artificialanalysis.ai/sdk/provider-keys) lists every
provider and covers OpenAI-compatible providers, LM Studio and Ollama.

## Build your own routes

To list your own providers and models in order of preference, or to add hooks
and sinks, use `create_router` with the `chat`, `stream`, `structured` and `run`
functions from the `tokedex-core` crate, and the provider clients from the
provider crates, such as `tokedex-openai`. [Route across providers with
failover](https://tokedex.artificialanalysis.ai/sdk/routes-and-failover)
shows how.

## SDK examples

Runnable examples are in [`examples/`](./examples), in the `tokedex-examples`
package:

```bash
cd rust
export OPENAI_API_KEY='<your-openai-api-key>'
cargo run -p tokedex-examples --example 01_chat
```

[`examples/README.md`](./examples/README.md) lists them all. `08_telemetry` runs
offline and needs no key.

## Crates

- `tokedex` — the SDK: the `Router` object and its API, model and Batch methods, and the `run_tools` functions
- `tokedex-bundle` — one crate that re-exports the SDK, with an optional `telemetry` feature
- `tokedex-catalogue` — the built-in list of providers and models
- `tokedex-engine` — chooses the provider for each `Router` call, fails over and keeps conversation state
- `tokedex-core` — request and response types, `create_router`, hooks, sinks and tools
- `tokedex-openai` · `tokedex-anthropic` · `tokedex-google` · `tokedex-openai-compatible` · `tokedex-local-llm` — providers
- `tokedex-codecs` — converts requests and responses between each API's format and the SDK's types
- `tokedex-credential-envelope` — encrypts stored provider credentials
- `tokedex-stream-utils` — streaming helpers
- `tokedex-telemetry` — OpenTelemetry trace export
- `tokedex-test-suite` — contract tests for provider implementations
