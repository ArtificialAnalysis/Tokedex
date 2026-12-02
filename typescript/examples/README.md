# Tokedex examples

Each file in this directory is the smallest working program for one part of the
SDK, so you can copy it as a starting point. `11-sdk.ts` and
`13-native-resources.ts` use the `Router` from `tokedex` and call the router
IDs in `models.ts`, which the docs share and `pnpm export:docs-data`
writes. Most other examples build their own route to `gpt-6-luna` with
`createRouter` from `@tokedex/core`; `08-telemetry.ts` uses a stub provider and
`09-next-gateway-route.ts` calls a gateway.

Python counterparts are in `python/examples/` (`01_chat.py` … `12_async_router.py`),
and Rust counterparts in `rust/examples/` (`01_chat` … `11_batch`).

## Run an example

From the `typescript/` directory of a checkout of this repository:

```bash
pnpm install
export OPENAI_API_KEY='<your-openai-api-key>'
pnpm tsx examples/01-chat.ts
```

Every example except `08-telemetry.ts` calls OpenAI and can incur charges.
`08-telemetry.ts` uses a stub provider and a logging `fetch`, and needs no key.
`13-native-resources.ts` calls the model in `TOKEDEX_MODEL` when it is set.

## Examples

| Example                     | What it shows                                                      |
| --------------------------- | ------------------------------------------------------------------ |
| `01-chat.ts`                | `chat()` — one request and response                                |
| `02-stream.ts`              | `streamText()` from `@tokedex/stream-utils` — text as it arrives   |
| `03-structured.ts`          | `structured()` — output validated against a Zod schema             |
| `04-run.ts`                 | `run()`, `tool()` and `outputSchema` — a tool-calling loop         |
| `05-failover.ts`            | `createRouter()` with two routes — failover when the first key is rejected |
| `06-hooks.ts`               | `emptyResponsePatch()` and an inline `onPreSubmit` hook            |
| `07-sink.ts`                | `LoggingSink()` — one log line per request event                   |
| `08-telemetry.ts`           | `tokedexTelemetry()` — the event batch it would send, offline      |
| `09-next-gateway-route.ts`  | A call to a gateway embedded in a Next.js route                    |
| `10-observability-agent.ts` | A small tool run whose traces go to a running gateway's **Observability** |
| `11-sdk.ts`                 | `Router` — Chat Completions, `responses.parse` and a custom model  |
| `12-run-stream.ts`          | `runStream()` — run, tool, step and final events                   |
| `13-native-resources.ts`    | `Router` — Responses, Chat Completions, Messages and token counting |

## Call a gateway embedded in Next.js

`09-next-gateway-route.ts` calls a gateway embedded in a Next.js catch-all
route, such as `app/api/ai/[...path]/route.ts`, at `/api/ai/v1/responses`. The
route builds the gateway with `createCompiledGatewayApp` from `@tokedex/gateway`.

Set the master key the route uses, and a provider key:

```bash
export TOKEDEX_MASTER_KEY="$(openssl rand -hex 32)"   # give the Next.js route this same value
export OPENAI_API_KEY='<your-openai-api-key>'
```

Optionally, set the route's address and the model to call:

```bash
export TOKEDEX_GATEWAY_BASE_URL='http://localhost:3000/api/ai'
export TOKEDEX_GATEWAY_MODEL='aa/cheapest'
```

`10-observability-agent.ts` also needs `TOKEDEX_OBSERVABILITY_INGEST_TOKEN`, the
ingest token of the gateway that receives its traces, and sends them to
`TOKEDEX_GATEWAY_URL` (default `http://127.0.0.1:4000`).
