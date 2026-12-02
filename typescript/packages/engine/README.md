# @tokedex/engine

Shared routing and execution engine for the Tokedex SDK, self-hosted gateway,
and Cloudflare Worker. It handles compiled model selection, provider execution,
client-dialect translation, continuation, and native Batch operations.

Application developers can use `Router` from `tokedex`. Use this package
directly when embedding Tokedex in a host that supplies its own transport,
credentials, and state interfaces.

## Install

```sh
npm install @tokedex/engine
```

## Host integration

- `createEngine` constructs an engine from compiled configuration, trusted
  composition registries, and execution ports.
- `serveCompiled` provides the shared serving path used by the SDK and gateways.
- `CompiledEngine` exposes model discovery, buffered and streaming execution,
  token counting, and native Batch submission.
- Continuation and health interfaces let the host supply state storage.

The engine runs in Web-compatible runtimes. The embedding host owns HTTP
framing, authentication, credential access, and persistence implementations.

Read the [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text)
for the shared execution model.
