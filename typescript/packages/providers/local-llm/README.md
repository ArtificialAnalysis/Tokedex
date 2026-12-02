# @tokedex/local-llm

Ollama and LM Studio provider presets for Tokedex. Both use the server's
OpenAI-compatible Chat Completions API and compose with `@tokedex/core` for chat
and streaming. The main `tokedex` package also re-exports these presets.

## Installation

```sh
npm install @tokedex/core @tokedex/local-llm
```

## Usage

Start Ollama, load a model, and set `LOCAL_MODEL` to its model ID.

```ts
import { chat, createRouter } from '@tokedex/core';
import { ollama } from '@tokedex/local-llm';

const router = createRouter({
  routes: [{ provider: ollama(), model: process.env.LOCAL_MODEL! }],
});

const response = await chat(router, 'Explain quantum entanglement in one sentence.');
console.log(response.text);
```

`ollama()` connects to `http://localhost:11434` by default. For LM Studio, start
its local server and use `lmStudio()` from this package, which defaults to
`http://127.0.0.1:1234`.

Both presets accept `baseUrl`, an optional `apiKey`, `headers`, and a custom
`fetch` implementation. Set `capabilities` to declare additional features your
loaded model supports, such as tool calling or structured output.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)

## License

MIT.
