# @tokedex/telemetry

Opt-in telemetry for Tokedex. Buffer lifecycle metadata and send event batches
to a collector you operate. Events include request shape, usage, timing, and
error metadata. Prompts, completion text, and tool arguments are excluded from
the event schema.

## Installation

```sh
npm install @tokedex/core @tokedex/openai @tokedex/telemetry
```

## Usage

Set `OPENAI_API_KEY`, `OPENAI_MODEL`, and `TOKEDEX_TELEMETRY_ENDPOINT`. The endpoint
must accept the published `EventBatchSchema` format.

```ts
import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { flushTelemetry, tokedexTelemetry } from '@tokedex/telemetry';

const telemetry = tokedexTelemetry({
  endpoint: process.env.TOKEDEX_TELEMETRY_ENDPOINT!,
});
const router = createRouter({
  routes: [{ provider: openai(), model: process.env.OPENAI_MODEL! }],
  sinks: [telemetry.sink],
});

await chat(router, 'Reply with a short greeting.');
await flushTelemetry(telemetry);
```

An endpoint is required. `collectorToken` optionally authenticates to that
endpoint. `maxBatch` defaults to 50 events, and `sampleRate` defaults to 1.
Batches flush when they reach the size threshold or when you call
`flushTelemetry`. Call it before shutdown to send remaining buffered events.

## Documentation

- [Telemetry configuration and event schema](https://tokedex.artificialanalysis.ai/sdk/observability)
- [Hooks and sinks](https://tokedex.artificialanalysis.ai/sdk/hooks-and-sinks)
