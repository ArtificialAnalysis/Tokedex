# @tokedex/openai

OpenAI provider client for Tokedex. Compose it with `@tokedex/core` to call OpenAI
through the shared chat, streaming, and canonical response APIs. The main
`tokedex` package also re-exports `openai`.

## Installation

```sh
npm install @tokedex/core @tokedex/openai
```

## Usage

Set `OPENAI_API_KEY` and `OPENAI_MODEL` to your API key and an OpenAI model ID.

```ts
import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const router = createRouter({
  routes: [{ provider: openai(), model: process.env.OPENAI_MODEL! }],
});

const response = await chat(router, 'Explain quantum entanglement in one sentence.');
console.log(response.text);
```

`openai()` reads `OPENAI_API_KEY` when credentials are omitted. Pass `apiKey` as
a string or an asynchronous resolver to supply credentials explicitly. The
factory also accepts `baseUrl`, `headers`, and a custom `fetch` implementation.

Use the `api` option to select `responses` or `chat_completions` for canonical
execution. The chat API uses Chat Completions.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)

## License

MIT.
