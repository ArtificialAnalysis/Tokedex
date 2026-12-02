# @tokedex/google

Google Gemini provider client for Tokedex, using the AI Studio generate-content
API. Compose it with `@tokedex/core` for the shared chat, streaming, and canonical
response APIs. The main `tokedex` package also re-exports `google`.

## Installation

```sh
npm install @tokedex/core @tokedex/google
```

## Usage

Set `GEMINI_API_KEY` and `GEMINI_MODEL` to your AI Studio API key and a Gemini
model ID.

```ts
import { chat, createRouter } from '@tokedex/core';
import { google } from '@tokedex/google';

const router = createRouter({
  routes: [{ provider: google(), model: process.env.GEMINI_MODEL! }],
});

const response = await chat(router, 'Explain quantum entanglement in one sentence.');
console.log(response.text);
```

`google()` checks `GEMINI_API_KEY`, `GOOGLE_AI_API_KEY`, and `GOOGLE_API_KEY` in
that order when credentials are omitted. Pass `apiKey` as a string or an
asynchronous resolver to supply credentials explicitly. The factory also accepts
`baseUrl`, `headers`, and a custom `fetch` implementation.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)

## License

MIT.
