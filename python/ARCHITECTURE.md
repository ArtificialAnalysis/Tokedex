# Tokedex Python SDK architecture

This document describes the Tokedex Python SDK. The shared
[conformance vectors](../conformance) capture behavior across languages, with
the TypeScript packages as the parity reference.

## Package shape

Python ships one `tokedex` distribution with importable subpackages rather
than mirroring the npm package graph as separate distributions.

| Python module | Responsibility |
|---|---|
| `tokedex.catalogue` | Packaged compiled authority, reviewed provider facts and registry seals. |
| `tokedex.engine` | Host-independent compiled planning, admission, native execution and continuation ports. |
| `tokedex.sdk` | Synchronous `Router`, asynchronous `AsyncRouter`, custom models and typed resources. |
| `tokedex.core` | Canonical IR, errors, routing engine, call surfaces, hooks, observers, sinks, tools, and retry policy. |
| `tokedex.codecs` | Canonical translation for OpenAI Chat, Responses, Anthropic Messages and Google GenerateContent. |
| `tokedex.providers` | OpenAI, Anthropic, Google, generic OpenAI-compatible, and local-model clients. |
| `tokedex.telemetry` | Metadata-only Tokedex telemetry plus privacy-gated OTLP span recording. |
| `tokedex.stream_utils` | Text-oriented helpers over canonical delta streams. |
| `tokedex.conformance` | Provider contract harness and typed access to the shared vectors. |

The dependency direction is deliberate:

```text
catalogue <- core <- codecs <- providers <- engine <- sdk
              ^
              +----------------------- telemetry / stream_utils
```

Core owns canonical execution. Codecs translate protocols, providers own
upstream transport, and the compiled engine applies serving policy.

The SDK imports the compiled engine, which consumes canonical codecs and provider
transports. Runtime authority is hydrated from the same compact catalogue sections
as TypeScript; every section is checked against its canonical content digest and
registry references before serving. Model facts come from these packaged assets.

The engine delegates credential resolution and continuation identity to
`engine.accounts`, and replay, input, tool and provider-state admission to
`engine.request_admission`. Compiled continuations bind to the sealed deployment
declaration, so rotating its credential preserves stored turns and tool leases.
Custom-server continuations still bind to the actual account and target.

The engine keeps each admitted attempt in a typed preparation record containing
its request, native body, fidelity decision, secret resolver, headers and resolved
endpoint/account identity. Catalogue deployments remain immutable authority,
without per-call transport fields. A transport-independent request analyzer is
shared by the engine and canonical provider clients; provider buffered and
streamed execution share request preparation before their distinct I/O paths.
The analyzer collects provider-control issues separately from preparation and
report merging, preserving their diagnostic order and fidelity policy.

`tokedex.core.ir` contains frozen canonical Responses requests, ordered output
items, replay state, usage, stream events and invocation metadata. Generated JSON
Schemas and native refinements enforce the shared contract. The flat Chat values
remain convenience projections; a projected assistant turn carries its original
ordered replay items for subsequent tool/history turns.

## Canonical model and call surfaces

Canonical requests, ordered responses and invocation events live in
`tokedex.core.ir`; flat Chat values live in `tokedex.core.types`. Python attributes use `snake_case`;
shared wire serialization uses the prescribed aliases. Open extension lanes
such as provider options, metadata, and raw audit data remain explicitly typed
as open mappings.

The primary `tokedex` and `tokedex.sdk` namespaces expose the same curated
client API. Core, IR, providers, telemetry and Batch value types live in explicit
namespaces. The client-first SDK exports `Router` for synchronous callers and `AsyncRouter`
for async applications, from both `tokedex` and `tokedex.sdk`. Public generation
uses the Responses, Messages, Chat Completions and Gemini resources. Embedded routers
execute native calls through the compiled engine. Gateway routers forward them to the
corresponding HTTP endpoints. Both expose model discovery and native Batch through
the same client. `responses.parse` derives a native Responses format from a Pydantic
model and validates the final text. The separate `run_tools` and `stream_tools`
helpers select a served dialect and execute application callbacks.
Core/engine integrators can use canonical types directly through their explicit
namespaces; the SDK has no canonical namespace or namespaced provider shortcut.

Native `responses`, `messages`, and `chat.completions` expose the gateway's JSON
request and output shapes. Explicit keyword signatures and types in
`tokedex.sdk.wire` describe those public dialects. Both clients offer buffered
`create`, streamed `stream`, and typed `create(stream=True)`. One native resource
implementation shares ownership, cancellation and dispatch; protocol codecs
translate canonical execution into native outputs and events. Messages retains
validated native syntax only on matching admitted targets. SDK controls and
`extra_headers` stay outside the request body, and `extra_body` cannot replace
explicit fields or select streaming.

Codecs-owned TypeScript declarations generate the shared native wire schema and
Python discriminated dictionary views. `typed()` adds validated event narrowing
without changing the public model classes. Engine-owned native fallback admission
checks account/target authority and observed serving identity. Signed Chat/Messages
tool custody uses the existing bounded continuation store and restores private
provider state only for an owned, verified conversation history.

`AsyncRouter` executes on the caller's event loop and borrows an optional
`httpx2.AsyncClient`. `Router` owns one persistent event-loop thread, delegates to
the same async execution, and can borrow an `httpx2.Client` through the sync
transport bridge. Calls share connection pools, continuation state and stream
ownership for the client lifetime. Tool and lifecycle callbacks run on this
runtime thread for sync clients. Injected HTTP clients remain caller-owned;
context managers close owned clients and active streams. Stream iterators expose
`close()` or `aclose()` and their corresponding context-manager protocols.
Each async stream tracks its active read and cleanup callback contexts. Reentrant
`aclose()` from those contexts raises before starting cleanup, preventing a callback
and cleanup task from waiting on one another. The guard also covers child tasks
while their originating operation is active. External closure, detached tasks from
completed operations, and closure of an independent stream retain their usual
cleanup behavior.

The asynchronous client is the sole owner of active calls and streams. Its
callback ownership is scoped to operations: it refuses closure from its own
active call, read, or cleanup, including child tasks that inherit that operation.
Ownership expires when the
operation finishes, so detached descendants can subsequently close the client.
The sync runtime also guards its event-loop and executor callback contexts,
where blocking reentry could deadlock its thread shutdown.
The synchronous client adapts that same owner through a thread boundary; it has no
second cancellation registry or stream state machine. Resource methods share
request preparation and ownership handling, while their public signatures keep
sync and async result types distinct.

Native Responses MCP authorization/headers and Messages MCP authorization tokens
accept strings. Each operation owns a private registry, including lazy streamed
execution; scoped references resolve only at the provider transport boundary.
Completion, failure and closure dispose the registry. Public SDK methods do not
accept sensitive references or external resolver objects.

Messages token counting shares whole-request admission and file ownership with
native generation. Installed Anthropic and Google counters run directly; other
routes and recoverable native failures return the deterministic gateway estimate
with explicit metadata. Counting neither restores nor writes continuation state.

Nested canonical item and replay types are generated from the
shared JSON Schema as discriminated `TypedDict` unions. The upstream aa-router
tooling regenerates the committed declarations. Runtime JSON Schema
validation remains authoritative; generated annotations add editor guidance
and narrowing without changing wire values. Continuation records are typed
alongside their runtime refinements.

The four logical execution surfaces share the same router:

- `chat()` for a complete response;
- `stream()` for canonical deltas;
- `structured()` for Pydantic-validated JSON output;
- `run()` for buffered, bounded multi-step orchestration with validated local
  tool execution and optional typed terminal output. `run_stream()` is the
  event-streaming form of that same surface, with model, tool, step, and one
  terminal event.

`create_router()` validates declared provider capabilities eagerly. Each route
runs through the core engine during failover, preserving retries,
hooks, observers, sinks, cancellation, and completion accounting.

Buffered and streamed tool runs use one `RunSession` for request construction,
phase transitions, transcript updates, usage and terminal output validation.
Each driver passes a `RunOptions` record internally while keeping explicit public
keywords. Stream validation remains lazy, with cancellation checked before options.
Their drivers retain the distinct response and event delivery protocols. In the
compiled engine, one execution loop owns admission, attempt budgets, fallback
and continuation reservations for both delivery modes. Streaming
still commits output incrementally and forbids fallback after public output.

Lifecycle extensions have distinct privacy boundaries:

- hooks may transform requests, deltas, responses, and retry decisions;
- observers synchronously see complete in-process values;
- sinks receive bounded event projections suitable for export;
- `LoggingSink` removes free-text error messages, raw provider bodies, tool
  identifiers, and exception causes before JSON serialization.

Closing a canonical stream closes its transform chain and provider iterator in
reverse order. Provider transports race explicit `CancelToken` cancellation
without leaving background tasks behind.

`aclose_router` attempts to close every distinct provider even if one close
fails. A single failure is re-raised; multiple failures are reported together
in an `ExceptionGroup`. Task cancellation retains normal asyncio semantics.

## Providers and resource ownership

Every built-in provider accepts an injected `httpx2.AsyncClient`. An injected
client is caller-owned. Without one, the provider creates an owned client and
its public cleanup helper closes it.

Provider factories accept either explicit keyword arguments or the corresponding
frozen, slotted options dataclass. The forms are equivalent and cannot be mixed.

All provider factories and the compiled engine use `tokedex.codecs.canonical`
for native requests, responses and streams. Flat Chat convenience calls scope
their controls and project ordered canonical results at that boundary. Public
provider contracts and compiled operation contracts select their respective wire
versions without maintaining a second translator. Unsupported Chat requests fail
before dispatch as `Configuration/UnsupportedRequest`; malformed or truncated
upstream responses are terminal provider failures.

Provider JSON is encoded explicitly as compact UTF-8 bytes, refusing values that
are not JSON, so behavior does not depend on the installed `httpx2` minor
version. Verbatim raw capture and Chat response extensions are retained through
separate opt-in lanes.

Provider and catalogue execution share sensitive-reference traversal and optional
redaction tracking. Each caller retains its own missing-resolver error boundary;
resolution stays lazy and leaves the source containers unchanged.

## Telemetry

`tokedex.telemetry` provides a batching lifecycle-event sink and privacy-gated
OTLP span recorders. Applications configure the collector and attach the sink
to their router. Injected HTTP clients remain caller-owned. The optional
`telemetry` extra supplies OpenTelemetry SDK dependencies for managed span
recorders. See the [offline example](./examples/08_telemetry.py) for lifecycle
event batching and explicit flushing.

## Conformance and verification

`tokedex.conformance` provides typed vector loaders plus a reusable,
capability-driven provider contract. The shared vectors are bundled into Python
distribution artifacts, while an environment or explicit path can select a
different checkout.

Provider contracts assert request translation, response translation, exact
negative-case classifications, streaming cancellation, tool deltas, structured
output, reasoning, vision, parallel tools, multiple system messages, and cache
control where declared.

The required local gates are:

```bash
uv run pytest -n auto --dist loadfile
uv run ruff check .
uv run ruff format --check .
uv run pyright
uv run pytest tests/distribution
```

CI runs the test suite on Python 3.11 through 3.15 and is triggered by any
change under the shared conformance directory. `tests/distribution`, which a
plain `pytest` leaves out, builds the wheel and source distribution, installs
each into a fresh environment, and exercises the installed package's public
conformance loaders, packaged vectors and clients.

## Intentional Python differences

- One PyPI distribution replaces the npm package-per-feature layout.
- Python APIs use `snake_case`; provider factories accept either an immutable
  options dataclass or keyword arguments.
- Pydantic models replace Zod schemas.
- `SyncStream[T]` and `AsyncStream[T]` expose Python iteration and context
  management; asynchronous core helpers use `AsyncIterator`. `CancelToken`
  replaces `AbortSignal`.
- Borrowed `httpx2.Client` and `httpx2.AsyncClient` instances replace injected
  `fetch` for the synchronous and asynchronous clients respectively.

## Known parity work

The following gaps are real implementation work, not intentional language
differences:

- normalized `StandardStreamEvent` output and cumulative normalized streaming
  usage, which remain shared cross-language gaps;
- broader shared behavior vectors for the capability families that currently
  have only implementation-specific tests.

These items should be closed with shared vectors whenever the behavior is meant
to match every language port.
