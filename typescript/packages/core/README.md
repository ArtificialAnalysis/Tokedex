# @tokedex/core

Core execution for Tokedex. Compose provider routes and call them through shared
chat, streaming, structured-output, and tool-execution APIs. The package owns
retry and failover behavior, lifecycle hooks, sinks, and canonical request types.

For the catalogue-backed `Router` and a single import for built-in providers,
use the `tokedex` package.

## Installation

```sh
npm install @tokedex/core @tokedex/openai
```

## Usage

Set `OPENAI_API_KEY` and `OPENAI_MODEL` for the provider account you want to use.

```ts
import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const router = createRouter({
  routes: [{ provider: openai(), model: process.env.OPENAI_MODEL! }],
});

const response = await chat(router, 'Reply with a short greeting.');
console.log(response.text);
```

`stream` yields chat deltas. `structured` validates structured responses, and
`run` and `runStream` execute tool workflows. `respond` and `streamResponse`
expose canonical Responses execution. Canonical schemas and types are exported
from `@tokedex/core/ir`, and provider-author helpers are available from
`@tokedex/core/provider-utils`.

Use an ESM project with a supported Node.js version. TypeScript declarations are
included.

## Documentation

- [SDK overview](https://tokedex.artificialanalysis.ai/sdk)
- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)
- [Hooks and sinks](https://tokedex.artificialanalysis.ai/sdk/hooks-and-sinks)
