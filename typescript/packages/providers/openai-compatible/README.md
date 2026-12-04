# @tokedex/openai-compatible

Provider clients for OpenAI-compatible servers and xAI. Use `openAiCompatible`
with a hosted or local Chat Completions endpoint, or use `xai` for xAI's built-in
configuration. The main `tokedex` package re-exports both factories.

## Installation

```sh
npm install @tokedex/core @tokedex/openai-compatible
```

## Usage

Set `MODEL_BASE_URL`, `MODEL_API_KEY`, and `MODEL_ID` for your upstream server.
For a server at `https://example.com/v1/chat/completions`, use
`https://example.com` as the base URL.

```ts
import { chat, createRouter } from '@tokedex/core';
import { openAiCompatible } from '@tokedex/openai-compatible';

const provider = openAiCompatible({
  baseUrl: process.env.MODEL_BASE_URL!,
  apiKey: process.env.MODEL_API_KEY!,
});
const router = createRouter({
  routes: [{ provider, model: process.env.MODEL_ID! }],
});

const response = await chat(router, 'Explain quantum entanglement in one sentence.');
console.log(response.text);
```

The default path prefix is `/v1`. Set `pathPrefix` for a server with a different
API path. Omit `apiKey` for a server that accepts unauthenticated requests.
Credentials can also be supplied through an asynchronous `apiKey` resolver.

Streaming is available by default. Declare additional model capabilities through
the `capabilities` option according to what the upstream model supports.

For xAI, use `xai()` with `XAI_API_KEY` or an explicit `apiKey`. Local Ollama and
LM Studio presets are available in `@tokedex/local-llm`.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)

## License

MIT.
