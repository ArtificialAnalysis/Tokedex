# @tokedex/cohere

Cohere's v2 Chat API (`POST https://api.cohere.com/v2/chat`) as a Tokedex provider.

```ts
import { createRouter, chat } from '@tokedex/core';
import { cohere } from '@tokedex/cohere';

const router = createRouter({ routes: [{ provider: cohere(), model: '<a Cohere model id>' }] });
console.log((await chat(router, 'Hello!')).text);
```

`cohere()` reads `COHERE_API_KEY` unless you pass `apiKey`. The wire translation lives in
`@tokedex/codecs/cohere`. Reasoning models think by a token budget: set `reasoning.budgetTokens`
(or effort `none` to turn thinking off). A named effort level is refused.

An image for a model the catalogue lists as text only is refused before Cohere is asked. For a model
the catalogue doesn't list, say what it takes: `cohere({ inputModalities: ['image'] })`.
