# Changelog

This changelog tracks notable changes to the Tokedex Rust SDK. It follows
[Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

- `ProviderNotServed` recommends only providers that have a key here and
  admit the request as sent, so pinning one never meets that provider's own
  refusal. When none does, `providers` is empty, the message says
  "Providers that can serve it here: none." and adds what the providers with
  keys refuse.

- A member that refuses `parallel_tool_calls: false`, a forced tool choice or
  a JSON response format now also names whatever else in the request it
  refuses, in the same `FidelityError`, so removing one setting never meets
  a second refusal.

- Set `AWS_BEDROCK_WORKLOAD_IDENTITY` and bind a projected token source to
  sign Bedrock requests with a temporary regional STS session. The role
  takes precedence over the static key pair, session token and API key.

- Google Vertex AI accepts `VERTEX_WORKLOAD_IDENTITY` with an OIDC token
  from a private file. Set `serviceAccountEmail` to impersonate a service
  account. A failed exchange never falls back to the service-account key.

- **Breaking:** `InputTokenCount` now owns an optional `fidelity` decision
  in embedded and gateway modes. Borrow it or use `.clone()` where you
  relied on `Copy`. Add `fidelity` to struct literals and use `..` in patterns
  that ignore it. `FidelityDegradation` also gains optional `reasoning` with
  the requested and effective settings. An absent report does not establish
  that all controls were preserved.

- **Breaking:** Embedded routing refuses hosted search before dispatch when
  a route cannot preserve or translate it. Under `best_effort`, approved
  routes can translate automatic searches from Responses, Chat Completions
  and Messages to the provider’s own search tool.
  The SDK now translates `web_search` with `"external_web_access": true`
  the same way as when you omit the field. Both request live search.
  This can send queries to the public web and incur fees. The fidelity report
  discloses when cached search becomes live. Use `strict` for cache-only search.
- Embedded Chat Completions now preserves custom tools, named choices and
  matching results through buffered and streaming requests. Translating a
  custom tool to a string-input function requires best-effort fidelity.
- Workload identity federation for OpenAI, Anthropic and Azure. Declare an identity
  source with `RouterBuilder::identity_source` (a name, the binding it serves
  and an async `read` of the current identity token), and set a principal in
  `OPENAI_WORKLOAD_IDENTITY`, `ANTHROPIC_WORKLOAD_IDENTITY` or
  `AZURE_WORKLOAD_IDENTITY` (Microsoft Entra) that names it. The
  Router exchanges it for a short-lived token and sends it as
  `Authorization: Bearer` in place of the key. A principal that is set is
  used and the key beside it is ignored: a principal that fails never falls
  back to the key.
- An engine serves the bundled catalogue without re-running its
  installed-authority validation, which the crates' tests run instead, so the
  first `Router` in a process starts sooner. Loading still checks every seal and
  link of the bundled assets, and an authority passed to `RouterOptions` is
  validated as before.
- Use `nullable_schema` to include a required field that accepts JSON null in
  typed structured output.
- **Breaking: unlisted models use a provider list.** Pass the upstream model ID
  as written and set `RouterBuilder::providers` or `RequestOptions::providers`
  on the embedded Router. This replaces the `passthrough/` model syntax. A
  call's typed list replaces the Router default and the provider header can
  narrow it. The SDK tries eligible providers in list order, applies the usual
  provider preference and visit budget, and keeps a stored turn on its serving
  deployment. Exact catalogue and declared addresses keep their regular
  routing. The embedded `RouterOptions` adds a `providers` field.
- **Breaking: provider order.** `RequestOptions::provider_order` names the
  providers a call prefers, most preferred first (the `x-tokedex-provider-order`
  header through a gateway). Each Group the call reaches tries their deployments
  first, then the rest in the model's own order; a named provider that cannot
  serve is passed over, and the order never widens what a pin or policy allows. An
  id that is no provider here is refused as `invalid_request` naming the header,
  and so is a malformed header given without the option, as the pin header is. A
  malformed option, including a Batch submission's, a malformed header beside the
  option, or an option and a header naming different orders, is refused locally
  as an invalid configuration in both modes. Header names that differ only in
  case are one header, as repeated HTTP header lines are: the order and pin
  values join in the order they were set, with `", "`, before they are read,
  compared with the option or sent; before, only one of the values was used.
  `RequestOptions::headers` and `GatewayOptions::headers` are now `IndexMap`s,
  which keep that order, rather than `BTreeMap`s.
  `RouterBuilder::provider_order(model, ids)`
  (the `EngineOptions::provider_order` map) and
  `GatewayOptions::provider_order(model, ids)` set an order per model id, which a
  call's own order replaces and which replaces a default header in gateway mode.
  `BatchCallOptions::provider_order` orders a Batch submission. A custom model
  on a server URL checks the order and then ignores it. `RequestOptions`, `GatewayOptions`,
  `BatchCallOptions`, `CallOptions` and `EngineOptions` gain a field, so struct
  literals need updating, and `CompiledEngine::batch_target` takes the order.
  Batch reads no longer send a pin or order given in their call options.
- **Follow-up turns retry in place.** A request carrying earlier turns (assistant
  output, tool calls or results, a previous response or a continuation) retries the
  same deployment before it fails over, so the provider's prompt cache is kept: the
  Group's routing strategy's `followUpRetry` sets the tries per deployment, the
  backoff between them and the longest `Retry-After` waited for. Credential and
  account refusals, request refusals and committed streams move on at once, and
  so does a deployment running a provider-managed Messages fallback chain
  (`fallbacks` or a credit token). A retry that cannot be prepared ends the visit
  on the provider's failure. A continuation bound to one deployment retries it
  and never fails over. In-place retries spend no visit budget, no request makes
  more than 16 native calls, and each retry's `retry-attempt` lifecycle event
  reports the wait it took.
  `EngineOptions::sleep` replaces the backoff timer. `is_follow_up_turn`,
  `follow_up_retry_wait` and `effective_provider_order` expose the rules the
  shared conformance vectors pin.
- **Breaking: a custom model on a catalogue provider.** `CustomModel::on_provider(model,
  provider, upstream_model)` serves a model a catalogue provider lacks through that
  provider's reviewed API, with its key by the name the catalogue gives it, under the
  provider's own id, so a provider pin names it. It takes text and tools, and the
  inputs `with_inputs` lists (`CustomInput::Image`, `CustomInput::File`).
  `CustomModel` gains the public fields `provider` and `inputs`, so struct literals
  need updating.

- **Several providers can serve one embedded custom model ID.** Each provider
  uses its own reviewed API, credentials and fidelity rules. Declare an optional
  routing price with `RouterBuilder::custom_model_with_price` or
  `Router::with_custom_model_prices`. The Router tries priced members by their
  blended input and output rates before unpriced members. Provider IDs break
  ties. Provider order and pins apply to fresh requests, and continuations stay
  with the member that started them.

- **Breaking: a provider-hosted custom model uses its provider's only API.**
  `CustomModel.protocol` is now `Option<CustomProtocol>`. Unset, a model on a server
  still speaks Chat Completions; a model on a provider speaks the provider's only API,
  and a provider with several (OpenAI, xAI, MiniMax) asks for one with
  `with_protocol`, as TypeScript and Python do. Code that assigns the field wraps the
  value in `Some`.

- **A provider-hosted custom model answers every client API.** Chat Completions,
  Responses and Messages clients all reach it: its own API natively, the other two
  translated to it through the projection a catalogue Group uses, and `models()`
  lists it on all three. It is served at best effort within the losses every
  reviewed model on its provider's API is approved for, narrowed to each client
  API's projection, and strict when there are none; strict refuses any loss. It
  forwards an explicit reasoning effort when the reviewed adapter and client API
  can encode it. A request outside this range fails before dispatch and lists the
  available levels. A route without an effort binding still reports an approved
  omission or refuses the request. Models on a server URL answer only on their
  own API and apply the text-and-tools Messages body limits and beta refusal.
  `MessagesRequestSnapshot::assert_text_tools_with` is removed and
  `assert_text_tools` is the server-URL check.

- **Typed reasoning controls on custom models.** Server URLs forward explicit
  Chat effort, Responses effort, summary and context, and Messages effort and
  thinking settings on the declared API. Provider-hosted models can send
  Responses summary and context, Messages manual and adaptive thinking, and
  Gemini budget and thought inclusion through their installed native contracts.

- **OpenAI and Azure OpenAI Responses in one Group.** Each host refuses the
  other's encrypted reasoning items with HTTP 400 `invalid_encrypted_content`, so
  the OpenAI Responses classifier marks that refusal `signed_state_rejected`. A
  Group on `openai.responses` may hold members from more than one continuation
  domain and retries a marked refusal on its next member, as Gemini's Groups do.
  The `azure.responses.conversation` domain reads OpenAI's reasoning and audio
  state. Every Responses host now scopes the caller's `prompt_cache_key` to the
  owner, as OpenAI and xAI already did.
- **Breaking: Gemini on Google AI Studio and Vertex in one Group.** Each host
  refuses the other's thought signature with HTTP 400 `INVALID_ARGUMENT`, so the
  Google classifier marks that refusal `signed_state_rejected`
  (`signedStateRejected` in error data). A Group on `google.generate-content` may
  hold members from both continuation domains; it retries a marked refusal on its
  next member within the attempt budget and, addressed directly rather than
  through a ModelGroup, admits unleased client-held state across its credentials.
  A missing signature is not marked, so it is not retried.
  `RouterError::Provider`, `RouterErrorData::Provider` and
  `HttpErrorClassification` gain the field, so struct literals and exhaustive
  patterns need updating.
- **A beta Bedrock refuses is routed elsewhere.** A Messages deployment's compiled
  `nativeTransport.messagesEnvelope.refusedBetas` lists the `anthropic-beta` values
  its host answers with HTTP 400; Bedrock InvokeModel's lists
  `prompt-caching-scope-2026-01-05`, which the Anthropic API and Azure accept. A
  request carrying a listed beta is unsupported on that deployment: a Group serves
  it from another member, and a call pinned there fails with a request-phase
  `FidelityError` naming `$.headers.anthropic-beta` before anything is sent.
- **Embedded streams match the gateway on tool loops.** A Messages upstream's
  block ends at its own `content_block_stop`, so a Messages stream stops each block
  before the next starts and a Responses stream finishes each function call before
  the next is added; empty Messages text and thinking deltas are kept, and its
  reasoning items open `in_progress`. A Chat upstream's empty argument fragment is
  no delta, and its stream's `created` is the first choice chunk's. Buffered Chat
  Completions write tool arguments compactly, as the gateway does, and a host that
  sends a named tool choice as `required` reports it as a lossless transform.
- **Breaking: provider pins.** `RequestOptions::providers` names the providers
  allowed to serve a call (the `x-tokedex-provider` header through a gateway); only
  they are tried, and when none can serve, the call fails with the new
  `Error::ProviderNotServed`, which lists the providers that can, the same in both
  modes. `RequestOptions::on_served` hears the serving provider as `Served`. A pinned
  `Router::with_options` handle also pins tool runs. `BatchCallOptions::providers`
  pins a Batch submission, which a pin no provider can serve refuses with the new
  `BatchClientError::ProviderNotServed`. `Error`, `BatchClientError`, `EngineError`,
  `RequestOptions` and `BatchCallOptions` gain a variant or field, so exhaustive
  matches and struct literals need updating, and `CompiledEngine::batch_target`
  takes the pin.
- **Breaking: client-first Rust SDK.** Start with `Router::builder().build()?`.
  Resource methods take one typed request; apply cancellation, timeout and fidelity
  through `with_options(RequestOptions)`. Use `responses().parse::<T>` for typed
  Responses output and `generate_content().create/stream` for Gemini.
  Tool orchestration takes a `RunRequest` through explicit free functions. Buffered methods and
  Chat/Responses streams share `tokedex::Error`.
- **Breaking: typed output and stream models.** `OutputItem` requires an ID,
  `AssistantMessage` fixes its role, and `CanonicalStreamEvent` exposes a
  `StreamEvent` enum. Canonical JSON and replay contracts are unchanged.
- **Breaking: explicit advanced namespaces.** Provider factories live under
  `providers`, caller-routed operations and transports under `core`, canonical
  helpers under `ir`, continuation stores under `router`, stream helpers under
  `stream_utils`, telemetry under `telemetry`, and the specialized namespaced
  helper under `direct`. The crate root retains client configuration, requests,
  results, errors, streams and common input types. `direct::chat` accepts
  `ChatRequest` rather than a duplicate `NamespacedChat` builder.
- **Lifecycle and credentials.** Tool runs observe cancellation between callbacks,
  canonical secrets stay scoped to canonical Responses methods, and Batch
  configuration Debug output redacts credentials.
- **SDK parity.** Reviewed model groups rank at the requested reasoning effort,
  attachment downloads have an independent transport, and continuation writes are
  fallible and bounded. Successful responses and stream terminals wait for commit.
- **Typed finalization.** Tool-run output validates the full native schema, and
  callbacks and local deserialization remain inside the operation deadline.
- **Lazy stream deadlines.** Every client stream starts its timeout budget on the
  first poll. Once started, the same budget covers model calls, tools, schema work
  and consumer pauses. Cancellation before polling still prevents dispatch.
- **Breaking: typed run-result invariants.** `OutputRunResult<T>` owns its
  termination reason; payloads no longer expose a separate `termination_reason`
  field. Read it through the enum's `termination_reason()` method. `MaxSteps`
  carries `MaxStepsOutputRunResult`. Deserialization follows the existing wire
  discriminator, requires completed output of type `T`, and rejects output on
  exhausted runs. Valid result and stream-event JSON is unchanged.
- **Observer route identity.** Buffered and streamed calls retain prepared route
  indexes when earlier candidates fail before dispatch. Per-route attempt counts
  and native dispatch budgets count actual sends.


- **`tokedex` serves the compiled catalogue.** `Router` no longer wraps
  caller-chosen routes: each call names a catalogue or custom model, and
  `tokedex-engine` handles routing, admission, health and continuation. Use
  `core::router::create_router` for explicit routes. See
  [the SDK crate](./crates/tokedex).
- **Router behaviour follows the TypeScript reference.** Stored turns are retained
  for 24 hours in a bounded default store, Chat stores a turn only on the Responses
  dialect, a refused credential or account gives way to the next member, `models()`
  lists Groups, ModelGroups then custom models, and a custom server can be named by
  its `/v1` URL. `router::gateway_error()` reads the kind of a Router refusal from a
  `RouterError`.
- **Telemetry refuses redirects.** `OtelHttpDrain` and the AA ingest transport no
  longer follow them, so a vendor key header and the telemetry payload reach only
  the configured endpoint. `OtelHttpDrain::export` now fails on any non-2xx status,
  including 3xx.
- **Telemetry takes an optional collector token, not an AA API key (breaking).**
  `TokedexTelemetryOptions::new()` takes no arguments; set `.collector_token(…)` (field
  `collector_token: Option<String>`) to send `Authorization: Bearer <token>` to the
  endpoint, or leave it unset to send no `Authorization` header. `api_key` is gone,
  and `TelemetryTransport::send` now takes `collector_token: Option<&str>`.

A fidelity pass auditing the Rust port against the TypeScript reference
(`typescript/packages/*`) and closing the behavior-affecting divergences it
surfaced. Each item was confirmed against the TS source; all five were Rust-only
(the TS reference already behaved correctly), so no TypeScript changes were
warranted.

### Changed

- **BREAKING — the config store holds no readable credential (the
  Rust ports of the verifier-only master and virtual keys).** `server.masterKey` becomes
  `server.masterKeyVerifier`, a one-way `hmac1:v1:<hex>` digest under the
  install's verifier root — the same construction the virtual keys already used.
  The master key is CHECK-ONLY: nothing in the process ever needs its plaintext
  back, so storing it reversibly bought a capability nothing used and paid for it
  with a recoverable secret at rest. A plaintext `server.masterKey` is now a hard
  configuration error, and so is a non-`hmac1:` value under the new name (that is
  what a renamed plaintext key looks like). `authenticate`, `require_master_key`
  (control plane, events plane, observability read plane) and the observability
  key LABEL all check through `verify_master_key`, which is constant-time —
  `require_master_key` was a plain `!=` on the credential that opens the entire
  control plane.
- **BREAKING — `virtualKeys[].key` is gone, with no compatibility window.** A
  window is precisely a period during which a live bearer token sits readable in
  `config.json`. `keyId` + `verifier` is the only shape; the schema rejects a raw
  `key` in the store file, the declarative file, and (by the type having no such
  field) the embed surface.
- **BREAKING — the `AA_ROUTER_VIRTUAL_KEY_VERIFIER` flag is DELETED.** It gated
  the verifier path and defaulted OFF, which meant a key the gateway's own CLI
  had just minted did not authenticate unless an operator set an undocumented
  environment variable, while a plaintext credential in `config.json` did. A flag
  that can re-enable a plaintext credential path is itself the defect.
- **BREAKING — `server.basicAuth` and its middleware are removed.** It admitted
  requests by rewriting `Authorization` to `Bearer <masterKey>`, which needs a
  plaintext that no longer exists, and it persisted its own username/password in
  the clear in the same file. A config still declaring it fails to boot rather
  than silently losing an auth mechanism.
- **MIGRATION happens in `FileStore::read`, not at boot.** `read` is the single
  funnel every consumer goes through, so no CLI verb can leave the plaintext
  behind. A legacy `server.masterKey` is CONVERTED (the operator's key keeps
  working) and the file rewritten; a legacy `virtualKeys[].key` is DESTROYED
  into a reissue-required TOMBSTONE with a fresh id — hashing it would silently
  re-bless a credential that sat readable at rest under a scheme whose contract
  says the token was never stored. A document carrying both master-key spellings
  is refused rather than guessed at. Write failures propagate: fail closed.

### Added

- **`auth::master_key`** — `compute_master_key_verifier` / `verify_master_key` /
  `is_master_key_verifier`, the check-only credential's stored form.
- **`tests/release_runtime_scan.rs`** — drives the BUILT binary
  (`CARGO_BIN_EXE_aa-router-gateway`) against a throwaway `$HOME`: a legacy
  store migrates through a plain CLI verb, no sentinel survives in any file the
  binary writes (paired with the migrated master key still authenticating), a
  CLI-minted virtual key authenticates with NO environment variable set, and the
  retired flag is inert set every way it was ever accepted.

- **New crate `tokedex` — the batteries-included facade** (port of
  `tokedex`; see [the SDK crate](./crates/tokedex)).
  Adds the namespaced `chat(NamespacedChat…)` entrypoint (parse
  `"provider/model"` → registry provider → single-route core router → delegate),
  the OO `Router` struct (optional per-route models, per-call model override, and
  route-select hook re-wrapping), and the `xai` fixed-endpoint OpenAI-compatible
  preset. Re-exports the functional core plus the provider/stream/telemetry
  crates so one dependency covers the common surface. Facade validation errors
  are `RouterError::Configuration { subkind: InvalidConfig, .. }` with the
  message strings pinned by the shared `conformance/vectors/sdk/` suite.

### Changed

- **(Breaking, Rust API) `ChunkOutcome.deltas` is now `Option<Vec<ChatDelta>>`**
  (was `Vec<ChatDelta>`). This lets the `on_chunk` hook represent every shape the
  TS `consumeHookResult` supports:
  - `None` → KEEP the original input delta unchanged (the TS state-only
    passthrough, `{ state }` / `{}`). Previously an empty `Vec` was the only
    "no replacement" value and was treated as a drop, so a state-only patch
    silently dropped the delta.
  - `Some(v)` → REPLACE the input with `v` (empty `v` drops it).

  New constructors: `ChunkOutcome::keep_with_state(patch)` (keep + patch state)
  and `ChunkOutcome::dropped()` (explicit 1→0 drop); `passthrough(delta)` is
  unchanged. The change is contained to `tokedex-core` (no provider or gateway
  code constructs `ChunkOutcome`).

### Fixed

- **Retry-After: the HTTP-date form is now honored.** `parse_retry_after_ms` only
  parsed the numeric-seconds form and returned `None` for an HTTP-date value,
  dropping the server-advised delay; it now parses the RFC 7231 HTTP-date forms
  (`max(0, target - now)`), matching the TS `Date.parse` path. The three
  previously-independent provider copies are consolidated into one
  `tokedex_core::retry::parse_retry_after_ms` (with an injectable-clock
  `parse_retry_after_ms_at` for deterministic tests); `httpdate` moved to
  `tokedex-core`, leaving `tokedex-google` core-only per the architecture.
- **Gateway auth: `Bearer` scheme is now case-insensitive with flexible
  whitespace.** `extract_bearer` (data-plane) and `require_master_key`
  (control-plane) accepted only `"Bearer "`/`"bearer "` with a single space,
  rejecting `BEARER`/mixed-case/tab-separated headers that the TS
  `/^Bearer\s+(.+)$/i` accepts. Both sites now share one `split_bearer` helper.
- **Anthropic request bodies: provider-options/extra lane keys now override
  colliding canonical fields and never emit duplicate JSON keys.** The
  `#[serde(flatten)]` lane could serialize a key twice (and fail to override)
  under a streaming serializer when it collided with a canonical field; a
  hand-written `Serialize` now builds the body as a map with the lane overlaid
  last, matching the TS `{ ...canonical, ...providerOpts, ...extra }` spread.
- **Control-plane CLI rejects unknown flags.** `parse_flags` silently ignored
  unrecognized `--flags`; it now enforces a per-verb allow-list and rejects
  unknown flags, matching the TS `node:util parseArgs` strict behavior.
- **Lifecycle and telemetry timestamps now emit millisecond precision**
  (`…SS.mmmZ`), matching JavaScript `Date.toISOString()`. `now_iso8601` emitted
  second precision and the telemetry clock hard-coded `.000`.

### Docs

- `conformance/README.md` updated: the vectors are no longer a placeholder — they
  are generated by the TS exporter and consumed by the Rust port today (see
  `conformance/VECTORS.md`).
