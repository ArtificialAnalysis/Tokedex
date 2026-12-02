# @tokedex/anthropic

Anthropic Messages provider client for Tokedex. Compose it with `@tokedex/core`
to use Anthropic models through the shared chat, streaming, and canonical
response APIs. The main `tokedex` package also re-exports `anthropic`.

## Installation

```sh
npm install @tokedex/core @tokedex/anthropic
```

## Usage

Set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` to your API key and an Anthropic
model ID.

```ts
import { chat, createRouter } from '@tokedex/core';
import { anthropic } from '@tokedex/anthropic';

const router = createRouter({
  routes: [{
    provider: anthropic({ maxOutputTokens: 64000 }),
    model: process.env.ANTHROPIC_MODEL!,
  }],
});

const response = await chat(router, 'Explain quantum entanglement in one sentence.');
console.log(response.text);
```

`anthropic()` reads `ANTHROPIC_API_KEY` when credentials are omitted. Pass
`apiKey` as a string or an asynchronous resolver to supply credentials
explicitly. The factory also accepts `baseUrl`, `headers`, and a custom `fetch`
implementation.

`maxOutputTokens` supplies the default output limit for requests that omit one.
Keep it within the model's own maximum: 64000 fits every current Claude model,
and a reasoning model's thinking counts against it.
The provider uses reviewed catalogue metadata for model-specific behavior.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)

## License

MIT.
