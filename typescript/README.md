# Tokedex (TypeScript)

The **reference implementation** of Tokedex includes a router for language
models across providers and an OpenAI/Anthropic-compatible gateway.
The shared [conformance vectors](../conformance) capture behavior across languages.
Python and Rust have SDK ports; Go remains a placeholder. This
repository includes the TypeScript self-hosted gateway and all three SDKs.

The SDK's `Router` object (the `@tokedex/sdk` package on npm) speaks OpenAI Responses, OpenAI Chat Completions, Anthropic Messages and Gemini GenerateContent, each with that API's own request and response fields. `new Router()` calls providers from your process with provider keys from the environment; `await router.models.list()` lists the model IDs and the API each speaks, and `customModels` adds your own OpenAI Chat Completions, OpenAI Responses or Anthropic Messages server. `new Router({ baseUrl, apiKey })` sends the same calls through a running gateway. The gateway, the managed Worker and the SDK share one serving engine. For routes you choose yourself, import `createRouter({ routes })` from `@tokedex/core`.

For the full API walkthrough — entry points, providers, hooks, sinks,
telemetry, and observability — see the [root README](../README.md).

To use the SDK in your app, run `npm install @tokedex/sdk`. While the npm
packages are restricted, authenticate with an account or token that has read
access to the `@tokedex` packages.

## Packages

| Package | What it is |
| --- | --- |
| `@tokedex/sdk` | The SDK: the `Router`, with OpenAI Responses, OpenAI Chat Completions, Anthropic Messages and Gemini GenerateContent resources, structured output, tool runs, model listing and Batch, directly or through a gateway |
| `@tokedex/core` | Caller-routed `createRouter`, the four entry points (`chat` / `stream` / `structured` / `run`), including typed run output and `runStream()` events, plus hooks, sinks, errors, canonical types |
| `@tokedex/openai` · `@tokedex/anthropic` · `@tokedex/local-llm` | Providers (OpenAI, Anthropic, local / OpenAI-compatible) |
| `@tokedex/stream-utils` | `streamText()` / `collectText()` helpers |
| `@tokedex/telemetry` | Opt-in, metadata-only telemetry sink |
| `@tokedex/gateway` | The proxy gateway: OpenAI/Anthropic-compatible ingress, the embedded dashboard, OTLP observability + external drains |
| `@tokedex/_test-suite` | Provider contract-test harness (for provider authors) |

## Quick start

```bash
cd typescript
pnpm install
pnpm build      # tsc -b across all packages
pnpm test       # complete test suite for final validation
```

During development, rerun the failing test or file first, then its affected
package. Every package is a Vitest project named after the package. After
installing dependencies, prepare references with `pnpm build:refs` (tests load
workspace packages from their built `dist`) and refresh them after changing
compiled dependencies:

```sh
pnpm exec vitest run packages/engine/src/boundary.test.ts -t 'test name or regex'
pnpm exec vitest run packages/engine/src/boundary.test.ts
pnpm exec vitest run --project @tokedex/engine
```

Vitest does not type-check: run `pnpm typecheck:tests` after editing tests. The
gateway's database tests (`--project @tokedex/gateway:database`) start their
own Postgres and Redis containers and need only a local Docker. Run
`pnpm build && pnpm test && pnpm lint` once the change is ready for final
validation.

Run an example. `11-sdk.ts` and `13-native-resources.ts` show the `Router`; each example calls a provider and can incur charges:

```bash
export OPENAI_API_KEY='<your-openai-api-key>'
pnpm tsx examples/11-sdk.ts
```

See [`examples/README.md`](./examples/README.md) for the full list and
[`../docs`](../docs) for architecture and the "add a provider" guide.

## Gateway

`@tokedex/gateway` is a self-hostable, OpenAI/Anthropic-compatible proxy. After
`pnpm build`, its CLI lives at `packages/gateway/dist/cli.js` (bin name
`tokedex-gateway`) and has three modes:

```bash
# store mode — interactive setup wizard on first run, then serves the
# data plane + control plane on :4000
node packages/gateway/dist/cli.js

# declarative mode — data plane only, from a YAML/JSON config
node packages/gateway/dist/cli.js --config ./gateway.yaml

# control-plane verbs + help
node packages/gateway/dist/cli.js keys list
node packages/gateway/dist/cli.js --help
```

Store mode persists to `~/.tokedex/config.json`.

### Observability

The gateway records traces into its embedded store for the dashboard, and wires
OTLP drains from the environment
(`compiled/config-server.ts` → `createGatewayObservabilityFromEnv`); see the
[usage and observability guide](../docs-website/content/gateway/requests-and-sessions.md).
Requests are recorded by default;
`x-tokedex-trace: false` opts a request out. Capturing prompt, response and tool text
in the embedded store requires both `TOKEDEX_OBSERVABILITY_TEXT_CAPTURE=1`
on the server and `x-tokedex-trace-text: true` on the request. Configured exporters
receive text according to their own capture policy; see the
[observability reference](https://tokedex.artificialanalysis.ai/gateway/export-traces#send-traces-to-a-named-service).

## Conformance

Behaviour is pinned by the shared [conformance vectors](../conformance).
Every declared provider capability is
verified by the contract suite in `@tokedex/_test-suite`. Re-export the
vectors with `pnpm export:conformance`.
