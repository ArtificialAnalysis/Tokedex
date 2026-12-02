# Tokedex Rust examples

Each file in this directory is the smallest working program for one part of the
SDK, so you can copy it as a starting point. The `Router` examples call one
model, `openai/gpt-6-luna`; the `tokedex-core` examples build their own route to
`gpt-6-luna`.

TypeScript counterparts are in `typescript/examples/`, and Python counterparts in
`python/examples/` (`01_chat.py` … `12_async_router.py`).

## Run an example

The examples are the `tokedex-examples` package in this workspace, so they need
no separate install:

```bash
cd rust
export OPENAI_API_KEY='<your-openai-api-key>'
cargo run -p tokedex-examples --example 01_chat
```

Every example except `08_telemetry` calls OpenAI and can incur charges.
`08_telemetry` uses a stub provider and a custom `TelemetryTransport`, and needs
no key. To type-check every example without calling a provider:

```bash
cd rust
cargo check -p tokedex-examples --examples
```

Two examples read more environment variables:

- `10_router` calls a local OpenAI-compatible server instead when
  `TOKEDEX_LOCAL_URL` is set, with `TOKEDEX_MODEL` naming a model on that server.
- `11_batch` submits a job through a running gateway. Set
  `TOKEDEX_BATCH_BASE_URL` (the gateway address), `TOKEDEX_API_KEY` and
  `TOKEDEX_BATCH_MODEL`. It waits up to `TOKEDEX_BATCH_WAIT_SECONDS` (default
  300) and leaves an unfinished job running unless `TOKEDEX_BATCH_CANCEL=1`.

```bash
TOKEDEX_BATCH_BASE_URL='http://127.0.0.1:4000' TOKEDEX_API_KEY='<your-api-key>' TOKEDEX_BATCH_MODEL='<model-id>' \
  cargo run -p tokedex-examples --example 11_batch
```

## Examples

| Example         | What it shows                                                                |
| --------------- | ---------------------------------------------------------------------------- |
| `01_chat`       | `router.chat().completions().create` — one Chat Completions call             |
| `02_stream`     | `router.responses().stream` — Responses events as they arrive                |
| `03_structured` | `router.responses().parse::<T>` — output deserialized into your type        |
| `04_run`        | `run_tools()` and `tool()` — a tool-calling loop                             |
| `05_failover`   | `create_router()` with two routes — failover when the first key is rejected  |
| `06_hooks`      | `empty_response_patch()` and an `impl Hook` for `on_pre_submit`              |
| `07_sink`       | `LoggingSink` — one log line per request event                               |
| `08_telemetry`  | `tokedex_telemetry()` — the event batch it would send, offline               |
| `09_run_stream` | `stream_tools_with_output::<T>()` — tool-loop events and typed output        |
| `10_router`     | `Router` — models, Chat Completions, a continued Responses turn, `responses().parse` and `run_tools` |
| `11_batch`      | `router.batches()` — submit, poll, read or cancel a Batch job through a gateway |

## How the Rust SDK differs from TypeScript and Python

- The `tokedex-core` examples use the `tokedex_core`, `tokedex_openai` and
  `tokedex_telemetry` crates.
- Each `Route` holds its provider as an `Arc<dyn Provider>`.
- Calls take an options struct instead of optional arguments: `ChatCallOptions`
  for `tokedex-core`, `RunOptions` for `run_tools`.
- Typed tool runs are separate functions: `run_tools_with_output::<T>()` and
  `stream_tools_with_output::<T>()`.
- Schemas come from `schemars` and `serde`, not Zod or Pydantic.
- A hook implements the `Hook` trait and goes in `RouterConfig.hooks` as an
  `Arc<dyn Hook>`.
- The TypeScript `09-next-gateway-route.ts` and `10-observability-agent.ts`
  examples have no Rust counterpart.
