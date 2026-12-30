# SDK Runtime Tooling Guidelines

Cross-language checks that drive the TypeScript, Python and Rust SDKs through one harness and compare them. Consumers wrap each SDK behind a stdin/stdout JSON protocol:
- `typescript-consumer.mjs` drives the public `Router`;
- `engine-consumer.mjs` drives the internal engine, never the public SDK;
- `gateway-consumer.mjs` drives an in-process gateway;
- `parity.mjs` spawns `python/scripts/{sdk,engine}_consumer.py` (from `python/.venv`) and `rust/target/debug/examples/{sdk,engine}_consumer`.

`consumer-runner.mjs` is the shared transport. Offline it refuses any request it has no recording for; live, it calls the real provider. `TOKEDEX_SDK_PYTHON`, `TOKEDEX_SDK_RUST_CONSUMER` and `TOKEDEX_ENGINE_RUST_CONSUMER` point at other builds.

## Code Review Rules

- Follow a changed case through each selected consumer to the actual public entry point. Flag accidental substitution of the internal engine for the SDK, gateway forwarding for embedded execution or a stale build for current source. Check comparisons retain provider requests, stream failures, usage and follow-up state.
- Try an unmatched recording and a missing consumer. Offline runs must make no external calls, and missing or mismatched evidence must never become a pass.

## Running the Tests

The Vitest project `sdk-runtime` (every `*.test.mjs` here) sits outside the workspace run and needs all three SDKs built:

```sh
pnpm -C typescript build:refs
(cd python && uv sync --locked --all-extras)
(cd rust && cargo build --locked -p tokedex -p tokedex-engine --example sdk_consumer --example engine_consumer)
cd typescript && pnpm exec vitest run --config "$PWD/../scripts/sdk-runtime/vitest.config.mts" <file>
```

After the catalogue changes, rebuild the Python and Rust consumers (`uv sync --locked --all-extras --reinstall-package tokedex` and the `cargo build` above): a stale build fails with an adapter registry link mismatch.

The native-wire schema test also needs the endpoint suite's installed dependencies (it loads `ajv` from `typescript/integration/endpoint/node_modules`). The Python tests for `export-evidence.py` and the catalogue distribution run with `python3 -m unittest scripts.tests.test_sdk_export_evidence scripts.tests.test_sdk_catalogue_distribution` from the repository root.

## Committed Contracts

These tests check committed files rather than write them:
- `conformance/sdk-runtime/export-contract.v1.json` maps every `@tokedex/sdk` export, and every public type it exposes, to its Python and Rust equivalents and to tests that prove each. A new export needs a row, and every test it cites must exist under that exact title. Keep a test's title when you move it (root `AGENTS.md`). A new deferred option variant is a change to the gate, not an automatic exemption.
- `conformance/sdk-runtime/generic-authority.v1.json` must equal what `generic-authority.mjs` writes; `effort-ranking.v1.json` is checked the same way.
- `native-wire-schema.test.mjs` verifies Responses input and output semantics against the committed `conformance/native-wire.v1.json`. The upstream repository checks the schema and generated SDK files for drift.

Follow the [coding agent policy](../../AGENTS.md#coding-agent-compatibility). Test unsupported search without credentials using zero-dispatch controls. For an authorized hosted search check, isolate the provider, verify execution and the correct answer, and report citation quality separately. A UUID pass alone cannot prove search execution.

## Live Runs

`live/providers.test.mjs` runs through `vitest.live.config.mts`. Set `TOKEDEX_LIVE=live` to call providers. The default run replays recorded answers. Local paid runs and full-matrix paid runs need separate authorization.

- `TOKEDEX_LIVE_CELLS=<file>` runs only the cells it lists, a JSON array of `{ "id": <cell id> }`; a cell's id is its test title. Rerun failed cells this way, not a whole surface.
- Compare what the SDK or gateway sent and returned with the provider exchange for the same call. Report verified delivery in `liveIntegration` separately from provider behavior. Provider warnings keep a cell out of the reusable results even when delivery passed. Fail on an integration defect, missing evidence or an ambiguous rejection.
- Check the native output limit and delivery mode before classifying a refusal or timeout, including on follow-up requests. Use the host's cap field, stream flag or streaming path and its convention for requesting usage.
- Check the finish reason and usage against the last dispatch that served each turn, including buffered replies, streams, reminders, follow-ups and handoffs. Check before issuing a warning. Account for the caller API's vocabulary, provider accounting conventions and disclosed substitutions. Preserve the difference between a missing count and a reported zero.
- A tool loop needs every lookup and its paired result on the next request. A handoff also needs every pinned host in order. A normal empty final answer can verify a completed exchange. Early answers leave the exchange unverified after the bounded reminders. Truncation and refusal cannot prove completion.
- For schemas and thinking budgets, verify the dispatch, fidelity disclosure and delivered reply on every call. Record provider behavior separately in `liveCapability`. A match on a route without a guarantee can be incidental. Only a violation of an advertised guarantee triggers up to `FACT_REPEATS` repeats. Repeated violations fail the cell. Mixed or unconfirmed violations stay unverified.
- Compare signed and redacted thinking blocks on every budget reply, including those with visible text. For a reasoning-only `max_tokens` reply, matched blocks and usage can verify delivery when the thinking subtotal covers the requested output limit and does not exceed the reported output. Warn about output above the limit and report the budget observation separately. Opaque blocks require a thinking subtotal.
- Record `liveReasoningExhausted` only when reasoning accounts for exactly the requested output limit and the reported output equals that limit. This gives no evidence about schema enforcement. Other missing answers and truncated schema replies remain warnings.
- In the JSON report, `liveTransport` records attempt and turn numbers and millisecond offsets from that turn's start. Dispatch, headers, last body data and completion or interruption refer to the upstream transport. The capture buffers the response, so these offsets cannot measure delivery latency to the caller. Keep payloads, URLs, headers, credentials and provider error text out of the timing evidence.
- A local deadline can establish a stalled upstream read only after a checked dispatch received a successful HTTP status. The pending read must last through the deadline and account for more time than all other work combined. Only such a stall gets the bounded timeout retry and a warning if it persists. No headers, recent progress, missing proof, a delay before dispatch or work after receipt or interruption leave the timeout a failure.
- Once every cell has run, `live-passes.mjs` retries the cells that `isProviderOutage` says a provider outage failed: one attempt each, within `OUTAGE_RETRY`. When its time is up, the pass aborts the `signal` each retry got, which cancels its call and refuses any later one, so pass that signal to every call a cell makes. Never widen it to a wrong answer, a refusal or a failure inside Tokedex, and never let a retry that didn't pass clear a failure. Vitest's own `retry` stays 0.
- The consumers report a provider error's own text as `upstreamMessage`, because the Rust SDK's `message` is a fixed summary. Classify on both, so the three SDKs are judged alike.

Paid runs are started only by the maintainers; provider keys being present does not authorize one. `CONTRIBUTING.md` gives the offline command under **Provider replay tests**.
