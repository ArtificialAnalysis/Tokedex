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

## Source layout

Each protocol has a folder in `src/`, and its `index.ts` names what it exports.

| Folder | Role |
|---|---|
| `*/provider/` | Calls a provider: checks and encodes the request, then decodes the response and its stream. |
| `anthropic/native/`, `google/compiled-native.ts` | Serves a client that speaks the provider's own API, keeping its native fields. |
| `responses/public/`, `*/public-canonical.ts` | Serves a client from the canonical form, whichever provider answered. |
| `openai-chat/sdk/` | Converts between SDK chat messages and the canonical form. `reasoning-echo.ts` decides what happens to reasoning that a client sends back. |
| `shared/` | Helpers that several protocols use. |

The folders describe roles, not isolated layers: a few modules are used from
more than one side. Import from the folder's index outside this package.

## Documentation

- [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)
