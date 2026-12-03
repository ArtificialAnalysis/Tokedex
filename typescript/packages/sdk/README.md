# Tokedex

The TypeScript SDK for Tokedex. Its `Router` object speaks OpenAI Responses, OpenAI Chat Completions, Anthropic Messages and Gemini GenerateContent, each with that API's own request and response fields, and calls OpenAI, Anthropic, Google, xAI and other providers either directly from your process or through a Tokedex gateway.

## Install

```sh
npm install @tokedex/sdk
```

Use a supported Node.js LTS release (see `engines` in [the SDK’s `package.json`](https://github.com/ArtificialAnalysis/Tokedex/blob/main/typescript/packages/sdk/package.json)) and an ESM project (`"type": "module"` in `package.json`). TypeScript declarations are included.

## Call a model

`new Router()` reads each provider's key from its environment variable or from the `credentials` option. To run all four calls below, set `OPENAI_API_KEY` for the first three and `GEMINI_API_KEY` for the last. Each property names the API it speaks:

```ts
import { Router } from '@tokedex/sdk';

const router = new Router();

// OpenAI Responses
const response = await router.responses.create({ model: 'openai/gpt-6-luna', input: 'Say hello.' });
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}

// OpenAI Chat Completions
const completion = await router.chat.completions.create({
  model: 'openai/gpt-6-luna',
  messages: [{ role: 'user', content: 'Say hello.' }],
});
console.log(completion.choices[0]?.message.content);

// Anthropic Messages
const message = await router.messages.create({
  model: 'openai/gpt-6-luna',
  messages: [{ role: 'user', content: 'Say hello.' }],
});
for (const block of message.content) if (block.type === 'text') console.log(block.text);

// Gemini GenerateContent takes Gemini models only.
const generated = await router.generateContent.create({
  model: 'google/gemini-3.5-flash-lite',
  contents: [{ role: 'user', parts: [{ text: 'Say hello.' }] }],
});
for (const part of generated.candidates?.[0]?.content?.parts ?? []) {
  if ('text' in part && !part.thought) console.log(part.text);
}
```

Every API streams: call `.stream(request)` on `router.responses`, `router.chat.completions` or `router.messages`, or `router.generateContent`, and iterate the events. Protocol headers such as `anthropic-version` go in a call's `headers` option. `router.messages.countTokens(request)` counts a Messages request's input tokens.

## Get structured output and run tools

`router.responses.parse` sends a Responses request with your Zod schema as its `textFormat` and returns the reply with `outputParsed`, the validated value. `outputParsed` is `null` for a refusal, a reply with only tool calls or an incomplete reply. `runTools(router, prompt, options)` runs your tool callbacks in a loop until the model answers, and `streamTools` streams the same run as events:

```ts
import { Router, runTools, tool } from '@tokedex/sdk';
import * as z from 'zod';

const router = new Router();

const parsed = await router.responses.parse({
  model: 'openai/gpt-6-luna',
  input: 'Name a primary colour.',
  textFormat: z.object({ colour: z.string() }),
});
console.log(parsed.outputParsed?.colour);

const getWeather = tool({
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: z.object({ city: z.string() }),
  execute: ({ city }) => `It is sunny in ${city}.`,
});
const run = await runTools(router, 'What is the weather in Tokyo?', { model: 'openai/gpt-6-luna', tools: [getWeather] });
console.log(run.finalResponse.text);
```

To run the tool loop in your own code instead, declare the tools in a native request: the reply holds the function call, and you send its result in the next request.

## Call a gateway

Give the `Router` a gateway address and an API key, and the same calls go through your Tokedex gateway, which holds the provider credentials and chooses the provider:

```ts
import { Router } from '@tokedex/sdk';

const router = new Router({
  baseUrl: 'http://127.0.0.1:4000',
  apiKey: process.env.TOKEDEX_API_KEY!,
  headers: { 'x-tokedex-trace': 'false' },
  onResponseHeaders: (headers) => console.log(headers['x-tokedex-provider']),
});
```

`headers` go on every request, and `onResponseHeaders` receives the routing, quota and request ID headers of each response. An error response from the gateway throws a `GatewayHttpError` with its `status`.

## List models

`await router.models.list()` returns one row for each model and API, with its `id`, `client_dialect_id`, `context_window`, `max_input_tokens` and `native_batch` support. An ID that starts with `aa/` is a router, which chooses a model for each request and falls back to the next one when a call fails.

## Add your own models

`customModels` serves an OpenAI Chat Completions, OpenAI Responses or Anthropic Messages server beside the built-in models, under the ID you choose:

```ts
import { Router } from '@tokedex/sdk';

const router = new Router({
  customModels: [{
    model: 'local/llama',
    protocol: 'openai.chat-completions',
    baseUrl: 'http://localhost:11434',
    upstreamModel: 'llama3.2',
  }],
});
```

## Run Batch jobs

`router.batches` submits a job to a provider's Batch API, with your provider keys or through a gateway:

```ts
import { Router } from '@tokedex/sdk';

const router = new Router();

const job = await router.batches.create({
  model: 'openai/gpt-6-luna',
  operation: 'chat.completions',
  items: [{ customId: 'question-1', body: { messages: [{ role: 'user', content: 'Say hello.' }] } }],
});

const status = await router.batches.retrieve(job.id);
console.log(status.native);
```

Keep the job ID. When the job finishes, `router.batches.results(job.id)` returns a file stream, inline records or download links, in the form the provider returns them.

For polling, results and errors, see [Batch jobs](https://tokedex.artificialanalysis.ai/sdk/batch).

## Build your own routes

To list your own providers and models in order of preference, or to add hooks, sinks and telemetry, use `createRouter` and the `chat`, `stream`, `structured` and `run` functions from `@tokedex/core`, with provider clients from `@tokedex/openai`, `@tokedex/anthropic`, `@tokedex/google`, `@tokedex/openai-compatible` and `@tokedex/local-llm`.

## Learn more

The [SDK documentation](https://tokedex.artificialanalysis.ai/sdk) covers each API, streaming, structured output, tools, [gateways](https://tokedex.artificialanalysis.ai/sdk/gateway) and [Batch jobs](https://tokedex.artificialanalysis.ai/sdk/batch).
