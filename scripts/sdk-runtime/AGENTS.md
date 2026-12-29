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
- Compare what the SDK or gateway sent and returned with the provider exchange for the same call. Warn when evidence identifies a provider failure or model choice that prevented verification. A warning earns no verified pass. Fail on an integration defect, missing evidence or an ambiguous rejection.
- A schema or thinking budget cell never fails on one reply. `runLiveCell` asks again up to `FACT_REPEATS` times after a reply that disagrees with the reviewed fact, and fails the cell only when the repeats disagree with the fact too. Mixed replies and a schema reply cut off at the output limit are warnings.
- Once every cell has run, `live-passes.mjs` retries the cells that `isProviderOutage` says a provider outage failed: one attempt each, within `OUTAGE_RETRY`. When its time is up, the pass aborts the `signal` each retry got, which cancels its call and refuses any later one, so pass that signal to every call a cell makes. Never widen it to a wrong answer, a refusal or a failure inside Tokedex, and never let a retry that didn't pass clear a failure. Vitest's own `retry` stays 0.
- The consumers report a provider error's own text as `upstreamMessage`, because the Rust SDK's `message` is a fixed summary. Classify on both, so the three SDKs are judged alike.

Paid runs are started only by the maintainers; provider keys being present does not authorize one. `CONTRIBUTING.md`, under **Live provider tests**, describes what the suite checks.
