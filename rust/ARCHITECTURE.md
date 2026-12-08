# Rust architecture

The Tokedex Rust SDK is a facade over `tokedex-engine`. Its `Router` discovers and
executes models from the same compiled catalogue runtime shipped with the
TypeScript SDK. It does not build a second namespaced route registry.

## Dependency ownership

- `tokedex-catalogue` embeds the generated runtime, provider facts and canonical
  JSON Schema. It hydrates references and verifies canonical content digests and
  revision links. It has no engine, provider or gateway dependencies.
- `tokedex-core` owns typed canonical requests, ordered output and replay items,
  fidelity, continuation contracts, caller-routed execution, tools, runners and
  lifecycle interfaces. Its optional `provider-http` feature supplies the shared
  HTTP transport boundary.
- `tokedex-codecs` translates canonical items to and from native provider
  protocols. Model facts come from `tokedex-catalogue`.
- Provider crates bind protocol callbacks, credentials and transport to the
  caller-routed core. `HttpTransport` is injectable; `ReqwestTransport` is the
  default. The compiled engine composes the same protocol codecs directly from
  installed deployment configuration.
- `tokedex-engine` owns compiled group selection, exact decimal strategy
  evaluation, attempt budgets, client projections and continuation state. Shared
  stores are composed at its boundary through traits; it imports no SDK,
  gateway or database driver.
- `tokedex` owns the async `Router`, its builder, request policy, typed resource
  requests, unified client errors and Batch client. Advanced composition uses the
  `core`, `providers`, `telemetry` and `stream_utils` namespaces. The SDK is not an
  implementation dependency of other crates.

Attachment URL reads have their own `EngineOptions.document_transport`, exposed by
`RouterOptions` and `RouterBuilder::document_transport`. The default is a separate
`ReqwestTransport` whose document GET path checks DNS and pins connections. The
provider transport receives inference requests only. Injecting an attachment
transport changes that egress boundary explicitly; direct provider factories keep
their existing document configuration.

## Engine modules

`tokedex-engine` keeps implementation modules private and explicitly reexports its
configuration, error, continuation-store and execution types from `lib.rs`.
`engine` owns construction and shared state; `catalogue` validates authority;
`routing` selects candidates and follows fallback and continuation affinity.
`preparation`, `admission` and `native_request` turn an admitted canonical request
into a provider request. `serving` owns buffered and streamed execution, while
`lifecycle` owns attempt observations.
`continuation` owns bounded storage, reservations and committing completed turns.
These modules share the same `CompiledEngine` implementation and do not add wrapper
layers. Configuration and error definitions live in `config` and `error`; existing
strategy, tenant-slot, tool and reasoning admission modules retain their focused
responsibilities.

## Public client and typed projections

`Router` clones share engine state. `with_options` stores cancellation, timeout and
fidelity policy on a cheap client clone; each operation gets a fresh deadline.
Resource methods take one typed request. Structured calls and all four tool-run
methods share `ChatInput` for a prompt or message vector, with generation settings
owned by their respective options types.

Canonical responses and streams expose typed item and event variants. Output
items require IDs and assistant messages have a fixed role. `Presence<T>` retains
the distinction between omitted, null and supplied wire values. Chat projection
uses typed responses and events directly; one projection state handles first-delta
fidelity, initial usage and terminal completion. Opaque replay and provider fields
remain JSON, including their exact keys and ordering.

Buffered and streamed tool loops share state transitions, tool admission and
execution helpers. Cancellation is observed before starting another tool, while
already-running tool callbacks complete. Dropping an owned stream closes its
upstream request and releases continuation and routing guards.

## Generated authority

The shared [`../typescript/catalogue/sdk-runtime/`](../typescript/catalogue/sdk-runtime/)
holds three assets copied into `tokedex-catalogue`'s build output and staged by
[`scripts/stage_catalogue.py`](./scripts/stage_catalogue.py) for packaging.
`runtime.v1.json` is byte-identical to the TypeScript runtime half.
`provider-facts.v1.json` contains reviewed native
protocol facts, compatible-host configuration, installed authentication profiles
and deployment bindings. `canonical-ir.v1.json` contains the unchanged
TypeScript canonical schemas and bounds. The native package includes all three.

Loading verifies the hydrated compiled document, every registry, schema and
provider-fact seals and their runtime links. An engine validates an authority
that a caller supplies against the installed catalogue. It serves the bundled
catalogue without that validation, which depends only on content that loading
has verified: `tokedex-engine`'s tests run it over the bundled catalogue, so a
bundled catalogue that is consistently sealed and still invalid is stopped
there, not at run time. Public authority overrides may
configure groups over installed deployments; a valid self-seal does not permit
new upstreams, credential authority, capability bindings or native model limits.
Custom servers declare Chat Completions, stateless Responses or conservative
Messages through `RouterCustomProtocol`. They use isolated credentials and no
inferred catalogue capabilities. Messages pins its declared version and output
ceiling; Responses keeps provider storage disabled while local continuation
replays canonical history. The selected protocol and Messages profile bind the
continuation target identity, so a changed declaration cannot resume its turns.

## Routing lifecycle

A Group walks its members in authored order (`routing.ordered.v1`), and a
ModelGroup walks the members its strategy ranks; continuation pins retain their
serving member. Attempt observations emit a terminal cancellation when a
consumer drops a stream.

Lifecycle route indexes identify prepared routes even when a preceding candidate
fails before dispatch. Native dispatch budgets and per-route retry counts track
actual sends separately from positions in the prepared candidate list.

## Continuation and transient state

The default stores are local to a Router. Sharing state requires both a
`ResponseContinuationStore` and `ContinuationLeaseStore`, plus a stable owner
key. Records bind owner, public model, authority, credential account, target and
expiry. Provider-state continuation retains an upstream handle; canonical
history continuation retains ordered items. Reservations serialize concurrent
branches, and leases restore signed tool state only after identity and arguments
match.

Native request preservation remains a typed invocation capability across
compiled request preparation. Admission checks the public model, projection
association and a fingerprint of canonical controls. Provider encoding requires
an active request-bound permit. JSON serialization cannot grant this authority,
and incompatible transformations refuse before dispatch.

Sensitive values remain invocation capabilities. Serialized descriptors are not
resolvable capabilities. Public native credential strings become references in a
private operation-owned registry before canonical validation. Engine integrators
supply typed references and a request-scoped resolver through `CallOptions`.
Credentials and resolved sensitive values do not enter lifecycle events.

## Validation

From `rust/`, run `cargo fmt --all --check`,
`cargo clippy --workspace --all-targets --all-features -- -D warnings`, and
`cargo test --workspace --all-features`.
`tokedex/tests/compiled_router.rs` exercises discovery-independent custom
transport, shared continuation isolation and incomplete streams.
`tests/canonical_execution.rs` exercises real provider encoding, bounded retries
and veto-before-invocation. `tokedex-engine/tests/execution_boundaries.rs`
checks compiled budgets, stream commitment, pins,
preservation integrity, and lifecycle cleanup. The `sdk_consumer` example accepts recorded HTTP
fixtures through stdin and refuses offline egress when its fixture queue is
empty. Cross-language qualification invokes this public SDK consumer for native resources
and helpers, and the engine crate’s `engine_consumer` for internal canonical and
provider contracts.

Rust uses edition 2024 with MSRV 1.88. The generated assets are embedded in the
catalogue crate, so an installed consumer does not need a repository checkout.

Public native client resources (`responses`, `messages`, and `chat().completions()`)
use `tokedex-codecs::public_wire` for canonical ingress and native JSON/event egress.
They select an exact client dialect through the engine. The SDK never imports the
gateway. Canonical execution is an integrator API in `tokedex-core` and
`tokedex-engine`; the public SDK exposes native resources only.
Messages retains an invocation-local validated syntax snapshot; it can restore the
original body only when the admitted canonical meaning is unchanged. This snapshot
is not serialized into continuation history.

The shared native wire schema generates event discriminants and required-field
contracts. `ResponseEvent::view()` and `MessagesEvent::view()` borrow typed variants
from the existing structs. Engine-owned Messages policy validates fallback targets,
accounts, serving observations and owned history; public tool custody keeps signed
provider state behind bounded, owner-scoped continuation records.
