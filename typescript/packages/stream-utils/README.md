# @tokedex/stream-utils

Text helpers for Tokedex chat streams. `streamText` yields text chunks directly,
and `collectText` combines the text in an async iterable of chat deltas.

## Installation

```sh
npm install @tokedex/core @tokedex/openai @tokedex/stream-utils
```

## Usage

Set `OPENAI_API_KEY` and `OPENAI_MODEL` for your provider account.

```ts
import { createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { streamText } from '@tokedex/stream-utils';

const router = createRouter({
  routes: [{ provider: openai(), model: process.env.OPENAI_MODEL! }],
});

for await (const text of streamText(router, 'Write a short greeting.')) {
  process.stdout.write(text);
}
```

Both helpers consume text fields only. Use `stream` from `@tokedex/core` when
you need tool-call deltas, reasoning, finish reasons, or usage information.
The `tokedex` package also re-exports both text helpers.

## Documentation

- [SDK overview](https://tokedex.artificialanalysis.ai/sdk)
