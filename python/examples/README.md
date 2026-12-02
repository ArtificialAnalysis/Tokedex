# Tokedex Python SDK examples

Each file in this directory is the smallest working program for one part of the
SDK, so you can copy it as a starting point. The `Router` examples call one
model, `openai/gpt-6-luna`; the `tokedex.core` examples build their own route to
`gpt-6-luna`.

TypeScript counterparts are in `typescript/examples/`, and Rust counterparts in
`rust/examples/` (`01_chat` … `11_batch`).

## Run an example

From a checkout of this repository:

```bash
cd python
uv sync --all-extras
export OPENAI_API_KEY='<your-openai-api-key>'
uv run python examples/01_chat.py
```

Every example except `08_telemetry.py` calls OpenAI and can incur charges.
`08_telemetry.py` uses a stub provider and a mocked HTTP transport, and needs no
key.

Two examples read more environment variables:

- `10_router.py` calls a local OpenAI-compatible server instead when
  `TOKEDEX_LOCAL_URL` is set, with `TOKEDEX_MODEL` naming a model on that server.
- `11_batch.py` submits a job through a running gateway. Set
  `TOKEDEX_BATCH_BASE_URL` (the gateway address), `TOKEDEX_API_KEY` and
  `TOKEDEX_BATCH_MODEL`. It waits up to `TOKEDEX_BATCH_WAIT_SECONDS` (default
  300) and leaves an unfinished job running unless `TOKEDEX_BATCH_CANCEL=1`.

```bash
TOKEDEX_BATCH_BASE_URL='http://127.0.0.1:4000' TOKEDEX_API_KEY='<your-api-key>' TOKEDEX_BATCH_MODEL='<model-id>' \
  uv run python examples/11_batch.py
```

## Examples

| Example              | What it shows                                                                  |
| -------------------- | ------------------------------------------------------------------------------ |
| `01_chat.py`         | `Router.chat.completions.create()` — one synchronous Chat Completions call     |
| `02_stream.py`       | `stream_text()` from `tokedex.stream_utils` — text as it arrives               |
| `03_structured.py`   | `structured()` — output validated against a Pydantic model                     |
| `04_run.py`          | `run()` and `tool()` — a tool-calling loop                                     |
| `05_failover.py`     | `create_router()` with two routes — failover when the first key is rejected    |
| `06_hooks.py`        | `empty_response_patch()` and your own `on_pre_submit` hook                     |
| `07_sink.py`         | `LoggingSink()` — one log line per request event                               |
| `08_telemetry.py`    | `tokedex_telemetry()` — the event batch it would send, offline                 |
| `09_run_stream.py`   | `run_stream()` — tool-loop events and typed final output                       |
| `10_router.py`       | `Router` — models, Chat Completions, a continued Responses turn, `responses.parse` and `run_tools` |
| `11_batch.py`        | `router.batches` — submit, poll, read or cancel a Batch job through a gateway  |
| `12_async_router.py` | `AsyncRouter` — an async call, and a stream closed early                       |

## How the Python SDK differs from TypeScript

- `Router` is synchronous; `AsyncRouter` is the async one. Both take request
  fields as snake_case keyword arguments.
- `create_router` takes keyword arguments only: `create_router(routes=[Route(...)])`.
- Schemas are Pydantic models, not Zod schemas.
- Hook stages are snake_case: `Hooks(on_pre_submit=[...])`.
- The TypeScript `09-next-gateway-route.ts` and `10-observability-agent.ts`
  examples have no Python counterpart.
