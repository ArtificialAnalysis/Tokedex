# @tokedex/codecs

Protocol codecs for Tokedex. Translate provider request and response formats
to and from the canonical intermediate representation used by `@tokedex/core`.
Provider transports and gateways use these codecs to share translation logic.

Applications can use `tokedex` for catalogue routing and built-in provider
clients. This package supports provider and protocol integrations.

## Installation

```sh
npm install @tokedex/codecs
```

## Protocol modules

Import the module for the protocol being translated.

- `@tokedex/codecs/openai-chat` provides Chat Completions codecs and SDK chat projections.
- `@tokedex/codecs/responses` provides OpenAI Responses codecs.
- `@tokedex/codecs/anthropic` provides Anthropic Messages codecs.
- `@tokedex/codecs/google` provides Google content codecs.

The root entry point re-exports the OpenAI Chat module. Each protocol module
includes TypeScript declarations. The exported `internal/*` modules serve
Tokedex's provider and host composition.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)
