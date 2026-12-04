---
title: Adding a provider
description: Build a TypeScript provider package, prove it with the shared contract suite and serve it from the catalogue.
---

# Adding a provider

In this guide, you add a TypeScript provider package that lets the router call one provider's language model API, and prove it against the shared contract suite. The snippets are adapted from `@tokedex/openai-compatible` and `@tokedex/local-llm`.

## Prerequisites

- A checkout of this repository with dependencies installed (`cd typescript && pnpm install`). Use a supported Node.js LTS release as specified by `engines` in [`package.json`](https://github.com/ArtificialAnalysis/Tokedex/blob/main/typescript/package.json).
- A recorded success response and recorded error responses from the vendor's API, for the contract fixtures.

Paths below are relative to `typescript/`. Run `pnpm` from there.

## Understand the provider interface

A provider is a `ProviderClient`: an object that translates the canonical `@tokedex/core` request and response to and from one vendor's wire format.

```ts check=skip
interface BaseProviderClient {
  readonly name: string;
  readonly capabilities: ReadonlySet<ProviderCapability>;
  chat(req: ChatRequest, ctx: RequestContext): Promise<ChatResponse>;
  close?(): Promise<void>;
}
```

Build a provider with `defineProvider({ ... })`, which checks at compile time that every capability you declare has its method.

A provider package works on its own, without the gateway or the catalogue. Pass it to core's `createRouter`:

```ts check=skip
import { createRouter, chat } from '@tokedex/core';
import { myProvider } from '@tokedex/my-provider';

const router = createRouter({
  routes: [{ provider: myProvider({ apiKey: '...' }), model: 'my-model-v1' }],
});
const res = await chat(router, 'Hello!');
```

## Step 1: Scaffold the package

Create the package under `packages/providers/<name>/`:

```
packages/providers/my-provider/
├── package.json
├── tsconfig.json
├── LICENSE
└── src/
    ├── index.ts              # public surface (re-exports)
    ├── my-provider.ts        # the factory + ProviderClient
    ├── contract.fixtures.ts
    └── contract.test.ts      # opts into the shared contract suite
```

### `package.json`

```json
{
  "name": "@tokedex/my-provider",
  "version": "0.0.1",
  "description": "My-vendor provider plugin for Tokedex.",
  "license": "MIT",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsc -b",
    "test": "node --import tsx --test \"src/**/*.test.ts\"",
    "prepack": "tsc -b"
  },
  "dependencies": {
    "@tokedex/core": "workspace:*"
  },
  "devDependencies": {
    "@tokedex/_test-suite": "workspace:*"
  }
}
```

- `@tokedex/core` is the only required runtime dependency. Add `@tokedex/codecs` if you reuse a shared wire codec.
- `@tokedex/_test-suite` is a development dependency: the contract suite never ships.
- Use `workspace:*` for every in-repository package. Copy the `engines` field from the TypeScript workspace manifest.

### `tsconfig.json`

```json
{
  "extends": "../../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "./src",
    "outDir": "./dist",
    "tsBuildInfoFile": "./tsconfig.tsbuildinfo"
  },
  "include": ["src/**/*"],
  "exclude": ["src/**/*.test.ts", "src/**/*.test-d.ts", "src/**/*.fixtures.ts"],
  "references": [{ "path": "../../core" }]
}
```

Add a `references` entry for every in-repository package you import.

## Step 2: Implement the provider

```ts check=skip
import type { ChatRequest, ChatResponse, ProviderClient, RequestContext } from '@tokedex/core';
import { defineProvider, NetworkError, ProviderError } from '@tokedex/core';
import { networkErrorSubkind, throwIfRequestEnded } from '@tokedex/core/provider-utils';

export interface MyProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

export function myProvider(opts: MyProviderOptions): ProviderClient {
  const providerName = 'my-provider';
  const baseUrl = (opts.baseUrl ?? 'https://api.example.com').replace(/\/+$/, '');
  const fetchImpl = opts.fetch ?? globalThis.fetch;

  async function chat(req: ChatRequest, ctx: RequestContext): Promise<ChatResponse> {
    // 1. Canonical ChatRequest → vendor request body
    const body = toVendorBody(req);

    // 2. Call upstream; thread ctx.signal for cancellation
    let res: Response;
    try {
      // A call past its deadline is never sent, even when its timer has yet to fire.
      throwIfRequestEnded(ctx);
      res = await fetchImpl(`${baseUrl}/v1/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify(body),
        signal: ctx.signal,
      });
    } catch (e) {
      throw new NetworkError({
        kind: 'Network',
        subkind: networkErrorSubkind(e, ctx.signal),
        provider: providerName,
        model: req.model,
        message: e instanceof Error ? e.message : String(e),
        cause: e,
      });
    }

    // 3. Non-2xx → classified ProviderError
    if (!res.ok) throw await toProviderError(res, providerName, req.model);

    // 4. Vendor response → canonical ChatResponse
    const raw: unknown = await res.json();
    return fromVendorBody(raw, providerName);
  }

  return defineProvider({
    name: providerName,
    capabilities: [] as const,
    chat,
  });
}
```

### Reuse a shared codec when the wire format matches

For an OpenAI Chat Completions API, use `openAiCompatible` with the vendor's `baseUrl`, and write a client only when you need more. Such a client implements the canonical lane (`analyzeRequest`, `invoke` and `streamEvents` on a `CanonicalResponseRequest`, built from `analyzeOpenAiChatRequest`, `encodeOpenAiChatRequest`, `decodeOpenAiChatResponse` and `createOpenAiChatStreamDecoder`) and serves `chat` through it, so both lanes send the same bytes:

```ts check=skip
import { chatThroughCanonical } from '@tokedex/codecs/openai-chat';

const canonical = { name: providerName, profile, analyzeRequest, invoke, streamEvents };

return defineProvider({
  name: providerName,
  capabilities: [] as const,
  profile,
  analyzeRequest,
  invoke,
  streamEvents,
  chat: (req, ctx) => chatThroughCanonical(canonical, req, ctx),
});
```

`chatThroughCanonical` decodes the `ChatRequest`, admits it as the engine would, invokes the provider and projects the result back to a `ChatResponse`. A request the provider cannot carry is refused as `UnsupportedRequest` before it is sent.

Import the canonical lane's helpers from `@tokedex/core/provider-utils`. Release notes call out any breaking change to a name on that path:

| For | Import |
|---|---|
| Building the encoder's context | `providerEgressContext` |
| Marking an encoder refusal as request-phase | `encodingProviderRequest` |
| Naming which part of a malformed canonical response failed, without its provider-controlled detail | `canonicalResponseFault` |
| Generating canonical IDs | `createCanonicalIdGenerator` |
| Building an `analyzeRequest` result | `fidelityReport` `mergeFidelityReports` `losslessTransform` `unsupported` `assertSupported` |
| Applying a profile in `analyzeRequest` | `evaluateProviderConstraints` `evaluateProviderDegradations` `applyProviderDegradations` `analyzeFunctionInputSchemas` `analyzeReasoningEffort` |
| Decoding usage from a custom wire | `normalizeProviderUsage` `ProviderUsageAccumulator` |
| Checking a profile or admitting a request in a unit test | `validateProviderProfile` `validateProviderDegradations` `fidelityDecision` |

`defineProvider` validates `profile`, so a provider does not call `validateProviderProfile` itself.

The same path exports the canonical types those helpers and the lane's methods take:

```ts
import { fidelityReport, providerEgressContext } from '@tokedex/core/provider-utils';
import type { CanonicalResponseRequest, ProviderProfile } from '@tokedex/core/provider-utils';
```

The built-in providers import from `@tokedex/core/ir` instead, because they ship with core. Do not copy that import: it also holds the router's own helpers, which can change without notice.

Python and Rust export the same helpers at `tokedex.core.provider_utils` and `tokedex_core::provider_utils`, with their canonical types in the core package's `ir` module: `tokedex.core.ir` and `tokedex_core::ir`.

The shared codecs are `@tokedex/codecs/openai-chat` (OpenAI Chat Completions), `@tokedex/codecs/responses` (OpenAI Responses), `@tokedex/codecs/anthropic` (Anthropic Messages) and `@tokedex/codecs/google` (Gemini).

## Step 3: Add streaming (optional)

Declare the `streaming` capability and add a `stream` method. With a shared codec it runs on `streamEvents`:

```ts check=skip
import { chatThroughCanonical, streamThroughCanonical } from '@tokedex/codecs/openai-chat';

return defineProvider({
  name: providerName,
  capabilities: ['streaming'] as const,
  profile,
  analyzeRequest,
  invoke,
  streamEvents,
  chat: (req, ctx) => chatThroughCanonical(canonical, req, ctx),
  stream: (req, ctx) => streamThroughCanonical(canonical, req, ctx),  // required because 'streaming' is declared
});
```

Declaring `streaming` without `stream`, or `stream` without `streaming`, is a type error.

## Step 4: Declare capabilities

Declare exactly what your provider supports.

```ts check=skip
defineProvider({
  name: 'my-provider',
  capabilities: ['streaming', 'toolCalling', 'structuredOutput', 'vision'] as const,
  chat,
  stream,
});
```

Capabilities often depend on the model. `@tokedex/openai-compatible` lets the caller pass the set:

```ts check=skip
export function myProvider(opts: MyProviderOptions & { capabilities?: ProviderCapability[] }): ProviderClient {
  return defineProvider({
    name: 'my-provider',
    capabilities: opts.capabilities ?? ['streaming'],
    chat,
    stream,
  });
}
```

## Step 5: Run the contract suite

Every provider proves its declared capabilities against the shared suite.

### `src/contract.fixtures.ts`

```ts check=skip
import type { ContractFixtures } from '@tokedex/_test-suite';
import { myProvider } from './my-provider.js';

export const myProviderContractFixtures: ContractFixtures = {
  name: 'my-provider',
  makeProvider: (fetchImpl) =>
    myProvider({ apiKey: 'test', baseUrl: 'http://127.0.0.1:65535', fetch: fetchImpl }),

  base: {
    basicRequest: { model: 'my-model-v1', messages: [{ role: 'user', content: 'Hi' }] },
    basicNativeRequest: { model: 'my-model-v1', messages: [{ role: 'user', content: 'Hi' }] },
    basicNativeResponse: { /* recorded successful vendor response body */ },
    basicExpectedResponse: {
      provider: 'my-provider',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
    },
    auth401Response: { status: 401, body: { error: { message: 'Unauthorized' } } },
    rateLimit429Response: { status: 429, headers: { 'Retry-After': '2' }, body: { error: { message: 'Too Many' } } },
    contextOverflowResponse: { status: 400, body: { error: { message: 'maximum context length is 4096 tokens' } } },
  },

  // Add a fixtures entry for each declared capability beyond the base set.
  // Declaring 'streaming' without a `streaming` fixture throws before tests run.
};
```

### `src/contract.test.ts`

```ts check=skip
import { runProviderContract } from '@tokedex/_test-suite';
import { myProviderContractFixtures } from './contract.fixtures.js';

runProviderContract(myProviderContractFixtures);
```

### Build, then test

Build the contract suite and your provider, then run only your package's tests:

```bash
pnpm build
pnpm --filter @tokedex/my-provider test
```

## Step 6 (optional): Serve the provider from the catalogue

The gateway and the SDK `Router` serve only providers in the compiled catalogue in `typescript/catalogue/`. The maintainers generate it from reviewed inputs that are not part of this repository, so a new catalogue entry is a maintainer change: open an issue to request one. Catalogue bytes select installed code; they cannot register new code, so the provider's trusted implementation is also installed in `packages/provider-runtime-assets/src/trusted-adapters.ts` and `trusted-composition.ts`.

See the [compiled gateway guide](https://github.com/ArtificialAnalysis/Tokedex/blob/main/typescript/packages/gateway/src/compiled/README.md) for the registration and host boundaries.

## Check your work

- [ ] The package is under `packages/providers/my-provider/`, with `package.json` and `tsconfig.json` as above.
- [ ] `chat()` translates `ChatRequest` to the vendor body and the response to `ChatResponse`.
- [ ] Non-2xx responses become classified `ProviderError` subkinds.
- [ ] Transport failures throw `NetworkError`, `ctx.signal` reaches `fetch`, and `throwIfRequestEnded(ctx)` runs just before it.
- [ ] `defineProvider({ capabilities })` lists only what the provider supports.
- [ ] `contract.fixtures.ts` has recorded native shapes for every declared capability, and `contract.test.ts` calls `runProviderContract(fixtures)`.
- [ ] The package's tests pass.